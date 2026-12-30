// stats-page.js, the page of Stats: one period of weeks for the workspace of the top bar. It reads the
// weekly delivery, the runs with their warnings, and why tickets were expensive or had stopped apart, so each
// part shows when it comes and fails alone. goals.js draws the first part, reports.js the second, watcher.js
// the third with the proposals that come in the same answer. The tile of the period's cost comes from the
// runs and stands first among the weekly tiles, also before any answer. checks.js reads the recurring findings
// and draws the row that counts them: it follows neither the period nor the workspace, so the page reads them
// only when it opens and on Refresh.
'use strict';

// One of the three reads that follow the workspace. data and error belong to key, what the read asks for. reading: an answer is
// awaited. auto: the page started the last read by itself, because its part was of an older week.
interface StPart<T> {
  key: string | null;
  data: T | null;
  error: string | null;
  reading: boolean;
  auto: boolean;
  load: number;
}
type StPartName = 'delivery' | 'jobs' | 'watcher';
const stPart = <T>(): StPart<T> => ({ key: null, data: null, error: null, reading: false, auto: false, load: 0 });

// panel: the week whose tickets are open. proposals: those of the last answer of api/watcher, whatever it was
// asked for, undefined before the first. again: the wait before the part of an older week is read once more. The period, the sort and the open disclosures stay while the dashboard is open.
const st: {
  weeks: 6 | 12;
  delivery: StPart<GoalsPayload>;
  jobs: StPart<StatsPayload>;
  watcher: StPart<WatcherPayload>;
  proposals: WatcherPayload['proposals'] | undefined;
  again: ReturnType<typeof setTimeout> | null;
  sort: { key: StSortKey; desc: boolean };
  jobsAll: boolean;
  watcherAll: boolean;
  open: Set<string>;
  panel: string | null;
} = {
  weeks: 6, delivery: stPart(), jobs: stPart(), watcher: stPart(), proposals: undefined, again: null, sort: { key: 'started', desc: true }, jobsAll: false, watcherAll: false, open: new Set(), panel: null,
};

const ST_PARTS: Readonly<Record<StPartName, { title: string; waiting: string }>> = {
  delivery: { title: 'Weekly delivery', waiting: 'Reading weekly delivery records…' },
  jobs: { title: 'Tickets and warnings', waiting: 'Reading tickets and warnings…' },
  watcher: { title: 'Expensive and stopped tickets', waiting: 'Reading why tickets were expensive or had stopped…' },
};
// A service keeps an answer for ten seconds.
const ST_KEPT_MS = 11_000;

// A null seen set means no landing list has arrived. An empty list can seed an empty set.
const ST_LANDING_MS = 60_000;
const stLand: { seen: Set<string> | null; drawn: Set<string>; window: ReturnType<typeof setTimeout> | null; queued: Set<string> } = {
  seen: null, drawn: new Set(), window: null, queued: new Set(),
};

function openStats(): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'stats';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('stats').hidden = false;
  st.jobsAll = false;
  st.watcherAll = false;
  stRefresh();
  setHash();
  focusHeading('stats');
}

// Answers under way are dropped, and nothing reads again until the page opens. The open week ends with
// the page, so the page opens with its heading in sight.
function leaveStats(): void {
  for (const part of [st.delivery, st.jobs, st.watcher]) {
    part.load += 1;
    part.reading = false;
  }
  stForgetAgain();
  stLand.queued.clear();
  st.panel = null;
}

function stForgetAgain(): void {
  if (st.again !== null) {
    clearTimeout(st.again);
    st.again = null;
  }
}

// What a part shows for another key goes at once. Only its last read can still answer. compared: the part
// is one of the two whose weeks have to agree.
async function stRead<T>(part: StPart<T>, key: string, path: string, auto: boolean, compared = true): Promise<void> {
  if (compared) {
    stForgetAgain();
  }
  if (part.key !== key) {
    part.key = key;
    part.data = null;
    part.error = null;
  }
  part.load += 1;
  part.reading = true;
  part.auto = auto;
  const { load } = part;
  let data: T | null = null;
  let error: string | null = null;
  try {
    data = payload<T>(await getText(path));
  } catch (failure) {
    error = errorMessage(failure);
  }
  if (load !== part.load) {
    return;
  }
  part.reading = false;
  part.error = error;
  part.data = data ?? part.data;
  if (compared) {
    stSameWeek();
  }
  renderStats();
}

// The explanations are read whenever the jobs are.
function stReadPart(name: StPartName, auto = false): void {
  const workspace = state.filter === '' ? '' : `workspace=${encodeURIComponent(state.filter)}`;
  if (name === 'delivery') {
    void stRead(st.delivery, state.filter, `api/goals${workspace === '' ? '' : `?${workspace}`}`, auto);
    return;
  }
  const key = `${st.weeks} ${state.filter}`;
  const query = `weeks=${st.weeks}${workspace === '' ? '' : `&${workspace}`}`;
  if (name === 'jobs') {
    void stRead(st.jobs, key, `api/stats?${query}`, auto);
  }
  void stRead(st.watcher, key, `api/watcher?${query}`, false, false);
}

function loadStats(): void {
  stReadPart('delivery');
  stReadPart('jobs');
  renderStats();
}

function stRefresh(): void {
  loadStats();
  void loadChecks();
}

// The delivery answer has the weeks of both periods, so only the jobs and the explanations are read
// again.
function stChoosePeriod(weeks: 6 | 12): void {
  if (st.weeks === weeks) {
    return;
  }
  st.weeks = weeks;
  stReadPart('jobs');
  renderStats();
}

// The Monday of a local day of the service.
function stMonday(day: string): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const weekday = (new Date(Date.UTC(year, month - 1, date)).getUTCDay() + 6) % 7;
  return new Date(Date.UTC(year, month - 1, date - weekday)).toISOString().slice(0, 10);
}

// The page can stand open over a Monday, and then the delivery and the jobs can be of different weeks. The
// older part is read once more by itself when its service no longer keeps the old answer. The explanations
// come with every read of the jobs and are not compared.
function stSameWeek(): void {
  const { delivery, jobs } = st;
  if (delivery.data === null || jobs.data === null || delivery.reading || jobs.reading) {
    return;
  }
  const [week, other] = [stMonday(delivery.data.local_date), stMonday(jobs.data.period.to)];
  if (week === other) {
    delivery.auto = false;
    jobs.auto = false;
    return;
  }
  const older: StPartName = week < other ? 'delivery' : 'jobs';
  if (st[older].auto) {
    return;
  }
  stForgetAgain();
  st.again = setTimeout(() => {
    st.again = null;
    stReadPart(older, true);
    renderStats();
  }, ST_KEPT_MS);
}

// The chosen workspace is no longer registered and the bar went to All workspaces: the page follows. A
// panel that had the focus closes with it; the focus goes to the bar's choice, while there is one.
function statsWorkspaceGone(): void {
  const inPanel = byId('stats-view').querySelector('.gl-panel')?.contains(document.activeElement) === true;
  loadStats();
  if (inPanel) {
    const choice = byId('workspace-filter');
    if (choice.hidden) {
      focusHeading('stats');
    } else {
      choice.focus();
    }
  }
}

const stLandingKey = (row: LandingRow): string => JSON.stringify([row.workspace, row.ticket, row.created_at]);
const stShows = (workspace: string): boolean => state.filter === '' || state.filter === workspace;

// The first landing list seeds deduplication. Replays can redraw chips without a read.
// While Stats is open, new landings in the filter read its three parts again, at most once per minute.
function stLanded(text: string): void {
  const rows = payload<JobsPayload>(text).landings;
  const now = new Set((Array.isArray(rows) ? rows : []).map(stLandingKey));
  const drawn = stLand.drawn;
  stLand.drawn = now;
  if (now.size !== drawn.size || [...now].some((key) => !drawn.has(key))) {
    renderStats();
  }
  if (!Array.isArray(rows)) {
    return;
  }
  const seen = stLand.seen;
  stLand.seen = new Set([...(seen ?? []), ...rows.map(stLandingKey)]);
  if (seen === null || ui.screen !== 'stats') {
    return;
  }
  const fresh = rows.filter((row) => !seen.has(stLandingKey(row)) && stShows(row.workspace));
  if (fresh.length === 0) {
    return;
  }
  if (stLand.window === null) {
    stLandingRead();
  } else {
    fresh.forEach((row) => stLand.queued.add(row.workspace));
  }
}

// Read the three parts immediately and start a one-minute window. At the end,
// read again if Stats is open and a queued landing matches the workspace filter.
function stLandingRead(): void {
  stLand.queued.clear();
  stLand.window = setTimeout(() => {
    const due = ui.screen === 'stats' && [...stLand.queued].some(stShows);
    stLand.window = null;
    stLand.queued.clear();
    if (due) {
      stLandingRead();
    }
  }, ST_LANDING_MS);
  loadStats();
}

// The panel with a week's tickets

const statsPanelShown = (): boolean => ui.screen === 'stats' && st.panel !== null;

function openStatsPanel(week: string): void {
  st.panel = week;
  renderStats();
  stFind('panel-close')?.focus();
}

function closeStatsPanel(): void {
  const week = st.panel;
  st.panel = null;
  renderStats();
  stFind(`week-${week}`)?.focus();
}

// The page

const stFind = (key: string): HTMLElement | undefined => [...byId('stats-view').querySelectorAll<HTMLElement>('[data-st]')].find((node) => node.dataset.st === key);

// Where the focus goes when a redraw took away what had it, the first that is there: the heading of its
// part, or the summary of the disclosure that held it or that stands in for the part's card.
const ST_FOCUS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(run-|results-|sort-|jobs-all|scroll-jobs)/, ['st-jobs']], [/^(warn-|archived|rules|retry-jobs|st-warnings)/, ['st-warnings', 'rules']],
  [/^(prop-|st-proposals)/, ['st-proposals', 'prop-answered', 'st-watcher']], [/^(watch-|retry-watcher)/, ['st-watcher']],
  [/^(week-|panel-|scroll-|check-|cost$)/, ['tables']],
];
// The card that a control stands in, by its heading. Undefined outside the cards.
const stCardOf = (node: Element | null | undefined): string | undefined => node?.closest('.st-card')?.querySelector('h3')?.id;

// card: where the control stood before the redraw. While it stands there still, both scroll positions stay,
// also when it is out of sight. A control in another card, or what takes the focus in its place, can be far
// from it and comes into view. "Show all" goes with its click: the reader stays at the rows it added.
function stRefocus(key: string, card?: string): void {
  const instead = ST_FOCUS.find(([of]) => of.test(key))?.[1] ?? [];
  const node = [key, ...instead, 'title'].map(stFind).find((one) => one !== undefined);
  const stays = key === 'jobs-all' || key === 'watch-all' || (node?.dataset.st === key && stCardOf(node) === card);
  node?.focus({ preventScroll: stays });
}

// The dates of the period, by the newest answer.
function stDates(): string {
  const spans: Array<{ from: string; to: string }> = [];
  const { delivery, jobs } = st;
  const first = delivery.data?.overview.weeks[st.weeks - 1];
  if (delivery.data !== null && first !== undefined) {
    spans.push({ from: first.week, to: delivery.data.local_date });
  }
  if (jobs.data !== null) {
    spans.push(jobs.data.period);
  }
  const span = spans.sort((a, b) => b.to.localeCompare(a.to))[0];
  return span === undefined ? '' : `${glDay(span.from, span.from.slice(0, 4) !== span.to.slice(0, 4))} to ${glDay(span.to, true)}`;
}

// When the weekly delivery and the tickets on the page were read: one time when both show the same minute,
// otherwise each with its name, and with its day when the days differ. A part that is read again says so
// here, or in its own card after a failure.
function stReadTimes(): string {
  const parts = [{ name: 'weekly delivery', part: st.delivery }, { name: 'tickets', part: st.jobs }]
    .flatMap(({ name, part }) => (part.data === null ? [] : [{ name, at: localTime(part.data.generated_at).slice(0, 16), again: part.reading && part.error === null }]));
  const [first] = parts;
  if (first === undefined) {
    return '';
  }
  const again = parts.filter((part) => part.again);
  const together = parts.length === 2 && parts.every(({ at }) => at === first.at);
  const days = new Set(parts.map(({ at }) => at.slice(0, 10))).size > 1;
  const time = (at: string): string => `${days ? `on ${glDay(at.slice(0, 10), true)} ` : ''}at ${at.slice(11)}`;
  return [
    together ? `read at ${first.at.slice(11)}` : parts.map(({ name, at }) => `${name} read ${time(at)}`).join(' and '),
    ...(again.length === 0 ? [] : [`updating${again.length === parts.length ? '' : ` ${again[0]!.name}`}…`]),
  ].join(' · ');
}

function stHead(): HTMLElement {
  const head = el('div', 'st-head');
  const title = el('h2', 'st-title', 'Stats');
  title.setAttribute('tabindex', '-1');
  title.dataset.st = 'title';
  const period = el('span', 'seg2 st-period');
  period.setAttribute('role', 'group');
  period.setAttribute('aria-label', 'Period');
  for (const weeks of [6, 12] as const) {
    const node = button(st.weeks === weeks ? 'on' : '', `Last ${weeks} weeks`, { st: `weeks-${weeks}` });
    node.setAttribute('aria-pressed', String(st.weeks === weeks));
    node.addEventListener('click', () => stChoosePeriod(weeks));
    period.append(node);
  }
  const refresh = button('btn', 'Refresh', { st: 'refresh' });
  refresh.addEventListener('click', stRefresh);
  const tools = el('div', 'st-tools');
  tools.append(el('span', 'st-dates', [stDates(), stReadTimes()].filter((text) => text !== '').join(' · ')), period, refresh);
  head.append(title, tools);
  return head;
}

// How a part stands: it waits, or it failed. The explanations also say when they were read; the times of
// the other two stand in the head of the page.
function stStatus(name: StPartName): HTMLElement[] {
  const { data, error, reading } = st[name];
  const { title, waiting } = ST_PARTS[name];
  const read = name === 'watcher' ? st.watcher.data : null;
  const through = read === null ? '' : glDay(read.period.to, true);
  if (error !== null) {
    const card = el('div', 'card2 st-failed');
    card.dataset.part = name;
    const kept = data === null ? '' : read === null ? ' What shows is from the read before.' : ` What shows was read at ${localTime(read.generated_at).slice(0, 16)}, through ${through}.`;
    const retry = button('btn', 'Retry', { st: `retry-${name}` });
    retry.setAttribute('aria-label', `Retry: ${title}`);
    retry.addEventListener('click', () => {
      stReadPart(name);
      renderStats();
    });
    card.append(el('p', 'err-text fs13', `${title} could not be read (${error}).${kept}${reading ? ` ${data === null ? waiting : 'Updating…'}` : ''}`), retry);
    return [card];
  }
  if (data !== null && read === null) {
    return [];
  }
  const line = el('p', 'muted fs13 st-status', read === null ? waiting : `${title}, read through ${through} at ${localTime(read.generated_at).slice(11, 16)}${reading ? ' · Updating…' : ''}`);
  line.dataset.part = name;
  return [line];
}

// The parts of the cost, by the roles that have a price. The own steps of a workflow are recorded as
// last_review. The Codex gate has no price and stands in none.
const ST_COSTS: ReadonlyArray<{ name: string; roles: readonly StatsRole[] }> = [
  { name: 'Implement', roles: ['implementer'] }, { name: 'Plan checks', roles: ['task_check'] },
  { name: 'Reviews and own steps', roles: ['claude_review', 'last_review'] }, { name: 'Other costs', roles: ['simplify', 'digest', 'explanation', 'watcher'] },
];

interface StCost {
  name: string;
  usd: number;
  whole: boolean;
}

const stCosts = (data: StatsPayload): StCost[] => ST_COSTS.map(({ name, roles }) => {
  const rows = data.roles.filter((row) => roles.includes(row.role));
  return { name, usd: glSum(rows, (row) => row.cost_usd ?? 0), whole: rows.every((row) => row.complete) };
});
const stAmount = (usd: number, whole: boolean): string => `${whole ? '' : 'At least '}${stMoney(usd)}`;

// What the chosen period cost in the chosen workspace, and the share of Implement in it, which is known
// only when every part is. It comes with the runs, whose status below says the reason of a failure and has
// the Retry.
function stCostTile(): HTMLElement {
  const { data, reading } = st.jobs;
  const label = 'Cost at API prices';
  const span = `in ${st.weeks} weeks`;
  if (data === null) {
    return glTile(label, null, span, reading ? 'Reading…' : 'Not read');
  }
  const parts = stCosts(data);
  const whole = parts.every((part) => part.whole);
  const total = data.totals.cost_usd;
  const share = whole && total > 0 ? `${Math.round(parts[0]!.usd / total * 100)}%` : GL_UNKNOWN;
  return glTile(label, stAmount(total, whole), `${span} · Implement ${share}`);
}

function stCostTable(data: StatsPayload): HTMLElement {
  const table = stTable('cost', ['Part', 'Cost at API prices'], stCosts(data).map(({ name, usd, whole }) => [name, stAmount(usd, whole)]));
  return stDisclosure('cost', 'What the cost went on', table, el('p', 'muted fs13', 'Codex has no price and is not counted.'));
}

// The numbers of all jobs together but for their cost, which has a tile at the top of the page. A
// median without a job to count is told in words.
function stPeriodJobs(data: StatsPayload): HTMLElement {
  const { totals } = data;
  const { codex_tokens: tokens, jobs_finished: done, median_time_to_ready_s: ready, median_iterations: rounds } = totals;
  const section = stSection('Jobs in the period');
  const completed = done.completed ?? 0;
  if (data.jobs.length === 0 && tokens.input + tokens.output === 0 && done.total === 0) {
    section.append(el('p', 'muted fs13', 'No jobs in this period: their tokens and times show once one has run.'));
    return section;
  }
  section.append(stTiles(
    stTile('Codex gate tokens', stTokens(tokens.input + tokens.output), 'Input and output'),
    stTile('Jobs started', String(totals.jobs_started)),
    stTile('Jobs finished', String(done.total), `${done.pushed} pushed, ${done.aborted} aborted, ${done.failed} failed${completed > 0 ? `, ${completed} completed without a change` : ''}`),
    stTile('Median time to ready', ready === null ? 'None yet' : stDuration(ready), ready === null ? 'No job became ready in this period' : 'From start to ready'),
    stTile('Median review rounds', rounds === null ? 'None yet' : stCount(rounds), rounds === null ? 'No job was pushed in this period' : 'Of the pushed jobs'),
  ));
  return section;
}

// The checks with a name of their own. One without a row is named under the table.
const ST_CHECKS: ReadonlyArray<{ id: StatsReviewCheckRow['id']; name: string }> = [
  { id: 'codex_gate', name: 'Codex gate' }, { id: 'claude_review', name: 'Claude review' }, { id: 'claude_plan_check', name: 'Claude plan check' }, { id: 'codex_plan_check', name: 'Codex plan check' },
];

// Any other row is an own step that reads plans: plan_step, its ID and the vendor.
function stCheckName(id: StatsReviewCheckRow['id']): string {
  const step = id.slice(id.indexOf(':') + 1, id.lastIndexOf(':'));
  return ST_CHECKS.find((check) => check.id === id)?.name ?? `${wpHuman(step)} (${id.endsWith(':codex') ? 'plan, Codex' : 'plan'})`;
}

// The numbers of a check, or of one size or week of it.
type StCheckNumbers = Omit<StatsReviewCheckRow, 'id' | 'by_size' | 'by_week'>;

// An amount in words, or its share for each of the fixed findings.
function stCheckAmount(row: StCheckNumbers, amount: 'usd' | 'tokens' | 'seconds', findings = 1): string {
  const value = row[amount];
  if (value === null) {
    return 'Not known';
  }
  const share = value / findings;
  const words = amount === 'usd' ? stMoney(share) : amount === 'tokens' ? `${stTokens(share)} tokens` : stDuration(share);
  return `${row.at_least.includes(amount) ? 'At least ' : ''}${words}`;
}

// compared: the period has a round or a plan check with more than one reader, so the rows say what only
// one of them saw. cost: Codex has no dollars.
function stCheckCells(name: Node, row: StCheckNumbers, cost: 'usd' | 'tokens', compared: boolean): Array<string | Node> {
  const { runs, failed, serious, fixed, inferred, dropped, open, unknown, only } = row;
  const perFix = fixed === 0 ? 'Nothing fixed' : row[cost] === null && row.seconds === null ? 'Not known' : `${stCheckAmount(row, cost, fixed)} · ${stCheckAmount(row, 'seconds', fixed)}`;
  const alone = only === null ? 'Not compared' : only.low === only.high ? String(only.low) : `${only.low} to ${only.high}`;
  return [
    name, `${runs}${failed > 0 ? ` (${failed} failed)` : ''}`,
    `${serious}${open > 0 ? `, ${open} still open` : ''}${unknown > 0 ? `, ${unknown} with an unknown end` : ''}`,
    `${fixed}${inferred > 0 ? `, ${inferred} of them inferred` : ''}`, String(dropped),
    ...(compared ? [alone] : []), stCheckAmount(row, cost), stCheckAmount(row, 'seconds'), perFix,
  ];
}

const stSizeName = (size: StatsReviewCheckRow['by_size'][number]['size']): string => (size === null ? 'No size recorded' : `${wpHuman(size)} tickets`);

// The row of a check, whose name opens and closes the rows of its sizes and weeks right under it.
function stCheckRows(row: StatsReviewCheckRow, compared: boolean): Array<Array<string | Node>> {
  const { id, by_size: sizes, by_week: weeks } = row;
  const key = `check-${id}`;
  const open = st.open.has(key);
  const cost = id === 'codex_gate' || id === 'codex_plan_check' || id.endsWith(':codex') ? 'tokens' : 'usd';
  const name = button('grphead st-check', stCheckName(id), { st: key });
  name.setAttribute('aria-expanded', String(open));
  name.addEventListener('click', () => {
    if (open) {
      st.open.delete(key);
    } else {
      st.open.add(key);
    }
    renderStats();
    stFind(key)?.focus({ preventScroll: true });
  });
  const parts = [...sizes.map((part) => ({ part, title: stSizeName(part.size) })), ...weeks.map((part) => ({ part, title: `Week of ${glDay(part.week)}` }))];
  return [stCheckCells(name, row, cost, compared), ...(open ? parts : []).map(({ part, title }) => stCheckCells(el('span', 'st-part', title), part, cost, compared))];
}

// How much was read by more than one reader, and what the range of a row then says.
function stComparedLine(rounds: number, plans: number): string {
  const read = [
    ...(rounds > 0 ? [`Both reviews read ${counted(rounds, 'round')}.`] : []),
    ...(plans > 0 ? [`${counted(plans, 'plan check')} had more than one reader.`] : []),
  ];
  return read.length === 0 ? 'Nothing in this period was read by more than one reader, so what only one of them saw is not known.'
    : [...read, 'The lower number counts findings at places where the others found nothing serious, the higher one adds those that they may have described in other words.'].join(' ');
}

// What the two reviews and the readers of plans found, what became of it and what it cost. A review or
// a plan check without records in the period has no row and is named below the table.
function stReviewChecks(data: StatsPayload): HTMLElement {
  const { reviews_and_checks: rows, rounds_compared: rounds, plan_checks_compared: plans } = data;
  const compared = rounds + plans > 0;
  const section = stSection('Reviews and checks');
  if (rows.length === 0) {
    section.append(el('p', 'muted fs13', 'No review or check has a record in this period.'));
    return section;
  }
  const without = ST_CHECKS.filter(({ id }) => !rows.some((row) => row.id === id)).map(({ name }) => name);
  section.append(
    stTable('checks', ['Check', 'Runs', 'Serious findings', 'Fixed', 'Dropped or left', ...(compared ? ['Only this one saw'] : []), 'Cost', 'Time', 'Cost per fix'], rows.flatMap((row) => stCheckRows(row, compared))),
    ...(without.length === 0 ? [] : [el('p', 'muted fs13', `No records in this period: ${without.join(', ')}.`)]),
    el('p', 'muted fs13', 'Serious means blocker or major. Inferred means that a later version was read and nobody raised the finding again.'),
    el('p', 'muted fs13', stComparedLine(rounds, plans)),
    el('p', 'muted fs13', 'Defects found after a landing stand under Weekly delivery, in the column Recorded linked bugs. Only those count that somebody linked with a ticket, and they do not say which check missed them.'),
  );
  return section;
}

// The runs that completed without a change, apart from the weekly delivery, which counts landed tickets.
function stCompletedRuns(data: StatsPayload): HTMLElement[] {
  const { completed_runs: runs } = data;
  if (runs === undefined) {
    return [];
  }
  const { weeks, median_elapsed_s: elapsed, cost_usd: cost, cost_complete: whole } = runs;
  const section = stSection('Completed without a change');
  section.append(
    el('p', 'fs13', [
      `${counted(weeks.reduce((total, { count }) => total + count, 0), 'run')} completed without a change.`,
      elapsed === null ? 'No completion time could be measured.' : `Median time from Start to completion was ${stDuration(elapsed)}.`,
      cost === null ? 'No cost was recorded.' : `Measured cost was ${whole ? '' : 'at least '}${stMoney(cost)}.`,
    ].join(' ')),
    stTable('completed', ['Week starting', 'Completed runs'], weeks.map(({ week, count }) => [week, String(count)])),
  );
  return [section];
}

function stNotes(data: StatsPayload): HTMLElement[] {
  const { notes } = data;
  const scan = notes.truncated > 0 || notes.unreadable > 0 || notes.events_skipped > 0;
  const lines = [
    ...(scan ? ['What the whole scan of the jobs left out, whatever the period:'] : []),
    ...(notes.truncated > 0 ? [`Only the newest 1000 jobs are counted; ${notes.truncated} older ones are left out.`] : []),
    ...(notes.unreadable > 0 ? [`${notes.unreadable} files could not be read and are left out.`] : []),
    ...(notes.events_skipped > 0 ? [`${notes.events_skipped} event logs are too large to read; their tokens and time to ready are missing.`] : []),
    ...(notes.digest_excluded ? ['Digests and the watcher\'s proposals have no workspace and are not counted here.'] : []),
  ];
  if (lines.length === 0) {
    return [];
  }
  const section = stSection('Notes', 'st-notes');
  for (const line of lines) {
    section.append(el('p', 'muted fs13', line));
  }
  return [section];
}

// Which disclosures stand open, read from the page. The browser tells of a click on one in an event
// that comes later, and a redraw in between would undo the click. True: the numbers were closed.
function stReadOpen(): boolean {
  const had = st.open.has('tables');
  for (const details of byId('stats-view').querySelectorAll<HTMLDetailsElement>('details')) {
    if (details.open) {
      st.open.add(details.dataset.more!);
    } else {
      st.open.delete(details.dataset.more!);
    }
  }
  return had && !st.open.has('tables');
}

function stNumbers(content: readonly Node[]): HTMLElement {
  const details = el('details', 'st-numbers');
  details.dataset.more = 'tables';
  details.open = st.open.has('tables');
  // The week's panel closes with the numbers. The event of a disclosure that a redraw replaced says
  // nothing about the one that stands.
  details.addEventListener('toggle', () => {
    if (!byId('stats-view').contains(details)) {
      return;
    }
    if (details.open) {
      stReadOpen();
    } else if (st.open.has('tables')) {
      renderStats();
    }
  });
  const summary = el('summary', '', 'All the numbers as tables');
  summary.dataset.st = 'tables';
  const inner = el('div', 'st-numbers-body');
  inner.append(...content);
  details.append(summary, inner);
  return details;
}

// The open week, while the disclosure with its row is open and the period has it.
function stPanelWeek(shown: readonly GoalsOverviewWeek[]): GoalsWeek | undefined {
  if (st.panel === null || !st.open.has('tables') || !shown.some((week) => week.week === st.panel)) {
    return undefined;
  }
  return st.delivery.data?.weeks.find((week) => week.week === st.panel && week.tickets.length > 0);
}

function renderStats(): void {
  if (ui.screen !== 'stats') {
    return;
  }
  const page = byId('stats-view');
  const closed = stReadOpen();
  st.proposals = st.watcher.data === null ? st.proposals : st.watcher.data.proposals;
  const { delivery: { data: delivery }, jobs: { data: jobs } } = st;
  // The answer lists the Mondays newest first.
  const shown = delivery?.overview.weeks.slice(0, st.weeks) ?? [];
  const body = el('div', 'st-body');
  const tiles = stTiles(stCostTile(), ...(delivery === null ? [] : glTiles(delivery)));
  tiles.classList.add('gl-tiles');
  const warnings = jobs === null ? [] : stWarnings(jobs);
  // The status of a part stands under the tiles, so the tile of the cost keeps its place.
  body.append(stHead(), tiles, ...stStatus('delivery'), ...stStatus('jobs'), ...warnings, ...(delivery === null ? [] : glCharts(delivery, shown)));
  if (delivery !== null || jobs !== null) {
    body.append(stFolds(
      stNumbers([
        ...(jobs === null ? [] : [stPeriodJobs(jobs), stReviewChecks(jobs), ...stCompletedRuns(jobs)]), ...(delivery === null ? [] : glDetails(delivery, shown)),
        ...(jobs === null ? [] : [stCostTable(jobs)]),
      ]),
      ...(jobs === null || warnings.length > 0 ? [] : stWarningFolds(jobs)),
    ));
  }
  body.append(...wtCards(), ckStatsRow(), ...(jobs === null ? [] : [stJobs(jobs), ...stNotes(jobs)]));
  const week = stPanelWeek(shown);
  if (week === undefined) {
    st.panel = null;
  }

  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.st : undefined;
  const card = stCardOf(active);
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const inPanel = page.querySelector('.gl-panel-body')?.scrollTop ?? 0;
  const panelWas = page.querySelector<HTMLElement>('.gl-panel')?.dataset.week;
  const sideways = new Map([...page.querySelectorAll<HTMLElement>('.st-scroll')].map((box) => [box.dataset.st, box.scrollLeft]));
  const wrap = el('div', 'form2');
  wrap.append(body);
  page.replaceChildren(...(week === undefined ? [wrap] : [wrap, glPanel(week)]));
  wrap.scrollTop = scroll;
  for (const box of page.querySelectorAll<HTMLElement>('.st-scroll')) {
    box.scrollLeft = sideways.get(box.dataset.st) ?? 0;
  }
  const panel = page.querySelector('.gl-panel-body');
  if (panel !== null && panelWas === week?.week) {
    panel.scrollTop = inPanel;
  }
  if (closed) {
    stRefocus('tables');
  } else if (focused !== undefined) {
    stRefocus(focused, card);
  }
}
