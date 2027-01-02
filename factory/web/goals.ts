// goals.js, draws the weekly delivery on the page of Stats: its tiles, charts and tables, and the
// panel with a week's tickets. The page, its period and its reads are in stats-page.js.
'use strict';

const GL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function glDay(week: string, year = false): string {
  const [y, m, d] = week.split('-').map(Number) as [number, number, number];
  return `${d} ${GL_MONTHS[m - 1]}${year ? ` ${y}` : ''}`;
}
const glHours = (hours: number): string => `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`;
const glRatio = (value: number): string => value.toFixed(2);
const glTime = (ts: string | null): string => (ts === null ? 'unknown' : localTime(ts).slice(0, 16));
const glTotal = (week: GoalsOverviewWeek): number => week.factory.completed + week.product.completed;
const glActionCount = (actions: GoalsActions): number => actions.say + actions.settle + actions.accept + actions.quick_fix;
// A week's or a ticket's actions with how many of them the log gives to whom.
type GlSent = Pick<GoalsTicket, 'actions' | 'actions_user' | 'actions_chat'>;
const glUnrecorded = (row: GlSent): number => glActionCount(row.actions) - row.actions_user - row.actions_chat;
// Nobody can ask for a quick fix, so the page names them only where there were some.
const glQuick = (actions: GoalsActions, before: string): string => (actions.quick_fix > 0 ? `${before}${counted(actions.quick_fix, 'quick fix', 'quick fixes')}` : '');
const glUnrecordedText = (row: GlSent, before: string): string => (glUnrecorded(row) > 0 ? `${before}${glUnrecorded(row)} not recorded` : '');
const glSendersText = (row: GlSent): string => `${row.actions_user} yours, ${row.actions_chat} the coordinator's${glUnrecordedText(row, ', ')}`;
const glKinds = (actions: GoalsActions): string => `${actions.say} messages, ${actions.settle} settled, ${actions.accept} accepts${glQuick(actions, ', ')}`;

// Null coverage means no tickets landed. Zero means none of them have both points and a value.
function glSeries(series: GoalsSeries | GoalsIntervalSeries, format: (value: number) => string): HTMLElement {
  const cell = el('div');
  if (series.per_point !== null) {
    cell.append(el('div', '', `${format(series.per_point)} / pt`));
  }
  if (series.covered === null) {
    return cell;
  }
  const notes = [`${stCount(series.points)} pt`, `${Math.round(series.covered * 100)}% covered`];
  if ('estimated' in series && series.estimated > 0) {
    notes.push(`${series.estimated} estimated`);
  }
  if (series.partial > 0) {
    notes.push(`${series.partial} partial`);
  }
  if (series.unknown > 0) {
    notes.push(`${series.unknown} unknown`);
  }
  if (series.unpointed > 0) {
    notes.push(`${series.unpointed} without points`);
  }
  cell.append(el('div', 'muted fs12', notes.join(' · ')));
  return cell;
}

function glMeasure(measure: GoalsMeasure, format: (value: number) => string): string {
  if (measure.value === null) {
    return 'unknown';
  }
  return measure.unknown > 0 ? `${format(measure.value)} (partial, ${measure.unknown} unknown)` : format(measure.value);
}

const glActions = (actions: GoalsActions): string => `${actions.say} / ${actions.settle} / ${actions.accept}${glQuick(actions, ' · ')}`;
const glSendersCell = (row: GlSent): string => `${row.actions_user} / ${row.actions_chat}${glUnrecordedText(row, ' · ')}`;
const glFindings = (known: number, unknown: number): string => (unknown > 0 ? `${known} (partial, ${unknown} unknown)` : String(known));
const glAnswers = (source: GoalsResponseSource): string =>
  `${source.answered} · ${source.duration.value === null ? 'time unavailable' : glMeasure(source.duration, stDuration)}`;
function glWeekAnswers(source: GoalsWeekResponseSource): HTMLElement {
  const cell = el('div');
  cell.append(el('div', '', `${source.answered} · mean ${source.mean_s === null ? 'unavailable' : stDuration(source.mean_s)}`), glSeries(source.duration, stDuration));
  return cell;
}
const glHumanFindings = (week: GoalsWeek): string => {
  const { findings, covered, pending, gaps } = week.human_mr_findings;
  return `${findings} known · ${covered}/${week.completed} covered · ${pending} pending · ${gaps} gaps`;
};
const glLinkedBugs = (week: GoalsWeek): string => {
  const { known, merge_time_known: dated, link_gaps: gaps, maturity } = week.recorded_linked_bugs;
  return `${known} known · ${dated}/${week.completed} merge times known · ${gaps} link gaps · ${maturity}`;
};
// Without a recorded first write, the first plan check supplies an estimate.
const glFirstWrite = (ticket: GoalsTicket): string =>
  (ticket.first_write !== null && ticket.first_write_estimated ? `${glTime(ticket.first_write)} (estimated: first plan check)` : glTime(ticket.first_write));
const glApprovals = (ticket: GoalsTicket): string => (ticket.plan_approval_count === 0 ? '0' : `${ticket.plan_approval_count} (${ticket.plan_approval_times.map(glTime).join(', ')})`);

// Leave room to the right of the plot for end labels, and above it for a value in a larger font.
const [GL_X1, GL_Y0, GL_Y1] = [500, 26, 196];

// Where the plot begins: right of its longest tick. A narrow chart has letters of 19 units (app.css), in
// which a digit of a wide system font takes 12.2 and the point 6.1.
function glLeft(ticks: readonly string[]): number {
  const widths = ticks.map((tick) => [...tick].reduce((sum, char) => sum + (char === '.' ? 6.1 : 12.2), 0));
  return Math.max(48, Math.ceil(Math.max(...widths)) + 10);
}

// Aim for three intervals with rounded steps. Keep a positive axis for an empty chart.
function glTicks(max: number): number[] {
  const goal = max > 0 ? max / 3 : 1;
  const power = 10 ** Math.floor(Math.log10(goal));
  const step = [1, 2, 2.5, 3, 5, 10].map((one) => one * power).find((one) => one >= goal) ?? 10 * power;
  const count = Math.max(1, Math.ceil(max / step - 1e-9));
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toFixed(6)));
}

// Up to six weeks have a date each. With more, every second week has one, counted from the newest, so
// that the dates do not touch; the tooltip names each week.
function glFrame(title: string, weeks: readonly string[], max: number): { svg: SVGElement; x: (index: number) => number; slot: number; y: (value: number) => number } {
  const svg = svgEl('svg', { viewBox: '0 0 600 220', width: '100%', role: 'img', 'aria-label': title, class: 'st-svg gl-svg' });
  const ticks = glTicks(max);
  const top = ticks.at(-1)!;
  const left = glLeft(ticks.map(String));
  const y = (value: number): number => GL_Y1 - (value / top) * (GL_Y1 - GL_Y0);
  for (const tick of ticks) {
    svg.append(svgEl('line', { x1: left, x2: GL_X1, y1: y(tick), y2: y(tick), class: 'gl-grid' }));
    svg.append(svgEl('text', { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end', class: 'st-axis' }, String(tick)));
  }
  const slot = (GL_X1 - left) / Math.max(1, weeks.length);
  const x = (index: number): number => left + slot * (index + 0.5);
  const every = weeks.length > 6 ? 2 : 1;
  weeks.forEach((week, index) => {
    if ((weeks.length - 1 - index) % every === 0) {
      svg.append(svgEl('text', { x: x(index).toFixed(1), y: 214, 'text-anchor': 'middle', class: 'st-axis gl-date' }, glDay(week)));
    }
  });
  return { svg, x, slot, y };
}

function glBar(x: number, width: number, top: number, bottom: number, rounded: boolean, className: string): SVGElement {
  const r = rounded ? Math.min(4, (bottom - top) / 2, width / 2) : 0;
  const d = `M${x.toFixed(1)},${bottom.toFixed(1)}V${(top + r).toFixed(1)}`
    + (r > 0 ? `Q${x.toFixed(1)},${top.toFixed(1)} ${(x + r).toFixed(1)},${top.toFixed(1)}H${(x + width - r).toFixed(1)}Q${(x + width).toFixed(1)},${top.toFixed(1)} ${(x + width).toFixed(1)},${(top + r).toFixed(1)}` : `H${(x + width).toFixed(1)}`)
    + `V${bottom.toFixed(1)}Z`;
  return svgEl('path', { d, class: className });
}

// Give the whole week a hover target so a week without marks still has a tooltip.
function glSlot(svg: SVGElement, x: number, slot: number, tip: string): SVGElement {
  const group = svgEl('g', { class: 'gl-week' });
  group.append(svgEl('title', {}, tip), svgEl('rect', { x: (x - slot / 2).toFixed(1), y: GL_Y0, width: slot.toFixed(1), height: GL_Y1 - GL_Y0, class: 'gl-hit' }));
  svg.append(group);
  return group;
}

// above stands between the title and the drawing.
function glChart(id: string, title: string, above: readonly Node[], drawing: Node): HTMLElement {
  const box = el('div', 'st-chart gl-chart');
  box.dataset.chart = id;
  box.append(el('h4', '', title), ...above, drawing);
  return box;
}

function glLegend(items: ReadonlyArray<[string, string]>): HTMLElement {
  const legend = el('div', 'st-legend');
  for (const [className, name] of items) {
    const item = el('span', 'st-key');
    item.append(el('span', className), document.createTextNode(name));
    legend.append(item);
  }
  return legend;
}

// The two groups of the charts: name in a legend, where in a sentence.
const GL_GROUPS = { factory: { name: 'software-factory', where: 'in software-factory' }, product: { name: 'Other workspaces', where: 'in other workspaces' } } as const;
const glSplit = (week: GoalsOverviewWeek): string => `${week.factory.completed} ${GL_GROUPS.factory.where}, ${week.product.completed} ${GL_GROUPS.product.where}`;

function glLandedChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = 'Landed tickets per week';
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map(glTotal)));
  const width = Math.min(40, slot * 0.6);
  weeks.forEach((week, index) => {
    const group = glSlot(svg, x(index), slot, `Week of ${glDay(week.week)}: ${glTotal(week)} landed, ${glSplit(week)}`);
    const left = x(index) - width / 2;
    const factoryTop = y(week.factory.completed);
    if (week.factory.completed > 0) {
      group.append(glBar(left, width, factoryTop, GL_Y1, week.product.completed === 0, 'gl-factory'));
    }
    if (week.product.completed > 0) {
      const bottom = week.factory.completed > 0 ? factoryTop - 2 : GL_Y1;
      group.append(glBar(left, width, Math.min(bottom - 1, y(glTotal(week)) - (week.factory.completed > 0 ? 2 : 0)), bottom, true, 'gl-product'));
    }
  });
  const last = weeks.at(-1);
  if (last !== undefined) {
    svg.append(svgEl('text', { x: x(weeks.length - 1).toFixed(1), y: (y(glTotal(last)) - 6).toFixed(1), 'text-anchor': 'middle', class: 'gl-value' }, String(glTotal(last))));
  }
  return glChart('landed', title, [glLegend([['gl-swatch gl-factory', GL_GROUPS.factory.name], ['gl-swatch gl-product', GL_GROUPS.product.name]])], svg);
}

// The parts of a week's bar, from the bottom up. The legend always has all three, so that a colour
// means the same in every period.
const GL_SENDER_PARTS: ReadonlyArray<{ name: string; className: string; count: (row: GlSent) => number }> = [
  { name: 'The coordinator\'s', className: 'gl-by-chat', count: (row) => row.actions_chat },
  { name: 'Yours', className: 'gl-by-user', count: (row) => row.actions_user },
  { name: 'Not recorded', className: 'gl-by-unrecorded', count: glUnrecorded },
];

function glActionsChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = GL_TILES.actions;
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map((week) => week.actions_per_task ?? 0)));
  const width = Math.min(40, slot * 0.6);
  let latest = -1;
  weeks.forEach((week, index) => {
    const value = week.actions_per_task;
    const total = glActionCount(week.actions);
    const tip = value === null ? `Week of ${glDay(week.week)}: no ticket landed`
      : `Week of ${glDay(week.week)}: ${glRatio(value)} per landed ticket · ${total} actions: ${glSendersText(week)} · ${glKinds(week.actions)}${week.actions_partial > 0 ? ` · ${counted(week.actions_partial, 'ticket')} with partial counts` : ''}`;
    const group = glSlot(svg, x(index), slot, tip);
    if (value === null) {
      return;
    }
    latest = index;
    // Each part ends at its share of the week's value, with a gap of 2 to the one above. A smaller part
    // still shows, 1 high: those below leave it room, so that the bar ends at the week's value. In a low
    // bar both shrink with its height: together they take less than half of it, the shares the rest.
    const parts = GL_SENDER_PARTS.filter((part) => part.count(week) > 0);
    const least = Math.min(1, (GL_Y1 - y(value)) / (6 * parts.length));
    let sum = 0;
    let bottom = GL_Y1;
    parts.forEach((part, place) => {
      sum += part.count(week);
      const above = parts.length - 1 - place;
      const top = Math.min(bottom - least, Math.max(y((value * sum) / total), y(value) + 3 * least * above));
      group.append(glBar(x(index) - width / 2, width, top, bottom, above === 0, part.className));
      bottom = top - 2 * least;
    });
  });
  if (latest >= 0) {
    const value = weeks[latest]!.actions_per_task!;
    svg.append(svgEl('text', { x: x(latest).toFixed(1), y: (y(value) - 6).toFixed(1), 'text-anchor': 'middle', class: 'gl-value' }, glRatio(value)));
  }
  const partial = weeks.reduce((total, week) => total + week.actions_partial, 0);
  const lede = el('p', 'muted fs12 gl-lede', `Messages, settled findings and accepts.${partial > 0 ? ` ${counted(partial, 'ticket')} of these weeks ${partial === 1 ? 'has' : 'have'} partial counts: actions before they were recorded one by one.` : ''}`);
  return glChart('actions', title, [lede, glLegend(GL_SENDER_PARTS.map((part) => [`gl-swatch ${part.className}`, part.name]))], svg);
}

function glTimePlot(group: 'factory' | 'product', weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const plot = el('div', 'gl-plot');
  plot.dataset.plot = group;
  const { name, where } = GL_GROUPS[group];
  plot.append(el('h5', '', name));
  if (group === 'product') {
    plot.append(el('p', 'muted fs12 gl-lede', 'They wait for your review and merge, so they land later.'));
  }
  const lines: Array<{ key: 'median_start_to_landed_h' | 'median_start_to_ready_h'; name: string; className: string }> = [
    { key: 'median_start_to_landed_h', name: 'to landed', className: 'gl-landed' },
    { key: 'median_start_to_ready_h', name: 'to Review', className: 'gl-ready' },
  ];
  const known = weeks.flatMap((week) => lines.map((line) => week[group][line.key])).filter((value): value is number => value !== null);
  if (known.length === 0) {
    plot.append(el('p', 'muted fs13 gl-lede', `No ticket landed ${where} in these weeks with a valid time from its first Start.`));
    return plot;
  }
  const { svg, x, slot, y } = glFrame(`Median hours from Start, tickets ${where}`, weeks.map((week) => week.week), Math.max(0, ...known));
  weeks.forEach((week, index) => {
    const { completed, median_start_to_landed_h: landed, median_start_to_ready_h: ready } = week[group];
    glSlot(svg, x(index), slot, completed === 0 ? `Week of ${glDay(week.week)}: no ticket landed ${where}`
      : `Week of ${glDay(week.week)}: ${counted(completed, 'ticket')} ${where} · median ${landed === null ? 'unknown' : glHours(landed)} to landed, ${ready === null ? 'unknown' : glHours(ready)} to Review`);
  });
  const ends: Array<{ y: number; x: number; hours: string; name: string }> = [];
  for (const line of lines) {
    const values = weeks.map((week) => week[group][line.key]);
    // Start a new path segment after missing data to keep the gap visible.
    const path = values.map((value, index) => (value === null ? '' : `${index > 0 && values[index - 1] !== null ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`)).join('');
    if (path !== '') {
      svg.append(svgEl('path', { d: path, class: `gl-line gl-${group} ${line.className}` }));
    }
    const points = values.flatMap((value, index) => (value === null ? [] : [{ index, value }]));
    for (const { index, value } of points) {
      svg.append(svgEl('circle', { cx: x(index).toFixed(1), cy: y(value).toFixed(1), r: 4, class: `gl-dot gl-${group} ${line.className}` }));
    }
    const end = points.at(-1);
    if (end !== undefined) {
      ends.push({ x: x(end.index) + 10, y: y(end.value) + 4, hours: glHours(end.value), name: ` ${line.name}` });
    }
  }
  // Leave vertical space between nearby end labels, above the dates.
  if (ends.length === 2 && Math.abs(ends[0]!.y - ends[1]!.y) < 20) {
    const [upper, lower] = ends[0]!.y <= ends[1]!.y ? [ends[0]!, ends[1]!] : [ends[1]!, ends[0]!];
    lower.y = Math.min(upper.y + 20, GL_Y1);
    upper.y = lower.y - 20;
  }
  for (const end of ends) {
    // A narrow chart shows the hours alone: the legend tells the lines apart.
    const label = svgEl('text', { x: end.x.toFixed(1), y: end.y.toFixed(1), class: 'gl-value' });
    label.append(svgEl('tspan', {}, end.hours), svgEl('tspan', { class: 'gl-end-name' }, end.name));
    svg.append(label);
  }
  plot.append(glLegend([[`gl-swatch-line gl-${group}`, 'to landed'], [`gl-swatch-line gl-dashed gl-${group}`, 'to Review']]), svg);
  return plot;
}

function glTimeChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const plots = el('div', 'gl-plots');
  plots.append(glTimePlot('factory', weeks), glTimePlot('product', weeks));
  const chart = glChart('time', 'Median hours from Start', [], plots);
  chart.classList.add('gl-time');
  return chart;
}

const glSpan = (weeks: number): string => (weeks === 6 ? 'six' : 'twelve');

// shown is newest first. The charts read it oldest first.
function glCharts(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement[] {
  if (data.weeks.length === 0) {
    const card = el('div', 'card2');
    card.append(el('p', 'fs13', `No recorded landings${data.workspace === null ? '' : ` in ${data.workspace}`} yet: the charts fill in once a ticket lands.`));
    return [card];
  }
  const oldest = [...shown].reverse();
  const charts = el('div', 'st-charts gl-charts');
  charts.append(glLandedChart(oldest), glActionsChart(oldest), glTimeChart(oldest));
  return [...(shown.some((week) => glTotal(week) > 0) ? [] : [el('p', 'fs13 gl-empty', glNoneLanded(data, shown))]), charts];
}

// Why a whole period shows nothing.
const glNoneLanded = (data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): string => {
  const where = data.workspace === null ? '' : ` in ${data.workspace}`;
  return data.weeks.length === 0 ? `No ticket has a recorded landing${where} yet: a week fills in once one lands.`
    : `No tickets landed${where} in these ${glSpan(shown.length)} weeks${shown.length < data.overview.weeks.length && data.overview.weeks.some((week) => glTotal(week) > 0) ? ': the last twelve weeks have some' : ''}.`;
};

// What a tile shows for a value that nobody knows.
const GL_UNKNOWN = '–';

// Without a value (null) the tile stays and shows `missing` in its place, muted.
function glTile(label: string, value: string | null, line: string, missing = GL_UNKNOWN): HTMLElement {
  const tile = stTile(label, value ?? missing, line);
  tile.classList.toggle('gl-unknown', value === null);
  return tile;
}

// The names of the four weekly tiles, which the details below give their figures under. The chart of
// the actions has the same name as their tile.
const GL_TILES = { landed: 'Landed tickets', actions: 'Actions per landed ticket', cost: 'Cost per point', time: 'From Start to landing' } as const;

// The four weekly tiles compare this week so far with the last week up to the same day and time,
// whatever the period.
function glTiles(data: GoalsPayload): HTMLElement[] {
  const [current] = data.overview.weeks;
  if (current === undefined) {
    return [];
  }
  const last = data.overview.last_week_by_now;
  const tile = (label: string, value: number | null, before: number | null, format: (value: number) => string): HTMLElement =>
    glTile(label, value === null ? null : format(value), `this week · ${before === null ? GL_UNKNOWN : format(before)} last week`);
  return [
    glTile(GL_TILES.landed, String(glTotal(current)), `this week · ${last.completed} last week by now`),
    tile(GL_TILES.actions, current.actions_per_task, last.actions_per_task, glRatio),
    tile(GL_TILES.cost, current.claude_usd.per_point, last.cost_per_point, stMoney),
    tile(GL_TILES.time, current.factory.median_start_to_landed_h, last.factory_median_start_to_landed_h, glHours),
  ];
}

function glItem(name: string, text: string): HTMLElement {
  const item = el('li');
  item.append(el('span', 'gl-item-name', `${name}.`), document.createTextNode(` ${text}`));
  return item;
}

// What the four tiles are made of, and for one without a number what would supply it. The figures of
// a known cost per point stand in the cell of this week (glCostCell).
function glThisWeek(data: GoalsPayload): HTMLElement[] {
  const [current] = data.overview.weeks;
  if (current === undefined) {
    return [];
  }
  const total = glTotal(current);
  const none = (supplies: string): string => `No ticket has landed this week so far: the first one${supplies} supplies this.`;
  const pointed = data.weeks.find((week) => week.week === current.week)?.pointed ?? 0;
  const { completed, median_start_to_landed_h: hours, median_start_to_ready_h: ready } = current.factory;
  return [
    glItem(GL_TILES.landed, `${glSplit(current)}.`),
    glItem(GL_TILES.actions, current.actions_per_task === null ? none('')
      : `${glActionCount(current.actions)} in all: ${glSendersText(current)}; ${glKinds(current.actions)}${current.actions_partial > 0 ? `; ${current.actions_partial} of ${counted(total, 'ticket')} with partial counts` : ''}.`),
    ...(current.claude_usd.per_point !== null ? [] : [glItem(GL_TILES.cost, total === 0 ? none(' with points and a recorded cost')
      : pointed === 0 ? 'No ticket that landed this week so far has points: points in its plan at Start supply this.'
        : 'No ticket with points that landed this week so far has a recorded cost: the usage of its runs supplies this.')]),
    glItem(GL_TILES.time, hours !== null ? `The median of the tickets in software-factory${ready === null ? '' : `; to Review ${glHours(ready)}`}.`
      : completed === 0 ? 'No ticket has landed in software-factory this week so far: the first one supplies this.'
        : 'No ticket that landed in software-factory this week so far has a valid time from its first Start: one that has supplies this.'),
  ];
}

const glSum = <T>(rows: readonly T[], read: (row: T) => number): number => rows.reduce((total, row) => total + read(row), 0);

// Budget calibration has a landing window of its own, so its values stay apart from the measures of
// the shown weeks.
function glMeasures(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): { measured: HTMLElement[]; calibrated: HTMLElement[]; missing: HTMLElement[] } {
  const measured: HTMLElement[] = [];
  const calibrated: HTMLElement[] = [];
  const missing: HTMLElement[] = [];
  const filled = shown.filter((week) => glTotal(week) > 0);
  const weeks = filled.map((week) => data.weeks.find((row) => row.week === week.week)).filter((week): week is GoalsWeek => week !== undefined);
  const tickets = weeks.flatMap((week) => week.tickets);

  for (const [key, name, end] of [['to_merge', 'Time from the first plan to landing', 'landed_at'], ['to_ready', 'Time from the first plan to ready', 'first_ready']] as const) {
    const series = filled.map((week) => week[key]);
    const usable = glSum(series, (one) => one.tasks + one.unpointed);
    const points = glSum(series, (one) => one.points);
    const estimated = glSum(series, (one) => one.estimated);
    const noWrite = tickets.filter((ticket) => ticket.first_write === null).length;
    const noEnd = tickets.filter((ticket) => ticket.first_write !== null && ticket[end] === null).length;
    const backwards = tickets.filter((ticket) => ticket.first_write !== null && ticket[end] !== null && (key === 'to_merge' ? ticket.to_merge_s : ticket.to_ready_s) === null).length;
    const reasons = [
      noWrite > 0 ? `${counted(noWrite, 'ticket')} without a recorded first plan write or a stored plan check (the factory records a write of the plan; a plan check stands in for an older one)` : '',
      noEnd > 0 ? `${counted(noEnd, 'ticket')} never ready` : '', backwards > 0 ? `${counted(backwards, 'ticket')} whose first write comes after its end` : '',
    ].filter((text) => text !== '');
    if (usable > 0) {
      const parts = [points > 0 ? `${stDuration(glSum(series, (one) => one.sum) / points)} per point over ${counted(glSum(series, (one) => one.tasks), 'ticket')} with points` : 'no ticket with points has one yet'];
      parts.push(`${usable} usable ${usable === 1 ? 'duration' : 'durations'}${estimated > 0 ? `, ${estimated} estimated from the first plan check` : ''}`);
      measured.push(glItem(name, `${[...parts, ...reasons].join('; ')}.`));
    } else if (filled.length > 0) {
      missing.push(glItem(name, `No ticket of these weeks has a usable duration${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}.`));
    }
  }

  // Zero Claude cost counts as measured.
  const usd = filled.map((week) => week.claude_usd);
  const usdPoints = glSum(usd, (one) => one.points);
  const pointedTasks = glSum(weeks, (week) => week.pointed);
  if (filled.some((week) => week.claude_usd.per_point !== null) && usdPoints > 0) {
    const codexPoints = glSum(weeks, (week) => week.codex_tokens.points);
    const unpointed = glSum(usd, (one) => one.unpointed);
    const unknown = glSum(usd, (one) => one.unknown);
    measured.push(glItem('Claude cost per story point', `${stMoney(glSum(usd, (one) => one.sum) / usdPoints)} over ${counted(glSum(usd, (one) => one.tasks), 'ticket')} with ${counted(usdPoints, 'point')}`
      + `${unpointed > 0 ? `; ${counted(unpointed, 'measured ticket')} without points` : ''}${unknown > 0 ? `; ${unknown} unknown ${unknown === 1 ? 'measurement' : 'measurements'}` : ''}`
      + `; Codex ${codexPoints > 0 ? `${stTokens(glSum(weeks, (week) => week.codex_tokens.sum) / codexPoints)} tokens per point` : 'tokens not measured for a ticket with points yet'}.`));
  } else if (filled.length > 0) {
    missing.push(glItem('Cost per story point', pointedTasks === 0
      ? 'No ticket of these weeks has points: a job freezes the points of its plan when it starts.'
      : 'No ticket with points has recorded Claude usage: the SDK reports the cost of each run.'));
  }
  const first = data.overview.first_pointed_week;
  if (first !== null && filled.some((week) => week.week < first)) {
    const current = shown[0]?.week === first;
    missing.push(glItem(`Cost per story point before ${glDay(first)}`, `Points are recorded from ${current ? 'this week' : `the week of ${glDay(first)}`}; ${pointedTasks} of ${glSum(weeks, (week) => week.completed)} tickets in these weeks have them.`));
  }

  const report = data.budget_calibration;
  if (report === null) {
    missing.push(glItem('Budget calibration', 'Choose a workspace in the top bar: thresholds are computed for one workspace at a time.'));
  } else {
    const usable = report.rows.filter((row) => row.reason === null && row.median !== null);
    const format = (row: BudgetCalibrationRow, value: number | null): string => (value === null ? 'none' : row.unit === 'usd' ? stMoney(value) : `${stTokens(value)} tokens`);
    const provider = (row: BudgetCalibrationRow): string => (row.provider === 'claude' ? 'Claude' : 'Codex');
    if (usable.length > 0) {
      calibrated.push(glItem('Budget calibration', `${usable.map((row) => `${row.points} pt ${provider(row)}: median ${format(row, row.median)}, warning ${format(row, row.proposed_warning)}, ${row.provider === 'codex' ? 'warning only' : `stop ${format(row, row.proposed_stop)}`} (${row.measured} of ${row.observed} runs measured)`).join('; ')}.`));
    } else {
      const most = [...report.rows].sort((a, b) => b.measured - a.measured)[0];
      const zero = report.rows.filter((row) => row.reason === 'unusable_median').length;
      missing.push(glItem('Budget calibration', `It needs ${report.minimum_samples} measured runs of one point size and provider landed in its own window, the last 90 days (UTC)`
        + `${most !== undefined && most.measured > 0 ? `; the most so far is ${most.measured} (${most.points} pt ${provider(most)})` : '; none is measured yet'}`
        + `${zero > 0 ? `; ${counted(zero, 'cohort')} with a zero median` : ''}.`));
    }
  }

  // A covered ticket can have zero findings.
  const covered = glSum(weeks, (week) => week.human_mr_findings.covered);
  const pending = glSum(weeks, (week) => week.human_mr_findings.pending);
  const gaps = glSum(weeks, (week) => week.human_mr_findings.gaps);
  const after = [pending > 0 ? `${pending} pending (recorded once the merge request is merged and archived)` : '', gaps > 0 ? `${gaps} without a readable record` : ''].filter((text) => text !== '');
  if (covered > 0) {
    measured.push(glItem('Findings from human reviews', `${glSum(weeks, (week) => week.human_mr_findings.findings)} on ${covered} of ${tickets.length} merged tickets${after.length > 0 ? `; ${after.join('; ')}` : ''}.`));
  } else if (filled.length > 0) {
    missing.push(glItem('Findings from human reviews', `No merged ticket of these weeks has its review threads recorded yet${after.length > 0 ? `: ${after.join('; ')}` : ''}.`));
  }

  // Keep partial bug counts out of the measured total until all links and merge times are known.
  // Every ticket's 30-day window must have closed.
  const mature = weeks.filter((week) => week.recorded_linked_bugs.maturity === 'mature' && week.recorded_linked_bugs.link_gaps === 0);
  const rest = weeks.filter((week) => !mature.includes(week));
  const partial = glSum(rest, (week) => week.recorded_linked_bugs.known);
  const undated = glSum(rest, (week) => week.completed - week.recorded_linked_bugs.merge_time_known);
  const linkGaps = glSum(rest, (week) => week.recorded_linked_bugs.link_gaps);
  const open = rest.filter((week) => week.recorded_linked_bugs.maturity === 'immature').length;
  const why = [
    undated > 0 ? `${counted(undated, 'ticket')} without a host merge time` : '',
    linkGaps > 0 ? `${counted(linkGaps, 'links file')} that could not be read` : '',
    open > 0 ? `${counted(open, 'week')} whose 30-day bug window is still open` : '',
    partial > 0 ? `${partial} known so far in those weeks` : '',
  ].filter((text) => text !== '');
  if (mature.length > 0) {
    measured.push(glItem('Recorded linked bugs', `${glSum(mature, (week) => week.recorded_linked_bugs.known)} in ${counted(mature.length, 'week')} whose 30-day windows have closed${why.length > 0 ? `; ${why.join('; ')}` : ''}.`));
  } else if (weeks.length > 0) {
    missing.push(glItem('Recorded linked bugs', `A week counts once every ticket has a host merge time, readable links and a closed 30-day window${why.length > 0 ? `: ${why.join('; ')}` : ''}.`));
  }
  return { measured, calibrated, missing };
}

function glList(title: string, items: HTMLElement[]): HTMLElement {
  const card = el('div', 'st-chart gl-list');
  const list = el('ul');
  list.append(...items);
  card.append(el('h4', '', title), list);
  return card;
}

// The cell of this week also has what its tile "Cost per point" is made of.
function glCostCell(data: GoalsPayload, week: GoalsWeek): HTMLElement {
  const usd = week.claude_usd;
  const cell = glSeries(usd, stMoney);
  if (week.week === data.overview.weeks[0]?.week && usd.per_point !== null) {
    const first = week.week === data.overview.first_pointed_week ? '; the first week with points' : '';
    cell.append(el('div', 'muted fs12', `${stMoney(usd.sum)} for ${counted(usd.tasks, 'ticket')} with ${counted(usd.points, 'point')}${first}`));
  }
  return cell;
}

function glWeeks(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement {
  const section = stSection('Weekly delivery');
  if (shown.every((week) => glTotal(week) === 0)) {
    section.append(el('p', 'fs13 gl-empty', glNoneLanded(data, shown)));
  }
  section.append(el('p', 'muted fs13', 'Weeks start on Monday, local time; a ticket counts in the week of its first observed landing. Per point: the sum of the measurements over the points of the tickets that have both. Elapsed time runs from the first recorded plan write before the first Start (writes outside the factory included); without one, from the start of the first stored plan check, counted as estimated. Claude USD is the SDK\'s API-equivalent cost; Codex usage is in tokens. Answers: the Implementer\'s questions timed from its stop to your message that answered it, the coordinator\'s questions about the ticket from the ask to its answer (general questions left out); the mean counts tickets without points too. Plan approvals: one per approved revision of the plan.'));
  const head = ['Week', 'Tickets', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept', 'Yours / Coordinator\'s', 'Findings at Accept', 'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs'];
  section.append(stTable('weeks', head, shown.map(({ week: monday }) => {
    const week = data.weeks.find((row) => row.week === monday);
    if (week === undefined || week.completed === 0) {
      return [monday, 'No tickets landed'];
    }
    const tasks = el('div', 'gl-tasks');
    const toggle = button('btn small', `Show ${counted(week.tickets.length, 'ticket')}`, { st: `week-${week.week}` });
    toggle.setAttribute('aria-haspopup', 'dialog');
    toggle.addEventListener('click', () => openStatsPanel(week.week));
    tasks.append(el('span', '', String(week.completed)), toggle);
    const actions = el('div');
    actions.append(el('div', '', glActions(week.actions)));
    if (week.actions_partial > 0) {
      actions.append(el('div', 'muted fs12', `${week.actions_partial} with partial counts`));
    }
    return [
      week.week, tasks, `${week.points} (${week.pointed} of ${week.completed} pointed)`, glSeries(week.to_merge, stDuration), glSeries(week.to_ready, stDuration),
      glCostCell(data, week), glSeries(week.claude_tokens, stTokens), glSeries(week.codex_tokens, stTokens),
      actions, glSendersCell(week), glFindings(week.findings_at_accept, week.findings_unknown),
      glWeekAnswers(week.question_responses.implementer), glWeekAnswers(week.question_responses.coordinator), String(week.plan_approval_count),
      glHumanFindings(week), glLinkedBugs(week),
    ];
  })));
  return section;
}

function glTicketFields(ticket: GoalsTicket): Array<[string, string]> {
  return [
    ['Points', ticket.points === null ? 'no points' : String(ticket.points)], ['Runs', String(ticket.runs)],
    ['First plan write', glFirstWrite(ticket)], ['First Start', glTime(ticket.first_start)], ['First ready', glTime(ticket.first_ready)],
    ['Observed landing', `${glTime(ticket.landed_at)} (${ticket.landing === 'merge_request' ? 'merge request' : 'on the target'})`],
    // Preserve the host timestamp spelling, including its offset and precision.
    ['Exact host merge time', ticket.merged_at ?? 'Unknown'],
    ['Write → ready', ticket.to_ready_s === null ? 'unknown' : stDuration(ticket.to_ready_s)], ['Write → landing', ticket.to_merge_s === null ? 'unknown' : stDuration(ticket.to_merge_s)],
    ['Claude USD', glMeasure(ticket.claude_usd, stMoney)], ['Claude tokens', glMeasure(ticket.claude_tokens, stTokens)], ['Codex tokens', glMeasure(ticket.codex_tokens, stTokens)],
    ['Say / Settle / Accept', `${glActions(ticket.actions)}${ticket.actions_partial ? ' (partial)' : ''}`], ['Yours / Coordinator\'s', glSendersCell(ticket)], ['Findings at Accept', glFindings(ticket.findings_at_accept, ticket.findings_unknown)],
    ['Implementer answers', glAnswers(ticket.question_responses.implementer)], ['Coordinator answers', glAnswers(ticket.question_responses.coordinator)], ['Plan approvals', glApprovals(ticket)],
  ];
}

function glPanel(week: GoalsWeek): HTMLElement {
  const panel = el('aside', 'gl-panel');
  panel.dataset.week = week.week;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'gl-panel-title');
  const head = el('div', 'gl-panel-head');
  const title = el('h3', '', `${counted(week.tickets.length, 'ticket')} landed in the week of ${glDay(week.week, true)}`);
  title.id = 'gl-panel-title';
  const close = button('btn small', 'Close', { st: 'panel-close' });
  close.setAttribute('title', 'Close (Esc)');
  close.addEventListener('click', closeStatsPanel);
  head.append(title, close);
  const body = el('div', 'gl-panel-body');
  body.dataset.st = 'panel-body';
  for (const ticket of week.tickets) {
    const item = el('article', 'gl-ticket');
    const list = el('dl');
    for (const [label, value] of glTicketFields(ticket)) {
      list.append(el('dt', '', label), el('dd', '', value));
    }
    item.append(el('h4', '', `${ticket.workspace}/${ticket.ticket}`), list);
    body.append(item);
  }
  panel.append(head, body);
  return panel;
}

// Match the column order and numeric precision of sf budget.
const GL_BUDGET_COLUMNS: readonly string[] = ['Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason'];
const GL_BUDGET_REASONS: Record<NonNullable<BudgetCalibrationRow['reason']>, string> = { insufficient_samples: 'Insufficient samples', unusable_median: 'Unusable median' };
const glNumber = (value: number | null): string => (value === null ? '' : String(value));

function glBudget(data: GoalsPayload): HTMLElement {
  const section = stSection('Budget calibration');
  const report = data.budget_calibration;
  if (report === null) {
    section.append(el('p', 'muted fs13', 'Choose a workspace in the top bar to see its budget calibration.'));
    return section;
  }
  section.append(el('p', 'muted fs13', `Its own landing window of 90 days in UTC, whatever the period above: ${report.window_start} to ${report.window_end}. Minimum measured runs: ${report.minimum_samples}. Typical cost is the median of the measured runs of the same story-point size and provider (Claude in the SDK's API-equivalent USD, Codex in input plus output tokens). Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×.`));
  const observed = report.rows.filter((row) => row.observed > 0);
  section.append(observed.length === 0
    ? el('p', 'muted fs13', `No run of ${report.workspace} with story points landed in this window: give its tickets points (points: in the plan) and land them to fill this table.`)
    : stTable('budget', GL_BUDGET_COLUMNS, observed.map((row) => [
      String(row.points), row.provider === 'claude' ? 'Claude' : 'Codex', row.unit === 'usd' ? 'USD' : 'tokens', String(row.observed), String(row.measured), glNumber(row.measured_share),
      String(row.partial), String(row.without_usable_measurements), glNumber(row.median), glNumber(row.proposed_warning), glNumber(row.proposed_stop),
      row.reason === null ? '' : GL_BUDGET_REASONS[row.reason],
    ])));
  const { coverage } = report;
  section.append(el('p', 'muted fs13', [
    counted(coverage.unpointed_runs, 'run without points', 'runs without points'),
    counted(coverage.undated_landings, 'merged run without a landing time', 'merged runs without a landing time'),
    counted(coverage.truncated, 'older job left out (scan limit)', 'older jobs left out (scan limit)'),
    counted(coverage.unreadable, 'file could not be read', 'files could not be read'),
    counted(coverage.events_skipped, 'event log too large to read', 'event logs too large to read'),
  ].join(' · ')));
  section.append(el('p', coverage.scan_incomplete ? 'err-text fs13' : 'muted fs13', coverage.scan_incomplete
    ? 'Scan incomplete: the thresholds come from the runs that could be read.'
    : 'Scan complete.'));
  return section;
}

// The first two tiles count the shown weeks. A merge without a landing time belongs to no week, and
// what the scan left out can be of any time.
function glCoverage(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement {
  const coverage = stSection('Coverage');
  const weeks = data.weeks.filter((week) => shown.some((one) => one.week === week.week));
  const span = `in these ${glSpan(shown.length)} weeks`;
  coverage.append(stTiles(
    stTile('Tickets landed', String(glSum(weeks, (week) => week.completed)), span), stTile('With points', String(glSum(weeks, (week) => week.pointed)), span),
    stTile('Merged, landing time unknown', String(data.coverage.undated.length), 'in the whole scan, outside the weeks'),
  ));
  if (data.coverage.undated.length > 0) {
    coverage.append(el('p', 'muted fs13', `Merged without an observed landing time, in the whole scan: ${data.coverage.undated.map((ref) => `${ref.workspace}/${ref.ticket}`).join(', ')}.`));
  }
  const { truncated, unreadable, events_skipped: skipped } = data.notes;
  const omissions = [
    truncated > 0 ? `${truncated} older job${truncated === 1 ? '' : 's'} left out (scan limit)` : null,
    unreadable > 0 ? `${unreadable} file${unreadable === 1 ? '' : 's'} could not be read` : null,
    skipped > 0 ? `${skipped} event log${skipped === 1 ? '' : 's'} too large to read` : null,
  ].filter((line): line is string => line !== null);
  coverage.append(el('p', 'muted fs13', omissions.length === 0 ? 'The whole scan, of every week: nothing left out.' : `The whole scan, of every week: ${omissions.join('; ')}.`));
  return coverage;
}

// What the closed disclosure of the page holds about the weekly delivery.
function glDetails(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement[] {
  const { measured, calibrated, missing } = glMeasures(data, shown);
  const current = glThisWeek(data);
  return [
    glWeeks(data, shown),
    ...(current.length > 0 ? [glList('This week so far', current)] : []),
    ...(measured.length > 0 ? [glList('Measured over these weeks', measured)] : []),
    ...(calibrated.length > 0 ? [glList('Measured over the landings of the last 90 days (UTC)', calibrated)] : []),
    ...(missing.length > 0 ? [glList('Not measured yet', missing)] : []),
    glCoverage(data, shown), glBudget(data),
  ];
}
