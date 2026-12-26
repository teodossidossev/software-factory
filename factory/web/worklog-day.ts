// worklog-day.js, the Worklog day editor keeps unsaved rows by date when you switch days.
// Each save sends the full row list together, once every row is valid.
'use strict';

const WD_SAVE_MS = 600;
const WD_LOG_LINES = 20;

interface WdRow extends WlTyped {
  key: string; // Keep focus while the server assigns an ID.
  id: string | undefined; // Undefined until a new row's ID is known.
  deleted: boolean;
  leftOut: WlMade | null;
}
type WdConfirm = { kind: 'approve' | 'dismiss'; text: string; reason: WorklogDismissReason };
type WdUnsure = { sent: WdRow[]; body: Array<Record<string, unknown>>; ids: string[]; edits: number; why: string };

// In next, undefined means no switch is queued and null means clear the day.
// Track typed edits across redraws because replacing a field can lose its change event.
const wd = {
  date: null as string | null, day: null as WorklogDay | null, error: null as string | null, load: 0, rows: [] as WdRow[], edits: 0, saved: 0, changed: false, typed: false,
  timer: null as ReturnType<typeof setTimeout> | null, sending: null as number | null, next: undefined as string | null | undefined, saveError: null as string | null, nextKey: 0,
  unsure: null as WdUnsure | null, confirm: null as WdConfirm | null, acting: null as 'approve' | 'dismiss' | 'run' | null, actionError: null as string | null, focus: null as string | null,
  drafts: new Map<string, { rows: WdRow[]; error: string | null; unsure: WdUnsure | null }>(),
};

// Match a new row by its position in the submitted list so its field keeps focus.
function wdRowsOf(day: WorklogDay, sent: readonly WdRow[] = []): WdRow[] {
  return day.rows.map((row, index) => ({
    key: wd.rows.find((each) => each.id === row.id)?.key ?? sent[index]?.key ?? `r:${row.id}`,
    id: row.id, issue: row.issue, time: wlTime(row.minutes), comment: row.comment, kind: row.kind, deleted: row.deleted, leftOut: null,
  }));
}
const wdServerRow = (row: WdRow): WorklogRow | undefined => (row.id === undefined ? undefined : wd.day?.rows.find((each) => each.id === row.id));
const wdValid = (): boolean => wd.rows.every((row) => Object.keys(wlProblems(row)).length === 0);
const wdWas = (row: WdRow): Partial<Record<WlField | 'kind', string>> => (wd.day === null ? {} : wlWas(wd.day, row.id, row));

const wdPlaces = (list: readonly WorklogLeftOut[]): number[] => wlLeftOutPlaces(list, wd.rows.map((row) => (row.id === undefined ? row.leftOut : null)));

function wdBody(): { rows: Array<Record<string, unknown>> } {
  const places = wdPlaces(wd.day?.left_out ?? []);
  return {
    rows: wd.rows.map((row, index) => ({
      ...(row.id !== undefined ? { id: row.id } : {}), issue: row.issue, minutes: wlParseTime(row.time), comment: row.comment, kind: row.kind,
      ...(row.deleted ? { deleted: true } : {}), ...(places[index]! >= 0 ? { from_left_out: places[index] } : {}),
    })),
  };
}

const wdPending = (): boolean => wd.edits !== wd.saved || wd.changed || wd.timer !== null || wd.sending !== null;
const wdRunning = (): boolean => wd.date !== null && wl.list?.running?.date === wd.date;
const wdEditable = (): boolean => (wd.day?.state === 'pending' || wd.day?.state === 'partly_logged') && !wdRunning() && wd.acting === null;

function wdShow(date: string | null): void {
  wd.next = undefined;
  if (date === wd.date) {
    return;
  }
  wdFlush();
  // Let the save finish before switching days because its reply updates the current editor.
  if (wd.sending !== null) {
    wd.next = date;
    return;
  }
  // Keep rows the flush could not save, such as a list with an invalid row.
  if (wd.date !== null && wdPending()) {
    wd.drafts.set(wd.date, { rows: wd.rows, error: wd.saveError, unsure: wd.unsure });
  }
  const draft = date === null ? undefined : wd.drafts.get(date);
  if (date !== null) {
    wd.drafts.delete(date);
  }
  Object.assign(wd, {
    date, day: null, error: null, rows: draft?.rows ?? [], edits: draft === undefined ? 0 : 1, saved: 0, changed: draft !== undefined, typed: false, timer: null, sending: null,
    saveError: draft?.error ?? null, unsure: draft?.unsure ?? null, confirm: null, actionError: null, focus: null,
  });
  void wdRead();
}

// Keep unsaved rows even when a fresh read updates the displayed day.
async function wdRead(): Promise<void> {
  const date = wd.date;
  if (date === null) {
    return;
  }
  wd.load += 1;
  const load = wd.load;
  try {
    const day = payload<WorklogDay>(await getText(`api/worklog/${encodeURIComponent(date)}`));
    if (load !== wd.load || date !== wd.date) {
      return;
    }
    wd.day = day;
    wd.error = null;
    wdSettle(day);
    if (!wdPending()) {
      wd.rows = wdRowsOf(day);
      wd.saveError = null;
    }
  } catch (error) {
    if (load !== wd.load || date !== wd.date) {
      return;
    }
    wd.error = `The day could not be read (${errorMessage(error)}).`;
  }
  renderWorklog();
  if (wd.day !== null && wd.changed && wd.sending === null && wd.timer === null) {
    void wdSave();
  }
}

// Skip the refresh if a newer day read already started or local edits are pending.
function wdListChanged(since: number): void {
  if (ui.screen === 'worklog' && wd.date !== null && !wdPending() && wd.load === since) {
    void wdRead();
  }
}

function wdChanged(): void {
  Object.assign(wd, { changed: true, typed: false });
  clearTimeout(wd.timer ?? undefined);
  wd.timer = setTimeout(() => {
    wd.timer = null;
    void wdSave();
  }, WD_SAVE_MS);
  wdRenderActs();
}

// Flush even if a redraw swallowed the field's change event.
function wdFlush(): void {
  if (wd.timer !== null || wd.typed) {
    clearTimeout(wd.timer ?? undefined);
    Object.assign(wd, { changed: true, typed: false, timer: null });
    void wdSave();
  }
}

// The server keeps submitted row order. Adopt new IDs without overwriting newer edits.
function wdTakeIds(sent: readonly WdRow[], day: WorklogDay): void {
  sent.forEach((row, index) => {
    const answer = day.rows[index];
    if (answer !== undefined && row.id === undefined) {
      Object.assign(row, { id: answer.id, leftOut: null });
    }
  });
}

// If the save landed, adopt the assigned IDs before retrying so new rows are not duplicated.
function wdSettle(day: WorklogDay): boolean {
  const unsure = wd.unsure;
  wd.unsure = null;
  const stored = unsure !== null && wlStored(day, unsure.body, unsure.ids);
  if (stored) {
    wdTakeIds(unsure.sent, day);
  }
  return stored;
}

// Reconcile before resending. If the read fails, return false and leave the save uncertain.
// A matching read marks the edits saved only if the user made no further changes.
async function wdReconcile(date: string): Promise<boolean> {
  const unsure = wd.unsure!;
  try {
    const day = payload<WorklogDay>(await getText(`api/worklog/${encodeURIComponent(date)}`));
    Object.assign(wd, { load: wd.load + 1, day });
    if (wdSettle(day) && wd.edits === unsure.edits) {
      Object.assign(wd, { rows: wdRowsOf(day, unsure.sent), saved: unsure.edits, saveError: null });
    }
    return true;
  } catch (error) {
    wd.saveError = `The rows may not have been saved (${unsure.why}), and the day could not be read to check (${errorMessage(error)}). Change a field to check and send them again.`;
    return false;
  }
}

async function wdSave(): Promise<void> {
  const date = wd.date;
  if (date === null || wd.day === null || wd.sending !== null || !wd.changed || !wdValid()) {
    wdRenderActs();
    return;
  }
  wd.sending = wd.edits;
  wdRenderActs();
  const checked = wd.unsure === null || (await wdReconcile(date));
  // If the day read fails while checking a save, wait for a new edit before trying again.
  if (!checked || !wdValid()) {
    Object.assign(wd, { sending: null, changed: checked });
    return wdSaveEnd();
  }
  const sent = [...wd.rows];
  const body = wdBody();
  const ids = wd.day?.rows.map((row) => row.id) ?? [];
  const edits = wd.edits;
  Object.assign(wd, { changed: false, sending: edits });
  try {
    const day = (await post(`api/worklog/${encodeURIComponent(date)}/rows`, body)) as WorklogDay;
    Object.assign(wd, { load: wd.load + 1, day, saveError: null, saved: edits });
    if (wd.edits === edits) {
      wd.rows = wdRowsOf(day, sent);
    } else {
      wdTakeIds(sent, day);
    }
  } catch (error) {
    // A definite refusal keeps the edits. An uncertain result needs a read before retrying.
    if (error instanceof ActionError) {
      wd.saveError = `${error.code}: ${error.message}`;
    } else {
      const why = errorMessage(error);
      Object.assign(wd, { saveError: `The rows could not be saved (${why}). Change a field to send them again.`, unsure: { sent, body: body.rows, ids, edits, why } });
      await wdReconcile(date);
    }
  }
  wd.sending = null;
  wdSaveEnd();
}

// Send ready edits before switching to the queued day.
function wdSaveEnd(): void {
  if (wd.changed && wd.timer === null && wdValid()) {
    void wdSave();
    return;
  }
  if (wd.next !== undefined) {
    wdShow(wd.next);
  }
  renderWorklog();
}

// Remote approval requires the day's date as confirmation.
async function wdAction(kind: 'approve' | 'dismiss' | 'run'): Promise<void> {
  const date = wd.date;
  if (wd.acting !== null || wdPending()) {
    return;
  }
  const confirm = wd.confirm;
  const path = kind === 'run' ? 'api/worklog/run' : `api/worklog/${encodeURIComponent(date ?? '')}/${kind}`;
  const body = kind === 'run' ? (date === null ? {} : { date }) : kind === 'dismiss' ? { reason: confirm?.reason ?? 'other' } : state.remote ? { confirm: confirm?.text ?? '' } : {};
  if (kind !== 'run' && date === null) {
    return;
  }
  wd.acting = kind;
  wd.actionError = null;
  renderWorklog();
  try {
    const answer = await post(path, body);
    wd.confirm = null;
    if (kind === 'run') {
      const started = String(fieldOf(answer, 'date'));
      if (wl.list !== null) {
        wl.list = { ...wl.list, running: { date: started, started_at: new Date().toISOString() } };
      }
      wl.selected = started;
      wdShow(started);
    } else if (date === wd.date) {
      wd.day = answer as WorklogDay;
      wd.rows = wdRowsOf(wd.day);
      wl.selected = wl.list?.open.find((day) => day.date !== date)?.date ?? date;
      wdShow(wl.selected);
    }
  } catch (error) {
    wd.actionError = error instanceof ActionError ? `${error.code}: ${error.message}` : `The request failed (${errorMessage(error)}); it may have taken effect.`;
  }
  wd.acting = null;
  renderWorklog();
  void refreshWorklog();
}

const worklogConfirmShown = (): boolean => ui.screen === 'worklog' && wd.confirm !== null;
function closeWorklogConfirm(): void {
  wd.confirm = null;
  renderWorklog();
}

function wdInput(row: WdRow, field: WlField, label: string, editable: boolean): HTMLElement {
  const cell = el('td', `wl-${field}`);
  const input = field === 'comment' ? el('textarea', 'wl-input') : el('input', 'wl-input');
  if (field !== 'comment') {
    (input as HTMLInputElement).type = 'text';
  } else {
    (input as HTMLTextAreaElement).rows = 1;
  }
  input.value = row[field];
  input.disabled = !editable;
  input.dataset.wl = `${row.key}:${field}`;
  input.setAttribute('aria-label', `${label} of row ${wd.rows.indexOf(row) + 1}`);
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', field === 'comment' ? 'true' : 'false');
  const server = wdServerRow(row);
  if (field === 'time' && server?.start !== null && server?.start !== undefined) {
    input.setAttribute('title', `Starts at ${server.start} (computed by the factory)`);
  }
  const under = el('div', 'wl-under');
  const fill = (): void => {
    const problem = wlProblems(row)[field];
    const was = wdWas(row)[field];
    under.replaceChildren(...(problem !== undefined ? [el('div', 'err-text', problem)] : []), ...(was !== undefined ? [el('div', 'muted', was)] : []));
    input.setAttribute('aria-invalid', String(problem !== undefined));
  };
  fill();
  input.addEventListener('input', () => {
    if (field === 'issue' && input.value !== input.value.toUpperCase()) {
      const [start, end] = [(input as HTMLInputElement).selectionStart, (input as HTMLInputElement).selectionEnd];
      input.value = input.value.toUpperCase();
      if (typeof start === 'number' && typeof (input as HTMLInputElement).setSelectionRange === 'function') {
        (input as HTMLInputElement).setSelectionRange(start, end ?? start);
      }
    }
    row[field] = input.value;
    wd.edits += 1;
    wd.typed = true;
    fill();
    wdRenderActs();
  });
  input.addEventListener('change', wdChanged);
  // A redrawn field can lose its change event, so use blur to schedule the save too.
  input.addEventListener('blur', () => wd.typed && wdChanged());
  cell.append(input, under);
  return cell;
}

function wdTableRow(row: WdRow, editable: boolean): HTMLElement {
  const tr = el('tr', row.deleted ? 'wl-deleted' : '');
  tr.dataset.wlRow = row.key;
  const server = wdServerRow(row);
  const issue = wdInput(row, 'issue', 'Ticket', editable && !row.deleted);
  if (server?.jira !== null && server?.jira !== undefined) {
    issue.append(el('span', 'tag', 'in Jira'));
  }
  const kindCell = el('td', 'wl-kind');
  const kind = el('select', 'wl-input');
  kind.append(...(['task', 'meeting'] as const).map((value) => Object.assign(el('option', '', value), { value })));
  kind.value = row.kind;
  kind.disabled = !editable || row.deleted;
  kind.dataset.wl = `${row.key}:kind`;
  kind.setAttribute('aria-label', `Kind of row ${wd.rows.indexOf(row) + 1}`);
  kind.addEventListener('change', () => {
    row.kind = kind.value === 'meeting' ? 'meeting' : 'task';
    wd.edits += 1;
    wdChanged();
    renderWorklog();
  });
  const kindWas = wdWas(row).kind;
  kindCell.append(kind, ...(kindWas !== undefined ? [el('div', 'wl-under muted', kindWas)] : []));
  // Hide approval actions while edits are pending because they describe the server's saved rows.
  const synced = server !== undefined && !wdPending();
  const action = synced ? WL_ACTIONS.find(([key]) => key === server.action)?.[1] ?? 'no change' : '…';
  const actionCell = el('td', `wl-action${synced && server.action !== null ? ` wl-act-${server.action}` : ''}`, action);
  const tools = el('td', 'wl-tools');
  if (editable) {
    const remove = button('btn small', row.deleted ? 'Undo' : 'Delete', { wl: `${row.key}:${row.deleted ? 'undo' : 'delete'}` });
    remove.setAttribute('aria-label', `${row.deleted ? 'Undo the delete of' : 'Delete'} row ${wd.rows.indexOf(row) + 1}`);
    remove.addEventListener('click', () => wdDelete(row));
    tools.append(remove);
  }
  tr.append(issue, wdInput(row, 'time', 'Time', editable && !row.deleted), wdInput(row, 'comment', 'Comment', editable && !row.deleted), kindCell, actionCell, tools);
  return tr;
}

// Keep Jira rows in the submitted list. The server requires a deletion marker.
function wdDelete(row: WdRow): void {
  const jira = wdServerRow(row)?.jira;
  if (jira !== null && jira !== undefined) {
    row.deleted = !row.deleted;
    wd.focus = `${row.key}:${row.deleted ? 'undo' : 'delete'}`;
  } else {
    wd.rows = wd.rows.filter((each) => each !== row);
  }
  wd.edits += 1;
  wdChanged();
  renderWorklog();
}

function wdAdd(made: WlMade | null): void {
  wd.nextKey += 1;
  const item = made?.item;
  const row: WdRow = {
    key: `n:${wd.nextKey}`, id: undefined, issue: item?.issue ?? '', time: item?.minutes !== undefined ? wlTime(item.minutes) : '', comment: item?.comment ?? '',
    kind: item?.kind ?? 'task', deleted: false, leftOut: made,
  };
  wd.rows = [...wd.rows, row];
  wd.focus = `${row.key}:${made === null ? 'issue' : 'time'}`;
  wd.edits += 1;
  wdChanged();
  renderWorklog();
}

function wdActs(): HTMLElement {
  const bar = el('div', 'wl-acts');
  bar.dataset.wl = 'acts';
  const day = wd.day;
  if (day === null || !wlIsOpen(day.state)) {
    return bar;
  }
  const busy = wdPending() || wd.acting !== null || wdRunning();
  const confirm = wd.confirm;
  if (day.state === 'pending' || day.state === 'partly_logged') {
    const why = !wdValid() ? 'Correct the rows marked: nothing is saved until every row is valid'
      : wd.sending !== null || wd.timer !== null ? 'Saving the rows…' : wd.saveError !== null ? 'Not saved: change a field to send the rows again' : 'Unsaved change: leave the field to save it';
    bar.append(el('span', 'wl-plan fs13', wdPending() ? why : wlPlan(day)));
    const approve = button('btn primary', wd.acting === 'approve' ? 'Approving…' : day.state === 'partly_logged' ? 'Retry' : 'Approve and log', { wl: 'approve' });
    const blocked = busy || !wl.portKnown || !wdValid() || wd.saveError !== null;
    approve.disabled = blocked || (state.remote && confirm?.kind === 'approve' && confirm.text !== day.date);
    approve.setAttribute('title', !wl.portKnown ? 'Waiting for the dashboard to learn which port it is on' : !wdValid() ? 'Correct the rows marked first' : wd.saveError !== null ? 'The rows were not saved; change a field to send them again' : 'Approve the day as shown');
    approve.addEventListener('click', () => {
      if (state.remote && wd.confirm?.kind !== 'approve') {
        wd.confirm = { kind: 'approve', text: '', reason: 'other' };
        wd.focus = 'confirm-date';
        renderWorklog();
      } else {
        void wdAction('approve');
      }
    });
    bar.append(approve);
  }
  const dismiss = button('btn', 'Dismiss day', { wl: 'dismiss' });
  dismiss.disabled = busy;
  dismiss.addEventListener('click', () => {
    wd.confirm = { kind: 'dismiss', text: '', reason: 'vacation' };
    wd.focus = 'reason:vacation';
    renderWorklog();
  });
  bar.append(dismiss);
  if (confirm !== null) {
    bar.append(confirm.kind === 'approve' ? wlApproveConfirm(day.date, confirm, busy) : wlDismissConfirm(confirm, busy));
  }
  return bar;
}

// Redraw the buttons without replacing the field being typed in.
function wdRenderActs(): void {
  const bar = wlControl('acts');
  if (bar === undefined) {
    return;
  }
  keepWorklogFocus(byId('worklog'), () => bar.replaceWith(wdActs()));
  wlControl('generate')?.replaceWith(wlGenerateButton());
}

function wdBoxes(day: WorklogDay, editable: boolean): HTMLElement {
  const boxes = el('div', 'wl-boxes');
  const used = new Set(wdPlaces(day.left_out));
  const left = el('div', 'card2');
  left.dataset.wl = 'left-out';
  left.append(el('h3', '', 'Left out'));
  const items = day.left_out.map((item, at) => ({ item, at })).filter(({ at }) => !used.has(at));
  if (items.length === 0) {
    left.append(el('p', 'muted fs13', 'Nothing left out.'));
  }
  for (const made of items) {
    const item = made.item;
    const line = el('div', 'wl-item fs13');
    line.append(el('span', '', item.label), el('span', 'muted', ` · ${item.reason}`));
    if (item.issue !== undefined && editable) {
      const add = button('btn small', 'Add', { wl: `leftout:${made.at}` });
      add.setAttribute('aria-label', `Add ${item.label} as a row`);
      add.addEventListener('click', () => wdAdd(made));
      line.append(add);
    }
    left.append(line);
  }
  boxes.append(left, wlCalendar(day));
  return boxes;
}

function wdPane(): HTMLElement {
  const pane = el('section', 'wl-day');
  pane.setAttribute('aria-label', 'Day');
  const day = wd.day !== null && wd.day.date === wd.date ? wd.day : null;
  if (wd.date === null) {
    pane.append(el('p', 'muted fs13', 'No day to approve. Generate now proposes the previous working day.'));
    return pane;
  }
  if (wd.error !== null) {
    pane.append(el('p', 'notline bad', wd.error));
  }
  if (day === null) {
    pane.append(el('p', 'muted fs13', wd.error === null ? 'Loading the day…' : ''));
    return pane;
  }
  const running = wdRunning() || day.state === 'proposing';
  const head = el('div', 'wl-dayhead');
  head.append(el('h2', '', wlLongDate(day.date)), wlChip(running ? 'proposing' : day.state), el('span', 'wl-total', `${wlOfTarget(day.total_minutes, wlTarget())} · ${wlGap(day.total_minutes, wlTarget())}`));
  if (day.dismiss_reason !== null) {
    head.append(el('span', 'muted', wlReasonText(day.dismiss_reason)));
  }
  pane.append(head);
  if (running) {
    pane.append(el('p', 'notline', 'Generating the proposal… The day is read again when the run ends.'));
  }
  if (day.failure !== null && day.state === 'failed' && !running) {
    const notice = el('div', 'notline bad wl-failure');
    notice.append(el('div', '', `The proposal failed: ${day.failure.reason}`), el('pre', 'wl-log', day.failure.log.trimEnd().split('\n').slice(-WD_LOG_LINES).join('\n')), el('div', 'fs12', 'Generate now runs it again.'));
    pane.append(notice);
  }
  for (const text of [wd.saveError, wd.actionError]) {
    if (text !== null) {
      const notice = el('p', 'notline bad');
      notice.setAttribute('role', 'alert');
      notice.textContent = text;
      pane.append(notice);
    }
  }
  if (day.proposal?.note) {
    pane.append(el('p', 'muted fs13', day.proposal.note));
  }
  const editable = wdEditable();
  const table = el('table', 'wl-table');
  const headRow = el('tr');
  for (const name of ['Ticket', 'Time', 'Comment', 'Kind', 'On approval', '']) {
    headRow.append(el('th', '', name));
  }
  const thead = el('thead');
  thead.append(headRow);
  const tbody = el('tbody');
  for (const row of wd.rows) {
    tbody.append(wdTableRow(row, editable));
  }
  table.append(thead, tbody);
  const scroll = el('div', 'sk-scroll');
  scroll.append(table);
  pane.append(scroll);
  if (wd.rows.length === 0) {
    pane.append(el('p', 'muted fs13', 'No row.'));
  }
  if (editable) {
    const add = button('btn small wl-addrow', '+ Add row', { wl: 'add-row' });
    add.addEventListener('click', () => wdAdd(null));
    pane.append(add);
  }
  pane.append(wdActs(), wdBoxes(day, editable));
  const focus = wd.focus;
  if (focus !== null) {
    wd.focus = null;
    requestAnimationFrame(() => wlControl(focus)?.focus());
  }
  return pane;
}
