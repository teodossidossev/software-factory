// coordinator.js, what the page knows of the coordinator: whether it is connected, its open questions
// and the link of its chat. Also the registry's minute read, which says who lands by itself, and the
// timer that redraws the Board when a card changes its place by age alone.
'use strict';

const COORD_QUIET_MS = 2 * 60 * 60 * 1000;
// Match the server's STATUS_REQUEST_MS so the page and the server agree when a request expires.
const COORD_ASK_MS = 2 * 60 * 1000;
const ABORT_DECIDE_MS = 7 * 24 * 60 * 60 * 1000;
// Larger setTimeout delays can overflow and fire immediately.
const TIMER_MAX_MS = 2 ** 31 - 1;

// read tells how the last read ended. After a failed one the questions, the link and the status are
// those of the last good answer. A null status time means the coordinator counts as disconnected.
const coord: { read: 'loading' | 'ok' | 'failed'; questions: CoordinatorQuestion[]; link: string | null; statusAt: string | null; requestedAt: string | null; reads: number } = {
  read: 'loading', questions: [], link: null, statusAt: null, requestedAt: null, reads: 0,
};
const cutoffTimer: { id: ReturnType<typeof setTimeout> | null; at: number | null } = { id: null, at: null };
const workspaceReads = { reads: 0, seen: 0 };

// Check the link again before using it as an href. Match chatLink in src/coordinator.ts.
function coordinatorChat(link: unknown): string | null {
  if (typeof link !== 'string') {
    return null;
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch { // Not a URL: the card says in words where to answer.
    return null;
  }
  const ok = url.protocol === 'https:' && url.hostname === 'claude.ai' && url.port === '' && url.username === '' && url.password === '';
  return ok ? url.href : null;
}

// One entry for each ID. A missing time becomes empty, which reads like one that cannot be read.
function coordinatorQuestions(rows: readonly unknown[]): CoordinatorQuestion[] {
  const questions = new Map<string, CoordinatorQuestion>();
  for (const row of rows) {
    if (isRecord(row) && typeof row.id === 'string' && typeof row.text === 'string' && !questions.has(row.id)) {
      questions.set(row.id, { id: row.id, text: row.text, at: typeof row.at === 'string' ? row.at : '' });
    }
  }
  return [...questions.values()];
}

// Only the last request started may update the state, also when it failed.
async function readCoordinator(): Promise<void> {
  coord.reads += 1;
  const read = coord.reads;
  let data: unknown;
  try {
    data = await getJson('api/coordinator');
  } catch { // No answer or not JSON: undefined counts as a failed read below.
    data = undefined;
  }
  if (read !== coord.reads) {
    return;
  }
  if (isRecord(data) && Array.isArray(data.questions)) {
    const status = isRecord(data.status) ? data.status : null;
    coord.read = 'ok';
    coord.questions = coordinatorQuestions(data.questions);
    coord.link = coordinatorChat(data.link);
    coord.statusAt = status !== null && typeof status.at === 'string' ? status.at : null;
    coord.requestedAt = typeof data.status_requested_at === 'string' ? data.status_requested_at : null;
  } else {
    coord.read = 'failed';
  }
  renderBoard();
}

function coordinatorConnected(now: number): boolean {
  const at = Date.parse(coord.statusAt ?? '');
  if (!Number.isFinite(at) || now - at > COORD_QUIET_MS) {
    return false;
  }
  const asked = Date.parse(coord.requestedAt ?? '');
  return !(Number.isFinite(asked) && asked > at && now - asked >= COORD_ASK_MS);
}

const autoLands = (workspace: string): boolean => (state.workspaces ?? []).some((row) => row.name === workspace && row.auto_land === true);

const recentAbort = (job: JobRow, now: number): boolean => job.state === 'aborted' && now - Date.parse(job.updated_at) <= ABORT_DECIDE_MS;

function noteWorkspacesEvent(): void {
  workspaceReads.seen += 1;
}

// Drop this workspace response if a newer request started or a workspaces event arrived.
async function refreshWorkspaces(): Promise<void> {
  workspaceReads.reads += 1;
  const read = workspaceReads.reads;
  const seen = workspaceReads.seen;
  let data: unknown;
  try {
    data = await getJson('api/workspaces');
  } catch { // workspace read failed, so keep the last list until the next tick
    return;
  }
  if (read !== workspaceReads.reads || seen !== workspaceReads.seen || !isRecord(data) || !Array.isArray(data.workspaces)) {
    return;
  }
  state.workspaces = data.workspaces as WorkspaceRow[];
  renderBoard();
}

// Status freshness and recent aborts include the age limit, so redraw 1 ms after it.
// Null means no cutoff ahead.
function nextCutoff(now: number): number | null {
  const times: number[] = [];
  const at = Date.parse(coord.statusAt ?? '');
  if (Number.isFinite(at)) {
    times.push(at + COORD_QUIET_MS + 1);
    const asked = Date.parse(coord.requestedAt ?? '');
    if (Number.isFinite(asked) && asked > at) {
      times.push(asked + COORD_ASK_MS);
    }
  }
  for (const job of state.jobs) {
    const updated = Date.parse(job.updated_at);
    if (job.state === 'aborted' && Number.isFinite(updated)) {
      times.push(updated + ABORT_DECIDE_MS + 1);
    }
  }
  const ahead = times.filter((time) => time > now);
  return ahead.length === 0 ? null : Math.min(...ahead);
}

// now is the time that the Board was drawn for. A cutoff that passed while it was drawn is still
// ahead of it, so the timer fires at once.
function scheduleCutoff(now: number): void {
  const next = nextCutoff(now);
  if (next === cutoffTimer.at) {
    return;
  }
  clearTimeout(cutoffTimer.id ?? undefined);
  cutoffTimer.id = null;
  cutoffTimer.at = next;
  if (next !== null) {
    cutoffTimer.id = setTimeout(() => {
      cutoffTimer.id = null;
      cutoffTimer.at = null;
      renderBoard();
    }, Math.min(TIMER_MAX_MS, Math.max(0, next - Date.now())));
  }
}
