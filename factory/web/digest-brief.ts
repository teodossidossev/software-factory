// digest-brief.js, the Digest's language switch, shared Brief text and clipboard copy, and Morning digest settings.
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
const dgWeekday = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(date);
const dgSince = (date: Date, lower = false): DgWords => [`${lower ? 'since' : 'Since'} ${dgWeekday(date, 'en-GB')}`, `${lower ? 'от' : 'От'} ${dgWeekday(date, 'bg')}`];
const dgDate = (date: Date, locale: 'en-GB' | 'bg'): string => new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
const dgClock = (date: Date): string => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
const dgNextDigest = (slot: Date, weekdays: boolean): DgWords => [
  `Next digest: ${dgDate(slot, 'en-GB')} at ${dgClock(slot)}${weekdays ? ' (weekdays)' : ''}`,
  `Следващ обзор: ${dgDate(slot, 'bg')} в ${dgClock(slot)}${weekdays ? ' (в делнични дни)' : ''}`,
];

const DG_STATE_WORDS: Readonly<Partial<Record<JobState, DgWords>>> = {
  running_step: ['Running a workflow step', 'Изпълнява стъпка от процеса'],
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

type DgEntry =
  | { kind: 'job'; row: DigestInProgress }
  | { kind: 'landed'; entry: DigestLanded; problem: DigestText | undefined };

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
    // Keep the author and time with the primary line before the translation.
    const [text, ...english] = entry.problem === undefined ? [el('span', 'dg-tx', entry.entry.subject)] : dgText(entry.problem, lang, 'dg-tx');
    item.append(text!, el('span', 'muted fs12 dg-at', `${entry.entry.author} · ${dgWhen(entry.entry.date, record)}`), ...english);
  }
  return item;
}

function dgCopyItem(record: DigestRecord, value: DigestItem | DigestText, lang: 'local' | 'en'): string {
  if (!dgIsItem(value)) {
    return dgIn(value, lang);
  }
  const keys = value.tickets;
  const named = keys.length === 0 ? '' : ` (${keys.length <= 3 ? keys.join(', ') : dgHead(record, dgTicketCount(keys.length), lang)})`;
  return `${dgIn(value.topic, lang)}${named}: ${dgIn(value.text, lang)}`;
}

// In Both, a daily with only plain, untranslated text needs just one block.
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

const digestTimesOf = (text: string): string[] => text.split(',').map((part) => part.trim()).filter((part) => part !== '');

// Keep each workspace draft across redraws until its changes are saved.
type FollowDraft = { app?: string; track?: boolean; my_work?: boolean };
const dgFollows = new Map<string, FollowDraft>();

// Keep the draft visible during a save and while it has unsaved edits.
function renderDigestSettings(): void {
  const settings = state.wsSettings.digest;
  if (settings === null || state.digestDirty || state.setupPending.has('digest')) {
    return;
  }
  byIdAs('digest-at', 'input').value = Array.isArray(settings.times) ? settings.times.join(', ') : '';
  byIdAs('digest-weekdays', 'input').checked = settings.weekdays_only === true;
  byIdAs('digest-language', 'input').value = settings.language;
}

// An empty App field means the workspace is its own app.
const storedFollow = (row: WorkspaceRow): { app: string; track: boolean; my_work: boolean } =>
  ({ app: row.app === row.name ? '' : (row.app ?? ''), track: row.digest?.track === true, my_work: row.digest?.my_work === true });

const followOf = (row: WorkspaceRow): { app: string; track: boolean; my_work: boolean } => ({ ...storedFollow(row), ...dgFollows.get(row.name) });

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

function setFollow(name: string, value: FollowDraft): void {
  dgFollows.set(name, { ...dgFollows.get(name), ...value });
}

// The browser checks the shape of the times. The server checks their ranges.
function digestTimes(text: string): string[] | null {
  const times = digestTimesOf(text);
  return times.length >= 1 && times.length <= 4 && times.every((time) => /^\d\d:\d\d$/.test(time)) && new Set(times).size === times.length ? times : null;
}

// Snapshot the inputs so edits made during Save survive it.
const digestTyped = (): string => JSON.stringify([byIdAs('digest-at', 'input').value, byIdAs('digest-weekdays', 'input').checked === true, byIdAs('digest-language', 'input').value]);

const sameFollow = (left: { app: string; track: boolean; my_work: boolean }, right: { app: string; track: boolean; my_work: boolean }): boolean =>
  left.app.trim() === right.app.trim() && left.track === right.track && left.my_work === right.my_work;

// Send only changed fields so concurrent edits to other workspace fields survive.
// Keep failed saves and edits made during Save in the draft.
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
      // Clear the draft if the row is missing or its current draft matches the saved row.
      const saved = currentRow(row.name);
      if (saved === undefined || sameFollow(followOf(saved), storedFollow(saved))) {
        dgFollows.delete(row.name);
      }
    } catch (error) {
      failures.push(failed(row.name, error));
    }
  }
  if (digestSaved && digestTyped() === typed) {
    state.digestDirty = false;
  }
  state.setupPending.delete('digest');
  setSetupStatus('digest-status', failures.length === 0 ? { level: 'ok', text: `Saved ${clockNow()}` } : { level: 'error', text: `Not saved: ${failures.join(' · ')}` });
  renderSetup();
}
