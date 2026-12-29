// settings.js, the pages of the menu Settings at #settings/<page>, what they have unsaved, and the
// workspace registrations. One page shows at a time.
'use strict';

type SettingsPage = 'workspaces' | 'skills' | 'checks' | 'digest' | 'worklog';
const SETTINGS_PAGES: readonly SettingsPage[] = ['workspaces', 'skills', 'checks', 'digest', 'worklog'];
// The menu's entries: the pages here and Workflows (workflows.js).
type SettingsEntry = SettingsPage | 'workflows';

type Delivery = 'checkout' | 'off' | 'land';
const DELIVERY_ROW: Readonly<Record<Delivery, string>> = { checkout: 'Handed over to you', off: 'Waits in Needs you', land: 'Lands on its own' };
const DELIVERY_CHOICE: Readonly<Record<Delivery, string>> = { checkout: 'Hand it over to my checkout', off: 'Leave it in Needs you', land: 'Land it on its own' };
const DELIVERY_HINT: Readonly<Record<Delivery, string>> = {
  checkout: 'The factory puts a finished job\'s branch and changes into this checkout for your review.',
  off: 'A finished job waits for you in Needs you; your checkout is not touched.',
  land: 'The factory opens the merge request and merges it once its checks pass. A job it may not land waits for you in Needs you.',
};
const DELIVERY_INHERITED = ' This is the factory\'s default for every workspace (SF_HANDOFF); a choice here sets it for this one.';
const DELIVERY_LOCAL_ONLY = 'Landing on its own can be switched on only on this machine\'s dashboard.';

// Keep the Edit form element across redraws so it retains what the user typed.
interface WorkspaceForm {
  name: string;
  node: HTMLFormElement;
  initial: Record<EditKey, string>;
  delivery: Delivery;
  status: Outcome | null;
  removing: boolean;
}
const stg: {
  page: SettingsPage;
  adding: boolean;
  addOpened: number;
  addHandoff: string; // The hand-over that Add showed before a person chose one.
  edit: WorkspaceForm | null;
} = { page: 'workspaces', adding: false, addOpened: 0, addHandoff: '', edit: null };

function openSettings(page: SettingsPage = 'workspaces'): void {
  const opens = ui.screen !== 'settings' || stg.page !== page;
  if (ui.screen !== 'settings') {
    if (ui.job !== null) {
      leaveJob();
    }
    if (state.drawer !== null) {
      hideDrawer();
    }
    ui.screen = 'settings';
    ui.job = null;
    ui.ticket = null;
    ui.pending = false;
    byId('board').hidden = true;
    byId('job').hidden = true;
    byId('ticket').hidden = true;
    leavePages();
    byId('settings').hidden = false;
  } else if (opens) {
    closeNtAsk();
  }
  dropSkillPanel();
  stg.page = page;
  for (const each of SETTINGS_PAGES) {
    byId(`set-${each}`).hidden = each !== page;
  }
  renderSettings();
  byId('settings-scroll').scrollTop = 0;
  setHash();
  if (opens && page === 'skills') {
    void loadSkills();
  }
  if (opens && page === 'checks') {
    void loadChecks();
  }
  focusHeading(`set-${page}`);
}

function leaveSettings(): void {
  if (!byId('settings').hidden) {
    byId('settings').hidden = true;
    closeNtAsk();
  }
  dropSkillPanel();
}

// Every way to another page closes the panel of Skills. A SKILL.md response on its way is dropped.
function dropSkillPanel(): void {
  if (sk.panelSkill === null) {
    return;
  }
  sk.panelSkill = null;
  sk.text = null;
  sk.textError = null;
  sk.textLoad += 1;
  renderSkills();
}

const settingsShows = (page: SettingsPage): boolean => ui.screen === 'settings' && stg.page === page;
const settingsHash = (): string => `settings/${stg.page}`;

// #settings and #skills are second addresses of two pages, which bookmarks can hold.
const settingsAddress = (hash: string): string => (hash === 'settings' ? 'settings/workspaces' : hash === 'skills' ? 'settings/skills' : hash);

function routeSettings(hash: string): boolean {
  const address = settingsAddress(hash);
  const page = SETTINGS_PAGES.find((each) => address === `settings/${each}`);
  if (page === undefined) {
    return false;
  }
  if (location.hash !== `#${address}`) {
    history.replaceState(history.state, '', `#${address}`);
  }
  if (!settingsShows(page)) {
    openSettings(page);
  }
  return true;
}

// What the page has unsaved. A form has nothing unsaved while it shows what it was opened with, filled
// with or saved last; else it has when its Save would send something or refuse what stands in it.
function settingsUnsaved(): boolean {
  if (ui.screen !== 'settings') {
    return false;
  }
  const { edit } = stg;
  return stg.page === 'workspaces' ? addChanged() || (edit !== null && currentRow(edit.name) !== undefined && editChanged(edit).length > 0)
    : stg.page === 'digest' ? digestUnsaved() : stg.page === 'worklog' && worklogUnsaved();
}

function discardSettings(): void {
  if (stg.page === 'workspaces') {
    stg.adding = false;
    stg.edit = null;
    renderAddForm();
    renderWorkspaceRows();
  } else if (stg.page === 'digest') {
    discardDigestSettings();
  } else if (stg.page === 'worklog') {
    discardWorklogSettings();
  }
}

// Where Keep editing puts the focus when what had it is gone.
function settingsFirstField(): HTMLElement {
  const field = stg.page === 'workspaces' ? (stg.adding ? byId('workspace-name') : stg.edit?.node.querySelector<HTMLElement>('[data-wsf="path"]') ?? null)
    : stg.page === 'digest' ? byId('digest-at') : stg.page === 'worklog' ? byId('worklog-on') : null;
  return field === null || isDisabled(field) ? byId(`set-${stg.page}-title`) : field;
}

// A redraw replaces the rows' controls, so the control that had the focus is found again by its name.
function settingsControl(node: HTMLElement): HTMLElement {
  const name = (['wsEdit', 'follow'] as const).find((key) => node.dataset[key] !== undefined);
  const again = name === undefined ? undefined
    : [...byId('settings').querySelectorAll<HTMLElement>(name === 'wsEdit' ? '[data-ws-edit]' : '[data-follow]')].find((each) => each.dataset[name] === node.dataset[name]);
  return again ?? node;
}

// How each entry of the menu Settings stood when it was last read. A line that cannot be read again
// keeps its words; the page behind it says when a read failed.
const menuLines = new Map<SettingsEntry, string>();

function renderSettingsMenu(): void {
  const rows = state.workspaces;
  const digest = state.wsSettings.digest;
  const worklog = wl.list?.settings ?? null;
  const count = rows === null ? null : counted(rows.length, 'workspace');
  const read: Readonly<Record<SettingsEntry, string | null>> = {
    workspaces: rows?.length === 0 ? 'None yet' : count,
    workflows: rows?.length === 0 ? 'None yet' : count === null ? null : `In ${count}`,
    skills: sk.data === null ? null : `${sk.data.skills.filter(skillInUse).length} in use`,
    checks: checksLine(),
    digest: digest === null ? null : (digest.times ?? []).join(', ') || 'Not scheduled',
    worklog: worklog === null ? null : worklog.on ? `On, ${wlTime(worklog.day_minutes)} a day` : 'Off',
  };
  const workspacesFailed = state.loadFailed.has('workspaces');
  const failed: Readonly<Record<SettingsEntry, boolean>> = {
    workspaces: workspacesFailed,
    workflows: workspacesFailed,
    skills: sk.error !== null,
    checks: ck.error !== null || checksUnread(),
    digest: digestUnread(),
    worklog: wl.error !== null,
  };
  for (const entry of [...SETTINGS_PAGES, 'workflows'] as const) {
    const line = read[entry];
    if (line !== null) {
      menuLines.set(entry, line);
    }
    setText(byId(`menu-${entry}`), menuLines.get(entry) ?? (failed[entry] ? 'Could not be read' : 'Loading…'));
  }
}

// The menu's own reads of the skills and of the kinds, while they run. Their pages read them each time
// they open.
const menuReads = new Set<'skills' | 'checks'>();
function readForMenu(entry: 'skills' | 'checks', load: () => Promise<void>): void {
  if (menuReads.has(entry)) {
    return;
  }
  menuReads.add(entry);
  void load().finally(() => menuReads.delete(entry));
}
function readMenuLines(): void {
  if (sk.data === null) {
    readForMenu('skills', loadSkills);
  }
  // An answer that could read the kinds of no workspace gave the menu no line.
  if (!menuLines.has('checks')) {
    readForMenu('checks', loadChecks);
  }
}

function renderSettings(): void {
  renderSettingsMenu();
  if (ui.screen !== 'settings') {
    return;
  }
  renderWorkspaceRows();
  renderFollows();
  renderSkills();
  renderChecks();
}

function renderWorkspaces(): void {
  const rows = state.workspaces ?? [];
  if (stg.edit !== null && !rows.some((row) => row.name === stg.edit?.name)) {
    stg.edit = null;
  }
  const apps = [...new Set(rows.map((row) => row.app).filter((app): app is string => typeof app === 'string' && app !== ''))].sort();
  byId('workspace-apps').replaceChildren(...apps.map((app) => {
    const option = el('option');
    option.value = app;
    return option;
  }));
  renderAddForm();
  renderDigestSettings();
  renderSettings();
  renderDigest();
  renderNewTicket();
}

// An unknown SF_HANDOFF default displays as checkout.
const defaultHandoff = (): HandoffMode => (state.wsSettings.handoff_default === 'off' ? 'off' : 'checkout');
const workspaceDelivery = (row: WorkspaceRow): Delivery => (row.auto_land === true ? 'land' : row.handoff ?? defaultHandoff());

function clockNow(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

// The pages say what could not be read. The rows stay as they are, so an open form keeps its focus.
function renderReadFailed(): void {
  renderDigestSettings();
  renderSettingsMenu();
  renderWorkspacesRead();
  renderFollowsRead();
}

const workspacesUnreadText =(): string =>
  `The workspaces could not be read.${state.workspaces === null ? '' : ' These are the last ones that were.'} The page reads them again by itself.`;

// How the read of the workspaces stands.
function renderWorkspacesRead(): void {
  const failed = state.loadFailed.has('workspaces');
  const problem = byId('workspaces-problem');
  problem.textContent = failed ? workspacesUnreadText() : '';
  problem.hidden = !failed;
  byId('workspaces-loading').hidden = state.workspaces !== null || failed;
  byId('no-workspaces').hidden = state.workspaces?.length !== 0;
  byId('workspace-table').hidden = (state.workspaces ?? []).length === 0;
}

function renderWorkspaceRows(): void {
  renderWorkspacesRead();
  const rows = state.workspaces ?? [];
  const busy = state.setupPending.has('workspace');
  byId('workspace-list').replaceChildren(...rows.map((row) => {
    const item = el('div', 'set-ws-item');
    item.dataset.workspace = row.name;
    item.setAttribute('role', 'row');
    const line = el('div', 'set-ws-row');
    const name = el('span', 'set-ws-name');
    name.setAttribute('role', 'cell');
    name.append(wsDot(row.name), el('b', '', row.name));
    if (typeof row.label === 'string' && row.label !== '') {
      name.append(el('span', 'muted fs12', `Label: ${row.label}`));
    }
    const path = el('span', 'set-ws-path');
    path.setAttribute('role', 'cell');
    path.append(el('code', 'ws-path', row.path));
    if (row.problem) {
      path.append(el('span', 'ws-problem', row.problem));
    }
    const delivery = el('span', 'set-ws-delivery', DELIVERY_ROW[workspaceDelivery(row)]);
    delivery.setAttribute('role', 'cell');
    const live = el('span', 'set-ws-live', row.liveJobs > 0 ? String(row.liveJobs) : 'None');
    live.setAttribute('role', 'cell');
    // On phones, CSS uses this label in place of the column header.
    live.dataset.label = 'Live jobs';
    const actions = el('span', 'set-ws-actions');
    actions.setAttribute('role', 'cell');
    if (row.vision === true) {
      actions.append(tabLink('linkish', 'Vision ↗', `vision/${encodeURIComponent(row.name)}`));
    }
    const open = stg.edit?.name === row.name;
    const toggle = button('btn btn-sm', open ? 'Close' : 'Edit', { wsEdit: row.name });
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', `${open ? 'Close' : 'Edit'} ${row.name}`);
    toggle.disabled = busy && !open;
    toggle.addEventListener('click', () => (open ? closeWorkspaceForm() : ntGuard(() => openWorkspaceEdit(row.name), toggle)));
    actions.append(toggle);
    line.append(name, path, delivery, live, actions);
    item.append(line);
    if (open && stg.edit !== null) {
      renderEditForm(stg.edit, row);
      item.append(stg.edit.node);
      item.classList.add('open');
    }
    return item;
  }));
}

function renderAddForm(): void {
  const form = byId('workspace-form');
  form.hidden = !stg.adding;
  const opener = byId('workspace-add-open');
  opener.textContent = stg.adding ? 'Close' : 'Add a workspace';
  opener.setAttribute('aria-expanded', String(stg.adding));
  const select = byIdAs('workspace-handoff', 'select');
  if (select.dataset.inherited === '1') {
    select.value = defaultHandoff();
    stg.addHandoff = select.value;
  }
  const choice: Delivery = select.value === 'off' ? 'off' : 'checkout';
  byId('workspace-handoff-hint').textContent = DELIVERY_HINT[choice] + (select.dataset.inherited === '1' ? DELIVERY_INHERITED : '');
  byIdAs('workspace-add', 'button').disabled = state.setupPending.has('workspace');
}

const ADD_TEXTS = ['workspace-name', 'workspace-path', 'workspace-color', 'workspace-description', 'workspace-app'] as const;

function openWorkspaceAdd(): void {
  stg.edit = null;
  stg.adding = true;
  stg.addOpened += 1;
  for (const id of ADD_TEXTS) {
    (byId(id) as Field).value = '';
  }
  byIdAs('workspace-track', 'input').checked = false;
  byIdAs('workspace-mywork', 'input').checked = false;
  byIdAs('workspace-handoff', 'select').dataset.inherited = '1';
  renderAddForm();
  renderWorkspaceRows();
  byId('workspace-name').focus();
}

function closeWorkspaceForm(): void {
  const edited = stg.edit?.name;
  stg.adding = false;
  stg.edit = null;
  renderAddForm();
  renderWorkspaceRows();
  const opener = edited === undefined ? byId('workspace-add-open') : [...byId('workspace-list').querySelectorAll<HTMLElement>('[data-ws-edit]')].find((node) => node.dataset.wsEdit === edited);
  opener?.focus();
}

function addDraft(): string {
  const select = byIdAs('workspace-handoff', 'select');
  const fields = ADD_TEXTS.map((id) => (byId(id) as Field).value);
  return JSON.stringify([...fields, select.value, select.dataset.inherited === '1', byIdAs('workspace-track', 'input').checked, byIdAs('workspace-mywork', 'input').checked]);
}

// The hand-over follows the factory's default until a person chooses another one.
function addChanged(): boolean {
  const select = byIdAs('workspace-handoff', 'select');
  return stg.adding && (ADD_TEXTS.some((id) => (byId(id) as Field).value !== '') || byIdAs('workspace-track', 'input').checked || byIdAs('workspace-mywork', 'input').checked
    || (select.dataset.inherited !== '1' && select.value !== stg.addHandoff));
}

async function submitWorkspace(): Promise<void> {
  const name = byIdAs('workspace-name', 'input').value.trim();
  const path = byIdAs('workspace-path', 'input').value.trim();
  // Omit inherited handoff so the workspace follows SF_HANDOFF.
  const select = byIdAs('workspace-handoff', 'select');
  const handoff = select.dataset.inherited === '1' ? '' : select.value;
  const color = byIdAs('workspace-color', 'select').value;
  const description = byIdAs('workspace-description', 'textarea').value.trim();
  const app = byIdAs('workspace-app', 'input').value.trim();
  const track = byIdAs('workspace-track', 'input').checked === true;
  const myWork = byIdAs('workspace-mywork', 'input').checked === true;
  if (name === '' || path === '') {
    setSetupStatus('workspace-status', { level: 'error', text: 'A name and the path of the local checkout are needed.' });
    return;
  }
  const body = {
    name, path, ...(handoff !== '' ? { handoff } : {}), ...(color !== '' ? { color } : {}), ...(description !== '' ? { description } : {}), ...(app !== '' ? { app } : {}),
    ...(track || myWork ? { digest: { track, my_work: myWork } } : {}),
  };
  const opened = stg.addOpened;
  const sent = addDraft();
  const result = await setupRequest('workspace', 'api/workspaces', body, 'workspace-status', (data) =>
    ({ level: 'ok', text: `Registered ${fieldOf(data, 'name')} (${fieldOf(data, 'path')}). Next: New ticket.` }));
  // Close only the submitted form if unchanged. A reopened form belongs to a new draft.
  if (result !== undefined && stg.adding && stg.addOpened === opened && addDraft() === sent) {
    stg.adding = false;
    renderAddForm();
  }
}

// Match workspaceColor in src/registry.ts. The row carries only the effective colour.
// An explicit colour matching the default shows as Automatic and stays stored until edited.
function ownColor(row: WorkspaceRow): string {
  let sum = 0;
  for (let index = 0; index < row.name.length; index += 1) {
    sum += row.name.charCodeAt(index);
  }
  return WS_COLORS.includes(row.color) && row.color !== WS_COLORS[sum % WS_COLORS.length] ? row.color : 'auto';
}

function wsField(label: string, control: HTMLElement, help: string, extra = ''): HTMLElement {
  const field = el('div', `field${extra === '' ? '' : ` ${extra}`}`);
  const id = `wsf-${control.dataset.wsf}`;
  control.id = id;
  const text = el('label', '', label);
  text.setAttribute('for', id);
  field.append(text, control);
  if (help !== '') {
    const hint = el('p', 'hint', help);
    hint.dataset.wsfHint = control.dataset.wsf ?? '';
    field.append(hint);
  }
  return field;
}

function wsSelect(key: string, options: ReadonlyArray<readonly [string, string]>, value: string): HTMLSelectElement {
  const select = el('select');
  select.dataset.wsf = key;
  for (const [optionValue, text] of options) {
    const option = el('option', '', text);
    option.value = optionValue;
    select.append(option);
  }
  select.value = value;
  return select;
}

// Match MAX_LABEL_CHARS in src/registry.ts.
const WS_LABEL_CHARS = 24;
const colorName = (color: string): string => `${color.charAt(0).toUpperCase()}${color.slice(1)}`;

// A missing control or a tag mismatch is a form bug and throws.
function wsPart<K extends keyof HTMLElementTagNameMap>(form: HTMLElement, key: string, tag: K): HTMLElementTagNameMap[K] {
  const node = form.querySelector(`[data-wsf="${key}"]`);
  if (!isTag(node, tag)) {
    throw new Error(`The Edit form has no <${tag}> ${key}`);
  }
  return node;
}

const EDIT_KEYS = ['path', 'delivery', 'description', 'color', 'label'] as const;
type EditKey = typeof EDIT_KEYS[number];
function editValues(form: HTMLElement): Record<EditKey, string> {
  return Object.fromEntries(EDIT_KEYS.map((key) => [key, (form.querySelector(`[data-wsf="${key}"]`) as Field | null)?.value ?? ''])) as Record<EditKey, string>;
}

function editChanged(edit: WorkspaceForm): EditKey[] {
  const now = editValues(edit.node);
  return EDIT_KEYS.filter((key) => now[key] !== edit.initial[key]);
}

function openWorkspaceEdit(name: string): void {
  const row = (state.workspaces ?? []).find((each) => each.name === name);
  if (row === undefined) {
    return;
  }
  stg.adding = false;
  renderAddForm();
  const form = el('form', 'form set-form ws-edit');
  form.dataset.ws = name;
  const path = el('input');
  path.dataset.wsf = 'path';
  path.type = 'text';
  path.value = row.path;
  path.setAttribute('autocomplete', 'off');
  path.setAttribute('spellcheck', 'false');
  const delivery = workspaceDelivery(row);
  const choices: Delivery[] = ['checkout', 'off', ...(row.auto_land_eligible === true || row.auto_land === true ? ['land' as const] : [])];
  const select = wsSelect('delivery', choices.map((choice) => [choice, DELIVERY_CHOICE[choice]] as const), delivery);
  const description = el('textarea');
  description.dataset.wsf = 'description';
  description.rows = 2;
  description.value = row.description ?? '';
  description.placeholder = row.derived_description ?? '';
  const color = wsSelect('color', [['auto', 'Automatic (from the name)'], ...WS_COLORS.map((each): [string, string] => [each, colorName(each)])], ownColor(row));
  const label = el('input');
  label.dataset.wsf = 'label';
  label.type = 'text';
  label.value = row.label ?? '';
  label.placeholder = row.name;
  label.maxLength = WS_LABEL_CHARS;
  label.setAttribute('autocomplete', 'off');
  label.setAttribute('spellcheck', 'false');
  const grid = el('div', 'set-grid');
  const colorLabel = el('div', 'set-pair');
  colorLabel.append(
    wsField('Colour of its cards', color, 'The stripe and the dot of its cards on the Board.'),
    wsField('Label on its cards', label, `Optional, at most ${WS_LABEL_CHARS} characters. Empty: the name.`),
  );
  grid.append(
    wsField('Path of the local checkout', path, 'Typed or pasted: the page cannot browse this machine\'s disk. Refused while the workspace has a live job.'),
    wsField('When a job is ready', select, ''),
    wsField('Description', description, 'Optional, for the morning digest. Empty: the digest reads the first paragraph of the repository\'s README.md.', 'set-wide'),
    colorLabel,
  );
  const hint = el('p', 'hint');
  hint.dataset.wsfHint = 'delivery';
  select.after(hint);
  const buttons = el('div', 'row set-form-actions');
  const save = button('btn btn-sm btn-primary', 'Save', { wsf: 'save' });
  save.type = 'submit';
  const cancel = button('btn btn-sm', 'Cancel', { wsf: 'cancel' });
  cancel.addEventListener('click', closeWorkspaceForm);
  const removeLine = el('span', 'set-remove');
  removeLine.dataset.wsf = 'remove-line';
  buttons.append(save, cancel, removeLine);
  const confirm = el('div', 'set-confirm');
  confirm.dataset.wsf = 'remove-confirm';
  const status = el('div', 'status');
  status.dataset.wsf = 'status';
  status.setAttribute('role', 'status');
  form.append(grid, buttons, confirm, status);
  const edit: WorkspaceForm = { name, node: form, initial: editValues(form), delivery, status: null, removing: false };
  form.addEventListener('input', () => renderEditForm(edit, currentRow(name)));
  form.addEventListener('change', () => renderEditForm(edit, currentRow(name)));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorkspaceEdit(edit);
  });
  form.addEventListener('keydown', (event) => {
    // While the question about leaving stands, Escape answers it (ntKey) and keeps the form.
    if (event.key === 'Escape' && event.defaultPrevented !== true && nt.ask === null) {
      event.preventDefault();
      closeWorkspaceForm();
    }
  });
  stg.edit = edit;
  renderWorkspaceRows();
  path.focus();
}

const currentRow = (name: string): WorkspaceRow | undefined => (state.workspaces ?? []).find((row) => row.name === name);

// Only a local dashboard can enable automatic landing. A remote dashboard can turn it off.
function renderEditForm(edit: WorkspaceForm, row: WorkspaceRow | undefined): void {
  const form = edit.node;
  if (row === undefined) {
    return;
  }
  const busy = state.setupPending.has('workspace');
  const select = wsPart(form, 'delivery', 'select');
  const local = wl.portKnown && !state.remote;
  const land = [...select.querySelectorAll('option')].find((option) => option.value === 'land');
  if (land !== undefined) {
    land.disabled = !local && edit.delivery !== 'land';
  }
  const choice = (select.value === 'land' || select.value === 'off' ? select.value : 'checkout') as Delivery;
  const inherited = choice === edit.delivery && choice !== 'land' && row.handoff === null;
  const hint = form.querySelector<HTMLElement>('[data-wsf-hint="delivery"]');
  if (hint !== null) {
    hint.textContent = DELIVERY_HINT[choice] + (inherited ? DELIVERY_INHERITED : '') + (land !== undefined && land.disabled ? ` ${DELIVERY_LOCAL_ONLY}` : '');
  }
  wsPart(form, 'save', 'button').disabled = busy || editChanged(edit).length === 0;
  const removeLine = form.querySelector<HTMLElement>('[data-wsf="remove-line"]');
  if (removeLine !== null) {
    const remove = button('btn btn-sm btn-ghost-danger', 'Remove…', { wsf: 'remove' });
    remove.disabled = busy || row.liveJobs > 0 || edit.removing;
    remove.addEventListener('click', () => {
      edit.removing = true;
      renderEditForm(edit, currentRow(edit.name));
      form.querySelector<HTMLElement>('[data-wsf="remove-keep"]')?.focus();
    });
    removeLine.replaceChildren(...(row.liveJobs > 0 ? [el('span', 'hint', `${counted(row.liveJobs, 'live job')}: finish or abort them first.`)] : []), remove);
  }
  const confirm = form.querySelector<HTMLElement>('[data-wsf="remove-confirm"]');
  if (confirm !== null) {
    confirm.hidden = !edit.removing;
    if (edit.removing) {
      const ok = button('btn btn-sm btn-danger', 'Remove the registration', { wsf: 'remove-ok' });
      ok.disabled = busy || row.liveJobs > 0;
      ok.addEventListener('click', () => void removeWorkspace(edit));
      const keep = button('btn btn-sm', 'Keep it', { wsf: 'remove-keep' });
      keep.addEventListener('click', () => {
        edit.removing = false;
        renderEditForm(edit, currentRow(edit.name));
      });
      confirm.replaceChildren(el('p', 'fs13', `Remove ${row.name} from the factory? Only its registration goes: the checkout ${row.path} and its files stay as they are.`), ok, keep);
    } else {
      confirm.replaceChildren();
    }
  }
  const status = wsPart(form, 'status', 'div');
  status.className = edit.status === null ? 'status' : `status ${edit.status.level}`;
  status.textContent = edit.status?.text ?? '';
}

// Send only edited fields so values saved elsewhere are preserved.
// Omitting handoff keeps the workspace on the factory default when it inherits that setting.
async function submitWorkspaceEdit(edit: WorkspaceForm): Promise<void> {
  const row = currentRow(edit.name);
  const form = edit.node;
  const changed = editChanged(edit);
  if (row === undefined || stg.edit !== edit || state.setupPending.has('workspace') || changed.length === 0) {
    return;
  }
  const path = wsPart(form, 'path', 'input').value.trim();
  if (path === '') {
    edit.status = { level: 'error', text: 'The path of the local checkout is needed.' };
    renderEditForm(edit, row);
    return;
  }
  const values = editValues(form);
  const choice = values.delivery;
  const delivery: Record<string, unknown> = !changed.includes('delivery') ? {}
    : choice === 'land' ? { handoff: 'off', auto_land: true }
      : { handoff: choice, ...(row.auto_land === true ? { auto_land: false } : {}) };
  const body = {
    ...(changed.includes('path') ? { path } : {}),
    ...Object.fromEntries((['description', 'color', 'label'] as const).filter((key) => changed.includes(key)).map((key) => [key, values[key]])),
    ...delivery,
  };
  state.setupPending.add('workspace');
  edit.status = { level: 'pending', text: 'Saving…' };
  renderEditForm(edit, row);
  let saved: unknown;
  try {
    saved = await post(`api/workspaces/${encodeURIComponent(edit.name)}/edit`, body);
    edit.status = { level: 'ok', text: `Saved ${clockNow()}` };
  } catch (error) {
    edit.status = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The request failed (${errorMessage(error)}); it may have taken effect. Reload the page to see the current state.` };
  }
  state.setupPending.delete('workspace');
  if (isRecord(saved) && saved.name === edit.name) {
    // Compare the next Save with the values sent so edits made during this Save stay unsaved.
    replaceRow(saved);
    edit.delivery = workspaceDelivery(currentRow(edit.name) ?? row);
    edit.initial = values;
  }
  renderSetup();
}

async function removeWorkspace(edit: WorkspaceForm): Promise<void> {
  const done = await setupRequest('workspace', `api/workspaces/${encodeURIComponent(edit.name)}/remove`, {}, 'workspace-status', (data) =>
    ({ level: 'ok', text: `Removed ${fieldOf(data, 'removed')} from the factory; the checkout and its files are untouched.` }));
  if (done !== undefined && stg.edit === edit) {
    stg.edit = null;
    renderWorkspaceRows();
  } else if (stg.edit === edit) {
    edit.removing = false;
    renderEditForm(edit, currentRow(edit.name));
  }
}

// Use the saved row so cleared fields disappear. Only the workspaces payload supplies Vision.
function replaceRow(saved: unknown): void {
  if (isRecord(saved) && typeof saved.name === 'string' && state.workspaces !== null) {
    state.workspaces = state.workspaces.map((each) => (each.name === saved.name ? { ...(saved as unknown as WorkspaceRow), ...(each.vision === true ? { vision: true as const } : {}) } : each));
  }
}

function initSettings(): void {
  byId('workspace-add-open').addEventListener('click', () => (stg.adding ? closeWorkspaceForm() : ntGuard(openWorkspaceAdd, byId('workspace-add-open'))));
  byId('workspace-add-cancel').addEventListener('click', closeWorkspaceForm);
  byId('workspace-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorkspace();
  });
  byId('workspace-form').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nt.ask === null) {
      event.preventDefault();
      closeWorkspaceForm();
    }
  });
  byId('workspace-handoff').addEventListener('change', () => {
    delete byIdAs('workspace-handoff', 'select').dataset.inherited;
    renderAddForm();
  });
  // Mark the schedule as typed in so incoming settings cannot overwrite it.
  byId('digest-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitDigestSettings();
  });
  for (const id of ['digest-at', 'digest-weekdays', 'digest-language']) {
    byId(id).addEventListener('input', () => (state.digestDirty = true));
    byId(id).addEventListener('change', () => (state.digestDirty = true));
  }
  byId('skills-refresh').addEventListener('click', () => void loadSkills());
  byId('checks-refresh').addEventListener('click', () => void loadChecks());
}
