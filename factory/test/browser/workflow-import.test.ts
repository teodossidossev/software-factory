// Import workflow and New workflow in a real browser: the file chooser of the browser, which files can be
// taken, that nothing of a file leaves the page before Check, and the way from the setup over the
// editor to the saved file on one page. The saved files are the ones of the test's settings folder.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request } from 'playwright';
import { loadRegistry, saveRegistry } from '../../src/registry.js';
import { browserTest, eventually, type Fixture, WS } from './support.js';

const BAD_FILE = 'Choose a UTF-8 .yaml file of at most 65,536 bytes.';
const IMPORT = `workflows?ws=${WS}&mode=import`;
const NEW = `workflows?ws=${WS}&mode=new`;
const BOM = '﻿';
const steps = (id: string): string => `schema_version: 1\nid: ${id}\nflow:\n  id: steps\n  kind: sequential\n  children:\n    - {id: ready, action: ask, text: "Is this ready?"}\n`;
const folder = (): string => join(process.env.SF_CONFIG_DIR!, 'workflows', WS);
const hash = (fx: Fixture): string => new URL(fx.page.url()).hash;
const part = (fx: Fixture, name: string) => fx.page.locator(`#workflow-file [data-wfe="${name}"]`);
const area = (fx: Fixture) => fx.page.locator('#workflow-file textarea');
const focus = (fx: Fixture): Promise<string> => fx.page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.wfe ?? document.activeElement?.tagName ?? '');
const words = (fx: Fixture): Promise<string[]> => fx.page.locator('#workflow-file .fm-status').evaluateAll((nodes) => nodes.flatMap((node) => ((node as HTMLElement).hidden ? [] : [node.textContent ?? ''])));
const errors = (fx: Fixture): Promise<string[]> => fx.page.locator('#workflow-file .nt-err').evaluateAll((nodes) => nodes.flatMap((node) => ((node as HTMLElement).hidden ? [] : [node.textContent ?? ''])));
// The file that is chosen, the name and what is said about them.
const setup = async (fx: Fixture): Promise<unknown[]> => [await fx.page.locator('#wfs-file-name').innerText(), await fx.page.locator('#wfs-name').inputValue(), await errors(fx)];

async function openAt(fx: Fixture, address: string): Promise<void> {
  await fx.open(address);
  await part(fx, 'name').waitFor();
}
// The button opens the browser's own chooser, which gives the file. Without files it is cancelled.
async function choose(fx: Fixture, name?: string, content: string | Buffer = ''): Promise<void> {
  const opened = fx.page.waitForEvent('filechooser');
  await part(fx, 'choose').click();
  const chooser = await opened;
  assert.equal(chooser.isMultiple(), false);
  await chooser.setFiles(name === undefined ? [] : [{ name, mimeType: 'application/yaml', buffer: Buffer.from(content) }]);
}
// What goes to the factory from here on.
function sent(fx: Fixture): Request[] {
  const requests: Request[] = [];
  fx.page.on('request', (request) => {
    if (request.method() !== 'GET') {
      requests.push(request);
    }
  });
  return requests;
}
const bodies = (requests: readonly Request[]): unknown[] => requests.map((request) => [new URL(request.url()).pathname.split('/').slice(3).join('/'), request.postDataJSON()]);

async function withFolder(files: Record<string, string>, work: () => Promise<void>): Promise<void> {
  await mkdir(folder(), { recursive: true });
  try {
    await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(folder(), `${name}.yaml`), text)));
    await work();
  } finally {
    await rm(folder(), { recursive: true, force: true });
  }
}

browserTest('Import: the chooser gives the name and the exact text, which stays in the browser until Check; Check names the id that differs from the name at its line; Save creates the file, and the page becomes its editor', async (fx) => {
  await withFolder({}, async () => {
    await fx.open('workflows');
    // With one workspace its name is plain text.
    assert.deepEqual([await fx.page.locator('#workflows .wfl-for').innerText(), await fx.page.locator('#workflows [data-wfl="pick"]').count()], [WS, 0]);
    await fx.page.locator('#workflows [data-wfl="import"]').click();
    await part(fx, 'choose').waitFor();
    await eventually(() => focus(fx), 'choose');
    assert.equal(await fx.page.locator('#workflow-file input[type="file"]').getAttribute('accept'), '.yaml');
    const requests = sent(fx);
    const text = steps('other-name');
    await choose(fx, 'my-review.yaml', text);
    await eventually(() => setup(fx), ['my-review.yaml', 'my-review', []]);
    await part(fx, 'go').click();
    assert.deepEqual([await area(fx).inputValue(), await focus(fx), hash(fx), requests.length], [text, 'TEXTAREA', `#${IMPORT}`, 0]);
    await part(fx, 'check').click();
    await eventually(async () => (await words(fx)).map((said) => said.replace(/:2:\d+:/, ':2:')), [`workflows/${WS}/my-review.yaml:2: Set id to match the file name without .yaml.`]);
    assert.equal(await fx.page.locator('#workflow-file .wy-layer li.err').getAttribute('data-line'), '2');
    assert.deepEqual(bodies(requests), [[`api/workspaces/${WS}/workflow-file/validate`, { id: 'my-review', content: text }]]);
    await area(fx).fill(steps('my-review'));
    await part(fx, 'save').click();
    await eventually(() => words(fx), [`Saved workflows/${WS}/my-review.yaml.`]);
    assert.deepEqual([hash(fx), bodies(requests).at(-1), await readFile(join(folder(), 'my-review.yaml'), 'utf8')],
      [`#workflows?ws=${WS}&id=my-review&mode=edit`, [`api/workspaces/${WS}/workflow-file`, { id: 'my-review', content: steps('my-review'), sha256: null }], steps('my-review')]);
    // The tab counts what waits for the user in front of the page's name.
    assert.match(await fx.page.title(), /^\(\d+\) Edit My review · Software Factory$/);
    // The next Save goes over the file that this one made.
    await area(fx).press('Control+End');
    await fx.page.keyboard.type('# more\n');
    await part(fx, 'save').click();
    await eventually(async () => readFile(join(folder(), 'my-review.yaml'), 'utf8'), `${steps('my-review')}# more\n`);
    // Back leads to the list, where the link has the focus and the new workflow stands.
    await eventually(() => words(fx), [`Saved workflows/${WS}/my-review.yaml.`]);
    await fx.page.goBack();
    await fx.page.locator(`#workflows [data-wfl="open ${WS} my-review"]`).waitFor();
    await eventually(() => fx.page.evaluate(() => (document.activeElement as HTMLElement).dataset.wfl ?? ''), 'import');
  });
  assert.deepEqual(fx.problems, []);
});

browserTest('Import: the toolbar opens it for the workspace chosen there, whose folder gets the file; back on the list Import has the focus and the choice is the first workspace again', async (fx) => {
  const other = 'web-shop';
  const configDir = process.env.SF_CONFIG_DIR!;
  const registry = await loadRegistry(configDir);
  const [row] = await fx.setup.workspaces();
  fx.setup.workspaces = async () => [row!, { ...row!, name: other }];
  await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, [other]: registry.workspaces[WS]! } }, configDir);
  try {
    await fx.open('workflows');
    const pick = fx.page.locator('#workflows').getByLabel('Workspace for New workflow and Import');
    assert.deepEqual([await pick.inputValue(), await pick.locator('option').allInnerTexts()], [WS, [WS, other]]);
    await pick.selectOption(other);
    assert.deepEqual([await fx.page.locator('#workspace-filter').inputValue(), await fx.page.locator('#workflows .wfl-entry .wfl-row').count()], ['', 2]);
    await fx.page.getByRole('link', { name: `Import a workflow into ${other}` }).click();
    await eventually(() => focus(fx), 'choose');
    assert.deepEqual([hash(fx), await fx.page.locator('#workflow-file .jhead .t2').innerText()], [`#workflows?ws=${other}&mode=import`, other]);
    await choose(fx, 'mine.yaml', steps('mine'));
    await eventually(() => setup(fx), ['mine.yaml', 'mine', []]);
    await part(fx, 'go').click();
    await part(fx, 'save').click();
    await eventually(() => words(fx), [`Saved workflows/${other}/mine.yaml.`]);
    assert.equal(await readFile(join(configDir, 'workflows', other, 'mine.yaml'), 'utf8'), steps('mine'));
    await fx.page.goBack();
    await fx.page.locator(`#workflows [data-wfl="open ${other} mine"]`).waitFor();
    await eventually(() => fx.page.evaluate(() => (document.activeElement as HTMLElement).dataset.wfl ?? ''), 'import');
    assert.deepEqual([await pick.inputValue(), await fx.page.locator('#workflows [data-wfl="import"]').getAttribute('href')], [WS, `#${IMPORT}`]);
  } finally {
    await saveRegistry(registry, configDir);
    await rm(join(configDir, 'workflows', other), { recursive: true, force: true });
  }
  assert.deepEqual(fx.problems, []);
});

browserTest('Import: a wrong extension, malformed UTF-8 and a file over 65,536 bytes are refused and clear the file before; one of 65,536 bytes opens; a cancelled choice keeps the file and its name', async (fx) => {
  await openAt(fx, IMPORT);
  const requests = sent(fx);
  await part(fx, 'go').click();
  assert.deepEqual((await setup(fx)).at(-1), [BAD_FILE, 'Start with a lowercase letter. Use lowercase letters, digits, underscores or hyphens, up to 100 characters.']);
  const long = `# ${'x'.repeat(65_534)}`;
  assert.equal(Buffer.byteLength(long), 65_536);
  for (const [name, content] of [['notes.txt', 'a: 1\n'], ['notes.yml', 'a: 1\n'], ['notes.yaml', Buffer.from([0x61, 0x3a, 0x20, 0xc3, 0x28])], ['notes.yaml', `${long}x`]] as const) {
    await choose(fx, 'first.yaml', 'a: 1\n');
    await eventually(() => setup(fx), ['first.yaml', 'first', []]);
    await choose(fx, name, content);
    await eventually(() => setup(fx), ['No file chosen.', '', [BAD_FILE]]);
    await part(fx, 'go').click();
    assert.equal(await area(fx).count(), 0);
  }
  await choose(fx, 'first.yaml', long);
  await eventually(() => setup(fx), ['first.yaml', 'first', []]);
  await choose(fx);
  // A chooser that is closed gives the page nothing at all.
  const opened = fx.page.waitForEvent('filechooser');
  await part(fx, 'choose').click();
  await opened;
  assert.deepEqual(await setup(fx), ['first.yaml', 'first', []]);
  await part(fx, 'go').click();
  assert.equal(await area(fx).inputValue(), long);
  assert.deepEqual([requests.length, fx.problems], [0, []]);
});

browserTest('Import and Copy: a byte order mark and CRLF line ends that nobody touched reach Check and the saved file unchanged, and a copy differs from its source in the value of id alone', async (fx) => {
  await withFolder({}, async () => {
    await openAt(fx, IMPORT);
    const requests = sent(fx);
    const text = `${BOM}${steps('windows').replaceAll('\n', '\r\n')}`;
    await choose(fx, 'windows.yaml', text);
    await eventually(() => setup(fx), ['windows.yaml', 'windows', []]);
    await part(fx, 'go').click();
    assert.equal(await area(fx).inputValue(), steps('windows'));
    await part(fx, 'check').click();
    await eventually(() => words(fx), ['The draft passes its checks.']);
    await part(fx, 'save').click();
    await eventually(() => words(fx), [`Saved workflows/${WS}/windows.yaml.`]);
    assert.deepEqual(requests.map((request) => request.postDataJSON().content), [text, text]);
    assert.equal(await readFile(join(folder(), 'windows.yaml'), 'utf8'), text);

    await openAt(fx, NEW);
    await fx.page.locator('#wfs-name').fill('true');
    await fx.page.getByText('Copy a workflow').click();
    await fx.page.getByLabel('Workflow to copy').selectOption('windows');
    await fx.page.locator('#wfs-name').press('Enter');
    await area(fx).waitFor();
    await part(fx, 'save').click();
    await eventually(() => words(fx), [`Saved workflows/${WS}/true.yaml.`]);
    assert.equal(await readFile(join(folder(), 'true.yaml'), 'utf8'), text.replace('id: windows', 'id: "true"'));
    assert.equal(await readFile(join(folder(), 'windows.yaml'), 'utf8'), text);
  });
  assert.deepEqual(fx.problems, []);
});

browserTest('New: a file that appeared before Save leaves the text, and "Change name" saves it under another name; a reload asks first and opens the setup again; at 1280 and 360 px nothing scrolls sideways', async (fx) => {
  const over = (): Promise<string[]> => fx.page.locator('html, #workflow-file, #workflow-file .form2, #workflow-file .wfs, #workflow-file .jhead').evaluateAll((nodes) => nodes.flatMap((node) => (node.scrollWidth > node.clientWidth ? [node.id || node.className || node.tagName] : [])));
  await withFolder({ taken: steps('taken'), [`long-${'x'.repeat(90)}`]: steps('other') }, async () => {
    for (const [width, name] of [[1280, 'first'], [360, 'second']] as const) {
      await fx.page.setViewportSize({ width, height: 800 });
      await openAt(fx, `${NEW}&from=classic`);
      await eventually(() => focus(fx), 'name');
      assert.equal(await fx.page.locator('#workflow-file input[type="radio"]:checked').getAttribute('value'), 'copy');
      assert.deepEqual(await over(), [], `the setup at ${width} px`);
      await fx.page.locator('#wfs-name').fill('taken');
      await part(fx, 'go').click();
      assert.deepEqual(await errors(fx), ['A workflow with this name already exists. Choose another name.']);
      await fx.page.locator('#wfs-name').fill(name);
      await fx.page.getByText('Own steps without code').click();
      await part(fx, 'go').click();
      await area(fx).press('Control+End');
      await fx.page.keyboard.type('# mine');
      const text = await area(fx).inputValue();
      await writeFile(join(folder(), `${name}.yaml`), steps(name));
      const problems = fx.problems.length;
      await part(fx, 'save').click();
      await eventually(() => words(fx), ['A workflow with this name already exists. Choose another name.']);
      // The browser reports the refusal's status, and nothing else went wrong.
      assert.ok(fx.problems.slice(problems).every((problem) => problem.includes('409') || problem.startsWith('console: Failed to load resource')), fx.problems.join('\n'));
      await part(fx, 'rename').click();
      assert.deepEqual([await focus(fx), await fx.page.locator('#wfs-name').inputValue(), await over()], ['name', name, []]);
      await fx.page.locator('#wfs-name').fill(`${name}-new`);
      await fx.page.keyboard.press('Enter');
      await eventually(() => focus(fx), 'save');
      assert.equal(await area(fx).inputValue(), text.replace(`id: "${name}"`, `id: "${name}-new"`));
      await fx.page.keyboard.press('Enter');
      await eventually(() => words(fx), [`Saved workflows/${WS}/${name}-new.yaml.`]);
      assert.deepEqual([await readFile(join(folder(), `${name}.yaml`), 'utf8'), hash(fx)], [steps(name), `#workflows?ws=${WS}&id=${name}-new&mode=edit`]);
    }
    // An unsaved text asks before a reload, which then opens the setup.
    await openAt(fx, NEW);
    await fx.page.locator('#wfs-name').fill('third');
    await part(fx, 'go').click();
    await area(fx).waitFor();
    const asked = fx.page.waitForEvent('dialog');
    fx.page.once('dialog', (dialog) => void dialog.accept());
    await fx.page.reload();
    assert.equal((await asked).type(), 'beforeunload');
    await part(fx, 'name').waitFor();
    assert.deepEqual([await fx.page.locator('#wfs-name').inputValue(), hash(fx)], ['', `#${NEW}`]);
  });
});
