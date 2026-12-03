// The pure rules of the worklog's writes to Jira (src/worklog-jira.ts): the values a write passes
// (Jira's timeSpent and started of a row, the day's bounds for the read), the reading of the
// tools' answers (the worklog a write created, Jira's messages, a read's worklog list, a comment
// as plain text), an answer's confirmation of an update, and the read's verdict on the worklog an
// update changes.
import { dateOf, MAX_ROW_MINUTES } from './worklog-store.js';

export const LIST_MAX_RESULTS = 100;
// The bounds of the walk through one tool answer: deeper or larger answers are not read.
const MAX_WALK_DEPTH = 16;
const MAX_WALK_NODES = 100_000;
export const WORKLOG_ID = /^[0-9]{1,20}$/;

export const TOO_MANY = 'too many worklogs that day to check for duplicates';

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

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
  seconds: number;
  // Its comment as plain text; undefined when its form cannot be read.
  comment: string | undefined;
}

export type WorklogList = { ok: true; worklogs: JiraWorklog[] } | { ok: false; problem: string };

// The worklog list of a read's answer: every worklog with its id, started minute, seconds and
// comment; a list that shows more worklogs than it holds, or one the factory cannot read whole, is a
// problem.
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
    worklogs.push({ id, minute, seconds, comment: commentText((entry as Record<string, unknown>).comment) });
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
// (no call), the worklog missing (no call), the worklog already with the row's time and comment
// (done, no call), or the update needed.
export type UpdateVerdict = { kind: 'problem'; reason: string } | { kind: 'missing'; reason: string } | { kind: 'done' } | { kind: 'needed' };

export function updateVerdict(list: WorklogList, update: { worklogId: string; minutes: number; comment: string }): UpdateVerdict {
  if (!list.ok) {
    return { kind: 'problem', reason: list.problem };
  }
  const worklog = list.worklogs.find((each) => each.id === update.worklogId);
  if (worklog === undefined) {
    return { kind: 'missing', reason: `worklog ${update.worklogId} is not in Jira on this day: delete this row, or put the worklog back in Jira and approve again` };
  }
  return worklog.seconds === update.minutes * 60 && worklog.comment === update.comment ? { kind: 'done' } : { kind: 'needed' };
}
