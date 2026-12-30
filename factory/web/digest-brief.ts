// digest-brief.js, the Digest's language switch, shared Brief text, ticket links and clipboard copy, and the page
// Digest settings.
'use strict';

type DgLang = 'local' | 'en' | 'both';
const DIGEST_LANG_KEY = 'sf-digest-lang';
const DG_LANGS: readonly DgLang[] = ['local', 'en', 'both'];

const dgLanguageIn = (record: DigestRecord, names: readonly string[]): boolean => names.includes(String(record.language ?? '').trim().toLowerCase());
const dgBulgarian = (record: DigestRecord): boolean => dgLanguageIn(record, ['bulgarian', 'bg', 'български']);
const dgEnglish = (record: DigestRecord): boolean => dgLanguageIn(record, ['english', 'en', '']);

// The tuple puts English first and Bulgarian second.
type DgWords = readonly [string, string];
const DG_WORDS = {
  brief: ['Brief', 'Обзор'],
  repos: ['Repositories', 'Хранилища'],
  yesterday: ['Yesterday', 'Вчера'],
  today: ['Today', 'Днес'],
  merged: ['Merged by colleagues', 'Слято от колегите'],
  cross: ['One ticket across the app', 'Една задача в приложението'],
  effect: ['Effect on my work', 'Ефект върху моята работа'],
  live: ['Live branches', 'Живи клонове'],
  waits: ['Waits on you', 'Чака теб'],
  nothing: ['Nothing waits on you', 'Нищо не чака теб'],
  risk: ['Risk', 'Риск'],
  worklog: ['Worklog', 'Дневник'],
  openWorklog: ['Open Worklog', 'Отвори дневника'],
  next: ['Next', 'Следва'],
  working: ['Working now', 'В момента'],
  problems: ['Problems', 'Проблеми'],
  unscheduled: ['No digest is scheduled', 'Няма насрочен обзор'],
  ageToday: ['today', 'днес'],
  completed: ['completed without a change', 'завърши без промяна'],
  cost: ['cost', 'цена'],
  manual: ['by hand', 'на ръка'],
  scheduled: ['scheduled', 'по график'],
  leftOut: ['What was left out', 'Какво беше пропуснато'],
  gitLeftOut: ['Some Git details were shortened or left out to fit the Digest.', 'Някои подробности от Git бяха съкратени или пропуснати, за да се поберат в обзора.'],
} as const satisfies Record<string, DgWords>;
const dgLandedOn = (main: string): DgWords => [`Landed on ${main}`, `Слято в ${main}`];
const dgPendingDays = (n: number): DgWords => (n === 1 ? ['1 day waits for your approval', '1 ден чака твоето одобрение'] : [`${n} days wait for your approval`, `${n} дни чакат твоето одобрение`]);
const dgFailedDays = (n: number): DgWords => (n === 1 ? ['1 day could not be filled in', '1 ден не можа да бъде попълнен'] : [`${n} days could not be filled in`, `${n} дни не можаха да бъдат попълнени`]);
const dgAge = (days: number): DgWords => (days <= 0 ? DG_WORDS.ageToday : days === 1 ? ['1 day', '1 ден'] : [`${days} days`, `${days} дни`]);
const dgTicketCount = (n: number): DgWords => [`${n} ${n === 1 ? 'ticket' : 'tickets'}`, `${n} ${n === 1 ? 'задача' : 'задачи'}`];
const dgMore = (n: number): DgWords => [`${n} more`, `още ${n}`];
const dgPaused = (n: number): DgWords => [`${n} paused for more than a week`, `${n} на пауза от над седмица`];
const dgMadeFrom = (commits: number, jobs: number): DgWords => [
  `Made from ${commits} ${commits === 1 ? 'commit' : 'commits'} and ${jobs} ${jobs === 1 ? 'job' : 'jobs'}`,
  `Съставен от ${commits} ${commits === 1 ? 'комит' : 'комита'} и ${jobs} ${jobs === 1 ? 'изпълнение' : 'изпълнения'}`,
];
const dgDoneBy = (time: string): DgWords => [`Done by ${time}`, `Готово до ${time}`];
const dgWeekday = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
const dgSince = (date: Date, lower = false): DgWords => [`${lower ? 'since' : 'Since'} ${dgWeekday(date, 'en-GB')}`, `${lower ? 'от' : 'От'} ${dgWeekday(date, 'bg')}`];
const dgDate = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
const dgClock = (date: Date): string => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
// A digest in the picker: its short local date and time, then what started it. In Both it is in the
// record's language alone, because two languages do not fit the picker on a phone.
function dgPickText(record: DigestRecord | null, digest: DigestSummary): string {
  const at = new Date(digest.ended_at);
  const bulgarian = record !== null && dgBulgarian(record) && dgLang(record) !== 'en';
  const locale = bulgarian ? 'bg' : 'en-GB';
  const started = (digest.trigger === 'scheduled' ? DG_WORDS.scheduled : DG_WORDS.manual)[bulgarian ? 1 : 0];
  return Number.isNaN(at.getTime()) ? started
    : `${new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(at)}, ${dgClock(at)} · ${started}`;
}
const dgNextDigest = (slot: Date, weekdays: boolean): DgWords => [
  `Next digest: ${dgDate(slot, 'en-GB')} at ${dgClock(slot)}${weekdays ? ' (weekdays)' : ''}`,
  `Следващ обзор: ${dgDate(slot, 'bg')} в ${dgClock(slot)}${weekdays ? ' (в делнични дни)' : ''}`,
];

// The words of the Board for the same states.
const DG_STATE_WORDS: Readonly<Partial<Record<JobState, DgWords>>> = {
  running_step: ['Running a workflow step', 'Изпълнява стъпка от процеса'],
  awaiting_review: ['In review', 'В преглед'],
  preparing_mr: ['Writing the MR text', 'Пише текста на MR'],
  needs_human: ['Decide', 'Реши'],
  ready_for_human_review: ['Review', 'Преглед'],
  handed_over: ['In your checkout', 'В твоето копие'],
  paused: ['Paused', 'На пауза'],
  waiting_limit: ['Waits for the usage limit', 'Чака лимита'],
};
function dgStateWords(row: DigestInProgress): DgWords {
  if (row.state === 'starting' || row.state === 'working') {
    return [`Working, round ${row.iteration}`, `Работи, кръг ${row.iteration}`];
  }
  return DG_STATE_WORDS[row.state] ?? [String(row.state), String(row.state)];
}

function dgLang(record: DigestRecord): DgLang {
  if (dgEnglish(record)) {
    return 'local';
  }
  const stored = store.get(DIGEST_LANG_KEY);
  return DG_LANGS.find((lang) => lang === stored) ?? 'both';
}

// Fixed headings use English for languages without a dictionary.
function dgHead(record: DigestRecord, pair: DgWords, lang: DgLang): string {
  if (!dgBulgarian(record)) {
    return pair[0];
  }
  return lang === 'both' ? `${pair[1]} · ${pair[0]}` : lang === 'en' ? pair[0] : pair[1];
}

const dgSay = (record: DigestRecord | null, pair: DgWords): string => (record === null ? pair[0] : dgHead(record, pair, dgLang(record)));

// Use the saved window because the previous working day can be several days back.
// An unknown window is shown as Yesterday.
function dgYesterdayWords(record: DigestRecord): DgWords {
  const from = new Date(record.daily_days?.yesterday?.from ?? Number.NaN);
  const start = new Date(record.started_at);
  const before = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1);
  if (Number.isNaN(from.getTime() - start.getTime()) || from.toDateString() === before.toDateString()) {
    return DG_WORDS.yesterday;
  }
  return dgSince(from);
}

// Older digests store plain strings without a separate English translation.
function dgPair(value: DigestText | null | undefined): { text: string; en: string | null } {
  if (typeof value === 'string') {
    return { text: value, en: null };
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return { text: '', en: null };
  }
  return { text: typeof value.text === 'string' ? value.text : '', en: typeof value.en === 'string' ? value.en : null };
}

// English falls back to the local text when there is no translation.
function dgIn(value: DigestText | null | undefined, lang: 'local' | 'en'): string {
  const pair = dgPair(value);
  return lang === 'en' ? pair.en ?? pair.text : pair.text;
}

function dgText(value: DigestText | null | undefined, lang: DgLang, className = ''): HTMLElement[] {
  const pair = dgPair(value);
  if (lang !== 'both') {
    return [el('span', className, dgIn(value, lang))];
  }
  const nodes = [el('span', className, pair.text)];
  if (pair.en !== null && pair.en !== pair.text) {
    nodes.push(el('div', 'dg-en muted fs12', pair.en));
  }
  return nodes;
}

function dgSwitch(record: DigestRecord): HTMLElement | null {
  if (dgEnglish(record)) {
    return null;
  }
  const lang = dgLang(record);
  const group = el('div', 'dg-lang seg2');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Language of the digest');
  const names: ReadonlyArray<[DgLang, string]> = [['local', dgBulgarian(record) ? 'Bulgarian' : String(record.language)], ['en', 'English'], ['both', 'Both']];
  for (const [value, text] of names) {
    const node = button(lang === value ? 'on' : '', text, { dglang: value });
    node.setAttribute('aria-pressed', String(lang === value));
    node.addEventListener('click', () => {
      store.set(DIGEST_LANG_KEY, value);
      renderDigest();
    });
    group.append(node);
  }
  return group;
}

// The pages that the last drawing asked for, by "<workspace>/<ticket>", so that a redraw of the Board can
// tell when one of them came or went.
const dgPages = new Map<string, string | null>();

// The page of a saved ticket: of its job, else of its plan. Null without either.
function dgPageOf(key: string): string | null {
  const plan = ticketByKey(key);
  return jobByKey(key) !== null ? `#${jobPath(key)}` : plan !== null && isPlanned(plan) ? `#${jobPath(key)}/ticket` : null;
}

// A saved ticket number: a link where its workspace and its page are known, else text in the given tag.
// Both have the mark by which a redraw finds the same place again.
function dgKey(tag: 'b' | 'span', className: string, ticket: string, workspace: string | null): HTMLElement {
  const key = keyOf({ workspace: workspace ?? '', ticket });
  const page = workspace === null ? null : dgPageOf(key);
  let node: HTMLElement = el(tag, className, ticket);
  if (page !== null) {
    const link = el('a', className, ticket);
    link.href = page;
    node = link;
  }
  if (workspace !== null) {
    dgPages.set(key, page);
  }
  node.dataset.dgkey = key;
  return node;
}

// A row whose links all lead to one place, with no other control in it, opens that place from everywhere on it.
function dgRow<T extends HTMLElement>(row: T): T {
  const controls = [...row.querySelectorAll<HTMLElement>('a, button')];
  const link = controls[0];
  if (link === undefined || controls.some((node) => !isTag(node, 'a') || node.getAttribute('href') !== link.getAttribute('href'))) {
    return row;
  }
  row.classList.add('dg-open');
  row.addEventListener('click', (event) => {
    if (!browserClick(event) && closestOf(event.target, 'a') === null) {
      link.click();
    }
  });
  return row;
}

type DgEntry =
  | { kind: 'job'; row: DigestInProgress }
  | { kind: 'landed'; workspace: string; entry: DigestLanded; problem: DigestText | undefined };

const dgFilled = (value: DigestText | undefined): boolean => dgPair(value).text.trim() !== '' || (dgPair(value).en ?? '').trim() !== '';

const dgIsItem = (value: unknown): value is DigestItem => value !== null && typeof value === 'object' && 'topic' in value && 'text' in value && Array.isArray((value as { tickets?: unknown }).tickets);

// The model can identify a landing by a short prefix of its full SHA.
function dgProblem(repo: DigestRepo | null | undefined, entry: DigestLanded): DigestText | undefined {
  return repo?.merged?.find((merged) => merged.sha === entry.sha || entry.full_sha?.startsWith(merged.sha))?.problem;
}

function dgWhen(ts: string, record: DigestRecord): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toDateString() === new Date(record.started_at).toDateString() ? localTime(ts).slice(11, 16) : localTime(ts).slice(0, 10);
}

function dgLine(record: DigestRecord, entry: DgEntry, lang: DgLang): HTMLElement {
  const item = el('li', `dg-line dg-${entry.kind}`);
  if (entry.kind === 'job') {
    const { row } = entry;
    item.append(dgKey('b', 'dg-key', row.ticket, row.workspace), el('span', 'dg-tx', row.title), el('span', 'muted fs12 dg-state', dgHead(record, dgStateWords(row), lang)));
    if (row.state === 'needs_human' && row.stop_code !== null) {
      item.append(el('span', 'mono dg-code', row.stop_code));
    }
    item.append(el('span', 'muted fs12 dg-at', dgWhen(row.since, record)));
    return dgRow(item);
  }
  if (entry.kind === 'landed') {
    if (entry.entry.ticket) {
      item.append(dgKey('span', 'chipx', entry.entry.ticket, entry.workspace));
    }
    // Keep the author and time with the primary line before the translation.
    const [text, ...english] = entry.problem === undefined ? [el('span', 'dg-tx', entry.entry.subject)] : dgText(entry.problem, lang, 'dg-tx');
    item.append(text!, el('span', 'muted fs12 dg-at', `${entry.entry.author} · ${dgWhen(entry.entry.date, record)}`), ...english);
  }
  return dgRow(item);
}

type DgDay = 'yesterday' | 'today';
// A run that completed without a change. Both texts begin with its ticket number.
type DgRun = { text: string; en: string; run: { workspace: string; ticket: string } };
type DgDone = DigestItem | DigestText | DgRun;
const dgIsRun = (value: DgDone): value is DgRun => value !== null && typeof value === 'object' && 'run' in value;

// Whether a moment is in the saved window of a day. The midnight between the days is in both windows
// and counts for today, as in backedTickets of src/digest-run.ts.
function dgOnDay(record: DigestRecord, day: DgDay, ts: string): boolean {
  const span = record.daily_days?.[day];
  const at = Date.parse(ts);
  return span !== undefined && at >= Date.parse(span.from) && (day === 'today' ? at <= Date.parse(span.to) : at < Date.parse(span.to));
}

// The digest's Yesterday can begin days back, so a run from before the last calendar day has its date.
function dgCompletedLine(record: DigestRecord, job: { workspace: string; ticket: string; title: string; at: string }): DgRun {
  const at = new Date(job.at);
  const start = new Date(record.started_at);
  const early = at < new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1);
  const [, month, day] = localTime(job.at).slice(0, 10).split('-');
  const line = (words: string): string => `${job.ticket} ${job.title} · ${words} · ${early ? `${day}.${month} ` : ''}${dgClock(at)}`;
  const [english, bulgarian] = DG_WORDS.completed;
  return { text: line(dgBulgarian(record) ? bulgarian : english), en: line(english), run: { workspace: job.workspace, ticket: job.ticket } };
}

// The app's runs that completed without a change on one of the digest's two days, oldest first.
function dgCompleted(record: DigestRecord, app: string, day: DgDay): DgRun[] {
  const runs = (record.daily_sources ?? []).filter((source) => source.app === app).flatMap((source) => source.jobs ?? [])
    .filter((job) => job.state === 'completed' && dgOnDay(record, day, job.at));
  return runs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map((job) => dgCompletedLine(record, job));
}

// What is done on a day, in the card and in the copy: the model's items, then the completed runs.
function dgDoneOn(record: DigestRecord, daily: DigestDaily, day: DgDay): DgDone[] {
  return [...((day === 'yesterday' ? daily.yesterday : daily.today_done) ?? []), ...dgCompleted(record, daily.app, day)];
}

function dgCopyItem(record: DigestRecord, value: DigestItem | DigestText, lang: 'local' | 'en'): string {
  if (!dgIsItem(value)) {
    return dgIn(value, lang);
  }
  const keys = value.tickets;
  const named = keys.length === 0 ? '' : ` (${keys.length <= 3 ? keys.join(', ') : dgHead(record, dgTicketCount(keys.length), lang)})`;
  return `${dgIn(value.topic, lang)}${named}: ${dgIn(value.text, lang)}`;
}

// In Both, a daily with only plain, untranslated text needs just one block, and so do two blocks with
// the same words.
function dgCopyText(record: DigestRecord, daily: DigestDaily, lang: DgLang): string {
  const parts: ReadonlyArray<readonly [DgWords, ReadonlyArray<{ value: DigestItem | DigestText; done: boolean }>]> = [
    [dgYesterdayWords(record), dgDoneOn(record, daily, 'yesterday').map((value) => ({ value, done: false }))],
    [DG_WORDS.today, [...dgDoneOn(record, daily, 'today').map((value) => ({ value, done: true })), ...[...(daily.next ?? []), ...(daily.plan ?? [])].map((value) => ({ value, done: false }))]],
    [DG_WORDS.problems, (daily.problems ?? []).map((value) => ({ value, done: false }))],
  ];
  const texts = parts.flatMap(([, entries]) => entries.map((entry) => entry.value));
  const english = texts.length === 0 || texts.some((value) => dgIsItem(value) || dgPair(value).en !== null);
  const blocks: ReadonlyArray<'local' | 'en'> = lang !== 'both' ? [lang] : english ? ['local', 'en'] : ['local'];
  return [...new Set(blocks.map((block) => parts.flatMap(([title, entries]) => (entries.length === 0 ? [] : [
    `${dgHead(record, title, block)}:`, ...entries.map((entry) => `- ${entry.done ? 'done: ' : ''}${dgCopyItem(record, entry.value, block)}`),
  ])).join('\n')))].join('\n\n');
}

async function copyDaily(app: string, text: string): Promise<void> {
  try {
    if (typeof navigator.clipboard?.writeText !== 'function') {
      throw new Error('the browser gives no clipboard here');
    }
    await navigator.clipboard.writeText(text);
    dg.copied.set(app, { ok: true, text: 'Copied.' });
  } catch (error) {
    dg.copied.set(app, { ok: false, text: `Copy failed: ${errorMessage(error)}` });
  }
  renderDigest();
}

const digestTimesOf = (text: string): string[] => text.split(',').map((part) => part.trim()).filter((part) => part !== '');

// Keep each workspace draft across redraws until its changes are saved. start: what each field of the
// draft showed before it was changed, or what was saved last.
type Follow = { app: string; track: boolean; my_work: boolean };
const dgFollows = new Map<string, { draft: Partial<Follow>; start: Follow }>();

// known: the schedule that was last read or saved, which the form compares with while a later one
// cannot be read. shown: the fields without a change, as they were last filled or saved. discards: a
// Save whose draft was discarded sends nothing more and leaves the next draft alone.
const dgForm: { known: DigestSettings | null; shown: string; discards: number } = { known: null, shown: JSON.stringify(['', false, '']), discards: 0 };

// The event that brings the workspaces brings the schedule too, or null when it is unreadable.
const digestUnread = (): boolean => state.wsSettings.digest === null && (state.loadFailed.has('workspaces') || workspaceReads.seen > 0);

// Keep the draft visible during a save and while a person has typed in it.
function renderDigestSettings(): void {
  const settings = state.wsSettings.digest;
  dgForm.known = settings ?? dgForm.known;
  if (settings !== null && !state.digestDirty && !state.setupPending.has('digest')) {
    fillDigestSettings();
  }
  byIdAs('digest-save', 'button').disabled = settings === null;
  const problem = byId('digest-problem');
  const unread = digestUnread();
  problem.textContent = settings !== null ? '' : !unread ? 'Loading digest settings…'
    : `The digest's schedule could not be read.${dgForm.known === null ? '' : ' The form keeps what it shows.'} Save is off until the schedule can be read; the page reads it again by itself.`;
  problem.hidden = settings !== null;
  problem.className = unread ? 'hint err-text' : 'hint';
}

// What the three fields show of the known schedule, in the order of digestTyped.
const digestKnownFields = (): [times: string, weekdays: boolean, language: string] =>
  [Array.isArray(dgForm.known?.times) ? dgForm.known.times.join(', ') : '', dgForm.known?.weekdays_only === true, dgForm.known?.language ?? ''];

function fillDigestSettings(): void {
  const [times, weekdays, language] = digestKnownFields();
  byIdAs('digest-at', 'input').value = times;
  byIdAs('digest-weekdays', 'input').checked = weekdays;
  byIdAs('digest-language', 'input').value = language;
  dgForm.shown = digestTyped();
}

// An empty App field means the workspace is its own app.
const storedFollow = (row: WorkspaceRow): Follow =>
  ({ app: row.app === row.name ? '' : (row.app ?? ''), track: row.digest?.track === true, my_work: row.digest?.my_work === true });

const followOf = (row: WorkspaceRow): Follow => ({ ...storedFollow(row), ...dgFollows.get(row.name)?.draft });

// How the read of the workspaces stands. The rows of the last one stay under a failed one.
function renderFollowsRead(): void {
  const rows = state.workspaces ?? [];
  const failed = state.loadFailed.has('workspaces');
  const note = byId('digest-follows-note');
  note.textContent = failed ? workspacesUnreadText() : state.workspaces === null ? 'Loading the workspaces…'
    : rows.length === 0 ? 'There are no workspaces to follow. Add one on Workspaces.' : '';
  note.hidden = note.textContent === '';
  note.className = failed ? 'hint err-text' : 'muted fs13';
  byId('digest-follows-table').hidden = rows.length === 0;
}

function renderFollows(): void {
  renderFollowsRead();
  const rows = state.workspaces ?? [];
  const list = byId('digest-follows');
  const active = document.activeElement;
  const focused = active !== null && list.contains(active) && hasDataset(active) ? active.dataset.follow : undefined;
  list.replaceChildren(...rows.map((row) => {
    const values = followOf(row);
    const line = el('div', 'set-follow-row');
    line.setAttribute('role', 'row');
    line.dataset.workspace = row.name;
    const name = el('span', 'set-ws-name');
    name.append(wsDot(row.name), el('b', '', row.name));
    const app = el('input');
    app.type = 'text';
    app.value = values.app;
    app.placeholder = 'Its own';
    app.setAttribute('list', 'workspace-apps');
    app.setAttribute('autocomplete', 'off');
    app.setAttribute('aria-label', `App of ${row.name}`);
    app.dataset.follow = `${row.name}:app`;
    app.addEventListener('input', () => setFollow(row.name, { app: app.value }));
    const cells = [name, el('span')];
    cells[1]!.append(app);
    for (const [key, words] of [['track', 'Its main branch'], ['my_work', 'My daily']] as const) {
      const box = el('input');
      box.type = 'checkbox';
      box.checked = values[key];
      box.setAttribute('aria-label', `${words} of ${row.name}`);
      box.dataset.follow = `${row.name}:${key}`;
      box.addEventListener('change', () => setFollow(row.name, { [key]: box.checked === true }));
      // Keep the switch label for narrow screens, where CSS hides the column headers.
      const label = el('label', 'set-follow-switch');
      label.append(box, el('span', 'set-follow-word', words));
      const cell = el('span', 'set-follow-box');
      cell.append(label);
      cells.push(cell);
    }
    for (const cell of cells) {
      cell.setAttribute('role', 'cell');
    }
    line.append(...cells);
    return line;
  }));
  if (focused !== undefined) {
    [...list.querySelectorAll<HTMLElement>('[data-follow]')].find((node) => node.dataset.follow === focused)?.focus();
  }
}

function setFollow(name: string, value: Partial<Follow>): void {
  const row = currentRow(name);
  if (row === undefined) {
    return;
  }
  const before = followOf(row);
  const { draft, start } = dgFollows.get(name) ?? { draft: {}, start: before };
  dgFollows.set(name, {
    draft: { ...draft, ...value },
    start: {
      app: draft.app === undefined ? before.app : start.app,
      track: draft.track === undefined ? before.track : start.track,
      my_work: draft.my_work === undefined ? before.my_work : start.my_work,
    },
  });
}

// Whether a row shows something else than at its start. Another session can change a workspace while
// its draft stands; a field that was put back is no change then, though Save compares with the stored one.
function followChanged(name: string): boolean {
  const follow = dgFollows.get(name);
  return follow !== undefined && !sameFollow({ ...follow.start, ...follow.draft }, follow.start);
}

// The browser checks the shape of the times. The server checks their ranges.
function digestTimes(text: string): string[] | null {
  const times = digestTimesOf(text);
  return times.length >= 1 && times.length <= 4 && times.every((time) => /^\d\d:\d\d$/.test(time)) && new Set(times).size === times.length ? times : null;
}

// Snapshot the inputs so edits made during Save survive it.
const digestTyped = (): string => JSON.stringify([byIdAs('digest-at', 'input').value, byIdAs('digest-weekdays', 'input').checked === true, byIdAs('digest-language', 'input').value]);

const sameFollow = (left: Follow, right: Follow): boolean =>
  left.app.trim() === right.app.trim() && left.track === right.track && left.my_work === right.my_work;

// The schedule's changed fields for Save, or the reason why Save refuses what the form holds.
function digestBodyOf(settings: DigestSettings): Partial<Pick<DigestSettings, 'times' | 'weekdays_only' | 'language'>> | string {
  const times = digestTimes(byIdAs('digest-at', 'input').value);
  const language = byIdAs('digest-language', 'input').value.trim();
  if (times === null || language === '') {
    return times === null ? 'Times: 1 to 4 different times as HH:MM, separated by commas.' : 'The language is needed.';
  }
  const weekdays = byIdAs('digest-weekdays', 'input').checked === true;
  return {
    ...(times.join(',') !== (settings.times ?? []).join(',') ? { times } : {}),
    ...(weekdays !== (settings.weekdays_only === true) ? { weekdays_only: weekdays } : {}),
    ...(language !== settings.language ? { language } : {}),
  };
}

// Send only changed fields so concurrent edits to other workspace fields survive.
function followEdits(): Array<{ row: WorkspaceRow; body: Record<string, unknown> }> {
  return (state.workspaces ?? []).flatMap((row) => {
    const values = { ...followOf(row), app: followOf(row).app.trim() };
    const stored = storedFollow(row);
    const body = {
      ...(values.app !== stored.app ? { app: values.app } : {}),
      ...(values.track !== stored.track || values.my_work !== stored.my_work ? { digest: { track: values.track, my_work: values.my_work } } : {}),
    };
    return Object.keys(body).length > 0 ? [{ row, body }] : [];
  });
}

function digestUnsaved(): boolean {
  if (followEdits().some(({ row }) => followChanged(row.name))) {
    return true;
  }
  if (digestTyped() === dgForm.shown) {
    return false;
  }
  const body = dgForm.known === null ? '' : digestBodyOf(dgForm.known);
  return typeof body === 'string' || Object.keys(body).length > 0;
}

function discardDigestSettings(): void {
  dgForm.discards += 1;
  state.digestDirty = false;
  dgFollows.clear();
  fillDigestSettings();
  renderFollows();
  setSetupStatus('digest-status', null);
}

// Keep failed saves and edits made during Save in the draft. After Discard the workspaces that wait
// for their turn are not sent. The draft that stands then is a new one: it stays, and compares with
// what the request that was already sent saved.
async function submitDigestSettings(): Promise<void> {
  const settings = state.wsSettings.digest;
  if (settings === null || state.setupPending.has('digest')) {
    return;
  }
  const typed = digestTyped();
  const digestBody = digestBodyOf(settings);
  if (typeof digestBody === 'string') {
    setSetupStatus('digest-status', { level: 'error', text: digestBody });
    return;
  }
  const edits = followEdits();
  if (Object.keys(digestBody).length === 0 && edits.length === 0) {
    state.digestDirty = false;
    dgFollows.clear();
    setSetupStatus('digest-status', { level: 'info', text: 'Nothing changed.' });
    renderSetup();
    return;
  }
  const { discards } = dgForm;
  state.setupPending.add('digest');
  setSetupStatus('digest-status', { level: 'pending', text: 'Saving…' });
  const failures: string[] = [];
  const failed = (what: string, error: unknown): string => `${what}: ${error instanceof ActionError ? `${error.code}: ${error.message}` : `the request failed (${errorMessage(error)}); it may have taken effect`}`;
  let digestSaved = true;
  if (Object.keys(digestBody).length > 0) {
    try {
      const answer = await post('api/digest-settings', digestBody);
      if (isRecord(answer)) {
        state.wsSettings.digest = { ...settings, ...(answer as Partial<DigestSettings>) };
        dgForm.known = state.wsSettings.digest;
      }
    } catch (error) {
      digestSaved = false;
      failures.push(failed('Times, weekdays and language', error));
    }
  }
  if (digestSaved) {
    // A draft begun after Discard compares with what was saved.
    dgForm.shown = discards === dgForm.discards ? typed : JSON.stringify(digestKnownFields());
  }
  for (const { row, body } of edits) {
    if (discards !== dgForm.discards) {
      break;
    }
    try {
      replaceRow(await post(`api/workspaces/${encodeURIComponent(row.name)}/edit`, body));
      // Clear the draft if the row is missing or its current draft matches the saved row.
      const saved = currentRow(row.name);
      const follow = dgFollows.get(row.name);
      if (saved === undefined || sameFollow(followOf(saved), storedFollow(saved))) {
        dgFollows.delete(row.name);
      } else if (follow !== undefined) {
        dgFollows.set(row.name, { ...follow, start: storedFollow(saved) });
      }
    } catch (error) {
      failures.push(failed(row.name, error));
    }
  }
  state.setupPending.delete('digest');
  if (discards === dgForm.discards) {
    if (digestSaved && digestTyped() === typed) {
      state.digestDirty = false;
    }
    setSetupStatus('digest-status', failures.length === 0 ? { level: 'ok', text: `Saved ${clockNow()}` } : { level: 'error', text: `Not saved: ${failures.join(' · ')}` });
  }
  renderSetup();
}
