// Behaviour of the board (web/board.ts, board-cards.ts, coordinator.ts, zen.ts and the run queue of
// header.ts), run under node:vm against the fake page of test/support/fake-dom.ts: the four columns
// (Waiting, Working, Needs you, Landed today) and where every job state and planned ticket goes, one
// card per ticket, the folded groups, the global count of what needs the user (Needs you's header,
// the page title, the bar's badge), the Working and Needs you cards with their one button, the plans
// whose planner waits, the coordinator's questions, the stops a connected coordinator owns in an
// auto_land workspace and the user-only ones it does not, the age cutoffs, the registry's minute read,
// Waiting's groups (Next, After other tickets land with Show N more, Not in the queue, Drafts), a
// queued row's expansion with Start now… and Remove from queue… and their confirmations, no Start
// anyway, drag and drop and Alt+Up / Alt+Down with the global positions under a filter or a search,
// the run queue in Waiting's header (the stepper, Hold / Release, the manual and the usage limit
// holds, the rules), Landed today with the landings, Zen's lamps, the search with the older
// landings and the archive, the board's hash, the 60 s and 15 s reads of api/jobs and the
// midnight redraw; also the toast, the dependency chips, the chain lines, the workspace chips, the
// job page reached from the board and its keys, and the page select. Script checks, not browser
// acceptance.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { answerNext, type RowEnd, waitingStop } from '../src/execution/reader-fix.js';
import { ownStepFailed } from '../src/own-step-result.js';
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
  workspaces?: Array<ReturnType<typeof workspace> & { auto_land?: true }>;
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
  // Names added to the page's context (a matchMedia, a Date, a setInterval).
  globals?: Record<string, unknown>;
  // The answers of other reads by path (api/coordinator, api/workspaces), read at each request.
  answers?: Record<string, () => unknown>;
}

// The coordinator's state as api/coordinator answers it: no status, no question, no link by default.
const coordinatorState = (extra: Record<string, unknown> = {}) => ({ status: null, questions: [], link: null, status_requested_at: null, ...extra });

// The board loaded, connected and fed with the jobs, the workspaces and the tickets.
async function openBoard(jobs: Job[], tickets: Ticket[], options: BoardOptions = {}): Promise<Page> {
  const landings = options.landings ?? [];
  const page = await loadPage(STATIC_DIR, (path) => {
    const answer = options.answers?.[path];
    if (answer !== undefined) {
      return answer();
    }
    if (path === 'api/jobs') {
      return options.read === undefined ? { jobs, landings } : options.read();
    }
    if (path === 'api/coordinator') {
      return coordinatorState();
    }
    const match = /^api\/jobs\/([^/]+)\/([^/]+)$/.exec(path);
    const found = match ? jobs.find((row) => row.ticket === match[2]) : undefined;
    return found ? { ...detail(found), ...(options.confirm !== undefined ? { confirm_actions: options.confirm } : {}) } : undefined;
  }, options.clipboard, options.globals ?? {});
  page.location.hash = options.hash ?? '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  // The server sends it on every connection.
  stream.emit('coordinator', {});
  stream.emit('jobs', { jobs, landings });
  stream.emit('workspaces', { workspaces: options.workspaces ?? [workspace('app')] });
  stream.emit('tickets', ticketsEvent(tickets, options));
  await page.flush();
  return page;
}

const ticketsEvent = (tickets: Ticket[], options: BoardOptions = {}) => ({
  tickets, archived: options.archived ?? [], queue: options.queue ?? null, chains: options.chains ?? [], job_lands_after: options.jobLandsAfter ?? [],
});

// A ticket's place: its card, or its row in a card that several tickets share.
const isCard = (child: unknown): child is FakeElement => {
  const list = (child as FakeElement).classList;
  return list?.contains('member') === true || (list?.contains('card') === true && !list.contains('shared'));
};
const sharedCards = (page: Page): FakeElement[] => page.$('list-you').querySelectorAll('.card.shared');
const cards = (page: Page, column: Column): FakeElement[] => page.$(`list-${column}`).all().filter(isCard);
const keyOfCard = (item: FakeElement): string => item.dataset.key!;
const keys = (page: Page, column: Column): string[] => cards(page, column).map(keyOfCard);
const card = (page: Page, key: string): FakeElement => page.$('cols').all().filter(isCard).find((item) => keyOfCard(item) === key)!;
const buttons = (item: FakeElement): FakeElement[] => item.all().filter((element) => element.tagName === 'BUTTON');
const button = (item: FakeElement, label: string): FakeElement | undefined => buttons(item).find((element) => element.textContent === label);
// A card's action buttons (its dependency chips are buttons too).
const actions = (item: FakeElement): string[] => buttons(item).filter((element) => element.classList.contains('btn')).map((element) => element.textContent);
const part = (item: FakeElement, className: string): FakeElement | undefined => item.all().find((element) => element.classList.contains(className));
// The ticket number of a queued row, a link to its plan; undefined where it is plain text.
const planLink = (page: Page, key: string): FakeElement | undefined => card(page, key).all().find((element) => element.tagName === 'A' && element.classList.contains('key'));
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

// The tabs marked as the page shown.
const currentTabs = (page: Page): string[] => ['open-board', 'open-settings'].filter((id) => page.$(id).getAttribute('aria-current') === 'page');
// The keys of a group's cards in their order ("you:decide"), null without the group.
const groupKeys = (page: Page, id: string): string[] | null => {
  const [column, name] = id.split(':') as [Column, string];
  const group = (page.$(`list-${column}`).children as FakeElement[]).find((child) => child.classList.contains(`grp-${name}`));
  return group === undefined ? null : group.all().filter(isCard).map(keyOfCard);
};
// The four open groups of Needs you.
const YOU = ['you:answer', 'you:decide', 'you:review', 'you:checkout'];
const waits = (page: Page): Array<string[] | null> => YOU.map((id) => groupKeys(page, id));
// Needs you's heading, the bar's badge (null while hidden) and the browser's tab.
const youCounts = (page: Page): [string, string | null, string] => [page.$('count-you').textContent, page.$('board-count').hidden ? null : page.$('board-count').textContent, page.document.title];
// The small lines of a card.
const metas = (item: FakeElement): string[] => item.all().filter((element) => element.classList.contains('meta')).map((element) => element.textContent);
// The rows of a shared card: the ticket, its title and its facts.
const membersShown = (item: FakeElement): string[][] => item.querySelectorAll('.member').map((row) => ['key', 'name', 'facts'].map((name) => part(row, name)!.textContent));
// The facts beside the reason of a card of Needs you, undefined without any.
const facts = (item: FakeElement): string | undefined => part(item, 'facts')?.textContent;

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

test('board client: the four columns place every state, one card per ticket; Needs you, the title and the bar\'s badge count what waits for the user in every workspace, whatever the filter and the search, and the heading says how many of them show', async () => {
  const jobs = [
    job('S-1', 'starting'), job('W-1', 'working'), job('A-1', 'awaiting_review'), job('P-1', 'preparing_mr'), parkedJob('L-1'),
    job('G-1', 'ready_for_human_review', { landing: 'merging' }),
    job('Z-1', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(5) } }),
    job('N-1', 'needs_human', { error: { code: 'max_turns', message: 'x' } }),
    job('R-1', 'ready_for_human_review'),
    job('H-1', 'handed_over', { prepared_commit: 'a'.repeat(40) }),
    job('F-1', 'failed', { error: { code: 'boom', message: 'it broke' } }),
    job('X-1', 'aborted', { updated_at: minutesAgo(8 * 24 * 60) }),
    // Failed or aborted a minute ago, and its ticket queued again: the queued row stands for it.
    job('F-2', 'failed'), job('X-2', 'aborted'),
    job('U-1', 'pushed', { merged: false }),
    job('M-1', 'pushed', { merged: true, updated_at: minutesAgo(1), mr: { number: 1, state: 'merged', url: 'https://github.com/acme/app/pull/1', merged_at: minutesAgo(2) } }),
    { ...job('N-2', 'needs_human', { error: { code: 'max_turns', message: 'x' } }), workspace: 'web' },
  ];
  const tickets = [
    ticket('app/F-2', { job: 'failed', queue_position: 1 }),
    ticket('app/Q-1', { queue_position: 2 }), ticket('app/X-2', { job: 'aborted', queue_position: 4 }),
    // A plan whose planner waits: Needs you once, not also Waiting.
    ticket('app/PL-1', { planner_waiting_since: minutesAgo(8), queue_position: 3 }),
    ticket('app/T-1'), ticket('app/D-1', { draft: true }),
    // The failed job's card shows the unqueued ticket; W-1 runs again since the tickets were read.
    ticket('app/F-1', { job: 'failed' }), ticket('app/W-1', { job: 'failed' }),
  ];
  const page = await openBoard(jobs, tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE });
  assert.deepEqual(COLUMNS.map((column) => groups(page, column)), [
    ['Next 3', 'Not in the queue 1 (folded)', 'Drafts 1 (folded)'],
    ['-', 'Paused 1 (folded)'],
    ['Answer 1', 'Decide 2', 'Review 1', 'In your checkout 1', 'Stopped, restart or archive 2 (folded)', 'Pushed, waits for the merge 1 (folded)'],
    ['-'],
  ]);
  assert.deepEqual(keys(page, 'waiting'), ['app/F-2', 'app/Q-1', 'app/X-2']);
  assert.deepEqual(keys(page, 'working').sort(), ['app/A-1', 'app/G-1', 'app/L-1', 'app/P-1', 'app/S-1', 'app/W-1']);
  assert.deepEqual(waits(page), [['app/PL-1'], ['app/N-1', 'web/N-2'], ['app/R-1'], ['app/H-1']]);
  assert.deepEqual(keys(page, 'landed'), ['app/M-1']);
  // Waiting counts without the draft; Needs you counts the three waiting states and the waiting plan, not
  // the landing job, Stopped or Pushed.
  assert.deepEqual(COLUMNS.map((column) => page.$(`count-${column}`).textContent), ['4', '7', '5', '1']);
  assert.deepEqual(youCounts(page), ['5', '5', '(5) Board · Software Factory']);
  // The step of each Working card.
  for (const [key, step] of [['app/S-1', 'Starting'], ['app/W-1', 'Working'], ['app/A-1', 'In review'], ['app/P-1', 'Writing the MR'], ['app/L-1', 'Waiting for limits'], ['app/G-1', 'Landing']] as const) {
    assert.equal(part(card(page, key), 'step')!.children[0]!.textContent, step, key);
  }
  // The folded groups open on their heading; every ticket has one card, and no card more than one button.
  for (const id of ['waiting:unqueued', 'waiting:drafts', 'working:paused', 'you:stopped', 'you:pushed']) {
    groupHead(page, id).click();
    assert.equal(groupHead(page, id).getAttribute('aria-expanded'), 'true', id);
  }
  assert.equal(page.document.activeElement, groupHead(page, 'you:pushed'));
  assert.deepEqual(keys(page, 'waiting'), ['app/F-2', 'app/Q-1', 'app/X-2', 'app/T-1', 'app/D-1']);
  assert.equal(part(card(page, 'app/Z-1'), 'step')!.children[0]!.textContent, 'Paused');
  assert.deepEqual(keys(page, 'you').slice(-3).sort(), ['app/F-1', 'app/U-1', 'app/X-1']);
  const all = COLUMNS.flatMap((column) => keys(page, column));
  assert.deepEqual([all.length, new Set(all).size], [21, 21]);
  // A job card opens the job's Stream and holds at most one button.
  for (const item of page.$('cols').all().filter((element) => isCard(element) && element.dataset.open !== undefined)) {
    assert.deepEqual([item.dataset.open, actions(item).length <= 1], [keyOfCard(item), true], keyOfCard(item));
  }
  // The filter and the search hide cards, not the count of what needs the user.
  choose(page, 'web');
  assert.deepEqual([keys(page, 'you'), keys(page, 'working'), youCounts(page)], [['web/N-2'], [], ['1 of 5', '5', '(5) Board · Software Factory']]);
  choose(page, 'app');
  assert.deepEqual([youCounts(page), page.$('count-working').textContent], [['4 of 5', '5', '(5) Board · Software Factory'], '7']);
  search(page, '-1');
  assert.deepEqual(waits(page), [['app/PL-1'], ['app/N-1'], ['app/R-1'], ['app/H-1']]);
  choose(page, '');
  search(page, 'r-1');
  assert.deepEqual([waits(page), youCounts(page)], [[null, null, ['app/R-1'], null], ['1 of 5', '5', '(5) Board · Software Factory']]);
  search(page, 'nothing matches');
  assert.deepEqual(COLUMNS.map((column) => keys(page, column).length), [0, 0, 0, 0]);
  assert.deepEqual([youCounts(page), page.$('count-waiting').textContent, page.$('col-waiting').classList.contains('empty')], [['0 of 5', '5', '(5) Board · Software Factory'], '0', true]);
  // Needs you keeps its count when its cards are hidden: it does not shrink.
  assert.equal(page.$('col-you').classList.contains('empty'), false);
  search(page, '');
  // Nothing at all: each column shrinks to its name and 0; the title and the badge lose theirs.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  page.streams.at(-1)!.emit('tickets', ticketsEvent([], { queue: QUEUE }));
  assert.deepEqual(COLUMNS.map((column) => [page.$(`count-${column}`).textContent, page.$(`col-${column}`).classList.contains('empty')]), [['0', true], ['0', true], ['0', true], ['0', true]]);
  assert.deepEqual(youCounts(page), ['0', null, 'Board · Software Factory']);
});

test('board client: a job at a workflow step before the first change works or is paused by the step, and its stop opens the job; a completed workflow waits for its archive in a folded group that no count has, and gives way to its ticket while that is queued', async () => {
  const early = { iteration: 0, early_step: true };
  const note = 'The worktree /wt/C-1 stays: it has local files or changes.';
  const jobs = [
    job('W-1', 'working'), job('W-2', 'running_step', { ...early, cost_usd: 0.5 }),
    job('P-1', 'paused', { ...early, cost_usd: 0.75, paused: { from: 'running_step', step: 'workflow_step', at: minutesAgo(5) } }),
    job('X-1', 'failed'), job('U-1', 'pushed'), job('C-1', 'completed', { iteration: 0, completion_note: note, own_workflow: { result: 'Compared both files.\n\nThe <b>second</b> greeting is warmer.\n  \n' } }),
    job('C-2', 'completed', { iteration: 0, own_workflow: { result: null } }),
  ];
  const said = 'The <b>second</b> greeting is warmer.';
  const page = await openBoard(jobs, [ticket('app/C-1', { job: 'completed' })], { queue: QUEUE });
  // The running step: among the running jobs, the factory at work, its cost so far.
  assert.deepEqual(keys(page, 'working').sort(), ['app/W-1', 'app/W-2']);
  const running = card(page, 'app/W-2');
  assert.deepEqual(['step', 'now', 'money'].map((name) => part(running, name)!.textContent), ['Running a workflow step', 'Factory running a workflow step', '$0.50 so far']);
  assert.equal(part(running, 'factory')!.textContent, 'Factory');
  groupHead(page, 'working:paused').click();
  assert.equal(part(card(page, 'app/P-1'), 'meta')!.textContent, 'Paused by you during a workflow step');
  // The completed ones: their group after the stopped jobs, folded, with its number, which no other count has.
  assert.deepEqual(groups(page, 'you'), ['Stopped, restart or archive 1 (folded)', 'Results to read 2 (folded)', 'Pushed, waits for the merge 1 (folded)']);
  assert.deepEqual([page.$('count-you').textContent, page.document.title, keys(page, 'you'), keys(page, 'landed')], ['0', 'Board · Software Factory', [], []]);
  groupHead(page, 'you:completed').click();
  assert.deepEqual(keys(page, 'you').sort(), ['app/C-1', 'app/C-2']);
  assert.deepEqual(['app/C-1', 'app/C-2'].map((key) => [part(card(page, key), 'say')!.textContent, part(card(page, key), 'note')?.textContent, actions(card(page, key))]), [
    [said, note, ['Results']], ['Results', undefined, ['Results']],
  ]);
  // The last line that is not blank stands as text, on one line of the card.
  assert.deepEqual(['app/C-1', 'app/C-2'].map((key) => part(card(page, key), 'say')!.classList.contains('result')), [true, false]);
  // Its button opens the Stream; the page has no message box, and Archive is the job's only action.
  button(card(page, 'app/C-1'), 'Results')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(jobs[5]!));
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrStream').hidden, page.$('msg').hidden], [true, '#app/C-1', false, true]);
  assert.deepEqual([page.$('acts').querySelectorAll('button').map((item) => item.textContent), page.$('jhead').querySelectorAll('[role="menuitem"]').map((item) => item.textContent)], [['Archive…'], ['Archive…']]);
  page.$('jhead').querySelector('[data-back]')!.click();
  // Queued again: the ticket stands in Waiting with its page, and the card is gone.
  const tickets = (extra: Record<string, unknown>): void => page.streams.at(-1)!.emit('tickets', ticketsEvent([ticket('app/C-1', { job: 'completed', ...extra })], { queue: QUEUE }));
  tickets({ queue_position: 1 });
  assert.deepEqual([keys(page, 'waiting'), keys(page, 'you'), groups(page, 'you')[1]], [['app/C-1'], ['app/C-2'], 'Results to read 1']);
  assert.equal(planLink(page, 'app/C-1')!.getAttribute('href'), '#app/C-1/ticket');
  // Its planner waits for an answer: the plan stands in Needs you and counts there.
  tickets({ queue_position: 1, planner_waiting_since: minutesAgo(8) });
  assert.deepEqual([keys(page, 'waiting'), keys(page, 'you'), page.$('count-you').textContent], [[], ['app/C-1', 'app/C-2'], '1']);
  assert.equal(part(card(page, 'app/C-1'), 'say')!.textContent, 'The planner asks');
  // Out of the queue the card is back.
  tickets({});
  assert.deepEqual([keys(page, 'waiting'), keys(page, 'you').sort(), part(card(page, 'app/C-1'), 'say')!.textContent, page.$('count-you').textContent], [[], ['app/C-1', 'app/C-2'], said, '0']);

  // A stop before the first change opens the job's page like every other one: that page has its choices.
  const cap = { code: 'workflow_edge_cap', message: 'Workflow edge repeat reached limit 1.' };
  const stopped = [
    job('E-1', 'needs_human', { ...early, error: { code: 'own_step_failed', message: 'The step read failed.' } }), job('E-2', 'needs_human', { error: { code: 'review_failed', message: 'No verdict.' } }),
    job('E-3', 'needs_human', { ...early, error: cap }), job('E-4', 'needs_human', { ...early, error: { code: 'decision_requested', message: 'Is that right?' } }), job('E-5', 'needs_human', { error: cap }),
    job('E-6', 'needs_human', { ...early, error: { code: 'own_command_failed', message: 'The step launch failed.' } }), job('E-7', 'needs_human', { ...early, error: { code: 'own_command_unknown', message: 'The step launch has no result.' } }),
  ];
  const stops = await openBoard(stopped, []);
  // Those before the first change have no place in a workflow here, so they say neither it nor a round.
  assert.deepEqual(stopped.filter((row) => !['E-3', 'E-5'].includes(row.ticket)).map((row) => [part(card(stops, `app/${row.ticket}`), 'say')!.textContent, ...actions(card(stops, `app/${row.ticket}`)), facts(card(stops, `app/${row.ticket}`))]), [
    ['Workflow step failed', 'Decide', undefined], ['Claude\'s review could not run', 'Decide', '1 round'], ['Waiting for a decision', 'Decide', undefined], ['Workflow command failed', 'Decide', undefined], ['Workflow command has no result', 'Decide', undefined],
  ]);
  // The two at the cap have the same code and message, but each its own words: the card takes those of the code.
  const [both] = sharedCards(stops);
  assert.deepEqual([part(both!, 'say')!.textContent, membersShown(both!)], ['Stopped', [['E-3', 'Title of E-3', ''], ['E-5', 'Title of E-5', '1 round']]]);
  button(both!, 'Decide')!.click();
  await stops.flush();
  stops.streams.at(-1)!.emit('job', detail(stopped[2]!));
  assert.deepEqual([onJobPage(stops), stops.location.hash], [true, '#app/E-3']);
});

test('board client: a Working card says the step, the thin progress, the ready estimate and a positive cost; a parked job its limit; a landing job the factory\'s landing; Paused offers Resume only while the job\'s actions do', async () => {
  const paused = job('P', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(1) }, task_changed: true });
  const jobs = [
    job('W', 'working', { cost_usd: 1.234, progress: progress(), now: { who: 'Implementer', what: 'Read factory/src/jobs.ts', ts: minutesAgo(1) } }),
    job('Z', 'working', { cost_usd: 0 }),
    job('I', 'working', { cost_usd: 1.234, cost_complete: false }),
    job('J', 'working', { cost_usd: 0, cost_complete: false }),
    job('C', 'working', { cost_usd: 1.234, cost_complete: true }),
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
  assert.deepEqual([part(w, 'step')!.textContent, part(w, 'money')!.textContent, part(w, 'now')!.textContent], ['Working · ready around 15:04–15:28', '$1.23 so far', 'Implementer Read factory/src/jobs.ts']);
  // No cost and no steps: neither shows. A running card says no rounds, and no cost of zero anywhere.
  assert.deepEqual([part(card(page, 'app/Z'), 'money'), part(card(page, 'app/Z'), 'thin'), part(card(page, 'app/Z'), 'step')!.textContent], [undefined, undefined, 'Working']);
  assert.doesNotMatch(card(page, 'app/Z').textContent, /round|\$0/);
  // A cost with a part that is not known says so; when it is zero it still does not show.
  assert.deepEqual(['app/I', 'app/J', 'app/C'].map((key) => part(card(page, key), 'money')?.textContent), ['at least $1.23 so far', undefined, '$1.23 so far']);
  // Before the log names the reviewer: the Codex check without Claude's review, else Claude.
  assert.deepEqual(['app/G', 'app/K'].map((key) => part(card(page, key), 'now')!.textContent), ['Codex check reviewing round 1', 'Claude\'s review reviewing round 1']);
  // A parked job: its limit in words by kind, and once reset, the job page to resume it.
  assert.deepEqual(['app/L-1', 'app/L-2', 'app/L-3', 'app/L-4'].map((key) => part(card(page, key), 'parked')!.textContent), [
    'The Claude usage limit resets at 03:00; the ticket holds its slot.', 'The usage limit reset. Open the ticket to resume.',
    'The Claude login expired; the factory retries at 03:02.', 'The Claude login retry is due. Open the ticket to resume.',
  ]);
  assert.deepEqual(['app/L-1', 'app/L-2', 'app/L-3', 'app/L-4'].map((key) => actions(card(page, key))), [[], [], [], []]);
  // The factory lands D: Landing, no progress, its cost without "so far".
  const d = card(page, 'app/D');
  assert.deepEqual([part(d, 'step')!.textContent, part(d, 'thin'), part(d, 'money')!.textContent], ['Landing', undefined, '$2.00']);
  assert.match(d.textContent, /The factory pushes, merges and archives it by itself\./);
  // Paused: folded; its card says so with Resume, posted at once, once, without opening the job.
  groupHead(page, 'working:paused').click();
  const p = card(page, 'app/P');
  assert.deepEqual(p.all().filter((element) => element.classList.contains('meta')).map((element) => element.textContent), ['Paused by you during round 2', 'The plan changed since the ticket started']);
  assert.deepEqual(actions(p), ['Resume']);
  button(p, 'Resume')!.click();
  button(card(page, 'app/P'), 'Resume')!.click();
  await page.flush();
  assert.deepEqual([sent(page), onJobPage(page)], [[['api/jobs/app/P/resume', '{}']], false]);
  // A paused job whose actions do not offer Resume shows none.
  page.streams.at(-1)!.emit('jobs', { jobs: [{ ...paused, actions: [] }], landings: [] });
  assert.deepEqual(actions(card(page, 'app/P')), []);
});

test('board client: a job that is out of the usual says so in a line right under its state, in Working, with the coordinator, in Paused and in Needs you; a card without the line has none', async () => {
  const unusual = 'Out of the usual for its size: $64.10 (usual $19.00) · 4 your message, 2 review findings';
  const jobs = [
    job('W', 'working', { unusual }), job('N', 'working'),
    job('P', 'paused', { paused: { from: 'working', step: 'turn', at: minutesAgo(1) }, unusual }),
    job('D', 'needs_human', { error: { code: 'review_churn', message: 'x' }, unusual }),
    job('R', 'ready_for_human_review', { unusual }), job('H', 'handed_over', { unusual }), job('B', 'ready_for_human_review'),
  ];
  const page = await openBoard(jobs, []);
  groupHead(page, 'working:paused').click();
  // The class of the line before it, and the line.
  const lines = (key: string): Array<[string, string]> => {
    const parts = card(page, key).children as FakeElement[];
    return parts.flatMap((one, index) => (one.classList.contains('unusual') ? [[parts[index - 1]!.className, one.textContent] as [string, string]] : []));
  };
  assert.deepEqual(['app/W', 'app/P', 'app/D', 'app/R', 'app/H'].map(lines), [[['step', unusual]], [['step', unusual]], [['actline', unusual]], [['actline', unusual]], [['actline', unusual]]]);
  assert.deepEqual([lines('app/N'), lines('app/B')], [[], []]);
  // A jobs event brings the line and takes it away.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('W', 'working'), job('N', 'working', { unusual })] });
  await page.flush();
  assert.deepEqual([lines('app/W'), lines('app/N')], [[], [['step', unusual]]]);

  const stop = job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, unusual });
  const connected = await openBoard([stop], [], {
    workspaces: [{ ...workspace('app'), auto_land: true }], answers: { 'api/coordinator': () => coordinatorState({ status: { text: 'At work', at: new Date().toISOString() } }) },
  });
  assert.deepEqual(groupKeys(connected, 'working:coordinator'), ['app/C']);
  assert.equal(part(card(connected, 'app/C'), 'unusual')?.textContent, unusual);
});

test('board client: the card names who works in bold and what they do in a span beside it, with the whole words in the line\'s title, for the Implementer, the reviews and the factory', async () => {
  const long = `Editing ${'src/deep/'.repeat(20)}greeting.ts`;
  const page = await openBoard([
    job('W', 'working', { now: { who: 'Implementer', what: long, ts: minutesAgo(1) } }),
    job('R', 'awaiting_review', { now: { who: 'Claude\'s review', what: 'reviewing round 1', ts: minutesAgo(1) } }),
    job('F', 'preparing_mr', { now: { who: 'Factory', what: 'running the tests', ts: minutesAgo(1) } }),
  ], []);
  const lineOf = (key: string): unknown => {
    const line = part(card(page, key), 'now')!;
    return [line.getAttribute('title'), line.all().filter((element) => ['B', 'SPAN'].includes(element.tagName)).map((element) => [element.tagName, element.textContent])];
  };
  assert.deepEqual(['app/W', 'app/R', 'app/F'].map(lineOf), [
    [long, [['B', 'Implementer'], ['SPAN', long]]],
    ['reviewing round 1', [['B', 'Claude\'s review'], ['SPAN', 'reviewing round 1']]],
    ['running the tests', [['B', 'Factory'], ['SPAN', 'running the tests']]],
  ]);
});

test('board client: a preparing card keeps "Writing the MR", names who acts in its colour and shows the Cypress progress below, redrawn by a jobs event', async () => {
  const e2eNow = { who: 'Factory', what: 'running the end-to-end tests', ts: minutesAgo(23) };
  const jobs = [
    job('E', 'preparing_mr', { now: e2eNow, preparation_label: 'Running the end-to-end tests', cypress_progress: 'Cypress: 3 of 81 specs' }),
    job('C', 'preparing_mr', { now: { who: 'Factory', what: 'running the tests', ts: minutesAgo(1) }, preparation_label: 'Running the tests' }),
    job('M', 'preparing_mr', { now: { who: 'MR writer', what: 'writing the MR text', ts: minutesAgo(1) }, preparation_label: 'Writing the MR text' }),
    // A progress on another state is not shown.
    job('R', 'awaiting_review', { now: { who: 'Claude\'s review', what: 'reviewing round 1', ts: minutesAgo(1) }, cypress_progress: 'Cypress: 1 of 2 specs' }),
  ];
  const page = await openBoard(jobs, []);
  const whoOf = (key: string): FakeElement => part(card(page, key), 'now')!.all().find((element) => element.tagName === 'B')!;
  const e = card(page, 'app/E');
  assert.deepEqual([part(e, 'step')!.textContent, part(e, 'now')!.textContent, part(e, 'progress')!.textContent], [
    'Writing the MR', 'Factory running the end-to-end tests', 'Cypress: 3 of 81 specs',
  ]);
  // The progress line comes right below the Now line.
  const metas = e.all().filter((element) => element.classList.contains('meta'));
  assert.deepEqual(metas.map((element) => element.className), ['meta now', 'meta progress']);
  assert.deepEqual(['app/E', 'app/C', 'app/M', 'app/R'].map((key) => whoOf(key).className), ['factory', 'factory', 'factory', '']);
  assert.deepEqual(['app/C', 'app/M', 'app/R'].map((key) => part(card(page, key), 'progress')), [undefined, undefined, undefined]);
  // A jobs event redraws it: the estimate from spec 4 on, then none once the run ended.
  page.streams.at(-1)!.emit('jobs', { jobs: [{ ...jobs[0], cypress_progress: 'Cypress: 34 of 81 specs, about 34 min left' }, ...jobs.slice(1)], landings: [] });
  assert.equal(part(card(page, 'app/E'), 'progress')!.textContent, 'Cypress: 34 of 81 specs, about 34 min left');
  const { cypress_progress: _gone, ...ended } = jobs[0]! as typeof jobs[0] & { cypress_progress?: string };
  page.streams.at(-1)!.emit('jobs', { jobs: [{ ...ended, now: { who: 'MR writer', what: 'writing the MR text', ts: minutesAgo(0) }, preparation_label: 'Writing the MR text' }, ...jobs.slice(1)], landings: [] });
  assert.deepEqual([part(card(page, 'app/E'), 'progress'), part(card(page, 'app/E'), 'step')!.textContent, part(card(page, 'app/E'), 'now')!.textContent], [undefined, 'Writing the MR', 'MR writer writing the MR text']);
});

test('board client: the job page\'s sentence of a job parked on a usage limit or on the Claude login', async () => {
  // The header says the state in a word beside its dot; the whole sentence is its title.
  const sentenceOf = async (row: Job): Promise<string> => {
    const jobPage = await openBoard([row], [], { hash: `#app/${row.ticket}` });
    const sentence = jobPage.$('jhead').all().find((element) => element.className === 'sentence')!;
    assert.equal(sentence.textContent, 'Waiting for limits');
    return sentence.getAttribute('title')!;
  };
  assert.equal(await sentenceOf(parkedJob('T-1')),
    'Waiting for limits: the Claude usage limit resets at 03:00 (round 1). The factory resumes it then; Resume now goes on before the reset (with your message, if you write one below)');
  assert.equal(await sentenceOf(parkedJob('L-1', { limit: LOGIN_LIMIT })), 'Waiting for the Claude login to renew (retry at 03:02, round 1). Resume now goes on (with your message, if you write one below)');
  assert.equal(await sentenceOf(parkedJob('L-2', { limit: { ...LOGIN_LIMIT, reset_seen: true, notified_at: PARK_AT } })), 'The Claude login retry is due (round 1). Resume now goes on (with your message, if you write one below)');
});

test('board client: a Needs you card: the ring dot, how long it waits, what it waits for, the notices, and one button pointing where the next step is', async () => {
  const note = 'Keep the button,\nrename it.';
  const planner = (owner: string, discuss: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({ planner: { owner, chat: null, discuss, ...extra } });
  const turnLine = 'The Implementer reached the turn limit while making progress; the factory went on by itself (1 of 1).';
  const jobs = [
    job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, stop: { items: [{}], saves_lines: null } }),
    job('M', 'needs_human', { error: { code: 'max_turns', message: 'x' }, turn_limit: turnLine }),
    job('E', 'needs_human', { error: { code: 'gate_failed', message: 'x' } }),
    job('Q', 'needs_human', { error: { code: 'implementer_question', message: 'x' } }),
    // A suggestion an older server still sent: the card draws nothing of it (SF-427).
    job('S', 'needs_human', { error: { code: 'max_turns', message: 'x' }, ...planner('chatgpt', null, { suggestion: { note, sha256: 'a'.repeat(64), at: minutesAgo(2) } }) }),
    job('R', 'ready_for_human_review', { handoff_skipped: { message: 'The checkout has changes.' } }),
    job('H', 'handed_over', { prepared_commit: 'a'.repeat(40) }),
    job('F', 'failed', { error: { code: 'boom', message: 'it broke' } }),
    job('X', 'aborted'), job('XG', 'aborted', { worktree: null }), job('XO', 'aborted', { updated_at: minutesAgo(9 * 24 * 60) }), job('XN', 'aborted', { updated_at: minutesAgo(9 * 24 * 60), worktree: null }),
    job('PC', 'pushed', { pending_review_comments: 2, ...planner('claude_code', { message: 'Use the software-factory MCP server.', url: null }) }),
    job('PL', 'pushed', { ...planner('chatgpt', { message: 'm', url: 'https://chatgpt.com/?q=m' }), mr: { number: 3, state: 'open', url: 'https://github.com/acme/app/pull/3' }, mr_host: { host: 'github', reason: null } }),
    job('PK', 'pushed', { pending_review_comments: 0, ...planner('chatgpt', { message: 'copy me', url: null }) }),
    job('PN', 'pushed', planner('chatgpt', null)),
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
  assert.deepEqual(next('app/C'), ['say ask', 'Fixes keep making findings', ['Decide'], { open: 'app/C', focus: 'stop', screen: undefined }]);
  assert.deepEqual(next('app/E'), ['say err', 'Codex check gave no verdict', ['Decide'], { open: 'app/E', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/Q'), ['say ask', 'The Implementer waits for your answer.', ['Answer'], { open: 'app/Q', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/R'), ['say ready', 'Review', ['Review'], { open: 'app/R', focus: undefined, screen: 'mr' }]);
  assert.deepEqual(next('app/H'), ['say ready', 'In your checkout', ['Review'], { open: 'app/H', focus: undefined, screen: 'mr' }]);
  assert.deepEqual(next('app/F'), ['say err', 'Failed: it broke', ['Restart or archive'], { open: 'app/F', focus: 'composer', screen: undefined }]);
  // An abort promises its branch only with its worktree, in Decide and in the folded group alike.
  assert.deepEqual(next('app/X'), ['say err', 'Aborted by you. The branch stays.', ['Decide'], { open: 'app/X', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/XG'), ['say err', 'Aborted by you.', ['Decide'], { open: 'app/XG', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/XO'), ['say err', 'Aborted by you. The branch stays.', ['Restart or archive'], { open: 'app/XO', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/XN'), ['say err', 'Aborted by you.', ['Restart or archive'], { open: 'app/XN', focus: 'composer', screen: undefined }]);
  assert.deepEqual(next('app/PC'), ['say', 'Pushed and waiting for merge', ['Discuss the result'], { open: 'app/PC', focus: 'planner', screen: undefined }]);
  assert.deepEqual(next('app/PK').slice(0, 3), ['say', 'Pushed and waiting for merge', ['Copy the message for the planner']]);
  assert.deepEqual([next('app/PN').slice(0, 3), card(page, 'app/PN').querySelectorAll('a').length], [['say', 'Pushed and waiting for merge', []], 0]);
  // The ring dot and how long it waits, then the title, then the reason with the facts and the one button.
  const c = card(page, 'app/C');
  assert.deepEqual((c.children as FakeElement[]).map((child) => child.className), ['row1', 'title', 'actline']);
  assert.deepEqual((part(c, 'row1')!.children as FakeElement[]).map((child) => [child.className.split(' ')[0], child.textContent]), [['youdot', ''], ['key', 'C'], ['wschip', 'app'], ['money', '4 min']]);
  assert.deepEqual((part(c, 'actline')!.children as FakeElement[]).map((child) => child.textContent), ['Fixes keep making findings 1 round', 'Decide']);
  assert.match(part(c, 'age')!.getAttribute('title')!, /^Waiting since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  // The notices that apply.
  const notes = (key: string): string[] => card(page, key).all().filter((element) => element.classList.contains('note')).map((element) => element.textContent);
  assert.deepEqual(notes('app/M'), [turnLine]);
  assert.deepEqual(notes('app/R'), ['Not handed over to your checkout: The checkout has changes.']);
  assert.deepEqual([notes('app/S'), part(card(page, 'app/S'), 'planner-clip'), card(page, 'app/S').textContent.includes(note)], [[], undefined, false]);
  assert.deepEqual([notes('app/PC'), notes('app/PK'), notes('app/C')], [[], [], []]);
  assert.deepEqual([facts(card(page, 'app/PC')), facts(card(page, 'app/PK'))], ['2 comments not sent', undefined]);
  // Pushed: the merge request's link and the ChatGPT link go where they point, not to the job.
  const pl = card(page, 'app/PL');
  assert.deepEqual(pl.querySelectorAll('a').map((link) => [link.href, link.target]), [['https://chatgpt.com/?q=m', '_blank'], ['https://github.com/acme/app/pull/3', '_blank']]);
  assert.deepEqual([pl.querySelectorAll('a')[0]!.textContent, actions(pl), part(pl, 'meta')!.textContent.startsWith('#3 open ')], ['Discuss the result ↗', [], true]);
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
  // Review opens the Merge request screen, also of a handed-over job; Discuss the job page.
  button(card(page, 'app/R'), 'Review')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrMr').hidden], [true, '#app/R/mr', false]);
  page.key('Escape');
  page.key('Escape');
  button(card(page, 'app/H'), 'Review')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrMr').hidden], [true, '#app/H/mr', false]);
  page.key('Escape');
  page.key('Escape');
  // Decide of a recent abort opens the job's Stream, where the choices stand below it.
  button(card(page, 'app/XG'), 'Decide')!.click();
  await page.flush();
  page.streams.at(-1)!.emit('job', detail(jobs.find((row) => row.ticket === 'XG')!));
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('scrStream').hidden, page.$('jhead').querySelectorAll('[role="menuitem"]').map((item) => item.textContent)], [true, '#app/XG', false, ['Restart…', 'Archive…']]);
  page.key('Escape');
  button(card(page, 'app/PC'), 'Discuss the result')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/PC']);
});

test('board client: Decide opens the job page at the message box, or at the stop with its findings', async () => {
  const turns = job('M', 'needs_human', { error: { code: 'max_turns', message: 'x' } });
  const churn = job('C', 'needs_human', { error: { code: 'review_churn', message: 'x' }, stop: { items: [{}], saves_lines: null } });
  const page = await openBoard([turns, churn], []);
  button(card(page, 'app/M'), 'Decide')!.click();
  await page.flush();
  assert.equal(page.document.activeElement === page.$('msg'), false);
  page.streams.at(-1)!.emit('job', detail(turns));
  assert.equal(page.document.activeElement, page.$('msg'));
  page.$('jhead').querySelector('[data-back]')!.click();
  // The card comes with the detail. The record's entry of the stop takes its place without a second jump.
  const stop = { k: '0', ts: churn.updated_at, it: 1, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: 'review_churn', msg: 'x' };
  button(card(page, 'app/C'), 'Decide')!.click();
  await page.flush();
  assert.equal(page.document.getElementById('stopblock'), null);
  page.streams.at(-1)!.emit('job', detail(churn));
  const block = page.$('stopblock');
  const jumps = block.scrolledIntoView;
  assert.deepEqual([jumps > 0, page.document.activeElement], [true, block]);
  page.streams.at(-1)!.emit('entries', { line: 0, entries: [stop] });
  assert.deepEqual([page.$('stopblock'), block.scrolledIntoView, page.document.activeElement], [block, jumps, block]);
  // The menu Settings, opened while the job is still read, keeps the focus.
  page.$('jhead').querySelector('[data-back]')!.click();
  button(card(page, 'app/M'), 'Decide')!.click();
  await page.flush();
  page.$('open-settings').click();
  const item = page.document.activeElement!;
  assert.equal(item.dataset.page, 'settings/workspaces');
  item.dispatch('focusin');
  page.streams.at(-1)!.emit('job', detail(turns));
  assert.deepEqual([page.document.activeElement, page.$('settings-menu').hidden], [item, false]);
});

// The stop codes of factory/src and their cards: kind, reason, the one primary button of the job's
// page; the counts from stop.
const STOP_CARDS: Array<[string, 'decision' | 'error', string, string, Record<string, unknown>?]> = [
  ['simplify_offered', 'decision', 'Simplification offered', 'Skip', { stop: { items: [{}, {}], saves_lines: 15 } }],
  ['escalated', 'decision', 'Question for you', 'Answer 2 questions', { stop: { items: [{}, {}], saves_lines: null } }],
  ['review_disputed', 'decision', 'A reviewer disputes a contest', 'Settle 1 finding', { stop: { items: [{}], saves_lines: null } }],
  ['review_churn', 'decision', 'Fixes keep making findings', 'Decide 3 findings', { stop: { items: [{}, {}, {}], saves_lines: null } }],
  ['gate_rounds', 'decision', 'Codex round limit reached', 'Decide 2 findings', { stop: { items: [{}, {}], saves_lines: null } }],
  ['gate_budget', 'decision', 'Codex token budget used up', 'Decide'],
  ['iteration_limit', 'decision', 'Fix round limit reached', 'Give a direction'],
  ['max_turns', 'decision', 'Turn limit reached', 'Tell it to go on'],
  ['gate_failed', 'error', 'Codex check gave no verdict', 'Decide'],
  ['review_failed', 'error', 'Claude\'s review could not run', 'Retry review'],
  ['serve_restarted', 'error', 'Interrupted by a restart', 'Tell it to go on'],
  ['mr_serve_restarted', 'error', 'MR preparation interrupted', 'Retry'],
  ['mr_interrupted', 'error', 'MR preparation interrupted', 'Retry'],
  ['mr_serve_restarted', 'error', 'MR preparation interrupted', 'Tell it to go on', { mr_conflict_turn: true }],
  ['session_failed', 'error', 'Usage limit reached', 'Tell it to go on', { error: { code: 'session_failed', message: "You've hit your weekly limit · resets 3am (Europe/Sofia)" } }],
  ['session_failed', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['turn_failed', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['permission_mode_mismatch', 'error', 'Implementer session failed', 'Tell it to go on'],
  ['sandbox_unavailable', 'error', 'Sandbox unavailable', 'Tell it to go on'],
  ['skill_unavailable', 'error', 'Pinned skill unavailable', 'Open the job'],
  ['workflow_route_unsupported', 'error', 'Workflow cannot go on', 'Restart or abort'],
  ['workflow_setting_unsupported', 'error', 'Workflow cannot go on', 'Restart or abort'],
  ['publish_failed', 'error', 'Round not published', 'Tell it to go on'],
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

test('board client: a stop for every stop code: on the board its reason, red only for an error, without the code; Decide, which leads to the Merge request screen after a push stop; a question of the Implementer in Answer', async () => {
  // Each has a message of its own, so none shares a card.
  const jobs = STOP_CARDS.map(([code, , , , extra], index) => job(`N-${index}`, 'needs_human', { error: { code, message: `The ${code} message.\nMore of ${index}.` }, ...(extra ?? {}) }));
  const page = await openBoard(jobs, []);
  STOP_CARDS.forEach(([code, kind, reason, , extra], index) => {
    const item = card(page, `app/N-${index}`);
    const say = part(item, 'say')!;
    const words = code === 'implementer_question' ? 'The Implementer waits for your answer.' : reason;
    assert.deepEqual([say.textContent, say.className], [words, kind === 'decision' ? 'say ask' : 'say err'], code);
    assert.deepEqual([part(item, 'tag'), item.textContent.includes(code)], [undefined, false], code);
    const n = Array.isArray((extra?.stop as { items?: unknown[] } | undefined)?.items) ? (extra!.stop as { items: unknown[] }).items.length : 0;
    const primary = buttons(item).filter((element) => element.classList.contains('btn')).map((element) => [element.textContent, element.className, element.dataset.focus, element.dataset.screen]);
    // A failed or refused push points at the Merge request screen, which pushes again.
    const pushStop = code === 'mr_push_failed' || code === 'mr_push_protected';
    const label = code === 'implementer_question' ? 'Answer' : 'Decide';
    assert.deepEqual(primary, [[label, 'btn primary small', pushStop ? undefined : kind === 'decision' && n > 0 ? 'stop' : 'composer', pushStop ? 'mr' : undefined]], code);
    // A decision never shows red, "!" or "Stopped".
    if (kind === 'decision') {
      assert.doesNotMatch(item.textContent, /!|Stopped/, code);
    }
  });
  // The others wait in Decide.
  assert.deepEqual([groups(page, 'you'), groupKeys(page, 'you:decide')!.length, sharedCards(page).length], [['Answer 1', `Decide ${STOP_CARDS.length - 1}`], STOP_CARDS.length - 1, 0]);
});

// The stops at a step after Implement, in the server's own words: each message and the headline of its card.
const applying = (message: string): string => `The review's verdict could not be applied: ${message}`;
const rowEnds = (extra: Partial<RowEnd> = {}): RowEnd => ({ left: [], asked: [], changes: 0, mixed: false, halted: false, ...extra });
const ENOSPC = new Error('ENOSPC: no space left on device, write');
const LINES = new Error('The checkpoint could not be written:\n  the disk is full\n\n  at open');
const NEXT_STOPS: ReadonlyArray<readonly [message: string, reason: string]> = [
  // A reader that failed: alone, and in a row with or without steps behind it and changes before it.
  [ownStepFailed('human_review', 'The session ended:\n  no answer.'), 'Human review could not run'],
  [ownStepFailed('ui-check', 'x', { left: true }), 'Ui check could not run'],
  [ownStepFailed('ui-check', 'x', { asked: true }), 'Ui check could not run'],
  [ownStepFailed('ui-check', 'x', { asked: true, left: true }), 'Ui check could not run'],
  // A reader and a command that could not start, in a row that has a command or a question.
  [ownStepFailed('ui-check', 'x', { asked: true, left: true, mixed: true }), 'Ui check could not run'],
  [ownStepFailed('count_letters', 'The workflow command sandbox could not start.', { left: true, mixed: true }), 'Count letters could not run'],
  [ownStepFailed('count_letters', 'The command is not allowed any more.', { asked: true, mixed: true }), 'Count letters could not run'],
  // Its failure behind the error of the decision on it.
  [applying(waitingStop(ENOSPC, ownStepFailed('human_review', 'It timed out.')).message), 'Human review could not run'],
  [waitingStop(LINES, ownStepFailed('human_review', 'It timed out.', { asked: true, left: true, mixed: true })).message, 'Human review could not run'],
  [applying(waitingStop('', ownStepFailed('human_review', 'It timed out.')).message), 'Human review could not run'],
  // A saved answer with steps left.
  [applying(waitingStop(ENOSPC, answerNext('human_review', 0, rowEnds({ left: ['ui-check'] }))).message), 'The answer of Human review is saved'],
  [waitingStop(LINES, answerNext('human_review', 2, rowEnds({ left: ['ui-check'], asked: ['human_review'], changes: 2 }))).message, 'The answer of Human review is saved'],
  [applying(waitingStop(LINES, answerNext('publish_greeting', 0, rowEnds({ left: ['ui-check'], mixed: true }))).message), 'The answer of Publish greeting is saved'],
  [waitingStop(ENOSPC, answerNext('count_letters', 0, rowEnds({ left: ['publish_greeting'], asked: ['count_letters'], changes: 1, mixed: true }))).message, 'The answer of Count letters is saved'],
  // None left and no change: a reader alone, and a finished row.
  [applying(waitingStop(ENOSPC, answerNext('human_review', 0)).message), 'The answer of Human review is saved'],
  [waitingStop(LINES, answerNext('human_review', 0, rowEnds())).message, 'The answer of Human review is saved'],
  [applying(waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ mixed: true }))).message), 'The answer of Publish greeting is saved'],
  // None left and changes: a reader alone, a row of readers, and one with a command and a question.
  [applying(waitingStop(ENOSPC, answerNext('human_review', 1)).message), '1 change was not sent'],
  [waitingStop(LINES, answerNext('human_review', 12)).message, '12 changes were not sent'],
  [applying(waitingStop(LINES, answerNext('human_review', 0, rowEnds({ asked: ['ui-check'], changes: 3 }))).message), '3 changes were not sent'],
  [applying(waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ asked: ['publish_greeting'], changes: 1, mixed: true }))).message), '1 change was not sent'],
  [waitingStop(ENOSPC, answerNext('publish_greeting', 0, rowEnds({ asked: ['count_letters', 'publish_greeting'], changes: 2, mixed: true }))).message, '2 changes were not sent'],
];
// A review_failed that keeps the words of the Claude review: its own errors, also with a last line that
// begins like the server's, and a message that was cut before its end or goes on after it.
const REVIEW_STOPS: readonly string[] = [
  'Overloaded.', applying('git fetch origin failed'), 'It says: The step human_review failed: x', 'Overloaded.\nRetry review runs it again.', `${answerNext('human_review', 0)}\nMore.`,
  applying(waitingStop('e'.repeat(700), ownStepFailed('human_review', 'y'.repeat(700))).message).slice(0, 1000), answerNext('human_review', 0, rowEnds({ left: ['ui-check'] })).slice(0, -20),
  waitingStop(ENOSPC, answerNext('human_review', 2)).message.slice(0, -20),
];

test('board client: a review_failed after Implement has the headline of what happened on its card, and the job\'s line says the last line of the server\'s message; the Claude review and a cut message keep their words, and so do an unanswered question and a command without a result', async () => {
  const asked = 'The step publish_greeting asks: Shall it go out?';
  const unknown = 'The step count_letters has no result. What its command did is not known.';
  const stops: Array<[Job, string, string]> = [
    ...NEXT_STOPS.map(([message, reason], index): [Job, string, string] => [job(`N-${index}`, 'needs_human', { error: { code: 'review_failed', message } }), reason, message.split('\n').at(-1)!.replace(/\.$/, '')]),
    ...REVIEW_STOPS.map((message, index): [Job, string, string] => [job(`R-${index}`, 'needs_human', { iteration: 2, error: { code: 'review_failed', message } }), 'Claude\'s review could not run', 'Claude\'s review of round 2 could not run. Retry it']),
    // Cut before its end, a failure that stands at the beginning still says which step it was.
    [job('C-1', 'needs_human', { iteration: 2, error: { code: 'review_failed', message: ownStepFailed('human_review', 'It timed out.').slice(0, -20) } }), 'Human review could not run', 'The step Human review could not run on round 2. Retry it, or send a message to go on without it'],
    [job('Q-1', 'needs_human', { error: { code: 'workflow_question', message: asked } }), 'Shall it go out?', asked],
    [job('U-1', 'needs_human', { error: { code: 'own_command_unknown', message: unknown } }), 'Workflow command has no result', unknown.replace(/\.$/, '')],
  ];
  const page = await openBoard(stops.map(([row]) => row), []);
  for (const [row, reason, line] of stops) {
    const said = (row.error as unknown as { message: string }).message;
    assert.equal(part(card(page, `app/${row.ticket}`), 'say')!.textContent, reason, said);
    page.location.hash = `#app/${row.ticket}`;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(page.$('jhead').all().find((element) => element.className === 'sentence')!.getAttribute('title'), line, said);
  }
});

test('board client: a stop of a workspace\'s own step (the message ownStepFailed makes) says the step in words, with Retry review, and a cut one Retry step; every other review_failed keeps the Claude review\'s words', async () => {
  const messages: Array<[string, string, string, string]> = [
    ['review_failed', ownStepFailed('human_review', 'The session ended: no answer.'), 'Human review could not run', 'Retry review'],
    ['review_failed', ownStepFailed('ui-check', 'x').slice(0, -1), 'Ui check could not run', 'Retry step'],
    ['review_failed', 'Overloaded.', 'Claude\'s review could not run', 'Retry review'],
    ['review_failed', 'It says: The step human_review failed: x', 'Claude\'s review could not run', 'Retry review'],
    ['gate_failed', ownStepFailed('human_review', 'x'), 'Codex check gave no verdict', 'Decide'],
  ];
  const page = await openBoard(messages.map(([code, message], index) => job(`O-${index}`, 'needs_human', { error: { code, message } })), []);
  // The card shows the reason; the words of the button, which the board does not draw, come from the script itself.
  const words = (await readScripts()).filter(({ file }) => file === 'workflow-planning.js' || file === 'stop-words.js').map(({ source }) => source);
  assert.equal(words.length, 2);
  const buttonOf = runInNewContext(`${words.map((source) => source.replace(/^\s*(['"])use strict\1;/mu, '')).join('\n')}\n(code, message) => stopEntry(code, message).button({})`, {}) as (code: string, message: string) => string;
  messages.forEach(([code, message, reason, label], index) => {
    assert.equal(part(card(page, `app/O-${index}`), 'say')!.textContent, reason, message);
    assert.equal(buttonOf(code, message), label, message);
  });
});

test('board client: a plan whose planner waits for the user is in Needs you once with Answer, counted everywhere; a plan with a live job or without the wait is not', async () => {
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
  assert.deepEqual([groups(page, 'you'), youCounts(page)], [['Answer 2'], ['2', '2', '(2) Board · Software Factory']]);
  const item = card(page, 'app/P-1');
  assert.deepEqual([item.dataset.ticket, item.dataset.open, part(item, 'youdot') !== undefined, part(item, 'say')!.className, part(item, 'say')!.textContent, part(item, 'age')!.textContent],
    ['app/P-1', undefined, true, 'say ask', 'The planner asks', '12 min']);
  assert.deepEqual(actions(item), ['Answer']);
  // A filter hides the other workspace's plan, not its count.
  choose(page, 'app');
  assert.deepEqual([keys(page, 'you'), youCounts(page).slice(0, 2)], [['app/P-1'], ['1 of 2', '2']]);
  choose(page, '');
  button(card(page, 'app/P-1'), 'Answer')!.click();
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/P-1/ticket']);
  page.key('Escape');
  // The answer given: the plan goes back to Waiting (P-2 to its queue position) and the count drops.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets.map((row) => ({ ...row, planner_waiting_since: null })), { queue: QUEUE }));
  assert.deepEqual([keys(page, 'you'), keys(page, 'waiting'), youCounts(page).slice(0, 2)], [[], ['web/P-2'], ['0', null]]);
});

test('board client: Waiting\'s groups: Next once all a ticket lands after is merged, After other tickets land with eight rows then Show N more, folded Not in the queue (Add to queue) and Drafts (no badge, no button); the heading counts without the drafts; positions, check notes and two dependencies then "+ N more"', async () => {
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
  // The heading counts all ten waiting rows; eight are shown. The column counts without the draft.
  assert.deepEqual(groups(page, 'waiting'), ['Next 2', 'After other tickets land 10', 'Not in the queue 1 (folded)', 'Drafts 1 (folded)']);
  assert.equal(page.$('count-waiting').textContent, '13');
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
  // Not in the queue: Add to queue alone, posted once; Drafts: no badge and no line for buttons. Their
  // whole row opens the plan, so the ticket number is plain text.
  groupHead(page, 'waiting:unqueued').click();
  groupHead(page, 'waiting:drafts').click();
  assert.deepEqual([note('app/N-1'), actions(card(page, 'app/N-1')), card(page, 'app/N-1').dataset.q], ['not ready: 2 blocker, 1 major · stale', ['Add to queue'], undefined]);
  assert.deepEqual(['cnote', 'act'].map((name) => part(card(page, 'app/D-1'), name)), [undefined, undefined]);
  assert.deepEqual([actions(card(page, 'app/D-1')), planLink(page, 'app/D-1'), planLink(page, 'app/N-1')], [[], undefined, undefined]);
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
  // The first Escape closes the message about the queue.
  page.key('Escape');
  page.key('Escape');
  assert.equal(page.location.hash, '#board');
  // Enter on one opens it, too.
  card(page, 'app/N-1').focus();
  page.key('Enter');
  await page.flush();
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/N-1/ticket']);
  page.key('Escape');
  // Without the run queue: every planned ticket is out of the queue, with no position and no Add to queue.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(tickets));
  assert.deepEqual([groups(page, 'waiting'), page.$('list-waiting').querySelectorAll('.pos, [data-q], [draggable]').length], [['Not in the queue 13', 'Drafts 1'], 0]);
  assert.deepEqual([actions(card(page, 'app/N-1')), part(card(page, 'app/N-1'), 'act')], [[], undefined]);
});

test('board client: a queued row expands on a click or Enter: Waits for and Needed by, its chain, Start now… and Remove from queue…, each confirmed first; its ticket number is a link to the plan, folded and open, that does not expand it; Start now… says the Task, workspace, base, check and how many queued tickets it passes; no Start anyway', async () => {
  const tickets = [
    ticket('app/T-1', { queue_position: 1, check: { state: 'ready', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: null } }),
    ticket('app/T-2', { queue_position: 2, base: 'develop', lands_after: [dep('app/N-1', 'planned'), dep('app/M-1', 'merged')], check: { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: 'not checked' } }),
    ticket('app/T-3', { queue_position: 3, lands_after: [dep('app/T-2', 'planned')] }),
    ticket('app/N-1'),
  ];
  const chains = [{ workspace: 'app', ticket: 'C', count: 2, parts: [{ ticket: 'T-2', n: 1, base: 'main', state: 'planned' }] }];
  const page = await openBoard([], tickets, { queue: QUEUE, chains });
  const t2 = (): FakeElement => card(page, 'app/T-2');
  assert.deepEqual([t2().getAttribute('aria-expanded'), actions(t2()), part(t2(), 'act'), part(t2(), 'chain')], ['false', [], undefined, undefined]);
  // The link is the browser's: its click leaves the row as it is.
  const link = (): Array<string | null> => [planLink(page, 'app/T-2')!.textContent, planLink(page, 'app/T-2')!.getAttribute('href')];
  assert.deepEqual(link(), ['T-2', '#app/T-2/ticket']);
  planLink(page, 'app/T-2')!.click();
  assert.equal(t2().getAttribute('aria-expanded'), 'false');
  t2().click();
  assert.deepEqual(link(), ['T-2', '#app/T-2/ticket']);
  assert.deepEqual([t2().getAttribute('aria-expanded'), page.document.activeElement], ['true', t2()]);
  assert.deepEqual(t2().all().filter((element) => element.classList.contains('deps')).map((element) => element.className), ['deps waits', 'deps needed']);
  assert.deepEqual([chips(lineOf(t2(), 'waits')), chips(lineOf(t2(), 'needed'))], [[['⧗ N-1', 'dchip dep-planned'], ['✓ M-1', 'dchip dep-merged']], [['T-3', 'dchip']]]);
  assert.deepEqual([part(t2(), 'chain')!.textContent, actions(t2())], ['C: 0/2 merged, 1st planned', ['Start now…', 'Remove from queue…']]);
  // A second click folds it; Enter on the focused row expands it again.
  t2().click();
  assert.deepEqual([t2().getAttribute('aria-expanded'), actions(t2())], ['false', []]);
  t2().focus();
  page.key('Enter');
  assert.deepEqual(actions(t2()), ['Start now…', 'Remove from queue…']);
  // A redraw keeps the focus on the link, and on the row once it is out of the queue and has none.
  planLink(page, 'app/T-2')!.focus();
  const live = (rows: Ticket[]): void => page.streams.at(-1)!.emit('tickets', ticketsEvent(rows, { queue: QUEUE, chains }));
  live(tickets);
  assert.equal(page.document.activeElement, planLink(page, 'app/T-2'));
  groupHead(page, 'waiting:unqueued').click();
  planLink(page, 'app/T-2')!.focus();
  live(tickets.map((row) => (row === tickets[1] ? { ...row, queue_position: null } : row)));
  assert.deepEqual([page.document.activeElement, planLink(page, 'app/T-2')], [t2(), undefined]);
  groupHead(page, 'waiting:unqueued').click();
  live(tickets);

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
  assert.deepEqual(page.$('cols').querySelectorAll('[data-qact]').map((element) => element.dataset.qact).sort(), ['remove', 'remove', 'remove', 'start', 'start', 'start']);
});

test('board client: Waiting counts its plans and Drafts its own; it is narrow with nothing but closed Drafts and Queue closed, and has its usual width with a plan, an open Drafts, a draft shown for a chip or an open Queue; Needs you is an empty column once nothing waits, not when a search hides it', async () => {
  const drafts = [ticket('app/D-1', { draft: true }), ticket('app/D-2', { draft: true })];
  const plans = [ticket('app/N-1', { queue_position: 1 }), ticket('app/B-1', { queue_position: 2, lands_after: [dep('app/N-1', 'planned')] }), ticket('app/U-1')];
  const working = job('W-1', 'working');
  const page = await openBoard([working], [...plans, ...drafts], { queue: QUEUE, jobLandsAfter: [{ workspace: 'app', ticket: 'W-1', lands_after: [dep('app/D-1', 'planned')] }] });
  const stream = page.streams.at(-1)!;
  const tickets = (rows: Ticket[], extra: BoardOptions = {}): void => stream.emit('tickets', ticketsEvent(rows, { queue: QUEUE, jobLandsAfter: [{ workspace: 'app', ticket: 'W-1', lands_after: [dep('app/D-1', 'planned')] }], ...extra }));
  const narrow = (): boolean => page.$('col-waiting').classList.contains('narrow');
  assert.deepEqual([page.$('count-waiting').textContent, groups(page, 'waiting').at(-1), narrow()], ['3', 'Drafts 2 (folded)', false]);
  // Each kind of plan alone keeps the usual width, a folded group too.
  for (const plan of plans) {
    tickets([plan, ...drafts]);
    assert.deepEqual([page.$('count-waiting').textContent, narrow()], ['1', false], plan.ticket);
  }
  tickets(drafts);
  assert.deepEqual([page.$('count-waiting').textContent, groups(page, 'waiting'), narrow()], ['0', ['Drafts 2 (folded)'], true]);
  // Drafts open and closed.
  groupHead(page, 'waiting:drafts').click();
  assert.deepEqual([keys(page, 'waiting'), page.$('count-waiting').textContent, narrow()], [['app/D-1', 'app/D-2'], '0', false]);
  groupHead(page, 'waiting:drafts').click();
  assert.equal(narrow(), true);
  // A chip of the job's page shows its draft until the Board is drawn again.
  await visit(page, '#app/W-1');
  lineOf(page.$('jhead'), 'waits')!.all().find((element) => element.classList.contains('dchip'))!.click();
  await page.flush();
  assert.deepEqual([page.document.activeElement!.dataset.key, narrow()], ['app/D-1', false]);
  tickets(drafts);
  assert.deepEqual([keys(page, 'waiting'), page.document.activeElement, narrow()], [[], groupHead(page, 'waiting:drafts'), true]);
  // Queue open: also over a redraw. Closed again, and gone while it is open.
  page.$('queue-toggle').click();
  assert.equal(narrow(), false);
  tickets(drafts);
  assert.equal(narrow(), false);
  page.$('queue-toggle').click();
  assert.equal(narrow(), true);
  page.$('queue-toggle').click();
  tickets(drafts, { queue: null });
  assert.deepEqual([page.$('qctl').hidden, narrow()], [true, true]);
  // Nothing at all is narrow, too.
  tickets([]);
  page.$('queue-toggle').click();
  assert.deepEqual([page.$('list-waiting').querySelectorAll('.grp').length, narrow()], [0, true]);
  // Needs you is an empty column only once nothing waits.
  const empty = (): boolean => page.$('col-you').classList.contains('empty');
  assert.equal(empty(), true);
  stream.emit('jobs', { jobs: [working, job('R-1', 'ready_for_human_review')], landings: [] });
  assert.equal(empty(), false);
  search(page, 'nothing matches');
  assert.deepEqual([keys(page, 'you'), page.$('count-you').textContent, empty()], [[], '0 of 1', false]);
});

test('board client: before the tickets are known Waiting keeps its usual width, and before the coordinator\'s questions are Needs you keeps its room', async () => {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [], landings: [] } : path === 'api/coordinator' ? coordinatorState() : undefined));
  page.location.hash = '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [], landings: [] });
  const sizes = (): boolean[] => [page.$('col-waiting').classList.contains('narrow'), page.$('col-you').classList.contains('empty')];
  assert.deepEqual(sizes(), [false, false]);
  stream.emit('tickets', ticketsEvent([]));
  assert.deepEqual(sizes(), [true, false]);
  stream.emit('coordinator', {});
  await page.flush();
  assert.deepEqual(sizes(), [true, true]);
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

test('board client: the run queue in Waiting\'s header: "Queue" opens "N of M running" with the next ticket, the stepper, Hold or Release posting {} once without a question, the manual hold and the usage limit hold each on its own line, and the rules; all hidden without the queue', async () => {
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
  assert.deepEqual([toggle.hidden, toggle.textContent, toggle.getAttribute('aria-expanded'), page.$('qctl').hidden], [false, 'Queue', 'false', true]);
  toggle.click();
  assert.deepEqual([toggle.getAttribute('aria-expanded'), page.$('qctl').hidden, page.$('limVal').textContent], ['true', false, '2']);
  const running = (): string => page.$('qrunning').textContent;
  assert.deepEqual([page.$('queue-hold').textContent, running(), page.$('qstatus').hidden, page.$('qlimit').hidden], ['Hold the queue', '1 of 2 running · next: T-3', true, true]);
  queue({ max_running: 12, running: 2, next: { workspace: 'app', ticket: 'SF-12' } });
  assert.deepEqual([toggle.textContent, running()], ['Queue', '2 of 12 running · next: SF-12']);
  queue({});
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
  assert.deepEqual([toggle.textContent, page.$('queue-hold').textContent, page.$('qstatus').hidden, page.$('qstatus').textContent, page.$('qlimit').hidden, running()],
    ['Queue · held', 'Release the queue', false, 'Held by you: checking the box', true, '1 of 2 running · next: T-3']);
  page.$('queue-hold').click();
  page.$('queue-hold').click();
  await page.flush();
  assert.deepEqual(sent(page).slice(2), [['api/queue/release', '{}']]);
  posts(page)[2]!.respond(200, { ok: true, result: {} });
  await page.flush();
  assert.equal(page.$('toast-text').textContent, 'The queue is released: it starts tickets again.');
  // Held by a usage limit only: its own line with the reset; the queue itself is not held by hand.
  queue({ limit_hold: { parked: 1, resets_at: '2026-11-05T01:00:00.000Z' } });
  assert.deepEqual([toggle.textContent, page.$('queue-hold').textContent, page.$('qstatus').hidden, running(), page.$('qlimit').hidden, page.$('qlimit').textContent],
    ['Queue · held by a usage limit', 'Hold the queue', true, '1 of 2 running · next: T-3', false, 'Held by a usage limit until 03:00 (1 job parked)']);
  // Both holds, the limit reset: each line says its own.
  queue({ held: true, hold_reason: null, limit_hold: { parked: 2, resets_at: null } });
  assert.deepEqual([page.$('queue-hold').textContent, page.$('qstatus').textContent, page.$('qlimit').textContent], ['Release the queue', 'Held by you', 'The usage limit reset: Resume the parked jobs']);
  queue({ running: 2, next: null });
  assert.equal(running(), '2 of 2 running · next: nothing ready');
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
  // The test's and the page's one moment, 12:00:03 by the browser's clock: at(3) and at(4) fall in different minutes.
  const clock = { now: Date.parse('2026-12-10T12:00:03+02:00') };
  const at = (seconds: number): string => new Date(clock.now - seconds * 1000).toISOString();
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
    workspaces: [workspace('app'), workspace('web')], landings, archived: [{ workspace: 'app', ticket: 'L-1', title: 'Landed L-1' }], globals: { Date: frozenDate(clock) },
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
  assert.equal(page.location.hash, '#board');
  // / puts the focus in the search outside a field; in a field it is typed.
  page.$('board-search').blur();
  assert.equal(page.key('/').defaultPrevented, true);
  assert.equal(page.document.activeElement, page.$('board-search'));
  page.$('msg').disabled = false;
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

const landingReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/landings'));
const SEARCHING = 'Searching the older landings and the archive…';
const NOT_READ = 'Could not read the older landings and the archive. Retry';
// The line that stands in for the search's answer, null once the answer is there.
const searchLine = (page: Page): string | null => page.$('list-landed').all().find((element) => element.id === 'search-line')?.textContent ?? null;

test('board client: a change of the archived plans drops the search\'s answer at once and asks again: a plan just archived is found and one just restored is gone, a late answer brings nothing back; a tickets event with the same archive and a redraw ask nothing', async () => {
  const archived = (ticket: string) => ({ workspace: 'app', ticket, title: `Rose ${ticket}` });
  const page = await openBoard([], [ticket('app/D-1', { draft: true, title: 'Rose D-1' })], { archived: [archived('A-1')], landings: [landing('app/L-1', new Date().toISOString(), { title: 'Rose L-1' })] });
  const live = (rows: Ticket[], archive: string[]): void => page.streams.at(-1)!.emit('tickets', ticketsEvent(rows, { archived: archive.map(archived) }));
  search(page, 'rose');
  landingReads(page)[0]!.respond(200, { landings: [], archived: [archived('A-1')] });
  await page.flush();
  groupHead(page, 'landed:archive').click();
  assert.deepEqual([keys(page, 'landed'), searchLine(page)], [['app/L-1', 'app/A-1'], null]);
  live([ticket('app/D-1', { draft: true, title: 'Rose D-1' })], ['A-1']);
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app')] });
  assert.deepEqual([landingReads(page).length, keys(page, 'landed')], [1, ['app/L-1', 'app/A-1']]);
  // D-1 archived: the answer goes, the landings of today stay, and the same search is read again.
  live([], ['A-1', 'D-1']);
  assert.deepEqual([keys(page, 'landed'), searchLine(page), landingReads(page).map((request) => request.path)], [['app/L-1'], SEARCHING, ['api/landings?ws=&q=rose', 'api/landings?ws=&q=rose']]);
  // A-1 restored before that answer comes: it is older than the change and brings A-1 back no more.
  live([ticket('app/A-1', { title: 'Rose A-1' })], ['D-1']);
  landingReads(page)[1]!.respond(200, { landings: [], archived: [archived('A-1'), archived('D-1')] });
  await page.flush();
  assert.deepEqual([keys(page, 'landed'), searchLine(page), landingReads(page).length], [['app/L-1'], SEARCHING, 3]);
  landingReads(page)[2]!.respond(200, { landings: [], archived: [archived('D-1')] });
  await page.flush();
  assert.deepEqual([keys(page, 'landed'), searchLine(page)], [['app/L-1', 'app/D-1'], null]);
  // Without a text there is nothing to ask.
  search(page, '');
  live([], []);
  assert.equal(landingReads(page).length, 3);
});

test('board client: a failed read of the search shows nothing of its answer and one line with Retry, the Board\'s own landings stay; a redraw keeps the line and reads nothing; Retry asks for the same search and workspace; a late failure or answer of another text or workspace changes nothing', async () => {
  const landings = [landing('app/L-1', new Date().toISOString(), { title: 'Rose L-1' }), landing('app/L-2', '2026-11-01T10:00:00.000Z', { title: 'Rose L-2' })];
  const page = await openBoard([], [], { workspaces: [workspace('app'), workspace('web')], landings });
  const answer = (ticket: string) => ({ landings: [], archived: [{ workspace: 'app', ticket, title: `Rose ${ticket}` }] });
  const paths = (): string[] => landingReads(page).map((request) => request.path);
  choose(page, 'app');
  search(page, 'rose');
  landingReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.deepEqual([searchLine(page), keys(page, 'landed'), groups(page, 'landed')], [NOT_READ, ['app/L-1', 'app/L-2'], ['-', 'Earlier landings 1']]);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('W-1', 'working')], landings });
  page.streams.at(-1)!.emit('tickets', ticketsEvent([]));
  await page.flush();
  assert.deepEqual([searchLine(page), paths()], [NOT_READ, ['api/landings?ws=app&q=rose']]);
  // Retry: the line says that it reads and keeps the focus, which goes to the archive once it is found.
  const retry = (): FakeElement => page.$('search-line').querySelector('button')!;
  retry().focus();
  retry().click();
  assert.deepEqual([searchLine(page), paths(), page.document.activeElement], [SEARCHING, ['api/landings?ws=app&q=rose', 'api/landings?ws=app&q=rose'], page.$('search-line')]);
  // An answer without its lists is no answer.
  landingReads(page)[1]!.respond(200, { landings: [] });
  await page.flush();
  assert.deepEqual([searchLine(page), page.document.activeElement], [NOT_READ, retry()]);
  retry().click();
  landingReads(page)[2]!.respond(200, answer('A-1'));
  await page.flush();
  assert.deepEqual([searchLine(page), groups(page, 'landed').at(-1), page.document.activeElement], [null, 'From the archive 1 (folded)', groupHead(page, 'landed:archive')]);
  groupHead(page, 'landed:archive').click();

  // Another workspace, then another text, while a read is out: only the newest one counts.
  choose(page, '');
  search(page, 'rose a');
  assert.deepEqual(paths().slice(3), ['api/landings?ws=&q=rose', 'api/landings?ws=&q=rose+a']);
  landingReads(page)[3]!.respond(500, '');
  await page.flush();
  assert.equal(searchLine(page), SEARCHING);
  landingReads(page)[4]!.respond(200, answer('A-2'));
  await page.flush();
  assert.deepEqual([searchLine(page), keys(page, 'landed')], [null, ['app/A-2']]);
  // Another text after a failure asks by itself.
  search(page, 'rose');
  landingReads(page)[5]!.respond(500, '');
  await page.flush();
  search(page, 'rose l');
  assert.deepEqual([searchLine(page), paths().length], [SEARCHING, 7]);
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
  // On a job's page: no read and no timer; back on the board it is armed again.
  card(page, 'app/T-2').click();
  await page.flush();
  reads = jobReads(page).length;
  page.tick(60000);
  await page.flush();
  assert.deepEqual([onJobPage(page), jobReads(page).length, pending(60000)], [true, reads, 0]);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), pending(60000)], [false, 1]);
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

test('board client: a row out of the queue opens its plan as a full page, read from its page route; its crumb Board goes back, the focus on the row; no drawer', async () => {
  const page = await openBoard([], [ticket('app/T-2', { base: 'develop' })]);
  groupHead(page, 'waiting:unqueued').click();
  card(page, 'app/T-2').click();
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, page.$('board').hidden, page.$('ticket').hidden, page.location.hash], [true, true, false, '#app/T-2/ticket']);
  const read = page.requests.at(-1)!;
  assert.deepEqual([read.method, read.path], ['GET', 'api/tickets/app/T-2/page']);
  page.$('ticket').querySelector('[data-back]')!.click();
  assert.deepEqual([page.$('ticket').hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
  assert.equal(page.document.activeElement, card(page, 'app/T-2'));
});

test('board client: a job card opens the job as a full page, following it on the stream; its crumb Board and Escape go back, the focus on the card', async () => {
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
  // Board › T-1, Board going back; the key and the title.
  const back = (head.children[0] as FakeElement).querySelector('[data-back]')!;
  assert.deepEqual([head.children[0]!.textContent, (head.children[0] as FakeElement).className, back.textContent, back.getAttribute('title')], ['Board›T-1', 'crumbs', 'Board', 'Back to the board (Esc)']);
  assert.equal(head.children[1]!.textContent, 'Title of T-1');
  page.streams.at(-1)!.emit('job', detail(job('T-1', 'working')));
  // While the Implementer works the lower edge has the message row alone: the head says the rest.
  assert.deepEqual([page.$('composer-sentence').hidden, page.$('composer').classList.contains('one-line')], [true, true]);
  assert.equal(head.querySelector('.sentence')!.getAttribute('title'), 'The Implementer is working on round 2');
  assert.equal(page.$('job').className, 'st-working');
  // The header was drawn again by the detail: its Board now.
  page.$('jhead').querySelector('[data-back]')!.click();
  assert.deepEqual([onJobPage(page), page.location.hash, page.streams.at(-1)!.url], [false, '#board', 'api/stream?']);
  assert.equal(page.document.activeElement, card(page, 'app/T-1'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.document.activeElement], [false, card(page, 'app/T-1')]);
  // The open job leaving the board goes back to the board that opened it, the focus on its heading.
  card(page, 'app/T-2').click();
  await page.flush();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working')], landings: [] });
  assert.deepEqual([onJobPage(page), page.location.hash, page.document.activeElement], [false, '#board', page.$('board-title')]);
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

test('board client: no address, #home and the retired #merge-requests show the Board, #board in their place (no new history entry), on load and on a hashchange, from Stats, from a job and with a draft kept; nothing is read for them', async () => {
  for (const old of ['', '#home', '#merge-requests']) {
    const loaded = await openBoard([job('T-1', 'working')], [], { hash: old });
    assert.deepEqual([loaded.$('board').hidden, loaded.$('cols').hidden, loaded.location.hash, loaded.pushed, currentTabs(loaded), loaded.$('page-select').value, keys(loaded, 'working')],
      [false, false, '#board', [], ['open-board'], 'board', ['app/T-1']], old);
    assert.deepEqual([loaded.document.getElementById('home'), loaded.document.getElementById('open-home'), loaded.document.getElementById('merge-requests')], [null, null, null]);
    for (const from of ['#stats', '#app/T-1']) {
      const page = await openBoard([job('T-1', 'working')], [], { hash: from });
      assert.equal(page.$('board').hidden, true, from);
      const pushed = page.pushed.length;
      await visit(page, old);
      assert.deepEqual([page.$('board').hidden, onJobPage(page), page.location.hash, page.pushed.length], [false, false, '#board', pushed], `${old} from ${from}`);
      assert.deepEqual(page.requests.filter((request) => /merge-requests|home/.test(request.path)), []);
    }
    // A begun New ticket asks first; Keep editing keeps the page and what was typed.
    const draft = await openBoard([], []);
    draft.$('open-new-ticket').click();
    draft.$('ticket-title').value = 'Half a thought';
    await visit(draft, old);
    assert.deepEqual([draft.$('nt-discard').hidden, draft.$('new-ticket').hidden], [false, false], old);
    draft.$('nt-keep').click();
    assert.deepEqual([draft.$('nt-discard').hidden, draft.$('new-ticket').hidden, draft.$('ticket-title').value], [true, false, 'Half a thought'], old);
    await visit(draft, old);
    draft.$('nt-discard-ok').click();
    await draft.flush();
    assert.deepEqual([draft.$('board').hidden, draft.$('new-ticket').hidden, draft.location.hash], [false, true, '#board'], old);
  }
});

test('board client: Escape on a job screen goes to its Stream, from the Stream to the Board, the focus on its card there; j and k move between the cards across the columns, Enter expands a queued row', async () => {
  const page = await openBoard([job('T-1', 'working'), job('T-3', 'ready_for_human_review')], [ticket('app/T-2', { queue_position: 1 })], { hash: '#app/T-1/changes', queue: QUEUE });
  assert.equal(onJobPage(page), true);
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [true, '#app/T-1']);
  page.key('Escape');
  // A direct link opened the job: Escape goes to the Board, the focus on the card.
  assert.deepEqual([onJobPage(page), page.location.hash, page.document.activeElement], [false, '#board', card(page, 'app/T-1')]);
  // From the board, the same.
  card(page, 'app/T-1').click();
  await page.flush();
  page.key('Escape');
  assert.deepEqual([onJobPage(page), page.location.hash], [false, '#board']);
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
  await visit(page, planLink(page, 'app/T-2')!.getAttribute('href')!);
  assert.deepEqual([page.$('ticket').hidden, page.location.hash], [false, '#app/T-2/ticket']);
  // Escape on the planned ticket page: the board again, the focus on the row.
  page.key('Escape');
  assert.deepEqual([page.$('ticket').hidden, page.location.hash, page.document.activeElement], [true, '#board', card(page, 'app/T-2')]);
  // A key in a text field is not the board's.
  page.$('msg').disabled = false;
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
    ['app/M-1: merged', 'app/B-1: running', 'app/P-1: pushed, not merged yet', 'app/N-1: planned, not started', 'web/X-1: no plan and not started']);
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
  assert.deepEqual([page.document.activeElement, target.scrolledIntoView, page.location.hash, page.$('drawer').hidden], [target, 1, '#board', true]);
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
  assert.equal(page.$('toast-text').textContent, 'app/GONE has no card on the board: no plan and not started.');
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

test('board client: a ticket that completed without a change stands where a merged one does: a queued Task with nothing else open under Next, the check mark in the short card, nothing in the open one or in Start now…, beside an open ticket in both; its words are in the tooltip alone; the chain does not count it as merged; a run after it is awaited again', async () => {
  const waiting = (state: string) => [
    ticket('app/Q-1', { queue_position: 1, lands_after: [dep('app/D-1', state), dep('web/D-2', 'planned')] }), ticket('app/Q-2', { queue_position: 2, lands_after: [dep('app/D-1', state)] }),
    ticket('app/Q-3', { queue_position: 3, lands_after: [dep('app/M-1', 'merged')] }), ticket('app/C-3', { queue_position: 4, lands_after: [dep('app/C-2', state)] }), ticket('app/U-1'),
  ];
  const parts = (state: string) => [chain('C', 3, [chainPart('C-1', 1, 'merged'), chainPart('C-2', 2, state), chainPart('C-3', 3, 'planned')])];
  const page = await openBoard([job('D-1', 'completed')], waiting('completed'), { queue: QUEUE, chains: parts('completed') });
  type Chip = [string, string, string | null];
  const said = (key: string): Chip[] | undefined => lineOf(card(page, key), 'waits')?.all().filter((element) => element.classList.contains('dchip')).map((element) => [element.textContent, element.className, element.getAttribute('title')]);
  const under = (group: string): string[] => page.$('list-waiting').all().find((element) => element.classList.contains(`grp-${group}`))?.all().filter(isCard).map(keyOfCard) ?? [];
  const startText = (key: string): string => {
    button(card(page, key), 'Start now…')!.click();
    const text = page.$('ticket-confirm-text').textContent;
    page.$('ticket-cancel').click();
    return text;
  };
  const other: Chip = ['⧗ web/D-2', 'dchip dep-planned', 'web/D-2: planned, not started'];
  const done = (ticket: string): Chip => [`✓ ${ticket}`, 'dchip dep-completed', `app/${ticket}: completed without a change`];
  assert.deepEqual([under('next'), under('blocked')], [['app/Q-2', 'app/Q-3', 'app/C-3'], ['app/Q-1']]);
  // The short cards: the label and the check mark of the merged one.
  assert.deepEqual([said('app/Q-1'), said('app/Q-2'), said('app/Q-3'), said('app/C-3')], [[done('D-1'), other], [done('D-1')], [['✓ M-1', 'dchip dep-merged', 'app/M-1: merged']], [done('C-2')]]);
  assert.deepEqual(['app/Q-2', 'app/Q-3'].map((key) => (lineOf(card(page, key), 'waits')!.children[0] as FakeElement).textContent), ['Waits for', 'Waits for']);
  assert.doesNotMatch(card(page, 'app/Q-2').textContent, /completed/);
  // The open cards: beside an open ticket it stays; alone nothing is said, as of the merged one.
  for (const key of ['app/Q-1', 'app/Q-2', 'app/Q-3', 'app/C-3']) {
    card(page, key).click();
  }
  assert.deepEqual([said('app/Q-1'), said('app/Q-2'), said('app/Q-3'), said('app/C-3')], [[done('D-1'), other], undefined, undefined, undefined]);
  assert.deepEqual(chainLines(page, 'app/C-3'), ['C: 1/3 merged, 2nd completed without a change']);
  assert.match(startText('app/Q-1'), / It lands after web\/D-2, not merged yet: a start by hand does not wait for them\./);
  assert.doesNotMatch(startText('app/Q-2'), /lands after|completed/);
  page.$('list-waiting').all().find((element) => element.dataset.group === 'waiting:unqueued')!.click();
  assert.equal(titleOf(button(card(page, 'app/U-1'), 'Add to queue')!), 'The factory starts it by itself when a slot is free, what it waits for is merged or completed without a change and its plan check is ready');

  // D-1 and the part run again: what lands after them waits again.
  page.streams.at(-1)!.emit('tickets', ticketsEvent(waiting('running'), { queue: QUEUE, chains: parts('working') }));
  const again = (ticket: string): Chip => [`⧗ ${ticket}`, 'dchip dep-running', `app/${ticket}: running`];
  assert.deepEqual([under('next'), under('blocked')], [['app/Q-3'], ['app/Q-1', 'app/Q-2', 'app/C-3']]);
  assert.deepEqual([said('app/Q-1'), said('app/Q-2'), said('app/C-3')], [[again('D-1'), other], [again('D-1')], [again('C-2')]]);
  assert.deepEqual(chainLines(page, 'app/C-3'), ['C: 1/3 merged, 2nd in progress']);
  assert.match(startText('app/Q-2'), / It lands after D-1, not merged yet: /);
});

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

test('board client: a labelled workspace\'s chip says its label on the board and the job page header; its title the name; without the label, the whole name', async () => {
  const name = 'app-frontend-second';
  const labelled = [workspace(name, undefined, 'second')];
  const jobs = [{ ...job('A-1', 'needs_human'), workspace: name }];
  const chipOf = (item: FakeElement): string[] => {
    const chip = part(item, 'wschip')!;
    assert.equal(chip.all().length, 0);
    return [chip.className, chip.textContent, chip.getAttribute('title')!];
  };
  const expected = [`wschip ws-${workspaceColor(name)}`, 'second', `Workspace ${name}`];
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

test('board client: a dependency chip\'s click focuses its card and keeps its state as its title, in a narrow window, without hover and with a mouse alike; no toast', async () => {
  const mediaOf = (narrow: boolean) => (query: string) => ({ matches: narrow, media: query, addEventListener: () => undefined });
  for (const narrow of [true, false]) {
    const page = await openBoard([{ ...job('W-1', 'working'), workspace: 'web' }], [ticket('app/Q-1', { queue_position: 1, lands_after: [dep('web/W-1', 'running')] })],
      { workspaces: [workspace('app'), workspace('web')], queue: QUEUE, globals: { matchMedia: mediaOf(narrow) } });
    const chip = lineOf(card(page, 'app/Q-1'), 'waits')!.all().find((element) => element.classList.contains('dchip'))!;
    chip.click();
    await page.flush();
    assert.deepEqual([page.$('toast').hidden, page.document.activeElement, chip.getAttribute('title')], [true, card(page, 'web/W-1'), 'web/W-1: running'], String(narrow));
  }
});

// A running job's header: Ready around, the progress strip; the stop's sentence; the round.
test('board client: the job page\'s header says when a running job is ready around and shows the progress strip, the Implement step current', async () => {
  const running = job('W', 'working', { tool_calls: 14, progress: progress() });
  const page = await openBoard([running], [], { hash: '#app/W' });
  page.streams.at(-1)!.emit('job', detail(running));
  await page.flush();
  const head = page.$('jhead');
  assert.ok(head.all().some((element) => element.textContent === 'Ready around 15:04–15:28'));
  assert.equal(part(head, 'prog') === undefined, true);
  const steps = part(head, 'strip')!.children as FakeElement[];
  assert.deepEqual(steps.map((step) => (step.children as FakeElement[])[0]!.textContent), ['Plan', 'Implement', "Claude's review", 'Codex check', 'Tests', 'MR text', 'Merge request']);
  assert.deepEqual([steps[1]!.className, steps[1]!.getAttribute('aria-current')], ['step current', 'step']);
});

test('board client: the job page says the sentence of the stop with the numbers of the job', async () => {
  const sentences: Array<[Record<string, unknown> & { error: { code: string; message: string } }, string]> = [
    [{ error: { code: 'simplify_offered', message: 'x' }, stop: { items: [{}, {}], saves_lines: 15 } }, 'The simplification pass suggests 2 changes (saves about 15 lines). Skip here, or run sf simplify'],
    [{ error: { code: 'simplify_offered', message: 'x' } }, 'The simplification pass suggests changes. Skip here, or run sf simplify'],
    [{ error: { code: 'escalated', message: 'x' }, stop: { items: [{}, {}], saves_lines: null } }, 'The Implementer asks you about 2 findings. Answer each: Accept risk or Must fix'],
    [{ error: { code: 'gate_rounds', message: 'x' }, gate_fixes: 3, stop: { items: [{}, {}], saves_lines: null } }, 'Codex kept asking for fixes that did not bring the open findings down. Tell it to go on (a new count), accept the change without its 2 open findings, or tell the Implementer what to fix'],
    [{ error: { code: 'gate_budget', message: 'x' } }, "The Codex check used the token budget of this change. Tell it to go on (a new budget), accept the change with Claude's clean review, or tell the Implementer what to do"],
    [{ error: { code: 'gate_budget', message: 'x' }, claude_review: false }, 'The Codex check used the token budget of this change. Tell it to go on (a new budget), accept the change, which no reviewer passed, or tell the Implementer what to do'],
    [{ error: { code: 'iteration_limit', message: 'x' }, fixes: 5 }, 'The last Fix rounds did not bring the open findings down. Tell it to go on (it gets the held-back findings and a new count), accept the change with its open findings listed on the Merge request screen, or give a direction'],
    [{ error: { code: 'max_turns', message: 'x' }, iteration: 2 }, 'The Implementer used all its turns on round 3. Tell it to go on'],
    [{ error: { code: 'review_failed', message: 'x' }, iteration: 2 }, 'Claude\'s review of round 2 could not run. Retry it'],
    [{ error: { code: 'review_failed', message: ownStepFailed('human_review', 'It timed out.') }, iteration: 2 }, 'Retry review runs it again. A message goes to the Implementer, and the reviews follow without the step'],
    [{ error: { code: 'session_failed', message: "You've hit your limit · resets 3am (Europe/Sofia)" } }, 'The Claude usage limit was reached; it resets at 3am (Europe/Sofia). Tell the Implementer to go on after that'],
    [{ error: { code: 'turn_failed', message: 'The turn ended with error_during_execution.\nstack' } }, "The Implementer's session failed: The turn ended with error_during_execution. Tell it to go on, or restart"],
    [{ error: { code: 'mr_conflict', message: 'x' }, base: 'develop' }, 'The change conflicts with develop. Tell the Implementer how to go on, or abort'],
    [{ error: { code: 'mr_push_failed', message: 'rejected\nhint' } }, 'The push of S-demo failed: rejected. Fix the cause, then push again'],
    [{ error: { code: 'odd_code', message: 'Something odd.' } }, 'The ticket stopped: Something odd. Tell the Implementer what to do, or abort'],
  ];
  for (const [extra, text] of sentences) {
    const page = await openBoard([job('S', 'needs_human', extra)], [], { hash: '#app/S' });
    const sentence = page.$('jhead').all().find((element) => element.className === 'sentence')!;
    assert.match(sentence.textContent, extra.error.code === 'escalated' ? /^Decide: Question for you$/ : /^Decide: \S/, text);
    assert.equal(sentence.getAttribute('title'), text);
  }
});

test('board client: the job page numbers the round from 1', async () => {
  const rows: Array<[Job, string]> = [
    [job('S', 'starting', { iteration: 0 }), 'Round 1'],
    [job('W', 'working', { iteration: 1 }), 'Round 2'],
    [job('A', 'awaiting_review', { iteration: 1 }), 'Round 1'],
    [job('M', 'preparing_mr', { iteration: 2 }), 'Round 2'],
    [job('PT', 'paused', { iteration: 1, paused: { from: 'working', step: 'turn', at: minutesAgo(1) } }), 'Round 2'],
    [job('PR', 'paused', { iteration: 1, paused: { from: 'awaiting_review', step: 'review', at: minutesAgo(1) } }), 'Round 1'],
    [job('R', 'ready_for_human_review', { iteration: 3 }), 'Round 3'],
    ...['serve_restarted', 'session_failed', 'turn_failed', 'max_turns', 'sandbox_unavailable', 'permission_mode_mismatch', 'publish_failed'].map((code): [Job, string] =>
      [job(`H-${code}`, 'needs_human', { iteration: 1, error: { code, message: 'x' } }), 'Round 2']),
    [job('G', 'needs_human', { iteration: 2, error: { code: 'gate_rounds', message: 'x' } }), 'Round 2'],
    [job('Z', 'needs_human', { iteration: 0, error: { code: 'iteration_limit', message: 'x' } }), 'Round 1'],
  ];
  const page = await openBoard(rows.map(([row]) => row), []);
  for (const [row, text] of rows) {
    page.location.hash = `#app/${row.ticket}`;
    page.window.dispatch('hashchange');
    await page.flush();
    const waits = row.state === 'needs_human' || row.state === 'ready_for_human_review';
    assert.match(page.$('jhead').querySelector('.t2')!.children[0]!.textContent, new RegExp(waits ? `^${text} · waits \\d+ min$` : `^${text}, since \\d\\d:\\d\\d$`), row.ticket);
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
  const checkHelp = 'The queue starts a ticket once the plan check of its current plan is ready';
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
  const help = 'Approve the saved plan to start.';
  const unreadable = 'The queue could not read the saved plan or its workflow; open the ticket to see why';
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

// What the page select shows: its value, and the words of the line that stands for a page of no entry
// (null while that line is hidden).
const selectShown = (page: Page): [string, string | null] => [page.$('page-select').value, page.$('page-none').hidden ? null : page.$('page-none').textContent];
const menuItem = (page: Page, part: string): FakeElement => page.$(`menu-${part}`).closest('a')!;
const visit = async (page: Page, hash: string): Promise<void> => {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
};
const WORKLOG = (on: boolean) => ({ open: [], history: [], settings: { on, command: '/opt/propose.sh', day_minutes: 450, command_ok: true, command_problem: null } });

test('board client: every page is named in the top bar, the page select and the browser\'s tab: its entry marked, or none; a page without an entry of its own is a line that cannot be chosen; the choice of a workspace stands on the Board, Stats and Workflows only, the search on the Board alone; the menu marks Workflows also for the settings of a workspace', async () => {
  const jobs = [job('T-1', 'ready_for_human_review')];
  // The settings of a workspace are named by its default.
  const settings = { workspace: 'app', state: 'ok', template_id: 'classic', schema_version: 1, overlay: false, planning: null, limits: {}, transitions: [], settings: [], nodes: [], yaml: 'id: classic\n', lines: {} };
  const page = await openBoard(jobs, [ticket('app/T-2')], { answers: { 'api/worklog': () => WORKLOG(true), 'api/workflows': () => ({ workspaces: ['app'], selection: settings }) } });
  const pages = page.$('page-select');
  assert.deepEqual(pages.querySelectorAll('option').map((option) => [option.getAttribute('value'), option.textContent]), [
    ['', 'Board'], ['board', 'Board'],['stats', 'Stats'], ['digest', 'Digest'], ['worklog', 'Worklog (0)'],
    ['settings/workspaces', 'Workspaces'], ['workflows', 'Workflows'], ['settings/skills', 'Skills'], ['settings/digest', 'Digest settings'], ['settings/worklog', 'Worklog settings'],
  ]);
  assert.deepEqual([page.$('page-none').disabled, pages.querySelector('optgroup')!.querySelectorAll('option').length], [true, 5]);
  const bar = page.$('topbar');
  assert.deepEqual([bar.parentElement, page.document.body.children.indexOf(bar)], [page.document.body, 1], 'after the skip link');
  const marked = (): string[] => bar.querySelectorAll('[aria-current="page"]').map((node) => node.id);
  const archived = `#archive/app/T-9/${encodeURIComponent('2026-11-01T10:00:00.000Z')}/mr`;
  for (const [hash, entry, shown, name, filter] of [
    ['#board', 'open-board', ['board', null], 'Board', true],
    ['#stats', 'open-stats', ['stats', null], 'Stats', true], ['#settings/checks', 'open-stats', ['', 'Stats › Recurring findings'], 'Recurring findings', false], ['#digest', 'open-digest', ['digest', null], 'Digest', false], ['#worklog', 'open-worklog', ['worklog', null], 'Worklog', false],
    ['#settings/workspaces', 'open-settings', ['settings/workspaces', null], 'Workspaces', false], ['#workflows', 'open-settings', ['workflows', null], 'Workflows', true], ['#workflow', 'open-settings', ['', 'Workflows › Classic in app'], 'Classic in app', false], ['#settings/skills', 'open-settings', ['settings/skills', null], 'Skills', false],
    ['#settings/digest', 'open-settings', ['settings/digest', null], 'Digest settings', false], ['#settings/worklog', 'open-settings', ['settings/worklog', null], 'Worklog settings', false], ['#new-ticket', 'open-new-ticket', ['', 'New ticket'], 'New ticket', false],
    ['#app/T-1', 'open-board', ['', 'Board › T-1'], 'T-1', false], ['#app/T-1/changes', 'open-board', ['', 'Board › T-1'], 'T-1', false], ['#app/T-1/mr', 'open-board', ['', 'Board › T-1'], 'T-1', false],
    ['#app/T-2/ticket', 'open-board', ['', 'Board › T-2'], 'T-2', false], [archived, 'open-board', ['', 'Board › T-9'], 'T-9', false],
  ] as const) {
    await visit(page, hash);
    assert.deepEqual([page.location.hash, marked(), selectShown(page), page.document.title, page.$('workspace-filter').hidden, page.$('board-count').textContent], [hash, [entry], shown, `(1) ${name} · Software Factory`, !filter, '1'], hash);
    assert.equal(page.$('board-search').hidden, hash !== '#board', hash);
    assert.equal(bar.parentElement, page.document.body, hash);
    const items = page.$('settings-menu').querySelectorAll('[aria-current]').map((item) => [item.dataset.page, item.getAttribute('aria-current')]);
    assert.deepEqual(items, entry !== 'open-settings' ? [] : [[hash === '#workflow' ? 'workflows' : hash.slice(1), 'true']], hash);
  }
  // An address that worked before gives way to its page's.
  for (const [old, hash, value, name] of [['#settings', '#settings/workspaces', 'settings/workspaces', 'Workspaces'], ['#skills', '#settings/skills', 'settings/skills', 'Skills'], ['#settings/workflow', '#workflow', '', 'Classic in app']] as const) {
    await visit(page, old);
    assert.deepEqual([page.location.hash, marked(), selectShown(page), page.document.title], [hash, ['open-settings'], [value, value === '' ? 'Workflows › Classic in app' : null], `(1) ${name} · Software Factory`], old);
  }
  // The old address of Goals is Stats in all of them.
  await visit(page, '#goals');
  assert.deepEqual([page.location.hash, marked(), selectShown(page), page.document.title, page.$('workspace-filter').hidden], ['#stats', ['open-stats'], ['stats', null], '(1) Stats · Software Factory', false]);
  await visit(page, archived);
  // Another count alone changes the title, too.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  assert.equal(page.document.title, 'T-9 · Software Factory');

  // The Worklog's address opens its page while the worklog is off: no entry is it.
  const off = await openBoard([], [], { hash: '#worklog', answers: { 'api/worklog': () => WORKLOG(false) } });
  assert.deepEqual([off.$('worklog').hidden, off.$('open-worklog').hidden, off.$('page-worklog').hidden, off.$('topbar').querySelectorAll('[aria-current]').length, selectShown(off), off.document.title],
    [false, true, true, 0, ['', 'Worklog'], 'Worklog · Software Factory']);
});

test('board client: the entry Board has the address with the chosen workspace and the search; a click with a key or the middle button on an entry or an item of the menu is the browser\'s: the page and the open menu stay, a begun New ticket asks nothing', async () => {
  const page = await openBoard([], [], { workspaces: [workspace('app'), workspace('a&b')] });
  const entry = page.$('open-board');
  assert.equal(entry.getAttribute('href'), '#board');
  choose(page, 'a&b');
  page.$('board-search').value = 'fix it';
  page.$('board-search').dispatch('input');
  assert.equal(entry.getAttribute('href'), '#board?ws=a%26b&q=fix+it');
  page.$('open-new-ticket').click();
  page.$('ticket-title').value = 'Half a thought';
  assert.equal(entry.getAttribute('href'), '#board?ws=a%26b&q=fix+it', 'kept on another page');
  page.$('open-settings').click();
  const browsers = [{ button: 0, ctrlKey: true }, { button: 0, metaKey: true }, { button: 0, shiftKey: true }, { button: 0, altKey: true }, { button: 1 }];
  for (const event of browsers) {
    assert.notEqual(menuItem(page, 'skills').dispatch('click', event).defaultPrevented, true);
    assert.deepEqual([page.$('settings-menu').hidden, page.$('nt-discard').hidden, page.location.hash], [false, true, '#new-ticket'], JSON.stringify(event));
  }
  for (const event of browsers) {
    assert.notEqual(entry.dispatch('click', event).defaultPrevented, true);
    // On another entry it is a click outside the menu.
    assert.deepEqual([page.$('settings-menu').hidden, page.$('nt-discard').hidden, page.location.hash], [true, true, '#new-ticket'], JSON.stringify(event));
  }
  assert.equal(entry.dispatch('click', { button: 0 }).defaultPrevented, true);
  assert.equal(page.$('nt-discard').hidden, false);
  page.$('nt-discard-ok').click();
  assert.equal(page.location.hash, '#board?ws=a%26b&q=fix+it');
});

test('board client: the menu Settings by keys: Down and Up open it on the first and the last item, move and go round, Home and End, Escape closes it with the focus back; one of it and the panel about the health is open', async () => {
  const page = await openBoard([], []);
  const button = page.$('open-settings');
  const items = page.$('settings-menu').querySelectorAll('[role="menuitem"]');
  const at = (): number => items.indexOf(page.document.activeElement!);
  const open = (): [boolean, string | null] => [!page.$('settings-menu').hidden, button.getAttribute('aria-expanded')];
  assert.deepEqual([open(), items.length, items.map((item) => item.getAttribute('tabindex'))], [[false, 'false'], 5, ['-1', '-1', '-1', '-1', '-1']]);
  button.focus();
  page.key('ArrowDown');
  assert.deepEqual([open(), at()], [[true, 'true'], 0]);
  const seen = ['ArrowDown', 'ArrowUp', 'ArrowUp', 'ArrowDown', 'End', 'Home'].map((key) => (page.key(key), at()));
  assert.deepEqual(seen, [1, 0, 4, 0, 4, 0]);
  page.key('Escape');
  assert.deepEqual([open(), page.document.activeElement, page.location.hash], [[false, 'false'], button, '#board']);
  page.key('ArrowUp');
  assert.equal(at(), 4);
  // Tab closes it and lets the browser go on from the button.
  assert.notEqual(page.key('Tab')?.defaultPrevented, true);
  assert.deepEqual([open(), page.document.activeElement], [[false, 'false'], button]);
  button.click();
  page.key('ArrowDown');
  page.key(' ');
  assert.deepEqual([open(), page.location.hash], [[false, 'false'], '#workflows']);

  // The panel about the health closes when the menu opens, and the other way round.
  await visit(page, '#board');
  page.$('health-light').click();
  assert.equal(page.$('health-panel').hidden, false);
  button.focus();
  page.key('ArrowDown');
  assert.deepEqual([page.$('health-panel').hidden, open(), at()], [true, [true, 'true'], 0]);
  page.$('health-light').click();
  assert.deepEqual([page.$('health-panel').hidden, open()], [false, [false, 'false']]);
  page.key('Escape');
  assert.deepEqual([page.$('health-panel').hidden, page.location.hash], [true, '#board']);
});

test('board client: a redraw keeps the open menu, its focus and the options of both selects; the entry Worklog that goes while it has the focus gives it to Settings', async () => {
  let on = true;
  const page = await openBoard([job('T-1', 'working')], [], { workspaces: [workspace('app'), workspace('web')], answers: { 'api/worklog': () => WORKLOG(on) } });
  const options = (): FakeElement[] => ['workspace-filter', 'page-select'].flatMap((id) => page.$(id).querySelectorAll('option'));
  const before = options();
  page.$('open-settings').click();
  page.key('End');
  const redraw = async (): Promise<void> => {
    page.streams.at(-1)!.emit('jobs', { jobs: [job('T-1', 'working'), job('T-2', 'working')], landings: [] });
    page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('app'), workspace('web')] });
    await page.flush();
  };
  await redraw();
  assert.deepEqual([page.$('settings-menu').hidden, page.document.activeElement], [false, menuItem(page, 'worklog')]);
  assert.deepEqual(options().map((option, index) => option === before[index]), before.map(() => true));
  // The workspaces stand there by their names alone.
  assert.deepEqual(page.$('workspace-filter').children.map((option) => option.textContent), ['All workspaces', 'app', 'web']);
  for (const id of ['workspace-filter', 'page-select']) {
    page.$(id).focus();
    await redraw();
    assert.equal(page.document.activeElement, page.$(id));
  }
  // A workspace more and one less: the others keep their options.
  page.streams.at(-1)!.emit('workspaces', { workspaces: [workspace('api'), workspace('web')] });
  await page.flush();
  const after = page.$('workspace-filter').querySelectorAll('option');
  assert.deepEqual([after.map((option) => option.value), after[2] === before[2]], [['', 'api', 'web'], true]);

  for (const hash of ['#board', '#worklog']) {
    on = true;
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await redraw();
    page.$('open-worklog').focus();
    on = false;
    await redraw();
    assert.deepEqual([page.$('open-worklog').hidden, page.document.activeElement, page.location.hash], [true, page.$('open-settings'), hash]);
  }
});

test('board client: the menu Settings says how each part stands: while it loads, when it was read, and when the read failed; a line that cannot be read again keeps its words', async () => {
  const lines = (page: Page): string[] => ['workspaces', 'workflows', 'skills', 'digest', 'worklog'].map((part) => page.$(`menu-${part}`).textContent);
  let worklog: unknown;
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [], landings: [] } : path === 'api/worklog' ? worklog : undefined));
  page.location.hash = '#board';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  assert.deepEqual(lines(page), ['Loading…', 'Loading…', 'Loading…', 'Loading…', 'Loading…']);
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [], landings: [] });
  // The start's read of the workspaces failed, and the worklog's.
  page.requests.filter((request) => request.path === 'api/worklog').at(-1)!.respond(500, '');
  stream.emit('dashboard-load-error', { kind: 'workspaces' });
  await page.flush();
  assert.deepEqual(lines(page), ['Could not be read', 'Could not be read', 'Loading…', 'Could not be read', 'Could not be read']);
  // The next event brings them all, but for an unreadable schedule.
  worklog = WORKLOG(true);
  stream.emit('workspaces', { workspaces: [], digest: null });
  await page.flush();
  assert.deepEqual(lines(page), ['None yet', 'None yet', 'Loading…', 'Could not be read', 'On, 7h 30m a day']);
  stream.emit('workspaces', { workspaces: [workspace('app')], digest: { times: ['06:25', '12:00'], weekdays_only: true, language: 'English' } });
  await page.flush();
  assert.deepEqual(lines(page), ['1 workspace', 'In 1 workspace', 'Loading…', '06:25, 12:00', 'On, 7h 30m a day']);
  // Unreadable again: the words stay.
  worklog = undefined;
  stream.emit('workspaces', { workspaces: [workspace('app'), workspace('web')], digest: null });
  await page.flush();
  page.requests.filter((request) => request.path === 'api/worklog').at(-1)!.respond(500, '');
  await page.flush();
  assert.deepEqual(lines(page), ['2 workspaces', 'In 2 workspaces', 'Loading…', '06:25, 12:00', 'On, 7h 30m a day']);
  worklog = WORKLOG(false);
  stream.emit('workspaces', { workspaces: [workspace('app')], digest: { times: [], weekdays_only: true, language: 'English' } });
  await page.flush();
  assert.deepEqual(lines(page), ['1 workspace', 'In 1 workspace', 'Loading…', 'Not scheduled', 'Off']);
});

test('board client: the entry Board and the page select lead to the Board, the entry always to its heading, also from a page that a card opened; a way back goes to the opening card; Escape stays on the Board', async () => {
  const page = await openBoard([job('T-1', 'needs_human')], [ticket('app/P-1', { planner_waiting_since: minutesAgo(3) })]);
  const pages = page.$('page-select');
  const at = (): [string, string[], string] => [page.location.hash, currentTabs(page), pages.value];
  const heading = page.$('board-title');
  for (const [key, opened] of [['app/T-1', '#app/T-1'], ['app/P-1', '#app/P-1/ticket']] as const) {
    card(page, key).focus();
    page.key('Enter');
    await page.flush();
    assert.equal(page.location.hash, opened);
    page.$('open-board').click();
    assert.deepEqual([at(), page.document.activeElement], [['#board', ['open-board'], 'board'], heading], key);
    card(page, key).focus();
    page.key('Enter');
    await page.flush();
    page.document.activeElement = null;
    page.key('Escape');
    assert.deepEqual([at(), page.document.activeElement], [['#board', ['open-board'], 'board'], card(page, key)], key);
  }
  // On the Board itself the entry takes the focus to the heading; Escape changes nothing.
  page.$('open-board').click();
  assert.equal(page.document.activeElement, heading);
  page.key('Escape');
  assert.deepEqual([page.$('board').hidden, page.location.hash], [false, '#board']);
  pages.value = 'settings/workspaces';
  pages.dispatch('change');
  assert.deepEqual([page.$('settings').hidden, page.$('board').hidden, at()], [false, true, ['#settings/workspaces', ['open-settings'], 'settings/workspaces']]);
  page.document.activeElement = null;
  page.key('Escape');
  assert.deepEqual([page.$('settings').hidden, page.$('board').hidden, at(), page.document.activeElement], [true, false, ['#board', ['open-board'], 'board'], heading]);
  // Filtered, its address and the way back from a job keep the choice and the search.
  choose(page, 'app');
  search(page, 't-1');
  card(page, 'app/T-1').click();
  await page.flush();
  assert.equal(page.$('open-board').getAttribute('href'), '#board?ws=app&q=t-1');
  page.document.activeElement = null;
  page.key('Escape');
  assert.deepEqual([page.location.hash, page.$('workspace-filter').value, page.$('board-search').value, page.document.activeElement], ['#board?ws=app&q=t-1', 'app', 't-1', card(page, 'app/T-1')]);
});

const DAY_MS = 86_400_000;
// A Date frozen at clock.now, which the test moves: Date.now() and new Date() read it.
function frozenDate(clock: { now: number }): DateConstructor {
  return class FrozenDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(clock.now);
      } else {
        super(...(args as [number]));
      }
    }

    static override now(): number {
      return clock.now;
    }
  } as DateConstructor;
}
// The page's pending timers of exactly ms.
const pendingAt = (page: Page, ms: number) => page.timers.filter((timer) => timer.ms === ms && !timer.fired && !timer.cleared);

test('board client: Needs you groups what waits by the action it needs, oldest first (a tie by key): Decide (stops, aborts of the last 7 days), Review, In your checkout; the older abort and the failed job are folded; the facts and the notes of a card there', async () => {
  const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();
  const jobs = [
    job('N', 'needs_human', { updated_at: minutesAgo(30), error: { code: 'max_turns', message: 'x' } }),
    job('X', 'aborted', { updated_at: daysAgo(2) }),
    job('Y', 'aborted', { updated_at: daysAgo(8) }),
    job('R', 'ready_for_human_review', { updated_at: minutesAgo(90), iteration: 2, cost_usd: 1.5, pending_review_comments: 2, handoff_skipped: { code: 'dirty', message: 'The checkout has changes.' } }),
    { ...job('H', 'handed_over', { updated_at: minutesAgo(10), prepared_commit: 'a'.repeat(40) }), workspace: 'web' },
    job('Z', 'needs_human', { updated_at: minutesAgo(20), iteration: 0, cost_usd: 0, pending_review_comments: 1, error: { code: 'max_turns', message: 'z' } }),
    // At a workflow step before the first change that the server gives no place: no round and no step.
    job('S', 'needs_human', { updated_at: minutesAgo(15), iteration: 0, early_step: true, cost_usd: 0.25, error: { code: 'own_step_failed', message: 'x' } }),
    job('P', 'paused', { updated_at: minutesAgo(5), iteration: 0, cost_usd: 0, paused: { from: 'working', step: 'turn', at: minutesAgo(5) } }),
    job('W', 'working', { updated_at: minutesAgo(120) }), job('F', 'failed', { updated_at: minutesAgo(200), cost_usd: 0, pending_review_comments: 1 }), job('D', 'pushed', { updated_at: minutesAgo(200) }),
    job('G', 'ready_for_human_review', { updated_at: minutesAgo(100), landing: 'merging' }),
  ];
  const page = await openBoard(jobs, [], { workspaces: [workspace('app'), workspace('web')] });
  assert.deepEqual([waits(page), youCounts(page)], [[null, ['app/X', 'app/N', 'app/Z', 'app/S'], ['app/R'], ['web/H']], ['6', '6', '(6) Board · Software Factory']]);
  assert.deepEqual(groups(page, 'you').slice(3), ['Stopped, restart or archive 2 (folded)', 'Pushed, waits for the merge 1 (folded)']);
  // One button each, where the next step is; the facts and notes of a card.
  const act = (key: string) => buttons(card(page, key)).map((element) => [element.textContent, element.dataset.open, element.dataset.screen, element.dataset.focus]);
  assert.deepEqual(['app/R', 'web/H', 'app/X', 'app/N'].map(act), [
    [['Review', 'app/R', 'mr', undefined]], [['Review', 'web/H', 'mr', undefined]], [['Decide', 'app/X', undefined, 'composer']],
    [['Decide', 'app/N', undefined, 'composer']],
  ]);
  const r = card(page, 'app/R');
  assert.deepEqual([r.dataset.open, part(r, 'key')!.textContent, part(r, 'wschip')!.textContent, part(r, 'age')!.textContent, part(r, 'title')!.textContent, part(r, 'say')!.textContent],
    ['app/R', 'R', 'app', '1 h', 'Title of R', 'Review']);
  assert.deepEqual([facts(r), metas(r)], ['2 comments not sent · 2 rounds · $1.50', ['Not handed over to your checkout: The checkout has changes.']]);
  // Zero rounds and a zero cost are shown; a cost not known is left out, and so is a count without comments.
  assert.deepEqual(['app/Z', 'app/X', 'app/S', 'web/H'].map((key) => [facts(card(page, key)), metas(card(page, key))]), [['1 comment not sent · 0 rounds · $0.00', []], ['1 round', []], ['$0.25', []], ['1 round', []]]);
  // The folded cards say none of these.
  groupHead(page, 'you:stopped').click();
  groupHead(page, 'working:paused').click();
  assert.deepEqual(['app/F', 'app/Y', 'app/P'].map((key) => [facts(card(page, key)), metas(card(page, key))]), [[undefined, []], [undefined, []], [undefined, ['Paused by you during round 1']]]);
  assert.deepEqual(groupKeys(page, 'you:stopped'), ['app/F', 'app/Y'], 'the newest first in a folded group');
  // A cost with a part that is not known says so; one not known at all is still left out.
  page.streams.at(-1)!.emit('jobs', { jobs: jobs.map((row) => (row.ticket === 'R' || row.ticket === 'X' ? { ...row, cost_complete: false } : row)), landings: [] });
  assert.deepEqual([facts(card(page, 'app/R')), facts(card(page, 'app/X'))], ['2 comments not sent · 2 rounds · at least $1.50', '1 round']);
  // Review opens the Merge request screen; Board › R, Board goes to the Board, the focus on its card.
  button(card(page, 'app/R'), 'Review')!.click();
  await page.flush();
  assert.deepEqual([onJobPage(page), page.location.hash, page.$('jhead').children[0]!.textContent, page.document.title], [true, '#app/R/mr', 'Board›R', '(6) R · Software Factory']);
  page.$('jhead').querySelector('[data-back]')!.click();
  assert.deepEqual([onJobPage(page), page.location.hash, page.document.activeElement], [false, '#board', card(page, 'app/R')]);
  // The open job leaving goes to the Board; without its card the focus is on the heading.
  card(page, 'app/N').click();
  await page.flush();
  const at = minutesAgo(20);
  page.streams.at(-1)!.emit('jobs', { jobs: [job('B', 'needs_human', { updated_at: at }), job('A', 'needs_human', { updated_at: at })], landings: [] });
  assert.deepEqual([onJobPage(page), page.location.hash, page.document.activeElement], [false, '#board', page.$('board-title')]);
  assert.deepEqual(waits(page), [null, ['app/A', 'app/B'], null, null]);
  // Nothing waits: the heading and its count alone.
  page.streams.at(-1)!.emit('jobs', { jobs: [], landings: [] });
  assert.deepEqual([page.$('list-you').children.length, youCounts(page)], [0, ['0', null, 'Board · Software Factory']]);
  // Every value is text.
  page.streams.at(-1)!.emit('jobs', { jobs: [job('E', 'needs_human', { title: '<script>alert(1)</script>' })], landings: [] });
  assert.deepEqual([part(card(page, 'app/E'), 'title')!.textContent, page.$('cols').all().some((element) => element.tagName === 'SCRIPT')], ['<script>alert(1)</script>', false]);
});

test('board client: an abort waits in Decide for exactly 7 days, then the timer at its cutoff moves it to the folded stopped group, also with Stats open; the focus on it goes to the group\'s button', async () => {
  const clock = { now: Date.now() };
  const aborted = job('U', 'aborted', { updated_at: new Date(clock.now - 7 * DAY_MS).toISOString() });
  for (const hash of ['#board', '#stats']) {
    clock.now = Date.parse(aborted.updated_at) + 7 * DAY_MS;
    const page = await openBoard([aborted], [], { hash, globals: { Date: frozenDate(clock) } });
    assert.deepEqual([waits(page), youCounts(page).slice(0, 2)], [[null, ['app/U'], null, null], ['1', '1']]);
    if (hash === '#board') {
      card(page, 'app/U').focus();
    }
    const [cutoff] = pendingAt(page, 1);
    assert.ok(cutoff);
    clock.now += 1;
    cutoff.fire();
    assert.deepEqual([waits(page), groups(page, 'you'), youCounts(page).slice(0, 2)], [[null, null, null, null], ['Stopped, restart or archive 1 (folded)'], ['0', null]]);
    assert.equal(page.document.title, hash === '#board' ? 'Board · Software Factory' : 'Stats · Software Factory');
    if (hash === '#board') {
      assert.equal(page.document.activeElement, groupHead(page, 'you:stopped'));
      // Open, the group gives the focus to the card; a redraw keeps it there.
      groupHead(page, 'you:stopped').click();
      card(page, 'app/U').focus();
      page.streams.at(-1)!.emit('jobs', { jobs: [aborted], landings: [] });
      assert.equal(page.document.activeElement, card(page, 'app/U'));
    }
  }
});

test('board client: in an auto_land workspace a connected coordinator has the stops and recent aborts, oldest first, under Working after the running jobs and before Paused, counted there; a stop only the user decides stays; quiet past 2 h, a request unanswered for 2 min, and back on a new status, also with Stats open', async () => {
  const clock = { now: Date.now() };
  const ago = (ms: number): string => new Date(clock.now - ms).toISOString();
  const EMPTY = { version: 1, status: null, questions: [], link: null, next_question: 1, status_requested_at: null };
  let coordinator: Record<string, unknown> = EMPTY;
  const sf = (ticket: string, state: string, extra: Record<string, unknown> = {}) => ({ ...job(ticket, state, { updated_at: ago(60_000), ...extra }), workspace: 'software-factory' });
  const jobs = [
    sf('S-1', 'needs_human', { error: { code: 'max_turns', message: 'x' } }),
    // Two user-only stops: failed tests on an old run and an unmet quality floor.
    sf('S-2', 'needs_human', { error: { code: 'tests_failed', message: 'x' }, home_user_only: true }),
    sf('S-5', 'needs_human', { error: { code: 'workflow_floor_unmet', message: 'x' }, home_user_only: true }),
    sf('S-3', 'aborted', { updated_at: ago(DAY_MS) }),
    sf('S-4', 'ready_for_human_review'), sf('S-6', 'failed'), sf('S-7', 'aborted', { updated_at: ago(8 * DAY_MS) }),
    sf('W-1', 'working'), sf('P-1', 'paused', { paused: { from: 'working', step: 'turn', at: ago(60_000) } }),
    { ...job('A-1', 'needs_human', { updated_at: ago(120_000) }), workspace: 'app' },
  ];
  const page = await openBoard(jobs, [], {
    workspaces: [{ ...workspace('software-factory'), auto_land: true }, workspace('app')], globals: { Date: frozenDate(clock) },
    answers: { 'api/coordinator': () => coordinator },
  });
  const reads = (): number => page.requests.filter((request) => request.path === 'api/coordinator').length;
  // Decide, Review, With the coordinator; the three counts and Working's.
  const ALL = [['software-factory/S-3', 'app/A-1', 'software-factory/S-1', 'software-factory/S-2', 'software-factory/S-5'], ['software-factory/S-4'], null, '6', '6', '(6)', '2'];
  const OWNED = [['app/A-1', 'software-factory/S-2', 'software-factory/S-5'], ['software-factory/S-4'], ['software-factory/S-3', 'software-factory/S-1'], '4', '4', '(4)', '4'];
  const shown = (): unknown[] => {
    const [heading, badge, title] = youCounts(page);
    return [groupKeys(page, 'you:decide'), groupKeys(page, 'you:review'), groupKeys(page, 'working:coordinator'), heading, badge, title.split(' ')[0], page.$('count-working').textContent];
  };
  const changed = async (state: Record<string, unknown>): Promise<void> => {
    coordinator = state;
    page.streams.at(-1)!.emit('coordinator', {});
    await page.flush();
  };
  // No status: disconnected, everything waits for the user. The page reads the state once for each event.
  assert.deepEqual([shown(), reads()], [ALL, 1]);
  await changed(EMPTY);
  assert.deepEqual([shown(), reads()], [ALL, 2]);
  // Connected: its stops and recent aborts stand with the coordinator and are not counted as waiting.
  const connectedAt = clock.now;
  await changed({ ...EMPTY, status: { text: 'Landing SF-1', at: ago(0) } });
  assert.deepEqual(shown(), OWNED);
  assert.deepEqual([groups(page, 'working'), groups(page, 'you')], [['-', 'With the coordinator 2', 'Paused 1 (folded)'], ['Decide 3', 'Review 1', 'Stopped, restart or archive 2 (folded)']]);
  // A choice of a workspace: Working counts what shows there.
  choose(page, 'app');
  assert.deepEqual([groups(page, 'working'), page.$('count-working').textContent, page.$('count-you').textContent], [[], '0', '1 of 4']);
  choose(page, '');
  // Exactly 2 hours old is still connected; past it, the timer at the cutoff gives them back, also with Stats open.
  clock.now = connectedAt + 2 * 3600_000;
  page.streams.at(-1)!.emit('jobs', { jobs, landings: [] });
  assert.deepEqual(shown(), OWNED);
  const [quiet] = pendingAt(page, 2 * 3600_000 + 1);
  assert.ok(quiet);
  page.$('open-stats').click();
  await page.flush();
  clock.now += 1;
  quiet.fire();
  assert.deepEqual([shown(), page.document.title], [ALL, '(6) Stats · Software Factory']);
  // A new status: connected again. A request for a status newer than it: connected for 2 minutes.
  const statusAt = clock.now;
  await changed({ ...EMPTY, status: { text: 'Back', at: ago(0) } });
  assert.deepEqual([shown(), page.document.title], [OWNED, '(4) Stats · Software Factory']);
  clock.now += 30_000;
  await changed({ ...EMPTY, status: { text: 'Back', at: new Date(statusAt).toISOString() }, status_requested_at: ago(0) });
  const requested = clock.now;
  clock.now = requested + 2 * 60_000 - 1;
  page.streams.at(-1)!.emit('jobs', { jobs, landings: [] });
  assert.deepEqual(shown(), OWNED);
  const [expiry] = pendingAt(page, 2 * 60_000);
  assert.ok(expiry);
  clock.now = requested + 2 * 60_000;
  expiry.fire();
  assert.deepEqual([shown(), page.document.title], [ALL, '(6) Stats · Software Factory']);
  page.$('open-board').click();
  // The status that answers the request: connected again; a status time that does not parse is not.
  await changed({ ...EMPTY, status: { text: 'Answered', at: ago(0) } });
  assert.deepEqual(shown(), OWNED);
  await changed({ ...EMPTY, status: { text: 'Odd', at: 'not a time' } });
  assert.deepEqual(shown(), ALL);
  // A reconnect of the stream reads the state again (the server sends a coordinator event on connect).
  coordinator = { ...EMPTY, status: { text: 'Again', at: ago(0) } };
  const before = reads();
  page.streams.at(-1)!.emit('error');
  page.tick(3000);
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('coordinator', {});
  await page.flush();
  assert.deepEqual([shown(), reads()], [OWNED, before + 1]);
});

test('board client: the visible page reads api/workspaces on its minute tick, so the Board follows auto_land in the registry; a workspaces event during the read wins; a hidden page reads nothing', async () => {
  const intervals: Array<() => void> = [];
  const sfOn = { ...workspace('software-factory'), auto_land: true as const };
  const sfOff = workspace('software-factory');
  let registry: unknown = { workspaces: [sfOn] };
  const page = await openBoard([{ ...job('S-1', 'needs_human'), workspace: 'software-factory' }], [], {
    workspaces: [sfOn],
    globals: { setInterval: (run: () => void) => intervals.push(run) },
    answers: { 'api/coordinator': () => ({ status: { text: 'x', at: new Date().toISOString() }, questions: [], link: null, status_requested_at: null }), 'api/workspaces': () => registry },
  });
  const reads = (): number => page.requests.filter((request) => request.path === 'api/workspaces').length;
  const placed = (): Array<string[] | null> => [groupKeys(page, 'you:decide'), groupKeys(page, 'working:coordinator')];
  const [WITH_USER, WITH_COORDINATOR] = [[['software-factory/S-1'], null], [null, ['software-factory/S-1']]];
  assert.deepEqual([placed(), intervals.length], [WITH_COORDINATOR, 1]);
  // auto_land turned off in the registry: the next tick shows the stop.
  registry = { workspaces: [sfOff] };
  intervals[0]!();
  await page.flush();
  assert.deepEqual([placed(), reads()], [WITH_USER, 1]);
  // Turned on again, but a workspaces event (off) comes while the read is out: the event wins.
  registry = { workspaces: [sfOn] };
  intervals[0]!();
  page.streams.at(-1)!.emit('workspaces', { workspaces: [sfOff] });
  await page.flush();
  assert.deepEqual([placed(), reads()], [WITH_USER, 2]);
  // The next tick reads it.
  intervals[0]!();
  await page.flush();
  assert.deepEqual([placed(), reads()], [WITH_COORDINATOR, 3]);
  page.document.visibilityState = 'hidden';
  intervals[0]!();
  await page.flush();
  assert.equal(reads(), 3);
});

test('board client: a hold of the queue by a usage limit reset or an automatic landing is not the user\'s, and has Release', async () => {
  const held = (reason: string, manual: boolean) => ({ ...QUEUE, held: true, hold_reason: reason, manual_hold: manual });
  const page = await openBoard([], [], { queue: held('Wait for the release', true) });
  assert.equal(page.$('qstatus').textContent, 'Held by you: Wait for the release');
  for (const reason of ['usage limit reset; release the queue to go on', 'auto_land:software-factory/SF-1 0123456789ab holds the run queue until its update\'s outcome is applied', 'auto_land:software-factory/SF-1 The update failed: smoke_failed']) {
    page.streams.at(-1)!.emit('tickets', ticketsEvent([], { queue: held(reason, false) }));
    assert.deepEqual([page.$('queue-hold').textContent, page.$('qstatus').textContent], ['Release the queue', `Held: ${reason}`], reason);
  }
});

test('board client: with the coordinator a job\'s card keeps each thing on a line of its own, with its own button and no mark of the user; without it the same facts stand beside the reason', async () => {
  const sf = (ticket: string, extra: Record<string, unknown>) => ({ ...job(ticket, 'needs_human', { error: { code: 'max_turns', message: `x of ${ticket}` }, ...extra }), workspace: 'sf' });
  const place = { id: 'score', kind: 'skill', state: 'failed', visits: 2, number: 3, total: 7 };
  const jobs = [
    sf('A', { updated_at: minutesAgo(9), iteration: 2, cost_usd: 0, pending_review_comments: 2, handoff_skipped: { message: 'The checkout has changes.' }, task_changed: true }),
    sf('B', { updated_at: minutesAgo(8), iteration: 0, early_step: true, own_step: place, cost_usd: 0.5, error: { code: 'own_step_failed', message: 'x' } }),
    sf('C', { updated_at: minutesAgo(7), iteration: 0, early_step: true, error: { code: 'own_step_failed', message: 'y' } }),
    sf('D', { updated_at: minutesAgo(6), iteration: 1, cost_usd: 1.5, cost_complete: false }),
  ];
  const notes = ['Not handed over to your checkout: The checkout has changes.', 'The plan changed since the ticket started'];
  const own = [
    ['waiting 9 min', undefined, ['2 rounds · $0.00', ...notes, '2 review comments not sent'], ['Open the decision']], ['waiting 8 min', undefined, ['step 3 of 7 · $0.50'], ['Open the ticket']],
    ['waiting 7 min', undefined, [], ['Open the ticket']], ['waiting 6 min', undefined, ['1 round · at least $1.50'], ['Open the decision']],
  ];
  const yours = [
    ['9 min', '2 comments not sent · 2 rounds · $0.00', notes, ['Decide']], ['8 min', 'step 3 of 7 · $0.50', [], ['Decide']], ['7 min', undefined, [], ['Decide']], ['6 min', '1 round · at least $1.50', [], ['Decide']],
  ];
  const status = { text: 'x', at: new Date().toISOString() };
  for (const connected of [true, false]) {
    const lines = connected ? own : yours;
    const page = await openBoard(jobs, [], { workspaces: [{ ...workspace('sf'), auto_land: true }], answers: { 'api/coordinator': () => coordinatorState({ status: connected ? status : null }) } });
    const group = connected ? 'working:coordinator' : 'you:decide';
    assert.deepEqual(groupKeys(page, group), ['sf/A', 'sf/B', 'sf/C', 'sf/D'], group);
    assert.deepEqual(['sf/A', 'sf/B', 'sf/C', 'sf/D'].map((key) => [part(card(page, key), 'age')!.textContent, facts(card(page, key)), metas(card(page, key)), actions(card(page, key))]), lines, group);
    // Neither has the code of the error.
    assert.deepEqual(jobs.map((row) => [part(card(page, `sf/${row.ticket}`), 'youdot') !== undefined, card(page, `sf/${row.ticket}`).classList.contains('you'), part(card(page, `sf/${row.ticket}`), 'tag')]), jobs.map(() => [!connected, !connected, undefined]), group);
  }
});

// A question of the coordinator, and Answer's cards as they show: a question's ID, or a plan's key.
const question = (id: string, at: unknown, text = `Text of ${id}`) => ({ id, text, ...(at === undefined ? {} : { at }) });
const questionCards = (page: Page): FakeElement[] => page.$('list-you').all().filter((item) => isCard(item) && item.dataset.question !== undefined);
const questionOf = (page: Page, id: string): FakeElement => questionCards(page).find((item) => item.dataset.question === id)!;

test('board client: Answer holds the questions and the waiting plans, oldest first; at one time a question before a plan, q2 before q10, plans by key; questions without a readable time come last with "waiting" and no age', async () => {
  const at = minutesAgo(20);
  const questions = [question('q10', at), question('q12', 'yesterday'), question('q2', at), question('q3', undefined), question('q11', minutesAgo(5)), question('q1', minutesAgo(1)), question('q2', minutesAgo(60)), { id: 'q9' }, 'odd'];
  const tickets = [ticket('web/P', { planner_waiting_since: at }), ticket('app/P', { planner_waiting_since: at, queue_position: 1 }), ticket('app/O', { planner_waiting_since: minutesAgo(30) })];
  const page = await openBoard([], tickets, { workspaces: [workspace('app'), workspace('web')], queue: QUEUE, answers: { 'api/coordinator': () => coordinatorState({ questions }) } });
  assert.deepEqual(waits(page), [['app/O', 'q2', 'q10', 'app/P', 'web/P', 'q11', 'q1', 'q3', 'q12'], null, null, null]);
  assert.deepEqual(youCounts(page), ['9', '9', '(9) Board · Software Factory']);
  assert.deepEqual(['q2', 'q3', 'q12'].map((id) => [part(questionOf(page, id), 'age')!.textContent, part(questionOf(page, id), 'age')!.getAttribute('title') !== null]), [['20 min', true], ['waiting', false], ['waiting', false]]);
});

test('board client: a card of Needs you says its wait in one unit, minutes, hours or days, cut down to whole ones', async () => {
  const clock = { now: Date.now() };
  const waited: Array<[ticket: string, minutes: number, words: string]> = [
    ['A', 0, '0 min'], ['B', 28, '28 min'], ['C', 59.9, '59 min'], ['D', 60, '1 h'], ['E', 90, '1 h'], ['F', 24 * 60 - 1, '23 h'], ['G', 24 * 60, '1 day'], ['H', 3 * 24 * 60 + 5, '3 days'],
  ];
  const page = await openBoard(waited.map(([ticket, minutes]) => job(ticket, 'ready_for_human_review', { updated_at: new Date(clock.now - minutes * 60_000).toISOString() })), [], { globals: { Date: frozenDate(clock) } });
  assert.deepEqual(waited.map(([ticket]) => part(card(page, `app/${ticket}`), 'age')!.textContent), waited.map(([, , words]) => words));
});

test('board client: Answer holds the questions of jobs too, by the time of their stop: a step\'s first sentence with its place, the whole question at a used-up cap and the Implementer\'s; a line about the last answer is a notice; Answer leads to the controls', async () => {
  const step = { iteration: 0, early_step: true, home_user_only: true, cost_usd: 0.5 };
  const cap = 'The step listen sent the work back to score 2 times, the most this workflow allows. Is its result good enough to go on?';
  const jobs = [
    job('S', 'needs_human', { ...step, updated_at: minutesAgo(50), own_step: { id: 'go_on', kind: 'question', state: 'asks', visits: 2, number: 3, total: 7 }, error: { code: 'workflow_question', message: 'The step go_on asks: Is v1.2 of the text good? Say why, please.\nThe last answer could not be saved.' } }),
    job('K', 'needs_human', { ...step, updated_at: minutesAgo(30), own_step: { id: 'listen', kind: 'command', state: 'asks', capped: true, visits: 2, number: 2, total: 3 }, error: { code: 'workflow_edge_question', message: `${cap}\nThe last answer could not be saved.` } }),
    job('I', 'needs_human', { updated_at: minutesAgo(10), cost_usd: 2, error: { code: 'implementer_question', message: 'The Implementer changed nothing and asks: Which one?' } }),
    // A question after Implement has no place in a workflow, so its card says the rounds.
    job('T', 'needs_human', { updated_at: 'yesterday', iteration: 2, home_user_only: true, error: { code: 'workflow_question', message: 'The step like_it asks: Shall it go out' } }),
    job('D', 'needs_human', { updated_at: minutesAgo(60), error: { code: 'max_turns', message: 'x' } }),
  ];
  const questions = [question('q1', minutesAgo(40)), question('q2', jobs[2]!.updated_at)];
  const tickets = [ticket('app/P', { planner_waiting_since: minutesAgo(20) }), ticket('app/A', { planner_waiting_since: jobs[2]!.updated_at })];
  const page = await openBoard(jobs, tickets, { answers: { 'api/coordinator': () => coordinatorState({ questions }) } });
  // At one time the coordinator's question comes before the job, and the job before the plan.
  assert.deepEqual([waits(page), groups(page, 'you'), youCounts(page).slice(0, 2)], [[['app/S', 'q1', 'app/K', 'app/P', 'q2', 'app/I', 'app/A', 'app/T'], ['app/D'], null, null], ['Answer 8', 'Decide 1'], ['9', '9']]);
  const said = (key: string): unknown[] => [part(card(page, key), 'say')!.textContent, facts(card(page, key)), metas(card(page, key)), actions(card(page, key)), part(card(page, key), 'age')!.textContent];
  assert.deepEqual(['app/S', 'app/K', 'app/I', 'app/T'].map(said), [
    ['Is v1.2 of the text good?', 'step 3 of 7 · $0.50', ['The last answer could not be saved.'], ['Answer'], '50 min'],
    [cap, 'step 2 of 3 · $0.50', ['The last answer could not be saved.'], ['Answer'], '30 min'],
    ['The Implementer waits for your answer.', '1 round · $2.00', [], ['Answer'], '10 min'],
    ['Shall it go out', '2 rounds', [], ['Answer'], 'waiting'],
  ]);
  // Answer opens the page with the step's two answers, or the reply field of the Implementer.
  for (const [index, key] of [[0, 'app/S'], [1, 'app/K'], [2, 'app/I']] as const) {
    button(card(page, key), 'Answer')!.click();
    await page.flush();
    page.streams.at(-1)!.emit('job', detail(jobs[index]!));
    assert.deepEqual([page.location.hash, page.document.activeElement], [`#${key}`, page.$('msg')], key);
    assert.equal(page.$('stopblock').contains(page.$('msg')), true, key);
    const labels = page.$('stopblock').querySelectorAll('button').map((item) => item.textContent);
    assert.deepEqual(['Yes', 'No', 'Send'].map((label) => labels.includes(label)), index === 2 ? [false, false, true] : [true, true, false], key);
    page.$('jhead').querySelector('[data-back]')!.click();
    assert.equal(page.document.activeElement, card(page, key));
  }
});

test('board client: a connected coordinator has the Implementer\'s question in its workspace; a step\'s question stays in Answer, and without the coordinator both stand there', async () => {
  const sf = (row: Job): Job => ({ ...row, workspace: 'sf' });
  const jobs = [
    sf(job('I', 'needs_human', { updated_at: minutesAgo(9), error: { code: 'implementer_question', message: 'x' } })),
    sf(job('S', 'needs_human', { updated_at: minutesAgo(8), home_user_only: true, error: { code: 'workflow_question', message: 'The step a asks: Good?' } })),
  ];
  let status: unknown = { text: 'x', at: new Date().toISOString() };
  const page = await openBoard(jobs, [], { workspaces: [{ ...workspace('sf'), auto_land: true }], answers: { 'api/coordinator': () => coordinatorState({ status }) } });
  assert.deepEqual([waits(page)[0], groupKeys(page, 'working:coordinator'), youCounts(page)[0]], [['sf/S'], ['sf/I'], '1']);
  status = null;
  page.streams.at(-1)!.emit('coordinator', {});
  await page.flush();
  assert.deepEqual([waits(page), groupKeys(page, 'working:coordinator'), youCounts(page)[0]], [[['sf/I', 'sf/S'], null, null, null], null, '2']);
});

// Stops of one workspace with one code and one message.
const SAME = { code: 'tests_unavailable', message: 'The workspace has no test command.' };
const sameStop = (ticket: string, extra: Record<string, unknown> = {}): Job => job(ticket, 'needs_human', { error: SAME, ...extra });

test('board client: stops with one workspace, code and message share a card: the headline once, a row for each ticket with its own facts and notices; each counts; another message, workspace, alias or unknown code and an abort stand alone', async () => {
  const unusual = 'Out of the usual for its size: $64.10 (usual $19.00)';
  const jobs = [
    sameStop('S-1', { updated_at: minutesAgo(5), cost_usd: 1.5, cost_complete: false, unusual }),
    sameStop('S-2', { updated_at: minutesAgo(3 * 24 * 60 + 9), iteration: 3, cost_usd: 2, pending_review_comments: 1, task_changed: true }),
    sameStop('S-3', { updated_at: minutesAgo(9), cost_usd: 0 }),
    sameStop('M-1', { updated_at: minutesAgo(20), error: { ...SAME, message: `${SAME.message} ` } }),
    { ...sameStop('W-1', { updated_at: minutesAgo(19) }), workspace: 'web' },
    // Two recorded codes of one stop, and two codes that the factory does not know.
    job('L-1', 'needs_human', { updated_at: minutesAgo(18), error: { code: 'mr_text_missing', message: 'x' } }), job('L-2', 'needs_human', { updated_at: minutesAgo(17), error: { code: 'mr_text_invalid', message: 'x' } }),
    job('U-1', 'needs_human', { updated_at: minutesAgo(16), error: { code: 'new_one', message: 'x' } }), job('U-2', 'needs_human', { updated_at: minutesAgo(15), error: { code: 'new_two', message: 'x' } }),
    // Without a message, and an abort that still has the error of its stop.
    job('N-1', 'needs_human', { updated_at: minutesAgo(14), error: { code: 'max_turns', message: '' } }), job('N-2', 'needs_human', { updated_at: minutesAgo(13), error: { code: 'max_turns', message: '' } }),
    job('A-1', 'aborted', { updated_at: minutesAgo(12), error: SAME }),
    // Each at a step of its own.
    ...[['F-1', 'score', 2], ['F-2', 'listen', 4]].map(([ticket, id, number]) => job(ticket as string, 'needs_human', {
      updated_at: minutesAgo(11), iteration: 0, early_step: true, cost_usd: 0.25, own_step: { id, kind: 'skill', state: 'failed', visits: 1, number, total: 7 }, error: { code: 'own_step_failed', message: 'The session ended.' },
    })),
  ];
  const page = await openBoard(jobs, [], { workspaces: [workspace('app'), workspace('web')] });
  // The card stands where its oldest ticket does.
  assert.deepEqual(waits(page), [null, ['app/S-1', 'app/S-2', 'app/S-3', 'app/M-1', 'web/W-1', 'app/L-1', 'app/L-2', 'app/U-1', 'app/U-2', 'app/N-1', 'app/N-2', 'app/A-1', 'app/F-1', 'app/F-2'], null, null]);
  assert.deepEqual([groups(page, 'you'), youCounts(page)], [['Decide 14'], ['14', '14', '(14) Board · Software Factory']]);
  const [same, failed, ...none] = sharedCards(page);
  assert.equal(none.length, 0);
  assert.deepEqual((part(same!, 'row1')!.children as FakeElement[]).map((child) => child.textContent), ['', 'Tests could not run', 'app', '3 days']);
  assert.deepEqual([part(same!, 'said')!.textContent, actions(same!), same!.dataset.key, part(same!, 'tag')], ['3 tickets wait for the same thing', ['Decide'], undefined, undefined]);
  assert.deepEqual(membersShown(same!), [
    ['S-1', 'Title of S-1', '1 round · at least $1.50'], ['S-2', 'Title of S-2', '1 comment not sent · 3 rounds · $2.00'], ['S-3', 'Title of S-3', '1 round · $0.00'],
  ]);
  // The line of the unusual cost and the notices stand in the row of their ticket.
  assert.deepEqual(same!.querySelectorAll('.member').map((row) => [part(row, 'unusual')?.textContent, metas(row)]), [[unusual, []], [undefined, ['The plan changed since the ticket started']], [undefined, []]]);
  assert.deepEqual([part(failed!, 'say')!.textContent, membersShown(failed!)], ['Workflow step failed', [['F-1', 'Title of F-1', 'step 2 of 7 · $0.25'], ['F-2', 'Title of F-2', 'step 4 of 7 · $0.25']]]);
  // A search and the choice of a workspace apply to each ticket: one that is left has its usual card.
  search(page, 'S-2');
  assert.deepEqual([waits(page)[1], sharedCards(page).length, youCounts(page)], [['app/S-2'], 0, ['1 of 14', '14', '(14) Board · Software Factory']]);
  const left = card(page, 'app/S-2');
  assert.deepEqual([part(left, 'title')!.textContent, part(left, 'say')!.textContent, facts(left), part(left, 'age')!.textContent], ['Title of S-2', 'Tests could not run', '1 comment not sent · 3 rounds · $2.00', '3 days']);
  search(page, 'title of s-');
  assert.deepEqual([groups(page, 'you'), part(sharedCards(page)[0]!, 'said')!.textContent], [['Decide 3'], '3 tickets wait for the same thing']);
  search(page, '');
  choose(page, 'web');
  assert.deepEqual([waits(page)[1], sharedCards(page).length], [['web/W-1'], 0]);
});

test('board client: stops of one code whose headlines differ share the words of the code, with the reviewers\' names of the page', async () => {
  const shown = async (code: string): Promise<string[]> => {
    const page = await openBoard([['F-1', 'score'], ['F-2', 'listen']].map(([ticket, id], index) => job(ticket!, 'needs_human', {
      own_step: { id, kind: 'skill', state: 'failed', visits: 1, number: index + 1, total: 7 }, error: { code, message: 'It ended.' },
    })), []);
    return sharedCards(page).map((shared) => part(shared, 'say')!.textContent);
  };
  assert.deepEqual(await shown('gate_failed'), ['Codex check gave no verdict']);
  assert.deepEqual(await shown('review_failed'), ['Claude\'s review could not run']);
});

test('board client: a shared card: rows by key with numbers as numbers, Decide and the common area lead to the first; j and k stop at it once, also from a row; a row marks its own dependencies, a chip reaches it; the way back and a redraw keep the ticket', async () => {
  const jobs = ['T-10', 'T-2', 'A', 'T-02'].map((ticket, index) => sameStop(ticket, { updated_at: minutesAgo(40 - index) }));
  const other = job('Z', 'needs_human', { updated_at: minutesAgo(1), error: { code: 'max_turns', message: 'x' } });
  const tickets = [ticket('app/Q-1', { queue_position: 1, lands_after: [dep('app/T-02', 'running')] }), ticket('app/Q-2', { queue_position: 2 })];
  const page = await openBoard([...jobs, other], tickets, { queue: QUEUE, jobLandsAfter: [{ workspace: 'app', ticket: 'T-02', lands_after: [dep('app/T-10', 'running')] }] });
  const shared = (): FakeElement => sharedCards(page)[0]!;
  const at = (): FakeElement | null => page.document.activeElement;
  const redraw = (rows: Job[]): void => page.streams.at(-1)!.emit('jobs', { jobs: rows, landings: [] });
  assert.deepEqual(groupKeys(page, 'you:decide'), ['app/A', 'app/T-02', 'app/T-2', 'app/T-10', 'app/Z']);
  assert.deepEqual([shared().dataset.open, button(shared(), 'Decide')!.dataset.open], ['app/A', 'app/A']);
  // The keys: past the rows, and from a row on from its card. Q-1 is the last one before Needs you.
  card(page, 'app/Q-1').focus();
  for (const [key, expected] of [['j', shared()], ['j', card(page, 'app/Z')], ['k', shared()]] as const) {
    page.key(key);
    assert.equal(at(), expected);
  }
  card(page, 'app/T-2').focus();
  page.key('j');
  assert.equal(at(), card(page, 'app/Z'));
  card(page, 'app/T-2').focus();
  page.key('k');
  assert.equal(at(), card(page, 'app/Q-1'));
  // Enter on the card and a click on its common area open the first ticket; the way back is the card.
  for (const open of [() => { shared().focus(); page.key('Enter'); }, () => part(shared(), 'said')!.click(), () => button(shared(), 'Decide')!.click()]) {
    open();
    await page.flush();
    assert.equal(page.location.hash, '#app/A');
    page.document.activeElement = null;
    page.$('jhead').querySelector('[data-back]')!.click();
    assert.equal(at(), shared());
  }
  // The second row: its own dependency and dependent are outlined, the rest is dimmed.
  const row = card(page, 'app/T-02');
  row.focus();
  row.dispatch('focusin');
  const marks = (item: FakeElement): string => ['rel', 'dim'].filter((name) => item.classList.contains(name)).join(' ');
  assert.deepEqual([...['app/A', 'app/T-02', 'app/T-2', 'app/T-10', 'app/Z', 'app/Q-1', 'app/Q-2'].map((key) => marks(card(page, key))), marks(shared())], ['dim', '', 'dim', 'rel', 'dim', 'rel', 'dim', '']);
  // Of a card that has none of them the whole is dimmed once.
  card(page, 'app/Q-1').dispatch('mouseover');
  assert.deepEqual([marks(shared()), marks(card(page, 'app/T-02'))], ['', 'rel']);
  shared().dispatch('mouseover');
  assert.deepEqual([marks(shared()), marks(card(page, 'app/T-02'))], ['', '']);
  // Enter opens the row's own job, and Escape, the crumb and Back return to the row.
  for (const back of [() => page.key('Escape'), () => page.$('jhead').querySelector('[data-back]')!.click(), () => { page.location.hash = '#board'; page.window.dispatch('hashchange'); }]) {
    card(page, 'app/T-02').focus();
    page.key('Enter');
    await page.flush();
    assert.equal(page.location.hash, '#app/T-02');
    page.document.activeElement = null;
    back();
    assert.deepEqual([page.location.hash, at()], ['#board', card(page, 'app/T-02')]);
  }
  card(page, 'app/T-2').click();
  await page.flush();
  assert.equal(page.location.hash, '#app/T-2');
  page.key('Escape');
  // A chip of a dependency reaches the row.
  card(page, 'app/Q-1').click();
  lineOf(card(page, 'app/Q-1'), 'waits')!.querySelector('.dchip')!.click();
  assert.deepEqual([at(), at()!.classList.contains('member')], [card(page, 'app/T-02'), true]);
  // A redraw keeps the ticket, from the row to its own card and back; the focused card follows its tickets.
  redraw([...jobs, other]);
  assert.equal(at(), card(page, 'app/T-02'));
  redraw([jobs[3]!, other]);
  assert.deepEqual([at(), sharedCards(page).length, at()!.classList.contains('card')], [card(page, 'app/T-02'), 0, true]);
  redraw([...jobs, other]);
  assert.deepEqual([at(), at()!.classList.contains('member')], [card(page, 'app/T-02'), true]);
  shared().focus();
  redraw(jobs.slice(0, 2).concat(other));
  assert.equal(at(), shared());
  // The first ticket goes on, the other one stays: the focus stays in Decide.
  redraw([{ ...jobs[1]!, state: 'working' }, jobs[0]!, other]);
  assert.equal(at(), card(page, 'app/T-10'));
});

test('board client: matching failed or refused pushes: Decide leads to the Merge request screen of the first ticket that shows, the common area to its job and each row to its own', async () => {
  for (const code of ['mr_push_failed', 'mr_push_protected']) {
    const jobs = ['P-1', 'P-2', 'P-3'].map((ticket) => job(ticket, 'needs_human', { error: { code, message: 'The host said no.' }, prepared_commit: 'b'.repeat(40), worktree: null }));
    const page = await openBoard(jobs, []);
    const opened = async (open: () => void): Promise<string> => {
      open();
      await page.flush();
      const { hash } = page.location;
      page.$('jhead').querySelector('[data-back]')!.click();
      return hash;
    };
    const decide = (): void => button(sharedCards(page)[0]!, 'Decide')!.click();
    assert.deepEqual([await opened(decide), await opened(() => sharedCards(page)[0]!.click()), await opened(() => card(page, 'app/P-2').click()), await opened(() => card(page, 'app/P-3').click())], ['#app/P-1/mr', '#app/P-1', '#app/P-2', '#app/P-3'], code);
    page.streams.at(-1)!.emit('jobs', { jobs: jobs.slice(1), landings: [] });
    assert.equal(await opened(decide), '#app/P-2/mr', code);
  }
});

test('board client: a question\'s card says who asks, its text as text and the age, and opens the one chat in a new tab, else says where to answer; it stands under every workspace and every search', async () => {
  const text = 'Merge <b>now</b>?\n<script>alert(1)</script>';
  let state = coordinatorState({ questions: [{ ...question('q1', minutesAgo(12), text), workspace: 'app', ticket: 'T-1' }], link: 'https://claude.ai/code/session_1?x=1#y' });
  const page = await openBoard([job('T-1', 'needs_human')], [], { workspaces: [workspace('app'), workspace('web')], answers: { 'api/coordinator': () => state } });
  const shown = questionOf(page, 'q1');
  assert.deepEqual([part(shown, 'say')!.textContent, part(shown, 'asked')!.textContent, part(shown, 'age')!.textContent, part(shown, 'youdot') !== undefined], ['The coordinator asks', text, '12 min', true]);
  assert.equal(shown.all().some((item) => item.tagName === 'SCRIPT' || item.tagName === 'B'), false);
  assert.deepEqual(shown.querySelectorAll('a').map((link) => [link.textContent, link.getAttribute('href') ?? link.href, link.target, link.rel]), [['Answer ↗', 'https://claude.ai/code/session_1?x=1#y', '_blank', 'noopener noreferrer']]);
  // Counted once, also under another workspace and a search that nothing else passes.
  choose(page, 'web');
  assert.deepEqual([waits(page), youCounts(page)], [[['q1'], null, null, null], ['1 of 2', '2', '(2) Board · Software Factory']]);
  search(page, 'nothing');
  assert.deepEqual([waits(page), youCounts(page)[0]], [[['q1'], null, null, null], '1 of 2']);
  choose(page, '');
  search(page, '');
  const changed = async (link: unknown): Promise<void> => {
    state = { ...state, link } as typeof state;
    page.streams.at(-1)!.emit('coordinator', {});
    await page.flush();
  };
  for (const link of [null, undefined, 7, '', 'claude.ai/code', 'javascript:alert(1)', 'http://claude.ai/code', 'https://claude.ai.evil.test/', 'https://evil.test/claude.ai', 'https://claude.ai:8443/', 'https://user@claude.ai/', 'https://user:pw@claude.ai/', 'https://www.claude.ai/']) {
    await changed(link);
    assert.deepEqual([questionOf(page, 'q1').querySelectorAll('a').length, metas(questionOf(page, 'q1'))], [0, ['Answer in the chat where the coordinator asked.']], String(link));
  }
  await changed('https://claude.ai');
  assert.equal(questionOf(page, 'q1').querySelectorAll('a').length, 1);
});

test('board client: j, k and Enter visit a question\'s card and open its chat; the focus stays on the card or its link over a redraw that changes the order, goes to the card without the link and to the heading without the question', async () => {
  const [first, second] = [question('q1', minutesAgo(9)), question('q2', minutesAgo(5))];
  let state = coordinatorState({ questions: [first, second], link: 'https://claude.ai/code/s' });
  const page = await openBoard([job('T-1', 'needs_human')], [ticket('app/P', { planner_waiting_since: minutesAgo(7) })], { answers: { 'api/coordinator': () => state } });
  const changed = async (extra: Record<string, unknown>): Promise<void> => {
    state = { ...state, ...extra };
    page.streams.at(-1)!.emit('coordinator', {});
    await page.flush();
  };
  const at = (): FakeElement | null => page.document.activeElement;
  let opened = 0;
  const listen = (): void => questionOf(page, 'q1').querySelector('a')!.addEventListener('click', () => (opened += 1));
  listen();
  page.key('j');
  assert.equal(at(), questionOf(page, 'q1'));
  page.key('Enter');
  assert.deepEqual([opened, page.location.hash, at()], [1, '#board', questionOf(page, 'q1')]);
  page.key('j');
  assert.equal(at(), card(page, 'app/P'));
  page.key('j');
  assert.equal(at(), questionOf(page, 'q2'));
  page.key('j');
  assert.equal(at(), card(page, 'app/T-1'));
  page.key('k');
  // The order changes: the focus stays on the same question, on its card and on its link.
  await changed({ questions: [first, { ...second, at: minutesAgo(30) }] });
  assert.deepEqual([groupKeys(page, 'you:answer'), at()], [['q2', 'q1', 'app/P'], questionOf(page, 'q2')]);
  questionOf(page, 'q2').querySelector('a')!.focus();
  await changed({ questions: [first, second] });
  assert.deepEqual([groupKeys(page, 'you:answer'), at()], [['q1', 'app/P', 'q2'], questionOf(page, 'q2').querySelector('a')]);
  // Only the link goes: its card has the focus, where Enter does nothing.
  await changed({ link: null });
  assert.equal(at(), questionOf(page, 'q2'));
  page.key('Enter');
  await page.flush();
  assert.deepEqual([page.location.hash, at(), page.$('board').hidden], ['#board', questionOf(page, 'q2'), false]);
  // The question goes: the Board's heading. A focus on another card stays there.
  await changed({ questions: [first] });
  assert.deepEqual([at(), youCounts(page)[0]], [page.$('board-title'), '3']);
  card(page, 'app/P').focus();
  await changed({ questions: [] });
  assert.deepEqual([at(), questionCards(page).length, youCounts(page)[0]], [card(page, 'app/P'), 0, '2']);
});

test('board client: before the first answer Needs you says that the questions load; a failed read says so above the last ones, which stay and count, and its status still ends; only the latest read counts', async () => {
  const clock = { now: Date.now() };
  const status = { text: 'x', at: new Date(clock.now).toISOString() };
  const page = await openBoard([{ ...job('S-1', 'needs_human'), workspace: 'sf' }], [], {
    workspaces: [{ ...workspace('sf'), auto_land: true }], globals: { Date: frozenDate(clock) }, answers: { 'api/coordinator': () => undefined },
  });
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.path === 'api/coordinator');
  const line = (): string | undefined => part(page.$('list-you'), 'grpnote')?.textContent;
  const FAILED = 'Could not read the coordinator\'s questions.';
  const read = async (): Promise<FetchRequest> => {
    page.streams.at(-1)!.emit('coordinator', {});
    await page.flush();
    return reads().at(-1)!;
  };
  // Until then the counts have the jobs and the plans, and the coordinator counts as disconnected.
  assert.deepEqual([line(), groups(page, 'you'), youCounts(page).slice(0, 2)], ['Loading coordinator questions…', ['Decide 1'], ['1', '1']]);
  reads()[0]!.fail();
  await page.flush();
  assert.deepEqual([line(), groups(page, 'you'), youCounts(page).slice(0, 2)], [FAILED, ['Decide 1'], ['1', '1']]);
  // An older answer that comes after a newer one changes nothing.
  const older = await read();
  const newer = await read();
  newer.respond(200, coordinatorState({ status, questions: [question('q1', minutesAgo(2))] }));
  await page.flush();
  older.respond(200, coordinatorState({ questions: [question('q9', minutesAgo(2))] }));
  await page.flush();
  assert.deepEqual([line(), groups(page, 'you'), groups(page, 'working'), youCounts(page).slice(0, 2)], [undefined, ['Answer 1'], ['With the coordinator 1'], ['1', '1']]);
  // An older one that fails late does not either.
  const late = await read();
  (await read()).respond(200, coordinatorState({ status, questions: [question('q2', minutesAgo(2))] }));
  await page.flush();
  late.fail();
  await page.flush();
  assert.deepEqual([line(), groupKeys(page, 'you:answer')], [undefined, ['q2']]);
  // Each way to fail keeps the last questions under the line, first in the column.
  for (const end of [(request: FetchRequest) => request.fail(), (request: FetchRequest) => request.respond(500, ''), (request: FetchRequest) => request.respond(200, { questions: 'odd' })]) {
    end(await read());
    await page.flush();
    assert.deepEqual([line(), (page.$('list-you').children[0] as FakeElement).classList.contains('grpnote'), groupKeys(page, 'you:answer'), youCounts(page).slice(0, 2), groups(page, 'working')], [FAILED, true, ['q2'], ['1', '1'], ['With the coordinator 1']]);
  }
  // The status of the last good answer ends at its cutoff.
  clock.now += 2 * 3600_000 + 1;
  pendingAt(page, 2 * 3600_000 + 1)[0]!.fire();
  assert.deepEqual([groups(page, 'you'), groups(page, 'working'), youCounts(page).slice(0, 2)], [['Answer 1', 'Decide 1'], [], ['2', '2']]);
  // The next good answer clears the line; without the question its card is gone.
  (await read()).respond(200, coordinatorState());
  await page.flush();
  assert.deepEqual([line(), groups(page, 'you'), youCounts(page).slice(0, 2)], [undefined, ['Decide 1'], ['1', '1']]);
});

test('board client: a plan whose planner waits stands beside the ended job of its ticket, each in its group and count: a failed one folded, a recent abort in Decide; the focus tells the two apart over a redraw and a return', async () => {
  const waiting = (key: string, state: string) => ticket(key, { planner_waiting_since: minutesAgo(5), job: state });
  const jobs = [job('T-1', 'aborted', { updated_at: minutesAgo(9 * 24 * 60) }), job('T-2', 'aborted'), job('T-3', 'completed'), job('T-4', 'needs_human', { error: { code: 'max_turns', message: 'x' } }), job('T-5', 'pushed')];
  const tickets = [waiting('app/T-1', 'aborted'), waiting('app/T-2', 'aborted'), waiting('app/T-3', 'completed'), waiting('app/T-4', 'needs_human'), waiting('app/T-5', 'pushed')];
  const page = await openBoard(jobs, tickets);
  assert.deepEqual([waits(page), youCounts(page).slice(0, 2)], [[['app/T-1', 'app/T-2', 'app/T-3'], ['app/T-2', 'app/T-4'], null, null], ['5', '5']]);
  assert.deepEqual(groups(page, 'you').slice(2), ['Stopped, restart or archive 1 (folded)', 'Results to read 1 (folded)', 'Pushed, waits for the merge 1 (folded)']);
  groupHead(page, 'you:stopped').click();
  const find = (kind: 'open' | 'ticket', key: string): FakeElement => page.$('list-you').all().find((item) => isCard(item) && item.dataset[kind] === key)!;
  const redraw = (): void => page.streams.at(-1)!.emit('jobs', { jobs, landings: [] });
  for (const key of ['app/T-1', 'app/T-2']) {
    for (const [kind, address] of [['open', `#${key}`], ['ticket', `#${key}/ticket`]] as const) {
      find(kind, key).focus();
      redraw();
      assert.equal(page.document.activeElement, find(kind, key), `${kind} ${key}`);
      page.key('Enter');
      await page.flush();
      assert.equal(page.location.hash, address);
      page.document.activeElement = null;
      page.key('Escape');
      assert.deepEqual([page.location.hash, page.document.activeElement], ['#board', find(kind, key)], `${kind} ${key}`);
    }
  }
  // The focused job goes: the plan's card of the same ticket does not take its focus.
  find('open', 'app/T-1').focus();
  page.streams.at(-1)!.emit('jobs', { jobs: jobs.slice(1), landings: [] });
  assert.notEqual(page.document.activeElement, find('ticket', 'app/T-1'));
});

test('board client: a ticket Create and plan made from the Board opens its page once listed; Cancel of a clean form goes back to the board with its filter', async () => {
  const page = await openBoard([], []);
  page.$('open-new-ticket').click();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, page.$('board').hidden], ['#new-ticket', false, true]);
  // The top bar keeps its place above the page, New ticket marked as the page shown, no entry.
  assert.equal(page.$('topbar').parentNode, page.document.body);
  assert.deepEqual(['open-new-ticket', 'open-board'].map((id) => page.$(id).getAttribute('aria-current')), ['page', null]);
  page.$('ticket-workspace').value = 'app';
  page.$('ticket-key').value = 'N-1';
  page.$('ticket-key').dispatch('input');
  page.$('ticket-title').value = 'Ticket N-1';
  page.$('ticket-request').value = 'Make it so.';
  page.$('owner-chatgpt').checked = false;
  page.$('owner-claude').checked = true;
  page.$('ticket-plan').click();
  await page.flush();
  posts(page)[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'N-1', path: '.software-factory/N-1.md', base: 'main' } });
  await page.flush();
  // Created and cleared: the page waits for the ticket's row, then opens its page.
  assert.deepEqual([page.$('new-ticket').hidden, page.location.hash, page.$('ticket-title').value], [false, '#new-ticket', '']);
  page.streams.at(-1)!.emit('tickets', ticketsEvent([ticket('app/N-1')]));
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('ticket').hidden, page.$('new-ticket').hidden], ['#app/N-1/ticket', false, true]);
  assert.equal(page.$('topbar').parentNode, page.document.body);

  // From the board filtered to app and searched: Cancel of a clean form goes back there.
  page.location.hash = '#board?ws=app&q=fix';
  page.window.dispatch('hashchange');
  page.$('open-new-ticket').click();
  assert.equal(page.location.hash, '#new-ticket');
  page.$('nt-cancel').click();
  assert.deepEqual([page.location.hash, page.$('new-ticket').hidden, page.$('cols').hidden, page.$('board-search').value], ['#board?ws=app&q=fix', true, false, 'fix']);
});

// The page's start (SF-439): the page opened on hash with its stream open and its first read of
// api/jobs left pending, nothing sent yet.
const LOADING = 'Loading…';
const LOAD_FAILED = 'Could not load the factory’s data. Trying again…';
async function openLoading(hash = ''): Promise<{ page: Page; stream: Page['streams'][number] }> {
  const page = await loadPage(STATIC_DIR, () => undefined);
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  await page.flush();
  return { page, stream };
}
const firstJobReads = (page: Page): FetchRequest[] => jobReads(page).filter((request) => request.method === 'GET');
const boardCounts = (page: Page): string[] => COLUMNS.map((column) => page.$(`count-${column}`).textContent);
const hintOf = (page: Page): string | null => (page.$('board-hint').hidden ? null : page.$('board-hint').textContent);
const decide = (page: Page): string[] | null => groupKeys(page, 'you:decide');

test('page start: the view and the stream open before api/jobs answers; while the data is missing the Board\'s hint says Loading… over its columns, every count blank, no badge and no number in the tab, and Needs you says that the questions load', async () => {
  const { page } = await openLoading();
  assert.equal(firstJobReads(page).length, 1, 'api/jobs is read beside the stream');
  assert.deepEqual([page.$('board').hidden, page.location.hash, hintOf(page)], [false, '#board', LOADING]);
  assert.deepEqual(COLUMNS.map((column) => [page.$(`col-${column}`).hidden, page.$(`col-${column}`).classList.contains('empty')]), COLUMNS.map(() => [false, false]));
  assert.deepEqual([boardCounts(page), youCounts(page)], [['', '', '', ''], ['', null, 'Board · Software Factory']]);
  assert.equal(page.$('list-you').textContent, 'Loading coordinator questions…');
  assert.equal(page.$('zen-slot').children.length, 0);
});

test('page start: each payload is drawn as it arrives; counts and empty copy come with their own data, the loading line goes once all three are in, and genuinely empty data then says so', async () => {
  const { page, stream } = await openLoading();
  stream.emit('jobs', { jobs: [], landings: [] });
  await page.flush();
  assert.deepEqual([hintOf(page), boardCounts(page)], [LOADING, ['', '0', '', '0']]);
  stream.emit('workspaces', { workspaces: [] });
  await page.flush();
  assert.equal(hintOf(page), LOADING);
  stream.emit('tickets', ticketsEvent([]));
  await page.flush();
  assert.deepEqual(boardCounts(page), ['0', '0', '0', '0']);
  assert.equal(hintOf(page), 'No workspace yet: Settings adds the local checkout of a repository to work in.');
  stream.emit('workspaces', { workspaces: [workspace('app')] });
  assert.equal(hintOf(page), 'No ticket yet: New ticket writes one, and its conversation plans it.');

  // The Working count with the jobs, Waiting and Needs you with the tickets too. A card that waits shows
  // before the count is known, and so does a question.
  const board = await openLoading('#board');
  board.stream.emit('coordinator', {});
  await board.page.flush();
  board.page.requests.find((request) => request.path === 'api/coordinator')!.respond(200, coordinatorState({ questions: [{ id: 'q1', text: 'Which?', at: minutesAgo(1) }] }));
  board.stream.emit('jobs', { jobs: [job('T-1', 'working'), job('T-2', 'needs_human')], landings: [] });
  await board.page.flush();
  assert.deepEqual([boardCounts(board.page), youCounts(board.page)], [['', '1', '', '0'], ['', null, 'Board · Software Factory']]);
  assert.deepEqual([keys(board.page, 'working'), keys(board.page, 'you')], [['app/T-1'], ['q1', 'app/T-2']]);
  assert.equal(board.page.$('board-hint').textContent, LOADING);
  board.stream.emit('jobs', { jobs: [job('T-1', 'working')], landings: [] });
  board.page.$('open-stats').click();
  await board.page.flush();
  assert.equal(board.page.document.title, 'Stats · Software Factory');
  board.page.$('open-board').click();
  board.stream.emit('tickets', ticketsEvent([ticket('app/T-5')]));
  board.stream.emit('workspaces', { workspaces: [workspace('app')] });
  await board.page.flush();
  assert.deepEqual([boardCounts(board.page), youCounts(board.page)], [['1', '1', '1', '0'], ['1', '1', '(1) Board · Software Factory']]);
  assert.equal(board.page.$('board-hint').hidden, true);
});

test('page start: a failed first read of api/jobs, a lost stream with data missing and a failed build each say the data could not be loaded; what arrived stays, the read and the stream are tried again after 3 s, and each payload clears its failure', async () => {
  const { page, stream } = await openLoading();
  firstJobReads(page)[0]!.fail();
  await page.flush();
  assert.equal(hintOf(page), LOAD_FAILED);
  assert.equal(page.tick(3000), 1, 'one read again after RECONNECT_MS');
  await page.flush();
  assert.equal(firstJobReads(page).length, 2);
  firstJobReads(page)[1]!.respond(200, { jobs: [job('T-1', 'needs_human')], landings: [] });
  await page.flush();
  // The jobs arrived: their failure goes; the workspaces and the tickets are still to come.
  assert.deepEqual([hintOf(page), decide(page)], [LOADING, ['app/T-1']]);
  assert.equal(page.tick(3000), 0, 'no read again once the jobs are in');

  // The stream is lost with the workspaces and the tickets missing: the failure line, the jobs kept.
  stream.emit('error');
  await page.flush();
  assert.deepEqual([hintOf(page), decide(page)], [LOAD_FAILED, ['app/T-1']]);
  assert.equal(page.tick(3000), 1, 'the stream reconnects after RECONNECT_MS');
  const again = page.streams.at(-1)!;
  assert.notEqual(again, stream);
  again.emit('open');
  again.emit('workspaces', { workspaces: [workspace('app')] });
  await page.flush();
  assert.equal(hintOf(page), LOAD_FAILED, 'until the tickets arrive too');
  again.emit('tickets', ticketsEvent([]));
  await page.flush();
  assert.deepEqual([hintOf(page), youCounts(page)[0]], [null, '1']);

  // A build sf serve could not make: the failure line until that payload arrives; the data stays.
  again.emit('dashboard-load-error', { kind: 'tickets' });
  await page.flush();
  assert.deepEqual([hintOf(page), decide(page)], [LOAD_FAILED, ['app/T-1']]);
  // A kind the page does not know changes nothing.
  again.emit('dashboard-load-error', { kind: 'stats' });
  again.emit('tickets', ticketsEvent([]));
  await page.flush();
  assert.equal(hintOf(page), null);
  // A lost stream with every payload in says nothing above the Board (the health dot tells it).
  again.emit('error');
  await page.flush();
  assert.equal(hintOf(page), null);
});

test('page start: an api/jobs answer a jobs event overtook replaces neither the jobs nor the landings', async () => {
  const { page, stream } = await openLoading('#board');
  const today = new Date().toISOString();
  stream.emit('jobs', { jobs: [job('T-2', 'working')], landings: [landing('app/T-8', today)] });
  await page.flush();
  firstJobReads(page)[0]!.respond(200, { jobs: [job('T-1', 'working')], landings: [] });
  await page.flush();
  assert.deepEqual(keys(page, 'working'), ['app/T-2']);
  assert.deepEqual([keys(page, 'landed'), zenLit(page)], [['app/T-8'], [7]]);
});

test('page start: Zen\'s lamps and its count wait for the first landings, then show them from the first list on, an empty one too, without passing through a 0', async () => {
  const { page, stream } = await openLoading('#board');
  // A jobs payload without landings (none to show yet): no screen, no count.
  stream.emit('jobs', { jobs: [] });
  await page.flush();
  assert.deepEqual([page.$('zen-slot').children.length, page.$('count-landed').textContent], [0, '']);
  stream.emit('jobs', { jobs: [], landings: [] });
  await page.flush();
  assert.deepEqual([zenLit(page), zenWords(page)[1], page.$('count-landed').textContent], [[], 'Zen: 0 landed today', '0']);

  // A first list with landings lights them at once: the screen appears with its lamps, never at 0 first.
  const other = await openLoading('#board');
  const today = new Date().toISOString();
  other.stream.emit('jobs', { jobs: [], landings: [landing('app/T-8', today), landing('app/T-9', today)] });
  await other.page.flush();
  assert.deepEqual([zenLit(other.page), zenWords(other.page)[1], other.page.$('count-landed').textContent], [[8], 'Zen: 2 landed today', '2']);
});

test('board client: the cards say the step of a workflow without an Implementer, which visit it is and which of how many', async () => {
  const at = (ticket: string, state: string, own: [id: string, kind: string, state: string, visits?: number], extra: Record<string, unknown> = {}) => job(ticket, state, {
    early_step: true, iteration: 0, own_step: { id: own[0], kind: own[1], state: own[2], visits: own[3] ?? 1, number: 3, total: 7 }, cost_usd: 0.5, ...extra,
  });
  const cut = { paused: { from: 'running_step', step: 'workflow_step', at: minutesAgo(5) } };
  const rows = [
    at('W-1', 'running_step', ['score', 'skill', 'running', 2]),
    at('L-1', 'waiting_limit', ['score', 'skill', 'running'], { ...cut, limit: { provider: 'claude', resets_at: new Date(2026, 10, 5, 3, 0).toISOString() } }),
    at('P-1', 'paused', ['score', 'skill', 'running', 2], cut),
    at('Q-1', 'needs_human', ['like_it', 'question', 'asks', 2], { error: { code: 'workflow_question', message: 'Do you like it?' } }),
    at('U-1', 'needs_human', ['launch', 'command', 'asks'], { error: { code: 'own_command_unknown', message: 'The step launch has no result.' } }),
    at('F-1', 'needs_human', ['record', 'command', 'failed'], { error: { code: 'own_command_failed', message: 'The step record failed.' } }),
    at('S-1', 'needs_human', ['record', 'skill', 'running'], { error: { code: 'workflow_auth_refresh_required', message: 'Sign in.' } }),
    at('A-1', 'aborted', ['score', 'skill', 'running'], { early_step: undefined }),
    at('A-2', 'aborted', ['score', 'skill', 'running'], { early_step: undefined, updated_at: minutesAgo(8 * 24 * 60) }),
  ];
  const page = await openBoard(rows, []);
  // The factory always works in such a workflow, so no line says who.
  const running = card(page, 'app/W-1');
  assert.deepEqual([part(running, 'step')!.textContent, part(running, 'now'), part(running, 'factory')], ['Score is running, 2nd time · step 3 of 7', undefined, undefined]);
  const waiting = card(page, 'app/L-1');
  assert.deepEqual([part(waiting, 'step')!.textContent, /resets at .*03:00/.test(part(waiting, 'parked')!.textContent)], ['Waiting for limits at Score · step 3 of 7', true]);
  groupHead(page, 'working:paused').click();
  const paused = card(page, 'app/P-1');
  assert.deepEqual([part(paused, 'step')!.textContent, part(paused, 'meta')!.textContent], ['Paused at Score, 2nd time · step 3 of 7', 'Paused by you during Score']);
  groupHead(page, 'you:stopped').click();
  const aborted = card(page, 'app/A-2');
  assert.deepEqual([part(aborted, 'say')!.textContent, facts(aborted), actions(aborted)], ['Aborted at Score', 'step 3 of 7', ['Restart or archive']]);
  // What waits for the user has its place before the cost, where a job with code has its rounds.
  const said: Array<[key: string, words: string]> = [['app/Q-1', 'Do you like it?'], ['app/U-1', 'Launch has no result'], ['app/F-1', 'Record failed'], ['app/S-1', 'Stopped at Record'], ['app/A-1', 'Aborted at Score']];
  for (const [key, words] of said) {
    const shown = card(page, key);
    assert.deepEqual([part(shown, 'say')!.textContent, facts(shown), metas(shown), actions(shown)], [words, 'step 3 of 7 · $0.50', [], [key === 'app/Q-1' ? 'Answer' : 'Decide']], key);
  }
});
