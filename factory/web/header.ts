// header.js, the top bar above every page and the run queue controls in the Board’s Waiting column.
// A redraw of the bar changes only what differs, so an open select, the open menu and the focus stay.
'use strict';

const LIMIT_MIN = 1;
const LIMIT_MAX = 20;

// The entries of the bar, of the menu Settings and of the page select, each by its address without
// the "#".
const PAGE_OPEN: Readonly<Record<string, () => void>> = {
  board: () => showMain('board', true),
  stats: () => openStats(),
  digest: () => openDigest(null),
  worklog: () => openWorklog(),
  'settings/workspaces': () => openSettings('workspaces'),
  workflows: () => openWorkflows(),
  'settings/skills': () => openSettings('skills'),
  'settings/digest': () => openSettings('digest'),
  'settings/worklog': () => openSettings('worklog'),
};

// A page's name in the browser's tab, by its screen, for one of Settings by its address. A job, a plan
// and an archived merge request have their ticket's, and the settings of a workflow and the page of one
// their own.
const PAGE_NAMES: Readonly<Record<string, string>> = {
  board: 'Board', stats: 'Stats', checks: 'Recurring findings', digest: 'Digest', worklog: 'Worklog', workflows: 'Workflows', 'new-ticket': 'New ticket',
  'settings/workspaces': 'Workspaces', 'settings/skills': 'Skills', 'settings/digest': 'Digest settings', 'settings/worklog': 'Worklog settings',
};
const ENTRY_OF: Readonly<Record<string, string>> = {
  board: 'open-board', stats: 'open-stats', digest: 'open-digest', worklog: 'open-worklog', settings: 'open-settings', 'new-ticket': 'open-new-ticket',
};
const FILTERED_PAGES: readonly string[] = ['board', 'stats', 'workflows'];

const WAITING_STATES: readonly JobState[] = ['needs_human', 'ready_for_human_review', 'handed_over'];

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

// Null takes the attribute away.
function setAttr(node: HTMLElement, name: string, value: string | null): void {
  if (node.getAttribute(name) === value) {
    return;
  }
  if (value === null) {
    node.removeAttribute(name);
  } else {
    node.setAttribute(name, value);
  }
}

// The badge at Board, on every page: the count that stands in the browser's tab too.
function renderBoardCount(): void {
  const node = byId('board-count');
  const n = board.waiting;
  node.hidden = n === null || n === 0;
  setText(node, String(n ?? ''));
  setAttr(byId('open-board'), 'title', n === null ? null : n === 0 ? 'Nothing waits for you' : `${counted(n, 'thing')} wait${n === 1 ? 's' : ''} for you, in every workspace`);
}

// Options that stay keep their elements, so a redraw does not close an open list. Returns true
// when the chosen workspace is no longer registered and the choice went to All workspaces.
function renderFilter(): boolean {
  const names = (state.workspaces ?? []).map((row) => row.name);
  const gone = state.filter !== '' && state.workspaces !== null && !names.includes(state.filter);
  if (gone) {
    state.filter = '';
  }
  const node = byIdAs('workspace-filter', 'select');
  const values = ['', ...names];
  const kept = new Map([...node.querySelectorAll('option')].map((option) => [option.value, option]));
  for (const [value, option] of kept) {
    if (!values.includes(value)) {
      option.remove();
    }
  }
  values.forEach((value, index) => {
    const option = kept.get(value) ?? el('option');
    const there = node.children[index];
    if (there === undefined) {
      option.value = value;
      node.append(option);
    } else if (there !== option) {
      option.value = value;
      there.before(option);
    }
    setText(option, value === '' ? 'All workspaces' : value);
  });
  if (node.value !== state.filter) {
    node.value = state.filter;
  }
  return gone;
}

// Where the user is, in the words of the bar. entry: the key of ENTRY_OF that is marked, null for
// none. value: the select's, empty where the page is no entry of it, which then shows line. menu: the
// marked entry of the menu Settings, where that is not value. name: the page's name in the browser's
// tab.
interface PlaceShown {
  entry: string | null;
  value: string;
  menu?: string;
  line: string;
  name: string;
}

function placeShown(): PlaceShown {
  const key = ui.job ?? ui.ticket ?? (ui.screen === 'archive-mr' && archived !== null ? `${archived.workspace}/${archived.ticket}` : null);
  if (key !== null) {
    const ticket = key.slice(key.indexOf('/') + 1);
    return { entry: 'board', value: '', line: `Board › ${ticket}`, name: ticket };
  }
  const { screen } = ui;
  const address = screen === 'settings' ? settingsHash() : screen;
  const name = PAGE_NAMES[address] ?? '';
  if (screen === 'settings' || screen === 'workflows') {
    return { entry: 'settings', value: address, line: name, name };
  }
  if (screen === 'checks') {
    return { entry: 'stats', value: '', line: `${PAGE_NAMES.stats} › ${name}`, name };
  }
  // The settings of a workflow and the page of one belong to the list, which is their entry. Each has the
  // name of what it holds.
  if (screen === 'workflow' || screen === 'workflow-file') {
    const held = screen === 'workflow' ? wfPageName() : workflowFileName();
    return { entry: 'settings', value: '', menu: 'workflows', line: `${PAGE_NAMES.workflows} › ${held}`, name: held };
  }
  // The Worklog page can be open while its entry is not there.
  if (screen === 'new-ticket' || (screen === 'worklog' && !wlOn())) {
    return { entry: screen === 'new-ticket' ? screen : null, value: '', line: name, name };
  }
  return { entry: screen, value: screen, line: name, name };
}

function renderTitle(): void {
  const n = board.waiting ?? 0;
  const title = `${n > 0 ? `(${n}) ` : ''}${placeShown().name} · Software Factory`;
  if (document.title !== title) {
    document.title = title;
  }
}

// While a question wants its answer first, the bar and the skip link take no click and no key. The
// question about leaving holds the page with the form too, so that nothing changes the draft behind it.
const questionOpen = (): boolean => nt.ask !== null || state.ticketConfirm !== null;

// The element of the open page. Each page of Settings has its own inside #settings.
const pageId = (): string => (ui.screen === 'settings' ? `set-${stg.page}` : ui.screen);
let pageMarked: string | null = null;

// The bar after a change of page, and wherever a redraw can change what it says about the page.
function renderPlace(): void {
  const place = placeShown();
  if (pageMarked !== pageId()) {
    pageMarked = pageId();
    closeSettingsMenu(byId('settings-menu').contains(document.activeElement));
  }
  for (const [entry, id] of Object.entries(ENTRY_OF)) {
    setAttr(byId(id), 'aria-current', entry === place.entry ? 'page' : null);
  }
  for (const item of settingsMenuItems()) {
    setAttr(item, 'aria-current', item.dataset.page === (place.menu ?? place.value) ? 'true' : null);
  }
  setAttr(byId('open-board'), 'href', `#board${boardQuery()}`);
  const line = byIdAs('page-none', 'option');
  setText(line, place.line);
  line.hidden = place.value !== '';
  const pages = byIdAs('page-select', 'select');
  if (pages.value !== place.value) {
    pages.value = place.value;
  }
  byId('board-search').hidden = ui.screen !== 'board';
  byId('workspace-filter').hidden = (state.workspaces ?? []).length === 0 || !FILTERED_PAGES.includes(ui.screen);
  for (const id of ['topbar', 'skip']) {
    setAttr(byId(id), 'inert', questionOpen() ? '' : null);
  }
  for (const id of ['settings', 'new-ticket']) {
    setAttr(byId(id), 'inert', nt.ask !== null ? '' : null);
  }
  if (!barWatched) {
    measureBar();
  }
}

function renderHeader(): void {
  renderBoardCount();
  const gone = renderFilter();
  renderSettingsMenu();
  renderPlace();
  renderPill();
  renderRunQueue();
  // After renderPlace, which hides the choice when no workspace is left.
  if (gone && ui.screen === 'stats') {
    statsWorkspaceGone();
  }
  followWorkflows();
}

let barWatched = false;

// Tells the styles where a page begins that is fixed to the window. A browser with a ResizeObserver
// calls it at every change of the bar; else it runs after the bar's own redraws.
function measureBar(): void {
  document.documentElement.style.setProperty('--topbar-h', `${byId('topbar').getBoundingClientRect().height}px`);
}
function watchBar(): void {
  measureBar();
  if (typeof ResizeObserver !== 'function') {
    return;
  }
  barWatched = true;
  new ResizeObserver(() => {
    measureBar();
    // The window became too narrow for the entries: the menu goes with them.
    if (settingsMenuOpen && byId('open-settings').offsetParent === null) {
      closeSettingsMenu(false);
    }
  }).observe(byId('topbar'), { box: 'border-box' });
}

// A click on a link with a key, or with another button than the first, is the browser's: it opens a
// tab or a window. One that names neither is a plain click.
const browserClick = (event: MouseEvent): boolean => event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0;

const onBar = (target: Element | null): boolean => target !== null && target.closest('#topbar, #skip') !== null;

// A page that still reads its content can hold a wish for the focus until the answer arrives. A user
// who moves into the bar or to the skip link keeps the focus there. The stop of a job is only
// scrolled to, so that wish stays.
function dropWantedFocus(): void {
  state.cx.focusTree = false;
  if (state.wantFocus !== 'stop') {
    state.wantFocus = null;
  }
}

// from is what was clicked or chosen: "Keep editing" goes back to it. With stays, it has the focus on
// the new page too, except on Workflows, which takes it. The page of Settings that is open already is
// not left by its own entry, so nothing asks.
function choosePage(page: string, from: HTMLElement, stays: boolean): void {
  const open = PAGE_OPEN[page];
  if (open === undefined) {
    return;
  }
  const go = (): void => {
    open();
    if (stays && page !== 'workflows') {
      from.focus();
    }
  };
  if (ui.screen === 'settings' && page === settingsHash()) {
    go();
  } else {
    ntGuard(go, from);
  }
}

function onBarClick(event: MouseEvent): void {
  const link = closestOf(event.target, '[data-page]');
  if (link === null || browserClick(event)) {
    return;
  }
  event.preventDefault();
  if (byId('settings-menu').contains(link)) {
    closeSettingsMenu(true);
    choosePage(link.dataset.page ?? '', byId('open-settings'), false);
  } else {
    choosePage(link.dataset.page ?? '', link, false);
  }
}

// The select shows the open page again before the question, in case the user keeps editing. The focus
// stays on it, because a browser can report an arrow key in it as a choice.
function onPageChosen(): void {
  const pages = byIdAs('page-select', 'select');
  const page = pages.value;
  renderPlace();
  choosePage(page, pages, true);
}

// To the page's first crumb where it has crumbs, else to its heading. The address stays.
function skipToContent(event: MouseEvent): void {
  if (browserClick(event)) {
    return;
  }
  event.preventDefault();
  const page = byId(ui.job !== null ? 'jhead' : ui.screen === 'archive-mr' ? 'archived-mr' : ui.screen === 'board' ? 'cols' : pageId());
  const start = page.querySelector<HTMLElement>('.crumbs .back') ?? page.querySelector<HTMLElement>('h2');
  if (start !== null && !isTag(start, 'button') && !start.hasAttribute('tabindex')) {
    start.setAttribute('tabindex', '-1');
  }
  start?.focus();
}

// Where a page of one heading has the focus when it opens: its first crumb where it has crumbs, else
// that heading. An address that is typed or opened names the page's own element, and the browser goes
// there with the next frame, which takes the focus away: it comes back then.
function focusHeading(page: 'digest' | 'worklog' | 'stats' | 'checks' |'workflows' | 'workflow' | 'workflow-file' | `set-${SettingsPage}`): void {
  const heading = (): HTMLElement | null => byId(page).querySelector<HTMLElement>('.crumbs .back') ?? byId(page).querySelector<HTMLElement>('h2');
  heading()?.focus();
  requestAnimationFrame(() => {
    if (pageId() === page && document.activeElement === document.body) {
      heading()?.focus();
    }
  });
}

// An address like #board, typed or opened, names the page's own element, and the browser lets Tab go
// on from there. Where nothing has the focus, Tab starts at the skip link again.
function tabFromTop(): void {
  requestAnimationFrame(() => {
    const { body } = document;
    if (document.activeElement === body) {
      body.setAttribute('tabindex', '-1');
      body.focus({ preventScroll: true });
      body.removeAttribute('tabindex');
    }
  });
}

// The menu Settings and the panel about the factory's health are never open together.
let settingsMenuOpen = false;
const settingsMenuItems = (): HTMLElement[] => [...byId('settings-menu').querySelectorAll<HTMLElement>('[role="menuitem"]')];
function openSettingsMenu(last = false): void {
  closeHealth(false);
  settingsMenuOpen = true;
  byId('settings-menu').hidden = false;
  byId('open-settings').setAttribute('aria-expanded', 'true');
  settingsMenuItems().at(last ? -1 : 0)?.focus();
  readMenuLines();
}
function closeSettingsMenu(focus: boolean): boolean {
  if (!settingsMenuOpen) {
    return false;
  }
  settingsMenuOpen = false;
  if (focus) {
    byId('open-settings').focus();
  }
  byId('settings-menu').hidden = true;
  byId('open-settings').setAttribute('aria-expanded', 'false');
  return true;
}

// The entry of an open menu that a key goes to from the one at this place, -1 for its button: a negative
// one counts from the end, and one past the end is the first again. Null for any other key.
const menuStep = (key: string, at: number): number | null =>
  (key === 'ArrowDown' ? at + 1 : key === 'ArrowUp' ? Math.max(at, 0) - 1 : key === 'Home' ? 0 : key === 'End' ? -1 : null);

// Returns true when the key is the menu's. Enter follows the link as the browser does it.
function settingsMenuKey(event: KeyboardEvent): boolean {
  const { key } = event;
  if (event.altKey || event.ctrlKey || event.metaKey) {
    return false;
  }
  if (!settingsMenuOpen) {
    if ((key !== 'ArrowDown' && key !== 'ArrowUp') || document.activeElement !== byId('open-settings')) {
      return false;
    }
    event.preventDefault();
    openSettingsMenu(key === 'ArrowUp');
    return true;
  }
  const items = settingsMenuItems();
  const at = items.findIndex((item) => item === document.activeElement);
  if (key === 'Tab') {
    // From the button the browser's own step goes to the entry before it or to what stands after it.
    closeSettingsMenu(true);
    return true;
  }
  if (key === 'Enter' || key === ' ') {
    if (key === ' ' && at >= 0) {
      event.preventDefault();
      items[at]!.click();
    }
    return at >= 0;
  }
  const to = menuStep(key, at);
  if (to === null) {
    // A key of the page would take the focus out of the open menu.
    return byId('settings-wrap').contains(document.activeElement);
  }
  event.preventDefault();
  items.at(to % items.length)?.focus();
  return true;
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
  toggle.textContent = `Queue${queue.held ? ' · held' : limitHold !== null ? ' · held by a usage limit' : ''}`;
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
  byId('qrunning').textContent = `${queue.running} of ${queue.max_running} running · next: ${queue.next?.ticket ?? 'nothing ready'}`;
  const status = byId('qstatus');
  status.hidden = !queue.held;
  // An explicit false marks an automatic hold. An omitted flag uses the manual label.
  status.textContent = !queue.held ? '' : `${queue.manual_hold === false ? 'Held' : 'Held by you'}${queue.hold_reason ? `: ${queue.hold_reason}` : ''}`;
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
  sizeWaiting();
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

function initHeader(): void {
  byId('skip').addEventListener('click', skipToContent);
  for (const id of ['skip', 'topbar']) {
    byId(id).addEventListener('focusin', dropWantedFocus);
  }
  byId('topbar').addEventListener('click', onBarClick);
  // The middle button sends no click. On another entry it closes the menu like one.
  byId('topbar').addEventListener('auxclick', (event) => {
    if (event.button === 1 && closestOf(event.target, '#settings-wrap') === null) {
      closeSettingsMenu(false);
    }
  });
  byId('open-settings').addEventListener('click', () => void (settingsMenuOpen ? closeSettingsMenu(true) : openSettingsMenu()));
  byId('page-select').addEventListener('change', onPageChosen);
  watchBar();
  byId('queue-toggle').addEventListener('click', toggleRunQueue);
  byId('queue-hold').addEventListener('click', holdQueue);
  const filter = byIdAs('workspace-filter', 'select');
  filter.addEventListener('change', () => {
    state.filter = filter.value;
    renderBoard();
    if (ui.screen === 'board') {
      setHash();
    }
    if (ui.screen === 'stats') {
      loadStats();
    }
  });
}
