// Behaviour of the job page's Stream in static/job-screens.js and static/job-page.js (SF-078), run
// under node:vm against the fake page of test/support/fake-dom.ts: SF-082's entries read page by
// page from api/jobs/<ws>/<ticket>/stream, then live from the stream's entries events (a reconnect
// resumes at the next line, an entry is never shown twice, a tool_result joins its tool by id),
// each entry type as the prototype's entryHtml draws it, the separators, the keys j, k, G and
// Enter, the toggles, the path links to Changes, the implement prompt's Task; the stop block of
// every needs_human code (its label, sentence and what it shows inline) and the composer: its
// actions per state, its inline confirmations, the posts and their bodies, Ctrl+Enter, Escape,
// Refresh state and the reasons of disabled buttons. A stopped job has its choices, its words and its
// outcome in the decision card (static/job-stop.js). Script checks, not browser acceptance: the manual
// steps are in factory/README.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureReply, streamEvents } from '../src/dashboard-fixtures.js';
import { sandboxStopMessage } from '../src/execution/agent-holds.js';
import { failedStop } from '../src/execution/own-step-recovery.js';
import { answerNext, type RowEnd, waitingStop } from '../src/execution/reader-fix.js';
import { iterationLimitMessage } from '../src/execution/turns.js';
import { decisionMessage } from '../src/execution/workflow-decisions.js';
import type { Job } from '../src/jobs.js';
import { ownStepFailed } from '../src/own-step-result.js';
import { budgetMessage, gateRoundsMessage, overBudgetMessage } from '../src/round.js';
import { ACTION_IDS, canonicalStop, STOPS as STOP_ROWS } from '../src/stops.js';
import { served as asServed, servedDetail } from './support/dashboard-client.js';
import { FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
// Local times: Sofia is UTC+2 in November.
process.env.TZ = 'Europe/Sofia';

type Row = Record<string, unknown> & { state: string };
type Entry = Record<string, unknown> & { k: string; t: string };

// The job as the server sends it: with its stop's row, its actions and their availability (SF-129).
function job(state: string, extra: Record<string, unknown> = {}): Row {
  const prepared = state === 'ready_for_human_review' || state === 'pushed';
  return asServed({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state, iteration: 1, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: null,
    prepared_commit: prepared ? 'a'.repeat(40) : null, worktree: prepared ? null : '/wt/T-1', mr: null, mr_host: { host: 'github', reason: null },
    fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 2, undeclared: 0, deleted: 0, title: 'Demo', cost_usd: 1.5, now: null, tool_calls: 0, stop: null, engine: 'workflow', ...extra,
  });
}

const times = { started_at: '2026-11-01T10:05:01.000Z', ended_at: '2026-11-01T10:06:00.000Z' };
const META = { started_at: '2026-11-01T10:00:01.000Z', ended_at: '2026-11-01T10:05:00.000Z', cost_usd: 0.5, changed_files: 2, patch_truncated: false, denials: 0 };
const CLEAN = { reviewer: 'claude', verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [], cost_usd: 0.25, ...times };
const CLAUDE_FIX = {
  reviewer: 'claude', verdict: 'fix', summary: 'Wrong.', accepted_sensitive: [], cost_usd: 0.25, ...times,
  items: [{ severity: 'major', path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.' }, { severity: 'nit', path: 'a.txt', problem: 'Empty.', expected: 'A line.' }],
};
const GATE_FIX = { reviewer: 'codex', verdict: 'fix', summary: 'Not quite.', accepted_sensitive: [], items: [{ path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.' }], ...times };
const GATE_FAILED = { reviewer: 'codex', error: 'Codex wrote no output.', ...times };
const SUGGESTION = { path: 'src/guard.ts', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: ['R1'] };
const SIMPLIFY = { reviewer: 'simplify', summary: 'One guard too many.', suggestions: [SUGGESTION], dropped: [], ...times };
const FILES = [
  { path: 'src/a.ts', status: 'modified', sensitive: 'no', additions: 1, deletions: 1 },
  { path: 'README.md', status: 'modified', sensitive: 'no', additions: 1, deletions: 0 },
];

function iteration(number: number, extra: Record<string, unknown> = {}) {
  return { number, ...META, files: FILES, review: null, gate: null, gate_override: null, simplify: null, ...extra };
}

// The detail as the server sends it: its job with the detail's facts, and settle_ids (SF-129).
function detail(row: Row, extra: Record<string, unknown> = {}) {
  return servedDetail({ job: row, iterations: [iteration(1)], mr: false, mr_title: null, gate: true, ledger: [], history: [], ...extra });
}

function ledgerEntry(id: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'README.md', problem: `Problem of ${id}.`, expected: 'Better.', status,
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

const at = (minute: number): string => `2026-11-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
// A state entry as SF-082 sends it; with a code, its canonical row's code and kind (SF-129).
const state = (k: string, from: string | null, to: string, code: string | null = null, msg: string | null = null, minute = 0): Entry => {
  const stop = code === null ? null : canonicalStop(code, msg, new Date());
  return { k, ts: at(minute), it: 1, who: 'factory', t: 'state', from, to, code, msg, ...(stop === null ? {} : { stop_code: stop, stop_kind: STOP_ROWS[stop].kind }) };
};
const tool = (k: string, id: string, line: string, who = 'implementer'): Entry => ({ k, ts: at(2), it: 1, who, t: 'tool', id, line, detail: `{\n  "command": "${line}"\n}` });
const result = (k: string, id: string, out: string, err = false, who = 'implementer'): Entry => ({ k, ts: at(3), it: 1, who, t: 'tool_result', id, out, result: `output of ${id}`, err });
// A test run shows also with Show everything off, and its result joins it.
const testRun = (k: string, it = 1): Entry => ({ k, ts: at(2), it, who: 'factory', t: 'tests', run: at(2), command: 'npm test' });
const testRunEnd = (k: string, it = 1): Entry => ({ ...testRun(k, it), ts: at(4), t: 'tests_result', outcome: 'passed', exit_code: 0, timed_out: false, ms: 120_000, reason: null, tail: '', tail_truncated: false });
const IMPLEMENT: Entry = { k: '2', ts: at(1), it: 1, who: 'factory', t: 'prompt', kind: 'implement', text: '/implement .software-factory/T-1.md', first: '/implement .software-factory/T-1.md', task_changed: false };

// One entry of each type, in order, as SF-082 sends them.
const STREAM: Entry[] = [
  state('0', null, 'starting'),
  state('1', 'starting', 'working'),
  IMPLEMENT,
  { k: '3.0', ts: at(2), it: 1, who: 'implementer', t: 'text', text: 'Working on `it`, **now**.' },
  tool('3.1', 'tu1', 'Bash npm test'),
  result('4', 'tu1', '12 lines'),
  { k: '5', ts: at(4), it: 1, who: 'implementer', t: 'result', turns: 3, ms: 120000, cost: 0.5 },
  state('6.0', 'working', 'awaiting_review', null, null, 5),
  { k: '6.1', ts: at(5), it: 1, who: 'factory', t: 'changes', files: 2, paths: ['src/a.ts', 'README.md'] },
  { k: '7', ts: at(6), it: 1, who: 'claude', t: 'verdict', verdict: 'fix', effective: 'fix', summary: 'Two things.', items: [
    { severity: 'major', path: 'src/a.ts', problem: 'Wrong.', expected: 'Right.', id: 'R1' }, { severity: 'nit', path: 'README.md', problem: 'Typo.', expected: '', id: null },
  ] },
  { k: '8', ts: at(7), it: 1, who: 'codex', t: 'text', text: '[withheld: the gate\'s message]' },
  { k: '9', ts: at(8), it: 1, who: 'factory', t: 'note', text: 'notify failed: no webhook' },
  { k: '10', ts: at(9), it: 1, who: 'factory', t: 'prompt', kind: 'fix', fix_n: 1, task_changed: true, text: '/implement .software-factory/T-1.md Fix 1', first: '/implement .software-factory/T-1.md Fix 1',
    fix: '## Fix 1\n\nReview by Claude: Two things.\n\n1. [R1, major] `src/a.ts`: Wrong. Expected: Right.\n\nNits (optional):\n2. [R2, nit] `README.md`: Typo. Expected: Fixed.' },
  { k: '11', ts: at(10), it: 2, who: 'you', t: 'user', text: 'Mind **this**.', task_changed: false },
  { k: '12', ts: at(11), it: 2, who: 'claude', t: 'simplify', suggestions: [SUGGESTION], saves_lines: 3 },
  { k: '13', ts: at(12), it: 2, who: 'factory', t: 'prompt', kind: 'continue', text: 'Continue where you stopped.', first: 'Continue where you stopped.', task_changed: false },
  { k: '14', ts: at(13), it: 2, who: 'mr', t: 'prompt', kind: 'mr', text: 'MR preparation for T-1 on main.', first: 'MR preparation for T-1 on main.', task_changed: false },
];

// What each page's api/jobs/app/T-1 answers: the detail last shown by openJob or update.
const served = new Map<Page, { detail: unknown }>();

// The job page of row with its Stream: pages answers api/jobs/app/T-1/stream?from=<n> (an empty last
// page when it has none), get any other GET (undefined leaves it pending); control.held leaves the
// detail's reads to the test; globals: names added to the page's context (a localStorage); prepare
// works on the page before it opens the job.
async function openJob(row: Row, shown: ReturnType<typeof detail> = detail(row), pages: Record<number, unknown> = {}, get: (path: string) => unknown = () => undefined,
  control = { held: false }, globals: Record<string, unknown> = {}, prepare: (page: Page) => unknown = () => undefined): Promise<Page> {
  const current = { detail: shown as unknown };
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [row] };
    }
    if (path === 'api/jobs/app/T-1') {
      return control.held ? undefined : current.detail;
    }
    const from = /^api\/jobs\/app\/T-1\/stream\?from=(\d+)$/.exec(path)?.[1];
    if (from !== undefined && pages[Number(from)] !== undefined) {
      return pages[Number(from)];
    }
    return get(path);
  }, undefined, globals);
  served.set(page, current);
  page.location.hash = '#app/T-1';
  prepare(page);
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const live = page.streams.at(-1)!;
  live.emit('open');
  live.emit('jobs', { jobs: [row] });
  live.emit('job', shown);
  await page.flush();
  return page;
}

// The page with these entries as the Stream's one page.
const withEntries = (row: Row, shown: ReturnType<typeof detail>, entries: Entry[], get?: (path: string) => unknown): Promise<Page> =>
  openJob(row, shown, { 0: { entries, next: entries.length, end: true } }, get);

// The entries shown in the open rounds and the one of the decision card, in order; one by its key. A card
// whose entry is not in the record has no key of an entry.
const nodes = (page: Page): FakeElement[] => page.$('stream').querySelectorAll('li.e').filter((node) => node.dataset.k !== 'stop');
const entryOf = (page: Page, k: string): FakeElement => nodes(page).find((node) => node.dataset.k === k)!;
// The rounds, each as its li; one by the name on its row; its row's button.
const rounds = (page: Page): FakeElement[] => (page.$('stream').children as FakeElement[]).filter((node) => node.classList.contains('round'));
const roundOf = (page: Page, name: string): FakeElement => rounds(page).find((round) => round.querySelector('.rname')!.textContent === name)!;
const headOf = (page: Page, name: string): FakeElement => roundOf(page, name).querySelector('.rhead')!;
// The keys of the entries a round shows.
const keysIn = (page: Page, name: string): string[] => roundOf(page, name).querySelectorAll('li.e').map((node) => node.dataset.k!);
// Show everything: on with one click of its switch.
const showEverything = (page: Page): void => page.$('rounds-bar').querySelector('[data-everything]')!.click();
const sel = (page: Page): string[] => nodes(page).filter((node) => node.classList.contains('sel')).map((node) => node.dataset.k!);
// The choices of the decision card, each with its line. A job that is not stopped has none.
const choices = (page: Page): Array<[string, string]> => (page.document.getElementById('stopblock')?.querySelectorAll('.stop-choice') ?? []).map((row) => [row.children[0]!.textContent, row.querySelector('.stop-does')!.textContent]);
const inCard = (page: Page): FakeElement[] => (page.document.getElementById('stopblock')?.querySelectorAll('.stop-choice') ?? []).map((row) => row.children[0] as FakeElement);
const part = (page: Page, className: string): string | undefined => page.$('stopblock').querySelector(`.${className}`)?.textContent;
// The decision's own buttons: those of the card, and those of the row below the Stream.
const acts = (page: Page): FakeElement[] => [...inCard(page), ...page.$('acts').children as FakeElement[]];
const labels = (page: Page): string[] => acts(page).map((node) => node.textContent);
// An action's button: in the card or in #acts by its exact text, else in the row of a ready job by the start of its
// text, else in the header (Job ▾'s items, Resume beside it).
const act = (page: Page, label: string): FakeElement => acts(page).find((node) => node.textContent === label)
  ?? page.document.getElementById('ready-panel')?.all().find((node) => node.tagName === 'BUTTON' && node.textContent.startsWith(label))
  ?? page.$('jhead').all().find((node) => node.tagName === 'BUTTON' && node.textContent === label)!;
// Job ▾'s items.
const jobItems = (page: Page): string[] => page.$('jhead').querySelectorAll('.job-menu [role="menuitem"]').map((item) => item.textContent);
// The buttons of a ready job's row with an action, Ask for a change aside.
const readyActions = (page: Page): FakeElement[] => page.$('ready-panel').all().filter((node) => node.tagName === 'BUTTON' && node.dataset.act !== undefined && node.dataset.act !== 'ask');
const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const sent = (page: Page): Array<[string, unknown]> => posts(page).map((request) => [request.path.replace('api/jobs/app/T-1/', ''), JSON.parse(request.body!)]);
const byClass = (node: FakeElement, className: string): FakeElement[] => node.all().filter((element) => element.classList.contains(className));
const buttonIn = (node: FakeElement, text: string): FakeElement => node.all().find((element) => element.tagName === 'BUTTON' && element.textContent === text)!;

async function update(page: Page, row: Row, shown: ReturnType<typeof detail> = detail(row)): Promise<void> {
  served.get(page)!.detail = shown;
  page.streams.at(-1)!.emit('jobs', { jobs: [row] });
  page.streams.at(-1)!.emit('job', shown);
  await page.flush();
}

test('stream client: the entries in rounds, oldest first: each round one row (its summary, verdicts, time), the current one open; a round shows what the user reads, the notes behind Show the notes', async () => {
  const page = await withEntries(job('working', { iteration: 1 }), detail(job('working', { iteration: 1 })), STREAM);
  // The implement prompt opens Round 1 (the states before it join it), the first Fix after its
  // publication Round 2 (the message and the continue prompt stay in it), MR preparation is unnumbered.
  assert.deepEqual(rounds(page).map((round) => [round.className, round.querySelector('.rname')!.textContent, round.querySelector('.rhead')!.getAttribute('aria-expanded')]), [
    ['round', 'Round 1', 'false'], ['round', 'Round 2', 'false'], ['round open current', 'MR preparation', 'true'],
  ]);
  // The line above: the numbered rounds, the stops and the messages to the ticket.
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '2 rounds · 0 stops · 1 message to the ticket');
  // A row: the summary (the latest message, plain), each reviewer's verdict, the time and how long.
  const row = (name: string): string[] => ['.rsum', '.rchips', '.rtime'].map((part) => headOf(page, name).querySelector(part)!.textContent);
  assert.deepEqual(row('Round 1'), ['Working on it, now.', 'Claude: 1 to fix', '12:00–12:08 · 8 min']);
  assert.deepEqual(row('Round 2'), ['/implement .software-factory/T-1.md Fix 1', '', '12:09–12:12 · 3 min']);
  assert.deepEqual(row('MR preparation'), ['', 'Working', 'since 12:13']);
  // A closed round shows no entry; its row opens it.
  assert.deepEqual(nodes(page).map((node) => node.dataset.k), ['14']);
  headOf(page, 'Round 1').click();
  // The plan, the messages, the changes, the verdict's blocker and major findings, the notes: no
  // plain state change, tool call, turn result or reviewer's chatter.
  assert.deepEqual([headOf(page, 'Round 1').getAttribute('aria-expanded'), keysIn(page, 'Round 1')], ['true', ['2', '3.0', '6.1', '7', '9']]);
  const parts = (k: string): string[] => (entryOf(page, k).children as FakeElement[]).map((child) => child.textContent);
  assert.deepEqual(parts('2').slice(1), ['Factory', 'The Implementer got the plan Open the plan']);
  assert.deepEqual([(entryOf(page, '2').children[1] as FakeElement).className, (entryOf(page, '3.0').children[1] as FakeElement).className], ['who', 'who']);
  // Text as prose: `code` and **bold** as elements, never HTML.
  const prose = byClass(entryOf(page, '3.0'), 'prose')[0]!;
  assert.deepEqual([prose.textContent, prose.all().map((element) => `${element.tagName}:${element.textContent}`)], ['Working on it, now.', ['CODE:it', 'B:now']]);
  // The changes entry: the files as path links, Open these changes (c) and the Report toggle.
  const changes = entryOf(page, '6.1');
  assert.equal(byClass(changes, 'body')[0]!.textContent, 'Round 1 ended: 2 files changedOpen these changes csrc/a.tsREADME.mdReport');
  assert.deepEqual(byClass(changes, 'pathlink').map((link) => [link.textContent, link.dataset.cfile, link.dataset.cit]), [['src/a.ts', 'src/a.ts', '1'], ['README.md', 'README.md', '1']]);
  assert.deepEqual(byClass(changes, 'd').map((part) => part.textContent), ['src/']);
  // The verdict: who and the round, the pill, the count, the summary's first line, the major finding; the nit behind Show the notes.
  const verdict = (): FakeElement => entryOf(page, '7');
  assert.deepEqual([byClass(verdict(), 'bh')[0]!.textContent, byClass(verdict(), 'summary')[0]!.textContent], ["Claude's review · round 1 asks for fixes2 findings", 'Two things.']);
  assert.equal(parts('7')[1], "Claude's review");
  const findings = (): string[][] => byClass(verdict(), 'finding').map((finding) => (finding.children as FakeElement[]).map((child) => `${child.className}:${child.textContent}`));
  assert.deepEqual(findings(), [['fid:R1', 'sev sev-major:major', 'pathlink:src/a.ts', 'problem:Wrong.', 'expected:Expected: Right.']]);
  buttonIn(verdict(), 'Show the notes (1)').click();
  assert.deepEqual(findings()[1], ['fid:#2', 'sev sev-nit:nit', 'pathlink:README.md', 'problem:Typo.']);
  assert.ok(buttonIn(verdict(), 'Hide the notes') !== undefined);
  assert.equal(parts('9')[2], 'notify failed: no webhook');
  // Round 2: the Fix section with its items, the message, the simplification pass; no continue prompt, no raw prompt.
  headOf(page, 'Round 2').click();
  assert.deepEqual(keysIn(page, 'Round 2'), ['10', '11', '12']);
  const fix = byClass(entryOf(page, '10'), 'fixsec')[0]!;
  assert.match(byClass(fix, 'bh')[0]!.textContent, /^Fix 1 sent to the Implementer 2 items with the plan's change$/);
  assert.equal(byClass(fix, 'summary')[0]!.textContent, "## Fix 1\n\nReview by Claude: Two things.");
  assert.deepEqual(byClass(fix, 'finding').map((finding) => (finding.children as FakeElement[]).map((child) => child.textContent)), [
    ['R1', 'major', 'src/a.ts', 'Wrong.', 'Expected: Right.'], ['R2', 'nit', 'README.md', 'Typo.', 'Expected: Fixed.'],
  ]);
  assert.equal(buttonIn(fix, 'Show the full prompt') === undefined, true);
  // Its links open the iteration the review was of.
  assert.equal(byClass(fix, 'finding')[0]!.querySelector('.pathlink')!.dataset.cit, '1');
  assert.deepEqual([byClass(entryOf(page, '11'), 'block')[0]!.className, parts('11')[2]], ['block you', 'Mind this.']);
  assert.match(parts('12')[2]!, /^Simplification pass · round 2 1 suggestion, saves about 3 lines#1src\/guard\.tsThe second guard\.Why: The first one covers it\.saves about 3 lines$/);
  assert.equal(parts('14')[2], 'MR preparation started');
  // Close all and Open all.
  const all = (): FakeElement => page.$('rounds-bar').querySelector('[data-rounds]')!;
  assert.equal(all().textContent, 'Close all rounds');
  all().click();
  assert.deepEqual([rounds(page).map((round) => round.classList.contains('open')), all().textContent], [[false, false, false], 'Open all rounds']);
  all().click();
  assert.deepEqual(rounds(page).map((round) => round.classList.contains('open')), [true, true, true]);
  // Nothing on the page is an inline style.
  assert.ok(page.$('stream').all().every((element) => element.getAttribute('style') === null));
});

test('stream client: Show everything (off by default, kept in localStorage) shows every entry with the local time, who and the continuation of the same author, the tools, the raw prompts and the state changes', async () => {
  const kept = new Map<string, string>();
  const localStorage = { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value), removeItem: (name: string) => void kept.delete(name) };
  const shown = detail(job('working', { iteration: 1 }));
  const page = await openJob(job('working', { iteration: 1 }), shown, { 0: { entries: STREAM, next: STREAM.length, end: true } }, () => undefined, { held: false }, { localStorage });
  const toggle = page.$('rounds-bar').querySelector('[data-everything]')!;
  assert.deepEqual([toggle.getAttribute('role'), toggle.getAttribute('aria-checked'), toggle.textContent], ['switch', 'false', 'Show everything']);
  showEverything(page);
  assert.deepEqual([page.$('rounds-bar').querySelector('[data-everything]')!.getAttribute('aria-checked'), kept.get('sf-stream-show-everything')], ['true', 'on']);
  page.$('rounds-bar').querySelector('[data-rounds]')!.click();
  assert.deepEqual(nodes(page).map((node) => node.className), [
    'e e-state who-factory', 'e e-state who-factory', 'e e-prompt who-factory', 'e e-text who-implementer', 'e e-tool who-implementer', 'e e-result who-implementer',
    'e e-state who-factory', 'e e-changes who-factory', 'e e-verdict who-claude', 'e e-text who-codex', 'e e-note who-factory',
    'e e-prompt who-factory', 'e e-user who-you', 'e e-simplify who-claude', 'e e-prompt who-factory', 'e e-prompt who-mr',
  ]);
  // Each entry: the local hh:mm, who (hidden for the same author's tool, text and result), the body.
  const parts = (k: string): string[] => (entryOf(page, k).children as FakeElement[]).map((child) => child.textContent);
  assert.deepEqual(parts('0'), ['12:00', 'Factory', 'Starting– → starting']);
  assert.deepEqual(parts('1'), ['12:00', 'Factory', 'Working · the Implementer starts' + 'starting → working']);
  assert.deepEqual((entryOf(page, '3.1').children[1] as FakeElement).className, 'who cont');
  assert.deepEqual((entryOf(page, '5').children[1] as FakeElement).className, 'who cont');
  assert.equal(parts('2')[2], 'The Implementer got the plan /implement .software-factory/T-1.md Open the plan prompt');
  // The tool line: its verb, the rest and its joined result.
  const line = entryOf(page, '3.1').querySelector('button.line')!;
  assert.deepEqual([line.textContent, line.querySelector('.verb')!.textContent, line.querySelector('.out')!.className, line.getAttribute('title')], [
    'Bash npm test → 12 lines', 'Bash', 'out', 'Bash npm test  → 12 lines',
  ]);
  assert.equal(parts('5')[2], 'Turn ended · 3 turns · 2 min · session $0.50');
  assert.equal(parts('6.0')[2], 'In review · the Implementer finishedworking → awaiting_review');
  // The verdict as the reviewer wrote it: the summary clamped, every finding.
  const verdict = entryOf(page, '7');
  assert.deepEqual([byClass(verdict, 'block')[0]!.className, byClass(verdict, 'bh')[0]!.textContent, byClass(verdict, 'finding').length], ['block clamp', "Claude's review · round 1 asks for fixes2 notes", 2]);
  assert.equal(parts('8')[2], '(message withheld by the factory)');
  assert.ok(buttonIn(byClass(entryOf(page, '10'), 'fixsec')[0]!, 'Show the full prompt') !== undefined);
  assert.equal(parts('13')[2], 'Continue where you stopped.');
  assert.equal(parts('14')[2], 'MR preparation started prompt');
  // The prompt itself is whole behind its toggle.
  buttonIn(entryOf(page, '14'), 'prompt').click();
  assert.equal(entryOf(page, '14').querySelector('pre.raw')!.textContent, 'MR preparation for T-1 on main.');
  // A page opened later keeps the switch; off again, it shows what the user reads.
  const again = await openJob(job('working', { iteration: 1 }), shown, { 0: { entries: STREAM, next: STREAM.length, end: true } }, () => undefined, { held: false }, { localStorage });
  assert.deepEqual(nodes(again).map((node) => node.dataset.k), ['14']);
  assert.equal(again.$('rounds-bar').querySelector('[data-everything]')!.getAttribute('aria-checked'), 'true');
  showEverything(again);
  assert.equal(kept.get('sf-stream-show-everything'), 'off');
});

test('stream client: a Fix opens the next round once the round is published, whichever round its it names; a Fix sent again, a message before the publication and a continue stay; MR preparation and a conflict turn share one unnumbered group; a late verdict joins the round it read', async () => {
  const prompt = (k: string, kind: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(Number(k.charCodeAt(0) - 96)), it: 1, who: 'factory', t: 'prompt', kind, text: `${kind} ${k}`, first: `${kind} ${k}`, task_changed: false, ...extra });
  const changes = (k: string, it: number): Entry => ({ k, ts: at(Number(k.charCodeAt(0) - 96)), it, who: 'factory', t: 'changes', files: 1, paths: ['a.ts'] });
  const user = (k: string): Entry => ({ k, ts: at(Number(k.charCodeAt(0) - 96)), it: 1, who: 'you', t: 'user', text: `Message ${k}.`, task_changed: false });
  const entries: Entry[] = [
    prompt('a', 'implement'), changes('b', 1),
    // Fix 1 names the round it read (1), Fix 2 the round it opens (3).
    prompt('c', 'fix', { fix_n: 1, it: 1, fix: '## Fix 1' }), prompt('d', 'fix', { fix_n: 1, it: 1, fix: '## Fix 1' }), user('e'), changes('f', 2),
    prompt('g', 'fix', { fix_n: 2, it: 3, fix: '## Fix 2' }), prompt('h', 'continue'), changes('i', 3),
    { k: 'j', ts: at(10), it: 3, who: 'codex', t: 'verdict', verdict: 'clean', effective: 'clean', summary: 'Fine.', items: [] },
    user('k'),
    { k: 'l', ts: at(12), it: 3, who: 'claude', t: 'verdict', verdict: 'fix', effective: 'fix', summary: 'One thing.', items: [{ severity: 'major', path: 'a.ts', problem: 'Wrong.', expected: 'Right.', id: 'R1' }] },
    prompt('m', 'mr'), prompt('n', 'conflict'), prompt('o', 'continue'),
    prompt('p', 'fix', { fix_n: 3, it: 4, fix: '## Fix 3' }),
  ];
  const page = await withEntries(job('working', { iteration: 3 }), detail(job('working', { iteration: 3 })), entries);
  showEverything(page);
  page.$('rounds-bar').querySelector('[data-rounds]')!.click();
  assert.deepEqual(rounds(page).map((round) => [round.querySelector('.rname')!.textContent, round.querySelectorAll('li.e').map((node) => node.dataset.k).join('')]), [
    ['Round 1', 'ab'], ['Round 2', 'cdef'], ['Round 3', 'ghijl'], ['Round 4', 'k'], ['MR preparation', 'mno'], ['Round 5', 'p'],
  ]);
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '5 rounds · 0 stops · 2 messages to the ticket');
  // Round 3's row: both verdicts of round 3.
  assert.equal(headOf(page, 'Round 3').querySelector('.rchips')!.textContent, 'Claude: 1 to fixCodex ✓');
  // The conflict turn's prompt, as the round shows it.
  showEverything(page);
  assert.equal(byClass(entryOf(page, 'n'), 'body')[0]!.textContent, 'The Implementer is asked to resolve the merge conflict conflict n');
});

test('stream client: the entries from before the first Implementer prompt are the group Workflow steps when a workflow step ran there: its line, its results and its interruption in the short view, its session behind Show everything, all by Workflow step; it is no round, and the rounds after it begin at 1', async () => {
  const early = { iteration: 0, early_step: true };
  const step = (k: string, minute: number, from: string, to: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(minute), it: 0, who: 'factory', t: 'state', from, to, code: null, msg: null, ...extra });
  const started = step('a', 1, 'starting', 'running_step');
  // The server gives the entries of a step's session iteration 1.
  const said: Entry = { k: 'b', ts: at(2), it: 1, who: 'claude', t: 'text', text: 'Reading the file.' };
  const read: Entry = { k: 'c', ts: at(3), it: 0, who: 'claude', t: 'own_step', step: 'read', summary: 'One question.', comments: 1, to_fix: 0, error: null, findings: [{ severity: 'advice', path: 'src/a.ts', line: 3, text: '[question] Why?', source: 'read' }] };
  const cut: Entry = { k: 'd', ts: at(4), it: 0, who: 'factory', t: 'note', text: 'Workflow step interrupted. Resume goes on with it.' };
  const bodyOf = (page: Page, k: string): string => byClass(entryOf(page, k), 'body')[0]!.textContent;
  const whoOf = (page: Page, k: string): string => (entryOf(page, k).children[1] as FakeElement).textContent;
  const count = (page: Page): string => page.$('rounds-bar').querySelector('.rcount')!.textContent;
  const row = job('running_step', early);

  // From its first moment the group has the line of the entry.
  const fresh = await withEntries(row, detail(row), [started]);
  assert.deepEqual([rounds(fresh).length, keysIn(fresh, 'Workflow steps'), bodyOf(fresh, 'a'), count(fresh)], [1, ['a'], 'Running a workflow stepstarting → running_step', '0 stops']);
  assert.deepEqual([headOf(fresh, 'Workflow steps').querySelector('.rchips')!.textContent, headOf(fresh, 'Workflow steps').querySelector('.rtime')!.textContent], ['Running a workflow step', 'since 12:01']);
  assert.equal(fresh.$('rounds-bar').querySelector('[data-rounds]')!.textContent, 'Close all rounds');

  // The short view: the result by its step and the interruption. Show everything adds what the session said.
  const page = await withEntries(row, detail(row), [started, said, read, cut]);
  const result = (): void => {
    const block = byClass(entryOf(page, 'c'), 'block')[0]!;
    assert.deepEqual([whoOf(page, 'c'), entryOf(page, 'c').classList.contains('who-claude'), block.children[0]!.textContent], ['Workflow step', true, 'Read · before the first change 1 comment']);
    assert.deepEqual([byClass(block, 'path')[0]!.textContent, block.querySelectorAll('.pathlink').length], ['src/a.ts:3', 0]);
    assert.deepEqual([whoOf(page, 'd'), bodyOf(page, 'd')], ['Factory', 'Workflow step interrupted. Resume goes on with it.']);
  };
  assert.deepEqual(keysIn(page, 'Workflow steps'), ['a', 'c', 'd']);
  result();
  showEverything(page);
  assert.deepEqual(keysIn(page, 'Workflow steps'), ['a', 'b', 'c', 'd']);
  result();
  assert.deepEqual([whoOf(page, 'b'), bodyOf(page, 'b')], ['Workflow step', 'Reading the file.']);

  // The end of the workflow is a line of the short view.
  const completed = job('completed', { iteration: 0 });
  const over = await withEntries(completed, detail(completed), [started, said, read, step('e', 5, 'running_step', 'completed')]);
  assert.deepEqual([keysIn(over, 'Workflow steps'), bodyOf(over, 'e'), count(over)], [['a', 'c', 'e'], 'Resultsrunning_step → completed', '0 stops']);

  // A stop that only a restart leads on from: its head has the reason of the board's card.
  const error = { code: 'workflow_edge_cap', message: 'Workflow edge repeat reached limit 1.' };
  const stop = step('s', 6, 'running_step', 'needs_human', { code: error.code, msg: error.message, stop_code: 'other', stop_kind: 'error' });
  const held = job('needs_human', { ...early, error, updated_at: at(6) });
  const stoppedPage = await withEntries(held, detail(held), [started, read, stop]);
  assert.deepEqual([part(stoppedPage, 'stop-head'), part(stoppedPage, 'stop-sentence'), part(stoppedPage, 'stop-note'), part(stoppedPage, 'stop-code')],
    ['Workflow stopped', 'The workflow stopped: Workflow edge repeat reached limit 1.', 'In Job ▾: restart the ticket from the beginning, or abort it.', 'workflow_edge_cap']);
  assert.equal(count(stoppedPage), '1 stop');

  // A command shows its exit code and the lines it left, also when it failed.
  const command = (k: string, extra: Record<string, unknown>): Entry => ({ ...read, k, who: 'factory', step: 'launch', summary: 'pad A\nis clear', comments: 0, findings: [], ...extra } as unknown as Entry);
  const failure = 'It ended with exit code 3.';
  const commands = await withEntries(row, detail(row), [
    started, command('g', { exit_code: 0 }), command('h', { exit_code: 3, error: failure }), command('i', { exit_code: 3, error: failure, summary: '' }),
    command('j', { exit_code: null, error: 'Its time was up.' }), command('l', { exit_code: 0, summary: '' }), command('m', { exit_code: null, error: 'Its time was up.', summary: '' }),
  ]);
  const blockOf = (page: Page, k: string): Array<string | undefined> => {
    const [block] = byClass(entryOf(page, k), 'block');
    return [whoOf(page, k), block?.children[0]!.textContent ?? byClass(entryOf(page, k), 'line')[0]!.textContent, entryOf(page, k).querySelector('pre')?.textContent];
  };
  assert.deepEqual(['g', 'h', 'i', 'j', 'l', 'm'].map((k) => blockOf(commands, k)), [
    ['Factory', 'Launch · before the first change exit code 0', 'pad A\nis clear'], ['Factory', `Launch · before the first change failed: ${failure}`, 'pad A\nis clear'], ['Factory', `Launch failed: ${failure}`, undefined],
    ['Factory', 'Launch · before the first change failed: Its time was up.', 'pad A\nis clear'], ['Factory', 'Launch · before the first change exit code 0', undefined], ['Factory', 'Launch failed: Its time was up.', undefined],
  ]);
  // An answer is the user's, with the words written beside it.
  const answer = (k: string, extra: Record<string, unknown>): Entry => ({ ...read, k, who: 'you', step: 'go', comments: 0, findings: [], ...extra } as unknown as Entry);
  const refusal = { answer: 'no', error: 'The answer is No.' };
  const answers = await withEntries(row, detail(row), [started, answer('g', { answer: 'yes', summary: 'Clear skies.' }), answer('h', { ...refusal, summary: 'Too windy.' }), answer('i', { answer: 'yes', summary: '' }), answer('j', { ...refusal, summary: '' })]);
  assert.deepEqual(['g', 'h', 'i', 'j'].map((k) => [...blockOf(answers, k).slice(0, 2), byClass(entryOf(answers, k), 'summary')[0]?.textContent]), [
    ['You', 'Go · before the first change the answer is Yes', 'Clear skies.'], ['You', 'Go · before the first change the answer is No', 'Too windy.'], ['You', 'Go: the answer is Yes', undefined], ['You', 'Go: the answer is No', undefined],
  ]);

  // Rounds after the group: they begin at 1, and the line above counts the group's stop with theirs.
  const reset = step('r', 5, 'waiting_limit', 'running_step', { text: 'Resumed after the usage limit reset' });
  const later: Entry = { k: 'p', ts: at(7), it: 1, who: 'factory', t: 'prompt', kind: 'implement', text: 'Go.', first: 'Go.', task_changed: false };
  const review: Entry = { k: 'v', ts: at(8), it: 1, who: 'claude', t: 'text', text: 'Reading the change.' };
  const working = job('working', { iteration: 0 });
  const both = await withEntries(working, detail(working), [started, said, read, reset, stop, later, review]);
  assert.deepEqual([rounds(both).map((round) => round.querySelector('.rname')!.textContent), count(both)], [['Workflow steps', 'Round 1'], '1 round · 1 stop · 0 messages to the ticket']);
  headOf(both, 'Workflow steps').click();
  assert.deepEqual([keysIn(both, 'Workflow steps'), keysIn(both, 'Round 1')], [['a', 'c', 'r', 's'], ['p']]);
  // The server's own sentence comes before the page's; a stop that the job has left keeps the stop table's reason.
  assert.match(bodyOf(both, 'r'), /^Resumed after the usage limit reset/);
  assert.equal(byClass(entryOf(both, 's'), 'bh')[0]!.textContent, 'StoppedStoppedworkflow_edge_cap');
  // The group tells who speaks, not the iteration of the entry.
  showEverything(both);
  assert.deepEqual(['b', 'c', 'v'].map((k) => whoOf(both, k)), ['Workflow step', 'Workflow step', "Claude's review"]);
});

// A saved comment as it is drawn: the tag of its kind or its severity, and its text.
const commentParts = (item: FakeElement): Array<string | undefined> => ['.kind', '.sev', '.problem'].map((selector) => item.querySelector(selector)?.textContent);

test('stream client: in a workflow without an Implementer an entry has its step\'s name and how it ended, without a change or a fix, and an answer is what the reader said; the words follow the job\'s mark when it comes', async () => {
  const start: Entry = { k: 'a', ts: at(1), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null };
  const own = (k: string, extra: Record<string, unknown>): Entry => ({ k, ts: at(2), it: 0, who: 'claude', t: 'own_step', step: 'read_notes', summary: '', comments: 0, to_fix: 0, error: null, findings: [], ...extra } as unknown as Entry);
  const no = { who: 'you', step: 'go', answer: 'no', error: 'The answer is No.' };
  const finding = { severity: 'major', path: 'src/a.ts', line: 3, text: '[change] Say why.', source: 'read_notes' };
  const failure = 'It ended with exit code 3.';
  const entries = [
    start, own('b', { who: 'you', step: 'go', answer: 'yes', summary: 'Clear skies.' }), own('c', { ...no, summary: 'Too windy.' }), own('d', { who: 'you', step: 'go', answer: 'yes' }), own('e', no),
    own('f', { summary: 'Two notes.', comments: 2, to_fix: 1, findings: [finding] }), own('g', { comments: 1, to_fix: 1 }), own('h', { error: 'The session ended: no answer.' }),
    own('i', { who: 'factory', step: 'launch', exit_code: 0, summary: 'pad A\nis clear' }), own('j', { who: 'factory', step: 'launch', exit_code: 3, error: failure, summary: 'pad B' }), own('l', { who: 'factory', step: 'launch', exit_code: 3, error: failure }),
    own('m', { who: 'factory', step: 'launch', exit_code: 0 }),
  ];
  const plain = job('running_step', { iteration: 0, early_step: true });
  const marked = { ...plain, own_workflow: { result: null } };
  const page = await withEntries(marked, detail(marked), entries);
  const shown = (k: string): Array<string | undefined> => {
    const [body] = byClass(entryOf(page, k), 'body');
    return [byClass(body!, 'bh')[0]?.textContent ?? byClass(body!, 'line')[0]!.textContent, byClass(body!, 'summary')[0]?.textContent, body!.querySelector('pre')?.textContent];
  };
  assert.deepEqual(['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'l', 'm'].map(shown), [
    ['Go You said Yes', 'Clear skies.', undefined], ['Go You said No', 'Too windy.', undefined], ['Go: You said Yes', undefined, undefined], ['Go: You said No', undefined, undefined],
    ['Read notes 2 comments', 'Two notes.', undefined], ['Read notes 1 comment', undefined, undefined], ['Read notes failed: The session ended: no answer.', undefined, undefined],
    ['Launch exit code 0', undefined, 'pad A\nis clear'], [`Launch failed: ${failure}`, undefined, 'pad B'], [`Launch failed: ${failure}`, undefined, undefined], ['Launch exit code 0', undefined, undefined],
  ]);
  assert.deepEqual(entryOf(page, 'f').querySelectorAll('li.finding').map(commentParts), [['Change', undefined, 'Say why.']]);
  // The mark comes and goes with the detail; the entries that stand there take the words with it.
  page.streams.at(-1)!.emit('job', detail(plain));
  await page.flush();
  assert.deepEqual([shown('d')[0], shown('g')[0]], ['Go: the answer is Yes', 'Read notes · before the first change 1 comment, it goes to a fix']);
  page.streams.at(-1)!.emit('job', detail(marked));
  await page.flush();
  assert.deepEqual([shown('d')[0], shown('g')[0]], ['Go: You said Yes', 'Read notes 1 comment']);
});

test('stream client: the recorded message and its code stand in the closed “The factory’s message” of every stop, with an explanation too; the visible sentence is the message only where the step wrote it for the user', async () => {
  const early = { iteration: 0, early_step: true };
  const message = 'The step launch has no edge for its end.';
  // The code, where the job stands, its message, and whether the visible sentence is that message.
  const signIn = 'Sign in to the agent on this machine, then retry the step.';
  const cases: Array<[string, Record<string, unknown>, string, boolean]> = [
    ['own_step_failed', early, message, true], ['own_command_failed', early, message, true], ['own_command_unknown', early, message, true],
    ['workflow_auth_refresh_required', early, signIn, false], ['workflow_auth_refresh_required', early, message, false], ['workflow_sandbox_unavailable', {}, message, false],
  ];
  for (const [code, where, said, visible] of cases) {
    const row = job('needs_human', { ...where, error: { code, message: said }, updated_at: at(6) });
    const entries: Entry[] = [
      { k: 'a', ts: at(1), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
      { k: 's', ts: at(6), it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code, msg: said, stop_code: code, stop_kind: 'error' },
    ];
    for (const shown of [detail(row), detail(row, { explanation: explanationOf(row) })]) {
      const page = await withEntries(row, shown, entries);
      const folded = page.$('stop-message');
      assert.deepEqual([folded.tagName, (folded as unknown as { open: boolean }).open, folded.children.map((child) => child.textContent)], ['DETAILS', false, ['The factory’s message', said, code]], code);
      assert.equal(part(page, 'stop-sentence') === said, visible, code);
    }
  }
});

test('stream client (SF-528): a workspace\'s own step is a block in the round it read, in the short view of an earlier round too: the step in words, its counts, its summary and each comment as Review results draws a finding; a failure is one line', async () => {
  const prompt = (k: string, minute: number, extra: Record<string, unknown>): Entry => ({ k, ts: at(minute), it: 1, who: 'factory', t: 'prompt', text: k, first: k, task_changed: false, ...extra } as Entry);
  const own = (k: string, minute: number, extra: Record<string, unknown>): Entry => ({ k, ts: at(minute), it: 1, who: 'claude', t: 'own_step', step: 'human_review', summary: '', comments: 0, to_fix: 0, error: null, findings: [], ...extra } as Entry);
  const comment = (severity: string, path: string | null, line: number | null, text: string) => ({ severity, path, line, text, source: 'human_review' });
  const entries: Entry[] = [
    prompt('a', 1, { kind: 'implement' }), { k: 'b', ts: at(2), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['src/a.ts'] },
    // The next round is open before the step's session of round 1 ended.
    prompt('c', 3, { kind: 'fix', fix_n: 1, fix: '## Fix 1' }),
    own('d', 4, { summary: 'Two **things**.', comments: 3, to_fix: 2, findings: [comment('major', './src/a.ts', 3, '[change] Say why.'), comment('major', null, null, '[change] Shorter.'), comment('advice', 'README.md', 1, '[question] Why `here`?'), comment('nit', 'README.md', 2, 'A [change] later in the text is no mark.')] }),
    own('e', 5, { comments: 3 }), own('f', 6, { step: 'ui-check', comments: 1, to_fix: 1 }), own('g', 7, { comments: 3, to_fix: 1 }), own('h', 8, {}),
    own('i', 9, { error: 'The session ended: no answer.\nMore.' }),
  ];
  const page = await withEntries(job('working', { iteration: 1 }), detail(job('working', { iteration: 1 })), entries);
  headOf(page, 'Round 1').click();
  assert.deepEqual([keysIn(page, 'Round 1'), keysIn(page, 'Round 2')], [['a', 'b', 'd', 'e', 'f', 'g', 'h', 'i'], ['c']]);
  const check = (): void => {
    const block = byClass(entryOf(page, 'd'), 'block')[0]!;
    assert.equal(entryOf(page, 'd').children[1]!.textContent, "Claude's review");
    assert.deepEqual([block.children[0]!.textContent, byClass(block, 'light')[0]!.className, byClass(block, 'summary')[0]!.textContent], ['Human review · round 1 3 comments, 2 go to a fix', 'muted light', 'Two things.']);
    assert.deepEqual(block.querySelectorAll('li.finding').map((item) => [...commentParts(item), item.querySelector('.pathlink')?.dataset.cfile ?? null, item.querySelector('.pathlink')?.dataset.cline ?? null]), [
      ['Change', undefined, 'Say why.', 'src/a.ts', '3'], ['Change', undefined, 'Shorter.', null, null], ['Question', undefined, 'Why here?', 'README.md', '1'], [undefined, 'nit', 'A [change] later in the text is no mark.', 'README.md', '2'],
    ]);
    // The head names the step in words; its id is not written anywhere in the block.
    assert.ok(!block.textContent.includes('human_review'));
    // A result that is gone leaves the head (and the summary) alone.
    assert.deepEqual(['e', 'f', 'g', 'h'].map((k) => byClass(entryOf(page, k), 'body')[0]!.textContent), [
      'Human review · round 1 3 comments', 'Ui check · round 1 1 comment, it goes to a fix', 'Human review · round 1 3 comments, 1 goes to a fix', 'Human review · round 1 no comments',
    ]);
    assert.equal(byClass(entryOf(page, 'e'), 'finding').length + byClass(entryOf(page, 'e'), 'summary').length, 0);
    assert.equal(byClass(entryOf(page, 'i'), 'body')[0]!.textContent, 'Human review failed: The session ended: no answer.');
  };
  check();
  showEverything(page);
  check();
});

test('stream client: a stop in a round marks its row (Decide while it is the live one, and Answer for a question) and counts in the line above; a Report\'s Done section gives a published round its summary', async () => {
  const report = '# Report: T-1, iteration 1\n\n## Done\n\nThe greeting names the reader. It also says hello.\n\n## Checks\n\nnpm test: pass';
  const entries: Entry[] = [IMPLEMENT, { k: '3', ts: at(5), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['README.md'] },
    { k: '4', ts: at(6), it: 1, who: 'factory', t: 'prompt', kind: 'fix', fix_n: 1, task_changed: false, text: 'Fix 1', first: 'Fix 1', fix: '## Fix 1' },
    state('5', 'working', 'needs_human', 'max_turns', 'Turns.', 9)];
  const row = stopped('max_turns', { iteration: 1 });
  const page = await withEntries(row, detail(row), entries, (path) => (path === 'api/jobs/app/T-1/iterations/1/report' ? report : undefined));
  await page.flush();
  assert.deepEqual([headOf(page, 'Round 1').querySelector('.rsum')!.textContent, headOf(page, 'Round 2').querySelector('.rchips')!.textContent], ['The greeting names the reader.', 'Decide']);
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '2 rounds · 1 stop · 0 messages to the ticket');
  // The Report is read once. The card of the round's end offers it and does not repeat what it says.
  assert.equal(page.requests.filter((request) => request.path === 'api/jobs/app/T-1/iterations/1/report').length, 1);
  headOf(page, 'Round 1').click();
  assert.equal(byClass(entryOf(page, '3'), 'body')[0]!.textContent, 'Round 1 ended: 1 file changedOpen these changes cREADME.mdReport');
  // The job goes on: the stop is history, the row says stopped; the resolution shows in the round.
  page.streams.at(-1)!.emit('entries', { line: 4, entries: [state('6', 'needs_human', 'working', null, null, 10)] });
  await update(page, job('working', { iteration: 1 }));
  assert.equal(headOf(page, 'Round 2').querySelector('.rchips')!.textContent, 'stoppedWorking');
  assert.equal((entryOf(page, '6').children[2] as FakeElement).textContent, 'After the stop: Working · the Implementer starts');
  // While the factory works, the row says the same three words as the card and the head.
  for (const [now, word] of [['awaiting_review', 'In review'], ['preparing_mr', 'Writing the MR']] as const) {
    await update(page, job(now, { iteration: 1 }));
    assert.equal(headOf(page, 'Round 2').querySelector('.rchips')!.textContent, `stopped${word}`, now);
  }
  // A question of the Implementer asks for an answer.
  const asked = stopped('implementer_question', { iteration: 1 });
  const question = await withEntries(asked, detail(asked), [...entries.slice(0, 3), state('5', 'working', 'needs_human', 'implementer_question', 'Which one?', 9)]);
  assert.equal(headOf(question, 'Round 2').querySelector('.rchips')!.textContent, 'Answer');
});

// The line in the row of a published round 1 whose Report's Done section is the text `done`. The card of
// the round's end says none of it.
async function doneLineOf(done: string): Promise<string> {
  const row = job('awaiting_review', { iteration: 1 });
  const entries: Entry[] = [IMPLEMENT, { k: '3', ts: at(5), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['README.md'] }];
  const page = await withEntries(row, detail(row), entries, (path) => (path === 'api/jobs/app/T-1/iterations/1/report' ? `# Report: T-1, iteration 1\n\n## Done\n\n${done}\n\n## Checks\n\nnpm test: pass` : undefined));
  await page.flush();
  assert.equal(byClass(entryOf(page, '3'), 'body')[0]!.textContent, 'Round 1 ended: 1 file changedOpen these changes cREADME.mdReport');
  return headOf(page, 'Round 1').querySelector('.rsum')!.textContent;
}

test('stream client (SF-550): a round\'s row is the first sentence of its Report\'s Done section without a mark, of a list and of a paragraph, also one wrapped over two lines; a first text that ends with a colon goes on with the next', async () => {
  const lines: Array<[string, string]> = [
    ['- **Team page:** `team(team)` in `src/**/*.ts` reads\n  SF_TEAM_NAME once. It <b>caches</b> it.\n* The second.\n  - A sub-item.', 'Team page: team(team) in src/**/*.ts reads SF_TEAM_NAME once.'],
    ['12. The <b>sixth</b>.\n- The seventh.', 'The <b>sixth</b>.'],
    ['- **Changes:** \n  - `a.ts` is new. It greets.\n- More.', 'Changes: a.ts is new.'],
    ['- Only this:', 'Only this:'],
    ['**Changed:**\n- The greeting. It is new.\n- The page.', 'Changed: The greeting.'],
    ['The greeting names\nthe reader. It also says hello.\n\n- Not in the first paragraph.', 'The greeting names the reader.'],
  ];
  for (const [done, line] of lines) {
    assert.equal(await doneLineOf(done), line);
  }
});

test('stream client (SF-550): without a Report the row is the first line of the latest message that is neither empty nor a heading, plain; a message of headings alone gives its first', async () => {
  const lineOf = async (text: string): Promise<string> => {
    const row = job('working');
    return headOf(await withEntries(row, detail(row), [IMPLEMENT, { k: '3', ts: at(5), it: 1, who: 'implementer', t: 'text', text }]), 'Round 1').querySelector('.rsum')!.textContent;
  };
  assert.equal(await lineOf('# Report: T-1\n\n- **Done:** `sf_go` runs.\nMore.'), 'Done: sf_go runs.');
  assert.equal(await lineOf('\n\n## The `plan`\n\n### Steps'), 'The plan');
  assert.equal(await lineOf('Plain words.\n# Later'), 'Plain words.');
});

test('stream client (SF-550): a round that a merge conflict opened keeps the conflict prompt\'s sentence, in its row and its entry; only the preparation\'s own prompt is left out', async () => {
  const first = "The factory's rebase of T-1 onto origin/main (abc) stopped with conflicts in these files:";
  const prompt = (k: string, kind: string, line: string): Entry => ({ k, ts: at(5), it: 1, who: kind === 'mr' ? 'mr' : 'factory', t: 'prompt', kind, text: `${line}\n\n- README.md`, first: line, task_changed: false });
  const row = job('preparing_mr');
  const shown = async (...prompts: Entry[]): Promise<[string, string[]]> => {
    const page = await withEntries(row, detail(row), [IMPLEMENT, ...prompts]);
    return [headOf(page, 'MR preparation').querySelector('.rsum')!.textContent, nodes(page).map((node) => byClass(node, 'body')[0]!.textContent)];
  };
  const conflict = `The Implementer is asked to resolve the merge conflict ${first}`;
  const mr = prompt('3', 'mr', 'MR preparation for T-1 on main.');
  assert.deepEqual(await shown(prompt('3', 'conflict', first)), [first, [conflict]]);
  // The row says what the first prompt says; the preparation's says nothing there.
  assert.deepEqual(await shown(mr, prompt('4', 'conflict', first)), ['', ['MR preparation started', conflict]]);
  assert.deepEqual(await shown(mr, prompt('4', 'continue', 'Continue where you stopped.')), ['', ['MR preparation started']]);
});

test('stream client (SF-550): "placeholders removed" shows only with Show everything, as the gate level\'s note does; another note stays', async () => {
  const note = (k: string, text: string): Entry => ({ k, ts: at(5), it: 1, who: 'factory', t: 'note', text });
  const row = job('working');
  const page = await withEntries(row, detail(row), [IMPLEMENT, note('3', 'placeholders removed: .claude'), note('4', 'Codex gate: none, skipped (docs only)'), note('5', 'e2e: waits for the e2e lock, held by app/T-2')]);
  assert.deepEqual(keysIn(page, 'Round 1'), ['2', '5']);
  showEverything(page);
  assert.deepEqual(keysIn(page, 'Round 1'), ['2', '3', '4', '5']);
  assert.equal(byClass(entryOf(page, '3'), 'body')[0]!.textContent, 'placeholders removed: .claude');
  // The recorded line keeps its words; the tag beside it has the page's name for the check.
  assert.equal(byClass(entryOf(page, '4'), 'body')[0]!.textContent, 'Codex check level Codex gate: none, skipped (docs only)');
});

test('stream client: a job shown again reads its rounds\' Reports again: the page\'s cache is new, the Done summaries come back', async () => {
  const report = '# Report: T-1, iteration 1\n\n## Done\n\nThe greeting names the reader.\n';
  const reportPath = 'api/jobs/app/T-1/iterations/1/report';
  const entries: Entry[] = [IMPLEMENT, { k: '3', ts: at(5), it: 1, who: 'implementer', t: 'text', text: 'Last words.' }, { k: '4', ts: at(6), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['README.md'] }];
  const row = job('awaiting_review', { iteration: 1 });
  const page = await withEntries(row, detail(row), entries, (path) => (path === reportPath ? report : undefined));
  await page.flush();
  const summary = (): string => headOf(page, 'Round 1').querySelector('.rsum')!.textContent;
  const asked = (): number => page.requests.filter((request) => request.path === reportPath).length;
  assert.deepEqual([summary(), asked()], ['The greeting names the reader.', 1]);
  // Another job, then this one again.
  const other = { ...row, ticket: 'T-2', branch: 'T-2-demo' };
  page.streams.at(-1)!.emit('jobs', { jobs: [row, other] });
  page.location.hash = '#app/T-2';
  page.window.dispatch('hashchange');
  await page.flush();
  page.location.hash = '#app/T-1';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([summary(), asked()], ['The greeting names the reader.', 2]);
});

test('stream client: a round\'s row is a button with its state in aria-expanded; the focus stays on it, and on Show everything, while new entries draw the Stream again', async () => {
  const page = await withEntries(job('working', { iteration: 1 }), detail(job('working', { iteration: 1 })), STREAM);
  const head = (): FakeElement => headOf(page, 'Round 1');
  assert.deepEqual([head().tagName, head().dataset.round, head().getAttribute('aria-expanded')], ['BUTTON', 'r1', 'false']);
  head().focus();
  page.streams.at(-1)!.emit('entries', { line: 15, entries: [{ k: '15', ts: at(14), it: 2, who: 'mr', t: 'text', text: 'Writing it.' }] });
  assert.deepEqual([page.document.activeElement === head(), headOf(page, 'MR preparation').querySelector('.rsum')!.textContent], [true, 'Writing it.']);
  // A click (Enter or Space on the focused button) opens it; the focus stays.
  head().click();
  assert.deepEqual([head().getAttribute('aria-expanded'), page.document.activeElement === head()], ['true', true]);
  const toggle = (): FakeElement => page.$('rounds-bar').querySelector('[data-everything]')!;
  toggle().focus();
  toggle().click();
  assert.deepEqual([toggle().getAttribute('aria-checked'), page.document.activeElement === toggle()], ['true', true]);
});

test('stream client (SF-065): a prompt sent with images shows their names as one muted line under it; a prompt without images shows none', async () => {
  const entries: Entry[] = [
    state('0', null, 'starting'), state('1', 'starting', 'working'),
    { ...IMPLEMENT, images: ['1.png', 'form.gif'] },
    { k: '3', ts: at(3), it: 1, who: 'you', t: 'user', text: 'Look again.', task_changed: true, images: ['1.png'] },
    { k: '4', ts: at(4), it: 1, who: 'factory', t: 'prompt', kind: 'continue', text: 'Continue where you stopped.', first: 'Continue where you stopped.', task_changed: false },
  ];
  const page = await withEntries(job('working', { iteration: 1 }), detail(job('working', { iteration: 1 })), entries);
  const images = (k: string): string[] => entryOf(page, k).all().filter((element) => element.className === 'muted fs12' && element.textContent.startsWith('Images:')).map((element) => element.textContent);
  assert.deepEqual(images('2'), ['Images: 1.png, form.gif']);
  assert.deepEqual(images('3'), ['Images: 1.png']);
  // The continue prompt shows with Show everything only, without images.
  assert.equal(entryOf(page, '4') === undefined, true);
  showEverything(page);
  assert.deepEqual([images('2'), images('4')], [['Images: 1.png, form.gif'], []]);
});

test('stream client: the pages are read from line 0 until the end, then the live stream from the last next; a tool_result joins its tool by id in the same page, the next page and live', async () => {
  const pages = {
    0: { entries: [tool('0.0', 'a', 'Read a.ts'), result('0.1', 'a', '3 lines'), tool('1', 'b', 'Bash make')], next: 2, end: false },
    2: { entries: [result('2', 'b', 'failed: exit 2', true), tool('3', 'c', 'Grep x'), result('4', 'nobody', '1 line')], next: 5, end: true },
  };
  const page = await openJob(job('working'), detail(job('working')), pages);
  assert.deepEqual(page.requests.filter((request) => request.path.includes('/stream?')).map((request) => request.path), ['api/jobs/app/T-1/stream?from=0', 'api/jobs/app/T-1/stream?from=2']);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=5');
  // The last page came: the counts are no longer "loaded" ones. The tool calls show with Show everything.
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '1 round · 0 stops · 0 messages to the ticket');
  assert.deepEqual([nodes(page).length, roundOf(page, 'Round 1').querySelector('.rempty')!.textContent], [0, 'Nothing to read in this round yet. Show everything lists each step.']);
  showEverything(page);
  // No entry of its own for a result; a result without its tool is dropped.
  assert.deepEqual(nodes(page).map((node) => node.dataset.k), ['0.0', '1', '3']);
  const out = (k: string): FakeElement | null => entryOf(page, k).querySelector('.out');
  assert.deepEqual([out('0.0')!.textContent, out('0.0')!.className], ['→ 3 lines', 'out']);
  assert.deepEqual([out('1')!.textContent, out('1')!.className, entryOf(page, '1').className], ['→ failed: exit 2', 'out bad', 'e e-tool who-implementer err']);
  assert.equal(out('3'), null);
  // Live: a result for a tool of the pages joins it; new entries append.
  const live = page.streams.at(-1)!;
  live.emit('entries', { line: 5, entries: [result('5', 'c', '7 lines')] });
  assert.equal(out('3')!.textContent, '→ 7 lines');
  assert.deepEqual(nodes(page).map((node) => node.dataset.k), ['0.0', '1', '3']);
  live.emit('entries', { line: 6, entries: [tool('6.0', 'd', 'Edit b.ts'), result('6.1', 'd', '1 line')] });
  assert.deepEqual([nodes(page).map((node) => node.dataset.k), out('6.0')!.textContent], [['0.0', '1', '3', '6.0'], '→ 1 line']);
  // The expanded Output is the joined result.
  buttonIn(entryOf(page, '6.0'), 'Edit b.ts → 1 line').click();
  assert.deepEqual(byClass(entryOf(page, '6.0'), 'more')[0]!.children.map((child) => child.textContent), ['Input', '{\n  "command": "Edit b.ts"\n}', 'Output', 'output of d']);

  // A reconnect resumes at the next line to read; an entry already shown is ignored.
  live.emit('error');
  assert.equal(page.tick(3000), 1);
  const again = page.streams.at(-1)!;
  assert.equal(again.url, 'api/stream?job=app%2FT-1&from=7');
  again.emit('entries', { line: 6, entries: [tool('6.0', 'd', 'Edit b.ts')] });
  again.emit('entries', { line: 7, entries: [{ k: '7', ts: at(9), it: 1, who: 'implementer', t: 'text', text: 'Done.' }] });
  assert.deepEqual(nodes(page).map((node) => node.dataset.k), ['0.0', '1', '3', '6.0', '7']);
  again.emit('error');
  page.tick(3000);
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=8');
});

// ---------- The place in the record ----------

// A page of the Stream that is read once the test releases it.
class HeldPage extends Blob {
  #resolve: (text: string) => void = () => undefined;
  readonly #text = new Promise<string>((resolve) => (this.#resolve = resolve));
  override text(): Promise<string> {
    return this.#text;
  }
  release(entries: Entry[]): void {
    this.#resolve(JSON.stringify({ entries, next: entries.length, end: true }));
  }
}
const LONG = 1000;
const WINDOW = 100;
// The shared scroll with a record higher than the window. A scroll as the reader makes it.
const longScroll = (page: Page): FakeElement => Object.assign(page.$('job-scroll'), { scrollHeight: LONG, clientHeight: WINDOW });
function scrollTo(page: Page, top: number): void {
  page.$('job-scroll').scrollTop = top;
  page.$('job-scroll').dispatch('scroll');
}
const opened = (page: Page): boolean => page.$('streamwrap').dataset.streamOpened !== undefined;
const said = (k: string, it = 1, text = `Text ${k}.`): Entry => ({ k, ts: at(Number(k)), it, who: 'implementer', t: 'text', text });
const live = (page: Page, line: number, ...entries: Entry[]): void => page.streams.at(-1)!.emit('entries', { line, entries });

test('stream client: the Stream opens at its end while the job works or waits for a limit, at the card of the present stop, and at the top otherwise; a record that cannot be read opens at its end', async () => {
  const limit = { limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' }, paused: { from: 'working', step: 'turn', at: at(4) } };
  const moved = [state('0', null, 'starting'), state('1', 'starting', 'working'), said('2')];
  const stop = [...moved, state('3', 'working', 'needs_human', 'max_turns', 'x', 9)];
  const STOP = 'the stop';
  for (const [row, entries, expected] of [
    [job('working'), moved, LONG], [job('awaiting_review'), moved, LONG], [job('waiting_limit', limit), moved, LONG],
    [stopped('max_turns', {}), stop, STOP], [stopped('implementer_question', {}), [...moved, state('3', 'working', 'needs_human', 'implementer_question', 'Which one?', 9)], STOP],
    // The present stop is not among the pages, or they could not be read: its card stands there from the detail.
    [stopped('max_turns', {}), moved, STOP], [stopped('max_turns', {}), null, STOP], [job('paused', { paused: limit.paused }), null, LONG],
    [job('paused', { paused: limit.paused }), moved, 0], [job('ready_for_human_review'), moved, 0], [job('handed_over'), moved, 0], [job('pushed'), moved, 0], [job('aborted'), moved, 0], [job('failed'), moved, 0],
  ] as Array<[Row, Entry[] | null, number | string]>) {
    const held = new HeldPage();
    const page = await openJob(row, detail(row), entries === null ? { 0: { not: 'a page' } } : { 0: held }, () => undefined, undefined, undefined, longScroll);
    const name = `${row.state} ${String(row.stop_code)} ${entries?.length}`;
    if (entries !== null) {
      // Nothing moves before the record is read. The page's own first focus is on the record.
      assert.deepEqual([page.$('job-scroll').scrollTop, opened(page), page.document.activeElement === page.$('streamwrap')], [0, false, true], name);
      held.release(entries);
      await page.flush();
    }
    assert.equal(opened(page), true, name);
    if (expected === STOP) {
      // The detail comes with the job's own live stream, which opens when the record is read.
      page.streams.at(-1)!.emit('job', detail(row));
      assert.deepEqual([page.$('stopblock').scrolledIntoView > 0, page.$('stream').children.at(-1) === page.$('stopblock').closest('li')], [true, true], name);
    } else {
      assert.equal(page.$('job-scroll').scrollTop, expected, name);
    }
    assert.equal(page.$('new-entries').hidden, true, name);
  }
});

test('stream client: a reader who scrolls, presses a key or clicks into a field before the record is read stays where he is', async () => {
  const row = job('working');
  const ways: Array<[string, number, (page: Page) => void]> = [
    ['a scroll', 40, (page) => scrollTo(page, 40)],
    ['a key that types nothing', 0, (page) => page.key('Shift')],
    ['a press in the message field', 0, (page) => page.$('msg').dispatch('pointerdown')],
    ['a click into the message field', 0, (page) => page.$('msg').dispatch('click')],
  ];
  for (const [name, top, act] of ways) {
    const held = new HeldPage();
    const page = await openJob(row, detail(row), { 0: held }, () => undefined, undefined, undefined, longScroll);
    act(page);
    held.release([state('0', null, 'starting'), said('1')]);
    await page.flush();
    assert.deepEqual([page.$('job-scroll').scrollTop, opened(page), nodes(page).length > 0], [top, true, true], name);
    // The entries of the pages are no new ones, and what comes live is.
    assert.equal(page.$('new-entries').hidden, true, name);
    live(page, 2, said('2'));
    assert.deepEqual([page.$('job-scroll').scrollTop, page.$('new-entries').hidden], [top, false], name);
  }
  // A click elsewhere is no reason to stay.
  const held = new HeldPage();
  const page = await openJob(row, detail(row), { 0: held }, () => undefined, undefined, undefined, longScroll);
  page.$('job-unusual').click();
  held.release([state('0', null, 'starting'), said('1')]);
  await page.flush();
  assert.equal(page.$('job-scroll').scrollTop, LONG);
});

test('stream client: Decide on the Board leads to a stop that comes late, from the record, live or with the job\'s detail; a reader who scrolls, presses a key or clicks into a field before it comes stays where he is', async (t) => {
  const jumps = t.mock.method(FakeElement.prototype, 'scrollIntoView');
  const row = stopped('gate_rounds', { gate_fixes: 3, stop: { items: [{}], saves_lines: null } });
  const shown = detail(row, { iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })] });
  const before = [state('0', null, 'starting'), state('1', 'starting', 'working'), said('2')];
  const stop = state('3', 'working', 'needs_human', 'gate_rounds', 'x', 9);
  // The click on the Board, and then what the stop waits for.
  const press = (page: Page): void => page.$('cols').querySelector('[data-focus="stop"]')!.click();
  const board = (page: Page): void => {
    longScroll(page);
    page.location.hash = '#board';
  };
  const lates: Array<[string, () => Promise<[Page, () => unknown]>]> = [
    ['the record', async () => {
      const held = new HeldPage();
      const page = await openJob(row, shown, { 0: held }, () => undefined, undefined, undefined, board);
      press(page);
      await page.flush();
      // The job's own live stream, which brings its detail, opens when the record is read.
      return [page, async () => {
        held.release([...before, stop]);
        await page.flush();
        page.streams.at(-1)!.emit('job', shown);
      }];
    }],
    ['the live stream', async () => {
      const page = await openJob(row, shown, { 0: { entries: before, next: 3, end: true } }, () => undefined, undefined, undefined, board);
      press(page);
      await page.flush();
      jumps.mock.resetCalls();
      page.streams.at(-1)!.emit('job', shown);
      // The detail brings the card. The entry that comes later is no second move.
      assert.ok(jumps.mock.calls.some((call) => (call.this as FakeElement).id === 'stopblock'));
      return [page, () => live(page, 3, stop)];
    }],
    ['the detail', async () => {
      const page = await openJob(row, shown, { 0: { entries: [...before, stop], next: 4, end: true } }, () => undefined, { held: true }, undefined, board);
      press(page);
      await page.flush();
      return [page, () => page.streams.at(-1)!.emit('job', shown)];
    }],
  ];
  const ways: Array<[string, (page: Page) => void]> = [
    ['nothing', () => undefined],
    ['a scroll', (page) => scrollTo(page, 40)],
    ['a scroll without its event yet', (page) => (page.$('job-scroll').scrollTop = 40)],
    ['a key that types nothing', (page) => page.key('Shift')],
    ['a press in a field', (page) => page.$('msg').dispatch('pointerdown')],
  ];
  for (const [late, open] of lates) {
    for (const [way, act] of ways) {
      const [page, come] = await open();
      const name = `${way}, then ${late}`;
      assert.equal(page.location.hash, '#app/T-1', name);
      act(page);
      const top = page.$('job-scroll').scrollTop;
      jumps.mock.resetCalls();
      await come();
      await page.flush();
      const jumped = jumps.mock.calls.some((call) => (call.this as FakeElement).id === 'stopblock');
      // Until the detail brings the card, the page waits for it at the end of the record.
      assert.deepEqual([jumped, page.$('job-scroll').scrollTop], [way === 'nothing' && late !== 'the live stream', way === 'nothing' && late === 'the record' ? LONG : top], name);
    }
  }
});

test('stream client: Answer or Decide on the Board leads to the field of a question or an ordinary error when the detail comes late; a reader who scrolls, presses a key or clicks into a field before it comes keeps the place and the focus', async (t) => {
  const jumps = t.mock.method(FakeElement.prototype, 'scrollIntoView');
  const before = [state('0', null, 'starting'), state('1', 'starting', 'working'), said('2')];
  const ways: Array<[string, (page: Page) => void]> = [
    ['nothing', () => undefined],
    ['a scroll', (page) => scrollTo(page, 40)],
    ['a scroll without its event yet', (page) => (page.$('job-scroll').scrollTop = 40)],
    ['a key that types nothing', (page) => page.key('Shift')],
    ['a press in a field', (page) => page.$('msg').dispatch('pointerdown')],
  ];
  for (const [code, message] of [['workflow_question', 'Shall it go out?'], ['serve_restarted', 'The first line.']] as const) {
    for (const [way, act] of ways) {
      const name = `${code}, ${way}`;
      const row = stopped(code, { message });
      const entries = [...before, state('3', 'working', 'needs_human', code, message, 9)];
      const page = await openJob(row, detail(row), { 0: { entries, next: 4, end: true } }, () => undefined, { held: true }, undefined, (each) => {
        longScroll(each);
        each.location.hash = '#board';
      });
      page.$('cols').querySelector('[data-focus="composer"]')!.click();
      await page.flush();
      assert.deepEqual([page.location.hash, opened(page), page.document.getElementById('stopblock')], ['#app/T-1', true, null], name);
      act(page);
      const [top, focused] = [page.$('job-scroll').scrollTop, page.document.activeElement];
      jumps.mock.resetCalls();
      page.streams.at(-1)!.emit('job', detail(row));
      await page.flush();
      const jumped = jumps.mock.calls.some((call) => (call.this as FakeElement).id === 'stopblock');
      const untouched = way === 'nothing';
      assert.deepEqual([jumped, page.$('job-scroll').scrollTop, page.document.activeElement === (untouched ? page.$('msg') : focused)], [untouched, top, true], name);
    }
  }
});

test('stream client: a redraw keeps the decision in sight after its opening, also when the record became shorter; a reader who went on to the end in one movement stays there', async (t) => {
  const STOP_TOP = 500;
  const row = stopped('gate_rounds', { gate_fixes: 3, stop: { items: [{}], saves_lines: null } });
  const shown = detail(row, { iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })] });
  const entries = [state('0', null, 'starting'), state('1', 'starting', 'working'), said('2'), state('3', 'working', 'needs_human', 'gate_rounds', 'x', 9)];
  const ways: Array<[string, (page: Page) => void, number]> = [
    ['nothing', () => undefined, STOP_TOP],
    // The browser puts the scroll at the new end by itself.
    ['a shorter record', (page) => {
      page.$('job-scroll').scrollHeight = 400;
      scrollTo(page, 400 - WINDOW);
      page.$('job-scroll').scrollHeight = LONG;
    }, STOP_TOP],
    ['a scroll down to the end', (page) => scrollTo(page, LONG - WINDOW), LONG - WINDOW],
    ['a scroll down to the end without its event yet', (page) => (page.$('job-scroll').scrollTop = LONG - WINDOW), LONG - WINDOW],
  ];
  for (const [way, act, top] of ways) {
    const page = await openJob(row, shown, { 0: { entries, next: 4, end: true } }, () => undefined, undefined, undefined, longScroll);
    const scroll = page.$('job-scroll');
    const jumps = t.mock.method(FakeElement.prototype, 'scrollIntoView', function (this: FakeElement) {
      if (this.id === 'stopblock') {
        scroll.scrollTop = STOP_TOP;
      }
    });
    // The page itself brings the card into view.
    page.streams.at(-1)!.emit('job', shown);
    assert.equal(scroll.scrollTop, STOP_TOP, way);
    act(page);
    page.streams.at(-1)!.emit('job', shown);
    assert.equal(scroll.scrollTop, top, way);
    jumps.mock.restore();
  }
});

test('stream client: the page holds the stop of its opening alone: when the job goes on and stops again, a reader away from the end keeps the place and New entries leads on, and one at the end follows', async (t) => {
  const asks = (updated: number): Row => stopped('workflow_question', { message: 'Shall it go out?', updated_at: at(updated) });
  const question = (k: string): Entry => state(k, 'running_step', 'needs_human', 'workflow_question', 'Shall it go out?', Number(k));
  const goesOn = [state('3', 'needs_human', 'running_step'), said('4')];
  const entries = [state('0', null, 'starting'), said('1'), question('2')];
  const tell = (page: Page, row: Row): void => {
    page.streams.at(-1)!.emit('jobs', { jobs: [row] });
    page.streams.at(-1)!.emit('job', detail(row));
  };
  const ways: Array<[string, (page: Page) => void]> = [
    ['the job is seen at work between the stops', (page) => {
      tell(page, job('running_step'));
      live(page, 3, ...goesOn);
      // The job stops before the entry of its new stop is there.
      tell(page, asks(5));
      live(page, 5, question('5'));
    }],
    ['the record comes before the detail', (page) => {
      live(page, 3, ...goesOn, question('5'));
      // The card stands for the stop of the detail, so the new one is only to read until the detail names it.
      assert.deepEqual([page.$('stopblock').closest('li.e')!.dataset.k, entryOf(page, '5').querySelector('button')], ['2', null]);
      tell(page, asks(5));
    }],
  ];
  for (const [way, goOn] of ways) {
    for (const [top, expected] of [[500, 500], [LONG - WINDOW, LONG]] as const) {
      const name = `${way}, from ${top}`;
      const page = await openJob(asks(2), detail(asks(2)), { 0: { entries, next: 3, end: true } }, () => undefined, undefined, undefined, longScroll);
      const scroll = page.$('job-scroll');
      // The new stop stands elsewhere, and the reader has touched nothing.
      const jumps = t.mock.method(FakeElement.prototype, 'scrollIntoView', function (this: FakeElement) {
        if (this.id === 'stopblock') {
          scroll.scrollTop = this.closest('li.e')!.querySelector('.ts')!.textContent === '12:02' ? top : 700;
        }
      });
      tell(page, asks(2));
      assert.equal(scroll.scrollTop, top, `the page holds the first stop: ${name}`);
      goOn(page);
      assert.equal(page.$('stream').querySelector('#stopblock')!.closest('li.e')!.dataset.k, '5', name);
      assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden], [expected, expected === LONG], name);
      tell(page, asks(5));
      assert.equal(scroll.scrollTop, expected, `drawn again: ${name}`);
      page.$('new-entries').click();
      assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden], [LONG, true], name);
      jumps.mock.restore();
    }
  }
});

test('stream client: a reader at the end follows new entries; away from it the place is kept and New entries leads to the end, goes there, and leaves the focus on the record; a joined result, a hidden entry and one of a folded round are none', async () => {
  const row = job('working', { iteration: 2 });
  const changes: Entry = { k: '1', ts: at(1), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['src/a.ts'] };
  const entries = [{ ...IMPLEMENT, k: '0' }, changes, { ...IMPLEMENT, k: '2', kind: 'fix', fix_n: 1, fix: '## Fix 1' }, testRun('3', 2), said('4', 2)];
  const page = await openJob(row, detail(row), { 0: { entries, next: 5, end: true } }, () => undefined, undefined, undefined, longScroll);
  const button = page.$('new-entries');
  const scroll = page.$('job-scroll');
  live(page, 5, said('5', 2));
  assert.deepEqual([scroll.scrollTop, button.hidden], [LONG, true]);
  scrollTo(page, 200);
  // A tool call shows with Show everything only; the result of the tests joins their run; Round 1 is folded.
  live(page, 6, tool('6', 'b', 'Bash npm run lint'));
  live(page, 7, testRunEnd('7', 2));
  assert.equal(entryOf(page, '3').querySelector('.line')!.textContent, 'Tests passed after 2 min');
  assert.equal(headOf(page, 'Round 1').getAttribute('aria-expanded'), 'false');
  live(page, 8, { k: '8', ts: at(8), it: 1, who: 'codex', t: 'verdict', verdict: 'clean', effective: 'clean', summary: 'Fine.', items: [] });
  assert.match(headOf(page, 'Round 1').textContent, /Codex/);
  assert.deepEqual([scroll.scrollTop, button.hidden, headOf(page, 'Round 1').getAttribute('aria-expanded')], [200, true, 'false']);
  live(page, 9, said('9', 2));
  assert.deepEqual([scroll.scrollTop, button.hidden, button.textContent], [200, false, 'New entries']);
  button.focus();
  button.click();
  assert.deepEqual([scroll.scrollTop, button.hidden, page.document.activeElement === page.$('streamwrap')], [LONG, true, true]);
  // It goes away too for a reader who scrolls there.
  scrollTo(page, 200);
  live(page, 10, said('10', 2));
  assert.equal(button.hidden, false);
  scrollTo(page, LONG - WINDOW);
  assert.equal(button.hidden, true);
});

test('stream client: after a later page that cannot be read, what the live stream brings from there counts as new, a hidden entry and a joined result aside', async () => {
  const row = job('working');
  const page = await openJob(row, detail(row), { 0: { entries: [testRun('0'), said('1')], next: 2, end: false }, 2: { not: 'a page' } }, () => undefined, undefined, undefined, longScroll);
  const shown = (): string[] => nodes(page).map((node) => node.dataset.k!);
  const run = (): string => entryOf(page, '0').querySelector('.line')!.textContent;
  assert.equal(page.$('job-scroll').scrollTop, LONG, 'the record that could not be read opens at its end');
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=2');
  assert.deepEqual([shown(), run()], [['0', '1'], 'Tests running']);
  const button = page.$('new-entries');
  scrollTo(page, 200);
  live(page, 2, tool('2', 'b', 'Bash npm run lint'));
  assert.deepEqual([shown(), button.hidden], [['0', '1'], true], 'an entry that the Stream does not show');
  live(page, 3, testRunEnd('3'));
  assert.deepEqual([shown(), run(), button.hidden], [['0', '1'], 'Tests passed after 2 min', true], 'a result that joins an entry already shown');
  live(page, 4, said('4'));
  assert.deepEqual([shown(), button.hidden, page.$('job-scroll').scrollTop], [['0', '1', '4'], false, 200]);
});

// ---------- The history of a finished workflow without an Implementer ----------

const OWN_ATTEMPTS = ['20261101T100100000Z-00000001', '20261101T100200000Z-00000002', '20261101T100300000Z-00000003'] as const;
const comment = (text: string) => ({ severity: 'advice', path: null, line: null, text, source: 'usability' });
const OWN_COMMENTS = [comment('[change] Name the audience.'), comment('Two of them differ.')];
// A visit of a step in the Stream, and its saved result in the detail.
const ownVisit = (k: string, step: string, attempt: string, extra: Record<string, unknown> = {}): Entry =>
  ({ k, ts: at(Number(k)), it: 0, who: 'claude', t: 'own_step', step, summary: `Visit ${k}.`, comments: 2, to_fix: 0, error: null, findings: OWN_COMMENTS, attempt, ...extra });
const ownSaved = (step: string, attempt: string) => ({
  schema_version: 1, step: 'skill', step_id: step, attempt, iteration: 0, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: OWN_COMMENTS, omissions: [], evidence: [],
  metrics: { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'advisory' }, own: { error: null },
});
// usability ran twice and said nothing the second time, then structure gave the last words.
const HISTORY: Entry[] = [
  { k: '0', ts: at(0), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  ownVisit('1', 'usability', OWN_ATTEMPTS[0]), ownVisit('2', 'usability', OWN_ATTEMPTS[1], { summary: '' }), ownVisit('3', 'structure', OWN_ATTEMPTS[2]),
];
const FINISHED = job('completed', { iteration: 0, own_workflow: { result: 'It holds.' } });
function finishedDetail(row: Row = FINISHED): ReturnType<typeof detail> {
  const steps = ['usability', 'structure'].map((id, index) => ({ id, kind: 'skill', state: row.state === 'completed' || index === 0 ? 'passed' : 'running', visits: 2 - index, edges: [] }));
  const visits = [{ step: 'usability', iteration: 0, attempt: OWN_ATTEMPTS[1], said: false }, { step: 'structure', iteration: 0, attempt: OWN_ATTEMPTS[2], said: true }];
  return detail(row, { iterations: [], own_steps: { steps, current: row.state === 'completed' ? null : 1, alone: true, visits }, review_results: [ownSaved('usability', OWN_ATTEMPTS[1]), ownSaved('structure', OWN_ATTEMPTS[2])] });
}
const onePage = (entries: Entry[]): Record<number, unknown> => ({ 0: { entries, next: entries.length, end: true } });
const stepsHead = (page: Page): FakeElement => headOf(page, 'Workflow steps');
const stepsOpen = (page: Page): boolean => roundOf(page, 'Workflow steps').classList.contains('open');
const cardHead = (page: Page): string => page.$('last-review').querySelector('.bh')!.textContent;
const earlier = (page: Page): FakeElement => page.$('last-review').querySelector('.also')!;
const everythingKept = (kept: Map<string, string>): Record<string, unknown> =>
  ({ localStorage: { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value), removeItem: (name: string) => void kept.delete(name) } });

test('stream client: a finished workflow without an Implementer opens at its Result with its steps folded, and what the reader opens or folds stays on a redraw; the next opening folds them again', async () => {
  const page = await openJob(FINISHED, finishedDetail(), onePage(HISTORY), undefined, undefined, undefined, longScroll);
  assert.deepEqual([cardHead(page), stepsOpen(page), stepsHead(page).querySelector('.rsum')!.textContent, nodes(page).length, page.$('job-scroll').scrollTop], ['Result: Structurethe last of 1 step · 2 comments', false, '2 of 2 steps done', 0, 0]);
  const redraw = (cost: number): Promise<void> => update(page, { ...FINISHED, cost_usd: cost }, finishedDetail({ ...FINISHED, cost_usd: cost, updated_at: at(5 + cost) }));
  await redraw(1);
  assert.equal(stepsOpen(page), false);
  stepsHead(page).click();
  assert.deepEqual([stepsOpen(page), keysIn(page, 'Workflow steps')], [true, ['0', '1', '2', '3']]);
  // The comments of the history have the tag of their kind, and one without a mark what it had.
  assert.deepEqual(entryOf(page, '1').querySelectorAll('li.finding').map(commentParts), [['Change', undefined, 'Name the audience.'], [undefined, 'advice', 'Two of them differ.']]);
  await redraw(2);
  live(page, 4, ownVisit('4', 'structure', '20261101T100400000Z-00000004'));
  assert.equal(stepsOpen(page), true);
  stepsHead(page).click();
  await redraw(3);
  assert.equal(stepsOpen(page), false);
  stepsHead(page).click();
  page.location.hash = '#board';
  page.window.dispatch('hashchange');
  page.location.hash = '#app/T-1';
  page.window.dispatch('hashchange');
  await page.flush();
  page.streams.at(-1)!.emit('job', finishedDetail());
  await page.flush();
  assert.deepEqual([cardHead(page).startsWith('Result: Structure'), stepsOpen(page)], [true, false]);
});

test('stream client: Show everything that was on before leaves the steps of a finished workflow folded; turned on it opens them, and turned off it leaves them as they are', async () => {
  const page = await openJob(FINISHED, finishedDetail(), onePage(HISTORY), undefined, undefined, everythingKept(new Map([['sf-stream-show-everything', 'on']])));
  const switched = (): string | null => page.$('rounds-bar').querySelector('[data-everything]')!.getAttribute('aria-checked');
  const turned: Array<[string | null, boolean]> = [[switched(), stepsOpen(page)]];
  for (const act of [() => showEverything(page), () => showEverything(page), () => stepsHead(page).click(), () => showEverything(page)]) {
    act();
    turned.push([switched(), stepsOpen(page)]);
  }
  // On and folded at the opening; off; on opens; folded by hand; off keeps the fold.
  assert.deepEqual(turned, [['true', false], ['false', false], ['true', true], ['true', false], ['false', false]]);
  await update(page, { ...FINISHED, cost_usd: 9 }, finishedDetail({ ...FINISHED, cost_usd: 9 }));
  assert.equal(stepsOpen(page), false);
});

test('stream client: when a page of the Stream cannot be read the Result stands above what there is, and the record opens at its end', async () => {
  for (const pages of [{ 0: { not: 'a page' } }, { 0: { entries: HISTORY.slice(0, 2), next: 2, end: false }, 2: { not: 'a page' } }] as Array<Record<number, unknown>>) {
    const page = await openJob(FINISHED, finishedDetail(), pages, undefined, undefined, undefined, longScroll);
    const what = `${Object.keys(pages).length} pages`;
    assert.deepEqual([cardHead(page), page.$('last-review').hidden, opened(page), page.$('job-scroll').scrollTop], ['Result: Structurethe last of 1 step · 2 comments', false, true, LONG], what);
    // What cannot be linked is named all the same.
    assert.deepEqual([earlier(page).textContent, earlier(page).querySelector('a')], ['Usability: 2 comments', null], what);
    assert.deepEqual(rounds(page).map((round) => round.classList.contains('open')), what === '1 pages' ? [] : [false], what);
  }
});

test('stream client: a late detail of a finished workflow puts the Result above and folds the steps, but leaves a reader who has begun to read them where he is', async () => {
  for (const reads of [false, true]) {
    const pages = onePage(HISTORY);
    const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [FINISHED] } : path.endsWith('/stream?from=0') ? pages[0] : undefined));
    page.location.hash = '#app/T-1';
    page.document.dispatch('DOMContentLoaded');
    longScroll(page);
    await page.flush();
    page.streams.at(-1)!.emit('jobs', { jobs: [FINISHED] });
    await page.flush();
    assert.deepEqual([page.$('last-review').hidden, stepsOpen(page), opened(page)], [true, true, true]);
    if (reads) {
      scrollTo(page, 40);
    }
    page.streams.at(-1)!.emit('job', finishedDetail());
    await page.flush();
    assert.deepEqual([cardHead(page).startsWith('Result: Structure'), stepsOpen(page), page.$('job-scroll').scrollTop], [true, reads, reads ? 40 : 0], String(reads));
  }
});

test('stream client: the steps of a workflow that ends while the page is open stay as they stood under its Result', async () => {
  const running = job('running_step', { iteration: 0, early_step: true, own_workflow: { result: null } });
  for (const folded of [false, true]) {
    const page = await openJob(running, finishedDetail(running), onePage(HISTORY));
    if (folded) {
      stepsHead(page).click();
    }
    await update(page, FINISHED, finishedDetail());
    assert.deepEqual([cardHead(page).startsWith('Result: Structure'), stepsOpen(page)], [true, !folded], String(folded));
  }
});

test('stream client: the line of an earlier step is plain text until the Stream has exactly that visit, then a link that opens the steps and puts the focus on the visit', async () => {
  const early = HISTORY.filter(({ k }) => k !== '2');
  const page = await openJob(FINISHED, finishedDetail(), onePage(early));
  // The other visit of the same step has the same number of comments.
  assert.deepEqual([earlier(page).textContent, earlier(page).querySelector('a')], ['Usability: 2 comments', null]);
  live(page, 4, ownVisit('4', 'usability', OWN_ATTEMPTS[1], { it: 1 }));
  await page.flush();
  assert.equal(earlier(page).querySelector('a'), null, 'the same visit of another round');
  live(page, 5, ownVisit('5', 'usability', OWN_ATTEMPTS[1], { summary: '' }));
  await page.flush();
  const link = earlier(page).querySelector('a')!;
  assert.deepEqual([link.textContent, link.href, stepsOpen(page)], ['Usability: 2 comments', '#app/T-1', false]);
  link.focus();
  link.click();
  await page.flush();
  assert.deepEqual([stepsOpen(page), page.document.activeElement === entryOf(page, '5'), page.location.hash], [true, true, '#app/T-1']);
});

test('stream client: the place of the Stream stays while another tab is open, also at the end, and what comes meanwhile stands behind New entries; the first visit is the opening', async () => {
  const row = job('working');
  const goto = async (page: Page, screen: string): Promise<void> => {
    page.$('jhead').querySelector(`[data-goto="${screen}"]`)!.click();
    await page.flush();
  };
  for (const top of [200, LONG - WINDOW]) {
    const page = await openJob(row, detail(row), { 0: { entries: [said('0')], next: 1, end: true } }, () => undefined, undefined, undefined, longScroll);
    scrollTo(page, top);
    await goto(page, 'changes');
    live(page, 1, said('1'));
    // The tab that is hidden loses its scroll in a browser.
    page.$('job-scroll').scrollTop = 0;
    Object.assign(page.$('job-scroll'), { scrollHeight: 1300 });
    await goto(page, 'stream');
    assert.deepEqual([page.$('job-scroll').scrollTop, page.$('new-entries').hidden], [top, false]);
    page.$('new-entries').click();
    assert.deepEqual([page.$('job-scroll').scrollTop, page.$('new-entries').hidden], [1300, true]);
  }
  const page = await openJob(row, detail(row), { 0: { entries: [said('0')], next: 1, end: true } }, () => undefined, undefined, undefined, (made) => {
    longScroll(made);
    made.location.hash = '#app/T-1/changes';
  });
  live(page, 1, said('1'));
  assert.deepEqual([opened(page), page.$('new-entries').hidden], [false, true]);
  await goto(page, 'stream');
  assert.deepEqual([page.$('job-scroll').scrollTop, opened(page), page.$('new-entries').hidden], [LONG, true, true]);
});

test('stream client: while the Implementer works the message row stands alone in one line; it keeps its placeholder and its words, and other states have their sentence', async () => {
  const page = await openJob(job('working'));
  const msg = page.$('msg') as FakeElement & { placeholder: string };
  const composer = (): [boolean, boolean] => [page.$('composer').classList.contains('one-line'), page.$('composer-sentence').hidden];
  assert.deepEqual([composer(), msg.placeholder], [[true, true], 'Message the Implementer; it reads it after the command it runs now, and nothing is stopped (Ctrl+Enter sends)']);
  msg.focus();
  msg.value = 'Mind the footer.';
  msg.dispatch('input');
  page.$('streamwrap').focus();
  await update(page, job('working', { cost_usd: 2 }));
  assert.deepEqual([composer(), msg.value, act(page, 'Send').disabled], [[true, true], 'Mind the footer.', false]);
  act(page, 'Send').click();
  await page.flush();
  assert.deepEqual(sent(page), [['say', { message: 'Mind the footer.' }]]);
  await update(page, job('awaiting_review'));
  assert.deepEqual(composer(), [false, false]);
});

test('stream client: a page that cannot be read leaves the rest to the live stream, the counts "loaded"; the view follows new entries only when it was at the bottom', async () => {
  const page = await openJob(job('working'), detail(job('working')), {}, (path) => (path.includes('/stream?') ? { not: 'a page' } : undefined));
  // A page without next: the live stream from line 0, every line from there.
  assert.equal(page.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=0');
  showEverything(page);
  const wrap = page.$('job-scroll');
  Object.assign(wrap, { scrollHeight: 1000, clientHeight: 100, scrollTop: 900 });
  page.streams.at(-1)!.emit('entries', { line: 0, entries: [state('0', null, 'starting')] });
  assert.equal(wrap.scrollTop, 1000);
  wrap.scrollTop = 200;
  page.streams.at(-1)!.emit('entries', { line: 1, entries: [state('1', 'starting', 'working')] });
  assert.equal(wrap.scrollTop, 200);
  assert.deepEqual(nodes(page).map((node) => node.dataset.k), ['0', '1']);
  assert.equal(page.$('rounds-bar').querySelector('.rcount')!.textContent, '1 round loaded · 0 stops · 0 messages to the ticket');
});

test('stream client: j and k select an entry, G the last; Enter and a click toggle a tool line; a long text is clamped at 8 lines with Show all', async () => {
  const long = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');
  const entries = [state('0', null, 'starting'), tool('1', 't', 'Bash ls'), result('2', 't', '2 lines'), { k: '3', ts: at(4), it: 1, who: 'implementer', t: 'text', text: long }];
  const page = await withEntries(job('working'), detail(job('working')), entries);
  showEverything(page);
  page.key('j');
  assert.deepEqual(sel(page), ['0']);
  page.key('j');
  assert.deepEqual(sel(page), ['1']);
  assert.equal(entryOf(page, '1').scrolledIntoView, 1);
  // Enter toggles the selected entry: its Input and Output.
  page.key('Enter');
  assert.deepEqual([entryOf(page, '1').className, sel(page)], ['e e-tool who-implementer open sel', ['1']]);
  assert.deepEqual(byClass(entryOf(page, '1'), 'lbl').map((label) => label.textContent), ['Input', 'Output']);
  page.key('Enter');
  assert.deepEqual([entryOf(page, '1').className, byClass(entryOf(page, '1'), 'more').length], ['e e-tool who-implementer sel', 0]);
  // A click on the line toggles it as well.
  entryOf(page, '1').querySelector('button.line')!.click();
  assert.equal(byClass(entryOf(page, '1'), 'more').length, 1);
  entryOf(page, '1').querySelector('button.line')!.click();
  assert.equal(byClass(entryOf(page, '1'), 'more').length, 0);
  page.key('G');
  assert.deepEqual(sel(page), ['3']);
  page.key('k');
  page.key('k');
  page.key('k');
  assert.deepEqual(sel(page), ['0']);
  // A click on an entry selects it.
  byClass(entryOf(page, '3'), 'prose')[0]!.click();
  assert.deepEqual(sel(page), ['3']);
  // Clamped: Show all 12 lines, then Show less.
  assert.equal(entryOf(page, '3').className, 'e e-text who-implementer clamp sel');
  buttonIn(entryOf(page, '3'), 'Show all 12 lines').click();
  assert.equal(entryOf(page, '3').className, 'e e-text who-implementer open sel');
  page.key('Enter');
  assert.ok(buttonIn(entryOf(page, '3'), 'Show all 12 lines') !== undefined);
  // A verdict's whole summary and a prompt's text behind their toggles.
  page.streams.at(-1)!.emit('entries', { line: 4, entries: [{ k: '4', ts: at(5), it: 1, who: 'codex', t: 'verdict', verdict: 'clean', effective: 'clean', summary: 'Fine.', items: [] }, { ...IMPLEMENT, k: '5' }] });
  assert.equal(byClass(entryOf(page, '4'), 'verdict')[0]!.className, 'verdict clean');
  buttonIn(entryOf(page, '4'), 'Show the whole summary').click();
  assert.deepEqual([byClass(entryOf(page, '4'), 'block')[0]!.className, buttonIn(entryOf(page, '4'), 'Show less') !== undefined], ['block', true]);
  buttonIn(entryOf(page, '5'), 'prompt').click();
  assert.deepEqual(byClass(entryOf(page, '5'), 'raw').map((pre) => pre.textContent), ['/implement .software-factory/T-1.md']);
});

test('stream client: a path link opens Changes at its file and iteration; Open these changes and c open Changes; a changes entry shows its Report', async () => {
  const shown = detail(job('awaiting_review', { iteration: 2 }), { iterations: [iteration(1), iteration(2)] });
  const listed = (paths: string[]) => ({ files: paths.map((path) => ({ path, status: 'modified', additions: 1, deletions: 1, binary: false, unavailable: false })), more: false });
  const lists: Record<string, unknown> = {
    'api/jobs/app/T-1/changes': { base: { ref: 'main', commit: 'b'.repeat(40) }, iterations: [1, 2].map((n) => ({ n, ended_at: at(n), truncated: false, base_commit: 'b'.repeat(40) })) },
    'api/jobs/app/T-1/changes?from=base&to=1': listed(['README.md', 'src/a.ts']),
    'api/jobs/app/T-1/changes?from=1&to=2': listed(['README.md']),
    'api/jobs/app/T-1/changes?from=base&to=2': listed(['README.md', 'src/a.ts']),
  };
  const get = (path: string): unknown => lists[path] ?? (path.includes('/file?') ? { kind: 'text', text: 'x\n' } : path.endsWith('/report') ? `# Report of ${path.split('/')[5]}` : undefined);
  const page = await withEntries(job('awaiting_review', { iteration: 2 }), shown, STREAM, get);
  // Round 1 opened: the Report of its changes entry, behind its toggle.
  headOf(page, 'Round 1').click();
  buttonIn(entryOf(page, '6.1'), 'Report').click();
  await page.flush();
  assert.equal(byClass(entryOf(page, '6.1'), 'raw')[0]!.textContent, '# Report of 1\n');
  assert.ok(buttonIn(entryOf(page, '6.1'), 'Hide the Report') !== undefined);
  // The link of src/a.ts in the verdict of iteration 1: Iteration 1 at that file.
  byClass(entryOf(page, '7'), 'pathlink')[0]!.click();
  await page.flush();
  const shownFile = (): string => page.$('dtool').querySelector('.dpath')!.textContent;
  assert.deepEqual([page.$('scrChanges').hidden, page.$('scrStream').hidden, page.location.hash], [false, true, '#app/T-1/changes']);
  assert.deepEqual([page.$('cxview').value, shownFile()], ['1', 'src/a.ts']);
  assert.deepEqual(page.$('tlist').querySelectorAll('.trow.sel').map((row) => row.dataset.trow), ['f:src/a.ts']);
  // The card of the round's end leads to a file of the same round.
  page.key('s');
  byClass(entryOf(page, '6.1'), 'pathlink')[1]!.click();
  await page.flush();
  assert.deepEqual([page.$('scrChanges').hidden, page.$('cxview').value, shownFile()], [false, '1', 'README.md']);
  byClass(entryOf(page, '6.1'), 'pathlink')[0]!.click();
  await page.flush();
  assert.deepEqual([page.$('cxview').value, shownFile()], ['1', 'src/a.ts']);
  // s back to the Stream; Open these changes: Changes at that iteration, its first file.
  page.key('s');
  buttonIn(entryOf(page, '6.1'), 'Open these changes c').click();
  await page.flush();
  assert.deepEqual([page.$('scrChanges').hidden, page.$('cxview').value, shownFile()], [false, '1', 'README.md']);
  // c from the Stream: All changes at the file shown last.
  page.key('s');
  page.key('c');
  await page.flush();
  assert.deepEqual([page.$('cxview').value, shownFile()], ['all', 'README.md']);
});

test("stream client: Open the plan in the first message shows the ticket's text, read once, without the plan check; it works while the raw message is closed, which Show everything alone has", async () => {
  const task = '---\nticket: T-1\n---\n# T-1: Demo\n<script>alert(1)</script>\n';
  const page = await withEntries(job('working'), detail(job('working')), [IMPLEMENT]);
  assert.equal(page.requests.filter((request) => request.path.startsWith('api/tickets/')).length, 0);
  // A round with this message alone says the same in its row.
  assert.equal(headOf(page, 'Round 1').querySelector('.rsum')!.textContent, 'The Implementer got the plan');
  assert.deepEqual([entryOf(page, '2').querySelectorAll('button').map((node) => node.textContent), entryOf(page, '2').textContent.includes('/implement')], [['Open the plan'], false]);
  buttonIn(entryOf(page, '2'), 'Open the plan').click();
  await page.flush();
  assert.match(entryOf(page, '2').textContent, /Loading the plan…$/);
  page.requests.find((request) => request.path === 'api/tickets/app/T-1/task')!.respond(200, task);
  await page.flush();
  const entry = entryOf(page, '2');
  // The check is the progress strip's Plan step: neither read nor shown here.
  assert.deepEqual([byClass(entry, 'task-check').length, page.requests.filter((request) => request.path === 'api/tickets/app/T-1/check').length], [0, 0]);
  const text = byClass(entry, 'doc')[0]!;
  assert.equal(text.textContent, `${task}\n`);
  assert.deepEqual(text.all().filter((node) => node.className === 'heading').map((node) => node.textContent), ['# T-1: Demo\n']);
  assert.ok(text.all().every((node) => node.tagName === 'SPAN'));
  // The full view keeps the plan open and adds the command and the raw message, each with its own toggle.
  showEverything(page);
  assert.deepEqual([entryOf(page, '2').querySelectorAll('button').map((node) => node.textContent), byClass(entryOf(page, '2'), 'mono')[0]!.textContent], [['Close the plan', 'prompt'], '/implement .software-factory/T-1.md']);
  buttonIn(entryOf(page, '2'), 'prompt').click();
  assert.deepEqual(entryOf(page, '2').querySelectorAll('pre').map((pre) => pre.textContent), ['/implement .software-factory/T-1.md', `${task}\n`]);
  buttonIn(entryOf(page, '2'), 'hide prompt').click();
  buttonIn(entryOf(page, '2'), 'Close the plan').click();
  assert.equal(entryOf(page, '2').querySelectorAll('pre').length, 0);
  buttonIn(entryOf(page, '2'), 'Open the plan').click();
  await page.flush();
  assert.deepEqual(entryOf(page, '2').querySelectorAll('pre').map((pre) => pre.textContent), [`${task}\n`]);
  assert.equal(page.requests.filter((request) => request.path === 'api/tickets/app/T-1/task').length, 1);
});

// The messages of the test step's stops (SF-128), as src/execution/test-step.ts writes them.
const TESTS_FAILED_MESSAGE = "The workspace's tests still fail after 2 Tests Fix rounds: `npm test` (exit 1) on iteration 1. Accept the iteration without passing tests (sf accept), or tell the Implementer what to do (sf say).";
// The messages of the e2e step's stops (SF-326), in the form of the test step's.
const E2E_FAILED_MESSAGE = "The workspace's e2e specs still fail after 2 E2E Fix rounds: `npm run e2e` (exit 1) on iteration 1. Accept the iteration without passing e2e specs (sf accept), or tell the Implementer what to do (sf say).";
// A check that could not run, and a command that could not: Retry without an Accept.
const TESTS_UNAVAILABLE_ON_WORKFLOW = "bwrap is not installed.\nThe workspace's test command `npm test` could not run on iteration 1. Fix it on this machine and run sf retry.";
const E2E_UNAVAILABLE_ON_WORKFLOW = "the backend did not answer on port 8080.\nThe workspace's e2e command `npm run e2e` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.";
const COMMAND_UNAVAILABLE_MESSAGE = "the dependencies are not installed (exit 127).\nThe workspace's e2e command `npm run e2e` could not run on iteration 1. Fix it on this machine (for example start the backend), then run sf retry.";

// What the factory puts in front of an error that stopped the review round.
const applying = (message: string): string => `The review's verdict could not be applied: ${message}`;

// What the card says of one stop: its headline, its visible sentence, what comes first, what is said beside
// it, what it shows for the decision, each choice with its line, and what stands in Job ▾.
interface Told {
  headline: string;
  sentence?: string;
  first?: string;
  note?: string;
  shows?: string;
  choices?: Array<[string, string]>;
  own?: string[];
}
const WORKS_ON = 'The Implementer works on from here.';
const SEND: [string, string] = ['Send', 'The Implementer gets your words and works on.'];
const GO_ON: [string, string] = ['Tell it to go on', WORKS_ON];
const AGAIN: [string, string] = ['Try again', 'Runs this step again.'];
const EARLY_AGAIN: [string, string] = ['Retry', 'Runs this step again.'];
const PREPARES: [string, string] = ['Try again', 'Prepares the MR again without a new review.'];
const REVIEWS: [string, string] = ['Tell it to go on', 'The Implementer works on from here, and the round is reviewed again.'];
const RECORDS = 'Records that the command passed or failed, with your words if you add any.';
const HERE = 'Fix it on this machine.';
const STARTS_AGAIN = ['Restart…', 'Abort…'];
const EARLY = { iteration: 0, early_step: true };
const reviewedBy = (review: unknown, gate: unknown = null): Record<string, unknown> => ({ iterations: [iteration(1, { review, gate })] });
const AGENT_SANDBOX = 'The workflow agent sandbox could not start: bubblewrap is not installed';
const NO_TESTS = 'The workspace has no test command, so the required tests check cannot be met. Add a test_command to the workspace and run sf retry.';
const LAST_REVIEW_FAILED = 'The last review of iteration 2 did not pass. The MR was not prepared. Retry runs it again with the MR preparation.';
// The message of a decision about a launch that was refused before it started.
const refusedBefore = (code: 'command_sandbox_unavailable' | 'builtin_unavailable'): string => decisionMessage({ workspace: 'app', ticket: 'T-1' }, {
  stop_code: code === 'builtin_unavailable' ? code : 'sandbox_unavailable',
  cause: { kind: 'infrastructure', code, phase: 'prelaunch', reason: code === 'builtin_unavailable' ? 'capability_missing' : 'bwrap_missing' },
});
// The stop of a step after Implement whose command the sandbox refused.
const refusedStep = (stepId: string): { code: string; message: string } => failedStop({ state: 'awaiting_review' } as Job, stepId, sandboxStopMessage('bwrap_missing'));

// Every needs_human code but the six whose findings the user settles (CARDS).
const STOPS: Array<[string, Record<string, unknown>, Record<string, unknown>, Told]> = [
  ['decision_requested', {}, {}, { headline: 'Waiting for a decision', sentence: 'Waiting for a decision: sf decision list app T-1.', first: 'Answer it with sf decision resolve, or abort the ticket.' }],
  // The sandbox of a workflow's agent stops the job in two ways. The terminal answers one of them.
  ['decision_requested', { message: `${AGENT_SANDBOX}. Waiting for a decision: sf decision list app T-1` }, {}, {
    headline: 'Workflow agent sandbox could not start', sentence: 'The workflow agent sandbox could not start.',
    first: 'Answer the decision with sf decision resolve (Retry or Stop): sf decision list app T-1. Or abort the ticket.',
  }],
  // A command or a builtin that could not start can ask for a decision too, in the server's own message.
  ['decision_requested', { message: refusedBefore('command_sandbox_unavailable') }, {}, {
    headline: 'Waiting for a decision', sentence: 'The workflow command sandbox could not start.',
    first: 'Fix it on this machine. Then answer the decision with sf decision resolve (Retry or Stop): sf decision list app T-1. Or abort the ticket.',
  }],
  ['decision_requested', { message: refusedBefore('builtin_unavailable') }, {}, {
    headline: 'Waiting for a decision', sentence: 'The workflow builtin lacks the required capability.',
    first: 'Answer the decision with sf decision resolve (Retry or Stop): sf decision list app T-1. Or abort the ticket.',
  }],
  ['sandbox_unavailable', { message: AGENT_SANDBOX }, {}, { headline: 'Workflow agent sandbox could not start', sentence: `${AGENT_SANDBOX}.`, first: HERE, choices: [GO_ON] }],
  ['simplify_offered', { iteration: 1, stop: { items: [SUGGESTION], saves_lines: 3 } }, { iterations: [iteration(1, { review: CLEAN, simplify: SIMPLIFY })] }, {
    headline: 'Simplification offered', sentence: 'The simplification pass suggests 1 change (saves about 3 lines).', note: 'To have them applied, run sf simplify.',
    shows: '#1src/guard.tsThe second guard.Why: The first one covers it.saves about 3 lines', choices: [['Skip', 'Goes on without these changes.'], SEND],
  }],
  ['max_turns', {}, {}, { headline: 'Turn limit reached', sentence: 'The Implementer used all its turns on round 2.', choices: [GO_ON] }],
  ['gate_failed', {}, reviewedBy(CLEAN, GATE_FAILED), {
    headline: 'Codex check gave no verdict', sentence: 'The Codex check stopped without a verdict.', choices: [['Accept and prepare MR', "Goes on to the merge request with Claude's clean review."], GO_ON],
  }],
  ['review_failed', {}, reviewedBy({ reviewer: 'claude', error: 'Overloaded.', ...times }), { headline: "Claude's review could not run", sentence: "Claude's review of round 1 could not run.", choices: [AGAIN, SEND] }],
  // Its error keeps a last line of its own, also one that begins like the server's.
  ['review_failed', { message: 'Overloaded.\nRetry review runs it again.' }, {}, { headline: "Claude's review could not run", sentence: "Claude's review of round 1 could not run.", choices: [AGAIN, SEND] }],
  ['review_failed', { message: applying('git fetch origin failed') }, {}, { headline: "Claude's review could not run", sentence: "Claude's review of round 1 could not run.", choices: [AGAIN, SEND] }],
  // A workspace's own step that failed: the last line of its message, and the button that it names.
  ['review_failed', { message: ownStepFailed('human_review', 'The session ended: no answer.') }, {}, {
    headline: 'Human review could not run', sentence: 'Retry review runs it again. A message goes to the Implementer, and the reviews follow without the step.', choices: [['Retry review', 'Runs the review again.'], SEND],
  }],
  // The sandbox refused the command of such a step, as own-step.ts stops the job for it.
  ['review_failed', { message: refusedStep('setup').message }, {}, {
    headline: 'Setup could not run', sentence: 'Retry review runs it again. A message goes to the Implementer, and the reviews follow without the step.',
    first: `${HERE}The workflow agent sandbox could not start: bubblewrap (bwrap) is not installed.`, choices: [['Retry review', 'Runs the review again.'], SEND],
  }],
  // The same message cut before its end, which says no more what Retry review and a message do.
  ['review_failed', { message: ownStepFailed('human_review', 'It timed out.').slice(0, -20) }, {}, {
    headline: 'Human review could not run', sentence: 'The step Human review could not run on round 1.',
    choices: [['Retry review', 'Runs the review again.'], ['Send', 'The Implementer gets your words and works on, and the reviews follow without the step.']],
  }],
  // The questions of a workflow, and a command whose outcome nobody knows.
  ['workflow_question', { message: 'The step publish_greeting asks: Shall it go out?' }, {}, {
    headline: 'Question', sentence: 'The step publish_greeting asks: Shall it go out?', choices: [['Yes', 'The workflow goes on.'], ['No', 'The workflow goes where it sends a no, or the step asks again.']],
  }],
  ['workflow_edge_question', { ...EARLY, message: 'The step score has used up its 3 rounds. Is its result good enough to go on?' }, {}, {
    headline: 'Question', sentence: 'The step score has used up its 3 rounds. Is its result good enough to go on?', choices: [['Yes', 'Goes on with the last result as it is.'], ['No', 'Sends the work back once more.']], own: STARTS_AGAIN,
  }],
  ['own_command_unknown', { message: 'The step count_letters has no result. What its command did is not known.' }, {}, {
    headline: 'Workflow command has no result', sentence: 'The step count_letters has no result. What its command did is not known.', first: 'Check what the command did.', choices: [AGAIN, ['It passed', RECORDS], ['It failed', RECORDS]],
  }],
  ['own_command_unknown', { ...EARLY, message: '' }, {}, {
    headline: 'Workflow command has no result', sentence: 'Nobody knows what the step’s command did.', first: 'Check what the command did.', choices: [EARLY_AGAIN, ['It passed', RECORDS], ['It failed', RECORDS]],
  }],
  ['own_command_failed', { ...EARLY, message: 'The step launch failed: exit code 3.\nThe pad is cold.' }, {}, { headline: 'Workflow command failed', sentence: 'The step launch failed: exit code 3.\nThe pad is cold.', choices: [EARLY_AGAIN] }],
  ['own_step_failed', EARLY, {}, { headline: 'Workflow step failed', sentence: 'The first line.', choices: [EARLY_AGAIN] }],
  ['own_step_failed', { ...EARLY, message: 'The step idea asks for 2 changes. The comments are in Review results. Run sf retry to let it judge again.' }, {}, {
    headline: 'Idea asks for 2 changes', sentence: 'Idea asks for 2 changes. The comments are in Reviews.', choices: [['Retry', 'Lets the step judge again.']],
  }],
  ['workflow_auth_refresh_required', EARLY, {}, { headline: 'Agent sign-in required', first: 'Sign in to the agent on this machine.', choices: [EARLY_AGAIN] }],
  ['workflow_auth_refresh_required', {}, {}, { headline: 'Agent sign-in required', first: 'Sign in to the agent on this machine.', choices: [GO_ON] }],
  ['skill_unavailable', {}, {}, { headline: 'Pinned skill unavailable', sentence: 'A skill pinned to this ticket is missing or corrupt.', note: 'In Job ▾: restart the ticket with the current selection, or abort it.', own: STARTS_AGAIN }],
  ['workflow_route_unsupported', {}, {}, { headline: 'Workflow cannot go on', sentence: 'The first line.', note: 'In Job ▾: restart the ticket, or abort it.', own: STARTS_AGAIN }],
  ['workflow_sandbox_unavailable', {}, {}, { headline: 'Workflow sandbox unavailable', sentence: 'The workflow command sandbox could not start.', first: HERE, choices: [AGAIN] }],
  ['sandbox_integrity_changed', {}, {}, {
    headline: 'Protected files changed', sentence: 'A workflow command changed a protected file (.git, the agent configuration, a workflow or skill file).', first: 'Check the worktree.', choices: [AGAIN],
  }],
  ['builtin_unavailable', {}, {}, { headline: 'Workflow builtin unavailable', sentence: 'The workflow builtin lacks the required capability.', choices: [AGAIN] }],
  ['hook_failed', {}, {}, { headline: 'Workflow hook failed', first: 'Check the hook configuration.', note: 'In Job ▾: restart the ticket, or abort it.', own: STARTS_AGAIN }],
  ['design_proof_required', {}, {}, { headline: 'Design proof required', sentence: 'The first line.', note: 'In Job ▾: restart the ticket, or abort it.', own: STARTS_AGAIN }],
  ['serve_restarted', {}, {}, { headline: 'Interrupted by a restart', sentence: 'sf serve restarted while round 2 ran.', choices: [GO_ON], own: STARTS_AGAIN }],
  ['mr_serve_restarted', {}, {}, { headline: 'MR preparation interrupted', sentence: 'The MR preparation was interrupted.', choices: [PREPARES, REVIEWS] }],
  ['mr_interrupted', {}, {}, { headline: 'MR preparation interrupted', sentence: 'The MR preparation was interrupted.', choices: [PREPARES, REVIEWS] }],
  ['mr_serve_restarted', { mr_conflict_turn: true }, {}, { headline: 'MR preparation interrupted', sentence: 'The MR preparation was interrupted.', choices: [REVIEWS] }],
  ['session_failed', { message: "You've hit your limit · resets 3am (Europe/Sofia)" }, {}, {
    headline: 'Usage limit reached', sentence: 'The Claude usage limit was reached; it resets at 3am (Europe/Sofia).', note: 'Tell the Implementer to go on after that.', choices: [GO_ON],
  }],
  ...['session_failed', 'turn_failed', 'permission_mode_mismatch'].map((code): [string, Record<string, unknown>, Record<string, unknown>, Told] => [code, {}, {}, {
    headline: 'Implementer session failed', sentence: "The Implementer's session failed: The first line.", note: 'You can also restart the ticket in Job ▾.', choices: [GO_ON], own: STARTS_AGAIN,
  }]),
  ['sandbox_unavailable', {}, {}, { headline: 'Sandbox unavailable', sentence: "The Implementer's sandbox could not start: The first line.", first: HERE, choices: [GO_ON] }],
  ['publish_failed', {}, {}, {
    headline: 'Round not published', sentence: 'The factory could not publish the Report and Patch of round 2.', choices: [['Tell it to go on', 'The Implementer works on from here, and the factory tries to publish again.']],
  }],
  ['mr_conflict', { base: 'develop', message: 'The rebase had conflicts in a.ts, lib/b.ts; the Implementer left markers. The rebase was aborted.' }, {}, {
    headline: 'Rebase conflict', sentence: 'The change conflicts with develop.', shows: 'a.tslib/b.ts', choices: [['Tell it how', SEND[1]]],
  }],
  ['tool_stalled', {}, {}, { headline: 'Command hung', sentence: 'A command of the Implementer hung twice in round 2.', choices: [['Tell it how', SEND[1]], GO_ON] }],
  ['implementer_question', { message: 'Which language?\nThe Task names two.' }, {}, { headline: 'Question for you before any change', sentence: 'Which language?\nThe Task names two.', choices: [SEND] }],
  ['implementer_question', { message: '' }, {}, { headline: 'Question for you before any change', sentence: 'The Implementer changed nothing and asks you something. Read the question and answer with Send.', choices: [SEND] }],
  ...['mr_text_missing', 'mr_text_invalid'].map((code): [string, Record<string, unknown>, Record<string, unknown>, Told] => [code, {}, {}, {
    headline: 'MR text missing or invalid', sentence: "The Implementer's MR text is missing or breaks a rule: The first line.", note: 'Tell the Implementer to write it again.', choices: [SEND],
  }]),
  ['mr_empty', {}, {}, { headline: 'Nothing to commit', sentence: 'The reviewed change has nothing to commit against main.', note: 'Tell the Implementer what is missing.', choices: [SEND] }],
  ['unreviewed_change', {}, {}, { headline: 'Changed after review', sentence: 'The worktree changes at every MR preparation, after the review.', note: 'Tell the Implementer how to leave it as reviewed.', choices: [SEND] }],
  ...['mr_commit_failed', 'mr_rebase_failed', 'mr_failed'].map((code): [string, Record<string, unknown>, Record<string, unknown>, Told] => [code, {}, {}, {
    headline: 'MR preparation failed', sentence: 'The MR preparation failed: The first line.', choices: [PREPARES, REVIEWS],
  }]),
  // It shares the row of mr_failed, and its Retry is a new review: the line and the server's message agree.
  ['last_review_failed', { message: LAST_REVIEW_FAILED }, {}, {
    headline: 'MR preparation failed', sentence: `The MR preparation failed: ${LAST_REVIEW_FAILED}`, choices: [['Try again', 'Runs the last review again, then goes on with the MR preparation.'], REVIEWS],
  }],
  ['mr_failed', { mr_conflict_turn: true }, {}, { headline: 'MR preparation failed', sentence: 'The MR preparation failed: The first line.', choices: [REVIEWS] }],
  ['builds_on_not_ready', {}, {}, { headline: 'The part it builds on is being changed', sentence: 'The MR preparation waits for the part this one builds on: The first line.', choices: [AGAIN, GO_ON] }],
  ['guard_hit', {}, {}, { headline: 'Guard stopped the MR', sentence: 'The guard stopped MR preparation: The first line.', choices: [AGAIN, SEND] }],
  ['fetch_failed', {}, {}, { headline: 'Fetch failed', sentence: 'Git could not fetch main from origin after the clean review.', first: 'Wait until the network is back.', choices: [PREPARES] }],
  ['fetch_failed', { mr_conflict_turn: true }, {}, { headline: 'Fetch failed', sentence: 'Git could not fetch main from origin after the clean review.', first: 'Wait until the network is back.', choices: [REVIEWS] }],
  ['worktree_remove_failed', { worktree: '/wt/T-1' }, {}, {
    headline: 'Worktree not removed', sentence: 'The branch is prepared, but its worktree could not be removed: The first line.', first: 'Remove it by hand./wt/T-1', choices: [GO_ON],
  }],
  ['mr_push_failed', { prepared_commit: 'b'.repeat(40), worktree: null }, {}, {
    headline: 'Push failed', sentence: 'The push of T-1-demo failed: The first line.', first: 'Fix the cause.', choices: [['Push again on the Merge request screen', 'Opens Merge request so you can review and push again.']],
  }],
  ['mr_push_protected', {}, {}, { headline: 'Push refused', sentence: 'The factory never pushes to T-1-demo.', first: 'Rename the branch on the Merge request screen, or abort.' }],
  ['tests_failed', { message: TESTS_FAILED_MESSAGE }, reviewedBy(CLEAN), {
    headline: 'Tests keep failing', sentence: "The workspace's tests still fail after the Tests Fix rounds (exit 1).", choices: [['Accept and prepare MR', 'Goes on to the merge request without passing tests.'], SEND],
  }],
  ['tests_failed', { message: TESTS_FAILED_MESSAGE.replace('(exit 1)', '(timed out after 30 min)') }, reviewedBy(CLAUDE_FIX), {
    headline: 'Tests keep failing', sentence: "The workspace's tests still fail after the Tests Fix rounds (timed out after 30 min).", choices: [SEND],
  }],
  // A check that could not run says its cause. Without a Retry the card has no such button.
  ['tests_unavailable', { message: TESTS_UNAVAILABLE_ON_WORKFLOW, mr_conflict_turn: true }, {}, { headline: 'Tests could not run', sentence: "The workspace's tests could not run: bwrap is not installed.", first: HERE, choices: [SEND] }],
  ['tests_unavailable', { message: TESTS_UNAVAILABLE_ON_WORKFLOW }, reviewedBy(CLEAN), { headline: 'Tests could not run', sentence: "The workspace's tests could not run: bwrap is not installed.", first: HERE, choices: [AGAIN, SEND] }],
  ['tests_unavailable', { message: NO_TESTS }, reviewedBy(CLEAN), {
    headline: 'The tests could not run', sentence: 'app has no test command, so the factory cannot check the change.',
    first: 'Give the workspace its test commandAdd a test_command for app to workspaces.json on the factory’s machine."test_command": "npm test"Copy the line',
    choices: [['Run the tests', 'Runs the tests for this change.'], SEND],
  }],
  ['e2e_failed', { message: E2E_FAILED_MESSAGE }, reviewedBy(CLEAN), {
    headline: 'E2E specs keep failing', sentence: "The workspace's e2e specs still fail after the E2E Fix rounds (exit 1).", choices: [['Accept and prepare MR', 'Goes on to the merge request without passing e2e specs.'], SEND],
  }],
  ['e2e_failed', { message: E2E_FAILED_MESSAGE.replace('(exit 1)', '(timed out after 30 min)') }, reviewedBy(CLAUDE_FIX), {
    headline: 'E2E specs keep failing', sentence: "The workspace's e2e specs still fail after the E2E Fix rounds (timed out after 30 min).", choices: [SEND],
  }],
  ['e2e_unavailable', { message: E2E_UNAVAILABLE_ON_WORKFLOW, mr_conflict_turn: true }, {}, {
    headline: 'E2E specs could not run', sentence: "The workspace's e2e specs could not run: the backend did not answer on port 8080.", first: HERE, choices: [SEND],
  }],
  ['e2e_unavailable', { message: E2E_UNAVAILABLE_ON_WORKFLOW }, reviewedBy(CLEAN), {
    headline: 'E2E specs could not run', sentence: "The workspace's e2e specs could not run: the backend did not answer on port 8080.", first: HERE, choices: [AGAIN, SEND],
  }],
  ['command_unavailable', { message: COMMAND_UNAVAILABLE_MESSAGE }, reviewedBy(CLEAN), {
    headline: 'A command could not run', sentence: 'A command of the workspace could not run: the dependencies are not installed (exit 127).', first: HERE, choices: [AGAIN],
  }],
  // A code that the page does not know gets no action of the page's own.
  ['odd_code', {}, {}, { headline: 'Stopped', sentence: 'The ticket stopped: The first line.', choices: [SEND] }],
];

// The stop of the entry of 10:09 with this code: the Stream's entry and the detail are of one stop by their
// time and their recorded code.
function stopped(code: string, extra: Record<string, unknown>): Row {
  const { message, ...rest } = extra;
  return job('needs_human', { error: { code, message: typeof message === 'string' ? message : 'The first line.\nThe second line.' }, updated_at: at(9), ...rest });
}

// The part of the card with the prerequisites: the first of its two parts, or the one instruction alone.
function firstPart(page: Page): string | undefined {
  const parts = page.$('stopblock').querySelectorAll('.stop-part');
  if (parts.length === 0) {
    return part(page, 'stop-first');
  }
  assert.deepEqual([parts.length, parts[1]!.children[0]!.textContent], [2, '2. Go on']);
  const [title, ...rest] = parts[0]!.children.map((child) => child.textContent);
  assert.match(title!, /^1\. /);
  return `${title!.slice(3)}${rest.join('')}`;
}

test('stream client: the card of every needs_human code: its headline, its sentence, what comes first, what each choice does in the server\'s order, and the folded message with the code; Restart… and Abort… are in Job ▾', async () => {
  const covered = new Set([...STOPS, ...CARDS].map(([code, extra]) => canonicalStop(code, typeof extra.message === 'string' ? extra.message : 'x', new Date())));
  assert.deepEqual(Object.keys(STOP_ROWS).filter((code) => !covered.has(code as keyof typeof STOP_ROWS)), []);
  for (const [code, jobExtra, detailExtra, told] of STOPS) {
    // The jobs payload and the detail as the server sends them: the same availability, with the detail's
    // reviews.
    const given = detail(stopped(code, jobExtra), detailExtra);
    const row = given.job;
    const entries = [state('0', 'working', 'needs_human', 'serve_restarted', 'An earlier stop.'), state('1', 'starting', 'working'), state('2', 'working', 'needs_human', code, 'x', 9)];
    const page = await withEntries(row, given, entries);
    const block = page.$('stopblock');
    const name = `${code} ${JSON.stringify(jobExtra)}`;
    // The last of the Stream, after the rounds, and the one card of this stop.
    assert.deepEqual([block.closest('li.e') === entryOf(page, '2'), page.$('stream').children.at(-1) === entryOf(page, '2'), nodes(page).filter((node) => node.dataset.k === '2').length], [true, true, 1], name);
    assert.deepEqual([part(page, 'stop-head'), part(page, 'stop-sentence'), firstPart(page)], [told.headline, told.sentence, told.first], name);
    assert.equal(children(block).find((child) => child.className === 'stop-note')?.textContent, told.note, name);
    assert.equal(children(block).find((child) => child.className === 'findings' || child.className === 'flinks')?.textContent, told.shows, name);
    // The choices with their lines, the first one primary. A line is the description of its button.
    assert.deepEqual(choices(page), told.choices ?? [], name);
    assert.equal(inCard(page).filter((node) => node.className.includes('primary')).length, told.choices === undefined ? 0 : 1, name);
    assert.equal(inCard(page)[0]?.className, told.choices === undefined ? undefined : 'btn primary', name);
    for (const node of inCard(page).filter((each) => each.id !== '')) {
      assert.equal(page.$(node.getAttribute('aria-describedby')!).textContent, choices(page).find(([label]) => label === node.textContent)![1], name);
    }
    // The field stands with the choices that take words, and nowhere without one.
    const takesWords = (told.choices ?? []).some(([label]) => ['Send', 'Tell it how', 'Tell it to go on', 'Yes', 'It passed'].includes(label));
    assert.deepEqual([block.contains(page.$('msg')), page.$('msg').hidden], [takesWords, !takesWords], name);
    // Below the Stream stands no second decision: no sentence, field or choice.
    assert.deepEqual([page.$('composer').querySelector('.crow')!.hidden, page.$('acts').children.length, page.$('composer-sentence').textContent], [true, 0, ''], name);
    assert.deepEqual(page.$('jhead').querySelectorAll('.job-menu [role="menuitem"][data-act]').filter((item) => ['restart', 'abort'].includes(item.dataset.act!)).map((item) => [item.textContent, item.className]),
      (told.own ?? ['Abort…']).map((label) => [label, label === 'Abort…' ? 'ho-item danger' : 'ho-item']), name);
    // The folded message has what was recorded, with the code.
    const recorded = (row.error as { message: string }).message;
    assert.deepEqual([(page.$('stop-message') as unknown as { open: boolean }).open, page.$('stop-message').querySelectorAll('pre').at(-1)?.textContent, part(page, 'stop-code')], [false, recorded === '' ? undefined : recorded, code], name);
    // An earlier stop is a plain stop block with its message and what became of it, never the live one.
    assert.deepEqual([byClass(entryOf(page, '0'), 'stop')[0]!.textContent, entryOf(page, '0').querySelector('#stopblock'), entryOf(page, '0').querySelectorAll('button, input, textarea').length],
      ['StoppedInterrupted by a restartserve_restartedAn earlier stop.Then: Working · the Implementer starts.', null, 0], name);
    // A decision shows no error anywhere on the page.
    if (row.stop_kind === 'decision') {
      assert.equal(page.$('stream').all().filter((element) => element.classList.contains('verdict') && element.classList.contains('stop')).length, 1, name);
      assert.ok(page.$('list-you').all().every((element) => !element.classList.contains('err')), name);
    }
  }
});

// SF-203: a written explanation of the job's stop (src/explain.ts's record).
const explanationOf = (row: Row) => ({
  stop: { at: row.updated_at, code: (row.error as { code: string }).code }, model: 'sonnet', language: 'English', started_at: row.updated_at, ended_at: at(6), cost_usd: 0.01, error: null,
  output: { headline: 'Decide R1.', explanation: 'It asks which language.', choices: [{ choice: 'The Must fix button next to R1', effect: 'It is fixed.', recommended: true }], recommendation: 'Must fix.' },
});
const children = (node: FakeElement): FakeElement[] => node.children as FakeElement[];

// Stops at a step after Implement: the server's message and its headline.
const ENOSPC = new Error('ENOSPC: no space left on device, write');
const LINES = new Error('The checkpoint could not be written:\n  the disk is full\n\n  at open');
const rowEnds = (extra: Partial<RowEnd> = {}): RowEnd => ({ left: [], asked: [], changes: 0, mixed: false, halted: false, ...extra });
const NEXT_STOPS: ReadonlyArray<readonly [message: string, reason: string]> = [
  [ownStepFailed('human_review', 'It timed out.', { asked: true, left: true }), 'Human review could not run'],
  [ownStepFailed('count_letters', 'The workflow command sandbox could not start.', { left: true, mixed: true }), 'Count letters could not run'],
  [applying(waitingStop(ENOSPC, ownStepFailed('human_review', 'It timed out.')).message), 'Human review could not run'],
  [applying(waitingStop(LINES, ownStepFailed('human_review', 'It timed out.', { mixed: true, asked: true })).message), 'Human review could not run'],
  [applying(waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ left: ['ui-check'], mixed: true }))).message), 'The answer of Publish greeting is saved'],
  [waitingStop(LINES, answerNext('human_review', 2, rowEnds({ left: ['ui-check'], asked: ['human_review'], changes: 2 }))).message, 'The answer of Human review is saved'],
  [waitingStop(ENOSPC, answerNext('human_review', 0)).message, 'The answer of Human review is saved'],
  [waitingStop(LINES, answerNext('human_review', 0, rowEnds())).message, 'The answer of Human review is saved'],
  [applying(waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ mixed: true }))).message), 'The answer of Publish greeting is saved'],
  [waitingStop(ENOSPC, answerNext('count_letters', 0, rowEnds({ left: ['publish_greeting'], asked: ['count_letters'], changes: 1, mixed: true }))).message, 'The answer of Count letters is saved'],
  [applying(waitingStop(LINES, answerNext('human_review', 1)).message), '1 change was not sent'],
  [waitingStop(ENOSPC, answerNext('ui-check', 0, rowEnds({ asked: ['human_review'], changes: 3 }))).message, '3 changes were not sent'],
  [applying(waitingStop(LINES, answerNext('publish_greeting', 0, rowEnds({ asked: ['count_letters', 'publish_greeting'], changes: 2, mixed: true }))).message), '2 changes were not sent'],
];

test('stream client: a stop at a step after Implement says what happened, then the last line of the server\'s message, with and without an explanation; the folded message is the whole one, without the error of the iteration\'s own review; the button is Retry review, its line says what it does there, and it asks for that', async () => {
  // The review of the same iteration failed earlier, with an error of its own.
  const failed = { iterations: [iteration(1, { review: { reviewer: 'claude', error: 'Overloaded.', ...times } })] };
  const does = (sentence: string): string => (sentence.includes('runs it again') ? 'Runs the review again.' : sentence.includes('sends them') ? 'Sends the changes to the Implementer.'
    : `Goes on with ${/goes on with ([^.]+)\./.exec(sentence)![1]!}.`);
  for (const [message, reason] of NEXT_STOPS) {
    const sentence = message.split('\n').at(-1)!;
    const row = stopped('review_failed', { message });
    const entries = [state('1', 'starting', 'working'), state('2', 'awaiting_review', 'needs_human', 'review_failed', message, 9)];
    for (const shown of [detail(row, failed), detail(row, { ...failed, explanation: explanationOf(row) })]) {
      const page = await withEntries(row, shown, entries);
      assert.deepEqual([part(page, 'stop-head'), part(page, 'stop-sentence')], [reason, sentence], message);
      // Only a sandbox that did not start needs the reader on the factory's machine first.
      const refusal = /The workflow \w+ sandbox could not start[^\n]*/.exec(message)?.[0];
      assert.equal(firstPart(page), refusal === undefined ? undefined : `${HERE}${refusal}`, message);
      assert.deepEqual(page.$('stop-message').children.map((child) => child.textContent), ['The factory’s message', message, 'review_failed'], message);
      assert.deepEqual(choices(page), [['Retry review', does(sentence)], SEND], message);
    }
  }
  const row = stopped('review_failed', { message: NEXT_STOPS[4]![0] });
  const page = await withEntries(row, detail(row), [state('2', 'awaiting_review', 'needs_human', 'review_failed', NEXT_STOPS[4]![0], 9)]);
  act(page, 'Retry review').click();
  await page.flush();
  assert.deepEqual(sent(page).map(([path]) => path), ['review']);
});

test('stream client: an earlier stop at a step after Implement has the headline of what happened with its saved message and what became of it; one whose message was cut before its end keeps the words from before', async () => {
  const saved = waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ left: ['ui-check'], mixed: true }))).message;
  const failure = ownStepFailed('human_review', 'It timed out.');
  const long = applying(waitingStop('e'.repeat(700), ownStepFailed('human_review', 'y'.repeat(700))).message).slice(0, 1000);
  const cases: Array<[string, string]> = [
    ...NEXT_STOPS.map(([message, reason]): [string, string] => [message, reason]),
    // Cut: a failure at the beginning still names its step, one behind an error and a saved answer do not.
    [failure.slice(0, -20), 'Human review could not run'], [long, "Claude's review could not run"], [saved.slice(0, -20), "Claude's review could not run"], ['Overloaded.', "Claude's review could not run"],
  ];
  const row = job('working');
  for (const [message, reason] of cases) {
    const page = await withEntries(row, detail(row), [state('0', 'awaiting_review', 'needs_human', 'review_failed', message), state('1', 'needs_human', 'working')]);
    const [block] = byClass(entryOf(page, '0'), 'stop');
    assert.deepEqual(children(block!).map((child) => [child.className, child.textContent]), [['bh', `Stopped${reason}review_failed`], ['muted', message], ['muted', 'Then: Working · the Implementer starts.']], message);
  }
});

// The six stops whose findings the user settles (SF-425): the card's lead, each finding's text (its
// severity, reviewers, path, problem, expected change, question or dispute) and whether it is
// ticked (null: no tick, a churn stop), the card's buttons, and the Job ▾ items.
const CARDS: Array<[string, Record<string, unknown>, Record<string, unknown>, string, Array<[string, boolean | null]>, string[], string[]]> = [
  ['escalated', { stop: { items: [{}], saves_lines: null } }, { ledger: [ledgerEntry('R1', 'escalated', { response: 'Which language?' }), ledgerEntry('R2', 'fixed')] },
    'The Implementer asks you about findings only you can answer. Tick what should still be fixed; the rest is accepted.',
    [['majorClaude ·README.mdProblem of R1.Expected: Better.The Implementer asks: Which language?', true]], ['Fix ticked (1)', 'Send'], ['Abort…']],
  ['review_disputed', { stop: { items: [{}], saves_lines: null } }, {
    iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })],
    ledger: [ledgerEntry('R1', 'contested', { response: 'Done at README.md:1.', evidence: 'README.md:1', dispute: { reviewer: 'codex', iteration: 1, reason: 'Still wrong.' } })],
  }, "A reviewer disputes the Implementer's contest of a finding. Claude's review is clean. Tick what should still be fixed; the rest is accepted.",
  [['majorClaude ·README.mdProblem of R1.Expected: Better.Codex reopens it: Still wrong.', true], ['majorCodex ·README.mdIt greets the world.Expected: It greets the reader.', true]],
  ['Fix ticked (2)', 'Accept the risk…', 'Send'], ['Abort…']],
  ['review_churn', { stop: { items: [{}], saves_lines: null } }, { iterations: [iteration(1, { review: CLEAN })], ledger: [ledgerEntry('R1', 'open'), ledgerEntry('R2', 'fixed')] },
    "The fixes keep making new findings. Claude's review is clean. Accept the risk or must fix each, or tell the Implementer what to do.",
    [['majorClaude ·README.mdProblem of R1.Expected: Better.', null]], ['Accept the risk…', 'Send'], ['Abort…']],
  ['gate_rounds', { gate_fixes: 3, message: "The gate's fix rounds without progress since its first fix reached 5, the limit of SF_GATE_MAX_ROUNDS (5); the fix was not applied." },
    { iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })] },
    "The Codex check reached its limit of 5 fix rounds without progress. Claude's review is clean. Tick what should still be fixed; the rest is accepted.",
    [['majorCodex ·README.mdIt greets the world.Expected: It greets the reader.', true]], ['Fix ticked (1)', 'Accept the risk…', 'Send', 'Tell it to go on'], ['Abort…']],
  ['gate_budget', { gate_tokens: 1200345, message: "The gate's tokens counted for this job (1200345) reached its budget of 1200000: SF_GATE_MAX_TOKENS for every started 400 changed lines." },
    { iterations: [iteration(1, { review: CLAUDE_FIX })] }, 'The Codex check used up its token budget of 1,200,000 tokens. Tick what should still be fixed; the rest is accepted.',
    [['majorClaude ·README.mdIt greets the world.Expected: It greets the reader.', true], ['nitClaude ·a.txtEmpty.Expected: A line.', false]], ['Fix ticked (1)', 'Send', 'Tell it to go on'], ['Abort…']],
  ['iteration_limit', { fixes: 3, message: 'Two of the review rounds made no progress (SF_MAX_ITERATIONS is 3).' }, { iterations: [iteration(1, { review: CLAUDE_FIX })], ledger: [ledgerEntry('R4', 'open')] },
    'The Fix rounds reached their limit of 3 rounds without progress. Tick what should still be fixed; the rest is accepted.',
    [['majorClaude ·README.mdProblem of R4.Expected: Better.', true], ['majorClaude ·README.mdIt greets the world.Expected: It greets the reader.', true], ['nitClaude ·a.txtEmpty.Expected: A line.', false]],
    ['Fix ticked (2)', 'Accept the risk…', 'Send', 'Tell it to go on'], ['Restart…', 'Abort…']],
];

// Their headline and their sentence.
const CARD_WORDS: Readonly<Record<string, [string, string]>> = {
  escalated: ['Question for you', 'The Implementer asks you about 1 finding.'],
  review_disputed: ['A reviewer disputes a contest', 'A reviewer reopened 1 finding the Implementer contested.'],
  review_churn: ['Fixes keep making findings', 'The fixes keep making new findings (1 open).'],
  gate_rounds: ['Codex round limit reached', 'Codex kept asking for fixes that did not bring the open findings down.'],
  gate_budget: ['Codex token budget used up', 'The Codex check used the token budget of this change.'],
  iteration_limit: ['Fix round limit reached', 'The last Fix rounds did not bring the open findings down.'],
};

const card = (page: Page): FakeElement => page.$('stopblock');
const cardButtons = (page: Page): string[] => labels(page);
const findingRows = (page: Page): Array<[string, boolean | null]> => card(page).querySelectorAll('li.sf-finding').map((item) => {
  const box = item.querySelector('input[type="checkbox"]');
  return [item.querySelector('.sf-body')!.textContent, box === null ? null : box.checked === true];
});

test('stop card: each of the six stops says its reason and recorded limit, Claude\'s clean review, each offered finding once and the card\'s actions with their lines; no field and no choice stand below the Stream; Job ▾ keeps Abort and Restart', async () => {
  for (const [code, jobExtra, detailExtra, lead, findings, buttons, own] of CARDS) {
    const row = stopped(code, jobExtra);
    const entries = [state('0', 'working', 'needs_human', 'serve_restarted', 'An earlier stop.'), state('1', 'starting', 'working'), state('2', 'working', 'needs_human', code, 'x', 9)];
    const page = await withEntries(row, detail(row, detailExtra), entries);
    assert.equal(card(page).closest('li.e'), entryOf(page, '2'), code);
    assert.deepEqual([part(page, 'stop-head'), part(page, 'stop-sentence')], CARD_WORDS[code], code);
    assert.equal(card(page).querySelector('.sf-lead')!.textContent, lead, code);
    assert.deepEqual(findingRows(page), findings, code);
    assert.deepEqual(cardButtons(page), buttons, code);
    // Unticked findings become accepted risks: said on the five Fix stops, not on a churn stop.
    assert.equal(card(page).all().some((node) => node.textContent === 'Unticked findings become accepted risks.'), code !== 'review_churn', code);
    assert.ok(choices(page).every(([, line]) => line !== ''), code);
    assert.equal(card(page).querySelector('label[for="sf-note"], .stop-label')!.textContent, code === 'review_churn' ? 'A note for the settlement, or a message for Send' : 'How to fix them, or a message for Send', code);
    // Below the Stream: no field, no Send, no Accept; Job ▾ holds the job's own actions.
    assert.deepEqual([page.$('msg').hidden, page.$('acts').children.length, page.$('composer').querySelector('.crow')!.hidden], [true, 0, true], code);
    assert.deepEqual(jobItems(page).filter((label) => STARTS_AGAIN.includes(label)), own, code);
    // An earlier stop shows its reason, its message and what became of it, never the card.
    assert.deepEqual([byClass(entryOf(page, '0'), 'stop')[0]!.textContent, entryOf(page, '0').querySelector('#stopblock')], ['StoppedInterrupted by a restartserve_restartedAn earlier stop.Then: Working · the Implementer starts.', null], code);
  }
});

test('stop card: a stop at a limit the job\'s workflow set shows that number, as one at the factory\'s setting does', async () => {
  const round = { open: 1, raised: 1, reopened: 0, progress: false, least: 1 };
  const budget = { value: { tokens_per_block: 600000, changed_lines_per_block: 400 }, frozen: true };
  for (const [code, message, reason] of [
    ['gate_rounds', gateRoundsMessage(4, 4, round, 'Right.', 'Still wrong.', true), 'The Codex check reached its limit of 4 fix rounds without progress.'],
    ['iteration_limit', iterationLimitMessage(8, 7, round, 9, true), 'The Fix rounds reached their limit of 7 rounds without progress.'],
    ['gate_budget', budgetMessage(1200345, 1200000, 700, budget), 'The Codex check used up its token budget of 1,200,000 tokens.'],
    ['gate_budget', overBudgetMessage(1200345, 1200000, 700, 'clean', budget), 'The Codex check used up its token budget of 1,200,000 tokens.'],
  ] as const) {
    const row = stopped(code, { message });
    const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLAUDE_FIX })] }), [state('0', 'starting', 'working'), state('1', 'working', 'needs_human', code, 'x', 9)]);
    assert.ok(card(page).querySelector('.sf-lead')!.textContent.startsWith(reason), `${message}\n${card(page).querySelector('.sf-lead')!.textContent}`);
  }
});

test('stop card: blockers and majors start ticked, nits not; Fix ticked follows each tick in place and is off at none; it posts the batch once with the ticked ids in the offer\'s order and the field as its note; the reply says what happens', async () => {
  const row = stopped('iteration_limit', { fixes: 3 });
  const shown = detail(row, { iterations: [iteration(1, { review: CLAUDE_FIX })], ledger: [ledgerEntry('R4', 'open')] });
  const page = await withEntries(row, shown, [state('2', 'working', 'needs_human', 'iteration_limit', 'x', 9)]);
  const offer = (shown as unknown as { stop_findings: { offer_id: string; findings: Array<{ id: string }> } }).stop_findings;
  const boxes = (): FakeElement[] => card(page).querySelectorAll('input[type="checkbox"]');
  const fix = (): FakeElement => page.$('sf-batch');
  const setBox = async (box: FakeElement, checked: boolean): Promise<void> => {
    box.checked = checked;
    box.click();
    await page.flush();
  };
  await setBox(boxes()[0]!, false);
  await setBox(boxes()[1]!, false);
  assert.deepEqual([fix().textContent, fix().disabled, fix().getAttribute('title')], ['Fix ticked (0)', true, 'tick a finding to fix first.']);
  fix().click();
  await page.flush();
  assert.equal(posts(page).length, 0);
  await setBox(boxes()[2]!, true);
  await setBox(boxes()[0]!, true);
  assert.deepEqual([fix().textContent, fix().disabled], ['Fix ticked (2)', false]);
  page.$('sf-note').value = 'Keep the lock, then rename.';
  page.$('sf-note').dispatch('input');
  fix().click();
  fix().click();
  await page.flush();
  assert.deepEqual(sent(page), [['settle', { offer_id: offer.offer_id, selected_ids: [offer.findings[0]!.id, offer.findings[2]!.id], note: 'Keep the lock, then rename.' }]]);
  // While it is out the card's batch is off.
  assert.equal(fix().disabled, true);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Sent: the Implementer works on the fixes you chose; the findings left are accepted risks.');
  // The sent note leaves the field.
  assert.equal(page.$('sf-note').value, '');
});

test('stop card: at no tick an escalation accepts them all and reviews again, or applies the earlier fixes; a churn stop settles each offered entry with the field as its note', async () => {
  const row = stopped('escalated', { stop: { items: [{}], saves_lines: null } });
  const ledger = [ledgerEntry('R1', 'escalated', { response: 'Which language?' })];
  const page = await withEntries(row, detail(row, { ledger }), [state('2', 'working', 'needs_human', 'escalated', 'x', 9)]);
  const box = card(page).querySelector('input[type="checkbox"]')!;
  box.checked = false;
  box.click();
  await page.flush();
  assert.deepEqual([page.$('sf-batch').textContent, page.$('sf-batch').disabled], ['Accept all and review again', false]);
  page.$('sf-batch').click();
  await page.flush();
  assert.deepEqual(sent(page).map(([action, body]) => [action, (body as { selected_ids: string[] }).selected_ids]), [['settle', []]]);
  // An earlier fix the user decided still waits: the button says it applies it.
  const earlier = [...ledger, ledgerEntry('R0', 'user_fix', { asked: 0, settled: { decision: 'fix', note: '', at: at(1) } })];
  const second = await withEntries(row, detail(row, { ledger: earlier }), [state('2', 'working', 'needs_human', 'escalated', 'x', 9)]);
  const other = card(second).querySelector('input[type="checkbox"]')!;
  other.checked = false;
  other.click();
  await second.flush();
  assert.equal(second.$('sf-batch').textContent, 'Accept remaining and apply earlier fixes');

  const churn = stopped('review_churn', { stop: { items: [{}], saves_lines: null } });
  const contested = ledgerEntry('R1', 'contested', { response: 'Done.', evidence: 'README.md:1' });
  const third = await withEntries(churn, detail(churn, { iterations: [iteration(1, { review: CLEAN })], ledger: [contested, ledgerEntry('R2', 'open')] }), [state('2', 'working', 'needs_human', 'review_churn', 'x', 9)]);
  // Only settle_ids (the contested R1) has Accept risk and Must fix; no tick, no Fix ticked.
  assert.deepEqual(card(third).querySelectorAll('li.sf-finding').map((item) => item.querySelectorAll('[data-settle]').map((node) => node.textContent)), [['Accept risk', 'Must fix'], []]);
  assert.equal(third.document.getElementById('sf-batch'), null);
  third.$('sf-note').value = 'Known limit.';
  third.$('sf-note').dispatch('input');
  buttonIn(card(third), 'Accept risk').click();
  await third.flush();
  assert.deepEqual(sent(third), [['settle', { id: 'R1', decision: 'accept', note: 'Known limit.' }]]);
});

test('stop card: with a Fix saved and not applied (a batch interrupted after its ledger), the card shows no ticks and Apply the saved fix is on, with nothing left to tick too; it posts the offer once without ids', async () => {
  const settled = { decision: 'fix', note: '', at: at(1), batch: { stop_id: 's', offer_id: 'o' } };
  for (const [code, ledger] of [
    ['gate_budget', [ledgerEntry('R1', 'user_fix', { asked: 1, settled })]],
    ['gate_rounds', [ledgerEntry('R1', 'open')]],
    ['iteration_limit', [ledgerEntry('R1', 'open'), ledgerEntry('R2', 'user_fix', { asked: 1, settled })]],
  ] as const) {
    const row = stopped(code, {});
    const base = detail(row, { ledger });
    const offer = { ...(base as unknown as { stop_findings: { findings: unknown[] } }).stop_findings, saved_fix: true, offer_id: `saved-${code}` };
    const page = await withEntries(row, detail(row, { ledger, stop_findings: offer }), [state('2', 'working', 'needs_human', code, 'x', 9)]);
    assert.deepEqual([findingRows(page).map(([, box]) => box), card(page).querySelectorAll('input[type="checkbox"]').length], [offer.findings.map(() => null), 0], code);
    assert.equal(offer.findings.length, code === 'gate_budget' ? 0 : 1, code);
    assert.ok(card(page).all().some((node) => node.textContent === 'A fix was saved for this stop and has not started yet: apply it as saved to go on.'), code);
    assert.deepEqual([page.$('sf-batch').textContent, page.$('sf-batch').disabled], ['Apply the saved fix', false], code);
    page.$('sf-batch').click();
    page.$('sf-batch').click();
    await page.flush();
    assert.deepEqual(sent(page), [['settle', { offer_id: `saved-${code}`, selected_ids: [] }]], code);
    posts(page)[0]!.respond(200, { ok: true, result: { state: 'working' } });
    await page.flush();
    assert.equal(page.$('action-status').textContent, 'Sent: the Implementer works on the fixes you chose; the findings left are accepted risks.', code);
  }
});

test('stop card: Send and Ctrl+Enter send the card\'s field (Enter is a new line); an empty field sends "Go on." where Tell it to go on is offered; the draft and the ticks stay across a redraw of the same stop and start again at a new stop', async () => {
  const row = stopped('gate_rounds', { gate_fixes: 3 });
  const shown = detail(row, { iterations: [iteration(1, { review: CLEAN, gate: CLAUDE_FIX })] });
  const page = await withEntries(row, shown, [state('2', 'working', 'needs_human', 'gate_rounds', 'x', 9)]);
  const note = (): FakeElement => page.$('sf-note');
  // The nit unticked, the major ticked; untick the major, tick the nit, type a draft.
  const boxes = (): FakeElement[] => card(page).querySelectorAll('input[type="checkbox"]');
  assert.deepEqual(boxes().map((box) => box.checked === true), [true, false]);
  boxes()[0]!.checked = false;
  boxes()[0]!.click();
  boxes()[1]!.checked = true;
  boxes()[1]!.click();
  note().value = 'Mind the lock.';
  note().dispatch('input');
  note().focus();
  // A live entry redraws the Stream: the field keeps its draft and the focus, the ticks stay.
  page.streams.at(-1)!.emit('entries', { line: 3, entries: [{ k: '3', ts: at(10), it: 1, who: 'factory', t: 'note', text: 'A note.' }] });
  await update(page, row, shown);
  assert.deepEqual([note().value, page.document.activeElement === note(), boxes().map((box) => box.checked === true)], ['Mind the lock.', true, [false, true]]);
  page.key('Enter');
  assert.equal(posts(page).length, 0);
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.deepEqual(sent(page), [['say', { message: 'Mind the lock.' }]]);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  assert.equal(note().value, '');
  // An empty field: Send and Tell it to go on send "Go on.".
  page.$('sf-send').click();
  await page.flush();
  assert.deepEqual(sent(page)[1], ['say', { message: 'Go on.' }]);
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  buttonIn(card(page), 'Tell it to go on').click();
  await page.flush();
  assert.deepEqual(sent(page)[2], ['say', { message: 'Go on.' }]);
  // Another stop (a new updated_at): the ticks start again from the offer.
  const later = stopped('gate_rounds', { gate_fixes: 3, updated_at: '2026-11-01T11:00:00.000Z' });
  await update(page, later, detail(later, { iterations: [iteration(1, { review: CLEAN, gate: CLAUDE_FIX })] }));
  assert.deepEqual(boxes().map((box) => box.checked === true), [true, false]);
});

test('stop card: Accept the risk… asks "Continue with N unapplied findings?" with the server\'s count whatever the ticks; Cancel, a changed offer or a changed availability post nothing; Confirm posts accept once with an empty body', async () => {
  const row = stopped('gate_rounds', { gate_fixes: 3 });
  const shown = detail(row, { iterations: [iteration(1, { review: CLEAN, gate: CLAUDE_FIX })] });
  const page = await withEntries(row, shown, [state('2', 'working', 'needs_human', 'gate_rounds', 'x', 9)]);
  const accept = (): FakeElement => buttonIn(card(page), 'Accept the risk…');
  accept().click();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent, page.$('confirm-text').textContent, page.$('confirm-ok').textContent],
    [false, 'Accept the risk on app/T-1?', 'Continue with 2 unapplied findings? The ticket will continue to tests and prepare the merge request text.', 'Accept the risk']);
  // While it is open the card's actions are off.
  assert.equal(page.$('sf-batch').disabled, true);
  page.$('confirm-cancel').click();
  await page.flush();
  assert.equal(posts(page).length, 0);
  // A changed offer while it is open: Confirm posts nothing and says why.
  accept().click();
  await page.flush();
  await update(page, row, detail(row, { iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })] }));
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual([posts(page).length, page.$('action-status').textContent], [0, 'Not sent: the stop changed while the confirmation was open; choose again.']);
  // The same offer: Confirm posts accept once, its body empty.
  accept().click();
  await page.flush();
  page.$('confirm-ok').click();
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(sent(page), [['accept', {}]]);
});

test('stream client (SF-203): a simplify_offered stop keeps its sentence and its suggestions (with their file buttons) in sight under a written explanation, and Skip, primary (no Simplify: sf simplify only)', async () => {
  const row = stopped('simplify_offered', { iteration: 1, stop: { items: [SUGGESTION], saves_lines: 3 } });
  const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLEAN, simplify: SIMPLIFY })], explanation: explanationOf(row) }), [state('2', 'working', 'needs_human', 'simplify_offered', 'x', 9)]);
  const block = page.$('stopblock');
  assert.deepEqual(children(block).map((child) => child.className).slice(0, 6), ['stop-head', 'stop-sentence', 'explain', 'findings', 'stop-note', 'stop-choice']);
  assert.equal(part(page, 'stop-sentence'), 'The simplification pass suggests 1 change (saves about 3 lines).');
  assert.match(children(block)[3]!.textContent, /^#1src\/guard\.tsThe second guard\.Why: The first one covers it\.saves about 3 lines$/);
  assert.ok(byClass(block, 'pathlink').length === 1);
  assert.deepEqual(acts(page).map((node) => [node.textContent, node.className]), [['Skip', 'btn primary'], ['Send', 'btn']]);
  // Skip asks first, its suggestions listed for a follow-up.
  act(page, 'Skip').click();
  assert.deepEqual([page.$('confirm-ok').textContent, page.$('confirm-items-title').textContent], ['Skip and prepare the MR', 'Suggestions of the simplification pass (1):']);
  page.$('confirm-cancel').click();
  // The count and the savings are the Board row's, for the stop that the detail stands at alone.
  for (const [other, sentence] of [
    [{}, 'The simplification pass suggests 1 change (saves about 3 lines).'], [{ updated_at: at(20) }, 'The simplification pass suggests changes.'],
    [{ error: { code: 'simplify_other', message: 'x' } }, 'The simplification pass suggests changes.'],
  ] as const) {
    const { stop: _stop, ...bare } = row;
    const shown = await withEntries({ ...row, ...other }, detail(bare as Row, { iterations: [iteration(1, { review: CLEAN, simplify: SIMPLIFY })] }), []);
    assert.equal(part(shown, 'stop-sentence'), sentence, JSON.stringify(other));
  }
  // A row of another run of the ticket takes the detail of the old one away, and its card with it.
  const rerun = await withEntries({ ...row, created_at: at(1) }, detail(row, {}), []);
  assert.equal(rerun.document.getElementById('stopblock'), null);
});

test('stream client (SF-128): a test run is one entry, running and then its result joined by run, its output behind the toggle; an Accept shows on its own; the Accept confirmation names the command', async () => {
  const run = at(20);
  const started: Entry = { k: '0', ts: at(20), it: 1, who: 'factory', t: 'tests', run, command: 'npm test' };
  const ended: Entry = { k: '1', ts: at(22), it: 1, who: 'factory', t: 'tests_result', run, command: 'npm test', outcome: 'failed', exit_code: 1, timed_out: false, ms: 120000, reason: null, tail: 'not ok 2', tail_truncated: true };
  const row = stopped('tests_failed', { message: TESTS_FAILED_MESSAGE });
  const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLEAN })] }), [started]);
  const line = (k: string): string => entryOf(page, k).querySelector('.line')!.textContent;
  assert.deepEqual([line('0'), entryOf(page, '0').className], ['Tests running', 'e e-tests who-factory']);
  assert.equal(byClass(entryOf(page, '0'), 'mono')[0]!.textContent, 'npm test');
  const live = page.streams.at(-1)!;
  live.emit('entries', { line: 1, entries: [ended] });
  assert.deepEqual([nodes(page).map((node) => node.dataset.k), line('0')], [['0'], 'Tests failed (exit 1) after 2 min']);
  assert.equal(byClass(entryOf(page, '0'), 'more').length, 0);
  // The output's last lines are Show everything's.
  assert.equal(entryOf(page, '0').querySelector('button.line'), null);
  showEverything(page);
  entryOf(page, '0').querySelector('button.line')!.click();
  assert.deepEqual(byClass(entryOf(page, '0'), 'more')[0]!.children.map((child) => child.textContent), ['Output, its last lines', 'not ok 2']);
  // Other outcomes, and a result without its run (the Accept) as an entry of its own.
  live.emit('entries', { line: 2, entries: [
    { ...ended, k: '2', run: at(30), outcome: 'accepted_failing', tail: '' },
    { ...ended, k: '3', run: at(31), outcome: 'unavailable', exit_code: 127, reason: 'the command was not found (exit 127)', tail: '' },
    { ...ended, k: '4', run: at(32), outcome: 'passed', exit_code: 0, ms: 12_000, tail: '' },
    { ...ended, k: '5', run: at(33), outcome: 'failed', exit_code: null, timed_out: true, ms: 1_800_000, tail: '' },
  ] });
  assert.deepEqual(['2', '3', '4', '5'].map(line), [
    'Tests accepted by you without passing (exit 1)', 'Tests could not run (the command was not found (exit 127))', 'Tests passed after 12 s', 'Tests timed out after 30 min',
  ]);
  act(page, 'Accept and prepare MR').click();
  assert.equal(page.$('confirm-text').textContent, 'Accepts round 1 without passing tests (`npm test`); the ticket records it, and so does the merge request\'s text where it lists the checks.');
  assert.equal(page.$('confirm-ok').textContent, 'Accept and prepare the MR');
});

test('stream client (SF-550): an e2e run shows as a test run does, in its own words; its result joins its own start, not the test run\'s with the same run, whichever comes first; the Accept confirmation names the test command', async () => {
  const run = at(20);
  const start = (k: string, extra: Record<string, unknown>): Entry => ({ k, ts: at(20), it: 1, who: 'factory', t: 'tests', run, command: 'npm test', ...extra });
  const end = (k: string, extra: Record<string, unknown>): Entry => ({ k, ts: at(32), it: 1, who: 'factory', t: 'tests_result', run, command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, ms: 720_000, reason: null, tail: '', tail_truncated: false, ...extra });
  const e2e = { command: 'bash e2e.sh', check: 'e2e' };
  const row = stopped('tests_failed', { message: TESTS_FAILED_MESSAGE });
  const text = (page: Page, k: string): string[] => ['.line', '.mono'].map((part) => entryOf(page, k).querySelector(part)!.textContent);
  const testsEnd = end('2', { outcome: 'failed', exit_code: 1, ms: 120_000 });
  const e2eEnd = end('3', { ...e2e, failing: 0, tail: 'ok <b>1</b>' });
  for (const [starts, ends] of [[['0', '1'], [testsEnd, e2eEnd]], [['1', '0'], [e2eEnd, testsEnd]]] as const) {
    const begun = { 0: start('0', {}), 1: start('1', e2e) };
    const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLEAN })] }), starts.map((k) => begun[k]));
    assert.deepEqual([text(page, '0'), text(page, '1')], [['Tests running', 'npm test'], ['E2E specs running', 'bash e2e.sh']]);
    ends.forEach((entry, index) => page.streams.at(-1)!.emit('entries', { line: 2 + index, entries: [entry] }));
    assert.deepEqual([nodes(page).length, text(page, '0'), text(page, '1')], [2, ['Tests failed (exit 1) after 2 min', 'npm test'], ['E2E specs passed after 12 min', 'bash e2e.sh']]);
    act(page, 'Accept and prepare MR').click();
    assert.equal(page.$('confirm-text').textContent, 'Accepts round 1 without passing tests (`npm test`); the ticket records it, and so does the merge request\'s text where it lists the checks.');
    // With Show everything the line opens the output's last lines, as text.
    assert.equal(entryOf(page, '1').querySelector('button.line'), null);
    showEverything(page);
    entryOf(page, '1').querySelector('button.line')!.click();
    const more = byClass(entryOf(page, '1'), 'more')[0]!;
    assert.deepEqual([more.children.map((child) => child.textContent), more.querySelector('b')], [['Output', 'ok <b>1</b>'], null]);
  }
  // Results without their start show on their own, a test run of the same run notwithstanding.
  const failed = { ...e2e, outcome: 'failed', exit_code: 1 };
  const alone = await withEntries(row, detail(row), [
    start('0', {}), end('1', { ...failed, failing: 3 }), end('2', { ...failed, failing: 1 }), end('3', { ...failed, failing: 0 }), end('4', { ...failed, failing: null }),
    end('5', { ...failed, exit_code: null, timed_out: true, ms: 4_500_000, failing: 2 }), end('6', { ...e2e, outcome: 'unavailable', exit_code: null, reason: 'no answer on port 8080', failing: 0 }),
    end('7', { ...e2e, outcome: 'accepted_failing', exit_code: 1, failing: 3 }), end('8', { ...e2e, outcome: 'accepted_failing', exit_code: null, reason: 'no answer on port 8080', failing: 0 }),
  ]);
  assert.deepEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8'].map((k) => text(alone, k)[0]), [
    'Tests running', 'E2E specs failed (exit 1) after 12 min, 3 failing specs listed', 'E2E specs failed (exit 1) after 12 min, 1 failing spec listed', 'E2E specs failed (exit 1) after 12 min', 'E2E specs failed (exit 1) after 12 min',
    'E2E specs timed out after 75 min, 2 failing specs listed', 'E2E specs could not run (no answer on port 8080)', 'E2E specs accepted by you without passing (exit 1)', 'E2E specs accepted by you without running (no answer on port 8080)',
  ]);
});

test('stream client (SF-550): a failed e2e run with a reason says it, and its Accept is one of a failure; the Accept of a run that could not run says without running, by the last e2e result of its iteration; a test run keeps its words', async () => {
  const heap = 'Node heap limit reached';
  const port = '127.0.0.1:8080 stopped answering during the run';
  const start = (k: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(20), it: 1, who: 'factory', t: 'tests', run: at(20), command: 'bash e2e.sh', check: 'e2e', ...extra });
  const end = (k: string, outcome: string, reason: string | null, extra: Record<string, unknown> = {}): Entry => ({
    k, ts: at(32), it: 1, who: 'factory', t: 'tests_result', run: at(20), command: 'bash e2e.sh', outcome, exit_code: 134, timed_out: false, ms: 720_000, reason, tail: '', tail_truncated: false, check: 'e2e', failing: 0, ...extra,
  });
  const tests = { command: 'npm test', check: undefined, failing: undefined };
  // The Accept's run is its own time, so it never joins a start.
  const accept = (k: string, reason: string | null, extra: Record<string, unknown> = {}): Entry => end(k, 'accepted_failing', reason, { run: at(40), ...extra });
  const row = job('preparing_mr');
  const linesOf = async (entries: Entry[]): Promise<string[]> => nodes(await withEntries(row, detail(row), entries)).map((node) => node.querySelector('.line')!.textContent);
  assert.deepEqual(await linesOf([start('0'), end('1', 'failed', heap, { failing: 3 }), accept('2', heap)]), [
    `E2E specs failed (${heap}) after 12 min, 3 failing specs listed`, `E2E specs accepted by you without passing (${heap})`,
  ]);
  // A reason wins over the exit and the timeout, as in the factory's other texts; HTML in it is text.
  assert.deepEqual(await linesOf([start('0'), end('1', 'failed', 'the test run changed <b>.claude</b>', { exit_code: null, timed_out: true, ms: 4_500_000 })]), ['E2E specs failed (the test run changed <b>.claude</b>) after 75 min']);
  // A run that ended without a reason, timed out or not.
  assert.deepEqual(await linesOf([end('1', 'failed', null, { exit_code: null, timed_out: true }), accept('2', null, { exit_code: null, timed_out: true })]), ['E2E specs timed out after 12 min', 'E2E specs accepted by you without passing (timed out)']);
  // One that could not run, though its command had exited: neither the test run's failure nor another iteration's e2e result decides.
  assert.deepEqual(await linesOf([start('0', { run: at(21) }), start('1', { run: at(21), ...tests }), end('2', 'unavailable', port, { run: at(21) }), end('3', 'failed', null, { run: at(21), ...tests }), end('4', 'failed', heap, { it: 2, run: at(22) }), accept('5', port)]), [
    `E2E specs could not run (${port})`, 'Tests failed (exit 134) after 12 min', `E2E specs failed (${heap}) after 12 min`, `E2E specs accepted by you without running (${port})`,
  ]);
  // The latest result by its end decides: a run that started first can end last.
  assert.deepEqual((await linesOf([start('8', { run: at(21) }), start('9', { run: at(22) }), end('10', 'unavailable', port, { run: at(22) }), end('11', 'failed', heap, { run: at(21) }), accept('12', heap)])).at(-1), `E2E specs accepted by you without passing (${heap})`);
  // Without the run's result the page cannot tell: it claims only what is true of both.
  assert.deepEqual(await linesOf([accept('1', heap)]), [`E2E specs accepted by you without passing (${heap})`]);
  // The test command's sentences stay.
  assert.deepEqual(await linesOf([end('1', 'failed', heap, { ...tests, ms: 4_500_000 }), accept('2', heap, tests)]), ['Tests failed (exit 134) after 1 h 15 min', `Tests accepted by you without running (${heap})`]);
});

// A run of the tests on GitHub as the server sends it: its address, its start and its result.
const RUN_URL = 'https://github.com/acme/factory/actions/runs/1001';
const onGithub = (k: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(20), it: 1, who: 'factory', t: 'tests', run: at(20), command: 'npm test', github: { url: RUN_URL }, ...extra });
const githubEnd = (k: string, outcome: string, extra: Record<string, unknown> = {}, github: Record<string, unknown> = {}): Entry => ({
  k, ts: at(30), it: 1, who: 'factory', t: 'tests_result', run: at(20), command: 'npm test', outcome, exit_code: null, timed_out: false, ms: 540_000, reason: null, tail: '', tail_truncated: false, github: { url: RUN_URL, ...github }, ...extra,
});
// The lines an entry's body shows, and its links as [text, href, target, rel].
const linesIn = (node: FakeElement): string[] => (byClass(node, 'body')[0]!.children as FakeElement[]).map((child) => child.textContent);
const linksIn = (node: FakeElement): string[][] => node.all().filter((element) => element.tagName === 'A').map((link) => [link.textContent, link.href, link.target, link.rel]);
const RUN_LINK = 'Open the run on GitHub ↗';
const LINKED = [[RUN_LINK, RUN_URL, '_blank', 'noopener noreferrer']];

test('stream client (SF-542): a run on GitHub says how it ended, then its details and the link to it, then the command; the same with Show everything on and off', async () => {
  const lost = 'no usable answer from GitHub for 5 min (502; try again)';
  const left = 'the worktree /wt/m could not be removed; the run (passed) is not applied';
  // Each outcome: its entry, its first line and what stands before the link.
  const rows: Array<[Entry, string, string]> = [
    [onGithub('0'), 'Tests running on GitHub', ''],
    [githubEnd('0', 'passed', { exit_code: 0, ms: 600_000 }), 'Tests passed on GitHub after 10 min', ''],
    [githubEnd('0', 'passed', { exit_code: 0, ms: null }), 'Tests passed on GitHub', ''],
    [githubEnd('0', 'failed', { exit_code: 1 }, { failed: 'Part 3 and Part 7' }), 'Tests failed on GitHub after 9 min', 'Failed: Part 3 and Part 7'],
    [githubEnd('0', 'accepted_failing', { exit_code: 1 }, { failed: 'Part 3 and Part 7' }), 'Tests accepted by you without passing', 'Failed: Part 3 and Part 7'],
    [githubEnd('0', 'accepted_failing', { reason: left }), 'Tests accepted by you without passing', left],
    [githubEnd('0', 'unavailable', { reason: `GitHub gave no result: ${lost}; they run on this machine now` }, { no_result: lost }), 'GitHub gave no result, so the tests run on the factory machine now', 'No usable answer from GitHub for 5 min (502; try again)'],
    [githubEnd('0', 'unavailable', { reason: 'GitHub gave no result: a newer run of the same commit counts instead' }, { replaced: true }), 'A newer run on GitHub replaced this one', ''],
    [githubEnd('0', 'unavailable', { reason: 'passed on GitHub, but origin/release/2.1 moved meanwhile; they run again' }, { moved: 'release/2.1' }), 'Tests passed on GitHub, but release/2.1 moved on, so they run again', ''],
    [githubEnd('0', 'unavailable', { reason: left }), 'The run on GitHub does not count', left],
  ];
  const row = job('preparing_mr');
  for (const [entry, first, before] of rows) {
    // A result with its start, joined, and one the page has no start of.
    for (const entries of entry.t === 'tests' ? [[entry]] : [[onGithub('0'), { ...entry, k: '1' }], [entry]]) {
      const page = await withEntries(row, detail(row), entries);
      for (const everything of [false, true]) {
        const node = entryOf(page, '0');
        assert.deepEqual([nodes(page).length, linesIn(node)], [1, [first, `${before}${before === '' ? '' : ' · '}${RUN_LINK}`, 'npm test']], `${first}, everything ${everything}`);
        assert.deepEqual(linksIn(node), LINKED, first);
        assert.equal(byClass(node, 'run-place')[0]!.className, 'muted fs12 run-place');
        // Nothing but its line says how it ended: no mark on the entry.
        assert.equal(node.className, `e e-${entries[0]!.t} who-factory`);
        if (!everything) showEverything(page);
      }
    }
  }
});

test('stream client (SF-542): a run on GitHub that is still going gets its result live; a result without github counts as its start\'s; the focus stays on the link; the runs after it here read as before', async () => {
  const row = job('preparing_mr');
  const page = await withEntries(row, detail(row), [onGithub('0'), onGithub('1', { run: at(21) })]);
  showEverything(page);
  const live = page.streams.at(-1)!;
  assert.deepEqual([linesIn(entryOf(page, '0')), linesIn(entryOf(page, '1'))], [['Tests running on GitHub', RUN_LINK, 'npm test'], ['Tests running on GitHub', RUN_LINK, 'npm test']]);
  entryOf(page, '0').querySelector('.run-place a')!.focus();
  live.emit('entries', { line: 2, entries: [githubEnd('2', 'failed', { exit_code: 1, tail: 'not ok 2' }, { failed: 'Part 3' })] });
  assert.deepEqual(linesIn(entryOf(page, '0')), ['Tests failed on GitHub after 9 min', `Failed: Part 3 · ${RUN_LINK}`, 'npm test']);
  // The output's button now stands before the link that had the focus.
  assert.deepEqual([page.document.activeElement?.textContent, page.document.activeElement?.closest('li.e')?.dataset.k], [RUN_LINK, '0']);
  // A stop ended the run without the field: its start says where it was.
  live.emit('entries', { line: 3, entries: [githubEnd('3', 'unavailable', { run: at(21), reason: 'the target could not be saved', github: undefined })] });
  assert.deepEqual([linesIn(entryOf(page, '1')), linksIn(entryOf(page, '1'))], [['The run on GitHub does not count', `the target could not be saved · ${RUN_LINK}`, 'npm test'], LINKED]);
  // The tests go on here: a run without github has no second line.
  live.emit('entries', { line: 4, entries: [onGithub('4', { run: at(31), github: undefined })] });
  assert.deepEqual([linesIn(entryOf(page, '4')), linksIn(entryOf(page, '4'))], [['Tests running', 'npm test'], []]);
  live.emit('entries', { line: 5, entries: [githubEnd('5', 'unavailable', { run: at(31), reason: 'the sandbox could not be built', github: undefined })] });
  assert.deepEqual(linesIn(entryOf(page, '4')), ['Tests could not run (the sandbox could not be built)', 'npm test']);
});

test('stream client (SF-542): only an address on github.com becomes a link; without one the words stand alone, and an empty second line is left out', async () => {
  const row = job('preparing_mr');
  for (const url of ['http://github.com/a/b', 'https://github.com.evil.example/a', 'https://evil.example/https://github.com/a', 'https://github.com/', 'https://github.com/a b', 'javascript:alert(1)//https://github.com/a', '']) {
    const page = await withEntries(row, detail(row), [onGithub('0', { github: { url } }), githubEnd('1', 'failed', { run: at(21), exit_code: 1 }, { url, failed: 'Part <b>3</b>' })]);
    assert.deepEqual([linesIn(entryOf(page, '0')), linesIn(entryOf(page, '1'))], [['Tests running on GitHub', 'npm test'], ['Tests failed on GitHub after 9 min', 'Failed: Part <b>3</b>', 'npm test']], url);
    assert.deepEqual([linksIn(page.$('stream')), page.$('stream').querySelector('.run-place b')], [[], null], url);
  }
});

test('stream client (SF-542): a failure on GitHub with output: its line is the button that opens the output, and the link stands outside it', async () => {
  const row = job('working');
  const page = await withEntries(row, detail(row), [onGithub('0'), githubEnd('1', 'failed', { exit_code: 1, tail: 'Part 3, step Tests:\nnot ok 2', tail_truncated: true }, { failed: 'Part 3' })]);
  assert.equal(entryOf(page, '0').querySelector('button.line'), null);
  showEverything(page);
  const line = (): FakeElement => entryOf(page, '0').querySelector('button.line')!;
  assert.deepEqual([line().textContent, linksIn(line()), linksIn(entryOf(page, '0'))], ['Tests failed on GitHub after 9 min', [], LINKED]);
  line().click();
  assert.deepEqual(linesIn(entryOf(page, '0')), ['Tests failed on GitHub after 9 min', `Failed: Part 3 · ${RUN_LINK}`, 'npm test', 'Output, its last linesPart 3, step Tests:\nnot ok 2']);
  line().click();
  assert.equal(byClass(entryOf(page, '0'), 'more').length, 0);
});

test('stream client (SF-326): an e2e stop\'s Accept confirmation says without passing e2e specs', async () => {
  const row = stopped('e2e_failed', { message: E2E_FAILED_MESSAGE });
  const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLEAN })] }), []);
  act(page, 'Accept and prepare MR').click();
  assert.equal(page.$('confirm-text').textContent, 'Accepts round 1 without passing e2e specs; the ticket records it, and so does the merge request\'s text where it lists the checks.');
  assert.equal(page.$('confirm-ok').textContent, 'Accept and prepare the MR');
});

test('stream client: the stop moves with the job: it is live only while the job waits and on its last needs_human entry; a churn entry settles with the card\'s field as its note; an earlier stop says what became of it', async () => {
  const row = stopped('review_churn', { stop: { items: [{}, {}], saves_lines: null } });
  const contested = (id: string) => ledgerEntry(id, 'contested', { response: 'Done.', evidence: 'README.md:1' });
  const ledger = [contested('R1'), contested('R2')];
  const reviewed = [iteration(1, { review: CLEAN })];
  const page = await withEntries(row, detail(row, { iterations: reviewed, ledger }), [state('2', 'working', 'needs_human', 'review_churn', 'x', 9)]);
  // Settle: posted at once, the card's field its note.
  const finding = (id: string): FakeElement => page.$('stopblock').all().find((element) => element.dataset.id === id)!;
  page.$('sf-note').value = 'English only.';
  page.$('sf-note').dispatch('input');
  buttonIn(finding('R2'), 'Must fix').click();
  await page.flush();
  assert.deepEqual(sent(page), [['settle', { id: 'R2', decision: 'fix', note: 'English only.' }]]);
  // While it is out, the buttons wait with the reason.
  assert.deepEqual([buttonIn(finding('R1'), 'Accept risk').disabled, buttonIn(finding('R1'), 'Accept risk').getAttribute('title')], [true, 'a settlement was requested; waiting for its outcome.']);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'needs_human', id: 'R2', status: 'user_fix', waiting: ['R1'] } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Settled R2: to be fixed. Still to settle: R1.');
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent, page.$('sf-note').value], [false, 'Settled', '']);
  // The settled entry leaves the card's offer.
  const settled = [ledger[0]!, { ...ledger[1]!, status: 'user_fix', settled: { decision: 'fix', note: 'English only.', at: '2026-11-01T10:20:00.000Z' } }];
  await update(page, row, detail(row, { iterations: reviewed, ledger: settled }));
  assert.deepEqual([finding('R1') !== undefined, finding('R2')], [true, undefined]);
  buttonIn(finding('R1'), 'Accept risk').click();
  await page.flush();
  assert.deepEqual(sent(page)[1], ['settle', { id: 'R1', decision: 'accept', note: '' }]);
  // The job goes on: the stop is no longer live, and says what became of it.
  const working = job('working', { iteration: 1 });
  await update(page, working, detail(working, { ledger: settled }));
  assert.equal(page.document.getElementById('stopblock'), null);
  assert.equal(byClass(entryOf(page, '2'), 'verdict')[0]!.textContent, 'Your decision');
  assert.match(byClass(entryOf(page, '2'), 'stop')[0]!.textContent, /You had R2 fixed\.$/);
  // A later stop is the live one; the earlier stays plain.
  page.streams.at(-1)!.emit('entries', { line: 3, entries: [state('3', 'working', 'needs_human', 'max_turns', 'Turns.', 20)] });
  await update(page, stopped('max_turns', { updated_at: at(20) }));
  assert.equal(page.$('stopblock').closest('li.e'), entryOf(page, '3'));
  assert.equal(entryOf(page, '2').querySelector('#stopblock'), null);
});

test('stream client: a live redraw keeps the focus on the Stream\'s control it was on: a settle button, a file link, the stop card\'s field with its text and its selection', async () => {
  const row = stopped('review_churn', { stop: { items: [{}, {}], saves_lines: null } });
  const ledger = [ledgerEntry('R1', 'contested', { response: 'Done.' }), ledgerEntry('R2', 'contested', { response: 'Done.' })];
  const page = await withEntries(row, detail(row, { iterations: [iteration(1, { review: CLEAN })], ledger }), [state('2', 'working', 'needs_human', 'review_churn', 'x', 9)]);
  const finding = (id: string): FakeElement => page.$('stopblock').all().find((element) => element.dataset.id === id)!;
  // The focus as its finding's id ("-" outside of one) and its text or field, so a failure prints a string.
  const focused = (): string => {
    const active = page.document.activeElement;
    return active === null ? '' : `${active.closest('[data-id]')?.dataset.id ?? '-'} ${active.tagName} ${active.id || (active.dataset.cfile ?? active.textContent)}`;
  };
  let line = 10;
  const live = async (): Promise<void> => {
    line += 1;
    page.streams.at(-1)!.emit('entries', { line, entries: [{ k: String(line), ts: at(line), it: 1, who: 'factory', t: 'note', text: `Line ${line}.` }] });
    await page.flush();
  };
  buttonIn(finding('R2'), 'Must fix').focus();
  await live();
  assert.equal(focused(), 'R2 BUTTON Must fix');
  finding('R2').querySelector('.pathlink')!.focus();
  await live();
  assert.equal(focused(), 'R2 BUTTON README.md');
  // The card's field: its text (kept by the page) and its selection come back with the focus.
  const proto = Object.getPrototypeOf(page.$('sf-note')) as { setSelectionRange?: (start: number, end: number) => void };
  proto.setSelectionRange = function (this: { selectionStart?: number; selectionEnd?: number }, start: number, end: number) {
    Object.assign(this, { selectionStart: start, selectionEnd: end });
  };
  try {
    const note = page.$('sf-note');
    note.value = 'English only.';
    note.dispatch('input');
    note.focus();
    Object.assign(note, { selectionStart: 3, selectionEnd: 7 });
    await live();
    const box = page.$('sf-note') as FakeElement & { selectionStart?: number; selectionEnd?: number };
    assert.deepEqual([focused(), box.value, box.selectionStart, box.selectionEnd, page.document.activeElement === note], ['- TEXTAREA sf-note', 'English only.', 3, 7, true]);
    // A new drawing of the card itself makes its nodes again.
    await update(page, row, detail(row, { iterations: [iteration(1, { review: CLEAN })], ledger, explanation: explanationOf(row) }));
    const drawn = page.$('sf-note') as FakeElement & { selectionStart?: number; selectionEnd?: number };
    assert.deepEqual([focused(), drawn.value, drawn.selectionStart, drawn.selectionEnd, drawn === note], ['- TEXTAREA sf-note', 'English only.', 3, 7, false]);
  } finally {
    delete proto.setSelectionRange;
  }
  assert.equal(entryOf(page, String(line)) !== undefined, true);
});

test('stream client (SF-129): the card shows the actions it receives, in their order, off with the received reason, and offers settling for settle_ids only; pending and unresolved win over a received \'\'', async () => {
  // A row whose actions no rule of the page would give this stop: the page renders them.
  const fed = (extra: Record<string, unknown> = {}): Row => ({
    ...stopped('max_turns', {}),
    actions: [{ action: 'retry', label: 'Retry', primary: true, danger: false }, { action: 'say', label: 'Send', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
    availability: { ...Object.fromEntries(ACTION_IDS.map((id) => [id, 'not from the page.'])), retry: '', say: '', abort: 'the server says no.' },
    ...extra,
  });
  const plain = (row: Row, extra: Record<string, unknown> = {}) => ({ job: row, iterations: [iteration(1)], mr: false, mr_title: null, gate: true, ledger: [], history: [], settle_ids: [], ...extra }) as ReturnType<typeof detail>;
  const control = { held: false };
  const row = fed();
  const page = await openJob(row, plain(row), {}, () => undefined, control);
  // Retry is Try again, shown while the server says it applies.
  assert.deepEqual(acts(page).map((node) => [node.textContent, node.className, node.disabled, node.getAttribute('title')]), [
    ['Try again', 'btn primary', false, null], ['Send', 'btn', true, 'write a message first.'],
  ]);
  // Abort is Job ▾'s: off as the server says, so Job ▾ is off with its reason.
  const jobToggle = page.$('jhead').querySelector('[data-jobmenu]')!;
  assert.deepEqual([jobItems(page), jobToggle.disabled, jobToggle.getAttribute('title')], [[], true, 'the server says no.']);
  // Pending wins over the received '': Retry waits for its outcome.
  control.held = true;
  act(page, 'Try again').click();
  await page.flush();
  assert.deepEqual(sent(page), [['retry', {}]]);
  assert.deepEqual([act(page, 'Try again').disabled, act(page, 'Try again').getAttribute('title')], [true, 'the MR preparation is being started again.']);
  // Unresolved wins too: the outcome is unknown until the state is read again.
  posts(page)[0]!.fail();
  await page.flush();
  assert.deepEqual([act(page, 'Try again').disabled, act(page, 'Try again').getAttribute('title')], [true, "the last action's outcome is unknown; waiting for the current state."]);
  page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1').at(-1)!.respond(200, plain(row));
  await page.flush();
  assert.equal(act(page, 'Try again').disabled, false);
  // Not applying by the server: no Try again at all.
  const off = fed({ availability: { ...row.availability as object, retry: 'only after a transient MR preparation failure.' } });
  await update(page, off, plain(off));
  assert.deepEqual(labels(page), ['Send']);

  // settle_ids at a churn stop: the entries the server lists to settle have Accept risk and Must fix;
  // another finding of the card's offer has neither.
  const ledger = [ledgerEntry('R1', 'contested', { response: 'Done.' }), ledgerEntry('R2', 'contested', { response: 'Done.' })];
  const finding = (id: string) => ({ id, severity: 'major', reviewers: ['claude'], path: 'README.md', problem: `Problem of ${id}.`, expected: 'Better.', question: null, dispute: null, initially_ticked: true });
  const stop = stopped('review_churn', { stop: { items: [{}, {}], saves_lines: null } });
  const offer = { stop_id: 's', offer_id: 'o', accept_unapplied: 2, earlier_fixes: false, findings: [finding('R1'), finding('R2')] };
  const settling = await withEntries(stop, plain(stop, { ledger, settle_ids: ['R2'], stop_findings: offer }), [state('2', 'working', 'needs_human', 'review_churn', 'x', 9)]);
  const row2 = (id: string): FakeElement => settling.$('stopblock').all().find((element) => element.dataset.id === id)!;
  assert.deepEqual(row2('R1').querySelectorAll('[data-settle]'), []);
  assert.deepEqual([buttonIn(row2('R2'), 'Accept risk').disabled, buttonIn(row2('R2'), 'Must fix').disabled], [false, false]);
});

test('stream client: the composer per state: its sentence, its message box and its actions, primary first, the job\'s own ones in Job ▾ (available ones only); a disabled action has its reason as title', async () => {
  const mr = (state: string) => ({ number: 7, url: 'https://github.com/o/r/pull/7', state });
  const cases: Array<[Row, string[], string[], 'shown' | 'hidden' | 'disabled', string]> = [
    [job('starting', { iteration: 0 }), ['Send'], ['Stop…'], 'disabled', 'The worktree is being created and the Implementer starts.'],
    [job('working'), ['Send'], ['Pause', 'Stop…'], 'shown', 'The Implementer is working on round 2.'],
    [job('awaiting_review'), [], ['Pause', 'Stop…'], 'disabled', 'Claude and Codex are reviewing round 1.'],
    [job('preparing_mr'), [], ['Pause', 'Stop…'], 'disabled', 'Writing the MR text.'],
    [job('paused', { paused: { from: 'working', step: 'turn', at: at(5) }, task_changed: true }), [], ['Resume', 'Restart…', 'Stop…'], 'shown',
      'Paused by you during round 2. Resume continues the same session (with your message, if you write one below); Restart starts the ticket again from its current plan.'],
    [job('paused', { paused: { from: 'awaiting_review', step: 'review', at: at(5) } }), [], ['Resume', 'Restart…', 'Stop…'], 'disabled',
      'Paused by you during round 1. Resume runs it again; Restart starts the ticket again from its current plan.'],
    // A pushed job's merge request actions are the Merge request screen's: one button leads there.
    [job('pushed'), ['View merge request'], ['Archive…'], 'hidden', 'Pushed at 12:05.'],
    [job('pushed', { mr: mr('closed') }), ['View merge request'], ['Archive…'], 'hidden', 'Pushed at 12:05.'],
    [job('pushed', { mr: mr('open') }), ['View merge request'], ['Archive…'], 'hidden', 'Pushed at 12:05.'],
    [job('pushed', { mr: mr('merged') }), ['View merge request'], ['Archive…'], 'hidden', 'Pushed at 12:05.'],
    [job('aborted'), [], ['Restart…', 'Archive…'], 'hidden', 'Aborted by you. The branch stays.'],
    [job('failed', { error: { code: 'start_failed', message: 'Git failed.' } }), [], ['Restart…', 'Archive…'], 'hidden', 'Failed.'],
  ];
  const page = await openJob(job('working'));
  for (const [row, buttons, own, box, sentence] of cases) {
    await update(page, row);
    const name = `${row.state} ${JSON.stringify(row.mr)}`;
    assert.deepEqual([labels(page), jobItems(page)], [buttons, own], name);
    assert.equal(page.$('composer-sentence').children[0]!.textContent, sentence, name);
    const msg = page.$('msg');
    assert.equal(box === 'hidden' ? msg.hidden : box === 'disabled' ? msg.disabled : !msg.hidden && !msg.disabled, true, name);
    // One primary, first; none on a finished job.
    const primary = buttons.length > 0 && !['pushed', 'aborted', 'failed'].includes(row.state);
    assert.equal(acts(page).filter((node) => node.className.includes('primary')).length, primary ? 1 : 0, name);
    assert.equal(acts(page)[0]?.className, buttons.length === 0 ? undefined : primary ? 'btn primary' : 'btn', name);
    // A paused job's Resume beside Job ▾ too.
    assert.equal(page.document.getElementById('resume-button')?.textContent, row.state === 'paused' ? 'Resume' : undefined, name);
  }
  // A job at work. While the reviews run it takes no message: no button in the
  // row, Pause in Job ▾, the box off with what to do first; Ctrl+Enter sends nothing. In working, Send
  // alone and primary, and the box on with its hint; paused, the box is on too.
  const showState = (state: string, extra: Record<string, unknown> = {}): Promise<void> => update(page, job(state, extra));
  const msgBox = page.$('msg') as FakeElement & { placeholder: string };
  const works = 'Message the Implementer; it reads it after the command it runs now, and nothing is stopped (Ctrl+Enter sends)';
  await showState('awaiting_review');
  assert.deepEqual([labels(page), jobItems(page)], [[], ['Pause', 'Stop…']]);
  assert.deepEqual([msgBox.hidden, msgBox.disabled, msgBox.placeholder], [false, true, 'Write here when the reviews end']);
  msgBox.value = 'Hi';
  msgBox.focus();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.deepEqual([sent(page), msgBox.value], [[], 'Hi']);
  msgBox.value = '';
  await showState('working');
  assert.deepEqual([labels(page), acts(page)[0]!.className, jobItems(page)], [['Send'], 'btn primary', ['Pause', 'Stop…']]);
  assert.deepEqual([msgBox.hidden, msgBox.disabled, msgBox.placeholder], [false, false, works]);
  await showState('paused', { paused: { from: 'working', step: 'turn', at: at(5) } });
  assert.deepEqual([msgBox.disabled, msgBox.placeholder, page.$('resume-button').disabled], [false, 'Resume sends this to the Implementer, if you write one', false]);
  const reads = 'Message the Implementer; it reads it at its next step (Ctrl+Enter sends)';
  await showState('starting', { iteration: 0 });
  assert.deepEqual([labels(page), msgBox.disabled, msgBox.placeholder], [['Send'], true, reads]);
  // MR preparation: the label of what runs now; a detail alone (no jobs event) moves the sentence on.
  await update(page, job('preparing_mr', { preparation_label: 'Running the tests' }));
  assert.equal(page.$('composer-sentence').children[0]!.textContent, 'Running the tests.');
  const e2e = job('preparing_mr', { preparation_label: 'Waiting for SF-438\'s end-to-end run' });
  served.get(page)!.detail = detail(e2e);
  page.streams.at(-1)!.emit('job', detail(e2e));
  await page.flush();
  assert.equal(page.$('composer-sentence').children[0]!.textContent, 'Waiting for SF-438\'s end-to-end run.');
  // A job ready for review: its state stands in the row in place of a sentence; #acts holds Send
  // only, in .crow, hidden until Ask for a change; the row has one primary.
  await update(page, job('ready_for_human_review'));
  assert.deepEqual(acts(page).map((node) => [node.textContent, node.className]), [['Send', 'btn']]);
  assert.deepEqual([page.$('composer-sentence').hidden, page.$('composer-sentence').children.length], [true, 0]);
  assert.deepEqual([page.$('msg').hidden, page.$('msg').disabled, page.$('composer').querySelector('.crow')!.hidden], [false, false, true]);
  const row = page.$('ready-panel').children as FakeElement[];
  assert.deepEqual([row[0]!.className, row[0]!.textContent], ['ready-chip', 'Review']);
  assert.deepEqual([row[1]!.textContent, row[1]!.className, row[1]!.dataset.goto], ['Review the merge request', 'btn primary', 'mr']);
  assert.equal(page.$('ready-panel').all().filter((node) => node.classList.contains('primary')).length, 1);
  // SF-107: a handed-over job's actions are in its hand-over panel; the bar's row is empty and hidden.
  await update(page, job('handed_over', { prepared_commit: 'a'.repeat(40), worktree: null }));
  assert.equal(page.$('composer-sentence').children[0]!.textContent, 'In your checkout on T-1-demo.');
  assert.deepEqual([labels(page), page.$('composer').querySelector('.crow')!.hidden, page.$('msg').disabled], [[], true, false]);
  assert.deepEqual(page.$('handover-panel').querySelectorAll('button').map((node) => node.textContent),
    ['More ▾', 'Take it backYour checkout returns to how it was; the ticket goes back to Review.', 'View merge request', 'Ask for changes']);
  assert.deepEqual(jobItems(page), ['Stop…']);
  // The merge request line of a pushed job, a link to its https URL.
  await update(page, job('pushed', { mr: mr('open') }));
  assert.equal(page.$('mr-line').textContent, 'Merge request #7 (open): https://github.com/o/r/pull/7');
  assert.equal(page.$('mr-line').querySelector('a')!.href, 'https://github.com/o/r/pull/7');
  // The paused job's notice of a changed plan.
  await update(page, cases[4]![0]);
  assert.equal(page.$('composer-sentence').children[1]!.textContent, 'The plan changed since the ticket started: Resume hands the change to the Implementer and the reviewers.');
  // Disabled actions say why in their title: Send without text; Pause of a starting job; Approve off.
  await update(page, job('working'));
  assert.deepEqual([act(page, 'Send').disabled, act(page, 'Send').getAttribute('title')], [true, 'write a message first.']);
  page.$('msg').value = 'Hi';
  page.$('msg').dispatch('input');
  assert.deepEqual([act(page, 'Send').disabled, act(page, 'Send').getAttribute('title')], [false, null]);
  await update(page, job('starting', { iteration: 0 }));
  // Pause does not apply to a starting job: Job ▾ leaves it out.
  assert.deepEqual(jobItems(page), ['Stop…']);
  assert.match(act(page, 'Send').getAttribute('title')!, /^messages need working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is starting\.$/);
  // Without a host to open the merge request on, the way to the Merge request screen stays open (it says why there).
  await update(page, job('pushed', { mr_host: { host: 'github', reason: 'SF_GITHUB_TOKEN is not set' } }));
  assert.deepEqual([act(page, 'View merge request').disabled, act(page, 'View merge request').dataset.goto], [false, 'mr']);
  // A jobs event draws the header and the actions again; the focus stays on its button.
  await update(page, job('working'));
  act(page, 'Pause').focus();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('working')] });
  assert.equal(page.document.activeElement, act(page, 'Pause'));
  const changes = page.$('jhead').querySelectorAll('[data-goto="changes"]')[0]!;
  changes.focus();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('working')] });
  assert.notEqual(page.$('jhead').querySelectorAll('[data-goto="changes"]')[0], changes);
  assert.equal(page.document.activeElement, page.$('jhead').querySelectorAll('[data-goto="changes"]')[0]);
});

test('stream client: Ctrl+Enter sends the message to a working job', async () => {
  const page = await openJob(job('working'));
  page.$('msg').value = 'Hi';
  page.$('msg').focus();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.deepEqual(sent(page), [['say', { message: 'Hi' }]]);
});

test('stream client: each confirmation opens at the end of the record, immediately before the message row, before it posts; Cancel posts nothing and takes it back to the composer, hidden; Confirm posts its body once', async () => {
  const cases: Array<[Row, Record<string, unknown>, string, string, string, Array<[string, unknown]>, (page: Page) => void]> = [
    [job('working'), {}, 'Stop…', 'Stop app/T-1?', 'Stop, keep the worktree', [['abort', { discard: false }]], () => undefined],
    [job('working'), {}, 'Stop…', 'Stop app/T-1?', 'Stop and discard the branch', [['abort', { discard: true }]], (page) => {
      assert.equal(page.$('discard-label').hidden, false);
      page.$('discard').checked = true;
      page.$('discard').dispatch('change');
    }],
    [job('aborted'), {}, 'Restart…', 'Restart app/T-1?', 'Restart, keep the files', [['restart', { keep_files: true }]], (page) => {
      page.$('keep-files').checked = true;
      page.$('keep-files').dispatch('change');
    }],
    // The push, the merge request's creation and its merge confirm on the Merge request screen
    // (test/merge-request-client.test.ts); a ready job's Stop… still confirms here.
    [job('ready_for_human_review'), {}, 'Stop…', 'Stop app/T-1?', 'Stop, keep the worktree', [['abort', { discard: false }]], () => undefined],
    // Without an offer of findings the card has the accept of the stop itself.
    [stopped('gate_rounds', {}), { stop_findings: null, iterations: [iteration(1, { review: CLEAN, gate: GATE_FIX })] }, 'Accept and prepare MR', 'Accept and prepare MR app/T-1?', 'Accept and prepare the MR', [['accept', {}]], (page) => {
      assert.equal(page.$('confirm-items-title').textContent, 'Codex items that will not be applied (1):');
    }],
    // SF-131: after a fix verdict of Claude's too; the ledger's open findings alone go unapplied.
    [stopped('iteration_limit', {}), {
      stop_findings: null, iterations: [iteration(1, { review: CLAUDE_FIX, gate: GATE_FIX })],
      // Neither a fix the user decided nor a disputed contest is an open entry (SF-131, rule 5).
      ledger: [ledgerEntry('R1', 'open'), ledgerEntry('R2', 'fixed'), ledgerEntry('R3', 'user_fix'), ledgerEntry('R4', 'contested', { dispute: { reviewer: 'codex', iteration: 1, reason: 'Still wrong.' } })],
    }, 'Accept and prepare MR', 'Accept and prepare MR app/T-1?', 'Accept and prepare the MR', [['accept', {}]], (page) => {
      assert.match(page.$('confirm-text').textContent, /^Accepts round \d+ at the Fix round limit with its open findings unapplied \(listed on the Merge request screen\)\. The factory commits it/);
      assert.doesNotMatch(page.$('confirm-text').textContent, /Claude reviewed clean/);
      assert.equal(page.$('confirm-items-title').textContent, 'Open findings that will not be applied (1):');
    }],
    [stopped('gate_rounds', { claude_review: false }), { stop_findings: null, iterations:[iteration(1, { gate: GATE_FIX })] }, 'Accept and prepare MR', 'Accept and prepare MR app/T-1?', 'Accept and prepare the MR', [['accept', {}]], (page) => {
      assert.match(page.$('confirm-text').textContent, /^Accepts round \d+, which only the Codex check reviewed, over gate_rounds\. The factory commits it and rebases it onto main, and the branch comes back to you to approve\. The override is recorded in the ticket's history\.$/);
      assert.equal(page.$('confirm-items-title').textContent, 'Codex items that will not be applied (1):');
    }],
    [stopped('simplify_offered', {}), { iterations: [iteration(1, { review: CLEAN, simplify: SIMPLIFY })] }, 'Skip', 'Accept and prepare MR app/T-1?', 'Skip and prepare the MR', [['accept', {}]], (page) => {
      assert.match(page.$('confirm-text').textContent, /^Skips the simplification/);
      assert.equal(page.$('confirm-items-list').textContent, 'src/guard.ts: The second guard. Why: The first one covers it. (about 3 lines)');
    }],
  ];
  for (const [row, extra, button, title, ok, posted, during] of cases) {
    const page = await openJob(row, detail(row, extra));
    act(page, button).click();
    const name = `${row.state} ${button}`;
    assert.deepEqual([page.$('confirm').hidden, page.$('confirm').className, page.$('confirm-title').textContent, posts(page).length], [false, 'confirm', title, 0], name);
    const slot = page.$('confirm').parentNode!;
    assert.deepEqual([slot.id, (page.$('job-scroll').children as FakeElement[]).at(-1) === slot, slot.parentNode === page.$('job-scroll')], ['stream-confirm-slot', true, true], name);
    assert.deepEqual((page.$('scrStream').children as FakeElement[]).map((node) => node.id || node.className), ['job-scroll', 'new-entries', 'composer'], name);
    // While it is open, the other actions wait; Approve and Create MR name the commit they approve.
    assert.ok(acts(page).filter((node) => node.tagName === 'BUTTON').every((node) => node.disabled), name);
    const approved = posted[0]![0] === 'approve' || posted[0]![0] === 'mr-create' ? (posted[0]![1] as { commit: string }).commit : null;
    assert.equal(page.$('confirm-commit').textContent, approved === null ? '' : ` Approves commit ${approved.slice(0, 12)}`, name);
    // A ready job's actions in its row too, each with its reason (Ask for a change aside).
    if (row.state === 'ready_for_human_review') {
      assert.ok(readyActions(page).length > 0 && readyActions(page).every((node) => node.disabled && node.getAttribute('title') !== null), name);
    }
    page.$('confirm-cancel').click();
    assert.deepEqual([page.$('confirm').hidden, page.$('confirm').parentNode === page.$('composer'), posts(page).length], [true, true, 0], name);
    act(page, button).click();
    during(page);
    assert.equal(page.$('confirm-ok').textContent, ok, name);
    page.$('confirm-ok').click();
    await page.flush();
    assert.deepEqual([sent(page), page.$('confirm').hidden], [posted, true], name);
  }
});

test('stream client: Send, Tell it to go on ("Go on." for an empty box where the job offers it), Ctrl+Enter, Pause, Resume with the message, Retry review and Refresh MR status post at once, Archive after its confirmation', async () => {
  const page = await openJob(stopped('max_turns', {}));
  act(page, 'Tell it to go on').click();
  await page.flush();
  assert.deepEqual(sent(page), [['say', { message: 'Go on.' }]]);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  page.$('msg').value = 'Go on, then stop.';
  page.$('msg').dispatch('input');
  act(page, 'Tell it to go on').click();
  await page.flush();
  assert.deepEqual(sent(page)[1], ['say', { message: 'Go on, then stop.' }]);
  posts(page)[1]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await page.flush();
  assert.equal(page.$('msg').value, '');

  // Ctrl+Enter in the message box sends; Enter alone does not; an empty box sends nothing where Tell it to go on is not offered.
  await update(page, job('working'));
  page.$('msg').focus();
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.deepEqual([posts(page).length, act(page, 'Send').disabled], [2, true]);
  page.$('msg').value = 'Look at a.ts.';
  page.$('msg').dispatch('input');
  page.$('msg').focus();
  page.key('Enter');
  assert.equal(posts(page).length, 2);
  page.key('Enter', { ctrlKey: true });
  await page.flush();
  assert.deepEqual(sent(page)[2], ['say', { message: 'Look at a.ts.' }]);
  posts(page)[2]!.respond(200, { ok: true, result: { state: 'working', queued: true } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Queued: the message runs after the current turn ends (state Working); it has not run yet.');
  assert.equal(page.$('toast-text').textContent, 'Message sent');

  act(page, 'Pause').click();
  await page.flush();
  assert.deepEqual([sent(page)[3], page.$('confirm').hidden], [['pause', {}], true]);
  posts(page)[3]!.respond(200, { ok: true, result: { state: 'paused', step: 'turn', branch: 'T-1-demo' } });
  await page.flush();
  await update(page, job('paused', { paused: { from: 'working', step: 'turn', at: at(5) } }));
  page.$('msg').value = 'Mind the new line.';
  page.$('msg').dispatch('input');
  act(page, 'Resume').click();
  await page.flush();
  assert.deepEqual(sent(page)[4], ['resume', { message: 'Mind the new line.' }]);
  posts(page)[4]!.respond(200, { ok: true, result: { state: 'working', iteration: 1, step: 'turn' } });
  await page.flush();
  assert.equal(page.$('msg').value, '');

  // A failed review: Try again runs the review again.
  await update(page, stopped('review_failed', {}));
  act(page, 'Try again').click();
  await page.flush();
  assert.deepEqual(sent(page)[5], ['review', {}]);
  posts(page)[5]!.respond(409, { ok: false, error: { code: 'review_off', message: 'SF_REVIEW is off.' } });
  await page.flush();
  assert.deepEqual([page.$('action-status').textContent, page.$('action-status').className], ['review_off: SF_REVIEW is off.', 'status error']);

  // A pushed job's Refresh MR status is the Merge request screen's (test/merge-request-client.test.ts):
  // the composer leads there.
  await update(page, job('pushed', { mr: { number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' } }));
  assert.deepEqual([labels(page), act(page, 'View merge request').dataset.goto], [['View merge request'], 'mr']);
  // Archive asks first (SF-192): posted from its confirmation only.
  act(page, 'Archive…').click();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-text').textContent, sent(page)[6]], [false, 'Archives the ticket: its worktree is removed and T-1 leaves the board. The branch T-1-demo and its commits stay.', undefined]);
  page.$('confirm-ok').click();
  await page.flush();
  assert.deepEqual(sent(page)[6], ['archive', {}]);

  // Where the job offers Tell it to go on, Send with an empty box sends "Go on." too, Ctrl+Enter alike.
  const offered = await openJob(stopped('gate_rounds', { claude_review: false }));
  assert.deepEqual([act(offered, 'Send').disabled, act(offered, 'Send').getAttribute('title')], [false, null]);
  act(offered, 'Send').click();
  await offered.flush();
  assert.deepEqual(sent(offered), [['say', { message: 'Go on.' }]]);
  posts(offered)[0]!.respond(200, { ok: true, result: { state: 'working', queued: false } });
  await offered.flush();
  offered.$('sf-note').focus();
  offered.key('Enter', { metaKey: true });
  await offered.flush();
  assert.deepEqual(sent(offered)[1], ['say', { message: 'Go on.' }]);
});

test('stream client: Escape closes an open confirmation, then goes to the Board', async () => {
  const page = await openJob(job('working'));
  act(page, 'Stop…').click();
  assert.equal(page.$('confirm').hidden, false);
  page.key('Escape');
  assert.deepEqual([page.$('confirm').hidden, page.$('job').hidden], [true, false]);
  page.$('streamwrap').focus();
  page.key('Escape');
  assert.deepEqual([page.$('job').hidden, page.location.hash, posts(page).length], [true, '#board', 0]);
});

test('stream client: an unknown outcome shows its warning; Refresh state shows only when the state read after it failed, and reads it again', async () => {
  const control = { held: false };
  const row = job('working');
  const page = await openJob(row, detail(row), {}, () => undefined, control);
  control.held = true;
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1');
  const before = reads().length;
  page.$('msg').value = 'Hi';
  page.$('msg').dispatch('input');
  act(page, 'Send').click();
  await page.flush();
  posts(page)[0]!.fail();
  await page.flush();
  // The read after it is out: the warning says so; Refresh state waits for it to fail.
  assert.equal(reads().length, before + 1);
  assert.match(page.$('action-doubt').textContent, /^The request failed \(Failed to fetch\)\. Its outcome is unknown: the state is being refreshed/);
  assert.equal(page.$('refresh-button').hidden, true);
  // Job ▾ is off with the reason: none of its actions applies until the state is read.
  const jobToggle = (): FakeElement => page.$('jhead').querySelector('[data-jobmenu]')!;
  assert.deepEqual([jobItems(page), jobToggle().disabled, jobToggle().getAttribute('title')], [[], true, "the last action's outcome is unknown; waiting for the current state."]);
  reads().at(-1)!.fail();
  await page.flush();
  assert.match(page.$('action-doubt').textContent, /and the current state could not be loaded \(Failed to fetch\)\. The controls stay off until it is: use Refresh state/);
  assert.equal(page.$('refresh-button').hidden, false);
  assert.equal(jobToggle().getAttribute('title'), "the last action's outcome is unknown and the current state could not be loaded.");
  // Refresh state reads it again; its answer lifts the hold, the warning stays.
  page.$('refresh-button').click();
  await page.flush();
  assert.equal(reads().length, before + 2);
  reads().at(-1)!.respond(200, detail(row));
  await page.flush();
  assert.equal(page.$('refresh-button').hidden, true);
  assert.match(page.$('action-doubt').textContent, /: it may have taken effect\. The state shown is current/);
  assert.deepEqual([act(page, 'Pause').disabled, posts(page).length], [false, 1]);
});

test('stream client: at a stop the warning of an unknown outcome and Refresh state stand in the card and the words stay; a refresh brings the choices back and sends nothing again', async () => {
  const control = { held: false };
  const row = stopped('max_turns', {});
  const page = await openJob(row, detail(row), { 0: { entries: [], next: 0, end: true } }, () => undefined, control);
  control.held = true;
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1');
  page.$('msg').value = 'Look at a.ts.';
  page.$('msg').dispatch('input');
  act(page, 'Tell it to go on').click();
  await page.flush();
  posts(page)[0]!.fail();
  await page.flush();
  reads().at(-1)!.fail();
  await page.flush();
  assert.match(page.$('action-doubt').textContent, /the current state could not be loaded/);
  assert.deepEqual([card(page).contains(page.$('action-doubt')), card(page).contains(page.$('refresh-button')), page.$('refresh-button').hidden, page.$('msg').value], [true, true, false, 'Look at a.ts.']);
  assert.deepEqual([act(page, 'Tell it to go on').disabled, posts(page).length], [true, 1]);
  page.$('refresh-button').click();
  await page.flush();
  reads().at(-1)!.respond(200, detail(row));
  await page.flush();
  assert.deepEqual([act(page, 'Tell it to go on').disabled, page.$('refresh-button').hidden, page.$('msg').value, posts(page).length], [false, true, 'Look at a.ts.', 1]);
});

test('stream client: on the sample SF-5 the card ends the Stream, then the panel of the proposals stands, then an open question; an answer to the proposals posts their batch to decide, and the fix of ticked findings posts the offer to settle', async () => {
  const sample = async (): Promise<Page> => {
    const read = (path: string): unknown => {
      const url = new URL(path, 'http://sample/');
      const reply = fixtureReply(url.pathname, url.searchParams);
      return reply?.kind === 'json' ? reply.body : undefined;
    };
    const page = await loadPage(STATIC_DIR, read);
    page.location.hash = '#fixture/SF-5';
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    for (const { event, data } of streamEvents('fixture/SF-5')) {
      page.streams.at(-1)!.emit(event, data);
    }
    await page.flush();
    return page;
  };
  const page = await sample();
  const offer = (fixtureReply('/api/jobs/fixture/SF-5', new URLSearchParams()) as { body: { stop_findings: { offer_id: string; findings: Array<{ id: string; initially_ticked: boolean }> } } }).body.stop_findings;
  assert.equal((page.$('stream').children.at(-1) as FakeElement).contains(card(page)), true);
  act(page, 'Accept the risk…').click();
  await page.flush();
  const order = page.$('scrStream').all().map((node) => node.id).filter((id) => ['stopblock', 'workflow-confirmation', 'confirm'].includes(id));
  assert.deepEqual([order, page.$('workflow-confirmation').hidden, page.$('confirm').hidden], [['stopblock', 'workflow-confirmation', 'confirm'], false, false]);
  assert.equal(card(page).contains(page.$('workflow-confirmation')), false);
  page.$('confirm-cancel').click();
  const answers = page.$('workflow-confirmation').querySelectorAll('[data-wc]');
  assert.deepEqual(answers.map((node) => node.textContent), ['Yes', 'No']);
  answers[0]!.click();
  await page.flush();
  const bodies = (from: Page): Array<[string, unknown]> => posts(from).map((request) => [request.path.replace('api/jobs/fixture/SF-5/', ''), JSON.parse(request.body!)]);
  assert.deepEqual(bodies(page), [['decide', { batch_id: 'b'.repeat(64), answer: 'yes' }]]);
  const fixing = await sample();
  fixing.$('sf-batch').click();
  await fixing.flush();
  assert.deepEqual(bodies(fixing), [['settle', { offer_id: offer.offer_id, selected_ids: offer.findings.filter((each) => each.initially_ticked).map(({ id }) => id) }]]);
});

// A question that offers the drafts of an earlier step.
interface SavedDraft { text: string; path: string | null; line: number | null }
const PICK = 'The step pick asks: Which drafts should go on? Each of them becomes a ticket.';
const saved = (text: string, path: string | null = 'src/a.ts', line: number | null = 3): SavedDraft => ({ text: `[change] ${text}`, path, line });
const [VISIT, OTHER_VISIT] = ['20261101T100000000Z-00000101', '20261101T100000000Z-00000102'];
const picking = (drafts: SavedDraft[], { message = PICK, again = { cap: 3, spent: false }, ...extra }: Record<string, unknown> & { again?: { cap: number; spent: boolean } | null } = {}) => {
  const row = stopped('workflow_question', { ...EARLY, own_workflow: { result: null }, message, ...extra });
  return { row, shown: detail(row, { iterations: [], question: { step: 'pick', answers: 0, source: { step: 'drafts', attempt: VISIT, drafts }, ...(again === null ? {} : { again }) } }) };
};
const draftRows = (page: Page): FakeElement[] => page.$('stopblock').querySelectorAll('.dr-row');
// Each row: its name, its title, its points, its reason and its place.
const rowParts = (page: Page): Array<Array<string | undefined>> => draftRows(page).map((row) =>
  ['.dr-title .mono', '.dr-title b', '.dr-points', '.dr-reason', '.dr-place'].map((selector) => row.querySelector(selector)?.textContent || undefined));
const wholeQuestion = (page: Page): FakeElement | null => page.document.getElementById('draft-question');
const tickDraft = async (page: Page, index: number, checked: boolean): Promise<void> => {
  const box = page.$(`draft-tick-${index}`);
  box.checked = checked;
  box.dispatch('change');
  await page.flush();
};
const yesButton = (page: Page): [string, boolean] => [page.$('answer-yes-button').textContent, page.$('answer-yes-button').disabled];

test('stream client: the card of a question with drafts has the question up to its question mark as headline, the whole one closed under it, how the last answer ended in sight, then the drafts, the field and the three answers', async () => {
  const drafts = [saved('D1. One greeting · 1 point. Two of them differ.'), saved('A plain one.', null, null)];
  const { row, shown } = picking(drafts, { own_step: { id: 'pick', kind: 'question', state: 'asks', visits: 1, number: 2, total: 5 } });
  const page = await openJob(row, shown);
  const block = page.$('stopblock');
  assert.deepEqual([page.$('stop-title').textContent, part(page, 'stop-head')], ['Which drafts should go on?', 'Which drafts should go on?Step 2 of 5']);
  const whole = wholeQuestion(page)!;
  assert.deepEqual([(whole as unknown as { open: boolean }).open, children(whole).map((node) => node.textContent)], [false, ['The whole question', 'Which drafts should go on? Each of them becomes a ticket.']]);
  assert.deepEqual(byClass(block, 'stop-sentence').map((node) => node.closest('#draft-question') !== null), [true]);
  assert.deepEqual(rowParts(page), [['D1', 'One greeting', '1 point', 'Two of them differ.', 'src/a.ts:3'], ['2', 'A plain one.', undefined, undefined, undefined]]);
  // A tick has the name and the title as its label, and the reason with the place as its description.
  const [first, second] = draftRows(page).map((each) => each.querySelector('input')!);
  assert.deepEqual([first!.checked, second!.checked, (first!.closest('.dr-row')!.querySelector('label') as unknown as { htmlFor: string }).htmlFor === first!.id, page.$(first!.getAttribute('aria-describedby')!).textContent, second!.getAttribute('aria-describedby')], [false, false, true, 'Two of them differ.src/a.ts:3', null]);
  const order = [...block.all()].filter((node) => ['draft-question', 'msg', 'answer-yes-button', 'answer-none-button', 'answer-no-button', 'stop-message'].includes(node.id) || node.classList.contains('dr-list')).map((node) => node.id || node.className);
  assert.deepEqual(order, ['draft-question', 'dr-list', 'msg', 'answer-yes-button', 'answer-none-button', 'answer-no-button', 'stop-message']);
  assert.deepEqual([page.$('msg').getAttribute('aria-label'), page.$('answer-no-button').textContent, page.$('answer-no-button-does').textContent],
    ['Words with your answer, if you like', 'No, write them again', 'No runs the step Drafts again with your words. This route can return automatically up to 3 times.']);
  // How the last answer ended, with the disclosure closed.
  for (const status of ['The last answer could not be saved.', 'The last answer was No, and this workflow has no transition for it.']) {
    const next = picking(drafts, { message: `${PICK}\n${status}` });
    await update(page, next.row, next.shown);
    assert.deepEqual([(wholeQuestion(page) as unknown as { open: boolean }).open, byClass(page.$('stopblock'), 'stop-sentence').filter((node) => node.closest('#draft-question') === null).map((node) => node.textContent)], [false, [status]], status);
    assert.equal(byClass(wholeQuestion(page)!, 'stop-sentence')[0]!.textContent, 'Which drafts should go on? Each of them becomes a ticket.');
  }
  // A question that is its own headline has nothing to open.
  for (const question of ['Tick what goes on', 'Which drafts should go on?']) {
    const next = picking(drafts, { message: `The step pick asks: ${question}` });
    await update(page, next.row, next.shown);
    assert.deepEqual([page.$('stop-title').textContent, wholeQuestion(page)], [question, null]);
  }
});

test('stream client: a redraw of the same stop keeps “The whole question” and “The factory’s message” of a question with drafts open or closed, each by itself', async () => {
  const drafts = [saved('D1. One · 1 point. A.')];
  const start = picking(drafts);
  const page = await openJob(start.row, start.shown);
  const boxes = (): Array<FakeElement & { open: boolean }> => ['draft-question', 'stop-message'].map((id) => page.$(id) as FakeElement & { open: boolean });
  const isOpen = (): boolean[] => boxes().map(({ open }) => open);
  assert.deepEqual(isOpen(), [false, false]);
  let cap = 3;
  for (const wanted of [[true, false], [false, true], [true, true], [false, false]]) {
    const before = boxes();
    before.forEach((box, index) => {
      if (box.open !== wanted[index]) {
        box.open = wanted[index]!;
        box.dispatch('toggle');
      }
    });
    // Twice, because a state that one drawing took from the wrong place shows in the next.
    for (let drawn = 0; drawn < 2; drawn += 1) {
      cap += 1;
      const next = picking(drafts, { again: { cap, spent: false } });
      assert.equal(next.row.updated_at, start.row.updated_at);
      await update(page, next.row, next.shown);
      assert.match(page.$('answer-no-button-does').textContent, new RegExp(`up to ${cap} times`));
      assert.deepEqual([isOpen(), boxes().some((box) => before.includes(box))], [wanted, false], JSON.stringify(wanted));
    }
  }
});

test('stream client: the No of a question with drafts says where it leads: again, at the used-up limit to a question of its own, and nothing about the step that wrote them otherwise', async () => {
  const drafts = [saved('One.')];
  const start = picking(drafts, { again: { cap: 1, spent: false } });
  const page = await openJob(start.row, start.shown);
  const no = (): string[] => ['answer-no-button', 'answer-no-button-does'].map((id) => page.$(id).textContent);
  assert.deepEqual(no(), ['No, write them again', 'No runs the step Drafts again with your words. This route can return automatically up to 1 time.']);
  for (const [again, line] of [[{ cap: 3, spent: true }, 'The limit of 3 automatic returns to Drafts is reached. No opens another question.'], [null, 'The workflow goes where it sends a no, or the step asks again.']] as const) {
    const next = picking(drafts, { again });
    await update(page, next.row, next.shown);
    assert.deepEqual(no(), ['No', line]);
  }
  // The question at the used-up limit is another stop, with its own card.
  const asked = 'The step pick sent the work back to drafts 3 times, the most this workflow allows. Is its result good enough to go on?';
  const capped = stopped('workflow_edge_question', { ...EARLY, own_workflow: { result: null }, message: asked });
  await update(page, capped, detail(capped, { iterations: [] }));
  assert.deepEqual([part(page, 'stop-sentence'), choices(page).map(([label]) => label), draftRows(page).length, page.$('msg').getAttribute('aria-label')], [asked, ['Yes', 'No'], 0, 'Words with your answer, if you write any']);
});

test('stream client: a saved comment in the form of a draft gives its name, title, points and reason; any other, and a name that would not be its own on the one line of the answer, has its position', async () => {
  const drafts = [
    saved('D1. One greeting · 1 point. Two of them differ.'), saved('D2. A field · 3 points. Nobody reads it. Take it out.', 'src/b.ts', null), saved('Д3. Поле · 2 т. Никой не го чете.'),
    saved('D4. Without an estimate. It stands alone.'), saved('D5. Without a reason · 2 points.'), saved('Just a remark'), saved('D6. Half · 2 points and more. Why.'),
    saved('Same 1. Twice · 1 point. A.'), saved('Same 1. Twice more · 1 point. B.'), saved('A, 1. A comma · 1 point. C.'), saved('New\n1. A break · 1 point. D.'), saved('1. Another position · 1 point. E.'),
    saved(`${'n'.repeat(20)}1. Too long a name · 1 point. F.`), saved('Name. No digit · 1 point. G.'),
  ];
  const { row, shown } = picking(drafts);
  const page = await openJob(row, shown);
  assert.deepEqual(rowParts(page).map((parts) => parts.slice(0, 4)), [
    ['D1', 'One greeting', '1 point', 'Two of them differ.'], ['D2', 'A field', '3 points', 'Nobody reads it. Take it out.'], ['Д3', 'Поле', '2 points', 'Никой не го чете.'],
    ['4', 'D4. Without an estimate. It stands alone.', undefined, undefined], ['5', 'D5. Without a reason · 2 points.', undefined, undefined], ['6', 'Just a remark', undefined, undefined], ['7', 'D6. Half · 2 points and more. Why.', undefined, undefined],
    ['8', 'Twice', '1 point', 'A.'], ['9', 'Twice more', '1 point', 'B.'], ['10', 'A comma', '1 point', 'C.'], ['11', 'A break', '1 point', 'D.'], ['12', 'Another position', '1 point', 'E.'],
    ['13', `${'n'.repeat(20)}1. Too long a name · 1 point. F.`, undefined, undefined], ['14', 'Name. No digit · 1 point. G.', undefined, undefined],
  ]);
  assert.deepEqual(rowParts(page)[1]![4], 'src/b.ts');
  // The answer has the names that the card shows, each once and all on its first line.
  const names = rowParts(page).map(([name]) => name!);
  assert.equal(new Set(names).size, names.length);
  for (const index of drafts.keys()) {
    await tickDraft(page, index, true);
  }
  page.$('answer-yes-button').click();
  await page.flush();
  assert.deepEqual(sent(page), [['answer', { answer: 'yes', at: row.updated_at, text: names.join(', ') }]]);
});

test('stream client: a tick changes the first answer in place: how many, their points where each has some, and off without one', async () => {
  const { row, shown } = picking([saved('D1. One · 1 point. A.'), saved('D2. Two · 2 points. B.'), saved('D3. Three · 3 points. C.'), saved('No estimate.')]);
  const page = await openJob(row, shown);
  const field = page.$('msg');
  const steps: Array<[number, boolean, string, boolean]> = [
    [2, true, 'Yes, this one: 3 points', false], [0, true, 'Yes, these 2: 4 points', false], [0, false, 'Yes, this one: 3 points', false], [3, true, 'Yes, these 2', false],
    [2, false, 'Yes, this one', false], [3, false, 'Yes, the ticked ones', true], [0, true, 'Yes, this one: 1 point', false],
  ];
  assert.deepEqual(yesButton(page), ['Yes, the ticked ones', true]);
  for (const [index, checked, label, off] of steps) {
    await tickDraft(page, index, checked);
    assert.deepEqual([yesButton(page), page.$('answer-yes-button-does').hidden, page.$('answer-yes-button').getAttribute('aria-describedby')], [[label, off], !off, off ? 'answer-yes-button-does' : null], label);
  }
  assert.equal(page.$('msg'), field);
});

test('stream client: only the visit whose drafts a question offers says that they stand below: it keeps its summary, its files and its other comments, and shows the drafts with Show everything alone', async () => {
  const finding = (draft: SavedDraft) => ({ severity: 'advice', ...draft, source: 'drafts' });
  const drafts = [saved('D1. One · 1 point. A.', 'src/a.ts', 1), saved('D2. Two · 2 points. B.', 'src/b.ts', 2)];
  const others = [{ text: '[question] Is this used?', path: 'src/c.ts', line: 3 }, { text: '[follow-up] Tidy the tests.', path: null, line: null }];
  const visit = (k: string, attempt: string, found: SavedDraft[]): Entry => ({
    k, ts: at(Number(k)), it: 0, who: 'claude', t: 'own_step', step: 'drafts', summary: `Visit ${k}.`, comments: found.length, to_fix: 0, error: null, findings: found.map(finding), attempt, files: [{ path: 'drafts.md', bytes: 12 }],
  }) as unknown as Entry;
  const [first, second] = [visit('2', OTHER_VISIT, drafts), visit('3', VISIT, [...drafts, ...others])];
  const start: Entry = { k: '1', ts: at(1), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null };
  const { row, shown } = picking(drafts);
  const page = await withEntries(row, shown, [start, first, second, state('4', 'running_step', 'needs_human', 'workflow_question', PICK, 9)]);
  const problems = (k: string): string[] => entryOf(page, k).querySelectorAll('li.finding .problem').map((node) => node.textContent);
  const line = 'Its 2 drafts stand in the question below.';
  const says = (k: string): boolean => entryOf(page, k).querySelector('.body')!.textContent.includes('in the question below');
  // Without their marks. A hyphen makes none.
  const all = [...drafts, ...others].map(({ text }) => text.replace(/^\[(?:change|question)\] /u, ''));
  assert.deepEqual([says('2'), problems('2')], [false, all.slice(0, 2)]);
  assert.deepEqual([entryOf(page, '3').all().some((node) => node.textContent === line), problems('3')], [true, all.slice(2)]);
  assert.deepEqual([byClass(entryOf(page, '3'), 'summary')[0]!.textContent, entryOf(page, '3').textContent.includes('drafts.md')], ['Visit 3.', true]);
  showEverything(page);
  await page.flush();
  assert.deepEqual([says('2'), says('3'), problems('3')], [false, true, all]);
  showEverything(page);
  await page.flush();
  // Once the question offers them no more, they stand with their visit.
  const { question: _question, ...plain } = shown as typeof shown & { question?: unknown };
  await update(page, row, plain as typeof shown);
  assert.deepEqual([says('3'), problems('3')], [false, all]);

  // The offered visit left no files. Its entry names it for its comments, which stay in the Stream while the
  // card offers them too.
  const fileless = picking(drafts);
  const { files: _files, ...plainVisit } = visit('3', VISIT, drafts) as Entry & { files?: unknown };
  assert.equal((plainVisit as { attempt?: string }).attempt, VISIT);
  const other = await withEntries(fileless.row, fileless.shown, [start, plainVisit as Entry, state('4', 'running_step', 'needs_human', 'workflow_question', PICK, 9)]);
  assert.deepEqual([entryOf(other, '3').querySelectorAll('li.finding .problem').map((node) => node.textContent), rowParts(other).map(([name]) => name), entryOf(other, '3').textContent.includes('in the question below')], [all.slice(0, 2), ['D1', 'D2'], false]);
});

test('stream client (SF-072): the park on a usage limit and the resume from it show the factory\'s line with the change as a tag', async () => {
  const row = job('waiting_limit', { paused: { from: 'working', step: 'turn', at: at(1) }, limit: { provider: 'claude', resets_at: at(30) } });
  const page = await withEntries(row, detail(row), [
    { ...state('0', 'working', 'waiting_limit'), text: 'Parked: usage limit reached' },
    { ...state('1', 'waiting_limit', 'working', null, null, 31), text: 'Resumed after the usage limit reset' },
  ]);
  assert.deepEqual(nodes(page).map((node) => [node.dataset.k, node.querySelector('.body')!.textContent]), [
    ['0', 'Parked: usage limit reachedworking → waiting_limit'], ['1', 'Resumed after the usage limit resetwaiting_limit → working'],
  ]);
});

// ---------- The factory's own notes ----------

const noted = (k: string, text: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(6), it: 1, who: 'factory', t: 'note', text, ...extra });
const prompted = (k: string, text: string, extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(6), it: 1, who: 'factory', t: 'prompt', kind: 'continue', text, first: text, task_changed: false, ...extra });
const spoken = (k: string, who: string): Entry => ({ k, ts: at(6), it: 1, who, t: 'text', text: 'Reading.' });
const HUNG = 'The factory ended your last command because it hung: npm test (no output for 20 min). Give a long command a timeout.';

// Entries of older records, without the server's mark: what only Show everything shows, and what stays.
const OLD_SERVICE: ReadonlyArray<(k: string) => Entry> = [
  (k) => state(k, null, 'starting'), (k) => state(k, 'starting', 'working'), (k) => state(k, 'working', 'awaiting_review'), (k) => state(k, 'awaiting_review', 'preparing_mr'),
  (k) => tool(k, `t${k}`, 'Bash npm test'), (k) => ({ k, ts: at(4), it: 1, who: 'implementer', t: 'result', turns: 3, ms: 120000, cost: 0.5 }),
  (k) => spoken(k, 'claude'), (k) => spoken(k, 'codex'), (k) => prompted(k, 'Continue where you stopped.'),
  (k) => noted(k, 'Codex gate: none, skipped (docs only)'), (k) => noted(k, 'Codex gate: full, runs (a new module)'), (k) => noted(k, 'placeholders removed: .bashrc'),
  (k) => noted(k, 'session s1 (permission mode default, model opus)'), (k) => noted(k, 'Skills: implement 4804b46, tdd 667dbdd.'), (k) => noted(k, 'Skills: none.'),
  (k) => noted(k, 'reasoning: Thinking', { who: 'codex' }), (k) => noted(k, 'turn completed (5 in, 6 out tokens)', { who: 'codex' }),
];
const OLD_VISIBLE: ReadonlyArray<(k: string) => Entry> = [
  (k) => noted(k, 'notify failed: no webhook'), (k) => noted(k, 'notification via ntfy failed: down'), (k) => noted(k, 'A line that no list knows.'),
  (k) => noted(k, 'Skills: tdd 667dbdd; missing in the source: tdd (kept the copy).'), (k) => noted(k, 'Skills: none; the sync failed (EACCES: permission denied), the snapshot as it was.'),
  (k) => noted(k, 'The implement skill is missing: /implement was read as plain text.'), (k) => noted(k, 'session s1 could not start'), (k) => noted(k, 'turn completed late', { who: 'codex' }),
  // The wording of a Codex note counts for Codex alone.
  (k) => noted(k, 'reasoning: the owner asked for it'),
  (k) => ({ ...testRunEnd(k), run: k, outcome: 'failed', exit_code: 1 }), (k) => ({ ...state(k, 'working', 'waiting_limit'), text: 'Parked: usage limit reached' }),
  (k) => ({ ...state(k, 'waiting_limit', 'working'), text: 'Resumed after the usage limit reset' }), (k) => state(k, 'working', 'needs_human', 'max_turns', 'Turns.'), (k) => state(k, 'needs_human', 'working'),
  (k) => state(k, 'working', 'paused'), (k) => state(k, 'awaiting_review', 'working', null, 'The review found something.'), (k) => spoken(k, 'implementer'), (k) => spoken(k, 'mr'), (k) => prompted(k, HUNG),
  // The server's mark counts before the wording and the kind.
  (k) => noted(k, 'placeholders removed: .bashrc', { service: false }), (k) => ({ ...state(k, 'starting', 'working'), service: false }), (k) => prompted(k, HUNG, { service: false }),
];
const MARKED: ReadonlyArray<(k: string) => Entry> = [(k) => noted(k, 'A line that no list knows.', { service: true }), (k) => prompted(k, 'Go on.', { service: true })];

test('stream client (SF-750): the notes of the factory, the calls and their output and what a reviewer said to itself show only with Show everything, from the pages as live; warnings, failures, waits and an unknown note stay', async () => {
  // The same mix twice: once in a page, then live. A key says which group its entry is of.
  const mix = (from: number): Entry[] => [...[...OLD_SERVICE, ...MARKED].map((make) => ({ make, name: 's' })), ...OLD_VISIBLE.map((make) => ({ make, name: 'v' }))].map(({ make, name }, index) => make(`${from + index}${name}`));
  const first = [{ ...IMPLEMENT, k: '0v' }, ...mix(1)];
  const row = job('working');
  const page = await withEntries(row, detail(row), first);
  const shown = (): string[] => nodes(page).map((node) => node.dataset.k!);
  const keys = (entries: Entry[], visible: boolean): string[] => entries.filter(({ k }) => !visible || k.endsWith('v')).map(({ k }) => k);
  page.$('rounds-bar').querySelector('[data-rounds]')!.click();
  if (rounds(page).some((round) => !round.classList.contains('open'))) {
    page.$('rounds-bar').querySelector('[data-rounds]')!.click();
  }
  assert.deepEqual(shown(), keys(first, true));
  const second = mix(first.length);
  second.forEach((entry, index) => live(page, first.length + index, entry));
  assert.deepEqual(shown(), keys([...first, ...second], true));
  showEverything(page);
  assert.deepEqual(shown(), keys([...first, ...second], false));
  showEverything(page);
  assert.deepEqual(shown(), keys([...first, ...second], true));
});

test('stream client (SF-750): the prompt after a hung command says its warning and what to do instead in both views, with and without the mark; an ordinary continuation is one line of the full view', async () => {
  const row = job('working');
  const page = await withEntries(row, detail(row), [{ ...IMPLEMENT, k: '0' }, prompted('1', HUNG), prompted('2', HUNG, { service: false }), prompted('3', 'Continue.\nMore words.'), prompted('4', 'Go on.', { service: true })]);
  const bodies = (): string[] => nodes(page).slice(1).map((node) => byClass(node, 'body')[0]!.textContent);
  assert.deepEqual(bodies(), [HUNG, HUNG]);
  showEverything(page);
  assert.deepEqual(bodies(), [HUNG, HUNG, 'Continue where you stopped.', 'Continue where you stopped.']);
});

test('stream client (SF-750): a service line that comes live leaves the place, the focus and New entries alone while Show everything is off, and follows as any entry with it on', async () => {
  const row = job('working');
  const page = await openJob(row, detail(row), onePage([{ ...IMPLEMENT, k: '0' }, said('1')]), () => undefined, undefined, undefined, longScroll);
  const scroll = page.$('job-scroll');
  const plan = (): FakeElement => buttonIn(entryOf(page, '0'), 'Open the plan');
  scrollTo(page, 200);
  plan().focus();
  live(page, 2, noted('2', 'placeholders removed: .bashrc'));
  assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden, page.document.activeElement === plan(), nodes(page).length], [200, true, true, 2]);
  live(page, 3, noted('3', 'A line of its own.', { service: true }));
  assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden, nodes(page).length], [200, true, 2]);
  live(page, 4, noted('4', 'A line of its own.'));
  assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden], [200, false]);
  page.$('new-entries').click();
  assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden], [LONG, true]);
  showEverything(page);
  scrollTo(page, 200);
  live(page, 5, noted('5', 'placeholders removed: .idea'));
  assert.deepEqual([scroll.scrollTop, page.$('new-entries').hidden, entryOf(page, '5') !== undefined], [200, false, true]);
});

// ---------- The findings of a verdict and the decision ----------

type Offered = Record<string, unknown> & { id: string };
const offeredFinding = (id: string, path: string, problem: string, extra: Record<string, unknown> = {}): Offered =>
  ({ id, severity: 'major', reviewers: ['codex'], path, problem, expected: 'Better.', question: null, dispute: null, initially_ticked: true, ...extra });
const readItem = (id: string | null, path: string, problem: string, extra: Record<string, unknown> = {}) => ({ severity: 'major', path, problem, expected: 'Better.', id, ...extra });
const verdictOf = (k: string, items: unknown[], extra: Record<string, unknown> = {}): Entry => ({ k, ts: at(7), it: 1, who: 'codex', t: 'verdict', verdict: 'fix', effective: 'fix', summary: 'Three things.', items, ...extra });
const THREE = [readItem('R1', 'a.ts', 'One.'), readItem(null, 'b.ts', 'Two.'), readItem(null, 'c.ts', 'Three.')];
const TWO = [offeredFinding('R1', 'a.ts', 'One.'), offeredFinding('F2', 'b.ts', 'Two.')];
const BEGUN = [{ ...IMPLEMENT, k: '0' }, { k: '1', ts: at(5), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['a.ts'] }];
// A stop at the round limit of the Codex check whose card offers these findings.
const offering = (findings: Offered[], { code = 'gate_rounds', minute = 9, saved_fix = false, ...extra }: { code?: string; minute?: number; saved_fix?: boolean } & Record<string, unknown> = {}) => {
  const row = stopped(code, { gate_fixes: 3, updated_at: at(minute), ...extra });
  return { row, shown: detail(row, { stop_findings: { stop_id: `s${minute}`, offer_id: `o${minute}`, accept_unapplied: findings.length, earlier_fixes: false, saved_fix, findings } }) };
};
const stopOf = (k: string, code = 'gate_rounds', minute = 9): Entry => state(k, 'awaiting_review', 'needs_human', code, 'x', minute);
// What a verdict shows: the problems it lists and the line that leads to the decision.
const verdictShows = (page: Page, k: string): [string[], string | undefined] => {
  const node = entryOf(page, k);
  return [node.querySelectorAll('li.finding .problem').map((problem) => problem.textContent), byClass(node, 'muted').map((each) => each.textContent).find((text) => text.includes('in the decision below'))];
};
const OPEN_ALL: [string[], undefined] = [['One.', 'Two.', 'Three.'], undefined];
const REFERS: [string[], string] = [['Three.'], 'Its 2 findings stand in the decision below.'];
const openRounds = (page: Page): void => rounds(page).filter((round) => !round.classList.contains('open')).forEach((round) => round.querySelector('.rhead')!.click());

test('stream client (SF-750): a verdict refers to the findings that the decision below offers with ticks and lists the rest; its count and summary stay, a tick changes nothing there, and Show everything lists all', async () => {
  const { row, shown } = offering(TWO);
  const page = await withEntries(row, shown, [...BEGUN, verdictOf('2', THREE), stopOf('3')]);
  const words = (): string => byClass(entryOf(page, '2'), 'block')[0]!.textContent;
  assert.deepEqual(verdictShows(page, '2'), REFERS);
  assert.match(words(), /^Codex check · round 1 asks for fixes3 findingsThree things\.Its 2 findings stand in the decision below\.#3majorc\.ts/);
  assert.deepEqual(findingRows(page).map(([, ticked]) => ticked), [true, true]);
  const before = words();
  const [box] = card(page).querySelectorAll('input[type="checkbox"]');
  box!.checked = false;
  box!.click();
  await page.flush();
  assert.deepEqual([findingRows(page).map(([, ticked]) => ticked), words()], [[false, true], before]);
  showEverything(page);
  assert.deepEqual(verdictShows(page, '2'), OPEN_ALL);
  showEverything(page);
  assert.deepEqual(verdictShows(page, '2'), REFERS);
  // One finding has the singular, and a nit that is not offered keeps its toggle.
  const one = offering([TWO[0]!]);
  const single = await withEntries(one.row, one.shown, [...BEGUN, verdictOf('2', [THREE[0], readItem(null, 'n.ts', 'A nit.', { severity: 'nit' })]), stopOf('3')]);
  assert.deepEqual([verdictShows(single, '2'), buttonIn(entryOf(single, '2'), 'Show the notes (1)') !== undefined], [[[], 'Its finding stands in the decision below.'], true]);
});

test('stream client (SF-750): only an offer that is surely the same finding is left out of a verdict: the reviewer, the ID or the exact words and the severity, and one match', async () => {
  const cases: Array<[string, unknown[], Offered[], [string[], string | undefined]]> = [
    ['another reviewer', [THREE[0]], [offeredFinding('R1', 'a.ts', 'One.', { reviewers: ['claude'] })], [['One.'], undefined]],
    ['the same ID with another problem', [THREE[0]], [offeredFinding('R1', 'a.ts', 'Else.')], [['One.'], undefined]],
    ['the same ID with another expected change', [THREE[0]], [offeredFinding('R1', 'a.ts', 'One.', { expected: 'Else.' })], [['One.'], undefined]],
    ['another recorded ID with the same words', [THREE[0]], [offeredFinding('R9', 'a.ts', 'One.')], [['One.'], undefined]],
    ['the same ID with a severity that the offer raised', [readItem('R1', 'a.ts', 'One.', { severity: 'nit' })], [TWO[0]!], [[], 'Its finding stands in the decision below.']],
    ['the same words with another severity', [THREE[1]], [offeredFinding('F2', 'b.ts', 'Two.', { severity: 'blocker' })], [['Two.'], undefined]],
    ['another path', [THREE[1]], [offeredFinding('F2', 'z.ts', 'Two.')], [['Two.'], undefined]],
    ['two items with the same words', [THREE[1], THREE[1]], [TWO[1]!], [['Two.', 'Two.'], undefined]],
    ['two offers with the same words', [THREE[1]], [TWO[1]!, offeredFinding('R7', 'b.ts', 'Two.')], [['Two.'], undefined]],
    ['nothing in common', THREE, [offeredFinding('R8', 'z.ts', 'Else.')], OPEN_ALL],
  ];
  for (const [name, items, findings, expected] of cases) {
    const { row, shown } = offering(findings);
    assert.deepEqual(verdictShows(await withEntries(row, shown, [...BEGUN, verdictOf('2', items), stopOf('3')]), '2'), expected, name);
  }
});

test('stream client (SF-750): in a joint review a shared finding is left out of both verdicts, a different one at the same path of none, and an ambiguous one of the verdict where it is ambiguous', async () => {
  const both = { reviewers: ['claude', 'codex'] };
  const { row, shown } = offering([offeredFinding('F1', 'a.ts', 'Shared.', both), offeredFinding('F2', 'b.ts', 'Twice.', both)], { code: 'iteration_limit' });
  const page = await withEntries(row, shown, [
    ...BEGUN, verdictOf('2', [readItem('R1', 'a.ts', 'Shared.'), readItem(null, 'b.ts', 'Twice.'), readItem(null, 'b.ts', 'Twice.')], { who: 'claude' }),
    verdictOf('3', [readItem(null, 'a.ts', 'Shared.'), readItem(null, 'a.ts', 'Another one.'), readItem(null, 'b.ts', 'Twice.')]), stopOf('4', 'iteration_limit'),
  ]);
  assert.deepEqual([verdictShows(page, '2'), verdictShows(page, '3')], [[['Twice.', 'Twice.'], 'Its finding stands in the decision below.'], [['Another one.'], 'Its 2 findings stand in the decision below.']]);
});

test('stream client (SF-750): the verdict keeps its findings until the detail brings the ticks, whether or not the stop\'s entry is there; a new offer replaces the old one, and without ticks they come back', async () => {
  const record = [...BEGUN, verdictOf('2', THREE)];
  for (const entries of [record, [...record, stopOf('3')]]) {
    const { row, shown } = offering(TWO);
    const page = await openJob(row, shown, onePage(entries), () => undefined, { held: true }, undefined, (each) => {
      // The live stream has no detail until the test sends one.
      each.location.hash = '#board';
    });
    page.location.hash = '#app/T-1';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual(verdictShows(page, '2'), OPEN_ALL, `${entries.length} before the detail`);
    page.streams.at(-1)!.emit('job', shown);
    await page.flush();
    assert.deepEqual(verdictShows(page, '2'), REFERS, `${entries.length} with the detail`);
    // Another stop of the same round offers one of them, then the job goes on.
    const next = offering([TWO[1]!], { minute: 12 });
    await update(page, next.row, next.shown);
    assert.deepEqual(verdictShows(page, '2'), [['One.', 'Three.'], 'Its finding stands in the decision below.'], String(entries.length));
    await update(page, job('working'));
    openRounds(page);
    assert.deepEqual(verdictShows(page, '2'), OPEN_ALL, `${entries.length} resumed`);
  }
  // A saved Fix has no ticks, a settlement has its own buttons, and a later round's stop is no offer for this one.
  for (const [name, given] of [['a saved Fix', offering(TWO, { saved_fix: true })], ['a settlement', offering(TWO, { code: 'review_churn' })], ['another round', offering(TWO, { iteration: 2 })]] as const) {
    const page = await withEntries(given.row, given.shown, [...record, stopOf('3', (given.row.error as { code: string }).code)]);
    assert.equal(card(page).querySelectorAll('.sf-finding').length, 2, name);
    assert.deepEqual(verdictShows(page, '2'), OPEN_ALL, name);
  }
});

test('stream client (SF-750): the focus in a verdict stays on its finding and on the button of the notes when an offer comes late, changes and is withdrawn; when they go, the head of the verdict takes it', async () => {
  // The first and the third finding have the same file, so only the finding itself tells their buttons apart.
  const found = [THREE[0], THREE[1], readItem(null, 'a.ts', 'Three.'), readItem(null, 'n.ts', 'A nit.', { severity: 'nit' }), readItem(null, 'm.ts', 'Another nit.', { severity: 'nit' })];
  const nit = offeredFinding('F4', 'n.ts', 'A nit.', { severity: 'nit' });
  const otherNit = offeredFinding('F5', 'm.ts', 'Another nit.', { severity: 'nit' });
  const plain = job('working', { iteration: 1 });
  const begin = (): Promise<Page> => withEntries(plain, detail(plain), [...BEGUN, verdictOf('2', found)]);
  // Where the focus is: the problem of its finding, the text of the button of the notes, or the head.
  const focused = (page: Page): string => {
    const active = page.document.activeElement;
    if (active?.closest('li.e') !== entryOf(page, '2')) {
      return 'not in the verdict';
    }
    return active!.closest('li.finding')?.querySelector('.problem')!.textContent ?? (active!.classList.contains('bh') ? 'the head' : active!.textContent);
  };
  const file = (page: Page, problem: string): FakeElement =>
    entryOf(page, '2').querySelectorAll('li.finding').find((node) => node.querySelector('.problem')!.textContent === problem)!.querySelector('.pathlink')!;
  const notes = (page: Page): FakeElement => entryOf(page, '2').querySelector('[data-toggle]')!;
  const offers: Array<[string, Offered[] | null]> = [['two offered', TWO], ['one offered', [TWO[1]!]], ['two and a nit offered', [...TWO, nit]], ['two and both nits offered', [...TWO, nit, otherNit]], ['withdrawn', null]];
  const cases: Array<[string, (page: Page) => FakeElement, string[]]> = [
    ['a finding that stays', (page) => file(page, 'Three.'), ['Three.', 'Three.', 'Three.', 'Three.', 'Three.']],
    ['a finding that goes', (page) => file(page, 'One.'), ['the head', 'the head', 'the head', 'the head', 'the head']],
    ['a finding that goes with a later offer', (page) => {
      notes(page).click();
      return file(page, 'A nit.');
    }, ['A nit.', 'A nit.', 'the head', 'the head', 'the head']],
    ['a note that stays longer', (page) => {
      notes(page).click();
      return file(page, 'Another nit.');
    }, ['Another nit.', 'Another nit.', 'Another nit.', 'the head', 'the head']],
    ['the button of the notes', notes, ['Show the notes (2)', 'Show the notes (2)', 'Show the notes (1)', 'the head', 'the head']],
  ];
  for (const [name, target, expected] of cases) {
    const page = await begin();
    target(page).focus();
    const seen: string[] = [];
    for (const [index, [, findings]] of offers.entries()) {
      const next = findings === null ? { row: plain, shown: detail(plain) } : offering(findings, { minute: 9 + index });
      await update(page, next.row, next.shown);
      seen.push(focused(page));
    }
    assert.deepEqual(seen, expected, `${name}: ${offers.map(([offer]) => offer).join(', ')}`);
    // The head keeps it over a live entry too.
    live(page, 3, noted('3', 'A line of its own.'));
    assert.equal(focused(page), expected.at(-1), name);
  }
});

test('stream client (SF-750): of two verdicts of a reviewer in one round only the last refers to the decision, and only once the record is read to its end', async () => {
  const { row, shown } = offering(TWO);
  const first = verdictOf('2', THREE);
  const again = verdictOf('3', THREE);
  const pages = onePage([...BEGUN, first]);
  const page = await openJob(row, shown, pages);
  page.$('sf-batch').click();
  await page.flush();
  const go = (hash: string): void => {
    page.location.hash = hash;
    page.window.dispatch('hashchange');
  };
  go('#board');
  const held = new HeldPage();
  Object.assign(pages, { 0: { entries: [...BEGUN, first], next: 3, end: false }, 3: held });
  go('#app/T-1');
  await page.flush();
  // The answer to the action brings the detail while a page is still to come, which may hold a retry.
  posts(page)[0]!.respond(409, { error: { code: 'busy', message: 'Busy.' } });
  await page.flush();
  openRounds(page);
  assert.equal(card(page).querySelectorAll('input[type="checkbox"]').length, 2);
  assert.deepEqual(verdictShows(page, '2'), OPEN_ALL);
  held.release([again]);
  await page.flush();
  page.streams.at(-1)!.emit('job', shown);
  assert.deepEqual([verdictShows(page, '2'), verdictShows(page, '3')], [OPEN_ALL, REFERS]);
  // A retry that comes live takes the reference with it.
  live(page, 4, verdictOf('4', THREE));
  assert.deepEqual(['2', '3', '4'].map((k) => verdictShows(page, k)), [OPEN_ALL, OPEN_ALL, REFERS]);

  // The read breaks off between the pages: the second verdict comes live, and both keep their findings,
  // also after a reconnect, until a fresh read reaches the end.
  const cut = await openJob(row, shown, { 0: { entries: [...BEGUN, first], next: 3, end: false }, 3: { not: 'a page' } });
  assert.equal(cut.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=3');
  live(cut, 3, again);
  cut.streams.at(-1)!.emit('job', shown);
  openRounds(cut);
  const both = (from: Page): unknown => [verdictShows(from, '2'), verdictShows(from, '3')];
  assert.deepEqual(both(cut), [OPEN_ALL, OPEN_ALL]);
  cut.streams.at(-1)!.emit('error');
  cut.tick(3000);
  assert.equal(cut.streams.at(-1)!.url, 'api/stream?job=app%2FT-1&from=4');
  cut.streams.at(-1)!.emit('job', shown);
  assert.deepEqual(both(cut), [OPEN_ALL, OPEN_ALL]);
  const fresh = await openJob(row, shown, onePage([...BEGUN, first, again]));
  assert.deepEqual(both(fresh), [OPEN_ALL, REFERS]);
});
