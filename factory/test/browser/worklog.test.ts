// The Worklog page in a real browser over the daily worklog's own service (src/worklog.ts) on the
// fixture's state directory: the worklog on and three open days; a row's time edited and left sends
// the full row list. With the one row that is not in Jira yet deleted, Approve and log writes
// nothing there: it closes the oldest day, which moves to History while the next open day is shown.
import assert from 'node:assert/strict';
import { loadRegistry, saveRegistry } from '../../src/registry.js';
import { localDate, newDay, type Proposal, withProposal, workdayBefore } from '../../src/worklog-store.js';
import { browserTest, eventually, type Fixture } from './support.js';

// The worklog on, and three working days before today proposed and waiting, oldest first.
async function threeOpenDays(fx: Fixture): Promise<string[]> {
  const configDir = process.env.SF_CONFIG_DIR!;
  await saveRegistry({ ...(await loadRegistry(configDir)), worklog: { on: true } }, configDir);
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
  // The More menu lists Worklog with its open days while the worklog is on.
  await fx.page.locator('#open-more').click();
  await fx.page.locator('#open-worklog').waitFor();
  assert.equal(await fx.page.locator('#worklog-count').innerText(), '(3)');
  await fx.page.locator('#open-worklog').click();
  assert.equal(await fx.page.locator('#more-menu').isHidden(), true);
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
