// ticket-page.js, the dashboard's sixth script (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/ticket-page.ts into dist/web/: the Markdown preview, the planned ticket page and a
// ticket's images. A classic script, loaded in order with defer, sharing the page's globals with
// the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// A link of the page that opens in a new tab, without the opener.
function tabLink(className: string, text: string | undefined, href: string): HTMLAnchorElement {
  const link = el('a', className, text);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// ---------- Markdown preview (the prototype's md and inl, as DOM nodes) ----------

// Inline Markdown as nodes: `code`, **bold**, *italic* and [text](http(s) link); anything else is
// text. Never HTML from the text; a link opens only an http(s) URL, in a new tab.
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*\n]+)\*\*|(?<![*\w])\*([^*\n]+)\*(?!\w)/g;
function inl(text: unknown): Node[] {
  const value = String(text);
  const nodes: Node[] = [];
  let at = 0;
  for (const match of value.matchAll(INLINE)) {
    if (match.index > at) {
      nodes.push(document.createTextNode(value.slice(at, match.index)));
    }
    // One of the five groups matched: a link's label comes with its href, and the last one is
    // italic's.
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

// The heading tags of # to ####, by the count of #.
const HEADINGS = ['h1', 'h2', 'h3', 'h4'] as const;

// A Markdown text as a div.md: headings (# to ####), lists and task lists, code fences, tables
// and paragraphs, their text through inl. mark(line, body) may give a list item a class.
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
  // The line at an index of lines: every index read is below lines.length.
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
      // The pattern's groups always match: one to four #, then the text.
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
      // The pattern's groups always match: the marker, then the item's text.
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

// The front matter of a Task file and its body (the prototype's fmParse): the page previews the body.
function fmParse(text: string): { fm: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const fm: Record<string, string> = {};
  if (match !== null) {
    // The pattern's group always matches: the front matter's lines.
    for (const line of (match[1] ?? '').split(/\r?\n/)) {
      const kv = /^(\w+):\s*(.*)$/.exec(line);
      if (kv !== null) {
        fm[kv[1] ?? ''] = (kv[2] ?? '').trim();
      }
    }
  }
  return { fm, body: match !== null ? text.slice(match[0].length) : text };
}

// ---------- The planned ticket page (the prototype's renderTicket, tkState, tkHistory, tkAction) ----------

// The page's own record of a ticket (TK).
interface TicketEditor {
  text: string;
  saved: string;
  sha256: string;
  tab: 'edit' | 'preview';
  edited: boolean;
  conflict: boolean;
  // An Approve plan refused with task_changed: what the page says of it until a Reload; false without one.
  approveConflict: false | string;
  // A Refresh that changed the file under unsaved edits: the refreshed text, which Preview shows and
  // which blocks Save until a Reload (planning-source.js); null without one.
  refreshed: string | null;
  // The sha256 a changed Refresh saved, until a page read showing it arrives (loadTicket); null without one.
  refreshSha: string | null;
}

// What the page keeps per ticket while the dashboard is open: the editor's text, the text and the
// sha256 of the version it started from (Save sends it; another version on disk is task_changed),
// the tab, whether this page saved it, and a conflict.
const TK: Record<string, TicketEditor> = {};
// The words of a finding's kind and severity, and of a dependency's state.
const KIND_WORD: Readonly<Record<string, string>> = { decision: 'Needs a decision', contradiction: 'Contradicts itself', missing: 'Something is missing', overreach: 'Does more than asked', unclear: 'Unclear' };
const SEVERITY_WORD: Readonly<Record<string, string>> = { blocker: 'Blocker', major: 'Major', nit: 'Note' };
const WAIT_WORD: Readonly<Record<string, string>> = { merged: 'merged', pushed: 'pushed, not merged yet', running: 'running', planned: 'planned, not started', missing: 'unknown ticket' };
const waitWord = (stateName: string): string => WAIT_WORD[stateName] ?? WAIT_WORD.missing ?? '';
// The help lines of the page.
const TK_HELP = {
  base: 'The job\'s branch is created from this branch. A feature branch when this ticket needs work that is not merged yet.',
  files: 'A change to a file outside this list needs your OK before it can ship.',
  noList: 'No list: the job may change any file, and nothing is checked.',
  lock: '🔒 marks a sensitive file (build, CI, packages, credentials) the ticket is allowed to change.',
  check: 'A read-only session (Claude, Codex or both, as the workspace\'s Workflow chooses) reads only this plan and the code, and says whether an Implementer could build it without making a design decision of its own. About $0.50 when Claude checks. It only advises.',
  images: (ticket: string): string => `PNG, JPEG, WebP or GIF, at most 5 MB each and 10 per ticket. The Context owner reads them with read_attachment; the Task file refers to one as ![what it shows](${ticket}/<name>).`,
};
// The history kinds that record a version of the Task file (the Written stage counts them).
const TK_VERSION_KINDS: readonly string[] = ['created', 'written', 'edited', 'fix_added', 'revised'];
// "Nov 5, 14:03" of a timestamp, in the browser's time (the prototype's day); empty without one.
const day = (ts: unknown): string => (typeof ts === 'string' && !Number.isNaN(Date.parse(ts))
  ? new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '');

// The page's payload and its check, as loadTicket and tkReadCheck store them (core.ts types them
// unknown): a TicketPage that passed loadTicket's check, and a CheckView.
const tkData = (): TicketPage | null => state.tk.data as TicketPage | null;
const tkCheckView = (): CheckView | null => state.tk.check as CheckView | null;

// The page's state of a ticket (TK), made from the page's Task file the first time.
function tkState(key: string): TicketEditor {
  let s = TK[key];
  if (s === undefined) {
    const task = tkData()?.task ?? { text: '', sha256: '' };
    s = { text: task.text, saved: task.text, sha256: task.sha256, tab: 'preview', edited: false, conflict: false, approveConflict: false, refreshed: null, refreshSha: null };
    TK[key] = s;
  }
  return s;
}

// The page's History, newest first, as the factory recorded and read it (src/ticket-history.ts).
function tkHistory(): TicketPage['history'] {
  const history = tkData()?.history;
  return Array.isArray(history) ? history : [];
}

// The ticket's row: the board's, which the stream keeps current, else the page's.
const tkRow = (): TicketEntry | null => ticketByKey(ui.ticket) ?? tkData()?.ticket ?? null;
const tkDirty = (s: TicketEditor): boolean => s.text !== s.saved;
const tkChecking = (key: string, view: CheckView | null): boolean => state.setupPending.has(`check:${key}`) || view?.running === true;
// The tickets it lands after that are not merged yet, from its row (the stream keeps it current).
const tkOutstanding = (row: TicketEntry): DependencyRow[] => (Array.isArray(row.lands_after) ? row.lands_after : []).filter((dep) => depState(dep) !== 'merged');
// The ticket's place in the run queue: whether there is a queue, its queued row (null out of it) and
// the count of queued tickets of every workspace.
function tkQueue(key: string): { on: boolean; row: QueuedRow | null; total: number } {
  const queue = state.queue;
  const row = ticketByKey(key);
  return { on: queue !== null, row: queue !== null && row !== null && isQueued(row) ? row : null, total: queue?.queued_total ?? 0 };
}
// The only link the page makes of the conversation: the server's ChatGPT URL, only when ChatGPT
// plans the ticket (Claude Code gets the message to copy).
const tkConversationUrl = (row: TicketEntry): string | null => (row.owner !== 'claude_code' && typeof row?.conversation?.url === 'string' && row.conversation.url.startsWith(CHATGPT_PREFILL_URL) ? row.conversation.url : null);

// Opens a planned ticket's page (the prototype's openTicket): the page is read from
// api/tickets/<ws>/<ticket>/page; a ticket that is not planned any more goes back to the board.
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

// Whether a read payload is the ticket page's: an object whose task has its text.
const isTicketPage = (data: unknown): data is TicketPage => isRecord(data) && isRecord(data.task) && typeof data.task.text === 'string';

// Reads the page's payload. The editor keeps unsaved changes and the version they started from;
// without changes (or with reset, the conflict's Reload) it follows the file.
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
    // Not planned any more (started, archived or deleted elsewhere).
    toast({ level: 'info', text: `${key} is not a planned ticket any more.` });
    back();
    return;
  }
  if (failure !== null || !isTicketPage(data)) {
    // Without a failure the fetch answered: response is set.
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
    // A Refresh's file arrived under unsaved edits (also ones typed while it was read): they stay with
    // their version, Preview shows it and Save waits for a Reload (planning-source.js tkRefresh).
    Object.assign(s, { refreshed: data.task.text, refreshSha: null, tab: 'preview' });
  }
  renderTicket();
}

// The tickets changed (the stream): the page follows its row (title, draft, check, dependencies).
// When changed (the tickets the event names) is null or names the page's ticket, it reads
// the check again, so a check that ends while the page is open shows at once, and reads the page
// again (a plan written meanwhile, its history; unsaved edits stay, with the version they started
// from). A ticket that left the Queue goes back to the board, unless its start is on the way to
// its job.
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
  // The page is open on a ticket: ui.ticket is its key.
  if (key === null || (changed !== null && !changed.some((other) => keyOf(other) === key))) {
    return;
  }
  void tkReadCheck(key);
  if (state.tk.load === null) {
    void loadTicket(key, false);
  }
}

// GET api/tickets/<ws>/<ticket>/check: the check as it is now (none without the Task checks).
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

// A record's findings as the factory counts them (src/task-check-codex.ts revisionFindings): the
// primary check's, then its supplemental Codex part's, a finding with the same kind, where and
// problem once, at the higher severity, with the checkers that gave it ('Claude', 'Codex').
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
  // A failed primary check holds no findings; its Codex part's still count.
  (record.status === 'failed' ? [] : record.output?.findings ?? []).forEach((item) => add(item, record.executor === 'codex' ? 'Codex' : 'Claude'));
  (record.codex?.output?.findings ?? []).forEach((item) => add(item, 'Codex'));
  return result;
}

// The counts of a record's findings by severity, both checks' (tkFindings).
function tkCounts(record: CheckRecordView): { blocker: number; major: number; nit: number } {
  const counts = { blocker: 0, major: 0, nit: 0 };
  for (const item of tkFindings(record)) {
    counts[item.severity] = (counts[item.severity] ?? 0) + 1;
  }
  return counts;
}

// What a plan check's findings leave to fix: both checks' blockers and majors.
function tkToFix(record: CheckRecordView): number {
  const counts = tkCounts(record);
  return counts.blocker + counts.major;
}

// What a record counts as (src/task-check-output.ts recordVerdict): failed when the primary check
// failed; not ready when its Codex part says so; else the primary check's verdict. A failed Codex part
// holds nothing.
const tkVerdict = (record: CheckRecordView): 'failed' | 'ready' | 'not_ready' =>
  (record.status === 'failed' || record.output === null ? 'failed' : record.codex?.output?.verdict === 'not_ready' ? 'not_ready' : record.output.verdict);

// The plan check in a few words, by its state: draft, checking, not needed, not checked, failed,
// ready or not ready with the count to fix; stale when the plan changed since. Null without the
// Task checks.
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
  // A Task that needs no check: the board's summary says so (checkNeed).
  if (row.check?.state === 'not_needed') {
    return { ...base, state: 'not_needed' };
  }
  if (record === null) {
    return { ...base, state: 'none' };
  }
  const verdict = tkVerdict(record);
  return verdict === 'not_ready' ? { ...base, state: 'not_ready', toFix: tkToFix(record) } : { ...base, state: verdict };
}

// The header's readiness: "Plan not ready: N to fix" and the other states in words; '' without the
// Task checks.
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

// A ticket it lands after, where it can be followed: a planned ticket's page, a running or pushed
// one's Stream; plain text when the board has no such row or job.
function tkDepTarget(dep: DependencyRow, workspace: string): HTMLElement {
  const key = keyOf(dep);
  const label = depLabel(key, workspace);
  const planned = ticketByKey(key);
  const href = dep.state === 'planned' && planned !== null && isPlanned(planned) ? `#${key}/ticket`
    : (dep.state === 'running' || dep.state === 'pushed') && jobByKey(key) !== null ? `#${key}` : null;
  if (href === null) {
    return el('span', 'mono', label);
  }
  const link = el('a', 'mono', label);
  link.href = href;
  link.setAttribute('title', `${key}: ${waitWord(dep.state)}`);
  return link;
}

// The status line's dependencies: "Lands after T-2, which is running", or each with its state.
function tkLandsAfter(row: TicketEntry, open: DependencyRow[]): HTMLElement | null {
  const [first] = open;
  if (first === undefined) {
    return null;
  }
  const label = (dep: DependencyRow): string => depLabel(keyOf(dep), row.workspace);
  return el('span', '', open.length === 1 ? `Lands after ${label(first)}, which is ${waitWord(first.state)}`
    : `Lands after ${open.map((dep) => `${label(dep)} (${waitWord(dep.state)})`).join(', ')}`);
}

// The four stages: Written (last edit, versions), Checked (time and verdict; a click goes to the Plan
// check), Queued (enqueue time and global position) and Job (what it starts after, or its own last
// job).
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
    // The stage is a button that goes to the Plan check.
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
  if (open.length > 0) {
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

// The Ticket ▾ menu: Remove from queue… (queued) or Add to queue (not queued, with a run queue), and
// Archive…; open while state.tk.menu is.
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

// The header: Board › key, the key and the title, Start now… and Ticket ▾; the status line with the
// queue dot (Waiting in the queue, Not in the queue or Draft; none without a run queue), the global position, what it lands
// after, the plan's readiness and the workspace; then the four stages.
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
  // The queue dot only with a run queue, a draft's too.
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

// The editor, kept across redraws so the caret and the scroll stay.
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

// Edit | Preview, "Unsaved changes" and Save.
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
  // Approve plan: the saved revision shown, with its approval time; off for a draft, during a
  // request, with unsaved edits or after a refused approval until the page reads the file again.
  const approvedAt = tkData()?.plan_approved_at;
  if (typeof approvedAt === 'string' && !tkDirty(s) && s.sha256 === tkData()?.task.sha256) {
    bar.append(el('span', 'muted fs12 self-center', `Approved ${day(approvedAt)}`));
  }
  const approving = state.setupPending.has(`approve:${key}`);
  const approve = button('btn small', approving ? 'Approving…' : 'Approve plan', { tk: 'approve' });
  approve.disabled = tkData() === null || tkRow()?.draft !== false || approving || tkDirty(s) || s.conflict || s.approveConflict !== false;
  approve.setAttribute('title', tkDirty(s) ? 'Save or drop your changes first: only the saved Task file is approved' : 'Approve this revision of the Task file (recorded in the History)');
  bar.append(approve);
  // Approve plan and N points: the numeric proposal of the current revision's own check (even under a stale last check), of the saved revision in the editor; its id in the action.
  const proposal = tkCheckView()?.points_proposal;
  if (typeof proposal?.points === 'number' && proposal.proposal_id !== null && proposal.sha256 === s.sha256) {
    bar.append(Object.assign(button('btn small', approving ? 'Approving…' : `Approve plan and ${proposal.points} points`, { tk: `approve:${proposal.proposal_id}` }), { disabled: approve.disabled }));
  }
  return bar;
}

// The left card, The Task: its path, then the Task file previewed (the body, without the front
// matter) or edited whole.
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

// A read-only card of the plan: its title, its content and a short help line.
function tkCard(title: string | HTMLElement, help: string | null, ...content: Node[]): HTMLElement {
  const card = el('div', 'card2');
  card.append(typeof title === 'string' ? el('h3', '', title) : title, ...content);
  if (help !== null) {
    card.append(el('span', 'hint', help));
  }
  return card;
}

// A fold of the page: its summary as a button (▸ closed, ▾ open) and its content, open while
// state.tk.open has its id, so a redraw keeps it as the user left it.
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

// Paths grouped by folder ("" for the top level), in their first order: each folder, then its
// entries as item(path, name) draws them.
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

// Files it will change: scope and may_touch by folder, 🔒 on a may_touch one; without a scope, the
// no-list notice.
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

// The files the last check expects to change, by folder, each with its action (+ create, ~ modify,
// − delete).
function tkExpected(files: CheckOutput['files']): HTMLElement {
  return tkByFolder(files, (file, name) => {
    const item = el('li', 'mono', `${file.action === 'create' ? '+' : file.action === 'delete' ? '−' : '~'} ${name}`);
    item.setAttribute('title', `${file.action}: ${file.path}`);
    return item;
  });
}

// The plan-check rounds of the ticket, every version: "N rounds · $X" ("at least $X" when a
// cost is unknown), or "no rounds yet"; under it each round, newest first: its date, mode,
// verdict and cost.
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
// A round's mode and verdict in words.
const TK_ROUND_MODES: Readonly<Record<CheckRound['mode'], string>> = { full: 'full', follow_up: 'follow-up' };
const TK_ROUND_VERDICTS: Readonly<Record<CheckRound['verdict'], string>> = { ready: 'ready', not_ready: 'not ready', failed: 'failed' };

// Plan-check rounds and their cost in words: "N rounds · $X", "at least $X" when a cost
// is unknown; format: the page's money or the Stats page's.
const roundsText = (rounds: number, usd: number, complete: boolean, format: (value: number) => string): string => `${counted(rounds, 'round')} · ${complete ? format(usd) : `at least ${format(usd)}`}`;

// A finding of the Plan check: its number (blockers and majors only), severity, kind in words (with
// the checkers that gave it when both Claude and Codex checked), location, problem and expected result.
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

// The queue's reason for a queued ticket whose required plan approval is missing (src/queue-plan.ts
// PLAN_APPROVAL_HOLD).
const TK_APPROVAL_HOLD = 'plan approval required';

// What the start does for this ticket, by its queue place, its approval and its check: applicable
// guidance only. A required approval comes first: nothing starts it before. A stale check (of an
// earlier version) says nothing of the current plan: the queue starts the ticket only once a check
// of the current plan says ready.
function tkStartGuidance(key: string, check: NonNullable<ReturnType<typeof tkCheckState>>): string | null {
  const queuedRow = tkQueue(key).row;
  const queued = queuedRow !== null;
  // A required approval the queue reports (src/queue-plan.ts PLAN_APPROVAL_HOLD) holds both the
  // queue's start and Start now (plan_approval_required) until the saved revision is approved.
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

// The supplemental Codex check beside Claude's, in words: its verdict and model; null without one.
function tkCodexText(record: CheckRecordView): string | null {
  const codex = record.codex;
  if (codex === undefined) {
    return null;
  }
  const verdict = codex.status === 'failed' || codex.output === null ? `failed${codex.error === null ? '' : ` (${codex.error})`}` : codex.output.verdict === 'ready' ? 'ready' : 'not ready';
  return `Codex (${codex.model ?? 'Codex\'s configured model'}): ${verdict}`;
}

// The Plan check card: the combined verdict of both checks (a not-ready Codex part makes it not
// ready), their count to fix and notes, who checked and when (the Codex part's verdict beside), whether each
// step of the workspace has read this plan, the start guidance and Check again (unchecked too); both checks'
// blockers and majors numbered, each with its kind, location, problem and expected result; what the check
// understood, the notes and what a step found apart from them folded. Checking,
// stale, failed and not needed say so; the current revision's points proposal or split advice
// shows with its reason.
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
  // Never null: the card is drawn with a check view.
  const phase = check?.state ?? 'none';
  line.append(el('span', tags[phase][0], tags[phase][1]));
  if (view.stale && record !== null) {
    const stale = el('span', 'tag', 'stale');
    stale.setAttribute('title', 'The Task file changed after this check');
    line.append(stale);
  }
  // Both checks' findings and counts: a not-ready Codex part makes the plan not ready; with the
  // primary check failed (the verdict stays Failed) the Codex part's output still shows and counts.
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
    card.append(...(view.step_lines ?? []).map((step) => el('p', step.failed ? 'fs13 err-text' : 'fs13', step.text)));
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
  // The steps' lines speak of the plan as it is now: beside them a stale check's findings say that they are older.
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
  // What each of the steps found that is not among the findings above, in a fold. listed: those of a step
  // with findings: fix are above; id and when: the start of the folds' keys, and the words that date them.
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
  // The lines speak of the current plan. When the last check is of another version, the steps of the current
  // plan's own record come first, and what the last check's steps found is marked as older.
  apart(view.stale ? view.own_steps : record?.own_steps, !view.stale && output !== null, 'step', '');
  if (view.stale) {
    apart(record?.own_steps, output !== null, 'before', ' before the plan changed');
  }
  // The points the current revision's own check proposes, or its split advice, with the reason; said apart when the last check is of another revision.
  card.append(...[view.points_proposal].filter((p) => p !== undefined).map((p) => el('p', 'fs13', `${view.stale ? 'The current revision\'s own check: ' : ''}${p.points === null ? `Split advised: ${p.reason}` : `Proposed points: ${p.points}. ${p.reason}`}`)));
  card.append(el('span', 'hint', TK_HELP.check));
  return card;
}

// History, newest first: what the factory recorded and read (queued_by_itself among them), with the
// current enqueue time when the ticket is queued and no recorded queueing has that time.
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

// Details, folded: size, kind and points; Starts from; Files it will change and the files the check
// expects, each by folder; Lands after and Needed by (the board's dependencyGraph); History; the
// plan-check rounds and their cost.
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
    line.append(el('span', merged ? 'ok' : 'wait', merged ? '✓' : '◷'), tkDepTarget(dep, row.workspace), el('span', 'muted', waitWord(dep.state)));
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

// The page (the approved prototype): the header with the stages, The Task on the left; on the right
// the Plan check, Planning (or a Jira plan's source), Screenshots and the folded Details.
function renderTicket(): void {
  if (ui.screen !== 'ticket') {
    return;
  }
  const key = ui.ticket;
  const page = byId('ticket');
  const row = tkRow();
  // A row is the page's ticket: ui.ticket is its key.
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

// Opens or closes the Ticket ▾ menu; an opened one focuses its first item, a closed one its toggle
// when focusToggle.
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

// The Ticket ▾ menu's part of a click (routing.js onClick): a click outside it closes it.
function tkMenuClick(clicked: HTMLElement | null): void {
  if (state.tk.menu && clicked !== null && clicked.closest('.tk-more') === null) {
    setTkMenu(false);
  }
}

// The ticket page's own keys (routing.js onKey): Escape closes the screenshot's dialog, else the
// open Ticket ▾ menu (the focus back on its toggle); Arrow Down and Up move between the menu's items.
// True when the key was the page's.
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

// Add to queue: one POST api/queue/add with the workspace and the ticket, no confirmation; nothing
// for a draft, without a run queue, for a queued ticket or while a queue request of it is out.
function tkQueueAdd(key: string, row: TicketEntry): void {
  const queue = tkQueue(key);
  if (row.draft || !queue.on || queue.row !== null || state.setupPending.has(`queue:${key}`)) {
    return;
  }
  void setupRequest(`queue:${key}`, 'api/queue/add', { workspace: row.workspace, ticket: row.ticket }, 'toast', (data) =>
    ({ level: 'ok', text: `${key} is queued at position ${fieldOf(data, 'position')}.` }));
  renderTicket();
}

// The page's actions (the prototype's tkAction): save, approve, check (Check again), start (Start
// now…, asked first), menu (Ticket ▾), queue-add, queue-remove and archive (its items), goto-check
// (the Checked stage), fold:<id>, reload (the file as it is now), owner-<owner> (Plan with), copy
// (the first message), refresh (a Jira plan's Refresh), plan (Plan: ChatGPT's link is an anchor, so
// this is Claude Code's start or ChatGPT's copy fallback), planner-start, planner-stop (End, asked
// first), pick (Add a screenshot) and view-close (the screenshot dialog's Close).
function tkAction(action: string | undefined): void {
  const key = ui.ticket;
  const row = tkRow();
  // A row is the page's ticket: ui.ticket is its key.
  if (ui.screen !== 'ticket' || row === null || key === null) {
    return;
  }
  if (action === 'menu') {
    setTkMenu(!state.tk.menu);
    return;
  }
  // Any other action closes the menu (its own items included).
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
    // Start stays on whatever it lands after and wherever it is in the queue: its confirmation says
    // both (board-cards.js startNowText).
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

// Copy of the first message (Copy, and Plan when ChatGPT's link would be too long): the copy's
// outcome shows beside the first message, which opens so the fallback box can be reached.
function tkCopyMessage(key: string, row: TicketEntry): void {
  const message = typeof row.conversation?.message === 'string' ? row.conversation.message : '';
  state.tk.open.add('message');
  renderTicket();
  // The fallback textarea is drawn with the first message (tkConversation).
  copyValue(message, byIdAs('tk-copy-text', 'textarea'), (text) => {
    state.tk.copied = text;
    if (ui.screen === 'ticket' && ui.ticket === key) {
      renderTicket();
    }
  });
}

// Edit | Preview: the editor gets the focus.
function tkTab(tab: string | undefined): void {
  // The tabs are drawn on the page of a ticket: ui.ticket is its key.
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

// Save: the whole text over the version the editor started from, once at a time. A version written
// meanwhile (task_changed) is never overwritten: the page offers to reload. A saved file makes the
// last check stale; the page is read again for its history and its check.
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

// What the page says of an approval refused with task_changed, in the toast and the file card: plan only, and with points.
const TK_NOT_APPROVED = 'Not approved: the Task file changed since this page read it. Reload it, read it, then approve it again.';
const TK_NOT_APPROVED_POINTS = 'Not approved: the Task file or its points estimate changed since this page read them. Reload, read them, then approve again.';

// Approve plan: the saved revision shown (its sha256), once at a time, never over unsaved edits; proposalId: the points its button showed, written
// first. A revision or estimate changed meanwhile (task_changed) is not approved: Reload, then a fresh click. Points saved without the approval
// (plan_approval_receipt_failed) say so. The approval time marks only the sha256 returned (with points, a new revision); the page is read again.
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

// ---------- A ticket's images: the planned ticket page's Images card and New ticket ----------

// The server's rules (src/attachments.ts), checked here too so the page says at once why an image
// is not taken; the server checks every upload again.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 10;

// The extension of an image from its first bytes (PNG, JPEG, WebP, GIF), as the server tells it;
// null for anything else.
function sniffImage(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | 'webp' | null {
  const at = (offset: number, values: readonly number[]): boolean => values.every((value, index) => bytes[offset + index] === value);
  const word = (offset: number, text: string): boolean => at(offset, [...text].map((char) => char.charCodeAt(0)));
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png';
  }
  if (at(0, [0xff, 0xd8, 0xff])) {
    return 'jpg';
  }
  if (word(0, 'GIF87a') || word(0, 'GIF89a')) {
    return 'gif';
  }
  return word(0, 'RIFF') && word(8, 'WEBP') ? 'webp' : null;
}

async function imageExtension(file: Blob): Promise<string | null> {
  return sniffImage(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
}

// The files of a paste (clipboardData) or a drop (dataTransfer), never its text: a text paste
// finds none and goes on as usual.
function eventFiles(data: DataTransfer | null | undefined): File[] {
  if (data === null || data === undefined) {
    return [];
  }
  const files = Array.from(data.files ?? []);
  if (files.length > 0) {
    return files;
  }
  return Array.from(data.items ?? []).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => file !== null && file !== undefined);
}

// A paste into a text field that carries text too (cells copied from a spreadsheet or a word
// processor come with a picture of them) stays a text paste; a screenshot has no text.
function pastesText(event: ClipboardEvent): boolean {
  const target = event.target;
  const tag = target !== null && target !== undefined && 'tagName' in target ? target.tagName : undefined;
  return (tag === 'TEXTAREA' || tag === 'INPUT') && Array.from(event.clipboardData?.types ?? []).includes('text/plain');
}

// Whether a drag carries files.
const dragsFiles = (data: DataTransfer | null | undefined): boolean => Array.from(data?.types ?? []).includes('Files');
const fileLabel = (file: File): string => (typeof file.name === 'string' && file.name !== '' ? file.name : 'the image');
const refusalText = (error: unknown): string => (error instanceof ActionError ? `${error.code}: ${error.message}` : `${errorMessage(error)}; it may have been attached`);
const attachmentPath = (key: string, name: string): string => `api/tickets/${jobPath(key)}/attachments/${encodeURIComponent(name)}`;
const tkRemoveImage = (key: string, name: string): Promise<void> => tkPost(`image:${key}/${name}`, `${attachmentPath(key, name)}/remove`, {}, () => `Removed ${name}.`, 'The removal failed');

// Screenshots: the ticket's images from its row (the stream keeps it current), each opening whole in
// the page's dialog, with Copy image and ×; then Add a screenshot (a file picker) and the drop area. A
// paste anywhere on the page lands there too; the three go through tkAddImages.
function tkImagesCard(key: string, row: TicketEntry): HTMLElement {
  const images = Array.isArray(row.attachments) ? row.attachments : [];
  const content: HTMLElement[] = [];
  if (images.length > 0) {
    const thumbs = el('div', 'thumbs');
    for (const image of images) {
      const url = attachmentPath(key, image.name);
      const link = button('thumb-open', undefined, { tkimg: 'view', name: image.name });
      link.setAttribute('title', `Show ${image.name}`);
      const img = el('img');
      img.src = url;
      img.alt = `Screenshot ${image.name}`;
      link.append(img);
      const copy = button('btn small', 'Copy image', { tkimg: 'copy', name: image.name });
      const remove = button('btn small', '×', { tkimg: 'remove', name: image.name });
      remove.setAttribute('aria-label', `Remove ${image.name}`);
      remove.setAttribute('title', `Remove ${image.name}`);
      remove.disabled = state.setupPending.has(`image:${key}/${image.name}`);
      const bar = el('div', 'thumb-bar');
      bar.append(el('span', 'mono fs12', image.name), copy, remove);
      const item = el('figure', 'thumb');
      item.append(link, bar);
      thumbs.append(item);
    }
    content.push(thumbs);
  } else {
    content.push(el('span', 'muted fs13', 'No screenshot yet.'));
  }
  const uploading = state.tk.uploading;
  const pick = tkPicker();
  const add = button('btn small', 'Add a screenshot', { tk: 'pick' });
  const drop = el('div', 'drop', uploading > 0 ? `Attaching ${counted(uploading, 'image')}…` : 'Paste a screenshot here (Ctrl+V) or drop one.');
  drop.id = 'tkDrop';
  const status = el('span', 'muted fs12', state.tk.imageStatus ?? '');
  status.setAttribute('role', 'status');
  content.push(add, pick, drop, status);
  return tkCard('Screenshots', TK_HELP.images(row.ticket), ...content);
}

// Add a screenshot's file picker: one hidden input kept across redraws (a redraw while the browser's
// picker is open must not lose its choice); what it chooses goes to the ticket the page shows then.
let tkPickInput: HTMLInputElement | null = null;
function tkPicker(): HTMLInputElement {
  if (tkPickInput !== null) {
    return tkPickInput;
  }
  const pick = el('input');
  pick.type = 'file';
  pick.id = 'tkPick';
  pick.multiple = true;
  pick.accept = 'image/png,image/jpeg,image/webp,image/gif';
  pick.hidden = true;
  pick.setAttribute('aria-label', 'Choose screenshots');
  pick.addEventListener('change', () => {
    const files = Array.from(pick.files ?? []);
    pick.value = '';
    if (ui.screen === 'ticket' && ui.ticket !== null && tkData() !== null) {
      void tkAddImages(ui.ticket, files);
    }
  });
  tkPickInput = pick;
  return pick;
}

function tkImageAction(action: string | undefined, name: string | undefined): void {
  const key = ui.ticket;
  // The Screenshots card is drawn on the page of a ticket: ui.ticket is its key.
  if (ui.screen !== 'ticket' || typeof name !== 'string' || key === null) {
    return;
  }
  if (action === 'remove') {
    void tkRemoveImage(key, name);
  } else if (action === 'copy') {
    void tkCopyImage(key, name);
  } else if (action === 'view') {
    tkViewImage(name);
  }
}

// Shows a screenshot whole in the page's dialog (null closes it); the focus goes to its Close, and
// back to its thumbnail once closed.
function tkViewImage(name: string | null): void {
  const was = state.tk.viewing;
  state.tk.viewing = name;
  renderTicket();
  const page = byId('ticket');
  if (name !== null) {
    page.querySelector<HTMLElement>('[data-tk="view-close"]')?.focus();
  } else if (was !== null) {
    page.querySelectorAll<HTMLElement>('[data-tkimg="view"]').forEach((node) => {
      if (node.dataset.name === was) {
        node.focus();
      }
    });
  }
}

// The dialog of the screenshot shown whole, with Close (Escape too); null without one, or once the
// screenshot left the ticket.
function tkImageDialog(key: string): HTMLElement | null {
  const name = state.tk.viewing;
  const images = tkRow()?.attachments ?? [];
  if (name === null || !images.some((image) => image.name === name)) {
    return null;
  }
  const dialog = el('div', 'tk-viewer');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Screenshot ${name}`);
  const img = el('img');
  img.src = attachmentPath(key, name);
  img.alt = `Screenshot ${name}`;
  const bar = el('div', 'row');
  bar.append(el('span', 'mono fs12 grow', name), button('btn', 'Close', { tk: 'view-close' }));
  dialog.append(img, bar);
  return dialog;
}

// Each image goes up at once, in order and without a name: the server tells its type and numbers
// it. The outcome is a toast; the new images reach the card through the stream.
let tkUploads: Promise<void> = Promise.resolve();
function tkAddImages(key: string, files: File[]): Promise<void> {
  if (files.length === 0) {
    return tkUploads;
  }
  state.tk.uploading += files.length;
  renderTicket();
  tkUploads = tkUploads.then(() => tkUpload(key, files)).catch((error: unknown) => console.error(error));
  return tkUploads;
}

// Each file is checked as New ticket's are (addNewImages): at most MAX_IMAGES per ticket (those it
// has, then those attached here), at most 5 MB, and a PNG, JPEG, WebP or GIF by its first bytes; the
// server checks every upload again.
async function tkUpload(key: string, files: File[]): Promise<void> {
  const done: string[] = [];
  const failed: string[] = [];
  const had = ticketByKey(key)?.attachments.length ?? tkRow()?.attachments.length ?? 0;
  for (const file of files) {
    if (had + done.length >= MAX_IMAGES) {
      failed.push(`${fileLabel(file)} (at most ${MAX_IMAGES} images per ticket)`);
    } else if (file.size > MAX_IMAGE_BYTES) {
      failed.push(`${fileLabel(file)} (larger than 5 MB)`);
    } else if (await imageExtension(file).catch(() => null) === null) {
      failed.push(`${fileLabel(file)} (not a PNG, JPEG, WebP or GIF image)`);
    } else {
      try {
        const result = await postBytes(`api/tickets/${jobPath(key)}/attachments`, file);
        done.push(isRecord(result) && typeof result.name === 'string' ? result.name : fileLabel(file));
      } catch (error) {
        failed.push(`${fileLabel(file)} (${refusalText(error)})`);
      }
    }
    if (state.tk.key === key) {
      state.tk.uploading = Math.max(0, state.tk.uploading - 1);
    }
  }
  const attached = done.length > 0 ? `Attached ${done.join(', ')}.` : '';
  toast(failed.length === 0 ? { level: 'ok', text: attached } : { level: 'error', text: `${attached}${attached !== '' ? ' ' : ''}Not attached: ${failed.join('; ')}.` });
  renderTicket();
}

// One post of the page, once at a time per id (its control off meanwhile), the outcome in the
// toast: done's text from the answer, or the refusal; failed names what may have happened.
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

// Plan with: the answer, the ticket's row with its new conversation, is drawn at once.
const tkOwner = (key: string, owner: TicketOwner): Promise<void> => tkPost(`owner:${key}`, `api/tickets/${jobPath(key)}/owner`, { owner }, (result) => {
  const fresh = isRecord(result) && result.owner === owner && isRecord(result.conversation) ? { owner, conversation: result.conversation } : {};
  [ticketByKey(key), tkData()?.ticket].forEach((row) => Object.assign(row ?? {}, fresh));
  return `${owner === 'claude_code' ? 'Claude Code' : 'ChatGPT'} plans ${key} now.`;
}, 'The switch failed');

// JPEG, WebP and GIF go on the clipboard as PNG, the image type browsers take there: drawn on a
// canvas.
async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') {
    return blob;
  }
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  // A new canvas always has its 2d context; without one the copy fails as a failed drawing does.
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('the image could not be drawn');
  }
  context.drawImage(bitmap, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('the image could not be drawn'))), 'image/png'));
}

// Copy image: the image on the clipboard as PNG, so it can be pasted into ChatGPT by hand. The
// ClipboardItem gets the PNG as a promise, so the copy stays within the click.
async function tkCopyImage(key: string, name: string): Promise<void> {
  const say = (text: string): void => {
    state.tk.imageStatus = text;
    if (ui.screen === 'ticket' && ui.ticket === key) {
      renderTicket();
    }
  };
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.write !== 'function' || typeof ClipboardItem !== 'function') {
    say(`This browser cannot put an image on the clipboard: open ${name} and copy it there.`);
    return;
  }
  const png = (async () => {
    const response = await fetch(attachmentPath(key, name), { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return asPng(await response.blob());
  })();
  png.catch(() => undefined);
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    say(`Copied ${name}.`);
  } catch (error) {
    say(`${name} was not copied (${errorMessage(error)}): open it and copy it there.`);
  }
}

// The page's paste and drop: only files are taken (a text paste into the editor goes on as
// usual); New ticket's form has its own.
function onPagePaste(event: ClipboardEvent): void {
  if (ui.screen !== 'ticket' || state.drawer !== null || event.defaultPrevented || tkData() === null || pastesText(event) || ui.ticket === null) {
    return;
  }
  const files = eventFiles(event.clipboardData);
  if (files.length > 0) {
    event.preventDefault();
    void tkAddImages(ui.ticket, files);
  }
}

const dropArea = (event: DragEvent): HTMLElement | null => (ui.screen === 'ticket' ? closestOf(event.target, '#tkDrop') : null);

function onPageDrag(event: DragEvent): void {
  const drop = dropArea(event);
  if (drop !== null && dragsFiles(event.dataTransfer)) {
    event.preventDefault();
    drop.classList.toggle('over', event.type === 'dragover');
  }
}

function onPageDrop(event: DragEvent): void {
  const drop = dropArea(event);
  if (drop !== null) {
    event.preventDefault();
    drop.classList.remove('over');
    // The drop area is drawn on the page of a ticket: ui.ticket is its key.
    if (ui.ticket !== null) {
      void tkAddImages(ui.ticket, eventFiles(event.dataTransfer));
    }
  }
}

// New ticket's images: pasted anywhere in the form, dropped on it or chosen (Choose files), shown
// from blob: URLs and named 1.png, 2.png, … in paste order with the extension of their real type;
// uploaded once the ticket is created (setup.js createWithImages).
type NewImage = PageState['newImages'][number];
// The index is one of state.newImages.
const newImageName = (index: number): string => `${index + 1}.${state.newImages[index]?.ext ?? ''}`;
let newImagesQueue: Promise<void> = Promise.resolve();
// The pastes and drops still being read, and what they refused since none was (Create waits for
// them: Fix 3).
let newImagesReading = 0;
let newImagesRefused: string[] = [];
// The draft the images belong to: one more on each discard (discardNewImages), so a read still under
// way adds nothing, counts in no later draft's reads and holds up neither its reads nor its Create.
let newImagesDraft = 0;
// Ends the wait of a Create of the draft for its reads (newImagesSettled) when the draft is discarded.
let newImagesDropped = (): void => undefined;

// A pasted, dropped or chosen file read for New ticket, in order: refused past the count or the
// size, or when it is not an image the factory takes; a read that ends after a discard adds nothing.
function addNewImages(files: File[]): Promise<void> {
  if (newImagesReading === 0) {
    newImagesRefused = [];
  }
  newImagesReading += 1;
  const draft = newImagesDraft;
  newImagesQueue = newImagesQueue.then(async () => {
    const refused: string[] = [];
    for (const file of files) {
      if (draft !== newImagesDraft) {
        return;
      }
      if (state.newImages.length >= MAX_IMAGES) {
        refused.push(`${fileLabel(file)} (at most ${MAX_IMAGES} images per ticket)`);
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        refused.push(`${fileLabel(file)} (larger than 5 MB)`);
        continue;
      }
      const ext = await imageExtension(file).catch(() => null);
      if (draft !== newImagesDraft) {
        return;
      }
      if (ext === null) {
        refused.push(`${fileLabel(file)} (not a PNG, JPEG, WebP or GIF image)`);
        continue;
      }
      state.newImages.push({ file, ext, url: URL.createObjectURL(file) });
    }
    renderNewImages();
    newImagesRefused.push(...refused);
    setSetupStatus('ticket-status', refused.length > 0 ? { level: 'error', text: `Not added: ${refused.join('; ')}.` } : null);
  }).catch((error: unknown) => console.error(error)).finally(() => {
    if (draft === newImagesDraft) newImagesReading -= 1;
  });
  return newImagesQueue;
}

// Create waits for the images still being read, so each one pasted before it goes up with this
// ticket. True when one was refused meanwhile: the form says which, and Create is not sent (a second
// Create goes on without it); true too, at once and saying nothing, when the draft is discarded.
async function newImagesSettled(): Promise<boolean> {
  if (newImagesReading === 0) {
    return false;
  }
  const draft = newImagesDraft;
  const dropped = new Promise<void>((resolve) => (newImagesDropped = resolve));
  state.setupPending.add('ticket-images');
  setSetupStatus('ticket-status', { level: 'pending', text: 'Reading the pasted images…' });
  renderSetup();
  while (newImagesReading > 0 && draft === newImagesDraft) {
    await Promise.race([newImagesQueue, dropped]);
  }
  state.setupPending.delete('ticket-images');
  renderSetup();
  if (draft !== newImagesDraft) return true;
  if (newImagesRefused.length > 0) {
    setSetupStatus('ticket-status', { level: 'error', text: `Not added: ${newImagesRefused.join('; ')}.` });
    newImagesRefused = [];
    return true;
  }
  setSetupStatus('ticket-status', null);
  return false;
}

function removeNewImage(index: number): void {
  const [image] = state.newImages.splice(index, 1);
  if (image !== undefined) {
    URL.revokeObjectURL(image.url);
  }
  renderNewImages();
}

function renderNewImages(): void {
  const list = byId('ticket-images');
  list.replaceChildren(...state.newImages.map((image, index) => {
    const name = newImageName(index);
    const img = el('img');
    img.src = image.url;
    img.alt = `Pasted image ${name}`;
    const remove = button('btn small', '×', { newimg: String(index) });
    remove.setAttribute('aria-label', `Remove ${name}`);
    remove.setAttribute('title', `Remove ${name}`);
    remove.disabled = newImagesSending.has(image);
    const bar = el('div', 'thumb-bar');
    bar.append(el('span', 'mono fs12', name), remove);
    const item = el('figure', 'thumb');
    item.append(img, bar);
    return item;
  }));
  list.hidden = state.newImages.length === 0;
}

function onFormPaste(event: ClipboardEvent): void {
  if (pastesText(event)) {
    return;
  }
  const files = eventFiles(event.clipboardData);
  if (files.length > 0) {
    event.preventDefault();
    void addNewImages(files);
  }
}

function onFormDrag(event: DragEvent): void {
  if (dragsFiles(event.dataTransfer)) {
    event.preventDefault();
    byId('ticket-drop').classList.toggle('over', event.type === 'dragover');
  }
}

function onFormDrop(event: DragEvent): void {
  if (dragsFiles(event.dataTransfer) || eventFiles(event.dataTransfer).length > 0) {
    event.preventDefault();
    byId('ticket-drop').classList.remove('over');
    void addNewImages(eventFiles(event.dataTransfer));
  }
}

// After a create of New ticket: each image in order under the name it showed. A failed upload leaves
// the ticket created; what failed and why is returned for the form to say.
// The images Create was pressed with (Fix 4), each with the name it showed then; the form keeps
// them in place, × off, until they are uploaded or the create is refused.
interface SentImage {
  image: NewImage;
  name: string;
  file: File;
}
let newImagesSending = new Set<NewImage>();

function snapshotNewImages(): SentImage[] {
  const images = state.newImages.map((image, index) => ({ image, name: newImageName(index), file: image.file }));
  newImagesSending = new Set(images.map((entry) => entry.image));
  renderNewImages();
  return images;
}

function releaseNewImages(): void {
  newImagesSending = new Set();
  renderNewImages();
}

// images: snapshotNewImages's list, taken before the ticket was created; once all went up (or
// failed), their previews are released and they leave the form (one pasted meanwhile stays).
async function uploadNewImages(key: string, images: SentImage[]): Promise<{ count: number; failed: string[] }> {
  const failed: string[] = [];
  for (const image of images) {
    try {
      await postBytes(`api/tickets/${jobPath(key)}/attachments?name=${encodeURIComponent(image.name)}`, image.file);
    } catch (error) {
      failed.push(`${image.name} (${refusalText(error)})`);
    }
  }
  images.forEach((entry) => URL.revokeObjectURL(entry.image.url));
  state.newImages = state.newImages.filter((image) => !images.some((entry) => entry.image === image));
  return { count: images.length, failed };
}
