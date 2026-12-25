// planning-source.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// planner.js, built from web/planning-source.ts into dist/web/: where a plan comes from. The New
// ticket page (#new-ticket): the form on the left (Workspace, Key or Jira issue, Title, What you want,
// Screenshots, Who plans it, the actions), What happens next on the right, drawn from the workspace's
// workflow (GET api/workflows?workspace=<name>), Cancel at the top; leaving it with a draft asks
// first (Discard this ticket?), from the top bar, the page select, Back and Forward alike. A
// workspace whose plan source is a Jira issue (its row's planning_source) asks only for the issue
// and creates and checks it (submitJiraPlan); a workspace whose workflow does not load says why and
// plans with a planner session. The create of a planner ticket is setup.js submitTicket's. On the
// planned ticket page, a Task with a saved Jira source shows its Jira source card with Refresh
// instead of the Planning conversation (planner.js tkConversation). A classic script,
// loaded in order with defer, sharing the page's globals with the others. This file has no import
// or export on purpose: the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// ---------- New ticket ----------

// The New ticket form's workspace row, or undefined while none is chosen.
function ticketFormRow(): WorkspaceRow | undefined {
  const name = byIdAs('ticket-workspace', 'select').value;
  return (state.workspaces ?? []).find((row) => row.name === name);
}

// Whether the form's workspace takes its plans from a Jira issue: the issue is the plan, and the
// form asks only for it (Create and check).
const ntJiraPlan = (): boolean => ticketFormRow()?.planning_source === 'jira';
// Whether the form offers a Jira issue for a planner's ticket: a planner workspace that reads its
// issues (jira_available). A filled issue is the ticket's key; Fill from Jira reads it into the form.
const ntJira = (): boolean => !ntJiraPlan() && ticketFormRow()?.jira_available === true;
// A request of the form is out: a Fill, a create or its images.
const ntBusy = (): boolean => ['ticket', 'ticket-images', 'ticket-fill'].some((what) => state.setupPending.has(what));
const ntValue = (id: string): string => byIdAs(id, id === 'ticket-request' ? 'textarea' : 'input').value.trim();

// The page's state, in page memory only: the route it was opened from (its hash; null when the page
// was entered directly: Cancel goes to FIRST_VIEW), whether the user typed the key (an untouched key
// follows the latest suggestion), the Jira issue as last typed (clearing it empties the key), the
// workflow read for What happens next (its workspace, the selection, 'reading' or 'failed', and the
// count of reads: an older answer is ignored), the open discard question and the page's history
// mark (navMark: a later entry has a larger one).
interface NtAsk {
  go: () => void;
  focus: Element | null;
  // How Keep editing gets the page's history entry back after Back or Forward: 1 or -1 steps, 'push'
  // (an entry without a mark: the page's hash is pushed again), 0 (no history move).
  step: number | 'push';
}
const nt: { from: string | null; keyEdited: boolean; issue: string; flow: { workspace: string; data: WorkflowViewSelection | 'reading' | 'failed'; reads: number }; ask: NtAsk | null; mark: number | null } = {
  from: null, keyEdited: false, issue: '', flow: { workspace: '', data: 'reading', reads: 0 }, ask: null, mark: null,
};

// The hash of the view shown last (routing.js setHash records it; every view's opener calls it, the
// Home's is #home), null until one shows: openNewTicket's route back when the page is reached by
// its own hash; null there is a direct entry.
let shownHash: string | null = null;

// The history entries' marks, rising in the entries' order from the time the page loaded: each entry
// setHash pushes carries the next one, and so does one the route goes on to without a mark (markEntry).
let navSeq = Date.now();
const navMark = (): { sfNav: number } => ({ sfNav: (navSeq += 1) });
const historyMark = (): number | null => {
  const mark = fieldOf(history.state, 'sfNav');
  return typeof mark === 'number' ? mark : null;
};
// The entry the page loaded at, or one a link or the address bar added (the newest entry, so the
// next mark fits its place); its URL stays.
function markEntry(): void {
  if (historyMark() === null && typeof history.state === 'object') {
    history.replaceState(navMark(), '');
  }
}

// New ticket from the top bar or #new-ticket: the page, under the top bar, remembering the route it
// came from (with its Board filters; none on a direct entry); the workflow of its workspace read
// afresh; the focus on Title (on the Jira issue where the issue is the plan).
function openNewTicket(): void {
  if (ui.screen === 'new-ticket') {
    return;
  }
  // Reached by its hash (a link, Back or Forward) the hash is already the page's: the board shown
  // before gives its own, with its filter and search; any other view the hash it was shown with
  // (shownHash, routing.js); none shown yet (the page loaded at #new-ticket), FIRST_VIEW.
  const from = location.hash === '' ? null : location.hash !== '#new-ticket' ? location.hash : ui.screen === 'board' ? `#board${boardQuery()}` : shownHash;
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  nt.from = from;
  ui.screen = 'new-ticket';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  const page = byId('new-ticket');
  page.prepend(byId('topbar'));
  page.hidden = false;
  setHash();
  markEntry();
  nt.mark = historyMark();
  nt.flow.workspace = '';
  renderNewTicket();
  renderHeader();
  (ntJiraPlan() ? byId('ticket-issue') : byId('ticket-title')).focus();
}

// The page hides (leavePages, when it was shown); a form left without a draft (nothing typed, no
// image) starts over.
function leaveNewTicket(): void {
  if (byId('new-ticket').hidden) {
    return;
  }
  byId('new-ticket').hidden = true;
  closeNtAsk();
  if (!ntHasDraft()) {
    ntClear();
  }
}

// Cancel, and Escape outside the fields: back to the route the page came from, or FIRST_VIEW when it
// was entered directly; with a draft, after the discard question.
function ntCancel(): void {
  ntGuard(ntReturn);
}

function ntReturn(): void {
  const from = nt.from;
  if (from === null) {
    showMain(FIRST_VIEW);
    return;
  }
  history.pushState(navMark(), '', from);
  route();
}

// Whether the form holds a draft: typed words, an issue, a key of the user's own (a suggested key
// the user cleared included), images or images still being read.
function ntHasDraft(): boolean {
  return ['ticket-title', 'ticket-request', 'ticket-issue'].some((id) => ntValue(id) !== '')
    || (nt.keyEdited && ntValue('ticket-key') !== (ticketFormRow()?.suggested_key ?? ''))
    || state.newImages.length > 0 || newImagesReading > 0;
}
// A draft on the page shown: leaving it asks first, and so does a reload or a closed tab (onBeforeUnload).
const ntDirty = (): boolean => ui.screen === 'new-ticket' && ntHasDraft();

// An in-app navigation away from the page (the top bar, the page select, Cancel, the links of What
// happens next): at once without a draft, else after the discard question.
function ntGuard(go: () => void): void {
  if (!ntDirty()) {
    go();
    return;
  }
  ntAsk(go, 0);
}

// A created ticket's page, opened by itself (main.js finishTicketForm, openAwaitedTicket): at once
// without a new draft on the page; with one, the discard question asks first (Keep editing stays);
// with a question already open, nothing opens: the toast has said it was created.
function ntOpenCreated(key: string): void {
  if (!ntDirty()) {
    openTicket(key);
  } else if (nt.ask === null) {
    ntAsk(() => openTicket(key), 0);
  }
}

// Back or Forward (route, at the start and on every hashchange): false lets the route go on, the
// entry marked when it has no mark (markEntry); true holds it while the draft is on the page, the
// discard question open (Discard routes the hash then shown; Keep editing steps back to the page's
// entry: toward it by the marks, or pushes it again on an entry without one, an older page's).
function ntRoute(raw: string): boolean {
  if (ui.screen === 'new-ticket' && raw === 'new-ticket' && nt.ask !== null) {
    nt.ask.step = 0;
  }
  if (ui.screen !== 'new-ticket' || raw === 'new-ticket' || !ntHasDraft()) {
    markEntry();
    return false;
  }
  const at = historyMark();
  const step = at === null || nt.mark === null ? 'push' : at > nt.mark ? -1 : 1;
  if (nt.ask === null) {
    ntAsk(route, step);
  } else {
    nt.ask.step = step;
  }
  return true;
}

function ntAsk(go: () => void, step: NtAsk['step']): void {
  nt.ask = { go, focus: document.activeElement, step };
  byId('nt-discard').hidden = false;
  byId('nt-keep').focus();
}

function closeNtAsk(): void {
  nt.ask = null;
  byId('nt-discard').hidden = true;
}

// Keep editing: the draft stays, the focus goes back where it was, and the page's history entry is
// the current one again.
function ntKeep(): void {
  const ask = nt.ask;
  if (ask === null) {
    return;
  }
  closeNtAsk();
  const focus = ask.focus !== null && byId('new-ticket').contains(ask.focus) && 'focus' in ask.focus ? ask.focus as HTMLElement : byId('ticket-title');
  focus.focus();
  if (ask.step === 'push') {
    history.pushState(navMark(), '', '#new-ticket');
    nt.mark = historyMark();
  } else if (ask.step !== 0) {
    history.go(ask.step);
  }
}

// Discard: the draft goes (its previews released, a read or Fill still out adds nothing and holds up
// nothing of the next draft, a create still out opens nothing), then the navigation asked for goes on.
function ntDiscard(): void {
  const ask = nt.ask;
  if (ask === null) {
    return;
  }
  closeNtAsk();
  state.ticketSubmits += 1;
  state.openWhenListed = null;
  dropTicketFill();
  discardNewImages();
  ntClear();
  setSetupStatus('ticket-status', null);
  ask.go();
}

// A discarded draft's images (ticket-images.js): every preview released, the refusals dropped, and the
// reads still under way detached: the next draft counts none of them and queues behind none, and a
// Create waiting for them stops (newImagesDropped).
function discardNewImages(): void {
  newImagesDraft += 1;
  newImagesReading = 0;
  newImagesQueue = Promise.resolve();
  newImagesRefused = [];
  newImagesDropped();
  for (const image of state.newImages) {
    URL.revokeObjectURL(image.url);
  }
  state.newImages = [];
  renderNewImages();
}

// The form starts over: no words, no issue, the key the workspace suggests, no field error.
function ntClear(): void {
  for (const id of NT_SENT_FIELDS) {
    ntField(id).value = '';
    ntFieldError(id, null);
  }
  nt.keyEdited = false;
  nt.issue = '';
  renderNewTicket();
}

// The form's typed fields as a create sent them (ntSent, taken as the create starts): ntClearSent
// tells them from edits made while it was out.
type NtSent = Readonly<Record<'ticket-title' | 'ticket-request' | 'ticket-issue' | 'ticket-key', string>>;
const NT_SENT_FIELDS = ['ticket-title', 'ticket-request', 'ticket-issue', 'ticket-key'] as const;
const ntField = (id: string): HTMLInputElement | HTMLTextAreaElement => byIdAs(id, id === 'ticket-request' ? 'textarea' : 'input');
const ntSent = (): NtSent => ({ 'ticket-title': ntField('ticket-title').value, 'ticket-request': ntField('ticket-request').value, 'ticket-issue': ntField('ticket-issue').value, 'ticket-key': ntField('ticket-key').value });

// The form after its ticket was created: a field that still holds what was sent starts over (the
// key: the workspace's suggestion again), one edited while the create was out keeps the edit. Kept
// edits are a new draft (ntHasDraft): Create only stays on the page, and the ticket's page asks
// before it opens (main.js finishTicketForm, ntOpenCreated).
function ntClearSent(sent: NtSent): void {
  for (const id of NT_SENT_FIELDS) {
    const field = ntField(id);
    if (field.value === sent[id]) {
      field.value = '';
      if (id === 'ticket-key') {
        nt.keyEdited = false;
      } else if (id === 'ticket-issue') {
        nt.issue = '';
      }
    }
    ntFieldError(id, null);
  }
  renderNewTicket();
}

// A field's error under it (null clears it), and the field marked invalid.
function ntFieldError(id: string, text: string | null): void {
  const node = byId(`${id}-error`);
  node.textContent = text ?? '';
  node.hidden = text === null;
  if (text === null) {
    byId(id).removeAttribute('aria-invalid');
  } else {
    byId(id).setAttribute('aria-invalid', 'true');
  }
}

// The server's bounds (src/setup.ts): MAX_TITLE_CHARS on a title, counted as JavaScript string length
// after trimming; MAX_REQUEST_BYTES on the request as typed, in UTF-8.
const NT_MAX_TITLE = 200;
const NT_MAX_REQUEST_BYTES = 64 * 1024;

// A text's UTF-8 length; a text without unpaired surrogates (each code point is 1 to 4 bytes).
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// What the server refuses in a request (src/setup-ticket.ts), or null: a NUL, an unpaired surrogate,
// more than NT_MAX_REQUEST_BYTES UTF-8 bytes. A blank request is valid.
function ntRequestProblem(request: string): string | null {
  if (request.includes('\0')) {
    return 'The words may not contain a NUL character.';
  }
  if (/\p{Surrogate}/u.test(request)) {
    return 'The words hold a broken character (an unpaired surrogate): type or paste that part again.';
  }
  const bytes = utf8Bytes(request);
  return bytes > NT_MAX_REQUEST_BYTES ? `The words are at most ${NT_MAX_REQUEST_BYTES} UTF-8 bytes; these have ${bytes}.` : null;
}

// The planner create's fields, checked in the form's order; the first invalid field gets the focus
// and says what it needs, and nothing is sent (null). The title and the request are checked against
// the server's rules: a title is one line of 1 to NT_MAX_TITLE characters without NUL; the request
// (ntRequestProblem) may be blank. The key is the Jira issue when one is typed
// (a workspace that reads its issues), else the Key field's (source: the field the key came from).
function ntInput(): { workspace: string; ticket: string; title: string; request: string; source: string } | null {
  const workspace = byIdAs('ticket-workspace', 'select').value;
  if (workspace === '') {
    setSetupStatus('ticket-status', { level: 'error', text: 'No workspace yet: register one under Settings, Workspaces.' });
    return null;
  }
  const issue = ntJira() ? ntValue('ticket-issue') : '';
  const source = issue !== '' ? 'ticket-issue' : 'ticket-key';
  const ticket = issue !== '' ? issue : ntValue('ticket-key');
  const title = ntValue('ticket-title');
  const problems: Array<[string, string]> = [];
  if (ticket === '') {
    problems.push([source, 'Add a key: the ticket\'s name, such as ABC-123.']);
  } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ticket)) {
    problems.push([source, 'A key is 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.']);
  }
  if (title === '') {
    problems.push(['ticket-title', 'Add a title: one line that says what changes.']);
  } else if (title.length > NT_MAX_TITLE) {
    problems.push(['ticket-title', `A title is at most ${NT_MAX_TITLE} characters; this one has ${title.length}.`]);
  } else if (/[\r\n\0]/.test(title)) {
    problems.push(['ticket-title', 'A title is one line, with no line break or NUL character.']);
  }
  const request = byIdAs('ticket-request', 'textarea').value;
  const requestProblem = ntRequestProblem(request);
  if (requestProblem !== null) {
    problems.push(['ticket-request', requestProblem]);
  }
  for (const id of NT_SENT_FIELDS) {
    ntFieldError(id, problems.find(([field]) => field === id)?.[1] ?? null);
  }
  const first = problems[0];
  if (first !== undefined) {
    setSetupStatus('ticket-status', { level: 'error', text: first[1] });
    byId(first[0]).focus();
    return null;
  }
  return { workspace, ticket, title, request, source };
}

// A create refused: a key that is taken or invalid says so under the field it came from, which
// gets the focus; every other refusal, and an answer that never came, in the status line. The
// draft stays as it is.
function ntRefusal(error: unknown, source: string): void {
  if (error instanceof ActionError && ['ticket_exists', 'invalid_ticket', 'issue_key_invalid'].includes(error.code)) {
    ntFieldError(source, error.message);
    setSetupStatus('ticket-status', { level: 'error', text: `Not created: ${error.message}` });
    byId(source).focus();
    return;
  }
  setSetupStatus('ticket-status', error instanceof ActionError
    ? { level: 'error', text: `${error.code}: ${error.message}` }
    : { level: 'error', text: `The request failed (${errorMessage(error)}); it may have taken effect. The board refreshes on the next change; reload the page to see the current state.` });
}

// The form as the latest workspaces payload and the form's own state want it: the workspaces (the
// one chosen kept; else the last one a ticket was created in, in this browser; else the board's
// filter; else the first), the key (an untouched one is the workspace's suggestion), the fields the
// workspace's source shows, the actions and their words, and What happens next.
function renderNewTicket(): void {
  const rows = state.workspaces ?? [];
  const select = byIdAs('ticket-workspace', 'select');
  const chosen = [select.value, store.get(TICKET_WORKSPACE_KEY), state.filter].find((name) => rows.some((row) => row.name === name)) ?? rows[0]?.name ?? '';
  select.replaceChildren(...rows.map((row) => {
    const option = el('option', '', row.name);
    option.value = row.name;
    return option;
  }));
  select.value = chosen;
  select.disabled = rows.length === 0;
  // The final choice is the form's workspace now: a Fill's estimate for another pair no longer counts (main.js).
  noteTicketPair();
  const row = ticketFormRow();
  const plan = ntJiraPlan();
  const jira = ntJira();
  const key = byIdAs('ticket-key', 'input');
  if (!nt.keyEdited) {
    key.value = row?.suggested_key ?? '';
  }
  byId('ticket-key-field').hidden = plan || (jira && ntValue('ticket-issue') !== '');
  byId('ticket-key-hint').hidden = nt.keyEdited || key.value === '';
  byId('ticket-issue-field').hidden = !plan && !jira;
  byId('ticket-fill').hidden = plan;
  byId('ticket-issue-hint').textContent = plan ? 'The Jira issue is the plan.' : 'Its key becomes the ticket\'s key. Fill from Jira reads its title and text into the form.';
  for (const id of ['ticket-title-field', 'ticket-request-field', 'ticket-planner', 'ticket-plan', 'ticket-create']) {
    byId(id).hidden = plan;
  }
  byId('ticket-check').hidden = !plan;
  const off = rows.length === 0 || ntBusy();
  for (const id of ['ticket-plan', 'ticket-create', 'ticket-check', 'ticket-fill']) {
    byIdAs(id, 'button').disabled = off;
  }
  byId('ticket-kbd').textContent = plan ? 'Ctrl+Enter: create and check' : 'Ctrl+Enter: create and plan';
  const claude = byIdAs('owner-claude', 'input').checked;
  byId('ticket-actions-hint').textContent = plan
    ? 'Create and check saves the Jira issue as the plan and starts its check. Refresh on the ticket\'s page reads the issue again.'
    : !claude ? 'Create and plan opens ChatGPT in a new tab. Create only saves the ticket; you plan it later from its page.'
      : row?.auto_planner === true ? 'Create and plan starts a Claude planner session and opens the ticket\'s page. Create only does the same here: this workspace starts its planner on its own.'
        : 'Create and plan starts a Claude planner session and opens the ticket\'s page. Create only saves the ticket; you plan it later from its page.';
  const source = row === undefined || row.planning_problem === null ? '' : `This workspace's workflow does not load, so New ticket plans with a planner session: ${row.planning_problem}`;
  byId('ticket-source').textContent = source;
  byId('ticket-source').hidden = source === '';
  if (row !== undefined && nt.flow.workspace !== row.name && ui.screen === 'new-ticket') {
    void ntLoadFlow(row.name);
  }
  renderNtNext();
}

// The workspace's workflow for What happens next: one read per workspace chosen; an answer for
// another workspace, or older than the latest read, is ignored.
async function ntLoadFlow(name: string): Promise<void> {
  nt.flow = { workspace: name, data: 'reading', reads: nt.flow.reads + 1 };
  const read = nt.flow.reads;
  let data: WorkflowViewSelection | 'failed' = 'failed';
  try {
    const selection = fieldOf(await getJson(`api/workflows?workspace=${encodeURIComponent(name)}`), 'selection');
    if (isRecord(selection) && selection.workspace === name) {
      data = selection as WorkflowViewSelection;
    }
  } catch { // not read: What happens next says where the details are
  }
  if (read === nt.flow.reads && nt.flow.workspace === name) {
    nt.flow.data = data;
    renderNtNext();
  }
}

// The plan check's policy in words, from the workflow's planning stages: who checks (the executor,
// and for the default rule whether Codex joins when due), whether checks run by themselves (both
// switches on) and the plan revision (on, with a cap, only with automatic checks); null when the
// workflow did not say.
function ntPolicy(): { checker: string; tokens: WpToken[]; automatic: boolean; revision: string } | null {
  const stages = ntStages();
  const check = stages.find((stage) => stage.policy !== null)?.policy ?? null;
  if (check === null) {
    return null;
  }
  const executor = check.executor.value;
  const words: Readonly<Record<string, [string, WpToken[]]>> = {
    claude: ['Claude', ['claude']], codex: ['Codex', ['codex']], both: ['Claude and Codex', ['claude', 'codex']],
    default: check.codex_beside?.value === 'auto' ? ['Claude, with Codex when due', ['claude', 'codex']] : ['Claude', ['claude']],
  };
  const who = executor === null ? undefined : words[executor];
  if (who === undefined) {
    return null;
  }
  const automatic = check.enabled.value === 'on' && check.automatic.value === 'on';
  const revision = stages.find((stage) => stage.revision_policy !== null)?.revision_policy;
  const rounds = revision?.rounds.value;
  return {
    checker: who[0], tokens: who[1], automatic,
    revision: automatic && revision?.enabled.value === true && typeof rounds === 'number' ? `Codex revises queued plans, up to ${counted(rounds, 'round')}.` : 'Automatic plan revision is off.',
  };
}

// The approval in words, from the workflow's approval stage: required or advisory (optional); null
// when the workflow was not read, is not valid, has no approval stage or names another mode.
function ntApproval(): string | null {
  const mode = ntStages().find((stage) => stage.approval_mode !== null)?.approval_mode?.value;
  return mode === 'required' ? 'Approval required before Start or Force.'
    : mode === 'advisory' ? 'Approval is optional. The queue can start without it.' : null;
}

// The planning stages of the workspace's workflow; none until it is read and valid.
function ntStages(): WorkflowViewPlanningStage[] {
  const flow = nt.flow.data;
  return typeof flow === 'object' && flow.state === 'ok' ? flow.planning?.stages ?? [] : [];
}

// What happens next, and the plan checker's line under Workspace: the planner (or the Jira issue),
// the plan check with its revision, the queue with its approval, the build, and the landing (the
// workspace's auto_land: it lands on main; else you review and push). Each step's dot in its actor's
// colour, the user's own ringed. Without the workflow's check policy or approval mode, both say it
// is not known and where to read it; the approval is said only as the workflow states it.
function renderNtNext(): void {
  const row = ticketFormRow();
  const policy = ntPolicy();
  const known = ntApproval();
  const plan = ntJiraPlan();
  const planner = byIdAs('owner-claude', 'input').checked ? 'Claude' : 'ChatGPT';
  const reading = nt.flow.data === 'reading';
  const approval = reading ? 'Reading the workspace\'s workflow…' : known ?? 'Whether it needs approval is not known here: see How a ticket reaches main.';
  const checker = reading ? 'Reading the workspace\'s workflow…'
    : policy === null ? (known === null ? 'Who checks its plans and whether it needs approval are not known here: see How a ticket reaches main.' : `Who checks its plans is not known here: see How a ticket reaches main. ${known}`)
      : policy.automatic ? `${policy.checker} checks its plans. ${policy.revision} ${approval}`
        : `${policy.checker} checks its plans. Automatic checks are off. You can check manually. ${policy.revision} ${approval}`;
  byId('new-ticket-checker').textContent = row === undefined ? '' : checker;
  byId('nt-next-for').textContent = row === undefined ? 'Register a workspace first, under Settings.' : `For ${row.name}, ${plan ? 'planned in Jira' : `planned by ${planner}`}.`;
  const steps: Array<{ title: string; text: string; tokens: WpToken[]; you: boolean }> = [
    plan ? { title: 'The Jira issue is the plan', text: 'Create and check saves the issue as the Task file. Refresh on its page reads it again.', tokens: ['you'], you: true }
      : { title: `You and ${planner} talk it through`, text: `${planner} asks you questions${planner === 'Claude' ? ', may build a prototype,' : ''} then writes the plan.`, tokens: ['you', planner === 'Claude' ? 'claude' : 'chatgpt'], you: true },
    policy === null ? { title: 'The plan is checked', text: reading ? 'Reading the workspace\'s workflow…' : 'Who checks it is not known here: see How a ticket reaches main.', tokens: ['factory'], you: false }
      : { title: `${policy.checker} checks the plan`, text: policy.automatic ? policy.revision : `Automatic checks are off. You can check manually. ${policy.revision}`, tokens: policy.tokens, you: false },
    { title: 'It waits in the queue', text: `${approval} It starts on its own when a slot is free and the Tasks it needs have landed.`, tokens: ['factory'], you: false },
    { title: 'The factory builds it', text: 'The Implementer writes the change, Claude and Codex review it, and the factory writes the MR text.', tokens: ['impl', 'claude', 'codex'], you: false },
    row?.auto_land === true ? { title: 'It lands on main', text: 'The factory lands it after the checks pass.', tokens: ['factory'], you: false }
      : { title: 'You review and push', text: 'The branch comes back to you to approve and push.', tokens: ['you'], you: true },
  ];
  byId('nt-rail').replaceChildren(...steps.map((step, index) => {
    const item = el('li', `nt-step wp-a-${step.tokens[0] ?? 'other'}${step.you ? ' you' : ''}`);
    const body = el('div', 'nt-step-body');
    const tags = el('span', 'nt-tags');
    tags.append(...wpDistinct(step.tokens.map((token) => ({ name: WP_ACTOR_NAMES[token], token }))).map((actor) => el('span', `wp-tag wp-a-${actor.token}`, actor.name)));
    body.append(el('b', '', step.title), tags, el('p', '', step.text));
    item.append(el('span', 'nt-num', String(index + 1)), body);
    return item;
  }));
}

// The actor tags' words (workflow-planning.js tokens).
const WP_ACTOR_NAMES: Readonly<Record<WpToken, string>> = { you: 'You', chatgpt: 'ChatGPT', claude: 'Claude', codex: 'Codex', impl: 'Implementer', factory: 'Factory', other: 'Other' };

// The keys of the page (routing.js onKey, before its own): Ctrl+Enter is the primary action,
// anywhere on it; with the discard question open, Escape is Keep editing; else Escape outside the
// fields (the toast closed) is Cancel. True when the key was the page's.
function ntKey(event: KeyboardEvent, target: HTMLElement | null): boolean {
  if (ui.screen !== 'new-ticket') {
    return false;
  }
  if (nt.ask !== null) {
    if (event.key === 'Escape') {
      event.preventDefault();
      ntKeep();
      return true;
    }
    return false;
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey && state.drawer === null && state.ticketConfirm === null) {
    event.preventDefault();
    void submitTicket(true);
    return true;
  }
  if (event.key === 'Escape' && byId('toast').hidden && (target === null || target.closest('textarea, input, select') === null) && state.drawer === null && state.ticketConfirm === null) {
    event.preventDefault();
    ntCancel();
    return true;
  }
  return false;
}

// The issue key a Jira plan accepts (src/issue-import.ts ISSUE_KEY_PATTERN, issue_key_invalid).
const NT_ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,19}-[0-9]{1,10}$/;

// Create and check of a workspace whose plans are Jira issues: the issue (required and an issue key
// such as ABC-123: else its field says what it needs, has the focus and nothing is sent), posted as the ticket with planning_source jira and an empty title and
// request (the server reads the issue afresh), the images up, then one check of the saved plan
// (POST {} to its check route; check_running is a check under way already), and its page opens
// without a planner. A submission under way, its images still being read included (ntBusy), makes
// a further click or Ctrl+Enter send nothing.
async function submitJiraPlan(): Promise<void> {
  if (ntBusy()) {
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
  const done = await createWithImages(submission, { workspace, ticket: issue, title: '', request: '', planning_source: 'jira' }, 'ticket-issue');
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

// The toast of a ticket created for a draft discarded meanwhile (setup.js createWithImages,
// submitTicket): it exists, and nothing opens or starts. images: what went up before the discard
// was seen, or null when none was sent.
function createdBeforeDiscard(result: unknown, workspace: string, images: { count: number; failed: string[] } | null): void {
  const failed = images?.failed ?? [];
  const sent = images === null || images.count === 0 ? 'No image was attached' : `${counted(images.count - failed.length, 'image')} attached${failed.length > 0 ? ` (not attached: ${failed.join('; ')})` : ''}`;
  toast({ level: failed.length > 0 ? 'error' : 'ok', text: `Ticket created before the discard: ${fieldOf(result, 'path')} in ${fieldOf(result, 'workspace') ?? workspace}. ${sent} and nothing was started: open it from the board.` });
}

// A created ticket's last words (setup.js submitTicket, submitJiraPlan): with an image that failed,
// the form stays saying which and why (the toast when a newer submission has the form) and nothing
// opens; else the toast says it was created (note: what the planning tab adds) and
// finishTicketForm leaves the page (planned: the ticket's page opens).
function finishCreate(submission: number, done: CreatedDraft, created: string, note: string, planned: boolean): void {
  if (done.failed.length > 0) {
    setSetupStatus(submission === state.ticketSubmits ? 'ticket-status' : 'toast', { level: 'error', text: `${created} Not attached: ${done.failed.join('; ')}. Add ${done.failed.length === 1 ? 'it' : 'them'} on the ticket's page: paste or drop on its Screenshots card.${note}` });
    renderBoard();
    return;
  }
  toast({ level: 'ok', text: `${created}${done.count > 0 ? ` ${counted(done.count, 'image')} attached.` : ''}${note}` });
  finishTicketForm(submission, planned ? done.key : null);
}

// Choose files: the files picked, as a paste of them (ticket-images.js addNewImages); the picker
// empties, so the same file can be picked again.
function onChosenFiles(event: Event): void {
  const input = targetOf(event.target);
  const files = isTag(input, 'input') ? [...(input.files ?? [])] : [];
  if (isTag(input, 'input')) {
    input.value = '';
  }
  if (files.length > 0) {
    void addNewImages(files);
  }
}

// The page's listeners: the fields (a typed key stays over later payloads; a cleared Jira issue
// empties the key; the workspace or the issue changing drops an earlier Fill's estimate), the
// planner choice, the actions, Fill from Jira, Cancel, the links of What happens next and the
// discard question. Plain Enter in a field creates nothing: the form's submit is not an action.
function initNewTicket(): void {
  byId('ticket-form').addEventListener('submit', (event) => event.preventDefault());
  byId('ticket-plan').addEventListener('click', () => void submitTicket(true));
  byId('ticket-create').addEventListener('click', () => void submitTicket(false));
  byId('ticket-check').addEventListener('click', () => void submitJiraPlan());
  byId('ticket-fill').addEventListener('click', () => void fillTicketFromIssue());
  byId('ticket-workspace').addEventListener('change', () => {
    for (const id of NT_SENT_FIELDS) {
      ntFieldError(id, null);
    }
    renderNewTicket();
  });
  byId('ticket-key').addEventListener('input', () => {
    nt.keyEdited = true;
    ntFieldError('ticket-key', null);
    byId('ticket-key-hint').hidden = true;
  });
  byId('ticket-issue').addEventListener('input', () => {
    const issue = ntValue('ticket-issue');
    if (issue === '' && nt.issue !== '') {
      byIdAs('ticket-key', 'input').value = '';
      nt.keyEdited = true;
    }
    nt.issue = issue;
    ntFieldError('ticket-issue', null);
    renderNewTicket();
  });
  byId('ticket-title').addEventListener('input', () => ntFieldError('ticket-title', null));
  byId('ticket-request').addEventListener('input', () => ntFieldError('ticket-request', null));
  for (const id of ['owner-chatgpt', 'owner-claude']) {
    byId(id).addEventListener('change', renderNewTicket);
  }
  byId('nt-cancel').addEventListener('click', ntCancel);
  byId('nt-open-workspaces').addEventListener('click', () => ntGuard(openSettings));
  byId('nt-open-workflow').addEventListener('click', () => ntGuard(openWorkflow));
  byId('nt-keep').addEventListener('click', ntKeep);
  byId('nt-discard-ok').addEventListener('click', ntDiscard);
}

// ---------- The planned ticket page ----------

// The Jira source card: the saved source, Refresh and what it does.
function tkSourceCard(key: string, source: string, s: TicketEditor): HTMLElement {
  const refreshing = state.setupPending.has(`refresh:${key}`);
  const refresh = button('btn small', refreshing ? 'Refreshing…' : 'Refresh', { tk: 'refresh' });
  refresh.disabled = refreshing || s.conflict;
  refresh.setAttribute('title', 'Read the Jira issue again and save what changed');
  // The link on a line of its own, wrapped anywhere (md), Refresh under it.
  const link = el('div', 'md');
  link.append(tabLink('fs13 mono', source, source));
  const row = el('div', 'row');
  row.append(refresh);
  return tkCard('Jira source', 'The plan is a copy of this Jira issue. Refresh reads it again: a change is a new revision, so its check and approval start over. Your notes outside the copied part and the images stay.', link, row);
}

// Refresh: the issue read again over the version the editor started from. Unchanged says so; a
// change reads the page again, and the editor's state when the refreshed file arrives decides
// (loadTicket, by refreshSha, whichever read brings it): clean, the editor follows it; with unsaved
// edits, also ones typed while it was read, they stay with the version they started from, Preview
// shows the refreshed file and Save is off until Reload.
async function tkRefresh(key: string): Promise<void> {
  const s = tkState(key);
  const id = `refresh:${key}`;
  if (state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  let outcome: Outcome;
  try {
    const result = await post(`api/tickets/${jobPath(key)}/import`, { refresh: true, sha256: s.sha256 });
    if (fieldOf(result, 'changed') !== true) {
      outcome = { level: 'ok', text: 'The Jira issue has not changed: the Task file stays as it is.' };
    } else {
      const saved = fieldOf(result, 'sha256');
      s.refreshSha = typeof saved === 'string' ? saved : null;
      await loadTicket(key, false);
      outcome = s.refreshed === null
        ? { level: 'ok', text: 'Refreshed from Jira: a new revision, to be checked and approved again.' }
        : { level: 'error', text: 'Refreshed from Jira, and your unsaved edits are kept but start from the old version: copy them, then Reload.' };
    }
  } catch (error) {
    if (error instanceof ActionError && error.code === 'task_changed') {
      s.conflict = true;
    }
    outcome = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The refresh failed (${errorMessage(error)}). Reload the page to see the file as it is.` };
  }
  state.setupPending.delete(id);
  toast(outcome);
  renderTicket();
}

// The file card's line while a refreshed file waits behind unsaved edits.
function tkRefreshedNotice(): HTMLElement {
  const line = el('div', 'notline bad');
  line.append(el('span', 'err-text fs13', 'The Jira issue was refreshed: Preview shows the refreshed Task file, and Save is off until you Reload. Copy your edits from Edit first: Reload replaces them. '),
    button('btn small', 'Reload', { tk: 'reload' }));
  return line;
}
