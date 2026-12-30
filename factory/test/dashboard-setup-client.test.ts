// Behaviour of the setup in static/setup.js (SF-025, SF-046), run under node:vm against the fake
// page of test/support/fake-dom.ts: Settings (#settings, SF-429) and New ticket from the header,
// the addresses of Settings' pages and what they read, the workspace rows, Add and Edit (When a job is
// ready, the label, Remove…), Digest settings, the question before a page with unsaved settings is
// left, the new-ticket form, on the planned ticket page
// (SF-081) the conversation link (a click, never automatic) and the first message's Copy, an
// archived Task in the drawer from the board search with its Restore and Delete… (SF-421), and
// Start now… of a queued ticket on its expanded Waiting row (SF-040, SF-421);
// New ticket's images (SF-064): paste and drop, the thumbnails and ×, the uploads after Create and
// a failed one; the planner session of a ticket Claude Code plans (planner.js): Create & plan's
// start, Plan (the planner's start), its lines and link, its read every 10 s, End; New ticket's Fill from
// the issue (SF-311-3).
// Script checks, not browser acceptance: the manual steps are in factory/README.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
const PREFIX = 'https://chatgpt.com/?q=';

function job(ticket: string, state = 'awaiting_review') {
  return {
    workspace: 'app', ticket, branch: `${ticket}-demo`, base: 'main', state, iteration: 1, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: null,
  };
}

function detail(ticket: string) {
  return { job: job(ticket), iterations: [], mr: false, history: [] };
}

// A workspace row; extra: New ticket's fields and the plan source (absent: none suggested, no Jira, planners plan).
type NewTicketExtra = { jira_available?: boolean; suggested_key?: string | null; auto_planner?: true; auto_land?: true; planning_source?: 'planner' | 'jira'; planning_problem?: string | null };
const workspace = (name: string, liveJobs = 0, problem: string | null = null, handoff: 'checkout' | 'off' | null = null, extra: NewTicketExtra = {}): { name: string; path: string; liveJobs: number; problem: string | null; handoff: 'checkout' | 'off' | null; vision?: true } & NewTicketExtra => ({ name, path: `/srv/${name}`, liveJobs, problem, handoff, ...extra });

function ticket(key: string, extra: Record<string, unknown> = {}) {
  const [workspaceName, name] = key.split('/') as [string, string];
  const message = `Use the Software Factory connector for ${name}.`;
  return {
    workspace: workspaceName, ticket: name, title: `Ticket ${name}`, base: 'main', draft: true, owner: 'chatgpt', job: null,
    lands_after: [], attachments: [], planning_chat: null, queue_position: null, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null, planner_waiting_since: null,
    conversation: { message, url: `${PREFIX}${encodeURIComponent(message)}` }, ...extra,
  };
}

// The page with the given jobs loaded and the stream's first workspaces and tickets delivered;
// globals: names added to the page's context (a localStorage).
async function openPage(jobs: ReturnType<typeof job>[], workspaces: ReturnType<typeof workspace>[], tickets: ReturnType<typeof ticket>[], clipboard?: { writeText(text: string): Promise<void> }, globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs };
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    return match ? detail(match[2]!) : undefined;
  }, clipboard, globals);
  page.location.hash = '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces });
  stream.emit('tickets', { tickets });
  if (jobs.length > 0) {
    stream.emit('job', detail(jobs[0]!.ticket));
  }
  await page.flush();
  return page;
}

const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const buttons = (item: FakeElement): FakeElement[] => item.all().filter((element) => element.tagName === 'BUTTON');
const named = (item: FakeElement, text: string): FakeElement => buttons(item).find((button) => button.textContent === text)!;
const link = (item: FakeElement): FakeElement | undefined => item.all().find((element) => element.tagName === 'A');
// A Waiting card of the board by its key, its folded groups (Not in the queue, Drafts) opened first
// (each click redraws the board).
function waitingCard(page: Page, key: string): FakeElement | undefined {
  for (let round = 0; round < 5; round += 1) {
    const head = page.$('list-waiting').querySelector('.grphead[aria-expanded="false"]');
    if (head === null) {
      break;
    }
    head.click();
  }
  return page.$('list-waiting').querySelectorAll('.card').find((card) => card.dataset.ticket === key);
}

// Settings: its workspace rows (by name), a row's cells, a row's Edit form and its parts.
const wsRows = (page: Page): FakeElement[] => page.$('workspace-list').children.filter((child): child is FakeElement => (child as FakeElement).dataset?.workspace !== undefined);
const wsRow = (page: Page, name: string): FakeElement => wsRows(page).find((row) => row.dataset.workspace === name)!;
const cells = (page: Page, name: string): string[] => (wsRow(page, name).children[0] as FakeElement).children.map((cell) => (cell as FakeElement).textContent);
const editForm = (page: Page, name: string): FakeElement => wsRow(page, name).querySelector('form')!;
const wsf = (page: Page, name: string, key: string): FakeElement => editForm(page, name).querySelector(`[data-wsf="${key}"]`)!;
// Settings opens by its menu in the top bar: Workspaces, its first part.
const menuWorkspaces = (page: Page): FakeElement => page.$('menu-workspaces').closest('a')!;
async function openSettingsPage(page: Page): Promise<void> {
  page.$('open-settings').click();
  menuWorkspaces(page).click();
  await page.flush();
}
// The choices of a select: [value, text, disabled].
const choices = (select: FakeElement): Array<[string, string, boolean]> => select.children.map((option) => [(option as FakeElement).value, (option as FakeElement).textContent, (option as FakeElement).disabled === true]);

test('setup client: the menu Settings opens #settings/workspaces under the top bar with its title and lede; the rows, the menu, the board hint and New ticket follow the stream; no drawer', async () => {
  const empty = await openPage([], [], []);
  assert.equal(empty.$('board-hint').textContent, 'No workspace yet: Settings adds the local checkout of a repository to work in.');
  assert.equal(empty.$('ticket-create').disabled, true);
  await openSettingsPage(empty);
  assert.deepEqual([empty.$('settings').hidden, empty.$('drawer').hidden, empty.location.hash, empty.$('topbar').parentElement!.tagName], [false, true, '#settings/workspaces', 'BODY']);
  assert.deepEqual([empty.$('open-settings').getAttribute('aria-current'), empty.$('settings-menu').hidden, empty.document.activeElement], ['page', true, empty.$('set-workspaces-title')]);
  assert.deepEqual([empty.$('set-workspaces-title').textContent, empty.$('set-workspaces').querySelector('.set-lede')!.textContent], ['Workspaces', 'The repositories the factory works in, each job in a worktree of its own.']);
  assert.equal(empty.$('settings').textContent.includes('What changed'), false);
  assert.equal(empty.document.querySelectorAll('#workspaces-panel, #skills, #open-skills, #open-workflow, #settings-index, #settings-title').length, 0);
  assert.deepEqual([empty.$('no-workspaces').hidden, empty.$('workspace-table').hidden, empty.$('workspace-add-open').hidden, empty.$('menu-workspaces').textContent], [false, true, false, 'None yet']);

  // A workspace: a row, the count, the hint asks for a ticket; New ticket opens its page.
  const stream = empty.streams.at(-1)!;
  stream.emit('workspaces', { workspaces: [workspace('app')], handoff_default: 'checkout', digest: { times: ['06:25', '12:00'], weekdays_only: true, language: 'English' } });
  await empty.flush();
  assert.deepEqual([empty.$('no-workspaces').hidden, empty.$('workspace-table').hidden, wsRows(empty).length, empty.$('menu-workspaces').textContent, empty.$('menu-digest').textContent], [true, false, 1, '1 workspace', '06:25, 12:00']);
  assert.equal(empty.$('board-hint').textContent, 'No ticket yet: New ticket writes one, and its conversation plans it.');
  empty.$('open-new-ticket').click();
  assert.deepEqual([empty.$('settings').hidden, empty.$('new-ticket').hidden, empty.location.hash], [true, false, '#new-ticket']);
  assert.deepEqual(empty.$('ticket-workspace').children.map((option) => (option as FakeElement).value), ['app']);
  empty.$('nt-cancel').click();

  // The rows: name, checkout, when a job is ready, live jobs, Edit; the problem under the path.
  const busy = await openPage([job('T-1')], [workspace('app', 1), workspace('web', 0, 'The work checkout does not exist.', 'off'), workspace('software-factory', 0, null, 'off', { auto_land: true })], [ticket('app/T-5')]);
  assert.equal(busy.$('board-hint').hidden, true);
  await openSettingsPage(busy);
  assert.deepEqual(cells(busy, 'app'), ['app', '/srv/app', 'Handed over to you', '1', 'Edit']);
  assert.deepEqual(cells(busy, 'web'), ['web', '/srv/webThe work checkout does not exist.', 'Waits in Needs you', 'None', 'Edit']);
  assert.equal(cells(busy, 'software-factory')[2], 'Lands on its own');
  // The workspace choice of New ticket keeps its value while the options are replaced.
  busy.$('ticket-workspace').value = 'web';
  busy.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
  assert.equal(busy.$('ticket-workspace').value, 'web');
  // Without a handoff of its own, the row says what SF_HANDOFF does now.
  busy.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app')], handoff_default: 'off' });
  await busy.flush();
  assert.equal(cells(busy, 'app')[2], 'Waits in Needs you');
});

test('setup client: a workspace\'s row and its Edit form show no engine, and the page asks for none: at the entry to Settings, after a workspaces event and with the form open', async () => {
  const page = await openPage([], [workspace('app'), workspace('web')], []);
  // Every request under a workspace's engine, whatever its method and query.
  const engineRequests = (): string[] => page.requests.filter((request) => /^api\/workspaces\/[^/]+\/engine/.test(request.path)).map((request) => `${request.method} ${request.path}`);
  await openSettingsPage(page);
  assert.deepEqual(page.$('settings').querySelector('.set-ws-head')!.children.map((head) => (head as FakeElement).textContent), ['Workspace', 'Checkout', 'When a job is ready', 'Live jobs', 'Actions']);
  assert.deepEqual(cells(page, 'app'), ['app', '/srv/app', 'Handed over to you', 'None', 'Edit']);
  assert.deepEqual(engineRequests(), []);
  // A workspaces event redraws the rows from its payload alone.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 2), workspace('web')] });
  await page.flush();
  assert.deepEqual([cells(page, 'app')[3], engineRequests()], ['2', []]);
  // Edit: its fields and buttons, the same after an event that comes with the form open.
  named(wsRow(page, 'web'), 'Edit').click();
  await page.flush();
  const parts = (): string[][] => ['LABEL', 'BUTTON'].map((tag) => editForm(page, 'web').all().filter((element) => element.tagName === tag).map((element) => element.textContent));
  const shown = [['Path of the local checkout', 'When a job is ready', 'Description', 'Colour of its cards', 'Label on its cards'], ['Save', 'Cancel', 'Remove…']];
  assert.deepEqual([parts(), engineRequests()], [shown, []]);
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
  await page.flush();
  assert.deepEqual([parts(), engineRequests()], [shown, []]);
  assert.doesNotMatch(page.$('set-workspaces').textContent, /engine/i);
});

test('setup client: Add opens an empty form above the rows; one form at a time; Close, Cancel and Escape fold it; it posts once, reports the answer, clears and folds only on success', async () => {
  const page = await openPage([], [workspace('app')], []);
  await openSettingsPage(page);
  assert.equal(page.$('workspace-form').hidden, true);
  page.$('workspace-add-open').click();
  assert.deepEqual([page.$('workspace-form').hidden, page.$('workspace-add-open').textContent, page.document.activeElement], [false, 'Close', page.$('workspace-name')]);
  // Its fields: no Label, no Remove…; When a job is ready without Land it on its own.
  const text = page.$('workspace-form').textContent;
  assert.match(text, /Name[\s\S]*Path of the local checkout[\s\S]*When a job is ready[\s\S]*Colour of its cards[\s\S]*Description[\s\S]*App[\s\S]*Its main branch[\s\S]*My daily/);
  assert.doesNotMatch(text, /Label|Remove…/);
  assert.deepEqual(choices(page.$('workspace-handoff')).map(([value, words]) => [value, words]), [['checkout', 'Hand it over to my checkout'], ['off', 'Leave it in Needs you']]);
  // One form at a time: Edit folds Add, Add folds Edit.
  named(wsRow(page, 'app'), 'Edit').click();
  assert.deepEqual([page.$('workspace-form').hidden, editForm(page, 'app') !== null], [true, true]);
  page.$('workspace-add-open').click();
  assert.deepEqual([page.$('workspace-form').hidden, wsRow(page, 'app').querySelector('form')], [false, null]);
  // Close, Cancel and Escape fold it.
  page.$('workspace-add-open').click();
  assert.equal(page.$('workspace-form').hidden, true);
  page.$('workspace-add-open').click();
  page.$('workspace-add-cancel').click();
  assert.equal(page.$('workspace-form').hidden, true);
  page.$('workspace-add-open').click();
  page.$('workspace-name').dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([page.$('workspace-form').hidden, page.$('settings').hidden], [true, false]);

  page.$('workspace-add-open').click();
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  assert.equal(posts(page).length, 0);
  assert.match(page.$('workspace-status').textContent, /A name and the path of the local checkout are needed\./);
  page.$('workspace-name').value = ' web ';
  page.$('workspace-path').value = '/home/me/web ';
  page.$('workspace-form').dispatch('submit');
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/workspaces', { name: 'web', path: '/home/me/web' }]);
  assert.equal(page.$('workspace-status').className, 'status pending');
  posts(page)[0]!.respond(400, { ok: false, error: { code: 'workspace_invalid', message: 'The path is not the root of a non-bare Git work tree.' } });
  await page.flush();
  assert.deepEqual([page.$('workspace-status').textContent, page.$('workspace-name').value, page.$('workspace-form').hidden], ['workspace_invalid: The path is not the root of a non-bare Git work tree.', ' web ', false]);
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  posts(page)[1]!.fail();
  await page.flush();
  assert.match(page.$('workspace-status').textContent, /^The request failed \(Failed to fetch\); it may have taken effect\./);
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  posts(page)[2]!.respond(200, { ok: true, result: { name: 'web', path: '/home/me/web', liveJobs: 0, problem: null } });
  await page.flush();
  assert.deepEqual([page.$('workspace-status').textContent, page.$('workspace-status').className, page.$('workspace-form').hidden], ['Registered web (/home/me/web). Next: New ticket.', 'status ok', true]);
  // Opened again: empty.
  page.$('workspace-add-open').click();
  assert.deepEqual([page.$('workspace-name').value, page.$('workspace-path').value], ['', '']);
});

test('setup client: a registration answered after the Add draft changed leaves the newer draft open and unsent', async () => {
  const page = await openPage([], [workspace('app')], []);
  await openSettingsPage(page);
  const registered = (name: string) => ({ ok: true, result: { name, path: `/home/me/${name}`, liveJobs: 0, problem: null } });
  // A value typed while the request runs: the form stays open with it.
  page.$('workspace-add-open').click();
  page.$('workspace-name').value = 'web';
  page.$('workspace-path').value = '/home/me/web';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  page.$('workspace-description').value = 'The shop front.';
  posts(page)[0]!.respond(200, registered('web'));
  await page.flush();
  assert.deepEqual([page.$('workspace-form').hidden, page.$('workspace-description').value, page.$('workspace-status').textContent], [false, 'The shop front.', 'Registered web (/home/me/web). Next: New ticket.']);
  // Add closed and opened again for another workspace while the request runs: the new draft stays.
  page.$('workspace-name').value = 'api';
  page.$('workspace-path').value = '/home/me/api';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  page.$('workspace-add-open').click();
  page.$('workspace-add-open').click();
  page.$('workspace-name').value = 'docs';
  posts(page)[1]!.respond(200, registered('api'));
  await page.flush();
  assert.deepEqual([page.$('workspace-form').hidden, page.$('workspace-name').value, page.$('workspace-path').value], [false, 'docs', '']);
  // Opened again but not yet typed in: still a newer form, it stays open and empty.
  page.$('workspace-name').value = 'ops';
  page.$('workspace-path').value = '/home/me/ops';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  page.$('workspace-add-cancel').click();
  page.$('workspace-add-open').click();
  posts(page)[2]!.respond(200, registered('ops'));
  await page.flush();
  assert.deepEqual([page.$('workspace-form').hidden, page.$('workspace-name').value], [false, '']);
  // Closed and not opened again: it stays closed.
  page.$('workspace-name').value = 'cli';
  page.$('workspace-path').value = '/home/me/cli';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  page.$('workspace-add-cancel').click();
  posts(page)[3]!.respond(200, registered('cli'));
  await page.flush();
  assert.equal(page.$('workspace-form').hidden, true);
  // Unchanged until the answer: it folds.
  page.$('workspace-add-open').click();
  page.$('workspace-name').value = 'lib';
  page.$('workspace-path').value = '/home/me/lib';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  posts(page)[4]!.respond(200, registered('lib'));
  await page.flush();
  assert.equal(page.$('workspace-form').hidden, true);
  assert.equal(posts(page).length, 5);
});

// A workspace row as the server sends it since SF-103.
const row103 = (name: string, extra: Record<string, unknown> = {}) => ({
  ...workspace(name), color: 'teal', app: name, description: null, derived_description: `The ${name} from its README.`, digest: { track: false, my_work: false }, ...extra,
});

test('setup client: Add\'s When a job is ready shows SF_HANDOFF\'s choice and sends none until it changes, for software-factory too; the digest fields go with it', async () => {
  const page = await openPage([], [], []);
  page.streams.at(-1)!.emit('workspaces', { workspaces: [row103('api', { app: 'shop' }), row103('tools')], handoff_default: 'off', digest: { times: ['07:45'], weekdays_only: false, language: 'Deutsch' } });
  await openSettingsPage(page);
  assert.deepEqual(page.$('workspace-apps').children.map((option) => (option as FakeElement).value), ['shop', 'tools']);
  page.$('workspace-add-open').click();
  assert.equal(page.$('workspace-handoff').value, 'off');
  assert.match(page.$('workspace-handoff-hint').textContent, /waits for you in Needs you[\s\S]*factory's default for every workspace \(SF_HANDOFF\)/);
  page.$('workspace-name').value = 'software-factory';
  page.$('workspace-path').value = '/srv/sf';
  page.$('workspace-description').value = ' The factory. ';
  page.$('workspace-app').value = 'shop';
  page.$('workspace-mywork').checked = true;
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { name: 'software-factory', path: '/srv/sf', description: 'The factory.', app: 'shop', digest: { track: false, my_work: true } });
  posts(page)[0]!.respond(500, '');
  await page.flush();
  // A choice made is sent, even the one shown before.
  page.$('workspace-handoff').value = 'checkout';
  page.$('workspace-handoff').dispatch('change');
  assert.doesNotMatch(page.$('workspace-handoff-hint').textContent, /SF_HANDOFF/);
  page.$('workspace-handoff').value = 'off';
  page.$('workspace-handoff').dispatch('change');
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  assert.equal(JSON.parse(posts(page)[1]!.body!).handoff, 'off');
});

test('setup client: Edit opens below its row with path, delivery, description, colour and label; Save is on once a value changed, posts once with only the fields changed, and says Saved HH:MM; Cancel and Escape fold it; a refusal stays in the form', async () => {
  const page = await openPage([], [], []);
  const stream = page.streams.at(-1)!;
  const rows = [row103('api', { app: 'shop', description: 'The shop backend.', handoff: 'off', color: 'red', label: 'exp', digest: { track: true, my_work: false } }), row103('web', { color: 'purple' })];
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } });
  await openSettingsPage(page);
  assert.equal(cells(page, 'api')[0], 'apiLabel: exp');
  named(wsRow(page, 'api'), 'Edit').click();
  await page.flush();
  assert.deepEqual([named(wsRow(page, 'api'), 'Close').getAttribute('aria-expanded'), page.document.activeElement], ['true', wsf(page, 'api', 'path')]);
  assert.deepEqual([wsf(page, 'api', 'path').value, wsf(page, 'api', 'description').value, (wsf(page, 'api', 'description') as unknown as Record<string, unknown>).placeholder, wsf(page, 'api', 'delivery').value, wsf(page, 'api', 'color').value],
    ['/srv/api', 'The shop backend.', 'The api from its README.', 'off', 'red']);
  // Not eligible: no Land it on its own.
  assert.deepEqual(choices(wsf(page, 'api', 'delivery')).map(([value]) => value), ['checkout', 'off']);
  // The label beside the colour: the row's label, the name as its placeholder, at most 24 characters.
  const label = wsf(page, 'api', 'label') as unknown as Record<string, unknown>;
  assert.deepEqual([label.value, label.placeholder, label.maxLength], ['exp', 'api', 24]);
  assert.ok(wsf(page, 'api', 'label').closest('.set-pair') === wsf(page, 'api', 'color').closest('.set-pair'));
  assert.match(editForm(page, 'api').textContent, /Path of the local checkout[\s\S]*When a job is ready[\s\S]*Description[\s\S]*Colour of its cards[\s\S]*Label on its cards/);
  assert.doesNotMatch(editForm(page, 'api').textContent, /App|My daily|Its main branch/);
  assert.equal(wsf(page, 'api', 'save').disabled, true);
  // A redraw keeps what is typed; Cancel folds, nothing sent.
  wsf(page, 'api', 'description').value = 'Typed.';
  editForm(page, 'api').dispatch('input');
  assert.equal(wsf(page, 'api', 'save').disabled, false);
  stream.emit('workspaces', { workspaces: rows });
  await page.flush();
  assert.equal(wsf(page, 'api', 'description').value, 'Typed.');
  wsf(page, 'api', 'cancel').click();
  assert.deepEqual([wsRow(page, 'api').querySelector('form'), posts(page).length], [null, 0]);
  named(wsRow(page, 'api'), 'Edit').click();
  wsf(page, 'api', 'description').dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([wsRow(page, 'api').querySelector('form'), page.$('settings').hidden], [null, false]);
  // Back to the stored values: Save off again.
  named(wsRow(page, 'api'), 'Edit').click();
  wsf(page, 'api', 'description').value = 'x';
  editForm(page, 'api').dispatch('input');
  wsf(page, 'api', 'description').value = 'The shop backend.';
  editForm(page, 'api').dispatch('input');
  assert.equal(wsf(page, 'api', 'save').disabled, true);
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  assert.equal(posts(page).length, 0);

  // Save: the fields changed only (no app, digest or hand-over: they stay as stored), once; the
  // label cleared falls back to the name.
  wsf(page, 'api', 'path').value = ' /srv/api2 ';
  wsf(page, 'api', 'description').value = '';
  wsf(page, 'api', 'color').value = 'auto';
  wsf(page, 'api', 'label').value = '';
  editForm(page, 'api').dispatch('change');
  editForm(page, 'api').dispatch('submit');
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.equal(posts(page)[0]!.path, 'api/workspaces/api/edit');
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { path: '/srv/api2', description: '', color: 'auto', label: '' });
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'workspace_busy', message: 'workspace "api" has a live job (A-1 working).' } });
  await page.flush();
  assert.deepEqual([wsf(page, 'api', 'status').textContent, wsf(page, 'api', 'path').value], ['workspace_busy: workspace "api" has a live job (A-1 working).', ' /srv/api2 ']);
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  const saved = { ...rows[0], path: '/srv/api2', description: null, color: 'teal' } as Record<string, unknown>;
  delete saved.label;
  posts(page)[1]!.respond(200, { ok: true, result: saved });
  await page.flush();
  assert.match(wsf(page, 'api', 'status').textContent, /^Saved \d\d:\d\d$/);
  assert.equal(wsf(page, 'api', 'save').disabled, true);
  assert.equal(cells(page, 'api')[0], 'api');
  // A colour that is the one its name picks shows as Automatic; no label: empty, the name as placeholder.
  named(wsRow(page, 'web'), 'Edit').click();
  assert.deepEqual([wsf(page, 'web', 'color').value, wsf(page, 'web', 'label').value, (wsf(page, 'web', 'label') as unknown as Record<string, unknown>).placeholder], ['auto', '', 'web']);
  // A label typed is sent trimmed by the server; here as typed. The colour, untouched, is not sent:
  // a colour stored that equals the name's (the row cannot tell) stays stored.
  wsf(page, 'web', 'label').value = 'Shop UI';
  editForm(page, 'web').dispatch('input');
  editForm(page, 'web').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[2]!.body!), { label: 'Shop UI' });
  posts(page)[2]!.respond(200, { ok: true, result: { ...rows[1], label: 'Shop UI' } });
  await page.flush();
  // Picking a colour sends it, also the one the name picks.
  wsf(page, 'web', 'color').value = 'purple';
  editForm(page, 'web').dispatch('change');
  editForm(page, 'web').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[3]!.body!), { color: 'purple' });
});

test('setup client: a field typed in Edit while its Save is out stays unsaved: Save stays on and the next Save sends only that field (Fix 2, R5)', async () => {
  const page = await openPage([], [], []);
  const stream = page.streams.at(-1)!;
  const rows = [row103('api', { description: 'The shop backend.', handoff: 'off', label: 'exp' })];
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout' });
  await openSettingsPage(page);
  named(wsRow(page, 'api'), 'Edit').click();
  await page.flush();
  wsf(page, 'api', 'description').value = 'Sent.';
  editForm(page, 'api').dispatch('input');
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { description: 'Sent.' });
  // Typed while the Save is out: the label, and the description again.
  wsf(page, 'api', 'label').value = 'Typed later';
  wsf(page, 'api', 'description').value = 'Sent, then more.';
  editForm(page, 'api').dispatch('input');
  posts(page)[0]!.respond(200, { ok: true, result: { ...rows[0], description: 'Sent.' } });
  await page.flush();
  assert.match(wsf(page, 'api', 'status').textContent, /^Saved \d\d:\d\d$/);
  assert.deepEqual([wsf(page, 'api', 'label').value, wsf(page, 'api', 'description').value, wsf(page, 'api', 'save').disabled], ['Typed later', 'Sent, then more.', false]);
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[1]!.body!), { description: 'Sent, then more.', label: 'Typed later' });
  posts(page)[1]!.respond(200, { ok: true, result: { ...rows[0], description: 'Sent, then more.', label: 'Typed later' } });
  await page.flush();
  assert.equal(wsf(page, 'api', 'save').disabled, true);
  // Typed back to the value from before the Save while it is out: it differs from what was saved,
  // so it stays unsaved.
  wsf(page, 'api', 'label').value = 'Third';
  editForm(page, 'api').dispatch('input');
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  wsf(page, 'api', 'label').value = 'Typed later';
  editForm(page, 'api').dispatch('input');
  posts(page)[2]!.respond(200, { ok: true, result: { ...rows[0], description: 'Sent, then more.', label: 'Third' } });
  await page.flush();
  assert.deepEqual([wsf(page, 'api', 'label').value, wsf(page, 'api', 'save').disabled], ['Typed later', false]);
});

test('setup client: When a job is ready in Edit: an inherited hand-over shows SF_HANDOFF\'s and is not sent until changed; Land it on its own only where eligible, off until the port is known and from another device; enabling sends auto_land true with handoff off, leaving it false, other edits no flag', async () => {
  const sf = (extra: Record<string, unknown> = {}) => row103('software-factory', { auto_land_eligible: true, ...extra });
  // Until api/jobs says which port the page uses, Land it on its own is there but off.
  const early = await loadPage(STATIC_DIR, () => undefined);
  early.location.hash = '#settings';
  early.document.dispatch('DOMContentLoaded');
  await early.flush();
  early.streams.at(-1)!.emit('workspaces', { workspaces: [sf()], handoff_default: 'off' });
  await early.flush();
  named(wsRow(early, 'software-factory'), 'Edit').click();
  assert.equal(choices(wsf(early, 'software-factory', 'delivery'))[2]![2], true);
  early.requests.find((request) => request.path === 'api/jobs')!.respond(200, { jobs: [], remote: false });
  await early.flush();
  assert.equal(choices(wsf(early, 'software-factory', 'delivery'))[2]![2], false);

  const page = await openPage([], [], []);
  const stream = page.streams.at(-1)!;
  stream.emit('workspaces', { workspaces: [sf(), row103('app')], handoff_default: 'off', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } });
  await openSettingsPage(page);
  named(wsRow(page, 'software-factory'), 'Edit').click();
  const delivery = (): FakeElement => wsf(page, 'software-factory', 'delivery');
  const hint = (): string => editForm(page, 'software-factory').querySelector('[data-wsf-hint="delivery"]')!.textContent;
  // This machine: offered and on; the inherited hand-over shows SF_HANDOFF's choice.
  assert.deepEqual(choices(delivery()), [['checkout', 'Hand it over to my checkout', false], ['off', 'Leave it in Needs you', false], ['land', 'Land it on its own', false]]);
  assert.equal(delivery().value, 'off');
  assert.match(hint(), /factory's default for every workspace \(SF_HANDOFF\)/);
  // An edit without changing the choice: no handoff (the inherited one stays), no auto_land.
  wsf(page, 'software-factory', 'description').value = 'The factory.';
  editForm(page, 'software-factory').dispatch('input');
  editForm(page, 'software-factory').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { description: 'The factory.' });
  posts(page)[0]!.respond(200, { ok: true, result: sf({ description: 'The factory.' }) });
  await page.flush();
  // Land it on its own: auto_land true, handoff off; its words below.
  delivery().value = 'land';
  editForm(page, 'software-factory').dispatch('change');
  assert.match(hint(), /^The factory opens the merge request and merges it once its checks pass\. A job it may not land waits for you in Needs you\.$/);
  editForm(page, 'software-factory').dispatch('submit');
  await page.flush();
  assert.deepEqual([JSON.parse(posts(page)[1]!.body!).handoff, JSON.parse(posts(page)[1]!.body!).auto_land], ['off', true]);
  posts(page)[1]!.respond(200, { ok: true, result: sf({ description: 'The factory.', handoff: 'off', auto_land: true }) });
  await page.flush();
  assert.equal(cells(page, 'software-factory')[2], 'Lands on its own');
  // Another edit while it lands: no flag.
  wsf(page, 'software-factory', 'color').value = 'blue';
  editForm(page, 'software-factory').dispatch('change');
  editForm(page, 'software-factory').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[2]!.body!), { color: 'blue' });
  posts(page)[2]!.respond(200, { ok: true, result: sf({ description: 'The factory.', handoff: 'off', auto_land: true, color: 'blue' }) });
  await page.flush();
  // Switching away: auto_land false with the hand-over chosen.
  delivery().value = 'checkout';
  editForm(page, 'software-factory').dispatch('change');
  editForm(page, 'software-factory').dispatch('submit');
  await page.flush();
  assert.deepEqual([JSON.parse(posts(page)[3]!.body!).handoff, JSON.parse(posts(page)[3]!.body!).auto_land], ['checkout', false]);
  posts(page)[3]!.respond(200, { ok: true, result: sf({ description: 'The factory.', handoff: 'checkout', color: 'blue' }) });
  await page.flush();

  // Another device: Land it on its own stays off unless it is the current choice.
  const far = await openPage([], [], []);
  far.streams.at(-1)!.emit('workspaces', { workspaces: [sf({ auto_land: true, handoff: 'off' })], handoff_default: 'checkout' });
  far.streams.at(-1)!.emit('jobs', { jobs: [], remote: true });
  await far.flush();
  await openSettingsPage(far);
  named(wsRow(far, 'software-factory'), 'Edit').click();
  assert.deepEqual([wsf(far, 'software-factory', 'delivery').value, choices(wsf(far, 'software-factory', 'delivery'))[2]![2]], ['land', false]);
  const other = await openPage([], [], []);
  other.streams.at(-1)!.emit('workspaces', { workspaces: [sf()], handoff_default: 'checkout' });
  other.streams.at(-1)!.emit('jobs', { jobs: [], remote: true });
  await other.flush();
  await openSettingsPage(other);
  named(wsRow(other, 'software-factory'), 'Edit').click();
  assert.equal(choices(wsf(other, 'software-factory', 'delivery'))[2]![2], true);
  assert.match(other.document.querySelector('[data-wsf-hint="delivery"]')!.textContent, /only on this machine's dashboard/);
  // Not eligible: never offered.
  named(wsRow(page, 'app'), 'Edit').click();
  assert.deepEqual(choices(wsf(page, 'app', 'delivery')).map(([value]) => value), ['checkout', 'off']);
});

test('setup client: Remove… asks, naming the registration only, then posts once; off with live jobs, the reason beside it', async () => {
  const page = await openPage([], [row103('app'), row103('web', { liveJobs: 7 })], []);
  await openSettingsPage(page);
  named(wsRow(page, 'web'), 'Edit').click();
  assert.equal(wsf(page, 'web', 'remove').disabled, true);
  assert.match(wsf(page, 'web', 'remove-line').textContent, /^7 live jobs: finish or abort them first\.Remove…$/);
  named(wsRow(page, 'app'), 'Edit').click();
  assert.equal(wsRow(page, 'web').querySelector('form'), null);
  wsf(page, 'app', 'remove').click();
  assert.match(wsf(page, 'app', 'remove-confirm').textContent, /^Remove app from the factory\? Only its registration goes: the checkout \/srv\/app and its files stay as they are\./);
  assert.equal(posts(page).length, 0);
  wsf(page, 'app', 'remove-keep').click();
  assert.equal(wsf(page, 'app', 'remove-confirm').hidden, true);
  wsf(page, 'app', 'remove').click();
  wsf(page, 'app', 'remove-ok').click();
  wsf(page, 'app', 'remove-ok').click();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[0]!.path, posts(page)[0]!.body], [1, 'api/workspaces/app/remove', '{}']);
  posts(page)[0]!.respond(200, { ok: true, result: { removed: 'app' } });
  await page.flush();
  assert.equal(page.$('workspace-status').textContent, 'Removed app from the factory; the checkout and its files are untouched.');
  assert.equal(wsRow(page, 'app').querySelector('form'), null);
});

test('setup client: Digest settings saves its times, weekdays, language and what it follows with one Save: the keys changed only, each workspace changed by its Edit; a failure keeps what was typed', async () => {
  const page = await openPage([], [], []);
  const stream = page.streams.at(-1)!;
  const rows = [row103('app', { app: 'shop', digest: { track: true, my_work: false } }), row103('web')];
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest: { times: ['08:00', '12:30'], weekdays_only: true, language: 'Български' } });
  await openSettingsPage(page);
  assert.deepEqual([page.$('digest-at').value, page.$('digest-weekdays').checked, page.$('digest-language').value, page.$('digest-language').getAttribute('type')], ['08:00, 12:30', true, 'Български', 'text']);
  const follow = (key: string): FakeElement => page.$('digest-follows').querySelectorAll('[data-follow]').find((node) => node.dataset.follow === key)!;
  assert.deepEqual([follow('app:app').value, follow('app:track').checked, follow('app:my_work').checked, follow('web:app').value, (follow('web:app') as unknown as Record<string, unknown>).placeholder], ['shop', true, false, '', 'Its own']);
  // Nothing changed: nothing sent.
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('digest-status').textContent], [0, 'Nothing changed.']);
  // Refused before anything is sent: no time, more than 4, the same twice, not HH:MM, no language.
  for (const times of ['', ' , ', '8:00', '08:00, noon', '01:00, 02:00, 03:00, 04:00, 05:00', '08:00, 08:00']) {
    page.$('digest-at').value = times;
    page.$('digest-form').dispatch('submit');
    await page.flush();
    assert.equal(posts(page).length, 0, times);
    assert.equal(page.$('digest-status').textContent, 'Times: 1 to 4 different times as HH:MM, separated by commas.', times);
  }
  page.$('digest-at').value = '08:00, 12:30';
  page.$('digest-language').value = '  ';
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('digest-status').textContent], [0, 'The language is needed.']);
  // Typed values stay over a redraw.
  page.$('digest-at').value = ' 06:25 ,, 13:15, ';
  page.$('digest-at').dispatch('input');
  page.$('digest-language').value = ' Deutsch ';
  follow('web:app').value = 'shop';
  follow('web:app').dispatch('input');
  follow('web:my_work').checked = true;
  follow('web:my_work').dispatch('change');
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } });
  await page.flush();
  assert.deepEqual([page.$('digest-at').value, follow('web:app').value, follow('web:my_work').checked], [' 06:25 ,, 13:15, ', 'shop', true]);
  page.$('digest-form').dispatch('submit');
  await page.flush();
  // The settings first (the keys changed), then web's Edit with only App and the switches: its
  // other fields stay as stored.
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/digest-settings', { times: ['06:25', '13:15'], language: 'Deutsch' }]);
  posts(page)[0]!.respond(200, { ok: true, result: { times: ['06:25', '13:15'], weekdays_only: true, language: 'Deutsch' } });
  await page.flush();
  assert.deepEqual([posts(page)[1]!.path, JSON.parse(posts(page)[1]!.body!)], ['api/workspaces/web/edit', { app: 'shop', digest: { track: false, my_work: true } }]);
  posts(page)[1]!.respond(400, { ok: false, error: { code: 'workspace_invalid', message: 'The path does not exist.' } });
  await page.flush();
  assert.equal(page.$('digest-status').textContent, 'Not saved: web: workspace_invalid: The path does not exist.');
  // The failed workspace keeps what was typed; the saved settings show as stored.
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest: { times: ['06:25', '13:15'], weekdays_only: true, language: 'Deutsch' } });
  await page.flush();
  assert.deepEqual([page.$('digest-at').value, follow('web:app').value, follow('web:my_work').checked, page.$('menu-digest').textContent], ['06:25, 13:15', 'shop', true, '06:25, 13:15']);
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.equal(posts(page)[2]!.path, 'api/workspaces/web/edit');
  posts(page)[2]!.respond(200, { ok: true, result: row103('web', { app: 'shop', digest: { track: false, my_work: true } }) });
  await page.flush();
  assert.match(page.$('digest-status').textContent, /^Saved \d\d:\d\d$/);
  // The Digest page names these settings in its empty state and links to them from its head.
  assert.equal(page.$('settings-open-digest').getAttribute('href'), '#digest');
});

test('setup client: edits typed while the digest Save is out stay typed for the next Save; a workspace Edit saved meanwhile and the digest\'s Edit each send only their own fields', async () => {
  const page = await openPage([], [], []);
  const stream = page.streams.at(-1)!;
  const rows = [row103('app', { app: 'shop', description: 'The shop backend.', color: 'red', digest: { track: true, my_work: false } }), row103('web')];
  const digest = { times: ['08:00'], weekdays_only: true, language: 'English' };
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest });
  await openSettingsPage(page);
  const follow = (key: string): FakeElement => page.$('digest-follows').querySelectorAll('[data-follow]').find((node) => node.dataset.follow === key)!;
  page.$('digest-at').value = '07:00';
  page.$('digest-at').dispatch('input');
  follow('app:app').value = 'store';
  follow('app:app').dispatch('input');
  follow('web:my_work').checked = true;
  follow('web:my_work').dispatch('change');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], [1, 'api/digest-settings', { times: ['07:00'] }]);

  // While it is out: newer times, app's main branch off, web's App typed; app's Edit saves its description.
  page.$('digest-at').value = '09:00';
  page.$('digest-at').dispatch('input');
  follow('app:track').checked = false;
  follow('app:track').dispatch('change');
  follow('web:app').value = 'other';
  follow('web:app').dispatch('input');
  named(wsRow(page, 'app'), 'Edit').click();
  wsf(page, 'app', 'description').value = 'The store backend.';
  editForm(page, 'app').dispatch('input');
  editForm(page, 'app').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page)[1]!.path, JSON.parse(posts(page)[1]!.body!)], ['api/workspaces/app/edit', { description: 'The store backend.' }]);
  posts(page)[1]!.respond(200, { ok: true, result: { ...rows[0], description: 'The store backend.' } });
  await page.flush();

  posts(page)[0]!.respond(200, { ok: true, result: { ...digest, times: ['07:00'] } });
  await page.flush();
  // Each workspace's Edit as the Save began: App and the switches only.
  assert.deepEqual([posts(page)[2]!.path, JSON.parse(posts(page)[2]!.body!)], ['api/workspaces/app/edit', { app: 'store' }]);
  posts(page)[2]!.respond(200, { ok: true, result: { ...rows[0], app: 'store', description: 'The store backend.' } });
  await page.flush();
  assert.deepEqual([posts(page)[3]!.path, JSON.parse(posts(page)[3]!.body!)], ['api/workspaces/web/edit', { digest: { track: false, my_work: true } }]);
  posts(page)[3]!.respond(200, { ok: true, result: row103('web', { digest: { track: false, my_work: true } }) });
  await page.flush();
  assert.match(page.$('digest-status').textContent, /^Saved \d\d:\d\d$/);

  // What was typed during the Save stays, also over the stream's redraw.
  const typed = (): unknown[] => [page.$('digest-at').value, follow('app:app').value, follow('app:track').checked, follow('web:app').value, follow('web:my_work').checked];
  assert.deepEqual(typed(), ['09:00', 'store', false, 'other', true]);
  stream.emit('workspaces', {
    workspaces: [{ ...rows[0], app: 'store', description: 'The store backend.' }, row103('web', { digest: { track: false, my_work: true } })], handoff_default: 'checkout', digest: { ...digest, times: ['07:00'] },
  });
  await page.flush();
  assert.deepEqual(typed(), ['09:00', 'store', false, 'other', true]);
  // The next Save sends it.
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[4]!.body!), { times: ['09:00'] });
  posts(page)[4]!.respond(200, { ok: true, result: { ...digest, times: ['09:00'] } });
  await page.flush();
  assert.deepEqual([posts(page)[5]!.path, JSON.parse(posts(page)[5]!.body!)], ['api/workspaces/app/edit', { digest: { track: false, my_work: false } }]);
  posts(page)[5]!.respond(200, { ok: true, result: { ...rows[0], app: 'store', description: 'The store backend.', digest: { track: false, my_work: false } } });
  await page.flush();
  assert.deepEqual([posts(page)[6]!.path, JSON.parse(posts(page)[6]!.body!)], ['api/workspaces/web/edit', { app: 'other' }]);
  posts(page)[6]!.respond(200, { ok: true, result: row103('web', { app: 'other', digest: { track: false, my_work: true } }) });
  await page.flush();
  // Saved as typed: the stored values show.
  stream.emit('workspaces', { workspaces: rows, handoff_default: 'checkout', digest: { ...digest, times: ['10:00'] } });
  await page.flush();
  assert.deepEqual(typed(), ['10:00', 'shop', true, '', false]);
});

test('setup client: each digest switch carries its name in a label, shown on narrow screens where the column headings are hidden', async () => {
  const page = await openPage([], [row103('app')], []);
  await openSettingsPage(page);
  const boxes = page.$('digest-follows').querySelectorAll('.set-follow-box');
  assert.deepEqual(boxes.map((box) => [box.querySelector('label input')?.dataset.follow, box.querySelector('label .set-follow-word')?.textContent]), [['app:track', 'Its main branch'], ['app:my_work', 'My daily']]);
});

// The pages of Settings: each with its name and the line under it.
const SETTINGS_NAMES: ReadonlyArray<readonly [string, string, string]> = [
  ['workspaces', 'Workspaces', 'The repositories the factory works in, each job in a worktree of its own.'],
  ['skills', 'Skills', 'The skills the factory\'s agents read, and where each of them is used.'],
  ['checks', 'Checks', 'What the reviews keep finding, and whether a check without a model could find it.'],
  ['digest', 'Digest settings', 'When the digest is made, in which language, and what it follows.'],
  ['worklog', 'Worklog settings', 'Whether each working day\'s worklog is proposed, and how long a day is.'],
];
// The page of Settings that shows alone, or null.
const settingsPart = (page: Page): string | null => {
  const shown = page.$('settings').hidden ? [] : SETTINGS_NAMES.map(([part]) => part).filter((part) => !page.$(`set-${part}`).hidden);
  assert.ok(shown.length <= 1, `one page at a time: ${shown.join(', ')}`);
  return shown[0] ?? null;
};
const hashTo = async (page: Page, hash: string): Promise<void> => {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
};
const viaMenu = (page: Page, part: string): void => {
  page.$('open-settings').click();
  page.$(`menu-${part}`).closest('a')!.click();
};
const viaSelect = (page: Page, value: string): void => {
  page.$('page-select').value = value;
  page.$('page-select').dispatch('change');
};

test('setup client: each page of Settings opens by its address, the menu and the page select, alone and from its top, with its name, its line, its mark in both controls and the focus on its heading, on the select for a choice there', async () => {
  for (const [part, name, lede] of SETTINGS_NAMES) {
    const ways: Array<[string, (page: Page) => unknown, string]> = [
      ['address', (page) => hashTo(page, `#settings/${part}`), `set-${part}-title`],
      ['menu', (page) => viaMenu(page, part), `set-${part}-title`],
      ['select', (page) => viaSelect(page, `settings/${part}`), 'page-select'],
    ];
    for (const [way, open, focus] of ways) {
      const page = await openPage([], [workspace('app')], []);
      page.$('settings-scroll').scrollTop = 300;
      await open(page);
      await page.flush();
      const said = `${part} by ${way}`;
      const section = page.$(`set-${part}`);
      assert.deepEqual([settingsPart(page), page.location.hash, page.$('settings-scroll').scrollTop], [part, `#settings/${part}`, 0], said);
      assert.deepEqual([section.querySelectorAll('h2').map((node) => node.textContent), section.querySelector('.set-lede')!.textContent], [[name], lede], said);
      assert.deepEqual([page.$('open-settings').getAttribute('aria-current'), page.$('settings-menu').querySelectorAll('[aria-current="true"]').map((node) => node.dataset.page), page.$('page-select').value, page.document.title], ['page', [`settings/${part}`], `settings/${part}`, `${name} · Software Factory`], said);
      assert.equal(page.document.activeElement, page.$(focus), said);
      // The skip link leads to the heading.
      page.$('open-stats').focus();
      page.$('skip').click();
      assert.equal(page.document.activeElement, page.$(`set-${part}-title`), said);
    }
  }
});

test('setup client: the old addresses #settings and #skills are replaced in their history entry; Back and Forward go over the pages of Settings in their order and add no entry; an unknown part is no page of Settings', async () => {
  for (const [old, part] of [['#settings', 'workspaces'], ['#skills', 'skills']] as const) {
    const { page, browser } = await withHistory('#board');
    viaMenu(page, 'digest');
    page.$('open-stats').click();
    browser.go(-1);
    await page.flush();
    // Typed into the address bar over Digest settings, which drops the entries after it.
    browser.visit(old);
    await page.flush();
    assert.deepEqual([settingsPart(page), browser.hashes(), browser.index()], [part, ['#board', '#settings/digest', `#settings/${part}`], 2], old);
    browser.go(-1);
    await page.flush();
    assert.equal(settingsPart(page), 'digest');
    browser.go(-1);
    await page.flush();
    assert.deepEqual([settingsPart(page), page.$('board').hidden], [null, false]);
    browser.go(2);
    await page.flush();
    assert.deepEqual([settingsPart(page), browser.hashes(), browser.index()], [part, ['#board', '#settings/digest', `#settings/${part}`], 2], old);
    // The page as the tab opened at the old address.
    const fresh = await withHistory(old);
    assert.deepEqual([settingsPart(fresh.page), fresh.browser.hashes()], [part, [`#settings/${part}`]], old);
  }
  const { page } = await withHistory('#settings/nope');
  assert.equal(page.$('settings').hidden, true);
});

test('setup client: Workspaces and Digest settings say what they wait for and what could not be read; the last values stay, the page reads again by itself', async () => {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined));
  page.location.hash = '#settings/workspaces';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  const said = (id: string): string => (page.$(id).hidden ? '' : page.$(id).textContent.trim());
  const workspaces = (): unknown[] => [said('workspaces-loading'), said('workspaces-problem'), page.$('no-workspaces').hidden, page.$('workspace-table').hidden];
  const digest = (): unknown[] => [said('digest-problem'), said('digest-follows-note'), page.$('digest-follows-table').hidden, page.$('digest-save').disabled];
  assert.deepEqual(workspaces(), ['Loading the workspaces…', '', true, true]);
  viaMenu(page, 'digest');
  assert.deepEqual(digest(), ['Loading digest settings…', 'Loading the workspaces…', true, true]);
  // The first read fails.
  stream.emit('open');
  stream.emit('dashboard-load-error', { kind: 'workspaces' });
  await page.flush();
  assert.deepEqual(digest(), ['The digest\'s schedule could not be read. Save is off until the schedule can be read; the page reads it again by itself.', 'The workspaces could not be read. The page reads them again by itself.', true, true]);
  viaMenu(page, 'workspaces');
  assert.deepEqual(workspaces(), ['', 'The workspaces could not be read. The page reads them again by itself.', true, true]);
  // Read: none registered. The schedule shows without a workspace.
  const schedule = { times: ['08:00'], weekdays_only: true, language: 'English' };
  stream.emit('workspaces', { workspaces: [], digest: schedule });
  await page.flush();
  assert.deepEqual(workspaces(), ['', '', false, true]);
  viaMenu(page, 'digest');
  assert.deepEqual([...digest(), page.$('digest-at').value], ['', 'There are no workspaces to follow. Add one on Workspaces.', true, false, '08:00']);
  // Read, then a read that fails: what was read last stays and the pages say so.
  stream.emit('workspaces', { workspaces: [row103('app')], digest: schedule });
  await page.flush();
  assert.deepEqual(digest(), ['', '', false, false]);
  const field = page.$('digest-follows').querySelectorAll('[data-follow]')[0]!;
  field.focus();
  field.value = 'sho';
  field.dispatch('input');
  stream.emit('dashboard-load-error', { kind: 'workspaces' });
  await page.flush();
  const last = 'The workspaces could not be read. These are the last ones that were. The page reads them again by itself.';
  assert.deepEqual([...digest(), page.$('digest-at').value], ['The digest\'s schedule could not be read. The form keeps what it shows. Save is off until the schedule can be read; the page reads it again by itself.', last, false, true, '08:00']);
  // The rows are the same ones, so the field that is typed in keeps its focus and its text.
  assert.deepEqual([page.$('digest-follows').querySelectorAll('[data-follow]')[0] === field, page.document.activeElement === field, field.value], [true, true, 'sho']);
  field.value = '';
  field.dispatch('input');
  viaMenu(page, 'workspaces');
  assert.deepEqual([...workspaces(), wsRows(page).length], ['', last, true, false, 1]);
  viaMenu(page, 'digest');
  assert.equal(digest()[1], last, 'also when the page opens after the failed read');
  stream.emit('workspaces', { workspaces: [row103('app')], digest: schedule });
  await page.flush();
  assert.deepEqual(digest(), ['', '', false, false]);
  viaMenu(page, 'workspaces');
  assert.deepEqual(workspaces(), ['', '', true, false]);
});

// What the question about unsaved settings says, or null while it does not stand.
const asked = (page: Page): string | null => (page.$('nt-discard').hidden ? null : `${page.$('nt-discard-title').textContent} ${page.$('nt-discard-text').textContent}`);
const UNSAVED = 'Discard unsaved settings? What you changed on this page is not saved yet.';
const SCHEDULE = { times: ['08:00'], weekdays_only: true, language: 'English' };
const typeIn = (field: FakeElement, value: string): void => {
  field.focus();
  field.value = value;
  field.dispatch('input');
};
const followField = (page: Page, key: string): FakeElement => page.$('digest-follows').querySelectorAll('[data-follow]').find((node) => node.dataset.follow === key)!;
// Whether a click on Stats leaves the page at once; what asks is kept with Keep editing.
const leavesAtOnce = (page: Page): boolean => {
  const { hash } = page.location;
  page.$('open-stats').click();
  if (asked(page) === null) {
    assert.equal(page.location.hash, '#stats');
    return true;
  }
  assert.equal(asked(page), UNSAVED);
  page.$('nt-keep').click();
  assert.deepEqual([asked(page), page.location.hash], [null, hash]);
  return false;
};
// The page of Settings with the workspaces api and web and a schedule, or what extra gives instead.
async function openPart(part: string, extra: Record<string, unknown> = {}): Promise<{ page: Page; emit: (more?: Record<string, unknown>) => Promise<void> }> {
  const page = await openPage([], [], []);
  const data = { workspaces: [row103('api', { description: 'The shop backend.' }), row103('web')], handoff_default: 'checkout', digest: SCHEDULE, ...extra };
  const emit = async (more: Record<string, unknown> = {}): Promise<void> => {
    page.streams.at(-1)!.emit('workspaces', { ...data, ...more });
    await page.flush();
  };
  await emit();
  viaMenu(page, part);
  await page.flush();
  return { page, emit };
}

// The forms that ask, each with one edit and what it shows with and without it.
const DRAFTS: ReadonlyArray<{ name: string; part: string; edit: (page: Page) => FakeElement; value: (page: Page) => unknown; kept: unknown; dropped: unknown }> = [
  {
    name: 'a workspace that is added', part: 'workspaces',
    edit: (page) => { page.$('workspace-add-open').click(); typeIn(page.$('workspace-path'), '/srv/new'); return page.$('workspace-path'); },
    value: (page) => (page.$('workspace-form').hidden ? null : page.$('workspace-path').value), kept: '/srv/new', dropped: null,
  },
  {
    name: 'a workspace that is edited', part: 'workspaces',
    edit: (page) => { named(wsRow(page, 'api'), 'Edit').click(); typeIn(wsf(page, 'api', 'description'), 'Other.'); return wsf(page, 'api', 'description'); },
    value: (page) => (editForm(page, 'api') === null ? null : wsf(page, 'api', 'description').value), kept: 'Other.', dropped: null,
  },
  {
    name: 'the schedule alone', part: 'digest',
    edit: (page) => { typeIn(page.$('digest-at'), '09:00'); return page.$('digest-at'); },
    value: (page) => page.$('digest-at').value, kept: '09:00', dropped: '08:00',
  },
  {
    name: 'what the digest follows alone', part: 'digest',
    edit: (page) => { const box = followField(page, 'web:track'); box.focus(); box.checked = true; box.dispatch('change'); return box; },
    value: (page) => followField(page, 'web:track').checked, kept: true, dropped: false,
  },
];

for (const draft of DRAFTS) {
  test(`setup client: unsaved settings, ${draft.name}: every way out asks; Keep editing and Escape keep the page, the address, the draft and the focus, Discard drops the draft and goes on; a reload asks the browser's question`, async () => {
    const ways: Array<{ name: string; go: (page: Page) => unknown; to: string; back: string | null }> = [
      { name: 'the bar', go: (page) => page.$('open-stats').click(), to: '#stats', back: 'open-stats' },
      { name: 'New ticket', go: (page) => page.$('open-new-ticket').click(), to: '#new-ticket', back: 'open-new-ticket' },
      { name: 'the menu', go: (page) => viaMenu(page, 'skills'), to: '#settings/skills', back: 'open-settings' },
      { name: 'Workflows of the menu', go: (page) => viaMenu(page, 'workflows'), to: '#workflows', back: 'open-settings' },
      { name: 'the select', go: (page) => viaSelect(page, 'settings/worklog'), to: '#settings/worklog', back: 'page-select' },
      { name: 'a typed address', go: (page) => hashTo(page, '#stats'), to: '#stats', back: null },
      { name: 'Escape', go: (page) => { page.document.activeElement = null; page.key('Escape'); }, to: '#board', back: null },
    ];
    for (const way of ways) {
      const { page } = await openPart(draft.part);
      const inert = (): boolean[] => ['topbar', 'settings'].map((id) => page.$(id).hasAttribute('inert'));
      const here = page.location.hash;
      const field = draft.edit(page);
      assert.equal(page.window.dispatch('beforeunload', {}).returnValue, '', way.name);
      for (const answer of ['Keep editing', 'Escape'] as const) {
        field.focus();
        await way.go(page);
        assert.deepEqual([asked(page), page.document.activeElement, settingsPart(page), page.$('page-select').value, inert()], [UNSAVED, page.$('nt-keep'), draft.part, here.slice(1), [true, true]], `${way.name}, ${answer}`);
        if (answer === 'Escape') {
          page.key('Escape');
        } else {
          page.$('nt-keep').click();
        }
        await page.flush();
        assert.deepEqual([asked(page), page.location.hash, settingsPart(page), draft.value(page), inert()], [null, here, draft.part, draft.kept, [false, false]], `${way.name}, ${answer}`);
        assert.ok(way.back !== null ? page.document.activeElement === page.$(way.back) : page.$(`set-${draft.part}`).contains(page.document.activeElement), `${way.name}, ${answer}: the focus`);
      }
      await way.go(page);
      page.$('nt-discard-ok').click();
      await page.flush();
      assert.deepEqual([asked(page), page.location.hash, page.window.dispatch('beforeunload', {}).returnValue, inert()], [null, way.to, undefined, [false, false]], way.name);
      viaMenu(page, draft.part);
      assert.deepEqual([asked(page), settingsPart(page), draft.value(page)], [null, draft.part, draft.dropped], way.name);
      assert.equal(leavesAtOnce(page), true, way.name);
      assert.equal(posts(page).length, 0);
    }
  });
}

test('setup client: a plain click on a link of a page with unsaved settings asks before the browser follows it, also from Digest settings to the Digest; a click that opens a new tab, and the entry of the open page, ask nothing', async () => {
  const { page } = await openPart('digest');
  typeIn(page.$('digest-at'), '09:00');
  const link = page.$('settings-open-digest');
  const plain = { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  for (const modified of [{ ...plain, ctrlKey: true }, { ...plain, metaKey: true }, { ...plain, shiftKey: true }]) {
    assert.deepEqual([link.dispatch('click', modified).defaultPrevented, asked(page)], [false, null]);
  }
  viaMenu(page, 'digest');
  viaSelect(page, 'settings/digest');
  assert.deepEqual([asked(page), page.$('digest-at').value], [null, '09:00']);
  assert.deepEqual([link.dispatch('click', plain).defaultPrevented, asked(page), page.location.hash], [true, UNSAVED, '#settings/digest']);
  page.$('nt-keep').click();
  assert.deepEqual([page.document.activeElement, page.$('digest-at').value, page.location.hash], [link, '09:00', '#settings/digest']);
  link.dispatch('click', plain);
  page.$('nt-discard-ok').click();
  assert.equal(page.location.hash, '#digest');
  page.window.dispatch('hashchange');
  assert.deepEqual([page.$('digest').hidden, page.$('settings').hidden], [false, true]);
});

test('setup client: unsaved settings, three entries of the history, two steps back while the question stands: Keep editing returns to the form\'s entry, Discard opens the entry asked for last; neither adds or loses one', async () => {
  for (const answer of ['nt-keep', 'nt-discard-ok']) {
    const { page, browser } = await withHistory('#board', { workspaces: [row103('app')], handoff_default: 'checkout', digest: SCHEDULE });
    page.$('open-stats').click();
    viaMenu(page, 'digest');
    page.$('open-digest').click();
    browser.go(-1);
    await page.flush();
    const entries = ['#board', '#stats', '#settings/digest', '#digest'];
    assert.deepEqual([settingsPart(page), browser.hashes(), browser.index()], ['digest', entries, 2]);
    typeIn(page.$('digest-at'), '09:00');
    browser.go(-1);
    await page.flush();
    browser.go(-1);
    await page.flush();
    assert.deepEqual([asked(page), settingsPart(page), browser.index()], [UNSAVED, 'digest', 0]);
    page.$(answer).click();
    await page.flush();
    const kept = answer === 'nt-keep';
    assert.deepEqual([asked(page), settingsPart(page), page.$('board').hidden, page.$('digest-at').value, browser.hashes(), browser.index()], [null, kept ? 'digest' : null, kept, kept ? '09:00' : '08:00', entries, kept ? 2 : 0], answer);
    // Back and Forward go on over the same entries.
    if (kept) {
      browser.go(-1);
      await page.flush();
      page.$('nt-discard-ok').click();
      await page.flush();
      assert.deepEqual([page.$('stats').hidden, browser.hashes(), browser.index()], [false, entries, 1]);
      browser.go(1);
    } else {
      browser.go(2);
    }
    await page.flush();
    assert.deepEqual([settingsPart(page), page.$('digest-at').value, browser.hashes(), browser.index()], ['digest', '08:00', entries, 2], answer);
  }
});

// The save or the create that is out when Back asks, and what the form shows once it succeeded.
for (const { name, open, hash, send, answer, shows } of [
  {
    name: 'a workspace\'s Edit is saved', hash: '#settings/workspaces', open: (page: Page) => viaMenu(page, 'workspaces'),
    send: (page: Page) => {
      named(wsRow(page, 'app'), 'Edit').click();
      typeIn(wsf(page, 'app', 'description'), 'Sent.');
      editForm(page, 'app').dispatch('submit');
    },
    answer: (): unknown => ({ ok: true, result: row103('app', { description: 'Sent.' }) }),
    shows: (page: Page) => (page.$('settings').hidden || editForm(page, 'app') === null ? null : wsf(page, 'app', 'description').value === 'Sent.'),
  },
  {
    name: 'a new ticket is created', hash: '#new-ticket', open: (page: Page) => page.$('open-new-ticket').click(),
    send: (page: Page) => {
      fill(page, 'W-1', 'app');
      page.$('ticket-create').click();
    },
    answer: (): unknown => created('app', 'W-1'),
    shows: (page: Page) => (page.$('new-ticket').hidden ? null : page.$('ticket-title').value === ''),
  },
]) {
  test(`setup client: ${name} between two steps back: the question stands until it is answered; Keep editing returns to the form's entry, Discard opens the entry asked for last`, async () => {
    for (const button of ['nt-keep', 'nt-discard-ok']) {
      const { page, browser } = await withHistory('#board', { workspaces: [row103('app')], handoff_default: 'checkout', digest: SCHEDULE });
      page.$('open-stats').click();
      open(page);
      page.$('open-digest').click();
      browser.go(-1);
      await page.flush();
      const entries = ['#board', '#stats', hash, '#digest'];
      send(page);
      await page.flush();
      browser.go(-1);
      await page.flush();
      const question = asked(page);
      assert.notEqual(question, null);
      posts(page)[0]!.respond(200, answer());
      await page.flush();
      assert.deepEqual([asked(page), shows(page), browser.hashes(), browser.index()], [question, true, entries, 1], button);
      browser.go(-1);
      await page.flush();
      assert.deepEqual([asked(page), shows(page), page.$('board').hidden, browser.hashes(), browser.index()], [question, true, true, entries, 0], button);
      page.$(button).click();
      await page.flush();
      const kept = button === 'nt-keep';
      assert.deepEqual([asked(page), shows(page), page.$('board').hidden, browser.hashes(), browser.index()], [null, kept ? true : null, kept, entries, kept ? 2 : 0], button);
      // What was saved is no draft: the next step leaves at once.
      browser.go(kept ? -1 : 1);
      await page.flush();
      assert.deepEqual([asked(page), page.$('stats').hidden, browser.hashes(), browser.index()], [null, false, entries, 1], button);
    }
  });
}

test('setup client: unsaved settings, a step away and back to the form\'s own entry while the question stands: Keep editing stays there; Discard opens it without the draft', async () => {
  for (const answer of ['nt-keep', 'nt-discard-ok']) {
    const { page, browser } = await withHistory('#board', { workspaces: [row103('app')], handoff_default: 'checkout', digest: SCHEDULE });
    viaMenu(page, 'digest');
    typeIn(page.$('digest-at'), '09:00');
    browser.go(-1);
    await page.flush();
    browser.go(1);
    await page.flush();
    assert.equal(asked(page), UNSAVED);
    page.$(answer).click();
    await page.flush();
    assert.deepEqual([asked(page), settingsPart(page), page.$('digest-at').value, browser.hashes(), browser.index()], [null, 'digest', answer === 'nt-keep' ? '09:00' : '08:00', ['#board', '#settings/digest'], 1], answer);
  }
});

// Typed at the form or after a Back, where the browser drops the form's own entry.
for (const { name, back, typed, asks, kept, at } of [
  { name: 'at the form', back: 0, typed: '#digest', asks: ['#board', '#stats','#settings/digest', '#digest'], kept: ['#board', '#stats','#settings/digest', '#digest'], at: 2 },
  { name: 'after one Back', back: 1, typed: '#digest', asks: ['#board', '#stats','#digest'], kept: ['#board', '#stats','#digest', '#settings/digest'], at: 3 },
  { name: 'after two Backs', back: 2, typed: '#digest', asks: ['#board', '#digest'], kept: ['#board', '#digest', '#settings/digest'], at: 2 },
  { name: 'after one Back, the form\'s own', back: 1, typed: '#settings/digest', asks: ['#board', '#stats','#settings/digest'], kept: ['#board', '#stats','#settings/digest'], at: 2 },
]) {
  test(`setup client: unsaved settings, an address typed ${name}: Keep editing shows the form's address again, and a later Back asks and returns to it; Discard opens what was typed`, async () => {
    for (const answer of ['nt-keep', 'nt-discard-ok']) {
      const { page, browser } = await withHistory('#board', { workspaces: [row103('app')], handoff_default: 'checkout', digest: SCHEDULE });
      page.$('open-stats').click();
      viaMenu(page, 'digest');
      typeIn(page.$('digest-at'), '09:00');
      for (let step = 0; step < back; step += 1) {
        browser.go(-1);
        await page.flush();
      }
      browser.visit(typed);
      await page.flush();
      assert.deepEqual([asked(page), settingsPart(page), browser.hashes()], [UNSAVED, 'digest', asks], answer);
      page.$(answer).click();
      await page.flush();
      if (answer === 'nt-discard-ok') {
        assert.deepEqual([asked(page), page.location.hash, page.$('digest').hidden, page.$('digest-at').value, browser.hashes()], [null, typed, typed !== '#digest', '08:00', asks]);
        continue;
      }
      const form = [null, '#settings/digest', 'digest', '09:00', kept, at];
      const shown = (): unknown[] => [asked(page), page.location.hash, settingsPart(page), page.$('digest-at').value, browser.hashes(), browser.index()];
      assert.deepEqual(shown(), form);
      browser.go(-1);
      await page.flush();
      assert.equal(asked(page), UNSAVED);
      page.$('nt-keep').click();
      await page.flush();
      assert.deepEqual(shown(), form, 'after a later Back');
    }
  });
}

test('setup client: a workspace form is clean while it shows what it was opened with, also typed back, with another hand-over inherited, or after another session changed the workspace; another form asks before it takes its place; Close, Cancel and Escape in it do not', async () => {
  const { page, emit } = await openPart('workspaces');
  const back = (): void => viaMenu(page, 'workspaces');
  // Untouched: it leaves at once and is still open afterwards.
  page.$('workspace-add-open').click();
  assert.equal(leavesAtOnce(page), true);
  back();
  assert.equal(page.$('workspace-form').hidden, false);
  // The hand-over it shows is the factory's until a person chooses: another default is no change.
  await emit({ handoff_default: 'off' });
  assert.deepEqual([page.$('workspace-handoff').value, leavesAtOnce(page)], ['off', true]);
  back();
  page.$('workspace-handoff').value = 'checkout';
  page.$('workspace-handoff').dispatch('change');
  assert.equal(leavesAtOnce(page), false);
  page.$('workspace-handoff').value = 'off';
  page.$('workspace-handoff').dispatch('change');
  assert.equal(leavesAtOnce(page), true, 'chosen back');
  back();
  typeIn(page.$('workspace-name'), 'new');
  assert.equal(leavesAtOnce(page), false);
  typeIn(page.$('workspace-name'), '');
  assert.equal(leavesAtOnce(page), true, 'typed back');
  back();
  // Another form asks while this one has changes; Keep editing leaves this one.
  typeIn(page.$('workspace-name'), 'new');
  named(wsRow(page, 'web'), 'Edit').click();
  assert.deepEqual([asked(page), page.$('workspace-form').hidden, editForm(page, 'web')], [UNSAVED, false, null]);
  page.$('nt-keep').click();
  assert.deepEqual([page.$('workspace-name').value, page.document.activeElement === named(wsRow(page, 'web'), 'Edit')], ['new', true]);
  named(wsRow(page, 'web'), 'Edit').click();
  page.$('nt-discard-ok').click();
  assert.deepEqual([asked(page), page.$('workspace-form').hidden, editForm(page, 'web') !== null, page.document.activeElement === wsf(page, 'web', 'path')], [null, true, true, true]);
  typeIn(wsf(page, 'web', 'path'), '/srv/other');
  named(wsRow(page, 'api'), 'Edit').click();
  assert.equal(asked(page), UNSAVED);
  page.$('nt-keep').click();
  page.$('workspace-add-open').click();
  assert.equal(asked(page), UNSAVED);
  page.$('nt-discard-ok').click();
  assert.deepEqual([page.$('workspace-form').hidden, page.$('workspace-name').value, editForm(page, 'web')], [false, '', null]);
  // Close, Cancel and Escape drop the changes of their own form without a question.
  for (const [close, open] of [
    [() => page.$('workspace-add-open').click(), () => page.$('workspace-add-open').click()],
    [() => page.$('workspace-add-cancel').click(), () => page.$('workspace-add-open').click()],
    [() => page.$('workspace-name').dispatch('keydown', { key: 'Escape' }), () => page.$('workspace-add-open').click()],
  ] as const) {
    typeIn(page.$('workspace-name'), 'new');
    close();
    assert.deepEqual([asked(page), page.$('workspace-form').hidden], [null, true]);
    open();
    assert.equal(page.$('workspace-name').value, '');
  }
  page.$('workspace-add-cancel').click();
  for (const close of [
    () => named(wsRow(page, 'api'), 'Close').click(), () => wsf(page, 'api', 'cancel').click(), () => wsf(page, 'api', 'description').dispatch('keydown', { key: 'Escape' }),
  ]) {
    named(wsRow(page, 'api'), 'Edit').click();
    typeIn(wsf(page, 'api', 'description'), 'Other.');
    close();
    assert.deepEqual([asked(page), editForm(page, 'api')], [null, null]);
  }
  // Another session changes the workspace under an untouched form: it still shows what it was opened with.
  named(wsRow(page, 'api'), 'Edit').click();
  await emit({ workspaces: [row103('api', { description: 'By another session.' }), row103('web')] });
  assert.deepEqual([wsf(page, 'api', 'description').value, leavesAtOnce(page)], ['The shop backend.', true]);
  back();
  typeIn(wsf(page, 'api', 'description'), 'Other.');
  assert.equal(leavesAtOnce(page), false);
  typeIn(wsf(page, 'api', 'description'), 'The shop backend.');
  assert.equal(leavesAtOnce(page), true, 'typed back');
  back();
  assert.equal(wsf(page, 'api', 'description').value, 'The shop backend.', 'the untouched form is still open');
  // The workspace is removed while it is edited: its form goes with it, and nothing asks.
  typeIn(wsf(page, 'api', 'description'), 'Other.');
  await emit({ workspaces: [row103('web')] });
  assert.deepEqual([wsRows(page).length, page.$('workspace-list').querySelector('form'), leavesAtOnce(page)], [1, null, true]);
});

test('setup client: Escape in a workspace form while the question stands answers the question and keeps the form', async () => {
  const { page } = await openPart('workspaces');
  for (const [open, field] of [
    [() => page.$('workspace-add-open').click(), () => page.$('workspace-name')],
    [() => named(wsRow(page, 'api'), 'Edit').click(), () => wsf(page, 'api', 'description')],
  ] as const) {
    open();
    typeIn(field(), 'Typed');
    page.$('open-stats').click();
    assert.equal(asked(page), UNSAVED);
    field().focus();
    page.key('Escape');
    assert.deepEqual([asked(page), field().value, settingsPart(page)], [null, 'Typed', 'workspaces']);
    page.key('Escape');
    page.document.activeElement = null;
    page.$('open-stats').click();
    if (asked(page) !== null) {
      page.$('nt-discard-ok').click();
    }
    viaMenu(page, 'workspaces');
  }
});

test('setup client: a workspace form just saved is clean and still open after its page was left; a failed save keeps the draft; a registration closes Add; Discard closes a form', async () => {
  const { page } = await openPart('workspaces');
  const api = { description: 'The shop backend.' };
  named(wsRow(page, 'api'), 'Edit').click();
  typeIn(wsf(page, 'api', 'description'), 'Sent.');
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  posts(page)[0]!.respond(500, '');
  await page.flush();
  assert.deepEqual([leavesAtOnce(page), wsf(page, 'api', 'description').value], [false, 'Sent.']);
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: row103('api', { ...api, description: 'Sent.' }) });
  await page.flush();
  assert.equal(leavesAtOnce(page), true);
  viaMenu(page, 'workspaces');
  assert.equal(wsf(page, 'api', 'description').value, 'Sent.');
  // A save that answers after Discard updates the row and does not open the form again.
  typeIn(wsf(page, 'api', 'description'), 'Late.');
  editForm(page, 'api').dispatch('submit');
  await page.flush();
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  posts(page)[2]!.respond(200, { ok: true, result: row103('api', { ...api, description: 'Late.' }) });
  await page.flush();
  viaMenu(page, 'workspaces');
  assert.equal(editForm(page, 'api'), null, 'Discard closed the form');
  named(wsRow(page, 'api'), 'Edit').click();
  assert.deepEqual([wsf(page, 'api', 'description').value, leavesAtOnce(page)], ['Late.', true]);
  viaMenu(page, 'workspaces');
  // A registration closes the Add form that it was sent from, and nothing is left to ask about.
  page.$('workspace-add-open').click();
  page.$('workspace-name').value = 'docs';
  page.$('workspace-path').value = '/srv/docs';
  page.$('workspace-form').dispatch('submit');
  await page.flush();
  posts(page)[3]!.respond(200, { ok: true, result: { name: 'docs', path: '/srv/docs', liveJobs: 0, problem: null } });
  await page.flush();
  assert.deepEqual([page.$('workspace-form').hidden, leavesAtOnce(page)], [true, true]);
});

test('setup client: Digest settings are clean with a value typed back, the same times written another way, an empty saved schedule and after a Save; what Save would refuse is a change', async () => {
  const { page, emit } = await openPart('digest');
  const back = (): void => viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '08:00, 9');
  assert.equal(leavesAtOnce(page), false, 'refused by Save');
  typeIn(page.$('digest-at'), ' 08:00 ,');
  assert.equal(leavesAtOnce(page), true, 'the same times');
  back();
  assert.equal(page.$('digest-at').value, ' 08:00 ,');
  typeIn(page.$('digest-at'), '08:00');
  typeIn(followField(page, 'web:app'), 'shop');
  assert.equal(leavesAtOnce(page), false);
  typeIn(followField(page, 'web:app'), '');
  assert.equal(leavesAtOnce(page), true, 'typed back');
  back();
  typeIn(page.$('digest-language'), '');
  assert.equal(leavesAtOnce(page), false);
  typeIn(page.$('digest-language'), 'Deutsch');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, language: 'Deutsch' } });
  await page.flush();
  assert.equal(leavesAtOnce(page), true, 'saved');
  back();
  assert.equal(page.$('digest-language').value, 'Deutsch');
  // A saved schedule without a time: Save would refuse it, but it is what was saved.
  await emit({ digest: { ...SCHEDULE, times: [] } });
  assert.deepEqual([page.$('digest-at').value, leavesAtOnce(page)], ['', true]);
  back();
  typeIn(page.$('digest-at'), '07:00');
  assert.equal(leavesAtOnce(page), false);
  typeIn(page.$('digest-at'), '');
  assert.equal(leavesAtOnce(page), true, 'typed back to none');
});

test('setup client: what a Digest follows is clean when it was put back after another session changed the workspace; a second changed field, or a later change of the saved one, asks', async () => {
  const { page, emit } = await openPart('digest');
  const follow = async (key: string, on: boolean): Promise<void> => {
    followField(page, key).checked = on;
    followField(page, key).dispatch('change');
    await page.flush();
  };
  const other = { workspaces: [row103('api', { description: 'The shop backend.' }), row103('web', { app: 'shop', digest: { track: true, my_work: false } })] };
  await follow('web:track', true);
  typeIn(followField(page, 'web:app'), 'store');
  await emit(other);
  assert.equal(followField(page, 'web:app').value, 'store');
  typeIn(followField(page, 'web:app'), '');
  await follow('web:track', false);
  assert.equal(leavesAtOnce(page), true, 'put back');
  viaMenu(page, 'digest');
  // A field changed first after the other session's change starts at what it showed then.
  await follow('web:my_work', true);
  assert.equal(leavesAtOnce(page), false);
  await follow('web:my_work', false);
  assert.equal(leavesAtOnce(page), true);
});

test('setup client: typed back to the old values while a Digest Save is out, the times and a workspace are changes: the start of the form is what was saved', async () => {
  const { page } = await openPart('digest');
  const start = async (): Promise<void> => {
    typeIn(page.$('digest-at'), '09:00');
    typeIn(followField(page, 'web:app'), 'shop');
    page.$('digest-form').dispatch('submit');
    await page.flush();
  };
  await start();
  typeIn(page.$('digest-at'), '08:00');
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['09:00'] } });
  await page.flush();
  typeIn(followField(page, 'web:app'), '');
  posts(page)[1]!.respond(200, { ok: true, result: row103('web', { app: 'shop' }) });
  await page.flush();
  assert.deepEqual([page.$('digest-at').value, followField(page, 'web:app').value], ['08:00', '']);
  assert.equal(leavesAtOnce(page), false, 'both');
  typeIn(page.$('digest-at'), '09:00');
  assert.equal(leavesAtOnce(page), false, 'the workspace alone');
  typeIn(followField(page, 'web:app'), 'shop');
  assert.equal(leavesAtOnce(page), true, 'what was saved');
  viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '08:00');
  assert.equal(leavesAtOnce(page), false, 'the times alone');
});

test('setup client: a failed read of the workspaces leaves an open Edit form in place with its focus and what was typed', async () => {
  const { page, emit } = await openPart('workspaces');
  named(wsRow(page, 'api'), 'Edit').click();
  const row = wsRow(page, 'api');
  const field = wsf(page, 'api', 'description');
  typeIn(field, 'Half a wo');
  page.streams.at(-1)!.emit('dashboard-load-error', { kind: 'workspaces' });
  await page.flush();
  assert.match(page.$('workspaces-problem').textContent, /^The workspaces could not be read\. These are the last ones/);
  assert.deepEqual([page.$('workspaces-problem').hidden, wsRow(page, 'api') === row, page.document.activeElement === field, field.value], [false, true, true, 'Half a wo']);
  await emit();
  assert.deepEqual([page.$('workspaces-problem').hidden, wsf(page, 'api', 'description').value], [true, 'Half a wo']);
});

test('setup client: a Digest schedule that cannot be read at first: no Save starts, an edit from before the first read asks and Discard drops it for the empty form; the first schedule fills a form without edits and leaves one with edits alone', async () => {
  const { page, emit } = await openPart('digest', { digest: null });
  const problem = 'The digest\'s schedule could not be read. Save is off until the schedule can be read; the page reads it again by itself.';
  const shown = (): unknown[] => [page.$('digest-at').value, page.$('digest-problem').hidden ? '' : page.$('digest-problem').textContent, page.$('digest-save').disabled];
  assert.deepEqual([...shown(), leavesAtOnce(page)], ['', problem, true, true]);
  viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '09:00');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page).length, leavesAtOnce(page)], [0, false]);
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.deepEqual([...shown(), leavesAtOnce(page)], ['', problem, true, true]);
  viaMenu(page, 'digest');
  await emit({ digest: SCHEDULE });
  assert.deepEqual(shown(), ['08:00', '', false]);
  // The same with an edit: the first schedule leaves it, and Discard brings that schedule.
  const other = await openPart('digest', { digest: null });
  typeIn(other.page.$('digest-at'), '09:00');
  await other.emit({ digest: SCHEDULE });
  assert.deepEqual([other.page.$('digest-at').value, other.page.$('digest-save').disabled, leavesAtOnce(other.page)], ['09:00', false, false]);
  other.page.$('open-stats').click();
  other.page.$('nt-discard-ok').click();
  viaMenu(other.page, 'digest');
  assert.equal(other.page.$('digest-at').value, '08:00');
});

test('setup client: a Digest schedule that can no longer be read: the form keeps the last one, compares with it and gets it back by Discard; a Save under way that succeeds then counts as read, is the start of the form, and Save can start again', async () => {
  const { page, emit } = await openPart('digest');
  const problem = 'The digest\'s schedule could not be read. The form keeps what it shows. Save is off until the schedule can be read; the page reads it again by itself.';
  const shown = (): unknown[] => [page.$('digest-at').value, page.$('digest-problem').hidden ? '' : page.$('digest-problem').textContent, page.$('digest-save').disabled];
  await emit({ digest: null });
  assert.deepEqual([...shown(), leavesAtOnce(page)], ['08:00', problem, true, true]);
  viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '09:00');
  assert.equal(leavesAtOnce(page), false);
  typeIn(page.$('digest-at'), '08:00');
  assert.equal(leavesAtOnce(page), true, 'typed back');
  viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '09:00');
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.deepEqual(shown(), ['08:00', problem, true]);
  // The Save is sent while the schedule can be read, and answers while it cannot.
  await emit();
  typeIn(page.$('digest-at'), '10:00');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  await emit({ digest: null });
  assert.deepEqual(shown(), ['10:00', problem, true]);
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['10:00'] } });
  await page.flush();
  assert.match(page.$('digest-status').textContent, /^Saved \d\d:\d\d$/);
  assert.deepEqual([...shown(), leavesAtOnce(page)], ['10:00', '', false, true]);
  viaMenu(page, 'digest');
  typeIn(page.$('digest-at'), '11:00');
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.equal(page.$('digest-at').value, '10:00', 'Discard brings the saved schedule');
});

test('setup client: Discard during a Digest Save: the schedule on its way is saved, the workspace that waits behind it is not sent, and a new draft typed before the answer stays', async () => {
  const { page } = await openPart('digest');
  typeIn(page.$('digest-at'), '09:00');
  typeIn(followField(page, 'web:app'), 'shop');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.deepEqual(posts(page).map((request) => request.path), ['api/digest-settings']);
  page.$('open-stats').click();
  assert.equal(asked(page), UNSAVED);
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.deepEqual([page.$('digest-at').value, followField(page, 'web:app').value, page.$('digest-status').textContent], ['08:00', '', '']);
  typeIn(page.$('digest-language'), 'Deutsch');
  typeIn(followField(page, 'api:app'), 'store');
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['09:00'] } });
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('digest-language').value, followField(page, 'api:app').value, followField(page, 'web:app').value, page.$('digest-status').textContent, page.$('menu-digest').textContent], [1, 'Deutsch', 'store', '', '', '09:00']);
  assert.equal(leavesAtOnce(page), false);
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.deepEqual([page.$('digest-at').value, page.$('digest-language').value, followField(page, 'api:app').value], ['09:00', 'English', ''], 'the saved schedule stands');
});

test('setup client: a Digest Save that succeeds after Discard is what the new draft compares with: the old values typed again ask, the saved ones are clean, for the schedule and for a workspace', async () => {
  const { page } = await openPart('digest');
  // Leaves with Discard while the Save is out, and comes back.
  const discard = (): void => {
    page.$('open-stats').click();
    page.$('nt-discard-ok').click();
    viaMenu(page, 'digest');
  };
  typeIn(page.$('digest-at'), '09:00');
  typeIn(followField(page, 'web:app'), 'shop');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  discard();
  typeIn(page.$('digest-at'), '10:00');
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['09:00'] } });
  await page.flush();
  assert.deepEqual([page.$('digest-at').value, page.$('digest-status').textContent, posts(page).length, leavesAtOnce(page)], ['10:00', '', 1, false]);
  typeIn(page.$('digest-at'), '08:00');
  assert.equal(leavesAtOnce(page), false, 'the times from before the Save');
  typeIn(page.$('digest-at'), '09:00');
  assert.equal(leavesAtOnce(page), true, 'the saved times');
  viaMenu(page, 'digest');

  const track = (on: boolean): void => {
    followField(page, 'web:track').checked = on;
    followField(page, 'web:track').dispatch('change');
  };
  track(true);
  page.$('digest-form').dispatch('submit');
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/workspaces/web/edit');
  discard();
  track(true);
  track(false);
  posts(page)[1]!.respond(200, { ok: true, result: row103('web', { digest: { track: true, my_work: false } }) });
  await page.flush();
  assert.deepEqual([followField(page, 'web:track').checked, page.$('digest-status').textContent, leavesAtOnce(page)], [false, '', false], 'the workspace as before the Save');
  track(true);
  assert.equal(leavesAtOnce(page), true, 'the saved workspace');
});

test('setup client: Discard of a workspace\'s changes leaves a Digest Save that is still out alone:the workspace that waits behind it is sent, and its page says Saved', async () => {
  const { page } = await openPart('digest');
  typeIn(page.$('digest-at'), '09:00');
  typeIn(followField(page, 'web:app'), 'shop');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  // Typed back while the Save is out, so the page is left without a question.
  typeIn(page.$('digest-at'), '08:00');
  typeIn(followField(page, 'web:app'), '');
  viaMenu(page, 'workspaces');
  assert.deepEqual([asked(page), settingsPart(page)], [null, 'workspaces']);
  named(wsRow(page, 'api'), 'Edit').click();
  typeIn(wsf(page, 'api', 'description'), 'Other.');
  viaMenu(page, 'digest');
  assert.equal(asked(page), UNSAVED);
  page.$('nt-discard-ok').click();
  assert.deepEqual([settingsPart(page), page.$('digest-status').textContent], ['digest', 'Saving…']);
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['09:00'] } });
  await page.flush();
  assert.deepEqual(posts(page).map(({ path, body }) => [path, JSON.parse(body!)]), [['api/digest-settings', { times: ['09:00'] }], ['api/workspaces/web/edit', { app: 'shop' }]]);
  posts(page)[1]!.respond(200, { ok: true, result: row103('web', { app: 'shop' }) });
  await page.flush();
  assert.match(page.$('digest-status').textContent, /^Saved \d\d:\d\d$/);
  // What was typed back is a change against what was saved.
  assert.deepEqual([page.$('digest-at').value, followField(page, 'web:app').value, leavesAtOnce(page)], ['08:00', '', false]);
});

test('setup client: a Digest Save that fails in part keeps what was saved and the edits that failed; Discard goes back to the latest saved values', async () => {
  const { page } = await openPart('digest');
  typeIn(page.$('digest-at'), '09:00');
  typeIn(followField(page, 'web:app'), 'shop');
  page.$('digest-form').dispatch('submit');
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { ...SCHEDULE, times: ['09:00'] } });
  await page.flush();
  posts(page)[1]!.respond(400, { ok: false, error: { code: 'workspace_invalid', message: 'No.' } });
  await page.flush();
  assert.deepEqual([page.$('digest-status').textContent, page.$('digest-at').value, followField(page, 'web:app').value, leavesAtOnce(page)], ['Not saved: web: workspace_invalid: No.', '09:00', 'shop', false]);
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  viaMenu(page, 'digest');
  assert.deepEqual([page.$('digest-at').value, followField(page, 'web:app').value, page.$('digest-status').textContent, leavesAtOnce(page)], ['09:00', '', '', true]);
});

test('setup client: a workspace with a vision has a Vision ↗ link before Edit, in a new tab without the opener; it follows the workspaces event', async () => {
  const page = await openPage([], [{ ...workspace('bookshop'), vision: true }, workspace('web')], []);
  await openSettingsPage(page);
  const links = wsRow(page, 'bookshop').all().filter((element) => element.tagName === 'A');
  assert.equal(links.length, 1);
  const vision = links[0]!;
  assert.deepEqual([vision.textContent, vision.href, vision.target, vision.rel], ['Vision ↗', 'vision/bookshop', '_blank', 'noopener noreferrer']);
  const actions = vision.parentNode as FakeElement;
  assert.equal(actions.children.indexOf(vision), actions.children.indexOf(named(wsRow(page, 'bookshop'), 'Edit')) - 1);
  assert.equal(link(wsRow(page, 'web')), undefined);
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('bookshop'), workspace('web')] });
  await page.flush();
  assert.equal(link(wsRow(page, 'bookshop')), undefined);
});

const NEXT_KEY = 'The ticket\'s short name, also of its branch. This is the next free one.';
const KEY_SYNTAX = 'A key is 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.';
const keyHint = (page: Page): string | null => (page.$('ticket-key-hint').hidden ? null : page.$('ticket-key-hint').textContent);
const rowsOf = (textarea: FakeElement): number => (textarea as unknown as { rows: number }).rows;
// The line that stands in the choice of each planner, null where it is hidden.
const plannerLines = (page: Page): Array<string | null> => ['owner-chatgpt-line', 'owner-claude-line'].map((id) => (page.$(id).hidden ? null : page.$(id).textContent));

test('setup client: New ticket checks the key and the title before anything is sent, focusing the first invalid field; Create only posts the exact fields once, a blank request included; a taken key says so under the key and keeps the draft; created, the page goes back where it came from', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-4' }), workspace('web', 0, null, null, { suggested_key: null })], []);
  page.$('open-new-ticket').click();
  // The page: one title and its lede, Cancel, Who plans it with ChatGPT chosen.
  assert.deepEqual([page.$('nt-title').textContent, page.$('new-ticket').querySelector('.nt-lede')!.textContent], ['New ticket', 'Say what you want. A planner talks it through with you and writes the plan.']);
  assert.deepEqual([page.$('ticket-title').getAttribute('placeholder'), page.$('ticket-plan').textContent, page.$('ticket-create').textContent, page.$('ticket-check').hidden], ['What changes, in one line…', 'Create and plan', 'Create only', true]);
  assert.deepEqual([page.$('owner-chatgpt').checked, page.$('owner-claude').checked, page.$('owner-claude').value], [true, false, 'claude_code']);
  assert.deepEqual([page.$('ticket-actions-hint').textContent, plannerLines(page)], ['ChatGPT opens in a new tab. Create only: you plan it later.', ['You talk to it in your browser. It opens in a new tab.', null]]);
  assert.deepEqual([rowsOf(page.$('ticket-request')), page.$('ticket-image-hint').hidden], [4, false]);
  assert.equal(page.document.activeElement, page.$('ticket-title'));
  // The key: the workspace's suggestion, said so; another workspace without one leaves it empty and required.
  assert.deepEqual([page.$('ticket-key').value, keyHint(page), page.$('ticket-key-field').hidden, page.$('ticket-issue-field').hidden], ['APP-4', NEXT_KEY, false, true]);
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  assert.deepEqual([page.$('ticket-key').value, keyHint(page), page.$('ticket-key').getAttribute('required')], ['', KEY_SYNTAX, '']);
  // Nothing filled: no POST; the key says what it needs, the title too, and the key has the focus.
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page).length, 0);
  assert.deepEqual([page.$('ticket-key-error').textContent, page.$('ticket-key-error').hidden, page.$('ticket-key').getAttribute('aria-invalid')], ['Add a key: the ticket\'s name, such as ABC-123.', false, 'true']);
  assert.deepEqual([page.$('ticket-title-error').textContent, page.document.activeElement], ['Add a title: one line that says what changes.', page.$('ticket-key')]);
  // A key alone: the title is the first invalid field; a key the factory cannot take is one too.
  page.$('ticket-key').value = ' W-7 ';
  page.$('ticket-key').dispatch('input');
  assert.equal(page.$('ticket-key-error').hidden, true);
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.document.activeElement, page.$('ticket-status').textContent], [0, page.$('ticket-title'), 'Add a title: one line that says what changes.']);
  page.$('ticket-key').value = '../W-7';
  page.$('ticket-title').value = 'Seven';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.document.activeElement, page.$('ticket-key-error').textContent], [0, page.$('ticket-key'), KEY_SYNTAX]);
  // The words are optional: a blank request is sent as it is; a second click sends nothing more.
  page.$('ticket-key').value = ' W-7 ';
  page.$('ticket-title').value = ' Seven ';
  page.$('ticket-request').value = '';
  page.$('ticket-create').click();
  page.$('ticket-create').click();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/tickets', { workspace: 'web', ticket: 'W-7', title: 'Seven', request: '', owner: 'chatgpt', planning_source: 'planner' }]);
  assert.deepEqual([page.$('ticket-create').disabled, page.$('ticket-plan').disabled, page.$('ticket-status').textContent], [true, true, 'Creating the ticket…']);
  // Taken meanwhile: the message under the key, which gets the focus; the draft stays.
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'W-7 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([page.$('ticket-key-error').textContent, page.$('ticket-status').textContent, page.document.activeElement], ['W-7 exists: choose another key.', 'Not created: W-7 exists: choose another key.', page.$('ticket-key')]);
  assert.deepEqual([page.$('ticket-key').value, page.$('ticket-title').value, page.$('ticket-create').disabled, page.location.hash], [' W-7 ', ' Seven ', false, '#new-ticket']);
  // The same refusal while the user is in the menu Settings: the menu keeps the focus.
  page.$('ticket-create').click();
  await page.flush();
  page.$('open-settings').click();
  const item = page.document.activeElement!;
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'W-7 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([item.dataset.page, page.document.activeElement, page.$('settings-menu').hidden, page.$('ticket-key-error').textContent], ['settings/workspaces', item, false, 'W-7 exists: choose another key.']);
  page.key('Escape');
  // And while the question about leaving stands, which keeps it too.
  page.$('ticket-create').click();
  await page.flush();
  page.$('open-stats').click();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'W-7 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([page.$('nt-discard').hidden, page.document.activeElement], [false, page.$('nt-keep')]);
  page.$('nt-keep').click();
  // Another refusal says its code in the status line.
  const request = 'Make it so.\n\nWith "quotes" — ünïcödé 🚀 ';
  page.$('ticket-request').value = request;
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[3]!.body!).request, request);
  posts(page)[3]!.respond(400, { ok: false, error: { code: 'invalid_content', message: 'The title must be one line of 1 to 200 characters.' } });
  await page.flush();
  assert.equal(page.$('ticket-status').textContent, 'invalid_content: The title must be one line of 1 to 200 characters.');
  // Created: the toast says so, the form is cleared, and the page goes back to the board it came
  // from, where the new ticket's card is highlighted once the stream lists it.
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[4]!.respond(200, { ok: true, result: { workspace: 'web', ticket: 'W-7', path: '.software-factory/W-7.md', base: 'develop' } });
  await page.flush();
  assert.deepEqual([page.$('new-ticket').hidden, page.location.hash, page.$('ticket-status').textContent], [true, '#board', '']);
  assert.equal(page.$('toast-text').textContent, 'Ticket created: .software-factory/W-7.md in web (base develop). Plan it from its page.');
  assert.deepEqual([page.$('ticket-key').value, page.$('ticket-title').value, page.$('ticket-request').value, page.$('ticket-workspace').value], ['', '', '', 'web']);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7')], archived: [] });
  const card = page.$('list-waiting').querySelectorAll('.card').find((item) => item.dataset.ticket === 'web/W-7')!;
  assert.deepEqual([card.classList.contains('hl'), card.scrolledIntoView, page.document.activeElement === card], [true, 1, true]);
  assert.deepEqual(page.requests.filter((each) => each.path.startsWith('http')), []);
  // Claude, in a planner session: the choice goes with the request and the words follow it; Create
  // only starts no planner session without auto_planner.
  page.$('open-new-ticket').click();
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('owner-claude').dispatch('change');
  assert.deepEqual([page.$('ticket-actions-hint').textContent, plannerLines(page)],
    ['A Claude session starts on the factory. Create only: you plan it later.', [null, 'A planner session on the factory. You talk to it on the ticket\'s page.']]);
  fill(page, 'W-8');
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[5]!.body!), { workspace: 'web', ticket: 'W-8', title: 'Ticket W-8', request: 'Make it so.', owner: 'claude_code', planning_source: 'planner' });
  posts(page)[5]!.respond(200, created('web', 'W-8'));
  await page.flush();
  assert.equal(posts(page).length, 6);
  // Its card comes while the menu Settings is open: it is highlighted, and the menu keeps the focus.
  page.$('open-settings').click();
  const kept = page.document.activeElement!;
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7'), ticket('web/W-8')], archived: [] });
  const late = page.$('list-waiting').querySelectorAll('.card').find((node) => node.dataset.ticket === 'web/W-8')!;
  assert.deepEqual([late.classList.contains('hl'), kept.dataset.page, page.document.activeElement === kept, page.$('settings-menu').hidden], [true, 'settings/workspaces', true, false]);
  // The same for the rest of the bar and for the skip link: a select, an entry, the link.
  const listed = [ticket('web/W-7'), ticket('web/W-8')];
  for (const [index, id] of ['page-select', 'workspace-filter', 'open-stats', 'skip'].entries()) {
    const key = `W-${20 + index}`;
    page.$('open-new-ticket').click();
    fill(page, key);
    page.$('ticket-create').click();
    await page.flush();
    posts(page).at(-1)!.respond(200, created('web', key));
    await page.flush();
    assert.deepEqual([page.location.hash, page.document.activeElement?.id], ['#board', 'board-title'], key);
    page.$(id).focus();
    listed.push(ticket(`web/${key}`));
    page.streams.at(-1)!.emit('tickets', { tickets: [...listed], archived: [] });
    const shown = page.$('list-waiting').querySelectorAll('.card').find((node) => node.dataset.ticket === `web/${key}`)!;
    assert.deepEqual([shown.classList.contains('hl'), shown.scrolledIntoView, page.document.activeElement?.id], [true, 1, id], `the card of ${key} arrives with the focus on ${id}`);
  }
});

test('setup client: #new-ticket opens the page directly and Cancel and Escape go to the Board, its heading focused; with a draft, Back or Forward, the page select, Settings and a reload ask first; Keep editing puts the page\'s entry back, Discard follows the route asked for', async () => {
  // Direct entry (the page loaded at #new-ticket): the page, and leaving a clean form goes to the Board.
  for (const leave of [(direct: Page) => direct.$('nt-cancel').click(), (direct: Page) => {
    direct.document.activeElement = null;
    direct.key('Escape');
  }]) {
    const direct = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined));
    direct.location.hash = '#new-ticket';
    direct.document.dispatch('DOMContentLoaded');
    await direct.flush();
    direct.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'APP-1' })] });
    direct.streams.at(-1)!.emit('tickets', { tickets: [] });
    await direct.flush();
    assert.deepEqual([direct.$('new-ticket').hidden, direct.$('ticket-key').value, direct.location.hash], [false, 'APP-1', '#new-ticket']);
    leave(direct);
    assert.deepEqual([direct.location.hash, direct.$('board').hidden, direct.$('new-ticket').hidden, direct.document.activeElement], ['#board', false, true, direct.$('board-title')]);
  }

  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-1' })], []);
  const hashTo = async (hash: string): Promise<void> => {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
  };
  // Reached by its hash from the filtered board: Cancel goes back there.
  page.$('workspace-filter').value = 'app';
  page.$('workspace-filter').dispatch('change');
  assert.equal(page.location.hash, '#board?ws=app');
  await hashTo('#new-ticket');
  page.$('nt-cancel').click();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, page.$('workspace-filter').value], ['#board?ws=app', true, 'app']);
  // Reached by its hash or by Back or Forward from another page: Cancel goes back to that page, not the Board.
  // An old address of Goals leads back to Stats, which opened for it.
  for (const [from, to] of [['#stats', '#stats'], ['#goals', '#stats'], ['#workflow', '#workflow']] as const) {
    await hashTo(from);
    await hashTo('#new-ticket');
    page.$('nt-cancel').click();
    assert.deepEqual([page.location.hash, page.$(to.slice(1)).hidden, page.$('new-ticket').hidden, page.$('board').hidden], [to, false, true, true], from);
  }
  await hashTo('#board?ws=app');
  // No draft: Back goes at once, and a reload asks nothing.
  await hashTo('#new-ticket');
  assert.equal(page.window.dispatch('beforeunload', {}).returnValue, undefined);
  await hashTo('#board');
  assert.deepEqual([page.$('new-ticket').hidden, page.$('nt-discard').hidden], [true, true]);
  // A draft: a reload asks (the browser's question).
  await hashTo('#new-ticket');
  page.$('ticket-title').value = 'Half a thought';
  page.$('ticket-title').focus();
  assert.equal(page.window.dispatch('beforeunload', {}).returnValue, '');
  // Back to the board's entry: held; Keep editing puts the page's entry back and the focus on Title.
  await hashTo('#board?ws=app');
  assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden, page.$('board').hidden], [false, false, true]);
  const pushed = page.pushed.length;
  page.$('nt-keep').click();
  assert.deepEqual([page.location.hash, page.pushed.slice(pushed), page.document.activeElement, page.$('ticket-title').value], ['#new-ticket', ['#new-ticket'], page.$('ticket-title'), 'Half a thought']);
  // Discard: the route asked for (the board with its filter), the draft gone.
  await hashTo('#board?ws=app');
  page.$('nt-discard-ok').click();
  assert.deepEqual([page.location.hash, page.$('board').hidden, page.$('cols').hidden, page.$('workspace-filter').value, page.$('new-ticket').hidden], ['#board?ws=app', false, false, 'app', true]);
  page.$('open-new-ticket').click();
  assert.equal(page.$('ticket-title').value, '');
  // The phone's page select and the menu Settings ask too; Keep editing leaves the select on the page shown.
  page.$('ticket-request').value = 'Words.';
  page.$('page-select').value = 'stats';
  page.$('page-select').dispatch('change');
  assert.deepEqual([page.$('nt-discard').hidden, page.location.hash, page.$('page-select').value], [false, '#new-ticket', '']);
  page.key('Escape');
  page.$('open-settings').click();
  menuWorkspaces(page).click();
  assert.deepEqual([page.$('nt-discard').hidden, page.$('settings').hidden], [false, true]);
  page.$('nt-discard-ok').click();
  assert.deepEqual([page.$('settings').hidden, page.location.hash, page.$('ticket-request').value], [false, '#settings/workspaces', '']);
  // Escape outside the fields is Cancel; with nothing typed it leaves at once.
  page.$('open-new-ticket').click();
  page.document.activeElement = null;
  page.key('Escape');
  assert.equal(page.$('new-ticket').hidden, true);
});

for (const source of ['planner', 'jira'] as const) {
  const form = source === 'jira' ? 'the form of a workspace that plans in Jira' : 'an ordinary form';
  test(`setup client: a begun New ticket asks at a link of the bar, an item of the menu Settings and the page select, in ${form}; meanwhile the bar, the skip link and the form are inert; Keep editing puts the focus back on what was chosen, Discard opens it`, async () => {
    const page = await openPage([], [workspace('app', 0, null, null, { planning_source: source })], []);
    const draft = source === 'jira' ? 'ticket-issue' : 'ticket-title';
    const inert = (): boolean[] => ['topbar', 'skip', 'new-ticket'].map((id) => page.$(id).hasAttribute('inert'));
    const ways: Array<{ choose: () => void; back: string; to: string; focus: string | null }> = [
      { choose: () => page.$('open-stats').click(), back: 'open-stats', to: '#stats', focus: null },
      { choose: () => { page.$('open-settings').click(); page.$('menu-skills').closest('a')!.click(); }, back: 'open-settings', to: '#settings/skills', focus: 'set-skills-title' },
      { choose: () => { page.$('page-select').value = 'settings/digest'; page.$('page-select').dispatch('change'); }, back: 'page-select', to: '#settings/digest', focus: 'page-select' },
    ];
    for (const { choose, back, to, focus } of ways) {
      page.$('open-new-ticket').click();
      assert.equal(page.document.activeElement, page.$(draft), 'the first field has the focus');
      page.$(draft).value = 'ABC-1';
      page.$(draft).dispatch('input');
      choose();
      assert.deepEqual([page.$('nt-discard').hidden, page.location.hash, page.document.activeElement, inert()], [false, '#new-ticket', page.$('nt-keep'), [true, true, true]], to);
      assert.deepEqual([page.$('settings-menu').hidden, page.$('page-select').value, page.$('open-new-ticket').getAttribute('aria-current')], [true, '', 'page'], `${to}: the bar still shows the form`);
      page.$('nt-keep').click();
      assert.deepEqual([page.$('nt-discard').hidden, page.location.hash, page.document.activeElement, inert(), page.$(draft).value], [true, '#new-ticket', page.$(back), [false, false, false], 'ABC-1'], to);
      choose();
      page.$('nt-discard-ok').click();
      await page.flush();
      assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden, page.location.hash, inert()], [true, true, to, [false, false, false]], to);
      if (focus !== null) {
        assert.equal(page.document.activeElement, page.$(focus), to);
      }
    }
  });

  test(`setup client: Keep editing with the field that had the focus gone meanwhile puts it on the first field of ${form}`, async () => {
    const other = source === 'jira' ? 'planner' : 'jira';
    const page = await openPage([], [workspace('app', 0, null, null, { planning_source: other })], []);
    page.$('open-new-ticket').click();
    const field = page.$(other === 'jira' ? 'ticket-issue' : 'ticket-title');
    field.value = 'ABC-1';
    field.dispatch('input');
    field.focus();
    page.location.hash = '#goals';
    page.window.dispatch('hashchange');
    assert.equal(page.$('nt-discard').hidden, false);
    // The workspace plans otherwise from here on, so the form hides that field.
    page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { planning_source: source })] });
    await page.flush();
    page.$('nt-keep').click();
    assert.equal(page.document.activeElement, page.$(source === 'jira' ? 'ticket-issue' : 'ticket-title'));
    // Asked for by the old address of Goals, Discard opens Stats.
    page.$(source === 'jira' ? 'ticket-issue' : 'ticket-title').value = 'ABC-2';
    page.$(source === 'jira' ? 'ticket-issue' : 'ticket-title').dispatch('input');
    page.location.hash = '#goals';
    page.window.dispatch('hashchange');
    page.$('nt-discard-ok').click();
    await page.flush();
    assert.deepEqual([page.$('new-ticket').hidden, page.$('stats').hidden, page.location.hash], [true, false, '#stats']);
  });
}

// A browser's history for the page (the fake page's keeps no entries): the entries with their
// states, the current one, pushState dropping the entries after it, replaceState without a URL
// keeping the entry's, and go (Back and Forward) firing hashchange afterwards, as a browser does.
function browserHistory(): { history: object; open(page: Page, hash: string): void; go(step: number): void; visit(hash: string): void; hashes(): string[]; index(): number } {
  const entries: Array<{ hash: string; state: unknown }> = [];
  let at = 0;
  let page: Page | null = null;
  const go = (step: number): void => {
    at += step;
    page!.location.hash = entries[at]!.hash;
    setImmediate(() => page!.window.dispatch('hashchange'));
  };
  const history = {
    get state(): unknown {
      return entries[at]!.state;
    },
    get length(): number {
      return entries.length;
    },
    pushState(state: unknown, _title: string, url: string): void {
      entries.splice(at + 1, entries.length, { hash: url, state });
      at += 1;
      page!.location.hash = url;
    },
    replaceState(state: unknown, _title: string, url?: string): void {
      entries[at] = { hash: url ?? entries[at]!.hash, state };
      page!.location.hash = entries[at]!.hash;
    },
    go,
  };
  return {
    history,
    open(bound, hash) {
      page = bound;
      entries.push({ hash, state: null });
      bound.location.hash = hash;
    },
    go,
    // An address typed into the bar, or a link that the browser follows: a new entry without a state.
    visit(hash) {
      entries.splice(at + 1, entries.length, { hash, state: null });
      go(1);
    },
    hashes: () => entries.map((entry) => entry.hash),
    index: () => at,
  };
}

// The page as a tab opens it at the hash, with that history and the workspaces of the first event.
async function withHistory(hash: string, workspaces: Record<string, unknown> = { workspaces: [workspace('app')] }): Promise<{ page: Page; browser: ReturnType<typeof browserHistory> }> {
  const browser = browserHistory();
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined), undefined, { history: browser.history });
  browser.open(page, hash);
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  page.streams.at(-1)!.emit('workspaces', workspaces);
  page.streams.at(-1)!.emit('tickets', { tickets: [] });
  await page.flush();
  return { page, browser };
}

test('setup client: with a draft, Back to the board entry the page loaded at, or to one the search typed into, is held; Keep editing goes forward to the page\'s own entry, the entries after it kept (Fix 7, R9)', async () => {
  for (const search of ['', 'half']) {
    const browser = browserHistory();
    const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined), undefined, { history: browser.history });
    browser.open(page, '#board');
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'APP-1' })] });
    page.streams.at(-1)!.emit('tickets', { tickets: [] });
    await page.flush();
    const board = search === '' ? '#board' : `#board?q=${search}`;
    if (search !== '') {
      // The search's typing replaces the board's entry.
      page.$('board-search').value = search;
      page.$('board-search').dispatch('input');
    }
    assert.deepEqual([browser.hashes(), browser.index()], [[board], 0]);
    // New ticket, Cancel of the clean form (a board entry after the page's), Back to the page, a draft.
    page.$('open-new-ticket').click();
    page.$('nt-cancel').click();
    browser.go(-1);
    await page.flush();
    assert.deepEqual([page.$('new-ticket').hidden, page.location.hash], [false, '#new-ticket']);
    page.$('ticket-title').value = 'Half a thought';
    assert.deepEqual([browser.hashes(), browser.index()], [[board, '#new-ticket', board], 1]);
    // Back to the first board entry: held; Keep editing goes forward to the page's entry, no new one.
    browser.go(-1);
    await page.flush();
    assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden, page.location.hash], [false, false, board], search);
    page.$('nt-keep').click();
    await page.flush();
    assert.deepEqual([browser.hashes(), browser.index(), page.location.hash, page.$('nt-discard').hidden, page.$('new-ticket').hidden, page.$('ticket-title').value], [[board, '#new-ticket', board], 1, '#new-ticket', true, false, 'Half a thought'], search);
    // Forward onto the later board entry: held; Keep editing steps back to the page's entry.
    browser.go(1);
    await page.flush();
    assert.equal(page.$('nt-discard').hidden, false);
    page.$('nt-keep').click();
    await page.flush();
    assert.deepEqual([browser.hashes(), browser.index(), page.location.hash, page.$('ticket-title').value], [[board, '#new-ticket', board], 1, '#new-ticket', 'Half a thought'], search);
  }
});

test('setup client: an untouched key follows each workspaces payload, a typed one stays; its hint says the next free key only while the field holds it; plain Enter creates nothing, Ctrl+Enter is Create and plan', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-4' })], []);
  page.$('open-new-ticket').click();
  const stream = page.streams.at(-1)!;
  stream.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'APP-5' })] });
  assert.equal(page.$('ticket-key').value, 'APP-5');
  for (const [typed, says] of [['', KEY_SYNTAX], ['APP-5', NEXT_KEY], ['APP-9', KEY_SYNTAX]] as const) {
    page.$('ticket-key').value = typed;
    page.$('ticket-key').dispatch('input');
    assert.equal(keyHint(page), says, typed);
  }
  stream.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'APP-6' })] });
  assert.deepEqual([page.$('ticket-key').value, keyHint(page)], ['APP-9', KEY_SYNTAX]);
  page.$('ticket-title').value = 'Nine';
  // The form's submit (Enter in a field) is not an action.
  const submit = page.$('ticket-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([submit.defaultPrevented, posts(page).length], [true, 0]);
  // On a link of the bar, on the skip link and on the link under the steps Ctrl+Enter is the browser's,
  // which opens a tab.
  for (const id of ['open-stats', 'skip', 'nt-flow-link']) {
    page.$(id).focus();
    assert.equal(page.key('Enter', { ctrlKey: true }).defaultPrevented, false, id);
  }
  await page.flush();
  assert.deepEqual([posts(page).length, page.opened.length], [0, 0]);
  // Ctrl+Enter in a field: Create and plan, the ChatGPT tab opened in the key's own call.
  page.$('ticket-title').focus();
  const key = page.key('Enter', { ctrlKey: true });
  assert.deepEqual([key.defaultPrevented, page.opened.length], [true, 1]);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { workspace: 'app', ticket: 'APP-9', title: 'Nine', request: '', owner: 'chatgpt', planning_source: 'planner' });
  posts(page)[0]!.respond(200, created('app', 'APP-9'));
  await page.flush();
  // Created: the next untouched key is the payload's again.
  assert.equal(page.$('ticket-key').value, 'APP-6');
  stream.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'APP-10' })] });
  assert.equal(page.$('ticket-key').value, 'APP-10');
  // Cmd+Enter is Create and plan too.
  page.$('open-new-ticket').click();
  page.$('ticket-title').value = 'Ten';
  assert.equal(page.key('Enter', { metaKey: true }).defaultPrevented, true);
  await page.flush();
  assert.deepEqual(sentTickets(page).map(({ ticket: key }) => key), ['APP-9', 'APP-10']);
});

test('setup client: Fill from Jira posts {} for the typed issue once, says Reading the issue…, keeps the actions off meanwhile, fills an empty title and appends the issue after the typed words; a refusal changes no field', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { jira_available: true }), workspace('web', 0, null, null, { jira_available: true, suggested_key: 'WEB-3' })], []);
  const status = (): string => page.$('ticket-status').textContent;
  const fields = (): string[] => [page.$('ticket-title').value, page.$('ticket-request').value];
  const busy = (): boolean[] => [page.$('ticket-fill').disabled, page.$('ticket-create').disabled, page.$('ticket-plan').disabled];
  const imported = 'Imported by the factory from ABC-123 (https://example.atlassian.net/browse/ABC-123).\n';
  const answer = (images: unknown[], title = 'Export the report as CSV') => ({ ok: true, result: { ticket: 'ABC-123', title, request: imported, images } });
  page.$('open-new-ticket').click();
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  // A workspace that reads its issues: the Jira issue with Fill from Jira, and the Key while the issue is empty.
  assert.deepEqual([page.$('ticket-issue-field').hidden, page.$('ticket-fill').hidden, page.$('ticket-fill').textContent, page.$('ticket-key-field').hidden, page.$('ticket-key').value], [false, false, 'Fill from Jira', false, 'WEB-3']);
  // No issue: nothing sent, the issue says what it needs.
  page.$('ticket-issue').value = '  ';
  page.$('ticket-fill').click();
  await page.flush();
  assert.equal(posts(page).length, 0);
  assert.equal(page.$('ticket-issue-error').textContent, 'Type the Jira issue first, such as ABC-123, then press Fill from Jira.');
  // A typed issue is the key: Key hides.
  page.$('ticket-issue').value = ' ABC-123 ';
  page.$('ticket-issue').dispatch('input');
  assert.deepEqual([page.$('ticket-key-field').hidden, page.$('ticket-issue-error').hidden], [true, true]);
  // One read; while it runs the buttons are off, a second click and the actions send nothing.
  page.$('ticket-request').value = 'My words.';
  page.$('ticket-fill').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/tickets/web/ABC-123/import', {}]);
  assert.deepEqual(busy(), [true, true, true]);
  page.$('ticket-fill').click();
  page.$('ticket-fill').dispatch('click');
  page.$('ticket-create').dispatch('click');
  page.$('ticket-plan').dispatch('click');
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.equal(status(), 'Reading the issue…');
  posts(page)[0]!.respond(200, answer([{ name: 'mockup.png', url: 'https://example.atlassian.net/x' }]));
  await page.flush();
  assert.deepEqual(fields(), ['Export the report as CSV', `My words.\n\n${imported}`]);
  assert.equal(status(), 'Filled from ABC-123: read the title and your words, then create the ticket. The issue has 1 image the factory cannot attach: the request lists it; paste it into this form or on the ticket\'s page.');
  assert.deepEqual(busy(), [false, false, false]);
  assert.deepEqual([page.$('ticket-issue').value, page.$('ticket-workspace').value, page.$('owner-chatgpt').checked], [' ABC-123 ', 'web', true]);
  // II3-3: a typed title stays, an empty request becomes the issue's; no images, no images sentence.
  page.$('ticket-title').value = 'Mine';
  page.$('ticket-request').value = ' \n ';
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[1]!.respond(200, answer([]));
  await page.flush();
  assert.deepEqual(fields(), ['Mine', imported]);
  assert.equal(status(), 'Filled from ABC-123: read the title and your words, then create the ticket.');
  // Words typed while the issue is read stay: the fields are read when the answer comes.
  page.$('ticket-title').value = '';
  page.$('ticket-request').value = '';
  page.$('ticket-fill').click();
  await page.flush();
  page.$('ticket-title').value = 'Typed meanwhile';
  page.$('ticket-request').value = 'Mine too.  \n';
  posts(page)[2]!.respond(200, answer([{ name: 'a.png', url: 'https://example.atlassian.net/a' }, { name: 'b.png', url: 'https://example.atlassian.net/b' }], 'Not this'));
  await page.flush();
  assert.deepEqual(fields(), ['Typed meanwhile', `Mine too.\n\n${imported}`]);
  assert.equal(status(), 'Filled from ABC-123: read the title and your words, then create the ticket. The issue has 2 images the factory cannot attach: the request lists them; paste them into this form or on the ticket\'s page.');
  // II3-4: a refusal shows its code and message, and no field changes.
  const before = fields();
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[3]!.respond(403, { ok: false, error: { code: 'issue_import_refused', message: 'Not allowed by your Atlassian allowlist: issueIdOrKey=\'ABC-123\': project ABC is not allowed.' } });
  await page.flush();
  assert.equal(status(), 'issue_import_refused: Not allowed by your Atlassian allowlist: issueIdOrKey=\'ABC-123\': project ABC is not allowed.');
  assert.deepEqual(fields(), before);
  assert.deepEqual(busy(), [false, false, false]);
  // Create only posts the issue as the key with the filled title and words as the form holds them.
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page).length, 5);
  assert.deepEqual([posts(page)[4]!.path, JSON.parse(posts(page)[4]!.body!)], ['api/tickets', { workspace: 'web', ticket: 'ABC-123', title: 'Typed meanwhile', request: `Mine too.\n\n${imported}`, owner: 'chatgpt', planning_source: 'planner' }]);
  assert.equal(page.$('ticket-fill').disabled, true);
  posts(page)[4]!.respond(200, created('web', 'ABC-123'));
  await page.flush();
  assert.equal(page.$('ticket-fill').disabled, false);
  assert.deepEqual(page.requests.filter((request) => request.path.startsWith('http')), []);
});

test('setup client: a Fill answered after its draft was discarded fills nothing and says nothing; a create of a discarded draft opens no tab or page, starts no planner, attaches no image, and its refusal stays off the new draft', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { jira_available: true })], []);
  page.$('open-new-ticket').click();
  page.$('ticket-issue').value = 'ABC-1';
  page.$('ticket-issue').dispatch('input');
  page.$('ticket-fill').click();
  await page.flush();
  // Cancel with the issue typed asks; Discard leaves for the board.
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  assert.equal(page.location.hash, '#board');
  posts(page)[0]!.respond(200, { ok: true, result: { ticket: 'ABC-1', title: 'Late', request: 'Late.\n', images: [], jira_points: null } });
  await page.flush();
  page.$('open-new-ticket').click();
  assert.deepEqual([page.$('ticket-title').value, page.$('ticket-request').value, page.$('ticket-issue').value, page.$('ticket-status').textContent], ['', '', '', '']);
  // A Claude Create and plan with an image, discarded while it is created: the ticket is created,
  // the toast says so; no image goes up, no planner starts, nothing opens.
  page.$('ticket-key').value = 'W-1';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'One';
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('ticket-title').dispatch('paste', { clipboardData: files(new File([PNG], 'a.png', { type: 'image/png' })) });
  await page.flush();
  assert.equal(thumbs(page).length, 1);
  page.$('ticket-plan').click();
  await page.flush();
  page.$('open-digest').click();
  page.$('nt-discard-ok').click();
  posts(page)[1]!.respond(200, created('web', 'W-1'));
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#digest');
  assert.equal(page.$('toast-text').textContent, DISCARDED_CREATE('web', 'W-1'));
  assert.equal(posts(page).length, 2);
  // A ChatGPT Create and plan discarded while it is created: its tab closes, no conversation is read.
  page.$('open-new-ticket').click();
  page.$('owner-claude').checked = false;
  page.$('owner-chatgpt').checked = true;
  fill(page, 'W-2');
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(page.opened.length, 1);
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  posts(page)[2]!.respond(200, created('web', 'W-2'));
  await page.flush();
  assert.deepEqual([page.opened[0]!.tab!.closed, pageReads(page, 'web/W-2').length, page.$('toast-text').textContent], [true, 0, DISCARDED_CREATE('web', 'W-2')]);
  // A refusal of a discarded draft: the new draft gets no error, keeps its words and its focus.
  page.$('open-new-ticket').click();
  fill(page, 'W-3');
  page.$('ticket-create').click();
  await page.flush();
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  page.$('open-new-ticket').click();
  page.$('ticket-title').value = 'Next';
  page.$('ticket-title').focus();
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'W-3 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([page.$('ticket-status').textContent, page.$('ticket-key-error').hidden, page.$('ticket-key').getAttribute('aria-invalid'), page.$('ticket-title').value, page.document.activeElement], ['', true, null, 'Next', page.$('ticket-title')]);
  assert.equal(posts(page).length, 4);
});

const DISCARDED_CREATE = (workspaceName: string, name: string): string => `Ticket created before the discard: .software-factory/${name}.md in ${workspaceName}. No image was attached and nothing was started: open it from the board.`;

test('setup client: a draft discarded while its images go up starts no planner, check or tab, opens no page and leaves the new draft\'s status alone; the toast says what went up', async () => {
  const page = await openPage([], [workspace('web'), workspace('jira', 0, null, null, { planning_source: 'jira' })], []);
  const paste = async (): Promise<void> => {
    page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'a.png', { type: 'image/png' })) });
    await page.flush();
  };
  const IMAGE = { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } };
  // A Claude Create and plan with an image: discarded while the image goes up, then a new draft is begun.
  page.$('open-new-ticket').click();
  fill(page, 'W-1');
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  await paste();
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, created('web', 'W-1'));
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[1]!.path, page.$('ticket-status').textContent], [2, 'api/tickets/web/W-1/attachments?name=1.png', 'Ticket created; attaching 1 image…']);
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  page.$('open-new-ticket').click();
  page.$('ticket-title').value = 'Next';
  page.$('ticket-title').dispatch('input');
  posts(page)[1]!.respond(200, IMAGE);
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1')], archived: [] });
  await page.flush();
  assert.deepEqual([posts(page).length, page.location.hash, page.$('ticket-title').value, page.$('ticket-status').textContent], [2, '#new-ticket', 'Next', '']);
  assert.equal(page.$('toast-text').textContent, 'Ticket created before the discard: .software-factory/W-1.md in web. 1 image attached and nothing was started: open it from the board.');
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  // A ChatGPT Create and plan: discarded while the image goes up, its tab closes and no conversation is read.
  page.$('open-new-ticket').click();
  fill(page, 'W-2');
  page.$('owner-claude').checked = false;
  page.$('owner-chatgpt').checked = true;
  await paste();
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[2]!.respond(200, created('web', 'W-2'));
  await page.flush();
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  posts(page)[3]!.respond(200, IMAGE);
  await page.flush();
  assert.deepEqual([page.opened.at(-1)!.tab!.closed, pageReads(page, 'web/W-2').length, posts(page).length], [true, 0, 4]);
  // A Claude Create only in a workspace with auto_planner: discarded while the image goes up, no planner starts and no page opens.
  page.$('open-new-ticket').click();
  fill(page, 'W-3');
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  await paste();
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[4]!.respond(200, createdAutoPlanner('web', 'W-3'));
  await page.flush();
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  const hash = page.location.hash;
  posts(page)[5]!.respond(200, IMAGE);
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-3')], archived: [] });
  await page.flush();
  assert.deepEqual([posts(page).length, page.location.hash, hash === '#new-ticket'], [6, hash, false]);
  // A Jira Create and check: discarded while its image goes up (and fails), no check is posted; the toast says what failed.
  page.$('open-new-ticket').click();
  page.$('ticket-workspace').value = 'jira';
  page.$('ticket-workspace').dispatch('change');
  await page.flush();
  page.$('ticket-issue').value = 'ABC-1';
  page.$('ticket-issue').dispatch('input');
  await paste();
  page.$('ticket-check').click();
  await page.flush();
  posts(page)[6]!.respond(200, { ok: true, result: { workspace: 'jira', ticket: 'ABC-1', path: '.software-factory/ABC-1.md', base: 'main', planning_source: 'jira' } });
  await page.flush();
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  posts(page)[7]!.respond(413, { ok: false, error: { code: 'too_large', message: 'Too large.' } });
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page).some((request) => request.path.endsWith('/check'))], [8, false]);
  assert.match(page.$('toast-text').textContent, /^Ticket created before the discard: \.software-factory\/ABC-1\.md in jira\. 0 images attached \(not attached: 1\.png \(.+\)\) and nothing was started: open it from the board\.$/);
});

test('setup client: a ticket created while a new draft was begun asks before its page opens: Keep editing keeps the new draft and the page, Discard opens the ticket\'s page', async () => {
  const page = await openPage([], [workspace('web')], []);
  page.$('open-new-ticket').click();
  // Create and plan; the next draft is typed while the conversation's link is read; the board lists the ticket later.
  fill(page, 'W-1');
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, created('web', 'W-1'));
  await page.flush();
  assert.equal(page.$('ticket-title').value, '');
  page.$('ticket-title').value = 'Next one';
  page.$('ticket-title').focus();
  answerPage(pageReads(page, 'web/W-1')[0]!, ticket('web/W-1'));
  await page.flush();
  assert.equal(page.opened[0]!.tab!.location.href, ticket('web/W-1').conversation.url);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1')], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden, page.document.activeElement], ['#new-ticket', false, page.$('nt-keep')]);
  page.$('nt-keep').click();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden, page.$('ticket-title').value, page.document.activeElement], ['#new-ticket', true, 'Next one', page.$('ticket-title')]);
  // A later tickets event opens nothing any more.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1')], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden], ['#new-ticket', true]);

  // Listed before the link is read, with an image pasted meanwhile: the question comes at once; Discard opens the ticket's page.
  fill(page, 'W-2');
  page.$('ticket-plan').click();
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1'), ticket('web/W-2')], archived: [] });
  posts(page)[1]!.respond(200, created('web', 'W-2'));
  await page.flush();
  page.$('ticket-title').dispatch('paste', { clipboardData: files(new File([PNG], 'b.png', { type: 'image/png' })) });
  await page.flush();
  assert.equal(thumbs(page).length, 1);
  answerPage(pageReads(page, 'web/W-2')[0]!, ticket('web/W-2'));
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden], ['#new-ticket', false]);
  page.$('nt-discard-ok').click();
  assert.equal(page.location.hash, '#web/W-2/ticket');
  assert.equal(thumbs(page).length, 0);
  assert.equal(posts(page).length, 2);
});

test('setup client: edits made while a create is out stay once it succeeds: the fields still as sent clear, Create only stays on the page with the new draft, and the planned ticket\'s page asks first', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { suggested_key: 'W-9' })], []);
  page.$('open-new-ticket').click();
  // Create only, answered late; a new title typed meanwhile, the words and the key left as sent.
  fill(page, 'W-1');
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  page.$('ticket-title').value = 'Next one';
  page.$('ticket-title').dispatch('input');
  posts(page)[0]!.respond(200, created('web', 'W-1'));
  await page.flush();
  assert.deepEqual(
    [page.$('ticket-title').value, page.$('ticket-request').value, page.$('ticket-key').value, page.location.hash, page.$('new-ticket').hidden, page.$('nt-discard').hidden],
    ['Next one', '', 'W-9', '#new-ticket', false, true],
  );
  assert.equal(page.window.dispatch('beforeunload', {}).returnValue, '');

  // Create and plan with Claude, the ticket listed before the answer; a new key typed meanwhile:
  // the key stays, the title as sent clears, and the ticket's page asks first.
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('owner-claude').dispatch('change');
  page.$('ticket-key').value = 'W-2';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'Ticket W-2';
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[1]!.body!).ticket, 'W-2');
  page.$('ticket-key').value = 'W-3';
  page.$('ticket-key').dispatch('input');
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-2')], archived: [] });
  posts(page)[1]!.respond(200, created('web', 'W-2'));
  await page.flush();
  assert.deepEqual([page.$('ticket-key').value, page.$('ticket-title').value, page.location.hash, page.$('nt-discard').hidden], ['W-3', '', '#new-ticket', false]);
  assert.equal(posts(page)[2]!.path, 'api/tickets/web/W-2/planner');
  page.$('nt-keep').click();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden, page.$('ticket-key').value], ['#new-ticket', true, 'W-3']);
});

test('setup client: a suggested key the user cleared is a draft: Cancel and a reload ask, Keep editing keeps the empty key and its focus, and only Discard brings the suggestion back (Fix 9, R13)', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { suggested_key: 'W-9' })], []);
  page.$('open-new-ticket').click();
  assert.deepEqual([page.$('ticket-key').value, page.window.dispatch('beforeunload', {}).returnValue], ['W-9', undefined]);
  // The suggestion typed back as it was is no draft.
  page.$('ticket-key').value = 'W-9';
  page.$('ticket-key').dispatch('input');
  assert.equal(page.window.dispatch('beforeunload', {}).returnValue, undefined);
  // Cleared: a reload asks, and so does Cancel; Keep editing keeps the empty key and the focus on it.
  page.$('ticket-key').value = '';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-key').focus();
  assert.equal(page.window.dispatch('beforeunload', {}).returnValue, '');
  page.$('nt-cancel').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden], [false, false]);
  page.$('nt-keep').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.$('ticket-key').value, page.document.activeElement === page.$('ticket-key'), page.location.hash], [true, '', true, '#new-ticket']);
  // A later payload keeps the cleared key; Create says the key is needed and sends nothing.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('web', 0, null, null, { suggested_key: 'W-10' })] });
  await page.flush();
  assert.equal(page.$('ticket-key').value, '');
  page.$('ticket-title').value = 'A title';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('ticket-key-error').textContent, page.document.activeElement === page.$('ticket-key')], [0, 'Add a key: the ticket\'s name, such as ABC-123.', true]);
  page.$('ticket-title').value = '';
  // Discard: the page goes, and a new draft has the latest suggestion again.
  page.$('nt-cancel').click();
  assert.equal(page.$('nt-discard').hidden, false);
  page.$('nt-discard-ok').click();
  assert.equal(page.$('new-ticket').hidden, true);
  page.$('open-new-ticket').click();
  assert.deepEqual([page.$('ticket-key').value, page.window.dispatch('beforeunload', {}).returnValue], ['W-10', undefined]);
});

test('setup client: a cleared Jira issue shows an empty, required Key; the issue, when typed, is the key of either action and a taken one says so under the issue', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { jira_available: true, suggested_key: 'WEB-3' })], []);
  page.$('open-new-ticket').click();
  const type = (id: string, value: string): void => {
    page.$(id).value = value;
    page.$(id).dispatch('input');
  };
  type('ticket-issue', 'ABC-9');
  assert.equal(page.$('ticket-key-field').hidden, true);
  type('ticket-issue', '');
  assert.deepEqual([page.$('ticket-key-field').hidden, page.$('ticket-key').value, keyHint(page)], [false, '', KEY_SYNTAX]);
  // The cleared key stays empty over a payload: it is required now.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('web', 0, null, null, { jira_available: true, suggested_key: 'WEB-4' })] });
  assert.equal(page.$('ticket-key').value, '');
  page.$('ticket-title').value = 'Nine';
  page.$('ticket-plan').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.document.activeElement, page.$('ticket-key-error').textContent], [0, page.$('ticket-key'), 'Add a key: the ticket\'s name, such as ABC-123.']);
  // Create and plan with the issue: it is the key, and a taken one is said under the issue.
  type('ticket-issue', 'ABC-9');
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[0]!.body!).ticket, 'ABC-9');
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'ABC-9 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([page.$('ticket-issue-error').textContent, page.$('ticket-key-error').hidden, page.document.activeElement, page.opened[0]!.tab!.closed], ['ABC-9 exists: choose another key.', true, page.$('ticket-issue'), true]);
});

test('setup client: a Fill shows the Jira estimate and both Create actions send its issue and raw; a failed create keeps it, a create drops it; null replaces it', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { jira_available: true }), workspace('web', 0, null, null, { jira_available: true })], []);
  const status = (): string => page.$('ticket-status').textContent;
  const body = (index: number): Record<string, unknown> => JSON.parse(posts(page)[index]!.body!);
  const answer = (points: unknown) => ({ ok: true, result: { ticket: 'ABC-123', title: 'Export', request: 'Imported.\n', images: [], jira_points: points } });
  const filled = 'Filled from ABC-123: read the title and your words, then create the ticket.';
  const typeIssue = (): void => {
    page.$('ticket-issue').value = ' ABC-123 ';
    page.$('ticket-issue').dispatch('input');
  };
  page.$('open-new-ticket').click();
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  typeIssue();
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[0]!.respond(200, answer({ issue: 'ABC-123', raw: 4, points: 5 }));
  await page.flush();
  assert.equal(status(), `${filled} Jira estimate ABC-123: 4 → 5 points.`);
  assert.deepEqual([page.$('ticket-title').value, page.$('ticket-request').value], ['Export', 'Imported.\n']);
  // Create sends the issue and the raw value only; refused, the estimate stays for the retry.
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(body(1), { workspace: 'web', ticket: 'ABC-123', title: 'Export', request: 'Imported.\n', owner: 'chatgpt', planning_source: 'planner', jira_points: { issue: 'ABC-123', raw: 4 } });
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  // A Fill whose answer has no estimate (null) replaces it: Create sends none.
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[2]!.respond(200, answer(null));
  await page.flush();
  assert.equal(status(), filled);
  page.$('ticket-create').click();
  await page.flush();
  assert.equal('jira_points' in body(3), false);
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  // Above 13: the split advice; Create & plan sends it; refused, Create sends it again; created, it is gone.
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[4]!.respond(200, answer({ issue: 'ABC-123', raw: 21 }));
  await page.flush();
  assert.equal(status(), `${filled} Jira estimate ABC-123: 21 points. Split this ticket.`);
  page.$('ticket-plan').click();
  await page.flush();
  assert.deepEqual(body(5).jira_points, { issue: 'ABC-123', raw: 21 });
  posts(page)[5]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(body(6).jira_points, { issue: 'ABC-123', raw: 21 });
  posts(page)[6]!.respond(200, created('web', 'ABC-123'));
  await page.flush();
  page.$('open-new-ticket').click();
  typeIssue();
  page.$('ticket-title').value = 'Again';
  page.$('ticket-create').click();
  await page.flush();
  assert.equal('jira_points' in body(7), false);
});

test('setup client: a Fill answered after the workspace or the issue changed fills nothing, a change back included, with or without an estimate; nothing is sent while a Fill or a create runs', async () => {
  const jira = { jira_available: true };
  const page = await openPage([], [workspace('app', 0, null, null, jira), workspace('web', 0, null, null, jira)], []);
  const status = (): string => page.$('ticket-status').textContent;
  const fields = (): string[] => [page.$('ticket-title').value, page.$('ticket-request').value];
  const busy = (): boolean[] => [page.$('ticket-fill').disabled, page.$('ticket-create').disabled, page.$('ticket-plan').disabled];
  const workflow = { ok: true, result: { ticket: 'ABC-123', title: 'Export', request: 'Imported.\n', images: [], jira_points: { issue: 'ABC-123', raw: 3, points: 3 } } };
  const stale = 'The workspace or the Jira issue changed while it was read: Fill from Jira again.';
  const type = (id: string, value: string, event: 'input' | 'change'): void => {
    page.$(id).value = value;
    page.$(id).dispatch(event);
  };
  page.$('open-new-ticket').click();
  type('ticket-workspace', 'web', 'change');
  type('ticket-issue', 'ABC-123', 'input');
  // Each change while the read runs: another issue, an issue and back, another workspace and back, an issue set without an event.
  const changes: Array<() => void> = [
    () => type('ticket-issue', 'ABC-124', 'input'),
    () => {
      type('ticket-issue', 'ABC-124', 'input');
      type('ticket-issue', ' ABC-123', 'input');
    },
    () => type('ticket-workspace', 'app', 'change'),
    () => {
      type('ticket-workspace', 'app', 'change');
      type('ticket-workspace', 'web', 'change');
    },
    () => {
      page.$('ticket-issue').value = 'ABC-125';
    },
  ];
  for (const [index, change] of changes.entries()) {
    type('ticket-workspace', 'web', 'change');
    type('ticket-issue', 'ABC-123', 'input');
    page.$('ticket-fill').click();
    await page.flush();
    assert.equal(posts(page).length, index + 1);
    // The locks: Reading the issue…, every button off, a dispatched Fill or action sends nothing.
    assert.deepEqual([status(), ...busy()], ['Reading the issue…', true, true, true]);
    page.$('ticket-fill').dispatch('click');
    page.$('ticket-create').dispatch('click');
    page.$('ticket-plan').dispatch('click');
    await page.flush();
    assert.equal(posts(page).length, index + 1);
    change();
    posts(page)[index]!.respond(200, workflow);
    await page.flush();
    assert.deepEqual([status(), page.$('ticket-status').className, ...fields(), ...busy()], [stale, 'status error', '', '', false, false, false], String(index));
  }
  // The retry with the form unchanged fills, and its estimate is Create's.
  type('ticket-workspace', 'web', 'change');
  type('ticket-issue', 'ABC-123', 'input');
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[5]!.respond(200, workflow);
  await page.flush();
  assert.equal(status(), 'Filled from ABC-123: read the title and your words, then create the ticket. Jira estimate ABC-123: 3 → 3 points.');
  assert.deepEqual(fields(), ['Export', 'Imported.\n']);
  // A reselection by the page (the workspace gone from the list, then back) drops the estimate.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, jira)] });
  await page.flush();
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, jira), workspace('web', 0, null, null, jira)] });
  await page.flush();
  assert.equal(page.$('ticket-workspace').value, 'app');
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[6]!.body!), { workspace: 'web', ticket: 'ABC-123', title: 'Export', request: 'Imported.\n', owner: 'chatgpt', planning_source: 'planner' });
  // While a create runs, a dispatched Fill sends nothing.
  page.$('ticket-fill').dispatch('click');
  await page.flush();
  assert.equal(posts(page).length, 7);
  posts(page)[6]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  // An answer without an estimate is compared too: read for another issue, it fills nothing.
  page.$('ticket-title').value = '';
  page.$('ticket-request').value = '';
  page.$('ticket-fill').click();
  await page.flush();
  type('ticket-issue', 'ABC-124', 'input');
  posts(page)[7]!.respond(200, { ok: true, result: { ticket: 'ABC-123', title: 'Export', request: 'Imported.\n', images: [] } });
  await page.flush();
  assert.deepEqual([status(), ...fields()], [stale, '', '']);
});

test('setup client: a Fill refused or failed after the workspace or the issue changed says the change, not the old issue\'s error (Fix 8, R12)', async () => {
  const jira = { jira_available: true };
  const page = await openPage([], [workspace('app', 0, null, null, jira), workspace('web', 0, null, null, jira)], []);
  const status = (): string => page.$('ticket-status').textContent;
  const stale = 'The workspace or the Jira issue changed while it was read: Fill from Jira again.';
  const type = (id: string, value: string, event: 'input' | 'change'): void => {
    page.$(id).value = value;
    page.$(id).dispatch(event);
  };
  page.$('open-new-ticket').click();
  const answers: Array<[number, unknown]> = [
    [403, { ok: false, error: { code: 'issue_import_refused', message: 'Project ABC is not allowed.' } }],
    [502, { ok: false, error: { code: 'jira_unavailable', message: 'Jira did not answer.' } }],
  ];
  const changes: Array<() => void> = [() => type('ticket-issue', 'ABC-124', 'input'), () => type('ticket-workspace', 'app', 'change')];
  let sent = 0;
  for (const [code, answer] of answers) {
    for (const change of changes) {
      type('ticket-workspace', 'web', 'change');
      type('ticket-issue', 'ABC-123', 'input');
      page.$('ticket-fill').click();
      await page.flush();
      change();
      posts(page)[sent]!.respond(code, answer);
      sent += 1;
      await page.flush();
      assert.deepEqual([status(), page.$('ticket-status').className, page.$('ticket-title').value, page.$('ticket-fill').disabled], [stale, 'status error', '', false], `${code} ${sent}`);
    }
  }
  // Unchanged, the refusal is the form's own: it is said.
  type('ticket-workspace', 'web', 'change');
  type('ticket-issue', 'ABC-123', 'input');
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[sent]!.respond(403, answers[0]![1]);
  await page.flush();
  assert.equal(status(), 'issue_import_refused: Project ABC is not allowed.');
});

test('setup client: a Fill still out when its draft is discarded holds up nothing of the next draft: its Fill and Create go at once, the old answer neither fills it nor frees its Fill, and the old estimate stays off its Create (Fix 8, R11)', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { jira_available: true })], []);
  const status = (): string => page.$('ticket-status').textContent;
  const fields = (): string[] => [page.$('ticket-title').value, page.$('ticket-request').value];
  const busy = (): boolean[] => [page.$('ticket-fill').disabled, page.$('ticket-create').disabled, page.$('ticket-plan').disabled];
  const typeIssue = (issue: string): void => {
    page.$('ticket-issue').value = issue;
    page.$('ticket-issue').dispatch('input');
  };
  const discard = (): void => {
    page.$('nt-cancel').click();
    page.$('nt-discard-ok').click();
  };
  const answer = (issue: string, title: string, points: unknown = null): unknown => ({ ok: true, result: { ticket: issue, title, request: `${title}.\n`, images: [], jira_points: points } });
  page.$('open-new-ticket').click();
  typeIssue('ABC-1');
  page.$('ticket-fill').click();
  await page.flush();
  discard();
  // The next draft: every action on at once, its own Fill sent.
  page.$('open-new-ticket').click();
  assert.deepEqual([status(), ...busy()], ['', false, false, false]);
  typeIssue('ABC-2');
  page.$('ticket-fill').click();
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.deepEqual([status(), ...busy()], ['Reading the issue…', true, true, true]);
  // The discarded Fill answers, a failure or a success alike: the new Fill stays out, nothing is filled or said.
  posts(page)[0]!.respond(502, { ok: false, error: { code: 'jira_unavailable', message: 'Jira did not answer.' } });
  await page.flush();
  assert.deepEqual([status(), ...fields(), ...busy()], ['Reading the issue…', '', '', true, true, true]);
  page.$('ticket-fill').dispatch('click');
  await page.flush();
  assert.equal(posts(page).length, 2);
  posts(page)[1]!.respond(200, answer('ABC-2', 'Second'));
  await page.flush();
  assert.deepEqual([status(), ...fields(), ...busy()], ['Filled from ABC-2: read the title and your words, then create the ticket.', 'Second', 'Second.\n', false, false, false]);
  // A Fill answered with an estimate, then discarded: a new draft of the same issue creates without it.
  page.$('ticket-fill').click();
  await page.flush();
  posts(page)[2]!.respond(200, answer('ABC-2', 'Second', { issue: 'ABC-2', raw: 3, points: 3 }));
  await page.flush();
  discard();
  page.$('open-new-ticket').click();
  typeIssue('ABC-2');
  page.$('ticket-title').value = 'Third';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[3]!.body!), { workspace: 'web', ticket: 'ABC-2', title: 'Third', request: '', owner: 'chatgpt', planning_source: 'planner' });
  // A discarded Fill answering while the next draft's Create runs leaves that Create pending.
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  page.$('ticket-fill').click();
  await page.flush();
  discard();
  page.$('open-new-ticket').click();
  typeIssue('ABC-3');
  page.$('ticket-title').value = 'Fourth';
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page).length, 6);
  posts(page)[4]!.respond(200, answer('ABC-2', 'Late'));
  await page.flush();
  assert.deepEqual([status(), ...fields(), ...busy()], ['Creating the ticket…', 'Fourth', '', true, true, true]);
});

// A ticket's planner session as the server shows it (planner_session, GET .../planner).
interface SessionView { name: string; started_at: string; link: string | null }
const SESSION: SessionView = { name: 'Planner app T-5', started_at: '2026-11-16T12:03:00.000Z', link: null };
// SESSION's start as the page shows it (ticket-page.js day, in this machine's time).
const SESSION_DAY = new Date(SESSION.started_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const HINT = ' Its link shows here once it first waits for you; until then find it under that name in the Claude app or on claude.ai/code.';

// The planned ticket page's payload of a row, its planner session and then its prototypes the last
// keys (prototypes undefined: a payload without the key).
function pagePayload(row: ReturnType<typeof ticket>, session: SessionView | null = null, prototypes: unknown[] | undefined = []) {
  const text = `---\nticket: ${row.ticket}\ntitle: ${row.title}\nbase: main\n---\n`;
  return {
    ticket: row, task: { text, sha256: 'a'.repeat(64), mtime: '2026-11-16T10:00:00.000Z', jira_source: null }, check_automatic: false,
    plan: { starts_from: 'main', files: [], scoped: false, waits_for: [], size: 'medium', kind: 'change', points: null }, check: null,
    check_rounds: 0, check_usd: 0, check_usd_complete: true, check_round_list: [], history: [], queue: null, planner_session: session,
    ...(prototypes !== undefined ? { prototypes } : {}),
  };
}

// The planned ticket page of a Waiting card (SF-081): a click on the card, its page answered from
// the card's row (and the planner session and the prototypes, none by default).
async function openTaskOf(page: Page, key: string, row: ReturnType<typeof ticket>, session: SessionView | null = null, prototypes: unknown[] | undefined = []): Promise<void> {
  waitingCard(page, key)!.click();
  await page.flush();
  page.requests.find((request) => request.path === `api/tickets/${key}/page`)!.respond(200, pagePayload(row, session, prototypes));
  await page.flush();
}

// The page's Planning block (SF-427).
const conversationCard = (page: Page): FakeElement => page.$('ticket').querySelectorAll('.card2').find((card) => card.querySelector('h3')?.textContent === 'Planning')!;
// The card with the next step of a draft, which has the planning action while the plan has no text.
const nextStep = (page: Page): FakeElement => page.$('ticket').querySelector('.tk-next')!;

test('setup client: the planned ticket page\'s Plan opens the ticket\'s conversation, a click away, and its first message is folded to copy; only the server\'s ChatGPT URL becomes a link', async () => {
  const written: string[] = [];
  const rows = [ticket('app/T-5'), ticket('app/T-7', { conversation: { message: 'x', url: 'javascript:alert(1)' } })];
  const page = await openPage([], [workspace('app')], rows, { writeText: async (text) => void written.push(text) });
  // No reviewer line anywhere on the board (SF-040 removes the ChatGPT reviewer).
  assert.ok(waitingCard(page, 'app/T-5') !== undefined);
  assert.doesNotMatch(page.$('cols').textContent, /Reviewer/);
  await openTaskOf(page, 'app/T-5', rows[0]!);
  const url = `${PREFIX}${encodeURIComponent('Use the Software Factory connector for T-5.')}`;
  const card = conversationCard(page);
  const open = link(nextStep(page))!;
  assert.deepEqual([open.textContent, open.href, open.target, open.rel], ['Plan ↗', url, '_blank', 'noopener noreferrer']);
  // The header links nothing, and the Planning block has no second one.
  assert.equal(link(card), undefined);
  assert.equal(link(page.$('ticket').querySelector('header.jhead')!), undefined);
  assert.equal(card.querySelector('pre.cm')!.textContent, 'Use the Software Factory connector for T-5.');
  // Nothing opened by itself: no request but the page, no navigation.
  assert.deepEqual(page.requests.filter((request) => request.path.startsWith('http')), []);
  buttons(card).find((button) => button.textContent === 'Copy')!.click();
  await page.flush();
  assert.deepEqual(written, ['Use the Software Factory connector for T-5.']);
  assert.match(conversationCard(page).textContent, /Copied\./);
  // A URL that is not the ChatGPT prefill is not linked anywhere on the page.
  page.$('ticket').querySelector('[data-back]')!.click();
  await openTaskOf(page, 'app/T-7', rows[1]!);
  assert.deepEqual(page.$('ticket').all().filter((element) => element.tagName === 'A').map((element) => element.href), []);
  assert.equal(conversationCard(page).querySelector('pre.cm')!.textContent, 'x');
});

test('setup client: a message too long for a link is offered to copy, without a conversation link', async () => {
  const long = 'x'.repeat(9000);
  const row = ticket('app/T-8', { conversation: { message: long, url: null } });
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-8', row);
  const card = conversationCard(page);
  assert.equal(link(card), undefined);
  assert.match(card.textContent, /too long for a link: Plan copies it; paste it into a new ChatGPT conversation of this project/);
  assert.equal(card.querySelector('pre.cm')!.textContent, long);
  assert.equal(posts(page).length, 0);
});

// The board's search for an archived ticket: GET api/landings answered with it, the folded From
// the archive group opened, its card clicked: the archived Task in the drawer.
async function openArchived(page: Page, row: { workspace: string; ticket: string; title: string }): Promise<void> {
  const search = page.$('board-search');
  if (search.value !== row.ticket) {
    search.value = row.ticket;
    search.dispatch('input');
    await page.flush();
    const read = page.requests.filter((request) => request.path.startsWith('api/landings?')).at(-1)!;
    assert.equal(read.path, `api/landings?ws=&q=${row.ticket}`);
    read.respond(200, { landings: [], archived: [row] });
    await page.flush();
  }
  page.$('list-landed').querySelector('.grphead[aria-expanded="false"]')?.click();
  page.$('list-landed').querySelectorAll('.card').find((card) => card.dataset.task === `${row.workspace}/${row.ticket}`)!.click();
  await page.flush();
}

test('setup client: an archived Task opens from the board search in the drawer, without a conversation; Restore posts once and closes the drawer; Delete… asks, then posts once and closes it; both off while out', async () => {
  const archived = { workspace: 'app', ticket: 'T-4', title: 'Four' };
  const page = await openPage([], [workspace('app')], []);
  assert.equal(page.document.querySelectorAll('#open-archived').length, 0);
  await openArchived(page, archived);
  assert.ok(page.requests.some((request) => request.path === 'api/tickets/app/T-4/task?archived=1'));
  assert.deepEqual([page.$('drawer').hidden, page.$('task-panel').hidden, page.$('drawer-kicker').textContent, page.$('drawer-title').textContent], [false, false, 'app · .software-factory/archive/T-4.md', 'T-4 · Four']);
  assert.equal(page.$('task-panel').all().some((element) => element.tagName === 'A' || element.tagName === 'TEXTAREA'), false);
  assert.deepEqual([page.$('task-actions').hidden, page.$('task-restore').disabled, page.$('task-delete').disabled], [false, false, false]);
  assert.equal(posts(page).length, 0);

  // Restore: one POST; both buttons off while it is out; the drawer closes once it is back.
  page.$('task-restore').click();
  page.$('task-restore').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/tickets/app/T-4/restore', '{}']]);
  assert.deepEqual([page.$('task-restore').disabled, page.$('task-delete').disabled], [true, true]);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-4', path: '.software-factory/T-4.md' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Restored app/T-4: .software-factory/T-4.md.');
  assert.equal(page.$('drawer').hidden, true);

  // A refused Restore keeps the drawer open, the buttons on again.
  await openArchived(page, archived);
  page.$('task-restore').click();
  await page.flush();
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: '.software-factory/T-4.md exists.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'ticket_exists: .software-factory/T-4.md exists.');
  assert.deepEqual([page.$('drawer').hidden, page.$('task-restore').disabled, page.$('task-delete').disabled], [false, false, false]);

  // Delete…: the confirmation first, nothing sent; both buttons off while it is open.
  page.$('task-delete').click();
  assert.equal(page.$('ticket-confirm').hidden, false);
  assert.deepEqual([page.$('ticket-confirm-title').textContent, page.$('ticket-ok').textContent], ['Delete app/T-4?', 'Delete the ticket']);
  assert.match(page.$('ticket-confirm-text').textContent, /^Deletes \.software-factory\/T-4\.md and its MR text from the archive\. Cannot be undone;/);
  assert.deepEqual([page.$('task-restore').disabled, page.$('task-delete').disabled], [true, true]);
  assert.equal(posts(page).length, 2);
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).slice(2).map((request) => [request.path, request.body]), [['api/tickets/app/T-4/delete', '{}']]);
  assert.deepEqual([page.$('task-restore').disabled, page.$('task-delete').disabled], [true, true]);
  posts(page)[2]!.respond(200, { ok: true, result: { deleted: ['.software-factory/archive/T-4.md'] } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Deleted app/T-4: .software-factory/archive/T-4.md.');
  assert.deepEqual([page.$('drawer').hidden, page.$('ticket-confirm').hidden], [true, true]);
  assert.equal(posts(page).length, 3);
});

test('setup client: a draft that never ran is found by the search, archived from its page and found again under From the archive by the same search; Delete… there asks first and sends one request; its refusal shows and the panel stays with both buttons on', async () => {
  const row = ticket('app/T-4', { draft: true, title: 'Plant a rose' });
  const page = await openPage([], [workspace('app')], [row]);
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/landings?'));
  page.$('board-search').value = 'rose';
  page.$('board-search').dispatch('input');
  await page.flush();
  reads()[0]!.respond(200, { landings: [], archived: [] });
  await openTaskOf(page, 'app/T-4', row);
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-4/ticket']);
  page.$('ticket').querySelector('[data-tk="menu"]')!.click();
  named(page.$('ticket').querySelector('.tk-menu')!, 'Archive…').click();
  assert.deepEqual([page.$('ticket-confirm-title').textContent, posts(page).length], ['Archive T-4?', 0]);
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/tickets/app/T-4/archive', '{}']]);
  posts(page)[0]!.respond(200, { ok: true, result: { path: '.software-factory/archive/T-4.md', jobArchived: false } });
  // The archive in the live list: the search in the field is read again and finds it.
  const archived = { workspace: 'app', ticket: 'T-4', title: 'Plant a rose' };
  page.streams.at(-1)!.emit('tickets', { tickets: [], archived: [archived] });
  await page.flush();
  assert.deepEqual([page.$('board').hidden, page.$('board-search').value], [false, 'rose']);
  assert.deepEqual(reads().map((request) => request.path), ['api/landings?ws=&q=rose', 'api/landings?ws=&q=rose']);
  reads()[1]!.respond(200, { landings: [], archived: [archived] });
  await page.flush();
  page.$('list-landed').querySelector('[data-group="landed:archive"]')!.click();
  page.$('list-landed').querySelectorAll('.card').find((card) => card.dataset.task === 'app/T-4')!.click();
  await page.flush();
  assert.equal(page.$('drawer').hidden, false);

  // Cancel sends nothing.
  page.$('task-delete').click();
  assert.deepEqual([page.$('ticket-confirm').hidden, page.$('ticket-confirm-title').textContent], [false, 'Delete app/T-4?']);
  page.$('ticket-cancel').click();
  await page.flush();
  assert.deepEqual([page.$('ticket-confirm').hidden, posts(page).length, page.$('drawer').hidden], [true, 1, false]);
  // Confirmed: one request, which the server refuses.
  page.$('task-delete').click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).slice(1).map((request) => [request.path, request.body]), [['api/tickets/app/T-4/delete', '{}']]);
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'The plan was restored.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'ticket_exists: The plan was restored.');
  assert.deepEqual([page.$('drawer').hidden, page.$('task-restore').disabled, page.$('task-delete').disabled], [false, false, false]);
});

// The tickets payload's run queue, two slots and nothing running.
const QUEUE = { max_running: 2, running: 0, held: false, hold_reason: null, next: null, on_limit: 'resume-then-queue', limit_hold: null };

test('setup client: a queued ticket\'s Start now… posts {} once for its ticket after the confirmation naming its Task, keeps only that ticket\'s buttons off while out, and reports the job or the refusal', async () => {
  const rows = [ticket('app/T-6', { draft: false, queue_position: 1 }), ticket('app/T-7', { draft: false, job: 'aborted', queue_position: 2 })];
  const page = await openPage([], [workspace('app')], rows);
  page.streams.at(-1)!.emit('tickets', { tickets: rows, archived: [], queue: QUEUE });
  await page.flush();
  const card = (key: string): FakeElement => page.$('list-waiting').querySelectorAll('.card').find((item) => item.dataset.ticket === key)!;
  // A click expands a queued row: its Start now… and Remove from queue….
  card('app/T-6').click();
  card('app/T-7').click();
  const start = (key: string): FakeElement => buttons(card(key)).find((button) => button.textContent === 'Start now…')!;
  start('app/T-6').click();
  assert.equal(page.$('ticket-confirm').hidden, false);
  assert.equal(page.$('ticket-confirm-title').textContent, 'Start T-6 in app?');
  assert.match(page.$('ticket-confirm-text').textContent, /^Starts a job on the Task “Ticket T-6” \(\.software-factory\/T-6\.md\) of workspace app: a new branch from main .* It starts now instead of waiting in the queue, where it is first\.$/);
  assert.equal(posts(page).length, 0);
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.body, posts(page)[0]!.headers['content-type']], ['api/tickets/app/T-6/start', '{}', 'application/json']);
  assert.match(page.$('toast-text').textContent, /^Starting app\/T-6/);
  // The ticket's action buttons are off while its request is out; another ticket's are not.
  assert.deepEqual(buttons(card('app/T-6')).map((button) => [button.textContent, button.disabled]), [['Start now…', true], ['Remove from queue…', true]]);
  assert.equal(start('app/T-7').disabled, false);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-6', branch: 'T-6-demo', state: 'starting' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Started app/T-6: branch T-6-demo, starting. The Implementer runs iteration 1.');
  assert.equal(start('app/T-6').disabled, false);

  // A refusal is the code and the message; nothing is retried.
  start('app/T-7').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/tickets/app/T-7/start');
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'job_exists', message: 'The job for app/T-7 is working.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'job_exists: The job for app/T-7 is working.');
  start('app/T-6').click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'task_draft', message: '.software-factory/T-6.md is still the skeleton; the conversation writes it first.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'task_draft: .software-factory/T-6.md is still the skeleton; the conversation writes it first.');
  assert.equal(start('app/T-6').disabled, false);
  assert.equal(posts(page).length, 3);
});

// The planner session's line in the Planning block (a p with role status), the block's links, the
// page's header, and the GET reads of app/T-5's session.
const plannerLine = (page: Page): FakeElement | null => conversationCard(page).querySelector('p[role=status]');
const pageLinks = (node: FakeElement): FakeElement[] => node.all().filter((element) => element.tagName === 'A');
const ticketHead = (page: Page): FakeElement => page.$('ticket').querySelector('header.jhead')!;
const sessionReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/tickets/app/T-5/planner');
const claudeRow = () => ticket('app/T-5', { owner: 'claude_code', conversation: { message: 'Use the software-factory MCP server.', url: null } });

test('setup client: a ticket Claude Code plans offers Plan; Plan posts the planner route once and shows Starting… then the session; runs already and a refusal go to the toast', async () => {
  const row = claudeRow();
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-5', row);
  const card = conversationCard(page);
  assert.deepEqual([plannerLine(page)!.textContent, plannerLine(page)!.getAttribute('role')], ['No planner session runs.', 'status']);
  assert.equal(named(card, 'Plan'), undefined);
  const start = named(nextStep(page), 'Plan');
  assert.equal(start.getAttribute('title'), 'Starts Claude Code with Remote Control in the planning copy of app, with /planning-tasks workspace app, ticket T-5; a running session is reused');
  // The paste line and the first message with its Copy stay, folded.
  assert.match(card.textContent, /Or paste it into a Claude Code session that has the software-factory MCP server \(see the planning guide\)/);
  assert.equal(card.querySelector('pre.cm')!.textContent, 'Use the software-factory MCP server.');
  start.click();
  start.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.body], ['api/tickets/app/T-5/planner', '{}']);
  // While it is out: the line, Plan off, no End.
  assert.equal(plannerLine(page)!.textContent, 'Starting the planner in the planning copy of app…');
  assert.deepEqual([named(nextStep(page), 'Starting…').disabled, named(conversationCard(page), 'End')], [true, undefined]);
  posts(page)[0]!.respond(200, { ok: true, result: { started: false, session: SESSION } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The planner of app/T-5 runs already.');
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.${HINT}`);
  const end = named(conversationCard(page), 'End');
  assert.deepEqual([end.className, end.getAttribute('title'), end.disabled], ['btn small', 'End this Claude Code session (asks first)', false]);
  // Plan stays: a running session is reused.
  assert.equal(named(nextStep(page), 'Plan').disabled, false);
  assert.equal(posts(page).length, 1);

  // A refusal: its code and message in the toast; the card offers Plan again.
  const refused = await openPage([], [workspace('app')], [row]);
  await openTaskOf(refused, 'app/T-5', row);
  named(nextStep(refused), 'Plan').click();
  await refused.flush();
  const message = 'Claude Code does not trust the planning copy of app yet: run sf planner trust app, accept its trust dialog, then start the planner again.';
  posts(refused)[0]!.respond(409, { ok: false, error: { code: 'planning_copy_untrusted', message } });
  await refused.flush();
  assert.equal(refused.$('toast-text').textContent, `planning_copy_untrusted: ${message}`);
  assert.equal(plannerLine(refused)!.textContent, 'No planner session runs.');
  assert.equal(named(nextStep(refused), 'Plan').disabled, false);
  assert.equal(posts(refused).length, 1);
});

test('setup client: a running planner session: its link as the one Open the conversation, only a claude.ai/code one, never in the header; its read every 10 s while shown and visible; the end it sees', async () => {
  const row = claudeRow();
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-5', row, SESSION);
  // No link known yet: the hint, nothing linked.
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.${HINT}`);
  assert.deepEqual([pageLinks(conversationCard(page)), pageLinks(ticketHead(page))], [[], []]);
  assert.equal(sessionReads(page).length, 0);
  // 10 s later the session is read again; its link is the block's Open the conversation, not the header's.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(sessionReads(page).length, 1);
  const href = 'https://claude.ai/code/session_01Ab';
  sessionReads(page)[0]!.respond(200, { session: { ...SESSION, link: href } });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.`);
  const [open] = pageLinks(conversationCard(page));
  assert.deepEqual([open!.textContent, open!.className, open!.href, open!.target, open!.rel], ['Open the conversation ↗', 'btn small linkbtn', href, '_blank', 'noopener noreferrer']);
  assert.deepEqual(pageLinks(ticketHead(page)), []);
  assert.equal(named(conversationCard(page), 'End').disabled, false);
  // A hidden page reads nothing; the timer goes on.
  page.document.visibilityState = 'hidden';
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(sessionReads(page).length, 1);
  page.document.visibilityState = 'visible';
  // A failed read keeps the card as it was.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(sessionReads(page).length, 2);
  sessionReads(page)[1]!.fail();
  await page.flush();
  assert.equal(pageLinks(conversationCard(page))[0]!.href, href);
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.`);
  // A link that is not a claude.ai/code session page is linked nowhere.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  sessionReads(page)[2]!.respond(200, { session: { ...SESSION, link: 'https://evil.example/x' } });
  await page.flush();
  assert.deepEqual([pageLinks(conversationCard(page)), pageLinks(ticketHead(page))], [[], []]);
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.${HINT}`);
  // The read that finds none: ended, Plan, no further read.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  sessionReads(page)[3]!.respond(200, { session: null });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'The planner session ended.');
  assert.equal(named(conversationCard(page), 'End'), undefined);
  assert.equal(named(nextStep(page), 'Plan').disabled, false);
  assert.equal(page.tick(10000), 0);
  assert.equal(sessionReads(page).length, 4);

  // A page that left the ticket reads nothing.
  const left = await openPage([], [workspace('app')], [row]);
  await openTaskOf(left, 'app/T-5', row, SESSION);
  left.$('ticket').querySelector('[data-back]')!.click();
  await left.flush();
  left.tick(10000);
  await left.flush();
  assert.equal(sessionReads(left).length, 0);
});

test('setup client: End asks first, then posts the stop route once and shows the session ended', async () => {
  const row = claudeRow();
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-5', row, SESSION);
  named(conversationCard(page), 'End').click();
  assert.equal(page.$('ticket-confirm').hidden, false);
  assert.deepEqual([page.$('ticket-confirm-title').textContent, page.$('ticket-confirm-text').textContent, page.$('ticket-ok').textContent, page.$('ticket-ok').className], [
    'End the planner of T-5?',
    'Ends the Claude Code session that plans T-5 in the planning copy of app, even in the middle of an answer. What it already wrote, such as the plan, stays; Plan then begins a new session.',
    'End the session', 'btn btn-danger',
  ]);
  // Cancel posts nothing.
  page.$('ticket-cancel').click();
  await page.flush();
  assert.deepEqual([page.$('ticket-confirm').hidden, posts(page).length], [true, 0]);
  // The confirmation posts once; End reads Ending… and is off meanwhile.
  named(conversationCard(page), 'End').click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.body], ['api/tickets/app/T-5/planner/stop', '{}']);
  const ending = named(conversationCard(page), 'Ending…');
  assert.equal(ending.disabled, true);
  posts(page)[0]!.respond(200, { ok: true, result: { stopped: SESSION } });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'The planner session ended.');
  assert.equal(page.$('toast-text').textContent, 'Ended the planner of app/T-5.');
  assert.equal(named(nextStep(page), 'Plan').disabled, false);
  // No read is due any more.
  assert.equal(page.tick(10000), 0);
  assert.equal(posts(page).length, 1);
});

test('setup client: an answer of Plan for a ticket the page left changes nothing of the ticket it shows: its session and its read every 10 s stay', async () => {
  const left = claudeRow();
  const shown = ticket('app/T-6', { owner: 'claude_code', conversation: { message: 'Use the software-factory MCP server.', url: null } });
  const running = { ...SESSION, name: 'Planner app T-6' };
  const runningLine = `Planner session "Planner app T-6" runs since ${SESSION_DAY}.${HINT}`;
  const shownReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/tickets/app/T-6/planner');

  // Start on T-5; T-6, whose session runs, opened before the answer.
  const page = await openPage([], [workspace('app')], [left, shown]);
  await openTaskOf(page, 'app/T-5', left);
  named(nextStep(page), 'Plan').click();
  await page.flush();
  page.$('ticket').querySelector('[data-back]')!.click();
  await openTaskOf(page, 'app/T-6', shown, running);
  posts(page)[0]!.respond(200, { ok: true, result: { started: true, session: SESSION } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The planner of app/T-5 started.');
  assert.equal(plannerLine(page)!.textContent, runningLine);
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(shownReads(page).length, 1);
  shownReads(page)[0]!.respond(200, { session: running });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, runningLine);
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(shownReads(page).length, 2);
});

test('setup client: a read of a ticket\'s session sent before its End answered, while the page showed another ticket, is not applied once the ticket is open again', async () => {
  const row = claudeRow();
  const other = ticket('app/T-6', { owner: 'claude_code', conversation: { message: 'Use the software-factory MCP server.', url: null } });
  const page = await openPage([], [workspace('app')], [row, other]);
  await openTaskOf(page, 'app/T-5', row, SESSION);
  // T-5's read goes out; End is confirmed while it is out.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  assert.equal(sessionReads(page).length, 1);
  named(conversationCard(page), 'End').click();
  page.$('ticket-ok').click();
  await page.flush();
  // T-6 opened; End answers there.
  page.$('ticket').querySelector('[data-back]')!.click();
  await openTaskOf(page, 'app/T-6', other);
  posts(page)[0]!.respond(200, { ok: true, result: { stopped: SESSION } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Ended the planner of app/T-5.');
  // T-5 opened again: its payload has no session; then the old read answers with the session before End.
  page.$('ticket').querySelector('[data-back]')!.click();
  waitingCard(page, 'app/T-5')!.click();
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-5/page').at(-1)!.respond(200, pagePayload(row));
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'No planner session runs.');
  sessionReads(page)[0]!.respond(200, { session: SESSION });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'No planner session runs.');
  assert.equal(named(conversationCard(page), 'End'), undefined);
  assert.equal(page.tick(10000), 0);
  assert.equal(sessionReads(page).length, 1);
});

test('setup client: a ticket ChatGPT plans has no planner line unless its session runs', async () => {
  const row = ticket('app/T-7');
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-7', row);
  assert.equal(plannerLine(page), null);
  assert.deepEqual(buttons(conversationCard(page)).filter((button) => ['Plan', 'End'].includes(button.textContent)), []);
  assert.equal(pageLinks(nextStep(page))[0]!.textContent, 'Plan ↗');

  // Its session runs: the running line and End; Plan stays ChatGPT's link.
  const running = await openPage([], [workspace('app')], [row]);
  await openTaskOf(running, 'app/T-7', row, { ...SESSION, name: 'Planner app T-7' });
  assert.equal(plannerLine(running)!.textContent, `Planner session "Planner app T-7" runs since ${SESSION_DAY}.${HINT}`);
  assert.equal(named(conversationCard(running), 'End').disabled, false);
  assert.equal(pageLinks(nextStep(running))[0]!.textContent, 'Plan ↗');
});

// A ticket's prototypes as the server lists them (the payload's prototypes, GET .../planner's), newest first.
interface ProtoEntry { name: string; modified: string }
const PROTOS: ProtoEntry[] = [{ name: 'b-states.html', modified: '2026-11-16T14:03:00.000Z' }, { name: 'a-layout.html', modified: '2026-11-16T12:00:00.000Z' }];
// A time as the page shows it (ticket-page.js day, in this machine's time).
const shownDay = (ts: string): string => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// The card's list of prototypes: per row its time, the time's title, the link's text, href, target and rel.
const protoRows = (page: Page): string[][] => (conversationCard(page).querySelector('ul.hist')?.querySelectorAll('li') ?? []).map((item) => {
  const when = item.querySelector('span.t')!;
  const link = item.querySelector('a')!;
  return [when.textContent, when.getAttribute('title') ?? '', link.textContent, link.href, link.target, link.rel];
});
const protoRow = (entry: ProtoEntry, key = 'app/T-5'): string[] => [shownDay(entry.modified), entry.modified, `${entry.name} ↗`, `/prototypes/${key}/${entry.name}`, '_blank', 'noopener noreferrer'];
// The header's link to a prototype: none since SF-427 (the prototypes are the Planning block's).
const headProto = (page: Page): string[] | null => {
  const link = pageLinks(ticketHead(page)).find((element) => element.href.startsWith('/prototypes/'));
  return link === undefined ? null : [link.textContent, link.href];
};
const LISTED = 'Prototypes the planner made, newest first:';

test('setup client: a ticket\'s prototypes in the Planning block, newest first, after the session\'s line; none in the header', async () => {
  const row = claudeRow();
  const page = await openPage([], [workspace('app')], [row]);
  const href = 'https://claude.ai/code/session_01Ab';
  await openTaskOf(page, 'app/T-5', row, { ...SESSION, link: href }, PROTOS);
  // The block's children: its title, Plan with, Open the conversation, the policy line,
  // the session's line and its End, the words and the list, then the folded first message.
  const [, , launch, , line, acts, words, list] = conversationCard(page).children as FakeElement[];
  assert.deepEqual(pageLinks(launch!).map((link) => link.textContent), ['Open the conversation ↗']);
  assert.equal(line!.textContent, `Planner session "Planner app T-5" runs since ${SESSION_DAY}.`);
  assert.equal(acts!.className, 'planner-acts');
  assert.deepEqual([words!.tagName, words!.className, words!.textContent], ['DIV', 'fs13', LISTED]);
  assert.deepEqual([list!.tagName, list!.className], ['UL', 'hist']);
  assert.deepEqual(protoRows(page), [protoRow(PROTOS[0]!), protoRow(PROTOS[1]!)]);
  // The header links nothing.
  assert.deepEqual([pageLinks(ticketHead(page)), headProto(page)], [[], null]);
});

test('setup client: a ChatGPT ticket lists its prototypes too', async () => {
  const row = ticket('app/T-7');
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-7', row, null, [PROTOS[1]!]);
  assert.equal(plannerLine(page), null);
  assert.equal(conversationCard(page).all().find((element) => element.textContent === LISTED)?.tagName, 'DIV');
  assert.deepEqual(protoRows(page), [protoRow(PROTOS[1]!, 'app/T-7')]);
  assert.equal(headProto(page), null);
  assert.ok(pageLinks(nextStep(page)).some((link) => link.textContent === 'Plan ↗'));
});

test('setup client: prototypes with a bad name or time are left out; none draws nothing', async () => {
  const row = claudeRow();
  const bad = [
    { name: 'X.html', modified: PROTOS[0]!.modified }, { name: '../x.html', modified: PROTOS[0]!.modified }, { name: 'x.htm', modified: PROTOS[0]!.modified },
    { name: 'no-time.html' }, { name: 'num-time.html', modified: 5 }, 'a.html', null, PROTOS[1]!,
  ];
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-5', row, null, bad);
  assert.deepEqual(protoRows(page), [protoRow(PROTOS[1]!)]);

  // An empty list, and a payload without the key: neither the list, its words nor a link.
  for (const prototypes of [[], undefined]) {
    const none = await openPage([], [workspace('app')], [row]);
    await openTaskOf(none, 'app/T-5', row, null, prototypes);
    const card = conversationCard(none);
    assert.equal(card.querySelector('ul.hist'), null);
    assert.equal(card.all().some((element) => element.textContent === LISTED), false);
    assert.equal(headProto(none), null);
    assert.equal(pageLinks(ticketHead(none)).length, 0);
  }
});

test('setup client: the session\'s read every 10 s brings a new prototype; a failed read keeps the list', async () => {
  const row = claudeRow();
  const page = await openPage([], [workspace('app')], [row]);
  await openTaskOf(page, 'app/T-5', row, SESSION, PROTOS);
  assert.deepEqual(protoRows(page), [protoRow(PROTOS[0]!), protoRow(PROTOS[1]!)]);
  const third = { name: 'c-flow.html', modified: '2026-11-16T15:30:00.000Z' };
  assert.equal(page.tick(10000), 1);
  await page.flush();
  sessionReads(page)[0]!.respond(200, { session: SESSION, prototypes: [third, ...PROTOS] });
  await page.flush();
  assert.deepEqual(protoRows(page), [protoRow(third), protoRow(PROTOS[0]!), protoRow(PROTOS[1]!)]);
  // A failed read keeps the list.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  sessionReads(page)[1]!.fail();
  await page.flush();
  assert.deepEqual(protoRows(page), [protoRow(third), protoRow(PROTOS[0]!), protoRow(PROTOS[1]!)]);
  // The read that finds the session ended still gives the list.
  assert.equal(page.tick(10000), 1);
  await page.flush();
  sessionReads(page)[2]!.respond(200, { session: null, prototypes: [third] });
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'The planner session ended.');
  assert.deepEqual(protoRows(page), [protoRow(third)]);
});

// New ticket's images (SF-064): the bytes each type is told by.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = new TextEncoder().encode('GIF89a-body');
const files = (...list: File[]) => ({ files: list, types: list.length > 0 ? ['Files'] : ['text/plain'] });
const thumbs = (page: Page): Array<[string, string, string]> => page.$('ticket-images').querySelectorAll('figure').map((figure) => [figure.querySelector('img')!.src, figure.querySelector('img')!.alt, figure.querySelector('.mono')!.textContent]);

test('setup client: New ticket takes pasted, dropped and chosen images, names them by paste order and real type, keeps text paste, and uploads each after the ticket is created', async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  assert.equal(page.$('ticket-images').hidden, true);
  const limits = page.$('ticket-drop').querySelector('.nt-drop-text')!;
  assert.deepEqual([limits.querySelector('b')!.textContent, limits.querySelector('span')!.textContent], ['Paste with Ctrl+V anywhere in this form, or drop images here.', 'PNG, JPEG, WebP or GIF, up to 5 MB each, 10 at most. The planner reads them.']);
  assert.deepEqual([page.$('ticket-choose').textContent, page.$('ticket-files').getAttribute('accept'), page.$('ticket-files').getAttribute('multiple')], ['Choose files', 'image/png,image/jpeg,image/webp,image/gif', '']);

  // A text paste into "What you want" goes on as usual: nothing is taken.
  const text = page.$('ticket-request').dispatch('paste', { clipboardData: files() });
  await page.flush();
  assert.equal(text.defaultPrevented, false);
  assert.deepEqual([page.$('ticket-images').hidden, thumbs(page)], [true, []]);

  // Cells copied from a spreadsheet carry text and a picture of them: a paste into a text field stays text.
  const cells = page.$('ticket-request').dispatch('paste', { clipboardData: { files: [new File([PNG], 'cells.png')], types: ['text/plain', 'Files'] } });
  await page.flush();
  assert.deepEqual([cells.defaultPrevented, thumbs(page)], [false, []]);

  // An image pasted into the request, or anywhere in the form: a thumbnail from a blob: URL.
  const pasted = page.$('ticket-request').dispatch('paste', { clipboardData: files(new File([PNG], 'image.png', { type: 'image/png' })) });
  assert.equal(pasted.defaultPrevented, true);
  // A JPEG whose name says .png gets the extension of its real type; a non-image is refused.
  page.$('ticket-title').dispatch('paste', { clipboardData: files(new File([JPEG], 'photo.png', { type: 'image/png' }), new File(['plain text'], 'fake.png', { type: 'image/png' })) });
  await page.flush();
  assert.deepEqual(thumbs(page), [['blob:fake/1', 'Pasted image 1.png', '1.png'], ['blob:fake/2', 'Pasted image 2.jpg', '2.jpg']]);
  assert.equal(page.$('ticket-status').textContent, 'Not added: fake.png (not a PNG, JPEG, WebP or GIF image).');
  // A drop on the form adds too.
  const over = page.$('ticket-drop').dispatch('dragover', { dataTransfer: { files: [], types: ['Files'] } });
  assert.deepEqual([over.defaultPrevented, page.$('ticket-drop').classList.contains('over')], [true, true]);
  const drop = page.$('ticket-drop').dispatch('drop', { dataTransfer: files(new File([GIF], 'anim.gif', { type: 'image/gif' })) });
  await page.flush();
  assert.deepEqual([drop.defaultPrevented, page.$('ticket-drop').classList.contains('over')], [true, false]);
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.png', '2.jpg', '3.gif']);
  // Choose files adds what is picked, and empties the picker; picking nothing adds nothing.
  const picker = page.$('ticket-files');
  (picker as unknown as { files: File[] }).files = [new File([PNG], 'picked.png', { type: 'image/png' })];
  picker.dispatch('change');
  await page.flush();
  assert.deepEqual([thumbs(page).map((row) => row[2]), picker.value], [['1.png', '2.jpg', '3.gif', '4.png'], '']);
  (picker as unknown as { files: File[] }).files = [];
  picker.dispatch('change');
  await page.flush();
  assert.equal(thumbs(page).length, 4);
  // × removes one; the names stay in paste order.
  page.$('ticket-images').querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Remove 4.png')!.click();
  page.$('ticket-images').querySelectorAll('button').find((node) => node.getAttribute('aria-label') === 'Remove 2.jpg')!.click();
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.png', '2.gif']);
  assert.deepEqual(page.revokedUrls, ['blob:fake/4', 'blob:fake/2']);

  // Create only: api/tickets as before (JSON, unchanged), then each image in order under its shown name.
  page.$('ticket-workspace').value = 'app';
  page.$('ticket-key').value = 'T-1';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'One';
  page.$('ticket-request').value = 'See the screenshots.';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.headers['content-type'], JSON.parse(posts(page)[0]!.body!)], ['api/tickets', 'application/json', { workspace: 'app', ticket: 'T-1', title: 'One', request: 'See the screenshots.', owner: 'chatgpt', planning_source: 'planner' }]);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', path: '.software-factory/T-1.md', base: 'main' } });
  await page.flush();
  assert.equal(page.$('ticket-status').textContent, 'Ticket created; attaching 2 images…');
  assert.equal(page.$('ticket-create').disabled, true);
  const first = posts(page)[1]!;
  assert.deepEqual([first.path, first.headers['content-type'], first.body], ['api/tickets/app/T-1/attachments?name=1.png', 'application/octet-stream', undefined]);
  assert.deepEqual(new Uint8Array(await first.blob!.arrayBuffer()), PNG);
  assert.equal(posts(page).length, 2);
  // An image pasted while the uploads run is not sent with this ticket, and stays in the form.
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([JPEG], 'late.jpg')) });
  await page.flush();
  first.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  const second = posts(page)[2]!;
  assert.equal(second.path, 'api/tickets/app/T-1/attachments?name=2.gif');
  assert.deepEqual(new Uint8Array(await second.blob!.arrayBuffer()), GIF);
  second.respond(200, { ok: true, result: { name: '2.gif', bytes: GIF.length, type: 'image/gif' } });
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^Ticket created: \.software-factory\/T-1\.md in app .* 2 images attached\.$/);
  assert.equal(posts(page).length, 3);
  // The image pasted meanwhile waits for the next ticket: the page stays with it, asking nothing.
  assert.deepEqual([page.$('new-ticket').hidden, page.$('nt-discard').hidden, page.location.hash], [false, true, '#new-ticket']);
  assert.deepEqual([thumbs(page), page.$('ticket-create').disabled], [[['blob:fake/5', 'Pasted image 1.jpg', '1.jpg']], false]);
  assert.deepEqual(page.revokedUrls.sort(), ['blob:fake/1', 'blob:fake/2', 'blob:fake/3', 'blob:fake/4']);
});

test('setup client: an image upload that fails after the ticket was created keeps the ticket, and the form says which and why', async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'a.png'), new File([JPEG], 'b.jpg')) });
  await page.flush();
  page.$('ticket-workspace').value = 'app';
  page.$('ticket-key').value = 'T-2';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'Two';
  page.$('ticket-request').value = 'r';
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-2', path: '.software-factory/T-2.md', base: 'main' } });
  await page.flush();
  posts(page)[1]!.respond(400, { ok: false, error: { code: 'attachment_type', message: 'Only PNG, JPEG, WebP and GIF images can be attached.' } });
  await page.flush();
  posts(page)[2]!.respond(200, { ok: true, result: { name: '2.jpg', bytes: JPEG.length, type: 'image/jpeg' } });
  await page.flush();
  // The page stays with what failed; the ticket's fields and the images are cleared, and its card is highlighted.
  assert.equal(page.$('new-ticket').hidden, false);
  assert.equal(page.$('ticket-status').textContent,
    'Ticket created: .software-factory/T-2.md in app (base main). Plan it from its page. Not attached: 1.png (attachment_type: Only PNG, JPEG, WebP and GIF images can be attached.). Add it on the ticket\'s page: paste or drop on its Screenshots card.');
  assert.deepEqual([page.$('ticket-key').value, page.$('ticket-images').hidden, page.$('ticket-create').disabled], ['', true, false]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-2')], archived: [] });
  assert.equal(waitingCard(page, 'app/T-2')!.classList.contains('hl'), true);
  // A refused ticket uploads nothing.
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'c.png')) });
  await page.flush();
  page.$('ticket-key').value = 'T-2';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'Again';
  page.$('ticket-request').value = 'r';
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  assert.equal(posts(page).length, 4);
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.png']);
});

test('setup client: Create waits for images still being read, so each one pasted before Create goes up with this ticket (Fix 3, R2)', async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  fill(page, 'T-3', 'app');
  // Pasted, then Create at once: the image's bytes are still being read (released by the test) when Create is pressed.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  class SlowFile extends File {
    override slice(...args: Parameters<File['slice']>): Blob {
      const part = super.slice(...args);
      return { arrayBuffer: async () => (await gate, part.arrayBuffer()) } as unknown as Blob;
    }
  }
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new SlowFile([PNG], 'shot.png')) });
  page.$('ticket-create').click();
  await page.flush();
  // Nothing is created while the image is read.
  assert.equal(posts(page).length, 0);
  release();
  await page.flush();
  assert.equal(posts(page)[0]!.path, 'api/tickets');
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-3', path: '.software-factory/T-3.md', base: 'main' } });
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/tickets/app/T-3/attachments?name=1.png');
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.deepEqual([page.$('new-ticket').hidden, thumbs(page)], [true, []]);
  assert.match(page.$('toast-text').textContent, /1 image attached\.$/);

  // An image refused while Create waits: nothing is created; the form says why, and Create again goes on without it.
  page.$('open-new-ticket').click();
  fill(page, 'T-4', 'app');
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File(['plain text'], 'notes.png')) });
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.equal(page.$('ticket-status').textContent, 'Not added: notes.png (not a PNG, JPEG, WebP or GIF image).');
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[2]!.path], [3, 'api/tickets']);
});

test('setup client: Discard while an image is read drops the read and releases the previews; Keep editing keeps the draft',async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'kept.png')) });
  await page.flush();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  class SlowFile extends File {
    override slice(...args: Parameters<File['slice']>): Blob {
      const part = super.slice(...args);
      return { arrayBuffer: async () => (await gate, part.arrayBuffer()) } as unknown as Blob;
    }
  }
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new SlowFile([GIF], 'slow.gif')) });
  page.$('ticket-request').focus();
  // The top bar's Board asks first; Keep editing keeps everything, with the focus on Board again.
  page.$('open-board').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.$('nt-discard-title').textContent, page.document.activeElement, page.location.hash], [false, 'Discard this ticket?', page.$('nt-keep'), '#new-ticket']);
  page.$('nt-keep').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.document.activeElement, page.$('new-ticket').hidden, thumbs(page).length], [true, page.$('open-board'), false, 1]);
  // Escape with the question open is Keep editing too.
  page.$('open-board').click();
  page.key('Escape');
  assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden], [true, false]);
  // Discard: the previews are released, the board shows, and the read that ends later adds nothing.
  page.$('open-board').click();
  page.$('nt-discard-ok').click();
  assert.deepEqual([page.$('new-ticket').hidden, page.$('cols').hidden, page.location.hash, thumbs(page)], [true, false, '#board', []]);
  assert.deepEqual(page.revokedUrls, ['blob:fake/1']);
  release();
  await page.flush();
  assert.deepEqual([thumbs(page), page.$('ticket-status').textContent, [...page.objectUrls.keys()]], [[], '', ['blob:fake/1']]);
  // A new draft starts clean, and a clean page leaves without asking.
  page.$('open-new-ticket').click();
  assert.deepEqual([page.$('ticket-request').value, thumbs(page)], ['', []]);
  page.$('open-digest').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.location.hash], [true, '#digest']);
});

test('setup client: a read of a discarded draft that never ends leaves the next draft clean: no question on leaving, its images read at once, its Create sent without waiting (Fix 7, R10)', async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  fill(page, 'T-1', 'app');
  // A file whose read waits for gate.
  const gated = (gate: Promise<void>, bytes: BlobPart, name: string): File => new (class extends File {
    override slice(...args: Parameters<File['slice']>): Blob {
      const part = super.slice(...args);
      return { arrayBuffer: async () => (await gate, part.arrayBuffer()) } as unknown as Blob;
    }
  })([bytes], name);
  page.$('ticket-form').dispatch('paste', { clipboardData: files(gated(new Promise<void>(() => undefined), GIF, 'stuck.gif')) });
  // Its Create waits for the read; Discard ends that wait without a create.
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('ticket-status').textContent], [0, 'Reading the pasted images…']);
  page.$('open-board').click();
  page.$('nt-discard-ok').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('ticket-status').textContent, page.location.hash], [0, '', '#board']);
  // The next draft has no read under way: leaving its clean page asks nothing.
  page.$('open-new-ticket').click();
  page.$('open-digest').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.location.hash], [true, '#digest']);
  // Its paste is read at once, and its Create goes out at once with that image.
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'next.png')) });
  await page.flush();
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.png']);
  fill(page, 'T-2', 'app');
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!).ticket], [1, 'api/tickets', 'T-2']);
  posts(page)[0]!.respond(200, created('app', 'T-2'));
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/tickets/app/T-2/attachments?name=1.png');
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.deepEqual([posts(page).length, thumbs(page)], [2, []]);
  assert.match(page.$('toast-text').textContent, /1 image attached\.$/);

  // A discarded draft's read that ends while the next draft's read is under way: that Create still waits for its own.
  let releaseOld!: () => void;
  let releaseNew!: () => void;
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(gated(new Promise<void>((resolve) => (releaseOld = resolve)), GIF, 'old.gif')) });
  page.$('open-board').click();
  page.$('nt-discard-ok').click();
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(gated(new Promise<void>((resolve) => (releaseNew = resolve)), PNG, 'new.png')) });
  releaseOld();
  await page.flush();
  fill(page, 'T-3', 'app');
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, thumbs(page), page.$('ticket-status').textContent], [2, [], 'Reading the pasted images…']);
  releaseNew();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[2]!.path, JSON.parse(posts(page)[2]!.body!).ticket], [3, 'api/tickets', 'T-3']);
  posts(page)[2]!.respond(200, created('app', 'T-3'));
  await page.flush();
  assert.equal(posts(page)[3]!.path, 'api/tickets/app/T-3/attachments?name=1.png');
});

test('setup client: Create uploads the images of the moment it was pressed; one pasted while the ticket is being created stays for the next ticket (Fix 4, R2)', async () => {
  const page = await openPage([], [workspace('app')], []);
  page.$('open-new-ticket').click();
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'first.png')) });
  await page.flush();
  fill(page, 'T-5', 'app');
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(posts(page)[0]!.path, 'api/tickets');
  // The create answer is late; an image pasted meanwhile is not part of this ticket, and × is off for the one being sent.
  assert.equal(page.$('ticket-images').querySelector('button')!.disabled, true);
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([GIF], 'later.gif')) });
  await page.flush();
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.png', '2.gif']);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-5', path: '.software-factory/T-5.md', base: 'main' } });
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/tickets/app/T-5/attachments?name=1.png');
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.match(page.$('toast-text').textContent, /1 image attached\.$/);
  // The later image stays staged, first now, for the next ticket.
  assert.deepEqual(thumbs(page).map((row) => row[2]), ['1.gif']);
  assert.deepEqual(new Uint8Array(await page.objectUrls.get(thumbs(page)[0]![0])!.arrayBuffer()), GIF);

  // A refused create keeps every image, and × is on again; the page stayed with the image.
  assert.equal(page.$('new-ticket').hidden, false);
  fill(page, 'T-5', 'app');
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  assert.deepEqual([thumbs(page).map((row) => row[2]), page.$('ticket-images').querySelector('button')!.disabled, posts(page).length], [['1.gif'], false, 3]);
});

// A localStorage for the page: its entries, or (refuse) one whose getItem and setItem throw, as a
// browser that refuses storage.
function storage(entries: Record<string, string> = {}, refuse = false) {
  const items = new Map(Object.entries(entries));
  const check = (): void => {
    if (refuse) {
      throw new Error('SecurityError: storage is refused');
    }
  };
  return {
    items,
    getItem: (name: string): string | null => (check(), items.get(name) ?? null),
    setItem: (name: string, value: string): void => (check(), void items.set(name, value)),
  };
}

// The New ticket form filled for a ticket of a workspace, as typed (the key's input event: a typed key stays).
function fill(page: Page, key: string, workspaceName = 'web'): void {
  page.$('ticket-workspace').value = workspaceName;
  page.$('ticket-workspace').dispatch('change');
  page.$('ticket-key').value = key;
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = `Ticket ${key}`;
  page.$('ticket-request').value = 'Make it so.';
}

const created = (workspaceName: string, name: string) => ({ ok: true, result: { workspace: workspaceName, ticket: name, path: `.software-factory/${name}.md`, base: 'main' } });
// The create's answer in a workspace with auto_planner.
const createdAutoPlanner = (workspaceName: string, name: string) => ({ ok: true, result: { ...created(workspaceName, name).result, auto_planner: true } });
// What the toast says of a created ticket: planned, its page opens; else plan it from its page.
const createdText = (workspaceName: string, name: string, planned = false): string => `Ticket created: .software-factory/${name}.md in ${workspaceName} (base main).${planned ? '' : ' Plan it from its page.'}`;
const pageReads = (page: Page, key: string): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === `api/tickets/${key}/page`);
// The ticket's planned page as the server answers it: only its row matters to Create & plan.
const answerPage = (request: FetchRequest, row: ReturnType<typeof ticket>): void => request.respond(200, pagePayload(row));
const LINKLESS = 'Open the conversation on the ticket\'s page.';
const BLOCKED = 'The browser blocked the new tab: open the conversation on the ticket\'s page.';

test('setup client: the New ticket form starts on the workspace of the last ticket created in this browser, else the filter\'s, else the first; storage that throws changes nothing', async () => {
  // A stored workspace that is registered is the default.
  const remembered = await openPage([], [workspace('app'), workspace('web')], [], undefined, { localStorage: storage({ 'sf-ticket-workspace': 'web' }) });
  assert.equal(remembered.$('ticket-workspace').value, 'web');

  // One no longer registered falls through to the board's filter, else to the first workspace.
  const gone = await openPage([], [workspace('app'), workspace('web')], [], undefined, { localStorage: storage({ 'sf-ticket-workspace': 'old' }) });
  assert.equal(gone.$('ticket-workspace').value, 'app');
  gone.$('workspace-filter').value = 'web';
  gone.$('workspace-filter').dispatch('change');
  gone.$('ticket-workspace').value = '';
  gone.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
  assert.equal(gone.$('ticket-workspace').value, 'web');

  // A create stores its workspace; a refused one stores nothing.
  const store = storage();
  const page = await openPage([], [workspace('app'), workspace('web')], [], undefined, { localStorage: store });
  assert.equal(page.$('ticket-workspace').value, 'app');
  page.$('open-new-ticket').click();
  fill(page, 'W-7');
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  assert.deepEqual([...store.items], []);
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[1]!.respond(200, created('web', 'W-7'));
  await page.flush();
  assert.deepEqual([...store.items], [['sf-ticket-workspace', 'web']]);

  // Storage that throws: the first workspace, and a create without an error.
  const refused = await openPage([], [workspace('app'), workspace('web')], [], undefined, { localStorage: storage({}, true) });
  assert.equal(refused.$('ticket-workspace').value, 'app');
  refused.$('open-new-ticket').click();
  fill(refused, 'W-7');
  refused.$('ticket-create').click();
  await refused.flush();
  posts(refused)[0]!.respond(200, created('web', 'W-7'));
  await refused.flush();
  assert.deepEqual([refused.$('new-ticket').hidden, refused.$('toast-text').textContent], [true, createdText('web', 'W-7')]);
});

test('setup client: Create and plan with ChatGPT opens the tab in the click itself, closes it on a refusal, points it at the conversation once created, then opens the ticket\'s page when it is listed', async () => {
  const page = await openPage([], [workspace('app'), workspace('web')], []);
  page.$('open-new-ticket').click();
  // The primary action comes first, off exactly when Create only is.
  assert.deepEqual([page.$('ticket-plan').textContent, page.$('ticket-plan').type, page.$('ticket-plan').disabled], ['Create and plan', 'button', false]);
  assert.equal(page.$('owner-claude').parentNode!.textContent.trim(), 'ClaudeA planner session on the factory. You talk to it on the ticket\'s page.');

  // A field missing: no tab, no request, what the first invalid field needs.
  page.$('ticket-plan').click();
  await page.flush();
  assert.deepEqual([page.opened, posts(page), page.$('ticket-status').textContent], [[], [], 'Add a key: the ticket\'s name, such as ABC-123.']);

  // Refused: the tab opened in the click's own call (before any wait) closes; the form says why and keeps the input.
  fill(page, 'W-7');
  page.$('ticket-plan').click();
  assert.equal(page.opened.length, 1);
  assert.deepEqual([page.opened[0]!.url, page.opened[0]!.target, page.opened[0]!.tab!.opener], ['', '_blank', null]);
  await page.flush();
  assert.equal(page.$('ticket-plan').disabled, true);
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  assert.equal(page.opened[0]!.tab!.closed, true);
  assert.deepEqual([page.$('ticket-status').textContent, page.$('ticket-key').value, page.$('ticket-plan').disabled], ['Not created: exists', 'W-7', false]);

  // Created: the tab gets the server's URL read from the ticket's page; the drawer closes with Create's words.
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(page.opened.length, 2);
  posts(page)[1]!.respond(200, created('web', 'W-7'));
  await page.flush();
  const row = ticket('web/W-7');
  assert.equal(pageReads(page, 'web/W-7').length, 1);
  answerPage(pageReads(page, 'web/W-7')[0]!, row);
  await page.flush();
  const tab = page.opened[1]!.tab!;
  assert.deepEqual([tab.location.href, tab.opener, tab.closed], [row.conversation.url, null, false]);
  assert.deepEqual([page.$('new-ticket').hidden, page.$('toast-text').textContent, page.location.hash, page.$('ticket-status').textContent], [false, createdText('web', 'W-7', true), '#new-ticket', 'Created web/W-7: its page opens once the board lists it.']);
  // The ticket's page opens once the stream lists the ticket.
  page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-7/ticket');

  // A ticket the board already lists when the answer comes: its page opens at once.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  fill(page, 'W-8');
  page.$('ticket-plan').click();
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [row, ticket('web/W-8')], archived: [] });
  posts(page)[2]!.respond(200, created('web', 'W-8'));
  await page.flush();
  answerPage(pageReads(page, 'web/W-8')[0]!, ticket('web/W-8'));
  await page.flush();
  assert.equal(page.location.hash, '#web/W-8/ticket');
  assert.equal(page.opened[2]!.tab!.location.href, ticket('web/W-8').conversation.url);
  // Only a URL of the ChatGPT prefill ever reached a tab.
  assert.deepEqual(page.opened.filter((entry) => entry.tab!.location.href !== '').map((entry) => entry.tab!.location.href.startsWith(PREFIX)), [true, true]);
});

test('setup client: Create & plan without a link closes the tab, with a blocked tab reads nothing, and for Claude Code opens no tab; each opens the ticket\'s page', async () => {
  const page = await openPage([], [workspace('web')], []);
  page.$('open-new-ticket').click();
  // A message too long for a link: the tab closes and the toast says where the conversation is.
  fill(page, 'W-7');
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, created('web', 'W-7'));
  await page.flush();
  answerPage(pageReads(page, 'web/W-7')[0]!, ticket('web/W-7', { conversation: { message: 'x'.repeat(9000), url: null } }));
  await page.flush();
  assert.deepEqual([page.opened[0]!.tab!.closed, page.opened[0]!.tab!.location.href], [true, '']);
  assert.equal(page.$('toast-text').textContent, `${createdText('web', 'W-7', true)} ${LINKLESS}`);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-7/ticket');

  // A read that fails: the same.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  fill(page, 'W-8');
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[1]!.respond(200, created('web', 'W-8'));
  await page.flush();
  pageReads(page, 'web/W-8')[0]!.fail();
  await page.flush();
  assert.deepEqual([page.opened[1]!.tab!.closed, page.$('toast-text').textContent], [true, `${createdText('web', 'W-8', true)} ${LINKLESS}`]);

  // The browser blocks the tab: nothing is read, no error, the toast says so, the ticket's page opens.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  page.window.blockPopups = true;
  fill(page, 'W-9');
  page.$('ticket-plan').click();
  await page.flush();
  assert.deepEqual([page.opened.length, page.opened[2]!.tab], [3, null]);
  posts(page)[2]!.respond(200, created('web', 'W-9'));
  await page.flush();
  assert.equal(pageReads(page, 'web/W-9').length, 0);
  assert.deepEqual([page.$('new-ticket').hidden, page.$('toast-text').textContent], [false, `${createdText('web', 'W-9', true)} ${BLOCKED}`]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-9')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-9/ticket');

  // Claude Code: no tab; once created, the ticket's planner session starts (one post, {}), and the
  // ticket's page opens, where the planning card shows it starting, then running.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  page.window.blockPopups = false;
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  fill(page, 'W-10');
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(page.opened.length, 3);
  assert.equal(posts(page).length, 4);
  posts(page)[3]!.respond(200, created('web', 'W-10'));
  await page.flush();
  assert.deepEqual([pageReads(page, 'web/W-10').length, page.$('toast-text').textContent], [0, createdText('web', 'W-10', true)]);
  assert.equal(posts(page).length, 5);
  assert.deepEqual([posts(page)[4]!.path, posts(page)[4]!.body], ['api/tickets/web/W-10/planner', '{}']);
  const row = ticket('web/W-10', { owner: 'claude_code' });
  page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-10/ticket');
  pageReads(page, 'web/W-10')[0]!.respond(200, pagePayload(row));
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'Starting the planner in the planning copy of web…');
  posts(page)[4]!.respond(200, { ok: true, result: { started: true, session: { ...SESSION, name: 'Planner web W-10' } } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The planner of web/W-10 started.');
  assert.equal(plannerLine(page)!.textContent, `Planner session "Planner web W-10" runs since ${SESSION_DAY}.${HINT}`);
  assert.equal(posts(page).length, 5);
});

test('setup client: Create only with Claude, answered with auto_planner, is Create and plan: the images go up, then the planner starts once, and the ticket\'s page opens; an image that fails still starts it and keeps the form open', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { auto_planner: true })], []);
  page.$('open-new-ticket').click();
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('owner-claude').dispatch('change');
  // The page says so before anything is sent.
  assert.equal(page.$('ticket-actions-hint').textContent, 'A Claude session starts on the factory. Create only does the same here.');
  const create = async (key: string): Promise<FetchRequest> => {
    page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
    await page.flush();
    fill(page, key);
    page.$('ticket-create').click();
    await page.flush();
    const before = posts(page).length;
    posts(page).at(-1)!.respond(200, createdAutoPlanner('web', key));
    await page.flush();
    // The image goes up first; no start while it is in flight.
    assert.equal(posts(page).length, before + 1);
    const upload = posts(page).at(-1)!;
    assert.equal(upload.path, `api/tickets/web/${key}/attachments?name=1.png`);
    return upload;
  };

  // Every image attached: then the start, once, with {}; a refusal says why in the toast.
  const upload = await create('W-8');
  upload.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.equal(posts(page).length, 3);
  assert.deepEqual([posts(page)[2]!.path, posts(page)[2]!.body], ['api/tickets/web/W-8/planner', '{}']);
  assert.deepEqual([page.opened.length, page.$('new-ticket').hidden, page.$('toast-text').textContent], [0, false, `${createdText('web', 'W-8', true)} 1 image attached.`]);
  const message = 'Claude Code does not trust the planning copy of web yet: run sf planner trust web, accept its trust dialog, then start the planner again.';
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'planning_copy_untrusted', message } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, `planning_copy_untrusted: ${message}`);
  const row = ticket('web/W-8', { owner: 'claude_code' });
  page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-8/ticket');
  pageReads(page, 'web/W-8')[0]!.respond(200, pagePayload(row));
  await page.flush();
  assert.equal(plannerLine(page)!.textContent, 'No planner session runs.');
  assert.equal(posts(page).length, 3);

  // An image that fails: the start is still posted; the form stays open with what failed; no page opens.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  const failed = await create('W-9');
  failed.respond(400, { ok: false, error: { code: 'attachment_type', message: 'no' } });
  await page.flush();
  assert.equal(posts(page).length, 6);
  assert.deepEqual([posts(page)[5]!.path, posts(page)[5]!.body], ['api/tickets/web/W-9/planner', '{}']);
  assert.deepEqual([page.$('new-ticket').hidden, page.$('ticket-status').textContent],
    [false, 'Ticket created: .software-factory/W-9.md in web (base main). Not attached: 1.png (attachment_type: no). Add it on the ticket\'s page: paste or drop on its Screenshots card.']);
  posts(page)[5]!.respond(200, { ok: true, result: { started: true, session: { ...SESSION, name: 'Planner web W-9' } } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The planner of web/W-9 started.');
  page.streams.at(-1)!.emit('tickets', { tickets: [row, ticket('web/W-9', { owner: 'claude_code' })], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, posts(page).length, page.opened.length], ['#new-ticket', false, 6, 0]);
});

test('setup client: Create only starts no planner when the answer has no auto_planner, nor for ChatGPT when it has; no page opens', async () => {
  const page = await openPage([], [workspace('web')], []);
  // Claude, the answer without auto_planner: Create only as it was.
  page.$('open-new-ticket').click();
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  fill(page, 'W-8');
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[0]!.respond(200, created('web', 'W-8'));
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('new-ticket').hidden, page.$('toast-text').textContent], [1, true, createdText('web', 'W-8')]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-8', { owner: 'claude_code' })], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#board');

  // ChatGPT, the answer with auto_planner: no start, no tab, no page.
  page.$('open-new-ticket').click();
  page.$('owner-claude').checked = false;
  page.$('owner-chatgpt').checked = true;
  fill(page, 'W-9');
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[1]!.respond(200, createdAutoPlanner('web', 'W-9'));
  await page.flush();
  assert.deepEqual([posts(page).length, page.opened.length, page.$('new-ticket').hidden, page.$('toast-text').textContent], [2, 0, true, createdText('web', 'W-9')]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-8', { owner: 'claude_code' }), ticket('web/W-9')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#board');
  assert.equal(pageReads(page, 'web/W-9').length, 0);
});

test('setup client: a ticket Create and plan made opens only where the create left the user; Create only opens nothing', async () => {
  const page = await openPage([], [workspace('web')], []);
  page.$('open-new-ticket').click();
  fill(page, 'W-7');
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, created('web', 'W-7'));
  await page.flush();
  answerPage(pageReads(page, 'web/W-7')[0]!, ticket('web/W-7'));
  await page.flush();
  // The user went to Stats before the stream lists it: nothing opens, and the wait is over.
  page.$('open-stats').click();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#stats');
  page.$('open-board').click();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#board');

  // Create and plan answered, then Create only: the plain create drops the earlier wait; nothing opens.
  page.$('open-new-ticket').click();
  fill(page, 'W-8');
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[1]!.respond(200, created('web', 'W-8'));
  await page.flush();
  answerPage(pageReads(page, 'web/W-8')[0]!, ticket('web/W-8'));
  await page.flush();
  fill(page, 'W-9');
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[2]!.respond(200, created('web', 'W-9'));
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-7'), ticket('web/W-8'), ticket('web/W-9')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#board');
  assert.equal(page.opened.length, 2);
});

test('setup client: a create sent while an earlier Create & plan still reads its link replaces it; the earlier one points its tab but opens no page', async () => {
  const page = await openPage([], [workspace('web')], []);
  page.$('open-new-ticket').click();
  const submit = async (key: string, plan: boolean, index: number): Promise<void> => {
    fill(page, key);
    page.$(plan ? 'ticket-plan' : 'ticket-create').click();
    await page.flush();
    posts(page)[index]!.respond(200, created('web', key));
    await page.flush();
  };

  // Create & plan W-1 waits for its page read; Create W-2 goes in and is answered; then W-1's read answers.
  await submit('W-1', true, 0);
  const firstRead = pageReads(page, 'web/W-1')[0]!;
  await submit('W-2', false, 1);
  answerPage(firstRead, ticket('web/W-1'));
  await page.flush();
  assert.equal(page.opened[0]!.tab!.location.href, ticket('web/W-1').conversation.url);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1'), ticket('web/W-2')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#board');

  // Create & plan W-3 waits for its read; Create & plan W-4 goes in and completes; W-3's late read opens nothing.
  page.$('open-new-ticket').click();
  await submit('W-3', true, 2);
  const thirdRead = pageReads(page, 'web/W-3')[0]!;
  await submit('W-4', true, 3);
  answerPage(pageReads(page, 'web/W-4')[0]!, ticket('web/W-4'));
  await page.flush();
  answerPage(thirdRead, ticket('web/W-3'));
  await page.flush();
  assert.deepEqual([page.opened[1]!.tab!.location.href, page.opened[2]!.tab!.location.href], [ticket('web/W-3').conversation.url, ticket('web/W-4').conversation.url]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1'), ticket('web/W-2'), ticket('web/W-3')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#new-ticket');
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1'), ticket('web/W-2'), ticket('web/W-3'), ticket('web/W-4')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-4/ticket');

  // W-5's read answers while the newer W-6 is still being created: the form stays W-6's (its status,
  // the page shown), W-5's outcome goes to the toast, and W-6's refusal shows in the form.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  await submit('W-5', true, 4);
  fill(page, 'W-6');
  page.$('ticket-create').click();
  await page.flush();
  answerPage(pageReads(page, 'web/W-5')[0]!, ticket('web/W-5'));
  await page.flush();
  assert.deepEqual([page.$('new-ticket').hidden, page.$('ticket-status').textContent, page.$('toast-text').textContent], [false, 'Creating the ticket…', createdText('web', 'W-5', true)]);
  posts(page)[5]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'exists' } });
  await page.flush();
  assert.deepEqual([page.$('new-ticket').hidden, page.$('ticket-status').textContent, page.$('ticket-key-error').textContent, page.$('ticket-key').value], [false, 'Not created: exists', 'exists', 'W-6']);

  // An image of W-7 not attached, its read answering while the newer W-8 is being created: W-7's words go to the toast.
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
  await page.flush();
  await submit('W-7', true, 6);
  posts(page)[7]!.respond(400, { ok: false, error: { code: 'attachment_type', message: 'no' } });
  await page.flush();
  fill(page, 'W-8');
  page.$('ticket-create').click();
  await page.flush();
  answerPage(pageReads(page, 'web/W-7')[0]!, ticket('web/W-7'));
  await page.flush();
  assert.deepEqual([page.$('new-ticket').hidden, page.$('ticket-status').textContent], [false, 'Creating the ticket…']);
  assert.equal(page.$('toast-text').textContent, 'Ticket created: .software-factory/W-7.md in web (base main). Not attached: 1.png (attachment_type: no). Add it on the ticket\'s page: paste or drop on its Screenshots card.');
});

test('setup client: Create & plan uploads the images before it reads the link; an upload that fails keeps the form open with Create\'s words, still points the tab, and opens no page', async () => {
  const page = await openPage([], [workspace('web')], []);
  page.$('open-new-ticket').click();
  const plan = async (key: string): Promise<{ create: FetchRequest; upload: FetchRequest }> => {
    page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
    await page.flush();
    fill(page, key);
    page.$('ticket-plan').click();
    await page.flush();
    const create = posts(page).at(-1)!;
    create.respond(200, created('web', key));
    await page.flush();
    return { create, upload: posts(page).at(-1)! };
  };
  const failText = (key: string): string => `Ticket created: .software-factory/${key}.md in web (base main). Not attached: 1.png (attachment_type: no). Add it on the ticket's page: paste or drop on its Screenshots card.`;

  // Every image attached: the upload, then the read; Create's words with the count, then the page.
  const first = await plan('W-1');
  assert.equal(first.upload.path, 'api/tickets/web/W-1/attachments?name=1.png');
  assert.equal(pageReads(page, 'web/W-1').length, 0);
  first.upload.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  const read = pageReads(page, 'web/W-1')[0]!;
  assert.ok(page.requests.indexOf(first.upload) < page.requests.indexOf(read));
  answerPage(read, ticket('web/W-1'));
  await page.flush();
  assert.deepEqual([page.opened[0]!.tab!.location.href, page.$('toast-text').textContent], [ticket('web/W-1').conversation.url, `${createdText('web', 'W-1', true)} 1 image attached.`]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#web/W-1/ticket');
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();

  // An upload that fails: the tab still gets the conversation; the form stays with Create's words; no page opens.
  const second = await plan('W-2');
  second.upload.respond(400, { ok: false, error: { code: 'attachment_type', message: 'no' } });
  await page.flush();
  answerPage(pageReads(page, 'web/W-2')[0]!, ticket('web/W-2'));
  await page.flush();
  assert.deepEqual([page.opened[1]!.tab!.location.href, page.$('new-ticket').hidden, page.$('ticket-status').textContent], [ticket('web/W-2').conversation.url, false, failText('W-2')]);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('web/W-1'), ticket('web/W-2')], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden], ['#new-ticket', false]);

  // Without a link, the status line ends with where the conversation is.
  const third = await plan('W-3');
  third.upload.respond(400, { ok: false, error: { code: 'attachment_type', message: 'no' } });
  await page.flush();
  answerPage(pageReads(page, 'web/W-3')[0]!, ticket('web/W-3', { conversation: { message: 'x', url: null } }));
  await page.flush();
  assert.deepEqual([page.opened[2]!.tab!.closed, page.$('ticket-status').textContent], [true, `${failText('W-3')} ${LINKLESS}`]);

  // A blocked tab: nothing read; the status line ends with the blocked tab.
  page.window.blockPopups = true;
  const fourth = await plan('W-4');
  fourth.upload.respond(400, { ok: false, error: { code: 'attachment_type', message: 'no' } });
  await page.flush();
  assert.deepEqual([pageReads(page, 'web/W-4').length, page.$('ticket-status').textContent], [0, `${failText('W-4')} ${BLOCKED}`]);
});

// ---------- A Jira issue as the plan (planning-source.js) ----------

const sourced = (name: string, source: 'planner' | 'jira', problem: string | null = null) => ({ ...workspace(name), planning_source: source, planning_problem: problem }) as ReturnType<typeof workspace>;
const PROBLEM = 'workflows/bad.yaml:5:5: planning.request.planning_source: Expected "planner" or "jira".';

test('setup client: a workspace whose plans are Jira issues asks only for the issue: Create and check posts it with an empty title and request, waits for the images, posts {} once to its check (check_running is a check under way), and opens its page without a planner; a planner workspace gets its fields back; a workflow that does not load says why', async () => {
  const page = await openPage([], [sourced('jira', 'jira'), sourced('web', 'planner'), sourced('bad', 'planner', PROBLEM)], []);
  const choose = async (name: string): Promise<void> => {
    page.$('ticket-workspace').value = name;
    page.$('ticket-workspace').dispatch('change');
    await page.flush();
  };
  const shown = (...ids: string[]): boolean[] => ids.map((id) => !page.$(id).hidden);
  page.$('open-new-ticket').click();
  await choose('web');
  page.$('ticket-title').value = 'My title';
  await choose('jira');
  // The Jira plan's form: the issue, "The Jira issue is the plan.", Create and check; no key, no planner fields or actions.
  assert.deepEqual(shown('ticket-issue-field', 'ticket-check', 'ticket-key-field', 'ticket-title-field', 'ticket-request-field', 'ticket-planner', 'ticket-plan', 'ticket-create', 'ticket-fill'), [true, true, false, false, false, false, false, false, false]);
  assert.deepEqual([page.$('ticket-issue-hint').textContent, page.$('ticket-check').textContent, page.$('ticket-actions-hint').textContent, page.$('ticket-image-hint').hidden],
    ['The Jira issue is the plan.', 'Create and check', 'Saves the issue as the plan and asks for its check.', true]);
  assert.equal(rail(page)[0], 'The Jira issue is the plan: Create and check saves the issue as the plan. Refresh on its page reads it again.');
  // No issue: nothing sent, the issue says so and has the focus.
  page.$('ticket-check').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('ticket-issue-error').textContent, page.document.activeElement], [0, 'Add the Jira issue: it is the plan, such as ABC-123.', page.$('ticket-issue')]);
  // With an image: the create, then the image, then one check; Ctrl+Enter is Create and check.
  page.$('ticket-issue').value = ' ABC-1 ';
  page.$('ticket-issue').dispatch('input');
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
  await page.flush();
  page.$('ticket-issue').focus();
  page.key('Enter', { ctrlKey: true });
  page.$('ticket-check').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/tickets', { workspace: 'jira', ticket: 'ABC-1', title: '', request: '', planning_source: 'jira' }]);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'jira', ticket: 'ABC-1', path: '.software-factory/ABC-1.md', base: 'main', planning_source: 'jira' } });
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[1]!.path], [2, 'api/tickets/jira/ABC-1/attachments?name=1.png']);
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[2]!.path, posts(page)[2]!.body], [3, 'api/tickets/jira/ABC-1/check', '{}']);
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'check_running', message: 'A Task check of jira/ABC-1 is already running.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Saved .software-factory/ABC-1.md in jira (base main) from the Jira issue. Its check is already running. 1 image attached.');
  // Its page opens once listed; no planner starts, no tab opens.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('jira/ABC-1')], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#jira/ABC-1/ticket');
  assert.deepEqual([posts(page).length, page.opened.length, posts(page).some((request) => request.path.endsWith('/planner'))], [3, 0, false]);
  // A started check says so; a check that does not start says why; a taken issue says so under the issue.
  page.$('open-new-ticket').click();
  await choose('jira');
  page.$('ticket-issue').value = 'ABC-2';
  page.$('ticket-check').click();
  await page.flush();
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'ABC-2 exists: choose another key.' } });
  await page.flush();
  assert.deepEqual([page.$('ticket-issue-error').textContent, page.document.activeElement, posts(page).length], ['ABC-2 exists: choose another key.', page.$('ticket-issue'), 4]);
  page.$('ticket-issue').value = 'ABC-3';
  page.$('ticket-check').click();
  await page.flush();
  posts(page)[4]!.respond(200, { ok: true, result: { workspace: 'jira', ticket: 'ABC-3', path: '.software-factory/ABC-3.md', base: 'main', planning_source: 'jira' } });
  await page.flush();
  posts(page)[5]!.respond(503, { ok: false, error: { code: 'check_unavailable', message: 'No checker.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Saved .software-factory/ABC-3.md in jira (base main) from the Jira issue. Its check did not start (check_unavailable: No checker.): start it on its page.');
  assert.equal(posts(page).length, 6);
  // Back to a planner workspace: its fields and actions, the title as it was typed.
  page.$('ticket').querySelector('[data-back]')!.click();
  page.$('open-new-ticket').click();
  await choose('web');
  assert.deepEqual(shown('ticket-key-field', 'ticket-title-field', 'ticket-request-field', 'ticket-planner', 'ticket-plan', 'ticket-create', 'ticket-check', 'ticket-issue-field'), [true, true, true, true, true, true, false, false]);
  assert.equal(page.$('ticket-source').hidden, true);
  // A workflow that does not load: planner, and the line says why.
  await choose('bad');
  assert.deepEqual([page.$('ticket-source').hidden, page.$('ticket-source').textContent], [false, `This workspace's workflow does not load, so New ticket plans with a planner session: ${PROBLEM}`]);
});

test('setup client: Create and check of a Jira issue that is no issue key sends nothing: the issue says so and has the focus; a valid key, the largest included, is sent (Fix 9, R14)', async () => {
  const page = await openPage([], [sourced('jira', 'jira')], []);
  page.$('open-new-ticket').click();
  await page.flush();
  const NOT_A_KEY = 'A Jira issue is its project\'s capital letters, a "-" and its number, such as ABC-123.';
  for (const issue of ['../ABC', 'abc-1', 'ABC-', '-1', 'ABC 1', '1ABC-1', 'ABC-1/check', `A${'B'.repeat(20)}-1`, `ABC-${'1'.repeat(11)}`]) {
    page.$('ticket-issue').value = issue;
    page.$('ticket-issue').dispatch('input');
    page.$('ticket-title').focus();
    page.$('ticket-check').click();
    await page.flush();
    assert.deepEqual([posts(page).length, page.$('ticket-issue-error').textContent, page.$('ticket-issue-error').hidden, page.$('ticket-issue').getAttribute('aria-invalid'), page.$('ticket-status').textContent, page.document.activeElement === page.$('ticket-issue')], [0, NOT_A_KEY, false, 'true', NOT_A_KEY, true], issue);
  }
  // Ctrl+Enter too.
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.equal(posts(page).length, 0);
  // Typing clears the error; the largest key the server takes is sent.
  const largest = `A${'_'.repeat(19)}-${'9'.repeat(10)}`;
  page.$('ticket-issue').value = largest;
  page.$('ticket-issue').dispatch('input');
  assert.equal(page.$('ticket-issue-error').hidden, true);
  page.$('ticket-check').click();
  await page.flush();
  assert.deepEqual([posts(page).length, JSON.parse(posts(page)[0]!.body!).ticket], [1, largest]);
});

test('setup client: a title the server would refuse (over 200 characters, a NUL) sends nothing from either action or Ctrl+Enter: the title says so and has the focus; 200 characters are sent (Fix 10, R15)', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { suggested_key: 'W-9' })], []);
  page.$('open-new-ticket').click();
  const refused = (text: string, label: string): void => {
    assert.deepEqual([posts(page).length, page.opened.length, page.$('ticket-title-error').textContent, page.$('ticket-title-error').hidden, page.$('ticket-title').getAttribute('aria-invalid'), page.$('ticket-status').textContent, page.document.activeElement === page.$('ticket-title')], [0, 0, text, false, 'true', text, true], label);
  };
  const LONG = 'A title is at most 200 characters; this one has 201.';
  // The spaces around the words are trimmed before the count, as on the server.
  page.$('ticket-title').value = `  ${'t'.repeat(201)}  `;
  for (const action of ['ticket-plan', 'ticket-create']) {
    page.$('ticket-key').focus();
    page.$(action).click();
    await page.flush();
    refused(LONG, action);
  }
  page.$('ticket-key').focus();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  refused(LONG, 'Ctrl+Enter');
  page.$('ticket-title').value = 'One\0two';
  page.$('ticket-create').click();
  await page.flush();
  refused('A title is one line, with no line break or NUL character.', 'NUL');
  // Typing clears the error; the longest title the server takes is sent, trimmed.
  page.$('ticket-title').value = `  ${'t'.repeat(200)}  `;
  page.$('ticket-title').dispatch('input');
  assert.deepEqual([page.$('ticket-title-error').hidden, page.$('ticket-title').getAttribute('aria-invalid')], [true, null]);
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, JSON.parse(posts(page)[0]!.body!).title], [1, 't'.repeat(200)]);
});

test('setup client: words the server would refuse (a NUL, an unpaired surrogate, over 65536 UTF-8 bytes) send nothing and open no tab: the request says so and has the focus; 65536 bytes are sent as typed (Fix 11, R16)', async () => {
  const page = await openPage([], [workspace('web', 0, null, null, { suggested_key: 'W-9' })], []);
  page.$('open-new-ticket').click();
  page.$('ticket-title').value = 'Words';
  const refused = (text: string, label: string): void => {
    assert.deepEqual([posts(page).length, page.opened.length, page.$('ticket-request-error').textContent, page.$('ticket-request-error').hidden, page.$('ticket-request').getAttribute('aria-invalid'), page.$('ticket-status').textContent, page.document.activeElement === page.$('ticket-request')], [0, 0, text, false, 'true', text, true], label);
  };
  // 16384 emoji (a surrogate pair each, 4 bytes) are 65536 bytes; one more byte is over.
  const largest = '😀'.repeat(16384);
  const cases: Array<[string, string, string]> = [
    ['NUL', 'Before\0after', 'The words may not contain a NUL character.'],
    ['high surrogate', 'Broken \uD83D here', 'The words hold a broken character (an unpaired surrogate): type or paste that part again.'],
    ['low surrogate at the end', 'Broken \uDE00', 'The words hold a broken character (an unpaired surrogate): type or paste that part again.'],
    ['65537 bytes', `${largest}a`, 'The words are at most 65536 UTF-8 bytes; these have 65537.'],
    ['65538 bytes in 2-byte letters', 'é'.repeat(32769), 'The words are at most 65536 UTF-8 bytes; these have 65538.'],
  ];
  for (const [label, request, text] of cases) {
    page.$('ticket-request').value = request;
    for (const action of ['ticket-plan', 'ticket-create']) {
      page.$('ticket-title').focus();
      page.$(action).click();
      await page.flush();
      refused(text, `${label}, ${action}`);
    }
    page.$('ticket-title').focus();
    page.key('Enter', { ctrlKey: true });
    await page.flush();
    refused(text, `${label}, Ctrl+Enter`);
  }
  // The title comes first in the form: an invalid title gets the focus, and both say what they need.
  page.$('ticket-title').value = '';
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.document.activeElement === page.$('ticket-title'), page.$('ticket-request-error').hidden], [0, true, false]);
  page.$('ticket-title').value = 'Words';
  // Typing clears the error; the largest request is sent as typed, spaces around it included.
  page.$('ticket-request').value = ` ${'😀'.repeat(16383)}12 `;
  page.$('ticket-request').dispatch('input');
  assert.deepEqual([page.$('ticket-request-error').hidden, page.$('ticket-request').getAttribute('aria-invalid')], [true, null]);
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual([posts(page).length, JSON.parse(posts(page)[0]!.body!).request === ` ${'😀'.repeat(16383)}12 `], [1, true]);
});

test('setup client (Fix 5, R8): Create and check clicked again while an image is still being read, or while its create runs, sends nothing more: one create, one image, one check', async () => {
  const page = await openPage([], [sourced('jira', 'jira')], []);
  page.$('open-new-ticket').click();
  page.$('ticket-workspace').value = 'jira';
  page.$('ticket-workspace').dispatch('change');
  await page.flush();
  page.$('ticket-issue').value = 'ABC-7';
  page.$('ticket-issue').dispatch('input');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  class SlowFile extends File {
    override slice(...args: Parameters<File['slice']>): Blob {
      const part = super.slice(...args);
      return { arrayBuffer: async () => (await gate, part.arrayBuffer()) } as unknown as Blob;
    }
  }
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new SlowFile([PNG], 'shot.png')) });
  // The first click turns the button off; clicks that reach it anyway (sent as events: a click queued
  // before the button was redrawn) and a Ctrl+Enter while the image is read send nothing.
  page.$('ticket-check').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('ticket-check').disabled], [0, true]);
  page.$('ticket-check').dispatch('click');
  page.$('ticket-check').dispatch('click');
  page.$('ticket-issue').focus();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.equal(posts(page).length, 0);
  // The read ends: one create, and the button stays off while it runs; a click meanwhile sends nothing.
  release();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[0]!.path, page.$('ticket-check').disabled], [1, 'api/tickets', true]);
  page.$('ticket-check').dispatch('click');
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'jira', ticket: 'ABC-7', path: '.software-factory/ABC-7.md', base: 'main', planning_source: 'jira' } });
  await page.flush();
  // The image goes up; a click while it does sends nothing.
  assert.deepEqual([posts(page).length, posts(page)[1]!.path, page.$('ticket-check').disabled], [2, 'api/tickets/jira/ABC-7/attachments?name=1.png', true]);
  page.$('ticket-check').dispatch('click');
  await page.flush();
  assert.equal(posts(page).length, 2);
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[2]!.path], [3, 'api/tickets/jira/ABC-7/check']);
  posts(page)[2]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Saved .software-factory/ABC-7.md in jira (base main) from the Jira issue. Its check has started. 1 image attached.');
  assert.deepEqual([posts(page).length, posts(page).filter((request) => request.path === 'api/tickets').length], [3, 1]);
});

// The workflow payload New ticket reads for a workspace: its plan check's policy (each value from
// the default), the plan revision (enabled, rounds) and the approval mode; null policy: the workflow
// did not load.
function flowOf(name: string, policy: { executor: string; beside?: string; enabled?: string; automatic?: string; revision?: boolean; rounds?: number | null; approval?: string | null } | null) {
  const value = (v: string | null) => ({ value: v, from: 'default', setting: null });
  if (policy === null) {
    return { workspaces: [name], selection: { workspace: name, state: 'invalid', diagnostic: { message: 'bad', file: null, line: null, column: null, problems: 1 } }, can_edit_overlay: false };
  }
  const stage = (id: string, extra: Record<string, unknown>) => ({ id, label: id, policy: null, revision_policy: null, approval_mode: null, planning_source: null, ...extra });
  return {
    workspaces: [name], can_edit_overlay: false,
    selection: {
      workspace: name, state: 'ok', planning: {
        note: '', stages: [
          stage('task_check', { policy: { enabled: value(policy.enabled ?? 'on'), automatic: value(policy.automatic ?? 'on'), executor: value(policy.executor), codex_beside: policy.beside === undefined ? null : value(policy.beside) } }),
          stage('plan_revision', { revision_policy: { enabled: { value: policy.revision ?? true, source: 'default' }, rounds: { value: policy.rounds === undefined ? 2 : policy.rounds, source: 'workspaces.json' } } }),
          ...policy.approval === null ? [] : [stage('approval', { approval_mode: value(policy.approval ?? 'advisory') })],
        ],
      },
    },
  };
}

// The steps of What happens next, each with its title and its words, and the link under them with its address.
const rail = (page: Page): string[] => page.$('nt-rail').querySelectorAll('li').map((item) => `${item.querySelector('b')!.textContent}: ${item.querySelector('p')!.textContent}`);
const flowLink = (page: Page): string[] | null => (page.$('nt-flow').hidden ? null : [page.$('nt-flow-link').textContent, page.$('nt-flow-link').getAttribute('href')!]);
const ABOUT = 'ticket-workflow-about';
const QUEUE_STARTS = 'It starts on its own when a slot is free and the tickets it needs have landed or completed without a change.';

test('setup client: What happens next follows the workspace\'s workflow: who checks, automatic checks, the plan revision and the approval; the planner chosen; the landing; an older or another workspace\'s answer is ignored', async () => {
  const page = await openPage([], [workspace('app'), workspace('web', 0, null, null, { auto_land: true })], []);
  const reads = (name: string): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === `api/workflows?workspace=${name}`);
  const READING = 'Reading the workspace\'s workflow…';
  const choose = (name: string): void => {
    page.$('ticket-workspace').value = name;
    page.$('ticket-workspace').dispatch('change');
  };
  page.$('open-new-ticket').click();
  assert.equal(reads('app').length, 1);
  assert.deepEqual(rail(page).slice(1, 3), [`The plan is checked: ${READING}`, `It waits in the queue: ${READING} ${QUEUE_STARTS}`]);
  // Claude checks, revision and approval: the rail's five steps.
  reads('app')[0]!.respond(200, flowOf('app', { executor: 'claude' }));
  await page.flush();
  assert.equal(page.$('ticket-workflow-status').textContent, 'Workflows could not be read.');
  assert.deepEqual(rail(page), [
    'You and ChatGPT talk it through: ChatGPT asks you questions then writes the plan.',
    'Claude checks the plan: Codex revises queued plans, up to 2 rounds.',
    `It waits in the queue: Approval is optional. The queue can start without it. ${QUEUE_STARTS}`,
    'The factory builds it: The Implementer writes the change, Claude and Codex review it, and the factory writes the MR text.',
    'You review and push: The branch comes back to you to approve and push.',
  ]);
  assert.deepEqual(page.$('nt-rail').querySelectorAll('li').map((item) => item.className), ['nt-step wp-a-you you', 'nt-step wp-a-claude', 'nt-step wp-a-factory', 'nt-step wp-a-impl', 'nt-step wp-a-you you']);
  assert.equal(page.$('nt-next-for').textContent, 'For app, planned by ChatGPT.');
  // Claude plans: the first step says so.
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('owner-claude').dispatch('change');
  assert.equal(rail(page)[0], 'You and Claude talk it through: Claude asks you questions, may build a prototype, then writes the plan.');
  // Another workspace: read once; an answer for the first workspace arriving later is ignored; auto_land lands it.
  choose('web');
  choose('app');
  choose('web');
  assert.deepEqual([reads('app').length, reads('web').length], [2, 2]);
  reads('web')[1]!.respond(200, flowOf('web', { executor: 'codex', approval: 'required' }));
  reads('app')[1]!.respond(200, flowOf('app', { executor: 'both' }));
  reads('web')[0]!.respond(200, flowOf('web', { executor: 'both' }));
  await page.flush();
  // The words of the two steps that follow the policy: the plan check and the queue.
  const REVISES = 'Codex revises queued plans, up to 2 rounds.';
  const NO_REVISION = 'Automatic plan revision is off.';
  const BY_HAND = `Automatic checks are off. You can check manually. ${NO_REVISION}`;
  const OPTIONAL = 'Approval is optional. The queue can start without it.';
  const REQUIRED = 'Approval required before Start or Force.';
  const UNKNOWN_CHECK = 'The plan is checked: Who checks it is not known here: see Workflow settings.';
  const UNKNOWN_APPROVAL = 'Whether it needs approval is not known here: see Workflow settings.';
  const says = (check: string, approval: string): string[] => [check, `It waits in the queue: ${approval} ${QUEUE_STARTS}`];
  assert.deepEqual(rail(page).slice(1, 3), says(`Codex checks the plan: ${REVISES}`, REQUIRED));
  assert.equal(rail(page)[4], 'It lands on main: The factory lands it after the checks pass.');
  // Each variant of the policy, read afresh on each opening.
  const variants: Array<[Parameters<typeof flowOf>[1], string, string]> = [
    [{ executor: 'both' }, `Claude and Codex checks the plan: ${REVISES}`, OPTIONAL],
    [{ executor: 'default', beside: 'auto' }, `Claude, with Codex when due checks the plan: ${REVISES}`, OPTIONAL],
    [{ executor: 'default', beside: 'off' }, `Claude checks the plan: ${REVISES}`, OPTIONAL],
    [{ executor: 'claude', automatic: 'off' }, `Claude checks the plan: ${BY_HAND}`, OPTIONAL],
    [{ executor: 'codex', automatic: 'off' }, `Codex checks the plan: ${BY_HAND}`, OPTIONAL],
    [{ executor: 'claude', enabled: 'off' }, `Claude checks the plan: ${BY_HAND}`, OPTIONAL],
    [{ executor: 'claude', automatic: 'off', approval: 'required' }, `Claude checks the plan: ${BY_HAND}`, REQUIRED],
    [{ executor: 'claude', revision: false }, `Claude checks the plan: ${NO_REVISION}`, OPTIONAL],
    [{ executor: 'claude', rounds: null }, `Claude checks the plan: ${NO_REVISION}`, OPTIONAL],
    [{ executor: 'claude', rounds: 1 }, 'Claude checks the plan: Codex revises queued plans, up to 1 round.', OPTIONAL],
    // The approval is said only as the workflow states it: no approval stage, or a mode it does not name.
    [{ executor: 'claude', approval: null }, `Claude checks the plan: ${REVISES}`, UNKNOWN_APPROVAL],
    [{ executor: 'claude', approval: 'strict' }, `Claude checks the plan: ${REVISES}`, UNKNOWN_APPROVAL],
    [{ executor: 'nobody', approval: 'required' }, UNKNOWN_CHECK, REQUIRED],
    [{ executor: 'nobody', approval: null }, UNKNOWN_CHECK, UNKNOWN_APPROVAL],
    [null, UNKNOWN_CHECK, UNKNOWN_APPROVAL],
  ];
  for (const [policy, check, approval] of variants) {
    page.$('nt-cancel').click();
    page.$('open-new-ticket').click();
    reads('web').at(-1)!.respond(200, flowOf('web', policy));
    await page.flush();
    assert.deepEqual(rail(page).slice(1, 3), says(check, approval), JSON.stringify(policy));
  }
  // A read that fails: where to look, for the check and for the approval.
  page.$('nt-cancel').click();
  page.$('open-new-ticket').click();
  reads('web').at(-1)!.fail();
  await page.flush();
  assert.deepEqual(rail(page).slice(1, 3), says(UNKNOWN_CHECK, UNKNOWN_APPROVAL));
  assert.equal(page.$('ticket-workflow-retry').hidden, false);
  page.$('ticket-title').value = 'Keep this draft';
  page.$('ticket-workflow-retry').click();
  reads('web').at(-1)!.respond(200, {
    ...flowOf('web', { executor: 'claude' }),
    ticket_workflows: [{ id: 'classic', description: '', code: false, default: false, problem: 'This workflow could not be loaded.' }],
  });
  await page.flush();
  // None can be used: the form goes on as it does without a choice.
  assert.equal(page.$('ticket-workflows').querySelector('input')!.disabled, true);
  assert.equal(page.$(ABOUT).textContent, 'Classic is off: this workflow could not be loaded.');
  assert.equal(page.$('ticket-plan').disabled, false);
  choose('app');
  choose('web');
  reads('web').at(-1)!.respond(200, {
    ...flowOf('web', { executor: 'claude' }),
    ticket_workflows: [{ id: 'my_review', description: 'Read it.', code: true, default: true, problem: null }],
  });
  await page.flush();
  assert.equal(page.$('ticket-workflow-retry').hidden, true);
  assert.deepEqual([page.$('ticket-workflows').textContent, page.$('ticket-workflows').querySelector('input'), page.$(ABOUT).textContent], ['My review', null, 'Read it.']);
  assert.equal(page.$('ticket-title').value, 'Keep this draft');
});

test('setup client: the workflows of New ticket are short choices with the default marked; the paragraph below says what the chosen one does, then why each other one is off; the link under the steps leads to the default\'s settings or to another one\'s page, and asks when there is a draft', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-1' })], []);
  const reads = (): FetchRequest[] => page.requests.filter(({ path }) => path === 'api/workflows?workspace=app');
  const rows = (): FakeElement[] => page.$('ticket-workflows').querySelectorAll('input');
  const choice = (id: string, more: Record<string, unknown> = {}) => ({ id, description: '', code: true, default: false, problem: null as string | null, ...more });
  const list = [
    choice('classic', { description: 'Implement, Review round', default: true }), choice('symphony', { description: 'Writes a symphony.' }),
    choice('read_guide', { description: 'Read the guide.', problem: 'This workflow names a skill that is not installed.' }), choice('Bad name.yaml', { problem: 'This workflow file has an invalid name.' }),
  ];
  const pick = (radio: FakeElement): void => {
    radio.checked = true;
    radio.dispatch('change');
  };
  const DEFAULT = '#workflow?ws=app';
  const off = 'Read guide is off: this workflow names a skill that is not installed. Bad name.yaml is off: this workflow file has an invalid name.';
  page.$('open-new-ticket').click();
  // The name of the default comes with the choices: before them, and after a read that failed, it is not known.
  assert.deepEqual(flowLink(page), ['Default workflow in app', DEFAULT]);
  reads()[0]!.fail();
  await page.flush();
  assert.deepEqual(flowLink(page), ['Default workflow in app', DEFAULT]);
  page.$('ticket-workflow-retry').click();
  reads()[1]!.respond(200, { ...flowOf('app', { executor: 'claude' }), ticket_workflows: list });
  await page.flush();
  assert.deepEqual(page.$('ticket-workflows').querySelectorAll('label').map((label) => label.textContent), ['Classic default', 'Symphony', 'Read guide', 'Bad name.yaml']);
  assert.deepEqual(rows().map((radio) => [radio.checked, radio.disabled]), [[true, false], [false, false], [false, true], [false, true]]);
  assert.equal(page.$(ABOUT).textContent, `Implement, Review round. ${off}`);
  assert.deepEqual(flowLink(page), ['Classic in app', DEFAULT]);
  pick(rows()[1]!);
  assert.equal(page.$(ABOUT).textContent, `Writes a symphony. ${off}`);
  assert.deepEqual(flowLink(page), ['Symphony', '#workflows?ws=app&id=symphony']);

  // A clean form leaves the click to the browser, and so does a click for a new tab over a draft.
  const link = page.$('nt-flow-link');
  const follow = (how: Record<string, unknown> = {}): boolean => link.dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...how }).defaultPrevented;
  assert.deepEqual([follow(), page.$('nt-discard').hidden], [false, true]);
  page.$('ticket-title').value = 'A draft';
  assert.deepEqual([follow({ ctrlKey: true }), page.$('nt-discard').hidden], [false, true]);
  assert.deepEqual([follow(), page.$('nt-discard').hidden], [true, false]);
  page.$('nt-keep').click();
  assert.deepEqual([page.document.activeElement, page.$('ticket-title').value, page.location.hash], [link, 'A draft', '#new-ticket']);

  // A refused choice: none is chosen until the person chooses, and the link is the default's.
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(sentTickets(page)[0]!.workflow, 'symphony');
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_workflow_changed', message: CHOICE_GONE } });
  await page.flush();
  assert.deepEqual(flowLink(page), ['Default workflow in app', DEFAULT]);
  reads()[2]!.respond(200, { ...flowOf('app', { executor: 'claude' }), ticket_workflows: list });
  await page.flush();
  assert.deepEqual([rows().some((radio) => radio.checked), page.$(ABOUT).textContent, flowLink(page)], [false, off, ['Classic in app', DEFAULT]]);
  follow();
  page.$('nt-discard-ok').click();
  assert.equal(page.location.hash, DEFAULT);

  // Without a workspace there is nothing to open.
  const empty = await openPage([], [], []);
  empty.$('open-new-ticket').click();
  assert.equal(flowLink(empty), null);
});

test('setup client: the only workflow of a workspace stands as text and is sent as ever; after a refusal it is a choice that nobody took, and text again once it is taken', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-1' })], []);
  const answer = async (problem: string | null = null): Promise<void> => {
    page.requests.findLast(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }), ticket_workflows: [{ id: 'classic', description: 'Changes the code.', code: true, default: true, problem }],
    });
    await page.flush();
  };
  const shown = (): unknown[] => [page.$('ticket-workflows').textContent, page.$('ticket-workflows').querySelectorAll('input').map((radio) => radio.checked), page.$(ABOUT).textContent, page.$('ticket-create').disabled];
  page.$('open-new-ticket').click();
  await answer();
  assert.deepEqual(shown(), ['Classic', [], 'Changes the code.', false]);
  page.$('ticket-title').value = 'One';
  page.$('ticket-create').click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_workflow_changed', message: CHOICE_GONE } });
  await page.flush();
  await answer();
  assert.deepEqual([...shown(), page.$('ticket-title').value], ['Classic default', [false], '', true, 'One']);
  const radio = page.$('ticket-workflows').querySelector('input')!;
  radio.checked = true;
  radio.dispatch('change');
  // The focus was on the radio button that went.
  assert.deepEqual([...shown(), page.document.activeElement], ['Classic', [], 'Changes the code.', false, page.$('ticket-workflow')]);
  page.$('ticket-create').click();
  await page.flush();
  assert.deepEqual(sentTickets(page).map(({ workflow, title }) => [workflow, title]), [['classic', 'One'], ['classic', 'One']]);
});

// New ticket opened from a row of Workflows, whose two workspaces have a workflow read_guide each.
const CHOICES = [
  { id: 'classic', description: '', code: true, default: true, problem: null as string | null }, { id: 'read_guide', description: 'Read the guide.', code: false, default: false, problem: null as string | null },
];
type Choices = typeof CHOICES;
const without = (id: string): Choices => CHOICES.filter((choice) => choice.id !== id);
const broken = (id: string): Choices => CHOICES.map((choice) => (choice.id === id ? { ...choice, problem: 'This workflow could not be loaded.' } : choice));
const CHOICE_GONE = 'The selected workflow changed or is unavailable. Choose a workflow again.';

async function openRow(id = 'read_guide', opened?: Page) {
  const page = opened ?? await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-1' }), workspace('web', 0, null, null, { suggested_key: 'WEB-1' })], []);
  viaMenu(page, 'workflows');
  const row = { source: 'template', changed_at: null, exportable: false };
  page.requests.filter(({ path }) => path === 'api/workflow-list').at(-1)!.respond(200, { workspaces: ['app', 'web'].map((name) => ({ workspace: name, rows: CHOICES.map((choice) => ({ ...choice, ...row })) })) });
  await page.flush();
  const words = `New ticket with ${id === 'classic' ? 'Classic' : 'Read guide'} in web`;
  page.$('workflows-list').querySelectorAll('button').find((node) => node.getAttribute('aria-label') === words)!.click();
  await page.flush();
  const reads = (name: string): FetchRequest[] => page.requests.filter(({ path }) => path === `api/workflows?workspace=${name}`);
  return {
    page, reads,
    answer: async (name: string, choices: Choices = CHOICES, read: FetchRequest = reads(name).at(-1)!) => {
      read.respond(200, { ...flowOf(name, { executor: 'claude' }), ticket_workflows: choices });
      await page.flush();
    },
    change: (name: string) => {
      page.$('ticket-workspace').value = name;
      page.$('ticket-workspace').dispatch('change');
    },
    registered: async (...names: string[]) => {
      page.streams.at(-1)!.emit('workspaces', { workspaces: names.map((name) => workspace(name, 0, null, null, { suggested_key: `${name.toUpperCase()}-1` })) });
      await page.flush();
    },
    // The workspace, the selected workflow, whether the form can create, and what it says of its workflows.
    // The only workflow, once it is selected, stands as text: its name is "Classic".
    form: () => [
      page.$('ticket-workspace').value,
      page.$('ticket-workflows').textContent === 'Classic' ? 'classic' : page.$('ticket-workflows').querySelectorAll('input').find((radio) => radio.checked)?.value ?? null, !page.$('ticket-plan').disabled,
      ['ticket-workflow-status', 'ticket-workflow-error'].filter((name) => !page.$(name).hidden).map((name) => page.$(name).textContent).join(' '),
    ],
    // A send by key while the button is off, or by the button itself: whether a ticket went out.
    sends: async (): Promise<boolean> => {
      const before = posts(page).length;
      page.$('ticket-title').value = 'Read it';
      page.$('ticket-request').value = 'Read it all.';
      page.$('ticket-done').value = 'A list.';
      page.$('ticket-plan').dispatch('click');
      page.$('ticket-title').focus();
      page.key('Enter', { ctrlKey: true });
      await page.flush();
      return posts(page).length > before;
    },
    retry: async () => {
      page.$('ticket-workflow-retry').click();
      await page.flush();
    },
  };
}

test('setup client: New ticket from a row of Workflows waits for the read of its workspace, then selects that workflow, in both forms; a read that failed offers another one for the same choice; Cancel and Escape return to the list', async () => {
  for (const [id, title] of [['read_guide', 'Create and start'], ['classic', 'Create and plan']] as const) {
    const { page, reads, answer, form, sends, retry } = await openRow(id);
    assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, page.$('workflows').hidden, reads('web').length, reads('app').length], ['#new-ticket', false, true, 1, 0]);
    assert.deepEqual([form(), page.document.activeElement], [['web', null, false, 'Reading workflows…'], page.$('ticket-title')]);
    assert.equal(await sends(), false, 'nothing goes out while it reads');
    reads('web')[0]!.fail();
    await page.flush();
    assert.deepEqual([form(), page.$('ticket-workflow-retry').hidden, page.$('ticket-workflow-retry').textContent], [['web', null, false, 'Workflows could not be read.'], false, 'Try again']);
    assert.equal(await sends(), false, 'nothing goes out after a failed read');
    await retry();
    assert.deepEqual([form(), reads('web').length], [['web', null, false, 'Reading workflows…'], 2]);
    await answer('web');
    assert.deepEqual([form(), page.$('ticket-plan').textContent, page.$('ticket-done-field').hidden, page.$('ticket-title').value], [['web', id, true, ''], title, id === 'classic', 'Read it']);
    assert.equal(await sends(), true);
    const { workspace: sentTo, workflow } = JSON.parse(posts(page)[0]!.body!) as { workspace: string; workflow: string };
    assert.deepEqual([sentTo, workflow], ['web', id]);
  }
  for (const leave of [(page: Page) => page.$('nt-cancel').click(), (page: Page) => { page.document.activeElement = null; page.key('Escape'); }]) {
    const { page } = await openRow();
    leave(page);
    await page.flush();
    assert.deepEqual([page.location.hash, page.$('workflows').hidden, page.$('new-ticket').hidden, page.requests.filter(({ path }) => path === 'api/workflow-list').length], ['#workflows', false, true, 2]);
  }
});

test('setup client: the workflow of a row that is gone or cannot be used leaves every choice open, also when none can be used, until the person chooses', async () => {
  for (const choices of [without('read_guide'), broken('read_guide')]) {
    const { page, answer, form, sends } = await openRow();
    await answer('web', choices);
    assert.deepEqual(form(), ['web', null, false, CHOICE_GONE]);
    assert.equal(await sends(), false);
    const classic = page.$('ticket-workflows').querySelector('input[value="classic"]')!;
    classic.checked = true;
    classic.dispatch('change');
    assert.deepEqual(form(), ['web', 'classic', true, '']);
    assert.equal(await sends(), true);
  }
  const { page, answer, form, sends, retry } = await openRow();
  await answer('web', broken('read_guide').map((choice) => ({ ...choice, problem: 'This workflow could not be loaded.' })));
  assert.deepEqual([form(), page.$('ticket-workflow-retry').hidden, await sends()], [['web', null, false, CHOICE_GONE], false, false]);
  await retry();
  await answer('web');
  assert.deepEqual(form(), ['web', null, false, CHOICE_GONE]);
});

test('setup client: another workspace chosen by hand drops the workflow of the row: its late reply changes nothing, the new one\'s usual workflow is selected, and the form waits for that read, also after it failed', async () => {
  const { page, reads, answer, change, form, sends, retry } = await openRow();
  page.$('ticket-title').value = 'A draft';
  change('app');
  assert.deepEqual([form(), reads('app').length], [['app', null, false, 'Reading workflows…'], 1]);
  await answer('web', CHOICES, reads('web')[0]!);
  assert.deepEqual([form(), await sends()], [['app', null, false, 'Reading workflows…'], false]);
  reads('app')[0]!.fail();
  await page.flush();
  assert.deepEqual([form(), await sends()], [['app', null, false, 'Workflows could not be read.'], false]);
  await retry();
  await answer('app');
  assert.deepEqual([form(), page.$('ticket-plan').textContent], [['app', 'classic', true, ''], 'Create and plan']);
  // Back in the row's workspace by hand it is the usual one there too.
  change('web');
  await answer('web');
  assert.deepEqual(form(), ['web', 'classic', true, '']);
});

test('setup client: another workspace chosen by hand where settings leave no workflow usable: the form of a row creates nothing, by the button or by key, and offers another read; a form opened without a row still creates', async () => {
  const none = CHOICES.map((choice) => ({ ...choice, default: false, problem: 'The settings of this workspace could not be loaded.' }));
  const { page, reads, answer, change, form, sends, retry } = await openRow();
  await answer('web');
  change('app');
  await answer('app', none);
  assert.deepEqual([form(), page.$('ticket-workflow-retry').hidden, page.$('ticket-create').disabled], [['app', null, false, ''], false, true]);
  assert.deepEqual(page.$('ticket-workflows').querySelectorAll('input').map((radio) => radio.disabled), [true, true]);
  assert.equal(await sends(), false);
  await retry();
  assert.deepEqual([form(), reads('app').length], [['app', null, false, 'Reading workflows…'], 2]);
  await answer('app');
  assert.deepEqual([form(), await sends()], [['app', 'classic', true, ''], true]);

  const plain = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'APP-1' })], []);
  plain.$('open-new-ticket').click();
  plain.requests.filter(({ path }) => path === 'api/workflows?workspace=app').at(-1)!.respond(200, { ...flowOf('app', { executor: 'claude' }), ticket_workflows: none });
  await plain.flush();
  assert.deepEqual([plain.$('ticket-plan').disabled, plain.$('ticket-workflow-retry').hidden], [false, true]);
});

test('setup client: New ticket from a row before the page knows the registered workspaces says at once that it reads, and reads that workspace once with the first registry, by an event or by the minute read', async () => {
  const early = async () => {
    const ticks: Array<() => void> = [];
    const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined), undefined, { setInterval: (run: () => void) => ticks.push(run) });
    page.location.hash = '#board';
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    page.streams.at(-1)!.emit('open');
    const row = await openRow('read_guide', page);
    const minute = async (...names: string[]): Promise<void> => {
      ticks[0]!();
      page.requests.filter(({ path }) => path === 'api/workspaces').at(-1)!.respond(200, { workspaces: names.map((name) => workspace(name, 0, null, null, { suggested_key: `${name.toUpperCase()}-1` })) });
      await page.flush();
    };
    return { ...row, arrivals: { event: row.registered, minute } };
  };
  for (const by of ['event', 'minute'] as const) {
    const { page, reads, answer, form, sends, arrivals } = await early();
    assert.deepEqual([form(), reads('web').length, page.document.activeElement], [['', null, false, 'Reading workflows…'], 0, page.$('ticket-title')], by);
    assert.equal(page.$('nt-next-for').textContent, '', 'it does not ask for a workspace that it only does not know yet');
    assert.equal(await sends(), false, by);
    await arrivals[by]('app', 'web');
    assert.deepEqual([form(), reads('web').length, reads('app').length], [['web', null, false, 'Reading workflows…'], 1, 0], by);
    assert.equal(await sends(), false, by);
    await arrivals.minute('app', 'web');
    await arrivals.event('app', 'web');
    assert.equal(reads('web').length, 1, by);
    await answer('web');
    assert.deepEqual([form(), page.$('ticket-title').value], [['web', 'read_guide', true, ''], 'Read it'], by);
    assert.equal(await sends(), true, by);

    // The first registry does not have the row's workspace, or has none yet.
    const other = await early();
    await other.arrivals[by]('app');
    assert.deepEqual([other.form(), other.reads('app').length, other.reads('web').length], [['app', null, false, `Reading workflows… ${CHOICE_GONE}`], 1, 0], by);
    await other.answer('app');
    assert.deepEqual([other.form(), await other.sends()], [['app', null, false, CHOICE_GONE], false], by);
    const empty = await early();
    await empty.arrivals[by]();
    assert.deepEqual([empty.form(), empty.page.$('nt-next-for').textContent], [['', null, false, CHOICE_GONE], 'Register a workspace first, under Settings.'], by);
    await empty.arrivals[by]('web');
    assert.deepEqual([empty.form(), empty.reads('web').length], [['web', null, false, `Reading workflows… ${CHOICE_GONE}`], 1], by);
  }
  // The next form, opened without a row, has nothing of it.
  const { page, form, arrivals } = await early();
  page.$('nt-cancel').click();
  page.$('open-new-ticket').click();
  await arrivals.event();
  assert.deepEqual(form(), ['', null, false, '']);
});

test('setup client: the workspace that was chosen by hand after a row is removed while it is read: the form reads the one that shows instead, or the same one when it comes back, and does not wait for the dropped reply', async () => {
  for (const by of ['event', 'minute'] as const) {
    const ticks: Array<() => void> = [];
    const rows = ['app', 'web'].map((name) => workspace(name, 0, null, null, { suggested_key: `${name.toUpperCase()}-1` }));
    const start = async () => {
      const row = await openRow('read_guide', await openPage([], rows, [], undefined, { setInterval: (run: () => void) => ticks.push(run) }));
      const { page } = row;
      page.$('ticket-title').value = 'A draft';
      row.change('app');
      const names = async (...left: string[]): Promise<void> => {
        if (by === 'event') {
          await row.registered(...left);
          return;
        }
        ticks.at(-1)!();
        page.requests.filter(({ path }) => path === 'api/workspaces').at(-1)!.respond(200, { workspaces: rows.filter(({ name }) => left.includes(name)) });
        await page.flush();
      };
      return { ...row, names };
    };
    const other = await start();
    await other.names('web');
    assert.deepEqual([other.form(), other.reads('web').length], [['web', null, false, 'Reading workflows…'], 2], by);
    await other.answer('app', CHOICES, other.reads('app')[0]!);
    assert.deepEqual(other.form(), ['web', null, false, 'Reading workflows…'], by);
    await other.answer('web');
    assert.deepEqual([other.form(), other.page.$('ticket-title').value], [['web', 'classic', true, ''], 'A draft'], by);

    const back = await start();
    await back.names();
    assert.deepEqual([back.form(), await back.sends()], [['', null, false, ''], false], by);
    await back.answer('app', CHOICES, back.reads('app')[0]!);
    await back.names('app');
    assert.deepEqual([back.form(), back.reads('app').length], [['app', null, false, 'Reading workflows…'], 2], by);
    await back.answer('app');
    assert.deepEqual([back.form(), back.page.$('ticket-title').value], [['app', 'classic', true, ''], 'Read it'], by);
  }
});

test('setup client: the workspace of a row that is removed: its reply no longer counts, nothing is selected in the workspace that shows instead, which has a workflow of that ID, until the person chooses; so too once it was confirmed, and with no workspace left', async () => {
  const pick = (page: Page): void => {
    const radio = page.$('ticket-workflows').querySelector('input[value="read_guide"]')!;
    radio.checked = true;
    radio.dispatch('change');
  };
  for (const confirmed of [false, true]) {
    const { page, reads, answer, registered, form, sends } = await openRow();
    page.$('ticket-title').value = 'A draft';
    if (confirmed) await answer('web');
    await registered('app');
    assert.deepEqual([form(), reads('app').length, page.$('ticket-title').value], [['app', null, false, `Reading workflows… ${CHOICE_GONE}`], 1, 'A draft']);
    if (!confirmed) await answer('web', CHOICES, reads('web')[0]!);
    assert.deepEqual([form(), await sends()], [['app', null, false, `Reading workflows… ${CHOICE_GONE}`], false]);
    await answer('app');
    assert.deepEqual([form(), await sends()], [['app', null, false, CHOICE_GONE], false]);
    pick(page);
    assert.deepEqual([form(), await sends()], [['app', 'read_guide', true, ''], true]);
  }
  // Removed outside the dashboard: the page's minute read of the workspaces says so, without an event.
  for (const confirmed of [false, true]) {
    const ticks: Array<() => void> = [];
    const rows = [workspace('app', 0, null, null, { suggested_key: 'APP-1' }), workspace('web', 0, null, null, { suggested_key: 'WEB-1' })];
    const { page, reads, answer, form, sends } = await openRow('read_guide', await openPage([], rows, [], undefined, { setInterval: (run: () => void) => ticks.push(run) }));
    if (confirmed) await answer('web');
    ticks[0]!();
    page.requests.filter(({ path }) => path === 'api/workspaces').at(-1)!.respond(200, { workspaces: [rows[0]] });
    await page.flush();
    assert.deepEqual([form(), reads('app').length], [['app', null, false, `Reading workflows… ${CHOICE_GONE}`], 1]);
    if (!confirmed) await answer('web', CHOICES, reads('web')[0]!);
    await answer('app');
    assert.deepEqual([form(), await sends()], [['app', null, false, CHOICE_GONE], false]);
  }
  // Without a workspace there is nothing to read. The next one that is registered is no choice of the person's.
  const { reads, answer, registered, form } = await openRow();
  await registered();
  assert.deepEqual(form(), ['', null, false, CHOICE_GONE]);
  await registered('web');
  assert.deepEqual([form(), reads('web').length], [['web', null, false, `Reading workflows… ${CHOICE_GONE}`], 2]);
  await answer('web');
  assert.deepEqual(form(), ['web', null, false, CHOICE_GONE]);
});

test('setup client: a workflow of a row that Create refuses has to be chosen again; the form opened next without a row falls back to the usual one as ever, also after a failed read', async () => {
  const { page, reads, answer, form, sends } = await openRow();
  await answer('web');
  assert.equal(await sends(), true);
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_workflow_changed', message: 'The selected workflow needs a different form. Choose a workflow again.' } });
  await page.flush();
  assert.equal(form()[3], 'Reading workflows… The selected workflow needs a different form. Choose a workflow again.');
  await answer('web');
  assert.deepEqual([form(), page.$('ticket-title').value], [['web', null, false, 'The selected workflow needs a different form. Choose a workflow again.'], 'Read it']);
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  await page.flush();
  page.$('open-new-ticket').click();
  await page.flush();
  assert.deepEqual(form(), ['web', null, true, 'Reading workflows…'], 'no row asks for a workflow');
  reads('web').at(-1)!.fail();
  await page.flush();
  assert.deepEqual(form(), ['web', null, true, 'Workflows could not be read.']);
});

test('setup client: the form of a row that the browser\'s history opens again is one without a workflow', async () => {
  const { page: opened, browser } = await withHistory('#board', { workspaces: [workspace('app'), workspace('web')] });
  const { page, answer, form } = await openRow('read_guide', opened);
  await answer('web');
  assert.deepEqual([form(), browser.hashes()], [['web', 'read_guide', true, ''], ['#board', '#workflows', '#new-ticket']]);
  browser.go(-1);
  await page.flush();
  browser.go(1);
  await page.flush();
  await answer('web');
  assert.deepEqual([page.location.hash, form()], ['#new-ticket', ['web', 'classic', true, '']]);
});

test('setup client: a Jira plan\'s page shows its source with Refresh instead of the conversation; Refresh posts the sha256 shown; unchanged says so; changed reloads; with unsaved edits it keeps them and their version, previews the refreshed file and blocks Save until Reload', async () => {
  const row = ticket('app/ABC-9', { draft: false });
  const source = 'https://example.atlassian.net/browse/ABC-9';
  const text = (body: string): string => `---\nticket: ABC-9\ntitle: "Export"\nbase: main\njira_source: ${source}\n---\n\n<!-- sf:jira-snapshot -->\n${body}\n<!-- /sf:jira-snapshot -->\n`;
  const payload = (body: string, sha: string) => ({ ...pagePayload(row), task: { text: text(body), sha256: sha, jira_source: source } });
  const page = await openPage([], [workspace('app')], [row]);
  waitingCard(page, 'app/ABC-9')!.click();
  await page.flush();
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.path === 'api/tickets/app/ABC-9/page');
  reads().at(-1)!.respond(200, payload('One.', 'a'.repeat(64)));
  await page.flush();
  const cards = (): FakeElement[] => page.$('ticket').querySelectorAll('.card2');
  const sourceCard = (): FakeElement => cards().find((card) => card.querySelector('h3')?.textContent === 'Jira source')!;
  const tk = (name: string): FakeElement => page.$('ticket').querySelectorAll('button').find((node) => node.dataset.tk === name)!;
  assert.equal(cards().some((card) => card.querySelector('h3')?.textContent === 'Planning'), false);
  assert.equal(link(sourceCard())!.href, source);
  // Unchanged.
  tk('refresh').click();
  await page.flush();
  assert.equal(tk('refresh').textContent, 'Refreshing…');
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/tickets/app/ABC-9/import', { refresh: true, sha256: 'a'.repeat(64) }]);
  posts(page)[0]!.respond(200, { ok: true, result: { changed: false, sha256: 'a'.repeat(64), jira_points: null } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The Jira issue has not changed: the plan stays as it is.');
  // Changed, no edits: the page is read again and follows the new revision.
  tk('refresh').click();
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { changed: true, sha256: 'b'.repeat(64), jira_points: null } });
  await page.flush();
  reads().at(-1)!.respond(200, payload('Two.', 'b'.repeat(64)));
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Refreshed from Jira: a new revision, to be checked and approved again.');
  assert.match(page.$('ticket').textContent, /Two\./);
  // Changed under unsaved edits: the edits and their version stay, Preview shows the refreshed file, Save is off until Reload.
  page.$('ticket').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.$('tkText').value = `${text('Two.')}Mine.\n`;
  page.$('tkText').dispatch('input');
  tk('refresh').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[2]!.body!), { refresh: true, sha256: 'b'.repeat(64) });
  posts(page)[2]!.respond(200, { ok: true, result: { changed: true, sha256: 'c'.repeat(64), jira_points: null } });
  await page.flush();
  reads().at(-1)!.respond(200, payload('Three.', 'c'.repeat(64)));
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Refreshed from Jira, and your unsaved edits are kept but start from the old version: copy them, then Reload.');
  assert.match(page.$('ticket').textContent, /Three\./);
  assert.match(page.$('ticket').textContent, /Preview shows the refreshed plan, and Save is off until you Reload\. Copy your edits from Edit first: Reload replaces them\./);
  assert.equal(tk('save').disabled, true);
  page.$('ticket').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  assert.equal(page.$('tkText').value, `${text('Two.')}Mine.\n`);
  // Reload: the refreshed file in the editor, Save back to its rule.
  tk('reload').click();
  await page.flush();
  reads().at(-1)!.respond(200, payload('Three.', 'c'.repeat(64)));
  await page.flush();
  assert.equal(page.$('tkText').value, text('Three.'));
  assert.doesNotMatch(page.$('ticket').textContent, /Copy your edits from Edit first/);
  // Changed while clean, then edited while the page is read again: the edits typed meanwhile stay, Preview shows the refreshed file, Save is off until Reload.
  tk('refresh').click();
  await page.flush();
  posts(page)[3]!.respond(200, { ok: true, result: { changed: true, sha256: 'd'.repeat(64), jira_points: null } });
  await page.flush();
  page.$('ticket').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.$('tkText').value = `${text('Three.')}Typed meanwhile.\n`;
  page.$('tkText').dispatch('input');
  reads().at(-1)!.respond(200, payload('Four.', 'd'.repeat(64)));
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Refreshed from Jira, and your unsaved edits are kept but start from the old version: copy them, then Reload.');
  assert.match(page.$('ticket').textContent, /Four\./);
  assert.equal(tk('save').disabled, true);
  page.$('ticket').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  assert.equal(page.$('tkText').value, `${text('Three.')}Typed meanwhile.\n`);
  tk('reload').click();
  await page.flush();
  reads().at(-1)!.respond(200, payload('Four.', 'd'.repeat(64)));
  await page.flush();
  assert.equal(page.$('tkText').value, text('Four.'));
  // A refusal says its code.
  tk('refresh').click();
  await page.flush();
  posts(page)[4]!.respond(409, { ok: false, error: { code: 'jira_plan_conflict', message: 'Restore the last imported Jira fields and try again.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'jira_plan_conflict: Restore the last imported Jira fields and try again.');
});

test('New ticket shows complete-plan fields in a Jira workspace and opens the saved ticket if the queue refuses it', async () => {
  const page = await openPage([], [sourced('jira', 'jira')], []);
  page.$('open-new-ticket').click();
  page.requests.find(({ path }) => path === 'api/workflows?workspace=jira')!.respond(200, {
    ...flowOf('jira', { executor: 'claude' }),
    ticket_workflows: [
      { id: 'classic', description: 'Claude writes code', code: true, default: true, problem: null },
      { id: 'notes', description: 'Read it, Approve', code: false, default: false, problem: null },
      { id: 'broken', description: '', code: false, default: false, problem: 'This workflow could not be loaded.' },
    ],
  });
  await page.flush();
  const [classic, notes, broken] = page.$('ticket-workflows').querySelectorAll('input');
  assert.equal(classic!.checked, true);
  assert.equal(broken!.disabled, true);
  notes!.checked = true;
  notes!.dispatch('change');
  assert.deepEqual(['ticket-key-field', 'ticket-issue-field', 'ticket-title-field', 'ticket-request-field', 'ticket-done-field', 'ticket-planner', 'ticket-image-hint'].map((id) => page.$(id).hidden), [false, true, false, false, false, true, true]);
  assert.equal(page.$('ticket-plan').textContent, 'Create and start');
  assert.deepEqual([rowsOf(page.$('ticket-request')), page.$('ticket-actions-hint').textContent, flowLink(page)], [3, 'Saves the plan and adds the ticket to the queue.', ['Notes', '#workflows?ws=jira&id=notes']]);
  assert.deepEqual(rail(page).map((step) => step.split(':')[0]), ['Claude checks the plan', 'It waits in the queue', 'The workflow runs']);
  page.$('ticket-key').value = 'T-42';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'Read the guide';
  page.$('ticket-plan').click();
  assert.equal(posts(page).length, 0);
  assert.equal(page.$('ticket-request-error').textContent, 'Say what you want.');
  assert.equal(page.$('ticket-done-error').textContent, 'Say how you will see that it is done.');
  // Another choice takes the errors of this form away.
  notes!.dispatch('change');
  assert.deepEqual(['ticket-request-error', 'ticket-done-error'].map((id) => page.$(id).textContent), ['', '']);
  page.$('ticket-request').value = 'Read the guide.';
  page.$('ticket-done').value = 'A summary.';
  page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
  await page.flush();
  page.$('ticket-plan').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { workspace: 'jira', ticket: 'T-42', title: 'Read the guide', request: 'Read the guide.', outcome: 'A summary.', workflow: 'notes', draft: true });
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'jira', ticket: 'T-42', plan: { text: '---\nticket: T-42\n---\n\n## Status: draft\n\n## Goal\n\nRead the guide.\n\n## Outcome\n\nA summary.\n', sha256: 'b'.repeat(64) } } });
  await page.flush();
  assert.equal(posts(page)[1]!.path, 'api/tickets/jira/T-42/attachments?name=1.png');
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  assert.equal(posts(page)[2]!.path, 'api/tickets/jira/T-42/task');
  assert.match(JSON.parse(posts(page)[2]!.body!).content, /^---\nticket: T-42\n---\n\n## Goal\n\n!\[Screenshot 1.png\]\(T-42\/1.png\)/);
  posts(page)[2]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(posts(page)[3]!.path, 'api/queue/add');
  assert.deepEqual(JSON.parse(posts(page)[3]!.body!), { workspace: 'jira', ticket: 'T-42', first: true });
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'queue_refused', message: 'The queue refused this ticket.' } });
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('jira/T-42', { draft: false })], archived: [] });
  await page.flush();
  assert.equal(page.location.hash, '#jira/T-42/ticket');
  assert.equal(posts(page).filter(({ path }) => path === 'api/tickets').length, 1);
  assert.match(page.$('toast-text').textContent, /The queue refused this ticket/);
});

test('New ticket: a workspace row that still says its workflow does not load shows that only in the form with a planner', async () => {
  const page = await openPage([], [sourced('app', 'planner', 'workflows/app.yaml: broken.')], []);
  const says = (): [boolean, string] => [page.$('ticket-source').hidden, page.$('ticket-source').textContent];
  const planner: [boolean, string] = [false, 'This workspace\'s workflow does not load, so New ticket plans with a planner session: workflows/app.yaml: broken.'];
  page.$('open-new-ticket').click();
  assert.deepEqual(says(), planner);
  // The settings were repaired: the list loads before the row of the workspace says so.
  page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
    ...flowOf('app', { executor: 'claude' }),
    ticket_workflows: [{ id: 'read_guide', description: 'Read the guide.', code: false, default: true, problem: null }, { id: 'classic', description: '', code: true, default: false, problem: null }],
  });
  await page.flush();
  assert.equal(page.$('ticket-plan').textContent, 'Create and start');
  assert.deepEqual(says(), [true, '']);
  const classic = page.$('ticket-workflows').querySelectorAll('input')[1]!;
  classic.checked = true;
  classic.dispatch('change');
  assert.deepEqual(says(), planner);
});

for (const mode of ['checks on', 'checks off', 'upload refused'] as const) {
  test(`Create and start asks only for a place in the queue: ${mode}`, async () => {
    const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9', jira_available: true })], []);
    page.$('open-new-ticket').click();
    page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude', enabled: mode === 'checks on' ? 'on' : 'off' }),
      ticket_workflows: [{ id: 'read_guide', description: 'Read the guide.', code: false, default: true, problem: null }],
    });
    await page.flush();
    assert.equal(page.$('ticket-issue-field').hidden, true);
    assert.equal(page.$('ticket-key-field').hidden, false);
    assert.equal(page.$('ticket-key').value, 'T-9');
    assert.equal(page.$('ticket-create').hidden, true);
    page.$('ticket-title').value = 'Read the guide';
    page.$('ticket-request').value = 'Read the guide.';
    page.$('ticket-done').value = 'A summary.';
    if (mode === 'upload refused') {
      page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'shot.png')) });
      await page.flush();
    }
    page.$('ticket-plan').click();
    await page.flush();
    assert.deepEqual(JSON.parse(posts(page)[0]!.body!), { workspace: 'app', ticket: 'T-9', title: 'Read the guide', request: 'Read the guide.', outcome: 'A summary.', workflow: 'read_guide', ...(mode === 'upload refused' ? { draft: true } : {}) });
    posts(page)[0]!.respond(200, created('app', 'T-9'));
    await page.flush();
    const row = ticket('app/T-9', { draft: false });
    if (mode === 'upload refused') {
      assert.equal(posts(page)[1]!.path, 'api/tickets/app/T-9/attachments?name=1.png');
      posts(page)[1]!.respond(400, { ok: false, error: { code: 'invalid_attachment', message: 'Bad image.' } });
    } else {
      assert.deepEqual([posts(page)[1]!.path, JSON.parse(posts(page)[1]!.body!)], ['api/queue/add', { workspace: 'app', ticket: 'T-9', first: true }]);
      posts(page)[1]!.respond(200, { ok: true, result: { position: 1 } });
    }
    await page.flush();
    page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [] });
    await page.flush();
    assert.equal(posts(page).length, 2);
    if (mode === 'upload refused') {
      assert.equal(page.location.hash, '#app/T-9/ticket');
      assert.match(page.$('toast-text').textContent, /Bad image/);
    } else {
      assert.equal(page.location.hash, '#board');
      assert.equal(waitingCard(page, 'app/T-9')?.classList.contains('hl'), true);
    }
  });
}

for (const chosen of ['careful', 'read_guide'] as const) {
  test(`New ticket: beside the usual workflow, ${chosen === 'careful' ? 'Create only of another one with code saves the draft for a planner with its ID, and starts nothing' : 'Create and start of a complete one sends the goal and the outcome, then asks for a place in the queue'}`, async () => {
    const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' })], []);
    page.$('open-new-ticket').click();
    page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }),
      ticket_workflows: [
        { id: 'classic', description: 'Changes the code.', code: true, default: true, problem: null }, { id: 'careful', description: 'Changes the code.', code: true, default: false, problem: null },
        { id: 'read_guide', description: 'Read the guide.', code: false, default: false, problem: null },
      ],
    });
    await page.flush();
    const code = chosen === 'careful';
    const row = page.$('ticket-workflows').querySelectorAll('input')[code ? 1 : 2]!;
    row.checked = true;
    row.dispatch('change');
    assert.deepEqual(['ticket-done-field', 'ticket-planner', 'ticket-create'].map((id) => page.$(id).hidden), [code, !code, !code]);
    page.$('ticket-title').value = 'Fix the guide';
    page.$('ticket-request').value = 'Fix the guide.';
    if (!code) {
      page.$('ticket-done').value = 'A summary.';
    }
    page.$(code ? 'ticket-create' : 'ticket-plan').click();
    await page.flush();
    const sent = { workspace: 'app', ticket: 'T-9', title: 'Fix the guide', request: 'Fix the guide.', workflow: chosen };
    assert.equal(posts(page)[0]!.path, 'api/tickets');
    assert.deepEqual(JSON.parse(posts(page)[0]!.body!), code ? { ...sent, owner: 'chatgpt', planning_source: 'planner' } : { ...sent, outcome: 'A summary.' });
    posts(page)[0]!.respond(200, created('app', 'T-9'));
    await page.flush();
    assert.deepEqual(posts(page).slice(1).map(({ path, body }) => [path, JSON.parse(body!)]), code ? [] : [['api/queue/add', { workspace: 'app', ticket: 'T-9', first: true }]]);
  });
}

test('New ticket: a refused workflow has to be chosen again, also while its list cannot be read or offers nothing', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' })], []);
  const reads = (): FetchRequest => page.requests.findLast(({ path }) => path === 'api/workflows?workspace=app')!;
  const list = (problem: string | null) => ({
    ...flowOf('app', { executor: 'claude' }),
    ticket_workflows: [{ id: 'classic', description: '', code: true, default: true, problem }, { id: 'read_guide', description: 'Read the guide.', code: false, default: false, problem }],
  });
  const refusal = 'The selected workflow changed or is unavailable. Choose a workflow again.';
  const shown = () => [page.$('ticket-create').disabled, page.$('ticket-workflow-retry').hidden, page.$('ticket-workflow-error').textContent];
  const rows = () => page.$('ticket-workflows').querySelectorAll('input');
  page.$('open-new-ticket').click();
  reads().respond(200, list(null));
  await page.flush();
  page.$('ticket-title').value = 'Fix the guide';
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[0]!.body!).workflow, 'classic');
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_workflow_changed', message: refusal } });
  await page.flush();
  assert.deepEqual(shown(), [true, true, refusal]);
  reads().respond(500, {});
  await page.flush();
  assert.deepEqual(shown(), [true, false, refusal]);
  page.$('ticket-workflow-retry').click();
  reads().respond(200, list('This workflow could not be loaded.'));
  await page.flush();
  assert.deepEqual(shown(), [true, false, refusal]);
  page.$('ticket-workflow-retry').click();
  reads().respond(200, list(null));
  await page.flush();
  assert.deepEqual([...shown(), ...rows().map((row) => row.checked)], [true, true, refusal, false, false]);
  page.$('ticket-create').click();
  assert.equal(posts(page).length, 1);
  rows()[0]!.checked = true;
  rows()[0]!.dispatch('change');
  assert.deepEqual([...shown(), page.$('ticket-title').value], [false, true, '', 'Fix the guide']);
  page.$('ticket-create').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[1]!.body!).workflow, 'classic');
});

test('New ticket: a refusal that comes after another workspace was chosen leaves the usual workflow of that one chosen', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' }), workspace('web', 0, null, null, { suggested_key: 'W-3' })], []);
  const answer = (name: string) => page.requests.findLast(({ path }) => path === `api/workflows?workspace=${name}`)!.respond(200, {
    ...flowOf(name, { executor: 'claude' }), ticket_workflows: [{ id: 'classic', description: '', code: true, default: true, problem: null }],
  });
  page.$('open-new-ticket').click();
  answer('app');
  await page.flush();
  page.$('ticket-title').value = 'Fix the guide';
  page.$('ticket-create').click();
  await page.flush();
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  answer('web');
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'ticket_workflow_changed', message: 'Choose a workflow again.' } });
  await page.flush();
  assert.deepEqual([page.$('ticket-status').textContent, page.$('ticket-workflow-error').textContent, page.$('ticket-create').disabled], ['Not created: Choose a workflow again.', '', false]);
  assert.deepEqual([page.$('ticket-workflows').textContent, page.$('ticket-workflows').querySelector('input')], ['Classic', null]);
});

const DRAFT_SAYS = 'Add what is missing on its page, then delete the line “## Status: draft” there.';
const taskText = (...lines: string[]): string => ['---', 'ticket: T-9', '---', '', '# T-9: Read the guide', '', ...lines, 'Read the guide.', ''].join('\n');

// Create and start of a workflow without an Implementer, with these screenshots, up to the first upload.
async function startWith(...names: string[]): ReturnType<typeof openPage> {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' })], []);
  page.$('open-new-ticket').click();
  page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
    ...flowOf('app', { executor: 'claude' }), ticket_workflows: [{ id: 'read_guide', description: 'Read the guide.', code: false, default: true, problem: null }],
  });
  await page.flush();
  page.$('ticket-title').value = 'Read the guide';
  page.$('ticket-request').value = 'Read the guide.';
  page.$('ticket-done').value = 'A summary.';
  page.$('ticket-form').dispatch('paste', { clipboardData: files(...names.map((name) => new File([PNG], `${name}.png`))) });
  await page.flush();
  page.$('ticket-plan').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[0]!.body!).draft, true);
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-9', plan: { text: taskText('## Status: draft', '', '## Goal', ''), sha256: 'b'.repeat(64) } } });
  await page.flush();
  return page;
}

for (const [save, said] of [[200, 'attach screenshots. 2.png (invalid_attachment: Bad image.)'], [409, 'save screenshot links. The Task changed.']] as const) {
  test(`Create and start: a refused upload stops neither the other uploads nor the save of their links (${save}), and the ticket stays a draft`, async () => {
    const page = await startWith('a', 'b', 'c');
    for (const n of [1, 2, 3]) {
      assert.equal(posts(page)[n]!.path, `api/tickets/app/T-9/attachments?name=${n}.png`);
      posts(page)[n]!.respond(n === 2 ? 400 : 200, n === 2 ? { ok: false, error: { code: 'invalid_attachment', message: 'Bad image.' } } : { ok: true, result: { name: `${n}.png` } });
      await page.flush();
    }
    assert.equal(posts(page)[4]!.path, 'api/tickets/app/T-9/task');
    assert.equal(JSON.parse(posts(page)[4]!.body!).content, taskText('## Status: draft', '', '## Goal', '', '![Screenshot 1.png](T-9/1.png)', '![Screenshot 3.png](T-9/3.png)', ''));
    posts(page)[4]!.respond(save, save === 200 ? { ok: true, result: {} } : { ok: false, error: { code: 'task_changed', message: 'The Task changed.' } });
    await page.flush();
    assert.deepEqual([posts(page).length, page.$('toast-text').textContent], [5, `Saved T-9 as a draft. Could not ${said} ${DRAFT_SAYS}`]);
    // The page of the plan comes with the list. It says what is missing and does not offer to end the draft.
    const row = ticket('app/T-9');
    const saved = JSON.parse(posts(page)[save === 200 ? 4 : 0]!.body!) as { content?: string };
    const text = saved.content ?? taskText('## Status: draft', '', '## Goal', '');
    page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [], queue: null });
    await page.flush();
    assert.equal(page.location.hash, '#app/T-9/ticket');
    page.requests.find(({ path }) => path === 'api/tickets/app/T-9/page')!.respond(200, { ...pagePayload(row), task: { ...pagePayload(row).task, text } });
    await page.flush();
    assert.equal(nextStep(page).textContent, 'The plan has text and is still a draft.Add any missing screenshots. In Edit, link the screenshots, remove the draft mark and save.Edit');
    named(nextStep(page), 'Edit').click();
    assert.equal(page.$('tkText').value, text);
  });
}

for (const during of ['nothing', 'a newer text', 'a newer screenshot', 'another page', 'a discard', 'a question about leaving'] as const) {
  test(`Create and start: the save that names every screenshot makes the Task complete, and its place in the queue follows; meanwhile: ${during}`, async () => {
    const page = await startWith('shot');
    if (during === 'a newer text') {
      page.$('ticket-title').value = 'The next one';
    }
    if (during === 'a newer screenshot') {
      page.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'next.png')) });
      await page.flush();
    }
    if (during === 'a question about leaving') {
      page.$('nt-cancel').click();
    }
    posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png' } });
    await page.flush();
    assert.deepEqual([posts(page)[2]!.path, JSON.parse(posts(page)[2]!.body!)], ['api/tickets/app/T-9/task', { content: taskText('## Goal', '', '![Screenshot 1.png](T-9/1.png)', ''), sha256: 'b'.repeat(64) }]);
    if (during === 'a discard') {
      page.$('ticket-title').value = 'The next one';
    }
    if (during === 'a discard' || during === 'another page') {
      page.$('nt-cancel').click();
    }
    if (during === 'a discard') {
      page.$('nt-discard-ok').click();
    }
    const place = page.location.hash;
    posts(page)[2]!.respond(200, { ok: true, result: {} });
    await page.flush();
    assert.deepEqual([posts(page)[3]!.path, JSON.parse(posts(page)[3]!.body!)], ['api/queue/add', { workspace: 'app', ticket: 'T-9', first: true }]);
    posts(page)[3]!.respond(200, { ok: true, result: { position: 1 } });
    await page.flush();
    // Only the form that was sent, still open and empty, gives way to the Board.
    assert.deepEqual([posts(page).length, page.location.hash], [4, during === 'nothing' ? '#board' : place]);
    assert.deepEqual([page.$('ticket-title').value, thumbs(page).length], [during === 'a newer text' ? 'The next one' : '', during === 'a newer screenshot' ? 1 : 0]);
    // A question that stands waits for its answer, also over a form that the creation has emptied.
    assert.equal(page.$('nt-discard').hidden, during !== 'a question about leaving');
    if (during === 'a question about leaving') {
      assert.equal(place, '#new-ticket');
      page.$('nt-discard-ok').click();
      assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden], [true, true]);
    }
  });
}

// The save and the place in the queue, up to the request that ends as end does.
async function endsWith(at: 'save' | 'queue', end: (request: FetchRequest, page: Awaited<ReturnType<typeof openPage>>) => void, before?: (page: Awaited<ReturnType<typeof openPage>>) => void): ReturnType<typeof openPage> {
  const page = await startWith('shot');
  before?.(page);
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  if (at === 'queue') {
    posts(page)[2]!.respond(200, { ok: true, result: {} });
    await page.flush();
  }
  end(posts(page).at(-1)!, page);
  await page.flush();
  assert.equal(posts(page).length, at === 'save' ? 3 : 4);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-9', { draft: false })], archived: [] });
  await page.flush();
  return page;
}

for (const at of ['save', 'queue'] as const) {
  test(`Create and start: without an answer to the ${at === 'save' ? 'save of the links' : 'place in the queue'} the page says that it may have worked, and opens the ticket`, async () => {
    const page = await endsWith(at, (request) => request.fail());
    assert.match(page.$('toast-text').textContent, /^Saved T-9\. The request failed \(.+\); it may have taken effect\. Its page shows the current state\.$/);
    assert.equal(page.location.hash, '#app/T-9/ticket');
  });
}

for (const code of ['already_queued', 'job_exists']) {
  test(`Create and start: a ticket that the factory took by itself is a success (${code})`, async () => {
    const page = await endsWith('queue', (request) => request.respond(409, { ok: false, error: { code, message: 'It is there.' } }));
    assert.deepEqual([page.location.hash, page.$('toast-text').textContent.includes('Could not')], ['#board', false]);
  });
}

const queueFull = (request: FetchRequest): void => request.respond(409, { ok: false, error: { code: 'queue_refused', message: 'The queue is full.' } });

for (const newer of ['a text', 'a screenshot', 'another page', 'a question about leaving'] as const) {
  test(`Create and start: a failure leaves what came meanwhile on the screen and asks nothing itself: ${newer}`, async () => {
    let place = '#new-ticket';
    const page = await endsWith('queue', (request, at) => {
      if (newer === 'another page') {
        at.$('nt-cancel').click();
        place = at.location.hash;
        assert.notEqual(place, '#new-ticket');
      }
      queueFull(request);
    }, (at) => {
      if (newer === 'a text') {
        at.$('ticket-title').value = 'The next one';
      } else if (newer === 'a screenshot') {
        at.$('ticket-form').dispatch('paste', { clipboardData: files(new File([PNG], 'next.png')) });
      } else if (newer === 'a question about leaving') {
        at.$('nt-cancel').click();
      }
    });
    assert.equal(page.$('toast-text').textContent, 'Saved T-9. Could not add it to the queue. The queue is full.');
    assert.deepEqual([page.location.hash, page.$('nt-discard').hidden], [place, newer !== 'a question about leaving']);
    assert.deepEqual([page.$('ticket-title').value, thumbs(page).length], [newer === 'a text' ? 'The next one' : '', newer === 'a screenshot' ? 1 : 0]);
  });
}

test('Create and start: a draft begun after the failure stays when the board lists the ticket', async () => {
  const page = await startWith('shot');
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  posts(page)[2]!.respond(200, { ok: true, result: {} });
  await page.flush();
  queueFull(posts(page)[3]!);
  await page.flush();
  page.$('ticket-title').value = 'The next one';
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-9', { draft: false })], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden, page.$('ticket-title').value, page.$('ticket-status').textContent], ['#new-ticket', true, 'The next one', '']);
});

for (const when of ['before', 'after'] as const) {
  test(`New ticket: a creation without an answer keeps its key, so a second press makes no second ticket; the suggestion moves on ${when} the failure`, async () => {
    const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' })], []);
    page.$('open-new-ticket').click();
    page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }), ticket_workflows: [{ id: 'read_guide', description: 'Read the guide.', code: false, default: true, problem: null }],
    });
    await page.flush();
    page.$('ticket-title').value = 'Read the guide';
    page.$('ticket-request').value = 'Read the guide.';
    page.$('ticket-done').value = 'A summary.';
    page.$('ticket-plan').click();
    await page.flush();
    const moveOn = async (): Promise<void> => {
      page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app', 0, null, null, { suggested_key: 'T-10' })] });
      await page.flush();
    };
    if (when === 'before') {
      await moveOn();
    }
    posts(page)[0]!.fail();
    await page.flush();
    if (when === 'after') {
      await moveOn();
    }
    page.$('ticket-plan').click();
    await page.flush();
    assert.deepEqual(posts(page).map(({ body }) => JSON.parse(body!).ticket), ['T-9', 'T-9']);
    posts(page)[1]!.respond(409, { ok: false, error: { code: 'ticket_exists', message: 'T-9 exists: choose another key.' } });
    await page.flush();
    assert.equal(page.$('ticket-key-error').textContent, 'T-9 exists: choose another key.');
  });
}

test('New ticket: a text that the chosen form hides stays and counts for the question; a changed choice alone does not', async () => {
  const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9' })], []);
  const open = async (): Promise<FakeElement[]> => {
    page.$('open-new-ticket').click();
    page.requests.findLast(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }),
      ticket_workflows: [{ id: 'classic', description: '', code: true, default: true, problem: null }, { id: 'read_guide', description: 'Read the guide.', code: false, default: false, problem: null }],
    });
    await page.flush();
    return page.$('ticket-workflows').querySelectorAll('input');
  };
  const pick = (row: FakeElement): void => {
    row.checked = true;
    row.dispatch('change');
  };
  pick((await open())[1]!);
  page.$('nt-cancel').click();
  assert.deepEqual([page.$('nt-discard').hidden, page.$('new-ticket').hidden], [true, true]);
  const [classic, guide] = await open();
  pick(guide!);
  page.$('ticket-done').value = 'A summary.';
  pick(classic!);
  assert.equal(page.$('ticket-done-field').hidden, true);
  page.$('nt-cancel').click();
  assert.equal(page.$('nt-discard').hidden, false);
  page.$('nt-keep').click();
  assert.equal(page.$('ticket-done').value, 'A summary.');
});

test('Create and start: a draft discarded during the uploads leaves a ticket that waits as a draft, and says how it goes on', async () => {
  const page = await startWith('shot');
  page.$('ticket-title').value = 'The next one';
  page.$('nt-cancel').click();
  page.$('nt-discard-ok').click();
  posts(page)[1]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.ok(page.$('toast-text').textContent.endsWith(`1 image attached and nothing was started: open it from the board. ${DRAFT_SAYS}`), page.$('toast-text').textContent);
});

for (const by of ['a click', 'the list that comes late'] as const) {
  test(`New ticket: a workflow without an Implementer, chosen by ${by}, drops a Fill from Jira that still waits`, async () => {
    const page = await openPage([], [workspace('app', 0, null, null, { suggested_key: 'T-9', jira_available: true })], []);
    page.$('open-new-ticket').click();
    const list = (usual: string) => page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }),
      ticket_workflows: [{ id: 'classic', description: '', code: true, default: usual === 'classic', problem: null }, { id: 'read_guide', description: 'Read the guide.', code: false, default: usual === 'read_guide', problem: null }],
    });
    if (by === 'a click') {
      list('classic');
      await page.flush();
    }
    page.$('ticket-title').value = 'My own title';
    page.$('ticket-issue').value = 'T-1';
    page.$('ticket-fill').click();
    await page.flush();
    assert.equal(posts(page)[0]!.path, 'api/tickets/app/T-1/import');
    // The list takes a click while the read waits.
    assert.deepEqual([page.$('ticket-plan').disabled, page.$('ticket-workflow').disabled], [true, false]);
    if (by === 'a click') {
      const row = page.$('ticket-workflows').querySelectorAll('input')[1]!;
      row.checked = true;
      row.dispatch('change');
    } else {
      list('read_guide');
      await page.flush();
    }
    assert.deepEqual([page.$('ticket-status').textContent, page.$('ticket-plan').disabled], ['', false]);
    posts(page)[0]!.respond(200, { ok: true, result: { title: 'The title in Jira', request: 'The text in Jira.' } });
    await page.flush();
    assert.deepEqual([page.$('ticket-title').value, page.$('ticket-request').value, page.$('ticket-status').textContent], ['My own title', '', '']);
  });
}

// Yes on a proposal of Stats, which fills the form (watcher.js); its other answers are in
// dashboard-watcher-client.test.ts.

const YES_ID = 'a1b2c3d4e5f60718';
const OTHER_ID = '0f1e2d3c4b5a6978';
const RENEWED_ANSWER = 'This proposal was renewed. Read the page again for the current ones.';
const claimIn = (name: string, index: number) => ({
  workspace: name, ticket: `P-${index}`, title: null, run: '2026-11-01T10:00:00.000Z', kind: 'other', guess: false, text: 'A cause.', quote: `Quote\n ${index}.`, round: index === 2 ? null : index, at: null, standing: 'gone',
});
const claimsIn = (name: string, count: number) => Array.from({ length: count }, (_, index) => claimIn(name, index + 1));
const proposal = (id: string, title: string, proof = claimsIn('app', 1)) => ({
  id, open: true, title, change: `Change of ${title}.`, where: 'ticket', workspace: 'app', place: null, usd: 1, complete: true, waited_ms: 0, last_seen: '2026-11-01T10:00:00.000Z', proof,
});
type Shown = ReturnType<typeof proposal>;
const yesButton = (page: Page, id: string): FakeElement => page.$('stats-view').querySelectorAll('[data-st]').find((node) => node.dataset.st === `prop-yes-${id}`)!;
const watcherReads = (page: Page): FetchRequest[] => page.requests.filter(({ path }) => path.startsWith('api/watcher?'));
async function answerProposals(page: Page, ...all: Array<Shown | (Shown & { answer: 'no' })>): Promise<void> {
  const at = '2026-11-01T10:00:00.000Z';
  const [proposals, answered] = [all.filter((one) => !('answer' in one)), all.filter((one) => 'answer' in one).map(({ open: _open, ...one }) => ({ ...one, at, ticket: null }))];
  watcherReads(page).at(-1)!.respond(200, {
    generated_at: at, period: { from: '2026-10-01', to: '2026-11-01' }, on: true, cost: { usd: null, complete: true }, job: { usd: null, complete: true }, readings: [],
    proposals: { tried_at: at, error: null, renewed_at: at, model: 'm', jobs: 1, cost: { usd: 0.1, complete: true }, proposals, answered },
  });
  await page.flush();
}
const YES_ROWS = [workspace('app', 0, null, null, { suggested_key: 'APP-4' }), workspace('web', 0, null, null, { suggested_key: 'WEB-9' })];
async function openProposals(proposals: Shown[], globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await openPage([], YES_ROWS, [], undefined, globals);
  page.$('open-stats').click();
  await answerProposals(page, ...proposals);
  return page;
}
const formOf = (page: Page): string[] => ['ticket-workspace', 'ticket-title', 'ticket-request', 'ticket-key'].map((id) => page.$(id).value);
const sentTickets = (page: Page): Array<Record<string, unknown>> => posts(page).filter(({ path }) => path === 'api/tickets').map(({ body }) => JSON.parse(body!) as Record<string, unknown>);
async function create(page: Page): Promise<FetchRequest> {
  page.$('ticket-create').click();
  await page.flush();
  return posts(page).at(-1)!;
}
function discard(page: Page): void {
  page.$('nt-cancel').click();
  assert.equal(page.$('nt-discard').hidden, false);
  page.$('nt-discard-ok').click();
}

test('setup client: Yes on a proposal fills New ticket with its workspace, its title and the change with the proof of that workspace, ten lines at most and the rest counted; it sends nothing, another workspace keeps the text, leaving asks, and after Discard the proposal is open', async () => {
  const long = proposal(YES_ID, 'Long', [...claimsIn('web', 2), ...claimsIn('app', 12)]);
  const page = await openProposals([long, proposal(OTHER_ID, 'Others', claimsIn('web', 3))]);
  yesButton(page, YES_ID).click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, page.document.activeElement], ['#new-ticket', false, page.$('ticket-title')]);
  const lines = Array.from({ length: 10 }, (_, index) => `- P-${index + 1}${index === 1 ? '' : `, round ${index + 1}`}: “Quote ${index + 1}.”`);
  const request = ['Change of Long.', '', 'Proof:', ...lines, '- 4 other claims on the page Stats'].join('\n');
  assert.deepEqual(formOf(page), ['app', 'Long', request, 'APP-4']);
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  assert.deepEqual(formOf(page), ['web', 'Long', request, 'WEB-9']);
  discard(page);
  assert.equal(page.location.hash, '#stats');
  await answerProposals(page, long, proposal(OTHER_ID, 'Others', claimsIn('web', 3)));
  assert.equal(yesButton(page, YES_ID).disabled, false);
  yesButton(page, OTHER_ID).click();
  assert.deepEqual(formOf(page), ['app', 'Others', 'Change of Others.\n\nProof:\n- 3 other claims on the page Stats', 'APP-4']);
  assert.deepEqual(posts(page), []);
});

test('setup client: the ticket that is created from the filled form names the proposal, also with another title and workspace, and answers nothing by itself; a ticket that is typed afterwards, or after the form was emptied and left, names none', async () => {
  const page = await openProposals([proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two')]);
  yesButton(page, YES_ID).click();
  page.$('ticket-workspace').value = 'web';
  page.$('ticket-workspace').dispatch('change');
  page.$('ticket-title').value = 'My own title';
  const first = await create(page);
  // Again while it is sent, by the button and by key: one request, and the status beside the buttons.
  page.$('ticket-create').dispatch('click');
  page.key('Enter', { metaKey: true });
  await page.flush();
  assert.deepEqual([page.$('ticket-status').textContent, page.$('nt-foot').querySelector('#ticket-status') === page.$('ticket-status')], ['Creating the ticket…', true]);
  assert.deepEqual(sentTickets(page), [{ workspace: 'web', ticket: 'WEB-9', title: 'My own title', request: 'Change of One.\n\nProof:\n- P-1, round 1: “Quote 1.”', owner: 'chatgpt', planning_source: 'planner', proposal: YES_ID }]);
  first.respond(200, created('web', 'WEB-9'));
  await page.flush();
  assert.deepEqual([page.$('toast-text').textContent, page.location.hash], [createdText('web', 'WEB-9'), '#stats']);
  // The page opened Stats before its next reading has come: the buttons of that proposal alone are off.
  assert.deepEqual([yesButton(page, YES_ID).disabled, yesButton(page, OTHER_ID).disabled], [true, false]);
  await answerProposals(page, proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two'));
  assert.equal(yesButton(page, YES_ID).disabled, false);

  page.$('open-new-ticket').click();
  fill(page, 'W-1');
  (await create(page)).respond(200, created('web', 'W-1'));
  await page.flush();
  yesButton(page, OTHER_ID).click();
  page.$('ticket-title').value = '';
  page.$('ticket-request').value = '';
  page.$('nt-cancel').click();
  assert.equal(page.$('new-ticket').hidden, true);
  page.$('open-new-ticket').click();
  fill(page, 'W-2');
  await create(page);
  assert.deepEqual(sentTickets(page).slice(1).map((sent) => 'proposal' in sent), [false, false]);
  assert.deepEqual(posts(page).filter(({ path }) => path === 'api/watcher/answers'), []);
});

test('setup client: a creation that ends after Discard keeps its answer and forgets only its own proposal: the form filled from another one meanwhile names that one', async () => {
  const page = await openProposals([proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two')]);
  yesButton(page, YES_ID).click();
  const first = await create(page);
  discard(page);
  // Its answer is on the way.
  assert.deepEqual([yesButton(page, YES_ID).disabled, yesButton(page, OTHER_ID).disabled], [true, false]);
  yesButton(page, OTHER_ID).click();
  assert.equal(page.$('ticket-title').value, 'Two');
  first.respond(200, { ok: true, result: { ...created('app', 'APP-4').result, proposal_error: RENEWED_ANSWER } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, `Ticket created before the discard: .software-factory/APP-4.md in app. No image was attached and nothing was started: open it from the board. The proposal could not be marked: ${RENEWED_ANSWER}`);
  assert.equal(page.$('ticket-title').value, 'Two');
  await create(page);
  assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [YES_ID, OTHER_ID]);
});

test('setup client: the form that was emptied, left and filled from another proposal while its first ticket was on the way keeps that other one', async () => {
  const page = await openProposals([proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two')]);
  yesButton(page, YES_ID).click();
  const first = await create(page);
  page.$('ticket-title').value = '';
  page.$('ticket-request').value = '';
  page.$('nt-cancel').click();
  assert.equal(page.location.hash, '#stats');
  yesButton(page, OTHER_ID).click();
  first.respond(200, created('app', 'APP-4'));
  await page.flush();
  assert.equal(page.$('ticket-title').value, 'Two');
  await create(page);
  assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [YES_ID, OTHER_ID]);
});

// Two proposals whose filled forms look the same: only the ID tells them apart.
const TWINS = [proposal(YES_ID, 'Same'), proposal(OTHER_ID, 'Same')];
const SAME_FORM = ['app', 'Same', 'Change of Same.\n\nProof:\n- P-1, round 1: “Quote 1.”', 'APP-4'];
function emptyAndLeave(page: Page): void {
  page.$('ticket-title').value = '';
  page.$('ticket-request').value = '';
  page.$('nt-cancel').click();
  assert.deepEqual([page.location.hash, page.$('nt-discard').hidden], ['#stats', true]);
}
const standsOpen = (page: Page): unknown[] => [page.location.hash, page.$('nt-discard').hidden, page.$('ticket-status').textContent, formOf(page)];
const SAME_STANDS = ['#new-ticket', true, '', SAME_FORM];

test('setup client: a ticket that is created after its form was emptied, left and filled from another proposal with the same title and request leaves that form open as it is, and its ticket answers the other proposal', async () => {
  const page = await openProposals(TWINS);
  yesButton(page, YES_ID).click();
  const first = await create(page);
  emptyAndLeave(page);
  yesButton(page, OTHER_ID).click();
  first.respond(200, created('app', 'APP-4'));
  await page.flush();
  assert.equal(page.$('toast-text').textContent, createdText('app', 'APP-4'));
  assert.deepEqual(standsOpen(page), SAME_STANDS);
  await create(page);
  assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [YES_ID, OTHER_ID]);
});

test('setup client: a ticket that is refused after its form was emptied, left and filled from another proposal says so in a message and marks nothing in that form', async () => {
  const page = await openProposals(TWINS);
  for (const [status, body, words] of [
    [409, { ok: false, error: { code: 'ticket_exists', message: 'APP-4 exists.' } }, /^app\/APP-4 was not created\. ticket_exists: APP-4 exists\.$/],
    [500, { ok: false, error: { code: 'internal_error', message: 'Internal error.' } }, /^The request to create app\/APP-4 failed \(.+\); it may have taken effect\. /],
  ] as const) {
    yesButton(page, YES_ID).click();
    const first = await create(page);
    emptyAndLeave(page);
    yesButton(page, OTHER_ID).click();
    first.respond(status, body);
    await page.flush();
    assert.match(page.$('toast-text').textContent, words);
    assert.deepEqual([standsOpen(page), page.$('ticket-key-error').hidden], [SAME_STANDS, true]);
    discard(page);
    await answerProposals(page, ...TWINS);
  }
});

for (const [name, status, body, says] of [
  ['is created and planned', 200, created('app', 'APP-4'), createdText('app', 'APP-4', true)],
  ['is refused and says so', 409, { ok: false, error: { code: 'ticket_exists', message: 'APP-4 exists.' } }, 'app/APP-4 was not created. ticket_exists: APP-4 exists.'],
] as const) {
  test(`setup client: Discard of the form that was filled from another proposal is no discard of the ticket that was sent before it: that one ${name}`, async () => {
    const page = await openProposals(TWINS);
    yesButton(page, YES_ID).click();
    page.$('owner-chatgpt').checked = false;
    page.$('owner-claude').checked = true;
    page.$('ticket-plan').click();
    await page.flush();
    emptyAndLeave(page);
    yesButton(page, OTHER_ID).click();
    discard(page);
    posts(page)[0]!.respond(status, body);
    await page.flush();
    assert.deepEqual([page.$('toast-text').textContent, page.location.hash], [says, '#stats']);
    assert.deepEqual(posts(page).slice(1).map(({ path }) => path), status === 200 ? ['api/tickets/app/APP-4/planner'] : []);
  });
}

test('setup client: a Fill from Jira that is still read when its form was emptied, left and filled from a proposal neither holds up nor marks that form', async () => {
  const page = await openPage([], YES_ROWS.map((row) => ({ ...row, jira: true })), []);
  page.$('open-stats').click();
  await answerProposals(page, ...TWINS);
  page.$('open-new-ticket').click();
  page.$('ticket-issue').value = 'APP-8';
  page.$('ticket-issue').dispatch('input');
  page.$('ticket-fill').click();
  await page.flush();
  const read = page.requests.at(-1)!;
  assert.equal(page.$('ticket-create').disabled, true);
  page.$('ticket-issue').value = '';
  page.$('ticket-issue').dispatch('input');
  page.$('ticket-key').value = 'APP-4';
  emptyAndLeave(page);
  await answerProposals(page, ...TWINS);
  yesButton(page, YES_ID).click();
  assert.deepEqual([standsOpen(page), page.$('ticket-create').disabled], [SAME_STANDS, false]);
  read.respond(409, { ok: false, error: { code: 'jira_failed', message: 'Jira does not answer.' } });
  await page.flush();
  assert.deepEqual(standsOpen(page), SAME_STANDS);
});

for (const when of ['before the ticket is created','before its conversation is known', 'before the board lists it'] as const) {
  test(`setup client: Create and plan from a proposal, and the form is left and filled from another one with the same title and request ${when}: the ticket is planned, and its page neither opens nor asks to leave that form`, async () => {
    const page = await openProposals(TWINS);
    const another = (): void => {
      emptyAndLeave(page);
      yesButton(page, OTHER_ID).click();
    };
    yesButton(page, YES_ID).click();
    page.$('ticket-plan').click();
    await page.flush();
    if (when === 'before the ticket is created') {
      another();
    }
    posts(page)[0]!.respond(200, created('app', 'APP-4'));
    await page.flush();
    if (when === 'before its conversation is known') {
      another();
    }
    answerPage(pageReads(page, 'app/APP-4')[0]!, ticket('app/APP-4'));
    await page.flush();
    if (when === 'before the board lists it') {
      another();
    }
    assert.equal(page.opened[0]!.tab!.location.href, ticket('app/APP-4').conversation.url);
    page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/APP-4')], archived: [] });
    await page.flush();
    assert.deepEqual(standsOpen(page), SAME_STANDS);
    await create(page);
    assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [YES_ID, OTHER_ID]);
  });
}

test('setup client: Yes while the form holds a draft opens it as it is: a typed one answers nothing, and one of another proposal answers that one', async () => {
  // Every way that the page offers out of a draft asks, so the test opens Stats beside it by itself.
  let inPage: FunctionConstructor | undefined;
  const page = await openProposals([proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two')], {
    setTimeout: (callback: () => void) => {
      inPage ??= callback.constructor as FunctionConstructor;
      return 0;
    },
    clearTimeout: () => undefined,
  });
  const statsBeside = async (): Promise<void> => {
    inPage!('openStats()')();
    await answerProposals(page, proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two'));
  };
  page.$('open-new-ticket').click();
  fill(page, 'W-1');
  const typed = formOf(page);
  await statsBeside();
  yesButton(page, YES_ID).click();
  assert.deepEqual([page.location.hash, formOf(page)], ['#new-ticket', typed]);
  (await create(page)).respond(200, created('web', 'W-1'));
  await page.flush();
  assert.equal(page.location.hash, '#stats');
  await answerProposals(page, proposal(YES_ID, 'One'), proposal(OTHER_ID, 'Two'));

  yesButton(page, YES_ID).click();
  const filled = formOf(page);
  await statsBeside();
  yesButton(page, OTHER_ID).click();
  assert.deepEqual([filled[1], formOf(page)], ['One', filled]);
  await create(page);
  assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [undefined, YES_ID]);
});

test('setup client: when the answer cannot be saved the ticket stands, what follows goes on and the message about it ends with the reason, and the buttons of the proposal are on again; a refused ticket keeps the proposal for the next Create', async () => {
  const page = await openProposals([proposal(YES_ID, 'One')]);
  yesButton(page, YES_ID).click();
  (await create(page)).respond(409, { ok: false, error: { code: 'ticket_exists', message: 'APP-4 exists.' } });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('ticket-title').value], ['#new-ticket', 'One']);
  (await create(page)).respond(200, { ok: true, result: { ...created('app', 'APP-4').result, proposal_error: RENEWED_ANSWER } });
  await page.flush();
  assert.deepEqual(sentTickets(page).map((sent) => sent.proposal), [YES_ID, YES_ID]);
  assert.deepEqual([page.$('toast-text').textContent, page.location.hash], [`${createdText('app', 'APP-4')} The proposal could not be marked: ${RENEWED_ANSWER}`, '#stats']);
  assert.equal(yesButton(page, YES_ID).disabled, false);
});

test('setup client: Yes on a proposal that was answered with no fills the form too, and its ticket names it', async () => {
  const page = await openPage([], YES_ROWS, []);
  page.$('open-stats').click();
  await answerProposals(page, { ...proposal(YES_ID, 'Refused'), answer: 'no' });
  yesButton(page, YES_ID).click();
  assert.deepEqual(formOf(page).slice(0, 2), ['app', 'Refused']);
  await create(page);
  assert.deepEqual([sentTickets(page).map((sent) => sent.proposal), posts(page).length], [[YES_ID], 1]);
});

for (const [name, planner, says] of [
  ['starts', [200, { ok: true, result: { started: true, session: null } }], 'The planner of app/APP-4 started.'], ['is refused', [409, { ok: false, error: { code: 'planner_busy', message: 'Too many run.' } }], 'planner_busy: Too many run.'],
] as const) {
  test(`setup client: Create and plan with Claude from a proposal whose answer could not be saved: the planner ${name}, and its message, which takes the place of the one about the ticket, ends with the reason too`, async () => {
    const page = await openProposals([proposal(YES_ID, 'One')]);
    yesButton(page, YES_ID).click();
    page.$('owner-chatgpt').checked = false;
    page.$('owner-claude').checked = true;
    page.$('ticket-plan').click();
    await page.flush();
    posts(page)[0]!.respond(200, { ok: true, result: { ...created('app', 'APP-4').result, proposal_error: RENEWED_ANSWER } });
    await page.flush();
    const reason = ` The proposal could not be marked: ${RENEWED_ANSWER}`;
    assert.deepEqual([page.$('toast-text').textContent, posts(page)[1]!.path], [`${createdText('app', 'APP-4', true)}${reason}`, 'api/tickets/app/APP-4/planner']);
    posts(page)[1]!.respond(planner[0], planner[1]);
    await page.flush();
    assert.equal(page.$('toast-text').textContent, `${says}${reason}`);
  });
}

for (const [name, queue, words] of [
  ['shows nothing else, so the reason stands alone', [200, { ok: true, result: { position: 1 } }], `The proposal could not be marked: ${RENEWED_ANSWER}`],
  ['could not add the ticket to the queue, whose message ends with the reason', [409, { ok: false, error: { code: 'queue_refused', message: 'The queue refused it.' } }], `Saved APP-4. Could not add it to the queue. The queue refused it. The proposal could not be marked: ${RENEWED_ANSWER}`],
] as const) {
  test(`setup client: Create and start from a proposal whose answer could not be saved: it ${name}`, async () => {
    const page = await openProposals([proposal(YES_ID, 'One')]);
    yesButton(page, YES_ID).click();
    page.requests.find(({ path }) => path === 'api/workflows?workspace=app')!.respond(200, {
      ...flowOf('app', { executor: 'claude' }), ticket_workflows: [{ id: 'read_guide', description: 'Read the guide.', code: false, default: true, problem: null }],
    });
    await page.flush();
    page.$('ticket-done').value = 'A summary.';
    page.$('ticket-plan').click();
    await page.flush();
    assert.deepEqual([sentTickets(page)[0]!.proposal, sentTickets(page)[0]!.outcome], [YES_ID, 'A summary.']);
    posts(page)[0]!.respond(200, { ok: true, result: { ...created('app', 'APP-4').result, proposal_error: RENEWED_ANSWER } });
    await page.flush();
    assert.equal(posts(page)[1]!.path, 'api/queue/add');
    posts(page)[1]!.respond(queue[0], queue[1]);
    await page.flush();
    assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent], [false, words]);
  });
}
