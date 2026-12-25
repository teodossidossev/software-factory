// job-rounds.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// job-screens.js and before job-page.js, built from web/job-rounds.ts into dist/web/: the job page
// round by round. The Stream groups the server's entries by the round of work they belong to, each
// folded to one summary row and opened on a click (the current one open); the header's progress
// strip shows the job's seven steps; beside its reviewers, the Merge request screen's words on which
// reviews passed the change. A classic script, loaded in order with defer, sharing the page's globals
// with the others. This file has no import or export on purpose: the compiler keeps it a script, so
// its top-level names stay the page's globals.
'use strict';

// ---------- The Stream as rounds ----------

// Show everything (off by default, kept in localStorage): every entry of the server, the tool calls
// with their input and output, the turns' results, the raw prompts, the state changes, the
// housekeeping notes (isHousekeeping) and the test and e2e runs' last lines. Off, a round shows what
// the user reads. Read once, then kept in the page too, so the switch works where the browser refuses
// the storage.
const SHOW_EVERYTHING_KEY = 'sf-stream-show-everything';
let everything: boolean | null = null;
const everythingShown = (): boolean => (everything ??= store.get(SHOW_EVERYTHING_KEY) === 'on');

// A group of the Stream: a numbered round of work (n), or MR preparation (n null: the MR text's
// prompt and the conflict turns, until the implementation resumes); it, the iteration the round
// published (its changes entry), whose Report gives the summary.
interface Round {
  id: string;
  n: number | null;
  it: number | null;
  entries: ShownEntry[];
}

// A prompt the Implementer works on in a new round: the implement prompt, the first Fix section of
// its number, and a message of the user (t user). A Fix section sent again (the same fix_n), a
// message before the round's publication and a continue prompt stay in their round.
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
    // A verdict, a simplification pass, a last review or a workspace's own step of an earlier round (a
    // message opened the next one before the reviews ended) joins the round it read.
    const target = entry.t === 'verdict' || entry.t === 'simplify' || entry.t === 'last_review' || entry.t === 'own_step' ? rounds.find((round) => round.it === entry.it) : undefined;
    (target ?? current).entries.push(entry);
    if (entry.t === 'changes' && target === undefined) {
      published = true;
      current.it ??= entry.it;
    }
  }
  if (prefix.length > 0) {
    const first = rounds[0] ?? open(1);
    first.entries.unshift(...prefix);
  }
  return rounds;
}

// A finding the round's row counts and the round shows: a blocker or a major one (an item without a
// severity reads as major, as severityTag does).
const isSerious = (item: { severity?: unknown }): boolean => item.severity === undefined || item.severity === null || item.severity === 'blocker' || item.severity === 'major';
const verdictItems = (entry: Extract<ShownEntry, { t: 'verdict' }>): StreamItem[] => (Array.isArray(entry.items) ? entry.items : []);
// A note of the gate level (watch.ts describes it "Codex gate: <level>, runs|skipped (<reasons>)").
const isGateLevelNote = (entry: ShownEntry): boolean => entry.t === 'note' && /^Codex gate: [a-z]+, (?:runs|skipped) /.test(String(entry.text ?? ''));
// The factory's housekeeping, which a round leaves out: the gate level, and the sandbox's placeholders
// it removed (watch.ts: "placeholders removed: <paths>").
const isHousekeeping = (entry: ShownEntry): boolean => isGateLevelNote(entry) || (entry.t === 'note' && /^placeholders removed: /.test(String(entry.text ?? '')));

// A line of Markdown as words only: without a heading's or a list item's mark, its ** and its
// backticks. An underscore stays (names of files and settings hold it), and so does what a code span
// holds (the ** of a glob).
const LIST_MARK = /^(\s*)(?:[-*+]|\d+\.)\s/;
const HEADING = /^#{1,6}(?:\s|$)/;
const plainText = (line: string): string => line.trim().replace(LIST_MARK, '').trim().replace(HEADING, '')
  .split(/(`[^`]+`)/).map((part) => (/^`[^`]+`$/.test(part) ? part.slice(1, -1) : part.replace(/\*\*|`/g, ''))).join('').trim();

// A text of a Report's Done section: a list item (sub: its marker was indented), or lead, the lines
// before the first item (the whole paragraph when it has no item).
interface DoneItem {
  kind: 'lead' | 'item' | 'sub';
  text: string;
}

// The first paragraph of a Report's ## Done section as its items; a line without a list marker goes
// on the one before it. Empty without one.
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

// How many items of the Done section stand under a round's end; the rest is in the Report.
const DONE_SHOWN = 6;
// The Done section under a round's end: the lead, then the items one under the other.
function doneNode(done: readonly DoneItem[]): HTMLElement {
  const block = el('div', 'summary rdone prose');
  const add = (line: HTMLElement, text: string): void => {
    line.append(...prose(text));
    block.append(line);
  };
  // A lead is only ever the first.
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

// The Done section in one line: its first text's first sentence, plain; a text that ends with a
// colon goes on with the next one's.
function doneLine(done: readonly DoneItem[]): string {
  const [first = '', next = ''] = done.map((item) => plainText(item.text));
  const line = first.endsWith(':') ? `${first} ${next}`.trim() : first;
  return line.split(/(?<=[.!?])\s+/)[0] ?? line;
}

// A message in one line: its first line that is neither empty nor a heading; its first heading when
// it has headings only.
function messageLine(text: unknown): string {
  const lines = String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => plainText(line) !== '');
  return plainText(lines.find((line) => !HEADING.test(line)) ?? lines[0] ?? '');
}

// The round's row text: the first sentence of its Report's Done section once read, else a line of its
// latest message (the Implementer's, the MR writer's), else what its first prompt says (nothing
// for the MR preparation's own prompt, which is written for the Implementer).
function roundSummary(round: Round): string {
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

// The round's chips: each reviewer's latest verdict in it (✓, or how many findings to fix), stopped
// when a stop came in it (waiting for you while it is the live one), working while it runs.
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

// The round's time: from its first entry to its last, and how long; since its first while it runs.
function roundTime(round: Round, current: boolean): string {
  const times = round.entries.map((entry) => entry.ts).filter((ts): ts is string => typeof ts === 'string' && !Number.isNaN(Date.parse(ts)));
  const [start, end] = [times[0], times.at(-1)];
  if (start === undefined || end === undefined) {
    return '';
  }
  const job = shownJob();
  return current && job !== null && RUNNING.includes(job.state) ? `since ${clock(start)}` : `${clock(start)}–${clock(end)} · ${dur(Date.parse(end) - Date.parse(start))}`;
}

// What a round shows of an entry while Show everything is off: null to leave it out, 'same' for the
// entry as the full Stream draws it, or its own body.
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
      // The stop, its resolution, and a change the factory explains in its own line (a park on a
      // usage limit and the resume from it); every other change with Show everything.
      return entry.to === 'needs_human' || (typeof entry.text === 'string' && entry.text !== '') ? 'same'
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

// A verdict as a round shows it: who, the round, the pill and the count, the summary's first line,
// the blocker and major findings (path, problem, expected) and the nits behind Show the notes.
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

// The entries of an open round as li.e (who hidden while the same author goes on); a round with
// nothing to read says so.
function roundEntries(round: Round, everything: boolean): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  let prev: string | null = null;
  for (const entry of round.entries) {
    const body = everything ? 'same' : readBody(entry);
    if (body === null) {
      continue;
    }
    const { node, label } = entryHtml(entry, prev);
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

// Whether a round is open: the current one (the last) unless closed, the others once opened
// (ui.open holds round/<id> for each round turned from its default).
const roundOpen = (round: Round, current: boolean): boolean => ui.open.has(`round/${round.id}`) !== current;

function roundNode(round: Round, current: boolean, everything: boolean): HTMLElement {
  const open = roundOpen(round, current);
  const item = el('li', `round${open ? ' open' : ''}${current ? ' current' : ''}`);
  item.dataset.id = round.id;
  const head = button('rhead', '', { round: round.id });
  head.setAttribute('aria-expanded', String(open));
  const summary = el('span', 'rsum', roundSummary(round));
  summary.setAttribute('title', summary.textContent ?? '');
  head.append(el('b', 'rname', round.n === null ? 'MR preparation' : `Round ${round.n}`), summary, el('span', 'rchips'), el('span', 'rtime', roundTime(round, current)));
  head.querySelector('.rchips')?.append(...roundChips(round, current));
  item.append(head);
  if (open) {
    const body = el('ol', 'rbody');
    body.append(...roundEntries(round, everything));
    item.append(body);
  }
  return item;
}

// The line above the rounds: how many rounds, stops and messages to the job ("loaded" until the
// last page of the Stream came), Open all rounds and the Show everything switch.
function roundsBar(rounds: readonly Round[]): HTMLElement[] {
  const all = shownEntries();
  const numbered = rounds.filter((round) => round.n !== null).length;
  const stops = all.filter((entry) => entry.t === 'state' && entry.to === 'needs_human').length;
  const messages = all.filter((entry) => entry.t === 'user').length;
  const counts = el('span', 'rcount', `${counted(numbered, 'round')}${state.streamEnd ? '' : ' loaded'} · ${counted(stops, 'stop')} · ${counted(messages, 'message')} to the job`);
  const allOpen = rounds.length > 0 && rounds.every((round, index) => roundOpen(round, index === rounds.length - 1));
  const openAll = button('linkish', allOpen ? 'Close all rounds' : 'Open all rounds', { rounds: allOpen ? 'close' : 'open' });
  openAll.disabled = rounds.length === 0;
  const everything = button('switchbtn', '', { everything: '' });
  everything.setAttribute('role', 'switch');
  everything.setAttribute('aria-checked', String(everythingShown()));
  everything.append(el('span', 'knob'), el('span', '', 'Show everything'));
  const tools = el('span', 'rtools');
  tools.append(openAll, everything);
  return [counts, tools];
}

// The Report of each published round, read once for its row's summary into the page's cache of the
// shown job (state.cache); the Stream is drawn again as each arrives. What was asked is kept with that
// cache: selecting a job makes a new one (main.js select), so a job shown again reads its Reports again.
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

// The controls of the Stream the focus may be on, and what holds them: an entry (by its key), a
// round (its row, by its id) or the line above the rounds.
const STREAM_CONTROLS = 'button, input, textarea, select, a[href]';
const STREAM_HOLDERS = 'li.e[data-k], li.round[data-id], #rounds-bar';

// Runs work (a redraw of the Stream) with the focus kept: on the control at the same place among the
// controls of the same entry, round or line (a settle button, a file link, a toggle, a note's box; a
// link to another page at its address), and a box's text selection too. A focus anywhere else is left alone.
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
  const controls = [...(again?.querySelectorAll<HTMLElement>(STREAM_CONTROLS) ?? [])];
  // A link by its address first: a test run's gets its output's button before it.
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

// The whole Stream of the open job, as rounds: the scroll kept (at the bottom when it was there),
// the focus kept on the control it was on (keepStreamFocus), the live stop's signature taken.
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

// A round's row (data-round), Open all or Close all (data-rounds) and the Show everything switch.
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
      // Open: every round turned from closed (the current one at its default); Close: the reverse.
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

// ---------- The progress strip: the job's seven steps ----------

type StripState = 'done' | 'current' | 'waiting' | 'stopped';
// wrap: a long note shown whole on several lines (the e2e run's Cypress progress).
interface StripStep {
  name: string;
  state: StripState;
  note: string;
  wrap?: true;
}
// The stops each step shows as stopped (canonical stop codes, src/stops.ts).
const TURN_STOPS: readonly string[] = ['max_turns', 'session_failed', 'usage_limit', 'serve_restarted', 'sandbox_unavailable', 'tool_stalled', 'implementer_question', 'publish_failed', 'unreviewed_change'];
const CLAUDE_STOPS: readonly string[] = ['review_failed'];
const CODEX_STOPS: readonly string[] = ['gate_failed', 'gate_rounds', 'gate_budget'];
const LEDGER_STOPS: readonly string[] = ['escalated', 'review_disputed', 'review_churn', 'iteration_limit'];
const MR_STOPS: readonly string[] = ['mr_failed', 'mr_serve_restarted', 'guard_hit', 'mr_text_missing', 'mr_empty', 'mr_conflict', 'builds_on_not_ready', 'fetch_failed', 'worktree_remove_failed', 'simplify_offered'];
const PUSH_STOPS: readonly string[] = ['mr_push_failed', 'mr_push_protected'];
const OFF: Omit<StripStep, 'name'> = { state: 'done', note: 'Off' };
// A step whose facts could not be read (the server logged why): it waits.
const UNKNOWN: Omit<StripStep, 'name'> = { state: 'waiting', note: 'not known' };

// The ISO time as a result attempt's id starts (20261214T101500123Z), for comparing the two.
const attemptTime = (iso: string): string => iso.replace(/[-:.]/g, '');

// Plan: done, as the job has started; the latest Task check before the start, "not checked" without
// one, "not known" before the detail came.
function planStep(job: JobRow, detail: JobDetail | null): StripStep {
  const start = attemptTime(String(job.created_at ?? ''));
  const check = (detail?.review_results ?? []).filter((result) => result.step === 'task_check' && result.attempt < start).at(-1);
  const note = detail === null ? 'not known' : check === undefined ? 'not checked' : check.status === 'pass' ? 'checked' : check.status === 'findings' ? `checked: ${counted(check.findings.length, 'finding')}`
    : check.status === 'fail' ? 'check failed' : 'check waited for you';
  return { name: 'Plan', state: 'done', note };
}

// Implement: current while the Implementer works, stopped at a stop of its turn (or a pause of it),
// done once the round is published.
function implementStep(job: JobRow): StripStep {
  const round = `round ${shownIteration(job)}`;
  const stopped = (job.state === 'needs_human' && TURN_STOPS.includes(job.stop_code ?? ''))
    || ((job.state === 'paused' || job.state === 'waiting_limit') && job.paused?.from === 'working');
  if (job.state === 'starting' || job.state === 'working') {
    return { name: 'Implement', state: 'current', note: round };
  }
  return stopped ? { name: 'Implement', state: 'stopped', note: `${round}: stopped` } : job.iteration > 0 ? { name: 'Implement', state: 'done', note: `round ${job.iteration}` } : { name: 'Implement', state: 'waiting', note: 'not yet' };
}

// The two reviewers by their record's field of an iteration: the step's handler and name, and the
// reviewer as a sentence starts with it.
type Reviewer = 'review' | 'gate';
const REVIEWERS: Readonly<Record<Reviewer, { handler: 'claude_review' | 'codex_gate'; name: string; subject: string }>> = {
  review: { handler: 'claude_review', name: "Claude's review", subject: "Claude's review" },
  gate: { handler: 'codex_gate', name: 'Codex check', subject: 'The Codex check' },
};
// Whether a reviewer's step runs on the job, by the facts: false is off; null (the workflow's snapshot or
// checkpoint, the gate level could not be read) is not known, and no earlier verdict, phase or the job's
// classic claude_review stands in for it. Only a detail without facts falls back on claude_review.
const reviewerRuns = (job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean | null =>
  (detail?.steps_facts !== undefined ? detail.steps_facts.enabled[REVIEWERS[kind].handler] : kind === 'gate' || claudeOn(job));

// Which reviewers review the job's iteration, for its sentence (board.ts sentence): reviewerRuns, and no
// gate at level none; null is not known. The facts count only when the detail is of the same job and
// iteration: one read before says nothing of this iteration.
interface ReviewersNow {
  review: boolean | null;
  gate: boolean | null;
}
function reviewersNow(job: JobRow, detail: JobDetail | null): ReviewersNow {
  const own = detail !== null && keyOf(detail.job) === keyOf(job) && detail.job.iteration === job.iteration ? detail : null;
  const gate = reviewerRuns(job, own, 'gate');
  return { review: reviewerRuns(job, own, 'review'), gate: gate === true && own?.steps_facts?.gate_level === 'none' ? false : gate };
}

// The states after a job's reviews: a reviewer without a record of the round reviews it no more.
const PAST_REVIEWS: readonly string[] = ['preparing_mr', 'ready_for_human_review', 'handed_over', 'pushed'];
// Whether the job went past its reviews without this reviewer's record of its round (job.iteration): the
// round is in the detail, and the detail was read past the reviews too (one read before may lack the record).
function passedOver(job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean {
  if (detail === null || !PAST_REVIEWS.includes(job.state) || !PAST_REVIEWS.includes(detail.job.state)) {
    return false;
  }
  const round = iterationOf(detail, job.iteration);
  return round !== null && (round[kind] ?? null) === null;
}

// A reviewer's step: off; skipped by the gate level, or passed over (passedOver); current while it
// reviews; stopped at its live stop; done for a clean verdict of the round on display
// (shownIteration); else waiting, with its latest verdict (round, clean, how many to fix, or failed).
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
  // The facts' running handlers; without them (an older detail) the phase of the job's progress.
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
  // Done only for a clean verdict of the round on display: while the Implementer is on a newer one
  // (working, paused or stopped in its turn: shownIteration ahead), the last verdict waits for it.
  return { name, state: verdict === 'clean' && latest?.number === shownIteration(job) ? 'done' : 'waiting', note };
}

const REVIEWER_KINDS: readonly Reviewer[] = ['review', 'gate'];
// A reviewer's verdict of a round; null without one: no record, or a review that failed.
function verdictIn(round: IterationRow | undefined, kind: Reviewer): 'clean' | 'fix' | null {
  const verdict = verdictOf(round?.[kind]);
  return verdict === 'clean' || verdict === 'fix' ? verdict : null;
}

// Why a reviewer has no verdict of a round, as far as the page knows: the first reason that applies.
// The gate level is of the job's last round (job.iteration) alone.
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

// The paragraph of "Before you push" (job-delivery.js) when the card has nothing to list: which
// reviews passed the job's last round that is no quick fix, by that round's verdicts, with when the
// tests passed (null: no time known); why the other one has no verdict there and when it was last clean;
// and a quick fix after the round. Calm only when a review passed the round and none asked for a fix.
// The round is counted back from job.iteration, over the quick fixes of the history alone: the detail
// leaves out a round whose record is missing, and no earlier round's verdicts stand in for that one's.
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

// Tests: never off (the tests are required: docs/adr/0006's quality floor; the e2e specs when the
// workspace has an e2e command); waiting while whether they run is not known; current while one runs
// (the running e2e run's Cypress progress, whole, as its note when it has one); stopped at a test or e2e stop; done once every required check of the round on display has credit (a
// pass, or your Accept over a proved failure). Missing required tests earn none.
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
    // The e2e run's Cypress progress, whole, while it shows one.
    const cypress = facts.cypress_progress;
    if (typeof cypress === 'string' && cypress !== '' && (facts.checks.e2e === 'running' || facts.active.includes('e2e'))) {
      return { name, state: 'current', note: cypress, wrap: true };
    }
    return { name, state: 'current', note: `${kinds.filter((kind) => facts.checks[kind] === 'running' || facts.active.includes(kind)).map(label).join(' and ')} running` };
  }
  if (job.state === 'needs_human' && job.stop_group === 'tests') {
    return { name, state: 'stopped', note: job.stop_code?.endsWith('_unavailable') === true ? 'could not run' : 'failed' };
  }
  // A round under way (the Implementer works on the next one: shownIteration ahead of the published
  // job.iteration): the checks read are the published round's, so none is credit for this one.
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

// MR text: current from its prompt in MR preparation, stopped at an MR error (the checks' aside),
// done with its text once the job is ready, handed over or pushed.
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

// The last step: Landing in a workspace whose ready jobs the factory lands (its outcome, held or
// refused kept after the queue let go), else Merge request (current once the job is ready, handed
// over or pushed without one; stopped at a failed push; done with an open or merged one).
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

// The seven steps of the job as the strip shows them.
function stripSteps(job: JobRow, detail: JobDetail | null): StripStep[] {
  return [planStep(job, detail), implementStep(job), reviewerStep(job, detail, 'review'), reviewerStep(job, detail, 'gate'), testsStep(job, detail), mrTextStep(job, detail), lastStep(job, detail)];
}

// The strip: one cell per step, its name and its note, marked by its state.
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
