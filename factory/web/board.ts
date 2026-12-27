// board.js, places the jobs, the plans and the coordinator's questions on the Board, counts them and
// draws its columns and dependencies. board-cards.js draws the cards.
'use strict';

// Column names match the col-, list- and count- IDs in dashboard.html.
type BoardColumn = 'waiting' | 'working' | 'you' | 'landed';

const closestOf = (target: EventTarget | null | undefined, selector: string): HTMLElement | null => (target !== undefined && isElement(target) ? target.closest<HTMLElement>(selector) : null);
const fieldOf = (data: unknown, name: string): unknown => (isRecord(data) ? data[name] : undefined);
const isQueued = (row: TicketRow): row is QueuedRow => Number.isInteger(row.queue_position);

const RESTARTABLE: readonly JobState[] = ['failed', 'aborted'];
// A job waiting for a usage limit holds its slot.
const RUNNING: readonly JobState[] = ['starting', 'working', 'running_step', 'awaiting_review', 'preparing_mr', 'waiting_limit'];
const REFRESH_MS = 15000;
const IDLE_REFRESH_MS = 60000;
const TOAST_MS = 6000;
const BLOCKED_SHOWN = 8;
const DEPS_SHOWN = 2;

const canApprove = (job: JobRow): boolean => job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && typeof job.prepared_commit === 'string');

const checkoutLine = (job: JobRow): string => `In your checkout on ${job.branch}`;
const skippedNote = (job: JobRow): string => (job.handoff_skipped !== null && typeof job.handoff_skipped === 'object' ? `Not handed over to your checkout: ${job.handoff_skipped.message} ` : '');

const hasMr = (job: JobRow): job is JobRow & { mr: JobMr } => job.mr !== null && typeof job.mr === 'object';
const mrOff = (job: JobRow): string => (job.mr_host === null || typeof job.mr_host !== 'object' ? 'the Git host is not known yet.'
  : typeof job.mr_host.reason === 'string' && job.mr_host.reason !== '' ? `${job.mr_host.reason}.` : '');

const SESSION_CODES: readonly string[] = ['serve_restarted', 'session_failed', 'turn_failed', 'max_turns', 'sandbox_unavailable', 'permission_mode_mismatch', 'publish_failed', 'tool_stalled'];
// A workflow_sandbox_unavailable stop shows the published iteration because no session stopped.
function shownIteration(job: JobRow): number {
  const underWay = job.state === 'starting' || job.state === 'working' || (job.availability?.resume === '' && job.paused?.step === 'turn')
    || (job.state === 'needs_human' && SESSION_CODES.includes(job.error?.code ?? '') && job.stop_code !== 'workflow_sandbox_unavailable');
  return Math.max(1, underWay ? job.iteration + 1 : job.iteration);
}

const ownStepName = (job: JobRow): string | undefined => (job.own_step === undefined ? undefined : wpHuman(job.own_step.id));
const pausedWords = (job: JobRow): string => `Paused by you during ${ownStepName(job) ?? (job.early_step === true ? 'a workflow step' : `iteration ${shownIteration(job)}`)}`;

function reviewSentence(it: number, { review, gate }: ReviewersNow): string {
  if (review === null || gate === null || (!review && !gate)) {
    return `Awaiting review of iteration ${it}`;
  }
  return `${review && gate ? 'Claude and Codex are' : review ? 'Claude is' : 'The Codex gate is'} reviewing iteration ${it}`;
}

// Without detail, assume Codex reviews and use the job's Claude setting.
function sentence(job: JobRow, reviewers?: ReviewersNow): string {
  const it = shownIteration(job);
  switch (job.state) {
    case 'starting':
      return 'The worktree is being created and the Implementer starts';
    case 'working':
      return `The Implementer is working on iteration ${it}`;
    case 'running_step':
      return ownStepSentence(job) ?? 'Running a workflow step';
    case 'paused':
      return pausedWords(job);
    case 'waiting_limit': {
      const name = ownStepName(job);
      const early = job.early_step === true;
      const place = name ?? (early ? 'workflow step' : `iteration ${it}`);
      if (job.limit?.kind === 'login') {
        return job.limit.reset_seen === true ? `The Claude login retry is due (${place})` : `Waiting for the Claude login to renew (retry at ${limitClock(job) ?? 'its time'}, ${place})`;
      }
      const who = LIMIT_PROVIDERS[job.limit?.provider ?? ''] ?? 'The';
      if (job.limit?.reset_seen === true) {
        return `The ${who} usage limit reset during ${early && name === undefined ? 'a ' : ''}${place}; the job waits for you`;
      }
      return `Waiting for limits: the ${who} usage limit resets at ${limitClock(job) ?? 'its reset'} (${place})`;
    }
    case 'awaiting_review':
      return reviewSentence(it, reviewers ?? { review: claudeOn(job), gate: true });
    case 'preparing_mr':
      return typeof job.preparation_label === 'string' && job.preparation_label !== '' ? job.preparation_label : 'Writing the MR text';
    case 'needs_human':
      return jobStop(job).sentence(job).replace(/\.$/, '');
    case 'ready_for_human_review':
      return 'Reviews are clean and the MR text is written. Push when you are happy';
    case 'handed_over':
      return checkoutLine(job);
    case 'pushed':
      return `Pushed at ${clock(job.updated_at)}`;
    case 'completed':
      return 'Workflow completed';
    case 'aborted':
      return 'Aborted by you. The branch stays';
    default:
      return job.state === 'failed' ? 'Failed' : job.state;
  }
}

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
  if (job.state === 'running_step') {
    return { who: 'Factory', what: 'running a workflow step' };
  }
  return { who: 'Implementer', what: 'starting' };
}

const jobByKey = (key: string | null): JobRow | null => state.jobs.find((job) => keyOf(job) === key) ?? null;
const ticketByKey = (key: string | null): TicketRow | null => (state.tickets ?? []).find((row) => keyOf(row) === key) ?? null;
const titleOf = (job: JobRow): string => (typeof job.title === 'string' && job.title !== '' ? job.title : job.branch);

interface DependencyGraph {
  deps: Map<string, DependencyRow[]>;
  needed: Map<string, string[]>;
}
// A dependency chip can temporarily open a folded group so its target card can be focused.
// waiting counts what waits for the user in every workspace, whatever the search: null until the jobs
// and the tickets are known. folded has the group of each card that the last drawing left out.
const board: { graph: DependencyGraph; reveal: string | null; waiting: number | null; folded: Map<string, string> } = {
  graph: { deps: new Map(), needed: new Map() }, reveal: null, waiting: null, folded: new Map(),
};

// These names match the workspace color tokens in app.css.
const WS_COLORS: readonly string[] = ['blue', 'teal', 'green', 'olive', 'orange', 'red', 'purple', 'grey'];

function wsClass(name: string): string {
  const color = (state.workspaces ?? []).find((row) => row.name === name)?.color;
  return color !== undefined && WS_COLORS.includes(color) ? `ws-${color}` : '';
}

function wsLabel(name: string): string {
  const label = (state.workspaces ?? []).find((row) => row.name === name)?.label;
  return label !== undefined && label !== '' ? label : name;
}

function wsDot(name: string): HTMLElement {
  const dot = el('i', `wsdot ${wsClass(name)}`.trim());
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function wsChip(name: string): HTMLElement {
  const chip = el('span', `wschip ${wsClass(name)}`.trim(), wsLabel(name));
  chip.setAttribute('title', `Workspace ${name}`);
  return chip;
}

// The title spells out the state because some dependency marks are shared.
const DEP_MARK: Readonly<Record<DependencyState, string>> = { merged: '✓', pushed: '⧗', running: '⧗', completed: '✓', planned: '⧗', missing: '✗' };
const DEP_WORD: Readonly<Record<DependencyState, string>> = { merged: 'merged', pushed: 'pushed, not merged yet', running: 'running', completed: 'completed without a change', planned: 'planned, not started', missing: 'no Task file and no job' };
const depState = (dep: DependencyRow): DependencyState => (Object.hasOwn(DEP_MARK, dep.state) ? dep.state : 'missing');
// Match fulfilsLandsAfter in src/setup-dependencies.ts.
const depOpen = (dep: DependencyRow): boolean => !['merged', 'completed'].includes(depState(dep));
const depLabel = (key: string, workspace: string): string => (key.startsWith(`${workspace}/`) ? key.slice(workspace.length + 1) : key);

const jobLandsAfter = (): JobDependencies[] => state.jobLandsAfter as JobDependencies[];

// Nonempty dependency rows for live jobs take precedence over planned rows.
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

// Breadth-first search finds the shortest cycle through key, or returns null.
function cycleThrough(key: string, deps: ReadonlyMap<string, DependencyRow[]>): string[] | null {
  const parent = new Map<string, string | null>([[key, null]]);
  const queue = [key];
  while (queue.length > 0) {
    const at = queue.shift();
    if (at === undefined) {
      break;
    }
    for (const dep of deps.get(at) ?? []) {
      const next = keyOf(dep);
      if (next === key) {
        const path: string[] = [];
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

// Show the fulfilled dependencies too while at least one is open.
function dependencyLines(key: string, graph: DependencyGraph, className: 'div' | 'span'): { waits: HTMLElement | null; needed: HTMLElement | null; cycle: HTMLElement | null; lines: HTMLElement[]; open: string[] } {
  const workspace = key.slice(0, key.indexOf('/'));
  const deps = graph.deps.get(key) ?? [];
  const open = deps.filter(depOpen).map(keyOf);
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

const CHAIN_PHRASES: Readonly<Record<ChainState, (part: ChainPart) => string>> = {
  ready: () => 'ready to submit', on_part: (part) => `to be moved onto ${part.base}`, submitted: () => 'submitted',
  working: () => 'in progress', stopped: () => 'waits for you', completed: () => 'completed without a change', planned: () => 'planned', merged: () => 'merged',
};

// Count a part number as merged as soon as any of its tickets merges, even out of order.
// Describe the first part number with no merge using its first ticket in server order.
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

const boardCards = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('#cols .card')];
const cardOf = (key: string): HTMLElement | null => boardCards().find((card) => card.dataset.key === key) ?? null;

// A job and a plan of one ticket have the same key, so a card is known by its kind too.
const jobCardId = (key: string): string => `job ${key}`;
const planCardId = (key: string): string => `plan ${key}`;
function cardId({ dataset }: HTMLElement): string {
  const key = dataset.key ?? '';
  return dataset.question !== undefined ? `question ${key}` : dataset.ticket !== undefined ? planCardId(key) : dataset.open !== undefined ? jobCardId(key) : `landed ${key}`;
}
const cardById = (id: string): HTMLElement | null => boardCards().find((card) => cardId(card) === id) ?? null;
const groupButton = (id: string): HTMLElement | null => document.querySelector<HTMLElement>(`#cols [data-group="${id}"]`);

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

function relate(key: string | null): void {
  if (ui.related === key) {
    return;
  }
  ui.related = key;
  showRelated();
}

function showRelated(): void {
  const graph = board.graph;
  const key = ui.related;
  const related = new Set(key === null ? [] : [...(graph.deps.get(key) ?? []).map(keyOf), ...(graph.needed.get(key) ?? [])]);
  const on = related.size > 0;
  for (const card of document.querySelectorAll<HTMLElement>('#cols .card')) {
    const cardKey = card.dataset.key ?? '';
    card.classList.toggle('rel', on && related.has(cardKey));
    card.classList.toggle('dim', on && card.dataset.key !== key && !related.has(cardKey));
  }
}

function onCardHover(event: Event): void {
  if (ui.screen !== 'board') {
    return;
  }
  const card = closestOf(event.target, '#cols .card');
  relate(card === null ? null : card.dataset.key ?? null);
}

function onCardBlur(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next === null || next === undefined || !isElement(next) || next.closest('#cols .card') === null) {
    relate(null);
  }
}

function boardCard(key: string, workspace: string): HTMLLIElement {
  const item = el('li', `card ${wsClass(workspace)}`.trim());
  item.setAttribute('tabindex', '0');
  item.dataset.key = key;
  return item;
}

// Prefer the jobs list because the tickets list may be older. Null means neither has a job.
function lastJobState(row: TicketRow): JobState | null {
  return jobByKey(keyOf(row))?.state ?? row.job ?? null;
}

function isPlanned(row: TicketRow): boolean {
  const last = lastJobState(row);
  return last === null || last === 'completed' || RESTARTABLE.includes(last);
}

const landingOf = (job: JobRow): string | null => (typeof job.landing === 'string' && job.landing !== '' ? job.landing : null);
const isMerged = (job: JobRow): boolean => job.state === 'pushed' && job.merged === true;

const landsAfter = (row: TicketRow): DependencyRow[] => (Array.isArray(row.lands_after) ? row.lands_after : []);
const waitsForOthers = (row: TicketRow): boolean => landsAfter(row).some(depOpen);

const planWaits = (row: TicketRow): boolean => typeof row.planner_waiting_since === 'string' && row.planner_waiting_since !== '';

const visible = (workspace: string): boolean => state.filter === '' || workspace === state.filter;

function searched(workspace: string, ticket: string, title: string): boolean {
  const q = state.search.trim().toLowerCase();
  return q === '' || ticket.toLowerCase().includes(q) || `${workspace}/${ticket}`.toLowerCase().includes(q) || title.toLowerCase().includes(q);
}
const jobOnBoard = (job: JobRow): boolean => visible(job.workspace) && searched(job.workspace, job.ticket, titleOf(job));
const ticketOnBoard = (row: TicketRow): boolean => visible(row.workspace) && searched(row.workspace, row.ticket, row.title);

interface Placed {
  next: QueuedRow[];
  blocked: QueuedRow[];
  unqueued: TicketRow[];
  drafts: TicketRow[];
  working: JobRow[];
  coordinator: JobRow[];
  paused: JobRow[];
  answer: Array<CoordinatorQuestion | TicketRow>;
  decide: JobRow[];
  review: JobRow[];
  checkout: JobRow[];
  stopped: JobRow[];
  completed: JobRow[];
  pushed: JobRow[];
}

const waitingCount = ({ answer, decide, review, checkout }: Placed): number => answer.length + decide.length + review.length + checkout.length;

// A time that cannot be read comes after every other one.
function byTime(a: string, b: string): number {
  const [x, y] = [a, b].map((time) => (Number.isFinite(Date.parse(time)) ? Date.parse(time) : Infinity)) as [number, number];
  return x === y ? 0 : x < y ? -1 : 1;
}
const oldestFirst = (a: JobRow, b: JobRow): number => byTime(a.updated_at, b.updated_at) || keyOf(a).localeCompare(keyOf(b));

const isPlan = (entry: CoordinatorQuestion | TicketRow): entry is TicketRow => 'ticket' in entry;
const questionNumber = (id: string): number => Number(/^q(\d+)$/.exec(id)?.[1] ?? Number.MAX_SAFE_INTEGER);
function answerOrder(a: CoordinatorQuestion | TicketRow, b: CoordinatorQuestion | TicketRow): number {
  const since = (entry: CoordinatorQuestion | TicketRow): string => (isPlan(entry) ? entry.planner_waiting_since ?? '' : entry.at);
  const first = byTime(since(a), since(b));
  if (first !== 0 || isPlan(a) !== isPlan(b)) {
    return first || (isPlan(a) ? 1 : -1);
  }
  return isPlan(a) && isPlan(b) ? keyOf(a).localeCompare(keyOf(b)) : !isPlan(a) && !isPlan(b) ? questionNumber(a.id) - questionNumber(b.id) || a.id.localeCompare(b.id) : 0;
}

// Where every card stands at the time now: with all for the counts, which no choice of a workspace and
// no search changes. Questions pass both. Hide failed, aborted or completed jobs queued again. Put
// plans waiting for answers in Answer even if queued or beside a job that ended. For other plans, an
// existing job takes precedence over a draft or unqueued plan.
function placeAll(now: number, all = false): Placed {
  const placed: Placed = { next: [], blocked: [], unqueued: [], drafts: [], working: [], coordinator: [], paused: [], answer: [...coord.questions], decide: [], review: [], checkout: [], stopped: [], completed: [], pushed: [] };
  const connected = coordinatorConnected(now);
  const queuedKeys = new Set<string>();
  const planned = (state.tickets ?? []).filter(isPlanned);
  for (const row of planned) {
    if (state.queue !== null && isQueued(row)) {
      queuedKeys.add(keyOf(row));
    }
  }
  const byUpdate = (a: JobRow, b: JobRow): number => b.updated_at.localeCompare(a.updated_at);
  for (const job of state.jobs.filter((row) => all || jobOnBoard(row)).sort(byUpdate)) {
    if (landingOf(job) !== null || RUNNING.includes(job.state)) {
      placed.working.push(job);
    } else if (job.state === 'paused') {
      placed.paused.push(job);
    } else if (job.state === 'ready_for_human_review') {
      placed.review.push(job);
    } else if (job.state === 'handed_over') {
      placed.checkout.push(job);
    } else if (queuedKeys.has(keyOf(job)) && (job.state === 'completed' || RESTARTABLE.includes(job.state))) {
      continue;
    } else if (job.state === 'needs_human' || recentAbort(job, now)) {
      // A connected coordinator answers these where the factory lands by itself, but for the stops
      // that only the user may decide.
      (connected && autoLands(job.workspace) && job.home_user_only !== true ? placed.coordinator : placed.decide).push(job);
    } else if (RESTARTABLE.includes(job.state)) {
      placed.stopped.push(job);
    } else if (job.state === 'completed') {
      placed.completed.push(job);
    } else if (job.state === 'pushed' && !isMerged(job)) {
      placed.pushed.push(job);
    }
  }
  const queued: QueuedRow[] = [];
  for (const row of planned.filter((each) => all || ticketOnBoard(each))) {
    if (planWaits(row)) {
      placed.answer.push(row);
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
  placed.answer.sort(answerOrder);
  for (const group of [placed.decide, placed.review, placed.checkout, placed.coordinator]) {
    group.sort(oldestFirst);
  }
  return placed;
}

interface LandedRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  // Whether the run's job directory is archived.
  archived_run: boolean;
  job: JobRow | null;
}

// The latest merge wins. Dated beats undated, then the newer run breaks ties.
const landedOver = (a: LandedRow, b: LandedRow): boolean => (a.merged_at === null) !== (b.merged_at === null) ? a.merged_at !== null
  : a.merged_at !== b.merged_at && a.merged_at !== null && b.merged_at !== null ? Date.parse(a.merged_at) > Date.parse(b.merged_at) : a.created_at > b.created_at;

// A landed card can open a live job only when both rows refer to the same run.
// Skip runs displayed in Working during automatic landing so they appear only once.
// Undated merges appear only in search results.
function landedRows(older: readonly LandingRow[] = []): LandedRow[] {
  const landings = [...state.landings, ...older];
  const landing = new Set(state.jobs.filter((job) => landingOf(job) !== null).map(keyOf));
  const runs: LandedRow[] = [];
  for (const job of state.jobs.filter((entry) => isMerged(entry) && !landing.has(keyOf(entry)))) {
    const found = landings.find((row) => keyOf(row) === keyOf(job) && row.created_at === job.created_at);
    const merged = found?.merged_at ?? (hasMr(job) && job.mr.state === 'merged' && typeof job.mr.merged_at === 'string' ? job.mr.merged_at : null);
    runs.push({ workspace: job.workspace, ticket: job.ticket, title: titleOf(job), created_at: job.created_at, merged_at: merged, landing: found?.landing ?? null, archived_run: false, job });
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

const localDay = (ts: string | null): string => (ts === null || !Number.isFinite(Date.parse(ts)) ? '' : localTime(ts).slice(0, 10));
const today = (): string => localTime(new Date().toISOString()).slice(0, 10);
const landedToday = (row: LandedRow): boolean => localDay(row.merged_at) === today();
const newestFirst = (a: LandedRow, b: LandedRow): number => (b.merged_at ?? '').localeCompare(a.merged_at ?? '');

function landedCard(row: LandedRow | (LandingRow & { job?: JobRow | null }) | ArchivedRow, archived: boolean): HTMLLIElement {
  const key = keyOf(row);
  const item = boardCard(key, row.workspace);
  item.classList.add('landed');
  const job = 'job' in row ? row.job ?? null : null;
  const inArchive = state.archived.find((entry) => keyOf(entry) === key) ?? (archived ? row : undefined);
  if (job !== null) {
    item.dataset.open = key;
  } else if ('archived_run' in row && row.archived_run === true) {
    item.dataset.archive = key;
    item.dataset.archiveRun = row.created_at;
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
      add.title = 'The factory starts it by itself when a slot is free, what it waits for is merged or completed without a change and its plan check is ready';
      act.append(add);
    }
  }
  const archive = button('btn small', 'Archive', { qact: 'archive', key });
  archive.title = 'Move the Task file to .software-factory/archive/';
  const remove = button('btn small danger', 'Delete…', { qact: 'delete', key });
  archive.disabled = busy;
  remove.disabled = busy;
  act.append(archive, remove);
  item.append(act);
  return item;
}

const queuedRows = (): QueuedRow[] => (state.tickets ?? []).filter(isQueued).sort((a, b) => a.queue_position - b.queue_position);

function queueToggle(key: string): void {
  const row = ticketByKey(key);
  if (row === null || state.queue === null) {
    return;
  }
  const queued = isQueued(row);
  void setupRequest(`queue:${key}`, queued ? 'api/queue/remove' : 'api/queue/add', { workspace: row.workspace, ticket: row.ticket }, 'toast', (data) =>
    ({ level: 'ok', text: queued ? `${key} is out of the queue.` : `${key} is queued at position ${fieldOf(data, 'position')}.` }));
}

// The destination is a one-based position in the global queue.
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

// Alt+Up or Alt+Down moves to the next visible row in queue order, skipping hidden tickets.
// With no visible row in that direction, try one slot in the global queue.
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

const clearDrop = (): void => document.querySelectorAll('.dragging, .dropbefore').forEach((node) => node.classList.remove('dragging', 'dropbefore'));
function onDragStart(event: DragEvent): void {
  const item = closestOf(event.target, '#list-waiting .card[data-q]');
  if (!item) {
    return;
  }
  const ticket = item.dataset.ticket ?? '';
  state.drag = ticket;
  item.classList.add('dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData('text/plain', ticket);
    } catch { // A browser can refuse setData. state.drag still tracks the drag.
    }
  }
}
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
// Insert before the target. For a downward drop, removing the source shifts the target up.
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
function onDragEnd(): void {
  state.drag = null;
  clearDrop();
}

function toggleExpanded(key: string): void {
  if (!state.expanded.delete(key)) {
    state.expanded.add(key);
  }
  renderBoard();
  cardOf(key)?.focus();
}

function toggleGroup(name: string): void {
  if (!state.groupsOpen.delete(name)) {
    state.groupsOpen.add(name);
  }
  renderBoard();
  document.querySelector<HTMLElement>(`[data-group="${name}"]`)?.focus();
}

// A dependency reveal opens a folded group without changing the saved toggle.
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
  } else {
    cards.forEach((card) => board.folded.set(cardId(card), id));
  }
  return box;
}

function blockedGroup(rows: QueuedRow[]): HTMLElement {
  const id = 'waiting:blocked-all';
  const all = state.groupsOpen.has(id) || rows.slice(BLOCKED_SHOWN).some((row) => keyOf(row) === board.reveal);
  const box = groupOf('waiting', 'blocked', 'After other Tasks land', (all ? rows : rows.slice(0, BLOCKED_SHOWN)).map(waitingRow), false, rows.length);
  if (!all) {
    rows.slice(BLOCKED_SHOWN).forEach((row) => board.folded.set(planCardId(keyOf(row)), id));
  }
  if (rows.length > BLOCKED_SHOWN) {
    box.append(button('linkish grpmore', all ? 'Show fewer' : `Show ${rows.length - BLOCKED_SHOWN} more`, { group: id }));
  }
  return box;
}

// Until the data arrives, leave the count blank and keep the column full size.
function fillColumn(column: BoardColumn, count: number, parts: HTMLElement[], known = true, words = String(count)): void {
  byId(`count-${column}`).textContent = known ? words : '';
  byId(`list-${column}`).replaceChildren(...parts);
  byId(`col-${column}`).classList.toggle('empty', known && count === 0 && parts.length === 0);
}

// Wait for the first landings payload before showing Zen or the count to avoid a flash of zero.
function renderLanded(): void {
  const rows = landedRows();
  const todays = rows.filter(landedToday);
  byId('zen-slot').replaceChildren(...(state.landingsLoaded ? [coordZen(todays.length)] : []));
  const shown = todays.filter((row) => visible(row.workspace) && searched(row.workspace, row.ticket, row.title)).sort(newestFirst);
  const parts: HTMLElement[] = [];
  if (shown.length > 0) {
    parts.push(groupOf('landed', 'today', null, shown.map((row) => landedCard(row, false)), false));
  }
  const q = state.search.trim();
  if (q !== '') {
    const seen = new Set(shown.map(keyOf));
    const found = state.found !== null && state.found.workspace === state.filter && state.found.q === q ? state.found.data : null;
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
  fillColumn('landed', shown.length, parts, state.landingsLoaded);
}

// Drop responses from older reads or a workspace or search that the user has left.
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

function setSearch(text: string): void {
  if (state.search === text) {
    return;
  }
  state.search = text;
  renderBoard();
  setHash(true);
}

// Notes what has the focus on the Board before a redraw and returns what gives it back: to the same
// card, to the button of the group that has the card folded now, or to the same group's button. A
// question also keeps it on its chat link. Its card takes it when only the link is gone, and the
// Board's heading when the question is.
function keepBoardFocus(): () => void {
  const active = document.activeElement;
  const group = closestOf(active, '#cols [data-group]')?.dataset.group;
  if (group !== undefined) {
    return () => groupButton(group)?.focus();
  }
  const card = closestOf(active, '#cols .card');
  const question = card?.dataset.question !== undefined;
  if (card === null || (card !== active && !question)) {
    return () => undefined;
  }
  const id = cardId(card);
  const key = card.dataset.key ?? '';
  const onLink = card !== active;
  // The ticket's only card can become one of another kind, as a queued plan that starts does.
  const alone = boardCards().every((other) => other === card || other.dataset.key !== key);
  return () => {
    const shown = cardById(id);
    const fold = board.folded.get(id);
    if (shown !== null) {
      ((onLink ? shown.querySelector<HTMLElement>('a') : null) ?? shown).focus();
    } else if (fold !== undefined) {
      groupButton(fold)?.focus();
    } else if (question) {
      byId('board-title').focus();
    } else if (alone) {
      cardOf(key)?.focus();
    }
  };
}

// One time holds for the counts, the cards and the next cutoff, so that they always agree.
function renderBoard(): void {
  const now = Date.now();
  const ticketsKnown = state.jobsLoaded && state.tickets !== null;
  const waitingNow = waitingCount(placeAll(now, true));
  board.waiting = ticketsKnown ? waitingNow : null;
  renderHeader();
  const giveFocusBack = keepBoardFocus();
  board.folded.clear();
  board.graph = dependencyGraph();
  const search = byIdAs('board-search', 'input');
  if (search.value !== state.search) {
    search.value = state.search;
  }
  // After renderHeader, which can take back the choice of a workspace that is gone.
  const placed = placeAll(now);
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
  fillColumn('waiting', placed.next.length + placed.blocked.length + placed.unqueued.length + placed.drafts.length, waiting, ticketsKnown);
  fillColumn('working', placed.working.length + placed.coordinator.length + placed.paused.length, workingGroups(placed), state.jobsLoaded);
  // The column keeps its room while a choice or a search hides all that waits.
  const shown = waitingCount(placed);
  fillColumn('you', waitingNow, youGroups(placed), ticketsKnown, shown === waitingNow ? String(waitingNow) : `${shown} of ${waitingNow}`);
  renderLanded();
  renderTitle();
  const loading = loadLine();
  let hint = loading !== null && ui.screen === 'board' ? loading : '';
  if (loading === null && (state.workspaces ?? []).length === 0) {
    hint = 'No workspace yet: Settings adds the local checkout of a repository to work in.';
  } else if (loading === null && (state.tickets ?? []).length === 0 && state.jobs.length === 0) {
    hint = 'No ticket yet: New ticket writes one, and its conversation plans it.';
  }
  byId('board-hint').textContent = hint;
  byId('board-hint').hidden = hint === '';
  giveFocusBack();
  showRelated();
  showHighlight();
  searchLandings();
  scheduleRefresh();
  scheduleMidnight();
  scheduleCutoff(now);
}

// Wait for the new ticket's row to arrive before scrolling to it. Reveal its group if folded.
// Scroll only once. Keep the highlight until the next ticket is created.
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
    // The row can arrive after the user went to the bar or the skip link, which then keep the focus.
    // The menu Settings can be open with no focus in it, after a click beside its items.
    if (!settingsMenuOpen && !onBar(document.activeElement)) {
      card.focus();
    }
  }
}

// Poll for progress and cost while jobs run, and for landings on the idle Board.
// Keep the timer set through the read to prevent overlaps.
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
    // A jobs stream event during the read wins over the HTTP response.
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

// Redraw at the browser's local midnight so today's counts roll over without a payload.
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
