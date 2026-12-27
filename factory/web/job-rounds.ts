// job-rounds.js, stream rounds and the job's progress strip.
'use strict';

// Stream rounds

// Cache the switch in memory so it works when localStorage is blocked.
const SHOW_EVERYTHING_KEY = 'sf-stream-show-everything';
let everything: boolean | null = null;
const everythingShown = (): boolean => (everything ??= store.get(SHOW_EVERYTHING_KEY) === 'on');

// The display number `n` is null for MR preparation and 0 for the workflow steps before the first
// change. `it` selects the published iteration's Report and is null until a changes entry records
// the publication.
interface Round {
  id: string;
  n: number | null;
  it: number | null;
  entries: ShownEntry[];
}

// A user message, implementation prompt or new Fix opens a round when there is no round yet,
// the current round has published, or MR preparation is open. A repeated Fix cannot open a round.
function groupRounds(list: readonly ShownEntry[]): Round[] {
  const rounds: Round[] = [];
  const prefix: ShownEntry[] = [];
  const fixes = new Set<number>();
  let current: Round | null = null;
  let published = false;
  let groups = 0;
  const open = (n: number | null): Round => {
    groups += 1;
    const round: Round = { id: n === null ? `mr${groups}` : `r${n}`, n, it: null, entries: [] };
    rounds.push(round);
    published = false;
    return round;
  };
  const lastNumber = (): number => rounds.reduce((last, round) => (round.n === null ? last : Math.max(last, round.n)), 0);
  for (const entry of list) {
    if (entry.t === 'prompt' && (entry.kind === 'mr' || entry.kind === 'conflict')) {
      current = current !== null && current.n === null ? current : open(null);
      current.entries.push(entry);
      continue;
    }
    const fix = entry.t === 'prompt' && entry.kind === 'fix' && typeof entry.fix_n === 'number' ? entry.fix_n : null;
    const repeated = fix !== null && fixes.has(fix);
    if (fix !== null) {
      fixes.add(fix);
    }
    const opener = entry.t === 'user' || (entry.t === 'prompt' && (entry.kind === 'implement' || (entry.kind === 'fix' && !repeated)));
    if (opener && (current === null || current.n === null || published)) {
      current = open(lastNumber() + 1);
    }
    if (current === null) {
      prefix.push(entry);
      continue;
    }
    // A user message can start the next round before reviews and other checks finish.
    // Keep their results with the round that published the iteration they checked.
    const target = entry.t === 'verdict' || entry.t === 'simplify' || entry.t === 'last_review' || entry.t === 'own_step' ? rounds.find((round) => round.it === entry.it) : undefined;
    (target ?? current).entries.push(entry);
    if (entry.t === 'changes' && target === undefined) {
      published = true;
      current.it ??= entry.it;
    }
  }
  // Entries from before the first round join it, unless workflow steps ran there.
  if (prefix.length > 0 && (shownDetail()?.own_steps !== undefined || prefix.some((entry) => entry.t === 'state' && entry.to === 'running_step'))) {
    return [{ id: 'steps', n: 0, it: null, entries: prefix }, ...rounds];
  }
  if (prefix.length > 0) {
    const first = rounds[0] ?? open(1);
    first.entries.unshift(...prefix);
  }
  return rounds;
}

// Match severityTag's default of major for findings without a severity.
const isSerious = (item: { severity?: unknown }): boolean => item.severity === undefined || item.severity === null || item.severity === 'blocker' || item.severity === 'major';
const verdictItems = (entry: Extract<ShownEntry, { t: 'verdict' }>): StreamItem[] => (Array.isArray(entry.items) ? entry.items : []);
// Match the note formats in src/watch.ts so housekeeping stays out of the default Stream.
const isGateLevelNote = (entry: ShownEntry): boolean => entry.t === 'note' && /^Codex gate: [a-z]+, (?:runs|skipped) /.test(String(entry.text ?? ''));
const isHousekeeping = (entry: ShownEntry): boolean => isGateLevelNote(entry) || (entry.t === 'note' && /^placeholders removed: /.test(String(entry.text ?? '')));

// Keep underscores in file and setting names and preserve glob stars inside code spans.
const LIST_MARK = /^(\s*)(?:[-*+]|\d+\.)\s/;
const HEADING = /^#{1,6}(?:\s|$)/;
const plainText = (line: string): string => line.trim().replace(LIST_MARK, '').trim().replace(HEADING, '')
  .split(/(`[^`]+`)/).map((part) => (/^`[^`]+`$/.test(part) ? part.slice(1, -1) : part.replace(/\*\*|`/g, ''))).join('').trim();

interface DoneItem {
  kind: 'lead' | 'item' | 'sub';
  text: string;
}

// Read the first paragraph of ## Done. Unmarked lines form the lead or continue a list item.
function doneItems(text: string | undefined): DoneItem[] {
  const lines = (text ?? '').split('\n');
  const at = lines.findIndex((line) => /^##\s+Done\b/.test(line));
  const items: DoneItem[] = [];
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    if (HEADING.test(line) || (line.trim() === '' && items.length > 0)) {
      break;
    }
    if (line.trim() === '') {
      continue;
    }
    const mark = LIST_MARK.exec(line);
    const last = items.at(-1);
    if (mark !== null) {
      items.push({ kind: mark[1] === '' ? 'item' : 'sub', text: line.slice(mark[0].length).trim() });
    } else if (last !== undefined) {
      last.text = `${last.text} ${line.trim()}`.trim();
    } else {
      items.push({ kind: 'lead', text: line.trim() });
    }
  }
  return items.filter((item) => item.text !== '');
}

const DONE_SHOWN = 6;
function doneNode(done: readonly DoneItem[]): HTMLElement {
  const block = el('div', 'summary rdone prose');
  const add = (line: HTMLElement, text: string): void => {
    line.append(...prose(text));
    block.append(line);
  };
  const lead = done[0]?.kind === 'lead' ? done[0] : undefined;
  if (lead !== undefined) {
    add(el('div'), lead.text);
  }
  const items = lead === undefined ? done : done.slice(1);
  for (const { kind, text } of items.slice(0, DONE_SHOWN)) {
    add(el('div', kind === 'sub' ? 'ritem sub' : 'ritem', '• '), text);
  }
  if (items.length > DONE_SHOWN) {
    block.append(el('div', 'muted', `and ${items.length - DONE_SHOWN} more in the Report`));
  }
  return block;
}

function doneLine(done: readonly DoneItem[]): string {
  const [first = '', next = ''] = done.map((item) => plainText(item.text));
  const line = first.endsWith(':') ? `${first} ${next}`.trim() : first;
  return line.split(/(?<=[.!?])\s+/)[0] ?? line;
}

function messageLine(text: unknown): string {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => plainText(line) !== '');
  return plainText(lines.find((line) => !HEADING.test(line)) ?? lines[0] ?? '');
}

// The workflow steps say how many are done. A round prefers the Report's Done section over the latest
// Implementer or MR writer message.
function roundSummary(round: Round): string {
  const ownSteps = round.n === 0 ? shownDetail()?.own_steps : undefined;
  if (ownSteps !== undefined) {
    return ownStepsDone(ownSteps);
  }
  const done = round.it === null ? [] : doneItems(state.cache.get(`${round.it}/report`));
  if (done.length > 0) {
    return doneLine(done);
  }
  const text = [...round.entries].reverse().find((entry) => entry.t === 'text' && (entry.who === 'implementer' || entry.who === 'mr'));
  if (text?.t === 'text') {
    return messageLine(text.text);
  }
  const prompt = round.entries.find((entry) => entry.t === 'prompt');
  return prompt?.t === 'prompt' && prompt.kind !== 'mr' ? firstLine(prompt.first) : '';
}

function roundChips(round: Round, current: boolean): HTMLElement[] {
  const chips: HTMLElement[] = [];
  for (const [who, name] of [['claude', 'Claude'], ['codex', 'Codex']] as const) {
    const verdict = [...round.entries].reverse().find((entry) => entry.t === 'verdict' && entry.who === who);
    if (verdict?.t === 'verdict') {
      const items = verdictItems(verdict);
      const clean = (verdict.effective ?? verdict.verdict) === 'clean';
      chips.push(el('span', clean ? 'rchip ok' : 'rchip warn', clean ? `${name} ✓` : `${name}: ${items.filter(isSerious).length || items.length} to fix`));
    }
  }
  const live = stopKey();
  if (round.entries.some((entry) => entry.t === 'state' && entry.to === 'needs_human')) {
    chips.push(el('span', 'rchip warn', round.entries.some((entry) => entry.k === live) ? 'waiting for you' : 'stopped'));
  }
  const job = shownJob();
  if (current && job !== null && RUNNING.includes(job.state) && job.state !== 'waiting_limit') {
    chips.push(el('span', 'rchip now', job.state === 'awaiting_review' ? 'in review' : 'working'));
  }
  return chips;
}

function roundTime(round: Round, current: boolean): string {
  const times = round.entries.map((entry) => entry.ts).filter((ts): ts is string => typeof ts === 'string' && !Number.isNaN(Date.parse(ts)));
  const [start, end] = [times[0], times.at(-1)];
  if (start === undefined || end === undefined) {
    return '';
  }
  const job = shownJob();
  return current && job !== null && RUNNING.includes(job.state) ? `since ${clock(start)}` : `${clock(start)}–${clock(end)} · ${dur(Date.parse(end) - Date.parse(start))}`;
}

// With Show everything off, null hides the entry and 'same' keeps its full Stream rendering.
function readBody(entry: ShownEntry): Array<Node | string> | 'same' | null {
  switch (entry.t) {
    case 'prompt':
      return entry.kind === 'continue' ? null : [...promptNodes(entry, false, false), ...imagesLine(entry)];
    case 'user':
    case 'simplify':
    case 'last_review':
    case 'own_step':
      return 'same';
    case 'text':
      return entry.who === 'implementer' || entry.who === 'mr' ? 'same' : null;
    case 'state':
      return ['needs_human', 'running_step', 'completed'].includes(entry.to) || (typeof entry.text === 'string' && entry.text !== '') ? 'same'
        : entry.from === 'needs_human' ? [el('b', '', `After the stop: ${STATE_TEXT(entry)}`)] : null;
    case 'verdict':
      return [readVerdict(entry)];
    case 'changes': {
      const done = doneItems(state.cache.get(`${entry.it}/report`));
      return [changesEntry(entry), ...(done.length === 0 ? [] : [doneNode(done)])];
    }
    case 'tests':
    case 'tests_result':
      return [el('div', 'line', testsLine(entry)), ...testsUnder(entry)];
    case 'tool':
    case 'result':
      return null;
    default:
      return isHousekeeping(entry) ? null : 'same';
  }
}

function readVerdict(entry: Extract<ShownEntry, { t: 'verdict' }>): HTMLElement {
  const items = verdictItems(entry);
  const effective = entry.effective ?? entry.verdict;
  const block = el('div', 'block');
  const head = el('div', 'bh', `${entry.who === 'codex' ? 'Codex check' : 'Claude review'} · round ${entry.it} `);
  head.append(el('span', `verdict ${effective === 'clean' ? 'clean' : 'fix'}`, effective === 'clean' ? 'clean' : 'asks for fixes'),
    el('span', 'muted light', items.length > 0 ? counted(items.length, 'finding') : 'no findings'));
  block.append(head);
  if (typeof entry.summary === 'string' && entry.summary !== '') {
    const summary = el('div', 'summary');
    summary.append(...prose(firstLine(entry.summary)));
    block.append(summary);
  }
  const serious = items.map((item, index) => ({ item, index })).filter(({ item }) => isSerious(item));
  const notes = items.map((item, index) => ({ item, index })).filter(({ item }) => !isSerious(item));
  if (serious.length > 0) {
    const list = el('ul', 'findings');
    list.append(...serious.map(({ item, index }) => findingHtml(item, index, entry.it)));
    block.append(list);
  }
  if (notes.length > 0) {
    const key = `${entry.k}/notes`;
    const open = ui.open.has(key);
    block.append(toggleButton(key, open ? 'Hide the notes' : `Show the notes (${notes.length})`));
    if (open) {
      const list = el('ul', 'findings');
      list.append(...notes.map(({ item, index }) => findingHtml(item, index, entry.it)));
      block.append(list);
    }
  }
  return block;
}

function roundEntries(round: Round, everything: boolean): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  let prev: string | null = null;
  const jumps = round.n === 0 && shownDetail()?.own_steps !== undefined;
  for (const entry of round.entries) {
    const body = everything ? 'same' : readBody(entry);
    if (body === null) {
      continue;
    }
    const { node, label } = entryHtml(entry, prev, round.n === 0);
    // The name of a step in the row above the Stream leads here.
    if (jumps && ownEntryStep(entry) !== undefined) {
      node.id = ownEntryId(entry.k);
      node.tabIndex = -1;
    }
    prev = label;
    if (body !== 'same') {
      node.querySelector('.body')?.replaceChildren(...body);
    } else if (everything && isGateLevelNote(entry)) {
      node.querySelector('.body')?.prepend(el('span', 'tag', 'gate level'), ' ');
    }
    nodes.push(node);
  }
  return nodes.length > 0 ? nodes : [el('li', 'rempty muted', 'Nothing to read in this round yet. Show everything lists each step.')];
}

// ui.open records departures from the default, which opens only the last round.
const roundOpen = (round: Round, current: boolean): boolean => ui.open.has(`round/${round.id}`) !== current;

function roundNode(round: Round, current: boolean, everything: boolean): HTMLElement {
  const open = roundOpen(round, current);
  const item = el('li', `round${open ? ' open' : ''}${current ? ' current' : ''}`);
  item.dataset.id = round.id;
  const head = button('rhead', '', { round: round.id });
  head.setAttribute('aria-expanded', String(open));
  const summary = el('span', 'rsum', roundSummary(round));
  summary.setAttribute('title', summary.textContent ?? '');
  head.append(el('b', 'rname', round.n === null ? 'MR preparation' : round.n === 0 ? 'Workflow steps' : `Round ${round.n}`), summary, el('span', 'rchips'), el('span', 'rtime', roundTime(round, current)));
  head.querySelector('.rchips')?.append(...roundChips(round, current));
  item.append(head);
  if (open) {
    const body = el('ol', 'rbody');
    body.append(...roundEntries(round, everything));
    item.append(body);
  }
  return item;
}

function roundsBar(rounds: readonly Round[]): HTMLElement[] {
  const all = shownEntries();
  const numbered = rounds.filter((round) => round.n !== null && round.n > 0).length;
  const stepsAlone = rounds.length === 1 && rounds[0]?.n === 0;
  const stops = all.filter((entry) => entry.t === 'state' && entry.to === 'needs_human').length;
  const messages = all.filter((entry) => entry.t === 'user').length;
  // Workflow steps alone have no rounds and take no messages, so only their stops count.
  const counts = el('span', 'rcount', stepsAlone ? counted(stops, 'stop') : `${counted(numbered, 'round')}${state.streamEnd ? '' : ' loaded'} · ${counted(stops, 'stop')} · ${counted(messages, 'message')} to the job`);
  const allOpen = rounds.length > 0 && rounds.every((round, index) => roundOpen(round, index === rounds.length - 1));
  const groups = stepsAlone && shownDetail()?.own_steps !== undefined ? 'workflow steps' : 'all rounds';
  const openAll = button('linkish', `${allOpen ? 'Close' : 'Open'} ${groups}`, { rounds: allOpen ? 'close' : 'open' });
  openAll.disabled = rounds.length === 0;
  const everything = button('switchbtn', '', { everything: '' });
  everything.setAttribute('role', 'switch');
  everything.setAttribute('aria-checked', String(everythingShown()));
  everything.append(el('span', 'knob'), el('span', '', 'Show everything'));
  const tools = el('span', 'rtools');
  tools.append(openAll, everything);
  return [counts, tools];
}

// Remember in-flight Report reads for this job selection so a redraw won't request them again.
let reportsAsked: { cache: Map<string, string>; its: Set<number> } = { cache: state.cache, its: new Set() };
function askReports(rounds: readonly Round[]): void {
  const key = state.key;
  if (key === null) {
    return;
  }
  if (reportsAsked.cache !== state.cache) {
    reportsAsked = { cache: state.cache, its: new Set() };
  }
  for (const round of rounds) {
    if (round.it === null || state.cache.has(`${round.it}/report`) || reportsAsked.its.has(round.it)) {
      continue;
    }
    reportsAsked.its.add(round.it);
    void iterationText(key, round.it, 'report').then((text) => {
      if (text !== undefined && state.key === key) {
        renderRounds();
      }
    });
  }
}

const STREAM_CONTROLS = 'button, input, textarea, select, a[href]';
const STREAM_HOLDERS = 'li.e[data-k], li.round[data-id], #rounds-bar';

// Restore focus to the same entry, round or toolbar control, with its text selection.
function keepStreamFocus(wrap: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  const holder = active !== null && active !== undefined && isElement(active) && wrap.contains(active) ? active.closest<HTMLElement>(STREAM_HOLDERS) : null;
  if (active === null || active === undefined || holder === null) {
    work();
    return;
  }
  const place = [...holder.querySelectorAll(STREAM_CONTROLS)].indexOf(active);
  const href = active.getAttribute('href');
  const box = active as Partial<HTMLInputElement>;
  const selection = typeof box.selectionStart === 'number' && typeof box.selectionEnd === 'number' ? [box.selectionStart, box.selectionEnd] as const : null;
  const k = holder.dataset.k;
  const id = holder.dataset.id;
  work();
  const again = holder.id === 'rounds-bar' ? $('rounds-bar')
    : [...wrap.querySelectorAll<HTMLElement>(k !== undefined ? 'li.e[data-k]' : 'li.round[data-id]')].find((node) => (k !== undefined ? node.dataset.k === k : node.dataset.id === id)) ?? null;
  // An entry that a step's name led to has the focus itself.
  if (active === holder) {
    again?.focus({ preventScroll: true });
    return;
  }
  const controls = [...(again?.querySelectorAll<HTMLElement>(STREAM_CONTROLS) ?? [])];
  // Match a link by href first because a test result can insert a button before it.
  const control = (href === null ? undefined : controls.find((node) => node.getAttribute('href') === href)) ?? controls[place];
  if (control === undefined || control === document.activeElement) {
    return;
  }
  control.focus();
  const input = control as Partial<HTMLInputElement>;
  if (selection !== null && typeof input.setSelectionRange === 'function') {
    input.setSelectionRange(selection[0], selection[1]);
  }
}

// Stay at the bottom if the user was there, otherwise keep the scroll position.
function renderRounds(): void {
  const wrap = byId('streamwrap');
  const bottom = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 8;
  const top = wrap.scrollTop;
  const rounds = groupRounds(shownEntries());
  const everything = everythingShown();
  keepStreamFocus(wrap, () => {
    byId('rounds-bar').replaceChildren(...roundsBar(rounds));
    byId('stream').replaceChildren(...rounds.map((round, index) => roundNode(round, index === rounds.length - 1, everything)));
  });
  wrap.scrollTop = bottom ? wrap.scrollHeight : top;
  state.stopSig = stopSignature();
  markSel(false);
  askReports(rounds);
}

function roundsAct(data: DOMStringMap): void {
  const rounds = groupRounds(shownEntries());
  if (data.round !== undefined) {
    const key = `round/${data.round}`;
    if (!ui.open.delete(key)) {
      ui.open.add(key);
    }
  } else if (data.rounds !== undefined) {
    rounds.forEach((round, index) => {
      const current = index === rounds.length - 1;
      if ((data.rounds === 'open') !== current) {
        ui.open.add(`round/${round.id}`);
      } else {
        ui.open.delete(`round/${round.id}`);
      }
    });
  } else {
    everything = !everythingShown();
    store.set(SHOW_EVERYTHING_KEY, everything ? 'on' : 'off');
  }
  renderRounds();
}

// Progress strip

type StripState = 'done' | 'current' | 'waiting' | 'stopped';
// Cypress progress can wrap so the full note stays visible.
interface StripStep {
  name: string;
  state: StripState;
  note: string;
  wrap?: true;
}
// These groups use canonical stop codes from src/stops.ts.
const TURN_STOPS: readonly string[] = ['max_turns', 'session_failed', 'usage_limit', 'serve_restarted', 'sandbox_unavailable', 'tool_stalled', 'implementer_question', 'publish_failed', 'unreviewed_change'];
const CLAUDE_STOPS: readonly string[] = ['review_failed'];
const CODEX_STOPS: readonly string[] = ['gate_failed', 'gate_rounds', 'gate_budget'];
const LEDGER_STOPS: readonly string[] = ['escalated', 'review_disputed', 'review_churn', 'iteration_limit'];
const MR_STOPS: readonly string[] = ['mr_failed', 'mr_serve_restarted', 'guard_hit', 'mr_text_missing', 'mr_empty', 'mr_conflict', 'builds_on_not_ready', 'fetch_failed', 'worktree_remove_failed', 'simplify_offered'];
const PUSH_STOPS: readonly string[] = ['mr_push_failed', 'mr_push_protected'];
const OFF: Omit<StripStep, 'name'> = { state: 'done', note: 'Off' };
const UNKNOWN: Omit<StripStep, 'name'> = { state: 'waiting', note: 'not known' };

// Strip punctuation to compare an ISO UTC time with the timestamp prefix of an attempt ID.
const attemptTime = (iso: string): string => iso.replace(/[-:.]/g, '');

// Only Task checks started before the job count toward its Plan step.
function planStep(job: JobRow, detail: JobDetail | null): StripStep {
  const start = attemptTime(String(job.created_at ?? ''));
  const check = (detail?.review_results ?? []).filter((result) => result.step === 'task_check' && result.attempt < start).at(-1);
  const note = detail === null ? 'not known' : check === undefined ? 'not checked' : check.status === 'pass' ? 'checked' : check.status === 'findings' ? `checked: ${counted(check.findings.length, 'finding')}`
    : check.status === 'fail' ? 'check failed' : 'check waited for you';
  return { name: 'Plan', state: 'done', note };
}

function implementStep(job: JobRow): StripStep {
  const round = `round ${shownIteration(job)}`;
  const stopped = (job.state === 'needs_human' && TURN_STOPS.includes(job.stop_code ?? ''))
    || ((job.state === 'paused' || job.state === 'waiting_limit') && job.paused?.from === 'working');
  if (job.state === 'starting' || job.state === 'working') {
    return { name: 'Implement', state: 'current', note: round };
  }
  return stopped ? { name: 'Implement', state: 'stopped', note: `${round}: stopped` } : job.iteration > 0 ? { name: 'Implement', state: 'done', note: `round ${job.iteration}` } : { name: 'Implement', state: 'waiting', note: 'not yet' };
}

type Reviewer = 'review' | 'gate';
const REVIEWERS: Readonly<Record<Reviewer, { handler: 'claude_review' | 'codex_gate'; name: string; subject: string }>> = {
  review: { handler: 'claude_review', name: "Claude's review", subject: "Claude's review" },
  gate: { handler: 'codex_gate', name: 'Codex check', subject: 'The Codex check' },
};
// Null means unknown. Without step facts, assume the gate runs and use the job's Claude setting.
const reviewerRuns = (job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean | null =>
  (detail?.steps_facts !== undefined ? detail.steps_facts.enabled[REVIEWERS[kind].handler] : kind === 'gate' || claudeOn(job));

interface ReviewersNow {
  review: boolean | null;
  gate: boolean | null;
}
// Review facts apply only to the same job and iteration as the row.
function reviewersNow(job: JobRow, detail: JobDetail | null): ReviewersNow {
  const own = detail !== null && keyOf(detail.job) === keyOf(job) && detail.job.iteration === job.iteration ? detail : null;
  const gate = reviewerRuns(job, own, 'gate');
  return { review: reviewerRuns(job, own, 'review'), gate: gate === true && own?.steps_facts?.gate_level === 'none' ? false : gate };
}

const PAST_REVIEWS: readonly string[] = ['preparing_mr', 'ready_for_human_review', 'handed_over', 'pushed'];
// A detail read before reviews finished may be missing a verdict that will arrive.
function passedOver(job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean {
  if (detail === null || !PAST_REVIEWS.includes(job.state) || !PAST_REVIEWS.includes(detail.job.state)) {
    return false;
  }
  const round = iterationOf(detail, job.iteration);
  return round !== null && (round[kind] ?? null) === null;
}

function reviewerStep(job: JobRow, detail: JobDetail | null, kind: Reviewer): StripStep {
  const { name, handler } = REVIEWERS[kind];
  const facts = detail?.steps_facts;
  const runs = reviewerRuns(job, detail, kind);
  if (runs === null) {
    return { name, ...UNKNOWN };
  }
  if (runs === false) {
    return { name, ...OFF };
  }
  if (kind === 'gate' && facts?.gate_level === 'none') {
    return { name, state: 'done', note: 'Skipped' };
  }
  const latest = [...(detail?.iterations ?? [])].reverse().find((iteration) => iteration[kind] !== null);
  const record = latest?.[kind] ?? null;
  const verdict = verdictOf(record);
  const items = record !== null && 'items' in record && Array.isArray(record.items) ? record.items : [];
  const note = latest === undefined || verdict === null ? 'not yet'
    : `round ${latest.number}: ${verdict === 'clean' ? 'clean' : verdict === 'failed' ? 'failed' : `${items.filter(isSerious).length || items.length} to fix`}`;
  // Use the progress phase only when the detail lacks step facts.
  const phase = job.progress?.phase;
  const active = facts !== undefined ? facts.active.includes(handler) : job.state === 'awaiting_review' && phase === (kind === 'review' ? 'claude' : 'codex');
  if (active) {
    return { name, state: 'current', note: `round ${job.iteration}` };
  }
  if (passedOver(job, detail, kind)) {
    return { name, state: 'done', note: 'Skipped' };
  }
  const code = job.state === 'needs_human' ? job.stop_code ?? '' : '';
  const own = kind === 'review' ? CLAUDE_STOPS : CODEX_STOPS;
  const ledger = LEDGER_STOPS.includes(code) && verdict === 'fix' && (kind === 'gate' || verdictOf(latest?.gate ?? null) !== 'fix');
  if (own.includes(code) || ledger) {
    return { name, state: 'stopped', note };
  }
  // A clean verdict from an earlier round leaves the new round waiting for review.
  return { name, state: verdict === 'clean' && latest?.number === shownIteration(job) ? 'done' : 'waiting', note };
}

const REVIEWER_KINDS: readonly Reviewer[] = ['review', 'gate'];
// Null covers missing and failed reviews.
function verdictIn(round: IterationRow | undefined, kind: Reviewer): 'clean' | 'fix' | null {
  const verdict = verdictOf(round?.[kind]);
  return verdict === 'clean' || verdict === 'fix' ? verdict : null;
}

// The recorded gate level applies only to the job's latest published iteration.
function noVerdictReason(detail: JobDetail, round: IterationRow, kind: Reviewer): string {
  const { subject } = REVIEWERS[kind];
  if (reviewerRuns(detail.job, detail, kind) === false) {
    return `${subject} is off for this job.`;
  }
  if (kind === 'gate') {
    if (['gate_failed', 'gate_budget'].includes(round.gate_override?.code ?? '')) {
      return 'The change was accepted without a verdict of the Codex check.';
    }
    const level = round.number === detail.job.iteration ? detail.steps_facts?.gate_level : null;
    if (level === 'none') {
      return 'The Codex check was skipped: only documents changed.';
    }
    if (level === 'light') {
      return 'The Codex check was skipped: it had already asked for a fix, and a small change gets one round of it.';
    }
  }
  return `${subject} did not run.`;
}

// Skip only iterations marked as quick fixes. If the review record is missing for the
// resulting iteration, older verdicts cannot stand in for it.
// A request for fixes takes precedence over a clean verdict from the other reviewer.
function reviewsParagraph(detail: JobDetail, testsPassedAt: string | null): HTMLElement {
  const quick = (detail.history ?? []).filter((entry) => entry.event === 'quick_fix').map((entry) => entry.iteration);
  let number = detail.job.iteration;
  while (quick.includes(number)) {
    number -= 1;
  }
  const round = iterationOf(detail, number) ?? undefined;
  const earlier = detail.iterations.filter((iteration) => iteration.number < number).sort((a, b) => a.number - b.number);
  if (REVIEWER_KINDS.some((kind) => verdictIn(round, kind) === 'fix')) {
    return el('p', '', 'The last review of this iteration is not clean: its findings are in the Stream.');
  }
  const clean = REVIEWER_KINDS.filter((kind) => verdictIn(round, kind) === 'clean');
  if (round === undefined || clean.length === 0) {
    const last = earlier.findLast((iteration) => REVIEWER_KINDS.some((kind) => verdictIn(iteration, kind) === 'clean'));
    return el('p', '', `Neither Claude's review nor the Codex check has passed ${last === undefined ? 'this change' : `the change since round ${last.number}`}.`);
  }
  const who = clean.length === 2 ? 'both reviews are' : clean[0] === 'review' ? "Claude's review is" : 'the Codex check is';
  const sentences = [`Nothing needs your attention: ${who} clean${typeof testsPassedAt === 'string' ? ` and the tests passed at ${clock(testsPassedAt)}` : ''}.`];
  const missing = REVIEWER_KINDS.find((kind) => !clean.includes(kind));
  if (missing !== undefined) {
    const latest = earlier.findLast((iteration) => verdictIn(iteration, missing) !== null);
    sentences.push(noVerdictReason(detail, round, missing), ...(latest !== undefined && verdictIn(latest, missing) === 'clean' ? [`${REVIEWERS[missing].subject} was clean in round ${latest.number}.`] : []));
  }
  if (number < detail.job.iteration) {
    sentences.push(`The change since round ${number} is a quick fix, which gets no review.`);
  }
  return el('p', 'calm', sentences.join(' '));
}

// ADR 0006, Quality floor. Tests are required, plus e2e when configured.
// Credit comes from a proved pass or your Accept over a proved failure.
function testsStep(job: JobRow, detail: JobDetail | null): StripStep {
  const facts = detail?.steps_facts;
  const name = 'Tests';
  if (facts === undefined) {
    return { name, state: 'waiting', note: 'after the reviews' };
  }
  const kinds = (['tests', 'e2e'] as const);
  if (kinds.some((kind) => facts.enabled[kind] === null)) {
    return { name, ...UNKNOWN };
  }
  const label = (kind: 'tests' | 'e2e'): string => (kind === 'tests' ? 'tests' : 'e2e');
  if (kinds.some((kind) => facts.checks[kind] === 'running' || facts.active.includes(kind))) {
    const cypress = facts.cypress_progress;
    if (typeof cypress === 'string' && cypress !== '' && (facts.checks.e2e === 'running' || facts.active.includes('e2e'))) {
      return { name, state: 'current', note: cypress, wrap: true };
    }
    return { name, state: 'current', note: `${kinds.filter((kind) => facts.checks[kind] === 'running' || facts.active.includes(kind)).map(label).join(' and ')} running` };
  }
  if (job.state === 'needs_human' && job.stop_group === 'tests') {
    return { name, state: 'stopped', note: job.stop_code?.endsWith('_unavailable') === true ? 'could not run' : 'failed' };
  }
  // The published round's checks cannot give credit to the next round.
  if (shownIteration(job) !== job.iteration) {
    return { name, state: 'waiting', note: 'after the reviews' };
  }
  const credited = (kind: 'tests' | 'e2e'): boolean => facts.checks[kind] === 'passed' || facts.checks[kind] === 'accepted_failing';
  const required = kinds.filter((kind) => kind === 'tests' || facts.enabled[kind] === true);
  if (required.every(credited)) {
    return { name, state: 'done', note: required.some((kind) => facts.checks[kind] === 'accepted_failing') ? 'accepted by you' : 'passed' };
  }
  const failed = required.find((kind) => facts.checks[kind] === 'failed' || facts.checks[kind] === 'unavailable');
  return { name, state: 'waiting', note: failed !== undefined ? `${label(failed)} ${facts.checks[failed] === 'failed' ? 'failed' : 'could not run'}` : 'after the reviews' };
}

function mrTextStep(job: JobRow, detail: JobDetail | null): StripStep {
  const name = 'MR text';
  const facts = detail?.steps_facts;
  if (facts?.enabled.mr_text === false) {
    return { name, ...OFF };
  }
  if (facts !== undefined && facts.enabled.mr_text === null) {
    return { name, ...UNKNOWN };
  }
  if (job.state === 'preparing_mr' && (facts?.mr_prompt === true || facts?.active.includes('mr_text') === true)) {
    return { name, state: 'current', note: 'being written' };
  }
  if (job.state === 'needs_human' && MR_STOPS.includes(job.stop_code ?? '')) {
    return { name, state: 'stopped', note: 'stopped' };
  }
  return detail?.mr === true && ['ready_for_human_review', 'handed_over', 'pushed'].includes(job.state) ? { name, state: 'done', note: 'written' } : { name, state: 'waiting', note: 'after the tests' };
}

// An automatic landing can remain held or refused after the queue releases the job.
function lastStep(job: JobRow, detail: JobDetail | null): StripStep {
  const workspace = (state.workspaces ?? []).find((row) => row.name === job.workspace);
  if (workspace?.auto_land === true) {
    const landing = detail?.steps_facts?.landing;
    const name = 'Landing';
    return landing?.outcome === 'held' ? { name, state: 'stopped', note: 'Update held' }
      : landing?.outcome === 'refused' ? { name, state: 'stopped', note: 'Land by hand' }
      : landing?.outcome === 'updated' || (hasMr(job) && job.mr.state === 'merged') ? { name, state: 'done', note: 'landed' }
      : landing?.ownership === 'owned' ? { name, state: 'current', note: 'landing' }
      : { name, state: 'waiting', note: landing?.ownership === 'unresolved' ? 'not known' : 'not yet' };
  }
  const name = 'Merge request';
  if (hasMr(job) && (job.mr.state === 'open' || job.mr.state === 'merged')) {
    return { name, state: 'done', note: `#${job.mr.number} ${job.mr.state}` };
  }
  if (job.state === 'needs_human' && PUSH_STOPS.includes(job.stop_code ?? '')) {
    return { name, state: 'stopped', note: 'push failed' };
  }
  return ['ready_for_human_review', 'handed_over', 'pushed'].includes(job.state) ? { name, state: 'current', note: job.state === 'pushed' ? 'pushed, no MR yet' : 'yours to open' } : { name, state: 'waiting', note: 'not yet' };
}

function stripSteps(job: JobRow, detail: JobDetail | null): StripStep[] {
  return [planStep(job, detail), implementStep(job), reviewerStep(job, detail, 'review'), reviewerStep(job, detail, 'gate'), testsStep(job, detail), mrTextStep(job, detail), lastStep(job, detail)];
}

function progressStrip(job: JobRow, detail: JobDetail | null): HTMLElement {
  const strip = el('ol', 'strip');
  strip.setAttribute('aria-label', 'Progress');
  for (const step of stripSteps(job, detail)) {
    const cell = el('li', `step ${step.state}`);
    cell.append(el('b', '', step.name), el('span', step.wrap === true ? 'wrap' : '', step.note));
    cell.setAttribute('title', `${step.name}: ${step.note} (${step.state})`);
    if (step.state === 'current') {
      cell.setAttribute('aria-current', 'step');
    }
    strip.append(cell);
  }
  return strip;
}
