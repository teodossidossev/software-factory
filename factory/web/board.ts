// board.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after zen.js, built
// from web/board.ts into dist/web/: the board, the workspaces and dependencies on it, its cards,
// the search and the toast. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
//
// The board has four columns, one card per ticket:
// - Waiting: the run queue's tickets in their global order, in two groups: Next (everything they
//   land after is merged) and After other Tasks land (the first eight, then Show N more); then,
//   folded, Not in the queue (planned tickets without a job) and Drafts. Its header holds the run
//   queue's "N of M running" (header.js). An empty column shrinks to its name and 0.
// - Working: the jobs the factory works on (starting, implementing, reviewing, preparing the merge
//   request, waiting for a usage limit, landing), then, folded, Paused.
// - Needs you: the stops, the branches ready for review, the branches in the user's checkout and
//   the plans whose planner waits for an answer; then, folded, Stopped (failed or aborted jobs) and
//   Pushed, waiting for merge. Its count is global: the three waiting job states and the waiting
//   plans of every workspace, whatever the filter or the search.
// - Landed today: the merged jobs and the landings (the jobs payload's last 72 hours) whose merge
//   time is today by the browser's clock, Zen's lamps at the header's right end (zen.js) with
//   every workspace's count; with a search, Earlier landings and From the archive under it.
// A job card opens the job's Stream and holds at most one button.
'use strict';

// The board's columns (#col-<name>, #list-<name>, #count-<name>).
type BoardColumn = 'waiting' | 'working' | 'you' | 'landed';

// The element an event's target is in that matches the selector, or null (a target that is no
// element too; the tests' fake events may have none, undefined).
const closestOf = (target: EventTarget | null | undefined, selector: string): HTMLElement | null => (target !== undefined && isElement(target) ? target.closest<HTMLElement>(selector) : null);
// A field of a setup request's result (setupRequest's describe), undefined for anything but an object.
const fieldOf = (data: unknown, name: string): unknown => (isRecord(data) ? data[name] : undefined);
// A ticket in the run queue: it has its position.
const isQueued = (row: TicketRow): row is QueuedRow => Number.isInteger(row.queue_position);

const RESTARTABLE: readonly JobState[] = ['failed', 'aborted'];
// The states of a running job: the step line, the progress, the cost "so far"; a job parked on a
// usage limit holds its slot and counts as running.
const RUNNING: readonly JobState[] = ['starting', 'working', 'awaiting_review', 'preparing_mr', 'waiting_limit'];
// While a card runs and the page is visible, api/jobs is read again this often; while the board is
// shown and nothing runs, at IDLE_REFRESH_MS, so Landed today follows the landings.
const REFRESH_MS = 15000;
const IDLE_REFRESH_MS = 60000;
// An ok or info message of the toast goes after this long, unless the pointer is on it.
const TOAST_MS = 6000;
// After other Tasks land shows this many rows before Show N more; a row shows this many of what it
// waits for before "+ N more".
const BLOCKED_SHOWN = 8;
const DEPS_SHOWN = 2;

// The job can be pushed: the branch prepared at Clean is ready, or its push failed and approve
// tries again.
const canApprove = (job: JobRow): boolean => job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && typeof job.prepared_commit === 'string');

// The hand-over: the line of a job in the user's checkout, and why a job ready for review
// was not handed over ('' when it was not refused).
const checkoutLine = (job: JobRow): string => `In your checkout on ${job.branch}`;
const skippedNote = (job: JobRow): string => (job.handoff_skipped !== null && typeof job.handoff_skipped === 'object' ? `Not handed over to your checkout: ${job.handoff_skipped.message} ` : '');

// The merge request on the Git host: the job has one; mrOff: why the merge request actions are off
// for the job's workspace, or ''.
const hasMr = (job: JobRow): job is JobRow & { mr: JobMr } => job.mr !== null && typeof job.mr === 'object';
const mrOff = (job: JobRow): string => (job.mr_host === null || typeof job.mr_host !== 'object' ? 'the Git host is not known yet.'
  : typeof job.mr_host.reason === 'string' && job.mr_host.reason !== '' ? `${job.mr_host.reason}.` : '');

// The iteration a job shows, numbered from 1, the same on its card and on its page: the one under
// way while the Implementer works on it (starting, working, paused in its turn, stopped by its
// session), else the last one published; never 0.
const SESSION_CODES: readonly string[] = ['serve_restarted', 'session_failed', 'turn_failed', 'max_turns', 'sandbox_unavailable', 'permission_mode_mismatch', 'publish_failed', 'tool_stalled'];
function shownIteration(job: JobRow): number {
  const underWay = job.state === 'starting' || job.state === 'working' || (job.availability?.resume === '' && job.paused?.step === 'turn')
    || (job.state === 'needs_human' && SESSION_CODES.includes(job.error?.code ?? ''));
  return Math.max(1, underWay ? job.iteration + 1 : job.iteration);
}

// The sentence of a job's state, as the job page's header says it.
function sentence(job: JobRow): string {
  const it = shownIteration(job);
  switch (job.state) {
    case 'starting':
      return 'The worktree is being created and the Implementer starts';
    case 'working':
      return `The Implementer is working on iteration ${it}`;
    case 'paused':
      return `Paused by you during iteration ${it}`;
    case 'waiting_limit': {
      // Parked on a usage limit, or on an expired Claude login (kind login).
      if (job.limit?.kind === 'login') {
        return job.limit.reset_seen === true ? `The Claude login retry is due (iteration ${it})` : `Waiting for the Claude login to renew (retry at ${limitClock(job) ?? 'its time'}, iteration ${it})`;
      }
      const who = LIMIT_PROVIDERS[job.limit?.provider ?? ''] ?? 'The';
      if (job.limit?.reset_seen === true) {
        return `The ${who} usage limit reset during iteration ${it}; the job waits for you`;
      }
      return `Waiting for limits: the ${who} usage limit resets at ${limitClock(job) ?? 'its reset'} (iteration ${it})`;
    }
    case 'awaiting_review':
      return claudeOn(job) ? `Claude and Codex are reviewing iteration ${it}` : `The Codex gate is reviewing iteration ${it}`;
    case 'preparing_mr':
      return 'Writing the MR text';
    case 'needs_human':
      return stopEntry(job.stop_code).sentence(job).replace(/\.$/, '');
    case 'ready_for_human_review':
      return 'Reviews are clean and the MR text is written. Push when you are happy';
    case 'handed_over':
      // The branch waits in the user's checkout.
      return checkoutLine(job);
    case 'pushed':
      return `Pushed at ${clock(job.updated_at)}`;
    case 'aborted':
      return 'Aborted by you. The branch stays';
    default:
      return job.state === 'failed' ? 'Failed' : job.state;
  }
}

// Who acts now on a running job and what it does: the jobs payload's now, or what the state says
// while the log has nothing yet.
function nowLine(job: JobRow): { who: string; what: string } {
  if (job.now !== null && typeof job.now === 'object' && typeof job.now.who === 'string') {
    return { who: job.now.who, what: String(job.now.what ?? '') };
  }
  if (job.state === 'awaiting_review') {
    return { who: !claudeOn(job) || job.review === 'clean' ? 'Codex gate' : 'Claude review', what: `reviewing iteration ${job.iteration}` };
  }
  if (job.state === 'preparing_mr') {
    return { who: 'MR writer', what: 'writing the MR text' };
  }
  return { who: 'Implementer', what: 'starting' };
}

const jobByKey = (key: string | null): JobRow | null => state.jobs.find((job) => keyOf(job) === key) ?? null;
const ticketByKey = (key: string | null): TicketRow | null => (state.tickets ?? []).find((row) => keyOf(row) === key) ?? null;
const titleOf = (job: JobRow): string => (typeof job.title === 'string' && job.title !== '' ? job.title : job.branch);

// The dependency graph: "<ws>/<ticket>" -> its lands_after rows, and -> the keys that wait for it.
interface DependencyGraph {
  deps: Map<string, DependencyRow[]>;
  needed: Map<string, string[]>;
}
// What the cards need of the board as a whole: the dependency graph, and the key a dependency chip
// asked to show (its group opens for one drawing).
const board: { graph: DependencyGraph; reveal: string | null } = { graph: { deps: new Map(), needed: new Map() }, reveal: null };

// ---------- Workspaces and dependencies on the board ----------

// The workspace palette: the --ws-<name> tokens of app.css. The server sends each workspace's
// colour (its own, else the one its name picks); the page only reads it.
const WS_COLORS: readonly string[] = ['blue', 'teal', 'green', 'olive', 'orange', 'red', 'purple', 'grey'];

// The colour class of a workspace ("ws-teal"), or '' when the registry does not list it.
function wsClass(name: string): string {
  const color = (state.workspaces ?? []).find((row) => row.name === name)?.color;
  return color !== undefined && WS_COLORS.includes(color) ? `ws-${color}` : '';
}

// What a card calls a workspace: its label (the registry's label), else its whole name.
function wsLabel(name: string): string {
  const label = (state.workspaces ?? []).find((row) => row.name === name)?.label;
  return label !== undefined && label !== '' ? label : name;
}

// The workspace's colour dot (decoration: the name always goes with it).
function wsDot(name: string): HTMLElement {
  const dot = el('i', `wsdot ${wsClass(name)}`.trim());
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

// The workspace chip of a card's first line and the page headers: a pill in the workspace's colour
// with its label or whole name, never shortened; its title gives the name.
function wsChip(name: string): HTMLElement {
  const chip = el('span', `wschip ${wsClass(name)}`.trim(), wsLabel(name));
  chip.setAttribute('title', `Workspace ${name}`);
  return chip;
}

// A dependency's state as a mark and in words (the mark is never the only signal: the title and
// the label say it).
const DEP_MARK: Readonly<Record<DependencyState, string>> = { merged: '✓', pushed: '⧗', running: '⧗', planned: '⧗', missing: '✗' };
const DEP_WORD: Readonly<Record<DependencyState, string>> = { merged: 'merged', pushed: 'pushed, not merged yet', running: 'running', planned: 'planned, not started', missing: 'no Task file and no job' };
const depState = (dep: DependencyRow): DependencyState => (Object.hasOwn(DEP_MARK, dep.state) ? dep.state : 'missing');
// The key a card shows for another ticket: the ticket alone in the same workspace.
const depLabel = (key: string, workspace: string): string => (key.startsWith(`${workspace}/`) ? key.slice(workspace.length + 1) : key);

// The tickets the live jobs' Task files land after (state.jobLandsAfter, main.js: the tickets
// payload's job_lands_after, else []), which core.ts's state leaves unknown.
const jobLandsAfter = (): JobDependencies[] => state.jobLandsAfter as JobDependencies[];

// The dependency graph: "<ws>/<ticket>" -> its lands_after rows (the planned tickets and the live
// jobs' Task files), and the reverse: who waits for it.
function dependencyGraph(): DependencyGraph {
  const deps = new Map<string, DependencyRow[]>();
  for (const row of [...(state.tickets ?? []), ...jobLandsAfter()]) {
    if (Array.isArray(row.lands_after) && row.lands_after.length > 0) {
      deps.set(keyOf(row), row.lands_after);
    }
  }
  const needed = new Map<string, string[]>();
  for (const [key, rows] of deps) {
    for (const dep of rows) {
      const target = keyOf(dep);
      needed.set(target, [...(needed.get(target) ?? []), key]);
    }
  }
  return { deps, needed };
}

// The shortest cycle through key ("A → B → A" as keys), or null: a breadth-first walk over what
// key waits for, each ticket visited once, so a loop of any length ends.
function cycleThrough(key: string, deps: ReadonlyMap<string, DependencyRow[]>): string[] | null {
  const parent = new Map<string, string | null>([[key, null]]);
  const queue = [key];
  while (queue.length > 0) {
    const at = queue.shift();
    // Never: the queue is not empty.
    if (at === undefined) {
      break;
    }
    for (const dep of deps.get(at) ?? []) {
      const next = keyOf(dep);
      if (next === key) {
        const path: string[] = [];
        // Every key walked has its parent (null for key).
        for (let step: string | null = at; step !== null; step = parent.get(step) ?? null) {
          path.unshift(step);
        }
        return [...path, key];
      }
      if (!parent.has(next)) {
        parent.set(next, at);
        queue.push(next);
      }
    }
  }
  return null;
}

// A chip of another ticket: a click scrolls to its card and focuses it.
function depChip(key: string, workspace: string, stateName?: DependencyState): HTMLButtonElement {
  const label = depLabel(key, workspace);
  const chip = button(stateName === undefined ? 'dchip' : `dchip dep-${stateName}`, undefined, { dep: key });
  if (stateName !== undefined) {
    chip.append(el('span', 'mk', DEP_MARK[stateName]), document.createTextNode(' '));
  }
  chip.append(document.createTextNode(label));
  chip.setAttribute('title', stateName === undefined ? `${key}: show its card` : `${key}: ${DEP_WORD[stateName]}`);
  return chip;
}

// The dependency lines of a card or the job page header, each null when it does not apply: Waits
// for (only while one is not merged), Needed by, and a cycle in the error colour; lines: those that
// apply, in that order; open: the keys not merged yet, for Start's text.
function dependencyLines(key: string, graph: DependencyGraph, className: 'div' | 'span'): { waits: HTMLElement | null; needed: HTMLElement | null; cycle: HTMLElement | null; lines: HTMLElement[]; open: string[] } {
  const workspace = key.slice(0, key.indexOf('/'));
  const deps = graph.deps.get(key) ?? [];
  const open = deps.filter((dep) => depState(dep) !== 'merged').map(keyOf);
  let waits = null;
  if (open.length > 0) {
    waits = el(className, 'deps waits');
    waits.append(el('span', 'lbl', 'Waits for'), ...deps.map((dep) => depChip(keyOf(dep), workspace, depState(dep))));
  }
  const dependents = graph.needed.get(key) ?? [];
  let needed = null;
  if (dependents.length > 0) {
    needed = el(className, 'deps needed');
    needed.append(el('span', 'lbl', 'Needed by'), ...dependents.map((other) => depChip(other, workspace)));
  }
  const path = deps.length > 0 ? cycleThrough(key, graph.deps) : null;
  const cycle = path === null ? null : el(className, 'deps cycle', `Dependency cycle: ${path.map((step) => depLabel(step, workspace)).join(' → ')}`);
  return { waits, needed, cycle, lines: [waits, needed, cycle].filter((line) => line !== null), open };
}

// The phrase of a chain's first part not merged, by its state (src/chains.ts ChainState).
const CHAIN_PHRASES: Readonly<Record<ChainState, (part: ChainPart) => string>> = {
  ready: () => 'ready to submit', on_part: (part) => `to be moved onto ${part.base}`, submitted: () => 'submitted',
  working: () => 'in progress', stopped: () => 'waits for you', planned: () => 'planned', merged: () => 'merged',
};

// How far each chain the card's ticket belongs to is (a part of it, or its main ticket): one line
// per chain. k counts the numbers 1..count with a merged part (parts may merge out of order); the
// phrase is that of the first number with none (its first part by ticket: parts come sorted).
function chainLinesOf(key: string): HTMLElement[] {
  const rows = state.chains.filter((row) => `${row.workspace}/${row.ticket}` === key || row.parts.some((part) => `${row.workspace}/${part.ticket}` === key));
  return rows.map((row) => {
    const numbers = Array.from({ length: row.count }, (_, index) => index + 1);
    const merged = (n: number): boolean => row.parts.some((part) => part.n === n && part.state === 'merged');
    const k = numbers.filter(merged).length;
    const n = numbers.find((number) => !merged(number));
    if (n === undefined) {
      return el('div', 'meta chain', `${row.ticket}: ${row.count}/${row.count} merged`);
    }
    const part = row.parts.find((candidate) => candidate.n === n);
    return el('div', 'meta chain', `${row.ticket}: ${k}/${row.count} merged, ${ordinal(n)} ${part === undefined ? 'not written yet' : CHAIN_PHRASES[part.state](part)}`);
  });
}

// The card of a ticket on the board, or null.
const cardOf = (key: string): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('#cols .card')].find((card) => card.dataset.key === key) ?? null;

// A chip's click: the board with that ticket's card scrolled to and focused; a filter or a search
// that hides it is lifted and a folded group that holds it opens; a ticket without a card says so.
// It shows the board as the Board tab does, whatever Back's view.
function showCard(key: string): void {
  if (ui.screen !== 'board') {
    showMain('board');
  }
  board.reveal = key;
  renderBoard();
  let card = cardOf(key);
  if (card === null && (state.filter !== '' || state.search !== '')) {
    state.filter = '';
    state.search = '';
    renderBoard();
    setHash();
    card = cardOf(key);
  }
  board.reveal = null;
  if (card === null) {
    toast({ level: 'info', text: `${key} has no card on the board: no Task file and no job.` });
    return;
  }
  card.scrollIntoView({ block: 'nearest' });
  card.focus();
  relate(key);
}

// Hovering or focusing a card shows its dependencies and dependents (outlined) and dims the other
// cards; null clears it. Only a card with either relates.
function relate(key: string | null): void {
  if (ui.related === key) {
    return;
  }
  ui.related = key;
  showRelated();
}

// Applies ui.related to the cards drawn: rel on its dependencies and dependents, dim on the rest
// (nothing when it has neither); called on a change and after every drawing of the board.
function showRelated(): void {
  const graph = board.graph;
  const key = ui.related;
  const related = new Set(key === null ? [] : [...(graph.deps.get(key) ?? []).map(keyOf), ...(graph.needed.get(key) ?? [])]);
  const on = related.size > 0;
  for (const card of document.querySelectorAll<HTMLElement>('#cols .card')) {
    // Every card has its key (boardCard).
    const cardKey = card.dataset.key ?? '';
    card.classList.toggle('rel', on && related.has(cardKey));
    card.classList.toggle('dim', on && card.dataset.key !== key && !related.has(cardKey));
  }
}

// The card under the pointer or with the focus (mouseover, focusin), none outside the cards.
function onCardHover(event: Event): void {
  if (ui.screen !== 'board') {
    return;
  }
  const card = closestOf(event.target, '#cols .card');
  // Every card has its key (boardCard).
  relate(card === null ? null : card.dataset.key ?? null);
}

// The focus left the cards (focusout to outside one).
function onCardBlur(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next === null || next === undefined || !isElement(next) || next.closest('#cols .card') === null) {
    relate(null);
  }
}

// Every card: its key for the dependency highlight and its workspace's colour stripe.
function boardCard(key: string, workspace: string): HTMLLIElement {
  const item = el('li', `card ${wsClass(workspace)}`.trim());
  item.setAttribute('tabindex', '0');
  item.dataset.key = key;
  return item;
}

// ---------- Where each ticket goes ----------

// The state of a ticket's last job: the jobs list (read from the stream) before the tickets list,
// which may be older; null without one.
function lastJobState(row: TicketRow): JobState | null {
  return jobByKey(keyOf(row))?.state ?? row.job ?? null;
}

// A planned ticket: no job, or a failed or aborted last one (its plan page opens; Start starts it
// again).
function isPlanned(row: TicketRow): boolean {
  const last = lastJobState(row);
  return last === null || RESTARTABLE.includes(last);
}

// A job the factory lands by itself (an automatic landing owns its run and revision).
const landingOf = (job: JobRow): string | null => (typeof job.landing === 'string' && job.landing !== '' ? job.landing : null);
// A pushed job whose current run is merged (the merge request merged or found on its target).
const isMerged = (job: JobRow): boolean => job.state === 'pushed' && job.merged === true;

// A ticket waits for what it lands after: one of them is not merged.
const landsAfter = (row: TicketRow): DependencyRow[] => (Array.isArray(row.lands_after) ? row.lands_after : []);
const waitsForOthers = (row: TicketRow): boolean => landsAfter(row).some((dep) => depState(dep) !== 'merged');

// Whether a planned ticket's planner session waits for the user's answer.
const planWaits = (row: TicketRow): boolean => typeof row.planner_waiting_since === 'string' && row.planner_waiting_since !== '';

// The workspace filter: '' shows every workspace.
const visible = (workspace: string): boolean => state.filter === '' || workspace === state.filter;

// The search: a key ("<ws>/<ticket>" or the ticket alone) or a title holding the text, in any case.
function searched(workspace: string, ticket: string, title: string): boolean {
  const q = state.search.trim().toLowerCase();
  return q === '' || ticket.toLowerCase().includes(q) || `${workspace}/${ticket}`.toLowerCase().includes(q) || title.toLowerCase().includes(q);
}
const jobOnBoard = (job: JobRow): boolean => visible(job.workspace) && searched(job.workspace, job.ticket, titleOf(job));
const ticketOnBoard = (row: TicketRow): boolean => visible(row.workspace) && searched(row.workspace, row.ticket, row.title);

// The board's jobs and tickets, placed: each column's groups in order, each group's entries.
interface Placed {
  next: QueuedRow[];
  blocked: QueuedRow[];
  unqueued: TicketRow[];
  drafts: TicketRow[];
  working: JobRow[];
  paused: JobRow[];
  you: Array<JobRow | TicketRow>;
  stopped: JobRow[];
  pushed: JobRow[];
}

// Places the jobs and the planned tickets the filter and the search show. A failed or aborted job
// whose ticket is queued again is left out: its queued row stands for it. A planned ticket whose
// planner waits for an answer goes to Needs you once, not also to Waiting. An unqueued ticket of a
// failed or aborted job on the board is shown by that job's card.
function placeAll(): Placed {
  const placed: Placed = { next: [], blocked: [], unqueued: [], drafts: [], working: [], paused: [], you: [], stopped: [], pushed: [] };
  const queuedKeys = new Set<string>();
  const planned = (state.tickets ?? []).filter(isPlanned);
  for (const row of planned) {
    if (state.queue !== null && isQueued(row)) {
      queuedKeys.add(keyOf(row));
    }
  }
  const byUpdate = (a: JobRow, b: JobRow): number => b.updated_at.localeCompare(a.updated_at);
  for (const job of state.jobs.filter(jobOnBoard).sort(byUpdate)) {
    if (landingOf(job) !== null || RUNNING.includes(job.state)) {
      placed.working.push(job);
    } else if (job.state === 'paused') {
      placed.paused.push(job);
    } else if (WAITING_STATES.includes(job.state)) {
      placed.you.push(job);
    } else if (RESTARTABLE.includes(job.state)) {
      if (!queuedKeys.has(keyOf(job))) {
        placed.stopped.push(job);
      }
    } else if (job.state === 'pushed' && !isMerged(job)) {
      placed.pushed.push(job);
    }
  }
  const queued: QueuedRow[] = [];
  for (const row of planned.filter(ticketOnBoard)) {
    if (planWaits(row)) {
      placed.you.push(row);
    } else if (state.queue !== null && isQueued(row)) {
      queued.push(row);
    } else if (jobByKey(keyOf(row)) !== null) {
      continue;
    } else if (row.draft) {
      placed.drafts.push(row);
    } else {
      placed.unqueued.push(row);
    }
  }
  queued.sort((a, b) => a.queue_position - b.queue_position);
  placed.next = queued.filter((row) => !waitsForOthers(row));
  placed.blocked = queued.filter(waitsForOthers);
  return placed;
}

// ---------- Landed today ----------

// A landed row of the board: the key, the title, the run's created_at, the merge time (null:
// undated), the automatic landing's status, and the job of that run when the board has it.
interface LandedRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  job: JobRow | null;
}

// Whether a landed run shows over another of its ticket: the later merge time, a dated one over an
// undated one, then the newer run.
const landedOver = (a: LandedRow, b: LandedRow): boolean => (a.merged_at === null) !== (b.merged_at === null) ? a.merged_at !== null
  : a.merged_at !== b.merged_at && a.merged_at !== null && b.merged_at !== null ? Date.parse(a.merged_at) > Date.parse(b.merged_at) : a.created_at > b.created_at;

// The merged jobs and the landings of the last 72 hours, one row per ticket, the run merged last
// (landedOver). A merged job's merge time is its landing's, else its merged merge request's, else
// none (an undated merge is never today, so it shows only under a search's Earlier landings). A row
// opens its job only for the board's current run of the ticket. A live job its automatic landing
// still owns is Working's ("Landing") until the landing archives it, so its run is not also here.
function landedRows(older: readonly LandingRow[] = []): LandedRow[] {
  const landings = [...state.landings, ...older];
  const landing = new Set(state.jobs.filter((job) => landingOf(job) !== null).map(keyOf));
  const runs: LandedRow[] = [];
  for (const job of state.jobs.filter((entry) => isMerged(entry) && !landing.has(keyOf(entry)))) {
    const found = landings.find((row) => keyOf(row) === keyOf(job) && row.created_at === job.created_at);
    const merged = found?.merged_at ?? (hasMr(job) && job.mr.state === 'merged' && typeof job.mr.merged_at === 'string' ? job.mr.merged_at : null);
    runs.push({ workspace: job.workspace, ticket: job.ticket, title: titleOf(job), created_at: job.created_at, merged_at: merged, landing: found?.landing ?? null, job });
  }
  for (const row of landings) {
    const live = jobByKey(keyOf(row));
    const current = live !== null && live.created_at === row.created_at;
    if (!(current && (landing.has(keyOf(row)) || isMerged(live)))) {
      runs.push({ ...row, job: current ? live : null });
    }
  }
  const rows = new Map<string, LandedRow>();
  for (const run of runs) {
    const held = rows.get(keyOf(run));
    if (held === undefined || landedOver(run, held)) {
      rows.set(keyOf(run), run);
    }
  }
  return [...rows.values()];
}

// The browser's local date of a time (YYYY-MM-DD), '' for none or no time.
const localDay = (ts: string | null): string => (ts === null || !Number.isFinite(Date.parse(ts)) ? '' : localTime(ts).slice(0, 10));
const today = (): string => localTime(new Date().toISOString()).slice(0, 10);
const landedToday = (row: LandedRow): boolean => localDay(row.merged_at) === today();
const newestFirst = (a: LandedRow, b: LandedRow): number => (b.merged_at ?? '').localeCompare(a.merged_at ?? '');

// What a landed row opens: the job's Stream when the board has that run (data-open), else the
// archived Task (data-task) when the archive has the ticket, else nothing (a plain row).
function landedCard(row: LandedRow | (LandingRow & { job?: JobRow | null }) | ArchivedRow, archived: boolean): HTMLLIElement {
  const key = keyOf(row);
  const item = boardCard(key, row.workspace);
  item.classList.add('landed');
  const job = 'job' in row ? row.job ?? null : null;
  const inArchive = state.archived.find((entry) => keyOf(entry) === key) ?? (archived ? row : undefined);
  if (job !== null) {
    item.dataset.open = key;
  } else if (inArchive !== undefined) {
    item.dataset.task = key;
  } else {
    item.classList.add('static');
    item.removeAttribute('tabindex');
  }
  const head = el('div', 'row1');
  head.append(el('span', 'key', row.ticket), wsChip(row.workspace));
  if ('merged_at' in row) {
    const at = row.merged_at;
    const when = el('span', 'money', at === null ? 'undated' : localDay(at) === today() ? clock(at) : localTime(at).slice(0, 16));
    if (at !== null) {
      when.setAttribute('title', `Merged at ${localTime(at)}`);
    }
    head.append(when);
  }
  item.append(head, el('div', 'title', row.title));
  if ('landing' in row && row.landing !== null) {
    item.append(el('div', 'meta landing', 'Landing: the factory finishes its automatic landing'));
  }
  return item;
}

// ---------- Home cards (the board's job cards are board-cards.js's) ----------

// The one primary action of a waiting job on the Home, and the job's last outcome. It opens the
// job's page at the stop or the message box (a handed-over branch with the Approve confirmation, a
// branch ready for review on its Merge request screen), except Retry review, Retry and Resume,
// which go at once; a prepared branch also offers Create merge request…, and a handed-over one
// Merged another way….
function yourTurn(job: JobRow): HTMLElement[] {
  const key = keyOf(job);
  const act = el('div', 'act');
  let primary: HTMLButtonElement;
  if (job.state === 'ready_for_human_review') {
    primary = button('btn primary small', 'Review the MR and push', { open: key, screen: 'mr' });
  } else if (job.state === 'handed_over') {
    primary = button('btn primary small', 'Review the MR and push', { open: key, confirm: 'approve' });
    primary.disabled = availability('approve', job) !== '';
  } else if (job.state === 'paused') {
    primary = button('btn primary small', ACTION_LABELS.resume, { run: 'resume', key });
    primary.disabled = availability('resume', job) !== '';
  } else if (reviewFailed(job)) {
    primary = button('btn primary small', ACTION_LABELS.review, { run: 'review', key });
    primary.disabled = availability('review', job) !== '';
  } else if (retryOn(job)) {
    primary = button('btn primary small', ACTION_LABELS.retry, { run: 'retry', key });
    primary.disabled = availability('retry', job) !== '';
  } else {
    const stop = stopEntry(job.stop_code);
    const data: Record<string, string> = { open: key };
    if (job.stop_code === 'mr_push_failed' && canApprove(job)) {
      data.confirm = 'approve';
    } else {
      data.focus = job.stop_kind === 'decision' && stopCount(job) ? 'stop' : 'composer';
    }
    primary = button('btn primary small', stop.button(job), data);
  }
  act.append(primary);
  if (canApprove(job)) {
    act.append(cardConfirmButton(job, 'mr-create'));
  }
  if (job.state === 'handed_over') {
    act.append(cardArmButton(job, 'merged-archive'));
  }
  return [act, ...cardOutcome(key, true)];
}

// The job's last outcome on its card, and the warning of an unknown one.
function cardOutcome(key: string, doubts: boolean): HTMLElement[] {
  const parts: HTMLElement[] = [];
  const outcome = state.outcomes.get(key) ?? null;
  if (outcome !== null) {
    parts.push(el('div', `outcome ${outcome.level}`, outcome.text));
  }
  const doubt = doubts ? state.doubts.get(key) : undefined;
  if (doubt !== undefined && doubt !== '') {
    parts.push(el('div', 'outcome error', doubt));
  }
  return parts;
}

// A Home card's Create merge request…: opens the job's page with that confirmation (data); off with
// the reason as its title while the action is unavailable.
function cardConfirmButton(job: JobRow, action: string, label = `${ACTION_LABELS[action]}…`, data: Record<string, string> = { open: keyOf(job), confirm: action }): HTMLButtonElement {
  const node = button('btn small', label, data);
  const reason = availability(action, job);
  node.disabled = reason !== '';
  if (reason !== '') {
    node.setAttribute('title', reason);
  }
  return node;
}

// A Home card's Merged — archive: confirmed in place on the card, where cardRun arms it, then runs it.
const cardArmButton = (job: JobRow, action: string): HTMLButtonElement =>
  armable(cardConfirmButton(job, action, ACTION_LABELS[action], { run: action, key: keyOf(job) }), action, keyOf(job));

// The Task check of a Waiting row in words: checking…, check: ready, not ready: N blocker, M major,
// check failed (each with " · stale" once the Task file changed after the check), check not
// needed, not checked; a skeleton is a draft.
function checkNote(row: TicketRow): string {
  if (row.draft) {
    return 'draft';
  }
  const check = row.check;
  if (check !== null && typeof check === 'object' && check.running === true) {
    return 'checking…';
  }
  if (check?.state === 'not_needed') {
    return 'check not needed';
  }
  if (check === null || typeof check !== 'object' || check.state === 'none') {
    return 'not checked';
  }
  const text = check.state === 'ready' ? 'check: ready' : check.state === 'failed' ? 'check failed' : `not ready: ${check.blockers} blocker, ${check.majors} major`;
  return `${text}${check.stale ? ' · stale' : ''}`;
}

// What a Waiting row waits for, short: the first DEPS_SHOWN of its lands_after as chips, then
// "+ N more"; null without any.
function depsShort(row: TicketRow): HTMLElement | null {
  const deps = landsAfter(row);
  if (deps.length === 0) {
    return null;
  }
  const line = el('div', 'deps waits');
  line.append(el('span', 'lbl', 'Waits for'), ...deps.slice(0, DEPS_SHOWN).map((dep) => depChip(keyOf(dep), row.workspace, depState(dep))));
  if (deps.length > DEPS_SHOWN) {
    line.append(el('span', 'muted', `+ ${deps.length - DEPS_SHOWN} more`));
  }
  return line;
}

// A Waiting row: the queue position of a queued one (its drag and Alt+Up / Alt+Down move it
// among every workspace's queued tickets), the key, the workspace chip, the check in words
// ("not checked" too), the title and what it waits for in short; the queue's failed start or next
// try and why its plan holds it. A click expands a queued row: Waits for and Needed by in full,
// the chain lines, Open the plan, Start now… and Remove from queue…. A row out of the queue shows
// Open the plan and Add to queue at once; a draft Open the plan. Each then has Archive and Delete….
function waitingRow(row: TicketRow): HTMLLIElement {
  const key = keyOf(row);
  const item = boardCard(key, row.workspace);
  item.classList.add('wrow');
  if (state.highlight === key) {
    item.classList.add('hl');
  }
  item.dataset.ticket = key;
  const queued = state.queue !== null && isQueued(row);
  const head = el('div', 'row1');
  if (queued) {
    item.setAttribute('draggable', 'true');
    item.dataset.q = String(row.queue_position - 1);
    item.dataset.expand = key;
    item.setAttribute('aria-expanded', String(state.expanded.has(key)));
    const pos = el('span', 'pos', String(row.queue_position));
    pos.title = 'Position in the queue: drag, or Alt+Up / Alt+Down';
    head.append(pos);
  }
  head.append(el('span', 'key', row.ticket), wsChip(row.workspace));
  const note = el('span', 'tag cnote', checkNote(row));
  if (checkNote(row) === 'check not needed' && typeof row.check?.check_reason === 'string') {
    note.title = row.check.check_reason;
  }
  head.append(note);
  item.append(head, el('div', 'title', row.title));
  const short = depsShort(row);
  if (short !== null && !(queued && state.expanded.has(key))) {
    item.append(short);
  }
  if (queued && row.queue_error !== null && typeof row.queue_error === 'object') {
    const failed = el('div', 'waits', `Start failed: ${row.queue_error.message}`);
    failed.title = row.queue_error.code;
    item.append(failed);
  }
  // A start that could not fetch: the queue tries again at its next try (HH:MM, local time).
  const retry = queued ? row.queue_retry : null;
  if (retry !== null) {
    const line = el('div', 'waits qretry', `start failed (${retry.code}); next try ${localTime(retry.at).slice(11, 16)}`);
    line.title = `The queue tries again by itself (failure ${retry.retries}); Remove from queue stops it`;
    item.append(line);
  }
  const approvalHeld = row.queue_reason === 'plan approval required';
  const unavailable = row.queue_reason === 'plan unavailable';
  if (queued && typeof row.queue_reason === 'string' && row.queue_reason !== '' && (row.queue_force !== true || approvalHeld || unavailable)) {
    const reason = el('div', 'waits qreason', row.queue_reason);
    reason.title = approvalHeld ? 'Approve the saved Task revision to start.' : unavailable ? 'The queue could not read the saved Task file or its workflow; open the ticket to see why'
      : 'The queue starts a ticket once the Task check of its current Task file is ready';
    item.append(reason);
    if (approvalHeld && row.queue_force === true) {
      item.append(el('div', 'waits qreason', 'plan check forced'));
    }
  }
  const act = el('div', 'act');
  const busy = state.setupPending.has(`ticket:${key}`) || state.ticketConfirm !== null;
  const openPlan = button('btn small', 'Open the plan', { ticket: key });
  if (queued) {
    if (!state.expanded.has(key)) {
      return item;
    }
    item.append(...dependencyLines(key, board.graph, 'div').lines, ...chainLinesOf(key));
    const start = button('btn small', 'Start now…', { qact: 'start', key });
    start.disabled = busy || state.startHolds.has(key);
    const remove = button('btn small', 'Remove from queue…', { qact: 'remove', key });
    remove.disabled = busy || state.setupPending.has(`queue:${key}`);
    act.append(openPlan, start, remove);
  } else if (row.draft) {
    act.append(openPlan);
  } else {
    act.append(openPlan);
    if (state.queue !== null) {
      const add = button('btn small', 'Add to queue', { qtoggle: key });
      add.disabled = state.setupPending.has(`queue:${key}`);
      add.title = 'The factory starts it by itself when a slot is free, what it waits for is merged and its plan check is ready';
      act.append(add);
    }
  }
  // The planned ticket's Archive (one request) and Delete… (its confirmation), after the row's own
  // buttons: the board is where a planned ticket is archived or deleted.
  const archive = button('btn small', 'Archive', { qact: 'archive', key });
  archive.title = 'Move the Task file to .software-factory/archive/';
  const remove = button('btn small danger', 'Delete…', { qact: 'delete', key });
  archive.disabled = busy;
  remove.disabled = busy;
  act.append(archive, remove);
  item.append(act);
  return item;
}

// The queued tickets of every workspace, in their order.
const queuedRows = (): QueuedRow[] => (state.tickets ?? []).filter(isQueued).sort((a, b) => a.queue_position - b.queue_position);

// Add to queue of a row out of the queue, or the confirmed Remove from queue: posted once with the
// workspace and the ticket; the board shows the server's queue.
function queueToggle(key: string): void {
  const row = ticketByKey(key);
  if (row === null || state.queue === null) {
    return;
  }
  const queued = isQueued(row);
  void setupRequest(`queue:${key}`, queued ? 'api/queue/remove' : 'api/queue/add', { workspace: row.workspace, ticket: row.ticket }, 'toast', (data) =>
    ({ level: 'ok', text: queued ? `${key} is out of the queue.` : `${key} is queued at position ${fieldOf(data, 'position')}.` }));
}

// A queued ticket to position to (1-based, in the global queue), by a drop or Alt+Up / Alt+Down;
// nothing outside the queue.
function moveQueued(key: string, to: number): void {
  const row = ticketByKey(key);
  const count = queuedRows().length;
  if (row === null || state.queue === null || !isQueued(row) || to < 1 || to > count || to === row.queue_position) {
    renderBoard();
    return;
  }
  void setupRequest(`queue:${key}`, 'api/queue/move', { workspace: row.workspace, ticket: row.ticket, to }, 'toast', (data) =>
    ({ level: 'ok', text: `${key} moved to position ${fieldOf(data, 'position')}.` }));
}

// Alt+Up / Alt+Down on a queued row: it takes the global position of the queued row shown above or
// below it (the filter and the search may hide the ones between), one place without either.
function moveQueuedBy(key: string, step: -1 | 1): void {
  const row = ticketByKey(key);
  if (row === null || !isQueued(row)) {
    return;
  }
  const shown = [...document.querySelectorAll<HTMLElement>('#list-waiting .card[data-q]')].map((card) => Number(card.dataset.q) + 1).sort((a, b) => a - b);
  const at = shown.indexOf(row.queue_position);
  const target = at >= 0 ? shown[at + step] : undefined;
  moveQueued(key, target ?? row.queue_position + step);
}

// Drag and drop in the queue: a queued row dropped on another takes its global position.
const clearDrop = (): void => document.querySelectorAll('.dragging, .dropbefore').forEach((node) => node.classList.remove('dragging', 'dropbefore'));
function onDragStart(event: DragEvent): void {
  const item = closestOf(event.target, '#list-waiting .card[data-q]');
  if (!item) {
    return;
  }
  // A queued row has its key (waitingRow).
  const ticket = item.dataset.ticket ?? '';
  state.drag = ticket;
  item.classList.add('dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData('text/plain', ticket);
    } catch { // some browsers refuse data here; the drag goes on without it
    }
  }
}
// Over a queued row: the drop place shows before it; anywhere in Waiting the drop is allowed.
function onDragOver(event: DragEvent): void {
  if (state.drag === null) {
    return;
  }
  const item = closestOf(event.target, '#list-waiting .card[data-q]');
  document.querySelectorAll('.dropbefore').forEach((node) => node.classList.remove('dropbefore'));
  if (item) {
    event.preventDefault();
    item.classList.add('dropbefore');
  } else if (closestOf(event.target, '#list-waiting')) {
    event.preventDefault();
  }
}
// The drop: api/queue/move to the place of the row it lands on; elsewhere nothing moves.
function onDrop(event: DragEvent): void {
  if (state.drag === null) {
    return;
  }
  event.preventDefault();
  const item = closestOf(event.target, '#list-waiting .card[data-q]');
  const key = state.drag;
  state.drag = null;
  clearDrop();
  const row = ticketByKey(key);
  if (item && item.dataset.ticket !== key && row !== null && isQueued(row)) {
    const from = row.queue_position - 1;
    const to = Number(item.dataset.q);
    moveQueued(key, (from < to ? to - 1 : to) + 1);
  } else {
    renderBoard();
  }
}
// A drag that ends without a drop.
function onDragEnd(): void {
  state.drag = null;
  clearDrop();
}

// A click on a queued row (not on its buttons or chips): it expands or folds.
function toggleExpanded(key: string): void {
  if (!state.expanded.delete(key)) {
    state.expanded.add(key);
  }
  renderBoard();
  cardOf(key)?.focus();
}

// ---------- Groups and columns ----------

// A group's toggle of a folded group ("Paused 2") or Show N more: open or closed, the page's
// choice ("<column>:<group>" in state.groupsOpen).
function toggleGroup(name: string): void {
  if (!state.groupsOpen.delete(name)) {
    state.groupsOpen.add(name);
  }
  renderBoard();
  document.querySelector<HTMLElement>(`[data-group="${name}"]`)?.focus();
}

// A group of a column: an optional heading (a folding button with the count for a folded group, a
// plain label otherwise; count: the group's entries, its cards unless some are not drawn) and its
// list of cards (none while folded). A folded group opens while it holds the key a chip asked to
// show.
function groupOf(column: BoardColumn, name: string, label: string | null, cards: HTMLLIElement[], folds: boolean, count = cards.length): HTMLElement {
  const id = `${column}:${name}`;
  const box = el('div', `grp grp-${name}`);
  const open = !folds || state.groupsOpen.has(id) || cards.some((card) => card.dataset.key === board.reveal);
  if (label !== null) {
    if (folds) {
      const head = button('grphead', undefined, { group: id });
      head.setAttribute('aria-expanded', String(open));
      head.append(el('span', '', label), el('span', 'n', String(count)));
      box.append(head);
    } else {
      const head = el('h3', 'grplabel', label);
      head.append(el('span', 'n', String(count)));
      box.append(head);
    }
  }
  if (open) {
    const list = el('ul');
    list.append(...cards);
    box.append(list);
  }
  return box;
}

// After other Tasks land: the first BLOCKED_SHOWN rows, then Show N more (Show fewer once open);
// its heading counts them all.
function blockedGroup(rows: QueuedRow[]): HTMLElement {
  const id = 'waiting:blocked-all';
  const all = state.groupsOpen.has(id) || rows.slice(BLOCKED_SHOWN).some((row) => keyOf(row) === board.reveal);
  const box = groupOf('waiting', 'blocked', 'After other Tasks land', (all ? rows : rows.slice(0, BLOCKED_SHOWN)).map(waitingRow), false, rows.length);
  if (rows.length > BLOCKED_SHOWN) {
    box.append(button('linkish grpmore', all ? 'Show fewer' : `Show ${rows.length - BLOCKED_SHOWN} more`, { group: id }));
  }
  return box;
}

// One column: its count, its body, and the empty class (the column shrinks to its name and 0).
function fillColumn(column: BoardColumn, count: number, parts: HTMLElement[]): void {
  byId(`count-${column}`).textContent = String(count);
  byId(`list-${column}`).replaceChildren(...parts);
  byId(`col-${column}`).classList.toggle('empty', count === 0 && parts.length === 0);
}

// Landed today, and with a search Earlier landings and From the archive: Zen spells every
// workspace's count of today, before the filter and the search.
function renderLanded(): void {
  const rows = landedRows();
  const todays = rows.filter(landedToday);
  byId('zen-slot').replaceChildren(coordZen(todays.length));
  const shown = todays.filter((row) => visible(row.workspace) && searched(row.workspace, row.ticket, row.title)).sort(newestFirst);
  const parts: HTMLElement[] = [];
  if (shown.length > 0) {
    parts.push(groupOf('landed', 'today', null, shown.map((row) => landedCard(row, false)), false));
  }
  const q = state.search.trim();
  if (q !== '') {
    const seen = new Set(shown.map(keyOf));
    const found = state.found !== null && state.found.workspace === state.filter && state.found.q === q ? state.found.data : null;
    // The search's older landings join the payload's runs in the same choice of one run per ticket
    // (landedRows: the latest merge time, dated over undated; the job only for the current run).
    const earlier = landedRows(found?.landings ?? []).filter((row) => !landedToday(row) && !seen.has(keyOf(row)))
      .filter((row) => visible(row.workspace) && searched(row.workspace, row.ticket, row.title))
      .sort((a, b) => (b.merged_at ?? '').localeCompare(a.merged_at ?? ''));
    earlier.forEach((row) => seen.add(keyOf(row)));
    parts.push(groupOf('landed', 'earlier', 'Earlier landings', earlier.map((row) => landedCard(row, false)), false));
    if (found === null) {
      parts.push(el('p', 'muted grpnote', 'Searching the older landings and the archive…'));
    } else {
      const archived = found.archived.filter((row) => {
        const fresh = !seen.has(keyOf(row));
        seen.add(keyOf(row));
        return fresh;
      });
      parts.push(groupOf('landed', 'archive', 'From the archive', archived.map((row) => landedCard(row, true)), true));
    }
  }
  fillColumn('landed', shown.length, parts);
}

// The search's answer for the workspace and the text shown: GET api/landings once per change; an
// answer for an older read, or for another workspace or text, is dropped.
function searchLandings(): void {
  const q = state.search.trim();
  const workspace = state.filter;
  if (q === '' || (state.found !== null && state.found.workspace === workspace && state.found.q === q)) {
    return;
  }
  state.searchSeq += 1;
  const seq = state.searchSeq;
  const params = new URLSearchParams();
  params.set('ws', workspace);
  params.set('q', q);
  getJson(`api/landings?${params}`).then((data) => {
    if (seq !== state.searchSeq || state.search.trim() !== q || state.filter !== workspace || !isRecord(data)) {
      return;
    }
    const landings = Array.isArray(data.landings) ? data.landings as LandingRow[] : [];
    const archived = Array.isArray(data.archived) ? data.archived as ArchivedRow[] : [];
    state.found = { workspace, q, data: { landings, archived } };
    renderBoard();
  }, () => undefined);
}

// The search's text typed: the board redraws, the URL keeps it, the older landings are read.
function setSearch(text: string): void {
  if (state.search === text) {
    return;
  }
  state.search = text;
  renderBoard();
  setHash(true);
}

// The board: the top bar (header.js), the four columns, the Coordinator feed (coordinator.js)
// and the home (home.js), whichever main view is shown. The focus stays on the card it was on.
function renderBoard(): void {
  renderHeader();
  const active = document.activeElement;
  const focused = active !== null && active !== undefined && byId('cols').contains(active) && hasDataset(active) && active.classList?.contains('card') ? active.dataset.key ?? null : null;
  board.graph = dependencyGraph();
  const search = byIdAs('board-search', 'input');
  if (search.value !== state.search) {
    search.value = state.search;
  }
  const placed = placeAll();
  const waiting: HTMLElement[] = [];
  if (placed.next.length > 0) {
    waiting.push(groupOf('waiting', 'next', 'Next', placed.next.map(waitingRow), false));
  }
  if (placed.blocked.length > 0) {
    waiting.push(blockedGroup(placed.blocked));
  }
  if (placed.unqueued.length > 0) {
    waiting.push(groupOf('waiting', 'unqueued', 'Not in the queue', placed.unqueued.map(waitingRow), true));
  }
  if (placed.drafts.length > 0) {
    waiting.push(groupOf('waiting', 'drafts', 'Drafts', placed.drafts.map(waitingRow), true));
  }
  fillColumn('waiting', placed.next.length + placed.blocked.length + placed.unqueued.length + placed.drafts.length, waiting);
  const working: HTMLElement[] = [];
  if (placed.working.length > 0) {
    working.push(groupOf('working', 'main', null, placed.working.map(workingCard), false));
  }
  if (placed.paused.length > 0) {
    working.push(groupOf('working', 'paused', 'Paused', placed.paused.map(workingCard), true));
  }
  fillColumn('working', placed.working.length + placed.paused.length, working);
  const you: HTMLElement[] = [];
  // The oldest wait first.
  const since = (entry: JobRow | TicketRow): string => ('state' in entry ? entry.updated_at : entry.planner_waiting_since ?? '');
  const main = [...placed.you].sort((a, b) => since(a).localeCompare(since(b)) || keyOf(a).localeCompare(keyOf(b)));
  if (main.length > 0) {
    you.push(groupOf('you', 'main', null, main.map((entry) => ('state' in entry ? needsCard(entry) : planCard(entry))), false));
  }
  if (placed.stopped.length > 0) {
    you.push(groupOf('you', 'stopped', 'Stopped, waiting for restart or archive', placed.stopped.map(needsCard), true));
  }
  if (placed.pushed.length > 0) {
    you.push(groupOf('you', 'pushed', 'Pushed, waiting for merge', placed.pushed.map(needsCard), true));
  }
  const actionable = actionableCount();
  fillColumn('you', actionable, you);
  renderLanded();
  document.title = `${actionable > 0 ? `(${actionable}) ` : ''}Software Factory`;
  let hint = '';
  if (state.workspaces !== null && state.workspaces.length === 0) {
    hint = 'No workspace yet: Settings adds the local checkout of a repository to work in.';
  } else if (state.tickets !== null && state.tickets.length === 0 && state.jobs.length === 0) {
    hint = 'No ticket yet: New ticket writes one, and its conversation plans it.';
  }
  byId('board-hint').textContent = hint;
  byId('board-hint').hidden = hint === '';
  renderCoordinator();
  renderHome();
  if (focused !== null) {
    cardOf(focused)?.focus();
  }
  showRelated();
  showHighlight();
  searchLandings();
  scheduleRefresh();
  scheduleMidnight();
}

// The new ticket's row, once the stream lists it: scrolled to and focused once; it stays
// highlighted until another ticket is created. A folded group holding it opens.
function showHighlight(): void {
  if (state.highlight === null || state.highlightShown || ui.screen !== 'board') {
    return;
  }
  let card = document.querySelector<HTMLElement>(`#list-waiting .card[data-ticket="${state.highlight}"]`);
  if (card === null && ticketByKey(state.highlight) !== null) {
    board.reveal = state.highlight;
    state.highlightShown = true;
    renderBoard();
    board.reveal = null;
    card = document.querySelector<HTMLElement>(`#list-waiting .card[data-ticket="${state.highlight}"]`);
  }
  if (card !== null) {
    state.highlightShown = true;
    card.scrollIntoView({ block: 'nearest' });
    card.focus();
  }
}

// While a card runs and the page is visible, api/jobs is read again every REFRESH_MS, so the steps
// and the cost move; while the board is shown and nothing runs, every IDLE_REFRESH_MS, so the
// landings follow. One timer, one read at a time; nothing else is polled.
const anyRunning = (): boolean => state.jobs.some((job) => visible(job.workspace) && RUNNING.includes(job.state));
const refreshDue = (): number | null => (document.visibilityState === 'hidden' ? null : anyRunning() ? REFRESH_MS : ui.screen === 'board' ? IDLE_REFRESH_MS : null);
function scheduleRefresh(): void {
  const due = refreshDue();
  if (state.refresh !== null || due === null) {
    return;
  }
  state.refresh = setTimeout(() => {
    if (refreshDue() === null) {
      state.refresh = null;
      return;
    }
    // A jobs event of the stream during the read is newer than its answer.
    const seen = state.jobsSeen;
    getText('api/jobs').then((text) => {
      if (state.jobsSeen === seen) {
        state.jobs = jobsOf(text);
        state.landings = landingsOf(text);
      }
    }, () => undefined).finally(() => {
      state.refresh = null;
      renderJobs();
    });
  }, due);
}

// At the browser's local midnight the board draws again: Landed today starts empty for the new day.
let midnightTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleMidnight(): void {
  if (midnightTimer !== null) {
    return;
  }
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  midnightTimer = setTimeout(() => {
    midnightTimer = null;
    renderBoard();
  }, Math.max(1000, next.getTime() - now.getTime()));
}

// ---------- The toast: the board's messages ----------

// One message at a time, a new one replacing the old: ok and info go after TOAST_MS (not while
// the pointer is on it), errors stay until closed; × and Escape close it.
function toast(outcome: Outcome | null): void {
  const node = byId('toast');
  clearTimeout(state.toastTimer ?? undefined);
  state.toastTimer = null;
  state.toastLevel = outcome?.level ?? null;
  if (outcome === null) {
    node.hidden = true;
    byId('toast-text').textContent = '';
    return;
  }
  const alert = outcome.level === 'error' || outcome.level === 'warn';
  node.setAttribute('role', alert ? 'alert' : 'status');
  node.className = alert ? 'err' : '';
  byId('toast-text').textContent = outcome.text;
  node.hidden = false;
  armToast();
}

function armToast(): void {
  if ((state.toastLevel === 'ok' || state.toastLevel === 'info') && !state.toastHover && state.toastTimer === null) {
    state.toastTimer = setTimeout(() => toast(null), TOAST_MS);
  }
}
