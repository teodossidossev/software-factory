// home.js, the Home page: it groups jobs by what the user can do. Its tab count spans all workspaces,
// while the page uses the workspace filter.
// Render job text as text nodes so job data cannot become HTML.
'use strict';

const HOME_QUIET_MS = 2 * 60 * 60 * 1000;
// Match the server's STATUS_REQUEST_MS so Home and the server agree when a request expires.
const HOME_ASK_MS = 2 * 60 * 1000;
const HOME_DAY_MS = 24 * 60 * 60 * 1000;
const HOME_DECIDE_MS = 7 * HOME_DAY_MS;
// Larger setTimeout delays can overflow and fire immediately.
const HOME_TIMER_MAX_MS = 2 ** 31 - 1;

// A null status time means the coordinator counts as disconnected.
const homeCoord: { statusAt: string | null; requestedAt: string | null; reads: number } = { statusAt: null, requestedAt: null, reads: 0 };
const homeTimer: { id: ReturnType<typeof setTimeout> | null; at: number | null } = { id: null, at: null };
const homeWorkspaces = { reads: 0, seen: 0 };

// On return, focus the opener if it is visible in this view. Fall back to the heading.
function showMain(view: MainView): void {
  const returning = ui.job !== null || ui.ticket !== null || !['home', 'board'].includes(ui.screen);
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = view;
  ui.job = null;
  ui.ticket = null;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('board').hidden = false;
  byId('home').hidden = view !== 'home';
  byId('cols').hidden = view !== 'board';
  renderBoard();
  setHash();
  if (returning) {
    const card = ui.opener === null ? null : document.querySelector<HTMLElement>(`#${view === 'home' ? 'home' : 'cols'} .card[data-key="${ui.opener}"]`);
    (card ?? byId(view === 'home' ? 'home-title' : 'board-title')).focus();
  }
}

// Every page leads back to the Board. Home stays.
function back(): void {
  showMain(ui.screen === 'home' ? 'home' : 'board');
}

function openHome(): void {
  showMain('home');
}

// Only the last request started may update the coordinator state.
async function readHomeCoordinator(): Promise<void> {
  homeCoord.reads += 1;
  const read = homeCoord.reads;
  let data: unknown;
  try {
    data = await getJson('api/coordinator');
  } catch { // coordinator read failed, so keep its last state
    return;
  }
  if (read !== homeCoord.reads) {
    return;
  }
  const status = isRecord(data) && isRecord(data.status) ? data.status : null;
  homeCoord.statusAt = status !== null && typeof status.at === 'string' ? status.at : null;
  homeCoord.requestedAt = isRecord(data) && typeof data.status_requested_at === 'string' ? data.status_requested_at : null;
  renderBoard();
}

function coordinatorConnected(now: number): boolean {
  const at = Date.parse(homeCoord.statusAt ?? '');
  if (!Number.isFinite(at) || now - at > HOME_QUIET_MS) {
    return false;
  }
  const asked = Date.parse(homeCoord.requestedAt ?? '');
  return !(Number.isFinite(asked) && asked > at && now - asked >= HOME_ASK_MS);
}

const autoLands = (workspace: string): boolean => (state.workspaces ?? []).some((row) => row.name === workspace && row.auto_land === true);

function noteWorkspacesEvent(): void {
  homeWorkspaces.seen += 1;
}

// Drop this workspace response if a newer request started or a workspaces event arrived.
async function refreshWorkspaces(): Promise<void> {
  homeWorkspaces.reads += 1;
  const read = homeWorkspaces.reads;
  const seen = homeWorkspaces.seen;
  let data: unknown;
  try {
    data = await getJson('api/workspaces');
  } catch { // workspace read failed, so keep the last list until the next tick
    return;
  }
  if (read !== homeWorkspaces.reads || seen !== homeWorkspaces.seen || !isRecord(data) || !Array.isArray(data.workspaces)) {
    return;
  }
  state.workspaces = data.workspaces as WorkspaceRow[];
  renderBoard();
}

type HomeGroup = 'decide' | 'review' | 'checkout' | 'parked';
type HomePlaced = Record<HomeGroup, JobRow[]>;
const HOME_GROUPS: readonly HomeGroup[] = ['decide', 'review', 'checkout', 'parked'];
const HOME_ACTIONABLE: readonly HomeGroup[] = ['decide', 'review', 'checkout'];

const recentAbort = (job: JobRow, now: number): boolean => now - Date.parse(job.updated_at) <= HOME_DECIDE_MS;

// In auto_land workspaces, omit stops and recent aborts while the coordinator is connected.
// Keep home_user_only stops in Decide because they require the user.
function homeGroupOf(job: JobRow, now: number, connected: boolean): HomeGroup | null {
  if (isLanding(job)) {
    return null;
  }
  if (job.state === 'ready_for_human_review') {
    return 'review';
  }
  if (job.state === 'handed_over') {
    return 'checkout';
  }
  if (job.state === 'paused' || (job.state === 'aborted' && !recentAbort(job, now))) {
    return 'parked';
  }
  if (job.state === 'needs_human' || job.state === 'aborted') {
    return connected && autoLands(job.workspace) && job.home_user_only !== true ? null : 'decide';
  }
  return null;
}

function homePlaced(all: boolean, now = Date.now()): HomePlaced {
  const placed: HomePlaced = { decide: [], review: [], checkout: [], parked: [] };
  const connected = coordinatorConnected(now);
  for (const job of state.jobs) {
    const group = all || visible(job.workspace) ? homeGroupOf(job, now, connected) : null;
    if (group !== null) {
      placed[group].push(job);
    }
  }
  for (const group of HOME_GROUPS) {
    placed[group].sort(oldestFirst);
  }
  return placed;
}

function oldestFirst(a: JobRow, b: JobRow): number {
  return a.updated_at.localeCompare(b.updated_at) || keyOf(a).localeCompare(keyOf(b));
}

const homeActionable = (placed: HomePlaced): JobRow[] => HOME_ACTIONABLE.flatMap((group) => placed[group]);

const homeCount = (): number => homeActionable(homePlaced(true)).length;

// Status freshness and recent aborts include the age limit, so redraw 1 ms after it.
// Null means no cutoff ahead.
function homeCutoff(now: number): number | null {
  const times: number[] = [];
  const at = Date.parse(homeCoord.statusAt ?? '');
  if (Number.isFinite(at)) {
    times.push(at + HOME_QUIET_MS + 1);
    const asked = Date.parse(homeCoord.requestedAt ?? '');
    if (Number.isFinite(asked) && asked > at) {
      times.push(asked + HOME_ASK_MS);
    }
  }
  for (const job of state.jobs) {
    const updated = Date.parse(job.updated_at);
    if (job.state === 'aborted' && Number.isFinite(updated)) {
      times.push(updated + HOME_DECIDE_MS + 1);
    }
  }
  const ahead = times.filter((time) => time > now);
  return ahead.length === 0 ? null : Math.min(...ahead);
}

function scheduleHomeCutoff(): void {
  const next = homeCutoff(Date.now());
  if (next === homeTimer.at) {
    return;
  }
  clearTimeout(homeTimer.id ?? undefined);
  homeTimer.id = null;
  homeTimer.at = next;
  if (next !== null) {
    homeTimer.id = setTimeout(() => {
      homeTimer.id = null;
      homeTimer.at = null;
      renderBoard();
    }, Math.min(HOME_TIMER_MAX_MS, Math.max(0, next - Date.now())));
  }
}

function homeStep(job: JobRow): { say: string; sayClass: string; action: HTMLElement | null } {
  if (job.state !== 'paused') {
    return nextStep(job);
  }
  const resume = button('btn small', ACTION_LABELS.resume ?? 'Resume', { open: keyOf(job), focus: 'composer' });
  const why = job.actions.some((shown) => shown.action === 'resume') ? availability('resume', job) : 'the job does not offer Resume now.';
  resume.disabled = why !== '';
  if (why !== '') {
    resume.setAttribute('title', why);
  }
  return { say: ownStepSentence(job) ?? `${pausedWords(job)}.`, sayClass: '', action: resume };
}

function homeCard(job: JobRow, group: HomeGroup): HTMLLIElement {
  const key = keyOf(job);
  const item = boardCard(key, job.workspace);
  item.dataset.open = key;
  const step = homeStep(job);
  const head = jobHead(job, waitingAge(job.updated_at));
  if (HOME_ACTIONABLE.includes(group)) {
    item.classList.add('you');
    head.prepend(youDot());
  }
  item.append(head, el('div', 'title', titleOf(job)), el('div', `say ${step.sayClass}`.trim(), step.say));
  // Show a measured zero cost. A workflow step before the first change stands in no round.
  const position = ownStepPosition(job);
  const facts = [...(position !== undefined ? [position] : job.early_step === true ? [] : [counted(job.iteration, 'round')]), ...(typeof job.cost_usd === 'number' ? [costWords(job, false)] : [])];
  if (facts.length > 0) {
    item.append(el('div', 'meta', facts.join(' · ')));
  }
  const skipped = skippedNote(job).trim();
  if (skipped !== '') {
    item.append(el('div', 'meta note', skipped));
  }
  const pending = job.pending_review_comments ?? 0;
  if (pending > 0) {
    item.append(el('div', 'meta note', `${counted(pending, 'review comment')} not sent`));
  }
  if (step.action !== null) {
    const act = el('div', 'act');
    act.append(step.action);
    item.append(act);
  }
  item.append(...cardOutcome(key, false));
  return item;
}

const homeHeadline = (n: number): string => (n === 0 ? 'Nothing waits for you' : `${counted(n, 'thing')} wait${n === 1 ? 's' : ''} for you`);

const waitWords = (ms: number): string => (ms < HOME_DAY_MS ? dur(ms) : counted(Math.floor(ms / HOME_DAY_MS), 'day'));

function homeLede(placed: HomePlaced, now: number): string {
  const oldest = homeActionable(placed).sort(oldestFirst)[0];
  const at = oldest === undefined ? NaN : Date.parse(oldest.updated_at);
  const wait = oldest !== undefined && Number.isFinite(at) ? `${oldest.ticket} has waited longest, ${waitWords(now - at)}. ` : '';
  const decide = placed.decide.length;
  const sentence = decide > 0 ? `${decide === 1 ? '1 job is' : `${decide} jobs are`} stopped until you decide.`
    : state.queue?.manual_hold === true ? 'The queue is on hold.' : 'Nothing waits on you to go on.';
  return `${wait}${sentence}`;
}

function renderToday(): void {
  const landed = landedRows().filter((row) => landedToday(row) && visible(row.workspace)).length;
  const running = state.jobs.filter((job) => visible(job.workspace) && RUNNING.includes(job.state));
  const queued = state.queue === null ? 0 : (state.tickets ?? []).filter((row) => isPlanned(row) && isQueued(row) && visible(row.workspace)).length;
  const lines: HTMLElement[] = [
    ...(state.landingsLoaded ? [el('li', '', landed > 0 ? `${counted(landed, 'Task')} landed today` : 'Nothing landed yet today')] : []),
    ...(state.jobsLoaded ? [el('li', '', running.length > 0 ? `${counted(running.length, 'job')} running` : 'No job running')] : []),
    ...(state.tickets !== null ? [el('li', '', queued > 0 ? `${counted(queued, 'ticket')} queued` : 'No ticket queued')] : []),
  ];
  const ready = running.map((job) => job.progress).filter((progress): progress is JobProgress => progress !== null && typeof progress === 'object' && Number.isFinite(Date.parse(progress.ready_from)))
    .sort((a, b) => Date.parse(a.ready_from) - Date.parse(b.ready_from))[0];
  if (ready !== undefined) {
    const [from, to] = [clock(ready.ready_from), clock(ready.ready_to)];
    lines.push(el('li', '', `Next ready around ${from === to || to === '' ? from : `${from}–${to}`}`));
  }
  byId('home-today-list').replaceChildren(...lines);
  byId('home-open-board').setAttribute('href', `#board${boardQuery()}`);
}

// Update the Home tab count at age cutoffs even when another page is open.
function renderHome(): void {
  scheduleHomeCutoff();
  if (ui.screen !== 'home') {
    return;
  }
  const now = Date.now();
  const focused = closestOf(document.activeElement, '#home .card')?.dataset.key ?? null;
  const placed = homePlaced(false, now);
  // Show the normal headline and lede once jobs, workspaces and tickets load.
  // Group counts appear as soon as the jobs load.
  const loading = loadLine();
  byId('home-title').textContent = loading ?? homeHeadline(homeActionable(placed).length);
  byId('home-lede').textContent = loading === null ? homeLede(placed, now) : '';
  for (const group of HOME_GROUPS) {
    const cards = placed[group].map((job) => homeCard(job, group));
    byId(`home-${group}-count`).textContent = state.jobsLoaded ? String(cards.length) : '';
    byId(`home-${group}-list`).replaceChildren(...(cards.length > 0 ? cards : group === 'decide' && state.jobsLoaded ? [el('li', 'empty', 'Nothing to decide.')] : []));
    byId(`home-${group}`).hidden = group !== 'decide' && cards.length === 0;
  }
  renderToday();
  if (focused !== null) {
    document.querySelector<HTMLElement>(`#home .card[data-key="${focused}"]`)?.focus();
  }
}
