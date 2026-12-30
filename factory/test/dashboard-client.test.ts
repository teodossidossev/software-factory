// Behaviour of the job's actions in static/job-page.js, run under node:vm against the fake page of
// test/support/fake-dom.ts: the action matrix per state, the confirmations (cancel, discard, double
// submission), the say draft rules, the outcome texts and what happens when the selection changes
// while a request is out. The job opens as its full page (the URL's #<ws>/<ticket> or its card,
// SF-077) and its actions are the composer's buttons (SF-078), approve the Merge request screen's
// Push branch only (the screen is in job-delivery.js); the board itself is tested in
// dashboard-board-client.test.ts, the job page's header and screens in
// dashboard-job-client.test.ts, its Stream and composer in dashboard-stream-client.test.ts. These
// are script checks, not browser acceptance: the manual steps are in factory/README.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

interface JobShape {
  workspace: string;
  ticket: string;
  state: string;
  mr_attempts?: number;
  iteration?: number;
  updated_at?: string;
  // The prepared branch tip (set for ready_for_human_review and a failed push) and the worktree.
  prepared_commit?: string | null;
  worktree?: string | null;
  error?: { code: string; message: string } | null;
}

// The job as the server sends it: with its stop's row, its actions and their availability (SF-129).
function job(shape: JobShape) {
  const prepared = shape.state === 'ready_for_human_review' || shape.state === 'pushed';
  return served({
    workspace: shape.workspace, ticket: shape.ticket, branch: `${shape.ticket}-demo`, base: 'main', state: shape.state,
    iteration: shape.iteration ?? 1, mr_attempts: shape.mr_attempts ?? 0, updated_at: shape.updated_at ?? '2026-11-01T10:05:00.000Z',
    created_at: '2026-11-01T10:00:00.000Z', error: shape.error ?? null, engine: 'workflow',
    prepared_commit: shape.prepared_commit !== undefined ? shape.prepared_commit : (prepared ? 'a'.repeat(40) : null),
    worktree: shape.worktree !== undefined ? shape.worktree : (prepared ? null : `/wt/${shape.ticket}`),
    files: 0, undeclared: 0, deleted: 0,
  });
}

// The job has its MR text: approve (Push branch only) is the Merge request screen's.
function detail(shape: JobShape) {
  return servedDetail({ job: job(shape), iterations: [], mr: true, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }] });
}

// The MR text as mr-view answers it (src/execution/shared.ts MrView): valid, editable, no problem.
const MR_VIEW = {
  title: 'feat(T-1): Demo', body: '## What\nIt.', factory: { title: 'feat(T-1): Demo', body: '## What\nIt.' }, edited: false, factory_new_at: null, branch: 'T-1-demo', base: 'main',
  branch_editable: true, branch_reason: null, base_editable: true, base_reason: null, problems: [], pushed: false, pushed_at: null, editable: true, readonly_reason: null,
  target: { host: null, repository: null },
  rules: { title: { source: '^feat\\(T-1\\): \\S', flags: 'u', shown: '<type>(T-1): <summary>' }, commit_types: ['feat'], max_header_chars: 72, required_headings: [], exact_headings: false, manual_claim: { source: '^$', flags: '' } },
  commit: null, commit_differs: false, notes: '',
};

// A is the job the user acts on: ready_for_human_review, the branch prepared at Clean.
const A = { workspace: 'app', ticket: 'T-1', state: 'ready_for_human_review', updated_at: '2026-11-01T10:05:00.000Z' };
const B = { workspace: 'app', ticket: 'T-2', state: 'working', updated_at: '2026-11-01T10:04:00.000Z' };

// The page with two jobs, A selected (the most recent) and its detail shown.
// With hold.on, detail GETs stay pending until the test answers them.
async function openPage(states: Record<string, JobShape> = { 'app/T-1': A, 'app/T-2': B }, hold = { on: false }): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: Object.values(states).map(job) };
    }
    if (/^api\/jobs\/[^/]+\/[^/]+\/mr-view$/.test(path)) {
      return MR_VIEW;
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    return match && !hold.on ? detail(states[`${match[1]}/${match[2]}`]!) : undefined;
  });
  // The job in the URL opens as its page, on its Merge request screen (approve's), once the jobs are loaded.
  page.location.hash = '#app/T-1/mr';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: Object.values(states).map(job) });
  stream.emit('job', detail(states['app/T-1']!));
  await page.flush();
  return page;
}

const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
// The outcome line and the line of an unknown outcome, as the User reads them.
const status = (page: Page): string => [page.$('action-status').textContent, page.$('action-doubt').textContent].filter((text) => text !== '').join('\n');
const refreshes = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1');

// A button of the composer by its id: the composer shows only the actions that apply now, so one
// it does not show reads as a hidden and disabled stand-in that no click reaches.
function control(page: Page, id: string): FakeElement {
  const node = page.document.getElementById(id);
  if (node !== null) {
    return node;
  }
  const missing = page.document.createElement('button');
  missing.hidden = true;
  missing.disabled = true;
  return missing;
}
// Why a composer button is off: its title; "not shown" when the composer does not show it.
const reasonOf = (page: Page, id: string): string => {
  const node = page.document.getElementById(id);
  return node === null ? 'not shown' : (node.getAttribute('title') ?? '');
};
const send = (page: Page): void => control(page, 'say-button').click();
// Approve: the Merge request screen's Push branch only (the jobs have no Git host to open a merge
// request on); its button, the screen shown first when another one shows (its tab).
const APPROVE = 'mr-push-button';
function approveOf(page: Page): FakeElement {
  const tab = page.$('jhead').querySelectorAll('button').find((node) => node.dataset.goto === 'mr');
  if (tab !== undefined && page.$('scrMr').hidden) {
    tab.click();
  }
  return control(page, APPROVE);
}
// The key in the job page's header.
const headKey = (page: Page): string => page.$('jhead').querySelector('.crumbs .key')!.textContent;

async function sendDraft(page: Page, text: string): Promise<void> {
  page.$('msg').value = text;
  page.$('msg').dispatch('input');
  send(page);
  await page.flush();
}

function assertControls(page: Page, label: string, approve: boolean, abort: boolean, sendOn: boolean): void {
  assert.deepEqual([!approveOf(page).disabled, !control(page, 'job-abort').disabled, !control(page, 'say-button').disabled], [approve, abort, sendOn], label);
}

// The card of a job on the board: a click opens the job's page.
function jobButton(page: Page, key: string) {
  const all = ['working', 'you', 'landed'].flatMap((column) => page.$(`list-${column}`).all());
  return all.find((element) => element.tagName === 'LI' && element.dataset.open === key)!;
}

async function selectJob(page: Page, key: string): Promise<void> {
  jobButton(page, key).click();
  await page.flush();
}

test('client: the controls follow the state matrix and the pending action', async () => {
  const page = await openPage();
  const pushFailed = { code: 'mr_push_failed', message: 'rejected' };
  const matrix: Array<[string, number, boolean, boolean, boolean, boolean, Partial<JobShape>?]> = [
    // state, mr_attempts, approve on, abort on, message box on, Send on
    ['starting', 0, false, true, false, false],
    ['working', 0, false, true, true, true],
    ['awaiting_review', 0, false, true, false, false],
    ['needs_human', 0, false, true, true, true],
    ['needs_human', 1, false, true, true, true],
    // A failed push: Push again (approve) is off without a prepared branch...
    ['needs_human', 1, false, true, true, false, { error: pushFailed }],
    // ...and on with the branch prepared and the worktree gone.
    ['needs_human', 1, true, true, true, false, { prepared_commit: 'b'.repeat(40), worktree: null, error: pushFailed }],
    ['ready_for_human_review', 0, true, true, true, true],
    ['preparing_mr', 1, false, true, false, false],
    ['pushed', 1, false, false, false, false],
    ['aborted', 0, false, false, false, false],
    ['failed', 0, false, false, false, false],
  ];
  const stream = page.streams.at(-1)!;
  for (const [state, attempts, approve, abort, box, say, extra] of matrix) {
    stream.emit('job', detail({ ...A, state, mr_attempts: attempts, ...(extra ?? {}) }));
    page.$('msg').value = 'draft';
    page.$('msg').dispatch('input');
    const label = `${state}/${attempts}/${JSON.stringify(extra ?? {})}`;
    assert.equal(!approveOf(page).disabled, approve, `approve ${label}`);
    assert.equal(!control(page, 'job-abort').disabled, abort, `abort ${label}`);
    assert.equal(!page.$('msg').disabled, box, `message box ${label}`);
    assert.equal(!control(page, 'say-button').disabled, say, `say button ${label}`);
    // The card of a stop has the field and its Send, and every other state has them below the Stream.
    const inCard = (id: string): boolean => page.document.getElementById('stopblock')?.contains(page.$(id)) === true;
    if (say) {
      assert.deepEqual([inCard('msg'), inCard('say-button')], [state === 'needs_human', state === 'needs_human'], label);
    } else {
      assert.equal(inCard('msg'), false, label);
    }
    // An action off has its reason as its title, or is not shown.
    assert.equal(reasonOf(page, APPROVE) !== '', !approve, label);
    assert.equal(reasonOf(page, 'job-abort') !== '', !abort, label);
    assert.equal(reasonOf(page, 'say-button') !== '', !say, label);
  }
  // Send is off with an empty or blank draft.
  stream.emit('job', detail(A));
  for (const text of ['', '   \n\t']) {
    page.$('msg').value = text;
    page.$('msg').dispatch('input');
    assert.equal(control(page, 'say-button').disabled, true, JSON.stringify(text));
  }
  // The reason names the rule for a failed push without a prepared branch; Send off says why.
  stream.emit('job', detail({ ...A, state: 'needs_human', error: { code: 'mr_push_failed', message: 'rejected' } }));
  assert.equal(reasonOf(page, APPROVE), 'approve pushes a branch prepared at Clean; this job has none yet.');
  stream.emit('job', detail(A));
  page.$('msg').value = '';
  page.$('msg').dispatch('input');
  assert.equal(reasonOf(page, 'say-button'), 'write a message first.');
  // While approve is pending, approve is off with its own reason and abort stays on.
  stream.emit('job', detail(A));
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.equal(approveOf(page).disabled, true);
  assert.match(reasonOf(page, APPROVE), /^the push was requested/);
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.match(status(page), /^Pushing the branch…/);
  assert.equal(page.$('action-status').className, 'status pending');
  // A state change meanwhile keeps the pending rule.
  stream.emit('job', detail({ ...A, state: 'preparing_mr', mr_attempts: 1 }));
  assert.equal(approveOf(page).disabled, true);
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.equal(page.$('msg').disabled, true);
});

test('client: approve and abort need a confirmation that names the job; cancel sends nothing; one request per confirmation', async () => {
  const page = await openPage();
  assert.equal(page.$('confirm').hidden, true);
  approveOf(page).click();
  assert.equal(page.$('confirm').hidden, false);
  assert.equal(page.$('confirm-title').textContent, 'Approve app/T-1?');
  assert.match(page.$('confirm-text').textContent, /Pushes branch T-1-demo to origin.*prepared at Clean, rebased onto main/);
  assert.equal(page.$('discard-label').hidden, true);
  assert.equal(page.$('as-is-label').hidden, false);
  assert.equal(page.$('as-is').checked, false);
  assert.equal(page.$('confirm-ok').textContent, 'Approve: push the branch');
  assert.equal(page.document.activeElement, page.$('confirm-cancel'));
  // Both action buttons are off while the confirmation is open: no retargeting.
  assert.equal(approveOf(page).disabled, true);
  assert.equal(control(page, 'job-abort').disabled, true);
  page.$('confirm-cancel').click();
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(posts(page).length, 0);
  assert.equal(approveOf(page).disabled, false);
  approveOf(page).click();
  page.$('confirm').dispatch('keydown', { key: 'Escape' });
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(posts(page).length, 0);

  approveOf(page).click();
  page.$('confirm-ok').click();
  page.$('confirm-ok').click();
  await page.flush();
  const [request] = posts(page);
  assert.equal(posts(page).length, 1);
  // The push carries the run and the full commit the page shows.
  assert.deepEqual([request!.path, request!.body, request!.headers['content-type']], ['api/jobs/app/T-1/approve', JSON.stringify({ run: '2026-11-01T10:00:00.000Z', commit: 'a'.repeat(40) }), 'application/json']);
  assert.equal(page.$('confirm').hidden, true);
  // A second click while pending opens nothing and sends nothing.
  approveOf(page).click();
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(posts(page).length, 1);

  // Pushed with a link: the link is shown as text, to copy; the detail is refreshed.
  const before = page.requests.length;
  request!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', title: 'feat(T-1): Demo', link: 'https://example.invalid/compare/main...T-1-demo' } });
  await page.flush();
  assert.equal(page.$('action-status').className, 'status ok');
  assert.equal(status(page), 'Pushed T-1-demo. feat(T-1): Demo Merge request: https://example.invalid/compare/main...T-1-demo');
  assert.equal(page.$('action-status').all().length, 0);
  assert.ok(page.requests.slice(before).some((entry) => entry.method === 'GET' && entry.path === 'api/jobs/app/T-1'));
  assert.equal(approveOf(page).disabled, false);

  // Every other outcome is reported as what it is, never as a success; nothing becomes an element.
  const outcomes: Array<[Record<string, unknown>, RegExp, string]> = [
    [{ state: 'pushed', branch: 'T-1-demo', title: 'feat(T-1): Demo' }, /No merge request link: the origin URL could not be parsed\. Open the merge request for branch T-1-demo by hand\./, 'ok'],
    [{ state: 'pushed', branch: 'T-1-demo', title: 't', link: 'javascript:alert(1)' }, /Merge request: javascript:alert\(1\)$/, 'ok'],
    [{ state: 'needs_human', branch: 'T-1-demo', error: { code: 'mr_push_failed', message: 'git push origin T-1-demo failed: rejected.' } }, /^Not pushed: the push failed \(mr_push_failed: git push origin T-1-demo failed: rejected\.\)\. Fix it, then approve again\./, 'error'],
    [{ state: 'aborted', branch: 'T-1-demo' }, /^Not pushed: the state is Aborted\./, 'warn'],
  ];
  for (const [result, expected, level] of outcomes) {
    approveOf(page).click();
    page.$('confirm-ok').click();
    await page.flush();
    posts(page).at(-1)!.respond(200, { ok: true, result });
    await page.flush();
    assert.match(status(page), expected);
    assert.equal(page.$('action-status').className, `status ${level}`);
    assert.equal(page.$('action-status').all().length, 0, JSON.stringify(result));
  }
  // A refusal shows its code and message; a network failure says the outcome is unknown.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page).at(-1)!.respond(409, { ok: false, error: { code: 'turn_running', message: 'A turn of the Implementer is running; wait for it to end.' } });
  await page.flush();
  assert.equal(status(page), 'turn_running: A turn of the Implementer is running; wait for it to end.');
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page).at(-1)!.fail();
  await page.flush();
  assert.match(status(page), /^The request failed \(Failed to fetch\)\. Its outcome is unknown: it may have taken effect\. The state shown is current/);
  // The state is read again (the Merge request screen then reads its text as well).
  assert.equal(page.requests.filter((request) => !request.path.endsWith('/mr-view')).at(-1)!.path, 'api/jobs/app/T-1');
  // An answer that is not the factory's JSON (a rotated token's empty 404) is a definite refusal.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page).at(-1)!.respond(404, '');
  await page.flush();
  assert.match(status(page), /^http_404: The factory answered HTTP 404 without a result; nothing was done\./);
});

test('client: abort keeps the files unless discard is explicitly checked; the choice resets on every confirmation', async () => {
  const page = await openPage();
  // Job ▾'s Stop… (the job is not at a stop).
  control(page, 'job-abort').click();
  assert.equal(page.$('confirm-title').textContent, 'Stop app/T-1?');
  assert.match(page.$('confirm-text').textContent, /branch T-1-demo.*The branch and its worktree stay as they are\./);
  assert.equal(page.$('as-is-label').hidden, true);
  assert.equal(page.$('discard-label').hidden, false);
  assert.equal(page.$('discard').checked, false);
  assert.equal(page.$('confirm-ok').textContent, 'Stop, keep the worktree');
  page.$('discard').checked = true;
  page.$('discard').dispatch('change');
  assert.equal(page.$('confirm-ok').textContent, 'Stop and discard the branch');
  assert.equal(page.$('confirm-ok').className, 'btn small danger');
  page.$('confirm-cancel').click();
  assert.equal(posts(page).length, 0);

  // Opened again: unchecked; the plain abort sends discard false.
  control(page, 'job-abort').click();
  assert.equal(page.$('discard').checked, false);
  assert.equal(page.$('confirm-ok').className, 'btn small danger');
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual([posts(page)[0]!.path, posts(page)[0]!.body], ['api/jobs/app/T-1/abort', '{"discard":false}']);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: false } });
  await page.flush();
  assert.equal(status(page), 'Aborted; the branch T-1-demo stays.');

  // The explicit discard sends true; its outcomes.
  page.streams.at(-1)!.emit('job', detail(A));
  control(page, 'job-abort').click();
  page.$('discard').checked = true;
  page.$('discard').dispatch('change');
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page)[1]!.body, '{"discard":true}');
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: true } });
  await page.flush();
  assert.equal(status(page), 'Aborted; the branch T-1-demo, its worktree and its changes were removed.');
  page.streams.at(-1)!.emit('job', detail(A));
  control(page, 'job-abort').click();
  page.$('discard').checked = true;
  page.$('confirm-ok').click();
  await page.flush();
  posts(page)[2]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: false, error: { code: 'discard_failed', message: 'git branch -D T-1-demo failed: not found. The work checkout needs a look.' } } });
  await page.flush();
  assert.match(status(page), /^The ticket ended \(state Aborted\), but discard failed: discard_failed: git branch -D T-1-demo failed: not found\. The work checkout needs a look\. The discard may be partial: look at the branch T-1-demo and the worktree by hand/);
  assert.doesNotMatch(status(page), /were removed|were not removed/);
  assert.equal(page.$('action-status').className, 'status error');
  // A refusal of discard keeps the job and the draft choice visible as an error.
  page.streams.at(-1)!.emit('job', detail(A));
  control(page, 'job-abort').click();
  page.$('discard').checked = true;
  page.$('confirm-ok').click();
  await page.flush();
  posts(page)[3]!.respond(409, { ok: false, error: { code: 'rebase_in_progress', message: 'A rebase or a Git lock is in progress.' } });
  await page.flush();
  assert.equal(status(page), 'rebase_in_progress: A rebase or a Git lock is in progress.');
});

test('client: say sends the exact draft once per submission, keeps it on errors, clears only what was sent', async () => {
  const page = await openPage();
  const input = page.$('msg');
  const message = 'Please  keep "quotes",\nnew lines — ünïcödé 🚀 ';
  input.value = message;
  input.dispatch('input');
  assert.equal(control(page, 'say-button').disabled, false);
  send(page);
  send(page);
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual([posts(page)[0]!.path, JSON.parse(posts(page)[0]!.body!)], ['api/jobs/app/T-1/say', { message }]);
  assert.equal(control(page, 'say-button').disabled, true);
  assert.match(reasonOf(page, 'say-button'), /the message is being sent/);
  assert.equal(input.disabled, false);
  // Edited while the request is out: the acknowledgement must not wipe the edit.
  input.value = `${message}and more`;
  input.dispatch('input');
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working', queued: true } });
  await page.flush();
  assert.match(status(page), /^Queued: the message runs after the current turn ends \(state Working\); it has not run yet\./);
  assert.equal(input.value, `${message}and more`);
  assert.equal(control(page, 'say-button').disabled, false);

  // Sent unchanged: cleared on acknowledgement.
  send(page);
  await page.flush();
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  assert.equal(status(page), 'Sent: the Implementer is working on it (state Working).');
  assert.equal(input.value, '');
  assert.equal(control(page, 'say-button').disabled, true);

  // A refusal and a network failure keep the draft.
  input.value = 'again';
  input.dispatch('input');
  send(page);
  await page.flush();
  posts(page)[2]!.respond(400, { ok: false, error: { code: 'invalid_content', message: 'The message must be non-empty text.' } });
  await page.flush();
  assert.equal(status(page), 'invalid_content: The message must be non-empty text.');
  assert.equal(input.value, 'again');
  send(page);
  await page.flush();
  posts(page)[3]!.fail();
  await page.flush();
  assert.match(status(page), /outcome is unknown/);
  assert.equal(input.value, 'again');
  // A blank draft is never sent.
  input.value = '  \n';
  input.dispatch('input');
  send(page);
  await page.flush();
  assert.equal(posts(page).length, 4);
  // A state that refuses say disables the input but the draft survives for later.
  input.value = 'later';
  input.dispatch('input');
  page.streams.at(-1)!.emit('job', detail({ ...A, state: 'preparing_mr', mr_attempts: 1 }));
  assert.equal(input.disabled, true);
  page.streams.at(-1)!.emit('job', detail(A));
  assert.equal(input.value, 'later');
  assert.equal(input.disabled, false);
});

test('client: switching jobs keeps drafts and outcomes per job, closes a confirmation and ignores late results and details', async () => {
  const page = await openPage();
  const input = page.$('msg');
  input.value = 'for T-1';
  input.dispatch('input');
  control(page, 'job-abort').click();
  assert.equal(page.$('confirm').hidden, false);

  // Select B: the confirmation closes with no request, the controls go off until B's detail
  // arrives, the draft shown is B's (none).
  await selectJob(page, 'app/T-2');
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(posts(page).length, 0);
  assert.equal(input.value, '');
  assert.equal(approveOf(page).disabled, true);
  assert.equal(control(page, 'job-abort').disabled, true);
  assert.equal(input.disabled, true);
  assert.deepEqual([page.$('acts').children.length, page.$('composer-sentence').textContent], [0, 'Loading the ticket…']);
  const streamB = page.streams.at(-1)!;
  assert.ok(streamB.url.includes('job=app%2FT-2'));
  streamB.emit('job', detail(B));
  assert.equal(headKey(page), 'T-2');
  assert.equal(approveOf(page).disabled, true);
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.equal(input.disabled, false);
  // A late detail on A's old stream changes nothing.
  page.streams[0]!.emit('job', detail({ ...A, state: 'pushed' }));
  assert.equal(headKey(page), 'T-2');
  assert.equal(control(page, 'job-abort').disabled, false);

  // Confirm abort on B, switch to A before confirming: nothing is sent.
  control(page, 'job-abort').click();
  assert.equal(page.$('confirm-title').textContent, 'Stop app/T-2?');
  await selectJob(page, 'app/T-1');
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(input.value, 'for T-1');
  page.streams.at(-1)!.emit('job', detail(A));

  // Send for A, switch to B while it is out: the answer goes to A only.
  send(page);
  await page.flush();
  assert.equal(posts(page).length, 1);
  await selectJob(page, 'app/T-2');
  page.streams.at(-1)!.emit('job', detail(B));
  input.value = 'for T-2';
  input.dispatch('input');
  assert.equal(status(page), '');
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working', queued: true } });
  await page.flush();
  assert.equal(status(page), '');
  assert.equal(input.value, 'for T-2');
  assert.equal(headKey(page), 'T-2');
  // A's say was acknowledged, so A's draft is gone and A's outcome is shown when A comes back.
  await selectJob(page, 'app/T-1');
  assert.equal(input.value, '');
  assert.match(status(page), /^Queued:/);
  page.streams.at(-1)!.emit('job', detail(A));
  assert.equal(control(page, 'say-button').disabled, true);

  // An approve for A answered after switching to B leaves B's controls and status alone.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  await selectJob(page, 'app/T-2');
  page.streams.at(-1)!.emit('job', detail(B));
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'needs_human', branch: 'T-1-demo', error: { code: 'mr_push_failed', message: 'rejected' } } });
  await page.flush();
  assert.equal(status(page), '');
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.equal(approveOf(page).disabled, true);
  await selectJob(page, 'app/T-1');
  assert.match(status(page), /^Not pushed: the push failed \(mr_push_failed: rejected\)/);
  // The refresh after the answer was for A; it never rendered into B.
  assert.ok(page.requests.some((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1'));
});

test('client: an action answer that cannot be read is an unknown outcome, not a refusal; only a 4xx without JSON is definite', async () => {
  const hold = { on: false };
  const page = await openPage(undefined, hold);
  const input = page.$('msg');
  // HTTP 200 headers, then the body is cut: the message may have been delivered.
  await sendDraft(page, 'exactly once');
  posts(page)[0]!.failBody(200);
  await page.flush();
  assert.match(status(page), /outcome is unknown/);
  assert.doesNotMatch(status(page), /nothing was done|Sending/);
  assert.equal(input.value, 'exactly once');
  assert.equal(refreshes(page).length, 1);
  assert.equal(posts(page).length, 1);

  // The same for a truncated or foreign 2xx, an empty 5xx and an internal failure.
  const unknown: Array<(request: FetchRequest) => void> = [
    (request) => request.respond(200, '{"ok":tr'),
    (request) => request.respond(200, { ok: false }),
    (request) => request.respond(200, { ok: true }),
    (request) => request.respond(500, ''),
    (request) => request.respond(500, { ok: false, error: { code: 'internal_error', message: 'The request failed inside the factory.' } }),
  ];
  for (const [index, answer] of unknown.entries()) {
    send(page);
    await page.flush();
    answer(posts(page)[index + 1]!);
    await page.flush();
    assert.match(status(page), /outcome is unknown/, String(index));
    assert.equal(input.value, 'exactly once', String(index));
  }
  assert.equal(posts(page).length, 6);

  // A 4xx is definite, even with an empty or an unreadable body; the draft stays and no hold.
  hold.on = true;
  const definite = [
    (request: FetchRequest) => request.respond(404, ''),
    (request: FetchRequest) => request.failBody(409),
    (request: FetchRequest) => request.respond(500, { ok: false, error: { code: 'fetch_failed', message: 'nothing was done: git fetch failed.' } }),
  ];
  for (const answer of definite) {
    send(page);
    await page.flush();
    answer(posts(page).at(-1)!);
    await page.flush();
    assert.match(status(page), /nothing was done/);
    assert.equal(input.value, 'exactly once');
    assert.equal(control(page, 'say-button').disabled, false);
  }
});

test('client: after an unknown outcome the controls wait for a current state; a failed refresh stays visible and resolves by hand or by the stream', async () => {
  const hold = { on: true };
  const page = await openPage(undefined, hold);
  const stream = page.streams.at(-1)!;
  assertControls(page, 'before', true, true, false);
  await sendDraft(page, 'once');
  posts(page)[0]!.fail();
  await page.flush();

  // The refresh is out: nothing can be sent or opened, the draft stays.
  assert.equal(refreshes(page).length, 1);
  assertControls(page, 'refreshing', false, false, false);
  send(page);
  approveOf(page).click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(page.$('msg').value, 'once');
  // Job ▾ leaves Stop… out and says why on its toggle.
  assert.equal(reasonOf(page, 'job-abort'), 'not shown');
  assert.match(page.$('jhead').querySelector('[data-jobmenu]')!.getAttribute('title') ?? '', /outcome is unknown/);
  // The stream alone does not resolve it: a queued message changes no state.
  stream.emit('job', detail(A));
  assertControls(page, 'stream while refreshing', false, false, false);

  // The refresh fails: it says so, the controls stay off, and a button offers the read again.
  refreshes(page)[0]!.fail();
  await page.flush();
  assert.match(status(page), /current state could not be loaded/);
  assertControls(page, 'refresh failed', false, false, false);
  assert.equal(page.$('refresh-button').hidden, false);

  // Isolation: the other job's controls are its own; coming back keeps the unresolved state.
  await selectJob(page, 'app/T-2');
  assert.equal(page.$('refresh-button').hidden, true);
  page.streams.at(-1)!.emit('job', detail(B));
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.equal(status(page), '');
  await selectJob(page, 'app/T-1');
  assert.equal(page.$('refresh-button').hidden, false);
  assert.match(status(page), /current state could not be loaded/);

  // The stream's job event (a reconnect sends one) tries the read again; it fails too.
  const live = page.streams.at(-1)!;
  live.emit('job', detail(A));
  await page.flush();
  assert.equal(refreshes(page).length, 2);
  assertControls(page, 'retrying', false, false, false);
  refreshes(page)[1]!.respond(503, '');
  await page.flush();
  assertControls(page, 'failed again', false, false, false);

  // Two quick clicks are one read.
  page.$('refresh-button').click();
  page.$('refresh-button').click();
  await page.flush();
  assert.equal(refreshes(page).length, 3);
  refreshes(page)[2]!.fail();
  await page.flush();

  // By hand: the read succeeds, the current state decides, the draft is still there, nothing was replayed.
  page.$('refresh-button').click();
  await page.flush();
  assert.equal(refreshes(page).length, 4);
  assert.equal(page.$('refresh-button').hidden, true);
  refreshes(page)[3]!.respond(200, detail({ ...A, state: 'working' }));
  await page.flush();
  // The message row of a job at work: the field alone, which can be written in again.
  assert.deepEqual([page.$('composer-sentence').hidden, page.$('composer').classList.contains('one-line'), page.$('msg').hidden, page.$('msg').disabled], [true, true, false, false]);
  assertControls(page, 'resolved', false, true, true);
  assert.match(status(page), /outcome is unknown.*state shown is current/s);
  assert.equal(page.$('msg').value, 'once');
  assert.equal(posts(page).length, 1);
  // A deliberate send is possible again.
  send(page);
  await page.flush();
  assert.equal(posts(page).length, 2);
});

test('client: an unknown outcome keeps abort for a known preparation, closes a stale confirmation, and only a refresh started after it resolves it', async () => {
  const hold = { on: true };
  const page = await openPage(undefined, hold);
  const stream = page.streams.at(-1)!;

  // A plain refresh is out when the unknown outcome arrives; its late answer proves nothing.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page)[0]!.respond(409, { ok: false, error: { code: 'turn_running', message: 'busy' } });
  await page.flush();
  assert.equal(refreshes(page).length, 1);
  await sendDraft(page, 'x');
  control(page, 'job-abort').click();
  assert.equal(page.$('confirm').hidden, false);
  posts(page)[1]!.fail();
  await page.flush();
  // The open confirmation goes with the certainty it was opened on.
  assert.equal(page.$('confirm').hidden, true);
  assert.equal(refreshes(page).length, 2);
  refreshes(page)[0]!.respond(200, detail(A));
  await page.flush();
  assertControls(page, 'stale refresh', false, false, false);
  refreshes(page)[1]!.respond(200, detail(A));
  await page.flush();
  assertControls(page, 'own refresh', true, true, true);

  // An approve is out and a say fails: approve stays pending, abort stays on, an open abort
  // confirmation stays, and it can be sent.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  send(page);
  await page.flush();
  control(page, 'job-abort').click();
  const approve = posts(page)[2]!;
  posts(page)[3]!.fail();
  await page.flush();
  assert.equal(page.$('confirm').hidden, false);
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page)[4]!.body, '{"discard":false}');
  posts(page)[4]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: false } });
  approve.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo' } });
  await page.flush();
  // The definite answer and the unknown outcome are both shown, before and after the refresh.
  assert.match(status(page), /^Not pushed: the state is Aborted[^]*outcome is unknown: the state is being refreshed/);
  for (const request of refreshes(page)) {
    request.respond(200, detail({ ...A, state: 'aborted' }));
  }
  await page.flush();
  assert.match(status(page), /^Not pushed: the state is Aborted[^]*outcome is unknown: it may have taken effect/);

  // A lost approve request with the preparation visible on the stream: abort stays reachable.
  stream.emit('job', detail(A));
  await page.flush();
  for (const request of refreshes(page)) {
    request.respond(200, detail(A));
  }
  await page.flush();
  const before = refreshes(page).length;
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page).at(-1)!.fail();
  await page.flush();
  assert.equal(refreshes(page).length, before + 1);
  assertControls(page, 'approve lost', false, false, false);
  stream.emit('job', detail({ ...A, state: 'preparing_mr', mr_attempts: 1 }));
  assert.equal(control(page, 'job-abort').disabled, false);
  assert.equal(approveOf(page).disabled, true);
});

test('client: the hold has no way around it: an open confirmation closes when it stops being allowed, a later unknown outcome keeps it, a hung read ends', async () => {
  const hold = { on: true };
  const page = await openPage(undefined, hold);
  // Approve out, abort confirmation open, a say fails: abort is kept for the preparation...
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  await sendDraft(page, 'x');
  control(page, 'job-abort').click();
  posts(page)[1]!.fail();
  await page.flush();
  assert.equal(page.$('confirm').hidden, false);
  // ...until the approve ends definitely: the confirmation goes, nothing can be sent through it.
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'needs_human', branch: 'T-1-demo', error: { code: 'mr_dirty', message: 'dirty' } } });
  await page.flush();
  assert.equal(page.$('confirm').hidden, true);
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page).length, 2);
  for (const request of refreshes(page)) {
    request.respond(200, detail(A));
  }
  await page.flush();

  // A later unknown outcome overtakes the read of an earlier one.
  approveOf(page).click();
  page.$('confirm-ok').click();
  await page.flush();
  send(page);
  await page.flush();
  posts(page)[3]!.fail();
  await page.flush();
  control(page, 'job-abort').click();
  page.$('confirm-ok').click();
  await page.flush();
  posts(page)[4]!.fail();
  await page.flush();
  const [overtaken, current] = refreshes(page).slice(-2);
  overtaken!.respond(200, detail(A));
  await page.flush();
  assert.equal(control(page, 'say-button').disabled, true);
  assert.match(reasonOf(page, 'say-button'), /outcome is unknown/);
  current!.respond(200, detail(A));
  await page.flush();
  assert.equal(control(page, 'say-button').disabled, false);
});

test('client: a read that never answers becomes a failed refresh; the warning stays until the next action, whatever is answered meanwhile', async () => {
  const hold = { on: true };
  const page = await openPage(undefined, hold);
  await sendDraft(page, 'x');
  posts(page)[0]!.fail();
  await page.flush();
  assert.equal(page.$('refresh-button').hidden, true);
  const timer = page.timers.find((entry) => entry.ms === 10000 && !entry.cleared)!;
  timer.fire();
  await page.flush();
  assert.match(status(page), /current state could not be loaded \(no answer in time\)/);
  assert.equal(page.$('refresh-button').hidden, false);
  assertControls(page, 'timed out', false, false, false);
  // The late answer of that read changes nothing; the button's read works.
  refreshes(page)[0]!.respond(200, detail(A));
  await page.flush();
  assertControls(page, 'late answer', false, false, false);
  page.$('refresh-button').click();
  await page.flush();
  refreshes(page)[1]!.respond(200, detail(A));
  await page.flush();
  assert.equal(page.timers.filter((entry) => entry.ms === 10000 && !entry.cleared).length, 0);

  // The warning of the lifted hold stays; a new deliberate action starts clean.
  assert.match(status(page), /outcome is unknown/);
  control(page, 'job-abort').click();
  page.$('discard').checked = true;
  page.$('confirm-ok').click();
  await page.flush();
  assert.doesNotMatch(status(page), /outcome is unknown/);
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: false, error: { code: 'discard_failed', message: 'failed.' } } });
  await page.flush();
  assert.match(status(page), /discard failed/);
});

const reviewPosts = (page: Page): FetchRequest[] => posts(page).filter((request) => request.path.endsWith('/review'));

test('client: Retry review shows only in needs_human after a failed review; one request at a time; the outcome or the refusal as text', async () => {
  const page = await openPage();
  const stream = page.streams.at(-1)!;
  const button = (): FakeElement => control(page, 'review-button');
  const stuck = (code: string | null) => detail({ ...A, state: 'needs_human', error: code === null ? null : { code, message: `The ${code} message.` } });
  // Hidden in every other state, and for needs_human with another cause.
  assert.equal(button().hidden, true);
  for (const shown of [stuck(null), stuck('iteration_limit'), detail({ ...A, state: 'awaiting_review' })]) {
    stream.emit('job', shown);
    assert.equal(button().hidden, true, JSON.stringify(shown.job.error));
  }
  stream.emit('job', stuck('review_failed'));
  assert.deepEqual([button().hidden, button().disabled, page.$('stopblock').contains(button()), button().textContent], [false, false, true, 'Try again']);
  assert.equal(reasonOf(page, 'review-button'), '');
  // Words that were typed at the stop are not sent with it.
  page.$('msg').value = 'Look at a.ts.';
  page.$('msg').dispatch('input');

  button().click();
  await page.flush();
  const sent = reviewPosts(page)[0]!;
  assert.deepEqual([sent.path, sent.body, sent.headers['content-type']], ['api/jobs/app/T-1/review', '{}', 'application/json']);
  assert.equal(page.$('action-status').textContent, 'Restarting the review…');
  assert.equal(button().disabled, true);
  assert.equal(reasonOf(page, 'review-button'), 'the review is being restarted.');
  button().click();
  await page.flush();
  assert.equal(reviewPosts(page).length, 1);
  sent.respond(200, { ok: true, result: { state: 'awaiting_review', iteration: 1 } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'The review of round 1 runs again (state In review).');
  assert.deepEqual([page.$('action-status').className, page.$('msg').value], ['status ok', 'Look at a.ts.']);
  stream.emit('job', detail({ ...A, state: 'awaiting_review' }));
  assert.equal(button().hidden, true);

  // A refusal is shown as it comes.
  stream.emit('job', stuck('review_failed'));
  button().click();
  await page.flush();
  reviewPosts(page)[1]!.respond(409, { ok: false, error: { code: 'review_off', message: 'The Claude review is off (SF_REVIEW=off); nothing would review the iteration.' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'review_off: The Claude review is off (SF_REVIEW=off); nothing would review the iteration.');
  assert.equal(page.$('action-status').className, 'status error');
  // Nothing holds the button after a definite answer (the fake's refreshed detail is another state).
  stream.emit('job', stuck('review_failed'));
  assert.deepEqual([button().hidden, button().disabled], [false, false]);
  assert.equal(reviewPosts(page).length, 2);
});

test('client: the outcome of an action says the state in the words of the head; a job that waits again says Answer or Decide only when the answer names its stop', async () => {
  const page = await openPage();
  const stopped = detail({ ...A, state: 'needs_human', error: { code: 'review_failed', message: 'The review failed.' } });
  const saidAfter = async (result: Record<string, unknown>): Promise<string> => {
    page.streams.at(-1)!.emit('job', stopped);
    control(page, 'review-button').click();
    await page.flush();
    reviewPosts(page).at(-1)!.respond(200, { ok: true, result: { iteration: 1, ...result } });
    await page.flush();
    return page.$('action-status').textContent;
  };
  const again = (state: string): string => `The review of round 1 runs again (state ${state}).`;
  const stop = (code: string): Record<string, unknown> => ({ state: 'needs_human', error: { code, message: 'Question for you' } });
  for (const [result, state] of [
    [{ state: 'needs_human' }, 'Waiting for you'], [stop('escalated'), 'Decide'], [stop('gate_failed'), 'Decide'],
    [stop('workflow_question'), 'Answer'], [stop('workflow_edge_question'), 'Answer'], [stop('implementer_question'), 'Answer'],
    [{ state: 'ready_for_human_review' }, 'Review'], [{ state: 'handed_over' }, 'In your checkout'], [{ state: 'completed' }, 'Results'], [{ state: 'preparing_mr' }, 'Writing the MR'],
  ] as const) {
    assert.equal(await saidAfter(result), again(state), JSON.stringify(result));
  }
});
