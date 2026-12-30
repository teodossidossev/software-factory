// Behaviour of the job page's last review panel in web/last-review.ts (SF-309-4), run under node:vm
// against the fake page of test/support/fake-dom.ts: the panel at the top of the Stream screen
// with the review's note, the comments by kind, Send chosen and Dismiss all (the ids, every shown id
// with a Send, and the iteration they post), when their buttons are off and why, a failed review and
// one with no comment left, the dismiss outcome, and that a jobs event that changes nothing the
// panel shows leaves it as it is (its node, its scroll, the focus on a box); and (SF-309-5) the job
// card's count of the comments and the Stream's one line that leads to the panel; and (SF-309-6) a
// comment's file:line that opens the Changes screen at that line, once. Script checks, not
// browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeElement, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

const LR_PENDING = "the last review's request is out; waiting for its outcome.";

// A job waiting for the user after its Fix round limit, as the server sends it: it takes a message.
function job(extra: Record<string, unknown> = {}) {
  return served({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state: 'needs_human', iteration: 1, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: { code: 'iteration_limit', message: 'Three Fix sections.' },
    prepared_commit: null, worktree: '/wt/T-1', fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: 'Demo', ...extra,
  });
}

type Job = ReturnType<typeof job>;

// The detail with its job's say off for a reason of its own (the rest of its availability as
// served; servedDetail serves the job again, so this goes after it).
function noMessage(shown: Detail): Detail {
  const row = shown.job as Job & { availability?: Record<string, string> };
  const changed: Job & { availability: Record<string, string> } = { ...row, availability: { ...row.availability, say: 'the job takes no message now.' } };
  return { ...shown, job: changed };
}

const comment = (id: string, kind: string, path: string, line: number, text: string) => ({ id, path, line, text, kind });
// Two changes and a question, the question between them in the record's order.
const COMMENTS = [
  comment('C1', 'change', 'src/a.ts', 3, 'Rename **it**'),
  comment('C2', 'question', 'README.md', 1, 'Why here?'),
  comment('C3', 'change', 'src/deep/b.ts', 40, 'Guard null'),
];

function view(extra: Record<string, unknown> = {}) {
  return { iteration: 1, summary: 'Check the retry first.', comments: COMMENTS, sent: 0, dismissed: 0, error: null, timed_out: false, ended_at: '2026-11-01T10:06:00.000Z', ...extra };
}

function detail(row: Job, lastReview: unknown, omit = false) {
  const base = { job: row, iterations: [], mr: false, gate: true, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }] };
  return servedDetail(omit ? base : { ...base, last_review: lastReview });
}

type Detail = ReturnType<typeof detail>;

// The page with the job open on its Stream; hold.detail set leaves the next detail reads pending;
// entries: the Stream's one page (none: its read stays pending); more: the other routes (the
// Changes screen's).
async function openJob(shown: Detail, hold = { detail: false }, entries?: unknown[], more: (path: string) => unknown = () => undefined): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [shown.job] };
    }
    if (path === 'api/jobs/app/T-1') {
      return hold.detail ? undefined : shown;
    }
    if (entries !== undefined && path === 'api/jobs/app/T-1/stream?from=0') {
      return { entries, next: entries.length, end: true };
    }
    return more(path);
  });
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [shown.job] });
  stream.emit('job', shown);
  await page.flush();
  return page;
}

async function emit(page: Page, name: 'jobs' | 'job', data: unknown): Promise<void> {
  page.streams.at(-1)!.emit(name, data);
  await page.flush();
}

const panel = (page: Page): FakeElement => page.$('last-review');
const block = (page: Page): FakeElement => panel(page).children[0] as FakeElement;
const lr = (page: Page, value: string): FakeElement => panel(page).querySelector(`[data-lr="${value}"]`)!;
const pick = (page: Page, id: string): FakeElement => panel(page).querySelector(`[data-lrpick="${id}"]`)!;
const posts = (page: Page) => page.requests.filter((request) => request.method === 'POST');
const posted = (page: Page): Array<[string, unknown]> => posts(page).map((request) => [request.path, JSON.parse(request.body!)]);
const offState = (node: FakeElement): [boolean, string | null] => [node.disabled, node.getAttribute('title')];

// Ticks a comment's box as a click does in a browser (the fake click does not toggle it).
async function tick(page: Page, id: string): Promise<void> {
  const box = pick(page, id);
  box.checked = true;
  box.focus();
  box.click();
  await page.flush();
}

test('last review panel (LR4-1): the note first, then the changes and the questions, each comment with its box, id, file:line and text, no button of its own', async () => {
  const page = await openJob(detail(job(), view()));
  // The first panel of the record's shared scroll, after the place of the head's steps and facts.
  assert.deepEqual((page.$('job-scroll').children as FakeElement[]).slice(0, 2).map((node) => node.id), ['jhead-record', 'last-review']);
  assert.equal(page.$('scrStream').children[0], page.$('job-scroll'));
  assert.deepEqual([panel(page).hidden, panel(page).className, panel(page).children.length], [false, 'lastreview', 1]);
  const shown = block(page);
  assert.equal(shown.className, 'block');
  const parts = shown.children as FakeElement[];
  assert.deepEqual(parts.map((part) => `${part.tagName.toLowerCase()}.${part.className}`), ['div.bh', 'div.lr-acts', 'h4.lr-kind', 'ul.findings', 'h4.lr-kind', 'ul.findings']);
  const head = parts[0]!;
  assert.deepEqual([head.querySelector('.verdict')!.className, head.querySelector('.verdict')!.textContent, head.querySelector('.lr-note')!.textContent], ['verdict fix', 'Last review', 'Check the retry first.']);
  assert.deepEqual([parts[2]!.textContent, parts[4]!.textContent], ['Changes (2)', 'Questions (1)']);
  assert.equal(parts[1]!.textContent.startsWith('iteration 1 · 3 comments'), true);
  const rows = (list: FakeElement) => list.querySelectorAll('li.finding').map((item) => [
    item.dataset.id, item.querySelector('.fid')!.textContent, item.querySelector('.pathlink')!.textContent, item.querySelector('.pathlink')!.dataset.cfile,
    item.querySelector('.problem')!.textContent, item.querySelectorAll('button').filter((node) => !node.classList.contains('pathlink')).map((node) => node.textContent),
  ]);
  assert.deepEqual(rows(parts[3]!), [
    ['C1', 'C1', 'src/a.ts:3', 'src/a.ts', 'Rename it', []],
    ['C3', 'C3', 'src/deep/b.ts:40', 'src/deep/b.ts', 'Guard null', []],
  ]);
  assert.deepEqual(rows(parts[5]!), [['C2', 'C2', 'README.md:1', 'README.md', 'Why here?', []]]);
  // The panel's only buttons: Send chosen and Dismiss all.
  assert.deepEqual(panel(page).querySelectorAll('[data-lr]').map((node) => node.dataset.lr), ['send-chosen', 'dismiss-all']);
  assert.deepEqual([pick(page, 'C1').type, pick(page, 'C1').getAttribute('aria-label'), pick(page, 'C1').checked], ['checkbox', 'Choose C1', false]);
  assert.deepEqual([lr(page, 'send-chosen').id, lr(page, 'send-chosen').textContent, lr(page, 'dismiss-all').id, lr(page, 'dismiss-all').textContent], ['lr-send-chosen', 'Send chosen (0)', 'lr-dismiss-all', 'Dismiss all']);
  // Beside Send chosen, and its description: the comments not chosen are dismissed with a Send.
  const acts = (parts[1]!.children as FakeElement[]).map((node) => node.id || node.className);
  assert.deepEqual(acts, ['muted', 'lr-send-chosen', 'lr-rest', 'lr-dismiss-all']);
  const rest = parts[1]!.querySelector('#lr-rest')!;
  assert.deepEqual([rest.className, rest.textContent, lr(page, 'send-chosen').getAttribute('aria-describedby')],
    ['muted lr-rest', 'Sending dismisses the comments not chosen.', 'lr-rest']);
  // A summary that is empty reads "No note.".
  await emit(page, 'job', detail(job(), view({ summary: '' })));
  assert.equal(block(page).querySelector('.lr-note')!.textContent, 'No note.');
});

test('last review panel (LR4-2): Send chosen posts the ticked ids in the panel\'s order with every shown id, Dismiss all every shown id, each with the view\'s iteration', async () => {
  const page = await openJob(detail(job(), view()));
  await tick(page, 'C3');
  await tick(page, 'C1');
  assert.equal(lr(page, 'send-chosen').textContent, 'Send chosen (2)');
  // The line beside it still says what becomes of C2, the one not chosen.
  assert.equal(panel(page).querySelector('#lr-rest')!.textContent, 'Sending dismisses the comments not chosen.');
  lr(page, 'send-chosen').click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/jobs/app/T-1/last-review-send', { iteration: 1, ids: ['C1', 'C3'], shown_ids: ['C1', 'C2', 'C3'] }]]);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  assert.match(page.$('action-status').textContent, /Sent: the Implementer is working on it \(state working\)\./);
  assert.equal(page.$('toast-text').textContent, 'Comments sent');

  // A stale page: the server's review_changed, as it comes; nothing else is posted.
  await tick(page, 'C2');
  lr(page, 'send-chosen').click();
  await page.flush();
  assert.deepEqual(posted(page)[1], ['api/jobs/app/T-1/last-review-send', { iteration: 1, ids: ['C1', 'C2', 'C3'], shown_ids: ['C1', 'C2', 'C3'] }]);
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'review_changed', message: 'The last review of app/T-1 at iteration 1 shows other comments than the page did: reload the page.' } });
  await page.flush();
  assert.match(page.$('action-status').textContent, /^review_changed: The last review of app\/T-1 at iteration 1 shows other comments/);

  lr(page, 'dismiss-all').click();
  await page.flush();
  assert.deepEqual(posted(page)[2], ['api/jobs/app/T-1/last-review-dismiss', { iteration: 1, ids: ['C1', 'C2', 'C3'] }]);
});

test('last review panel (LR4-3): while a Send is out Send chosen and Dismiss all are off with a title; with say off Send chosen is off with its reason and Dismiss all on; with none chosen Send chosen is off', async () => {
  const page = await openJob(detail(job(), view()));
  await tick(page, 'C1');
  lr(page, 'send-chosen').click();
  await page.flush();
  const buttons = panel(page).querySelectorAll('[data-lr]');
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map(offState), buttons.map(() => [true, LR_PENDING]));
  // A second click while it is out posts nothing.
  lr(page, 'dismiss-all').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  // While it is out the outcome line is empty; the buttons' titles say why.
  assert.equal(page.$('action-status').textContent, '');
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'needs_human', queued: false } });
  await page.flush();
  assert.deepEqual(offState(lr(page, 'send-chosen')), [false, null]);

  const quiet = await openJob(noMessage(detail(job(), view())));
  await tick(quiet, 'C1');
  assert.deepEqual(offState(lr(quiet, 'send-chosen')), [true, 'the job takes no message now.']);
  assert.deepEqual(offState(lr(quiet, 'dismiss-all')), [false, null]);

  const fresh = await openJob(detail(job(), view()));
  assert.deepEqual(offState(lr(fresh, 'send-chosen')), [true, 'choose a comment first.']);
  await tick(fresh, 'C2');
  assert.deepEqual(offState(lr(fresh, 'send-chosen')), [false, null]);
});

test('last review panel (LR4-4): no panel without a last review; a failed one shows its error without buttons; one with no comment left says what became of them', async () => {
  for (const shown of [detail(job(), null), detail(job(), undefined, true)]) {
    const page = await openJob(shown);
    assert.deepEqual([panel(page).hidden, panel(page).children.length], [true, 0]);
  }
  const failed = await openJob(detail(job(), view({ summary: null, comments: [], error: 'The session ended: no answer in 10 minutes.', timed_out: true })));
  const head = block(failed).querySelector('.bh')!;
  assert.deepEqual([head.querySelector('.verdict')!.className, head.textContent], ['verdict stop', 'Last review failediteration 1']);
  assert.equal(block(failed).querySelector('pre.raw')!.textContent, 'The session ended: no answer in 10 minutes.');
  assert.equal(panel(failed).querySelectorAll('button').length, 0);

  const done = await openJob(detail(job(), view({ comments: [], sent: 1, dismissed: 2 })));
  assert.equal(block(done).querySelector('div.muted')!.textContent, 'No comment left: 1 sent, 2 dismissed.');
  assert.equal(panel(done).querySelectorAll('button').length, 0);
  await emit(done, 'job', detail(job(), view({ comments: [] })));
  assert.equal(block(done).querySelector('div.muted')!.textContent, 'No comments.');
  // The review going away hides the panel.
  await emit(done, 'job', detail(job(), null));
  assert.deepEqual([panel(done).hidden, panel(done).children.length], [true, 0]);
});

test('last review panel (LR4-5): the dismiss outcome counts the comments dismissed', async () => {
  const page = await openJob(detail(job(), view()));
  lr(page, 'dismiss-all').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { dismissed: 2 } });
  await page.flush();
  assert.match(page.$('action-status').textContent, /Dismissed 2 comments of the last review\./);
  assert.equal(page.$('toast-text').textContent, 'Comments dismissed');
});

test('last review panel (LR4-6): a jobs event that changes nothing it shows keeps its node; a new view or a request going out draws it again; neither moves the shared scroll', async () => {
  const shown = detail(job(), view());
  const page = await openJob(shown);
  const first = block(page);
  const scroll = page.$('job-scroll');
  Object.assign(scroll, { scrollHeight: 1000, clientHeight: 300 });
  scroll.scrollTop = 40;
  scroll.dispatch('scroll');
  await emit(page, 'jobs', { jobs: [shown.job] });
  await emit(page, 'job', shown);
  assert.deepEqual([block(page) === first, scroll.scrollTop], [true, 40]);
  await emit(page, 'job', detail(job(), view({ comments: COMMENTS.slice(1), dismissed: 1 })));
  const second = block(page);
  assert.notEqual(second, first);
  assert.equal(scroll.scrollTop, 40);
  lr(page, 'dismiss-all').click();
  await page.flush();
  assert.notEqual(block(page), second);
  assert.equal(scroll.scrollTop, 40);
});

test('last review panel (LR4-7): a box ticked under iteration 1 is not ticked when iteration 2 shows a comment with the same id', async () => {
  const page = await openJob(detail(job(), view()));
  await tick(page, 'C1');
  assert.equal(lr(page, 'send-chosen').textContent, 'Send chosen (1)');
  await emit(page, 'job', detail(job({ iteration: 2 }), view({ iteration: 2, comments: [comment('C1', 'change', 'src/z.ts', 7, 'Another')] })));
  assert.deepEqual([pick(page, 'C1').checked, lr(page, 'send-chosen').textContent], [false, 'Send chosen (0)']);
  // Nor when iteration 1's view comes back: its entry went with it.
  await emit(page, 'job', detail(job(), view()));
  assert.equal(pick(page, 'C1').checked, false);
});

test('last review panel (LR4-8): after ticking a box, a jobs event that changes nothing keeps the panel, the box ticked and the focus on it', async () => {
  const shown = detail(job(), view());
  const page = await openJob(shown);
  const first = block(page);
  await tick(page, 'C1');
  const box = pick(page, 'C1');
  assert.equal(block(page), first);
  await emit(page, 'jobs', { jobs: [shown.job] });
  await emit(page, 'job', shown);
  assert.deepEqual([block(page) === first, page.document.activeElement === box, box.checked, lr(page, 'send-chosen').textContent], [true, true, true, 'Send chosen (1)']);
  // Unticking it follows the box.
  box.checked = false;
  box.click();
  await page.flush();
  assert.deepEqual([lr(page, 'send-chosen').textContent, lr(page, 'send-chosen').disabled], ['Send chosen (0)', true]);
});

test('last review panel (LR4-9): an unknown outcome turns Dismiss off with its reason; with say off for another reason and no request out, Dismiss stays on', async () => {
  const hold = { detail: false };
  const page = await openJob(detail(job(), view()), hold);
  hold.detail = true;
  await tick(page, 'C1');
  lr(page, 'send-chosen').click();
  await page.flush();
  posts(page)[0]!.fail();
  await page.flush();
  const unknown = "the last action's outcome is unknown; waiting for the current state.";
  assert.deepEqual(offState(lr(page, 'dismiss-all')), [true, unknown]);
  assert.deepEqual(offState(lr(page, 'send-chosen')), [true, unknown]);

  const quiet = await openJob(noMessage(detail(job(), view())));
  assert.deepEqual(offState(lr(quiet, 'dismiss-all')), [false, null]);
  lr(quiet, 'dismiss-all').click();
  await quiet.flush();
  assert.deepEqual(posted(quiet), [['api/jobs/app/T-1/last-review-dismiss', { iteration: 1, ids: ['C1', 'C2', 'C3'] }]]);
});

// The board with these jobs and no job open.
async function openBoard(rows: Job[]): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: rows } : undefined));
  page.location.hash = '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: rows });
  await page.flush();
  return page;
}

// A job's own card, or its row in the card that it shares with the jobs that stopped for the same thing.
const cardOf = (page: Page, key: string, kind: 'card' | 'member'): FakeElement => page.$('cols').all().find((item) => item.tagName === 'LI' && item.classList.contains(kind) && item.dataset.key === key)!;
const reviewLines = (item: FakeElement): string[] => item.all().filter((node) => node.className === 'meta note' && node.textContent.startsWith('Review:')).map((node) => node.textContent);

for (const kind of ['card', 'member'] as const) {
  test(`job card (LR5-1), ${kind === 'card' ? 'each stop on its own card' : 'the stops as rows of a shared card'}: a waiting job counts the last review's comments shown, "Review: N comment(s)"; none at 0, without a review, or while it runs; a click opens the job`, async () => {
    // Stops share a card when their recorded messages match.
    const stopped = (ticket: string, extra: Record<string, unknown> = {}): Job => job({ ticket, error: { code: 'iteration_limit', message: kind === 'card' ? `Three Fix sections in ${ticket}.` : 'Three Fix sections.' }, ...extra });
    const rows = [
      stopped('T-1', { last_review: { comments: 3 } }),
      job({ ticket: 'T-2', state: 'handed_over', error: undefined, last_review: { comments: 1 } }),
      stopped('T-3', { last_review: { comments: 0 } }),
      stopped('T-4', { last_review: null }),
      stopped('T-5'),
      job({ ticket: 'T-6', state: 'working', error: undefined, last_review: { comments: 3 } }),
      stopped('T-7', { last_review: { comments: 2 } }),
    ];
    const page = await openBoard(rows);
    assert.deepEqual(rows.map((row) => reviewLines(cardOf(page, `app/${row.ticket}`, row.state === 'needs_human' ? kind : 'card'))), [
      ['Review: 3 comments'], ['Review: 1 comment'], [], [], [], [], ['Review: 2 comments'],
    ]);
    for (const [ticket, words] of [['T-1', 'Review: 3 comments'], ['T-7', 'Review: 2 comments']] as const) {
      const board = await openBoard(rows);
      cardOf(board, `app/${ticket}`, kind).all().find((node) => node.textContent === words)!.click();
      await board.flush();
      assert.equal(board.location.hash, `#app/${ticket}`);
    }
  });
}

// A Stream entry of the last review of iteration it.
const lastReviewEntry = (k: string, it: number, comments: number, error: string | null = null) => ({ k, ts: '2026-11-01T10:06:00.000Z', it, who: 'claude', t: 'last_review', comments, error });
// The entry's line in its round of the Stream (the round is open: the current one).
const streamLine = (page: Page, k: string): FakeElement => page.$('stream').querySelectorAll('li.e').find((node) => node.dataset.k === k)!;

test('Stream (LR5-3): a last review is one line, "Last review: N comments", without its comments; a click brings the panel of its iteration into view and focuses it, else a toast', async () => {
  const page = await openJob(detail(job(), view()), { detail: false }, [lastReviewEntry('4', 1, 2)]);
  const line = streamLine(page, '4');
  const buttons = line.querySelectorAll('button');
  assert.deepEqual(buttons.map((node) => [node.className, node.dataset.lr, node.textContent]), [['line', 'panel:1', 'Last review: 2 comments']]);
  for (const text of ['Rename', 'Why here?', 'Guard null']) {
    assert.equal(line.textContent.includes(text), false, text);
  }
  assert.equal(panel(page).getAttribute('tabindex'), '-1');
  buttons[0]!.click();
  await page.flush();
  assert.deepEqual([panel(page).scrolledIntoView, page.document.activeElement === panel(page), posts(page).length], [1, true, 0]);
  assert.equal(page.$('toast').hidden, true);

  // The panel shows iteration 2's review: the line of iteration 1 gives the toast.
  await emit(page, 'job', detail(job({ iteration: 2 }), view({ iteration: 2 })));
  page.$('stream').querySelector('[data-lr="panel:1"]')!.click();
  await page.flush();
  assert.equal(panel(page).scrolledIntoView, 1);
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent], [false, "The last review's comments are no longer shown: the job moved on."]);

  // No panel at all: the toast too.
  const gone = await openJob(detail(job(), null), { detail: false }, [lastReviewEntry('4', 1, 2)]);
  streamLine(gone, '4').querySelector('button')!.click();
  await gone.flush();
  assert.deepEqual([panel(gone).scrolledIntoView, gone.$('toast-text').textContent], [0, "The last review's comments are no longer shown: the job moved on."]);
});

test('Stream (LR5-3): a failed last review\'s line names the error\'s first line and brings the failed panel of its iteration into view', async () => {
  const error = 'The session ended: no answer in 10 minutes.\nmore detail';
  const page = await openJob(detail(job(), view({ summary: null, comments: [], error, timed_out: true })), { detail: false }, [lastReviewEntry('4', 1, 0, error)]);
  const button = streamLine(page, '4').querySelector('button')!;
  assert.equal(button.textContent, 'Last review failed: The session ended: no answer in 10 minutes.');
  button.click();
  await page.flush();
  assert.deepEqual([panel(page).scrolledIntoView, page.document.activeElement === panel(page), page.$('toast').hidden], [1, true, true]);
});

// The change of iteration 1 as the Changes routes serve it. src/app.ts has 60 lines, 5
// and 55 changed: its unchanged lines 6 to 54 fold to "⋯ 43 unchanged lines". src/other.ts has 3.
const numbered = (count: number, change: Record<number, string> = {}): string => Array.from({ length: count }, (_, at) => change[at + 1] ?? `line ${at + 1}`).join('\n') + '\n';
const changed = (path: string) => ({ path, status: 'modified', additions: 1, deletions: 1, binary: false, unavailable: false });
const SIDES: Record<string, string> = {
  'base|src/app.ts': numbered(60), '1|src/app.ts': numbered(60, { 5: 'five', 55: 'fifty-five' }),
  'base|src/other.ts': numbered(3), '1|src/other.ts': numbered(3, { 2: 'two' }),
};
// held: the paths left pending (the test answers them).
function changesRoute(path: string, held: ReadonlySet<string> = new Set()): unknown {
  if (held.has(path)) {
    return undefined;
  }
  if (path === 'api/jobs/app/T-1/changes') {
    return { base: { ref: 'main', commit: 'a1'.repeat(20) }, iterations: [{ n: 1, ended_at: 'x', truncated: false, base_commit: 'a1'.repeat(20) }] };
  }
  if (path === 'api/jobs/app/T-1/changes?from=base&to=1') {
    return { files: [changed('src/app.ts'), changed('src/other.ts')], more: false };
  }
  const side = /^api\/jobs\/app\/T-1\/file\?at=(\w+)(?:&of=\d+)?&path=(.*)$/.exec(path);
  const text = side === null ? undefined : SIDES[`${side[1]}|${decodeURIComponent(side[2]!)}`];
  return text === undefined ? undefined : { kind: 'text', text };
}
const AT_LINES = [
  comment('C1', 'change', 'src/app.ts', 40, 'Guard null'),
  comment('C2', 'change', 'src/app.ts', 55, 'Rename'),
  comment('C3', 'change', 'src/app.ts', 61, 'Past the end'),
  comment('C4', 'question', 'README.md', 1, 'Not in the change'),
];
const openAtLines = (held?: ReadonlySet<string>): Promise<Page> => openJob(detail(job(), view({ comments: AT_LINES })), { detail: false }, [], (path) => changesRoute(path, held));
const linkOf = (page: Page, id: string): FakeElement => panel(page).querySelectorAll('li.finding').find((item) => item.dataset.id === id)!.querySelector('.pathlink')!;
const dbody = (page: Page): FakeElement => page.$('dbody');
const marked = (page: Page): FakeElement[] => dbody(page).querySelectorAll('.dfile .r.target');
const folds = (page: Page): string[] => dbody(page).querySelectorAll('.fold').map((node) => node.textContent);
const dpath = (page: Page): string => page.$('dtool').querySelector('.dpath')!.textContent;
const treeRow = (page: Page, id: string): FakeElement => page.$('tlist').querySelectorAll('.trow').find((row) => row.dataset.trow === id)!;

async function follow(page: Page, id: string): Promise<void> {
  linkOf(page, id).click();
  await page.flush();
}

test('last review panel (LR6-1): a comment\'s file:line opens Changes at All changes, its file selected, the new side\'s line marked and in view, its unchanged run unfolded, in both layouts', async () => {
  const page = await openAtLines();
  const link = linkOf(page, 'C1');
  assert.deepEqual([link.textContent, link.dataset.cfile, link.dataset.cit, link.dataset.cline, link.getAttribute('title')], ['src/app.ts:40', 'src/app.ts', '', '40', 'Open src/app.ts in Changes at line 40']);
  await follow(page, 'C1');
  assert.deepEqual([page.location.hash, page.$('cxview').value, dpath(page)], ['#app/T-1/changes', 'all', 'src/app.ts']);
  const [row, ...more] = marked(page);
  assert.equal(more.length, 0);
  // Side by side: the new side's number is the row's third cell; the run 6 to 54 is not folded.
  assert.deepEqual([row!.id, (row!.children[2] as FakeElement).textContent, row!.textContent, row!.scrolledIntoView], ['cx-line', '40', '40line 4040line 40', 1]);
  assert.deepEqual(folds(page), []);
  // Side by side, a changed line: its row's third cell, the new side's number.
  page.key('s');
  await follow(page, 'C2');
  assert.deepEqual(marked(page).map((node) => [node.id, (node.children[2] as FakeElement).textContent, node.textContent, node.scrolledIntoView]), [['cx-line', '55', '55line 5555fifty-five', 1]]);
  // Unified: a changed line, its added row marked (its second cell), the run 6 to 54 folded again.
  page.$('dtool').querySelector('[data-mode="uni"]')!.click();
  await page.flush();
  assert.deepEqual([marked(page).length, folds(page)], [0, ['⋯ 43 unchanged lines']]);
  page.key('s');
  await follow(page, 'C2');
  const added = marked(page);
  assert.deepEqual(added.map((node) => [node.className, node.id, (node.children[1] as FakeElement).textContent, node.textContent, node.scrolledIntoView]), [['r add target', 'cx-line', '55', '55+fifty-five', 1]]);
  // An unchanged line in unified: its second cell.
  page.key('s');
  await follow(page, 'C1');
  assert.deepEqual(marked(page).map((node) => [(node.children[1] as FakeElement).textContent, node.textContent]), [['40', '4040line 40']]);
  assert.deepEqual(folds(page), []);
});

test('last review panel (LR6-2): the line is used once: another file, coming back, or the layout switch draws at the top without a mark, the run folded as before', async () => {
  const page = await openAtLines();
  await follow(page, 'C1');
  assert.equal(marked(page).length, 1);
  dbody(page).scrollTop = 500;
  treeRow(page, 'f:src/other.ts').click();
  await page.flush();
  assert.deepEqual([dpath(page), marked(page).length, dbody(page).scrollTop], ['src/other.ts', 0, 0]);
  dbody(page).scrollTop = 500;
  treeRow(page, 'f:src/app.ts').click();
  await page.flush();
  assert.deepEqual([dpath(page), marked(page).length, dbody(page).querySelector('#cx-line'), folds(page), dbody(page).scrollTop], ['src/app.ts', 0, null, ['⋯ 43 unchanged lines'], 0]);
  page.$('dtool').querySelector('[data-mode="uni"]')!.click();
  await page.flush();
  assert.deepEqual([marked(page).length, dbody(page).scrollTop], [0, 0]);

  // Another file chosen while the line's file loads: it is drawn without a mark, and so is the
  // line's file once its sides come.
  const held = new Set(['api/jobs/app/T-1/file?at=base&of=1&path=src%2Fapp.ts', 'api/jobs/app/T-1/file?at=1&path=src%2Fapp.ts']);
  const slow = await openAtLines(held);
  await follow(slow, 'C1');
  assert.deepEqual([dpath(slow), dbody(slow).textContent], ['src/app.ts', 'Loading…']);
  treeRow(slow, 'f:src/other.ts').click();
  await slow.flush();
  assert.deepEqual([dpath(slow), marked(slow).length], ['src/other.ts', 0]);
  for (const request of slow.requests.filter((sent) => held.has(sent.path))) {
    request.respond(200, changesRoute(request.path));
  }
  await slow.flush();
  treeRow(slow, 'f:src/app.ts').click();
  await slow.flush();
  assert.deepEqual([dpath(slow), marked(slow).length, folds(slow)], ['src/app.ts', 0, ['⋯ 43 unchanged lines']]);
});

test('last review panel (LR6-4): a line past the file\'s end selects the file and marks nothing; a path not in the change marks nothing; both at the top', async () => {
  const page = await openAtLines();
  await follow(page, 'C3');
  assert.deepEqual([page.$('cxview').value, dpath(page), marked(page).length, dbody(page).querySelector('#cx-line'), folds(page), dbody(page).scrollTop], ['all', 'src/app.ts', 0, null, ['⋯ 43 unchanged lines'], 0]);
  page.key('s');
  await follow(page, 'C4');
  assert.deepEqual([page.$('cxview').value, dpath(page), marked(page).length, dbody(page).querySelector('#cx-line'), dbody(page).scrollTop], ['all', 'src/app.ts', 0, null, 0]);
});
