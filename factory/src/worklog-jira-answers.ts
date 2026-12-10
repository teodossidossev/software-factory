// The pure rules of the worklog's writes to Jira (src/worklog-jira.ts): the rows to write and the
// checks that fail an update, delete or move before the session, the values a write passes
// (Jira's timeSpent and started of a row, the day's bounds for the read), the reading of the
// tools' answers (the worklog a write created, Jira's messages, a read's worklog list with each
// worklog's author, those of 0 seconds included, a comment as plain text), whether the user owns a
// worklog of the list (its author's accountId is exactly the configured jira_account_id; one
// without a readable accountId is unreadable, neither owned nor absent), an answer's confirmation
// of an update or a delete, the read's verdict on the worklog an update or a delete changes (only
// an owned one is changed, or counts as already updated or deleted), the calls' shapes (a delete's
// 0h edit among them), a delete's outcome (a delete row's, or a move's first call), and the results
// of a delete row and of a move (its delete's outcome, then its add's result).
import { dateOf, MAX_ROW_MINUTES } from './worklog-store.js';

export const LIST_MAX_RESULTS = 100;
// The bounds of the walk through one tool answer: deeper or larger answers are not read.
const MAX_WALK_DEPTH = 16;
const MAX_WALK_NODES = 100_000;
export const WORKLOG_ID = /^[0-9]{1,20}$/;

export const TOO_MANY = 'too many worklogs that day to check for duplicates';

// The characters of a worklog id a reason shows.
const MAX_SHOWN_ID_CHARS = 20;

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// ---------- The rows to write ----------

interface RowFields {
  id: string;
  issue: string;
  minutes: number;
  comment: string;
  // An earlier approval left its write unconfirmed: Jira may hold it already (an add's or a move's
  // sent issue, time and start; an update's or a delete's unsure snapshot).
  unconfirmed?: boolean | undefined;
}

// A row in Jira: its snapshot's worklog id and issue (the worklog an update, delete or move changes).
interface InJira {
  worklogId: string;
  jiraIssue: string;
}

// One added row of the day to write: its id, issue, minutes, comment and computed start (HH:MM).
export interface AddRow extends RowFields {
  action: 'add';
  start: string;
}

// One row in Jira whose time or comment changed: the row's minutes and comment (its start is never sent).
export interface UpdateRow extends RowFields, InJira {
  action: 'update';
}

// One deleted row in Jira: its worklog is edited to 0h.
export interface DeleteRow extends RowFields, InJira {
  action: 'delete';
}

// One row in Jira moved to another issue: its worklog deleted, then the row added on its issue as an
// add (its issue, minutes, comment and start as the day shows them).
export interface MoveRow extends RowFields, InJira {
  action: 'move';
  start: string;
}

export type WriteRow = AddRow | UpdateRow | DeleteRow | MoveRow;

// One row's result. A skipped duplicate carries the comment Jira has for the matched worklog
// (redacted): its snapshot. An updated or deleted row carries its worklog's id. A failed row says
// whether Jira may hold its write all the same (unconfirmed): sent without a confirmation in this
// session, or unconfirmed before and not checked by this session's read; a failed move whose old
// worklog is gone says deleted.
export type RowResult =
  | { row: string; result: 'written'; worklog_id: string }
  | { row: string; result: 'updated'; worklog_id: string }
  | { row: string; result: 'deleted'; worklog_id: string }
  | { row: string; result: 'skipped_duplicate'; worklog_id: string; comment: string }
  | { row: string; result: 'failed'; reason: string; unconfirmed: boolean; deleted?: true };

// The refusal of an update, delete or move that is never sent: its snapshot's worklog id is not a
// Jira id (digits only), or another row of the day holds that worklog too (two rows cannot both be
// what one worklog holds). Undefined for any other row.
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

// How many rows hold each worklog id: the day's rows (held) or the updates, deletes and moves
// sent, whichever counts more, so a caller's held list that leaves them out still shows two of
// them on one worklog.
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

// ---------- The values a write passes ----------

// Jira's timeSpent of whole minutes, 1 to 720: "<H>h", "<M>m" or "<H>h <M>m", no leading zero
// (the form the worklog hook template accepts); RangeError outside the bounds.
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

// The moment of a local date (YYYY-MM-DD) and start (HH:MM) in sf serve's zone; a start inside the
// time a DST change skips is the first valid minute after it.
export function startedMoment(date: string, start: string): Date {
  const day = dateOf(date);
  if (day === undefined || !/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) {
    throw new RangeError(`"${date} ${start}" is not a local date and time.`);
  }
  const wanted: [number, number, number, number, number] = [day.getFullYear(), day.getMonth(), day.getDate(), Number(start.slice(0, 2)), Number(start.slice(3, 5))];
  let moment = new Date(...wanted);
  // Inside a skipped stretch the engine moves forward by its length: step back to its first minute.
  for (let steps = 0; steps < 24 * 60 && !before(wallClock(new Date(moment.getTime() - 60_000)), wanted); steps += 1) {
    moment = new Date(moment.getTime() - 60_000);
  }
  return moment;
}

// Jira's started of the local date and start: YYYY-MM-DDTHH:mm:ss.000±HHMM, the offset the zone
// has at that local date and time.
export function startedOf(date: string, start: string): string {
  const moment = startedMoment(date, start);
  const offset = -moment.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const [year, month, day, hours, minutes] = wallClock(moment);
  return `${pad(year, 4)}-${pad(month + 1)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:00.000${sign}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
}

// The day's local start and the next day's, in epoch milliseconds: the read's bounds.
export function dayBounds(date: string): { after: number; before: number } {
  const day = dateOf(date);
  if (day === undefined) {
    throw new RangeError(`"${date}" is not a date.`);
  }
  return { after: day.getTime(), before: new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() };
}

const STARTED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/;

// The minute (epoch minutes) of a started as Jira gives it, with its offset; undefined without one.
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

// ---------- Reading the tools' answers ----------

// Every object in a tool's answer, depth first, its JSON texts parsed; undefined when the answer
// is deeper or larger than the walk reads (then nothing is decided from it).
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
        } catch { // a text that only looks like JSON: no object in it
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

// Jira's error messages in an answer (errorMessages, errors), else its plain texts; "" without any.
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

// The worklog a write created: an object with an id and the worklog's own fields.
export function createdWorklogId(answer: unknown): string | undefined {
  for (const object of objectsOf(answer) ?? []) {
    const id = idOf(object.id);
    if (id !== undefined && (typeof object.timeSpentSeconds === 'number' || typeof object.started === 'string' || object.issueId !== undefined)) {
      return id;
    }
  }
  return undefined;
}

// The inline nodes of a Jira document: joined without a line break.
const INLINE_NODES = new Set(['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'date', 'status']);

// The plain text of one node of a Jira document (ADF); undefined for a node the factory cannot read.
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

// A worklog's comment as plain text: "" without one, a text as it is, a Jira document (ADF) with
// each block on its own line and a hard break as a new line; undefined for any other form.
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
  // 0 for a deleted worklog (Approve deletes by an edit to 0h, which Jira may keep).
  seconds: number;
  // Its comment as plain text; undefined when its form cannot be read.
  comment: string | undefined;
  // Its author's accountId exactly as Jira gives it; undefined when missing, empty or not a string.
  author: string | undefined;
}

export type WorklogList = { ok: true; worklogs: JiraWorklog[] } | { ok: false; problem: string };

export const NOT_OWNED = 'the worklog belongs to someone else';
export const OWNER_UNREADABLE = 'could not verify worklog ownership because Jira returned no readable author accountId';

// Whether the user owns the worklog: its author's accountId is exactly the configured one.
export const isOwned = (worklog: JiraWorklog, accountId: string): boolean => worklog.author !== undefined && worklog.author === accountId;

// Why the factory does not change a worklog of the list: its author is someone else, or cannot be
// read; undefined when the user owns it.
function ownershipProblem(worklog: JiraWorklog, accountId: string): string | undefined {
  if (isOwned(worklog, accountId)) {
    return undefined;
  }
  return `worklog ${worklog.id} is not changed: ${worklog.author === undefined ? OWNER_UNREADABLE : NOT_OWNED}`;
}

const accountIdOf = (author: unknown): string | undefined =>
  (isObject(author) && typeof author.accountId === 'string' && author.accountId !== '' ? author.accountId : undefined);

// The worklog list of a read's answer: every worklog with its id, started minute, seconds (0 for a
// deleted one, kept so its owner can be checked), comment and author; a list that shows more
// worklogs than it holds, or one the factory cannot read whole, is a problem. An unreadable author
// is no problem of the list: the worklog stays, unreadable, so it is never taken for absent.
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

// ---------- Updates ----------

// Whether an edit's answer confirms it: the answer holds the worklog with that id (an object with
// the id and the worklog's own fields, as createdWorklogId reads one).
export function confirmsWorklog(answer: unknown, worklogId: string): boolean {
  return (objectsOf(answer) ?? []).some((object) => idOf(object.id) === worklogId
    && (typeof object.timeSpentSeconds === 'number' || typeof object.started === 'string' || object.issueId !== undefined));
}

// What the issue's read of the day shows for the worklog an update changes: a problem of the read
// (no call), the worklog missing (not shown, or the user's at 0 seconds: no call), the worklog not
// the user's (someone else's, or its author unreadable, also at 0 seconds: no call, and never
// done), the worklog already with the row's time and comment (done, no call), or the update needed.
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

// ---------- The calls' shapes ----------

const TOP_KEYS = new Set(['name', 'cloudId', 'inputs']);

// The cloudId of a call: given exactly once (top level or inputs) and a string; else undefined.
export function cloudIdOf(call: Record<string, unknown>, inputs: Record<string, unknown>): unknown {
  const given = [call, inputs].filter((fields) => Object.hasOwn(fields, 'cloudId'));
  return given.length === 1 ? given[0]!.cloudId : undefined;
}

// The call and its inputs when the call is the operation with only the top-level keys and (when
// keys are given) only those inputs; else why not.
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

// ---------- Deletes (an edit of the worklog to 0h) and moves (a delete, then an add) ----------

// The timeSpent of a delete: no delete operation is documented, so a delete edits the worklog to 0h.
export const DELETE_TIME_SPENT = '0h';
const DELETE_KEYS = new Set(['cloudId', 'issueIdOrKey', 'worklogId', 'timeSpent']);
export const NOT_A_DELETE = 'the arguments do not equal a delete of a row, exactly';

// Whether the inputs of a call (its cloudId checked by the caller) are exactly the delete of that
// worklog of that issue: issueIdOrKey, worklogId and timeSpent "0h", nothing else but cloudId.
export const isDeleteOf = (inputs: Record<string, unknown>, worklogId: string, issue: string): boolean =>
  Object.keys(inputs).every((key) => DELETE_KEYS.has(key)) && inputs.worklogId === worklogId && inputs.issueIdOrKey === issue && inputs.timeSpent === DELETE_TIME_SPENT;

// Whether a 0h edit's answer confirms the delete: it holds the worklog with that id at 0 seconds.
export function confirmsDelete(answer: unknown, worklogId: string): boolean {
  return (objectsOf(answer) ?? []).some((object) => idOf(object.id) === worklogId && object.timeSpentSeconds === 0);
}

// What the issue's read of the day shows for the worklog a delete edits to 0h: a problem of the
// read (no call), the worklog gone (not shown, or the user's at 0 seconds: done, no call), the
// worklog not the user's (someone else's, or its author unreadable, also at 0 seconds: no call,
// and never done), or the delete needed.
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

// What one session did and saw for a row's delete (a delete row's call, or a move's first call).
export interface DeleteFacts {
  worklogId: string;
  // The snapshot's issue, the one the worklog is on.
  issue: string;
  // The 0h edit passed both guards.
  sent: boolean;
  // Its recorded answer: whether it, or a read of the issue made after it, confirms the delete,
  // and Jira's message when it holds one.
  answer: { confirmed: boolean; message: string } | undefined;
  // The issue's latest read in this session, and the user's accountId its worklog must have.
  list: WorklogList | undefined;
  accountId: string;
  // Why the edit was not sent: the hook's refusal, a read's problem, the session's failure or the
  // factory's refusal, the first of them; undefined without one.
  blocker: string | undefined;
  // An earlier approval left the delete (or the move) unconfirmed.
  unconfirmedBefore: boolean;
}

export type DeleteOutcome = { done: true } | { done: false; reason: string; unconfirmed: boolean };

// A delete's outcome from the recorded answer and the read alone: a sent edit is done when its
// answer or a read after it confirms it, else unconfirmed (Jira may hold it); an edit not sent is
// done when the read shows the worklog gone, else failed with the read's problem, the worklog not
// being the user's (also when the session never tried the edit) or the blocker. A failed delete
// not sent is unconfirmed only when it was so before and the read does not show the user's
// worklog still there with more than 0 seconds.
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

// A delete row's result: deleted with its worklog's id once its delete is done, else failed with
// the delete's reason and unconfirmed.
export function deleteResult(row: DeleteRow, outcome: DeleteOutcome): RowResult {
  return outcome.done ? { row: row.id, result: 'deleted', worklog_id: row.worklogId } : { row: row.id, result: 'failed', reason: outcome.reason, unconfirmed: outcome.unconfirmed };
}

// A move's result: a delete, then an add. While its delete is not done, the add is not decided
// and the move fails with the delete's reason and unconfirmed (it keeps its snapshot); once the
// delete is done, the move takes its add's result (added, asked only then), a failed one with
// deleted, so the row becomes an add.
export function moveResult(row: MoveRow, outcome: DeleteOutcome, added: () => RowResult): RowResult {
  if (!outcome.done) {
    return { row: row.id, result: 'failed', reason: outcome.reason, unconfirmed: outcome.unconfirmed };
  }
  const result = added();
  return result.result === 'failed' ? { ...result, deleted: true } : result;
}
