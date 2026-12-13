// goals.js, the dashboard's script right after reports.js (DASHBOARD_SCRIPTS in src/dashboard.ts),
// built from web/goals.ts into dist/web/: the Goals page (#goals), beside Stats. One weekly table
// of the Tasks that landed (Monday weeks, local time), each week's series per point with its points
// and coverage, the user's actions by kind, the findings at Accept, the answers to the Implementer's
// and the coordinator's questions with their times, the plan approvals, the findings of human MR
// reviews and the recorded linked bugs, and below each week, on a click, its Tasks with their
// engine and timestamps; then the same weeks by engine (classic and workflow cohorts); then the chosen workspace's budget calibration, the coverage and the scan's omissions.
// It reuses the Stats page's table, section and format helpers (reports.js).
// A classic script, loaded in order with defer, sharing the page's globals with the others. This
// file has no import or export on purpose: the compiler keeps it a script, so its top-level names
// stay the page's globals.
'use strict';

// The Goals page: the workspace chosen (null: all), the payload as last read, a read's error, the
// read under way, and the weeks whose Tasks are shown. In page memory only; read on open, on a
// change and on Refresh, never on a timer.
const gl: {
  workspace: string | null;
  data: GoalsPayload | null;
  error: string | null;
  load: number;
  open: Set<string>;
} = { workspace: null, data: null, error: null, load: 0, open: new Set() };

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

const glTime = (ts: string | null): string => (ts === null ? 'unknown' : localTime(ts).slice(0, 16));
const glShare = (part: number | null): string => (part === null ? '—' : `${Math.round(part * 100)}%`);

// A series' cell: its value per point, then its points, coverage, the Tasks timed from an estimated
// first write (an elapsed time's) and what is missing.
function glSeries(series: GoalsSeries | GoalsIntervalSeries, format: (value: number) => string): HTMLElement {
  const cell = el('div');
  cell.append(el('div', '', series.per_point === null ? '—' : `${format(series.per_point)} / pt`));
  const notes = [`${stCount(series.points)} pt`, `${glShare(series.covered)} covered`];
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
    return measure.unknown > 0 ? 'unknown' : '—';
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
  return `${known} known · ${dated}/${week.completed} merge times known · ${gaps} link gaps · ${maturity.toLowerCase()}`;
};
// A Task's first write, said estimated when it is its first Task check's start.
const glFirstWrite = (ticket: GoalsTicket): string =>
  (ticket.first_write !== null && ticket.first_write_estimated ? `${glTime(ticket.first_write)} (estimated: first Task check)` : glTime(ticket.first_write));
// A Task's plan approvals: how many, and when.
const glApprovals = (ticket: GoalsTicket): string => (ticket.plan_approval_count === 0 ? '0' : `${ticket.plan_approval_count} (${ticket.plan_approval_times.map(glTime).join(', ')})`);

// The engines in words.
const GL_ENGINES: Record<GoalsEngine, string> = { classic: 'Classic', workflow: 'Workflow' };

// The weeks by engine: per week, newest first, one row per cohort, each over its own Tasks (its
// points, coverage, findings of human MR reviews and linked bugs counted among them only).
function glEngines(data: GoalsPayload): HTMLElement {
  const section = stSection('By engine');
  section.append(el('p', 'muted fs13', 'Each Task counts under the engine of the run that first landed it. A cohort\'s per-point values, coverage, findings and bugs are over its own Tasks only.'));
  const head = ['Week', 'Engine', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Findings of human MR reviews', 'Recorded linked bugs'];
  const rows: Array<Array<string | Node>> = [];
  data.weeks.forEach((all, index) => {
    for (const engine of ['classic', 'workflow'] as const) {
      const week = data.engines[engine][index];
      if (week === undefined || week.week !== all.week) {
        continue;
      }
      rows.push([
        week.week, GL_ENGINES[engine], String(week.completed), `${week.points} (${week.pointed} of ${week.completed} pointed)`,
        glSeries(week.to_merge, stDuration), glSeries(week.to_ready, stDuration), glSeries(week.claude_usd, stMoney), glSeries(week.claude_tokens, stTokens), glSeries(week.codex_tokens, stTokens),
        glHumanFindings(week), glLinkedBugs(week),
      ]);
    }
  });
  section.append(stTable(head, rows));
  return section;
}

// A week's Tasks with their timestamps.
function glTickets(week: GoalsWeek): HTMLElement {
  const head = ['Task', 'Engine', 'Points', 'Runs', 'First Task write', 'First ready', 'Observed landing', 'Exact host merge time', 'Write → ready', 'Write → landing', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept', 'Implementer answers', 'Coordinator answers', 'Plan approvals'];
  return stTable(head, week.tickets.map((ticket) => [
    `${ticket.workspace}/${ticket.ticket}`, GL_ENGINES[ticket.engine], ticket.points === null ? 'no points' : String(ticket.points), String(ticket.runs), glFirstWrite(ticket), glTime(ticket.first_ready),
    `${glTime(ticket.landed_at)} (${ticket.landing === 'merge_request' ? 'merge request' : 'on the target'})`,
    // The host's own string, as it wrote it.
    ticket.merged_at ?? 'Unknown',
    ticket.to_ready_s === null ? 'unknown' : stDuration(ticket.to_ready_s), ticket.to_merge_s === null ? 'unknown' : stDuration(ticket.to_merge_s),
    glMeasure(ticket.claude_usd, stMoney), glMeasure(ticket.claude_tokens, stTokens), glMeasure(ticket.codex_tokens, stTokens),
    `${glActions(ticket.actions)}${ticket.actions_partial ? ' (partial)' : ''}`, glFindings(ticket.findings_at_accept, ticket.findings_unknown),
    glAnswers(ticket.question_responses.implementer), glAnswers(ticket.question_responses.coordinator), glApprovals(ticket),
  ]));
}

// The weekly table: one row per week, newest first, and below a week shown open its Tasks.
function glWeeks(data: GoalsPayload): HTMLElement {
  const section = stSection('Weekly delivery');
  section.append(el('p', 'muted fs13', 'Weeks start on Monday, local time; a Task counts in the week of its first observed landing. Per point: the sum of the measurements over the points of the Tasks that have both. Elapsed time runs from the first recorded Task write before the first Start (writes outside the factory included); without one, from the start of the first stored Task check, counted as estimated. Claude USD is the SDK\'s API-equivalent cost; Codex USD is not available. Answers: the Implementer\'s questions timed from its stop to your message that answered it, the coordinator\'s questions about the Task from the ask to its answer (general questions left out); the mean counts Tasks without points too. Plan approvals: one per approved revision of the Task file.'));
  const head = ['Week', 'Tasks', 'Points', 'Write → landing', 'Write → ready', 'Claude USD', 'Claude tokens', 'Codex tokens', 'Say / Settle / Accept / Quick fix', 'Findings at Accept', 'Implementer answers', 'Coordinator answers', 'Plan approvals', 'Findings of human MR reviews', 'Recorded linked bugs', ''];
  const table = stTable(head, []);
  const tbody = table.querySelector('tbody')!;
  for (const week of data.weeks) {
    const row = el('tr');
    const shown = gl.open.has(week.week);
    let toggle: Node = document.createTextNode('');
    if (week.tickets.length > 0) {
      const node = button('btn small', shown ? 'Hide Tasks' : `Show ${week.tickets.length} Task${week.tickets.length === 1 ? '' : 's'}`, { gl: `week-${week.week}` });
      node.setAttribute('aria-expanded', String(shown));
      node.addEventListener('click', () => {
        if (!gl.open.delete(week.week)) {
          gl.open.add(week.week);
        }
        renderGoals();
      });
      toggle = node;
    }
    const actions = el('div');
    actions.append(el('div', '', glActions(week.actions)));
    if (week.actions_partial > 0) {
      actions.append(el('div', 'muted fs12', `${week.actions_partial} with partial counts`));
    }
    const cells: Array<string | Node> = [
      week.week, String(week.completed), `${week.points} (${week.pointed} of ${week.completed} pointed)`,
      glSeries(week.to_merge, stDuration), glSeries(week.to_ready, stDuration), glSeries(week.claude_usd, stMoney), glSeries(week.claude_tokens, stTokens), glSeries(week.codex_tokens, stTokens),
      actions, glFindings(week.findings_at_accept, week.findings_unknown),
      glWeekAnswers(week.question_responses.implementer), glWeekAnswers(week.question_responses.coordinator), String(week.plan_approval_count),
      glHumanFindings(week), glLinkedBugs(week), toggle,
    ];
    for (const cell of cells) {
      const td = el('td');
      td.append(cell);
      row.append(td);
    }
    tbody.append(row);
    if (shown) {
      const detail = el('tr', 'gl-detail');
      const td = el('td');
      td.setAttribute('colspan', String(head.length));
      td.append(glTickets(week));
      detail.append(td);
      tbody.append(detail);
    }
  }
  section.append(table);
  return section;
}

// The budget calibration's columns, as sf budget prints them, and its reasons in words.
const GL_BUDGET_COLUMNS: readonly string[] = ['Points', 'Provider', 'Unit', 'Observed', 'Measured', 'Measured share', 'Partial', 'Without usable measurements', 'Median', 'Warning', 'Stop', 'Reason'];
const GL_BUDGET_REASONS: Record<NonNullable<BudgetCalibrationRow['reason']>, string> = { insufficient_samples: 'Insufficient samples', unusable_median: 'Unusable median' };
// A number in full (the fractions kept, as sf budget prints it); — for none.
const glNumber = (value: number | null): string => (value === null ? '—' : String(value));

// The chosen workspace's budget calibration: its window, sample minimum, rows and coverage; a prompt
// for every workspace, and a wait while the payload shown is of another choice.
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
  section.append(el('p', 'muted fs13', `Landing window (UTC): ${report.window_start} to ${report.window_end}. Minimum measured runs: ${report.minimum_samples}. Typical cost is the median of the measured runs of the same story-point size and provider (Claude in the SDK's API-equivalent USD, Codex in input plus output tokens); the proposed warning is 2× the median and the stop 3×. Proposed only: nothing is enforced.`));
  section.append(stTable(GL_BUDGET_COLUMNS, report.rows.map((row) => [
    String(row.points), row.provider === 'claude' ? 'Claude' : 'Codex', row.unit === 'usd' ? 'USD' : 'tokens', String(row.observed), String(row.measured), glNumber(row.measured_share),
    String(row.partial), String(row.without_usable_measurements), glNumber(row.median), glNumber(row.proposed_warning), glNumber(row.proposed_stop),
    row.reason === null ? '—' : GL_BUDGET_REASONS[row.reason],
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
function glCoverage(data: GoalsPayload): HTMLElement[] {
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
  return [coverage];
}

function renderGoals(): void {
  if (ui.screen !== 'goals') {
    return;
  }
  const page = byId('goals');
  const data = gl.data;
  const backButton = button('btn back', '← Board ', { back: '', gl: 'back' });
  backButton.append(el('span', 'kbd', 'Esc'));
  backButton.setAttribute('title', 'Back to the board (Esc)');
  const t1 = el('div', 't1');
  t1.append(el('span', 'title', 'Goals'));
  const pick = el('select', 'dg-pick');
  pick.setAttribute('aria-label', 'Workspace');
  pick.dataset.gl = 'workspace';
  const names = [...new Set([...(data?.workspaces ?? []), ...(gl.workspace === null ? [] : [gl.workspace])])];
  for (const [value, text] of [['', 'All workspaces'], ...names.map((name): [string, string] => [name, name])] as Array<[string, string]>) {
    const option = el('option', '', text);
    option.value = value;
    pick.append(option);
  }
  pick.value = gl.workspace ?? '';
  pick.addEventListener('change', () => {
    gl.workspace = pick.value === '' ? null : pick.value;
    renderGoals();
    void loadGoals();
  });
  const refresh = button('btn', 'Refresh', { gl: 'refresh' });
  refresh.addEventListener('click', () => void loadGoals());
  const tools = el('div', 'tools');
  tools.append(pick, refresh);
  const t2 = el('div', 't2');
  if (data !== null) {
    t2.append(el('span', '', `${data.workspace ?? 'All workspaces'} · as of ${localTime(data.generated_at).slice(11, 16)}`));
  }
  const head = el('header', 'jhead');
  head.append(backButton, t1, tools, t2);
  const body = el('div', 'st-body');
  if (gl.error !== null) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { gl: 'retry' });
    retry.addEventListener('click', () => void loadGoals());
    card.append(el('p', 'err-text fs13', `The goals could not be read (${gl.error}).`), retry);
    body.append(card);
  } else if (data === null) {
    body.append(el('p', 'muted fs13', 'Loading the goals…'));
  } else {
    if (data.weeks.length === 0) {
      const card = el('div', 'card2');
      card.append(el('p', 'fs13', 'No data yet: no Task has an observed landing.'));
      body.append(card);
    } else {
      body.append(glWeeks(data), glEngines(data));
    }
    body.append(glBudget(data), ...glCoverage(data));
  }
  // The focus stays on the control it was on; the scroll where it was.
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.gl : undefined;
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const wrap = el('div', 'form2');
  wrap.append(body);
  page.replaceChildren(head, wrap);
  wrap.scrollTop = scroll;
  if (focused !== undefined) {
    [...page.querySelectorAll<HTMLElement>('[data-gl]')].find((node) => node.dataset.gl === focused)?.focus();
  }
}
