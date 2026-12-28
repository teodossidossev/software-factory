// "Make default" and "Delete" on Workflows in a real browser: where the question stands, where the
// keyboard's focus is from the row over the question, the save and Undo back to the row or, when the row
// is gone, to the heading of its section, that a reply takes no focus away, and the layout on a phone.
// The changes are the ones of the test's settings folder.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Route } from 'playwright';
import { browserTest, eventually, type Fixture, PLANNED, WS } from './support.js';

const steps = (id: string): string => `schema_version: 1\nid: ${id}\nflow:\n  id: steps\n  kind: sequential\n  children:\n    - {id: ready, action: ask, text: "Is this ready?"}\n`;
const folder = (): string => join(process.env.SF_CONFIG_DIR!, 'workflows', WS);
const settings = (): string => `${folder()}.yaml`;
const at = (fx: Fixture, key: string) => fx.page.locator(`#workflows [data-wfl="${key}"]`);
const question = (fx: Fixture) => fx.page.locator('#workflows .wfl-ask');
const notes = (fx: Fixture): Promise<string[]> => fx.page.locator('#workflows .wfl-note').evaluateAll((nodes) => nodes.map((node) => node.querySelector('[role]')!.textContent ?? ''));
const focus = (fx: Fixture): Promise<string> => fx.page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.wfl ?? document.activeElement?.tagName ?? '');
const press = (fx: Fixture, ...keys: string[]): Promise<void> => keys.reduce((before, key) => before.then(() => fx.page.keyboard.press(key)), Promise.resolve());
const LONG = `read-${'the-very-long-guide-'.repeat(3)}twice`;

// Workflows with these own files, Classic as the default without a settings file.
async function withOwn(fx: Fixture, ids: readonly string[], work: () => Promise<void>): Promise<void> {
  await mkdir(folder(), { recursive: true });
  try {
    await Promise.all(ids.map((id) => writeFile(join(folder(), `${id}.yaml`), steps(id))));
    await fx.open('workflows');
    await at(fx, `settings ${WS} classic`).waitFor();
    // An open question names the Tasks that the page knew when it opened.
    await fx.page.waitForFunction('state.tickets !== null');
    await work();
  } finally {
    await rm(folder(), { recursive: true, force: true });
    await rm(settings(), { force: true });
  }
}
// Seven waiting Tasks, two of them with a long title or a word without a space, that name this workflow, or none.
function addTasks(fx: Fixture, prefix: string, workflow: string | null): void {
  const entry = fx.setup.tasks.get(PLANNED.unqueued)!;
  for (let n = 1; n <= 7; n += 1) {
    const [ticket, title] = [`${prefix}-${n}`, n === 1 ? `Describe the greeting ${'that stands over every page '.repeat(4)}` : n === 2 ? 'word'.repeat(40) : `Plan ${n}`];
    const text = entry.text.replaceAll(PLANNED.unqueued, ticket).replace('base: main', `base: main${workflow === null ? '' : `\nworkflow: ${workflow}`}`);
    fx.setup.tasks.set(ticket, { ...entry, title: title.trim(), text });
  }
}
// The question stands right under this row, before the next one.
async function standsUnder(fx: Fixture, id: string): Promise<void> {
  const [above, asked] = [await fx.page.locator('#workflows .wfl-row', { has: fx.page.locator(`[data-wfl="default ${WS} ${id}"]`) }).boundingBox(), await question(fx).boundingBox()];
  assert.ok(above !== null && asked !== null);
  const gap = asked.y - (above.y + above.height);
  assert.ok(gap >= 0 && gap < 12, `${id}: ${gap} px`);
  const below = await fx.page.locator('#workflows .wfl-under + .wfl-row').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
  assert.ok(below.every((top) => top >= asked.y + asked.height), id);
}

browserTest('Make default: by keyboard the question opens under its row, another row takes it over, Escape gives the focus back; the save and Undo keep it in the row, and a late reply takes it from no control', async (fx) => {
  await withOwn(fx, ['quick', 'symphony'], async () => {
    assert.equal(await at(fx, `default ${WS} classic`).count(), 0);
    await at(fx, `default ${WS} quick`).focus();
    await press(fx, 'Enter');
    await question(fx).waitFor();
    assert.deepEqual([await focus(fx), await question(fx).locator('b').innerText()], [`ask ${WS} quick`, `Make Quick the default of ${WS}?`]);
    assert.equal(await fx.page.getByRole('group', { name: `Make Quick the default of ${WS}?` }).count(), 1);
    await standsUnder(fx, 'quick');
    await eventually(() => at(fx, `confirm ${WS} quick`).isEnabled(), true);
    // Tab goes from the question to its buttons, then to the next row.
    await press(fx, 'Tab');
    assert.equal(await focus(fx), `confirm ${WS} quick`);
    await press(fx, 'Tab');
    assert.equal(await focus(fx), `cancel ${WS} quick`);

    await at(fx, `default ${WS} symphony`).focus();
    await press(fx, 'Space');
    await eventually(() => focus(fx), `ask ${WS} symphony`);
    assert.equal(await question(fx).count(), 1);
    await standsUnder(fx, 'symphony');
    await press(fx, 'Tab', 'Escape');
    assert.deepEqual([await question(fx).count(), await focus(fx), new URL(fx.page.url()).hash], [0, `default ${WS} symphony`, '#workflows']);

    await press(fx, 'Enter');
    await eventually(() => at(fx, `confirm ${WS} symphony`).isEnabled(), true);
    await press(fx, 'Tab', 'Enter');
    await eventually(() => notes(fx), [`Symphony is now the default of ${WS}.`]);
    await eventually(() => focus(fx), `settings ${WS} symphony`);
    assert.equal(await readFile(settings(), 'utf8'), 'schema_version: 1\nextends: symphony\n');

    // Undo is the control after the actions of the row.
    await at(fx, `undo ${WS} symphony`).focus();
    await press(fx, 'Enter');
    await eventually(() => notes(fx), [`Classic is now the default of ${WS}.`]);
    await at(fx, `default ${WS} symphony`).waitFor();
    assert.deepEqual([await focus(fx), await at(fx, `undo ${WS} classic`).count(), await readFile(settings(), 'utf8')], [`open ${WS} symphony`, 0, 'schema_version: 1\nextends: classic\n']);

    // The reply waits while the person goes on to another control.
    let answer: (() => Promise<void>) | undefined;
    await fx.page.route('**/workflow-overlay/default', (route: Route) => {
      answer = () => route.continue();
    });
    await at(fx, `default ${WS} quick`).click();
    await at(fx, `confirm ${WS} quick`).click();
    await eventually(() => notes(fx).then((said) => said.includes('Saving default workflow…')), true);
    assert.equal(await focus(fx), `default ${WS} quick`);
    await fx.page.locator('#workspace-filter').focus();
    await answer!();
    await at(fx, `settings ${WS} quick`).waitFor();
    assert.deepEqual([await notes(fx), await fx.page.evaluate(() => document.activeElement?.id)], [[`Quick is now the default of ${WS}.`], 'workspace-filter']);
  });
  assert.deepEqual(fx.problems, []);
});

browserTest('Delete: by keyboard the question opens under its row with the waiting Tasks, Escape gives the focus back; after the deletion the heading of the section has it, Undo is reached from there and brings the row back', async (fx) => {
  addTasks(fx, 'SF-Q', 'quick');
  await withOwn(fx, ['quick', 'symphony'], async () => {
    const path = join(folder(), 'quick.yaml');
    assert.equal(await at(fx, `delete ${WS} classic`).count(), 0);
    await at(fx, `delete ${WS} quick`).focus();
    await press(fx, 'Enter');
    await question(fx).waitFor();
    assert.deepEqual([await focus(fx), await fx.page.getByRole('group', { name: 'Delete Quick?' }).count(), await question(fx).getByRole('list', { name: 'Waiting Tasks' }).locator('li').allInnerTexts().then((lines) => lines.slice(2))],
      [`ask ${WS} quick`, 1, ['SF-Q-3: Plan 3', 'SF-Q-4: Plan 4', 'SF-Q-5: Plan 5', 'and 2 more']]);
    await standsUnder(fx, 'quick');
    await press(fx, 'Tab');
    assert.equal(await focus(fx), `confirm ${WS} quick`);
    await press(fx, 'Tab');
    assert.equal(await focus(fx), `cancel ${WS} quick`);
    await press(fx, 'Escape');
    assert.deepEqual([await question(fx).count(), await focus(fx), new URL(fx.page.url()).hash], [0, `delete ${WS} quick`, '#workflows']);

    await press(fx, 'Enter', 'Tab', 'Enter');
    await at(fx, `open ${WS} quick`).waitFor({ state: 'detached' });
    assert.deepEqual([await notes(fx), await focus(fx), await readFile(`${path}.deleted`, 'utf8')], [['Quick is deleted.'], `section ${WS}`, steps('quick')]);
    await assert.rejects(readFile(path), { code: 'ENOENT' });

    // Tab goes from the heading through the links of the section to Undo.
    for (let tabs = 0; tabs < 6 && await focus(fx) !== `undo ${WS} quick`; tabs += 1) {
      await press(fx, 'Tab');
    }
    assert.equal(await focus(fx), `undo ${WS} quick`);
    await press(fx, 'Enter');
    await at(fx, `delete ${WS} quick`).waitFor();
    // Without a row the button gave its focus to the heading again, and the row that comes back takes it from nothing.
    assert.deepEqual([await notes(fx), await focus(fx), await at(fx, `undo ${WS} quick`).count(), await readFile(path, 'utf8')], [['Quick is back.'], `section ${WS}`, 0, steps('quick')]);
  });
  assert.deepEqual(fx.problems, []);
});

browserTest('Make default and Delete: at 1280, 390 and 360 px the question with a long name and its waiting Tasks, its actions, the receipt and the words that ask for Reload fit without scrolling sideways', async (fx) => {
  addTasks(fx, 'SF-L', LONG);
  addTasks(fx, 'SF-N', null);
  const fits = async (width: number, what: string): Promise<void> => {
    const outside = await fx.page.locator(':is(#workflows, #workflows .form2, #workflows .wfl-sec, #workflows .wfl-row, #workflows .wfl-ask, #workflows .wfl-tasks, #workflows .wfl-note), html').evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.className || node.tagName));
    assert.deepEqual(outside, [], `${what} at ${width} px`);
    const controls = await fx.page.locator('#workflows :is(.wfl-ask, .wfl-note) :is(button, a):visible').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()).map(({ left, right, height }) => [left, right, height]));
    assert.ok(controls.length > 0 && controls.every(([left, right]) => left! >= 0 && right! <= width), `${what} at ${width} px: ${JSON.stringify(controls)}`);
  };
  const tasks = (): Promise<number> => question(fx).locator('.wfl-tasks li').count();
  await withOwn(fx, [LONG, 'quick'], async () => {
    for (const [width, height] of [[1280, 900], [390, 844], [360, 800]] as const) {
      await fx.page.setViewportSize({ width, height });
      await at(fx, `delete ${WS} ${LONG}`).click();
      await standsUnder(fx, LONG);
      assert.equal(await tasks(), 6);
      await fits(width, 'the question of Delete');
      await at(fx, `confirm ${WS} ${LONG}`).click();
      await at(fx, `open ${WS} ${LONG}`).waitFor({ state: 'detached' });
      await fits(width, 'the receipt of Delete');
      await at(fx, `undo ${WS} ${LONG}`).click();
      await at(fx, `default ${WS} ${LONG}`).click();
      await eventually(() => at(fx, `confirm ${WS} ${LONG}`).isEnabled(), true);
      await standsUnder(fx, LONG);
      assert.equal(await tasks(), 6);
      await fits(width, 'the question');
      await at(fx, `confirm ${WS} ${LONG}`).click();
      await at(fx, `undo ${WS} ${LONG}`).waitFor();
      await at(fx, `settings ${WS} ${LONG}`).waitFor();
      await fits(width, 'the receipt');
      // Another writer in between: the Undo meets the conflict, and Reload leads on.
      await writeFile(settings(), 'schema_version: 1\nextends: classic\n');
      await at(fx, `undo ${WS} ${LONG}`).click();
      await eventually(() => notes(fx), ['The settings changed meanwhile. Reload the workflows and choose again.']);
      await fits(width, 'the conflict');
      await at(fx, `reload ${WS} ${LONG}`).click();
      await at(fx, `default ${WS} ${LONG}`).waitFor();
      assert.deepEqual([await notes(fx), await focus(fx)], [[], `open ${WS} ${LONG}`]);
    }
  });
  // The conflict is an answer that the browser reports as a failed request.
  assert.deepEqual(fx.problems.filter((problem) => !problem.includes('409')), []);
});
