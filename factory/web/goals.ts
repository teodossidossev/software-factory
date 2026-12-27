// goals.js, draws the weekly delivery on the page of Stats: its tiles, charts and tables, and the
// panel with a week's Tasks. The page, its period and its reads are in stats-page.js.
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

// Null coverage means no Tasks landed. Zero means none of them have both points and a value.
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

const glActions = (actions: GoalsActions): string => `${actions.say} / ${actions.settle} / ${actions.accept} / ${actions.quick_fix}`;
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
// Without a recorded first write, the first Task check supplies an estimate.
const glFirstWrite = (ticket: GoalsTicket): string =>
  (ticket.first_write !== null && ticket.first_write_estimated ? `${glTime(ticket.first_write)} (estimated: first Task check)` : glTime(ticket.first_write));
const glApprovals = (ticket: GoalsTicket): string => (ticket.plan_approval_count === 0 ? '0' : `${ticket.plan_approval_count} (${ticket.plan_approval_times.map(glTime).join(', ')})`);

const GL_ENGINES: Record<GoalsEngine, string> = { classic: 'Classic', workflow: 'Workflow' };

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

function glChart(id: string, title: string, lede: Node | null, drawing: Node): HTMLElement {
  const box = el('div', 'st-chart gl-chart');
  box.dataset.chart = id;
  box.append(el('h4', '', title), ...(lede === null ? [] : [lede]), drawing);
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

function glLandedChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = 'Landed Tasks per week';
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map(glTotal)));
  const width = Math.min(40, slot * 0.6);
  weeks.forEach((week, index) => {
    const group = glSlot(svg, x(index), slot, `Week of ${glDay(week.week)}: ${glTotal(week)} landed, ${week.factory.completed} factory, ${week.product.completed} product`);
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
  return glChart('landed', title, glLegend([['gl-swatch gl-factory', 'Factory'], ['gl-swatch gl-product', 'Product workspaces']]), svg);
}

function glActionsChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = 'Your actions per landed Task';
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map((week) => week.actions_per_task ?? 0)));
  const width = Math.min(40, slot * 0.6);
  let latest = -1;
  weeks.forEach((week, index) => {
    const value = week.actions_per_task;
    const { say, settle, accept, quick_fix: quick } = week.actions;
    const tip = value === null ? `Week of ${glDay(week.week)}: no Task landed`
      : `Week of ${glDay(week.week)}: ${glRatio(value)} per landed Task · ${glActionCount(week.actions)} actions: ${say} messages, ${settle} settled, ${accept} accepts, ${quick} quick fixes${week.actions_partial > 0 ? ` · ${counted(week.actions_partial, 'Task')} with partial counts` : ''}`;
    const group = glSlot(svg, x(index), slot, tip);
    if (value !== null) {
      latest = index;
      if (value > 0) {
        group.append(glBar(x(index) - width / 2, width, y(value), GL_Y1, true, 'gl-actions'));
      }
    }
  });
  if (latest >= 0) {
    const value = weeks[latest]!.actions_per_task!;
    svg.append(svgEl('text', { x: x(latest).toFixed(1), y: (y(value) - 6).toFixed(1), 'text-anchor': 'middle', class: 'gl-value' }, glRatio(value)));
  }
  const partial = weeks.reduce((total, week) => total + week.actions_partial, 0);
  const lede = el('p', 'muted fs12 gl-lede', `Messages, settled findings, accepts and quick fixes, yours or the coordinator's.${partial > 0 ? ` ${counted(partial, 'Task')} of these weeks ${partial === 1 ? 'has' : 'have'} partial counts: actions before they were recorded one by one.` : ''}`);
  return glChart('actions', title, lede, svg);
}

function glTimePlot(group: 'factory' | 'product', weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const plot = el('div', 'gl-plot');
  plot.dataset.plot = group;
  plot.append(el('h5', '', group === 'factory' ? 'Factory Tasks' : 'Product Tasks'));
  if (group === 'product') {
    plot.append(el('p', 'muted fs12 gl-lede', 'They wait for your review and merge, so they land later.'));
  }
  const lines: Array<{ key: 'median_start_to_landed_h' | 'median_start_to_ready_h'; name: string; className: string }> = [
    { key: 'median_start_to_landed_h', name: 'to landed', className: 'gl-landed' },
    { key: 'median_start_to_ready_h', name: 'to ready', className: 'gl-ready' },
  ];
  const known = weeks.flatMap((week) => lines.map((line) => week[group][line.key])).filter((value): value is number => value !== null);
  if (known.length === 0) {
    plot.append(el('p', 'muted fs13 gl-lede', `No ${group} Task landed in these weeks with a valid time from its first Start.`));
    return plot;
  }
  const { svg, x, slot, y } = glFrame(`Median hours from Start, ${group} Tasks`, weeks.map((week) => week.week), Math.max(0, ...known));
  weeks.forEach((week, index) => {
    const { completed, median_start_to_landed_h: landed, median_start_to_ready_h: ready } = week[group];
    glSlot(svg, x(index), slot, completed === 0 ? `Week of ${glDay(week.week)}: no ${group} Task landed`
      : `Week of ${glDay(week.week)}: ${counted(completed, `${group} Task`)} · median ${landed === null ? 'unknown' : glHours(landed)} to landed, ${ready === null ? 'unknown' : glHours(ready)} to ready`);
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
  plot.append(glLegend([[`gl-swatch-line gl-${group}`, 'to landed'], [`gl-swatch-line gl-dashed gl-${group}`, 'to ready']]), svg);
  return plot;
}

function glTimeChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const plots = el('div', 'gl-plots');
  plots.append(glTimePlot('factory', weeks), glTimePlot('product', weeks));
  const chart = glChart('time', 'Median hours from Start', null, plots);
  chart.classList.add('gl-time');
  return chart;
}

const glSpan = (weeks: number): string => (weeks === 6 ? 'six' : 'twelve');

// shown is newest first. The charts read it oldest first.
function glCharts(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement[] {
  if (data.weeks.length === 0) {
    const card = el('div', 'card2');
    card.append(el('p', 'fs13', `No recorded landings${data.workspace === null ? '' : ` in ${data.workspace}`} yet: the charts fill in once a Task lands.`));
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
  return data.weeks.length === 0 ? `No Task has a recorded landing${where} yet: a week fills in once one lands.`
    : `No Tasks landed${where} in these ${glSpan(shown.length)} weeks${shown.length < data.overview.weeks.length && data.overview.weeks.some((week) => glTotal(week) > 0) ? ': the last twelve weeks have some' : ''}.`;
};

// A null value is not known: the tile stays, and its words say what supplies it.
function glTile(label: string, value: string | null, unit: string, sub: Array<string | [string]>): HTMLElement {
  const tile = stTile(label, value ?? 'Not known yet');
  if (value === null) {
    tile.classList.add('gl-unknown');
  } else if (unit !== '') {
    tile.querySelector('.st-tile-value')!.append(el('span', 'gl-unit', unit));
  }
  const line = el('div', 'st-tile-sub');
  for (const part of sub) {
    line.append(typeof part === 'string' ? document.createTextNode(part) : el('b', '', part[0]));
  }
  tile.append(line);
  return tile;
}

// The four tiles compare this week so far with the week before it, whatever the period.
function glTiles(data: GoalsPayload): HTMLElement {
  const [current, last] = data.overview.weeks;
  if (current === undefined) {
    return stTiles();
  }
  const total = glTotal(current);
  const before = (value: number | null | undefined, format: (value: number) => string): string[] =>
    (value === null || value === undefined ? [] : [`; previous week ${format(value)}`]);
  const none = (supplies: string): string => `No Task has landed this week so far: the first one${supplies} supplies this`;

  const landed = glTile('Landed Tasks', String(total), '', [
    'This week so far: ', [String(current.factory.completed)], ' in the factory, ', [String(current.product.completed)], ' in products', ...before(last === undefined ? null : glTotal(last), String),
  ]);

  const { say, settle, accept, quick_fix: quick } = current.actions;
  const actions = glTile('Your actions per landed Task', current.actions_per_task === null ? null : glRatio(current.actions_per_task), '', [
    ...(current.actions_per_task === null ? [none('')] : [
      `This week so far, ${glActionCount(current.actions)} in all: ${say} messages, ${settle} settled, ${accept} accepts${quick > 0 ? `, ${quick} quick fixes` : ''}`,
      ...(current.actions_partial > 0 ? [`; ${current.actions_partial} of ${total} Tasks with partial counts`] : []),
    ]),
    ...before(last?.actions_per_task, glRatio),
  ]);

  const usd = current.claude_usd;
  const pointed = data.weeks.find((week) => week.week === current.week)?.pointed ?? 0;
  const cost = glTile('Recorded cost per story point', usd.per_point === null ? null : stMoney(usd.per_point), '', [
    usd.per_point !== null ? `This week so far, ${stMoney(usd.sum)} for ${counted(usd.tasks, 'Task')} with ${counted(usd.points, 'point')}${current.week === data.overview.first_pointed_week ? '; the first week with points' : ''}`
      : total === 0 ? none(' with points and a recorded cost')
        : pointed === 0 ? 'No Task that landed this week so far has points: points in its Task file at Start supply this'
          : 'No Task with points that landed this week so far has a recorded cost: the usage of its runs supplies this',
    ...before(last?.claude_usd.per_point, stMoney),
  ]);

  const { completed, median_start_to_landed_h: hours, median_start_to_ready_h: ready } = current.factory;
  const time = glTile('Start to landing, factory median', hours === null ? null : glHours(hours).slice(0, -2), ' h', [
    hours !== null ? `This week so far${ready === null ? '' : `; to ready ${glHours(ready)}`}`
      : completed === 0 ? 'No factory Task has landed this week so far: the first one supplies this'
        : 'No factory Task that landed this week so far has a valid time from its first Start: one that has supplies this',
    ...before(last?.factory.median_start_to_landed_h, glHours),
  ]);

  const grid = stTiles(landed, actions, cost, time);
  grid.classList.add('gl-tiles');
  return grid;
}

function glItem(name: string, text: string): HTMLElement {
  const item = el('li');
  item.append(el('span', 'gl-item-name', `${name}.`), document.createTextNode(` ${text}`));
  return item;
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
      noWrite > 0 ? `${counted(noWrite, 'Task')} without a recorded first Task write or a stored Task check (the factory records a write of the Task file; a Task check stands in for an older one)` : '',
      noEnd > 0 ? `${counted(noEnd, 'Task')} never ready` : '', backwards > 0 ? `${counted(backwards, 'Task')} whose first write comes after its end` : '',
    ].filter((text) => text !== '');
    if (usable > 0) {
      const parts = [points > 0 ? `${stDuration(glSum(series, (one) => one.sum) / points)} per point over ${counted(glSum(series, (one) => one.tasks), 'Task')} with points` : 'no Task with points has one yet'];
      parts.push(`${usable} usable ${usable === 1 ? 'duration' : 'durations'}${estimated > 0 ? `, ${estimated} estimated from the first Task check` : ''}`);
      measured.push(glItem(name, `${[...parts, ...reasons].join('; ')}.`));
    } else if (filled.length > 0) {
      missing.push(glItem(name, `No Task of these weeks has a usable duration${reasons.length > 0 ? `: ${reasons.join('; ')}` : ''}.`));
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
    measured.push(glItem('Claude cost per story point', `${stMoney(glSum(usd, (one) => one.sum) / usdPoints)} over ${counted(glSum(usd, (one) => one.tasks), 'Task')} with ${counted(usdPoints, 'point')}`
      + `${unpointed > 0 ? `; ${counted(unpointed, 'measured Task')} without points` : ''}${unknown > 0 ? `; ${unknown} unknown ${unknown === 1 ? 'measurement' : 'measurements'}` : ''}`
      + `; Codex ${codexPoints > 0 ? `${stTokens(glSum(weeks, (week) => week.codex_tokens.sum) / codexPoints)} tokens per point` : 'tokens not measured for a Task with points yet'}.`));
  } else if (filled.length > 0) {
    missing.push(glItem('Cost per story point', pointedTasks === 0
      ? 'No Task of these weeks has points: a job freezes the points of its Task file when it starts.'
      : 'No Task with points has recorded Claude usage: the SDK reports the cost of each run.'));
  }
  const first = data.overview.first_pointed_week;
  if (first !== null && filled.some((week) => week.week < first)) {
    const current = shown[0]?.week === first;
    missing.push(glItem(`Cost per story point before ${glDay(first)}`, `Points are recorded from ${current ? 'this week' : `the week of ${glDay(first)}`}; ${pointedTasks} of ${glSum(weeks, (week) => week.completed)} Tasks in these weeks have them.`));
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

  // A covered Task can have zero findings.
  const covered = glSum(weeks, (week) => week.human_mr_findings.covered);
  const pending = glSum(weeks, (week) => week.human_mr_findings.pending);
  const gaps = glSum(weeks, (week) => week.human_mr_findings.gaps);
  const after = [pending > 0 ? `${pending} pending (recorded once the merge request is merged and archived)` : '', gaps > 0 ? `${gaps} without a readable record` : ''].filter((text) => text !== '');
  if (covered > 0) {
    measured.push(glItem('Findings from human reviews', `${glSum(weeks, (week) => week.human_mr_findings.findings)} on ${covered} of ${tickets.length} merged Tasks${after.length > 0 ? `; ${after.join('; ')}` : ''}.`));
  } else if (filled.length > 0) {
    missing.push(glItem('Findings from human reviews', `No merged Task of these weeks has its review threads recorded yet${after.length > 0 ? `: ${after.join('; ')}` : ''}.`));
  }

  // Keep partial bug counts out of the measured total until all links and merge times are known.
  // Every Task's 30-day window must have closed.
  const mature = weeks.filter((week) => week.recorded_linked_bugs.maturity === 'mature' && week.recorded_linked_bugs.link_gaps === 0);
  const rest = weeks.filter((week) => !mature.includes(week));
  const partial = glSum(rest, (week) => week.recorded_linked_bugs.known);
  const undated = glSum(rest, (week) => week.completed - week.recorded_linked_bugs.merge_time_known);
  const linkGaps = glSum(rest, (week) => week.recorded_linked_bugs.link_gaps);
  const open = rest.filter((week) => week.recorded_linked_bugs.maturity === 'immature').length;
  const why = [
    undated > 0 ? `${counted(undated, 'Task')} without a host merge time` : '',
    linkGaps > 0 ? `${counted(linkGaps, 'links file')} that could not be read` : '',
    open > 0 ? `${counted(open, 'week')} whose 30-day bug window is still open` : '',
    partial > 0 ? `${partial} known so far in those weeks` : '',
  ].filter((text) => text !== '');
  if (mature.length > 0) {
    measured.push(glItem('Recorded linked bugs', `${glSum(mature, (week) => week.recorded_linked_bugs.known)} in ${counted(mature.length, 'week')} whose 30-day windows have closed${why.length > 0 ? `; ${why.join('; ')}` : ''}.`));
  } else if (weeks.length > 0) {
    missing.push(glItem('Recorded linked bugs', `A week counts once every Task has a host merge time, readable links and a closed 30-day window${why.length > 0 ? `: ${why.join('; ')}` : ''}.`));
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

const GL_NONE = 'No Tasks landed';
const glWeekSeries = (week: GoalsWeek): Array<string | HTMLElement> => [
  `${week.points} (${week.pointed} of ${week.completed} pointed)`, glSeries(week.to_merge, stDuration), glSeries(week.to_ready, stDuration),
  glSeries(week.claude_usd, stMoney), glSeries(week.claude_tokens, stTokens), glSeries(week.codex_tokens, stTokens),
];

function glWeeks(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement {
  const section = stSection('Weekly delivery');
  if (shown.every((week) => glTotal(week) === 0)) {
    section.append(el('p', 'fs13 gl-empty', glNoneLanded(data, shown)));
  }
  section.append(el('p', 'muted fs13', 'Weeks start on Monday, local time; a Task counts in the week of its first observed landing. Per point: the sum of the measurements over the points of the Tasks that have both. Elapsed time runs from the first recorded Task write before the first Start (writes outside the factory included); without one, from the start of the first stored Task check, counted as estimated. Claude USD is the SDK\'s API-equivalent cost; Codex usage is in tokens. Answers: the Implementer\'s questions timed from its stop to your message that answered it, the coordinator\'s questions about the Task from the ask to its answer (general questions left out); the mean counts Tasks without points too. Plan approvals: one per approved revision of the Task file.'));
  const head = ['Week', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept', 'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs'];
  section.append(stTable('weeks', head, shown.map(({ week: monday }) => {
    const week = data.weeks.find((row) => row.week === monday);
    if (week === undefined || week.completed === 0) {
      return [monday, GL_NONE];
    }
    const tasks = el('div', 'gl-tasks');
    const toggle = button('btn small', `Show ${counted(week.tickets.length, 'Task')}`, { st: `week-${week.week}` });
    toggle.setAttribute('aria-haspopup', 'dialog');
    toggle.addEventListener('click', () => openStatsPanel(week.week));
    tasks.append(el('span', '', String(week.completed)), toggle);
    const actions = el('div');
    actions.append(el('div', '', glActions(week.actions)));
    if (week.actions_partial > 0) {
      actions.append(el('div', 'muted fs12', `${week.actions_partial} with partial counts`));
    }
    return [
      week.week, tasks, ...glWeekSeries(week),
      actions, glFindings(week.findings_at_accept, week.findings_unknown),
      glWeekAnswers(week.question_responses.implementer), glWeekAnswers(week.question_responses.coordinator), String(week.plan_approval_count),
      glHumanFindings(week), glLinkedBugs(week),
    ];
  })));
  return section;
}

function glEngines(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): HTMLElement {
  const section = stSection('By engine');
  section.append(el('p', 'muted fs13', 'Each Task counts under the engine of the run that first landed it. A cohort\'s per-point values, coverage, findings and bugs are over its own Tasks only.'));
  const head = ['Week', 'Engine', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Findings of human MR reviews', 'Recorded linked bugs'];
  const rows: Array<Array<string | Node>> = [];
  for (const { week: monday } of shown) {
    for (const engine of ['classic', 'workflow'] as const) {
      const week = data.engines[engine].find((row) => row.week === monday);
      rows.push(week === undefined || week.completed === 0 ? [monday, GL_ENGINES[engine], GL_NONE]
        : [week.week, GL_ENGINES[engine], String(week.completed), ...glWeekSeries(week), glHumanFindings(week), glLinkedBugs(week)]);
    }
  }
  section.append(stTable('engines', head, rows));
  return section;
}

function glTicketFields(ticket: GoalsTicket): Array<[string, string]> {
  return [
    ['Engine', GL_ENGINES[ticket.engine]], ['Points', ticket.points === null ? 'no points' : String(ticket.points)], ['Runs', String(ticket.runs)],
    ['First Task write', glFirstWrite(ticket)], ['First Start', glTime(ticket.first_start)], ['First ready', glTime(ticket.first_ready)],
    ['Observed landing', `${glTime(ticket.landed_at)} (${ticket.landing === 'merge_request' ? 'merge request' : 'on the target'})`],
    // Preserve the host timestamp spelling, including its offset and precision.
    ['Exact host merge time', ticket.merged_at ?? 'Unknown'],
    ['Write → ready', ticket.to_ready_s === null ? 'unknown' : stDuration(ticket.to_ready_s)], ['Write → landing', ticket.to_merge_s === null ? 'unknown' : stDuration(ticket.to_merge_s)],
    ['Claude USD', glMeasure(ticket.claude_usd, stMoney)], ['Claude tokens', glMeasure(ticket.claude_tokens, stTokens)], ['Codex tokens', glMeasure(ticket.codex_tokens, stTokens)],
    ['Say / Settle / Accept / Quick fix', `${glActions(ticket.actions)}${ticket.actions_partial ? ' (partial)' : ''}`], ['Findings at Accept', glFindings(ticket.findings_at_accept, ticket.findings_unknown)],
    ['Implementer answers', glAnswers(ticket.question_responses.implementer)], ['Coordinator answers', glAnswers(ticket.question_responses.coordinator)], ['Plan approvals', glApprovals(ticket)],
  ];
}

function glPanel(week: GoalsWeek): HTMLElement {
  const panel = el('aside', 'gl-panel');
  panel.dataset.week = week.week;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'gl-panel-title');
  const head = el('div', 'gl-panel-head');
  const title = el('h3', '', `${counted(week.tickets.length, 'Task')} landed in the week of ${glDay(week.week, true)}`);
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
    ? el('p', 'muted fs13', `No run of ${report.workspace} with story points landed in this window: give its Tasks points (points: in the Task file) and land them to fill this table.`)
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
    stTile('Tasks landed', String(glSum(weeks, (week) => week.completed)), span), stTile('With points', String(glSum(weeks, (week) => week.pointed)), span),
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
  return [
    glWeeks(data, shown), glEngines(data, shown),
    ...(measured.length > 0 ? [glList('Measured over these weeks', measured)] : []),
    ...(calibrated.length > 0 ? [glList('Measured over the landings of the last 90 days (UTC)', calibrated)] : []),
    ...(missing.length > 0 ? [glList('Not measured yet', missing)] : []),
    glCoverage(data, shown), glBudget(data),
  ];
}
