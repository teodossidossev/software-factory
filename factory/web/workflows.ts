// workflows.js, the page Workflows at #workflows: the workflows that the tickets of the registered
// workspaces can have, the user's own under their workspaces and then each one of the factory once. A
// name leads to the page of that workflow (workflow-file.ts). New ticket shows the same names and marks,
// so its choices are read and drawn here, and so is what it does with the workflow that a row of the page
// asks for. The next steps that it says from them are here too.
'use strict';

// reads numbers the reads, so that a reply is dropped once another read began or the page was left.
// registered: the registered names that the last read goes with, null while the page did not know them.
// filter: the workspace choice that the page shows.
// target: the workspace chosen for New workflow and Import, null for the first one that the page shows.
// kept: a read is under way behind the rows of the last one. asked: a person asked for the read under way.
const wfl: { data: WorkflowListPayload | 'reading' | 'failed'; reads: number; registered: string | null; filter: string; target: string | null; kept: boolean; asked: boolean } = {
  data: 'reading', reads: 0, registered: null, filter: '', target: null, kept: false, asked: false,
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
  wfl.target = null;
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
  if (wfl.filter !== state.filter) {
    wfl.filter = state.filter;
    wfl.target = null;
  }
  wfdFollow();
  const status = byId('workflows-status');
  setText(status, data === 'reading' || (wfl.kept && wfl.asked) ? 'Reading workflows…' : data === 'failed' ? 'Workflows could not be read.' : '');
  status.hidden = status.textContent === '';
  status.className = data === 'failed' ? 'err-text fs13' : 'muted fs13';
  const list = byId('workflows-list');
  const active = document.activeElement;
  const held = active !== null && list.contains(active) && hasDataset(active) ? active : null;
  const card = held === null || held.closest('.wfl-row') === null ? null : wflCardOf(held);
  const beside = held === null ? null : wflBeside(held);
  list.replaceChildren(...(typeof data === 'object' ? wflSections(data) : data === 'failed' ? [...wfdLoose(() => true), wflRetry()] : []));
  if (wfd.more !== null && wfdMoreOf(wfd.more) === undefined) {
    wfd.more = null;
  }
  if (held !== null) {
    wflFocus(held.dataset.wfl ?? '', card, beside);
  }
}

// The rows right before and after the one that a control stands in or under. Outside the rows both are ''.
function wflBeside(control: HTMLElement): [string | undefined, string | undefined] {
  const nodes = [...byId('workflows-list').querySelectorAll<HTMLElement>('.wfl-row, .wfl-rows [data-wfl]')];
  const isRow = (node: HTMLElement): boolean => node.classList.contains('wfl-row');
  const count = nodes.slice(0, nodes.indexOf(control) + 1).filter(isRow).length;
  const rows = nodes.filter(isRow);
  return count === 0 ? ['', ''] : [rows[count - 2]?.dataset.place, rows[count]?.dataset.place];
}

// The card that a control stands in: the user's own workflows or those of the factory.
const wflCardOf = (node: HTMLElement): string | null => node.closest<HTMLElement>('.wfl-sec')?.dataset.card ?? null;
// The actions that stand in the menu More of a row, unless one is the only one there.
const WFL_MENU: readonly string[] = ['export', 'default', 'delete'];

// Focuses what has this key and is in sight, for an action in a closed menu its More. Else the name of the
// workflow in the same row, else the heading of its workspace, else the page's. card is the one that the
// focused row stood in: a row in the other card is another workflow with the same ID, so its name takes
// the focus. beside names the rows that were beside the focused one before a redraw. When both are other
// ones, the row moved and is scrolled into view. When one is the same, the scroll position stays.
function wflFocus(key: string, card: string | null = null, beside: ReturnType<typeof wflBeside> | null = null): void {
  const keyed = [...byId('workflows-list').querySelectorAll<HTMLElement>('[data-wfl]')].filter((node) => node.closest('[hidden]') === null);
  const find = (wanted: string): HTMLElement | undefined => keyed.find((node) => node.dataset.wfl === wanted);
  const row = key.slice(key.indexOf(' '));
  const [what = '', workspace = ''] = key.split(' ');
  const same = find(key) ?? (WFL_MENU.includes(what) ? find(`more${row}`) : undefined);
  if (same !== undefined && (card === null || wflCardOf(same) === card)) {
    const [before, after] = wflBeside(same);
    same.focus({ preventScroll: beside === null || before === beside[0] || after === beside[1] });
    return;
  }
  wfdMoreClose(false);
  (find(`settings${row}`) ?? find(`open${row}`) ?? find(`section ${workspace}`) ?? byId('workflows').querySelector<HTMLElement>('h2'))?.focus();
}

function wflRetry(): HTMLElement {
  const again = button('btn', 'Try again', { wfl: 'again' });
  again.addEventListener('click', () => void readWorkflowList({ asked: true }));
  return again;
}

type WflPlace = WorkflowListPayload['workspaces'][number];

function wflSections({ workspaces }: WorkflowListPayload): HTMLElement[] {
  const { filter } = wfl;
  if (!workspaces.some(({ workspace }) => workspace === wfl.target)) {
    wfl.target = null;
  }
  if (workspaces.length === 0) {
    return [...wfdLoose(() => true), el('p', '', 'No workspace is registered: add one under Workspaces.')];
  }
  // An answer without the chosen workspace says nothing about its workflows.
  const shown = filter === '' ? workspaces : [workspaces.find(({ workspace }) => workspace === filter) ?? { workspace: filter, rows: null }];
  // What a change of a default or a deletion left to say or to reload stands above the groups when its row is gone.
  const loose = wfdLoose((place) => (filter === '' || filter === place.workspace)
    && !shown.some(({ workspace, rows }) => workspace === place.workspace && rows?.some(({ id }) => id === place.id) === true));
  return [wflBar(shown.map(({ workspace }) => workspace)), ...loose, ...wflOwn(shown), ...wflFactory(shown)];
}

// The ways to a new workflow with the workspace that they are for, and the shared settings.
function wflBar(names: readonly string[]): HTMLElement {
  const bar = el('div', 'wfl-bar');
  const ways = ([['new', 'New workflow', 'New workflow in'], ['import', 'Import', 'Import a workflow into']] as const).map(([mode, text, name]) => {
    const link = wfsLink('btn', text, '', mode);
    link.dataset.wfl = mode;
    return { link, mode, name };
  });
  const aim = (workspace: string): void => {
    for (const { link, mode, name } of ways) {
      link.setAttribute('href', `#${wfsHash(workspace, mode)}`);
      link.setAttribute('aria-label', `${name} ${workspace}`);
    }
  };
  const target = wfl.target ?? names[0]!;
  aim(target);
  const place = el('span', 'wfl-in', 'in');
  bar.append(...ways.map(({ link }) => link), place, wflLink(WF_SHARED_NAME, wflSettings(WP_ALL), 'shared'));
  if (names.length === 1) {
    place.append(el('span', 'wfl-for', target));
  } else {
    const pick = el('select', 'dg-pick');
    pick.setAttribute('aria-label', 'Workspace for New workflow and Import');
    pick.dataset.wfl = 'pick';
    pick.append(...names.map((name) => {
      const option = el('option', '', name);
      option.value = name;
      return option;
    }));
    pick.value = target;
    pick.addEventListener('change', () => {
      wfl.target = pick.value;
      aim(pick.value);
    });
    place.append(pick);
  }
  return bar;
}

function wflCard(card: 'own' | 'factory', title: string, content: readonly HTMLElement[]): HTMLElement[] {
  if (content.length === 0) {
    return [];
  }
  const section = el('section', 'wfl-sec');
  section.dataset.card = card;
  section.append(el('h3', '', title), ...content);
  return [section];
}

function wflLink(text: string, address: string, key: string): HTMLAnchorElement {
  const link = el('a', '', text);
  link.setAttribute('href', address);
  link.dataset.wfl = key;
  return link;
}
const wflSettings = (workspace: string): string => `#workflow?${new URLSearchParams({ ws: workspace }).toString()}`;
const wflFile = (workspace: string, id: string): string => `#workflows?${new URLSearchParams({ ws: workspace, id }).toString()}`;

// The user's own workflows under their workspaces. A workspace of which no row is the default, because
// its settings or its list cannot be read, stands here too, with the way to its settings.
function wflOwn(shown: readonly WflPlace[]): HTMLElement[] {
  return wflCard('own', 'Your own', shown.flatMap(({ workspace, rows }) => {
    const own = rows?.filter(({ source }) => source !== 'template') ?? [];
    const unread = rows?.some((row) => row.default) !== true;
    if (own.length === 0 && !unread) {
      return [];
    }
    const group = el('div', 'wfl-group');
    const title = el('h4');
    title.setAttribute('tabindex', '-1');
    title.dataset.wfl = `section ${workspace}`;
    title.append(wsDot(workspace), workspace);
    group.append(title);
    if (unread) {
      const line = el('p');
      line.append(wflLink(wfSettingsName(workspace, undefined), wflSettings(workspace), `settings ${workspace}`));
      group.append(line);
    }
    if (rows === null) {
      group.append(el('p', 'err-text', 'This workspace\'s workflows could not be read.'));
    } else if (own.length > 0) {
      group.append(wflLines(own.map((row) => ({ workspace, row, about: wflAbout(workspace, row) }))));
    }
    return [group];
  }));
}

// Each workflow of the factory once, with the first description that the list gives, and a line for each
// workspace that offers it.
function wflFactory(shown: readonly WflPlace[]): HTMLElement[] {
  const offers = shown.flatMap(({ workspace, rows }) => (rows ?? []).filter(({ source }) => source === 'template').map((row) => ({ workspace, row })));
  return wflCard('factory', 'Comes with the factory', [...new Set(offers.map(({ row }) => row.id))].map((id) => {
    const lines = offers.filter(({ row }) => row.id === id);
    const everywhere = lines.every(({ row }) => row.default);
    const description = lines.find(({ row }) => row.description !== '')?.row.description ?? '';
    const entry = el('div', 'wfl-entry');
    entry.append(workflowTitle({ ...lines[0]!.row, default: everywhere }, workflowName({ id })));
    if (description !== '') {
      entry.append(el('span', '', description));
    }
    const byDefault = [...lines.filter(({ row }) => row.default), ...lines.filter(({ row }) => !row.default)];
    entry.append(wflLines(byDefault.map(({ workspace, row }) => ({ workspace, row, about: wflOffer(workspace, row, everywhere, description) }))));
    return entry;
  }));
}

// The rows with their actions, and under each what its actions ask and say.
function wflLines(lines: ReadonlyArray<{ workspace: string; row: WorkflowListRow; about: HTMLElement }>): HTMLElement {
  const list = el('ul', 'wfl-rows');
  list.append(...lines.flatMap(({ workspace, row, about }) => {
    const item = el('li', 'wfl-row');
    item.dataset.place = `${workspace} ${row.id}`;
    item.append(about, ...wflActs(workspace, row));
    return [item, ...wfdUnder((place) => wfdAt(place, { workspace, id: row.id }))];
  }));
  return list;
}

// The way to one workflow: a default opens the settings of its workspace, whose name the link then has for
// a screen reader.
function wflWay(workspace: string, row: WorkflowListRow, text: string): HTMLElement {
  const link = row.default ? wflLink(text, wflSettings(workspace), `settings ${workspace} ${row.id}`) : wflLink(text, wflFile(workspace, row.id), `open ${workspace} ${row.id}`);
  if (row.default || text === workspace) {
    link.setAttribute('aria-label', wfSettingsName(workspace, row.id));
  }
  return link;
}

function wflAbout(workspace: string, row: WorkflowListRow): HTMLElement {
  const about = el('div', 'wfl-about');
  const name = workflowName(row);
  about.append(workflowTitle(row, row.source === 'invalid-name' ? name : wflWay(workspace, row, name)), ...wflSays(row, row.description));
  if (row.follows_default) {
    about.append(el('span', 'muted fs12', 'Starts from the default'));
  }
  return about;
}

// The line of a workspace under a workflow of the factory. description is the one that stands above.
function wflOffer(workspace: string, row: WorkflowListRow, everywhere: boolean, description: string): HTMLElement {
  const about = el('div', 'wfl-about');
  const way = el('span', '', row.default ? 'Its settings in ' : 'In ');
  way.append(wflWay(workspace, row, workspace));
  if (row.default && !everywhere) {
    way.append(' ', el('span', 'nt-default', 'default'));
  }
  about.append(way, ...wflSays(row, row.description === description ? '' : row.description));
  return about;
}

const wflSays = ({ problem }: WorkflowListRow, description: string): HTMLElement[] =>
  [...(description === '' ? [] : [el('span', '', description)]), ...(problem === null ? [] : [el('span', 'nt-err', problem)])];

// New ticket stands in the row. The other actions stand behind More, one that is alone in the row too.
function wflActs(workspace: string, row: WorkflowListRow): HTMLElement[] {
  const place = { workspace, id: row.id };
  const actions = [...wflExport(workspace, row), ...wfdAction('default', workspace, row), ...wfdAction('delete', workspace, row)];
  const node = el('div', 'wfl-acts');
  if (row.problem === null) {
    const create = button('btn small', 'New ticket', { wfl: `ticket ${workspace} ${row.id}` });
    create.setAttribute('aria-label', `New ticket with ${workflowName(row)} in ${workspace}`);
    create.addEventListener('click', () => openNewTicket(place));
    node.append(create);
  }
  if (actions.length > 0) {
    node.append(...(row.problem === null || actions.length > 1 ? [wfdMore(place, actions)] : actions));
  }
  return node.children.length === 0 ? [] : [node];
}

function wflExport(workspace: string, row: WorkflowListRow): HTMLElement[] {
  if (!row.exportable) {
    return [];
  }
  const link = wflLink('Export', `api/workflow-export?${new URLSearchParams({ workspace, id: row.id }).toString()}`, `export ${workspace} ${row.id}`);
  link.className = 'btn small';
  link.setAttribute('download', '');
  link.setAttribute('aria-label', `Export ${workflowName(row)} from ${workspace}`);
  // The browser downloads after this. In the row itself no menu is open and the link keeps the focus.
  link.addEventListener('click', () => void wfdMoreClose(true));
  return [link];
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

// The only workflow that the workspace offers, once it is chosen: there is nothing to choose. One that
// was refused or cannot be used stays a choice.
const ntOnly = (): TicketWorkflowChoice | null => {
  const [first, ...more] = ntPicker.choices ?? [];
  return first !== undefined && more.length === 0 && first.id === ntPicker.id ? first : null;
};

// One paragraph: what the chosen workflow does, then why each of the others that cannot be used is off.
function drawTicketWorkflowAbout(): void {
  const choices = ntPicker.choices ?? [];
  const description = choices.find(({ id }) => id === ntPicker.id)?.description ?? '';
  const off = choices.flatMap((choice) => (choice.problem === null ? []
    : [el('span', 'nt-off', `${workflowName(choice)} is off: ${choice.problem.replace(/^This\b/, 'this')}`)]));
  const sentence = off.length === 0 || description === '' || /[.!?…]$/.test(description) ? description : `${description}.`;
  byId('ticket-workflow-about').replaceChildren(...[...(sentence === '' ? [] : [sentence]), ...off].flatMap((part, index) => (index === 0 ? [part] : [' ', part])));
}

function drawTicketWorkflows(): void {
  drawTicketWorkflowAbout();
  const only = ntOnly();
  if (only !== null) {
    byId('ticket-workflows').replaceChildren(el('b', '', workflowName(only)));
    return;
  }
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
      drawTicketWorkflowAbout();
      renderNewTicket();
      if (ntOnly() !== null) {
        // The text takes the place of the radio button that has the focus.
        drawTicketWorkflows();
        byId('ticket-workflow').focus();
      }
    });
    card.append(radio, workflowTitle(choice, workflowName(choice)));
    return card;
  }));
}

// Empties the choices and drops an earlier read. The workspace is '' while the page knows none to read.
function ntFlowReading(workspace: string, again: boolean): void {
  nt.flow = { workspace, data: 'reading', reads: nt.flow.reads + 1 };
  ntPicker.choices = null;
  ntPicker.id = null;
  ntPicker.again = again;
  drawTicketWorkflows();
  byId('ticket-workflow-retry').hidden = true;
  byId('ticket-workflow-status').textContent = 'Reading workflows…';
  byId('ticket-workflow-status').hidden = false;
}

async function ntLoadFlow(name: string, again = false): Promise<void> {
  ntKeepSight(() => ntFlowReading(name, again));
  const read = nt.flow.reads;
  const status = byId('ticket-workflow-status');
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
  } catch { // A fetch or JSON error offers another read. Only a form that a row opened waits for it.
  }
  if (read !== nt.flow.reads || ticketFormRow()?.name !== name) return;
  const focused = document.activeElement;
  ntKeepSight(() => {
    nt.flow.data = data;
    ntPicker.choices = choices;
    ntPicker.id = ntReadChoice();
    ntEndFill();
    status.textContent = choices === null ? 'Workflows could not be read.' : '';
    status.hidden = choices !== null;
    byId('ticket-workflow-retry').hidden = choices !== null && (ntCanCreate() || !ntNoChoice());
    drawTicketWorkflows();
    renderNewTicket();
  });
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

// The link under the steps: the settings of the workspace's default, or the page of another workflow that
// is chosen. While none is chosen it is the one of the default, whose name the choices bring.
function renderNtLink(workspace: string | undefined): void {
  byId('nt-flow').hidden = workspace === undefined;
  if (workspace === undefined) {
    return;
  }
  const usual = ntPicker.choices?.find((choice) => choice.default);
  const { id } = ntPicker;
  const other = id === null || id === usual?.id ? null : id;
  const link = byId('nt-flow-link');
  link.setAttribute('href', other === null ? wflSettings(workspace) : wflFile(workspace, other));
  setText(link, other === null ? `${usual === undefined ? 'Default workflow' : workflowName(usual)} in ${workspace}` : workflowName({ id: other }));
}

function renderNtNext(): void {
  const row = ticketFormRow();
  renderNtLink(row?.name);
  const policy = ntPolicy();
  const plan = ntJiraPlan();
  const planner = byIdAs('owner-claude', 'input').checked ? 'Claude' : 'ChatGPT';
  const direct = ntDirect();
  const reading = nt.flow.data === 'reading';
  const approval = reading ? 'Reading the workspace\'s workflow…' : ntApproval() ?? 'Whether it needs approval is not known here: see Workflow settings.';
  byId('nt-next-for').textContent = state.workspaces === null ? '' : row === undefined ? 'Register a workspace first, under Settings.' : `For ${row.name}, ${direct ? wpHuman(ntPicker.id!) : plan ? 'planned in Jira' : `planned by ${planner}`}.`;
  const steps: Array<{ title: string; text: string; tokens: WpToken[]; you: boolean }> = [
    plan ? { title: 'The Jira issue is the plan', text: 'Create and check saves the issue as the plan. Refresh on its page reads it again.', tokens: ['you'], you: true }
      : { title: `You and ${planner} talk it through`, text: `${planner} asks you questions${planner === 'Claude' ? ', may build a prototype,' : ''} then writes the plan.`, tokens: ['you', planner === 'Claude' ? 'claude' : 'chatgpt'], you: true },
    policy === null ? { title: 'The plan is checked', text: reading ? 'Reading the workspace\'s workflow…' : 'Who checks it is not known here: see Workflow settings.', tokens: ['factory'], you: false }
      : { title: `${policy.checker} checks the plan`, text: policy.automatic ? policy.revision : `Automatic checks are off. You can check manually. ${policy.revision}`, tokens: policy.tokens, you: false },
    { title: 'It waits in the queue', text: `${approval} It starts on its own when a slot is free and the tickets it needs have landed or completed without a change.`, tokens: ['factory'], you: false },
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
