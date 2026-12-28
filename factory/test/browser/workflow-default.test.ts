// "Make default" on Workflows in a real browser: where the question stands, where the keyboard's focus is
// from the row over the question, the save and Undo back to the row, that a reply takes no focus away,
// and the layout on a phone. The saves are the ones of the test's settings folder.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Route } from 'playwright';
import { browserTest, eventually, type Fixture, WS } from './support.js';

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
    await work();
  } finally {
    await rm(folder(), { recursive: true, force: true });
    await rm(settings(), { force: true });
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

browserTest('Make default: at 1280, 390 and 360 px the question with a long name, its actions, the receipt and the words that ask for Reload fit without scrolling sideways', async (fx) => {
  const fits = async (width: number, what: string): Promise<void> => {
    const outside = await fx.page.locator(':is(#workflows, #workflows .form2, #workflows .wfl-sec, #workflows .wfl-row, #workflows .wfl-ask, #workflows .wfl-note), html').evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth).map((node) => node.className || node.tagName));
    assert.deepEqual(outside, [], `${what} at ${width} px`);
    const controls = await fx.page.locator('#workflows :is(.wfl-ask, .wfl-note) :is(button, a):visible').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()).map(({ left, right, height }) => [left, right, height]));
    assert.ok(controls.length > 0 && controls.every(([left, right]) => left! >= 0 && right! <= width), `${what} at ${width} px: ${JSON.stringify(controls)}`);
  };
  await withOwn(fx, [LONG, 'quick'], async () => {
    for (const [width, height] of [[1280, 900], [390, 844], [360, 800]] as const) {
      await fx.page.setViewportSize({ width, height });
      await at(fx, `default ${WS} ${LONG}`).click();
      await eventually(() => at(fx, `confirm ${WS} ${LONG}`).isEnabled(), true);
      await standsUnder(fx, LONG);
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
