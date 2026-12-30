// digest-cards.js, the Digest's Brief panels, repositories, standalone Worklog row, and schedule footer.
// Render digest text as text nodes so model output cannot become HTML.
'use strict';

const DG_DAY_MS = 86_400_000;
const DG_WAITING: readonly JobState[] = ['needs_human', 'ready_for_human_review', 'handed_over'];
const DG_OLD_DAYS = 4;
const DG_PAUSE_FOLD_DAYS = 7;
const DG_LANDINGS_SHOWN = 3;

// Keep the settings and follow flags from the same stream event.
// Null means no schedule has arrived. Reconnecting keeps the last snapshot.
const dgSchedule: { value: { settings: unknown; workspaces: unknown } | null } = { value: null };
function dgScheduleFrom(data: WorkspacesPayload): void {
  dgSchedule.value = { settings: data.digest, workspaces: data.workspaces };
}

// Keep opened ticket lists across redraws.
const dgKeysOpen = new Set<string>();
// Keep folds open across redraws for the same record and app or repository.
const dgFoldsOpen = new Set<string>();

// Draw again when a ticket that the Digest names has another page than at the last drawing.
function refreshDigestPages(): void {
  if (ui.screen === 'digest' && [...dgPages].some(([key, page]) => dgPageOf(key) !== page)) {
    renderDigest();
  }
}

// The focus stays on the same control across a redraw. Of several with the same mark, it is the one at the
// same place among them. Where that is gone, or is a ticket number without a page, the page's heading takes it.
const DG_MARKS = ['dgkey', 'dgkeys', 'dgtab', 'dglang', 'dgfold', 'dg', 'wl'] as const;
function keepDigestFocus(page: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active : null;
  const name = DG_MARKS.find((key) => focused?.dataset[key] !== undefined);
  const value = name === undefined ? undefined : focused?.dataset[name];
  const same = (): HTMLElement[] => (name === undefined ? [] : [...page.querySelectorAll<HTMLElement>(`[data-${name}]`)].filter((node) => node.dataset[name] === value));
  const place = focused === null ? -1 : same().indexOf(focused);
  work();
  if (focused !== null) {
    const next = same()[place];
    (next === undefined || (name === 'dgkey' && !isTag(next, 'a')) ? page.querySelector<HTMLElement>('h2.title') : next)?.focus();
  }
}

// The workspace of a cross-repository row, when the row was saved for one alone.
function dgCrossWorkspace(row: DigestCross): string | null {
  const names = Object.keys(row.by_workspace ?? {});
  return names.length === 1 ? names[0]! : null;
}

// Measure waiting age at the digest start so reopening a saved brief shows the same ages.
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
    const side = el('span', 'dg-wside');
    side.append(el('span', 'dg-wstate', dgHead(record, dgStateWords(job), lang)));
    const days = Math.floor((start - Date.parse(job.since)) / DG_DAY_MS);
    if (Number.isFinite(days)) {
      side.append(el('span', days >= DG_OLD_DAYS ? 'dg-wage dg-old' : 'dg-wage', dgHead(record, dgAge(days), lang)));
    }
    row.append(dgKey('b', 'dg-wkey', job.ticket, job.workspace), el('span', 'dg-wtx', job.title), side);
    rows.push(dgRow(row));
  }
  const risk = (cross: DigestCross | null, value: DigestText): HTMLElement => {
    const row = el('li', 'dg-wait dg-risk');
    if (cross !== null) {
      row.append(dgKey('b', 'dg-wkey', cross.ticket, dgCrossWorkspace(cross)));
    }
    const text = el('span', 'dg-wtx');
    text.append(...dgText(value, lang));
    const side = el('span', 'dg-wside');
    side.append(el('span', 'dg-wstate', dgHead(record, DG_WORDS.risk, lang)));
    row.append(text, side);
    return dgRow(row);
  };
  for (const repo of record.output?.repos ?? []) {
    rows.push(...(repo.impact_on_me ?? []).filter(dgFilled).map((value) => risk(null, value)));
  }
  rows.push(...(record.output?.cross_repo ?? []).filter((row) => dgFilled(row.for_me)).map((row) => risk(row, row.for_me)));
  return rows;
}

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

// Match TICKET_KEY in src/digest.ts.
const DG_TICKET_KEY = /[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+/;

// The workspace of a ticket number that the model gave an item of a day. The landed commits and merged
// jobs of that app and day decide, when they name one workspace that the daily does not rule out.
// Without any of them it is the one workspace of the daily.
function dgItemWorkspace(record: DigestRecord, daily: DigestDaily, day: DgDay, ticket: string): string | null {
  const sources = (record.daily_sources ?? []).filter((source) => source.app === daily.app);
  const commits = sources.flatMap((source) => source.commits).filter((commit) => commit.landed === true && dgOnDay(record, day, commit.date)
    && (DG_TICKET_KEY.exec(commit.subject) ?? DG_TICKET_KEY.exec(commit.ref))?.[0] === ticket);
  const jobs = sources.flatMap((source) => source.jobs ?? []).filter((job) => job.state === 'merged' && job.ticket === ticket && dgOnDay(record, day, job.at));
  const found = [...new Set([...commits, ...jobs].map((entry) => entry.workspace))];
  const named = [...new Set(daily.workspaces ?? [])];
  const [only, ...more] = found.length > 0 ? found : named;
  return only === undefined || more.length > 0 || (named.length > 0 && !named.includes(only)) ? null : only;
}

type DgWorkspaceOf = (ticket: string) => string | null;

function dgItemLine(record: DigestRecord, value: DgDone, lang: DgLang, id: string, done: boolean, workspaceOf: DgWorkspaceOf): HTMLElement {
  const item = el('li', done ? 'dg-item dg-done' : 'dg-item');
  if (dgIsRun(value)) {
    const { workspace, ticket } = value.run;
    const lines = dgText({ text: value.text.slice(ticket.length), en: value.en.slice(ticket.length) }, lang, 'dg-tx');
    for (const line of lines) {
      line.prepend(dgKey('span', '', ticket, workspace));
    }
    item.append(...lines);
    return dgRow(item);
  }
  if (!dgIsItem(value)) {
    item.append(...dgText(value, lang, 'dg-tx'));
    return item;
  }
  const keys = value.tickets;
  const line = (which: 'local' | 'en', className: string): HTMLElement => {
    const node = el(which === 'en' && lang === 'both' ? 'div' : 'span', className);
    const topic = el('b', 'dg-topic');
    topic.append(...(keys.length === 1 ? [dgKey('span', '', keys[0]!, workspaceOf(keys[0]!)), ', '] : []), dgIn(value.topic, which));
    node.append(topic, document.createTextNode(`: ${dgIn(value.text, which)}`));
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
      const list = el('div', 'dg-keys mono fs12');
      list.append(...keys.flatMap((key, index) => [...(index > 0 ? [', '] : []), dgKey('span', '', key, workspaceOf(key))]));
      item.append(list);
    }
  }
  if (lang === 'both' && (dgIn(value.topic, 'en') !== dgIn(value.topic, 'local') || dgIn(value.text, 'en') !== dgIn(value.text, 'local'))) {
    item.append(line('en', 'dg-en muted fs12'));
  }
  return dgRow(item);
}

function dgItems(record: DigestRecord, values: readonly DgDone[], lang: DgLang, id: string, workspaceOf: DgWorkspaceOf = () => null, done = false, className = 'dg-items'): HTMLElement {
  const list = el('ul', className);
  list.append(...values.map((value, index) => dgItemLine(record, value, lang, `${id} ${index}`, done, workspaceOf)));
  return list;
}

function dgPart(title: string, className = ''): HTMLElement {
  const part = el('section', className === '' ? 'dg-part' : `dg-part ${className}`);
  part.append(el('h4', '', title));
  return part;
}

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
  const head = el('summary', '', summary);
  head.dataset.dgfold = id;
  fold.append(head, ...content);
  return fold;
}

function dgFoldId(record: DigestRecord, fold: 'paused' | 'source' | 'more' | 'earlier' | 'left-out', name: string): string {
  return JSON.stringify([record.id, fold, name]);
}

// Match the note of capModelInput in src/digest.ts.
const dgSaysLeftOut = (note: string): boolean => /^The Git data was over \d+ characters: .* were left out\.$/.test(note);

// What did not fit into the digest, in plain words at the end of a tab. Every other note stays in sight.
function dgLeftOut(record: DigestRecord, lang: DgLang): HTMLElement[] {
  if (!(record.notes ?? []).some(dgSaysLeftOut)) {
    return [];
  }
  const [english, bulgarian] = DG_WORDS.gitLeftOut;
  const words = el('div', 'fs13');
  words.append(...dgText({ text: dgBulgarian(record) ? bulgarian : english, en: english }, lang));
  return [dgFold(dgFoldId(record, 'left-out', dg.tab), dgHead(record, DG_WORDS.leftOut, lang), words)];
}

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
    const yesterday = dgDoneOn(record, daily, 'yesterday');
    if (yesterday.length > 0) {
      const part = dgPart(dgHead(record, dgYesterdayWords(record), lang), 'dg-yesterday');
      part.append(dgItems(record, yesterday, lang, `${id} yesterday`, (ticket) => dgItemWorkspace(record, daily, 'yesterday', ticket)));
      card.append(part);
    }
    const done = dgDoneOn(record, daily, 'today');
    const ahead = [...(daily.next ?? []), ...(daily.plan ?? [])];
    if (done.length > 0 || ahead.length > 0) {
      const part = dgPart(dgHead(record, DG_WORDS.today, lang), 'dg-today');
      if (done.length > 0) {
        part.append(el('h5', '', dgHead(record, dgDoneBy(dgClock(new Date(record.ended_at))), lang)),
          dgItems(record, done, lang, `${id} today_done`, (ticket) => dgItemWorkspace(record, daily, 'today', ticket), true, 'dg-items dg-checked'));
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
  const sourceJobs = source?.jobs ?? [];
  const others = sourceJobs.filter((job) => job.state !== 'completed');
  // Completed runs have their own lines above, so a source with nothing else has nothing to unfold.
  if (source !== undefined && (sourceJobs.length === 0 || others.length > 0 || source.commits.length > 0)) {
    const list = el('ul', 'dg-commits');
    list.append(...source.commits.map((commit) => {
      const item = el('li', 'fs12');
      item.append(el('span', 'mono', commit.sha), document.createTextNode(` ${commit.subject} `), el('span', 'muted', `${commit.workspace} · ${commit.ref} · ${dgTime(commit.date).slice(5)}`));
      return item;
    }));
    card.append(dgFold(dgFoldId(record, 'source', app), dgHead(record, dgMadeFrom(source.commits.length, others.length), lang), list));
  }
  return card;
}

function dgCards(record: DigestRecord, lang: DgLang): HTMLElement | null {
  const working = (record.in_progress ?? []).filter((row) => !DG_WAITING.includes(row.state));
  const dailies = record.output?.dailies ?? [];
  const cards = dailies.map((daily) => dgCard(record, daily.app, daily, working.filter((row) => row.app === daily.app), lang));
  // An app without a model daily has a card for its completed runs, with the copy, or for its work under way.
  const completed = (record.daily_sources ?? []).map((source) => source.app).filter((app) => dgCompleted(record, app, 'yesterday').length + dgCompleted(record, app, 'today').length > 0);
  const others = [...new Set([...completed, ...working.map((row) => row.app)])].filter((app) => !dailies.some((daily) => daily.app === app));
  cards.push(...others.map((app) => {
    const daily = completed.includes(app) ? { app, workspaces: [], yesterday: [], problems: [], plan: [], next: [] } : null;
    return dgCard(record, app, daily, working.filter((row) => row.app === app), lang);
  }));
  if (cards.length === 0) {
    return null;
  }
  const grid = el('div', 'dg-cards');
  grid.append(...cards);
  return grid;
}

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
      list.append(...entries.map((entry) => dgLine(record, { kind: 'landed', workspace: workspace.name, entry, problem: dgProblem(repo, entry) }, lang)));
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
    empty.append(el('p', 'fs13', 'No daily in this digest: no workspace has My daily on in Digest settings, or you have no commits, jobs or open branches there in the two days.'));
    brief.append(empty);
  }
  return [brief];
}

// Null hides an unavailable or unreadable schedule. A readable schedule with no times
// or followed workspaces is shown as unscheduled.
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

function dgFooter(record: DigestRecord | null): HTMLElement[] {
  const words = dgNextWords(new Date());
  return words === null ? [] : [el('p', 'dg-foot muted fs13', `${dgSay(record, words)}.`)];
}

function dgRepos(record: DigestRecord, lang: DgLang): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  const cross = record.output?.cross_repo ?? [];
  if (cross.length > 0) {
    nodes.push(dgCross(cross, record, lang));
  }
  const followed = record.workspaces.filter((workspace) => workspace.track);
  if (followed.length === 0) {
    const empty = el('div', 'card2 dg-empty');
    empty.append(el('p', 'fs13', 'No workspace is followed in this digest. Follow one in Digest settings.'));
    nodes.push(empty);
  }
  for (const workspace of followed) {
    nodes.push(dgRepoCard(workspace, record.output?.repos?.find((repo) => repo.name === workspace.name) ?? null, record, lang));
  }
  return nodes;
}

function dgCell(value: DigestText | undefined, lang: DgLang, className = ''): HTMLElement {
  const filled = value !== undefined && dgFilled(value);
  const cell = el('td', filled ? className : 'muted');
  cell.append(...(filled ? dgText(value, lang) : [el('span', '', '—')]));
  return cell;
}

function dgCross(rows: readonly DigestCross[], record: DigestRecord, lang: DgLang): HTMLElement {
  const names = record.workspaces.map((workspace) => workspace.name).filter((name) => rows.some((row) => Object.hasOwn(row.by_workspace ?? {}, name)));
  const card = el('div', 'card2 dg-cross');
  card.append(el('h3', '', dgHead(record, DG_WORDS.cross, lang)));
  const scroller = el('div', 'dg-scroll');
  const table = el('table', 'dgx');
  const headRow = el('tr');
  headRow.append(el('th', '', 'Ticket'), ...names.map((name) => el('th', '', name)), el('th', '', 'For me'));
  const thead = el('thead');
  thead.append(headRow);
  const tbody = el('tbody');
  for (const row of rows) {
    const line = el('tr');
    const ticket = el('td', 'mono');
    ticket.append(dgKey('span', 'chipx', row.ticket, dgCrossWorkspace(row)));
    line.append(ticket, ...names.map((name) => dgCell(row.by_workspace?.[name], lang)), dgCell(row.for_me, lang, 'dg-forme'));
    tbody.append(dgRow(line));
  }
  table.append(thead, tbody);
  scroller.append(table);
  card.append(scroller);
  return card;
}

type DigestRepo = DigestOutput['repos'][number];

function dgRepoCard(workspace: DigestWorkspace, repo: DigestRepo | null, record: DigestRecord, lang: DgLang): HTMLElement {
  const card = el('article', 'card2 dg-repo');
  card.dataset.ws = workspace.name;
  const title = el('h3', 'dg-title');
  title.append(wsDot(workspace.name), el('span', 'dg-name', workspace.name));
  if (workspace.app !== workspace.name) {
    title.append(el('span', 'chipx', workspace.app));
  }
  card.append(title);
  if (workspace.fetch?.message) {
    card.append(el('p', 'notline', workspace.fetch.message));
  }
  for (const note of workspace.fetch?.notes ?? []) {
    card.append(el('p', 'notline', note));
  }
  if (workspace.error) {
    card.append(el('p', 'err-text fs13', workspace.error));
  }
  const git = workspace.git;
  if (git === null || git === undefined) {
    card.append(el('p', 'muted fs13', 'No Git data for this workspace in this digest.'));
    return card;
  }
  for (const note of git.notes ?? []) {
    card.append(el('p', 'notline', note));
  }
  if (repo?.headline !== undefined && dgFilled(repo.headline)) {
    const headline = el('div', 'dg-headline');
    headline.append(...dgText(repo.headline, lang));
    card.append(headline);
  }
  const impact = repo?.impact_on_me ?? [];
  if (impact.length > 0) {
    const box = el('div', 'dg-impact');
    box.append(el('h4', '', dgHead(record, DG_WORDS.effect, lang)), dgList(impact, lang));
    card.append(box);
  }
  // Measure the last 24 hours from the end of the digest period.
  const recent = Date.parse(record.period.to) - 86400000;
  const entries = git.landed.map((entry) => dgLanded(workspace.name, entry, repo, lang));
  const shown = entries.filter((_, index) => Date.parse(git.landed[index]?.date ?? '') >= recent);
  const earlier = entries.filter((_, index) => Date.parse(git.landed[index]?.date ?? '') < recent);
  const landed: HTMLElement[] = [];
  if (git.landed.length === 0) {
    landed.push(el('p', 'muted fs13', 'Nothing landed in the period.'));
  }
  if (shown.length > 0) {
    const list = el('ul', 'dg-landed');
    list.append(...shown);
    landed.push(list);
  }
  if (earlier.length > 0) {
    const list = el('ul', 'dg-landed');
    list.append(...earlier);
    landed.push(dgFold(dgFoldId(record, 'earlier', workspace.name), `Earlier in the period (${earlier.length})`, list));
  }
  card.append(dgSection(dgHead(record, dgLandedOn(git.main), lang), ...landed));
  const branches = git.branches.filter((branch) => !branch.landed);
  card.append(dgSection(dgHead(record, DG_WORDS.live, lang), ...(branches.length === 0 ? [el('p', 'muted fs13', 'No live branch.')] : [dgBranches(branches, repo, lang)])));
  return card;
}

function dgLanded(workspace: string, entry: DigestLanded, repo: DigestRepo | null, lang: DgLang): HTMLElement {
  const item = el('li', entry.mine ? 'dg-entry mine' : 'dg-entry');
  const meta = el('div', 'dg-meta');
  meta.append(el('span', 'mono', dgTime(entry.date).slice(5)), el('span', 'dg-who', entry.author));
  if (entry.mine) {
    meta.append(el('span', 'tag', 'mine'));
  }
  const what = el('div', 'dg-what');
  if (entry.ticket) {
    what.append(dgKey('span', 'chipx', entry.ticket, workspace));
  }
  const problem = dgProblem(repo, entry);
  what.append(...(problem === undefined ? [el('span', '', entry.subject)] : dgText(problem, lang)));
  item.append(meta, what);
  if (problem !== undefined) {
    item.append(el('div', 'muted fs12 dg-subject', entry.subject));
  }
  const where = el('div', 'muted fs12 dg-where');
  where.append(el('span', 'mono', entry.sha), el('span', '', entry.dirs.join(', ')), el('span', '', entry.stat));
  item.append(where);
  return dgRow(item);
}

function dgBranches(branches: readonly DigestBranch[], repo: DigestRepo | null, lang: DgLang): HTMLElement {
  const list = el('ul', 'dg-branches');
  for (const branch of branches) {
    const item = el('li', branch.mine ? 'dg-entry mine' : 'dg-entry');
    const meta = el('div', 'dg-meta');
    meta.append(el('span', 'mono dg-ref', branch.name));
    if (branch.local) {
      meta.append(el('span', 'tag', 'local'));
    }
    if (branch.mine) {
      meta.append(el('span', 'tag', 'mine'));
    }
    meta.append(el('span', 'dg-who', branch.author));
    const counts = el('span', 'mono dg-counts');
    counts.append(el('span', 'plus', `+${branch.ahead}`), document.createTextNode('/'), el('span', branch.behind > 10 ? 'minus dg-behind' : 'minus', `−${branch.behind}`));
    if (branch.behind > 10) {
      counts.setAttribute('title', `${branch.behind} commits behind ${'the main branch'}: a rebase is due`);
    }
    meta.append(counts, el('span', 'muted', branch.age_days === 0 ? 'today' : `${branch.age_days} d`));
    if (branch.local_only > 0) {
      meta.append(el('span', 'muted', `${branch.local_only} local only`));
    }
    item.append(meta);
    const what = repo?.branches?.find((entry) => entry.ref === branch.name)?.what;
    const line = el('div', 'dg-what');
    line.append(...(what === undefined ? [el('span', '', branch.subject)] : dgText(what, lang)));
    item.append(line);
    const overlap = branch.overlap ?? [];
    if (branch.mine && overlap.length > 0) {
      item.append(el('div', 'fs12 dg-overlap', `Shares with main: ${overlap.join(', ')}`));
    }
    list.append(item);
  }
  return list;
}
