// header.js, the shared top bar and the run queue controls in the Board’s Waiting column.
'use strict';

const LIMIT_MIN = 1;
const LIMIT_MAX = 20;

const PAGE_OPEN: Readonly<Record<string, () => void>> = {
  home: () => openHome(),
  board: () => showMain('board'),
  settings: () => openSettings(null),
  goals: () => openGoals(),
  stats: () => openStats(),
  digest: () => openDigest(null),
  worklog: () => openWorklog(),
};

// Keep automatic landings out of the global Needs you count because the factory owns them.
const WAITING_STATES: readonly JobState[] = ['needs_human', 'ready_for_human_review', 'handed_over'];
const isLanding = (job: JobRow): boolean => typeof job.landing === 'string' && job.landing !== '';
const actionableJobs = (): JobRow[] => state.jobs.filter((job) => WAITING_STATES.includes(job.state) && !isLanding(job));
// A planner's unanswered question counts only for a ticket without a live job.
const waitingPlans = (): TicketRow[] => (state.tickets ?? []).filter((row) => typeof row.planner_waiting_since === 'string' && row.planner_waiting_since !== '' && isPlanned(row));
const actionableCount = (): number => actionableJobs().length + waitingPlans().length;

function renderHomeCount(): void {
  const node = byId('home-count');
  const n = homeCount();
  node.hidden = n === 0 || !state.jobsLoaded;
  node.textContent = String(n);
  byId('open-home').setAttribute('title', n === 0 ? 'Nothing waits for you' : `${counted(n, 'thing')} wait${n === 1 ? 's' : ''} for you, in every workspace`);
}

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

const mainShown = (): MainView => (ui.screen === 'home' ? 'home' : 'board');
const pageShown = (): MainView | 'stats' | 'settings' => (ui.screen === 'stats' || ui.screen === 'settings' ? ui.screen : mainShown());

function renderHeader(): void {
  renderHomeCount();
  renderFilter();
  const view = ui.screen === 'new-ticket' ? 'new-ticket' : pageShown();
  for (const [id, tab] of [['open-home', 'home'], ['open-board', 'board'], ['open-settings', 'settings'], ['open-more', 'stats'], ['open-stats', 'stats'], ['open-new-ticket', 'new-ticket']] as const) {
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
function closeMoreNav(focus: boolean): boolean {
  if (!moreOpen) {
    return false;
  }
  setMoreNav(false, focus);
  return true;
}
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

function runningText(queue: QueueView): string {
  return `${queue.running} of ${queue.max_running} running`;
}

// Keep the queue controls’ open state in page memory.
let queueOpen = false;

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
  // An explicit false marks an automatic hold. An omitted flag uses the manual label.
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

function toggleRunQueue(): void {
  queueOpen = !queueOpen;
  renderRunQueue();
}

// Release clears the queue hold. Parked jobs can keep the separate usage limit hold in effect.
function holdQueue(): void {
  const queue = state.queue;
  if (queue === null) {
    return;
  }
  const release = queue.held;
  void setupRequest('queue:hold', release ? 'api/queue/release' : 'api/queue/hold', {}, 'toast', () =>
    ({ level: 'ok', text: release ? 'The queue is released: it starts tickets again.' : 'The queue is held: it starts nothing until you release it.' }));
}

const RULE_TEXT: Readonly<Record<string, string>> = {
  'resume-then-queue': 'At a usage limit reset the parked jobs resume, then the queue goes on.',
  'resume-only': 'At a usage limit reset the parked jobs resume; the queue stays held until you release it.',
  wait: 'At a usage limit reset nothing resumes: you resume the parked jobs.',
};
function setRule(rule: string): void {
  if (state.queue === null || !ON_LIMIT_RULES.some((known) => known === rule) || rule === state.queue.on_limit) {
    return;
  }
  void setupRequest('queue:rule', 'api/queue/rule', { rule }, 'toast', (data) => ({ level: 'ok', text: RULE_TEXT[String(fieldOf(data, 'on_limit'))] ?? 'Rule saved.' }));
}

function setLimit(delta: number): void {
  const queue = state.queue;
  const next = queue === null ? NaN : queue.max_running + delta;
  if (!(next >= LIMIT_MIN && next <= LIMIT_MAX)) {
    return;
  }
  void setupRequest('queue:limit', 'api/queue/limit', { max_running: next }, 'toast', (data) =>
    ({ level: 'ok', text: `Run up to ${fieldOf(data, 'max_running')} job${fieldOf(data, 'max_running') === 1 ? '' : 's'} at once.` }));
}

// Route navigation through ntGuard so a New ticket draft gets a discard prompt.
function initHeader(): void {
  byId('open-home').addEventListener('click', () => ntGuard(openHome));
  byId('open-board').addEventListener('click', () => ntGuard(() => showMain('board')));
  byId('open-settings').addEventListener('click', () => ntGuard(() => openSettings(null)));
  byId('open-more').addEventListener('click', () => setMoreNav(!moreOpen));
  byId('open-worklog').addEventListener('click', () => ntGuard(openWorklog));
  byId('more-menu').addEventListener('click', () => setMoreNav(false));
  byId('queue-toggle').addEventListener('click', toggleRunQueue);
  byId('queue-hold').addEventListener('click', holdQueue);
  // Restore the displayed page before ntGuard asks, in case the user keeps editing.
  const pages = byIdAs('page-select', 'select');
  pages.value = pageShown();
  pages.addEventListener('change', () => {
    const open = PAGE_OPEN[pages.value];
    pages.value = pageShown();
    ntGuard(() => {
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
    if (ui.screen === 'stats') {
      renderStats();
      void loadStats();
    }
  });
}
