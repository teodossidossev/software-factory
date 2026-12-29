// round-causes.js, the part "Rounds and waiting" of the job page between Review results and the Stream:
// what opened each published round, what it cost and how long each stop waited. The server counts. An
// explanation of the run (watcher.js) stands on top of it. Above the part stands the line of a job that is
// out of the usual before its end.
'use strict';

// The order of equal numbers in the line of the part.
const RC_COUNTED: ReadonlyArray<readonly [Exclude<RoundCause, 'first' | 'unknown'>, string]> = [
  ['review', 'from review findings'], ['tests', 'from failed tests'], ['message', 'from your message'], ['other', 'other'],
];
const RC_CAUSE: Readonly<Record<RoundCause, string>> = {
  first: 'First implementation', review: 'Review findings', tests: 'Failed tests', message: 'Your message', other: 'Other', unknown: 'Not known',
};
const RC_NOTE: Readonly<Record<CauseNote, string>> = { guard: 'guard', conflict: 'conflict', checks: 'checks', answer: 'after your answer' };

// The job and the run that the part shows, and what it was drawn from.
let rcJob: string | null = null;
let rcRun: string | null = null;
let rcDrawn = '';

// The hour, with the date before it on another day than today.
const rcWhen = (ts: string): string => (localDay(ts) === today() ? clock(ts) : localTime(ts).slice(0, 16));

const rcSince = (stop: StopWait): string => `waiting since ${rcWhen(stop.at)}`;
// In milliseconds. Null while the stop is open.
const rcWaited = (stop: StopWait): number | null => (stop.until === null ? null : Date.parse(stop.until) - Date.parse(stop.at));

function rcRoundsText(rounds: RoundCauses['rounds']): string {
  const number = (cause: RoundCause): number => rounds.filter((round) => round.cause === cause).length;
  // A stable sort, so equal numbers keep their order.
  const causes = RC_COUNTED.map(([cause, words]) => ({ n: number(cause), words })).sort((a, b) => b.n - a.n);
  const named = [...causes, { n: number('unknown'), words: 'not known' }].filter(({ n }) => n > 0).map(({ n, words }) => `${n} ${words}`);
  return `${counted(rounds.length, 'round')}${named.length === 0 ? '' : `: ${named.join(', ')}`}`;
}

function rcStopsText(stops: readonly StopWait[]): string {
  if (stops.length === 0) {
    return 'no stops';
  }
  const ended = stops.flatMap((stop) => rcWaited(stop) ?? []);
  const open = stops.find((stop) => stop.until === null);
  return [
    counted(stops.length, 'stop'),
    ...(ended.length === 0 ? [] : [dur(ended.reduce((sum, ms) => sum + ms, 0))]),
    ...(open === undefined ? [] : [rcSince(open)]),
  ].join(', ');
}

const rcAmount = (cost: RoundCost): string => (cost.usd === null ? 'not known' : `${cost.complete ? '' : 'at least '}${money(cost.usd)}`);

function rcRow(head: string, cause: Node | null, cost: RoundCost): HTMLElement {
  const row = el('tr');
  const name = el('th', '', head);
  name.setAttribute('scope', 'row');
  row.append(name);
  if (cause === null) {
    name.setAttribute('colspan', '2');
  } else {
    row.append(cause);
  }
  row.append(el('td', 'num', rcAmount(cost)));
  return row;
}

function rcCause(round: RoundCauses['rounds'][number]): HTMLElement {
  const cell = el('td', '', RC_CAUSE[round.cause]);
  if (round.note !== null) {
    cell.append(el('span', 'muted', ` · ${RC_NOTE[round.note]}`));
  }
  return cell;
}

function rcTable(causes: RoundCauses): HTMLElement[] {
  const rows = [
    ...(causes.before === null ? [] : [rcRow('Workflow steps outside the rounds', null, causes.before)]),
    ...causes.rounds.map((round) => rcRow(String(round.number), rcCause(round), round)),
    ...(causes.outside === null ? [] : [rcRow('Everything else outside the rounds', null, causes.outside)]),
  ];
  if (rows.length === 0) {
    return [];
  }
  const table = el('table', 'rc-table');
  table.setAttribute('aria-label', 'Rounds and their cost');
  const names = el('tr');
  for (const [className, text] of [['', 'Round'], ['', 'Began with'], ['num', 'Cost']] as const) {
    const name = el('th', className, text);
    name.setAttribute('scope', 'col');
    names.append(name);
  }
  const head = el('thead');
  head.append(names);
  const body = el('tbody');
  body.append(...rows);
  table.append(head, body);
  return [table, el('p', 'muted', 'What Codex did has no price and is not in it.')];
}

function rcStops(stops: readonly StopWait[]): HTMLElement[] {
  if (stops.length === 0) {
    return [];
  }
  const list = el('ul', 'rc-stops');
  list.setAttribute('aria-label', 'Stops');
  list.append(...stops.map((stop) => {
    const item = el('li');
    const ms = rcWaited(stop);
    item.append(el('span', 'rc-reason', stopEntry(stop.code, stop.message).reason), ' ', el('span', 'rc-waited', ms === null ? rcSince(stop) : `${rcWhen(stop.at)}, waited ${dur(ms)}`));
    return item;
  }));
  return [list];
}

// Draws the line of a job that is out of the usual, then the part.
// A redraw of the same run keeps the part open or closed, also when its explanation comes. A job that is
// opened, and another run, begin closed, or open with an explanation; without a run the page has no
// detail yet, as when it opens. A late detail of a run before the shown one changes nothing.
// renderReviewResults, which runs first, keeps that run.
function renderRoundCauses(): void {
  const detail = shownDetail();
  const run = detail?.job.created_at ?? null;
  if (olderStepFilesRun(ui.job, run)) {
    return;
  }
  // The line of a job that is out of the usual stands above the part, also when there is no part.
  const line = byId('job-unusual');
  const unusual = detail?.job.unusual;
  line.hidden = unusual === undefined;
  if (line.textContent !== (unusual ?? '')) {
    line.textContent = unusual ?? '';
  }
  const panel = byIdAs('round-causes', 'details');
  const watched = detail?.watcher;
  if (run === null || rcJob !== ui.job || rcRun !== run) {
    panel.open = watched !== undefined && watched.summary !== null;
    [rcJob, rcRun] = [ui.job, run];
  }
  const causes = detail?.round_causes;
  const signature = causes === undefined ? '' : JSON.stringify([ui.job, run, today(), causes, watched]);
  if (signature === rcDrawn) {
    return;
  }
  rcDrawn = signature;
  panel.hidden = causes === undefined;
  const body = byId('round-causes-body');
  if (causes === undefined) {
    body.replaceChildren();
    return;
  }
  byId('round-causes-title').textContent = ['Rounds and waiting', ...(causes.rounds.length === 0 ? [] : [rcRoundsText(causes.rounds)]), rcStopsText(causes.stops)].join(' · ');
  body.replaceChildren(
    ...(watched === undefined ? [] : [wtExplanation(watched)]), ...rcTable(causes), ...rcStops(causes.stops),
    el('p', 'muted', 'Counted here are published rounds and stops because of a problem. The bar above the Stream counts the rounds that it shows and every wait.'),
  );
}
