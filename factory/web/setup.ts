// setup.js, the dashboard's eighth script (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/setup.ts into dist/web/: the drawer of an archived ticket's Task, the setup's requests and
// the ticket actions, and the create of the New ticket page (its page itself: planning-source.js;
// the workspaces and the morning digest's settings: settings.js). A classic script, loaded in order
// with defer, sharing the page's globals with the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// The ticket Start or Delete asks about (openTicketConfirm): a ticket of the board or of the planned
// ticket page, or an archived one (the drawer's Delete…, archivedRow), which has no check and no base.
type ConfirmedTicket = (TicketEntry & { archivedRow?: false }) | (ArchivedRow & { archivedRow: true; check?: undefined; base?: undefined });
// What a ticket confirmation asks about.
type TicketConfirmAction = 'start' | 'delete' | 'planner-stop' | 'queue-remove' | 'archive';
// A ticket an action names: its workspace and key.
interface TicketKey {
  workspace: string;
  ticket: string;
}

// ---------- The drawer: an archived ticket's Task ----------

// The job opens as its page (#job), a planned ticket as its page (#ticket), New ticket as its page
// (#new-ticket), the workspaces in Settings (#settings); the drawer stays for an archived ticket's Task.
type DrawerKind = NonNullable<PageState['drawer']>;

function showDrawer(kind: DrawerKind, kicker: string, title: string): void {
  state.drawer = kind;
  byId('task-panel').hidden = false;
  byId('drawer-kicker').textContent = kicker;
  byId('drawer-title').textContent = title;
  byId('drawer').hidden = false;
  byId('scrim').hidden = false;
  byId('drawer-close').focus();
}

function hideDrawer(): void {
  state.drawer = null;
  state.task = null;
  byId('drawer').hidden = true;
  byId('scrim').hidden = true;
}

// The drawer's ✕, its scrim and Escape.
function closeDrawer(): void {
  if (state.drawer === null) {
    return;
  }
  hideDrawer();
  renderBoard();
}

// The job page closes: no job is followed any more; drafts and outcomes stay with their jobs.
function leaveJob(): void {
  closeConfirm();
  state.key = null;
  state.detail = null;
  state.wantConfirm = null;
  state.wantFocus = null;
  state.streamLoad = null;
  openStream();
}

function openWantedConfirm(): void {
  const wanted = state.wantConfirm;
  if (wanted === null || state.detail === null || keyOf(state.detail.job) !== wanted.key) {
    return;
  }
  state.wantConfirm = null;
  openConfirm(wanted.action);
}

// An archived ticket's Task text in the drawer, as text: headings bold by a line rule, never HTML
// from the file; above it Restore and Delete… (its confirmation). A planned ticket opens as its page.
async function openTask(row: ArchivedRow): Promise<void> {
  const key = `${row.workspace}/${row.ticket}`;
  const task = { key, row };
  showDrawer('task', `${row.workspace} · .software-factory/archive/${row.ticket}.md`, `${row.ticket} · ${row.title}`);
  state.task = task;
  renderTaskActions();
  byId('task-body').replaceChildren(document.createTextNode('Loading the Task file…'));
  let text: string;
  try {
    text = await getText(`api/tickets/${jobPath(key)}/task?archived=1`);
  } catch (error) {
    text = `Could not load the Task file: ${errorMessage(error)}`;
  }
  if (state.task === task) {
    byId('task-body').replaceChildren(...renderReport(text));
  }
}

// The archived Task's Restore and Delete… in the drawer: shown while it shows an archived Task, off
// while a request for the ticket is out or a confirmation is open.
function renderTaskActions(): void {
  const task = state.drawer === 'task' ? state.task : null;
  byId('task-actions').hidden = task === null;
  if (task === null) {
    return;
  }
  const busy = state.setupPending.has(`ticket:${task.key}`) || state.ticketConfirm !== null;
  byIdAs('task-restore', 'button').disabled = busy;
  byIdAs('task-delete', 'button').disabled = busy;
}

// Restore of the archived Task shown: one request (ticketAction), the drawer closes once it is back.
async function restoreShownTask(): Promise<void> {
  const task = state.task;
  if (task === null) {
    return;
  }
  const done = await ticketAction('restore', task.row);
  if (done && state.task === task) {
    closeDrawer();
  }
}

// Delete… of the archived Task shown: the existing confirmation (openTicketConfirm).
function deleteShownTask(): void {
  const task = state.task;
  if (task !== null) {
    openTicketConfirm('delete', { ...task.row, archivedRow: true });
  }
}

// A landed or archived row's click on the board: the archived Task of that key, from the archive
// list or the search's answer; nothing when neither has it.
function openArchivedTask(key: string): void {
  const row = state.archived.find((entry) => keyOf(entry) === key) ?? state.found?.data.archived.find((entry) => keyOf(entry) === key);
  if (row !== undefined) {
    void openTask(row);
  }
}

// ---------- Setup: workspaces (settings.js), new ticket, ticket actions ----------

function renderSetup(): void {
  renderWorkspaces();
  renderTaskActions();
  renderBoard();
  renderTicket();
}

// A status line of a form in the drawer, or the board's message ('toast').
function setSetupStatus(id: string, outcome: Outcome | null): void {
  if (id === 'toast') {
    toast(outcome);
    return;
  }
  const node = byId(id);
  node.className = outcome === null ? 'status' : `status ${outcome.level}`;
  node.textContent = outcome === null ? '' : outcome.text;
}

// One request for one form or ticket; the page sends nothing twice.
async function setupRequest(what: string, path: string, body: unknown, statusId: string, describe: (result: unknown) => Outcome): Promise<unknown> {
  if (state.setupPending.has(what)) {
    return undefined;
  }
  state.setupPending.add(what);
  setSetupStatus(statusId, { level: 'pending', text: 'Sending…' });
  renderSetup();
  let result: unknown;
  let outcome: Outcome;
  try {
    result = await post(path, body);
    outcome = describe(result);
  } catch (error) {
    outcome = error instanceof ActionError
      ? { level: 'error', text: `${error.code}: ${error.message}` }
      : { level: 'error', text: `The request failed (${errorMessage(error)}); it may have taken effect. The board refreshes on the next change; reload the page to see the current state.` };
  }
  state.setupPending.delete(what);
  setSetupStatus(statusId, outcome);
  renderSetup();
  return outcome.level === 'ok' ? result : undefined;
}

// New ticket's Create and plan (plan) and Create only, in a workspace planners plan: the page's
// checks first (ntInput focuses the first invalid field; nothing is sent), then the create with the
// images (createWithImages). Create and plan opens the ChatGPT tab in the click's own call, before
// any wait (a browser blocks a tab opened later; every failure closes it), and points it at the
// conversation once the images are up; with Claude it starts the ticket's planner session
// (planner.js), as Create only does too when the create's answer says auto_planner. The Jira estimate
// of the last Fill of this workspace and issue (main.js) goes with it: kept on a failure, gone once
// created.
async function submitTicket(plan = false): Promise<void> {
  if (ntBusy()) {
    return;
  }
  if (ntJiraPlan()) {
    await submitJiraPlan();
    return;
  }
  const input = ntInput();
  if (input === null) {
    return;
  }
  const submission = newTicketSubmission();
  const tab = plan ? openPlanningTab() : undefined;
  const owner = byIdAs('owner-claude', 'input').checked ? 'claude_code' : 'chatgpt';
  const estimate = fillEstimateFor(input.workspace, input.ticket);
  const body = { workspace: input.workspace, ticket: input.ticket, title: input.title, request: input.request, owner, planning_source: 'planner', ...(estimate !== undefined ? { jira_points: estimate } : {}) };
  const done = await createWithImages(submission, body, input.source);
  if (done === undefined) {
    tab?.close();
    return;
  }
  dropFillEstimate();
  const planned = plan || (owner === 'claude_code' && fieldOf(done.result, 'auto_planner') === true);
  const note = tab === undefined ? '' : await pointPlanningTab(tab, done.key);
  if (planned && owner === 'claude_code') {
    void tkPlannerStart(done.key);
  }
  const created = `Ticket created: ${fieldOf(done.result, 'path')} in ${fieldOf(done.result, 'workspace') ?? input.workspace} (base ${fieldOf(done.result, 'base')}).${planned ? '' : ' Plan it from its page.'}`;
  finishCreate(submission, done, created, note, planned);
}

// What a create left: its answer, the ticket's key and its images' outcome.
interface CreatedDraft {
  result: unknown;
  key: string;
  count: number;
  failed: string[];
}

// The create of a New ticket submission and its images: it waits for the images still being read
// (newImagesSettled: one refused stops it), then sends the images of that moment with it (one
// pasted while it is created stays for the next ticket). A refusal keeps the draft and says it under
// the field it is about (ntRefusal, source: the key's field). Created: the workspace is the form's
// next default, the fields still as sent clear (one edited meanwhile stays: ntClearSent), the card is highlighted, and the images go up one by one; one that
// fails leaves the ticket created. A draft discarded while it was created or while its images went
// up gets undefined either way: a refusal is not shown, and a created ticket only gets a toast
// (createdBeforeDiscard: no further images, no status, tab, planner, check or page).
async function createWithImages(submission: number, body: Readonly<Record<string, unknown>> & { workspace: string; ticket: string }, source: string): Promise<CreatedDraft | undefined> {
  // Pending from the call itself, before any wait: a second action meanwhile sends nothing (ntBusy).
  state.setupPending.add('ticket');
  const sent = ntSent();
  if (await newImagesSettled() || submission !== state.ticketSubmits) {
    state.setupPending.delete('ticket');
    renderSetup();
    return undefined;
  }
  const sending = snapshotNewImages();
  setSetupStatus('ticket-status', { level: 'pending', text: 'Creating the ticket…' });
  renderSetup();
  let result: unknown;
  try {
    result = await post('api/tickets', body);
  } catch (error) {
    state.setupPending.delete('ticket');
    releaseNewImages();
    // A refusal of a discarded draft says nothing on the form that replaced it.
    if (submission === state.ticketSubmits) {
      ntRefusal(error, source);
    }
    renderSetup();
    return undefined;
  }
  state.setupPending.delete('ticket');
  if (submission !== state.ticketSubmits) {
    // Discarded while it was created (no newer submission can start meanwhile: ntBusy): the
    // ticket exists, but its images stay off and nothing opens or starts; the toast says so.
    releaseNewImages();
    createdBeforeDiscard(result, body.workspace, null);
    renderSetup();
    return undefined;
  }
  store.set(TICKET_WORKSPACE_KEY, body.workspace);
  ntClearSent(sent);
  const key = `${fieldOf(result, 'workspace') ?? body.workspace}/${fieldOf(result, 'ticket') ?? body.ticket}`;
  state.highlight = key;
  state.highlightShown = false;
  let uploaded: { count: number; failed: string[] } = { count: 0, failed: [] };
  if (sending.length > 0) {
    state.setupPending.add('ticket-images');
    setSetupStatus('ticket-status', { level: 'pending', text: `Ticket created; attaching ${counted(sending.length, 'image')}…` });
    renderSetup();
    uploaded = await uploadNewImages(key, sending);
    state.setupPending.delete('ticket-images');
  }
  releaseNewImages();
  if (submission !== state.ticketSubmits) { // discarded while its images went up
    createdBeforeDiscard(result, body.workspace, uploaded);
    renderSetup();
    return undefined;
  }
  setSetupStatus('ticket-status', null);
  renderSetup();
  return { result, key, ...uploaded };
}

// Archive, restore or delete one ticket; one request per ticket at a time, the outcome in the
// board's status line; true once the server did it.
async function ticketAction(action: 'archive' | 'restore' | 'delete', row: TicketKey): Promise<boolean> {
  const key = `${row.workspace}/${row.ticket}`;
  const id = `ticket:${key}`;
  if (state.setupPending.has(id)) {
    return false;
  }
  const deletedOf = (data: unknown): string => {
    const deleted = fieldOf(data, 'deleted');
    return Array.isArray(deleted) ? deleted.join(', ') : '';
  };
  const texts: Readonly<Record<typeof action, (data: unknown) => string>> = {
    archive: (data) => `Archived ${key}: ${fieldOf(data, 'path')}.${fieldOf(data, 'jobArchived') ? ' Its finished job left the board.' : ''}`,
    restore: (data) => `Restored ${key}: ${fieldOf(data, 'path')}.`,
    delete: (data) => `Deleted ${key}: ${deletedOf(data)}.${fieldOf(data, 'jobArchived') ? ' Its finished job left the board.' : ''}`,
  };
  return (await setupRequest(id, `api/tickets/${jobPath(key)}/${action}`, {}, 'toast', (data) => ({ level: 'ok', text: texts[action](data ?? {}) }))) !== undefined;
}

// Start, Delete, Remove from queue, Archive (the ticket page's) and End (a ticket's planner session)
// ask first: Start names the Task, the workspace and the base branch, with the Task check's note;
// Delete cannot be undone; Remove from queue names the Task; Archive says the board's search still
// finds it; End stops Claude Code even in the middle of an answer. extra: what the caller adds to
// Start's text (what it waits for, the queued tickets it passes). The focus goes to Cancel, which sends nothing.
function openTicketConfirm(action: TicketConfirmAction, row: ConfirmedTicket, extra = ''): void {
  const key = `${row.workspace}/${row.ticket}`;
  if (state.ticketConfirm !== null) {
    return;
  }
  state.ticketConfirm = { action, key, row };
  // The Task check only advises: its note is part of Start's text, Start stays on.
  const note = typeof row.check?.start_note === 'string' ? ` Task check: ${row.check.start_note}.` : '';
  // Each confirmation's title, text, confirming button and its look.
  const asks: Readonly<Record<TicketConfirmAction, readonly [string, string, string, string]>> = {
    start: [`Start ${row.ticket} in ${row.workspace}?`, `Starts a job on the Task “${row.title}” (.software-factory/${row.ticket}.md) of workspace ${row.workspace}: a new branch from ${row.base} in its own worktree, where the Implementer runs iteration 1. Claude reviews it, the Codex gate checks it, and the branch comes back to you to approve.${note}${extra}`, 'Start the job', 'btn btn-primary'],
    'queue-remove': [`Remove ${row.ticket} from the queue?`, `The Task “${row.title}” of workspace ${row.workspace} leaves the run queue: the factory does not start it by itself. Its Task file stays; Add to queue puts it back at the end.`, 'Remove from queue', 'btn btn-danger'],
    archive: [`Archive ${row.ticket}?`, 'The Task moves to the archive. Board search can still find it.', 'Archive', 'btn btn-primary'],
    'planner-stop': [`End the planner of ${row.ticket}?`, `Ends the Claude Code session that plans ${row.ticket} in the planning copy of ${row.workspace}, even in the middle of an answer. What it already wrote, such as the Task file, stays; Plan then begins a new session.`, 'End the session', 'btn btn-danger'],
    delete: [`Delete ${key}?`, `Deletes .software-factory/${row.ticket}.md and its MR text${row.archivedRow ? ' from the archive' : ''}. Cannot be undone; Archive keeps the file instead. A finished job of the ticket leaves the board (its history stays in the state directory).`, 'Delete the ticket', 'btn btn-danger'],
  };
  const [title, text, ok, look] = asks[action];
  byId('ticket-confirm-title').textContent = title;
  byId('ticket-confirm-text').textContent = text;
  byId('ticket-ok').textContent = ok;
  byId('ticket-ok').className = look;
  byId('ticket-confirm').hidden = false;
  renderBoard();
  renderTaskActions();
  renderTicket();
  byId('ticket-cancel').focus();
}

function closeTicketConfirm(): void {
  state.ticketConfirm = null;
  byId('ticket-confirm').hidden = true;
  renderBoard();
  renderTaskActions();
  renderTicket();
}

async function submitTicketConfirm(): Promise<void> {
  const confirm = state.ticketConfirm;
  if (confirm === null) {
    return;
  }
  closeTicketConfirm();
  if (confirm.action === 'start') {
    await startTicket(confirm.row);
  } else if (confirm.action === 'planner-stop') {
    await tkPlannerStop(confirm.key);
  } else if (confirm.action === 'queue-remove') {
    removeFromQueue(confirm.row);
  } else {
    const done = await ticketAction(confirm.action, confirm.row);
    // The archived Task deleted from its drawer: the drawer closes.
    if (done && confirm.action === 'delete' && state.task?.key === confirm.key) {
      closeDrawer();
    }
  }
}

// The confirmed Remove from queue: one POST api/queue/remove with the workspace and the ticket;
// nothing, said in the toast, when the queue went or the ticket left it while the confirmation was open.
function removeFromQueue(row: TicketKey): void {
  const key = `${row.workspace}/${row.ticket}`;
  const fresh = ticketByKey(key);
  if (state.queue === null || fresh === null || !isQueued(fresh)) {
    toast({ level: 'info', text: `${key} is not in the queue any more.` });
    return;
  }
  void setupRequest(`queue:${key}`, 'api/queue/remove', { workspace: row.workspace, ticket: row.ticket }, 'toast', () => ({ level: 'ok', text: `${key} is out of the queue.` }));
}

// One start per confirmation, never re-sent. A refusal is shown as it comes; an answer that does
// not settle the outcome holds Start for the ticket until the board is read again.
async function startTicket(row: TicketKey): Promise<void> {
  const key = `${row.workspace}/${row.ticket}`;
  const id = `ticket:${key}`;
  if (state.setupPending.has(id) || state.startHolds.has(key)) {
    return;
  }
  state.setupPending.add(id);
  setSetupStatus('toast', { level: 'pending', text: `Starting ${key}: creating the branch and its worktree…` });
  renderBoard();
  renderTicket();
  let outcome: Outcome | undefined;
  let unknown: string | undefined;
  // Started from its planned ticket page: the page goes to the new job's Stream, whether
  // the stream brings the job before or after this answer.
  if (ui.screen === 'ticket' && ui.ticket === key) {
    state.goAfterStart = key;
  }
  try {
    const result = await post(`api/tickets/${jobPath(key)}/start`, {});
    outcome = { level: 'ok', text: `Started ${key}: branch ${fieldOf(result, 'branch')}, ${fieldOf(result, 'state')}. The Implementer runs iteration 1.` };
  } catch (error) {
    if (error instanceof ActionError) {
      outcome = { level: 'error', text: `${error.code}: ${error.message}` };
    } else {
      unknown = errorMessage(error);
    }
  }
  state.setupPending.delete(id);
  if (outcome?.level !== 'ok' && state.goAfterStart === key) {
    state.goAfterStart = null;
  }
  if (unknown !== undefined) {
    await holdStart(key, unknown);
    return;
  }
  // Set by now: the request answered, or was refused.
  setSetupStatus('toast', outcome ?? null);
  renderBoard();
  renderTicket();
  goToStarted();
}

// The start may have created the job: Start stays off for the ticket until api/jobs is read
// after this moment (or, when that read fails, until the stream's next jobs event); the page
// sends nothing by itself.
async function holdStart(key: string, reason: string): Promise<void> {
  const hold = { reason, failed: false };
  state.startHolds.set(key, hold);
  const lead = `The start of ${key} failed (${reason}). Its outcome is unknown: the job may have started`;
  setSetupStatus('toast', { level: 'error', text: `${lead}; the board is being read again.` });
  renderBoard();
  let jobs: JobRow[];
  try {
    jobs = jobsOf(await withinTime(getText('api/jobs')));
  } catch (error) {
    if (state.startHolds.get(key) === hold) {
      hold.failed = true;
      setSetupStatus('toast', { level: 'error', text: `${lead}, and the board could not be read (${errorMessage(error)}). Start stays off for ${key} until the page reconnects; check the board before starting again.` });
    }
    return;
  }
  if (state.startHolds.get(key) !== hold) {
    return;
  }
  state.startHolds.delete(key);
  state.jobs = jobs;
  setSetupStatus('toast', { level: 'error', text: `${lead}. The board is current: check it before starting again.` });
  renderBoard();
}
