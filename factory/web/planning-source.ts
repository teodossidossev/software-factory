// planning-source.js, handles the New ticket draft and plans sourced from Jira, and the question
// before a page with a draft or unsaved settings is left. History can move while that page is on
// screen awaiting the decision.
'use strict';

function ticketFormRow(): WorkspaceRow | undefined {
  const name = byIdAs('ticket-workspace', 'select').value;
  return (state.workspaces ?? []).find((row) => row.name === name);
}

const ntJiraPlan = (): boolean => !ntDirect() && ticketFormRow()?.planning_source === 'jira';
const ntJira = (): boolean => !ntDirect() && !ntJiraPlan() && ticketFormRow()?.jira_available === true;
const ntSending = (): boolean => ['ticket', 'ticket-images', 'ticket-start'].some((what) => state.setupPending.has(what));
const ntBusy = (): boolean => ntSending() || state.setupPending.has('ticket-fill');
const ntValue = (id: string): string => ntField(id).value.trim();

interface NtAsk {
  go: () => void;
  focus: Element | null;
  // How far Keep editing goes in the history to the form's entry. Zero leaves it in place.
  // 'push' adds a new form entry: the form's own one is gone, or an entry lacks a history mark.
  step: number | 'push';
}
// mark: the history mark of the entry whose page is on screen.
const nt: { from: string | null; keyEdited: boolean; issue: string; flow: { workspace: string; data: WorkflowViewSelection | 'reading' | 'failed'; reads: number }; ask: NtAsk | null; mark: number | null; started: string | null } = {
  from: null, keyEdited: false, issue: '', flow: { workspace: '', data: 'reading', reads: 0 }, ask: null, mark: null,
  // The last ticket of Create and start. Its page never takes the place of a newer draft or another page.
  started: null,
};

// The last view's hash lets Cancel return there when the URL already says #new-ticket.
let shownHash: string | null = null;

// A history mark is the entry's place in the history, so the distance between two entries is the
// difference of their marks. navAt is the place that was last seen.
let navAt = (history.length || 1) - 1;
const historyMark = (): number | null => {
  const mark = fieldOf(history.state, 'sfNav');
  return typeof mark === 'number' ? mark : null;
};
// The mark for an entry that is pushed now, with the page that is on screen.
function navMark(): { sfNav: number } {
  navAt = (historyMark() ?? navAt) + 1;
  nt.mark = navAt;
  return { sfNav: navAt };
}
// An entry without a mark is new: the browser added it after the one before.
function markEntry(): number | null {
  const mark = historyMark();
  if (mark === null && typeof history.state !== 'object') {
    return null;
  }
  navAt = mark ?? navAt + 1;
  if (mark === null) {
    history.replaceState({ sfNav: navAt }, '');
  }
  return navAt;
}

function openNewTicket(): void {
  if (ui.screen === 'new-ticket') {
    return;
  }
  // Use the visible board's filter and search when its URL has already changed to #new-ticket.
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
  byId('new-ticket').hidden = false;
  setHash();
  nt.flow.workspace = '';
  renderNewTicket();
  ntFirstField().focus();
}

// The form of a workspace that plans in Jira hides the title.
const ntFirstField = (): HTMLElement => byId(ntJiraPlan() ? 'ticket-issue' : 'ticket-title');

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

// Clearing a suggested key counts as editing the draft.
function ntHasDraft(): boolean {
  return ['ticket-title', 'ticket-request', 'ticket-done', 'ticket-issue'].some((id) => ntValue(id) !== '')
    || (nt.keyEdited && ntValue('ticket-key') !== (ticketFormRow()?.suggested_key ?? ''))
    || state.newImages.length > 0 || newImagesReading > 0;
}
const ntDirty = (): boolean => ui.screen === 'new-ticket' && ntHasDraft();

// Whether the page on screen asks before it is left, and its address without the "#".
const ntUnsaved = (): boolean => ntDirty() || settingsUnsaved();
const ntAddress = (): string => (ui.screen === 'settings' ? settingsHash() : 'new-ticket');

// Whether the page stays until the user answers. A question that stands holds it also when a save that
// was out has succeeded meanwhile and left nothing unsaved.
const ntHolds = (): boolean => nt.ask !== null || ntUnsaved();

// A click, a choice, a key or a created ticket's page that leaves the form goes through here; ntRoute
// asks for a change of address. from is what was clicked or chosen. While a question stands, go is
// dropped: the question wants its answer first.
function ntGuard(go: () => void, from: HTMLElement | null = null): void {
  if (!ntHolds()) {
    go();
  } else if (nt.ask === null) {
    ntAsk(go, 0, from);
  }
}

// A link of the page that leaves the form. The browser follows it only after Discard, so that Keep
// editing has no entry of the history to take back. Returns true when it was handled.
function ntLink(event: MouseEvent, link: HTMLAnchorElement): boolean {
  const href = link.getAttribute('href') ?? '';
  if (!href.startsWith('#') || event.defaultPrevented || browserClick(event) || link.target === '_blank' || ntHere(href.slice(1)) || !ntHolds()) {
    return false;
  }
  event.preventDefault();
  ntGuard(() => {
    location.hash = href;
  }, link);
  return true;
}

function ntHere(raw: string): boolean {
  try {
    return settingsAddress(decodeURIComponent(raw)) === ntAddress();
  } catch { // A malformed escape is the address of no form.
    return false;
  }
}

// Return true to keep the form on screen while the user decides whether to discard it.
// While the question stands, a further Back or Forward changes how far Keep editing goes to the form,
// and Discard opens the entry that is reached last. That can be another entry of the form's address.
// An address typed after a Back is a new entry in the place of all that followed, the form's too.
function ntRoute(raw: string): boolean {
  const fresh = historyMark() === null;
  const at = markEntry();
  if (fresh && at !== null && nt.mark !== null && at <= nt.mark) {
    nt.mark = null;
  }
  const here = ntHere(raw);
  const step = at !== null && nt.mark !== null ? nt.mark - at : here ? 0 : 'push';
  const stays = ntHolds() && !here;
  if (nt.ask !== null) {
    nt.ask.go = route;
    nt.ask.step = step;
    // Between popstate and hashchange the browser takes the focus away as it goes to the new address.
    if (!byId('nt-discard').contains(document.activeElement)) {
      byId('nt-keep').focus();
    }
  } else if (stays) {
    ntAsk(route, step);
  } else {
    nt.mark = at;
  }
  return stays;
}

// The browser's Back can ask while a menu of the bar is open. It closes first, so Escape answers the
// question, and its button stands for the entry that had the focus.
function ntAsk(go: () => void, step: NtAsk['step'], from: HTMLElement | null = null): void {
  closeHealth(false);
  closeSettingsMenu(byId('settings-menu').contains(document.activeElement));
  nt.ask = { go, focus: from ?? document.activeElement, step };
  const ticket = ui.screen === 'new-ticket';
  byId('nt-discard-title').textContent = ticket ? 'Discard this ticket?' : 'Discard unsaved settings?';
  byId('nt-discard-text').textContent = ticket ? 'What you typed and the screenshots are not saved anywhere yet.' : 'What you changed on this page is not saved yet.';
  byId('nt-discard').hidden = false;
  renderPlace();
  byId('nt-keep').focus();
}

function closeNtAsk(): void {
  nt.ask = null;
  byId('nt-discard').hidden = true;
  renderPlace();
}

// A window that became narrow or a changed form can hide what had the focus.
const ntInSight = (node: Element | null): node is HTMLElement => node !== null && 'focus' in node && node.closest('#new-ticket, #settings, #topbar') !== null
  && node.closest('[hidden]') === null && (typeof node.getClientRects !== 'function' || node.getClientRects().length > 0);

function ntKeep(): void {
  const ask = nt.ask;
  if (ask === null) {
    return;
  }
  closeNtAsk();
  const from = ask.focus !== null && hasDataset(ask.focus) ? settingsControl(ask.focus) : ask.focus;
  (ntInSight(from) && !isDisabled(from) ? from : ui.screen === 'settings' ? settingsFirstField() : ntFirstField()).focus();
  if (ask.step === 'push') {
    history.pushState(navMark(), '', `#${ntAddress()}`);
  } else if (ask.step !== 0) {
    history.go(ask.step);
  } else {
    // The entry in place is the form's, also when it is another one than the form was opened at.
    nt.mark = historyMark();
  }
}

// Invalidate the discarded draft so pending requests cannot open its ticket or fill the next draft.
function ntDiscard(): void {
  const ask = nt.ask;
  if (ask === null) {
    return;
  }
  closeNtAsk();
  if (ui.screen === 'settings') {
    discardSettings();
  } else {
    state.ticketSubmits += 1;
    state.openWhenListed = null;
    dropTicketFill();
    discardNewImages();
    ntClear();
    setSetupStatus('ticket-status', null);
  }
  ask.go();
}

// Detach image reads so the next draft can read files and a waiting Create can stop.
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

function ntClear(): void {
  for (const id of NT_SENT_FIELDS) {
    ntField(id).value = '';
    ntFieldError(id, null);
  }
  nt.keyEdited = false;
  nt.issue = '';
  ntFieldError('ticket-workflow', null);
  ntPicker.again = false;
  ntPicker.id = ntUsual();
  drawTicketWorkflows();
  renderNewTicket();
}

const NT_SENT_FIELDS = ['ticket-title', 'ticket-request', 'ticket-done', 'ticket-issue', 'ticket-key'] as const;
type NtSent = Readonly<Record<(typeof NT_SENT_FIELDS)[number], string>>;
const ntField = (id: string): HTMLInputElement | HTMLTextAreaElement => byIdAs(id, id === 'ticket-request' || id === 'ticket-done' ? 'textarea' : 'input');
const ntSent = (): NtSent => ({ 'ticket-title': ntField('ticket-title').value, 'ticket-request': ntField('ticket-request').value, 'ticket-done': ntField('ticket-done').value, 'ticket-issue': ntField('ticket-issue').value, 'ticket-key': ntField('ticket-key').value });

// Clear fields only if they match the values sent. Later edits belong to the next draft.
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

// Match src/setup.ts. Title length uses trimmed UTF-16 code units. Request length uses UTF-8 bytes.
const NT_MAX_TITLE = 200;
const NT_MAX_REQUEST_BYTES = 64 * 1024;

// Validate for unpaired surrogates first so this count matches the server's UTF-8 count.
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Match request validation in src/setup-ticket.ts. A blank request is valid.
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

function ntInput(): { workspace: string; ticket: string; title: string; request: string; outcome?: string; source: string } | null {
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
    problems.push(['ticket-title', ntDirect() ? 'Enter a title.' : 'Add a title: one line that says what changes.']);
  } else if (title.length > NT_MAX_TITLE) {
    problems.push(['ticket-title', `A title is at most ${NT_MAX_TITLE} characters; this one has ${title.length}.`]);
  } else if (/[\r\n\0]/.test(title)) {
    problems.push(['ticket-title', 'A title is one line, with no line break or NUL character.']);
  }
  const request = byIdAs('ticket-request', 'textarea').value;
  const outcome = ntDirect() ? ntField('ticket-done').value : undefined;
  const requestProblem = ntDirect() && request.trim() === '' ? 'Say what you want.' : ntRequestProblem(request);
  if (requestProblem !== null) problems.push(['ticket-request', requestProblem]);
  if (outcome !== undefined) {
    const problem = outcome.trim() === '' ? 'Say how you will see that it is done.' : ntRequestProblem(outcome);
    if (problem !== null) problems.push(['ticket-done', problem]);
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
  return { workspace, ticket, title, request, outcome, source };
}

function ntRefusal(error: unknown, workspace: string, source: string): void {
  const field = error instanceof ActionError ? ({
    ticket_workflow_changed: 'ticket-workflow', ticket_goal_invalid: 'ticket-request', ticket_outcome_invalid: 'ticket-done',
    ticket_exists: source, invalid_ticket: source, issue_key_invalid: source,
  } as Record<string, string>)[error.code] : undefined;
  if (field !== undefined && error instanceof ActionError) {
    setSetupStatus('ticket-status', { level: 'error', text: `Not created: ${error.message}` });
    if (field === 'ticket-workflow' && ticketFormRow()?.name !== workspace) {
      return; // Another workspace was chosen meanwhile, and its workflows were not refused.
    }
    ntFieldError(field, error.message);
    // The list is off until the refused request ends, and takes no focus then.
    byIdAs('ticket-workflow', 'fieldset').disabled = ntSending();
    // While the ticket was sent the user can have moved to the bar, or be asked about leaving.
    if (nt.ask === null && !onBar(document.activeElement)) {
      byId(field).focus();
    }
    if (field === 'ticket-workflow') void ntLoadFlow(workspace, true);
    return;
  }
  // The ticket may exist. A second press sends the same key, so it is refused and no second one is made.
  if (!(error instanceof ActionError) && source === 'ticket-key' && ticketFormRow()?.name === workspace) {
    nt.keyEdited = true;
  }
  setSetupStatus('ticket-status', error instanceof ActionError
    ? { level: 'error', text: `${error.code}: ${error.message}` }
    : { level: 'error', text: `The request failed (${errorMessage(error)}); it may have taken effect. The board refreshes on the next change; reload the page to see the current state.` });
}

// A refused workflow has to be chosen again, also when the list cannot be read.
const ntPicker: { id: string | null; choices: TicketWorkflowChoice[] | null; again: boolean } = { id: null, choices: null, again: false };
const ntNoChoice = (): boolean => (ntPicker.choices ?? []).every(({ problem }) => problem !== null);
const ntUsual = (): string | null => ntPicker.choices?.find((choice) => choice.default && choice.problem === null)?.id ?? null;
const ntDirect = (): boolean => ntPicker.choices?.find(({ id }) => id === ntPicker.id)?.code === false;
// Without a usable choice the form sends no workflow, and the workspace's usual one applies.
const ntCanCreate = (): boolean => ntPicker.id !== null || (!ntPicker.again && ntNoChoice());
const ntWorkflowBody = (): { workflow?: string } => ntPicker.id === null ? {} : { workflow: ntPicker.id };

// A form without an Implementer has no Jira: drop a read that still waits, as with a discarded draft.
function ntEndFill(): void {
  if (ntDirect() && state.setupPending.has('ticket-fill')) {
    dropTicketFill();
    setSetupStatus('ticket-status', null);
  }
}

function drawTicketWorkflows(): void {
  byId('ticket-workflows').replaceChildren(...(ntPicker.choices ?? []).map((choice) => {
    const card = el('label', 'nt-choice');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'ticket-workflow';
    radio.value = choice.id;
    radio.disabled = choice.problem !== null;
    radio.checked = ntPicker.id === choice.id && !radio.disabled;
    radio.addEventListener('change', () => {
      ntPicker.id = choice.id;
      ntPicker.again = false;
      ntEndFill();
      // The two forms need different fields.
      for (const id of [...NT_SENT_FIELDS, 'ticket-workflow']) {
        ntFieldError(id, null);
      }
      renderNewTicket();
    });
    const text = el('span');
    // The ID of a file with an invalid name is that file name.
    const title = el('b', '', choice.id.endsWith('.yaml') ? choice.id : wpHuman(choice.id));
    if (choice.default) title.append(' ', el('span', 'nt-default', 'the usual one'));
    text.append(title);
    if (choice.description !== '') text.append(el('span', '', choice.description));
    if (choice.problem !== null) text.append(el('span', 'nt-err', choice.problem));
    card.append(radio, text);
    return card;
  }));
}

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
  if (chosen !== '' && nt.flow.workspace !== chosen && ui.screen === 'new-ticket') {
    void ntLoadFlow(chosen);
  }
  // Check the selected workspace and issue together so an old Jira estimate cannot carry over.
  noteTicketPair();
  const row = ticketFormRow();
  const plan = ntJiraPlan();
  const jira = ntJira();
  const direct = ntDirect();
  const key = byIdAs('ticket-key', 'input');
  // The key that was sent stays until its answer comes: the ticket itself moves the suggestion on.
  if (!nt.keyEdited && !state.setupPending.has('ticket')) {
    key.value = row?.suggested_key ?? '';
  }
  byId('ticket-key-field').hidden = plan || (jira && ntValue('ticket-issue') !== '');
  byId('ticket-key-hint').hidden = nt.keyEdited || key.value === '';
  byId('ticket-issue-field').hidden = !plan && !jira;
  byId('ticket-fill').hidden = plan;
  byId('ticket-issue-hint').textContent = plan ? 'The Jira issue is the plan.' : 'Its key becomes the ticket\'s key. Fill from Jira reads its title and text into the form.';
  for (const id of ['ticket-title-field', 'ticket-request-field', 'ticket-plan']) {
    byId(id).hidden = plan;
  }
  for (const id of ['ticket-request-opt', 'ticket-image-hint', 'ticket-request-hint', 'ticket-kbd']) {
    byId(id).hidden = direct;
  }
  for (const id of ['ticket-planner', 'ticket-create']) {
    byId(id).hidden = plan || direct;
  }
  byId('ticket-done-field').hidden = !direct;
  byId('nt-code-path').hidden = direct;
  byId('ticket-goal-hint').hidden = !direct;
  byId('ticket-check').hidden = !plan;
  byId('ticket-plan').textContent = direct ? 'Create and start' : 'Create and plan';
  byIdAs('ticket-title', 'input').placeholder = direct ? 'What this ticket is about, in one line…' : 'What changes, in one line…';
  const request = byIdAs('ticket-request', 'textarea');
  request.required = direct;
  request.rows = direct ? 3 : 6;
  request.placeholder = direct ? 'Review the setup guide for steps that no longer work.' : 'What is wrong today, what you want instead, anything the planner should know…';
  request.setAttribute('aria-describedby', direct ? 'ticket-goal-hint ticket-request-error' : 'ticket-request-hint ticket-request-error');
  byIdAs('ticket-done', 'textarea').required = direct;
  byIdAs('ticket-done', 'textarea').placeholder = 'A revised guide with each setup step checked.';
  const lede = byId('nt-lede');
  lede.textContent = direct ? 'Choose a workflow and describe the result you want.' : 'Say what you want. A planner talks it through with you and writes the plan.';
  // A Fill that waits leaves the choice open: a form without an Implementer drops it.
  byIdAs('ticket-workflow', 'fieldset').disabled = ntSending();
  const off = rows.length === 0 || ntBusy() || !ntCanCreate();
  for (const id of ['ticket-plan', 'ticket-create', 'ticket-check', 'ticket-fill']) {
    byIdAs(id, 'button').disabled = off;
  }
  byId('ticket-kbd').textContent = plan ? 'Ctrl+Enter: create and check' : 'Ctrl+Enter: create and plan';
  const claude = byIdAs('owner-claude', 'input').checked;
  byId('ticket-actions-hint').textContent = direct ? 'Saves the plan and adds the ticket to the queue.' : plan
    ? 'Create and check saves the Jira issue as the plan and starts its check. Refresh on the ticket\'s page reads the issue again.'
    : !claude ? 'Create and plan opens ChatGPT in a new tab. Create only saves the ticket; you plan it later from its page.'
      : row?.auto_planner === true ? 'Create and plan starts a Claude planner session and opens the ticket\'s page. Create only does the same here: this workspace starts its planner on its own.'
        : 'Create and plan starts a Claude planner session and opens the ticket\'s page. Create only saves the ticket; you plan it later from its page.';
  const source = direct || row === undefined || row.planning_problem === null ? '' : `This workspace's workflow does not load, so New ticket plans with a planner session: ${row.planning_problem}`;
  byId('ticket-source').textContent = source;
  byId('ticket-source').hidden = source === '';
  renderNtNext();
}

async function ntLoadFlow(name: string, again = false): Promise<void> {
  const read = nt.flow.reads + 1;
  nt.flow = { workspace: name, data: 'reading', reads: read };
  ntPicker.choices = null;
  ntPicker.id = null;
  ntPicker.again = again;
  drawTicketWorkflows();
  const status = byId('ticket-workflow-status');
  const retry = byId('ticket-workflow-retry');
  retry.hidden = true;
  status.textContent = 'Reading workflows…';
  status.hidden = false;
  let data: WorkflowViewSelection | 'failed' = 'failed';
  let choices: TicketWorkflowChoice[] | null = null;
  try {
    const payload = await getJson(`api/workflows?workspace=${encodeURIComponent(name)}`);
    const selection = fieldOf(payload, 'selection');
    if (isRecord(selection) && selection.workspace === name) {
      data = selection as WorkflowViewSelection;
      const catalog = fieldOf(payload, 'ticket_workflows');
      if (Array.isArray(catalog)) choices = catalog as TicketWorkflowChoice[];
    }
  } catch { // A fetch or JSON error leaves the usual form available and offers another read.
  }
  if (read !== nt.flow.reads || ticketFormRow()?.name !== name) return;
  nt.flow.data = data;
  ntPicker.choices = choices;
  ntPicker.id = ntPicker.again ? null : ntUsual();
  ntEndFill();
  status.textContent = choices === null ? 'Workflows could not be read.' : '';
  status.hidden = choices !== null;
  retry.hidden = choices !== null && !(ntPicker.again && ntNoChoice());
  const focused = document.activeElement;
  drawTicketWorkflows();
  renderNewTicket();
  if (ui.screen === 'new-ticket' && nt.ask === null && focused !== null && focused.closest('#ticket-form') !== null && !ntInSight(focused)) {
    ntFirstField().focus();
  }
}

// Show automatic revision only when automatic checks are also on.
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

function ntApproval(): string | null {
  const mode = ntStages().find((stage) => stage.approval_mode !== null)?.approval_mode?.value;
  return mode === 'required' ? 'Approval required before Start or Force.'
    : mode === 'advisory' ? 'Approval is optional. The queue can start without it.' : null;
}

function ntStages(): WorkflowViewPlanningStage[] {
  const flow = nt.flow.data;
  return typeof flow === 'object' && flow.state === 'ok' ? flow.planning?.stages ?? [] : [];
}

function renderNtNext(): void {
  const row = ticketFormRow();
  const policy = ntPolicy();
  const known = ntApproval();
  const plan = ntJiraPlan();
  const planner = byIdAs('owner-claude', 'input').checked ? 'Claude' : 'ChatGPT';
  const direct = ntDirect();
  const reading = nt.flow.data === 'reading';
  const approval = reading ? 'Reading the workspace\'s workflow…' : known ?? 'Whether it needs approval is not known here: see Workflows.';
  const checker = reading ? 'Reading the workspace\'s workflow…'
    : policy === null ? (known === null ? 'Who checks its plans and whether it needs approval are not known here: see Workflows.' : `Who checks its plans is not known here: see Workflows. ${known}`)
      : policy.automatic ? `${policy.checker} checks its plans. ${policy.revision} ${approval}`
        : `${policy.checker} checks its plans. Automatic checks are off. You can check manually. ${policy.revision} ${approval}`;
  byId('new-ticket-checker').textContent = row === undefined ? '' : checker;
  byId('nt-next-for').textContent = row === undefined ? 'Register a workspace first, under Settings.' : `For ${row.name}, ${direct ? wpHuman(ntPicker.id!) : plan ? 'planned in Jira' : `planned by ${planner}`}.`;
  const steps: Array<{ title: string; text: string; tokens: WpToken[]; you: boolean }> = [
    plan ? { title: 'The Jira issue is the plan', text: 'Create and check saves the issue as the Task file. Refresh on its page reads it again.', tokens: ['you'], you: true }
      : { title: `You and ${planner} talk it through`, text: `${planner} asks you questions${planner === 'Claude' ? ', may build a prototype,' : ''} then writes the plan.`, tokens: ['you', planner === 'Claude' ? 'claude' : 'chatgpt'], you: true },
    policy === null ? { title: 'The plan is checked', text: reading ? 'Reading the workspace\'s workflow…' : 'Who checks it is not known here: see Workflows.', tokens: ['factory'], you: false }
      : { title: `${policy.checker} checks the plan`, text: policy.automatic ? policy.revision : `Automatic checks are off. You can check manually. ${policy.revision}`, tokens: policy.tokens, you: false },
    { title: 'It waits in the queue', text: `${approval} It starts on its own when a slot is free and the Tasks it needs have landed or completed without a change.`, tokens: ['factory'], you: false },
    { title: 'The factory builds it', text: 'The Implementer writes the change, Claude and Codex review it, and the factory writes the MR text.', tokens: ['impl', 'claude', 'codex'], you: false },
    row?.auto_land === true ? { title: 'It lands on main', text: 'The factory lands it after the checks pass.', tokens: ['factory'], you: false }
      : { title: 'You review and push', text: 'The branch comes back to you to approve and push.', tokens: ['you'], you: true },
  ];
  const shown = direct ? [
    steps[1]!,
    steps[2]!,
    { title: 'The workflow runs', text: 'Its steps read the saved goal and outcome.', tokens: ['factory'] as WpToken[], you: false },
  ] : steps;
  byId('nt-rail').replaceChildren(...shown.map((step, index) => {
    const item = el('li', `nt-step wp-a-${step.tokens[0] ?? 'other'}${step.you ? ' you' : ''}`);
    const body = el('div', 'nt-step-body');
    const tags = el('span', 'nt-tags');
    tags.append(...wpDistinct(step.tokens.map((token) => ({ name: WP_ACTOR_NAMES[token], token }))).map((actor) => el('span', `wp-tag wp-a-${actor.token}`, actor.name)));
    body.append(el('b', '', step.title), tags, el('p', '', step.text));
    item.append(el('span', 'nt-num', String(index + 1)), body);
    return item;
  }));
}

const WP_ACTOR_NAMES: Readonly<Record<WpToken, string>> = { you: 'You', chatgpt: 'ChatGPT', claude: 'Claude', codex: 'Codex', impl: 'Implementer', factory: 'Factory', other: 'Other' };

// Return true to stop the dashboard's key handler from acting on the same keystroke.
function ntKey(event: KeyboardEvent, target: HTMLElement | null): boolean {
  if (nt.ask !== null) {
    if (event.key === 'Escape') {
      event.preventDefault();
      ntKeep();
      return true;
    }
    return false;
  }
  if (ui.screen !== 'new-ticket') {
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

// Clear the picker so choosing the same file fires change again.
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

// Suppress native submission so plain Enter in a field cannot create a ticket.
function initNewTicket(): void {
  byId('ticket-form').addEventListener('submit', (event) => event.preventDefault());
  byId('ticket-plan').addEventListener('click', () => void submitTicket(true));
  byId('ticket-create').addEventListener('click', () => void submitTicket(false));
  byId('ticket-check').addEventListener('click', () => void submitJiraPlan());
  byId('ticket-fill').addEventListener('click', () => void fillTicketFromIssue());
  byId('ticket-workflow-retry').addEventListener('click', () => {
    byId('ticket-workflow').focus();
    void ntLoadFlow(byIdAs('ticket-workspace', 'select').value, ntPicker.again);
  });
  byId('ticket-workspace').addEventListener('change', () => {
    for (const id of [...NT_SENT_FIELDS, 'ticket-workflow']) {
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
  byId('ticket-done').addEventListener('input', () => ntFieldError('ticket-done', null));
  for (const id of ['owner-chatgpt', 'owner-claude']) {
    byId(id).addEventListener('change', renderNewTicket);
  }
  byId('nt-cancel').addEventListener('click', ntCancel);
  byId('nt-open-workspaces').addEventListener('click', () => ntGuard(openSettings));
  byId('nt-open-workflow').addEventListener('click', () => ntGuard(openWorkflow));
  byId('nt-keep').addEventListener('click', ntKeep);
  byId('nt-discard-ok').addEventListener('click', ntDiscard);
}

function tkSourceCard(key: string, source: string, s: TicketEditor): HTMLElement {
  const refreshing = state.setupPending.has(`refresh:${key}`);
  const refresh = button('btn small', refreshing ? 'Refreshing…' : 'Refresh', { tk: 'refresh' });
  refresh.disabled = refreshing || s.conflict;
  refresh.setAttribute('title', 'Read the Jira issue again and save what changed');
  const link = el('div', 'md');
  link.append(tabLink('fs13 mono', source, source));
  const row = el('div', 'row');
  row.append(refresh);
  return tkCard('Jira source', 'The plan is a copy of this Jira issue. Refresh reads it again: a change is a new revision, so its check and approval start over. Your notes outside the copied part and the images stay.', link, row);
}

// Send the editor's base SHA so the server can refuse to refresh over a newer file.
// If edits are pending when the file arrives, Preview shows the refresh and Save waits for Reload.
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

function tkRefreshedNotice(): HTMLElement {
  const line = el('div', 'notline bad');
  line.append(el('span', 'err-text fs13', 'The Jira issue was refreshed: Preview shows the refreshed Task file, and Save is off until you Reload. Copy your edits from Edit first: Reload replaces them. '),
    button('btn small', 'Reload', { tk: 'reload' }));
  return line;
}
