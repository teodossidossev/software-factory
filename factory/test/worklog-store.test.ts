// The daily worklog's days (src/worklog-store.ts): each row's action at approval, the start times
// around meeting rows, the user's row edits (added, made of a left out item, a Jira row deleted, a
// row removed, the refusals naming the row, the corrections), Generate now's merge of a new
// proposal, and the store's files, refusal of an unreadable day and pruning of old closed days.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import {
  applyRowEdits, type Day, dayView, KEEP_CLOSED_DAYS, localDate, newDay, type Proposal, type Row, rowAction, startTimes, withProposal, workdayBefore, WorklogStore,
} from '../src/worklog-store.js';

let temp: string;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-worklog-store-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const NOW = new Date(2026, 10, 10, 9, 0);
const row = (id: string, over: Partial<Row> = {}): Row => ({
  id, origin: 'proposed', issue: 'ABC-1', minutes: 60, comment: '', kind: 'task', edited: false, jira: null, deleted: false, result: null, reason: null, ...over,
});
const jira = (issue: string, minutes: number, comment: string, worklogId: string): Row['jira'] => ({ issue, minutes, comment, worklog_id: worklogId });
const dayWith = (rows: Row[], over: Partial<Day> = {}): Day => ({ ...newDay('2026-11-09', NOW), state: 'pending', rows, next_id: rows.length + 1, ...over });
const refused = (code: string, message?: RegExp) => (error: unknown): boolean =>
  error instanceof FactoryError && error.code === code && (message === undefined || message.test(error.message));

test('each row\'s action: add when not in Jira; with a Jira snapshot delete, move, update or none', () => {
  assert.equal(rowAction(row('r1')), 'add');
  const inJira = row('r2', { origin: 'jira', issue: 'ABC-2', minutes: 30, comment: 'call', jira: jira('ABC-2', 30, 'call', '101') });
  assert.equal(rowAction(inJira), null);
  assert.equal(rowAction({ ...inJira, minutes: 45 }), 'update');
  assert.equal(rowAction({ ...inJira, comment: 'a call' }), 'update');
  assert.equal(rowAction({ ...inJira, issue: 'ABC-3' }), 'move');
  assert.equal(rowAction({ ...inJira, issue: 'ABC-3', minutes: 10 }), 'move');
  assert.equal(rowAction({ ...inJira, deleted: true }), 'delete');
  // An unsure snapshot (Jira may differ from it): update even when the row equals it; delete and move stay.
  const unsure: Row = { ...inJira, jira: { ...inJira.jira!, unsure: true } };
  assert.equal(rowAction(unsure), 'update');
  assert.equal(rowAction({ ...unsure, deleted: true }), 'delete');
  assert.equal(rowAction({ ...unsure, issue: 'ABC-3' }), 'move');
  assert.deepEqual(dayView(dayWith([row('r1'), inJira, { ...inJira, id: 'r3', deleted: true }])).rows.map((each) => each.action), ['add', null, 'delete']);
});

test('start times: a row\'s own start stays, meeting rows with a start block their time, the others follow from 09:00 in list order; nothing goes past 23:59', () => {
  const rows = [
    row('r1', { kind: 'meeting', started: '10:00', minutes: 60 }),
    row('r2', { minutes: 90 }),
    row('r3', { minutes: 60 }),
    row('r4', { kind: 'meeting', started: '13:00', minutes: 30 }),
    row('r5', { started: '08:15', minutes: 30 }),
    row('r6', { minutes: 30, deleted: true, jira: jira('ABC-1', 30, '', '7') }),
    row('r7', { kind: 'meeting', minutes: 15 }),
  ];
  // r2 does not fit before 10:00: 11:00 to 12:30; r3 would cross 13:00: after the meeting; a
  // meeting row without a start is placed like any other; a deleted row has none.
  assert.deepEqual(startTimes(rows), ['10:00', '11:00', '13:30', '13:00', '08:15', null, '14:30']);
  // Past 23:59: at the end of the last gap (before the meeting that reaches midnight), overlapping.
  const late = [row('r1', { kind: 'meeting', started: '23:00', minutes: 60 }), row('r2', { minutes: 720 }), row('r3', { minutes: 180 }), row('r4', { minutes: 30 })];
  assert.deepEqual(startTimes(late), ['23:00', '09:00', '20:00', '21:00']);
  assert.deepEqual(startTimes([row('r1', { minutes: 720 }), row('r2', { minutes: 720 })]), ['09:00', '12:00']);
  // dayView carries them, and the total of the rows that stay.
  const view = dayView(dayWith(rows));
  assert.deepEqual(view.rows.map((each) => each.start), ['10:00', '11:00', '13:30', '13:00', '08:15', null, '14:30']);
  assert.equal(view.total_minutes, 60 + 90 + 60 + 30 + 30 + 15);
});

test('row edits: added rows, a row made of a left out item, a Jira row deleted, a row removed; every change edited and recorded as a correction', () => {
  const day = dayWith([
    row('r1', { issue: 'ABC-1', minutes: 60, comment: 'review' }),
    row('r2', { origin: 'jira', issue: 'ABC-2', minutes: 30, jira: jira('ABC-2', 30, '', '101') }),
    row('r3', { issue: 'ABC-3' }),
    row('r4', { issue: 'ABC-4', minutes: 15 }),
  ], { left_out: [{ label: 'standup', reason: 'no ticket' }, { label: 'pairing', reason: 'unsure', issue: 'ABC-5', minutes: 45 }] });
  const at = new Date(2026, 10, 10, 10, 0);
  const edited = applyRowEdits(day, [
    { id: 'r1', issue: 'ABC-1', minutes: 90, comment: 'review', kind: 'task' },
    { id: 'r2', issue: 'ABC-2', minutes: 30, comment: '', kind: 'task', deleted: true },
    { id: 'r4', issue: 'ABC-4', minutes: 15, comment: '', kind: 'task' },
    { issue: 'ABC-9', minutes: 20, comment: 'support', kind: 'task' },
    { issue: 'ABC-5', minutes: 45, comment: 'pairing', kind: 'task', from_left_out: 1 },
    { issue: 'ABC-8', minutes: 5, comment: '', kind: 'task', deleted: true },
  ], at);
  assert.deepEqual(edited.rows.map((each) => [each.id, each.origin, each.issue, each.minutes, each.edited, each.deleted]), [
    ['r1', 'proposed', 'ABC-1', 90, true, false],
    ['r2', 'jira', 'ABC-2', 30, true, true],
    ['r4', 'proposed', 'ABC-4', 15, false, false],
    // The rows the user made are edited too.
    ['r5', 'added', 'ABC-9', 20, true, false],
    ['r6', 'left_out', 'ABC-5', 45, true, false],
  ]);
  assert.equal(edited.next_id, 7);
  // The used left out item is gone; r3, left out of the list, is removed.
  assert.deepEqual(edited.left_out, [{ label: 'standup', reason: 'no ticket' }]);
  assert.deepEqual(edited.corrections.map((each) => [each.before?.id ?? null, each.after?.id ?? null, each.at]), [
    ['r1', 'r1', at.toISOString()], ['r2', 'r2', at.toISOString()], [null, 'r5', at.toISOString()], [null, 'r6', at.toISOString()], ['r3', null, at.toISOString()],
  ]);
  assert.equal(edited.corrections[0]!.before!.minutes, 60);
  assert.equal(edited.corrections[0]!.after!.minutes, 90);
  assert.deepEqual(dayView(edited).rows.map((each) => each.action), ['add', 'delete', 'add', 'add', 'add']);
  // A non-Jira row sent deleted is removed too.
  assert.deepEqual(applyRowEdits(day, [
    { id: 'r1', issue: 'ABC-1', minutes: 60, comment: 'review', kind: 'task', deleted: true }, { id: 'r2', issue: 'ABC-2', minutes: 30, comment: '', kind: 'task' },
  ], at).rows.map((each) => each.id), ['r2']);
});

test('row edits are refused with invalid_row naming the row and the field; nothing is applied', () => {
  const day = dayWith([row('r1'), row('r2', { origin: 'jira', jira: jira('ABC-1', 60, '', '9') })], { left_out: [{ label: 'x', reason: 'y' }] });
  const keep = { id: 'r2', issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' };
  const cases: Array<[Parameters<typeof applyRowEdits>[1], RegExp]> = [
    [[keep, { id: 'r9', issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' }], /^Row 2 \(id\): there is no row "r9"/],
    [[keep, { id: 'r2', issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' }], /^Row 2 \(id\): the list holds twice the row "r2"/],
    [[{ issue: 'abc-1', minutes: 60, comment: '', kind: 'task' }, keep], /^Row 1 \(issue\): "abc-1" is not a Jira issue key/],
    [[keep, { issue: 'ABC-1', minutes: 0, comment: '', kind: 'task' }], /^Row 2 \(minutes\): .*1 to 720/],
    [[keep, { issue: 'ABC-1', minutes: 721, comment: '', kind: 'task' }], /^Row 2 \(minutes\)/],
    [[keep, { issue: 'ABC-1', minutes: 1.5, comment: '', kind: 'task' }], /^Row 2 \(minutes\)/],
    [[keep, { issue: 'ABC-1', minutes: 10, comment: 'x'.repeat(501), kind: 'task' }], /^Row 2 \(comment\)/],
    [[keep, { issue: 'ABC-1', minutes: 10, comment: '', kind: 'lunch' }], /^Row 2 \(kind\)/],
    [[keep, { issue: 'ABC-1', minutes: 10, comment: '', kind: 'task', from_left_out: 1 }], /^Row 2 \(from_left_out\)/],
    [[keep, { issue: 'ABC-1', minutes: 10, comment: '', kind: 'task', from_left_out: 0 }, { issue: 'ABC-1', minutes: 10, comment: '', kind: 'task', from_left_out: 0 }], /^Row 3 \(from_left_out\)/],
    [[{ ...keep, from_left_out: 0 }], /^Row 1 \(from_left_out\): only a new row/],
    // A value of the wrong type, or a field left out, names its row and field too.
    [[keep, { issue: 'ABC-1', minutes: '90', comment: '', kind: 'task' }], /^Row 2 \(minutes\)/],
    [[keep, { minutes: 90, comment: '', kind: 'task' }], /^Row 2 \(issue\): the value is not a Jira issue key/],
    [[keep, { issue: 'ABC-1', minutes: 90, comment: null, kind: 'task' }], /^Row 2 \(comment\)/],
    [[keep, { issue: 'ABC-1', minutes: 90, comment: '', kind: 'task', deleted: 'yes' }], /^Row 2 \(deleted\)/],
    [[{ ...keep, id: 2 }], /^Row 1 \(id\): the id must be a string/],
    [[keep, { issue: 'ABC-1', minutes: 90, comment: '', kind: 'task', from_left_out: '0' }], /^Row 2 \(from_left_out\)/],
    // The Jira row left out of the list.
    [[{ id: 'r1', issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' }], /^Row r2 \(ABC-1\) is in Jira: send it with "deleted": true/],
  ];
  for (const [edits, message] of cases) {
    assert.throws(() => applyRowEdits(day, edits, NOW), refused('invalid_row', message), String(message));
  }
});

test('Generate now: edited, added, left out and Jira rows stay; a re-proposed worklog_id refreshes its row (Jira\'s start wins, edited or not), not added twice; untouched proposed rows, left out and meetings are replaced', () => {
  const day = dayWith([
    row('r1', { issue: 'ABC-1' }),
    row('r2', { issue: 'ABC-2', edited: true, minutes: 15 }),
    row('r3', { origin: 'added', issue: 'ABC-3' }),
    row('r4', { origin: 'left_out', issue: 'ABC-4' }),
    row('r5', { origin: 'jira', issue: 'ABC-5', minutes: 30, jira: jira('ABC-5', 30, '', 'wl-1') }),
    row('r6', { origin: 'jira', issue: 'ABC-6', minutes: 20, edited: true, comment: 'mine', started: '08:00', jira: jira('ABC-6', 30, '', 'wl-2') }),
  ], { left_out: [{ label: 'old', reason: 'old' }] });
  const proposal: Proposal = {
    version: 1, date: '2026-11-09',
    rows: [
      { issue: 'ABC-7', minutes: 60, comment: 'new', kind: 'task' },
      { issue: 'ABC-5', minutes: 45, comment: 'synced', kind: 'task', worklog_id: 'wl-1' },
      { issue: 'ABC-6', minutes: 40, comment: 'theirs', kind: 'task', started: '13:30', worklog_id: 'wl-2' },
      { issue: 'ABC-8', minutes: 25, comment: '', kind: 'meeting', started: '11:00', worklog_id: 'wl-3' },
    ],
    left_out: [{ label: 'lunch', reason: 'not work' }],
    meetings: [{ start: '11:00', end: '11:25', title: 'planning', status: 'logged' }],
  };
  const next = withProposal(day, proposal, NOW);
  assert.equal(next.state, 'pending');
  assert.deepEqual(next.rows.map((each) => [each.id, each.origin, each.issue, each.minutes, each.comment]), [
    ['r2', 'proposed', 'ABC-2', 15, ''],
    ['r3', 'added', 'ABC-3', 60, ''],
    ['r4', 'left_out', 'ABC-4', 60, ''],
    ['r5', 'jira', 'ABC-5', 45, 'synced'],
    ['r6', 'jira', 'ABC-6', 20, 'mine'],
    ['r7', 'proposed', 'ABC-7', 60, 'new'],
    ['r8', 'jira', 'ABC-8', 25, ''],
  ]);
  assert.deepEqual(next.rows.find((each) => each.id === 'r6')!.jira, jira('ABC-6', 40, 'theirs', 'wl-2'));
  // The edited Jira row takes the start Jira has, and keeps its own time and comment.
  assert.deepEqual(['started', 'minutes', 'comment'].map((key) => next.rows.find((each) => each.id === 'r6')![key as keyof Row]), ['13:30', 20, 'mine']);
  assert.deepEqual(next.rows.find((each) => each.id === 'r8')!.jira, jira('ABC-8', 25, '', 'wl-3'));
  assert.equal(next.rows.find((each) => each.id === 'r8')!.started, '11:00');
  assert.deepEqual(next.left_out, proposal.left_out);
  assert.deepEqual(next.proposal?.meetings, proposal.meetings);
  assert.equal(next.proposal?.proposed_at, NOW.toISOString());
  // The same proposal again adds nothing twice.
  assert.equal(withProposal(next, proposal, NOW).rows.filter((each) => each.jira?.worklog_id === 'wl-3').length, 1);
});

test('the store: one file per day, mode 0600, strictly read; an unreadable day is refused; only closed days past the keep time are pruned', async () => {
  const state = join(temp, 'prune');
  const store = new WorklogStore(state);
  assert.deepEqual(await store.list(), []);
  const now = new Date(2026, 11, 2, 9, 0);
  const old = localDate(new Date(2026, 11, 2 - KEEP_CLOSED_DAYS - 1));
  const recent = localDate(new Date(2026, 11, 2 - KEEP_CLOSED_DAYS));
  const days: Array<[string, Day['state']]> = [[old, 'approved'], [localDate(workdayBefore(new Date(2026, 9, 1))), 'dismissed'], [recent, 'logged'], ['2026-09-01', 'pending'], ['2026-09-02', 'failed'], ['2026-09-03', 'partly_logged'], ['2026-09-07', 'logging']];
  for (const [date, state] of days) {
    await store.serial(() => store.writeDay({ ...newDay(date, now), state, run_started_at: null }));
  }
  assert.equal((await stat(store.path(old))).mode & 0o777, 0o600);
  assert.deepEqual(await store.serial(() => store.prune(now)), [old, days[1]![0]].sort());
  assert.deepEqual((await store.list()).map((day) => day.state), ['pending', 'failed', 'partly_logged', 'logging', 'logged']);
  await writeFile(store.path('2026-09-04'), '{"version": 1, "date": "2026-09-04", "extra": true}');
  await assert.rejects(store.read('2026-09-04'), refused('worklog_unreadable', /2026-09-04\.json/));
  await assert.rejects(store.list(), refused('worklog_unreadable'));
  assert.equal(await store.read('not-a-date'), undefined);
  assert.deepEqual((await readdir(store.dir)).filter((name) => name.endsWith('.tmp')), []);
});
