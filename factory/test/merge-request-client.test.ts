// The Merge request screen (web/job-delivery.ts, its draft in web/job-screens.ts) and the archived
// run's page, run under node:vm against the fake page of test/support/fake-dom.ts: the composer and
// the cards lead to the screen; there the text with its live checks, Save and "Use the factory's
// text"; "Before you push"; the one main action (Open merge request, or Push branch only without a
// Git host) confirmed on the screen after a successful save, Push it as it is, the hand-over to the
// IDE; a pushed job's merge request read at once and every 30 seconds, Merge… and the Archive after
// it; an automatic landing's read-only text and rail; an archived run's page, with its messages after
// the merge (web/landing-messages.ts). Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST_ROUTES, type RouteName } from '../src/dashboard-routes.js';
import { mrTextProblem } from '../src/mr.js';
import { DEFAULT_MR_FORM, type MrForm, shownTitle, titleRule } from '../src/mr-form.js';
import { COMMIT_TYPES, MANUAL_CLAIM, MAX_HEADER_CHARS, MR_REQUIRED_HEADINGS } from '../src/rules.js';
import { served } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
const URL_1 = 'https://github.com/acme/app/pull/1';
const GITHUB = { host: 'github', reason: null };
const RUN = '2026-11-01T10:00:00.000Z';

// The job as the server sends it, with its actions and their availability.
function job(ticket: string, state: string, extra: Record<string, unknown> = {}) {
  const prepared = state === 'ready_for_human_review' || state === 'pushed' || state === 'handed_over';
  return served({
    workspace: 'app', ticket, branch: `${ticket}-demo`, base: 'main', state, iteration: 2, mr_attempts: 1,
    updated_at: new Date(Date.now() - 4 * 60000).toISOString(), created_at: RUN, error: null,
    prepared_commit: prepared ? 'a'.repeat(40) : null, worktree: prepared ? null : `/wt/${ticket}`, fixes: 0, gate_fixes: 0, gate_tokens: 0,
    files: 3, undeclared: 0, deleted: 0, title: `Title of ${ticket}`, cost_usd: null, review: 'clean', review_ended_at: null, gate: null,
    mr: null as Record<string, unknown> | null, mr_host: GITHUB as { host: string | null; reason: string | null }, ...extra,
  });
}
type Job = ReturnType<typeof job>;

const CONFIRM_ACTIONS = (Object.keys(POST_ROUTES) as RouteName[]).filter((name) => POST_ROUTES[name].confirm === true);
// A push's body: the approval the page sends (the job's run and the prepared commit it shows), then the push's own fields.
const pushBody = (extra: Record<string, unknown> = {}, commit = 'a'.repeat(40)): string => JSON.stringify({ run: RUN, commit, ...extra });

const TITLE = 'feat(T-1): Change the README';
const BODY = [
  '## What', 'Changes the README.', '## Why', 'Readers ask for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
  '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', '- npm test: passed', '- Not checked: by hand, open the page (the user)',
  '## Checklist', '- [x] Branch name', '- [ ] Tests',
].join('\n');
// The rules.title of mr-view for a form of the title, and the rules of the factory's form.
const titleOf = (form: string): Record<string, string> => {
  const { source, flags } = titleRule(form, 'T-1');
  return { source, flags, shown: shownTitle(form, 'T-1') };
};
const RULES = {
  title: titleOf(DEFAULT_MR_FORM.title), commit_types: COMMIT_TYPES, max_header_chars: MAX_HEADER_CHARS, required_headings: MR_REQUIRED_HEADINGS, exact_headings: false,
  manual_claim: { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags },
};
const PASSED_AT = '2026-11-05T09:41:00.000Z';
const hhmm = (ts: string): string => `${String(new Date(ts).getHours()).padStart(2, '0')}:${String(new Date(ts).getMinutes()).padStart(2, '0')}`;

function mrView(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: TITLE, body: BODY, factory: { title: TITLE, body: BODY }, edited: false, edited_at: null, factory_new_at: null, branch: 'T-1-demo', base: 'main',
    branch_editable: true, branch_reason: null, base_editable: true, base_reason: null, problems: [], pushed: false, pushed_at: null, editable: true, readonly_reason: null,
    target: { host: 'github', repository: 'acme/app' }, rules: RULES, commit: { title: TITLE, body: BODY }, commit_differs: false, push_commit: 'a'.repeat(40), notes: '', ...extra,
  };
}
const PUSHED_VIEW = mrView({ pushed: true, pushed_at: PASSED_AT, editable: false, readonly_reason: 'Pushed: the MR text is read-only now.', branch_editable: false, branch_reason: 'Fixed after the first push.', base_editable: false, base_reason: 'Fixed after the first push.' });

const ITERATIONS = [
  { number: 1, review: { reviewer: 'claude', verdict: 'fix', items: [] }, gate: null, gate_override: null },
  { number: 2, review: { reviewer: 'claude', verdict: 'clean', items: [] }, gate: { reviewer: 'codex', verdict: 'clean', items: [] }, gate_override: null },
];

// A delivery (src/dashboard-delivery.ts DeliveryView): manual, the tests passed at PASSED_AT.
function delivery(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { auto_land: false, update_pending: false, merged_outside_factory: false, mode: 'manual', reason: null, test_passed_at: PASSED_AT, conflict_files: [], steps: [], evidence: { tests: 'passed', e2e: 'not_required' }, ...extra };
}

interface MrPage {
  page: Page;
  // What the next GET of mr-view answers.
  set(view: Record<string, unknown>): void;
  // The prepared commit the next read of the job answers (a save or a reset rewrote it).
  commit(oid: string): void;
}

// The job's page on hash (its Merge request screen by default), its detail from the stream and from
// api/jobs/app/T-1, mr-view answered from set(); remote: what api/jobs says of the page's port.
async function openMr(row: Job, view: Record<string, unknown>, options: { hash?: string; extra?: Record<string, unknown>; remote?: boolean; confirmActions?: readonly string[] } = {}): Promise<MrPage> {
  let current = view;
  const shown = { job: row, iterations: ITERATIONS, mr: true, mr_title: TITLE, gate: true, history: [], ledger: [], confirm_actions: options.confirmActions ?? CONFIRM_ACTIONS, delivery: delivery(), ...options.extra };
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [row], ...(options.remote !== undefined ? { remote: options.remote } : {}) };
    }
    if (path === 'api/jobs/app/T-1') {
      return shown;
    }
    return path === 'api/jobs/app/T-1/mr-view' ? current : undefined;
  });
  page.location.hash = options.hash ?? '#app/T-1/mr';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [row], ...(options.remote !== undefined ? { remote: options.remote } : {}) });
  stream.emit('workspaces', { workspaces: [] });
  stream.emit('tickets', { tickets: [], archived: [] });
  stream.emit('job', shown);
  await page.flush();
  return { page, set: (next) => { current = next; }, commit: (oid) => { shown.job = { ...row, prepared_commit: oid }; } };
}

const posts = (page: Page, action: string): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/jobs/app/T-1/${action}`);
const gets = (page: Page, path: string): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === path);
const bad = (page: Page, field: string): string => page.$('scrMr').querySelector(`[data-err="${field}"]`)!.textContent;
const hintOf = (page: Page, id: string): string => (page.$(id).parentNode as FakeElement).querySelector('.hint')!.textContent;
const saveTexts = (page: Page): string[] => (page.$('mrSaveRow').querySelector('.mr-feedback')!.children as FakeElement[]).map((node) => node.textContent);
const saveButton = (page: Page, label: string): FakeElement | undefined => page.$('mrSaveRow').all().find((node) => node.tagName === 'BUTTON' && node.textContent === label);
// The actions' card: each action block as [label, disabled, its hint, why it is off].
const actions = (page: Page): Array<[string, boolean, string, string]> => page.$('mrActions').querySelectorAll('.mr-act').map((block) => {
  const node = block.querySelector('button')!;
  return [node.textContent, node.disabled, block.querySelector('.hint')?.textContent ?? '', block.querySelector('.mr-off')?.textContent ?? ''];
});
const action = (page: Page, label: string): FakeElement => page.$('mrActions').querySelectorAll('.mr-act button').find((node) => node.textContent === label)!;
const confirmInSlot = (page: Page): boolean => page.$('confirm').parentNode === page.$('mrConfirmSlot') && page.$('confirm').hidden === false;
// The commit a push of the actions' card approves, beside it: its tag's text (12 hex digits) and title (the full OID).
const commitTag = (page: Page): [string, string | null] => {
  const tag = page.$('mrActions').querySelector('.mr-act .approved-commit')!;
  return [tag.textContent, tag.getAttribute('title')];
};
function type(page: Page, id: string, value: string): void {
  const node = page.$(id);
  node.focus();
  node.value = value;
  node.dispatch('input');
}

test('mr client: the composer of a pushed job and the cards lead to the Merge request screen and post nothing', async () => {
  const { page } = await openMr(job('T-1', 'pushed'), PUSHED_VIEW, { hash: '#app/T-1' });
  assert.deepEqual((page.$('acts').children as FakeElement[]).map((node) => [node.textContent, node.dataset.goto]), [['View merge request', 'mr']]);
  assert.equal(page.$('job-archive').textContent, 'Archive…');
  page.$('mr-screen-button').click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('scrMr').hidden], ['#app/T-1/mr', false]);
  // The screen reads the merge request at once (no record yet: the branch is looked up); nothing else is posted.
  assert.deepEqual(page.requests.filter((request) => request.method === 'POST').map((request) => request.path), ['api/jobs/app/T-1/mr-status']);
});

test('mr screen: a pushed job without a merge request opens one without pushing again: confirmed on the screen, Cancel sends nothing, one POST, the outcome by the actions', async () => {
  const { page } = await openMr(job('T-1', 'pushed'), PUSHED_VIEW);
  assert.deepEqual(actions(page)[0], ['Open merge request', false, 'The branch is pushed; this opens the merge request into main without pushing it again.', '']);
  assert.deepEqual(actions(page).map((row) => row[0]), ['Open merge request', 'Refresh MR status', 'Archive as merged…']);
  // Nothing is pushed any more: no commit beside it.
  assert.equal(page.$('mrActions').querySelector('.approved-commit'), null);
  action(page, 'Open merge request').click();
  await page.flush();
  assert.equal(confirmInSlot(page), true);
  assert.equal(page.$('confirm-title').textContent, 'Open merge request app/T-1?');
  assert.equal(page.$('confirm-ok').textContent, 'Open merge request');
  assert.equal(page.$('confirm-text').textContent, `Opens a merge request on GitHub from T-1-demo into main, titled “${TITLE}”, with the rest of the MR text as its description. One already open for the branch is reused.`);
  // While it is open it has the card to itself.
  assert.deepEqual([actions(page), page.$('mrActions').children.length], [[], 1]);
  page.$('confirm-cancel').click();
  await page.flush();
  assert.deepEqual([posts(page, 'mr-create').length, page.$('confirm').hidden, page.$('confirm').parentNode === page.$('composer')], [0, true, true]);
  // In the composer it stands after the text of the planner, in no slot. Opened again it is back on this screen.
  const home = page.$('composer').children as FakeElement[];
  assert.equal(home[home.indexOf(page.$('confirm')) - 1]!.id, 'planner-copy-text');
  assert.deepEqual([page.$('mrConfirmSlot').children.length, page.$('stream-confirm-slot').children.length], [0, 0]);
  action(page, 'Open merge request').click();
  await page.flush();
  assert.deepEqual([confirmInSlot(page), page.$('scrMr').hidden, page.$('stream-confirm-slot').children.length], [true, false, 0]);
  page.$('confirm-ok').click();
  await page.flush();
  // The request carries the run and the full commit the page shows.
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody()]);
  assert.equal(page.$('mrActions').querySelector('.status.pending')!.textContent, 'Opening the merge request…');
  posts(page, 'mr-create')[0]!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', title: TITLE, mr: { host: 'github', number: 1, url: URL_1, state: 'open', reused: false } } });
  await page.flush();
  assert.equal(page.$('mrOutcome').textContent, `Merge request #1 opened: ${URL_1}`);
});

test('mr screen: text typed while Open merge request saves stays in the draft and opens nothing; Open again saves it, then confirms', async () => {
  const { page, set } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  const done = { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: true, prepared_commit: 'b'.repeat(40) } };
  type(page, 'mrBody', `${BODY}\n- [x] Tests`);
  action(page, 'Open merge request').click();
  await page.flush();
  assert.equal(posts(page, 'mr-save').length, 1);
  // Typed while that save is out: the answer keeps it, says it is not saved, and no confirmation opens.
  type(page, 'mrTitle', 'feat(T-1): Typed while saving');
  set(mrView({ body: `${BODY}\n- [x] Tests`, edited: true }));
  posts(page, 'mr-save')[0]!.respond(200, done);
  await page.flush();
  assert.deepEqual([page.$('mrTitle').value, page.$('mrBody').value], ['feat(T-1): Typed while saving', `${BODY}\n- [x] Tests`]);
  assert.deepEqual([page.$('confirm').hidden, posts(page, 'mr-create').length], [true, 0]);
  assert.equal(saveTexts(page)[0], 'You changed the text while it was saved: save again before you push.');
  // Open again: the new text is saved first, then the confirmation opens for it.
  action(page, 'Open merge request').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page, 'mr-save')[1]!.body!), { title: 'feat(T-1): Typed while saving', body: `${BODY}\n- [x] Tests` });
  set(mrView({ title: 'feat(T-1): Typed while saving', body: `${BODY}\n- [x] Tests`, edited: true }));
  posts(page, 'mr-save')[1]!.respond(200, done);
  await page.flush();
  assert.equal(confirmInSlot(page), true);
});

test('mr screen: Open merge request saves unsaved text first and opens the confirmation only after the save succeeded; one mr-create', async () => {
  const { page, set, commit } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  assert.deepEqual(actions(page), [
    ['Open merge request', false, 'Pushes T-1-demo and opens a merge request into main with this text.', ''],
    ['Hand over to my checkout', false, "Puts the branch in your IDE's checkout instead; you push from there.", ''],
    ['Archive as merged…', false, 'Its changes are merged another way: the job is archived.', ''],
  ]);
  assert.equal(action(page, 'Open merge request').className, 'btn primary wide');
  // The commit it approves beside it: 12 hex digits in monospace, the full OID as its title.
  assert.deepEqual(commitTag(page), ['aaaaaaaaaaaa', 'a'.repeat(40)]);
  assert.equal(page.$('mrActions').querySelector('.approved-commit')!.className, 'approved-commit mono');
  type(page, 'mrBody', `${BODY}\n- [x] Tests`);
  action(page, 'Open merge request').click();
  await page.flush();
  assert.deepEqual([posts(page, 'mr-save').length, page.$('confirm').hidden], [1, true]);
  posts(page, 'mr-save')[0]!.fail();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, posts(page, 'mr-create').length], [true, 0]);
  assert.match(saveTexts(page)[0]!, /^The save failed \(Failed to fetch\); it may have been written\./);
  action(page, 'Open merge request').click();
  await page.flush();
  set(mrView({ body: `${BODY}\n- [x] Tests`, edited: true }));
  // The save rewrote the prepared commit: the job is read again, and the new commit is shown and sent.
  commit('b'.repeat(40));
  posts(page, 'mr-save')[1]!.respond(200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: true, prepared_commit: 'b'.repeat(40) } });
  await page.flush();
  assert.equal(confirmInSlot(page), true);
  assert.match(page.$('confirm-text').textContent, /^Pushes branch T-1-demo to origin as Approve does, then opens a merge request on GitHub from T-1-demo into main/);
  assert.equal(page.$('confirm-commit').textContent, ' Approves commit bbbbbbbbbbbb');
  page.$('confirm-cancel').click();
  await page.flush();
  assert.deepEqual(commitTag(page), ['bbbbbbbbbbbb', 'b'.repeat(40)]);
  action(page, 'Open merge request').click();
  await page.flush();
  // Text typed while the confirmation is open is not sent with it.
  type(page, 'mrTitle', 'feat(T-1): Typed meanwhile');
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page, 'mr-create').length, 0);
  assert.equal(page.$('action-status').textContent, 'Not sent: the MR text has unsaved changes: save them first.');
  type(page, 'mrTitle', TITLE);
  action(page, 'Open merge request').click();
  await page.flush();
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody({}, 'b'.repeat(40))]);
  // The host's refusal shows by the actions.
  posts(page, 'mr-create')[0]!.respond(409, { ok: false, error: { code: 'mr_host_unreachable', message: 'GitHub did not answer.' } });
  await page.flush();
  assert.equal(page.$('mrOutcome').textContent, 'mr_host_unreachable: GitHub did not answer.');
});

test('mr screen: each question of the actions card stands there alone with the focus on Cancel; Cancel and Escape send nothing, bring the actions back and give the focus to the button that asked', async () => {
  const noHost = { mr_host: { host: null, reason: 'SF_GITHUB_TOKEN is not set' } };
  const mr = { host: 'github', number: 4, url: URL_1, state: 'open' };
  const changed = async (page: Page): Promise<void> => {
    action(page, 'Push branch only').click();
    await page.flush();
    page.$('confirm-ok').click();
    await page.flush();
    posts(page, 'approve')[0]!.respond(409, { ok: false, error: { code: 'branch_changed', message: 'The tip of T-1-demo was edited by hand.' } });
    await page.flush();
  };
  const mergeable = async (page: Page): Promise<void> => {
    posts(page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr, status: { number: 4, url: URL_1, state: 'open', draft: false, mergeable: true } } });
    await page.flush();
  };
  const cases: Array<{ label: string; row: Job; view: Record<string, unknown>; ok: string; post: string; before?: (page: Page) => Promise<void> }> = [
    { label: 'Open merge request', row: job('T-1', 'ready_for_human_review'), view: mrView(), ok: 'Open merge request', post: 'mr-create' },
    { label: 'Push branch only', row: job('T-1', 'ready_for_human_review', noHost), view: mrView(), ok: 'Approve: push the branch', post: 'approve' },
    { label: 'Push it as it is', row: job('T-1', 'ready_for_human_review', noHost), view: mrView(), ok: 'Approve: push as it is', post: 'approve', before: changed },
    { label: 'Merge…', row: job('T-1', 'pushed', { mr }), view: PUSHED_VIEW, ok: 'Merge #4 into main', post: 'mr-merge', before: mergeable },
    { label: 'Archive', row: job('T-1', 'pushed', { mr: { ...mr, state: 'merged' } }), view: PUSHED_VIEW, ok: 'Archive', post: 'archive' },
  ];
  for (const { label, row, view, ok, post, before } of cases) {
    const { page } = await openMr(row, view);
    await before?.(page);
    const shown = actions(page).map(([name]) => name);
    const sent = posts(page, post).length;
    // Only the question of a push has a checkbox.
    for (const end of ['Cancel', 'Escape', ...(post === 'approve' ? ['Escape on the checkbox'] : [])]) {
      action(page, label).focus();
      action(page, label).click();
      await page.flush();
      const visible = page.$('mrActions').querySelectorAll('button').filter((node) => !node.hidden).map((node) => node.textContent);
      assert.deepEqual([confirmInSlot(page), page.$('mrActions').children.length, visible], [true, 1, [ok, 'Cancel']], label);
      assert.equal(page.document.activeElement, page.$('confirm-cancel'), label);
      // The text and "Before you push" stay beside it.
      assert.notEqual(page.document.getElementById('mrTitle'), null, label);
      assert.notEqual(page.document.getElementById('mrAttention'), null, label);
      if (end === 'Cancel') {
        page.$('confirm-cancel').click();
      } else {
        if (end !== 'Escape') {
          page.$('as-is').focus();
        }
        page.key('Escape');
      }
      await page.flush();
      assert.deepEqual([page.$('confirm').hidden, actions(page).map(([name]) => name), page.location.hash], [true, shown, '#app/T-1/mr'], `${label}, ${end}`);
      assert.equal(page.document.activeElement, action(page, label), `${label}, ${end}`);
    }
    assert.equal(posts(page, post).length, sent, label);
  }
});

test('mr screen: from another device Open merge request asks for the ticket under the name of its button', async () => {
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView(), { remote: true });
  action(page, 'Open merge request').click();
  await page.flush();
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page, 'mr-create').length, 0);
  assert.match(page.$('remote-confirm-text').textContent, /^Open merge request from another device:/);
  assert.equal(page.$('remote-confirm-ok').textContent, 'Open merge request');
  type(page, 'remote-confirm-input', 'T-1');
  page.$('remote-confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody({ confirm: 'T-1' })]);
});

test('mr screen: without a Git host to open it on, Push branch only is the main action with the reason; branch_changed offers Push it as it is (as_is), each confirmed', async () => {
  const { page, set } = await openMr(job('T-1', 'ready_for_human_review', { mr_host: { host: null, reason: 'SF_GITHUB_TOKEN is not set' } }), mrView());
  assert.deepEqual(actions(page)[0], ['Push branch only', false, 'Pushes T-1-demo to origin. The factory cannot open the merge request: SF_GITHUB_TOKEN is not set.', '']);
  assert.deepEqual(commitTag(page), ['aaaaaaaaaaaa', 'a'.repeat(40)]);
  action(page, 'Push branch only').click();
  await page.flush();
  assert.deepEqual([confirmInSlot(page), page.$('as-is').checked, page.$('confirm-ok').textContent], [true, false, 'Approve: push the branch']);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'approve').map((request) => request.body), [pushBody()]);
  // The tip was edited by hand: the server resolves the commit a push as it is sends (the MR view's push_commit).
  const tip = 'd'.repeat(40);
  set(mrView({ push_commit: tip }));
  posts(page, 'approve')[0]!.respond(409, { ok: false, error: { code: 'branch_changed', message: 'The tip of T-1-demo is 1234, not the prepared aaaa: it was edited by hand.' } });
  await page.flush();
  assert.match(page.$('mrOutcome').textContent, /^branch_changed: The tip of T-1-demo/);
  // Push it as it is shows the tip it pushes beside it, not the prepared commit; its confirmation and its request too.
  const asIsTag = (action(page, 'Push it as it is').parentNode as FakeElement).querySelector('.approved-commit')!;
  assert.deepEqual([asIsTag.textContent, asIsTag.getAttribute('title')], ['dddddddddddd', tip]);
  action(page, 'Push it as it is').click();
  await page.flush();
  assert.deepEqual([page.$('as-is').checked, page.$('confirm-ok').textContent, page.$('confirm-commit').textContent], [true, 'Approve: push as it is', ' Approves commit dddddddddddd']);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'approve').map((request) => request.body), [pushBody(), pushBody({ as_is: true }, tip)]);

  // A tip the server could not read: no commit shown or sent as the approved one, and the way to approve it said.
  const { page: unknown, set: setUnknown } = await openMr(job('T-1', 'ready_for_human_review', { mr_host: { host: null, reason: 'SF_GITHUB_TOKEN is not set' } }), mrView());
  action(unknown, 'Push branch only').click();
  await unknown.flush();
  unknown.$('confirm-ok').click();
  await unknown.flush();
  setUnknown(mrView({ push_commit: null }));
  posts(unknown, 'approve')[0]!.respond(409, { ok: false, error: { code: 'branch_changed', message: 'The tip of T-1-demo is 1234, not the prepared aaaa: it was edited by hand.' } });
  await unknown.flush();
  assert.equal((action(unknown, 'Push it as it is').parentNode as FakeElement).querySelector('.approved-commit'), null);
  action(unknown, 'Push it as it is').click();
  await unknown.flush();
  assert.equal(unknown.$('confirm-commit').textContent, ' The page does not know the commit this push sends: approve it with sf approve --commit <its full OID>.');
  unknown.$('confirm-ok').click();
  await unknown.flush();
  assert.deepEqual(posts(unknown, 'approve').map((request) => request.body), [pushBody(), '{"as_is":true}']);
});

test('mr screen: a handed-over branch with your own commits shows and sends the commit its push sends (the MR view\'s push_commit), not the prepared one', async () => {
  const own = 'f'.repeat(40);
  const { page } = await openMr(job('T-1', 'handed_over'), mrView({ editable: false, readonly_reason: 'The branch is in your checkout.', branch_editable: false, base_editable: false, push_commit: own }));
  assert.deepEqual(commitTag(page), ['ffffffffffff', own]);
  action(page, 'Open merge request').click();
  await page.flush();
  assert.equal(page.$('confirm-commit').textContent, ' Approves commit ffffffffffff');
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody({}, own)]);
});

test('mr screen: a push sends the run and the commit its confirmation showed, though the job changed while it was open', async () => {
  const row = job('T-1', 'ready_for_human_review');
  const { page } = await openMr(row, mrView());
  action(page, 'Open merge request').click();
  await page.flush();
  assert.equal(page.$('confirm-commit').textContent, ' Approves commit aaaaaaaaaaaa');
  // The job is read again meanwhile with another prepared commit: the open confirmation keeps what it showed.
  page.streams.at(-1)!.emit('job', { job: { ...row, prepared_commit: 'e'.repeat(40) }, iterations: ITERATIONS, mr: true, mr_title: TITLE, gate: true, history: [], ledger: [], confirm_actions: CONFIRM_ACTIONS, delivery: delivery() });
  await page.flush();
  assert.equal(page.$('confirm-commit').textContent, ' Approves commit aaaaaaaaaaaa');
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody()]);
});

test('mr screen: the Preview card follows the ready-to-test card under the draft whatever its checklist says: starting, ready with the local link in a new tab, ready from another device, each unavailable reason; none without a preview, for another run or out of handed_over', async () => {
  const identity = { created_at: RUN, at: '2026-11-01T11:00:00.000Z', saved: 'a'.repeat(40) };
  const handedRow = job('T-1', 'handed_over', { prepared_commit: 'a'.repeat(40), handover: { at: identity.at } });
  const readOnly = mrView({ editable: false, readonly_reason: 'The branch is in your checkout.', branch_editable: false, base_editable: false });
  const readyToTest = (status: string, gaps: unknown[] = []) => ({ status, run: RUN, reason: null, tree: null, criteria: ['One'], gaps, evidence: [] });
  // The cards of the draft's column: the text (by its id), the ready-to-test card, the preview's.
  const previewCard = async (preview: Record<string, unknown> | undefined, row: Job = handedRow, ready: Record<string, unknown> = readyToTest('handed_over', [{ code: 'no_approval', step: null }])) => {
    const { page } = await openMr(row, readOnly, { extra: { ready_to_test: ready, ...(preview !== undefined ? { preview } : {}) } });
    return page.$('mrMain').children as FakeElement[];
  };
  // Starting, after a ready-to-test card that is not ready (its checklist does not matter).
  const starting = await previewCard({ ...identity, status: 'starting' });
  assert.deepEqual(starting.map((node) => node.id || node.querySelector('h3')!.textContent), ['mrText', 'Handed over', 'Preview']);
  assert.deepEqual([starting[2]!.dataset.preview, starting[2]!.querySelector('.hint')!.textContent], ['starting', 'Starting preview…']);
  // Ready on the local port: the link to the loopback port, in a new tab without the opener or referrer.
  const local = (await previewCard({ ...identity, status: 'ready', port: 4173, url: 'http://127.0.0.1:4173/' }, handedRow, readyToTest('ready')))[2]!;
  const links = local.querySelectorAll('a');
  assert.deepEqual(links.map((link) => [link.textContent, link.href, link.target, link.rel]), [['Open preview', 'http://127.0.0.1:4173/', '_blank', 'noopener noreferrer']]);
  // Ready from another device: no port, no link.
  const far = (await previewCard({ ...identity, status: 'ready' }))[2]!;
  assert.deepEqual([far.dataset.preview, far.querySelectorAll('a').length, far.querySelector('.hint')!.textContent], ['ready', 0, 'Available on the factory machine']);
  const reasons: Array<[string, string]> = [
    ['snapshot_unavailable', 'The saved workflow is unavailable.'], ['checkout_unverified', 'The handed-over checkout could not be verified.'],
    ['port_busy', 'The preview port is already in use.'], ['sandbox_unavailable', 'The preview sandbox is unavailable.'], ['startup_failed', 'The preview could not start.'],
    ['readiness_timeout', 'The preview timed out while starting.'], ['process_exited', 'The preview process exited.'],
  ];
  for (const [reason, text] of reasons) {
    const card = (await previewCard({ ...identity, status: 'unavailable', reason }))[2]!;
    assert.deepEqual([card.dataset.preview, card.querySelector('.hint')!.textContent, card.querySelectorAll('a').length], ['unavailable', text, 0], reason);
  }
  // None: no preview (an older server, or not configured), another run's, or a job no longer handed over.
  const titles = async (...args: Parameters<typeof previewCard>): Promise<string[]> => (await previewCard(...args)).map((node) => node.id || node.querySelector('h3')!.textContent);
  assert.deepEqual(await titles(undefined), ['mrText', 'Handed over']);
  assert.deepEqual(await titles({ ...identity, created_at: '2026-10-01T10:00:00.000Z', status: 'starting' }), ['mrText', 'Handed over']);
  assert.deepEqual(await titles({ ...identity, at: '2026-11-01T09:00:00.000Z', status: 'starting' }), ['mrText', 'Handed over']);
  assert.ok(!(await titles({ ...identity, status: 'starting' }, job('T-1', 'pushed'))).includes('Preview'));
});

test('mr screen: the Preview card follows each refresh of the job on the open screen, the form kept: starting, then ready with its link, then unavailable; gone when pushed or without a preview, back when one starts', async () => {
  const identity = { created_at: RUN, at: '2026-11-01T11:00:00.000Z', saved: 'a'.repeat(40) };
  const handedRow = job('T-1', 'handed_over', { prepared_commit: 'a'.repeat(40), handover: { at: identity.at } });
  const readOnly = mrView({ editable: false, readonly_reason: 'The branch is in your checkout.', branch_editable: false, base_editable: false });
  const ready_to_test = { status: 'ready', run: RUN, reason: null, tree: null, criteria: ['One'], gaps: [], evidence: [] };
  const base = { job: handedRow, iterations: ITERATIONS, mr: true, mr_title: TITLE, gate: true, history: [], ledger: [], confirm_actions: CONFIRM_ACTIONS, delivery: delivery(), ready_to_test, notes: '' };
  const { page } = await openMr(handedRow, readOnly, { extra: { ready_to_test, preview: { ...identity, status: 'starting' } } });
  const text = page.$('mrText');
  const refresh = async (preview: Record<string, unknown> | undefined, row: Job = handedRow): Promise<FakeElement[]> => {
    page.streams.at(-1)!.emit('job', { ...base, job: row, ...(preview !== undefined ? { preview } : {}) });
    await page.flush();
    assert.equal(page.$('mrText'), text, 'the form is kept');
    return page.$('mrMain').children as FakeElement[];
  };
  const titles = (cards: FakeElement[]): string[] => cards.map((node) => node.id || node.querySelector('h3')!.textContent);
  assert.equal(page.$('mrMain').querySelector('[data-preview]')!.dataset.preview, 'starting');
  // Ready: the card now links to the local port, in its place after the ready-to-test card.
  const ready = await refresh({ ...identity, status: 'ready', port: 4173, url: 'http://127.0.0.1:4173/' });
  assert.deepEqual(titles(ready), ['mrText', 'Ready to test', 'Preview']);
  assert.deepEqual(ready[2]!.querySelectorAll('a').map((link) => link.href), ['http://127.0.0.1:4173/']);
  // The process exits: the link is gone, the reason shows.
  const exited = (await refresh({ ...identity, status: 'unavailable', reason: 'process_exited' }))[2]!;
  assert.deepEqual([exited.dataset.preview, exited.querySelectorAll('a').length, exited.querySelector('.hint')!.textContent], ['unavailable', 0, 'The preview process exited.']);
  // Pushed, or no preview any more: no card at all; a new start brings it back, once.
  assert.deepEqual(titles(await refresh({ ...identity, status: 'ready', port: 4173 }, job('T-1', 'pushed', { handover: { at: identity.at } }))), ['mrText', 'Ready to test']);
  assert.deepEqual(titles(await refresh(undefined)), ['mrText', 'Ready to test']);
  assert.deepEqual(titles(await refresh({ ...identity, status: 'starting' })), ['mrText', 'Ready to test', 'Preview']);
  assert.deepEqual(titles(await refresh({ ...identity, status: 'starting' })), ['mrText', 'Ready to test', 'Preview']);
});

test('mr screen: the checks run live with the server\'s rules; each problem on its field\'s .bad line; the count beside Save; the main action off with why', async () => {
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  type(page, 'mrTitle', 'Change the README.');
  assert.equal(bad(page, 'title'), 'The title ends with a period.');
  type(page, 'mrTitle', `feat(T-1): ${'x'.repeat(62)}`);
  assert.equal(bad(page, 'title'), 'The title has 73 characters, more than 72.');
  type(page, 'mrTitle', 'chore(T-2): Other ticket');
  assert.equal(bad(page, 'title'), `The title must read "<type>(T-1): <summary>", with <type> one of ${COMMIT_TYPES.join(', ')}.`);
  type(page, 'mrBranch', '');
  type(page, 'mrBase', ' ');
  type(page, 'mrBody', BODY.replace('## Why the change\n', '').replace('## How\n', '').replace('- npm test: passed', '- By hand: opened the page'));
  assert.deepEqual([bad(page, 'branch'), bad(page, 'base')], ['The branch is required.', 'The base branch is required.']);
  assert.equal(bad(page, 'body'), 'Missing heading: ## How. Missing heading: ## Why the change. Testing claim: the ## Testing line "- By hand: opened the page" reads as a check that was run. Anything not run goes on a line starting with "Not checked:".');
  assert.deepEqual(saveTexts(page), ['Unsaved changes', '6 problems to fix before pushing']);
  assert.deepEqual(actions(page)[0]!.slice(1, 2).concat(actions(page)[0]![3]), [true, 'Off: fix the problems of the text first.']);
  // The ## Testing lines in "Before you push": what was not checked, and a manual check claimed as run.
  assert.deepEqual(page.$('mrAttention').querySelectorAll('.notline').map((node) => [node.className, node.textContent]), [
    ['notline', 'Not checked: by hand, open the page (the user)'], ['notline bad', 'Testing claim: By hand: opened the page'],
  ]);
  // Rules that the test narrows: the page has no pattern, no words of the form, no types and no headings of its own.
  const { page: other } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ rules: { ...RULES, title: { source: '^feat: \\S+$', flags: 'u', shown: 'feat: <one word>' }, commit_types: ['feat'], required_headings: ['## Only'] } }));
  assert.equal(hintOf(other, 'mrTitle'), 'One line, the commit header too: feat: <one word>, at most 72 characters.');
  type(other, 'mrTitle', 'feat(T-1): Change the start page');
  assert.equal(bad(other, 'title'), 'The title must read "feat: <one word>", with <type> one of feat.');
  type(other, 'mrTitle', 'feat: Repair');
  type(other, 'mrBody', 'None of the eight.');
  assert.deepEqual([bad(other, 'title'), bad(other, 'body')], ['', 'Missing heading: ## Only.']);
  // Without unsaved changes the server's list of the saved text is shown.
  const { page: saved } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ problems: [{ field: 'body', message: 'Missing heading: ## Why.' }] }));
  assert.deepEqual([bad(saved, 'body'), saveTexts(saved)], ['Missing heading: ## Why.', ['1 problem to fix before pushing']]);
});

test('mr screen: a workspace\'s own form: the help under the title and the live check go by it, one problem for headings that are not exactly its template\'s, read as the server reads them; the factory\'s form has its own help', async () => {
  const { page: factorys } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  assert.equal(hintOf(factorys, 'mrTitle'), 'One line, the commit header too: <type>(T-1): <summary>, at most 72 characters.');
  const body = '## What changes\nThe README.\n## How to check it\n1. Open it.';
  const rules = { ...RULES, title: titleOf('{ticket} | {summary}'), commit_types: [], required_headings: ['## What changes', '## How to check it'], exact_headings: true };
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ title: 'T-1 | Change the README', body, rules }));
  assert.equal(hintOf(page, 'mrTitle'), 'One line, the commit header too: T-1 | <summary>, at most 72 characters.');
  type(page, 'mrTitle', TITLE);
  assert.equal(bad(page, 'title'), 'The title must read "T-1 | <summary>".');
  type(page, 'mrTitle', 'T-1 | Change the README.');
  assert.equal(bad(page, 'title'), 'The title ends with a period.');
  type(page, 'mrTitle', `T-1 | ${'x'.repeat(67)}`);
  assert.equal(bad(page, 'title'), 'The title has 73 characters, more than 72.');
  type(page, 'mrTitle', 'T-1 | Change the start page');
  assert.deepEqual([bad(page, 'title'), bad(page, 'body'), saveTexts(page)], ['', '', ['Unsaved changes']]);
  const sentence = 'It must have exactly these ## headings, in this order: What changes, How to check it.';
  for (const wrong of ['## What changes\nx', '## How to check it\n## What changes', `${body}\n## Testing\nx`, body.replace('What changes', 'What Changes'), '## What changes\n```\n## How to check it\n```', BODY]) {
    type(page, 'mrBody', wrong);
    assert.equal(bad(page, 'body'), sentence, wrong);
  }
  assert.deepEqual(saveTexts(page), ['Unsaved changes', '1 problem to fix before pushing']);
  for (const right of [`${body}\n\`\`\`\n## In a fence\n\`\`\``, body.replaceAll('\n', '\r\n'), body.replaceAll('\n', '  \n'), `${body}\n### A smaller one\n## `]) {
    type(page, 'mrBody', right);
    assert.equal(bad(page, 'body'), '', JSON.stringify(right));
  }
  // The rule on manual checks holds where the template has ## Testing.
  const { page: tested } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ title: 'T-1 | Change the README', body, rules: { ...rules, required_headings: ['## Testing'] } }));
  type(tested, 'mrBody', '## Testing\n- By hand: opened the page');
  assert.match(bad(tested, 'body'), /^Testing claim: /);
  // An example of ## Testing in a code fence is no section, for the check and for "Before you push": the page's list is the server's.
  const example = '```markdown\n## Testing\n- By hand: open the page\n- Not checked: the example\n```';
  const lines = (shown: Page): string[] => shown.$('mrAttention').querySelectorAll('.notline').map((node) => node.textContent);
  type(tested, 'mrBody', `${example}\n## Testing\n- By hand: opened the page\n- Not checked: the rest`);
  assert.match(bad(tested, 'body'), /^Testing claim: the ## Testing line "- By hand: opened the page"/);
  assert.deepEqual(lines(tested), ['Not checked: the rest', 'Testing claim: By hand: opened the page']);
  // A template without the heading has no such rule, in the Preview either: its own steps by hand are no claim.
  type(page, 'mrBody', `${body}\n- By hand: open the page\n${example}`);
  assert.deepEqual([bad(page, 'body'), lines(page)], ['', []]);
  const marked = async (required: string[], text: string): Promise<number> => {
    const { page: shown } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ title: 'T-1 | Change the README', body: text, rules: { ...rules, required_headings: required } }));
    shown.$('mrText').querySelectorAll('button').find((node) => node.dataset.mrtab === 'preview')!.click();
    await shown.flush();
    return shown.$('mrPreview').querySelectorAll('.flag').length;
  };
  assert.deepEqual([await marked(rules.required_headings, `${body}\n\n- By hand: open the page`), await marked(['## Testing'], '## Testing\n- By hand: opened the page')], [0, 1]);
});

test('mr screen: the live check ends the ## Testing section where the factory\'s check of a text does: at "## " and "# " without a text too, not at "##" nor in a code fence, by the factory\'s form and by a template', async () => {
  const headings = ['## What changes', '## Testing'];
  const template: MrForm = { title: DEFAULT_MR_FORM.title, headings, template: headings.join('\n'), checks: null };
  const forms = [
    { form: DEFAULT_MR_FORM, rules: RULES, body: BODY },
    { form: template, rules: { ...RULES, required_headings: headings, exact_headings: true }, body: '## What changes\nThe README.\n## Testing\n- npm test: passed' },
  ];
  for (const { form, rules, body } of forms) {
    const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ body, rules }));
    for (const [between, claimed] of [['## ', false], ['# ', false], ['##  \t', false], ['##', true], ['### ', true], ['```\n## \n```', true]] as const) {
      const text = body.replace('- npm test: passed', `- npm test: passed\n${between}\nBy hand: open the page`);
      type(page, 'mrBody', text);
      const answers = [bad(page, 'body').startsWith('Testing claim: '), mrTextProblem('T-1', `${TITLE}\n\n${text}\n`, false, form)?.startsWith('its ## Testing line "By hand: open the page"') ?? false];
      assert.deepEqual(answers, [claimed, claimed], JSON.stringify([form.template, between]));
    }
  }
});

// What "Before you push" says of the reviews when it has nothing to list: its paragraph's class and
// whole text, for a ready job with these rounds (the last one the job's).
type Verdicts = { number: number; review: unknown; gate: unknown; gate_override: unknown };
const verdict = (reviewer: string, word: 'clean' | 'fix') => ({ reviewer, verdict: word, items: [] });
const CLAUDE = verdict('claude', 'clean');
const CODEX = verdict('codex', 'clean');
const round = (number: number, review: unknown, gate: unknown, override: string | null = null): Verdicts => ({ number, review, gate, gate_override: override === null ? null : { at: PASSED_AT, code: override, unapplied: [] } });
const stepsFacts = (gate_level: string | null, enabled: Record<string, boolean | null> = {}) => ({
  gate_level, enabled: { claude_review: true, codex_gate: true, tests: true, e2e: false, mr_text: true, ...enabled }, active: [], checks: { tests: 'passed', e2e: null }, mr_prompt: false, landing: { ownership: 'free', outcome: null },
});
const quickFix = (iteration: number) => ({ ts: PASSED_AT, event: 'quick_fix', iteration });
async function reviewed(iterations: Verdicts[], extra: Record<string, unknown> = {}, row: Record<string, unknown> = {}): Promise<[string, string]> {
  const { page } = await openMr(job('T-1', 'ready_for_human_review', { iteration: iterations.at(-1)!.number, ...row }), mrView(), { extra: { iterations, ...extra } });
  const [paragraph, ...rest] = page.$('mrAttention').querySelectorAll('p');
  assert.deepEqual([rest.length, page.$('mrAttention').querySelectorAll('ul').length], [0, 0]);
  return [paragraph!.className, paragraph!.textContent];
}
const TESTS = `and the tests passed at ${hhmm(PASSED_AT)}.`;

test('mr screen: Before you push names the one review whose verdict is clean, and says why the other has none: off, accepted without its verdict, skipped for documents or a small change, or only that it did not run', async () => {
  const claudeAlone = `Nothing needs your attention: Claude's review is clean ${TESTS}`;
  const alone = [round(1, CLAUDE, null)];
  assert.deepEqual(await reviewed(alone, { steps_facts: stepsFacts('none') }), ['calm', `${claudeAlone} The Codex check was skipped: only documents changed.`]);
  assert.deepEqual(await reviewed([round(1, CLAUDE, verdict('codex', 'fix')), round(2, CLAUDE, null)], { steps_facts: stepsFacts('light') }),
    ['calm', `${claudeAlone} The Codex check was skipped: it had already asked for a fix, and a small change gets one round of it.`]);
  assert.deepEqual(await reviewed(alone, { steps_facts: stepsFacts('none', { codex_gate: false }) }), ['calm', `${claudeAlone} The Codex check is off for this job.`]);
  // An older detail, without the facts and without a history; and a check whose facts could not be read.
  assert.deepEqual(await reviewed(alone, { history: undefined }), ['calm', `${claudeAlone} The Codex check did not run.`]);
  assert.deepEqual(await reviewed(alone, { steps_facts: stepsFacts(null, { codex_gate: null }) }), ['calm', `${claudeAlone} The Codex check did not run.`]);
  // The Codex check alone: Claude's review off, by the facts or by the job of an older detail, or not run.
  const codexAlone = `Nothing needs your attention: the Codex check is clean ${TESTS}`;
  assert.deepEqual(await reviewed([round(1, null, CODEX)], { steps_facts: stepsFacts('full', { claude_review: false }) }), ['calm', `${codexAlone} Claude's review is off for this job.`]);
  assert.deepEqual(await reviewed([round(1, null, CODEX)], {}, { claude_review: false }), ['calm', `${codexAlone} Claude's review is off for this job.`]);
  assert.deepEqual(await reviewed([round(1, null, CODEX)], { steps_facts: stepsFacts('full') }), ['calm', `${codexAlone} Claude's review did not run.`]);
  // Accepted without a verdict of the check: one that failed, and one the token budget stopped before it ran.
  const accepted = `${claudeAlone} The change was accepted without a verdict of the Codex check.`;
  assert.deepEqual(await reviewed([round(1, CLAUDE, { reviewer: 'codex', error: 'No answer.' }, 'gate_failed')], { steps_facts: stepsFacts('full') }), ['calm', accepted]);
  assert.deepEqual(await reviewed([round(1, CLAUDE, null, 'gate_budget')], { steps_facts: stepsFacts('light') }), ['calm', accepted]);
  // The level of the last round alone gives the reason: also beside a check that failed and was not accepted over, and in every state of the job.
  const small = `${claudeAlone} The Codex check was skipped: it had already asked for a fix, and a small change gets one round of it.`;
  assert.deepEqual(await reviewed([round(1, CLAUDE, { reviewer: 'codex', error: 'No answer.' })], { steps_facts: stepsFacts('light') }), ['calm', small]);
  const second = [round(1, CLAUDE, verdict('codex', 'fix')), round(2, CLAUDE, null)];
  assert.deepEqual(await reviewed(second, { steps_facts: stepsFacts('light') }, { state: 'awaiting_review' }), ['calm', small]);
  assert.deepEqual(await reviewed(second, { steps_facts: stepsFacts('none') }, { state: 'awaiting_review' }), ['calm', `${claudeAlone} The Codex check was skipped: only documents changed.`]);
  // Both verdicts count although Claude's review is switched off for the job.
  assert.deepEqual(await reviewed([round(1, CLAUDE, CODEX)], { steps_facts: stepsFacts('full', { claude_review: false }) }, { claude_review: false }), ['calm', `Nothing needs your attention: both reviews are clean ${TESTS}`]);
});

test('mr screen: Before you push speaks of the last round that is no quick fix, says when the missing review was last clean, and is plain when no review passed the change or the last one is not clean', async () => {
  const both = round(1, CLAUDE, CODEX);
  const claudeAlone = `Nothing needs your attention: Claude's review is clean ${TESTS}`;
  assert.deepEqual(await reviewed([both, round(2, CLAUDE, null)], { steps_facts: stepsFacts('none') }), ['calm', `${claudeAlone} The Codex check was skipped: only documents changed. The Codex check was clean in round 1.`]);
  assert.deepEqual(await reviewed([both, round(2, null, CODEX)], { steps_facts: stepsFacts('full') }),
    ['calm', `Nothing needs your attention: the Codex check is clean ${TESTS} Claude's review did not run. Claude's review was clean in round 1.`]);
  // The latest verdict of the missing one asked for a fix: its clean one before that is not named.
  assert.deepEqual(await reviewed([both, round(2, CLAUDE, verdict('codex', 'fix')), round(3, CLAUDE, null)], { steps_facts: stepsFacts('none') }), ['calm', `${claudeAlone} The Codex check was skipped: only documents changed.`]);
  // A quick fix after round 2, or several: its sentence once, last; the level is the quick fix's round's, not round 2's.
  const quick = 'The change since round 2 is a quick fix, which gets no review.';
  const clean2 = [round(1, CLAUDE, verdict('codex', 'fix')), round(2, CLAUDE, CODEX), round(3, null, null)];
  const bothClean = `Nothing needs your attention: both reviews are clean ${TESTS}`;
  assert.deepEqual(await reviewed(clean2, { history: [quickFix(3)], steps_facts: stepsFacts(null) }), ['calm', `${bothClean} ${quick}`]);
  assert.deepEqual(await reviewed([...clean2, round(4, null, null)], { history: [quickFix(3), quickFix(4)] }), ['calm', `${bothClean} ${quick}`]);
  assert.deepEqual(await reviewed([both, round(2, CLAUDE, null), round(3, null, null)], { history: [quickFix(3)], steps_facts: stepsFacts('none') }),
    ['calm', `${claudeAlone} The Codex check did not run. The Codex check was clean in round 1. ${quick}`]);
  // Nothing passed the round, and it is no quick fix: since when, or never.
  assert.deepEqual(await reviewed(clean2, { steps_facts: stepsFacts(null) }), ['', "Neither Claude's review nor the Codex check has passed the change since round 2."]);
  assert.deepEqual(await reviewed([round(1, verdict('claude', 'fix'), null), round(2, null, { reviewer: 'codex', error: 'No answer.' })]), ['', "Neither Claude's review nor the Codex check has passed this change."]);
  // The detail leaves out a round whose record is missing: the job's round stays the one it speaks of, and an
  // earlier one stands in for it only over rounds the history confirms as quick fixes.
  const since1 = ['', "Neither Claude's review nor the Codex check has passed the change since round 1."];
  assert.deepEqual(await reviewed([both], {}, { iteration: 2 }), since1);
  assert.deepEqual(await reviewed([both], { history: undefined }, { iteration: 2 }), since1);
  assert.deepEqual(await reviewed([both, round(3, null, null)], { history: [quickFix(3)] }), since1);
  assert.deepEqual(await reviewed([round(1, verdict('claude', 'fix'), null)], {}, { iteration: 2 }), ['', "Neither Claude's review nor the Codex check has passed this change."]);
  assert.deepEqual(await reviewed([both], { history: [quickFix(2)] }, { iteration: 2 }), ['calm', `${bothClean} The change since round 1 is a quick fix, which gets no review.`]);
  // A verdict of the last round that is not clean, of either.
  const open = ['', 'The last review of this iteration is not clean: its findings are in the Stream.'];
  assert.deepEqual(await reviewed([both, round(2, CLAUDE, verdict('codex', 'fix'))]), open);
  assert.deepEqual(await reviewed([both, round(2, verdict('claude', 'fix'), null)]), open);
  // Without a time of the tests the first sentence ends after "clean.".
  const untimed = { delivery: delivery({ test_passed_at: null, evidence: { tests: 'not_required', e2e: 'not_required' } }) };
  assert.deepEqual(await reviewed([both], untimed), ['calm', 'Nothing needs your attention: both reviews are clean.']);
  assert.deepEqual(await reviewed([round(1, CLAUDE, null)], { ...untimed, steps_facts: stepsFacts('none') }), ['calm', "Nothing needs your attention: Claude's review is clean. The Codex check was skipped: only documents changed."]);
});

test('mr screen: the fields with their hints and the tall monospace description; Before you push says nothing needs attention after clean reviews and a proved pass, with its local time; Changes one click away', async () => {
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  assert.equal(gets(page, 'api/jobs/app/T-1/mr-view').length, 1);
  assert.equal(page.$('mrText').querySelector('h3')!.textContent, 'The merge request text');
  assert.deepEqual([page.$('mrBranch').value, page.$('mrBranch').disabled, hintOf(page, 'mrBranch')], ['T-1-demo', false, 'Editable until the first push.']);
  assert.deepEqual([page.$('mrBase').value, hintOf(page, 'mrBase')], ['main', 'The MR targets this branch, e.g. main or master.']);
  assert.deepEqual([page.$('mrTitle').value, hintOf(page, 'mrTitle')], [TITLE, 'One line, the commit header too: <type>(T-1): <summary>, at most 72 characters.']);
  assert.deepEqual([page.$('mrBody').tagName, page.$('mrBody').className, page.$('mrBody').value], ['TEXTAREA', 'mdedit', BODY]);
  assert.deepEqual(page.$('scrMr').querySelectorAll('.edtabs button').map((node) => node.textContent), ['Edit', 'Preview']);
  assert.deepEqual([saveButton(page, 'Save')!.disabled, saveButton(page, "Use the factory's text")], [true, undefined]);
  assert.equal(page.$('mrAttention').querySelector('p.calm')!.textContent, `Nothing needs your attention: both reviews are clean and the tests passed at ${hhmm(PASSED_AT)}.`);
  // The old cards are gone.
  assert.deepEqual(page.$('mrSide').children.map((node) => (node as FakeElement).id), ['mrAttention', 'mrActions']);
  const open = page.$('mrAttention').querySelectorAll('button').find((node) => node.textContent.startsWith('Open Changes'))!;
  open.click();
  assert.equal(page.location.hash, '#app/T-1/changes');
});

test('mr screen: Before you push lists the one reason, missing proof, an accepted failure and the accepted findings once each, and leaves the skipped hand-over to its action; the factory\'s notes stay verbatim under the text', async () => {
  const notes = '### Review findings not fixed\n- R1 [major, accepted risk] `a.ts`: Problem of R1. — Known risk.';
  const ledger = [
    { id: 'R1', status: 'accepted_risk', reviewer: 'codex', path: 'a.ts', problem: 'Problem of R1.' },
    { id: 'R2', status: 'accepted_risk', reviewer: 'simplify', path: 'b.ts', problem: 'A simplification.' },
    { id: 'R3', status: 'open', reviewer: 'codex', path: 'c.ts', problem: 'Still open.' },
  ];
  // The Accept over the gate repeats R1 (other spacing) and adds one.
  const iterations = [ITERATIONS[0], { ...ITERATIONS[1], gate: { reviewer: 'codex', verdict: 'fix', items: [] }, gate_override: { code: 'gate_rounds', unapplied: [{ path: ' a.ts ', problem: 'Problem of R1. ', expected: 'x' }, { path: 'd.ts', problem: 'Gate item.', expected: 'y' }] } }];
  const { page } = await openMr(job('T-1', 'ready_for_human_review', { handoff_skipped: { code: 'handoff_checkout_dirty', message: 'Your checkout has uncommitted changes.' } }), mrView({ notes }), {
    extra: { ledger, iterations, delivery: delivery({ auto_land: true, reason: 'A required earlier ticket has neither merged nor completed without a change.', evidence: { tests: 'accepted_failure', e2e: 'missing' }, test_passed_at: null }) },
  });
  const items = page.$('mrAttention').querySelector('ul.attention')!.children as FakeElement[];
  const why = (action(page, 'Hand over to my checkout').parentNode as FakeElement).querySelector('.mr-why')!;
  assert.deepEqual([why.textContent, page.$('mrAttention').textContent.includes('Your checkout has uncommitted changes.')], ['Your checkout has uncommitted changes.', false]);
  assert.deepEqual(items.slice(0, 3).map((item) => item.textContent), [
    'The factory leaves this one to you: A required earlier ticket has neither merged nor completed without a change.',
    'Tests failed; you accepted the failure.',
    'No passing e2e run proves the change as it is now.',
  ]);
  const findings = items[3]!;
  assert.match(findings.textContent, /^You accepted 2 findings:/);
  assert.deepEqual(findings.querySelectorAll('li').map((item) => item.textContent), ['R1 a.ts: Problem of R1.', 'd.ts: Gate item.']);
  assert.equal(page.$('mrAttention').querySelector('p.calm'), null);
  // The notes: their own card under the text, as written.
  const card = page.$('mrNotes');
  const column = page.$('mrMain').children as FakeElement[];
  assert.deepEqual(column.map((node) => node.id), ['mrText', 'mrNotes']);
  assert.equal(card.querySelector('h3')!.textContent, 'Not in the MR text');
  assert.deepEqual(card.querySelector('.md')!.querySelectorAll('li').map((item) => item.textContent), ['R1 [major, accepted risk] a.ts: Problem of R1. — Known risk.']);
  assert.ok(!page.$('mrBody').value.includes('Review findings not fixed'));
});

test('mr screen: the ready-to-test hand-over sits under the draft, before the notes', async () => {
  const ready = { status: 'awaiting', run: RUN, reason: 'Another job runs.', tree: null, criteria: ['One'], gaps: [], evidence: [] };
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ notes: '### Notes\n- one' }), { extra: { ready_to_test: ready } });
  const column = page.$('mrMain').children as FakeElement[];
  assert.deepEqual(column.map((node) => node.id || node.querySelector('h3')!.textContent), ['mrText', 'Awaiting IDE hand-over', 'mrNotes']);
});

test('mr screen: Preview renders the Markdown as nodes, never raw HTML or a javascript: link; Not checked and manual claims marked', async () => {
  const text = [
    '## What', 'Plain **bold** and [a link](https://example.com/x) and [bad](javascript:alert(1)).', '<script>alert(1)</script>', '',
    '## Testing', '- npm test: passed', '- Not checked: by hand, open the page', '- By hand: clicked it',
  ].join('\n');
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ body: text, factory: { title: TITLE, body: text }, commit: { title: TITLE, body: text } }));
  (page.$('scrMr').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Preview')!).click();
  assert.equal(page.document.getElementById('mrBody'), null);
  const preview = page.$('mrPreview');
  assert.equal(preview.all().some((node) => node.tagName === 'SCRIPT'), false);
  assert.deepEqual(preview.querySelectorAll('a').map((node) => node.href), ['https://example.com/x']);
  assert.deepEqual(preview.querySelectorAll('li.notchk, li.flag').map((node) => [node.className, node.textContent]), [['notchk', 'Not checked: by hand, open the page'], ['flag', 'By hand: clicked it']]);
  (page.$('scrMr').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!).click();
  assert.equal(page.$('mrBody').value, text);
});

test('mr screen: Save (the button and Ctrl+S) posts the draft, the branch and the base only when changed; edited by you and the diff against the factory\'s text; a refusal beside Save; Use the factory\'s text', async () => {
  const { page, set, commit } = await openMr(job('T-1', 'ready_for_human_review'), mrView());
  const title = 'feat(T-1): Change the README for readers';
  type(page, 'mrTitle', title);
  assert.equal(saveButton(page, "Use the factory's text")!.disabled, false);
  saveButton(page, 'Save')!.click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-save').map((request) => JSON.parse(request.body!)), [{ title, body: BODY }]);
  assert.equal(saveTexts(page)[0], 'Saving…');
  set(mrView({ title, edited: true, commit: { title, body: BODY } }));
  commit('b'.repeat(40));
  const jobReads = gets(page, 'api/jobs/app/T-1').length;
  posts(page, 'mr-save')[0]!.respond(200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: true, prepared_commit: 'b'.repeat(40) } });
  await page.flush();
  assert.deepEqual([page.$('mrEdited').textContent, page.$('toast-text').textContent, saveButton(page, 'Save')!.disabled], ['edited by you', 'MR text saved', true]);
  // The save rewrote the prepared commit: the job is read again and its push shows the new one.
  assert.equal(gets(page, 'api/jobs/app/T-1').length, jobReads + 1);
  assert.deepEqual(commitTag(page), ['bbbbbbbbbbbb', 'b'.repeat(40)]);
  const diffButton = page.$('scrMr').querySelectorAll('.edtabs button').find((node) => node.textContent === "Show changes against the factory's text")!;
  diffButton.click();
  assert.deepEqual(page.$('scrMr').querySelector('.dfile')!.querySelectorAll('.r.del, .r.add').map((row) => [row.className, row.querySelector('.c')!.textContent]), [['r del', TITLE], ['r add', title]]);
  page.$('scrMr').querySelectorAll('.edtabs button').find((node) => node.textContent === 'Edit')!.click();

  type(page, 'mrBranch', 'T-1-readers');
  type(page, 'mrBase', 'release');
  const key = page.key('s', { ctrlKey: true });
  assert.equal(key.defaultPrevented, true);
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page, 'mr-save')[1]!.body!), { title, body: BODY, branch: 'T-1-readers', base: 'release' });
  posts(page, 'mr-save')[1]!.respond(409, { ok: false, error: { code: 'branch_locked', message: 'A branch of that name exists on origin.' } });
  await page.flush();
  assert.equal(saveTexts(page)[0], 'Not saved: branch_locked: A branch of that name exists on origin.');
  assert.deepEqual([page.$('mrBranch').value, page.$('mrBase').value], ['T-1-readers', 'release']);

  saveButton(page, "Use the factory's text")!.click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-reset').map((request) => request.body), ['{}']);
  set(mrView());
  commit('c'.repeat(40));
  posts(page, 'mr-reset')[0]!.respond(200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: false, prepared_commit: 'c'.repeat(40) } });
  await page.flush();
  assert.deepEqual([page.$('mrTitle').value, page.$('mrBranch').value, page.$('mrEdited').textContent, saveButton(page, "Use the factory's text")], [TITLE, 'T-1-readers', '', undefined]);
  // A reset rewrites the prepared commit too.
  assert.equal(commitTag(page)[0], 'cccccccccccc');
});

test('mr screen: read-only when pushed (the tag and the time beside Save), when handed over (its own actions) and in any other state; a new factory text and a commit that is not the MR text are shown', async () => {
  const { page } = await openMr(job('T-1', 'pushed'), PUSHED_VIEW);
  assert.deepEqual(page.$('mrText').querySelector('h3')!.children.map((node) => node.textContent), ['The merge request text', 'read-only: pushed', '']);
  assert.deepEqual(['mrBranch', 'mrBase', 'mrTitle', 'mrBody'].map((id) => page.$(id).disabled), [true, true, true, true]);
  assert.deepEqual([saveButton(page, 'Save'), saveTexts(page)], [undefined, [`Pushed at ${hhmm(PASSED_AT)}: the text is read-only now.`]]);

  const handed = await openMr(job('T-1', 'handed_over'), mrView({ editable: false, readonly_reason: 'The branch is in your checkout.', branch_editable: false, base_editable: false }));
  assert.deepEqual(actions(handed.page).map((row) => row[0]), ['Open merge request', 'I opened the MR', 'Refresh MR status', 'Merged — archive']);
  assert.equal(handed.page.$('mrTitle').disabled, true);
  // No merge request recorded: Refresh MR status looks the branch up, joining the timer's read while it is out.
  assert.deepEqual(actions(handed.page).find((row) => row[0] === 'Refresh MR status'), ['Refresh MR status', true, 'Looks the branch up on the host; read every 30 seconds while this screen shows.', 'Off: the merge request is being read from the host.']);
  posts(handed.page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr: null, found: { count: 0 } } });
  await handed.page.flush();
  action(handed.page, 'Refresh MR status').click();
  await handed.page.flush();
  assert.deepEqual(posts(handed.page, 'mr-status').map((request) => request.body), ['{}', '{}']);
  action(handed.page, 'I opened the MR').click();
  await handed.page.flush();
  assert.deepEqual(posts(handed.page, 'handed-done').map((request) => request.body), ['{}']);

  const working = await openMr(job('T-1', 'working'), mrView({ editable: false, readonly_reason: 'The MR text can be edited when the job waits for your review.' }));
  assert.deepEqual(saveTexts(working.page), ['The MR text can be edited when the job waits for your review.']);
  assert.match(working.page.$('mrActions').textContent, /The MR text can be edited when the job waits for your review\./);

  const factoryText = { title: 'feat(T-1): The factory again', body: BODY };
  const kept = await openMr(job('T-1', 'ready_for_human_review'), mrView({ edited: true, factory: factoryText, factory_new_at: PASSED_AT, commit: factoryText, commit_differs: true }));
  assert.match(kept.page.$('mrFactoryNew').textContent, new RegExp(`^The factory wrote a new text \\(${hhmm(PASSED_AT)}\\)`));
  assert.equal(saveTexts(kept.page).at(-1), "The prepared commit's message differs from this text: save it, or use the factory's text.");
  assert.equal(kept.page.document.getElementById('mrBar'), null);
});

test('mr screen: before Clean the tab opens the screen and says when the text comes; the ready row leads to it; the draft is kept across screens; leaving the page unsaved asks first', async () => {
  const { page: early } = await openMr(job('T-1', 'working'), mrView(), { extra: { mr: false } });
  assert.match(early.$('scrMr').querySelector('.mr-none')!.textContent, /^No merge request yet/);
  assert.equal(gets(early, 'api/jobs/app/T-1/mr-view').length, 0);

  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView(), { hash: '#app/T-1' });
  const row = page.$('ready-panel').children as FakeElement[];
  assert.deepEqual(row.map((node) => node.textContent), ['Review', 'Review the merge request', 'Ask for a change', 'Hand over to my checkout']);
  assert.equal(page.$('ready-panel').getAttribute('aria-label'), 'Review');
  row[1]!.click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('scrMr').hidden], ['#app/T-1/mr', false]);
  assert.deepEqual(page.requests.filter((request) => request.method === 'POST'), []);
  type(page, 'mrTitle', 'feat(T-1): A draft');
  page.$('mrTitle').blur();
  page.key('s');
  page.key('m');
  await page.flush();
  assert.equal(page.$('mrTitle').value, 'feat(T-1): A draft');
  let prevented = false;
  const event = page.window.dispatch('beforeunload', { preventDefault: () => { prevented = true; } }) as { returnValue?: unknown };
  assert.deepEqual([event.returnValue, prevented], ['', true]);
});

test('mr screen: a job that arrives with older labels of its merge request actions has the same words, opens the review without a request and sends the same request', async () => {
  const older: Record<string, string> = { 'review-mr': 'Review the MR and push', 'mr-create': 'Create merge request' };
  const row = job('T-1', 'ready_for_human_review') as Job & { actions: Array<{ action: string; label: string }> };
  const labelled = { ...row, actions: row.actions.map((shown) => ({ ...shown, label: older[shown.action] ?? shown.label })) };
  assert.deepEqual(labelled.actions.map(({ label }) => label).filter((label) => Object.values(older).includes(label)).sort(), Object.values(older).sort());
  const { page } = await openMr(labelled, mrView(), { hash: '#app/T-1' });
  assert.deepEqual((page.$('ready-panel').children as FakeElement[]).map((node) => node.textContent), ['Review', 'Review the merge request', 'Ask for a change', 'Hand over to my checkout']);
  page.$('mr-screen-button').click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('scrMr').hidden, page.requests.filter((request) => request.method === 'POST').length], ['#app/T-1/mr', false, 0]);
  for (const label of Object.values(older)) {
    assert.doesNotMatch(page.document.body.textContent, new RegExp(label), label);
  }
  action(page, 'Open merge request').click();
  await page.flush();
  assert.deepEqual([confirmInSlot(page), page.$('confirm-title').textContent, page.$('confirm-ok').textContent, page.document.activeElement === page.$('confirm-cancel')], [true, 'Open merge request app/T-1?', 'Open merge request', true]);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-create').map((request) => request.body), [pushBody()]);
});

test('mr screen: an open merge request is read at once and every 30 seconds while the screen shows: Open, its checks, Merge… off while the host says it cannot merge; Refresh joins the read under way; a new answer replaces the last; hiding or leaving stops it', async () => {
  const opened = job('T-1', 'pushed', { mr: { host: 'github', number: 4, url: URL_1, state: 'open' } });
  const { page } = await openMr(opened, PUSHED_VIEW);
  assert.equal(posts(page, 'mr-status').length, 1);
  // Refresh MR status while the read is out: no second request.
  page.$('mrActions').querySelectorAll('button').find((node) => node.textContent === 'Refresh MR status')!.click();
  await page.flush();
  assert.equal(posts(page, 'mr-status').length, 1);
  posts(page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr, status: { number: 4, url: URL_1, state: 'open', draft: false, mergeable: false, reason: 'it has conflicts with main', pipeline: { state: 'failed', text: '1 failed', url: null } } } });
  await page.flush();
  assert.deepEqual(page.$('mrHost').children.slice(1).map((node) => (node as FakeElement).textContent), ['Merge request #4 is Open.', 'Checks: failed.', 'It cannot be merged: it has conflicts with main.']);
  assert.deepEqual(actions(page).find((row) => row[0] === 'Merge…'), ['Merge…', true, 'Merges it into main on the Git host, as a merge commit.', 'Off: the host says it cannot be merged: it has conflicts with main.']);
  // 30 seconds later: read again; the draft and the screen stay.
  assert.equal(page.tick(30_000), 1);
  await page.flush();
  assert.equal(posts(page, 'mr-status').length, 2);
  // The run's new answer replaces its last one (a later run's reads are its own: the next test).
  posts(page, 'mr-status')[1]!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr, status: { number: 4, url: URL_1, state: 'open', draft: false, mergeable: true } } });
  await page.flush();
  assert.doesNotMatch(page.$('mrHost').textContent, /It cannot be merged/);
  // Hidden: the timer stops without a request; back in view it reads at once again.
  page.document.visibilityState = 'hidden';
  page.document.dispatch('visibilitychange');
  const before = posts(page, 'mr-status').length;
  page.tick(30_000);
  await page.flush();
  assert.equal(posts(page, 'mr-status').length, before);
  page.document.visibilityState = 'visible';
  page.document.dispatch('visibilitychange');
  await page.flush();
  assert.equal(posts(page, 'mr-status').length, before + 1);
  posts(page, 'mr-status').at(-1)!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr } });
  await page.flush();
  // The Stream: no more reads.
  page.key('s');
  await page.flush();
  page.tick(30_000);
  await page.flush();
  assert.equal(posts(page, 'mr-status').length, before + 1);
});

test('mr screen: a handed-over job whose merge request was found shows it as a pushed one does: its status read, Merge… gated by the job\'s rules, Refresh, Merged — archive; no Open merge request', async () => {
  const mr = { host: 'github', number: 6, url: URL_1, state: 'open' };
  const handed = job('T-1', 'handed_over', { mr });
  const { page } = await openMr(handed, mrView({ editable: false, readonly_reason: 'The branch is in your checkout.', branch_editable: false, base_editable: false }));
  assert.equal(posts(page, 'mr-status').length, 1);
  posts(page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr, status: { number: 6, url: URL_1, state: 'open', draft: false, mergeable: true, pipeline: { state: 'running', text: '1 running', url: null } } } });
  await page.flush();
  assert.deepEqual(page.$('mrHost').children.slice(1).map((node) => (node as FakeElement).textContent), ['Merge request #6 is Open.', 'Checks: running.']);
  assert.deepEqual(actions(page).map((row) => [row[0], row[1], row[3]]), [
    ['Merge…', true, 'Off: only an open merge request of a pushed job is merged.'], ['Refresh MR status', false, ''], ['Merged — archive', false, ''],
  ]);
  // Merged on the host: no Merge… and no more reads; Merged — archive stays the way out.
  const { page: merged } = await openMr(job('T-1', 'handed_over', { mr: { ...mr, state: 'merged' } }), mrView({ editable: false }));
  assert.equal(posts(merged, 'mr-status').length, 0);
  assert.deepEqual(actions(merged).map((row) => row[0]), ['Merged — archive']);
  assert.match(merged.$('mrHost').textContent, /Merge request #6 is Merged\./);
});

test('mr screen: a status read that an earlier run of the ticket asked for never lets the new run merge; only the new run\'s own read does', async () => {
  const opened = job('T-1', 'pushed', { mr: { host: 'github', number: 4, url: URL_1, state: 'open' } });
  const { page } = await openMr(opened, PUSHED_VIEW);
  const mergeOff = (): string => actions(page).find((row) => row[0] === 'Merge…')![3];
  const first = posts(page, 'mr-status')[0]!;
  // A new run of the ticket (the same merge request number) while the first run's read is out.
  opened.created_at = '2026-11-02T10:00:00.000Z';
  page.streams.at(-1)!.emit('jobs', { jobs: [opened] });
  await page.flush();
  const yes = { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr, status: { number: 4, url: URL_1, state: 'open', draft: false, mergeable: true } } };
  first.respond(200, yes);
  await page.flush();
  // The new run shows (the detail read after the answer) and reads its own status; the old yes counts for nothing.
  assert.equal(posts(page, 'mr-status').length, 2);
  assert.equal(mergeOff(), 'Off: its status is being read from the host.');
  posts(page, 'mr-status')[1]!.fail();
  await page.flush();
  assert.equal(mergeOff(), 'Off: the host has not said yet whether it can be merged: Refresh MR status reads it.');
  // Refresh MR status for the new run: its own yes turns Merge… on.
  action(page, 'Refresh MR status').click();
  await page.flush();
  posts(page, 'mr-status').at(-1)!.respond(200, yes);
  await page.flush();
  assert.equal(mergeOff(), '');
});

test('mr screen: Merge… is confirmed on the screen with the number and the target; the host\'s refusal shows by the actions; once merged, Archive and no more reads', async () => {
  const opened = job('T-1', 'pushed', { mr: { host: 'github', number: 4, url: URL_1, state: 'open' } });
  const { page } = await openMr(opened, PUSHED_VIEW);
  // No yes of the host yet: off while the status is read, after a failed read, for a status of
  // another merge request and while the host does not know.
  const mergeOff = (): string => actions(page).find((row) => row[0] === 'Merge…')![3];
  assert.equal(mergeOff(), 'Off: its status is being read from the host.');
  posts(page, 'mr-status')[0]!.fail();
  await page.flush();
  assert.equal(mergeOff(), 'Off: the host has not said yet whether it can be merged: Refresh MR status reads it.');
  const refresh = async (status: Record<string, unknown>): Promise<void> => {
    action(page, 'Refresh MR status').click();
    await page.flush();
    posts(page, 'mr-status').at(-1)!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr, status: { url: URL_1, state: 'open', draft: false, ...status } } });
    await page.flush();
  };
  await refresh({ number: 3, mergeable: true });
  assert.equal(mergeOff(), 'Off: the host has not said yet whether it can be merged: Refresh MR status reads it.');
  await refresh({ number: 4, mergeable: null });
  assert.equal(mergeOff(), 'Off: the host does not know yet whether it can be merged: Refresh MR status reads it again.');
  await refresh({ number: 4, mergeable: true, pipeline: { state: 'passed', text: '2 passed', url: null } });
  assert.equal(mergeOff(), '');
  action(page, 'Merge…').click();
  await page.flush();
  assert.deepEqual([confirmInSlot(page), page.$('confirm-title').textContent, page.$('confirm-ok').textContent], [true, 'Merge app/T-1?', 'Merge #4 into main']);
  page.$('confirm-ok').click();
  await page.flush();
  posts(page, 'mr-merge')[0]!.respond(409, { ok: false, error: { code: 'mr_not_mergeable', message: 'GitHub cannot merge pull request #4.' } });
  await page.flush();
  assert.equal(page.$('mrOutcome').textContent, 'mr_not_mergeable: GitHub cannot merge pull request #4.');

  const merged = job('T-1', 'pushed', { mr: { host: 'github', number: 4, url: URL_1, state: 'merged' } });
  const { page: after } = await openMr(merged, PUSHED_VIEW);
  assert.equal(posts(after, 'mr-status').length, 0);
  assert.deepEqual(actions(after).map((row) => row[0]), ['Archive']);
  action(after, 'Archive').click();
  await after.flush();
  assert.deepEqual([confirmInSlot(after), after.$('confirm-title').textContent], [true, 'Archive app/T-1?']);
});

test('mr screen: an automatic landing shows the text read-only and the rail, read again every five seconds while it shows', async () => {
  const steps = [
    { label: 'Tests passed', state: 'done', detail: null }, { label: 'The merge request text is written', state: 'done', detail: null },
    { label: 'Rebase on main', state: 'current', detail: 'Conflicts in 2 files.' }, { label: 'Push the branch and open the merge request', state: 'waiting', detail: null },
  ];
  const { page } = await openMr(job('T-1', 'ready_for_human_review'), mrView({ editable: false }), {
    extra: { delivery: delivery({ auto_land: true, mode: 'automatic', steps, conflict_files: ['a.ts', 'b c.ts'] }) },
  });
  assert.equal(page.document.getElementById('mrTitle'), null);
  assert.equal(page.$('mrTitleShown').textContent, TITLE);
  assert.equal(page.$('mrLanding').querySelector('h3')!.textContent, 'The factory lands it on its own');
  assert.deepEqual(page.$('landingRail').children.map((item) => [(item as FakeElement).className, (item as FakeElement).textContent]), [
    ['rstep done', `Tests passed${hhmm(PASSED_AT)}`], ['rstep done', 'The merge request text is written'], ['rstep current', 'Rebase on mainConflicts in 2 files.'], ['rstep waiting', 'Push the branch and open the merge request'],
  ]);
  assert.equal(page.$('mrLanding').querySelector('.rconflicts')!.textContent, 'Files in conflict (2): a.ts, b c.ts');
  assert.equal(page.document.getElementById('mrActions'), null);
  assert.equal(posts(page, 'mr-status').length, 0);
  const reads = gets(page, 'api/jobs/app/T-1').length;
  assert.equal(page.tick(5_000), 1);
  await page.flush();
  assert.equal(gets(page, 'api/jobs/app/T-1').length, reads + 1);
  page.document.visibilityState = 'hidden';
  page.document.dispatch('visibilitychange');
  page.tick(5_000);
  await page.flush();
  assert.equal(gets(page, 'api/jobs/app/T-1').length, reads + 1);
});

test('mr page: an archived run\'s merge request opens at #archive/<ws>/<ticket>/<run>/mr with its text, its rail and its merge request; a pending update is read again every five seconds', async () => {
  const run = '2026-12-09T09:00:00.000Z';
  const path = `api/jobs/app/T-1/archived-mr?run=${encodeURIComponent(run)}`;
  let pending = true;
  const view = () => ({
    workspace: 'app', ticket: 'T-1', created_at: run, branch: 'T-1-demo', base: 'main', notes: '', text: `${TITLE}\n\n## What\nChanges it.`, mr: { host: 'github', number: 7, url: URL_1, state: 'merged' },
    delivery: delivery({ auto_land: true, mode: 'automatic', update_pending: pending, steps: [{ label: 'Archive the job and its Task', state: 'done', detail: null }, { label: pending ? 'Update the factory' : 'Factory updated', state: pending ? 'current' : 'done', detail: null }] }),
  });
  const page = await loadPage(STATIC_DIR, (asked) => (asked === 'api/jobs' ? { jobs: [] } : asked === path ? view() : undefined));
  page.location.hash = `#archive/app/T-1/${encodeURIComponent(run)}/mr`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  assert.equal(gets(page, path).length, 1);
  const shown = page.$('archived-mr');
  assert.deepEqual([shown.hidden, page.$('job').hidden, page.$('board').hidden], [false, true, true]);
  assert.equal(shown.querySelector('h2')!.textContent, 'T-1: the merge request of an archived run');
  assert.equal(page.$('mrTitleShown').textContent, TITLE);
  assert.match(page.$('landingRail').textContent, /Update the factory/);
  assert.equal(shown.querySelectorAll('a').some((link) => link.href === URL_1), true);
  pending = false;
  assert.equal(page.tick(5_000), 1);
  await page.flush();
  assert.match(page.$('landingRail').textContent, /Factory updated/);
  assert.equal(page.tick(5_000), 0);
  // Back: the board, the page hidden.
  shown.querySelector('[data-back]')!.click();
  await page.flush();
  assert.deepEqual([shown.hidden, page.location.hash], [true, '#board']);
});

test('mr page: the landing card says "Merged outside the factory" for a merge that the factory did not make, archived with and without a running update and live, with the place and both sentences at the step; else the factory landed it', async () => {
  const NO_CHECK = 'The factory has no record that it merged this itself. Its records hold no check before that.';
  const landed = (outside: boolean, update: boolean): Record<string, unknown> => delivery({
    auto_land: true, mode: 'automatic', update_pending: update, merged_outside_factory: outside,
    steps: [outside ? { label: 'Merged on GitHub', state: 'done', detail: NO_CHECK } : { label: 'Merged after the checks passed', state: 'done', detail: null }, { label: 'Archive the job and its Task', state: 'done', detail: null }],
  });
  const shownIn = (page: Page): unknown[] => {
    const step = page.$('landingRail').querySelector('li')!;
    return [page.$('mrLanding').querySelector('h3')!.textContent, step.querySelector('b')!.textContent, step.querySelector('.rdetail')?.textContent];
  };
  const outside = ['Merged outside the factory', 'Merged on GitHub', NO_CHECK];
  for (const [merged, update, expected] of [
    [true, false, outside], [true, true, outside], [false, false, ['The factory landed it on its own', 'Merged after the checks passed', undefined]],
  ] as const) {
    const page = await loadPage(STATIC_DIR, (asked) => (asked === 'api/jobs' ? { jobs: [] } : asked === archivePath(RUN) ? { ...archivedMerge(), delivery: landed(merged, update) } : undefined));
    page.location.hash = archiveHash(RUN);
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    assert.deepEqual(shownIn(page), expected, JSON.stringify([merged, update]));
    assert.equal(page.$('mrLanding').textContent.includes('still updating its install'), update);
  }
  const merged = job('T-1', 'pushed', { mr: { host: 'github', number: 7, url: URL_1, state: 'merged' } });
  const live = await openMr(merged, PUSHED_VIEW, { extra: { delivery: landed(true, false) } });
  assert.deepEqual(shownIn(live.page), outside);
});

// ---------- The messages of an archived run ----------

// The browser's clock, which the test turns on; a time of its day, or of one before, in the browser's zone.
const local = (hour: number, minute: number, daysAgo = 0): string => new Date(2026, 10, 5 - daysAgo, hour, minute).toISOString();
const clockOf = (clock: { now: string }): DateConstructor => class extends Date {
  constructor(...given: unknown[]) {
    super(...(given.length === 0 ? [clock.now] : given) as [string]);
  }

  static override now(): number {
    return Date.parse(clock.now);
  }
} as DateConstructor;
const told = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ step: 'tell_team', status: 'pending', attempts: 0, attempted_at: null, next_at: null, reason: null, text: 'T-1 is merged', ...extra });

// An archived run's page whose answers are answer's at the moment, at clock.now; lines: the text of each
// message's line, with its colour's class.
async function openArchived(answer: { messages?: unknown; mr?: unknown; update?: boolean }, clock = { now: local(12, 21) }) {
  const path = `api/jobs/app/T-1/archived-mr?run=${encodeURIComponent(RUN)}`;
  const view = () => ({
    workspace: 'app', ticket: 'T-1', created_at: RUN, branch: 'T-1-demo', base: 'main', notes: '', text: `${TITLE}\n\n${BODY}`, mr: answer.mr === undefined ? { host: 'github', number: 7, url: URL_1, state: 'merged' } : answer.mr,
    delivery: delivery({ update_pending: answer.update === true }), ...(answer.messages === undefined ? {} : { messages: answer.messages }),
  });
  const page = await loadPage(STATIC_DIR, (asked) => (asked === 'api/jobs' ? { jobs: [] } : asked === path ? view() : undefined), undefined, { Date: clockOf(clock) });
  page.location.hash = `#archive/app/T-1/${encodeURIComponent(RUN)}/mr`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const shown = page.$('archived-mr');
  const card = (title: string): FakeElement | undefined => shown.querySelectorAll('.card2').find((node) => node.querySelector('h3')!.textContent === title);
  const lines = (title = 'Merge request'): string[] => (card(title)?.querySelectorAll('.mr-host') ?? []).map((node) => `${(node.children[0] as FakeElement).className}|${node.children[0]!.textContent}`);
  // The read of the timer that is due, whose number of timers it answers.
  const turn = async (): Promise<number> => {
    const fired = page.tick(5_000);
    await page.flush();
    return fired;
  };
  return { page, shown, card, lines, turn, reads: () => gets(page, path).length };
}

test('mr page: an archived run\'s messages stand at the end of its card "Merge request", each in words: when it was sent and at which try, why not and when next, or why not and how often it was tried', async () => {
  const at = local(12, 20);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ status: 'sent', attempts: 1, attempted_at: at }, '|Tell team: sent today at 12:20.'],
    [{ status: 'sent', attempts: 2, attempted_at: at }, '|Tell team: sent today at 12:20, at the second try.'],
    [{ status: 'sent', attempts: 3, attempted_at: at }, '|Tell team: sent today at 12:20, at the third try.'],
    [{ status: 'sent', attempts: 1, attempted_at: local(9, 5, 1) }, '|Tell team: sent 2026-11-04 at 09:05.'],
    [{ status: 'sent' }, '|Tell team: sent.'],
    [{}, '|Tell team: not sent yet.'],
    [{ attempts: 1, attempted_at: at, next_at: local(12, 25), reason: 'No answer within ten seconds.' }, '|Tell team: not sent yet: No answer within ten seconds. Next try at 12:25.'],
    [{ attempts: 1, attempted_at: at, next_at: local(12, 25) }, '|Tell team: not sent yet. Next try at 12:25.'],
    // A time that is over, or is now, is no longer said; nor is there one after the third try.
    [{ attempts: 1, attempted_at: at, next_at: local(12, 21), reason: 'No answer within ten seconds.' }, '|Tell team: not sent yet: No answer within ten seconds.'],
    [{ attempts: 3, attempted_at: at, reason: '' }, '|Tell team: not sent yet.'],
    [{ status: 'failed', attempts: 1, attempted_at: at, reason: 'The address answered 404.' }, 'err-text|Tell team: not sent: The address answered 404. It was tried once.'],
    [{ status: 'failed', attempts: 2, attempted_at: at, reason: 'The address answered 404: no channel' }, 'err-text|Tell team: not sent: The address answered 404: no channel. It was tried twice.'],
    [{ status: 'failed', attempts: 3, attempted_at: at, reason: 'The address answered 404: gone!' }, 'err-text|Tell team: not sent: The address answered 404: gone! It was tried three times.'],
    [{ status: 'failed', attempts: 3, attempted_at: at }, 'err-text|Tell team: not sent. It was tried three times.'],
    [{ attempts: 3, attempted_at: at, reason: 'The address answered 404: gone!' }, '|Tell team: not sent yet: The address answered 404: gone!'],
  ];
  const { card, lines, shown } = await openArchived({ messages: cases.map(([extra]) => told(extra)) });
  assert.deepEqual(lines(), cases.map(([, words]) => words));
  // At the end of the card, after the merge request; a fold for those that were sent alone.
  assert.deepEqual(card('Merge request')!.children.slice(0, 4).map((node) => node.textContent.slice(0, 30)), ['Merge request', '#7, merged', URL_1.slice(0, 30), 'Tell team: sent today at 12:20']);
  assert.deepEqual(shown.querySelectorAll('.mr-host').map((node) => node.querySelector('details') !== null), cases.map(([{ status }]) => status === 'sent'));
  assert.equal(card('Messages'), undefined);
});

test('mr page: the text of a message that was sent is plain text in a closed fold; a run without a merge request has its messages in a card of their own under how it landed, one without messages has no such card, and a record that could not be read is said', async () => {
  const text = 'T-1 &lt;is&gt; <b>merged</b>\nhttps://github.com/acme/app/pull/1';
  const messages = [told({ step: 'tell_all_of-them', status: 'sent', attempts: 1, attempted_at: local(12, 20), text })];
  const byHand = await openArchived({ mr: null, messages });
  const [fold] = byHand.shown.querySelectorAll('details');
  assert.deepEqual([byHand.lines('Messages'), fold!.open, fold!.querySelector('summary')!.textContent, fold!.children[1]!.textContent, (fold!.children[1] as FakeElement).children.length], [
    ['|Tell all of them: sent today at 12:20.'], false, 'The message', text, 1,
  ]);
  const titles = ({ shown }: typeof byHand): string[] => shown.querySelectorAll('.card2 h3').map((node) => node.textContent);
  assert.deepEqual(titles(byHand).slice(-2), ['Landed by hand', 'Messages']);
  assert.deepEqual(titles(await openArchived({ mr: null })).slice(-2), ['The merge request text', 'Landed by hand']);
  const broken = 'The record of the messages could not be read: see landing-messages.json in the archived job\'s folder.';
  for (const [mr, title] of [[undefined, 'Merge request'], [null, 'Messages']] as const) {
    const opened = await openArchived({ mr, messages: 'broken' });
    assert.deepEqual([(opened.card(title)!.children.at(-1) as FakeElement).className.split(' ')[0], opened.card(title)!.children.at(-1)!.textContent, await opened.turn()], ['err-text', broken, 0]);
  }
});

test('mr page: an archived run is read again every five seconds while the update of the factory or a message is pending, until both are settled; a fold that is open, the focus and the scroll stay', async () => {
  const clock = { now: local(12, 21) };
  const sent = told({ step: 'tell_ops', status: 'sent', attempts: 1, attempted_at: local(12, 20) });
  const waits = told({ attempts: 1, attempted_at: local(12, 20), next_at: local(12, 25), reason: 'No answer within ten seconds.' });
  const answer: Parameters<typeof openArchived>[0] = { update: true, messages: [sent, waits] };
  const { page, shown, lines, turn, reads } = await openArchived(answer, clock);
  const fold = (): FakeElement => shown.querySelector('details')!;
  fold().open = true;
  fold().querySelector('summary')!.focus();
  (shown.querySelector('.form2') as unknown as { scrollTop: number }).scrollTop = 120;
  const before = fold();
  assert.deepEqual([await turn(), reads()], [1, 2]);
  assert.notEqual(fold(), before);
  assert.deepEqual([fold().open, page.document.activeElement === fold().querySelector('summary'), (shown.querySelector('.form2') as unknown as { scrollTop: number }).scrollTop], [true, true, 120]);
  // The way back and the merge request's link keep the focus as well.
  for (const control of ['[data-back]', 'a.mono']) {
    const old = shown.querySelector(control)!;
    old.focus();
    await turn();
    assert.deepEqual([shown.querySelector(control) !== old, page.document.activeElement === shown.querySelector(control)], [true, true], control);
  }
  const from = reads();
  // The update alone is done, then the time of the next try is over, then the update alone is pending.
  answer.update = false;
  assert.deepEqual([await turn(), reads(), lines()[1]], [1, from + 1, '|Tell team: not sent yet: No answer within ten seconds. Next try at 12:25.']);
  clock.now = local(12, 25);
  assert.deepEqual([await turn(), reads(), lines()[1]], [1, from + 2, '|Tell team: not sent yet: No answer within ten seconds.']);
  // In the background nothing is read, not even by the timer that was set in view; back in view the reading
  // goes on, for the message alone too.
  const inView = reads();
  page.document.visibilityState = 'hidden';
  page.document.dispatch('visibilitychange');
  await turn();
  assert.deepEqual([reads(), await turn(), reads()], [inView, 0, inView]);
  page.document.visibilityState = 'visible';
  page.document.dispatch('visibilitychange');
  assert.deepEqual([await turn(), reads(), await turn(), reads()], [1, inView + 1, 1, inView + 2]);
  answer.update = true;
  answer.messages = [sent, told({ status: 'failed', attempts: 3, attempted_at: local(12, 40), reason: 'The address answered 404.' })];
  assert.deepEqual([await turn(), lines()[1]], [1, 'err-text|Tell team: not sent: The address answered 404. It was tried three times.']);
  answer.update = false;
  assert.equal(await turn(), 1);
  const settled = reads();
  assert.deepEqual([await turn(), reads()], [0, settled]);
  page.document.dispatch('visibilitychange');
  await page.flush();
  assert.equal(reads(), settled);
});

test('mr page: messages whose IDs are parts of one another keep their folds apart when the page is read again', async () => {
  const steps = ['tell_team', 'tell_team-summary', 'summary-tell_team', 'summary'];
  const { page, shown, turn } = await openArchived({ update: true, messages: steps.map((step) => told({ step, status: 'sent', attempts: 1, attempted_at: local(12, 20) })) });
  const folds = (): FakeElement[] => shown.querySelectorAll('details');
  const ids = folds().flatMap((fold) => [fold.id, fold.querySelector('summary')!.id]);
  assert.equal(new Set(ids).size, 2 * steps.length, ids.join(' '));
  for (const index of steps.keys()) {
    folds().forEach((fold, at) => {
      fold.open = at === index;
    });
    folds()[index]!.querySelector('summary')!.focus();
    await turn();
    assert.deepEqual([folds().map((fold) => fold.open), page.document.activeElement === folds()[index]!.querySelector('summary')], [steps.map((_step, at) => at === index), true], steps[index]);
  }
});

test('mr page: the reading of an archived run with a pending message stops when its page closes, also with an answer under way', async () => {
  const { page, shown, turn, reads } = await openArchived({ messages: [told()] });
  assert.deepEqual([await turn(), reads()], [1, 2]);
  assert.equal(page.tick(5_000), 1);
  shown.querySelector('[data-back]')!.click();
  await page.flush();
  assert.deepEqual([shown.hidden, await turn(), reads()], [true, 0, 3]);

  const waiting = await openArchived({ messages: [told()] });
  waiting.shown.querySelector('[data-back]')!.click();
  await page.flush();
  assert.deepEqual([await waiting.turn(), waiting.reads()], [0, 1]);
});

// ---------- The results of an archived run (web/archived-results.ts) ----------

const NEXT_RUN = '2026-11-02T10:00:00.000Z';
const VISIT = '20261101T101600000Z-00000021';
const archiveHash = (run: string): string => `#archive/app/T-1/${encodeURIComponent(run)}/mr`;
const archivePath = (run: string): string => `api/jobs/app/T-1/archived-mr?run=${encodeURIComponent(run)}`;
const archivedMerge = (update = false): Record<string, unknown> => ({
  workspace: 'app', ticket: 'T-1', created_at: RUN, branch: 'T-1-demo', base: 'main', notes: '', text: `${TITLE}\n\n${BODY}`, mr: { host: 'github', number: 7, url: URL_1, state: 'merged' }, delivery: delivery({ update_pending: update }),
});
const saved = (step: string, result: Record<string, unknown>): Record<string, unknown> =>
  ({ step, state: 'saved', result: { attempt: VISIT, iteration: 0, status: 'pass', summary: '', error: null, findings: [], left_out: 0, ...result } });
const gap = (step: string, how: string): Record<string, unknown> => ({ step, state: how, result: null });
const resultsOf = (steps: unknown, run = RUN): Record<string, unknown> => ({ kind: 'results', workspace: 'app', ticket: 'T-1', created_at: run, steps });
const drawing = (...paths: string[]): Record<string, unknown> => saved('draw', { summary: 'Drawn.', exit_code: 0, files: paths.map((path) => ({ path, bytes: 12 })) });
const says = (text: string): Record<string, unknown> => ({ severity: 'advice', path: 'src/letter.ts', line: 3, text, source: 'theme' });

interface ArchivePage {
  page: Page;
  shown: FakeElement;
  // The reads of a run's page so far, and those of files, of one view.
  asked(run?: string): FetchRequest[];
  files(view?: string): URLSearchParams[];
  fileReads(): FetchRequest[];
  answer(request: FetchRequest, status: number, body: unknown): Promise<void>;
  go(hash: string): Promise<void>;
  retry(): FakeElement | undefined;
}

// The page at a run's address, whose reads the test answers itself.
async function openArchive(run = RUN, hash = archiveHash(run)): Promise<ArchivePage> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const shown = page.$('archived-mr');
  const fileReads = (): FetchRequest[] => page.requests.filter(({ path }) => path.includes('/step-file?'));
  return {
    page, shown, fileReads,
    asked: (of = run) => gets(page, archivePath(of)),
    files: (view = 'info') => fileReads().map(({ path }) => new URL(path, 'http://page/').searchParams).filter((query) => query.get('view') === view),
    async answer(request, status, body) {
      request.respond(status, body);
      await page.flush();
    },
    async go(next) {
      page.location.hash = next;
      page.window.dispatch('hashchange');
      await page.flush();
    },
    retry: () => shown.querySelectorAll('button').find((node) => node.textContent === 'Retry'),
  };
}
const stepsShown = (shown: FakeElement): Array<[string, string]> => shown.querySelectorAll('.block').map((block) => [block.dataset.ownStep!, block.querySelector('.bh')!.textContent]);
const failedWords = (run = RUN, status = 404): string => `The archived run cannot be read: ${archivePath(run)}: HTTP ${status}. It may have been removed from the state folder.`;

test('archived run: the page of results shows each step open in its order, with its words, comments, judgement, answer, exit code and files, and says why a step has none; it has no merge request, no action and no message box', async () => {
  const { page, shown, asked, files, answer, fileReads } = await openArchive();
  assert.equal(shown.getAttribute('aria-label'), 'Archived run');
  await answer(asked()[0]!, 200, resultsOf([
    saved('theme', { summary: 'A **calm** letter.', status: 'fail', error: 'It asks for 2 changes.', changes_requested: 2, findings: [says('[change] Shorten it.'), says('[change] Name the place.')], left_out: 1, files: [{ path: 'letter.md', bytes: 12 }] }),
    saved('read_it', { summary: 'Fine.', findings: [says('[question] Who reads it?'), says('[follow_up] Name the reader.'), says('No mark here.')], left_out: 3 }), saved('like_it', { summary: 'Too loud.', status: 'fail', error: 'The answer is No.', answer: 'no' }), saved('send_it', { answer: 'yes' }),
    gap('extra', 'left_out'), saved('draw', { summary: 'one\ntwo', exit_code: 0, files: [{ path: 'art/cover.png', bytes: 2048 }] }), saved('count', { summary: 'Not found.', status: 'fail', error: 'It ended with exit code 3.', exit_code: 3 }),
    saved('stop_it', { status: 'fail', error: 'It was cut off.', exit_code: null }), gap('listen', 'unavailable'), gap('ending', 'not_run'),
  ]));
  assert.deepEqual([shown.querySelector('h2')!.textContent, shown.querySelector('.crumbs')!.textContent, /^The run started 2026-11-01 \d\d:\d\d.* in app; the job is archived\.$/u.test(shown.querySelector('.lede')!.textContent)], ['T-1: results of an archived run', 'Board›T-1', true]);
  assert.deepEqual(stepsShown(shown), [
    ['theme', 'Theme asks for 2 changes'], ['read_it', 'Read it 3 comments'], ['like_it', 'Like it You said No'], ['send_it', 'Send it You said Yes'], ['extra', 'Extra Left out.'], ['draw', 'Draw exit code 0'],
    ['count', 'Count failed: It ended with exit code 3. · exit code 3'], ['stop_it', 'Stop it failed: It was cut off. · no exit code'], ['listen', 'Listen Result is unavailable.'], ['ending', 'Ending Did not run.'],
  ]);
  const block = (step: string): FakeElement => shown.querySelector(`[data-own-step="${step}"]`)!;
  assert.deepEqual([block('theme').querySelector('.summary')!.textContent, block('like_it').querySelector('.summary')!.textContent, block('draw').querySelector('pre.raw')!.textContent, block('count').querySelector('pre.raw')!.textContent], ['A calm letter.', 'Too loud.', 'one\ntwo', 'Not found.']);
  // The kind of a comment is a tag, in place of the mark and the severity.
  const comments = (step: string): Array<Array<string | undefined>> => block(step).querySelectorAll('li.finding').map((node) => ['.kind', '.sev', '.problem'].map((selector) => node.querySelector(selector)?.textContent));
  assert.deepEqual([comments('theme'), block('theme').querySelector('.path')!.textContent], [[['Change', undefined, 'Shorten it.'], ['Change', undefined, 'Name the place.']], 'src/letter.ts:3']);
  assert.deepEqual(comments('read_it'), [['Question', undefined, 'Who reads it?'], ['Follow-up', undefined, 'Name the reader.'], [undefined, 'advice', 'No mark here.']]);
  assert.deepEqual([block('theme'), block('read_it'), block('draw')].map((node) => /\d+ more .*$/u.exec(node.textContent)?.[0]), ['1 more comment was left out.', '3 more comments were left out.', undefined]);
  // Each file is read of this run and this visit.
  assert.deepEqual(files().map((query) => [query.get('run'), query.get('attempt'), query.get('iteration'), query.get('path')]), [[RUN, VISIT, '0', 'letter.md'], [RUN, VISIT, '0', 'art/cover.png']]);
  await answer(fileReads()[1]!, 200, { kind: 'picture', type: 'image/png' });
  await answer(fileReads()[0]!, 410, '');
  assert.equal(block('theme').querySelector('.step-file-note')!.textContent, 'File is unavailable.');
  assert.match(block('draw').querySelector('.step-file-picture img')!.src, /step-file\?.*view=preview/u);
  // The way back and the files are all that it offers.
  assert.deepEqual(shown.querySelectorAll('button').map((node) => node.textContent), ['Board', 'Download']);
  assert.deepEqual([shown.querySelector('textarea'), shown.querySelector('#mrTitleShown'), page.tick(5_000)], [null, null, 0]);
});

test('archived run: a workflow without a step says so; results that cannot be read say it with Retry, which reads the address again, once at a time, and gives the focus back', async () => {
  const none = await openArchive();
  await none.answer(none.asked()[0]!, 200, resultsOf([]));
  assert.deepEqual([none.shown.querySelector('.grid')!.textContent, none.retry()], ['No workflow steps to show.', undefined]);

  const { page, shown, asked, answer, retry } = await openArchive();
  await answer(asked()[0]!, 200, resultsOf(null));
  assert.deepEqual([shown.querySelector('h2')!.textContent, shown.querySelector('.grid p')!.textContent], ['T-1: results of an archived run', 'The saved workflow results are unavailable.']);
  retry()!.focus();
  retry()!.click();
  retry()!.click();
  await page.flush();
  assert.equal(asked().length, 2);
  await answer(asked()[1]!, 200, resultsOf(null));
  assert.equal(page.document.activeElement, retry());
  // A read that fails keeps this answer, with its own sentence and Retry above it.
  retry()!.click();
  await page.flush();
  await answer(asked()[2]!, 500, '');
  assert.deepEqual([shown.querySelector('.err-text')!.textContent, shown.querySelectorAll('button').map((node) => node.textContent), shown.querySelector('.grid p')!.textContent], [failedWords(RUN, 500), ['Board', 'Retry', 'Retry'], 'The saved workflow results are unavailable.']);
  retry()!.focus();
  retry()!.click();
  await page.flush();
  await answer(asked()[3]!, 200, resultsOf([gap('draw', 'not_run')]));
  assert.deepEqual([stepsShown(shown), retry(), shown.querySelector('.err-text')], [[['draw', 'Draw Did not run.']], undefined, null]);
  assert.equal(page.document.activeElement, shown.querySelector('[data-back]'));
});

test('archived run: a read that failed says so with Retry on both kinds of page; Retry sends nothing while a read runs and then shows what the address has', async () => {
  for (const [view, heading] of [[resultsOf([gap('draw', 'left_out')]), 'T-1: results of an archived run'], [archivedMerge(), 'T-1: the merge request of an archived run']] as const) {
    const { page, shown, asked, answer, retry } = await openArchive();
    assert.deepEqual([shown.querySelector('.dempty')!.textContent, retry(), page.document.activeElement], ['Reading the archived run…', undefined, shown.querySelector('[data-back]')]);
    await answer(asked()[0]!, 404, '');
    assert.deepEqual([shown.querySelector('.err-text')!.textContent, page.document.activeElement], [failedWords(), shown.querySelector('[data-back]')]);
    assert.equal(page.tick(5_000), 0);
    retry()!.focus();
    retry()!.click();
    retry()!.click();
    await page.flush();
    assert.deepEqual([asked().length, shown.querySelector('.err-text')!.textContent], [2, failedWords()]);
    await answer(asked()[1]!, 404, '');
    assert.equal(page.document.activeElement, retry());
    retry()!.click();
    await page.flush();
    await answer(asked()[2]!, 200, view);
    assert.deepEqual([shown.querySelector('h2')!.textContent, shown.querySelector('.err-text'), retry(), page.document.activeElement], [heading, null, undefined, shown.querySelector('[data-back]')]);
  }
});

test('archived run: a refresh that fails behind a shown merge request leaves it with the sentence and Retry above, keeps the focus and goes on every five seconds; the next answer takes the sentence away', async () => {
  const { page, shown, asked, answer, retry } = await openArchive();
  await answer(asked()[0]!, 200, archivedMerge(true));
  const link = (): FakeElement => shown.querySelector('a.mono')!;
  link().focus();
  assert.equal(page.tick(5_000), 1);
  await answer(asked()[1]!, 503, '');
  assert.deepEqual([shown.querySelector('.err-text')!.textContent, page.$('mrTitleShown').textContent, page.document.activeElement === link()], [failedWords(RUN, 503), TITLE, true]);
  const head = shown.querySelector('.arc-head')!;
  assert.deepEqual([head.contains(retry()!), head.contains(page.$('mrTitleShown'))], [true, false]);
  // Retry reads at once, beside the timer, which keeps its time.
  retry()!.click();
  await page.flush();
  assert.equal(asked().length, 3);
  await answer(asked()[2]!, 503, '');
  assert.equal(page.tick(5_000), 1);
  await answer(asked()[3]!, 200, archivedMerge(true));
  assert.deepEqual([shown.querySelector('.err-text'), retry(), page.document.activeElement === link()], [null, undefined, true]);
  assert.equal(page.tick(5_000), 1);
  await answer(asked()[4]!, 200, archivedMerge());
  assert.deepEqual([page.tick(5_000), asked().length], [0, 5]);
});

test('archived run: the refresh of a pending landing sends nothing while Retry still reads when it is due, whose late answer counts and starts the next five seconds', async () => {
  const { page, shown, asked, answer, retry } = await openArchive();
  await answer(asked()[0]!, 200, archivedMerge(true));
  assert.equal(page.tick(5_000), 1);
  await answer(asked()[1]!, 503, '');
  retry()!.click();
  await page.flush();
  assert.deepEqual([page.tick(5_000), asked().length], [1, 3]);
  await page.flush();
  // The timer that came due is not set again before the answer.
  assert.deepEqual([page.tick(5_000), asked().length], [0, 3]);
  await answer(asked()[2]!, 200, archivedMerge(true));
  assert.deepEqual([shown.querySelector('.err-text'), retry()], [null, undefined]);
  assert.deepEqual([page.tick(5_000), asked().length], [1, 4]);
});

test('archived run: a Retry that finds the landing done before the next refresh is due ends the refresh, also one that finds results', async () => {
  for (const [view, heading] of [[archivedMerge(), 'T-1: the merge request of an archived run'], [resultsOf([gap('draw', 'left_out')]), 'T-1: results of an archived run']] as const) {
    const { page, shown, asked, answer, retry } = await openArchive();
    await answer(asked()[0]!, 200, archivedMerge(true));
    assert.equal(page.tick(5_000), 1);
    await answer(asked()[1]!, 503, '');
    retry()!.click();
    await page.flush();
    await answer(asked()[2]!, 200, view);
    assert.deepEqual([page.tick(5_000), asked().length], [0, 3]);
    await page.flush();
    assert.deepEqual([shown.querySelector('h2')!.textContent, shown.querySelector('.err-text')], [heading, null]);
  }
});

test('archived run: a reply after the page was left, or for the archive that was shown before, changes nothing; each of two archives of one ticket reads its own files, and the reads of the one before stop', async () => {
  const left = await openArchive();
  left.shown.querySelector('[data-back]')!.click();
  await left.page.flush();
  await left.answer(left.asked()[0]!, 200, resultsOf([drawing('one.txt')]));
  assert.deepEqual([left.shown.hidden, left.shown.querySelector('.block'), left.fileReads().length], [true, null, 0]);

  const { page, shown, asked, files, fileReads, answer, go } = await openArchive();
  await go(archiveHash(NEXT_RUN));
  assert.equal(shown.querySelector('.dempty')!.textContent, 'Reading the archived run…');
  await answer(asked(RUN)[0]!, 200, resultsOf([drawing('one.txt')]));
  assert.deepEqual([shown.querySelector('.block'), fileReads().length], [null, 0]);
  await answer(asked(NEXT_RUN)[0]!, 200, resultsOf([drawing('one.txt')], NEXT_RUN));
  assert.deepEqual(files().map((query) => query.get('run')), [NEXT_RUN]);

  // The other archive has a file of the same visit, whose read is its own.
  await go(archiveHash(RUN));
  assert.equal(fileReads()[0]!.signal!.aborted, true);
  await answer(asked(RUN)[1]!, 200, resultsOf([drawing('one.txt')]));
  assert.deepEqual(files().map((query) => query.get('run')), [NEXT_RUN, RUN]);
  await answer(fileReads()[0]!, 410, '');
  const row = (): FakeElement => shown.querySelector('.step-file')!;
  assert.equal(row().querySelector('.step-file-note')!.textContent, '');
  await answer(fileReads()[1]!, 200, { kind: 'text', type: 'text/plain; charset=utf-8' });
  row().querySelectorAll('button').find((node) => node.textContent === 'Read text')!.click();

  // Leaving takes the rows away and stops what they read. An answer that comes all the same is dropped.
  await page.flush();
  assert.equal(files('preview').length, 1);
  shown.querySelector('[data-back]')!.click();
  await page.flush();
  assert.equal(fileReads()[2]!.signal!.aborted, true);
  await answer(fileReads()[2]!, 200, 'Dear reader');
  assert.deepEqual([shown.hidden, shown.querySelector('.step-file'), shown.textContent.includes('Dear reader'), fileReads().length], [true, null, false, 3]);
  // Coming back reads the page and its file again.
  await go(archiveHash(RUN));
  await answer(asked(RUN)[2]!, 200, resultsOf([drawing('one.txt')]));
  assert.equal(files().length, 3);
});

test('archived run: the files of a run that the job page showed before its Archive are read anew, although that page left their rows behind', async () => {
  const row = job('T-1', 'completed', { iteration: 0, own_workflow: { result: 'Drawn.' } });
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [row] } : path === 'api/jobs/app/T-1' ? { job: row, iterations: [], mr: false, mr_title: null, gate: false, history: [], ledger: [], confirm_actions: [], delivery: delivery() } : undefined));
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('job', { job: row, iterations: [], mr: false, mr_title: null, gate: false, history: [], ledger: [], confirm_actions: [], delivery: delivery() });
  stream.emit('entries', { line: 1, entries: [{ k: '1', t: 'own_step', step: 'draw', it: 0, who: 'factory', ts: RUN, summary: 'Drawn.', comments: 0, to_fix: 0, findings: [], exit_code: 0, error: null, files: [{ path: 'one.txt', bytes: 12 }], attempt: VISIT }] });
  await page.flush();
  const reads = (): FetchRequest[] => page.requests.filter(({ path }) => path.includes('/step-file?'));
  assert.equal(reads().length, 1);
  page.location.hash = archiveHash(RUN);
  page.window.dispatch('hashchange');
  await page.flush();
  gets(page, archivePath(RUN))[0]!.respond(200, resultsOf([drawing('one.txt')]));
  await page.flush();
  assert.deepEqual([reads().length, page.$('archived-mr').querySelector('.step-file-note')!.textContent], [2, '']);
  reads()[1]!.respond(200, { kind: 'text', type: 'text/plain; charset=utf-8' });
  await page.flush();
  const download = (): FakeElement => page.$('archived-mr').querySelectorAll('button').find((node) => node.textContent === 'Download')!;
  assert.ok(download());
});

test('archived run: a menu that the job page left open closes over the page of results without touching its files, and a move straight to the job page takes their rows away', async () => {
  const row = job('T-1', 'completed', { iteration: 0, own_workflow: { result: 'Drawn.' } });
  const detail = { job: row, iterations: [], mr: false, mr_title: null, gate: false, history: [], ledger: [], confirm_actions: [], delivery: delivery() };
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [row] } : path === 'api/jobs/app/T-1' ? detail : undefined));
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('job', detail);
  await page.flush();
  page.$('jhead').querySelector('[data-jobmenu]')!.click();
  assert.equal(page.$('jhead').querySelector('[data-jobmenu]')!.getAttribute('aria-expanded'), 'true');
  const go = async (hash: string): Promise<void> => {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
  };
  await go(archiveHash(RUN));
  gets(page, archivePath(RUN))[0]!.respond(200, resultsOf([drawing('one.txt')]));
  await page.flush();
  const reads = (): FetchRequest[] => page.requests.filter(({ path }) => path.includes('/step-file?'));
  reads()[0]!.respond(200, { kind: 'text', type: 'text/plain; charset=utf-8' });
  await page.flush();
  const shown = page.$('archived-mr');
  shown.querySelectorAll('button').find((node) => node.textContent === 'Read text')!.click();
  await page.flush();
  assert.equal(reads().length, 2);
  assert.deepEqual([reads()[1]!.signal!.aborted, new URLSearchParams(reads()[1]!.path.split('?')[1]).get('run')], [false, RUN]);
  reads()[1]!.respond(200, 'Dear reader');
  await page.flush();
  assert.equal(shown.textContent.includes('Dear reader'), true);

  await go('#app/T-1');
  assert.deepEqual([shown.hidden, shown.querySelector('.step-file')], [true, null]);
});

test('mr client: a landed card of an archived run opens its merge request; one without an archived run opens the archived Task', async () => {
  const landing = (ticket: string, archived: boolean) => ({ workspace: 'app', ticket, title: `Title of ${ticket}`, created_at: RUN, merged_at: new Date().toISOString(), landing: null, archived_run: archived });
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [], landings: [landing('T-1', true), landing('T-2', false)] } : undefined));
  page.location.hash = '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [], landings: [landing('T-1', true), landing('T-2', false)] });
  stream.emit('workspaces', { workspaces: [] });
  stream.emit('tickets', { tickets: [], archived: [{ workspace: 'app', ticket: 'T-2', title: 'Title of T-2' }] });
  await page.flush();
  const card = (key: string): FakeElement => page.$('cols').all().find((item) => item.classList?.contains('landed') && item.dataset.key === key)!;
  assert.deepEqual([card('app/T-1').dataset.archive, card('app/T-1').dataset.archiveRun, card('app/T-2').dataset.task], ['app/T-1', RUN, 'app/T-2']);
  card('app/T-1').click();
  await page.flush();
  assert.equal(page.location.hash, `#archive/app/T-1/${encodeURIComponent(RUN)}/mr`);
  assert.equal(gets(page, `api/jobs/app/T-1/archived-mr?run=${encodeURIComponent(RUN)}`).length, 1);
});

test('mr client: from another device Merge… on the screen asks "Type <ticket> to continue" and sends confirm only after the exact ticket; the timer\'s reads never ask, Refresh asks when the server lists mr-status', async () => {
  const opened = job('T-1', 'pushed', { mr: { host: 'github', number: 4, url: URL_1, state: 'open' } });
  const { page } = await openMr(opened, PUSHED_VIEW, { remote: true });
  posts(page, 'mr-status')[0]?.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', mr: opened.mr, status: { number: 4, url: URL_1, state: 'open', draft: false, mergeable: true } } });
  await page.flush();
  action(page, 'Merge…').click();
  await page.flush();
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page, 'mr-merge').length, 0);
  assert.deepEqual([page.$('remote-confirm').hidden, page.$('remote-confirm-title').textContent], [false, 'Type T-1 to continue']);
  type(page, 'remote-confirm-input', 'T-10');
  assert.equal(page.$('remote-confirm-ok').disabled, true);
  type(page, 'remote-confirm-input', 'T-1');
  page.$('remote-confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-merge').map((request) => request.body), ['{"confirm":"T-1"}']);

  // The server lists mr-status: the timer reads nothing; Refresh asks for the ticket.
  const { page: asking } = await openMr(opened, PUSHED_VIEW, { remote: true, confirmActions: ['mr-status'] });
  assert.equal(posts(asking, 'mr-status').length, 0);
  asking.$('mrActions').querySelectorAll('button').find((node) => node.textContent === 'Refresh MR status')!.click();
  await asking.flush();
  assert.deepEqual([asking.$('remote-confirm').hidden, posts(asking, 'mr-status').length], [false, 0]);
  type(asking, 'remote-confirm-input', 'T-1');
  asking.$('remote-confirm-ok').click();
  await asking.flush();
  assert.deepEqual(posts(asking, 'mr-status').map((request) => request.body), ['{"confirm":"T-1"}']);
});

test('mr client (SF-443): from another device Archive and Archive as merged… submit on their own confirmation, as locally: no ticket typed, one POST with {}', async () => {
  // The server asks for the ticket from another device for these only.
  assert.deepEqual(CONFIRM_ACTIONS, ['approve', 'retry', 'mr-create', 'mr-merge', 'screenshots-confirm']);
  const pushed = job('T-1', 'pushed');
  // Archive… (Job ▾): its inline confirmation, then Archive posts.
  const { page: archive } = await openMr(pushed, PUSHED_VIEW, { remote: true });
  archive.$('job-archive').click();
  await archive.flush();
  assert.equal(posts(archive, 'archive').length, 0);
  archive.$('confirm-ok').click();
  await archive.flush();
  assert.deepEqual(posts(archive, 'archive').map((request) => request.body), ['{}']);
  assert.equal(archive.document.getElementById('remote-confirm'), null);

  // Archive as merged… (the Merge request screen's): the first click asks, the second within four seconds posts.
  const { page: merged } = await openMr(pushed, PUSHED_VIEW, { remote: true });
  merged.$('merged-archive-button').click();
  await merged.flush();
  assert.equal(posts(merged, 'merged-archive').length, 0);
  merged.$('merged-archive-button').click();
  await merged.flush();
  assert.deepEqual(posts(merged, 'merged-archive').map((request) => request.body), ['{}']);
  assert.equal(merged.document.getElementById('remote-confirm'), null);
});
