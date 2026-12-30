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
  images: 'PNG, JPEG, WebP or GIF, at most 5 MB each and 10 for a ticket.',
};
// These history events count toward the version total under Draft.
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
const tkOutstanding = (row: TicketEntry): DependencyRow[] => (Array.isArray(row.lands_after) ? row.lands_after : []).filter(depOpen);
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
    state.tk = { key, data: null, check: null, error: null, load: null, textarea: null, copied: null, imageStatus: null, uploading: tkAttaching.get(key) ?? 0, menu: false, open: new Set(), viewing: null };
  }
  tkVisits.count += 1;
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

const tkEvery = (value: unknown, test: (item: unknown) => boolean): boolean => Array.isArray(value) && value.every(test);
const tkHasPath = (file: unknown): boolean => isRecord(file) && typeof file.path === 'string';

function tkIsOutput(value: unknown): boolean {
  return value === null || (isRecord(value) && (value.verdict === 'ready' || value.verdict === 'not_ready') && typeof value.paraphrase === 'string'
    && tkEvery(value.findings, isRecord) && tkEvery(value.files, tkHasPath));
}

const tkIsSteps = (value: unknown): boolean => value === undefined || tkEvery(value, (step) =>
  isRecord(step) && typeof step.id === 'string' && (step.output === null || (isRecord(step.output) && tkEvery(step.output.findings, isRecord))));

function tkIsCheck(view: unknown): boolean {
  if (!isRecord(view)) {
    return view === null;
  }
  const { check: record, step_lines: lines, points_proposal: proposal } = view;
  return tkIsSteps(view.own_steps) && (proposal === undefined || isRecord(proposal))
    && (lines === undefined || tkEvery(lines, (line) => isRecord(line) && (line.run === undefined || isRecord(line.run))))
    && (record === null || (isRecord(record) && tkIsOutput(record.output) && tkIsSteps(record.own_steps)
      && (record.codex_tokens === undefined || isRecord(record.codex_tokens)) && (record.codex === undefined || (isRecord(record.codex) && tkIsOutput(record.codex.output)))));
}

const tkIsRound = (round: unknown): boolean => isRecord(round) && typeof round.ended_at === 'string' && (round.cost_usd === null || typeof round.cost_usd === 'number')
  && typeof round.mode === 'string' && Object.hasOwn(TK_ROUND_MODES, round.mode) && typeof round.verdict === 'string' && Object.hasOwn(TK_ROUND_VERDICTS, round.verdict);
const tkIsDependency = (dep: unknown): boolean => isRecord(dep) && [dep.workspace, dep.ticket, dep.state].every((value) => typeof value === 'string');
const tkHasName = (image: unknown): boolean => isRecord(image) && typeof image.name === 'string';

// The saved version and all that the page cannot be drawn without. An answer that lacks any of it is a
// failed read: it replaces nothing and opens no editor.
function isTicketPage(data: unknown, key: string): data is TicketPage {
  if (!isRecord(data) || !isRecord(data.ticket) || !isRecord(data.task) || !isRecord(data.plan)) {
    return false;
  }
  const { ticket, task, plan } = data;
  return `${String(ticket.workspace)}/${String(ticket.ticket)}` === key && typeof ticket.title === 'string'
    && tkEvery(ticket.lands_after, tkIsDependency) && tkEvery(ticket.attachments, tkHasName)
    && typeof data.check_rounds === 'number' && typeof data.check_usd === 'number' && typeof data.check_usd_complete === 'boolean' && tkEvery(data.check_round_list, tkIsRound)
    && typeof task.text === 'string' && wfdIsDigest(task.sha256) && (task.jira_source === null || typeof task.jira_source === 'string')
    && [plan.starts_from, plan.size, plan.kind].every((value) => typeof value === 'string') && (plan.points === null || typeof plan.points === 'number') && tkEvery(plan.files, tkHasPath)
    && tkIsCheck(data.check) && tkEvery(data.history, isRecord);
}

// Keep the text and starting digest of unsaved edits, and of a text refused because the plan changed,
// unless the user reloads.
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
    tkHolds.delete(key);
    back();
    return;
  }
  const hold = tkHolds.get(key);
  if (failure !== null || !isTicketPage(data, key)) {
    state.tk.error = `The ticket could not be read (${failure ?? (response?.ok === true ? 'the answer is incomplete' : `HTTP ${response?.status}`)}).`;
    if (hold !== undefined && hold.phase !== 'saving') {
      Object.assign(hold, { phase: 'failed', error: state.tk.error });
    }
    renderTicket();
    return;
  }
  state.tk.error = null;
  state.tk.data = data;
  state.tk.check = data.check;
  tkPlannerSeen(key, tkPlannerSession(data.planner_session), answers);
  tkProtosSeen(key, data.prototypes);
  const s = tkState(key);
  if (hold?.phase === 'saving') {
    // This read can be older than the save on its way, whose refusal gives the same text back.
    renderTicket();
    return;
  }
  tkHolds.delete(key);
  if (reset || !(tkDirty(s) || s.conflict)) {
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
  // A view that the page cannot draw is a failed read: the last one stays.
  if (view !== null && tkIsCheck(view) && ui.screen === 'ticket' && ui.ticket === key && tkData() !== null) {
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
// A changed dependency or workflow file can make a check stale even if the Task text is the same.
function tkCheckState(row: TicketEntry, view: CheckView | null): { state: 'draft' | 'checking' | 'not_needed' | 'none' | 'failed' | 'ready' | 'not_ready'; toFix: number; at: string | null; stale: boolean } | null {
  if (view === null) {
    return null;
  }
  const record = view.check;
  const at = record?.ended_at ?? null;
  const base = { toFix: 0, at, stale: record !== null && view.stale };
  if (tkDraft(keyOf(row), row)) {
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

// The state of the plan in the Board's words. Without a run queue only a waiting planner and a draft have one.
function tkStateWord(key: string, row: TicketEntry): string | null {
  const queue = tkQueue(key);
  return tkPlannerWaits(row) ? 'Answer' : tkDraft(key, row) ? 'Draft'
    : queue.row !== null ? 'Waiting' : queue.on ? 'Not in the queue' : null;
}

function tkQueueButton(key: string, row: TicketEntry): HTMLElement | null {
  const queue = tkQueue(key);
  if (!queue.on || (queue.row === null && tkDraft(key, row))) {
    return null;
  }
  const node = queue.row !== null ? button('btn small', 'Remove from queue…', { tk: 'queue-remove' }) : button('btn small', 'Add to queue', { tk: 'queue-add' });
  node.setAttribute('title', queue.row !== null ? 'The factory no longer starts it by itself (asks first)'
    : 'The factory starts it by itself when a slot is free, what it lands after is merged or completed without a change and its plan check is ready');
  node.disabled = state.ticketConfirm !== null || state.setupPending.has(`queue:${key}`);
  return node;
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
  const draft = tkDraft(key, row);
  list.append(stage('Draft', draft && data === null ? '' : draft && !tkHasText(tkState(key).saved, row.ticket) ? 'no text yet'
    : `${edited !== '' ? `last edit ${edited}` : 'written'}${versions > 0 ? ` · ${counted(versions, 'version')}` : ''}`, draft ? 'current' : 'done'));
  const check = tkCheckState(row, view);
  const notes = {
    draft: 'once the plan is ready', checking: 'checking now…', not_needed: 'not needed', none: 'not checked yet',
    failed: 'failed: Check again', ready: 'ready', not_ready: check === null ? '' : `not ready: ${check.toFix} to fix`,
  };
  const checkNote = check === null ? 'Plan checks are off in sf serve.' : `${check.at !== null && check.state !== 'none' && check.state !== 'draft' ? `${day(check.at)} · ` : ''}${notes[check.state]}${check.stale ? ' · stale' : ''}`;
  const checked = stage('Checked', checkNote, check?.state === 'ready' ? 'done' : check?.state === 'not_ready' || check?.state === 'failed' ? 'stopped' : check?.state === 'checking' ? 'current' : '');
  // A draft has its next step in place of the Plan check card.
  if (check !== null && check.state !== 'draft') {
    const jump = button('step-jump', undefined, { tk: 'goto-check' });
    jump.setAttribute('title', 'Go to the Plan check');
    jump.append(...Array.from(checked.children));
    checked.replaceChildren(jump);
  }
  list.append(checked);
  const queue = tkQueue(key);
  const queuedAt = day(queue.row?.queue_queued_at ?? null);
  const waiting = stage('Waiting', !queue.on ? 'No run queue.' : queue.row === null ? 'not in the queue'
    : `${queuedAt !== '' ? `${queuedAt} · ` : ''}${ordinal(queue.row.queue_position)} of ${queue.total}`, queue.row !== null ? 'current' : '');
  const move = tkQueueButton(key, row);
  if (move !== null) {
    waiting.append(move);
  }
  list.append(waiting);
  const open = tkOutstanding(row);
  let jobNote: string | Node[];
  if (open.length > 0) {
    const nodes: Node[] = [document.createTextNode('starts after ')];
    open.forEach((dep, index) => nodes.push(...(index > 0 ? [document.createTextNode(', ')] : []), tkDepTarget(dep, row.workspace)));
    nodes.push(document.createTextNode(open.length === 1 ? ' lands' : ' land'));
    jobNote = nodes;
  } else {
    jobNote = row.job !== null ? `last run ${row.job}` : 'No run yet';
  }
  list.append(stage('Working', jobNote, ''));
  return list;
}

function tkMenu(key: string): HTMLElement {
  const wrap = el('div', 'job-more tk-more');
  const toggle = button('btn', 'Ticket ▾', { tk: 'menu' });
  toggle.setAttribute('aria-haspopup', 'menu');
  toggle.setAttribute('aria-expanded', String(state.tk.menu));
  const menu = el('div', 'ho-menu job-menu tk-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Ticket');
  menu.hidden = !state.tk.menu;
  const archive = button('ho-item', 'Archive…', { tk: 'archive' });
  archive.setAttribute('role', 'menuitem');
  archive.setAttribute('title', 'Move the plan to the archive (asks first)');
  archive.disabled = state.ticketConfirm !== null || state.setupPending.has(`ticket:${key}`);
  menu.append(archive);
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
  t1.append(title);
  const tools = el('div', 'tools');
  if (!tkDraft(key, row)) {
    const start = button('btn primary', 'Start now…', { tk: 'start' });
    start.disabled = state.setupPending.has(`ticket:${key}`) || state.startHolds.has(key) || state.ticketConfirm !== null;
    start.setAttribute('title', 'Starts a job now; asks first');
    tools.append(start);
  }
  const word = tkStateWord(key, row);
  if (word !== null) {
    tools.append(el('span', 'sentence tk-state', word));
  }
  tools.append(tkMenu(key));
  const t2 = el('div', 't2');
  const points = tkData()?.plan.points;
  if (typeof points === 'number') {
    t2.append(el('span', '', counted(points, 'point')));
  }
  t2.append(wsChip(row.workspace));
  const head = el('header', 'jhead tkhead');
  head.append(crumbs, t1, tools, tkStages(key, row, view), t2);
  return head;
}

// Reuse the textarea across redraws to keep its caret and scroll.
function tkTextarea(key: string, s: TicketEditor): HTMLTextAreaElement {
  let box = state.tk.textarea;
  if (box === null || box === undefined) {
    box = el('textarea', 'mdedit fld');
    box.id = 'tkText';
    box.setAttribute('aria-label', `The plan of ${key}, front matter included`);
    box.setAttribute('spellcheck', 'false');
    state.tk.textarea = box;
  }
  box.readOnly = tkHolds.has(key);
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
  save.setAttribute('title', 'Save the plan (Ctrl+S while editing)');
  bar.append(save);
  const row = tkRow();
  if (row !== null && tkDraft(key, row)) {
    return bar;
  }
  const approvedAt = tkData()?.plan_approved_at;
  if (typeof approvedAt === 'string' && !tkDirty(s) && s.sha256 === tkData()?.task.sha256) {
    bar.append(el('span', 'muted fs12 self-center', `Approved ${day(approvedAt)}`));
  }
  const approving = state.setupPending.has(`approve:${key}`);
  const approve = button('btn small', approving ? 'Approving…' : 'Approve plan', { tk: 'approve' });
  approve.disabled = tkData() === null || row === null || approving || tkHolds.has(key) || tkDirty(s) || s.conflict || s.approveConflict !== false;
  approve.setAttribute('title', tkDirty(s) ? 'Save or drop your changes first: only the saved plan is approved' : 'Approve this revision of the plan (recorded in the History)');
  bar.append(approve);
  // A proposal can belong to the editor's saved revision even when the last check is stale.
  const proposal = tkCheckView()?.points_proposal;
  if (typeof proposal?.points === 'number' && proposal.proposal_id !== null && proposal.sha256 === s.sha256) {
    bar.append(Object.assign(button('btn small', approving ? 'Approving…' : `Approve plan and ${proposal.points} points`, { tk: `approve:${proposal.proposal_id}` }), { disabled: approve.disabled }));
  }
  return bar;
}

function tkFileCard(key: string, s: TicketEditor): HTMLElement {
  const card = el('div', 'card2 tk-task');
  const h3 = el('h3');
  // The focus comes here when the action that had it is gone.
  const title = el('span', '', 'The plan');
  title.dataset.tk = 'plan-title';
  title.tabIndex = -1;
  h3.append(title);
  if (s.edited) {
    h3.append(el('span', 'edited', 'edited by you'));
  }
  card.append(h3, tkTabs(key, s), ...tkHoldNote(key));
  if (s.conflict) {
    const conflict = el('div', 'notline bad');
    conflict.append(el('span', 'err-text fs13', 'Not saved: the plan changed since this page read it (its planner or the factory wrote it). Reload it to edit the current version; your changes here are replaced, so copy them first to keep them. '),
      button('btn small', 'Reload', { tk: 'reload' }));
    card.append(conflict);
  } else if (s.refreshed !== null) {
    card.append(tkRefreshedNotice());
  } else if (s.approveConflict) {
    const conflict = el('div', 'notline bad');
    conflict.append(el('span', 'err-text fs13', `${s.approveConflict} `), button('btn small', 'Reload', { tk: 'reload' }));
    card.append(conflict);
  }
  card.append(s.tab === 'edit' ? tkTextarea(key, s) : md(tkPlanText(s.refreshed ?? s.text)));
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
// Match the reasons of revisionReason in src/queue-plan.ts and of waitsOf in src/plan-revision-wait.ts.
const TK_NEEDS_YOU = 'plan needs you: ';

// The rest of a queued plan's reason that begins with TK_NEEDS_YOU, or null for any other reason.
function tkNeedsYou(key: string): string | null {
  const reason = tkQueue(key).row?.queue_reason ?? '';
  return reason.startsWith(TK_NEEDS_YOU) ? reason.slice(TK_NEEDS_YOU.length) : null;
}

// Required approval gates manual and queued starts. No automatic check comes for a plan that needs a
// person. A stale check cannot make the queue ready.
function tkStartGuidance(key: string, check: NonNullable<ReturnType<typeof tkCheckState>>): string | null {
  const queuedRow = tkQueue(key).row;
  const queued = queuedRow !== null;
  if (queuedRow?.queue_reason === TK_APPROVAL_HOLD && check.state !== 'draft') {
    const checkToo = check.state === 'ready' || check.state === 'not_needed' ? '' : ' The queue also waits for a ready check of the current plan.';
    return `Its workspace requires your approval of the saved revision: approve it (Approve plan) before it can start, from the queue or with Start now.${checkToo}`;
  }
  if (check.state === 'draft' || check.state === 'checking') {
    return null;
  }
  const needs = tkNeedsYou(key);
  if (needs !== null) {
    return `The plan needs you: ${needs}${/[.!?…]$/.test(needs) ? '' : '.'} Change its text, or start it anyway with Start now. An answer to the coordinator's question alone does not move it.`;
  }
  if (check.state === 'not_needed') {
    return null;
  }
  if (check.stale) {
    return `This check is stale: the plan or its workflow changed. ${queued ? 'It starts on its own once a check of the current plan says ready.' : 'Check again checks the current plan.'} Start now starts it anyway.`;
  }
  if (check.state === 'ready') {
    return queued ? 'It starts on its own when a slot is free and what it lands after is merged or completed without a change.' : null;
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
    checking: ['tag', 'Checking…'], not_needed: ['tag', 'Not needed'], none: ['tag', 'Not checked'],
    failed: ['verdict stop', 'Failed'], ready: ['verdict clean', 'Ready'], not_ready: ['verdict fix', 'Not ready'],
  } as const;
  const phase = check === null || check.state === 'draft' ? 'none' : check.state;
  line.append(el('span', tags[phase][0], tags[phase][1]));
  if (view.stale && record !== null) {
    const stale = el('span', 'tag', 'stale');
    stale.setAttribute('title', 'This check read other inputs than the ones of now.');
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
    card.append(el('p', 'fs13', `Not needed: ${row.check?.check_reason ?? ''}. ${tkNeedsYou(key) === null ? 'It starts from the queue without a check; ' : ''}Check again runs one anyway.`));
  } else if (phase === 'none') {
    card.append(el('p', 'fs13', 'Not checked yet.'));
  } else if (phase === 'failed' && record !== null) {
    card.append(el('p', 'fs13', `The check failed: ${record.error ?? 'unknown error'}`));
  }
  if (view.stale && record !== null && phase !== 'checking') {
    card.append(el('p', 'fs13 err-text', 'This check is stale. Check again.'));
  }
  const guidance = check === null ? null : tkStartGuidance(key, check);
  const acts = el('div', 'tk-acts');
  if (guidance !== null) {
    acts.append(el('span', 'muted fs12', guidance));
  }
  const again = button('btn small', phase === 'checking' ? 'Checking…' : 'Check again', { tk: 'check' });
  again.disabled = phase === 'checking';
  again.setAttribute('title', 'A read-only session reads the plan and the code and says whether it is ready; it only advises');
  acts.append(again);
  card.append(acts);
  if (understood !== null) {
    card.append(tkFold('understood', 'What the check understood', el('div', 'prose para', understood.paraphrase)));
  }
  const both = record?.codex !== undefined;
  const toFix = findings.filter((item) => item.severity !== 'nit');
  const notes = findings.filter((item) => item.severity === 'nit');
  // Step lines describe the current plan. Label older findings when both are shown.
  const older = view.stale && view.step_lines !== undefined ? ' in the earlier check' : '';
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
  // Show the step findings of the current inputs first and label those of the earlier check.
  apart(view.stale ? view.own_steps : record?.own_steps, !view.stale && output !== null, 'step', '');
  if (view.stale) {
    apart(record?.own_steps, output !== null, 'before', ' in the earlier check');
  }
  card.append(...[view.points_proposal].filter((p) => p !== undefined).map((p) => el('p', 'fs13', `${view.stale ? 'The current check: ' : ''}${p.points === null ? `Split advised: ${p.reason}` : `Proposed points: ${p.points}. ${p.reason}`}`)));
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
    lands.append(el('span', 'fs13', 'No dependencies.'));
  }
  for (const dep of deps) {
    const line = el('div', 'dep');
    const open = depOpen(dep);
    line.append(el('span', open ? 'wait' : 'ok', open ? '◷' : '✓'), tkDepTarget(dep, row.workspace), el('span', 'muted', waitWord(dep.state)));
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
  const form = el('div', 'form2');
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
    if (tkDraft(key, row)) {
      form.append(tkDraftCard(key, row, s));
    } else if (view !== null) {
      side.append(tkCheckCard(key, row, view));
    }
    side.append(typeof data.task.jira_source === 'string' ? tkSourceCard(key, data.task.jira_source, s) : tkConversation(row), tkImagesCard(key, row), tkDetails(key, row, data, view));
    grid.append(tkFileCard(key, s), side);
  }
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
  } else if (action === 'ready') {
    void tkSayReady(key, row);
  } else if (action === 'read-again') {
    tkReadAgain(key);
  } else if (action === 'write') {
    tkTab('edit');
  } else if (action === 'check') {
    if (!row.draft && !tkChecking(key, tkCheckView())) {
      void checkTicket(row);
    }
  } else if (action === 'start') {
    // Manual starts can bypass the queue and open dependencies. Warn in the confirmation.
    const fresh = ticketByKey(key);
    if (!row.draft && state.ticketConfirm === null) {
      openTicketConfirm('start', row, fresh === null ? '' : startNowText(fresh), true);
    }
  } else if (action === 'queue-add') {
    tkQueueAdd(key, row);
  } else if (action === 'queue-remove') {
    if (tkQueue(key).row !== null && state.ticketConfirm === null) {
      openTicketConfirm('queue-remove', row, '', true);
    } else {
      renderTicket();
    }
  } else if (action === 'archive') {
    if (state.ticketConfirm === null) {
      openTicketConfirm('archive', row, '', true);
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
    openTicketConfirm('planner-stop', row, '', true);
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

// Compare against the starting digest so a concurrent write cannot be overwritten. Return null for a
// confirmed save, which names the saved version, otherwise what to say. The save sets the version.
async function tkSendText(key: string, s: TicketEditor, text: string): Promise<Outcome | null> {
  try {
    const sha256 = fieldOf(await post(`api/tickets/${jobPath(key)}/task`, { content: text, sha256: s.sha256 }), 'sha256');
    if (!wfdIsDigest(sha256)) {
      throw new Error('the reply names no saved version');
    }
    Object.assign(s, { saved: text, sha256, conflict: false });
    return null;
  } catch (error) {
    if (error instanceof ActionError && error.code === 'task_changed') {
      s.conflict = true;
      return { level: 'error', text: 'Not saved: the plan changed since this page read it. Reload it to edit the current version.' };
    }
    return { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}`
      : `The save failed (${errorMessage(error)}); it may have been written. Reload the page to see the plan as it is.` };
  }
}

// Only the submitted text counts as saved because the editor can change during the request.
async function tkSave(key: string): Promise<void> {
  const s = tkState(key);
  const id = `save:${key}`;
  if (!tkDirty(s) || state.setupPending.has(id) || s.refreshed !== null) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  const refused = await tkSendText(key, s, s.text);
  if (refused === null) {
    s.edited = true;
  }
  const view = tkCheckView();
  const checked = view !== null && view.check !== null && tkRow()?.draft !== true;
  state.setupPending.delete(id);
  toast(refused ?? { level: 'ok', text: `Saved the plan of ${key}.${checked ? ' The last plan check is of the version before: check it again.' : ''}` });
  renderTicket();
  if (refused === null && ui.screen === 'ticket' && ui.ticket === key) {
    void loadTicket(key, false);
  }
}

const TK_NOT_APPROVED = 'Not approved: the plan changed since this page read it. Reload it, read it, then approve it again.';
const TK_NOT_APPROVED_POINTS = 'Not approved: the plan or its points estimate changed since this page read them. Reload, read them, then approve again.';

// The server writes accepted points first so the approval names the resulting revision.
// If the approval receipt fails, the points are already saved.
async function tkApprove(key: string, proposalId?: string): Promise<void> {
  const s = tkState(key);
  const id = `approve:${key}`;
  if (tkData() === null || tkHolds.has(key) || tkDirty(s) || s.conflict || s.approveConflict || state.setupPending.has(id)) {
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
