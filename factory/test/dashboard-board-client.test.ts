// Behaviour of the v3 board in static/board.js (SF-046, SF-077), run under node:vm against the fake page
// of test/support/fake-dom.ts: the five columns from the job states and the tickets, Done's last
// eight, each card kind (the Now line and the tool calls, the reason and the one button of STOPS for
// every stop code, ready, paused, done), the iteration shown, the cost and the elapsed time, the
// Queue card's Start with its confirmation, refusal and unknown outcome, the Queue card opening the
// planned ticket's page (SF-081; the page itself is in dashboard-ticket-client.test.ts), the workspace filter, the job's full page and the routing by the URL hash, the keys, the
// 15 s read of api/jobs, the toast, the run queue (SF-071: the stepper, the status line, the queued cards, the
// toggle, the failed start, drag and drop and Alt+Up/Down; hidden without a queue), and no inline style or
// prototype-only part; SF-084: the dependency chips and their states, Needed by, the highlight, the
// chip's focus, the cycle line, the workspace stripe and chip, the filter chips and the ⋯ menu; SF-226: the home beside the board
// (#home: the Home and Board tabs, Needs you oldest first with the board's buttons, the Coordinator card moved to the view
// shown, the home's keys); Zen's screen on the Coordinator card (its lights, the request for a status
// a click sends, thinking while it is open, the line after 2 minutes, the speech) and its pictures in
// the docs. Script checks, not browser acceptance: the manual steps are in factory/README.md.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { type WorkspaceColor, workspaceColor } from '../src/registry.js';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page, readScripts } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';
const COLUMNS = ['queue', 'implementing', 'reviewing', 'you', 'done'] as const;
const LISTS: Record<(typeof COLUMNS)[number], string> = { queue: 'qlist', implementing: 'list-implementing', reviewing: 'list-reviewing', you: 'list-you', done: 'list-done' };
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60000).toISOString();

// The job as the server sends it: with its stop's row, its actions and their availability (SF-129).
function job(ticket: string, state: string, extra: Record<string, unknown> = {}) {
  return served({
    workspace: 'app', ticket, branch: `${ticket}-demo`, base: 'main', state, iteration: 1, mr_attempts: 0,
    updated_at: minutesAgo(4), created_at: '2026-11-01T10:00:00.000Z', error: null,
    prepared_commit: state === 'ready_for_human_review' ? 'a'.repeat(40) : null, worktree: state === 'ready_for_human_review' ? null : `/wt/${ticket}`,
    fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Title of ${ticket}`, cost_usd: null, review: null, review_ended_at: null, gate: null,
    now: null, tool_calls: 0, stop: null, ...extra,
  });
}

function detail(row: ReturnType<typeof job>) {
  return servedDetail({ job: row, iterations: [], mr: false, gate: true, history: [] });
}

function ticket(key: string, extra: Record<string, unknown> = {}) {
  const [workspace, name] = key.split('/') as [string, string];
  return { workspace, ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, job: null, conversation: { message: 'm', url: null }, queue_retry: null, ...extra };
}

// The colour as the server sends it (SF-084): the configured one, else the hash of the name.
// Its label only when given, as the server leaves the key out without one.
const workspace = (name: string, color?: WorkspaceColor, label?: string) => ({
  name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: workspaceColor(name, color), ...(label !== undefined ? { label } : {}),
});

type Job = ReturnType<typeof job>;

// answer.jobs off leaves later api/jobs reads to the test; answer.confirm: the details' confirm_actions.
// globals: names added to the page's context (a localStorage, a matchMedia: SF-119).
async function openBoard(jobs: Job[], tickets: ReturnType<typeof ticket>[], workspaces = [workspace('app')], hash = '', answer: { jobs: boolean; confirm?: string[] } = { jobs: true }, globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return answer.jobs ? { jobs } : undefined;
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    const found = match ? jobs.find((row) => row.ticket === match[2]) : undefined;
    return found ? { ...detail(found), ...(answer.confirm !== undefined ? { confirm_actions: answer.confirm } : {}) } : undefined;
  }, undefined, globals);
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces });
  stream.emit('tickets', { tickets, archived: [] });
  await page.flush();
  return page;
}

const isCard = (child: unknown): child is FakeElement => (child as FakeElement).classList?.contains('card') === true;
const cards = (page: Page, column: (typeof COLUMNS)[number]): FakeElement[] => page.$(LISTS[column]).children.filter(isCard);
const keyOfCard = (item: FakeElement): string => item.dataset.open ?? item.dataset.ticket!;
const keys = (page: Page, column: (typeof COLUMNS)[number]): string[] => cards(page, column).map(keyOfCard);
const card = (page: Page, key: string): FakeElement => COLUMNS.flatMap((column) => cards(page, column)).find((item) => keyOfCard(item) === key)!;
const buttons = (item: FakeElement): FakeElement[] => item.all().filter((element) => element.tagName === 'BUTTON');
const labels = (item: FakeElement): string[] => buttons(item).map((element) => element.textContent);
const button = (item: FakeElement, label: string): FakeElement | undefined => buttons(item).find((element) => element.textContent === label);
const part = (item: FakeElement, className: string): FakeElement | undefined => item.all().find((element) => element.classList.contains(className));
const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const jobReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs');
const onJobPage = (page: Page): boolean => !page.$('job').hidden && page.$('board').hidden;

test('board client: the five columns follow the states, the Queue holds the planned tickets, the headers count, Done shows the last eight', async () => {
  const states = ['starting', 'working', 'awaiting_review', 'preparing_mr', 'needs_human', 'ready_for_human_review', 'paused', 'pushed', 'aborted', 'failed'];
  const jobs = states.map((state, index) => job(`J-${index}`, state));
  const page = await openBoard(jobs, [ticket('app/T-1', { draft: true }), ticket('app/T-2', { job: 'failed' })]);
  assert.deepEqual(keys(page, 'queue'), ['app/T-1', 'app/T-2']);
  assert.deepEqual(keys(page, 'implementing').sort(), ['app/J-0', 'app/J-1']);
  assert.deepEqual(keys(page, 'reviewing').sort(), ['app/J-2', 'app/J-3']);
  assert.deepEqual(keys(page, 'you').sort(), ['app/J-4', 'app/J-5', 'app/J-6']);
  assert.deepEqual(keys(page, 'done').sort(), ['app/J-7', 'app/J-8', 'app/J-9']);
  assert.deepEqual(COLUMNS.map((column) => page.$(`count-${column}`).textContent), ['2', '2', '2', '3', '3']);
  // The column headings and the top bar: "N wait for you", the pill's "M running", and the page title.
  assert.deepEqual(page.document.querySelectorAll('#cols .col h2').map((heading) => heading.textContent), ['Queue 2', 'Implementing 2', 'Reviewing 2', 'Your turn 3', 'Done 3']);
  assert.deepEqual([page.$('waits').hidden, page.$('waits').textContent, page.$('health-run').textContent], [false, '3 wait for you', '4 running']);
  // Connected: the pill's stream is live; not connected: down (red after 30 s: dashboard-health-client.test.ts).
  assert.equal(page.$('health-light').dataset.stream, 'live');
  page.streams.at(-1)!.emit('error');
  assert.equal(page.$('health-light').dataset.stream, 'down');
  assert.equal(page.document.title, '(3) Software Factory');
  // A card: the key, the title (the branch without one); the Queue's card the last job's state.
  assert.match(card(page, 'app/J-1').textContent, /^J-1/);
  assert.equal(part(card(page, 'app/J-1'), 'title')!.textContent, 'Title of J-1');
  assert.match(card(page, 'app/T-2').textContent, /last job failed/);
  // An empty column says so: the Queue with Planned's text, the others with the prototype's.
  page.streams.at(-1)!.emit('tickets', { tickets: [], archived: [] });
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  assert.deepEqual(COLUMNS.map((column) => page.$(LISTS[column]).children.map((child) => [(child as FakeElement).className, child.textContent])), [
    [['empty', 'No ticket waits to start.']], [['empty', 'Nothing is being implemented.']], [['empty', 'Nothing is in review.']],
    [['empty', 'Nothing waits for you.']], [['empty', 'No finished job.']],
  ]);
  assert.deepEqual([page.$('waits').hidden, page.$('health-run').textContent, page.document.title], [true, '0 running', 'Software Factory']);
  // Without SF-071 the Queue has no queued part: no empty-queue line, no "Not queued" divider.
  assert.equal(page.document.querySelectorAll('#qlist .qdiv').length, 0);

  // Done: pushed, aborted and failed, the most recent first, the last eight, then Show all and back.
  const done = Array.from({ length: 12 }, (_, index) => job(`D-${String(index).padStart(2, '0')}`, ['pushed', 'aborted', 'failed'][index % 3]!, { updated_at: `2026-11-01T10:${String(index).padStart(2, '0')}:00.000Z`, title: null }));
  page.streams.at(-1)!.emit('jobs', { jobs: done });
  assert.equal(page.$('count-done').textContent, '12');
  assert.deepEqual(keys(page, 'done'), ['app/D-11', 'app/D-10', 'app/D-09', 'app/D-08', 'app/D-07', 'app/D-06', 'app/D-05', 'app/D-04']);
  assert.equal(part(card(page, 'app/D-11'), 'title')!.textContent, 'D-11-demo');
  assert.deepEqual([page.$('done-all').hidden, page.$('done-all').className, page.$('done-all').textContent], [false, 'linkish', 'Show all 12']);
  page.$('done-all').click();
  assert.equal(keys(page, 'done').length, 12);
  assert.equal(page.$('done-all').textContent, 'Show the last 8');
  page.$('done-all').click();
  assert.equal(keys(page, 'done').length, 8);
});

test('board client: one column per ticket: a pushed one only in Done, a failed or aborted one in the Queue with Start, an active one once', async () => {
  // The tickets list says what the jobs were when it was read; the jobs list is newer (W-1 was
  // started again since). A failed job whose Task file is archived has no Queue card: it stays
  // in Done.
  const jobs = [job('P-1', 'pushed'), job('F-1', 'failed', { error: { code: 'boom', message: 'it broke' } }), job('A-1', 'aborted'), job('W-1', 'working'), job('X-1', 'failed')];
  const tickets = [ticket('app/A-1', { job: 'aborted' }), ticket('app/F-1', { job: 'failed' }), ticket('app/N-1'), ticket('app/P-1', { job: 'pushed' }), ticket('app/W-1', { job: 'failed' })];
  const page = await openBoard(jobs, tickets);
  assert.deepEqual(keys(page, 'queue'), ['app/A-1', 'app/F-1', 'app/N-1']);
  assert.deepEqual(keys(page, 'implementing'), ['app/W-1']);
  assert.deepEqual(keys(page, 'done').sort(), ['app/P-1', 'app/X-1']);
  assert.deepEqual(COLUMNS.map((column) => page.$(`count-${column}`).textContent), ['3', '1', '0', '0', '2']);
  const all = COLUMNS.flatMap((column) => keys(page, column));
  assert.equal(new Set(all).size, all.length);
  // Every Done card, whatever its state, has one Archive (SF-192), its Task file active or not: never
  // Archive ticket. It opens the job's page with its confirmation; the job's route archives the job
  // and its active Task file.
  assert.deepEqual(labels(card(page, 'app/X-1')), ['Archive']);
  assert.deepEqual(labels(card(page, 'app/P-1')), ['Create merge request…', 'Merged — archive', 'Archive']);
  button(card(page, 'app/P-1'), 'Archive')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(jobs[0]!));
  await page.flush();
  assert.equal(page.location.hash, '#app/P-1');
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent, page.$('confirm-text').textContent, page.$('confirm-ok').textContent], [
    false, 'Archive app/P-1?', 'Archive the job: its worktree is removed and it leaves the board. The branch and its commits stay.', 'Archive',
  ]);
  assert.deepEqual(posts(page), []);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/P-1/archive', '{}']]);
  for (const [key, mark] of [['app/F-1', 'last job failed'], ['app/A-1', 'last job aborted']] as const) {
    const item = card(page, key);
    assert.ok(button(item, 'Start'), key);
    assert.equal(button(item, mark)!.className, 'tag', key);
  }
  assert.doesNotMatch(card(page, 'app/N-1').textContent, /last job/);
  // The mark opens the last job's page.
  button(card(page, 'app/F-1'), 'last job failed')!.click();
  await page.flush();
  assert.equal(page.location.hash, '#app/F-1');
  assert.ok(onJobPage(page));
  // A job pushed since the tickets were read leaves the Queue at once.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('P-1', 'pushed'), job('F-1', 'pushed'), job('A-1', 'aborted'), job('W-1', 'working'), job('X-1', 'failed')] });
  assert.deepEqual(keys(page, 'queue'), ['app/A-1', 'app/N-1']);
  assert.deepEqual(keys(page, 'done').sort(), ['app/F-1', 'app/P-1', 'app/X-1']);
});

test('board client: a Queue card: the check chip, Start (secondary), Task and the ⋯ menu with Check, Archive and Delete…; a skeleton waits for the plan', async () => {
  const check = (extra: Record<string, unknown> = {}) => ({ state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked', ...extra });
  const page = await openBoard([], [
    ticket('app/T-1', { draft: true, check: check() }), ticket('app/T-2', { check: check({ state: 'ready', start_note: null }) }), ticket('app/T-3'),
  ]);
  const chip = (item: FakeElement) => part(item, 'cnote')!;
  const skeleton = card(page, 'app/T-1');
  assert.equal(chip(skeleton).textContent, 'draft');
  assert.match(part(skeleton, 'act')!.textContent, /^waiting for the plan/);
  // The check note twice: on the first line, and under the title for a card too narrow (CSS).
  assert.deepEqual(labels(skeleton), ['draft', 'draft', 'Task', '⋯', 'Archive', 'Delete…']);
  const ready = card(page, 'app/T-2');
  assert.equal(chip(ready).textContent, 'check: ready');
  assert.deepEqual(buttons(ready).map((element) => [element.textContent, element.className]), [
    ['check: ready', 'tag cnote'], ['check: ready', 'tag cnote below'], ['Start', 'btn small'], ['Task', 'btn small'], ['⋯', 'btn small more'],
    ['Check', 'btn small'], ['Archive', 'btn small'], ['Delete…', 'btn small danger'],
  ]);
  // In the Queue no button is primary (SF-084): the only solid ones are Your turn's.
  assert.deepEqual(['app/T-1', 'app/T-2', 'app/T-3'].map((key) => buttons(card(page, key)).filter((element) => element.classList.contains('primary')).length), [0, 0, 0]);
  // Without the Task checks there is no Check.
  assert.deepEqual([chip(card(page, 'app/T-3')).textContent, labels(card(page, 'app/T-3'))], ['not checked', ['not checked', 'not checked', 'Start', 'Task', '⋯', 'Archive', 'Delete…']]);
  // SF-130: a Task that needs no check: both chips say so, titled with the reason; Check stays.
  const small = await openBoard([], [ticket('app/T-4', { check: check({ state: 'not_needed', check_reason: 'small: 2 scope entries, 500 words', start_note: null }) })]);
  assert.deepEqual(buttons(card(small, 'app/T-4')).slice(0, 2).map((element) => [element.textContent, element.getAttribute('title')]), [
    ['check not needed', 'small: 2 scope entries, 500 words'], ['check not needed', 'small: 2 scope entries, 500 words'],
  ]);
  assert.equal(labels(card(small, 'app/T-4')).includes('Check'), true);
  // The ⋯ menu is closed until its button opens it; a click elsewhere or Escape closes it.
  const menu = () => part(card(page, 'app/T-3'), 'cmenu')!;
  const toggle = () => button(card(page, 'app/T-3'), '⋯')!;
  assert.deepEqual([menu().hidden, menu().getAttribute('role'), toggle().getAttribute('aria-expanded'), toggle().getAttribute('aria-haspopup')], [true, 'menu', 'false', 'menu']);
  toggle().click();
  assert.deepEqual([menu().hidden, toggle().getAttribute('aria-expanded'), page.document.activeElement?.textContent], [false, 'true', 'Archive']);
  assert.equal(part(card(page, 'app/T-2'), 'cmenu')!.hidden, true);
  page.key('Escape');
  assert.deepEqual([menu().hidden, page.document.activeElement], [true, toggle()]);
  toggle().click();
  page.$('cols').click();
  assert.equal(menu().hidden, true);
  // Archive and Delete… go through the confirmation and the routes of today.
  toggle().click();
  button(card(page, 'app/T-3'), 'Delete…')!.click();
  assert.deepEqual([page.$('ticket-confirm').hidden, page.$('ticket-confirm-title').textContent, menu().hidden], [false, 'Delete app/T-3?', true]);
  page.$('ticket-cancel').click();
  button(card(page, 'app/T-3'), 'Archive')!.click();
  await page.flush();
  button(card(page, 'app/T-2'), 'Check')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => request.path), ['api/tickets/app/T-3/archive', 'api/tickets/app/T-2/check']);
  // A click on a button does not open the ticket; the check chip and Task open its page (SF-081).
  assert.equal(page.$('ticket').hidden, true);
  chip(card(page, 'app/T-2')).click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.$('board').hidden, page.$('drawer').hidden, page.location.hash], [false, true, true, '#app/T-2/ticket']);
  page.$('ticket').querySelector('[data-back]')!.click();
  button(card(page, 'app/T-3'), 'Task')!.click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-3/ticket']);
});

test('board client: Start asks first, naming the workspace, the ticket and the base; Cancel sends nothing; a refusal shows in the toast as it comes', async () => {
  const page = await openBoard([], [ticket('app/T-1', { draft: true }), ticket('app/T-2', { base: 'develop', job: 'failed' })]);
  assert.equal(button(card(page, 'app/T-1'), 'Start'), undefined);
  const start = button(card(page, 'app/T-2'), 'Start')!;
  assert.equal(start.disabled, false);

  start.click();
  assert.equal(page.$('ticket-confirm').hidden, false);
  assert.equal(page.$('ticket-confirm-title').textContent, 'Start T-2 in app?');
  assert.match(page.$('ticket-confirm-text').textContent, /\.software-factory\/T-2\.md of workspace app: a new branch from develop in its own worktree/);
  assert.equal(page.$('ticket-ok').textContent, 'Start the job');
  // While it is open, the card's buttons are off.
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, true);
  page.$('ticket-cancel').click();
  await page.flush();
  assert.equal(page.$('ticket-confirm').hidden, true);
  assert.equal(posts(page).length, 0);

  // Confirmed: one POST, off while it is out, a second click sends nothing.
  button(card(page, 'app/T-2'), 'Start')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.body, posts(page)[0]!.headers['content-type']], ['api/tickets/app/T-2/start', '{}', 'application/json']);
  assert.match(page.$('toast-text').textContent, /^Starting app\/T-2/);
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, true);
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'branch_exists', message: 'The branch T-2-two already exists in the checkout.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'branch_exists: The branch T-2-two already exists in the checkout.');
  assert.deepEqual([page.$('toast').hidden, page.$('toast').className, page.$('toast').getAttribute('role')], [false, 'err', 'alert']);
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, false);
  assert.equal(posts(page).length, 1);

  // Accepted: the result as text; the card moves when the stream says so.
  button(card(page, 'app/T-2'), 'Start')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { branch: 'T-2-ticket-t-2', state: 'working', check_after_minutes: 15, worktree: '/wt/T-2' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Started app/T-2: branch T-2-ticket-t-2, working. The Implementer runs iteration 1.');
  assert.deepEqual([page.$('toast').className, page.$('toast').getAttribute('role')], ['', 'status']);
  const stream = page.streams.at(-1)!;
  stream.emit('jobs', { jobs: [job('T-2', 'working')] });
  stream.emit('tickets', { tickets: [ticket('app/T-1', { draft: true })], archived: [] });
  assert.deepEqual([keys(page, 'queue'), keys(page, 'implementing')], [['app/T-1'], ['app/T-2']]);
});

test('board client: the toast: ok and info go after 6 s but not while hovered, errors stay until closed, × and Escape close, a new message replaces the old', async () => {
  const page = await openBoard([], [ticket('app/T-2'), ticket('app/T-3')]);
  button(card(page, 'app/T-2'), 'Archive')!.click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-2', path: '.software-factory/archive/T-2.md', jobArchived: false } });
  await page.flush();
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent], [false, 'Archived app/T-2: .software-factory/archive/T-2.md.']);
  // Hovered, it stays; left, it goes 6 s later.
  page.$('toast').dispatch('mouseenter');
  assert.equal(page.tick(6000), 0);
  assert.equal(page.$('toast').hidden, false);
  page.$('toast').dispatch('mouseleave');
  assert.equal(page.tick(6000), 1);
  assert.equal(page.$('toast').hidden, true);
  // An error stays; a new message replaces it; × closes.
  button(card(page, 'app/T-3'), 'Archive')!.click();
  await page.flush();
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'job_active', message: 'A job runs.' } });
  await page.flush();
  assert.equal(page.tick(6000), 0);
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent, page.$('toast').getAttribute('role')], [false, 'job_active: A job runs.', 'alert']);
  page.$('toast-close').click();
  assert.equal(page.$('toast').hidden, true);
  button(card(page, 'app/T-3'), 'Archive')!.click();
  await page.flush();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'job_active', message: 'Still.' } });
  await page.flush();
  assert.equal(page.$('toast').hidden, false);
  page.key('Escape');
  assert.equal(page.$('toast').hidden, true);
});

test('board client: a start whose answer is lost holds Start until the board is read again; nothing is re-sent', async () => {
  const answer = { jobs: true };
  const page = await openBoard([], [ticket('app/T-2')], [workspace('app')], '', answer);
  answer.jobs = false;
  button(card(page, 'app/T-2'), 'Start')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[0]!.fail();
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^The start of app\/T-2 failed \(Failed to fetch\)\. Its outcome is unknown: the job may have started; the board is being read again\.$/);
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, true);
  // The read: the job exists, so the ticket is only on Implementing (one column per ticket); once
  // the job has failed the ticket is in the Queue again and Start is back.
  const read = jobReads(page).at(-1)!;
  read.respond(200, { jobs: [job('T-2', 'starting')] });
  await page.flush();
  assert.deepEqual([keys(page, 'queue'), keys(page, 'implementing')], [[], ['app/T-2']]);
  assert.match(page.$('toast-text').textContent, /The board is current: check it before starting again\.$/);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-2', 'failed')] });
  assert.deepEqual([keys(page, 'queue'), keys(page, 'done')], [['app/T-2'], []]);
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, false);

  // A failed read keeps the hold until the stream's next jobs event.
  button(card(page, 'app/T-2'), 'Start')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[1]!.failBody(200);
  await page.flush();
  jobReads(page).at(-1)!.fail();
  await page.flush();
  assert.match(page.$('toast-text').textContent, /the board could not be read \(Failed to fetch\)\. Start stays off for app\/T-2 until the page reconnects/);
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, true);
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  assert.equal(button(card(page, 'app/T-2'), 'Start')!.disabled, false);
  assert.equal(posts(page).length, 2);
});

test('board client: a click on a Queue card opens the planned ticket as a full page (SF-081), read from its page route; ← Board goes back, the focus on the card; no drawer', async () => {
  const page = await openBoard([], [ticket('app/T-2', { base: 'develop' })]);
  card(page, 'app/T-2').click();
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, page.$('board').hidden, page.$('ticket').hidden, page.location.hash], [true, true, false, '#app/T-2/ticket']);
  const read = page.requests.at(-1)!;
  assert.deepEqual([read.method, read.path], ['GET', 'api/tickets/app/T-2/page']);
  assert.match(page.$('ticket').textContent, /Loading the ticket…/);
  page.$('ticket').querySelector('[data-back]')!.click();
  assert.deepEqual([page.$('ticket').hidden, page.$('board').hidden, page.location.hash], [true, false, '#']);
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  // The drawer's Task panel is the archived ticket's only: no conversation, no check in it.
  for (const id of ['task-conversation', 'task-check']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
});

test('board client: a card moves column on a jobs event; the workspace filter chips keep one workspace and give all back; every card shows its workspace', async () => {
  const page = await openBoard([job('T-1', 'working'), { ...job('W-1', 'working'), workspace: 'web' }], [ticket('web/W-2')], [workspace('app'), workspace('web')]);
  const stream = page.streams.at(-1)!;
  assert.deepEqual(keys(page, 'implementing').sort(), ['app/T-1', 'web/W-1']);
  assert.equal(part(card(page, 'web/W-1'), 'wschip')!.textContent, 'web');
  stream.emit('jobs', { jobs: [job('T-1', 'awaiting_review'), { ...job('W-1', 'working'), workspace: 'web' }] });
  assert.deepEqual([keys(page, 'implementing'), keys(page, 'reviewing')], [['web/W-1'], ['app/T-1']]);
  stream.emit('jobs', { jobs: [job('T-1', 'ready_for_human_review'), { ...job('W-1', 'working'), workspace: 'web' }] });
  assert.deepEqual([keys(page, 'reviewing'), keys(page, 'you')], [[], ['app/T-1']]);
  assert.equal(page.$('count-you').textContent, '1');

  // The filter (SF-160): a select with All workspaces and each workspace's full name and job count;
  // one workspace keeps its cards and counts.
  const select = page.$('workspace-filter');
  const options = () => (select.children as FakeElement[]).map((option) => [option.value, option.textContent]);
  assert.equal(select.tagName, 'SELECT');
  assert.deepEqual([options(), select.value, select.hidden], [[['', 'All workspaces (2)'], ['app', 'app (1)'], ['web', 'web (1)']], '', false]);
  const choose = (name: string): void => {
    select.value = name;
    select.dispatch('change');
  };
  choose('web');
  assert.deepEqual([keys(page, 'queue'), keys(page, 'implementing'), keys(page, 'you')], [['web/W-2'], ['web/W-1'], []]);
  assert.deepEqual([page.$('count-you').textContent, select.value], ['0', 'web']);
  // The workspace shows on every card, even when the board shows one workspace (SF-084).
  assert.equal(part(card(page, 'web/W-1'), 'wschip')!.textContent, 'web');
  // The choice stays across a new rendering of the board.
  stream.emit('jobs', { jobs: [job('T-1', 'ready_for_human_review'), { ...job('W-1', 'working'), workspace: 'web' }] });
  assert.deepEqual([keys(page, 'you'), select.value], [[], 'web']);
  // All workspaces again: every workspace.
  choose('');
  assert.deepEqual([keys(page, 'you'), select.value], [['app/T-1'], '']);
  choose('web');
  // A removed workspace drops its filter.
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  assert.deepEqual([keys(page, 'you'), select.value, options()], [['app/T-1'], '', [['', 'All workspaces (2)'], ['app', 'app (1)']]]);
  // Without any workspace the select hides.
  stream.emit('workspaces', { workspaces: [] });
  assert.equal(select.hidden, true);
});

test('board client (SF-160): "N waits for you" counts every workspace, hides at 0, adds "(hidden)" while the filter hides some of them; its click clears that filter and scrolls Your turn into view', async () => {
  const page = await openBoard([job('T-1', 'needs_human'), { ...job('W-1', 'paused'), workspace: 'web' }, job('T-2', 'working')], [], [workspace('app'), workspace('web')]);
  const waits = page.$('waits');
  const you = page.document.querySelector('#cols .col.you')!;
  assert.deepEqual([waits.tagName, waits.hidden, waits.textContent], ['BUTTON', false, '2 wait for you']);
  const select = page.$('workspace-filter');
  select.value = 'web';
  select.dispatch('change');
  assert.deepEqual([keys(page, 'you'), waits.textContent, waits.querySelector('.hid')!.textContent], [['web/W-1'], '2 wait for you (hidden)', ' (hidden)']);
  waits.click();
  assert.deepEqual([select.value, keys(page, 'you').sort(), waits.textContent, you.scrolledIntoView], ['', ['app/T-1', 'web/W-1'], '2 wait for you', 1]);
  // A filter that hides none of them: no "(hidden)", and the click keeps the filter.
  page.streams.at(-1)!.emit('jobs', { jobs: [{ ...job('W-1', 'paused'), workspace: 'web' }] });
  select.value = 'web';
  select.dispatch('change');
  assert.equal(waits.textContent, '1 waits for you');
  waits.click();
  assert.deepEqual([select.value, you.scrolledIntoView], ['web', 2]);
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  assert.equal(waits.hidden, true);
});

test('board client (SF-160): the top bar\'s pages: the tabs with Board current and Archived\'s count, and the page select below 1100 px opening the same pages and drawers', async () => {
  const page = await openBoard([], [], [workspace('app')]);
  assert.deepEqual(page.document.querySelectorAll('.topbar .tabs button').map((tab) => [tab.id, tab.textContent, tab.getAttribute('aria-current')]), [
    ['open-home', 'Home', null], ['open-board', 'Board', 'page'], ['open-digest', 'Digest', null], ['open-worklog', 'Worklog ', null], ['open-stats', 'Stats', null], ['open-goals', 'Goals', null], ['open-workflow', 'Workflow', null], ['open-merge-requests', 'Merge requests', null], ['open-archived', 'Archived (0)', null], ['open-workspaces', 'Workspaces', null], ['open-skills', 'Skills', null],
  ]);
  // SF-333: the Worklog tab and its page select entry show only while the worklog is on (dashboard-worklog-client).
  assert.deepEqual([page.$('open-worklog').hidden, page.$('page-worklog').hidden], [true, true]);
  const pages = page.$('page-select');
  assert.deepEqual([pages.value, (pages.children as FakeElement[]).map((option) => option.textContent)], ['board', ['Home', 'Board', 'Digest', 'Worklog', 'Stats', 'Goals', 'Workflow', 'Merge requests', 'Archived (0)', 'Workspaces', 'Skills']]);
  pages.value = 'workspaces';
  pages.dispatch('change');
  assert.deepEqual([page.$('drawer').hidden, pages.value], [false, 'board']);
  pages.value = 'merge-requests';
  pages.dispatch('change');
  assert.deepEqual([page.$('merge-requests').hidden, page.location.hash, pages.value], [false, '#merge-requests', 'board']);
  assert.equal(page.document.querySelectorAll('.topbar .brand img[src="favicon.svg"]').length, 1);
  assert.equal(page.$('open-new-ticket').closest('.topbar')!.tagName, 'HEADER');
});

test('board client (SF-131): a card awaiting review without its Now line names the reviewer: the Codex gate for a job without the Claude review, else Claude until its review is clean', async () => {
  const gateOnly = job('G', 'awaiting_review', { now: null, iteration: 1, claude_review: false, review: null });
  const claude = job('K', 'awaiting_review', { now: null, iteration: 1, claude_review: true, review: null });
  const before = job('B', 'awaiting_review', { now: null, iteration: 1, review: 'clean' });
  const page = await openBoard([gateOnly, claude, before], []);
  const now = (key: string): string => part(card(page, key), 'now')!.textContent;
  assert.equal(now('app/G'), 'Now: Codex gatereviewing iteration 1');
  assert.equal(now('app/K'), 'Now: Claude reviewreviewing iteration 1');
  assert.equal(now('app/B'), 'Now: Codex gatereviewing iteration 1');
});

test('board client: a running card: the Now line and the tool calls, the cost so far and the time since the start; a finished one the cost and the time it took', async () => {
  const running = job('W', 'working', {
    created_at: minutesAgo(14), cost_usd: 1.234, tool_calls: 14, iteration: 1,
    now: { who: 'Implementer', what: 'Read factory/src/jobs.ts', ts: minutesAgo(1) },
  });
  const review = job('C', 'awaiting_review', { created_at: minutesAgo(64), now: { who: 'Codex gate', what: 'reviewing iteration 2', ts: minutesAgo(1) }, iteration: 2, tool_calls: 1 });
  const fresh = job('S', 'starting', { created_at: minutesAgo(1), iteration: 0 });
  const pushed = job('P', 'pushed', { created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T11:04:00.000Z', cost_usd: 1.234, iteration: 2 });
  const page = await openBoard([running, review, fresh, pushed], []);
  const now = (key: string): [string, string, string | null] => {
    const line = part(card(page, key), 'now')!;
    return [line.children.map((child) => (child as FakeElement).tagName).join(','), line.textContent, (line.children[2] as FakeElement).getAttribute('title')];
  };
  assert.deepEqual(now('app/W'), ['I,B,SPAN', 'Now: ImplementerRead factory/src/jobs.ts', 'Read factory/src/jobs.ts']);
  assert.equal(part(card(page, 'app/W'), 'pulse')!.tagName, 'I');
  assert.equal(part(card(page, 'app/W'), 'meta')!.textContent, 'Iteration 2 · 14 tool calls');
  assert.equal(part(card(page, 'app/W'), 'money')!.textContent, '$1.23 so far · 14 min');
  assert.deepEqual(now('app/C'), ['I,B,SPAN', 'Now: Codex gatereviewing iteration 2', 'reviewing iteration 2']);
  assert.equal(part(card(page, 'app/C'), 'meta')!.textContent, 'Iteration 2 · 1 tool call');
  // No cost yet: nothing about it until one exists (SF-084), only the time.
  assert.equal(part(card(page, 'app/C'), 'money')!.textContent, '1 h 4 min');
  // Before the log has a step: who the state says.
  assert.deepEqual(now('app/S'), ['I,B,SPAN', 'Now: Implementerstarting', 'starting']);
  assert.equal(part(card(page, 'app/S'), 'meta')!.textContent, 'Iteration 1 · 0 tool calls');
  // Not running: the cost and created_at to updated_at; Pushed · 2 iterations · 13:04 (Sofia).
  assert.equal(part(card(page, 'app/P'), 'money')!.textContent, '$1.23 · 1 h 4 min');
  assert.equal(part(card(page, 'app/P'), 'meta')!.textContent, 'Pushed · 2 iterations · 13:04');
  // No primary button outside Your turn.
  assert.deepEqual(['app/W', 'app/C', 'app/S', 'app/P'].map((key) => buttons(card(page, key)).filter((element) => element.classList.contains('primary')).length), [0, 0, 0, 0]);
});

// A running job's progress as the server sends it (src/progress.ts): ready 15:04-15:28 in Sofia.
const progress = (extra: Record<string, unknown> = {}) => ({
  steps: [{ text: 'Read the Task', done: true }, { text: 'Write the parser', done: true }, { text: 'Board card', done: false }, { text: 'Tests', done: false }],
  phase: 'code', fix_round: 0, ready_from: '2026-11-11T13:04:00.000Z', ready_to: '2026-11-11T13:28:00.000Z', ...extra,
});

test('board client: a running card with steps shows the ring, Now with the current step, the phase chips and the clock range, and opens its list in the card', async () => {
  const running = job('W', 'working', { tool_calls: 14, progress: progress(), now: { who: 'Implementer', what: 'Read x', ts: null } });
  const page = await openBoard([running], []);
  const item = card(page, 'app/W');
  // In place of the Now line and the iteration meta (the chip of the phase now is a span).
  assert.equal(item.all().some((element) => element.tagName === 'DIV' && element.classList.contains('now')), false);
  assert.equal(part(item, 'meta') === undefined, true);
  const ring = part(item, 'ring')!;
  assert.equal(ring.getAttribute('aria-label'), '2 of 4 steps');
  assert.deepEqual(ring.children.map((child) => [(child as FakeElement).tagName.toLowerCase(), (child as FakeElement).textContent]), [['title', '14 tool calls'], ['circle', ''], ['circle', ''], ['text', '2/4']]);
  assert.equal(part(item, 'cnow')!.textContent, 'NowBoard card');
  assert.equal(part(item, 't')!.getAttribute('title'), 'Board card');
  assert.deepEqual(part(item, 'phasechips')!.children.map((chip) => [(chip as FakeElement).className, (chip as FakeElement).textContent]), [['now', 'Code'], ['', 'Claude'], ['', 'Codex'], ['', 'MR text']]);
  assert.equal(part(item, 'eta')!.textContent, 'Ready around 15:04–15:28');
  // The list: closed until Show the 4 steps; the click opens it in the card, not the job's page.
  const list = part(item, 'todo')!;
  assert.equal(list.hidden, true);
  const more = button(item, 'Show the 4 steps')!;
  more.click();
  await page.flush();
  assert.equal(page.$('job').hidden, true);
  assert.equal(list.hidden, false);
  assert.equal(more.textContent, 'Hide the steps');
  assert.deepEqual(list.children.map((row) => (row as FakeElement).children.map((span) => `${(span as FakeElement).className}:${(span as FakeElement).textContent}`).join(' ')),
    ['m:✓ d:Read the Task', 'm:✓ d:Write the parser', 'm:› n:Board card', 'm:· :Tests']);
  // The open list stays open when the board is drawn again, until the page reloads.
  page.streams.at(-1)!.emit('jobs', { jobs: [running] });
  await page.flush();
  assert.equal(part(card(page, 'app/W'), 'todo')!.hidden, false);
  button(card(page, 'app/W'), 'Hide the steps')!.click();
  assert.equal(part(card(page, 'app/W'), 'todo')!.hidden, true);
});

test('board client: a running card without steps has no ring but its phase and range; a fix round and a review name their phase', async () => {
  const bare = job('B', 'working', { tool_calls: 3, progress: progress({ steps: [], ready_from: '2026-11-11T13:04:00.000Z', ready_to: '2026-11-11T13:04:00.000Z' }), now: { who: 'Implementer', what: 'Bash npm test', ts: null } });
  const fixing = job('F', 'working', { fixes: 2, progress: progress({ fix_round: 2 }) });
  const review = job('R', 'awaiting_review', { iteration: 2, claude_review: false, progress: progress({ phase: 'codex' }), now: { who: 'Codex gate', what: 'reviewing iteration 2', ts: null } });
  const ranged = job('G', 'working', { progress: progress({ steps: [] }) });
  const page = await openBoard([bare, fixing, review, ranged], []);
  // Without a steps file, with a history: the phase and the range.
  assert.equal(part(card(page, 'app/G'), 'eta')!.textContent, 'Ready around 15:04–15:28');
  assert.equal(part(card(page, 'app/G'), 'phasechips')!.children.map((chip) => (chip as FakeElement).className).join(','), 'now,,,');
  const item = card(page, 'app/B');
  assert.equal(part(item, 'ring') === undefined, true);
  assert.equal(part(item, 'cwrap')!.className, 'cwrap bare');
  assert.equal(part(item, 'cnow')!.textContent, 'NowBash npm test');
  assert.equal(part(item, 'cnow')!.getAttribute('title'), '3 tool calls');
  assert.equal(part(item, 'phasechips')!.children.length, 4);
  // One time when the range is a point; without steps, no list and no button.
  assert.equal(part(item, 'eta')!.textContent, 'Ready around 15:04');
  assert.equal(part(item, 'todo') === undefined, true);
  assert.equal(buttons(item).length, 0);
  assert.equal(part(card(page, 'app/F'), 'cnow')!.textContent, 'Fix round 2 · nowBoard card');
  // In review, the reviewer's name with the first step not done; the steps as the file has them: only the
  // done ones struck through, the current one bold. The Claude chip is off without the Claude review.
  const reviewing = card(page, 'app/R');
  assert.equal(part(reviewing, 'cnow')!.textContent, 'Codex gateBoard card');
  assert.equal(part(reviewing, 'ring')!.getAttribute('aria-label'), '2 of 4 steps');
  assert.deepEqual(part(reviewing, 'todo')!.children.map((row) => (row as FakeElement).children.map((span) => `${(span as FakeElement).className}:${(span as FakeElement).textContent}`).join(' ')),
    ['m:✓ d:Read the Task', 'm:✓ d:Write the parser', 'm:› n:Board card', 'm:· :Tests']);
  // All steps done: the reviewer's own words.
  const allDone = progress({ phase: 'codex', steps: [{ text: 'a', done: true }] });
  page.streams.at(-1)!.emit('jobs', { jobs: [bare, fixing, { ...review, progress: allDone }, ranged] });
  await page.flush();
  assert.equal(part(card(page, 'app/R'), 'cnow')!.textContent, 'Codex gatereviewing iteration 2');
  assert.deepEqual(part(card(page, 'app/R'), 'phasechips')!.children.map((chip) => (chip as FakeElement).className), ['done', 'off', 'now', '']);
});

test('board client: the job page shows the progress block in its head with the steps always open', async () => {
  const running = job('W', 'working', { tool_calls: 14, progress: progress() });
  const page = await openBoard([running], [], [workspace('app')], '#app/W');
  page.streams.at(-1)!.emit('job', detail(running));
  await page.flush();
  const block = part(page.$('jhead'), 'prog')!;
  assert.equal(part(block, 'cnow')!.textContent, 'NowBoard card');
  assert.equal(part(block, 'todo')!.hidden, false);
  assert.equal(part(block, 'more') === undefined, true);
  assert.equal(part(block, 'eta')!.textContent, 'Ready around 15:04–15:28');
});

// The stop codes of factory/src and their card: kind, reason, the one button; the counts from stop.
const STOP_CARDS: Array<[string, 'decision' | 'error', string, string, Record<string, unknown>?]> = [
  ['simplify_offered', 'decision', 'Simplification offered', 'Simplify or skip', { stop: { items: [{}, {}], saves_lines: 15 } }],
  ['escalated', 'decision', 'Question for you', 'Answer 2 questions', { stop: { items: [{}, {}], saves_lines: null } }],
  ['review_disputed', 'decision', 'A reviewer disputes a contest', 'Settle 1 finding', { stop: { items: [{}], saves_lines: null } }],
  ['review_churn', 'decision', 'Fixes keep making findings', 'Decide 3 findings', { stop: { items: [{}, {}, {}], saves_lines: null } }],
  ['gate_rounds', 'decision', 'Codex round limit reached', 'Decide 2 findings', { stop: { items: [{}, {}], saves_lines: null } }],
  ['gate_budget', 'decision', 'Codex token budget used up', 'Decide'],
  ['iteration_limit', 'decision', 'Fix round limit reached', 'Give a direction'],
  ['max_turns', 'decision', 'Turn limit reached', 'Tell it to go on'],
  ['gate_failed', 'error', 'Codex gate gave no verdict', 'Decide'],
  ['review_failed', 'error', 'Claude review could not run', 'Retry review'],
  ['serve_restarted', 'error', 'Interrupted by a restart', 'Tell it to go on'],
  ['mr_serve_restarted', 'error', 'MR preparation interrupted', 'Retry'],
  ['mr_interrupted', 'error', 'MR preparation interrupted', 'Retry'],
  ['mr_serve_restarted', 'error', 'MR preparation interrupted', 'Tell it to go on', { mr_conflict_turn: true }],
  ['session_failed', 'error', 'Usage limit reached', 'Tell it to go on', { error: { code: 'session_failed', message: "You've hit your weekly limit · resets 3am (Europe/Sofia)" } }],
  ['session_failed', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['turn_failed', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['permission_mode_mismatch', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['sandbox_unavailable', 'error', 'Sandbox unavailable', 'Tell it to go on'],
  ['publish_failed', 'error', 'Iteration not published', 'Tell it to go on'],
  ['mr_conflict', 'error', 'Rebase conflict', 'Tell it how'],
  ['implementer_question', 'decision', 'Question for you before any change', 'Answer'],
  ['mr_text_missing', 'error', 'MR text missing or invalid', 'Tell it to fix it'],
  ['mr_text_invalid', 'error', 'MR text missing or invalid', 'Tell it to fix it'],
  ['mr_empty', 'error', 'Nothing to commit', 'Tell it what is missing'],
  ['unreviewed_change', 'decision', 'Changed after review', 'Tell it how'],
  ['mr_commit_failed', 'error', 'MR preparation failed', 'Retry'],
  ['mr_rebase_failed', 'error', 'MR preparation failed', 'Retry'],
  ['mr_failed', 'error', 'MR preparation failed', 'Retry'],
  ['mr_failed', 'error', 'MR preparation failed', 'Tell it to go on', { mr_conflict_turn: true }],
  ['fetch_failed', 'error', 'Fetch failed', 'Retry'],
  ['worktree_remove_failed', 'error', 'Worktree not removed', 'Tell it to go on'],
  ['mr_push_failed', 'error', 'Push failed', 'Push again', { prepared_commit: 'b'.repeat(40), worktree: null }],
  ['mr_push_protected', 'error', 'Push refused', 'Open the job'],
  ['something_new', 'error', 'Stopped', 'Open the job'],
];

test('board client: a needs_human card for every stop code: the reason in plain words, the code as a tag, one primary button; a decision is never an error', async () => {
  const jobs = STOP_CARDS.map(([code, , , , extra], index) => job(`N-${index}`, 'needs_human', { error: { code, message: `The ${code} message.\nMore.` }, updated_at: '2026-11-01T10:07:00.000Z', ...(extra ?? {}) }));
  const page = await openBoard(jobs, []);
  STOP_CARDS.forEach(([code, kind, reason, label, extra], index) => {
    const item = card(page, `app/N-${index}`);
    const line = part(item, 'reason')!;
    assert.deepEqual([line.textContent, line.className], [reason, kind === 'decision' ? 'reason' : 'reason err'], code);
    assert.deepEqual(item.all().filter((element) => element.className === 'tag').map((element) => [element.textContent, element.getAttribute('title')]), [[code, 'error code']], code);
    const primaries = buttons(item).filter((element) => element.classList.contains('primary'));
    assert.deepEqual(primaries.map((element) => [element.textContent, element.className]), [[label, 'btn primary small']], code);
    // A decision never shows red, "!" or "Stopped".
    if (kind === 'decision') {
      assert.doesNotMatch(item.textContent, /!|Stopped/, code);
    }
    const n = Array.isArray((extra?.stop as { items?: unknown[] } | undefined)?.items) ? (extra!.stop as { items: unknown[] }).items.length : 0;
    assert.match(part(item, 'meta')!.textContent, n > 0 ? new RegExp(` · ${n} findings? to decide$`) : / · stopped at 12:07$/, code);
  });
  // A prepared branch also keeps Create merge request… as a secondary button.
  const pushFailed = card(page, `app/N-${STOP_CARDS.findIndex(([code]) => code === 'mr_push_failed')}`);
  assert.deepEqual(buttons(pushFailed).map((element) => [element.textContent, element.className]), [['Push again', 'btn primary small'], ['Create merge request…', 'btn small']]);
  // The card's button opens the job page at the stop (or with the Approve confirmation to push again).
  const decide = card(page, `app/N-${STOP_CARDS.findIndex(([code]) => code === 'gate_rounds')}`);
  assert.deepEqual([button(decide, 'Decide 2 findings')!.dataset.focus, button(card(page, 'app/N-7'), 'Tell it to go on')!.dataset.focus], ['stop', 'composer']);
  button(pushFailed, 'Push again')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(jobs[STOP_CARDS.findIndex(([code]) => code === 'mr_push_failed')]!));
  assert.ok(onJobPage(page));
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent], [false, `Approve app/N-${STOP_CARDS.findIndex(([code]) => code === 'mr_push_failed')}?`]);
});

test('board client: a stop card\'s button opens the job page at the message box, or at the stop with its findings', async () => {
  const turns = job('M', 'needs_human', { error: { code: 'max_turns', message: 'x' } });
  const churn = job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, stop: { items: [{}], saves_lines: null } });
  const page = await openBoard([turns, churn], []);
  button(card(page, 'app/M'), 'Tell it to go on')!.click();
  await page.flush();
  assert.equal(page.document.activeElement === page.$('msg'), false);
  page.streams.at(-1)!.emit('job', detail(turns));
  assert.equal(page.document.activeElement, page.$('msg'));
  (page.$('jhead').children[0] as FakeElement).click();
  // The stop block comes with the Stream: its needs_human state entry.
  const stop = { k: '0', ts: minutesAgo(1), it: 1, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: 'review_churn', msg: 'x' };
  button(card(page, 'app/C'), 'Decide 1 finding')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(churn));
  assert.equal(page.document.getElementById('stopblock'), null);
  page.streams.at(-1)!.emit('entries', { line: 0, entries: [stop] });
  assert.equal(page.$('stopblock').scrolledIntoView, 1);
});

test('board client: the job page says the sentence of the stop with the numbers of the job', async () => {
  const sentences: Array<[Record<string, unknown>, string]> = [
    [{ error: { code: 'simplify_offered', message: 'x' }, stop: { items: [{}, {}], saves_lines: 15 } }, 'The simplification pass suggests 2 changes (saves about 15 lines). Simplify or skip'],
    [{ error: { code: 'simplify_offered', message: 'x' } }, 'The simplification pass suggests changes. Simplify or skip'],
    [{ error: { code: 'escalated', message: 'x' }, stop: { items: [{}, {}], saves_lines: null } }, 'The Implementer asks you about 2 findings. Answer each: Accept risk or Must fix'],
    [{ error: { code: 'gate_rounds', message: 'x' }, gate_fixes: 3, stop: { items: [{}, {}], saves_lines: null } }, 'Codex kept asking for fixes that did not bring the open findings down. Tell it to go on (a new count), accept the change without its 2 open findings, or tell the Implementer what to fix'],
    [{ error: { code: 'gate_budget', message: 'x' } }, "The Codex gate used the token budget of this change. Tell it to go on (a new budget), accept the change with Claude's clean review, or tell the Implementer what to do"],
    [{ error: { code: 'gate_budget', message: 'x' }, claude_review: false }, 'The Codex gate used the token budget of this change. Tell it to go on (a new budget), accept the change, which no reviewer passed, or tell the Implementer what to do'],
    [{ error: { code: 'iteration_limit', message: 'x' }, fixes: 5 }, 'The last Fix rounds did not bring the open findings down. Tell it to go on (it gets the held-back findings and a new count), accept the change with its open findings listed on the Merge request screen, or give a direction'],
    [{ error: { code: 'max_turns', message: 'x' }, iteration: 2 }, 'The Implementer used all its turns on iteration 3. Tell it to go on'],
    [{ error: { code: 'review_failed', message: 'x' }, iteration: 2 }, 'The Claude review of iteration 2 could not run. Retry it'],
    [{ error: { code: 'session_failed', message: "You've hit your limit · resets 3am (Europe/Sofia)" } }, 'The Claude usage limit was reached; it resets at 3am (Europe/Sofia). Tell the Implementer to go on after that'],
    [{ error: { code: 'turn_failed', message: 'The turn ended with error_during_execution.\nstack' } }, "The Implementer's session failed: The turn ended with error_during_execution. Tell it to go on, or restart"],
    [{ error: { code: 'mr_conflict', message: 'x' }, base: 'develop' }, 'The rebase onto develop conflicts and the Implementer could not resolve it. Tell it how, or abort'],
    [{ error: { code: 'mr_push_failed', message: 'rejected\nhint' } }, 'The push of S-demo failed: rejected. Fix the cause, then push again'],
    [{ error: { code: 'odd_code', message: 'Something odd.' } }, 'The job stopped: Something odd. Tell the Implementer what to do, or abort'],
  ];
  for (const [extra, text] of sentences) {
    const row = job('S', 'needs_human', extra);
    const page = await openBoard([row], [], [workspace('app')], '#app/S');
    assert.equal(page.$('jhead').all().find((element) => element.className === 'sentence')!.textContent, text);
  }
});

test('board client: the iteration is numbered from 1 and the same on the card and on the job page', async () => {
  const rows: Array<[Job, string]> = [
    [job('S', 'starting', { iteration: 0 }), 'Iteration 1'],
    [job('W', 'working', { iteration: 1 }), 'Iteration 2'],
    [job('A', 'awaiting_review', { iteration: 1 }), 'Iteration 1'],
    [job('M', 'preparing_mr', { iteration: 2 }), 'Iteration 2'],
    [job('PT', 'paused', { iteration: 1, paused: { from: 'working', step: 'turn', at: minutesAgo(1) } }), 'Iteration 2'],
    [job('PR', 'paused', { iteration: 1, paused: { from: 'awaiting_review', step: 'review', at: minutesAgo(1) } }), 'Iteration 1'],
    [job('R', 'ready_for_human_review', { iteration: 3 }), 'Iteration 3'],
    ...['serve_restarted', 'session_failed', 'turn_failed', 'max_turns', 'sandbox_unavailable', 'permission_mode_mismatch', 'publish_failed'].map((code): [Job, string] =>
      [job(`H-${code}`, 'needs_human', { iteration: 1, error: { code, message: 'x' } }), 'Iteration 2']),
    [job('G', 'needs_human', { iteration: 2, error: { code: 'gate_rounds', message: 'x' } }), 'Iteration 2'],
    [job('Z', 'needs_human', { iteration: 0, error: { code: 'iteration_limit', message: 'x' } }), 'Iteration 1'],
  ];
  const page = await openBoard(rows.map(([row]) => row), []);
  for (const [row, text] of rows) {
    assert.match(part(card(page, `app/${row.ticket}`), 'meta')!.textContent, new RegExp(`^${text}(?: ·|$)`), row.ticket);
    card(page, `app/${row.ticket}`).click();
    await page.flush();
    assert.ok(page.$('jhead').all().some((element) => new RegExp(`^${text}(?: \\(running\\))?$`).test(element.textContent)), row.ticket);
    page.key('Escape');
  }
});

test('board client: the ready card offers Review the MR and push (the job\'s Merge request screen, no confirmation; SF-080) and Create merge request…; a handed-over card the Approve confirmation; the paused card Resume; Retry review posts once', async () => {
  const failed = job('T-3', 'needs_human', { error: { code: 'review_failed', message: 'overloaded' } });
  const paused = job('T-4', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(1) }, task_changed: true });
  const handed = job('T-5', 'handed_over', { prepared_commit: 'a'.repeat(40) });
  const page = await openBoard([job('T-1', 'ready_for_human_review'), failed, paused, handed], []);
  const ready = card(page, 'app/T-1');
  assert.deepEqual([part(ready, 'reason')!.className, part(ready, 'reason')!.textContent], ['reason ready', 'Ready to push: reviews clean, MR text written']);
  assert.deepEqual(buttons(ready).map((element) => [element.textContent, element.className]), [['Review the MR and push', 'btn primary small'], ['Create merge request…', 'btn small']]);
  assert.deepEqual([part(card(page, 'app/T-4'), 'reason')!.textContent, part(card(page, 'app/T-4'), 'meta')!.textContent], ['Paused by you', 'Iteration 2']);
  assert.match(card(page, 'app/T-4').textContent, /Task file changed since the job started/);
  assert.deepEqual(labels(card(page, 'app/T-4')), ['Resume']);

  assert.deepEqual([button(ready, 'Review the MR and push')!.dataset.screen, button(ready, 'Review the MR and push')!.dataset.confirm], ['mr', undefined]);
  button(ready, 'Review the MR and push')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrMr').hidden], [true, '#app/T-1/mr', false]);
  // The detail arrives: no confirmation opens; nothing is posted.
  page.streams.at(-1)!.emit('job', { ...detail(job('T-1', 'ready_for_human_review')), mr: true });
  await page.flush();
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(posts(page).length, 0);
  (page.$('jhead').children[0] as FakeElement).click();
  assert.equal(onJobPage(page), false);

  // In handed_over the card stays as it was: the job's page with the Approve confirmation.
  const handedButton = button(card(page, 'app/T-5'), 'Review the MR and push')!;
  assert.deepEqual([handedButton.dataset.screen, handedButton.dataset.confirm], [undefined, 'approve']);
  handedButton.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(handed));
  assert.deepEqual([page.location.hash, page.$('confirm').hidden, page.$('confirm-title').textContent], ['#app/T-5', false, 'Approve app/T-5?']);
  page.$('confirm-cancel').click();
  (page.$('jhead').children[0] as FakeElement).click();
  assert.equal(posts(page).length, 0);

  button(card(page, 'app/T-3'), 'Retry review')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-3/review', '{}']]);
  assert.equal(button(card(page, 'app/T-3'), 'Retry review')!.disabled, true);
  button(card(page, 'app/T-3'), 'Retry review')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'review_off', message: 'SF_REVIEW is off.' } });
  await page.flush();
  assert.match(card(page, 'app/T-3').textContent, /review_off: SF_REVIEW is off\./);
  assert.equal(button(card(page, 'app/T-3'), 'Retry review')!.disabled, false);
  // The job page did not open for it.
  assert.equal(onJobPage(page), false);
  button(card(page, 'app/T-4'), 'Resume')!.click();
  await page.flush();
  assert.deepEqual(posts(page).at(-1)!.path, 'api/jobs/app/T-4/resume');
  assert.equal(onJobPage(page), false);
});

const MERGED_TITLE = 'Marks the job merged and archives it: the worktree is removed and the Task file archived; no branch is checked or deleted. Click twice.';

test('board client: the handed-over card and the pushed Done card offer Merged — archive, confirmed in place: a first click arms it and posts nothing, the 4000 ms timer disarms it, two clicks post merged-archive once; the job page does not open', async () => {
  const handed = job('T-5', 'handed_over', { prepared_commit: 'a'.repeat(40) });
  const pushed = job('T-6', 'pushed', { prepared_commit: 'b'.repeat(40) });
  const page = await openBoard([handed, pushed], []);
  assert.deepEqual(labels(card(page, 'app/T-5')), ['Review the MR and push', 'Create merge request…', 'Merged — archive']);
  assert.deepEqual(labels(card(page, 'app/T-6')), ['Create merge request…', 'Merged — archive', 'Archive']);
  const merged = (key: string) => button(card(page, key), 'Merged — archive') ?? button(card(page, key), 'Click again to archive')!;
  for (const key of ['app/T-5', 'app/T-6']) {
    const node = merged(key);
    assert.deepEqual([node.className, node.disabled, node.dataset.run, node.dataset.key, node.getAttribute('title'), node.dataset.open], ['btn small', false, 'merged-archive', key, MERGED_TITLE, undefined], key);
  }
  // A first click arms the button: nothing is posted.
  merged('app/T-5').click();
  await page.flush();
  assert.deepEqual([merged('app/T-5').textContent, merged('app/T-5').classList.contains('primary')], ['Click again to archive', true]);
  assert.equal(merged('app/T-6').textContent, 'Merged — archive');
  assert.deepEqual([posts(page).length, onJobPage(page)], [0, false]);
  // The timer disarms it; a click after it arms again.
  assert.equal(page.tick(4000), 1);
  await page.flush();
  assert.deepEqual([merged('app/T-5').textContent, merged('app/T-5').classList.contains('primary')], ['Merged — archive', false]);
  merged('app/T-5').click();
  await page.flush();
  assert.equal(posts(page).length, 0);
  // Arming another replaces it: one armed button at a time.
  merged('app/T-6').click();
  await page.flush();
  assert.deepEqual([merged('app/T-5').textContent, merged('app/T-6').textContent], ['Merged — archive', 'Click again to archive']);
  assert.equal(posts(page).length, 0);
  // Two clicks on the same button post once.
  merged('app/T-5').click();
  await page.flush();
  merged('app/T-5').click();
  await page.flush();
  merged('app/T-5').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-5/merged-archive', '{}']]);
  assert.equal(onJobPage(page), false);
});

test('board client: on the remote port the second click of Merged — archive opens the ticket dialog first, and posts only with the ticket typed', async () => {
  const handed = job('T-5', 'handed_over', { prepared_commit: 'a'.repeat(40) });
  const page = await openBoard([handed], [], [workspace('app')], '', { jobs: true, confirm: ['merged-archive'] });
  page.streams.at(-1)!.emit('jobs', { jobs: [handed], remote: true });
  await page.flush();
  const merged = () => button(card(page, 'app/T-5'), 'Merged — archive') ?? button(card(page, 'app/T-5'), 'Click again to archive')!;
  merged().click();
  await page.flush();
  // The ticket dialog is made on first use: none yet.
  assert.equal(page.document.getElementById('remote-confirm'), null);
  merged().click();
  await page.flush();
  assert.deepEqual([page.$('remote-confirm').hidden, page.$('remote-confirm-title').textContent, page.$('remote-confirm-text').textContent], [
    false, 'Type T-5 to continue', 'Merged — archive from another device: it marks the job merged and archives it without asking origin.',
  ]);
  assert.equal(posts(page).length, 0);
  const input = page.$('remote-confirm-input');
  input.value = 'T-5';
  input.dispatch('input');
  page.$('remote-confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-5/merged-archive', '{"confirm":"T-5"}']]);
});

test('board client: a job card opens the job as a full page, following it on the stream; ← Board and Escape go back, the focus on the card', async () => {
  const page = await openBoard([job('T-1', 'working'), job('T-2', 'awaiting_review')], []);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?');
  card(page, 'app/T-1').click();
  await page.flush();
  assert.ok(onJobPage(page));
  assert.deepEqual([page.$('drawer').hidden, page.$('scrStream').hidden], [true, false]);
  // The Stream is read first, then followed live from the next line.
  assert.deepEqual(page.requests.filter((request) => request.path.includes('/stream')).map((request) => request.path), ['api/jobs/app/T-1/stream?from=0']);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=0');
  assert.equal(page.location.hash, '#app/T-1');
  // The header: ← Board, the key and the title; the Stream and the composer below it.
  const head = page.$('jhead');
  assert.deepEqual([head.children[0]!.textContent, (head.children[0] as FakeElement).className], ['← Board', 'btn back']);
  assert.equal(head.children[1]!.textContent, 'T-1appTitle of T-1');
  page.streams.at(-1)!.emit('job', detail(job('T-1', 'working')));
  assert.match(page.$('composer-sentence').textContent, /^The Implementer is working on iteration 2\./);
  assert.equal(page.$('job').className, 'st-working');
  // ← Board: the board again, the stream follows no job, the focus on the card that opened it.
  (head.children[0] as FakeElement).click();
  assert.deepEqual([onJobPage(page), page.location.hash, page.streams.at(-1)!.url], [false, '#', 'api/stream?']);
  assert.equal(page.document.activeElement, card(page, 'app/T-1'));
  // Enter on the focused card opens it again; Escape goes back.
  page.key('Enter');
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.document.activeElement], [false, card(page, 'app/T-1')]);
  // The open job leaving the board goes back to the board.
  card(page, 'app/T-2').click();
  await page.flush();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working')] });
  assert.deepEqual([onJobPage(page), page.location.hash], [false, '#']);
});

test('board client: the hashes: #ws/T the job, /changes and /mr its tab, /ticket the planned ticket, an unknown one the board; Back and Forward move between them', async () => {
  const jobs = [job('T-1', 'working'), { ...job('T-9', 'pushed'), workspace: 'web' }];
  const tickets = [ticket('app/T-2'), ticket('app/T-1', { job: 'working' })];
  // The screen the header's switch selects, and the one shown.
  const selected = (page: Page): string => {
    const tab = page.$('jhead').querySelectorAll('[role="tab"]').find((element) => element.getAttribute('aria-selected') === 'true')!.dataset.goto!;
    assert.deepEqual(['stream', 'changes', 'mr'].filter((screen) => !page.$(`scr${screen === 'mr' ? 'Mr' : screen[0]!.toUpperCase() + screen.slice(1)}`).hidden), [tab]);
    return tab;
  };
  for (const [hash, check] of [
    ['#app/T-1', (page: Page) => assert.deepEqual([onJobPage(page), selected(page)], [true, 'stream'])],
    ['#app/T-1/changes', (page: Page) => assert.deepEqual([onJobPage(page), selected(page)], [true, 'changes'])],
    ['#app/T-1/mr', (page: Page) => assert.deepEqual([onJobPage(page), selected(page)], [true, 'mr'])],
    ['#web/T-9', (page: Page) => assert.equal(page.streams.at(-1)!.url, 'api/stream?job=web%2FT-9&from=0')],
    ['#app/T-2/ticket', (page: Page) => assert.deepEqual([onJobPage(page), page.$('ticket').hidden, page.$('board').hidden, page.requests.at(-1)!.path], [false, false, true, 'api/tickets/app/T-2/page'])],
    ['#app/NOPE', (page: Page) => assert.deepEqual([onJobPage(page), page.$('board').hidden, page.$('ticket').hidden], [false, false, true])],
    ['#app/NOPE/ticket', (page: Page) => assert.deepEqual([onJobPage(page), page.$('board').hidden, page.$('ticket').hidden], [false, false, true])],
    // A ticket with a live job has no planned page.
    ['#app/T-1/ticket', (page: Page) => assert.deepEqual([onJobPage(page), page.$('board').hidden, page.$('ticket').hidden], [false, false, true])],
  ] as const) {
    const page = await openBoard(jobs, tickets, [workspace('app'), workspace('web')], hash);
    check(page);
    assert.equal(page.$('drawer').hidden, true, hash);
  }

  const page = await openBoard(jobs, tickets, [workspace('app'), workspace('web')]);
  const visit = async (hash: string): Promise<void> => {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
  };
  await visit('#app/T-1/mr');
  assert.deepEqual([onJobPage(page), selected(page)], [true, 'mr']);
  await visit('#app/T-1');
  assert.deepEqual([onJobPage(page), selected(page)], [true, 'stream']);
  await visit('#app/T-2/ticket');
  assert.deepEqual([onJobPage(page), page.$('ticket').hidden, page.streams.at(-1)!.url], [false, false, 'api/stream?']);
  await visit('');
  assert.deepEqual([onJobPage(page), page.$('ticket').hidden, page.$('board').hidden], [false, true, false]);
  // Opening a page is a new history entry.
  card(page, 'app/T-1').click();
  await page.flush();
  assert.equal(page.pushed.at(-1), '#app/T-1');
});

test('board client: Escape on a job screen goes to its Stream, from the Stream to the board; j and k move between the cards, Enter opens a Queue card', async () => {
  const page = await openBoard([job('T-1', 'working'), job('T-3', 'pushed')], [ticket('app/T-2')], [workspace('app')], '#app/T-1/changes');
  assert.equal(onJobPage(page), true);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [false, '#']);
  assert.equal(page.document.activeElement, card(page, 'app/T-1'));
  // j and k, in board order: the Queue, Implementing, …, Done.
  page.key('j');
  assert.equal(page.document.activeElement, card(page, 'app/T-3'));
  page.key('k');
  page.key('k');
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  page.key('k');
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-2/ticket']);
  // Escape on the planned ticket page: the board again, the focus on the card.
  page.key('Escape');
  assert.deepEqual([page.$('ticket').hidden, page.location.hash, page.document.activeElement], [true, '#', card(page, 'app/T-2')]);
  // A key in a text field is not the board's.
  page.$('msg').focus();
  page.key('j');
  assert.equal(page.document.activeElement, page.$('msg'));
});

test('board client: api/jobs is read again every 15 s only while a card runs and the page is visible', async () => {
  const page = await openBoard([job('T-1', 'working'), job('T-2', 'pushed')], []);
  const reads = jobReads(page).length;
  assert.equal(page.tick(15000), 1);
  await page.flush();
  assert.equal(jobReads(page).length, reads + 1);
  // One timer at a time, however often the board is drawn.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working')] });
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working')] });
  assert.equal(page.timers.filter((timer) => timer.ms === 15000 && !timer.fired && !timer.cleared).length, 1);
  // Hidden: the timer reads nothing and waits for the page to be visible again.
  page.document.visibilityState = 'hidden';
  assert.equal(page.tick(15000), 1);
  await page.flush();
  assert.equal(jobReads(page).length, reads + 1);
  assert.equal(page.tick(15000), 0);
  page.document.visibilityState = 'visible';
  page.document.dispatch('visibilitychange');
  assert.equal(page.tick(15000), 1);
  await page.flush();
  assert.equal(jobReads(page).length, reads + 2);
  // A jobs event during a read is newer than its answer; once nothing runs: no timer, no read.
  page.tick(15000);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'pushed')] });
  await page.flush();
  assert.equal(keys(page, 'done').length, 1);
  const before = jobReads(page).length;
  assert.equal(page.tick(15000), 0);
  assert.equal(jobReads(page).length, before);
});

test('board client: without a run queue (the tickets payload has none) the queue controls and the rules stay hidden and no queue route is called; with the queue both show in the factory pill\'s popover (SF-072, SF-160)', async () => {
  const page = await openBoard([job('T-1', 'working')], [ticket('app/T-2', { queue_position: 1, queue_error: null })]);
  assert.deepEqual(page.document.querySelectorAll('#rules input').map((input) => [input.type, input.name, input.value]),
    [['radio', 'rule', 'resume-then-queue'], ['radio', 'rule', 'resume-only'], ['radio', 'rule', 'wait']]);
  assert.equal(page.$('qctl').hidden, true);
  assert.equal(page.$('rules').closest('#qctl'), page.$('qctl'));
  assert.equal(page.$('qctl').closest('#health-panel')!.closest('.topbar')!.tagName, 'HEADER');
  // Without the queue the pill reads the running jobs of every workspace.
  assert.equal(page.$('health-run').textContent, '1 running');
  assert.equal(page.document.querySelectorAll('#qlist .pos, #qlist .waits, #qlist .qdiv, #qlist [draggable]').length, 0);
  assert.equal(labels(card(page, 'app/T-2')).some((label) => /queue/.test(label)), false);
  for (const id of ['limUp', 'limDown']) {
    page.$(id).click();
  }
  card(page, 'app/T-2').focus();
  page.key('ArrowUp', { altKey: true });
  await page.flush();
  assert.deepEqual(page.requests.filter((request) => /queue|limit|rule/i.test(request.path)).map((request) => request.path), []);
  assert.deepEqual(keys(page, 'queue'), ['app/T-2']);
  // With the queue: its controls and the rules show in the popover; the pill reads the queue's R/L.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-2', { queue_position: 1, queue_error: null })], archived: [], queue: QUEUE });
  assert.deepEqual([page.$('qctl').hidden, page.$('health-panel').hidden, page.$('health-run').textContent], [false, true, '1/2 running']);
});

const QUEUE = { max_running: 2, running: 1, held: false, hold_reason: null, next: { workspace: 'app', ticket: 'T-3' }, on_limit: 'resume-then-queue', limit_hold: null };
// The Queue column's items: a card's key and position, or an item's class and text.
const queueItems = (page: Page): string[][] => page.$('qlist').children.map((child) => {
  const item = child as FakeElement;
  return item.classList.contains('card') ? [item.dataset.ticket!, part(item, 'pos')?.textContent ?? '-', item.getAttribute('draggable') ?? '-', item.dataset.q ?? '-'] : [item.className, item.textContent];
});

async function openQueue(tickets: ReturnType<typeof ticket>[], queue: Record<string, unknown> = QUEUE): Promise<Page> {
  const page = await openBoard([job('J-1', 'working')], tickets);
  page.streams.at(-1)!.emit('tickets', { tickets, archived: [], queue });
  await page.flush();
  return page;
}

const queuedTickets = () => [
  ticket('app/T-2', { queue_position: 2, queue_error: null }),
  ticket('app/T-3', { queue_position: 1, queue_error: null }),
  ticket('app/T-6', { queue_position: 3, queue_error: null }),
  ticket('app/T-4', { queue_position: null, queue_error: { code: 'branch_exists', message: 'The branch T-4-x already exists.' } }),
  ticket('app/T-5', { draft: true, queue_position: null, queue_error: null }),
];

test('board client (SF-071): the run queue in the top bar: Run up to N jobs at once with the stepper posting api/queue/limit, and the status line', async () => {
  const page = await openQueue(queuedTickets());
  assert.equal(page.$('qctl').hidden, false);
  assert.match(page.$('qctl').textContent, /^Run queueRun up to−2\+jobs at once1 running · 1 slot free · next: T-3When the usage limit resets/);
  assert.deepEqual([page.$('limVal').textContent, page.$('qstatus').className, page.$('qstatus').textContent], ['2', 'qstatus', '1 running · 1 slot free · next: T-3']);
  // One job more: posted once, both buttons off until the answer; the board shows the server's value.
  page.$('limUp').click();
  page.$('limUp').click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/limit', '{"max_running":3}']]);
  assert.deepEqual([page.$('limUp').disabled, page.$('limDown').disabled], [true, true]);
  posts(page)[0]!.respond(200, { ok: true, result: { max_running: 3 } });
  await page.flush();
  assert.deepEqual([page.$('limUp').disabled, page.$('limDown').disabled, page.$('limVal').textContent], [false, false, '2']);
  assert.equal(page.$('toast-text').textContent, 'Run up to 3 jobs at once.');
  page.$('limDown').click();
  await page.flush();
  assert.equal(posts(page)[1]!.body, '{"max_running":1}');
  posts(page)[1]!.respond(400, { ok: false, error: { code: 'invalid_limit', message: 'The limit must be a whole number from 1 to 20.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'invalid_limit: The limit must be a whole number from 1 to 20.');
  // The range's ends: the stepper stops there.
  const stream = page.streams.at(-1)!;
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, max_running: 1 } });
  assert.deepEqual([page.$('limDown').disabled, page.$('limUp').disabled], [true, false]);
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, max_running: 20 } });
  assert.deepEqual([page.$('limDown').disabled, page.$('limUp').disabled], [false, true]);
  page.$('limUp').click();
  assert.equal(posts(page).length, 2);
  // Nothing ready, every slot taken, held with and without a reason.
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, running: 2, next: null } });
  assert.equal(page.$('qstatus').textContent, '2 running · 0 slots free · next: nothing ready');
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, max_running: 4, running: 1 } });
  assert.equal(page.$('qstatus').textContent, '1 running · 3 slots free · next: T-3');
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, held: true, hold_reason: 'usage limit' } });
  assert.deepEqual([page.$('qstatus').className, page.$('qstatus').textContent], ['qstatus held', 'Queue held: usage limit · 1 running']);
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, held: true, hold_reason: null } });
  assert.equal(page.$('qstatus').textContent, 'Queue held · 1 running');
});

test('board client (SF-071): the Queue column holds the queued cards in order with their position, "Not queued", then the other planned tickets; the toggle, the failed start', async () => {
  const page = await openQueue(queuedTickets());
  assert.deepEqual(queueItems(page), [
    ['app/T-3', '1', 'true', '0'], ['app/T-2', '2', 'true', '1'], ['app/T-6', '3', 'true', '2'], ['qdiv', 'Not queued'], ['app/T-4', '-', '-', '-'], ['app/T-5', '-', '-', '-'],
  ]);
  assert.equal(page.$('count-queue').textContent, '3');
  // The actions SF-084 left, the toggle after Start (none on a skeleton), and a queued card's hint.
  const actions = (key: string): string[] => labels(card(page, key)).filter((label) => ['Start', 'Add to queue', 'Remove from queue', 'Task', '⋯', 'Check', 'Archive', 'Delete…'].includes(label));
  assert.deepEqual(actions('app/T-3'), ['Start', 'Remove from queue', 'Task', '⋯', 'Archive', 'Delete…']);
  assert.deepEqual(actions('app/T-4'), ['Start', 'Add to queue', 'Task', '⋯', 'Archive', 'Delete…']);
  assert.deepEqual(actions('app/T-5'), ['Task', '⋯', 'Archive', 'Delete…']);
  assert.equal(labels(card(page, 'app/T-5')).some((label) => /queue/.test(label)), false);
  assert.equal(part(card(page, 'app/T-3'), 'qhint')!.textContent, '⠿ drag · Alt+↑↓');
  assert.equal(part(card(page, 'app/T-4'), 'qhint'), undefined);
  assert.equal(part(card(page, 'app/T-4'), 'waits')!.textContent, 'Start failed: The branch T-4-x already exists.');
  assert.equal(part(card(page, 'app/T-3'), 'waits'), undefined);
  // Add to queue: posted once; the card stays as the server last said until the tickets come again.
  button(card(page, 'app/T-4'), 'Add to queue')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/add', '{"workspace":"app","ticket":"T-4"}']]);
  assert.equal(button(card(page, 'app/T-4'), 'Add to queue')!.disabled, true);
  assert.equal(page.$('ticket').hidden, true);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 4 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-4 is queued at position 4.');
  assert.deepEqual(queueItems(page)[4], ['app/T-4', '-', '-', '-']);
  button(card(page, 'app/T-2'), 'Remove from queue')!.click();
  await page.flush();
  assert.deepEqual([posts(page)[1]!.path, posts(page)[1]!.body], ['api/queue/remove', '{"workspace":"app","ticket":"T-2"}']);
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'not_queued', message: 'app/T-2 is not in the queue.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'not_queued: app/T-2 is not in the queue.');
  // An empty queue says so above "Not queued".
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-4', { queue_position: null, queue_error: null })], archived: [], queue: QUEUE });
  assert.deepEqual(queueItems(page), [['empty', 'The queue is empty: add a ticket below.'], ['qdiv', 'Not queued'], ['app/T-4', '-', '-', '-']]);
  assert.equal(page.$('count-queue').textContent, '0');
});

test('board client (SF-086): a queued card held by its plan says why, with Start anyway posting api/queue/force once; none when ready, forced or not queued; the plan approval hold and an unreadable plan show forced or not, without Start anyway', async () => {
  const page = await openQueue([
    ticket('app/T-3', { queue_position: 1, queue_error: null, queue_reason: 'plan not ready: 2 blocker, 1 major', queue_force: false }),
    ticket('app/T-2', { queue_position: 2, queue_error: null, queue_reason: 'plan being checked', queue_force: false }),
    ticket('app/T-6', { queue_position: 3, queue_error: null, queue_reason: null, queue_force: false }),
    ticket('app/T-7', { queue_position: 4, queue_error: null, queue_reason: null, queue_force: true }),
    ticket('app/T-4', { queue_position: null, queue_error: null, queue_reason: null, queue_force: false }),
  ]);
  const reason = (key: string): string | undefined => part(card(page, key), 'qreason')?.textContent;
  assert.deepEqual(['app/T-3', 'app/T-2', 'app/T-6', 'app/T-7', 'app/T-4'].map(reason), ['plan not ready: 2 blocker, 1 major', 'plan being checked', undefined, undefined, undefined]);
  assert.deepEqual(['app/T-3', 'app/T-2', 'app/T-6', 'app/T-7', 'app/T-4'].map((key) => button(card(page, key), 'Start anyway') !== undefined), [true, true, false, false, false]);
  button(card(page, 'app/T-3'), 'Start anyway')!.click();
  button(card(page, 'app/T-3'), 'Start anyway')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/force', '{"workspace":"app","ticket":"T-3"}']]);
  assert.equal(button(card(page, 'app/T-3'), 'Start anyway')!.disabled, true);
  posts(page)[0]!.respond(200, { ok: true, result: { force: true } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-3 starts when a slot is free, whatever its plan check says.');
  button(card(page, 'app/T-2'), 'Start anyway')!.click();
  await page.flush();
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'not_queued', message: 'app/T-2 is not in the queue.' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'not_queued: app/T-2 is not in the queue.');
  // The server's next tickets: forced, the line and the button go.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/T-3', { queue_position: 1, queue_error: null, queue_reason: 'plan not ready: 2 blocker, 1 major', queue_force: true })], archived: [], queue: QUEUE });
  await page.flush();
  assert.deepEqual([reason('app/T-3'), button(card(page, 'app/T-3'), 'Start anyway')], [undefined, undefined]);
  // The approval the workspace requires holds a card forced or not, with its help and without Start anyway; a forced
  // one also says its check is forced. A plan the queue could not read shows forced or not; another forced card stays silent.
  page.streams.at(-1)!.emit('tickets', {
    tickets: [
      ticket('app/A-1', { queue_position: 1, queue_error: null, queue_reason: 'plan approval required', queue_force: false }),
      ticket('app/A-2', { queue_position: 2, queue_error: null, queue_reason: 'plan approval required', queue_force: true }),
      ticket('app/A-3', { queue_position: 3, queue_error: null, queue_reason: 'plan unavailable', queue_force: false }),
      ticket('app/A-4', { queue_position: 4, queue_error: null, queue_reason: 'plan unavailable', queue_force: true }),
      ticket('app/A-5', { queue_position: 5, queue_error: null, queue_reason: 'plan not ready: 1 blocker, 0 major', queue_force: true }),
      ticket('app/A-6', { queue_position: 6, queue_error: null, queue_reason: 'plan approved', queue_force: false }),
    ],
    archived: [], queue: QUEUE,
  });
  await page.flush();
  const keys = ['app/A-1', 'app/A-2', 'app/A-3', 'app/A-4', 'app/A-5', 'app/A-6'];
  const lines = (key: string): Array<[string, string | null]> => card(page, key).all().filter((element) => element.classList.contains('qreason')).map((element) => [element.textContent, (element as unknown as { title?: string }).title ?? null]);
  const help = 'Approve the saved Task revision to start.';
  const unreadable = 'The queue could not read the saved Task file or its workflow; open the ticket to see why';
  const checkHelp = 'The queue starts a ticket once the Task check of its current Task file is ready, or after Start anyway';
  assert.deepEqual(keys.map(lines), [
    [['plan approval required', help]], [['plan approval required', help], ['plan check forced', null]], [['plan unavailable', unreadable]], [['plan unavailable', unreadable]], [],
    [['plan approved', checkHelp]],
  ]);
  // Start anyway only for the unforced check hold (an exact match: "plan approved" is not the approval hold).
  assert.deepEqual(keys.map((key) => button(card(page, key), 'Start anyway') !== undefined), [false, false, false, false, false, true]);
});

test('board client (SF-236): a queued card whose start could not fetch says when the queue tries again (HH:MM, local time); none without a retry or out of the queue', async () => {
  const at = '2026-11-14T19:05:00.000Z';
  const page = await openQueue([
    ticket('app/T-3', { queue_position: 1, queue_error: null, queue_reason: null, queue_force: false, queue_retry: { code: 'fetch_failed', at, retries: 1 } }),
    ticket('app/T-2', { queue_position: 2, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null }),
    ticket('app/T-4', { queue_position: null, queue_error: null, queue_reason: null, queue_force: false }),
  ]);
  const date = new Date(at);
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const retry = (key: string): string | undefined => part(card(page, key), 'qretry')?.textContent;
  assert.deepEqual(['app/T-3', 'app/T-2', 'app/T-4'].map(retry), [`start failed (fetch_failed); next try ${hhmm}`, undefined, undefined]);
});

test('board client (SF-071): drag and drop and Alt+Up / Alt+Down post api/queue/move; a drop goes before the card it lands on', async () => {
  const page = await openQueue(queuedTickets());
  const drag = (key: string, name: string, extra: Record<string, unknown> = {}) => card(page, key).dispatch(name, extra);
  const data: Record<string, string> = {};
  const transfer = { effectAllowed: '', setData: (type: string, value: string) => (data[type] = value) };
  // T-2 (2) dropped on T-3 (1): position 1.
  drag('app/T-2', 'dragstart', { dataTransfer: transfer });
  assert.deepEqual([card(page, 'app/T-2').classList.contains('dragging'), transfer.effectAllowed, data['text/plain']], [true, 'move', 'app/T-2']);
  const over = drag('app/T-3', 'dragover');
  assert.deepEqual([over.defaultPrevented, card(page, 'app/T-3').classList.contains('dropbefore')], [true, true]);
  drag('app/T-6', 'dragover');
  assert.deepEqual([card(page, 'app/T-3').classList.contains('dropbefore'), card(page, 'app/T-6').classList.contains('dropbefore')], [false, true]);
  // Over a card out of the queue: no place to drop before.
  drag('app/T-4', 'dragover');
  assert.equal(page.document.querySelectorAll('.dropbefore').length, 0);
  drag('app/T-3', 'dragover');
  drag('app/T-3', 'drop');
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/move', '{"workspace":"app","ticket":"T-2","to":1}']]);
  assert.equal(page.document.querySelectorAll('.dragging, .dropbefore').length, 0);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 1 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-2 moved to position 1.');
  // T-3 (1) dropped on T-6 (3): before T-6, position 2.
  drag('app/T-3', 'dragstart');
  drag('app/T-6', 'drop');
  await page.flush();
  assert.equal(posts(page)[1]!.body, '{"workspace":"app","ticket":"T-3","to":2}');
  posts(page)[1]!.respond(200, { ok: true, result: { position: 2 } });
  await page.flush();
  // Dropped on itself or outside the queue, or a drag that ends: nothing is posted.
  drag('app/T-3', 'dragstart');
  drag('app/T-3', 'drop');
  drag('app/T-6', 'dragstart');
  drag('app/T-6', 'dragend');
  drag('app/T-4', 'drop');
  drag('app/T-4', 'dragstart');
  drag('app/T-3', 'drop');
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.equal(page.document.querySelectorAll('.dragging, .dropbefore').length, 0);
  // Alt+Up / Alt+Down on a focused queued card: one place; not past either end, not on a card out of the queue.
  card(page, 'app/T-2').focus();
  assert.equal(page.key('ArrowUp', { altKey: true }).defaultPrevented, true);
  await page.flush();
  assert.equal(posts(page)[2]!.body, '{"workspace":"app","ticket":"T-2","to":1}');
  posts(page)[2]!.respond(200, { ok: true, result: { position: 1 } });
  await page.flush();
  card(page, 'app/T-3').focus();
  page.key('ArrowUp', { altKey: true });
  card(page, 'app/T-6').focus();
  page.key('ArrowDown', { altKey: true });
  card(page, 'app/T-4').focus();
  page.key('ArrowUp', { altKey: true });
  await page.flush();
  assert.equal(posts(page).length, 3);
  card(page, 'app/T-3').focus();
  page.key('ArrowDown', { altKey: true });
  await page.flush();
  assert.equal(posts(page)[3]!.body, '{"workspace":"app","ticket":"T-3","to":2}');
});

test('board client: no element of the page has an inline style and no prototype-only part exists; values go in as text', async () => {
  const html = await readFile(new URL('dashboard.html', STATIC_DIR), 'utf8');
  assert.doesNotMatch(html, /\sstyle=/);
  const scripts = await readScripts();
  for (const { file, source } of scripts) {
    assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML|setAttribute\('style'|\.style\.(?!setProperty)/, file);
  }
  const jobs = [
    job('W', 'working'), job('N', 'needs_human', { error: { code: 'gate_rounds', message: 'x' } }), job('R', 'ready_for_human_review'),
    job('P', 'pushed', { mr: { number: 3, state: 'open', url: 'https://github.com/acme/app/pull/3' }, mr_host: { host: 'github', reason: null } }),
  ];
  const page = await openBoard(jobs, [ticket('app/T-1', { job: 'failed' }), ticket('app/P')], [workspace('app'), workspace('web')]);
  // A pushed card's merge request link goes to the host; it does not open the job's page.
  card(page, 'app/P').all().find((element) => element.tagName === 'A')!.click();
  assert.equal(page.$('job').hidden, true);
  card(page, 'app/T-1').click();
  card(page, 'app/W').click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(jobs[0]!));
  const elements = page.document.documentElement.all();
  assert.deepEqual(elements.filter((element) => element.getAttribute('style') !== null).map((element) => element.id || element.className), []);
  for (const selector of ['.proto-badge', '.vbar', '#statePanel', '.simtag', '.block.sim', '#scenario', '#simBtns', '#stateBtn']) {
    assert.equal(page.document.querySelectorAll(selector).length, 0, selector);
  }
  assert.doesNotMatch(page.document.documentElement.textContent, /PROTOTYPE|\(prototype\)|Simulated|simulated/);
  for (const { file, source } of scripts) {
    assert.doesNotMatch(source, /PROTOTYPE|\(prototype\)|Simulated/, file);
  }
});

test('board client: the ChatGPT reviewer is not shown anywhere', async () => {
  const page = await openBoard([job('T-1', 'awaiting_review', { reviewer: 'none' })], [ticket('app/T-2', { reviewer: { status: 'none' } })], [workspace('app')], '#app/T-1');
  page.streams.at(-1)!.emit('subscriptions', { subscriptions: [{ id: 'sub_1', input: {}, host: 'chatgpt.example', refreshBefore: '2026-11-08T09:00:00.000Z', job: null }] });
  page.streams.at(-1)!.emit('job', { ...detail(job('T-1', 'awaiting_review')), reviewer: { status: 'none' }, reviewerSetup: { guide: 'Call guide.', instruction: 'x' } });
  for (const id of ['reviewer', 'nudge-button', 'test-event-button', 'subscription-list', 'setup-guide']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
  const text = [...COLUMNS.map((column) => page.$(LISTS[column]).textContent), page.$('job').textContent].join(' ');
  assert.doesNotMatch(text, /Reviewer|no reviewer|Nudge|test event|Subscriptions/);
});

test('board client: a job whose turn went on by itself after the turn limit says so in one line on its card (SF-069)', async () => {
  const line = 'The Implementer reached the turn limit while making progress; the factory went on by itself (1 of 1).';
  const page = await openBoard([job('J-1', 'working', { turn_limit: line }), job('J-2', 'working', { turn_limit: null })], []);
  const notes = (key: string) => card(page, key).all().filter((element) => element.classList.contains('note')).map((element) => element.textContent);
  assert.deepEqual(notes('app/J-1'), [line]);
  assert.deepEqual(notes('app/J-2'), []);
});

// SF-084: the dependencies of the tickets, as the server sends them in the tickets payload.
const dep = (key: string, state: string) => {
  const [workspace, name] = key.split('/') as [string, string];
  return { workspace, ticket: name, state };
};
const lineOf = (item: FakeElement, className: string): FakeElement | undefined => item.all().find((element) => element.classList.contains('deps') && element.classList.contains(className));
const chips = (line: FakeElement | undefined): Array<[string, string]> => (line === undefined ? [] : line.all().filter((element) => element.classList.contains('dchip')).map((element) => [element.textContent, element.className]));

test('board client (SF-084): Waits for with a chip per dependency and its state mark; nothing once all are merged; Start says what it waits for; Needed by on the cards waited for', async () => {
  const page = await openBoard([job('B-1', 'working'), job('M-1', 'pushed')], [
    ticket('app/Q-1', { lands_after: [dep('app/M-1', 'merged'), dep('app/B-1', 'running'), dep('app/P-1', 'pushed'), dep('app/N-1', 'planned'), dep('web/X-1', 'missing')] }),
    ticket('app/Q-2', { lands_after: [dep('app/M-1', 'merged')] }),
    ticket('app/N-1'),
    ticket('app/Q-3'),
  ], [workspace('app'), workspace('web')]);
  const waits = lineOf(card(page, 'app/Q-1'), 'waits')!;
  assert.equal(waits.children[0] instanceof Object && (waits.children[0] as FakeElement).textContent, 'Waits for');
  assert.deepEqual(chips(waits), [
    ['✓ M-1', 'dchip dep-merged'], ['⧗ B-1', 'dchip dep-running'], ['⧗ P-1', 'dchip dep-pushed'], ['⧗ N-1', 'dchip dep-planned'], ['✗ web/X-1', 'dchip dep-missing'],
  ]);
  // Never colour alone: the mark, and the state in words as the chip's title.
  assert.deepEqual(waits.all().filter((element) => element.classList.contains('dchip')).map((element) => element.getAttribute('title')),
    ['app/M-1: merged', 'app/B-1: running', 'app/P-1: pushed, not merged yet', 'app/N-1: planned, not started', 'web/X-1: no Task file and no job']);
  const start = button(card(page, 'app/Q-1'), 'Start')!;
  assert.deepEqual([start.className, start.getAttribute('title')], ['btn small', 'Waits for B-1, P-1, N-1, web/X-1']);
  // All merged: nothing extra, Start as on any card.
  assert.equal(lineOf(card(page, 'app/Q-2'), 'waits'), undefined);
  assert.equal(button(card(page, 'app/Q-2'), 'Start')!.getAttribute('title'), null);
  assert.equal(lineOf(card(page, 'app/Q-3'), 'waits'), undefined);
  // Needed by: on the Queue card, the running job's and the Done card of the tickets waited for.
  assert.deepEqual(chips(lineOf(card(page, 'app/N-1'), 'needed')), [['Q-1', 'dchip']]);
  assert.equal(lineOf(card(page, 'app/N-1'), 'needed')!.children[0] instanceof Object && (lineOf(card(page, 'app/N-1'), 'needed')!.children[0] as FakeElement).textContent, 'Needed by');
  assert.deepEqual(chips(lineOf(card(page, 'app/B-1'), 'needed')), [['Q-1', 'dchip']]);
  assert.deepEqual(chips(lineOf(card(page, 'app/M-1'), 'needed')), [['Q-1', 'dchip'], ['Q-2', 'dchip']]);
  assert.equal(lineOf(card(page, 'app/Q-3'), 'needed'), undefined);
  // A live job's Task file (job_lands_after) counts for Needed by too.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/Q-3')], archived: [], job_lands_after: [{ workspace: 'app', ticket: 'B-1', lands_after: [dep('app/Q-3', 'planned')] }] });
  assert.deepEqual(chips(lineOf(card(page, 'app/Q-3'), 'needed')), [['B-1', 'dchip']]);
  assert.equal(lineOf(card(page, 'app/B-1'), 'waits'), undefined);
});

test('board client (SF-084): hovering or focusing a card outlines its dependencies and dependents and dims the rest; leaving or Escape clears it', async () => {
  const page = await openBoard([job('B-1', 'working'), job('D-1', 'pushed')], [
    ticket('app/Q-1', { lands_after: [dep('app/B-1', 'running')] }),
    ticket('app/Q-2', { lands_after: [dep('app/Q-1', 'planned')] }),
    ticket('app/Q-3'),
  ]);
  const marks = () => ['app/Q-1', 'app/Q-2', 'app/Q-3', 'app/B-1', 'app/D-1'].map((key) => {
    const item = card(page, key);
    return item.classList.contains('rel') ? 'rel' : item.classList.contains('dim') ? 'dim' : '';
  });
  assert.deepEqual(marks(), ['', '', '', '', '']);
  part(card(page, 'app/Q-1'), 'title')!.dispatch('mouseover');
  assert.deepEqual(marks(), ['', 'rel', 'dim', 'rel', 'dim']);
  // Kept across a new rendering of the board.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('B-1', 'working'), job('D-1', 'pushed')] });
  assert.deepEqual(marks(), ['', 'rel', 'dim', 'rel', 'dim']);
  // Off the cards: cleared; a card without dependencies or dependents dims nothing.
  page.$('board-hint').dispatch('mouseover');
  assert.deepEqual(marks(), ['', '', '', '', '']);
  card(page, 'app/Q-3').dispatch('mouseover');
  assert.deepEqual(marks(), ['', '', '', '', '']);
  // The focus does it too; Escape clears it; the pointer leaving the columns clears it.
  card(page, 'app/B-1').focus();
  card(page, 'app/B-1').dispatch('focusin');
  assert.deepEqual(marks(), ['rel', 'dim', 'dim', '', 'dim']);
  page.key('Escape');
  assert.deepEqual(marks(), ['', '', '', '', '']);
  card(page, 'app/Q-2').dispatch('focusin');
  assert.deepEqual(marks(), ['rel', '', 'dim', 'dim', 'dim']);
  card(page, 'app/Q-2').dispatch('focusout', { relatedTarget: page.$('board-hint') });
  assert.deepEqual(marks(), ['', '', '', '', '']);
  card(page, 'app/Q-2').dispatch('mouseover');
  page.$('cols').dispatch('mouseleave');
  assert.deepEqual(marks(), ['', '', '', '', '']);
});

test('board client (SF-084): a chip scrolls to its card and focuses it, lifting a filter that hides it; a ticket without a card says so; the click opens nothing', async () => {
  const page = await openBoard([{ ...job('W-1', 'working'), workspace: 'web' }], [
    ticket('app/Q-1', { lands_after: [dep('web/W-1', 'running'), dep('app/GONE', 'missing')] }),
    ticket('app/Q-2'),
  ], [workspace('app'), workspace('web')]);
  const chip = (text: string) => lineOf(card(page, 'app/Q-1'), 'waits')!.all().find((element) => element.classList.contains('dchip') && element.textContent.endsWith(text))!;
  chip('web/W-1').click();
  await page.flush();
  const target = card(page, 'web/W-1');
  assert.deepEqual([page.document.activeElement, target.scrolledIntoView, page.location.hash, page.$('drawer').hidden], [target, 1, '', true]);
  // Its card outlined with the others dimmed.
  assert.deepEqual([card(page, 'app/Q-1').classList.contains('rel'), card(page, 'app/Q-2').classList.contains('dim')], [true, true]);
  // Filtered out: the filter goes back to every workspace.
  page.$('workspace-filter').value = 'app';
  page.$('workspace-filter').dispatch('change');
  assert.deepEqual(keys(page, 'implementing'), []);
  chip('web/W-1').click();
  assert.deepEqual([keys(page, 'implementing'), page.document.activeElement], [['web/W-1'], card(page, 'web/W-1')]);
  // No card: the toast says so.
  chip('GONE').click();
  assert.equal(page.$('toast-text').textContent, 'app/GONE has no card on the board: no Task file and no job.');
  // Needed by's chip goes the other way.
  lineOf(card(page, 'web/W-1'), 'needed')!.all().find((element) => element.classList.contains('dchip'))!.click();
  assert.equal(page.document.activeElement, card(page, 'app/Q-1'));
});

test('board client (SF-084): a dependency cycle of any length shows on each of its cards in the error colour, without hanging', async () => {
  const page = await openBoard([], [
    ticket('app/A', { lands_after: [dep('app/B', 'planned')] }),
    ticket('app/B', { lands_after: [dep('app/C', 'planned')] }),
    ticket('app/C', { lands_after: [dep('app/A', 'planned'), dep('web/W', 'planned')] }),
    ticket('app/S', { lands_after: [dep('app/S', 'planned')] }),
    ticket('app/D', { lands_after: [dep('app/A', 'planned')] }),
    ticket('web/W'),
  ], [workspace('app'), workspace('web')]);
  const cycle = (key: string) => lineOf(card(page, key), 'cycle')?.textContent;
  assert.deepEqual(['app/A', 'app/B', 'app/C', 'app/S', 'app/D', 'web/W'].map(cycle),
    ['Dependency cycle: A → B → C → A', 'Dependency cycle: B → C → A → B', 'Dependency cycle: C → A → B → C', 'Dependency cycle: S → S', undefined, undefined]);
});

// SF-263: the chains of parts, as the server sends them in the tickets payload (src/chains.ts).
const chainPart = (ticket: string, n: number, state: string, base = 'main') => ({ ticket, n, base, state });
const chain = (ticket: string, count: number, parts: Array<ReturnType<typeof chainPart>>) => ({ workspace: 'app', ticket, count, parts });
const chainLines = (page: Page, key: string): string[] => card(page, key).all().filter((element) => element.classList.contains('chain')).map((element) => element.textContent);

test('board client (SF-263): the cards of a chain\'s parts and of its main ticket say how far the chain is, right after the title; other cards and a payload without chains get no line', async () => {
  const tickets = [ticket('app/APP-12-4'), ticket('app/APP-12'), ticket('app/T-9')];
  const page = await openBoard([job('APP-12-3', 'ready_for_human_review'), job('J-9', 'working')], tickets);
  // BL-4: a tickets event without chains (an older sf serve) draws none.
  for (const key of ['app/APP-12-3', 'app/APP-12-4', 'app/APP-12', 'app/T-9', 'app/J-9']) {
    assert.deepEqual(chainLines(page, key), [], key);
  }
  const app12 = chain('APP-12', 4, [chainPart('APP-12-1', 1, 'merged'), chainPart('APP-12-2', 2, 'merged'), chainPart('APP-12-3', 3, 'ready'), chainPart('APP-12-4', 4, 'planned')]);
  page.streams.at(-1)!.emit('tickets', { tickets, archived: [], job_lands_after: [], chains: [app12] });
  // BL-1: the job card and the Queue card of the parts, and the main ticket's Queue card.
  for (const key of ['app/APP-12-3', 'app/APP-12-4', 'app/APP-12']) {
    assert.deepEqual(chainLines(page, key), ['APP-12: 2/4 merged, 3rd ready to submit'], key);
  }
  for (const key of ['app/APP-12-3', 'app/APP-12']) {
    const children = card(page, key).children as FakeElement[];
    const title = children.findIndex((child) => child.classList.contains('title'));
    const line = children.findIndex((child) => child.classList.contains('chain'));
    assert.equal(children[line]!.className, 'meta chain');
    assert.ok(line > title, key);
  }
  // A card outside every chain is unchanged.
  assert.deepEqual([chainLines(page, 'app/T-9'), chainLines(page, 'app/J-9')], [[], []]);
  // BL-4: an empty chains list draws none.
  page.streams.at(-1)!.emit('tickets', { tickets, archived: [], job_lands_after: [], chains: [] });
  for (const key of ['app/APP-12-3', 'app/APP-12-4', 'app/APP-12']) {
    assert.deepEqual(chainLines(page, key), [], key);
  }
});

test('board client (SF-263): the phrase of the first number with no merged part, by its state; k counts numbers, not parts; the ordinals', async () => {
  const merged = (main: string, upTo: number) => Array.from({ length: upTo }, (_, index) => chainPart(`${main}-${index + 1}`, index + 1, 'merged'));
  // BL-2: one chain per phrase, read on the main ticket's Queue card.
  const phrases: Array<[string, ReturnType<typeof chain>, string]> = [
    ['C-1', chain('C-1', 2, [...merged('C-1', 1), chainPart('C-1-2', 2, 'on_part', 'main')]), 'C-1: 1/2 merged, 2nd to be moved onto main'],
    ['C-2', chain('C-2', 2, [...merged('C-2', 1), chainPart('C-2-2', 2, 'submitted')]), 'C-2: 1/2 merged, 2nd submitted'],
    ['C-3', chain('C-3', 2, [...merged('C-3', 1), chainPart('C-3-2', 2, 'working')]), 'C-3: 1/2 merged, 2nd in progress'],
    ['C-4', chain('C-4', 2, [...merged('C-4', 1), chainPart('C-4-2', 2, 'stopped')]), 'C-4: 1/2 merged, 2nd waits for you'],
    ['C-5', chain('C-5', 2, [...merged('C-5', 1), chainPart('C-5-2', 2, 'planned')]), 'C-5: 1/2 merged, 2nd planned'],
    ['C-6', chain('C-6', 3, [...merged('C-6', 1), chainPart('C-6-3', 3, 'planned')]), 'C-6: 1/3 merged, 2nd not written yet'],
    ['C-7', chain('C-7', 4, merged('C-7', 4)), 'C-7: 4/4 merged'],
    // Out of order, and two parts with one number: 1 and 3 merged count 2; the 2nd's first part by ticket.
    ['C-8', chain('C-8', 3, [chainPart('C-8-1a', 1, 'merged'), chainPart('C-8-1b', 1, 'merged'), chainPart('C-8-2a', 2, 'ready'), chainPart('C-8-2b', 2, 'planned'), chainPart('C-8-3', 3, 'merged')]),
      'C-8: 2/3 merged, 2nd ready to submit'],
  ];
  // BL-3: count 20, the parts merged up to n - 1.
  const ordinals: Array<[number, string]> = [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [11, '11th'], [12, '12th'], [13, '13th'], [20, '20th']];
  for (const [n, word] of ordinals) {
    phrases.push([`O-${n}`, chain(`O-${n}`, 20, [...merged(`O-${n}`, n - 1), chainPart(`O-${n}-${n}`, n, 'planned')]), `O-${n}: ${n - 1}/20 merged, ${word} planned`]);
  }
  const tickets = phrases.map(([main]) => ticket(`app/${main}`));
  const page = await openBoard([], tickets);
  page.streams.at(-1)!.emit('tickets', { tickets, archived: [], job_lands_after: [], chains: phrases.map(([, row]) => row) });
  for (const [main, , line] of phrases) {
    assert.deepEqual(chainLines(page, `app/${main}`), [line], main);
  }
});

test('board client (SF-084): each card has its workspace stripe and chip; the configured colour wins over the hash; a long name is shown whole (SF-280)', async () => {
  const long = 'customer-portal-frontend-app';
  const page = await openBoard([job('T-1', 'working'), { ...job('L-1', 'needs_human'), workspace: long }], [ticket('web/W-1'), ticket(`${long}/L-2`)],
    [workspace('app'), workspace('web', 'orange'), workspace(long)]);
  assert.deepEqual(['app/T-1', 'web/W-1'].map((key) => card(page, key).className), ['card ws-teal', 'card ws-orange']);
  const chip = part(card(page, 'web/W-1'), 'wschip')!;
  assert.deepEqual([chip.className, chip.textContent, chip.getAttribute('title')], ['wschip ws-orange', 'web', 'Workspace web']);
  assert.equal(chip.all().length, 0);
  // The hash of the name, as the server sends it, when none is configured: a+p+p = 321, 321 mod 8 = 1.
  assert.equal(part(card(page, 'app/T-1'), 'wschip')!.className, 'wschip ws-teal');
  for (const key of [`${long}/L-1`, `${long}/L-2`]) {
    const item = part(card(page, key), 'wschip')!;
    assert.deepEqual([item.textContent, item.getAttribute('title')], ['customer-portal-frontend-app', `Workspace ${long}`]);
  }
  // A workspace the registry no longer lists: no colour class, the name still there.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app')] });
  assert.deepEqual([card(page, 'web/W-1').className, part(card(page, 'web/W-1'), 'wschip')!.textContent], ['card', 'web']);
});

test('board client (SF-280): a labelled workspace\'s chip says its label on the Home, the board and the job page header; its title the name; without the label, the whole name', async () => {
  const name = 'app-frontend-second';
  const labelled = [workspace(name, undefined, 'second')];
  const jobs = [{ ...job('A-1', 'needs_human'), workspace: name }];
  const chipOf = (item: FakeElement): string[] => {
    const chip = part(item, 'wschip')!;
    assert.equal(chip.all().length, 0);
    return [chip.className, chip.textContent, chip.getAttribute('title')!];
  };
  const expected = [`wschip ws-${workspaceColor(name)}`, 'second', `Workspace ${name}`];
  assert.deepEqual(chipOf(homeCard(await openBoard(jobs, [], labelled, '#home'), `${name}/A-1`)), expected);
  const board = await openBoard(jobs, [], labelled, '');
  assert.deepEqual(chipOf(card(board, `${name}/A-1`)), expected);
  board.streams.at(-1)!.emit('workspaces', { workspaces: [workspace(name)] });
  assert.deepEqual(chipOf(card(board, `${name}/A-1`)), [`wschip ws-${workspaceColor(name)}`, name, `Workspace ${name}`]);
  assert.deepEqual(chipOf((await openBoard(jobs, [], labelled, `#${name}/A-1`)).$('jhead')), expected);
});

test('board client (SF-084): the job page header shows the workspace chip in its colour, Waits for and Needed by', async () => {
  const page = await openBoard([job('T-1', 'working')], [ticket('app/Q-1', { lands_after: [dep('app/T-1', 'running')] }), ticket('app/M-1')], [workspace('app', 'red')], '#app/T-1');
  page.streams.at(-1)!.emit('tickets', {
    tickets: [ticket('app/Q-1', { lands_after: [dep('app/T-1', 'running')] }), ticket('app/M-1')], archived: [],
    job_lands_after: [{ workspace: 'app', ticket: 'T-1', lands_after: [dep('app/M-1', 'planned')] }],
  });
  await page.flush();
  assert.ok(onJobPage(page));
  const head = page.$('jhead');
  assert.equal(part(head, 'wschip')!.className, 'wschip ws-red');
  assert.deepEqual([chips(lineOf(head, 'waits')), chips(lineOf(head, 'needed'))], [[['⧗ M-1', 'dchip dep-planned']], [['Q-1', 'dchip']]]);
  // A chip goes back to the board, to that card.
  lineOf(head, 'needed')!.all().find((element) => element.classList.contains('dchip'))!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.document.activeElement], [false, card(page, 'app/Q-1')]);
});

// SF-072: a job parked on a usage limit, as the jobs payload has it.
const PARK_AT = '2026-11-04T22:00:00.000Z';
const parkedJob = (ticket: string, extra: Record<string, unknown> = {}) => job(ticket, 'waiting_limit', {
  iteration: 0, paused: { from: 'working', step: 'turn', at: PARK_AT }, limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' }, ...extra,
});

test('board client (SF-072): a parked job is in Implementing, holds its slot and says when the limit resets; after a reset under wait its card asks to resume and Resume posts at once', async () => {
  const page = await openBoard([parkedJob('T-1'), parkedJob('T-2', { limit: { provider: 'codex', resets_at: '2026-11-05T01:00:00.000Z', reset_seen: true, notified_at: PARK_AT } }), job('T-3', 'working')], []);
  assert.deepEqual(keys(page, 'implementing').sort(), ['app/T-1', 'app/T-2', 'app/T-3']);
  const parked = card(page, 'app/T-1');
  // 03:00 in Sofia; the turn was under way: iteration 1.
  assert.deepEqual([part(parked, 'parked')?.textContent, part(parked, 'meta')?.textContent, part(parked, 'now')], ['Waiting for limits · resets at 03:00', 'Iteration 1 · parked, holds its slot', undefined]);
  assert.deepEqual(labels(parked), []);
  assert.equal(page.$('health-run').textContent, '3 running');
  const reset = card(page, 'app/T-2');
  assert.deepEqual([part(reset, 'parked')?.textContent, labels(reset)], ['Limit reset: resume?', ['Resume']]);
  button(reset, 'Resume')!.click();
  button(reset, 'Resume')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-2/resume', '{}']]);
  // The job page's sentence (the composer is in dashboard-job-client.test.ts).
  const jobPage = await openBoard([parkedJob('T-1')], [], [workspace('app')], '#app/T-1');
  assert.equal(jobPage.$('jhead').all().find((element) => element.className === 'sentence')!.textContent,
    'Waiting for limits: the Claude usage limit resets at 03:00 (iteration 1). The factory resumes it then; Resume now goes on before the reset (with your message, if you write one below)');
});

test('board client (SF-407): a job parked on an expired Claude login says when the login is retried, and once due under wait asks to resume; both offer Resume now and Abort; the spent budget offers Go on, Restart and Abort', async () => {
  const LOGIN_LIMIT = { provider: 'claude', resets_at: '2026-11-05T01:02:00.000Z', kind: 'login' };
  const pending = parkedJob('L-1', { limit: LOGIN_LIMIT });
  const due = parkedJob('L-2', { limit: { ...LOGIN_LIMIT, reset_seen: true, notified_at: PARK_AT } });
  const spent = job('L-3', 'needs_human', { error: { code: 'session_failed', message: 'The Claude login expired and was not renewed: log in to Claude Code again, then Go on.' } });
  const page = await openBoard([pending, due, spent], []);
  // 03:02 in Sofia; the turn was under way: iteration 1, on its own line as for a usage limit.
  const waiting = card(page, 'app/L-1');
  assert.deepEqual([part(waiting, 'parked')?.textContent, part(waiting, 'meta')?.textContent, labels(waiting)],
    ['Waiting for the Claude login to renew · retry at 03:02', 'Iteration 1 · parked, holds its slot', []]);
  const retry = card(page, 'app/L-2');
  assert.deepEqual([part(retry, 'parked')?.textContent, part(retry, 'meta')?.textContent, labels(retry)],
    ['Claude login retry due: resume?', 'Iteration 1 · parked, holds its slot', ['Resume']]);
  button(retry, 'Resume')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/L-2/resume', '{}']]);
  // The actions the server gives: Resume now and Abort in either phase; the ordinary row of session_failed once the budget is spent.
  const ids = (row: Job): Array<[string, string]> => (row as unknown as { actions: Array<{ action: string; label: string }> }).actions.map((shown) => [shown.action, shown.label]);
  assert.deepEqual(ids(pending), [['resume', 'Resume now'], ['abort', 'Abort…']]);
  assert.deepEqual(ids(due), [['resume', 'Resume now'], ['abort', 'Abort…']]);
  assert.deepEqual(ids(spent).map(([id]) => id), ['goon', 'restart', 'abort']);
  // The job page's sentences.
  const sentenceOf = async (row: Job): Promise<string> => {
    const jobPage = await openBoard([row], [], [workspace('app')], `#app/${row.ticket}`);
    return jobPage.$('jhead').all().find((element) => element.className === 'sentence')!.textContent;
  };
  assert.equal(await sentenceOf(pending), 'Waiting for the Claude login to renew (retry at 03:02, iteration 1). Resume now goes on (with your message, if you write one below)');
  assert.equal(await sentenceOf(due), 'The Claude login retry is due (iteration 1). Resume now goes on (with your message, if you write one below)');
});

test('board client (SF-072): #qstatus while a job is parked: held by the usage limit with its reset, whatever the hold by hand; once every reset passed under wait, the jobs to resume', async () => {
  const page = await openQueue(queuedTickets(), { ...QUEUE, running: 2, limit_hold: { parked: 1, resets_at: '2026-11-05T01:00:00.000Z' } });
  assert.deepEqual([page.$('qstatus').className, page.$('qstatus').textContent], ['qstatus held', 'Queue held: usage limit, resets at 03:00 · 2 running']);
  const stream = page.streams.at(-1)!;
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, held: true, hold_reason: 'usage limit reset; release the queue to go on', limit_hold: { parked: 1, resets_at: null } } });
  assert.deepEqual([page.$('qstatus').className, page.$('qstatus').textContent], ['qstatus held', 'Queue held: usage limit reset, resume the parked jobs · 1 running']);
  stream.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, held: true, hold_reason: 'usage limit reset; release the queue to go on' } });
  assert.equal(page.$('qstatus').textContent, 'Queue held: usage limit reset; release the queue to go on · 1 running');
});

test('board client (SF-072, SF-160): the rules are in the factory pill\'s popover with the queue\'s rule checked; a choice posts api/queue/rule once and keeps the popover open; Escape and a click outside close it', async () => {
  const page = await openQueue(queuedTickets(), { ...QUEUE, on_limit: 'resume-only' });
  const rules = (): Array<[string, boolean]> => ['resume-then-queue', 'resume-only', 'wait'].map((rule) => [rule, page.$(`rule-${rule}`).checked]);
  const pill = page.$('health-light');
  assert.deepEqual([page.$('health-panel').hidden, pill.getAttribute('aria-expanded')], [true, 'false']);
  pill.click();
  await page.flush();
  assert.deepEqual([page.$('health-panel').hidden, pill.getAttribute('aria-expanded'), page.$('qctl').hidden], [false, 'true', false]);
  assert.deepEqual(rules(), [['resume-then-queue', false], ['resume-only', true], ['wait', false]]);
  page.$('rule-wait').checked = true;
  page.$('rule-wait').click();
  page.$('rule-wait').dispatch('change');
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/rule', '{"rule":"wait"}']]);
  assert.equal(page.$('health-panel').hidden, false);
  assert.equal(page.$('rule-wait').disabled, true);
  posts(page)[0]!.respond(200, { ok: true, result: { on_limit: 'wait' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'At a usage limit reset nothing resumes: you resume the parked jobs.');
  // The board shows the server's rule: until the tickets come again, the old one.
  assert.deepEqual(rules(), [['resume-then-queue', false], ['resume-only', true], ['wait', false]]);
  page.streams.at(-1)!.emit('tickets', { tickets: queuedTickets(), archived: [], queue: { ...QUEUE, on_limit: 'wait' } });
  assert.deepEqual(rules(), [['resume-then-queue', false], ['resume-only', false], ['wait', true]]);
  // The same rule again posts nothing.
  page.$('rule-wait').dispatch('change');
  await page.flush();
  assert.equal(posts(page).length, 1);
  page.key('Escape');
  assert.deepEqual([page.$('health-panel').hidden, pill.getAttribute('aria-expanded')], [true, 'false']);
  pill.click();
  assert.equal(page.$('health-panel').hidden, false);
  page.$('cols').click();
  assert.equal(page.$('health-panel').hidden, true);
});

test('board client (SF-087): a Your turn card of fetch_failed, mr_serve_restarted or mr_failed posts Retry at once, once; after a conflict turn it opens the job instead; mr_push_failed keeps Push again', async () => {
  const fetchFailed = job('T-1', 'needs_human', { error: { code: 'fetch_failed', message: 'git fetch origin main failed.' } });
  const interrupted = job('T-2', 'needs_human', { error: { code: 'mr_interrupted', message: 'paused' } });
  const conflicted = job('T-3', 'needs_human', { error: { code: 'mr_failed', message: 'boom' }, mr_conflict_turn: true });
  const push = job('T-4', 'needs_human', { error: { code: 'mr_push_failed', message: 'offline' }, prepared_commit: 'a'.repeat(40) });
  const page = await openBoard([fetchFailed, interrupted, conflicted, push], []);
  assert.equal(part(card(page, 'app/T-1'), 'reason')!.textContent, 'Fetch failed');
  assert.deepEqual(labels(card(page, 'app/T-1')), ['Retry']);
  assert.deepEqual(labels(card(page, 'app/T-2')), ['Retry']);
  assert.deepEqual(labels(card(page, 'app/T-3')), ['Tell it to go on']);
  assert.equal(button(card(page, 'app/T-3'), 'Tell it to go on')!.dataset.run, undefined);
  assert.equal(labels(card(page, 'app/T-4'))[0], 'Push again');

  button(card(page, 'app/T-1'), 'Retry')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/jobs/app/T-1/retry', '{}']]);
  assert.equal(button(card(page, 'app/T-1'), 'Retry')!.disabled, true);
  button(card(page, 'app/T-1'), 'Retry')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'preparing_mr', iteration: 2, branch: 'T-1-x' } });
  await page.flush();
  assert.match(card(page, 'app/T-1').textContent, /MR preparation runs again \(state preparing_mr\)\./);
  assert.equal(onJobPage(page), false);
});

test('board client (SF-129): each Your turn card keeps its single primary, read from the payload: Retry on a retryable fetch_failed, Retry review on review_failed, the stop\'s button otherwise', async () => {
  const stop = (ticket: string, code: string, extra: Record<string, unknown> = {}) => job(ticket, 'needs_human', { error: { code, message: `The ${code} message.` }, ...extra });
  const cases: Array<[ReturnType<typeof job>, string]> = [
    [stop('A-1', 'fetch_failed'), 'Retry'],
    [stop('A-2', 'fetch_failed', { mr_conflict_turn: true }), 'Tell it to go on'],
    [stop('A-3', 'review_failed'), 'Retry review'],
    [stop('A-4', 'tests_unavailable'), 'Retry'],
    [stop('A-5', 'mr_rebase_failed'), 'Retry'],
    [stop('A-6', 'gate_budget'), 'Decide'],
    [stop('A-7', 'iteration_limit'), 'Give a direction'],
    [stop('A-8', 'session_failed', { error: { code: 'session_failed', message: "You've hit your limit · resets 3am" } }), 'Tell it to go on'],
    [stop('A-9', 'mr_conflict'), 'Tell it how'],
    [stop('B-1', 'guard_failed'), 'Retry'],
    [stop('B-5', 'odd_code'), 'Open the job'],
    [stop('B-2', 'mr_push_failed', { prepared_commit: 'a'.repeat(40) }), 'Push again'],
    [job('B-3', 'ready_for_human_review'), 'Review the MR and push'],
    [job('B-4', 'paused'), 'Resume'],
  ];
  const page = await openBoard(cases.map(([row]) => row), []);
  for (const [row, primary] of cases) {
    const shown = card(page, `app/${row.ticket}`).all().filter((node) => node.tagName === 'BUTTON' && node.classList.contains('primary'));
    assert.deepEqual(shown.map((node) => node.textContent), [primary], `${row.ticket} ${row.state} ${JSON.stringify(row.error)}`);
  }
  // A Retry the server does not offer is no card's primary, whatever the code says: the card opens
  // the job with the stop's own button, its words read the same availability.
  const fed = stop('C-1', 'fetch_failed') as ReturnType<typeof job> & { availability: Record<string, string> };
  const other = await openBoard([{ ...fed, availability: { ...fed.availability, retry: 'only after a transient MR preparation failure.' } } as ReturnType<typeof job>], []);
  assert.deepEqual(labels(card(other, 'app/C-1')), ['Tell it to go on']);
  assert.deepEqual([button(card(other, 'app/C-1'), 'Tell it to go on')!.dataset.run, button(card(other, 'app/C-1'), 'Tell it to go on')!.dataset.open], [undefined, 'app/C-1']);
  // The card's kind is the payload's stop_kind: the reason is red only for an error.
  const kinds = await openBoard([{ ...stop('D-1', 'gate_rounds'), stop_kind: 'error' } as ReturnType<typeof job>, stop('D-2', 'gate_rounds'), stop('D-3', 'mr_failed')], []);
  assert.deepEqual(['app/D-1', 'app/D-2', 'app/D-3'].map((key) => part(card(kinds, key), 'reason')!.className), ['reason err', 'reason', 'reason err']);
});

// SF-119: a localStorage over a map, and a matchMedia whose matches the test sets (narrow: below
// 768 px or no hover, the same answer for both queries).
const storageOf = (map: Map<string, string>) => ({ getItem: (name: string) => map.get(name) ?? null, setItem: (name: string, value: string) => void map.set(name, value) });
const mediaOf = (screen: { narrow: boolean }) => (query: string) => ({ get matches() { return screen.narrow; }, media: query, addEventListener: () => undefined });
const folded = (page: Page): string[] => COLUMNS.filter((column) => page.$(LISTS[column]).parentNode!.classList.contains('folded'));
const foldOf = (page: Page, column: string): FakeElement => page.document.querySelector(`[data-colfold="${column}"]`)!;

test('board client (SF-119): a column heading folds its column, kept in localStorage; a stored list keeps its column names only; the headings read as before', async () => {
  const stored = new Map<string, string>();
  const page = await openBoard([job('J-1', 'working'), job('D-1', 'pushed')], [ticket('app/T-1')], [workspace('app')], '', { jobs: true }, { localStorage: storageOf(stored) });
  assert.deepEqual([folded(page), foldOf(page, 'done').getAttribute('aria-expanded'), foldOf(page, 'done').getAttribute('aria-controls')], [[], 'true', 'list-done']);
  assert.deepEqual(COLUMNS.map((column) => page.$(`col-${column}-title`).textContent), ['Queue 1', 'Implementing 1', 'Reviewing 0', 'Your turn 0', 'Done 1']);
  foldOf(page, 'done').click();
  assert.deepEqual([folded(page), foldOf(page, 'done').getAttribute('aria-expanded'), stored.get('sf-board-folded')], [['done'], 'false', '["done"]']);
  foldOf(page, 'queue').click();
  assert.equal(stored.get('sf-board-folded'), '["queue","done"]');
  // Kept across a new rendering of the board.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('J-1', 'working'), job('D-1', 'pushed')] });
  assert.deepEqual(folded(page), ['queue', 'done']);
  foldOf(page, 'queue').click();
  foldOf(page, 'done').click();
  assert.deepEqual([folded(page), stored.get('sf-board-folded'), foldOf(page, 'done').getAttribute('aria-expanded')], [[], '[]', 'true']);
  // A stored list: its column names only; anything else folds nothing.
  const again = await openBoard([], [], [workspace('app')], '', { jobs: true }, { localStorage: storageOf(new Map([['sf-board-folded', '["done","nope"]']])) });
  assert.deepEqual(folded(again), ['done']);
  const bad = await openBoard([], [], [workspace('app')], '', { jobs: true }, { localStorage: storageOf(new Map([['sf-board-folded', '{bad']])) });
  assert.deepEqual(folded(bad), []);
  const object = await openBoard([], [], [workspace('app')], '', { jobs: true }, { localStorage: storageOf(new Map([['sf-board-folded', '{"done":true}']])) });
  assert.deepEqual(folded(object), []);
});

test('board client (SF-119): a queued card\'s menu has Move up and Move down, off at the queue\'s ends, posting api/queue/move one place; none on a card out of the queue', async () => {
  const page = await openQueue(queuedTickets());
  const item = (key: string, label: string) => button(card(page, key), label);
  assert.deepEqual([item('app/T-3', 'Move up')!.disabled, item('app/T-3', 'Move down')!.disabled], [true, false]);
  assert.deepEqual([item('app/T-2', 'Move up')!.disabled, item('app/T-2', 'Move down')!.disabled], [false, false]);
  assert.deepEqual([item('app/T-6', 'Move up')!.disabled, item('app/T-6', 'Move down')!.disabled], [false, true]);
  assert.deepEqual([item('app/T-4', 'Move up'), item('app/T-4', 'Move down')], [undefined, undefined]);
  // The first items of the menu, before Archive (and Check).
  const menu = part(card(page, 'app/T-3'), 'cmenu')!;
  assert.deepEqual(labels(menu).slice(0, 2), ['Move up', 'Move down']);
  assert.equal(item('app/T-3', 'Move down')!.getAttribute('role'), 'menuitem');
  item('app/T-3', 'Move down')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => [request.path, request.body]), [['api/queue/move', '{"workspace":"app","ticket":"T-3","to":2}']]);
  // Pending: both off.
  assert.deepEqual([item('app/T-3', 'Move up')!.disabled, item('app/T-3', 'Move down')!.disabled], [true, true]);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 2 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-3 moved to position 2.');
  item('app/T-6', 'Move up')!.click();
  await page.flush();
  assert.deepEqual([posts(page)[1]!.path, posts(page)[1]!.body], ['api/queue/move', '{"workspace":"app","ticket":"T-6","to":2}']);
});

test('board client (SF-119): on a phone or without hover a dependency chip\'s tap shows its state in the toast and still focuses its card; with a mouse no toast', async () => {
  const setup = async (narrow: boolean) => openBoard([{ ...job('W-1', 'working'), workspace: 'web' }], [
    ticket('app/Q-1', { lands_after: [dep('web/W-1', 'running')] }),
  ], [workspace('app'), workspace('web')], '', { jobs: true }, { matchMedia: mediaOf({ narrow }) });
  const chipOf = (page: Page) => lineOf(card(page, 'app/Q-1'), 'waits')!.all().find((element) => element.classList.contains('dchip'))!;
  const phone = await setup(true);
  chipOf(phone).click();
  await phone.flush();
  assert.deepEqual([phone.$('toast').hidden, phone.$('toast-text').textContent, phone.document.activeElement], [false, 'web/W-1: running', card(phone, 'web/W-1')]);
  // A tap on a card's own text opens the card (its page shows the detail): no toast.
  phone.$('toast-close').click();
  part(card(phone, 'app/Q-1'), 'wschip')!.click();
  assert.equal(phone.$('toast').hidden, true);
  const mouse = await setup(false);
  chipOf(mouse).click();
  await mouse.flush();
  assert.deepEqual([mouse.$('toast').hidden, mouse.document.activeElement], [true, card(mouse, 'web/W-1')]);
});

test('board client (SF-119): a chip pointing into a folded column unfolds it (stored) and focuses its card; j and k pass over a folded column\'s cards', async () => {
  const stored = new Map<string, string>([['sf-board-folded', '["implementing"]']]);
  const page = await openBoard([{ ...job('W-1', 'working'), workspace: 'web' }, job('D-1', 'pushed')], [
    ticket('app/Q-1', { lands_after: [dep('web/W-1', 'running')] }),
  ], [workspace('app'), workspace('web')], '', { jobs: true }, { localStorage: storageOf(stored) });
  assert.deepEqual(folded(page), ['implementing']);
  // j and k: Q-1 (Queue), then D-1 (Done); Implementing's W-1 is passed over.
  page.key('j');
  assert.equal(page.document.activeElement, card(page, 'app/Q-1'));
  page.key('j');
  assert.equal(page.document.activeElement, card(page, 'app/D-1'));
  page.key('k');
  assert.equal(page.document.activeElement, card(page, 'app/Q-1'));
  lineOf(card(page, 'app/Q-1'), 'waits')!.all().find((element) => element.classList.contains('dchip'))!.click();
  await page.flush();
  assert.deepEqual([folded(page), stored.get('sf-board-folded'), foldOf(page, 'implementing').getAttribute('aria-expanded'), page.document.activeElement],
    [[], '[]', 'true', card(page, 'web/W-1')]);
});

// The Coordinator card (coordinator.js): the board with api/coordinator answered by the test's
// current state, and the stream's opening events; hash: the page's address at load; globals: names
// added to the page's context (a matchMedia).
async function openCoordinator(answer: () => unknown, hash = '', globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : path === 'api/coordinator' ? answer() : undefined), undefined, globals);
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [] });
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  stream.emit('tickets', { tickets: [], archived: [] });
  await page.flush();
  return page;
}

test('board client: the Coordinator card reads api/coordinator on each coordinator event (no timer); empty, status only, questions and the link; muted after two hours; every text as text', async () => {
  const EMPTY = { version: 1, status: null, questions: [], link: null, next_question: 1 };
  let shown: unknown = EMPTY;
  const page = await openCoordinator(() => shown);
  const coord = page.$('coord');
  const reads = (): number => page.requests.filter((request) => request.path === 'api/coordinator').length;
  const changed = async (state: unknown): Promise<void> => {
    shown = state;
    page.streams.at(-1)!.emit('coordinator', {});
    await page.flush();
  };
  const timers = page.timers.length;
  // Hidden until the stream's first coordinator event (sent on connect) and its read.
  assert.deepEqual([coord.hidden, reads()], [true, 0]);
  await changed(EMPTY);
  assert.deepEqual([coord.hidden, reads(), coord.textContent, coord.classList.contains('asks')], [false, 1, 'The coordinator has not reported (sf coordinator)', false]);
  assert.ok(part(coord, 'coord-none')!.classList.contains('muted'));

  // The status only: its text and its age; no question, no link.
  await changed({ ...EMPTY, status: { text: 'Planning SF-210', at: minutesAgo(3) } });
  assert.equal(reads(), 2);
  assert.equal(part(coord, 'coord-status')!.textContent, 'Planning SF-210');
  assert.equal(part(coord, 'coord-status')!.classList.contains('muted'), false);
  assert.equal(part(coord, 'coord-age')!.textContent, '3 min ago');
  assert.deepEqual([part(coord, 'coord-qs'), coord.all().filter((element) => element.tagName === 'A').length, coord.classList.contains('asks')], [undefined, 0, false]);

  // Questions and the link: the accent border, the questions in the order asked with their ages,
  // a question's markup shown as text, Open the chat in a new tab without the opener.
  await changed({
    ...EMPTY, status: { text: 'Waiting for you', at: minutesAgo(1) }, link: 'https://claude.ai/chat/abc-123',
    questions: [{ id: 'q1', text: 'Merge SF-204 first?', at: minutesAgo(90) }, { id: 'q3', text: '<script>alert(1)</script><b>x</b>', at: minutesAgo(2) }],
  });
  assert.equal(coord.classList.contains('asks'), true);
  const rows = coord.all().filter((element) => element.classList.contains('coord-q'));
  assert.deepEqual(rows.map((row) => [part(row, 'coord-qtext')!.textContent, part(row, 'coord-age')!.textContent]), [['Merge SF-204 first?', '1 h ago'], ['<script>alert(1)</script><b>x</b>', '2 min ago']]);
  assert.ok(coord.all().every((element) => element.tagName !== 'SCRIPT' && element.tagName !== 'B'));
  const chat = coord.all().find((element) => element.tagName === 'A')!;
  assert.deepEqual([chat.textContent, chat.href, chat.target, chat.rel], ['Open the chat', 'https://claude.ai/chat/abc-123', '_blank', 'noopener noreferrer']);

  // Older than two hours: muted, "quiet since <time>" (the local time, as the health panel's since).
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  await changed({ ...EMPTY, status: { text: 'Idle', at: old } });
  assert.equal(part(coord, 'coord-status')!.classList.contains('muted'), true);
  const age = part(coord, 'coord-age')!;
  assert.match(age.textContent, /^quiet since (\d\d:\d\d|\d{4}-\d\d-\d\d \d\d:\d\d)$/);
  assert.equal(age.all().find((element) => element.tagName === 'TIME')?.getAttribute('datetime'), old);
  assert.equal(coord.classList.contains('asks'), false);

  // A link that is not claude.ai's is never a link, whatever the server sends.
  for (const link of ['https://claude.ai.evil.com/x', 'javascript:alert(1)', 'http://claude.ai/x', 'https://user@claude.ai/x', 'https://evil.com/']) {
    await changed({ ...EMPTY, status: { text: 'x', at: minutesAgo(1) }, link });
    assert.equal(coord.all().filter((element) => element.tagName === 'A').length, 0, link);
  }
  // A board render renders the card again (its ages follow the board's refresh); no timer of its own.
  await changed({ ...EMPTY, status: { text: 'Planning', at: minutesAgo(5) } });
  const before = part(coord, 'coord-status');
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  await page.flush();
  assert.notEqual(part(coord, 'coord-status'), before);
  assert.equal(part(coord, 'coord-status')!.textContent, 'Planning');
  assert.equal(page.timers.length, timers);
});

// How long the Zen lights stay lit: their timer's ms.
const ZEN_MS = 3000;
// The Zen screen's tooltip.
const ZEN_TITLE = 'Zen: lights up when a job changes state; click to ask the coordinator for a status';
// The Zen lights in the Coordinator card's title; undefined when the card draws none.
const coordZen = (page: Page): FakeElement | undefined => part(page.$('coord'), 'coord-zen');
const coordLit = (page: Page): boolean | undefined => coordZen(page)?.classList.contains('lit');

test('board client: the Coordinator card\'s Zen lights flash for a job\'s state change, not for the first list; a render keeps them; the timer dims them', async () => {
  const EMPTY = { version: 1, status: null, questions: [], link: null, next_question: 1 };
  let shown: unknown = EMPTY;
  // Its stream already sent the first jobs event, an empty list.
  const page = await openCoordinator(() => shown);
  const coord = page.$('coord');
  const jobs = async (list: Job[]): Promise<void> => {
    page.streams.at(-1)!.emit('jobs', { jobs: list });
    await page.flush();
  };
  const start = page.timers.length;
  const zenTimers = () => page.timers.slice(start).filter((timer) => timer.ms === ZEN_MS);

  // ZL-7: the card that shows only "has not reported" has no title and no lights; a job added
  // (ZL-3) while it shows that sets the timer, and the status read before it fires draws them lit.
  await coordChanged(page);
  assert.deepEqual([coord.textContent, coordZen(page)], ['The coordinator has not reported (sf coordinator)', undefined]);
  await jobs([job('A-1', 'working')]);
  assert.deepEqual([coordZen(page), zenTimers().length], [undefined, 1]);
  shown = coordStatus('Planning');
  await coordChanged(page);
  assert.equal(coordLit(page), true);

  // ZL-6, SR-9: ten empty lights, the first alone the bar, hidden from a screen reader, inside the
  // title; no text added. SR-10: thinking, the screen is lit, not speaking, the bar without on.
  const zen = coordZen(page)!;
  assert.deepEqual([zen.tagName, zen.getAttribute('aria-hidden'), zen.getAttribute('title'), zen.parentNode, zen.textContent],
    ['SPAN', 'true', ZEN_TITLE, part(coord, 'coord-title'), '']);
  assert.deepEqual((zen.children as FakeElement[]).map((light) => [light.tagName, light.className, light.children.length, light.textContent]),
    [['I', 'bar', 0, ''], ...Array.from({ length: 9 }, () => ['I', '', 0, ''])]);
  assert.deepEqual([zen.classList.contains('lit'), zen.classList.contains('speaking'), (zen.children[0] as FakeElement).classList.contains('on')], [true, false, false]);
  assert.deepEqual((coord.children as FakeElement[]).map((child) => [child.tagName, child.className]), [['H2', 'coord-title'], ['DIV', 'coord-box']]);
  assert.equal(part(coord, 'coord-title')!.textContent, 'Coordinator');
  assert.equal(coord.textContent, `Coordinator${part(coord, 'coord-box')!.textContent}`);

  // ZL-4: the timer dims them, the lights still drawn; SR-9: at rest no light is on.
  zenTimers()[0]!.fire();
  assert.equal(coordLit(page), false);
  assert.ok((coordZen(page)!.children as FakeElement[]).every((light) => !light.classList.contains('on')));

  // ZL-2: the same list again lights nothing and sets no timer; a state changed lights them.
  await jobs([job('A-1', 'working')]);
  assert.deepEqual([coordLit(page), zenTimers().length], [false, 1]);
  await jobs([job('A-1', 'awaiting_review')]);
  assert.deepEqual([coordLit(page), zenTimers().length], [true, 2]);

  // ZL-4: a second change while lit (ZL-3: a job gone) clears the first timer and sets a new one.
  await jobs([]);
  assert.deepEqual(zenTimers().map((timer) => [timer.cleared, timer.fired]), [[false, true], [true, false], [false, false]]);
  assert.equal(coordLit(page), true);

  // ZL-5: a fresh read and render while lit draws them lit; the last timer dims them.
  const before = coordZen(page);
  await coordChanged(page);
  assert.deepEqual([coordZen(page) !== before, coordLit(page)], [true, true]);
  zenTimers()[2]!.fire();
  assert.equal(coordLit(page), false);
  // A board render while dim keeps them dim.
  await jobs([]);
  assert.deepEqual([coordLit(page), zenTimers().length], [false, 3]);

  // ZL-1: a page whose first jobs event has jobs: nothing lit, no timer.
  const fresh = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : path === 'api/coordinator' ? coordStatus('Planning') : undefined));
  fresh.document.dispatch('DOMContentLoaded');
  await fresh.flush();
  const stream = fresh.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [job('A-1', 'working'), job('A-2', 'paused')] });
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  stream.emit('tickets', { tickets: [], archived: [] });
  stream.emit('coordinator', {});
  await fresh.flush();
  assert.deepEqual([coordLit(fresh), fresh.timers.filter((timer) => timer.ms === ZEN_MS).length], [false, 0]);
});

test('board client: a click on Zen\'s screen lights it for 3 s; another click restarts the 3 s', async () => {
  const page = await openCoordinator(() => coordStatus('Planning'));
  await coordChanged(page);
  const start = page.timers.length;
  const zenTimers = () => page.timers.slice(start).filter((timer) => timer.ms === ZEN_MS);
  // A click on the screen: the requests it sends.
  const click = async (sent: number): Promise<void> => {
    const requests = page.requests.length;
    coordZen(page)!.dispatch('click');
    await page.flush();
    assert.equal(page.requests.length, requests + sent);
  };
  assert.deepEqual([coordLit(page), zenTimers().length], [false, 0]);

  // ZS-4: a click lights them and sets one 3 s timer; it asks for a status (SR-5), the POST left
  // unanswered.
  await click(1);
  assert.deepEqual([coordLit(page), zenTimers().length], [true, 1]);

  // A second click (on the screen a render drew again) clears it and sets a new one; the first
  // POST still waits, so it sends none.
  await coordChanged(page);
  await click(0);
  assert.deepEqual(zenTimers().map((timer) => [timer.cleared, timer.fired]), [[true, false], [false, false]]);
  assert.equal(coordLit(page), true);

  // The last timer dims them.
  zenTimers()[1]!.fire();
  assert.equal(coordLit(page), false);
});

// The card's line when a request for a status went unanswered.
const COORD_LATE = 'The coordinator is not answering (no status in 2 minutes)';
// A time this many seconds ago, as the server writes it.
const secondsAgo = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();
// The page's POSTs of a request for a status.
const coordPosts = (page: Page) => page.requests.filter((request) => request.path === 'api/coordinator/request');
// The timers the page set from index start on that are longer than a minute: the open request's.
const askTimers = (page: Page, start: number) => page.timers.slice(start).filter((timer) => timer.ms > 60_000);
// Zen's screen's state: its classes, the bar's on, the small lights with on (by index).
const zenShown = (page: Page) => {
  const zen = coordZen(page)!;
  const [bar, ...small] = zen.children as FakeElement[];
  return {
    lit: zen.classList.contains('lit'), speaking: zen.classList.contains('speaking'), bar: bar!.classList.contains('on'),
    on: small.flatMap((light, index) => (light.classList.contains('on') ? [index] : [])),
  };
};
const clickZen = async (page: Page): Promise<void> => {
  coordZen(page)!.dispatch('click');
  await page.flush();
};

test('board client: a click on Zen\'s screen asks for a status once; an open request lights every page until the status comes or 2 minutes end', async () => {
  const planning = coordStatus('Planning');
  let shown: unknown = planning;
  const page = await openCoordinator(() => shown);
  await coordChanged(page);
  const coord = page.$('coord');
  const changed = async (state: unknown): Promise<void> => {
    shown = state;
    await coordChanged(page);
  };
  const start = page.timers.length;
  const zenTimers = () => page.timers.slice(start).filter((timer) => timer.ms === ZEN_MS);
  const late = () => part(coord, 'coord-late');

  // SR-5: a click with no request open sends one POST with {}; a second while it is unanswered none.
  await clickZen(page);
  assert.deepEqual(coordPosts(page).map((request) => [request.method, request.body]), [['POST', '{}']]);
  await clickZen(page);
  assert.equal(coordPosts(page).length, 1);
  coordPosts(page)[0]!.respond(200, { ok: true, result: { requested_at: secondsAgo(0), opened: true } });
  await page.flush();
  zenTimers().at(-1)!.fire();
  assert.equal(coordLit(page), false);

  // SR-6 (a): a read with a request 10 s ago lights the screen without a click, no line, one timer.
  await changed({ ...planning, status_requested_at: secondsAgo(10) });
  assert.deepEqual([coordLit(page), late()], [true, undefined]);
  assert.equal(askTimers(page, start).length, 1);
  const ask = askTimers(page, start)[0]!;
  assert.ok(ask.ms >= 100_000 && ask.ms <= 110_000, String(ask.ms));
  // (b) a click sends nothing and starts the 3 s; (c) when they end, still lit.
  const posted = coordPosts(page).length;
  const zens = zenTimers().length;
  await clickZen(page);
  assert.deepEqual([coordPosts(page).length, zenTimers().length], [posted, zens + 1]);
  zenTimers().at(-1)!.fire();
  assert.equal(coordLit(page), true);
  // (d) a board render keeps it lit and sets no second timer.
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  await page.flush();
  assert.deepEqual([coordLit(page), askTimers(page, start).length], [true, 1]);

  // SR-7: the status comes: the timer cleared, the new text whole, and this page speaks.
  const speechStart = page.timers.length;
  await changed({ ...planning, status: { text: 'Landed SF-301.', at: secondsAgo(1) }, status_requested_at: null });
  assert.equal(ask.cleared, true);
  assert.equal(part(coord, 'coord-status')!.textContent, 'Landed SF-301.');
  assert.deepEqual([zenShown(page).speaking, zenShown(page).lit], [true, false]);
  for (let fired = 0; fired < 500 && zenShown(page).speaking; fired += 1) {
    page.timers.slice(speechStart).find((timer) => !timer.fired && !timer.cleared)!.fire();
  }
  assert.deepEqual(zenShown(page), { lit: false, speaking: false, bar: false, on: [] });

  // SR-8: a request 10 s ago, then its timer ends it: unlit, the muted line; a status after it
  // starts no speech and removes the line.
  const answered = { ...planning, status: { text: 'Landed SF-301.', at: secondsAgo(1) } };
  await changed({ ...answered, status_requested_at: secondsAgo(10) });
  assert.equal(coordLit(page), true);
  askTimers(page, start).at(-1)!.fire();
  assert.equal(coordLit(page), false);
  assert.deepEqual([late()?.tagName, late()?.textContent, late()?.classList.contains('muted')], ['DIV', COORD_LATE, true]);
  await changed({ ...answered, status: { text: 'Idle.', at: secondsAgo(0) }, status_requested_at: null });
  assert.deepEqual([zenShown(page).speaking, late()], [false, undefined]);

  // A page whose first read has a request 3 minutes old: the line, unlit, no timer; a click posts,
  // and a refusal shows the error toast.
  const other = await openCoordinator(() => ({ ...planning, status_requested_at: secondsAgo(180) }));
  const otherStart = other.timers.length;
  await coordChanged(other);
  assert.deepEqual([part(other.$('coord'), 'coord-late')?.textContent, coordLit(other), askTimers(other, otherStart).length], [COORD_LATE, false, 0]);
  await clickZen(other);
  assert.equal(coordPosts(other).length, 1);
  coordPosts(other)[0]!.respond(409, { ok: false, error: { code: 'update_in_progress', message: 'x' } });
  await other.flush();
  assert.deepEqual([other.$('toast').hidden, other.$('toast-text').textContent], [false, 'update_in_progress: x']);
});

test('board client: Zen thinks with its small lights and speaks the requested status with its bar; reduced motion shows it steady', async () => {
  // The small lights a number spells: reading position k is small light READING[k] and holds bit 8 - k.
  const READING = [4, 5, 0, 1, 2, 3, 6, 8, 7];
  const numberOf = (on: number[]): number => READING.reduce((sum, light, position) => sum + (on.includes(light) ? 2 ** (8 - position) : 0), 0);
  const TEXT = 'Landed SF-301 and 02';
  assert.equal([...TEXT].length, 20);
  // A page that had a request open (SR-6 a) and then gets its status (SR-7), the answer with landed
  // (its landed_today, if any).
  const speaking = async (globals: Record<string, unknown> = {}, landed: Record<string, unknown> = {}) => {
    let shown: unknown = { ...coordStatus('Planning'), status_requested_at: secondsAgo(10) };
    const page = await openCoordinator(() => shown, '', globals);
    await coordChanged(page);
    assert.equal(zenShown(page).lit, true);
    const start = page.timers.length;
    shown = { ...coordStatus(TEXT), status: { text: TEXT, at: secondsAgo(1) }, status_requested_at: null, ...landed };
    await coordChanged(page);
    return { page, start, change: async (state: unknown) => {
      shown = state;
      await coordChanged(page);
    } };
  };

  // SR-11: the text whole at once; the small lights a number from 1 to 511 but for at most two
  // switched; the bar's on alternating step by step; the steps sum to at least 2,200 ms (1.5 s +
  // 35 ms x 20) before the 300 ms step, and the speech ends.
  const { page, start } = await speaking();
  assert.equal(part(page.$('coord'), 'coord-status')!.textContent, TEXT);
  const first = zenShown(page);
  assert.deepEqual([first.speaking, first.lit, first.bar], [true, false, true]);
  const spelled = numberOf(first.on);
  assert.ok(spelled >= 1 && spelled <= 511, String(spelled));
  let spent = 0;
  let last: number | undefined;
  const bars: boolean[] = [];
  for (let fired = 0; fired < 500 && zenShown(page).speaking; fired += 1) {
    const timer = page.timers.slice(start).find((each) => !each.fired && !each.cleared)!;
    if (timer.ms <= 260) {
      bars.push(zenShown(page).bar);
      spent += timer.ms;
    } else if (timer.ms === 300) {
      last = spent;
      assert.equal(zenShown(page).bar, false);
    } else {
      assert.ok(timer.ms >= 500 && timer.ms <= 900, String(timer.ms));
    }
    timer.fire();
    const shown = zenShown(page);
    const switched = [...new Set([...shown.on, ...first.on])].filter((light) => shown.on.includes(light) !== first.on.includes(light));
    assert.ok(!shown.speaking || switched.length <= 2, `switched ${switched.join(',')}`);
  }
  assert.ok(bars.every((bar, index) => bar === (index % 2 === 0)), bars.join(','));
  assert.ok(last !== undefined && last >= 2200 && last < 2200 + 260, String(last));
  assert.deepEqual(zenShown(page), { lit: false, speaking: false, bar: false, on: [] });

  // The small lights spell landed_today, read at the speech's start (no switch yet): 6 is lights 6
  // and 8; above 511 all nine; 0 none.
  for (const [landed, on] of [[6, [6, 8]], [511, [0, 1, 2, 3, 4, 5, 6, 7, 8]], [600, [0, 1, 2, 3, 4, 5, 6, 7, 8]], [0, []]] as const) {
    const spoken = zenShown((await speaking({}, { landed_today: landed })).page);
    assert.deepEqual([spoken.speaking, spoken.on], [true, on], String(landed));
  }
  // No landed_today, or one that is not a whole number from 0: the random number (Math.random 0.5
  // draws 256, small light 4 alone).
  const half = Object.assign(Object.create(Math) as Math, { random: () => 0.5 });
  for (const landed of [{}, { landed_today: -1 }, { landed_today: 1.5 }, { landed_today: '6' }, { landed_today: null }]) {
    const spoken = zenShown((await speaking({ Math: half }, landed)).page);
    assert.deepEqual([spoken.speaking, spoken.on], [true, [4]], JSON.stringify(landed));
  }

  // SR-12: a page whose first read has a status speaks nothing.
  const loaded = await openCoordinator(() => coordStatus(TEXT));
  await coordChanged(loaded);
  assert.deepEqual(zenShown(loaded), { lit: false, speaking: false, bar: false, on: [] });

  // SR-14: a read with another status time ends a speech (its timers cleared); a click ends one and
  // sends one POST.
  const ended = await speaking();
  const speechTimers = () => ended.page.timers.slice(ended.start).filter((timer) => timer.ms <= 300);
  assert.equal(zenShown(ended.page).speaking, true);
  await ended.change(coordStatus('Another'));
  assert.deepEqual([zenShown(ended.page).speaking, speechTimers().every((timer) => timer.cleared || timer.fired)], [false, true]);
  const clicked = await speaking();
  assert.equal(zenShown(clicked.page).speaking, true);
  await clickZen(clicked.page);
  assert.deepEqual([zenShown(clicked.page).speaking, coordPosts(clicked.page).length], [false, 1]);

  // SR-13: reduced motion: speaking, the pattern and the bar on, one 1 s timer and no step; when it
  // fires, at rest.
  const reduced = await speaking({ matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query, addEventListener: () => undefined }) });
  const steady = zenShown(reduced.page);
  assert.deepEqual([steady.speaking, steady.bar, numberOf(steady.on) >= 1], [true, true, true]);
  const timers = reduced.page.timers.slice(reduced.start).filter((timer) => timer.ms <= 1000);
  assert.deepEqual(timers.map((timer) => timer.ms), [1000]);
  timers[0]!.fire();
  assert.deepEqual(zenShown(reduced.page), { lit: false, speaking: false, bar: false, on: [] });
});

test('docs: Zen\'s pictures show the lights their captions name', async () => {
  const IMG = new URL('../../../docs/guide/img/', import.meta.url);
  const READING = [4, 5, 0, 1, 2, 3, 6, 8, 7];
  // A-14's x/y/width/height: the bar, then the nine small lights.
  const PLACES = [[13, 40, 54, 13], [73, 21, 11, 10], [74, 34, 9, 11], [72, 49, 13, 10], [73, 63, 10, 12], [23, 22, 13, 11], [48, 23, 10, 10], [19, 61, 11, 12], [35, 73, 14, 10], [53, 60, 10, 11]];
  // The lights a number spells while Zen speaks: the bar (0) and the small lights (1 + index).
  const spelled = (count: number): number[] => [0, ...READING.flatMap((light, position) => (((count >> (8 - position)) & 1) === 1 ? [1 + light] : [])).sort((a, b) => a - b)];
  const files: Array<[string, number[]]> = [['zen-rest.svg', []], ['zen-thinking.svg', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]], ['zen-speaking-6.svg', spelled(6)], ['zen-speaking-9.svg', spelled(9)]];
  assert.deepEqual(spelled(6), [0, 7, 9]);
  assert.deepEqual(spelled(9), [0, 4, 8]);
  for (const [name, lit] of files) {
    const svg = await readFile(new URL(name, IMG), 'utf8');
    assert.equal(svg.match(/<polygon\b/g)?.length, 1, name);
    assert.doesNotMatch(svg, /<script|href=|<image|@import|url\(/i, name);
    const rects = [...svg.matchAll(/<rect\b([^>]*)>/g)].map(([, attributes]) => Object.fromEntries([...attributes!.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value])));
    assert.equal(rects.length, 10, name);
    assert.deepEqual(rects.map((rect) => [rect.x, rect.y, rect.width, rect.height].map(Number)), PLACES, name);
    assert.deepEqual(rects.map((rect) => (rect.class ?? '').split(' ').includes('bar')), [true, ...Array.from({ length: 9 }, () => false)], name);
    assert.deepEqual(rects.flatMap((rect, index) => ((rect.class ?? '').split(' ').includes('on') ? [index] : [])), lit, name);
  }
  // Both documents show the four pictures, each path resolving, and the caption's worked numbers.
  const docs: Array<[URL, string]> = [[new URL('../../README.md', import.meta.url), '../docs/guide/img/'], [new URL('../../../docs/guide/ways-of-working.md', import.meta.url), 'img/']];
  for (const [doc, prefix] of docs) {
    const text = await readFile(doc, 'utf8');
    for (const [name] of files) {
      assert.ok(text.includes(`src="${prefix}${name}"`), `${doc.pathname}: ${name}`);
      await readFile(new URL(`${prefix}${name}`, doc));
    }
    const words = text.replace(/\s+/g, ' ');
    assert.ok(words.includes('000000110 = 4 + 2 = 6;') && words.includes('000001001 = 8 + 1 = 9.'), doc.pathname);
  }
});

// The coordinator's state with this status, written a minute ago.
const coordStatus = (text: string) => ({ version: 1, status: { text, at: minutesAgo(1) }, questions: [], link: null, next_question: 1 });
// The status's blocks as shown: a paragraph's tag and text, a list's tag and its items' texts.
const coordBlocksShown = (page: Page): Array<[string, ...string[]]> => (page.$('coord-text').children as FakeElement[])
  .map((block) => [block.tagName, ...(block.tagName === 'UL' ? (block.children as FakeElement[]).map((item) => item.textContent) : [block.textContent])]);
const coordMore = (page: Page): FakeElement | null => page.$('coord').querySelector('[data-coord-focus="more"]');
// Tells the page the coordinator's state changed, and lets it read the state again.
async function coordChanged(page: Page): Promise<void> {
  page.streams.at(-1)!.emit('coordinator', {});
  await page.flush();
}

test('board client: the Coordinator card shows the status as paragraphs and lists under its title, every text as text; a long one folds behind Show all, kept across a redraw and a switch between the Home and the board; a short one has no toggle', async () => {
  let shown: unknown = coordStatus('Waiting.\nTwo run.\n\n- SF-1 queued\n- SF-2 runs\n  on iteration 2\n\nThen <b>x</b>.');
  const page = await openCoordinator(() => shown);
  await coordChanged(page);
  const coord = page.$('coord');
  // The title, then the box: the status, the toggle, the footer with the age.
  assert.deepEqual((coord.children as FakeElement[]).map((child) => [child.tagName, child.className]), [['H2', 'coord-title'], ['DIV', 'coord-box']]);
  assert.deepEqual((part(coord, 'coord-box')!.children as FakeElement[]).map((child) => child.className), ['coord-status', 'linkish coord-more', 'coord-foot']);
  assert.equal(part(coord, 'coord-title')!.textContent, 'Coordinator');
  // Collapsed: the first block only.
  assert.deepEqual(coordBlocksShown(page), [['P', 'Waiting.\nTwo run.']]);
  assert.deepEqual([coordMore(page)!.textContent, coordMore(page)!.getAttribute('aria-expanded'), coordMore(page)!.getAttribute('aria-controls')], ['Show all', 'false', 'coord-text']);
  coordMore(page)!.click();
  await page.flush();
  const whole: Array<[string, ...string[]]> = [['P', 'Waiting.\nTwo run.'], ['UL', 'SF-1 queued', 'SF-2 runs on iteration 2'], ['P', 'Then <b>x</b>.']];
  assert.deepEqual(coordBlocksShown(page), whole);
  assert.deepEqual(page.$('coord-text').all().map((element) => element.tagName).filter((tag) => !['P', 'UL', 'LI'].includes(tag)), []);
  assert.deepEqual([coordMore(page)!.textContent, coordMore(page)!.getAttribute('aria-expanded'), page.document.activeElement], ['Show less', 'true', coordMore(page)]);
  // A board render and a switch to the Home and back keep the choice.
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  await page.flush();
  page.$('open-home').click();
  await page.flush();
  assert.deepEqual([coord.parentNode!.id, coordBlocksShown(page), coordMore(page)!.getAttribute('aria-expanded')], ['home', whole, 'true']);
  page.$('open-board').click();
  await page.flush();
  assert.deepEqual([coord.parentNode!.id, coordBlocksShown(page), coordMore(page)!.textContent], ['board', whole, 'Show less']);
  coordMore(page)!.click();
  await page.flush();
  assert.deepEqual([coordBlocksShown(page), coordMore(page)!.getAttribute('aria-expanded'), page.document.activeElement], [[['P', 'Waiting.\nTwo run.']], 'false', coordMore(page)]);
  // A one-line status: one paragraph, no toggle.
  shown = coordStatus('Planning the next slice.');
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)], [[['P', 'Planning the next slice.']], null]);
});

test('board client: a long Coordinator status previews at most 3 lines of its first block and at most 200 characters, cut at a space and ended with "…"', async () => {
  let shown: unknown = coordStatus('- one\n- two\n- three\n- four\n- five');
  const page = await openCoordinator(() => shown);
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)?.textContent], [[['UL', 'one', 'two', 'three']], 'Show all']);
  // Three items: the whole block, no toggle.
  shown = coordStatus('- one\n- two\n- three');
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)], [[['UL', 'one', 'two', 'three']], null]);
  // 300 characters in one paragraph: cut before the last space of the first 200.
  const paragraph = `${'abcdefgh '.repeat(33)}abc`;
  assert.equal(paragraph.length, 300);
  shown = coordStatus(paragraph);
  await coordChanged(page);
  const [tag, preview = ''] = coordBlocksShown(page)[0] ?? [''];
  assert.deepEqual([tag, preview.length <= 201, preview.endsWith('…'), paragraph.startsWith(preview.slice(0, -1)), paragraph[preview.length - 1], coordMore(page)?.textContent], ['P', true, true, true, ' ', 'Show all']);
  // Without a space: the first 200 kept whole.
  shown = coordStatus('x'.repeat(300));
  await coordChanged(page);
  assert.deepEqual(coordBlocksShown(page), [['P', `${'x'.repeat(200)}…`]]);
  // The only space the first character: cut before it, the preview "…" alone, Show all.
  shown = coordStatus(` ${'x'.repeat(300)}`);
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)?.textContent], [[['P', '…']], 'Show all']);
  // The lines of a cut paragraph stay lines.
  shown = coordStatus(`${'a '.repeat(60)}\n${'b '.repeat(60)}`);
  await coordChanged(page);
  const [, lines = ''] = coordBlocksShown(page)[0] ?? [''];
  assert.deepEqual([lines.split('\n').length, lines.endsWith('b…'), [...lines].length <= 201], [2, true, true]);
});

test('board client: a ticket key in the Coordinator status links to its ticket page (the Queue) or its job page, its title beside its first mention and as the tooltip; an ambiguous or unknown key stays text', async () => {
  const page = await openCoordinator(() => coordStatus('Next SF-211. SF-208 runs; SF-211 again, web/SF-300 and SF-300 and SF-999.'));
  const stream = page.streams.at(-1)!;
  stream.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
  stream.emit('jobs', { jobs: [job('SF-208', 'working')] });
  stream.emit('tickets', { tickets: [ticket('app/SF-211'), ticket('app/SF-300'), ticket('web/SF-300')], archived: [] });
  await coordChanged(page);
  const text = page.$('coord-text');
  assert.deepEqual(coordBlocksShown(page), [['P', 'Next SF-211 (Ticket SF-211). SF-208 (Title of SF-208) runs; SF-211 again, web/SF-300 (Ticket SF-300) and SF-300 and SF-999.']]);
  assert.deepEqual(text.all().filter((element) => element.tagName === 'A').map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('title'), link.getAttribute('data-coord-focus'), link.getAttribute('target')]), [
    ['SF-211', '#app/SF-211/ticket', 'Ticket SF-211', 't0', null], ['SF-208', '#app/SF-208', 'Title of SF-208', 't1', null],
    ['SF-211', '#app/SF-211/ticket', 'Ticket SF-211', 't2', null], ['web/SF-300', '#web/SF-300/ticket', 'Ticket SF-300', 't3', null],
  ]);
  assert.deepEqual(text.all().filter((element) => element.classList.contains('coord-ttl')).map((title) => title.textContent), [' (Ticket SF-211)', ' (Title of SF-208)', ' (Ticket SF-300)']);
});

test('board client: the focus on the Coordinator card\'s toggle or on a ticket link stays there across a board render', async () => {
  const jobs = [job('SF-208', 'working')];
  const page = await openCoordinator(() => coordStatus('SF-208 runs.\n\n- next'));
  const stream = page.streams.at(-1)!;
  stream.emit('jobs', { jobs });
  await coordChanged(page);
  const before = coordMore(page)!;
  before.focus();
  stream.emit('jobs', { jobs });
  await page.flush();
  assert.notEqual(coordMore(page), before);
  assert.equal(page.document.activeElement, coordMore(page));
  const link = page.$('coord').querySelector('[data-coord-focus="t0"]')!;
  link.focus();
  stream.emit('jobs', { jobs });
  await page.flush();
  const now = page.$('coord').querySelector('[data-coord-focus="t0"]')!;
  assert.deepEqual([now === link, page.document.activeElement === now, now.textContent], [false, true, 'SF-208']);
});

test('board client (SF-208): a waiting card shows the planner\'s note clamped with Review the suggestion and no Send, Discuss the result or its Copy, and Open the planning chat on any card; a link or Copy does not open the job', async () => {
  const note = 'Keep the button,\nrename it,\nand add a test,\nthen stop.';
  const suggestion = { note, sha256: 'a'.repeat(64), at: '2026-11-01T10:06:00.000Z' };
  const planner = (extra: Record<string, unknown>) => ({ planner: { chat: null, discuss: null, suggestion: null, ...extra } });
  const waiting = job('W', 'needs_human', { error: { code: 'max_turns', message: 'x' }, ...planner({ suggestion, chat: 'https://chatgpt.com/c/w', discuss: { message: 'm', url: 'https://chatgpt.com/?q=m' } }) });
  const claude = job('C', 'ready_for_human_review', planner({ discuss: { message: 'Use the software-factory MCP server.', url: null } }));
  const running = job('R', 'working', planner({ suggestion, chat: 'https://chatgpt.com/c/r', discuss: { message: 'm', url: 'https://chatgpt.com/?q=m' } }));
  const evil = job('E', 'handed_over', planner({ chat: 'https://evil.example/c/e', discuss: { message: 'm', url: 'https://evil.example/?q=m' } }));
  const written: string[] = [];
  const page = await loadBoard([waiting, claude, running, evil], { writeText: async (text: string) => void written.push(text) });
  const links = (item: FakeElement): Array<[string, string, string, string]> => item.querySelectorAll('a').map((link) => [link.textContent, link.href, link.target, link.rel]);

  const w = card(page, 'app/W');
  const clip = part(w, 'planner-clip')!;
  assert.deepEqual([part(w, 'planner-card')!.children.map((child) => (child as FakeElement).textContent)[0], clip.textContent, clip.getAttribute('title')], ['Planner suggests changes', note, note]);
  const review = button(w, 'Review the suggestion')!;
  assert.deepEqual([review.dataset.open, review.dataset.focus], ['app/W', 'composer']);
  assert.equal(labels(w).includes('Send'), false);
  assert.deepEqual(links(w), [
    ['Discuss the result ↗', 'https://chatgpt.com/?q=m', '_blank', 'noopener noreferrer'],
    ['Open the planning chat ↗', 'https://chatgpt.com/c/w', '_blank', 'noopener noreferrer'],
  ]);
  // A running card: no suggestion and no Discuss, its planning chat only.
  const r = card(page, 'app/R');
  assert.deepEqual([part(r, 'planner-card'), labels(r).includes('Review the suggestion'), links(r).map(([text]) => text)], [undefined, false, ['Open the planning chat ↗']]);
  // A stored link or a discuss URL that is not ChatGPT's is never linked.
  assert.deepEqual(links(card(page, 'app/E')), []);
  // Claude Code plans C: Copy the message, which does not open the job.
  button(card(page, 'app/C'), 'Copy the message for the planner')!.click();
  await page.flush();
  assert.deepEqual([written, onJobPage(page)], [['Use the software-factory MCP server.'], false]);
  // A click on a link does not open the job either.
  w.querySelector('a')!.click();
  await page.flush();
  assert.equal(onJobPage(page), false);
  // Review the suggestion opens the job page at the composer.
  button(card(page, 'app/W'), 'Review the suggestion')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(waiting));
  await page.flush();
  assert.ok(onJobPage(page));
  assert.equal(page.document.activeElement, page.$('msg'));
  assert.equal(page.$('suggestion-send-button').textContent, 'Send');
});

test('board client (SF-308-3): a waiting card Claude Code plans shows Discuss the result, which opens the job page at the composer, and no Copy; a ChatGPT card keeps its link or Copy', async () => {
  const planner = (owner: string, discuss: Record<string, unknown>) => ({ planner: { owner, chat: null, discuss, suggestion: null } });
  const claude = job('C', 'needs_human', { error: { code: 'max_turns', message: 'x' }, ...planner('claude_code', { message: 'Use the software-factory MCP server.', url: null }) });
  const linked = job('L', 'ready_for_human_review', planner('chatgpt', { message: 'm', url: 'https://chatgpt.com/?q=m' }));
  const long = job('G', 'handed_over', planner('chatgpt', { message: 'm', url: null }));
  const page = await loadBoard([claude, linked, long], { writeText: async () => undefined });
  const c = card(page, 'app/C');
  const discuss = button(c, 'Discuss the result')!;
  assert.deepEqual([discuss.dataset.open, discuss.dataset.focus, labels(c).includes('Copy the message for the planner'), c.querySelectorAll('a').length], ['app/C', 'composer', false, 0]);
  assert.deepEqual([card(page, 'app/L').querySelector('a')!.textContent, button(card(page, 'app/L'), 'Discuss the result')], ['Discuss the result ↗', undefined]);
  assert.deepEqual([labels(card(page, 'app/G')).includes('Copy the message for the planner'), button(card(page, 'app/G'), 'Discuss the result')], [true, undefined]);
  discuss.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(claude));
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.document.activeElement], [true, '#app/C', page.$('msg')]);
});

async function loadBoard(jobs: Job[], clipboard: { writeText(text: string): Promise<void> }): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs };
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    const found = match ? jobs.find((row) => row.ticket === match[2]) : undefined;
    return found ? detail(found) : undefined;
  }, clipboard);
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  stream.emit('tickets', { tickets: [], archived: [] });
  await page.flush();
  return page;
}

// SF-226: the home beside the board. Its cards; whether #home, #cols and #board are hidden; the
// tabs marked as the page shown.
const homeCards = (page: Page): FakeElement[] => page.$('home-needs-list').children.filter(isCard);
const homeCard = (page: Page, key: string): FakeElement => homeCards(page).find((item) => item.dataset.key === key)!;
const views = (page: Page): boolean[] => [page.$('home').hidden, page.$('cols').hidden, page.$('board').hidden];
const currentTabs = (page: Page): string[] => ['open-home', 'open-board'].filter((id) => page.$(id).getAttribute('aria-current') === 'page');
const HOME_SHOWN = [false, true, false];
const BOARD_SHOWN = [true, false, false];

test('board client (SF-226): the Home tab, the page select and #home at load show the home under the top bar; the Board tab the columns; #board at load the board; Escape stays on the home', async () => {
  const page = await openBoard([job('T-1', 'needs_human')], []);
  const pages = page.$('page-select');
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [BOARD_SHOWN, '', ['open-board'], 'board']);
  page.$('open-home').click();
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [HOME_SHOWN, '#home', ['open-home'], 'home']);
  page.key('Escape');
  assert.deepEqual([views(page), page.location.hash], [HOME_SHOWN, '#home']);
  page.$('open-board').click();
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [BOARD_SHOWN, '#', ['open-board'], 'board']);
  // The page select: Home, and a drawer opened from the home leaves the select at Home.
  pages.value = 'home';
  pages.dispatch('change');
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [HOME_SHOWN, '#home', ['open-home'], 'home']);
  pages.value = 'workspaces';
  pages.dispatch('change');
  assert.deepEqual([page.$('drawer').hidden, views(page), pages.value], [false, HOME_SHOWN, 'home']);

  const home = await openBoard([job('T-1', 'needs_human')], [], [workspace('app')], '#home');
  assert.deepEqual([views(home), home.location.hash, currentTabs(home), home.$('page-select').value, keys(home, 'you')], [HOME_SHOWN, '#home', ['open-home'], 'home', ['app/T-1']]);
  const board = await openBoard([job('T-1', 'needs_human')], [], [workspace('app')], '#board');
  assert.deepEqual([views(board), board.location.hash, currentTabs(board)], [BOARD_SHOWN, '#board', ['open-board']]);
});

test('board client (SF-226): Needs you lists the Your turn jobs of the workspaces the filter shows, the oldest wait first (a tie by key), with their count; none says so', async () => {
  const jobs = [
    job('N', 'needs_human', { updated_at: minutesAgo(30), error: { code: 'max_turns', message: 'x' } }),
    job('R', 'ready_for_human_review', { updated_at: minutesAgo(90) }),
    job('H', 'handed_over', { updated_at: minutesAgo(10), prepared_commit: 'a'.repeat(40) }),
    { ...job('P', 'paused', { updated_at: minutesAgo(5) }), workspace: 'web' },
    job('W', 'working', { updated_at: minutesAgo(120) }),
    job('D', 'pushed', { updated_at: minutesAgo(200) }),
  ];
  const page = await openBoard(jobs, [], [workspace('app'), workspace('web')], '#home');
  const count = (): string => page.$('home-needs-count').textContent;
  assert.deepEqual([homeCards(page).map(keyOfCard), count()], [['app/R', 'app/N', 'app/H', 'web/P'], '4']);
  const select = page.$('workspace-filter');
  select.value = 'web';
  select.dispatch('change');
  assert.deepEqual([homeCards(page).map(keyOfCard), count()], [['web/P'], '1']);
  select.value = '';
  select.dispatch('change');
  const at = minutesAgo(20);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('B', 'paused', { updated_at: at }), job('A', 'paused', { updated_at: at })] });
  assert.deepEqual(homeCards(page).map(keyOfCard), ['app/A', 'app/B']);
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  assert.deepEqual([page.$('home-needs-list').children.map((child) => [(child as FakeElement).className, child.textContent]), count()], [[['empty', 'Nothing waits for you.']], '0']);
});

test('board client (SF-226): a Needs you card: the key, the chip, the code, the age, the title, the job page\'s sentence, its note and the board\'s buttons through the one listener; a click opens the job', async () => {
  const gate = job('G', 'needs_human', { updated_at: minutesAgo(30), error: { code: 'gate_rounds', message: 'x' }, gate_fixes: 2, stop: { items: [{}, {}], saves_lines: null } });
  const failed = job('F', 'needs_human', { updated_at: minutesAgo(25), error: { code: 'review_failed', message: 'overloaded' } });
  const ready = job('R', 'ready_for_human_review', { updated_at: minutesAgo(20), handoff_skipped: { message: 'The checkout has changes.' } });
  const paused = job('P', 'paused', { updated_at: minutesAgo(15), paused: { from: 'working', step: 'turn', at: minutesAgo(15) }, task_changed: true });
  const evil = job('X', 'needs_human', { updated_at: minutesAgo(10), title: '<script>alert(1)</script>', error: { code: 'max_turns', message: 'x' } });
  const page = await openBoard([gate, failed, ready, paused, evil], [], [workspace('app')], '#home');
  const say = (key: string): string[] => {
    const line = part(homeCard(page, key), 'hm-say')!;
    return [line.className, line.textContent];
  };

  const g = homeCard(page, 'app/G');
  assert.deepEqual([g.dataset.open, g.getAttribute('tabindex'), g.classList.contains('card')], ['app/G', '0', true]);
  const row = part(g, 'row1')!;
  assert.deepEqual(row.children.map((child) => [(child as FakeElement).className.split(' ')[0], child.textContent]), [['key', 'G'], ['wschip', 'app'], ['tag', 'gate_rounds'], ['hm-age', '30 min ago']]);
  assert.equal(part(row, 'tag')!.getAttribute('title'), 'error code');
  assert.match(part(row, 'hm-age')!.getAttribute('title')!, /^Waiting since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(part(g, 'title')!.textContent, 'Title of G');
  assert.deepEqual(say('app/G'), ['hm-say ask', 'Codex kept asking for fixes that did not bring the open findings down. Tell it to go on (a new count), accept the change without its 2 open findings, or tell the Implementer what to fix.']);
  assert.deepEqual(buttons(g).filter((element) => element.classList.contains('primary')).map((element) => element.textContent), ['Decide 2 findings']);

  // An error: Retry review posts once, as on the board, and opens no page.
  assert.equal(say('app/F')[0], 'hm-say err');
  button(homeCard(page, 'app/F'), 'Retry review')!.click();
  await page.flush();
  assert.deepEqual([posts(page).map((request) => [request.path, request.body]), onJobPage(page), page.location.hash], [[['api/jobs/app/F/review', '{}']], false, '#home']);
  button(homeCard(page, 'app/F'), 'Retry review')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);

  // Ready: its buttons and the refused hand-over's note; paused: the changed Task file's note.
  assert.deepEqual(say('app/R'), ['hm-say ready', 'Reviews are clean and the MR text is written. Push when you are happy.']);
  assert.deepEqual(labels(homeCard(page, 'app/R')), ['Review the MR and push', 'Create merge request…']);
  assert.deepEqual(part(homeCard(page, 'app/R'), 'note')!.textContent, 'Not handed over to your checkout: The checkout has changes.');
  assert.deepEqual(say('app/P'), ['hm-say', 'Paused by you during iteration 2.']);
  assert.deepEqual([part(homeCard(page, 'app/P'), 'note')!.className, part(homeCard(page, 'app/P'), 'note')!.textContent], ['meta note', 'Task file changed since the job started']);
  assert.deepEqual(labels(homeCard(page, 'app/P')), ['Resume']);
  // A title's markup stays text.
  assert.equal(part(homeCard(page, 'app/X'), 'title')!.textContent, '<script>alert(1)</script>');
  assert.ok(page.$('home').all().every((element) => element.tagName !== 'SCRIPT'));

  // A click on a card opens the job's Stream; Back goes to the board in this slice.
  homeCard(page, 'app/G').click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrStream').hidden], [true, '#app/G', false]);
  (page.$('jhead').children[0] as FakeElement).click();
  assert.deepEqual([views(page), page.location.hash, page.document.activeElement], [BOARD_SHOWN, '#', card(page, 'app/G')]);
});

test('board client (SF-226): the Coordinator card is one element, under Needs you on the home and above the columns on the board; switching reads api/coordinator no more', async () => {
  const page = await openCoordinator(() => ({ version: 1, status: { text: 'Planning', at: minutesAgo(1) }, questions: [], link: null, next_question: 1 }), '#home');
  const coord = page.$('coord');
  const reads = (): number => page.requests.filter((request) => request.path === 'api/coordinator').length;
  // The card's parent, and the elements right before and after it.
  const place = (): Array<string | undefined> => {
    const siblings = coord.parentNode!.children as FakeElement[];
    const at = siblings.indexOf(coord);
    return [coord.parentNode!.id, siblings[at - 1]?.id, siblings[at + 1]?.id];
  };
  page.streams.at(-1)!.emit('coordinator', {});
  await page.flush();
  assert.deepEqual([coord.hidden, place().slice(0, 2), part(coord, 'coord-status')!.textContent, reads()], [false, ['home', 'home-needs'], 'Planning', 1]);
  page.$('open-board').click();
  assert.deepEqual([coord.hidden, place()[0], place()[2], page.document.querySelectorAll('#coord').length, reads()], [false, 'board', 'cols', 1, 1]);
  page.$('open-home').click();
  assert.deepEqual([place().slice(0, 2), page.document.querySelectorAll('#coord').length, reads()], [['home', 'home-needs'], 1, 1]);
  page.streams.at(-1)!.emit('coordinator', {});
  await page.flush();
  page.$('open-board').click();
  assert.deepEqual([place()[2], reads()], ['cols', 2]);
});

test('board client (SF-226): on the home j and k move between its cards, a redraw keeps the focus, Enter opens the focused one; "N waits for you" scrolls Needs you into view', async () => {
  const jobs = [job('A', 'needs_human', { updated_at: minutesAgo(30) }), job('B', 'paused', { updated_at: minutesAgo(10) }), job('W', 'working')];
  const page = await openBoard(jobs, [ticket('app/Q')], [workspace('app')], '#home');
  page.key('j');
  assert.equal(page.document.activeElement, homeCard(page, 'app/A'));
  page.key('j');
  page.key('j');
  assert.equal(page.document.activeElement, homeCard(page, 'app/B'));
  page.streams.at(-1)!.emit('jobs', { jobs });
  assert.equal(page.document.activeElement, homeCard(page, 'app/B'));
  page.key('k');
  assert.equal(page.document.activeElement, homeCard(page, 'app/A'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/A']);
  // #home again: the focus on the card that opened the page.
  page.location.hash = '#home';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([views(page), page.document.activeElement], [HOME_SHOWN, homeCard(page, 'app/A')]);
  page.$('waits').click();
  assert.deepEqual([page.$('home-needs').scrolledIntoView, page.document.querySelector('#cols .col.you')!.scrolledIntoView], [1, 0]);
  assert.equal((page.$('waits') as unknown as { title: string }).title, 'Show what waits for you');
});

test('board client (SF-226): a ticket Create & plan made while the home is shown opens its page once listed', async () => {
  const page = await openBoard([], [], [workspace('app')], '#home');
  page.$('open-new-ticket').click();
  page.$('ticket-workspace').value = 'app';
  page.$('ticket-key').value = 'N-1';
  page.$('ticket-title').value = 'Ticket N-1';
  page.$('ticket-request').value = 'Make it so.';
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'N-1', path: '.software-factory/N-1.md', base: 'main' } });
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, page.location.hash], [true, '#home']);
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('app/N-1')], archived: [] });
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('ticket').hidden], ['#app/N-1/ticket', false]);
});
