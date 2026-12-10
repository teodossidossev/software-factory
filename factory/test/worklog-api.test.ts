// The daily worklog's dashboard API (src/dashboard.ts with src/worklog.ts) in process, with a real
// Worklog over a fake proposal command and the remote port: the reads, the settings (command only
// from this machine, turning on needs an executable command, the jira_account_id a non-empty
// string), worklog_off, a run that answers at once, run_busy, invalid_date, the row request's
// rules, Generate now without a duplicated worklog_id, start times around meeting rows, approve's
// confirmation on the remote port, approve without the site and the hook, or without the
// jira_account_id (worklog_jira_unset, no session), and its partly_logged answer over a fake write
// session, the hook only from this machine, dismiss, day_not_open, and the routes' 404 without the
// worklog.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startDashboard } from '../src/dashboard.js';
import { MAX_WORKLOG_ROWS_BODY_BYTES } from '../src/dashboard-posts.js';
import { JobStore } from '../src/jobs.js';
import { loadRegistry, saveRegistry } from '../src/registry.js';
import type { RunOutcome } from '../src/worklog-run.js';
import { newDay, type Proposal } from '../src/worklog-store.js';
import { Worklog } from '../src/worklog.js';
import { act, fakeActions, fetchRaw, type Reply } from './support/dashboard-client.js';

let temp: string;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-worklog-api-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const REMOTE = 'https://pc.tail1234.ts.net';
const ACCOUNT_ID = '712020:0f1e2d3c-4b5a-6789-abcd-ef0123456789';
// Wednesday 2026-11-11, local time.
const NOW = new Date(2026, 10, 11, 9, 0);
const parsed = (reply: Reply): any => JSON.parse(reply.body);
const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: parsed(reply).error?.code });

const proposal = (date: string, rows: Proposal['rows'], leftOut: Proposal['left_out'] = []): RunOutcome => ({
  ok: true, log: '', proposal: { version: 1, date, rows, left_out: leftOut, meetings: [{ start: '10:00', end: '10:30', title: 'planning', status: 'logged' }] },
});

// A dashboard with the worklog over a fake command that answers the queued outcomes (a default
// proposal when none is queued), each held until release while hold is set.
async function setUp() {
  const state = await mkdtemp(join(temp, 'state-'));
  const configDir = join(state, 'config');
  await saveRegistry({ workspaces: {} }, configDir);
  const command = join(state, 'propose.sh');
  await writeFile(command, '#!/bin/sh\n');
  await chmod(command, 0o700);
  const outcomes: RunOutcome[] = [];
  const fake = { hold: false, waiting: [] as Array<() => void>, dates: [] as string[], sessions: 0 };
  const worklog = new Worklog({
    stateDir: state, configDir, now: () => NOW,
    // Approve's write session: it makes no call (src/worklog-jira.ts is tested in worklog-jira.test.ts), counted.
    writeSession: async () => {
      fake.sessions += 1;
      return { ok: true, output: { rows: [] }, costUsd: null, model: null, startedAt: '', endedAt: '' };
    },
    run: async (_command, date) => {
      fake.dates.push(date);
      if (fake.hold) {
        await new Promise<void>((resolve) => fake.waiting.push(resolve));
      }
      return outcomes.shift() ?? proposal(date, [{ issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' }]);
    },
  });
  const dashboard = await startDashboard(0, state, new JobStore(state), fakeActions(), undefined, { worklog, remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0 });
  const token = dashboard.url.pathname.split('/')[2]!;
  const remoteBase = new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`);
  const post = (path: string, body: unknown): Promise<Reply> => act(dashboard.url, path, body);
  const remotePost = (path: string, body: unknown): Promise<Reply> => act(remoteBase, path, body, { host: 'pc.tail1234.ts.net', headers: { origin: REMOTE, 'tailscale-user-login': 'alice@github' } });
  const get = (path: string): Promise<Reply> => fetchRaw(new URL(path, dashboard.url));
  const release = (): void => {
    fake.waiting.splice(0).forEach((resolve) => resolve());
  };
  // A run to its end.
  const run = async (date: string, outcome?: RunOutcome): Promise<void> => {
    if (outcome !== undefined) {
      outcomes.push(outcome);
    }
    const reply = await post('api/worklog/run', { date });
    assert.equal(reply.status, 200, reply.body);
    await worklog.settled();
  };
  return { state, configDir, command, worklog, dashboard, post, remotePost, get, run, fake, release, close: () => dashboard.close() };
}

test('reads, settings and runs: worklog_off, the command only from this machine, turning on needs an executable command, a run that answers at once, run_busy, invalid_date', async () => {
  const t = await setUp();
  try {
    const list = await t.get('api/worklog');
    assert.equal(list.status, 200);
    assert.deepEqual([parsed(list).settings.on, parsed(list).open, parsed(list).history, parsed(list).running], [false, [], [], null]);
    // Off: every action is worklog_off.
    assert.deepEqual(error(await t.post('api/worklog/run', {})), { status: 409, code: 'worklog_off' });
    assert.deepEqual(error(await t.post('api/worklog/2026-11-10/approve', {})), { status: 409, code: 'worklog_off' });
    // The settings: a body with a key, a command that is an executable file before it is on.
    assert.deepEqual(error(await t.post('api/worklog/settings', {})), { status: 400, code: 'invalid_body' });
    assert.deepEqual(error(await t.post('api/worklog/settings', { on: true, user: 'x' })), { status: 400, code: 'invalid_body' });
    assert.deepEqual(error(await t.post('api/worklog/settings', { site: 'https://example.atlassian.net' })), { status: 400, code: 'invalid_worklog_settings' });
    assert.deepEqual(error(await t.post('api/worklog/settings', { hook: 'hook.sh' })), { status: 400, code: 'invalid_worklog_settings' });
    // The jira_account_id: an empty string is invalid_worklog_settings, any other type invalid_body.
    const emptyId = await t.post('api/worklog/settings', { jira_account_id: '' });
    assert.deepEqual([error(emptyId), parsed(emptyId).error.message], [{ status: 400, code: 'invalid_worklog_settings' }, 'The jira_account_id must be a non-empty string.']);
    for (const value of [42, null, ['x']]) {
      assert.deepEqual(error(await t.post('api/worklog/settings', { jira_account_id: value })), { status: 400, code: 'invalid_body' }, JSON.stringify(value));
    }
    const missing = await t.post('api/worklog/settings', { on: true, command: join(t.state, 'missing.sh') });
    assert.deepEqual(error(missing), { status: 409, code: 'worklog_command_missing' });
    assert.match(parsed(missing).error.message, /does not exist\. Set "command" to an executable file/);
    assert.equal((await loadRegistry(t.configDir)).worklog, undefined, 'a refused save writes nothing');
    assert.deepEqual(error(await t.post('api/worklog/settings', { command: 'relative.sh' })), { status: 400, code: 'invalid_worklog_settings' });
    assert.deepEqual(error(await t.post('api/worklog/settings', { day_minutes: 30 })), { status: 400, code: 'invalid_worklog_settings' });
    const on = await t.post('api/worklog/settings', { on: true, command: t.command });
    assert.equal(on.status, 200, on.body);
    assert.deepEqual(parsed(on).result, { on: true, command: t.command, command_default: false, day_minutes: 480, site: null, hook: null, jira_account_id: null, command_ok: true, command_problem: null });
    // From another device: the command and the hook are refused, the switch, the target, the site and the jira_account_id are not.
    assert.deepEqual(error(await t.remotePost('api/worklog/settings', { command: t.command })), { status: 403, code: 'command_local_only' });
    assert.deepEqual(error(await t.remotePost('api/worklog/settings', { on: true, command: t.command })), { status: 403, code: 'command_local_only' });
    const remoteHook = await t.remotePost('api/worklog/settings', { hook: t.command });
    assert.deepEqual([error(remoteHook), parsed(remoteHook).error.message], [{ status: 403, code: 'command_local_only' }, 'The hook can only be set on this machine\'s dashboard, not from another device.']);
    assert.equal((await t.remotePost('api/worklog/settings', { day_minutes: 420 })).status, 200);
    assert.equal((await t.remotePost('api/worklog/settings', { site: 'example.atlassian.net' })).status, 200);
    // The accountId is kept exactly as given, its colon included.
    const accountId = await t.remotePost('api/worklog/settings', { jira_account_id: ACCOUNT_ID });
    assert.deepEqual([accountId.status, parsed(accountId).result.jira_account_id], [200, ACCOUNT_ID]);
    assert.deepEqual((await loadRegistry(t.configDir)).worklog, { on: true, command: t.command, day_minutes: 420, site: 'example.atlassian.net', jira_account_id: ACCOUNT_ID });
    const hook = await t.post('api/worklog/settings', { hook: t.command });
    assert.deepEqual([parsed(hook).result.site, parsed(hook).result.hook, parsed(hook).result.jira_account_id], ['example.atlassian.net', t.command, ACCOUNT_ID]);
    assert.equal(parsed(await t.get('api/worklog')).settings.jira_account_id, ACCOUNT_ID);
    // invalid_date: a weekend, today, a future date, over 60 days ago, not a date.
    for (const date of ['2026-11-08', '2026-11-11', '2026-11-12', '2026-09-01', '2026-11-31', 'yesterday']) {
      assert.deepEqual(error(await t.post('api/worklog/run', { date })), { status: 400, code: 'invalid_date' }, date);
    }
    assert.deepEqual(error(await t.post('api/worklog/run', { date: 1 })), { status: 400, code: 'invalid_body' });
    assert.deepEqual(t.fake.dates, []);
    // A run answers at once (the command is held), the list shows it, a second is run_busy.
    t.fake.hold = true;
    const started = await t.post('api/worklog/run', {});
    assert.deepEqual([started.status, parsed(started).result], [200, { date: '2026-11-10', state: 'proposing' }]);
    assert.deepEqual(parsed(await t.get('api/worklog')).running, { date: '2026-11-10', started_at: NOW.toISOString() });
    assert.deepEqual(error(await t.post('api/worklog/run', { date: '2026-11-09' })), { status: 409, code: 'run_busy' });
    assert.equal(parsed(await t.get('api/worklog/2026-11-10')).state, 'proposing');
    t.release();
    await t.worklog.settled();
    const after = parsed(await t.get('api/worklog'));
    assert.deepEqual([after.running, after.open.map((day: { date: string; state: string; total_minutes: number }) => [day.date, day.state, day.total_minutes])], [null, [['2026-11-10', 'pending', 60]]]);
    // A day without a record is 404 day_not_found with its message; a path that is not a date is invalid_date; the POST-only paths refuse a GET.
    const noDay = await t.get('api/worklog/2026-11-09');
    assert.deepEqual([error(noDay), parsed(noDay).error.message], [{ status: 404, code: 'day_not_found' }, 'There is no worklog for 2026-11-09. Run it first (sf worklog run 2026-11-09).']);
    assert.deepEqual(error(await t.get('api/worklog/someday')), { status: 400, code: 'invalid_date' });
    assert.deepEqual([(await t.get('api/worklog/run')).status, (await t.get('api/worklog/run')).headers.allow], [405, 'POST']);
    assert.deepEqual(error(await t.post('api/worklog/2026-11-09/approve', {})), { status: 404, code: 'day_not_found' });
  } finally {
    await t.close();
  }
});

test('rows, Generate now, approve and dismiss: the row rules, the actions, start times around meetings, no duplicated worklog_id, the remote confirmation, day_not_open', async () => {
  const t = await setUp();
  try {
    await saveRegistry({ workspaces: {}, worklog: { on: true, command: t.command } }, t.configDir);
    const DAY = '2026-11-10';
    await t.run(DAY, proposal(DAY, [
      { issue: 'ABC-1', minutes: 60, comment: 'review', kind: 'task' },
      { issue: 'ABC-2', minutes: 30, comment: 'planning', kind: 'meeting', started: '10:00' },
      { issue: 'ABC-3', minutes: 45, comment: 'logged', kind: 'task', worklog_id: 'wl-1' },
    ], [{ label: 'standup', reason: 'no meeting key', issue: 'ABC-4', minutes: 15 }]));
    const shown = parsed(await t.get(`api/worklog/${DAY}`));
    assert.deepEqual(shown.rows.map((row: any) => [row.id, row.origin, row.action, row.start]), [['r1', 'proposed', 'add', '09:00'], ['r2', 'proposed', 'add', '10:00'], ['r3', 'jira', null, '10:30']]);
    assert.deepEqual(shown.rows[2].jira, { issue: 'ABC-3', minutes: 45, comment: 'logged', worklog_id: 'wl-1' });
    const keep = (id: string, row: any) => ({ id, issue: row.issue, minutes: row.minutes, comment: row.comment, kind: row.kind });
    const [r1, r2, r3] = shown.rows;
    // The refusals: an unknown id, a Jira row left out, a field out of bounds, a body of another shape.
    assert.deepEqual(error(await t.post(`api/worklog/${DAY}/rows`, { rows: [keep('r1', r1), keep('r9', r1), keep('r3', r3)] })), { status: 400, code: 'invalid_row' });
    const jiraLeft = await t.post(`api/worklog/${DAY}/rows`, { rows: [keep('r1', r1)] });
    assert.deepEqual([error(jiraLeft), parsed(jiraLeft).error.message], [{ status: 400, code: 'invalid_row' }, 'Row r3 (ABC-3) is in Jira: send it with "deleted": true instead of leaving it out.']);
    const badKey = await t.post(`api/worklog/${DAY}/rows`, { rows: [keep('r3', r3), { issue: 'ABC', minutes: 10, comment: '', kind: 'task' }] });
    assert.match(parsed(badKey).error.message, /^Row 2 \(issue\)/);
    assert.deepEqual(error(await t.post(`api/worklog/${DAY}/rows`, { rows: [{ ...keep('r3', r3), started: '09:00' }] })), { status: 400, code: 'invalid_body' });
    // A value of the wrong type is invalid_row naming the row and the field, not invalid_body.
    const wrongType = await t.post(`api/worklog/${DAY}/rows`, { rows: [keep('r3', r3), { issue: 'ABC-5', minutes: '20', comment: '', kind: 'task' }] });
    assert.deepEqual([error(wrongType), parsed(wrongType).error.message], [{ status: 400, code: 'invalid_row' }, 'Row 2 (minutes): the time must be a whole number of minutes from 1 to 720.']);
    // The edit: r1 longer, r2 kept, r3 (in Jira) deleted, a row added, one made of the left out item.
    const edited = await t.post(`api/worklog/${DAY}/rows`, { rows: [
      { ...keep('r1', r1), minutes: 90 }, keep('r2', r2), { ...keep('r3', r3), deleted: true },
      { issue: 'ABC-5', minutes: 20, comment: 'support', kind: 'task' }, { issue: 'ABC-4', minutes: 15, comment: 'standup', kind: 'meeting', from_left_out: 0 },
    ] });
    assert.equal(edited.status, 200, edited.body);
    const result = parsed(edited).result;
    assert.deepEqual(result.rows.map((row: any) => [row.id, row.origin, row.edited, row.action, row.start]), [
      // r1 no longer fits before the meeting row at 10:00: after it.
      ['r1', 'proposed', true, 'add', '10:30'], ['r2', 'proposed', false, 'add', '10:00'], ['r3', 'jira', true, 'delete', null],
      ['r4', 'added', true, 'add', '12:00'], ['r5', 'left_out', true, 'add', '12:20'],
    ]);
    assert.deepEqual(result.left_out, []);
    assert.equal(result.corrections.length, 4);
    // Generate now: the edited, added, left out and Jira rows stay, wl-1 is refreshed, not added
    // twice; the untouched r2 is replaced.
    await t.run(DAY, proposal(DAY, [{ issue: 'ABC-3', minutes: 50, comment: 'logged', kind: 'task', worklog_id: 'wl-1' }, { issue: 'ABC-6', minutes: 10, comment: '', kind: 'task' }]));
    const again = parsed(await t.get(`api/worklog/${DAY}`));
    assert.deepEqual(again.rows.map((row: any) => [row.id, row.issue, row.minutes, row.action]), [['r1', 'ABC-1', 90, 'add'], ['r3', 'ABC-3', 45, 'delete'], ['r4', 'ABC-5', 20, 'add'], ['r5', 'ABC-4', 15, 'add'], ['r6', 'ABC-6', 10, 'add']]);
    assert.equal(again.rows[1].jira.minutes, 50);
    // Approve on the remote port needs the date as confirm; locally it does not.
    const unconfirmed = await t.remotePost(`api/worklog/${DAY}/approve`, {});
    assert.deepEqual([error(unconfirmed), parsed(unconfirmed).error.message], [{ status: 409, code: 'confirm_required' }, `From another device, worklog-approve needs "confirm": the day's date (${DAY}).`]);
    assert.deepEqual(error(await t.remotePost(`api/worklog/${DAY}/approve`, { confirm: '2026-11-09' })), { status: 409, code: 'confirm_required' });
    assert.equal(parsed(await t.get(`api/worklog/${DAY}`)).state, 'pending');
    // Adds to write without the site and the hook: worklog_jira_unset, the day stays pending.
    assert.deepEqual(error(await t.remotePost(`api/worklog/${DAY}/approve`, { confirm: DAY })), { status: 409, code: 'worklog_jira_unset' });
    assert.equal(parsed(await t.get(`api/worklog/${DAY}`)).state, 'pending');
    assert.equal((await t.post('api/worklog/settings', { site: 'example.atlassian.net', hook: t.command })).status, 200);
    // The site and the hook set, the jira_account_id not: still worklog_jira_unset, no session, the day pending.
    const noId = await t.remotePost(`api/worklog/${DAY}/approve`, { confirm: DAY });
    assert.deepEqual([error(noId), parsed(noId).error.message], [
      { status: 409, code: 'worklog_jira_unset' },
      'Approve writes 5 worklogs to Jira and needs the worklog settings "site" (the Jira site\'s host), "hook" (the absolute path of your allowlist hook) and "jira_account_id" (your Jira accountId). Set all three first.',
    ]);
    assert.deepEqual([parsed(await t.get(`api/worklog/${DAY}`)).state, t.fake.sessions], ['pending', 0]);
    assert.equal((await t.post('api/worklog/settings', { jira_account_id: ACCOUNT_ID })).status, 200);
    // The fake session writes nothing: the adds fail, the deleted Jira row's worklog id (wl-1) is no
    // Jira id, so its delete fails before the session; the answer is the day.
    const approved = await t.remotePost(`api/worklog/${DAY}/approve`, { confirm: DAY });
    assert.deepEqual([approved.status, parsed(approved).result.state, t.fake.sessions], [200, 'partly_logged', 1]);
    const unwritten = 'not written: the session ended without a write of it that passed the checks';
    const notJiraId = 'worklog id "wl-1" is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand';
    assert.deepEqual(parsed(approved).result.rows.map((row: any) => [row.id, row.action, row.result, row.reason]), [
      ['r1', 'add', 'failed', unwritten], ['r3', 'delete', 'failed', notJiraId],
      ['r4', 'add', 'failed', unwritten], ['r5', 'add', 'failed', unwritten],
      ['r6', 'add', 'failed', unwritten],
    ]);
    const list = parsed(await t.get('api/worklog'));
    assert.deepEqual([list.open.map((day: any) => [day.date, day.state]), list.history], [[[DAY, 'partly_logged']], []]);
    // A partly_logged day takes the rows, approve and dismiss, not a run.
    assert.deepEqual(error(await t.post('api/worklog/run', { date: DAY })), { status: 409, code: 'day_not_open' });
    // A closed day refuses every action.
    await t.worklog.store.writeDay({ ...newDay('2026-11-04', NOW), state: 'approved', run_started_at: null });
    for (const [path, body] of [['api/worklog/2026-11-04/rows', { rows: [] }], ['api/worklog/2026-11-04/approve', {}], ['api/worklog/2026-11-04/dismiss', { reason: 'other' }], ['api/worklog/run', { date: '2026-11-04' }]] as const) {
      assert.deepEqual(error(await t.post(path, body)), { status: 409, code: 'day_not_open' }, path);
    }
    // Dismiss: a failed day, and a pending one approved locally without confirm.
    await t.run('2026-11-09', { ok: false, reason: 'The command exited with code 1.', log: 'no calendar\n[exit code 1]\n' });
    const failed = parsed(await t.get('api/worklog/2026-11-09'));
    assert.deepEqual([failed.state, failed.failure], ['failed', { reason: 'The command exited with code 1.', log: 'no calendar\n[exit code 1]\n' }]);
    assert.deepEqual(error(await t.post('api/worklog/2026-11-09/rows', { rows: [] })), { status: 409, code: 'day_not_open' });
    assert.deepEqual(error(await t.post('api/worklog/2026-11-09/approve', {})), { status: 409, code: 'day_not_open' });
    assert.deepEqual(error(await t.post('api/worklog/2026-11-09/dismiss', { reason: 'sick' })), { status: 400, code: 'invalid_body' });
    const dismissed = await t.post('api/worklog/2026-11-09/dismiss', { reason: 'vacation' });
    assert.deepEqual([dismissed.status, parsed(dismissed).result.state, parsed(dismissed).result.dismiss_reason], [200, 'dismissed', 'vacation']);
    // Generate now is refused on a dismissed day and on a logged one too.
    await t.worklog.store.writeDay({ ...newDay('2026-11-05', NOW), state: 'logged', run_started_at: null });
    for (const date of ['2026-11-09', '2026-11-05']) {
      assert.deepEqual(error(await t.post('api/worklog/run', { date })), { status: 409, code: 'day_not_open' }, date);
    }
    // A day without a row to write closes as logged at once; dismiss takes a partly_logged day.
    await t.run('2026-11-06', proposal('2026-11-06', []));
    const logged = await t.post('api/worklog/2026-11-06/approve', {});
    assert.deepEqual([logged.status, parsed(logged).result.state], [200, 'logged']);
    assert.equal(parsed(await t.post(`api/worklog/${DAY}/dismiss`, { reason: 'by_hand' })).result.state, 'dismissed');
    assert.deepEqual(parsed(await t.get('api/worklog')).open, []);
  } finally {
    await t.close();
  }
});

test('the rows request takes up to MAX_WORKLOG_ROWS_BODY_BYTES (256 KiB): a normal day\'s list passes, a body over the limit is refused before it is read', async () => {
  const t = await setUp();
  try {
    await saveRegistry({ workspaces: {}, worklog: { on: true, command: t.command } }, t.configDir);
    const DAY = '2026-11-10';
    const rows = Array.from({ length: 30 }, (_unused, index) => ({ issue: `ABC-${index + 1}`, minutes: 15, comment: 'review', kind: 'task' as const }));
    await t.run(DAY, proposal(DAY, rows));
    const shown = parsed(await t.get(`api/worklog/${DAY}`));
    const all = shown.rows.map((row: any) => ({ id: row.id, issue: row.issue, minutes: 20, comment: row.comment, kind: row.kind }));
    const normal = await t.post(`api/worklog/${DAY}/rows`, { rows: all });
    assert.equal(normal.status, 200, normal.body.slice(0, 300));
    assert.equal(parsed(normal).result.total_minutes, 30 * 20);
    // Over the limit: the dashboard's too-large refusal, and the day stays as it was.
    const over = { rows: [...all, { issue: `A${'B'.repeat(MAX_WORKLOG_ROWS_BODY_BYTES)}-1`, minutes: 5, comment: '', kind: 'task' }] };
    assert.ok(Buffer.byteLength(JSON.stringify(over)) > MAX_WORKLOG_ROWS_BODY_BYTES);
    assert.deepEqual(error(await t.post(`api/worklog/${DAY}/rows`, over)), { status: 413, code: 'body_too_large' });
    assert.equal(parsed(await t.get(`api/worklog/${DAY}`)).rows.length, 30);
  } finally {
    await t.close();
  }
});

test('without the worklog the routes answer an empty 404', async () => {
  const state = await mkdtemp(join(temp, 'none-'));
  const dashboard = await startDashboard(0, state, new JobStore(state), fakeActions());
  try {
    for (const reply of [await fetchRaw(new URL('api/worklog', dashboard.url)), await fetchRaw(new URL('api/worklog/2026-11-10', dashboard.url)), await act(dashboard.url, 'api/worklog/run', {}), await act(dashboard.url, 'api/worklog/2026-11-10/approve', {})]) {
      assert.deepEqual([reply.status, reply.body], [404, '']);
    }
  } finally {
    await dashboard.close();
  }
});
