// reports.js, renders the morning digest, and the tiles, tables, warnings and runs of Stats. The page
// of Stats itself, its state and its reads are in stats-page.js.
'use strict';

// A null digest ID follows the newest record.
// known holds IDs from before a manual run request or from the first sign of a running digest.
const DIGEST_POLL_MS = 10000;
const dg: {
  list: DigestList | null;
  id: string | null;
  record: DigestRecord | null;
  error: string | null;
  tab: 'brief' | 'repos';
  poll: ReturnType<typeof setTimeout> | null;
  known: Set<string> | null;
  starting: boolean;
  copied: Map<string, { ok: boolean; text: string }>;
  load: number;
} = { list: null, id: null, record: null, error: null, tab: 'brief', poll: null, known: null, starting: false, copied: new Map(), load: 0 };

function openDigest(id: string | null): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'digest';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  dg.id = id;
  dg.error = null;
  if (id === null || dg.record?.id !== id) {
    dg.record = id === null && dg.list !== null && dg.record?.id === dg.list.digests[0]?.id ? dg.record : null;
  }
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  const page = byId('digest');
  page.hidden = false;
  renderDigest();
  setHash();
  focusHeading('digest');
  void loadDigests();
}

function leaveDigest(): void {
  clearTimeout(dg.poll ?? undefined);
  dg.poll = null;
}

// Open the first digest that was absent when the run was first seen.
async function loadDigests(): Promise<void> {
  dg.load += 1;
  const load = dg.load;
  clearTimeout(dg.poll ?? undefined);
  dg.poll = null;
  let list: DigestList;
  try {
    list = payload<DigestList>(await getText('api/digests'));
  } catch (error) {
    if (load === dg.load && ui.screen === 'digest') {
      dg.error = `The digests could not be read (${errorMessage(error)}).`;
      renderDigest();
    }
    return;
  }
  if (load !== dg.load || ui.screen !== 'digest') {
    return;
  }
  dg.list = list;
  dg.error = null;
  if (list.running && dg.known === null) {
    dg.known = new Set(list.digests.map((digest) => digest.id));
  }
  const known = dg.known;
  if (known !== null) {
    const fresh = list.digests.find((digest) => !known.has(digest.id));
    if (fresh !== undefined) {
      dg.known = null;
      dg.id = fresh.id;
      dg.record = null;
      setHash();
    } else if (!list.running) {
      dg.known = null;
    }
  }
  if (list.running) {
    dg.poll = setTimeout(() => void loadDigests(), DIGEST_POLL_MS);
  }
  const id = dg.id ?? list.digests[0]?.id ?? null;
  if (id !== null && dg.record?.id !== id) {
    renderDigest();
    try {
      const record = payload<DigestRecord>(await getText(`api/digests/${encodeURIComponent(id)}`));
      if (load === dg.load && ui.screen === 'digest') {
        dg.record = record;
      }
    } catch { // A missing or unreadable digest is reported below.
      if (load === dg.load && ui.screen === 'digest') {
        dg.record = null;
        dg.error = `The digest ${id} could not be read: it may be gone (digests are kept 60 days).`;
      }
    }
  }
  if (load === dg.load) {
    renderDigest();
  }
}

// Record existing digest IDs before posting so a fast run's digest can open on the first read.
async function generateNow(): Promise<void> {
  if (dg.starting || dg.list?.running === true) {
    return;
  }
  dg.starting = true;
  dg.known = new Set((dg.list?.digests ?? []).map((digest) => digest.id));
  renderDigest();
  try {
    await post('api/digests/run', {});
    toast({ level: 'info', text: 'Generating the digest; this page opens it when it is ready.' });
  } catch (error) {
    if (error instanceof ActionError && error.code === 'digest_running') {
      toast({ level: 'info', text: 'A digest is being generated already; this page opens it when it is ready.' });
    } else {
      dg.known = null;
      toast({ level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The request failed (${errorMessage(error)}); it may have started. The page reads the list again.` });
    }
  }
  dg.starting = false;
  await loadDigests();
}

const dgTime = (ts: unknown): string => localTime(ts).slice(0, 16);
const dgMoment = (ts: string, locale: 'en-GB' | 'bg'): string => `${dgDate(new Date(ts), locale)} ${dgClock(new Date(ts))}`;
// The tuple is English then Bulgarian. Times are local.
const dgPeriodWords = (record: DigestRecord): DgWords => {
  const made = dgClock(new Date(record.ended_at));
  return [
    `${dgDate(new Date(record.started_at), 'en-GB')} · covers ${dgMoment(record.period.from, 'en-GB')} to ${dgMoment(record.period.to, 'en-GB')} · made at ${made}`,
    `${dgDate(new Date(record.started_at), 'bg')} · обхваща ${dgMoment(record.period.from, 'bg')} до ${dgMoment(record.period.to, 'bg')} · съставен в ${made}`,
  ];
};
function dgPeriodNodes(record: DigestRecord): HTMLElement[] {
  const words = dgPeriodWords(record);
  const lang = dgLang(record);
  const nodes = [el('span', 'dg-period', dgHead(record, words, lang === 'both' ? 'local' : lang))];
  if (typeof record.cost_usd === 'number') {
    nodes.push(el('span', 'dg-cost', `${dgHead(record, DG_WORDS.cost, lang)} $${record.cost_usd.toFixed(2)}`));
  }
  if (lang === 'both' && dgBulgarian(record)) {
    nodes.push(el('span', 'dg-period dg-en muted fs12', words[0]));
  }
  return nodes;
}

function renderDigest(): void {
  if (ui.screen !== 'digest') {
    return;
  }
  dgPages.clear();
  const page = byId('digest');
  const list = dg.list;
  const record = list !== null && list.digests.length > 0 ? dg.record : null;
  const running = list?.running === true || dg.starting;
  const t1 = el('div', 't1');
  const title = el('h2', 'title', 'Digest');
  title.setAttribute('tabindex', '-1');
  t1.append(title);
  const tools = el('div', 'tools dg-tools');
  const languages = record === null ? null : dgSwitch(record);
  if (languages !== null) {
    tools.append(languages);
  }
  const newest = list?.digests[0];
  if (list !== null && newest !== undefined) {
    const pick = el('select', 'dg-pick');
    pick.setAttribute('aria-label', 'Earlier digests');
    pick.dataset.dg = 'pick';
    for (const digest of list.digests) {
      const option = el('option', '', dgPickText(record, digest));
      option.value = digest.id;
      pick.append(option);
    }
    pick.value = record?.id ?? dg.id ?? newest.id;
    pick.addEventListener('change', () => openDigest(pick.value === newest.id ? null : pick.value));
    tools.append(pick);
  }
  const generate = button('btn', running ? 'Generating…' : 'Generate now', { dg: 'generate' });
  generate.disabled = running;
  generate.setAttribute('title', 'Make a digest now from the latest Git data; it does not replace the day\'s scheduled one');
  generate.addEventListener('click', () => void generateNow());
  const settings = el('a', 'linkish', 'Digest settings');
  settings.href = '#settings/digest';
  settings.dataset.dg = 'settings';
  tools.append(generate, settings);
  const t2 = el('div', 't2');
  if (record !== null) {
    t2.append(...dgPeriodNodes(record));
  }
  const head = el('header', 'jhead');
  head.append(t1, tools, t2);
  const body = el('div', 'dg-body');
  const messages: HTMLElement[] = [];
  if (running) {
    messages.push(el('p', 'notline', 'Generating a digest… This page opens it when it is ready.'));
  }
  if (dg.error !== null) {
    messages.push(el('p', 'err-text fs13', dg.error));
  }
  if (list === null) {
    body.append(...dgWorklogBar(null), ...messages, el('p', 'muted fs13', dg.error === null ? 'Loading the digests…' : ''));
  } else if (list.digests.length === 0) {
    const empty = el('div', 'card2 dg-empty');
    empty.append(el('h3', '', 'No digest yet'), el('p', 'fs13', 'Generate now makes one from the followed workspaces. sf serve makes one at each time set in Digest settings, when a workspace is followed or has My daily on.'));
    body.append(...dgWorklogBar(null), ...messages, empty);
  } else if (record === null) {
    body.append(...dgWorklogBar(null), ...messages, el('p', 'muted fs13', dg.error === null ? 'Loading the digest…' : ''));
  } else {
    const tabs = el('div', 'edtabs dg-tabs');
    tabs.setAttribute('role', 'tablist');
    const lang = dgLang(record);
    const names: ReadonlyArray<[typeof dg.tab, string]> = [['brief', dgHead(record, DG_WORDS.brief, lang)], ['repos', dgHead(record, DG_WORDS.repos, lang)]];
    for (const [tab, text] of names) {
      const node = button(dg.tab === tab ? 'on' : '', text, { dgtab: tab });
      node.setAttribute('role', 'tab');
      node.setAttribute('aria-selected', String(dg.tab === tab));
      node.addEventListener('click', () => {
        dg.tab = tab;
        renderDigest();
      });
      tabs.append(node);
    }
    body.append(tabs, ...(dg.tab === 'brief' ? [dgWaitsPanel(record, lang)] : dgWorklogBar(record)), ...messages);
    if (record.error !== null && record.error !== undefined) {
      body.append(el('p', 'notline bad', `The model call failed (${record.error}); the Git data is shown without its summary.`));
    }
    body.append(...(record.notes ?? []).filter((note) => !dgSaysLeftOut(note)).map((note) => el('p', 'notline', note)));
    body.append(...(dg.tab === 'brief' ? dgBriefTab(record) : dgRepos(record, lang)), ...dgLeftOut(record, lang));
  }
  body.append(...dgFooter(record));
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const wrap = el('div', 'form2');
  wrap.append(body);
  keepDigestFocus(page, () => page.replaceChildren(head, wrap));
  wrap.scrollTop = scroll;
}

function dgList(items: readonly DigestText[], lang: DgLang): HTMLElement {
  if (items.length === 0) {
    return el('p', 'muted fs13', 'None.');
  }
  const list = el('ul', 'dg-items');
  list.append(...items.map((item) => {
    const line = el('li');
    line.append(...dgText(item, lang));
    return line;
  }));
  return list;
}

function dgSection(title: string, ...content: Node[]): HTMLElement {
  const section = el('section', 'dg-sec');
  section.append(el('h4', '', title), ...content);
  return section;
}

type StSortKey = 'ticket' | 'state' | 'started' | 'rounds' | 'cost' | 'ready';
const SVG_NS = 'http://www.w3.org/2000/svg';
const ST_JOBS_SHOWN = 8;
const ST_KINDS: Readonly<Record<string, string>> = { job_unusual: 'Unusual job', review_churn: 'Review churn', cost_spike: 'Costly day', stage_failing: 'Stage failing' };
const ST_OPENS: Readonly<Record<StatsTarget['kind'], string>> = { job: 'Open the job', ticket: 'Open the ticket', digest: 'Open the Digest' };
// The words of the Board. A row does not know whether its stop is a question or a decision, so it has the
// Board's heading over both.
const ST_STATES: Readonly<Record<string, readonly [string, string]>> = {
  starting: ['Working', 'run'], working: ['Working', 'run'], running_step: ['Working', 'run'], awaiting_review: ['Working', 'run'], preparing_mr: ['Working', 'run'],
  completed: ['Results', 'ok'], waiting_limit: ['Waiting for limits', 'you'], paused: ['Paused', 'off'], needs_human: ['Needs you', 'you'], ready_for_human_review: ['Review', 'you'],
  handed_over: ['In your checkout', 'you'], pushed: ['Pushed', 'ok'], aborted: ['Aborted', 'bad'], failed: ['Failed', 'bad'],
};
const ST_COLUMNS: ReadonlyArray<{ key: StSortKey; name: string; num: boolean }> = [
  { key: 'ticket', name: 'Ticket', num: false }, { key: 'state', name: 'State', num: false }, { key: 'started', name: 'Started', num: false },
  { key: 'rounds', name: 'Rounds', num: true }, { key: 'cost', name: 'Cost', num: true }, { key: 'ready', name: 'Time to ready', num: true },
];
// Keep this copy aligned with the warning rules in src/stats.ts and src/job-usual.ts.
const ST_RULES = [
  'A job costs more than three times the median of the last 30 finished jobs of its workspace with the same points, and at least $5. With fewer than 5 of those, or without points, it is compared with the last 30 of every size. At least 5 jobs are needed. Runs completed without a change are not compared.',
  'A job uses more than three times the median Codex gate tokens of those jobs.',
  'A job takes more than three times the median iterations of those jobs, and at least 5.',
  'A job gives one line, which lists each of these measures it is unusual on.',
  'A finding of a job was reopened twice or more, or the job stopped with review churn or a disputed review.',
  'The job and review-churn warnings are only of the jobs updated in the last 7 days, whatever the period.',
  'The last 3 runs of a stage (Claude review, Codex gate, simplification, last review, plan check, digest, explanation) all failed.',
  'A day costs more than twice the median of the days with a cost among the 30 days before (with at least 7 such days), and at least $5.',
];

const stMoney = (value: unknown): string => (typeof value !== 'number' ? '—' : value >= 100 ? `$${Math.round(value).toLocaleString('en-US')}` : `$${value.toFixed(2)}`);
function stTokens(value: number): string {
  if (value >= 999500) {
    return `${(value / 1e6).toFixed(1)}M`;
  }
  if (value >= 9950) {
    return `${Math.round(value / 1000)}k`;
  }
  return value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(Math.round(value));
}
function stDuration(seconds: unknown): string {
  if (typeof seconds !== 'number') {
    return '—';
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m`;
  }
  return seconds < 86400 ? `${(seconds / 3600).toFixed(1)}h` : `${(seconds / 86400).toFixed(1)}d`;
}
const stCount = (value: unknown): string => (typeof value !== 'number' ? '—' : Number.isInteger(value) ? String(value) : value.toFixed(1));

// The key names the box in a redraw, which keeps how far it was scrolled.
function stScroll(key: string, table: HTMLElement): HTMLElement {
  const wrap = el('div', 'st-scroll');
  wrap.dataset.st = `scroll-${key}`;
  wrap.append(table);
  return wrap;
}

// The last cell of a row with fewer cells than the head goes on to the end of the row.
function stTable(key: string, head: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | Node>>): HTMLElement {
  const table = el('table', 'st-table');
  const thead = el('thead');
  const top = el('tr');
  for (const text of head) {
    top.append(el('th', '', text));
  }
  thead.append(top);
  const tbody = el('tbody');
  for (const cells of rows) {
    const row = el('tr');
    cells.forEach((cell, index) => {
      const td = el('td');
      td.append(cell);
      if (index === cells.length - 1 && cells.length < head.length) {
        td.setAttribute('colspan', String(head.length - index));
      }
      row.append(td);
    });
    tbody.append(row);
  }
  table.append(thead, tbody);
  return stScroll(key, table);
}

function stSection(title: string, className = ''): HTMLElement {
  const section = el('section', className === '' ? 'st-sec' : `st-sec ${className}`);
  section.append(el('h3', '', title));
  return section;
}

function stTile(label: string, value: string, sub: string | undefined = undefined): HTMLElement {
  const tile = el('div', 'st-tile');
  tile.append(el('div', 'st-tile-label', label), el('div', 'st-tile-value', value));
  if (sub !== undefined) {
    tile.append(el('div', 'st-tile-sub', sub));
  }
  return tile;
}

function stTiles(...tiles: HTMLElement[]): HTMLElement {
  const grid = el('div', 'st-tiles');
  grid.append(...tiles);
  return grid;
}

function stHref(target: StatsTarget | null | undefined): string | null {
  if (target === null || target === undefined) {
    return null;
  }
  if (target.kind === 'job') {
    return target.archived ? null : `#${jobPath(`${target.workspace}/${target.ticket}`)}`;
  }
  if (target.kind === 'ticket') {
    return `#${jobPath(`${target.workspace}/${target.ticket}`)}/ticket`;
  }
  return target.kind === 'digest' ? `#digest/${encodeURIComponent(target.id)}` : null;
}

// A null count is not known and does not show.
function stCard(title: string, count: number | null, lede: string, id: string): HTMLElement {
  const section = el('section', 'st-card');
  const head = el('div', 'st-card-head');
  const heading = el('h3', '', count === null ? title : `${title} `);
  heading.id = id;
  heading.tabIndex = -1;
  heading.dataset.st = id;
  heading.append(...(count === null ? [] : [el('span', 'st-count', String(count))]));
  head.append(heading, el('span', 'muted fs13', lede));
  section.append(head);
  return section;
}

// A redraw of the page reads from it whether the disclosure stands open (stReadOpen).
function stDisclosure(id: string, summary: string, ...content: Node[]): HTMLElement {
  const details = el('details', 'st-more');
  details.dataset.more = id;
  details.open = st.open.has(id);
  const head = el('summary', '', summary);
  head.dataset.st = id;
  details.append(head, ...content);
  return details;
}

// Closed lines side by side. An open one takes the whole row.
function stFolds(...folds: Node[]): HTMLElement {
  const row = el('div', 'st-folds');
  row.append(...folds);
  return row;
}

type StWarning = StatsPayload['warnings'][number];
const stFolded = (warning: StWarning): boolean => warning.target?.kind === 'job' && warning.target.archived;
const stNewest = (warnings: readonly StWarning[]): StWarning[] => {
  const at = (warning: StWarning): number => {
    const time = Date.parse(warning.at);
    return Number.isNaN(time) ? -Infinity : time;
  };
  return [...warnings].sort((a, b) => (at(a) === at(b) ? 0 : at(b) > at(a) ? 1 : -1));
};

function stWarningRow(warning: StWarning): HTMLElement {
  const row = el('li');
  row.append(el('span', 'st-wlabel', ST_KINDS[warning.kind] ?? warning.kind), el('span', 'st-warn-text', warning.text), el('span', 'st-when', localTime(warning.at).slice(0, 16)));
  const href = stHref(warning.target);
  if (href !== null && warning.target !== null) {
    const link = el('a', 'st-link', ST_OPENS[warning.target.kind]);
    link.href = href;
    link.dataset.st = `warn-${JSON.stringify([warning.kind, warning.at, warning.text])}`;
    row.append(link);
  }
  return row;
}

function stWarningList(warnings: readonly StWarning[]): HTMLElement {
  const list = el('ul', 'st-warn');
  list.append(...stNewest(warnings).map(stWarningRow));
  return list;
}

// They stand in the card of the warnings, or without one beside the tables (stats-page.js).
function stWarningFolds(data: StatsPayload): HTMLElement[] {
  const folded = data.warnings.filter(stFolded);
  const rules = el('ul', 'fs13');
  rules.append(...ST_RULES.map((rule) => el('li', '', rule)));
  return [
    ...(folded.length === 0 ? [] : [stDisclosure('archived', `${folded.length} more, about ${folded.length === 1 ? 'an archived ticket' : 'archived tickets'}`, stWarningList(folded))]),
    stDisclosure('rules', 'How warnings are found', rules),
  ];
}

// The card is there only with an open warning and counts those alone.
function stWarnings(data: StatsPayload): HTMLElement[] {
  const open = data.warnings.filter((warning) => !stFolded(warning));
  if (open.length === 0) {
    return [];
  }
  const section = stCard('Warnings', open.length, 'Jobs and days far from the usual.', 'st-warnings');
  section.append(stWarningList(open), stFolds(...stWarningFolds(data)));
  return [section];
}

// Match the landing to this run's created_at as well as its workspace and ticket.
// The landing record counts even if merged_at is null. A completed run reads the same live and archived.
function stChip(row: StatsJobRow): readonly [string, string] {
  if (!row.archived || row.state === 'completed') {
    return ST_STATES[row.state] ?? [row.state.replace(/_/g, ' '), 'off'];
  }
  if (row.state !== 'pushed') {
    return ['Archived', 'off'];
  }
  return state.landings.some((one) => one.workspace === row.workspace && one.ticket === row.ticket && one.created_at === row.created_at) ? ['Landed', 'ok'] : ['Pushed', 'ok'];
}

function stSortValue(row: StatsJobRow, key: StSortKey): string | number | null {
  switch (key) {
    case 'ticket':
      return row.ticket;
    case 'state':
      return stChip(row)[0];
    case 'started': {
      const time = Date.parse(row.created_at);
      return Number.isNaN(time) ? null : time;
    }
    case 'rounds':
      return row.iterations;
    case 'cost':
      return row.cost_usd;
    default:
      return typeof row.time_to_ready_s === 'number' ? row.time_to_ready_s : null;
  }
}

// Missing values sort last in either direction. Ties keep payload order.
function stSorted(rows: readonly StatsJobRow[]): StatsJobRow[] {
  const { key, desc } = st.sort;
  const keyed = rows.map((row) => ({ row, value: stSortValue(row, key) }));
  keyed.sort((a, b) => {
    if (a.value === null || b.value === null) {
      return a.value === b.value ? 0 : a.value === null ? 1 : -1;
    }
    const order = typeof a.value === 'number' && typeof b.value === 'number' ? a.value - b.value : String(a.value).localeCompare(String(b.value), undefined, { numeric: true });
    return desc ? -order : order;
  });
  return keyed.map(({ row }) => row);
}

function stSortHead(column: (typeof ST_COLUMNS)[number]): HTMLElement {
  const th = el('th', column.num ? 'num' : '');
  const on = st.sort.key === column.key;
  const node = button('st-sort', column.name, { st: `sort-${column.key}` });
  if (on) {
    th.setAttribute('aria-sort', st.sort.desc ? 'descending' : 'ascending');
    const arrow = el('span', 'st-arrow', st.sort.desc ? ' ↓' : ' ↑');
    arrow.setAttribute('aria-hidden', 'true');
    node.append(arrow);
  }
  node.addEventListener('click', () => {
    st.sort = on ? { key: column.key, desc: !st.sort.desc } : { key: column.key, desc: column.key !== 'ticket' && column.key !== 'state' };
    renderStats();
  });
  th.append(node);
  return th;
}

function stTicketCell(row: StatsJobRow, warned: boolean): HTMLElement {
  const cell = el('td', 'st-tk');
  const line = el('div', 'st-tk-line');
  const key = `${row.workspace}/${row.ticket}`;
  // Use the run key for focus because a ticket can have several rows.
  const focus = `run-${JSON.stringify([row.workspace, row.ticket, row.created_at])}`;
  let name: HTMLElement;
  if (!row.archived) {
    const link = el('a', 'st-tkey', row.ticket);
    link.href = `#${jobPath(key)}`;
    link.dataset.st = focus;
    name = link;
  } else if (state.archived.some((entry) => entry.workspace === row.workspace && entry.ticket === row.ticket)) {
    name = button('st-tkey st-tkey-task', row.ticket, { task: key, st: focus });
  } else {
    name = el('span', 'st-tkey', row.ticket);
  }
  line.append(name, el('span', 'st-jtitle', row.title ?? ''));
  if (row.archived && row.state === 'completed') {
    const results = el('a', 'st-link', 'View results');
    results.href = `#${archivedHash({ workspace: row.workspace, ticket: row.ticket, run: row.created_at })}`;
    results.setAttribute('aria-label', `View results of ${row.ticket}, started ${localTime(row.created_at).slice(0, 16)}`);
    results.dataset.st = `results-${focus}`;
    line.append(results);
  }
  if (warned) {
    const dot = el('span', 'st-dot');
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', 'Open warning');
    dot.title = 'Open warning';
    line.append(dot);
  }
  cell.append(line);
  if (state.filter === '') {
    cell.append(el('div', 'st-ws', row.workspace));
  }
  return cell;
}

function stJobs(data: StatsPayload): HTMLElement {
  const section = stCard('Tickets', data.jobs.length, 'Counts runs in the period and all unfinished runs, up to 200 by recorded cost.', 'st-jobs');
  if (data.jobs.length === 0) {
    section.append(el('p', 'muted fs13', data.workspaces.length === 0 ? 'No tickets yet. The list fills in once the factory has run one.' : 'No tickets in this period.'));
    return section;
  }
  const warned = new Set(data.warnings.flatMap((warning) => (warning.target?.kind === 'job' && !warning.target.archived ? [`${warning.target.workspace}/${warning.target.ticket}`] : [])));
  const table = el('table', 'st-table st-jobtable');
  const head = el('tr');
  head.append(...ST_COLUMNS.map(stSortHead));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  const rows = stSorted(data.jobs);
  for (const row of st.jobsAll ? rows : rows.slice(0, ST_JOBS_SHOWN)) {
    const [label, tone] = stChip(row);
    const tr = el('tr');
    const chip = el('td');
    chip.append(el('span', `st-chip st-chip-${tone}`, label), ...(row.completed_at === undefined ? [] : [el('div', 'muted fs12', `Ended ${localTime(row.completed_at).slice(0, 16)}`)]));
    const num = (text: string): HTMLElement => el('td', 'num', text);
    tr.append(stTicketCell(row, !row.archived && warned.has(`${row.workspace}/${row.ticket}`)), chip, el('td', '', localTime(row.created_at).slice(0, 16) || '—'),
      num(String(row.iterations)), num(row.cost_complete ? stMoney(row.cost_usd) : `at least ${stMoney(row.cost_usd)}`), num(stDuration(row.time_to_ready_s)));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  section.append(stScroll('jobs', table));
  if (!st.jobsAll && rows.length > ST_JOBS_SHOWN) {
    const more = button('btn small', `Show all ${rows.length}`, { st: 'jobs-all' });
    more.addEventListener('click', () => {
      st.jobsAll = true;
      renderStats();
    });
    section.append(more);
  }
  return section;
}
