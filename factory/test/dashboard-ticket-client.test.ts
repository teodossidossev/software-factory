// The page of a plan in static/ticket-page.js, run under node:vm against the fake page of
// test/support/fake-dom.ts: the header (Board › key, the title, Start now…, the state, Ticket ▾),
// its four steps with the queue's position and button in Waiting, the points and the workspace, the
// next step of a draft with its save, check and read, the Plan check with its verdict, numbered
// findings and folds, the Planning block, Details (files by folder, Lands after, Needed by, History,
// rounds), Preview | Edit with the Markdown preview (DOM nodes, only http(s) links), Save with the
// version read and the conflict's Reload, Ctrl+S, Start with its confirmation and the move to the
// job, the hash and Escape, a ticket that is gone, and no inline style or prototype-only part; the
// Screenshots card: thumbnails and their dialog, choose a file, paste, drop, × and Copy image.
// Script checks, not browser acceptance: the manual steps are in factory/README.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completeTaskContent, DRAFT_MARKER, draftContent, OLD_DRAFT_MARKER } from '../src/task-file.js';
import { CANVAS_PNG, type FakeClipboard, type FakeClipboardItem, type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';
const SHA = 'a'.repeat(64);
const URL_PREFIX = 'https://chatgpt.com/?q=';
const DROP_TEXT = 'Paste with Ctrl+V, drop one here, or choose a file';
const IMAGE_LIMITS = 'PNG, JPEG, WebP or GIF, at most 5 MB each and 10 for a ticket.';

const summary = (extra: Record<string, unknown> = {}) => ({ state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked', ...extra });

function ticket(name: string, extra: Record<string, unknown> = {}) {
  return {
    workspace: 'app', ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, owner: 'chatgpt', job: null, lands_after: [], attachments: [],
    conversation: { message: `Plan ${name}.`, url: `${URL_PREFIX}${encodeURIComponent(`Plan ${name}.`)}` }, check: summary(), ...extra,
  };
}

const TEXT = '---\nticket: T-1\ntitle: Ticket T-1\nbase: feature/x\nscope: [src/**, package.json]\nmay_touch: [package.json]\n---\n\n# T-1: Ticket T-1\n\nDo **it**.\n';

// A task in extra names only what differs from the saved plan.
function payload(row: ReturnType<typeof ticket>, { task, ...extra }: Record<string, unknown> = {}) {
  return {
    ticket: row, task: { text: TEXT, sha256: SHA, mtime: '2026-11-05T10:00:00.000Z', jira_source: null, ...(task as Record<string, unknown> | undefined) }, check_automatic: true,
    plan: { starts_from: 'feature/x', files: [{ path: 'src/**', sensitive: false }, { path: 'package.json', sensitive: true }], scoped: true, waits_for: [], size: 'complex', kind: 'change', points: 8 },
    check: { check: null, stale: false, running: false, current_sha256: SHA },
    history: [
      { ts: '2026-11-05T10:00:00.000Z', kind: 'edited', by: 'you', text: 'Edited by you' },
      { ts: '2026-11-04T09:00:00.000Z', kind: 'written', by: 'context_owner', text: 'Plan written by the planner' },
      { ts: null, kind: 'note', by: null, text: 'Older steps were not recorded; they are known only from checks and jobs.' },
    ],
    check_rounds: 0, check_usd: 0, check_usd_complete: true, check_round_list: [], queue: null, ...extra,
  };
}

function job(name: string, state: string) {
  return {
    workspace: 'app', ticket: name, branch: `${name}-x`, base: 'main', state, iteration: 0, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${name}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${name}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

// A run queue of the tickets payload.
const QUEUE = (queuedTotal: number) => ({ max_running: 3, running: 1, queued_total: queuedTotal, held: false, hold_reason: null, next: null, on_limit: 'resume-then-queue', limit_hold: null, manual_hold: false });
// A queued row's fields: its global position and enqueue time.
const queued = (position: number, at = '2026-11-05T14:01:00.000Z') => ({ queue_position: position, queue_queued_at: at, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null });

// The board with the tickets, then the ticket's page opened by the hash and answered with data;
// queue: the tickets payload's run queue (null: none).
async function openTicketPage(rows: ReturnType<typeof ticket>[], data: unknown, jobs: unknown[] = [], clipboard?: FakeClipboard, queue: unknown = null): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined), clipboard);
  page.location.hash = `#app/${rows[0]!.ticket}/ticket`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null, handoff: null, color: 'teal' }] });
  stream.emit('tickets', { tickets: rows, archived: [], queue });
  await page.flush();
  const read = page.requests.find((request) => request.path === `api/tickets/app/${rows[0]!.ticket}/page`)!;
  read.respond(200, data);
  await page.flush();
  return page;
}

const root = (page: Page): FakeElement => page.$('ticket');
const head = (page: Page): FakeElement => root(page).querySelector('header.jhead')!;
const cardOf = (page: Page, title: RegExp): FakeElement => root(page).querySelectorAll('.card2').find((box) => title.test(box.querySelector('h3')?.textContent ?? ''))!;
const action = (page: Page, name: string): FakeElement => root(page).querySelectorAll('button').find((node) => node.dataset.tk === name)!;
const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const hint = (box: FakeElement): string | undefined => box.children.find((child) => (child as FakeElement).className === 'hint')?.textContent;
const details = (page: Page): FakeElement => root(page).querySelector('.tk-details')!;
const section = (page: Page, title: string): FakeElement => details(page).querySelectorAll('.tk-sec').find((box) => box.querySelector('b')!.textContent === title)!;
const historyItems = (page: Page): string[] => section(page, 'History').querySelectorAll('ul.hist li').map((item) => item.textContent);
const stages = (page: Page): string[][] => head(page).querySelectorAll('.tk-stages li').map((item) => [item.querySelector('b')!.textContent, item.querySelector('span')!.textContent]);
const facts = (page: Page): string[] => head(page).querySelector('.t2')!.children.map((child) => child.textContent);
const stateWords = (page: Page): string[] => head(page).querySelectorAll('.tk-state').map((node) => node.textContent);
const waitingButtons = (page: Page): string[] => head(page).querySelectorAll('.tk-stages li')[2]!.querySelectorAll('button').map((node) => node.textContent);
const menuItems = (page: Page): FakeElement[] => head(page).querySelectorAll('.tk-menu [role=menuitem]');

test('ticket client (SF-427): the header (Board › key, the title, Start now…, Ticket ▾, the points and the workspace), the four steps with the dependencies\' destinations, and the folded Details: size, kind, points, files by folder with the lock, Lands after, History', async () => {
  const lands = [
    { workspace: 'app', ticket: 'T-2', state: 'merged' }, { workspace: 'app', ticket: 'T-3', state: 'pushed' }, { workspace: 'app', ticket: 'T-4', state: 'running' },
    { workspace: 'app', ticket: 'T-5', state: 'planned' }, { workspace: 'app', ticket: 'T-6', state: 'missing' }, { workspace: 'web', ticket: 'W-1', state: 'planned' },
  ];
  const row = ticket('T-1', { lands_after: lands });
  const waits = [
    { ticket: 'T-2', state: 'merged', merged: true }, { ticket: 'T-3', state: 'pushed', merged: false }, { ticket: 'T-4', state: 'running', merged: false },
    { ticket: 'T-5', state: 'planned', merged: false }, { ticket: 'T-6', state: 'missing', merged: false }, { ticket: 'web/W-1', state: 'planned', merged: false },
  ];
  // T-5 is planned on the board and T-4 runs as a job: their names link to them; the others are text.
  const page = await openTicketPage([row, ticket('T-5')], payload(row, { plan: { ...payload(row).plan, waits_for: waits } }), [job('T-4', 'working')]);
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('drawer').hidden], [false, true, true]);
  // The header: Board › key, the title without the key, Start now… and Ticket ▾; no state without a queue.
  assert.equal(head(page).querySelector('.crumbs')!.textContent, 'Board›T-1');
  assert.equal(head(page).querySelector('[data-back]')!.getAttribute('title'), 'Back to the board (Esc)');
  assert.equal(head(page).querySelector('.t1')!.textContent, 'Ticket T-1');
  assert.deepEqual(head(page).querySelector('.tools')!.querySelectorAll('button').map((node) => node.textContent), ['Start now…', 'Ticket ▾', 'Archive…']);
  assert.deepEqual([stateWords(page), head(page).querySelector('.dot')], [[], null]);
  // Below the steps: the saved points and the workspace, and no second state.
  assert.deepEqual(facts(page), ['8 points', 'app']);
  // The steps: Draft (the plan's time, its versions), Checked, Waiting (no run queue), Working.
  assert.deepEqual(stages(page), [
    ['Draft', 'last edit Nov 5, 12:00 · 2 versions'], ['Checked', 'not checked yet'], ['Waiting', 'No run queue.'], ['Working', 'starts after T-3, T-4, T-5, T-6, web/W-1 land'],
  ]);
  const job4 = head(page).querySelectorAll('.tk-stages a').map((link) => [link.textContent, link.href]);
  assert.deepEqual(job4, [['T-4', '#app/T-4'], ['T-5', '#app/T-5/ticket']]);
  assert.doesNotMatch(root(page).textContent, /in the queue|Add to queue|Remove from queue/);

  // Details: folded; size, kind and points; Starts from; files by folder; Lands after with the same targets; History.
  const fold = details(page).querySelector('[data-tk="fold:details"]')!;
  assert.deepEqual([fold.textContent, fold.getAttribute('aria-expanded'), details(page).querySelector('.tk-fold-body')!.hidden], ['▸ Details', 'false', true]);
  fold.click();
  assert.deepEqual([details(page).querySelector('[data-tk="fold:details"]')!.getAttribute('aria-expanded'), details(page).querySelector('.tk-fold-body')!.hidden], ['true', false]);
  assert.equal(details(page).querySelector('.tk-fold-body > .fs13')!.textContent, 'Size: complex · Kind: change · 8 points');
  assert.equal(section(page, 'Starts from').querySelector('.mono')!.textContent, 'feature/x');
  const files = section(page, 'Files it will change');
  assert.deepEqual(files.querySelectorAll('.tk-folders > li').map((group) => [group.children[0]!.textContent, group.querySelectorAll('ul.flist li').map((item) => item.textContent)]), [
    ['src/', ['**']], ['top level', ['package.json🔒']],
  ]);
  assert.equal(files.querySelector('.lock')!.getAttribute('title'), 'Sensitive file, on the list on purpose');
  assert.deepEqual(files.querySelectorAll('.muted.fs12').map((node) => node.textContent).slice(-2), [
    'A change to a file outside this list needs your OK before it can ship.', '🔒 marks a sensitive file (build, CI, packages, credentials) the ticket is allowed to change.',
  ]);
  assert.deepEqual(section(page, 'Lands after').querySelectorAll('.dep').map((dep) => dep.children.map((child) => child.textContent)), [
    ['✓', 'T-2', 'merged'], ['◷', 'T-3', 'pushed, not merged yet'], ['◷', 'T-4', 'running'], ['◷', 'T-5', 'planned, not started'], ['◷', 'T-6', 'unknown ticket'], ['◷', 'web/W-1', 'planned, not started'],
  ]);
  assert.deepEqual(historyItems(page), ['Nov 5, 12:00Edited by you', 'Nov 4, 11:00Plan written by the planner', 'Older steps were not recorded; they are known only from checks and jobs.']);
  // No raw front-matter name is a label.
  for (const raw of ['scope', 'may_touch', 'lands_after', 'Front matter', 'Task check']) {
    assert.ok(!root(page).querySelectorAll('h3, b').some((node) => node.textContent.startsWith(raw)), raw);
  }
  // The Screenshots card without screenshots has its one chooser and the limits alone.
  assert.equal(cardOf(page, /^Screenshots$/).textContent, `Screenshots${DROP_TEXT}${IMAGE_LIMITS}`);
  // Folds stay as the user left them across redraws.
  page.streams.at(-1)!.emit('tickets', { tickets: [row, ticket('T-5')], archived: [], queue: null, changed: [{ workspace: 'app', ticket: 'T-5' }] });
  await page.flush();
  assert.equal(details(page).querySelector('.tk-fold-body')!.hidden, false);
});

test('ticket client: a ticket it lands after that completed without a change counts as a merged one: nothing in the step Working, alone or beside an open one; Details has the check mark, the words and the link to its job while there is one; a live update to a running one brings the words and the mark of that state', async () => {
  const on = (name: string, state: string, workspace = 'app') => ({ workspace, ticket: name, state });
  const row = (...lands: Array<ReturnType<typeof on>>) => ticket('T-1', { lands_after: lands });
  const working = (page: Page): string => stages(page).find(([name]) => name === 'Working')![1]!;
  const links = (page: Page): Array<[string, string, string | null]> => section(page, 'Lands after').querySelectorAll('a').map((link) => [link.textContent, link.href, link.getAttribute('title')]);
  const marks = (page: Page): string[][] => section(page, 'Lands after').querySelectorAll('.dep').map((dep) => dep.children.flatMap((child, index) => (index === 0 ? [(child as FakeElement).className, child.textContent] : [child.textContent])));

  // The only one: nothing is open. In Details, once opened, its name leads to its job.
  const alone = row(on('T-2', 'completed'));
  const page = await openTicketPage([alone], payload(alone), [job('T-2', 'completed')]);
  details(page).querySelector('[data-tk="fold:details"]')!.click();
  assert.equal(details(page).querySelector('.tk-fold-body')!.hidden, false);
  assert.equal(working(page), 'No run yet');
  assert.doesNotMatch(head(page).textContent, /T-2|completed/);
  assert.deepEqual(links(page), [['T-2', '#app/T-2', 'app/T-2: completed without a change']]);
  assert.deepEqual(marks(page), [['ok', '✓', 'T-2', 'completed without a change']]);
  const update = async (lands: Array<ReturnType<typeof on>>): Promise<void> => {
    page.streams.at(-1)!.emit('tickets', { tickets: [row(...lands)], archived: [], queue: null, changed: [on('T-9', '')] });
    await page.flush();
  };

  // A merged one beside it: still nothing is open.
  await update([on('T-3', 'merged'), on('T-2', 'completed')]);
  assert.equal(working(page), 'No run yet');
  assert.deepEqual(marks(page), [['ok', '✓', 'T-3', 'merged'],['ok', '✓', 'T-2', 'completed without a change']]);
  // Beside an open one the step names that one alone.
  await update([on('T-3', 'planned'), on('W-1', 'completed', 'web'), on('T-2', 'completed')]);
  assert.equal(working(page), 'starts after T-3 lands');
  // web/W-1 is archived and has no job on the board: its name is text.
  assert.deepEqual(links(page).map(([name]) => name), ['T-2']);
  assert.deepEqual(marks(page), [['wait', '◷', 'T-3', 'planned, not started'], ['ok', '✓', 'web/W-1', 'completed without a change'], ['ok', '✓', 'T-2', 'completed without a change']]);
  await update([on('W-1', 'completed', 'web')]);
  assert.deepEqual([working(page), links(page)], ['No run yet', []]);
  assert.deepEqual(marks(page), [['ok', '✓', 'web/W-1', 'completed without a change']]);

  // It runs again: the words and the mark of a running ticket.
  await update([on('T-2', 'running')]);
  assert.equal(working(page),'starts after T-2 lands');
  assert.deepEqual(marks(page), [['wait', '◷', 'T-2', 'running']]);
});

test('ticket client (SF-427): one state in the header: Answer before Draft before Waiting before Not in the queue, and none without a run queue; Waiting has the global position, the enqueue time and the button of the queue; the history\'s queueing; Working has the last run; Needed by links its tickets', async () => {
  const row = ticket('T-1', { ...queued(20) });
  const history = [{ ts: '2026-11-05T13:00:00.000Z', kind: 'queued_by_itself', by: 'factory', text: 'Queued by itself' }, ...payload(row).history];
  const page = await openTicketPage([row, ticket('T-9', { lands_after: [{ workspace: 'app', ticket: 'T-1', state: 'planned' }] })], payload(row, { history }), [], undefined, QUEUE(22));
  assert.deepEqual([stateWords(page), facts(page), head(page).querySelector('.dot')], [['Waiting'], ['8 points', 'app'], null]);
  // Start now… stands before the state, and Ticket ▾ after it.
  assert.deepEqual(head(page).querySelector('.tools')!.children.map((node) => (node as FakeElement).className), ['btn primary', 'sentence tk-state', 'job-more tk-more']);
  assert.deepEqual(stages(page)[2], ['Waiting', 'Nov 5, 16:01 · 20th of 22']);
  assert.deepEqual(waitingButtons(page), ['Remove from queue…']);
  assert.deepEqual(stages(page)[3], ['Working', 'No run yet']);
  // History: the recorded queueing and the current enqueue time, newest first.
  assert.deepEqual(historyItems(page).slice(0, 3), ['Nov 5, 16:01Added to the run queue', 'Nov 5, 15:00Queued by itself', 'Nov 5, 12:00Edited by you']);
  assert.deepEqual(section(page, 'Needed by').querySelectorAll('a').map((link) => [link.textContent, link.href]), [['T-9', '#app/T-9/ticket']]);
  // Not queued, with a queue: Not in the queue; its last job ended aborted.
  const out = await openTicketPage([ticket('T-1', { ...queued(0), queue_position: null, queue_queued_at: null, job: 'aborted' })], payload(row), [], undefined, QUEUE(3));
  assert.deepEqual([stateWords(out), waitingButtons(out)], [['Not in the queue'], ['Add to queue']]);
  assert.deepEqual(stages(out).slice(2), [['Waiting', 'not in the queue'], ['Working', 'last run aborted']]);
  // A draft: its state, no Start now… and no button of the queue.
  const draft = await openTicketPage([ticket('T-1', { draft: true })], payload(ticket('T-1', { draft: true })), [], undefined, QUEUE(3));
  assert.deepEqual([stateWords(draft), waitingButtons(draft), action(draft, 'start')], [['Draft'], [], undefined]);
  assert.deepEqual(stages(draft).map(([name]) => name), ['Draft', 'Checked', 'Waiting', 'Working']);
  // A planner that waits comes first, on a queued plan and on a draft, with and without a run queue.
  const asks = { planner_waiting_since: '2026-11-05T14:00:00.000Z' };
  const cases: Array<[Record<string, unknown>, unknown, string[], string[]]> = [
    [{ ...queued(2), ...asks }, QUEUE(3), ['Answer'], ['Remove from queue…']], [{ draft: true, ...asks }, QUEUE(3), ['Answer'], []], [{ draft: true, ...asks }, null, ['Answer'], []],
    [{ draft: true }, null, ['Draft'], []], [{ ...asks }, null, ['Answer'], []], [{}, null, [], []],
  ];
  for (const [extra, queue, words, buttons] of cases) {
    const shown = await openTicketPage([ticket('T-1', extra)], payload(ticket('T-1', extra)), [], undefined, queue);
    assert.deepEqual([stateWords(shown), waitingButtons(shown)], [words, buttons], JSON.stringify([extra, queue !== null]));
  }
});

test('ticket client (SF-427): Waiting: Add to queue posts once without a confirmation; Remove from queue… asks, Cancel sends nothing, Confirm posts once, and a ticket that left the queue meanwhile sends nothing; Ticket ▾ has Archive… alone, which asks first', async () => {
  const row = ticket('T-1', { ...queued(0), queue_position: null, queue_queued_at: null });
  const page = await openTicketPage([row], payload(row), [], undefined, QUEUE(2));
  action(page, 'menu').click();
  assert.equal(head(page).querySelector('[data-tk="menu"]')!.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(menuItems(page).map((item) => item.textContent), ['Archive…']);
  assert.deepEqual(waitingButtons(page), ['Add to queue']);
  assert.equal(action(page, 'queue-add').getAttribute('title'), 'The factory starts it by itself when a slot is free, what it lands after is merged or completed without a change and its plan check is ready');
  action(page, 'queue-add').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, JSON.parse(request.body!)]), [['api/queue/add', { workspace: 'app', ticket: 'T-1' }]]);
  // The menu closed; while the add is out a second one sends nothing.
  assert.equal(head(page).querySelector('.tk-menu')!.hidden, true);
  assert.equal(action(page, 'queue-add').disabled, true);
  action(page, 'queue-add').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 3 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-1 is queued at position 3.');
  // The stream brings it queued: Remove from queue…; Escape closes the menu, the page stays.
  page.streams.at(-1)!.emit('tickets', { tickets: [{ ...row, ...queued(3) }], archived: [], queue: QUEUE(3) });
  await page.flush();
  assert.deepEqual(waitingButtons(page), ['Remove from queue…']);
  action(page, 'menu').click();
  assert.deepEqual(menuItems(page).map((item) => item.textContent), ['Archive…']);
  page.key('Escape');
  assert.deepEqual([head(page).querySelector('.tk-menu')!.hidden, root(page).hidden], [true, false]);
  action(page, 'queue-remove').click();
  assert.deepEqual([page.$('ticket-confirm').hidden, page.$('ticket-confirm-title').textContent, page.$('ticket-ok').textContent, page.document.activeElement], [false, 'Remove T-1 from the queue?', 'Remove from queue', page.$('ticket-cancel')]);
  assert.equal(page.$('ticket-confirm-text').textContent, 'The plan “Ticket T-1” of workspace app leaves the run queue: the factory does not start it by itself. The plan stays; Add to queue puts it back at the end.');
  page.$('ticket-cancel').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  action(page, 'queue-remove').click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).slice(1).map((request) => [request.path, JSON.parse(request.body!)]), [['api/queue/remove', { workspace: 'app', ticket: 'T-1' }]]);
  posts(page)[1]!.respond(200, { ok: true, result: {} });
  await page.flush();
  // Asked again, but the ticket leaves the queue (or the queue goes) before Confirm: nothing is sent.
  action(page, 'queue-remove').click();
  page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [], queue: QUEUE(2) });
  await page.flush();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.equal(page.$('toast-text').textContent, 'app/T-1 is not in the queue any more.');
  // Archive…: its confirmation, then one archive post.
  action(page, 'menu').click();
  action(page, 'archive').click();
  assert.deepEqual([page.$('ticket-confirm-title').textContent, page.$('ticket-confirm-text').textContent, page.$('ticket-ok').textContent],
    ['Archive T-1?', 'The plan moves to the archive. Board search can still find it.', 'Archive']);
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).slice(2).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/archive', '{}']]);
  // Without a run queue: no button of the queue.
  const none = await openTicketPage([row], payload(row));
  action(none, 'menu').click();
  assert.deepEqual([menuItems(none).map((item) => item.textContent), waitingButtons(none)], [['Archive…'], []]);
});

test('ticket client: without a scope "No list"; without a dependency "No dependencies."; a draft offers no start, approval or check; a plan written meanwhile shows at the next refresh', async () => {
  const row = ticket('T-1', { draft: true });
  const page = await openTicketPage([row], payload(row, { plan: { starts_from: 'main', files: [], scoped: false, waits_for: [], size: 'small', kind: 'cleanup', points: null } }));
  assert.deepEqual(['start', 'check', 'approve', 'goto-check'].map((name) => action(page, name)), [undefined, undefined, undefined, undefined]);
  assert.equal(cardOf(page, /^Plan check/), undefined);
  assert.deepEqual(facts(page), ['app']);
  // Without points (absent or not valid) the line has none.
  assert.equal(details(page).querySelector('.tk-fold-body > .fs13')!.textContent, 'Size: small · Kind: cleanup');
  const files = section(page, 'Files it will change');
  assert.deepEqual([files.querySelector('ul'), files.textContent], [null, 'Files it will changeNo list: the job may change any file, and nothing is checked.']);
  assert.equal(section(page, 'Lands after').textContent, 'Lands afterNo dependencies.');
  // The planner writes the plan meanwhile: the next tickets refresh reads the page again.
  page.streams.at(-1)!.emit('tickets', { tickets: [{ ...row, draft: false }], archived: [] });
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload({ ...row, draft: false }, {
    plan: { starts_from: 'main', files: [{ path: '.github/**', sensitive: true }], scoped: false, waits_for: [], size: 'small', kind: 'cleanup', points: null },
  }));
  await page.flush();
  assert.deepEqual([action(page, 'start').disabled, action(page, 'check').disabled, root(page).querySelector('.tk-next')], [false, false, null]);
  assert.equal(section(page, 'Lands after').textContent, 'Lands afterNo dependencies.');
  assert.match(cardOf(page, /^The plan/).querySelector('.md')!.textContent, /Do it\./);
  // Without a scope, a may_touch row's lock still says what it means.
  const sensitive = section(page, 'Files it will change');
  assert.deepEqual([sensitive.querySelectorAll('ul.flist li').map((item) => item.textContent), sensitive.querySelectorAll('.muted.fs12').map((node) => node.textContent)], [
    ['**🔒'], ['.github/', 'No list: the job may change any file, and nothing is checked.', '🔒 marks a sensitive file (build, CI, packages, credentials) the ticket is allowed to change.'],
  ]);
});

test('ticket client (SF-427): the Planning block: Claude Code\'s Plan starts the planner with an empty post; ChatGPT\'s Plan is its prefilled link, or copies a message too long for one; the first message folded; Plan with posts the owner and redraws; the policy line follows the automatic checks', async () => {
  const message = 'Use the software-factory MCP server. Call guide.';
  const row = ticket('T-1', { owner: 'claude_code', conversation: { message, url: null } });
  const page = await openTicketPage([row], payload(row));
  const planning = (): FakeElement => cardOf(page, /^Planning$/);
  const chatLinks = (): string[] => root(page).querySelectorAll('a').map((node) => node.href).filter((href) => href.startsWith(URL_PREFIX));
  // Claude Code: no ChatGPT link anywhere; nothing in the header but Start now… and Ticket ▾.
  assert.deepEqual(chatLinks(), []);
  assert.deepEqual(head(page).querySelector('.tools')!.querySelectorAll('[data-tk]').map((node) => node.textContent), ['Start now…', 'Ticket ▾', 'Archive…']);
  assert.equal(action(page, 'plan').textContent, 'Plan');
  assert.equal(planning().querySelector('p.muted')!.textContent, 'The planner\'s new version replaces this plan. The factory checks it automatically when a check is due.');
  // The first message is folded: its fold, Copy and the paste line for a Claude Code session.
  const fold = planning().querySelector('[data-tk="fold:message"]')!;
  assert.deepEqual([fold.textContent, fold.getAttribute('aria-expanded')], ['▸ First message', 'false']);
  assert.equal(planning().querySelector('pre.cm')!.textContent, message);
  assert.equal(action(page, 'copy').textContent, 'Copy');
  assert.match(planning().textContent, /Or paste it into a Claude Code session that has the software-factory MCP server/);
  // Plan: one empty POST to the planner route; Starting… meanwhile and a second click sends nothing.
  action(page, 'plan').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/planner', '{}']]);
  assert.deepEqual([action(page, 'plan').textContent, action(page, 'plan').disabled], ['Starting…', true]);
  posts(page)[0]!.respond(200, { ok: true, result: { started: false, session: { name: 'plan-T-1', started_at: '2026-11-05T10:00:00.000Z', link: 'https://claude.ai/code/session_7' } } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The planner of app/T-1 runs already.');
  // The session's valid link is the one Open the conversation.
  assert.deepEqual(planning().querySelectorAll('a').map((link) => [link.textContent, link.href]), [['Open the conversation ↗', 'https://claude.ai/code/session_7']]);
  // The switch: the owner in use is pressed and off, the other switches.
  assert.equal(planning().querySelector('.tk-owner')!.textContent, 'Plan with:ChatGPT·Claude Code');
  assert.deepEqual([action(page, 'owner-claude_code').disabled, action(page, 'owner-claude_code').getAttribute('aria-pressed'), action(page, 'owner-chatgpt').disabled], [true, 'true', false]);
  action(page, 'owner-chatgpt').click();
  await page.flush();
  assert.deepEqual(posts(page).slice(1).map((request) => [request.path, JSON.parse(request.body!)]), [['api/tickets/app/T-1/owner', { owner: 'chatgpt' }]]);
  // The answer, the ticket's row with its ChatGPT conversation, is drawn at once: Plan is its link.
  const chat = ticket('T-1');
  posts(page)[1]!.respond(200, { ok: true, result: chat });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'ChatGPT plans app/T-1 now.');
  const plan = planning().querySelector('a.btn.primary')!;
  assert.deepEqual([plan.textContent, plan.href, plan.target, plan.rel], ['Plan ↗', chat.conversation.url, '_blank', 'noopener noreferrer']);
  assert.deepEqual(chatLinks(), [chat.conversation.url]);
  // A refusal says its code; the page stays as it was.
  action(page, 'owner-claude_code').click();
  await page.flush();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'job_active', message: 'The job for app/T-1 is working; abort it first.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'job_active: The job for app/T-1 is working; abort it first.');
  assert.deepEqual(chatLinks(), [chat.conversation.url]);

  // ChatGPT with a message too long for a link: Plan copies it, opening the first message; the automatic checks off.
  const written: string[] = [];
  const clipboard: FakeClipboard = { writeText: async (text) => void written.push(text), write: async () => undefined };
  const long = ticket('T-1', { conversation: { message: 'Long.', url: null } });
  const copy = await openTicketPage([long], payload(long, { check_automatic: false }), [], clipboard);
  assert.equal(cardOf(copy, /^Planning$/).querySelector('p.muted')!.textContent, 'The planner\'s new version replaces this plan. Use Check again to check it.');
  assert.match(cardOf(copy, /^Planning$/).textContent, /The first message is too long for a link: Plan copies it/);
  action(copy, 'plan').click();
  await copy.flush();
  assert.deepEqual([written, posts(copy)], [['Long.'], []]);
  assert.equal(cardOf(copy, /^Planning$/).querySelector('[data-tk="fold:message"]')!.getAttribute('aria-expanded'), 'true');
});

test('ticket client (SF-427): Open the conversation: the planner session\'s valid link first, then the stored planning chat; a ChatGPT prefill URL or an invalid link is never it', async () => {
  const links = (page: Page): string[] => cardOf(page, /^Planning$/).querySelectorAll('a').filter((link) => link.textContent === 'Open the conversation ↗').map((link) => link.href);
  const session = (link: string | null) => ({ name: 'plan-T-1', started_at: '2026-11-05T10:00:00.000Z', link, result_of: null });
  const row = (chat: string | null) => ticket('T-1', { owner: 'claude_code', conversation: { message: 'm', url: null }, planning_chat: chat });
  const cases: Array<[string | null, string | null, string[]]> = [
    ['https://claude.ai/code/session_A', 'https://chatgpt.com/c/one', ['https://claude.ai/code/session_A']],
    ['https://claude.ai/code/x?y=1', 'https://chatgpt.com/c/one', ['https://chatgpt.com/c/one']],
    [null, 'https://claude.ai/code/session_B', ['https://claude.ai/code/session_B']],
    [null, `${URL_PREFIX}Plan`, []],
    [null, 'javascript:alert(1)', []],
    [null, null, []],
  ];
  for (const [link, chat, expected] of cases) {
    const page = await openTicketPage([row(chat)], payload(row(chat), { planner_session: link === null ? null : session(link) }));
    assert.deepEqual(links(page), expected, `${link} ${chat}`);
  }
});

const VIEW = (output: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
  stale: false, running: false, current_sha256: SHA,
  check: { workspace: 'app', ticket: 'T-1', sha256: SHA, status: output === null ? 'failed' : 'checked', error: output === null ? 'The session failed.' : null, model: 'claude-x', cost_usd: 0.48, started_at: '2026-11-05T08:00:00.000Z', ended_at: '2026-11-05T08:03:00.000Z', output },
  ...extra,
});
const FINDINGS = ['decision', 'contradiction', 'missing', 'overreach', 'unclear'].map((kind, index) => ({ kind, severity: index < 2 ? 'blocker' : index === 2 ? 'major' : 'nit', where: `w${index}`, problem: `p${index}`, expected: `e${index}` }));

test('ticket client (SF-427): the Plan check: its verdict, the count to fix and the notes, checker and time, Check again in every state; not checked, checking, ready, not ready, stale, failed; Checked in the header goes to it', async () => {
  const row = ticket('T-1');
  const states: Array<[unknown, string, string[], string, string]> = [
    [{ check: null, stale: false, running: false, current_sha256: SHA }, 'Not checked', ['Not checked yet.'], 'Check again', 'not checked yet'],
    [{ check: null, stale: false, running: true, current_sha256: SHA }, 'Checking…', ['Checking… a read-only session reads the plan and the code.'], 'Checking…', 'checking now…'],
    [VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }), 'Ready', [], 'Check again', 'Nov 5, 10:03 · ready'],
    [VIEW({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: FINDINGS }), 'Not ready', [], 'Check again', 'Nov 5, 10:03 · not ready: 3 to fix'],
    [VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }, { stale: true }), 'Ready', ['This check is stale. Check again.'], 'Check again', 'Nov 5, 10:03 · ready · stale'],
    [VIEW(null), 'Failed', ['The check failed: The session failed.'], 'Check again', 'Nov 5, 10:03 · failed: Check again'],
  ];
  for (const [view, verdict, lines, label, stage] of states) {
    const page = await openTicketPage([row], payload(row, { check: view }));
    const box = cardOf(page, /^Plan check/);
    assert.equal(box.querySelector('.tk-verdict')!.children[0]!.textContent, verdict);
    assert.deepEqual(stages(page)[1], ['Checked', stage]);
    assert.deepEqual(box.querySelectorAll('p.fs13').map((node) => node.textContent), lines, verdict);
    // The badge beside the verdict, only of a stale check.
    assert.deepEqual(box.querySelectorAll('.tk-verdict .tag').filter((node) => node.textContent === 'stale').map((node) => node.getAttribute('title')),
      (view as { stale: boolean }).stale ? ['This check read other inputs than the ones of now.'] : [], stage);
    assert.equal(action(page, 'check').textContent, label);
    assert.equal(hint(box), 'A read-only session (Claude, Codex or both, as the workspace\'s Workflow chooses) reads only this plan and the code, and says whether an Implementer could build it without making a design decision of its own. About $0.50 when Claude checks. It only advises.');
  }
  const page = await openTicketPage([row], payload(row, { check: VIEW({ paraphrase: 'Long paraphrase.', verdict: 'not_ready', files: [{ path: 'src/a.ts', action: 'create' }, { path: 'b.ts', action: 'delete' }, { path: 'src/c.ts', action: 'modify' }], findings: FINDINGS }) }));
  const box = cardOf(page, /^Plan check/);
  assert.equal(box.querySelector('.tk-verdict')!.textContent, 'Not ready3 to fix · 2 noteschecked Nov 5, 10:03 · by Claude (claude-x, effort unknown) · $0.48');
  assert.equal(head(page).querySelector('.tk-stages .step.stopped b')!.textContent, 'Checked');
  // Not queued and not ready: the check only advises.
  assert.equal(box.querySelector('.tk-acts .muted')!.textContent, 'The check only advises: Start now starts it anyway.');
  // Blockers and majors numbered with severity, kind, location, problem and expected; notes folded.
  assert.deepEqual(box.querySelectorAll('li.finding').filter((item) => item.children[0]!.textContent !== '').map((item) => item.children.slice(0, 3).map((child) => child.textContent)), [
    ['#1', 'Blocker', 'Needs a decision'], ['#2', 'Blocker', 'Contradicts itself'], ['#3', 'Major', 'Something is missing'],
  ]);
  assert.deepEqual(box.querySelector('li.finding .problem')!.textContent, 'w0p0');
  assert.equal(box.querySelector('li.finding .expected')!.textContent, 'Expected: e0');
  assert.equal(box.querySelector('.sev')!.className, 'sev sev-blocker');
  const notes = box.querySelector('[data-tk="fold:notes"]')!;
  assert.equal(notes.textContent, '▸ Notes (2)');
  assert.deepEqual(notes.parentElement!.querySelectorAll('li.finding').map((item) => item.children.slice(0, 3).map((child) => child.textContent)), [['', 'Note', 'Does more than asked'], ['', 'Note', 'Unclear']]);
  // What the check understood: folded; a click opens it.
  assert.equal(box.querySelector('[data-tk="fold:understood"]')!.textContent, '▸ What the check understood');
  action(page, 'fold:understood').click();
  assert.equal(cardOf(page, /^Plan check/).querySelector('.para')!.parentElement!.hidden, false);
  // The files the check expects: in Details, by folder, with their actions.
  assert.deepEqual(section(page, 'Files the check expects to change (3)').querySelectorAll('ul.flist li').map((item) => item.textContent), ['+ a.ts', '~ c.ts', '− b.ts']);
  // The Checked stage goes to the Plan check: Check again gets the focus.
  action(page, 'goto-check').click();
  assert.equal(page.document.activeElement, action(page, 'check'));
  // Check again: today's route, once; Checking… until the check's end comes with the stream.
  action(page, 'check').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/check', '{}']]);
  assert.deepEqual([action(page, 'check').textContent, action(page, 'check').disabled], ['Checking…', true]);
  action(page, 'check').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
});

test('ticket client: the workspace\'s steps that read the plan: their lines under the verdict, a failed one in the style of an error; what is not in the check\'s list in a fold with its count after the notes, also of a failed check; without a step the card is as it was', async () => {
  const row = ticket('T-1');
  const said = [
    { text: 'Plan security read this plan: 1 to fix. Read the plan.', failed: false }, { text: 'Plan wording read this plan: 2 comments. Read it.', failed: false },
    { text: 'Plan costs did not finish reading this plan: It reached its time limit of 10 minutes.', failed: true },
  ];
  const step = (id: string, findings: 'fix' | 'comments', found: unknown[] | null) => ({ id, findings, output: found === null ? null : { summary: 's', findings: found } });
  const own_steps = [step('plan_security', 'fix', [FINDINGS[2]]), step('plan-wording', 'comments', [FINDINGS[0], FINDINGS[3]]), step('plan_costs', 'comments', null)];
  const cardWith = async (output: Record<string, unknown> | null, view: Record<string, unknown> = {}) => {
    const base = VIEW(output, view);
    return openTicketPage([row], payload(row, { check: { ...base, check: { ...base.check, own_steps } } }));
  };
  const folds = (page: Awaited<ReturnType<typeof openTicketPage>>) => cardOf(page, /^Plan check/).querySelectorAll('[data-tk]').map((node) => node.textContent).filter((text) => /What .+ found|Notes/.test(text));

  const joined = { ...FINDINGS[2]!, problem: 'Plan security: p2' };
  const page = await cardWith({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: [FINDINGS[4], joined] }, { step_lines: said });
  const box = cardOf(page, /^Plan check/);
  const parts = box.children as FakeElement[];
  const place = parts.findIndex((child) => child.className === 'tk-verdict');
  assert.deepEqual(parts.slice(place + 1, place + 4).map((child) => [child.className, child.textContent]), [['fs13', said[0]!.text], ['fs13', said[1]!.text], ['fs13 err-text', said[2]!.text]]);
  assert.match(box.querySelector('.tk-verdict')!.textContent, /^Not ready1 to fix · 1 note/);
  // The finding of the fix step stands in the check's list, once; the comments in a fold of their own.
  assert.deepEqual(folds(page), ['▸ Notes (1)', '▸ What Plan wording found (2)']);
  const fold = box.querySelector('[data-tk="fold:step-plan-wording"]')!;
  assert.deepEqual(fold.parentElement!.querySelectorAll('li.finding').map((item) => item.querySelector('.problem')!.textContent), ['w0p0', 'w3p3']);
  assert.equal(box.querySelectorAll('li.finding').filter((item) => item.textContent.includes('p2')).length, 1);
  fold.click();
  assert.equal(cardOf(page, /^Plan check/).querySelector('[data-tk="fold:step-plan-wording"]')!.textContent, '▾ What Plan wording found (2)');

  // The check failed: the findings of each step stand in its fold.
  const failed = await cardWith(null, { step_lines: said });
  assert.deepEqual(folds(failed), ['▸ What Plan security found (1)', '▸ What Plan wording found (2)']);
  assert.deepEqual(cardOf(failed, /^Plan check/).querySelectorAll('p.fs13').map((node) => node.textContent), [...said.map(({ text }) => text), 'The check failed: The session failed.']);

  // The last check is of another version (B) than the plan as it is now (A), which has a record of its own:
  // all that A's steps found stands under their names, and B's is marked as older.
  const [onA, alsoOnA] = [{ ...FINDINGS[3]!, problem: 'on A' }, { ...FINDINGS[2]!, problem: 'to fix on A' }];
  const back = await cardWith({ paraphrase: 'p', verdict: 'ready', files: [], findings: [joined] }, { stale: true, step_lines: said, own_steps: [step('plan_security', 'fix', [alsoOnA]), step('plan-wording', 'comments', [onA])] });
  assert.deepEqual(folds(back), ['▸ What Plan security found (1)', '▸ What Plan wording found (1)', '▸ What Plan wording found in the earlier check (2)']);
  const inFold = (key: string): string[] => cardOf(back, /^Plan check/).querySelector(`[data-tk="fold:${key}"]`)!.parentElement!.querySelectorAll('li.finding .problem').map((node) => node.textContent);
  assert.deepEqual(['step-plan_security', 'step-plan-wording', 'before-plan-wording'].map(inFold), [['w2to fix on A'], ['w3on A'], ['w0p0', 'w3p3']]);
  // B's own list says so too: a step that found nothing on A may have found something on B.
  const older = await cardWith({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: [FINDINGS[4], joined] }, { stale: true, own_steps: [], step_lines: [{ text: 'Plan security read this plan and found nothing. Read it.', failed: false }] });
  assert.equal(cardOf(older, /^Plan check/).querySelector('p.muted')!.textContent, 'Found in the earlier check:');
  assert.deepEqual(folds(older), ['▸ Notes in the earlier check (1)', '▸ What Plan wording found in the earlier check (2)']);
  assert.equal(box.querySelector('p.muted'), null);
  // Edited since, without a record of its own: only what was found before.
  const edited = await cardWith({ paraphrase: 'p', verdict: 'ready', files: [], findings: [joined] }, { stale: true });
  assert.deepEqual(folds(edited), ['▸ What Plan wording found in the earlier check (2)']);

  // While it checks again the lines of before are gone, whatever the last answer held.
  const again = await cardWith({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }, { step_lines: said, running: true });
  assert.ok(!cardOf(again, /^Plan check/).textContent.includes('this plan:'));

  // Without a check the lines stand too; without the two fields there is none, and no fold.
  const unread = 'Plan security has not read this plan. It reads only with the plan check: Check again runs both.';
  const none = await openTicketPage([row], payload(row, { check: { check: null, stale: false, running: false, current_sha256: SHA, step_lines: [{ text: unread, failed: false }] } }));
  assert.deepEqual(cardOf(none, /^Plan check/).querySelectorAll('p.fs13').map((node) => node.textContent), [unread, 'Not checked yet.']);
  const plain = await openTicketPage([row], payload(row, { check: VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [FINDINGS[3]] }) }));
  assert.deepEqual([folds(plain), cardOf(plain, /^Plan check/).querySelectorAll('p.fs13').length], [['▸ Notes (1)'], 0]);
});

test('ticket client: under the line of a step stands a small one with the model, the cost and the time of its session; a part that is not known is left out, and without any, or without the field, there is none', async () => {
  const row = ticket('T-1');
  const run = { model: 'claude-opus-5-5', cost_usd: 0.31, ms: 125_000 };
  const cases: Array<[Record<string, unknown> | undefined, string | null]> = [
    [run, 'Opus 5.5 · $0.31 · 2 min'],
    [{ ...run, model: null }, '$0.31 · 2 min'],
    [{ ...run, cost_usd: null }, 'Opus 5.5 · 2 min'],
    [{ ...run, ms: null }, 'Opus 5.5 · $0.31'],
    [{ model: null, cost_usd: null, ms: null }, null],
    [{ ...run, ms: 59_999 }, 'Opus 5.5 · $0.31 · under 1 min'],
    [{ ...run, ms: 0 }, 'Opus 5.5 · $0.31 · under 1 min'],
    [{ ...run, ms: 60_000 }, 'Opus 5.5 · $0.31 · 1 min'],
    [{ ...run, ms: 3_840_000 }, 'Opus 5.5 · $0.31 · 1 h 4 min'],
    [{ ...run, cost_usd: 0.004 }, 'Opus 5.5 · $0.00 · 2 min'],
    [undefined, null],
  ];
  // Every case is a step of one card, the second one's reading failed: each small line follows its own.
  const step_lines = cases.map(([took], index) => ({ text: `Step ${index} read this plan.`, failed: index === 1, ...(took === undefined ? {} : { run: took }) }));
  const page = await openTicketPage([row], payload(row, { check: VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }, { step_lines }) }));
  const paragraphs = (cardOf(page, /^Plan check/).children as FakeElement[]).filter((child) => child.tagName.toLowerCase() === 'p');
  assert.deepEqual(paragraphs.map((node) => [node.className, node.textContent]), cases.flatMap(([, small], index) => [
    [index === 1 ? 'fs13 err-text' : 'fs13', `Step ${index} read this plan.`], ...(small === null ? [] : [['muted fs12', small]]),
  ]));
});

// A record of the check of VIEW with a supplemental Codex part.
const withCodex = (output: Record<string, unknown> | null, codex: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const base = VIEW(output, extra);
  return { ...base, check: { ...base.check, codex: { reason: 'the workspace checks with both', status: 'checked', error: null, model: 'gpt-x', tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-11-05T08:00:00.000Z', ended_at: '2026-11-05T08:03:00.000Z', ...codex } } };
};

test('ticket client: a ready Claude check with a not-ready Codex part is not ready: both checks\' blockers and majors counted and numbered, a shared finding once at its higher severity, each with its checkers; a failed Codex part holds nothing', async () => {
  const row = ticket('T-1', { ...queued(2) });
  const shared = FINDINGS[4]!;
  const codex = { output: { paraphrase: 'c', verdict: 'not_ready', files: [], findings: [{ kind: 'missing', severity: 'blocker', where: 'cw', problem: 'cp', expected: 'ce' }, { ...shared, severity: 'major' }] } };
  const page = await openTicketPage([row], payload(row, { check: withCodex({ paraphrase: 'p', verdict: 'ready', files: [], findings: [shared] }, codex) }), [], undefined, QUEUE(3));
  const box = cardOf(page, /^Plan check/);
  assert.equal(box.querySelector('.tk-verdict')!.children[0]!.textContent, 'Not ready');
  assert.match(box.querySelector('.tk-verdict')!.textContent, /2 to fix · 0 notes.*Codex \(gpt-x\): not ready$/);
  assert.deepEqual(stages(page)[1], ['Checked', 'Nov 5, 10:03 · not ready: 2 to fix']);
  assert.deepEqual(box.querySelectorAll('li.finding').map((item) => item.children.map((child) => child.textContent)), [
    ['#1', 'Major', 'Unclear · Claude and Codex', 'w4p4', 'Expected: e4'], ['#2', 'Blocker', 'Something is missing · Codex', 'cwcp', 'Expected: ce'],
  ]);
  assert.equal(box.querySelector('.tk-acts .muted')!.textContent, 'It starts on its own once the check says ready. Start now starts it anyway.');
  // A failed Codex part: the primary's verdict stands, the part says it failed.
  const failed = await openTicketPage([row], payload(row, { check: withCodex({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }, { status: 'failed', output: null, error: 'boom' }) }), [], undefined, QUEUE(3));
  const failedBox = cardOf(failed, /^Plan check/);
  assert.equal(failedBox.querySelector('.tk-verdict')!.children[0]!.textContent, 'Ready');
  assert.match(failedBox.querySelector('.tk-verdict')!.textContent, /Codex \(gpt-x\): failed \(boom\)$/);
  assert.deepEqual(stages(failed)[1], ['Checked', 'Nov 5, 10:03 · ready']);
  // A failed primary check with a Codex part that checked: the verdict stays Failed, the Codex part's
  // findings show and count, its paraphrase is what the check understood.
  const primaryFailed = await openTicketPage([row], payload(row, { check: withCodex(null, codex) }), [], undefined, QUEUE(3));
  const primaryBox = cardOf(primaryFailed, /^Plan check/);
  assert.equal(primaryBox.querySelector('.tk-verdict')!.children[0]!.textContent, 'Failed');
  assert.match(primaryBox.querySelector('.tk-verdict')!.textContent, /^Failed2 to fix · 0 notes.*Codex \(gpt-x\): not ready$/);
  assert.deepEqual(primaryBox.querySelectorAll('p.fs13').map((node) => node.textContent), ['The check failed: The session failed.']);
  assert.deepEqual(primaryBox.querySelectorAll('li.finding').map((item) => item.children.slice(0, 3).map((child) => child.textContent)), [
    ['#1', 'Blocker', 'Something is missing · Codex'], ['#2', 'Major', 'Unclear · Codex'],
  ]);
  assert.equal(primaryBox.querySelector('.para')!.textContent, 'c');
  assert.deepEqual(stages(primaryFailed)[1], ['Checked', 'Nov 5, 10:03 · failed: Check again']);
});

test('ticket client: a stale check says nothing of the current plan: queued, it starts on its own only once a check of the current plan says ready; not queued, Check again checks it', async () => {
  const ready = { paraphrase: 'p', verdict: 'ready', files: [], findings: [] };
  const inQueue = ticket('T-1', { ...queued(1) });
  const queuedPage = await openTicketPage([inQueue], payload(inQueue, { check: VIEW(ready, { stale: true }) }), [], undefined, QUEUE(1));
  assert.equal(cardOf(queuedPage, /^Plan check/).querySelector('.tk-acts .muted')!.textContent, 'This check is stale: the plan or its workflow changed. It starts on its own once a check of the current plan says ready. Start now starts it anyway.');
  const fresh = await openTicketPage([inQueue], payload(inQueue, { check: VIEW(ready) }), [], undefined, QUEUE(1));
  assert.equal(cardOf(fresh, /^Plan check/).querySelector('.tk-acts .muted')!.textContent, 'It starts on its own when a slot is free and what it lands after is merged or completed without a change.');
  const out = ticket('T-1');
  const outPage = await openTicketPage([out], payload(out, { check: VIEW(ready, { stale: true }) }), [], undefined, QUEUE(1));
  assert.equal(cardOf(outPage, /^Plan check/).querySelector('.tk-acts .muted')!.textContent, 'This check is stale: the plan or its workflow changed. Check again checks the current plan. Start now starts it anyway.');
});

test('ticket client: a queued ticket held for its workspace\'s required plan approval says to approve the saved revision first, never that Start now passes it; with a check not ready, that the queue waits for it too', async () => {
  const ready = { paraphrase: 'p', verdict: 'ready', files: [], findings: [] };
  const held = ticket('T-1', { ...queued(1), queue_reason: 'plan approval required' });
  const guidance = (page: Page): string => cardOf(page, /^Plan check/).querySelector('.tk-acts .muted')!.textContent;
  const approval = 'Its workspace requires your approval of the saved revision: approve it (Approve plan) before it can start, from the queue or with Start now.';
  const readyPage = await openTicketPage([held], payload(held, { check: VIEW(ready) }), [], undefined, QUEUE(1));
  assert.equal(guidance(readyPage), approval);
  assert.doesNotMatch(guidance(readyPage), /starts it anyway/);
  const notReady = await openTicketPage([held], payload(held, { check: VIEW({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: FINDINGS }) }), [], undefined, QUEUE(1));
  assert.equal(guidance(notReady), `${approval} The queue also waits for a ready check of the current plan.`);
  // Another hold reason (the plan check's) keeps the check's guidance.
  const checkHeld = ticket('T-1', { ...queued(1), queue_reason: 'plan not ready: 2 blockers, 1 major' });
  const checkPage = await openTicketPage([checkHeld], payload(checkHeld, { check: VIEW({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: FINDINGS }) }), [], undefined, QUEUE(1));
  assert.equal(guidance(checkPage), 'It starts on its own once the check says ready. Start now starts it anyway.');
});

test('ticket client: a queued plan that only a person can move on says what it needs and how it moves on, before a check that is not needed, a stale check and all others, and after a required approval, a draft and a running check', async () => {
  const output = (verdict: string, findings: unknown[] = []) => ({ paraphrase: 'p', verdict, files: [], findings });
  const NOT_READY = VIEW(output('not_ready', FINDINGS));
  const NONE = { check: null, stale: false, running: false, current_sha256: SHA };
  const how = 'Change its text, or start it anyway with Start now. An answer to the coordinator\'s question alone does not move it.';
  const waits = (reason: string, extra: Record<string, unknown> = {}) => ticket('T-1', { ...queued(1), queue_reason: reason, ...extra });
  const cardFor = async (row: ReturnType<typeof ticket>, check: unknown): Promise<FakeElement> => cardOf(await openTicketPage([row], payload(row, { check }), [], undefined, QUEUE(1)), /^Plan check/);
  const guidance = (box: FakeElement): string | undefined => box.querySelector('.tk-acts .muted')?.textContent;

  // The whole reason once, its markup as text.
  const reason = '[major] Decision 3: the line "- Use <b>one</b> file" would have to change: it was agreed (and 1 more)';
  const box = await cardFor(waits(`plan needs you: ${reason}`), NOT_READY);
  assert.equal(guidance(box), `The plan needs you: ${reason}. ${how}`);
  assert.equal(box.textContent.split(reason).length, 2);
  assert.equal(box.querySelectorAll('b').length, 0);

  // A full stop after the reason, unless it already ends a sentence.
  for (const [rest, sentence] of [['2 blockers', '2 blockers.'], ['it was agreed.', 'it was agreed.'], ['it was agr…', 'it was agr…'], ['who reads it?', 'who reads it?'], ['keep it!', 'keep it!']]) {
    assert.equal(guidance(await cardFor(waits(`plan needs you: ${rest}`), NOT_READY)), `The plan needs you: ${sentence} ${how}`);
  }

  // Whatever the check says: in place of the sentence on a stale one, whose own line stays.
  const needs = `The plan needs you: 2 blockers. ${how}`;
  const row = waits('plan needs you: 2 blockers');
  for (const view of [VIEW(output('ready')), VIEW(null), NONE]) {
    assert.equal(guidance(await cardFor(row, view)), needs);
  }
  const stale = await cardFor(row, VIEW(output('not_ready', FINDINGS), { stale: true }));
  assert.equal(guidance(stale), needs);
  assert.deepEqual(stale.querySelectorAll('p.err-text').map((node) => node.textContent), ['This check is stale. Check again.']);
  assert.doesNotMatch(stale.textContent, /starts on its own/);

  // A check that is not needed promises no start while the plan waits, and its own paragraph without a wait.
  const why = 'small: 2 scope entries, 310 words';
  const notNeeded = { check: summary({ state: 'not_needed', check_reason: why, start_note: null }) };
  const unneeded = await cardFor(waits('plan needs you: 2 blockers', notNeeded), { ...NONE, check_reason: why });
  assert.deepEqual(unneeded.querySelectorAll('p').map((node) => node.textContent), [`Not needed: ${why}. Check again runs one anyway.`]);
  assert.equal(guidance(unneeded), needs);
  assert.doesNotMatch(unneeded.textContent, /starts from the queue|starts on its own/);
  const free = await cardFor(ticket('T-1', { ...queued(1), ...notNeeded }), { ...NONE, check_reason: why });
  assert.deepEqual(free.querySelectorAll('p').map((node) => node.textContent), [`Not needed: ${why}. It starts from the queue without a check; Check again runs one anyway.`]);
  assert.equal(guidance(free), undefined);

  // A running check has no sentence.
  assert.equal(guidance(await cardFor(row, { ...NOT_READY, running: true })), undefined);
  // Other reasons and a ticket outside the queue keep theirs.
  assert.match(guidance(await cardFor(waits('plan approval required'), NOT_READY))!, /^Its workspace requires your approval of the saved revision/);
  assert.equal(guidance(await cardFor(waits('plan not ready: 2 blockers, 1 major'), NOT_READY)), 'It starts on its own once the check says ready. Start now starts it anyway.');
  assert.equal(guidance(await cardFor(ticket('T-1'), NOT_READY)), 'The check only advises: Start now starts it anyway.');
});

test('ticket client (SF-130): a Task that needs no check: Checked says so and the card says why; the card shows the rounds and their cost, "at least" with an unknown cost, "no rounds yet" without one', async () => {
  const reason = 'small: 2 scope entries, 310 words';
  const row = ticket('T-1', { check: summary({ state: 'not_needed', check_reason: reason, start_note: null }) });
  const page = await openTicketPage([row], payload(row, { check: { check: null, stale: false, running: false, current_sha256: SHA, check_reason: reason }, check_rounds: 0, check_usd: 0, check_usd_complete: true }));
  assert.deepEqual(stages(page)[1], ['Checked', 'not needed']);
  const box = cardOf(page, /^Plan check/);
  assert.equal(box.querySelector('.tk-verdict')!.textContent, 'Not needed');
  assert.deepEqual(box.querySelectorAll('p').map((node) => node.textContent), [`Not needed: ${reason}. It starts from the queue without a check; Check again runs one anyway.`]);
  assert.equal(action(page, 'check').disabled, false);
  assert.equal(section(page, 'Plan checks').querySelector('.tk-rounds')!.textContent, 'no rounds yet');
  assert.equal(root(page).textContent.includes('not checked'), false);
  assert.equal(root(page).textContent.includes('Not checked'), false);
  // An earlier version was checked twice, one cost unknown: still not needed for this version.
  const stale = await openTicketPage([row], payload(row, { check: VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }, { stale: true, check_reason: reason }), check_rounds: 2, check_usd: 0.75, check_usd_complete: false }));
  assert.equal(cardOf(stale, /^Plan check/).querySelector('.tk-verdict')!.children[0]!.textContent, 'Not needed');
  assert.equal(section(stale, 'Plan checks').querySelector('.tk-rounds')!.textContent, '2 rounds · at least $0.75');
  // A checked ticket: the rounds under the result.
  const checked = ticket('T-1', { check: summary({ state: 'ready', start_note: null }) });
  const ready = await openTicketPage([checked], payload(checked, {
    check: VIEW({ paraphrase: 'p', verdict: 'ready', files: [], findings: [] }), check_rounds: 3, check_usd: 1.25, check_usd_complete: true,
    check_round_list: [
      { ended_at: '2026-11-05T12:00:00.000Z', mode: 'follow_up', verdict: 'ready', cost_usd: 0.25 },
      { ended_at: '2026-11-04T12:00:00.000Z', mode: 'full', verdict: 'not_ready', cost_usd: 0.5 },
      { ended_at: '2026-11-03T12:00:00.000Z', mode: 'full', verdict: 'failed', cost_usd: null },
    ],
  }));
  assert.equal(section(ready, 'Plan checks').querySelector('.tk-rounds')!.textContent, '3 rounds · $1.25');
  // Each round in the order given (newest first): its date, mode, verdict and cost.
  const listed = [...section(ready, 'Plan checks').querySelectorAll('.tk-round-list li')].map((item) => item.textContent!.split(' · ').slice(1).join(' · '));
  assert.deepEqual(listed, ['follow-up · ready · $0.25', 'full · not ready · $0.50', 'full · failed · —']);
  // Not checked yet and needed: no rounds yet.
  const fresh = await openTicketPage([ticket('T-1')], payload(ticket('T-1'), { check_rounds: 0, check_usd: 0, check_usd_complete: true }));
  assert.equal(section(fresh, 'Plan checks').querySelector('.tk-rounds')!.textContent, 'no rounds yet');
  // Queued and not ready: it starts on its own once ready.
  const notReady = ticket('T-1', { ...queued(1) });
  const inQueue = await openTicketPage([notReady], payload(notReady, { check: VIEW({ paraphrase: 'p', verdict: 'not_ready', files: [], findings: FINDINGS }) }), [], undefined, QUEUE(1));
  assert.equal(cardOf(inQueue, /^Plan check/).querySelector('.tk-acts .muted')!.textContent, 'It starts on its own once the check says ready. Start now starts it anyway.');
});

test('ticket client: Preview renders the body without the front matter as DOM nodes, only http(s) links; Edit has the whole file; Save posts the text and the version read, then reads the page again', async () => {
  const row = ticket('T-1');
  const text = '---\nticket: T-1\ntitle: Ticket T-1\nbase: main\n---\n\n# T-1: <b>One</b>\n\n<script>alert(1)</script>\n\n- [x] done\n- **bold** and `code` and [ok](https://example.com/a) and [bad](javascript:alert(1))\n\n```\n<img src=x onerror=alert(2)>\n```\n';
  const page = await openTicketPage([row], payload(row, { task: { text, sha256: SHA } }));
  const file = cardOf(page, /^The plan/);
  assert.deepEqual([file.querySelector('h3')!.textContent, file.textContent.includes('.software-factory/')], ['The plan', false]);
  assert.deepEqual(file.querySelectorAll('.edtabs button').map((node) => [node.textContent, node.className]), [['Preview', 'on'], ['Edit', ''], ['Save', 'btn small'], ['Approve plan', 'btn small']]);
  assert.equal(action(page, 'save').disabled, true);
  const preview = file.querySelector('.md')!;
  assert.doesNotMatch(preview.textContent, /ticket: T-1/);
  assert.equal(preview.querySelector('h1')!.textContent, 'T-1: <b>One</b>');
  assert.equal(preview.all().some((node) => ['SCRIPT', 'IMG'].includes(node.tagName)), false);
  assert.match(preview.textContent, /<script>alert\(1\)<\/script>/);
  assert.equal(preview.querySelector('pre code')!.textContent, '<img src=x onerror=alert(2)>');
  assert.deepEqual(preview.querySelectorAll('a').map((link) => [link.textContent, link.href, link.target, link.rel]), [['ok', 'https://example.com/a', '_blank', 'noopener noreferrer']]);
  assert.deepEqual([preview.querySelector('li.task input')!.checked, preview.querySelector('b')!.textContent, preview.querySelector('code')!.textContent], [true, 'bold', 'code']);

  // Edit: the whole file in textarea#tkText.mdedit; typing marks it unsaved and turns Save on.
  root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  const box = page.$('tkText');
  assert.deepEqual([box.tagName, box.className, box.value, page.document.activeElement], ['TEXTAREA', 'mdedit fld', text, box]);
  box.value = `${text}More.\n`;
  box.dispatch('input');
  assert.match(cardOf(page, /^The plan/).querySelector('.edtabs')!.textContent, /Unsaved changes/);
  assert.equal(action(page, 'save').disabled, false);
  // Ctrl+S in the editor saves: the text and the sha256 of the version read.
  page.key('s', { ctrlKey: true });
  await page.flush();
  const save = posts(page)[0]!;
  assert.deepEqual([save.path, JSON.parse(save.body!)], ['api/tickets/app/T-1/task', { content: `${text}More.\n`, sha256: SHA }]);
  assert.deepEqual([action(page, 'save').textContent, action(page, 'save').disabled], ['Saving…', true]);
  save.respond(200, { ok: true, result: { path: '.software-factory/T-1.md', status: 'replaced', bytes: 1, sha256: 'b'.repeat(64) } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Saved the plan of app/T-1.');
  assert.equal(cardOf(page, /^The plan/).querySelector('.edited')!.textContent, 'edited by you');
  assert.doesNotMatch(cardOf(page, /^The plan/).textContent, /Unsaved changes/);
  // The page is read again (the history and the check); a next save starts from the saved version.
  const again = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
  assert.equal(again.length, 2);
  again[1]!.respond(200, payload(row, { task: { text: `${text}More.\n`, sha256: 'b'.repeat(64) } }));
  await page.flush();
  box.value = `${text}More.\nAnd more.\n`;
  box.dispatch('input');
  action(page, 'save').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[1]!.body!).sha256, 'b'.repeat(64));
});

test('ticket client: a Save refused with task_changed keeps the text and offers Reload, which loads the file as it is; other refusals say their code', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row));
  root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.$('tkText').value = `${TEXT}Mine.\n`;
  page.$('tkText').dispatch('input');
  action(page, 'save').click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } });
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^Not saved: the plan changed since this page read it\./);
  assert.match(cardOf(page, /^The plan/).querySelector('.notline')!.textContent, /^Not saved: the plan changed since this page read it/);
  assert.equal(page.$('tkText').value, `${TEXT}Mine.\n`);
  action(page, 'reload').click();
  await page.flush();
  const reads = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
  reads.at(-1)!.respond(200, payload(row, { task: { text: `${TEXT}Theirs.\n`, sha256: 'c'.repeat(64) } }));
  await page.flush();
  assert.equal(page.$('tkText').value, `${TEXT}Theirs.\n`);
  assert.equal(cardOf(page, /^The plan/).querySelector('.notline'), null);
  assert.equal(action(page, 'save').disabled, true);
  page.$('tkText').value = `${TEXT}Theirs.\nMine again.\n`;
  page.$('tkText').dispatch('input');
  action(page, 'save').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[1]!.body!).sha256, 'c'.repeat(64));
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'job_active', message: 'The job for app/T-1 is working.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'job_active: The job for app/T-1 is working.');
  assert.equal(cardOf(page, /^The plan/).querySelector('.notline'), null);
});

test('ticket client: Approve plan posts the sha256 of the saved revision shown, is off with unsaved edits and while it runs, shows the approval time, and reads the page again for the History', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row, { plan_approved_at: null }));
  const bar = (): string => cardOf(page, /^The plan/).querySelector('.edtabs')!.textContent;
  assert.equal(action(page, 'approve').disabled, false);
  assert.doesNotMatch(bar(), /Approved/);
  // Unsaved edits: off, the title says why; back to the saved text: on again.
  root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.$('tkText').value = `${TEXT}Mine.\n`;
  page.$('tkText').dispatch('input');
  assert.equal(action(page, 'approve').disabled, true);
  assert.match(action(page, 'approve').getAttribute('title')!, /^Save or drop your changes first/);
  action(page, 'approve').click();
  await page.flush();
  assert.deepEqual(posts(page), []);
  page.$('tkText').value = TEXT;
  page.$('tkText').dispatch('input');
  assert.equal(action(page, 'approve').disabled, false);
  action(page, 'approve').click();
  await page.flush();
  const approve = posts(page)[0]!;
  assert.deepEqual([approve.path, JSON.parse(approve.body!)], ['api/tickets/app/T-1/plan-approve', { sha256: SHA }]);
  // While it runs: off; a second click posts nothing.
  assert.deepEqual([action(page, 'approve').textContent, action(page, 'approve').disabled], ['Approving…', true]);
  action(page, 'approve').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  approve.respond(200, { ok: true, result: { sha256: SHA, approved_at: '2026-11-05T12:03:00.000Z', recorded: true } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Plan approved.');
  assert.match(bar(), /Approved Nov 5, 14:03Approve plan$/);
  // An edit hides it: it is the saved revision's.
  page.$('tkText').value = `${TEXT}Mine.\n`;
  page.$('tkText').dispatch('input');
  assert.doesNotMatch(bar(), /Approved/);
  page.$('tkText').value = TEXT;
  page.$('tkText').dispatch('input');
  // The page is read again: its History has the approval.
  const reads = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
  assert.equal(reads.length, 2);
  reads[1]!.respond(200, payload(row, {
    plan_approved_at: '2026-11-05T12:03:00.000Z',
    history: [{ ts: '2026-11-05T12:03:00.000Z', kind: 'plan_approved', by: 'you', text: 'Plan approved by you (aaaaaaaaaaaa)' }, ...payload(row).history],
  }));
  await page.flush();
  assert.equal(historyItems(page)[0], 'Nov 5, 14:03Plan approved by you (aaaaaaaaaaaa)');
  // Approved before: the first time, said so.
  action(page, 'approve').click();
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { sha256: SHA, approved_at: '2026-11-05T12:03:00.000Z', recorded: false } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'This revision was approved already (Nov 5, 14:03).');
});

test('ticket client: an Approve plan refused with task_changed offers Reload, stays off until the page reads the file again, and approves the new revision only on a fresh click', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row, { plan_approved_at: '2026-11-05T09:00:00.000Z' }));
  const bar = (): string => cardOf(page, /^The plan/).querySelector('.edtabs')!.textContent;
  assert.match(bar(), /Approved Nov 5, 11:00/);
  action(page, 'approve').click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } });
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^Not approved: the plan changed since this page read it\./);
  assert.match(cardOf(page, /^The plan/).querySelector('.notline')!.textContent, /^Not approved: the plan changed/);
  assert.equal(action(page, 'approve').disabled, true);
  // No read of its own after the refusal: Reload reads the file as it is.
  assert.equal(page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').length, 1);
  action(page, 'reload').click();
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row, { task: { text: `${TEXT}Theirs.\n`, sha256: 'c'.repeat(64) }, plan_approved_at: null }));
  await page.flush();
  assert.equal(cardOf(page, /^The plan/).querySelector('.notline'), null);
  assert.doesNotMatch(bar(), /Approved/);
  // Nothing was posted again by itself; a fresh click sends the new revision.
  assert.equal(posts(page).length, 1);
  assert.equal(action(page, 'approve').disabled, false);
  action(page, 'approve').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[1]!.body!), { sha256: 'c'.repeat(64) });
  // Another refusal says its code.
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'job_active', message: 'The job for app/T-1 is working.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'job_active: The job for app/T-1 is working.');
});

// SF-379: a ready check of the revision shown that proposes points.
const PROPOSAL_ID = 'e'.repeat(64);
const proposedView = (proposal: Record<string, unknown> = {}) => ({
  check: { status: 'checked', output: { paraphrase: 'It greets.', findings: [], files: [], verdict: 'ready' }, error: null, model: 'fake-model', cost_usd: 0.5, ended_at: '2026-11-05T10:00:00.000Z' },
  stale: false, running: false, current_sha256: SHA, check_reason: null,
  points_proposal: { points: 5, split: false, reason: 'Two modules and their tests.', sha256: SHA, proposal_id: PROPOSAL_ID, ...proposal },
});
const SAVED = TEXT.replace('may_touch: [package.json]\n', 'may_touch: [package.json]\npoints: 5\n');

test('ticket client (SF-379): the plan check shows the proposal; Approve plan and 5 points beside Approve plan posts the id it shows, both off with unsaved edits and while one runs; the saved revision and History read again; split advice and another revision\'s proposal offer plan only', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row, { plan_approved_at: null, check: proposedView() }));
  const both = (): FakeElement | undefined => action(page, `approve:${PROPOSAL_ID}`);
  assert.match(cardOf(page, /^Plan check/).textContent, /Proposed points: 5\. Two modules and their tests\./);
  assert.deepEqual([action(page, 'approve').textContent, action(page, 'approve').disabled, both()!.textContent, both()!.disabled], ['Approve plan', false, 'Approve plan and 5 points', false]);
  // Unsaved edits: both off, and a click posts nothing.
  root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.$('tkText').value = `${TEXT}Mine.\n`;
  page.$('tkText').dispatch('input');
  assert.deepEqual([action(page, 'approve').disabled, both()!.disabled], [true, true]);
  both()!.click();
  await page.flush();
  assert.deepEqual(posts(page), []);
  page.$('tkText').value = TEXT;
  page.$('tkText').dispatch('input');
  both()!.click();
  await page.flush();
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/tickets/app/T-1/plan-approve', { sha256: SHA, proposal_id: PROPOSAL_ID }]);
  // While it runs: both off; neither posts again.
  assert.deepEqual([both()!.textContent, both()!.disabled, action(page, 'approve').disabled], ['Approving…', true, true]);
  action(page, 'approve').click();
  both()!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { sha256: 'f'.repeat(64), approved_at: '2026-11-05T12:03:00.000Z', recorded: true } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Plan approved.');
  // The server approved the new revision (ffff…), not the one the editor still holds: no approval time on it while the page reads again.
  const bar = (): string => cardOf(page, /^The plan/).querySelector('.edtabs')!.textContent;
  assert.equal(page.$('tkText').value, TEXT);
  assert.doesNotMatch(bar(), /Approved/);
  // The saved revision with its points and the History are read again; its check has no proposal: plan only.
  const reads = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
  assert.equal(reads.length, 2);
  reads[1]!.respond(200, payload(row, {
    task: { text: SAVED, sha256: 'f'.repeat(64) }, plan_approved_at: '2026-11-05T12:03:00.000Z', check: { ...proposedView(), stale: true, points_proposal: undefined, current_sha256: 'f'.repeat(64) },
    history: [{ ts: '2026-11-05T12:03:00.000Z', kind: 'plan_approved', by: 'you', text: 'Plan approved by you (ffffffffffff)' }, ...payload(row).history],
  }));
  await page.flush();
  assert.equal(page.$('tkText').value, SAVED);
  assert.equal(both(), undefined);
  assert.match(bar(), /Approved Nov 5, 14:03/);
  assert.equal(historyItems(page)[0], 'Nov 5, 14:03Plan approved by you (ffffffffffff)');

  // The read after a combined approval fails: the revision still shown is not marked approved.
  const failed = await openTicketPage([row], payload(row, { plan_approved_at: null, check: proposedView() }));
  action(failed, `approve:${PROPOSAL_ID}`).click();
  await failed.flush();
  posts(failed)[0]!.respond(200, { ok: true, result: { sha256: 'f'.repeat(64), approved_at: '2026-11-05T12:03:00.000Z', recorded: true } });
  await failed.flush();
  failed.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(500, { ok: false, error: { code: 'internal', message: 'down' } });
  await failed.flush();
  assert.doesNotMatch(cardOf(failed, /^The plan/).querySelector('.edtabs')!.textContent, /Approved/);

  // Split advice: said in the card, no points to approve.
  const split = await openTicketPage([row], payload(row, { plan_approved_at: null, check: proposedView({ points: null, split: true, reason: 'Jira estimate exceeds 13 points.', proposal_id: null }) }));
  assert.match(cardOf(split, /^Plan check/).textContent, /Split advised: Jira estimate exceeds 13 points\./);
  assert.equal(root(split).querySelectorAll('button').filter((node) => node.dataset.tk?.startsWith('approve:') === true).length, 0);
  assert.equal(action(split, 'approve').disabled, false);
  // A proposal of another revision than the editor's saved one: plan only.
  const other = await openTicketPage([row], payload(row, { plan_approved_at: null, check: proposedView({ sha256: 'b'.repeat(64) }) }));
  assert.equal(root(other).querySelectorAll('button').filter((node) => node.dataset.tk?.startsWith('approve:') === true).length, 0);
  // Revision A checked, B checked (and failed), A restored: the last check shown is B's and stale, the proposal is A's own and current.
  // The card keeps B's result marked stale, says the proposal apart, and the bar offers it for A.
  const restored = await openTicketPage([row], payload(row, { plan_approved_at: null, check: { ...proposedView(), stale: true, check: { ...proposedView().check, status: 'failed', output: null, error: 'boom' } } }));
  const card = cardOf(restored, /^Plan check/).textContent;
  assert.match(card, /stale/);
  assert.match(card, /The check failed: boom/);
  assert.match(card, /The current check: Proposed points: 5\. Two modules and their tests\./);
  assert.deepEqual([action(restored, `approve:${PROPOSAL_ID}`).textContent, action(restored, `approve:${PROPOSAL_ID}`).disabled], ['Approve plan and 5 points', false]);
  action(restored, `approve:${PROPOSAL_ID}`).click();
  await restored.flush();
  assert.deepEqual(JSON.parse(posts(restored)[0]!.body!), { sha256: SHA, proposal_id: PROPOSAL_ID });
  // A stale last check and no current proposal: no proposal shown, plan only.
  const stale = await openTicketPage([row], payload(row, { plan_approved_at: null, check: { ...proposedView(), stale: true, points_proposal: undefined } }));
  assert.doesNotMatch(cardOf(stale, /^Plan check/).textContent, /Proposed points/);
  assert.equal(root(stale).querySelectorAll('button').filter((node) => node.dataset.tk?.startsWith('approve:') === true).length, 0);
});

test('ticket client (SF-379): Approve plan and N points refused with task_changed names the plan and the estimate and offers Reload; a lost receipt shows the server\'s message and reads the saved revision for a plan-only click', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row, { plan_approved_at: null, check: proposedView() }));
  action(page, `approve:${PROPOSAL_ID}`).click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Not approved: the plan or its points estimate changed since this page read them. Reload, read them, then approve again.');
  assert.match(cardOf(page, /^The plan/).querySelector('.notline')!.textContent, /^Not approved: the plan or its points estimate changed/);
  assert.deepEqual([action(page, 'approve').disabled, action(page, `approve:${PROPOSAL_ID}`).disabled], [true, true]);
  assert.equal(page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').length, 1);
  action(page, 'reload').click();
  await page.flush();
  const replaced = 'd'.repeat(64);
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row, { plan_approved_at: null, check: proposedView({ points: 8, proposal_id: replaced }) }));
  await page.flush();
  assert.equal(cardOf(page, /^The plan/).querySelector('.notline'), null);
  // The fresh click sends the id its button shows now.
  assert.equal(action(page, `approve:${replaced}`).textContent, 'Approve plan and 8 points');
  action(page, `approve:${replaced}`).click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[1]!.body!), { sha256: SHA, proposal_id: replaced });
  const message = 'Points were saved. The plan approval could not be recorded. Read the saved revision and approve the plan again.';
  posts(page)[1]!.respond(500, { ok: false, error: { code: 'plan_approval_receipt_failed', message } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, message);
  const reads = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
  assert.equal(reads.length, 3);
  reads[2]!.respond(200, payload(row, { task: { text: SAVED, sha256: 'f'.repeat(64) }, plan_approved_at: null, check: { ...proposedView(), stale: true, points_proposal: undefined } }));
  await page.flush();
  assert.equal(root(page).querySelectorAll('button').filter((node) => node.dataset.tk?.startsWith('approve:') === true).length, 0);
  action(page, 'approve').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[2]!.body!), { sha256: 'f'.repeat(64) });
});

test('ticket client: Start now asks with today\'s confirmation, the check\'s note and the dependencies not merged; on success the page goes to the new job\'s Stream', async () => {
  const confirmText = async (lands: unknown[], extra: Record<string, unknown> = {}, queue: unknown = null): Promise<string> => {
    const row = ticket('T-1', { check: summary({ state: 'not_ready', blockers: 2, majors: 1, start_note: 'not ready: 2 blocker, 1 major' }), lands_after: lands, ...extra });
    const page = await openTicketPage([row], payload(row), [], undefined, queue);
    action(page, 'start').click();
    assert.deepEqual([page.$('ticket-confirm').hidden, page.$('ticket-confirm-title').textContent, page.$('ticket-ok').textContent, page.document.activeElement], [false, 'Start T-1 in app?', 'Start', page.$('ticket-cancel')]);
    // Start stays on whatever it lands after; Cancel sends nothing.
    const text = page.$('ticket-confirm-text').textContent;
    page.$('ticket-cancel').click();
    await page.flush();
    assert.deepEqual([posts(page).length, page.$('ticket-confirm').hidden], [0, true]);
    return text;
  };
  // SF-421: the text names the plan by its title, the workspace, the base and the check's note.
  assert.match(await confirmText([]), /^Starts a job on the plan “Ticket T-1” of workspace app: a new branch from main .* Plan check: not ready: 2 blocker, 1 major\.$/);
  assert.match(await confirmText([{ workspace: 'app', ticket: 'T-0', state: 'merged' }]), /Plan check: not ready: 2 blocker, 1 major\.$/);
  assert.match(await confirmText([{ workspace: 'app', ticket: 'SF-071', state: 'running' }, { workspace: 'app', ticket: 'SF-072', state: 'planned' }, { workspace: 'app', ticket: 'T-0', state: 'merged' }]),
    /Plan check: not ready: 2 blocker, 1 major\. It lands after SF-071, SF-072, not merged yet: a start by hand does not wait for them\.$/);
  assert.match(await confirmText([{ workspace: 'app', ticket: 'T-0', state: 'completed' }]), /Plan check: not ready: 2 blocker, 1 major\.$/);
  assert.match(await confirmText([{ workspace: 'app', ticket: 'T-0', state: 'completed' }, { workspace: 'web', ticket: 'W-1', state: 'pushed' }]), / It lands after web\/W-1, not merged yet: a start by hand does not wait for them\.$/);
  // Queued: how many tickets of the global queue it passes.
  assert.match(await confirmText([], queued(20), QUEUE(22)), / It starts now instead of waiting in the queue, passing 19 tickets ahead of it\.$/);
  assert.match(await confirmText([], queued(1), QUEUE(22)), / It starts now instead of waiting in the queue, where it is first\.$/);

  // Confirmed: today's Start route, once for two clicks; the job comes with the stream and the page moves to its Stream.
  const row = ticket('T-1');
  const page = await openTicketPage([row], payload(row), [job('T-1', 'failed')]);
  action(page, 'start').click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  action(page, 'start').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/start', '{}']]);
  assert.equal(action(page, 'start').disabled, true);
  // The stream's jobs and tickets may come before the answer: the page waits for the new job.
  const stream = page.streams.at(-1)!;
  stream.emit('jobs', { jobs: [job('T-1', 'working')] });
  stream.emit('tickets', { tickets: [], archived: [] });
  await page.flush();
  assert.deepEqual([page.$('job').hidden, page.$('ticket').hidden, page.location.hash], [false, true, '#app/T-1']);
  posts(page)[0]!.respond(200, { ok: true, result: { branch: 'T-1-x', state: 'working' } });
  await page.flush();
  assert.equal(page.location.hash, '#app/T-1');

  // The answer first, then the job: the same move; a refusal stays on the page.
  const other = await openTicketPage([row], payload(row), [job('T-1', 'aborted')]);
  action(other, 'start').click();
  other.$('ticket-ok').click();
  await other.flush();
  posts(other)[0]!.respond(200, { ok: true, result: { branch: 'T-1-x', state: 'starting' } });
  await other.flush();
  // The old aborted job is not the new one.
  assert.equal(other.location.hash, '#app/T-1/ticket');
  other.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'starting')] });
  await other.flush();
  assert.equal(other.location.hash, '#app/T-1');
  const refused = await openTicketPage([row], payload(row));
  action(refused, 'start').click();
  refused.$('ticket-ok').click();
  await refused.flush();
  posts(refused)[0]!.respond(409, { ok: false, error: { code: 'branch_exists', message: 'The branch T-1-one already exists.' } });
  await refused.flush();
  assert.deepEqual([refused.location.hash, refused.$('toast-text').textContent], ['#app/T-1/ticket', 'branch_exists: The branch T-1-one already exists.']);
});

test('ticket client: #ws/T/ticket opens the page and Escape goes back to the board; a ticket gone from the Queue or a 404 goes back too', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row, ticket('T-2')], payload(row));
  assert.equal(page.location.hash, '#app/T-1/ticket');
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
  // Escape in the editor leaves the editor first, then the page.
  page.location.hash = '#app/T-1/ticket';
  page.window.dispatch('hashchange');
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row));
  await page.flush();
  root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  page.key('Escape');
  assert.equal(root(page).hidden, true);
  // Board in the crumbs goes back too.
  page.location.hash = '#app/T-1/ticket';
  page.window.dispatch('hashchange');
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row));
  await page.flush();
  head(page).querySelector('[data-back]')!.click();
  assert.deepEqual([root(page).hidden, page.location.hash], [true, '#board']);
  // Archived elsewhere: the next tickets event goes back to the board.
  page.location.hash = '#app/T-1/ticket';
  page.window.dispatch('hashchange');
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row));
  await page.flush();
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('T-2')], archived: [] });
  await page.flush();
  assert.deepEqual([root(page).hidden, page.location.hash], [true, '#board']);
  // The page route answers 404: back to the board, with a word.
  page.location.hash = '#app/T-2/ticket';
  page.window.dispatch('hashchange');
  await page.flush();
  page.requests.filter((request) => request.path === 'api/tickets/app/T-2/page').at(-1)!.respond(404, '');
  await page.flush();
  assert.deepEqual([root(page).hidden, page.location.hash, page.$('toast-text').textContent], [true, '#board', 'app/T-2 is not a planned ticket any more.']);
});

test('ticket client: no element of the page has an inline style, no prototype-only part exists, and values go in as text', async () => {
  const row = ticket('T-1', { title: '<img src=x onerror=alert(1)>' });
  const page = await openTicketPage([row], payload(row, { check: VIEW({ paraphrase: '<b>p</b>', verdict: 'not_ready', files: [], findings: [{ kind: 'unclear', severity: 'major', where: '<i>w</i>', problem: '<script>x</script>', expected: 'e' }] }) }));
  const elements = root(page).all();
  assert.equal(elements.some((node) => node.hasAttribute('style')), false);
  assert.equal(elements.some((node) => ['SCRIPT', 'IMG', 'IFRAME'].includes(node.tagName)), false);
  assert.match(head(page).querySelector('.title')!.textContent, /^<img src=x onerror=alert\(1\)>$/);
  assert.doesNotMatch(root(page).textContent, /\(prototype\)|[Ss]imulated|PROTOTYPE/);
  assert.equal(elements.some((node) => node.classList.contains('simtag')), false);
  // The only file input is the hidden picker of "choose a file".
  assert.deepEqual(elements.filter((node) => node.tagName === 'INPUT' && node.type === 'file').map((node) => [node.id, node.hidden]), [['tkPick', true]]);
  assert.doesNotMatch(root(page).textContent, /stays on this page only/);
  // No suggestion of the planner anywhere (SF-427).
  assert.doesNotMatch(root(page).textContent, /suggest/i);
});

// The Screenshots card (SF-064, SF-427).
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7]);
const IMAGES = [{ name: '1.png', bytes: PNG.length, type: 'image/png' }, { name: '2.jpg', bytes: JPEG.length, type: 'image/jpeg' }];
const imagesCard = (page: Page): FakeElement => cardOf(page, /^Screenshots$/);
const imageButton = (page: Page, label: string, name: string): FakeElement => imagesCard(page).querySelectorAll('button').find((node) => node.dataset.name === name && (node.textContent === label || node.getAttribute('aria-label') === `${label} ${name}`))!;

test('ticket client (SF-427): a thumbnail opens the screenshot in the page\'s dialog, closed by Close or Escape; choose a file picks files through the same checks: not an image, past 10 per ticket', async () => {
  const row = ticket('T-1', { attachments: IMAGES });
  const page = await openTicketPage([row], payload(row));
  const thumb = imagesCard(page).querySelectorAll('[data-tkimg="view"]').find((node) => node.dataset.name === '2.jpg')!;
  thumb.click();
  const dialog = (): FakeElement | null => root(page).querySelector('.tk-viewer');
  assert.deepEqual([dialog()!.getAttribute('role'), dialog()!.getAttribute('aria-modal'), dialog()!.querySelector('img')!.src, page.document.activeElement], ['dialog', 'true', 'api/tickets/app/T-1/attachments/2.jpg', action(page, 'view-close')]);
  page.key('Escape');
  assert.deepEqual([dialog(), root(page).hidden], [null, false]);
  imagesCard(page).querySelectorAll('[data-tkimg="view"]')[0]!.click();
  action(page, 'view-close').click();
  assert.equal(dialog(), null);
  // choose a file: the hidden picker; what it picks goes through tkAddImages' checks.
  const nine = Array.from({ length: 9 }, (_, index) => ({ name: `${index + 1}.png`, bytes: 1, type: 'image/png' }));
  const full = await openTicketPage([ticket('T-1', { attachments: nine })], payload(ticket('T-1', { attachments: nine })));
  const picker = full.$('tkPick') as FakeElement & { files: File[] };
  let picked = false;
  picker.addEventListener('click', () => void (picked = true));
  action(full, 'pick').click();
  assert.equal(picked, true);
  picker.files = [new File(['text'], 'notes.png'), new File([PNG], 'a.png'), new File([PNG], 'b.png')];
  picker.dispatch('change');
  await full.flush();
  assert.equal(posts(full).length, 1);
  posts(full)[0]!.respond(200, { ok: true, result: { name: '10.png' } });
  await full.flush();
  assert.equal(full.$('toast-text').textContent, 'Attached 10.png. Not attached: notes.png (not a PNG, JPEG, WebP or GIF image); b.png (at most 10 images per ticket).');
});

test('ticket client: the Screenshots card shows each screenshot, takes pasted and dropped files one upload each, keeps text paste, and removes with ×', async () => {
  const row = ticket('T-1', { attachments: IMAGES });
  const page = await openTicketPage([row], payload(row));
  const card = imagesCard(page);
  const figures = card.querySelectorAll('figure.thumb');
  assert.deepEqual(figures.map((figure) => {
    const open = figure.querySelector('button.thumb-open')!;
    const img = open.querySelector('img')!;
    return [open.getAttribute('title'), img.src, img.alt, figure.querySelector('.mono')!.textContent];
  }), [
    ['Show 1.png', 'api/tickets/app/T-1/attachments/1.png', 'Screenshot 1.png', '1.png'],
    ['Show 2.jpg', 'api/tickets/app/T-1/attachments/2.jpg', 'Screenshot 2.jpg', '2.jpg'],
  ]);
  assert.equal(page.$('tkDrop').textContent, DROP_TEXT);
  assert.equal(hint(card), IMAGE_LIMITS);
  assert.deepEqual(card.querySelectorAll('button').filter((node) => node.dataset.tk === 'pick').map((node) => node.textContent), ['choose a file']);

  // A text paste into the plan's editor goes on as usual.
  root(page).querySelectorAll('button').find((node) => node.dataset.tktab === 'edit')!.click();
  const editor = root(page).querySelector('textarea')!;
  assert.ok(editor !== null);
  const text = editor.dispatch('paste', { clipboardData: { files: [], types: ['text/plain'] } });
  await page.flush();
  assert.equal(text.defaultPrevented, false);
  // Cells copied from a spreadsheet (text and a picture of them) pasted into the editor stay text.
  const cells = editor.dispatch('paste', { clipboardData: { files: [new File([PNG], 'cells.png')], types: ['text/plain', 'Files'] } });
  await page.flush();
  assert.equal(cells.defaultPrevented, false);
  assert.equal(posts(page).length, 0);

  // A pasted image anywhere on the page: uploaded at once, without a name, as raw bytes.
  const pasted = editor.dispatch('paste', { clipboardData: { files: [new File([PNG], 'image.png', { type: 'image/png' })], types: ['Files'] } });
  assert.equal(pasted.defaultPrevented, true);
  await page.flush();
  assert.equal(imagesCard(page).querySelector('[role=status]')!.textContent, 'Attaching 1 image…');
  const upload = posts(page)[0]!;
  assert.deepEqual([upload.path, upload.headers['content-type'], upload.body], ['api/tickets/app/T-1/attachments', 'application/octet-stream', undefined]);
  assert.deepEqual(new Uint8Array(await upload.blob!.arrayBuffer()), PNG);
  upload.respond(200, { ok: true, result: { name: '3.png', bytes: PNG.length, type: 'image/png' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Attached 3.png.');
  assert.deepEqual([page.$('tkDrop').textContent, imagesCard(page).querySelector('[role=status]')!.textContent], [DROP_TEXT, '']);
  // The stream brings the new image to the card.
  page.streams.at(-1)!.emit('tickets', { tickets: [{ ...row, attachments: [...IMAGES, { name: '3.png', bytes: PNG.length, type: 'image/png' }] }], archived: [] });
  await page.flush();
  assert.deepEqual(imagesCard(page).querySelectorAll('figure .mono').map((node) => node.textContent), ['1.png', '2.jpg', '3.png']);

  // A drop of two files on the area: one upload each, in order; a refusal is said with its reason.
  const over = page.$('tkDrop').dispatch('dragover', { dataTransfer: { files: [], types: ['Files'] } });
  assert.deepEqual([over.defaultPrevented, page.$('tkDrop').classList.contains('over')], [true, true]);
  const dropped = page.$('tkDrop').dispatch('drop', { dataTransfer: { files: [new File([JPEG], 'a.jpg'), new File(['text'], 'notes.png'), new File([PNG], 'big.png')], types: ['Files'] } });
  assert.equal(dropped.defaultPrevented, true);
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { name: '4.jpg', bytes: JPEG.length, type: 'image/jpeg' } });
  await page.flush();
  // Not an image by its bytes: refused here, not sent; the server's refusal is said with its code.
  assert.equal(posts(page)[2]!.path, 'api/tickets/app/T-1/attachments');
  posts(page)[2]!.respond(400, { ok: false, error: { code: 'attachment_type', message: 'Only PNG, JPEG, WebP and GIF images can be attached.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Attached 4.jpg. Not attached: notes.png (not a PNG, JPEG, WebP or GIF image); big.png (attachment_type: Only PNG, JPEG, WebP and GIF images can be attached.).');

  // ×: POST .../attachments/<name>/remove with {}.
  imageButton(page, 'Remove', '1.png').click();
  await page.flush();
  assert.deepEqual([posts(page)[3]!.path, JSON.parse(posts(page)[3]!.body!)], ['api/tickets/app/T-1/attachments/1.png/remove', {}]);
  assert.equal(imageButton(page, 'Remove', '1.png').disabled, true);
  posts(page)[3]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Removed 1.png.');
  imageButton(page, 'Remove', '2.jpg').click();
  await page.flush();
  posts(page)[4]!.respond(409, { ok: false, error: { code: 'job_active', message: 'The job for app/T-1 is working; its images cannot be changed now.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'job_active: The job for app/T-1 is working; its images cannot be changed now.');
});

test('ticket client: Copy image puts a PNG on the clipboard as it is, draws JPEG on a canvas as PNG, and says so without a clipboard for images', async () => {
  const written: FakeClipboardItem[][] = [];
  const clipboard: FakeClipboard = { writeText: async () => undefined, write: async (items) => void written.push(items) };
  const row = ticket('T-1', { attachments: IMAGES });
  const page = await openTicketPage([row], payload(row), [], clipboard);
  const pngBlob = new Blob([PNG], { type: 'image/png' });
  imageButton(page, 'Copy image', '1.png').click();
  await page.flush();
  page.requests.find((request) => request.path === 'api/tickets/app/T-1/attachments/1.png')!.respond(200, pngBlob);
  await page.flush();
  assert.deepEqual([...written[0]!].map((item) => item.types), [['image/png']]);
  assert.equal(await written[0]![0]!.getType('image/png'), pngBlob);
  assert.equal(imagesCard(page).querySelector('[role=status]')!.textContent, 'Copied 1.png.');

  imageButton(page, 'Copy image', '2.jpg').click();
  await page.flush();
  page.requests.find((request) => request.path === 'api/tickets/app/T-1/attachments/2.jpg')!.respond(200, new Blob([JPEG], { type: 'image/jpeg' }));
  await page.flush();
  const drawn = await written[1]![0]!.getType('image/png');
  assert.equal(drawn.type, 'image/png');
  const bytes = Buffer.from(await drawn.arrayBuffer());
  assert.deepEqual([bytes.subarray(0, CANVAS_PNG.length), bytes.subarray(CANVAS_PNG.length).toString()], [CANVAS_PNG, '4x3:1']);
  assert.equal(imagesCard(page).querySelector('[role=status]')!.textContent, 'Copied 2.jpg.');

  // A browser without clipboard.write: the card says to open the image and copy it there.
  const plain = await openTicketPage([row], payload(row));
  imageButton(plain, 'Copy image', '1.png').click();
  await plain.flush();
  assert.equal(imagesCard(plain).querySelector('[role=status]')!.textContent, 'This browser cannot put an image on the clipboard: open 1.png and copy it there.');
  assert.equal(plain.requests.some((request) => request.path.includes('/attachments/')), false);
});

test('ticket client (SF-140): a tickets event naming another ticket fetches nothing but updates the row; one naming the open ticket, or without changed, reads it again once', async () => {
  const row = ticket('T-1');
  const page = await openTicketPage([row, ticket('T-2')], payload(row));
  const reads = (): string[] => page.requests.filter((request) => request.method === 'GET' && request.path.startsWith('api/tickets/app/T-1/')).map((request) => request.path);
  const answer = async (): Promise<void> => {
    page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page').at(-1)!.respond(200, payload(row));
    await page.flush();
  };
  const before = reads().length;
  const emit = async (title: string, changed?: unknown[]): Promise<void> => {
    page.streams.at(-1)!.emit('tickets', { tickets: [{ ...row, title }, ticket('T-2')], archived: [], ...(changed === undefined ? {} : { changed }) });
    await page.flush();
  };
  await emit('Renamed', [{ workspace: 'app', ticket: 'T-2' }, { workspace: 'web', ticket: 'T-1' }]);
  assert.deepEqual(reads().slice(before), []);
  assert.match(head(page).querySelector('.t1')!.textContent, /Renamed/);

  await emit('Named', [{ workspace: 'app', ticket: 'T-2' }, { workspace: 'app', ticket: 'T-1' }]);
  assert.deepEqual(reads().slice(before).sort(), ['api/tickets/app/T-1/check', 'api/tickets/app/T-1/page']);
  assert.match(head(page).querySelector('.t1')!.textContent, /Named/);
  await answer();

  await emit('Everything');
  assert.deepEqual(reads().slice(before).sort(), ['api/tickets/app/T-1/check', 'api/tickets/app/T-1/check', 'api/tickets/app/T-1/page', 'api/tickets/app/T-1/page']);
});

test('ticket client (SF-208): the Planning block links a stored planning chat and has its field: Save, Remove and a refusal next to it; a stored value the page does not trust is never linked', async () => {
  const chatLinks = (page: Page): string[] => cardOf(page, /^Planning$/).querySelectorAll('a').filter((link) => link.textContent === 'Open the conversation ↗').map((link) => `${link.href} ${link.target} ${link.rel}`);
  const row = ticket('T-1', { planning_chat: 'https://chatgpt.com/c/one' });
  const page = await openTicketPage([row], payload(row));
  assert.deepEqual(chatLinks(page), ['https://chatgpt.com/c/one _blank noopener noreferrer']);
  const input = page.$('tk-chat-input');
  assert.equal(input.value, 'https://chatgpt.com/c/one');
  assert.equal(cardOf(page, /^Planning$/).querySelector('label')!.textContent, 'Planning chat link');

  input.value = 'https://chatgpt.com.evil.com/';
  action(page, 'chat-save').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, JSON.parse(request.body!)]), [['api/tickets/app/T-1/chat', { url: 'https://chatgpt.com.evil.com/' }]]);
  assert.equal(action(page, 'chat-save').disabled, true);
  const refusal = 'Only a https://chatgpt.com/ conversation link or a https://claude.ai/code/<session> link can be saved.';
  posts(page)[0]!.respond(400, { ok: false, error: { code: 'invalid_chat_link', message: refusal } });
  await page.flush();
  assert.equal(cardOf(page, /^Planning$/).querySelector('.chat-field .err-text')!.textContent, refusal);
  assert.deepEqual([page.$('tk-chat-input').value, chatLinks(page)], ['https://chatgpt.com.evil.com/', ['https://chatgpt.com/c/one _blank noopener noreferrer']]);

  action(page, 'chat-remove').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[1]!.body!), { url: null });
  posts(page)[1]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: null } });
  await page.flush();
  assert.deepEqual([chatLinks(page), page.$('tk-chat-input').value, root(page).querySelectorAll('button').some((node) => node.dataset.tk === 'chat-remove')], [[], '', false]);
  assert.equal(cardOf(page, /^Planning$/).querySelector('.chat-field .err-text')!.textContent, '');

  page.$('tk-chat-input').value = 'https://chatgpt.com/c/two';
  action(page, 'chat-save').click();
  await page.flush();
  posts(page)[2]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: 'https://chatgpt.com/c/two' } });
  await page.flush();
  assert.deepEqual(chatLinks(page), ['https://chatgpt.com/c/two _blank noopener noreferrer']);

  // A stored value the page does not trust is shown in the box, never linked.
  const odd = ticket('T-2', { planning_chat: 'javascript:alert(1)' });
  const other = await openTicketPage([odd], payload(odd));
  assert.deepEqual([chatLinks(other), other.$('tk-chat-input').value], [[], 'javascript:alert(1)']);
});

test('ticket client: a stored Claude planner session link https://claude.ai/code/<session> is linked as the planning chat; one with anything after the id is shown in the box, never linked; the box names both forms', async () => {
  const chatLinks = (page: Page): string[] => cardOf(page, /^Planning$/).querySelectorAll('a').filter((link) => link.textContent === 'Open the conversation ↗').map((link) => `${link.href} ${link.target} ${link.rel}`);
  const placeholder = (page: Page): unknown => (page.$('tk-chat-input') as unknown as { placeholder?: string }).placeholder;
  const row = ticket('T-1', { planning_chat: 'https://claude.ai/code/session_01Ab' });
  const page = await openTicketPage([row], payload(row));
  assert.deepEqual(chatLinks(page), ['https://claude.ai/code/session_01Ab _blank noopener noreferrer']);
  assert.equal(page.$('tk-chat-input').value, 'https://claude.ai/code/session_01Ab');
  assert.equal(placeholder(page), 'https://chatgpt.com/c/… or https://claude.ai/code/…');

  for (const stored of ['https://claude.ai/code/x?y=1', 'https://claude.ai/chat/x', 'https://claude.ai/code/a/b', `https://claude.ai/code/${'a'.repeat(129)}`]) {
    const odd = ticket('T-2', { planning_chat: stored });
    const other = await openTicketPage([odd], payload(odd));
    assert.deepEqual([chatLinks(other), other.$('tk-chat-input').value], [[], stored], stored);
  }
});

// ---------- The next step of a draft ----------

const nextCard = (page: Page): FakeElement => root(page).querySelector('.tk-next')!;
// The card's words, then its buttons and links with where a link goes.
const nextStep = (page: Page): [string[], string[]] => [
  nextCard(page).querySelector('.tk-next-text')!.children.map((node) => node.textContent),
  nextCard(page).querySelector('.tk-next-acts')!.children.map((node) => ((node as FakeElement).tagName === 'A' ? `${node.textContent} ${(node as FakeElement).href}` : node.textContent)),
];
const preview = (page: Page): string => cardOf(page, /^The plan/).querySelector('.md')!.textContent;
const draftRow = (extra: Record<string, unknown> = {}): ReturnType<typeof ticket> => ticket('T-1', { draft: true, attachments: [], ...extra });
const DRAFTED = `---\nticket: T-1\ntitle: Ticket T-1\nbase: main\n---\n\n# T-1: Ticket T-1\n\n${DRAFT_MARKER}\n\nThe words of the plan.\n`;
const written = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ task: { text, sha256: SHA, mtime: '2026-11-05T10:00:00.000Z', jira_source: null }, ...extra });
const openDraft = (text = DRAFTED, extra: Record<string, unknown> = {}, data: Record<string, unknown> = {}): Promise<Page> => {
  const row = draftRow(extra);
  return openTicketPage([row], payload(row, written(text, data)));
};
const READY_WORDS = ['The plan has text and is still a draft.', 'Say that it is ready, and the factory checks it against the code.'];
const reads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path === 'api/tickets/app/T-1/page');
const said = (page: Page): string => page.$('toast-text').textContent;
const editTab = (page: Page): void => root(page).querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();
const type = (page: Page, text: string): void => {
  page.$('tkText').value = text;
  page.$('tkText').dispatch('input');
};
const SAVED_SHA = 'b'.repeat(64);

test('ticket client: a draft with the generated frame alone has no text yet: every frame of the server, plain, with a Jira estimate and with its split advice, under either mark; Preview leaves the mark and the instructions out, Edit has them', async () => {
  const frames = [draftContent('T-1', 'Ticket T-1', 'main'), draftContent('T-1', 'Ticket T-1', 'main', 5), draftContent('T-1', 'Ticket T-1', 'main', 40), draftContent('T-1', 'Ticket T-1', 'main', 2.5, 'symphony')];
  assert.match(frames[2]!, /Split this ticket because/);
  for (const frame of [...frames, ...frames.map((text) => text.replace(DRAFT_MARKER, OLD_DRAFT_MARKER)), frames[2]!.replaceAll('\n', '\r\n')]) {
    const page = await openDraft(frame);
    assert.deepEqual(nextStep(page), [['The plan has no text yet.'], [`Plan ↗ ${URL_PREFIX}${encodeURIComponent('Plan T-1.')}`, 'Write it here']], frame);
    assert.deepEqual([preview(page), stages(page)[0]], ['T-1: Ticket T-1', ['Draft', 'no text yet']], frame);
    // The card has the planning action, so the Planning card leaves it out and keeps the rest.
    const planning = cardOf(page, /^Planning$/);
    assert.deepEqual([planning.textContent.includes('Plan ↗'), planning.querySelector('.tk-owner') !== null, planning.querySelector('pre.cm')!.textContent], [false, true, 'Plan T-1.']);
    action(page, 'write').click();
    assert.deepEqual([page.$('tkText').value, page.document.activeElement], [frame, page.$('tkText')]);
  }
  // Any words of one's own beside the frame are the text, also without a heading of a section.
  const page = await openDraft(`${frames[2]!}\nWords.\n`);
  assert.deepEqual([nextStep(page)[0], preview(page)], [READY_WORDS, 'T-1: Ticket T-1Words.']);
});

test('ticket client: the planning action of a draft without text is the one of its planner: Claude Code starts, a long first message is copied, and a plan from Jira has none', async () => {
  const frame = draftContent('T-1', 'Ticket T-1', 'main');
  const claude = await openDraft(frame, { owner: 'claude_code' });
  assert.deepEqual(nextStep(claude)[1], ['Plan', 'Write it here']);
  action(claude, 'plan').click();
  await claude.flush();
  assert.deepEqual(posts(claude).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/planner', '{}']]);
  assert.equal(nextStep(claude)[1][0], 'Starting…');
  const long = await openDraft(frame, { conversation: { message: 'Long.', url: null } });
  action(long, 'plan').click();
  await long.flush();
  assert.equal(cardOf(long, /^Planning$/).querySelector('[data-tk="fold:message"]')!.getAttribute('aria-expanded'), 'true');
  const jira = await openDraft(frame, {}, { task: { text: frame, sha256: SHA, mtime: null, jira_source: 'https://jira.example.com/browse/T-1' } });
  assert.deepEqual([nextStep(jira)[1], cardOf(jira, /^Planning$/)], [['Write it here'], undefined]);
  assert.equal(action(jira, 'refresh').textContent, 'Refresh');
});

test('ticket client: Go on in ChatGPT stands only for a saved conversation of ChatGPT', async () => {
  const cases: Array<[string | null, string[]]> = [
    ['https://chatgpt.com/c/one', ['Go on in ChatGPT ↗ https://chatgpt.com/c/one']],
    ['https://chatgpt.com/g/g-p-12-factory/c/two', ['Go on in ChatGPT ↗ https://chatgpt.com/g/g-p-12-factory/c/two']],
    ...[`${URL_PREFIX}Plan`, 'https://chatgpt.com/', 'https://chatgpt.com/c/', 'https://chatgpt.com/g//c/two', 'https://chatgpt.com/g/project', 'https://chatgpt.com/share/one', 'https://chatgpt.com/c/one/more',
      'http://chatgpt.com/c/one', 'https://claude.ai/code/session_A', null].map((chat): [string | null, string[]] => [chat, []]),
  ];
  for (const [chat, links] of cases) {
    const page = await openDraft(DRAFTED, { planning_chat: chat });
    assert.deepEqual(nextStep(page), [READY_WORDS, ['It is ready: check it', ...links]], String(chat));
    // The text is there, so the Planning card keeps its own action.
    assert.match(cardOf(page, /^Planning$/).textContent, /Plan ↗/);
  }
});

test('ticket client: a planner that waits comes first: Answer opens its session, also beside a saved chat; without a valid link the card says where the session is', async () => {
  const session = (link: string | null) => ({ planner_session: { name: 'plan-T-1', started_at: '2026-11-05T10:00:00.000Z', link, result_of: null } });
  const asks = { owner: 'claude_code', planner_waiting_since: '2026-11-05T11:00:00.000Z', planning_chat: 'https://chatgpt.com/c/one' };
  const open = await openDraft(DRAFTED, asks, session('https://claude.ai/code/session_A'));
  assert.deepEqual(nextStep(open), [['The planner asks you something.'], ['Answer ↗ https://claude.ai/code/session_A']]);
  for (const link of [null, 'https://claude.ai/code/x?y=1', 'javascript:alert(1)']) {
    const page = await openDraft(DRAFTED, asks, session(link));
    assert.deepEqual(nextStep(page), [['The planner asks you something.', 'Find its session under the name "plan-T-1" in the Claude app or on claude.ai/code.'], []], String(link));
  }
  const unknown = await openDraft(DRAFTED, asks);
  assert.deepEqual(nextStep(unknown), [['The planner asks you something.', 'Find its session in the Claude app or on claude.ai/code.'], []]);
});

test('ticket client: a draft with the older mark says how its screenshots are finished, also with both marks and without plan checks; without plan checks a draft with text says how to end it; automatic checks off still offer the ready action', async () => {
  const screenshots = 'Add any missing screenshots. In Edit, link the screenshots, remove the draft mark and save.';
  const direct = completeTaskContent('T-1', 'Ticket T-1', 'main', 'Say hello.', 'It says hello.', 'own', true);
  for (const text of [direct, direct.replace(OLD_DRAFT_MARKER, `${OLD_DRAFT_MARKER}\n\n${DRAFT_MARKER}`)]) {
    for (const check of [summary(), undefined]) {
      const page = await openDraft(text, { check });
      assert.deepEqual(nextStep(page), [[READY_WORDS[0], screenshots], ['Edit']]);
      assert.equal(imagesCard(page).textContent.endsWith(IMAGE_LIMITS), true);
      action(page, 'write').click();
      assert.deepEqual([page.$('tkText').value, page.document.activeElement], [text, page.$('tkText')]);
    }
  }
  const row = draftRow();
  delete (row as Record<string, unknown>).check;
  const none = await openTicketPage([row], payload(row, written(DRAFTED, { check: null })));
  assert.deepEqual(nextStep(none), [[READY_WORDS[0], 'Plan checks are unavailable. To finish the draft, remove its draft mark in Edit and save.'], ['Edit']]);
  // A check that could not be read is no missing service.
  for (const extra of [{ check: null }, {}]) {
    assert.deepEqual(nextStep(await openDraft(DRAFTED, extra, { check_automatic: false })), [READY_WORDS, ['It is ready: check it']]);
  }
});

test('ticket client: It is ready saves the text without its marks against the version read, once for two presses, then asks once for the check, and shows the text that the server saved, with nothing unsaved', async () => {
  const text = `${draftContent('T-1', 'Ticket T-1', 'main', 5).replace(DRAFT_MARKER, `${DRAFT_MARKER}\n\n${DRAFT_MARKER}`)}\nThe words.\n`.replaceAll('\n', '\r\n');
  const sent = text.replaceAll(`${DRAFT_MARKER}\r\n`, '');
  const page = await openDraft(text);
  editTab(page);
  action(page, 'ready').click();
  assert.deepEqual([action(page, 'ready').textContent, action(page, 'ready').getAttribute('aria-disabled')], ['Saving…', 'true']);
  action(page, 'ready').click();
  // Nothing is taken while the save is on its way.
  assert.equal((page.$('tkText') as unknown as { readOnly: boolean }).readOnly, true);
  type(page, 'Typed meanwhile.');
  assert.equal(page.$('tkText').value, text);
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, JSON.parse(request.body!)]), [['api/tickets/app/T-1/task', { content: sent, sha256: SHA }]]);
  // The list of tickets can come before the reply: the card stays until the save is answered.
  page.streams.at(-1)!.emit('tickets', { tickets: [{ ...draftRow(), draft: false }], archived: [], queue: null });
  await page.flush();
  const early = reads(page).length;
  assert.equal(action(page, 'ready').textContent, 'Saving…');
  posts(page)[0]!.respond(200, { ok: true, result: { path: 'p', status: 'replaced', bytes: 1, sha256: SAVED_SHA } });
  await page.flush();
  assert.deepEqual(posts(page).slice(1).map((request) => [request.path, request.body]), [['api/tickets/app/T-1/check', '{}']]);
  assert.equal(root(page).querySelector('.tk-next'), null);
  // A read from before the save says nothing. Until the read after it comes, typing is not taken.
  reads(page)[early - 1]!.respond(200, payload(draftRow(), written(text)));
  await page.flush();
  assert.match(cardOf(page, /^The plan/).textContent, /Reading the saved plan…/);
  type(page, 'Typed meanwhile.');
  assert.deepEqual([page.$('tkText').value, action(page, 'approve').disabled], [sent, true]);
  posts(page)[1]!.respond(200, { ok: true, result: { started: true } });
  await page.flush();
  assert.match(said(page), /^Plan saved\. Checking app\/T-1: a read-only session reads the plan/);
  const saved = sent.replace('# Jira estimate T-1: 5\r\npoints: 5\r\n', '').replace('---\r\n\r\n', '# Jira estimate T-1: 5\r\npoints: 5\r\n---\r\n\r\n').replace('The words.', 'The words, as saved.');
  reads(page).at(-1)!.respond(200, payload({ ...draftRow(), draft: false }, { task: { text: saved, sha256: SAVED_SHA, mtime: null, jira_source: null } }));
  await page.flush();
  assert.deepEqual([page.$('tkText').value, (page.$('tkText') as unknown as { readOnly: boolean }).readOnly, action(page, 'save').disabled], [saved, false, true]);
  assert.doesNotMatch(cardOf(page, /^The plan/).textContent, /Unsaved changes|Reading/);
  // The next save starts from the version read.
  type(page, `${saved}More.`);
  action(page, 'save').click();
  await page.flush();
  assert.equal(JSON.parse(posts(page)[2]!.body!).sha256, SAVED_SHA);
  assert.equal(posts(page).length, 3);
});

test('ticket client: the ready action is absent while the editor holds unsaved text and while screenshots are added, also after another page; undoing the change brings it back without a new textarea', async () => {
  const page = await openDraft(DRAFTED.replaceAll('\n', '\r\n'));
  editTab(page);
  const box = page.$('tkText');
  type(page, `${DRAFTED}More.`);
  assert.deepEqual([action(page, 'ready'), nextStep(page)[1]], [undefined, ['Save or undo your changes first.']]);
  // A textarea gives LF alone.
  type(page, DRAFTED);
  assert.deepEqual([nextStep(page)[1], action(page, 'save').disabled, page.$('tkText') === box, page.document.activeElement], [['It is ready: check it'], true, true, box]);
  box.dispatch('paste', { clipboardData: { files: [new File([PNG], 'image.png', { type: 'image/png' })], types: ['Files'] } });
  await page.flush();
  assert.deepEqual([action(page, 'ready'), nextStep(page)[1]], [undefined, ['Wait until the screenshots are attached.']]);
  // Another plan and back: the upload still runs.
  page.streams.at(-1)!.emit('tickets', { tickets: [draftRow(), ticket('T-2')], archived: [], queue: null, changed: [] });
  for (const name of ['T-2', 'T-1']) {
    page.location.hash = `#app/${name}/ticket`;
    page.window.dispatch('hashchange');
    await page.flush();
  }
  reads(page).at(-1)!.respond(200, payload(draftRow(), written(DRAFTED)));
  await page.flush();
  assert.equal(action(page, 'ready'), undefined);
  posts(page)[0]!.respond(200, { ok: true, result: { name: '1.png' } });
  await page.flush();
  assert.deepEqual([nextStep(page)[1], posts(page).length], [['It is ready: check it'], 1]);
});

test('ticket client: a save that is refused, lost or answered without a version sends no check and gives the same text back to the editor; a changed version offers Reload', async () => {
  const uncertain = /^The save failed \(.*\); it may have been written\. Reload the page to see the plan as it is\.$/;
  const ends: Array<[(request: FetchRequest) => void, RegExp]> = [
    [(request) => request.respond(409, { ok: false, error: { code: 'job_active', message: 'The job for app/T-1 is working.' } }), /^job_active: The job for app\/T-1 is working\.$/],
    [(request) => request.fail(), uncertain], [(request) => request.respond(200, { ok: true, result: { status: 'replaced' } }), uncertain], [(request) => request.respond(200, 'no JSON'), uncertain],
    // A version is the 64 hexadecimal digits of a digest and nothing else.
    ...['invalid', 'b'.repeat(63), `${SAVED_SHA}\n`, 7].map((sha256): [(request: FetchRequest) => void, RegExp] => [(request) => request.respond(200, { ok: true, result: { status: 'replaced', sha256 } }), uncertain]),
    [(request) => request.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } }), /^Not saved: the plan changed since this page read it\. Reload it to edit the current version\.$/],
  ];
  for (const [end, message] of ends) {
    const page = await openDraft();
    editTab(page);
    action(page, 'ready').click();
    await page.flush();
    type(page, 'Typed meanwhile.');
    end(posts(page)[0]!);
    await page.flush();
    assert.match(said(page), message);
    assert.deepEqual([posts(page).length, reads(page).length, page.$('tkText').value, (page.$('tkText') as unknown as { readOnly: boolean }).readOnly], [1, 1, DRAFTED, false]);
    const changed = said(page).startsWith('Not saved');
    assert.deepEqual([action(page, 'reload')?.textContent, action(page, 'ready')?.textContent], changed ? ['Reload', undefined] : [undefined, 'It is ready: check it']);
    type(page, `${DRAFTED}More.`);
    assert.equal(page.$('tkText').value, `${DRAFTED}More.`);
    assert.equal(action(page, 'save').disabled, false);
  }
});

test('ticket client: after It is ready met a changed version, a read in the background keeps the refusal, the text and the focus on Reload, whether it began before the refusal or after it; only Reload takes the new version', async () => {
  const theirs = `${DRAFTED}Theirs.\n`;
  const newer = { task: { text: theirs, sha256: 'c'.repeat(64), mtime: null, jira_source: null } };
  for (const before of [true, false]) {
    const page = await openDraft();
    editTab(page);
    // The competing write brings a new list of tickets, which reads the plan again.
    const listed = async (): Promise<void> => {
      page.streams.at(-1)!.emit('tickets', { tickets: [draftRow()], archived: [], queue: null });
      await page.flush();
    };
    action(page, 'ready').focus();
    action(page, 'ready').click();
    await page.flush();
    if (before) {
      await listed();
    }
    posts(page)[0]!.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } });
    await page.flush();
    if (!before) {
      await listed();
    }
    assert.equal(reads(page).length, 2);
    reads(page)[1]!.respond(200, payload(draftRow(), newer));
    await page.flush();
    assert.match(cardOf(page, /^The plan/).querySelector('.notline')!.textContent, /^Not saved: the plan changed since this page read it/);
    assert.deepEqual([page.$('tkText').value, page.document.activeElement, action(page, 'ready')], [DRAFTED, action(page, 'reload'), undefined]);
    // The same text can be edited, and undoing that does not take the refusal away.
    type(page, `${DRAFTED}More.`);
    type(page, DRAFTED);
    await listed();
    reads(page)[2]!.respond(200, payload(draftRow(), newer));
    await page.flush();
    assert.equal(page.$('tkText').value, DRAFTED);
    action(page, 'reload').click();
    await page.flush();
    reads(page)[3]!.respond(200, payload(draftRow(), newer));
    await page.flush();
    assert.deepEqual([page.$('tkText').value, action(page, 'reload'), action(page, 'ready').textContent, posts(page).length], [theirs, undefined, 'It is ready: check it', 1]);
    action(page, 'ready').click();
    await page.flush();
    assert.equal(JSON.parse(posts(page)[1]!.body!).sha256, 'c'.repeat(64));
  }
});

test('ticket client: after a confirmed save a read that fails keeps the editor closed: Retry reads again and sends nothing else, and leaving the page does not open it', async () => {
  const page = await openDraft();
  editTab(page);
  action(page, 'ready').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { sha256: SAVED_SHA } });
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { started: true } });
  reads(page)[1]!.respond(500, '');
  await page.flush();
  assert.match(cardOf(page, /^The plan/).querySelector('.notline')!.textContent, /^The plan is saved, but the page could not read it back\. The ticket could not be read \(HTTP 500\)\. You can edit it again once it is read\. Retry$/);
  const closed = (): void => {
    type(page, 'Typed meanwhile.');
    assert.notEqual(page.$('tkText').value, 'Typed meanwhile.');
  };
  closed();
  action(page, 'read-again').click();
  await page.flush();
  assert.deepEqual([reads(page).length, posts(page).length, action(page, 'read-again')], [3, 2, undefined]);
  closed();
  reads(page)[2]!.fail();
  await page.flush();
  // Away and back: the page reads by itself, and only that read opens the editor.
  head(page).querySelector('[data-back]')!.click();
  page.location.hash = '#app/T-1/ticket';
  page.window.dispatch('hashchange');
  await page.flush();
  closed();
  const text = DRAFTED.replace(`${DRAFT_MARKER}\n`, '');
  reads(page).at(-1)!.respond(200, payload({ ...draftRow(), draft: false }, { task: { text, sha256: SAVED_SHA, mtime: null, jira_source: null } }));
  await page.flush();
  type(page, `${text}More.`);
  assert.deepEqual([page.$('tkText').value, action(page, 'save').disabled, posts(page).length], [`${text}More.`, false, 2]);
});

test('ticket client: after a confirmed save an answer without the saved version or without what the page draws is a failed read: the editor stays closed with Retry until a whole answer comes, and nothing is sent again', async () => {
  const text = DRAFTED.replace(`${DRAFT_MARKER}\n`, '');
  const row = { ...draftRow(), draft: false };
  const whole = payload(row, { task: { text, sha256: SAVED_SHA } });
  const { sha256: _version, ...unversioned } = whole.task;
  const output = { paraphrase: 'p', findings: [], files: [], verdict: 'ready' };
  const check = (record: unknown, extra: Record<string, unknown> = {}) => ({ ...whole, check: { ...whole.check, check: record, ...extra } });
  const round = { ended_at: '2026-11-05T12:00:00.000Z', mode: 'full', verdict: 'ready', cost_usd: null };
  const rounds = (list: unknown, extra: Record<string, unknown> = {}) => ({ ...whole, check_rounds: 1, check_usd: 0.4, check_usd_complete: true, check_round_list: list, ...extra });
  const broken: unknown[] = [
    ...[undefined, null, {}, [null], [7], [{}], [round, null], ...[{ ended_at: null }, { mode: 'half' }, { verdict: null }, { verdict: 'toString' }, { cost_usd: '0.40' }].map((wrong) => [{ ...round, ...wrong }])].map((list) => rounds(list)),
    ...[{ check_rounds: '1' }, { check_usd: null }, { check_usd_complete: undefined }].map((wrong) => rounds([round], wrong)),
    ...[undefined, [null], [{ workspace: 'app', ticket: 'T-2' }]].map((lands) => ({ ...whole, ticket: { ...row, lands_after: lands } })),
    ...[undefined, [null], [{}]].map((attachments) => ({ ...whole, ticket: { ...row, attachments } })),
    null, {}, { task: { text } }, { task: whole.task }, { ...whole, task: unversioned },
    ...[null, '', 7, 'b'.repeat(63), 'B'.repeat(64), `${SAVED_SHA}\n`].map((sha256) => ({ ...whole, task: { ...whole.task, sha256 } })),
    { ...whole, task: { ...whole.task, text: null } }, { ...whole, task: { ...whole.task, jira_source: undefined } },
    { ...whole, ticket: null }, { ...whole, ticket: { ...row, ticket: 'T-2' } },
    { ...whole, plan: null }, { ...whole, plan: {} }, { ...whole, plan: { ...whole.plan, files: null } }, { ...whole, plan: { ...whole.plan, files: [{}] } }, { ...whole, plan: { ...whole.plan, points: '8' } },
    { ...whole, history: undefined }, { ...whole, history: [null] },
    { ...whole, check: undefined }, { ...whole, check: {} }, check({}), check({ output: { ...output, findings: null } }), check({ output: { ...output, verdict: 'perhaps' } }), check({ output, codex: {} }),
    check(null, { step_lines: [null] }), check(null, { own_steps: [{ id: 'own' }] }), check(null, { points_proposal: null }),
  ];
  const page = await openDraft();
  editTab(page);
  action(page, 'ready').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { sha256: SAVED_SHA } });
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { started: true } });
  await page.flush();
  for (const [index, answer] of broken.entries()) {
    const name = `answer ${index}: ${JSON.stringify(answer)}`;
    assert.equal(reads(page).length, index + 2, name);
    reads(page).at(-1)!.respond(200, answer);
    await page.flush();
    assert.equal(cardOf(page, /^The plan/).querySelector('.notline')?.textContent,
      'The plan is saved, but the page could not read it back. The ticket could not be read (the answer is incomplete). You can edit it again once it is read. Retry', name);
    type(page, 'Typed meanwhile.');
    assert.deepEqual([page.$('tkText').value, (page.$('tkText') as unknown as { readOnly: boolean }).readOnly], [text, true], name);
    action(page, 'read-again').click();
    await page.flush();
  }
  // The check has a read of its own when the list of tickets changes. A broken answer to it leaves Retry usable.
  reads(page).at(-1)!.respond(200, null);
  await page.flush();
  for (const answer of [{}, { ...whole.check, check: {} }, { ...whole.check, own_steps: [null] }]) {
    page.streams.at(-1)!.emit('tickets', { tickets: [row], archived: [], changed: [{ workspace: 'app', ticket: 'T-1' }] });
    await page.flush();
    page.requests.filter((request) => request.method === 'GET' && request.path === 'api/tickets/app/T-1/check').at(-1)!.respond(200, answer);
    await page.flush();
    reads(page).at(-1)!.respond(200, null);
    await page.flush();
    const before = reads(page).length;
    action(page, 'read-again').click();
    await page.flush();
    assert.equal(reads(page).length, before + 1, JSON.stringify(answer));
    reads(page).at(-1)!.respond(200, null);
    await page.flush();
  }
  action(page, 'read-again').click();
  await page.flush();
  reads(page).at(-1)!.respond(200, rounds([round]));
  await page.flush();
  assert.match(section(page, 'Plan checks').textContent, /1 round · \$0\.40.* · full · ready · —$/);
  assert.deepEqual([action(page, 'read-again'), (page.$('tkText') as unknown as { readOnly: boolean }).readOnly, posts(page).length], [undefined, false, 2]);
  // The next save names the version that was read.
  type(page, `${text}More.`);
  action(page, 'save').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page)[2]!.body!), { content: `${text}More.`, sha256: SAVED_SHA });
  // A page that has read nothing yet says it too.
  const first = await openTicketPage([row], { task: { text } });
  assert.match(root(first).textContent, /The ticket could not be read \(the answer is incomplete\)\.Try again/);
});

test('ticket client: a check that does not start after the save, or whose reply does not say that it started, says that the plan is saved and what is known, is not sent again, and the plan stays', async () => {
  const uncertain = 'Plan saved. The check may have started. Reload to see its state.';
  const ends: Array<[(request: FetchRequest) => void, string]> = [
    [(request) => request.respond(409, { ok: false, error: { code: 'workflow_invalid', message: 'The workflow cannot be read.' } }), 'Plan saved. The check did not start: The workflow cannot be read.'],
    [(request) => request.respond(409, { ok: false, error: { code: 'check_running', message: 'A Task check of app/T-1 is already running.' } }), 'Plan saved. A check of this ticket is already running.'],
    [(request) => request.fail(), uncertain], [(request) => request.respond(200, 'no JSON'), uncertain],
    ...[null, {}, { started: false }, { started: 'true' }].map((result): [(request: FetchRequest) => void, string] => [(request) => request.respond(202, { ok: true, result }), uncertain]),
  ];
  for (const [end, message] of ends) {
    const page = await openDraft();
    action(page, 'ready').click();
    await page.flush();
    posts(page)[0]!.respond(200, { ok: true, result: { sha256: SAVED_SHA } });
    await page.flush();
    end(posts(page)[1]!);
    await page.flush();
    assert.equal(said(page), message);
    const text = DRAFTED.replace(`${DRAFT_MARKER}\n`, '');
    reads(page).at(-1)!.respond(200, payload({ ...draftRow(), draft: false }, { task: { text, sha256: SAVED_SHA, mtime: null, jira_source: null } }));
    await page.flush();
    assert.deepEqual([posts(page).length, root(page).querySelector('.tk-next'), action(page, 'check').disabled, preview(page)], [2, null, false, 'T-1: Ticket T-1The words of the plan.']);
  }
});

test('ticket client: the focus follows the ready action to the plan or to Reload, and stays where the user put it or on another page', async () => {
  const pressed = async (): Promise<Page> => {
    const page = await openDraft();
    action(page, 'ready').focus();
    action(page, 'ready').click();
    await page.flush();
    assert.equal(page.document.activeElement, action(page, 'ready'));
    return page;
  };
  const save = async (page: Page): Promise<void> => {
    posts(page)[0]!.respond(200, { ok: true, result: { sha256: SAVED_SHA } });
    await page.flush();
  };
  const refuse = async (page: Page): Promise<void> => {
    posts(page)[0]!.respond(409, { ok: false, error: { code: 'task_changed', message: 'changed' } });
    await page.flush();
  };
  const ready = await pressed();
  await save(ready);
  assert.equal(ready.document.activeElement?.textContent, 'The plan');
  const conflict = await pressed();
  await refuse(conflict);
  assert.equal(conflict.document.activeElement, action(conflict, 'reload'));
  // The user went to another control meanwhile.
  const moved = await pressed();
  action(moved, 'menu').focus();
  await save(moved);
  assert.equal(moved.document.activeElement, action(moved, 'menu'));
  // The user left the page and came back: the save and the check go on, the focus stays.
  for (const end of [save, refuse]) {
    const left = await pressed();
    head(left).querySelector('[data-back]')!.click();
    left.location.hash = '#app/T-1/ticket';
    left.window.dispatch('hashchange');
    await left.flush();
    action(left, 'ready').focus();
    const at = left.document.activeElement;
    await end(left);
    assert.notEqual(left.document.activeElement?.textContent, 'The plan');
    assert.notEqual(left.document.activeElement?.textContent, 'Reload');
    assert.equal(at?.textContent, 'Saving…');
    assert.equal(posts(left).length, end === save ? 2 : 1);
  }
});
