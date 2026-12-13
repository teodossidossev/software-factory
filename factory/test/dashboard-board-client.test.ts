// Behaviour of the board (web/board.ts, board-cards.ts, zen.ts and the run queue of header.ts), run
// under node:vm against the fake page of test/support/fake-dom.ts: the four columns (Waiting,
// Working, Needs you, Landed today) and where every job state and planned ticket goes, one card per
// ticket, the folded groups, the global count of what needs the user (Needs you's header, the page
// title, Home's count), the Working and Needs you cards with their one button, the waiting plans,
// Waiting's groups (Next, After other Tasks land with Show N more, Not in the queue, Drafts), a
// queued row's expansion with Start now… and Remove from queue… and their confirmations, no Start
// anyway, drag and drop and Alt+Up / Alt+Down with the global positions under a filter or a search,
// the run queue in Waiting's header (the stepper, Hold / Release, the manual and the usage limit
// holds, the rules), Landed today with the landings, Zen's lamps, the search with the older
// landings and the archive, the board's hash, the 60 s and 15 s reads of api/jobs and the
// midnight redraw; also the toast, the dependency chips, the chain lines, the workspace chips, the
// job page reached from the board and its keys, the home (its Needs you cards with Your turn's
// buttons, the Coordinator feed in it) and the page select. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { type WorkspaceColor, workspaceColor } from '../src/registry.js';
import { served, servedDetail } from './support/dashboard-client.js';
import { type FakeClipboard, type FakeElement, type FetchRequest, loadPage, type Page, readScripts } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';
const COLUMNS = ['waiting', 'working', 'you', 'landed'] as const;
type Column = (typeof COLUMNS)[number];
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60000).toISOString();

// The job as the server sends it: with its stop's row, its actions and their availability.
function job(ticket: string, state: string, extra: Record<string, unknown> = {}) {
  return served({
    workspace: 'app', ticket, branch: `${ticket}-demo`, base: 'main', state, iteration: 1, mr_attempts: 0,
    updated_at: minutesAgo(4), created_at: '2026-11-01T10:00:00.000Z', error: null,
    prepared_commit: state === 'ready_for_human_review' ? 'a'.repeat(40) : null, worktree: state === 'ready_for_human_review' ? null : `/wt/${ticket}`,
    fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Title of ${ticket}`, cost_usd: null, review: null, review_ended_at: null, gate: null,
    now: null, tool_calls: 0, stop: null, ...extra,
  });
}
type Job = ReturnType<typeof job>;

function detail(row: Job) {
  return servedDetail({ job: row, iterations: [], mr: false, gate: true, history: [] });
}

// A planned ticket as the tickets payload has it.
function ticket(key: string, extra: Record<string, unknown> = {}) {
  const [workspace, name] = key.split('/') as [string, string];
  return {
    workspace, ticket: name, title: `Ticket ${name}`, base: 'main', draft: false, request: null, job: null, conversation: { message: 'm', url: null }, lands_after: [] as unknown[],
    attachments: [], owner: 'chatgpt', planning_chat: null, queue_position: null as number | null, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null,
    planner_waiting_since: null as string | null, ...extra,
  };
}
type Ticket = ReturnType<typeof ticket>;

// The colour as the server sends it: the configured one, else the hash of the name. Its label only
// when given, as the server leaves the key out without one.
const workspace = (name: string, color?: WorkspaceColor, label?: string) => ({
  name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: workspaceColor(name, color), ...(label !== undefined ? { label } : {}),
});

// A landing of the jobs payload (src/dashboard-landings.ts LandingRow).
const landing = (key: string, mergedAt: string | null, extra: Record<string, unknown> = {}) => {
  const [workspace, name] = key.split('/') as [string, string];
  return { workspace, ticket: name, title: `Landed ${name}`, created_at: '2026-11-01T09:00:00.000Z', merged_at: mergedAt, landing: null, ...extra };
};

// A ticket another lands after, as the tickets payload has it.
const dep = (key: string, state: string) => {
  const [workspace, name] = key.split('/') as [string, string];
  return { workspace, ticket: name, state };
};

const QUEUE = { max_running: 2, running: 1, held: false, hold_reason: null, next: { workspace: 'app', ticket: 'T-3' }, on_limit: 'resume-then-queue', limit_hold: null };

interface BoardOptions {
  workspaces?: Array<ReturnType<typeof workspace>>;
  hash?: string;
  // The run queue of the tickets payload (none by default), its archived tickets and chains.
  queue?: Record<string, unknown> | null;
  archived?: unknown[];
  chains?: unknown[];
  jobLandsAfter?: unknown[];
  // The landings of the jobs payload.
  landings?: unknown[];
  // What a later read of api/jobs answers; undefined leaves it to the test. By default the jobs and
  // landings the board opened with.
  read?: () => unknown;
  // The job details' confirm_actions.
  confirm?: string[];
  clipboard?: FakeClipboard;
  // Names added to the page's context (a matchMedia, a Date).
  globals?: Record<string, unknown>;
}

// The board loaded, connected and fed with the jobs, the workspaces and the tickets.
async function openBoard(jobs: Job[], tickets: Ticket[], options: BoardOptions = {}): Promise<Page> {
  const landings = options.landings ?? [];
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return options.read === undefined ? { jobs, landings } : options.read();
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    const found = match ? jobs.find((row) => row.ticket === match[2]) : undefined;
    return found ? { ...detail(found), ...(options.confirm !== undefined ? { confirm_actions: options.confirm } : {}) } : undefined;
  }, options.clipboard, options.globals ?? {});
  page.location.hash = options.hash ?? '';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs, landings });
  stream.emit('workspaces', { workspaces: options.workspaces ?? [workspace('app')] });
  stream.emit('tickets', ticketsEvent(tickets, options));
  await page.flush();
  return page;
}

const ticketsEvent = (tickets: Ticket[], options: BoardOptions = {}) => ({
  tickets, archived: options.archived ?? [], queue: options.queue ?? null, chains: options.chains ?? [], job_lands_after: options.jobLandsAfter ?? [],
});

const isCard = (child: unknown): child is FakeElement => (child as FakeElement).classList?.contains('card') === true;
const cards = (page: Page, column: Column): FakeElement[] => page.$(`list-${column}`).all().filter(isCard);
const keyOfCard = (item: FakeElement): string => item.dataset.key!;
const keys = (page: Page, column: Column): string[] => cards(page, column).map(keyOfCard);
const card = (page: Page, key: string): FakeElement => page.$('cols').all().filter(isCard).find((item) => keyOfCard(item) === key)!;
const buttons = (item: FakeElement): FakeElement[] => item.all().filter((element) => element.tagName === 'BUTTON');
const labels = (item: FakeElement): string[] => buttons(item).map((element) => element.textContent);
const button = (item: FakeElement, label: string): FakeElement | undefined => buttons(item).find((element) => element.textContent === label);
// A card's action buttons (its dependency chips are buttons too).
const actions = (item: FakeElement): string[] => buttons(item).filter((element) => element.classList.contains('btn')).map((element) => element.textContent);
const part = (item: FakeElement, className: string): FakeElement | undefined => item.all().find((element) => element.classList.contains(className));
const posts = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'POST');
const sent = (page: Page): Array<[string, string | undefined]> => posts(page).map((request) => [request.path, request.body]);
const jobReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs');
const onJobPage = (page: Page): boolean => !page.$('job').hidden && page.$('board').hidden;
const titleOf = (element: FakeElement): string | undefined => (element as unknown as { title?: string }).title;
// A group's folding button or Show N more ("<column>:<group>").
const groupHead = (page: Page, id: string): FakeElement => page.document.querySelector(`[data-group="${id}"]`)!;
// A column's groups as their headings say them: "<label> <count>", "(folded)" after a folded one,
// "-" for a group without a heading.
const groups = (page: Page, column: Column): string[] => (page.$(`list-${column}`).children as FakeElement[]).filter((child) => child.classList.contains('grp')).map((group) => {
  const head = group.children[0] as FakeElement;
  if (!head.classList.contains('grphead') && !head.classList.contains('grplabel')) {
    return '-';
  }
  const n = part(head, 'n')!.textContent;
  const text = `${head.textContent.slice(0, -n.length)} ${n}`;
  return head.getAttribute('aria-expanded') === 'false' ? `${text} (folded)` : text;
});
const lineOf = (item: FakeElement, className: string): FakeElement | undefined => item.all().find((element) => element.classList.contains('deps') && element.classList.contains(className));
const chips = (line: FakeElement | undefined): Array<[string, string]> => (line === undefined ? [] : line.all().filter((element) => element.classList.contains('dchip')).map((element) => [element.textContent, element.className]));
const choose = (page: Page, name: string): void => {
  page.$('workspace-filter').value = name;
  page.$('workspace-filter').dispatch('change');
};
const search = (page: Page, text: string): void => {
  page.$('board-search').value = text;
  page.$('board-search').dispatch('input');
};
const confirmShown = (page: Page): [boolean, string, string, string] =>
  [page.$('ticket-confirm').hidden, page.$('ticket-confirm-title').textContent, page.$('ticket-confirm-text').textContent, page.$('ticket-ok').textContent];

// A running job's progress as the server sends it (src/progress.ts): ready 15:04-15:28 in Sofia.
const progress = (extra: Record<string, unknown> = {}) => ({
  steps: [{ text: 'Read the Task', done: true }, { text: 'Write the parser', done: true }, { text: 'Board card', done: false }, { text: 'Tests', done: false }],
  phase: 'code', fix_round: 0, ready_from: '2026-11-11T13:04:00.000Z', ready_to: '2026-11-11T13:28:00.000Z', ...extra,
});

// A job parked on a usage limit, as the jobs payload has it.
const PARK_AT = '2026-11-04T22:00:00.000Z';
const LOGIN_LIMIT = { provider: 'claude', resets_at: '2026-11-05T01:02:00.000Z', kind: 'login' };
const parkedJob = (ticket: string, extra: Record<string, unknown> = {}) => job(ticket, 'waiting_limit', {
  iteration: 0, paused: { from: 'working', step: 'turn', at: PARK_AT }, limit: { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' }, ...extra,
});

// The home: its cards; whether #home, #cols and #board are hidden; the tabs marked as the page shown.
const homeCards = (page: Page): FakeElement[] => page.$('home-needs-list').children.filter(isCard);
const homeCard = (page: Page, key: string): FakeElement => homeCards(page).find((item) => item.dataset.key === key)!;
const views = (page: Page): boolean[] => [page.$('home').hidden, page.$('cols').hidden, page.$('board').hidden];
const currentTabs = (page: Page): string[] => ['open-home', 'open-board'].filter((id) => page.$(id).getAttribute('aria-current') === 'page');
const HOME_SHOWN = [false, true, false];
const BOARD_SHOWN = [true, false, false];

// Zen's screen in Landed today's header, and the small lamps lit (0-8, in child order after the
// bar); the bar is never lit.
const zen = (page: Page): FakeElement => page.$('zen-slot').querySelector('.coord-zen')!;
const zenLit = (page: Page): number[] => {
  const lamps = zen(page).children as FakeElement[];
  assert.equal(lamps.length, 10);
  assert.deepEqual([lamps[0]!.tagName, lamps[0]!.className], ['I', 'bar']);
  return lamps.slice(1).flatMap((lamp, index) => (lamp.classList.contains('on') ? [index] : []));
};
const zenWords = (page: Page): [string | null, string | null, string | null] => [zen(page).getAttribute('role'), zen(page).getAttribute('aria-label'), zen(page).getAttribute('title')];

test('board client: the four columns place every state, one card per ticket; Needs you, the title and Home count what waits for the user in every workspace, whatever the filter and the search', async () => {
  const jobs = [
    job('S-1', 'starting'), job('W-1', 'working'), job('A-1', 'awaiting_review'), job('P-1', 'preparing_mr'), parkedJob('L-1'),
    job('G-1', 'ready_for_human_review', { landing: 'merging' }),
    job('Z-1', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(5) } }),
    job('N-1', 'needs_human', { error: { code: 'max_turns', message: 'x' } }),
    job('R-1', 'ready_for_human_review'),
    job('H-1', 'handed_over', { prepared_commit: 'a'.repeat(40) }),
    job('F-1', 'failed', { error: { code: 'boom', message: 'it broke' } }),
    job('X-1', 'aborted'),
    // Failed, and its ticket queued again: the queued row stands for it.
    job('F-2', 'failed'),
    job('U-1', 'pushed', { merged: false }),
    job('M-1', 'pushed', { merged: true, updated_at: minutesAgo(1), mr: { number: 1, state: 'merged', url: 'https://github.com/acme/app/pull/1', merged_at: minutesAgo(2) } }),
    { ...job('N-2', 'needs_human', { error: { code: 'max_turns', message: 'x' } }), workspace: 'web' },
  ];
  const tickets = [
    ticket('app/F-2', { job: 'failed', queue_position: 1 }),
    ticket('app/Q-1', { queue_position: 2 }),
    // A plan whose planner waits: Needs you once, not also Waiting.
    ticket('app/PL-1', { planner_waiting_since: minutesAgo(8), queue_position: 3 }),
    ticket('app/T-1'), ticket('app/D-1', { draft: true }),
    // The failed job's card shows the unqueued ticket; W-1 runs again since the tickets were read.
    ticket('app/F-1', { job: 'failed' }), ticket('app/W-1', { job: 'failed' }),
  ];
  const page = await openBoard(jobs, tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  assert.deepEqual(COLUMNS.map((column) => groups(page, column)), [
    ['Next 2', 'Not in the queue 1 (folded)', 'Drafts 1 (folded)'],
    ['-', 'Paused 1 (folded)'],
    ['-', 'Stopped, waiting for restart or archive 2 (folded)', 'Pushed, waiting for merge 1 (folded)'],
    ['-'],
  ]);
  assert.deepEqual(keys(page, 'waiting'), ['app/F-2', 'app/Q-1']);
  assert.deepEqual(keys(page, 'working').sort(), ['app/A-1', 'app/G-1', 'app/L-1', 'app/P-1', 'app/S-1', 'app/W-1']);
  // The oldest wait first: the plan waits since 8 minutes.
  assert.equal(keys(page, 'you')[0], 'app/PL-1');
  assert.deepEqual(keys(page, 'you').sort(), ['app/H-1', 'app/N-1', 'app/PL-1', 'app/R-1', 'web/N-2']);
  assert.deepEqual(keys(page, 'landed'), ['app/M-1']);
  // Needs you counts the three waiting states and the waiting plan, not the landing job, Stopped or Pushed.
  assert.deepEqual(COLUMNS.map((column) => page.$(`count-${column}`).textContent), ['4', '7', '5', '1']);
  assert.deepEqual([page.document.title, page.$('home-count').hidden, page.$('home-count').textContent], ['(5) Software Factory', false, '5']);
  // The step of each Working card.
  for (const [key, step] of [['app/S-1', 'Starting'], ['app/W-1', 'Implementing'], ['app/A-1', 'Reviewing'], ['app/P-1', 'Preparing merge request'], ['app/L-1', 'Waiting for limits'], ['app/G-1', 'Landing']] as const) {
    assert.equal(part(card(page, key), 'step')!.children[0]!.textContent, step, key);
  }
  // The folded groups open on their heading; every ticket has one card, and no card more than one button.
  for (const id of ['waiting:unqueued', 'waiting:drafts', 'working:paused', 'you:stopped', 'you:pushed']) {
    groupHead(page, id).click();
    assert.equal(groupHead(page, id).getAttribute('aria-expanded'), 'true', id);
  }
  assert.equal(page.document.activeElement, groupHead(page, 'you:pushed'));
  assert.deepEqual(keys(page, 'waiting'), ['app/F-2', 'app/Q-1', 'app/T-1', 'app/D-1']);
  assert.equal(part(card(page, 'app/Z-1'), 'step')!.children[0]!.textContent, 'Paused');
  assert.deepEqual(keys(page, 'you').slice(-3).sort(), ['app/F-1', 'app/U-1', 'app/X-1']);
  const all = COLUMNS.flatMap((column) => keys(page, column));
  assert.deepEqual([all.length, new Set(all).size], [20, 20]);
  // A job card opens the job's Stream and holds at most one button.
  for (const item of page.$('cols').all().filter((element) => isCard(element) && element.dataset.open !== undefined)) {
    assert.deepEqual([item.dataset.open, actions(item).length <= 1], [keyOfCard(item), true], keyOfCard(item));
  }
  // The filter and the search hide cards, not the count of what needs the user.
  choose(page, 'web');
  assert.deepEqual([keys(page, 'you'), keys(page, 'working'), page.$('count-you').textContent, page.document.title], [['web/N-2'], [], '5', '(5) Software Factory']);
  choose(page, '');
  search(page, 'nothing matches');
  assert.deepEqual(COLUMNS.map((column) => keys(page, column).length), [0, 0, 0, 0]);
  assert.deepEqual([page.$('count-you').textContent, page.$('count-waiting').textContent, page.$('col-waiting').classList.contains('empty'), page.$('home-count').textContent], ['5', '0', true, '5']);
  // Needs you keeps its count when its cards are hidden: it does not shrink.
  assert.equal(page.$('col-you').classList.contains('empty'), false);
  search(page, '');
  // Nothing at all: each column shrinks to its name and 0; the title and Home's count lose theirs.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  page.streams.at(-1)!.emit('tickets', ticketsEvent([], { queue: QUEUE }));
  assert.deepEqual(COLUMNS.map((column) => [page.$(`count-${column}`).textContent, page.$(`col-${column}`).classList.contains('empty')]), [['0', true], ['0', true], ['0', true], ['0', true]]);
  assert.deepEqual([page.document.title, page.$('home-count').hidden], ['Software Factory', true]);
});

test('board client: a Working card says the step, the thin progress, the ready estimate and a positive cost; a parked job its limit; a landing job the factory\'s landing; Paused offers Resume only while the job\'s actions do', async () => {
  const paused = job('P', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(1) }, task_changed: true });
  const jobs = [
    job('W', 'working', { cost_usd: 1.234, progress: progress(), now: { who: 'Implementer', what: 'Read factory/src/jobs.ts', ts: minutesAgo(1) } }),
    job('Z', 'working', { cost_usd: 0 }),
    job('G', 'awaiting_review', { now: null, claude_review: false, review: null }),
    job('K', 'awaiting_review', { now: null, claude_review: true, review: null }),
    parkedJob('L-1'),
    parkedJob('L-2', { limit: { provider: 'codex', resets_at: '2026-11-05T01:00:00.000Z', reset_seen: true, notified_at: PARK_AT } }),
    parkedJob('L-3', { limit: LOGIN_LIMIT }),
    parkedJob('L-4', { limit: { ...LOGIN_LIMIT, reset_seen: true, notified_at: PARK_AT } }),
    job('D', 'ready_for_human_review', { landing: 'merging', cost_usd: 2, progress: progress() }),
    paused,
  ];
  const page = await openBoard(jobs, []);
  const w = card(page, 'app/W');
  const bar = part(w, 'thin')!;
  const value = bar as unknown as { value: number; max: number };
  assert.deepEqual([bar.tagName, value.value, value.max, bar.getAttribute('aria-label')], ['PROGRESS', 2, 4, '2 of 4 steps']);
  assert.deepEqual([part(w, 'step')!.textContent, part(w, 'money')!.textContent, part(w, 'now')!.textContent], ['Implementing · ready around 15:04–15:28', '$1.23 so far', 'Implementer Read factory/src/jobs.ts']);
  // No cost and no steps: neither shows.
  assert.deepEqual([part(card(page, 'app/Z'), 'money'), part(card(page, 'app/Z'), 'thin'), part(card(page, 'app/Z'), 'step')!.textContent], [undefined, undefined, 'Implementing']);
  // Before the log names the reviewer: the Codex gate without the Claude review, else Claude.
  assert.deepEqual(['app/G', 'app/K'].map((key) => part(card(page, key), 'now')!.textContent), ['Codex gate reviewing iteration 1', 'Claude review reviewing iteration 1']);
  // A parked job: its limit in words by kind, and once reset, the job page to resume it.
  assert.deepEqual(['app/L-1', 'app/L-2', 'app/L-3', 'app/L-4'].map((key) => part(card(page, key), 'parked')!.textContent), [
    'The Claude usage limit resets at 03:00; the job holds its slot.', 'The usage limit reset. Open the job to resume.',
    'The Claude login expired; the factory retries at 03:02.', 'The Claude login retry is due. Open the job to resume.',
  ]);
  assert.deepEqual(['app/L-1', 'app/L-2', 'app/L-3', 'app/L-4'].map((key) => actions(card(page, key))), [[], [], [], []]);
  // The factory lands D: Landing, no progress, its cost without "so far".
  const d = card(page, 'app/D');
  assert.deepEqual([part(d, 'step')!.textContent, part(d, 'thin'), part(d, 'money')!.textContent], ['Landing', undefined, '$2.00']);
  assert.match(d.textContent, /The factory pushes, merges and archives it by itself\./);
  // Paused: folded; its card says so with Resume, posted at once, once, without opening the job.
  groupHead(page, 'working:paused').click();
  const p = card(page, 'app/P');
  assert.deepEqual(p.all().filter((element) => element.classList.contains('meta')).map((element) => element.textContent), ['Paused by you during iteration 2', 'Task file changed since the job started']);
  assert.deepEqual(actions(p), ['Resume']);
  button(p, 'Resume')!.click();
  button(card(page, 'app/P'), 'Resume')!.click();
  await page.flush();
  assert.deepEqual([sent(page), onJobPage(page)], [[['api/jobs/app/P/resume', '{}']], false]);
  // A paused job whose actions do not offer Resume shows none.
  page.streams.at(-1)!.emit('jobs', { jobs: [{ ...paused, actions: [] }], landings: [] });
  assert.deepEqual(actions(card(page, 'app/P')), []);
});

test('board client: the job page\'s sentence of a job parked on a usage limit or on the Claude login', async () => {
  const sentenceOf = async (row: Job): Promise<string> => {
    const jobPage = await openBoard([row], [], { hash: `#app/${row.ticket}` });
    return jobPage.$('jhead').all().find((element) => element.className === 'sentence')!.textContent;
  };
  assert.equal(await sentenceOf(parkedJob('T-1')),
    'Waiting for limits: the Claude usage limit resets at 03:00 (iteration 1). The factory resumes it then; Resume now goes on before the reset (with your message, if you write one below)');
  assert.equal(await sentenceOf(parkedJob('L-1', { limit: LOGIN_LIMIT })), 'Waiting for the Claude login to renew (retry at 03:02, iteration 1). Resume now goes on (with your message, if you write one below)');
  assert.equal(await sentenceOf(parkedJob('L-2', { limit: { ...LOGIN_LIMIT, reset_seen: true, notified_at: PARK_AT } })), 'The Claude login retry is due (iteration 1). Resume now goes on (with your message, if you write one below)');
});

test('board client: a Needs you card: the ring dot, how long it waits, what it waits for, the notices, and one button pointing where the next step is', async () => {
  const note = 'Keep the button,\nrename it.';
  const planner = (owner: string, discuss: Record<string, unknown> | null, suggestion: unknown = null) => ({ planner: { owner, chat: null, discuss, suggestion } });
  const turnLine = 'The Implementer reached the turn limit while making progress; the factory went on by itself (1 of 1).';
  const jobs = [
    job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, stop: { items: [{}], saves_lines: null } }),
    job('M', 'needs_human', { error: { code: 'max_turns', message: 'x' }, turn_limit: turnLine }),
    job('E', 'needs_human', { error: { code: 'gate_failed', message: 'x' } }),
    job('Q', 'needs_human', { error: { code: 'implementer_question', message: 'x' } }),
    job('S', 'needs_human', { error: { code: 'max_turns', message: 'x' }, ...planner('chatgpt', null, { note, sha256: 'a'.repeat(64), at: minutesAgo(2) }) }),
    job('R', 'ready_for_human_review', { handoff_skipped: { message: 'The checkout has changes.' } }),
    job('H', 'handed_over', { prepared_commit: 'a'.repeat(40) }),
    job('F', 'failed', { error: { code: 'boom', message: 'it broke' } }),
    job('X', 'aborted'),
    job('PC', 'pushed', { pending_review_comments: 2, ...planner('claude_code', { message: 'Use the software-factory MCP server.', url: null }) }),
    job('PL', 'pushed', { ...planner('chatgpt', { message: 'm', url: 'https://chatgpt.com/?q=m' }), mr: { number: 3, state: 'open', url: 'https://github.com/acme/app/pull/3' }, mr_host: { host: 'github', reason: null } }),
    job('PK', 'pushed', { pending_review_comments: 0, ...planner('chatgpt', { message: 'copy me', url: null }) }),
  ];
  const written: string[] = [];
  const page = await openBoard(jobs, [], { clipboard: { writeText: async (text: string) => void written.push(text) } });
  groupHead(page, 'you:stopped').click();
  groupHead(page, 'you:pushed').click();
  // [what the card says and its class, its one button and where it points].
  const next = (key: string): [string, string, string[], Record<string, string | undefined>] => {
    const item = card(page, key);
    const say = part(item, 'say')!;
    const action = buttons(item).find((element) => element.classList.contains('btn'));
    return [say.className, say.textContent, actions(item), { open: action?.dataset.open, focus: action?.dataset.focus, screen: action?.dataset.screen }];
  };
  assert.deepEqual(next('app/C'), ['say ask', 'Fixes keep making findings', ['Open the decision'], { open: 'app/C', focus: 'stop', screen: undefined }]);
  assert.deepEqual(next('app/M'), ['say ask', 'Turn limit reached', ['Open the decision'], { open: 'app/M', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/E'), ['say err', 'Codex gate gave no verdict', ['Restart or archive'], { open: 'app/E', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/Q').slice(0, 3), ['say ask', 'The Implementer waits for your answer.', ['Open the decision']]);
  assert.deepEqual(next('app/R'), ['say ready', 'Reviews are clean and the MR text is written.', ['Review'], { open: 'app/R', focus: undefined, screen: 'mr' }]);
  assert.deepEqual(next('app/H'), ['say ready', 'In your checkout. Review it there and push when you are ready.', ['Open the hand-over'], { open: 'app/H', focus: 'handover', screen: undefined }]);
  assert.deepEqual(next('app/F'), ['say err', 'Failed: it broke', ['Restart or archive'], { open: 'app/F', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/X'), ['say err', 'Aborted by you. The branch stays.', ['Restart or archive'], { open: 'app/X', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/PC'), ['say', 'Pushed and waiting for merge', ['Discuss the result'], { open: 'app/PC', focus: 'planner', screen: undefined }]);
  assert.deepEqual(next('app/PK').slice(0, 3), ['say', 'Pushed and waiting for merge', ['Copy the message for the planner']]);
  // The ring dot, the code of a stop, how long it waits.
  const c = card(page, 'app/C');
  assert.deepEqual((part(c, 'row1')!.children as FakeElement[]).map((child) => [child.className.split(' ')[0], child.textContent]), [['youdot', ''], ['key', 'C'], ['wschip', 'app'], ['tag', 'review_churn'], ['money', 'waiting 4 min']]);
  assert.match(part(c, 'age')!.getAttribute('title')!, /^Waiting since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  // The notices that apply.
  const notes = (key: string): string[] => card(page, key).all().filter((element) => element.classList.contains('note')).map((element) => element.textContent);
  assert.deepEqual(notes('app/M'), [turnLine]);
  assert.deepEqual(notes('app/R'), ['Not handed over to your checkout: The checkout has changes.']);
  assert.deepEqual([notes('app/S'), part(card(page, 'app/S'), 'planner-clip')!.getAttribute('title')], [[`The planner suggests changes: ${note}`], note]);
  assert.deepEqual([notes('app/PC'), notes('app/PK'), notes('app/C')], [['2 review comments not sent'], [], []]);
  // Pushed: the merge request's link and the ChatGPT link go where they point, not to the job.
  const pl = card(page, 'app/PL');
  assert.deepEqual(pl.querySelectorAll('a').map((link) => [link.href, link.target]), [['https://github.com/acme/app/pull/3', '_blank'], ['https://chatgpt.com/?q=m', '_blank']]);
  assert.deepEqual([pl.querySelectorAll('a')[1]!.textContent, actions(pl), part(pl, 'meta')!.textContent.startsWith('#3 open ')], ['Discuss the result ↗', [], true]);
  for (const link of pl.querySelectorAll('a')) {
    link.click();
  }
  await page.flush();
  assert.equal(onJobPage(page), false);
  // Copy: the message, without opening the job.
  button(card(page, 'app/PK'), 'Copy the message for the planner')!.click();
  await page.flush();
  assert.deepEqual([written, onJobPage(page)], [['copy me'], false]);
  assert.deepEqual(posts(page), []);
  // Review opens the Merge request screen; the hand-over and Discuss the job page.
  button(card(page, 'app/R'), 'Review')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrMr').hidden], [true, '#app/R/mr', false]);
  page.key('Escape');
  page.key('Escape');
  button(card(page, 'app/H'), 'Open the hand-over')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/H']);
  page.key('Escape');
  button(card(page, 'app/PC'), 'Discuss the result')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/PC']);
});

test('board client: Open the decision opens the job page at the message box, or at the stop with its findings', async () => {
  const turns = job('M', 'needs_human', { error: { code: 'max_turns', message: 'x' } });
  const churn = job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, stop: { items: [{}], saves_lines: null } });
  const page = await openBoard([turns, churn], []);
  button(card(page, 'app/M'), 'Open the decision')!.click();
  await page.flush();
  assert.equal(page.document.activeElement === page.$('msg'), false);
  page.streams.at(-1)!.emit('job', detail(turns));
  assert.equal(page.document.activeElement, page.$('msg'));
  (page.$('jhead').children[0] as FakeElement).click();
  // The stop block comes with the Stream: its needs_human state entry.
  const stop = { k: '0', ts: minutesAgo(1), it: 1, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: 'review_churn', msg: 'x' };
  button(card(page, 'app/C'), 'Open the decision')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(churn));
  assert.equal(page.document.getElementById('stopblock'), null);
  page.streams.at(-1)!.emit('entries', { line: 0, entries: [stop] });
  assert.equal(page.$('stopblock').scrolledIntoView, 1);
});

// The stop codes of factory/src and their cards: kind, reason, the Home card's one primary button;
// the counts from stop.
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

test('board client: a stop for every stop code: on the board its reason, red only for an error, the code as a tag and Open the decision or Restart or archive; on the Home the stop\'s own primary button', async () => {
  const jobs = STOP_CARDS.map(([code, , , , extra], index) => job(`N-${index}`, 'needs_human', { error: { code, message: `The ${code} message.\nMore.` }, ...(extra ?? {}) }));
  const page = await openBoard(jobs, []);
  STOP_CARDS.forEach(([code, kind, reason, , extra], index) => {
    const item = card(page, `app/N-${index}`);
    const say = part(item, 'say')!;
    const words = code === 'implementer_question' ? 'The Implementer waits for your answer.' : reason;
    assert.deepEqual([say.textContent, say.className], [words, kind === 'decision' ? 'say ask' : 'say err'], code);
    assert.deepEqual(item.all().filter((element) => element.className === 'tag').map((element) => [element.textContent, element.getAttribute('title')]), [[code, 'error code']], code);
    const n = Array.isArray((extra?.stop as { items?: unknown[] } | undefined)?.items) ? (extra!.stop as { items: unknown[] }).items.length : 0;
    const primary = buttons(item).filter((element) => element.classList.contains('btn')).map((element) => [element.textContent, element.className, element.dataset.focus]);
    assert.deepEqual(primary, [kind === 'decision' ? ['Open the decision', 'btn primary small', n > 0 ? 'stop' : 'composer'] : ['Restart or archive', 'btn primary small', 'composer']], code);
    // A decision never shows red, "!" or "Stopped".
    if (kind === 'decision') {
      assert.doesNotMatch(item.textContent, /!|Stopped/, code);
    }
  });
  const home = await openBoard(jobs, [], { hash: '#home' });
  STOP_CARDS.forEach(([code, , , label], index) => {
    const primaries = buttons(homeCard(home, `app/N-${index}`)).filter((element) => element.classList.contains('primary'));
    assert.deepEqual(primaries.map((element) => element.textContent), [label], code);
  });
  // A prepared branch also keeps Create merge request… on the Home; Push again opens the Approve confirmation.
  const at = STOP_CARDS.findIndex(([code]) => code === 'mr_push_failed');
  const pushFailed = homeCard(home, `app/N-${at}`);
  assert.deepEqual(buttons(pushFailed).map((element) => [element.textContent, element.className]), [['Push again', 'btn primary small'], ['Create merge request…', 'btn small']]);
  button(pushFailed, 'Push again')!.click();
  await home.flush();
  home.streams.at(-1)!.emit('job', detail(jobs[at]!));
  assert.ok(onJobPage(home));
  assert.deepEqual([home.$('confirm').hidden, home.$('confirm-title').textContent], [false, `Approve app/N-${at}?`]);
});

test('board client: a plan whose planner waits for the user is in Needs you once with Open the plan, counted everywhere; a plan with a live job or without the wait is not', async () => {
  const since = minutesAgo(12);
  const tickets = [
    ticket('app/P-1', { planner_waiting_since: since }),
    ticket('web/P-2', { planner_waiting_since: since, queue_position: 1 }),
    // A live job: the job's card is the ticket's card.
    ticket('app/P-3', { planner_waiting_since: since, job: 'working' }),
    ticket('app/P-4'),
  ];
  const page = await openBoard([job('P-3', 'working')], tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  assert.deepEqual([keys(page, 'you'), keys(page, 'waiting'), keys(page, 'working')], [['app/P-1', 'web/P-2'], [], ['app/P-3']]);
  assert.deepEqual([page.$('count-you').textContent, page.document.title, page.$('home-count').textContent], ['2', '(2) Software Factory', '2']);
  const item = card(page, 'app/P-1');
  assert.deepEqual([item.dataset.ticket, item.dataset.open, part(item, 'youdot') !== undefined, part(item, 'say')!.className, part(item, 'say')!.textContent, part(item, 'age')!.textContent],
    ['app/P-1', undefined, true, 'say ask', 'The planner waits for your answer', 'waiting 12 min']);
  assert.deepEqual(actions(item), ['Open the plan']);
  // A filter hides the other workspace's plan, not its count.
  choose(page, 'app');
  assert.deepEqual([keys(page, 'you'), page.$('count-you').textContent], [['app/P-1'], '2']);
  choose(page, '');
  button(card(page, 'app/P-1'), 'Open the plan')!.click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/P-1/ticket']);
  page.key('Escape');
  // The answer given: the plan goes back to Waiting (P-2 to its queue position) and the count drops.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets.map((row) => ({ ...row, planner_waiting_since: null })), { queue: QUEUE }));
  assert.deepEqual([keys(page, 'you'), keys(page, 'waiting'), page.$('count-you').textContent, page.$('home-count').hidden], [[], ['web/P-2'], '0', true]);
});

test('board client: Waiting\'s groups: Next once all a ticket lands after is merged, After other Tasks land with eight rows then Show N more, folded Not in the queue (Open the plan, Add to queue) and Drafts (Open the plan); positions, check notes and two dependencies then "+ N more"', async () => {
  const check = (extra: Record<string, unknown>) => ({ state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: null, ...extra });
  const blocked = Array.from({ length: 10 }, (_, index) => ticket(`app/B-${String(index + 3).padStart(2, '0')}`, { queue_position: index + 3, lands_after: [dep('app/N-1', 'planned')] }));
  blocked[0]!.lands_after = [dep('app/N-1', 'planned'), dep('app/X-1', 'running'), dep('app/Y-1', 'pushed')];
  Object.assign(blocked[1]!, { check: check({ running: true }) });
  Object.assign(blocked[2]!, { check: check({ state: 'not_needed', check_reason: 'docs only' }) });
  Object.assign(blocked[3]!, { queue_error: { code: 'branch_exists', message: 'The branch B-06-x already exists.' } });
  Object.assign(blocked[4]!, { queue_retry: { code: 'fetch_failed', at: '2026-11-14T19:05:00.000Z', retries: 1 } });
  const tickets = [
    ticket('app/Q-01', { queue_position: 1, check: check({ state: 'ready' }), queue_reason: 'plan being checked' }),
    ticket('app/Q-02', { queue_position: 2, lands_after: [dep('app/M-1', 'merged')], check: check({ state: 'failed', stale: true }) }),
    ...blocked,
    ticket('app/N-1', { check: check({ state: 'not_ready', blockers: 2, majors: 1, stale: true }) }),
    ticket('app/D-1', { draft: true }),
  ];
  const page = await openBoard([], tickets, { queue: QUEUE });
  // The heading counts all ten waiting rows; eight are shown.
  assert.deepEqual(groups(page, 'waiting'), ['Next 2', 'After other Tasks land 10', 'Not in the queue 1 (folded)', 'Drafts 1 (folded)']);
  assert.equal(page.$('count-waiting').textContent, '14');
  assert.deepEqual(keys(page, 'waiting'), ['app/Q-01', 'app/Q-02', ...blocked.slice(0, 8).map((row) => `app/${row.ticket}`)]);
  assert.deepEqual(cards(page, 'waiting').map((item) => [part(item, 'pos')!.textContent, item.dataset.q, item.getAttribute('draggable'), item.dataset.expand]).slice(0, 3),
    [['1', '0', 'true', 'app/Q-01'], ['2', '1', 'true', 'app/Q-02'], ['3', '2', 'true', 'app/B-03']]);
  // The check in words, "not checked" too.
  const note = (key: string): string => part(card(page, key), 'cnote')!.textContent;
  assert.deepEqual(['app/Q-01', 'app/Q-02', 'app/B-04', 'app/B-05', 'app/B-06'].map(note), ['check: ready', 'check failed · stale', 'checking…', 'check not needed', 'not checked']);
  assert.equal(titleOf(part(card(page, 'app/B-05'), 'cnote')!), 'docs only');
  // What a row waits for, short: two chips, then "+ N more"; a collapsed queued row has no buttons.
  const short = lineOf(card(page, 'app/B-03'), 'waits')!;
  assert.deepEqual([chips(short), part(short, 'muted')!.textContent], [[['⧗ N-1', 'dchip dep-planned'], ['⧗ X-1', 'dchip dep-running']], '+ 1 more']);
  assert.deepEqual(chips(lineOf(card(page, 'app/Q-02'), 'waits')), [['✓ M-1', 'dchip dep-merged']]);
  assert.deepEqual(actions(card(page, 'app/Q-01')), []);
  // The queue's lines: why its plan holds it, the failed start, the next try (HH:MM, local time).
  assert.equal(part(card(page, 'app/Q-01'), 'qreason')!.textContent, 'plan being checked');
  assert.equal(card(page, 'app/B-06').all().find((element) => element.className === 'waits')!.textContent, 'Start failed: The branch B-06-x already exists.');
  assert.equal(part(card(page, 'app/B-07'), 'qretry')!.textContent, 'start failed (fetch_failed); next try 21:05');
  // Show 2 more, then Show fewer.
  const more = page.$('list-waiting').all().find((element) => element.classList.contains('grpmore'))!;
  assert.deepEqual([more.textContent, more.dataset.group], ['Show 2 more', 'waiting:blocked-all']);
  more.click();
  assert.equal(keys(page, 'waiting').length, 12);
  assert.equal(page.document.activeElement!.textContent, 'Show fewer');
  page.document.activeElement!.click();
  assert.equal(keys(page, 'waiting').length, 10);
  // Not in the queue: Open the plan and Add to queue, posted once; Drafts: Open the plan; each then
  // Archive and Delete….
  groupHead(page, 'waiting:unqueued').click();
  groupHead(page, 'waiting:drafts').click();
  assert.deepEqual([note('app/N-1'), actions(card(page, 'app/N-1')), card(page, 'app/N-1').dataset.q], ['not ready: 2 blocker, 1 major · stale', ['Open the plan', 'Add to queue', 'Archive', 'Delete…'], undefined]);
  assert.deepEqual([note('app/D-1'), actions(card(page, 'app/D-1'))], ['draft', ['Open the plan', 'Archive', 'Delete…']]);
  button(card(page, 'app/N-1'), 'Add to queue')!.click();
  button(card(page, 'app/N-1'), 'Add to queue')!.click();
  await page.flush();
  assert.deepEqual(sent(page), [['api/queue/add', '{"workspace":"app","ticket":"N-1"}']]);
  assert.equal(button(card(page, 'app/N-1'), 'Add to queue')!.disabled, true);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 13 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/N-1 is queued at position 13.');
  // A click on a row out of the queue opens its plan.
  card(page, 'app/D-1').click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/D-1/ticket']);
  page.key('Escape');
  // Without the run queue: every planned ticket is out of the queue, with no position and no Add to queue.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets));
  assert.deepEqual([groups(page, 'waiting'), page.$('list-waiting').querySelectorAll('.pos, [data-q], [draggable]').length], [['Not in the queue 13', 'Drafts 1'], 0]);
  assert.deepEqual(actions(card(page, 'app/N-1')), ['Open the plan', 'Archive', 'Delete…']);
});

test('board client: a queued row expands on a click or Enter: Waits for and Needed by, its chain, Open the plan, Start now… and Remove from queue…, each confirmed first; Start now… says the Task, workspace, base, check and how many queued tickets it passes; no Start anyway', async () => {
  const tickets = [
    ticket('app/T-1', { queue_position: 1, check: { state: 'ready', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: null } }),
    ticket('app/T-2', { queue_position: 2, base: 'develop', lands_after: [dep('app/N-1', 'planned'), dep('app/M-1', 'merged')], check: { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: 'not checked' } }),
    ticket('app/T-3', { queue_position: 3, lands_after: [dep('app/T-2', 'planned')] }),
    ticket('app/N-1'),
  ];
  const chains = [{ workspace: 'app', ticket: 'C', count: 2, parts: [{ ticket: 'T-2', n: 1, base: 'main', state: 'planned' }] }];
  const page = await openBoard([], tickets, { queue: QUEUE, chains });
  const t2 = (): FakeElement => card(page, 'app/T-2');
  assert.deepEqual([t2().getAttribute('aria-expanded'), actions(t2()), part(t2(), 'chain')], ['false', [], undefined]);
  t2().click();
  assert.deepEqual([t2().getAttribute('aria-expanded'), page.document.activeElement], ['true', t2()]);
  assert.deepEqual(t2().all().filter((element) => element.classList.contains('deps')).map((element) => element.className), ['deps waits', 'deps needed']);
  assert.deepEqual([chips(lineOf(t2(), 'waits')), chips(lineOf(t2(), 'needed'))], [[['⧗ N-1', 'dchip dep-planned'], ['✓ M-1', 'dchip dep-merged']], [['T-3', 'dchip']]]);
  assert.deepEqual([part(t2(), 'chain')!.textContent, actions(t2())], ['C: 0/2 merged, 1st planned', ['Open the plan', 'Start now…', 'Remove from queue…', 'Archive', 'Delete…']]);
  // A second click folds it; Enter on the focused row expands it again.
  t2().click();
  assert.deepEqual([t2().getAttribute('aria-expanded'), actions(t2())], ['false', []]);
  t2().focus();
  page.key('Enter');
  assert.deepEqual(actions(t2()), ['Open the plan', 'Start now…', 'Remove from queue…', 'Archive', 'Delete…']);

  // Start now…: the confirmation names everything; the focus on Cancel, which sends nothing.
  button(t2(), 'Start now…')!.click();
  assert.deepEqual(confirmShown(page), [false, 'Start T-2 in app?',
    'Starts a job on the Task “Ticket T-2” (.software-factory/T-2.md) of workspace app: a new branch from develop in its own worktree, where the Implementer runs iteration 1. Claude reviews it, the Codex gate checks it, and the branch comes back to you to approve. Task check: not checked. It lands after N-1, not merged yet: a start by hand does not wait for them. It starts now instead of waiting in the queue, passing 1 ticket ahead of it.',
    'Start the job']);
  assert.equal(page.document.activeElement, page.$('ticket-cancel'));
  assert.equal(button(t2(), 'Start now…')!.disabled, true);
  page.$('ticket-cancel').click();
  await page.flush();
  assert.deepEqual([page.$('ticket-confirm').hidden, posts(page)], [true, []]);
  // The first in the queue passes nobody; the third passes two.
  for (const [key, end] of [['app/T-1', 'where it is first.'], ['app/T-3', 'passing 2 tickets ahead of it.']] as const) {
    card(page, key).click();
    button(card(page, key), 'Start now…')!.click();
    assert.ok(page.$('ticket-confirm-text').textContent.endsWith(` It starts now instead of waiting in the queue, ${end}`), key);
    page.$('ticket-cancel').click();
  }
  // Confirmed: one POST of {}, never a second.
  button(t2(), 'Start now…')!.click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(sent(page), [['api/tickets/app/T-2/start', '{}']]);
  assert.match(page.$('toast-text').textContent, /^Starting app\/T-2/);

  // Remove from queue…: names the Task; Cancel sends nothing; confirmed, one POST with the workspace and the ticket.
  button(card(page, 'app/T-3'), 'Remove from queue…')!.click();
  assert.deepEqual(confirmShown(page), [false, 'Remove T-3 from the queue?',
    'The Task “Ticket T-3” of workspace app leaves the run queue: the factory does not start it by itself. Its Task file stays; Add to queue puts it back at the end.', 'Remove from queue']);
  assert.equal(page.document.activeElement, page.$('ticket-cancel'));
  page.$('ticket-cancel').click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  button(card(page, 'app/T-3'), 'Remove from queue…')!.click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(sent(page).slice(1), [['api/queue/remove', '{"workspace":"app","ticket":"T-3"}']]);
  posts(page)[1]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'app/T-3 is out of the queue.');
  // No Start anyway on the board: nothing ever posts api/queue/force.
  assert.doesNotMatch(page.document.documentElement.textContent, /Start anyway/);
  assert.deepEqual(page.requests.filter((request) => request.path === 'api/queue/force'), []);
  assert.deepEqual(page.$('cols').querySelectorAll('[data-qact]').map((element) => element.dataset.qact).sort(), ['archive', 'archive', 'archive', 'delete', 'delete', 'delete', 'remove', 'remove', 'remove', 'start', 'start', 'start']);
});

test('board client: a Waiting row\'s Archive posts {} once at once with the outcome in the toast; its Delete… asks first, Cancel sends nothing, confirmed one POST', async () => {
  const page = await openBoard([], [ticket('app/T-1', { queue_position: 1 }), ticket('app/N-1')], { queue: QUEUE });
  groupHead(page, 'waiting:unqueued').click();
  // Archive: one request of {}, no question; the toast says where the file went.
  button(card(page, 'app/N-1'), 'Archive')!.click();
  button(card(page, 'app/N-1'), 'Archive')!.click();
  await page.flush();
  assert.equal(page.$('ticket-confirm').hidden, true);
  assert.deepEqual(sent(page), [['api/tickets/app/N-1/archive', '{}']]);
  posts(page)[0]!.respond(200, { ok: true, result: { path: '.software-factory/archive/N-1.md', jobArchived: false } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Archived app/N-1: .software-factory/archive/N-1.md.');
  // Delete… of an expanded queued row: the confirmation, the focus on Cancel, which sends nothing.
  card(page, 'app/T-1').click();
  button(card(page, 'app/T-1'), 'Delete…')!.click();
  const [hidden, title, text, ok] = confirmShown(page);
  assert.deepEqual([hidden, title, ok], [false, 'Delete app/T-1?', 'Delete the ticket']);
  assert.match(text, /^Deletes \.software-factory\/T-1\.md and its MR text\. Cannot be undone/);
  assert.equal(page.document.activeElement, page.$('ticket-cancel'));
  page.$('ticket-cancel').click();
  await page.flush();
  assert.deepEqual([page.$('ticket-confirm').hidden, posts(page).length], [true, 1]);
  // Confirmed: one POST.
  button(card(page, 'app/T-1'), 'Delete…')!.click();
  page.$('ticket-ok').click();
  page.$('ticket-ok').click();
  await page.flush();
  assert.deepEqual(sent(page).slice(1), [['api/tickets/app/T-1/delete', '{}']]);
});

test('board client: Alt+Up / Alt+Down and drag and drop keep the global queue positions; under a filter or a search Alt moves a row to the position of the queued row shown above or below it', async () => {
  const tickets = [ticket('app/A', { queue_position: 1 }), ticket('web/B', { queue_position: 2 }), ticket('app/C', { queue_position: 3 }), ticket('web/D', { queue_position: 4 })];
  const page = await openBoard([], tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  const answer = async (position: number): Promise<void> => {
    posts(page).at(-1)!.respond(200, { ok: true, result: { position } });
    await page.flush();
  };
  choose(page, 'app');
  assert.deepEqual(cards(page, 'waiting').map((item) => [item.dataset.key, part(item, 'pos')!.textContent, item.dataset.q]), [['app/A', '1', '0'], ['app/C', '3', '2']]);
  card(page, 'app/C').focus();
  assert.equal(page.key('ArrowUp', { altKey: true }).defaultPrevented, true);
  await page.flush();
  await answer(1);
  card(page, 'app/A').focus();
  page.key('ArrowDown', { altKey: true });
  await page.flush();
  await answer(3);
  // At the top nothing moves; below the last row shown, one place.
  card(page, 'app/A').focus();
  page.key('ArrowUp', { altKey: true });
  card(page, 'app/C').focus();
  page.key('ArrowDown', { altKey: true });
  await page.flush();
  await answer(4);
  choose(page, '');
  search(page, 'web/');
  assert.deepEqual(keys(page, 'waiting'), ['web/B', 'web/D']);
  card(page, 'web/D').focus();
  page.key('ArrowUp', { altKey: true });
  await page.flush();
  await answer(2);
  assert.deepEqual(sent(page), [
    ['api/queue/move', '{"workspace":"app","ticket":"C","to":1}'], ['api/queue/move', '{"workspace":"app","ticket":"A","to":3}'],
    ['api/queue/move', '{"workspace":"app","ticket":"C","to":4}'], ['api/queue/move', '{"workspace":"web","ticket":"D","to":2}'],
  ]);
  assert.equal(page.$('toast-text').textContent, 'web/D moved to position 2.');
  // A drop takes the global position of the row it lands on.
  card(page, 'web/D').dispatch('dragstart');
  card(page, 'web/B').dispatch('drop');
  await page.flush();
  assert.deepEqual(sent(page).at(-1), ['api/queue/move', '{"workspace":"web","ticket":"D","to":2}']);
});

test('board client: drag and drop posts api/queue/move once, before the row it lands on; a drop on itself, outside the queue or a drag that ends posts nothing', async () => {
  const tickets = [ticket('app/T-2', { queue_position: 2 }), ticket('app/T-3', { queue_position: 1 }), ticket('app/T-6', { queue_position: 3 })];
  const page = await openBoard([job('J-1', 'working')], tickets, { queue: QUEUE });
  const drag = (key: string, name: string, extra: Record<string, unknown> = {}) => card(page, key).dispatch(name, extra);
  const data: Record<string, string> = {};
  const transfer = { effectAllowed: '', setData: (type: string, value: string) => (data[type] = value) };
  drag('app/T-2', 'dragstart', { dataTransfer: transfer });
  assert.deepEqual([card(page, 'app/T-2').classList.contains('dragging'), transfer.effectAllowed, data['text/plain']], [true, 'move', 'app/T-2']);
  const over = drag('app/T-3', 'dragover');
  assert.deepEqual([over.defaultPrevented, card(page, 'app/T-3').classList.contains('dropbefore')], [true, true]);
  drag('app/T-6', 'dragover');
  assert.deepEqual([card(page, 'app/T-3').classList.contains('dropbefore'), card(page, 'app/T-6').classList.contains('dropbefore')], [false, true]);
  // Over a card out of the queue: no place to drop before.
  drag('app/J-1', 'dragover');
  assert.equal(page.document.querySelectorAll('.dropbefore').length, 0);
  drag('app/T-3', 'drop');
  await page.flush();
  assert.deepEqual(sent(page), [['api/queue/move', '{"workspace":"app","ticket":"T-2","to":1}']]);
  assert.equal(page.document.querySelectorAll('.dragging, .dropbefore').length, 0);
  posts(page)[0]!.respond(200, { ok: true, result: { position: 1 } });
  await page.flush();
  // T-3 (1) dropped on T-6 (3): before T-6, position 2.
  drag('app/T-3', 'dragstart');
  drag('app/T-6', 'drop');
  await page.flush();
  assert.equal(posts(page)[1]!.body, '{"workspace":"app","ticket":"T-3","to":2}');
  posts(page)[1]!.respond(200, { ok: true, result: { position: 2 } });
  await page.flush();
  drag('app/T-3', 'dragstart');
  drag('app/T-3', 'drop');
  drag('app/T-6', 'dragstart');
  drag('app/T-6', 'dragend');
  drag('app/J-1', 'drop');
  drag('app/T-6', 'dragstart');
  drag('app/J-1', 'drop');
  await page.flush();
  assert.equal(posts(page).length, 2);
  assert.equal(page.document.querySelectorAll('.dragging, .dropbefore').length, 0);
});

test('board client: the run queue in Waiting\'s header: "N of M running" opens the stepper, Hold or Release posting {} once without a question, the manual hold and the usage limit hold each on its own line, and the rules; all hidden without the queue', async () => {
  const tickets = [ticket('app/T-3', { queue_position: 1 })];
  const page = await openBoard([job('J-1', 'working')], tickets);
  const toggle = page.$('queue-toggle');
  assert.deepEqual([toggle.hidden, page.$('qctl').hidden], [true, true]);
  for (const id of ['limUp', 'limDown', 'queue-hold']) {
    page.$(id).click();
  }
  await page.flush();
  assert.deepEqual(posts(page), []);
  const stream = page.streams.at(-1)!;
  const queue = (extra: Record<string, unknown>): void => stream.emit('tickets', ticketsEvent(tickets, { queue: { ...QUEUE, ...extra } }));
  queue({});
  assert.deepEqual([toggle.hidden, toggle.textContent, toggle.getAttribute('aria-expanded'), page.$('qctl').hidden], [false, '1 of 2 running', 'false', true]);
  toggle.click();
  assert.deepEqual([toggle.getAttribute('aria-expanded'), page.$('qctl').hidden, page.$('limVal').textContent], ['true', false, '2']);
  assert.deepEqual([page.$('queue-hold').textContent, page.$('qstatus').className, page.$('qstatus').textContent, page.$('qlimit').hidden], ['Hold the queue', 'qstatus', '1 slot free · next: T-3', true]);
  // The stepper: posted once, off until the answer.
  page.$('limUp').click();
  page.$('limUp').click();
  await page.flush();
  assert.deepEqual(sent(page), [['api/queue/limit', '{"max_running":3}']]);
  assert.deepEqual([page.$('limUp').disabled, page.$('limDown').disabled], [true, true]);
  posts(page)[0]!.respond(200, { ok: true, result: { max_running: 3 } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'Run up to 3 jobs at once.');
  queue({ max_running: 1 });
  assert.deepEqual([page.$('limDown').disabled, page.$('limUp').disabled], [true, false]);
  queue({ max_running: 20 });
  assert.deepEqual([page.$('limDown').disabled, page.$('limUp').disabled], [false, true]);
  // Hold: one POST of {}, no question, off until the answer.
  queue({});
  page.$('queue-hold').click();
  page.$('queue-hold').click();
  await page.flush();
  assert.deepEqual(sent(page).slice(1), [['api/queue/hold', '{}']]);
  assert.deepEqual([page.$('ticket-confirm').hidden, page.$('confirm').hidden, page.$('queue-hold').disabled], [true, true, true]);
  posts(page)[1]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The queue is held: it starts nothing until you release it.');
  // Held by hand: its reason on the status line; the usage limit line stays hidden; Release posts once.
  queue({ held: true, hold_reason: 'checking the box' });
  assert.deepEqual([toggle.textContent, page.$('queue-hold').textContent, page.$('qstatus').className, page.$('qstatus').textContent, page.$('qlimit').hidden],
    ['1 of 2 running · held', 'Release the queue', 'qstatus held', 'Held by you: checking the box', true]);
  page.$('queue-hold').click();
  page.$('queue-hold').click();
  await page.flush();
  assert.deepEqual(sent(page).slice(2), [['api/queue/release', '{}']]);
  posts(page)[2]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The queue is released: it starts tickets again.');
  // Held by a usage limit only: its own line with the reset; the queue itself is not held by hand.
  queue({ limit_hold: { parked: 1, resets_at: '2026-11-05T01:00:00.000Z' } });
  assert.deepEqual([toggle.textContent, page.$('queue-hold').textContent, page.$('qstatus').textContent, page.$('qlimit').hidden, page.$('qlimit').textContent],
    ['1 of 2 running · held by a usage limit', 'Hold the queue', '1 slot free · next: T-3', false, 'Held by a usage limit until 03:00 (1 job parked)']);
  // Both holds, the limit reset: each line says its own.
  queue({ held: true, hold_reason: null, limit_hold: { parked: 2, resets_at: null } });
  assert.deepEqual([page.$('queue-hold').textContent, page.$('qstatus').textContent, page.$('qlimit').textContent], ['Release the queue', 'Held by you', 'The usage limit reset: Resume the parked jobs']);
  queue({ running: 2, next: null });
  assert.equal(page.$('qstatus').textContent, '0 slots free · next: nothing ready');
  // The rules: the queue's checked; a choice posts once; the same one nothing.
  queue({ on_limit: 'resume-only' });
  const rules = (): Array<[string, boolean]> => ['resume-then-queue', 'resume-only', 'wait'].map((rule) => [rule, page.$(`rule-${rule}`).checked]);
  assert.deepEqual(rules(), [['resume-then-queue', false], ['resume-only', true], ['wait', false]]);
  page.$('rule-wait').checked = true;
  page.$('rule-wait').dispatch('change');
  await page.flush();
  assert.deepEqual(sent(page).slice(3), [['api/queue/rule', '{"rule":"wait"}']]);
  assert.equal(page.$('rule-wait').disabled, true);
  posts(page)[3]!.respond(200, { ok: true, result: { on_limit: 'wait' } });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'At a usage limit reset nothing resumes: you resume the parked jobs.');
  queue({ on_limit: 'wait' });
  page.$('rule-wait').dispatch('change');
  await page.flush();
  assert.equal(posts(page).length, 4);
  // The toggle closes the controls again.
  toggle.click();
  assert.deepEqual([toggle.getAttribute('aria-expanded'), page.$('qctl').hidden], ['false', true]);
});

test('board client: Landed today holds the merged jobs and the landings merged today by the browser\'s clock, newest first with their time; a row opens its job\'s run, else the archived Task, else nothing', async () => {
  const at = (minutes: number): string => new Date(Date.now() - minutes * 1000).toISOString();
  const merged = job('M-1', 'pushed', { merged: true, updated_at: at(1), mr: { number: 4, state: 'merged', url: 'https://github.com/acme/app/pull/4', merged_at: at(3) } });
  const landings = [
    landing('app/M-1', at(4), { created_at: merged.created_at }),
    landing('app/L-1', at(3)),
    landing('web/L-2', at(2)),
    landing('app/L-5', at(1), { landing: 'archiving' }),
    landing('app/L-3', '2026-11-01T10:00:00.000Z'),
    landing('app/L-4', null),
  ];
  // Merged on its target, updated today, but with no merge time anywhere: undated, never today.
  const undated = job('D-1', 'pushed', { merged: true, updated_at: at(1), mr: null });
  const page = await openBoard([merged, undated, job('U-1', 'pushed', { merged: false })], [], {
    workspaces: [workspace('app'), workspace('web')], landings, archived: [{ workspace: 'app', ticket: 'L-1', title: 'Landed L-1' }],
  });
  assert.deepEqual([keys(page, 'landed'), page.$('count-landed').textContent], [['app/L-5', 'web/L-2', 'app/L-1', 'app/M-1'], '4']);
  assert.equal((page.$('zen-slot').children[0] as FakeElement).getAttribute('aria-label'), 'Zen: 4 landed today');
  // An earlier run of D-1 landed today, dated; the current merged run has no merge time: the dated
  // landing shows (the latest merge time wins), and it opens no job, as it is not the board's run.
  const earlierRun = landing('app/D-1', at(5), { created_at: '2026-10-30T09:00:00.000Z' });
  page.streams.at(-1)!.emit('jobs', { jobs: [merged, undated, job('U-1', 'pushed', { merged: false })], landings: [...landings, earlierRun] });
  assert.deepEqual([keys(page, 'landed'), page.$('count-landed').textContent], [['app/L-5', 'web/L-2', 'app/L-1', 'app/M-1', 'app/D-1'], '5']);
  assert.equal(card(page, 'app/D-1').dataset.open, undefined);
  assert.equal((page.$('zen-slot').children[0] as FakeElement).getAttribute('aria-label'), 'Zen: 5 landed today');
  page.streams.at(-1)!.emit('jobs', { jobs: [merged, undated, job('U-1', 'pushed', { merged: false })], landings });
  const hhmm = (ts: string): string => {
    const date = new Date(ts);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  };
  // The merge time is the landing's when it has the run, else the merge request's.
  const m = card(page, 'app/M-1');
  assert.deepEqual([part(m, 'money')!.textContent, part(m, 'title')!.textContent, m.dataset.open, m.getAttribute('tabindex')], [hhmm(at(4)), 'Title of M-1', 'app/M-1', '0']);
  assert.match(part(m, 'money')!.getAttribute('title')!, /^Merged at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  const l1 = card(page, 'app/L-1');
  assert.deepEqual([l1.dataset.task, l1.dataset.open, part(l1, 'title')!.textContent], ['app/L-1', undefined, 'Landed L-1']);
  const l2 = card(page, 'web/L-2');
  assert.deepEqual([l2.classList.contains('static'), l2.getAttribute('tabindex'), l2.dataset.open, l2.dataset.task], [true, null, undefined, undefined]);
  assert.equal(part(card(page, 'app/L-5'), 'landing')!.textContent, 'Landing: the factory finishes its automatic landing');
  // j and k pass over the plain rows.
  assert.equal(card(page, 'app/L-5').classList.contains('static'), true);
  const focused: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    page.key('j');
    focused.push(page.document.activeElement!.dataset.key!);
  }
  assert.deepEqual(focused, ['app/L-1', 'app/M-1', 'app/M-1']);
  // The archived Task opens in its drawer; the job's run opens its Stream; a plain row nothing.
  l2.click();
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, onJobPage(page)], [true, false]);
  card(page, 'app/L-1').click();
  await page.flush();
  assert.equal(page.$('drawer').hidden, false);
  page.key('Escape');
  card(page, 'app/M-1').click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/M-1']);
  page.key('Escape');
  // A filter keeps one workspace's rows.
  choose(page, 'web');
  assert.deepEqual([keys(page, 'landed'), page.$('count-landed').textContent], [['web/L-2'], '1']);
});

test('board client: Zen spells today\'s landings of every workspace in binary on its nine small lamps: 0, 1, 12, 511 and above all lit; its label says the count; a jobs event changes it whatever the filter and the search; a click sends nothing', async () => {
  const recent = new Date(Date.now() - 1000).toISOString();
  const landed = (n: number) => Array.from({ length: n }, (_, index) => landing(`${index % 2 === 0 ? 'app' : 'web'}/Z-${index}`, recent));
  const page = await openBoard([], [], { workspaces: [workspace('app'), workspace('web')] });
  const show = (n: number): void => page.streams.at(-1)!.emit('jobs', { jobs: [], landings: landed(n) });
  assert.equal(zen(page).closest('.colhead')!.closest('#col-landed'), page.$('col-landed'));
  assert.deepEqual([zenLit(page), zenWords(page), page.$('count-landed').textContent], [[], ['img', 'Zen: 0 landed today', 'Zen: 0 landed today'], '0']);
  // 1 = 000000001: the last lamp read, the lower one below the bar (child 7).
  show(1);
  assert.deepEqual([zenLit(page), zenWords(page)[1]], [[7], 'Zen: 1 landed today']);
  // 12 = 000001100: reading positions 5 and 6, children 3 and 6.
  show(12);
  assert.deepEqual([zenLit(page), zenWords(page)[2], page.$('count-landed').textContent], [[3, 6], 'Zen: 12 landed today', '12']);
  show(511);
  assert.deepEqual([zenLit(page), zenWords(page)[1]], [[0, 1, 2, 3, 4, 5, 6, 7, 8], 'Zen: 511 landed today']);
  // Above 511 every lamp stays lit; the label says the real count.
  show(600);
  assert.deepEqual([zenLit(page), zenWords(page)[1], zenWords(page)[2]], [[0, 1, 2, 3, 4, 5, 6, 7, 8], 'Zen: 600 landed today', 'Zen: 600 landed today']);
  // A filter and a search hide the rows, not Zen's count; a jobs event changes the lamps under them.
  choose(page, 'app');
  search(page, 'nothing matches');
  show(12);
  assert.deepEqual([zenLit(page), zenWords(page)[1], keys(page, 'landed'), page.$('count-landed').textContent], [[3, 6], 'Zen: 12 landed today', [], '0']);
  show(1);
  assert.deepEqual([zenLit(page), zenWords(page)[1]], [[7], 'Zen: 1 landed today']);
  // A landing of another day does not count.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [landing('app/OLD', '2026-11-01T10:00:00.000Z')] });
  assert.deepEqual(zenLit(page), []);
  // No transition, animation or state of its own: no class but the lamps', and a click does nothing.
  show(12);
  const requests = page.requests.length;
  const timers = page.timers.length;
  zen(page).click();
  (zen(page).children[1] as FakeElement).click();
  await page.flush();
  assert.deepEqual([page.requests.length, page.timers.length, posts(page), zenLit(page)], [requests, timers, [], [3, 6]]);
  assert.deepEqual([zen(page).className, (zen(page).children as FakeElement[]).map((lamp) => lamp.className).filter((name) => name !== '' && name !== 'on' && name !== 'bar')], ['coord-zen', []]);
});

test('board client: under a search, Earlier landings shows each ticket\'s run merged last: an older dated landing found by api/landings over the current merged run without a merge time, which opens no job', async () => {
  // The current run of Z-9 is merged with no merge time anywhere; an earlier run landed weeks ago.
  const current = job('Z-9', 'pushed', { merged: true, mr: null, title: 'Zeta' });
  const page = await openBoard([current], [], { landings: [] });
  search(page, 'zeta');
  // Before the answer the current run shows, undated, and opens its job.
  assert.deepEqual([keys(page, 'landed'), part(card(page, 'app/Z-9'), 'money')!.textContent, card(page, 'app/Z-9').dataset.open], [['app/Z-9'], 'undated', 'app/Z-9']);
  const request = page.requests.find((entry) => entry.path === 'api/landings?ws=&q=zeta')!;
  request.respond(200, { landings: [landing('app/Z-9', '2026-10-05T10:00:00.000Z', { title: 'Zeta', created_at: '2026-10-01T09:00:00.000Z' })], archived: [] });
  await page.flush();
  // The dated landing is merged later than an undated run: it shows once, with its time, and opens
  // no job (it is not the board's run).
  const row = card(page, 'app/Z-9');
  assert.deepEqual([keys(page, 'landed'), part(row, 'money')!.textContent, row.dataset.open], [['app/Z-9'], '2026-10-05 13:00', undefined]);
});

test('board client: the search finds keys and titles in any case; with a text, Earlier landings and From the archive come from api/landings, an older answer dropped; the hash #board?ws=&q= keeps the filter and the search; / goes to the search', async () => {
  const jobs = [job('A-1', 'working', { title: 'Alpha parser' }), { ...job('B-1', 'working', { title: 'Beta' }), workspace: 'web' }];
  const landings = [landing('app/L-9', new Date(Date.now() - 1000).toISOString(), { title: 'alpha landing' }), landing('app/L-8', '2026-11-01T10:00:00.000Z', { title: 'Alpha eight' })];
  const page = await openBoard(jobs, [], { workspaces: [workspace('app'), workspace('web')], landings });
  const searches = (): string[] => page.requests.filter((request) => request.path.startsWith('api/landings')).map((request) => request.path);
  const pushed = page.pushed.length;
  search(page, 'ALPHA');
  // Earlier landings of the 72 hours show at once; the older ones and the archive's are waited for.
  assert.deepEqual([keys(page, 'working'), keys(page, 'landed'), page.location.hash, page.pushed.length], [['app/A-1'], ['app/L-9', 'app/L-8'], '#board?q=ALPHA', pushed]);
  assert.deepEqual(searches(), ['api/landings?ws=&q=ALPHA']);
  assert.match(page.$('list-landed').textContent, /Searching the older landings and the archive…/);
  assert.deepEqual([groups(page, 'landed'), page.$('count-landed').textContent], [['-', 'Earlier landings 1'], '1']);
  search(page, 'alpha');
  assert.deepEqual(searches(), ['api/landings?ws=&q=ALPHA', 'api/landings?ws=&q=alpha']);
  const [first, second] = page.requests.filter((request) => request.path.startsWith('api/landings'));
  first!.respond(200, { landings: [landing('app/OLD-1', '2026-10-01T10:00:00.000Z', { title: 'alpha old' })], archived: [] });
  await page.flush();
  assert.match(page.$('list-landed').textContent, /Searching the older landings/);
  second!.respond(200, {
    landings: [landing('app/OLD-2', '2026-10-02T10:00:00.000Z', { title: 'alpha two' }), landing('app/L-8', '2026-11-01T10:00:00.000Z', { title: 'Alpha eight' })],
    archived: [{ workspace: 'app', ticket: 'OLD-2', title: 'alpha two' }, { workspace: 'app', ticket: 'AR-1', title: 'Alpha archived' }],
  });
  await page.flush();
  assert.doesNotMatch(page.$('list-landed').textContent, /Searching/);
  // Each ticket once, the newest first; the archive folded.
  assert.deepEqual(groups(page, 'landed'), ['-', 'Earlier landings 2', 'From the archive 1 (folded)']);
  assert.deepEqual(keys(page, 'landed'), ['app/L-9', 'app/L-8', 'app/OLD-2']);
  groupHead(page, 'landed:archive').click();
  assert.deepEqual([keys(page, 'landed').at(-1), card(page, 'app/AR-1').dataset.task], ['app/AR-1', 'app/AR-1']);
  // A key, with its workspace or not.
  search(page, 'WEB/b');
  assert.deepEqual(keys(page, 'working'), ['web/B-1']);
  search(page, 'b-1');
  assert.deepEqual(keys(page, 'working'), ['web/B-1']);
  // The filter goes in the hash too, as a new entry; Escape in the search clears it.
  search(page, 'alpha');
  choose(page, 'app');
  assert.deepEqual([page.location.hash, page.pushed.at(-1)], ['#board?ws=app&q=alpha', '#board?ws=app&q=alpha']);
  assert.equal(searches().at(-1), 'api/landings?ws=app&q=alpha');
  page.$('board-search').focus();
  page.key('Escape');
  assert.deepEqual([page.$('board-search').value, page.location.hash, keys(page, 'working')], ['', '#board?ws=app', ['app/A-1']]);
  choose(page, '');
  assert.equal(page.location.hash, '#');
  // / puts the focus in the search outside a field; in a field it is typed.
  page.$('board-search').blur();
  assert.equal(page.key('/').defaultPrevented, true);
  assert.equal(page.document.activeElement, page.$('board-search'));
  page.$('msg').focus();
  page.key('/');
  assert.equal(page.document.activeElement, page.$('msg'));
  // The hash at load and on a change sets the filter and the search.
  const loaded = await openBoard(jobs, [], { workspaces: [workspace('app'), workspace('web')], hash: '#board?ws=web&q=be' });
  assert.deepEqual([loaded.$('workspace-filter').value, loaded.$('board-search').value, keys(loaded, 'working'), loaded.location.hash], ['web', 'be', ['web/B-1'], '#board?ws=web&q=be']);
  loaded.location.hash = '#board?q=alpha';
  loaded.window.dispatch('hashchange');
  await loaded.flush();
  assert.deepEqual([loaded.$('workspace-filter').value, loaded.$('board-search').value, keys(loaded, 'working')], ['', 'alpha', ['app/A-1']]);
});

// A Date whose now the test moves (offset ms ahead of the real clock).
function shiftedDate(clock: { offset: number }): DateConstructor {
  return class ShiftedDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(Date.now() + clock.offset);
      } else {
        super(...(args as [number, number]));
      }
    }

    static override now(): number {
      return Date.now() + clock.offset;
    }
  } as DateConstructor;
}

test('board client: api/jobs is read every 60 s while the board shows and nothing runs, every 15 s while a job runs, never while hidden; at local midnight the board draws again and Landed today starts the new day', async () => {
  const clock = { offset: 0 };
  const merged = job('T-2', 'pushed', { merged: true, updated_at: new Date().toISOString(), mr: { number: 2, state: 'merged', url: 'https://github.com/acme/app/pull/2', merged_at: new Date().toISOString() } });
  let current: Job[] = [merged];
  const page = await openBoard(current, [], { read: () => ({ jobs: current, landings: [] }), globals: { Date: shiftedDate(clock) } });
  const pending = (ms: number): number => page.timers.filter((timer) => timer.ms === ms && !timer.fired && !timer.cleared).length;
  assert.deepEqual([pending(60000), pending(15000)], [1, 0]);
  let reads = jobReads(page).length;
  assert.equal(page.tick(60000), 1);
  await page.flush();
  assert.equal(jobReads(page).length, reads + 1);
  // One timer at a time, however often the board is drawn.
  page.streams.at(-1)!.emit('jobs', { jobs: current, landings: [] });
  page.streams.at(-1)!.emit('jobs', { jobs: current, landings: [] });
  assert.deepEqual([pending(60000), pending(15000)], [1, 0]);
  // A job runs: after the next read, every 15 s.
  current = [job('T-1', 'working'), merged];
  page.tick(60000);
  await page.flush();
  assert.deepEqual([keys(page, 'working'), pending(15000), pending(60000)], [['app/T-1'], 1, 0]);
  reads = jobReads(page).length;
  page.tick(15000);
  await page.flush();
  assert.deepEqual([jobReads(page).length, pending(15000)], [reads + 1, 1]);
  // Hidden: the timer reads nothing and waits for the page to be visible again.
  page.document.visibilityState = 'hidden';
  page.tick(15000);
  await page.flush();
  assert.deepEqual([jobReads(page).length, pending(15000), pending(60000)], [reads + 1, 0, 0]);
  page.document.visibilityState = 'visible';
  page.document.dispatch('visibilitychange');
  page.tick(15000);
  await page.flush();
  assert.equal(jobReads(page).length, reads + 2);
  // Nothing runs any more: back to 60 s.
  current = [merged];
  page.streams.at(-1)!.emit('jobs', { jobs: current, landings: [] });
  page.tick(15000);
  await page.flush();
  assert.deepEqual([pending(15000), pending(60000)], [0, 1]);
  // On the home, nothing runs: no read and no timer; the board arms it again.
  page.$('open-home').click();
  reads = jobReads(page).length;
  page.tick(60000);
  await page.flush();
  assert.deepEqual([jobReads(page).length, pending(60000)], [reads, 0]);
  page.$('open-board').click();
  assert.equal(pending(60000), 1);
  // Midnight: the timer at the next local midnight draws the board again, for the new day.
  assert.deepEqual([keys(page, 'landed'), zenWords(page)[1]], [['app/T-2'], 'Zen: 1 landed today']);
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const timer = page.timers.find((candidate) => !candidate.fired && !candidate.cleared && Math.abs(candidate.ms - (midnight - now.getTime())) < 5000)!;
  assert.ok(timer);
  assert.equal(page.timers.filter((candidate) => candidate.ms === timer.ms && !candidate.fired && !candidate.cleared).length, 1);
  clock.offset = midnight - Date.now() + 60000;
  timer.fire();
  assert.deepEqual([keys(page, 'landed'), page.$('count-landed').textContent, zenWords(page)[1]], [[], '0', 'Zen: 0 landed today']);
  assert.ok(page.timers.some((candidate) => !candidate.fired && !candidate.cleared && candidate.ms > 23 * 3600000));
});

test('board client: the toast: ok and info go after 6 s but not while hovered, errors stay until closed, × and Escape close, a new message replaces the old', async () => {
  const page = await openBoard([], [ticket('app/T-2'), ticket('app/T-3')], { queue: QUEUE });
  groupHead(page, 'waiting:unqueued').click();
  button(card(page, 'app/T-2'), 'Add to queue')!.click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { position: 1 } });
  await page.flush();
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent], [false, 'app/T-2 is queued at position 1.']);
  // Hovered, it stays; left, it goes 6 s later.
  page.$('toast').dispatch('mouseenter');
  assert.equal(page.tick(6000), 0);
  assert.equal(page.$('toast').hidden, false);
  page.$('toast').dispatch('mouseleave');
  assert.equal(page.tick(6000), 1);
  assert.equal(page.$('toast').hidden, true);
  // An error stays; a new message replaces it; × closes.
  button(card(page, 'app/T-3'), 'Add to queue')!.click();
  await page.flush();
  posts(page)[1]!.respond(409, { ok: false, error: { code: 'already_queued', message: 'It is queued.' } });
  await page.flush();
  assert.equal(page.tick(6000), 0);
  assert.deepEqual([page.$('toast').hidden, page.$('toast-text').textContent, page.$('toast').getAttribute('role')], [false, 'already_queued: It is queued.', 'alert']);
  page.$('toast-close').click();
  assert.equal(page.$('toast').hidden, true);
  button(card(page, 'app/T-3'), 'Add to queue')!.click();
  await page.flush();
  posts(page)[2]!.respond(409, { ok: false, error: { code: 'already_queued', message: 'Still.' } });
  await page.flush();
  assert.equal(page.$('toast').hidden, false);
  // The focused button was drawn again: the focus is on the page, as a browser leaves it.
  page.document.activeElement?.blur();
  page.key('Escape');
  assert.equal(page.$('toast').hidden, true);
});

test('board client: a start whose answer is lost holds Start now… until the board is read again; nothing is re-sent', async () => {
  const answer = { jobs: [] as Job[], on: true };
  const tickets = [ticket('app/T-2', { queue_position: 1 })];
  const page = await openBoard([], tickets, { queue: QUEUE, read: () => (answer.on ? { jobs: answer.jobs, landings: [] } : undefined) });
  answer.on = false;
  card(page, 'app/T-2').click();
  const start = (): FakeElement => button(card(page, 'app/T-2'), 'Start now…')!;
  start().click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[0]!.fail();
  await page.flush();
  assert.match(page.$('toast-text').textContent, /^The start of app\/T-2 failed \(Failed to fetch\)\. Its outcome is unknown: the job may have started; the board is being read again\.$/);
  assert.equal(start().disabled, true);
  // The read: the job exists, so the ticket is only in Working; once it failed, its queued row is back.
  jobReads(page).at(-1)!.respond(200, { jobs: [job('T-2', 'starting')], landings: [] });
  await page.flush();
  assert.deepEqual([keys(page, 'waiting'), keys(page, 'working')], [[], ['app/T-2']]);
  assert.match(page.$('toast-text').textContent, /The board is current: check it before starting again\.$/);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-2', 'failed')], landings: [] });
  assert.deepEqual([keys(page, 'waiting'), keys(page, 'you'), start().disabled], [['app/T-2'], [], false]);
  // A failed read keeps the hold until the stream's next jobs event.
  start().click();
  page.$('ticket-ok').click();
  await page.flush();
  posts(page)[1]!.failBody(200);
  await page.flush();
  jobReads(page).at(-1)!.fail();
  await page.flush();
  assert.match(page.$('toast-text').textContent, /the board could not be read \(Failed to fetch\)\. Start stays off for app\/T-2 until the page reconnects/);
  assert.equal(start().disabled, true);
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  assert.equal(start().disabled, false);
  assert.equal(posts(page).length, 2);
});

test('board client: a row out of the queue opens its plan as a full page, read from its page route; ← Board goes back, the focus on the row; no drawer', async () => {
  const page = await openBoard([], [ticket('app/T-2', { base: 'develop' })]);
  groupHead(page, 'waiting:unqueued').click();
  card(page, 'app/T-2').click();
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, page.$('board').hidden, page.$('ticket').hidden, page.location.hash], [true, true, false, '#app/T-2/ticket']);
  const read = page.requests.at(-1)!;
  assert.deepEqual([read.method, read.path], ['GET', 'api/tickets/app/T-2/page']);
  page.$('ticket').querySelector('[data-back]')!.click();
  assert.deepEqual([page.$('ticket').hidden, page.$('board').hidden, page.location.hash], [true, false, '#']);
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  // Open the plan does the same.
  button(card(page, 'app/T-2'), 'Open the plan')!.click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-2/ticket']);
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
  const head = page.$('jhead');
  assert.deepEqual([head.children[0]!.textContent, (head.children[0] as FakeElement).className], ['← Board', 'btn back']);
  assert.equal(head.children[1]!.textContent, 'T-1appTitle of T-1');
  page.streams.at(-1)!.emit('job', detail(job('T-1', 'working')));
  assert.match(page.$('composer-sentence').textContent, /^The Implementer is working on iteration 2\./);
  assert.equal(page.$('job').className, 'st-working');
  (head.children[0] as FakeElement).click();
  assert.deepEqual([onJobPage(page), page.location.hash, page.streams.at(-1)!.url], [false, '#', 'api/stream?']);
  assert.equal(page.document.activeElement, card(page, 'app/T-1'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.document.activeElement], [false, card(page, 'app/T-1')]);
  // The open job leaving the board goes back to the board.
  card(page, 'app/T-2').click();
  await page.flush();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working')], landings: [] });
  assert.deepEqual([onJobPage(page), page.location.hash], [false, '#']);
});

test('board client: the hashes: #ws/T the job, /changes and /mr its tab, /ticket the planned ticket, an unknown one the board; Back and Forward move between them', async () => {
  const jobs = [job('T-1', 'working'), { ...job('T-9', 'pushed'), workspace: 'web' }];
  const tickets = [ticket('app/T-2'), ticket('app/T-1', { job: 'working' })];
  const workspaces = [workspace('app'), workspace('web')];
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
    const page = await openBoard(jobs, tickets, { workspaces, hash });
    check(page);
    assert.equal(page.$('drawer').hidden, true, hash);
  }
  const page = await openBoard(jobs, tickets, { workspaces });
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
  card(page, 'app/T-1').click();
  await page.flush();
  assert.equal(page.pushed.at(-1), '#app/T-1');
});

test('board client: Escape on a job screen goes to its Stream, from the Stream to the board; j and k move between the cards across the columns, Enter expands a queued row', async () => {
  const page = await openBoard([job('T-1', 'working'), job('T-3', 'ready_for_human_review')], [ticket('app/T-2', { queue_position: 1 })], { hash: '#app/T-1/changes', queue: QUEUE });
  assert.equal(onJobPage(page), true);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [false, '#']);
  assert.equal(page.document.activeElement, card(page, 'app/T-1'));
  // j and k, in board order: Waiting, Working, Needs you, Landed today.
  page.key('j');
  assert.equal(page.document.activeElement, card(page, 'app/T-3'));
  page.key('k');
  page.key('k');
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  page.key('k');
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
  page.key('Enter');
  assert.deepEqual([card(page, 'app/T-2').getAttribute('aria-expanded'), page.document.activeElement], ['true', card(page, 'app/T-2')]);
  button(card(page, 'app/T-2'), 'Open the plan')!.click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-2/ticket']);
  // Escape on the planned ticket page: the board again, the focus on the row.
  page.key('Escape');
  assert.deepEqual([page.$('ticket').hidden, page.location.hash, page.document.activeElement], [true, '#', card(page, 'app/T-2')]);
  // A key in a text field is not the board's.
  page.$('msg').focus();
  page.key('j');
  assert.equal(page.document.activeElement, page.$('msg'));
});

test('board client: Waits for with a chip per dependency and its state mark; nothing once all are merged; Start now… says what it waits for; Needed by on the rows waited for', async () => {
  const tickets = [
    ticket('app/Q-1', { queue_position: 1, lands_after: [dep('app/M-1', 'merged'), dep('app/B-1', 'running'), dep('app/P-1', 'pushed'), dep('app/N-1', 'planned'), dep('web/X-1', 'missing')] }),
    ticket('app/Q-2', { queue_position: 2, lands_after: [dep('app/M-1', 'merged')] }),
    ticket('app/N-1', { queue_position: 3 }),
    ticket('app/Q-3', { queue_position: 4 }),
  ];
  const page = await openBoard([job('B-1', 'working')], tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  for (const key of ['app/Q-1', 'app/Q-2', 'app/N-1']) {
    card(page, key).click();
  }
  const waits = lineOf(card(page, 'app/Q-1'), 'waits')!;
  assert.equal((waits.children[0] as FakeElement).textContent, 'Waits for');
  assert.deepEqual(chips(waits), [
    ['✓ M-1', 'dchip dep-merged'], ['⧗ B-1', 'dchip dep-running'], ['⧗ P-1', 'dchip dep-pushed'], ['⧗ N-1', 'dchip dep-planned'], ['✗ web/X-1', 'dchip dep-missing'],
  ]);
  // Never colour alone: the mark, and the state in words as the chip's title.
  assert.deepEqual(waits.all().filter((element) => element.classList.contains('dchip')).map((element) => element.getAttribute('title')),
    ['app/M-1: merged', 'app/B-1: running', 'app/P-1: pushed, not merged yet', 'app/N-1: planned, not started', 'web/X-1: no Task file and no job']);
  button(card(page, 'app/Q-1'), 'Start now…')!.click();
  assert.match(page.$('ticket-confirm-text').textContent, / It lands after B-1, P-1, N-1, web\/X-1, not merged yet: a start by hand does not wait for them\./);
  page.$('ticket-cancel').click();
  // All merged: an expanded row says nothing of it, and Start now… neither.
  assert.equal(lineOf(card(page, 'app/Q-2'), 'waits'), undefined);
  button(card(page, 'app/Q-2'), 'Start now…')!.click();
  assert.doesNotMatch(page.$('ticket-confirm-text').textContent, /lands after/);
  page.$('ticket-cancel').click();
  assert.deepEqual(chips(lineOf(card(page, 'app/N-1'), 'needed')), [['Q-1', 'dchip']]);
  assert.equal((lineOf(card(page, 'app/N-1'), 'needed')!.children[0] as FakeElement).textContent, 'Needed by');
  // A live job's Task file (job_lands_after) counts for Needed by too.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets, { queue: QUEUE, jobLandsAfter: [{ workspace: 'app', ticket: 'B-1', lands_after: [dep('app/Q-3', 'planned')] }] }));
  card(page, 'app/Q-3').click();
  assert.deepEqual(chips(lineOf(card(page, 'app/Q-3'), 'needed')), [['B-1', 'dchip']]);
});

test('board client: hovering or focusing a card outlines its dependencies and dependents and dims the rest; leaving or Escape clears it', async () => {
  const page = await openBoard([job('B-1', 'working'), job('D-1', 'needs_human')], [
    ticket('app/Q-1', { queue_position: 1, lands_after: [dep('app/B-1', 'running')] }),
    ticket('app/Q-2', { queue_position: 2, lands_after: [dep('app/Q-1', 'planned')] }),
    ticket('app/Q-3', { queue_position: 3 }),
  ], { queue: QUEUE });
  const marks = () => ['app/Q-1', 'app/Q-2', 'app/Q-3', 'app/B-1', 'app/D-1'].map((key) => {
    const item = card(page, key);
    return item.classList.contains('rel') ? 'rel' : item.classList.contains('dim') ? 'dim' : '';
  });
  assert.deepEqual(marks(), ['', '', '', '', '']);
  part(card(page, 'app/Q-1'), 'title')!.dispatch('mouseover');
  assert.deepEqual(marks(), ['', 'rel', 'dim', 'rel', 'dim']);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('B-1', 'working'), job('D-1', 'needs_human')], landings: [] });
  assert.deepEqual(marks(), ['', 'rel', 'dim', 'rel', 'dim']);
  page.$('board-hint').dispatch('mouseover');
  assert.deepEqual(marks(), ['', '', '', '', '']);
  card(page, 'app/Q-3').dispatch('mouseover');
  assert.deepEqual(marks(), ['', '', '', '', '']);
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

test('board client: a chip scrolls to its card and focuses it, lifting a filter or a search that hides it and opening a folded group that holds it; a ticket without a card says so; the click opens nothing', async () => {
  const page = await openBoard([{ ...job('W-1', 'working'), workspace: 'web' }, job('Z-1', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(1) } })], [
    ticket('app/Q-1', { queue_position: 1, lands_after: [dep('web/W-1', 'running'), dep('app/GONE', 'missing')] }),
    ticket('app/Q-2', { queue_position: 2, lands_after: [dep('app/Z-1', 'running')] }),
  ], { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  const chip = (key: string, text: string) => lineOf(card(page, key), 'waits')!.all().find((element) => element.classList.contains('dchip') && element.textContent.endsWith(text))!;
  chip('app/Q-1', 'web/W-1').click();
  await page.flush();
  const target = card(page, 'web/W-1');
  assert.deepEqual([page.document.activeElement, target.scrolledIntoView, page.location.hash, page.$('drawer').hidden], [target, 1, '', true]);
  assert.deepEqual([card(page, 'app/Q-1').classList.contains('rel'), card(page, 'app/Q-2').classList.contains('dim')], [true, true]);
  choose(page, 'app');
  assert.deepEqual(keys(page, 'working'), []);
  chip('app/Q-1', 'web/W-1').click();
  assert.deepEqual([keys(page, 'working'), page.document.activeElement, page.$('workspace-filter').value], [['web/W-1'], card(page, 'web/W-1'), '']);
  search(page, 'Q-1');
  chip('app/Q-1', 'web/W-1').click();
  assert.deepEqual([page.$('board-search').value, page.document.activeElement], ['', card(page, 'web/W-1')]);
  // Into the folded Paused: it opens for that drawing, the card focused.
  chip('app/Q-2', 'Z-1').click();
  assert.equal(page.document.activeElement!.dataset.key, 'app/Z-1');
  chip('app/Q-1', 'GONE').click();
  assert.equal(page.$('toast-text').textContent, 'app/GONE has no card on the board: no Task file and no job.');
  assert.deepEqual([onJobPage(page), page.$('ticket').hidden], [false, true]);
});

test('board client: a dependency cycle of any length shows on each expanded row in the error colour, without hanging', async () => {
  const tickets = [
    ticket('app/A', { queue_position: 1, lands_after: [dep('app/B', 'planned')] }),
    ticket('app/B', { queue_position: 2, lands_after: [dep('app/C', 'planned')] }),
    ticket('app/C', { queue_position: 3, lands_after: [dep('app/A', 'planned'), dep('web/W', 'planned')] }),
    ticket('app/S', { queue_position: 4, lands_after: [dep('app/S', 'planned')] }),
    ticket('app/D', { queue_position: 5, lands_after: [dep('app/A', 'planned')] }),
    ticket('web/W', { queue_position: 6 }),
  ];
  const page = await openBoard([], tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  const all = ['app/A', 'app/B', 'app/C', 'app/S', 'app/D', 'web/W'];
  for (const key of all) {
    card(page, key).click();
  }
  assert.deepEqual(all.map((key) => lineOf(card(page, key), 'cycle')?.textContent),
    ['Dependency cycle: A → B → C → A', 'Dependency cycle: B → C → A → B', 'Dependency cycle: C → A → B → C', 'Dependency cycle: S → S', undefined, undefined]);
});

// The chains of parts, as the server sends them in the tickets payload (src/chains.ts).
const chainPart = (ticket: string, n: number, state: string, base = 'main') => ({ ticket, n, base, state });
const chain = (ticket: string, count: number, parts: Array<ReturnType<typeof chainPart>>) => ({ workspace: 'app', ticket, count, parts });
const chainLines = (page: Page, key: string): string[] => card(page, key).all().filter((element) => element.classList.contains('chain')).map((element) => element.textContent);

test('board client: an expanded queued row of a chain\'s part or of its main ticket says how far the chain is; job cards, other rows and a payload without chains get no line', async () => {
  const tickets = [ticket('app/APP-12-4', { queue_position: 1 }), ticket('app/APP-12', { queue_position: 2 }), ticket('app/T-9', { queue_position: 3 })];
  const app12 = chain('APP-12', 4, [chainPart('APP-12-1', 1, 'merged'), chainPart('APP-12-2', 2, 'merged'), chainPart('APP-12-3', 3, 'ready'), chainPart('APP-12-4', 4, 'planned')]);
  const page = await openBoard([job('APP-12-3', 'ready_for_human_review'), job('J-9', 'working')], tickets, { queue: QUEUE });
  for (const key of ['app/APP-12-4', 'app/APP-12', 'app/T-9']) {
    card(page, key).click();
  }
  for (const key of ['app/APP-12-3', 'app/APP-12-4', 'app/APP-12', 'app/T-9', 'app/J-9']) {
    assert.deepEqual(chainLines(page, key), [], key);
  }
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets, { queue: QUEUE, chains: [app12] }));
  for (const key of ['app/APP-12-4', 'app/APP-12']) {
    assert.deepEqual(chainLines(page, key), ['APP-12: 2/4 merged, 3rd ready to submit'], key);
    assert.equal(part(card(page, key), 'chain')!.className, 'meta chain');
  }
  assert.deepEqual([chainLines(page, 'app/T-9'), chainLines(page, 'app/J-9'), chainLines(page, 'app/APP-12-3')], [[], [], []]);
  // Folded, a row shows no chain.
  card(page, 'app/APP-12').click();
  assert.deepEqual(chainLines(page, 'app/APP-12'), []);
});

test('board client: the chain\'s phrase of the first number with no merged part, by its state; k counts numbers, not parts; the ordinals', async () => {
  const merged = (main: string, upTo: number) => Array.from({ length: upTo }, (_, index) => chainPart(`${main}-${index + 1}`, index + 1, 'merged'));
  const phrases: Array<[string, ReturnType<typeof chain>, string]> = [
    ['C-1', chain('C-1', 2, [...merged('C-1', 1), chainPart('C-1-2', 2, 'on_part', 'main')]), 'C-1: 1/2 merged, 2nd to be moved onto main'],
    ['C-2', chain('C-2', 2, [...merged('C-2', 1), chainPart('C-2-2', 2, 'submitted')]), 'C-2: 1/2 merged, 2nd submitted'],
    ['C-3', chain('C-3', 2, [...merged('C-3', 1), chainPart('C-3-2', 2, 'working')]), 'C-3: 1/2 merged, 2nd in progress'],
    ['C-4', chain('C-4', 2, [...merged('C-4', 1), chainPart('C-4-2', 2, 'stopped')]), 'C-4: 1/2 merged, 2nd waits for you'],
    ['C-5', chain('C-5', 2, [...merged('C-5', 1), chainPart('C-5-2', 2, 'planned')]), 'C-5: 1/2 merged, 2nd planned'],
    ['C-6', chain('C-6', 3, [...merged('C-6', 1), chainPart('C-6-3', 3, 'planned')]), 'C-6: 1/3 merged, 2nd not written yet'],
    ['C-7', chain('C-7', 4, merged('C-7', 4)), 'C-7: 4/4 merged'],
    ['C-8', chain('C-8', 3, [chainPart('C-8-1a', 1, 'merged'), chainPart('C-8-1b', 1, 'merged'), chainPart('C-8-2a', 2, 'ready'), chainPart('C-8-2b', 2, 'planned'), chainPart('C-8-3', 3, 'merged')]),
      'C-8: 2/3 merged, 2nd ready to submit'],
  ];
  for (const [n, word] of [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [11, '11th'], [12, '12th'], [13, '13th'], [20, '20th']] as const) {
    phrases.push([`O-${n}`, chain(`O-${n}`, 20, [...merged(`O-${n}`, n - 1), chainPart(`O-${n}-${n}`, n, 'planned')]), `O-${n}: ${n - 1}/20 merged, ${word} planned`]);
  }
  const tickets = phrases.map(([main], index) => ticket(`app/${main}`, { queue_position: index + 1 }));
  const page = await openBoard([], tickets, { queue: QUEUE, chains: phrases.map(([, row]) => row) });
  for (const [main, , line] of phrases) {
    card(page, `app/${main}`).click();
    assert.deepEqual(chainLines(page, `app/${main}`), [line], main);
  }
});

test('board client: each card has its workspace stripe and chip; the configured colour wins over the hash; a long name is shown whole', async () => {
  const long = 'customer-portal-frontend-app';
  const page = await openBoard([job('T-1', 'working'), { ...job('L-1', 'needs_human'), workspace: long }], [ticket('web/W-1', { queue_position: 1 }), ticket(`${long}/L-2`, { queue_position: 2 })],
    { workspaces: [workspace('app'), workspace('web', 'orange'), workspace(long)], queue: QUEUE });
  assert.deepEqual([card(page, 'app/T-1').classList.contains('ws-teal'), card(page, 'web/W-1').classList.contains('ws-orange')], [true, true]);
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
  assert.deepEqual([card(page, 'web/W-1').className.split(' ').some((name) => name.startsWith('ws-')), part(card(page, 'web/W-1'), 'wschip')!.textContent], [false, 'web']);
});

test('board client: a labelled workspace\'s chip says its label on the Home, the board and the job page header; its title the name; without the label, the whole name', async () => {
  const name = 'app-frontend-second';
  const labelled = [workspace(name, undefined, 'second')];
  const jobs = [{ ...job('A-1', 'needs_human'), workspace: name }];
  const chipOf = (item: FakeElement): string[] => {
    const chip = part(item, 'wschip')!;
    assert.equal(chip.all().length, 0);
    return [chip.className, chip.textContent, chip.getAttribute('title')!];
  };
  const expected = [`wschip ws-${workspaceColor(name)}`, 'second', `Workspace ${name}`];
  assert.deepEqual(chipOf(homeCard(await openBoard(jobs, [], { workspaces: labelled, hash: '#home' }), `${name}/A-1`)), expected);
  const board = await openBoard(jobs, [], { workspaces: labelled });
  assert.deepEqual(chipOf(card(board, `${name}/A-1`)), expected);
  board.streams.at(-1)!.emit('workspaces', { workspaces: [workspace(name)] });
  assert.deepEqual(chipOf(card(board, `${name}/A-1`)), [`wschip ws-${workspaceColor(name)}`, name, `Workspace ${name}`]);
  assert.deepEqual(chipOf((await openBoard(jobs, [], { workspaces: labelled, hash: `#${name}/A-1` })).$('jhead')), expected);
});

test('board client: the job page header shows the workspace chip in its colour, Waits for and Needed by; a chip goes back to the board, to that card', async () => {
  const tickets = [ticket('app/Q-1', { lands_after: [dep('app/T-1', 'running')] }), ticket('app/M-1')];
  const page = await openBoard([job('T-1', 'working')], tickets, { workspaces: [workspace('app', 'red')], hash: '#app/T-1' });
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets, { jobLandsAfter: [{ workspace: 'app', ticket: 'T-1', lands_after: [dep('app/M-1', 'planned')] }] }));
  await page.flush();
  assert.ok(onJobPage(page));
  const head = page.$('jhead');
  assert.equal(part(head, 'wschip')!.className, 'wschip ws-red');
  assert.deepEqual([chips(lineOf(head, 'waits')), chips(lineOf(head, 'needed'))], [[['⧗ M-1', 'dchip dep-planned']], [['Q-1', 'dchip']]]);
  // Q-1 is in the folded Not in the queue: it opens for the card.
  lineOf(head, 'needed')!.all().find((element) => element.classList.contains('dchip'))!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.document.activeElement!.dataset.key], [false, 'app/Q-1']);
});

test('board client: on a phone or without hover a dependency chip\'s tap shows its state in the toast and still focuses its card; with a mouse no toast', async () => {
  const mediaOf = (narrow: boolean) => (query: string) => ({ matches: narrow, media: query, addEventListener: () => undefined });
  const setup = async (narrow: boolean) => openBoard([{ ...job('W-1', 'working'), workspace: 'web' }], [ticket('app/Q-1', { queue_position: 1, lands_after: [dep('web/W-1', 'running')] })],
    { workspaces: [workspace('app'), workspace('web')], queue: QUEUE, globals: { matchMedia: mediaOf(narrow) } });
  const chipOf = (page: Page) => lineOf(card(page, 'app/Q-1'), 'waits')!.all().find((element) => element.classList.contains('dchip'))!;
  const phone = await setup(true);
  chipOf(phone).click();
  await phone.flush();
  assert.deepEqual([phone.$('toast').hidden, phone.$('toast-text').textContent, phone.document.activeElement], [false, 'web/W-1: running', card(phone, 'web/W-1')]);
  const mouse = await setup(false);
  chipOf(mouse).click();
  await mouse.flush();
  assert.deepEqual([mouse.$('toast').hidden, mouse.document.activeElement], [true, card(mouse, 'web/W-1')]);
});

// A running job's progress block on the job page; the stop's sentence; the iteration.
test('board client: the job page shows the progress block in its head with the steps always open', async () => {
  const running = job('W', 'working', { tool_calls: 14, progress: progress() });
  const page = await openBoard([running], [], { hash: '#app/W' });
  page.streams.at(-1)!.emit('job', detail(running));
  await page.flush();
  const block = part(page.$('jhead'), 'prog')!;
  assert.equal(part(block, 'cnow')!.textContent, 'NowBoard card');
  assert.equal(part(block, 'todo')!.hidden, false);
  assert.equal(part(block, 'more') === undefined, true);
  assert.equal(part(block, 'eta')!.textContent, 'Ready around 15:04–15:28');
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
    const page = await openBoard([job('S', 'needs_human', extra)], [], { hash: '#app/S' });
    assert.equal(page.$('jhead').all().find((element) => element.className === 'sentence')!.textContent, text);
  }
});

test('board client: the job page numbers the iteration from 1', async () => {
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
    page.location.hash = `#app/${row.ticket}`;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.ok(page.$('jhead').all().some((element) => new RegExp(`^${text}(?: \\(running\\))?$`).test(element.textContent)), row.ticket);
  }
});

test('board client: Waiting rows show check, approval and unavailable-plan holds with their help; only approval holds say when the check is forced', async () => {
  const tickets = [
    ticket('app/T-3', { queue_position: 1, queue_reason: 'plan not ready: 2 blocker, 1 major' }),
    ticket('app/T-2', { queue_position: 2, queue_reason: 'plan being checked' }),
    ticket('app/T-6', { queue_position: 3 }),
    ticket('app/T-7', { queue_position: 4, queue_force: true }),
    ticket('app/T-4', { queue_reason: 'plan being checked' }),
  ];
  const page = await openBoard([], tickets, { queue: QUEUE });
  const lines = (key: string): Array<[string, string | undefined]> => card(page, key).all()
    .filter((element) => element.classList.contains('qreason'))
    .map((element) => [element.textContent, titleOf(element)]);
  const checkHelp = 'The queue starts a ticket once the Task check of its current Task file is ready';
  groupHead(page, 'waiting:unqueued').click();
  assert.deepEqual(tickets.map((row) => lines(`app/${row.ticket}`)), [
    [['plan not ready: 2 blocker, 1 major', checkHelp]], [['plan being checked', checkHelp]], [], [], [],
  ]);
  card(page, 'app/T-3').click();
  assert.equal(button(card(page, 'app/T-3'), 'Start anyway'), undefined);

  const held = [
    ticket('app/A-1', { queue_position: 1, queue_reason: 'plan approval required' }),
    ticket('app/A-2', { queue_position: 2, queue_reason: 'plan approval required', queue_force: true }),
    ticket('app/A-3', { queue_position: 3, queue_reason: 'plan unavailable' }),
    ticket('app/A-4', { queue_position: 4, queue_reason: 'plan unavailable', queue_force: true }),
    ticket('app/A-5', { queue_position: 5, queue_reason: 'plan not ready: 1 blocker, 0 major', queue_force: true }),
    ticket('app/A-6', { queue_position: 6, queue_reason: 'plan approved' }),
  ];
  page.streams.at(-1)!.emit('tickets', ticketsEvent(held, { queue: QUEUE }));
  await page.flush();
  const help = 'Approve the saved Task revision to start.';
  const unreadable = 'The queue could not read the saved Task file or its workflow; open the ticket to see why';
  const keys = held.map((row) => `app/${row.ticket}`);
  assert.deepEqual(keys.map(lines), [
    [['plan approval required', help]], [['plan approval required', help], ['plan check forced', undefined]],
    [['plan unavailable', unreadable]], [['plan unavailable', unreadable]], [], [['plan approved', checkHelp]],
  ]);
  for (const key of keys) {
    card(page, key).click();
    assert.ok(button(card(page, key), 'Start now…'));
    assert.equal(button(card(page, key), 'Start anyway'), undefined);
  }
  assert.deepEqual(posts(page), []);
});

test('board client: no element of the page has an inline style and no prototype-only part exists; values go in as text', async () => {
  const html = await readFile(new URL('dashboard.html', STATIC_DIR), 'utf8');
  assert.doesNotMatch(html, /\sstyle=/);
  const scripts = await readScripts();
  for (const { file, source } of scripts) {
    assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML|setAttribute\('style'|\.style\.(?!setProperty)/, file);
  }
  const jobs = [
    job('W', 'working', { title: '<b>bold</b>' }), job('N', 'needs_human', { error: { code: 'gate_rounds', message: 'x' } }), job('R', 'ready_for_human_review'),
    job('P', 'pushed', { mr: { number: 3, state: 'open', url: 'https://github.com/acme/app/pull/3' }, mr_host: { host: 'github', reason: null } }),
  ];
  const page = await openBoard(jobs, [ticket('app/T-1', { queue_position: 1 })], { workspaces: [workspace('app'), workspace('web')], queue: QUEUE, landings: [landing('app/L-1', new Date().toISOString())] });
  groupHead(page, 'you:pushed').click();
  card(page, 'app/P').all().find((element) => element.tagName === 'A')!.click();
  assert.equal(page.$('job').hidden, true);
  assert.equal(part(card(page, 'app/W'), 'title')!.textContent, '<b>bold</b>');
  assert.ok(page.$('cols').all().every((element) => element.tagName !== 'B' || element.textContent !== 'bold'));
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
  const page = await openBoard([job('T-1', 'awaiting_review', { reviewer: 'none' })], [ticket('app/T-2', { reviewer: { status: 'none' } })], { hash: '#app/T-1' });
  page.streams.at(-1)!.emit('subscriptions', { subscriptions: [{ id: 'sub_1', input: {}, host: 'chatgpt.example', refreshBefore: '2026-11-08T09:00:00.000Z', job: null }] });
  page.streams.at(-1)!.emit('job', { ...detail(job('T-1', 'awaiting_review')), reviewer: { status: 'none' }, reviewerSetup: { guide: 'Call guide.', instruction: 'x' } });
  for (const id of ['reviewer', 'nudge-button', 'test-event-button', 'subscription-list', 'setup-guide']) {
    assert.equal(page.document.getElementById(id), null, id);
  }
  const text = [page.$('cols').textContent, page.$('job').textContent].join(' ');
  assert.doesNotMatch(text, /Reviewer|no reviewer|Nudge|test event|Subscriptions/);
});

test('board client: the page select below 1100 px opens the pages and drawers the tabs and More open, then shows the main view', async () => {
  const page = await openBoard([], []);
  const pages = page.$('page-select');
  assert.deepEqual([pages.value, (pages.children as FakeElement[]).map((option) => option.textContent)], ['board', ['Home', 'Board', 'Settings', 'Goals', 'Stats', 'Digest', 'Worklog']]);
  assert.deepEqual([page.$('open-worklog').hidden, page.$('page-worklog').hidden], [true, true]);
  pages.value = 'settings';
  pages.dispatch('change');
  assert.deepEqual([page.$('drawer').hidden, pages.value], [false, 'board']);
  assert.equal(page.$('open-new-ticket').closest('.topbar')!.tagName, 'HEADER');
});

const MERGED_TITLE = 'Marks the job merged and archives it: the worktree is removed and the Task file archived; no branch is checked or deleted. Click twice.';

test('board client: a handed-over job\'s Home card offers Merged — archive, confirmed in place: a first click arms it and posts nothing, the 4000 ms timer disarms it, two clicks post merged-archive once; the job page does not open', async () => {
  const handed = job('T-5', 'handed_over', { prepared_commit: 'a'.repeat(40), updated_at: minutesAgo(9) });
  const other = job('T-6', 'handed_over', { prepared_commit: 'b'.repeat(40) });
  const page = await openBoard([handed, other], [], { hash: '#home' });
  assert.deepEqual(labels(homeCard(page, 'app/T-5')), ['Review the MR and push', 'Create merge request…', 'Merged — archive']);
  const merged = (key: string) => button(homeCard(page, key), 'Merged — archive') ?? button(homeCard(page, key), 'Click again to archive')!;
  for (const key of ['app/T-5', 'app/T-6']) {
    const node = merged(key);
    assert.deepEqual([node.className, node.disabled, node.dataset.run, node.dataset.key, node.getAttribute('title'), node.dataset.open], ['btn small', false, 'merged-archive', key, MERGED_TITLE, undefined], key);
  }
  merged('app/T-5').click();
  await page.flush();
  assert.deepEqual([merged('app/T-5').textContent, merged('app/T-5').classList.contains('primary')], ['Click again to archive', true]);
  assert.deepEqual([posts(page).length, onJobPage(page)], [0, false]);
  assert.equal(page.tick(4000), 1);
  await page.flush();
  assert.equal(merged('app/T-5').textContent, 'Merged — archive');
  merged('app/T-5').click();
  await page.flush();
  merged('app/T-6').click();
  await page.flush();
  assert.deepEqual([merged('app/T-5').textContent, merged('app/T-6').textContent], ['Merged — archive', 'Click again to archive']);
  merged('app/T-5').click();
  await page.flush();
  merged('app/T-5').click();
  await page.flush();
  merged('app/T-5').click();
  await page.flush();
  assert.deepEqual(sent(page), [['api/jobs/app/T-5/merged-archive', '{}']]);
  assert.equal(onJobPage(page), false);
});

test('board client: on the remote port the second click of Merged — archive opens the ticket dialog first, and posts only with the ticket typed', async () => {
  const handed = job('T-5', 'handed_over', { prepared_commit: 'a'.repeat(40) });
  const page = await openBoard([handed], [], { hash: '#home', confirm: ['merged-archive'] });
  page.streams.at(-1)!.emit('jobs', { jobs: [handed], landings: [], remote: true });
  await page.flush();
  const merged = () => button(homeCard(page, 'app/T-5'), 'Merged — archive') ?? button(homeCard(page, 'app/T-5'), 'Click again to archive')!;
  merged().click();
  await page.flush();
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
  assert.deepEqual(sent(page), [['api/jobs/app/T-5/merged-archive', '{"confirm":"T-5"}']]);
});

test('board client: a Home card of fetch_failed, mr_serve_restarted or mr_failed posts Retry at once, once; after a conflict turn it opens the job instead; mr_push_failed keeps Push again', async () => {
  const fetchFailed = job('T-1', 'needs_human', { error: { code: 'fetch_failed', message: 'git fetch origin main failed.' } });
  const interrupted = job('T-2', 'needs_human', { error: { code: 'mr_interrupted', message: 'paused' } });
  const conflicted = job('T-3', 'needs_human', { error: { code: 'mr_failed', message: 'boom' }, mr_conflict_turn: true });
  const push = job('T-4', 'needs_human', { error: { code: 'mr_push_failed', message: 'offline' }, prepared_commit: 'a'.repeat(40) });
  const page = await openBoard([fetchFailed, interrupted, conflicted, push], [], { hash: '#home' });
  assert.deepEqual(labels(homeCard(page, 'app/T-1')), ['Retry']);
  assert.deepEqual(labels(homeCard(page, 'app/T-2')), ['Retry']);
  assert.deepEqual(labels(homeCard(page, 'app/T-3')), ['Tell it to go on']);
  assert.equal(button(homeCard(page, 'app/T-3'), 'Tell it to go on')!.dataset.run, undefined);
  assert.equal(labels(homeCard(page, 'app/T-4'))[0], 'Push again');
  button(homeCard(page, 'app/T-1'), 'Retry')!.click();
  await page.flush();
  assert.deepEqual(sent(page), [['api/jobs/app/T-1/retry', '{}']]);
  assert.equal(button(homeCard(page, 'app/T-1'), 'Retry')!.disabled, true);
  button(homeCard(page, 'app/T-1'), 'Retry')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  posts(page)[0]!.respond(200, { ok: true, result: { state: 'preparing_mr', iteration: 2, branch: 'T-1-x' } });
  await page.flush();
  assert.match(homeCard(page, 'app/T-1').textContent, /MR preparation runs again \(state preparing_mr\)\./);
  assert.equal(onJobPage(page), false);
});

test('board client: each Home card keeps its single primary, read from the payload: Retry on a retryable fetch_failed, Retry review on review_failed, the stop\'s button otherwise; red only for an error', async () => {
  const stop = (ticket: string, code: string, extra: Record<string, unknown> = {}) => job(ticket, 'needs_human', { error: { code, message: `The ${code} message.` }, ...extra });
  const cases: Array<[Job, string]> = [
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
  ];
  const page = await openBoard(cases.map(([row]) => row), [], { hash: '#home' });
  for (const [row, primary] of cases) {
    const shown = homeCard(page, `app/${row.ticket}`).all().filter((node) => node.tagName === 'BUTTON' && node.classList.contains('primary'));
    assert.deepEqual(shown.map((node) => node.textContent), [primary], `${row.ticket} ${row.state} ${JSON.stringify(row.error)}`);
  }
  // A Retry the server does not offer is no card's primary: the card opens the job with the stop's own button.
  const fed = stop('C-1', 'fetch_failed') as Job & { availability: Record<string, string> };
  const other = await openBoard([{ ...fed, availability: { ...fed.availability, retry: 'only after a transient MR preparation failure.' } } as Job], [], { hash: '#home' });
  assert.deepEqual(labels(homeCard(other, 'app/C-1')), ['Tell it to go on']);
  assert.deepEqual([button(homeCard(other, 'app/C-1'), 'Tell it to go on')!.dataset.run, button(homeCard(other, 'app/C-1'), 'Tell it to go on')!.dataset.open], [undefined, 'app/C-1']);
  // The card's kind is the payload's stop_kind.
  const kinds = await openBoard([{ ...stop('D-1', 'gate_rounds'), stop_kind: 'error' } as Job, stop('D-2', 'gate_rounds'), stop('D-3', 'mr_failed')], [], { hash: '#home' });
  assert.deepEqual(['app/D-1', 'app/D-2', 'app/D-3'].map((key) => part(homeCard(kinds, key), 'hm-say')!.className), ['hm-say err', 'hm-say ask', 'hm-say err']);
  const board = await openBoard([{ ...stop('D-1', 'gate_rounds'), stop_kind: 'error' } as Job, stop('D-2', 'gate_rounds')], []);
  assert.deepEqual(['app/D-1', 'app/D-2'].map((key) => part(card(board, key), 'say')!.className), ['say err', 'say ask']);
});

// The Coordinator feed (coordinator.js) in the home: the board with api/coordinator answered by the
// test's current state, and the stream's opening events.
async function openCoordinator(answer: () => unknown, hash = '#home', globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [], landings: [] } : path === 'api/coordinator' ? answer() : undefined), undefined, globals);
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [], landings: [] });
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  stream.emit('tickets', { tickets: [], archived: [] });
  await page.flush();
  return page;
}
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

test('board client: the Coordinator feed reads api/coordinator on each coordinator event (no timer); empty, status only, questions and the link; muted after two hours; every text as text', async () => {
  const EMPTY = { version: 1, status: null, questions: [], link: null, next_question: 1 };
  let shown: unknown = EMPTY;
  const page = await openCoordinator(() => shown);
  const coord = page.$('coord');
  const reads = (): number => page.requests.filter((request) => request.path === 'api/coordinator').length;
  const changed = async (state: unknown): Promise<void> => {
    shown = state;
    await coordChanged(page);
  };
  const timers = page.timers.length;
  assert.deepEqual([coord.hidden, reads()], [true, 0]);
  await changed(EMPTY);
  assert.deepEqual([coord.hidden, reads(), coord.textContent, coord.classList.contains('asks')], [false, 1, 'The coordinator has not reported (sf coordinator)', false]);
  assert.ok(part(coord, 'coord-none')!.classList.contains('muted'));
  await changed({ ...EMPTY, status: { text: 'Planning SF-210', at: minutesAgo(3) } });
  assert.equal(reads(), 2);
  assert.equal(part(coord, 'coord-status')!.textContent, 'Planning SF-210');
  assert.equal(part(coord, 'coord-status')!.classList.contains('muted'), false);
  assert.equal(part(coord, 'coord-age')!.textContent, '3 min ago');
  assert.deepEqual([part(coord, 'coord-qs'), coord.all().filter((element) => element.tagName === 'A').length, coord.classList.contains('asks')], [undefined, 0, false]);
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
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  await changed({ ...EMPTY, status: { text: 'Idle', at: old } });
  assert.equal(part(coord, 'coord-status')!.classList.contains('muted'), true);
  const age = part(coord, 'coord-age')!;
  assert.match(age.textContent, /^quiet since (\d\d:\d\d|\d{4}-\d\d-\d\d \d\d:\d\d)$/);
  assert.equal(age.all().find((element) => element.tagName === 'TIME')?.getAttribute('datetime'), old);
  for (const link of ['https://claude.ai.evil.com/x', 'javascript:alert(1)', 'http://claude.ai/x', 'https://user@claude.ai/x', 'https://evil.com/']) {
    await changed({ ...EMPTY, status: { text: 'x', at: minutesAgo(1) }, link });
    assert.equal(coord.all().filter((element) => element.tagName === 'A').length, 0, link);
  }
  // A render of the main views renders the feed again; no timer of its own.
  await changed({ ...EMPTY, status: { text: 'Planning', at: minutesAgo(5) } });
  const before = part(coord, 'coord-status');
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  await page.flush();
  assert.notEqual(part(coord, 'coord-status'), before);
  assert.equal(part(coord, 'coord-status')!.textContent, 'Planning');
  assert.equal(page.timers.length, timers);
});

test('board client: the Coordinator feed shows the status as paragraphs and lists, every text as text; a long one folds behind Show all, kept across a redraw and a switch to the board and back; a short one has no toggle', async () => {
  let shown: unknown = coordStatus('Waiting.\nTwo run.\n\n- SF-1 queued\n- SF-2 runs\n  on iteration 2\n\nThen <b>x</b>.');
  const page = await openCoordinator(() => shown);
  await coordChanged(page);
  const coord = page.$('coord');
  assert.deepEqual((coord.children as FakeElement[]).map((child) => [child.tagName, child.className]), [['H2', 'coord-title'], ['DIV', 'coord-box']]);
  assert.deepEqual((part(coord, 'coord-box')!.children as FakeElement[]).map((child) => child.className), ['coord-status', 'linkish coord-more', 'coord-foot']);
  assert.deepEqual(coordBlocksShown(page), [['P', 'Waiting.\nTwo run.']]);
  assert.deepEqual([coordMore(page)!.textContent, coordMore(page)!.getAttribute('aria-expanded'), coordMore(page)!.getAttribute('aria-controls')], ['Show all', 'false', 'coord-text']);
  coordMore(page)!.click();
  await page.flush();
  const whole: Array<[string, ...string[]]> = [['P', 'Waiting.\nTwo run.'], ['UL', 'SF-1 queued', 'SF-2 runs on iteration 2'], ['P', 'Then <b>x</b>.']];
  assert.deepEqual(coordBlocksShown(page), whole);
  assert.deepEqual([coordMore(page)!.textContent, coordMore(page)!.getAttribute('aria-expanded'), page.document.activeElement], ['Show less', 'true', coordMore(page)]);
  // The feed lives in the home: the board hides it with the home, and keeps the choice.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  await page.flush();
  page.$('open-board').click();
  await page.flush();
  assert.deepEqual([coord.parentNode!.id, page.$('home').hidden], ['home', true]);
  page.$('open-home').click();
  await page.flush();
  assert.deepEqual([coord.parentNode!.id, coordBlocksShown(page), coordMore(page)!.textContent], ['home', whole, 'Show less']);
  coordMore(page)!.click();
  await page.flush();
  assert.deepEqual([coordBlocksShown(page), coordMore(page)!.getAttribute('aria-expanded')], [[['P', 'Waiting.\nTwo run.']], 'false']);
  shown = coordStatus('Planning the next slice.');
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)], [[['P', 'Planning the next slice.']], null]);
});

test('board client: a long Coordinator status previews at most 3 lines of its first block and at most 200 characters, cut at a space and ended with "…"', async () => {
  let shown: unknown = coordStatus('- one\n- two\n- three\n- four\n- five');
  const page = await openCoordinator(() => shown);
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)?.textContent], [[['UL', 'one', 'two', 'three']], 'Show all']);
  shown = coordStatus('- one\n- two\n- three');
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)], [[['UL', 'one', 'two', 'three']], null]);
  const paragraph = `${'abcdefgh '.repeat(33)}abc`;
  assert.equal(paragraph.length, 300);
  shown = coordStatus(paragraph);
  await coordChanged(page);
  const [tag, preview = ''] = coordBlocksShown(page)[0] ?? [''];
  assert.deepEqual([tag, preview.length <= 201, preview.endsWith('…'), paragraph.startsWith(preview.slice(0, -1)), paragraph[preview.length - 1], coordMore(page)?.textContent], ['P', true, true, true, ' ', 'Show all']);
  shown = coordStatus('x'.repeat(300));
  await coordChanged(page);
  assert.deepEqual(coordBlocksShown(page), [['P', `${'x'.repeat(200)}…`]]);
  shown = coordStatus(` ${'x'.repeat(300)}`);
  await coordChanged(page);
  assert.deepEqual([coordBlocksShown(page), coordMore(page)?.textContent], [[['P', '…']], 'Show all']);
  shown = coordStatus(`${'a '.repeat(60)}\n${'b '.repeat(60)}`);
  await coordChanged(page);
  const [, lines = ''] = coordBlocksShown(page)[0] ?? [''];
  assert.deepEqual([lines.split('\n').length, lines.endsWith('b…'), [...lines].length <= 201], [2, true, true]);
});

test('board client: a ticket key in the Coordinator status links to its ticket page or its job page, its title beside its first mention and as the tooltip; an ambiguous or unknown key stays text', async () => {
  const page = await openCoordinator(() => coordStatus('Next SF-211. SF-208 runs; SF-211 again, web/SF-300 and SF-300 and SF-999.'));
  const stream = page.streams.at(-1)!;
  stream.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
  stream.emit('jobs', { jobs: [job('SF-208', 'working')], landings: [] });
  stream.emit('tickets', ticketsEvent([ticket('app/SF-211'), ticket('app/SF-300'), ticket('web/SF-300')]));
  await coordChanged(page);
  const text = page.$('coord-text');
  assert.deepEqual(coordBlocksShown(page), [['P', 'Next SF-211 (Ticket SF-211). SF-208 (Title of SF-208) runs; SF-211 again, web/SF-300 (Ticket SF-300) and SF-300 and SF-999.']]);
  assert.deepEqual(text.all().filter((element) => element.tagName === 'A').map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('title'), link.getAttribute('data-coord-focus'), link.getAttribute('target')]), [
    ['SF-211', '#app/SF-211/ticket', 'Ticket SF-211', 't0', null], ['SF-208', '#app/SF-208', 'Title of SF-208', 't1', null],
    ['SF-211', '#app/SF-211/ticket', 'Ticket SF-211', 't2', null], ['web/SF-300', '#web/SF-300/ticket', 'Ticket SF-300', 't3', null],
  ]);
  assert.deepEqual(text.all().filter((element) => element.classList.contains('coord-ttl')).map((title) => title.textContent), [' (Ticket SF-211)', ' (Title of SF-208)', ' (Ticket SF-300)']);
});

test('board client: the focus on the Coordinator feed\'s toggle or on a ticket link stays there across a render', async () => {
  const jobs = [job('SF-208', 'working')];
  const page = await openCoordinator(() => coordStatus('SF-208 runs.\n\n- next'));
  const stream = page.streams.at(-1)!;
  stream.emit('jobs', { jobs, landings: [] });
  await coordChanged(page);
  const before = coordMore(page)!;
  before.focus();
  stream.emit('jobs', { jobs, landings: [] });
  await page.flush();
  assert.notEqual(coordMore(page), before);
  assert.equal(page.document.activeElement, coordMore(page));
  const link = page.$('coord').querySelector('[data-coord-focus="t0"]')!;
  link.focus();
  stream.emit('jobs', { jobs, landings: [] });
  await page.flush();
  const now = page.$('coord').querySelector('[data-coord-focus="t0"]')!;
  assert.deepEqual([now === link, page.document.activeElement === now, now.textContent], [false, true, 'SF-208']);
});

test('board client: the Coordinator feed is one element in the home, under Needs you; the board hides it with the home; switching reads api/coordinator no more', async () => {
  const page = await openCoordinator(() => ({ version: 1, status: { text: 'Planning', at: minutesAgo(1) }, questions: [], link: null, next_question: 1 }));
  const coord = page.$('coord');
  const reads = (): number => page.requests.filter((request) => request.path === 'api/coordinator').length;
  const place = (): Array<string | undefined> => {
    const siblings = coord.parentNode!.children as FakeElement[];
    return [coord.parentNode!.id, siblings[siblings.indexOf(coord) - 1]?.id];
  };
  await coordChanged(page);
  assert.deepEqual([coord.hidden, place(), part(coord, 'coord-status')!.textContent, reads()], [false, ['home', 'home-needs'], 'Planning', 1]);
  page.$('open-board').click();
  assert.deepEqual([page.$('home').hidden, place(), page.document.querySelectorAll('#coord').length, reads()], [true, ['home', 'home-needs'], 1, 1]);
  page.$('open-home').click();
  assert.deepEqual([page.$('home').hidden, place(), reads()], [false, ['home', 'home-needs'], 1]);
});

test('board client: the Home tab, the page select and #home at load show the home under the top bar; the Board tab the columns; #board at load the board; Escape stays on the home', async () => {
  const page = await openBoard([job('T-1', 'needs_human')], []);
  const pages = page.$('page-select');
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [BOARD_SHOWN, '', ['open-board'], 'board']);
  page.$('open-home').click();
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [HOME_SHOWN, '#home', ['open-home'], 'home']);
  page.key('Escape');
  assert.deepEqual([views(page), page.location.hash], [HOME_SHOWN, '#home']);
  page.$('open-board').click();
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [BOARD_SHOWN, '#', ['open-board'], 'board']);
  pages.value = 'home';
  pages.dispatch('change');
  assert.deepEqual([views(page), page.location.hash, currentTabs(page), pages.value], [HOME_SHOWN, '#home', ['open-home'], 'home']);
  pages.value = 'settings';
  pages.dispatch('change');
  assert.deepEqual([page.$('drawer').hidden, views(page), pages.value], [false, HOME_SHOWN, 'home']);
  const home = await openBoard([job('T-1', 'needs_human')], [], { hash: '#home' });
  assert.deepEqual([views(home), home.location.hash, currentTabs(home), home.$('page-select').value, homeCards(home).map(keyOfCard)], [HOME_SHOWN, '#home', ['open-home'], 'home', ['app/T-1']]);
  const board = await openBoard([job('T-1', 'needs_human')], [], { hash: '#board' });
  assert.deepEqual([views(board), currentTabs(board)], [BOARD_SHOWN, ['open-board']]);
});

test('board client: the home\'s Needs you lists the waiting jobs of the workspaces the filter shows, the oldest wait first (a tie by key), with their count; none says so', async () => {
  const jobs = [
    job('N', 'needs_human', { updated_at: minutesAgo(30), error: { code: 'max_turns', message: 'x' } }),
    job('R', 'ready_for_human_review', { updated_at: minutesAgo(90) }),
    { ...job('H', 'handed_over', { updated_at: minutesAgo(10), prepared_commit: 'a'.repeat(40) }), workspace: 'web' },
    job('P', 'paused', { updated_at: minutesAgo(5) }),
    job('W', 'working', { updated_at: minutesAgo(120) }),
    job('D', 'pushed', { updated_at: minutesAgo(200) }),
    job('G', 'ready_for_human_review', { updated_at: minutesAgo(100), landing: 'merging' }),
  ];
  const page = await openBoard(jobs, [], { workspaces: [workspace('app'), workspace('web')], hash: '#home' });
  const count = (): string => page.$('home-needs-count').textContent;
  // The paused job stays on Home's list with its Resume; Home's tab and the title count the three
  // waiting states only.
  assert.deepEqual([homeCards(page).map(keyOfCard), count(), page.$('home-count').textContent, page.document.title], [['app/R', 'app/N', 'web/H', 'app/P'], '4', '3', '(3) Software Factory']);
  assert.deepEqual(buttons(homeCard(page, 'app/P')).map((element) => [element.textContent, element.dataset.run]), [['Resume', 'resume']]);
  choose(page, 'web');
  assert.deepEqual([homeCards(page).map(keyOfCard), count(), page.$('home-count').textContent], [['web/H'], '1', '3']);
  choose(page, '');
  const at = minutesAgo(20);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('B', 'needs_human', { updated_at: at }), job('A', 'needs_human', { updated_at: at })], landings: [] });
  assert.deepEqual(homeCards(page).map(keyOfCard), ['app/A', 'app/B']);
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  assert.deepEqual([page.$('home-needs-list').children.map((child) => [(child as FakeElement).className, child.textContent]), count()], [[['empty', 'Nothing waits for you.']], '0']);
});

test('board client: a home card: the key, the chip, the code, the age, the title, the job page\'s sentence, its note and Your turn\'s buttons through the one listener; a click opens the job', async () => {
  const gate = job('G', 'needs_human', { updated_at: minutesAgo(30), error: { code: 'gate_rounds', message: 'x' }, gate_fixes: 2, stop: { items: [{}, {}], saves_lines: null } });
  const failed = job('F', 'needs_human', { updated_at: minutesAgo(25), error: { code: 'review_failed', message: 'overloaded' } });
  const ready = job('R', 'ready_for_human_review', { updated_at: minutesAgo(20), handoff_skipped: { message: 'The checkout has changes.' } });
  const evil = job('X', 'needs_human', { updated_at: minutesAgo(10), title: '<script>alert(1)</script>', error: { code: 'max_turns', message: 'x' } });
  const page = await openBoard([gate, failed, ready, evil], [], { hash: '#home' });
  const say = (key: string): string[] => {
    const line = part(homeCard(page, key), 'hm-say')!;
    return [line.className, line.textContent];
  };
  const g = homeCard(page, 'app/G');
  assert.deepEqual([g.dataset.open, g.getAttribute('tabindex'), g.classList.contains('card')], ['app/G', '0', true]);
  const row = part(g, 'row1')!;
  assert.deepEqual(row.children.map((child) => [(child as FakeElement).className.split(' ')[0], child.textContent]), [['key', 'G'], ['wschip', 'app'], ['tag', 'gate_rounds'], ['hm-age', '30 min ago']]);
  assert.equal(part(g, 'title')!.textContent, 'Title of G');
  assert.deepEqual(say('app/G'), ['hm-say ask', 'Codex kept asking for fixes that did not bring the open findings down. Tell it to go on (a new count), accept the change without its 2 open findings, or tell the Implementer what to fix.']);
  assert.deepEqual(buttons(g).filter((element) => element.classList.contains('primary')).map((element) => element.textContent), ['Decide 2 findings']);
  assert.equal(say('app/F')[0], 'hm-say err');
  button(homeCard(page, 'app/F'), 'Retry review')!.click();
  await page.flush();
  assert.deepEqual([sent(page), onJobPage(page), page.location.hash], [[['api/jobs/app/F/review', '{}']], false, '#home']);
  button(homeCard(page, 'app/F'), 'Retry review')!.click();
  await page.flush();
  assert.equal(posts(page).length, 1);
  assert.deepEqual(say('app/R'), ['hm-say ready', 'Reviews are clean and the MR text is written. Push when you are happy.']);
  assert.deepEqual(labels(homeCard(page, 'app/R')), ['Review the MR and push', 'Create merge request…']);
  assert.deepEqual(part(homeCard(page, 'app/R'), 'note')!.textContent, 'Not handed over to your checkout: The checkout has changes.');
  assert.equal(part(homeCard(page, 'app/X'), 'title')!.textContent, '<script>alert(1)</script>');
  assert.ok(page.$('home').all().every((element) => element.tagName !== 'SCRIPT'));
  homeCard(page, 'app/G').click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrStream').hidden], [true, '#app/G', false]);
  (page.$('jhead').children[0] as FakeElement).click();
  assert.deepEqual([views(page), page.location.hash, page.document.activeElement], [BOARD_SHOWN, '#', card(page, 'app/G')]);
});

test('board client: on the home j and k move between its cards, a redraw keeps the focus, Enter opens the focused one', async () => {
  const jobs = [job('A', 'needs_human', { updated_at: minutesAgo(30) }), job('B', 'ready_for_human_review', { updated_at: minutesAgo(10) }), job('W', 'working')];
  const page = await openBoard(jobs, [ticket('app/Q')], { hash: '#home' });
  page.key('j');
  assert.equal(page.document.activeElement, homeCard(page, 'app/A'));
  page.key('j');
  page.key('j');
  assert.equal(page.document.activeElement, homeCard(page, 'app/B'));
  page.streams.at(-1)!.emit('jobs', { jobs, landings: [] });
  assert.equal(page.document.activeElement, homeCard(page, 'app/B'));
  page.key('k');
  assert.equal(page.document.activeElement, homeCard(page, 'app/A'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/A']);
  page.location.hash = '#home';
  page.window.dispatch('hashchange');
  await page.flush();
  assert.deepEqual([views(page), page.document.activeElement], [HOME_SHOWN, homeCard(page, 'app/A')]);
});

test('board client: a ticket Create & plan made while the home is shown opens its page once listed', async () => {
  const page = await openBoard([], [], { hash: '#home' });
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
  page.streams.at(-1)!.emit('tickets', ticketsEvent([ticket('app/N-1')]));
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('ticket').hidden], ['#app/N-1/ticket', false]);
});
