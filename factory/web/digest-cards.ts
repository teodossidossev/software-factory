// digest-cards.js, a dashboard script after digest-brief.js (DASHBOARD_SCRIPTS in src/dashboard.ts),
// built from web/digest-cards.ts into dist/web/: the Digest page's Brief (Waits on you, a card per
// daily with Copy for the stand-up, the cards of the apps with only jobs working, the folds, Merged
// by colleagues), the Worklog row alone where the Brief is not shown, and the footer with the next
// digest's time. Its words and lines come from digest-brief.js, the Worklog row from worklog.js;
// reports.js draws the page. Every value goes in through textContent. A classic script, loaded in
// order with defer, sharing the page's globals with the others: no import or export on purpose,
// so its top-level names stay the page's globals.
'use strict';

const DG_DAY_MS = 86_400_000;
// The jobs that wait on the user: in Waits on you; the others are Working now on their app's card.
const DG_WAITING: readonly JobState[] = ['needs_human', 'ready_for_human_review', 'handed_over'];
// An age from this many days on is bold amber.
const DG_OLD_DAYS = 4;
// A pause older than this many days at the digest's start is folded.
const DG_PAUSE_FOLD_DAYS = 7;
// Colleagues' landings shown per repository before "<N> more".
const DG_LANDINGS_SHOWN = 3;

// The schedule as the latest workspaces event of the stream gave it (main.js): the digest's settings
// and the workspaces with their digest flags, kept together; null before the first event. A lost
// stream keeps it.
const dgSchedule: { value: { settings: unknown; workspaces: unknown } | null } = { value: null };
function dgScheduleFrom(data: WorkspacesPayload): void {
  dgSchedule.value = { settings: data.digest, workspaces: data.workspaces };
}

// The themed items whose keys are shown (their "<N> tickets" opened), by record, app, part and index.
const dgKeysOpen = new Set<string>();
// The folds the user opened (dgFold), by record, fold and app or repository: every redraw of the
// page (a ticket list opened, a workspaces event, a Worklog refresh, a tab or language switch)
// opens them again.
const dgFoldsOpen = new Set<string>();

// ---------- Waits on you ----------

// The rows of Waits on you: the Worklog row, the jobs waiting on the user (needs_human, then
// ready_for_human_review, then handed_over, each in the record's order; their age at the digest's
// start), then the effects on my work and the tickets across the app that mean something for me,
// as risks without an age.
function dgWaitRows(record: DigestRecord, lang: DgLang): HTMLElement[] {
  const rows: HTMLElement[] = [];
  const worklog = worklogDigestLine(record);
  if (worklog !== null) {
    rows.push(worklog);
  }
  const start = Date.parse(record.started_at);
  const waiting = (record.in_progress ?? []).filter((row) => DG_WAITING.includes(row.state)).sort((a, b) => DG_WAITING.indexOf(a.state) - DG_WAITING.indexOf(b.state));
  for (const job of waiting) {
    const row = el('li', 'dg-wait');
    row.dataset.ticket = job.ticket;
    const side = el('span', 'dg-wside');
    side.append(el('span', 'dg-wstate', dgHead(record, dgStateWords(job), lang)));
    const days = Math.floor((start - Date.parse(job.since)) / DG_DAY_MS);
    if (Number.isFinite(days)) {
      side.append(el('span', days >= DG_OLD_DAYS ? 'dg-wage dg-old' : 'dg-wage', dgHead(record, dgAge(days), lang)));
    }
    row.append(el('b', 'dg-wkey', job.ticket), el('span', 'dg-wtx', job.title), side);
    rows.push(row);
  }
  const risk = (ticket: string | null, value: DigestText): HTMLElement => {
    const row = el('li', 'dg-wait dg-risk');
    if (ticket !== null) {
      row.append(el('b', 'dg-wkey', ticket));
    }
    const text = el('span', 'dg-wtx');
    text.append(...dgText(value, lang));
    const side = el('span', 'dg-wside');
    side.append(el('span', 'dg-wstate', dgHead(record, DG_WORDS.risk, lang)));
    row.append(text, side);
    return row;
  };
  for (const repo of record.output?.repos ?? []) {
    rows.push(...(repo.impact_on_me ?? []).filter(dgFilled).map((value) => risk(null, value)));
  }
  rows.push(...(record.output?.cross_repo ?? []).filter((row) => dgFilled(row.for_me)).map((row) => risk(row.ticket, row.for_me)));
  return rows;
}

// The green panel at the top of the Brief: "Waits on you" with its count of rows, or "Nothing
// waits on you".
function dgWaitsPanel(record: DigestRecord, lang: DgLang): HTMLElement {
  const rows = dgWaitRows(record, lang);
  const panel = el('section', 'card2 dg-waits');
  const title = el('h3', 'dg-waits-title', dgHead(record, rows.length === 0 ? DG_WORDS.nothing : DG_WORDS.waits, lang));
  if (rows.length > 0) {
    title.append(el('span', 'dg-count', String(rows.length)));
  }
  panel.append(title);
  if (rows.length > 0) {
    const list = el('ul', 'dg-wlist');
    list.append(...rows);
    panel.append(list);
  }
  return panel;
}

// The Worklog row alone, where the Brief's panel is not shown (no digest yet, while loading, a read
// that failed, the Repositories tab); none when it has nothing to say.
function dgWorklogBar(record: DigestRecord | null): HTMLElement[] {
  const row = worklogDigestLine(record);
  if (row === null) {
    return [];
  }
  const panel = el('section', 'card2 dg-waits dg-solo');
  const list = el('ul', 'dg-wlist');
  list.append(row);
  panel.append(list);
  return [panel];
}

// ---------- The cards ----------

// A themed item as the card shows it: "<topic>: <text>", "<key>, <topic>: <text>" with one key;
// with more, "<N> tickets" opens the keys. In Both the English below. An older record's text as it is.
function dgItemLine(record: DigestRecord, value: DigestItem | DigestText, lang: DgLang, id: string, done: boolean): HTMLElement {
  const item = el('li', done ? 'dg-item dg-done' : 'dg-item');
  if (!dgIsItem(value)) {
    item.append(...dgText(value, lang, 'dg-tx'));
    return item;
  }
  const keys = value.tickets;
  const line = (which: 'local' | 'en', className: string): HTMLElement => {
    const node = el(which === 'en' && lang === 'both' ? 'div' : 'span', className);
    node.append(el('b', 'dg-topic', `${keys.length === 1 ? `${keys[0]}, ` : ''}${dgIn(value.topic, which)}`), document.createTextNode(`: ${dgIn(value.text, which)}`));
    return node;
  };
  item.append(line(lang === 'en' ? 'en' : 'local', 'dg-tx'));
  if (keys.length > 1) {
    const open = dgKeysOpen.has(id);
    const toggle = button('dg-keys-btn', dgHead(record, dgTicketCount(keys.length), lang), { dgkeys: id });
    toggle.setAttribute('aria-expanded', String(open));
    toggle.addEventListener('click', () => {
      if (!dgKeysOpen.delete(id)) {
        dgKeysOpen.add(id);
      }
      renderDigest();
      [...byId('digest').querySelectorAll<HTMLElement>('[data-dgkeys]')].find((node) => node.dataset.dgkeys === id)?.focus();
    });
    item.append(toggle);
    if (open) {
      item.append(el('div', 'dg-keys mono fs12', keys.join(', ')));
    }
  }
  if (lang === 'both' && (dgIn(value.topic, 'en') !== dgIn(value.topic, 'local') || dgIn(value.text, 'en') !== dgIn(value.text, 'local'))) {
    item.append(line('en', 'dg-en muted fs12'));
  }
  return item;
}

function dgItems(record: DigestRecord, values: ReadonlyArray<DigestItem | DigestText>, lang: DgLang, id: string, done = false, className = 'dg-items'): HTMLElement {
  const list = el('ul', className);
  list.append(...values.map((value, index) => dgItemLine(record, value, lang, `${id} ${index}`, done)));
  return list;
}

function dgPart(title: string, className = ''): HTMLElement {
  const part = el('section', className === '' ? 'dg-part' : `dg-part ${className}`);
  part.append(el('h4', '', title));
  return part;
}

// A fold: its summary and what it holds; closed unless the user left it open (dgFoldsOpen, by id).
function dgFold(id: string, summary: string, ...content: Node[]): HTMLElement {
  const fold = el('details', 'dg-fold');
  fold.open = dgFoldsOpen.has(id);
  fold.addEventListener('toggle', () => {
    if (fold.open) {
      dgFoldsOpen.add(id);
    } else {
      dgFoldsOpen.delete(id);
    }
  });
  fold.append(el('summary', '', summary), ...content);
  return fold;
}

// A fold's id: the record, which fold, and the app or repository it is in.
function dgFoldId(record: DigestRecord, fold: 'paused' | 'source' | 'more' | 'earlier', name: string): string {
  return JSON.stringify([record.id, fold, name]);
}

// A card of an app: with a daily, its name and Copy for the stand-up, Yesterday (or Since
// <weekday>), Today (what is done under "Done by <made at>", then next and plan under "Next"; without
// done items no subheadings) and Problems; then the app's jobs working now, the pauses of more than
// a week folded; last the fold of what the daily was made from (its commits listed).
function dgCard(record: DigestRecord, app: string, daily: DigestDaily | null, jobs: readonly DigestInProgress[], lang: DgLang): HTMLElement {
  const card = el('article', 'card2 dg-card');
  card.dataset.app = app;
  const head = el('div', 'dg-card-head');
  head.append(el('h3', 'dg-name', app));
  const id = `${record.id} ${app}`;
  if (daily !== null) {
    const copy = button('btn dg-copy', 'Copy for the stand-up', { dg: 'copy' });
    copy.addEventListener('click', () => void copyDaily(app, dgCopyText(record, daily, lang)));
    head.append(copy);
    const copied = dg.copied.get(app);
    if (copied !== undefined) {
      head.append(el('span', copied.ok ? 'muted fs12' : 'err-text fs12', copied.text));
    }
  }
  card.append(head);
  if (daily !== null) {
    if ((daily.yesterday ?? []).length > 0) {
      const part = dgPart(dgHead(record, dgYesterdayWords(record), lang), 'dg-yesterday');
      part.append(dgItems(record, daily.yesterday, lang, `${id} yesterday`));
      card.append(part);
    }
    const done = daily.today_done ?? [];
    const ahead = [...(daily.next ?? []), ...(daily.plan ?? [])];
    if (done.length > 0 || ahead.length > 0) {
      const part = dgPart(dgHead(record, DG_WORDS.today, lang), 'dg-today');
      if (done.length > 0) {
        part.append(el('h5', '', dgHead(record, dgDoneBy(dgClock(new Date(record.ended_at))), lang)), dgItems(record, done, lang, `${id} today_done`, true, 'dg-items dg-checked'));
        if (ahead.length > 0) {
          part.append(el('h5', '', dgHead(record, DG_WORDS.next, lang)));
        }
      }
      if (ahead.length > 0) {
        part.append(dgItems(record, ahead, lang, `${id} next`));
      }
      card.append(part);
    }
    if ((daily.problems ?? []).length > 0) {
      const part = dgPart(dgHead(record, DG_WORDS.problems, lang), 'dg-problems');
      part.append(dgItems(record, daily.problems, lang, `${id} problems`));
      card.append(part);
    }
  }
  if (jobs.length > 0) {
    const start = Date.parse(record.started_at);
    const old = (row: DigestInProgress): boolean => row.state === 'paused' && start - Date.parse(row.since) > DG_PAUSE_FOLD_DAYS * DG_DAY_MS;
    const part = dgPart(dgHead(record, DG_WORDS.working, lang), 'dg-working');
    const lines = (rows: readonly DigestInProgress[]): HTMLElement => {
      const list = el('ul', 'dg-lines');
      list.append(...rows.map((row) => dgLine(record, { kind: 'job', row }, lang)));
      return list;
    };
    const recent = jobs.filter((row) => !old(row));
    const paused = jobs.filter(old);
    if (recent.length > 0) {
      part.append(lines(recent));
    }
    if (paused.length > 0) {
      part.append(dgFold(dgFoldId(record, 'paused', app), dgHead(record, dgPaused(paused.length), lang), lines(paused)));
    }
    card.append(part);
  }
  const source = (record.daily_sources ?? []).find((entry) => entry.app === app);
  if (source !== undefined) {
    const list = el('ul', 'dg-commits');
    list.append(...source.commits.map((commit) => {
      const item = el('li', 'fs12');
      item.append(el('span', 'mono', commit.sha), document.createTextNode(` ${commit.subject} `), el('span', 'muted', `${commit.workspace} · ${commit.ref} · ${dgTime(commit.date).slice(5)}`));
      return item;
    }));
    card.append(dgFold(dgFoldId(record, 'source', app), dgHead(record, dgMadeFrom(source.commits.length, (source.jobs ?? []).length), lang), list));
  }
  return card;
}

// The cards: one per daily in the record's order, then one per other app with jobs working now (in
// the order of its first job), without Copy. null when there is none.
function dgCards(record: DigestRecord, lang: DgLang): HTMLElement | null {
  const working = (record.in_progress ?? []).filter((row) => !DG_WAITING.includes(row.state));
  const dailies = record.output?.dailies ?? [];
  const cards = dailies.map((daily) => dgCard(record, daily.app, daily, working.filter((row) => row.app === daily.app), lang));
  const others: string[] = [];
  for (const row of working) {
    if (!dailies.some((daily) => daily.app === row.app) && !others.includes(row.app)) {
      others.push(row.app);
    }
  }
  cards.push(...others.map((app) => dgCard(record, app, null, working.filter((row) => row.app === app), lang)));
  if (cards.length === 0) {
    return null;
  }
  const grid = el('div', 'dg-cards');
  grid.append(...cards);
  return grid;
}

// Merged by colleagues: per followed repository with landings of others, its name and headline,
// the newest three, the rest in a closed "<N> more". null when no repository has one.
function dgColleagues(record: DigestRecord, lang: DgLang): HTMLElement | null {
  const groups = record.workspaces.filter((workspace) => workspace.track && workspace.git !== null && workspace.git !== undefined).map((workspace) => ({
    workspace, repo: record.output?.repos?.find((entry) => entry.name === workspace.name),
    landed: workspace.git!.landed.filter((entry) => !entry.mine).sort((a, b) => Date.parse(b.date) - Date.parse(a.date)),
  })).filter((group) => group.landed.length > 0);
  if (groups.length === 0) {
    return null;
  }
  const card = el('section', 'card2 dg-colleagues');
  card.append(el('h3', '', dgHead(record, DG_WORDS.merged, lang)));
  for (const { workspace, repo, landed } of groups) {
    const box = el('div', 'dg-repo-group');
    box.dataset.ws = workspace.name;
    box.append(el('h4', 'dg-name', workspace.name));
    if (repo?.headline !== undefined && dgFilled(repo.headline)) {
      const headline = el('div', 'dg-headline');
      headline.append(...dgText(repo.headline, lang));
      box.append(headline);
    }
    const lines = (entries: readonly DigestLanded[]): HTMLElement => {
      const list = el('ul', 'dg-lines');
      list.append(...entries.map((entry) => dgLine(record, { kind: 'landed', entry, problem: dgProblem(repo, entry) }, lang)));
      return list;
    };
    box.append(lines(landed.slice(0, DG_LANDINGS_SHOWN)));
    if (landed.length > DG_LANDINGS_SHOWN) {
      box.append(dgFold(dgFoldId(record, 'more', workspace.name), dgHead(record, dgMore(landed.length - DG_LANDINGS_SHOWN), lang), lines(landed.slice(DG_LANDINGS_SHOWN))));
    }
    card.append(box);
  }
  return card;
}

// The Brief tab below Waits on you (reports.js puts it first): the cards in two columns (from
// 1000 px), Merged by colleagues; with neither a card nor a colleague's landing, what is missing and
// where to turn it on.
function dgBriefTab(record: DigestRecord): HTMLElement[] {
  const lang = dgLang(record);
  const brief = el('div', 'dg-brief');
  const cards = dgCards(record, lang);
  const colleagues = dgColleagues(record, lang);
  if (cards !== null) {
    brief.append(cards);
  }
  if (colleagues !== null) {
    brief.append(colleagues);
  }
  if (cards === null && colleagues === null) {
    const empty = el('div', 'card2 dg-empty');
    const link = el('a', 'linkish', 'Settings → Morning digest');
    link.href = '#settings/digest';
    const words = el('p', 'fs13');
    words.append('No daily in this digest: no workspace has My daily on (', link, '), or you have no commits, jobs or open branches there in the two days.');
    empty.append(words);
    brief.append(empty);
  }
  return [brief];
}

// ---------- The footer ----------

// "Next digest: <date> at <time>", "(weekdays)" with Weekdays only: the earliest of the times
// after now (local), on a weekday with Weekdays only; "No digest is scheduled" without a time or a
// workspace that follows (track or my_work); null when the schedule is not known or not readable.
function dgNextWords(now: Date): DgWords | null {
  const value = dgSchedule.value;
  const settings = value?.settings;
  if (value === null || !isRecord(settings) || !Array.isArray(value.workspaces) || !Array.isArray(settings.times) || typeof settings.weekdays_only !== 'boolean'
    || !settings.times.every((time) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    return null;
  }
  const times = settings.times as string[];
  const followed = value.workspaces.some((row) => isRecord(row) && isRecord(row.digest) && (row.digest.track === true || row.digest.my_work === true));
  if (times.length === 0 || !followed) {
    return DG_WORDS.unscheduled;
  }
  const weekdays = settings.weekdays_only;
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    if (weekdays && (day.getDay() === 0 || day.getDay() === 6)) {
      continue;
    }
    const slots = times.map((time) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(time.slice(0, 2)), Number(time.slice(3, 5))))
      .filter((slot) => slot.getTime() > now.getTime()).sort((a, b) => a.getTime() - b.getTime());
    if (slots[0] !== undefined) {
      return dgNextDigest(slots[0], weekdays);
    }
  }
  return null;
}

// The footer: when the next digest comes, and the link to its time in Settings; in the record's
// language as the switch shows it, English without a record.
function dgFooter(record: DigestRecord | null): HTMLElement {
  const foot = el('p', 'dg-foot muted fs13');
  const words = dgNextWords(new Date());
  if (words !== null) {
    foot.append(`${dgSay(record, words)}. `);
  }
  const link = el('a', 'linkish', dgSay(record, DG_WORDS.changeTime));
  link.href = '#settings/digest';
  link.dataset.dg = 'settings-time';
  foot.append(link);
  return foot;
}
