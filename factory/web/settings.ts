// settings.js, the dashboard's script after skills.js (DASHBOARD_SCRIPTS in src/dashboard.ts), built
// from web/settings.ts into dist/web/: the Settings page (#settings, #settings/<section>), a full
// page under the top bar, like the Stats page. Its title and lede, a sticky index of the five
// sections with what each holds now (the workspaces' count, the digest's times, the worklog on or
// off, the skills in use), and the sections: Workspaces (a row per workspace with its checkout, what
// happens when a job is ready, its engine, its live jobs, Vision ↗ and Edit; Add above the rows,
// Edit below its row, one form open at a time), Morning digest (its times, language, weekdays and
// what it follows, one Save), Worklog (worklog.js), Skills (skills.js) and Workflow (a link to the
// Workflow page). An index click is a new history entry; the hash's section is scrolled to on
// entry, reload, Back and Forward; scrolling only moves the index's highlight. A classic script,
// loaded in order with defer, sharing the page's globals with the others. This file has no import
// or export on purpose: the compiler keeps it a script, so its top-level names stay the page's
// globals.
'use strict';

// ---------- The page, its index and its sections ----------

type SettingsSection = 'workspaces' | 'digest' | 'worklog' | 'skills' | 'workflow';
const SETTINGS_SECTIONS: readonly SettingsSection[] = ['workspaces', 'digest', 'worklog', 'skills', 'workflow'];
const isSettingsSection = (value: string | undefined): value is SettingsSection => SETTINGS_SECTIONS.some((section) => section === value);
// A section's element: set-<section>.
const sectionNode = (section: SettingsSection): HTMLElement => byId(`set-${section}`);

// A workspace's delivery: what happens when its job is ready.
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

// The open form: Add (above the rows) or one workspace's Edit (below its row), its element kept
// across redraws so what is typed stays, the values it opened with (Save is on only once they
// differ), its status line and whether Remove… asks; the addressed section (the hash's; null:
// #settings) and the one the index highlights; the section to keep in view while the page fills
// (entry, reload, Back and Forward; dropped at the user's first scroll); how many times Add has
// opened, so a late answer can tell whether the form it was sent from is still the open one. Each
// workspace's engine mode: engine.js; the Morning digest section's values: digest-brief.js.
interface WorkspaceForm {
  name: string;
  node: HTMLFormElement;
  initial: Record<EditKey, string>;
  delivery: Delivery;
  status: Outcome | null;
  removing: boolean;
}
const stg: {
  adding: boolean;
  addOpened: number;
  edit: WorkspaceForm | null;
  section: SettingsSection | null;
  shown: SettingsSection;
  anchor: SettingsSection | null;
} = { adding: false, addOpened: 0, edit: null, section: null, shown: 'workspaces', anchor: null };

// Settings: the page, at the section given (the top for null). Each top bar destination opens
// #settings (openSettings(null)); without an argument it opens the Workspaces section, as New
// ticket's Workspaces link does. The engines are read on entry; the skills too.
function openSettings(section: SettingsSection | null = 'workspaces'): void {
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
    const page = byId('settings');
    page.hidden = false;
    // The main views' top bar, above the content; leavePages puts it back.
    page.prepend(byId('topbar'));
    renderHeader();
    readEngines();
    void loadSkills();
  }
  stg.section = section;
  renderSettings();
  setHash();
  scrollToSection(section);
}

// The page hides (review-page.js leavePages): a skill's text closes, nothing is kept in view.
function leaveSettings(): void {
  byId('settings').hidden = true;
  stg.anchor = null;
  if (sk.panelSkill !== null) {
    sk.panelSkill = null;
    sk.text = null;
    sk.textError = null;
    sk.textLoad += 1;
  }
}

// The page's hash (routing.js setHash): settings, or settings/<section>.
const settingsHash = (): string => (stg.section === null ? 'settings' : `settings/${stg.section}`);

// A hash of Settings (routing.js route), decoded: #settings, #settings/<section>, and the old Skills
// page's #skills, replaced by #settings/skills in the same history entry. Settings opens, or on it
// already, the section is scrolled to; false for any other hash.
function routeSettings(hash: string): boolean {
  if (hash === 'skills') {
    history.replaceState(history.state, '', '#settings/skills');
  }
  const match = /^settings(?:\/(.+))?$/.exec(hash === 'skills' ? 'settings/skills' : hash);
  const section = match?.[1];
  if (match === null || (section !== undefined && !isSettingsSection(section))) {
    return false;
  }
  if (ui.screen !== 'settings') {
    openSettings(section ?? null);
  } else {
    stg.section = section ?? null;
    scrollToSection(stg.section);
  }
  return true;
}

// The section in view: the page's top for null. It stays the anchor while the page fills, until
// the user scrolls.
function scrollToSection(section: SettingsSection | null): void {
  stg.anchor = section;
  stg.shown = section ?? 'workspaces';
  applyAnchor();
  renderSettingsIndex();
}

function applyAnchor(): void {
  if (ui.screen !== 'settings') {
    return;
  }
  if (stg.anchor === null) {
    byId('settings-scroll').scrollTop = 0;
  } else {
    sectionNode(stg.anchor).scrollIntoView({ block: 'start' });
  }
}

// The page scrolled: the index highlights the last section whose top passed the page's top (the
// addressed one, or the last, once the page cannot scroll further). The hash stays.
function onSettingsScroll(): void {
  const scroller = byId('settings-scroll');
  const top = scroller.getBoundingClientRect().top + 24;
  let shown: SettingsSection = 'workspaces';
  for (const section of SETTINGS_SECTIONS) {
    if (sectionNode(section).getBoundingClientRect().top <= top) {
      shown = section;
    }
  }
  if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    const last = SETTINGS_SECTIONS.indexOf(shown);
    shown = stg.section !== null && SETTINGS_SECTIONS.indexOf(stg.section) > last ? stg.section : shown;
  }
  if (shown !== stg.shown) {
    stg.shown = shown;
    renderSettingsIndex();
  }
}

// An index link: a new history entry for its section, and the section in view.
function onSettingsIndex(event: MouseEvent): void {
  const link = closestOf(event.target, '[data-set-index]');
  const section = link?.dataset.setIndex;
  if (link === null || !isSettingsSection(section) || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) {
    return;
  }
  event.preventDefault();
  stg.section = section;
  setHash();
  scrollToSection(section);
}

// The index: each section's link with what it holds now, the highlighted one marked.
function renderSettingsIndex(): void {
  const rows = state.workspaces;
  const digest = state.wsSettings.digest;
  const worklog = wl.list?.settings ?? null;
  const counts: Readonly<Record<SettingsSection, string>> = {
    workspaces: rows === null ? '' : String(rows.length),
    digest: digest === null ? '' : (digest.times ?? []).join(', '),
    worklog: worklog === null ? '' : worklog.on ? 'On' : 'Off',
    skills: skillsInUse() === null ? '' : `${skillsInUse()} in use`,
    workflow: '',
  };
  for (const section of SETTINGS_SECTIONS) {
    byId(`set-n-${section}`).textContent = counts[section];
  }
  for (const link of document.querySelectorAll<HTMLElement>('#settings-index [data-set-index]')) {
    if (link.dataset.setIndex === stg.shown) {
      link.setAttribute('aria-current', 'true');
    } else {
      link.removeAttribute('aria-current');
    }
  }
}

// The whole page from the state (nothing while it is hidden but the index's counts).
function renderSettings(): void {
  renderSettingsIndex();
  if (ui.screen !== 'settings') {
    return;
  }
  renderWorkspaceRows();
  renderFollows();
  renderSkills();
  if (stg.anchor !== null) {
    applyAnchor();
  }
}

// ---------- Workspaces ----------

// The workspaces payload changed (setup.js renderSetup): the rows, the Add form's choices, the
// Morning digest section and the Digest page, and New ticket, which follows the latest payload.
function renderWorkspaces(): void {
  const rows = state.workspaces ?? [];
  if (stg.edit !== null && !rows.some((row) => row.name === stg.edit?.name)) {
    stg.edit = null;
  }
  // The existing apps, the App fields' suggestions.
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

// The workspaces event of the stream while Settings shows: each engine is read again.
function settingsWorkspacesChanged(): void {
  if (ui.screen === 'settings') {
    readEngines();
  }
}

// The hand-over the workspace has when it sets none: SF_HANDOFF's (checkout when unknown).
const defaultHandoff = (): HandoffMode => (state.wsSettings.handoff_default === 'off' ? 'off' : 'checkout');
// What happens to the row's ready job: it lands, or its own hand-over, else the default's.
const workspaceDelivery = (row: WorkspaceRow): Delivery => (row.auto_land === true ? 'land' : row.handoff ?? defaultHandoff());

// The local time as HH:MM.
function clockNow(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

// The rows, and the open Edit form below its row.
function renderWorkspaceRows(): void {
  const rows = state.workspaces ?? [];
  byId('no-workspaces').hidden = state.workspaces === null || rows.length > 0;
  const busy = state.setupPending.has('workspace');
  byId('workspace-list').replaceChildren(...(state.workspaces === null ? [el('p', 'muted fs13', 'Loading the workspaces…')] : rows.map((row) => {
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
    const engine = el('span', 'set-ws-engine');
    engine.setAttribute('role', 'cell');
    // The column's name, which a phone shows before the value (app.css), its heads hidden there.
    engine.dataset.label = 'Engine';
    const mode = el('span', 'set-engine', engineWords(row.name));
    mode.dataset.engineMode = row.name;
    engine.append(mode);
    const live = el('span', 'set-ws-live', row.liveJobs > 0 ? String(row.liveJobs) : 'None');
    live.setAttribute('role', 'cell');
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
    toggle.addEventListener('click', () => (open ? closeWorkspaceForm() : openWorkspaceEdit(row.name)));
    actions.append(toggle);
    line.append(name, path, delivery, engine, live, actions);
    item.append(line);
    if (open && stg.edit !== null) {
      renderEditForm(stg.edit, row);
      item.append(stg.edit.node);
      item.classList.add('open');
    }
    return item;
  })));
  renderEngineCells();
}

// The Add form: shown while open, its When a job is ready on the default until changed, with the
// choice explained below it.
function renderAddForm(): void {
  const form = byId('workspace-form');
  form.hidden = !stg.adding;
  const opener = byId('workspace-add-open');
  opener.textContent = stg.adding ? 'Close' : 'Add a workspace';
  opener.setAttribute('aria-expanded', String(stg.adding));
  const select = byIdAs('workspace-handoff', 'select');
  if (select.dataset.inherited === '1') {
    select.value = defaultHandoff();
  }
  const choice: Delivery = select.value === 'off' ? 'off' : 'checkout';
  byId('workspace-handoff-hint').textContent = DELIVERY_HINT[choice] + (select.dataset.inherited === '1' ? DELIVERY_INHERITED : '');
  byIdAs('workspace-add', 'button').disabled = state.setupPending.has('workspace');
}

// Add: the empty form above the rows; an open Edit folds first (one form at a time).
function openWorkspaceAdd(): void {
  if (stg.adding) {
    closeWorkspaceForm();
    return;
  }
  stg.edit = null;
  stg.adding = true;
  stg.addOpened += 1;
  for (const id of ['workspace-name', 'workspace-path', 'workspace-description', 'workspace-app', 'workspace-color'] as const) {
    (byId(id) as Field).value = '';
  }
  byIdAs('workspace-track', 'input').checked = false;
  byIdAs('workspace-mywork', 'input').checked = false;
  byIdAs('workspace-handoff', 'select').dataset.inherited = '1';
  renderAddForm();
  renderWorkspaceRows();
  byId('workspace-name').focus();
}

// Close, Cancel or Escape: the open form folds, nothing is sent.
function closeWorkspaceForm(): void {
  const edited = stg.edit?.name;
  stg.adding = false;
  stg.edit = null;
  if (enginePanel !== null) {
    enginePanel = null;
  }
  renderAddForm();
  renderWorkspaceRows();
  const opener = edited === undefined ? byId('workspace-add-open') : [...byId('workspace-list').querySelectorAll<HTMLElement>('[data-ws-edit]')].find((node) => node.dataset.wsEdit === edited);
  opener?.focus();
}

// The Add form as typed, every field and whether When a job is ready still shows the default.
function addDraft(): string {
  const select = byIdAs('workspace-handoff', 'select');
  const fields = (['workspace-name', 'workspace-path', 'workspace-color', 'workspace-description', 'workspace-app'] as const).map((id) => (byId(id) as Field).value);
  return JSON.stringify([...fields, select.value, select.dataset.inherited === '1', byIdAs('workspace-track', 'input').checked, byIdAs('workspace-mywork', 'input').checked]);
}

async function submitWorkspace(): Promise<void> {
  const name = byIdAs('workspace-name', 'input').value.trim();
  const path = byIdAs('workspace-path', 'input').value.trim();
  // When a job is ready: absent while it shows the default (SF_HANDOFF applies). Its colour on the
  // board; empty: the server picks one by its name. Its description, app and digest switches;
  // empty or off: none, its name, off.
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
  // Registered: the form folds only while it is still the one sent, unchanged. A value typed during
  // the request, or Add closed and opened again for another workspace, is a newer draft: it stays
  // open and unsent.
  if (result !== undefined && stg.adding && stg.addOpened === opened && addDraft() === sent) {
    stg.adding = false;
    renderAddForm();
  }
}

// The colour the Edit form opens with, or 'auto': the row's colour when it is not the one its name
// picks (the sum of the name's UTF-16 code units mod the palette's size, src/registry.ts). The row
// carries only the colour in effect, so a stored colour equal to the name's opens as 'auto'; the
// colour is sent only once changed, so such a colour stays stored.
function ownColor(row: WorkspaceRow): string {
  let sum = 0;
  for (let index = 0; index < row.name.length; index += 1) {
    sum += row.name.charCodeAt(index);
  }
  return WS_COLORS.includes(row.color) && row.color !== WS_COLORS[sum % WS_COLORS.length] ? row.color : 'auto';
}

// A field of the Edit form: its label, the control and the help text under it.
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

// The copy of src/registry.ts MAX_LABEL_CHARS: the Label field's maxLength.
const WS_LABEL_CHARS = 24;
// The workspace colours as the selects name them.
const colorName = (color: string): string => `${color.charAt(0).toUpperCase()}${color.slice(1)}`;

// A part of the Edit form, as openWorkspaceEdit made it: a missing one or one of another tag is a
// broken form and throws.
function wsPart<K extends keyof HTMLElementTagNameMap>(form: HTMLElement, key: string, tag: K): HTMLElementTagNameMap[K] {
  const node = form.querySelector(`[data-wsf="${key}"]`);
  if (!isTag(node, tag)) {
    throw new Error(`The Edit form has no <${tag}> ${key}`);
  }
  return node;
}

// The Edit form's fields and their values, as compared for Save.
const EDIT_KEYS = ['path', 'delivery', 'description', 'color', 'label'] as const;
type EditKey = typeof EDIT_KEYS[number];
function editValues(form: HTMLElement): Record<EditKey, string> {
  return Object.fromEntries(EDIT_KEYS.map((key) => [key, (form.querySelector(`[data-wsf="${key}"]`) as Field | null)?.value ?? ''])) as Record<EditKey, string>;
}

// The fields changed since the form opened or was last saved.
function editChanged(edit: WorkspaceForm): EditKey[] {
  const now = editValues(edit.node);
  return EDIT_KEYS.filter((key) => now[key] !== edit.initial[key]);
}

// Edit: below its row, the checkout's path, When a job is ready (Land it on its own only where it
// may), Description (its placeholder the repository's own), Colour and Label beside it (its
// placeholder the name), the engine with Engine…, Save, Cancel and Remove…. An open Add folds first.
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
  const engine = el('div', 'field');
  engine.append(el('span', 'set-label', 'Engine'));
  const engineLine = el('div', 'row');
  const mode = el('code', 'set-engine', engineWords(name));
  mode.dataset.engineMode = name;
  const engineButton = button('btn btn-sm', 'Engine…', { wsf: 'engine' });
  engineButton.addEventListener('click', () => openEngine(name));
  engineLine.append(mode, engineButton);
  engine.append(engineLine, el('p', 'hint', 'Classic or the workflow engine. A switch waits for your yes on a canary.'));
  const engineSlot = el('div', 'set-engine-panel');
  engineSlot.dataset.wsf = 'engine-panel';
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
    colorLabel, engine,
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
  form.append(grid, engineSlot, buttons, confirm, status);
  const edit: WorkspaceForm = { name, node: form, initial: editValues(form), delivery, status: null, removing: false };
  form.addEventListener('input', () => renderEditForm(edit, currentRow(name)));
  form.addEventListener('change', () => renderEditForm(edit, currentRow(name)));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorkspaceEdit(edit);
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && event.defaultPrevented !== true) {
      event.preventDefault();
      closeWorkspaceForm();
    }
  });
  stg.edit = edit;
  enginePanel = null;
  renderWorkspaceRows();
  path.focus();
}

const currentRow = (name: string): WorkspaceRow | undefined => (state.workspaces ?? []).find((row) => row.name === name);

// The Edit form's live parts from its values and the row: the delivery's words, Save (on once a
// value changed), Remove… (off with live jobs, the reason beside it), its confirmation, the engine
// panel and the status line.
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
  const slot = form.querySelector<HTMLElement>('[data-wsf="engine-panel"]');
  if (slot !== null) {
    slot.replaceChildren(...(enginePanel?.workspace === edit.name ? [enginePanel.node] : []));
  }
  const engine = form.querySelector<HTMLButtonElement>('[data-wsf="engine"]');
  if (engine !== null) {
    engine.disabled = enginePanel?.workspace === edit.name;
  }
  const status = wsPart(form, 'status', 'div');
  status.className = edit.status === null ? 'status' : `status ${edit.status.level}`;
  status.textContent = edit.status?.text ?? '';
}

// Save: only the fields changed, so the others stay as stored, also when saved meanwhile elsewhere
// (the Morning digest's App and switches, another device). When a job is ready is sent only once
// changed (an inherited hand-over stays inherited); landing sends auto_land true with handoff off,
// leaving it auto_land false; other edits send no auto_land. The form stays, "Saved HH:MM".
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
    // The answer is the saved row: the next Save compares with it, before the stream's event. The
    // new baseline is what was sent, not the form now: a field typed during the Save stays unsaved.
    replaceRow(saved);
    edit.delivery = workspaceDelivery(currentRow(edit.name) ?? row);
    edit.initial = values;
  }
  renderSetup();
}

// Remove… confirmed: the registration only; the form folds once it is gone.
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

// The answer of a workspace's Edit, the saved row, in place of the row read last (before the
// stream's event says the same): a key it lacks (a label cleared) is gone; Vision, which only the
// workspaces payload carries, stays.
function replaceRow(saved: unknown): void {
  if (isRecord(saved) && typeof saved.name === 'string' && state.workspaces !== null) {
    state.workspaces = state.workspaces.map((each) => (each.name === saved.name ? { ...(saved as unknown as WorkspaceRow), ...(each.vision === true ? { vision: true as const } : {}) } : each));
  }
}

// ---------- The page's controls ----------

function initSettings(): void {
  byId('settings-index').addEventListener('click', onSettingsIndex);
  const scroller = byId('settings-scroll');
  scroller.addEventListener('scroll', onSettingsScroll);
  // The user's own scroll ends the anchor: the page no longer pulls the section back.
  for (const name of ['wheel', 'touchstart', 'keydown', 'mousedown']) {
    scroller.addEventListener(name, () => {
      stg.anchor = null;
    });
  }
  byId('workspace-add-open').addEventListener('click', openWorkspaceAdd);
  byId('workspace-add-cancel').addEventListener('click', closeWorkspaceForm);
  byId('workspace-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitWorkspace();
  });
  byId('workspace-form').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWorkspaceForm();
    }
  });
  byId('workspace-handoff').addEventListener('change', () => {
    delete byIdAs('workspace-handoff', 'select').dataset.inherited;
    renderAddForm();
  });
  // The Morning digest section: typed values stay until saved.
  byId('digest-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitDigestSettings();
  });
  for (const id of ['digest-at', 'digest-weekdays', 'digest-language']) {
    byId(id).addEventListener('input', () => (state.digestDirty = true));
    byId(id).addEventListener('change', () => (state.digestDirty = true));
  }
  byId('skills-refresh').addEventListener('click', () => void loadSkills());
  byId('settings-open-workflow').addEventListener('click', () => openWorkflow());
}
