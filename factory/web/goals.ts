// goals.js, the dashboard's script right after reports.js (DASHBOARD_SCRIPTS in src/dashboard.ts),
// built from web/goals.ts into dist/web/: the Goals page (#goals), beside Stats. Over the last 6 or
// 12 Monday weeks of the payload's overview (the period chosen without a new read): four headline
// numbers, each beside last week where measured; four charts (landings by group, actions per landed
// Task, each group's median hours from Start); the other measures, measured or not yet with how to
// get them; then, closed, the weeks as tables joined with the engine cohorts, the budget
// calibration and the coverage. A week's Tasks open in a side panel. It reuses reports.js's table,
// tile and format helpers and core.js's svgEl. A classic script, loaded in order with defer: no
// import or export, so its top-level names stay the page's globals.
'use strict';

// The Goals page: the workspace chosen (null: all), the weeks shown, the payload as last read, a
// read's error, the read under way, whether the tables are open, and the week whose Tasks the side
// panel shows. In page memory only; read on open, on a workspace change, on Refresh and Retry,
// never on a timer.
const gl: { workspace: string | null; weeks: 6 | 12; data: GoalsPayload | null; error: string | null; load: number; tables: boolean; panel: string | null } = {
  workspace: null, weeks: 6, data: null, error: null, load: 0, tables: false, panel: null,
};

function openGoals(): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'goals';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  const page = byId('goals');
  page.hidden = false;
  renderGoals();
  setHash();
  page.querySelector<HTMLElement>('[data-back]')?.focus();
  void loadGoals();
}

// One read of the payload; its answer is applied only when it is the last read and the page is shown.
async function loadGoals(): Promise<void> {
  gl.load += 1;
  const load = gl.load;
  const path = `api/goals${gl.workspace === null ? '' : `?workspace=${encodeURIComponent(gl.workspace)}`}`;
  try {
    const data = payload<GoalsPayload>(await getText(path));
    if (load !== gl.load || ui.screen !== 'goals') {
      return;
    }
    gl.data = data;
    gl.error = null;
  } catch (error) {
    if (load !== gl.load || ui.screen !== 'goals') {
      return;
    }
    gl.error = errorMessage(error);
  }
  renderGoals();
}

// The side panel of a week's Tasks: shown, and closed with the focus back on the toggle that opened it.
function goalsPanelShown(): boolean {
  return ui.screen === 'goals' && gl.panel !== null && byId('goals').querySelector('.gl-panel') !== null;
}

function closeGoalsPanel(): void {
  const week = gl.panel;
  gl.panel = null;
  renderGoals();
  if (week !== null) {
    [...byId('goals').querySelectorAll<HTMLElement>('[data-gl]')].find((node) => node.dataset.gl === `week-${week}`)?.focus();
  }
}

function openGoalsPanel(week: string): void {
  gl.panel = week;
  renderGoals();
  byId('goals').querySelector<HTMLElement>('[data-gl="panel-close"]')?.focus();
}

const GL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A Monday in words: 7 Dec; with its year in the panel and the tables' titles.
function glDay(week: string, year = false): string {
  const [y, m, d] = week.split('-').map(Number) as [number, number, number];
  return `${d} ${GL_MONTHS[m - 1]}${year ? ` ${y}` : ''}`;
}
const glHours = (hours: number): string => `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`;
const glRatio = (value: number): string => value.toFixed(2);
const glTime = (ts: string | null): string => (ts === null ? 'unknown' : localTime(ts).slice(0, 16));
const glTotal = (week: GoalsOverviewWeek): number => week.factory.completed + week.product.completed;
const glActionCount = (actions: GoalsActions): number => actions.say + actions.settle + actions.accept + actions.quick_fix;

// A series' cell: its value per point, then its points, coverage, the Tasks timed from an estimated
// first write (an elapsed time's) and what is missing; empty for a week without Tasks.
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

// A Task's measurement: the sum of the known ones, partial or unknown said.
function glMeasure(measure: GoalsMeasure, format: (value: number) => string): string {
  if (measure.value === null) {
    return 'unknown';
  }
  return measure.unknown > 0 ? `${format(measure.value)} (partial, ${measure.unknown} unknown)` : format(measure.value);
}

const glActions = (actions: GoalsActions): string => `${actions.say} / ${actions.settle} / ${actions.accept} / ${actions.quick_fix}`;
// The findings at Accept: the known count, with the Accepts whose count is unknown said.
const glFindings = (known: number, unknown: number): string => (unknown > 0 ? `${known} (partial, ${unknown} unknown)` : String(known));
// A Task's answers of one source: how many, and their total time (unavailable without a measured one).
const glAnswers = (source: GoalsResponseSource): string =>
  `${source.answered} · ${source.duration.value === null ? 'time unavailable' : glMeasure(source.duration, stDuration)}`;
// A week's answers of one source: how many with their mean (unavailable without a measured one),
// then their time per point as every series.
function glWeekAnswers(source: GoalsWeekResponseSource): HTMLElement {
  const cell = el('div');
  cell.append(el('div', '', `${source.answered} · mean ${source.mean_s === null ? 'unavailable' : stDuration(source.mean_s)}`), glSeries(source.duration, stDuration));
  return cell;
}
// A week's findings of human MR reviews: the findings known, then how many of its Tasks are covered,
// pending and gaps.
const glHumanFindings = (week: GoalsWeek): string => {
  const { findings, covered, pending, gaps } = week.human_mr_findings;
  return `${findings} known · ${covered}/${week.completed} covered · ${pending} pending · ${gaps} gaps`;
};
// A week's recorded linked bugs: the bugs known, the Tasks whose merge time is known, the link gaps
// and the maturity.
const glLinkedBugs = (week: GoalsWeek): string => {
  const { known, merge_time_known: dated, link_gaps: gaps, maturity } = week.recorded_linked_bugs;
  return `${known} known · ${dated}/${week.completed} merge times known · ${gaps} link gaps · ${maturity}`;
};
// A Task's first write, said estimated when it is its first Task check's start.
const glFirstWrite = (ticket: GoalsTicket): string =>
  (ticket.first_write !== null && ticket.first_write_estimated ? `${glTime(ticket.first_write)} (estimated: first Task check)` : glTime(ticket.first_write));
// A Task's plan approvals: how many, and when.
const glApprovals = (ticket: GoalsTicket): string => (ticket.plan_approval_count === 0 ? '0' : `${ticket.plan_approval_count} (${ticket.plan_approval_times.map(glTime).join(', ')})`);

// The engines in words.
const GL_ENGINES: Record<GoalsEngine, string> = { classic: 'Classic', workflow: 'Workflow' };

// A chart's frame: the plot from x 44 to 470 (room on the right for the end labels), y 14 to 196.
const [GL_X0, GL_X1, GL_Y0, GL_Y1] = [44, 470, 14, 196];

// The axis: a round step that puts the top at three or four gridlines, and the ticks up to it.
function glTicks(max: number): number[] {
  const goal = max > 0 ? max / 3 : 1;
  const power = 10 ** Math.floor(Math.log10(goal));
  const step = [1, 2, 2.5, 3, 5, 10].map((one) => one * power).find((one) => one >= goal) ?? 10 * power;
  const count = Math.max(1, Math.ceil(max / step - 1e-9));
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toFixed(6)));
}

// The SVG of a chart: its gridlines and labels, and the weeks' labels below; x(index) is a slot's
// middle and y(value) a value's height.
function glFrame(title: string, weeks: readonly string[], max: number, unit: string): { svg: SVGElement; x: (index: number) => number; slot: number; y: (value: number) => number } {
  const svg = svgEl('svg', { viewBox: '0 0 600 220', width: '100%', role: 'img', 'aria-label': title, class: 'st-svg gl-svg' });
  const ticks = glTicks(max);
  const top = ticks.at(-1)!;
  const y = (value: number): number => GL_Y1 - (value / top) * (GL_Y1 - GL_Y0);
  for (const tick of ticks) {
    svg.append(svgEl('line', { x1: GL_X0, x2: GL_X1, y1: y(tick), y2: y(tick), class: 'gl-grid' }));
    svg.append(svgEl('text', { x: GL_X0 - 8, y: y(tick) + 4, 'text-anchor': 'end', class: 'st-axis' }, `${String(tick)}${unit}`));
  }
  const slot = (GL_X1 - GL_X0) / Math.max(1, weeks.length);
  const x = (index: number): number => GL_X0 + slot * (index + 0.5);
  weeks.forEach((week, index) => {
    svg.append(svgEl('text', { x: x(index).toFixed(1), y: 214, 'text-anchor': 'middle', class: 'st-axis' }, glDay(week)));
  });
  return { svg, x, slot, y };
}

// A bar from bottom to top, its top corners rounded when it is the top of its stack.
function glBar(x: number, width: number, top: number, bottom: number, rounded: boolean, className: string): SVGElement {
  const r = rounded ? Math.min(4, (bottom - top) / 2, width / 2) : 0;
  const d = `M${x.toFixed(1)},${bottom.toFixed(1)}V${(top + r).toFixed(1)}`
    + (r > 0 ? `Q${x.toFixed(1)},${top.toFixed(1)} ${(x + r).toFixed(1)},${top.toFixed(1)}H${(x + width - r).toFixed(1)}Q${(x + width).toFixed(1)},${top.toFixed(1)} ${(x + width).toFixed(1)},${(top + r).toFixed(1)}` : `H${(x + width).toFixed(1)}`)
    + `V${bottom.toFixed(1)}Z`;
  return svgEl('path', { d, class: className });
}

// A week's hover target: the whole slot, with the week's tooltip.
function glSlot(svg: SVGElement, x: number, slot: number, tip: string): SVGElement {
  const group = svgEl('g', { class: 'gl-week' });
  group.append(svgEl('title', {}, tip), svgEl('rect', { x: (x - slot / 2).toFixed(1), y: GL_Y0, width: slot.toFixed(1), height: GL_Y1 - GL_Y0, class: 'gl-hit' }));
  svg.append(group);
  return group;
}

// A chart's box: its title, an optional legend or lede, and the drawing.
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

// The landed Tasks per week, oldest first: Factory beneath Product, 2 px apart, the latest total
// labelled.
function glLandedChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = 'Landed Tasks per week';
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map(glTotal)), '');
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

// The user's actions per landed Task, one bar a week (none without a landing), the latest measured
// value labelled.
function glActionsChart(weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = 'Your actions per landed Task';
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...weeks.map((week) => week.actions_per_task ?? 0)), '');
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

// A group's median hours from Start, oldest first: to landing solid, to ready dashed, a gap at a
// week without a value, the latest measured values labelled at the right.
function glTimeChart(group: 'factory' | 'product', weeks: readonly GoalsOverviewWeek[]): HTMLElement {
  const title = `Median hours from Start, ${group} Tasks`;
  const lines: Array<{ key: 'median_start_to_landed_h' | 'median_start_to_ready_h'; name: string; className: string }> = [
    { key: 'median_start_to_landed_h', name: 'to landed', className: 'gl-landed' },
    { key: 'median_start_to_ready_h', name: 'to ready', className: 'gl-ready' },
  ];
  const known = weeks.flatMap((week) => lines.map((line) => week[group][line.key])).filter((value): value is number => value !== null);
  const { svg, x, slot, y } = glFrame(title, weeks.map((week) => week.week), Math.max(0, ...known), ' h');
  weeks.forEach((week, index) => {
    const { completed, median_start_to_landed_h: landed, median_start_to_ready_h: ready } = week[group];
    glSlot(svg, x(index), slot, completed === 0 ? `Week of ${glDay(week.week)}: no ${group} Task landed`
      : `Week of ${glDay(week.week)}: ${counted(completed, `${group} Task`)} · median ${landed === null ? 'unknown' : glHours(landed)} to landed, ${ready === null ? 'unknown' : glHours(ready)} to ready`);
  });
  const ends: Array<{ y: number; x: number; text: string }> = [];
  for (const line of lines) {
    const values = weeks.map((week) => week[group][line.key]);
    // A line restarts (M) after a week without a value.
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
      ends.push({ x: x(end.index) + 10, y: y(end.value) + 4, text: `${glHours(end.value)} ${line.name}` });
    }
  }
  // Two end labels never overlap: the lower one moves down.
  if (ends.length === 2 && Math.abs(ends[0]!.y - ends[1]!.y) < 14) {
    const [upper, lower] = ends[0]!.y <= ends[1]!.y ? [ends[0]!, ends[1]!] : [ends[1]!, ends[0]!];
    lower.y = upper.y + 14;
  }
  for (const end of ends) {
    svg.append(svgEl('text', { x: end.x.toFixed(1), y: end.y.toFixed(1), class: 'gl-value' }, end.text));
  }
  const head = el('div');
  head.append(glLegend([[`gl-swatch-line gl-${group}`, 'to landed'], [`gl-swatch-line gl-dashed gl-${group}`, 'to ready']]));
  if (group === 'product') {
    head.append(el('p', 'muted fs12 gl-lede', 'Product Tasks wait for your review and merge, so they land later.'));
  }
  if (known.length === 0) {
    head.append(el('p', 'muted fs12 gl-lede', `No ${group} Task landed in these weeks with a valid time from its first Start.`));
  }
  return glChart(`time-${group}`, title, head, svg);
}

// A tile: its label, value (with a small unit) and a sub-line of text and bold numbers.
function glTile(label: string, value: string, unit: string, sub: Array<string | [string]>): HTMLElement {
  const tile = stTile(label, value);
  if (unit !== '') {
    tile.querySelector('.st-tile-value')!.append(el('span', 'gl-unit', unit));
  }
  if (sub.length > 0) {
    const line = el('div', 'st-tile-sub');
    for (const part of sub) {
      line.append(typeof part === 'string' ? document.createTextNode(part) : el('b', '', part[0]));
    }
    tile.append(line);
  }
  return tile;
}

// This week's numbers beside last week's where measured; the factory's median left out without one.
function glTiles(current: GoalsOverviewWeek, last: GoalsOverviewWeek | undefined, firstPointed: string | null): HTMLElement {
  const tiles: HTMLElement[] = [];
  tiles.push(glTile('Landed this week', String(glTotal(current)), '', [
    [String(current.factory.completed)], ' in the factory, ', [String(current.product.completed)], ' in products',
    ...(last === undefined ? [] : [`; last week ${glTotal(last)}`]),
  ]));
  const landed = current.factory.median_start_to_landed_h;
  if (landed !== null) {
    const before = last?.factory.median_start_to_landed_h ?? null;
    const ready = current.factory.median_start_to_ready_h;
    const notes = [before === null ? '' : `last week ${glHours(before)}`, ready === null ? '' : `to ready ${glHours(ready)}`].filter((text) => text !== '');
    tiles.push(glTile('Start to landed, factory median', glHours(landed).slice(0, -2), ' h', notes.length === 0 ? [] : [notes.join('; ')]));
  }
  if (current.actions_per_task !== null) {
    const { say, settle, accept, quick_fix: quick } = current.actions;
    const before = last?.actions_per_task ?? null;
    tiles.push(glTile('Your actions per Task', glRatio(current.actions_per_task), '', [
      `${glActionCount(current.actions)} in all: ${say} messages, ${settle} settled, ${accept} accepts${quick > 0 ? `, ${quick} quick fixes` : ''}`,
      ...(current.actions_partial > 0 ? [`; ${current.actions_partial} of ${glTotal(current)} Tasks with partial counts`] : []),
      ...(before === null ? [] : [`; last week ${glRatio(before)}`]),
    ]));
  }
  const usd = current.claude_usd;
  if (usd.per_point !== null) {
    const before = last?.claude_usd.per_point ?? null;
    tiles.push(glTile('Claude cost per story point', stMoney(usd.per_point), '', [
      `${stMoney(usd.sum)} for ${counted(usd.tasks, 'Task')} with ${counted(usd.points, 'point')}`,
      ...(current.week === firstPointed ? ['; the first week with points'] : before === null ? [] : [`; last week ${stMoney(before)}`]),
    ]));
  }
  const grid = stTiles(...tiles);
  grid.classList.add('gl-tiles');
  return grid;
}

// One line of the lists: its name in the text colour, then what it holds.
function glItem(name: string, text: string): HTMLElement {
  const item = el('li');
  item.append(el('span', 'gl-item-name', `${name}.`), document.createTextNode(` ${text}`));
  return item;
}

const glSum = <T>(rows: readonly T[], read: (row: T) => number): number => rows.reduce((total, row) => total + read(row), 0);

// The other measures over the weeks shown that have a landing: [measured, not measured yet].
function glMeasures(data: GoalsPayload, shown: readonly GoalsOverviewWeek[]): [HTMLElement[], HTMLElement[]] {
  const measured: HTMLElement[] = [];
  const missing: HTMLElement[] = [];
  const filled = shown.filter((week) => glTotal(week) > 0);
  const weeks = filled.map((week) => data.weeks.find((row) => row.week === week.week)).filter((week): week is GoalsWeek => week !== undefined);
  const tickets = weeks.flatMap((week) => week.tickets);

  // The first-plan intervals: their usable durations (with or without points), estimated ones and
  // the time per point; what is missing said.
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

  // Claude USD per point (a measured zero too), Codex in tokens; before the first week with points.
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

  // The chosen workspace's budget calibration: its usable cohorts, else why none is.
  const report = data.budget_calibration;
  if (gl.workspace === null) {
    missing.push(glItem('Budget calibration', 'Select a workspace: thresholds are computed for one workspace at a time.'));
  } else if (report !== null && data.workspace === gl.workspace && report.workspace === gl.workspace) {
    const usable = report.rows.filter((row) => row.reason === null && row.median !== null);
    const format = (row: BudgetCalibrationRow, value: number | null): string => (value === null ? 'none' : row.unit === 'usd' ? stMoney(value) : `${stTokens(value)} tokens`);
    const provider = (row: BudgetCalibrationRow): string => (row.provider === 'claude' ? 'Claude' : 'Codex');
    if (usable.length > 0) {
      measured.push(glItem('Budget calibration', `${usable.map((row) => `${row.points} pt ${provider(row)}: median ${format(row, row.median)}, warning ${format(row, row.proposed_warning)}, ${row.provider === 'codex' ? 'warning only' : `stop ${format(row, row.proposed_stop)}`} (${row.measured} of ${row.observed} runs measured)`).join('; ')}.`));
    } else {
      const most = [...report.rows].sort((a, b) => b.measured - a.measured)[0];
      const zero = report.rows.filter((row) => row.reason === 'unusable_median').length;
      missing.push(glItem('Budget calibration', `It needs ${report.minimum_samples} measured runs of one point size and provider landed in the last 90 days`
        + `${most !== undefined && most.measured > 0 ? `; the most so far is ${most.measured} (${most.points} pt ${provider(most)})` : '; none is measured yet'}`
        + `${zero > 0 ? `; ${counted(zero, 'cohort')} with a zero median` : ''}.`));
    }
  }

  // The findings of human MR reviews: measured once a Task is covered (zero findings too).
  const covered = glSum(weeks, (week) => week.human_mr_findings.covered);
  const pending = glSum(weeks, (week) => week.human_mr_findings.pending);
  const gaps = glSum(weeks, (week) => week.human_mr_findings.gaps);
  const after = [pending > 0 ? `${pending} pending (recorded once the merge request is merged and archived)` : '', gaps > 0 ? `${gaps} without a readable record` : ''].filter((text) => text !== '');
  if (covered > 0) {
    measured.push(glItem('Findings from human reviews', `${glSum(weeks, (week) => week.human_mr_findings.findings)} on ${covered} of ${tickets.length} merged Tasks${after.length > 0 ? `; ${after.join('; ')}` : ''}.`));
  } else if (filled.length > 0) {
    missing.push(glItem('Findings from human reviews', `No merged Task of these weeks has its review threads recorded yet${after.length > 0 ? `: ${after.join('; ')}` : ''}.`));
  }

  // The recorded linked bugs: measured over the mature weeks without a link gap (zero too).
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
  return [measured, missing];
}

function glList(title: string, items: HTMLElement[]): HTMLElement {
  const card = el('div', 'st-chart gl-list');
  const list = el('ul');
  list.append(...items);
  card.append(el('h4', '', title), list);
  return card;
}

// A week's points, then its series per point: the intervals and the usage.
const glWeekSeries = (week: GoalsWeek): Array<string | HTMLElement> => [
  `${week.points} (${week.pointed} of ${week.completed} pointed)`, glSeries(week.to_merge, stDuration), glSeries(week.to_ready, stDuration),
  glSeries(week.claude_usd, stMoney), glSeries(week.claude_tokens, stTokens), glSeries(week.codex_tokens, stTokens),
];

// The weekly table: one row per Monday shown, newest first; a Monday without a landing shows zero
// and nothing else; a populated week's Tasks open in the side panel.
function glWeeks(data: GoalsPayload, mondays: readonly string[]): HTMLElement {
  const section = stSection('Weekly delivery');
  section.append(el('p', 'muted fs13', 'Weeks start on Monday, local time; a Task counts in the week of its first observed landing. Per point: the sum of the measurements over the points of the Tasks that have both. Elapsed time runs from the first recorded Task write before the first Start (writes outside the factory included); without one, from the start of the first stored Task check, counted as estimated. Claude USD is the SDK\'s API-equivalent cost; Codex usage is in tokens. Answers: the Implementer\'s questions timed from its stop to your message that answered it, the coordinator\'s questions about the Task from the ask to its answer (general questions left out); the mean counts Tasks without points too. Plan approvals: one per approved revision of the Task file.'));
  const head = ['Week', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept', 'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs'];
  section.append(stTable(head, mondays.map((monday) => {
    const week = data.weeks.find((row) => row.week === monday);
    if (week === undefined || week.completed === 0) {
      return [monday, '0', ...head.slice(2).map(() => '')];
    }
    const tasks = el('div', 'gl-tasks');
    const toggle = button('btn small', `Show ${counted(week.tickets.length, 'Task')}`, { gl: `week-${week.week}` });
    toggle.setAttribute('aria-haspopup', 'dialog');
    toggle.addEventListener('click', () => openGoalsPanel(week.week));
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

// The weeks by engine: per Monday shown, newest first, one row per cohort over its own Tasks (its
// points, coverage, findings of human MR reviews and linked bugs among them only), joined by week.
function glEngines(data: GoalsPayload, mondays: readonly string[]): HTMLElement {
  const section = stSection('By engine');
  section.append(el('p', 'muted fs13', 'Each Task counts under the engine of the run that first landed it. A cohort\'s per-point values, coverage, findings and bugs are over its own Tasks only.'));
  const head = ['Week', 'Engine', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Findings of human MR reviews', 'Recorded linked bugs'];
  const rows: Array<Array<string | Node>> = [];
  for (const monday of mondays) {
    for (const engine of ['classic', 'workflow'] as const) {
      const week = data.engines[engine].find((row) => row.week === monday);
      rows.push(week === undefined || week.completed === 0 ? [monday, GL_ENGINES[engine], '0', ...head.slice(3).map(() => '')]
        : [week.week, GL_ENGINES[engine], String(week.completed), ...glWeekSeries(week), glHumanFindings(week), glLinkedBugs(week)]);
    }
  }
  section.append(stTable(head, rows));
  return section;
}

// A Task's fields as labelled values.
function glTicketFields(ticket: GoalsTicket): Array<[string, string]> {
  return [
    ['Engine', GL_ENGINES[ticket.engine]], ['Points', ticket.points === null ? 'no points' : String(ticket.points)], ['Runs', String(ticket.runs)],
    ['First Task write', glFirstWrite(ticket)], ['First Start', glTime(ticket.first_start)], ['First ready', glTime(ticket.first_ready)],
    ['Observed landing', `${glTime(ticket.landed_at)} (${ticket.landing === 'merge_request' ? 'merge request' : 'on the target'})`],
    // The host's own string, as it wrote it.
    ['Exact host merge time', ticket.merged_at ?? 'Unknown'],
    ['Write → ready', ticket.to_ready_s === null ? 'unknown' : stDuration(ticket.to_ready_s)], ['Write → landing', ticket.to_merge_s === null ? 'unknown' : stDuration(ticket.to_merge_s)],
    ['Claude USD', glMeasure(ticket.claude_usd, stMoney)], ['Claude tokens', glMeasure(ticket.claude_tokens, stTokens)], ['Codex tokens', glMeasure(ticket.codex_tokens, stTokens)],
    ['Say / Settle / Accept / Quick fix', `${glActions(ticket.actions)}${ticket.actions_partial ? ' (partial)' : ''}`], ['Findings at Accept', glFindings(ticket.findings_at_accept, ticket.findings_unknown)],
    ['Implementer answers', glAnswers(ticket.question_responses.implementer)], ['Coordinator answers', glAnswers(ticket.question_responses.coordinator)], ['Plan approvals', glApprovals(ticket)],
  ];
}

// The side panel of a week's Tasks, labelled by its title, scrolled inside.
function glPanel(week: GoalsWeek): HTMLElement {
  const panel = el('aside', 'gl-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'gl-panel-title');
  const head = el('div', 'gl-panel-head');
  const title = el('h3', '', `${counted(week.tickets.length, 'Task')} landed in the week of ${glDay(week.week, true)}`);
  title.id = 'gl-panel-title';
  const close = button('btn small', 'Close', { gl: 'panel-close' });
  close.setAttribute('title', 'Close (Esc)');
  close.addEventListener('click', closeGoalsPanel);
  head.append(title, close);
  const body = el('div', 'gl-panel-body');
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

// The budget calibration's columns, as sf budget prints them, and its reasons in words.
const GL_BUDGET_COLUMNS: readonly string[] = ['Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason'];
const GL_BUDGET_REASONS: Record<NonNullable<BudgetCalibrationRow['reason']>, string> = { insufficient_samples: 'Insufficient samples', unusable_median: 'Unusable median' };
// A number in full (the fractions kept, as sf budget prints it); empty for none.
const glNumber = (value: number | null): string => (value === null ? '' : String(value));

// The chosen workspace's budget calibration: its window, sample minimum, observed rows (none: what is
// missing and how to get it) and coverage; a prompt for every workspace, a wait for another choice's.
function glBudget(data: GoalsPayload): HTMLElement {
  const section = stSection('Budget calibration');
  const report = data.budget_calibration;
  if (gl.workspace === null) {
    section.append(el('p', 'muted fs13', 'Select a workspace to see budget calibration.'));
    return section;
  }
  if (report === null || data.workspace !== gl.workspace || report.workspace !== gl.workspace) {
    section.append(el('p', 'muted fs13', `Loading the budget calibration of ${gl.workspace}…`));
    return section;
  }
  section.append(el('p', 'muted fs13', `Landing window (UTC): ${report.window_start} to ${report.window_end}. Minimum measured runs: ${report.minimum_samples}. Typical cost is the median of the measured runs of the same story-point size and provider (Claude in the SDK's API-equivalent USD, Codex in input plus output tokens). Codex usage only warns, at 2× the median; Claude cost warns at 2× and stops at 3×.`));
  const observed = report.rows.filter((row) => row.observed > 0);
  section.append(observed.length === 0
    ? el('p', 'muted fs13', `No run of ${report.workspace} with story points landed in this window: give its Tasks points (points: in the Task file) and land them to fill this table.`)
    : stTable(GL_BUDGET_COLUMNS, observed.map((row) => [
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

// The coverage and the scan's omissions.
function glCoverage(data: GoalsPayload): HTMLElement {
  const coverage = stSection('Coverage');
  coverage.append(stTiles(
    stTile('Tasks landed', String(data.coverage.completed)), stTile('With points', String(data.coverage.pointed)),
    stTile('Merged, landing time unknown', String(data.coverage.undated.length), 'outside the weeks'),
  ));
  if (data.coverage.undated.length > 0) {
    coverage.append(el('p', 'muted fs13', `Merged without an observed landing time: ${data.coverage.undated.map((ref) => `${ref.workspace}/${ref.ticket}`).join(', ')}.`));
  }
  const { truncated, unreadable, events_skipped: skipped } = data.notes;
  const omissions = [
    truncated > 0 ? `${truncated} older job${truncated === 1 ? '' : 's'} left out (scan limit)` : null,
    unreadable > 0 ? `${unreadable} file${unreadable === 1 ? '' : 's'} could not be read` : null,
    skipped > 0 ? `${skipped} event log${skipped === 1 ? '' : 's'} too large to read` : null,
  ].filter((line): line is string => line !== null);
  coverage.append(el('p', 'muted fs13', omissions.length === 0 ? 'Scan: nothing left out.' : `Scan: ${omissions.join('; ')}.`));
  return coverage;
}

// A labelled select of the head: its options ([value, text]), the chosen one and what a change does.
function glSelect(label: string, key: string, options: ReadonlyArray<[string, string]>, chosen: string, change: (value: string) => void): HTMLSelectElement {
  const pick = el('select', 'dg-pick');
  pick.setAttribute('aria-label', label);
  pick.dataset.gl = key;
  for (const [value, text] of options) {
    const option = el('option', '', text);
    option.value = value;
    pick.append(option);
  }
  pick.value = chosen;
  pick.addEventListener('change', () => change(pick.value));
  return pick;
}

// The title, the one-line lede and the controls: workspace, period, Refresh.
function glHead(data: GoalsPayload | null): HTMLElement {
  const head = el('div', 'gl-head');
  const backButton = button('btn back', '← Board ', { back: '', gl: 'back' });
  backButton.append(el('span', 'kbd', 'Esc'));
  backButton.setAttribute('title', 'Back to the board (Esc)');
  const words = el('div', 'gl-words');
  const title = el('h2', 'gl-title', 'How the factory is doing');
  const workspace = data?.workspace ?? gl.workspace;
  words.append(title, el('p', 'muted gl-lede', `Tasks landed in the last ${gl.weeks === 6 ? 'six' : 'twelve'} weeks, ${workspace === null ? 'in every workspace' : `in ${workspace}`}. A week starts on Monday; the current one runs up to today.`));
  const names = [...new Set([...(data?.workspaces ?? []), ...(gl.workspace === null ? [] : [gl.workspace])])];
  // A workspace reads again (the panel closed); the period is drawn from the payload shown.
  const pick = glSelect('Workspace', 'workspace', [['', 'All workspaces'], ...names.map((name): [string, string] => [name, name])], gl.workspace ?? '', (value) => {
    gl.workspace = value === '' ? null : value;
    gl.panel = null;
    renderGoals();
    void loadGoals();
  });
  const period = glSelect('Period', 'period', [['6', 'Last 6 weeks'], ['12', 'Last 12 weeks']], String(gl.weeks), (value) => {
    gl.weeks = value === '12' ? 12 : 6;
    renderGoals();
  });
  const refresh = button('btn', 'Refresh', { gl: 'refresh' });
  if (data !== null) {
    refresh.setAttribute('title', `Read again (last read at ${localTime(data.generated_at).slice(11, 16)})`);
  }
  refresh.addEventListener('click', () => void loadGoals());
  const tools = el('div', 'gl-tools');
  tools.append(pick, period, refresh);
  head.append(backButton, words, tools);
  return head;
}

// The closed tables: the weeks and the cohorts of the Mondays shown, the budget calibration and
// the scan's coverage.
function glTables(data: GoalsPayload, mondays: readonly string[]): HTMLElement {
  const details = el('details', 'gl-tables');
  details.open = gl.tables;
  details.addEventListener('toggle', () => {
    gl.tables = details.open;
  });
  const summary = el('summary', '', 'Show the numbers as a table');
  summary.dataset.gl = 'tables';
  details.append(summary);
  const inner = el('div', 'gl-tables-body');
  if (data.weeks.length > 0) {
    inner.append(glWeeks(data, mondays), glEngines(data, mondays));
  }
  inner.append(glBudget(data), glCoverage(data));
  details.append(inner);
  return details;
}

function renderGoals(): void {
  if (ui.screen !== 'goals') {
    return;
  }
  const page = byId('goals');
  const data = gl.data;
  const body = el('div', 'st-body gl-body');
  body.append(glHead(data));
  let panel: HTMLElement | null = null;
  if (gl.error !== null) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { gl: 'retry' });
    retry.addEventListener('click', () => void loadGoals());
    card.append(el('p', 'err-text fs13', `The goals could not be read (${gl.error}).`), retry);
    body.append(card);
  } else if (data === null) {
    body.append(el('p', 'muted fs13', 'Loading the goals…'));
  } else {
    // The Mondays shown, newest first; the charts oldest first.
    const shown = data.overview.weeks.slice(0, gl.weeks);
    const mondays = shown.map((week) => week.week);
    if (data.weeks.length === 0) {
      const card = el('div', 'card2');
      card.append(el('p', 'fs13', 'No data yet: no Task has an observed landing.'));
      body.append(card);
    } else {
      const oldest = [...shown].reverse();
      if (shown[0] !== undefined) {
        body.append(glTiles(shown[0], shown[1], data.overview.first_pointed_week));
      }
      const charts = el('div', 'st-charts gl-charts');
      charts.append(glLandedChart(oldest), glActionsChart(oldest));
      for (const group of ['factory', 'product'] as const) {
        if (data.workspace === null || oldest.some((week) => week[group].completed > 0)) {
          charts.append(glTimeChart(group, oldest));
        }
      }
      body.append(charts);
      const [measured, missing] = glMeasures(data, shown);
      if (measured.length > 0) {
        body.append(glList('Measured over these weeks', measured));
      }
      if (missing.length > 0) {
        body.append(glList('Not measured yet', missing));
      }
      const week = gl.panel === null ? undefined : data.weeks.find((row) => row.week === gl.panel && row.tickets.length > 0);
      if (week === undefined) {
        gl.panel = null;
      } else {
        panel = glPanel(week);
      }
    }
    body.append(glTables(data, mondays));
  }
  // The focus stays on the control it was on; the scroll where it was.
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.gl : undefined;
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const wrap = el('div', 'form2');
  wrap.append(body);
  page.replaceChildren(...(panel === null ? [wrap] : [wrap, panel]));
  wrap.scrollTop = scroll;
  if (focused !== undefined) {
    [...page.querySelectorAll<HTMLElement>('[data-gl]')].find((node) => node.dataset.gl === focused)?.focus();
  }
}
