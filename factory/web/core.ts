// core.js, shared state and DOM, formatting and HTTP helpers for the dashboard.
// Keep dashboard files as classic scripts so their top-level names remain shared.

'use strict';

const RECONNECT_MS = 3000;
const READ_TIMEOUT_MS = 10000;
type LoadKind = 'jobs' | 'workspaces' | 'tickets';
const LOADING_TEXT = 'Loading…';
const LOAD_FAILED_TEXT = 'Could not load the factory’s data. Trying again…';
const TERMINAL_STATES: readonly JobState[] = ['pushed', 'completed', 'aborted', 'failed'];
const ON_LIMIT_RULES: readonly OnLimitRule[] = ['resume-then-queue', 'resume-only', 'wait'];
// A server action without an entry yields undefined.
const ACTION_LABELS: Readonly<Record<string, string>> = {
  approve: 'Approve', abort: 'Abort', say: 'Send', review: 'Retry review', retry: 'Retry', answer: 'Answer', accept: 'Accept and prepare MR', settle: 'Settle', archive: 'Archive',
  'mr-create': 'Open merge request', 'mr-merge': 'Merge', 'mr-status': 'Refresh MR status', pause: 'Pause', resume: 'Resume', restart: 'Restart',
  handover: 'Hand over to my checkout', takeback: 'Take it back', 'handed-done': 'I opened the MR myself',
  'merged-archive': 'Merged — archive', 'screenshots-confirm': 'Confirm screenshots',
  'review-mr': 'Review the merge request',
};
const PENDING_REASONS: Readonly<Record<string, string>> = {
  accept: 'the override was requested; waiting for its outcome.',
  settle: 'a settlement was requested; waiting for its outcome.',
  approve: 'the push was requested; waiting for its outcome.',
  abort: 'abort was requested; waiting for its outcome.',
  say: 'the message is being sent.',
  review: 'the review is being restarted.',
  retry: 'the MR preparation is being started again.',
  answer: 'the answer is being sent.',
  archive: 'the ticket is being archived.',
  'mr-create': 'the merge request was requested; waiting for its outcome.',
  'mr-merge': 'the merge was requested; waiting for its outcome.',
  'mr-status': 'the merge request is being read from the host.',
  pause: 'the pause was requested; waiting for the ticket to stop.',
  resume: 'the resume was requested; waiting for its outcome.',
  restart: 'the restart was requested; waiting for its outcome.',
  handover: 'the hand-over was requested; waiting for its outcome.',
  takeback: 'Take it back was requested; waiting for its outcome.',
  'handed-done': 'origin is being asked for your push.',
  'merged-archive': 'marking it merged and archiving; waiting for its outcome.',
  'screenshots-confirm': 'a confirmation was requested; waiting for its outcome.',
};
const PENDING_TEXT: Readonly<Record<string, string>> = {
  accept: 'Accepting the change…',
  settle: 'Settling the finding…',
  approve: 'Pushing the branch…',
  abort: 'Abort requested; waiting for the ticket to end.',
  say: 'Sending the message…',
  review: 'Restarting the review…',
  retry: 'Preparing the MR again…',
  answer: 'Sending the answer…',
  archive: 'Archiving the ticket…',
  'mr-create': 'Opening the merge request…',
  'mr-merge': 'Merging the merge request…',
  'mr-status': 'Reading the merge request from the host…',
  pause: 'Pausing: stopping the ticket…',
  resume: 'Resuming the ticket…',
  restart: 'Restarting the ticket…',
  handover: 'Handing the branch over to your checkout…',
  takeback: 'Taking the branch back from your checkout…',
  'handed-done': 'Asking origin for your push…',
  'merged-archive': 'Marking it merged and archiving…',
  'screenshots-confirm': 'Confirming the screenshots…',
};
// Retry at a workflow step before the first change runs that step, not the MR preparation.
const pendingReason = (action: string, earlyStep: boolean): string => (action === 'retry' && earlyStep ? 'the workflow step is being started again.'
  : PENDING_REASONS[action] ?? 'its request is out; waiting for its outcome.');
const pendingText = (action: string, earlyStep: boolean): string => (action === 'retry' && earlyStep ? 'Starting the workflow step again…' : PENDING_TEXT[action] ?? '');
const ARM_MS = 4000;
const ARMED_TITLES: Readonly<Record<string, string>> = {
  'merged-archive': 'The factory marks this ticket merged, archives its record and tries to remove its worktree. It archives the plan file when available. The branch stays.',
};
let armTimer: ReturnType<typeof setTimeout> | null = null;
const $ = (id: string): HTMLElement | null => document.getElementById(id);
function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) {
    throw new Error(`The page has no element #${id}`);
  }
  return node;
}
// The server owns stop and action rules. An empty availability reason means the action is allowed.

type WantedFocus = 'composer' | 'stop' | 'handover' | 'planner';
interface Outcome {
  level: 'ok' | 'info' | 'warn' | 'error' | 'pending';
  text: string;
  link?: string;
  at?: string;
}
interface CxData {
  index: unknown;
  stamp: string | null;
  loading: string | null;
  lists: Map<string, unknown>;
  sides: Map<string, unknown>;
  diffs: Map<string, unknown>;
  focusTree: boolean;
}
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
  // Confirm risk against the displayed stop offer and push against the displayed run and commit.
  confirm: { action: string; key: string; offer?: string; approval?: { run: string; commit: string } | null } | null;
  // The run stands here while the archive question of a ready or pushed job is open (job-delivery.js).
  armed: { action: string; key: string; run?: string } | null;
  // On the remote port, actions in confirm_actions require the user to type the ticket.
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
  key: null, // Open job as "<workspace>/<ticket>".
  detail: null,
  cache: new Map(), // Selected job only, keyed by "<iteration>/<view>".
  cx: cxData(),
  taskView: null,
  source: null,
  retry: null,
  // Resume at the next events.jsonl line. A live entry can advance the cursor without rewinding it.
  lastLine: 0,
  // When a tool result arrives, store it on its tool entry as res.
  entries: [],
  seen: new Set(),
  streamLoad: null,
  streamEnd: false,
  stopSig: null,
  // An unknown action outcome stays unresolved until the page reads fresh job state.
  pending: new Set(),
  outcomes: new Map(),
  drafts: new Map(),
  unresolved: new Map(),
  doubts: new Map(),
  confirm: null,
  armed: null,
  remote: false,
  ticketAsk: null,
  moreMenu: false,
  jobMenu: false,
  // Workspaces and tickets stay null until loaded. An empty list means the payload arrived.
  workspaces: null,
  tickets: null,
  archived: [],
  setupPending: new Set(),
  ticketConfirm: null,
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
  // Disable Start while its outcome is unknown. A fresh jobs read can clear the hold.
  startHolds: new Map(),
  mrStatus: new Map(),
  mrFound: new Map(),
  // Count jobs events so a stream update can take precedence over a pending jobs poll.
  refresh: null,
  jobsSeen: 0,
  // Even an empty landings list marks landings loaded. An absent list leaves the flag unchanged.
  jobsLoaded: false,
  landingsLoaded: false,
  loadFailed: new Set(),
  toastTimer: null,
  toastLevel: null,
  toastHover: false,
  highlight: null,
  highlightShown: false,
  // If creation should open the ticket page, wait for the ticket to be listed.
  // A newer submission or draft discard cancels the pending navigation.
  openWhenListed: null,
  ticketSubmits: 0,
  wantFocus: null,
  jobLandsAfter: [],
  chains: [],
  queue: null,
  drag: null,
  // Keep the ticket editor across redraws so unsaved edits survive.
  tk: { key: null, data: null, check: null, error: null, load: null, textarea: null, copied: null, imageStatus: null, uploading: 0, menu: false, open: new Set(), viewing: null },
  // Open the new job's Stream when listed if the user is still on the ticket they started.
  goAfterStart: null,
  // Keep images in paste order. The extension comes from the actual file type.
  newImages: [],
  wsSettings: { handoff_default: null, digest: null },
  digestDirty: false,
};

const loadedKind = (kind: LoadKind): boolean => (kind === 'jobs' ? state.jobsLoaded : kind === 'workspaces' ? state.workspaces !== null : state.tickets !== null);

function loadLine(): string | null {
  if (state.loadFailed.size > 0) {
    return LOAD_FAILED_TEXT;
  }
  return (['jobs', 'workspaces', 'tickets'] as const).every(loadedKind) ? null : LOADING_TEXT;
}

// With no kinds given, only mark missing payloads failed. A lost stream can leave loaded data.
function noteLoadFailed(kinds?: readonly LoadKind[]): void {
  for (const kind of kinds ?? (['jobs', 'workspaces', 'tickets'] as const).filter((each) => !loadedKind(each))) {
    state.loadFailed.add(kind);
  }
}
// Keep this prefill prefix in sync with src/conversation.ts.
const CHATGPT_PREFILL_URL = 'https://chatgpt.com/?q=';
// Check stored links again before using them as hrefs. Match the server's allowed chat URLs.
const PLANNING_CHAT_PREFIX = 'https://chatgpt.com/';
const PLANNING_CLAUDE_LINK = /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,128}$/;
const planningChatHref = (value: unknown): string | null =>
  (typeof value === 'string' && (value.startsWith(PLANNING_CHAT_PREFIX) || PLANNING_CLAUDE_LINK.test(value)) ? value : null);

// Keep the same input across draws so unsaved edits survive.
const chatFields = new Map<string, { input: HTMLInputElement; stored: string | null; error: string | null }>();

// A save elsewhere updates the input only if the user has left its text unchanged.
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

// Serialize chat saves per ticket across both pages. Use the server's saved link in local rows.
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
// New ticket defaults to the last workspace used to create a ticket.
const TICKET_WORKSPACE_KEY = 'sf-ticket-workspace';

// Use textContent so supplied strings cannot become page markup.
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

function button(className: string, text?: string, data: Readonly<Record<string, string>> = {}): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  for (const [name, value] of Object.entries(data)) {
    node.dataset[name] = value;
  }
  return node;
}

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

// The confirming click must match both the armed action and its job.
function armOrRun(action: string, key: string): void {
  const confirmed = ARMED_TITLES[action] === undefined || (state.armed?.action === action && state.armed.key === key && state.armed.run === undefined);
  setArmed(confirmed ? null : { action, key }, !confirmed || state.armed !== null);
  if (confirmed) {
    void run(action, key, {});
  }
}

function setArmed(armed: PageState['armed'], redraw = true): void {
  clearTimeout(armTimer ?? undefined);
  state.armed = armed;
  armTimer = armed === null ? null : setTimeout(() => (armed.run === undefined ? setArmed(null) : closeArchiveQuestion()), ARM_MS);
  if (redraw) {
    renderComposer();
    renderBoard();
  }
}

// A ready and a pushed job ask in the actions card of the Merge request screen before “Archive as merged…”
// archives them (job-delivery.js places and closes the question). A handed-over job has only the second click.
const asksToArchive = (job: JobRow): boolean => job.state === 'ready_for_human_review' || job.state === 'pushed';
const archiveAsked = (): { key: string; run: string } | null => (state.armed?.run === undefined ? null : { key: state.armed.key, run: state.armed.run });

// The run that the question was asked for is still the job's, and the card would still offer the action. Of
// the Board and the detail, equally new, each can take the offer away.
function archiveStands({ key, run }: { key: string; run: string }): boolean {
  const newest = latestJobs(key);
  return newest.length > 0 && newest.every((job) => job.created_at === run && asksToArchive(job)
    && !(job.state === 'pushed' && hasMr(job) && job.mr.state === 'merged') && availability('merged-archive', job) === '');
}

// The button of the card is off for the same reason that takes its question away.
function archiveAsMerged(job: JobRow): HTMLButtonElement {
  const node = actionButton(job, 'merged-archive', 'Archive as merged…', 'btn');
  const off = latestJobs(keyOf(job)).map((known) => availability('merged-archive', known)).find((reason) => reason !== '');
  return off === undefined ? node : offButton(node, off);
}

// The first activation asks, the second one of the same button posts.
function archiveMerged(job: JobRow): void {
  const key = keyOf(job);
  const asked = archiveAsked();
  if (asked === null) {
    const question = { action: 'merged-archive', key, run: job.created_at };
    if (state.confirm === null && archiveStands(question)) {
      noteMrOpener('merged-archive');
      setArmed(question);
      $('merged-archive-cancel')?.focus();
    }
    return;
  }
  if (!archiveStands(asked)) {
    closeArchiveQuestion();
    return;
  }
  setArmed(null);
  void run('merged-archive', key, {});
  // The button that opened the question is off while the action runs.
  $('mrActions')?.focus();
}

function archiveQuestion(job: JobRow): HTMLElement {
  const box = el('div', 'confirm');
  box.id = 'archive-question';
  box.setAttribute('role', 'group');
  const title = el('b', '', `Archive ${job.ticket} as merged?`);
  title.id = 'archive-question-title';
  const text = el('span', '', ARMED_TITLES['merged-archive']);
  text.id = 'archive-question-text';
  box.setAttribute('aria-labelledby', title.id);
  box.setAttribute('aria-describedby', text.id);
  const cancel = button('btn small', 'Cancel', { mr: 'archive-cancel' });
  cancel.id = 'merged-archive-cancel';
  const again = actionButton(job, 'merged-archive', 'Archive as merged…', 'btn small');
  // Its text stands above it.
  again.removeAttribute('title');
  box.append(title, text, again, cancel);
  return box;
}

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

function mrFoundText(result: ActionResult): string {
  const count = result.found?.count;
  return count === undefined ? '' : count === 0 ? `No open merge request for branch ${String(result.branch)}.`
    : `Found by branch ${String(result.branch)}${count > 1 ? ` (newest of ${count} open)` : ''}.`;
}

// Key host status by run to keep a response from being reused after Restart.
function noteMrRead(key: string, run: string, read: ActionResult): void {
  state.mrFound.set(`${key}@${run}`, { number: read.mr?.number ?? null, line: mrFoundText(read) });
  if (read.status !== null && typeof read.status === 'object') {
    state.mrStatus.set(`${key}@${run}`, read.status);
  }
}

// Show host status only while its number and state match the job's merge request.
// Without a recorded request, show the branch lookup only if it found no request.
function mrReadLines(job: JobRow): string[] {
  const read = state.mrStatus.get(`${keyOf(job)}@${job.created_at}`);
  const found = state.mrFound.get(`${keyOf(job)}@${job.created_at}`);
  if (job.mr === null || job.mr === undefined || typeof job.mr !== 'object') {
    return found?.number === null ? [found.line] : [];
  }
  const shown = read !== undefined && read.number === job.mr.number && read.state === job.mr.state;
  return shown ? [...(found?.number === job.mr.number && found.line !== '' ? [found.line] : []), mrStatusText(read)] : [];
}

// The recorded merge request in the actions card, with what the host said of it for this run.
function mrHost(job: JobRow & { mr: JobMr }): HTMLElement {
  const head = el('div', 'mr-host');
  head.id = 'mrHost';
  head.append(mrLink(job.mr), ...hostWords(state.mrStatus.get(`${keyOf(job)}@${job.created_at}`), job.mr).map((text) => el('div', '', text)));
  return head;
}

// What is known of the merge request of a ready job. The host was asked while the job was handed over.
function readyMr(job: JobRow): HTMLElement[] {
  return hasMr(job) ? [mrHost(job)] : mrReadLines(job).map((line) => el('p', 'muted', line));
}

// Display times in the browser's timezone. Missing or invalid values render empty.
function localTime(ts: unknown): string {
  const date = typeof ts === 'string' ? new Date(ts) : null;
  if (date === null || Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function timeEl(ts: unknown): HTMLTimeElement {
  const text = localTime(ts);
  const node = el('time', '', text);
  if (text !== '' && typeof ts === 'string') {
    node.setAttribute('datetime', ts);
    node.setAttribute('title', ts);
  }
  return node;
}
// Numeric timestamps are milliseconds since the epoch.
function ago(ts: string | number): string {
  const at = typeof ts === 'number' ? ts : Date.parse(ts);
  if (Number.isNaN(at)) {
    return '';
  }
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  return seconds < 60 ? `${seconds} s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)} min ago` : `${Math.floor(seconds / 3600)} h ago`;
}
// The duration is in milliseconds.
const dur = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const money = (value: unknown): string => (typeof value === 'number' ? `$${value.toFixed(2)}` : '—');
const firstLine = (text: unknown): string => (typeof text === 'string' ? (text.split('\n')[0] ?? '').trim() : '');
const counted = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;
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

// Callers must validate the shape they use.
async function getJson(path: string): Promise<unknown> {
  return JSON.parse(await getText(path));
}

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

// Require a fresh user action to retry a job command or a manual Start.
async function post(path: string, body: unknown): Promise<unknown> {
  return answerOf(await fetch(path, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
}

async function postBytes(path: string, file: Blob): Promise<unknown> {
  return answerOf(await fetch(path, {
    method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/octet-stream' }, body: file,
  }));
}

// ActionError means a 4xx response or a 5xx with a factory refusal code other than internal_error.
// On other failures the action may have run. Read fresh state before offering another attempt.
async function answerOf(response: Response): Promise<unknown> {
  const refused = response.status >= 400 && response.status < 500;
  let data: unknown;
  try {
    data = await response.json();
  } catch { // Invalid or unreadable JSON. The HTTP status still identifies a 4xx refusal.
    if (refused) {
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

function cxData(): CxData {
  return { index: null, stamp: null, loading: null, lists: new Map(), sides: new Map(), diffs: new Map(), focusTree: false };
}

const PROGRESS_PHASES: readonly ProgressPhase[] = ['code', 'claude', 'codex', 'mr_text'];
const PHASE_CHIPS: Readonly<Record<ProgressPhase, string>> = { code: 'Code', claude: 'Claude', codex: 'Codex', mr_text: 'MR text' };
const PHASE_NOW: Readonly<Record<ProgressPhase, string>> = { code: 'Now', claude: 'Claude\'s review', codex: 'Codex check', mr_text: 'MR text' };
const openSteps = new Set<string>();

function stepsRing(done: number, total: number, calls: string): SVGElement {
  const length = 2 * Math.PI * 14;
  const ring = svgEl('svg', { class: 'ring', viewBox: '0 0 34 34', role: 'img', 'aria-label': `${done} of ${total} steps` });
  ring.append(svgEl('title', {}, calls), svgEl('circle', { class: 'bg', cx: 17, cy: 17, r: 14 }),
    svgEl('circle', { class: 'fg', cx: 17, cy: 17, r: 14, 'stroke-dasharray': length.toFixed(2), 'stroke-dashoffset': (length * (1 - done / total)).toFixed(2) }),
    svgEl('text', { x: 17, y: 21, 'text-anchor': 'middle' }, `${done}/${total}`));
  return ring;
}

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
    // Keep this click from bubbling to the card's job link.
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
