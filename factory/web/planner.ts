// planner.js, shows planner sessions on tickets and jobs. Ticket and job polling keep separate state.
'use strict';

// Poll for the session link and end because neither arrives on the dashboard's event stream.
// The waiting hook records the link on disk.
const TK_PLANNER_POLL_MS = 10000;
const TK_PLANNER_LINK = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,128}$/;

// Count Start and End replies per ticket so older reads cannot restore stale sessions.
const tkPlanner: { key: string | null; session: PlannerSessionView | null; ended: boolean; timer: ReturnType<typeof setTimeout> | null; answers: Map<string, number> } = {
  key: null, session: null, ended: false, timer: null, answers: new Map(),
};

// The pattern of file names in src/prototypes.ts. Check a name against it before using it in a link.
const TK_PROTO_NAME = /^[a-z0-9][a-z0-9-]{0,58}\.html$/;

const tkProtos: { key: string | null; list: PrototypeEntry[] } = { key: null, list: [] };

function tkProtoList(value: unknown): PrototypeEntry[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => (isRecord(entry) && typeof entry.name === 'string' && TK_PROTO_NAME.test(entry.name) && typeof entry.modified === 'string' ? [{ name: entry.name, modified: entry.modified }] : []))
    : [];
}

function tkProtosSeen(key: string, value: unknown): void {
  tkProtos.key = key;
  tkProtos.list = tkProtoList(value);
}

// Use the root path with the dashboard cookie to keep the access token out of prototype links.
function tkProtoHref(key: string, name: string): string {
  return `/prototypes/${jobPath(key)}/${name}`;
}

function tkProtoLines(key: string): HTMLElement[] {
  const list = tkProtos.key === key ? tkProtos.list : [];
  if (list.length === 0) {
    return [];
  }
  const items = el('ul', 'hist');
  items.append(...list.map((entry) => {
    const item = el('li');
    const when = el('span', 't', day(entry.modified));
    when.setAttribute('title', entry.modified);
    item.append(when, tabLink('', `${entry.name} ↗`, tkProtoHref(key, entry.name)));
    return item;
  }));
  return [el('div', 'fs13', 'Prototypes the planner made, newest first:'), items];
}

function tkPlannerAnswers(key: string): number {
  return tkPlanner.answers.get(key) ?? 0;
}

// A null result_of means the session started without a message about a job iteration.
function tkPlannerSession(value: unknown): PlannerSessionView | null {
  if (!isRecord(value)) {
    return null;
  }
  const { name, started_at: startedAt, link, result_of: resultOf } = value;
  return typeof name === 'string' && typeof startedAt === 'string' && (link === null || typeof link === 'string')
    ? { name, started_at: startedAt, link, result_of: Number.isInteger(resultOf) && typeof resultOf === 'number' && resultOf >= 0 ? resultOf : null }
    : null;
}

function tkPlannerHref(session: PlannerSessionView | null): string | null {
  return session !== null && session.link !== null && TK_PLANNER_LINK.test(session.link) ? session.link : null;
}

function tkPlannerShows(key: string): boolean {
  return ui.screen === 'ticket' && ui.ticket === key;
}

// Count replies even after navigation so a later visit can discard an older read.
function tkPlannerAnswered(key: string, session: PlannerSessionView | null): void {
  tkPlanner.answers.set(key, tkPlannerAnswers(key) + 1);
  if (tkPlannerShows(key)) {
    tkPlannerSeen(key, session);
  }
}

// For a read, pass the reply count from when it started. Start and End replies omit it.
function tkPlannerSeen(key: string, session: PlannerSessionView | null, answers?: number): void {
  if (answers !== undefined && answers !== tkPlannerAnswers(key)) {
    return;
  }
  if (tkPlanner.key !== key) {
    tkPlanner.key = key;
    tkPlanner.session = null;
    tkPlanner.ended = false;
  }
  tkPlanner.ended = session === null && (tkPlanner.ended || tkPlanner.session !== null);
  tkPlanner.session = session;
  clearTimeout(tkPlanner.timer ?? undefined);
  tkPlanner.timer = session === null ? null : setTimeout(() => void tkPlannerRead(key), TK_PLANNER_POLL_MS);
}

// While the tab is hidden, keep the timer without fetching.
// A Start or End reply supersedes the session in an older read, which can still update prototypes.
async function tkPlannerRead(key: string): Promise<void> {
  tkPlanner.timer = null;
  if (!tkPlannerShows(key) || tkPlanner.key !== key) {
    return;
  }
  const answers = tkPlannerAnswers(key);
  let session = tkPlanner.session;
  // Null means no successful read. A response without prototypes clears the list.
  let prototypes: { value: unknown } | null = null;
  if (document.visibilityState !== 'hidden') {
    try {
      const answer = await getJson(`api/tickets/${jobPath(key)}/planner`);
      session = tkPlannerSession(fieldOf(answer, 'session'));
      prototypes = { value: fieldOf(answer, 'prototypes') };
    } catch { // A fetch or JSON error leaves the session and prototypes as shown.
    }
  }
  if (tkPlannerShows(key)) {
    if (prototypes !== null) {
      tkProtosSeen(key, prototypes.value);
    }
    tkPlannerSeen(key, session, answers);
    renderTicket();
  }
}

function tkPlannerLines(key: string, row: TicketEntry): HTMLElement[] {
  const session = tkPlanner.key === key ? tkPlanner.session : null;
  const starting = state.setupPending.has(`planner:${key}`);
  if (row.owner !== 'claude_code' && session === null && !starting) {
    return [];
  }
  const line = el('p', 'fs13');
  line.setAttribute('role', 'status');
  if (starting) {
    line.textContent = `Starting the planner in the planning copy of ${row.workspace}…`;
    return [line];
  }
  if (session === null) {
    line.textContent = tkPlanner.key === key && tkPlanner.ended ? 'The planner session ended.' : 'No planner session runs.';
    return [line];
  }
  const href = tkPlannerHref(session);
  line.textContent = `Planner session "${session.name}" runs since ${day(session.started_at)}.${href === null ? ' Its link shows here once it first waits for you; until then find it under that name in the Claude app or on claude.ai/code.' : ''}`;
  const acts = el('div', 'planner-acts');
  const stopping = state.setupPending.has(`planner-stop:${key}`);
  const end = button('btn small', stopping ? 'Ending…' : 'End', { tk: 'planner-stop' });
  end.disabled = stopping;
  end.setAttribute('title', 'End this Claude Code session (asks first)');
  acts.append(end);
  return [line, acts];
}

// Prefer the live session link. A ChatGPT prefill would start a new conversation.
function tkConversationHref(key: string, row: TicketEntry): string | null {
  const session = tkPlannerHref(tkPlanner.key === key ? tkPlanner.session : null);
  if (session !== null) {
    return session;
  }
  const chat = planningChatHref(row.planning_chat);
  return chat !== null && !chat.startsWith(CHATGPT_PREFILL_URL) ? chat : null;
}

function tkPlanButton(key: string, row: TicketEntry): HTMLElement {
  const url = tkConversationUrl(row);
  if (row.owner !== 'claude_code' && url !== null) {
    const link = tabLink('btn primary small linkbtn', 'Plan ↗', url);
    link.setAttribute('title', 'Opens a new ChatGPT conversation with the first message');
    return link;
  }
  const starting = state.setupPending.has(`planner:${key}`);
  const plan = button('btn primary small', starting ? 'Starting…' : 'Plan', { tk: 'plan' });
  plan.disabled = starting;
  plan.setAttribute('title', row.owner === 'claude_code'
    ? `Starts Claude Code with Remote Control in the planning copy of ${row.workspace}, with /planning-tasks workspace ${row.workspace}, ticket ${row.ticket}; a running session is reused`
    : 'The first message is too long for a link: copies it, to paste into a new ChatGPT conversation of this project');
  return plan;
}

function tkPlannerStart(key: string): Promise<void> {
  return tkPost(`planner:${key}`, `api/tickets/${jobPath(key)}/planner`, {}, (result) => {
    tkPlannerAnswered(key, tkPlannerSession(fieldOf(result, 'session')));
    return fieldOf(result, 'started') === false ? `The planner of ${key} runs already.` : `The planner of ${key} started.`;
  }, 'Starting the planner failed');
}

function tkPlannerStop(key: string): Promise<void> {
  return tkPost(`planner-stop:${key}`, `api/tickets/${jobPath(key)}/planner/stop`, {}, (result) => {
    tkPlannerAnswered(key, null);
    return tkPlannerSession(fieldOf(result, 'stopped')) === null ? `No planner of ${key} was running.` : `Ended the planner of ${key}.`;
  }, 'Ending the planner failed');
}

// Discussing a job result

const jobPlanner: { key: string | null; iteration: number | null; session: PlannerSessionView | null; reading: boolean; timer: ReturnType<typeof setTimeout> | null; answers: Map<string, number>; visits: number } = {
  key: null, iteration: null, session: null, reading: false, timer: null, answers: new Map(), visits: 0,
};

// Discuss is available while the job waits for the user or for its merge.
function jobPlannerShows(key: string): boolean {
  if (ui.job !== key || !['stream', 'changes', 'mr'].includes(ui.screen)) {
    return false;
  }
  const planner = shownJob()?.planner;
  return planner?.owner === 'claude_code' && planner.discuss !== null;
}

// Read immediately on an iteration change. Ordinary redraws reuse the pending read or timer.
function jobPlannerWatch(job: JobRow): void {
  const key = keyOf(job);
  if (jobPlanner.key !== key) {
    clearTimeout(jobPlanner.timer ?? undefined);
    Object.assign(jobPlanner, { key, iteration: job.iteration, session: null, reading: false, timer: null });
  } else if (jobPlanner.iteration !== job.iteration) {
    clearTimeout(jobPlanner.timer ?? undefined);
    Object.assign(jobPlanner, { iteration: job.iteration, timer: null });
  } else if (jobPlanner.timer !== null || jobPlanner.reading) {
    return;
  }
  void jobPlannerRead(key);
}

// Invalidate in-flight reads even when the user leaves and reopens the same job.
function jobPlannerLeave(): void {
  clearTimeout(jobPlanner.timer ?? undefined);
  Object.assign(jobPlanner, { timer: null, reading: false, visits: jobPlanner.visits + 1 });
}

function jobPlannerArm(key: string): void {
  clearTimeout(jobPlanner.timer ?? undefined);
  jobPlanner.timer = setTimeout(() => void jobPlannerRead(key), TK_PLANNER_POLL_MS);
}

// A read from a previous visit changes nothing, including the timer.
// Keep the Discuss session if its reply arrived after the poll was sent.
async function jobPlannerRead(key: string): Promise<void> {
  jobPlanner.timer = null;
  if (jobPlanner.key !== key || !jobPlannerShows(key)) {
    return;
  }
  if (document.visibilityState === 'hidden') {
    jobPlannerArm(key);
    return;
  }
  jobPlanner.reading = true;
  const answers = jobPlanner.answers.get(key) ?? 0;
  const visits = jobPlanner.visits;
  let read: { session: PlannerSessionView | null } | null = null;
  try {
    read = { session: tkPlannerSession(fieldOf(await getJson(`api/tickets/${jobPath(key)}/planner`), 'session')) };
  } catch { // A fetch or JSON error leaves the session as shown.
  }
  if (jobPlanner.key !== key || jobPlanner.visits !== visits || !jobPlannerShows(key)) {
    return;
  }
  jobPlanner.reading = false;
  if (read !== null && answers === (jobPlanner.answers.get(key) ?? 0)) {
    jobPlanner.session = read.session;
  }
  jobPlannerArm(key);
  renderComposer();
}

async function jobPlannerDiscuss(key: string): Promise<void> {
  const id = `discuss:${key}`;
  if (state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  renderComposer();
  let outcome: Outcome;
  try {
    const result = await post(`api/tickets/${jobPath(key)}/planner/discuss`, {});
    const session = tkPlannerSession(fieldOf(result, 'session'));
    jobPlanner.answers.set(key, (jobPlanner.answers.get(key) ?? 0) + 1);
    if (jobPlanner.key === key && jobPlannerShows(key)) {
      jobPlanner.session = session;
      jobPlannerArm(key);
    }
    const text = fieldOf(result, 'started') !== false
      ? `The planner of ${key} started with the message about the result: it reads the job and sums it up. Its link shows here once it first waits for you.`
      : tkPlannerHref(session) !== null ? `The planner of ${key} runs already: Discuss the result opens it.` : `The planner of ${key} runs already; its link shows here once it first waits for you.`;
    outcome = { level: 'ok', text };
  } catch (error) {
    outcome = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `Starting the planner failed (${errorMessage(error)}); it may have started.` };
  }
  state.setupPending.delete(id);
  toast(outcome);
  renderComposer();
}

// A session started for this iteration already has the result message.
function jobPlannerControls(job: JobRow, inMenu: boolean): HTMLElement[] {
  const key = keyOf(job);
  const session = jobPlanner.key === key ? jobPlanner.session : null;
  if (session === null) {
    const posting = state.setupPending.has(`discuss:${key}`);
    const start = button(inMenu ? 'ho-item' : 'btn small', posting ? 'Starting the planner…' : 'Discuss the result', { act: 'planner-discuss' });
    start.id = 'planner-discuss-button';
    start.disabled = posting;
    start.setAttribute('title', `Starts the planner in the planning copy of ${job.workspace} with the message about the result`);
    return [start];
  }
  const fresh = session.result_of === job.iteration;
  const href = tkPlannerHref(session);
  if (href !== null) {
    const link = tabLink(inMenu ? 'ho-item' : 'fs13', 'Discuss the result ↗', href);
    link.id = 'planner-discuss-link';
    const message = job.planner.discuss?.message;
    if (!fresh && typeof message === 'string') {
      // Copy inside the click to keep the browser's user activation for clipboard access.
      link.addEventListener('click', () => copyValue(message, byIdAs('planner-copy-text', 'textarea'), (text) => toast({ level: 'info', text: `${text} The message for the planner: paste it into the session.` })));
    }
    link.setAttribute('title', fresh ? 'Opens the planner session, which got the message about this result' : 'Opens the planner session; the message about the result is copied, to paste there');
    return [link];
  }
  const text = `Planner session "${session.name}" runs; its link shows here once it first waits for you, or find it under that name in the Claude app or on claude.ai/code.`;
  const copy = fresh ? [] : [button(inMenu ? 'ho-item' : 'btn small', 'Copy the message for the planner', { act: 'planner-copy' })];
  if (inMenu) {
    const item = button('ho-item', 'Discuss the result');
    item.disabled = true;
    item.append(el('span', 'muted', text));
    return [item, ...copy];
  }
  const line = el('p', 'fs13', text);
  line.setAttribute('role', 'status');
  return [line, ...copy];
}

function tkConversation(row: TicketEntry): HTMLElement {
  const key = keyOf(row);
  const url = tkConversationUrl(row);
  const message = typeof row.conversation?.message === 'string' ? row.conversation.message : '';
  const choice = (owner: TicketEntry['owner'], label: string): HTMLButtonElement => {
    const node = button(row.owner === owner ? 'btn small on' : 'btn small', label, { tk: `owner-${owner}` });
    node.disabled = row.owner === owner || state.setupPending.has(`owner:${keyOf(row)}`);
    node.setAttribute('aria-pressed', String(row.owner === owner));
    return node;
  };
  const owners = el('div', 'tk-owner');
  owners.append(el('span', 'muted fs12', 'Plan with:'), choice('chatgpt', 'ChatGPT'), el('span', 'muted', '·'), choice('claude_code', 'Claude Code'));
  const acts = el('div', 'planner-acts');
  acts.append(tkPlanButton(key, row));
  const href = tkConversationHref(key, row);
  if (href !== null) {
    acts.append(tabLink('btn small linkbtn', 'Open the conversation ↗', href));
  }
  const automatic = tkData()?.check_automatic === true;
  const content: HTMLElement[] = [owners, acts,
    el('p', 'muted fs12', `The planner's new version replaces this Task. ${automatic ? 'The factory checks it automatically when a check is due.' : 'Use Check again to check it.'}`),
    ...tkPlannerLines(key, row), ...tkProtoLines(key)];
  if (row.owner !== 'claude_code' && url === null) {
    content.push(el('span', 'fs13', 'The first message is too long for a link: Plan copies it; paste it into a new ChatGPT conversation of this project.'));
  }
  const head = el('div', 'cmhead');
  const status = el('span', 'muted fs12', state.tk.copied ?? '');
  status.setAttribute('role', 'status');
  head.append(button('btn small', 'Copy', { tk: 'copy' }), status);
  const fallback = Object.assign(el('textarea', 'copy-fallback'), { id: 'tk-copy-text', readOnly: true, hidden: true });
  fallback.setAttribute('aria-label', 'The first message');
  const folded: HTMLElement[] = [head, el('pre', 'cm', message), fallback];
  if (row.owner === 'claude_code') {
    folded.push(el('span', 'fs12 muted', 'Or paste it into a Claude Code session that has the software-factory MCP server (see the planning guide).'));
  }
  folded.push(chatLinkField('tk', key, typeof row.planning_chat === 'string' ? row.planning_chat : null, (what) => ({ tk: `chat-${what}` })));
  // Keep the fallback textarea mounted even when folded so Copy can find it.
  content.push(tkFold('message', 'First message', ...folded));
  return tkCard('Planning', null, ...content);
}
