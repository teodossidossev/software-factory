// Pure rules for building Jira worklog calls and interpreting their answers.
// Treat a worklog with an unreadable author as present but never owned.
import { dateOf, MAX_ROW_MINUTES } from './worklog-store.js';

export const LIST_MAX_RESULTS = 100;
const MAX_WALK_DEPTH = 16;
const MAX_WALK_NODES = 100_000;
export const WORKLOG_ID = /^[0-9]{1,20}$/;

export const TOO_MANY = 'too many worklogs that day to check for duplicates';

const MAX_SHOWN_ID_CHARS = 20;

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

interface RowFields {
  id: string;
  issue: string;
  minutes: number;
  comment: string;
  // Jira may have applied the write without confirmation.
  unconfirmed?: boolean | undefined;
}

interface InJira {
  worklogId: string;
  jiraIssue: string;
}

export interface AddRow extends RowFields {
  action: 'add';
  start: string;
}

export interface UpdateRow extends RowFields, InJira {
  action: 'update';
}

export interface DeleteRow extends RowFields, InJira {
  action: 'delete';
}

export interface MoveRow extends RowFields, InJira {
  action: 'move';
  start: string;
}

export type WriteRow = AddRow | UpdateRow | DeleteRow | MoveRow;

// For a duplicate's snapshot, redact Jira's comment if it differs from the row's.
// A failed move marked deleted has lost its old worklog and can retry as an add.
export type RowResult =
  | { row: string; result: 'written'; worklog_id: string }
  | { row: string; result: 'updated'; worklog_id: string }
  | { row: string; result: 'deleted'; worklog_id: string }
  | { row: string; result: 'skipped_duplicate'; worklog_id: string; comment: string }
  | { row: string; result: 'failed'; reason: string; unconfirmed: boolean; deleted?: true };

// An update, delete or move needs a Jira worklog ID held by only one row.
export function refusedBeforeSession(row: WriteRow, holders: ReadonlyMap<string, number>): string | undefined {
  if (row.action === 'add') {
    return undefined;
  }
  if (!WORKLOG_ID.test(row.worklogId)) {
    const shown = Array.from(row.worklogId).slice(0, MAX_SHOWN_ID_CHARS).join('');
    return `worklog id "${shown}" is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand`;
  }
  if ((holders.get(row.worklogId) ?? 0) > 1) {
    return `worklog ${row.worklogId} is held by more than one row of this day, so Approve does not change it: make the change in Jira by hand`;
  }
  return undefined;
}

// Take the larger count per ID so an incomplete held list cannot hide duplicate writes,
// and a complete one does not count the same row twice.
export function holdersOf(rows: readonly WriteRow[], held: readonly string[]): Map<string, number> {
  const count = (ids: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const id of ids) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  };
  const byHeld = count(held);
  const byRows = count(rows.flatMap((row) => (row.action !== 'add' ? [row.worklogId] : [])));
  return new Map([...byHeld, ...byRows].map(([id]) => [id, Math.max(byHeld.get(id) ?? 0, byRows.get(id) ?? 0)]));
}

// Use the worklog hook format. Throws RangeError for invalid minutes.
export function timeSpentOf(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ROW_MINUTES) {
    throw new RangeError(`A worklog's time is 1 to ${MAX_ROW_MINUTES} whole minutes, not ${minutes}.`);
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours > 0 ? `${hours}h` : '', rest > 0 ? `${rest}m` : ''].filter((part) => part !== '').join(' ');
}

const wallClock = (moment: Date): [number, number, number, number, number] =>
  [moment.getFullYear(), moment.getMonth(), moment.getDate(), moment.getHours(), moment.getMinutes()];
const before = (a: readonly number[], b: readonly number[]): boolean => {
  for (const [index, value] of a.entries()) {
    if (value !== b[index]) {
      return value < b[index]!;
    }
  }
  return false;
};

// Use the server time zone and advance skipped local times to the first valid minute.
export function startedMoment(date: string, start: string): Date {
  const day = dateOf(date);
  if (day === undefined || !/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) {
    throw new RangeError(`"${date} ${start}" is not a local date and time.`);
  }
  const wanted: [number, number, number, number, number] = [day.getFullYear(), day.getMonth(), day.getDate(), Number(start.slice(0, 2)), Number(start.slice(3, 5))];
  let moment = new Date(...wanted);
  // Date advances by the size of the DST gap. Walk back to its first valid minute.
  for (let steps = 0; steps < 24 * 60 && !before(wallClock(new Date(moment.getTime() - 60_000)), wanted); steps += 1) {
    moment = new Date(moment.getTime() - 60_000);
  }
  return moment;
}

// Use Jira's offset format, ±HHMM, with the offset at the given date and time.
export function startedOf(date: string, start: string): string {
  const moment = startedMoment(date, start);
  const offset = -moment.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const [year, month, day, hours, minutes] = wallClock(moment);
  return `${pad(year, 4)}-${pad(month + 1)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:00.000${sign}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
}

// Local day bounds in epoch milliseconds, including days that cross a DST change.
export function dayBounds(date: string): { after: number; before: number } {
  const day = dateOf(date);
  if (day === undefined) {
    throw new RangeError(`"${date}" is not a date.`);
  }
  return { after: day.getTime(), before: new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() };
}

const STARTED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/;

// Returns epoch minutes, or undefined if the timestamp cannot be read with an offset.
export function startedMinute(text: string): number | undefined {
  const match = STARTED.exec(text);
  if (match === null) {
    return undefined;
  }
  const [year, month, day, hours, minutes, seconds] = match.slice(1, 7).map((part) => Number(part ?? '0')) as [number, number, number, number, number, number];
  const zone = match[8]!;
  const offset = zone === 'Z' ? 0 : (zone.startsWith('-') ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)));
  const ms = Date.UTC(year, month - 1, day, hours, minutes, seconds) - offset * 60_000;
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 60_000);
}

// Return undefined if the walk exceeds either limit. Never use a partial answer.
export function objectsOf(answer: unknown): Array<Record<string, unknown>> | undefined {
  const found: Array<Record<string, unknown>> = [];
  let nodes = 0;
  let cut = false;
  const visit = (value: unknown, depth: number): void => {
    nodes += 1;
    if (cut || nodes > MAX_WALK_NODES || depth > MAX_WALK_DEPTH) {
      cut = true;
      return;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.startsWith('{') || text.startsWith('[')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch { // invalid JSON text yields no object
          return;
        }
        visit(parsed, depth + 1);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
    } else if (isObject(value)) {
      found.push(value);
      Object.values(value).forEach((item) => visit(item, depth + 1));
    }
  };
  visit(answer, 0);
  return cut ? undefined : found;
}

// Prefer Jira errors over plain text. Return an empty string if neither is readable.
export function messageOf(answer: unknown, objects: ReadonlyArray<Record<string, unknown>> | undefined): string {
  const messages: string[] = [];
  for (const object of objects ?? []) {
    if (Array.isArray(object.errorMessages)) {
      messages.push(...object.errorMessages.filter((item): item is string => typeof item === 'string'));
    }
    if (isObject(object.errors)) {
      messages.push(...Object.entries(object.errors).filter(([, text]) => typeof text === 'string').map(([field, text]) => `${field}: ${String(text)}`));
    }
  }
  if (messages.length > 0) {
    return messages.join('; ');
  }
  const blocks: unknown[] = Array.isArray(answer) ? answer : isObject(answer) && Array.isArray(answer.content) ? answer.content : [answer];
  const texts = blocks.flatMap((block) => (typeof block === 'string' ? [block] : isObject(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []));
  return texts.filter((text) => !/^\s*[[{]/.test(text)).join(' ');
}

const idOf = (value: unknown): string | undefined =>
  (typeof value === 'string' && WORKLOG_ID.test(value)) ? value : (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined);

export function createdWorklogId(answer: unknown): string | undefined {
  for (const object of objectsOf(answer) ?? []) {
    const id = idOf(object.id);
    if (id !== undefined && (typeof object.timeSpentSeconds === 'number' || typeof object.started === 'string' || object.issueId !== undefined)) {
      return id;
    }
  }
  return undefined;
}

const INLINE_NODES = new Set(['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'date', 'status']);

function documentText(node: unknown, depth: number): string | undefined {
  if (!isObject(node) || depth > MAX_WALK_DEPTH) {
    return undefined;
  }
  if (node.type === 'text') {
    return typeof node.text === 'string' ? node.text : undefined;
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }
  const content = node.content ?? (node.type === 'paragraph' ? [] : undefined);
  if (Array.isArray(content)) {
    const parts = content.map((child) => documentText(child, depth + 1));
    if (parts.some((part) => part === undefined)) {
      return undefined;
    }
    return parts.join(content.every((child) => isObject(child) && INLINE_NODES.has(String(child.type))) ? '' : '\n');
  }
  return isObject(node.attrs) && typeof node.attrs.text === 'string' ? node.attrs.text : undefined;
}

// An absent comment is empty text. An unreadable comment is undefined.
export function commentText(comment: unknown): string | undefined {
  if (comment === undefined || comment === null) {
    return '';
  }
  if (typeof comment === 'string') {
    return comment;
  }
  return isObject(comment) && comment.type === 'doc' ? documentText(comment, 0) : undefined;
}

export interface JiraWorklog {
  id: string;
  minute: number;
  // Jira may keep a worklog after a 0h edit.
  seconds: number;
  // Undefined if Jira's comment is unreadable.
  comment: string | undefined;
  // Undefined if Jira's accountId is unreadable.
  author: string | undefined;
}

export type WorklogList = { ok: true; worklogs: JiraWorklog[] } | { ok: false; problem: string };

export const NOT_OWNED = 'the worklog belongs to someone else';
export const OWNER_UNREADABLE = 'could not verify worklog ownership because Jira returned no readable author accountId';

export const isOwned = (worklog: JiraWorklog, accountId: string): boolean => worklog.author !== undefined && worklog.author === accountId;

function ownershipProblem(worklog: JiraWorklog, accountId: string): string | undefined {
  if (isOwned(worklog, accountId)) {
    return undefined;
  }
  return `worklog ${worklog.id} is not changed: ${worklog.author === undefined ? OWNER_UNREADABLE : NOT_OWNED}`;
}

const accountIdOf = (author: unknown): string | undefined =>
  (isObject(author) && typeof author.accountId === 'string' && author.accountId !== '' ? author.accountId : undefined);

// Reject a partial list before deciding that a worklog is absent.
// Keep worklogs at zero seconds so ownership can be checked before treating them as deleted.
export function worklogListOf(answer: unknown): WorklogList {
  const objects = objectsOf(answer);
  const list = objects?.find((object) => Array.isArray(object.worklogs));
  if (list === undefined) {
    const message = messageOf(answer, objects);
    return { ok: false, problem: `Jira's answer holds no worklog list${message !== '' ? `: ${message}` : ''}` };
  }
  const entries = list.worklogs as unknown[];
  const total = list.total;
  if ((typeof total === 'number' && total > entries.length) || list.isLast === false || (typeof list.nextPageToken === 'string' && list.nextPageToken !== '')
    || (typeof total !== 'number' && entries.length >= LIST_MAX_RESULTS)) {
    return { ok: false, problem: TOO_MANY };
  }
  const worklogs: JiraWorklog[] = [];
  for (const entry of entries) {
    const id = isObject(entry) ? idOf(entry.id) : undefined;
    const minute = isObject(entry) && typeof entry.started === 'string' ? startedMinute(entry.started) : undefined;
    const seconds = isObject(entry) ? entry.timeSpentSeconds : undefined;
    if (id === undefined || minute === undefined || typeof seconds !== 'number') {
      return { ok: false, problem: 'Jira\'s worklog list holds a worklog without a readable id, started or timeSpentSeconds' };
    }
    const fields = entry as Record<string, unknown>;
    worklogs.push({ id, minute, seconds, comment: commentText(fields.comment), author: accountIdOf(fields.author) });
  }
  return { ok: true, worklogs };
}

// An edit confirms the worklog by ID and worklog fields, without comparing time or comment.
export function confirmsWorklog(answer: unknown, worklogId: string): boolean {
  return (objectsOf(answer) ?? []).some((object) => idOf(object.id) === worklogId
    && (typeof object.timeSpentSeconds === 'number' || typeof object.started === 'string' || object.issueId !== undefined));
}

// Check ownership before treating a zero-second worklog as missing.
export type UpdateVerdict = { kind: 'problem'; reason: string } | { kind: 'missing'; reason: string } | { kind: 'not_owned'; reason: string } | { kind: 'done' } | { kind: 'needed' };

export function updateVerdict(list: WorklogList, update: { worklogId: string; minutes: number; comment: string }, accountId: string): UpdateVerdict {
  if (!list.ok) {
    return { kind: 'problem', reason: list.problem };
  }
  const worklog = list.worklogs.find((each) => each.id === update.worklogId);
  const notOwned = worklog !== undefined ? ownershipProblem(worklog, accountId) : undefined;
  if (notOwned !== undefined) {
    return { kind: 'not_owned', reason: notOwned };
  }
  if (worklog === undefined || worklog.seconds === 0) {
    return { kind: 'missing', reason: `worklog ${update.worklogId} is not in Jira on this day: delete this row, or put the worklog back in Jira and approve again` };
  }
  return worklog.seconds === update.minutes * 60 && worklog.comment === update.comment ? { kind: 'done' } : { kind: 'needed' };
}

const TOP_KEYS = new Set(['name', 'cloudId', 'inputs']);

// The caller checks the value. Undefined if the key is absent or given twice.
export function cloudIdOf(call: Record<string, unknown>, inputs: Record<string, unknown>): unknown {
  const given = [call, inputs].filter((fields) => Object.hasOwn(fields, 'cloudId'));
  return given.length === 1 ? given[0]!.cloudId : undefined;
}

export function shapeProblem(call: unknown, name: string, keys: ReadonlySet<string> | undefined): string | { call: Record<string, unknown>; inputs: Record<string, unknown> } {
  if (!isObject(call) || call.name !== name) {
    return `this session calls ${name} only through this tool`;
  }
  const extra = Object.keys(call).filter((key) => !TOP_KEYS.has(key));
  if (extra.length > 0) {
    return `the call takes only name, cloudId and inputs, not ${extra.join(', ')}`;
  }
  if (!isObject(call.inputs)) {
    return 'inputs must be an object';
  }
  const unknown = keys === undefined ? [] : Object.keys(call.inputs).filter((key) => !keys.has(key));
  if (unknown.length > 0) {
    return `inputs take only ${[...keys!].join(', ')}, not ${unknown.join(', ')}`;
  }
  return { call, inputs: call.inputs };
}

// The Atlassian tool has no documented worklog delete, so use a 0h edit.
export const DELETE_TIME_SPENT = '0h';
const DELETE_KEYS = new Set(['cloudId', 'issueIdOrKey', 'worklogId', 'timeSpent']);
export const NOT_A_DELETE = 'the arguments do not equal a delete of a row, exactly';

// The caller must validate cloudId separately.
export const isDeleteOf = (inputs: Record<string, unknown>, worklogId: string, issue: string): boolean =>
  Object.keys(inputs).every((key) => DELETE_KEYS.has(key)) && inputs.worklogId === worklogId && inputs.issueIdOrKey === issue && inputs.timeSpent === DELETE_TIME_SPENT;

export function confirmsDelete(answer: unknown, worklogId: string): boolean {
  return (objectsOf(answer) ?? []).some((object) => idOf(object.id) === worklogId && object.timeSpentSeconds === 0);
}

// An absent worklog counts as gone. A zero-second worklog must belong to the user.
export type DeleteVerdict = { kind: 'problem'; reason: string } | { kind: 'gone' } | { kind: 'not_owned'; reason: string } | { kind: 'needed' };

export function deleteVerdict(list: WorklogList, worklogId: string, accountId: string): DeleteVerdict {
  if (!list.ok) {
    return { kind: 'problem', reason: list.problem };
  }
  const worklog = list.worklogs.find((each) => each.id === worklogId);
  if (worklog === undefined) {
    return { kind: 'gone' };
  }
  const notOwned = ownershipProblem(worklog, accountId);
  if (notOwned !== undefined) {
    return { kind: 'not_owned', reason: notOwned };
  }
  return worklog.seconds === 0 ? { kind: 'gone' } : { kind: 'needed' };
}

export interface DeleteFacts {
  worklogId: string;
  issue: string;
  // The edit passed both guards.
  sent: boolean;
  // A read started after this answer was recorded can also confirm the edit.
  answer: { confirmed: boolean; message: string } | undefined;
  list: WorklogList | undefined;
  accountId: string;
  // Fallback reason if the read gives no failure reason and the edit was never sent.
  blocker: string | undefined;
  unconfirmedBefore: boolean;
}

export type DeleteOutcome = { done: true } | { done: false; reason: string; unconfirmed: boolean };

// A sent edit requires confirmation from its answer or a read made after the answer.
// Without a sent edit, a read can establish that the worklog is gone or disprove an earlier delete.
// Read and ownership errors take precedence over the stored blocker.
export function deleteOutcome(facts: DeleteFacts): DeleteOutcome {
  const { worklogId, issue, answer } = facts;
  if (facts.sent) {
    if (answer?.confirmed === true) {
      return { done: true };
    }
    const detail = answer === undefined ? 'no answer was recorded' : answer.message !== '' ? `Jira answered: ${answer.message}` : `its answer does not show worklog ${worklogId} at 0 seconds`;
    return {
      done: false, unconfirmed: true,
      reason: `unconfirmed: the delete was sent, but ${detail}. Approve again: the retry reads Jira first. If Jira refuses the 0h edit again, delete worklog ${worklogId} of ${issue} in Jira by hand, then approve again.`,
    };
  }
  const verdict = facts.list !== undefined ? deleteVerdict(facts.list, worklogId, facts.accountId) : undefined;
  if (verdict?.kind === 'gone') {
    return { done: true };
  }
  const reason = verdict?.kind === 'problem' || verdict?.kind === 'not_owned' ? verdict.reason : facts.blocker ?? 'not deleted: the session ended without a delete of it that passed the checks';
  return { done: false, reason, unconfirmed: facts.unconfirmedBefore && verdict?.kind !== 'needed' };
}

export function deleteResult(row: DeleteRow, outcome: DeleteOutcome): RowResult {
  return outcome.done ? { row: row.id, result: 'deleted', worklog_id: row.worklogId } : { row: row.id, result: 'failed', reason: outcome.reason, unconfirmed: outcome.unconfirmed };
}

// Decide the add only after the delete is confirmed or the old worklog is shown gone.
export function moveResult(row: MoveRow, outcome: DeleteOutcome, added: () => RowResult): RowResult {
  if (!outcome.done) {
    return { row: row.id, result: 'failed', reason: outcome.reason, unconfirmed: outcome.unconfirmed };
  }
  const result = added();
  return result.result === 'failed' ? { ...result, deleted: true } : result;
}
