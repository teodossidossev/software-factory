// workflows.js, the page Workflows at #workflows: the registered workspaces with the workflows that
// their tickets can have. A name leads to the page of that workflow (workflow-file.ts). New ticket
// shows the same names and marks, so its choices are drawn here, and so is what it does with the
// workflow that a row of the page asks for.
'use strict';

// reads numbers the reads, so that a reply is dropped once another read began or the page was left.
// registered: the registered names that the last read goes with, null while the page did not know them.
// filter: the workspace choice that the page shows.
// kept: a read is under way behind the rows of the last one. asked: a person asked for the read under way.
const wfl: { data: WorkflowListPayload | 'reading' | 'failed'; reads: number; registered: string | null; filter: string; kept: boolean; asked: boolean } = {
  data: 'reading', reads: 0, registered: null, filter: '', kept: false, asked: false,
};

const wflNames = (names: readonly string[]): string => [...names].sort().join('\n');
const wflRegistered = (): string | null => (state.workspaces === null ? null : wflNames(state.workspaces.map(({ name }) => name)));

// Whether the last read belongs to other registered names than the page knows. A read that began
// before the page knew any is held against the first names once it has its answer, whichever of the
// two comes first. The read after it goes with known names, so this asks for one read at most.
function wflOutdated(): boolean {
  const names = wflRegistered();
  if (names === null || (wfl.registered === null && wfl.data === 'reading')) {
    return false;
  }
  if (wfl.registered === null) {
    wfl.registered = typeof wfl.data === 'object' ? wflNames(wfl.data.workspaces.map(({ workspace }) => workspace)) : names;
  }
  return names !== wfl.registered;
}

// replace is for an address that is in the history already.
function openWorkflows(replace = false): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'workflows';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('workflows').hidden = false;
  void readWorkflowList();
  setHash(replace);
  focusHeading('workflows');
}

// A reply under way is dropped.
function leaveWorkflows(): void {
  wfl.reads += 1;
  wfl.kept = false;
  wfl.asked = false;
  wfdLeave();
}

// keep leaves the rows that are there until the answer comes. asked: a person asked for this read; one
// that takes its place counts as asked for too. Every read waits for a bounded time: until it ends, the
// page can hide what a change of a default or a deletion left to say or to reload.
async function readWorkflowList({ keep = false, asked = false } = {}): Promise<void> {
  wfl.reads += 1;
  const read = wfl.reads;
  wfl.kept = keep && typeof wfl.data === 'object';
  wfl.asked ||= asked;
  if (!wfl.kept) {
    wfl.data = 'reading';
  }
  wfl.registered = wflRegistered();
  drawWorkflowList();
  const data = await wflFetch();
  if (read !== wfl.reads) {
    return;
  }
  wfl.data = data;
  wfl.kept = false;
  if (wflOutdated()) {
    void readWorkflowList();
    return;
  }
  wfdListRead(wfl.asked);
  wfl.asked = false;
  drawWorkflowList();
  wfeReturned();
}

async function wflFetch(): Promise<WorkflowListPayload | 'failed'> {
  try {
    const payload = await edAnswer(getJson('api/workflow-list'));
    return Array.isArray(fieldOf(payload, 'workspaces')) ? payload as WorkflowListPayload : 'failed';
  } catch { // A fetch or JSON error, or no answer in time: the page says that the read failed and offers another one.
    return 'failed';
  }
}

// The names in use in one workspace, for a new workflow (workflow-file-start.ts).
async function wflRows(workspace: string): Promise<WorkflowListRow[] | 'failed' | 'unregistered'> {
  const data = await wflFetch();
  if (data === 'failed') {
    return data;
  }
  const found = data.workspaces.find((each) => each.workspace === workspace);
  return found === undefined ? 'unregistered' : found.rows ?? 'failed';
}

// After every redraw of the bar. A workspace that was added or removed asks for a new read, and
// another choice for another part of the answer. Else the page stays as it is, with its focus.
// The minute read of the workspaces redraws the bar and no form, so a form that a row opened learns
// here too that its workspace is gone, or that there is one to read.
function followWorkflows(): void {
  if (ui.screen === 'new-ticket' && (ntRowGone() || ntRowUnread())) {
    renderNewTicket();
  }
  if (ui.screen !== 'workflows') {
    return;
  }
  if (wflOutdated()) {
    void readWorkflowList();
  } else if (wfl.filter !== state.filter) {
    drawWorkflowList();
  }
}

// What had the focus keeps it when it is still there.
function drawWorkflowList(): void {
  const { data } = wfl;
  wfl.filter = state.filter;
  wfdFollow();
  const status = byId('workflows-status');
  setText(status, data === 'reading' || (wfl.kept && wfl.asked) ? 'Reading workflows…' : data === 'failed' ? 'Workflows could not be read.' : '');
  status.hidden = status.textContent === '';
  status.className = data === 'failed' ? 'err-text fs13' : 'muted fs13';
  const list = byId('workflows-list');
  const active = document.activeElement;
  const held = active !== null && list.contains(active) && hasDataset(active) ? active.dataset.wfl ?? '' : null;
  list.replaceChildren(...(typeof data === 'object' ? wflSections(data) : data === 'failed' ? [...wfdLoose(() => true), wflRetry()] : []));
  if (held !== null) {
    wflFocus(held);
  }
}

// Focuses what has this key, else the name of the workflow in the same row, else the heading of its
// workspace, else the page's. A new default moves to the top of its list, so its name is scrolled into
// view, and so is a heading.
function wflFocus(key: string): void {
  const keyed = [...byId('workflows-list').querySelectorAll<HTMLElement>('[data-wfl]')];
  const find = (wanted: string): HTMLElement | undefined => keyed.find((node) => node.dataset.wfl === wanted);
  const row = key.slice(key.indexOf(' '));
  const [, workspace = ''] = key.split(' ');
  const same = find(key);
  if (same !== undefined) {
    same.focus({ preventScroll: true });
  } else {
    (find(`settings${row}`) ?? find(`open${row}`) ?? find(`section ${workspace}`) ?? byId('workflows').querySelector<HTMLElement>('h2'))?.focus();
  }
}

function wflRetry(): HTMLElement {
  const again = button('btn', 'Try again', { wfl: 'again' });
  again.addEventListener('click', () => void readWorkflowList({ asked: true }));
  return again;
}

function wflSections({ workspaces }: WorkflowListPayload): HTMLElement[] {
  const { filter } = wfl;
  if (filter === '' || workspaces.length === 0) {
    // What a change of a default or a deletion left to say or to reload stays there when its workspace is not in the answer.
    const omitted = wfdLoose((place) => !workspaces.some(({ workspace }) => workspace === place.workspace));
    return [...omitted, ...(workspaces.length === 0 ? [el('p', '', 'No workspace is registered: add one under Workspaces.')] : [wflShared(), ...workspaces.map(wflSection)])];
  }
  // An answer without the chosen workspace says nothing about its workflows.
  return [wflSection(workspaces.find(({ workspace }) => workspace === filter) ?? { workspace: filter, rows: null })];
}

function wflLink(text: string, address: string, key: string): HTMLAnchorElement {
  const link = el('a', '', text);
  link.setAttribute('href', address);
  link.dataset.wfl = key;
  return link;
}
const wflSettings = (workspace: string): string => `#workflow?${new URLSearchParams({ ws: workspace }).toString()}`;
const wflFile = (workspace: string, id: string): string => `#workflows?${new URLSearchParams({ ws: workspace, id }).toString()}`;

function wflShared(): HTMLElement {
  const section = el('section', 'wfl-sec');
  const line = el('p', 'wfl-shared');
  line.append(wflLink('Settings for all workspaces', wflSettings(WP_ALL), 'shared'), el('span', 'muted', 'These settings hold for workspaces that use them.'));
  section.append(el('h3', '', 'All workspaces'), line);
  return section;
}

function wflSection({ workspace, rows }: WorkflowListPayload['workspaces'][number]): HTMLElement {
  const section = el('section', 'wfl-sec');
  const title = el('h3');
  title.setAttribute('tabindex', '-1');
  title.dataset.wfl = `section ${workspace}`;
  title.append(wsDot(workspace), workspace);
  const ways = el('div', 'wfl-new');
  for (const [mode, text, name] of [['new', 'New workflow', `New workflow in ${workspace}`], ['import', 'Import', `Import a workflow into ${workspace}`]] as const) {
    const link = wfsLink('btn small', text, workspace, mode);
    link.setAttribute('aria-label', name);
    link.dataset.wfl = `${mode} ${workspace}`;
    ways.append(link);
  }
  const head = el('div', 'wfl-head');
  head.append(title, ways);
  section.append(head);
  if (rows === null) {
    section.append(el('p', 'err-text', 'This workspace\'s workflows could not be read.'), ...wfdLoose((place) => place.workspace === workspace));
    return section;
  }
  const list = el('ul', 'wfl-rows');
  list.append(...rows.flatMap((row) => [wflRow(workspace, row), ...wfdUnder((place) => wfdAt(place, { workspace, id: row.id }))]));
  section.append(...wfdLoose((place) => place.workspace === workspace && !rows.some(({ id }) => id === place.id)), list);
  return section;
}

// Where a workflow comes from. A file that cannot be read has no day, and one with an invalid name
// has only its problem.
function wflSource({ source, changed_at, follows_default }: WorkflowListRow): string | null {
  if (source === 'template') {
    return 'comes with the factory';
  }
  return changed_at === null ? null : `${follows_default ? 'Starts from the default · ' : ''}Changed ${glDay(localTime(changed_at).slice(0, 10), true)}`;
}

function wflRow(workspace: string, row: WorkflowListRow): HTMLElement {
  const item = el('li', 'wfl-row');
  const about = el('div', 'wfl-about');
  const name = workflowName(row);
  const key = (what: string): string => `${what} ${workspace} ${row.id}`;
  about.append(workflowTitle(row, row.default ? wflLink(name, wflSettings(workspace), key('settings')) : row.source === 'invalid-name' ? name : wflLink(name, wflFile(workspace, row.id), key('open'))));
  if (row.description !== '') {
    about.append(el('span', '', row.description));
  }
  if (row.problem !== null) {
    about.append(el('span', 'nt-err', row.problem));
  }
  const source = wflSource(row);
  if (source !== null) {
    about.append(el('span', 'muted fs12', source));
  }
  item.append(about);
  const actions = el('div', 'wfl-acts');
  if (row.problem === null) {
    const create = button('btn small', 'New ticket', { wfl: key('ticket') });
    create.setAttribute('aria-label', `New ticket with ${name} in ${workspace}`);
    create.addEventListener('click', () => openNewTicket({ workspace, id: row.id }));
    actions.append(create, ...wfdAction('default', workspace, row));
  }
  if (row.exportable) {
    const link = el('a', 'btn small', 'Export');
    link.setAttribute('href', `api/workflow-export?${new URLSearchParams({ workspace, id: row.id }).toString()}`);
    link.setAttribute('download', '');
    link.setAttribute('aria-label', `Export ${name} from ${workspace}`);
    link.dataset.wfl = key('export');
    actions.append(link);
  }
  actions.append(...wfdAction('delete', workspace, row));
  if (actions.children.length > 0) {
    item.append(actions);
  }
  return item;
}

// The names and marks of the pages. The ID of a file with an invalid name is that file name.
const workflowName = ({ id }: Pick<TicketWorkflowChoice, 'id'>): string => (id.endsWith('.yaml') ? id : wpHuman(id));

function workflowTitle(choice: TicketWorkflowChoice, name: Node | string): HTMLElement {
  const title = el('b');
  title.append(name);
  if (choice.default) {
    title.append(' ', el('span', 'nt-default', 'default'));
  }
  return title;
}

// New ticket

// A form that a row of the list opened. It creates nothing while no workflow is selected, while a form
// opened without a workflow falls back to the workspace's usual one.
// The pair: the row's workspace and workflow, until the person changes the workspace. 'lost': its
// workspace is no longer registered, and nothing is selected until the person chooses. 'free': the
// person changed the workspace, or chose after 'lost'. null: a form opened without a workflow.
interface WorkflowPair { workspace: string; id: string }
const ntRow: { asked: WorkflowPair | 'lost' | 'free' | null } = { asked: null };
const NT_CHOICE_GONE = 'The selected workflow changed or is unavailable. Choose a workflow again.';

const ntRowPair = (): WorkflowPair | null => (typeof ntRow.asked === 'object' ? ntRow.asked : null);
const ntRowWaits = (): boolean => ntRow.asked !== null && ntPicker.id === null;
// Whether the workspace that a row's form asks for or reads is no longer registered.
const ntRowGone = (): boolean => {
  const workspace = ntRowPair()?.workspace ?? nt.flow.workspace;
  return ntRow.asked !== null && workspace !== '' && state.workspaces !== null && !state.workspaces.some(({ name }) => name === workspace);
};
// Whether a workspace is there to read for a form that a row opened when there was none.
const ntRowUnread = (): boolean => ntRow.asked !== null && nt.flow.workspace === '' && (state.workspaces ?? []).length > 0;

// The person's change of the workspace drops the pair, and that workspace's usual workflow is next.
function ntRowFree(): void {
  if (ntRow.asked !== null) {
    ntRow.asked = 'free';
  }
}

// Drops the read of a workspace that is no longer registered, and the pair with it. The form then shows
// another workspace, whose workflow of the same ID is another one, or none until one is registered.
function ntRowFollow(): void {
  if (!ntRowGone()) {
    return;
  }
  if (ntRowPair() !== null) {
    ntRow.asked = 'lost';
  }
  const lost = ntRow.asked === 'lost';
  ntFlowReading('', lost);
  nt.flow.data = 'failed';
  byId('ticket-workflow-status').hidden = true;
  ntFieldError('ticket-workflow', lost ? NT_CHOICE_GONE : null);
}

// The choice after a read: the row's workflow while it can be used, else the workspace's usual one.
function ntReadChoice(): string | null {
  const pair = ntRowPair();
  if (ntPicker.choices === null || ntPicker.again) {
    return null;
  }
  if (pair === null) {
    return ntUsual();
  }
  if (ntPicker.choices.some(({ id, problem }) => id === pair.id && problem === null)) {
    return pair.id;
  }
  ntPicker.again = true;
  ntFieldError('ticket-workflow', NT_CHOICE_GONE);
  return null;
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
      if (ntRow.asked === 'lost') {
        ntRow.asked = 'free';
      }
      ntEndFill();
      // The two forms need different fields.
      for (const id of [...NT_SENT_FIELDS, 'ticket-workflow']) {
        ntFieldError(id, null);
      }
      renderNewTicket();
    });
    const text = el('span');
    text.append(workflowTitle(choice, workflowName(choice)));
    if (choice.description !== '') text.append(el('span', '', choice.description));
    if (choice.problem !== null) text.append(el('span', 'nt-err', choice.problem));
    card.append(radio, text);
    return card;
  }));
}
