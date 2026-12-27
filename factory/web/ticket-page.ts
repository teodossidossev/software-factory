// ticket-page.js, planned ticket page and its Markdown preview.
'use strict';

function tabLink(className: string, text: string | undefined, href: string): HTMLAnchorElement {
  const link = el('a', className, text);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// Render Task text as nodes to avoid running embedded HTML. Allow only HTTP and HTTPS links.
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|(?<![*\w])\*([^*\n]+)\*(?!\w)/g;
function inl(text: unknown): Node[] {
  const value = String(text);
  const nodes: Node[] = [];
  let at = 0;
  for (const match of value.matchAll(INLINE)) {
    if (match.index > at) {
      nodes.push(document.createTextNode(value.slice(at, match.index)));
    }
    const [, code, label, href, bold, italic] = match;
    if (code !== undefined) {
      nodes.push(el('code', '', code));
    } else if (label !== undefined) {
      nodes.push(tabLink('', label, href ?? ''));
    } else if (bold !== undefined) {
      nodes.push(el('b', '', bold));
    } else {
      nodes.push(el('i', '', italic));
    }
    at = match.index + match[0].length;
  }
  if (at < value.length) {
    nodes.push(document.createTextNode(value.slice(at)));
  }
  return nodes;
}

const HEADINGS = ['h1', 'h2', 'h3', 'h4'] as const;

function md(text: unknown, mark?: (line: string, body: string) => string): HTMLElement {
  const lines = String(text).replace(/\r/g, '').split('\n');
  const out = el('div', 'md');
  let list: HTMLOListElement | HTMLUListElement | null = null;
  let para: string[] = [];
  const withText = <T extends HTMLElement>(node: T, value: string): T => {
    node.append(...inl(value));
    return node;
  };
  const flushP = (): void => {
    if (para.length > 0) {
      out.append(withText(el('p'), para.join(' ')));
      para = [];
    }
  };
  const closeL = (): void => {
    list = null;
  };
  const lineAt = (index: number): string => lines[index] ?? '';
  let i = 0;
  while (i < lines.length) {
    const line = lineAt(i);
    if (/^```/.test(line)) {
      flushP();
      closeL();
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lineAt(i))) {
        buf.push(lineAt(i));
        i += 1;
      }
      i += 1;
      const pre = el('pre');
      pre.append(el('code', '', buf.join('\n')));
      out.append(pre);
      continue;
    }
    const heading = /^(#{1,4}) (.*)$/.exec(line);
    if (heading !== null) {
      flushP();
      closeL();
      out.append(withText(el(HEADINGS[(heading[1] ?? '').length - 1] ?? 'h4'), heading[2] ?? ''));
      i += 1;
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flushP();
      closeL();
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|/.test(lineAt(i))) {
        rows.push(lineAt(i));
        i += 1;
      }
      const table = el('table');
      rows.filter((row) => !/^\s*\|[\s:|-]+\|\s*$/.test(row)).forEach((row, index) => {
        const tr = el('tr');
        tr.append(...row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => withText(el(index === 0 ? 'th' : 'td'), cell.trim())));
        table.append(tr);
      });
      out.append(table);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item !== null) {
      flushP();
      const kind = /\d/.test(item[2] ?? '') ? 'OL' : 'UL';
      if (list === null || list.tagName !== kind) {
        list = el(kind === 'OL' ? 'ol' : 'ul');
        out.append(list);
      }
      let body = item[3] ?? '';
      i += 1;
      while (i < lines.length && /^\s{2,}\S/.test(lineAt(i)) && !/^\s*([-*+]|\d+[.)])\s+/.test(lineAt(i))) {
        body += ` ${lineAt(i).trim()}`;
        i += 1;
      }
      const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
      const extra = typeof mark === 'function' ? mark(line, body) : '';
      if (task !== null) {
        const entry = el('li', `task${extra ? ` ${extra}` : ''}`);
        const box = el('input');
        box.type = 'checkbox';
        box.disabled = true;
        box.checked = task[1] !== ' ';
        entry.append(box, document.createTextNode(' '), ...inl(task[2]));
        list.append(entry);
      } else {
        list.append(withText(el('li', extra || ''), body));
      }
      continue;
    }
    if (line.trim() === '') {
      flushP();
      closeL();
      i += 1;
      continue;
    }
    closeL();
    para.push(line);
    i += 1;
  }
  flushP();
  return out;
}

function fmParse(text: string): { fm: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const fm: Record<string, string> = {};
  if (match !== null) {
    for (const line of (match[1] ?? '').split(/\r?\n/)) {
      const kv = /^(\w+):\s*(.*)$/.exec(line);
      if (kv !== null) {
        fm[kv[1] ?? ''] = (kv[2] ?? '').trim();
      }
    }
  }
  return { fm, body: match !== null ? text.slice(match[0].length) : text };
}

interface TicketEditor {
  text: string;
  saved: string;
  sha256: string;
  tab: 'edit' | 'preview';
  edited: boolean;
  conflict: boolean;
  // A stale approval refusal blocks another attempt until the editor reloads.
  approveConflict: false | string;
  // Text written by Refresh under unsaved edits. Preview shows it and Save waits for reload.
  refreshed: string | null;
  // Match a page read to the revision written by Refresh before showing it in Preview.
  refreshSha: string | null;
}

// Each ticket retains its edits and starting digest while the dashboard is open.
const TK: Record<string, TicketEditor> = {};
const KIND_WORD: Readonly<Record<string, string>> = { decision: 'Needs a decision', contradiction: 'Contradicts itself', missing: 'Something is missing', overreach: 'Does more than asked', unclear: 'Unclear' };
const SEVERITY_WORD: Readonly<Record<string, string>> = { blocker: 'Blocker', major: 'Major', nit: 'Note' };
const WAIT_WORD: Readonly<Record<string, string>> = { merged: 'merged', pushed: 'pushed, not merged yet', running: 'running', completed: 'completed without a change', planned: 'planned, not started', missing: 'unknown ticket' };
const waitWord = (stateName: string): string => WAIT_WORD[stateName] ?? WAIT_WORD.missing ?? '';
const TK_HELP = {
  base: 'The job\'s branch is created from this branch. A feature branch when this ticket needs work that is not merged yet.',
  files: 'A change to a file outside this list needs your OK before it can ship.',
  noList: 'No list: the job may change any file, and nothing is checked.',
  lock: '🔒 marks a sensitive file (build, CI, packages, credentials) the ticket is allowed to change.',
  check: 'A read-only session (Claude, Codex or both, as the workspace\'s Workflow chooses) reads only this plan and the code, and says whether an Implementer could build it without making a design decision of its own. About $0.50 when Claude checks. It only advises.',
  images: (ticket: string): string => `PNG, JPEG, WebP or GIF, at most 5 MB each and 10 per ticket. The Context owner reads them with read_attachment; the Task file refers to one as ![what it shows](${ticket}/<name>).`,
};
// These history events count toward the Written stage's version total.
const TK_VERSION_KINDS: readonly string[] = ['created', 'written', 'edited', 'fix_added', 'revised'];
const day = (ts: unknown): string => (typeof ts === 'string' && !Number.isNaN(Date.parse(ts))
  ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '');

const tkData = (): TicketPage | null => state.tk.data as TicketPage | null;
const tkCheckView = (): CheckView | null => state.tk.check as CheckView | null;

function tkState(key: string): TicketEditor {
  let s = TK[key];
  if (s === undefined) {
    const task = tkData()?.task ?? { text: '', sha256: '' };
    s = { text: task.text, saved: task.text, sha256: task.sha256, tab: 'preview', edited: false, conflict: false, approveConflict: false, refreshed: null, refreshSha: null };
    TK[key] = s;
  }
  return s;
}

function tkHistory(): TicketPage['history'] {
  const history = tkData()?.history;
  return Array.isArray(history) ? history : [];
}

// Prefer the board row because Stream updates reach it first.
const tkRow = (): TicketEntry | null => ticketByKey(ui.ticket) ?? tkData()?.ticket ?? null;
const tkDirty = (s: TicketEditor): boolean => s.text !== s.saved;
const tkChecking = (key: string, view: CheckView | null): boolean => state.setupPending.has(`check:${key}`) || view?.running === true;
const tkOutstanding = (row: TicketEntry): DependencyRow[] => (Array.isArray(row.lands_after) ? row.lands_after : []).filter((dep) => depState(dep) !== 'merged');
function tkQueue(key: string): { on: boolean; row: QueuedRow | null; total: number } {
  const queue = state.queue;
  const row = ticketByKey(key);
  return { on: queue !== null, row: queue !== null && row !== null && isQueued(row) ? row : null, total: queue?.queued_total ?? 0 };
}
// The Plan button links only to a ChatGPT prefill URL.
const tkConversationUrl = (row: TicketEntry): string | null => (row.owner !== 'claude_code' && typeof row?.conversation?.url === 'string' && row.conversation.url.startsWith(CHATGPT_PREFILL_URL) ? row.conversation.url : null);

function openTicket(key: string): void {
  const row = ticketByKey(key);
  if (row === null) {
    return;
  }
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  if (state.tk.key !== key) {
    state.tk = { key, data: null, check: null, error: null, load: null, textarea: null, copied: null, imageStatus: null, uploading: 0, menu: false, open: new Set(), viewing: null };
  }
  ui.screen = 'ticket';
  ui.ticket = key;
  ui.job = null;
  ui.opener = key;
  ui.pending = false;
  byId('job').hidden = true;
  byId('board').hidden = true;
  leavePages();
  const page = byId('ticket');
  page.hidden = false;
  renderTicket();
  setHash();
  page.querySelector<HTMLElement>('[data-back]')?.focus();
  void loadTicket(key, false);
}

const isTicketPage = (data: unknown): data is TicketPage => isRecord(data) && isRecord(data.task) && typeof data.task.text === 'string';

// Keep the text and starting digest of unsaved edits unless the user reloads.
async function loadTicket(key: string, reset: boolean): Promise<void> {
  const load = {};
  state.tk.load = load;
  const answers = tkPlannerAnswers(key);
  let response: Response | null = null;
  let data: unknown = null;
  let failure: string | null = null;
  try {
    response = await fetch(`api/tickets/${jobPath(key)}/page`, { cache: 'no-store' });
    data = response.ok ? await response.json() : null;
  } catch (error) {
    failure = errorMessage(error);
  }
  if (state.tk.load !== load || ui.screen !== 'ticket' || ui.ticket !== key) {
    return;
  }
  state.tk.load = null;
  if (response?.status === 404) {
    toast({ level: 'info', text: `${key} is not a planned ticket any more.` });
    back();
    return;
  }
  if (failure !== null || !isTicketPage(data)) {
    state.tk.error = failure !== null || response === null ? `The ticket could not be read (${failure}).` : `The ticket could not be read (HTTP ${response.status}).`;
    renderTicket();
    return;
  }
  state.tk.error = null;
  state.tk.data = data;
  state.tk.check = data.check ?? null;
  tkPlannerSeen(key, tkPlannerSession(data.planner_session), answers);
  tkProtosSeen(key, data.prototypes);
  const s = tkState(key);
  if (reset || !tkDirty(s)) {
    Object.assign(s, { text: data.task.text, saved: data.task.text, sha256: data.task.sha256, conflict: false, approveConflict: false, refreshed: null, refreshSha: null });
  } else if (s.refreshSha !== null && data.task.sha256 === s.refreshSha) {
    // Any read matching Refresh's digest can update Preview while keeping unsaved edits.
    Object.assign(s, { refreshed: data.task.text, refreshSha: null, tab: 'preview' });
  }
  renderTicket();
}

// A null changed list means every ticket may have changed. Reload detail only for affected tickets.
// Leave the page when the ticket stops being planned, unless its job is opening.
function refreshTicket(changed: ReadonlyArray<{ workspace: string; ticket: string }> | null = null): void {
  const data = tkData();
  if (ui.screen !== 'ticket' || data === null) {
    return;
  }
  const key = ui.ticket;
  const row = ticketByKey(key);
  if (row === null || !isPlanned(row)) {
    if (state.goAfterStart !== key) {
      back();
    }
    return;
  }
  data.ticket = row;
  renderTicket();
  if (key === null || (changed !== null && !changed.some((other) => keyOf(other) === key))) {
    return;
  }
  void tkReadCheck(key);
  if (state.tk.load === null) {
    void loadTicket(key, false);
  }
}

async function tkReadCheck(key: string): Promise<void> {
  if (tkData()?.check === null) {
    return;
  }
  const view = await readCheck(key);
  if (view !== null && ui.screen === 'ticket' && ui.ticket === key && tkData() !== null) {
    state.tk.check = view;
    renderTicket();
  }
}

type CheckRecordView = NonNullable<CheckView['check']>;
type CheckFinding = CheckOutput['findings'][number];
const TK_SEVERITY_RANK: Readonly<Record<string, number>> = { nit: 0, major: 1, blocker: 2 };

// Match the deduplication in src/task-check-codex.ts (revisionFindings).
function tkFindings(record: CheckRecordView): Array<CheckFinding & { checkers: string[] }> {
  const result: Array<CheckFinding & { checkers: string[] }> = [];
  const add = (item: CheckFinding, checker: string): void => {
    const same = result.find((other) => other.kind === item.kind && other.where === item.where && other.problem === item.problem);
    if (same === undefined) {
      result.push({ ...item, checkers: [checker] });
      return;
    }
    if ((TK_SEVERITY_RANK[item.severity] ?? 0) > (TK_SEVERITY_RANK[same.severity] ?? 0)) {
      same.severity = item.severity;
    }
    if (!same.checkers.includes(checker)) {
      same.checkers.push(checker);
    }
  };
  // Supplemental findings count even if the primary check failed.
  (record.status === 'failed' ? [] : record.output?.findings ?? []).forEach((item) => add(item, record.executor === 'codex' ? 'Codex' : 'Claude'));
  (record.codex?.output?.findings ?? []).forEach((item) => add(item, 'Codex'));
  return result;
}

function tkCounts(record: CheckRecordView): { blocker: number; major: number; nit: number } {
  const counts = { blocker: 0, major: 0, nit: 0 };
  for (const item of tkFindings(record)) {
    counts[item.severity] = (counts[item.severity] ?? 0) + 1;
  }
  return counts;
}

function tkToFix(record: CheckRecordView): number {
  const counts = tkCounts(record);
  return counts.blocker + counts.major;
}

// Match recordVerdict in src/task-check-output.ts. Failed supplemental checks leave no verdict.
const tkVerdict = (record: CheckRecordView): 'failed' | 'ready' | 'not_ready' =>
  (record.status === 'failed' || record.output === null ? 'failed' : record.codex?.output?.verdict === 'not_ready' ? 'not_ready' : record.output.verdict);

// A null view means checks are off. An enabled view can have no check record yet.
// A changed dependency can make a check stale even if the Task text is the same.
function tkCheckState(row: TicketEntry, view: CheckView | null): { state: 'draft' | 'checking' | 'not_needed' | 'none' | 'failed' | 'ready' | 'not_ready'; toFix: number; at: string | null; stale: boolean } | null {
  if (view === null) {
    return null;
  }
  const record = view.check;
  const at = record?.ended_at ?? null;
  const base = { toFix: 0, at, stale: record !== null && view.stale };
  if (row.draft) {
    return { ...base, state: 'draft' };
  }
  if (tkChecking(keyOf(row), view)) {
    return { ...base, state: 'checking' };
  }
  if (row.check?.state === 'not_needed') {
    return { ...base, state: 'not_needed' };
  }
  if (record === null) {
    return { ...base, state: 'none' };
  }
  const verdict = tkVerdict(record);
  return verdict === 'not_ready' ? { ...base, state: 'not_ready', toFix: tkToFix(record) } : { ...base, state: verdict };
}

function tkReadiness(row: TicketEntry, view: CheckView | null): string {
  const check = tkCheckState(row, view);
  if (check === null) {
    return '';
  }
  const words = {
    draft: 'Plan not written yet', checking: 'Checking the plan…', not_needed: 'Plan check not needed', none: 'Plan not checked yet',
    failed: 'Plan check failed', ready: 'Plan ready', not_ready: `Plan not ready: ${check.toFix} to fix`,
  };
  return `${words[check.state]}${check.stale ? ' · the plan changed since' : ''}`;
}

function tkDepTarget(dep: DependencyRow, workspace: string): HTMLElement {
  const key = keyOf(dep);
  const label = depLabel(key, workspace);
  const planned = ticketByKey(key);
  const href = dep.state === 'planned' && planned !== null && isPlanned(planned) ? `#${key}/ticket`
    : (dep.state === 'running' || dep.state === 'pushed' || dep.state === 'completed') && jobByKey(key) !== null ? `#${key}` : null;
  if (href === null) {
    return el('span', 'mono', label);
  }
  const link = el('a', 'mono', label);
  link.href = href;
  link.setAttribute('title', `${key}: ${waitWord(dep.state)}`);
  return link;
}

function tkLandsAfter(row: TicketEntry, open: DependencyRow[]): HTMLElement | null {
  const [first] = open;
  if (first === undefined) {
    return null;
  }
  const label = (dep: DependencyRow): string => depLabel(keyOf(dep), row.workspace);
  const line = el('span', '', open.length === 1 ? `Lands after ${label(first)}, which ${first.state === 'completed' ? '' : 'is '}${waitWord(first.state)}`
    : `Lands after ${open.map((dep) => `${label(dep)} (${waitWord(dep.state)})`).join(', ')}`);
  // Nothing lands from a completed run, so the line says what to do about the first such ticket.
  const completed = open.find((dep) => dep.state === 'completed');
  if (completed !== undefined) {
    line.append(document.createTextNode('. Change this Task\'s '), el('code', 'mono', 'lands_after'), document.createTextNode(`, or run ${label(completed)} again with a workflow that makes a change.`));
  }
  return line;
}

function tkStages(key: string, row: TicketEntry, view: CheckView | null): HTMLElement {
  const data = tkData();
  const list = el('ol', 'strip tk-stages');
  const stage = (name: string, note: string | Node[], className: string): HTMLLIElement => {
    const item = el('li', `step ${className}`.trim());
    const text = el('span', 'wrap');
    text.append(...(typeof note === 'string' ? [document.createTextNode(note)] : note));
    item.append(el('b', '', name), text);
    return item;
  };
  const versions = tkHistory().filter((entry) => TK_VERSION_KINDS.includes(entry.kind)).length;
  const edited = day(data?.task.mtime);
  list.append(stage('Written', row.draft ? 'Not written yet: the Context owner writes the plan.'
    : `${edited !== '' ? `last edit ${edited}` : 'written'}${versions > 0 ? ` · ${counted(versions, 'version')}` : ''}`, row.draft ? 'current' : 'done'));
  const check = tkCheckState(row, view);
  const notes = {
    draft: 'after the plan is written', checking: 'checking now…', not_needed: 'not needed', none: 'not checked yet',
    failed: 'failed: Check again', ready: 'ready', not_ready: check === null ? '' : `not ready: ${check.toFix} to fix`,
  };
  const checkNote = check === null ? 'Plan checks are off in sf serve.' : `${check.at !== null && check.state !== 'none' && check.state !== 'draft' ? `${day(check.at)} · ` : ''}${notes[check.state]}${check.stale ? ' · the plan changed since' : ''}`;
  const checked = stage('Checked', checkNote, check?.state === 'ready' ? 'done' : check?.state === 'not_ready' || check?.state === 'failed' ? 'stopped' : check?.state === 'checking' ? 'current' : '');
  if (check !== null) {
    const jump = button('step-jump', undefined, { tk: 'goto-check' });
    jump.setAttribute('title', 'Go to the Plan check');
    jump.append(...Array.from(checked.children));
    checked.replaceChildren(jump);
  }
  list.append(checked);
  const queue = tkQueue(key);
  const queuedAt = day(queue.row?.queue_queued_at ?? null);
  list.append(stage('Queued', !queue.on ? 'No run queue.' : queue.row === null ? 'not in the queue'
    : `${queuedAt !== '' ? `${queuedAt} · ` : ''}${ordinal(queue.row.queue_position)} of ${queue.total}`, queue.row !== null ? 'done' : ''));
  const open = tkOutstanding(row);
  let jobNote: string | Node[];
  const [first] = open;
  if (first?.state === 'completed' && open.length === 1) {
    jobNote = [document.createTextNode('waits for '), tkDepTarget(first, row.workspace), document.createTextNode(`, which ${waitWord(first.state)}`)];
  } else if (open.length > 0) {
    const nodes: Node[] = [document.createTextNode('starts after ')];
    open.forEach((dep, index) => nodes.push(...(index > 0 ? [document.createTextNode(', ')] : []), tkDepTarget(dep, row.workspace)));
    nodes.push(document.createTextNode(open.length === 1 ? ' lands' : ' land'));
    jobNote = nodes;
  } else {
    jobNote = row.job !== null ? `last job ${row.job}` : 'No job yet.';
  }
  list.append(stage('Job', jobNote, ''));
  return list;
}

function tkMenu(key: string, row: TicketEntry): HTMLElement {
  const wrap = el('div', 'job-more tk-more');
  const toggle = button('btn', 'Ticket ▾', { tk: 'menu' });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', String(state.tk.menu));
  const menu = el('div', 'ho-menu job-menu tk-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Ticket');
  menu.hidden = !state.tk.menu;
  const busy = state.ticketConfirm !== null;
  const item = (text: string, action: string, disabled: boolean, title: string): HTMLButtonElement => {
    const entry = button('ho-item', text, { tk: action });
    entry.setAttribute('role', 'menuitem');
    entry.setAttribute('title', title);
    entry.disabled = disabled;
    return entry;
  };
  const queue = tkQueue(key);
  const queuing = state.setupPending.has(`queue:${key}`);
  if (queue.on && queue.row !== null) {
    menu.append(item('Remove from queue…', 'queue-remove', busy || queuing, 'The factory no longer starts it by itself (asks first)'));
  } else if (queue.on) {
    menu.append(item('Add to queue', 'queue-add', busy || queuing || row.draft,
      row.draft ? 'The plan is not written yet' : 'The factory starts it by itself when a slot is free, what it lands after is merged and its plan check is ready'));
  }
  menu.append(item('Archive…', 'archive', busy || state.setupPending.has(`ticket:${key}`), 'Move the Task file to .software-factory/archive/ (asks first)'));
  wrap.append(toggle, menu);
  return wrap;
}

function tkHead(key: string, row: TicketEntry, view: CheckView | null): HTMLElement {
  const crumbs = el('div', 'crumbs');
  const backButton = button('linkish back', 'Board', { back: '' });
  backButton.setAttribute('title', 'Back to the board (Esc)');
  crumbs.append(backButton, el('span', '', '›'), el('span', 'mono', row.ticket));
  const t1 = el('div', 't1');
  const title = el('span', 'title', row.title);
  title.setAttribute('title', row.title);
  t1.append(el('span', 'key', row.ticket), title);
  const tools = el('div', 'tools');
  const start = button('btn primary', 'Start now…', { tk: 'start' });
  start.disabled = row.draft || state.setupPending.has(`ticket:${key}`) || state.startHolds.has(key) || state.ticketConfirm !== null;
  start.setAttribute('title', row.draft ? 'Waiting for the plan: the Context owner has not written the Task file yet' : 'Starts a job now; asks first');
  tools.append(start, tkMenu(key, row));
  const t2 = el('div', 't2');
  const queue = tkQueue(key);
  if (queue.on) {
    const status = el('span', `sentence tk-status ${row.draft ? 'draft' : queue.row !== null ? 'queued' : 'unqueued'}`);
    status.append(el('i', 'dot'), document.createTextNode(row.draft ? 'Draft' : queue.row !== null ? 'Waiting in the queue' : 'Not in the queue'));
    t2.append(status);
  }
  if (queue.row !== null) {
    t2.append(el('span', '', `${ordinal(queue.row.queue_position)} of ${queue.total}`));
  }
  const lands = tkLandsAfter(row, tkOutstanding(row));
  if (lands !== null) {
    t2.append(lands);
  }
  const word = tkReadiness(row, view);
  if (word !== '') {
    t2.append(el('span', '', word));
  }
  t2.append(wsChip(row.workspace));
  const head = el('header', 'jhead tkhead');
  head.append(crumbs, t1, tools, t2, tkStages(key, row, view));
  return head;
}

// Reuse the textarea across redraws to keep its caret and scroll.
function tkTextarea(key: string, s: TicketEditor): HTMLTextAreaElement {
  let box = state.tk.textarea;
  if (box === null || box === undefined) {
    box = el('textarea', 'mdedit fld');
    box.id = 'tkText';
    box.setAttribute('aria-label', `The Task file of ${key}, front matter included`);
    box.setAttribute('spellcheck', 'false');
    state.tk.textarea = box;
  }
  if (box.value !== s.text) {
    box.value = s.text;
  }
  return box;
}

function tkTabs(key: string, s: TicketEditor): HTMLElement {
  const bar = el('div', 'edtabs');
  bar.setAttribute('role', 'tablist');
  const tabs: ReadonlyArray<[TicketEditor['tab'], string]> = [['preview', 'Preview'], ['edit', 'Edit']];
  for (const [tab, text] of tabs) {
    const node = button(s.tab === tab ? 'on' : '', text, { tktab: tab });
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-selected', String(s.tab === tab));
    bar.append(node);
  }
  bar.append(el('span', 'grow'));
  if (tkDirty(s)) {
    bar.append(el('span', 'muted fs12 self-center', 'Unsaved changes'));
  }
  const saving = state.setupPending.has(`save:${key}`);
  const save = button('btn small', saving ? 'Saving…' : 'Save', { tk: 'save' });
  save.disabled = !tkDirty(s) || saving || s.refreshed !== null;
  save.setAttribute('title', 'Write the Task file (Ctrl+S while editing)');
  bar.append(save);
  const approvedAt = tkData()?.plan_approved_at;
  if (typeof approvedAt === 'string' && !tkDirty(s) && s.sha256 === tkData()?.task.sha256) {
    bar.append(el('span', 'muted fs12 self-center', `Approved ${day(approvedAt)}`));
  }
  const approving = state.setupPending.has(`approve:${key}`);
  const approve = button('btn small', approving ? 'Approving…' : 'Approve plan', { tk: 'approve' });
  approve.disabled = tkData() === null || tkRow()?.draft !== false || approving || tkDirty(s) || s.conflict || s.approveConflict !== false;
  approve.setAttribute('title', tkDirty(s) ? 'Save or drop your changes first: only the saved Task file is approved' : 'Approve this revision of the Task file (recorded in the History)');
  bar.append(approve);
  // A proposal can belong to the editor's saved revision even when the last check is stale.
  const proposal = tkCheckView()?.points_proposal;
  if (typeof proposal?.points === 'number' && proposal.proposal_id !== null && proposal.sha256 === s.sha256) {
    bar.append(Object.assign(button('btn small', approving ? 'Approving…' : `Approve plan and ${proposal.points} points`, { tk: `approve:${proposal.proposal_id}` }), { disabled: approve.disabled }));
  }
  return bar;
}

function tkFileCard(key: string, row: TicketEntry, s: TicketEditor): HTMLElement {
  const card = el('div', 'card2 tk-task');
  const h3 = el('h3', '', 'The Task');
  if (s.edited) {
    h3.append(el('span', 'edited', 'edited by you'));
  }
  card.append(h3, el('span', 'mono muted fs12', `.software-factory/${row.ticket}.md`), tkTabs(key, s));
  if (s.conflict) {
    const conflict = el('div', 'notline bad');
    conflict.append(el('span', 'err-text fs13', 'Not saved: the Task file changed since this page read it (the Context owner or the factory wrote it). Reload it to edit the current version; your changes here are replaced, so copy them first to keep them. '),
      button('btn small', 'Reload', { tk: 'reload' }));
    card.append(conflict);
  } else if (s.refreshed !== null) {
    card.append(tkRefreshedNotice());
  } else if (s.approveConflict) {
    const conflict = el('div', 'notline bad');
    conflict.append(el('span', 'err-text fs13', `${s.approveConflict} `), button('btn small', 'Reload', { tk: 'reload' }));
    card.append(conflict);
  }
  card.append(s.tab === 'edit' ? tkTextarea(key, s) : md(fmParse(s.refreshed ?? s.text).body));
  return card;
}

function tkCard(title: string | HTMLElement, help: string | null, ...content: Node[]): HTMLElement {
  const card = el('div', 'card2');
  card.append(typeof title === 'string' ? el('h3', '', title) : title, ...content);
  if (help !== null) {
    card.append(el('span', 'hint', help));
  }
  return card;
}

// Use the stored open state so redraws leave each fold as the user left it.
function tkFold(id: string, summary: string, ...content: Node[]): HTMLElement {
  const open = state.tk.open.has(id);
  const box = el('div', `tk-fold${open ? ' open' : ''}`);
  const toggle = button('linkish tk-fold-sum', `${open ? '▾' : '▸'} ${summary}`, { tk: `fold:${id}` });
  toggle.setAttribute('aria-expanded', String(open));
  const body = el('div', 'tk-fold-body');
  body.hidden = !open;
  body.append(...content);
  box.append(toggle, body);
  return box;
}

function tkByFolder<T extends { path: string }>(entries: readonly T[], item: (entry: T, name: string) => HTMLElement): HTMLElement {
  const groups = new Map<string, Array<[T, string]>>();
  for (const entry of entries) {
    const slash = entry.path.lastIndexOf('/');
    const folder = slash < 0 ? '' : entry.path.slice(0, slash + 1);
    groups.set(folder, [...(groups.get(folder) ?? []), [entry, entry.path.slice(slash + 1)]]);
  }
  const list = el('ul', 'tk-folders');
  for (const [folder, rows] of groups) {
    const group = el('li');
    const files = el('ul', 'flist');
    files.append(...rows.map(([entry, name]) => item(entry, name)));
    group.append(el('span', 'mono muted fs12', folder === '' ? 'top level' : folder), files);
    list.append(group);
  }
  return list;
}

function tkFiles(plan: TicketPlan): HTMLElement[] {
  const nodes: HTMLElement[] = [];
  if (plan.files.length > 0) {
    nodes.push(tkByFolder(plan.files, (file, name) => {
      const item = el('li', 'mono', name);
      item.setAttribute('title', file.path);
      if (file.sensitive) {
        const lock = el('span', 'lock', '🔒');
        lock.setAttribute('title', 'Sensitive file, on the list on purpose');
        lock.setAttribute('aria-label', 'Sensitive file, on the list on purpose');
        item.append(lock);
      }
      return item;
    }));
  }
  nodes.push(el('span', 'muted fs12', plan.scoped ? TK_HELP.files : TK_HELP.noList));
  if (plan.files.some((file) => file.sensitive)) {
    nodes.push(el('span', 'muted fs12', TK_HELP.lock));
  }
  return nodes;
}

function tkExpected(files: CheckOutput['files']): HTMLElement {
  return tkByFolder(files, (file, name) => {
    const item = el('li', 'mono', `${file.action === 'create' ? '+' : file.action === 'delete' ? '−' : '~'} ${name}`);
    item.setAttribute('title', `${file.action}: ${file.path}`);
    return item;
  });
}

// Round totals span all Task revisions. A missing cost makes the sum a lower bound.
function tkRounds(): HTMLElement {
  const data = tkData();
  const rounds = typeof data?.check_rounds === 'number' ? data.check_rounds : 0;
  if (data === null || rounds === 0) {
    return el('div', 'muted fs12 tk-rounds', 'no rounds yet');
  }
  const box = el('div');
  box.append(el('div', 'muted fs12 tk-rounds', roundsText(rounds, data.check_usd, data.check_usd_complete !== false, money)));
  const list = Array.isArray(data.check_round_list) ? data.check_round_list : [];
  if (list.length > 0) {
    const items = el('ul', 'muted fs12 tk-round-list');
    for (const round of list) {
      items.append(el('li', '', `${day(round.ended_at)} · ${TK_ROUND_MODES[round.mode] ?? round.mode} · ${TK_ROUND_VERDICTS[round.verdict] ?? round.verdict} · ${money(round.cost_usd)}`));
    }
    box.append(items);
  }
  return box;
}
const TK_ROUND_MODES: Readonly<Record<CheckRound['mode'], string>> = { full: 'full', follow_up: 'follow-up' };
const TK_ROUND_VERDICTS: Readonly<Record<CheckRound['verdict'], string>> = { ready: 'ready', not_ready: 'not ready', failed: 'failed' };

const roundsText = (rounds: number, usd: number, complete: boolean, format: (value: number) => string): string => `${counted(rounds, 'round')} · ${complete ? format(usd) : `at least ${format(usd)}`}`;

function tkFinding(item: CheckFinding & { checkers: string[] }, number: number | null, both: boolean): HTMLElement {
  const entry = el('li', 'finding');
  const problem = el('div', 'problem');
  if (item.where) {
    problem.append(el('span', 'muted fs12', item.where), el('br'));
  }
  problem.append(...prose(item.problem));
  const kind = `${KIND_WORD[item.kind] ?? item.kind}${both ? ` · ${item.checkers.join(' and ')}` : ''}`;
  entry.append(el('span', 'fid', number === null ? '' : `#${number}`), el('span', `sev sev-${item.severity}`, SEVERITY_WORD[item.severity] ?? item.severity), el('span', 'muted fs12', kind), problem);
  if (item.expected) {
    const expected = el('div', 'expected', 'Expected: ');
    expected.append(...prose(item.expected));
    entry.append(expected);
  }
  return entry;
}

// Match PLAN_APPROVAL_HOLD in src/queue-plan.ts.
const TK_APPROVAL_HOLD = 'plan approval required';

// Required approval gates manual and queued starts. A stale check cannot make the queue ready.
function tkStartGuidance(key: string, check: NonNullable<ReturnType<typeof tkCheckState>>): string | null {
  const queuedRow = tkQueue(key).row;
  const queued = queuedRow !== null;
  if (queuedRow?.queue_reason === TK_APPROVAL_HOLD && check.state !== 'draft') {
    const checkToo = check.state === 'ready' || check.state === 'not_needed' ? '' : ' The queue also waits for a ready check of the current plan.';
    return `Its workspace requires your approval of the saved revision: approve it (Approve plan) before it can start, from the queue or with Start now.${checkToo}`;
  }
  if (check.state === 'not_needed' || check.state === 'draft' || check.state === 'checking') {
    return null;
  }
  if (check.stale) {
    return queued ? 'The plan changed since this check: it starts on its own once a check of the current plan says ready. Start now starts it anyway.'
      : 'The plan changed since this check: Check again checks the current plan. Start now starts it anyway.';
  }
  if (check.state === 'ready') {
    return queued ? 'It starts on its own when a slot is free and what it lands after is merged.' : null;
  }
  return queued ? 'It starts on its own once the check says ready. Start now starts it anyway.' : 'The check only advises: Start now starts it anyway.';
}

function tkCodexText(record: CheckRecordView): string | null {
  const codex = record.codex;
  if (codex === undefined) {
    return null;
  }
  const verdict = codex.status === 'failed' || codex.output === null ? `failed${codex.error === null ? '' : ` (${codex.error})`}` : codex.output.verdict === 'ready' ? 'ready' : 'not ready';
  return `Codex (${codex.model ?? 'Codex\'s configured model'}): ${verdict}`;
}

function tkStepTook(run: NonNullable<CheckView['step_lines']>[number]['run']): string {
  if (run === undefined) {
    return '';
  }
  const { model, cost_usd: cost, ms } = run;
  return [
    ...(model === null ? [] : [wpModelName(model)]),
    ...(cost === null ? [] : [money(cost)]),
    ...(ms === null ? [] : [ms < 60_000 ? 'under 1 min' : dur(ms)]),
  ].join(' · ');
}

function tkCheckCard(key: string, row: TicketEntry, view: CheckView): HTMLElement {
  const check = tkCheckState(row, view);
  const record = view.check;
  const output = record !== null && record.status !== 'failed' ? record.output : null;
  const card = el('div', 'card2 tk-check');
  card.id = 'tk-check';
  card.append(el('h3', '', 'Plan check'));
  const line = el('div', 'tk-verdict');
  const tags = {
    draft: ['tag', 'Not written'], checking: ['tag', 'Checking…'], not_needed: ['tag', 'Not needed'], none: ['tag', 'Not checked'],
    failed: ['verdict stop', 'Failed'], ready: ['verdict clean', 'Ready'], not_ready: ['verdict fix', 'Not ready'],
  } as const;
  const phase = check?.state ?? 'none';
  line.append(el('span', tags[phase][0], tags[phase][1]));
  if (view.stale && record !== null) {
    const stale = el('span', 'tag', 'stale');
    stale.setAttribute('title', 'The Task file changed after this check');
    line.append(stale);
  }
  // A failed primary check can still show the supplemental check's paraphrase and findings.
  const findings = record === null ? [] : tkFindings(record);
  const understood = output ?? record?.codex?.output ?? null;
  if (record !== null && understood !== null) {
    line.append(el('span', 'fs13', `${tkToFix(record)} to fix · ${counted(tkCounts(record).nit, 'note')}`));
  }
  if (record !== null) {
    line.append(el('span', 'muted fs12', `checked ${day(record.ended_at)} · ${checkPrimaryText(record).replace(/^checked /, '')} · ${checkSpentText(record)}`));
    const codex = tkCodexText(record);
    if (codex !== null) {
      line.append(el('span', 'muted fs12', codex));
    }
  }
  card.append(line);
  if (phase !== 'checking') {
    card.append(...(view.step_lines ?? []).flatMap((step) => {
      const took = tkStepTook(step.run);
      return [el('p', step.failed ? 'fs13 err-text' : 'fs13', step.text), ...(took === '' ? [] : [el('p', 'muted fs12', took)])];
    }));
  }
  if (phase === 'checking') {
    card.append(el('p', 'fs13', 'Checking… a read-only session reads the plan and the code.'));
  } else if (phase === 'not_needed') {
    card.append(el('p', 'fs13', `Not needed: ${row.check?.check_reason ?? ''}. It starts from the queue without a check; Check again runs one anyway.`));
  } else if (phase === 'none' || phase === 'draft') {
    card.append(el('p', 'fs13', row.draft ? 'Not checked yet. The plan is checked once the Context owner has written it.' : 'Not checked yet.'));
  } else if (phase === 'failed' && record !== null) {
    card.append(el('p', 'fs13', `The check failed: ${record.error ?? 'unknown error'}`));
  }
  if (view.stale && record !== null && phase !== 'checking') {
    card.append(el('p', 'fs13 err-text', 'The plan changed after this check: check it again.'));
  }
  const guidance = check === null ? null : tkStartGuidance(key, check);
  const acts = el('div', 'tk-acts');
  if (guidance !== null) {
    acts.append(el('span', 'muted fs12', guidance));
  }
  const again = button('btn small', phase === 'checking' ? 'Checking…' : 'Check again', { tk: 'check' });
  again.disabled = phase === 'checking' || row.draft;
  again.setAttribute('title', row.draft ? 'The plan is not written yet' : 'A read-only session reads the plan and the code and says whether it is ready; it only advises');
  acts.append(again);
  card.append(acts);
  if (understood !== null) {
    card.append(tkFold('understood', 'What the check understood', el('div', 'prose para', understood.paraphrase)));
  }
  const both = record?.codex !== undefined;
  const toFix = findings.filter((item) => item.severity !== 'nit');
  const notes = findings.filter((item) => item.severity === 'nit');
  // Step lines describe the current plan. Label older findings when both are shown.
  const older = view.stale && view.step_lines !== undefined ? ' before the plan changed' : '';
  if (toFix.length > 0) {
    const list = el('ul', 'findings');
    list.append(...toFix.map((item, index) => tkFinding(item, index + 1, both)));
    card.append(...(older === '' ? [] : [el('p', 'muted fs12', `Found${older}:`)]), list);
  }
  if (notes.length > 0) {
    const list = el('ul', 'findings');
    list.append(...notes.map((item) => tkFinding(item, null, both)));
    card.append(tkFold('notes', `Notes${older} (${notes.length})`, list));
  }
  // Skip step findings already included in the main findings list.
  const apart = (steps: CheckView['own_steps'], listed: boolean, id: string, when: string): void => {
    for (const step of steps ?? []) {
      const items = step.findings === 'fix' && listed ? [] : step.output?.findings ?? [];
      if (items.length > 0) {
        const list = el('ul', 'findings');
        list.append(...items.map((item) => tkFinding({ ...item, checkers: [] }, null, false)));
        card.append(tkFold(`${id}-${step.id}`, `What ${wpHuman(step.id)} found${when} (${items.length})`, list));
      }
    }
  };
  // Show the current revision's step findings first and label findings from the older revision.
  apart(view.stale ? view.own_steps : record?.own_steps, !view.stale && output !== null, 'step', '');
  if (view.stale) {
    apart(record?.own_steps, output !== null, 'before', ' before the plan changed');
  }
  card.append(...[view.points_proposal].filter((p) => p !== undefined).map((p) => el('p', 'fs13', `${view.stale ? 'The current revision\'s own check: ' : ''}${p.points === null ? `Split advised: ${p.reason}` : `Proposed points: ${p.points}. ${p.reason}`}`)));
  card.append(el('span', 'hint', TK_HELP.check));
  return card;
}

// Add the current enqueue time when no history event has that timestamp.
function tkHistoryList(key: string): HTMLElement {
  const entries: Array<{ ts: string | null; text: string }> = [...tkHistory()];
  const queuedAt = tkQueue(key).row?.queue_queued_at ?? null;
  if (queuedAt !== null && !entries.some((entry) => entry.ts === queuedAt)) {
    const at = Date.parse(queuedAt);
    const index = entries.findIndex((entry) => entry.ts === null || Date.parse(entry.ts) < at);
    entries.splice(index < 0 ? entries.length : index, 0, { ts: queuedAt, text: 'Added to the run queue' });
  }
  const list = el('ul', 'hist');
  list.append(...entries.map((entry) => {
    const item = el('li');
    const when = el('span', 't', day(entry.ts));
    if (typeof entry.ts === 'string') {
      when.setAttribute('title', entry.ts);
    }
    item.append(when, el('span', '', entry.text));
    return item;
  }));
  return list;
}

function tkDetails(key: string, row: TicketEntry, data: TicketPage, view: CheckView | null): HTMLElement {
  const plan = data.plan;
  const section = (title: string, ...content: Node[]): HTMLElement => {
    const box = el('div', 'tk-sec');
    box.append(el('b', 'fs12', title), ...content);
    return box;
  };
  const facts = [`Size: ${plan.size}`, `Kind: ${plan.kind}`, ...(typeof plan.points === 'number' ? [counted(plan.points, 'point')] : [])];
  const content: Node[] = [el('div', 'fs13', facts.join(' · '))];
  content.push(section('Starts from', el('span', 'mono fs13', plan.starts_from), el('span', 'muted fs12', TK_HELP.base)));
  content.push(section('Files it will change', ...tkFiles(plan)));
  const expected = view?.check?.output?.files ?? [];
  if (expected.length > 0) {
    content.push(section(`Files the check expects to change (${expected.length})`, tkExpected(expected)));
  }
  const graph = dependencyGraph();
  const deps = graph.deps.get(key) ?? (Array.isArray(row.lands_after) ? row.lands_after : []);
  const lands = el('div', 'deps');
  if (deps.length === 0) {
    lands.append(el('span', 'fs13', 'Nothing: it can start now.'));
  }
  for (const dep of deps) {
    const line = el('div', 'dep');
    const merged = depState(dep) === 'merged';
    line.append(el('span', merged ? 'ok' : 'wait', merged ? '✓' : dep.state === 'completed' ? '✗' : '◷'), tkDepTarget(dep, row.workspace), el('span', 'muted', waitWord(dep.state)));
    lands.append(line);
  }
  content.push(section('Lands after', lands));
  const needed = graph.needed.get(key) ?? [];
  if (needed.length > 0) {
    const list = el('div', 'deps');
    list.append(...needed.map((other) => {
      const planned = ticketByKey(other);
      const href = planned !== null && isPlanned(planned) ? `#${other}/ticket` : jobByKey(other) !== null ? `#${other}` : null;
      const label = depLabel(other, row.workspace);
      return href === null ? el('div', 'mono fs13', label) : Object.assign(el('a', 'mono fs13', label), { href });
    }));
    content.push(section('Needed by', list));
  }
  content.push(section('History', tkHistoryList(key)), section('Plan checks', tkRounds()));
  const card = el('div', 'card2 tk-details');
  card.append(tkFold('details', 'Details', ...content));
  return card;
}

function renderTicket(): void {
  if (ui.screen !== 'ticket') {
    return;
  }
  const key = ui.ticket;
  const page = byId('ticket');
  const row = tkRow();
  if (row === null || key === null) {
    return;
  }
  const data = tkData();
  const box = state.tk.textarea;
  const typing = box !== null && box !== undefined && document.activeElement === box;
  const caret: [number, number, number] | null = typing && typeof box.selectionStart === 'number' ? [box.selectionStart, box.selectionEnd, box.scrollTop] : null;
  const view = data === null ? null : tkCheckView();
  const grid = el('div', 'grid');
  if (data === null) {
    const waiting = el('div', 'card2');
    waiting.append(el('p', state.tk.error === null ? 'muted fs13' : 'err-text fs13', state.tk.error ?? 'Loading the ticket…'));
    if (state.tk.error !== null) {
      waiting.append(button('btn small', 'Try again', { tk: 'reload' }));
    }
    grid.append(waiting);
  } else {
    const s = tkState(key);
    const side = el('div', 'stack');
    if (view !== null) {
      side.append(tkCheckCard(key, row, view));
    }
    side.append(typeof data.task.jira_source === 'string' ? tkSourceCard(key, data.task.jira_source, s) : tkConversation(row), tkImagesCard(key, row), tkDetails(key, row, data, view));
    grid.append(tkFileCard(key, row, s), side);
  }
  const form = el('div', 'form2');
  form.append(grid);
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  const viewer = tkImageDialog(key);
  withChatFocus(() => keepFocus(page, () => page.replaceChildren(tkHead(key, row, view), form, ...(viewer === null ? [] : [viewer]))));
  form.scrollTop = scroll;
  if (typing) {
    box.focus();
    if (caret !== null && typeof box.setSelectionRange === 'function') {
      box.setSelectionRange(caret[0], caret[1]);
      box.scrollTop = caret[2];
    }
  }
}

function setTkMenu(open: boolean, focusToggle = false): void {
  if (state.tk.menu === open) {
    return;
  }
  state.tk.menu = open;
  renderTicket();
  const page = byId('ticket');
  if (open) {
    page.querySelector<HTMLElement>('.tk-menu [role="menuitem"]:not([disabled])')?.focus();
  } else if (focusToggle) {
    page.querySelector<HTMLElement>('[data-tk="menu"]')?.focus();
  }
}

function tkMenuClick(clicked: HTMLElement | null): void {
  if (state.tk.menu && clicked !== null && clicked.closest('.tk-more') === null) {
    setTkMenu(false);
  }
}

function tkKeys(event: KeyboardEvent, target: HTMLElement | null): boolean {
  if (ui.screen !== 'ticket') {
    return false;
  }
  if (event.key === 'Escape' && state.tk.viewing !== null) {
    event.preventDefault();
    tkViewImage(null);
    return true;
  }
  const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
  if (!state.tk.menu || !(event.key === 'Escape' || (arrow && target?.closest('.tk-more') !== null && target !== null))) {
    return false;
  }
  event.preventDefault();
  if (!arrow) {
    setTkMenu(false, true);
    return true;
  }
  const items = [...byId('ticket').querySelectorAll<HTMLElement>('.tk-menu [role="menuitem"]:not([disabled])')];
  const at = items.findIndex((item) => item === document.activeElement);
  const step = event.key === 'ArrowDown' ? 1 : -1;
  items[at < 0 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
  return true;
}

function tkQueueAdd(key: string, row: TicketEntry): void {
  const queue = tkQueue(key);
  if (row.draft || !queue.on || queue.row !== null || state.setupPending.has(`queue:${key}`)) {
    return;
  }
  void setupRequest(`queue:${key}`, 'api/queue/add', { workspace: row.workspace, ticket: row.ticket }, 'toast', (data) =>
    ({ level: 'ok', text: `${key} is queued at position ${fieldOf(data, 'position')}.` }));
  renderTicket();
}

function tkAction(action: string | undefined): void {
  const key = ui.ticket;
  const row = tkRow();
  if (ui.screen !== 'ticket' || row === null || key === null) {
    return;
  }
  if (action === 'menu') {
    setTkMenu(!state.tk.menu);
    return;
  }
  state.tk.menu = false;
  if (action === 'save') {
    void tkSave(key);
  } else if (action === 'approve' || action?.startsWith('approve:') === true) {
    void tkApprove(key, action === 'approve' ? undefined : action.slice('approve:'.length));
  } else if (action === 'check') {
    if (!row.draft && !tkChecking(key, tkCheckView())) {
      void checkTicket(row);
    }
  } else if (action === 'start') {
    // Manual starts can bypass the queue and unmerged dependencies. Warn in the confirmation.
    const fresh = ticketByKey(key);
    if (!row.draft && state.ticketConfirm === null) {
      openTicketConfirm('start', row, fresh === null ? '' : startNowText(fresh));
    }
  } else if (action === 'queue-add') {
    tkQueueAdd(key, row);
  } else if (action === 'queue-remove') {
    if (tkQueue(key).row !== null && state.ticketConfirm === null) {
      openTicketConfirm('queue-remove', row);
    } else {
      renderTicket();
    }
  } else if (action === 'archive') {
    if (state.ticketConfirm === null) {
      openTicketConfirm('archive', row);
    }
  } else if (action === 'goto-check') {
    renderTicket();
    const card = byId('ticket').querySelector<HTMLElement>('#tk-check');
    card?.scrollIntoView({ block: 'start' });
    card?.querySelector<HTMLElement>('[data-tk="check"]')?.focus();
  } else if (action?.startsWith('fold:') === true) {
    const id = action.slice('fold:'.length);
    if (!state.tk.open.delete(id)) {
      state.tk.open.add(id);
    }
    renderTicket();
  } else if (action === 'plan') {
    if (row.owner === 'claude_code') {
      void tkPlannerStart(key);
    } else {
      tkCopyMessage(key, row);
    }
  } else if (action === 'pick') {
    byId('ticket').querySelector<HTMLInputElement>('#tkPick')?.click();
  } else if (action === 'view-close') {
    tkViewImage(null);
  } else if (action === 'reload') {
    state.tk.error = null;
    renderTicket();
    void loadTicket(key, true);
  } else if (action === 'refresh') {
    void tkRefresh(key);
  } else if (action === 'planner-start') {
    void tkPlannerStart(key);
  } else if (action === 'planner-stop') {
    openTicketConfirm('planner-stop', row);
  } else if (action === 'owner-chatgpt' || action === 'owner-claude_code') {
    void tkOwner(key, action === 'owner-claude_code' ? 'claude_code' : 'chatgpt');
  } else if (action === 'chat-save' || action === 'chat-remove') {
    void saveChatLink('tk', key, action === 'chat-remove');
  } else if (action === 'copy') {
    tkCopyMessage(key, row);
  } else {
    renderTicket();
  }
}

// Open the first message before copying so the fallback textarea is reachable.
function tkCopyMessage(key: string, row: TicketEntry): void {
  const message = typeof row.conversation?.message === 'string' ? row.conversation.message : '';
  state.tk.open.add('message');
  renderTicket();
  copyValue(message, byIdAs('tk-copy-text', 'textarea'), (text) => {
    state.tk.copied = text;
    if (ui.screen === 'ticket' && ui.ticket === key) {
      renderTicket();
    }
  });
}

function tkTab(tab: string | undefined): void {
  if (ui.ticket === null) {
    return;
  }
  const s = tkState(ui.ticket);
  s.tab = tab === 'edit' ? 'edit' : 'preview';
  renderTicket();
  if (s.tab === 'edit') {
    state.tk.textarea?.focus();
  }
}

// Compare against the starting digest so a concurrent write cannot be overwritten.
// Record only the submitted text as saved because the editor can change during the request.
async function tkSave(key: string): Promise<void> {
  const s = tkState(key);
  const id = `save:${key}`;
  if (!tkDirty(s) || state.setupPending.has(id) || s.refreshed !== null) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  const text = s.text;
  let outcome: Outcome;
  let saved = false;
  try {
    const result = await post(`api/tickets/${jobPath(key)}/task`, { content: text, sha256: s.sha256 });
    s.saved = text;
    s.sha256 = isRecord(result) && typeof result.sha256 === 'string' ? result.sha256 : s.sha256;
    s.edited = true;
    s.conflict = false;
    saved = true;
    const view = tkCheckView();
    const checked = view !== null && view.check !== null;
    outcome = { level: 'ok', text: `Saved .software-factory/${key.slice(key.indexOf('/') + 1)}.md.${checked ? ' The last plan check is of the version before: check it again.' : ''}` };
  } catch (error) {
    if (error instanceof ActionError && error.code === 'task_changed') {
      s.conflict = true;
      outcome = { level: 'error', text: 'Not saved: the Task file changed since this page read it. Reload it to edit the current version.' };
    } else if (error instanceof ActionError) {
      outcome = { level: 'error', text: `${error.code}: ${error.message}` };
    } else {
      outcome = { level: 'error', text: `The save failed (${errorMessage(error)}); it may have been written. Reload the page to see the file as it is.` };
    }
  }
  state.setupPending.delete(id);
  toast(outcome);
  renderTicket();
  if (saved && ui.screen === 'ticket' && ui.ticket === key) {
    void loadTicket(key, false);
  }
}

const TK_NOT_APPROVED = 'Not approved: the Task file changed since this page read it. Reload it, read it, then approve it again.';
const TK_NOT_APPROVED_POINTS = 'Not approved: the Task file or its points estimate changed since this page read them. Reload, read them, then approve again.';

// The server writes accepted points first so the approval names the resulting revision.
// If the approval receipt fails, the points are already saved.
async function tkApprove(key: string, proposalId?: string): Promise<void> {
  const s = tkState(key);
  const id = `approve:${key}`;
  if (tkData() === null || tkDirty(s) || s.conflict || s.approveConflict || state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  const sha256 = s.sha256;
  let outcome: Outcome;
  try {
    const result = await post(`api/tickets/${jobPath(key)}/plan-approve`, proposalId === undefined ? { sha256 } : { sha256, proposal_id: proposalId });
    const at = isRecord(result) && typeof result.approved_at === 'string' ? result.approved_at : null;
    const data = tkData();
    if (data !== null && isRecord(result) && data.task.sha256 === result.sha256) {
      data.plan_approved_at = at;
    }
    outcome = { level: 'ok', text: isRecord(result) && result.recorded === false ? `This revision was approved already (${day(at)}).` : 'Plan approved.' };
  } catch (error) {
    if (error instanceof ActionError && error.code === 'task_changed') {
      s.approveConflict = proposalId === undefined ? TK_NOT_APPROVED : TK_NOT_APPROVED_POINTS;
      outcome = { level: 'error', text: s.approveConflict };
    } else {
      outcome = { level: 'error', text: error instanceof ActionError ? (error.code === 'plan_approval_receipt_failed' ? error.message : `${error.code}: ${error.message}`) : `The approval failed (${errorMessage(error)}); it may have been recorded.` };
    }
  }
  state.setupPending.delete(id);
  toast(outcome);
  renderTicket();
  if (!s.approveConflict && ui.screen === 'ticket' && ui.ticket === key) {
    void loadTicket(key, false);
  }
}

// A missing response leaves the write uncertain. An ActionError reports a refusal.
async function tkPost(id: string, path: string, body: unknown, done: (result: unknown) => string, failed: string): Promise<void> {
  if (state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  const outcome = await post(path, body).then((result): Outcome => ({ level: 'ok', text: done(result) }),
    (error: unknown): Outcome => ({ level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `${failed} (${errorMessage(error)}); it may have happened.` }));
  state.setupPending.delete(id);
  toast(outcome);
  renderTicket();
}

const tkOwner = (key: string, owner: TicketOwner): Promise<void> => tkPost(`owner:${key}`, `api/tickets/${jobPath(key)}/owner`, { owner }, (result) => {
  const fresh = isRecord(result) && result.owner === owner && isRecord(result.conversation) ? { owner, conversation: result.conversation } : {};
  [ticketByKey(key), tkData()?.ticket].forEach((row) => Object.assign(row ?? {}, fresh));
  return `${owner === 'claude_code' ? 'Claude Code' : 'ChatGPT'} plans ${key} now.`;
}, 'The switch failed');
