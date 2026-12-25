// home.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after routing.js,
// built from web/home.ts into dist/web/: the two main views under the top bar, the Home (#home, the
// view of an empty hash) and the Board (#cols), and the Home itself. The Home shows what waits for
// the user, grouped by the action it needs:
// - Decide: every stopped job (needs_human) and every job aborted at most seven days ago;
// - Review: the branches ready for review, opening the Merge request screen;
// - In your checkout: the branches handed over, opening the hand-over panel;
// - Parked: the paused jobs and the older aborted ones.
// In a workspace whose ready jobs sf serve lands by itself (auto_land), a stop or a recent abort is
// the coordinator's while the coordinator is connected, so the Home leaves it out of every group and
// both counts; a stop only the user decides (the payload's home_user_only) stays in Decide whatever
// the connection. Connected: the coordinator's status is at most two hours old, and no request for a
// status newer than it went unanswered for two minutes (GET api/coordinator, read on each coordinator
// event of the stream, one on every connect). One classifier (homePlaced) feeds the headline and the
// lede (the workspaces the filter shows) and Home's count in the top bar (every workspace); the
// Board's Needs you and the page's title count as the Board does (header.js). Beside the groups,
// Today in the factory: the Tasks landed today by the browser's clock (the Board's Landed today
// rows), the running and queued jobs, the earliest ready estimate, and Open the Board. renderBoard
// draws the Home, so it follows the stream, the reads and the one-minute tick; a timer draws it again
// at the next age cutoff (a status turning quiet, a request expiring, an abort turning seven days
// old), and the Board's midnight timer at local midnight. Every value goes in through textContent. A
// classic script, loaded in order with defer, sharing the page's globals with the others. This file
// has no import or export on purpose: the compiler keeps it a script, so its top-level names stay
// the page's globals.
'use strict';

// A coordinator's status older than this is quiet: the coordinator counts as disconnected.
const HOME_QUIET_MS = 2 * 60 * 60 * 1000;
// A request for a status unanswered this long means the coordinator is not answering (sf serve's
// STATUS_REQUEST_MS).
const HOME_ASK_MS = 2 * 60 * 1000;
// An aborted job waits in Decide this long after its abort, then is Parked.
const HOME_DAY_MS = 24 * 60 * 60 * 1000;
const HOME_DECIDE_MS = 7 * HOME_DAY_MS;
// The longest delay a timer takes (a longer one fires at once).
const HOME_TIMER_MAX_MS = 2 ** 31 - 1;

// The coordinator's state as last read: its status's time and its open request's, null when it has
// none (or before the first read: disconnected); reads, the reads started (only the last one's
// answer counts). timer: the next age cutoff's redraw, at, its time.
const homeCoord: { statusAt: string | null; requestedAt: string | null; reads: number } = { statusAt: null, requestedAt: null, reads: 0 };
const homeTimer: { id: ReturnType<typeof setTimeout> | null; at: number | null } = { id: null, at: null };
// The reads of api/workspaces started on the minute tick and the workspaces events seen: a read's
// answer counts only when it is the last read and no event came during it.
const homeWorkspaces = { reads: 0, seen: 0 };

// Shows a main view (the Home or the Board) under the shared top bar: leaves a job page and closes
// the drawer, hides the job and ticket pages and the other pages, draws, and puts the focus back:
// on the card that opened the page left, when the view shows it, else on the view's heading. A
// switch between the main views keeps the focus where it is.
function showMain(view: MainView): void {
  const returning = ui.job !== null || ui.ticket !== null || !['home', 'board'].includes(ui.screen);
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = view;
  ui.main = view;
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

// Back: from a job's page, the main view that opened it (the Home or the Board); from another page,
// the Board, as its ← Board says; on a main view, that view. The focus goes on the card that opened
// the page, else on the view's heading.
function back(): void {
  showMain(ui.screen === 'home' || ui.screen === 'board' ? ui.screen : ui.job !== null ? ui.main : 'board');
}

// The Home tab, the page select's Home and #home.
function openHome(): void {
  showMain('home');
}

// ---------- The coordinator's connection ----------

// Reads the coordinator's state (a coordinator event of the stream) and draws again; a read that
// fails keeps the last state, and an answer after a later read's is dropped.
async function readHomeCoordinator(): Promise<void> {
  homeCoord.reads += 1;
  const read = homeCoord.reads;
  let data: unknown;
  try {
    data = await getJson('api/coordinator');
  } catch { // sf serve did not answer: the next coordinator event reads again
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

// Whether the coordinator is connected at now: its status's time parses and is at most
// HOME_QUIET_MS old, and no request for a status newer than it has waited HOME_ASK_MS or more.
function coordinatorConnected(now: number): boolean {
  const at = Date.parse(homeCoord.statusAt ?? '');
  if (!Number.isFinite(at) || now - at > HOME_QUIET_MS) {
    return false;
  }
  const asked = Date.parse(homeCoord.requestedAt ?? '');
  return !(Number.isFinite(asked) && asked > at && now - asked >= HOME_ASK_MS);
}

// Whether sf serve lands the workspace's ready jobs by itself (its row's auto_land).
const autoLands = (workspace: string): boolean => (state.workspaces ?? []).some((row) => row.name === workspace && row.auto_land === true);

// A workspaces event of the stream came: a read of api/workspaces out now is older than it.
function noteWorkspacesEvent(): void {
  homeWorkspaces.seen += 1;
}

// Reads the workspaces again (the visible page's minute tick), so auto_land follows the registry;
// the answer of an older read, or one a workspaces event overtook, is dropped.
async function refreshWorkspaces(): Promise<void> {
  homeWorkspaces.reads += 1;
  const read = homeWorkspaces.reads;
  const seen = homeWorkspaces.seen;
  let data: unknown;
  try {
    data = await getJson('api/workspaces');
  } catch { // sf serve did not answer: the next tick reads again
    return;
  }
  if (read !== homeWorkspaces.reads || seen !== homeWorkspaces.seen || !isRecord(data) || !Array.isArray(data.workspaces)) {
    return;
  }
  state.workspaces = data.workspaces as WorkspaceRow[];
  renderBoard();
}

// ---------- The groups ----------

type HomeGroup = 'decide' | 'review' | 'checkout' | 'parked';
type HomePlaced = Record<HomeGroup, JobRow[]>;
const HOME_GROUPS: readonly HomeGroup[] = ['decide', 'review', 'checkout', 'parked'];
// The groups the counts hold: what waits for an action of the user.
const HOME_ACTIONABLE: readonly HomeGroup[] = ['decide', 'review', 'checkout'];

// Whether an aborted job is recent: at most HOME_DECIDE_MS from its updated_at to now.
const recentAbort = (job: JobRow, now: number): boolean => now - Date.parse(job.updated_at) <= HOME_DECIDE_MS;

// The Home group of a job at now, or null when the Home leaves it out: a job the factory lands by
// itself; a Decide candidate the connected coordinator owns (an auto_land workspace, not a stop
// only the user decides); any other state.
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

// The jobs of the workspaces shown (every workspace with all) in their Home groups, each the oldest
// wait first (a tie by key).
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

// The oldest wait first (by updated_at), a tie by key.
function oldestFirst(a: JobRow, b: JobRow): number {
  return a.updated_at.localeCompare(b.updated_at) || keyOf(a).localeCompare(keyOf(b));
}

// What waits for the user: Decide, Review and In your checkout together.
const homeActionable = (placed: HomePlaced): JobRow[] => HOME_ACTIONABLE.flatMap((group) => placed[group]);

// Home's count in the top bar: what waits for the user in every workspace, whatever the filter.
const homeCount = (): number => homeActionable(homePlaced(true)).length;

// The next time the Home's groups change by the clock alone: the coordinator's status turning quiet,
// its open request expiring, a recent abort turning older than HOME_DECIDE_MS; null when none is
// ahead of now.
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

// One timer at the next cutoff, set again when the cutoff moves; at it, the page draws again.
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

// ---------- The cards ----------

// A Home card's next step and its one button: the Board's (board-cards.js nextStep) for a stop, a
// branch ready for review (the Merge request screen), one in the checkout (the hand-over panel) and
// an aborted job (Restart or archive at the composer); a paused job's Resume opens the composer,
// off with the reason while Resume is not offered.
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
  return { say: `Paused by you during iteration ${shownIteration(job)}.`, sayClass: '', action: resume };
}

// A Home card: the Board's card (its stripe, its key; a click opens the job's Stream) with, in a
// group that waits for the user, the user's ring dot (as the Board's Needs you), the key, the
// workspace, how long it waits, the title, the next step, the rounds and the cost so far, the note
// of a refused hand-over, the review comments not sent, the one button and the last outcome.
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
  // The rounds always (0 for a job stopped before its first), the cost whenever it is known, $0.00
  // included.
  const facts = [counted(job.iteration, 'round'), ...(typeof job.cost_usd === 'number' ? [costWords(job, false)] : [])];
  item.append(el('div', 'meta', facts.join(' · ')));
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

// ---------- The Home ----------

// The headline: how many things wait for the user in the workspaces shown.
const homeHeadline = (n: number): string => (n === 0 ? 'Nothing waits for you' : `${counted(n, 'thing')} wait${n === 1 ? 's' : ''} for you`);

// How long a wait lasts in words: minutes, hours and minutes under a day ("1 h 4 min"), then days.
const waitWords = (ms: number): string => (ms < HOME_DAY_MS ? dur(ms) : counted(Math.floor(ms / HOME_DAY_MS), 'day'));

// The lede under the headline: the oldest wait shown, when there is one, then one sentence: the jobs
// stopped until the user decides, else the user's hold of the queue, else that nothing waits.
function homeLede(placed: HomePlaced, now: number): string {
  const oldest = homeActionable(placed).sort(oldestFirst)[0];
  const at = oldest === undefined ? NaN : Date.parse(oldest.updated_at);
  const wait = oldest !== undefined && Number.isFinite(at) ? `${oldest.ticket} has waited longest, ${waitWords(now - at)}. ` : '';
  const decide = placed.decide.length;
  const sentence = decide > 0 ? `${decide === 1 ? '1 job is' : `${decide} jobs are`} stopped until you decide.`
    : state.queue?.manual_hold === true ? 'The queue is on hold.' : 'Nothing waits on you to go on.';
  return `${wait}${sentence}`;
}

// Today in the factory, in the workspaces shown: the Tasks landed today by the browser's clock (the
// Board's Landed today), the running jobs, the queued tickets, and the earliest ready estimate of a
// running job with its range; each line says nothing happened rather than a zero, and shows only
// once its data (the landings, the jobs, the tickets) has arrived.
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

// The Home (renderBoard calls it): the age cutoff's timer always (Home's count follows it on every
// view); while the Home is shown, the headline, the lede, the four groups (Decide always, with
// "Nothing to decide." when empty; the others only with cards) and Today in the factory. A focused
// card of the Home has the focus again after the drawing.
function renderHome(): void {
  scheduleHomeCutoff();
  if (ui.screen !== 'home') {
    return;
  }
  const now = Date.now();
  const focused = closestOf(document.activeElement, '#home .card')?.dataset.key ?? null;
  const placed = homePlaced(false, now);
  // While the jobs, the workspaces or the tickets are missing, the title says so (the loading or the
  // failure line) over an empty lede; the groups' counts stay blank and Decide says nothing until the jobs come.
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
