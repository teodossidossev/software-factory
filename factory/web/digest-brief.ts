// digest-brief.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/digest-brief.ts into dist/web/: the Digest page's two languages (its words in English and
// Bulgarian, the switch Local · English · Both, the model's {text, en} texts), the lines of the
// Brief's cards that reports.js and digest-cards.js share (a job, a colleague's landing) and Copy
// for the stand-up; the schedule is set in Settings → Morning digest (settings.js). reports.js
// holds the page itself and the Repositories tab, digest-cards.js the Brief's panels and cards and
// the footer, worklog.js the Worklog row. A classic script,
// loaded in order with defer, sharing the page's globals with the others: no import or export on
// purpose, so its top-level names stay the page's globals.
'use strict';

// ---------- The two languages ----------

// The switch: the record's language, English, or both (the default), kept in the browser.
type DgLang = 'local' | 'en' | 'both';
const DIGEST_LANG_KEY = 'sf-digest-lang';
const DG_LANGS: readonly DgLang[] = ['local', 'en', 'both'];

const dgLanguageIn = (record: DigestRecord, names: readonly string[]): boolean => names.includes(String(record.language ?? '').trim().toLowerCase());
// A Bulgarian record (bulgarian, bg or български, any case) has headings in both languages.
const dgBulgarian = (record: DigestRecord): boolean => dgLanguageIn(record, ['bulgarian', 'bg', 'български']);
// An English record (english or en, any case; or none) has no switch.
const dgEnglish = (record: DigestRecord): boolean => dgLanguageIn(record, ['english', 'en', '']);

// The page's fixed words, [English, Bulgarian].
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
  approve: ['Approve', 'Одобри'],
  openWorklog: ['Open Worklog', 'Отвори дневника'],
  next: ['Next', 'Следва'],
  working: ['Working now', 'В момента'],
  problems: ['Problems', 'Проблеми'],
  unscheduled: ['No digest is scheduled', 'Няма насрочен обзор'],
  changeTime: ['Change the time in Settings', 'Смени часа в Настройки'],
  ageToday: ['today', 'днес'],
} as const satisfies Record<string, DgWords>;
const dgLandedOn = (main: string): DgWords => [`Landed on ${main}`, `Слято в ${main}`];
// The words with a count or a time in them.
const dgPendingDays = (n: number): DgWords => (n === 1 ? ['1 day waits for your approval', '1 ден чака твоето одобрение'] : [`${n} days wait for your approval`, `${n} дни чакат твоето одобрение`]);
const dgFailedDays = (n: number): DgWords => (n === 1 ? ['1 day’s proposal failed', 'Предложението за 1 ден е неуспешно'] : [`${n} days’ proposals failed`, `Предложенията за ${n} дни са неуспешни`]);
const dgAge = (days: number): DgWords => (days <= 0 ? DG_WORDS.ageToday : days === 1 ? ['1 day', '1 ден'] : [`${days} days`, `${days} дни`]);
const dgTicketCount = (n: number): DgWords => [`${n} ${n === 1 ? 'ticket' : 'tickets'}`, `${n} ${n === 1 ? 'задача' : 'задачи'}`];
const dgMore = (n: number): DgWords => [`${n} more`, `още ${n}`];
const dgPaused = (n: number): DgWords => [`${n} paused for more than a week`, `${n} на пауза от над седмица`];
const dgMadeFrom = (commits: number, jobs: number): DgWords => [
  `Made from ${commits} ${commits === 1 ? 'commit' : 'commits'} and ${jobs} ${jobs === 1 ? 'job' : 'jobs'}`,
  `Съставен от ${commits} ${commits === 1 ? 'комит' : 'комита'} и ${jobs} ${jobs === 1 ? 'изпълнение' : 'изпълнения'}`,
];
const dgDoneBy = (time: string): DgWords => [`Done by ${time}`, `Готово до ${time}`];
// A local day's weekday, "Since <weekday>" (or "since", in a sentence), and a yearless local date:
// "Monday 14 December", "понеделник, 14 декември".
const dgWeekday = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
const dgSince = (date: Date, lower = false): DgWords => [`${lower ? 'since' : 'Since'} ${dgWeekday(date, 'en-GB')}`, `${lower ? 'от' : 'От'} ${dgWeekday(date, 'bg')}`];
const dgDate = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
// HH:MM of a time, local.
const dgClock = (date: Date): string => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
const dgNextDigest = (slot: Date, weekdays: boolean): DgWords => [
  `Next digest: ${dgDate(slot, 'en-GB')} at ${dgClock(slot)}${weekdays ? ' (weekdays)' : ''}`,
  `Следващ обзор: ${dgDate(slot, 'bg')} в ${dgClock(slot)}${weekdays ? ' (в делнични дни)' : ''}`,
];

// The words of a job's state in Waits on you and Working now, [English, Bulgarian].
const DG_STATE_WORDS: Readonly<Partial<Record<JobState, DgWords>>> = {
  awaiting_review: ['In review', 'В преглед'],
  preparing_mr: ['Writing the MR text', 'Пише текста на MR'],
  needs_human: ['Waits for you', 'Чака теб'],
  ready_for_human_review: ['Ready for your review', 'Готово за твоя преглед'],
  handed_over: ['In your checkout', 'В твоето копие'],
  paused: ['Paused', 'На пауза'],
  waiting_limit: ['Waits for the usage limit', 'Чака лимита'],
};
function dgStateWords(row: DigestInProgress): DgWords {
  if (row.state === 'starting' || row.state === 'working') {
    return [`Working, iteration ${row.iteration}`, `Работи, итерация ${row.iteration}`];
  }
  return DG_STATE_WORDS[row.state] ?? [String(row.state), String(row.state)];
}

// The switch's choice for the record: an English record shows its texts as they are.
function dgLang(record: DigestRecord): DgLang {
  if (dgEnglish(record)) {
    return 'local';
  }
  const stored = store.get(DIGEST_LANG_KEY);
  return DG_LANGS.find((lang) => lang === stored) ?? 'both';
}

// A heading as shown: for a Bulgarian record "<Bulgarian> · <English>" in Both, one of them
// otherwise; in English for any other language (the page has no dictionary for it).
function dgHead(record: DigestRecord, pair: DgWords, lang: DgLang): string {
  if (!dgBulgarian(record)) {
    return pair[0];
  }
  return lang === 'both' ? `${pair[1]} · ${pair[0]}` : lang === 'en' ? pair[0] : pair[1];
}

// Words as the page shows them for the record (dgHead with the switch's choice), in English
// without a record.
const dgSay = (record: DigestRecord | null, pair: DgWords): string => (record === null ? pair[0] : dgHead(record, pair, dgLang(record)));

// A daily card's first heading: "Yesterday" when the daily's span starts the day before the
// digest (local dates) or is unknown, else "Since <weekday>" (its window starts earlier).
function dgYesterdayWords(record: DigestRecord): DgWords {
  const from = new Date(record.daily_days?.yesterday?.from ?? Number.NaN);
  const start = new Date(record.started_at);
  const before = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1);
  if (Number.isNaN(from.getTime() - start.getTime()) || from.toDateString() === before.toDateString()) {
    return DG_WORDS.yesterday;
  }
  return dgSince(from);
}

// A model text as {text, en}: a plain string of an older record has no en.
function dgPair(value: DigestText | null | undefined): { text: string; en: string | null } {
  if (typeof value === 'string') {
    return { text: value, en: null };
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return { text: '', en: null };
  }
  return { text: typeof value.text === 'string' ? value.text : '', en: typeof value.en === 'string' ? value.en : null };
}

// The text one language shows: local the text, English the en (the text of an old string).
function dgIn(value: DigestText | null | undefined, lang: 'local' | 'en'): string {
  const pair = dgPair(value);
  return lang === 'en' ? pair.en ?? pair.text : pair.text;
}

// A model text as the switch shows it: Local the text, English the en, Both the text and the en in a
// muted line below it when it differs.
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

// The switch in the page header's tools: "<language> · English · Both", for a record not in
// English; the language is "Bulgarian" for each name of Bulgarian, else as stored.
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

// ---------- The Brief's lines ----------

// A line of a card: a job in progress, or a colleague's landed commit.
type DgEntry =
  | { kind: 'job'; row: DigestInProgress }
  | { kind: 'landed'; entry: DigestLanded; problem: DigestText | undefined };

const dgFilled = (value: DigestText | undefined): boolean => dgPair(value).text.trim() !== '' || (dgPair(value).en ?? '').trim() !== '';

// A daily's themed item ({topic, text, tickets}); an older record's yesterday holds texts instead.
const dgIsItem = (value: unknown): value is DigestItem => value !== null && typeof value === 'object' && 'topic' in value && 'text' in value && Array.isArray((value as { tickets?: unknown }).tickets);

// The model's problem of a landed entry (its sha, or a prefix of its full sha), else undefined.
function dgProblem(repo: DigestRepo | null | undefined, entry: DigestLanded): DigestText | undefined {
  return repo?.merged?.find((merged) => merged.sha === entry.sha || entry.full_sha?.startsWith(merged.sha))?.problem;
}

// "HH:MM" of a time on the digest's day, else its date.
function dgWhen(ts: string, record: DigestRecord): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toDateString() === new Date(record.started_at).toDateString() ? localTime(ts).slice(11, 16) : localTime(ts).slice(0, 10);
}

// One line of a card: a job (its ticket, title, state words and when it got there), or a
// colleague's landing (its ticket chip, the model's problem else the subject, author · time).
function dgLine(record: DigestRecord, entry: DgEntry, lang: DgLang): HTMLElement {
  const item = el('li', `dg-line dg-${entry.kind}`);
  if (entry.kind === 'job') {
    const { row } = entry;
    item.append(el('b', 'dg-key', row.ticket), el('span', 'dg-tx', row.title), el('span', 'muted fs12 dg-state', dgHead(record, dgStateWords(row), lang)));
    if (row.state === 'needs_human' && row.stop_code !== null) {
      item.append(el('span', 'mono dg-code', row.stop_code));
    }
    item.append(el('span', 'muted fs12 dg-at', dgWhen(row.since, record)));
    return item;
  }
  if (entry.kind === 'landed') {
    if (entry.entry.ticket) {
      item.append(el('span', 'chipx', entry.entry.ticket));
    }
    // The author and the time stay on the item's line, before the English line of Both.
    const [text, ...english] = entry.problem === undefined ? [el('span', 'dg-tx', entry.entry.subject)] : dgText(entry.problem, lang, 'dg-tx');
    item.append(text!, el('span', 'muted fs12 dg-at', `${entry.entry.author} · ${dgWhen(entry.entry.date, record)}`), ...english);
  }
  return item;
}

// ---------- Copy for the stand-up ----------

// An item as Copy writes it in one language: a themed item "<topic>: <text>", its keys in
// parentheses after the topic (up to three, else "<N> tickets"); an older record's text as it is.
function dgCopyItem(record: DigestRecord, value: DigestItem | DigestText, lang: 'local' | 'en'): string {
  if (!dgIsItem(value)) {
    return dgIn(value, lang);
  }
  const keys = value.tickets;
  const named = keys.length === 0 ? '' : ` (${keys.length <= 3 ? keys.join(', ') : dgHead(record, dgTicketCount(keys.length), lang)})`;
  return `${dgIn(value.topic, lang)}${named}: ${dgIn(value.text, lang)}`;
}

// What Copy for the stand-up puts on the clipboard for a daily: Yesterday (or Since <weekday>),
// Today (what is done first, "done: ", then next and plan) and Problems, each "Heading:" and its
// "- " lines, in the language the switch shows; in Both the local block, an empty line, then the
// English block (the local one alone for an older record whose plain strings have no English).
function dgCopyText(record: DigestRecord, daily: DigestDaily, lang: DgLang): string {
  const done = daily.today_done ?? [];
  const parts: ReadonlyArray<readonly [DgWords, ReadonlyArray<{ value: DigestItem | DigestText; done: boolean }>]> = [
    [dgYesterdayWords(record), (daily.yesterday ?? []).map((value) => ({ value, done: false }))],
    [DG_WORDS.today, [...done.map((value) => ({ value, done: true })), ...[...(daily.next ?? []), ...(daily.plan ?? [])].map((value) => ({ value, done: false }))]],
    [DG_WORDS.problems, (daily.problems ?? []).map((value) => ({ value, done: false }))],
  ];
  const texts = parts.flatMap(([, entries]) => entries.map((entry) => entry.value));
  const english = texts.length === 0 || texts.some((value) => dgIsItem(value) || dgPair(value).en !== null);
  const blocks: ReadonlyArray<'local' | 'en'> = lang !== 'both' ? [lang] : english ? ['local', 'en'] : ['local'];
  return blocks.map((block) => parts.flatMap(([title, entries]) => (entries.length === 0 ? [] : [
    `${dgHead(record, title, block)}:`, ...entries.map((entry) => `- ${entry.done ? 'done: ' : ''}${dgCopyItem(record, entry.value, block)}`),
  ])).join('\n')).join('\n\n');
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

// ---------- Settings → Morning digest (settings.js shows it) ----------

// The times typed in a field: split at commas, trimmed, the empty parts dropped.
const digestTimesOf = (text: string): string[] => text.split(',').map((part) => part.trim()).filter((part) => part !== '');

// The values typed in What it follows, per workspace (its App, its main branch, My daily), kept
// until saved.
type FollowDraft = { app?: string; track?: boolean; my_work?: boolean };
const dgFollows = new Map<string, FollowDraft>();

// The times, weekdays and language as stored, unless values are typed and not saved.
function renderDigestSettings(): void {
  const settings = state.wsSettings.digest;
  if (settings === null || state.digestDirty || state.setupPending.has('digest')) {
    return;
  }
  byIdAs('digest-at', 'input').value = Array.isArray(settings.times) ? settings.times.join(', ') : '';
  byIdAs('digest-weekdays', 'input').checked = settings.weekdays_only === true;
  byIdAs('digest-language', 'input').value = settings.language;
}

// A workspace's App (empty: its own), Its main branch and My daily as stored.
const storedFollow = (row: WorkspaceRow): { app: string; track: boolean; my_work: boolean } =>
  ({ app: row.app === row.name ? '' : (row.app ?? ''), track: row.digest?.track === true, my_work: row.digest?.my_work === true });

// The same, the typed values over the stored ones.
const followOf = (row: WorkspaceRow): { app: string; track: boolean; my_work: boolean } => ({ ...storedFollow(row), ...dgFollows.get(row.name) });

// What it follows: a row per workspace, its App and its two switches.
function renderFollows(): void {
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
      // The switch's name beside it, shown where the column headings are not (narrow screens).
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

function setFollow(name: string, value: FollowDraft): void {
  dgFollows.set(name, { ...dgFollows.get(name), ...value });
}

// The times typed: 1 to 4 different HH:MM, else null.
function digestTimes(text: string): string[] | null {
  const times = digestTimesOf(text);
  return times.length >= 1 && times.length <= 4 && times.every((time) => /^\d\d:\d\d$/.test(time)) && new Set(times).size === times.length ? times : null;
}

// The times, Weekdays only and language as typed, to tell edits made during a Save.
const digestTyped = (): string => JSON.stringify([byIdAs('digest-at', 'input').value, byIdAs('digest-weekdays', 'input').checked === true, byIdAs('digest-language', 'input').value]);

// A workspace's follow values, App trimmed, as compared with the stored ones.
const sameFollow = (left: { app: string; track: boolean; my_work: boolean }, right: { app: string; track: boolean; my_work: boolean }): boolean =>
  left.app.trim() === right.app.trim() && left.track === right.track && left.my_work === right.my_work;

// One Save for the section: the times, Weekdays only and the language (api/digest-settings, the
// keys changed only), then each workspace whose App or switches changed (its Edit with only App
// and the switches, so the workspace's other fields stay as stored, also when its Edit saved them
// meanwhile). The fields stay editable: what was saved shows as stored, what was typed during the
// Save stays typed for the next one, and what failed stays typed, with the reason.
async function submitDigestSettings(): Promise<void> {
  const settings = state.wsSettings.digest;
  if (settings === null || state.setupPending.has('digest')) {
    return;
  }
  const typed = digestTyped();
  const times = digestTimes(byIdAs('digest-at', 'input').value);
  const language = byIdAs('digest-language', 'input').value.trim();
  if (times === null || language === '') {
    setSetupStatus('digest-status', { level: 'error', text: times === null ? 'Times: 1 to 4 different times as HH:MM, separated by commas.' : 'The language is needed.' });
    return;
  }
  const weekdays = byIdAs('digest-weekdays', 'input').checked === true;
  const digestBody = {
    ...(times.join(',') !== (settings.times ?? []).join(',') ? { times } : {}),
    ...(weekdays !== (settings.weekdays_only === true) ? { weekdays_only: weekdays } : {}),
    ...(language !== settings.language ? { language } : {}),
  };
  const edits = (state.workspaces ?? []).flatMap((row) => {
    const values = { ...followOf(row), app: followOf(row).app.trim() };
    const stored = storedFollow(row);
    const body = {
      ...(values.app !== stored.app ? { app: values.app } : {}),
      ...(values.track !== stored.track || values.my_work !== stored.my_work ? { digest: { track: values.track, my_work: values.my_work } } : {}),
    };
    return Object.keys(body).length > 0 ? [{ row, body }] : [];
  });
  if (Object.keys(digestBody).length === 0 && edits.length === 0) {
    state.digestDirty = false;
    dgFollows.clear();
    setSetupStatus('digest-status', { level: 'info', text: 'Nothing changed.' });
    renderSetup();
    return;
  }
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
      }
    } catch (error) {
      digestSaved = false;
      failures.push(failed('Times, weekdays and language', error));
    }
  }
  for (const { row, body } of edits) {
    try {
      replaceRow(await post(`api/workspaces/${encodeURIComponent(row.name)}/edit`, body));
      // The draft goes once it is what is stored; one changed during the Save stays.
      const saved = currentRow(row.name);
      if (saved === undefined || sameFollow(followOf(saved), storedFollow(saved))) {
        dgFollows.delete(row.name);
      }
    } catch (error) {
      failures.push(failed(row.name, error));
    }
  }
  // The times, weekdays and language show as stored again unless typed during the Save.
  if (digestSaved && digestTyped() === typed) {
    state.digestDirty = false;
  }
  state.setupPending.delete('digest');
  setSetupStatus('digest-status', failures.length === 0 ? { level: 'ok', text: `Saved ${clockNow()}` } : { level: 'error', text: `Not saved: ${failures.join(' · ')}` });
  renderSetup();
}
