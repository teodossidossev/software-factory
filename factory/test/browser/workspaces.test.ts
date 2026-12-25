// Settings in a real browser (SF-103, SF-429): a workspace's Edit opens below its row with its
// fields; Save, on once a value changed, posts them and says Saved HH:MM, the label set and cleared;
// Cancel and Escape post nothing; Add offers two choices for When a job is ready, Edit a third only
// where the workspace may land on its own; the index's clicks are history entries Back returns
// through, a reload opens at the section, and Workflow is the last section.
import assert from 'node:assert/strict';
import { browserTest, eventually, type Fixture, WS } from './support.js';

const row = (fx: Fixture) => fx.page.locator(`#workspace-list [data-workspace="${WS}"]`);
const form = (fx: Fixture) => row(fx).locator('form.ws-edit');
const choices = (fx: Fixture, selector: string): Promise<string[]> => fx.page.locator(selector).locator('option').evaluateAll((options) => options.map((option) => `${(option as HTMLOptionElement).value}${(option as HTMLOptionElement).disabled ? ' (off)' : ''}`));
// The section whose top is nearest the scrolling box's top.
const topSection = (fx: Fixture): Promise<string> => fx.page.evaluate(() => {
  const top = document.getElementById('settings-scroll')!.getBoundingClientRect().top;
  const sections = [...document.querySelectorAll<HTMLElement>('#settings .set-sec')];
  return sections.map((node) => [node.id, Math.abs(node.getBoundingClientRect().top - top)] as const).sort((a, b) => a[1] - b[1])[0]![0];
});

browserTest('workspaces: Edit opens below its row; Save is on once a value changed, posts only the fields changed, says Saved HH:MM; the label is set and cleared', async (fx) => {
  await fx.open('settings');
  await row(fx).waitFor();
  assert.deepEqual(await row(fx).locator('.set-ws-row > *').allInnerTexts().then((cells) => cells.slice(0, 3).map((cell) => cell.replace(/\s+/g, ' ').trim())), [WS, await row(fx).locator('.ws-path').innerText(), 'Waits in Needs you']);
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  await form(fx).waitFor();
  await eventually(async () => fx.page.evaluate(() => document.activeElement?.getAttribute('data-wsf') ?? ''), 'path');
  const path = await form(fx).getByLabel('Path of the local checkout').inputValue();
  assert.equal(await form(fx).getByLabel('Description', { exact: true }).getAttribute('placeholder'), 'The app of the browser tests.');
  // Not the factory's own workspace: two choices, the default's shown.
  assert.deepEqual(await choices(fx, `#workspace-list [data-workspace="${WS}"] [data-wsf="delivery"]`), ['checkout', 'off']);
  assert.equal(await form(fx).getByLabel('When a job is ready').inputValue(), 'off');
  const save = form(fx).getByRole('button', { name: 'Save' });
  assert.equal(await save.isDisabled(), true);
  await form(fx).getByLabel('Description', { exact: true }).fill('The browser tests\' app.');
  await form(fx).getByLabel('Colour of its cards').selectOption('green');
  await form(fx).getByLabel('Label on its cards').fill('exp');
  assert.equal(await save.isDisabled(), false);
  let request = fx.posted(`api/workspaces/${WS}/edit`);
  await save.click();
  // Only the fields changed: the path, the hand-over, App and the switches stay as stored.
  assert.deepEqual((await request).postDataJSON(), { description: 'The browser tests\' app.', color: 'green', label: 'exp' });
  assert.equal(await form(fx).getByLabel('Path of the local checkout').inputValue(), path);
  await eventually(async () => /^Saved \d\d:\d\d$/.test(await form(fx).locator('[data-wsf="status"]').innerText()), true);
  assert.equal(await save.isDisabled(), true);
  // The label cleared: "" is sent, the name is the fallback (the placeholder).
  await form(fx).getByLabel('Label on its cards').fill('');
  assert.equal(await form(fx).getByLabel('Label on its cards').getAttribute('placeholder'), WS);
  request = fx.posted(`api/workspaces/${WS}/edit`);
  await save.click();
  assert.equal((await request).postDataJSON().label, '');
  assert.deepEqual(fx.setup.calls.map((call) => call.method), ['editWorkspace', 'editWorkspace']);
  assert.deepEqual(fx.problems, []);
});

browserTest('workspaces: Cancel and Escape fold the form and post nothing; Add has two choices for When a job is ready, the eligible workspace\'s Edit a third, which sends auto_land with handoff off', async (fx) => {
  await fx.open('settings');
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  await form(fx).getByLabel('Description', { exact: true }).fill('other');
  await form(fx).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await row(fx).locator('form').count(), 0);
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  assert.equal(await form(fx).getByLabel('Description', { exact: true }).inputValue(), '');
  await form(fx).getByLabel('Description', { exact: true }).press('Escape');
  assert.equal(await row(fx).locator('form').count(), 0);
  // Escape folded the form only: Settings stays.
  assert.equal(await fx.page.locator('#settings').isVisible(), true);

  // Add: above the rows, two choices, no Label or Remove….
  await fx.page.locator('#workspace-add-open').click();
  await fx.page.locator('#workspace-form').waitFor();
  assert.deepEqual(await choices(fx, '#workspace-handoff'), ['checkout', 'off']);
  assert.equal(await fx.page.locator('#workspace-form').getByLabel('Label on its cards').count(), 0);
  const formBox = await fx.page.locator('#workspace-form').boundingBox();
  const rowBox = await row(fx).boundingBox();
  assert.ok(formBox !== null && rowBox !== null && formBox.y < rowBox.y);
  await fx.page.locator('#workspace-add-cancel').click();
  assert.equal(await fx.page.locator('#workspace-form').isHidden(), true);
  assert.deepEqual(fx.setup.calls, []);

  // The workspace may land on its own: its Edit offers it; choosing it sends auto_land true with handoff off.
  const rows = fx.setup.workspaces.bind(fx.setup);
  fx.setup.workspaces = async () => (await rows()).map((each) => ({ ...each, auto_land_eligible: true as const }));
  fx.dashboard.refreshSetup();
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  await eventually(() => choices(fx, `#workspace-list [data-workspace="${WS}"] [data-wsf="delivery"]`), ['checkout', 'off', 'land']);
  await form(fx).getByLabel('When a job is ready').selectOption('land');
  assert.match(await form(fx).locator('[data-wsf-hint="delivery"]').innerText(), /merges it once its checks pass/);
  const request = fx.posted(`api/workspaces/${WS}/edit`);
  await form(fx).getByRole('button', { name: 'Save' }).click();
  const sent = (await request).postDataJSON();
  assert.deepEqual([sent.handoff, sent.auto_land], ['off', true]);
});

browserTest('settings: the index\'s clicks are history entries that Back walks through; a reload opens at the section; Workflow is the last section and its link opens the Workflow page; the Digest page has no schedule line', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await fx.open('settings');
  await row(fx).waitFor();
  assert.deepEqual(await fx.page.locator('#settings-index a').allInnerTexts().then((links) => links.map((link) => link.split('\n')[0]!.trim())), ['Workspaces', 'Morning digest', 'Worklog', 'Skills', 'Workflow']);
  assert.equal(await fx.page.locator('#settings .set-sec').last().getAttribute('id'), 'set-workflow');
  await fx.page.locator('#settings-index a[data-set-index="worklog"]').click();
  await eventually(async () => new URL(fx.page.url()).hash, '#settings/worklog');
  await eventually(() => topSection(fx), 'set-worklog');
  await fx.page.locator('#settings-index a[data-set-index="digest"]').click();
  await eventually(() => topSection(fx), 'set-digest');
  assert.equal(await fx.page.locator('#settings-index a[aria-current]').getAttribute('data-set-index'), 'digest');
  // The schedule lives here: the times as stored.
  assert.equal(await fx.page.locator('#digest-at').inputValue(), '08:00');
  await fx.page.goBack();
  await eventually(async () => new URL(fx.page.url()).hash, '#settings/worklog');
  await eventually(() => topSection(fx), 'set-worklog');
  await fx.page.goForward();
  await eventually(() => topSection(fx), 'set-digest');
  // A reload opens at the section (the reload aborts the old page's requests still out, such as its
  // stream: not a problem of the page).
  assert.deepEqual(fx.problems, []);
  await fx.page.reload();
  await row(fx).waitFor();
  fx.problems.splice(0, fx.problems.length, ...fx.problems.filter((problem) => !/net::ERR_ABORTED$/.test(problem)));
  await eventually(() => topSection(fx), 'set-digest');
  // No horizontal overflow at 1280 px, with the rows alone and with an Edit form open below its row.
  const sideways = (): Promise<string[]> => fx.page.evaluate(() => ['html', '#settings-scroll', '#set-workspaces', '#workspace-list', '#workspace-list form.ws-edit']
    .filter((selector) => [...document.querySelectorAll(selector)].some((node) => node.scrollWidth > node.clientWidth)));
  assert.deepEqual(await sideways(), []);
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  await form(fx).waitFor();
  assert.deepEqual(await sideways(), []);
  // Workflow, last: its link opens the Workflow page.
  await fx.page.locator('#settings-index a[data-set-index="workflow"]').click();
  await fx.page.locator('#settings-open-workflow').click();
  await fx.page.locator('#workflow').waitFor();
  assert.equal(new URL(fx.page.url()).hash, '#workflow');
  // The Digest page: no schedule line.
  await fx.open('digest');
  await fx.page.locator('#digest .jhead').waitFor();
  assert.equal(await fx.page.locator('#digest .dg-sched').count(), 0);
  assert.deepEqual(fx.problems, []);
});
