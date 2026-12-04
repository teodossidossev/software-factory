// The daily worklog's days: one file per working day, <state dir>/worklog/<YYYY-MM-DD>.json
// (mode 0600, written atomically, strictly parsed), and worklog/meta.json with the date the
// feature was switched on. A day keeps the proposal the configured command made (src/worklog-run.ts
// PROPOSAL, the contract), the current rows the user edits, its state, the dismiss reason, the last
// run's failure and the user's corrections. Below the store: the pure rules of a day, each row's
// action at approval, the start times computed on every read, the user's row edits, Generate now's
// merge of a new proposal into a day, and Approve's results of the writes to Jira. Every write of the store goes through one queue, so a check
// of a day's state and the write that follows it are one step.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { DIGEST_TIME_PATTERN } from './registry.js';

export const WORKLOG_DIR = 'worklog';
export const META_FILE = 'meta.json';
// Closed days older than this many days are pruned on each tick of the schedule.
export const KEEP_CLOSED_DAYS = 60;
export const MAX_ROW_MINUTES = 720;
export const MAX_COMMENT_CHARS = 500;
export const MAX_LABEL_CHARS = 200;
export const MAX_NOTE_CHARS = 2000;
export const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const ROW_KINDS = ['task', 'meeting'] as const;
export const ORIGINS = ['proposed', 'jira', 'added', 'left_out'] as const;
// approved: a closed day that Approve no longer writes; such a day stays as it is. logging:
// Approve's writes to Jira are running.
export const DAY_STATES = ['proposing', 'failed', 'pending', 'approved', 'logging', 'partly_logged', 'logged', 'dismissed'] as const;
export const DISMISS_REASONS = ['vacation', 'by_hand', 'other'] as const;
export const MEETING_STATUSES = ['logged', 'declined', 'not_logged'] as const;
export type DayState = (typeof DAY_STATES)[number];
export type DismissReason = (typeof DISMISS_REASONS)[number];
export type RowAction = 'add' | 'update' | 'move' | 'delete' | null;
// Open: the user still has to approve (or approve again) or dismiss the day. Closed: pruned after
// KEEP_CLOSED_DAYS. A run (Generate now) takes RUN_STATES only; approve and the rows take
// APPROVE_STATES.
export const OPEN_STATES: readonly DayState[] = ['pending', 'failed', 'partly_logged'];
export const RUN_STATES: readonly DayState[] = ['pending', 'failed'];
export const APPROVE_STATES: readonly DayState[] = ['pending', 'partly_logged'];
export const CLOSED_STATES: readonly DayState[] = ['approved', 'logged', 'dismissed'];

const DAY_MS = 86_400_000;
const pad = (value: number): string => String(value).padStart(2, '0');

// ---------- Dates (local time) ----------

// The local date of a moment, YYYY-MM-DD.
export const localDate = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// The local midnight of a YYYY-MM-DD date; undefined when it is not one (2026-02-30).
export function dateOf(text: string): Date | undefined {
  if (!DATE_PATTERN.test(text)) {
    return undefined;
  }
  const [year, month, day] = text.split('-').map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  return localDate(date) === text ? date : undefined;
}

export const isWorkday = (date: Date): boolean => date.getDay() !== 0 && date.getDay() !== 6;

// The working day count working days before date (Monday to Friday): 1 before a Monday is Friday.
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

// Whole calendar days from a's local date to b's (b later: positive).
export const daysBetween = (a: Date, b: Date): number => Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);

// ---------- The proposal (the command's output) and the day's record ----------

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

// The proposal command's stdout: one JSON document, strict at every level (unknown keys refused).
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

// A row as Jira has it: set when the row is in Jira. unsure: an update, delete or move of it was
// sent without a confirmation, or interrupted, so Jira may differ from the snapshot; until a
// confirmed answer or a read that shows Jira equal to the row, the row keeps an action (rowAction).
const JIRA = z.strictObject({ issue: issueKey, minutes: rowMinutes, comment, worklog_id: worklogId, unsure: z.literal(true).optional() });
// The issue, time and start an unconfirmed write was sent with (the row's unconfirmed).
const SENT = z.strictObject({ issue: issueKey, minutes: rowMinutes, start: clock });
const ROW = z.strictObject({
  id: z.string().regex(/^r[1-9]\d*$/),
  origin: z.enum(ORIGINS),
  issue: issueKey, minutes: rowMinutes, comment, kind, started: clock.optional(),
  // The user changed the row.
  edited: z.boolean(),
  jira: JIRA.nullable(),
  deleted: z.boolean(),
  // The last write to Jira (null until Approve writes the row) and why the row is not in Jira as it
  // is: the write's failure (null when none).
  result: z.enum(['logged', 'failed']).nullable(),
  reason: z.string().nullable(),
  // An add, or a move, whose write Jira may hold without the factory knowing it (sent without a
  // confirmation, or sf serve stopped while it was written): the issue, time and start it was
  // written with (a move's: those its add takes). Until a retry checks Jira for it, these stay as
  // they are (applyRowEdits); absent otherwise.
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
  // The proposal's left out items the user has not made rows of.
  left_out: z.array(LEFT_OUT),
  next_id: z.number().int().min(1),
  dismiss_reason: z.enum(DISMISS_REASONS).nullable(),
  // Why the last run failed, and its log (stderr and the exit), or null.
  failure: z.strictObject({ reason: z.string(), log: z.string() }).nullable(),
  // The last run's log (stderr and the exit), kept whether it succeeded or failed; null before any run ended.
  run_log: z.string().nullable(),
  run_started_at: z.iso.datetime().nullable(),
  // The user's corrections, kept for a review of the rules; the factory itself does not read them.
  corrections: z.array(z.strictObject({ before: ROW.nullable(), after: ROW.nullable(), at: z.iso.datetime() })),
  updated_at: z.iso.datetime(),
});
export type Day = z.infer<typeof DAY>;

const META = z.strictObject({ on_since: dayDate, seen_off: z.boolean() });
export type Meta = z.infer<typeof META>;

// A day with no proposal yet, as a run starts it.
export function newDay(date: string, now: Date): Day {
  return {
    version: 1, date, state: 'proposing', proposal: null, rows: [], left_out: [], next_id: 1, dismiss_reason: null,
    failure: null, run_log: null, run_started_at: now.toISOString(), corrections: [], updated_at: now.toISOString(),
  };
}

// ---------- The rules of a day ----------

// The row's action at approval: add when it is not in Jira; with a Jira snapshot, delete when
// deleted, move when the issue changed, update when the minutes or the comment changed or the
// snapshot is unsure (Jira may differ from it), else none.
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

// Each row's start, HH:MM, never stored: a row's own started stays; the meeting rows with started
// block their time; every other row, in list order, takes the next free minute from 09:00 after
// the row before it, skipping the blocked time. A row that would go past 23:59 is placed at the
// end of the last gap, and the overlap is accepted. A deleted row has none (null).
export function startTimes(rows: readonly Row[]): Array<string | null> {
  const blocked = rows.filter((row) => !row.deleted && row.kind === 'meeting' && row.started !== undefined)
    .map((row) => ({ from: minuteOf(row.started!), to: minuteOf(row.started!) + row.minutes }))
    .sort((a, b) => a.from - b.from);
  // The end of the last gap: midnight, or the start of a blocked stretch that reaches it.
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

// The minutes of the rows that stay (not deleted).
export const totalMinutes = (day: Day): number => day.rows.filter((row) => !row.deleted).reduce((sum, row) => sum + row.minutes, 0);

// A day as the API shows it: each row with its action and start.
export type DayView = Omit<Day, 'rows'> & { rows: Array<Row & { action: RowAction; start: string | null }>; total_minutes: number };
export function dayView(day: Day): DayView {
  const starts = startTimes(day.rows);
  return { ...day, rows: day.rows.map((row, index) => ({ ...row, action: rowAction(row), start: starts[index]! })), total_minutes: totalMinutes(day) };
}

// One row of the user's edited list (POST api/worklog/<date>/rows), as the body gives it.
// Its keys are fixed (the body's schema refuses others); its values are checked here, a wrong type too.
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

// The refusal of an edit of a row whose write Jira may hold (unconfirmed): what the row keeps.
const unconfirmedRow = (row: Row, keeps: string): FactoryError =>
  new FactoryError('invalid_row', `Row ${row.id} (${row.unconfirmed?.issue ?? row.issue}) may already be in Jira: its write was not confirmed. Until approve runs again and checks Jira for it, the row ${keeps}.`);

// The row's fields checked, each refusal naming the row (1-based) and the field.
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

// The user's full edited list applied to the day: a row without id is one the user added (or, with
// from_left_out, one made of that left out item, which leaves left_out); a Jira row is never
// removed, only marked deleted; a row not in Jira that is missing or deleted is removed; an unknown
// id, an id given twice, a left out item used twice or out of range, and a Jira row missing are
// invalid_row; so is a list that removes an unconfirmed row or changes its issue, time or start
// (also through the rows before it). Every changed row is edited and recorded as a correction.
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
      // A row the user made: edited, as every row the user changed.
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
  // A row whose write Jira may hold keeps the issue, time and start it was written with, so the
  // retry's read still finds that write: a change of an earlier row that moves its start is refused too.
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

// A proposal row as a row of the day: in Jira (origin jira, its snapshot from the row) when it
// has a worklog_id.
function proposedRow(row: ProposalRow, id: string): Row {
  const { worklog_id: worklogId, ...fields } = row;
  return {
    id, origin: worklogId !== undefined ? 'jira' : 'proposed', ...fields, edited: false,
    jira: worklogId !== undefined ? { issue: row.issue, minutes: row.minutes, comment: row.comment, worklog_id: worklogId } : null,
    deleted: false, result: null, reason: null,
  };
}

// A run's valid proposal on the day (first run or Generate now): the rows the user edited or
// added (or made of a left out item) and the rows in Jira stay; a proposal row whose worklog_id is
// a kept row's only refreshes that row's snapshot (an unsure one stays unsure), its start when the
// proposal row has one (Jira's start wins, edited or not), and its other fields when the user did
// not edit it; every untouched proposed row is replaced; left out and meetings are replaced. The
// day is pending.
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

// ---------- Approve's results ----------

export const INTERRUPTED = 'interrupted: sf serve stopped while the worklogs were written. Approve again: the retry checks Jira for them first.';

// The actions Approve writes: every action.
export const WRITTEN_ACTIONS: readonly RowAction[] = ['add', 'update', 'delete', 'move'];

// One row's result of Approve's writes (src/worklog-jira.ts): in Jira with this worklog id (an
// add or a move's add written or found there, an update confirmed or shown done), deleted from
// Jira (a delete confirmed or shown done), or failed. A worklog Jira already had gives its comment
// too; a failed row says whether Jira may hold its write all the same (unconfirmed), and a failed
// move whose old worklog is gone says deleted.
export type WrittenRow =
  | { row: string; worklog_id: string; comment?: string }
  | { row: string; deleted: true }
  | { row: string; reason: string; unconfirmed: boolean; deleted?: true };

// A failed add (or a move whose old worklog is gone): the row without its snapshot, its reason, and
// its issue, time and start as unconfirmed when Jira may hold its write, else none.
function failedAdd(given: Row, start: string | null | undefined, why: string, unconfirmed: boolean): Row {
  const { unconfirmed: _before, ...row } = given;
  return { ...row, jira: null, result: 'failed', reason: why, ...(unconfirmed && typeof start === 'string' ? { unconfirmed: { issue: row.issue, minutes: row.minutes, start } } : {}) };
}

// The day after Approve, each result read by its row's action. An add written or found in Jira
// becomes a Jira row (its snapshot its own fields, with the comment Jira has for a worklog found
// there, its result logged and its reason null; a comment that differs from the row's leaves the
// action update, for the next approve); a failed add keeps its reason, and its issue, time and
// start as unconfirmed when Jira may hold its write, else none. An update in Jira takes the row's
// issue, time and comment as its snapshot, without unsure, its result logged; a failed update
// keeps its snapshot, unsure when Jira may hold the update (else as it was), with its reason. A
// deleted row leaves the day. A failed delete keeps its snapshot as a failed update does. A move
// in Jira on its new issue becomes a Jira row as a written add does; a failed move whose old
// worklog is gone drops its snapshot and is a failed add; any other failed move keeps its snapshot,
// and, when Jira may hold its delete, sets unsure and keeps (or sets) its issue, time and start as
// unconfirmed, else drops unconfirmed and leaves unsure as it was. The day is logged when no row
// has an action left, else partly_logged.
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
      // Only a delete is deleted: the row leaves the day (the user's delete is already among the corrections).
      return action === 'delete' ? [] : [given];
    }
    const start = starts[index];
    if ('worklog_id' in result) {
      // An add or a move written or found in Jira, an update confirmed or shown done: the row's own fields are its snapshot.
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

// A day left logging by an earlier sf serve: partly_logged, each row with an action failed as
// INTERRUPTED and unconfirmed (its write may have been sent; the rows did not change while the day
// was logging, so an add's or a move's issue, time and start are those it was written with; an
// update's, a delete's or a move's snapshot becomes unsure).
export function interruptedWrites(day: Day, now: Date): Day {
  return withWriteResults(day, day.rows.filter((row) => rowAction(row) !== null).map((row) => ({ row: row.id, reason: INTERRUPTED, unconfirmed: true })), now);
}

// ---------- The store ----------

export class WorklogStore {
  readonly dir: string;
  // Every write, one after the other: each reads what the one before wrote.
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
    } catch { // not JSON: refused below as not the shape
      data = undefined;
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('worklog_unreadable', `${WORKLOG_DIR}/${what} in the factory's state directory is not a file the factory can read; nothing is written over it. Fix or remove it.`);
    }
    return parsed.data;
  }

  // The day's record, undefined without one; worklog_unreadable when the file is not a day.
  read(date: string): Promise<Day | undefined> {
    return dateOf(date) === undefined ? Promise.resolve(undefined) : this.#readJson(this.path(date), DAY, `${date}.json`);
  }

  // The dates with a record, oldest first.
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

  // Every day's record, oldest first.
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

  // One step of the queue: work runs after every write queued before it.
  serial<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.catch(() => undefined);
    return done;
  }

  // Within serial: the day written (strictly checked first).
  writeDay(day: Day): Promise<void> {
    return this.#write(this.path(day.date), DAY.parse(day));
  }

  writeMeta(meta: Meta): Promise<void> {
    return this.#write(join(this.dir, META_FILE), META.parse(meta));
  }

  // Within serial: the closed days more than KEEP_CLOSED_DAYS before today removed; open days
  // stay whatever their age. The removed dates.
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
