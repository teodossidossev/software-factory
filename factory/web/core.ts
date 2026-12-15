// core.js, the first of the dashboard's scripts (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/core.ts into dist/web/: the constants, the state, the small DOM, format and HTTP
// helpers. Each of the dashboard's scripts is a classic script, loaded in order with defer, and
// shares the page's globals with the others. This file has no import or export on purpose: the
// compiler keeps it a script, so its top-level names stay the page's globals.

// Software Factory dashboard v3, the port of docs/design/dashboard-v3/prototype.html:
// the top bar (header.js: what waits for the user, the pages, the workspace filter, the factory
// pill with the health checks, the run limit and the reset rule, and New ticket), the board's
// five columns Queue, Implementing, Reviewing, Your turn and Done, whose cards say who acts now, why
// a job stopped (one table, STOPS) and carry one primary action only where the user acts, and the
// full pages a card opens: a job's page at #<ws>/<ticket> (/changes, /mr) and a planned ticket's
// page at #<ws>/<ticket>/ticket (the Task file to preview, edit and save, the plan in plain
// words, its check, the conversation and the history, read from api/tickets/<ws>/<ticket>/page). The
// job's page: its
// header with the screen switch, and the Stream, one chronological list of the job's entries
// (read page by page from api/jobs/<ws>/<ticket>/stream, then live from the stream's entries
// events), with its stop block and the composer pinned at the bottom; the Changes screen:
// the file tree and the side-by-side or unified diff of an iteration's files, read from
// api/jobs/<ws>/<ticket>/changes and /file; the Merge request screen: the branch, the base,
// the MR title and text to edit, preview, save (api/jobs/<ws>/<ticket>/mr-view, mr-save and
// mr-reset) and push. The board's messages go to the toast. The job's actions (approve, abort, say, Retry review, Accept and prepare MR, Skip,
// settle, Pause, Resume, Restart, archive and the merge request on the Git host) go as POSTs
// to api/jobs/<ws>/<ticket>/<action>, each one a deliberate click, confirmed inline where it pushes,
// ends, overrides or merges, never retried or replayed by the page. A Queue card starts its job
// (POST api/tickets/<ws>/<ticket>/start, confirmed, never retried; its confirmation says when the
// Task is not checked, the check is stale or not ready) and runs the Task check (Check, POST
// api/tickets/<ws>/<ticket>/check; it only advises). Every value goes in through textContent; the
// hrefs are the server's ChatGPT URL, checked against its fixed prefix, and a merge request's https
// URL from the Git host.
'use strict';

const RECONNECT_MS = 3000;
const READ_TIMEOUT_MS = 10000;
// The payloads the Home and the Board are drawn from: the jobs (with the landings), the workspaces
// and the tickets; and what Home's title and the Board's hint say while one is missing, or after a
// build or a read of one failed (the stream's dashboard-load-error, a lost stream with data still
// missing, a failed first read of api/jobs) until it arrives.
type LoadKind = 'jobs' | 'workspaces' | 'tickets';
const LOADING_TEXT = 'Loading…';
const LOAD_FAILED_TEXT = 'Could not load the factory’s data. Trying again…';
const TERMINAL_STATES: readonly JobState[] = ['pushed', 'aborted', 'failed'];
// The rule at a usage limit's reset, as the Rules menu names them.
const ON_LIMIT_RULES: readonly OnLimitRule[] = ['resume-then-queue', 'resume-only', 'wait'];
// The labels and pending texts are looked up by the action names the server's payloads carry, so a
// name without an entry reads as undefined.
const ACTION_LABELS: Readonly<Record<string, string>> = {
  approve: 'Approve', abort: 'Abort', say: 'Send', quickfix: 'Quick fix', review: 'Retry review', retry: 'Retry', accept: 'Accept and prepare MR', settle: 'Settle', archive: 'Archive',
  'mr-create': 'Create merge request', 'mr-merge': 'Merge', 'mr-status': 'Refresh MR status', pause: 'Pause', resume: 'Resume', restart: 'Restart',
  handover: 'Hand over to my checkout', takeback: 'Take it back', 'handed-done': 'I opened the MR myself',
  'merged-archive': 'Merged — archive', 'screenshots-confirm': 'Confirm screenshots',
  'review-mr': 'Review the MR and push',
};
const PENDING_REASONS: Readonly<Record<string, string>> = {
  accept: 'the override was requested; waiting for its outcome.',
  settle: 'a settlement was requested; waiting for its outcome.',
  approve: 'the push was requested; waiting for its outcome.',
  abort: 'abort was requested; waiting for its outcome.',
  say: 'the message is being sent.',
  quickfix: 'the quick fix is being sent.',
  review: 'the review is being restarted.',
  retry: 'the MR preparation is being started again.',
  archive: 'the job is being archived.',
  'mr-create': 'the merge request was requested; waiting for its outcome.',
  'mr-merge': 'the merge was requested; waiting for its outcome.',
  'mr-status': 'the merge request is being read from the host.',
  pause: 'the pause was requested; waiting for the job to stop.',
  resume: 'the resume was requested; waiting for its outcome.',
  restart: 'the restart was requested; waiting for its outcome.',
  handover: 'the hand-over was requested; waiting for its outcome.',
  takeback: 'Take it back was requested; waiting for its outcome.',
  'handed-done': 'origin is being asked for your push.',
  'merged-archive': 'marking it merged and archiving; waiting for its outcome.',
  'screenshots-confirm': 'a confirmation was requested; waiting for its outcome.',
};
const PENDING_TEXT: Readonly<Record<string, string>> = {
  accept: 'Accepting over the gate…',
  settle: 'Settling the finding…',
  approve: 'Pushing the branch…',
  abort: 'Abort requested; waiting for the job to end.',
  say: 'Sending the message…',
  quickfix: 'Sending the quick fix…',
  review: 'Restarting the review…',
  retry: 'Preparing the MR again…',
  archive: 'Archiving the job…',
  'mr-create': 'Opening the merge request…',
  'mr-merge': 'Merging the merge request…',
  'mr-status': 'Reading the merge request from the host…',
  pause: 'Pausing: stopping the job…',
  resume: 'Resuming the job…',
  restart: 'Restarting the ticket…',
  handover: 'Handing the branch over to your checkout…',
  takeback: 'Taking the branch back from your checkout…',
  'handed-done': 'Asking origin for your push…',
  'merged-archive': 'Marking it merged and archiving…',
  'screenshots-confirm': 'Confirming the screenshots…',
};
// The actions whose button confirms in place, with its title: the first click arms it (state.armed),
// a second click runs it; ARM_MS after the first click it is disarmed. No browser confirm().
const ARM_MS = 4000;
const ARMED_TITLES: Readonly<Record<string, string>> = {
  'merged-archive': 'Marks the job merged and archives it: the worktree is removed and the Task file archived; no branch is checked or deleted. Click twice.',
};
let armTimer: ReturnType<typeof setTimeout> | null = null;
// The element with the id, or null when the page has none.
const $ = (id: string): HTMLElement | null => document.getElementById(id);
// The element with the id, where the page requires it: dashboard.html has it, so a missing one is a
// broken page and throws.
function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) {
    throw new Error(`The page has no element #${id}`);
  }
  return node;
}
// The rules of a job's stop and actions are the server's (factory/src/stops.ts). Each job
// of the payloads carries its stop's canonical row (stop_code, stop_kind, stop_group), the
// actions the page shows (actions, in order) and every action's availability ('' or why not); the
// detail carries the ledger entries to settle (settle_ids). The page renders them.

// The page's own records in the state, as the scripts that fill them write them.
// Where a card's button puts the focus on the job page: the message box, the stop block, the
// hand-over panel or the planner block (routing.js applyWantedFocus).
type WantedFocus = 'composer' | 'stop' | 'handover' | 'planner';
// A job's last outcome, shown on its page and in the toast (job-page.js setOutcome stamps at); pending
// while its action's request is out (job-page.js run).
interface Outcome {
  level: 'ok' | 'info' | 'warn' | 'error' | 'pending';
  text: string;
  link?: string;
  at?: string;
}
// The Changes data of the job shown (see cxData): the sides and diffs are the Changes screen's
// (job-screens.js), read through their own checks.
interface CxData {
  index: unknown;
  stamp: string | null;
  loading: string | null;
  lists: Map<string, unknown>;
  sides: Map<string, unknown>;
  diffs: Map<string, unknown>;
  focusTree: boolean;
}
// The planned ticket page; its payload and check are ticket-page.js's.
interface TicketPageState {
  key: string | null;
  data: unknown;
  check: unknown;
  error: string | null;
  load: object | null;
  textarea: HTMLTextAreaElement | null;
  copied: string | null;
  imageStatus: string | null;
  uploading: number;
  // Whether the Ticket ▾ menu is open, the folds opened by the user (Details, the first message, …)
  // and the screenshot shown whole in its dialog (its name), null without one.
  menu: boolean;
  open: Set<string>;
  viewing: string | null;
}
interface PageState {
  jobs: JobRow[];
  key: string | null;
  detail: JobDetail | null;
  cache: Map<string, string>;
  cx: CxData;
  taskView: { stamp: string | null; text: string | null } | null;
  source: EventSource | null;
  retry: ReturnType<typeof setTimeout> | null;
  lastLine: number;
  entries: Array<Record<string, unknown>>;
  seen: Set<string>;
  streamLoad: object | null;
  streamEnd: boolean;
  jobMenu: boolean;
  stopSig: string | null;
  pending: Set<string>;
  outcomes: Map<string, Outcome | null>;
  drafts: Map<string, string>;
  unresolved: Map<string, { reason: string; refreshing: boolean; failed: boolean }>;
  doubts: Map<string, string>;
  // offer: the stop card's offer an Accept the risk… was opened on; approval: the run and commit a push's confirmation shows and sends (push-approval.ts).
  confirm: { action: string; key: string; offer?: string; approval?: { run: string; commit: string } | null } | null;
  armed: { action: string; key: string } | null;
  remote: boolean;
  ticketAsk: { ticket: string; resolve: (confirmed: boolean) => void } | null;
  moreMenu: boolean;
  workspaces: WorkspaceRow[] | null;
  tickets: TicketRow[] | null;
  archived: ArchivedRow[];
  setupPending: Set<string>;
  ticketConfirm: { action: TicketConfirmAction; key: string; row: ConfirmedTicket } | null;
  filter: string;
  search: string;
  found: { workspace: string; q: string; data: LandingSearch } | null;
  searchSeq: number;
  landings: LandingRow[];
  groupsOpen: Set<string>;
  expanded: Set<string>;
  drawer: 'task' | null;
  task: { key: string; row: ArchivedRow } | null;
  wantConfirm: { action: string; key: string } | null;
  startHolds: Map<string, { reason: string; failed: boolean }>;
  mrStatus: Map<string, MergeRequestStatus>;
  mrFound: Map<string, { number: number | null; line: string }>;
  refresh: ReturnType<typeof setTimeout> | null;
  jobsSeen: number;
  jobsLoaded: boolean;
  landingsLoaded: boolean;
  loadFailed: Set<LoadKind>;
  toastTimer: ReturnType<typeof setTimeout> | null;
  toastLevel: Outcome['level'] | null;
  toastHover: boolean;
  highlight: string | null;
  highlightShown: boolean;
  openWhenListed: string | null;
  ticketSubmits: number;
  wantFocus: WantedFocus | null;
  jobLandsAfter: unknown[];
  chains: ChainRow[];
  queue: QueueView | null;
  drag: string | null;
  tk: TicketPageState;
  goAfterStart: string | null;
  newImages: Array<{ file: File; ext: string; url: string }>;
  wsSettings: { handoff_default: HandoffMode | null; digest: DigestSettings | null };
  digestDirty: boolean;
}

const state: PageState = {
  jobs: [],
  key: null, // "<ws>/<ticket>" of the job open on its page
  detail: null,
  cache: new Map(), // "<n>/<view>" -> text, for the selected job
  // The Changes screen's data of the selected job (cxData); the implement prompt's Task
  // (its stamp and the Task text).
  cx: cxData(),
  taskView: null,
  source: null,
  retry: null,
  // The Stream: the next line of events.jsonl to read (the last page's next, then each
  // live entries event's line + 1); the entries shown in order (a tool carries its joined result
  // as res) and the keys taken; the token of the page load under way; whether its last page came
  // (StreamPage.end); what the stop block was last drawn from.
  lastLine: 0,
  entries: [],
  seen: new Set(),
  streamLoad: null,
  streamEnd: false,
  stopSig: null,
  // Actions, per job: "<action>\n<key>" while its request is out; the last outcome shown for the
  // job; the draft message; the job's unknown outcome until a current state is read after it,
  // and its warning; and the open confirmation, with the job it was opened for.
  pending: new Set(),
  outcomes: new Map(),
  drafts: new Map(),
  unresolved: new Map(),
  doubts: new Map(),
  confirm: null,
  // The one button armed for its confirmation in place (ARMED_TITLES), with its job; null when none.
  armed: null,
  // The page came through the remote port (api/jobs's remote), and the open ticket
  // dialog of an action that pushes or merges ({ ticket, resolve }).
  remote: false,
  ticketAsk: null,
  // The composer's More ▾ menu is open; the header's Job ▾ menu is.
  moreMenu: false,
  jobMenu: false,
  // The registry, the tickets without a live job and the archived ones (null until the stream
  // sends them), the requests out for the setup forms and the ticket actions, and the open
  // confirmation of a ticket's start or delete.
  workspaces: null,
  tickets: null,
  archived: [],
  setupPending: new Set(),
  ticketConfirm: null,
  // The board: the workspace filter ('' for every workspace); the search's text ('' for none), the
  // last answer of api/landings for a workspace and text, and the number of the latest search
  // read (an older answer is dropped); the landings of the last 72 hours (the jobs payload's); the
  // card groups opened ("<column>:<group>") and the Waiting rows expanded (by key); what the drawer
  // shows (null or 'task'), the archived Task shown in it, the confirmation
  // a card asked the job page to open, and the tickets whose start has an unknown outcome (Start
  // stays off for them until the board is read again).
  filter: '',
  search: '',
  found: null,
  searchSeq: 0,
  landings: [],
  groupsOpen: new Set(),
  expanded: new Set(),
  drawer: null,
  task: null,
  wantConfirm: null,
  startHolds: new Map(),
  // The last merge request status read from the host, per job; and, when that read looked a job
  // without a record up by its branch, the merge request it found (null: none) and the line saying so.
  mrStatus: new Map(),
  mrFound: new Map(),
  // The board v3: the timer of the next read of api/jobs while a card runs and the count
  // of the stream's jobs events (a read they overtook is dropped); the toast's
  // timer, its message's level and whether the pointer is on it; the new ticket whose card is
  // highlighted, and whether it was scrolled to.
  refresh: null,
  jobsSeen: 0,
  // Whether the first jobs and the first landings arrived (an api/jobs answer or a jobs event; the
  // workspaces and the tickets are null until theirs); the payloads whose build or read failed, each
  // cleared when it arrives.
  jobsLoaded: false,
  landingsLoaded: false,
  loadFailed: new Set(),
  toastTimer: null,
  toastLevel: null,
  toastHover: false,
  highlight: null,
  highlightShown: false,
  // The ticket Create and plan made, whose page opens once the stream lists it; and the number of
  // the latest New ticket submission, the only one whose Create and plan may still open a page (a
  // discarded draft counts as a newer one).
  openWhenListed: null,
  ticketSubmits: 0,
  // Where the job page's focus goes once its detail is shown (a card's button): 'composer', 'stop',
  // 'handover', 'planner' or null.
  wantFocus: null,
  // The tickets the live jobs' Task files land after (the tickets payload's
  // job_lands_after), and the chains of parts (the tickets payload's chains).
  jobLandsAfter: [],
  chains: [],
  // The run queue as the tickets payload sends it ({max_running, running, held,
  // hold_reason, next}; null without one) and the queued row being dragged.
  queue: null,
  drag: null,
  // The planned ticket page: the ticket shown, its page payload, its check as last read,
  // a read's error, the read under way, the editor (kept across redraws) and the Copy's outcome;
  // the ticket whose Start answered before its job reached the board (the page moves to the job).
  tk: { key: null, data: null, check: null, error: null, load: null, textarea: null, copied: null, imageStatus: null, uploading: 0, menu: false, open: new Set(), viewing: null },
  goAfterStart: null,
  // New ticket's images, in paste order: each file, the extension of its real type and its
  // blob: URL for the thumbnail.
  newImages: [],
  // The workspaces payload's settings ({handoff_default, digest}), and whether the Morning digest
  // section of Settings has unsaved times, weekdays or language (settings.js).
  wsSettings: { handoff_default: null, digest: null },
  digestDirty: false,
};

// Whether a payload of the main views has arrived.
const loadedKind = (kind: LoadKind): boolean => (kind === 'jobs' ? state.jobsLoaded : kind === 'workspaces' ? state.workspaces !== null : state.tickets !== null);

// What Home's title and the Board's hint say while the main views wait for their data: the failure
// line while a payload failed, Loading… while one is missing, null once all arrived.
function loadLine(): string | null {
  if (state.loadFailed.size > 0) {
    return LOAD_FAILED_TEXT;
  }
  return (['jobs', 'workspaces', 'tickets'] as const).every(loadedKind) ? null : LOADING_TEXT;
}

// A payload's build or read failed (kinds given), or the stream was lost (none given: the payloads
// still missing): the failure line shows until each arrives.
function noteLoadFailed(kinds?: readonly LoadKind[]): void {
  for (const kind of kinds ?? (['jobs', 'workspaces', 'tickets'] as const).filter((each) => !loadedKind(each))) {
    state.loadFailed.add(kind);
  }
}
// The only URL the page links to: the ChatGPT composer prefilled by the server (the prefix of
// src/conversation.ts).
const CHATGPT_PREFILL_URL = 'https://chatgpt.com/?q=';
// A ticket's planning chat link: the server keeps a https://chatgpt.com/ link or a whole Claude
// planner session link https://claude.ai/code/<session> (src/conversation.ts planningChatUrl), and
// the page links a stored one only when it starts with PLANNING_CHAT_PREFIX or matches
// PLANNING_CLAUDE_LINK (the pattern of web/planner.ts TK_PLANNER_LINK), else not at all.
const PLANNING_CHAT_PREFIX = 'https://chatgpt.com/';
const PLANNING_CLAUDE_LINK = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,128}$/;
const planningChatHref = (value: unknown): string | null =>
  (typeof value === 'string' && (value.startsWith(PLANNING_CHAT_PREFIX) || PLANNING_CLAUDE_LINK.test(value)) ? value : null);

// The "Planning chat link" fields of the job page ('job') and the planned ticket page ('tk'), by
// "<page>:<ws>/<ticket>": the input, kept across redraws so its text and caret stay, the link it
// last showed, and the last refusal's message, shown next to it.
const chatFields = new Map<string, { input: HTMLInputElement; stored: string | null; error: string | null }>();

// The field of a ticket's planning chat link: the box, Save and, with a stored link, Remove; their
// data-* attributes are the page's (data('save'), data('remove')). A link saved elsewhere replaces
// the box's text only while the user has not changed it.
function chatLinkField(page: 'job' | 'tk', key: string, stored: string | null, data: (what: 'save' | 'remove') => Readonly<Record<string, string>>): HTMLElement {
  const id = `${page}:${key}`;
  let field = chatFields.get(id);
  if (field === undefined) {
    const input = el('input', 'chat-input');
    input.type = 'url';
    input.placeholder = 'https://chatgpt.com/c/… or https://claude.ai/code/…';
    input.value = stored ?? '';
    input.autocomplete = 'off';
    field = { input, stored, error: null };
    chatFields.set(id, field);
  } else if (field.stored !== stored) {
    if (field.input.value === (field.stored ?? '')) {
      field.input.value = stored ?? '';
    }
    field.stored = stored;
  }
  field.input.id = `${page}-chat-input`;
  const pending = state.setupPending.has(`chat:${key}`);
  const wrap = el('div', 'chat-field');
  const label = el('label', 'fs12', 'Planning chat link');
  label.htmlFor = field.input.id;
  const row = el('div', 'chat-row');
  const save = button('btn small', 'Save', data('save'));
  save.disabled = pending;
  row.append(field.input, save);
  if (stored !== null) {
    const remove = button('btn small', 'Remove', data('remove'));
    remove.disabled = pending;
    row.append(remove);
  }
  const status = el('span', 'err-text fs12', field.error ?? '');
  status.setAttribute('role', 'status');
  wrap.append(label, row, status);
  return wrap;
}

// Redraws what holds a planning chat link field; the focused box keeps its focus and caret.
function withChatFocus(work: () => void): void {
  const active = document.activeElement;
  const input = [...chatFields.values()].find((field) => field.input === active)?.input;
  const caret = input === undefined ? null : [input.selectionStart, input.selectionEnd] as const;
  work();
  if (input !== undefined && input.parentElement !== null && document.activeElement !== input) {
    input.focus();
    if (caret !== null && typeof caret[0] === 'number' && typeof caret[1] === 'number') {
      input.setSelectionRange(caret[0], caret[1]);
    }
  }
}

// Save (remove: Remove) of a ticket's planning chat link from the page's field: POST
// api/tickets/<ws>/<ticket>/chat, once at a time per ticket; a refusal's message goes next to the
// field. The ticket's rows and the job's planner block take the saved link at once (the server
// sends every page the tickets and the jobs).
async function saveChatLink(page: 'job' | 'tk', key: string, remove: boolean): Promise<void> {
  const field = chatFields.get(`${page}:${key}`);
  const id = `chat:${key}`;
  if (field === undefined || state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  field.error = null;
  redrawChat();
  try {
    const result = await post(`api/tickets/${jobPath(key)}/chat`, { url: remove ? null : field.input.value });
    const saved = isRecord(result) && typeof result.planning_chat === 'string' ? result.planning_chat : null;
    field.input.value = saved ?? '';
    field.stored = saved;
    noteChat(key, saved);
    toast({ level: 'ok', text: saved === null ? `Removed the planning chat link of ${key}.` : `Saved the planning chat link of ${key}.` });
  } catch (error) {
    field.error = error instanceof ActionError ? error.message : `The link may not have been saved (${errorMessage(error)}).`;
  }
  state.setupPending.delete(id);
  redrawChat();
}

// The ticket's planning chat link in the rows the page holds: the tickets, the jobs and the shown job.
function noteChat(key: string, url: string | null): void {
  const row = (state.tickets ?? []).find((each) => keyOf(each) === key);
  if (row !== undefined) {
    row.planning_chat = url;
  }
  for (const job of [...state.jobs, ...(state.detail === null ? [] : [state.detail.job])]) {
    if (keyOf(job) === key && isRecord(job.planner)) {
      job.planner = { ...job.planner, chat: url };
    }
  }
}

function redrawChat(): void {
  withChatFocus(() => {
    renderBoard();
    if (ui.screen === 'ticket') {
      renderTicket();
    } else if (state.detail !== null) {
      renderComposer();
    }
  });
}
// The localStorage key of the workspace the last ticket was created in, the New ticket form's default.
const TICKET_WORKSPACE_KEY = 'sf-ticket-workspace';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

// A button with its data-* attributes, for the delegated click listener. Without a text it is
// empty, for the caller to fill (board.js's dependency chips and workspace filter).
function button(className: string, text?: string, data: Readonly<Record<string, string>> = {}): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  for (const [name, value] of Object.entries(data)) {
    node.dataset[name] = value;
  }
  return node;
}

// An action's button of the job key as its confirmation in place shows it (ARMED_TITLES): its title when on; armed, the label to click again, primary.
function armable(node: HTMLButtonElement, action: string, key: string): HTMLButtonElement {
  const title = ARMED_TITLES[action];
  if (title !== undefined && !node.disabled) {
    node.setAttribute('title', title);
  }
  if (title !== undefined && state.armed?.action === action && state.armed.key === key) {
    node.textContent = 'Click again to archive';
    node.classList.add('primary');
  }
  return node;
}

// A click on an action's button of the job key: one confirmed in place (ARMED_TITLES) is armed by the first click (replacing
// any other armed one) and runs on a second click while armed; any other runs at once. Every page is drawn again on a change.
function armOrRun(action: string, key: string): void {
  const confirmed = ARMED_TITLES[action] === undefined || (state.armed?.action === action && state.armed.key === key);
  setArmed(confirmed ? null : { action, key }, !confirmed || state.armed !== null);
  if (confirmed) {
    void run(action, key, {});
  }
}

function setArmed(armed: PageState['armed'], redraw = true): void {
  clearTimeout(armTimer ?? undefined);
  state.armed = armed;
  armTimer = armed === null ? null : setTimeout(() => setArmed(null), ARM_MS);
  if (redraw) {
    renderComposer();
    renderBoard();
  }
}

// An SVG element: its attributes (class too) only through setAttribute.
function svgEl(tag: string, attributes: Readonly<Record<string, string | number>> = {}, text: string | undefined = undefined): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) {
    node.setAttribute(name, String(value));
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

const keyOf = (job: { workspace: string; ticket: string }): string => `${job.workspace}/${job.ticket}`;
const jobPath = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

// What a Refresh MR status of a job without a record found by its branch: how many open
// merge requests, or none; '' for a read of a recorded one.
function mrFoundText(result: ActionResult): string {
  const count = result.found?.count;
  return count === undefined ? '' : count === 0 ? `No open merge request for branch ${String(result.branch)}.`
    : `Found by branch ${String(result.branch)}${count > 1 ? ` (newest of ${count} open)` : ''}.`;
}

// Keeps what a Refresh MR status answered for the job's run that asked (by "<key>@<created_at>": a
// later run never reads it): the host's status, and the merge request the branch lookup found (null: none) with its line.
function noteMrRead(key: string, run: string, read: ActionResult): void {
  state.mrFound.set(`${key}@${run}`, { number: read.mr?.number ?? null, line: mrFoundText(read) });
  if (read.status !== null && typeof read.status === 'object') {
    state.mrStatus.set(`${key}@${run}`, read.status);
  }
}

// The job page's MR status lines: the status last read shows only while it is of the merge request
// the job shows now (the same number and state: after a merge, a close or a new merge request it
// stays hidden), after the line of the lookup that found it; a lookup that found none, alone.
function mrReadLines(job: JobRow): string[] {
  const read = state.mrStatus.get(`${keyOf(job)}@${job.created_at}`);
  const found = state.mrFound.get(`${keyOf(job)}@${job.created_at}`);
  if (job.mr === null || job.mr === undefined || typeof job.mr !== 'object') {
    return found?.number === null ? [found.line] : [];
  }
  const shown = read !== undefined && read.number === job.mr.number && read.state === job.mr.state;
  return shown ? [...(found?.number === job.mr.number && found.line !== '' ? [found.line] : []), mrStatusText(read)] : [];
}

// "2026-11-04 12:14:25" of a stored timestamp (ISO 8601 UTC) in the browser's local time;
// empty when it is missing or does not parse.
function localTime(ts: unknown): string {
  const date = typeof ts === 'string' ? new Date(ts) : null;
  if (date === null || Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
// A <time> of a stored timestamp: the local time as text, the exact UTC moment in its datetime
// and its title, so hovering shows it. The text is empty for anything but a string.
function timeEl(ts: unknown): HTMLTimeElement {
  const text = localTime(ts);
  const node = el('time', '', text);
  if (text !== '' && typeof ts === 'string') {
    node.setAttribute('datetime', ts);
    node.setAttribute('title', ts);
  }
  return node;
}
// How long ago a moment was (a stored timestamp, or milliseconds since the epoch): "N s ago" under a
// minute, "N min ago" under an hour, "N h ago" after; never below 0; empty for a time that does not parse.
function ago(ts: string | number): string {
  const at = typeof ts === 'number' ? ts : Date.parse(ts);
  if (Number.isNaN(at)) {
    return '';
  }
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  return seconds < 60 ? `${seconds} s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : `${Math.floor(seconds / 3600)} h ago`;
}
// A duration as the prototype writes it: "14 min", "1 h 4 min".
const dur = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
// An estimated cost (the jobs payload's cost_usd): "$1.23", or "—" without one.
const money = (value: unknown): string => (typeof value === 'number' ? `$${value.toFixed(2)}` : '—');
// split always returns at least one part.
const firstLine = (text: unknown): string => (typeof text === 'string' ? (text.split('\n')[0] ?? '').trim() : '');
const counted = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;
// 1st, 2nd, 3rd, 4th …; 11th, 12th and 13th end in th.
const ordinal = (n: number): string => {
  const tens = n % 100;
  const unit = n % 10;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : unit === 1 ? 'st' : unit === 2 ? 'nd' : unit === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
};
const pendingId = (action: string, key: string): string => `${action}\n${key}`;

async function getText(path: string): Promise<string> {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`${path}: HTTP ${response.status}`);
  }
  return response.text();
}

// The parsed body, unchecked: each caller checks the shape it reads.
async function getJson(path: string): Promise<unknown> {
  return JSON.parse(await getText(path));
}

// A refusal of an action by the factory: its code and message, shown as they are.
class ActionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// A parsed JSON value that is an object (an array too), its fields read as unknown.
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object';
}

// The action's answer. A 4xx, and a 5xx that names a factory refusal, is definite: ActionError.
// Anything else (no answer, a body cut or unreadable after the headers, a 2xx without a result,
// an internal failure) throws a plain Error: the action may have run. method: PUT for the one PUT
// route (api/skills/roles/<role>).
async function post(path: string, body: unknown, method: 'POST' | 'PUT' = 'POST'): Promise<unknown> {
  return answerOf(await fetch(path, {
    method, cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}

// An image upload: the file's raw bytes as the body, with the same answer as post.
async function postBytes(path: string, file: Blob): Promise<unknown> {
  return answerOf(await fetch(path, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/octet-stream' }, body: file,
  }));
}

// The result of an action's answer, or its refusal (see post).
async function answerOf(response: Response): Promise<unknown> {
  const refused = response.status >= 400 && response.status < 500;
  let data: unknown;
  try {
    data = await response.json();
  } catch { // not JSON: thrown below as a refusal or an unreadable answer
    if (refused) {
      // Not the factory's JSON (an empty 404 of a rotated token or a vanished job, a 405).
      throw new ActionError(`http_${response.status}`, `The factory answered HTTP ${response.status} without a result; nothing was done. If sf serve restarted, open the new dashboard URL.`);
    }
    throw new Error(`HTTP ${response.status}, the answer could not be read`);
  }
  if (response.ok && isRecord(data) && data.ok === true && Object.hasOwn(data, 'result')) {
    return data.result;
  }
  const error = isRecord(data) && isRecord(data.error) ? data.error : {};
  if (refused || (response.status >= 500 && typeof error.code === 'string' && error.code !== 'internal_error')) {
    throw new ActionError(String(error.code ?? `http_${response.status}`), String(error.message ?? `HTTP ${response.status}`));
  }
  throw new Error(`HTTP ${response.status}${error.code ? ` ${error.code}` : ''}, no result`);
}

// The Changes data of the job shown, read from the server: the index of api/jobs/<key>/changes and
// the stamp (the job's iteration and state) it was read for, the stamp being read; the file lists
// per view ("<from>|<to>"), the sides of the files per "<side>|<path>" (side "base:<N>" or "<N>"),
// each 'loading', the answer or { error }; the line diffs per pair of sides; whether the tree takes
// the focus once its list arrives.
function cxData(): CxData {
  return { index: null, stamp: null, loading: null, lists: new Map(), sides: new Map(), diffs: new Map(), focusTree: false };
}

// ---------- A running job's progress (variant C of docs/design/job-progress/prototype.html) ----------

const PROGRESS_PHASES: readonly ProgressPhase[] = ['code', 'claude', 'codex', 'mr_text'];
const PHASE_CHIPS: Readonly<Record<ProgressPhase, string>> = { code: 'Code', claude: 'Claude', codex: 'Codex', mr_text: 'MR text' };
const PHASE_NOW: Readonly<Record<ProgressPhase, string>> = { code: 'Now', claude: 'Claude review', codex: 'Codex gate', mr_text: 'MR text' };
// The cards whose steps the user opened, by key, until the page reloads.
const openSteps = new Set<string>();

// The ring of the steps done: "5/7" on a circle filled as far; its title the job's tool calls.
function stepsRing(done: number, total: number, calls: string): SVGElement {
  const length = 2 * Math.PI * 14;
  const ring = svgEl('svg', { class: 'ring', viewBox: '0 0 34 34', role: 'img', 'aria-label': `${done} of ${total} steps` });
  ring.append(svgEl('title', {}, calls), svgEl('circle', { class: 'bg', cx: 17, cy: 17, r: 14 }),
    svgEl('circle', { class: 'fg', cx: 17, cy: 17, r: 14, 'stroke-dasharray': length.toFixed(2), 'stroke-dashoffset': (length * (1 - done / total)).toFixed(2) }),
    svgEl('text', { x: 17, y: 21, 'text-anchor': 'middle' }, `${done}/${total}`));
  return ring;
}

// A running job's progress block, none without progress: the ring of the steps (none without
// steps), Now (Fix round N · now, or the reviewer) with the current step (the first not done, in
// every phase) or else fallback, the phase chips, Ready around (the estimate's range) and the steps
// (done struck through, the current one bold): on a card behind Show the N steps (kept open per card
// in openSteps), on the job page always open.
function progressBlock(job: JobRow, fallback: string, onCard: boolean): HTMLElement[] {
  const progress = job.progress;
  if (typeof progress !== 'object' || progress === null) {
    return [];
  }
  const { steps, phase } = progress;
  const current = steps.findIndex((step) => !step.done);
  const calls = counted(typeof job.tool_calls === 'number' ? job.tool_calls : 0, 'tool call');
  const text = current >= 0 ? steps[current]!.text : fallback;
  const words = el('span', 't', text);
  words.setAttribute('title', text);
  const now = el('div', 'cnow');
  now.append(el('span', 'k', phase === 'code' && progress.fix_round > 0 ? `Fix round ${progress.fix_round} · now` : PHASE_NOW[phase]), words);
  const wrap = el('div', steps.length > 0 ? 'cwrap' : 'cwrap bare');
  if (steps.length > 0) {
    wrap.append(stepsRing(steps.filter((step) => step.done).length, steps.length, calls));
  } else {
    now.setAttribute('title', calls);
  }
  wrap.append(now);
  const chips = el('div', 'phasechips');
  const at = PROGRESS_PHASES.indexOf(phase);
  PROGRESS_PHASES.forEach((name, index) => {
    const off = name === 'claude' && job.claude_review === false;
    chips.append(el('span', off ? 'off' : index < at ? 'done' : index === at ? 'now' : '', PHASE_CHIPS[name]));
  });
  const block = el('div', 'prog');
  const [from, to] = [localTime(progress.ready_from).slice(11, 16), localTime(progress.ready_to).slice(11, 16)];
  const eta = el('div', 'eta', 'Ready around ');
  eta.append(el('b', '', from === to ? from : `${from}–${to}`));
  block.append(wrap, chips, eta);
  if (steps.length === 0) {
    return [block];
  }
  const list = el('ul', 'todo');
  steps.forEach((step, index) => {
    const item = el('li');
    item.append(el('span', 'm', step.done ? '✓' : index === current ? '›' : '·'), el('span', step.done ? 'd' : index === current ? 'n' : '', step.text));
    list.append(item);
  });
  if (onCard) {
    const key = keyOf(job);
    const label = (): string => (openSteps.has(key) ? 'Hide the steps' : `Show the ${steps.length} steps`);
    const more = button('more', label());
    list.hidden = !openSteps.has(key);
    // The list opens in the card: the click does not open the job's page.
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!openSteps.delete(key)) {
        openSteps.add(key);
      }
      list.hidden = !openSteps.has(key);
      more.textContent = label();
    });
    block.append(more);
  }
  block.append(list);
  return [block];
}
