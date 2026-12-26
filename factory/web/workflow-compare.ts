// workflow-compare.js, the dashboard's script right after workflow-step.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-compare.ts into dist/web/: the Workflow page's third view,
// "Compare workspaces". One table has the values that the page's form can change, a column for each
// entry of the page's list ("All workspaces" first) and a row for each value by its place in the file,
// under the name of its step. A cell is a button that opens its value in the panel, with the controls of
// the steps (workflow-form.js), for the workspace of its column.
//
// The column of the workspace that the page shows is drawn from what the page has (wf), which the page
// itself keeps up to date; every other one from an answer of its own (cw.columns), read one after another
// each time the view opens and again after a Save of a file that it goes by. For a workspace with unsaved
// changes the check of its text belongs to that read. An answer counts only for the very entry of
// cw.columns that its read began with: whatever makes it out of date puts another entry there.
//
// A cell of another column turns the page to that workspace without a read and without an entry in the
// browser's history (cwTurn): what the page had goes into the column that is left, what the column had
// becomes the page's, and the drafts stay. Every string of the answers is set as text. A classic script,
// loaded in order with defer, sharing the page's globals with the others. This file has no import or
// export on purpose: the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// More columns than these are never side by side: each row is a block then, at any width.
const CW_BESIDE = 6;

// The column of a workspace that the page does not show: its last answer, which shows until the next one
// (null: none yet, or the last read failed), and whether it is read, to be read (due) or being read.
interface CwColumn { data: WorkflowViewPayload | null; state: 'read' | 'due' | 'reading' | 'failed' }
type CwPlace = { workspace: string; at: string };

// The comparison: its columns, whether they are being read (cwRead), whether only the rows that differ
// show, which stays while the dashboard is open, and the cell whose value the panel has (null: none).
const cw: { columns: Map<string, CwColumn>; busy: boolean; only: boolean; open: CwPlace | null } = { columns: new Map(), busy: false, only: false, open: null };

const cwShows = (): boolean => ui.screen === 'workflow' && wf.view === 'compare';
// Whether there is something to compare: two workspaces, without counting "All workspaces".
const cwOffered = (): boolean => wf.workspaces.length >= 2;
const cwNames = (): string[] => [WP_ALL, ...wf.workspaces];
const cwName = (workspace: string): string => (workspace === WP_ALL ? 'All workspaces' : workspace);
const cwCellName = ({ workspace, at }: CwPlace): string => `cell:${workspace}:${at}`;
// A column's name as it is headed, with a mark while its workspace has unsaved changes.
const cwHeading = (workspace: string): string => {
  const draft = ed.drafts.get(workspace);
  return `${cwName(workspace)}${draft !== undefined && edDirty(draft) ? ' · not saved' : ''}`;
};

// The view opened, opened anew or left: nothing of before counts, and answers under way are dropped.
function cwOpening(): void {
  cw.columns = new Map();
  cw.busy = false;
  cw.open = null;
}

// ---------- The reading ----------

// What a column is drawn from; null: nothing yet, or its read failed.
function cwData(workspace: string): WorkflowViewPayload | null {
  if (workspace !== wf.workspace) {
    return cw.columns.get(workspace)?.data ?? null;
  }
  return wf.selection === null ? null
    : {
      workspaces: wf.workspaces, selection: wf.selection, can_edit_overlay: wf.canEdit, codex_defaults: wf.codex, addresses: wf.addresses,
      ...(wf.lastMessages === undefined ? {} : { last_messages: wf.lastMessages }), ...(wf.form === null ? {} : { form: wf.form }),
    };
}

// The page took over an answer of its own. With one workspace there is nothing to compare: the steps
// show, in the same history entry. Else the other columns are read.
function cwTaken(): void {
  if (wf.view !== 'compare') {
    return;
  }
  if (!cwOffered()) {
    cwOpening();
    wf.view = 'steps';
    setHash(true);
    return;
  }
  cwRead();
}

// The columns that are due are read, one after another, and those that are new; also beside a page whose
// own read failed, once it knows the workspaces.
function cwRead(): void {
  if (!cwShows() || !cwOffered() || wf.workspace === null) {
    return;
  }
  // The page reads that one itself.
  cw.columns.delete(wf.workspace);
  for (const name of cwNames()) {
    if (name !== wf.workspace && !cw.columns.has(name)) {
      cw.columns.set(name, { data: null, state: 'due' });
    }
  }
  if (!cw.busy) {
    void cwReadAll();
  }
}

async function cwReadAll(): Promise<void> {
  const { columns } = cw;
  cw.busy = true;
  for (;;) {
    const name = cwNames().find((item) => item !== wf.workspace && columns.get(item)?.state === 'due');
    if (name === undefined) {
      cw.busy = false;
      return;
    }
    await cwReadOne(name);
    if (columns !== cw.columns) {
      return;
    }
  }
}

// One column read as the page reads a workspace, with the check of its unsaved text: what other files
// give may have changed since the last one. An answer for another workspace, or one that cannot be
// drawn, is none, and the next column is read after it as after any other.
async function cwReadOne(name: string): Promise<void> {
  const column: CwColumn = { data: cw.columns.get(name)?.data ?? null, state: 'reading' };
  cw.columns.set(name, column);
  const drafts = new Set(ed.drafts.values());
  const draft = ed.drafts.get(name);
  let data: WorkflowViewPayload | null = null;
  let check: EdCheck | null = null;
  try {
    const answer = wfAnswer(await edAnswer(getText(wfPath(name))), name);
    check = draft === undefined || !edDirty(draft) ? null : wfCheck(await edAnswer(post(`${overlayPath(name)}/validate`, { content: draft.text })), name, answer);
    data = answer;
  } catch { // refused, cut, too late or not such an answer: the column says so, with Retry
  }
  if (cw.columns.get(name) !== column) {
    return;
  }
  cw.columns.set(name, { data, state: data === null ? 'failed' : 'read' });
  if (data !== null) {
    edPageRead(data.selection, drafts);
  }
  if (check !== null && draft !== undefined && ed.drafts.get(name) === draft) {
    draft.check = check;
    draft.checkError = null;
    draft.failed = check.valid ? null : check.diagnostic;
    draft.seen = check.valid ? check.projection : draft.seen;
  }
  fmDraw();
}

// A Save of a workspace's file ended that wrote it (its projection) or may have (null: no answer, or none that can be used). The
// columns that go by that file are read again, and that workspace's own takes the projection, or is read
// again too where it did not come. The page reads the one that it shows itself (edFollow).
function cwSaved(workspace: string, projection: WfShown | null): void {
  if (!cwShows()) {
    return;
  }
  for (const [name, column] of cw.columns) {
    if (name === wf.workspace) {
      continue;
    }
    // An invalid file's answer had no form, and one under way may be from before the Save.
    const again = edGoesBy(name, workspace) || (name === workspace && (projection === null || column.state !== 'read' || column.data?.selection?.state !== 'ok'));
    if (again) {
      cw.columns.set(name, { data: column.data, state: 'due' });
    } else if (name === workspace && column.data !== null) {
      cw.columns.set(name, { ...column, data: { ...column.data, selection: projection } });
    }
  }
  if (projection === null && wf.workspace === workspace) {
    wf.stale = 'due';
  }
  cwRead();
}

// Retry of a column.
function cwRetry(workspace: string): void {
  if (workspace === wf.workspace) {
    void loadWorkflowView(true);
  } else {
    cw.columns.set(workspace, { data: null, state: 'due' });
    cwRead();
  }
  fmDraw();
  cwFocus(null);
}

// ---------- The values of a column ----------

// A value as its cell has it: the words, whether the workspace's own file sets it, the words after it
// (fmMark), its row's name, and what it is compared by, null where it is each workspace's own.
interface CwCell { words: string; own: boolean; mark: string; label: string; compared: string | null }
// A column's workflow: its steps by their keys (as wfFind has them) in the order of the rail with their
// names, without the part after the job, which has no value that the form can change; the places of each one's values in the order of its details, and the cells by their places.
interface CwView { steps: string[]; names: Map<string, string>; places: Map<string, string[]>; cells: Map<string, CwCell> }

// Compared are the values that hold, not their words: Codex's own where nothing else gives one, and a
// name that is not shown by its mark.
function cwCompared({ mark, value: { field, codex, item } }: FmPlace): string | null {
  if (wpEachOwn(item.value, item.from)) {
    return null;
  }
  return mark !== undefined ? `mark ${mark}` : JSON.stringify(item.value ?? (codex ? wf.codex[field as WpField].value : null));
}

// The places of a step's or a stage's values that the form can change, in the order of the details.
function cwPlaces(shown: WfShown, key: string): string[] {
  const found = wfFind(shown, key);
  const rows = found?.kind === 'stage' ? wfStageSettings(shown, found.stage) : found?.kind === 'step' ? wfStepSettings(shown, found.step) : [];
  return rows.flatMap(([, , at]) => (at !== undefined && shown.choices !== undefined && Object.hasOwn(shown.choices, at) ? [at] : []));
}

// A column's values in the words that the page has for its workspace (wpWithWorkspace). Where a value
// comes from the plan check its cell says so, as the details do. instead: what is drawn in place of
// what shows for that workspace, which is its unsaved text where it has one.
function cwView(data: WorkflowViewPayload, instead?: WorkflowViewSelection | null): CwView | null {
  return wpWithWorkspace(data, () => {
    const shown = instead === undefined ? wfShown() : instead?.state === 'ok' ? instead : null;
    if (shown === null) {
      return null;
    }
    const steps = [...wpPlanningRows(shown).flatMap((row) => [row.key!, ...row.subs.map((sub) => sub.key)]), ...shown.nodes.flatMap((node) => (node.type === 'step' ? [node.id] : []))];
    const view: CwView = { steps, names: new Map(), places: new Map(), cells: new Map() };
    for (const key of steps) {
      const found = wfFind(shown, key);
      view.names.set(key, found === undefined ? key : wfName(found));
      view.places.set(key, cwPlaces(shown, key));
      for (const at of view.places.get(key)!) {
        const place = fmPlace(shown, at);
        if (place !== undefined) {
          const { field, codex, item } = place.value;
          const words = wpItemWords(codex, field, item);
          view.cells.set(at, { words: item.from === 'task_check' ? `${words} · ${WP_AS_CHECK}` : words, ...fmMark(shown, at), label: place.value.label, compared: cwCompared(place) });
        }
      }
    }
    // A row's name says nothing of one workspace: it is the one that all of them have.
    wpWithWorkspace({ ...data, selection: { ...shown, workspace: WP_ALL } }, () => view.cells.forEach((cell, at) => {
      cell.label = fmPlace(shown, at)!.value.label;
    }));
    return view;
  });
}

// Whether a column has a cell at that place now.
const cwHas = ({ workspace, at }: CwPlace): boolean => {
  const data = cwData(workspace);
  return data?.selection?.state === 'ok' && cwView(data)?.cells.has(at) === true;
};

// An order taken into another one: what is missing there stands right after the nearest one that is
// before it in its own order, or first.
function cwMerge(into: string[], order: readonly string[]): void {
  order.forEach((key, index) => {
    if (!into.includes(key)) {
      const before = order.slice(0, index).findLast((item) => into.includes(item));
      into.splice(before === undefined ? 0 : into.indexOf(before) + 1, 0, key);
    }
  });
}

// ---------- The table ----------

type CwDrawn = { workspace: string; view: CwView | null; state: 'read' | 'reading' | 'failed' };

// The columns there are, and the workspaces without one because their saved file has an error.
function cwColumns(): { columns: CwDrawn[]; refused: Array<{ workspace: string; diagnostic: WorkflowViewDiagnostic }> } {
  const columns: CwDrawn[] = [];
  const refused: Array<{ workspace: string; diagnostic: WorkflowViewDiagnostic }> = [];
  for (const workspace of cwNames()) {
    const data = cwData(workspace);
    if (data?.selection?.state === 'invalid') {
      refused.push({ workspace, diagnostic: data.selection.diagnostic });
      continue;
    }
    const failed = workspace === wf.workspace ? wf.error !== null : cw.columns.get(workspace)?.state === 'failed';
    columns.push({ workspace, view: data === null ? null : cwView(data), state: data !== null ? 'read' : failed ? 'failed' : 'reading' });
  }
  return { columns, refused };
}

// Whether a row's value is not the same in every column that is read; a step or a value that one of them
// lacks is a difference. With fewer than two there is nothing to tell apart, so every row counts.
function cwDiffers(columns: readonly CwDrawn[], at: string): boolean {
  const read = columns.filter(({ view }) => view !== null);
  const values = read.flatMap(({ view }) => {
    const cell = view!.cells.get(at);
    return cell === undefined ? ['none'] : cell.compared === null ? [] : [`value ${cell.compared}`];
  });
  return read.length < 2 || new Set(values).size > 1;
}

// The rows by their steps, as they show: all of them, or those that differ and the one of the open cell.
function cwRows(columns: readonly CwDrawn[]): Array<{ name: string; key: string; places: string[] }> {
  const views = columns.flatMap(({ view }) => (view === null ? [] : [view]));
  const steps: string[] = [];
  views.forEach((view) => cwMerge(steps, view.steps));
  return steps.flatMap((key) => {
    const places: string[] = [];
    views.forEach((view) => cwMerge(places, (view.places.get(key) ?? []).filter((at) => view.cells.has(at))));
    const shown = places.filter((at) => !cw.only || cw.open?.at === at || cwDiffers(columns, at));
    return shown.length === 0 ? [] : [{ key, name: views.find((view) => view.names.has(key))!.names.get(key)!, places: shown }];
  });
}

// A part of the table with its role said: as a block it is none to a browser.
function cwPart<K extends 'tr' | 'th' | 'td' | 'thead' | 'tbody'>(tag: K, role: string, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = el(tag, className, text);
  node.setAttribute('role', role);
  return node;
}

function cwHeadCell({ workspace, state }: CwDrawn): HTMLElement {
  const head = cwPart('th', 'columnheader', state === 'read' ? '' : 'cw-waits', cwHeading(workspace));
  head.setAttribute('scope', 'col');
  if (state === 'reading') {
    head.append(el('span', 'cw-state muted', 'Reading…'));
  } else if (state === 'failed') {
    const retry = button('btn small', 'Retry', { wf: `compare:retry:${workspace}` });
    retry.setAttribute('aria-label', `Retry: read ${cwName(workspace)}`);
    retry.addEventListener('click', () => cwRetry(workspace));
    head.append(el('span', 'cw-state err-text', 'Could not be read'), retry);
  }
  return head;
}

// A cell: the value as the button that opens it, or why its workspace has none. Before it the column's
// heading, which shows where each row is a block. Nothing where the column is not read, which its head says.
function cwCellOf({ workspace, view }: CwDrawn, step: { key: string; name: string }, label: string, at: string): HTMLElement {
  const node = cwPart('td', 'cell', view === null ? 'cw-none' : '');
  if (view === null) {
    return node;
  }
  const column = el('span', 'cw-col', cwHeading(workspace));
  column.setAttribute('aria-hidden', 'true');
  node.append(column);
  const cell = view.cells.get(at);
  if (cell === undefined) {
    node.append(el('span', 'cw-lacks muted', view.names.has(step.key) ? 'no such value' : 'no such step'));
    return node;
  }
  const place = { workspace, at };
  const open = cw.open?.workspace === workspace && cw.open.at === at;
  const pick = button(`wp-value cw-cell${cell.own ? ' wp-here' : ''}${open ? ' cw-open' : ''}`, undefined, { wf: cwCellName(place) });
  pick.append(el('b', '', cell.words), ...(cell.mark === '' ? [] : [el('span', 'wp-mark', ` ${cell.mark}`)]));
  pick.setAttribute('aria-pressed', String(open));
  pick.setAttribute('aria-label', `${step.name}, ${label} in ${cwName(workspace)}: ${cell.words}${cell.mark === '' ? '' : `, ${cell.mark}`}`);
  pick.addEventListener('click', () => cwPick(place));
  node.append(pick);
  return node;
}

function cwTable(columns: readonly CwDrawn[], rows: ReturnType<typeof cwRows>): HTMLElement {
  const table = el('table', `cw-table${columns.length > CW_BESIDE ? ' cw-blocks' : ''}`);
  table.setAttribute('role', 'table');
  const head = cwPart('thead', 'rowgroup');
  const names = cwPart('tr', 'row');
  const corner = cwPart('th', 'columnheader', '', 'Value');
  corner.setAttribute('scope', 'col');
  names.append(corner, ...columns.map(cwHeadCell));
  head.append(names);
  table.append(el('caption', 'sr-only', 'Workflow values by workspace'), head);
  for (const { key, name, places } of rows) {
    const group = cwPart('tbody', 'rowgroup');
    const title = cwPart('tr', 'row', 'cw-step');
    const heading = cwPart('th', 'rowheader', '', name);
    heading.setAttribute('scope', 'rowgroup');
    heading.setAttribute('colspan', String(columns.length + 1));
    heading.setAttribute('aria-colspan', String(columns.length + 1));
    title.append(heading);
    group.append(title, ...places.map((at) => {
      const label = columns.map(({ view }) => view?.cells.get(at)?.label).find((item) => item !== undefined)!;
      const row = cwPart('tr', 'row');
      row.dataset.at = at;
      const named = cwPart('th', 'rowheader', '', label);
      named.setAttribute('scope', 'row');
      row.append(named,...columns.map((column) => cwCellOf(column, { key, name }, label, at)));
      return row;
    }));
    table.append(group);
  }
  return table;
}

// Why a workspace has no column, with the way to its text.
function cwRefused({ workspace, diagnostic: { file, line } }: { workspace: string; diagnostic: WorkflowViewDiagnostic }): HTMLElement {
  const own = ED_TARGET.file(workspace);
  const note = el('p', 'cw-refused', `${workspace === WP_ALL ? 'The shared settings are' : `${workspace} is`} not compared: ${file === own && line !== null ? `${own} has an error on line ${line}.` : 'its workflow does not pass its checks.'} `);
  const open = button('btn small', 'Open its YAML', { wf: `compare:yaml:${workspace}` });
  open.setAttribute('aria-label', `Open the YAML of ${cwName(workspace)}`);
  open.addEventListener('click', () => cwYaml(workspace));
  note.append(open);
  return note;
}

// The view's body: the filter, who is not compared, and the table beside the panel.
function cwBody(): HTMLElement {
  // The open cell goes with its panel, its step and the page's turn to another workspace, once no read or
  // check decides on that still.
  const shown = wfShown();
  const there = cw.open?.workspace === wf.workspace && wf.inspector && wf.selection?.state === 'ok' && shown !== null && wf.step !== null && wfFind(shown, wf.step) !== undefined;
  if (!wf.loading && wf.wanted === null && !there) {
    cw.open = null;
  }
  const { columns, refused } = cwColumns();
  const rows = cwRows(columns);
  const pane = el('section', 'cw');
  pane.setAttribute('aria-label', 'Compare workspaces');
  const label = el('label', 'cw-only');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = cw.only;
  box.dataset.wf = 'compare:only';
  box.addEventListener('change', () => {
    cw.only = box.checked;
    fmDraw();
  });
  label.append(box, document.createTextNode(' Only where they differ'));
  const same = cw.only && rows.length === 0 && columns.some(({ view }) => view !== null);
  // With nothing to show, the heads stay only where a column has something to say.
  const table = same && columns.every(({ view }) => view !== null) ? [] : [cwTable(columns, rows)];
  pane.append(label, ...refused.map(cwRefused), ...table, ...(same ? [el('p', 'cw-same', 'Every workspace has the same values.')] : []));
  const main = el('div', 'wf-main');
  main.append(pane, el('aside', 'wf-inspector'));
  return main;
}

// The panel before a cell is open.
function cwHint(panel: HTMLElement): void {
  panel.setAttribute('aria-label', 'The value chosen');
  panel.append(el('p', '', 'Choose a value in the table. It opens here, with where it comes from and what else it can be.'));
}

// ---------- A cell and its panel ----------

// The page turned to the workspace of another column with what that column has. What is left keeps what
// the page had, and is read where the page still waited for something. Where the column was to be read,
// the page goes on with that (edFollow).
function cwTurn(workspace: string): void {
  const { workspace: left } = wf;
  const column = cw.columns.get(workspace);
  if (left === null || column === undefined || column.data === null) {
    return;
  }
  const draft = ed.drafts.get(left);
  const waits = wf.loading || wf.stale !== null || (draft !== undefined && edDirty(draft) && draft.check === null);
  cw.columns.set(left, { data: cwData(left), state: waits ? 'due' : wf.error !== null ? 'failed' : 'read' });
  cw.columns.delete(workspace);
  edLeave(workspace);
  wf.load += 1;
  wf.loading = false;
  wf.error = null;
  wf.wanted = null;
  wf.stale = column.state === 'read' ? null : 'due';
  wf.workspace = workspace;
  wf.before = workspace === WP_ALL ? wf.before : workspace;
  wf.selection = column.data.selection;
  wf.canEdit = column.data.can_edit_overlay;
  wf.codex = column.data.codex_defaults ?? WP_NO_CODEX;
  wf.form = column.data.form ?? null;
  wf.addresses = column.data.addresses ?? {};
  wf.lastMessages = column.data.last_messages;
  yamlOpening();
}

// A cell clicked, or its column's button of "Change it for": its workspace is the one chosen, in the
// address too, and its value opens in the panel with the focus on it.
function cwPick(place: CwPlace): void {
  const { workspace, at } = place;
  const key = yamlKey(at);
  if (key === null || !cwHas(place)) {
    return;
  }
  if (workspace !== wf.workspace) {
    cwTurn(workspace);
  } else if (key !== wf.step) {
    fm.note = null;
  }
  wf.chosen = workspace;
  wf.visiting = null;
  store.set(WF_WORKSPACE_KEY, workspace);
  setHash(true);
  cw.open = place;
  wf.wanted = null;
  wf.step = key;
  wf.inspector = true;
  fmDraw();
  fmGo(key, at);
  cwRead();
  void edFollow();
}

// A link of the panel to another step: its first value in the same column.
function cwStep(key: string): void {
  const shown = wfShown();
  const at = shown === null ? undefined : cwPlaces(shown, key)[0];
  if (at !== undefined && wf.workspace !== null) {
    cwPick({ workspace: wf.workspace, at });
  }
}

// The focus on a cell, or on the filter where it is not there.
function cwFocus(place: CwPlace | null): void {
  ((place === null ? undefined : wsControl(cwCellName(place))) ?? wsControl('compare:only'))?.focus();
}

// The panel closed in this view, with the focus back on its cell. Whether the view shows.
function cwClose(): boolean {
  if (!cwShows()) {
    return false;
  }
  const { open } = cw;
  cw.open = null;
  wf.wanted = null;
  wf.inspector = false;
  fmDraw();
  cwFocus(open);
  return true;
}

// "Open its YAML": the YAML view of that workspace, as a choice of both at once, in one history entry.
function cwYaml(workspace: string): void {
  if (workspace === wf.workspace) {
    wfShow('yaml');
  } else {
    wfLeaveEntry();
    wf.view = 'yaml';
    wfChoose(workspace);
  }
  fmWaitOnBack();
}
