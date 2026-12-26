// Stores worklog days in <state dir>/worklog/<YYYY-MM-DD>.json and enablement in meta.json.
// Files are strict JSON with atomic 0600 writes. Use serial for a check and its dependent write.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { DIGEST_TIME_PATTERN } from './registry.js';

export const WORKLOG_DIR = 'worklog';
export const META_FILE = 'meta.json';
// Retention in local calendar days.
export const KEEP_CLOSED_DAYS = 60;
export const MAX_ROW_MINUTES = 720;
export const MAX_COMMENT_CHARS = 500;
export const MAX_LABEL_CHARS = 200;
export const MAX_NOTE_CHARS = 2000;
export const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const ROW_KINDS = ['task', 'meeting'] as const;
export const ORIGINS = ['proposed', 'jira', 'added', 'left_out'] as const;
// approved is a closed state. logging marks an approval with writes in progress.
export const DAY_STATES = ['proposing', 'failed', 'pending', 'approved', 'logging', 'partly_logged', 'logged', 'dismissed'] as const;
export const DISMISS_REASONS = ['vacation', 'by_hand', 'other'] as const;
export const MEETING_STATUSES = ['logged', 'declined', 'not_logged'] as const;
export type DayState = (typeof DAY_STATES)[number];
export type DismissReason = (typeof DISMISS_REASONS)[number];
export type RowAction = 'add' | 'update' | 'move' | 'delete' | null;
export const OPEN_STATES: readonly DayState[] = ['pending', 'failed', 'partly_logged'];
export const RUN_STATES: readonly DayState[] = ['pending', 'failed'];
export const APPROVE_STATES: readonly DayState[] = ['pending', 'partly_logged'];
export const CLOSED_STATES: readonly DayState[] = ['approved', 'logged', 'dismissed'];

const DAY_MS = 86_400_000;
const pad = (value: number): string => String(value).padStart(2, '0');

export const localDate = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// Returns the local start of the date, or undefined for an invalid calendar date.
export function dateOf(text: string): Date | undefined {
  if (!DATE_PATTERN.test(text)) {
    return undefined;
  }
  const [year, month, day] = text.split('-').map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  return localDate(date) === text ? date : undefined;
}

export const isWorkday = (date: Date): boolean => date.getDay() !== 0 && date.getDay() !== 6;

export function workdayBefore(date: Date, count = 1): Date {
  let day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  for (let left = count; left > 0;) {
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1);
    if (isWorkday(day)) {
      left -= 1;
    }
  }
  return day;
}

// Whole local calendar days, including across DST changes.
export const daysBetween = (a: Date, b: Date): number => Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);

const dayDate = z.string().refine((text) => dateOf(text) !== undefined, 'must be a date YYYY-MM-DD');
const issueKey = z.string().regex(ISSUE_KEY_PATTERN, 'must be a Jira issue key such as ABC-1');
const rowMinutes = z.number().int().min(1).max(MAX_ROW_MINUTES);
const comment = z.string().max(MAX_COMMENT_CHARS);
const kind = z.enum(ROW_KINDS);
const clock = z.string().regex(DIGEST_TIME_PATTERN, 'must be HH:MM (00:00 to 23:59)');
const worklogId = z.string();
const label = z.string().max(MAX_LABEL_CHARS);

const PROPOSAL_ROW = z.strictObject({ issue: issueKey, minutes: rowMinutes, comment, kind, started: clock.optional(), worklog_id: worklogId.optional() });
const LEFT_OUT = z.strictObject({ label, reason: label, issue: issueKey.optional(), minutes: rowMinutes.optional(), comment: comment.optional(), kind: kind.optional() });
const MEETING = z.strictObject({ start: clock, end: clock, title: label, issue: issueKey.optional(), status: z.enum(MEETING_STATUSES).optional() });

// The proposal command writes exactly one JSON document to stdout.
export const PROPOSAL = z.strictObject({
  version: z.literal(1),
  date: dayDate,
  rows: z.array(PROPOSAL_ROW),
  left_out: z.array(LEFT_OUT),
  meetings: z.array(MEETING),
  note: z.string().max(MAX_NOTE_CHARS).optional(),
});
export type Proposal = z.infer<typeof PROPOSAL>;
export type ProposalRow = z.infer<typeof PROPOSAL_ROW>;
export type LeftOut = z.infer<typeof LEFT_OUT>;

// An unsure snapshot may differ from Jira after an interrupted or unconfirmed write.
// It keeps an action even if the row matches the snapshot.
const JIRA = z.strictObject({ issue: issueKey, minutes: rowMinutes, comment, worklog_id: worklogId, unsure: z.literal(true).optional() });
const SENT = z.strictObject({ issue: issueKey, minutes: rowMinutes, start: clock });
const ROW = z.strictObject({
  id: z.string().regex(/^r[1-9]\d*$/),
  origin: z.enum(ORIGINS),
  issue: issueKey, minutes: rowMinutes, comment, kind, started: clock.optional(),
  edited: z.boolean(),
  jira: JIRA.nullable(),
  deleted: z.boolean(),
  // Null until an approval records a result for the row.
  result: z.enum(['logged', 'failed']).nullable(),
  reason: z.string().nullable(),
  // Saved issue, time and start for finding a possibly applied add or move in Jira.
  unconfirmed: SENT.optional(),
});
export type Row = z.infer<typeof ROW>;

const DAY = z.strictObject({
  version: z.literal(1),
  date: dayDate,
  state: z.enum(DAY_STATES),
  proposal: z.strictObject({
    rows: z.array(PROPOSAL_ROW), left_out: z.array(LEFT_OUT), meetings: z.array(MEETING), note: z.string().nullable(), proposed_at: z.iso.datetime(),
  }).nullable(),
  rows: z.array(ROW),
  left_out: z.array(LEFT_OUT),
  next_id: z.number().int().min(1),
  dismiss_reason: z.enum(DISMISS_REASONS).nullable(),
  failure: z.strictObject({ reason: z.string(), log: z.string() }).nullable(),
  // Keeps stderr and exit even on success. Null until a run has recorded a log.
  run_log: z.string().nullable(),
  run_started_at: z.iso.datetime().nullable(),
  // Keep edits for rule review and so the dashboard can compare fields with their original values.
  corrections: z.array(z.strictObject({ before: ROW.nullable(), after: ROW.nullable(), at: z.iso.datetime() })),
  updated_at: z.iso.datetime(),
});
export type Day = z.infer<typeof DAY>;

const META = z.strictObject({ on_since: dayDate, seen_off: z.boolean() });
export type Meta = z.infer<typeof META>;

export function newDay(date: string, now: Date): Day {
  return {
    version: 1, date, state: 'proposing', proposal: null, rows: [], left_out: [], next_id: 1, dismiss_reason: null,
    failure: null, run_log: null, run_started_at: now.toISOString(), corrections: [], updated_at: now.toISOString(),
  };
}

export function rowAction(row: Row): RowAction {
  if (row.jira === null) {
    return 'add';
  }
  if (row.deleted) {
    return 'delete';
  }
  if (row.issue !== row.jira.issue) {
    return 'move';
  }
  return row.minutes !== row.jira.minutes || row.comment !== row.jira.comment || row.jira.unsure === true ? 'update' : null;
}

const minuteOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const timeOf = (minute: number): string => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
const DAY_START = 9 * 60;
const DAY_END = 24 * 60;

// Compute derived starts on read. Deleted rows get null and explicit starts stay fixed.
// Rows without starts queue from 09:00 around timed meetings. If a row cannot finish by midnight,
// place it against the last gap's end, allowing overlap.
export function startTimes(rows: readonly Row[]): Array<string | null> {
  const blocked = rows.filter((row) => !row.deleted && row.kind === 'meeting' && row.started !== undefined)
    .map((row) => ({ from: minuteOf(row.started!), to: minuteOf(row.started!) + row.minutes }))
    .sort((a, b) => a.from - b.from);
  let lastGapEnd = DAY_END;
  for (const interval of [...blocked].reverse()) {
    if (interval.to >= lastGapEnd && interval.from < lastGapEnd) {
      lastGapEnd = interval.from;
    }
  }
  let cursor = DAY_START;
  return rows.map((row) => {
    if (row.deleted) {
      return null;
    }
    if (row.started !== undefined) {
      return row.started;
    }
    let start = cursor;
    for (let moved = true; moved;) {
      moved = false;
      for (const interval of blocked) {
        if (start < interval.to && start + row.minutes > interval.from) {
          start = interval.to;
          moved = true;
        }
      }
    }
    if (start + row.minutes > DAY_END) {
      return timeOf(Math.max(0, lastGapEnd - row.minutes));
    }
    cursor = start + row.minutes;
    return timeOf(start);
  });
}

export const totalMinutes = (day: Day): number => day.rows.filter((row) => !row.deleted).reduce((sum, row) => sum + row.minutes, 0);

export type DayView = Omit<Day, 'rows'> & { rows: Array<Row & { action: RowAction; start: string | null }>; total_minutes: number };
export function dayView(day: Day): DayView {
  const starts = startTimes(day.rows);
  return { ...day, rows: day.rows.map((row, index) => ({ ...row, action: rowAction(row), start: starts[index]! })), total_minutes: totalMinutes(day) };
}

// The request schema checks keys. Validate the field values here.
export interface RowEdit {
  id?: unknown;
  issue?: unknown;
  minutes?: unknown;
  comment?: unknown;
  kind?: unknown;
  deleted?: unknown;
  from_left_out?: unknown;
}

interface CheckedRow {
  id: string | undefined;
  issue: string;
  minutes: number;
  comment: string;
  kind: Row['kind'];
  deleted: boolean;
  from_left_out: number | undefined;
}

const invalidRow = (index: number, field: string, message: string): FactoryError =>
  new FactoryError('invalid_row', `Row ${index + 1} (${field}): ${message}`);

const unconfirmedRow = (row: Row, keeps: string): FactoryError =>
  new FactoryError('invalid_row', `Row ${row.id} (${row.unconfirmed?.issue ?? row.issue}) may already be in Jira: its write was not confirmed. Until approve runs again and checks Jira for it, the row ${keeps}.`);

function checkRow(edit: RowEdit, index: number): CheckedRow {
  const { id, issue, minutes, comment: text, kind: rowKind, deleted, from_left_out: from } = edit;
  if (id !== undefined && typeof id !== 'string') {
    throw invalidRow(index, 'id', 'the id must be a string, the id of a row of the day.');
  }
  if (typeof issue !== 'string' || !ISSUE_KEY_PATTERN.test(issue)) {
    throw invalidRow(index, 'issue', `${typeof issue === 'string' ? `"${issue.slice(0, 40)}"` : 'the value'} is not a Jira issue key such as ABC-1.`);
  }
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_ROW_MINUTES) {
    throw invalidRow(index, 'minutes', `the time must be a whole number of minutes from 1 to ${MAX_ROW_MINUTES}.`);
  }
  if (typeof text !== 'string' || text.length > MAX_COMMENT_CHARS) {
    throw invalidRow(index, 'comment', `the comment must be a text of at most ${MAX_COMMENT_CHARS} characters.`);
  }
  if (typeof rowKind !== 'string' || !(ROW_KINDS as readonly string[]).includes(rowKind)) {
    throw invalidRow(index, 'kind', `the kind must be ${ROW_KINDS.join(' or ')}.`);
  }
  if (deleted !== undefined && typeof deleted !== 'boolean') {
    throw invalidRow(index, 'deleted', 'deleted must be true or false.');
  }
  if (from !== undefined && typeof from !== 'number') {
    throw invalidRow(index, 'from_left_out', 'from_left_out must be the number of a left out item, from 0.');
  }
  return { id, issue, minutes, comment: text, kind: rowKind as Row['kind'], deleted: deleted === true, from_left_out: from };
}

const sameRow = (a: Row, b: Row): boolean => a.issue === b.issue && a.minutes === b.minutes && a.comment === b.comment && a.kind === b.kind && a.deleted === b.deleted;

// Apply a full replacement list. Keep Jira rows and mark them deleted to request a delete.
// Keep unconfirmed rows too so the next approval can look for their writes in Jira.
// from_left_out is a zero-based index into the day's left-out items.
export function applyRowEdits(day: Day, edits: readonly RowEdit[], now: Date): Day {
  const at = now.toISOString();
  const byId = new Map(day.rows.map((row) => [row.id, row]));
  const seen = new Set<string>();
  const usedLeftOut = new Set<number>();
  const rows: Row[] = [];
  const corrections: Day['corrections'] = [];
  let nextId = day.next_id;
  edits.forEach((given, index) => {
    const edit = checkRow(given, index);
    const fields = { issue: edit.issue, minutes: edit.minutes, comment: edit.comment, kind: edit.kind };
    if (edit.id === undefined) {
      const from = edit.from_left_out;
      if (from !== undefined && (!Number.isInteger(from) || from < 0 || from >= day.left_out.length || usedLeftOut.has(from))) {
        throw invalidRow(index, 'from_left_out', `there is no left out item ${from} to use (the day has ${day.left_out.length}, each used once).`);
      }
      if (edit.deleted) {
        return;
      }
      if (from !== undefined) {
        usedLeftOut.add(from);
      }
      const row: Row = { id: `r${nextId}`, origin: from !== undefined ? 'left_out' : 'added', ...fields, edited: true, jira: null, deleted: false, result: null, reason: null };
      nextId += 1;
      rows.push(row);
      corrections.push({ before: null, after: row, at });
      return;
    }
    const before = byId.get(edit.id);
    if (before === undefined || seen.has(edit.id)) {
      throw invalidRow(index, 'id', `${before === undefined ? 'there is no row' : 'the list holds twice the row'} "${edit.id.slice(0, 20)}".`);
    }
    if (edit.from_left_out !== undefined) {
      throw invalidRow(index, 'from_left_out', 'only a new row (without id) is made of a left out item.');
    }
    seen.add(edit.id);
    if (before.jira === null && edit.deleted) {
      if (before.unconfirmed !== undefined) {
        throw unconfirmedRow(before, 'is not deleted');
      }
      corrections.push({ before, after: null, at });
      return;
    }
    const after: Row = { ...before, ...fields, deleted: before.jira !== null && edit.deleted };
    if (sameRow(before, after)) {
      rows.push(before);
      return;
    }
    after.edited = true;
    rows.push(after);
    corrections.push({ before, after, at });
  });
  for (const row of day.rows) {
    if (seen.has(row.id)) {
      continue;
    }
    if (row.jira !== null) {
      throw new FactoryError('invalid_row', `Row ${row.id} (${row.issue}) is in Jira: send it with "deleted": true instead of leaving it out.`);
    }
    if (row.unconfirmed !== undefined) {
      throw unconfirmedRow(row, 'is not left out');
    }
    corrections.push({ before: row, after: null, at });
  }
  // Keep the saved issue, time and start so a retry can find the write in Jira.
  // An edit to another row can move this start too, so check the full list.
  const starts = startTimes(rows);
  rows.forEach((row, index) => {
    const sent = row.unconfirmed;
    if (sent !== undefined && (row.issue !== sent.issue || row.minutes !== sent.minutes || starts[index] !== sent.start)) {
      const moved = starts[index] !== sent.start ? `, which this list moves to ${starts[index] ?? 'none'}` : '';
      throw unconfirmedRow(row, `keeps its issue ${sent.issue}, its time of ${sent.minutes} minutes and its start ${sent.start}${moved}`);
    }
  });
  return {
    ...day, rows, next_id: nextId, left_out: day.left_out.filter((_item, index) => !usedLeftOut.has(index)),
    corrections: [...day.corrections, ...corrections], updated_at: at,
  };
}

function proposedRow(row: ProposalRow, id: string): Row {
  const { worklog_id: worklogId, ...fields } = row;
  return {
    id, origin: worklogId !== undefined ? 'jira' : 'proposed', ...fields, edited: false,
    jira: worklogId !== undefined ? { issue: row.issue, minutes: row.minutes, comment: row.comment, worklog_id: worklogId } : null,
    deleted: false, result: null, reason: null,
  };
}

// Keep user edits and Jira rows on regeneration. A matching worklog refreshes the snapshot
// without clearing unsure, and an explicit Jira start takes precedence over user edits.
export function withProposal(day: Day, proposal: Proposal, now: Date): Day {
  let nextId = day.next_id;
  const kept = day.rows.filter((row) => row.edited || row.origin === 'added' || row.origin === 'left_out' || row.jira !== null).map((row) => ({ ...row }));
  const fresh: Row[] = [];
  for (const row of proposal.rows) {
    const match = row.worklog_id === undefined ? undefined : kept.find((each) => each.jira?.worklog_id === row.worklog_id);
    if (match !== undefined) {
      match.jira = { issue: row.issue, minutes: row.minutes, comment: row.comment, worklog_id: row.worklog_id!, ...(match.jira?.unsure === true ? { unsure: true as const } : {}) };
      if (row.started !== undefined) {
        match.started = row.started;
      }
      if (!match.edited) {
        Object.assign(match, { issue: row.issue, minutes: row.minutes, comment: row.comment, kind: row.kind });
      }
      continue;
    }
    fresh.push(proposedRow(row, `r${nextId}`));
    nextId += 1;
  }
  return {
    ...day, state: 'pending',
    proposal: { rows: proposal.rows, left_out: proposal.left_out, meetings: proposal.meetings, note: proposal.note ?? null, proposed_at: now.toISOString() },
    rows: [...kept, ...fresh], left_out: proposal.left_out, next_id: nextId, failure: null, run_started_at: null, updated_at: now.toISOString(),
  };
}

export const INTERRUPTED = 'interrupted: sf serve stopped while the worklogs were written. Approve again: the retry checks Jira for them first.';

export const WRITTEN_ACTIONS: readonly RowAction[] = ['add', 'update', 'delete', 'move'];

// A duplicate carries the matched worklog's comment. A failed write marked unconfirmed may
// have reached Jira. A failed move marked deleted can retry as an add.
export type WrittenRow =
  | { row: string; worklog_id: string; comment?: string }
  | { row: string; deleted: true }
  | { row: string; reason: string; unconfirmed: boolean; deleted?: true };

function failedAdd(given: Row, start: string | null | undefined, why: string, unconfirmed: boolean): Row {
  const { unconfirmed: _before, ...row } = given;
  return { ...row, jira: null, result: 'failed', reason: why, ...(unconfirmed && typeof start === 'string' ? { unconfirmed: { issue: row.issue, minutes: row.minutes, start } } : {}) };
}

export function withWriteResults(day: Day, results: readonly WrittenRow[], now: Date): Day {
  const byRow = new Map(results.map((result) => [result.row, result]));
  const starts = startTimes(day.rows);
  const rows = day.rows.flatMap((given, index): Row[] => {
    const result = byRow.get(given.id);
    const action = rowAction(given);
    if (result === undefined || action === null) {
      return [given];
    }
    if (!('reason' in result) && !('worklog_id' in result)) {
      // The user's delete is already recorded in corrections.
      return action === 'delete' ? [] : [given];
    }
    const start = starts[index];
    if ('worklog_id' in result) {
      // Save the matched Jira comment in the snapshot so a differing row can request an update.
      const { unconfirmed: _before, ...row } = given;
      return action === 'delete' ? [given] : [{ ...row, jira: { issue: row.issue, minutes: row.minutes, comment: result.comment ?? row.comment, worklog_id: result.worklog_id }, result: 'logged', reason: null }];
    }
    if (given.jira === null || (action === 'move' && result.deleted === true)) {
      return [failedAdd(given, start, result.reason, result.unconfirmed)];
    }
    const jira = result.unconfirmed ? { ...given.jira, unsure: true as const } : given.jira;
    if (action !== 'move') {
      return [{ ...given, jira, result: 'failed', reason: result.reason }];
    }
    const { unconfirmed: before, ...row } = given;
    const sent = before ?? (typeof start === 'string' ? { issue: row.issue, minutes: row.minutes, start } : undefined);
    return [{ ...row, jira, result: 'failed', reason: result.reason, ...(result.unconfirmed && sent !== undefined ? { unconfirmed: sent } : {}) }];
  });
  return { ...day, rows, state: rows.some((row) => rowAction(row) !== null) ? 'partly_logged' : 'logged', updated_at: now.toISOString() };
}

// A crash leaves every pending write uncertain. Edits are blocked during logging,
// so the saved rows give the issue, time and start that any attempted write would have used.
export function interruptedWrites(day: Day, now: Date): Day {
  return withWriteResults(day, day.rows.filter((row) => rowAction(row) !== null).map((row) => ({ row: row.id, reason: INTERRUPTED, unconfirmed: true })), now);
}

export class WorklogStore {
  readonly dir: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.dir = join(stateDir, WORKLOG_DIR);
  }

  path(date: string): string {
    return join(this.dir, `${date}.json`);
  }

  async #readJson<T>(path: string, schema: z.ZodType<T>, what: string): Promise<T | undefined> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // invalid JSON fails schema validation below
      data = undefined;
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('worklog_unreadable', `${WORKLOG_DIR}/${what} in the factory's state directory is not a file the factory can read; nothing is written over it. Fix or remove it.`);
    }
    return parsed.data;
  }

  // Undefined for an invalid date or missing file. Invalid saved data raises worklog_unreadable.
  read(date: string): Promise<Day | undefined> {
    return dateOf(date) === undefined ? Promise.resolve(undefined) : this.#readJson(this.path(date), DAY, `${date}.json`);
  }

  async dates(): Promise<string[]> {
    try {
      return (await readdir(this.dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && dateOf(entry.name.slice(0, -5)) !== undefined)
        .map((entry) => entry.name.slice(0, -5)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  async list(): Promise<Day[]> {
    const days: Day[] = [];
    for (const date of await this.dates()) {
      const day = await this.read(date);
      if (day !== undefined) {
        days.push(day);
      }
    }
    return days;
  }

  readMeta(): Promise<Meta | undefined> {
    return this.#readJson(join(this.dir, META_FILE), META, META_FILE);
  }

  async #write(path: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  }

  // Queue read and write together when a write depends on what the read found.
  serial<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.catch(() => undefined);
    return done;
  }

  // Call within serial.
  writeDay(day: Day): Promise<void> {
    return this.#write(this.path(day.date), DAY.parse(day));
  }

  writeMeta(meta: Meta): Promise<void> {
    return this.#write(join(this.dir, META_FILE), META.parse(meta));
  }

  // Call within serial. Only closed days past retention are removed.
  async prune(now: Date): Promise<string[]> {
    const removed: string[] = [];
    for (const day of await this.list()) {
      if (CLOSED_STATES.includes(day.state) && daysBetween(dateOf(day.date)!, now) > KEEP_CLOSED_DAYS) {
        await rm(this.path(day.date), { force: true });
        removed.push(day.date);
      }
    }
    return removed;
  }
}
