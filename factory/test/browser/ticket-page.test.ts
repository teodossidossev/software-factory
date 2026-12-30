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

// Whether all of it stands inside the window and inside every part around it that scrolls.
const inSight = (fx: Fixture, selector: string): Promise<boolean> => fx.page.locator(selector).last().evaluate((node) => {
  const { top, bottom, height } = node.getBoundingClientRect();
  let [from, to] = [0, window.innerHeight];
  for (let around = node.parentElement; around !== null; around = around.parentElement) {
    if (getComputedStyle(around).overflowY === 'auto') {
      const box = around.getBoundingClientRect();
      [from, to] = [Math.max(from, box.top), Math.min(to, box.bottom)];
    }
  }
  // A pixel for the rounding of the scroll.
  return height > 0 && top >= from - 1 && bottom <= to + 1;
});
const noSideScroll = (fx: Fixture): Promise<boolean> => fx.page.evaluate(() => [document.documentElement, ...document.querySelectorAll('#new-ticket, .nt-scroll, .nt-fields, .nt-next, .nt-foot')].every((node) => node.scrollWidth <= Math.max(node.clientWidth, 0) || getComputedStyle(node).display === 'contents'));

// The page reads these workflows as the ones that the workspace offers, each time once until() has settled.
async function offer(fx: Fixture, ticket_workflows: unknown[], until: () => Promise<void> = async () => {}): Promise<void> {
  await fx.page.route('**/api/workflows*', async (route) => {
    const response = await route.fetch();
    const view = await response.json() as Record<string, unknown>;
    // The body below is another one, and it is not compressed.
    const { 'content-encoding': _coding, 'content-length': _length, ...headers } = response.headers();
    await until();
    await route.fulfill({ response, headers, json: { ...view, ticket_workflows } });
  });
}

browserTest('New ticket: the form of a workflow without an Implementer fits at both widths and says what is missing', async (fx) => {
  const choice = (id: string, code: boolean, problem: string | null = null) => ({ id, description: `What ${id} is for.`, code, default: code, problem });
  await offer(fx, [choice('classic', true), choice('ux-audit', false), choice('read-guide', false, 'This workflow names a skill that is not installed.')]);
  await fx.open('new-ticket');
  const rows = fx.page.locator('#ticket-workflows input');
  await eventually(() => rows.evaluateAll((inputs) => inputs.map((input) => [(input as HTMLInputElement).checked, (input as HTMLInputElement).disabled])), [[true, false], [false, false], [false, true]]);
  await rows.nth(1).check();
  assert.equal(await fx.page.locator('#ticket-workflow-about').innerText(), 'What ux-audit is for. Read guide is off: this workflow names a skill that is not installed.');
  const start = fx.page.getByRole('button', { name: 'Create and start' });
  for (const width of [1280, 390]) {
    await fx.page.setViewportSize({ width, height: 900 });
    for (const id of ['ticket-title', 'ticket-request', 'ticket-done']) await fx.page.locator(`#${id}`).fill('');
    await start.click();
    await eventually(() => fx.page.locator('#new-ticket .nt-err:visible').allInnerTexts(), ['Enter a title.', 'Say what you want.', 'Say how you will see that it is done.']);
    assert.equal(await fx.page.evaluate(() => document.activeElement?.id), 'ticket-title');
    // The last field that is missing something, from the top of the form: it comes with its error.
    await fx.page.locator('#ticket-title').fill('Read the guide');
    await fx.page.locator('#ticket-request').fill('Read the guide.');
    await fx.page.evaluate(() => document.querySelectorAll('.nt-scroll, .nt-fields').forEach((node) => node.scrollTo(0, 0)));
    await start.click();
    const shown = async (): Promise<unknown[]> => [await fx.page.evaluate(() => document.activeElement?.id), await inSight(fx, '#ticket-done'), await inSight(fx, '#ticket-done-error'), await inSight(fx, '#ticket-status'), await inSight(fx, '#ticket-plan')];
    await eventually(shown, ['ticket-done', true, true, true, true]);
    // The same field right above the buttons, with the focus already: its error comes into sight under it.
    await fx.page.locator('#ticket-done').pressSequentially(' ');
    await fx.page.locator('#ticket-done').evaluate((node) => node.scrollIntoView({ block: 'end' }));
    await fx.page.keyboard.press('Control+Enter');
    await eventually(shown, ['ticket-done', true, true, true, true]);
    assert.equal(await noSideScroll(fx), true, `${width} px`);
  }
  // On the narrow window the steps come after the fields, above the same buttons.
  await fx.page.locator('.nt-scroll').evaluate((node) => node.scrollTo(0, node.scrollHeight));
  for (const part of ['#nt-rail li', '#nt-flow-link', '#ticket-plan']) assert.equal(await inSight(fx, part), true, part);
  assert.equal(await noSideScroll(fx), true);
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

browserTest('New ticket: names of workflows that are one long word wrap in the choices, in the text below them and in the link under the steps', async (fx) => {
  const [usual, other, broken] = ['a', 'b', 'c'].map((letter) => letter.repeat(100)) as [string, string, string];
  const choice = (id: string, problem: string | null = null) => ({ id, description: 'What it is for.', code: true, default: id === usual, problem });
  await offer(fx, [choice(usual), choice(other), choice(broken, 'This workflow names a skill that is not installed.')]);
  await fx.open('new-ticket');
  const link = fx.page.locator('#nt-flow-link');
  for (const width of [1280, 390]) {
    await fx.page.setViewportSize({ width, height: 900 });
    for (const [id, name] of [[usual, `A${usual.slice(1)} in ${WS}`], [other, `B${other.slice(1)}`]] as const) {
      await fx.page.locator(`#ticket-workflows input[value="${id}"]`).check();
      await eventually(() => link.innerText(), name);
      assert.equal(await noSideScroll(fx), true, `${width} px: ${name}`);
      // The rail itself: all of the link stands inside the box of the steps.
      assert.equal(await link.evaluate((node) => {
        const [text, box] = [node.getBoundingClientRect(), node.closest('.nt-next')!.getBoundingClientRect()];
        return text.width > 0 && text.left >= box.left && text.right <= box.right && box.right <= window.innerWidth;
      }), true, `${width} px: ${name}`);
    }
  }
});

browserTest('New ticket: workflows that come late and fill the form leave the field with the focus and its error in sight, and do not go back to a field that the user scrolled away from', async (fx) => {
  const off = Array.from({ length: 24 }, (_, index) => ({ id: `reader-${index + 1}`, description: 'Reads.', code: false, default: false, problem: `This workflow names the skill read-part-${index + 1}, which is not installed, and its second step waits for a file that no step before it writes.` }));
  let arrive = (): void => {};
  await offer(fx, [{ id: 'classic', description: 'Implements and reviews.', code: true, default: true, problem: null }, ...off], () => new Promise((resolve) => { arrive = resolve; }));
  await fx.page.route('**/api/tickets', (route) => route.fulfill({ status: 409, json: { ok: false, error: { code: 'ticket_workflow_changed', message: 'Choose a workflow again.' } } }));
  const status = fx.page.locator('#ticket-workflow-status');
  const focused = (): Promise<string | undefined> => fx.page.evaluate(() => document.activeElement?.id);
  const waits = async (): Promise<void> => eventually(async () => [await status.isVisible(), await status.innerText()], [true, 'Reading workflows…']);
  const answer = async (): Promise<void> => {
    // The page can say that it reads before the request has come here.
    await eventually(async () => {
      arrive();
      return fx.page.locator('#ticket-workflows input').count();
    }, 25);
  };
  for (const width of [1280, 390]) {
    await fx.page.setViewportSize({ width, height: 900 });
    await fx.open('new-ticket');
    await fx.page.reload();
    await waits();
    await fx.page.locator('#ticket-create').click();
    await eventually(() => fx.page.locator('#ticket-title-error').isVisible(), true);
    assert.deepEqual([await focused(), await inSight(fx, '#ticket-title')], ['ticket-title', true], `${width} px`);
    await answer();
    assert.deepEqual([await focused(), await inSight(fx, '#ticket-title'), await inSight(fx, '#ticket-title-error'), await inSight(fx, '#ticket-create')], ['ticket-title', true, true, true], `${width} px`);

    // The workflow is refused: the list has the focus, is higher than the room for it, and shows its error.
    await fx.page.locator('#ticket-title').fill('One more');
    await fx.page.locator('#ticket-create').click();
    await waits();
    await answer();
    assert.deepEqual([await focused(), await inSight(fx, '#ticket-workflow-error'), await inSight(fx, '#ticket-create')], ['ticket-workflow', true, true], `${width} px`);

    // A low window, whose form scrolls before the workflows are there.
    await fx.page.setViewportSize({ width, height: 460 });
    const last = width === 1280 ? '#ticket-planner' : '#nt-flow-link';
    // The title moves, and the list of workflows itself grows.
    for (const id of ['ticket-title', 'ticket-workflow']) {
      await fx.page.reload();
      await waits();
      await fx.page.locator(`#${id}`).focus();
      await fx.page.evaluate(() => document.querySelectorAll('.nt-scroll, .nt-fields').forEach((node) => node.scrollTo(0, node.scrollHeight)));
      assert.deepEqual([await inSight(fx, `#${id}`), await inSight(fx, last)], [false, true], `${width} px: ${id}`);
      await answer();
      assert.deepEqual([await focused(), await inSight(fx, `#${id}`), await inSight(fx, last)], [id, false, true], `${width} px: ${id}`);
    }
  }
});

browserTest('New ticket: a refusal that wraps stands whole beside the buttons, which send again; the refusal of ten files takes a third of the height at most and scrolls, and the field with the focus stays in sight above it', async (fx) => {
  let sent = 0;
  const message = 'The checkout of this workspace has changes that nobody committed, so the plan was not written. Commit them or put them aside, then create the ticket again.';
  await fx.page.route('**/api/tickets', async (route) => {
    sent += 1;
    await route.fulfill({ status: 409, json: { ok: false, error: { code: 'checkout_dirty', message } } });
  });
  await fx.open('new-ticket');
  await fx.page.locator('#nt-rail li').first().waitFor();
  const status = fx.page.locator('#ticket-status');
  const create = fx.page.locator('#ticket-create');
  await fx.page.locator('#ticket-title').fill('One more');
  for (const [index, width] of [1280, 390].entries()) {
    await fx.page.setViewportSize({ width, height: 900 });
    for (const press of [1, 2]) {
      await create.click();
      await eventually(async () => [sent, await status.innerText()], [index * 2 + press, `checkout_dirty: ${message}`]);
    }
    const { lines, whole } = await status.evaluate((node) => ({ lines: node.clientHeight / Number.parseFloat(getComputedStyle(node).lineHeight), whole: node.scrollHeight <= node.clientHeight }));
    assert.ok(lines > 2.5 && whole, `${width} px: ${lines} lines`);
    for (const part of ['#ticket-status', '#ticket-plan', '#ticket-create', '#ticket-actions-hint']) assert.equal(await inSight(fx, part), true, `${width} px: ${part}`);
    assert.equal(await noSideScroll(fx), true, `${width} px`);
  }

  // The request is the last field above the buttons when the refusal takes a part of its place.
  const request = fx.page.locator('#ticket-request');
  await request.focus();
  await request.evaluate((node) => node.closest('.field')!.scrollIntoView({ block: 'end' }));
  await fx.page.locator('#ticket-files').setInputFiles(Array.from({ length: 10 }, (_, index) => ({ name: `the-screenshot-of-the-whole-page-${index + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from('No image.') })));
  await eventually(async () => (await status.innerText()).startsWith('Not added: '), true);
  await eventually(() => inSight(fx, '#ticket-request'), true);
  const { height, scrolls } = await status.evaluate((node) => ({ height: node.getBoundingClientRect().height, scrolls: node.scrollHeight > node.clientHeight }));
  assert.ok(height <= 300 && scrolls, `${height} px`);
  const last = await status.evaluate((node) => {
    node.scrollTo(0, node.scrollHeight);
    const range = document.createRange();
    range.setStart(node.firstChild!, node.textContent!.length - 10);
    range.setEnd(node.firstChild!, node.textContent!.length);
    return [range.toString(), range.getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom];
  });
  assert.deepEqual(last, ['IF image).', true]);
  for (const part of ['#ticket-plan', '#ticket-create']) assert.equal(await inSight(fx, part), true, part);
});
