// The Worklog page in a real browser over the daily worklog's own service (src/worklog.ts) on the
// fixture's state directory: the worklog on and three open days; a row's time edited and left sends
// the full row list. With the one row that is not in Jira yet deleted, Approve and log writes
// nothing there: it closes the oldest day, which moves to History while the next open day is shown.
// Three failed days with one cause, by keyboard: the card, its log, its question, and both actions for
// all of them.
import assert from 'node:assert/strict';
import { loadRegistry, saveRegistry } from '../../src/registry.js';
import { localDate, newDay, type Proposal, withProposal, workdayBefore } from '../../src/worklog-store.js';
import { browserTest, eventually, type Fixture } from './support.js';

async function turnOn(): Promise<void> {
  const configDir = process.env.SF_CONFIG_DIR!;
  await saveRegistry({ ...(await loadRegistry(configDir)), worklog: { on: true } }, configDir);
}

// The worklog on, and three working days before today proposed and waiting, oldest first.
async function threeOpenDays(fx: Fixture): Promise<string[]> {
  await turnOn();
  const now = new Date();
  const dates = [3, 2, 1].map((count) => localDate(workdayBefore(now, count)));
  for (const date of dates) {
    const proposal: Proposal = {
      version: 1, date, left_out: [], meetings: [{ start: '09:30', end: '09:45', title: 'Stand-up', issue: 'ABC-3' }],
      rows: [
        { issue: 'ABC-1', minutes: 90, comment: 'Fixed the form', kind: 'task' },
        { issue: 'ABC-2', minutes: 60, comment: 'Review', kind: 'task', worklog_id: '1001' },
      ],
    };
    await fx.worklog.store.serial(() => fx.worklog.store.writeDay(withProposal(newDay(date, now), proposal, now)));
  }
  return dates;
}

browserTest('worklog page: edit a row, approve the day, and the day moves to History', async (fx) => {
  const [oldest = '', next = ''] = await threeOpenDays(fx);
  await fx.open();
  // The top bar has Worklog with its open days while the worklog is on.
  await fx.page.locator('#open-worklog').waitFor();
  assert.equal(await fx.page.locator('#worklog-count').innerText(), '(3)');
  await fx.page.locator('#open-worklog').click();
  const page = fx.page.locator('#worklog');
  await page.locator('.wl-table').waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#worklog');
  assert.equal(await page.locator('.wl-dayitem[aria-current="true"]').getAttribute('data-wl'), `day:${oldest}`);
  assert.equal(await page.locator('.wl-plan').innerText(), 'Approval will add 1 in Jira');
  assert.equal(await page.locator('[data-wl-row="r:r2"] .tag').innerText(), 'in Jira');

  // The time of the first row: typed, then left; the full row list goes once, the answer shows.
  const time = page.locator('[data-wl="r:r1:time"]');
  await time.fill('2h');
  const save = fx.posted(`api/worklog/${oldest}/rows`);
  await time.press('Tab');
  assert.deepEqual((await save).postDataJSON(), { rows: [
    { id: 'r1', issue: 'ABC-1', minutes: 120, comment: 'Fixed the form', kind: 'task' },
    { id: 'r2', issue: 'ABC-2', minutes: 60, comment: 'Review', kind: 'task' },
  ] });
  await eventually(async () => page.locator('.wl-dayhead .wl-total').innerText(), '3h of 8h · 5h under');
  assert.equal(await time.inputValue(), '2h');
  assert.equal(await page.locator('[data-wl-row="r:r1"] .wl-under').first().innerText(), '');

  // The row that is not in Jira yet goes; what is left stands there already, so nothing is written.
  const removed = fx.posted(`api/worklog/${oldest}/rows`);
  await page.getByRole('button', { name: 'Delete row 1' }).click();
  assert.deepEqual((await removed).postDataJSON(), { rows: [{ id: 'r2', issue: 'ABC-2', minutes: 60, comment: 'Review', kind: 'task' }] });
  await eventually(async () => page.locator('.wl-plan').innerText(), 'Nothing to write; approval closes the day');

  // Approve and log: the day closes, History has it, the next open day is shown.
  const approve = fx.posted(`api/worklog/${oldest}/approve`);
  await page.getByRole('button', { name: 'Approve and log' }).click();
  assert.deepEqual((await approve).postDataJSON(), {});
  await eventually(async () => page.locator('.wl-dayitem[aria-current="true"]').getAttribute('data-wl'), `day:${next}`);
  await eventually(async () => fx.page.locator('#worklog-count').innerText(), '(2)');
  assert.equal(await page.locator('[data-wl="open"] .wl-dayitem').count(), 2);
  await page.locator('[data-wl="history"]').click();
  const history = page.locator('[data-wl="history-list"] .wl-dayitem');
  assert.equal(await history.count(), 1);
  assert.equal(await history.first().getAttribute('data-wl'), `day:${oldest}`);
  assert.match(await history.first().innerText(), /1h of 8h\s*logged/);
  const stored = await fx.worklog.store.read(oldest);
  assert.deepEqual([stored?.state, stored?.rows.map((row) => row.minutes)], ['logged', [60]]);
  assert.deepEqual(fx.problems, []);
});

browserTest('worklog page: three days that failed for one reason, by keyboard: the log, the question of Dismiss all with Escape, Run all, then Dismiss all; at 360 px nothing scrolls sideways', async (fx) => {
  await turnOn();
  const now = new Date();
  const dates = [3, 2, 1].map((count) => localDate(workdayBefore(now, count)));
  const failure = { reason: 'The command exited with code 1.', log: `no calendar ${'x'.repeat(300)}\n[exit code 1]\n` };
  for (const date of dates) {
    await fx.worklog.store.serial(() => fx.worklog.store.writeDay({ ...newDay(date, now), state: 'failed', run_started_at: null, failure }));
  }
  await fx.open('worklog');
  const page = fx.page.locator('#worklog');
  const headline = page.locator('.wl-cause h3');
  const focused = (): Promise<string | null> => fx.page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.wl ?? null);
  await headline.waitFor();
  assert.match(await headline.innerText(), /^3 days failed for one reason: no calendar x+$/);
  assert.equal(await page.locator('.wl-table, .wl-boxes .card2').count(), 0);
  const viewport = fx.page.viewportSize()!;
  await fx.page.setViewportSize({ width: 360, height: 740 });
  assert.equal(await fx.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#worklog .form2')!.scrollWidth <= innerWidth), true);
  await fx.page.setViewportSize(viewport);

  // From the card on: both of its buttons, the log, then the chosen day alone.
  await page.locator('[data-wl="run-all"]').focus();
  const order: Array<string | null> = [];
  for (let step = 0; step < 4; step += 1) {
    await fx.page.keyboard.press('Tab');
    order.push(await focused());
  }
  assert.deepEqual(order, ['dismiss-all', 'log', 'run', 'dismiss']);
  assert.equal(await page.locator('.wl-log').isVisible(), false);
  await page.locator('[data-wl="log"]').focus();
  await fx.page.keyboard.press('Enter');
  assert.equal(await page.locator('.wl-log').isVisible(), true);

  // The question opens on its first reason. Escape closes it and gives the focus back.
  await page.locator('[data-wl="dismiss-all"]').focus();
  await fx.page.keyboard.press('Enter');
  await eventually(focused, 'reason:vacation');
  await fx.page.keyboard.press('Escape');
  await eventually(focused, 'dismiss-all');
  assert.equal(await page.locator('.wl-confirm').count(), 0);
  assert.equal(new URL(fx.page.url()).hash, '#worklog');

  // Each day runs and fails again, with its new cause; the focus is on the chosen day in the list.
  const run = fx.posted('api/worklog/run');
  await page.locator('[data-wl="run-all"]').focus();
  await fx.page.keyboard.press('Enter');
  assert.deepEqual((await run).postDataJSON(), { dates });
  // The fixture's service has no onChange. The factory's one sends this event when a day ends.
  assert.equal((await (await run).response())?.status(), 200);
  await fx.worklog.settled();
  fx.dashboard.refreshSetup();
  await eventually(() => headline.innerText().catch(() => ''), '3 days failed for one reason: No proposal command runs in the browser tests.');
  await eventually(() => page.locator('[data-wl="run-all"]').isEnabled(), true);
  assert.equal(await focused(), `day:${dates[0]}`);

  await page.locator('[data-wl="dismiss-all"]').focus();
  await fx.page.keyboard.press('Enter');
  await eventually(focused, 'reason:vacation');
  await fx.page.keyboard.press('ArrowDown');
  await fx.page.keyboard.press('Tab');
  assert.equal(await focused(), 'dismiss-ok');
  await fx.page.keyboard.press('Enter');
  await eventually(() => fx.page.locator('#worklog-count').innerText(), '(0)');
  assert.deepEqual(await Promise.all(dates.map(async (date) => (await fx.worklog.store.read(date))?.dismiss_reason)), ['by_hand', 'by_hand', 'by_hand']);
  assert.deepEqual(fx.problems, []);
});
