// job-rounds.js, the rounds of the Stream and the reader's place in it.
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
  // The stop that the job stands at is the card after the rounds.
  const stop = stopKey();
  for (const entry of round.entries) {
    const body = everything ? 'same' : readBody(entry);
    if (body === null || entry.k === stop) {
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
  return nodes.length > 0 || round.entries.some((entry) => entry.k === stop) ? nodes : [el('li', 'rempty muted', 'Nothing to read in this round yet. Show everything lists each step.')];
}

// ui.open records departures from the default, which opens only the last round. The steps of a finished
// workflow have a fold of their own.
function roundOpen(round: Round, current: boolean): boolean {
  const open = ui.open.has(`round/${round.id}`) !== current;
  return historyOpen(round, open) ?? open;
}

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
  const counts = el('span', 'rcount', stepsAlone ? stepStops(stops) : `${counted(numbered, 'round')}${state.streamEnd ? '' : ' loaded'} · ${counted(stops, 'stop')} · ${counted(messages, 'message')} to the job`);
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

// Restore focus to the same entry, round or toolbar control, with its text selection. The card of a stop
// keeps its own.
function keepStreamFocus(wrap: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  const holder = active !== null && active !== undefined && isElement(active) && wrap.contains(active) && !inStopCard(active) ? active.closest<HTMLElement>(STREAM_HOLDERS) : null;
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
  control.focus({ preventScroll: true });
  const input = control as Partial<HTMLInputElement>;
  if (selection !== null && typeof input.setSelectionRange === 'function') {
    input.setSelectionRange(selection[0], selection[1]);
  }
}

function renderRounds(redraw: Redraw = 'stick', pressed?: () => HTMLElement | null): void {
  const rounds = groupRounds(shownEntries());
  const everything = everythingShown();
  keepPlace(() => {
    keepLastRound(rounds);
    keepStreamFocus(byId('streamwrap'), () => {
      byId('rounds-bar').replaceChildren(...roundsBar(rounds));
      drawHistory(() => drawStream(rounds.map((round, index) => roundNode(round, index === rounds.length - 1, everything))));
    });
  }, redraw, pressed);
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
  historyAct(data);
  renderRounds('keep', () => (data.round === undefined ? byId('rounds-bar')
    : [...byId('stream').querySelectorAll<HTMLElement>('.rhead')].find((head) => head.dataset.round === data.round) ?? null));
}

// The place in the record

// All that stands between the head and the message row scrolls as one, in #job-scroll. The page moves
// it once for each opening of a job, keeps the reader's place when it draws again, and follows the
// record for a reader who stands at its end.

// What stands in the window, first the entries and then the rounds, each with its distance to the upper
// edge. A redraw makes new nodes, so a mark names its entry, its round or the stop of the card. The next stop
// has the same card, and the entry of a stop comes late, so the card is marked by its stop alone.
interface Mark { of: 'k' | 'id' | 'stop'; name: string; offset: number }
interface Place { top: number; marks: Mark[] }
interface Reading {
  read: 'no' | 'yes' | 'failed';
  // The opening is over: the page has moved, or the reader or a link went first.
  opened: boolean;
  shown: boolean;
  // What the page keeps in sight after its move, until the reader does something: the detail of the job
  // and the parts above the Stream come later than the record and change how high everything is. A record
  // that fits the window has its top and its end in sight at once, so the top is held too. A stop is held
  // by its identity: a later one has the same card and is no part of the opening.
  held: 'end' | 'top' | { stop: string } | null;
  // Where the scroll stood when the page looked at it last, and whether that was the end.
  top: number;
  end: boolean;
  // The place from when another tab was chosen, and the rounds that were in the window.
  left: (Place & { end: boolean; rounds: string[] }) | null;
  lastRound: string | null;
}
const newReading = (): Reading => ({ read: 'no', opened: false, shown: false, held: null, top: 0, end: true, left: null, lastRound: null });
let reading = newReading();

const jobScroll = (): HTMLElement => byId('job-scroll');
const streamShown = (): boolean => reading.shown && ui.job !== null && ui.screen === 'stream';
const beyond = (scroll: HTMLElement): number => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
const atEnd = (): boolean => beyond(jobScroll()) <= 8;

function openReading(): void {
  reading = newReading();
  ownHistory = null;
  delete byId('streamwrap').dataset.streamOpened;
  jobScroll().scrollTop = 0;
  byId('new-entries').hidden = true;
}

function letGo(): void {
  reading.held = null;
  jobScroll().classList.remove('held');
}

function markOpened(): void {
  reading.opened = true;
  letGo();
  byId('streamwrap').dataset.streamOpened = '';
}

// The reader, or a place that the reader asked for, goes before every move that the page still has to
// make: the one of the opening, and the jump to a stop that has not come yet. Every wish for the focus at
// a stopped job leads to its card, the one for its field too.
function endOpening(): void {
  markOpened();
  if (state.wantFocus === 'stop' || openingStop() !== null) {
    state.wantFocus = null;
  }
}

function showNewEntries(shown: boolean): void {
  const node = byId('new-entries');
  // A button that goes must not take the focus with it.
  if (!shown && document.activeElement === node) {
    byId('streamwrap').focus({ preventScroll: true });
  }
  node.hidden = !shown;
}

function noteScroll(): void {
  reading.top = jobScroll().scrollTop;
  reading.end = atEnd();
  if (reading.opened && reading.end) {
    showNewEntries(false);
  }
  noteStop();
}

// The scroll stands elsewhere than the page left it. A record that became shorter puts it further up, at
// the new end; everything else is the reader, also a way down that stops at the end.
function checkScroll(): void {
  const { scrollTop } = jobScroll();
  if (scrollTop === reading.top) {
    return;
  }
  if (!reading.opened || scrollTop > reading.top || beyond(jobScroll()) > 1) {
    endOpening();
  }
  noteScroll();
}

const standsAtEnd = (): boolean => atEnd() || (reading.end && jobScroll().scrollTop === reading.top);
const toEnd = (): void => {
  jobScroll().scrollTop = jobScroll().scrollHeight;
};

const MARKED = 'li.e[data-k], li.round[data-id]';
function placeNow(): Place {
  const scroll = jobScroll();
  const { top: edge, bottom } = scroll.getBoundingClientRect();
  const marks = [...byId('stream').querySelectorAll<HTMLElement>(MARKED)].flatMap((node): Mark[] => {
    const box = node.getBoundingClientRect();
    const { k, id, stop } = node.dataset;
    return box.bottom <= edge || box.top >= bottom ? [] : [{ of: stop !== undefined ? 'stop' : id !== undefined ? 'id' : 'k', name: stop ?? id ?? k ?? '', offset: box.top - edge }];
  });
  return { top: scroll.scrollTop, marks: [...marks.filter(({ of }) => of === 'k'), ...marks.filter(({ of }) => of !== 'k')] };
}

// The rounds in the window. The card stands after the last one, which holds the entry of its stop.
const roundsIn = ({ marks }: Place, last: string | null): string[] => marks.flatMap(({ of, name }) => (of === 'id' ? [name] : of === 'stop' && last !== null ? [last] : []));

// At the very top, and while a part above the Stream crosses the upper edge, the reader is not in the
// Stream yet, and the scroll itself is the place.
function placeToKeep(place: Place): Place {
  const inStream = place.top > 0 && byId('streamwrap').getBoundingClientRect().top <= jobScroll().getBoundingClientRect().top;
  return inStream ? place : { top: place.top, marks: [] };
}

function restorePlace({ top, marks }: Place): void {
  const scroll = jobScroll();
  const nodes = marks.length === 0 ? [] : [...byId('stream').querySelectorAll<HTMLElement>(MARKED)];
  for (const { of, name, offset } of marks) {
    const node = nodes.find((each) => each.dataset[of] === name);
    const past = node === undefined && of === 'stop' ? stopEntryOf(name)?.k : undefined;
    const found = node ?? (past === undefined ? undefined : nodes.find((each) => each.dataset.k === past));
    if (found !== undefined) {
      const { top: at, height } = found.getBoundingClientRect();
      // Without its choices a past stop can end above the place where the reader stood in its card, so as
      // much of it as fits stays in the window.
      const kept = node === undefined ? Math.max(offset, Math.min(0, scroll.clientHeight - height)) : offset;
      scroll.scrollTop += at - scroll.getBoundingClientRect().top - kept;
      return;
    }
  }
  scroll.scrollTop = top;
}

// What is higher than the window shows its beginning, from wherever the scroll comes.
function bringToView(node: HTMLElement): void {
  node.scrollIntoView?.({ block: node.getBoundingClientRect().height > jobScroll().clientHeight ? 'start' : 'nearest' });
}

// False when there is nothing to hold. A stop that the job has left is let go for good.
function hold(): boolean {
  const { held } = reading;
  if (held === null) {
    return false;
  }
  if (held === 'end') {
    toEnd();
  } else if (held === 'top') {
    jobScroll().scrollTop = 0;
  } else {
    if (held.stop !== openingStop()) {
      letGo();
      return false;
    }
    // The detail brings the card. Until then its place is the end.
    if (!showStop()) {
      toEnd();
    }
  }
  return true;
}

// follow: new entries, which a reader at the end goes on to. stick: a redraw, after which a reader at
// the end stands at the end again. keep: older pages and what the reader opened, which move nobody.
// pressed finds the control that the reader pressed, before and after the work. It stays where it is and
// in sight, and not the entry that is read: what a round opens stands between its header and that entry.
type Redraw = 'follow' | 'stick' | 'keep';
function keepPlace(work: () => void, redraw: Redraw = 'keep', pressed: () => HTMLElement | null = () => null): void {
  if (!streamShown()) {
    work();
    return;
  }
  checkScroll();
  const place = placeToKeep(placeNow());
  const stood = pressed()?.getBoundingClientRect().top;
  const end = reading.opened && reading.read !== 'no' && standsAtEnd();
  work();
  if (redraw === 'follow' && end && reading.held !== null) {
    reading.held = 'end';
  }
  if (!hold()) {
    const control = pressed();
    if (control !== null && stood !== undefined) {
      jobScroll().scrollTop += control.getBoundingClientRect().top - stood;
      bringToView(control);
    } else if (end && redraw !== 'keep') {
      toEnd();
    } else {
      restorePlace(place);
    }
  }
  noteScroll();
}

// The one move of an opening: when the pages of the record are read and the Stream is in sight.
function arrive(): void {
  if (reading.read === 'no' || !streamShown()) {
    return;
  }
  checkScroll();
  const job = shownJob();
  if (reading.opened || job === null) {
    return;
  }
  const stop = openingStop();
  const held = stop !== null ? { stop } : reading.read === 'failed' || RUNNING.includes(job.state) ? 'end' : 'top';
  // This move is the page's own, so a wanted stop that comes later is still gone to.
  markOpened();
  reading.held = held;
  jobScroll().classList.add('held');
  hold();
  noteScroll();
}

function recordRead(failed: boolean): void {
  reading.read = failed ? 'failed' : 'yes';
  arrive();
}

// The Stream comes into sight. The first time is the opening, later the reader finds the place again.
function streamSeen(): void {
  if (reading.shown) {
    return;
  }
  reading.shown = true;
  watchSizes();
  const { left } = reading;
  reading.left = null;
  if (!reading.opened || left === null) {
    jobScroll().scrollTop = 0;
    reading.top = 0;
    arrive();
    return;
  }
  restorePlace(left);
  if (left.end && byId('new-entries').hidden) {
    toEnd();
  }
  noteScroll();
}

// Another tab was chosen. A hidden scroll cannot be measured, so its place is read before.
function streamLeft(): void {
  if (!reading.shown || ui.screen === 'stream') {
    return;
  }
  checkScroll();
  reading.shown = false;
  if (reading.opened) {
    endOpening();
    const place = placeNow();
    reading.left = { ...placeToKeep(place), end: standsAtEnd(), rounds: roundsIn(place, reading.lastRound) };
  }
}

// An entry is new when it is drawn: one that the switch filters out or that a folded round holds is not,
// nor is the one of the card, which the detail brought before and which has its own way back.
function noteNewEntries(added: readonly ShownEntry[]): void {
  const keys = new Set(added.map((entry) => entry.k));
  const drawn = entries().some((node) => keys.has(node.dataset.k ?? '') && !inStopCard(node));
  if (reading.opened && drawn && !(streamShown() && atEnd())) {
    showNewEntries(true);
  }
}

// ui.open turns the default of a round around, and the default changes when a round is the last one no
// more. The round in which the reader stands stays open, and one that the reader folded stays folded.
function keepLastRound(rounds: readonly Round[]): void {
  const last = rounds.at(-1)?.id ?? null;
  const before = reading.lastRound;
  reading.lastRound = last;
  if (before === null || before === last || !rounds.some((round) => round.id === before)) {
    return;
  }
  if (ui.open.delete(`round/${before}`) || !reading.opened) {
    return;
  }
  if ((reading.left?.rounds ?? roundsIn(placeNow(), before)).includes(before)) {
    ui.open.add(`round/${before}`);
  }
}

// What changes the height without a redraw of the Stream: the parts above it, pictures, and the message
// row, which grows and shrinks at the lower edge.
let sizes: ResizeObserver | null = null;
function watchSizes(): void {
  if (sizes !== null || typeof ResizeObserver !== 'function') {
    return;
  }
  const scroll = jobScroll();
  let height = scroll.clientHeight;
  sizes = new ResizeObserver(() => {
    const resized = scroll.clientHeight !== height;
    height = scroll.clientHeight;
    if (!streamShown()) {
      return;
    }
    if (!hold() && resized && reading.opened && reading.end) {
      toEnd();
    }
    noteScroll();
  });
  for (const node of [scroll, ...scroll.children]) {
    sizes.observe(node);
  }
}

const FIELD = 'textarea, input, select, [contenteditable="true"]';
function onReaderPress(event: Event): void {
  if (!streamShown()) {
    return;
  }
  if (closestOf(event.target, '#new-entries') !== null) {
    if (event.type === 'click') {
      endOpening();
      toEnd();
      noteScroll();
      byId('streamwrap').focus({ preventScroll: true });
    }
  } else if (closestOf(event.target, FIELD) !== null || (reading.opened && closestOf(event.target, '#job-scroll') !== null)) {
    endOpening();
  }
}
// Each of these comes before the page acts on it, so a key that leads to the Stream does not count there.
// A scroll does not bubble.
document.addEventListener('keydown', () => {
  if (streamShown()) {
    endOpening();
  }
}, true);
document.addEventListener('pointerdown', onReaderPress, true);
document.addEventListener('click', onReaderPress, true);
document.addEventListener('scroll', (event) => {
  if (streamShown() && event.target === jobScroll()) {
    checkScroll();
  }
}, true);
