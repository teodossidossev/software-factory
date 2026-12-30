// setup.js, handles ticket actions, ticket creation, and the archived Task drawer.
// A ticket can be created even if its image uploads fail.
'use strict';

// Only the question about deleting is asked of an archived Task.
type ConfirmedTicket = TicketEntry | (ArchivedRow & { check?: undefined; base?: undefined });
type TicketConfirmAction = 'start' | 'delete' | 'planner-stop' | 'queue-remove' | 'archive';
interface TicketKey {
  workspace: string;
  ticket: string;
}

// Archived Task drawer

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

function closeDrawer(): void {
  if (state.drawer === null) {
    return;
  }
  hideDrawer();
  renderBoard();
}

// Reopen the event stream without the selected job. Drafts and outcomes belong to the job key.
function leaveJob(): void {
  closeConfirm();
  leaveStepFiles();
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

// Render the archived Task as text so its contents cannot add HTML to the dashboard.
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

// Close the drawer only if it still shows the restored Task.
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

function deleteShownTask(): void {
  const task = state.task;
  if (task !== null) {
    openTicketConfirm('delete', task.row);
  }
}

function openArchivedTask(key: string): void {
  const row = state.archived.find((entry) => keyOf(entry) === key) ?? state.found?.data.archived.find((entry) => keyOf(entry) === key);
  if (row !== undefined) {
    void openTask(row);
  }
}

// Requests and ticket actions

function renderSetup(): void {
  renderWorkspaces();
  renderTaskActions();
  renderBoard();
  renderTicket();
}

function setSetupStatus(id: string, outcome: Outcome | null): void {
  if (id === 'toast') {
    toast(outcome);
    return;
  }
  const node = byId(id);
  node.className = outcome === null ? 'status' : `status ${outcome.level}`;
  node.textContent = outcome === null ? '' : outcome.text;
}

const requestFailure = (error: unknown): string => (error instanceof ActionError ? `${error.code}: ${error.message}`
  : `The request failed (${errorMessage(error)}); it may have taken effect. The board refreshes on the next change; reload the page to see the current state.`);

// Return the result for an OK outcome, or undefined for a pending duplicate or any other outcome.
async function setupRequest(what: string, path: string, body: unknown, statusId: string, describe: (result: unknown) => Outcome): Promise<unknown> {
  return await setupRequestSaying(requestFailure, what, path, body, statusId, describe);
}

// As setupRequest, with the caller's own words for a request that fails.
async function setupRequestSaying(failure: (error: unknown) => string, what: string, path: string, body: unknown, statusId: string, describe: (result: unknown) => Outcome): Promise<unknown> {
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
    outcome = { level: 'error', text: failure(error) };
  }
  state.setupPending.delete(what);
  setSetupStatus(statusId, outcome);
  renderSetup();
  return outcome.level === 'ok' ? result : undefined;
}

// Open the ChatGPT tab before waiting so the browser allows it.
// Fetch the prefill URL after uploads so its first message can name the attached images.
// Use the Jira estimate only for the matching workspace and issue.
async function submitTicket(plan = false): Promise<void> {
  if (ntBusy() || !ntCanCreate()) {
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
  if (input.outcome !== undefined) {
    await submitCompleteTicket(submission, { ...input, outcome: input.outcome });
    return;
  }
  const tab = plan ? openPlanningTab() : undefined;
  const owner = byIdAs('owner-claude', 'input').checked ? 'claude_code' : 'chatgpt';
  const estimate = fillEstimateFor(input.workspace, input.ticket);
  const body = { workspace: input.workspace, ticket: input.ticket, title: input.title, request: input.request, owner, planning_source: 'planner', ...(estimate !== undefined ? { jira_points: estimate } : {}), ...ntWorkflowBody() };
  const done = await createWithImages(submission, body, input.source);
  if (done === undefined) {
    tab?.close();
    return;
  }
  dropFillEstimate();
  const planned = plan || (owner === 'claude_code' && fieldOf(done.result, 'auto_planner') === true);
  const note = tab === undefined ? '' : await pointPlanningTab(tab, done.key);
  if (planned && owner === 'claude_code') {
    void tkPlannerStart(done.key).then(() => {
      // The planner's own message takes the place of the one about the ticket, so it says the reason too.
      if (done.unmarked !== '') {
        toast({ level: 'warn', text: `${byId('toast-text').textContent}${done.unmarked}` });
      }
    });
  }
  const created = `Ticket created: ${fieldOf(done.result, 'path')} in ${fieldOf(done.result, 'workspace') ?? input.workspace} (base ${fieldOf(done.result, 'base')}).${planned ? '' : ' Plan it from its page.'}`;
  finishCreate(submission, done, created, note, planned);
}

// The mark of a draft in a Task without an Implementer whose screenshots are on their way.
// Match OLD_DRAFT_MARKER and completeTaskContent in src/task-file.ts.
const NT_DRAFT_LINE = '## Status: draft';
const NT_DRAFT_NOTE = ` Add what is missing on its page, then delete the line “${NT_DRAFT_LINE}” there.`;

async function submitCompleteTicket(submission: number, input: { workspace: string; ticket: string; title: string; request: string; outcome: string; source: string }): Promise<void> {
  const { workspace, ticket, title, request, outcome, source } = input;
  const done = await createWithImages(submission, { workspace, ticket, title, request, outcome, ...ntWorkflowBody() }, source);
  if (done === undefined) return;

  const path = `api/tickets/${jobPath(done.key)}`;
  nt.started = done.key;
  state.setupPending.add('ticket-start');
  renderSetup();
  // A newer draft, another page and a question about leaving that stands stay where they are.
  const alone = (): boolean => nt.submission === submission && ui.screen === 'new-ticket' && !ntHolds();
  let action = 'save screenshot links';
  let draft = done.attached.length + done.failed.length > 0;
  try {
    if (done.attached.length > 0) {
      const plan = fieldOf(done.result, 'plan');
      const text = fieldOf(plan, 'text');
      const sha256 = fieldOf(plan, 'sha256');
      if (typeof text !== 'string' || typeof sha256 !== 'string') throw new ActionError('plan_unreadable', 'The saved plan could not be read.');
      const links = done.attached.map((file) => `![Screenshot ${file}](${ticket}/${file})`).join('\n');
      // The save that names all of them makes the Task complete.
      const heading = done.failed.length === 0 ? `\n${NT_DRAFT_LINE}\n\n## Goal\n\n` : '\n## Goal\n\n';
      await post(`${path}/task`, { content: text.replace(heading, `\n## Goal\n\n${links}\n\n`), sha256 });
    }
    if (done.failed.length > 0) {
      action = 'attach screenshots';
      throw new ActionError('attachments_refused', done.failed.join(', '));
    }
    draft = false;
    action = 'add it to the queue';
    // The factory can queue and even run a complete Task by itself before this request, and it runs once.
    await post('api/queue/add', { workspace, ticket, first: true }).catch((error: unknown) => {
      if (!(error instanceof ActionError) || !['already_queued', 'job_exists'].includes(error.code)) throw error;
    });
  } catch (error) {
    // Without an answer the request may have done its work, so nothing is said about a draft.
    const failed = !(error instanceof ActionError) ? `Saved ${ticket}. The request failed (${errorMessage(error)}); it may have taken effect. Its page shows the current state.`
      : draft ? `Saved ${ticket} as a draft. Could not ${action}. ${error.message}${NT_DRAFT_NOTE}`
        : `Saved ${ticket}. Could not ${action}. ${error.message}`;
    toast({ level: 'error', text: `${failed}${done.unmarked}` });
    if (alone()) {
      finishTicketForm(submission, done.key);
    }
    return;
  } finally {
    state.setupPending.delete('ticket-start');
    renderSetup();
  }
  if (done.unmarked !== '') {
    toast({ level: 'warn', text: done.unmarked.trim() });
  }
  if (alone()) {
    showMain('board');
  }
}

interface CreatedDraft {
  result: unknown;
  key: string;
  // Why the ticket's proposal is not answered, as the end of a message. Empty when nothing is to say.
  unmarked: string;
  count: number;
  failed: string[];
  attached: string[];
}

// Wait for pending image reads. An image refused while waiting cancels this attempt.
// Snapshot images before creating the ticket so later pastes belong to the next draft.
// A discarded submission returns undefined even if the server created the ticket.
async function createWithImages(submission: number, body: Readonly<Record<string, unknown>> & { workspace: string; ticket: string }, source: string): Promise<CreatedDraft | undefined> {
  // Mark the submission pending before the first wait to prevent a duplicate create.
  state.setupPending.add('ticket');
  nt.submission = submission;
  // The proposal of this draft. The form can hold another one's by the time the answer comes.
  const { proposal } = nt;
  const sent = ntSent();
  if (await newImagesSettled() || submission !== state.ticketSubmits) {
    state.setupPending.delete('ticket');
    renderSetup();
    return undefined;
  }
  const sending = snapshotNewImages();
  const draft = body.outcome !== undefined && sending.length > 0;
  setSetupStatus('ticket-status', { level: 'pending', text: 'Creating the ticket…' });
  renderSetup();
  const create = (): Promise<unknown> => post('api/tickets', { ...body, ...(draft ? { draft } : {}), ...(proposal === null ? {} : { proposal }) });
  let result: unknown;
  try {
    result = await (proposal === null ? create() : wtAnswering(proposal, create));
  } catch (error) {
    state.setupPending.delete('ticket');
    releaseNewImages();
    // Report a refusal on the draft that sent the request, or in a toast when its form was emptied and
    // left meanwhile. A discarded draft reports none.
    if (nt.submission === submission) {
      ntRefusal(error, body.workspace, source);
    } else if (submission === state.ticketSubmits) {
      const ticket = `${body.workspace}/${body.ticket}`;
      setSetupStatus('ticket-status', null);
      toast({ level: 'error', text: error instanceof ActionError ? `${ticket} was not created. ${error.code}: ${error.message}`
        : `The request to create ${ticket} failed (${errorMessage(error)}); it may have taken effect. The board refreshes on the next change; reload the page to see the current state.` });
    }
    renderSetup();
    return undefined;
  }
  state.setupPending.delete('ticket');
  const refused = fieldOf(result, 'proposal_error');
  const unmarked = typeof refused === 'string' ? ` The proposal could not be marked: ${refused}` : '';
  if (submission !== state.ticketSubmits) {
    // The server completed the create. Report it and skip uploads for the discarded draft.
    releaseNewImages();
    createdBeforeDiscard(result, body.workspace, null, draft ? NT_DRAFT_NOTE : '', unmarked);
    renderSetup();
    return undefined;
  }
  store.set(TICKET_WORKSPACE_KEY, body.workspace);
  // The form can have been emptied, left and filled again meanwhile, also with the same words.
  if (nt.submission === submission) {
    nt.proposal = null;
    ntClearSent(sent);
  }
  const key = `${fieldOf(result, 'workspace') ?? body.workspace}/${fieldOf(result, 'ticket') ?? body.ticket}`;
  state.highlight = key;
  state.highlightShown = false;
  let uploaded: Pick<CreatedDraft, 'count' | 'failed' | 'attached'> = { count: 0, failed: [], attached: [] };
  if (sending.length > 0) {
    state.setupPending.add('ticket-images');
    setSetupStatus('ticket-status', { level: 'pending', text: `Ticket created; attaching ${counted(sending.length, 'image')}…` });
    renderSetup();
    uploaded = await uploadNewImages(key, sending);
    state.setupPending.delete('ticket-images');
  }
  releaseNewImages();
  if (submission !== state.ticketSubmits) {
    createdBeforeDiscard(result, body.workspace, uploaded, draft ? NT_DRAFT_NOTE : '', unmarked);
    renderSetup();
    return undefined;
  }
  setSetupStatus('ticket-status', null);
  renderSetup();
  return { result, key, unmarked, ...uploaded };
}

// Match ISSUE_KEY_PATTERN in src/issue-import.ts.
const NT_ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,10}$/;

// Send empty title and request fields because the server reads the Jira issue afresh.
async function submitJiraPlan(): Promise<void> {
  if (ntBusy() || !ntCanCreate() || !ntJiraPlan()) {
    return;
  }
  const workspace = byIdAs('ticket-workspace', 'select').value;
  const issue = ntValue('ticket-issue');
  const problem = workspace === '' || issue === '' ? 'Add the Jira issue: it is the plan, such as ABC-123.'
    : !NT_ISSUE_KEY.test(issue) ? 'A Jira issue is its project\'s capital letters, a "-" and its number, such as ABC-123.' : null;
  if (problem !== null) {
    ntFieldError('ticket-issue', problem);
    setSetupStatus('ticket-status', { level: 'error', text: problem });
    byId('ticket-issue').focus();
    return;
  }
  ntFieldError('ticket-issue', null);
  const submission = newTicketSubmission();
  const done = await createWithImages(submission, { workspace, ticket: issue, title: '', request: '', planning_source: 'jira', ...ntWorkflowBody() }, 'ticket-issue');
  if (done === undefined) {
    return;
  }
  let check: string;
  try {
    await post(`api/tickets/${jobPath(done.key)}/check`, {});
    check = ' Its check has started.';
  } catch (error) {
    check = error instanceof ActionError && error.code === 'check_running' ? ' Its check is already running.' : ` Its check did not start (${refusalText(error)}): start it on its page.`;
  }
  finishCreate(submission, done, `Saved ${fieldOf(done.result, 'path')} in ${fieldOf(done.result, 'workspace') ?? workspace} (base ${fieldOf(done.result, 'base')}) from the Jira issue.${check}`, '', true);
}

// Null means the discard was seen before image uploads started.
function createdBeforeDiscard(result: unknown, workspace: string, images: { count: number; failed: string[] } | null, note: string, unmarked: string): void {
  const failed = images?.failed ?? [];
  const sent = images === null || images.count === 0 ? 'No image was attached' : `${counted(images.count - failed.length, 'image')} attached${failed.length > 0 ? ` (not attached: ${failed.join('; ')})` : ''}`;
  toast({ level: failed.length > 0 ? 'error' : unmarked !== '' ? 'warn' : 'ok', text: `Ticket created before the discard: ${fieldOf(result, 'path')} in ${fieldOf(result, 'workspace') ?? workspace}. ${sent} and nothing was started: open it from the board.${note}${unmarked}` });
}

// An image upload failure keeps the form open so the user can see what failed.
// Report it in a toast if the form does not belong to this submission any more.
function finishCreate(submission: number, done: CreatedDraft, created: string, note: string, planned: boolean): void {
  if (done.failed.length > 0) {
    setSetupStatus(nt.submission === submission ? 'ticket-status' : 'toast', { level: 'error', text: `${created} Not attached: ${done.failed.join('; ')}. Add ${done.failed.length === 1 ? 'it' : 'them'} on the ticket's page: paste or drop on its Screenshots card.${note}${done.unmarked}` });
    renderBoard();
    return;
  }
  toast({ level: done.unmarked !== '' ? 'warn' : 'ok', text: `${created}${done.count > 0 ? ` ${counted(done.count, 'image')} attached.` : ''}${note}${done.unmarked}` });
  if (nt.submission === submission) {
    finishTicketForm(submission, planned ? done.key : null);
  }
}

// Return true when the server confirms the action.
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

// The page of a plan calls the document the plan. The Board and the archive keep their words.
function openTicketConfirm(action: TicketConfirmAction, row: ConfirmedTicket, extra = '', onPlan = false): void {
  const key = `${row.workspace}/${row.ticket}`;
  if (state.ticketConfirm !== null) {
    return;
  }
  state.ticketConfirm = { action, key, row };
  // The check note advises. The server enforces plan approval separately.
  const note = typeof row.check?.start_note === 'string' ? ` ${onPlan ? 'Plan' : 'Task'} check: ${row.check.start_note}.` : '';
  const named = onPlan ? `plan “${row.title}”` : `Task “${row.title}”`;
  const asks: Readonly<Record<TicketConfirmAction, readonly [string, string, string, string]>> = {
    start: [`Start ${row.ticket} in ${row.workspace}?`, `Starts a job on the ${named}${onPlan ? '' : ` (.software-factory/${row.ticket}.md)`} of workspace ${row.workspace}: a new branch from ${row.base} in its own worktree, where the Implementer runs iteration 1. Claude reviews it, the Codex gate checks it, and the branch comes back to you to approve.${note}${extra}`, onPlan ? 'Start' : 'Start the job', 'btn btn-primary'],
    'queue-remove': [`Remove ${row.ticket} from the queue?`, `The ${named} of workspace ${row.workspace} leaves the run queue: the factory does not start it by itself. ${onPlan ? 'The plan' : 'Its Task file'} stays; Add to queue puts it back at the end.`, 'Remove from queue', 'btn btn-danger'],
    archive: [`Archive ${row.ticket}?`, `The ${onPlan ? 'plan' : 'Task'} moves to the archive. Board search can still find it.`, 'Archive', 'btn btn-primary'],
    'planner-stop': [`End the planner of ${row.ticket}?`, `Ends the Claude Code session that plans ${row.ticket} in the planning copy of ${row.workspace}, even in the middle of an answer. What it already wrote, such as the ${onPlan ? 'plan' : 'Task file'}, stays; Plan then begins a new session.`, 'End the session', 'btn btn-danger'],
    delete: [`Delete ${key}?`, `Deletes .software-factory/${row.ticket}.md and its MR text from the archive. Cannot be undone; Archive keeps the file instead. A finished job of the ticket leaves the board (its history stays in the state directory).`, 'Delete the ticket', 'btn btn-danger'],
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
    if (done && confirm.action === 'delete' && state.task?.key === confirm.key) {
      closeDrawer();
    }
  }
}

// Check the current queue after confirmation because the ticket may have left it.
function removeFromQueue(row: TicketKey): void {
  const key = `${row.workspace}/${row.ticket}`;
  const fresh = ticketByKey(key);
  if (state.queue === null || fresh === null || !isQueued(fresh)) {
    toast({ level: 'info', text: `${key} is not in the queue any more.` });
    return;
  }
  void setupRequest(`queue:${key}`, 'api/queue/remove', { workspace: row.workspace, ticket: row.ticket }, 'toast', () => ({ level: 'ok', text: `${key} is out of the queue.` }));
}

// A lost response may mean the job started. Hold Start until the board is read again.
// Resending Start requires a new confirmation.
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
  // Record the target before posting because the job can arrive before the Start response.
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
  setSetupStatus('toast', outcome ?? null);
  renderBoard();
  renderTicket();
  goToStarted();
}

// Keep Start disabled until a fresh jobs read succeeds.
// If it fails, the next jobs event clears the hold.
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
