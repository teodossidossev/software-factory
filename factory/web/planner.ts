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

// The draft of a plan

// Match DRAFT_MARKER, OLD_DRAFT_MARKER and DRAFT_NOTE in src/task-file.ts, and splitAdvice and the
// estimate comment in src/jira-plan.ts.
const TK_OLD_MARK = '## Status: draft';
const TK_MARKS: readonly string[] = ['## Status: waiting for the Context owner', TK_OLD_MARK];
const TK_DRAFT_NOTE = 'Created from the dashboard. The Context owner writes the Task here with write_task after discussing the ticket with the User; the User starts the job on the dashboard.';
const TK_SPLIT_ADVICE = /^Split this ticket because its Jira estimate of \S+ points exceeds \d+\.$/;
const TK_ESTIMATE = /^# Jira estimate \S+: [\d.]+(?:[eE][+-]?\d+)?$/;
const tkFrameHeading = (ticket: string): string => `# ${ticket}:`;
const TK_CHAT_PATH = /^\/(?:g\/[^/]+\/)?c\/[^/]+\/?$/;

const tkIsMark = (line: string): boolean => TK_MARKS.includes(line.trim());

// Keep every other byte, so the lines keep their CRLF or LF ends.
const tkWithoutMarks = (text: string): string => text.split(/(?<=\n)/).filter((line) => !tkIsMark(line)).join('');

// The text under the front matter without the draft marks and the instructions of the generated frame.
// The server takes a mark for a mark inside a code block too. Any other line of a code block stays.
function tkPlanText(text: string): string {
  let fenced = false;
  return fmParse(text).body.split(/\r?\n/).filter((line) => {
    if (tkIsMark(line)) {
      return false;
    }
    fenced = line.startsWith('```') ? !fenced : fenced;
    const plain = line.trim();
    return fenced || !(plain === TK_DRAFT_NOTE || TK_SPLIT_ADVICE.test(plain) || TK_ESTIMATE.test(plain));
  }).join('\n');
}

// The generated heading alone is no text of the plan.
function tkHasText(text: string, ticket: string): boolean {
  const lines = tkPlanText(text).split('\n').filter((line) => line.trim() !== '');
  return lines.length > (lines[0]?.startsWith(tkFrameHeading(ticket)) === true ? 1 : 0);
}

// From the press on "It is ready" until the page has read the saved plan, nobody types in the editor,
// because the save can change the text under it. The entry outlives a visit of the page.
interface TkHold { phase: 'saving' | 'reading' | 'failed'; error: string }
const tkHolds = new Map<string, TkHold>();
const tkVisits = { count: 0 };

// The row of the ticket can lose its draft before the reply to the save arrives.
const tkDraft = (key: string, row: TicketEntry): boolean => row.draft || tkHolds.get(key)?.phase === 'saving';

function tkChatGptHref(row: TicketEntry): string | null {
  const href = planningChatHref(row.planning_chat);
  if (href === null || !URL.canParse(href)) {
    return null;
  }
  const url = new URL(href);
  return url.origin === 'https://chatgpt.com' && url.username === '' && url.password === '' && TK_CHAT_PATH.test(url.pathname) ? url.href : null;
}

// Only the rows of the list of tickets say it.
const tkPlannerWaits = (row: TicketEntry): boolean => 'planner_waiting_since' in row && typeof row.planner_waiting_since === 'string';

const tkOffersPlanning = (key: string, row: TicketEntry, s: TicketEditor): boolean =>
  tkDraft(key, row) && !tkPlannerWaits(row) && !tkHasText(s.saved, row.ticket);

// Why the ready action is absent: null when it can be pressed, otherwise what has to end first.
function tkReadyWaits(key: string, s: TicketEditor): string | null {
  if (tkDirty(s)) {
    return 'Save or undo your changes first.';
  }
  if (state.tk.uploading > 0) {
    return 'Wait until the screenshots are attached.';
  }
  if (s.conflict) {
    return 'Reload the plan first.';
  }
  const unread = tkHolds.has(key) || ['save', 'refresh'].some((what) => state.setupPending.has(`${what}:${key}`));
  // A text without a mark is no draft. The list of tickets has yet to say so.
  return unread || tkWithoutMarks(s.saved) === s.saved ? 'Wait until the page has read the saved plan.' : null;
}

function tkDraftCard(key: string, row: TicketEntry, s: TicketEditor): HTMLElement {
  const saving = tkHolds.get(key)?.phase === 'saving';
  const acts = el('div', 'tk-next-acts');
  const said = el('div', 'tk-next-text');
  const say = (title: string, text: string | null): void => {
    said.append(el('b', '', title), ...(text === null ? [] : [el('span', 'fs13', text)]));
  };
  const goOn = (): void => {
    const href = tkChatGptHref(row);
    if (href !== null) {
      acts.append(tabLink('btn linkbtn', 'Go on in ChatGPT ↗', href));
    }
  };
  const session = tkPlanner.key === key ? tkPlanner.session : null;
  if (!saving && tkPlannerWaits(row)) {
    const href = tkPlannerHref(session);
    say('The planner asks you something.', href !== null ? null
      : session === null ? 'Find its session in the Claude app or on claude.ai/code.' : `Find its session under the name "${session.name}" in the Claude app or on claude.ai/code.`);
    if (href !== null) {
      acts.append(tabLink('btn primary linkbtn', 'Answer ↗', href));
    }
  } else if (tkOffersPlanning(key, row, s)) {
    say('The plan has no text yet.', null);
    // The text of a plan from Jira comes with its Refresh and has no planner.
    acts.append(...(typeof tkData()?.task.jira_source === 'string' ? [] : [tkPlanButton(key, row)]), button('btn', 'Write it here', { tk: 'write' }));
  } else if (s.saved.split('\n').some((line) => line.trim() === TK_OLD_MARK)) {
    // This mark can protect screenshots that are not attached or not linked yet.
    say('The plan has text and is still a draft.', 'Add any missing screenshots. In Edit, link the screenshots, remove the draft mark and save.');
    acts.append(button('btn primary', 'Edit', { tk: 'write' }));
    goOn();
  } else if (tkData()?.ticket.check === undefined) {
    say('The plan has text and is still a draft.', 'Plan checks are unavailable. To finish the draft, remove its draft mark in Edit and save.');
    acts.append(button('btn primary', 'Edit', { tk: 'write' }));
    goOn();
  } else {
    say('The plan has text and is still a draft.', 'Say that it is ready, and the factory checks it against the code.');
    const waits = saving ? null : tkReadyWaits(key, s);
    if (waits === null) {
      // A disabled button would lose the focus, which moves on when the save is answered.
      const ready = button('btn primary', saving ? 'Saving…' : 'It is ready: check it', { tk: 'ready' });
      ready.setAttribute('aria-disabled', String(saving));
      acts.append(ready);
    } else {
      acts.append(el('span', 'muted fs12', waits));
    }
    goOn();
  }
  const card = el('section', 'card2 tk-next');
  card.setAttribute('aria-label', 'Next step');
  card.append(said, acts);
  return card;
}

// Typing changes only the card, so the textarea keeps its caret and its undo history.
function tkDraftTyped(key: string): void {
  const row = tkRow();
  const card = byId('ticket').querySelector('.tk-next');
  if (row !== null && card !== null) {
    card.replaceWith(tkDraftCard(key, row, tkState(key)));
  }
}

function tkHoldNote(key: string): HTMLElement[] {
  const hold = tkHolds.get(key);
  if (hold === undefined || hold.phase === 'saving') {
    return [];
  }
  if (hold.phase === 'reading') {
    return [el('span', 'muted fs12', 'Reading the saved plan…')];
  }
  const line = el('div', 'notline bad');
  line.append(el('span', 'err-text fs13', `The plan is saved, but the page could not read it back. ${hold.error} You can edit it again once it is read. `), button('btn small', 'Retry', { tk: 'read-again' }));
  return [line];
}

const tkFocus = (action: string): void => byId('ticket').querySelector<HTMLElement>(`[data-tk="${action}"]`)?.focus();
const tkFocused = (action: string): boolean => {
  const active = document.activeElement;
  return active !== null && active !== undefined && hasDataset(active) && active.dataset.tk === action;
};

function tkReadAgain(key: string): void {
  const hold = tkHolds.get(key);
  if (hold?.phase !== 'failed') {
    return;
  }
  const focused = tkFocused('read-again');
  hold.phase = 'reading';
  renderTicket();
  if (focused) {
    tkFocus('plan-title');
  }
  void loadTicket(key, false);
}

// Take the draft mark out of the text that the page read, save it, then ask for the check.
// The confirmed save, the check and the read stand on their own: none of them is sent twice.
async function tkSayReady(key: string, row: TicketEntry): Promise<void> {
  const s = tkState(key);
  if (tkReadyWaits(key, s) !== null) {
    return;
  }
  const text = tkWithoutMarks(s.saved);
  const visit = tkVisits.count;
  const id = `save:${key}`;
  tkHolds.set(key, { phase: 'saving', error: '' });
  state.setupPending.add(id);
  renderTicket();
  const refused = await tkSendText(key, s, text);
  const focused = tkVisits.count === visit && tkPlannerShows(key) && tkFocused('ready');
  state.setupPending.delete(id);
  if (refused !== null) {
    tkHolds.delete(key);
    toast(refused);
    renderTicket();
    if (focused && s.conflict) {
      tkFocus('reload');
    }
    return;
  }
  s.text = text;
  tkHolds.set(key, { phase: 'reading', error: '' });
  // The saved text has no draft mark, so the plan is no draft before the next list of tickets says so.
  for (const entry of [ticketByKey(key), tkData()?.ticket]) {
    if (entry !== null && entry !== undefined && keyOf(entry) === key) {
      entry.draft = false;
    }
  }
  renderTicket();
  if (focused) {
    tkFocus('plan-title');
  }
  if (tkPlannerShows(key)) {
    void loadTicket(key, false);
  }
  await checkTicket(row, true);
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
  if (!tkOffersPlanning(key, row, tkState(key))) {
    acts.append(tkPlanButton(key, row));
  }
  const href = tkConversationHref(key, row);
  if (href !== null) {
    acts.append(tabLink('btn small linkbtn', 'Open the conversation ↗', href));
  }
  const automatic = tkData()?.check_automatic === true;
  const content: HTMLElement[] = [owners, ...(acts.children.length > 0 ? [acts] : []),
    el('p', 'muted fs12', `The planner's new version replaces this plan. ${automatic ? 'The factory checks it automatically when a check is due.' : 'Use Check again to check it.'}`),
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
