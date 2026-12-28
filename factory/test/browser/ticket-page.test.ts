// The planned ticket page in a real browser (SF-091, SF-427): the Task file shown, Edit and Save,
// Ctrl+S while editing, the history read from the state directory in the folded Details, and the
// header's stages and Ticket ▾ menu.
import assert from 'node:assert/strict';
import { taskSha256 as sha256 } from '../../src/task-file.js';
import { browserTest, eventually, type Fixture, PLANNED, WS } from './support.js';

const fileCard = (fx: Fixture) => fx.page.locator('#ticket .card2').filter({ has: fx.page.locator('h3', { hasText: 'The Task' }) });

// The page of a planned ticket, its Task file read.
async function openTicket(fx: Fixture, ticket: string): Promise<void> {
  await fx.open(`${WS}/${ticket}/ticket`);
  await fileCard(fx).getByRole('tab', { name: 'Edit' }).waitFor();
}

// Edit, the text with a line added at its end; the text it now holds.
async function editTask(fx: Fixture, ticket: string): Promise<string> {
  await fileCard(fx).getByRole('tab', { name: 'Edit' }).click();
  const box = fx.page.locator('#tkText');
  await eventually(async () => fx.page.evaluate(() => document.activeElement?.id ?? ''), 'tkText');
  const before = await box.inputValue();
  assert.equal(before, fx.setup.tasks.get(ticket)!.text);
  await fx.page.keyboard.press('Control+End');
  await fx.page.keyboard.type('One more line.\n');
  return `${before}One more line.\n`;
}

browserTest('ticket page: the Task file is shown', async (fx) => {
  await openTicket(fx, PLANNED.unqueued);
  assert.equal(await fx.page.locator('#ticket .t1 .key').innerText(), PLANNED.unqueued);
  assert.equal(await fx.page.locator('#ticket .t1 .title').innerText(), 'Show the user menu');
  const card = fileCard(fx);
  assert.equal(await card.locator('.mono').first().innerText(), `.software-factory/${PLANNED.unqueued}.md`);
  assert.equal(await card.getByRole('heading', { name: `${PLANNED.unqueued}: Show the user menu` }).isVisible(), true);
  assert.equal(await card.getByText(`The goal of ${PLANNED.unqueued}.`).isVisible(), true);
  // The preview shows the body, not the front matter.
  assert.equal(await card.getByText('ticket: SF-T3').count(), 0);
});

browserTest('ticket page: the history lists the recorded writes, newest first, in the folded Details', async (fx) => {
  await openTicket(fx, PLANNED.first);
  const details = fx.page.locator('#ticket .tk-details');
  assert.equal(await details.locator('.tk-fold-body').isVisible(), false);
  await details.getByRole('button', { name: '▸ Details' }).click();
  const history = details.locator('.tk-sec').filter({ has: fx.page.locator('b', { hasText: /^History$/ }) });
  // The ticket is queued in the fixture: its current enqueue time comes first.
  await eventually(() => history.locator('ul.hist > li > span:not(.t)').allInnerTexts(), ['Added to the run queue', 'Edited by you', 'Created by you']);
  assert.deepEqual(await history.locator('ul.hist > li > span.t').evaluateAll((spans) => spans.map((span) => span.getAttribute('title'))),
    ['2026-11-01T10:40:00.000Z', '2026-11-01T10:35:00.000Z', '2026-11-01T10:30:00.000Z']);
});

browserTest('ticket page: Edit and Save post the Task file over the version read', async (fx) => {
  await openTicket(fx, PLANNED.unqueued);
  const read = fx.setup.tasks.get(PLANNED.unqueued)!.text;
  const text = await editTask(fx, PLANNED.unqueued);
  assert.equal(await fileCard(fx).getByText('Unsaved changes').isVisible(), true);
  const request = fx.posted(`api/tickets/${WS}/${PLANNED.unqueued}/task`);
  await fileCard(fx).getByRole('button', { name: 'Save' }).click();
  assert.deepEqual((await request).postDataJSON(), { content: text, sha256: sha256(read) });
  await eventually(() => fx.page.locator('#toast-text').innerText(), `Saved .software-factory/${PLANNED.unqueued}.md.`);
  assert.deepEqual(fx.setup.calls, [{ method: 'saveTask', args: [WS, PLANNED.unqueued, text, sha256(read)] }]);
  await eventually(() => fileCard(fx).getByText('Unsaved changes').count(), 0);
});

browserTest('ticket page: the header\'s four stages, and Ticket ▾ opens its menu, closed by Escape with the focus back on it', async (fx) => {
  await openTicket(fx, PLANNED.unqueued);
  assert.deepEqual(await fx.page.locator('#ticket .tk-stages .step b').allInnerTexts(), ['Written', 'Checked', 'Queued', 'Job']);
  const toggle = fx.page.locator('#ticket [data-tk="menu"]');
  await toggle.click();
  const menu = fx.page.locator('#ticket .tk-menu');
  assert.equal(await menu.isVisible(), true);
  assert.equal(await menu.getByRole('menuitem', { name: 'Archive…' }).isVisible(), true);
  await fx.page.keyboard.press('Escape');
  assert.equal(await menu.isVisible(), false);
  assert.equal(await fx.page.evaluate(() => document.activeElement?.getAttribute('data-tk') ?? ''), 'menu');
  assert.equal(await fx.page.locator('#ticket').isVisible(), true);
});

browserTest('Ctrl+S on the planned ticket page\'s Edit tab posts the write', async (fx) => {
  await openTicket(fx, PLANNED.unqueued);
  const read = fx.setup.tasks.get(PLANNED.unqueued)!.text;
  const text = await editTask(fx, PLANNED.unqueued);
  const request = fx.posted(`api/tickets/${WS}/${PLANNED.unqueued}/task`);
  await fx.page.keyboard.press('Control+s');
  assert.deepEqual((await request).postDataJSON(), { content: text, sha256: sha256(read) });
  await eventually(() => fx.page.locator('#toast-text').innerText(), `Saved .software-factory/${PLANNED.unqueued}.md.`);
  assert.deepEqual(fx.setup.calls, [{ method: 'saveTask', args: [WS, PLANNED.unqueued, text, sha256(read)] }]);
});

browserTest('New ticket: the form of a workflow without an Implementer fits at both widths and says what is missing', async (fx) => {
  const choice = (id: string, code: boolean, problem: string | null = null) => ({ id, description: `What ${id} is for.`, code, default: code, problem });
  await fx.page.route('**/api/workflows*', async (route) => {
    const response = await route.fetch();
    const view = await response.json() as Record<string, unknown>;
    // The body below is another one, and it is not compressed.
    const { 'content-encoding': _coding, 'content-length': _length, ...headers } = response.headers();
    await route.fulfill({ response, headers, json: { ...view, ticket_workflows: [choice('classic', true), choice('ux-audit', false), choice('read-guide', false, 'This workflow names a skill that is not installed.')] } });
  });
  await fx.open('new-ticket');
  const rows = fx.page.locator('#ticket-workflows input');
  await eventually(() => rows.evaluateAll((inputs) => inputs.map((input) => [(input as HTMLInputElement).checked, (input as HTMLInputElement).disabled])), [[true, false], [false, false], [false, true]]);
  await rows.nth(1).check();
  for (const width of [1280, 390]) {
    await fx.page.setViewportSize({ width, height: 900 });
    await fx.page.getByRole('button', { name: 'Create and start' }).click();
    await eventually(() => fx.page.locator('#new-ticket .nt-err:visible').allInnerTexts(),
      ['This workflow names a skill that is not installed.', 'Enter a title.', 'Say what you want.', 'Say how you will see that it is done.']);
    assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'ticket-title');
    assert.equal(await fx.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width} px`);
  }
  // A refused workflow takes the focus to its list, where none is chosen then.
  await fx.page.route('**/api/tickets', (route) => route.fulfill({ status: 409, json: { ok: false, error: { code: 'ticket_workflow_changed', message: 'Choose a workflow again.' } } }));
  await fx.page.locator('#ticket-title').fill('Read the guide');
  await fx.page.locator('#ticket-request').fill('Read the guide.');
  await fx.page.locator('#ticket-done').fill('A summary.');
  await fx.page.getByRole('button', { name: 'Create and start' }).click();
  await eventually(() => fx.page.locator('#ticket-workflow-error').innerText(), 'Choose a workflow again.');
  await eventually(() => rows.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).checked)), [false, false, false]);
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'ticket-workflow');
});
