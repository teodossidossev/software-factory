// reports.js, renders the morning digest, and the tiles, tables, warnings and jobs of Stats. The page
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
const dgCost = (cost: unknown): string => (typeof cost === 'number' ? `$${cost.toFixed(2)}` : 'cost unknown');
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
    nodes.push(el('span', 'dg-cost', dgCost(record.cost_usd)));
  }
  if (lang === 'both' && dgBulgarian(record)) {
    nodes.push(el('span', 'dg-period dg-en muted fs12', words[0]));
  }
  return nodes;
}

function dgSettingsLink(): HTMLElement {
  const link = el('a', 'linkish', 'Digest settings');
  link.href = '#settings/digest';
  link.dataset.dg = 'settings';
  return link;
}

function renderDigest(): void {
  if (ui.screen !== 'digest') {
    return;
  }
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
    for (const digest of list.digests) {
      const option = el('option', '', `${dgTime(digest.ended_at)} · ${digest.trigger}`);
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
  tools.append(generate, dgSettingsLink());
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
    const words = el('p', 'fs13');
    words.append('Generate now makes one from the followed workspaces. sf serve makes one at each time set in ', dgSettingsLink(), ', when a workspace is followed or has My daily on.');
    empty.append(el('h3', '', 'No digest yet'), words);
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
    for (const note of record.notes ?? []) {
      body.append(el('p', 'notline', note));
    }
    body.append(...(dg.tab === 'brief' ? dgBriefTab(record) : dgRepos(record, lang)));
  }
  body.append(dgFooter(record));
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const wrap = el('div', 'form2');
  wrap.append(body);
  const onTitle = document.activeElement !== null && document.activeElement === page.querySelector('h2.title');
  keepFocus(page, () => page.replaceChildren(head, wrap));
  wrap.scrollTop = scroll;
  if (onTitle) {
    title.focus();
  }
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

function dgRepos(record: DigestRecord, lang: DgLang): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  const cross = record.output?.cross_repo ?? [];
  if (cross.length > 0) {
    nodes.push(dgCross(cross, record, lang));
  }
  const followed = record.workspaces.filter((workspace) => workspace.track);
  if (followed.length === 0) {
    const empty = el('div', 'card2 dg-empty');
    const words = el('p', 'fs13');
    words.append('No workspace is followed in this digest. Follow one in ', dgSettingsLink(), '.');
    empty.append(words);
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
    ticket.append(el('span', 'chipx', row.ticket));
    line.append(ticket, ...names.map((name) => dgCell(row.by_workspace?.[name], lang)), dgCell(row.for_me, lang, 'dg-forme'));
    tbody.append(line);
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
  const entries = git.landed.map((entry) => dgLanded(entry, repo, lang));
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

function dgLanded(entry: DigestLanded, repo: DigestRepo | null, lang: DgLang): HTMLElement {
  const item = el('li', entry.mine ? 'dg-entry mine' : 'dg-entry');
  const meta = el('div', 'dg-meta');
  meta.append(el('span', 'mono', dgTime(entry.date).slice(5)), el('span', 'dg-who', entry.author));
  if (entry.mine) {
    meta.append(el('span', 'tag', 'mine'));
  }
  const what = el('div', 'dg-what');
  if (entry.ticket) {
    what.append(el('span', 'chipx', entry.ticket));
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
  return item;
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

type StSortKey = 'ticket' | 'state' | 'started' | 'rounds' | 'cost' | 'ready';
const SVG_NS = 'http://www.w3.org/2000/svg';
const ST_JOBS_SHOWN = 25;
const ST_KINDS: Readonly<Record<string, string>> = { job_unusual: 'Unusual job', review_churn: 'Review churn', cost_spike: 'Costly day', stage_failing: 'Stage failing' };
const ST_OPENS: Readonly<Record<StatsTarget['kind'], string>> = { job: 'Open the job', ticket: 'Open the ticket', digest: 'Open the Digest' };
const ST_STATES: Readonly<Record<string, readonly [string, string]>> = {
  starting: ['Starting', 'run'], working: ['Working', 'run'], running_step: ['Running a workflow step', 'run'], awaiting_review: ['In review', 'run'], preparing_mr: ['Preparing merge request', 'run'],
  completed: ['Completed without a change', 'ok'], waiting_limit: ['Waiting for limits', 'you'], paused: ['Paused', 'off'], needs_human: ['Needs you', 'you'], ready_for_human_review: ['Ready for you', 'you'],
  handed_over: ['Handed over', 'you'], pushed: ['Pushed', 'ok'], aborted: ['Aborted', 'bad'], failed: ['Failed', 'bad'],
};
const ST_COLUMNS: ReadonlyArray<{ key: StSortKey; name: string; num: boolean }> = [
  { key: 'ticket', name: 'Ticket', num: false }, { key: 'state', name: 'State', num: false }, { key: 'started', name: 'Started', num: false },
  { key: 'rounds', name: 'Rounds', num: true }, { key: 'cost', name: 'Cost', num: true }, { key: 'ready', name: 'Time to ready', num: true },
];
// Keep this copy aligned with the warning rules in src/stats.ts.
const ST_RULES = [
  'A job costs more than three times the median of the last 30 finished jobs of its workspace, and at least $5 (with at least 5 such jobs). Runs completed without a change are not compared.',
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

function stCard(title: string, count: number, lede: string, id: string): HTMLElement {
  const section = el('section', 'st-card');
  const head = el('div', 'st-card-head');
  const heading = el('h3', '', `${title} `);
  heading.id = id;
  heading.tabIndex = -1;
  heading.dataset.st = id;
  heading.append(el('span', 'st-count', String(count)));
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

const stOpen = (data: StatsPayload): StWarning[] => stNewest(data.warnings.filter((warning) => !stFolded(warning)));

function stWarnings(data: StatsPayload): HTMLElement {
  const section = stCard('Warnings', data.warnings.length, 'Jobs and days far from the usual.', 'st-warnings');
  const open = stOpen(data);
  const folded = stNewest(data.warnings.filter(stFolded));
  const list = (warnings: readonly StWarning[]): HTMLElement => {
    const node = el('ul', 'st-warn');
    node.append(...warnings.map(stWarningRow));
    return node;
  };
  if (data.warnings.length === 0) {
    section.append(el('p', 'muted fs13', 'No open warnings in this period: nothing is far from the usual.'));
  } else if (open.length === 0) {
    section.append(el('p', 'muted fs13', 'No open warnings in this period.'));
  } else {
    section.append(list(open));
  }
  if (folded.length > 0) {
    section.append(stDisclosure('archived', `Show the ${folded.length} about archived jobs`, list(folded)));
  }
  const rules = el('ul', 'fs13');
  rules.append(...ST_RULES.map((rule) => el('li', '', rule)));
  section.append(stDisclosure('rules', 'How warnings are found', rules));
  return section;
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
  const section = stCard('Jobs', data.jobs.length, 'The jobs of the period and every job that has not ended, up to 200 with the highest recorded cost.', 'st-jobs');
  if (data.jobs.length === 0) {
    section.append(el('p', 'muted fs13', data.workspaces.length === 0 ? 'No jobs yet. The list fills in once the factory has run a job.' : 'No jobs in this period.'));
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
