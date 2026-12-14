// header.js, the dashboard's fourth script (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/header.ts into dist/web/: the top bar of the two main views, the Home and the Board
// (home.js), which the Stats page carries while it is shown (reports.js openStats; leavePages puts
// it back), and the run queue's controls in the board's Waiting header. One row from 1100 px:
// the name, Home with the count of what waits for the user (every workspace, whatever the filter),
// Board (each marked while its view is shown), Settings (the Workspaces drawer, which links to the
// Workflow and Skills pages), More (a menu of Goals, Stats, Digest and Worklog, each with what it
// shows), the health dot (health.js), the workspace select and New ticket; below 1100 px a second
// row holds a page select with those seven destinations and the workspace select (app.css). The
// Waiting header's "N of M running" opens the run queue: the run limit's stepper, Hold or Release,
// the hold's reason, the usage limit's hold and the rule at a usage limit's reset; all hidden
// without the queue. A classic script, loaded in order with defer, sharing the page's globals with
// the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// The run limit's range.
const LIMIT_MIN = 1;
const LIMIT_MAX = 20;

// Settings: the Workspaces drawer, titled Settings.
function openSettings(): void {
  openWorkspaces();
}

// The pages of the page select (below 1100 px) and what each opens: the same as the tabs and the
// More menu. A page opened here comes without a hashchange: the Merge requests page, reached by its
// hash alone, hides first.
const PAGE_OPEN: Readonly<Record<string, () => void>> = {
  home: () => openHome(),
  board: () => showMain('board'),
  settings: () => openSettings(),
  goals: () => openGoals(),
  stats: () => openStats(),
  digest: () => openDigest(null),
  worklog: () => openWorklog(),
};

// The states of a job that waits for the user and counts on the board's Needs you header and the
// page's title: a stop, a branch ready for review, a branch in the user's checkout (src/jobs.ts,
// the waiting trait). A job the factory lands by itself waits for nobody. Home's tab counts by the
// Home's own groups (home.js homeCount).
const WAITING_STATES: readonly JobState[] = ['needs_human', 'ready_for_human_review', 'handed_over'];
const isLanding = (job: JobRow): boolean => typeof job.landing === 'string' && job.landing !== '';
// The jobs that count as needing the user, in every workspace whatever the filter.
const actionableJobs = (): JobRow[] => state.jobs.filter((job) => WAITING_STATES.includes(job.state) && !isLanding(job));
// The plans whose planner session waits for the user's answer, every workspace's: a ticket without
// a live job (or after a failed or aborted one) whose tickets row carries planner_waiting_since.
const waitingPlans = (): TicketRow[] => (state.tickets ?? []).filter((row) => typeof row.planner_waiting_since === 'string' && row.planner_waiting_since !== '' && isPlanned(row));
// What needs the user, counted globally: the three waiting job states and the waiting plans.
const actionableCount = (): number => actionableJobs().length + waitingPlans().length;

// Home's count: what the Home's Decide, Review and In your checkout hold in every workspace (home.js
// homeCount, the Home's own classifier); hidden at 0 and until the jobs arrive.
function renderHomeCount(): void {
  const node = byId('home-count');
  const n = homeCount();
  node.hidden = n === 0 || !state.jobsLoaded;
  node.textContent = String(n);
  byId('open-home').setAttribute('title', n === 0 ? 'Nothing waits for you' : `${counted(n, 'thing')} wait${n === 1 ? 's' : ''} for you, in every workspace`);
}

// The workspace filter: a select with every workspace, its full name and its count of jobs.
function renderFilter(): void {
  const names = (state.workspaces ?? []).map((row) => row.name);
  if (state.filter !== '' && state.workspaces !== null && !names.includes(state.filter)) {
    state.filter = '';
  }
  const node = byIdAs('workspace-filter', 'select');
  node.hidden = names.length === 0;
  const count = (name: string): number => state.jobs.filter((job) => name === '' || job.workspace === name).length;
  node.replaceChildren(...[['', 'All workspaces'] as const, ...names.map((name) => [name, name] as const)].map(([name, label]) => {
    const option = el('option', '', `${label} (${count(name)})`);
    option.value = name;
    return option;
  }));
  node.value = state.filter;
}

// The main view shown, as the tabs and the page select name it: the home while it is shown, else
// the board.
const mainShown = (): MainView => (ui.screen === 'home' ? 'home' : 'board');
// The page the bar marks current: Stats while it is shown (its page carries the bar), else the
// main view.
const pageShown = (): MainView | 'stats' => (ui.screen === 'stats' ? 'stats' : mainShown());

// The top bar: Home's count, the filter, the current page's tab (More and its Stats item for
// Stats) and page, the health dot, and the Waiting header's run queue.
function renderHeader(): void {
  renderHomeCount();
  renderFilter();
  // The New ticket page marks New ticket, no tab.
  const view = ui.screen === 'new-ticket' ? 'new-ticket' : pageShown();
  for (const [id, tab] of [['open-home', 'home'], ['open-board', 'board'], ['open-more', 'stats'], ['open-stats', 'stats'], ['open-new-ticket', 'new-ticket']] as const) {
    if (tab === view) {
      byId(id).setAttribute('aria-current', 'page');
    } else {
      byId(id).removeAttribute('aria-current');
    }
  }
  byIdAs('page-select', 'select').value = pageShown();
  renderPill();
  renderRunQueue();
}

// The More menu: open or closed; open puts the focus on its first item, closed back on More when
// focus says so.
let moreOpen = false;
function setMoreNav(open: boolean, focus = false): void {
  moreOpen = open;
  byId('more-menu').hidden = !open;
  byId('open-more').setAttribute('aria-expanded', String(open));
  if (open) {
    byId('more-menu').querySelector<HTMLElement>('[role="menuitem"]:not([hidden])')?.focus();
  } else if (focus) {
    byId('open-more').focus();
  }
}
// Escape on the open More menu closes it, the focus back on More; false when it was not open.
function closeMoreNav(focus: boolean): boolean {
  if (!moreOpen) {
    return false;
  }
  setMoreNav(false, focus);
  return true;
}
// Arrow Down and Up move between the open menu's items shown.
function moreNavKey(event: KeyboardEvent): boolean {
  if (!moreOpen || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
    return false;
  }
  const items = [...byId('more-menu').querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((item) => !item.hidden);
  const at = items.findIndex((item) => item === document.activeElement);
  event.preventDefault();
  items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  return true;
}

// The running count of the Waiting header: "4 of 7 running".
function runningText(queue: QueueView): string {
  return `${queue.running} of ${queue.max_running} running`;
}

// Whether the run queue's controls are open under the Waiting header (the page's choice, not stored).
let queueOpen = false;

// The Waiting header's run queue: "N of M running" (the toggle), and while open the stepper, Hold
// or Release (as queue.held says), the manual hold's reason, the usage limit's hold (with its reset
// time, or what to do once it reset) and the rule; hidden without the queue.
function renderRunQueue(): void {
  const queue = state.queue;
  const toggle = byIdAs('queue-toggle', 'button');
  toggle.hidden = queue === null;
  byId('qctl').hidden = queue === null || !queueOpen;
  if (queue === null) {
    return;
  }
  const limitHold = queue.limit_hold !== null && typeof queue.limit_hold === 'object' ? queue.limit_hold : null;
  toggle.textContent = `${runningText(queue)}${queue.held ? ' · held' : limitHold !== null ? ' · held by a usage limit' : ''}`;
  toggle.classList.toggle('held', queue.held || limitHold !== null);
  toggle.setAttribute('aria-expanded', String(queueOpen));
  const busy = state.setupPending.has('queue:limit');
  byId('limVal').textContent = String(queue.max_running);
  byIdAs('limDown', 'button').disabled = busy || queue.max_running <= LIMIT_MIN;
  byIdAs('limUp', 'button').disabled = busy || queue.max_running >= LIMIT_MAX;
  const hold = byIdAs('queue-hold', 'button');
  hold.textContent = queue.held ? 'Release the queue' : 'Hold the queue';
  hold.title = queue.held ? 'The queue starts tickets again; a usage limit hold stays until its jobs resume' : 'The queue starts nothing until you release it; running jobs go on';
  hold.disabled = state.setupPending.has('queue:hold');
  const free = Math.max(0, queue.max_running - queue.running);
  const status = byId('qstatus');
  status.className = queue.held ? 'qstatus held' : 'qstatus';
  // A hold that is not the user's (the usage limit reset's, an automatic landing's or its failure's)
  // says so; its reason and Release stay.
  status.textContent = queue.held
    ? `${queue.manual_hold === false ? 'Held' : 'Held by you'}${queue.hold_reason ? `: ${queue.hold_reason}` : ''}`
    : `${free} slot${free === 1 ? '' : 's'} free · next: ${queue.next?.ticket ?? 'nothing ready'}`;
  const limit = byId('qlimit');
  limit.hidden = limitHold === null;
  limit.textContent = limitHold === null ? ''
    : typeof limitHold.resets_at === 'string' ? `Held by a usage limit until ${clock(limitHold.resets_at)} (${counted(limitHold.parked, 'job')} parked)`
      : 'The usage limit reset: Resume the parked jobs';
  const busyRule = state.setupPending.has('queue:rule');
  for (const rule of ON_LIMIT_RULES) {
    const input = byIdAs(`rule-${rule}`, 'input');
    input.checked = queue.on_limit === rule;
    input.disabled = busyRule;
  }
}

// The run queue's toggle in the Waiting header.
function toggleRunQueue(): void {
  queueOpen = !queueOpen;
  renderRunQueue();
}

// Hold or Release: posted once with {} as queue.held says, without a question; the board shows
// the server's queue. Release clears the manual hold only.
function holdQueue(): void {
  const queue = state.queue;
  if (queue === null) {
    return;
  }
  const release = queue.held;
  void setupRequest('queue:hold', release ? 'api/queue/release' : 'api/queue/hold', {}, 'toast', () =>
    ({ level: 'ok', text: release ? 'The queue is released: it starts tickets again.' : 'The queue is held: it starts nothing until you release it.' }));
}

// The toast after a rule was saved.
const RULE_TEXT: Readonly<Record<string, string>> = {
  'resume-then-queue': 'At a usage limit reset the parked jobs resume, then the queue goes on.',
  'resume-only': 'At a usage limit reset the parked jobs resume; the queue stays held until you release it.',
  wait: 'At a usage limit reset nothing resumes: you resume the parked jobs.',
};
// A rule chosen in the run queue: posted once unless it is the queue's already (api/queue/rule);
// the board shows the server's queue.
function setRule(rule: string): void {
  if (state.queue === null || !ON_LIMIT_RULES.some((known) => known === rule) || rule === state.queue.on_limit) {
    return;
  }
  void setupRequest('queue:rule', 'api/queue/rule', { rule }, 'toast', (data) => ({ level: 'ok', text: RULE_TEXT[String(fieldOf(data, 'on_limit'))] ?? 'Rule saved.' }));
}

// One job more or fewer at once (the stepper), within 1-20.
function setLimit(delta: number): void {
  const queue = state.queue;
  const next = queue === null ? NaN : queue.max_running + delta;
  if (!(next >= LIMIT_MIN && next <= LIMIT_MAX)) {
    return;
  }
  void setupRequest('queue:limit', 'api/queue/limit', { max_running: next }, 'toast', (data) =>
    ({ level: 'ok', text: `Run up to ${fieldOf(data, 'max_running')} job${fieldOf(data, 'max_running') === 1 ? '' : 's'} at once.` }));
}

// Each destination of the bar and the page select goes through ntGuard (planning-source.js): from
// the New ticket page with a draft, only after the discard question.
function initHeader(): void {
  byId('open-home').addEventListener('click', () => ntGuard(openHome));
  byId('open-board').addEventListener('click', () => ntGuard(() => showMain('board')));
  byId('open-settings').addEventListener('click', () => ntGuard(openSettings));
  byId('open-more').addEventListener('click', () => setMoreNav(!moreOpen));
  // The Worklog item, shown with its count of open days while the worklog is on (worklog.js).
  byId('open-worklog').addEventListener('click', () => ntGuard(openWorklog));
  // The Workspaces drawer's links: the drawer closes, the page opens.
  for (const [id, open] of [['open-workflow', openWorkflow], ['open-skills', openSkills]] as const) {
    byId(id).addEventListener('click', () => {
      hideDrawer();
      open();
    });
  }
  // A choice in the More menu closes it.
  byId('more-menu').addEventListener('click', () => setMoreNav(false));
  byId('queue-toggle').addEventListener('click', toggleRunQueue);
  byId('queue-hold').addEventListener('click', holdQueue);
  // The page select opens what the tabs open, then shows the page shown (the bar is the main
  // views' and Stats').
  const pages = byIdAs('page-select', 'select');
  pages.value = pageShown();
  pages.addEventListener('change', () => {
    const open = PAGE_OPEN[pages.value];
    pages.value = pageShown();
    ntGuard(() => {
      byId('merge-requests').hidden = true;
      open?.();
      pages.value = pageShown();
    });
  });
  const filter = byIdAs('workspace-filter', 'select');
  filter.addEventListener('change', () => {
    state.filter = filter.value;
    renderBoard();
    if (ui.screen === 'board') {
      setHash();
    }
    // Stats reads the workspace chosen at once.
    if (ui.screen === 'stats') {
      renderStats();
      void loadStats();
    }
  });
}
