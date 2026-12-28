// workflow-file-start.js, what stands before the editor of a new workflow file: the setup of New workflow
// at #workflows?ws=<workspace>&mode=new, with &from=<id> for a workflow of the factory, and of Import
// workflow at &mode=import. Both are modes of the page of one workflow (workflow-file.ts). "Continue"
// gives the first text to the editor (workflow-file-editor.ts), which keeps it as a draft. The setup
// itself keeps nothing: leaving the page forgets it. No name and no text goes to the factory from here.
'use strict';

type WfsStart = 'default' | 'classic' | 'steps' | 'copy';

// A new object for each opening, so that a reply knows whether its setup is still on the page.
interface WfsSetup {
  // The workspace's rows of the list of workflows, which hold the names in use.
  names: WorkflowListRow[] | 'reading' | 'failed' | 'unregistered';
  // The form stays from the first answer on, also while the names are read again.
  shown: boolean;
  name: string;
  // The person typed the name or chose a start, which nothing else changes from then on.
  named: boolean;
  chosen: boolean;
  start: WfsStart;
  source: string | null;
  // The exact text of the local file.
  file: { name: string; text: string } | null;
  // The local file that is read now.
  picking: File | null;
  copy: 'reading' | 'failed' | null;
  errors: Record<'name' | 'file' | 'source', string | null>;
}
const wfs: { now: WfsSetup | null } = { now: null };

// The open field of "Change name". A new object for each opening, for the same reason.
interface WfsRename { value: string; error: string | null; names: 'reading' | 'failed' | null }

const WFS_ID = /^[a-z][a-z0-9_-]*$/;
const WFS_MAX_ID = 100;
const WFS_MAX_BYTES = 65_536;
const WFS_EXTENSION = '.yaml';
const WFS_BAD_NAME = 'Start with a lowercase letter. Use lowercase letters, digits, underscores or hyphens, up to 100 characters.';
const WFS_TAKEN = 'A workflow with this name already exists. Choose another name.';
const WFS_IN_TAB = 'This tab holds an unsaved text of a workflow with this name. Choose another name.';
const WFS_BAD_FILE = 'Choose a UTF-8 .yaml file of at most 65,536 bytes.';
const WFS_UNREAD_NAMES = 'Workflow names could not be read.';
const WFS_READING_NAMES = 'Reading the workflow names…';
const WFS_UNREAD_FILE = 'The workflow file could not be read.';
const WFS_UNREGISTERED = 'This workspace is not registered.';
const WFS_STARTS: ReadonlyArray<readonly [WfsStart, string, string]> = [
  ['default', 'The default, with your settings', 'Runs as this workspace usually does. The file names only what differs.'],
  ['classic', 'Classic with code', 'The factory\'s usual steps for a change to code. The file names only what differs.'],
  ['steps', 'Own steps without code', 'Steps of your own alone. The first one asks you a question.'],
  ['copy', 'Copy a workflow', 'Starts from a workflow of this workspace, which stays as it is.'],
];

const wfsHash = (workspace: string, mode: 'new' | 'import', from = ''): string => `workflows?${new URLSearchParams({ ws: workspace, mode, ...(from === '' ? {} : { from }) }).toString()}`;

// The way in from the list, from a workflow of the factory and from the settings of a factory default.
function wfsLink(className: string, text: string, workspace: string, mode: 'new' | 'import', from = '', leave?: () => void): HTMLAnchorElement {
  const link = wfeLink(className, text, leave);
  link.setAttribute('href', `#${wfsHash(workspace, mode, from)}`);
  return link;
}

const wfsExtends = (id: string): string => `schema_version: 1\nextends: ${id}\n`;
const WFS_OVER_DEFAULT = `${wfsExtends('default')}# Add only what differs, for example another effort for a step.\n`;
// The quotation marks keep a name such as true a text.
const wfsSteps = (id: string): string => `schema_version: 1
id: "${id}"
flow:
  id: steps
  kind: sequential
  children:
    - id: ready
      action: ask
      text: Is this ready?
`;

// The text with the new name in the first line at its root that begins with "id:", when that line holds
// the old name and nothing else but a comment. Only the value changes.
function wfsRenamed(text: string, old: string, name: string): string {
  const line = /(?<![^\r\n])id:[^\r\n]*/.exec(text);
  const found = line === null ? null : /^(id:[ \t]+)("[^"]*"|'[^']*'|[^\s"']\S*)(?=[ \t]*$|[ \t]+#)/.exec(line[0]);
  if (line === null || found === null || ![old, `"${old}"`, `'${old}'`].includes(found[2]!)) {
    return text;
  }
  const at = line.index + found[1]!.length;
  return `${text.slice(0, at)}"${name}"${text.slice(at + found[2]!.length)}`;
}

const wfsHeldInTab = (workspace: string, id: string): boolean => {
  const draft = wfe.drafts.get(wfeKey({ workspace, id, mode: 'edit' }));
  return draft !== undefined && wfeHeld(draft);
};
// Why a new file cannot have this name, or null. The server says what else it refuses.
function wfsNameProblem(rows: readonly WorkflowListRow[], workspace: string, name: string): string | null {
  if (!WFS_ID.test(name) || name.length > WFS_MAX_ID) {
    return WFS_BAD_NAME;
  }
  return rows.some(({ id }) => id === name) ? WFS_TAKEN : wfsHeldInTab(workspace, name) ? WFS_IN_TAB : null;
}

function wfsOpen(): void {
  const setup: WfsSetup = {
    names: 'reading', shown: false, name: '', named: false, chosen: false, start: 'default', source: null, file: null, picking: null, copy: null,
    errors: { name: null, file: null, source: null },
  };
  wfs.now = setup;
  wfe.view = 'setup';
  wfeDraw();
  void wfsRead(setup);
}

function wfsLeave(): void {
  wfs.now = null;
}

async function wfsRead(setup: WfsSetup): Promise<void> {
  setup.names = 'reading';
  wfsFill();
  const names = await wflRows(wff.workspace);
  if (wfs.now !== setup) {
    return;
  }
  setup.names = names;
  if (Array.isArray(names)) {
    const starter = names.find(({ id, source }) => id === wff.from && source === 'template');
    if (!setup.chosen && starter !== undefined) {
      setup.start = 'copy';
    }
    setup.source = starter?.id ?? names.find((row) => row.default)?.id ?? wfsSources(names)[0]?.id ?? null;
  }
  if (setup.shown && names !== 'unregistered') {
    wfsFill();
    return;
  }
  setup.shown = names !== 'unregistered';
  wfeDraw();
  wfsEnter();
}

// The first field takes the focus that is still on the first crumb.
function wfsEnter(): void {
  if (document.activeElement === wffPage().querySelector('.crumbs .back')) {
    wfsFirst()?.focus({ preventScroll: true });
  }
}
const wfsFirst = (): HTMLElement | null => wfsPart(wff.mode === 'import' ? 'choose' : 'name');
const wfsPart = <T extends HTMLElement>(name: string): T | null => wffPage().querySelector<T>(`[data-wfe="${name}"]`);
const wfsSources = (rows: readonly WorkflowListRow[]): WorkflowListRow[] => rows.filter(({ source }) => source !== 'invalid-name');

// "Workflow name", here and at "Change name".
function wfsNameField(typed: (value: string) => void): HTMLElement {
  const field = el('div', 'field');
  const label = el('label', '', 'Workflow name');
  label.htmlFor = 'wfs-name';
  const input = el('input');
  input.id = 'wfs-name';
  input.type = 'text';
  input.dataset.wfe = 'name';
  for (const [attribute, value] of [['autocomplete', 'off'], ['autocapitalize', 'off'], ['spellcheck', 'false'], ['aria-describedby', 'wfs-name-error']] as const) {
    input.setAttribute(attribute, value);
  }
  input.addEventListener('input', () => typed(input.value));
  field.append(label, input, wfsError('name'));
  return field;
}
function wfsError(name: string): HTMLElement {
  const node = el('p', 'nt-err');
  node.id = `wfs-${name}-error`;
  node.hidden = true;
  return node;
}
function wfsNameFill(value: string, error: string | null, locked: boolean): void {
  const input = wfsPart<HTMLInputElement>('name');
  if (input === null) {
    return;
  }
  if (input.value !== value) {
    input.value = value;
  }
  input.disabled = locked;
  wfsErrorFill('name', input, error);
}
function wfsErrorFill(name: string, field: HTMLElement | null, error: string | null): void {
  const node = byId(`wfs-${name}-error`);
  setText(node, error ?? '');
  node.hidden = error === null;
  if (field !== null) {
    setAttr(field, 'aria-invalid', error === null || isTag(field, 'button') ? null : 'true');
  }
}

function wfsBody(): HTMLElement[] {
  const setup = wfs.now;
  if (setup === null || !setup.shown) {
    const gone = setup?.names === 'unregistered';
    return [el('p', gone ? 'fs13' : 'muted fs13', gone ? WFS_UNREGISTERED : WFS_READING_NAMES)];
  }
  const name = wfsNameField((value) => {
    setup.name = value;
    setup.named = true;
    setup.errors.name = null;
    wfsFill();
  });
  return [wfsForm(wff.mode === 'import' ? [wfsFileField(setup), name] : [name, wfsChoices(setup)], 'Continue', () => void wfsContinue(), wfsRetry)];
}

// The setup or "Change name": its fields, one line for what is read, the button that goes on and Retry.
function wfsForm(fields: readonly HTMLElement[], text: string, go: () => void, retry: () => void): HTMLElement {
  const form = el('form', 'wfs');
  form.setAttribute('novalidate', '');
  const status = el('p', 'fs13');
  status.id = 'wfs-status';
  status.setAttribute('role', 'status');
  const acts = el('div', 'nt-actions');
  acts.append(wfeButton('btn primary', 'go', text, go), wfeButton('btn', 'retry', 'Retry', retry));
  form.append(...fields, status, acts);
  // Enter in the name. The buttons are no submit buttons, so a click comes here once.
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    go();
  });
  return form;
}
function wfsFormFill(text: string, failed: boolean, off: boolean): void {
  const status = byId('wfs-status');
  setText(status, text);
  status.className = failed ? 'err-text fs13' : 'muted fs13';
  status.hidden = text === '';
  wfsPart<HTMLButtonElement>('go')!.disabled = off;
  wfsPart('retry')!.hidden = !failed;
}

function wfsChoices(setup: WfsSetup): HTMLElement {
  const set = el('fieldset', 'nt-planner nt-workflows');
  set.append(el('legend', '', 'Start from'));
  for (const [start, title, words] of WFS_STARTS) {
    const card = el('label', 'nt-choice');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'wfs-start';
    radio.value = start;
    radio.dataset.wfe = `start-${start}`;
    radio.addEventListener('change', () => {
      Object.assign(setup, { start, chosen: true, copy: null } satisfies Partial<WfsSetup>);
      setup.errors.source = null;
      wfsFill();
    });
    const text = el('span');
    text.append(el('b', '', title), el('span', '', words));
    card.append(radio, text);
    set.append(card);
  }
  const field = el('div', 'field');
  field.id = 'wfs-source';
  const label = el('label', '', 'Workflow to copy');
  label.htmlFor = 'wfs-source-pick';
  const pick = el('select');
  pick.id = 'wfs-source-pick';
  pick.dataset.wfe = 'source';
  pick.setAttribute('aria-describedby', 'wfs-source-error');
  pick.addEventListener('change', () => {
    Object.assign(setup, { source: pick.value, copy: null } satisfies Partial<WfsSetup>);
    setup.errors.source = null;
    wfsFill();
  });
  field.append(label, pick, wfsError('source'));
  set.append(field);
  return set;
}

function wfsFileField(setup: WfsSetup): HTMLElement {
  const field = el('div', 'field');
  const row = el('div', 'wfs-file');
  const chooser = el('input');
  chooser.type = 'file';
  chooser.hidden = true;
  chooser.setAttribute('accept', WFS_EXTENSION);
  chooser.dataset.wfe = 'file';
  chooser.addEventListener('change', () => {
    const file = chooser.files?.[0];
    // The same file can be chosen again after it changed.
    chooser.value = '';
    if (file !== undefined) {
      void wfsPick(setup, file);
    }
  });
  const choose = button('btn', 'Choose YAML file', { wfe: 'choose' });
  choose.setAttribute('aria-describedby', 'wfs-file-name wfs-file-error');
  choose.addEventListener('click', () => chooser.click());
  const name = el('span', 'muted fs13');
  name.id = 'wfs-file-name';
  row.append(choose, name, chooser);
  field.append(row, wfsError('file'));
  return field;
}

// The exact text, a byte order mark too, or null for a file that cannot be taken.
async function wfsLocalText(file: File): Promise<string | null> {
  if (!file.name.endsWith(WFS_EXTENSION) || file.size > WFS_MAX_BYTES) {
    return null;
  }
  try {
    const bytes = await file.arrayBuffer();
    return bytes.byteLength > WFS_MAX_BYTES ? null : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { // Not UTF-8, or the browser could not read the file: it cannot be taken, as the page says.
    return null;
  }
}

async function wfsPick(setup: WfsSetup, file: File): Promise<void> {
  setup.picking = file;
  wfsFill();
  const text = await wfsLocalText(file);
  if (wfs.now !== setup || setup.picking !== file) {
    return;
  }
  setup.picking = null;
  setup.file = text === null ? null : { name: file.name, text };
  setup.errors.file = text === null ? WFS_BAD_FILE : null;
  if (!setup.named) {
    setup.name = text === null ? '' : file.name.slice(0, -WFS_EXTENSION.length);
    setup.errors.name = null;
  }
  wfsFill();
}

function wfsFill(): void {
  const setup = wfs.now;
  if (setup === null || wfsPart('go') === null) {
    return;
  }
  const { names, errors, copy, file } = setup;
  const locked = copy === 'reading';
  wfsNameFill(setup.name, errors.name, locked);
  if (wff.mode === 'import') {
    setText(byId('wfs-file-name'), setup.picking !== null ? 'Reading the file…' : file?.name ?? 'No file chosen.');
    wfsErrorFill('file', wfsPart('choose'), errors.file);
  } else {
    for (const [start] of WFS_STARTS) {
      const radio = wfsPart<HTMLInputElement>(`start-${start}`)!;
      radio.checked = setup.start === start;
      radio.disabled = locked;
    }
    wfsSourceFill(setup, locked);
  }
  wfsFormFill(
    names === 'reading' ? WFS_READING_NAMES : names === 'failed' ? WFS_UNREAD_NAMES : locked ? ED_READING : copy === 'failed' ? WFS_UNREAD_FILE : '',
    names === 'failed' || copy === 'failed', !Array.isArray(names) || locked || setup.picking !== null,
  );
}

function wfsSourceFill(setup: WfsSetup, locked: boolean): void {
  byId('wfs-source').hidden = setup.start !== 'copy';
  const pick = wfsPart<HTMLSelectElement>('source')!;
  if (Array.isArray(setup.names) && pick.children.length === 0) {
    pick.append(...wfsSources(setup.names).map((row) => {
      const option = el('option', '', `${workflowName(row)}${row.default ? ' (default)' : ''}${row.problem === null ? '' : ' · cannot be used'}`);
      option.value = row.id;
      return option;
    }));
  }
  if (setup.source !== null && pick.value !== setup.source) {
    pick.value = setup.source;
  }
  pick.disabled = locked || pick.children.length === 0;
  wfsErrorFill('source', pick, setup.errors.source);
}

// The button goes with its line, so the first field has the focus while the names are read.
function wfsRetry(): void {
  const setup = wfs.now;
  if (setup === null) {
    return;
  }
  if (setup.names === 'failed') {
    void wfsRead(setup);
    wfsFirst()?.focus({ preventScroll: true });
  } else {
    void wfsContinue();
  }
}

async function wfsContinue(): Promise<void> {
  const setup = wfs.now;
  if (setup === null || !Array.isArray(setup.names) || setup.copy === 'reading' || setup.picking !== null) {
    return;
  }
  const { name, start, file } = setup;
  const importing = wff.mode === 'import';
  setup.errors = { name: wfsNameProblem(setup.names, wff.workspace, name), file: importing && file === null ? WFS_BAD_FILE : null, source: null };
  setup.copy = null;
  wfsFill();
  if (setup.errors.file !== null || setup.errors.name !== null) {
    wfsPart(setup.errors.file !== null ? 'choose' : 'name')?.focus();
    return;
  }
  if (importing) {
    wfeBegin(name, file!.text);
  } else if (start !== 'copy') {
    wfeBegin(name, start === 'default' ? WFS_OVER_DEFAULT : start === 'classic' ? wfsExtends('classic') : wfsSteps(name));
  } else {
    const row = setup.names.find(({ id }) => id === setup.source);
    if (row?.source === 'template') {
      wfeBegin(name, wfsExtends(row.id));
    } else if (row !== undefined) {
      await wfsCopy(setup, row.id);
    }
  }
}

// The saved text of an own workflow. The dashboard copies only a file that it could also save.
async function wfsCopy(setup: WfsSetup, source: string): Promise<void> {
  const { workspace } = wff;
  setup.copy = 'reading';
  wfeParkFocus();
  wfsFill();
  const found = await wfeFetch(workspace, source);
  if (wfs.now !== setup) {
    return;
  }
  setup.copy = found === 'failed' ? 'failed' : null;
  if (found === 'page' || found === 'settings') {
    // Its file is gone since the names were read, and the factory's workflow of this name took its place.
    wfeBegin(setup.name, wfsExtends(source));
    return;
  }
  if (found !== 'failed' && 'saved' in found) {
    wfeBegin(setup.name, `${found.mark}${wfsRenamed(found.text, source, setup.name)}`);
    return;
  }
  setup.errors.source = found === 'failed' ? null : found.problem;
  wfsFill();
  wfsUnpark(found === 'failed' ? 'retry' : 'source');
}

// The bar has the focus while a request runs. It gives it up only when the person did not move it.
function wfsUnpark(name: string): void {
  if (document.activeElement === wfeBarNode()) {
    wfsPart(name)?.focus();
  }
}

// "Change name", above the text of a new file whose name was refused. It saves nothing.
function wfsRenameStart(): void {
  const draft = wfeDraft();
  if (draft === undefined || wfeBusy(draft)) {
    return;
  }
  draft.rename = { value: draft.id, error: null, names: null };
  wfeFill();
  wfsPart('name')?.focus();
}

function wfsRenameEnd(): void {
  const draft = wfeDraft();
  if (draft === undefined) {
    return;
  }
  draft.rename = null;
  wfeFill();
  wfsPart('rename')?.focus({ preventScroll: true });
}

function wfsRenameForm(draft: WfeDraft): HTMLElement {
  const name = wfsNameField((value) => {
    if (draft.rename !== null) {
      Object.assign(draft.rename, { value, error: null } satisfies Partial<WfsRename>);
      wfeFill();
    }
  });
  const use = (): void => void wfsRenameUse();
  const form = wfsForm([name], 'Use this name', use, use);
  form.querySelector('.nt-actions')!.append(wfeButton('btn', 'cancel', 'Cancel', wfsRenameEnd));
  return form;
}

function wfsRenameFill(draft: WfeDraft): void {
  const place = byId('wfs-rename');
  const { rename } = draft;
  place.hidden = rename === null;
  if (rename === null) {
    place.replaceChildren();
    return;
  }
  if (place.children.length === 0) {
    place.append(wfsRenameForm(draft));
  }
  const reading = rename.names === 'reading';
  wfsNameFill(rename.value, rename.error, reading);
  wfsFormFill(reading ? WFS_READING_NAMES : rename.names === 'failed' ? WFS_UNREAD_NAMES : '', rename.names === 'failed', reading);
}

async function wfsRenameUse(): Promise<void> {
  const draft = wfeDraft();
  const rename = draft?.rename ?? null;
  if (draft === undefined || rename === null || rename.names === 'reading') {
    return;
  }
  Object.assign(rename, { error: null, names: 'reading' } satisfies Partial<WfsRename>);
  wfeParkFocus();
  wfeFill();
  const names = await wflRows(draft.workspace);
  // The field was closed, or the page was left.
  if (draft.rename !== rename) {
    return;
  }
  rename.names = names === 'failed' ? 'failed' : null;
  rename.error = names === 'unregistered' ? WFS_UNREGISTERED : Array.isArray(names) ? wfsNameProblem(names, draft.workspace, rename.value) : null;
  if (!Array.isArray(names) || rename.error !== null) {
    wfeFill();
    wfsUnpark(names === 'failed' ? 'retry' : 'name');
    return;
  }
  const { id, text, saved } = draft;
  const next = wfsRenamed(text, id, rename.value);
  wfe.at = yamlMoved(yamlLf(text), yamlLf(next))(wfe.at);
  Object.assign(draft, {
    id: rename.value, file: wfeFile(draft.workspace, rename.value), text: next, saved: wfsRenamed(saved, id, rename.value), edits: draft.edits + 1,
    note: null, fault: null, refused: null, rename: null,
  } satisfies Partial<WfeDraft>);
  wfeFill();
  wfsUnpark('save');
}
