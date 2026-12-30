// The daily worklog's page in worklog.js and worklog-day.js, run under node:vm against the fake page
// of test/support/fake-dom.ts over a fake api/worklog: the tab, the page select and the Digest
// page's Worklog row only while the worklog is on (the row only for days pending or failed, in
// the digest's languages); the open days in order with their count, History
// folded; the row editor's checks as the user types, the "was" lines, Delete and Undo of a row in
// Jira, Add of an item left out and + Add row; a field left sends the full row list after the
// debounce, only when every row is valid, and the page shows the answer; any refused save keeps
// the edits; a save whose answer was lost is checked against the server's day before the rows go
// again; a field typed in and drawn anew still sends when left, on a day switch and on leaving
// the page; the plan line; Approve
// disabled with an invalid row or an unsaved edit; Approve on the remote port with the date typed,
// Dismiss with its reason; the card of the failed days with one cause, its log folded, Run all and
// Dismiss all, and a failed day alone; a workspaces event reads the
// list and the day again unless a save is pending; the page Worklog settings with its
// question before unsaved changes are left. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page, readScripts } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

const SETTINGS = { on: true, command: '/opt/worklog/propose.sh', command_default: false, day_minutes: 480, command_ok: true, command_problem: null };
const summary = (date: string, state: string, total: number, extra: Record<string, unknown> = {}) =>
  ({ date, state, total_minutes: total, rows: 2, dismiss_reason: null, failure_reason: null, ...extra });

function list(extra: Record<string, unknown> = {}) {
  return {
    settings: SETTINGS,
    open: [summary('2026-11-24', 'pending', 180), summary('2026-11-25', 'failed', 0, { failure_reason: 'exit 1' }), summary('2026-11-26', 'pending', 495)],
    history: [summary('2026-11-20', 'approved', 480), summary('2026-11-19', 'dismissed', 0, { dismiss_reason: 'vacation' })],
    running: null,
    ...extra,
  };
}

type Row = Record<string, unknown>;
const row = (id: string, issue: string, minutes: number, comment: string, extra: Row = {}): Row =>
  ({ id, origin: 'proposed', issue, minutes, comment, kind: 'task', edited: false, jira: null, deleted: false, result: null, reason: null, action: 'add', start: '09:00', ...extra });
const JIRA_ROW = row('r2', 'ABC-2', 60, 'Review', { origin: 'jira', jira: { issue: 'ABC-2', minutes: 60, comment: 'Review', worklog_id: '1001' }, action: null, start: '10:30' });

function day(date = '2026-11-24', extra: Record<string, unknown> = {}) {
  const rows = [row('r1', 'ABC-1', 90, 'Fixed the form', { edited: true }), JIRA_ROW, row('r3', 'DEF-3', 30, 'Stand-up', { kind: 'meeting', start: '09:30' })];
  return {
    version: 1, date, state: 'pending',
    proposal: {
      rows: [], left_out: [], note: null, proposed_at: '2026-11-25T06:00:00.000Z',
      meetings: [{ start: '09:30', end: '09:45', title: 'Stand-up', issue: 'DEF-3' }, { start: '14:00', end: '15:00', title: 'All hands', status: 'declined' }],
    },
    rows,
    left_out: [{ label: 'Lunch talk', reason: 'not work' }, { label: 'Pairing on GHI-9', reason: 'no time measured', issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task' }],
    next_id: 4, dismiss_reason: null, failure: null, run_log: '', run_started_at: null,
    // r1 was proposed with 1h before the user made it 1h 30m.
    corrections: [{ before: { ...rows[0], minutes: 60, edited: false }, after: rows[0], at: '2026-11-25T07:00:00.000Z' }],
    updated_at: '2026-11-25T07:00:00.000Z', total_minutes: 180,
    ...extra,
  };
}

function job(ticket: string) {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', state: 'working', iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticket}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticket}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

// What the fake api/worklog answers to its reads (a test changes it as the server would).
interface Server {
  list: ReturnType<typeof list> | Record<string, unknown>;
  days: Map<string, unknown>;
}

const WORKSPACES = { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null, handoff: null, color: 'teal' }], handoff_default: 'off', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } };

// The page at the hash, its reads of the worklog answered from server; remote: the page came
// through the remote port.
async function openPage(hash: string, server: Server = { list: list(), days: new Map([['2026-11-24', day()]]) }, remote = false): Promise<Page & { server: Server }> {
  const jobs = [job('T-1')];
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs, remote };
    }
    if (path === 'api/worklog') {
      return server.list;
    }
    const date = /^api\/worklog\/([\d-]+)$/.exec(path)?.[1];
    return date === undefined ? undefined : server.days.get(date);
  });
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', WORKSPACES);
  await page.flush();
  return Object.assign(page, { server });
}

const root = (page: Page): FakeElement => page.$('worklog');
const wl = (page: Page, key: string): FakeElement | undefined => root(page).querySelectorAll('[data-wl]').find((node) => node.dataset.wl === key);
const posts = (page: Page, path?: string): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && (path === undefined || request.path === path));
const gets = (page: Page, path: string): number => page.requests.filter((request) => request.method === 'GET' && request.path === path).length;
const under = (page: Page, key: string): string => wl(page, key)!.parentNode!.querySelector('.wl-under')!.textContent;
const rowKeys = (page: Page): string[] => root(page).querySelectorAll('.wl-table tbody tr').map((tr) => tr.dataset.wlRow!);
// A field typed into, then left (its change event).
function type(page: Page, key: string, text: string, leave = true): void {
  const field = wl(page, key)!;
  field.value = text;
  field.dispatch('input');
  if (leave) {
    field.dispatch('change');
  }
}
const disabled = (page: Page, ...keys: string[]): boolean[] => keys.map((key) => wl(page, key)!.disabled);
const ok = (result: unknown) => ({ ok: true, result });

// The Digest page's Worklog row: its label, its words, its link and the age beside it; null without one.
function digestRow(page: Page): { label: string; words: string; link: string; href: string | null; age: string | null } | null {
  const row = page.$('digest').querySelector('.dg-wait-worklog');
  if (row === null) {
    return null;
  }
  const link = row.querySelector('a')!;
  return { label: row.querySelector('.dg-wkey')!.textContent, words: row.querySelector('.dg-wtx')!.textContent, link: link.textContent, href: link.getAttribute('href') ?? link.href, age: row.querySelector('.dg-wage')?.textContent ?? null };
}

// The Digest page of a Bulgarian digest, its switch on lang, the worklog's open days as given.
async function bulgarianDigest(lang: 'local' | 'en' | 'both', open: unknown[]): Promise<Page> {
  const id = '20261127T060000Z-scheduled';
  const record = {
    id, trigger: 'scheduled', started_at: '2026-11-27T06:00:00.000Z', ended_at: '2026-11-27T06:01:00.000Z', period: { from: '2026-11-26T06:00:00.000Z', to: '2026-11-27T06:00:00.000Z' },
    language: 'bg', workspaces: [], daily_sources: [], output: null, cost_usd: null, error: null, notes: [], in_progress: [],
  };
  const items = new Map<string, string>([['sf-digest-lang', lang]]);
  const page = await loadPage(STATIC_DIR, (path) => {
    const answers: Record<string, unknown> = { 'api/jobs': { jobs: [] }, 'api/worklog': list({ open }), 'api/digests': { running: false, digests: [{ id, trigger: 'scheduled', ended_at: record.ended_at }] }, [`api/digests/${id}`]: record };
    return answers[path];
  }, undefined, { localStorage: { getItem: (name: string) => items.get(name) ?? null, setItem: (name: string, value: string) => void items.set(name, value) } });
  page.location.hash = '#digest';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  return page;
}

test('worklog client: the Digest\'s Worklog row of a Bulgarian digest: in Bulgarian, in English, or both ("bg · en") as the switch shows', async () => {
  const pending = summary('2026-11-24', 'pending', 0);
  const failed = [summary('2026-11-25', 'failed', 0), summary('2026-11-26', 'failed', 0)];
  assert.deepEqual(digestRow(await bulgarianDigest('both', [pending])), { label: 'Дневник · Worklog', words: '1 ден чака твоето одобрение · 1 day waits for your approval', link: 'Отвори дневника · Open Worklog', href: '#worklog', age: 'от вторник · since Tuesday' });
  assert.deepEqual(digestRow(await bulgarianDigest('local', [pending, summary('2026-11-26', 'pending', 0), summary('2026-11-23', 'pending', 0)])), { label: 'Дневник', words: '3 дни чакат твоето одобрение', link: 'Отвори дневника', href: '#worklog', age: 'от понеделник' });
  assert.deepEqual(digestRow(await bulgarianDigest('local', [failed[0]])), { label: 'Дневник', words: '1 ден не можа да бъде попълнен', link: 'Отвори дневника', href: '#worklog', age: null });
  assert.deepEqual(digestRow(await bulgarianDigest('local', [pending, ...failed]))?.words, '1 ден чака твоето одобрение · 2 дни не можаха да бъдат попълнени');
  assert.deepEqual(digestRow(await bulgarianDigest('en', [pending, ...failed])), { label: 'Worklog', words: '1 day waits for your approval · 2 days could not be filled in', link: 'Open Worklog', href: '#worklog', age: null });
  assert.equal(digestRow(await bulgarianDigest('both', [pending, ...failed]))?.words, '1 ден чака твоето одобрение · 2 дни не можаха да бъдат попълнени · 1 day waits for your approval · 2 days could not be filled in');
  // In Waits on you, first.
  const page = await bulgarianDigest('local', [pending]);
  assert.deepEqual([page.$('digest').querySelector('.dg-waits .dg-wait')!.className, page.$('digest').querySelector('.dg-waits .dg-count')!.textContent], ['dg-wait dg-wait-worklog dg-open', '1']);
});

// The list again after a workspaces event (as the server sends one after every worklog change).
async function relist(page: Page & { server: Server }, open: unknown[]): Promise<void> {
  page.server.list = list({ open });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
}

test('worklog client: the tab, the page select and the Digest\'s Worklog row show only while the worklog is on; the tab counts every open day; the row only pending or failed days', async () => {
  // 2026-11-24 is a Tuesday. Pending and failed days: both counts, Open Worklog, no age.
  const page = await openPage('#digest');
  assert.deepEqual([page.$('open-worklog').hidden, page.$('worklog-count').textContent, page.$('page-worklog').hidden, page.$('page-worklog').textContent], [false, '(3)', false, 'Worklog (3)']);
  assert.deepEqual(digestRow(page), { label: 'Worklog', words: '2 days wait for your approval · 1 day could not be filled in', link: 'Open Worklog', href: '#worklog', age: null });
  // Without a digest yet (the record still loading), the row stands alone above the loading line.
  assert.deepEqual(page.$('digest').querySelector('.dg-body')!.children.slice(0, 2).map((node) => (node as FakeElement).className), ['card2 dg-waits dg-solo', 'muted fs13']);
  // Pending only: the same link, since the weekday of the oldest pending day.
  await relist(page, [summary('2026-11-26', 'pending', 0), summary('2026-11-24', 'pending', 0)]);
  assert.deepEqual(digestRow(page), { label: 'Worklog', words: '2 days wait for your approval', link: 'Open Worklog', href: '#worklog', age: 'since Tuesday' });
  await relist(page, [summary('2026-11-26', 'pending', 0), summary('2026-11-27', 'partly_logged', 0)]);
  assert.deepEqual([digestRow(page)?.words, digestRow(page)?.age, page.$('worklog-count').textContent], ['1 day waits for your approval', 'since Thursday', '(2)']);
  // Failed only: one or more.
  await relist(page, [summary('2026-11-25', 'failed', 0)]);
  assert.deepEqual(digestRow(page), { label: 'Worklog', words: '1 day could not be filled in', link: 'Open Worklog', href: '#worklog', age: null });
  await relist(page, [summary('2026-11-25', 'failed', 0), summary('2026-11-26', 'failed', 0)]);
  assert.equal(digestRow(page)?.words, '2 days could not be filled in');
  // Every day approved: no row. A day partly logged alone: no row, though the tab counts it.
  await relist(page, []);
  assert.deepEqual([digestRow(page), page.$('worklog-count').textContent], [null, '(0)']);
  await relist(page, [summary('2026-11-27', 'partly_logged', 0)]);
  assert.deepEqual([digestRow(page), page.$('worklog-count').textContent], [null, '(1)']);
  // No list yet (its read not answered): no row.
  const absent = await openPage('#digest', { list: undefined as unknown as Record<string, unknown>, days: new Map() });
  assert.equal(digestRow(absent), null);

  // Off: no tab, no page select entry, no Worklog row; Worklog settings still has its form.
  const off = await openPage('#digest', { list: list({ settings: { ...SETTINGS, on: false } }), days: new Map() });
  assert.deepEqual([off.$('open-worklog').hidden, off.$('page-worklog').hidden, digestRow(off), off.$('worklog-form').hidden], [true, true, null, false]);
  assert.deepEqual([off.$('worklog-on').checked, off.$('worklog-command').value, off.$('worklog-hours').value], [false, '/opt/worklog/propose.sh', '8h']);
  // The page itself says it is off.
  off.location.hash = '#worklog';
  off.window.dispatch('hashchange');
  await off.flush();
  assert.match(root(off).textContent, /The worklog is off/);
  assert.equal(root(off).querySelector('.wl-table'), null);
  // Its card and its head link to Worklog settings; the menu says Off; Open the Worklog opens the page while off.
  assert.match(root(off).textContent, /Turn it on in Worklog settings: the factory then proposes each working day's worklog/);
  for (const key of ['settings', 'settings-off']) {
    assert.deepEqual([wl(off, key)!.textContent, wl(off, key)!.href], ['Worklog settings', '#settings/worklog'], key);
  }
  off.location.hash = '#settings/worklog';
  off.window.dispatch('hashchange');
  await off.flush();
  assert.deepEqual([off.$('settings').hidden, off.$('set-worklog').hidden, off.$('menu-worklog').textContent, off.$('settings-open-worklog').getAttribute('href')], [false, false, 'Off', '#worklog']);
  assert.deepEqual([off.$('worklog-read').hidden, off.$('worklog-read').textContent, off.$('worklog-save').disabled], [false, 'The worklog is off. To turn it on, check On and press Save.', false]);
  off.location.hash = '#worklog';
  off.window.dispatch('hashchange');
  await off.flush();
  assert.deepEqual([root(off).hidden, off.$('settings').hidden], [false, true]);
});

test('worklog client: the tab and the page select open the page; the open days in order with their totals and chips, History folded; the first open day is read', async () => {
  const page = await openPage('');
  page.$('open-worklog').click();
  await page.flush();
  assert.deepEqual([root(page).hidden, page.location.hash, page.$('board').hidden], [false, '#worklog', true]);
  const open = root(page).querySelector('[data-wl="open"]')!;
  assert.deepEqual(open.querySelectorAll('.wl-dayitem').map((item) => [item.dataset.wl, item.querySelector('.wl-total')!.textContent, item.querySelector('.wl-chip')!.textContent]), [
    ['day:2026-11-24', '3h of 8h', 'waiting'], ['day:2026-11-25', '0m of 8h', 'failed'], ['day:2026-11-26', '8h 15m of 8h', 'waiting'],
  ]);
  assert.equal(root(page).querySelector('.wl-side h3')!.textContent, 'Open days 3');
  assert.equal(wl(page, 'day:2026-11-24')!.getAttribute('aria-current'), 'true');
  assert.equal(gets(page, 'api/worklog/2026-11-24'), 1);
  assert.match(root(page).querySelector('.wl-dayhead')!.textContent, /Tuesday, 24 November 2026waiting3h of 8h · 5h under/);

  // History: folded, then open with each day's state and the reason of a dismissed one.
  const fold = wl(page, 'history')!;
  assert.deepEqual([fold.getAttribute('aria-expanded'), root(page).querySelector('[data-wl="history-list"]')!.hidden, fold.textContent], ['false', true, '▸ History (2)']);
  fold.click();
  const history = root(page).querySelector('[data-wl="history-list"]')!;
  assert.deepEqual([wl(page, 'history')!.getAttribute('aria-expanded'), history.hidden], ['true', false]);
  assert.deepEqual(history.querySelectorAll('.wl-dayitem').map((item) => item.textContent), ['Fri 20 Nov8h of 8happroved', 'Thu 19 Nov0m of 8hdismissedVacation or sick day']);
  wl(page, 'history')!.click();
  assert.equal(root(page).querySelector('[data-wl="history-list"]')!.hidden, true);

  // The page select opens it too.
  const select = await openPage('');
  const pages = select.$('page-select');
  pages.value = 'worklog';
  pages.dispatch('change');
  await select.flush();
  assert.deepEqual([root(select).hidden, select.location.hash], [false, '#worklog']);
});

test('worklog client: the row editor checks each field as it is typed, upper-cases the ticket and shows the "was" lines; Approve stays disabled with an invalid row', async () => {
  const page = await openPage('#worklog');
  // The proposed row edited before: its time was 1h (the correction); the row in Jira as Jira has it.
  assert.deepEqual([under(page, 'r:r1:time'), under(page, 'r:r2:time'), wl(page, 'r:r2:issue')!.parentNode!.querySelector('.tag')!.textContent], ['was 1h', '', 'in Jira']);
  assert.equal(wl(page, 'r:r1:time')!.getAttribute('title'), 'Starts at 09:00 (computed by the factory)');
  assert.equal(wl(page, 'approve')!.disabled, false);

  type(page, 'r:r1:issue', 'abc', false);
  assert.deepEqual([wl(page, 'r:r1:issue')!.value, under(page, 'r:r1:issue'), wl(page, 'r:r1:issue')!.getAttribute('aria-invalid')], ['ABC', 'A ticket key like ABC-123.was ABC-1', 'true']);
  assert.equal(wl(page, 'approve')!.disabled, true);
  type(page, 'r:r1:issue', 'abc-7', false);
  assert.deepEqual([wl(page, 'r:r1:issue')!.value, under(page, 'r:r1:issue')], ['ABC-7', 'was ABC-1']);
  // The row in Jira: each problem, and "was" Jira's time while it differs.
  for (const [text, problem] of [['0m', 'The time must be above 0.was 1h'], ['12h 1m', 'At most 12h.was 1h'], ['an hour', 'A time like 1h 30m, 45m or 2h.was 1h'], ['2h', 'was 1h'], ['60m', '']] as const) {
    type(page, 'r:r2:time', text, false);
    assert.equal(under(page, 'r:r2:time'), problem, text);
  }
  type(page, 'r:r2:comment', 'x'.repeat(501), false);
  assert.equal(under(page, 'r:r2:comment'), 'At most 500 characters (501 now).was “Review”');
  type(page, 'r:r2:comment', '', false);
  assert.equal(under(page, 'r:r2:comment'), 'was “Review”');
  // A proposed row never edited: "was" its own proposed values.
  type(page, 'r:r3:time', '45m', false);
  assert.equal(under(page, 'r:r3:time'), 'was 30m');
  // A meeting row made a task: was meeting; the row in Jira made a meeting: was task, the
  // proposal's kind (Jira keeps none).
  for (const [key, value, was] of [['r:r3:kind', 'task', 'was meeting'], ['r:r2:kind', 'meeting', 'was task']] as const) {
    const kind = wl(page, key)!;
    kind.value = value;
    kind.dispatch('change');
    assert.equal(wl(page, key)!.parentNode!.querySelector('.wl-under')!.textContent, was, key);
  }
  // An invalid row: Approve stays disabled, and nothing is sent after the debounce.
  type(page, 'r:r1:time', '');
  page.tick(600);
  await page.flush();
  assert.deepEqual([posts(page).length, wl(page, 'approve')!.disabled], [0, true]);
});

test('worklog client: a field left sends the full row list after the debounce; Approve, Dismiss and Generate now wait for the answer, which the page shows; a refused save keeps the edits', async () => {
  const page = await openPage('#worklog');
  const plan = (): string => root(page).querySelector('.wl-plan')!.textContent;
  type(page, 'r:r1:time', '2h', false);
  assert.deepEqual([plan(), wl(page, 'approve')!.disabled], ['Unsaved change: leave the field to save it', true]);
  wl(page, 'r:r1:time')!.dispatch('change');
  assert.equal(plan(), 'Saving the rows…');
  assert.deepEqual(disabled(page, 'approve', 'dismiss', 'generate'), [true, true, true]);
  assert.equal(posts(page).length, 0);
  page.tick(600);
  await page.flush();
  const [save] = posts(page, 'api/worklog/2026-11-24/rows');
  assert.deepEqual(JSON.parse(save!.body!), { rows: [
    { id: 'r1', issue: 'ABC-1', minutes: 120, comment: 'Fixed the form', kind: 'task' },
    { id: 'r2', issue: 'ABC-2', minutes: 60, comment: 'Review', kind: 'task' },
    { id: 'r3', issue: 'DEF-3', minutes: 30, comment: 'Stand-up', kind: 'meeting' },
  ] });
  assert.deepEqual(disabled(page, 'approve', 'dismiss', 'generate'), [true, true, true]);
  const saved = day('2026-11-24', { total_minutes: 210 });
  (saved.rows[0] as Row).minutes = 120;
  save!.respond(200, ok(saved));
  await page.flush();
  assert.deepEqual(disabled(page, 'approve', 'dismiss', 'generate'), [false, false, false]);
  assert.match(root(page).querySelector('.wl-dayhead')!.textContent, /3h 30m of 8h · 4h 30m under/);
  assert.equal(wl(page, 'r:r1:time')!.value, '2h');

  // A refused save: its message above the table, the edit kept, Approve disabled; the next change sends again.
  type(page, 'r:r2:comment', 'Reviewed the form');
  page.tick(600);
  await page.flush();
  posts(page).at(-1)!.respond(400, { ok: false, error: { code: 'invalid_row', message: 'Row 2 (issue): "ABC-2" is not a Jira issue key such as ABC-1.' } });
  await page.flush();
  assert.equal(root(page).querySelector('.wl-day [role="alert"]')!.textContent, 'invalid_row: Row 2 (issue): "ABC-2" is not a Jira issue key such as ABC-1.');
  assert.deepEqual([wl(page, 'r:r2:comment')!.value, wl(page, 'approve')!.disabled, plan()], ['Reviewed the form', true, 'Not saved: change a field to send the rows again']);
  type(page, 'r:r2:comment', 'Reviewed the form twice');
  page.tick(600);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!).rows[1], { id: 'r2', issue: 'ABC-2', minutes: 60, comment: 'Reviewed the form twice', kind: 'task' });
  // A network error: the same.
  posts(page).at(-1)!.fail();
  await page.flush();
  assert.match(root(page).querySelector('.wl-day [role="alert"]')!.textContent, /could not be saved/);
});

test('worklog client: a save refused because the day closed or the worklog went off elsewhere keeps the edits and shows the message; Approve stays disabled until a save succeeds', async () => {
  const refusals = [
    ['day_not_open', 'The worklog of 2026-11-24 is approved; the rows change on only a day that is pending.'],
    ['worklog_off', 'The daily worklog is off. Turn it on in the settings first.'],
  ] as const;
  for (const [code, message] of refusals) {
    const page = await openPage('#worklog');
    type(page, 'r:r1:comment', 'Mine');
    page.tick(600);
    await page.flush();
    page.server.days.set('2026-11-24', day('2026-11-24', { state: 'approved' }));
    posts(page).at(-1)!.respond(409, { ok: false, error: { code, message } });
    await page.flush();
    assert.equal(root(page).querySelector('.wl-day [role="alert"]')!.textContent, `${code}: ${message}`, code);
    assert.deepEqual([wl(page, 'r:r1:comment')!.value, wl(page, 'r:r1:comment')!.disabled, wl(page, 'approve')!.disabled], ['Mine', false, true], code);
    // Still pending: a workspaces event does not read the day over the edits.
    const reads = gets(page, 'api/worklog/2026-11-24');
    page.streams.at(-1)!.emit('workspaces', WORKSPACES);
    await page.flush();
    assert.deepEqual([gets(page, 'api/worklog/2026-11-24'), wl(page, 'r:r1:comment')!.value], [reads, 'Mine'], code);
    // The next change sends the rows again; its success clears the message and enables Approve.
    type(page, 'r:r1:comment', 'Mine again');
    page.tick(600);
    await page.flush();
    assert.equal(JSON.parse(posts(page).at(-1)!.body!).rows[0].comment, 'Mine again', code);
    const saved = day();
    (saved.rows[0] as Row).comment = 'Mine again';
    posts(page).at(-1)!.respond(200, ok(saved));
    await page.flush();
    assert.deepEqual([root(page).querySelector('.wl-day [role="alert"]'), wl(page, 'approve')!.disabled, wl(page, 'r:r1:comment')!.value], [null, false, 'Mine again'], code);
  }
});

test('worklog client: a save whose answer was lost is checked against the server\'s day before the rows go again: a new row it stored is not sent as new twice; the edits made meanwhile stay and go; an unread check sends nothing until the next change', async () => {
  // The day as the server has it once it stored the item left out (Add) as row r4.
  const stored = (): ReturnType<typeof day> => {
    const answer = day('2026-11-24', { left_out: [{ label: 'Lunch talk', reason: 'not work' }] });
    answer.rows.push(row('r4', 'GHI-9', 45, 'Pairing', { origin: 'left_out', edited: true }));
    return answer;
  };
  const alert = (page: Page): string | null => root(page).querySelector('.wl-day [role="alert"]')?.textContent ?? null;
  const addLeftOut = async (page: Page): Promise<FetchRequest> => {
    wl(page, 'leftout:1')!.click();
    page.tick(600);
    await page.flush();
    const save = posts(page).at(-1)!;
    assert.deepEqual(JSON.parse(save.body!).rows[3], { issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task', from_left_out: 1 });
    return save;
  };

  // Stored, with an edit made while the save was under way: the new row takes its id, the edit stays, and the next save carries both.
  const page = await openPage('#worklog');
  const first = await addLeftOut(page);
  type(page, 'r:r1:comment', 'Later');
  page.server.days.set('2026-11-24', stored());
  first.fail();
  await page.flush();
  assert.deepEqual([posts(page).length, wl(page, 'r:r1:comment')!.value, wl(page, 'approve')!.disabled], [1, 'Later', true]);
  assert.match(alert(page)!, /^The rows could not be saved \(Failed to fetch\)/);
  page.tick(600);
  await page.flush();
  const rows = JSON.parse(posts(page).at(-1)!.body!).rows;
  assert.deepEqual([rows.length, rows[0].comment, rows[3]], [4, 'Later', { id: 'r4', issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task' }]);
  const saved = stored();
  (saved.rows[0] as Row).comment = 'Later';
  posts(page).at(-1)!.respond(200, ok(saved));
  await page.flush();
  assert.deepEqual([alert(page), wl(page, 'approve')!.disabled, rowKeys(page)], [null, false, ['r:r1', 'r:r2', 'r:r3', 'n:1']]);

  // Stored, with no edit since: the day is saved as the server has it; nothing goes again.
  const quiet = await openPage('#worklog');
  const lost = await addLeftOut(quiet);
  quiet.server.days.set('2026-11-24', stored());
  lost.fail();
  await quiet.flush();
  quiet.tick(600);
  await quiet.flush();
  assert.deepEqual([posts(quiet).length, alert(quiet), wl(quiet, 'approve')!.disabled, rowKeys(quiet)], [1, null, false, ['r:r1', 'r:r2', 'r:r3', 'n:1']]);

  // The check's read fails too: nothing goes, not even on its own, until a field changes; then the
  // day is read first, and a row it did not store goes again as new.
  const down = await openPage('#worklog');
  const unsent = await addLeftOut(down);
  const today = down.server.days.get('2026-11-24');
  down.server.days.delete('2026-11-24');
  unsent.fail();
  await down.flush();
  down.requests.filter((request) => request.path === 'api/worklog/2026-11-24').at(-1)!.fail();
  await down.flush();
  down.tick(600);
  await down.flush();
  assert.deepEqual([posts(down).length, wl(down, 'approve')!.disabled], [1, true]);
  assert.match(alert(down)!, /^The rows may not have been saved \(Failed to fetch\), and the day could not be read to check \(Failed to fetch\)/);
  down.server.days.set('2026-11-24', today);
  const reads = gets(down, 'api/worklog/2026-11-24');
  type(down, 'r:r2:comment', 'Reviewed');
  down.tick(600);
  await down.flush();
  assert.equal(gets(down, 'api/worklog/2026-11-24'), reads + 1);
  const again = JSON.parse(posts(down).at(-1)!.body!).rows;
  assert.deepEqual([posts(down).length, again[1].comment, again[3]], [2, 'Reviewed', { issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task', from_left_out: 1 }]);
});

test('worklog client: a field typed in and drawn anew by a new list before it is left is still sent: when it is left, on a day switch and on leaving the page', async () => {
  const days = (): Server => ({ list: list(), days: new Map([['2026-11-24', day()], ['2026-11-26', day('2026-11-26')]]) });
  const typedAndRedrawn = async (page: Page, key: string, text: string): Promise<void> => {
    const field = wl(page, key)!;
    type(page, key, text, false);
    page.streams.at(-1)!.emit('workspaces', WORKSPACES);
    await page.flush();
    assert.notEqual(wl(page, key), field, 'the field is drawn anew');
    assert.equal(wl(page, key)!.value, text);
  };
  // Left: the new field sends no change event (its value is the one it was drawn with); its blur saves.
  const page = await openPage('#worklog', days());
  await typedAndRedrawn(page, 'r:r1:time', '2h');
  wl(page, 'r:r1:time')!.dispatch('blur');
  page.tick(600);
  await page.flush();
  assert.equal(JSON.parse(posts(page).at(-1)!.body!).rows[0].minutes, 120);
  const saved = day();
  (saved.rows[0] as Row).minutes = 120;
  posts(page).at(-1)!.respond(200, ok(saved));
  await page.flush();
  // Another day picked without leaving the field: the switch sends the rows first.
  await typedAndRedrawn(page, 'r:r2:comment', 'Later');
  wl(page, 'day:2026-11-26')!.click();
  await page.flush();
  assert.deepEqual([posts(page).length, JSON.parse(posts(page).at(-1)!.body!).rows[1].comment], [2, 'Later']);
  posts(page).at(-1)!.respond(200, ok(saved));
  await page.flush();
  assert.match(root(page).querySelector('.wl-dayhead h2')!.textContent, /26 November 2026/);

  // The page left without leaving the field: the rows go.
  const other = await openPage('#worklog', days());
  await typedAndRedrawn(other, 'r:r3:comment', 'Planning');
  other.location.hash = '#digest';
  other.window.dispatch('hashchange');
  await other.flush();
  assert.equal(JSON.parse(posts(other).at(-1)!.body!).rows[2].comment, 'Planning');
});

test('worklog client: a day picked while a save is under way waits for its answer; the edits made meanwhile are sent first, then the day switches', async () => {
  const page = await openPage('#worklog', { list: list(), days: new Map([['2026-11-24', day()], ['2026-11-26', day('2026-11-26')]]) });
  type(page, 'r:r1:time', '2h');
  page.tick(600);
  await page.flush();
  const [first] = posts(page);
  type(page, 'r:r2:comment', 'Later');
  wl(page, 'day:2026-11-26')!.click();
  await page.flush();
  assert.deepEqual([posts(page).length, gets(page, 'api/worklog/2026-11-26')], [1, 0]);
  const saved = day();
  (saved.rows[0] as Row).minutes = 120;
  first!.respond(200, ok(saved));
  await page.flush();
  const second = posts(page).at(-1)!;
  assert.deepEqual([posts(page).length, JSON.parse(second.body!).rows[1].comment, gets(page, 'api/worklog/2026-11-26')], [2, 'Later', 0]);
  second.respond(200, ok(saved));
  await page.flush();
  assert.deepEqual([gets(page, 'api/worklog/2026-11-26'), wl(page, 'day:2026-11-26')!.getAttribute('aria-current')], [1, 'true']);
  assert.match(root(page).querySelector('.wl-dayhead h2')!.textContent, /26 November 2026/);
});

test('worklog client: Delete of a row in Jira marks it "will delete" and Undo takes it back; Delete of another row removes it', async () => {
  const page = await openPage('#worklog');
  wl(page, 'r:r2:delete')!.click();
  await page.flush();
  assert.deepEqual([root(page).querySelector('tr[data-wl-row="r:r2"]')!.className, wl(page, 'r:r2:undo')!.textContent, wl(page, 'r:r2:time')!.disabled], ['wl-deleted', 'Undo', true]);
  page.tick(600);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!).rows[1], { id: 'r2', issue: 'ABC-2', minutes: 60, comment: 'Review', kind: 'task', deleted: true });
  const deleted = day();
  deleted.rows[1] = { ...JIRA_ROW, deleted: true, action: 'delete', start: null };
  posts(page).at(-1)!.respond(200, ok(deleted));
  await page.flush();
  assert.equal(root(page).querySelector('tr[data-wl-row="r:r2"] .wl-action')!.textContent, 'will delete');
  assert.equal(root(page).querySelector('.wl-plan')!.textContent, 'Approval will add 2 · delete 1 in Jira');
  wl(page, 'r:r2:undo')!.click();
  page.tick(600);
  await page.flush();
  assert.equal(JSON.parse(posts(page).at(-1)!.body!).rows[1].deleted, undefined);
  posts(page).at(-1)!.respond(200, ok(day()));
  await page.flush();
  assert.deepEqual([root(page).querySelector('tr[data-wl-row="r:r2"] .wl-action')!.textContent, wl(page, 'r:r2:delete')!.textContent], ['no change', 'Delete']);

  wl(page, 'r:r3:delete')!.click();
  assert.deepEqual(rowKeys(page), ['r:r1', 'r:r2']);
  page.tick(600);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!).rows.map((each: Row) => each.id), ['r1', 'r2']);
});

test('worklog client: Add of an item left out makes a row with its proposed time and focuses that time; + Add row adds an empty row', async () => {
  const page = await openPage('#worklog');
  const left = root(page).querySelector('[data-wl="left-out"]')!;
  assert.deepEqual(left.querySelectorAll('.wl-item').map((item) => [item.textContent, item.querySelector('button')?.textContent ?? null]), [
    ['Lunch talk · not work', null], ['Pairing on GHI-9 · no time measuredAdd', 'Add'],
  ]);
  assert.deepEqual(root(page).querySelector('[data-wl="calendar"]')!.querySelectorAll('.wl-item').map((item) => item.textContent), ['09:30–09:45 Stand-up → DEF-3', '14:00–15:00 All hands declined']);
  wl(page, 'leftout:1')!.click();
  await page.flush();
  assert.deepEqual(rowKeys(page), ['r:r1', 'r:r2', 'r:r3', 'n:1']);
  assert.deepEqual([wl(page, 'n:1:issue')!.value, wl(page, 'n:1:time')!.value, wl(page, 'n:1:comment')!.value], ['GHI-9', '45m', 'Pairing']);
  assert.equal(page.document.activeElement, wl(page, 'n:1:time'));
  assert.equal(root(page).querySelector('[data-wl="left-out"]')!.querySelectorAll('.wl-item').length, 1);
  page.tick(600);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!).rows[3], { issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task', from_left_out: 1 });
  // The answer gives the row its id; the row keeps its place and the focus stays on its time.
  const added = day('2026-11-24', { left_out: [{ label: 'Lunch talk', reason: 'not work' }] });
  added.rows.push(row('r4', 'GHI-9', 45, 'Pairing', { origin: 'left_out', edited: true }));
  posts(page).at(-1)!.respond(200, ok(added));
  await page.flush();
  assert.deepEqual([rowKeys(page), page.document.activeElement === wl(page, 'n:1:time')], [['r:r1', 'r:r2', 'r:r3', 'n:1'], true]);

  wl(page, 'add-row')!.click();
  await page.flush();
  assert.deepEqual([wl(page, 'n:2:issue')!.value, wl(page, 'n:2:time')!.value, page.document.activeElement === wl(page, 'n:2:issue'), wl(page, 'approve')!.disabled], ['', '', true, true]);
  page.tick(600);
  await page.flush();
  assert.equal(posts(page).length, 1);
});

test('worklog client: two equal items left out are added apart: each Add hides only its own item, and each row is sent with its own place, also after a save shrank the list', async () => {
  const item = { label: 'Pairing on GHI-9', reason: 'no time measured', issue: 'GHI-9', minutes: 45, comment: 'Pairing', kind: 'task' };
  const page = await openPage('#worklog', { list: list(), days: new Map([['2026-11-24', day('2026-11-24', { left_out: [item, { label: 'Lunch talk', reason: 'not work' }, item] })]]) });
  const items = (): string[] => root(page).querySelector('[data-wl="left-out"]')!.querySelectorAll('.wl-item button').map((add) => add.dataset.wl!);
  assert.deepEqual(items(), ['leftout:0', 'leftout:2']);
  wl(page, 'leftout:2')!.click();
  await page.flush();
  assert.deepEqual([rowKeys(page), items()], [['r:r1', 'r:r2', 'r:r3', 'n:1'], ['leftout:0']]);
  page.tick(600);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!).rows.map((each: Row) => each.from_left_out ?? null), [null, null, null, 2]);

  // The other one added while that save is under way; the answer used item 2, so the other is now at 0.
  wl(page, 'leftout:0')!.click();
  await page.flush();
  assert.deepEqual([rowKeys(page), items()], [['r:r1', 'r:r2', 'r:r3', 'n:1', 'n:2'], []]);
  const added = day('2026-11-24', { left_out: [item, { label: 'Lunch talk', reason: 'not work' }] });
  added.rows.push(row('r4', 'GHI-9', 45, 'Pairing', { origin: 'left_out', edited: true }));
  posts(page).at(-1)!.respond(200, ok(added));
  await page.flush();
  assert.deepEqual(items(), []);
  page.tick(600);
  await page.flush();
  const again = JSON.parse(posts(page).at(-1)!.body!).rows;
  assert.deepEqual([posts(page).length, again.map((each: Row) => [each.id ?? null, each.from_left_out ?? null])], [2, [['r1', null], ['r2', null], ['r3', null], ['r4', null], [null, 0]]]);
});

test('worklog client: a row in Jira whose kind was saved changed still shows the proposal\'s kind as "was"', async () => {
  const jira = { ...JIRA_ROW, kind: 'meeting', edited: true };
  const saved = day('2026-11-24', { corrections: [{ before: JIRA_ROW, after: jira, at: '2026-11-25T07:00:00.000Z' }] });
  saved.rows[1] = jira;
  const page = await openPage('#worklog', { list: list(), days: new Map([['2026-11-24', saved]]) });
  assert.deepEqual([wl(page, 'r:r2:kind')!.value, wl(page, 'r:r2:kind')!.parentNode!.querySelector('.wl-under')!.textContent], ['meeting', 'was task']);
});

test('worklog client: the plan line counts the server\'s actions', async () => {
  const page = await openPage('#worklog');
  assert.equal(root(page).querySelector('.wl-plan')!.textContent, 'Approval will add 2 in Jira');
  assert.deepEqual(root(page).querySelectorAll('.wl-table .wl-action').map((cell) => cell.textContent), ['will add', 'no change', 'will add']);
  const mixed = day('2026-11-26', { rows: [row('r1', 'ABC-1', 60, '', { action: 'update' }), row('r2', 'ABC-2', 60, '', { action: 'move' }), row('r3', 'ABC-3', 60, '', { action: 'delete', deleted: true }), row('r4', 'ABC-4', 60, '', { action: null })] });
  const none = day('2026-11-25', { rows: [{ ...JIRA_ROW }] });
  page.server.days.set('2026-11-26', mixed);
  page.server.days.set('2026-11-25', none);
  page.server.list = list({ open: [summary('2026-11-24', 'pending', 180), summary('2026-11-25', 'pending', 60), summary('2026-11-26', 'pending', 240)] });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  wl(page, 'day:2026-11-26')!.click();
  await page.flush();
  assert.equal(root(page).querySelector('.wl-plan')!.textContent, 'Approval will update 1 · move 1 · delete 1 in Jira');
  assert.deepEqual(root(page).querySelectorAll('.wl-table .wl-action').map((cell) => cell.textContent), ['will update', 'will move (delete + new)', 'will delete', 'no change']);
  wl(page, 'day:2026-11-25')!.click();
  await page.flush();
  assert.equal(root(page).querySelector('.wl-plan')!.textContent, 'Nothing to write; approval closes the day');
});

test('worklog client: Approve and log posts at once on this machine and moves on to the next open day; on the remote port it asks for the date inline first; no script calls confirm()', async () => {
  const page = await openPage('#worklog');
  page.server.days.set('2026-11-25', day('2026-11-25', { state: 'failed', rows: [], failure: { reason: 'exit 1', log: 'boom\n' } }));
  wl(page, 'approve')!.click();
  await page.flush();
  const [approve] = posts(page, 'api/worklog/2026-11-24/approve');
  assert.equal(approve!.body, '{}');
  assert.equal(wl(page, 'approve')!.textContent, 'Approving…');
  page.server.list = list({ open: list().open.slice(1), history: [summary('2026-11-24', 'approved', 180), ...list().history] });
  approve!.respond(200, ok(day('2026-11-24', { state: 'approved' })));
  await page.flush();
  assert.deepEqual([wl(page, 'day:2026-11-25')!.getAttribute('aria-current'), root(page).querySelector('[data-wl="open"]')!.querySelectorAll('.wl-dayitem').length], ['true', 2]);
  assert.equal(root(page).querySelector('[data-wl="history-list"]')!.querySelectorAll('.wl-dayitem')[0]!.dataset.wl, 'day:2026-11-24');

  const remote = await openPage('#worklog', undefined, true);
  wl(remote, 'approve')!.click();
  await remote.flush();
  assert.equal(posts(remote).length, 0);
  assert.match(root(remote).querySelector('.wl-confirm')!.textContent, /Type 2026-11-24 to approve from another device/);
  assert.equal(remote.document.activeElement, wl(remote, 'confirm-date'));
  assert.equal(wl(remote, 'approve')!.disabled, true);
  type(remote, 'confirm-date', '2026-11-23', false);
  assert.equal(wl(remote, 'approve')!.disabled, true);
  type(remote, 'confirm-date', '2026-11-24', false);
  assert.equal(wl(remote, 'approve')!.disabled, false);
  wl(remote, 'approve')!.click();
  await remote.flush();
  assert.equal(posts(remote, 'api/worklog/2026-11-24/approve')[0]!.body, '{"confirm":"2026-11-24"}');
  // Escape closes an open confirmation before it leaves the page.
  const again = await openPage('#worklog', undefined, true);
  wl(again, 'approve')!.click();
  again.key('Escape');
  assert.deepEqual([root(again).querySelector('.wl-confirm'), root(again).hidden], [null, false]);

  const sources = (await readScripts('source')).filter(({ file }) => file.startsWith('worklog'));
  assert.equal(sources.length, 2);
  for (const { file, source } of sources) {
    assert.doesNotMatch(source, /(^|[^\w.])confirm\(|window\.confirm|\balert\(|\bprompt\(/, file);
  }
});

test('worklog client: a day read before api/jobs says which port the page uses keeps Approve and log off; once it answers, the remote port asks for the date inline and this machine posts at once', async () => {
  for (const remote of [true, false]) {
    const page = await loadPage(STATIC_DIR, (path) => (path === 'api/worklog' ? list() : path === 'api/worklog/2026-11-24' ? day() : undefined));
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    // The Worklog tab shows once the list answers: the page opens from it, api/jobs still out.
    page.location.hash = '#worklog';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(wl(page, 'approve')!.disabled, true, `remote: ${remote}`);
    assert.match(wl(page, 'approve')!.getAttribute('title') ?? '', /which port/);
    wl(page, 'approve')!.click();
    await page.flush();
    assert.deepEqual([posts(page).length, root(page).querySelector('.wl-confirm')], [0, null]);
    page.requests.find((request) => request.path === 'api/jobs')!.respond(200, { jobs: [], remote });
    await page.flush();
    assert.equal(wl(page, 'approve')!.disabled, false, `remote: ${remote}`);
    wl(page, 'approve')!.click();
    await page.flush();
    if (remote) {
      assert.equal(posts(page).length, 0);
      assert.match(root(page).querySelector('.wl-confirm')!.textContent, /Type 2026-11-24 to approve from another device/);
    } else {
      assert.equal(posts(page, 'api/worklog/2026-11-24/approve')[0]!.body, '{}');
    }
  }
});

test('worklog client: Dismiss day asks for the reason inline, says nothing is written to Jira, and posts the reason; Cancel closes it', async () => {
  const page = await openPage('#worklog');
  wl(page, 'dismiss')!.click();
  await page.flush();
  const box = root(page).querySelector('.wl-confirm')!;
  assert.deepEqual(box.querySelectorAll('label').map((label) => label.textContent), [' Vacation or sick day', ' Logged by hand', ' Other']);
  assert.match(box.textContent, /Nothing is written to Jira\./);
  assert.equal(page.document.activeElement, wl(page, 'reason:vacation'));
  wl(page, 'confirm-cancel')!.click();
  assert.equal(root(page).querySelector('.wl-confirm'), null);
  wl(page, 'dismiss')!.click();
  const byHand = wl(page, 'reason:by_hand')!;
  byHand.checked = true;
  byHand.dispatch('change');
  wl(page, 'dismiss-ok')!.click();
  await page.flush();
  assert.equal(posts(page, 'api/worklog/2026-11-24/dismiss')[0]!.body, '{"reason":"by_hand"}');
});

const cause = (id: string, line: string, server: string | null = null) => ({ id, line, server });
const failedSummary = (date: string, why: ReturnType<typeof cause>) => summary(date, 'failed', 0, { rows: 0, failure_reason: 'The command exited with code 1.', cause: why });
const failedDay = (date: string, extra: Record<string, unknown> = {}) =>
  day(date, { state: 'failed', proposal: null, rows: [], left_out: [], corrections: [], total_minutes: 0, failure: { reason: 'The command exited with code 1.', log: 'one\ntwo\n[exit code 1]\n' }, ...extra });
const card = (page: Page): string[] => {
  const box = wl(page, 'cause')!;
  return [...box.querySelectorAll('h3'), ...box.querySelectorAll('p'), ...box.querySelectorAll('button')].map((node) => node.textContent);
};

test('worklog client: a failed day that is alone with its cause has one card with the day, the last line of its log and its two actions, the log folded, and its rows read only; Run it again runs it and shows Generating…', async () => {
  const log = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n');
  const failed = day('2026-11-25', { state: 'failed', failure: { reason: 'The command exited with 1.', log: `${log}\n` } });
  const open = [summary('2026-11-24', 'pending', 180), failedSummary('2026-11-25', cause('a', 'line 30'))];
  const page = await openPage('#worklog', { list: list({ open }), days: new Map<string, unknown>([['2026-11-24', day()], ['2026-11-25', failed]]) });
  assert.equal(wl(page, 'generate')!.disabled, false);
  wl(page, 'day:2026-11-25')!.click();
  await page.flush();
  assert.deepEqual(card(page), ['Wednesday, 25 November failed: line 30', 'Fix it, then run the day again.', 'Nothing is written to Jira for it yet.', 'Run it again', 'Dismiss it…']);
  assert.deepEqual([root(page).querySelector('.wl-dayhead'), wl(page, 'generate'), root(page).textContent.includes('Only Wednesday')], [null, undefined, false]);
  const fold = root(page).querySelector('.wl-logfold')!;
  assert.deepEqual([fold.open, fold.querySelector('summary')!.textContent, fold.querySelector('p')!.textContent], [false, 'What the log says', 'The command exited with 1. The last 20 lines of the log:']);
  assert.equal(fold.querySelector('pre')!.textContent, Array.from({ length: 20 }, (_, index) => `line ${index + 11}`).join('\n'));
  // Opened, it stays open when the page is drawn again.
  fold.open = true;
  fold.dispatch('toggle');
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.equal(root(page).querySelector('.wl-logfold')!.open, true);
  // The rows of an earlier run, and what else that run left.
  assert.deepEqual([wl(page, 'r:r1:time')!.disabled, wl(page, 'r:r1:delete'), wl(page, 'add-row'), wl(page, 'approve'), wl(page, 'dismiss')!.disabled, wl(page, 'run')!.disabled], [true, undefined, undefined, undefined, false, false]);
  assert.deepEqual([rowKeys(page).length, wl(page, 'left-out') !== undefined, wl(page, 'calendar') !== undefined], [3, true, true]);

  // Dismiss it asks for the reason of this day alone.
  wl(page, 'dismiss')!.click();
  assert.match(root(page).querySelector('.wl-confirm')!.textContent, /^Dismiss the day\?/);
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).querySelector('.wl-confirm'), page.document.activeElement === wl(page, 'dismiss')], [null, true]);

  wl(page, 'run')!.click();
  await page.flush();
  const [run] = posts(page, 'api/worklog/run');
  assert.equal(run!.body, '{"date":"2026-11-25"}');
  page.server.list = list({ running: { date: '2026-11-25', started_at: '2026-11-26T08:00:00.000Z' } });
  run!.respond(200, ok({ date: '2026-11-25', state: 'proposing' }));
  await page.flush();
  assert.deepEqual([wl(page, 'generate')!.textContent, wl(page, 'generate')!.disabled, root(page).querySelector('.wl-dayhead .wl-chip')!.textContent], ['Generating…', true, 'generating']);
  // The run ended: the day is read again.
  const reads = gets(page, 'api/worklog/2026-11-25');
  page.server.list = list();
  page.server.days.set('2026-11-25', day('2026-11-25'));
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.equal(gets(page, 'api/worklog/2026-11-25'), reads + 1);
  assert.deepEqual([wl(page, 'generate')!.textContent, wl(page, 'r:r1:time')!.disabled, wl(page, 'approve')!.disabled], ['Generate now', false, false]);
});

// Five days signed out of Jira, three with another log and one alone, in the order of the list.
const SIGNED_OUT = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'] as const;
const NO_CALENDAR = ['2026-11-23', '2026-11-24', '2026-11-25'] as const;
const ALONE = '2026-11-26';
const JIRA = cause('jira', 'The MCP server "atlassian" is not connected (needs-auth): …', 'atlassian');
function failedList(gone: readonly string[] = [], extra: Record<string, unknown> = {}) {
  const days = [...SIGNED_OUT.map((date) => failedSummary(date, JIRA)), ...NO_CALENDAR.map((date) => failedSummary(date, cause('calendar', 'no calendar today'))), failedSummary(ALONE, cause('alone', JIRA.line, 'atlassian'))];
  return list({ open: days.filter(({ date }) => !gone.includes(date)), history: [], waiting: [], ...extra });
}
const openFailed = (): Promise<Page & { server: Server }> =>
  openPage('#worklog', { list: failedList(), days: new Map<string, unknown>([...SIGNED_OUT, ...NO_CALENDAR, ALONE].map((date) => [date, failedDay(date)])) });
const pick = async (page: Page, date: string): Promise<void> => {
  wl(page, `day:${date}`)!.click();
  await page.flush();
};
const chips = (page: Page): string[] => root(page).querySelector('[data-wl="open"]')!.querySelectorAll('.wl-dayitem').map((item) => `${item.dataset.wl!.slice(-5)} ${item.querySelector('.wl-chip')!.textContent}`);

test('worklog client: failed days with one cause share one card with what to do and their names; a failed day without rows has no table and no empty card', async () => {
  const page = await openFailed();
  assert.deepEqual(card(page), [
    '5 days failed for one reason: the factory is signed out of Jira.',
    'Sign in once: on the factory’s machine start claude, type /mcp and choose “atlassian”. Then run the days again.',
    'Mon 16 Nov, Tue 17 Nov, Wed 18 Nov, Thu 19 Nov and Fri 20 Nov. Nothing is written to Jira for them yet.',
    'Run all 5 again', 'Dismiss all…',
  ]);
  const only = root(page).querySelector('.wl-day .wl-acts')!;
  assert.deepEqual([only.querySelector('span')!.textContent, ...only.querySelectorAll('button').map((node) => node.textContent)], ['Only Monday, 16 November:', 'Run it again', 'Dismiss it…']);
  assert.deepEqual([root(page).querySelector('.wl-table'), wl(page, 'left-out'), wl(page, 'calendar'), wl(page, 'generate')], [null, undefined, undefined, undefined]);
  assert.equal(root(page).textContent.includes('No row.'), false);

  await pick(page, NO_CALENDAR[0]);
  assert.deepEqual(card(page).slice(0, 4), ['3 days failed for one reason: no calendar today', 'Fix it, then run the days again.', 'Mon 23 Nov, Tue 24 Nov and Wed 25 Nov. Nothing is written to Jira for them yet.', 'Run all 3 again']);
  await pick(page, ALONE);
  assert.deepEqual(card(page).slice(0, 2), ['Thursday, 26 November failed: the factory is signed out of Jira.', 'Sign in once: on the factory’s machine start claude, type /mcp and choose “atlassian”. Then run the day again.']);

  // Another server is called by its name. A list without the new fields shows the saved reason.
  page.server.list = list({ open: [failedSummary(ALONE, cause('google', '…', 'claude_ai_Google_Calendar'))] });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.equal(card(page)[0], 'Thursday, 26 November failed: the factory is signed out of “claude_ai_Google_Calendar”.');
  assert.match(card(page)[1]!, /choose “claude_ai_Google_Calendar”\./);
  page.server.list = list({ open: [summary(ALONE, 'failed', 0, { failure_reason: 'exit 1' })] });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([card(page)[0], wl(page, 'run')!.disabled], ['Thursday, 26 November failed: The command exited with code 1.', false]);
});

test('worklog client: Run all sends one request with the days; the day at work says generating in its place, the others wait their turn, and every button that starts a run is off until the server says that no day waits', async () => {
  const page = await openFailed();
  await pick(page, SIGNED_OUT[1]);
  wl(page, 'run-all')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map(({ path, body }) => [path, JSON.parse(body!)]), [['api/worklog/run', { dates: SIGNED_OUT }]]);
  assert.deepEqual([wl(page, 'run-all')!.textContent, ...disabled(page, 'run-all', 'dismiss-all', 'run', 'dismiss')], ['Starting…', true, true, true, true]);
  page.server.list = failedList([SIGNED_OUT[0]], { running: { date: SIGNED_OUT[0], started_at: '2026-11-27T08:00:00.000Z' }, waiting: SIGNED_OUT.slice(1) });
  posts(page)[0]!.respond(200, ok({ date: SIGNED_OUT[0], state: 'proposing' }));
  await page.flush();
  const atWork = ['11-16 generating', '11-17 waits its turn', '11-18 waits its turn', '11-19 waits its turn', '11-20 waits its turn', '11-23 failed', '11-24 failed', '11-25 failed', '11-26 failed'];
  assert.deepEqual(chips(page), atWork);
  assert.deepEqual([wl(page, 'day:2026-11-16')!.querySelector('.wl-total'), page.$('worklog-count').textContent, wl(page, `day:${SIGNED_OUT[1]}`)!.getAttribute('aria-current')], [null, '(8)', 'true']);
  // Both groups: no run starts, and what waits can be dismissed.
  assert.deepEqual([card(page)[0]!.slice(0, 6), ...disabled(page, 'run-all', 'run', 'dismiss-all', 'dismiss')], ['4 days', true, true, false, false]);
  await pick(page, NO_CALENDAR[0]);
  assert.deepEqual(disabled(page, 'run-all', 'run', 'dismiss-all', 'dismiss'), [true, true, false, false]);

  // Left and opened again: the same, from the server.
  page.location.hash = '#digest';
  page.window.dispatch('hashchange');
  await page.flush();
  page.location.hash = '#worklog';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([chips(page), wl(page, 'run-all')!.disabled], [atWork, true]);

  // Between two days nothing is at work, and a day still waits.
  page.server.list = failedList([SIGNED_OUT[0]], { waiting: [SIGNED_OUT[4]] });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([chips(page)[3], ...disabled(page, 'run-all', 'run')], ['11-20 waits its turn', true, true]);
  page.server.list = failedList([SIGNED_OUT[0]]);
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual(disabled(page, 'run-all', 'run'), [false, false]);

  // A refusal says why, and the days can be sent again.
  wl(page, 'run-all')!.click();
  await page.flush();
  posts(page).at(-1)!.respond(409, { ok: false, error: { code: 'run_busy', message: 'One run at a time.' } });
  await page.flush();
  assert.deepEqual([root(page).querySelector('.wl-day [role="alert"]')!.textContent, wl(page, 'run-all')!.disabled], ['run_busy: One run at a time.', false]);
});

test('worklog client: Dismiss all asks once for the reason and sends one request after the other for the days that the card had; a day that is no longer failed stays and is named with the reason; Escape sends nothing', async () => {
  const page = await openFailed();
  wl(page, 'dismiss-all')!.click();
  await page.flush();
  assert.equal(page.document.activeElement, wl(page, 'reason:vacation'));
  assert.match(root(page).querySelector('.wl-confirm')!.textContent, /^Dismiss these 5 days\?Mon 16 Nov, Tue 17 Nov, Wed 18 Nov, Thu 19 Nov and Fri 20 Nov Vacation or sick day Logged by hand OtherNothing is written to Jira\.Dismiss 5 daysCancel$/);
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).querySelector('.wl-confirm'), posts(page).length, page.document.activeElement === wl(page, 'dismiss-all'), root(page).hidden], [null, 0, true, false]);

  wl(page, 'dismiss-all')!.click();
  const byHand = wl(page, 'reason:by_hand')!;
  byHand.checked = true;
  byHand.dispatch('change');
  // A sixth day gets the cause while the question is open.
  const sixth = failedList();
  sixth.open.push(failedSummary('2026-11-27', JIRA));
  page.server.list = sixth;
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([card(page)[0]!.slice(0, 6), wl(page, 'reason:by_hand')!.checked, wl(page, 'dismiss-ok')!.textContent], ['6 days', true, 'Dismiss 5 days']);

  wl(page, 'dismiss-ok')!.click();
  await page.flush();
  for (const [index, date] of SIGNED_OUT.entries()) {
    assert.equal(posts(page).length, index + 1, 'one request at a time');
    const { path, body } = posts(page)[index]!;
    assert.deepEqual([path, JSON.parse(body!)], [`api/worklog/${date}/dismiss`, { reason: 'by_hand', failed: true }]);
    // What was sent is not taken back, so the question stays until the last answer.
    page.key('Escape');
    assert.deepEqual([root(page).querySelector('.wl-confirm') !== null, ...disabled(page, 'dismiss-ok', 'confirm-cancel', 'dismiss-all', 'run-all')], [true, true, true, true, true]);
    if (index === 4) {
      page.server.list = list({ open: [summary(SIGNED_OUT[1], 'pending', 60), ...sixth.open.slice(5)], history: [] });
    }
    if (index === 1) {
      posts(page)[index]!.respond(409, { ok: false, error: { code: 'day_not_open', message: `The worklog of ${date} is pending.` } });
    } else {
      posts(page)[index]!.respond(200, ok(failedDay(date, { state: 'dismissed', dismiss_reason: 'by_hand' })));
    }
    await page.flush();
  }
  assert.equal(posts(page).length, 5);
  assert.equal(root(page).querySelector('.wl-confirm'), null);
  assert.equal(root(page).querySelector('.wl-day [role="alert"]')!.textContent, 'One day was not dismissed. Tue 17 Nov: day_not_open: The worklog of 2026-11-17 is pending.');
  assert.equal(wl(page, `day:${SIGNED_OUT[1]}`)!.getAttribute('aria-current'), 'true');
  assert.deepEqual(chips(page).slice(0, 2), ['11-17 waiting', '11-23 failed']);
});

test('worklog client: Dismiss it of a day that waits its turn takes only the failed day: once it has run, the request is refused, the proposal stays for approval, and its question is gone', async () => {
  const [first, second] = SIGNED_OUT;
  const event = async (page: Page): Promise<void> => {
    page.streams.at(-1)!.emit('workspaces', WORKSPACES);
    await page.flush();
  };
  const waits = failedList([first], { running: { date: first, started_at: '2026-11-27T08:00:00.000Z' }, waiting: SIGNED_OUT.slice(1) });
  const ran = failedList([first, second]);
  ran.open.unshift(summary(second, 'pending', 180));
  for (const sent of [true, false]) {
    const page = await openFailed();
    page.server.list = waits;
    await event(page);
    await pick(page, second);
    wl(page, 'dismiss')!.click();
    await page.flush();
    assert.equal(page.document.activeElement, wl(page, 'reason:vacation'));
    if (sent) {
      wl(page, 'dismiss-ok')!.click();
      await page.flush();
      const [request] = posts(page);
      assert.deepEqual([request!.path, JSON.parse(request!.body!)], [`api/worklog/${second}/dismiss`, { reason: 'vacation', failed: true }]);
      page.server.list = ran;
      page.server.days.set(second, day(second));
      request!.respond(409, { ok: false, error: { code: 'day_not_open', message: `The worklog of ${second} is pending.` } });
      await page.flush();
      assert.equal(root(page).querySelector('.wl-day [role="alert"]')!.textContent, `day_not_open: The worklog of ${second} is pending.`);
    } else {
      // The day is at work, then waits for approval, while the question is open.
      page.server.list = failedList([second], { running: { date: second, started_at: '2026-11-27T08:01:00.000Z' }, waiting: SIGNED_OUT.slice(2) });
      page.server.days.set(second, day(second, { state: 'proposing' }));
      await event(page);
      assert.deepEqual([root(page).querySelector('.wl-confirm'), page.document.activeElement === wl(page, `day:${second}`)], [null, true]);
      page.server.list = ran;
      page.server.days.set(second, day(second));
      await event(page);
      assert.equal(posts(page).length, 0);
    }
    assert.deepEqual([root(page).querySelector('.wl-confirm'), root(page).querySelector('.wl-dayhead .wl-chip')!.textContent, ...disabled(page, 'approve', 'dismiss')], [null, 'waiting', false, false]);

    // Asked about the day that waits for approval, the dismissal takes that one.
    wl(page, 'dismiss')!.click();
    await event(page);
    wl(page, 'dismiss-ok')!.click();
    await page.flush();
    assert.deepEqual(JSON.parse(posts(page).at(-1)!.body!), { reason: 'vacation' });
  }
});

test('worklog client: a workspaces event reads the list and the day again, unless a save is pending; with none pending the server\'s rows win', async () => {
  const page = await openPage('#worklog');
  const [lists, days] = [gets(page, 'api/worklog'), gets(page, 'api/worklog/2026-11-24')];
  const changed = day();
  (changed.rows[0] as Row).comment = 'Changed in the CLI';
  page.server.days.set('2026-11-24', changed);
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([gets(page, 'api/worklog') - lists, gets(page, 'api/worklog/2026-11-24') - days, wl(page, 'r:r1:comment')!.value], [1, 1, 'Changed in the CLI']);
  type(page, 'r:r1:comment', 'Mine');
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([gets(page, 'api/worklog') - lists, gets(page, 'api/worklog/2026-11-24') - days, wl(page, 'r:r1:comment')!.value], [2, 1, 'Mine']);
  // Switching day sends the pending save first.
  wl(page, 'day:2026-11-26')!.click();
  await page.flush();
  assert.equal(JSON.parse(posts(page, 'api/worklog/2026-11-24/rows')[0]!.body!).rows[0].comment, 'Mine');
});

test('worklog client: the page Worklog settings shows the list\'s values; Save posts on, the hours a day and a changed command; the command is read only on the remote port and until api/jobs says which port it is; the command\'s problem shows under the switch', async () => {
  const page = await openPage('');
  // The link to the guide the dashboard serves (src/dashboard.ts WORKLOG_GUIDE).
  assert.deepEqual([page.$('worklog-guide').getAttribute('href'), page.$('worklog-guide').getAttribute('target')], ['docs/guide/worklog.md', '_blank']);
  page.$('worklog-hours').value = '7h 30m';
  page.$('worklog-hours').dispatch('input');
  page.$('worklog-command').value = '/opt/worklog/other.sh';
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  const [save] = posts(page, 'api/worklog/settings');
  // Only what changed: the switch, unchanged, is not sent (turning it on again would be refused while the command is missing).
  assert.deepEqual(JSON.parse(save!.body!), { day_minutes: 450, command: '/opt/worklog/other.sh' });
  const stored = { ...SETTINGS, day_minutes: 450, command: '/opt/worklog/other.sh' };
  page.server.list = list({ settings: stored });
  save!.respond(200, ok(stored));
  await page.flush();
  assert.equal(page.$('worklog-status').textContent, 'Saved: the worklog is on, 7h 30m a day.');
  // Hours a day out of range: refused in the page, nothing sent.
  page.$('worklog-hours').value = '30m';
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  assert.equal(posts(page, 'api/worklog/settings').length, 1);
  assert.match(page.$('worklog-status').textContent, /from 1h to 12h/);
  // Nothing changed: nothing sent.
  page.$('worklog-hours').value = '7h 30m';
  page.$('worklog-command').value = '/opt/worklog/other.sh';
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  assert.deepEqual([posts(page, 'api/worklog/settings').length, page.$('worklog-status').textContent], [1, 'Nothing changed.']);
  // A refusal is shown as the API gives it.
  page.$('worklog-hours').value = '8h';
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  posts(page, 'api/worklog/settings')[1]!.respond(409, { ok: false, error: { code: 'worklog_command_missing', message: 'The command does not exist.' } });
  await page.flush();
  assert.equal(page.$('worklog-status').textContent, 'worklog_command_missing: The command does not exist.');

  const remote = await openPage('', { list: list({ settings: { ...SETTINGS, on: false, command_ok: false, command_problem: 'The command does not exist.' } }), days: new Map() }, true);
  assert.deepEqual([remote.$('worklog-command').disabled, remote.$('worklog-command-remote').hidden, remote.$('worklog-on').disabled], [true, false, false]);
  assert.match(remote.$('worklog-problem').textContent, /^The command does not exist\./);
  remote.$('worklog-on').checked = true;
  remote.$('worklog-command').value = '/elsewhere.sh';
  remote.$('worklog-form').dispatch('submit');
  await remote.flush();
  assert.deepEqual(JSON.parse(posts(remote, 'api/worklog/settings')[0]!.body!), { on: true });

  // The worklog read before api/jobs says which port the page uses: the command is not editable,
  // nor sent, until then; the answer of api/jobs enables it only on this machine.
  for (const port of [true, false]) {
    const early = await loadPage(STATIC_DIR, (path) => (path === 'api/worklog' ? list() : undefined));
    // As the page arrives, before any read: the section's controls are off.
    assert.deepEqual(['worklog-on', 'worklog-command', 'worklog-hours', 'worklog-save'].map((id) => early.$(id).disabled), [true, true, true, true]);
    early.document.dispatch('DOMContentLoaded');
    await early.flush();
    assert.deepEqual([early.$('worklog-command').value, early.$('worklog-command').disabled, early.$('worklog-on').disabled], ['/opt/worklog/propose.sh', true, false]);
    early.$('worklog-command').value = '/opt/worklog/other.sh';
    early.$('worklog-hours').value = '7h';
    early.$('worklog-form').dispatch('submit');
    await early.flush();
    assert.deepEqual(JSON.parse(posts(early, 'api/worklog/settings')[0]!.body!), { day_minutes: 420 });
    posts(early, 'api/worklog/settings')[0]!.respond(200, ok({ ...SETTINGS, day_minutes: 420 }));
    await early.flush();
    assert.equal(early.$('worklog-command').disabled, true);
    early.requests.find((request) => request.path === 'api/jobs')!.respond(200, { jobs: [], remote: port });
    await early.flush();
    assert.deepEqual([early.$('worklog-command').disabled, early.$('worklog-command-remote').hidden], [port, !port], `remote: ${port}`);
  }
});

test('worklog client: Worklog settings says that it loads, what could not be read and that the worklog is off; without settings the controls are off, and a later failed read leaves the last ones', async () => {
  const page = await openPage('#settings/worklog', { list: undefined as unknown as Record<string, unknown>, days: new Map() });
  const shown = (): unknown[] => [page.$('worklog-read').hidden ? '' : page.$('worklog-read').textContent, page.$('worklog-hours').value, ...['worklog-on', 'worklog-hours', 'worklog-save'].map((id) => page.$(id).disabled)];
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/worklog');
  assert.deepEqual(shown(), ['Loading worklog settings…', '', true, true, true]);
  reads().at(-1)!.respond(500, '');
  await page.flush();
  assert.deepEqual(shown(), ['The worklog could not be read (api/worklog: HTTP 500). Its settings come with it. Reload the page to read them again.', '', true, true, true]);
  // Each event of the workspaces reads the worklog again.
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  reads().at(-1)!.respond(200, list({ settings: { ...SETTINGS, on: false } }));
  await page.flush();
  assert.deepEqual(shown(), ['The worklog is off. To turn it on, check On and press Save.', '8h', false, false, false]);
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  reads().at(-1)!.fail('cut');
  await page.flush();
  assert.deepEqual(shown(), ['The worklog could not be read (cut). The form keeps the last settings that were read. Reload the page to read them again.', '8h', false, false, false]);
});

test('worklog client: Worklog settings ask before they are left while Save would send something or refuse; the same hours written another way, a value typed back and saved ones ask nothing; Keep editing keeps the draft and its place, Discard brings the saved values', async () => {
  const page = await openPage('#settings/worklog');
  const fill = (id: string, value: string): void => {
    page.$(id).focus();
    page.$(id).value = value;
    page.$(id).dispatch('input');
  };
  const check = (on: boolean): void => {
    page.$('worklog-on').checked = on;
    page.$('worklog-on').dispatch('change');
  };
  // Whether leaving asks; what asks is kept.
  const asks = async (): Promise<boolean> => {
    const reload = page.window.dispatch('beforeunload', {}).returnValue;
    page.$('open-stats').click();
    const stands = !page.$('nt-discard').hidden;
    assert.equal(reload, stands ? '' : undefined, 'a reload asks the same');
    if (stands) {
      assert.equal(page.$('nt-discard-title').textContent, 'Discard unsaved settings?');
      page.$('nt-keep').click();
      assert.deepEqual([page.location.hash, page.$('set-worklog').hidden, page.document.activeElement], ['#settings/worklog', false, page.$('open-stats')]);
    } else {
      assert.equal(page.location.hash, '#stats');
      page.location.hash = '#settings/worklog';
      page.window.dispatch('hashchange');
      await page.flush();
    }
    return stands;
  };
  assert.equal(await asks(), false, 'untouched');
  for (const same of ['480m', ' 8h ', '7h 60m']) {
    fill('worklog-hours', same);
    assert.equal(await asks(), false, same);
  }
  for (const other of ['7h', '30m', 'a day', '']) {
    fill('worklog-hours', other);
    assert.deepEqual([await asks(), page.$('worklog-hours').value], [true, other], other);
  }
  fill('worklog-hours', '8h');
  assert.equal(await asks(), false, 'typed back');
  check(false);
  assert.equal(await asks(), true);
  check(true);
  assert.equal(await asks(), false, 'switched back');
  fill('worklog-command', '/opt/worklog/other.sh');
  assert.equal(await asks(), true);
  // The list read again under a draft leaves it; under an untouched form it fills it.
  await relist(page, []);
  assert.equal(page.$('worklog-command').value, '/opt/worklog/other.sh');
  // Discard: the saved values, and the page asked for.
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('worklog-command').value], ['#stats', '/opt/worklog/propose.sh']);
  page.location.hash = '#settings/worklog';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.equal(await asks(), false, 'discarded');
  page.server.list = list({ settings: { ...SETTINGS, day_minutes: 420 } });
  page.streams.at(-1)!.emit('workspaces', WORKSPACES);
  await page.flush();
  assert.deepEqual([page.$('worklog-hours').value, await asks()], ['7h', false]);
  // A refused Save keeps the draft; a Save that answers after Discard changes what is saved alone.
  fill('worklog-hours', '6h');
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  posts(page, 'api/worklog/settings')[0]!.respond(409, { ok: false, error: { code: 'refused', message: 'No.' } });
  await page.flush();
  assert.deepEqual([page.$('worklog-hours').value, page.$('worklog-status').textContent, await asks()], ['6h', 'refused: No.', true]);
  page.$('worklog-form').dispatch('submit');
  await page.flush();
  page.$('open-stats').click();
  page.$('nt-discard-ok').click();
  await page.flush();
  assert.equal(page.$('worklog-hours').value, '7h');
  page.server.list = list({ settings: { ...SETTINGS, day_minutes: 360 } });
  posts(page, 'api/worklog/settings')[1]!.respond(200, ok({ ...SETTINGS, day_minutes: 360 }));
  await page.flush();
  page.location.hash = '#settings/worklog';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([page.$('worklog-hours').value, page.$('worklog-status').textContent, await asks()], ['6h', '', false]);
});

// The answer comes at once, or after the list was read again with the values from before or after the save.
for (const { name, during } of [{ name: 'the answer alone', during: null }, { name: 'a list with the old values before the answer', during: 480 }, { name: 'a list with the saved values before the answer', during: 420 }]) {
  test(`worklog client: Worklog settings, ${name}: what is typed while a Save is out stays, a value typed back and a draft begun after Discard included; it compares with what was saved, which Discard brings`, async () => {
    for (const { later, discard } of [{ later: '6h', discard: false }, { later: '8h', discard: false }, { later: '6h', discard: true }]) {
      const page = await openPage('#settings/worklog');
      const hours = page.$('worklog-hours');
      const fill = (value: string): void => {
        hours.focus();
        hours.value = value;
        hours.dispatch('input');
      };
      const leave = (): boolean => {
        page.$('open-stats').click();
        return !page.$('nt-discard').hidden;
      };
      const reopen = async (): Promise<void> => {
        page.location.hash = '#settings/worklog';
        page.window.dispatch('hashchange');
        await page.flush();
      };
      const saves = (): unknown[] => posts(page, 'api/worklog/settings').map((request) => JSON.parse(request.body!));
      const at = `${later}, discard: ${discard}`;
      fill('7h');
      page.$('worklog-form').dispatch('submit');
      if (discard) {
        assert.equal(leave(), true, at);
        page.$('nt-discard-ok').click();
        await reopen();
        assert.equal(hours.value, '8h', at);
      }
      // Typed before anything else reaches the page.
      assert.equal(hours.disabled, false, at);
      fill(later);
      if (during !== null) {
        page.server.list = list({ settings: { ...SETTINGS, day_minutes: during } });
        page.streams.at(-1)!.emit('workspaces', WORKSPACES);
        await page.flush();
        assert.deepEqual([hours.value, hours.disabled, page.document.activeElement === hours], [later, false, true], at);
      }
      // A second Save waits for the first one's answer.
      page.$('worklog-form').dispatch('submit');
      await page.flush();
      assert.deepEqual(saves(), [{ day_minutes: 420 }], at);
      const saved = { ...SETTINGS, day_minutes: 420 };
      page.server.list = list({ settings: saved });
      posts(page, 'api/worklog/settings')[0]!.respond(200, ok(saved));
      await page.flush();
      assert.deepEqual([hours.value, page.$('worklog-status').textContent, page.$('menu-worklog').textContent, page.$('worklog-save').disabled], [later, discard ? '' : 'Saved: the worklog is on, 7h a day.', 'On, 7h a day', false], at);
      // It is a change against the saved value: leaving asks, and what was saved is clean.
      assert.equal(leave(), true, at);
      page.$('nt-keep').click();
      fill('420m');
      assert.equal(leave(), false, at);
      await reopen();
      fill(later);
      page.$('worklog-form').dispatch('submit');
      await page.flush();
      assert.deepEqual(saves()[1], { day_minutes: later === '6h' ? 360 : 480 }, at);
      posts(page, 'api/worklog/settings')[1]!.respond(409, { ok: false, error: { code: 'refused', message: 'No.' } });
      await page.flush();
      assert.equal(leave(), true, at);
      page.$('nt-discard-ok').click();
      await reopen();
      assert.equal(hours.value, '7h', at);
    }
  });
}
