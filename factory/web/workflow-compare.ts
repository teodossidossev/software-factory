// workflow-compare.js, compare workflow settings across workspaces. The active column uses the page's data.
// Other columns use their own reads and reject replies for replaced column entries.
'use strict';

// More than six columns stack at every width to avoid horizontal overflow.
const CW_BESIDE = 6;

// Null data means the first read is pending or the last read failed.
interface CwColumn { data: WorkflowViewPayload | null; state: 'read' | 'due' | 'reading' | 'failed' }
type CwPlace = { workspace: string; at: string };

const cw: { columns: Map<string, CwColumn>; busy: boolean; only: boolean; open: CwPlace | null } = { columns: new Map(), busy: false, only: false, open: null };

const cwShows = (): boolean => ui.screen === 'workflow' && wf.view === 'compare';
// Compare needs two workspaces. The shared column does not count.
const cwOffered = (): boolean => wf.workspaces.length >= 2;
const cwNames = (): string[] => [WP_ALL, ...wf.workspaces];
const cwName = (workspace: string): string => (workspace === WP_ALL ? 'All workspaces' : workspace);
const cwCellName = ({ workspace, at }: CwPlace): string => `cell:${workspace}:${at}`;
// A column has the name of the settings that it holds.
const cwHeading = (workspace: string): string => {
  const draft = ed.drafts.get(workspace);
  return `${workspace === WP_ALL ? WF_SHARED_NAME : workspace}${draft !== undefined && edDirty(draft) ? ' · not saved' : ''}`;
};

function cwOpening(): void {
  cw.columns = new Map();
  cw.busy = false;
  cw.open = null;
}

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

// Replace the history entry if the comparison is unavailable so Back can leave the page.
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

// Other columns can load even when the active workspace's read failed.
function cwRead(): void {
  if (!cwShows() || !cwOffered() || wf.workspace === null) {
    return;
  }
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

// Recheck unsaved text against the other files, which may have changed.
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
  } catch { // An unusable response or failed request leaves the column with Retry.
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

// Null means a Save may have written the file without returning a usable projection.
// Reread columns that depend on the file. The page refreshes its active column.
function cwSaved(workspace: string, projection: WfShown | null): void {
  if (!cwShows()) {
    return;
  }
  for (const [name, column] of cw.columns) {
    if (name === wf.workspace) {
      continue;
    }
    // Reread to recover the form after an invalid file or replace a read that predates the Save.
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

// A null comparison value means each workspace supplies its own setting.
interface CwCell { words: string; own: boolean; mark: string; label: string; compared: string | null }
interface CwView { steps: string[]; names: Map<string, string>; places: Map<string, string[]>; cells: Map<string, CwCell> }

// Compare the effective value, including Codex defaults.
// Use the mark to tell hidden names apart even when their labels match.
function cwCompared({ mark, value: { field, codex, item } }: FmPlace): string | null {
  if (wpEachOwn(item.value, item.from)) {
    return null;
  }
  return mark !== undefined ? `mark ${mark}` : JSON.stringify(item.value ?? (codex ? wf.codex[field as WpField].value : null));
}

function cwPlaces(shown: WfShown, key: string): string[] {
  const found = wfFind(shown, key);
  const rows = found?.kind === 'stage' ? wfStageSettings(shown, found.stage) : found?.kind === 'step' ? wfStepSettings(shown, found.step) : [];
  return rows.flatMap(([, , at]) => (at !== undefined && shown.choices !== undefined && Object.hasOwn(shown.choices, at) ? [at] : []));
}

// When instead is supplied, use that selection even if the workspace has a draft.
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
    // Use shared labels so row names do not depend on a particular workspace.
    wpWithWorkspace({ ...data, selection: { ...shown, workspace: WP_ALL } }, () => view.cells.forEach((cell, at) => {
      cell.label = fmPlace(shown, at)!.value.label;
    }));
    return view;
  });
}

const cwHas = ({ workspace, at }: CwPlace): boolean => {
  const data = cwData(workspace);
  return data?.selection?.state === 'ok' && cwView(data)?.cells.has(at) === true;
};

// Insert each missing key after its nearest predecessor already present, or at the start.
function cwMerge(into: string[], order: readonly string[]): void {
  order.forEach((key, index) => {
    if (!into.includes(key)) {
      const before = order.slice(0, index).findLast((item) => into.includes(item));
      into.splice(before === undefined ? 0 : into.indexOf(before) + 1, 0, key);
    }
  });
}

type CwDrawn = { workspace: string; view: CwView | null; state: 'read' | 'reading' | 'failed' };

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

// Skip settings marked as each workspace's own. Count a missing cell separately from a value.
// Show every row until at least two columns have loaded views.
function cwDiffers(columns: readonly CwDrawn[], at: string): boolean {
  const read = columns.filter(({ view }) => view !== null);
  const values = read.flatMap(({ view }) => {
    const cell = view!.cells.get(at);
    return cell === undefined ? ['none'] : cell.compared === null ? [] : [`value ${cell.compared}`];
  });
  return read.length < 2 || new Set(values).size > 1;
}

// Keep the open cell's row visible even if the difference filter would hide it.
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

// Set roles explicitly to preserve table semantics when CSS displays rows as blocks.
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

function cwRefused({ workspace, diagnostic: { file, line } }: { workspace: string; diagnostic: WorkflowViewDiagnostic }): HTMLElement {
  const own = ED_TARGET.file(workspace);
  const note = el('p', 'cw-refused', `${workspace === WP_ALL ? 'The shared settings are' : `${workspace} is`} not compared: ${file === own && line !== null ? `${own} has an error on line ${line}.` : 'its workflow does not pass its checks.'} `);
  const open = button('btn small', 'Open its YAML', { wf: `compare:yaml:${workspace}` });
  open.setAttribute('aria-label', `Open the YAML of ${cwName(workspace)}`);
  open.addEventListener('click', () => cwYaml(workspace));
  note.append(open);
  return note;
}

function cwBody(): HTMLElement {
  // Keep the open cell while a read or a pending selection can restore its panel.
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
  // Keep the table if a column header needs to show progress or Retry.
  const table = same && columns.every(({ view }) => view !== null) ? [] : [cwTable(columns, rows)];
  pane.append(label, ...refused.map(cwRefused), ...table, ...(same ? [el('p', 'cw-same', 'Every workspace has the same values.')] : []));
  const main = el('div', 'wf-main');
  main.append(pane, el('aside', 'wf-inspector'));
  return main;
}

function cwHint(panel: HTMLElement): void {
  panel.setAttribute('aria-label', 'The value chosen');
  panel.append(el('p', '', 'Choose a value in the table. It opens here, with where it comes from and what else it can be.'));
}

// Swap the page's data with the selected column without waiting for a read.
// Preserve any outstanding reads by marking the affected column or page due.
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

// Replace the current history entry when selecting a cell in another workspace.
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

function cwStep(key: string): void {
  const shown = wfShown();
  const at = shown === null ? undefined : cwPlaces(shown, key)[0];
  if (at !== undefined && wf.workspace !== null) {
    cwPick({ workspace: wf.workspace, at });
  }
}

// Focus the filter if the cell disappeared.
function cwFocus(place: CwPlace | null): void {
  ((place === null ? undefined : wsControl(cwCellName(place))) ?? wsControl('compare:only'))?.focus();
}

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
