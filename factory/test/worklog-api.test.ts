// The daily worklog's dashboard API (src/dashboard.ts with src/worklog.ts) in process, with a real
// Worklog over a fake proposal command and the remote port: the reads, the settings (command only
// from this machine, turning on needs an executable command, the jira_account_id a non-empty
// string), worklog_off, a run that answers at once, run_busy, invalid_date, the row request's
// rules, Generate now without a duplicated worklog_id, start times around meeting rows, approve's
// confirmation on the remote port, approve without the site and the hook, or without the
// jira_account_id (worklog_jira_unset, no session), and its partly_logged answer over a fake write
// session, the hook only from this machine, dismiss, day_not_open, the causes of the failed days,
// several failed days run by one request with what leaves one alone and what ends the waiting, a
// dismissal of failed days alone, and the routes' 404 without the worklog.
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
import { dateOf, daysBetween, localDate, newDay, type Proposal, workdayBefore } from '../src/worklog-store.js';
import { Worklog } from '../src/worklog.js';
import { act, fakeActions, fetchRaw, type Reply } from './support/dashboard-client.js';
import { until } from './support/pause.js';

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
  return { state, configDir, command, worklog, dashboard, post, remotePost, get, run, fake, outcomes, release, close: () => dashboard.close() };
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

// The line of notConnected in worklog-scripts.test.ts, as propose.sh prints it.
const notConnected = (name: string, status: string): string =>
  `The MCP server "${name}" is not connected (${status}): sign in to it in Claude Code (/mcp in an interactive session), then run again.\n`;
const EXIT_1 = 'The command exited with code 1; its log says why. Fix it and run the day again.';
const signedOut = { reason: EXIT_1, log: `${notConnected('atlassian', 'needs-auth')}[exit code 1]\n` };

type Service = Awaited<ReturnType<typeof setUp>>;
async function turnOn(t: Service): Promise<void> {
  await saveRegistry({ workspaces: {}, worklog: { on: true, command: t.command } }, t.configDir);
}
const fail = async (t: Service, failure: { reason: string; log: string }, ...dates: string[]): Promise<void> => {
  for (const date of dates) {
    await t.worklog.store.writeDay({ ...newDay(date, NOW), state: 'failed', run_started_at: null, failure });
  }
};
const states = async (t: Service, ...dates: string[]): Promise<Array<string | undefined>> => Promise.all(dates.map(async (date) => (await t.worklog.store.read(date))?.state));
// Ends the run at work and waits until the command was asked for count days.
async function next(t: Service, count: number): Promise<void> {
  await until('the run at work', async () => t.fake.waiting.length > 0);
  t.release();
  await until(`run ${count}`, async () => t.fake.dates.length === count && t.fake.waiting.length > 0);
}
const turns = async (t: Service): Promise<{ running: string | null; waiting: string[]; open: string[] }> => {
  const list = parsed(await t.get('api/worklog'));
  return { running: list.running?.date ?? null, waiting: list.waiting, open: list.open.map((day: any) => `${day.date} ${day.state}`) };
};

test('the cause of a failed day: the same for the same reason and log, the last line of the command, and the server that needs a sign-in', async () => {
  const t = await setUp();
  try {
    await turnOn(t);
    const signedIn = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'];
    const other = ['2026-10-28', '2026-10-29', '2026-10-30'];
    await fail(t, signedOut, ...signedIn);
    await fail(t, { reason: EXIT_1, log: 'reading the rules\nno calendar today\n\n[exit code 1]\n' }, ...other);
    await fail(t, { ...signedOut, reason: 'The command was ended by SIGTERM; its log says why. Fix it and run the day again.' }, '2026-11-09');
    await t.run('2026-11-10');
    const { open } = parsed(await t.get('api/worklog'));
    const cause = (date: string): any => open.find((day: any) => day.date === date).cause;
    const groups = new Map<string, string[]>();
    for (const day of open.filter((each: any) => each.cause !== undefined)) {
      groups.set(day.cause.id, [...(groups.get(day.cause.id) ?? []), day.date]);
    }
    assert.deepEqual([...groups.values()], [other, signedIn, ['2026-11-09']]);
    assert.deepEqual([cause('2026-11-02').line, cause('2026-11-02').server], [notConnected('atlassian', 'needs-auth').trim(), 'atlassian']);
    assert.deepEqual([cause('2026-10-28').line, cause('2026-10-28').server], ['no calendar today', null]);
    assert.equal(cause('2026-11-09').server, 'atlassian');
    assert.equal(cause('2026-11-10'), undefined, 'a day that waits for approval has no cause');

    // Which line, and whether it asks for a sign-in.
    const cases: Array<[string, string, string | null]> = [
      [`${notConnected('atlassian', 'failed')}[exit code 1]\n`, notConnected('atlassian', 'failed').trim(), null],
      [`${notConnected('claude_ai_Google_Calendar', 'needs-auth')}[exit code 1]\n`, notConnected('claude_ai_Google_Calendar', 'needs-auth').trim(), 'claude_ai_Google_Calendar'],
      ['[error] no calendar\n[ended by SIGKILL]\n[a process of the command\'s group did not end after SIGKILL]\n', '[error] no calendar', null],
      ['[the log\'s start is cut: only its last 64 KB are kept]\n\n[not started: ENOENT]\n', EXIT_1, null],
      ['[exit code 0]\n', EXIT_1, null], ['', EXIT_1, null],
    ];
    for (const [log, line, server] of cases) {
      await fail(t, { reason: EXIT_1, log }, '2026-11-09');
      const got = parsed(await t.get('api/worklog')).open.find((day: any) => day.date === '2026-11-09').cause;
      assert.deepEqual([got.line, got.server], [line, server], log);
    }
  } finally {
    await t.close();
  }
});

test('several failed days in one request run one after the other: the answer names the first, the others wait among the open days, no other run starts meanwhile, a failure goes on to the next, and a day dismissed while it waits is left alone', async () => {
  const t = await setUp();
  try {
    await turnOn(t);
    const [first, second, third] = ['2026-11-05', '2026-11-06', '2026-11-09'] as const;
    const again: RunOutcome = { ok: false, reason: 'The command exited with code 1.', log: 'still no calendar\n[exit code 1]\n' };
    await fail(t, signedOut, first, second, third);
    t.fake.hold = true;
    t.outcomes.push(again);
    const started = await t.post('api/worklog/run', { dates: [first, second, third] });
    assert.deepEqual([started.status, parsed(started).result], [200, { date: first, state: 'proposing' }]);
    assert.deepEqual(await turns(t), { running: first, waiting: [second, third], open: [`${second} failed`, `${third} failed`] });
    assert.equal(t.worklog.running, true);
    for (const body of [{}, { date: second }, { dates: [second] }]) {
      assert.deepEqual(error(await t.post('api/worklog/run', body)), { status: 409, code: 'run_busy' }, JSON.stringify(body));
    }
    await assert.rejects(t.worklog.startNew('2026-11-10'), { code: 'run_busy' });

    // The first fails again, with its new cause; the second starts, and the third is dismissed meanwhile.
    await next(t, 2);
    assert.deepEqual(await turns(t), { running: second, waiting: [third], open: [`${first} failed`, `${third} failed`] });
    assert.equal(parsed(await t.get('api/worklog')).open[0].cause.line, 'still no calendar');
    assert.equal((await t.post(`api/worklog/${third}/dismiss`, { reason: 'vacation' })).status, 200);
    assert.deepEqual((await turns(t)).waiting, []);
    t.release();
    await t.worklog.settled();
    assert.deepEqual([t.fake.dates, await states(t, first, second, third)], [[first, second], ['failed', 'pending', 'dismissed']]);
    assert.deepEqual(await turns(t), { running: null, waiting: [], open: [`${first} failed`, `${second} pending`] });

    // The middle one dismissed: the one after it starts when the first ends.
    const [one, two, three] = ['2026-10-28', '2026-10-29', '2026-10-30'] as const;
    await fail(t, signedOut, one, two, three);
    t.fake.dates.length = 0;
    assert.equal((await t.post('api/worklog/run', { dates: [one, two, three] })).status, 200);
    assert.equal((await t.post(`api/worklog/${two}/dismiss`, { reason: 'other', failed: true })).status, 200);
    await next(t, 2);
    assert.deepEqual(await turns(t).then(({ running, waiting }) => [running, waiting]), [three, []]);
    t.release();
    await t.worklog.settled();
    assert.deepEqual([t.fake.dates, await states(t, one, two, three)], [[one, three], ['pending', 'dismissed', 'pending']]);
  } finally {
    await t.close();
  }
});

test('between two days of one request the list shows no day twice: the day that ended is open alone, the next one waits until its record says proposing, and one dismissed meanwhile never shows as at work', async () => {
  for (const dismissed of [false, true]) {
    const t = await setUp();
    try {
      await turnOn(t);
      const [first, second, third] = ['2026-11-05', '2026-11-06', '2026-11-09'] as const;
      await fail(t, signedOut, first, second, third);
      t.fake.hold = true;
      assert.equal((await t.post('api/worklog/run', { dates: [first, second, third] })).status, 200);
      // From here on the queue's first work is the end of the first day, its second the claim of the next.
      const serial = t.worklog.store.serial.bind(t.worklog.store);
      let goOn: (() => void) | undefined;
      let atEnd: Awaited<ReturnType<Worklog['list']>> | undefined;
      const claimLater: typeof serial = async (work) => {
        t.worklog.store.serial = serial;
        await new Promise<void>((resolve) => { goOn = resolve; });
        return serial(work);
      };
      t.worklog.store.serial = async (work) => {
        t.worklog.store.serial = serial;
        const done = await serial(work);
        atEnd = await t.worklog.list();
        t.worklog.store.serial = claimLater;
        return done;
      };
      t.release();
      await until('the claim of the next day', async () => goOn !== undefined);
      assert.deepEqual([atEnd?.running, atEnd?.waiting, atEnd?.open.map((day) => `${day.date} ${day.state}`)], [null, [second, third], [`${first} pending`, `${second} failed`, `${third} failed`]]);
      assert.deepEqual(await turns(t), { running: null, waiting: [second, third], open: [`${first} pending`, `${second} failed`, `${third} failed`] });
      assert.equal(t.worklog.running, true);
      assert.deepEqual(error(await t.post('api/worklog/run', { date: third })), { status: 409, code: 'run_busy' });
      if (dismissed) {
        assert.equal((await t.post(`api/worklog/${second}/dismiss`, { reason: 'vacation', failed: true })).status, 200);
        assert.deepEqual(await turns(t), { running: null, waiting: [third], open: [`${first} pending`, `${third} failed`] });
      }
      goOn!();
      await until('the next run', async () => t.fake.dates.length === 2);
      assert.deepEqual(await turns(t), dismissed
        ? { running: third, waiting: [], open: [`${first} pending`] }
        : { running: second, waiting: [third], open: [`${first} pending`, `${third} failed`] });
      t.fake.hold = false;
      t.release();
      await t.worklog.settled();
      assert.deepEqual(await states(t, first, second, third), ['pending', dismissed ? 'dismissed' : 'pending', 'pending']);
      // A dismissal that was asked for while the day waited comes too late: its proposal stays.
      assert.deepEqual(error(await t.post(`api/worklog/${third}/dismiss`, { reason: 'vacation', failed: true })), { status: 409, code: 'day_not_open' });
      assert.deepEqual(await states(t, third), ['pending']);
    } finally {
      await t.close();
    }
  }
});

test('requests for several days that start nothing, and one unfit day among others is left alone; one date and none work as for a single run', async () => {
  const t = await setUp();
  try {
    await turnOn(t);
    const [pending, missing, old, failed] = ['2026-11-05', '2026-11-06', '2026-08-03', '2026-11-09'] as const;
    await t.run(pending);
    await fail(t, signedOut, old, failed);
    t.fake.dates.length = 0;
    const files = async (): Promise<unknown[]> => t.worklog.store.list();
    const before = await files();
    for (const body of [{ dates: [failed, failed] }, { dates: [] }, { dates: [failed], date: failed }, { dates: failed }, { dates: [1] }, { dates: null }]) {
      assert.deepEqual(error(await t.post('api/worklog/run', body)), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
    }
    const refusals: Array<[string[], number, string]> = [
      [[pending], 409, 'day_not_open'], [[missing], 404, 'day_not_found'], [[old], 400, 'invalid_date'], [[missing, old, pending], 404, 'day_not_found'], [[old, missing], 400, 'invalid_date'],
    ];
    for (const [dates, status, code] of refusals) {
      assert.deepEqual(error(await t.post('api/worklog/run', { dates })), { status, code }, dates.join());
      assert.equal(t.worklog.running, false);
    }
    assert.deepEqual([await files(), t.fake.dates], [before, []], 'nothing ran and nothing was written');

    const mixed = await t.post('api/worklog/run', { dates: [old, pending, failed, missing] });
    assert.deepEqual([mixed.status, parsed(mixed).result.date], [200, failed]);
    await t.worklog.settled();
    assert.deepEqual([t.fake.dates, await states(t, old, pending, failed, missing)], [[failed], ['failed', 'pending', 'pending', undefined]]);

    // One date takes a pending day and a missing one; {} takes the previous working day.
    await t.run(pending);
    await t.run(missing);
    const none = await t.post('api/worklog/run', {});
    assert.equal(parsed(none).result.date, '2026-11-10');
    await t.worklog.settled();
    assert.deepEqual(t.fake.dates, [failed, pending, missing, '2026-11-10']);
  } finally {
    await t.close();
  }
});

test('a request takes any number of days: of 201 failed days the ones young enough run in order, the others stay', async () => {
  const t = await setUp();
  try {
    await turnOn(t);
    const days = Array.from({ length: 201 }, (_unused, index) => localDate(workdayBefore(NOW, 201 - index)));
    await fail(t, signedOut, ...days);
    const young = days.filter((date) => daysBetween(dateOf(date)!, NOW) <= 60);
    assert.ok(young.length > 1 && young.length < days.length);
    const reply = await t.post('api/worklog/run', { dates: days });
    assert.deepEqual([reply.status, parsed(reply).result?.date], [200, young[0]]);
    await t.worklog.settled();
    assert.deepEqual(t.fake.dates, young);
    assert.deepEqual(new Set(await states(t, ...days.slice(0, -young.length))), new Set(['failed']));
  } finally {
    await t.close();
  }
});

test('what ends the waiting: the worklog off, a record that cannot be written and the end of the service leave the waiting days failed and a later run starts; a command that cannot be started fails its day and the next one runs', async () => {
  const dates = ['2026-11-05', '2026-11-06', '2026-11-09'];
  const [first = '', second = '', third = ''] = dates;
  const ends: Array<[string, (t: Service) => Promise<void>]> = [
    ['off', async (t) => void (await t.post('api/worklog/settings', { on: false }))],
    ['not written', async (t) => {
      const write = t.worklog.store.writeDay.bind(t.worklog.store);
      t.worklog.store.writeDay = (day) => (day.date === second && day.state === 'proposing' ? Promise.reject(new Error('ENOSPC')) : write(day));
    }],
    ['closed', async (t) => t.worklog.close()],
  ];
  for (const [name, end] of ends) {
    const t = await setUp();
    try {
      await turnOn(t);
      await fail(t, signedOut, ...dates);
      t.fake.hold = true;
      assert.equal((await t.post('api/worklog/run', { dates })).status, 200, name);
      await end(t);
      t.release();
      await t.worklog.settled();
      assert.deepEqual([t.worklog.running, t.fake.dates, await states(t, ...dates)], [false, [first], ['pending', 'failed', 'failed']], name);
      assert.deepEqual(await turns(t), { running: null, waiting: [], open: [`${first} pending`, `${second} failed`, `${third} failed`] }, name);
      if (name === 'closed') {
        const anew = new Worklog({ stateDir: t.state, configDir: t.configDir, now: () => NOW, run: async () => assert.fail('nothing starts by itself') });
        assert.deepEqual([await anew.recoverInterrupted(), anew.running, (await anew.list()).waiting], [[], false, []]);
      }
      t.fake.hold = false;
      await turnOn(t);
      await t.run(third);
      assert.deepEqual(await states(t, third), ['pending'], name);
    } finally {
      await t.close();
    }
  }

  // The real command: it takes away its own right to run, so the days after the first cannot start it.
  const t = await setUp();
  try {
    await turnOn(t);
    await fail(t, signedOut, ...dates);
    await writeFile(t.command, '#!/bin/sh\nchmod 600 "$0"\necho "no calendar on $1" >&2\nexit 1\n');
    const real = new Worklog({ stateDir: t.state, configDir: t.configDir, now: () => NOW });
    assert.equal((await real.start(dates)).date, first);
    await real.settled();
    const lines = (await real.list()).open.map((day) => [day.date, day.state, day.cause?.line]);
    const notStarted = 'The command could not be started (EACCES). Set "worklog.command" to an executable file.';
    assert.deepEqual(lines, [[first, 'failed', `no calendar on ${first}`], [second, 'failed', notStarted], [third, 'failed', notStarted]]);
  } finally {
    await t.close();
  }
});

test('a dismissal with "failed" takes only a day that is still failed; without it any open day', async () => {
  const t = await setUp();
  try {
    await turnOn(t);
    await fail(t, signedOut, '2026-11-05');
    await t.run('2026-11-06');
    const refused = await t.post('api/worklog/2026-11-06/dismiss', { reason: 'vacation', failed: true });
    assert.deepEqual([error(refused), await states(t, '2026-11-06')], [{ status: 409, code: 'day_not_open' }, ['pending']]);
    assert.deepEqual(error(await t.post('api/worklog/2026-11-05/dismiss', { reason: 'vacation', failed: false })), { status: 400, code: 'invalid_body' });
    assert.equal(parsed(await t.post('api/worklog/2026-11-05/dismiss', { reason: 'by_hand', failed: true })).result.dismiss_reason, 'by_hand');
    assert.equal((await t.post('api/worklog/2026-11-06/dismiss', { reason: 'vacation' })).status, 200);
    assert.deepEqual(await states(t, '2026-11-05', '2026-11-06'), ['dismissed', 'dismissed']);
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
