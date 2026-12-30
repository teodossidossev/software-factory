// The Task check in static/job-screens.js (SF-054), under node:vm against the fake page of
// test/support/fake-dom.ts: the Waiting row's check note, the planned ticket page's Check (one
// POST, off while a check runs), the Start confirmation's note (not checked, stale, not ready: N
// blocker, M major; none for a ready check), the last check in the planned ticket page's Plan check
// card (SF-081): the stale mark, the paraphrase and the findings; on the job page the last check before
// the start as the progress strip's Plan step, none behind the Task toggle of its implement prompt.
// Start stays on whatever the check says.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

const summary = (extra: Record<string, unknown> = {}) => ({ state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked', ...extra });

// A planned ticket as the tickets payload has it: out of the queue unless given a position.
function ticket(name: string, extra: Record<string, unknown> = {}) {
  return {
    workspace: 'app', ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, job: null, conversation: { message: 'm', url: null }, lands_after: [] as unknown[],
    attachments: [], owner: 'chatgpt', planning_chat: null, queue_position: null as number | null, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null,
    planner_waiting_since: null as string | null, ...extra,
  };
}

const VIEW = {
  stale: true, running: false, current_sha256: 'b'.repeat(64),
  check: {
    workspace: 'app', ticket: 'T-1', sha256: 'a'.repeat(64), status: 'checked', error: null, model: 'fake-model', cost_usd: 0.01,
    started_at: '2026-11-05T10:00:00.000Z', ended_at: '2026-11-05T10:03:00.000Z',
    output: {
      paraphrase: 'The Task greets the reader.',
      findings: [
        { kind: 'unclear', severity: 'nit', where: '## Title', problem: 'Vague.', expected: 'Name it.' },
        { kind: 'contradiction', severity: 'blocker', where: 'README.md:1', problem: 'It says hello.', expected: 'Describe it as it is.' },
      ],
      files: [{ path: 'README.md', action: 'modify' }],
      verdict: 'not_ready',
    },
  },
};

async function openBoard(tickets: ReturnType<typeof ticket>[], get: (path: string) => unknown = () => undefined, jobs: unknown[] = [], hash = ''): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : get(path)));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null }] });
  // With the run queue (SF-071): a ticket out of it sits in Waiting's folded Not in the queue, a
  // draft in its folded Drafts; both groups are opened.
  stream.emit('tickets', { tickets, archived: [], queue: { max_running: 3, running: 0, held: false, hold_reason: null, next: null } });
  await page.flush();
  for (const group of ['waiting:unqueued', 'waiting:drafts']) {
    page.document.querySelector(`button.grphead[data-group="${group}"]`)?.click();
  }
  await page.flush();
  return page;
}

// A Waiting row of the board.
const card = (page: Page, key: string): FakeElement => page.$('list-waiting').all().find((element) => element.classList?.contains('card') === true && element.dataset.ticket === key)!;
const button = (item: FakeElement, label: string): FakeElement | undefined => item.all().find((element) => element.tagName === 'BUTTON' && element.textContent === label);
// The check note of the row's first line.
const note = (item: FakeElement): string => item.all().find((element) => element.className === 'tag cnote')!.textContent;
const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
// The planned ticket page's answer (api/tickets/<ws>/<ticket>/page) with its check view.
const ticketPage = (row: ReturnType<typeof ticket>, check: unknown) => ({
  ticket: row, task: { text: `---\nticket: ${row.ticket}\ntitle: ${row.title}\nbase: main\n---\n# ${row.ticket}\n`, sha256: 'b'.repeat(64), mtime: '2026-11-05T09:00:00.000Z', jira_source: null },
  check_automatic: true, plan: { starts_from: 'main', files: [], scoped: false, waits_for: [], size: 'medium', kind: 'change', points: null }, check,
  check_rounds: 0, check_usd: 0, check_usd_complete: true, check_round_list: [], history: [], queue: null,
});
const noCheck = { check: null, stale: false, running: false, current_sha256: 'b'.repeat(64) };
// The planned ticket page's buttons: Check (data-tk check) and Start now (data-tk start).
const tkButton = (page: Page, action: string): FakeElement | undefined => page.$('ticket').querySelectorAll('button').find((node) => node.dataset.tk === action);
// Opens the planned ticket page of a row out of the queue by a click on its row, answered with view.
async function openPlan(page: Page, row: ReturnType<typeof ticket>, view: unknown): Promise<void> {
  card(page, `app/${row.ticket}`).click();
  await page.flush();
  page.requests.filter((request) => request.path === `api/tickets/app/${row.ticket}/page`).at(-1)!.respond(200, ticketPage(row, view));
  await page.flush();
}

test('check client: the Waiting row\'s check note; no Check on the board; the plan page\'s Check: one POST, off while the check runs; Start stays on', async () => {
  const rows = [
    ticket('T-1', { check: summary() }),
    ticket('T-2', { check: summary({ state: 'not_ready', blockers: 2, majors: 1, start_note: 'not ready: 2 blocker, 1 major' }) }),
    ticket('T-3', { check: summary({ state: 'ready', stale: true, start_note: 'stale' }) }),
    ticket('T-4', { check: summary({ running: true }) }),
    ticket('T-5', { draft: true, check: summary() }),
    ticket('T-6'),
    ticket('T-7', { check: summary({ state: 'ready', start_note: null }) }),
    ticket('T-8', { check: summary({ state: 'failed', start_note: 'check failed' }) }),
    ticket('T-9', { check: summary({ state: 'not_ready', stale: true, blockers: 1, majors: 0, start_note: 'stale' }) }),
  ];
  const page = await openBoard(rows);
  assert.deepEqual(['T-1', 'T-2', 'T-3', 'T-4', 'T-6', 'T-7', 'T-8', 'T-9'].map((name) => note(card(page, `app/${name}`))),
    ['not checked', 'not ready: 2 blocker, 1 major', 'check: ready · stale', 'checking…', 'not checked', 'check: ready', 'check failed', 'not ready: 1 blocker, 0 major · stale']);
  // A draft has no badge and no line for buttons.
  assert.deepEqual(['.cnote', '.act'].map((selector) => ['T-5', 'T-6'].map((name) => card(page, `app/${name}`).querySelectorAll(selector).length)), [[0, 1], [0, 1]]);
  // Check lives on the planned ticket page, not on the board.
  assert.equal(page.$('list-waiting').all().some((element) => element.tagName === 'BUTTON' && /^Check/.test(element.textContent)), false);
  // The queue toggle is on every row but the skeleton's.
  assert.deepEqual(['T-1', 'T-5'].map((name) => button(card(page, `app/${name}`), 'Add to queue') !== undefined), [true, false]);

  // A check under way: the page's Check is off.
  await openPlan(page, rows[3]!, { ...noCheck, running: true });
  assert.deepEqual([tkButton(page, 'check')!.textContent, tkButton(page, 'check')!.disabled], ['Checking…', true]);
  page.key('Escape');
  await page.flush();
  await openPlan(page, rows[0]!, noCheck);
  // SF-427: Check again, unchecked too.
  assert.deepEqual([tkButton(page, 'check')!.textContent, tkButton(page, 'check')!.disabled], ['Check again', false]);
  tkButton(page, 'check')!.click();
  await page.flush();
  assert.deepEqual([posts(page).length, posts(page)[0]!.path, posts(page)[0]!.body], [1, 'api/tickets/app/T-1/check', '{}']);
  assert.equal(tkButton(page, 'check')!.disabled, true);
  tkButton(page, 'check')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { started: true, sha256: 'a'.repeat(64) } });
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^Checking app\/T-1: .* It only advises: Start stays yours\.$/);
  // Start is never off for the check.
  assert.equal(tkButton(page, 'start')!.disabled, false);
});

test('check client: Start now…\'s confirmation says not checked, stale or not ready: N blocker, M major; nothing for a ready check', async () => {
  const page = await openBoard([
    ticket('T-1', { queue_position: 1, check: summary() }),
    ticket('T-2', { queue_position: 2, check: summary({ state: 'not_ready', blockers: 2, majors: 1, start_note: 'not ready: 2 blocker, 1 major' }) }),
    ticket('T-3', { queue_position: 3, check: summary({ state: 'ready', stale: true, start_note: 'stale' }) }),
    ticket('T-4', { queue_position: 4, check: summary({ state: 'ready', start_note: null }) }),
    ticket('T-5', { queue_position: 5 }),
  ]);
  // A click expands each queued row: Start now… is among its buttons, on whatever the check says.
  for (const name of ['T-1', 'T-2', 'T-3', 'T-4', 'T-5']) {
    card(page, `app/${name}`).click();
  }
  await page.flush();
  assert.deepEqual(['T-1', 'T-2', 'T-3', 'T-4', 'T-5'].map((name) => button(card(page, `app/${name}`), 'Start now…')!.disabled), [false, false, false, false, false]);
  const confirmText = async (name: string): Promise<string> => {
    button(card(page, `app/${name}`), 'Start now…')!.click();
    await page.flush();
    const text = page.$('ticket-confirm-text').textContent;
    assert.equal(page.$('ticket-ok').textContent, 'Start the job');
    page.$('ticket-cancel').click();
    await page.flush();
    return text;
  };
  assert.match(await confirmText('T-1'), /comes back to you to approve\. Task check: not checked\. It starts now/);
  assert.match(await confirmText('T-2'), /approve\. Task check: not ready: 2 blocker, 1 major\. It starts now/);
  assert.match(await confirmText('T-3'), /approve\. Task check: stale\. It starts now/);
  assert.match(await confirmText('T-4'), /comes back to you to approve\. It starts now/);
  assert.match(await confirmText('T-5'), /comes back to you to approve\. It starts now/);
  // Confirmed despite the note: the start goes out.
  button(card(page, 'app/T-2'), 'Start now…')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.equal(posts(page).at(-1)!.path, 'api/tickets/app/T-2/start');
});

// The planned ticket page's Plan check card (SF-081).
const checkCard = (page: Page): FakeElement => page.$('ticket').querySelectorAll('.card2').find((box) => /^Plan check/.test(box.querySelector('h3')?.textContent ?? ''))!;

test('check client: the planned ticket page shows the check in its Plan check card: the verdict and stale, the blockers and majors numbered and the notes folded, what the check understood, the files in Details; a check that ends is read again', async () => {
  const row = ticket('T-1', { check: summary({ state: 'not_ready', stale: true, blockers: 1, ended_at: VIEW.check.ended_at, start_note: 'stale' }) });
  const page = await openBoard([row]);
  card(page, 'app/T-1').click();
  await page.flush();
  page.requests.find((request) => request.path === 'api/tickets/app/T-1/page')!.respond(200, ticketPage(row, VIEW));
  await page.flush();
  const box = checkCard(page);
  // SF-427: the verdict, stale, the count to fix and the notes, who checked (a record without an executor is Claude's, of unknown effort).
  assert.equal(box.querySelector('.tk-verdict')!.textContent, 'Not readystale1 to fix · 1 notechecked Nov 5, 12:03 · by Claude (fake-model, effort unknown) · $0.01');
  assert.deepEqual(box.querySelectorAll('p.fs13').map((node) => node.textContent), ['This check is stale. Check again.']);
  assert.equal(box.querySelectorAll('.tk-verdict .tag').find((node) => node.textContent === 'stale')!.getAttribute('title'), 'This check read other inputs than the ones of now.');
  // The blockers and majors numbered: the number, the severity, the kind in words, where, the problem, what is expected; the notes folded, unnumbered.
  const [numbered, folded] = [box.querySelectorAll('ul.findings')[0]!, box.querySelector('[data-tk="fold:notes"]')!.parentElement!];
  assert.deepEqual(numbered.querySelectorAll('li.finding').map((item) => item.children.map((child) => child.textContent)), [
    ['#1', 'Blocker', 'Contradicts itself', 'README.md:1It says hello.', 'Expected: Describe it as it is.'],
  ]);
  assert.deepEqual(folded.querySelectorAll('li.finding').map((item) => item.children.map((child) => child.textContent)), [
    ['', 'Note', 'Unclear', '## TitleVague.', 'Expected: Name it.'],
  ]);
  assert.match(box.textContent, /▸ What the check understoodThe Task greets the reader\./);
  // The files the check expects, by folder, in Details.
  const expected = page.$('ticket').querySelectorAll('.tk-sec').find((sec) => sec.querySelector('b')!.textContent === 'Files the check expects to change (1)')!;
  assert.deepEqual(expected.querySelectorAll('ul.flist li').map((item) => item.textContent), ['~ README.md']);
  // The header's line and the card's button say it too.
  assert.match(page.$('ticket').querySelectorAll('.tk-stages li')[1]!.textContent, /^Checked.* · not ready: 1 to fix · stale$/);
  assert.equal(page.$('ticket').querySelectorAll('button').find((node) => node.dataset.tk === 'check')!.textContent, 'Check again');

  // A check that ends while the page is open: the tickets refresh, the check is read again at once.
  page.streams.at(-1)!.emit('tickets', { tickets: [ticket('T-1', { check: summary({ state: 'ready', ended_at: '2026-11-05T11:00:00.000Z', start_note: null }) })], archived: [] });
  await page.flush();
  const reads = page.requests.filter((request) => request.path === 'api/tickets/app/T-1/check');
  assert.equal(reads.length, 1);
  reads[0]!.respond(200, { ...VIEW, stale: false, check: { ...VIEW.check, sha256: 'b'.repeat(64), ended_at: '2026-11-05T11:00:00.000Z', output: { ...VIEW.check.output, findings: [], verdict: 'ready' } } });
  await page.flush();
  assert.deepEqual(checkCard(page).querySelectorAll('p.fs13').map((node) => node.textContent), []);
  assert.equal(checkCard(page).querySelector('.tk-verdict')!.children[0]!.textContent, 'Ready');
});

test('check client (SF-130): a Task that needs no check: the row\'s note "check not needed" with the reason as its title; the plan page\'s Check still there; Start\'s confirmation has no note', async () => {
  const reason = 'small: 3 scope entries, 640 words';
  const row = ticket('T-1', { check: summary({ state: 'not_needed', check_reason: reason, start_note: null }) });
  const page = await openBoard([row]);
  const chip = card(page, 'app/T-1').all().find((element) => element.className === 'tag cnote')!;
  // The row sets the title property (the fake page does not reflect it to the attribute).
  assert.deepEqual([chip.textContent, (chip as unknown as { title?: string }).title], ['check not needed', reason]);
  assert.equal(card(page, 'app/T-1').textContent.includes('not checked'), false);
  // A manual Check always runs.
  await openPlan(page, row, noCheck);
  tkButton(page, 'check')!.click();
  await page.flush();
  assert.deepEqual(posts(page).map((request) => request.path), ['api/tickets/app/T-1/check']);
  tkButton(page, 'start')!.click();
  await page.flush();
  assert.equal(page.$('ticket-ok').textContent, 'Start');
  assert.match(page.$('ticket-confirm-text').textContent, /comes back to you to approve\.$/);
});

// A working job of the job page's tests, its implement prompt and its Task file.
const workingJob = {
  workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state: 'working', iteration: 1, mr_attempts: 0,
  updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: null, prepared_commit: null, worktree: '/wt/T-1',
  fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: 'Demo',
};
const implementPrompt = { k: '2', ts: '2026-11-01T10:00:02.000Z', it: 1, who: 'factory', t: 'prompt', kind: 'implement', text: '/implement .software-factory/T-1.md', first: '/implement .software-factory/T-1.md', task_changed: false };
// A Task check result of the ticket (a unified result, iteration null) that started at the time given.
const checkResult = (attempt: string, status: string, findings: number) => ({
  schema_version: 1, step: 'task_check', attempt, iteration: null, status, reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [],
  findings: Array.from({ length: findings }, () => ({ severity: 'major', path: null, line: null, text: 'A gap.', source: 'claude' })),
  metrics: { seconds: 1, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
});

// The job page of the working job, its detail with these results of the review steps.
async function openJobPage(results: unknown[] = []): Promise<Page> {
  const detail = { job: workingJob, iterations: [], mr: false, gate: true, history: [], ...(results.length > 0 ? { review_results: results } : {}) };
  const page = await openBoard([], (path) => {
    if (path === 'api/jobs/app/T-1') {
      return detail;
    }
    if (path === 'api/jobs/app/T-1/stream?from=0') {
      return { entries: [implementPrompt], next: 3, end: true };
    }
    return path === 'api/tickets/app/T-1/task' ? '---\nticket: T-1\n---\n' : path === 'api/tickets/app/T-1/check' ? VIEW : undefined;
  }, [workingJob], '#app/T-1');
  page.streams.at(-1)!.emit('job', detail);
  await page.flush();
  return page;
}

test('check client: Open the plan in the job\'s first message shows the ticket\'s text alone; the check is neither read nor shown there', async () => {
  const page = await openJobPage();
  const entry = page.$('stream').querySelectorAll('li.e').find((child) => child.dataset.k === '2')!;
  button(entry, 'Open the plan')!.click();
  await page.flush();
  assert.equal(page.$('stream').all().some((element) => element.className === 'task-check'), false);
  assert.equal(page.requests.filter((request) => request.path === 'api/tickets/app/T-1/check').length, 0);
  assert.equal(page.$('stream').all().find((element) => element.classList?.contains('doc') === true)!.textContent, '---\nticket: T-1\n---\n\n');
});

test('check client: the job page\'s progress strip shows the last Task check before the start as its Plan step: not checked without one, checked for a pass, the findings counted, a failed one; a later check does not count', async () => {
  // The job started at 10:00 (UTC); a result's attempt id starts with its start time.
  const plan = (page: Page): string[] => (page.$('jhead').querySelector('.strip')!.children[0] as FakeElement).children.map((child) => child.textContent);
  assert.deepEqual(plan(await openJobPage()), ['Plan', 'not checked']);
  assert.deepEqual(plan(await openJobPage([checkResult('20261101T095000000Z-00000001', 'pass', 0)])), ['Plan', 'checked']);
  assert.deepEqual(plan(await openJobPage([checkResult('20261101T095000000Z-00000001', 'pass', 0), checkResult('20261101T095500000Z-00000002', 'findings', 2)])), ['Plan', 'checked: 2 findings']);
  assert.deepEqual(plan(await openJobPage([checkResult('20261101T095000000Z-00000001', 'fail', 0)])), ['Plan', 'check failed']);
  // A check of the Task after the start says nothing of the plan the job started from.
  assert.deepEqual(plan(await openJobPage([checkResult('20261101T095000000Z-00000001', 'pass', 0), checkResult('20261101T101000000Z-00000003', 'fail', 0)])), ['Plan', 'checked']);
  assert.deepEqual(plan(await openJobPage([checkResult('20261101T101000000Z-00000003', 'pass', 0)])), ['Plan', 'not checked']);
});
