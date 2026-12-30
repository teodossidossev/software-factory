// worklog.js, the Worklog list feeds the dashboard navigation, Digest, Worklog page and settings.
// Refresh it on workspaces events and keep unsaved day edits when new data arrives.
'use strict';

const WL_STATE_WORDS: Readonly<Record<WorklogDayState, string>> = {
  proposing: 'generating', failed: 'failed', pending: 'waiting', approved: 'approved', logging: 'logging…', partly_logged: 'partly logged', logged: 'logged', dismissed: 'dismissed',
};
const WL_REASONS: ReadonlyArray<readonly [WorklogDismissReason, string]> = [['vacation', 'Vacation or sick day'], ['by_hand', 'Logged by hand'], ['other', 'Other']];
const wlReasonText = (reason: WorklogDismissReason | null): string => WL_REASONS.find(([key]) => key === reason)?.[1] ?? '';
// Match WORKLOG_DAY_MINUTES in src/registry.ts.
const WL_DAY_MINUTES = { min: 60, max: 720 } as const;

const wl: {
  list: WorklogList | null;
  error: string | null;
  load: number;
  selected: string | null;
  historyOpen: boolean;
  settingsShown: string | null; // What the settings form shows with nothing unsaved. Null: the next redraw fills it.
  settingsDiscards: number; // A save whose draft was discarded says nothing beside the next draft.
  portKnown: boolean; // Wait for the first jobs payload before allowing approval or command edits.
} = { list: null, error: null, load: 0, selected: null, historyOpen: false, settingsShown: null, settingsDiscards: 0, portKnown: false };

function wlTime(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours === 0 ? `${rest}m` : rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

const WL_TIME_PATTERN = /^(?:(\d{1,3})\s*h)?\s*(?:(\d{1,4})\s*m)?$/i;
// Return minutes, or null for empty or malformed input.
function wlParseTime(text: string): number | null {
  const match = WL_TIME_PATTERN.exec(text.trim());
  if (match === null || (match[1] === undefined && match[2] === undefined)) {
    return null;
  }
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

// Construct a local date so the day stays the same when formatted in the browser's time zone.
function wlDateOf(date: string): Date {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return new Date(year, month - 1, day);
}
const wlLongDate = (date: string): string => wlDateOf(date).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const wlShortDate = (date: string): string => wlDateOf(date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const wlDayName = (date: string): string => wlLongDate(date).replace(/ \d+$/, '');
const wlDayNames = (dates: readonly string[]): string => new Intl.ListFormat('en-GB').format(dates.map(wlShortDate));

const wlOfTarget = (minutes: number, target: number): string => `${wlTime(minutes)} of ${wlTime(target)}`;
function wlGap(minutes: number, target: number): string {
  return minutes === target ? 'on target' : `${wlTime(Math.abs(target - minutes))} ${minutes < target ? 'under' : 'over'}`;
}

function wlConfirmBox(label: string): HTMLElement {
  const box = el('div', 'confirm wl-confirm');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', label);
  return box;
}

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

function wlChip(dayState: WorklogDayState): HTMLElement {
  return el('span', `wl-chip wl-${dayState}`, WL_STATE_WORDS[dayState]);
}

// Match MAX_COMMENT_CHARS, MAX_ROW_MINUTES and ISSUE_KEY_PATTERN in src/worklog-store.ts.
const WL_MAX_COMMENT = 500;
const WL_MAX_MINUTES = 720;
const WL_ISSUE = /^[A-Z][A-Z0-9_]+-\d+$/;
const WL_ACTIONS: ReadonlyArray<readonly [Exclude<WorklogRowAction, null>, string]> = [
  ['add', 'will add'], ['update', 'will update'], ['move', 'will move (delete + new)'], ['delete', 'will delete'],
];
interface WlTyped {
  issue: string;
  time: string;
  comment: string;
  kind: WorklogRowKind;
}
type WlField = 'issue' | 'time' | 'comment';
// at is the item's index when the row was added.
type WlMade = { item: WorklogLeftOut; at: number };

// A save removes used items from the left-out list, shifting the remaining indices.
// Match rows at their original indices first so shifted items cannot take those matches.
// Return -1 when a row has no matching item.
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

// Use the first correction's before value or the unedited row. User-added rows have no baseline.
// For a row in Jira, use Jira's fields and keep the proposal's kind, which Jira does not store.
function wlBaseline(day: WorklogDay, id: string): { issue: string; minutes: number; comment: string; kind: WorklogRowKind } | null {
  const server = day.rows.find((row) => row.id === id);
  if (server === undefined || day.corrections.some((each) => each.before === null && each.after?.id === id)) {
    return null;
  }
  const proposed = day.corrections.find((each) => each.before?.id === id)?.before ?? server;
  return server.jira === null ? proposed : { ...server.jira, kind: proposed.kind };
}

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

// Match the store's row order and values. A new row must have an ID absent before the save.
function wlStored(day: WorklogDay, sent: ReadonlyArray<Record<string, unknown>>, ids: readonly string[]): boolean {
  return day.rows.length === sent.length && sent.every((row, index) => {
    const got = day.rows[index]!;
    return (row.id === undefined ? !ids.includes(got.id) : got.id === row.id) && got.issue === row.issue && got.minutes === row.minutes
      && got.comment === row.comment && got.kind === row.kind && got.deleted === (row.deleted === true);
  });
}

function wlPlan(day: WorklogDay): string {
  const parts = WL_ACTIONS.map(([action]) => [action, day.rows.filter((row) => row.action === action).length] as const).filter(([, n]) => n > 0);
  return parts.length === 0 ? 'Nothing to write; approval closes the day' : `Approval will ${parts.map(([action, n]) => `${action} ${n}`).join(' · ')} in Jira`;
}

const wlOn = (): boolean => wl.list?.settings.on === true;
// Match OPEN_STATES in src/worklog-store.ts. A failed day can be dismissed.
// Approving a partly logged day retries the remaining Jira writes.
const wlIsOpen = (dayState: WorklogDayState): boolean => dayState === 'pending' || dayState === 'failed' || dayState === 'partly_logged';
const wlControl = (key: string): HTMLElement | undefined => [...byId('worklog').querySelectorAll<HTMLElement>('[data-wl]')].find((node) => node.dataset.wl === key);
const wlTarget = (): number => wl.list?.settings.day_minutes ?? 480;
const wlWaiting = (): readonly string[] => wl.list?.waiting ?? [];
// While a run is at work or a day waits for its turn, no other run starts.
const wlHeld = (): boolean => wl.list === null || wl.list.running !== null || wlWaiting().length > 0;

async function refreshWorklog(): Promise<void> {
  wl.load += 1;
  const load = wl.load;
  // If a day read starts during the list request, the list needn't trigger another.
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

function renderWorklogAll(): void {
  renderWorklogNav();
  renderWorklogSettings();
  if (ui.screen === 'digest') {
    renderDigest();
  }
  renderWorklog();
}

// An entry that goes while it has the focus gives it to Settings.
function renderWorklogNav(): void {
  const on = wlOn();
  const count = `(${wl.list?.open.length ?? 0})`;
  const entry = byId('open-worklog');
  if (!on && document.activeElement === entry) {
    byId('open-settings').focus();
  }
  entry.hidden = !on;
  setText(byId('worklog-count'), count);
  const option = byIdAs('page-worklog', 'option');
  option.hidden = !on;
  option.disabled = !on;
  setText(option, `Worklog ${count}`);
  renderPlace();
}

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
  // Start the list read first so it won't trigger a duplicate read of the day picked below.
  void refreshWorklog();
  wlSync();
  renderWorklogAll();
  setHash();
  focusHeading('worklog');
}

function leaveWorklog(): void {
  wdFlush();
}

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

function wlSync(): void {
  if (ui.screen === 'worklog' && wlOn()) {
    wl.selected = wlPick();
    wdShow(wl.selected);
  }
}

// The day at work has no summary, because the list gives its date alone.
function wlDayItem(date: string, day: WorklogDaySummary | null): HTMLElement {
  const item = el('li');
  const pick = button(`wl-dayitem${date === wl.selected ? ' on' : ''}`, undefined, { wl: `day:${date}` });
  if (date === wl.selected) {
    pick.setAttribute('aria-current', 'true');
  }
  pick.append(el('span', 'wl-date', wlShortDate(date)));
  if (day === null) {
    pick.append(wlChip('proposing'));
  } else {
    pick.append(el('span', 'wl-total', wlOfTarget(day.total_minutes, wlTarget())), wlWaiting().includes(date) ? el('span', 'wl-chip', 'waits its turn') : wlChip(day.state));
    if (day.dismiss_reason !== null) {
      pick.append(el('span', 'wl-reason muted', wlReasonText(day.dismiss_reason)));
    }
  }
  pick.addEventListener('click', () => wlSelect(date));
  item.append(pick);
  return item;
}

// The day at work stands among the open days in its place by date, and does not count with them.
function wlOpenItems(list: WorklogList): HTMLElement[] {
  const running = list.running?.date;
  const days = list.open.filter((day) => day.date !== running).map((day): [string, WorklogDaySummary | null] => [day.date, day]);
  if (running !== undefined) {
    days.push([running, null]);
  }
  return days.sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, day]) => wlDayItem(date, day));
}

function wlSelect(date: string): void {
  if (date === wl.selected) {
    return;
  }
  wl.selected = date;
  wlSync();
  renderWorklog();
}

function wlSide(list: WorklogList): HTMLElement {
  const side = el('aside', 'wl-side');
  const title = el('h3', '', 'Open days ');
  title.append(el('span', 'n', String(list.open.length)));
  const days = el('ul', 'wl-days');
  days.dataset.wl = 'open';
  const items = wlOpenItems(list);
  days.append(...(items.length === 0 ? [el('li', 'muted fs13', 'No day waits for approval.')] : items));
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
    history.append(wlDayItem(day.date, day));
  }
  side.append(title, days, fold, history);
  return side;
}

// An omitted date lets the server pick the previous working day.
// The server accepts a run for a pending, failed or missing day.
function wlGenerateButton(): HTMLButtonElement {
  const node = button('btn', wdRunning() ? 'Generating…' : 'Generate now', { wl: 'generate' });
  const closed = wd.day !== null && wd.date === wd.day.date && !wlIsOpen(wd.day.state);
  node.disabled = !wlOn() || wlHeld() || wdPending() || wd.acting !== null || closed;
  node.setAttribute('title', closed ? 'A closed day is not proposed again' : wd.date === null ? 'Propose the previous working day' : `Propose ${wd.date} again; the rows you edited or added and those in Jira stay`);
  node.addEventListener('click', () => void wdAction('run'));
  return node;
}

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
  const t1 = el('div', 't1');
  const title = el('h2', 'title', 'Worklog');
  title.setAttribute('tabindex', '-1');
  title.dataset.wl = 'title';
  t1.append(title);
  const tools = el('div', 'tools');
  const settingsLink = (key: string): HTMLElement => {
    const link = el('a', 'linkish', 'Worklog settings');
    link.href = '#settings/worklog';
    link.dataset.wl = key;
    return link;
  };
  const head = el('header', 'jhead');
  head.append(t1, tools);
  const body = el('div', 'wl-body');
  if (wl.error !== null) {
    body.append(el('p', 'notline bad wl-wide', wl.error));
  }
  if (list === null) {
    body.append(el('p', 'muted fs13 wl-wide', wl.error === null ? 'Loading the worklog…' : ''));
  } else if (!list.settings.on) {
    const card = el('div', 'card2 wl-wide');
    const words = el('p', 'fs13');
    words.append('Turn it on in ', settingsLink('settings-off'), ': the factory then proposes each working day\'s worklog for you to correct and approve here.');
    card.append(el('h3', '', 'The worklog is off'), words);
    body.append(card);
  } else {
    // A failed day has its own buttons for a run.
    if (!wdFailed()) {
      tools.append(wlGenerateButton());
    }
    body.append(wlSide(list), wdPane());
  }
  tools.append(settingsLink('settings'));
  const wrap = el('div', 'form2');
  wrap.append(body);
  keepWorklogFocus(page, () => page.replaceChildren(head, wrap));
}

// Restore focus by data-wl because redraws can replace the focused node.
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

function worklogPortKnown(): void {
  wl.portKnown = true;
  renderWorklogSettings();
  renderWorklog();
  renderSettings();
}

const worklogTyped = (): string => JSON.stringify([byIdAs('worklog-on', 'input').checked === true, byIdAs('worklog-command', 'input').value, byIdAs('worklog-hours', 'input').value]);
// The same for a form that these settings fill.
const worklogFilled = (settings: WorklogSettingsView): string => JSON.stringify([settings.on, settings.command, wlTime(settings.day_minutes)]);

// The API rejects command changes from the remote port. Newer saved values fill the form while it
// shows what it was filled with; during a save that can be old values typed back, so its answer decides.
// The fields take typing during a save, which survives the answer.
function renderWorklogSettings(): void {
  const settings = wl.list?.settings ?? null;
  const on = byIdAs('worklog-on', 'input');
  const command = byIdAs('worklog-command', 'input');
  const hours = byIdAs('worklog-hours', 'input');
  const busy = state.setupPending.has('worklog');
  if (settings !== null && (wl.settingsShown === null || (!busy && worklogTyped() === wl.settingsShown))) {
    on.checked = settings.on;
    command.value = settings.command;
    hours.value = wlTime(settings.day_minutes);
    wl.settingsShown = worklogTyped();
  }
  on.disabled = settings === null;
  hours.disabled = settings === null;
  command.disabled = settings === null || !wl.portKnown || state.remote;
  byId('worklog-command-remote').hidden = !state.remote;
  byIdAs('worklog-save', 'button').disabled = settings === null || busy;
  const problem = byId('worklog-problem');
  problem.textContent = settings === null || settings.command_ok ? '' : `${settings.command_problem ?? 'The command cannot run.'} The worklog can be turned on once it is an executable file.`;
  problem.hidden = problem.textContent === '';
  const read = byId('worklog-read');
  read.textContent = wl.error !== null ? `${wl.error} ${settings === null ? 'Its settings come with it.' : 'The form keeps the last settings that were read.'} Reload the page to read them again.`
    : settings === null ? 'Loading worklog settings…' : settings.on ? '' : 'The worklog is off. To turn it on, check On and press Save.';
  read.hidden = read.textContent === '';
  read.className = wl.error !== null ? 'hint err-text' : 'hint';
  renderSettingsMenu();
}

// The changed fields for Save, or the reason why Save refuses what the form holds.
function worklogBodyOf(settings: WorklogSettingsView): Record<string, unknown> | string {
  const minutes = wlParseTime(byIdAs('worklog-hours', 'input').value);
  if (minutes === null || minutes < WL_DAY_MINUTES.min || minutes > WL_DAY_MINUTES.max) {
    return `Hours a day: a time like 8h or 7h 30m, from ${wlTime(WL_DAY_MINUTES.min)} to ${wlTime(WL_DAY_MINUTES.max)}.`;
  }
  // Omit an unchanged on flag so hours can be saved even if the command is missing.
  const on = byIdAs('worklog-on', 'input').checked === true;
  const command = byIdAs('worklog-command', 'input').value.trim();
  return {
    ...(on !== settings.on ? { on } : {}), ...(minutes !== settings.day_minutes ? { day_minutes: minutes } : {}),
    ...(wl.portKnown && !state.remote && command !== '' && command !== settings.command ? { command } : {}),
  };
}

function worklogUnsaved(): boolean {
  const settings = wl.list?.settings;
  if (settings === undefined || worklogTyped() === wl.settingsShown) {
    return false;
  }
  const body = worklogBodyOf(settings);
  return typeof body === 'string' || Object.keys(body).length > 0;
}

function discardWorklogSettings(): void {
  wl.settingsDiscards += 1;
  wl.settingsShown = null;
  setSetupStatus('worklog-status', null);
  renderWorklogSettings();
}

// The answer fills the form only while it still shows what was sent, or after Discard what Discard
// brought back. What was typed since stays, and compares with the saved values from then on.
async function submitWorklogSettings(): Promise<void> {
  const settings = wl.list?.settings;
  if (settings === undefined || state.setupPending.has('worklog')) {
    return;
  }
  const body = worklogBodyOf(settings);
  if (typeof body === 'string') {
    setSetupStatus('worklog-status', { level: 'error', text: body });
    return;
  }
  const discards = wl.settingsDiscards;
  const sent = worklogTyped();
  if (Object.keys(body).length === 0) {
    setSetupStatus('worklog-status', { level: 'info', text: 'Nothing changed.' });
    return;
  }
  const result = await setupRequest('worklog', 'api/worklog/settings', body, 'worklog-status', (data) => {
    const saved = data as WorklogSettingsView;
    return { level: 'ok', text: `Saved: the worklog is ${saved.on ? 'on' : 'off'}, ${wlTime(saved.day_minutes)} a day.` };
  });
  const discarded = discards !== wl.settingsDiscards;
  if (discarded) {
    setSetupStatus('worklog-status', null);
  }
  if (result !== undefined) {
    const saved = result as WorklogSettingsView;
    const untouched = worklogTyped() === (discarded ? wl.settingsShown : sent);
    wl.settingsShown = untouched ? null : worklogFilled(saved);
    if (wl.list !== null) {
      wl.list = { ...wl.list, settings: saved };
    }
    renderWorklogAll();
    void refreshWorklog();
  } else {
    renderWorklogSettings();
  }
}
