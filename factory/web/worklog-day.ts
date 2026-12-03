// worklog-day.js, the dashboard script after worklog.js (DASHBOARD_SCRIPTS in src/dashboard.ts),
// built from web/worklog-day.ts into dist/web/: the Worklog page's selected day (worklog.js holds
// the list, the page around it and a row's rules). The day as GET api/worklog/<date> gives it: its
// heading, its rows as a table the user edits in place (Delete, Undo, + Add row), each row's action
// at approval as the server computed it, and the items left out (Add makes a row of one). Edits go,
// once a field is left and the debounce has passed, as the day's full row list (POST
// api/worklog/<date>/rows), only when every row is valid; the page then shows the server's answer.
// While a save waits or is under way, Approve, Dismiss and Generate now are off and the day is not
// read again; a refused save keeps the edits and shows why, and after a lost answer the day is read
// before the rows go again (a stored new row is not added twice). Approve and log (on the remote
// port) and Dismiss day confirm inline (worklog.js), never in a browser dialog. A classic script,
// loaded in order with defer, sharing the page's globals: no import or export on purpose.
'use strict';

// The wait after a field is left before the rows are sent (another change restarts it).
const WD_SAVE_MS = 600;
// The last lines of a failed run's log the page shows.
const WD_LOG_LINES = 20;

// A row as the page edits it: key, the page's own name for it; id, the server's (none until a save
// answered for a new row); the fields as typed (WlTyped); deleted, only for a row in Jira (another
// row is removed); leftOut, the item left out it was made of and its place then.
interface WdRow extends WlTyped {
  key: string;
  id: string | undefined;
  deleted: boolean;
  leftOut: WlMade | null;
}
type WdConfirm = { kind: 'approve' | 'dismiss'; text: string; reason: WorklogDismissReason };
// A save whose answer was lost (it may be stored): rows and body sent, the day's ids before, its edits, why.
type WdUnsure = { sent: WdRow[]; body: Array<Record<string, unknown>>; ids: string[]; edits: number; why: string };

// The day the editor holds and the server's last answer for it, a read's error and the read under
// way; the rows as edited; edits, the count of the user's changes, and saved, the count the server
// has; changed, a field was left with a change not sent yet; typed, a field typed in and not left
// yet (a redraw may have replaced it: wdFlush sends it all the same); the debounce's timer; the
// save under way (the edits it carries) and the day picked meanwhile (undefined: none), shown once
// it answered; the last refused save's message; the save whose answer was lost, until the day is
// read; the open confirmation; the action under way and its refusal; the field to focus after the
// next draw; the unsent rows of the days switched away from.
const wd = {
  date: null as string | null, day: null as WorklogDay | null, error: null as string | null, load: 0, rows: [] as WdRow[], edits: 0, saved: 0, changed: false, typed: false,
  timer: null as ReturnType<typeof setTimeout> | null, sending: null as number | null, next: undefined as string | null | undefined, saveError: null as string | null, nextKey: 0,
  unsure: null as WdUnsure | null, confirm: null as WdConfirm | null, acting: null as 'approve' | 'dismiss' | 'run' | null, actionError: null as string | null, focus: null as string | null,
  drafts: new Map<string, { rows: WdRow[]; error: string | null; unsure: WdUnsure | null }>(),
};

// ---------- The rows ----------

// The day's rows as the page edits them; a row keeps the key it had (by its id, or by its place in
// the list sent), so the field being typed in keeps the focus over the redraw.
function wdRowsOf(day: WorklogDay, sent: readonly WdRow[] = []): WdRow[] {
  return day.rows.map((row, index) => ({
    key: wd.rows.find((each) => each.id === row.id)?.key ?? sent[index]?.key ?? `r:${row.id}`,
    id: row.id, issue: row.issue, time: wlTime(row.minutes), comment: row.comment, kind: row.kind, deleted: row.deleted, leftOut: null,
  }));
}
const wdServerRow = (row: WdRow): WorklogRow | undefined => (row.id === undefined ? undefined : wd.day?.rows.find((each) => each.id === row.id));
const wdValid = (): boolean => wd.rows.every((row) => Object.keys(wlProblems(row)).length === 0);
const wdWas = (row: WdRow): Partial<Record<WlField | 'kind', string>> => (wd.day === null ? {} : wlWas(wd.day, row.id, row));

// Each row's left out item's place in the list now (wlLeftOutPlaces); -1 for a row not made of one.
const wdPlaces = (list: readonly WorklogLeftOut[]): number[] => wlLeftOutPlaces(list, wd.rows.map((row) => (row.id === undefined ? row.leftOut : null)));

// The full row list as POST api/worklog/<date>/rows takes it.
function wdBody(): { rows: Array<Record<string, unknown>> } {
  const places = wdPlaces(wd.day?.left_out ?? []);
  return {
    rows: wd.rows.map((row, index) => ({
      ...(row.id !== undefined ? { id: row.id } : {}), issue: row.issue, minutes: wlParseTime(row.time), comment: row.comment, kind: row.kind,
      ...(row.deleted ? { deleted: true } : {}), ...(places[index]! >= 0 ? { from_left_out: places[index] } : {}),
    })),
  };
}

// ---------- The day shown, its reads and its saves ----------

// Edits the server does not have yet: typed, waiting for the debounce, or being sent.
const wdPending = (): boolean => wd.edits !== wd.saved || wd.changed || wd.timer !== null || wd.sending !== null;
const wdRunning = (): boolean => wd.date !== null && wl.list?.running?.date === wd.date;
// The day accepts edits and Approve: pending, no run on it, no action under way.
const wdEditable = (): boolean => (wd.day?.state === 'pending' || wd.day?.state === 'partly_logged') && !wdRunning() && wd.acting === null;

// The day to show (worklog.js): another one sends the pending save first, keeps unsent rows for
// later, and reads the new day.
function wdShow(date: string | null): void {
  wd.next = undefined;
  if (date === wd.date) {
    return;
  }
  wdFlush();
  // A save under way finishes first (with the edits made meanwhile): its answer switches (wdSave).
  if (wd.sending !== null) {
    wd.next = date;
    return;
  }
  // Rows the flush could not send (a row invalid, or typed and not left yet) wait for the day's return.
  if (wd.date !== null && wdPending()) {
    wd.drafts.set(wd.date, { rows: wd.rows, error: wd.saveError, unsure: wd.unsure });
  }
  const draft = date === null ? undefined : wd.drafts.get(date);
  if (date !== null) {
    wd.drafts.delete(date);
  }
  // A day's rows kept for its return are sent again once the day is read (wdRead).
  Object.assign(wd, {
    date, day: null, error: null, rows: draft?.rows ?? [], edits: draft === undefined ? 0 : 1, saved: 0, changed: draft !== undefined, typed: false, timer: null, sending: null,
    saveError: draft?.error ?? null, unsure: draft?.unsure ?? null, confirm: null, actionError: null, focus: null,
  });
  void wdRead();
}

// GET api/worklog/<date>; its rows replace the page's unless an edit is pending by its answer.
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
  // Rows kept for the day's return go now that it is read (only when valid: wdSave).
  if (wd.day !== null && wd.changed && wd.sending === null && wd.timer === null) {
    void wdSave();
  }
}

// A new list (worklog.js refreshWorklog, on every workspaces event): on the page, the day is read
// again unless an edit is pending, so a change from elsewhere and the end of a run (running back
// to null) show; with no edit pending the server's version wins. since: the day's read count when
// the list's read began; a day read started after it (a day just picked) is as fresh.
function wdListChanged(since: number): void {
  if (ui.screen === 'worklog' && wd.date !== null && !wdPending() && wd.load === since) {
    void wdRead();
  }
}

// A field was left with a change: the rows go after the debounce.
function wdChanged(): void {
  Object.assign(wd, { changed: true, typed: false });
  clearTimeout(wd.timer ?? undefined);
  wd.timer = setTimeout(() => {
    wd.timer = null;
    void wdSave();
  }, WD_SAVE_MS);
  wdRenderActs();
}

// The pending save now (switching day, leaving the page), also of a field typed in and not left;
// a save under way sends it once it answered (wdSave).
function wdFlush(): void {
  if (wd.timer !== null || wd.typed) {
    clearTimeout(wd.timer ?? undefined);
    Object.assign(wd, { changed: true, typed: false, timer: null });
    void wdSave();
  }
}

// The day's rows as the server stored them (the list sent, in order: a removed row is not sent):
// each new row sent takes its id and keeps the values typed since.
function wdTakeIds(sent: readonly WdRow[], day: WorklogDay): void {
  sent.forEach((row, index) => {
    const answer = day.rows[index];
    if (answer !== undefined && row.id === undefined) {
      Object.assign(row, { id: answer.id, leftOut: null });
    }
  });
}

// A day read after a save whose answer was lost settles it: when the day holds the rows sent, the
// new ones take their ids (sent again, they would be added twice); when not, they stay new.
function wdSettle(day: WorklogDay): boolean {
  const unsure = wd.unsure;
  wd.unsure = null;
  const stored = unsure !== null && wlStored(day, unsure.body, unsure.ids);
  if (stored) {
    wdTakeIds(unsure.sent, day);
  }
  return stored;
}

// Reads the day after a save whose answer was lost. Stored with no edit since, the day is saved;
// else the edits stay and go with the next save. Unread, the save stays unsure: nothing is sent
// until the next change reads the day again (false).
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

// Sends the full row list once every row is valid; one save at a time (the answer sends again
// when the user changed more meanwhile). The answer is the day: its rows replace the page's, or,
// when the user typed on meanwhile, the page's rows keep their values and take the ids. After a
// save whose answer was lost, the day is read first (wdReconcile).
async function wdSave(): Promise<void> {
  const date = wd.date;
  if (date === null || wd.day === null || wd.sending !== null || !wd.changed || !wdValid()) {
    wdRenderActs();
    return;
  }
  wd.sending = wd.edits;
  wdRenderActs();
  const checked = wd.unsure === null || (await wdReconcile(date));
  // Unchecked, the next change checks again (no loop of reads); typed invalid meanwhile, its fix sends.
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
    // Any refusal (invalid_row, day_not_open, worklog_off) or a network error: the edits stay
    // (edits is not saved: still pending), with why; the next change sends them again. A network
    // error may have lost only the answer: the day is read to know.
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

// After a save: the edits made meanwhile go, or the day picked meanwhile shows.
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

// ---------- The actions ----------

// Approve (on the remote port with the date typed), Dismiss (with the reason) or Generate now;
// the answer is the server's, and the list is read again. A closed day leaves the selection for
// the next open day.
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

// Whether a confirmation is open (Escape closes it first: routing.js onKey), and its close.
const worklogConfirmShown = (): boolean => ui.screen === 'worklog' && wd.confirm !== null;
function closeWorklogConfirm(): void {
  wd.confirm = null;
  renderWorklog();
}

// ---------- Drawing ----------

// A text field of a row: its value, its problem and its "was" under it.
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
  // A field drawn anew while typed in (a redraw) sends no change event when left: its blur does.
  input.addEventListener('blur', () => wd.typed && wdChanged());
  cell.append(input, under);
  return cell;
}

// One row of the table: the fields, the kind, the "in Jira" tag, On approval and Delete or Undo.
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
  // The server's action while the row is as the server has it; "…" until a save answers.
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

// Delete: a row in Jira is marked to be deleted (Undo takes it back); any other row goes.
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

// + Add row and Add of a left out item: a new row, the focus on its ticket (or, from an item, its time).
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

// The bar under the table: the plan line, Approve and log (off until the port is known), Dismiss day.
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

// The bar again, in place (a keystroke must not redraw the fields).
function wdRenderActs(): void {
  const bar = wlControl('acts');
  if (bar === undefined) {
    return;
  }
  keepWorklogFocus(byId('worklog'), () => bar.replaceWith(wdActs()));
  wlControl('generate')?.replaceWith(wlGenerateButton());
}

// The boxes under the table: Left out (Add for an item with a ticket) and Calendar.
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

// The selected day: its heading, the notices, the table, + Add row, the bar and the boxes.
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
