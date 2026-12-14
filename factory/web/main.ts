// main.js, the dashboard's last script (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/main.ts into dist/web/: the stream, the job selected, the page's start and its
// loading. A classic script, loaded in order with defer, sharing the page's globals with the
// others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// ---------- The stream ----------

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
  // A job's stream resumes at the next line to read: after the pages, after a reconnect.
  if (state.key !== null) {
    params.set('job', state.key);
    params.set('from', String(state.lastLine));
  }
  const key = state.key;
  const source = new EventSource(`api/stream?${params}`);
  state.source = source;
  // The pill (health.js) says when the stream is lost and when it answers again.
  source.addEventListener('open', healthStreamUp);
  // The health checks: the first event on connect, then one on every status change.
  source.addEventListener('health', (message: MessageEvent<string>) => onHealthEvent(message.data));
  // The coordinator's state changed (one event on every connect too, a reconnect's included): the
  // Home reads it to tell whether the coordinator is connected (home.js).
  source.addEventListener('coordinator', () => void readHomeCoordinator());
  source.addEventListener('jobs', (message: MessageEvent<string>) => {
    applyJobs(message.data);
    state.jobsSeen += 1;
    // A start whose board read failed is settled by this one.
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
    // A minute tick's read of api/workspaces that is out now is older than this (home.js).
    noteWorkspacesEvent();
    // The hand-over default and the morning digest's settings.
    state.wsSettings = { handoff_default: data.handoff_default ?? null, digest: data.digest ?? null };
    renderSetup();
    // The job page's last step: Landing or Merge request, by the workspace's auto_land.
    if (ui.job !== null) {
      renderHead();
    }
    // The Merge requests page's workspace select.
    renderMergeRequests();
    // The worklog's list (the server sends this event after every worklog change too): the tab,
    // the digest line, the Worklog page and its settings (worklog.js).
    void refreshWorklog();
  });
  source.addEventListener('tickets', (message: MessageEvent<string>) => {
    const data = payload<TicketsPayload>(message.data);
    state.tickets = data.tickets;
    state.loadFailed.delete('tickets');
    state.archived = Array.isArray(data.archived) ? data.archived : [];
    state.jobLandsAfter = Array.isArray(data.job_lands_after) ? data.job_lands_after : [];
    state.chains = Array.isArray(data.chains) ? data.chains : [];
    state.queue = data.queue !== null && typeof data.queue === 'object' ? data.queue : null;
    renderSetup();
    openAwaitedTicket();
    if (ui.job !== null) {
      renderHead();
    }
    // Stats' archived keys open the archived Task while the archive has it.
    renderStats();
    // Changed names the tickets the event is about; absent, it may be about any.
    refreshTicket(Array.isArray(data.changed) ? data.changed : null);
    if (ui.pending) {
      route();
    }
  });
  source.addEventListener('job', (message: MessageEvent<string>) => {
    if (key === state.key) {
      renderDetail(payload<JobDetail>(message.data));
      // The stream is back: try the read that failed, on its own or after a reconnect.
      if (key !== null && state.unresolved.get(key)?.failed === true) {
        void settleUnknown(key);
      }
    }
  });
  // The Stream's entries of one line, as a page gives them.
  source.addEventListener('entries', (message: MessageEvent<string>) => {
    const data = payload<StreamLine>(message.data);
    if (key === state.key && Number.isInteger(data.line)) {
      state.lastLine = Math.max(state.lastLine, data.line + 1);
      showEntries(data.entries);
    }
  });
  // A payload sf serve could not build ({ kind }): Home's title and the Board's hint say so until it
  // arrives (sf serve builds it again).
  source.addEventListener('dashboard-load-error', (message: MessageEvent<string>) => {
    const kind = fieldOf(payload<unknown>(message.data), 'kind');
    if (kind === 'jobs' || kind === 'workspaces' || kind === 'tickets') {
      noteLoadFailed([kind]);
      renderBoard();
    }
  });
  source.addEventListener('error', () => {
    // Reconnect ourselves after 3 s, resuming at the next line to read; the data still missing
    // says it could not be loaded until it arrives.
    source.close();
    if (state.source === source) {
      state.source = null;
      healthStreamDown();
      state.retry = setTimeout(openStream, RECONNECT_MS);
      if (loadLine() !== null) {
        noteLoadFailed();
        renderBoard();
      }
    }
  });
}

// A jobs payload, an api/jobs answer or a jobs event: the jobs, the landings (a new one reads
// Stats again, reports.js) and, at the first, the port (the worklog's command field may be editable,
// worklog.js).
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

// Follows one job: its detail, its Stream (read page by page, then live) and its controls.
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
  // The controls go off until this job's detail arrives; its draft and last outcome come back.
  closeConfirm();
  byIdAs('msg', 'textarea').value = state.drafts.get(key) ?? '';
  renderOutcome(state.outcomes.get(key) ?? null);
  byId('action-doubt').textContent = state.doubts.get(key) ?? '';
  renderComposer();
  void loadStream(key);
}

// ---------- What opens after Start (the job's Stream) and Create & plan (the conversation, the ticket's page) ----------

// The page of a ticket started from it moves to the job's Stream once the new job is on the board
// (the stream's jobs event may come before or after Start's answer); an earlier failed or aborted
// job of the ticket is not it.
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

// The tab of the ChatGPT conversation, with no way back to this page; submitTicket opens it in the
// click's own call, before any wait, since a browser blocks a tab opened later. Null: the browser
// blocked it; undefined: no tab, Claude Code plans in the terminal.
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

// Points the tab at the created ticket's conversation, read from its planned page once the images
// its first message names are uploaded; only the server's ChatGPT URL, else the tab closes. Returns
// the words the outcome ends with when no tab shows the conversation (with their leading space),
// else ''.
async function pointPlanningTab(tab: Window | null, key: string): Promise<string> {
  if (tab === null) {
    return ' The browser blocked the new tab: open the conversation on the ticket\'s page.';
  }
  let url: unknown = null;
  try {
    url = fieldOf(fieldOf(fieldOf(await getJson(`api/tickets/${jobPath(key)}/page`), 'ticket'), 'conversation'), 'url');
  } catch { // a failed read or a body that is not JSON: no link, the tab closes
  }
  if (typeof url === 'string' && url.startsWith(CHATGPT_PREFILL_URL)) {
    tab.location.href = url;
    return '';
  }
  tab.close();
  return ' Open the conversation on the ticket\'s page.';
}

// A New ticket submission past its checks: a ticket waiting for its page is dropped, and the
// submission's number makes it the latest; an earlier one still under way opens no page any more.
function newTicketSubmission(): number {
  state.openWhenListed = null;
  state.ticketSubmits += 1;
  return state.ticketSubmits;
}

// A ticket created with every image attached: the form's status clears and the drawer closes; for
// Create & plan (planned: its key) its page opens at once when the board lists it, else once the
// stream's tickets event does (openAwaitedTicket). Unless a newer submission has the form by now
// (Create & plan's read is a wait): then the form stays as that one left it, and nothing opens.
function finishTicketForm(submission: number, planned: string | null): void {
  if (submission !== state.ticketSubmits) {
    return;
  }
  setSetupStatus('ticket-status', null);
  closeDrawer();
  if (planned !== null && ticketByKey(planned) !== null) {
    openTicket(planned);
  } else {
    state.openWhenListed = planned;
  }
}

// The ticket waiting for its row, once listed: its page opens only when the user is still where
// the create left them (a main view, the home or the board, no drawer); else it is dropped.
function openAwaitedTicket(): void {
  const key = state.openWhenListed;
  if (key === null || ticketByKey(key) === null) {
    return;
  }
  state.openWhenListed = null;
  if ((ui.screen === 'board' || ui.screen === 'home') && state.drawer === null) {
    openTicket(key);
  }
}

// ---------- New ticket's Fill from the issue ----------

// The Jira estimate of a Fill, with the form's pair and generation it was read for.
interface FillEstimate {
  workspace: string;
  key: string;
  generation: number;
  issue: string;
  raw: number;
}

// The New ticket form's pair as last seen (its workspace and its trimmed key), its generation (one
// more on every change of the pair, a change back included) and the estimate of the last Fill.
const ticketFill: { workspace: string; key: string; generation: number; estimate: FillEstimate | null } = { workspace: '', key: '', generation: 0, estimate: null };
const FILL_STALE = 'The workspace or issue key changed. Fill from the issue again.';

// Reads the form's pair; a change advances the generation and drops the estimate.
function noteTicketPair(): void {
  const workspace = byIdAs('ticket-workspace', 'select').value;
  const key = byIdAs('ticket-key', 'input').value.trim();
  if (workspace !== ticketFill.workspace || key !== ticketFill.key) {
    ticketFill.workspace = workspace;
    ticketFill.key = key;
    ticketFill.generation += 1;
    ticketFill.estimate = null;
  }
}

// The estimate Create sends (setup.js submitTicket): only the issue and the raw value of the last
// Fill's, when it was read for this workspace and key in the form's current generation.
function fillEstimateFor(workspace: string, ticket: string): { issue: string; raw: number } | undefined {
  noteTicketPair();
  const estimate = ticketFill.estimate;
  return estimate !== null && estimate.workspace === workspace && estimate.key === ticket && estimate.generation === ticketFill.generation ? { issue: estimate.issue, raw: estimate.raw } : undefined;
}

// A created ticket used the estimate: none is left for the next one.
function dropFillEstimate(): void {
  ticketFill.estimate = null;
}

// Fill from the issue: the issue read of the typed key (POST api/tickets/<ws>/<key>/import,
// once at a time, never while a create runs). An empty title gets the issue's; the request gets
// the issue's text, after the words already typed with a blank line between. Only Create creates
// the ticket. A workflow workspace's answer has jira_points (null without an estimate): it fills
// nothing when the form's pair changed while it was read (FILL_STALE), else its estimate is the
// one Create sends, said after the status; a Fill drops the previous estimate when it starts. In a
// Jira workspace every answer, with or without jira_points, is checked so: the preview never shows
// an earlier pair's issue.
async function fillTicketFromIssue(): Promise<void> {
  const workspace = byIdAs('ticket-workspace', 'select').value;
  const key = byIdAs('ticket-key', 'input').value.trim();
  if (workspace === '' || key === '') {
    setSetupStatus('ticket-status', { level: 'error', text: 'Type the issue key first (such as ABC-123), then press Fill from the issue.' });
    return;
  }
  if (['ticket-fill', 'ticket', 'ticket-images'].some((what) => state.setupPending.has(what))) {
    return;
  }
  noteTicketPair();
  ticketFill.estimate = null;
  const generation = ticketFill.generation;
  // Whether the form's pair or generation is no longer the one this Fill read for.
  const stale = (): boolean => {
    noteTicketPair();
    return ticketFill.workspace !== workspace || ticketFill.key !== key || ticketFill.generation !== generation;
  };
  let estimate: FillEstimate | null = null;
  const result = await setupRequest('ticket-fill', `api/tickets/${jobPath(`${workspace}/${key}`)}/import`, {}, 'ticket-status', (data): Outcome => {
    const images = fieldOf(data, 'images');
    const count = Array.isArray(images) ? images.length : 0;
    const them = count === 1 ? 'it' : 'them';
    const note = count > 0 ? ` The issue has ${counted(count, 'image')} the factory cannot attach: the request lists ${them}; paste ${them} into this form or on the ticket's page.` : '';
    const text = `Filled from ${key}: read the title and the request, then create the ticket.${note}`;
    if (!isRecord(data) || (!Object.hasOwn(data, 'jira_points') && !ticketFormJira())) {
      return { level: 'ok', text };
    }
    if (stale()) {
      return { level: 'error', text: FILL_STALE };
    }
    const [issue, raw, points] = ['issue', 'raw', 'points'].map((name) => fieldOf(data.jira_points, name));
    if (typeof issue !== 'string' || typeof raw !== 'number') {
      return { level: 'ok', text };
    }
    estimate = { workspace, key, generation, issue, raw };
    return { level: 'ok', text: `${text} ${typeof points === 'number' ? `Jira estimate ${issue}: ${raw} → ${points} points.` : `Jira estimate ${issue}: ${raw} points. Split this ticket.`}` };
  });
  if (result === undefined) {
    return;
  }
  // A Jira workspace's Fill is a read-only preview: Create reads the issue again (planning-source.js).
  if (ticketFormJira()) {
    if (!stale()) {
      previewJiraFill(result);
    }
    return;
  }
  ticketFill.estimate = estimate;
  // The fields as they are now: words typed while the issue was read stay.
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
}

function init(): void {
  // Back and Forward of the browser, and a link to a job or ticket.
  window.addEventListener('hashchange', route);

  // The new parts (the top bar, the board, the cards, the routing, the keys, the toast): one
  // delegated listener each.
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
  document.addEventListener('pointerdown', onDividerDown);
  // The diff layout chosen before.
  const mode = store.get(DIFF_MODE_KEY);
  if (mode === 'side' || mode === 'uni') {
    ui.cx.mode = mode;
  }
  // A phone's turn or a resized window across 768 px redraws the diff in its layout.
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

  // The drawer.
  byId('drawer-close').addEventListener('click', closeDrawer);
  byId('scrim').addEventListener('click', closeDrawer);
  byId('drawer').addEventListener('keydown', (event) => {
    // An Escape that closed a confirmation inside stops there.
    if (event.key === 'Escape' && event.defaultPrevented !== true) {
      closeDrawer();
    }
  });

  // The job page: the composer's confirmation (its buttons go through the delegated listener) and
  // Refresh state of an unknown outcome; the browser's "leave the page?" over an unsaved MR text.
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
  // Without a job open nothing is unresolved: settleUnknown would find nothing.
  byId('refresh-button').addEventListener('click', () => {
    if (state.key !== null) {
      void settleUnknown(state.key);
    }
  });

  // Setup and the ticket actions.
  byId('workspace-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorkspace();
  });
  byId('ticket-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitTicket();
  });
  // Create & plan: the same create, then the planning conversation; Enter stays Create.
  byId('ticket-plan').addEventListener('click', () => void submitTicket(true));
  // Fill from the issue: the typed key's issue fills the title and the request; a change of the
  // form's workspace or key drops the estimate of an earlier Fill.
  byId('ticket-fill').addEventListener('click', () => void fillTicketFromIssue());
  byId('ticket-workspace').addEventListener('change', () => {
    noteTicketPair();
    renderTicketSource();
  });
  byId('ticket-key').addEventListener('input', noteTicketPair);
  // The Morning digest section: typed values stay until saved.
  byId('digest-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitDigestSettings();
  });
  for (const id of ['digest-at', 'digest-weekdays', 'digest-language']) {
    byId(id).addEventListener('input', () => (state.digestDirty = true));
    byId(id).addEventListener('change', () => (state.digestDirty = true));
  }
  // The Worklog section: the same, its values from the worklog's list (worklog.js).
  byId('worklog-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorklogSettings();
  });
  for (const id of ['worklog-on', 'worklog-command', 'worklog-hours']) {
    byId(id).addEventListener('input', () => (wl.settingsDirty = true));
    byId(id).addEventListener('change', () => (wl.settingsDirty = true));
  }
  // A ticket's images: New ticket's paste, drop and ×; the planned ticket page's paste and
  // drop.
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
  // The archived Task's Restore and Delete… in the drawer.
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

  // The top bar and its health dot.
  initHeader();
  initHealth();
  renderSetup();
  // The worklog's first read: the tab and the settings section show it once it answers.
  void refreshWorklog();
  // "Since when" on the cards moves on by itself, unless the focus is on the board (a redraw
  // would take it away); while the page is visible the workspaces are read again, so the Home
  // follows auto_land in the registry (home.js). The test stand-in has no interval.
  if (typeof setInterval === 'function') {
    setInterval(() => {
      // The Merge requests page's read age: its text only, whatever has the focus.
      if (ui.screen === 'merge-requests') {
        tickMergeRequestAge();
      }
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

// The page's start: the view of the hash and the stream at once (a job's page opens its own), beside
// the first read of api/jobs; each payload is drawn as it arrives.
function load(): void {
  route();
  if (ui.job === null) {
    openStream();
  }
  readFirstJobs();
}

// The first read of api/jobs: its answer counts unless a jobs event came while it ran (the event is
// newer); while the jobs are still missing, a failed read says so and is tried again after RECONNECT_MS.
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
