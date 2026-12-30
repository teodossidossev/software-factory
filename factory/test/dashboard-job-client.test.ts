// Behaviour of the job page's header and its Changes and Merge request screens in
// static/job-page.js and static/job-screens.js (SF-078), run under node:vm against the fake page of
// test/support/fake-dom.ts: the URL hash that opens the page, the header for each state (the state's
// word with the sentence as its title, the round from shownIteration, the cost, the time since the
// start, the workspace) and its Job ▾ menu, the screen switch and its keys s, c and m, Merge request open before Clean
// (it says when the text comes); the old MR view (Copy MR text, the Codex items not applied) inside its screen until SF-080,
// and that the old Changes view is gone (SF-079: the Changes screen is tested in
// dashboard-changes-client.test.ts). The Stream, its stop blocks and the composer are tested in
// dashboard-stream-client.test.ts. Script checks, not browser acceptance: the manual steps are in
// factory/README.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preparationOf } from '../src/dashboard-preparation.js';
import { SKILL_UNAVAILABLE, SKILL_UNAVAILABLE_MESSAGE } from '../src/execution/workflow-skill-launch.js';
import { DEFAULT_MR_FORM, shownTitle, titleRule } from '../src/mr-form.js';
import { judgementStop, ownStepFailed } from '../src/own-step-result.js';
import type { RoundCauses } from '../src/round-causes.js';
import { COMMIT_TYPES, MANUAL_CLAIM, MAX_HEADER_CHARS, MR_REQUIRED_HEADINGS } from '../src/rules.js';
import { completedStays } from '../src/worktree.js';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

// The page shows local time (SF-049); the zone is set, not the machine's: Sofia is UTC+2 in November.
process.env.TZ = 'Europe/Sofia';

// The job as the server sends it: with its stop's row, its actions and their availability (SF-129).
function job(state: string, extra: Record<string, unknown> = {}) {
  const prepared = state === 'ready_for_human_review' || state === 'pushed';
  return served({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state, iteration: 1, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: null,
    prepared_commit: prepared ? 'a'.repeat(40) : null, worktree: prepared ? null : '/wt/T-1',
    fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: 'Demo', ...extra,
  });
}

type Job = ReturnType<typeof job>;
type Detail = { job: Job; iterations: Array<Record<string, unknown>>; mr: boolean; gate: boolean; history: Array<Record<string, unknown>> };

const META = { started_at: '2026-11-01T10:00:01.000Z', ended_at: '2026-11-01T10:05:00.000Z', cost_usd: 0.5, changed_files: 1, patch_truncated: false, denials: 0, files: null };

function iteration(number: number, extra: Record<string, unknown> = {}) {
  return { number, ...META, review: null, gate: null, gate_override: null, ...extra };
}

function detail(row: Job, extra: Partial<Omit<Detail, 'job'>> = {}): Detail {
  return servedDetail({ job: row, iterations: [], mr: false, gate: true, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }], ...extra });
}

// The page with the job of shown open through the URL's hash (screen: '', '/changes' or '/mr'); get
// answers the other GETs (undefined leaves them pending; an empty Stream page by default).
// globals: names added to the page's context (a matchMedia: SF-119).
async function openJob(shown: Detail, get: (path: string) => unknown = () => undefined, clipboard?: { writeText(text: string): Promise<void> }, others: Job[] = [], screen = '', globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [shown.job, ...others] };
    }
    if (path === 'api/jobs/app/T-1') {
      return shown;
    }
    return get(path);
  }, clipboard, globals);
  page.location.hash = `#app/T-1${screen}`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [shown.job, ...others] });
  stream.emit('job', shown);
  await page.flush();
  return page;
}

async function show(page: Page, shown: Detail): Promise<void> {
  page.streams.at(-1)!.emit('job', shown);
  await page.flush();
}

const texts = (node: FakeElement): string[] => (node.children as FakeElement[]).map((child) => child.textContent);
const gets = (page: Page, path: string): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === path);

// The header's parts: the crumb with the ticket and the title beside it, the state, the switch's tabs,
// and the facts line (t2).
const headName = (page: Page): string => `${page.$('jhead').querySelector('.crumbs .key')!.textContent}: ${page.$('jhead').querySelector('.t1')!.textContent}`;
const headWord = (page: Page): string => page.$('jhead').querySelector('.sentence b')!.textContent;
const tabs = (page: Page): FakeElement[] => page.$('jhead').querySelectorAll('[role="tab"]');
const tabOf = (page: Page, screen: string): FakeElement => tabs(page).find((tab) => tab.dataset.goto === screen)!;
const facts = (page: Page): string[] => texts(page.$('jhead').querySelector('.t2')!);
const shownScreens = (page: Page): string[] => ['scrStream', 'scrChanges', 'scrMr'].filter((id) => !page.$(id).hidden);
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60000).toISOString();
// The age of the rows' fixed times, which are days ago.
const daysSince = (ts: string): string => `${Math.floor((Date.now() - Date.parse(ts)) / 86_400_000)} days`;

test('job client: the hash opens the job as its full page on the Stream; a hash change opens another; its crumb goes to the Board', async () => {
  const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const page = await openJob(detail(job('working')), () => undefined, undefined, [other]);
  assert.deepEqual([page.$('job').hidden, page.$('board').hidden, page.$('drawer').hidden], [false, true, true]);
  assert.deepEqual(shownScreens(page), ['scrStream']);
  assert.deepEqual([headName(page), page.location.hash], ['T-1: Demo', '#app/T-1']);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=0');
  // No element of the old job detail is left.
  for (const id of ['detail', 'job-tabs', 'job-stepper', 'next-panel', 'job-facts', 'history', 'events', 'ledger-panel', 'say-form', 'action-reasons', 'job-task']) {
    assert.equal(page.document.getElementById(id), null, id);
  }

  page.location.hash = '#app/T-2';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-2&from=0');
  assert.equal(headName(page), 'T-2: Other');

  // The crumb leads to the Board: Board › T-2.
  const back = (page.$('jhead').children[0] as FakeElement).querySelector('[data-back]')!;
  assert.deepEqual([page.$('jhead').children[0]!.textContent, back.getAttribute('title')], ['Board›T-2', 'Back to the board (Esc)']);
  back.click();
  assert.deepEqual([page.$('job').hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
});

test('job client: the header for each state: the state in a word beside its dot (the sentence its title), the round and since when, or how long it waits or ago it ended, the cost, the time since the start or what it took, and the workspace; no checkout command and no code of a stop', async () => {
  const page = await openJob(detail(job('starting', { iteration: 0 })));
  const age = daysSince('2026-11-01T10:05:00.000Z');
  const cases: Array<[Job, string, string[]]> = [
    [job('starting', { iteration: 0, cost_usd: null, created_at: minutesAgo(3) }), 'The worktree is being created and the Implementer starts',
      ['Starting', 'Round 1, since 12:00', '3 min since the start', 'app']],
    [job('working', { iteration: 1, cost_usd: 1.234, created_at: minutesAgo(65) }), 'The Implementer is working on round 2',
      ['Working', 'Round 2, since 12:05', '$1.23 so far', '1 h 5 min since the start', 'app']],
    [job('awaiting_review', { iteration: 1, cost_usd: 2, created_at: minutesAgo(10) }), 'Claude and Codex are reviewing round 1',
      ['In review', 'Round 1, since 12:05', '$2.00 so far', '10 min since the start', 'app']],
    // Without the Claude review (SF-131) the gate alone reviews.
    [job('awaiting_review', { iteration: 1, cost_usd: 2, created_at: minutesAgo(10), claude_review: false }), 'The Codex check is reviewing round 1',
      ['In review', 'Round 1, since 12:05', '$2.00 so far', '10 min since the start', 'app']],
    [job('preparing_mr', { iteration: 2, created_at: minutesAgo(10) }), 'Writing the MR text', ['Writing the MR', 'Round 2, since 12:05', '10 min since the start', 'app']],
    [job('ready_for_human_review', { iteration: 2, cost_usd: 3.5 }), 'Reviews are clean and the MR text is written. Push when you are happy',
      ['Review',`Round 2 · waits ${age}`, '$3.50', 'took 5 min', 'app']],
    // A cost with a part that is not known, on a running and on a ready job; the cases around have no such field.
    [job('working', { iteration: 1, cost_usd: 1.234, cost_complete: false, created_at: minutesAgo(65) }), 'The Implementer is working on round 2',
      ['Working', 'Round 2, since 12:05', 'at least $1.23 so far', '1 h 5 min since the start', 'app']],
    [job('ready_for_human_review', { iteration: 2, cost_usd: 3.5, cost_complete: false }), 'Reviews are clean and the MR text is written. Push when you are happy',
      ['Review',`Round 2 · waits ${age}`, 'at least $3.50', 'took 5 min', 'app']],
    [job('handed_over', { iteration: 2, created_at: '2026-11-01T08:05:00.000Z' }), 'In your checkout on T-1-demo', ['In your checkout',`Round 2 · waits ${age}`, 'took 2 h', 'app']],
    [job('pushed', { iteration: 2, cost_usd: 3.5 }), 'Pushed at 12:05', ['Pushed', 'Round 2, since 12:05', '$3.50', '5 min since the start', 'app']],
    [job('aborted'), 'Aborted by you. The branch stays', ['Aborted', `Round 1 · ended ${age} ago`, 'took 5 min', 'app']],
    [job('waiting_limit', { created_at: minutesAgo(65), limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' }, paused: { from: 'awaiting_review', step: 'gate', at: '2026-11-01T10:04:00.000Z' } }),
      'Waiting for limits: the Claude usage limit resets at 03:00 (round 1). The factory resumes it then; Resume now goes on before the reset', ['Waiting for limits', 'Round 1, since 12:05', '1 h 5 min since the start', 'app']],
    [job('paused', { paused: { from: 'working', step: 'turn', at: '2026-11-01T10:04:00.000Z' } }),
      'Paused by you during round 2. Resume continues the same session (with your message, if you write one below); Restart starts the ticket again from its current plan',
      ['Paused', 'Round 2, since 12:05', '5 min since the start', 'app']],
    [job('paused', { paused: { from: 'awaiting_review', step: 'gate', at: '2026-11-01T10:04:00.000Z' } }),
      'Paused by you during round 1. Resume runs it again; Restart starts the ticket again from its current plan', ['Paused', 'Round 1, since 12:05', '5 min since the start', 'app']],
    [job('needs_human', { iteration: 2, error: { code: 'max_turns', message: 'x' } }), 'The Implementer used all its turns on round 3. Tell it to go on',
      ['Decide: Turn limit reached', `Round 3 · waits ${age}`, 'took 5 min', 'app']],
  ];
  for (const [row, title, expected] of cases) {
    page.streams.at(-1)!.emit('jobs', { jobs: [row] });
    await show(page, detail(row));
    assert.deepEqual([headWord(page), ...facts(page)], expected, row.state);
    assert.equal(page.$('job').className, `st-${row.state}`, row.state);
    const sentence = page.$('jhead').querySelector('.sentence')!;
    assert.deepEqual([(sentence.children[0] as FakeElement).className, sentence.getAttribute('title')], ['dot', title], row.state);
    // The three rows: the ticket once, the title, the state and the menu; the steps; the tabs with the facts.
    assert.deepEqual((page.$('jhead').children as FakeElement[]).map((node) => node.className), ['crumbs', 't1', 'sentence', 'tools', 'strip', 'views'], row.state);
    assert.deepEqual([page.$('jhead').textContent.split('T-1').length - 1, page.$('jhead').textContent.includes('max_turns')], [1, false], row.state);
    // The checkout command is gone: no branch button, no copy box.
    assert.deepEqual([page.$('jhead').querySelectorAll('[data-copy-branch]').length, page.document.getElementById('checkout-text') === null], [0, true], row.state);
  }
  // Since when: the job's latest change to its state; a running job with an estimate says when it is ready around.
  // It is a run after the ones above: the page passes over the detail of an older run.
  const running = job('working', { iteration: 1, created_at: minutesAgo(1), progress: { steps: [], phase: 'code', fix_round: 0, ready_from: '2026-11-01T10:40:00.000Z', ready_to: '2026-11-01T10:40:00.000Z' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [running] });
  await show(page, detail(running, { history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }, { ts: '2026-11-01T10:20:00.000Z', from: 'awaiting_review', to: 'working' }] }));
  assert.deepEqual([headWord(page), ...facts(page).slice(0, 2)], ['Working', 'Round 2, since 12:20', 'Ready around 12:40']);
});

test('job client: a job that waits says how long since its last change into that state, one that ended how long ago, and both what they took up to their last update; without that change in the history the update counts', async () => {
  const [created, updated] = [minutesAgo(5 * 60), minutesAgo(3 * 60 + 5)];
  const twice = (state: string, latest: number): Array<Record<string, unknown>> => [
    { ts: created, from: null, to: 'starting' }, { ts: minutesAgo(4 * 60 + 30), from: 'awaiting_review', to: state },
    { ts: minutesAgo(4 * 60), from: state, to: 'working' }, { ts: minutesAgo(latest), from: 'working', to: state },
  ];
  // The order of the two that are read: the latest change, then the later update.
  const times = { created_at: created, updated_at: updated };
  const [stopped, ended] = [job('needs_human', { ...times, error: { code: 'max_turns', message: 'x' } }), job('aborted', times)];
  const page = await openJob(detail(stopped));
  for (const [row, words, latest, expected] of [
    [stopped, 'waits', 3 * 60 + 40, '3 h'], [stopped, 'waits', 3 * 24 * 60 + 100, '3 days'], [stopped, 'waits', 25 * 60, '1 day'], [stopped, 'waits', 59, '59 min'], [ended, 'ended', 3 * 60 + 40, '3 h'],
  ] as const) {
    await follow(page, row, { history: twice(row.state as string, latest) });
    assert.deepEqual(facts(page).slice(0, 2), [`Round ${row.state === 'aborted' ? 1 : 2} · ${words} ${expected}${words === 'ended' ? ' ago' : ''}`, 'took 1 h 55 min'], `${words} ${expected}`);
  }
  for (const [row, words] of [[stopped, 'waits 3 h'], [ended, 'ended 3 h ago']] as const) {
    await follow(page, row, { history: [{ ts: created, from: null, to: 'starting' }] });
    assert.deepEqual([facts(page)[0]!.split(' · ')[1], facts(page)[1]], [words, 'took 1 h 55 min'], words);
  }
});

test('job client: three stops ask something and the head says Answer; every other one says Decide and its headline, also the stop for an escalated finding and one whose ledger has such a finding', async () => {
  const stop = (code: string, message = 'What now?'): Job => job('needs_human', { error: { code, message } });
  const page = await openJob(detail(stop('escalated')));
  for (const [code, words] of [
    ['workflow_question', 'Answer: a question for you'], ['workflow_edge_question', 'Answer: a question for you'], ['implementer_question', 'Answer: a question for you'], ['escalated', 'Decide: Question for you'],
    ['gate_rounds', 'Decide: Codex round limit reached'], ['gate_failed', 'Decide: Codex check gave no verdict'], ['review_failed', "Decide: Claude's review could not run"], ['max_turns', 'Decide: Turn limit reached'],
  ] as const) {
    await follow(page, stop(code));
    assert.equal(headWord(page), words, code);
  }
  const churn = stop('review_churn');
  await follow(page, churn, { ledger: [{ id: 'R1', status: 'escalated', severity: 'major', path: 'src/a.ts', line: 1, problem: 'Two answers fit.', expected: 'One answer.' }] });
  assert.equal(headWord(page), 'Decide: Fixes keep making findings');
});

test('job client: a workflow command\'s sandbox refusal at stored iteration 2 shows round 2 (no session stopped); a workflow agent\'s shows round 3 (its turn was under way)', async () => {
  const command = job('needs_human', { iteration: 2, error: { code: 'sandbox_unavailable', message: 'The workflow command sandbox could not start.' } });
  const agent = job('needs_human', { iteration: 2, error: { code: 'sandbox_unavailable', message: 'The workflow agent sandbox could not start: bubblewrap (bwrap) is not installed.' } });
  assert.equal((command as { stop_code?: unknown }).stop_code, 'workflow_sandbox_unavailable');
  assert.equal((agent as { stop_code?: unknown }).stop_code, 'sandbox_unavailable');
  const page = await openJob(detail(command));
  const waits = `waits ${daysSince('2026-11-01T10:05:00.000Z')}`;
  assert.equal(facts(page)[0], `Round 2 · ${waits}`);
  page.streams.at(-1)!.emit('jobs', { jobs: [agent] });
  await show(page, detail(agent));
  assert.equal(facts(page)[0], `Round 3 · ${waits}`);
});

// A job at a workflow step before the first change, and where a pause, a limit or a sign-in cut it.
const EARLY = { iteration: 0, early_step: true };
const CUT_STEP = { from: 'running_step', step: 'workflow_step', at: '2026-11-01T10:04:00.000Z' };
const earlyStop = (code: string, message: string): Job => job('needs_human', { ...EARLY, error: { code, message } });
// The row and its detail as the server's two events bring them.
async function follow(page: Page, row: Job, extra: Record<string, unknown> = {}): Promise<void> {
  page.streams.at(-1)!.emit('jobs', { jobs: [row] });
  await show(page, detail(row, extra as Partial<Omit<Detail, 'job'>>));
}
const actLabels = (page: Page): string[] => page.$('acts').querySelectorAll('button').map((node) => node.textContent);
const actButtons = (page: Page): string[][] => page.$('acts').querySelectorAll('button').map((node) => [node.textContent, node.className]);
const menuLabels = (page: Page): string[] => page.$('jhead').querySelectorAll('[role="menuitem"]').map((node) => node.textContent);
// The card of a stopped job: one part of it by its class, its choices with their classes and their lines.
const said = (page: Page, className: string): string | null => page.$('stopblock').querySelector(`.${className}`)?.textContent ?? null;
const choiceRows = (page: Page): FakeElement[] => page.document.getElementById('stopblock')?.querySelectorAll('.stop-choice') ?? [];
const choiceNodes = (page: Page): FakeElement[] => choiceRows(page).map((row) => row.children[0] as FakeElement);
const choiceLabels = (page: Page): string[] => choiceNodes(page).map((node) => node.textContent);
const choiceButtons = (page: Page): string[][] => choiceNodes(page).map((node) => [node.textContent, node.className]);
const choiceLines = (page: Page): string[][] => choiceRows(page).map((row) => texts(row));
const wordsLabel = (page: Page): string | null => page.$('msg').getAttribute('aria-label');
const headTitle =(page: Page): string => page.$('jhead').querySelector('.sentence')!.getAttribute('title')!;

test('job client: at a workflow step before the first change there is no message box, whether it runs, is paused, waits or has stopped; each stop has its card with its button; a pending decision keeps its words and its answers; after Implement the stops keep theirs', async () => {
  const noBox = 'A workflow step takes no messages.';
  const page = await openJob(detail(earlyStop('own_step_failed', 'The step read failed: no answer.')));
  const shown = (): [string, boolean, string[], string[]] => [headTitle(page), page.$('msg').hidden, choiceLabels(page), menuLabels(page)];
  const sandbox = 'The workflow agent sandbox could not start: bubblewrap (bwrap) is not installed.';
  const cap = 'Workflow edge repeat reached limit 1.';
  for (const [code, message, sentence, acts, menu] of [
    ['own_step_failed', 'The step read failed: no answer.', 'The step read failed: no answer', ['Retry'], ['Abort…']],
    ['own_command_failed', 'The step launch failed. It ended with exit code 3. Run sf retry to run its command again.', 'The step launch failed. It ended with exit code 3. Run sf retry to run its command again', ['Retry'], ['Abort…']],
    ['own_command_failed', '', 'The step\'s command failed. Retry or abort the ticket', ['Retry'], ['Abort…']],
    ['own_command_failed', 'The step launch failed. Is the pad free?', 'The step launch failed. Is the pad free?', ['Retry'], ['Abort…']],
    ['own_command_failed', 'The step launch failed. Clear the pad!', 'The step launch failed. Clear the pad!', ['Retry'], ['Abort…']],
    ['workflow_auth_refresh_required', 'The sign-in expired.', 'Sign in to the agent on this machine, then retry the step', ['Retry'], ['Abort…']],
    ['sandbox_unavailable', sandbox, `${sandbox} Fix it on this machine, then retry the step`, ['Retry'], ['Abort…']],
    ['workflow_edge_cap', cap, `The workflow stopped: ${cap} Restart it from the beginning, or abort`, [], ['Restart…', 'Abort…']],
    ['workflow_edge_cap', '', 'The workflow stopped. Restart it from the beginning, or abort', [], ['Restart…', 'Abort…']],
    ['sandbox_unavailable', 'The workflow command sandbox could not start.', 'The workflow stopped: The workflow command sandbox could not start. Restart it from the beginning, or abort', [], ['Restart…', 'Abort…']],
  ] as const) {
    await follow(page, earlyStop(code, message));
    assert.deepEqual(shown(), [sentence, true, [...acts], [...menu]], `${code} ${message}`);
    // The lower edge says nothing of a stop, and the card holds the whole of it.
    assert.deepEqual([texts(page.$('composer-sentence')), page.$('composer-sentence').hidden, actLabels(page), page.$('stream').querySelectorAll('.stop-card').length], [[], true, [], 1], `${code} ${message}`);
    assert.deepEqual([said(page, 'stop-code'), page.$('stop-message').open], [code, false], `${code} ${message}`);
  }
  // A pending decision: its words, Yes and No, and no way on but Abort.
  await follow(page, earlyStop('decision_requested', 'Waiting for a decision: sf decision list app T-1'), { workflow_confirmation: { batches: [batchView(`app/T-1@${BATCH}`, 'pending')], manual_follow_up: [] } });
  assert.deepEqual(shown(), ['Waiting for a decision: sf decision list app T-1. Answer it with sf decision resolve, or abort the ticket', true, [], ['Abort…']]);
  assert.deepEqual([said(page, 'stop-sentence'), said(page, 'stop-first'), said(page, 'stop-parts')], ['Waiting for a decision: sf decision list app T-1.', 'Answer it with sf decision resolve, or abort the ticket.', null]);
  assert.deepEqual(page.$('workflow-confirmation').querySelectorAll('[data-wc]').map((node) => node.textContent), ['Yes', 'No']);
  // Before a stop: no box either, and Abort is the menu's Stop.
  const limit = { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' };
  for (const [row, menu] of [
    [job('running_step', EARLY), ['Pause', 'Stop…']], [job('paused', { ...EARLY, paused: CUT_STEP }), ['Resume', 'Restart…', 'Stop…']], [job('waiting_limit', { ...EARLY, paused: CUT_STEP, limit }), ['Resume now', 'Stop…']],
  ] as const) {
    await follow(page, row);
    assert.deepEqual([page.$('msg').hidden, actLabels(page), menuLabels(page), texts(page.$('composer-sentence')).at(-1)], [true, [], [...menu], noBox], row.state);
  }
  // The same stops after Implement: the box, Tell it to go on and the Implementer's words.
  for (const [code, message, sentence] of [
    ['workflow_auth_refresh_required', 'The sign-in expired.', 'Sign in to the agent on this machine, then tell it to go on'], ['sandbox_unavailable', sandbox, `${sandbox} Fix it on this machine, then tell it to go on`],
  ] as const) {
    await follow(page, job('needs_human', { error: { code, message } }));
    assert.deepEqual([headTitle(page), page.$('msg').hidden, choiceLabels(page).includes('Tell it to go on'), page.$('composer-sentence').textContent.includes(noBox)], [sentence, false, true, false], code);
  }
});

test('job client: at a pinned skill that is gone the hint of the head and the card say "this ticket", and the factory\'s message stays as it was recorded', async () => {
  const page = await openJob(detail(job('needs_human', { error: { code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE } })));
  assert.deepEqual([headWord(page), headTitle(page)], ['Decide: Pinned skill unavailable', 'A skill pinned to this ticket is missing or corrupt. Restart with the current selection, or abort']);
  assert.equal(said(page, 'stop-sentence'), 'A skill pinned to this ticket is missing or corrupt.');
  assert.deepEqual(texts(page.$('stop-message')), ['The factory’s message', SKILL_UNAVAILABLE_MESSAGE, SKILL_UNAVAILABLE]);
});

test('job client: an early stop that only Restart leads on from keeps its cause and says without a number what has to be done first, then the ways of Job ▾', async () => {
  const page = await openJob(detail(earlyStop('workflow_edge_cap', 'x')));
  const here = 'Fix it on this machine.';
  const commandSandbox = 'The workflow command sandbox could not start.';
  const changed = 'A workflow command changed a protected file (.git, the agent configuration, a workflow or skill file).';
  for (const [code, message, sentence, first] of [
    ['sandbox_unavailable', commandSandbox, commandSandbox, here],
    ['sandbox_integrity_changed', changed, changed, 'Check the worktree.'],
    ['command_unavailable', 'the dependencies are not installed (exit 127).\nA command of the workflow could not run.', 'A command of the workspace could not run: the dependencies are not installed (exit 127).', here],
    ['hook_failed', 'A workflow hook failed.', 'The workflow stopped: A workflow hook failed.', 'Check the hook configuration.'],
    // Nothing has to be done first there.
    ['builtin_unavailable', 'The workflow builtin lacks the required capability.', 'The workflow stopped: The workflow builtin lacks the required capability.', null],
    ['workflow_edge_cap', 'Workflow edge repeat reached limit 1.', 'The workflow stopped: Workflow edge repeat reached limit 1.', null],
  ] as const) {
    await follow(page, earlyStop(code, message));
    const block = page.$('stopblock');
    assert.deepEqual([said(page, 'stop-head'), said(page, 'stop-sentence'), said(page, 'stop-first'), said(page, 'stop-note')],
      ['Workflow stopped', sentence, first, 'In Job ▾: restart the ticket from the beginning, or abort it.'], code);
    assert.deepEqual([said(page, 'stop-parts'), choiceLabels(page), menuLabels(page)], [null, [], ['Restart…', 'Abort…']], code);
    // The instruction comes before the way on.
    const order = block.children.map((child) => (child as FakeElement).className).filter((name) => name === 'stop-first' || name === 'stop-note');
    assert.deepEqual(order, first === null ? ['stop-note'] : ['stop-first', 'stop-note'], code);
  }
});

// The stop of a command without a result, where a person says how it ended.
const NO_RESULT = 'The step launch has no result. Its command was cut off while it ran.';
const noResult = (extra: Record<string, unknown> = {}): Job => job('needs_human', { ...EARLY, error: { code: 'own_command_unknown', message: NO_RESULT }, ...extra });
const answersSent = (page: Page): unknown[] => posts(page, 'answer').map((request) => JSON.parse(request.body!) as unknown);
async function clickAnswer(page: Page, answer: 'yes' | 'no'): Promise<void> {
  page.$(`answer-${answer}-button`).click();
  await page.flush();
}
async function replyAnswer(page: Page, status: number, body: unknown): Promise<void> {
  posts(page, 'answer').at(-1)!.respond(status, body);
  await page.flush();
}

test('job client: at a command without a result It passed and It failed stand beside Retry, the message box is open for the words of the answer, and the stop keeps its sentence', async () => {
  const page = await openJob(detail(noResult()));
  const line = 'Records that the command passed or failed, with your words if you add any.';
  for (const [message, sentence] of [[NO_RESULT, NO_RESULT], ['', 'Nobody knows what the step’s command did.']] as const) {
    await follow(page, noResult({ error: { code: 'own_command_unknown', message } }));
    assert.deepEqual([choiceLines(page), menuLabels(page), said(page, 'stop-sentence')], [[['Retry', 'Runs this step again.'], ['It passed', line], ['It failed', line]], ['Abort…'], sentence], message);
    assert.deepEqual(page.$('stopblock').querySelectorAll('.stop-part').map((node) => node.children[0]!.textContent), ['1. Check what the command did.', '2. Go on'], message);
    assert.deepEqual([page.$('msg').hidden, page.$('msg').disabled, wordsLabel(page)], [false, false, 'Words with your answer, if you write any'], message);
  }
});

test('job client: an answer is one request with its words and the time of the stop; the words leave the box only when it was taken', async () => {
  const stopped = noResult();
  const page = await openJob(detail(stopped));
  const status = (): string => page.$('action-status').textContent;
  // Without words the request has none, and both buttons wait for it.
  await clickAnswer(page, 'yes');
  assert.deepEqual(answersSent(page), [{ answer: 'yes', at: stopped.updated_at }]);
  for (const id of ['answer-yes-button', 'answer-no-button']) {
    assert.deepEqual([page.$(id).disabled, page.$(id).getAttribute('title')], [true, 'the answer is being sent.'], id);
  }
  await clickAnswer(page, 'no');
  assert.equal(answersSent(page).length, 1);
  // Words that are written meanwhile stay after a refusal.
  typeMessage(page, 'It fell into the sea.');
  const moved = 'The job has moved on since the page showed this stop. Look at it again.';
  await replyAnswer(page, 409, { ok: false, error: { code: 'invalid_state', message: moved } });
  assert.deepEqual([page.$('msg').value, status().includes(moved)], ['It fell into the sea.', true]);
  await clickAnswer(page, 'no');
  assert.deepEqual(answersSent(page)[1], { answer: 'no', at: stopped.updated_at, text: 'It fell into the sea.' });
  // An answer that was not saved brings the stop again. The words are still there for it.
  await replyAnswer(page, 500, { ok: false, error: { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' } });
  const again = noResult({ updated_at: '2026-11-01T10:06:00.000Z', error: { code: 'own_command_unknown', message: 'The step launch has no result. The last answer could not be saved.' } });
  await follow(page, again);
  assert.deepEqual([page.$('msg').hidden, page.$('msg').value, status().includes('The last answer could not be saved. Answer again.')], [false, 'It fell into the sea.', true]);
  await clickAnswer(page, 'no');
  assert.deepEqual(answersSent(page)[2], { answer: 'no', at: '2026-11-01T10:06:00.000Z', text: 'It fell into the sea.' });
  await replyAnswer(page, 200, { ok: true, result: { state: 'running_step' } });
  assert.deepEqual([page.$('msg').value, status()], ['', 'Answered. The workflow goes on.']);
  // The answer can bring another stop at once.
  const next = noResult({ updated_at: '2026-11-01T10:07:00.000Z' });
  await follow(page, next);
  await clickAnswer(page, 'no');
  await replyAnswer(page, 200, { ok: true, result: { state: 'needs_human' } });
  assert.equal(status(), 'Answered. The workflow waits for you again.');
});

test('job client: an answer names the stop that its buttons were drawn from, also when the list already has a later one', async () => {
  const shown = noResult();
  const page = await openJob(detail(shown));
  page.streams.at(-1)!.emit('jobs', { jobs: [noResult({ updated_at: '2026-11-01T10:09:00.000Z' })] });
  await page.flush();
  await clickAnswer(page, 'yes');
  assert.deepEqual(answersSent(page), [{ answer: 'yes', at: shown.updated_at }]);
});

test('job client: words that no answer took stay in the box when the job moves on without them, for the next stop that takes one', async () => {
  const page = await openJob(detail(noResult()));
  typeMessage(page, 'It landed.');
  // Another person answered: the step runs, and then a later one stops.
  await follow(page, job('running_step', { ...EARLY, updated_at: '2026-11-01T10:06:00.000Z' }));
  assert.deepEqual([page.$('msg').hidden, posts(page, 'answer')], [true, []]);
  await follow(page, noResult({ updated_at: '2026-11-01T10:07:00.000Z' }));
  assert.deepEqual([page.$('msg').hidden, page.$('msg').value], [false, 'It landed.']);
  await clickAnswer(page, 'yes');
  assert.deepEqual(answersSent(page), [{ answer: 'yes', at: '2026-11-01T10:07:00.000Z', text: 'It landed.' }]);
});

test('job client: a question of a workflow step has Yes and No in its card and Abort below the Stream, and words written in the message box go with the answer', async () => {
  const question = job('needs_human', { ...EARLY, own_workflow: { result: null }, error: { code: 'workflow_question', message: 'The step go asks: The route is ready. Do we fly?' } });
  const page = await openJob(detail(question));
  assert.equal(said(page, 'stop-sentence'), 'The step go asks: The route is ready. Do we fly?');
  assert.deepEqual(choiceLines(page), [['Yes', 'The workflow goes on.'], ['No', 'The workflow goes where it sends a no, or the step asks again.']]);
  assert.deepEqual([page.$('msg').hidden, page.$('msg').disabled, choiceButtons(page), actButtons(page), page.$('composer-sentence').textContent.includes('takes no messages')], [false, false, [['Yes', 'btn primary'], ['No', 'btn']], [['Abort…', 'btn danger']], false]);
  assert.deepEqual([wordsLabel(page), page.$('stopblock').querySelector('.stop-label')!.textContent], ['Words with your answer, if you like', 'Words with your answer, if you like']);
  // Where the step stands is said beside the headline, when the server knows it.
  const place = (): string[] => texts(page.$('stopblock').querySelector('.stop-head')!);
  assert.deepEqual(place(), ['Question']);
  await follow(page, { ...question, own_step: { id: 'go', kind: 'question', state: 'asks', visits: 1, number: 3, total: 7 } } as Job);
  assert.deepEqual(place(), ['Question', 'Step 3 of 7']);
  assert.deepEqual([said(page, 'stop-sentence'), choiceLabels(page)], ['The step go asks: The route is ready. Do we fly?', ['Yes', 'No']]);
  // Abort asks first, and takes no words with it.
  typeMessage(page, 'Not yet.');
  page.$('abort-button').click();
  assert.equal(page.$('confirm-title').textContent, 'Abort app/T-1?');
  page.$('confirm-cancel').click();
  assert.deepEqual([page.$('msg').value, posted(page)], ['Not yet.', []]);
  typeMessage(page, '');
  // Without words the request has none.
  page.$('answer-yes-button').click();
  await page.flush();
  assert.deepEqual(posts(page, 'answer').map((request) => JSON.parse(request.body!) as unknown), [{ answer: 'yes', at: question.updated_at }]);
  // Both buttons wait for the one request.
  assert.deepEqual(['answer-yes-button', 'answer-no-button'].map((id) => page.$(id).disabled), [true, true]);
  posts(page, 'answer')[0]!.respond(409, { ok: false, error: { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' } });
  await page.flush();
  typeMessage(page, 'The wind is too strong.');
  page.$('answer-no-button').click();
  await page.flush();
  assert.deepEqual(JSON.parse(posts(page, 'answer')[1]!.body!), { answer: 'no', at: question.updated_at, text: 'The wind is too strong.' });
  // An answer that was not saved leaves the words in the box.
  posts(page, 'answer')[1]!.respond(500, { ok: false, error: { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' } });
  await page.flush();
  assert.equal(page.$('msg').value, 'The wind is too strong.');
  page.$('answer-no-button').click();
  await page.flush();
  posts(page, 'answer')[2]!.respond(200, { ok: true, result: { state: 'running_step' } });
  await page.flush();
  assert.equal(page.$('msg').value, '');
  assert.match(page.$('action-status').textContent, /Answered\. The workflow goes on\./);
});

const AT_CAP = 'The step listen sent the work back to score 3 times, the most this workflow allows. Is its result good enough to go on?';
const capStop = (extra: Record<string, unknown> = {}): Job => job('needs_human', { ...EARLY, own_workflow: { result: null }, error: { code: 'workflow_edge_question', message: AT_CAP }, ...extra });

test('job client: a used-up edge asks in its own words, with the message box open for the answer\'s words, Yes and No in the card and Restart and Abort below the Stream; the words go with the one answer, and an unsaved one keeps them', async () => {
  const stopped = capStop();
  const page = await openJob(detail(stopped));
  assert.deepEqual([choiceButtons(page), actButtons(page), menuLabels(page), said(page, 'stop-sentence')],
    [[['Yes', 'btn primary'], ['No', 'btn']], [['Restart…', 'btn'], ['Abort…', 'btn danger']], ['Restart…', 'Abort…'], AT_CAP]);
  assert.deepEqual(choiceLines(page).map(([, line]) => line), ['Goes on with the last result as it is.', 'Sends the work back once more.']);
  assert.deepEqual([page.$('msg').hidden, page.$('msg').disabled, wordsLabel(page)], [false, false, 'Words with your answer, if you write any']);
  typeMessage(page, 'The cello is too loud.');
  await clickAnswer(page, 'no');
  assert.deepEqual(answersSent(page), [{ answer: 'no', at: stopped.updated_at, text: 'The cello is too loud.' }]);
  assert.deepEqual(['answer-yes-button', 'answer-no-button'].map((id) => page.$(id).disabled), [true, true]);
  await replyAnswer(page, 500, { ok: false, error: { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' } });
  await follow(page, capStop({ updated_at: '2026-11-01T10:06:00.000Z', error: { code: 'workflow_edge_question', message: `${AT_CAP}\nThe last answer could not be saved.` } }));
  assert.deepEqual([page.$('msg').value, choiceLabels(page), actLabels(page)], ['The cello is too loud.', ['Yes', 'No'], ['Restart…', 'Abort…']]);
  assert.match(said(page, 'stop-sentence')!, /good enough to go on\?\s+The last answer could not be saved\./);
  await clickAnswer(page, 'yes');
  assert.deepEqual(answersSent(page)[1], { answer: 'yes', at: '2026-11-01T10:06:00.000Z', text: 'The cello is too loud.' });
  await replyAnswer(page, 200, { ok: true, result: { state: 'running_step' } });
  assert.deepEqual([page.$('msg').value, page.$('action-status').textContent], ['', 'Answered. The workflow goes on.']);
});

test('job client: the card of a question on the board says what it asks and has the button Answer; that of a command without a result has Decide; both open the job at the message box', async () => {
  for (const [row, say, button] of [
    [earlyStop('workflow_question', 'The step go asks: Do we fly?'), 'Do we fly?', 'Answer'], [capStop(), AT_CAP, 'Answer'],
    [capStop({ own_step: { id: 'listen', kind: 'skill', state: 'asks', visits: 4, capped: true, number: 4, total: 5 } }), AT_CAP, 'Answer'], [noResult(), 'Workflow command has no result', 'Decide'],
  ] as const) {
    const page = await openJob(detail(row));
    page.location.hash = '#board';
    page.window.dispatch('hashchange');
    await page.flush();
    const cards = page.$('cols').querySelectorAll('.card').filter((card) => [card.dataset.key, card.dataset.open].includes('app/T-1'));
    assert.deepEqual(cards.map((card) => [card.querySelector('.say')?.textContent, card.querySelectorAll('.btn').map((node) => node.textContent)]), [[say, [button]]], say);
    cards[0]!.querySelector('.btn')!.click();
    await page.flush();
    page.streams.at(-1)!.emit('job', detail(row));
    assert.deepEqual([page.location.hash, page.document.activeElement], ['#app/T-1', page.$('msg')], say);
  }
});

test('job client: a job at a workflow step before the first change and a completed workflow have no strip of stages and no round, and their empty Changes view names the Stream; a first Implementer turn keeps all three; the Merge request view of a completed one says that it made none', async () => {
  const limit = { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' };
  const parked = (extra: Record<string, unknown>): Job => job('waiting_limit', { ...EARLY, paused: CUT_STEP, limit: { ...limit, ...extra } });
  const inStream = 'There are no published changes. Workflow step results appear in the Stream.';
  const page = await openJob(detail(job('running_step', EARLY)), (path) => (path === 'api/jobs/app/T-1/changes' ? { base: { ref: 'main', commit: null }, iterations: [] } : undefined), undefined, [], '/changes');
  const age = daysSince('2026-11-01T10:05:00.000Z');
  for (const [row, word, sentence, since = 'Since 12:05'] of [
    [job('running_step', EARLY), 'Running a workflow step', 'Running a workflow step'],
    [job('paused', { ...EARLY, paused: CUT_STEP }), 'Paused', 'Paused by you during a workflow step. Resume goes on; Restart starts the ticket again from its current plan'],
    [parked({}), 'Waiting for limits', 'Waiting for limits: the Claude usage limit resets at 03:00 (workflow step). The factory resumes it then; Resume now goes on before the reset'],
    [parked({ reset_seen: true }), 'Waiting for limits', 'The Claude usage limit reset during a workflow step; the ticket waits for you. Resume now goes on'],
    [parked({ kind: 'login' }), 'Waiting for limits', 'Waiting for the Claude login to renew (retry at 03:00, workflow step). Resume now goes on'],
    [parked({ kind: 'login', reset_seen: true }), 'Waiting for limits', 'The Claude login retry is due (workflow step). Resume now goes on'],
    [earlyStop('own_step_failed', 'The step read failed.'), 'Decide: Workflow step failed', 'The step read failed', `waits ${age}`],
    [job('completed', { iteration: 0 }), 'Results', 'Workflow completed', `ended ${age} ago`],
  ] as Array<[Job, string, string, string?]>) {
    await follow(page, row);
    assert.equal(headTitle(page), sentence);
    assert.deepEqual([headWord(page), facts(page)[0], page.$('jhead').querySelectorAll('.strip').length, page.$('scrChanges').textContent], [word, since, 0, inStream], sentence);
    assert.equal(page.$('job').className, `st-${row.state}`);
  }
  await follow(page, job('working', { iteration: 0 }));
  assert.deepEqual([headTitle(page), headWord(page), facts(page)[0], page.$('jhead').querySelectorAll('.strip').length], ['The Implementer is working on round 1', 'Working', 'Round 1, since 12:05', 1]);
  assert.match(page.$('scrChanges').textContent, /^No round has ended yet\. The changes appear here when the Implementer finishes round 1;/);
  // The Merge request view: a step may still lead to a change, a completed workflow has ended.
  tabOf(page, 'mr').click();
  await page.flush();
  const view = (): [string | null, string[]] => [tabOf(page, 'mr').getAttribute('title'), texts(page.$('scrMr').querySelector('.mr-none')!)];
  await follow(page, job('running_step', EARLY));
  assert.deepEqual([view()[0], view()[1][0]], ['No merge request yet: the text is written at Clean', 'No merge request yet']);
  await follow(page, job('completed', { iteration: 0 }));
  assert.deepEqual(view(), ['This workflow made no merge request', ['No merge request', 'This workflow ended without one. Its results are in the Stream.']]);
});

test('job client: the card of a running step names the step that runs and, on a line of its own, the judgement before it; without one it has no such line', async () => {
  const at = (now: Record<string, unknown> | null): Job => job('running_step', { ...EARLY, own_step: { id: 'read_feedback', kind: 'skill', state: 'running', visits: 2, number: 1, total: 2 }, now });
  const page = await openJob(detail(at({ who: 'check_tone', what: 'asks for 2 changes', ts: '2026-11-01T10:05:00.000Z' })));
  await goTo(page, '#board');
  const card = (): FakeElement => page.document.querySelector('.card[data-open="app/T-1"]')!;
  const words = (): [string | undefined, string | undefined] => [card().querySelector('.step')?.textContent, card().querySelector('.judgement')?.textContent];
  assert.deepEqual(words(), ['Read feedback is running, 2nd time · step 1 of 2', 'Check tone asks for 2 changes']);
  assert.equal(card().querySelector('.now'), null);
  page.streams.at(-1)!.emit('jobs', { jobs: [at(null)] });
  await page.flush();
  assert.deepEqual(words(), ['Read feedback is running, 2nd time · step 1 of 2', undefined]);
});

// The job at a stop of its step read_aloud, and the entry of that stop in the Stream.
const atStep = (message: string, visits: number, extra: Record<string, unknown> = {}): Job => job('needs_human', {
  ...EARLY, error: { code: 'own_step_failed', message }, own_workflow: { result: null }, own_step: { id: 'read_aloud', kind: 'skill', state: 'failed', visits, number: 2, total: 3 }, ...extra,
});
const stopLine = (k: string, message: string): Record<string, unknown> =>
  ({ k, ts: '2026-11-01T10:05:00.000Z', it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'own_step_failed', msg: message, stop_code: 'own_step_failed', stop_kind: 'error' });
const openStop = (row: Job, entries: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Promise<Page> =>
  openJob(detail(row, extra as Partial<Omit<Detail, 'job'>>), (path) => (/\/stream\?from=0$/.test(path) ? { entries, next: entries.length, end: true } : undefined));
const cardSays = async (page: Page): Promise<string | undefined> => {
  await goTo(page, '#board');
  return page.document.querySelector('.card[data-open="app/T-1"] .say')?.textContent;
};
const NO_ANSWER = 'The step read_aloud failed. It gave no answer. Run sf retry to run it again.';

test('job client: a job that stopped at a judgement says how many changes the step asks for and where the comments are, on its page and on its card, with Retry and without the message of the command line; a failed session keeps its words', async () => {
  const RETRY = 'Retry to let it judge again.';
  const asks = (headline: string, sentence: string) => ({ headline, reason: headline, sentence });
  const failed = (message: string) => ({ headline: 'Read aloud failed', reason: 'Workflow step failed', sentence: message });
  // A failed session can quote a judgement.
  const quoted = 'The step read_aloud failed. The step read_aloud asks for 2 changes. The comments are in Review results. Run sf retry to let it judge again.';
  for (const [message, visits, { headline, reason, sentence }] of [
    [judgementStop('read_aloud', 2, false), 1, asks('Read aloud asks for 2 changes', `Read aloud asks for 2 changes. The comments are in Reviews. ${RETRY}`)],
    [judgementStop('read_aloud', 1, false), 1, asks('Read aloud asks for 1 change', `Read aloud asks for 1 change. The comments are in Reviews. ${RETRY}`)],
    [judgementStop('read_aloud', 2, true), 1, asks('Read aloud asks for 2 changes', `Read aloud asks for 2 changes, but the comments cannot be read. ${RETRY}`)],
    [judgementStop('read_aloud', null, true), 1, asks('Read aloud asks for changes', `Read aloud asks for changes, but the comments cannot be read. ${RETRY}`)],
    [judgementStop('read_aloud', 12, false), 2, asks('Read aloud asks for 12 changes', `Read aloud asks for 12 changes. The comments are in Reviews. ${RETRY}`)],
    [NO_ANSWER, 1, failed(NO_ANSWER)], [NO_ANSWER, 2, failed(NO_ANSWER)], [quoted, 1, failed(quoted)],
  ] as const) {
    const page = await openStop(atStep(message, visits), [stopLine('0', message)]);
    const words = visits === 2 ? `${headline}, 2nd time` : headline;
    assert.deepEqual([headWord(page), headTitle(page), actLabels(page), menuLabels(page)], [`Decide: ${reason}`, sentence.replace(/\.$/, ''), ['Abort…'], ['Abort…']], message);
    // What Retry does stands beside the button, so the sentence does not say it.
    const judged = sentence.endsWith(` ${RETRY}`);
    assert.deepEqual([texts(page.$('stopblock').querySelector('.stop-head')!)[0], said(page, 'stop-sentence'), choiceLines(page)],
      [reason, judged ? sentence.slice(0, -RETRY.length - 1) : sentence, [['Retry', judged ? 'Lets the step judge again.' : 'Runs this step again.']]], message);
    assert.equal(await cardSays(page), words, message);
  }
  // With an explanation the same words stand above it.
  const message = judgementStop('read_aloud', 2, false);
  const row = atStep(message, 1);
  const explanation = {
    stop: { at: row.updated_at, code: 'own_step_failed' }, error: null, ended_at: row.updated_at, model: 'claude-opus-5-5', cost_usd: 0.1,
    output: { headline: 'The melody needs an end', explanation: 'The step read the melody.', choices: [], recommendation: '' },
  };
  const page = await openStop(row, [stopLine('0', message)], { explanation });
  assert.deepEqual((page.$('stopblock').children as FakeElement[]).slice(1, 3).map((node) => [node.className, texts(node)[0] ?? node.textContent]),
    [['stop-sentence', 'Read aloud asks for 2 changes. The comments are in Reviews.'], ['explain', 'The melody needs an end']]);
  // Only a job that waits at the judgement has its words.
  const aborted = await openStop(atStep(message, 1, { state: 'aborted' }), []);
  assert.equal(headWord(aborted), 'Aborted at Read aloud');
});

test('job client: after Retry the earlier stop at a judgement keeps the reason of the stop table and its saved message in the Stream, beside the words of the stop where the job stands', async () => {
  const [first, second] = [judgementStop('read_aloud', 2, false), judgementStop('read_aloud', 1, false)];
  const again = { k: '1', ts: '2026-11-01T10:06:00.000Z', it: 0, who: 'factory', t: 'state', from: 'needs_human', to: 'running_step', code: null, msg: null };
  const blocks = (page: Page): string[][] => page.$('stream').querySelectorAll('.stop').filter((node) => node.classList.contains('block')).map(texts);
  const earlier = ['StoppedWorkflow step failedown_step_failed', first];
  const stopped = await openStop(atStep(second, 2, { updated_at: '2026-11-01T10:07:00.000Z' }), [stopLine('0', first), again, { ...stopLine('2', second), ts: '2026-11-01T10:07:00.000Z' }]);
  assert.deepEqual([blocks(stopped).map((block) => block.slice(0, 2)), stopped.$('stream').querySelectorAll('.stop-card').length, said(stopped, 'stop-sentence')],
    [[earlier], 1, 'Read aloud asks for 1 change. The comments are in Reviews.']);
  assert.equal(stopped.$('stream').querySelector('.stop')!.querySelectorAll('button').length, 0);
  // While the step judges again, only the earlier stop is there.
  const running = await openStop(job('running_step', { ...EARLY, own_step: { id: 'read_aloud', kind: 'skill', state: 'running', visits: 2, number: 2, total: 3 } }), [stopLine('0', first), again]);
  assert.deepEqual([blocks(running).map((block) => block.slice(0, 2)), headWord(running)], [[earlier], 'Read aloud is running, 2nd time']);
});

test('job client: Retry, Pause and Resume of a workflow step say what they do to it, while the request is out, after it and in the question from another device; Restart and Abort name no Implementer there', async () => {
  const failed = earlyStop('own_step_failed', 'The step read failed.');
  const page = await openJob(detail(failed));
  const status = (): string => page.$('action-status').textContent;
  const answer = async (action: string, result: Record<string, unknown>): Promise<string> => {
    page.requests.filter((request) => request.method === 'POST' && request.path === `api/jobs/app/T-1/${action}`).at(-1)!.respond(200, { ok: true, result: { iteration: 0, branch: 'T-1-demo', ...result } });
    await page.flush();
    return status();
  };
  const press = async (id: string): Promise<void> => {
    page.$(id).click();
    await page.flush();
  };
  // The confirmation of a menu's action, then Cancel.
  const asked = (action: string): string => {
    jobMenuOf(page).click();
    page.$(`job-${action}`).click();
    const text = page.$('confirm-text').textContent;
    page.$('confirm-cancel').click();
    return text;
  };
  await press('retry-button');
  assert.deepEqual([status(), page.$('retry-button').disabled, page.$('retry-button').getAttribute('title')], ['Starting the workflow step again…', true, 'the workflow step is being started again.']);
  assert.equal(await answer('retry', { state: 'running_step' }), 'The workflow step runs again.');
  // The step may have ended by the time of the answer: it was no MR preparation then either.
  await press('retry-button');
  assert.equal(await answer('retry', { state: 'completed' }), 'The workflow step runs again.');

  await follow(page, job('running_step', EARLY));
  assert.equal(asked('abort'), 'Ends the work on branch T-1-demo: its workflow step stops. The branch and its worktree stay as they are.');
  jobMenuOf(page).click();
  await press('job-pause');
  assert.equal(await answer('pause', { state: 'paused', step: 'workflow_step' }), 'Paused during the workflow step: nothing of the ticket runs; the worktree and the branch T-1-demo stay. Resume goes on from there.');

  await follow(page, job('paused', { ...EARLY, paused: CUT_STEP }));
  assert.match(asked('restart'), /^Starts T-1 again from its current plan, on a fresh worktree and branch from main\. Thrown away: the worktree \/wt\/T-1 with its uncommitted changes \(unless kept below\) and the branch T-1-demo, /);
  await press('resume-button');
  assert.equal(await answer('resume', { state: 'running_step', step: 'workflow_step', task_changed: false }), 'Resumed the workflow step.');

  // From another device the page asks for the ticket first.
  page.streams.at(-1)!.emit('jobs', { jobs: [failed], remote: true });
  await show(page, detail(failed, { confirm_actions: ['retry'] } as Partial<Omit<Detail, 'job'>>));
  await press('retry-button');
  assert.deepEqual([page.$('remote-confirm').hidden, page.$('remote-confirm-text').textContent], [false, 'Retry from another device: it runs the workflow step again.']);
  await press('remote-confirm-cancel');

  // After Implement the same three keep their words.
  const later = job('needs_human', { error: { code: 'fetch_failed', message: 'git fetch origin main failed.' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [later], remote: false });
  await show(page, detail(later));
  assert.match(asked('abort'), /: the Implementer session stops and queued messages are dropped\./);
  await press('retry-button');
  assert.deepEqual([status(), page.$('retry-button').getAttribute('title')], ['Preparing the MR again…', 'the MR preparation is being started again.']);
  assert.equal(await answer('retry', { state: 'preparing_mr' }), 'MR preparation runs again (state Writing the MR).');
});

// The detail's steps_facts (src/dashboard-payloads.ts stepsFacts), with a test's changes.
const stepsFacts = (extra: Record<string, unknown> = {}) => ({
  gate_level: 'full', enabled: { claude_review: true, codex_gate: true, tests: true, e2e: false, mr_text: true }, active: [], checks: { tests: null, e2e: null },
  mr_prompt: false, landing: { ownership: 'free', outcome: null }, ...extra,
});
const CLEAN_REVIEW = { reviewer: 'claude', verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [], cost_usd: 0.25, started_at: '2026-11-01T10:05:01.000Z', ended_at: '2026-11-01T10:06:00.000Z' };
const GATE_FIX = { ...CLEAN_REVIEW, reviewer: 'codex', verdict: 'fix', items: [{ severity: 'major', path: 'a.ts', problem: 'Wrong.', expected: 'Right.' }, { severity: 'nit', path: 'b.ts', problem: 'Word.', expected: 'Other.' }] };
// The Task check before the start: a result of the ticket (iteration null), its attempt id its start time.
const TASK_CHECK = { schema_version: 1, step: 'task_check', attempt: '20261101T095000000Z-00000001', iteration: null, status: 'findings', reason: null, classic_reason: null, reused_from: null,
  findings: [{ severity: 'major', path: null, line: null, text: 'A gap.', source: 'claude' }], omissions: [], evidence: [],
  metrics: { seconds: 1, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' } };
// The strip's steps: name, state, note.
const strip = (page: Page): string[][] => (page.$('jhead').querySelector('.strip')!.children as FakeElement[]).map((step) => [texts(step)[0]!, step.className.replace('step ', ''), texts(step)[1]!]);

test('job client: the progress strip shows the seven steps from the detail: Tests current while running, done once passed; the last step is Merge request, or Landing in a workspace that lands its jobs (its workspaces event redraws it)', async () => {
  const preparing = job('preparing_mr', { iteration: 1 });
  const facts = (extra: Record<string, unknown>) => ({ iterations: [iteration(1, { review: CLEAN_REVIEW, gate: { ...CLEAN_REVIEW, reviewer: 'codex' } })], review_results: [TASK_CHECK], steps_facts: stepsFacts(extra) }) as unknown as Partial<Omit<Detail, 'job'>>;
  const page = await openJob(detail(preparing, facts({ checks: { tests: 'running', e2e: null }, active: ['tests'] })));
  assert.deepEqual(strip(page), [
    ['Plan', 'done', 'checked: 1 finding'], ['Implement', 'done', 'round 1'], ["Claude's review", 'done', 'round 1: clean'], ['Codex check', 'done', 'round 1: clean'],
    ['Tests', 'current', 'tests running'], ['MR text', 'waiting', 'after the tests'], ['Merge request', 'waiting', 'not yet'],
  ]);
  assert.equal(page.$('jhead').querySelector('.strip .current')!.getAttribute('aria-current'), 'step');
  // The tests passed; the MR text's prompt came, then the job is ready with its text.
  await show(page, detail(preparing, facts({ checks: { tests: 'passed', e2e: null }, mr_prompt: true })));
  assert.deepEqual(strip(page).slice(4), [['Tests', 'done', 'passed'], ['MR text', 'current', 'being written'], ['Merge request', 'waiting', 'not yet']]);
  const ready = job('ready_for_human_review', { iteration: 1 });
  page.streams.at(-1)!.emit('jobs', { jobs: [ready] });
  await show(page, detail(ready, { ...facts({ checks: { tests: 'passed', e2e: null } }), mr: true }));
  assert.deepEqual(strip(page).slice(4), [['Tests', 'done', 'passed'], ['MR text', 'done', 'written'], ['Merge request', 'current', 'yours to open']]);
  // A change asked: the Implementer works on round 2 (and pauses in its turn); round 1's pass is no
  // credit for it. Published, round 2 waits until its own run passes.
  for (const next of [job('working', { iteration: 1 }), job('paused', { iteration: 1, paused: { from: 'working', step: 'turn', at: '2026-11-01T10:20:00.000Z' } })]) {
    page.streams.at(-1)!.emit('jobs', { jobs: [next] });
    await show(page, detail(next, facts({ checks: { tests: 'passed', e2e: null } })));
    assert.deepEqual(strip(page)[4], ['Tests', 'waiting', 'after the reviews'], next.state);
  }
  const published = job('awaiting_review', { iteration: 2 });
  page.streams.at(-1)!.emit('jobs', { jobs: [published] });
  await show(page, detail(published, facts({ checks: { tests: null, e2e: null } })));
  assert.deepEqual(strip(page)[4], ['Tests', 'waiting', 'after the reviews']);
  await show(page, detail(published, facts({ checks: { tests: 'passed', e2e: null } })));
  assert.deepEqual(strip(page)[4], ['Tests', 'done', 'passed']);
  // The ready job again, for its last step.
  page.streams.at(-1)!.emit('jobs', { jobs: [ready] });
  await show(page, detail(ready, { ...facts({ checks: { tests: 'passed', e2e: null } }), mr: true }));
  // The workspace lands its ready jobs: Landing, here owned by the landing, then held.
  const row = { name: 'app', path: '/srv/app', liveJobs: 1, problem: null, handoff: null, color: 'ws-red', app: 'app', description: null, derived_description: null, digest: { track: false, my_work: false } };
  page.streams.at(-1)!.emit('workspaces', { workspaces: [{ ...row, auto_land: true }], handoff_default: 'off', digest: null });
  await page.flush();
  assert.deepEqual(strip(page)[6], ['Landing', 'waiting', 'not yet']);
  await show(page, detail(ready, { ...facts({ checks: { tests: 'passed', e2e: null }, landing: { ownership: 'owned', outcome: null } }), mr: true }));
  assert.deepEqual(strip(page)[6], ['Landing', 'current', 'landing']);
  await show(page, detail(ready, { ...facts({ checks: { tests: 'passed', e2e: null }, landing: { ownership: 'free', outcome: 'held' } }), mr: true }));
  assert.deepEqual(strip(page)[6], ['Landing', 'stopped', 'Update held']);
  page.streams.at(-1)!.emit('workspaces', { workspaces: [row], handoff_default: 'off', digest: null });
  await page.flush();
  assert.deepEqual(strip(page)[6], ['Merge request', 'current', 'yours to open']);
});

test('job client: in MR preparation the chip and the title say what runs or what it waits for, the followed detail\'s label first, and the chip says “Writing the MR” while the text is written; the Tests step shows how far Cypress is and about how long it still takes, with the whole note as its hint, and the whole note where one of the two is missing; all clear after the e2e run', async () => {
  // The notes as the server builds them (src/dashboard-preparation.ts) from a log: the run started
  // 30.9 minutes ago and reached spec 34 of 81 after 23 minutes.
  const at = Date.parse('2026-11-01T11:00:00.000Z');
  const ago = (minutes: number): string => new Date(at - minutes * 60_000).toISOString();
  const prepared = { iteration: 1, updated_at: ago(40), mr_conflict_turn: false, base: 'main', continues: null, builds_on: null, builds_on_commit: null };
  const note = (timeout?: number): { label: string; cypress?: string } => {
    const lines = [
      { ts: ago(40), iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
      { ts: ago(30.9), iteration: 1, type: 'e2e_started', run: 'e1', command: 'e2e', ports: [], ...(timeout !== undefined ? { timeout_ms: timeout } : {}) },
      { ts: ago(7.9), iteration: 1, type: 'e2e_progress', run: 'e1', n: 34, m: 81, spec: 'a.cy.ts' },
    ];
    const found = preparationOf(prepared, lines.map((line) => `${JSON.stringify(line)}\n`).join(''), at);
    return { label: found.label, ...(found.cypress !== undefined ? { cypress: found.cypress.detail } : {}) };
  };
  const running = { enabled: { claude_review: true, codex_gate: true, tests: true, e2e: true, mr_text: true }, checks: { tests: 'passed', e2e: 'running' }, active: ['e2e'] };
  const shown = (label: string | undefined, extra: Record<string, unknown>): Detail => detail(job('preparing_mr', label === undefined ? {} : { preparation_label: label }), {
    iterations: [iteration(1, { review: CLEAN_REVIEW, gate: { ...CLEAN_REVIEW, reviewer: 'codex' } })], steps_facts: stepsFacts(extra),
  } as unknown as Partial<Omit<Detail, 'job'>>);
  const chipText = (page: Page): string[] => [headWord(page), headTitle(page)];
  const testsCell = (page: Page): Array<string | null> => {
    const tests = (page.$('jhead').querySelector('.strip')!.children as FakeElement[])[4]!;
    return [texts(tests)[1]!, tests.className, (tests.children[1] as FakeElement).className, tests.getAttribute('title')];
  };
  // The board's row still says the MR writer; the followed detail is newer and wins.
  const board = job('preparing_mr', { preparation_label: 'Writing the MR text' });
  const first = note(75 * 60_000);
  assert.deepEqual(first, { label: 'Running the end-to-end tests', cypress: 'Cypress: 34 of 81 specs, 30 min so far, about 34 min left (limit 75 min)' });
  const page = await openJob(shown(first.label, { ...running, cypress_progress: first.cypress }));
  page.streams.at(-1)!.emit('jobs', { jobs: [board] });
  await page.flush();
  assert.deepEqual(chipText(page), ['Running the end-to-end tests', 'Running the end-to-end tests']);
  assert.deepEqual(testsCell(page), ['34 of 81, about 34 min left', 'step current', 'wrap', `Tests: ${first.cypress!} (current)`]);
  // The limit in seconds, in milliseconds, or none when the run's start has none.
  for (const [timeout, words] of [[90_000, ' (limit 90 s)'], [1500, ' (limit 1500 ms)'], [undefined, '']] as const) {
    const next = note(timeout);
    await show(page, shown(next.label, { ...running, cypress_progress: next.cypress }));
    assert.deepEqual(testsCell(page), ['34 of 81, about 34 min left', 'step current', 'wrap', `Tests: Cypress: 34 of 81 specs, 30 min so far, about 34 min left${words} (current)`]);
  }
  // The server sends the count alone while no time is known; other words are shown as they are.
  for (const cypress of ['Cypress: 34 of 81 specs, 30 min so far (limit 75 min)', 'Cypress: about 34 min left', 'Cypress: half of the specs, about 3.5 min left']) {
    await show(page, shown(first.label, { ...running, cypress_progress: cypress }));
    assert.deepEqual(testsCell(page).slice(0, 3), [cypress, 'step current', 'wrap']);
  }
  // The tests and a wait are named in the chip word for word, as in the title.
  for (const label of ['Running the tests', 'Waiting for app/T-9 to land']) {
    await show(page, shown(label, { ...running, cypress_progress: first.cypress }));
    assert.deepEqual([chipText(page), testsCell(page)[0]], [[label, label], '34 of 81, about 34 min left']);
  }
  // A detail of another state does not lend its label: the board's.
  await show(page, detail(job('needs_human', { preparation_label: 'Running the end-to-end tests' })));
  assert.deepEqual(chipText(page), ['Writing the MR', 'Writing the MR text']);
  // The run ended: the MR writer, the plain Tests note; without any label the state's word and sentence.
  await show(page, shown('Writing the MR text', { ...running, checks: { tests: 'passed', e2e: 'passed' }, active: [] }));
  assert.deepEqual(chipText(page), ['Writing the MR', 'Writing the MR text']);
  assert.deepEqual(strip(page)[4], ['Tests', 'done', 'passed']);
  assert.equal(((page.$('jhead').querySelector('.strip')!.children[4] as FakeElement).children[1] as FakeElement).className, '');
  page.streams.at(-1)!.emit('jobs', { jobs: [job('preparing_mr')] });
  await show(page, shown(undefined, { ...running, checks: { tests: 'running', e2e: null }, active: ['tests'] }));
  assert.deepEqual(chipText(page), ['Writing the MR', 'Writing the MR text']);
  assert.deepEqual(strip(page)[4], ['Tests', 'current', 'tests running']);
});

test('job client: the strip\'s reviewers and tests: a step the job does not run has no cell, a gate level of none is "Skipped"; findings wait for the rework with their count; a reviewer\'s stop or a test stop shows stopped; without the facts the steps wait', async () => {
  const working = job('working', { iteration: 1 });
  const withFacts = (row: Job, facts: Record<string, unknown> | null, gate: unknown = GATE_FIX) => detail(row, {
    iterations: [iteration(1, { review: CLEAN_REVIEW, gate })], ...(facts === null ? {} : { steps_facts: stepsFacts(facts) }) } as unknown as Partial<Omit<Detail, 'job'>>);
  const page = await openJob(withFacts(working, {}));
  // Working on round 2: Implement current; round 1's clean review and its gate's 1 blocker or major to fix wait for the rework.
  assert.deepEqual(strip(page).slice(1, 5), [['Implement', 'current', 'round 2'], ["Claude's review", 'waiting', 'round 1: clean'], ['Codex check', 'waiting', 'round 1: 1 to fix'], ['Tests', 'waiting', 'after the reviews']]);
  // The tests are never off: without a test command (or a step) they stay required and wait, with no credit.
  await show(page, withFacts(working, { enabled: { claude_review: false, codex_gate: true, tests: false, e2e: false, mr_text: true }, gate_level: 'none' }));
  assert.deepEqual(strip(page).slice(1, 4), [['Implement', 'current', 'round 2'], ['Codex check', 'done', 'Skipped'], ['Tests', 'waiting', 'after the reviews']]);
  await show(page, withFacts(working, { enabled: { claude_review: false, codex_gate: false, tests: true, e2e: false, mr_text: false } }));
  assert.deepEqual(strip(page).map((step) => step[0]), ['Plan', 'Implement', 'Tests', 'Merge request']);
  const ready = job('ready_for_human_review', { iteration: 1 });
  page.streams.at(-1)!.emit('jobs', { jobs: [ready] });
  await show(page, withFacts(ready, { enabled: { claude_review: true, codex_gate: true, tests: false, e2e: false, mr_text: true }, checks: { tests: 'unavailable', e2e: null } }));
  assert.deepEqual(strip(page)[4], ['Tests', 'waiting', 'tests could not run']);
  // Facts that could not be read (the gate level, the workflow's snapshot or checkpoint: null): those
  // steps wait, whatever an earlier verdict or the progress's phase says.
  const reviewing = job('awaiting_review', { iteration: 1, progress: { steps: [], phase: 'codex', fix_round: 0, ready_from: '2026-11-01T10:40:00.000Z', ready_to: '2026-11-01T10:40:00.000Z' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [reviewing] });
  await show(page, withFacts(reviewing, { enabled: { claude_review: true, codex_gate: null, tests: true, e2e: false, mr_text: true } }, { ...CLEAN_REVIEW, reviewer: 'codex' }));
  assert.deepEqual(strip(page).slice(2, 4), [["Claude's review", 'done', 'round 1: clean'], ['Codex check', 'waiting', 'not known']]);
  await show(page, withFacts(reviewing, { enabled: { claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null } }, { ...CLEAN_REVIEW, reviewer: 'codex' }));
  assert.deepEqual(strip(page).slice(2, 6), [["Claude's review", 'waiting', 'not known'], ['Codex check', 'waiting', 'not known'], ['Tests', 'waiting', 'not known'], ['MR text', 'waiting', 'not known']]);
  // A workflow job whose classic claude_review is false: its unreadable facts still win, and its cell stays.
  const flagged = { ...reviewing, claude_review: false };
  page.streams.at(-1)!.emit('jobs', { jobs: [flagged] });
  await show(page, withFacts(flagged, { enabled: { claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null } }));
  assert.deepEqual(strip(page)[2], ["Claude's review", 'waiting', 'not known']);
  // Known facts take the cell away; without any facts the job's claude_review does.
  await show(page, withFacts(flagged, { enabled: { claude_review: false, codex_gate: true, tests: true, e2e: false, mr_text: true } }));
  assert.equal(strip(page)[2]![0], 'Codex check');
  await show(page, withFacts(flagged, null));
  assert.equal(strip(page)[2]![0], 'Codex check');
  // The gate's stop: Codex check stopped; a test stop: Tests stopped; the Implementer's own stop: Implement stopped.
  const gateStop = job('needs_human', { iteration: 1, error: { code: 'gate_rounds', message: 'x' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [gateStop] });
  await show(page, withFacts(gateStop, {}));
  assert.deepEqual(strip(page)[3], ['Codex check', 'stopped', 'round 1: 1 to fix']);
  const testStop = job('needs_human', { iteration: 1, error: { code: 'tests_failed', message: 'x' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [testStop] });
  await show(page, withFacts(testStop, { checks: { tests: 'failed', e2e: null } }, { ...CLEAN_REVIEW, reviewer: 'codex' }));
  assert.deepEqual(strip(page).slice(3, 5), [['Codex check', 'done', 'round 1: clean'], ['Tests', 'stopped', 'failed']]);
  const turnStop = job('needs_human', { iteration: 1, error: { code: 'max_turns', message: 'x' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [turnStop] });
  await show(page, withFacts(turnStop, null));
  assert.deepEqual(strip(page).slice(0, 2), [['Plan', 'done', 'not checked'], ['Implement', 'stopped', 'round 2: stopped']]);
  // Without the facts (an older detail) Tests waits.
  assert.deepEqual(strip(page)[4], ['Tests', 'waiting', 'after the reviews']);
  // Round 1 reviewed clean by both, then the Implementer on round 2, stopped or paused in its turn:
  // round 1's verdicts are no reviews of round 2, both wait; round 1 shown again (a gate stop), both done.
  const cleanBoth = { ...CLEAN_REVIEW, reviewer: 'codex' };
  const pausedTurn = job('paused', { iteration: 1, paused: { from: 'working', step: 'turn', at: '2026-11-01T10:20:00.000Z' } });
  for (const row of [turnStop, pausedTurn]) {
    page.streams.at(-1)!.emit('jobs', { jobs: [row] });
    await show(page, withFacts(row, {}, cleanBoth));
    assert.deepEqual(strip(page).slice(2, 4), [["Claude's review", 'waiting', 'round 1: clean'], ['Codex check', 'waiting', 'round 1: clean']], row.state);
  }
  const ledgerStop = job('needs_human', { iteration: 1, error: { code: 'review_churn', message: 'x' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [ledgerStop] });
  await show(page, withFacts(ledgerStop, {}, cleanBoth));
  assert.deepEqual(strip(page).slice(2, 4), [["Claude's review", 'done', 'round 1: clean'], ['Codex check', 'done', 'round 1: clean']]);
});

test('job client: the strip shows a reviewer without a record of the job\'s round as skipped once the job is past its reviews, and as before while the review may still come or its round is not read yet; Plan is not known before the detail came', async () => {
  const CLEAN_GATE = { ...CLEAN_REVIEW, reviewer: 'codex' };
  // Round 2: Claude's clean review alone, the Codex check's finding in round 1. Or round 1 clean by both and nothing in round 2.
  const small = [iteration(1, { review: CLEAN_REVIEW, gate: GATE_FIX }), iteration(2, { review: CLEAN_REVIEW })];
  const quick = [iteration(1, { review: CLEAN_REVIEW, gate: CLEAN_GATE }), iteration(2)];
  const past = [job('preparing_mr', { iteration: 2 }), job('ready_for_human_review', { iteration: 2 }), job('handed_over', { iteration: 2 }), job('pushed', { iteration: 2 })];
  const page = await openJob(detail(past[0]!), () => undefined, undefined, [{ ...job('working'), ticket: 'T-2' }]);
  const reviewers = async (row: Job, iterations: Array<Record<string, unknown>>, facts: Record<string, unknown> | null = { gate_level: 'light' }): Promise<string[][]> => {
    page.streams.at(-1)!.emit('jobs', { jobs: [row] });
    await show(page, detail(row, { iterations, ...(facts === null ? {} : { steps_facts: stepsFacts(facts) }) } as unknown as Partial<Omit<Detail, 'job'>>));
    return strip(page).filter(([name]) => name === "Claude's review" || name === 'Codex check');
  };
  for (const row of past) {
    assert.deepEqual(await reviewers(row, small), [["Claude's review", 'done', 'round 2: clean'], ['Codex check', 'done', 'Skipped']], row.state);
    assert.deepEqual(await reviewers(row, quick), [["Claude's review", 'done', 'Skipped'], ['Codex check', 'done', 'Skipped']], row.state);
  }
  const ready = past[1]!;
  // Without the facts (an older detail) too; one that is off has no cell, and not known stays.
  assert.deepEqual(await reviewers(ready, small, null), [["Claude's review", 'done', 'round 2: clean'], ['Codex check', 'done', 'Skipped']]);
  assert.deepEqual(await reviewers(ready, quick, { enabled: { claude_review: false, codex_gate: null, tests: true, e2e: false, mr_text: true } }), [['Codex check', 'waiting', 'not known']]);
  // A check that failed left a record: it was not skipped.
  assert.deepEqual((await reviewers(ready, [iteration(1), iteration(2, { review: CLEAN_REVIEW, gate: { reviewer: 'codex', error: 'No answer.' } })]))[1], ['Codex check', 'waiting', 'round 2: failed']);
  // While the job is reviewed, or stopped, the review may still come.
  for (const row of [job('awaiting_review', { iteration: 2 }), job('needs_human', { iteration: 2, error: { code: 'tests_failed', message: 'x' } })]) {
    assert.deepEqual(await reviewers(row, small), [["Claude's review", 'done', 'round 2: clean'], ['Codex check', 'waiting', 'round 1: 1 to fix']], row.state);
    assert.deepEqual(await reviewers(row, quick), [["Claude's review", 'waiting', 'round 1: clean'], ['Codex check', 'waiting', 'round 1: clean']], row.state);
  }
  // The ready job's round is not in the detail yet; then it is, in a detail read before its reviews ended.
  assert.deepEqual(await reviewers(ready, small.slice(0, 1)), [["Claude's review", 'waiting', 'round 1: clean'], ['Codex check', 'waiting', 'round 1: 1 to fix']]);
  await show(page, detail(job('awaiting_review', { iteration: 2 }), { iterations: small, steps_facts: stepsFacts() } as unknown as Partial<Omit<Detail, 'job'>>));
  assert.deepEqual(strip(page)[3], ['Codex check', 'waiting', 'round 1: 1 to fix']);
  // Another job, whose detail has not come: whether its plan was checked is not known.
  page.streams.at(-1)!.emit('jobs', { jobs: [ready, { ...job('working'), ticket: 'T-2' }] });
  page.location.hash = '#app/T-2';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual(strip(page).slice(0, 2), [['Plan', 'done', 'not known'], ['Implement', 'current', 'round 2']]);
});

test('job client: while the reviews are awaited, the header\'s tooltip and the composer\'s sentence name the reviewers that the strip shows: a step that is off and a gate at level none review nothing, one not known names nobody, and without facts of the job\'s iteration the job\'s own Claude setting decides', async () => {
  const row = job('awaiting_review', { iteration: 2 });
  const page = await openJob(detail(row));
  const steps = (claude_review: boolean | null, codex_gate: boolean | null) => ({ enabled: { claude_review, codex_gate, tests: true, e2e: false, mr_text: true } });
  // The tooltip and the composer's sentence, and the notes of the strip's two reviewers.
  const said = async (listed: Job, read: Job, facts: Record<string, unknown> | null): Promise<{ tooltip: string | null; composer: string; notes: string[] }> => {
    page.streams.at(-1)!.emit('jobs', { jobs: [listed] });
    await show(page, detail(read, (facts === null ? {} : { steps_facts: stepsFacts(facts) }) as unknown as Partial<Omit<Detail, 'job'>>));
    return { tooltip: page.$('jhead').querySelector('.sentence')!.getAttribute('title'), composer: page.$('composer-sentence').textContent, notes: strip(page).filter(([name]) => name === "Claude's review" || name === 'Codex check').map((step) => step[2]!) };
  };
  const [both, claude, gate, awaiting] = ['Claude and Codex are reviewing round 2', 'Claude is reviewing round 2', 'The Codex check is reviewing round 2', 'Awaiting review of round 2'];
  const cases: Array<[string, Record<string, unknown> | null, string, string[]]> = [
    ['both', {}, both, ['not yet', 'not yet']],
    ['one handler active', { active: ['claude_review'] }, both, ['round 2', 'not yet']],
    ['Claude off', steps(false, true), gate, ['not yet']],
    ['gate off', steps(true, false), claude, ['not yet']],
    ['level none', { gate_level: 'none' }, claude, ['not yet', 'Skipped']],
    ['level not read', { gate_level: null }, both, ['not yet', 'not yet']],
    ['neither: both off', steps(false, false), awaiting, []],
    ['neither: Claude off, level none', { ...steps(false, true), gate_level: 'none' }, awaiting, ['Skipped']],
    ['Claude not known', steps(null, true), awaiting, ['not known', 'not yet']],
    ['gate not known', steps(true, null), awaiting, ['not yet', 'not known']],
    ['without facts', null, both, ['not yet', 'not yet']],
  ];
  for (const [name, facts, sentence, notes] of cases) {
    assert.deepEqual(await said(row, row, facts), { tooltip: sentence, composer: `${sentence}.`, notes }, name);
  }
  // Without facts, the job's own setting; with them, the facts over it.
  const withoutClaude = job('awaiting_review', { iteration: 2, claude_review: false });
  assert.deepEqual(await said(withoutClaude, withoutClaude, null), { tooltip: gate, composer: `${gate}.`, notes: ['not yet'] });
  assert.deepEqual(await said(withoutClaude, withoutClaude, {}), { tooltip: both, composer: `${both}.`, notes: ['not yet', 'not yet'] });
  // The board's row is an iteration ahead of the detail: its facts say nothing of the new iteration.
  const earlier = job('awaiting_review', { iteration: 1 });
  assert.equal((await said(row, earlier, steps(false, true))).tooltip, both);
  assert.equal((await said(withoutClaude, earlier, { gate_level: 'none' })).tooltip, gate);
});

test('job client: the Stream says what a change of state is, and names no review: after an accepted stop the merge request is written; with Show everything a round that goes back to work goes back to the Implementer', async () => {
  const change = (k: string, from: string, to: string, extra: Record<string, unknown> = {}) => ({ k, ts: `2026-11-01T10:0${k}:00.000Z`, it: 2, who: 'factory', t: 'state', from, to, ...extra });
  const entries = [
    { k: '1', ts: '2026-11-01T10:01:00.000Z', it: 1, who: 'factory', t: 'prompt', kind: 'implement', text: '/implement', first: '/implement', task_changed: false },
    change('2', 'awaiting_review', 'working'), change('3', 'awaiting_review', 'needs_human', { code: 'gate_failed', msg: 'No verdict.' }), change('4', 'needs_human', 'preparing_mr'),
  ];
  const page = await openJob(detail(job('preparing_mr', { iteration: 2 })), (path) => (/\/stream\?from=0$/.test(path) ? { entries, next: 5, end: true } : undefined));
  const line = (k: string): string | undefined => page.$('stream').querySelectorAll('li.e').find((entry) => entry.dataset.k === k)?.querySelector('b')?.textContent;
  assert.deepEqual([line('2'), line('4')], [undefined, 'After the stop: Writing the MR']);
  page.$('rounds-bar').querySelector('[data-everything]')!.click();
  assert.deepEqual([line('2'), line('4')], ['Working · back to the Implementer', 'Writing the MR']);
});

// The header's Job ▾ menu and its items.
const jobMenuOf = (page: Page): FakeElement => page.$('jhead').querySelector('[data-jobmenu]')!;
const jobItems = (page: Page): FakeElement[] => page.$('jhead').querySelectorAll('.job-menu [role="menuitem"]');

test('job client: Job ▾ holds the job\'s own actions the server lists and allows (Stop… outside a stop); it opens on a click, moves with the arrows, closes on Escape, a click outside and a choice; Pause posts at once', async () => {
  const page = await openJob(detail(job('working')));
  const toggle = jobMenuOf(page);
  assert.deepEqual([toggle.textContent, toggle.getAttribute('aria-haspopup'), toggle.getAttribute('aria-expanded'), page.$('jhead').querySelector('.job-menu')!.hidden], ['Job ▾', 'menu', 'false', true]);
  // The composer keeps the message actions only.
  assert.deepEqual(texts(page.$('acts')), ['Send']);
  toggle.click();
  assert.deepEqual(jobItems(page).map((item) => [item.textContent, item.className, item.id]), [['Pause', 'ho-item', 'job-pause'], ['Stop…', 'ho-item danger', 'job-abort']]);
  // The focus as the element's id or text, so a failure prints a string, never the page's elements.
  const focused = (): string => page.document.activeElement?.id || page.document.activeElement?.textContent || '';
  assert.deepEqual([page.$('jhead').querySelector('.job-menu')!.hidden, jobMenuOf(page).getAttribute('aria-expanded'), focused()], [false, 'true', 'job-pause']);
  page.key('ArrowDown');
  assert.equal(focused(), 'job-abort');
  page.key('ArrowDown');
  assert.equal(focused(), 'job-pause');
  // Escape closes the menu only, the focus back on Job ▾.
  page.key('Escape');
  assert.deepEqual([page.$('jhead').querySelector('.job-menu')!.hidden, page.$('job').hidden, focused()], [true, false, 'Job ▾']);
  // A click outside closes it.
  jobMenuOf(page).click();
  page.$('composer-sentence').click();
  assert.equal(page.$('jhead').querySelector('.job-menu')!.hidden, true);
  // Pause posts at once and closes the menu.
  jobMenuOf(page).click();
  page.$('job-pause').click();
  await page.flush();
  assert.deepEqual([posted(page), page.$('jhead').querySelector('.job-menu')!.hidden], [[['api/jobs/app/T-1/pause', {}]], true]);
});

test('job client: a paused job has Resume beside Job ▾ and in it; Resume from a turn carries the message box\'s text; Pause then Resume as the job moves', async () => {
  const page = await openJob(detail(job('working')));
  const paused = job('paused', { paused: { from: 'working', step: 'turn', at: '2026-11-01T10:04:00.000Z' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [paused] });
  await show(page, detail(paused));
  const beside = page.$('resume-button');
  assert.deepEqual([beside.textContent, beside.className, beside.parentNode === page.$('jhead').querySelector('.tools'), beside.disabled], ['Resume', 'btn small primary', true, false]);
  jobMenuOf(page).click();
  assert.deepEqual(jobItems(page).map((item) => item.textContent), ['Resume', 'Restart…', 'Stop…']);
  page.key('Escape');
  page.$('msg').value = 'Mind the guard.';
  page.$('resume-button').click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/jobs/app/T-1/resume', { message: 'Mind the guard.' }]]);
  // Working again: Pause in Job ▾, no Resume beside it.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('working')] });
  await show(page, detail(job('working')));
  assert.equal(page.document.getElementById('resume-button') === null, true);
  jobMenuOf(page).click();
  assert.deepEqual(jobItems(page).map((item) => item.textContent), ['Pause', 'Stop…']);
});

test('job client: Archive of a run completed without a change: the question says what is put away, the outcome where the record is and the toast that it is there, and both where its results stay; each adds what the job saved about its worktree and branch, and nothing without it', async () => {
  const question = "Archives the ticket's record and, if the Task file is still in the workspace, the file with its merge request text and pictures.";
  const where = 'jobs/app/T-1.20261101T110000Z';
  // What the factory itself writes: both stay, and the branch alone.
  const both = completedStays('/wt/T-1', 'T-1-demo', 'the worktree has local files or changes');
  const branch = completedStays('/wt/T-1', 'T-1-demo', 'the branch has settings of its own', true);
  assert.deepEqual([both, branch], [
    'The worktree /wt/T-1 and the branch T-1-demo stay: the worktree has local files or changes.', 'The worktree /wt/T-1 is gone, and the branch T-1-demo stays: the branch has settings of its own.',
  ]);
  const cases: Array<[string | undefined, string | undefined, string]> = [
    // A clean run has no note; a blank one adds nothing.
    [undefined, where, ''], ['  ', undefined, ''], [both, where, ` ${both}`], [branch, where, ` ${branch}`],
  ];
  for (const [note, archived, added] of cases) {
    const saved = note === undefined ? {} : { completion_note: note };
    const page = await openJob(detail(job('completed', { iteration: 0, ...saved })));
    jobMenuOf(page).click();
    page.$('job-archive').click();
    assert.equal(page.$('confirm-text').textContent, `${question}${added}`);
    page.$('confirm-ok').click();
    await page.flush();
    page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/archive').at(-1)!
      .respond(200, { ok: true, result: { branch: 'T-1-demo', completed: true, ...(archived === undefined ? {} : { archived }), ...saved } });
    await page.flush();
    assert.equal(page.$('action-status').textContent, `Archived the ticket's record in ${archived ?? 'the state directory'}. Its results stay in Stats, under Tickets.${added}`);
    assert.equal(page.$('toast-text').textContent, `Archived the ticket's record. Its results stay in Stats, under Tickets.${added}`);
    assert.equal(page.location.hash.startsWith('#archive/'), false);
  }
});

test('job client: Stop…, Restart… and Archive… of Job ▾ ask first with the key and what they do; Cancel sends nothing; the action is checked again before it is posted; from Changes the Stream opens with it', async () => {
  const page = await openJob(detail(job('working')), (path) => (path === 'api/jobs/app/T-1/changes' ? { base: { ref: 'main', commit: null }, iterations: [] } : undefined), undefined, [], '/changes');
  assert.deepEqual(shownScreens(page), ['scrChanges']);
  jobMenuOf(page).click();
  page.$('job-abort').click();
  assert.deepEqual(shownScreens(page), ['scrStream']);
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent, page.$('confirm-ok').textContent], [false, 'Stop app/T-1?', 'Stop, keep the worktree']);
  assert.match(page.$('confirm-text').textContent, /^Ends the work on branch T-1-demo: the Implementer session stops/);
  page.$('confirm-cancel').click();
  assert.deepEqual([page.$('confirm').hidden, posted(page)], [true, []]);
  // The job ended meanwhile: the confirmed Stop is not posted and the line says why.
  jobMenuOf(page).click();
  page.$('job-abort').click();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('aborted')] });
  await show(page, detail(job('aborted')));
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual([posted(page), page.$('action-status').textContent], [[], 'Not sent: the job is already aborted.']);
  // A finished job: Restart… and Archive…, each with its own confirmation.
  jobMenuOf(page).click();
  assert.deepEqual(jobItems(page).map((item) => item.textContent), ['Restart…', 'Archive…']);
  page.$('job-archive').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-text').textContent, page.$('confirm-ok').textContent],
    ['Archive app/T-1?', 'Archives the ticket: its worktree is removed and T-1 leaves the board. The branch T-1-demo and its commits stay.', 'Archive']);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/jobs/app/T-1/archive', {}]]);
  jobMenuOf(page).click();
  page.$('job-restart').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-ok').textContent], ['Restart app/T-1?', 'Restart']);
  // At a stop Abort keeps the stop's own word.
  const stopped = job('needs_human', { error: { code: 'max_turns', message: 'x' } });
  page.$('confirm-cancel').click();
  page.streams.at(-1)!.emit('jobs', { jobs: [stopped] });
  await show(page, detail(stopped));
  jobMenuOf(page).click();
  assert.deepEqual(jobItems(page).map((item) => item.textContent), ['Abort…']);
  page.$('job-abort').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-ok').textContent], ['Abort app/T-1?', 'Abort, keep the worktree']);
});

test('job client: the switch: Stream (s), Changes (N) (c), Merge request (m), aria-selected on the current one; before Clean Merge request opens and says when the text comes; Escape goes back', async () => {
  const shown = detail(job('awaiting_review', { files: 3 }), { iterations: [iteration(1)] });
  const page = await openJob(shown, (path) => (path.endsWith('/report') || path.endsWith('/patch') || path.endsWith('/mr') ? 'text' : undefined));
  assert.deepEqual(tabs(page).map((tab) => [tab.textContent, tab.getAttribute('aria-selected')]), [['Stream s', 'true'], ['Changes 3 c', 'false'], ['Merge request m', 'false']]);
  assert.deepEqual([tabOf(page, 'mr').getAttribute('aria-disabled'), tabOf(page, 'mr').disabled, tabOf(page, 'mr').getAttribute('title')], [null, false, 'No merge request yet: the text is written at Clean']);
  // The page and its switch are named after the ticket; the menu Job ▾ keeps its own name.
  jobMenuOf(page).click();
  const nameOf = (element: FakeElement | null): string | null | undefined => element?.getAttribute('aria-label');
  assert.deepEqual([nameOf(page.$('job')), nameOf(page.$('jhead').querySelector('[role="tablist"]')), nameOf(page.$('job').querySelector('.job-menu'))], ['Ticket', 'Ticket screens', 'Job']);
  jobMenuOf(page).click();
  // c opens Changes; s goes back to the Stream; a click on Changes as well.
  page.key('c');
  await page.flush();
  assert.deepEqual([shownScreens(page), page.location.hash, tabOf(page, 'changes').getAttribute('aria-selected')], [['scrChanges'], '#app/T-1/changes', 'true']);
  page.key('s');
  assert.deepEqual([shownScreens(page), page.location.hash], [['scrStream'], '#app/T-1']);
  tabOf(page, 'changes').click();
  assert.deepEqual(shownScreens(page), ['scrChanges']);
  // Without MR text, m opens the screen, which says when the factory writes the text; nothing is read.
  page.key('m');
  await page.flush();
  assert.deepEqual([shownScreens(page), page.location.hash], [['scrMr'], '#app/T-1/mr']);
  assert.equal(page.$('scrMr').querySelector('.mr-none')!.querySelector('b')!.textContent, 'No merge request yet');
  assert.equal(gets(page, 'api/jobs/app/T-1/mr-view').length, 0);
  tabOf(page, 'changes').click();
  tabOf(page, 'mr').click();
  assert.deepEqual(shownScreens(page), ['scrMr']);
  // Escape: a screen of the job to its Stream (the Stream to the board, below).
  page.key('Escape');
  assert.deepEqual([shownScreens(page), page.location.hash], [['scrStream'], '#app/T-1']);
  // With MR text: m opens it, the count is left out when it is not a number.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('ready_for_human_review', { files: null })] });
  await show(page, detail(job('ready_for_human_review', { files: null }), { mr: true, iterations: [iteration(1)] }));
  assert.deepEqual([tabOf(page, 'mr').getAttribute('aria-disabled'), tabOf(page, 'mr').disabled, tabOf(page, 'mr').getAttribute('title'), tabOf(page, 'changes').textContent], [null, false, 'The merge request text', 'Changes c']);
  page.key('m');
  await page.flush();
  assert.deepEqual([shownScreens(page), page.location.hash], [['scrMr'], '#app/T-1/mr']);
  assert.deepEqual([gets(page, 'api/jobs/app/T-1/mr-view').length, gets(page, 'api/jobs/app/T-1/mr').length], [1, 0]);
  page.$('toast-close').click();
  page.key('Escape');
  assert.deepEqual(shownScreens(page), ['scrStream']);
  page.key('Escape');
  assert.deepEqual([page.$('job').hidden, page.location.hash], [true, '#board']);
});

// SF-079: the Changes screen replaced the old Changes view: none of its elements is left, and the
// tab's count is still job.files. The screen itself is tested in dashboard-changes-client.test.ts.
test('job client: the old Changes view is gone; Changes (N) counts job.files; the screen reads the changes route', async () => {
  const shown = detail(job('awaiting_review', { iteration: 1, files: 4 }), { iterations: [iteration(1)] });
  const page = await openJob(shown, (path) => (path === 'api/jobs/app/T-1/changes' ? { base: { ref: 'main', commit: null }, iterations: [] } : undefined), undefined, [], '/changes');
  for (const id of ['no-iterations', 'changes-body', 'iteration-picker', 'iteration-meta', 'report-box', 'iteration-report', 'files-summary', 'no-files', 'files-list', 'patch-note', 'patch-body']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
  assert.deepEqual([shownScreens(page), tabOf(page, 'changes').textContent], [['scrChanges'], 'Changes 4 c']);
  assert.equal(gets(page, 'api/jobs/app/T-1/changes').length, 1);
  assert.equal(page.requests.filter((request) => /\/iterations\/\d+\/patch$/.test(request.path)).length, 0);
});

// SF-080: the Merge request screen replaced the old MR view: none of its elements is left and the
// page reads mr-view, never the plain mr route. The screen itself is tested in
// merge-request-client.test.ts.
test('job client: the old MR view is gone; the Merge request screen reads mr-view; without MR text it says when it comes', async () => {
  const page = await openJob(detail(job('working')), () => undefined, undefined, [], '/mr');
  for (const id of ['no-mr', 'mr-panel', 'mr-copy', 'mr-copy-status', 'mr-copy-text', 'mr-body', 'mr-unapplied', 'mr-unapplied-note', 'mr-unapplied-list']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
  assert.deepEqual(shownScreens(page), ['scrMr']);
  assert.equal(page.$('scrMr').textContent, 'No merge request yetThe factory writes the merge request text at Clean, once the reviews are clean or you accept the iteration. It shows here then.');
  assert.equal(gets(page, 'api/jobs/app/T-1/mr-view').length, 0);
  await show(page, detail(job('ready_for_human_review'), { mr: true }));
  assert.deepEqual([gets(page, 'api/jobs/app/T-1/mr-view').length, gets(page, 'api/jobs/app/T-1/mr').length], [1, 0]);
});

// ---------- The hand-over (SF-073) and its panel (SF-107) ----------

const HANDOVER = {
  branch: 'T-1-demo', saved: 'a'.repeat(40), base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null,
  at: '2026-11-01T10:06:00.000Z', checked_at: null, step: null,
};

// The Merge request screen's mr-view of a valid text (src/execution/shared.ts MrView), read only.
const MR_TITLE = 'feat(T-1): Demo';
const MR_BODY = [...MR_REQUIRED_HEADINGS.flatMap((heading) => [heading, 'Text.'])].join('\n');
const MR_VIEW = {
  title: MR_TITLE, body: MR_BODY, factory: { title: MR_TITLE, body: MR_BODY }, edited: false, factory_new_at: null, branch: 'T-1-demo', base: 'main',
  branch_editable: false, branch_reason: 'The branch is in your checkout.', base_editable: false, base_reason: null, problems: [], pushed: false, pushed_at: null,
  editable: false, readonly_reason: 'The branch is in your checkout.', target: { host: 'github', repository: 'acme/app' },
  rules: {
    title: { source: titleRule(DEFAULT_MR_FORM.title, 'T-1').source, flags: 'u', shown: shownTitle(DEFAULT_MR_FORM.title, 'T-1') }, commit_types: COMMIT_TYPES, max_header_chars: MAX_HEADER_CHARS,
    required_headings: MR_REQUIRED_HEADINGS, exact_headings: false, manual_claim: { source: MANUAL_CLAIM.source, flags: MANUAL_CLAIM.flags },
  },
  commit: { title: MR_TITLE, body: MR_BODY }, commit_differs: false, notes: '',
};

function handedOver(extra: Record<string, unknown> = {}): Job {
  return job('handed_over', { prepared_commit: 'a'.repeat(40), worktree: null, handover: HANDOVER, handoff_skipped: null, mr_host: { host: 'github', reason: null }, ...extra });
}

const FILE_CHANGES = [
  { path: 'README.md', status: 'modified', sensitive: 'no', scope: 'none', additions: 3, deletions: 1 },
  { path: 'a.txt', status: 'added', sensitive: 'no', scope: 'none', additions: 2, deletions: 0 },
];

function entry(id: string, status: string, reviewer = 'claude') {
  return {
    id, iteration: 1, reviewer, severity: 'major', path: 'README.md', problem: `Problem of ${id}.`, expected: 'Better.', status,
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
  };
}

const panelOf = (page: Page): FakeElement => page.$('handover-panel');
// The panel's button whose text starts with the label (a menu item has a second line).
const inPanel = (page: Page, label: string): FakeElement => panelOf(page).querySelectorAll('button').find((node) => node.textContent.startsWith(label))!;
const menuOf = (page: Page): FakeElement => panelOf(page).querySelector('.ho-menu')!;
const posts = (page: Page, action: string): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/jobs/app/T-1/${action}`);
const typeMessage = (page: Page, text: string): void => {
  page.$('msg').value = text;
  page.$('msg').dispatch('input');
};
// The one row of a ready job: the texts of its parts, those that are primary, and .crow with the message field.
const readyOf = (page: Page): FakeElement => page.$('ready-panel');
const READY_ROW = ['Review', 'Review the merge request', 'Ask for a change', 'Hand over to my checkout'];
const primaries = (page: Page): string[] => readyOf(page).all().filter((node) => node.classList.contains('primary')).map((node) => node.id);
const DIRTY = 'Not in your checkout: it has changes of its own.';
const crowOf = (page: Page): FakeElement => page.$('composer').querySelector('.crow')!;

// The hand-over (SF-073) in the composer: a handed-over job's hand-over panel (SF-107) and a ready
// one the hand-over skipped, each action posted at once.
test('job client (SF-073): a handed-over job says "In your checkout on <branch>" and shows its hand-over panel; a ready one with handoff_skipped says why beside Hand over to my checkout', async () => {
  const handed = handedOver();
  const page = await openJob(detail(handed, { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  const acts = (): FakeElement[] => page.$('acts').children as FakeElement[];
  const posted = (action: string): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/jobs/app/T-1/${action}`);
  assert.deepEqual([headWord(page), headTitle(page)], ['In your checkout','In your checkout on T-1-demo']);
  // Only the bold sentence stays above the panel; the bar's row is empty.
  assert.deepEqual(texts(page.$('composer-sentence')), ['In your checkout on T-1-demo.']);
  assert.deepEqual([acts().length, page.$('msg').disabled, panelOf(page).contains(page.$('msg'))], [0, false, true]);
  // The card on the board says where the job is, with one button to its Merge request screen.
  const card = page.$('list-you').querySelectorAll('.card').find((node) => node.dataset.key === 'app/T-1')!;
  assert.equal(card.querySelector('.say')!.className, 'say ready');
  assert.equal(card.querySelector('.say')!.textContent, 'In your checkout');
  assert.deepEqual(card.querySelectorAll('button').map((node) => [node.textContent, node.dataset.screen, node.dataset.focus]), [['Review', 'mr', undefined]]);

  // Take it back (in More) goes at once.
  inPanel(page, 'More ▾').click();
  inPanel(page, 'Take it back').click();
  await page.flush();
  assert.deepEqual(posted('takeback').map((request) => request.body), ['{}']);
  posted('takeback')[0]!.respond(200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', worktree: '/wt/T-1' } });
  await page.flush();
  assert.match(page.$('action-status').textContent, /^Taken back: /);

  // Ready for review, not handed over: the reason in the row, and Hand over to my checkout after it.
  const skipped = job('ready_for_human_review', { worktree: '/wt/T-1', handoff_skipped: { code: 'checkout_dirty', message: 'T-1: ready, but your checkout has changes; hand it over when you are ready' }, handover: null, mr_host: { host: 'github', reason: null } });
  page.streams.at(-1)!.emit('jobs', { jobs: [skipped] });
  await show(page, detail(skipped));
  assert.deepEqual(texts(readyOf(page)), [...READY_ROW.slice(0, 3), DIRTY, READY_ROW[3]]);
  assert.deepEqual([page.$('composer-sentence').hidden, page.$('ready-handover-button').disabled, page.$('ready-handover-button').getAttribute('aria-describedby')], [true, false, 'ready-handover-why']);
  page.$('ready-handover-button').click();
  await page.flush();
  assert.deepEqual(posted('handover').map((request) => request.body), ['{}']);
});

test('job client (SF-107): a handed-over job shows the hand-over panel: the heading with More, the facts, the way to the Merge request screen and Ask for changes, in place of the button row', async () => {
  const ledger = [entry('R4', 'accepted_risk'), entry('S1', 'accepted_risk', 'simplify'), entry('R5', 'open')];
  const page = await openJob({ ...detail(handedOver(), { iterations: [iteration(1, { files: FILE_CHANGES })] }), ledger } as unknown as Detail);
  const composer = page.$('composer');
  const panel = panelOf(page);
  // The panel right after #confirm; .crow hidden and #acts empty; #msg and #action-status inside it.
  assert.equal(composer.children.indexOf(panel), composer.children.indexOf(page.$('confirm')) + 1);
  assert.deepEqual([composer.querySelector('.crow')!.hidden, (page.$('acts').children as FakeElement[]).length], [true, 0]);
  assert.deepEqual([panel.contains(page.$('msg')), panel.contains(page.$('action-status')), page.$('action-status').getAttribute('role')], [true, true, 'status']);
  const top = panel.querySelector('.ho-top')!;
  // The heading and More ▾, its menu closed.
  assert.deepEqual(texts(top.querySelector('.ho-head')!), ['It is in your checkout. How do you finish it?', inPanel(page, 'More ▾').parentNode!.textContent]);
  assert.deepEqual([inPanel(page, 'More ▾').getAttribute('aria-expanded'), menuOf(page).hidden, menuOf(page).getAttribute('role')], ['false', true, 'menu']);
  // The facts: the branch, since when (local time), the last iteration's files and lines, the accepted risks (no simplification).
  assert.deepEqual(texts(top.querySelector('.ho-facts')!), ['T-1-demo', 'In your checkout since 12:06', '2 files, +5 −1 as Local Changes', 'Accepted risks:R4']);
  const chips = top.querySelectorAll('.ho-chip');
  assert.deepEqual(chips.map((chip) => [chip.textContent, chip.getAttribute('title'), chip.tagName]), [['R4', 'Problem of R4.', 'SPAN']]);
  // No two paths: one button to the Merge request screen (the push, the merge request, I opened the MR) and its line.
  assert.equal(top.querySelectorAll('.ho-path').length, 0);
  const next = top.querySelector('.ho-next')!;
  assert.deepEqual(texts(next), ['View merge request', 'Review and run it in the IDE, then push it from there or have the factory push it from the Merge request screen.']);
  assert.deepEqual([(next.children[0] as FakeElement).className, (next.children[0] as FakeElement).dataset.goto], ['btn primary', 'mr']);
  // Ask for changes: the moved #msg with its placeholder, and the button alone.
  const ask = panel.querySelector('.ho-ask')!;
  assert.equal(ask.children[0], page.$('msg'));
  assert.equal((page.$('msg') as unknown as { placeholder: string }).placeholder, 'What should the Implementer change? Your edits in the checkout go with the message.');
  assert.deepEqual(texts(ask.querySelector('.ho-askrow')!), ['Ask for changes']);
  // No muted SF-073 sentence and none of the old row's buttons.
  assert.deepEqual(texts(page.$('composer-sentence')), ['In your checkout on T-1-demo.']);
  for (const label of ['Approve…', 'I opened the MR', 'I opened the MR myself', 'Create merge request', 'Open merge request', 'Push and open the MR…', 'Push…', 'Merged — archive', 'Refresh MR status', 'Abort…']) {
    assert.equal(page.$('composer').all().some((node) => node.tagName === 'BUTTON' && node.textContent === label), false, label);
  }

  // No accepted risk: no "Accepted risks"; a last iteration without a file list: no files fact.
  await show(page, { ...detail(handedOver(), { iterations: [iteration(1, { files: FILE_CHANGES }), iteration(2, { files: null })] }), ledger: [entry('S1', 'accepted_risk', 'simplify')] } as unknown as Detail);
  assert.deepEqual(texts(panelOf(page).querySelector('.ho-facts')!), ['T-1-demo', 'In your checkout since 12:06']);
  // Without an iteration either.
  await show(page, detail(handedOver()));
  assert.deepEqual(texts(panelOf(page).querySelector('.ho-facts')!), ['T-1-demo', 'In your checkout since 12:06']);
});

test('job client (SF-107): the panel\'s actions: View merge request opens the Merge request screen and posts no delivery action; Ask for changes sends say; More holds Take it back only, Job ▾ Stop…', async () => {
  const page = await openJob(detail(handedOver(), { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  // The delivery actions are the Merge request screen's: its button opens it; nothing is pushed, opened or marked from the panel.
  inPanel(page, 'View merge request').click();
  await page.flush();
  assert.deepEqual([page.location.hash, shownScreens(page)], ['#app/T-1/mr', ['scrMr']]);
  for (const action of ['approve', 'mr-create', 'handed-done', 'merged-archive']) {
    assert.equal(posts(page, action).length, 0, action);
  }
  page.key('s');
  await page.flush();
  assert.deepEqual(shownScreens(page), ['scrStream']);

  // Ask for changes: off for an empty or blank box; it sends say with the text.
  assert.deepEqual([inPanel(page, 'Ask for changes').disabled, inPanel(page, 'Ask for changes').getAttribute('title')], [true, 'write a message first.']);
  typeMessage(page, '   ');
  assert.equal(inPanel(page, 'Ask for changes').disabled, true);
  typeMessage(page, 'Rename the helper.');
  assert.equal(inPanel(page, 'Ask for changes').disabled, false);
  inPanel(page, 'Ask for changes').click();
  await page.flush();
  assert.deepEqual(posts(page, 'say').map((request) => request.body), ['{"message":"Rename the helper."}']);
  posts(page, 'say')[0]!.respond(200, { ok: true, result: { state: 'working' } });
  await page.flush();

  // More ▾: opens on a click with the focus on Take it back; the arrows move between its items.
  inPanel(page, 'More ▾').click();
  assert.deepEqual([menuOf(page).hidden, inPanel(page, 'More ▾').getAttribute('aria-expanded'), page.document.activeElement?.textContent.startsWith('Take it back')], [false, 'true', true]);
  // Take it back only: Abort is the header's Job ▾, Refresh MR status the Merge request screen's.
  assert.deepEqual(menuOf(page).children.map((node) => [(node as FakeElement).getAttribute('role'), (node as FakeElement).className]),
    [['menuitem', 'ho-item']]);
  const focused = (): string => page.document.activeElement?.textContent ?? '';
  page.key('ArrowDown');
  assert.equal(focused().startsWith('Take it back'), true);
  page.key('ArrowUp');
  assert.equal(focused().startsWith('Take it back'), true);
  // A click outside closes it.
  page.$('composer-sentence').click();
  assert.equal(menuOf(page).hidden, true);
  // Job ▾'s Stop… opens Abort's confirmation.
  page.$('jhead').querySelector('[data-jobmenu]')!.click();
  page.$('job-abort').click();
  assert.deepEqual([page.$('confirm-title').textContent, page.$('confirm-ok').textContent], ['Stop app/T-1?', 'Stop, keep the worktree']);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posts(page, 'abort').map((request) => request.body), ['{"discard":false}']);
  posts(page, 'abort')[0]!.respond(200, { ok: true, result: { state: 'aborted', branch: 'T-1-demo', discarded: false } });
  await page.flush();
  // Take it back posts takeback and closes the menu.
  inPanel(page, 'More ▾').click();
  inPanel(page, 'Take it back').click();
  await page.flush();
  assert.deepEqual([menuOf(page).hidden, posts(page, 'takeback').map((request) => request.body)], [true, ['{}']]);
});

test('job client (SF-200): the Merge request screen reads a handed-over job\'s merge request at once and every 30 s; the composer says what it found: none alone; one found by the branch its line and the host\'s status; a later read by number the status only', async () => {
  const page = await openJob(detail(handedOver(), { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  assert.equal(page.document.getElementById('mr-status-line'), null);
  // The hand-over panel has no Refresh MR status of its own.
  inPanel(page, 'More ▾').click();
  assert.equal(inPanel(page, 'Refresh MR status'), undefined);
  page.$('composer-sentence').click();
  inPanel(page, 'View merge request').click();
  await page.flush();
  assert.deepEqual(posts(page, 'mr-status').map((request) => request.body), ['{}']);
  posts(page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr: null, found: { count: 0 } } });
  await page.flush();
  assert.equal(page.$('mr-status-line').textContent, 'No open merge request for branch T-1-demo.');
  assert.equal(page.document.getElementById('mr-line'), null);

  assert.equal(page.tick(30_000), 1);
  await page.flush();
  const mr = { host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' };
  const status = { number: 7, url: mr.url, state: 'open', draft: false, mergeable: false, reason: 'its pipeline is still running', checks: 'pipeline running' };
  posts(page, 'mr-status')[1]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr, status, found: { count: 2 } } });
  await page.flush();
  // The refresh reads the job again; it now has the record.
  const recorded = handedOver({ mr });
  page.streams.at(-1)!.emit('jobs', { jobs: [recorded] });
  await show(page, detail(recorded, { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  assert.equal(page.$('mr-line').textContent, 'Merge request #7 (open): https://github.com/o/r/pull/7');
  assert.equal(page.$('mr-status-line').textContent,
    'Found by branch T-1-demo (newest of 2 open). On the host: #7 open, not mergeable: its pipeline is still running, checks: pipeline running.');

  assert.equal(page.tick(30_000), 1);
  await page.flush();
  posts(page, 'mr-status')[2]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr, status: { ...status, mergeable: true, reason: undefined, checks: 'pipeline success' } } });
  await page.flush();
  page.streams.at(-1)!.emit('jobs', { jobs: [recorded] });
  await show(page, detail(recorded, { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  assert.equal(page.$('mr-status-line').textContent, 'On the host: #7 open, mergeable, checks: pipeline success.');
});

test('job client: Merged — archive of a handed-over job is the Merge request screen\'s, confirmed in place: a first click arms it (no dialog, nothing posted), a second posts merged-archive once and the outcome says the job left the board; a pushed job\'s row leads to Archive as merged…, Archive is Job ▾\'s', async () => {
  // The hand-over panel has none; the screen of the handed-over job holds it beside I opened the MR.
  const handedPage = await openJob(detail(handedOver(), { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>));
  assert.equal(handedPage.document.getElementById('merged-archive-button'), null);
  const page = await openJob(detail(handedOver(), { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>),
    (path) => (path === 'api/jobs/app/T-1/mr-view' ? MR_VIEW : undefined), undefined, [], '/mr');
  assert.deepEqual(page.$('mrActions').querySelectorAll('button').map((node) => node.textContent), ['Open merge request', 'I opened the MR', 'Refresh MR status', 'Merged — archive']);
  const merged = page.$('merged-archive-button');
  assert.deepEqual([merged.className, merged.getAttribute('title')], ['btn', 'The factory marks this ticket merged, archives its record and tries to remove its worktree. It archives the plan file when available. The branch stays.']);
  merged.click();
  await page.flush();
  assert.deepEqual([page.$('merged-archive-button').textContent, page.$('merged-archive-button').className, page.$('confirm').hidden], ['Click again to archive', 'btn primary', true]);
  assert.equal(posts(page, 'merged-archive').length, 0);
  page.$('merged-archive-button').click();
  await page.flush();
  assert.deepEqual(posts(page, 'merged-archive').map((request) => request.body), ['{}']);
  assert.equal(page.$('merged-archive-button').textContent, 'Merged — archive');
  posts(page, 'merged-archive')[0]!.respond(200, { ok: true, result: { state: 'pushed', branch: 'T-1-demo', archived: 'jobs/app/T-1.20261113T100000Z' } });
  await page.flush();
  assert.match(page.document.body.textContent, /Merged and archived: the ticket left the board \(its history is in jobs\/app\/T-1\.20261113T100000Z\); the branch T-1-demo is untouched\./);

  const pushedRow = job('pushed', { prepared_commit: 'a'.repeat(40), worktree: null, mr_host: { host: 'github', reason: null } });
  const pushed = await openJob(detail(pushedRow, { mr: true }), (path) => (path === 'api/jobs/app/T-1/mr-view' ? MR_VIEW : undefined));
  // The composer's row leads to the Merge request screen; Archive is the header's Job ▾ (Archive…).
  assert.deepEqual(pushed.$('acts').querySelectorAll('button').map((node) => [node.textContent, node.dataset.goto]), [['View merge request', 'mr']]);
  assert.equal(pushed.$('job-archive').textContent, 'Archive…');
  pushed.$('mr-screen-button').click();
  await pushed.flush();
  assert.equal(pushed.location.hash, '#app/T-1/mr');
  assert.equal(pushed.$('merged-archive-button').textContent, 'Archive as merged…');
});

test('job client (SF-107): an outcome from before the hand-over is the "Earlier, at …" note and Dismiss hides it for good; an action on the panel shows as current, with a ×', async () => {
  const ready = job('ready_for_human_review', { worktree: '/wt/T-1', handover: null, handoff_skipped: null, mr_host: { host: 'github', reason: null } });
  const current = detail(ready);
  const page = await openJob(current);
  typeMessage(page, 'One more test.');
  page.$('say-button').click();
  await page.flush();
  posts(page, 'say')[0]!.respond(200, { ok: true, result: { state: 'working' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Sent: the Implementer is working on it (state Working).');

  // Handed over after it: the outcome is a muted note, not the current line.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const handed = handedOver({ handover: { ...HANDOVER, at: new Date().toISOString() } });
  current.job = handed;
  page.streams.at(-1)!.emit('jobs', { jobs: [handed] });
  await show(page, current);
  const status = page.$('action-status');
  assert.equal(panelOf(page).contains(status), true);
  assert.equal(status.className, 'status earlier');
  assert.match(status.textContent, /^Earlier, at \d\d:\d\d \(before the hand-over\): Sent: the Implementer is working on it \(state Working\)\.Dismiss$/);
  (status.querySelector('button') as FakeElement).click();
  assert.deepEqual([status.textContent, status.className], ['', 'status']);
  // It does not come back with the next event.
  await show(page, current);
  assert.equal(page.$('action-status').textContent, '');

  // An action taken on the panel: its outcome is current, with a × that dismisses it.
  inPanel(page, 'More ▾').click();
  inPanel(page, 'Take it back').click();
  await page.flush();
  assert.equal(page.$('action-status').className, 'status pending dismissable');
  posts(page, 'takeback')[0]!.respond(200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo' } });
  await page.flush();
  assert.equal(page.$('action-status').className, 'status ok dismissable');
  assert.match(page.$('action-status').textContent, /^Taken back: your checkout is back where it was; T-1-demo waits for you to approve \(state Review\)\.×$/);
  const close = page.$('action-status').querySelector('button')!;
  assert.deepEqual([close.textContent, close.getAttribute('aria-label')], ['×', 'Dismiss']);
  close.click();
  assert.equal(page.$('action-status').textContent, '');

  // Another state: the outcome line exactly as before (no ×, no note), #msg and #action-status back in place.
  const back = job('ready_for_human_review', { worktree: '/wt/T-1', handover: null, handoff_skipped: null, mr_host: { host: 'github', reason: null } });
  current.job = back;
  page.streams.at(-1)!.emit('jobs', { jobs: [back] });
  await show(page, current);
  const composer = page.$('composer');
  const crow = composer.querySelector('.crow')!;
  assert.equal(page.document.getElementById('handover-panel'), null);
  // A ready job: .crow hidden until Ask for a change.
  assert.equal(crow.hidden, true);
  page.$('ask-button').click();
  assert.deepEqual([crow.hidden, crow.children.indexOf(page.$('msg')), crow.children.indexOf(page.$('acts'))], [false, 0, 1]);
  // The field opens above the ready row, and the outcome stands under both.
  assert.deepEqual((composer.children as FakeElement[]).slice(composer.children.indexOf(crow) + 1).map((node) => node.id || node.className), ['ready-panel', 'action-status', 'doubt']);
  typeMessage(page, 'And one more.');
  page.$('say-button').click();
  await page.flush();
  posts(page, 'say')[1]!.respond(200, { ok: true, result: { state: 'working' } });
  await page.flush();
  assert.deepEqual([page.$('action-status').className, page.$('action-status').children.length], ['status ok', 1]);
});

test('job client (SF-107): Escape with the More menu open closes it only: the job page stays and the focus is on More', async () => {
  const page = await openJob(detail(handedOver()));
  inPanel(page, 'More ▾').click();
  assert.equal(menuOf(page).hidden, false);
  page.key('Escape');
  assert.deepEqual([menuOf(page).hidden, page.$('job').hidden, page.location.hash], [true, false, '#app/T-1']);
  assert.equal(page.document.activeElement, inPanel(page, 'More ▾'));
  assert.equal(inPanel(page, 'More ▾').getAttribute('aria-expanded'), 'false');
  // The next Escape goes back as before.
  page.key('Escape');
  assert.equal(page.$('job').hidden, true);
});

test('job client (SF-107): a handed-over job with an error shows its code and message at the top of the panel, above the heading', async () => {
  const page = await openJob(detail(handedOver({ error: { code: 'handover_restore_failed', message: 'git checkout main failed.' } })));
  const top = panelOf(page).querySelector('.ho-top')!;
  assert.deepEqual([(top.children[0] as FakeElement).className, top.children[0]!.textContent], ['ho-error', 'handover_restore_failed: git checkout main failed.']);
  assert.equal((top.children[1] as FakeElement).className, 'ho-head');
  assert.deepEqual(texts(page.$('composer-sentence')), ['In your checkout on T-1-demo.']);
});

// The ready panel (SF-286): a job ready for review, its workspace not handing over unless said.
const readyJob = (extra: Record<string, unknown> = {}) => job('ready_for_human_review', { worktree: '/wt/T-1', mr_host: { host: 'github', reason: null }, ...extra });

test('job client (SF-286): a ready job shows one row in place of the box and its sentence; Ask for a change opens the box with Send above the row and closes it, the draft and its state kept per job; another state takes the row away', async () => {
  const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const page = await openJob(detail(readyJob(), { mr: true }), () => undefined, undefined, [other]);
  // The state stands in the row, so no sentence is above it.
  assert.deepEqual([page.$('composer-sentence').hidden, texts(page.$('composer-sentence'))], [true, []]);
  // The row under .crow; Abort is the header's Job ▾ (Stop…); .crow hidden with Send alone in #acts.
  const composer = page.$('composer');
  const panel = readyOf(page);
  assert.equal(composer.children.indexOf(panel), composer.children.indexOf(crowOf(page)) + 1);
  assert.deepEqual([panel.getAttribute('role'), panel.getAttribute('aria-label'), panel.dataset.key], ['group', 'Review', 'app/T-1']);
  assert.deepEqual([texts(panel), panel.querySelector('[data-homenu]')], [READY_ROW, null]);
  assert.deepEqual([primaries(page), page.$('mr-screen-button').dataset.goto], [['mr-screen-button'], 'mr']);
  assert.deepEqual([page.document.getElementById('abort-button') === null, page.$('job-abort').textContent], [true, 'Stop…']);
  assert.deepEqual([crowOf(page).hidden, texts(page.$('acts'))], [true, ['Send']]);

  // Ask for a change opens .crow with the focus in the box; Send is off while it is empty.
  assert.equal(page.$('ask-button').getAttribute('aria-expanded'), 'false');
  page.$('ask-button').click();
  assert.deepEqual([crowOf(page).hidden, page.$('ask-button').getAttribute('aria-expanded'), page.document.activeElement], [false, 'true', page.$('msg')]);
  assert.deepEqual([page.$('say-button').disabled, page.$('say-button').getAttribute('title')], [true, 'write a message first.']);
  typeMessage(page, 'Rename the helper.');
  // Again: closed, the focus back on it, the draft kept.
  page.$('ask-button').click();
  assert.deepEqual([crowOf(page).hidden, page.$('ask-button').getAttribute('aria-expanded'), page.document.activeElement], [true, 'false', page.$('ask-button')]);
  page.$('ask-button').click();
  assert.equal(page.$('msg').value, 'Rename the helper.');

  // Another job and back: the box open again, with its draft.
  page.location.hash = '#app/T-2';
  page.window.dispatch('hashchange');
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(other as Job));
  await page.flush();
  assert.deepEqual([page.document.getElementById('ready-panel'), crowOf(page).hidden], [null, false]);
  page.location.hash = '#app/T-1';
  page.window.dispatch('hashchange');
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(readyJob(), { mr: true }));
  await page.flush();
  assert.deepEqual([crowOf(page).hidden, page.$('ask-button').getAttribute('aria-expanded'), page.$('msg').value], [false, 'true', 'Rename the helper.']);
  // Send posts the message as before.
  page.$('say-button').click();
  await page.flush();
  assert.deepEqual(posts(page, 'say').map((request) => request.body), ['{"message":"Rename the helper."}']);
  posts(page, 'say')[0]!.respond(200, { ok: true, result: { state: 'working' } });
  await page.flush();

  // Another state: no panel; .crow shown with #msg and #acts in place.
  await show(page, detail(job('working')));
  assert.equal(page.document.getElementById('ready-panel'), null);
  assert.deepEqual([crowOf(page).hidden, crowOf(page).children.indexOf(page.$('msg')), crowOf(page).children.indexOf(page.$('acts'))], [false, 0, 1]);
  assert.deepEqual(texts(page.$('acts')), ['Send']);
  assert.equal((page.$('composer-sentence').children[0] as FakeElement).tagName, 'B');
  // Ready again: Ask for a change comes back closed.
  await show(page, detail(readyJob(), { mr: true }));
  assert.deepEqual([crowOf(page).hidden, page.$('ask-button').getAttribute('aria-expanded')], [true, 'false']);
});

// The ready job as the server sends it for a workspace that hands over, or for one that does not.
const readyDetail = (extra: Record<string, unknown> = {}, handsOver = false): Detail => {
  const shown = detail(readyJob(extra), { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>);
  shown.job = served(readyJob(extra), { handsOver });
  return shown;
};
const mrText = (path: string): unknown => (path === 'api/jobs/app/T-1/mr-view' ? MR_VIEW : undefined);
// What stands beside the hand-over: in the row, and in the actions card under its hint.
const rowReason = (page: Page): string | undefined => page.document.getElementById('ready-handover-why')?.textContent;
const cardReason = (page: Page): string | undefined => (page.$('handover-button').parentNode as FakeElement).children.slice(2).map((node) => node.textContent)[0];

test('job client: the row of a ready job has one primary action, the one that its workspace prefers; Review the merge request takes its place while the hand-over is not to be had', async () => {
  const page = await openJob(readyDetail());
  assert.deepEqual([texts(readyOf(page)), primaries(page)], [READY_ROW, ['mr-screen-button']]);
  const preferred = readyDetail({}, true);
  await show(page, preferred);
  assert.deepEqual([texts(readyOf(page)), primaries(page)], [READY_ROW, ['ready-handover-button']]);
  // The push, the merge request and its status are the Merge request screen's.
  for (const id of ['review-mr-button', 'approve-button', 'mr-create-button', 'mr-status-button', 'merged-archive-button']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
  const off = 'the design proof of this change is missing.';
  await show(page, { ...preferred, job: { ...preferred.job, availability: { ...(preferred.job as unknown as { availability: Record<string, string> }).availability, handover: off } } as unknown as Job });
  assert.deepEqual([texts(readyOf(page)), primaries(page)], [[...READY_ROW.slice(0, 3), `Off: ${off}`, READY_ROW[3]], ['mr-screen-button']]);
  assert.deepEqual([page.$('ready-handover-button').disabled, page.$('ready-handover-button').getAttribute('title')], [true, off]);

  // While a confirmation (Job ▾'s Stop…) is open the hand-over is off with the reason; Ask for a change is not.
  await show(page, preferred);
  jobMenuOf(page).click();
  page.$('job-abort').click();
  assert.equal(page.$('confirm-title').textContent, 'Stop app/T-1?');
  assert.deepEqual([page.$('ready-handover-button').disabled, page.$('ready-handover-button').getAttribute('title'), page.$('ask-button').disabled], [true, 'a confirmation is open: confirm or cancel it first.', false]);
  // The button is off for now, so the review leads, and that reason goes before a refusal of the past.
  const refused = readyDetail({ handoff_skipped: { code: 'checkout_dirty', message: 'dirty' } }, true);
  await show(page, refused);
  assert.deepEqual([primaries(page), rowReason(page)], [['mr-screen-button'], 'Off: a confirmation is open: confirm or cancel it first.']);
  page.$('confirm-cancel').click();
  assert.deepEqual([primaries(page), rowReason(page)], [['ready-handover-button'], DIRTY]);
  // The hand-over posts at once and is off while its request is out, and while its outcome is not known.
  page.$('ready-handover-button').click();
  await page.flush();
  assert.deepEqual(posts(page, 'handover').map((request) => request.body), ['{}']);
  assert.deepEqual([page.$('ready-handover-button').disabled, primaries(page), rowReason(page)], [true, ['mr-screen-button'], `Off: ${page.$('ready-handover-button').getAttribute('title')}`]);
  posts(page, 'handover')[0]!.fail();
  assert.deepEqual([page.$('ready-handover-button').disabled, primaries(page)], [true, ['mr-screen-button']]);
  await page.flush();
  await show(page, refused);
  assert.deepEqual([page.$('ready-handover-button').disabled, primaries(page)], [false, ['ready-handover-button']]);
  // Review the merge request opens its screen and posts nothing more.
  page.$('mr-screen-button').click();
  await page.flush();
  assert.deepEqual([page.location.hash, shownScreens(page)], ['#app/T-1/mr', ['scrMr']]);
  assert.equal(page.requests.filter((request) => request.method === 'POST').length, 1);
});

test('job client: why a ready job is not in the checkout stands beside the hand-over in the row and in the actions card: the recorded refusal, then the one of the last try, which a new try clears and no later stay of the run at ready brings back', async () => {
  const recorded = readyDetail({ handoff_skipped: { code: 'checkout_dirty', message: 'T-1: ready, but your checkout has changes; hand it over when you are ready' } });
  const page = await openJob(recorded, mrText);
  assert.deepEqual([rowReason(page), page.$('ready-handover-button').disabled], [DIRTY, false]);
  page.key('m');
  await page.flush();
  assert.deepEqual([cardReason(page), page.$('handover-button').disabled, page.$('handover-button').textContent], [DIRTY, false, 'Hand over to my checkout']);
  assert.equal(page.$('mrAttention').textContent.includes('Not handed over'), false);

  // A try by hand is refused for another reason: both screens say that one, and what the action answered stays.
  const busy = 'T-1: T-9 of this workspace is in your checkout.';
  page.$('handover-button').click();
  await page.flush();
  assert.equal(cardReason(page), `Off: ${page.$('handover-button').getAttribute('title')}`);
  posts(page, 'handover')[0]!.respond(409, { ok: false, error: { code: 'checkout_busy', message: busy } });
  await page.flush();
  assert.deepEqual([cardReason(page), page.$('mrOutcome').textContent], [busy, `checkout_busy: ${busy}`]);
  await show(page, recorded);
  assert.deepEqual([cardReason(page), rowReason(page)], [busy, busy]);

  // The next try takes the refusal away at once.
  page.key('s');
  await page.flush();
  page.$('ready-handover-button').click();
  await page.flush();
  assert.match(rowReason(page)!, /^Off: /);
  posts(page, 'handover')[1]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo' } });
  await page.flush();
  assert.equal(rowReason(page), DIRTY);
  await show(page, detail(handedOver()));
  assert.equal(page.document.body.textContent.includes(busy), false);

  // A refusal goes with the ready state too: handed over by another way and taken back, the row has no reason.
  const plain = readyDetail();
  await show(page, plain);
  page.$('ready-handover-button').click();
  await page.flush();
  posts(page, 'handover')[2]!.respond(409, { ok: false, error: { code: 'checkout_busy', message: busy } });
  await page.flush();
  assert.equal(rowReason(page), busy);
  await show(page, detail(handedOver()));
  await show(page, plain);
  assert.equal(rowReason(page), undefined);
});

test('job client: a refused hand-over belongs to the run whose button asked for it, whichever of the Board and the detail has the newer run', async () => {
  const later = { created_at: '2026-11-02T10:00:00.000Z', updated_at: '2026-11-02T10:30:00.000Z' };
  const busy = 'T-1: T-9 of this workspace is in your checkout.';
  const refuse = async (page: Page): Promise<void> => {
    page.$('ready-handover-button').click();
    await page.flush();
    posts(page, 'handover')[0]!.respond(409, { ok: false, error: { code: 'checkout_busy', message: busy } });
    await page.flush();
  };
  // The detail has the new run already, the Board still the one before: the refusal is the new run's and stays.
  const ahead = await openJob(readyDetail());
  await show(ahead, readyDetail(later));
  await refuse(ahead);
  assert.equal(rowReason(ahead), busy);
  ahead.streams.at(-1)!.emit('jobs', { jobs: [readyDetail(later).job] });
  await ahead.flush();
  assert.equal(rowReason(ahead), busy);

  // The Board has the new run, the row was drawn from the one before: the new run takes over no refusal.
  const behind = await openJob(readyDetail());
  behind.streams.at(-1)!.emit('jobs', { jobs: [readyDetail(later).job] });
  await behind.flush();
  await refuse(behind);
  await show(behind, readyDetail(later));
  assert.deepEqual(texts(readyOf(behind)), READY_ROW);
});

test('job client: a job taken back after the host was asked has its row alone; what the host said of its merge request stands on the Merge request screen', async () => {
  const mr = { host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' };
  const status = { number: 7, url: mr.url, state: 'open', draft: false, mergeable: false, reason: 'it has conflicts' };
  for (const found of [null, mr]) {
    const page = await openJob(detail(handedOver(), { mr: true }), mrText, undefined, [], '/mr');
    posts(page, 'mr-status')[0]!.respond(200, { ok: true, result: { state: 'handed_over', branch: 'T-1-demo', mr: found, ...(found === null ? {} : { status }), found: { count: found === null ? 0 : 1 } } });
    await page.flush();
    page.key('s');
    await page.flush();
    if (found === null) {
      assert.equal(page.$('mr-status-line').textContent, 'No open merge request for branch T-1-demo.');
    }
    const back = readyDetail({ mr: found });
    assert.equal(back.job.created_at, handedOver().created_at);
    page.streams.at(-1)!.emit('jobs', { jobs: [back.job] });
    await show(page, back);
    assert.deepEqual([page.$('composer-sentence').hidden, texts(page.$('composer-sentence')), texts(readyOf(page))], [true, [], READY_ROW]);
    page.key('m');
    await page.flush();
    const card = page.$('mrActions');
    if (found === null) {
      assert.deepEqual(card.querySelectorAll('p').map((node) => node.textContent), ['No open merge request for branch T-1-demo.']);
    } else {
      assert.deepEqual(texts(page.$('mrHost')), [mr.url, 'Merge request #7 is Open.', 'It cannot be merged: it has conflicts.']);
    }
    // It adds nothing to press.
    assert.deepEqual(card.querySelectorAll('button').map((node) => node.textContent), ['Open merge request', 'Hand over to my checkout', 'Archive as merged…']);
  }
});

test('job client: a recorded refusal of an unexpected shape puts no reason beside the hand-over', async () => {
  for (const value of [{ code: 'checkout_dirty' }, { code: 'checkout_busy', message: 7 }, null, undefined]) {
    const page = await openJob(readyDetail({ handoff_skipped: value }));
    assert.deepEqual(texts(readyOf(page)), READY_ROW, JSON.stringify(value));
  }
});

// The question of “Archive as merged…”: its texts, or null while the card has its actions.
const ARCHIVE_TEXT = 'The factory marks this ticket merged, archives its record and tries to remove its worktree. It archives the plan file when available. The branch stays.';
const archiveAsk = (page: Page): string[] | null => {
  const box = page.document.getElementById('archive-question');
  return box === null ? null : texts(box);
};
const pushedDetail = (extra: Record<string, unknown> = {}): Detail =>
  detail(job('pushed', { prepared_commit: 'a'.repeat(40), worktree: null, mr_host: { host: 'github', reason: null }, ...extra }), { mr: true });

test('job client: Archive as merged… asks in the actions card: the first activation posts nothing and puts the focus on Cancel, the second one of the same button posts {} once, on the local and on the remote port', async () => {
  for (const [name, shown] of [['ready', readyDetail()], ['pushed', pushedDetail()]] as const) {
    for (const remote of [false, true]) {
      const page = await openJob({ ...shown, confirm_actions: ['mr-create', 'approve', 'mr-status'] } as Detail, mrText, undefined, [], '/mr');
      page.streams.at(-1)!.emit('jobs', { jobs: [shown.job], remote });
      await page.flush();
      const where = `${name}, ${remote ? 'remote' : 'local'}`;
      const before = page.$('mrActions').querySelectorAll('button').map((node) => node.textContent);
      assert.equal(before.at(-1), 'Archive as merged…', where);
      page.$('merged-archive-button').focus();
      page.$('merged-archive-button').click();
      await page.flush();
      assert.deepEqual(archiveAsk(page), ['Archive T-1 as merged?', ARCHIVE_TEXT, 'Click again to archive', 'Cancel'], where);
      // The question has the card to itself; the text and "Before you push" stay.
      assert.deepEqual(page.$('mrActions').querySelectorAll('button').map((node) => node.textContent), ['Click again to archive', 'Cancel'], where);
      assert.deepEqual([page.document.getElementById('mrAttention') === null, page.document.getElementById('mrMain') === null, page.document.activeElement], [false, false, page.$('merged-archive-cancel')], where);
      assert.equal(posts(page, 'merged-archive').length, 0, where);
      page.$('merged-archive-button').click();
      await page.flush();
      assert.deepEqual(posts(page, 'merged-archive').map((request) => request.body), ['{}'], where);
      assert.deepEqual([archiveAsk(page), page.$('merged-archive-button').disabled, page.document.activeElement], [null, true, page.$('mrActions')], where);
    }
  }
});

test('job client: the archive question ends with Cancel, Escape, after 4 s, when the tab is left, when the action is no longer offered and when a new run takes the ticket; a later single activation posts nothing', async () => {
  const shown = readyDetail();
  const cancelled = (page: Page): void => page.$('merged-archive-cancel').click();
  const newRun = readyDetail({ created_at: '2026-11-02T10:00:00.000Z', updated_at: '2026-11-02T10:30:00.000Z' });
  const { job: offered } = shown as unknown as { job: { availability: Record<string, string> } };
  const ways: Array<[string, (page: Page) => unknown, 'opener' | 'elsewhere']> = [
    ['Cancel', cancelled, 'opener'],
    ['Escape', (page) => page.key('Escape'), 'opener'],
    ['4 s', (page) => page.tick(4000), 'opener'],
    ['the Stream', (page) => page.key('s'), 'elsewhere'],
    ['the Board', (page) => page.$('jhead').querySelector('[data-back]')!.click(), 'elsewhere'],
    ['no longer offered', (page) => show(page, { ...shown, job: { ...shown.job, availability: { ...offered.availability, 'merged-archive': 'the job is busy.' } } as unknown as Job }), 'elsewhere'],
    // A landing takes the offer away without a write of the job, so the times of the job stay.
    ['no longer offered on the Board alone', (page) => page.streams.at(-1)!.emit('jobs', { jobs: [{ ...shown.job, availability: { ...offered.availability, 'merged-archive': 'the landing owns it.' } }] }), 'elsewhere'],
    ['a new run in the detail', (page) => show(page, newRun), 'opener'],
    ['a new run on the Board', (page) => page.streams.at(-1)!.emit('jobs', { jobs: [newRun.job] }), 'opener'],
  ];
  for (const [name, end, focus] of ways) {
    const page = await openJob(shown, mrText, undefined, [], '/mr');
    page.$('merged-archive-button').focus();
    page.$('merged-archive-button').click();
    await page.flush();
    assert.notEqual(archiveAsk(page), null, name);
    await end(page);
    await page.flush();
    // A page that was left is drawn again when it opens.
    assert.equal(archiveAsk(page) !== null && !page.$('job').hidden && !page.$('scrMr').hidden, false, name);
    if (focus === 'opener') {
      assert.deepEqual([page.location.hash, page.document.activeElement], ['#app/T-1/mr', page.$('merged-archive-button')], name);
    } else if (name.startsWith('no longer offered')) {
      // The opener is off, so the card has the focus.
      assert.deepEqual([page.document.activeElement, page.$('merged-archive-button').disabled], [page.$('mrActions'), true], name);
    } else {
      assert.notEqual(page.document.activeElement?.id, 'merged-archive-button', name);
    }
    // Back on the tab one activation only asks again, or is off.
    if (page.location.hash !== '#app/T-1/mr') {
      page.location.hash = '#app/T-1/mr';
      page.window.dispatch('hashchange');
      await page.flush();
      await show(page, shown);
    }
    assert.equal(archiveAsk(page), null, name);
    page.$('merged-archive-button').click();
    await page.flush();
    assert.equal(posts(page, 'merged-archive').length, 0, name);
  }
});

test('job client: no other question opens over the archive question, and none of its keys leaves the tab', async () => {
  const page = await openJob(readyDetail(), mrText, undefined, [], '/mr');
  page.$('merged-archive-button').click();
  await page.flush();
  // The controls of the card are gone; Job ▾ has its Stop… off with the reason.
  assert.equal(page.document.getElementById('mr-open-button'), null);
  jobMenuOf(page).click();
  assert.deepEqual([page.$('job-abort').disabled, page.$('job-abort').getAttribute('title')], [true, 'a confirmation is open: confirm or cancel it first.']);
  page.$('job-abort').click();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, page.location.hash], [true, '#app/T-1/mr']);
  assert.notEqual(archiveAsk(page), null);
  // The first Escape closes the menu, the second the question, the third leaves the tab.
  if (!jobMenuOf(page).getAttribute('aria-expanded')!.startsWith('f')) {
    page.key('Escape');
  }
  page.key('Escape');
  await page.flush();
  assert.deepEqual([archiveAsk(page), page.location.hash], [null, '#app/T-1/mr']);
  page.key('Escape');
  await page.flush();
  assert.equal(page.location.hash, '#app/T-1');
  assert.deepEqual(page.requests.filter((request) => request.method === 'POST'), []);
});

test('job client: the current Merge request step links to the tab of its job and posts nothing; a step that waits or is done has no link, and each step keeps its two parts', async () => {
  const mrStep = (page: Page): FakeElement => page.$('jhead').querySelectorAll('.strip .step').at(-1)!;
  const linkOf = (page: Page): Array<[string, string | null, string]> => mrStep(page).querySelectorAll('a').map((node) => [node.textContent, node.getAttribute('href'), node.id]);
  const page = await openJob(readyDetail(), mrText);
  assert.deepEqual([linkOf(page), mrStep(page).getAttribute('aria-current')], [[['Merge request', '#app/T-1/mr', 'mr-step-link']], 'step']);
  assert.deepEqual((mrStep(page).children as FakeElement[]).map((node) => [node.tagName, node.textContent]), [['B', 'Merge request'], ['SPAN', 'yours to open']]);
  page.location.hash = '#app/T-1/mr';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([shownScreens(page), page.requests.filter((request) => request.method === 'POST')], [['scrMr'], []]);
  // A handed-over and a pushed job wait at the same step.
  for (const shown of [detail(handedOver(), { mr: true }), pushedDetail()]) {
    await show(page, shown);
    assert.equal(linkOf(page).length, 1, shown.job.state);
  }
  const open = { host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' };
  for (const shown of [detail(job('working')), pushedDetail({ mr: open })]) {
    const other = await openJob(shown);
    assert.deepEqual([linkOf(other), (mrStep(other).children as FakeElement[]).map((node) => node.tagName), mrStep(other).children[0]!.textContent], [[], ['B', 'SPAN'], 'Merge request'], shown.job.state);
  }
});

test('job client (SF-286): the ready panel\'s primary leads to the Merge request screen in every case: without a token and without the MR text too (the screen says why)', async () => {
  const page = await openJob(detail(readyJob({ mr_host: { host: 'github', reason: 'SF_GITHUB_TOKEN is not set' } })));
  assert.equal(page.document.getElementById('mr-create-button'), null);
  const primary = page.$('mr-screen-button');
  assert.deepEqual([primary.disabled, primary.textContent, primary.dataset.goto], [false, 'Review the merge request', 'mr']);
  primary.click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('scrMr').querySelector('.mr-none')!.querySelector('b')!.textContent], ['#app/T-1/mr', 'No merge request yet']);
});

test('job client (SF-340): a continues job\'s Push branch only and Open merge request confirmations on the Merge request screen name the continued branch it pushes; the merge request\'s target stays the base', async () => {
  const withMr = { mr: true, mr_title: 'feat(T-1): Demo' } as Partial<Omit<Detail, 'job'>>;
  const off = { mr_host: { host: 'github', reason: 'SF_GITHUB_TOKEN is not set' } };
  // The detail api/jobs/app/T-1 answers: the first job's, then the merging one's.
  const answered = detail(readyJob({ continues: 'release', ...off }), withMr);
  const page = await openJob(answered,(path) => (path === 'api/jobs/app/T-1/mr-view' ? MR_VIEW : undefined), undefined, [], '/mr');
  const mrButton = (label: string): FakeElement => page.$('mrActions').querySelectorAll('button').find((node) => node.textContent === label)!;
  // The confirmation opens in its place on the screen.
  const open = async (label: string): Promise<void> => {
    mrButton(label).click();
    await page.flush();
    assert.equal(page.$('mrConfirmSlot').contains(page.$('confirm')), true, label);
  };
  // Without a token Push branch only is the main action: approve's confirmation.
  await open('Push branch only');
  assert.equal(page.$('confirm-text').textContent,
    'Pushes branch release to origin: the one commit the factory prepared at Clean, rebased onto release. Nothing is committed or rebased now; a tip edited by hand is refused unless pushed as it is.');
  page.$('confirm-cancel').click();
  const ready = readyJob({ continues: 'release' });
  page.streams.at(-1)!.emit('jobs', { jobs: [ready] });
  await show(page, detail(ready, withMr));
  await open('Open merge request');
  assert.equal(page.$('confirm-text').textContent, 'Pushes branch release to origin as Approve does, then reuses the open merge request on GitHub from release into main.');
  page.$('confirm-cancel').click();

  // Handed over: pushed from the user's checkout, still onto release.
  const handed = handedOver({ continues: 'release' });
  page.streams.at(-1)!.emit('jobs', { jobs: [handed] });
  await show(page, detail(handed, withMr));
  await open('Open merge request');
  assert.equal(page.$('confirm-text').textContent, 'Pushes branch release to origin as Approve does, then reuses the open merge request on GitHub from release into main.');
  page.$('confirm-cancel').click();
  const handedOff = handedOver({ continues: 'release', ...off });
  page.streams.at(-1)!.emit('jobs', { jobs: [handedOff] });
  await show(page, detail(handedOff, withMr));
  await open('Push branch only');
  assert.match(page.$('confirm-text').textContent, /^Pushes branch release to origin from your checkout: /);
  page.$('confirm-cancel').click();

  // Pushed: the merge request comes from release into main.
  const pushed = job('pushed', { continues: 'release', prepared_commit: 'a'.repeat(40), worktree: null, mr_host: { host: 'github', reason: null } });
  page.streams.at(-1)!.emit('jobs', { jobs: [pushed] });
  await show(page, detail(pushed, withMr));
  await open('Open merge request');
  assert.equal(page.$('confirm-text').textContent,
    'Opens a merge request on GitHub from release into main, titled “feat(T-1): Demo”, with the rest of the MR text as its description. One already open for the branch is reused.');
  page.$('confirm-cancel').click();
  // Its open merge request is merged into main from release.
  const opened = { ...pushed, mr: { host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', state: 'open' } };
  const merging = served(opened);
  page.streams.at(-1)!.emit('jobs', { jobs: [merging] });
  Object.assign(answered, detail(merging, withMr));
  await show(page, detail(merging, withMr));
  // Merge… waits for the host's yes: the screen's status reads answer that it can be merged.
  for (const read of posts(page, 'mr-status')) {
    read.respond(200, { ok: true, result: { state: 'pushed', branch: 'release', mr: opened.mr, status: { number: 7, url: opened.mr.url, state: 'open', draft: false, mergeable: true } } });
  }
  await page.flush();
  await open('Merge…');
  assert.match(page.$('confirm-text').textContent, /^Merges merge request #7 \(release\) into main on GitHub /);
  page.$('confirm-cancel').click();
  assert.deepEqual([posts(page, 'approve').length, posts(page, 'mr-create').length, posts(page, 'mr-merge').length], [0, 0, 0]);
});

test('job client (SF-072): a job waiting for limits offers Resume now beside Job ▾ and Stop… in it; from a turn Resume now carries the message box\'s text, from a review round none; after a reset under wait it says so', async () => {
  const limit = { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' };
  const turn = job('waiting_limit', { iteration: 1, paused: { from: 'working', step: 'turn', at: '2026-11-01T10:04:00.000Z' }, limit });
  const page = await openJob(detail(turn));
  const posted = (): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/resume');
  const placeholder = (): string => (page.$('msg') as unknown as { placeholder: string }).placeholder;
  assert.deepEqual([headWord(page), facts(page)[0], headTitle(page)], ['Waiting for limits', 'Round 2, since 12:05',
    'Waiting for limits: the Claude usage limit resets at 03:00 (round 2). The factory resumes it then; Resume now goes on before the reset (with your message, if you write one below)']);
  assert.equal(page.$('job').className, 'st-waiting_limit');
  assert.deepEqual([page.$('acts').children.length, page.$('resume-button').textContent, page.$('resume-button').className], [0, 'Resume now', 'btn small primary']);
  page.$('jhead').querySelector('[data-jobmenu]')!.click();
  assert.deepEqual(page.$('jhead').querySelectorAll('.job-menu [role="menuitem"]').map((item) => item.textContent), ['Resume now', 'Stop…']);
  page.key('Escape');
  assert.deepEqual([page.$('msg').disabled, placeholder()], [false, 'Resume now sends this to the Implementer, if you write one']);
  page.$('msg').value = 'Go on with the tests.';
  page.$('msg').dispatch('input');
  page.$('resume-button').click();
  await page.flush();
  assert.deepEqual(posted().map((request) => request.body), ['{"message":"Go on with the tests."}']);
  posted()[0]!.respond(200, { ok: true, result: { state: 'working', iteration: 1, step: 'turn', task_changed: false } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Resumed: the Implementer goes on with round 2.');

  // Parked in the gate: no message goes with Resume now.
  const gate = job('waiting_limit', { iteration: 1, paused: { from: 'awaiting_review', step: 'gate', at: '2026-11-01T10:04:00.000Z' }, limit: { provider: 'codex', resets_at: '2026-11-05T01:00:00.000Z', reset_seen: true, notified_at: '2026-11-05T01:00:01.000Z' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [gate] });
  await show(page, detail(gate));
  assert.equal(page.$('jhead').querySelector('.sentence')!.getAttribute('title'), 'The Codex usage limit reset during round 1; the ticket waits for you. Resume now goes on');
  assert.deepEqual([page.$('msg').disabled, placeholder()], [true, 'Resume now, then message the Implementer']);
  page.$('resume-button').click();
  await page.flush();
  assert.equal(posted().at(-1)!.body, '{}');
});

test('job client: a parked MR preparation\'s Resume now posts no message and says in words which step runs again, that a changed Task file is not used, and when the step stopped again', async () => {
  const parked = job('waiting_limit', { iteration: 1, paused: { from: 'preparing_mr', step: 'mr_text', at: '2026-11-01T10:04:00.000Z' }, limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' } });
  const page = await openJob(detail(parked));
  const posted = (): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/resume');
  assert.equal(page.$('msg').disabled, true);
  page.$('resume-button').click();
  await page.flush();
  assert.deepEqual(posted().map((request) => request.body), ['{}']);
  posted()[0]!.respond(200, { ok: true, result: { state: 'preparing_mr', iteration: 1, step: 'mr_text', task_changed: true } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Resumed: the MR text turn runs again. The plan changed while the ticket was parked; MR preparation uses the previous copy.');
  page.$('resume-button').click();
  await page.flush();
  posted().at(-1)!.respond(200, { ok: true, result: { state: 'needs_human', iteration: 1, step: 'mr_rebase', task_changed: false } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Resumed, but the rebase of MR preparation stopped again (state Waiting for you).');
  // A move's replay that went on to its saved Fix: the Implementer works, nothing stopped.
  page.$('resume-button').click();
  await page.flush();
  posted().at(-1)!.respond(200, { ok: true, result: { state: 'working', iteration: 2, step: 'move_rebase', task_changed: false } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Resumed: the move onto the base went on, and the Implementer works on the Fix saved for it.');
});

test('job client: a paused MR preparation\'s Resume says that it goes on at the cut step, or that it stopped again, and that a changed Task file is not used; a pause that cut off nothing of a review keeps its words', async () => {
  const page = await openJob(detail(job('paused', { iteration: 1, paused: { from: 'preparing_mr', step: null, at: '2026-11-01T10:04:00.000Z' } })));
  const posted = (): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/resume');
  const goesOn = 'Resumed: MR preparation goes on at the step that was cut off.';
  const stoppedAgain = (state: string): string => `Resumed, but MR preparation stopped again (state ${state}).`;
  const previousCopy = ' The plan changed while the ticket was paused; MR preparation uses the previous copy.';
  for (const [state, changed, text, level] of [
    ['preparing_mr', false, goesOn, 'ok'], ['preparing_mr', true, `${goesOn}${previousCopy}`, 'ok'],
    ['ready_for_human_review', false, goesOn, 'ok'], ['handed_over', true, `${goesOn}${previousCopy}`, 'ok'],
    ['needs_human', false, stoppedAgain('Waiting for you'), 'warn'], ['waiting_limit', true, `${stoppedAgain('Waiting for limits')}${previousCopy}`, 'warn'],
    ['awaiting_review', false, 'Resumed: the ticket awaits review of round 1.', 'ok'], ['awaiting_review', true, 'Resumed: the ticket awaits review of round 1. The changed plan went with it.', 'ok'],
    ['working', false, 'Resumed: the Implementer goes on with round 2.', 'ok'], ['working', true, 'Resumed: the Implementer goes on with round 2. The changed plan went with it.', 'ok'],
  ] as const) {
    page.$('resume-button').click();
    await page.flush();
    assert.equal(posted().at(-1)!.body, '{}');
    posted().at(-1)!.respond(200, { ok: true, result: { state, iteration: 1, step: null, task_changed: changed } });
    await page.flush();
    assert.equal(page.$('action-status').textContent, text);
    assert.ok(page.$('action-status').className.split(' ').includes(level), `${state}: ${page.$('action-status').className}`);
  }
});

test('job client: a paused job whose Task file changed says what Resume does with it: a paused MR preparation keeps the previous copy, a paused turn or review is given the change, a paused workflow step reads it', async () => {
  const at = '2026-11-01T10:04:00.000Z';
  const handed = 'The plan changed since the ticket started: Resume hands the change to the Implementer and the reviewers.';
  const kept = 'The plan changed since the ticket started: MR preparation goes on with the previous copy.';
  const page = await openJob(detail(job('paused', { iteration: 1, task_changed: true, paused: { from: 'preparing_mr', step: null, at } })));
  const notices = (): string[] => texts(page.$('composer-sentence')).filter((text) => text.startsWith('The plan changed'));
  assert.deepEqual(notices(), [kept]);
  for (const [from, step] of [['working', 'turn'], ['awaiting_review', 'review'], ['awaiting_review', null]] as const) {
    await show(page, detail(job('paused', { iteration: 1, task_changed: true, paused: { from, step, at } })));
    assert.deepEqual(notices(), [handed], `${from} ${step}`);
  }
  await show(page, detail(job('paused', { ...EARLY, task_changed: true, paused: CUT_STEP })));
  assert.deepEqual(notices(), ['The plan changed since the ticket started: the workflow step reads the new copy on Resume.']);
  await show(page, detail(job('paused', { iteration: 1, task_changed: false, paused: { from: 'preparing_mr', step: null, at } })));
  assert.deepEqual(notices(), []);
});

test('job client (SF-087): fetch_failed offers Retry first and posts it once; mr_failed offers Retry before Tell it to go on, not after a change that no reviewer saw; mr_push_failed leads to the Merge request screen', async () => {
  const fetchFailed = job('needs_human', { error: { code: 'fetch_failed', message: 'git fetch origin main failed.' } });
  const page = await openJob(detail(fetchFailed));
  const acts = (): FakeElement[] => choiceNodes(page);
  const labels = (): string[] => choiceLabels(page);
  const posted = (): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/retry');
  // Abort… is Job ▾'s (the stop's own word); Retry is Try again.
  assert.deepEqual(acts().map((node) => [node.textContent, node.className]), [['Try again', 'btn primary']]);
  assert.equal(page.$('job-abort').textContent, 'Abort…');
  acts()[0]!.click();
  acts()[0]!.click();
  await page.flush();
  assert.deepEqual(posted().map((request) => request.body), ['{}']);
  posted()[0]!.respond(200, { ok: true, result: { state: 'preparing_mr', iteration: 1, branch: 'T-1-demo' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'MR preparation runs again (state Writing the MR).');

  // mr_rebase_failed (an alias of mr_failed): Retry, then Tell it to go on; after a conflict turn no Retry.
  const rebase = job('needs_human', { error: { code: 'mr_rebase_failed', message: 'git rebase failed.' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [rebase] });
  await show(page, detail(rebase));
  assert.deepEqual(labels(), ['Try again', 'Tell it to go on']);
  const conflicted = job('needs_human', { error: { code: 'mr_failed', message: 'MR preparation failed inside the factory: boom' }, mr_conflict_turn: true });
  page.streams.at(-1)!.emit('jobs', { jobs: [conflicted] });
  await show(page, detail(conflicted));
  assert.deepEqual(labels(), ['Tell it to go on']);

  // A failed push leads to the Merge request screen, which pushes again; no Retry, and nothing posted from here.
  const push = job('needs_human', { error: { code: 'mr_push_failed', message: 'git push origin T-1-demo failed: offline' }, prepared_commit: 'a'.repeat(40) });
  page.streams.at(-1)!.emit('jobs', { jobs: [push] });
  await show(page, detail(push, { mr: true }));
  assert.deepEqual(acts().map((node) => [node.textContent, node.className, node.dataset.goto]), [['Push again on the Merge request screen', 'btn primary', 'mr']]);
  assert.deepEqual(choiceLines(page).map(([, line]) => line), ['Opens Merge request so you can review and push again.']);
  acts()[0]!.click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.requests.filter((request) => request.method === 'POST' && request.path === 'api/jobs/app/T-1/approve').length], ['#app/T-1/mr', 0]);
});

// ---------- The plain explanation of the stop (SF-106) ----------

const EXPLAINED = {
  headline: 'Keep your version of the rows, or go back?', explanation: 'You asked for one shared row. The Task file says one row each.',
  choices: [{ choice: 'Keep your version', effect: 'The row stays shared.', recommended: true }, { choice: 'Go back', effect: 'One row each again.', recommended: false }],
  recommendation: 'Keep your version: you asked for it last.',
};

// A stop without findings of its own to settle: the rebase's conflict, its files inline.
const CONFLICT = 'The rebase had conflicts in a.ts, lib/b.ts; the Implementer left markers.';

test('job client (SF-106): a matching explanation is a box under the sentence of the card with Recommended and the model and cost; everything else of the card stays in sight; pending says Explaining…; an error, another stop\'s or none adds nothing', async () => {
  const row = job('needs_human', { error: { code: 'mr_conflict', message: CONFLICT } });
  const ledger = [{
    id: 'R1', iteration: 1, reviewer: 'claude', severity: 'major', path: 'README.md', problem: 'Problem of R1.', expected: 'Better.', status: 'escalated',
    response: 'Which row?', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
  }];
  const record = (extra: Record<string, unknown> = {}) => ({
    stop: { at: row.updated_at, code: 'mr_conflict' }, model: 'sonnet', language: 'English', started_at: row.updated_at, ended_at: '2026-11-01T10:06:00.000Z',
    cost_usd: 0.0123, output: EXPLAINED, error: null, ...extra,
  });
  const entries = [{ k: '0', ts: '2026-11-01T10:05:00.000Z', it: 1, who: 'factory', t: 'state', from: 'working', to: 'needs_human', code: 'mr_conflict', msg: 'x' }];
  const pageOf = (explanation: unknown): Promise<Page> => openJob({ ...detail(row), ledger, explanation } as unknown as Detail,
    (path) => (/\/stream\?from=0$/.test(path) ? { entries, next: 1, end: true } : undefined));
  const blockOf = (page: Page): FakeElement => page.$('stopblock');
  const parts = (page: Page): string[] => texts(blockOf(page));

  // Without one: the head, the sentence, the files, the choice with the field, and the closed message.
  const today = await pageOf(null);
  const panel = parts(today);
  assert.deepEqual((blockOf(today).children as FakeElement[]).map((node) => node.className.split(' ')[0]), ['stop-head', 'stop-sentence', 'flinks', 'stop-words', 'status', 'doubt', 'stop-message']);
  assert.equal(blockOf(today).all().filter((node) => node.className === 'explain').length, 0);
  for (const other of [record({ output: null, error: 'Overloaded.' }), record({ stop: { at: '2026-11-01T10:00:00.000Z', code: 'mr_conflict' } }), record({ stop: { at: row.updated_at, code: 'review_churn' } })]) {
    const page = await pageOf(other);
    assert.deepEqual(parts(page), panel, JSON.stringify(other.stop));
    assert.equal(blockOf(page).all().filter((node) => node.className === 'explain').length, 0);
  }

  // Pending: Explaining… under the sentence.
  const pending = await pageOf(record({ ended_at: null, output: null, cost_usd: null }));
  assert.deepEqual(parts(pending), [...panel.slice(0, 2), 'Explaining…', ...panel.slice(2)]);
  assert.equal((blockOf(pending).children[2] as FakeElement).className, 'explain');

  // Written: the box in the same place.
  const page = await pageOf(record());
  const box = blockOf(page).children[2] as FakeElement;
  assert.equal(box.className, 'explain');
  assert.deepEqual(texts(box), [
    EXPLAINED.headline, EXPLAINED.explanation, 'Keep your versionRecommendedThe row stays shared.Go backOne row each again.', EXPLAINED.recommendation, 'Explained by sonnet · $0.01',
  ]);
  assert.equal((box.children[0] as FakeElement).tagName, 'B');
  const items = (box.children[2] as FakeElement).children as FakeElement[];
  assert.deepEqual(items.map((item) => item.all().filter((node) => node.textContent === 'Recommended').length), [1, 0]);
  assert.deepEqual(parts(page), [...panel.slice(0, 2), box.textContent, ...panel.slice(2)]);
  // The recorded message and the code are folded, whatever the explanation says.
  assert.deepEqual([page.$('stop-message').open, texts(page.$('stop-message'))], [false, ['The factory’s message', CONFLICT, 'mr_conflict']]);
});

test('job client: a question of the Implementer stands whole beside the field with the message closed, with and without an explanation, and its choices say what they do', async () => {
  const question = 'Which row is right?\n\nThe Task file names two of them.';
  const row = job('needs_human', { error: { code: 'implementer_question', message: question } });
  const explanation = {
    stop: { at: row.updated_at, code: 'implementer_question' }, model: 'sonnet', language: 'English', started_at: row.updated_at, ended_at: row.updated_at, cost_usd: 0.01, output: EXPLAINED, error: null,
  };
  for (const [extra, explained] of [[{}, false], [{ explanation }, true]] as const) {
    const page = await openJob(detail(row, extra as Partial<Omit<Detail, 'job'>>));
    assert.deepEqual([said(page, 'stop-sentence'), page.$('stop-message').open, said(page, 'explain') !== null, page.$('msg').disabled], [question, false, explained, false], String(explained));
    assert.equal(page.$('stopblock').contains(page.$('msg')), true);
    assert.deepEqual(choiceLines(page), [['Send', 'The Implementer gets your words and works on.']]);
  }
  // Without a recorded message the usual sentence stands there.
  const silent = await openJob(detail(job('needs_human', { error: { code: 'implementer_question', message: '' } })));
  assert.equal(said(silent, 'stop-sentence')!.length > 0, true);
});

test('job client (SF-106): an explanation that arrives with a new detail on an open page redraws the stop block: none → pending → written, without a reload', async () => {
  const row = job('needs_human', { error: { code: 'mr_conflict', message: CONFLICT } });
  const ledger = [{
    id: 'R1', iteration: 1, reviewer: 'claude', severity: 'major', path: 'README.md', problem: 'Problem of R1.', expected: 'Better.', status: 'escalated',
    response: 'Which row?', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
  }];
  const pending = {
    stop: { at: row.updated_at, code: 'mr_conflict' }, model: 'sonnet', language: 'English', started_at: row.updated_at, ended_at: null, cost_usd: null, output: null, error: null,
  };
  const entries = [{ k: '0', ts: '2026-11-01T10:05:00.000Z', it: 1, who: 'factory', t: 'state', from: 'working', to: 'needs_human', code: 'mr_conflict', msg: 'x' }];
  const shown = (explanation: unknown) => ({ ...detail(row), ledger, explanation }) as unknown as Detail;
  const page = await openJob(shown(null), (path) => (/\/stream\?from=0$/.test(path) ? { entries, next: 1, end: true } : undefined));
  const parts = (): string[] => texts(page.$('stopblock'));
  const panel = parts();
  // What is being written stays through all of it, with the focus.
  typeMessage(page, 'Keep mine.');
  page.$('msg').focus();
  const writing = (): unknown[] => [page.$('msg').value, page.document.activeElement === page.$('msg')];

  await show(page, shown(pending));
  assert.deepEqual([parts(), writing()], [[...panel.slice(0, 2), 'Explaining…', ...panel.slice(2)], ['Keep mine.', true]]);

  await show(page, shown({ ...pending, ended_at: '2026-11-01T10:06:00.000Z', cost_usd: 0.0123, output: EXPLAINED }));
  const box = page.$('stopblock').children[2] as FakeElement;
  assert.equal(box.className, 'explain');
  assert.equal((box.children[0] as FakeElement).textContent, EXPLAINED.headline);
  assert.deepEqual([parts(), writing()], [[...panel.slice(0, 2), box.textContent, ...panel.slice(2)], ['Keep mine.', true]]);

  // A failed one after all: the card without it.
  await show(page, shown({ ...pending, ended_at: '2026-11-01T10:06:00.000Z', error: 'Overloaded.' }));
  assert.deepEqual(parts(), panel);
});

// SF-119: a matchMedia whose matches the test sets (narrow: below 768 px).
const mediaOf = (narrow: boolean) => (query: string) => ({ matches: narrow, media: query, addEventListener: () => undefined });

test('job client (SF-432): a disabled button keeps its reason as its title, in a narrow window and with a mouse alike; no reasons line under the composer', async () => {
  for (const narrow of [true, false]) {
    const stopped = job('needs_human', { claude_review: false, error: { code: 'tests_failed', message: 'x' } });
    const page = await openJob(detail(stopped), () => undefined, undefined, [], '', { matchMedia: mediaOf(narrow) });
    const actButtons = () => choiceNodes(page);
    assert.deepEqual(actButtons().map((node) => node.textContent), ['Accept and prepare MR', 'Send'], String(narrow));
    actButtons()[0]!.click();
    await page.flush();
    assert.equal(page.$('confirm').hidden, false);
    assert.deepEqual(actButtons().map((node) => [node.disabled, node.getAttribute('title')]),
      [[true, 'a confirmation is open: confirm or cancel it first.'], [true, 'a confirmation is open: confirm or cancel it first.']], String(narrow));
    assert.equal(page.document.getElementById('acts-why'), null);
    assert.equal(page.$('composer').querySelectorAll('.why').length, 0);
    // What became of an action stands below the choices of the card, and nothing is left at the lower edge.
    const children = page.$('stopblock').children.map((node) => (node as FakeElement).id || (node as FakeElement).className.split(' ')[0]);
    assert.deepEqual(children.slice(-3), ['action-status', 'doubt', 'stop-message'], String(narrow));
    assert.deepEqual([crowOf(page).hidden, page.$('composer-sentence').hidden, page.$('composer').contains(page.$('msg'))], [true, true, false], String(narrow));
    // On a job that is not stopped they are back in the composer, in their order.
    page.$('confirm-cancel').click();
    await follow(page, job('working', { claude_review: false }));
    const back = page.$('composer').children.map((node) => (node as FakeElement).id || (node as FakeElement).className);
    assert.deepEqual([back.slice(-3), crowOf(page).contains(page.$('msg'))], [['crow', 'action-status', 'doubt'], true], String(narrow));
  }
});

// ---------- The card and the stop that it belongs to ----------

const NO_TESTS = 'The workspace has no test command, so the required tests check cannot be met. Add a test_command to the workspace and run sf retry.';
const LATER = '2026-11-01T10:09:00.000Z';
const stoppedAt = (code: string, updated_at = '2026-11-01T10:05:00.000Z', extra: Record<string, unknown> = {}): Job => job('needs_human', { error: { code, message: 'x' }, updated_at, ...extra });
const sayBodies = (page: Page): unknown[] => posts(page, 'say').map((request) => JSON.parse(request.body!) as unknown);

test('job client: without a test command the card says what to add and where, Run the tests is the Retry of the stop, the example can be copied, and one line counts the other tickets of the workspace that wait for it', async () => {
  const row = (ticket: string, extra: Record<string, unknown> = {}): Job => ({ ...job('needs_human', { error: { code: 'tests_unavailable', message: NO_TESTS }, ...extra }), ticket });
  const written: string[] = [];
  const page = await openJob(detail(row('T-1')), () => undefined, { writeText: async (text) => void written.push(text) });
  const notes = (): string[] => page.$('stopblock').querySelectorAll('.stop-note').map((node) => node.textContent);
  assert.deepEqual([texts(page.$('stopblock').querySelector('.stop-head')!), said(page, 'stop-sentence')], [['The tests could not run'], 'app has no test command, so the factory cannot check the change.']);
  assert.deepEqual(page.$('stopblock').querySelectorAll('.stop-part h4').map((node) => node.textContent), ['1. Give the workspace its test command', '2. Go on']);
  assert.deepEqual(choiceLines(page), [['Run the tests', 'Runs the tests for this change.'], ['Send', 'The Implementer gets your words and works on.']]);
  assert.deepEqual([wordsLabel(page), page.$('stop-message').open, texts(page.$('stop-message'))], ['Or tell the Implementer what to do instead', false, ['The factory’s message', NO_TESTS, 'tests_unavailable']]);
  const add = 'Add a test_command for app to workspaces.json on the factory’s machine.';
  assert.deepEqual([notes(), said(page, 'stop-line')!.startsWith('"test_command": "npm test"')], [[add], true]);
  page.$('stop-copy-button').click();
  await page.flush();
  assert.deepEqual(written, ['"test_command": "npm test"']);
  // Another ticket of the workspace at the same stop counts, also one that the coordinator has. Another
  // workspace, another message and the open job itself do not.
  const listed = async (...others: Job[]): Promise<string[]> => {
    page.streams.at(-1)!.emit('jobs', { jobs: [row('T-1'), ...others] });
    await page.flush();
    return notes().slice(1);
  };
  const elsewhere = { ...row('T-2'), workspace: 'web' };
  assert.deepEqual(await listed(elsewhere, row('T-3', { error: { code: 'tests_unavailable', message: 'npm: not found' } })), []);
  assert.deepEqual(await listed(elsewhere, row('T-4')), ['1 more ticket of app waits for the same line.']);
  assert.deepEqual(await listed(row('T-4'), row('T-5')), ['2 more tickets of app wait for the same line.']);
  page.$('retry-button').click();
  await page.flush();
  assert.deepEqual(posts(page, 'retry').map((request) => request.body), ['{}']);
});

test('job client: another stop of the tests says its own cause and is fixed on this machine; without an offered Retry there is no such button, and a stop with an unknown code gets no extra action', async () => {
  const cause = { error: { code: 'tests_unavailable', message: 'npm: command not found' } };
  const page = await openJob(detail(job('needs_human', cause)));
  assert.deepEqual([said(page, 'stop-sentence')!.includes('npm: command not found'), page.$('stopblock').querySelector('.stop-part h4')!.textContent, choiceLines(page)[0], page.document.getElementById('stop-copy-button')],
    [true, '1. Fix it on this machine.', ['Try again', 'Runs this step again.'], null]);
  const unoffered = job('needs_human', cause) as Job & { actions: Array<{ action: string }> };
  await show(page, { ...detail(unoffered), job: { ...unoffered, actions: unoffered.actions.filter(({ action }) => action !== 'retry') } as Job });
  assert.deepEqual([page.document.getElementById('retry-button'), choiceLabels(page)], [null, ['Send']]);
  const held = await openJob(detail(job('needs_human', { error: { code: 'hook_failed', message: 'x' } })));
  assert.deepEqual([choiceLabels(held), menuLabels(held), held.$('msg').hidden, said(held, 'stop-first')], [[], ['Restart…', 'Abort…'], true, 'Check the hook configuration.']);
  const odd = await openJob(detail(stoppedAt('not_a_stop_yet')));
  assert.deepEqual([choiceLabels(odd), said(odd, 'stop-code'), said(odd, 'stop-parts')], [(stoppedAt('not_a_stop_yet') as Job & { actions: Array<{ action: string; label: string }> }).actions.filter(({ action }) => action !== 'abort').map(({ label }) => label), 'not_a_stop_yet', null]);
});

test('job client: Send and Tell it how need words, Tell it to go on sends “Go on.” for an empty field and the words otherwise, alone or beside Send; Ctrl+Enter does the same and Enter nothing; at a question no key chooses an answer', async () => {
  const keyOn = (page: Page, init: Record<string, unknown>): void => {
    page.$('msg').focus();
    page.key('Enter', init);
  };
  // [code, its message choices, what an empty field sends]
  for (const [code, labels, empty] of [['mr_conflict', ['Tell it how'], []], ['max_turns', ['Tell it to go on'], ['Go on.']], ['tool_stalled', ['Tell it how', 'Tell it to go on'], ['Go on.']]] as const) {
    const page = await openJob(detail(stoppedAt(code)));
    assert.deepEqual([choiceLabels(page), page.$('stopblock').querySelectorAll('textarea').filter((node) => !node.hidden).length], [[...labels], 1], code);
    assert.equal(page.document.getElementById('say-button')?.disabled, labels.includes('Tell it how' as never) ? empty.length === 0 : undefined, code);
    keyOn(page, {});
    await page.flush();
    assert.deepEqual(sayBodies(page), [], code);
    keyOn(page, { ctrlKey: true });
    await page.flush();
    assert.deepEqual(sayBodies(page), empty.map((message) => ({ message })), code);
    const second = await openJob(detail(stoppedAt(code)));
    typeMessage(second, 'Use the old row.');
    second.$(labels.length === 2 ? 'goon-button' : labels[0] === 'Tell it how' ? 'say-button' : 'goon-button').click();
    await second.flush();
    assert.deepEqual(sayBodies(second), [{ message: 'Use the old row.' }], code);
    const third = await openJob(detail(stoppedAt(code)));
    typeMessage(third, 'Keep the new one.');
    keyOn(third, { metaKey: true });
    await third.flush();
    assert.deepEqual(sayBodies(third), [{ message: 'Keep the new one.' }], code);
  }
  const asked = await openJob(detail(noResult()));
  typeMessage(asked, 'It landed.');
  keyOn(asked, { ctrlKey: true });
  await asked.flush();
  assert.deepEqual([posted(asked), asked.$('msg').value], [[], 'It landed.']);
});

test('job client: ordinary words that were not sent stay through a redraw, a refusal and a later stop; a late result clears only the words that it sent, also when the same ones stand at the next stop of the same code', async () => {
  const first = stoppedAt('max_turns');
  const page = await openJob(detail(first));
  const send = async (): Promise<FetchRequest> => {
    page.$('goon-button').click();
    await page.flush();
    return posts(page, 'say').at(-1)!;
  };
  typeMessage(page, 'Look at a.ts.');
  page.$('msg').focus();
  await follow(page, first, { mr: true });
  assert.deepEqual([page.$('msg').value, page.document.activeElement === page.$('msg')], ['Look at a.ts.', true]);
  (await send()).respond(409, { ok: false, error: { code: 'invalid_state', message: 'The job moved on.' } });
  await page.flush();
  assert.deepEqual([page.$('msg').value, page.$('action-status').textContent.includes('The job moved on.'), page.$('stopblock').contains(page.$('action-status'))], ['Look at a.ts.', true, true]);
  const late = await send();
  // The job goes on and stops again with the same code before the answer is there, and the same words are typed.
  await follow(page, job('working'));
  await follow(page, stoppedAt('max_turns', LATER));
  assert.equal(page.$('msg').value, 'Look at a.ts.');
  typeMessage(page, 'Look at a.');
  typeMessage(page, 'Look at a.ts.');
  late.respond(200, { ok: true, result: { state: 'working', iteration: 1 } });
  await page.flush();
  assert.equal(page.$('msg').value, 'Look at a.ts.');
  // Without a change since, the words that were sent leave the field.
  (await send()).respond(200, { ok: true, result: { state: 'working', iteration: 1 } });
  await page.flush();
  assert.equal(page.$('msg').value, '');
});

test('job client: a question belongs to the stop that it was opened at: after another stop with the same code its Confirm sends nothing, on this machine and from another device', async () => {
  const page = await openJob(detail(stoppedAt('max_turns')));
  page.$('job-abort').click();
  assert.equal(page.$('confirm').hidden, false);
  await follow(page, stoppedAt('max_turns', LATER));
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual([posted(page), page.$('action-status').textContent], [[], 'Not sent: the stop changed while the confirmation was open; choose again.']);
  // The same choice at the stop that stands there is sent.
  page.$('job-abort').click();
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/jobs/app/T-1/abort', { discard: false }]]);

  const failed = stoppedAt('command_unavailable');
  const remote = await openJob({ ...detail(failed), confirm_actions: ['retry'] } as Detail);
  remote.streams.at(-1)!.emit('jobs', { jobs: [failed], remote: true });
  await remote.flush();
  const confirmIt = async (): Promise<void> => {
    remote.$('remote-confirm-input').value = 'T-1';
    remote.$('remote-confirm-input').dispatch('input');
    remote.$('remote-confirm-ok').click();
    await remote.flush();
  };
  remote.$('retry-button').click();
  await remote.flush();
  assert.equal(remote.$('remote-confirm').hidden, false);
  const later = stoppedAt('command_unavailable', LATER);
  remote.streams.at(-1)!.emit('jobs', { jobs: [later], remote: true });
  await show(remote, { ...detail(later), confirm_actions: ['retry'] } as Detail);
  await confirmIt();
  assert.deepEqual([posted(remote), remote.$('action-status').textContent], [[], 'Not sent: the stop changed while the confirmation was open; choose again.']);
  remote.$('retry-button').click();
  await remote.flush();
  await confirmIt();
  assert.deepEqual(posted(remote), [['api/jobs/app/T-1/retry', { confirm: 'T-1' }]]);
});

test('job client (SF-432): a click on the workspace chip or the title shows no toast, in a narrow window, without hover and with a mouse alike; their titles stay', async () => {
  for (const narrow of [true, false]) {
    const page = await openJob(detail(job('working')), () => undefined, undefined, [], '', { matchMedia: mediaOf(narrow) });
    // On a phone the steps and the facts are the beginning of the record.
    const chip = page.$(narrow ? 'jhead-record' : 'jhead').querySelector('.t2 .wschip')!;
    const title = page.$('jhead').querySelector('.t1 .title')!;
    chip.click();
    title.click();
    await page.flush();
    assert.deepEqual([page.$('toast').hidden, chip.getAttribute('title'), title.getAttribute('title'), page.$('job').hidden], [true, 'Workspace app', 'Demo', false], String(narrow));
    const places = (): Array<[number, number]> => ['jhead', 'jhead-record'].map((id) => [page.$(id).querySelectorAll('.strip').length, page.$(id).querySelectorAll('.t2').length]);
    assert.deepEqual([places(), page.$('jhead-record').hidden], [narrow ? [[0, 0], [1, 1]] : [[1, 1], [0, 0]], !narrow], String(narrow));
    // The other tabs keep the whole head in sight.
    for (const screen of ['changes', 'mr']) {
      tabOf(page, screen).click();
      await page.flush();
      assert.deepEqual([places(), page.$('jhead-record').hidden], [[[1, 1], [0, 0]], true], `${screen} ${narrow}`);
    }
  }
});

test('job client (SF-119): in a narrow window and a wide one alike, the Merge request tab without MR text is on; its click opens the screen, which says when the text comes', async () => {
  for (const touch of [true, false]) {
    const page = await openJob(detail(job('working')), () => undefined, undefined, [], '', { matchMedia: mediaOf(touch) });
    const tab = () => page.$('jhead').querySelector('[data-goto="mr"]')!;
    assert.deepEqual([tab().getAttribute('aria-disabled'), tab().disabled, tab().getAttribute('title')], [null, false, 'No merge request yet: the text is written at Clean'], String(touch));
    tab().click();
    await page.flush();
    assert.deepEqual([page.location.hash, page.$('scrStream').hidden, page.$('scrMr').hidden], ['#app/T-1/mr', true, false], String(touch));
    assert.equal(page.$('scrMr').querySelector('.mr-none')!.querySelector('b')!.textContent, 'No merge request yet');
  }
});

// Back to the planner (SF-208): a job's planner block as plannerOf sends it. SUGGESTION: what an
// older server sent as the planner's suggestion; the page draws nothing of it (SF-427).
const SUGGESTION = { note: '<b>Keep</b> the button,\nrename it', sha256: 'a'.repeat(64), at: '2026-11-01T10:06:00.000Z' };
const DISCUSS = { message: 'Use the Software Factory connector. Call guide.', url: 'https://chatgpt.com/?q=Use%20the' };
const planned = (state: string, planner: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  job(state, { planner: { owner: 'chatgpt', chat: null, discuss: null, ...planner }, ...extra });
const posted = (page: Page): Array<[string, unknown]> => page.requests.filter((request) => request.method === 'POST').map((request) => [request.path, JSON.parse(request.body!)]);
const links = (node: FakeElement): Array<[string, string, string, string]> => node.querySelectorAll('a').map((link) => [link.textContent, link.href, link.target, link.rel]);

// The menu Job ▾ and the link editor beside it.
const jobMenu = (page: Page): FakeElement => page.$('jhead').querySelector('.job-menu')!;
const chatEditor = (page: Page): FakeElement | null => page.document.getElementById('job-chat');
const openEditor = (page: Page): void => {
  jobMenuOf(page).click();
  page.$('job-chat-edit').click();
};

test('job client: Job ▾ of a stopped job shows Discuss the result and Open the planning chat in new tabs, and no planner suggestion (SF-427)', async () => {
  const shown = planned('needs_human', { chat: 'https://chatgpt.com/c/abc', discuss: DISCUSS, suggestion: SUGGESTION }, { error: { code: 'iteration_limit', message: 'Three Fix sections.' } });
  const page = await openJob(detail(shown));
  assert.deepEqual([page.$('planner').hidden, page.$('planner').children.length], [true, 0]);
  const block = jobMenu(page);
  assert.deepEqual((block.children as FakeElement[]).map((node) => [node.getAttribute('role'), node.textContent]),
    [['menuitem', 'Restart…'], ['menuitem', 'Abort…'], ['separator', ''],['menuitem', 'Discuss the result ↗'], ['menuitem', 'Open the planning chat ↗'], ['menuitem', 'Planning chat link…']]);
  // SF-427: no planner suggestion any more, even when an older server still sends one: no note, no
  // Send, no Dismiss, nothing posted.
  assert.deepEqual(['planner-suggestion', 'suggestion-send-button', 'suggestion-dismiss-button'].map((id) => page.document.getElementById(id)), [null, null, null]);
  assert.equal(block.textContent.includes('rename it'), false);
  assert.deepEqual(links(block), [
    ['Discuss the result ↗', DISCUSS.url, '_blank', 'noopener noreferrer'],
    ['Open the planning chat ↗', 'https://chatgpt.com/c/abc', '_blank', 'noopener noreferrer'],
  ]);
  assert.deepEqual(posted(page), []);
});

test('job client: without a link Discuss is a Copy of the message; a stored link that is not a https://chatgpt.com/ one is never linked', async () => {
  const written: string[] = [];
  const page = await openJob(detail(planned('ready_for_human_review', { chat: 'https://evil.example/c/abc', discuss: { message: 'Use the software-factory MCP server.', url: null } })), () => undefined, { writeText: async (text) => void written.push(text) });
  assert.equal(page.document.getElementById('planner-suggestion'), null);
  // A ready job has all of it in Job ▾: the Copy, and the editor that shows the stored link.
  assert.deepEqual([page.$('planner').hidden, links(jobMenu(page))], [true, []]);
  jobMenuOf(page).click();
  const copy = jobMenu(page).querySelector('[data-act="planner-copy"]')!;
  assert.equal(copy.textContent, 'Copy the message for the planner');
  copy.click();
  await page.flush();
  assert.deepEqual(written, ['Use the software-factory MCP server.']);
  // A discuss URL that is not ChatGPT's prefill is not linked either.
  await show(page, detail(planned('ready_for_human_review', { discuss: { message: 'm', url: 'https://evil.example/?q=m' } })));
  assert.deepEqual([page.$('planner').hidden, links(jobMenu(page))], [true, []]);
  // A working job: no Discuss, the editor only, and it opens from Job ▾.
  await show(page, detail(planned('working', {})));
  assert.deepEqual([page.$('planner').hidden, links(jobMenu(page)), jobMenu(page).querySelector('[data-act="planner-copy"]')], [true, [], null]);
  assert.equal(page.document.getElementById('job-chat-input'), null);
  openEditor(page);
  assert.deepEqual([page.document.activeElement, jobMenu(page).hidden, jobMenu(page).contains(chatEditor(page)!)], [page.$('job-chat-input'), true, false]);
  // A stopped one whose message is too long for a link has the Copy there.
  await show(page, detail(planned('needs_human', { discuss: { message: 'A long message.', url: null } }, { error: { code: 'max_turns', message: 'm' } })));
  jobMenuOf(page).click();
  jobMenu(page).querySelector('[data-act="planner-copy"]')!.click();
  await page.flush();
  assert.equal(written.at(-1), 'A long message.');
});

test('job client: a job that is reviewed or handed over keeps the planning chat and its field below the Stream, and Job ▾ has none of it', async () => {
  for (const row of [planned('awaiting_review', { chat: 'https://chatgpt.com/c/abc' }), served({ ...handedOver(), planner: { owner: 'chatgpt', chat: 'https://chatgpt.com/c/abc', discuss: DISCUSS } })] as Job[]) {
    const page = await openJob(detail(row));
    const block = page.$('planner');
    assert.deepEqual([block.hidden, links(block).at(-1)![0], block.querySelector('#job-chat-input') !== null], [false, 'Open the planning chat ↗', true], row.state);
    assert.deepEqual([jobMenu(page).querySelectorAll('a').length, page.document.getElementById('job-chat-edit'), chatEditor(page)], [0, null, null], row.state);
  }
});

test('job client: the link editor beside Job ▾ saves, removes and shows a refusal next to it; Escape closes it to Job ▾ and keeps what was typed', async () => {
  const page = await openJob(detail(planned('needs_human', { discuss: DISCUSS }, { error: { code: 'iteration_limit', message: 'm' } })));
  assert.equal(chatEditor(page), null);
  openEditor(page);
  const input = page.$('job-chat-input');
  assert.equal(input.value, '');
  assert.equal(chatEditor(page)!.querySelector('[data-act="chat-remove"]'), null);
  input.value = 'https://evil.example/c/1';
  page.key('Escape');
  assert.deepEqual([chatEditor(page), page.document.activeElement, page.$('job').hidden], [null, jobMenuOf(page), false]);
  openEditor(page);
  assert.equal(page.$('job-chat-input').value, 'https://evil.example/c/1');
  chatEditor(page)!.querySelector('[data-act="chat-save"]')!.click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/tickets/app/T-1/chat', { url: 'https://evil.example/c/1' }]]);
  page.requests.filter((request) => request.method === 'POST')[0]!.respond(400, { ok: false, error: { code: 'invalid_chat_link', message: 'Only a https://chatgpt.com/ conversation link can be saved.' } });
  await page.flush();
  assert.equal(chatEditor(page)!.querySelector('.chat-field .err-text')!.textContent, 'Only a https://chatgpt.com/ conversation link can be saved.');
  // The box keeps what was typed.
  assert.equal(page.$('job-chat-input').value, 'https://evil.example/c/1');

  page.$('job-chat-input').value = 'https://chatgpt.com/c/ok';
  chatEditor(page)!.querySelector('[data-act="chat-save"]')!.click();
  await page.flush();
  assert.deepEqual(posted(page)[1], ['api/tickets/app/T-1/chat', { url: 'https://chatgpt.com/c/ok' }]);
  page.requests.filter((request) => request.method === 'POST')[1]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: 'https://chatgpt.com/c/ok' } });
  await page.flush();
  assert.equal(chatEditor(page)!.querySelector('.chat-field .err-text')!.textContent, '');
  assert.deepEqual(links(jobMenu(page)).map(([text, href]) => [text, href]), [['Discuss the result ↗', DISCUSS.url], ['Open the planning chat ↗', 'https://chatgpt.com/c/ok']]);
  chatEditor(page)!.querySelector('[data-act="chat-remove"]')!.click();
  await page.flush();
  assert.deepEqual(posted(page)[2], ['api/tickets/app/T-1/chat', { url: null }]);
  page.requests.filter((request) => request.method === 'POST')[2]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: null } });
  await page.flush();
  assert.deepEqual([page.$('job-chat-input').value, chatEditor(page)!.querySelector('[data-act="chat-remove"]')], ['', null]);
  // The button closes it like Escape, and the job that is not stopped takes it away.
  chatEditor(page)!.querySelector('[data-act="job-chat-close"]')!.click();
  assert.deepEqual([chatEditor(page), page.document.activeElement], [null, jobMenuOf(page)]);
  openEditor(page);
  await show(page, detail(planned('awaiting_review', {})));
  assert.equal(chatEditor(page), null);
});

test('job client: leaving the job closes the link editor and Job ▾: the first Escape on the next page is that page\'s, and the job opens again without the editor, whose field kept what was typed', async () => {
  const stoppedJob = detail(planned('needs_human', { discuss: DISCUSS }, { error: { code: 'iteration_limit', message: 'm' } }));
  const typed = 'https://chatgpt.com/c/not-saved';
  const leaves: Array<[string, (page: Page) => void]> = [
    ['the bar', (page) => page.$('open-stats').click()],
    ['Back', (page) => {
      page.location.hash = '#stats';
      page.window.dispatch('hashchange');
    }],
  ];
  for (const [way, leave] of leaves) {
    for (const what of ['the editor', 'the menu']) {
      const name = `${what}, by ${way}`;
      const page = await openJob(stoppedJob);
      openEditor(page);
      page.$('job-chat-input').value = typed;
      if (what === 'the menu') {
        jobMenuOf(page).click();
        assert.equal(jobMenu(page).hidden, false, name);
      }
      leave(page);
      await page.flush();
      assert.deepEqual([page.location.hash, page.$('stats').hidden, page.$('job').hidden], ['#stats', false, true], name);
      page.key('Escape');
      await page.flush();
      assert.deepEqual([page.location.hash, page.$('board').hidden, page.document.activeElement === jobMenuOf(page)], ['#board', false, false], name);
      page.location.hash = '#app/T-1';
      page.window.dispatch('hashchange');
      await page.flush();
      await show(page, stoppedJob);
      assert.deepEqual([chatEditor(page), jobMenu(page).hidden], [null, true], name);
      openEditor(page);
      assert.equal(page.$('job-chat-input').value, typed, name);
    }
  }
});

test('job client: a ready job with a planning chat has it in Job ▾: Discuss the result ↗, the saved link and its editor, which saves; the row at the lower edge has no menu', async () => {
  const shown = detail(planned('ready_for_human_review', { discuss: DISCUSS, chat: 'https://chatgpt.com/c/abc' }, { worktree: '/wt/T-1', mr_host: { host: 'github', reason: null } }), { mr: true });
  const page = await openJob(shown);
  // Neither the block below the Stream nor the row has any of it.
  assert.deepEqual([page.$('planner').hidden, links(page.$('planner')), readyOf(page).querySelector('[data-homenu]'), texts(readyOf(page))], [true, [], null, READY_ROW]);
  jobMenuOf(page).click();
  assert.deepEqual(jobItems(page).map((node) => node.textContent), ['Stop…', 'Discuss the result ↗', 'Open the planning chat ↗', 'Planning chat link…']);
  assert.deepEqual(links(jobMenu(page)), [
    ['Discuss the result ↗', DISCUSS.url, '_blank', 'noopener noreferrer'],
    ['Open the planning chat ↗', 'https://chatgpt.com/c/abc', '_blank', 'noopener noreferrer'],
  ]);
  page.$('job-chat-edit').click();
  assert.deepEqual([page.document.activeElement, page.$('job-chat-input').value], [page.$('job-chat-input'), 'https://chatgpt.com/c/abc']);
  page.$('job-chat-input').value = 'https://chatgpt.com/c/ok';
  chatEditor(page)!.querySelector('[data-act="chat-save"]')!.click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/tickets/app/T-1/chat', { url: 'https://chatgpt.com/c/ok' }]]);
  page.requests.filter((request) => request.method === 'POST')[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: 'https://chatgpt.com/c/ok' } });
  await page.flush();
  assert.deepEqual(links(jobMenu(page)).at(-1)!.slice(0, 2), ['Open the planning chat ↗', 'https://chatgpt.com/c/ok']);
});

test('job client (SF-286, SF-421, SF-427): a ready job\'s card says no planner suggestion, and holds one button, Review, which opens the job\'s Merge request screen', async () => {
  const ready = planned('ready_for_human_review', { suggestion: SUGGESTION, discuss: DISCUSS });
  const page = await openJob(detail(ready));
  assert.equal(crowOf(page).hidden, true);
  page.$('jhead').querySelector('[data-back]')!.click();
  await page.flush();
  const card = page.$('list-you').querySelectorAll('.card').find((node) => node.dataset.key === 'app/T-1')!;
  assert.deepEqual([card.querySelector('.planner-clip'), card.textContent.includes('rename it')], [null, false]);
  const buttons = card.querySelectorAll('button');
  assert.deepEqual(buttons.map((node) => [node.textContent, node.dataset.open, node.dataset.screen]), [['Review', 'app/T-1', 'mr']]);
  assert.equal(card.all().some((node) => node.textContent === 'Review the suggestion'), false);
  buttons[0]!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(ready));
  await page.flush();
  assert.deepEqual([page.$('job').hidden, shownScreens(page)], [false, ['scrMr']]);
});

// Discuss the result for a ticket Claude Code plans (SF-308-3): the job page reads the ticket's
// planner session (web/planner.ts jobPlanner) and opens it, or starts one on the result.
const CLAUDE_DISCUSS = { message: 'Use the software-factory MCP server. Call read_job.', url: null };
const SESSION_LINK = 'https://claude.ai/code/session_01Ab';
const POLL_MS = 10000;
const claudeJob = (state: string, planner: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  planned(state, { owner: 'claude_code', discuss: CLAUDE_DISCUSS, ...planner }, state === 'needs_human' ? { error: { code: 'iteration_limit', message: 'm' }, ...extra } : extra);
const plannerSession = (extra: Record<string, unknown> = {}) => ({ name: 'sf-plan-app-T-1', started_at: '2026-11-01T10:07:00.000Z', link: null, result_of: null, ...extra });
const sessionLine = (name: string) => `Planner session "${name}" runs; its link shows here once it first waits for you, or find it under that name in the Claude app or on claude.ai/code.`;
const STARTED = 'The planner of app/T-1 started with the message about the result: it reads the job and sums it up. Its link shows here once it first waits for you.';
const plannerReads = (page: Page, ticket = 'T-1'): FetchRequest[] => gets(page, `api/tickets/app/${ticket}/planner`);
const discussPost = (page: Page): FetchRequest => page.requests.filter((request) => request.method === 'POST' && request.path === 'api/tickets/app/T-1/planner/discuss').at(-1)!;
// The timers of the next read armed and not fired yet.
const armed = (page: Page) => page.timers.filter((timer) => timer.ms === POLL_MS && !timer.cleared && !timer.fired);

// The entry of Job ▾ for a session that has no link yet: it cannot be chosen.
const runningLine = (page: Page): string | undefined => jobMenu(page).querySelectorAll('button').find((node) => node.textContent.startsWith('Discuss the result') && node.disabled)?.textContent;

// Answers the last read of the ticket's session with session.
async function answerRead(page: Page, session: unknown, ticket = 'T-1'): Promise<void> {
  plannerReads(page, ticket).at(-1)!.respond(200, { session, prototypes: [] });
  await page.flush();
}

// The page goes to the hash, the job's stream sending it.
async function goTo(page: Page, hash: string, shown?: Detail): Promise<void> {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
  if (shown !== undefined) {
    page.streams.at(-1)!.emit('open');
    page.streams.at(-1)!.emit('job', shown);
    await page.flush();
  }
}

test('job client (SF-308-3): a waiting job Claude Code plans without a session: one read, Discuss the result posts discuss once at a time, the session it started on this result shows its line without Copy, and the next read comes 10 s after the answer', async () => {
  const page = await openJob(detail(claudeJob('needs_human')));
  assert.equal(plannerReads(page).length, 1);
  await answerRead(page, null);
  const start = page.$('planner-discuss-button');
  assert.deepEqual([start.textContent, start.disabled, start.dataset.act, start.getAttribute('title')], ['Discuss the result', false, 'planner-discuss', 'Starts the planner in the planning copy of app with the message about the result']);
  // No ChatGPT link and no Copy of the message.
  assert.deepEqual([links(jobMenu(page)), jobMenu(page).querySelector('[data-act="planner-copy"]')], [[], null]);
  start.click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/tickets/app/T-1/planner/discuss', {}]]);
  assert.deepEqual([page.$('planner-discuss-button').textContent, page.$('planner-discuss-button').disabled], ['Starting the planner…', true]);
  // A second click while it is out posts nothing, even on a button not disabled.
  page.$('planner-discuss-button').click();
  page.$('planner-discuss-button').disabled = false;
  page.$('planner-discuss-button').click();
  await page.flush();
  assert.equal(posted(page).length, 1);
  const before = page.timers.length;
  discussPost(page).respond(200, { ok: true, result: { started: true, session: plannerSession({ result_of: 1 }) } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, STARTED);
  assert.deepEqual([runningLine(page), page.document.getElementById('planner-discuss-button'), jobMenu(page).querySelector('[data-act="planner-copy"]')], [`Discuss the result${sessionLine('sf-plan-app-T-1')}`, null, null]);
  // One read armed, by the answer: 10 s after it the page reads the session again.
  assert.deepEqual([armed(page).length, page.timers.indexOf(armed(page)[0]!) >= before], [1, true]);
  page.tick(POLL_MS);
  await page.flush();
  assert.equal(plannerReads(page).length, 2);
});

test('job client (SF-308-3): Discuss the result\'s outcomes in the toast: started, running with and without a link, a refusal, no answer', async () => {
  const outcome = async (answer: (request: FetchRequest) => void): Promise<string> => {
    const page = await openJob(detail(claudeJob('needs_human')));
    await answerRead(page, null);
    page.$('planner-discuss-button').click();
    await page.flush();
    answer(discussPost(page));
    await page.flush();
    return page.$('toast-text').textContent;
  };
  assert.equal(await outcome((request) => request.respond(200, { ok: true, result: { started: true, session: plannerSession() } })), STARTED);
  assert.equal(await outcome((request) => request.respond(200, { ok: true, result: { started: false, session: plannerSession({ link: SESSION_LINK }) } })), 'The planner of app/T-1 runs already: Discuss the result opens it.');
  assert.equal(await outcome((request) => request.respond(200, { ok: true, result: { started: false, session: plannerSession({ link: 'https://evil.example/code/x' }) } })), 'The planner of app/T-1 runs already; its link shows here once it first waits for you.');
  const refused = 'The job is working; Discuss the result needs a job that waits for the user: needs_human, ready_for_human_review or handed_over.';
  assert.equal(await outcome((request) => request.respond(409, { ok: false, error: { code: 'invalid_state', message: refused } })), `invalid_state: ${refused}`);
  assert.match(await outcome((request) => request.fail('connection reset')), /^Starting the planner failed \(.+\); it may have started\.$/);
});

test('job client (SF-308-3): a session with a link: Discuss the result ↗ opens it in a new tab and its click copies the message to paste; one started on this result copies nothing; a link that is not claude.ai/code is not linked', async () => {
  const written: string[] = [];
  const page = await openJob(detail(claudeJob('needs_human')), () => undefined, { writeText: async (text) => void written.push(text) });
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.deepEqual(links(jobMenu(page)), [['Discuss the result ↗', SESSION_LINK, '_blank', 'noopener noreferrer']]);
  assert.equal(page.$('planner-discuss-link').getAttribute('title'), 'Opens the planner session; the message about the result is copied, to paste there');
  page.$('planner-discuss-link').click();
  await page.flush();
  assert.deepEqual([written, page.$('toast-text').textContent], [[CLAUDE_DISCUSS.message], 'Copied. The message for the planner: paste it into the session.']);
  // Started on this iteration's result: nothing to paste.
  page.tick(POLL_MS);
  await answerRead(page, plannerSession({ link: SESSION_LINK, result_of: 1 }));
  page.$('planner-discuss-link').click();
  await page.flush();
  assert.deepEqual([written.length, page.$('planner-discuss-link').getAttribute('title')], [1, 'Opens the planner session, which got the message about this result']);
  // A link that fails TK_PLANNER_LINK: the line and Copy instead.
  page.tick(POLL_MS);
  await answerRead(page, plannerSession({ link: 'https://evil.example/code/x' }));
  assert.deepEqual([links(jobMenu(page)), runningLine(page)], [[], `Discuss the result${sessionLine('sf-plan-app-T-1')}`]);
  jobMenu(page).querySelector('[data-act="planner-copy"]')!.click();
  await page.flush();
  assert.deepEqual(written, [CLAUDE_DISCUSS.message, CLAUDE_DISCUSS.message]);
});

test('job client (SF-308-3): the job page reads the session every 10 s while it shows the waiting job, none while hidden (the timer goes on), on the board or on another job; back on it, one read at once; a redraw sends nothing; a late read of A leaves B alone; a session gone shows the button; iteration 2 reads at once', async () => {
  const a = claudeJob('needs_human');
  const b = claudeJob('needs_human', {}, { ticket: 'T-2', branch: 'T-2-demo', title: 'Other' });
  const page = await openJob(detail(a), (path) => (path === 'api/jobs/app/T-2' ? detail(b) : undefined), undefined, [b]);
  await answerRead(page, null);
  // Without a session too.
  page.tick(POLL_MS);
  await page.flush();
  assert.equal(plannerReads(page).length, 2);
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.equal(page.$('planner-discuss-link').href, SESSION_LINK);
  // A redraw sends nothing.
  await show(page, detail(a));
  assert.equal(plannerReads(page).length, 2);
  // Hidden: no read, the timer goes on.
  page.document.visibilityState = 'hidden';
  page.tick(POLL_MS);
  await page.flush();
  assert.deepEqual([plannerReads(page).length, armed(page).length], [2, 1]);
  page.document.visibilityState = 'visible';
  page.tick(POLL_MS);
  await page.flush();
  assert.equal(plannerReads(page).length, 3);
  // The session ended: the button again.
  await answerRead(page, null);
  assert.deepEqual([page.$('planner-discuss-button').textContent, page.document.getElementById('planner-discuss-link')], ['Discuss the result', null]);
  // On the board: no read, no timer after.
  await goTo(page, '#board');
  page.tick(POLL_MS);
  await page.flush();
  assert.deepEqual([plannerReads(page).length, armed(page).length], [3, 0]);
  // Back on the job: one read at once.
  await goTo(page, '#app/T-1', detail(a));
  assert.equal(plannerReads(page).length, 4);
  // On B while A's read is out: B's own read; A's late answer leaves B's link, reads and timer alone.
  await goTo(page, '#app/T-2', detail(b));
  assert.equal(plannerReads(page, 'T-2').length, 1);
  await answerRead(page, plannerSession({ name: 'sf-plan-app-T-2', link: 'https://claude.ai/code/session_02Cd' }), 'T-2');
  assert.equal(armed(page).length, 1);
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.deepEqual([page.$('planner-discuss-link').href, armed(page).length], ['https://claude.ai/code/session_02Cd', 1]);
  page.tick(POLL_MS);
  await page.flush();
  assert.deepEqual([plannerReads(page).length, plannerReads(page, 'T-2').length], [4, 2]);
  // Back on A, waiting again at iteration 2 while a read is armed: one read at once.
  await goTo(page, '#app/T-1', detail(a));
  assert.equal(plannerReads(page).length, 5);
  await answerRead(page, null);
  await show(page, detail(claudeJob('needs_human', {}, { iteration: 2 })));
  assert.equal(plannerReads(page).length, 6);
});

test('job client (SF-308-3): left before its timer fires, the job reads at once when shown again; a read answered while the page shows the board or a ChatGPT job is dropped whole', async () => {
  const a = claudeJob('needs_human');
  const c = planned('needs_human', { discuss: DISCUSS }, { ticket: 'T-3', branch: 'T-3-demo', title: 'ChatGPT', error: { code: 'iteration_limit', message: 'm' } });
  const page = await openJob(detail(a), (path) => (path === 'api/jobs/app/T-3' ? detail(c) : undefined), undefined, [c]);
  await answerRead(page, null);
  assert.equal(armed(page).length, 1);
  // To the board and back before the timer fires: the timer is gone, one read at once.
  await goTo(page, '#board');
  await goTo(page, '#app/T-1', detail(a));
  assert.deepEqual([plannerReads(page).length, armed(page).length], [2, 0]);
  // The board while that read is out: its answer changes nothing, arms nothing.
  await goTo(page, '#board');
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.equal(armed(page).length, 0);
  await goTo(page, '#app/T-1', detail(a));
  // Back on the job: the dropped answer's link is not shown, and a read goes out at once.
  assert.deepEqual([page.document.getElementById('planner-discuss-link'), page.$('planner-discuss-button').textContent, plannerReads(page).length], [null, 'Discuss the result', 3]);
  // A ChatGPT job while that read is out: the same.
  await goTo(page, '#app/T-3', detail(c));
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.deepEqual([armed(page).length, links(jobMenu(page)).map(([text, href]) => [text, href])], [0, [['Discuss the result ↗', DISCUSS.url]]]);
  await goTo(page, '#app/T-1', detail(a));
  assert.deepEqual([page.document.getElementById('planner-discuss-link'), plannerReads(page).length], [null, 4]);
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.deepEqual([page.$('planner-discuss-link').href, armed(page).length], [SESSION_LINK, 1]);
});

test('job client (SF-308-3): a ready job Claude Code plans: Job ▾ holds Discuss the result by case, the stored link and Planning chat link…; a ready ChatGPT job reads no planner session', async () => {
  const written: string[] = [];
  const page = await openJob(detail(claudeJob('ready_for_human_review')), () => undefined, { writeText: async (text) => void written.push(text) });
  // The items from Discuss the result (or its pending label) on: [tag, text, disabled].
  const tail = (): Array<[string, string, boolean]> => {
    const items = (jobMenu(page).children as FakeElement[]).map((node): [string, string, boolean] => [node.tagName, node.textContent, node.disabled === true]);
    return items.slice(items.findIndex(([, text]) => text.startsWith('Discuss the result') || text === 'Starting the planner…'));
  };
  await answerRead(page, null);
  // The planner block holds no Discuss.
  assert.equal(page.$('planner').querySelector('[data-act="planner-discuss"]'), null);
  assert.deepEqual(tail(), [['BUTTON', 'Discuss the result', false], ['BUTTON', 'Planning chat link…', false]]);
  page.$('planner-discuss-button').click();
  await page.flush();
  assert.deepEqual([posted(page), tail()[0]], [[['api/tickets/app/T-1/planner/discuss', {}]], ['BUTTON', 'Starting the planner…', true]]);
  discussPost(page).respond(200, { ok: true, result: { started: false, session: plannerSession() } });
  await page.flush();
  // A session without a link: the disabled item with the line as its note, then Copy.
  assert.deepEqual(tail(), [['BUTTON', `Discuss the result${sessionLine('sf-plan-app-T-1')}`, true], ['BUTTON', 'Copy the message for the planner', false], ['BUTTON', 'Planning chat link…', false]]);
  assert.equal(jobMenu(page).querySelector('[data-act="planner-copy"]')!.className, 'ho-item');
  // With a link: the link, whose click copies the message.
  page.tick(POLL_MS);
  await answerRead(page, plannerSession({ link: SESSION_LINK }));
  assert.deepEqual(tail(), [['A', 'Discuss the result ↗', false], ['BUTTON', 'Planning chat link…', false]]);
  assert.deepEqual(links(jobMenu(page)), [['Discuss the result ↗', SESSION_LINK, '_blank', 'noopener noreferrer']]);
  page.$('planner-discuss-link').click();
  await page.flush();
  assert.deepEqual([written, page.$('toast-text').textContent], [[CLAUDE_DISCUSS.message], 'Copied. The message for the planner: paste it into the session.']);
  // A stored link stands between them.
  await show(page, detail(claudeJob('ready_for_human_review', { chat: 'https://claude.ai/code/session_09' })));
  assert.deepEqual(tail(), [['A', 'Discuss the result ↗', false], ['A', 'Open the planning chat ↗', false], ['BUTTON', 'Planning chat link…', false]]);
  const chatgpt = await openJob(detail(planned('ready_for_human_review', { discuss: { message: 'm', url: null } })));
  assert.equal(plannerReads(chatgpt).length, 0);
});

test('job client (SF-738): a ready and a handed-over job have one button for a change, off while the field is empty; a click and Ctrl+Enter each post one message with the text of the field, and nothing else', async () => {
  const cases = [
    [detail(readyJob(), { mr: true }), 'Send', (page: Page) => page.$('acts')],
    [detail(handedOver()), 'Ask for changes', (page: Page) => panelOf(page).querySelector('.ho-askrow')!],
  ] as const;
  for (const [shown, label, row] of cases) {
    const page = await openJob(shown);
    if (label === 'Send') {
      page.$('ask-button').click();
      assert.deepEqual([crowOf(page).hidden, page.document.activeElement], [false, page.$('msg')]);
    }
    assert.deepEqual(texts(row(page)), [label]);
    // The empty field: off with the reason, and neither way sends.
    assert.deepEqual([page.$('say-button').disabled, page.$('say-button').getAttribute('title')], [true, 'write a message first.'], label);
    page.$('say-button').click();
    page.$('msg').focus();
    page.key('Enter', { ctrlKey: true });
    await page.flush();
    const sent = (): Array<[string, string | undefined]> => page.requests.filter((request) => request.method === 'POST').map((request) => [request.path, request.body]);
    assert.deepEqual(sent(), [], label);

    const ways: Array<[string, () => void]> = [
      ['Rename the helper.', () => page.$('say-button').click()],
      ['Fix the typo.', () => { page.$('msg').focus(); page.key('Enter', { ctrlKey: true }); }],
    ];
    for (const [index, [text, send]] of ways.entries()) {
      typeMessage(page, text);
      assert.equal(page.$('say-button').disabled, false, label);
      send();
      await page.flush();
      assert.deepEqual(sent().slice(index), [['api/jobs/app/T-1/say', JSON.stringify({ message: text })]], label);
      assert.deepEqual([page.$('say-button').disabled, page.$('msg').value], [true, text], label);
      assert.match(page.$('action-status').textContent, /^Sending the message…/, label);
      posts(page, 'say')[index]!.respond(200, { ok: true, result: { state: 'working' } });
      await page.flush();
      assert.deepEqual([page.$('msg').value, page.$('toast-text').textContent], ['', 'Message sent'], label);
      assert.match(page.$('action-status').textContent, /^Sent: the Implementer is working on it \(state Working\)\./, label);
      assert.deepEqual(texts(row(page)), [label]);
    }
  }
});

// A batch of the job's workflow confirmation as the detail sends it.
const BATCH = 'b'.repeat(64);
const batchView = (selector: string, disposition: string, extra: Record<string, unknown> = {}) => ({
  selector, kind: 'ordinary', disposition, receipt: null,
  proposals: [
    { request_id: '1'.repeat(64), head: null, action: 'settle_findings', handler: 'settle_findings', reason: 'R2 is a verified major.', payload: [{ id: 'R2', choice: 'must_fix' }] },
    { request_id: '2'.repeat(64), head: 'h'.repeat(64), action: 'rerun', handler: 'rerun_review', reason: 'A fresh review settles it.', payload: null },
  ], ...extra,
});

test('job client: the workflow confirmation above the composer: the title with the user\'s ring and You tag, the proposals in order (plain action, reason, payload as text), Yes and No; IDs under Details; History folded; a manual follow-up; none without batches', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const confirmation = {
    batches: [
      batchView(`app/T-1@${BATCH}`, 'pending'),
      { ...batchView(`app/T-1@${'c'.repeat(64)}`, 'yes'), kind: 'urgent', receipt: { batch_id: 'c'.repeat(64), answer: 'yes', answered_at: '2026-11-01T10:30:00.000Z' } },
      batchView(`app/T-1@${'d'.repeat(64)}`, 'manual'), batchView(`app/T-1@${'e'.repeat(64)}`, 'stale'),
    ],
    manual_follow_up: ['f'.repeat(64)],
  };
  const page = await openJob(detail(stopped, { workflow_confirmation: confirmation } as Partial<Omit<Detail, 'job'>>));
  const panel = page.$('workflow-confirmation');
  assert.equal(panel.hidden, false);
  const head = panel.children[0] as FakeElement;
  assert.deepEqual(texts(head), ['', 'Confirm workflow proposals', 'You']);
  assert.deepEqual([(head.children[0] as FakeElement).className, (head.children[2] as FakeElement).className], ['youdot', 'wc-you']);
  const pending = panel.children[1] as FakeElement;
  assert.deepEqual(pending.querySelectorAll('.wc-action').map((node) => node.textContent), ['Settle the disputed findings', 'Run the review again']);
  assert.deepEqual(pending.querySelectorAll('.wc-reason').map((node) => node.textContent), ['R2 is a verified major.', 'A fresh review settles it.']);
  assert.deepEqual(pending.querySelectorAll('.wc-payload').map((node) => node.textContent), [JSON.stringify([{ id: 'R2', choice: 'must_fix' }])]);
  assert.equal(pending.querySelector('.wc-ask')!.textContent, 'Approve these proposals?');
  assert.deepEqual(pending.querySelectorAll('[data-wc]').map((node) => [node.textContent, node.dataset.wc, node.disabled]), [['Yes', `yes:app/T-1@${BATCH}`, false], ['No', `no:app/T-1@${BATCH}`, false]]);
  // The selector and the record IDs only under Details.
  assert.ok(pending.querySelector('.wc-details')!.textContent.includes(`app/T-1@${BATCH}`));
  assert.equal(pending.querySelector('.wc-proposals')!.textContent.includes(BATCH), false);
  assert.ok(panel.querySelector('.wc-followup')!.textContent.startsWith('Manual follow-up required'));
  const history = panel.querySelector('.wc-history')!;
  assert.equal(history.querySelector('summary')!.textContent, 'History (3)');
  assert.deepEqual(history.querySelectorAll('.wc-pastitem > b').map((node) => node.textContent.split(' · ')[0]), ['Yes', 'Manual resolution', 'Proposal changed']);
  assert.equal(history.querySelectorAll('[data-wc]').length, 0, 'only pending has controls');
  // An urgent batch (its one proposal) asks for "this proposal".
  await show(page, detail(stopped, { workflow_confirmation: { batches: [{ ...batchView(`app/T-1@${BATCH}`, 'pending'), kind: 'urgent', proposals: [batchView('x', 'pending').proposals[1]] }], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>));
  assert.equal(panel.querySelector('.wc-ask')!.textContent, 'Approve this proposal?');
  // Nothing to confirm: the panel is hidden.
  await show(page, detail(stopped, { workflow_confirmation: null } as Partial<Omit<Detail, 'job'>>));
  assert.equal(panel.hidden, true);
});

test('job client (SF-467): switching jobs hides and empties the confirmation panel before the new job\'s detail arrives; a job without decision bindings keeps it hidden and empty', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const confirmation = { batches: [batchView(`app/T-1@${BATCH}`, 'pending'), batchView(`app/T-1@${'e'.repeat(64)}`, 'stale')], manual_follow_up: ['f'.repeat(64)] };
  const page = await openJob(detail(stopped, { workflow_confirmation: confirmation } as Partial<Omit<Detail, 'job'>>), () => undefined, undefined, [other]);
  const panel = page.$('workflow-confirmation');
  assert.deepEqual([panel.hidden, panel.querySelectorAll('[data-wc]').length, panel.querySelector('.wc-history') !== null, panel.querySelector('.wc-followup') !== null], [false, 2, true, true]);
  // T-2 opens; its detail is held back: nothing of T-1 is left.
  await goTo(page, '#app/T-2');
  assert.equal(headName(page), 'T-2: Other');
  assert.deepEqual([panel.hidden, panel.children.length, panel.textContent], [true, 0, '']);
  // Its detail without decision bindings: still hidden and empty.
  await show(page, detail(other));
  assert.deepEqual([headName(page), panel.hidden, panel.children.length, panel.textContent], ['T-2: Other',true, 0, '']);
});

test('job client: a proposal is named by its resolved handler, never by its local action ID: an action named stop that retries asks to retry, one named retry that reruns the review asks for the review; the local ID is under Details', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const proposals = [
    { request_id: '1'.repeat(64), head: null, action: 'stop', handler: 'retry', reason: 'The runner was busy.', payload: null },
    { request_id: '2'.repeat(64), head: null, action: 'retry', handler: 'rerun_review', reason: 'A fresh review settles it.', payload: null },
    { request_id: '3'.repeat(64), head: null, action: 'look_again', handler: 'custom_check', reason: 'An own handler.', payload: null },
    { request_id: '4'.repeat(64), head: null, action: 'gone', handler: null, reason: 'Not offered any more.', payload: null },
  ];
  const page = await openJob(detail(stopped, { workflow_confirmation: { batches: [{ ...batchView(`app/T-1@${BATCH}`, 'pending'), proposals }], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>));
  const pending = page.$('workflow-confirmation').children[1] as FakeElement;
  assert.deepEqual(pending.querySelectorAll('.wc-action').map((node) => node.textContent), ['Retry the check', 'Run the review again', 'Custom check', 'An action the request no longer offers']);
  assert.equal(pending.querySelector('.wc-proposals')!.textContent.includes('Stop the job'), false);
  assert.ok(pending.querySelector('.wc-details')!.textContent.includes(`Request ${'1'.repeat(64)}, action stop, head none`));
});

test('job client: Yes posts decide once with both controls disabled while it is out; a stale answer hides the batch\'s controls, reads the detail again and needs a fresh click on a new batch; another refusal shows on the outcome line', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const shown = detail(stopped, { workflow_confirmation: { batches: [batchView(`app/T-1@${BATCH}`, 'pending')], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const page = await openJob(shown);
  const panel = page.$('workflow-confirmation');
  const controls = (): FakeElement[] => panel.querySelectorAll('[data-wc]');
  controls()[0]!.click();
  await page.flush();
  assert.deepEqual(posts(page, 'decide').map((request) => request.body), [JSON.stringify({ batch_id: BATCH, answer: 'yes' })]);
  assert.deepEqual(controls().map((node) => node.disabled), [true, true]);
  // A second click while it is out sends nothing.
  controls()[1]!.click();
  await page.flush();
  assert.equal(posts(page, 'decide').length, 1);
  const reads = gets(page, 'api/jobs/app/T-1').length;
  posts(page, 'decide')[0]!.respond(409, { ok: false, error: { code: 'decision_batch_stale', message: 'The proposals changed since they were shown: show them again and answer anew.' } });
  await page.flush();
  assert.equal(controls().length, 0);
  assert.equal(gets(page, 'api/jobs/app/T-1').length, reads + 1, 'the detail is read again');
  assert.equal(panel.querySelector('.wc-history')!.querySelectorAll('.wc-pastitem > b').map((node) => node.textContent)[0], 'Proposal changed');
  // The same batch shown again keeps no controls; a new batch has its own, for a fresh click.
  await show(page, shown);
  assert.equal(controls().length, 0);
  const fresh = `app/T-1@${'9'.repeat(64)}`;
  await show(page, detail(stopped, { workflow_confirmation: { batches: [batchView(fresh, 'pending')], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>));
  assert.deepEqual(controls().map((node) => [node.dataset.wc, node.disabled]), [[`yes:${fresh}`, false], [`no:${fresh}`, false]]);
  assert.equal(posts(page, 'decide').length, 1, 'nothing resent');
  controls()[1]!.click();
  await page.flush();
  posts(page, 'decide')[1]!.respond(409, { ok: false, error: { code: 'invalid_state', message: 'The job moved on.' } });
  await page.flush();
  assert.equal(posts(page, 'decide')[1]!.body, JSON.stringify({ batch_id: '9'.repeat(64), answer: 'no' }));
  assert.ok(page.$('job').textContent.includes('The job moved on.'));
});

test('job client (SF-467): a refused batch gets Yes and No back once a projection omits it or marks it stale and the server offers it again; a still-pending one keeps them hidden; one fresh click, one POST', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const selector = `app/T-1@${BATCH}`;
  const offered = (batches: unknown[]): Detail => detail(stopped, { workflow_confirmation: { batches, manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const gone = { omitted: offered([batchView(`app/T-1@${'9'.repeat(64)}`, 'yes')]), stale: offered([batchView(selector, 'stale')]) };
  for (const [how, absent] of Object.entries(gone)) {
    const page = await openJob(offered([batchView(selector, 'pending')]));
    const controls = (): Array<[string | undefined, boolean]> => page.$('workflow-confirmation').querySelectorAll('[data-wc]').map((node) => [node.dataset.wc, node.disabled]);
    page.$('workflow-confirmation').querySelector('[data-wc]')!.click();
    await page.flush();
    posts(page, 'decide')[0]!.respond(409, { ok: false, error: { code: 'decision_batch_stale', message: 'The proposals changed.' } });
    await page.flush();
    assert.deepEqual(controls(), [], how);
    // Still pending: the controls stay hidden, and a click on a stale button sends nothing.
    await show(page, offered([batchView(selector, 'pending')]));
    assert.deepEqual(controls(), [], how);
    // Omitted or stale, then the same selector offered again: Yes and No back, nothing sent yet.
    await show(page, absent);
    assert.deepEqual(controls(), [], how);
    await show(page, offered([batchView(selector, 'pending')]));
    assert.deepEqual(controls(), [[`yes:${selector}`, false], [`no:${selector}`, false]], how);
    assert.equal(posts(page, 'decide').length, 1, how);
    // A fresh click sends exactly one answer, both controls off while it is out.
    page.$('workflow-confirmation').querySelectorAll('[data-wc]')[1]!.click();
    page.$('workflow-confirmation').querySelectorAll('[data-wc]')[0]!.click();
    await page.flush();
    assert.deepEqual(posts(page, 'decide').map((request) => request.body), [JSON.stringify({ batch_id: BATCH, answer: 'yes' }), JSON.stringify({ batch_id: BATCH, answer: 'no' })], how);
    assert.deepEqual(controls(), [[`yes:${selector}`, true], [`no:${selector}`, true]], how);
  }
});

test('job client (SF-467): a refusal expires only by its own job\'s projection: another job\'s detail without the selector leaves it, and its own job\'s still-pending one keeps the controls hidden', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const selector = `app/T-1@${BATCH}`;
  const shown = detail(stopped, { workflow_confirmation: { batches: [batchView(selector, 'pending')], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const page = await openJob(shown, () => undefined, undefined, [other]);
  page.$('workflow-confirmation').querySelector('[data-wc]')!.click();
  await page.flush();
  posts(page, 'decide')[0]!.respond(409, { ok: false, error: { code: 'decision_batch_stale', message: 'The proposals changed.' } });
  await page.flush();
  // Job T-2's detail, which knows nothing of T-1's batch, then back on T-1, still pending.
  await goTo(page, '#app/T-2', detail(other));
  await goTo(page, '#app/T-1', shown);
  assert.equal(page.$('workflow-confirmation').querySelectorAll('[data-wc]').length, 0);
});

test('job client (SF-467): a detail without the batch that arrives while its answer is out ends no refusal: the refusal after it still hides the controls of the same batch offered again', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const offered = (batches: unknown[]): Detail => detail(stopped, { workflow_confirmation: { batches, manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const shown = offered([batchView(`app/T-1@${BATCH}`, 'pending')]);
  const page = await openJob(shown);
  page.$('workflow-confirmation').querySelector('[data-wc]')!.click();
  await page.flush();
  await show(page, offered([]));
  await show(page, shown);
  posts(page, 'decide')[0]!.respond(409, { ok: false, error: { code: 'decision_batch_stale', message: 'The proposals changed.' } });
  await page.flush();
  await show(page, shown);
  assert.deepEqual([page.$('workflow-confirmation').querySelectorAll('[data-wc]').length, posts(page, 'decide').length], [0, 1]);
});

// The page with T-1 open on shown (as openJob), each later read of T-1's detail held for the test to
// answer (heldRead).
async function openJobHeld(shown: Detail, others: Job[] = []): Promise<Page> {
  let opened = false;
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [shown.job, ...others] };
    }
    return path === 'api/jobs/app/T-1' && !opened ? shown : undefined;
  });
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  page.streams.at(-1)!.emit('jobs', { jobs: [shown.job, ...others] });
  page.streams.at(-1)!.emit('job', shown);
  await page.flush();
  opened = true;
  return page;
}

// Answers the index-th read of T-1's detail with shown.
async function heldRead(page: Page, index: number, shown: Detail): Promise<void> {
  page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1')[index]!.respond(200, shown);
  await page.flush();
}

// The page refuses the click on the shown batch's first control as changed.
async function refuseClick(page: Page): Promise<void> {
  page.$('workflow-confirmation').querySelector('[data-wc]')!.click();
  await page.flush();
  posts(page, 'decide').at(-1)!.respond(409, { ok: false, error: { code: 'decision_batch_stale', message: 'The proposals changed.' } });
  await page.flush();
}

test('job client (SF-467): the read after a refusal ends it even when it answers while another job is shown: back on the job, the batch offered again has Yes and No', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const selector = `app/T-1@${BATCH}`;
  const offered = (disposition: string): Detail => detail(stopped, { workflow_confirmation: { batches: [batchView(selector, disposition)], manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const page = await openJobHeld(offered('pending'), [other]);
  const reads = gets(page, 'api/jobs/app/T-1').length;
  await refuseClick(page);
  assert.equal(gets(page, 'api/jobs/app/T-1').length, reads + 1, 'the refusal reads the detail again');
  // T-2 opens; T-1's held read then answers with the batch marked stale.
  await goTo(page, '#app/T-2', detail(other));
  await heldRead(page, reads, offered('stale'));
  assert.deepEqual([headName(page), page.$('workflow-confirmation').hidden], ['T-2: Other', true]);
  // Back on T-1, the same batch pending again: Yes and No, nothing sent yet.
  await goTo(page, '#app/T-1', offered('pending'));
  const controls = page.$('workflow-confirmation').querySelectorAll('[data-wc]');
  assert.deepEqual(controls.map((node) => [node.dataset.wc, node.disabled]), [[`yes:${selector}`, false], [`no:${selector}`, false]]);
  assert.equal(posts(page, 'decide').length, 1);
});

test('job client (SF-467): a read started before a refusal ends none of it when it answers after it: the batch still pending keeps its controls hidden until a read started after the refusal omits it', async () => {
  const stopped = job('needs_human', { error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } });
  const selector = `app/T-1@${BATCH}`;
  const offered = (batches: unknown[]): Detail => detail(stopped, { workflow_confirmation: { batches, manual_follow_up: [] } } as Partial<Omit<Detail, 'job'>>);
  const pending = offered([batchView(selector, 'pending')]);
  const page = await openJobHeld(pending);
  const controls = (): number => page.$('workflow-confirmation').querySelectorAll('[data-wc]').length;
  const first = gets(page, 'api/jobs/app/T-1').length;
  // The first refusal; its read is held. The stream marks the batch stale, then offers it again.
  await refuseClick(page);
  await show(page, offered([batchView(selector, 'stale')]));
  await show(page, pending);
  assert.equal(controls(), 2);
  // The second refusal; the first read (started before it) answers now without the batch.
  await refuseClick(page);
  await heldRead(page, first, offered([]));
  await show(page, pending);
  assert.equal(controls(), 0, 'an older read ends no newer refusal');
  // The second refusal's own read without the batch ends it: offered again, Yes and No.
  await heldRead(page, first + 1, offered([]));
  await show(page, pending);
  assert.deepEqual([controls(), posts(page, 'decide').length], [2, 2]);
});

// ---------- The steps of a workflow without an Implementer ----------

interface OwnStep { id: string; kind: string; state: string; visits: number; edges: unknown[]; [detail: string]: unknown }
const ownStep = (id: string, kind = 'skill', state = 'waiting', extra: Record<string, unknown> = {}): OwnStep =>
  ({ id, kind, state, visits: state === 'waiting' || state === 'left_out' ? 0 : 1, edges: [], ...extra });
// A job as the server sends it with its steps: the row has the step in place, the detail all of them
// and the mark of a workflow without an Implementer.
function ownDetail(state: string, steps: OwnStep[], current: number | null, extra: Record<string, unknown> = {}): Detail {
  const place = current === null ? undefined : steps[current]!;
  const row = job(state, {
    iteration: 0, own_workflow: { result: null }, ...(place === undefined ? {} : { early_step: true, own_step: { id: place.id, kind: place.kind, state: place.state, visits: place.visits, ...(place.capped === undefined ? {} : { capped: place.capped }), number: current! + 1, total: steps.length } }), ...extra,
  });
  return detail(row, { own_steps: { steps, current } } as Partial<Omit<Detail, 'job'>>);
}
const ownRow = (page: Page): FakeElement[] => page.$('job-own-steps').children as FakeElement[];
const ownCell = (page: Page, name: string): FakeElement | undefined => ownRow(page).find((cell) => cell.children[0]?.textContent === name);
const ownLink = (page: Page, name: string): FakeElement | null => ownCell(page, name)!.querySelector('a');
const ownToggle = (page: Page): FakeElement | null => page.$('jhead').querySelector('[data-own-steps]');
const ownGroup = (page: Page): string => page.$('stream').querySelector('.rsum')!.textContent;
function widen(page: Page, width: number): void {
  page.window.innerWidth = width;
  page.window.dispatch('resize');
}
const ownEntry = (k: string, step: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ k, t: 'own_step', step, it: 0, who: 'claude', ts: '2026-11-01T10:01:00.000Z', summary: '', comments: 0, to_fix: 0, findings: [], error: null, ...extra });
const PLACED = [
  ownStep('theme', 'skill', 'passed', { visits: 2 }), ownStep('like_it', 'question', 'passed', { visits: 2, answer: 'yes', edges: [{ to: 'theme', back: true, status: 'fail', cap: 3 }, { to: 'listen', back: false, status: 'pass' }] }),
  ownStep('score', 'skill', 'running', { visits: 2 }), ownStep('listen', 'skill', 'failed', { changes: true, edges: [{ to: 'score', back: true, status: 'fail', cap: 1 }] }),
  ownStep('under_two_minutes', 'command', 'failed', { exit_code: 3, edges: [{ to: 'shorten', back: false, status: 'fail' }, { to: 'theme', back: true, status: 'fail' }] }),
  ownStep('shorten', 'skill', 'left_out', { condition: { id: 'under_two_minutes', status: 'fail' }, edges: [{ to: 'part_1', back: false, status: 'pass' }] }),
  ...Array.from({ length: 14 }, (_, index) => ownStep(`part_${index + 1}`, 'skill', 'waiting', index === 0 ? { condition: { id: 'shorten', status: 'pass' }, edges: [{ to: 'part_3', back: false, status: 'fail' }, { to: 'score', back: true, status: 'pass', cap: 2 }] } : {})),
];

// A question that offers the drafts of an earlier step.
interface Offer { step: string; answers: number; source?: { step: string; attempt: string; drafts: Array<{ text: string; path: string | null; line: number | null }> }; again?: { cap: number; spent: boolean } }
const PICK = 'The step pick asks: Which drafts go on? The next step writes a ticket for each.';
const DRAFTS = ['D1. One greeting · 1 point. Two of them differ.', 'D2. A field · 2 points. Nobody reads it.', 'D3. A store · 3 points. It is read twice.', 'No estimate stands here.']
  .map((text, index) => ({ text: `[change] ${text}`, path: 'src/a.ts', line: index + 1 }));
const SOURCE = { step: 'drafts', attempt: '20261101T100000000Z-00000101', drafts: DRAFTS };
const OFFER: Offer = { step: 'pick', answers: 0, source: SOURCE, again: { cap: 3, spent: false } };
const UNREAD: Offer = { step: 'pick', answers: 0 };
const picking = (question: Offer = OFFER, extra: Record<string, unknown> = {}): Detail => ({
  ...ownDetail('needs_human', [ownStep('drafts', 'skill', 'passed'), ownStep('pick', 'question', 'asks')], 1, { error: { code: 'workflow_question', message: PICK }, ...extra }), question,
}) as Detail;
const draftBoxes = (page: Page): FakeElement[] => page.$('stopblock').querySelectorAll('.dr-row input[type="checkbox"]');
const tickedDrafts = (page: Page): boolean[] => draftBoxes(page).map((box) => box.checked);
async function tick(page: Page, number: number, checked = true): Promise<void> {
  const box = draftBoxes(page)[number - 1]!;
  box.checked = checked;
  box.dispatch('change');
  await page.flush();
}
const draftButtons = (page: Page): Array<[string, boolean]> => ['answer-yes-button', 'answer-none-button', 'answer-no-button'].map((id) => [page.$(id).textContent, page.$(id).disabled]);
const press = async (page: Page, id: string): Promise<void> => {
  page.$(id).click();
  await page.flush();
};
// The job as the live stream brings it, and as a read of it answers from then on.
async function moveTo(page: Page, shown: Detail, next: Detail): Promise<void> {
  Object.assign(shown, next);
  await follow(page, next.job, next as unknown as Record<string, unknown>);
}
const TAKEN = { ok: true, result: { state: 'running_step' } };
const UNSAVED = { ok: false, error: { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' } };
const SAID_NOWHERE = 'The last answer was No, and this workflow has no transition for it.';

test('job client: a question with drafts answers with the names of the ticked ones in their order, with “none” or with a No, each with the words of the reader on a line of their own', async () => {
  const shown = picking();
  const at = shown.job.updated_at;
  for (const [id, words, body] of [
    ['answer-yes-button', 'Keep the tests.', { answer: 'yes', at, text: 'D1, D3\nKeep the tests.' }], ['answer-yes-button', '', { answer: 'yes', at, text: 'D1, D3' }],
    ['answer-none-button', 'Keep the tests.', { answer: 'yes', at, text: 'none\nKeep the tests.' }], ['answer-none-button', ' ', { answer: 'yes', at, text: 'none' }],
    ['answer-no-button', 'Keep the tests.', { answer: 'no', at, text: 'Keep the tests.' }], ['answer-no-button', '', { answer: 'no', at }],
  ] as const) {
    const page = await openJob(shown);
    assert.deepEqual([page.$('stop-title').textContent, wordsLabel(page), draftButtons(page)], ['Which drafts go on?', 'Words with your answer, if you like', [['Yes, the ticked ones', true], ['Yes, but none of them', false], ['No, write them again', false]]]);
    await tick(page, 3);
    await tick(page, 1);
    assert.equal(page.$('answer-yes-button').textContent, 'Yes, these 2: 4 points');
    typeMessage(page, words);
    await press(page, id);
    assert.deepEqual(answersSent(page), [body], id);
    // One answer at a time, whichever button.
    assert.deepEqual(draftButtons(page).map(([, off]) => off), [true, true, true], id);
    for (const other of ['answer-yes-button', 'answer-none-button', 'answer-no-button']) {
      await press(page, other);
    }
    assert.equal(answersSent(page).length, 1, id);
    await replyAnswer(page, 200, TAKEN);
    assert.deepEqual([page.$('msg').value, page.$('action-status').textContent], ['', 'Answered. The workflow goes on.'], id);
  }
});

test('job client: without a tick the first answer of a question with drafts is off and sends nothing, and the step that wrote them has their number in its cell', async () => {
  const page = await openJob(picking());
  assert.deepEqual([page.$('answer-yes-button').getAttribute('title'), page.$('answer-yes-button-does').textContent, page.$('answer-yes-button-does').hidden], ['Tick a draft first.', 'Tick a draft first.', false]);
  await press(page, 'answer-yes-button');
  assert.deepEqual(answersSent(page), []);
  assert.deepEqual([texts(ownCell(page, 'Drafts')!), texts(ownCell(page, 'Pick')!)], [['Drafts', '4 drafts'], ['Pick', 'your answer']]);
  await show(page, picking({ ...OFFER, source: { ...SOURCE, drafts: DRAFTS.slice(0, 1) } }));
  assert.deepEqual(texts(ownCell(page, 'Drafts')!), ['Drafts', '1 draft']);
  await show(page, picking(UNREAD));
  assert.deepEqual(texts(ownCell(page, 'Drafts')!), ['Drafts', 'done']);
  // After Implement the head has the usual row of steps.
  await follow(page, job('needs_human', { error: { code: 'workflow_question', message: PICK } }), { question: OFFER });
  assert.deepEqual([page.$('jhead').querySelector('[aria-label="Progress"]') !== null, page.document.getElementById('job-own-steps'), draftBoxes(page).length], [true, null, 4]);
});

test('job client: a refused, an unsaved and an overlong answer leave the ticks and the words of a question with drafts, and the stop that comes again is answered with its own time', async () => {
  const shown = picking();
  const page = await openJob(shown);
  await tick(page, 2);
  const long = 'x'.repeat(2000);
  typeMessage(page, long);
  await press(page, 'answer-yes-button');
  // The limit counts the words that are sent, so the server refuses these.
  assert.deepEqual((answersSent(page)[0] as { text: string }).text, `D2\n${long}`);
  await replyAnswer(page, 400, { ok: false, error: { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' } });
  assert.deepEqual([tickedDrafts(page), page.$('msg').value, page.$('answer-yes-button').disabled], [[false, true, false, false], long, false]);
  assert.match(page.$('action-status').textContent, /at most 2000 characters/);
  typeMessage(page, 'Soon.');
  await press(page, 'answer-yes-button');
  await replyAnswer(page, 500, UNSAVED);
  await moveTo(page, shown, picking(OFFER, { updated_at: '2026-11-01T10:06:00.000Z', error: { code: 'workflow_question', message: `${PICK}\nThe last answer could not be saved.` } }));
  assert.deepEqual([tickedDrafts(page), page.$('msg').value, page.$('answer-yes-button').textContent], [[false, true, false, false], 'Soon.', 'Yes, this one: 2 points']);
  await press(page, 'answer-yes-button');
  assert.deepEqual(answersSent(page).at(-1), { answer: 'yes', at: '2026-11-01T10:06:00.000Z', text: 'D2\nSoon.' });
});

test('job client: a saved No that leads nowhere asks again with empty controls, and a reply that comes later leaves what was ticked and typed at the next visit', async () => {
  const shown = picking();
  const page = await openJob(shown);
  await tick(page, 1);
  typeMessage(page, 'None of these.');
  await press(page, 'answer-no-button');
  await replyAnswer(page, 200, TAKEN);
  await moveTo(page, shown, picking({ ...OFFER, answers: 1 }, { updated_at: '2026-11-01T10:07:00.000Z', error: { code: 'workflow_question', message: `${PICK}\n${SAID_NOWHERE}` } }));
  assert.deepEqual([tickedDrafts(page), page.$('msg').value, page.$('answer-yes-button').disabled], [[false, false, false, false], '', true]);
  // This answer is on its way when another one is saved: the question comes a third time.
  await tick(page, 2);
  await press(page, 'answer-yes-button');
  await moveTo(page, shown, picking({ ...OFFER, answers: 2 }, { updated_at: '2026-11-01T10:08:00.000Z' }));
  await tick(page, 3);
  typeMessage(page, 'The third.');
  await replyAnswer(page, 409, { ok: false, error: { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' } });
  assert.deepEqual([tickedDrafts(page), page.$('msg').value], [[false, false, true, false], 'The third.']);
  await press(page, 'answer-yes-button');
  assert.deepEqual(answersSent(page).at(-1), { answer: 'yes', at: '2026-11-01T10:08:00.000Z', text: 'D3\nThe third.' });
  // Also a reply that took an answer ends its own visit alone.
  await moveTo(page, shown, picking({ ...OFFER, answers: 3 }, { updated_at: '2026-11-01T10:09:00.000Z' }));
  await tick(page, 4);
  typeMessage(page, 'The fourth.');
  await replyAnswer(page, 200, { ok: true, result: { state: 'needs_human' } });
  assert.deepEqual([tickedDrafts(page), page.$('msg').value], [[false, false, false, true], 'The fourth.']);
});

test('job client: while the drafts of a question cannot be read its plain card has the words; the same offer brings the ticks back, another one starts without, and an answer from the plain card ends them', async () => {
  const page = await openJob(picking());
  await tick(page, 1);
  await tick(page, 4);
  typeMessage(page, 'Keep the tests.');
  await show(page, picking(UNREAD));
  assert.deepEqual([said(page, 'stop-sentence'), choiceLabels(page), draftBoxes(page), page.$('msg').value, wordsLabel(page)], [PICK, ['Yes', 'No'], [], 'Keep the tests.', 'Words with your answer, if you like']);
  await show(page, picking());
  assert.deepEqual([tickedDrafts(page), page.$('msg').value, page.$('answer-yes-button').textContent], [[true, false, false, true], 'Keep the tests.', 'Yes, these 2']);
  // Another list, also from the same visit, and the same list from another visit.
  for (const source of [{ ...SOURCE, drafts: DRAFTS.slice(0, 3) }, { ...SOURCE, attempt: '20261101T100000000Z-00000102' }]) {
    await show(page, picking({ ...OFFER, source }));
    assert.deepEqual([tickedDrafts(page).includes(true), page.$('msg').value], [false, 'Keep the tests.']);
    await tick(page, 2);
  }
  // The answer from the plain card has no names, and the ticks end with the visit.
  await show(page, picking(UNREAD));
  await press(page, 'answer-yes-button');
  assert.deepEqual(answersSent(page), [{ answer: 'yes', at: picking().job.updated_at, text: 'Keep the tests.' }]);
  await replyAnswer(page, 200, TAKEN);
  await show(page, picking({ ...OFFER, source: { ...SOURCE, attempt: '20261101T100000000Z-00000102' } }));
  assert.deepEqual([tickedDrafts(page), page.$('msg').value], [[false, false, false, false], '']);
});

test('job client: the row of a workflow\'s own steps says how each stands, on a step still to come also its condition and its edges, takes 7, 5 or 3 cells by the width, and opens to every step', async () => {
  const page = await openJob(ownDetail('running_step', PLACED, 2));
  const list = page.$('job-own-steps');
  assert.deepEqual([list.tagName, list.getAttribute('aria-label')], ['OL', 'Workflow progress']);
  // In the place of the strip of stages, above the switch of the screens.
  assert.equal(page.$('jhead').querySelector('[aria-label="Progress"]'), null);
  const parts = page.$('jhead').children as FakeElement[];
  assert.deepEqual(parts.slice(-2).map((node) => node.className), ['job-own-strip', 'views']);
  const names = (): string[] => ownRow(page).map((cell) => cell.querySelector('b')?.textContent ?? cell.textContent);
  assert.deepEqual(names(), ['1 earlier', 'Like it', 'Score', 'Listen', 'Under two minutes', 'Shorten', '14 more']);
  assert.deepEqual(['Like it', 'Score', 'Listen', 'Under two minutes', 'Shorten'].map((name) => texts(ownCell(page, name)!)), [
    ['Like it', 'you said Yes, 2nd time'], ['Score', 'running, 2nd time'], ['Listen', 'asked for changes'], ['Under two minutes', 'failed, exit code 3'], ['Shorten', 'left out'],
  ]);
  assert.deepEqual(ownRow(page).map((cell) => cell.getAttribute('aria-current')), [null, null, 'step', null, null, null, null]);
  widen(page, 1000);
  assert.deepEqual(names(), ['1 earlier', 'Like it', 'Score', 'Listen', '16 more']);
  widen(page, 390);
  assert.deepEqual(names(), ['2 earlier', 'Score', '17 more']);
  assert.deepEqual([ownToggle(page)!.textContent, ownToggle(page)!.getAttribute('aria-expanded'), ownToggle(page)!.getAttribute('aria-controls')], ['Show all 20 steps', 'false', 'job-own-steps']);
  // The button stands above the list.
  assert.deepEqual((page.$('jhead').querySelector('.job-own-strip')!.children as FakeElement[]).map((node) => node.tagName), ['BUTTON', 'OL']);
  ownToggle(page)!.focus();
  ownToggle(page)!.click();
  assert.deepEqual([ownToggle(page)!.textContent, ownToggle(page)!.getAttribute('aria-expanded'), ownRow(page).length], ['Show fewer steps', 'true', 20]);
  assert.equal(page.document.activeElement, ownToggle(page));
  assert.deepEqual(['Theme', 'Part 1', 'Part 14'].map((name) => texts(ownCell(page, name)!)), [['Theme', 'done, 2nd time'], ['Part 1', 'not yet', 'Only when Shorten passes', 'A fail goes to Part 3', 'A pass goes back to Score, at most 2 times'], ['Part 14', 'not yet']]);
  // News of the job leaves it open, at the place where the reader is in it.
  page.$('job-own-steps').scrollTop = 120;
  await show(page, ownDetail('paused', PLACED, 2, { paused: { from: 'running_step', step: 'workflow_step', at: minutesAgo(1) } }));
  assert.deepEqual([ownRow(page).length, page.$('job-own-steps').scrollTop, texts(ownCell(page, 'Score')!)], [20, 120, ['Score', 'paused, 2nd time']]);
  // The other view begins at its top.
  ownToggle(page)!.click();
  assert.deepEqual([ownRow(page).length, page.$('job-own-steps').scrollTop], [3, 0]);
});

test('job client: a workflow whose steps fit has no button and leaves its free cells free; numbers of visits are ordinals', async () => {
  const visited = [1, 2, 3, 4, 11, 12, 21].map((visits, index) => ownStep(`part_${index + 1}`, 'skill', 'passed', { visits }));
  const page = await openJob(ownDetail('completed', visited, null));
  assert.deepEqual([ownRow(page).length, ownToggle(page)], [7, null]);
  assert.deepEqual(ownRow(page).map((cell) => cell.children[1]!.textContent), ['done', 'done, 2nd time', 'done, 3rd time', 'done, 4th time', 'done, 11th time', 'done, 12th time', 'done, 21st time']);
  assert.equal(ownRow(page).some((cell) => cell.getAttribute('aria-current') !== null), false);
  widen(page, 1000);
  assert.equal(ownToggle(page)!.textContent, 'Show all 7 steps');
});

test('job client: the name of a step becomes a link when its entry arrives and leads to its latest one; the focus stays on the step, and goes to the button when the step leaves the folded row', async () => {
  const page = await openJob(ownDetail('running_step', PLACED, 2));
  const send = (entries: unknown[]): void => page.streams.at(-1)!.emit('entries', { line: 9, entries });
  assert.equal(page.$('jhead').querySelector('[data-own-jump]'), null);
  assert.equal(page.$('stream').children.length, 0, 'no group before the first entry');
  send([
    { k: '0', t: 'state', from: 'starting', to: 'running_step', it: 0, who: 'factory', ts: '2026-11-01T10:00:00.000Z', code: null, msg: null },
    ownEntry('1', 'like_it', { who: 'you', answer: 'no', error: 'You said No.' }), ownEntry('2', 'under_two_minutes', { who: 'factory', exit_code: 3, error: 'It ended with exit code 3.' }),
  ]);
  send([ownEntry('3', 'like_it', { who: 'you', answer: 'yes' })]);
  assert.deepEqual(ownRow(page).slice(1, -1).map((cell) => [cell.children[0]!.textContent, (cell.children[0] as FakeElement).tagName]), [
    ['Like it', 'A'], ['Score', 'B'], ['Listen', 'B'], ['Under two minutes', 'A'], ['Shorten', 'B'],
  ]);
  ownLink(page, 'Like it')!.click();
  assert.equal(page.document.activeElement, page.$('workflow-entry-3'));
  // A redraw of the Stream leaves the focus on the entry.
  send([ownEntry('4', 'theme')]);
  assert.equal(page.document.activeElement, page.$('workflow-entry-3'));
  // From another screen, and with the group closed, the link opens both.
  page.$('rounds-bar').querySelector('[data-rounds]')!.click();
  tabOf(page, 'mr').click();
  await page.flush();
  assert.deepEqual([shownScreens(page), page.$('stream').querySelector('li.e')], [['scrMr'], null]);
  ownLink(page, 'Under two minutes')!.click();
  assert.deepEqual([shownScreens(page), page.document.activeElement], [['scrStream'], page.$('workflow-entry-2')]);
  // The job's news keeps the focus on the step while the row shows it.
  ownLink(page, 'Like it')!.focus();
  await show(page, ownDetail('running_step', PLACED, 2));
  assert.equal(page.document.activeElement, ownLink(page, 'Like it'));
  const later = PLACED.map((step, index) => (index === 2 ? { ...step, state: 'passed' } : index === 12 ? { ...step, state: 'running', visits: 1 } : step));
  await show(page, ownDetail('running_step', later, 12));
  assert.deepEqual([ownCell(page, 'Like it'), page.document.activeElement], [undefined, ownToggle(page)]);
});

test('job client: a stop that a step caused is an entry of it, and leads there as its latest', async () => {
  const message = 'The step launch has no result. The runner ended while its command ran.';
  const page = await openJob(ownDetail('needs_human', [ownStep('launch', 'command', 'asks')], 0, { error: { code: 'own_command_unknown', message } }));
  page.streams.at(-1)!.emit('entries', { line: 2, entries: [{ k: '1', t: 'state', from: 'running_step', to: 'needs_human', it: 0, who: 'factory', ts: '2026-11-01T10:01:00.000Z', code: 'own_command_unknown', msg: message, stop_code: 'own_command_unknown', stop_kind: 'error' }] });
  ownLink(page, 'Launch')!.click();
  assert.equal(page.document.activeElement, page.$('workflow-entry-1'));
});

test('job client: the group Workflow steps says how many steps are done, also when only the detail changes, and its button names it', async () => {
  const page = await openJob(ownDetail('running_step', PLACED, 2));
  page.streams.at(-1)!.emit('entries', { line: 4, entries: [ownEntry('1', 'theme')] });
  const groups = (): FakeElement => page.$('rounds-bar').querySelector('[data-rounds]')!;
  const onward = PLACED.map((step, index) => (index === 2 ? { ...step, state: 'passed' } : index === 3 ? { ...step, state: 'running' } : step));
  assert.deepEqual([page.$('stream').querySelector('.rname')!.textContent, ownGroup(page), groups().textContent], ['Workflow steps', '2 of 20 steps done', 'Close workflow steps']);
  await show(page, ownDetail('running_step', onward, 3));
  assert.deepEqual([ownGroup(page), groups().textContent], ['3 of 20 steps done', 'Close workflow steps']);
  groups().click();
  assert.equal(groups().textContent, 'Open workflow steps');
  await show(page, ownDetail('running_step', PLACED, 2));
  assert.deepEqual([ownGroup(page), groups().textContent, page.$('stream').querySelector('li.e')], ['2 of 20 steps done', 'Open workflow steps', null]);
});

test('job client: a long completed workflow is folded around its last visited step in the order of the file, and what is hidden is counted', async () => {
  const steps = [...Array.from({ length: 7 }, (_, index) => ownStep(`part_${index + 1}`, 'skill', index === 6 ? 'failed' : 'passed')), ownStep('record', 'skill', 'passed'), ownStep('shorten', 'skill', 'left_out'), ownStep('draw', 'skill', 'left_out')];
  const shown = async (list: OwnStep[]): Promise<string[][]> => ownRow(await openJob(ownDetail('completed', list, null))).map((cell) => (cell.children.length === 0 ? [cell.textContent] : texts(cell)));
  assert.deepEqual(await shown(steps), [['6 earlier'], ['Part 7', 'failed'], ['Record', 'done'], ['Shorten', 'left out'], ['Draw', 'left out']]);
  // It went back, and the last step that it had visited was left out the second time.
  const looped = steps.map((step) => (step.id === 'shorten' ? { ...step, visits: 1 } : step));
  assert.deepEqual((await shown(looped)).map(([name]) => name), ['7 earlier', 'Record', 'Shorten', 'Draw']);
  assert.deepEqual((await shown(steps.map(({ id }) => ownStep(id, 'skill', 'left_out')))).map(([name]) => name), ['Part 1', 'Part 2', 'Part 3', 'Part 4', '6 more']);
  const page = await openJob(ownDetail('completed', steps, null));
  assert.equal(headWord(page), 'Results');
});

test('job client: the head says the step in one sentence and the row what holds it; the message box and the hint keep the reset time, what Resume does and the stop\'s whole words', async () => {
  const cut = { from: 'running_step', step: 'workflow_step', at: '2026-11-01T10:04:00.000Z' };
  const limit = { provider: 'claude', resets_at: new Date(2026, 10, 5, 3, 0).toISOString() };
  const stop = (code: string, message: string): Record<string, unknown> => ({ error: { code, message } });
  const cases: Array<[state: string, step: OwnStep, extra: Record<string, unknown>, sentence: string, note: string, words: RegExp]> = [
    ['running_step', ownStep('score', 'skill', 'running'), {}, 'Score is running', 'running', /^Score is running\.$/],
    ['running_step', ownStep('score', 'skill', 'running', { visits: 3 }), {}, 'Score is running, 3rd time', 'running, 3rd time', /^Score is running, 3rd time\.$/],
    ['paused', ownStep('score', 'skill', 'running'), { paused: cut }, 'Paused at Score', 'paused', /^Paused by you during Score\. Resume goes on; Restart /],
    ['waiting_limit', ownStep('score', 'skill', 'running'), { paused: cut, limit }, 'Waiting for limits at Score', 'waiting for limits', /^Waiting for limits: the Claude usage limit resets at .*03:00.* \(Score\)\. The factory resumes it then/],
    ['waiting_limit', ownStep('score', 'skill', 'running'), { paused: cut, limit: { ...limit, reset_seen: true } }, 'Waiting for limits at Score', 'waiting for limits', /^The Claude usage limit reset during Score; the ticket waits for you\. Resume now goes on/],
    ['waiting_limit', ownStep('score', 'skill', 'running'), { paused: cut, limit: { ...limit, kind: 'login' } }, 'Waiting for limits at Score', 'waiting for limits', /^Waiting for the Claude login to renew \(retry at .*03:00.*, Score\)\. Resume now goes on/],
    ['aborted', ownStep('score', 'skill', 'running'), {}, 'Aborted at Score', 'aborted', /^Aborted by you\. The branch stays/],
    ['needs_human', ownStep('launch', 'command', 'asks'), stop('own_command_unknown', 'The step launch has no result. Check that first.'), 'Decide: Workflow command has no result', 'no result', /^The step launch has no result\. Check that first\./],
    ['needs_human', ownStep('like_it', 'question', 'asks', { visits: 2 }), stop('workflow_question', 'Do you like it?'), 'Answer: a question for you', 'your answer, 2nd time', /./],
    // A step of every kind asks at its used-up edge.
    ...(['skill', 'command', 'question'] as const).map((kind, index): (typeof cases)[number] => ['needs_human', ownStep('listen', kind, 'asks', { visits: 4 - index, capped: true }), stop('workflow_edge_question', AT_CAP),
      'Answer: a question for you', `your answer, ${['4th', '3rd', '2nd'][index]} time`, /^The step listen sent the work back to score 3 times, the most this workflow allows\. Is its result good enough to go on\?/]),
    ['needs_human', ownStep('score', 'command', 'failed', { exit_code: 2 }), stop('own_command_failed', 'The step score failed. It ended with exit code 2.'), 'Decide: Workflow command failed', 'failed, exit code 2', /^The step score failed\. It ended with exit code 2\./],
    // A command that did not write its file: its exit code gives no reason, and the stop does.
    ['needs_human', ownStep('score', 'command', 'failed', { exit_code: 0 }), stop('own_command_failed', 'The step score failed. It did not write report.md.'), 'Decide: Workflow command failed', 'failed', /^The step score failed\. It did not write report\.md\./],
    ['needs_human', ownStep('score', 'skill', 'failed'), stop('own_step_failed', 'The step score failed. No answer. Run sf retry to run it again.'), 'Decide: Workflow step failed', 'failed', /^The step score failed\. No answer\./],
    ['needs_human', ownStep('like_it', 'question', 'failed', { answer: 'no' }), stop('workflow_edge_cap', 'An edge reached its cap.'), 'Decide: Workflow stopped', 'you said No', /./],
    ['needs_human', ownStep('read_notes', 'skill', 'passed'), stop('workflow_state_invalid', 'The state cannot be read.'), 'Decide: Workflow stopped', 'done', /./],
    ['needs_human', ownStep('read_notes', 'skill', 'running'), stop('workflow_auth_refresh_required', 'Sign in to the agent.'), 'Decide: Agent sign-in required', 'stopped', /./],
  ];
  for (const [state, step, extra, sentence, note, words] of cases) {
    const page = await openJob(ownDetail(state, [step], 0, extra));
    const label = `${state} ${step.state}`;
    assert.deepEqual([headWord(page), ownRow(page)[0]!.children[1]!.textContent, ownRow(page)[0]!.getAttribute('aria-current')], [sentence, note, 'step'], label);
    // A stop is told by its card, and a sign-in by what has to be done first.
    const told = state === 'needs_human' ? said(page, 'stop-sentence') ?? said(page, 'stop-parts') ?? '' : page.$('composer-sentence').textContent;
    assert.match(told, new RegExp(words.source.replace(/\\\.\$$/, '\\.')), label);
    assert.match(`${page.$('jhead').querySelector('.sentence')!.getAttribute('title')}.`, words, label);
    assert.doesNotMatch(facts(page)[0]!, /Round/, label);
  }
});

test('job client: the head takes the step from the detail when the list of jobs is not newer, and from the list when it is', async () => {
  const page = await openJob(ownDetail('running_step', PLACED, 2));
  const onward = PLACED.map((step, index) => (index === 2 ? { ...step, state: 'passed' } : index === 3 ? { ...step, state: 'running', visits: 1 } : step));
  await show(page, ownDetail('running_step', onward, 3));
  assert.equal(headWord(page), 'Listen is running');
  const paused = ownDetail('paused', onward, 3, { updated_at: '2026-11-01T10:06:00.000Z', paused: { from: 'running_step', step: 'workflow_step', at: '2026-11-01T10:06:00.000Z' } }).job;
  page.streams.at(-1)!.emit('jobs', { jobs: [paused] });
  await page.flush();
  assert.deepEqual([headWord(page), ownCell(page, 'Listen')!.children[1]!.textContent], ['Paused at Listen', 'paused']);
});

const DONE = [ownStep('read_notes', 'skill', 'passed'), ownStep('compare', 'command', 'passed', { exit_code: 0 })];
const resultPanel = (page: Page): FakeElement => page.$('last-review');
const resultTexts = (page: Page): string[] => texts(resultPanel(page).querySelector('.block')!);
// The row and its detail as the server's two events bring them. The row has the mark once completed.
async function bring(page: Page, shown: Detail): Promise<void> {
  const { own_workflow: mark, ...row } = shown.job as Job & { own_workflow?: unknown };
  page.streams.at(-1)!.emit('jobs', { jobs: [row.state === 'completed' ? { ...row, own_workflow: mark } : row] });
  await show(page, shown);
}

test('job client: a completed workflow of own steps shows its Result above the Stream: how long it took, its last words and the note as plain text; what is absent is left out', async () => {
  const result = 'The second greeting is warmer.\n\n# Not a heading, <b>not bold</b>, https://example.com';
  const note = completedStays('/wt/T-1', 'T-1-demo', 'the worktree has local files or changes');
  const page = await openJob(ownDetail('completed', DONE, null, { own_workflow: { result }, completion_note: note }));
  const panel = resultPanel(page);
  assert.deepEqual([panel.hidden, panel.getAttribute('aria-label'), panel.getAttribute('role'), resultTexts(page)], [false, 'Result', 'region', ['ResultWorkflow completed in 5 min.', result, note]]);
  assert.deepEqual([panel.querySelectorAll('a').length, panel.querySelectorAll('b').length, panel.querySelectorAll('button').length], [0, 0, 0]);
  const order = (page.$('scrStream').all()).map((node) => node.id).filter((id) => ['last-review', 'stream', 'acts'].includes(id));
  assert.deepEqual(order, ['last-review', 'stream', 'acts']);
  for (const [extra, expected] of [
    [{ own_workflow: { result } }, ['ResultWorkflow completed in 5 min.', result]],
    [{ own_workflow: { result: null }, completion_note: note }, ['ResultWorkflow completed in 5 min.', note]],
    [{ own_workflow: { result: null }, completion_note: ' \n ' }, ['ResultWorkflow completed in 5 min.']],
    [{ updated_at: '2026-11-01T12:00:00.000Z' }, ['ResultWorkflow completed in 2 h 0 min.']],
    [{ updated_at: 'soon' }, ['ResultWorkflow completed.']], [{ created_at: 'once' }, ['ResultWorkflow completed.']],
  ] as Array<[Record<string, unknown>, string[]]>) {
    assert.deepEqual(resultTexts(await openJob(ownDetail('completed', DONE, null, extra))), expected, JSON.stringify(extra));
  }
});

test('job client: the Result comes with the end of the workflow while the page is open, follows the detail, and leaves the panel to the last review on another job; no workflow with an Implementer has one', async () => {
  const other = { ...job('completed', { iteration: 0 }), ticket: 'T-2', branch: 'T-2-demo' };
  const running = [DONE[0]!, ownStep('compare', 'command', 'running')];
  const page = await openJob(ownDetail('running_step', running, 1), (path) => (path === 'api/jobs/app/T-2' ? detail(other) : undefined), undefined, [other]);
  const panel = resultPanel(page);
  assert.deepEqual([panel.hidden, panel.getAttribute('aria-label')], [true, 'Last review']);
  // The list of jobs can be first. The panel goes by the detail alone.
  const completed = ownDetail('completed', DONE, null, { own_workflow: { result: 'Both are warm.' } });
  page.streams.at(-1)!.emit('jobs', { jobs: [completed.job, other] });
  await page.flush();
  assert.equal(panel.hidden, true);
  await show(page, completed);
  assert.deepEqual([panel.hidden, resultTexts(page)], [false, ['ResultWorkflow completed in 5 min.', 'Both are warm.']]);
  await show(page, ownDetail('completed', DONE, null, { own_workflow: { result: 'Both are warm.' }, completion_note: 'It stays.' }));
  assert.deepEqual(resultTexts(page), ['ResultWorkflow completed in 5 min.', 'Both are warm.', 'It stays.']);
  page.location.hash = '#app/T-2';
  page.window.dispatch('hashchange');
  await page.flush();
  // At once, before the other job's detail is there, and with it.
  const left = (): unknown[] => [headName(page), panel.hidden, panel.getAttribute('aria-label'), panel.getAttribute('role'), panel.getAttribute('tabindex'), panel.classList.contains('result')];
  assert.deepEqual(left(), ['T-2: Demo', true, 'Last review', null, null, false]);
  await show(page, detail(other));
  assert.deepEqual(left(), ['T-2: Demo', true, 'Last review', null, null, false]);
  assert.deepEqual([actLabels(page), menuLabels(page)], [[], ['Archive…']]);
});

// ---------- The Result of a verified workflow without an Implementer ----------

// One saved visit of a step: its attempt number, its comments, and what else its result has. words says
// whether the visit left last words; lost: the detail has no saved result of it.
interface SavedVisit { step: string; n: number; words?: boolean; comments?: string[]; files?: string[]; command?: boolean; metrics?: Record<string, unknown>; lost?: boolean }
const attemptOf = (n: number): string => `20261101T10${String(n).padStart(2, '0')}00000Z-${String(n).padStart(8, '0')}`;
const visitResult = ({ step, n, comments = [], files, command = false, metrics = {} }: SavedVisit): Record<string, unknown> => ({
  schema_version: 1, step: 'skill', step_id: step, attempt: attemptOf(n), iteration: 0, status: 'pass', reason: null, classic_reason: null, reused_from: null,
  findings: comments.map((text) => ({ severity: 'advice', path: 'notes.md', line: 2, text, source: step })), omissions: [], evidence: [],
  metrics: { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'advisory', ...metrics },
  own: { error: null, ...(command ? { exit_code: 0 } : {}), ...(files === undefined ? {} : { files: files.map((path) => ({ path, bytes: 5 })) }) },
});
// The detail of such a workflow. visits are the latest ones of their steps in the order they ran, and
// older are saved results that the server names no visit for.
function aloneDetail(state: string, visits: SavedVisit[], result: string | null, extra: Record<string, unknown> = {}, older: Array<Record<string, unknown>> = []): Detail {
  const shown = ownDetail(state, visits.map(({ step }) => ownStep(step, 'skill', 'passed')), null, { own_workflow: { result }, ...extra }) as unknown as { own_steps: Record<string, unknown> };
  Object.assign(shown.own_steps, { alone: true, visits: visits.map(({ step, n, words = false }) => ({ step, iteration: 0, attempt: attemptOf(n), said: words })) });
  const latest = Object.fromEntries(visits.filter(({ files, lost }) => files !== undefined && lost !== true).map(({ step, n }) => [step, attemptOf(n)]));
  return Object.assign(shown, { review_results: [...older, ...visits.filter(({ lost }) => lost !== true).map(visitResult)], step_files: { latest } }) as unknown as Detail;
}
const resultHead = (page: Page): string[] => ['.bh', '.bh .light'].map((selector) => resultPanel(page).querySelector(selector)?.textContent ?? '');
const resultComments = (page: Page): Array<Array<string | undefined>> => resultPanel(page).querySelectorAll('li.finding').map((item) => [item.querySelector('.kind')?.textContent, item.querySelector('.sev')?.textContent, item.querySelector('.problem')!.textContent]);
const resultFiles = (page: Page): Array<string | undefined> => resultPanel(page).querySelectorAll('.step-file').map((row) => row.dataset.file);
const alsoLines = (page: Page): string[] => resultPanel(page).querySelectorAll('.also').map((line) => line.textContent);
const row = (page: Page): string[] => texts(page.$('composer-sentence'));
const ARCHIVE_LINE = 'Archive takes it off the Board. The results stay in Stats, under Tickets.';

test('job client: the Result of a workflow without an Implementer is the latest visit with last words, with its own comments and files; an older visit of the step and an answer after it add nothing', async () => {
  const older = visitResult({ step: 'draw', n: 1, comments: ['[change] An old one.', '[change] Another old one.', '[question] And one more?'] });
  const page = await openJob(aloneDetail('completed', [
    { step: 'theme', n: 2, words: true, comments: ['[change] Name it.'] },
    { step: 'draw', n: 3, words: true, comments: ['[follow_up] Draw a second one.', 'A plain remark.'], files: ['sketch.txt'], metrics: { cost_usd: 0.51, seconds: 118 } },
    { step: 'like_it', n: 4 },
  ], 'The second drawing.\n\nIt is lighter.', {}, [older]));
  assert.deepEqual(resultHead(page), ['Result: Drawthe last of 2 steps · 2 comments · $0.51 · 2 min', 'the last of 2 steps · 2 comments · $0.51 · 2 min']);
  assert.deepEqual([resultPanel(page).querySelectorAll('.summary').map((node) => node.textContent), resultComments(page), resultFiles(page), alsoLines(page)], [
    ['The second drawing.\n\nIt is lighter.'], [['Follow-up', undefined, 'Draw a second one.'], [undefined, 'advice', 'A plain remark.']], ['sketch.txt'], ['Theme: 1 comment'],
  ]);
  assert.deepEqual(row(page), ['Read: 3 comments in 2 steps.', ARCHIVE_LINE]);
  assert.doesNotMatch(page.$('job').textContent, /Workflow completed in/u);
  assert.equal(headWord(page), 'Results');
});

test('job client: the facts beside the Result are those of its visit, and what is not known is left out; Codex has its tokens and no dollars', async () => {
  const tokens = { input: 1050, cached_input: 640, output: 150 };
  for (const [visit, facts] of [
    [{}, 'the last of 1 step · no comments'],
    [{ comments: ['One.'], metrics: { seconds: 20 } }, 'the last of 1 step · 1 comment · 20 s'],
    [{ metrics: { executor: 'codex', tokens, cost_usd: 0.4, seconds: 420 } }, 'the last of 1 step · no comments · 7 min · Codex: 1,050 in, 640 cached, 150 out tokens'],
    [{ metrics: { executor: 'codex' } }, 'the last of 1 step · no comments · Codex'],
    // A command gives neither comments nor a cost.
    [{ command: true, metrics: { seconds: 60 } }, 'the last of 1 step · 1 min'],
    // The Board has the words, and the saved result cannot be read any more.
    [{ lost: true }, 'the last of 1 step'],
  ] as Array<[Partial<SavedVisit>, string]>) {
    const page = await openJob(aloneDetail('completed', [{ step: 'draw', n: 1, words: true, ...visit }], 'Drawn.'));
    assert.equal(resultHead(page)[1], facts);
    // Without the saved result there is no comment that can be read.
    assert.deepEqual(row(page), [visit.comments === undefined ? 'Read: no comments.' : 'Read: 1 comment in 1 step.', ARCHIVE_LINE], facts);
  }
});

test('job client: when the latest step left no words the one before it is the Result; every other step with comments has its line in the order of the visits, and together they are the reading count', async () => {
  const words: SavedVisit = { step: 'theme', n: 1, words: true, comments: ['Name it.'] };
  for (const [last, lines, read] of [
    [{ step: 'draw', n: 2, files: ['a.txt'] }, [], 'Read: 1 comment in 1 step.'],
    [{ step: 'draw', n: 2, comments: ['One.', 'Two.'] }, ['Draw: 2 comments'], 'Read: 3 comments in 2 steps.'],
    // The comments of the other visits still count when the saved result of one cannot be read.
    [{ step: 'draw', n: 2, comments: ['One.'], lost: true }, [], 'Read: 1 comment in 1 step.'],
  ] as Array<[SavedVisit, string[], string]>) {
    const page = await openJob(aloneDetail('completed', [words, last], 'A theme.'));
    assert.deepEqual([resultHead(page)[1], resultComments(page).length, resultFiles(page), alsoLines(page), row(page)], ['the last of 1 step · 1 comment', 1, [], lines, [read, ARCHIVE_LINE]], JSON.stringify(last));
  }
  // So do those behind a line when the result of the shown visit is the one that cannot be read.
  const gone = await openJob(aloneDetail('completed', [words, { step: 'draw', n: 2, words: true, comments: ['One.'], lost: true }], 'Drawn.'));
  assert.deepEqual([resultHead(gone)[1], resultComments(gone).length, alsoLines(gone), row(gone)], ['the last of 2 steps', 0, ['Theme: 1 comment'], ['Read: 1 comment in 1 step.', ARCHIVE_LINE]]);
  const three: SavedVisit[] = [{ step: 'usability', n: 1, words: true, comments: ['A.', 'B.', 'C.'] }, { step: 'structure', n: 2, words: true, comments: ['D.', 'E.'] }, { step: 'tone', n: 3, comments: ['F.'] }];
  const page = await openJob(aloneDetail('completed', three, 'It holds.'));
  assert.deepEqual([resultHead(page)[0], resultComments(page).length, alsoLines(page), row(page)[0]], ['Result: Structurethe last of 2 steps · 2 comments', 2, ['Usability: 3 comments', 'Tone: 1 comment'], 'Read: 6 comments in 3 steps.']);
  // No step said anything: the card has a line for each step with comments, and then the note.
  const note = completedStays('/wt/T-1', 'T-1-demo', 'the worktree has local files or changes');
  const silent = await openJob(aloneDetail('completed', [{ step: 'usability', n: 1, comments: ['A.'] }, { step: 'structure', n: 2 }, { step: 'tone', n: 3, comments: ['B.', 'C.'] }], null, { completion_note: note }));
  assert.deepEqual([resultTexts(silent), row(silent)[0]], [['Result', 'Usability: 1 comment', 'Tone: 2 comments', note], 'Read: 3 comments in 2 steps.']);
  assert.equal(silent.$('job-scroll').scrollTop, 0);
});

test('job client: the row of a finished workflow says what there is to read and what Archive does; Archive asks first, its outcome says where the results are, and no page of them opens by itself', async () => {
  const visits = [{ step: 'usability', n: 1, words: true, comments: ['A.', 'B.', 'C.'] }, { step: 'structure', n: 2, words: true, comments: ['D.', 'E.'] }];
  const page = await openJob(aloneDetail('completed', visits, 'It holds.'));
  assert.deepEqual([row(page), actButtons(page), page.$('composer').classList.contains('done-row'), page.$('msg').hidden], [['Read: 5 comments in 2 steps.', ARCHIVE_LINE], [['Archive…', 'btn primary']], true, true]);
  assert.deepEqual(menuLabels(page), ['Archive…']);
  page.$('archive-button').click();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, posts(page, 'archive').length], [false, 0]);
  page.$('confirm-ok').click();
  await page.flush();
  assert.equal(posts(page, 'archive').length, 1);
  posts(page, 'archive')[0]!.respond(200, { ok: true, result: { branch: 'T-1-demo', completed: true, archived: 'jobs/app/T-1.20261101T110000Z' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, "Archived the ticket's record in jobs/app/T-1.20261101T110000Z. Its results stay in Stats, under Tickets.");
  assert.equal(page.location.hash.startsWith('#archive/'), false);
  // A job in any other state has its own row.
  const running = await openJob(aloneDetail('running_step', visits, null));
  assert.deepEqual([running.$('composer').classList.contains('done-row'), /Read:/u.test(running.$('composer').textContent)], [false, false]);
});

test('job client: a finished workflow has its planning chat in Job ▾, whose editor saves, and nothing of it at the lower edge; without the mark of a verified workflow it stays below the Stream', async () => {
  const planner = { owner: 'chatgpt', chat: 'https://chatgpt.com/c/abc', discuss: null };
  const visits = [{ step: 'usability', n: 1, words: true, comments: ['A.'] }];
  const page = await openJob(aloneDetail('running_step', visits, null, { planner }));
  assert.deepEqual([page.$('planner').hidden, menuLabels(page).includes('Planning chat link…')], [false, false]);
  await show(page, aloneDetail('completed', visits, 'It holds.', { planner }));
  assert.deepEqual([page.$('planner').hidden, page.$('planner').children.length, row(page), actLabels(page)], [true, 0, ['Read: 1 comment in 1 step.', ARCHIVE_LINE], ['Archive…']]);
  assert.deepEqual([menuLabels(page), links(jobMenu(page)).map(([text, href]) => [text, href])], [['Archive…', 'Open the planning chat ↗', 'Planning chat link…'], [['Open the planning chat ↗', 'https://chatgpt.com/c/abc']]]);
  openEditor(page);
  assert.deepEqual([page.document.activeElement, page.$('job-chat-input').value], [page.$('job-chat-input'), 'https://chatgpt.com/c/abc']);
  page.$('job-chat-input').value = 'https://chatgpt.com/c/ok';
  chatEditor(page)!.querySelector('[data-act="chat-save"]')!.click();
  await page.flush();
  assert.deepEqual(posted(page), [['api/tickets/app/T-1/chat', { url: 'https://chatgpt.com/c/ok' }]]);
  page.requests.find((request) => request.method === 'POST')!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-1', planning_chat: 'https://chatgpt.com/c/ok' } });
  await page.flush();
  assert.deepEqual([links(jobMenu(page)).map(([, href]) => href), page.$('planner').hidden], [['https://chatgpt.com/c/ok'], true]);
  const unverified = await openJob(ownDetail('completed', DONE, null, { own_workflow: { result: 'Both are warm.' }, planner }));
  assert.deepEqual([unverified.$('planner').hidden, unverified.$('planner').querySelector('#job-chat-input') !== null, menuLabels(unverified)], [false, true, ['Archive…']]);
});

const noTabs = (page: Page): unknown[] => [tabs(page).length, page.$('jhead').querySelector('[role="tablist"]'), shownScreens(page), page.location.hash];
const NO_TABS = [0, null, ['scrStream'], '#app/T-1'];

test('job client: a verified workflow without an Implementer has no tabs in any state, and its tab keys do nothing; at its root, or with every step off, it has no steps to show or to count', async () => {
  const running = [ownStep('theme', 'skill', 'passed'), ownStep('draw', 'skill', 'running')];
  const paused = { paused: { from: 'running_step', step: 'workflow_step', at: '2026-11-01T10:04:00.000Z' } };
  const stopped = { error: { code: 'own_command_failed', message: 'It stopped.' } };
  const entries = [{ k: '0', ts: '2026-11-01T10:00:00.000Z', it: 0, who: 'factory', t: 'note', text: 'The workflow begins.' }];
  for (const [state, extra] of [['running_step', {}], ['paused', paused], ['needs_human', stopped], ['completed', {}]] as Array<[string, Record<string, unknown>]>) {
    for (const steps of [running, []]) {
      const current = steps.length === 0 || state === 'completed' ? null : 1;
      const shown = ownDetail(state, steps, current, extra) as unknown as { own_steps: Record<string, unknown> };
      Object.assign(shown.own_steps, { alone: true, visits: [] });
      const page = await openJob(shown as unknown as Detail, (path) => (/\/stream\?from=0$/u.test(path) ? { entries, next: 1, end: true } : undefined));
      const what = `${state} with ${steps.length} steps`;
      assert.deepEqual(noTabs(page), NO_TABS, what);
      const reads = page.requests.length;
      page.key('c');
      page.key('m');
      await page.flush();
      assert.deepEqual([noTabs(page), page.pushed.length, page.requests.length], [NO_TABS, 0, reads], what);
      const groups = page.$('stream').querySelectorAll('.rname').map((node) => node.textContent);
      if (steps.length === 0) {
        assert.deepEqual([page.document.getElementById('job-own-steps'), page.$('jhead').querySelector('.strip'), facts(page).filter((fact) => /Round|step/u.test(fact)), page.$('stream').querySelector('.rsum')?.textContent ?? ''], [null, null, [], ''], what);
        assert.doesNotMatch(page.$('job').textContent, /\d+ of \d+ steps/u, what);
      } else {
        assert.deepEqual([ownRow(page).length, ownGroup(page)], [2, '1 of 2 steps done'], what);
      }
      assert.deepEqual(groups, ['Workflow steps'], what);
    }
  }
});

test('job client: without the mark of a verified workflow a finished one keeps the ordinary page: its tabs, its Result with the time it took and the notice on its merge request address; so does a workflow with a reader before Implement', async () => {
  const page = await openJob(ownDetail('completed', DONE, null, { own_workflow: { result: 'Both are warm.' } }), undefined, undefined, [], '/mr');
  assert.deepEqual([tabs(page).map((tab) => tab.dataset.goto), shownScreens(page), page.location.hash, page.$('scrMr').querySelector('.mr-none b')!.textContent], [['stream', 'changes', 'mr'], ['scrMr'], '#app/T-1/mr', 'No merge request']);
  tabOf(page, 'stream').click();
  assert.deepEqual([resultTexts(page), row(page), page.$('composer').classList.contains('done-row')], [['ResultWorkflow completed in 5 min.', 'Both are warm.'], ['Workflow completed.'], false]);
  // A checkpoint that cannot be read gives no steps at all.
  const bare = await openJob(detail(job('completed', { iteration: 0, own_workflow: { result: null } })));
  assert.deepEqual([tabs(bare).length, resultTexts(bare)], [3, ['ResultWorkflow completed in 5 min.']]);
  const reader = await openJob(ownDetail('running_step', [ownStep('read_notes', 'skill', 'running')], 0), (path) => (path.endsWith('/changes') ? { base: { ref: 'main', commit: null }, iterations: [] } : undefined), undefined, [], '/changes');
  assert.deepEqual([tabs(reader).map((tab) => tab.dataset.goto), shownScreens(reader)], [['stream', 'changes', 'mr'], ['scrChanges']]);
  reader.key('m');
  assert.deepEqual([shownScreens(reader), reader.location.hash], [['scrMr'], '#app/T-1/mr']);
});

test('job client: an old address of a tab of a workflow without an Implementer leads to its one view in the same entry of the history once the detail is there, and the read of the tab that still runs shows nothing', async () => {
  for (const [screen, read] of [['/changes', 'changes'], ['/mr', 'mr-view']] as const) {
    // The Board's row has no mark yet, so the tab opens first; for the merge request the job says that it has one.
    const shown = aloneDetail('running_step', [{ step: 'theme', n: 1, words: true }], null);
    const before = detail(shown.job, { mr: true, iterations: [iteration(1)] });
    const page = await openJob(before, undefined, undefined, [], screen);
    assert.deepEqual([shownScreens(page), page.location.hash, tabs(page).length], [[screen === '/mr' ? 'scrMr' : 'scrChanges'], `#app/T-1${screen}`, 3]);
    const pending = page.requests.filter((request) => request.method === 'GET' && request.path.includes(`/${read}`)).at(-1);
    assert.notEqual(pending, undefined, `the tab ${read} is being read`);
    await show(page, shown);
    assert.deepEqual([noTabs(page), page.pushed], [NO_TABS, []], screen);
    assert.deepEqual([page.$('scrChanges').children.length, page.$('scrMr').children.length], [0, 0]);
    pending!.respond(200, read === 'changes' ? { base: { ref: 'main', commit: null }, iterations: [{ number: 1, commit: null, files: [] }] } : { title: 'An old title', body: 'An old text' });
    await page.flush();
    assert.deepEqual([noTabs(page), page.$('scrChanges').textContent, page.$('scrMr').textContent], [NO_TABS, '', ''], screen);
    // The address typed again while the page is open.
    page.location.hash = `#app/T-1${screen}`;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([noTabs(page), page.pushed], [NO_TABS, []], screen);
  }
});

test('job client: the actions of a workflow of own steps stand below the Stream in their order, the first one that is not dangerous as the main one and Abort last; at a stop its choices are in the card and the row has those of the Job menu, which keeps its own', async () => {
  const page = await openJob(ownDetail('running_step', PLACED, 2));
  const place = [ownStep('launch', 'command', 'running')];
  const cut = { paused: CUT_STEP };
  const stop = (code: string, message = 'It stopped.'): Record<string, unknown> => ({ error: { code, message } });
  const [stopIt, abort] = [['Stop…', 'btn danger'], ['Abort…', 'btn danger']];
  for (const [state, steps, extra, acts, menu, inCard = []] of [
    ['starting', undefined, {}, [['Pause', 'btn primary'], stopIt], ['Stop…']],
    ['running_step', place, {}, [['Pause', 'btn primary'], stopIt], ['Pause', 'Stop…']],
    ['paused', place, cut, [['Resume', 'btn primary'], ['Restart…', 'btn'], stopIt], ['Resume', 'Restart…', 'Stop…']],
    ['waiting_limit', place, { ...cut, limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' } }, [['Resume now', 'btn primary'], stopIt], ['Resume now', 'Stop…']],
    ['needs_human', place, stop('own_command_failed'), [abort], ['Abort…'], [['Retry', 'btn primary']]],
    ['needs_human', place, stop('workflow_edge_cap'), [['Restart…', 'btn primary'], abort], ['Restart…', 'Abort…']],
    ['needs_human', place, stop('workflow_edge_question', AT_CAP), [['Restart…', 'btn'], abort], ['Restart…', 'Abort…'], [['Yes', 'btn primary'], ['No', 'btn']]],
    ['needs_human', place, stop('own_command_unknown', NO_RESULT), [abort], ['Abort…'], [['Retry', 'btn primary'], ['It passed', 'btn'], ['It failed', 'btn']]],
    ['completed', undefined, {}, [['Archive…', 'btn primary']], ['Archive…']],
    ['aborted', place, {}, [['Restart…', 'btn primary'], ['Archive…', 'btn']], ['Restart…', 'Archive…']],
  ] as Array<[string, OwnStep[] | undefined, Record<string, unknown>, string[][], string[], string[][]?]>) {
    const what = `${state} ${JSON.stringify(extra)}`;
    await bring(page, ownDetail(state, steps ?? DONE, steps === undefined ? null : 0, extra));
    assert.deepEqual([actButtons(page), menuLabels(page), choiceButtons(page)], [acts, menu, inCard], what);
    // Beside the menu there is no second Resume, and the box is open only where an answer can have words.
    assert.deepEqual([page.$('jhead').querySelector('.tools')!.querySelector('.btn.primary'), page.$('msg').hidden], [null, !/own_command_unknown|workflow_edge_question/.test(what)], what);
    assert.doesNotMatch(page.$('composer-sentence').textContent, /The message box is hidden/, what);
    // Pause is offered before it can be used, with the server's reason.
    const pause = page.document.getElementById('pause-button');
    assert.deepEqual([pause?.disabled, pause?.getAttribute('title') ?? null], state === 'starting' ? [true, 'only while the Implementer works or the reviewers review.'] : [pause === null ? undefined : false, null], what);
  }
});

test('job client: a line beside Pause says what Pause does to a skill and to a command, and belongs to the button; a step that is not known, a question and another state have none', async () => {
  const page = await openJob(ownDetail('running_step', [ownStep('read_notes', 'skill', 'running')], 0));
  const lines = (): Array<string | null | undefined> => [page.document.getElementById('pause-button')?.getAttribute('aria-describedby'), page.document.getElementById('pause-note')?.textContent];
  assert.deepEqual([lines(), texts(page.$('acts'))], [['pause-note', 'Pause stops the step; Resume runs it again.'], ['Pause', 'Pause stops the step; Resume runs it again.', 'Stop…']]);
  await bring(page, ownDetail('running_step', [ownStep('launch', 'command', 'running')], 0));
  assert.deepEqual(lines(), ['pause-note', 'Pause cuts off a running command. Resume then starts it or asks you how to go on.']);
  for (const shown of [ownDetail('running_step', [ownStep('go', 'question', 'running')], 0), ownDetail('running_step', DONE, null), ownDetail('starting', DONE, null)]) {
    await bring(page, shown);
    assert.deepEqual([lines(), actLabels(page)], [[null, undefined], ['Pause', 'Stop…']], shown.job.state);
  }
});

test('job client: the buttons below the Stream take the ways of the Job menu: Stop…, Restart… and Archive… ask first, Pause, Resume and Retry go at once, and from another device they ask for the ticket', async () => {
  const place = [ownStep('launch', 'command', 'running')];
  const page = await openJob(ownDetail('running_step', place, 0));
  const press = async (id: string): Promise<void> => {
    page.$(id).click();
    await page.flush();
  };
  const question = (): string[] => [page.$('confirm-title').textContent, page.$('confirm-ok').textContent];
  await press('abort-button');
  assert.deepEqual([question(), posted(page)], [['Stop app/T-1?', 'Stop, keep the worktree'], []]);
  await press('confirm-cancel');
  // One request; the button waits for its answer.
  await press('pause-button');
  assert.deepEqual([posted(page), page.$('pause-button').disabled], [[['api/jobs/app/T-1/pause', {}]], true]);
  posts(page, 'pause')[0]!.respond(200, { ok: true, result: { state: 'paused', step: 'workflow_step', iteration: 0, branch: 'T-1-demo' } });
  await page.flush();
  await bring(page, ownDetail('paused', place, 0, { paused: CUT_STEP }));
  await press('restart-button');
  assert.deepEqual(question(), ['Restart app/T-1?', 'Restart']);
  await press('confirm-cancel');
  await press('resume-button');
  assert.deepEqual(posted(page).at(-1), ['api/jobs/app/T-1/resume', {}]);
  posts(page, 'resume')[0]!.respond(200, { ok: true, result: { state: 'running_step', step: 'workflow_step', iteration: 0, branch: 'T-1-demo', task_changed: false } });
  await page.flush();
  await bring(page, ownDetail('completed', DONE, null));
  await press('archive-button');
  assert.deepEqual([question(), posted(page).length], [['Archive app/T-1?', 'Archive'], 2]);
  await press('confirm-ok');
  assert.deepEqual(posted(page).at(-1), ['api/jobs/app/T-1/archive', {}]);

  const failed = ownDetail('needs_human', place, 0, { error: { code: 'own_command_failed', message: 'The step launch failed.' } });
  const remote = await openJob({ ...failed, confirm_actions: ['retry'] } as Detail);
  remote.streams.at(-1)!.emit('jobs', { jobs: [failed.job], remote: true });
  await remote.flush();
  remote.$('retry-button').click();
  await remote.flush();
  assert.deepEqual([remote.$('remote-confirm').hidden, posted(remote)], [false, []]);
});

// ---------- Rounds and waiting ----------

// An hour of the local day that lies the number of days before today, and as the page writes that day.
const hourOf = (hour: number, minute = 0, daysAgo = 0): string => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute).toISOString();
};
const dayOf = (iso: string): string => {
  const date = new Date(iso);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
};
type CountedRound = RoundCauses['rounds'][number];
type CountedStop = RoundCauses['stops'][number];
const roundsOf = (...rounds: Array<[cause: CountedRound['cause'], note?: CountedRound['note'], usd?: number | null, complete?: boolean]>): CountedRound[] =>
  rounds.map(([cause, note = null, usd = 1, complete = true], index) => ({ number: index + 1, cause, note, usd, complete }));
const stopOf = (at: string, until: string | null, code: CountedStop['code'] = 'review_churn', message: string | null = null): CountedStop => ({ code, message, at, until });
const causesOf = (extra: Partial<RoundCauses>): RoundCauses => ({ rounds: [], before: null, outside: null, stops: [], ...extra });
const withCauses = (extra: Partial<RoundCauses>, row: Job = job('needs_human', { iteration: 2 })): Detail => detail(row, { round_causes: causesOf(extra) } as Partial<Omit<Detail, 'job'>>);
const causesLine = (page: Page): string => page.$('round-causes-title').textContent;
const causesRows = (page: Page): string[][] => page.$('round-causes-body').querySelectorAll('tr').map(texts);
const causesStops = (page: Page): string[] => page.$('round-causes-body').querySelectorAll('li').map((item) => item.textContent);
const causesNotes = (page: Page): string[] => page.$('round-causes-body').querySelectorAll('p').map((note) => note.textContent);
const CODEX_NOTE = 'What Codex did has no price and is not in it.';
const COUNT_NOTE = 'Counted here are published rounds and stops because of a problem. The bar above the Stream counts the rounds that it shows and every wait.';

test('job client: Rounds stands closed in the row above the Stream, after Reviews and before the switches; its line has the numbers, the causes with the greatest first and the waits; the table and the stops say each one', async () => {
  const page = await openJob(withCauses({
    rounds: roundsOf(['first', null, 2.5], ['message'], ['review', null, 3, false], ['unknown', null, null, false], ['review', 'answer'], ['unknown'], ['tests'], ['other', 'guard'], ['tests', 'answer'], ['unknown'], ['other', 'conflict'], ['other', 'checks'], ['other']),
    before: { usd: 0.2, complete: true }, outside: { usd: 0.4, complete: false },
    stops: [stopOf(hourOf(8), hourOf(8, 12), 'review_failed'), stopOf(hourOf(10), hourOf(12, 30)), stopOf(hourOf(17), null, 'session_failed')],
  }));
  // The warning about the cost stands above the row.
  const idsIn = (node: FakeElement): string[] => (node.children as FakeElement[]).map((child) => child.id);
  const screen = idsIn(page.$('job-scroll'));
  const row = page.$('streamwrap').children[0] as FakeElement;
  assert.equal(screen[screen.indexOf('streamwrap') - 1], 'job-unusual');
  assert.deepEqual([idsIn(row), page.$('streamwrap').children[1] === page.$('stream')], [['review-results', 'round-causes', 'rounds-bar'], true]);
  assert.deepEqual([page.$('round-causes').hidden, page.$('round-causes').open], [false, false]);
  assert.equal(causesLine(page), 'Rounds (13), 3 stops · 4 other, 2 from review findings, 2 from failed tests, 1 from your message, 3 not known · waited 2 h 42 min, waiting since 17:00');
  assert.deepEqual(causesRows(page), [
    ['Round', 'Began with', 'Cost'], ['Workflow steps outside the rounds', '$0.20'],
    ['1', 'First implementation', '$2.50'], ['2', 'Your message', '$1.00'], ['3', 'Review findings', 'at least $3.00'], ['4', 'Not known', 'not known'], ['5', 'Review findings · after your answer', '$1.00'],
    ['6', 'Not known', '$1.00'], ['7', 'Failed tests', '$1.00'], ['8', 'Other · guard', '$1.00'], ['9', 'Failed tests · after your answer', '$1.00'], ['10', 'Not known', '$1.00'],
    ['11', 'Other · conflict', '$1.00'], ['12', 'Other · checks', '$1.00'], ['13', 'Other', '$1.00'],
    ['Everything else outside the rounds', 'at least $0.40'],
  ]);
  assert.deepEqual(causesStops(page), ["Claude's review could not run 08:00, waited 12 min", 'Fixes keep making findings 10:00, waited 2 h 30 min', 'Implementer session failed waiting since 17:00']);
  assert.deepEqual(causesNotes(page), [CODEX_NOTE, COUNT_NOTE]);
  assert.equal((page.$('round-causes-body').children as FakeElement[]).at(-1)!.textContent, COUNT_NOTE);
});

test('job client: the line of a job that is out of the usual comes, changes and goes with the details of one run, whether the part Rounds and waiting is there or not; another job has none of it', async () => {
  const [first, second] = ['Out of the usual for its size: $64.10 so far (usual $19.00)', 'Out of the usual for its size: $64.10 so far (usual $19.00) · 1 your message'];
  const rounds = { rounds: roundsOf(['first'], ['message']) };
  for (const made of [(row: Job) => withCauses(rounds, row), (row: Job) => detail(row)]) {
    const other = { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
    const shown = (extra: Record<string, unknown> = {}): Detail => made(job('working', { iteration: 2, ...extra }));
    const page = await openJob(shown(), () => undefined, undefined, [other]);
    const line = (): [boolean, string] => [page.$('job-unusual').hidden, page.$('job-unusual').textContent];
    const part = [page.$('round-causes').hidden, causesLine(page), causesRows(page)];
    assert.deepEqual(line(), [true, '']);
    for (const [unusual, expected] of [[first, [false, first]], [second, [false, second]], [undefined, [true, '']], [first, [false, first]]] as const) {
      await show(page, shown(unusual === undefined ? {} : { unusual }));
      assert.deepEqual(line(), expected);
      assert.deepEqual([page.$('round-causes').hidden, causesLine(page), causesRows(page)], part);
    }
    // Nothing of it stands there until the other job's own detail comes.
    await goTo(page, '#app/T-2');
    assert.deepEqual(line(), [true, '']);
  }
});

test('job client: the line of Rounds and waiting for few rounds, no stops, an open stop alone and an open one of another day; a detail without the field has no such part', async () => {
  const yesterday = hourOf(17, 0, 1);
  const page = await openJob(detail(job('working')));
  assert.equal(page.$('round-causes').hidden, true);
  for (const [extra, line] of [
    [{ rounds: roundsOf(['first']) }, '(1), no stops'],
    [{ rounds: roundsOf(['first'], ['review'], ['review'], ['message'], ['other'], ['review'], ['review']), stops: [stopOf(hourOf(8), hourOf(12)), stopOf(hourOf(12), hourOf(17)), stopOf(hourOf(18), hourOf(20, 30))] }, '(7), 3 stops · 4 from review findings, 1 from your message, 1 other · waited 11 h 30 min'],
    [{ rounds: roundsOf(['first'], ['review']), stops: [stopOf(hourOf(10), hourOf(12, 30)), stopOf(hourOf(17), null)] }, '(2), 2 stops · 1 from review findings · waited 2 h 30 min, waiting since 17:00'],
    [{ rounds: roundsOf(['first']), stops: [stopOf(hourOf(17), null)] }, '(1), 1 stop · waiting since 17:00'],
    [{ rounds: roundsOf(['first']), stops: [stopOf(yesterday, null)] }, `(1), 1 stop · waiting since ${dayOf(yesterday)} 17:00`],
    [{ rounds: roundsOf(['first']), stops: [stopOf(hourOf(10), hourOf(10, 10)), stopOf(hourOf(10, 10), hourOf(10, 30))] }, '(1), 2 stops · waited 30 min'],
    // The sum is that of the exact times, not of the shown minutes.
    [{ stops: [1, 2, 3].map((minute) => stopOf(hourOf(10, minute), new Date(Date.parse(hourOf(10, minute)) + 20_000).toISOString())) }, '(0), 3 stops · waited 1 min'],
    [{ stops: [stopOf(hourOf(10), hourOf(10, 12))] }, '(0), 1 stop · waited 12 min'],
  ] as Array<[Partial<RoundCauses>, string]>) {
    await show(page, withCauses(extra));
    assert.deepEqual([causesLine(page), page.$('round-causes').hidden], [`Rounds ${line}`, false]);
  }
  await show(page, withCauses({ stops: [stopOf(yesterday, null)] }));
  assert.match(causesStops(page)[0]!, new RegExp(` waiting since ${dayOf(yesterday)} 17:00$`, 'u'));
  await show(page, detail(job('working')));
  assert.equal(page.$('round-causes').hidden, true);
});

test('job client: Rounds and waiting without a round is the list of the stops alone; a workflow of own steps has the cost of its steps', async () => {
  const stopped = [stopOf(hourOf(10), hourOf(10, 12), 'own_step_failed')];
  const page = await openJob(withCauses({ stops: stopped }, job('needs_human', { iteration: 0 })));
  assert.deepEqual([causesLine(page), causesRows(page), causesStops(page), causesNotes(page)], ['Rounds (0), 1 stop · waited 12 min', [], ['Workflow step failed 10:00, waited 12 min'], [COUNT_NOTE]]);
  const own = ownDetail('completed', [ownStep('read_notes', 'skill', 'done')], null);
  const steps = await openJob({ ...own, round_causes: causesOf({ before: { usd: 0.2, complete: true }, stops: stopped }) } as Detail);
  assert.deepEqual([causesLine(steps), causesRows(steps)], ['Rounds (0), 1 stop · waited 12 min', [['Round', 'Began with', 'Cost'], ['Workflow steps outside the rounds', '$0.20']]]);
  assert.deepEqual(causesNotes(steps), [CODEX_NOTE, COUNT_NOTE]);
});

test('job client: two stops of one code, of the Claude review and of a reader, have each its own reason in Rounds and waiting', async () => {
  const page = await openJob(withCauses({ stops: [stopOf(hourOf(8), hourOf(9), 'review_failed', 'The review ended with exit code 1.'), stopOf(hourOf(10), hourOf(11), 'review_failed', ownStepFailed('check_tone', 'It gave no answer.'))] }));
  assert.deepEqual(page.$('round-causes-body').querySelectorAll('.rc-reason').map((node) => node.textContent), ["Claude's review could not run", 'Check tone could not run']);
});

test('job client: Rounds and waiting counts published rounds and problems, the bar above the Stream the rounds it shows and every wait, and the opened part says so', async () => {
  const entry = (k: string, it: number, extra: Record<string, unknown>) => ({ k, ts: `2026-11-01T10:${k.padStart(2, '0')}:00.000Z`, it, who: 'factory', ...extra });
  const says = (k: string, it: number, text: string) => entry(k, it, { who: 'you', t: 'user', text, task_changed: false });
  const changed = (k: string, it: number) => entry(k, it, { t: 'changes', files: 1, paths: ['a.ts'] });
  const halt = (k: string, it: number, code: string) => entry(k, it, { t: 'state', from: 'working', to: 'needs_human', code, msg: null, stop_code: code, stop_kind: 'decision' });
  const entries = [
    entry('1', 1, { t: 'prompt', kind: 'implement', text: '/implement', first: '/implement', task_changed: false }), changed('2', 1), halt('3', 1, 'implementer_question'), says('4', 2, 'Blue.'), changed('5', 2),
    halt('6', 2, 'workflow_question'), says('7', 3, 'Bigger.'),
  ];
  const page = await openJob(withCauses({ rounds: roundsOf(['first'], ['message']), stops: [stopOf(hourOf(10), hourOf(10, 12), 'implementer_question')] }, job('working', { iteration: 2 })), (path) => (/\/stream\?from=0$/.test(path) ? { entries, next: entries.length, end: true } : undefined));
  assert.equal(causesLine(page), 'Rounds (2), 1 stop · 1 from your message · waited 12 min');
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '3 rounds · 2 stops · 2 messages to the ticket');
  assert.equal(causesNotes(page).at(-1), COUNT_NOTE);
});

test('job client: Reviews of a finished workflow without an Implementer stands in its opened steps and is hidden with them; an ordinary job has it in the row above the Stream again, also after a redraw, and the reader\'s fold stays', async () => {
  const other = { ...job('working', { iteration: 1 }), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' };
  const visits: SavedVisit[] = [{ step: 'theme', n: 1, comments: ['[change] Name it.'] }, { step: 'draw', n: 2, words: true }];
  const finished = aloneDetail('completed', visits, 'Drawn.');
  const entries = [ownEntry('0', 'theme', { attempt: attemptOf(1), comments: 1 }), ownEntry('1', 'draw', { attempt: attemptOf(2), summary: 'Drawn.' })];
  const page = await openJob(finished, (path) => (path === 'api/jobs/app/T-1/stream?from=0' ? { entries, next: 2, end: true } : undefined), undefined, [other]);
  const panel = page.$('review-results');
  const group = (): FakeElement => page.$('stream').querySelector('li.round')!;
  const where = (): [boolean, boolean] => [group().contains(panel), panel.classList.contains('folded')];
  const row = page.$('streamwrap').children[0] as FakeElement;
  const inRow = (): string[] => (row.children as FakeElement[]).map((node) => node.id);
  const fold = (): void => group().querySelector('.rhead')!.click();
  assert.deepEqual([where(), page.$('review-results-title').textContent], [[false, true], 'Reviews (2)']);
  fold();
  assert.deepEqual([where(), inRow()], [[true, false], ['round-causes', 'rounds-bar']]);
  fold();
  assert.deepEqual([where(), inRow()], [[false, true], ['review-results', 'round-causes', 'rounds-bar']]);
  fold();
  const ordinary = (files: number): Detail => Object.assign(detail({ ...other, files }), { review_results: [visitResult({ step: 'theme', n: 3 })] }) as Detail;
  await goTo(page, '#app/T-2', ordinary(1));
  assert.deepEqual([inRow(), panel.classList.contains('folded'), panel.hidden, panel.open === true, page.$('review-results-title').textContent], [['review-results', 'round-causes', 'rounds-bar'], false, false, false, 'Reviews (1)']);
  panel.open = true;
  await show(page, ordinary(2));
  page.streams.at(-1)!.emit('entries', { line: 0, entries: [{ k: '0', ts: '2026-11-01T10:06:00.000Z', it: 1, who: 'implementer', t: 'text', text: 'Working.' }] });
  assert.deepEqual([inRow(), panel.open], [['review-results', 'round-causes', 'rounds-bar'], true]);
});

test('job client: a new round changes the line and the table of Rounds and waiting and leaves it open or closed as it was; the same detail draws nothing; another job and another run begin closed, and a late detail of the run before changes nothing', async () => {
  const one = withCauses({ rounds: roundsOf(['first']) });
  const page = await openJob(one, () => undefined, undefined, [{ ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' }]);
  const panel = page.$('round-causes');
  panel.open = true;
  const table = page.$('round-causes-body').children[0];
  await show(page, one);
  assert.equal(page.$('round-causes-body').children[0] === table, true);
  const two = withCauses({ rounds: roundsOf(['first'], ['tests']) });
  await show(page, two);
  assert.deepEqual([panel.open, causesLine(page), causesRows(page).length], [true, 'Rounds (2), no stops · 1 from failed tests', 3]);
  panel.open = false;
  await show(page, one);
  assert.deepEqual([panel.open, causesRows(page).length], [false, 2]);

  // Another run of the ticket, then a detail of the first run that comes late.
  panel.open = true;
  const rerun = withCauses({ rounds: roundsOf(['first'], ['message']) }, job('working', { iteration: 2, created_at: '2026-11-02T10:00:00.000Z' }));
  await show(page, rerun);
  assert.deepEqual([panel.open, causesLine(page)], [false, 'Rounds (2), no stops · 1 from your message']);
  panel.open = true;
  await show(page, two);
  assert.deepEqual([panel.open, causesLine(page)], [true, 'Rounds (2), no stops · 1 from your message']);

  // Another job: nothing of the one before stands there until its own detail comes, and it begins closed.
  const other = withCauses({ rounds: roundsOf(['first']) }, { ...job('working'), ticket: 'T-2', branch: 'T-2-demo', title: 'Other' });
  await goTo(page, '#app/T-2');
  assert.equal(panel.hidden, true);
  await goTo(page, '#app/T-2', other);
  assert.deepEqual([panel.hidden, panel.open, causesLine(page)], [false, false, 'Rounds (1), no stops']);
});
