// main.js, dashboard startup, live updates, and New ticket form state.
'use strict';

// Live updates

function closeStream(): void {
  clearTimeout(state.retry ?? undefined);
  state.retry = null;
  if (state.source !== null) {
    state.source.close();
    state.source = null;
  }
}

function openStream(): void {
  closeStream();
  const params = new URLSearchParams();
  // Resume from the next log line after paging or reconnecting.
  if (state.key !== null) {
    params.set('job', state.key);
    params.set('from', String(state.lastLine));
  }
  const key = state.key;
  const source = new EventSource(`api/stream?${params}`);
  state.source = source;
  source.addEventListener('open', healthStreamUp);
  source.addEventListener('health', (message: MessageEvent<string>) => onHealthEvent(message.data));
  source.addEventListener('coordinator', () => void readCoordinator());
  source.addEventListener('jobs', (message: MessageEvent<string>) => {
    applyJobs(message.data);
    state.jobsSeen += 1;
    // When the board read fails, keep Start on hold until a jobs event supplies fresh state.
    for (const [ticket, hold] of state.startHolds) {
      if (hold.failed) {
        state.startHolds.delete(ticket);
      }
    }
    renderJobs();
    if (ui.pending) {
      route();
    }
  });
  source.addEventListener('workspaces', (message: MessageEvent<string>) => {
    const data = payload<WorkspacesPayload>(message.data);
    state.workspaces = data.workspaces;
    state.loadFailed.delete('workspaces');
    // A workspaces event supersedes any workspace poll already in flight.
    noteWorkspacesEvent();
    // Keep the digest settings and workspace flags from the same event.
    // An unreadable schedule leaves the other workspace updates usable.
    const digest: unknown = data.digest;
    const readable = isRecord(digest) && Array.isArray(digest.times) && digest.times.every((time) => typeof time === 'string');
    state.wsSettings = { handoff_default: data.handoff_default ?? null, digest: readable ? data.digest : null };
    dgScheduleFrom(data);
    renderSetup();
    if (ui.job !== null) {
      renderHead();
    }
    // Draw the digest schedule without waiting for the worklog fetch.
    renderDigest();
    void refreshWorklog();
  });
  source.addEventListener('tickets', (message: MessageEvent<string>) => {
    const data = payload<TicketsPayload>(message.data);
    state.tickets = data.tickets;
    state.loadFailed.delete('tickets');
    const archived = Array.isArray(data.archived) ? data.archived : [];
    if (JSON.stringify(archived) !== JSON.stringify(state.archived)) {
      dropSearchAnswer();
    }
    state.archived = archived;
    state.jobLandsAfter = Array.isArray(data.job_lands_after) ? data.job_lands_after : [];
    state.chains = Array.isArray(data.chains) ? data.chains : [];
    state.queue = data.queue !== null && typeof data.queue === 'object' ? data.queue : null;
    renderSetup();
    openAwaitedTicket();
    if (ui.job !== null) {
      renderHead();
    }
    renderStats();
    // Without changed keys, any ticket may need a refresh.
    refreshTicket(Array.isArray(data.changed) ? data.changed : null);
    if (ui.pending) {
      route();
    }
  });
  source.addEventListener('job', (message: MessageEvent<string>) => {
    if (key === state.key) {
      renderDetail(payload<JobDetail>(message.data));
      // A fresh job payload lets us retry a failed read of the last action's outcome.
      if (key !== null && state.unresolved.get(key)?.failed === true) {
        void settleUnknown(key);
      }
    }
  });
  source.addEventListener('entries', (message: MessageEvent<string>) => {
    const data = payload<StreamLine>(message.data);
    if (key === state.key && Number.isInteger(data.line)) {
      state.lastLine = Math.max(state.lastLine, data.line + 1);
      showEntries(data.entries);
    }
  });
  source.addEventListener('dashboard-load-error', (message: MessageEvent<string>) => {
    const kind = fieldOf(payload<unknown>(message.data), 'kind');
    if (kind === 'jobs' || kind === 'workspaces' || kind === 'tickets') {
      noteLoadFailed([kind]);
      renderBoard();
      if (kind === 'workspaces') {
        // The digest's schedule comes with the workspaces.
        state.wsSettings.digest = null;
        renderReadFailed();
      }
    }
  });
  source.addEventListener('error', () => {
    // Close the connection so the browser won't retry with the old log cursor in its URL.
    source.close();
    if (state.source === source) {
      state.source = null;
      healthStreamDown();
      state.retry = setTimeout(openStream, RECONNECT_MS);
      if (loadLine() !== null) {
        noteLoadFailed();
        renderBoard();
        renderReadFailed();
      }
    }
  });
}

// The first jobs payload tells Worklog which port is in use. The command is editable locally.
function applyJobs(text: string): void {
  const first = !state.jobsLoaded;
  state.jobs = jobsOf(text);
  state.landings = landingsOf(text);
  state.landingsLoaded ||= Array.isArray(payload<JobsPayload>(text).landings);
  state.jobsLoaded = true;
  state.loadFailed.delete('jobs');
  stLanded(text);
  if (first) {
    worklogPortKnown();
  }
}

function select(key: string): void {
  if (key === state.key) {
    return;
  }
  state.key = key;
  state.detail = null;
  state.cache = new Map();
  state.cx = cxData();
  state.taskView = null;
  state.lastLine = 0;
  state.entries = [];
  state.seen = new Set();
  state.streamEnd = false;
  state.stopSig = null;
  state.jobMenu = false;
  renderStream();
  byId('scrChanges').replaceChildren();
  byId('scrMr').replaceChildren();
  // Restore this job's draft while its controls wait for fresh detail.
  closeConfirm();
  byIdAs('msg', 'textarea').value = state.drafts.get(key) ?? '';
  renderOutcome(state.outcomes.get(key) ?? null);
  byId('action-doubt').textContent = state.doubts.get(key) ?? '';
  renderComposer();
  void loadStream(key);
}

// Navigation after Start and Create

// A jobs event may arrive before or after Start replies. Wait for a nonterminal job to appear.
function goToStarted(): void {
  const key = state.goAfterStart;
  const job = key === null ? null : jobByKey(key);
  if (key === null || job === null || TERMINAL_STATES.includes(job.state)) {
    return;
  }
  state.goAfterStart = null;
  if (ui.screen === 'ticket' && ui.ticket === key) {
    go(key, 'stream');
  }
}

// Open during the click to avoid popup blocking.
// Clear the opener so the new tab can't control the dashboard.
// Null means the browser blocked the tab. Undefined means planning uses the terminal.
function openPlanningTab(): Window | null | undefined {
  if (!byIdAs('owner-chatgpt', 'input').checked) {
    return undefined;
  }
  const tab = window.open('', '_blank');
  if (tab !== null) {
    tab.opener = null;
  }
  return tab;
}

// Accept only a ChatGPT prefill URL. Return '' on success or a space-prefixed note for the status.
async function pointPlanningTab(tab: Window | null, key: string): Promise<string> {
  if (tab === null) {
    return ' The browser blocked the new tab: open the conversation on the ticket\'s page.';
  }
  let url: unknown = null;
  try {
    url = fieldOf(fieldOf(fieldOf(await getJson(`api/tickets/${jobPath(key)}/page`), 'ticket'), 'conversation'), 'url');
  } catch { // The page read failed or returned invalid JSON, so close the tab.
  }
  if (typeof url === 'string' && url.startsWith(CHATGPT_PREFILL_URL)) {
    tab.location.href = url;
    return '';
  }
  tab.close();
  return ' Open the conversation on the ticket\'s page.';
}

// Invalidate older submissions so their responses can't open a ticket page.
function newTicketSubmission(): number {
  state.openWhenListed = null;
  state.ticketSubmits += 1;
  return state.ticketSubmits;
}

// Ignore a completion after discard, a newer submission, or leaving New ticket.
// For Create only, return to the previous screen if there's no new draft.
// For a submission that requests the ticket page, open it when the board lists the ticket.
// A question about leaving that stands keeps the form, also when the create has emptied it.
function finishTicketForm(submission: number, planned: string | null): void {
  if (submission !== state.ticketSubmits || ui.screen !== 'new-ticket') {
    return;
  }
  setSetupStatus('ticket-status', null);
  if (planned === null) {
    if (!ntHolds()) {
      ntReturn();
    }
  } else if (ticketByKey(planned) !== null) {
    ntGuard(() => openTicket(planned));
  } else {
    state.openWhenListed = planned;
    setSetupStatus('ticket-status', { level: 'pending', text: `Created ${planned}: its page opens once the board lists it.` });
  }
}

// Clear the pending ticket once it's listed. Open its page only from the Board or New ticket
// with no drawer open. If a new draft exists, ntGuard asks before leaving it.
// While a question about leaving stands already, the page does not open: the toast named the ticket.
// The page of a ticket of Create and start asks nothing: a newer draft or another page keeps its place.
function openAwaitedTicket(): void {
  const key = state.openWhenListed;
  if (key === null || ticketByKey(key) === null) {
    return;
  }
  state.openWhenListed = null;
  if ((ui.screen === 'board' || ui.screen === 'new-ticket') && state.drawer === null) {
    setSetupStatus('ticket-status', null);
    if (nt.started !== key || (ui.screen === 'new-ticket' && !ntHolds())) {
      ntGuard(() => openTicket(key));
    }
  }
}

// Fill from Jira

interface FillEstimate {
  workspace: string;
  key: string;
  generation: number;
  issue: string;
  raw: number;
}

// Changing the workspace or Jira issue invalidates the estimate, even if the user changes it back.
// The run number keeps a discarded draft's Jira response from affecting the next draft.
const ticketFill: { workspace: string; key: string; generation: number; estimate: FillEstimate | null; run: number } = { workspace: '', key: '', generation: 0, estimate: null, run: 0 };
const FILL_STALE = 'The workspace or the Jira issue changed while it was read: Fill from Jira again.';

function noteTicketPair(): void {
  const workspace = byIdAs('ticket-workspace', 'select').value;
  const key = byIdAs('ticket-issue', 'input').value.trim();
  if (workspace !== ticketFill.workspace || key !== ticketFill.key) {
    ticketFill.workspace = workspace;
    ticketFill.key = key;
    ticketFill.generation += 1;
    ticketFill.estimate = null;
  }
}

function fillEstimateFor(workspace: string, ticket: string): { issue: string; raw: number } | undefined {
  noteTicketPair();
  const estimate = ticketFill.estimate;
  return estimate !== null && estimate.workspace === workspace && estimate.key === ticket && estimate.generation === ticketFill.generation ? { issue: estimate.issue, raw: estimate.raw } : undefined;
}

function dropFillEstimate(): void {
  ticketFill.estimate = null;
}

// Let the next draft fill or create while a discarded draft's Jira read finishes.
function dropTicketFill(): void {
  ticketFill.run += 1;
  ticketFill.generation += 1;
  ticketFill.estimate = null;
  state.setupPending.delete('ticket-fill');
}

// Ignore a read from a discarded draft. A stale workspace or issue takes priority over read errors.
async function fillTicketFromIssue(): Promise<void> {
  const workspace = byIdAs('ticket-workspace', 'select').value;
  const key = byIdAs('ticket-issue', 'input').value.trim();
  if (workspace === '' || key === '') {
    ntFieldError('ticket-issue', 'Type the Jira issue first, such as ABC-123, then press Fill from Jira.');
    return;
  }
  if (['ticket-fill', 'ticket', 'ticket-images'].some((what) => state.setupPending.has(what))) {
    return;
  }
  noteTicketPair();
  ticketFill.estimate = null;
  const generation = ticketFill.generation;
  ticketFill.run += 1;
  const run = ticketFill.run;
  state.setupPending.add('ticket-fill');
  setSetupStatus('ticket-status', { level: 'pending', text: 'Reading the issue…' });
  renderSetup();
  let result: unknown;
  let failure: Outcome | null = null;
  try {
    result = await post(`api/tickets/${jobPath(`${workspace}/${key}`)}/import`, {});
  } catch (error) {
    failure = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The issue could not be read (${errorMessage(error)}). Try Fill from Jira again.` };
  }
  if (run !== ticketFill.run) {
    return; // A discarded read must leave the new draft's pending state alone.
  }
  state.setupPending.delete('ticket-fill');
  noteTicketPair();
  const stale = ticketFill.workspace !== workspace || ticketFill.key !== key || ticketFill.generation !== generation;
  setSetupStatus('ticket-status', stale ? { level: 'error', text: FILL_STALE } : failure ?? fillOutcome(key, result, (estimate) => {
    ticketFill.estimate = { workspace, key, generation, ...estimate };
  }));
  renderSetup();
  if (failure !== null || stale) {
    return;
  }
  // Read the fields after the request so typing during the fetch is preserved.
  const title = byIdAs('ticket-title', 'input');
  const request = byIdAs('ticket-request', 'textarea');
  const issueTitle = fieldOf(result, 'title');
  const issueRequest = fieldOf(result, 'request');
  if (typeof issueTitle === 'string' && title.value.trim() === '') {
    title.value = issueTitle;
  }
  if (typeof issueRequest === 'string') {
    request.value = request.value.trim() === '' ? issueRequest : `${request.value.trimEnd()}\n\n${issueRequest}`;
  }
  ntFieldError('ticket-title', null);
}

function fillOutcome(key: string, data: unknown, keep: (estimate: { issue: string; raw: number }) => void): Outcome {
  const images = fieldOf(data, 'images');
  const count = Array.isArray(images) ? images.length : 0;
  const them = count === 1 ? 'it' : 'them';
  const note = count > 0 ? ` The issue has ${counted(count, 'image')} the factory cannot attach: the request lists ${them}; paste ${them} into this form or on the ticket's page.` : '';
  const text = `Filled from ${key}: read the title and your words, then create the ticket.${note}`;
  const [issue, raw, points] = ['issue', 'raw', 'points'].map((name) => fieldOf(fieldOf(data, 'jira_points'), name));
  if (typeof issue !== 'string' || typeof raw !== 'number') {
    return { level: 'ok', text };
  }
  keep({ issue, raw });
  return { level: 'ok', text: `${text} ${typeof points === 'number' ? `Jira estimate ${issue}: ${raw} → ${points} points.` : `Jira estimate ${issue}: ${raw} points. Split this ticket.`}` };
}

function init(): void {
  window.addEventListener('hashchange', route);
  // Between two entries of one address Back and Forward bring no hashchange, only this.
  window.addEventListener('popstate', () => void ntRoute(location.hash.slice(1)));

  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  document.addEventListener('dragstart', onDragStart);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('drop', onDrop);
  document.addEventListener('dragend', onDragEnd);
  document.addEventListener('mouseover', onCardHover);
  document.addEventListener('focusin', onCardHover);
  document.addEventListener('focusout', onCardBlur);
  byId('cols').addEventListener('mouseleave', () => relate(null));
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  const mode = store.get(DIFF_MODE_KEY);
  if (mode === 'side' || mode === 'uni') {
    ui.cx.mode = mode;
  }
  if (typeof matchMedia === 'function') {
    const narrow = matchMedia(NARROW_QUERY);
    if (typeof narrow?.addEventListener === 'function') {
      narrow.addEventListener('change', () => {
        if (ui.screen === 'changes') {
          renderDiffPane();
        }
      });
    }
  }
  document.addEventListener('visibilitychange', scheduleRefresh);
  byId('toast').addEventListener('mouseenter', () => {
    state.toastHover = true;
    clearTimeout(state.toastTimer ?? undefined);
    state.toastTimer = null;
  });
  byId('toast').addEventListener('mouseleave', () => {
    state.toastHover = false;
    armToast();
  });

  byId('drawer-close').addEventListener('click', closeDrawer);
  byId('scrim').addEventListener('click', closeDrawer);
  byId('drawer').addEventListener('keydown', (event) => {
    // Let an inner confirmation consume Escape without closing the drawer.
    if (event.key === 'Escape' && event.defaultPrevented !== true) {
      closeDrawer();
    }
  });

  byId('confirm-ok').addEventListener('click', submitConfirm);
  byId('confirm-cancel').addEventListener('click', closeConfirm);
  byId('confirm').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.confirm !== null) {
      event.preventDefault();
      closeConfirm();
    }
  });
  byId('discard').addEventListener('change', renderConfirmButton);
  byId('as-is').addEventListener('change', renderConfirmButton);
  byId('keep-files').addEventListener('change', renderConfirmButton);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('beforeunload', (event) => {
    if (settingsUnsaved()) {
      event.preventDefault?.();
      event.returnValue = '';
    }
  });
  // Pause delivery polling while the tab is hidden.
  document.addEventListener('visibilitychange', onDeliveryVisibility);
  byId('refresh-button').addEventListener('click', () => {
    if (state.key !== null) {
      void settleUnknown(state.key);
    }
  });

  initSettings();
  initNewTicket();
  byId('worklog-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorklogSettings();
  });
  byId('ticket-files').addEventListener('change', onChosenFiles);
  byId('ticket-choose').addEventListener('click', () => byIdAs('ticket-files', 'input').click());
  byId('ticket-form').addEventListener('paste', onFormPaste);
  byId('ticket-form').addEventListener('dragover', onFormDrag);
  byId('ticket-form').addEventListener('dragleave', onFormDrag);
  byId('ticket-form').addEventListener('drop', onFormDrop);
  byId('ticket-images').addEventListener('click', (event) => {
    const target = closestOf(event.target, '[data-newimg]');
    if (target !== null && !isDisabled(target)) {
      removeNewImage(Number(target.dataset.newimg));
    }
  });
  document.addEventListener('paste', onPagePaste);
  document.addEventListener('dragover', onPageDrag);
  document.addEventListener('dragleave', onPageDrag);
  document.addEventListener('drop', onPageDrop);
  byId('task-restore').addEventListener('click', () => void restoreShownTask());
  byId('task-delete').addEventListener('click', deleteShownTask);
  byId('ticket-ok').addEventListener('click', () => void submitTicketConfirm());
  byId('ticket-cancel').addEventListener('click', closeTicketConfirm);
  byId('ticket-confirm').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeTicketConfirm();
    }
  });

  initHeader();
  initHealth();
  renderSetup();
  void refreshWorklog();
  // Skip the elapsed-time redraw while the board has focus so replacing cards won't steal focus.
  if (typeof setInterval === 'function') {
    setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void refreshWorkspaces();
      }
      if (!byId('board').contains(document.activeElement)) {
        renderBoard();
      }
    }, 60000);
  }
  load();
}

// Route first so a selected job can page through its log before opening its live stream.
function load(): void {
  route();
  if (ui.job === null) {
    openStream();
  }
  readFirstJobs();
}

// An intervening jobs event wins over the initial HTTP response.
function readFirstJobs(): void {
  const seen = state.jobsSeen;
  getText('api/jobs').then((text) => {
    if (seen !== state.jobsSeen) {
      return;
    }
    applyJobs(text);
    renderJobs();
    if (ui.pending) {
      route();
    }
  }, () => {
    if (state.jobsLoaded) {
      return;
    }
    noteLoadFailed(['jobs']);
    renderBoard();
    setTimeout(readFirstJobs, RECONNECT_MS);
  });
}

document.addEventListener('DOMContentLoaded', init);
