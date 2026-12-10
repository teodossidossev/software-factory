// The daily worklog's settings (src/registry.ts worklog) and timer (src/worklog-schedule.ts) with
// a fake clock and a fake proposal command: off writes nothing; the switch-on date is set by the
// first tick that finds it on, a hand edit and a switch on after off too; it runs at the earliest
// of the digest's times on Monday to Friday for the previous working day, catches up the oldest
// missing candidate day and never one outside the window; a `proposing` day without a run fails as
// interrupted; old closed days are pruned; no workspace has to follow the digest; one run at a time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FactoryError } from '../src/errors.js';
import { parseRegistry, type Registry, saveRegistry, worklogSettings } from '../src/registry.js';
import { candidateDays, WorklogSchedule } from '../src/worklog-schedule.js';
import { localDate, newDay, workdayBefore } from '../src/worklog-store.js';
import { type RunCommand, Worklog } from '../src/worklog.js';

let temp: string;
let count = 0;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-worklog-schedule-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// Monday 2026-11-09 to Sunday 2026-11-15, local time.
const day = (date: number, hours = 9, minutes = 0): Date => new Date(2026, 10, date, hours, minutes);
const MON = 9;
const TUE = 10;
const WED = 11;
const SAT = 14;
const SUN = 15;

// A fake command: a valid proposal of the date; with hold, each run waits for its release.
function fakeRun(hold = false): RunCommand & { dates: string[]; release: () => void } {
  let waiting: Array<() => void> = [];
  const run = Object.assign(async (_command: string, date: string) => {
    run.dates.push(date);
    if (hold) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    return { ok: true as const, proposal: { version: 1 as const, date, rows: [{ issue: 'ABC-1', minutes: 60, comment: '', kind: 'task' as const }], left_out: [], meetings: [] }, log: '' };
  }, {
    dates: [] as string[],
    release: () => {
      const all = waiting;
      waiting = [];
      all.forEach((resolve) => resolve());
    },
  });
  return run;
}

async function setUp(worklog: Registry['worklog'], now: Date, options: { digest?: Registry['digest']; hold?: boolean; workspaces?: Registry['workspaces'] } = {}) {
  count += 1;
  const configDir = join(temp, `config-${count}`);
  const stateDir = join(temp, `state-${count}`);
  const write = (block: Registry['worklog']): Promise<void> => saveRegistry({
    workspaces: options.workspaces ?? {}, ...(options.digest !== undefined ? { digest: options.digest } : {}), ...(block !== undefined ? { worklog: block } : {}),
  }, configDir);
  await write(worklog);
  const clock = { now };
  const run = fakeRun(options.hold);
  const service = new Worklog({ stateDir, configDir, now: () => clock.now, run });
  const schedule = new WorklogSchedule({ worklog: service, configDir, now: () => clock.now });
  // One tick, then the run it started to its end.
  const tick = async (): Promise<string | null> => {
    const started = await schedule.tick();
    if (!options.hold) {
      await service.settled();
    }
    return started;
  };
  return { clock, run, service, schedule, tick, write, stateDir, meta: async () => JSON.parse(await readFile(join(stateDir, 'worklog', 'meta.json'), 'utf8')) };
}

const ON = { on: true, command: '/usr/bin/true' };

test('settings: absent or off is off; the default command is the repository\'s scripts/worklog/propose.sh; day_minutes 60 to 720, 480 by default; site, hook and jira_account_id absent are null; the jira_account_id kept exactly; an unknown key is refused', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  assert.deepEqual(worklogSettings({ workspaces: {} }), { on: false, command: join(root, 'scripts/worklog/propose.sh'), command_default: true, day_minutes: 480, site: null, hook: null, jira_account_id: null });
  assert.equal(worklogSettings({ workspaces: {}, worklog: { on: false } }).on, false);
  assert.deepEqual(worklogSettings({ workspaces: {}, worklog: { on: true, command: '/opt/propose', day_minutes: 420 } }), { on: true, command: '/opt/propose', command_default: false, day_minutes: 420, site: null, hook: null, jira_account_id: null });
  const parse = (worklog: unknown) => parseRegistry(JSON.stringify({ workspaces: {}, worklog }));
  assert.equal(worklogSettings(parse({ on: true, day_minutes: 60 })).day_minutes, 60);
  assert.equal(worklogSettings(parse({ on: true, day_minutes: 720 })).day_minutes, 720);
  assert.equal(worklogSettings(parse({ on: true })).jira_account_id, null);
  const accountId = '712020:0f1e2d3c-4b5a-6789-abcd-ef0123456789';
  const jira = worklogSettings(parse({ on: true, site: 'example.atlassian.net', hook: '/opt/hook.py', jira_account_id: accountId }));
  assert.deepEqual([jira.site, jira.hook, jira.jira_account_id], ['example.atlassian.net', '/opt/hook.py', accountId]);
  // The accountId's round trip through the file: exactly as written, its colon included.
  assert.equal(parseRegistry(JSON.stringify(parse({ jira_account_id: accountId }))).worklog?.jira_account_id, accountId);
  for (const worklog of [
    { day_minutes: 59 }, { day_minutes: 721 }, { day_minutes: 90.5 }, { on: true, site: 'https://example.atlassian.net' }, { hook: 'hook.py' }, { user: 'me' }, { command: 'propose.sh' }, { on: 'yes' },
    { jira_account_id: '' }, { jira_account_id: 42 }, { jira_account_id: null }, { jira_account_id: { accountId } },
  ]) {
    assert.throws(() => parse(worklog), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && /worklog/.test(error.message), JSON.stringify(worklog));
  }
});

test('off: no timer work and nothing written; an existing meta.json is marked seen_off; on again starts a new window from that day', async () => {
  for (const block of [undefined, { on: false }]) {
    const { tick, stateDir } = await setUp(block, day(TUE));
    assert.equal(await tick(), null);
    assert.equal(existsSync(join(stateDir, 'worklog')), false, JSON.stringify(block));
  }
  // The first tick with on: true sets the switch-on date, even when the file was edited by hand.
  const { clock, tick, write, meta, run } = await setUp(ON, day(TUE, 7, 0));
  assert.equal(await tick(), null);
  assert.deepEqual(await meta(), { on_since: '2026-11-10', seen_off: false });
  clock.now = day(WED, 7, 0);
  await tick();
  assert.deepEqual(await meta(), { on_since: '2026-11-10', seen_off: false }, 'a tick that finds it on keeps the date');
  await write({ ...ON, on: false });
  assert.equal(await tick(), null);
  assert.deepEqual(await meta(), { on_since: '2026-11-10', seen_off: true });
  // Switched on again two days later: the window starts the working day before.
  clock.now = day(13, 8, 0);
  await write(ON);
  assert.equal(await tick(), '2026-11-12');
  assert.deepEqual(await meta(), { on_since: '2026-11-13', seen_off: false });
  assert.deepEqual(run.dates, ['2026-11-12']);
});

test('the schedule: at the earliest digest time on a Tuesday it proposes Monday, on Monday Friday; nothing on a weekend or before the time; no workspace needs to follow the digest', async () => {
  const tuesday = await setUp(ON, day(TUE, 7, 59));
  assert.equal(await tuesday.tick(), null);
  tuesday.clock.now = day(TUE, 8, 0);
  assert.equal(await tuesday.tick(), '2026-11-09');
  assert.equal((await tuesday.service.show('2026-11-09')).state, 'pending');
  // The same day again: nothing, it has a record.
  assert.equal(await tuesday.tick(), null);
  assert.deepEqual(tuesday.run.dates, ['2026-11-09']);
  const monday = await setUp(ON, day(MON, 8, 0));
  assert.equal(await monday.tick(), '2026-11-06');
  for (const date of [SAT, SUN]) {
    const weekend = await setUp(ON, day(date, 12, 0), { digest: { weekdays_only: false } });
    assert.equal(await weekend.tick(), null);
    assert.deepEqual(weekend.run.dates, []);
  }
  // The earliest of the digest's times, whatever their order; weekdays_only: false changes nothing.
  const times = await setUp(ON, day(WED, 7, 29), { digest: { times: ['12:00', '07:30'], weekdays_only: false } });
  assert.equal(await times.tick(), null);
  times.clock.now = day(WED, 7, 30);
  assert.equal(await times.tick(), '2026-11-10');
  // A workspace that follows nothing.
  const unfollowed = await setUp(ON, day(WED, 9, 0), { workspaces: { app: { read_checkout: '/srv/app' } } });
  assert.equal(await unfollowed.tick(), '2026-11-10');
});

test('catch-up: the oldest candidate day without a record, from the working day before the switch-on date or 10 working days back, never one outside', async () => {
  // Switched on long ago: 10 working days back from Wednesday 2026-11-25.
  const now = new Date(2026, 10, 25, 9, 0);
  const { tick, service, run } = await setUp(ON, now);
  await service.store.writeMeta({ on_since: '2026-09-01', seen_off: false });
  const window = candidateDays(now, '2026-09-01');
  assert.deepEqual(window, ['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24']);
  assert.equal(window[0], localDate(workdayBefore(now, 10)));
  // A day of the window recorded by hand is skipped.
  await service.store.writeDay({ ...newDay('2026-11-11', now), state: 'dismissed', run_started_at: null });
  for (const expected of window.slice(1)) {
    assert.equal(await tick(), expected);
  }
  assert.equal(await tick(), null);
  assert.deepEqual(run.dates, window.slice(1));
  // Switched on Tuesday: from Monday on, nothing before it.
  assert.deepEqual(candidateDays(now, '2026-11-24'), ['2026-11-23', '2026-11-24']);
  // Switched on on a Monday: the Friday before is the first.
  assert.deepEqual(candidateDays(new Date(2026, 10, 10, 9), '2026-11-09'), ['2026-11-06', '2026-11-09']);
  // Switched on today: yesterday only.
  assert.deepEqual(candidateDays(now, '2026-11-25'), ['2026-11-24']);
});

test('a proposing day without a run fails as interrupted; old closed days are pruned, open ones stay', async () => {
  const now = day(WED, 9, 0);
  const { tick, service } = await setUp(ON, now);
  await service.store.writeMeta({ on_since: '2026-11-11', seen_off: false });
  await service.store.writeDay(newDay('2026-11-10', now));
  await service.store.writeDay({ ...newDay('2026-08-03', now), state: 'approved', run_started_at: null });
  await service.store.writeDay({ ...newDay('2026-08-04', now), state: 'failed', run_started_at: null });
  assert.equal(await tick(), null);
  const interrupted = await service.show('2026-11-10');
  assert.equal(interrupted.state, 'failed');
  assert.equal(interrupted.failure!.reason, 'interrupted');
  assert.deepEqual(await service.store.dates(), ['2026-08-04', '2026-11-10']);
  // The service's own recovery (sf serve's start) leaves the running day alone.
  assert.deepEqual(await service.recoverInterrupted(), []);
});

test('off, the start-up recovery reads and writes no day: a proposing day left by an earlier sf serve stays until the worklog is on', async () => {
  const now = day(WED, 9, 0);
  const { service, write } = await setUp({ on: false }, now);
  await service.store.writeDay(newDay('2026-11-10', now));
  const before = await readFile(service.store.path('2026-11-10'), 'utf8');
  assert.deepEqual(await service.recoverInterrupted(), []);
  assert.equal(await readFile(service.store.path('2026-11-10'), 'utf8'), before);
  await write(ON);
  assert.deepEqual(await service.recoverInterrupted(), ['2026-11-10']);
});

test('the timer starts a day only while it has no record, checked in the step that claims it: a day recorded by hand meanwhile is not run again', async () => {
  const now = day(WED, 9, 0);
  const { service, run } = await setUp(ON, now);
  await service.start('2026-11-10');
  await service.settled();
  assert.equal(await service.startNew('2026-11-10'), null);
  assert.equal(service.running, false);
  assert.deepEqual(run.dates, ['2026-11-10']);
  assert.deepEqual(await service.startNew('2026-11-09'), { date: '2026-11-09', state: 'proposing' });
  await service.settled();
  assert.deepEqual(run.dates, ['2026-11-10', '2026-11-09']);
});

test('a day still proposing without its run is refused (day_not_open) until the recovery marks it failed; then it runs again', async () => {
  const now = day(WED, 9, 0);
  const { service, run } = await setUp(ON, now);
  await service.store.writeDay(newDay('2026-11-10', now));
  await assert.rejects(service.start('2026-11-10'), (error: unknown) => error instanceof FactoryError && error.code === 'day_not_open' && /is proposing; .*Its run was interrupted/.test(error.message));
  assert.equal(service.running, false);
  assert.deepEqual(run.dates, []);
  assert.deepEqual(await service.recoverInterrupted(), ['2026-11-10']);
  assert.deepEqual(await service.start('2026-11-10'), { date: '2026-11-10', state: 'proposing' });
  await service.settled();
  assert.equal((await service.show('2026-11-10')).state, 'pending');
});

test('one run at a time: a tick while a run goes starts nothing, and a start by hand is run_busy', async () => {
  const { tick, service, run, clock } = await setUp(ON, day(WED, 9, 0), { hold: true });
  await service.store.writeMeta({ on_since: '2026-11-09', seen_off: false });
  assert.equal(await tick(), '2026-11-06');
  assert.equal(service.running, true);
  clock.now = day(WED, 9, 1);
  assert.equal(await tick(), null);
  await assert.rejects(service.start('2026-11-09'), (error: unknown) => error instanceof FactoryError && error.code === 'run_busy');
  // The running day is not interrupted by the recovery of a tick.
  assert.equal((await service.store.read('2026-11-06'))!.state, 'proposing');
  run.release();
  await service.settled();
  assert.equal(await tick(), '2026-11-09');
  run.release();
  await service.settled();
  assert.deepEqual(run.dates, ['2026-11-06', '2026-11-09']);
});
