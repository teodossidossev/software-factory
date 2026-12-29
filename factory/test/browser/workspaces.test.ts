// Settings in a real browser (SF-103, SF-429): a workspace's Edit opens below its row with its
// fields; Save, on once a value changed, posts them and says Saved HH:MM, the label set and cleared;
// Cancel and Escape post nothing; Add offers two choices for When a job is ready, Edit a third only
// where the workspace may land on its own; each page of Settings stands alone, Back and Forward go over
// them, and a reload opens the same one; a changed form asks before it is left, also when the history
// moves several steps while the question stands, and is out of reach behind it.
import assert from 'node:assert/strict';
import { browserTest, eventually, type Fixture, WS } from './support.js';

const row = (fx: Fixture) => fx.page.locator(`#workspace-list [data-workspace="${WS}"]`);
const form = (fx: Fixture) => row(fx).locator('form.ws-edit');
const choices = (fx: Fixture, selector: string): Promise<string[]> => fx.page.locator(selector).locator('option').evaluateAll((options) => options.map((option) => `${(option as HTMLOptionElement).value}${(option as HTMLOptionElement).disabled ? ' (off)' : ''}`));
const hash = (fx: Fixture): string => new URL(fx.page.url()).hash;
const focus = (fx: Fixture): Promise<string> => fx.page.evaluate(() => document.activeElement?.id ?? '');
const entries = (fx: Fixture): Promise<number> => fx.page.evaluate(() => history.length);
// The pages of Settings that are drawn.
const shown = (fx: Fixture): Promise<string[]> => fx.page.locator('#settings .set-page').evaluateAll((nodes) => nodes.filter((node) => node.getClientRects().length > 0).map((node) => node.id));
const PAGES: ReadonlyArray<readonly [string, string, string | null]> = [
  ['workspaces', 'Workspaces', 'Add a workspace'], ['skills', 'Skills', 'Refresh'], ['checks', 'Checks', 'Refresh'], ['digest', 'Digest settings', 'Open the Digest'],['worklog', 'Worklog settings', 'Open the Worklog'],
];
async function openMenu(fx: Fixture, name: string): Promise<void> {
  await fx.page.locator('#open-settings').click();
  await fx.page.locator('#settings-menu').getByRole('menuitem', { name }).click();
}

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

browserTest('settings: each page of the menu stands alone under its heading and its action, alone reachable by Tab, with the focus on the heading; the old addresses keep their entry, Back and Forward go over the pages, a reload opens the same one; the Digest page has no schedule line', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await fx.open('board');
  const before = await entries(fx);
  await fx.open('settings');
  await row(fx).waitFor();
  assert.deepEqual([hash(fx), await shown(fx), await entries(fx)], ['#settings/workspaces', ['set-workspaces'], before + 1]);
  await fx.open('skills');
  await eventually(async () => [hash(fx), await shown(fx), await entries(fx)], ['#settings/skills', ['set-skills'], before + 2]);
  for (const [page, name, action] of PAGES) {
    await openMenu(fx, name);
    await eventually(async () => [hash(fx), await shown(fx), await focus(fx)], [`#settings/${page}`, [`set-${page}`], `set-${page}-title`]);
    const head = fx.page.locator(`#set-${page} .set-head`);
    assert.deepEqual([await head.getByRole('heading').allInnerTexts(), await head.locator('button:visible, a:visible').allInnerTexts()], [[name], [action]], page);
    assert.equal(await fx.page.locator(`#set-${page} :is(h1, h2, h3)`, { hasText: name }).count(), 1, `${page}: its name stands once`);
    // Tab goes from the heading over this page's controls and leaves the page after them.
    const reached = await (async (): Promise<string[]> => {
      const parts = new Set<string>();
      for (let step = 0; step < 60; step += 1) {
        await fx.page.keyboard.press('Tab');
        const part = await fx.page.evaluate(() => document.activeElement?.closest('.set-page')?.id ?? null);
        if (part === null) {
          return [...parts];
        }
        parts.add(part);
      }
      return [...parts, 'no end'];
    })();
    assert.deepEqual(reached, [`set-${page}`]);
  }
  // The schedule lives here: the times as stored.
  await fx.page.goBack();
  await eventually(async () => [hash(fx), await shown(fx), await focus(fx)], ['#settings/digest', ['set-digest'], 'set-digest-title']);
  assert.equal(await fx.page.locator('#digest-at').inputValue(), '08:00');
  await fx.page.goBack();
  await eventually(async () => [hash(fx), await shown(fx), await focus(fx)], ['#settings/checks', ['set-checks'], 'set-checks-title']);
  await fx.page.goBack();
  await eventually(async () => [hash(fx), await shown(fx)], ['#settings/skills', ['set-skills']]);
  await fx.page.goForward();
  await eventually(async () => [hash(fx), await shown(fx)], ['#settings/checks', ['set-checks']]);
  await fx.page.goForward();
  await eventually(async () => [hash(fx), await shown(fx)], ['#settings/digest', ['set-digest']]);
  // A reload opens the same page (the reload aborts the old page's requests still out, such as its
  // stream: not a problem of the page).
  assert.deepEqual(fx.problems, []);
  await fx.page.reload();
  await fx.page.locator('#digest-follows [data-follow]').first().waitFor();
  fx.problems.splice(0, fx.problems.length, ...fx.problems.filter((problem) => !/net::ERR_ABORTED$/.test(problem)));
  assert.deepEqual([hash(fx), await shown(fx)], ['#settings/digest', ['set-digest']]);
  await openMenu(fx, 'Workspaces');
  // No horizontal overflow at 1280 px, with the rows alone and with an Edit form open below its row.
  const sideways = (): Promise<string[]> => fx.page.evaluate(() => ['html', '#settings-scroll', '#set-workspaces', '#workspace-list', '#workspace-list form.ws-edit']
    .filter((selector) => [...document.querySelectorAll(selector)].some((node) => node.scrollWidth > node.clientWidth)));
  assert.deepEqual(await sideways(), []);
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  await form(fx).waitFor();
  assert.deepEqual(await sideways(), []);
  // The untouched form is still open after the way to Workflows and back.
  await openMenu(fx, 'Workflows');
  await fx.page.locator('#workflows').waitFor();
  assert.deepEqual([hash(fx), await shown(fx)], ['#workflows', []]);
  await fx.page.goBack();
  await form(fx).waitFor();
  // The Digest page: no schedule line.
  await fx.open('digest');
  await fx.page.locator('#digest .jhead').waitFor();
  assert.equal(await fx.page.locator('#digest .dg-sched').count(), 0);
  assert.deepEqual(fx.problems, []);
});

browserTest('settings: with a changed form, two steps back while the question stands: Keep editing returns to the form\'s entry with its values, Discard opens the entry asked for last; Back and Forward go on over the same entries', async (fx) => {
  const question = fx.page.locator('#nt-discard');
  const description = form(fx).getByLabel('Description', { exact: true });
  for (const answer of ['Keep editing', 'Discard'] as const) {
    // Three entries, and one before them.
    await fx.open('board');
    await fx.open('digest');
    await fx.open('stats');
    await openMenu(fx, 'Workspaces');
    const count = await entries(fx);
    await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
    await description.fill('Half a thought');
    await fx.page.goBack();
    await question.waitFor();
    assert.deepEqual([await question.getByRole('heading').innerText(), hash(fx), await shown(fx)], ['Discard unsaved settings?', '#stats', ['set-workspaces']]);
    await fx.page.goBack();
    await eventually(async () => hash(fx), '#digest');
    assert.deepEqual([await question.isVisible(), await shown(fx)], [true, ['set-workspaces']]);
    await question.getByRole('button', { name: answer }).click();
    if (answer === 'Keep editing') {
      await eventually(async () => hash(fx), '#settings/workspaces');
      assert.deepEqual([await question.isHidden(), await shown(fx), await description.inputValue(), await description.evaluate((node) => node === document.activeElement), await entries(fx)], [true, ['set-workspaces'], 'Half a thought', true, count]);
      // Back asks again, from the form's own entry; Discard follows it.
      await fx.page.goBack();
      await question.waitFor();
      assert.equal(hash(fx), '#stats');
      await question.getByRole('button', { name: 'Discard' }).click();
      await fx.page.locator('#stats').waitFor();
      await fx.page.goForward();
    } else {
      await fx.page.locator('#digest').waitFor();
      assert.deepEqual([await question.isHidden(), hash(fx), await shown(fx), await entries(fx)], [true, '#digest', [], count]);
      await fx.page.goBack();
      await eventually(async () => hash(fx), '#board');
      await fx.page.goForward();
      await fx.page.goForward();
      await eventually(async () => hash(fx), '#stats');
      await fx.page.goForward();
    }
    await eventually(async () => [hash(fx), await shown(fx), await row(fx).locator('form').count(), await entries(fx)], ['#settings/workspaces', ['set-workspaces'], 0, count]);
    assert.equal(await question.isHidden(), true);
  }
  assert.deepEqual(fx.setup.calls, []);
});

browserTest('settings: a workspace saved between two steps back while the question stands: the question and the form stay until the answer; Keep editing returns to the form\'s entry, Discard opens the entry asked for last', async (fx) => {
  const question = fx.page.locator('#nt-discard');
  const description = form(fx).getByLabel('Description', { exact: true });
  // Each Save waits here until the test lets it go on to the server.
  let release = (): void => {};
  await fx.page.route(`**/api/workspaces/${WS}/edit`, async (route) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    await route.continue();
  });
  for (const answer of ['Keep editing', 'Discard'] as const) {
    await fx.open('digest');
    await fx.open('stats');
    await openMenu(fx, 'Workspaces');
    const count = await entries(fx);
    await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
    await description.fill(`Saved before ${answer}`);
    const sent = fx.posted(`api/workspaces/${WS}/edit`);
    await form(fx).getByRole('button', { name: 'Save' }).click();
    await sent;
    await fx.page.goBack();
    await question.waitFor();
    await eventually(async () => [hash(fx), await focus(fx)], ['#stats', 'nt-keep']);
    release();
    await eventually(async () => /^Saved \d\d:\d\d$/.test(await form(fx).locator('[data-wsf="status"]').innerText()), true);
    assert.deepEqual([await question.isVisible(), await focus(fx)], [true, 'nt-keep']);
    await fx.page.goBack();
    await eventually(async () => [hash(fx), await focus(fx)], ['#digest', 'nt-keep']);
    assert.deepEqual([await question.isVisible(), await shown(fx), await description.inputValue()], [true, ['set-workspaces'], `Saved before ${answer}`]);
    await question.getByRole('button', { name: answer }).click();
    if (answer === 'Keep editing') {
      await eventually(async () => hash(fx), '#settings/workspaces');
      assert.deepEqual([await question.isHidden(), await shown(fx), await description.inputValue(), await entries(fx)], [true, ['set-workspaces'], `Saved before ${answer}`, count]);
      // The form is saved, so Back leaves at once and the form is still open afterwards.
      await fx.page.goBack();
      await fx.page.locator('#stats').waitFor();
      await fx.page.goForward();
      await form(fx).locator('[data-wsf="cancel"]').click();
    } else {
      await fx.page.locator('#digest').waitFor();
      await fx.page.goForward();
      await fx.page.locator('#stats').waitFor();
      await fx.page.goForward();
      await eventually(async () => [hash(fx), await shown(fx), await row(fx).locator('form').count()], ['#settings/workspaces', ['set-workspaces'], 0]);
    }
    assert.deepEqual([await question.isHidden(), await entries(fx)], [true, count]);
  }
  assert.deepEqual(fx.setup.calls.map((call) => call.method), ['editWorkspace', 'editWorkspace']);
  assert.deepEqual(fx.problems, []);
});

browserTest('settings: while the question stands, the form behind it takes no click and no key: Close, Cancel, Save and its fields leave the draft, the page and the question as they are; Keep editing gives the form back', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  const question = fx.page.locator('#nt-discard');
  const active = (): Promise<string> => fx.page.evaluate(() => document.activeElement?.closest('#settings, #topbar, #skip, #nt-discard')?.id ?? '');
  // Clicks where a control stands beside the question, the focus set on it, Tab, and a submit by Enter.
  const deaf = async (controls: ReadonlyArray<ReturnType<Fixture['page']['locator']>>): Promise<void> => {
    const over = (await question.boundingBox())!;
    for (const control of controls) {
      const { x, y, width, height } = (await control.boundingBox())!;
      const at = [{ x: x + 3, y: y + height / 2 }, { x: x + width - 3, y: y + height / 2 }].find((point) => point.x < over.x || point.x > over.x + over.width || point.y < over.y || point.y > over.y + over.height);
      assert.ok(at !== undefined, `the question covers ${await control.evaluate((node) => node.outerHTML)}`);
      await fx.page.mouse.click(at.x, at.y);
      await control.evaluate((node) => (node as HTMLElement).focus());
      assert.notEqual(await active(), 'settings');
      await fx.page.keyboard.press('Enter');
      assert.equal(await question.isVisible(), true);
    }
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let step = 0; step < 8; step += 1) {
        await fx.page.keyboard.press(key);
        assert.notEqual(await active(), 'settings', key);
      }
    }
  };
  await fx.open('settings');
  await row(fx).getByRole('button', { name: `Edit ${WS}` }).click();
  const description = form(fx).getByLabel('Description', { exact: true });
  await description.fill('Half a thought');
  await fx.page.locator('#open-stats').click();
  await question.waitFor();
  // The focus is on Keep editing at first; a click beside the question takes it away.
  assert.equal(await focus(fx), 'nt-keep');
  await fx.page.mouse.click(5, 890);
  await deaf([row(fx).locator('[data-ws-edit]'), form(fx).locator('[data-wsf="cancel"]'), form(fx).locator('[data-wsf="save"]'), description, fx.page.locator('#workspace-add-open')]);
  assert.deepEqual([hash(fx), await shown(fx), await description.inputValue(), fx.setup.calls], ['#settings/workspaces', ['set-workspaces'], 'Half a thought', []]);
  await fx.page.keyboard.press('Escape');
  assert.deepEqual([await question.isHidden(), await focus(fx), await description.inputValue()], [true, 'open-stats', 'Half a thought']);
  await form(fx).locator('[data-wsf="cancel"]').click();
  assert.equal(await form(fx).count(), 0);

  await openMenu(fx, 'Digest settings');
  await fx.page.locator('#digest-at').fill('09:00');
  await fx.page.locator('#open-stats').click();
  await question.waitFor();
  await fx.page.mouse.click(5, 890);
  await deaf([fx.page.locator('#digest-at'), fx.page.locator('#digest-save'), fx.page.locator('#settings-open-digest')]);
  assert.deepEqual([hash(fx), await fx.page.locator('#digest-at').inputValue(), fx.setup.calls], ['#settings/digest', '09:00', []]);
  await question.getByRole('button', { name: 'Discard' }).click();
  await fx.page.locator('#stats').waitFor();
  assert.deepEqual(fx.problems, []);
});

browserTest('settings: a changed form asks at a link of the page and at a reload; a click with Ctrl opens a tab and asks nothing', async (fx) => {
  await fx.open('settings/digest');
  await fx.page.locator('#digest-follows [data-follow]').first().waitFor();
  const at = fx.page.locator('#digest-at');
  const question = fx.page.locator('#nt-discard');
  await at.fill('09:00');
  const count = await entries(fx);
  const tab = fx.page.context().waitForEvent('page');
  await fx.page.locator('#settings-open-digest').click({ modifiers: ['Control'] });
  await (await tab).close();
  assert.deepEqual([await question.isHidden(), hash(fx)], [true, '#settings/digest']);
  await fx.page.locator('#settings-open-digest').click();
  await question.waitFor();
  assert.equal(hash(fx), '#settings/digest');
  await fx.page.keyboard.press('Escape');
  assert.deepEqual([await question.isHidden(), await focus(fx), await at.inputValue(), await entries(fx)], [true, 'settings-open-digest', '09:00', count]);
  const dialogs: string[] = [];
  fx.page.once('dialog', (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await fx.page.close({ runBeforeUnload: true });
  await eventually(async () => dialogs, ['beforeunload']);
  await fx.page.locator('#settings-open-digest').click();
  await question.getByRole('button', { name: 'Discard' }).click();
  await fx.page.locator('#digest').waitFor();
  assert.deepEqual([hash(fx), await entries(fx)], ['#digest', count + 1]);
  await fx.page.goBack();
  await eventually(async () => [hash(fx), await at.inputValue()], ['#settings/digest', '08:00']);
});
