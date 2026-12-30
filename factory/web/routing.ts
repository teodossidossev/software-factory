// routing.js, routes dashboard views and delegates their events.
// Keep per-part URL decoding for routes that carry queries or encoded run IDs.
'use strict';

// Synthetic events in tests can omit the target.
const targetOf = (target: EventTarget | null | undefined): HTMLElement | null => (target !== undefined && isElement(target) && hasDataset(target) ? target : null);
// Check the property directly because test page elements have no DOM classes.
const isDisabled = (node: HTMLElement): boolean => 'disabled' in node && node.disabled === true;
type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
const isField = (node: Element | null): node is Field => isTag(node, 'input') || isTag(node, 'textarea') || isTag(node, 'select');

// Views and routing

// pending lets the jobs and tickets events retry an unresolved route. opener is the key of the job or
// the plan that was opened last, and openerShared says that a card of several tickets opened that job,
// and not the job's row in it.
interface UiState {
  screen: string;
  job: string | null;
  ticket: string | null;
  opener: string | null;
  openerShared: boolean;
  pending: boolean;
  sel: number;
  open: Set<string>;
  related: string | null;
  cx: {
    view: CxView;
    sel: string | null;
    cursor: string | null;
    rows: TreeRow[];
    q: string;
    collapsed: Set<string>;
    mode: 'side' | 'uni';
    collapse: boolean;
    unfolded: Set<string>;
    check: string | null;
    line: { path: string; line: number } | null;
  };
}
const ui: UiState = {
  screen: 'board', job: null, ticket: null, opener: null, openerShared: false, pending: false, sel: -1, open: new Set(), related: null,
  cx: { view: 'all', sel: null, cursor: null, rows: [], q: '', collapsed: new Set(), mode: 'side', collapse: true, unfolded: new Set(), check: null, line: null },
};

function leavePages(): void {
  byId('digest').hidden = true;
  leaveDigest();
  byId('stats').hidden = true;
  leaveStats();
  byId('checks').hidden = true;
  leaveChecks();
  byId('workflows').hidden = true;
  leaveWorkflows();
  byId('workflow-file').hidden = true;
  leaveWorkflowFile();
  byId('workflow').hidden = true;
  leaveWorkflow();
  leaveSettings();
  byId('worklog').hidden = true;
  leaveWorklog();
  leaveNewTicket();
}

// The card or the row of the page that is open: of a job, a plan or an archived merge request. Null on a
// page that no card opens.
function openedCard(): string | null {
  if (ui.screen === 'archive-mr' && archived !== null) {
    return `landed ${archived.workspace}/${archived.ticket}`;
  }
  return ui.opener === null ? null : ui.job !== null ? jobCardId(ui.opener) : ui.ticket !== null ? planCardId(ui.opener) : null;
}

// The Board with its search and workspace, from any page. A way back focuses the card or the row that
// opened the page while the Board shows it, else the Board's heading. The entry Board in the bar always takes the
// heading, also when the Board is open already. replace is for an address that is in the history
// already: the page writes it its own way in the same entry, so Forward keeps what follows.
function showMain(view: 'board', entry = false, replace = false): void {
  const returning = ui.screen !== view;
  const opened = openedCard();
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
  renderBoard();
  setHash(replace);
  if (returning || entry) {
    const place = entry || opened === null ? null : cardById(opened);
    const card = ui.openerShared ? place?.closest<HTMLElement>('.card') : place;
    (card ?? byId('board-title')).focus();
  }
}

// Every page leads back to the Board.
function back(): void {
  showMain('board');
}

function boardQuery(): string {
  const params = new URLSearchParams();
  if (state.filter !== '') {
    params.set('ws', state.filter);
  }
  if (state.search !== '') {
    params.set('q', state.search);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

// Replacing a hash keeps its history mark for the question about unsaved work.
// Leaving an archived merge request also stops its poll.
// Every page that opens comes through here, so the bar and the browser's tab follow it.
function setHash(replace = false): void {
  syncArchivedPage();
  leaveJobTools();
  leaveMrQuestion();
  let h: string;
  if (ui.screen === 'board') {
    h = `board${boardQuery()}`;
  } else if (ui.screen === 'workflow') {
    h = `workflow${workflowQuery()}`;
  } else if (ui.screen === 'workflow-file') {
    h = workflowFileHash();
  } else {
    const page = ['stats', 'worklog', 'workflows', 'new-ticket'].includes(ui.screen) ? ui.screen : ui.screen === 'checks' ? 'settings/checks' : ui.screen === 'digest' ? (dg.id === null ? 'digest' : `digest/${dg.id}`) : ui.screen === 'settings' ? settingsHash() : ui.screen === 'ticket' ? `${ui.ticket}/ticket` : ui.screen === 'stream' ? ui.job : `${ui.job}/${ui.screen}`;
    h = (page ?? '').split('/').map(encodeURIComponent).join('/');
  }
  if (ui.screen === 'archive-mr' && archived !== null) {
    h = archivedHash(archived);
  }
  shownHash = `#${h}`;
  if (location.hash.slice(1) !== h) {
    if (replace) {
      history.replaceState(history.state, '', `#${h}`);
    } else {
      history.pushState(navMark(), '', `#${h}`);
    }
  }
  renderPlace();
  renderTitle();
}

function readBoardQuery(query: string): void {
  const params = new URLSearchParams(query);
  state.filter = params.get('ws') ?? '';
  state.search = params.get('q') ?? '';
}

function renderJobScreen(): void {
  streamLeft();
  renderHead();
  renderWorkflowConfirmation();
  byId('scrStream').hidden = ui.screen !== 'stream';
  byId('scrChanges').hidden = ui.screen !== 'changes';
  byId('scrMr').hidden = ui.screen !== 'mr';
  if (ui.screen === 'stream') {
    streamSeen();
  }
  if (state.detail === null || keyOf(state.detail.job) !== ui.job) {
    return;
  }
  if (ui.screen === 'changes') {
    renderChanges();
  } else if (ui.screen === 'mr') {
    showMr();
  }
  placeConfirm();
  syncDeliveryTimers();
}

// Defer a requested confirmation until the matching job detail arrives.
function go(key: string, screen = 'stream', focus: WantedFocus | undefined = undefined, confirm: string | undefined = undefined): void {
  if (jobByKey(key) === null) {
    return;
  }
  screen = jobScreen(key, screen);
  if (state.drawer !== null) {
    hideDrawer();
  }
  const fresh = ui.job !== key;
  if (fresh) {
    ui.openerShared = false;
    ui.sel = -1;
    ui.open.clear();
    ui.cx = { ...ui.cx, view: screen === 'changes' ? ui.cx.view : 'all', sel: screen === 'changes' ? ui.cx.sel : null, q: '', collapsed: new Set(), unfolded: new Set(), cursor: null, check: screen === 'changes' ? ui.cx.check : null, line: null };
  }
  if (screen !== 'changes') {
    byId('scrChanges').replaceChildren();
  }
  ui.screen = screen;
  ui.job = key;
  ui.ticket = null;
  ui.opener = key;
  ui.pending = false;
  byId('board').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('job').hidden = false;
  state.wantConfirm = confirm === undefined ? null : { action: confirm, key };
  select(key);
  renderJobScreen();
  setHash();
  openWantedConfirm();
  state.wantFocus = focus ?? null;
  applyWantedFocus();
  const placed = focus !== undefined && byId('job').contains(document.activeElement);
  if (screen === 'stream' && state.wantFocus === null && state.confirm === null && !placed) {
    byId('streamwrap').focus({ preventScroll: true });
  } else if (screen === 'changes') {
    // If the tree has not loaded, ask it to focus the selected row when it arrives.
    const row = document.querySelector<HTMLElement>('#tlist .trow.sel');
    state.cx.focusTree = row === null;
    row?.focus();
  }
}

// Opens the job that a card of the Board, its row of one ticket or its button names.
function openFrom(node: HTMLElement): void {
  const shared = node.closest('.card.shared') !== null && node.closest('.member') === null;
  go(node.dataset.open ?? '', node.dataset.screen ?? 'stream', focusOf(node.dataset.focus), node.dataset.confirm);
  if (shared) {
    ui.openerShared = true;
  }
}

function applyWantedFocus(): void {
  // A scroll of the reader takes the wish for the stop away, also one whose event is still to come.
  if (streamShown()) {
    checkScroll();
  }
  const focus = state.wantFocus;
  if (focus === null || state.detail === null || keyOf(state.detail.job) !== ui.job) {
    return;
  }
  state.wantFocus = null;
  if (focus === 'planner' && focusDiscuss(state.detail.job)) {
    return;
  }
  if (focus === 'handover' || focus === 'planner') {
    const panel = $(focus === 'handover' ? 'handover-panel' : 'planner');
    if (panel !== null && !panel.hidden) {
      if (!panel.hasAttribute('tabindex')) {
        panel.setAttribute('tabindex', '-1');
      }
      panel.scrollIntoView({ block: 'center' });
      (panel.querySelector<HTMLElement>('button:not([disabled]), a[href]') ?? panel).focus();
      return;
    }
    state.wantFocus = 'composer';
    applyWantedFocus();
    return;
  }
  if (focusStop(focus)) {
    return;
  }
  if (focus === 'composer') {
    const box = byIdAs('msg', 'textarea');
    if (!box.disabled && !box.hidden) {
      box.focus();
    } else {
      byId('acts').querySelector<HTMLElement>('.btn.primary')?.focus();
    }
  } else {
    // Keep the request pending while the job has no card.
    state.wantFocus = focus;
  }
}

function route(): void {
  let raw = location.hash.slice(1);
  if (ntRoute(raw)) return;
  tabFromTop();
  // No address, and saved #home and #merge-requests links, open the Board, and #goals links Stats, in the
  // same history entry.
  const page = ['', 'home', 'merge-requests'].includes(raw) ? 'board' : raw === 'goals' ? 'stats' : null;
  if (page !== null) {
    history.replaceState(history.state, '', `#${page}`);
    raw = page;
  }
  // Parse the board query before decoding so escaped delimiters stay inside values.
  const boardHash = /^board(?:\?(.*))?$/.exec(raw);
  if (boardHash !== null) {
    ui.pending = false;
    const filter = state.filter;
    const search = state.search;
    readBoardQuery(boardHash[1] ?? '');
    if (ui.screen !== 'board') {
      showMain('board', false, true);
    } else if (filter !== state.filter || search !== state.search) {
      renderBoard();
    }
    return;
  }
  // Parse the workflow queries before decoding so escaped delimiters stay inside values.
  const workflowHash = /^workflow(?:\?(.*))?$/.exec(raw);
  if (workflowHash !== null) return readWorkflowQuery(workflowHash[1] ?? '');
  const workflowsHash = /^workflows(?:\?(.*))?$/.exec(raw);
  if (workflowsHash !== null) return readWorkflowsQuery(workflowsHash[1] ?? '');
  // A second address of Workflow settings, which bookmarks can hold.
  if (raw === 'settings/workflow') return readWorkflowQuery('');
  // Split archived merge request paths before decoding so escaped slashes stay inside their parts.
  if (archiveRoute(raw)) {
    return;
  }
  let hash: string;
  try {
    hash = decodeURIComponent(raw);
  } catch { // A malformed escape is the address of no page, so it falls back to the Board.
    hash = '';
  }
  const digest = /^digest(?:\/([0-9A-Za-z-]+))?$/.exec(hash);
  if (digest !== null) {
    const id = digest[1] ?? null;
    if (ui.screen !== 'digest' || dg.id !== id) {
      openDigest(id);
    }
    return;
  }
  if (routeSettings(hash)) return;
  // Recurring findings belongs to Stats and has the address that it had under Settings.
  if (hash === 'settings/checks') {
    if (ui.screen !== 'checks') {
      openChecks();
    }
    return;
  }
  if (hash === 'stats' || hash === 'worklog' || hash === 'workflows' || hash === 'new-ticket') {
    if (ui.screen !== hash) {
      ({ stats: openStats, worklog: openWorklog, workflows: openWorkflows, 'new-ticket': openNewTicket })[hash]();
    }
    return;
  }
  const match = /^([^/]+\/[^/]+?)(?:\/(changes|mr|ticket))?$/.exec(hash);
  if (match === null) {
    ui.pending = false;
    if (ui.screen !== 'board') {
      showMain('board', false, true);
    }
    return;
  }
  const key = match[1] ?? '';
  const sub = match[2];
  if (sub === 'ticket') {
    const row = ticketByKey(key);
    if (row !== null && isPlanned(row)) {
      if (ui.screen !== 'ticket' || ui.ticket !== key) {
        openTicket(key);
      }
      return;
    }
  } else if (jobByKey(key) !== null) {
    const screen = jobScreen(key, sub ?? 'stream');
    if (ui.job !== key || ui.screen !== screen) {
      go(key, screen);
    } else if (sub !== undefined && screen === 'stream') {
      setHash(true);
    }
    return;
  }
  // A job key takes precedence over a workflow step address.
  if (state.jobsLoaded && routeWorkflowStep(hash)) return;
  ui.pending = state.tickets === null || !state.jobsLoaded;
  if (ui.screen !== 'board') {
    showMain('board', false, true);
  }
}

function renderJobs(): void {
  goToStarted();
  if (ui.job !== null && jobByKey(ui.job) === null) {
    back();
    return;
  }
  renderBoard();
  if (ui.job !== null) {
    renderHead();
    renderComposer();
    refreshStop();
    renderLastReview();
  }
}

function onClick(event: MouseEvent): void {
  const clicked = targetOf(event.target);
  const target = clicked !== null
    ? clicked.closest<HTMLElement>('[data-group],[data-tk],[data-tkimg],[data-tktab],[data-dep],[data-qact],[data-qtoggle],#limUp,#limDown,[data-run],[data-open],[data-ticket],[data-task],[data-archive],[data-expand],[data-back],[data-goto],[data-cfile],[data-changes],[data-fstep],[data-trow],[data-fold],[data-mode],[data-toggle],[data-act],[data-homenu],[data-jobmenu],[data-dismiss],[data-settle],[data-sf],[data-sfpick],[data-lr],[data-lrpick],[data-wc],[data-round],[data-rounds],[data-everything],[data-mr],[data-mrtab],[data-mrdiff],#stream li.e,#toast-close,#open-new-ticket')
    : null;
  if (clicked !== null && clicked.closest('#health-wrap') === null) {
    closeHealth(false);
  }
  if (clicked !== null && clicked.closest('#settings-wrap') === null) {
    closeSettingsMenu(false);
  }
  if (state.moreMenu && clicked !== null && clicked.closest('[data-homenu]') === null
    && (clicked.closest('.ho-menu') === null || clicked.closest('[role="menuitem"]') !== null)) {
    setMoreMenu(false);
  }
  const link = clicked?.closest('a') ?? null;
  if (link !== null && ntLink(event, link)) {
    return;
  }
  if (target?.dataset.homenu !== undefined) {
    setMoreMenu(!state.moreMenu);
    return;
  }
  if (jobMenuClick(clicked, target)) {
    return;
  }
  tkMenuClick(clicked);
  if (target?.dataset.dismiss !== undefined) {
    dismissOutcome();
    return;
  }
  // Let links navigate without also activating the containing card.
  if (target === null || isDisabled(target) || link !== null) {
    return;
  }
  if (target.dataset.tk !== undefined) {
    tkAction(target.dataset.tk);
    return;
  }
  if (target.dataset.tkimg !== undefined) {
    tkImageAction(target.dataset.tkimg, target.dataset.name);
    return;
  }
  if (target.dataset.mr !== undefined) {
    mrAction(target.dataset.mr);
    return;
  }
  if (target.dataset.mrtab !== undefined || target.dataset.mrdiff !== undefined) {
    mrTab(target);
    return;
  }
  if (target.dataset.archive !== undefined && target.dataset.archiveRun !== undefined) {
    const at = target.dataset.archive.indexOf('/');
    openArchivedMr(target.dataset.archive.slice(0, at), target.dataset.archive.slice(at + 1), target.dataset.archiveRun);
    return;
  }
  if (target.dataset.tktab !== undefined) {
    tkTab(target.dataset.tktab);
    return;
  }
  if (target.dataset.dep !== undefined) {
    showCard(target.dataset.dep);
    return;
  }
  if (target.dataset.group !== undefined) {
    toggleGroup(target.dataset.group);
    return;
  }
  if (target.id === 'toast-close') {
    toast(null);
  } else if (target.id === 'open-new-ticket') {
    if (ui.screen !== 'new-ticket') {
      ntGuard(openNewTicket, target);
    }
  } else if (target.dataset.qact !== undefined) {
    queueAction(target.dataset.qact, target.dataset.key ?? '');
  } else if (target.dataset.qtoggle !== undefined) {
    queueToggle(target.dataset.qtoggle);
  } else if (target.dataset.task !== undefined) {
    openArchivedTask(target.dataset.task);
  } else if (target.dataset.expand !== undefined) {
    toggleExpanded(target.dataset.expand);
  } else if (target.id === 'limUp' || target.id === 'limDown') {
    setLimit(target.id === 'limUp' ? 1 : -1);
  } else if (target.dataset.run !== undefined) {
    cardRun(target.dataset.run, target.dataset.key ?? '');
  } else if (target.dataset.open !== undefined) {
    openFrom(target);
  } else if (target.dataset.ticket !== undefined) {
    openTicket(target.dataset.ticket);
  } else if (target.hasAttribute('data-back')) {
    back();
  } else if (target.dataset.goto !== undefined) {
    if (target.dataset.goto === 'changes') {
      openChanges(null, null);
    } else if (ui.job !== null) {
      go(ui.job, target.dataset.goto);
    }
  } else if (target.dataset.cfile !== undefined) {
    const line = Number(target.dataset.cline);
    openChanges(target.dataset.cfile, target.dataset.cit || null, Number.isInteger(line) && line >= 1 ? line : null);
  } else if (target.dataset.changes !== undefined) {
    ui.cx.sel = null;
    openChanges(null, target.dataset.changes);
  } else if (target.dataset.fstep !== undefined) {
    fileStep(Number(target.dataset.fstep));
  } else if (target.dataset.trow !== undefined) {
    const row = ui.cx.rows.find((x) => x.id === target.dataset.trow);
    if (row?.type === 'dir' && ui.cx.cursor === row.id) {
      if (row.open) ui.cx.collapsed.add(row.path);
      else ui.cx.collapsed.delete(row.path);
    }
    selectRow(target.dataset.trow, true);
  } else if (target.dataset.fold !== undefined) {
    ui.cx.unfolded.add(target.dataset.fold);
    const body = byId('dbody');
    const top = body.scrollTop;
    renderDiffPane();
    body.scrollTop = top;
  } else if (target.dataset.mode !== undefined) {
    ui.cx.mode = target.dataset.mode === 'uni' ? 'uni' : 'side';
    store.set(DIFF_MODE_KEY, ui.cx.mode);
    renderDiffPane();
  } else if (target.dataset.toggle !== undefined) {
    toggle(target.dataset.toggle);
  } else if (target.dataset.act !== undefined) {
    act(target.dataset.act);
  } else if (target.dataset.settle !== undefined) {
    // The stop card packs its ID and decision with a colon.
    const [id = '', decision = ''] = target.dataset.settle.split(':');
    settle(id, decision);
  } else if (target.dataset.sf !== undefined || target.dataset.sfpick !== undefined) {
    cardAct(target);
  } else if (target.dataset.lr !== undefined) {
    lastReviewAct(target.dataset.lr);
  } else if (target.dataset.wc !== undefined) {
    workflowConfirmationAct(target.dataset.wc);
  } else if (target.dataset.lrpick !== undefined) {
    // Use the checkbox's native toggle and read the resulting choice.
    lastReviewPick(target.dataset.lrpick, target);
  } else if (target.dataset.round !== undefined || target.dataset.rounds !== undefined || target.dataset.everything !== undefined) {
    roundsAct(target.dataset);
  } else if (target.matches('#stream li.e')) {
    ui.sel = entries().indexOf(target);
    markSel(false);
  }
}

const focusOf = (value: string | undefined): WantedFocus | undefined => (value === undefined ? undefined
  : value === 'composer' || value === 'handover' || value === 'planner' ? value : 'stop');

function onInput(event: Event): void {
  const node = targetOf(event.target);
  const target = isField(node) ? node : null;
  if (target?.id === 'board-search') {
    setSearch(target.value);
    return;
  }
  if (target?.id === 'tkText' && ui.screen === 'ticket') {
    if (ui.ticket !== null) {
      const s = tkState(ui.ticket);
      if (tkHolds.has(ui.ticket)) {
        target.value = s.text;
        return;
      }
      // A textarea has LF line ends alone, so an undone change of a text with CRLF gives the saved text back.
      s.text = target.value === s.saved.replace(/\r\n?/g, '\n') ? s.saved : target.value;
      const bar = byId('ticket').querySelector('.edtabs');
      bar?.replaceWith(tkTabs(ui.ticket, s));
      tkDraftTyped(ui.ticket);
    }
    return;
  }
  if (target !== null && mrTyped(target)) {
    return;
  }
  if (target?.id === 'msg') {
    if (state.key !== null) {
      state.drafts.set(state.key, target.value);
      noteDraft(state.key);
    }
    renderComposer();
  } else if (target?.id === 'sf-note') {
    cardInput(target.value);
  } else if (target?.id === 'cxq') {
    ui.cx.q = target.value;
    renderTree(false);
    const { files } = visibleFiles();
    if (!files.some((f) => f.path === ui.cx.sel)) {
      ui.cx.sel = files[0]?.path ?? null;
    }
    renderDiffPane();
  }
}

function onChange(event: Event): void {
  const node = targetOf(event.target);
  const target = isField(node) ? node : null;
  if (isTag(target, 'input') && target.name === 'rule' && target.checked) {
    setRule(target.value);
    return;
  }
  if (target?.id === 'cxview') {
    ui.cx.view = target.value === 'all' ? 'all' : Number(target.value);
    renderChanges();
  } else if (isTag(target, 'input') && target.id === 'cxcollapse') {
    ui.cx.collapse = target.checked;
    renderDiffPane();
  }
}

// Handle overlay keys before page shortcuts so one Escape does not close two things.
function onKey(event: KeyboardEvent): void {
  if (event.defaultPrevented) {
    return;
  }
  const target = targetOf(event.target);
  if (event.key === 'Escape' && (closeHealth(true) || closeSettingsMenu(true))) {
    event.preventDefault();
    return;
  }
  if (settingsMenuKey(event)) {
    return;
  }
  // On the bar and the skip link every key is the browser's, a page's Ctrl+S and New ticket's
  // Ctrl+Enter too. Only Escape does there what it does on the page.
  if (event.key !== 'Escape' && onBar(target)) {
    return;
  }
  if (state.moreMenu && event.key === 'Escape') {
    event.preventDefault();
    setMoreMenu(false);
    byId('composer').querySelector<HTMLElement>('[data-homenu]')?.focus();
    return;
  }
  if (state.moreMenu && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && target !== null && target.closest('.ho-more') !== null) {
    event.preventDefault();
    moreMenuKey(event);
    return;
  }
  if (jobMenuKeys(event, target) || tkKeys(event, target) || ntKey(event, target)) {
    return;
  }
  // Handle save shortcuts before the field guard so they work inside editors.
  if (ui.screen === 'mr' && (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 's' || event.key === 'S')) {
    event.preventDefault();
    mrAction('save');
    return;
  }
  if (ui.screen === 'ticket' && (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 's' || event.key === 'S') && ui.ticket !== null && TK[ui.ticket]?.tab === 'edit') {
    event.preventDefault();
    tkAction('save');
    return;
  }
  if (ui.screen === 'workflow' && (event.ctrlKey || event.metaKey) && !event.altKey && (event.key === 's' || event.key === 'S')) {
    event.preventDefault();
    workflowSave();
    return;
  }
  if (event.key === 'Escape' && !event.isComposing && (workflowEscape(target) || wfeEscape() || wfdEscape())) {
    event.preventDefault();
    return;
  }
  if (target !== null && target.closest('textarea, input, select, [contenteditable="true"]') !== null) {
    if (target.id === 'board-search' && event.key === 'Escape' && state.search !== '') {
      event.preventDefault();
      setSearch('');
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && (target.id === 'msg' || target.id === 'sf-note')) {
      event.preventDefault();
      act('say');
    } else if (event.key === 'Escape' && !event.isComposing && skillTextShown()) {
      // Also from the filter of Skills, which keeps its words.
      event.preventDefault();
      closeSkillText();
    } else if (event.key === 'Escape' && ui.screen !== 'board') {
      target.blur();
    } else if (target.id === 'cxq' && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      event.preventDefault();
      document.querySelector<HTMLElement>('#tlist .trow.sel')?.focus();
    }
    return;
  }
  if (event.key === 'F7') {
    if (ui.screen === 'changes' && state.drawer === null) {
      event.preventDefault();
      fileStep(event.shiftKey ? -1 : 1);
    }
    return;
  }
  if (event.key === 'Escape' && !byId('toast').hidden) {
    event.preventDefault();
    toast(null);
    return;
  }
  // Leave remaining shortcuts to the open drawer or ticket confirmation.
  if (state.drawer !== null || state.ticketConfirm !== null) {
    return;
  }
  // Move to the visible neighbor's queue position, or one global slot if there is no neighbor.
  if (ui.screen === 'board' && event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    const item = closestOf(document.activeElement, '#list-waiting .card[data-q]');
    const row = item ? ticketByKey(item.dataset.ticket ?? null) : null;
    if (row !== null && isQueued(row)) {
      event.preventDefault();
      moveQueuedBy(keyOf(row), event.key === 'ArrowUp' ? -1 : 1);
    }
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  if (ui.screen === 'board' && event.key === '/') {
    event.preventDefault();
    byId('board-search').focus();
    return;
  }
  if (ui.screen === 'board' && event.key === 'Escape' && ui.related !== null) {
    event.preventDefault();
    relate(null);
    return;
  }
  if (ui.screen === 'board') {
    const cards = [...document.querySelectorAll<HTMLElement>('#cols .card:not(.static)')];
    // From a row or a button in a card the keys move on from that card.
    const on = closestOf(document.activeElement, '#cols .card');
    const at = cards.findIndex((card) => card === on);
    if (event.key === 'j' || event.key === 'k') {
      event.preventDefault();
      cards[Math.min(cards.length - 1, Math.max(0, at + (event.key === 'j' ? 1 : -1)))]?.focus();
    } else if (event.key === 'Enter' && (document.activeElement?.classList?.contains('card') || document.activeElement?.classList?.contains('member'))) {
      const card = targetOf(document.activeElement);
      if (card === null) {
        return;
      }
      if (card.dataset.open !== undefined) {
        openFrom(card);
      } else if (card.dataset.expand !== undefined) {
        toggleExpanded(card.dataset.expand);
      } else if (card.dataset.archive !== undefined && card.dataset.archiveRun !== undefined) {
        const at = card.dataset.archive.indexOf('/');
        openArchivedMr(card.dataset.archive.slice(0, at), card.dataset.archive.slice(at + 1), card.dataset.archiveRun);
      } else if (card.dataset.task !== undefined) {
        openArchivedTask(card.dataset.task);
      } else if (card.dataset.ticket !== undefined) {
        openTicket(card.dataset.ticket);
      } else if (card.dataset.question !== undefined) {
        // The chat opens in a new tab. A question without a link has nothing to open.
        card.querySelector<HTMLElement>('a')?.click();
      }
    }
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    if (escapeQuestion()) {
      return;
    }
    if (skillTextShown()) {
      closeSkillText();
    } else if (worklogConfirmShown()) {
      closeWorklogConfirm();
    } else if (workflowInspectorShown()) {
      closeWorkflowInspector();
    } else if (statsPanelShown()) {
      closeStatsPanel();
    } else if (ui.screen === 'changes' || ui.screen === 'mr') {
      if (ui.job !== null) {
        go(ui.job, 'stream');
      }
    } else {
      ntGuard(back);
    }
    return;
  }
  if (ui.job === null || tabKeyOff(event.key)) {
    return;
  }
  if (event.key === 'c' && ui.screen !== 'changes') {
    event.preventDefault();
    openChanges(ui.cx.sel, null);
  } else if (event.key === 'm' && ui.screen !== 'mr') {
    event.preventDefault();
    go(ui.job, 'mr');
  } else if (event.key === 's' && ui.screen !== 'stream') {
    event.preventDefault();
    go(ui.job, 'stream');
  } else if (ui.screen === 'stream') {
    const all = entries();
    if (event.key === 'j' || event.key === 'k') {
      event.preventDefault();
      ui.sel = ui.sel < 0 ? (event.key === 'j' ? 0 : all.length - 1) : Math.min(all.length - 1, Math.max(0, ui.sel + (event.key === 'j' ? 1 : -1)));
      markSel(true);
    } else if (event.key === 'G') {
      event.preventDefault();
      ui.sel = all.length - 1;
      markSel(true);
    } else if (event.key === 'Enter' && ui.sel >= 0 && closestOf(document.activeElement, 'button, summary, a[href]') === null) {
      // On a control Enter is the control's own key, also after an entry was selected.
      const toggleOf = all[ui.sel]?.querySelector<HTMLElement>('[data-toggle]');
      if (toggleOf !== null && toggleOf !== undefined) {
        event.preventDefault();
        toggle(toggleOf.dataset.toggle ?? '');
      }
    }
  } else if (ui.screen === 'changes') {
    if (event.key === '/') {
      event.preventDefault();
      $('cxq')?.focus();
    } else if (event.key === 'n' || event.key === 'p') {
      event.preventDefault();
      fileStep(event.key === 'n' ? 1 : -1);
    } else if (!(target !== null && target.closest('#dbody') !== null && (event.key === 'ArrowUp' || event.key === 'ArrowDown'))) {
      treeKey(event);
    }
  }
}

function queueAction(action: string, key: string): void {
  const row = ticketByKey(key);
  if (row === null) {
    return;
  }
  if (action === 'start') {
    openTicketConfirm('start', row, startNowText(row));
  } else if (action === 'remove' && isQueued(row)) {
    openTicketConfirm('queue-remove', row);
  }
}

function cardRun(action: string, key: string): void {
  const job = jobByKey(key);
  if (job === null || availability(action, job) !== '' || (action === 'review' && !reviewFailed(job)) || (action === 'retry' && !retryOn(job))) {
    return;
  }
  armOrRun(action, key);
}
