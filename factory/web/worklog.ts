// worklog.js, a dashboard script after reports.js (DASHBOARD_SCRIPTS in src/dashboard.ts), built
// from web/worklog.ts into dist/web/: the daily worklog's list as GET api/worklog gives it (read at
// the page's start and on every workspaces event of the stream, kept in wl), and what shows it: the
// Worklog tab with its count of open days and the page select's entry (both only while the feature
// is on), the Digest page's Worklog row (digest-cards.js shows it), the Worklog page (#worklog: the open days oldest
// first, the History of the last 30 days, folded, and the selected day, which worklog-day.js edits)
// and the Worklog section of Settings (#worklog-form), shown on or off. Every value
// goes in through textContent. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// The words of a day's state chip (src/worklog-store.ts DAY_STATES).
const WL_STATE_WORDS: Readonly<Record<WorklogDayState, string>> = {
  proposing: 'generating', failed: 'failed', pending: 'waiting', approved: 'approved', logging: 'logging…', partly_logged: 'partly logged', logged: 'logged', dismissed: 'dismissed',
};
// The dismiss reasons as the page names them (src/worklog-store.ts DISMISS_REASONS).
const WL_REASONS: ReadonlyArray<readonly [WorklogDismissReason, string]> = [['vacation', 'Vacation or sick day'], ['by_hand', 'Logged by hand'], ['other', 'Other']];
const wlReasonText = (reason: WorklogDismissReason | null): string => WL_REASONS.find(([key]) => key === reason)?.[1] ?? '';
// The daily target's bounds (src/registry.ts WORKLOG_DAY_MINUTES).
const WL_DAY_MINUTES = { min: 60, max: 720 } as const;

// The list as last read (null before the first answer), the last read's error, the read under way
// (only the last one's answer is applied), the day selected on the page, whether History is
// unfolded, whether the settings section has unsaved values, and whether api/jobs said which port
// the page uses (state.remote; until then the command is not editable).
const wl: {
  list: WorklogList | null;
  error: string | null;
  load: number;
  selected: string | null;
  historyOpen: boolean;
  settingsDirty: boolean;
  portKnown: boolean;
} = { list: null, error: null, load: 0, selected: null, historyOpen: false, settingsDirty: false, portKnown: false };

// ---------- Times and dates ----------

// Minutes as the rows write them: 1h 30m, 45m, 2h.
function wlTime(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

// A time as typed (1h 30m, 1h30m, 45m, 2h, any case) in minutes; null when it is none.
const WL_TIME_PATTERN = /^(?:(\d{1,3})\s*h)?\s*(?:(\d{1,4})\s*m)?$/i;
function wlParseTime(text: string): number | null {
  const match = WL_TIME_PATTERN.exec(text.trim());
  if (match === null || (match[1] === undefined && match[2] === undefined)) {
    return null;
  }
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

// A YYYY-MM-DD date as the local day it names.
function wlDateOf(date: string): Date {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(year, month - 1, day);
}
const wlLongDate = (date: string): string => wlDateOf(date).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const wlShortDate = (date: string): string => wlDateOf(date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

// "6h 30m of 8h": a total against the daily target.
const wlOfTarget = (minutes: number, target: number): string => `${wlTime(minutes)} of ${wlTime(target)}`;
// "1h 30m under", "30m over" or "on target".
function wlGap(minutes: number, target: number): string {
  return minutes === target ? 'on target' : `${wlTime(Math.abs(target - minutes))} ${minutes < target ? 'under' : 'over'}`;
}

// An inline confirmation's box (the day's Approve on the remote port, Dismiss day).
function wlConfirmBox(label: string): HTMLElement {
  const box = el('div', 'confirm wl-confirm');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', label);
  return box;
}

// The day's Approve on the remote port: type the day's date to approve (the API's confirm).
function wlApproveConfirm(date: string, confirm: WdConfirm, busy: boolean): HTMLElement {
  const box = wlConfirmBox('Confirm the approval');
  const input = el('input', 'wl-input');
  input.type = 'text';
  input.value = confirm.text;
  input.dataset.wl = 'confirm-date';
  input.setAttribute('aria-label', `Type ${date} to approve`);
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('placeholder', date);
  input.addEventListener('input', () => {
    confirm.text = input.value.trim();
    wdRenderActs();
  });
  const cancel = button('btn small', 'Cancel', { wl: 'confirm-cancel' });
  cancel.addEventListener('click', closeWorklogConfirm);
  box.append(el('b', '', `Type ${date} to approve from another device`), input, cancel);
  input.disabled = busy;
  return box;
}

// Dismiss day: the reason, the note that nothing goes to Jira, Dismiss and Cancel.
function wlDismissConfirm(confirm: WdConfirm, busy: boolean): HTMLElement {
  const box = wlConfirmBox('Dismiss the day');
  const reasons = el('div', 'wl-reasons');
  for (const [reason, text] of WL_REASONS) {
    const label = el('label', 'choice');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'wl-reason';
    radio.value = reason;
    radio.checked = confirm.reason === reason;
    radio.dataset.wl = `reason:${reason}`;
    radio.addEventListener('change', () => {
      confirm.reason = reason;
    });
    label.append(radio, document.createTextNode(` ${text}`));
    reasons.append(label);
  }
  const ok = button('btn small danger', wd.acting === 'dismiss' ? 'Dismissing…' : 'Dismiss day', { wl: 'dismiss-ok' });
  ok.disabled = busy;
  ok.addEventListener('click', () => void wdAction('dismiss'));
  const cancel = button('btn small', 'Cancel', { wl: 'confirm-cancel' });
  cancel.addEventListener('click', closeWorklogConfirm);
  box.append(el('b', '', 'Dismiss the day?'), reasons, el('span', 'muted fs13', 'Nothing is written to Jira.'), ok, cancel);
  return box;
}

// A day's state chip.
function wlChip(dayState: WorklogDayState): HTMLElement {
  return el('span', `wl-chip wl-${dayState}`, WL_STATE_WORDS[dayState]);
}

// ---------- A row's rules (the editor's, worklog-day.js) ----------

// The longest comment (src/worklog-store.ts MAX_COMMENT_CHARS) and time (MAX_ROW_MINUTES); a ticket key (ISSUE_KEY_PATTERN).
const WL_MAX_COMMENT = 500;
const WL_MAX_MINUTES = 720;
const WL_ISSUE = /^[A-Z][A-Z0-9_]+-\d+$/;
// A row's action at approval as the On approval column says it, and as the plan line counts it
// (src/worklog-store.ts rowAction).
const WL_ACTIONS: ReadonlyArray<readonly [Exclude<WorklogRowAction, null>, string]> = [
  ['add', 'will add'], ['update', 'will update'], ['move', 'will move (delete + new)'], ['delete', 'will delete'],
];
// A row's fields as typed.
interface WlTyped {
  issue: string;
  time: string;
  comment: string;
  kind: WorklogRowKind;
}
type WlField = 'issue' | 'time' | 'comment';
// The left out item a new row is made of, and its place in the day's list when it was added.
type WlMade = { item: WorklogLeftOut; at: number };

// The place in the day's left out list of each new row's item (made, null for a row not made of
// one): its own place while that holds the same item, else the first free place holding an equal
// one (a save shrinks the list); -1 when none is left. Equal items are added and sent apart.
function wlLeftOutPlaces(list: readonly WorklogLeftOut[], made: ReadonlyArray<WlMade | null>): number[] {
  const same = (at: number, item: WorklogLeftOut): boolean => at < list.length && JSON.stringify(list[at]) === JSON.stringify(item);
  const taken = new Set<number>();
  const own = made.map((each) => (each === null || taken.has(each.at) || !same(each.at, each.item) ? -1 : (taken.add(each.at), each.at)));
  return own.map((at, index) => {
    const each = made[index];
    if (at >= 0 || each == null) {
      return at;
    }
    const free = list.findIndex((_item, place) => !taken.has(place) && same(place, each.item));
    taken.add(free);
    return free;
  });
}

// What is wrong with a row's fields, each under its field; none when the row is valid.
function wlProblems(row: WlTyped): Partial<Record<WlField, string>> {
  const problems: Partial<Record<WlField, string>> = {};
  if (!WL_ISSUE.test(row.issue)) {
    problems.issue = 'A ticket key like ABC-123.';
  }
  const minutes = wlParseTime(row.time);
  if (minutes === null) {
    problems.time = 'A time like 1h 30m, 45m or 2h.';
  } else if (minutes < 1) {
    problems.time = 'The time must be above 0.';
  } else if (minutes > WL_MAX_MINUTES) {
    problems.time = `At most ${wlTime(WL_MAX_MINUTES)}.`;
  }
  if (row.comment.length > WL_MAX_COMMENT) {
    problems.comment = `At most ${WL_MAX_COMMENT} characters (${row.comment.length} now).`;
  }
  return problems;
}

// The row's fields before the user changed them: the proposal's (the row's first correction, or
// the row itself while it has none), with Jira's ticket, time and comment for a row in Jira (Jira
// keeps no kind: the proposal's stays); none for a row the user made.
function wlBaseline(day: WorklogDay, id: string): { issue: string; minutes: number; comment: string; kind: WorklogRowKind } | null {
  const server = day.rows.find((row) => row.id === id);
  if (server === undefined || day.corrections.some((each) => each.before === null && each.after?.id === id)) {
    return null;
  }
  const proposed = day.corrections.find((each) => each.before?.id === id)?.before ?? server;
  return server.jira === null ? proposed : { ...server.jira, kind: proposed.kind };
}

// "was …" under each field of the row that differs from its baseline.
function wlWas(day: WorklogDay, id: string | undefined, row: WlTyped): Partial<Record<WlField | 'kind', string>> {
  const base = id === undefined ? null : wlBaseline(day, id);
  const was: Partial<Record<WlField | 'kind', string>> = {};
  if (base === null) {
    return was;
  }
  if (row.issue !== base.issue) {
    was.issue = `was ${base.issue}`;
  }
  if (wlParseTime(row.time) !== base.minutes) {
    was.time = `was ${wlTime(base.minutes)}`;
  }
  if (row.comment !== base.comment) {
    was.comment = base.comment === '' ? 'was empty' : `was “${base.comment.length > 80 ? `${base.comment.slice(0, 79)}…` : base.comment}”`;
  }
  if (row.kind !== base.kind) {
    was.kind = `was ${base.kind}`;
  }
  return was;
}

// Whether the day holds the row list sent (POST api/worklog/<date>/rows) as the store keeps it
// (src/worklog-store.ts applyRowEdits): the rows in the order sent, with the values sent, each new
// one under an id the day did not have before (ids).
function wlStored(day: WorklogDay, sent: ReadonlyArray<Record<string, unknown>>, ids: readonly string[]): boolean {
  return day.rows.length === sent.length && sent.every((row, index) => {
    const got = day.rows[index]!;
    return (row.id === undefined ? !ids.includes(got.id) : got.id === row.id) && got.issue === row.issue && got.minutes === row.minutes
      && got.comment === row.comment && got.kind === row.kind && got.deleted === (row.deleted === true);
  });
}

// "Approval will add 2 · update 1 in Jira", from the server's actions.
function wlPlan(day: WorklogDay): string {
  const parts = WL_ACTIONS.map(([action]) => [action, day.rows.filter((row) => row.action === action).length] as const).filter(([, n]) => n > 0);
  return parts.length === 0 ? 'Nothing to write; approval closes the day' : `Approval will ${parts.map(([action, n]) => `${action} ${n}`).join(' · ')} in Jira`;
}

// ---------- The list ----------

const wlOn = (): boolean => wl.list?.settings.on === true;
// A day the user still approves or dismisses (src/worklog-store.ts OPEN_STATES, and partly_logged,
// whose writes are retried).
const wlIsOpen = (dayState: WorklogDayState): boolean => dayState === 'pending' || dayState === 'failed' || dayState === 'partly_logged';
// The page's control with that data-wl, if it shows one.
const wlControl = (key: string): HTMLElement | undefined => [...byId('worklog').querySelectorAll<HTMLElement>('[data-wl]')].find((node) => node.dataset.wl === key);
const wlTarget = (): number => wl.list?.settings.day_minutes ?? 480;

// GET api/worklog: at the page's start and on every workspaces event (main.js). Its answer is
// applied only when it is the last read; then the tab, the page select, the digest line, the page
// and the settings section show it, and the page's day is read again (worklog-day.js).
async function refreshWorklog(): Promise<void> {
  wl.load += 1;
  const load = wl.load;
  // The day's reads so far: one started after this read began is as fresh as this list.
  const dayLoad = wd.load;
  try {
    const list = payload<WorklogList>(await getText('api/worklog'));
    if (load !== wl.load) {
      return;
    }
    wl.list = list;
    wl.error = null;
    wlSync();
    wdListChanged(dayLoad);
  } catch (error) {
    if (load !== wl.load) {
      return;
    }
    wl.error = `The worklog could not be read (${errorMessage(error)}).`;
  }
  renderWorklogAll();
}

// Everything that shows the list.
function renderWorklogAll(): void {
  renderWorklogNav();
  renderWorklogSettings();
  if (ui.screen === 'digest') {
    renderDigest();
  }
  renderWorklog();
}

// The Worklog tab with "(N)" open days and the page select's entry: shown only while it is on.
function renderWorklogNav(): void {
  const on = wlOn();
  const count = `(${wl.list?.open.length ?? 0})`;
  byId('open-worklog').hidden = !on;
  byId('worklog-count').textContent = count;
  const option = byIdAs('page-worklog', 'option');
  option.hidden = !on;
  option.disabled = !on;
  option.textContent = `Worklog ${count}`;
}

// The Digest page's Worklog row in Waits on you (digest-cards.js): only while the worklog is on
// and has open days pending or failed. "Worklog", then the pending days, then the failed ones
// (" · " between); pending only, Approve with "since <weekday>" of the oldest pending day; failed
// or both, Open Worklog, without an age. Both links open #worklog. In the record's language as the
// switch shows it, English without a record (dgSay).
function worklogDigestLine(record: DigestRecord | null): HTMLElement | null {
  const list = wl.list;
  if (list === null || !list.settings.on) {
    return null;
  }
  const pending = list.open.filter((day) => day.state === 'pending').map((day) => day.date).sort();
  const failed = list.open.filter((day) => day.state === 'failed').length;
  if (pending.length === 0 && failed === 0) {
    return null;
  }
  const parts = [...(pending.length > 0 ? [dgPendingDays(pending.length)] : []), ...(failed > 0 ? [dgFailedDays(failed)] : [])];
  const words: DgWords = [parts.map((pair) => pair[0]).join(' · '), parts.map((pair) => pair[1]).join(' · ')];
  const row = el('li', 'dg-wait dg-wait-worklog');
  row.append(el('b', 'dg-wkey', dgSay(record, DG_WORDS.worklog)), el('span', 'dg-wtx', dgSay(record, words)));
  const side = el('span', 'dg-wside');
  const approve = failed === 0;
  const link = el('a', 'dg-wlink', dgSay(record, approve ? DG_WORDS.approve : DG_WORDS.openWorklog));
  link.href = '#worklog';
  link.dataset.wl = 'digest-link';
  side.append(link);
  if (approve) {
    side.append(el('span', 'dg-wage', dgSay(record, dgSince(wlDateOf(pending[0]!), true))));
  }
  row.append(side);
  return row;
}

// ---------- The page ----------

function openWorklog(): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'worklog';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  const page = byId('worklog');
  page.hidden = false;
  // The list is read again; the day picked meanwhile is read once (its read starts after the list's).
  void refreshWorklog();
  wlSync();
  renderWorklogAll();
  setHash();
  page.querySelector<HTMLElement>('[data-back]')?.focus();
}

// The page closes (leavePages): a pending save is sent first.
function leaveWorklog(): void {
  wdFlush();
}

// The day the page shows: the one selected while the list still has it (open, History or the run
// going), else the oldest open day, else none.
function wlPick(): string | null {
  const list = wl.list;
  if (list === null) {
    return wl.selected;
  }
  const known = [...list.open, ...list.history].map((day) => day.date);
  if (wl.selected !== null && (known.includes(wl.selected) || list.running?.date === wl.selected)) {
    return wl.selected;
  }
  return list.open[0]?.date ?? null;
}

// On the page with the worklog on: the day picked is the one the editor holds (worklog-day.js
// wdShow sends a pending save of the day left first).
function wlSync(): void {
  if (ui.screen === 'worklog' && wlOn()) {
    wl.selected = wlPick();
    wdShow(wl.selected);
  }
}

// A day of the left column: its date, its total against the target and its state chip; History's
// with the dismiss reason.
function wlDayItem(day: WorklogDaySummary, selected: string | null): HTMLElement {
  const item = el('li');
  const pick = button(`wl-dayitem${day.date === selected ? ' on' : ''}`, undefined, { wl: `day:${day.date}` });
  if (day.date === selected) {
    pick.setAttribute('aria-current', 'true');
  }
  pick.append(el('span', 'wl-date', wlShortDate(day.date)), el('span', 'wl-total', wlOfTarget(day.total_minutes, wlTarget())), wlChip(day.state));
  if (day.dismiss_reason !== null) {
    pick.append(el('span', 'wl-reason muted', wlReasonText(day.dismiss_reason)));
  }
  pick.addEventListener('click', () => wlSelect(day.date));
  item.append(pick);
  return item;
}

// A click on a day: the editor's pending save goes first (worklog-day.js), then the day is read.
function wlSelect(date: string): void {
  if (date === wl.selected) {
    return;
  }
  wl.selected = date;
  wlSync();
  renderWorklog();
}

// The left column: the open days oldest first, then History, folded until its button opens it.
function wlSide(list: WorklogList): HTMLElement {
  const side = el('aside', 'wl-side');
  const title = el('h3', '', 'Open days ');
  title.append(el('span', 'n', String(list.open.length)));
  const days = el('ul', 'wl-days');
  days.dataset.wl = 'open';
  if (list.open.length === 0) {
    days.append(el('li', 'muted fs13', 'No day waits for approval.'));
  }
  for (const day of list.open) {
    days.append(wlDayItem(day, wl.selected));
  }
  const fold = button('linkish wl-fold', `${wl.historyOpen ? '▾' : '▸'} History (${list.history.length})`, { wl: 'history' });
  fold.setAttribute('aria-expanded', String(wl.historyOpen));
  fold.addEventListener('click', () => {
    wl.historyOpen = !wl.historyOpen;
    renderWorklog();
  });
  const history = el('ul', 'wl-days wl-history');
  history.dataset.wl = 'history-list';
  history.hidden = !wl.historyOpen;
  if (list.history.length === 0) {
    history.append(el('li', 'muted fs13', 'No closed day in the last 30 days.'));
  }
  for (const day of list.history) {
    history.append(wlDayItem(day, wl.selected));
  }
  side.append(title, days, fold, history);
  return side;
}

// Generate now in the page's head: a run for the selected open day (none selected: the previous
// working day); "Generating…" while the run is the selected day's. Off while the day's edits are
// not saved, an action or a run goes, or the day is closed.
function wlGenerateButton(): HTMLButtonElement {
  const list = wl.list;
  const node = button('btn', wdRunning() ? 'Generating…' : 'Generate now', { wl: 'generate' });
  const closed = wd.day !== null && wd.date === wd.day.date && !wlIsOpen(wd.day.state);
  node.disabled = list === null || !list.settings.on || list.running !== null || wdPending() || wd.acting !== null || closed;
  node.setAttribute('title', closed ? 'A closed day is not proposed again' : wd.date === null ? 'Propose the previous working day' : `Propose ${wd.date} again; the rows you edited or added and those in Jira stay`);
  node.addEventListener('click', () => void wdAction('run'));
  return node;
}

// The day's Calendar box: each meeting's time and title, and the ticket it goes to or its status.
function wlCalendar(day: WorklogDay): HTMLElement {
  const calendar = el('div', 'card2');
  calendar.dataset.wl = 'calendar';
  calendar.append(el('h3', '', 'Calendar'));
  const meetings = day.proposal?.meetings ?? [];
  if (meetings.length === 0) {
    calendar.append(el('p', 'muted fs13', 'No meeting.'));
  }
  for (const meeting of meetings) {
    const where = meeting.issue !== undefined ? `→ ${meeting.issue}` : meeting.status === 'declined' ? 'declined' : meeting.status === 'logged' ? 'logged' : 'not logged';
    const line = el('div', 'wl-item fs13');
    line.append(el('span', 'mono', `${meeting.start}–${meeting.end}`), el('span', '', ` ${meeting.title} `), el('span', 'muted', where));
    calendar.append(line);
  }
  return calendar;
}

function renderWorklog(): void {
  if (ui.screen !== 'worklog') {
    return;
  }
  const page = byId('worklog');
  const list = wl.list;
  const backButton = button('btn back', '← Board ', { back: '', wl: 'back' });
  backButton.append(el('span', 'kbd', 'Esc'));
  backButton.setAttribute('title', 'Back to the board (Esc)');
  const t1 = el('div', 't1');
  t1.append(el('span', 'title', 'Worklog'));
  const tools = el('div', 'tools');
  const head = el('header', 'jhead');
  head.append(backButton, t1, tools);
  const body = el('div', 'wl-body');
  if (wl.error !== null) {
    body.append(el('p', 'notline bad wl-wide', wl.error));
  }
  if (list === null) {
    body.append(el('p', 'muted fs13 wl-wide', wl.error === null ? 'Loading the worklog…' : ''));
  } else if (!list.settings.on) {
    const card = el('div', 'card2 wl-wide');
    const settings = el('a', 'linkish', 'Turn it on in Settings → Worklog');
    settings.href = '#settings/worklog';
    settings.dataset.wl = 'settings';
    const words = el('p', 'fs13');
    words.append(settings, ': the factory then proposes each working day\'s worklog for you to correct and approve here.');
    card.append(el('h3', '', 'The worklog is off'), words);
    body.append(card);
  } else {
    tools.append(wlGenerateButton());
    body.append(wlSide(list), wdPane());
  }
  const wrap = el('div', 'form2');
  wrap.append(body);
  keepWorklogFocus(page, () => page.replaceChildren(head, wrap));
}

// A redraw that keeps the focus on the control it was on (by its data-wl), with the caret where it
// was in a text field.
function keepWorklogFocus(page: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  const key = active !== null && active !== undefined && page.contains(active) && hasDataset(active) ? active.dataset.wl : undefined;
  const field = active as HTMLInputElement | null;
  const caret = typeof field?.selectionStart === 'number' ? [field.selectionStart, field.selectionEnd ?? field.selectionStart] as const : null;
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  work();
  const wrap = page.querySelector('.form2');
  if (wrap !== null) {
    wrap.scrollTop = scroll;
  }
  const next = key === undefined ? undefined : wlControl(key) as HTMLInputElement | undefined;
  if (next === undefined || next === active) {
    return;
  }
  next.focus();
  if (caret !== null && typeof next.setSelectionRange === 'function') {
    next.setSelectionRange(caret[0], caret[1]);
  }
}

// ---------- The settings section (#worklog-form in Settings → Worklog) ----------

// api/jobs said which port the page uses (main.js load): the section and the page as it allows,
// and Settings' workspace Edit (Land it on its own is offered on this machine only).
function worklogPortKnown(): void {
  wl.portKnown = true;
  renderWorklogSettings();
  renderWorklog();
  renderSettings();
}

// The section as the list says, unless it has unsaved values: the switch with why the command
// cannot run, the command (editable only on this machine, once the port is known: the API refuses
// it from another device) and the hours a day.
function renderWorklogSettings(): void {
  const settings = wl.list?.settings ?? null;
  const on = byIdAs('worklog-on', 'input');
  const command = byIdAs('worklog-command', 'input');
  const hours = byIdAs('worklog-hours', 'input');
  if (settings !== null && !wl.settingsDirty) {
    on.checked = settings.on;
    command.value = settings.command;
    hours.value = wlTime(settings.day_minutes);
  }
  const busy = state.setupPending.has('worklog');
  on.disabled = settings === null || busy;
  hours.disabled = settings === null || busy;
  command.disabled = settings === null || busy || !wl.portKnown || state.remote;
  byId('worklog-command-remote').hidden = !state.remote;
  byIdAs('worklog-save', 'button').disabled = settings === null || busy;
  const problem = byId('worklog-problem');
  problem.textContent = settings === null ? (wl.error ?? '') : settings.command_ok ? '' : `${settings.command_problem ?? 'The command cannot run.'} The worklog can be turned on once it is an executable file.`;
  problem.hidden = problem.textContent === '';
  // Settings' index says On or Off.
  renderSettingsIndex();
}

// Save: the switch, the hours a day and, on this machine and only when changed, the command.
async function submitWorklogSettings(): Promise<void> {
  const settings = wl.list?.settings;
  if (settings === undefined) {
    return;
  }
  const minutes = wlParseTime(byIdAs('worklog-hours', 'input').value);
  if (minutes === null || minutes < WL_DAY_MINUTES.min || minutes > WL_DAY_MINUTES.max) {
    setSetupStatus('worklog-status', { level: 'error', text: `Hours a day: a time like 8h or 7h 30m, from ${wlTime(WL_DAY_MINUTES.min)} to ${wlTime(WL_DAY_MINUTES.max)}.` });
    return;
  }
  // Only the values changed: saving the hours keeps working while the command is missing (turning
  // it on again would be refused with worklog_command_missing).
  const on = byIdAs('worklog-on', 'input').checked === true;
  const command = byIdAs('worklog-command', 'input').value.trim();
  const body = {
    ...(on !== settings.on ? { on } : {}), ...(minutes !== settings.day_minutes ? { day_minutes: minutes } : {}),
    ...(wl.portKnown && !state.remote && command !== '' && command !== settings.command ? { command } : {}),
  };
  if (Object.keys(body).length === 0) {
    setSetupStatus('worklog-status', { level: 'info', text: 'Nothing changed.' });
    return;
  }
  const result = await setupRequest('worklog', 'api/worklog/settings', body, 'worklog-status', (data) => {
    const saved = data as WorklogSettingsView;
    return { level: 'ok', text: `Saved: the worklog is ${saved.on ? 'on' : 'off'}, ${wlTime(saved.day_minutes)} a day.` };
  });
  if (result !== undefined) {
    wl.settingsDirty = false;
    if (wl.list !== null) {
      wl.list = { ...wl.list, settings: result as WorklogSettingsView };
    }
    renderWorklogAll();
    void refreshWorklog();
  } else {
    renderWorklogSettings();
  }
}
