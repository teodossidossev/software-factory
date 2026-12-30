// The dashboard on a phone and a tablet in a real browser (SF-119): no screen scrolls sideways at
// 360, 390 and 768 px; the board as the search above one list with folding groups, two columns at
// 768 px; the top bar's 44 px controls, the health popover and the run queue inside the screen, its
// rows at 1100 px, also on a touchscreen, and below, every page at its lower edge, nothing sideways at 420 px; the page
// select's pages and parts of Settings; the rows of Workflows with their actions; no sideways scroll of the board with a search, a long question
// of the coordinator and every group open at 1280 px and on a phone; the composer's full-width box and its 44 px buttons; the Stream rows' time above the
// text; Changes unified with its tree and filter always shown (SF-432: no fold); a click showing no
// toast (SF-432: no tap hints); the viewport meta; the hand-over panel.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { askQuestion, setLink } from '../../src/coordinator.js';
import { explanationPath } from '../../src/explain.js';
import { kindId, writeKinds } from '../../src/findings-kinds.js';
import { loadRegistry, saveRegistry } from '../../src/registry.js';
import { browserTest, eventually, type Fixture, JOBS, MR_TEXT, MR_TITLE, PLANNED, WS } from './support.js';

// The document and each element the selectors match that scrolls sideways, and each selector that
// matches nothing: [] when nothing does.
const sideScroll = (fx: Fixture, selectors: string[]): Promise<string[]> => fx.page.evaluate((list) => {
  const wide = (what: string, node: Element): string[] => (node.scrollWidth > node.clientWidth ? [`${what}: ${node.scrollWidth} > ${node.clientWidth}`] : []);
  return [...wide('document', document.documentElement), ...list.flatMap((selector) => {
    const nodes = [...document.querySelectorAll(selector)];
    return nodes.length === 0 ? [`${selector}: missing`] : nodes.flatMap((node) => wide(selector, node));
  })];
}, selectors);

// The box of the first element the selector matches.
async function box(fx: Fixture, selector: string): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await fx.page.locator(selector).first().boundingBox();
  assert.ok(found !== null, `${selector} has a box`);
  return found;
}

// The job's three tabs stand in one row inside the window, and the line under the active one lies on
// the header's lower edge. Both are measured in one step, because a live update draws the header again.
async function jobTabsFit(fx: Fixture, width: number): Promise<void> {
  const { rows, edge } = await fx.page.evaluate(() => {
    const head = document.getElementById('jhead')!;
    return {
      rows: [...head.querySelectorAll('[role="tab"]')].map((node) => {
        const { top, right, bottom } = node.getBoundingClientRect();
        return { text: node.textContent!.trim().split(' ')[0], top, right, bottom };
      }),
      edge: head.getBoundingClientRect().bottom,
    };
  });
  assert.deepEqual(rows.map(({ text }) => text), ['Stream', 'Changes', 'Merge']);
  assert.ok(rows.every(({ top, right, bottom }) => top === rows[0]!.top && right <= width && bottom <= edge && edge - bottom <= 2), JSON.stringify({ rows, edge }));
}

browserTest('phone: at 1280 px a job\'s three tabs stand on the header\'s lower edge', async (fx) => {
  await fx.page.setViewportSize({ width: 1280, height: 800 });
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  await eventually(() => fx.page.locator('#mrTitle').inputValue(), MR_TITLE);
  await jobTabsFit(fx, 1280);
});

for (const width of [360, 390, 768] as const) {
  browserTest(`phone (SF-119): at ${width} px the board, a stopped job's Stream with its explanation, Changes, Merge request and a planned ticket's page do not scroll sideways`, async (fx) => {
    await fx.page.setViewportSize({ width, height: width === 768 ? 1024 : 800 });
    const gate = (await fx.jobs.read(WS, JOBS.gate))!;
    const record = {
      stop: { at: gate.updated_at, code: 'gate_rounds' }, model: 'sonnet', language: 'English', started_at: gate.updated_at, ended_at: gate.updated_at, cost_usd: 0.01, error: null,
      output: {
        headline: 'Codex keeps asking for fixes: decide the two findings.', explanation: 'The Implementer fixed the change twice and Codex still found two problems.',
        choices: [
          { choice: 'Accept and prepare the MR', effect: 'The two findings go with the MR as known risks.', recommended: true },
          { choice: 'Send a message', effect: 'The Implementer works on your words.', recommended: false },
        ],
        recommendation: 'Accept: both findings are small.',
      },
    };
    await writeFile(explanationPath(fx.jobs, WS, JOBS.gate), JSON.stringify(record));

    await fx.open('board');
    await fx.page.locator('#cols .card').first().waitFor();
    assert.deepEqual(await sideScroll(fx, ['#board', '.topbar', '#cols', '#cols .col']), []);

    await fx.open(`${WS}/${JOBS.gate}`);
    await fx.page.locator('#stopblock .explain').waitFor();
    // The card is whole: the explanation, the findings with their choices, the note and the message, open too.
    await fx.page.locator('#stop-message > summary').click();
    await fx.page.locator('#sf-note').waitFor();
    assert.deepEqual(await sideScroll(fx, ['#job', '#jhead', '#jhead-record', '#job-scroll', '#streamwrap', '#stream', '#stopblock', '#stopblock .explain', '#stopblock .sf-findings', '#stopblock .stop-choices', '#stop-message', '#composer']), []);
    const [card, note] = [await box(fx, '#stopblock'), await box(fx, '#sf-note')];
    assert.ok(note.x >= card.x && note.x + note.width <= card.x + card.width && note.width > card.width / 2, JSON.stringify([card, note]));

    await fx.open(`${WS}/${JOBS.ready}/changes`);
    await eventually(() => fx.page.locator('#tlist .trow').count(), 3);
    assert.deepEqual(await sideScroll(fx, ['#job', '#jhead', '#scrChanges', '#scrChanges .tree', '#tlist', '#dtool', '#dbody']), []);

    await fx.open(`${WS}/${JOBS.ready}/mr`);
    await eventually(() => fx.page.locator('#mrTitle').inputValue(), MR_TITLE);
    assert.deepEqual(await sideScroll(fx, ['#job', '#jhead', '#scrMr .form2', '#mrMain', '#mrSide', '#mrActions']), []);
    await jobTabsFit(fx, width);
    const tabs = fx.page.locator('#jhead').getByRole('tablist', { name: 'Job screens' });
    await tabs.getByRole('tab', { name: 'Changes' }).click();
    await eventually(() => fx.page.locator('#tlist .trow').count(), 3);
    await tabs.getByRole('tab', { name: 'Merge request' }).click();
    await eventually(() => fx.page.locator('#mrTitle').inputValue(), MR_TITLE);
    // One column: the side panel under the text, as wide.
    const [text, side] = [await box(fx, '#mrMain'), await box(fx, '#mrSide')];
    assert.ok(side.y >= text.y + text.height, `side under the text: ${text.y}+${text.height} and ${side.y}`);
    assert.ok(Math.abs(side.x - text.x) < 1, `same left: ${text.x} and ${side.x}`);

    await fx.open(`${WS}/${PLANNED.unqueued}/ticket`);
    await fx.page.locator('#ticket .card2').filter({ has: fx.page.locator('h3', { hasText: 'The plan' }) }).getByRole('tab', { name: 'Edit' }).waitFor();
    assert.deepEqual(await sideScroll(fx, ['#ticket', '#ticket .jhead', '#ticket .form2', '#ticket .tk-stages .step', '#tkDrop']), []);
    // The four cells stand in one row inside the window, each with all of its words and its button.
    const cells = await fx.page.locator('#ticket .tk-stages .step').evaluateAll((nodes) => nodes.map((node) => {
      const { top, left, right } = node.getBoundingClientRect();
      return { name: node.querySelector('b')!.textContent, top, inside: left >= 0 && right <= window.innerWidth && [...node.querySelectorAll('*')].every((part) => part.getBoundingClientRect().right <= right + 0.5) };
    }));
    assert.deepEqual(cells.map(({ name, top, inside }) => [name, top === cells[0]!.top, inside]), ['Draft', 'Checked', 'Waiting', 'Working'].map((name) => [name, true, true]));
    await fx.page.locator('#ticket .tk-stages').getByRole('button', { name: 'Add to queue' }).click();
    const remove = fx.page.locator('#ticket .tk-stages').getByRole('button', { name: 'Remove from queue…' });
    await remove.waitFor();
    assert.deepEqual(await sideScroll(fx, ['#ticket', '#ticket .jhead', '#ticket .tk-stages .step']), []);
    const [picker] = await Promise.all([fx.page.waitForEvent('filechooser'), fx.page.locator('#tkDrop').getByRole('button', { name: 'choose a file' }).click()]);
    assert.equal(picker.isMultiple(), true);
  });
}

browserTest('phone (SF-119, SF-421): at 390 px the board is the search above one list (Needs you, Working, Waiting, Landed today), a folded group\'s heading opens it; at 768 px two columns', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 800 });
  await fx.open('board');
  await fx.page.locator('#cols .card').first().waitFor();
  const columns = await fx.page.locator('#cols .col').evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { name: node.classList[1]!, top: rect.top, left: rect.left };
  }));
  const sorted = [...columns].sort((a, b) => a.top - b.top);
  assert.deepEqual(sorted.map((column) => column.name), ['you', 'working', 'waiting', 'landed']);
  assert.ok(sorted.every((column) => Math.abs(column.left - sorted[0]!.left) <= 1), JSON.stringify(sorted));
  // One list that does not wrap: a column is as high as what stands in it.
  assert.equal(await fx.page.locator('#cols .cols').evaluate((node) => getComputedStyle(node).flexWrap), 'nowrap');
  const heights = await fx.page.locator('#cols .col').evaluateAll((nodes) => nodes.map((node) => {
    const { top, height } = node.getBoundingClientRect();
    return { name: node.classList[1], height, spare: Math.round(top + height - Math.max(...[...node.children].map((child) => child.getBoundingClientRect().bottom))) };
  }));
  assert.ok(heights.find(({ name }) => name === 'working')!.height < 300 && heights.every(({ spare }) => spare <= 1), JSON.stringify(heights));
  const search = await box(fx, '#board-search');
  assert.ok(search.y + search.height <= sorted[0]!.top && search.height >= 44, JSON.stringify(search));
  // The search has the row under the two selects to itself, and the bar around it.
  const [bar, pages, workspaces] = await Promise.all(['.topbar', '#page-select', '#workspace-filter'].map((selector) => box(fx, selector)));
  assert.deepEqual([search.y >= pages!.y + pages!.height, search.x === pages!.x, Math.abs(search.x + search.width - workspaces!.x - workspaces!.width) <= 1, search.y + search.height <= bar!.y + bar!.height],
    [true, true, true, true], JSON.stringify([bar, pages, workspaces, search]));
  assert.deepEqual(await sideScroll(fx, ['.topbar', '#cols']), []);

  const fold = fx.page.locator('[data-group="you:pushed"]');
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.ok((await box(fx, '[data-group="you:pushed"]')).height >= 44);
  assert.equal(await fx.page.locator(`#cols .card[data-key="${WS}/${JOBS.pushed}"]`).count(), 0);
  await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  assert.equal(await fx.page.locator(`#cols .card[data-key="${WS}/${JOBS.pushed}"]`).isVisible(), true);

  await fx.page.setViewportSize({ width: 768, height: 1024 });
  await eventually(async () => {
    const [you, working] = await Promise.all([box(fx, '#col-you'), box(fx, '#col-working')]);
    return Math.abs(you.y - working.y) <= 1 && working.x >= you.x + you.width;
  }, true);
});

browserTest('phone (SF-119, SF-160, SF-421): at 390 px every top-bar button and select is inside the screen and at least 44 px high; the health popover opens inside the screen; Waiting\'s run queue opens with the stepper\'s buttons 44 x 44', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 800 });
  await fx.open('board');
  await fx.page.locator('#cols .card').first().waitFor();
  await fx.page.locator('#workspace-filter').waitFor();
  const controls = await fx.page.locator('.topbar button, .topbar select').evaluateAll((nodes) => nodes
    .filter((node) => (node as HTMLElement).offsetParent !== null)
    .map((node) => {
      const rect = node.getBoundingClientRect();
      return { text: (node as HTMLElement).id || (node as HTMLElement).innerText.trim(), x: rect.x, right: rect.x + rect.width, height: rect.height };
    }));
  assert.deepEqual(controls.map((control) => control.text).sort(), ['health-light', 'open-new-ticket', 'page-select', 'workspace-filter'], JSON.stringify(controls));
  const off = controls.filter((control) => control.x < 0 || control.right > 390 || control.height < 44);
  assert.deepEqual(off, []);
  await fx.page.locator('#health-light').click();
  await fx.page.locator('#health-panel').waitFor();
  const panel = await box(fx, '#health-panel');
  assert.ok(panel.x >= 0 && panel.x + panel.width <= 390, JSON.stringify(panel));
  await fx.page.keyboard.press('Escape');
  assert.equal(await fx.page.locator('#health-panel').isVisible(), false);
  const toggle = fx.page.locator('#queue-toggle');
  assert.ok((await box(fx, '#queue-toggle')).height >= 44);
  await toggle.click();
  await fx.page.locator('#qctl').waitFor();
  for (const id of ['#limDown', '#limUp']) {
    const stepper = await box(fx, id);
    assert.ok(stepper.width >= 44 && stepper.height >= 44, `${id}: ${JSON.stringify(stepper)}`);
  }
  assert.deepEqual(await sideScroll(fx, ['#cols', '#qctl']), []);
});

browserTest('phone (SF-421): at 360 px the page select lists the pages and the parts of Settings, each opens its page and keeps the focus but Workflows; Recurring findings, a line there that cannot be chosen, stays inside the screen with a long ticket, a long example and a long workspace name', async (fx) => {
  // The worklog on: its destination is offered.
  const configDir = process.env.SF_CONFIG_DIR!;
  const registry = await loadRegistry(configDir);
  await saveRegistry({ ...registry, worklog: { on: true } }, configDir);
  try {
    await fx.page.setViewportSize({ width: 360, height: 800 });
    await fx.open('board');
    await fx.page.locator('#cols .card').first().waitFor();
    const select = fx.page.locator('#page-select');
    // Worklog with its count of open days; the parts of Settings as a group at the end.
    await eventually(() => select.locator('option:not([disabled])').evaluateAll((options) => options.map((option) => [option.parentElement instanceof HTMLOptGroupElement ? option.parentElement.label : '', (option as HTMLOptionElement).value, option.textContent?.trim()])), [
      ['', 'board', 'Board'], ['', 'stats', 'Stats'], ['', 'digest', 'Digest'], ['', 'worklog', 'Worklog (0)'],
      ['Settings', 'settings/workspaces', 'Workspaces'], ['Settings', 'workflows', 'Workflows'], ['Settings', 'settings/skills', 'Skills'], ['Settings', 'settings/digest', 'Digest settings'], ['Settings', 'settings/worklog', 'Worklog settings'],
    ]);
    // Each choice opens its page under the bar and leaves the focus on the select, but for Workflows,
    // which takes it.
    for (const [value, page] of [
      ['stats', '#stats'], ['digest', '#digest'], ['worklog', '#worklog'], ['board', '#cols'], ['settings/skills', '#set-skills'], ['workflows', '#workflows'], ['settings/worklog', '#set-worklog'], ['settings/digest', '#set-digest'], ['settings/workspaces', '#set-workspaces'],
    ] as const) {
      await select.focus();
      await select.selectOption(value);
      await fx.page.locator(page).waitFor();
      assert.equal(new URL(fx.page.url()).hash, `#${value}`, value);
      assert.equal(await select.inputValue(), value);
      assert.equal(await fx.page.evaluate(() => document.activeElement?.id === 'page-select'), value !== 'workflows', value);
      assert.deepEqual(await sideScroll(fx, [page, '.topbar']), [], value);
      // Without a workspace to choose, the select has the row for itself.
      const alone = await fx.page.locator('#workspace-filter').isHidden();
      assert.equal(alone, !['board', 'stats', 'workflows'].includes(value), value);
      assert.equal((await box(fx, '#page-select')).width > 300, alone, value);
    }
    // The pages of Settings: inside the screen with nothing scrolling sideways, the head's action below
    // the title and its line, and every control in the window.
    const within = async (selector: string): Promise<void> => {
      const outside = await fx.page.locator(`${selector} :is(input:not([type="checkbox"]), select, textarea, button, a):visible`).evaluateAll((nodes) => nodes
        .map((node) => ({ name: node.id || node.textContent, box: node.getBoundingClientRect() })).filter(({ box: { left, right } }) => left < 0 || right > 360).map(({ name }) => name));
      assert.deepEqual(outside, [], selector);
    };
    await fx.page.locator('#workspace-list .set-ws-item').first().waitFor();
    // The kinds as the factory saves them, with words that have no place to break, and a second workspace
    // with a long name and no kinds.
    const longTicket = `SF-${'1234567890'.repeat(8)}`;
    const bare = `workspace-${'long-'.repeat(8)}name`;
    const sentence = `Check ${'averylongwordofonesentence'.repeat(3)} before it is used.`;
    await saveRegistry({ ...registry, worklog: { on: true }, workspaces: { ...registry.workspaces, [bare]: registry.workspaces[WS]! } }, configDir);
    await mkdir(join(fx.state, 'findings'), { recursive: true });
    await writeKinds(fx.state, WS, {
      date: '2026-12-29', list_sha256: '0'.repeat(64), findings: 12, tickets: 4,
      kinds: [{
        id: kindId(sentence), sentence, check: 'code', findings: 3, tickets: 2, places: [],
        examples: [{ ticket: longTicket, problem: `src/${'a-long-folder/'.repeat(8)}file.ts:12 ${'x'.repeat(400)}` }, { ticket: 'SF-2', problem: 'A short one.' }],
      }],
    });
    for (const [part, action, scrollers] of [
      ['digest', '#settings-open-digest', ['#digest-form', '#digest-follows']], ['worklog', '#settings-open-worklog', ['#worklog-form']],
      ['skills', '#skills-refresh', ['#set-skills-body']], ['workspaces', '#workspace-add-open', ['#workspace-list']],
    ] as const) {
      await select.selectOption(`settings/${part}`);
      await fx.page.locator(`#set-${part}`).waitFor();
      const settings = await box(fx, '#settings .set-wrap');
      assert.ok(settings.x >= 0 && settings.x + settings.width <= 360, JSON.stringify(settings));
      assert.deepEqual(await sideScroll(fx, ['#settings', '#settings-scroll', '#settings .set-wrap', `#set-${part}`, `#set-${part} .set-sec`, ...scrollers]), [], part);
      const [name, button] = [await box(fx, `#set-${part} .set-name`), await box(fx, action)];
      assert.ok(button.y >= name.y + name.height, `${part}: ${JSON.stringify([name, button])}`);
      await within(`#set-${part}`);
      if (part === 'digest') {
        // What it follows has no column headings here: each switch shows its name beside it.
        assert.deepEqual(await fx.page.locator('#digest-follows .set-follow-row').first().locator('.set-follow-switch').evaluateAll((labels) =>
          labels.map((label) => [label.textContent, (label.querySelector('.set-follow-word') as HTMLElement).getBoundingClientRect().width > 0])), [['Its main branch', true], ['My daily', true]]);
      }
    }
    await fx.page.locator('#workspace-add-open').click();
    await fx.page.locator('#workspace-form').waitFor();
    assert.deepEqual(await sideScroll(fx, ['#settings', '#settings-scroll', '#workspace-form']), []);
    await within('#workspace-form');
    await fx.page.locator('#settings .set-ws-item button', { hasText: 'Edit' }).first().click();
    await fx.page.locator('#settings form.ws-edit').waitFor();
    assert.deepEqual(await sideScroll(fx, ['#settings', '#settings-scroll', '#settings form.ws-edit']), []);
    await within('#settings form.ws-edit');
    assert.equal(await select.inputValue(), 'settings/workspaces');
    // A changed form asks at a choice of the select, inside the screen; Keep editing leaves the choice.
    await fx.page.locator('#settings form.ws-edit').getByLabel('Description', { exact: true }).fill('Other');
    await select.selectOption('settings/digest');
    const question = await box(fx, '#nt-discard');
    assert.ok(question.x >= 0 && question.x + question.width <= 360, JSON.stringify(question));
    await fx.page.locator('#nt-keep').click();
    assert.deepEqual([await select.inputValue(), await fx.page.evaluate(() => document.activeElement?.id)], ['settings/workspaces', 'page-select']);
    await select.selectOption('stats');
    await fx.page.locator('#nt-discard-ok').click();

    // Stats counts the one kind; its link opens the page, which the select has only as its line.
    await eventually(() => fx.page.locator('.st-findings-count').allInnerTexts(), ['1 kind that the reviews keep finding']);
    assert.deepEqual(await sideScroll(fx, ['#stats', '.st-findings']), []);
    assert.ok((await box(fx, '.st-findings a')).height >= 44);
    await fx.page.locator('.st-findings a').click();
    await fx.page.locator('#checks .ck-examples li').first().waitFor();
    assert.deepEqual([await select.inputValue(), await select.locator('option:checked').evaluate((option) => [option.textContent, (option as HTMLOptionElement).disabled])], ['', ['Stats › Recurring findings', true]]);
    assert.deepEqual(await fx.page.locator('.ck-examples b').allInnerTexts(), [longTicket, 'SF-2']);
    assert.equal(await fx.page.locator('.ck-none').innerText(), `Nothing recurring yet in ${bare}. It takes 10 fixed findings in 30 days.`);
    await fx.page.locator('.ck-help summary').click();
    await fx.page.locator('.ck-help code').waitFor();
    assert.deepEqual(await sideScroll(fx, ['#checks', '#checks-scroll', '.ck-wrap', '.ck-head', '#checks-body', '.ck-sec', '.ck-kind', '.ck-kind h4', '.ck-examples', '.ck-examples li', '.ck-none', '.ck-help']), []);
    await within('#checks');
    const [title, refresh] = [await box(fx, '#checks .ck-name'), await box(fx, '#checks-refresh')];
    assert.ok(refresh.y >= title.y + title.height, JSON.stringify([title, refresh]));
  } finally {
    await saveRegistry(registry, configDir);
  }
});

// Own workflows with a long name, a long description and a broken file: at 1280 px the actions stand on
// the right of what a row says, on a phone under it, and nothing scrolls sideways. A download is the file.
browserTest('Workflows: at 1280, 390 and 360 px the rows fit, stacked on a phone; Export downloads the file; More holds Export; New ticket opens with the row\'s workflow, and Back returns to the list; the workspace of the default leads to its settings, which have its name', async (fx) => {
  const folder = join(process.env.SF_CONFIG_DIR!, 'workflows', WS);
  const long = `read-${'the-very-long-guide-'.repeat(2)}twice`;
  const own = `# Mine\r\nschema_version: 1\r\nid: ${long}\r\ndescription: ${'Reads what the workspace says about itself. '.repeat(3).trim()}\r\nflow:\r\n  id: read\r\n  kind: sequential\r\n  children:\r\n    - {id: like_it, action: run, shell: "./ask.sh"}`;
  await mkdir(folder, { recursive: true });
  try {
    await writeFile(join(folder, `${long}.yaml`), own);
    await writeFile(join(folder, 'broken.yaml'), 'flow: [');
    for (const [width, height] of [[1280, 900], [390, 844], [360, 800]] as const) {
      await fx.page.setViewportSize({ width, height });
      await fx.page.goto('about:blank');
      await fx.open('workflows');
      await eventually(() => fx.page.locator('#workflows .wfl-row').count(), 3);
      assert.deepEqual(await sideScroll(fx, ['#workflows', '#workflows .form2', '#workflows .wfl-sec', '#workflows .wfl-row']), [], `${width} px`);
      const [about, actions] = [await box(fx, '#workflows .wfl-row:has(.wfl-acts) .wfl-about'), await box(fx, '#workflows .wfl-acts')];
      assert.equal(actions.y >= about.y + about.height, width < 768, `${width} px: ${JSON.stringify([about, actions])}`);
      assert.ok(actions.x + actions.width <= width);
    }
    const row = fx.page.locator('#workflows .wfl-row', { has: fx.page.locator(`[data-wfl="export ${WS} ${long}"]`) });
    // More opens under its button, inside the window, with entries of a finger's height.
    await row.getByRole('button', { name: /^More for / }).click();
    const entries = await row.getByRole('menuitem').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()).map(({ left, right, height }) => [left >= 0 && right <= 360, height >= 44]));
    assert.deepEqual(entries, Array(3).fill([true, true]));
    assert.deepEqual(await sideScroll(fx, ['#workflows', '#workflows .form2', '#workflows .wfl-bar']), []);
    const [download] = await Promise.all([fx.page.waitForEvent('download'), row.getByRole('menuitem', { name: /^Export / }).click()]);
    assert.equal(download.suggestedFilename(), `${long}.yaml`);
    assert.equal(await readFile(await download.path(), 'utf8'), own);
    assert.equal(new URL(fx.page.url()).hash, '#workflows');
    await row.getByRole('button', { name: /^New ticket with / }).click();
    await eventually(() => fx.page.locator('#ticket-workflows input:checked').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value)), [long]);
    await fx.page.goBack();
    await fx.page.locator('#workflows .wfl-row').first().waitFor();
    await fx.page.getByRole('link', { name: `Classic in ${WS}`, exact: true }).click();
    await eventually(() => fx.page.locator('#workflow .jhead .title').innerText(), `Classic in ${WS}`);
    assert.equal(await fx.page.locator('#page-select option:checked').innerText(), `Workflows › Classic in ${WS}`);
    assert.equal(new URL(fx.page.url()).hash, `#workflow?ws=${WS}`);
    await fx.page.locator('#workflow .crumbs .back').click();
    await fx.page.locator('#workflows .wfl-row').first().waitFor();
    assert.equal(new URL(fx.page.url()).hash, '#workflows');
    // The browser can report a link that becomes a download as a request that it ended itself.
    assert.deepEqual(fx.problems.filter((problem) => !(problem.includes('/api/workflow-export?') && problem.endsWith('net::ERR_ABORTED'))), []);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

// The board with a long question of the coordinator and of a job, a card in each group, one card for two
// stops and every group open, then with a search (Earlier landings and From the archive under Landed
// today): nothing scrolls sideways at 1280 px and on a phone; at 1280 px the four columns stand in one row,
// Needs you as the widest.
for (const [width, height] of [[1280, 900], [390, 844], [360, 800]] as const) {
  browserTest(`layout (SF-421): at ${width} px the board does not scroll sideways, with long questions, a shared card and a card in every group, each group open, and with a search`, async (fx) => {
    await fx.page.setViewportSize({ width, height });
    const ready = (await fx.jobs.read(WS, JOBS.ready))!;
    await fx.jobs.write({
      ...ready, ticket: 'SF-H1', branch: 'SF-H1-work', state: 'handed_over', prepared_commit: 'a'.repeat(40), worktree: null,
      handover: { branch: 'SF-H1-work', saved: 'a'.repeat(40), base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-01T10:40:00.000Z', checked_at: null, step: null },
    });
    await fx.jobs.write({ ...ready, ticket: 'SF-P1', branch: 'SF-P1-work', state: 'paused', prepared_commit: null, paused: { from: 'working', step: 'turn', at: ready.updated_at } });
    await fx.jobs.write({ ...ready, ticket: 'SF-F1', branch: 'SF-F1-work', state: 'failed', prepared_commit: null, error: { code: 'internal_error', message: 'The run ended.' } });
    await fx.jobs.write({ ...ready, ticket: 'SF-C1', branch: 'SF-C1-work', state: 'completed', prepared_commit: null });
    const stop = { ...ready, state: 'needs_human' as const, prepared_commit: null };
    // The longest keys that a ticket can have, with no place to break: on a card of its own and in a shared row.
    const [asking, stopped] = [`SFQ${'1'.repeat(61)}`, `SFB${'2'.repeat(61)}`] as const;
    await fx.jobs.write({ ...stop, ticket: asking, branch: 'SF-Q1-work', error: { code: 'workflow_question', message: `The step ask asks: Does the page ${'https://example.invalid/part-of-the-path/'.repeat(6)} stay?` } });
    for (const ticket of ['SF-B1', stopped]) {
      fx.setup.tasks.set(ticket, { ...fx.setup.tasks.get(JOBS.ready)!, title: `Say what the ${'reader of a long title '.repeat(6)}finds` });
      await fx.jobs.write({ ...stop, ticket, branch: `${ticket}-work`, error: { code: 'tests_unavailable', message: 'The workspace names no test command.' } });
    }
    await askQuestion(fx.state, `Which address does the import read?\nhttps://example.invalid/${'a-very-long-part-of-the-path-'.repeat(8)} or ${'x'.repeat(200)}?`);
    await setLink(fx.state, 'https://claude.ai/chat/fixture');
    await fx.open('board');
    await fx.page.locator('#cols .card').first().waitFor();
    await fx.page.locator('#list-you .card[data-question] .asked').waitFor();
    await fx.page.locator(`#list-you .grp-answer .card[data-key="${WS}/${asking}"] .say`).waitFor();
    assert.equal(await fx.page.locator('#list-you .card.shared .member').count(), 2);
    await fx.page.locator(`#list-you .card.shared .member[data-key="${WS}/${stopped}"] .key`).waitFor();
    const columns = ['#cols', '#cols .cols', '#cols .col', '#cols .colbody', '#list-you .card', '#list-you .asked', '#list-you .actline', '#list-you .member', '#list-you .memberline', '#list-working .card', '.topbar'];
    // What a card holds ends inside the card: a cut line or a button beyond its edge is not a sideways scroll.
    const outside = (): Promise<string[]> => fx.page.locator('#list-you .card').evaluateAll((cards) => cards.flatMap((card) => {
      const edge = card.getBoundingClientRect();
      return [...card.querySelectorAll('.say, .asked, .facts, .name, .key, .btn')].filter((node) => {
        const { left, right } = node.getBoundingClientRect();
        return left < edge.left - 1 || right > edge.right + 1;
      }).map((node) => `${card.getAttribute('data-open') ?? ''} ${node.className}: ${node.textContent}`);
    }));
    if (width >= 1100) {
      const tops = await fx.page.locator('#cols .col').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));
      assert.equal(new Set(tops).size, 1, JSON.stringify(tops));
      const widths = await fx.page.locator('#cols .col').evaluateAll((nodes) => nodes.map((node) => [node.id, node.getBoundingClientRect().width] as const));
      const you = widths.find(([id]) => id === 'col-you')![1];
      assert.ok(widths.every(([id, other]) => id === 'col-you' || other < you), JSON.stringify(widths));
      await fx.page.locator('#open-settings').click();
      await fx.page.locator('#settings-menu').waitFor();
      assert.deepEqual(await sideScroll(fx, [...columns, '#settings-menu']), [], 'the menu Settings open');
      await fx.page.keyboard.press('Escape');
    }
    for (const group of ['waiting:unqueued', 'waiting:drafts', 'working:paused', 'you:stopped', 'you:completed', 'you:pushed']) {
      await fx.page.locator(`[data-group="${group}"]`).click();
    }
    // SF-T2 expanded: what it waits for in full and its buttons.
    await fx.page.locator(`#cols .card[data-key="${WS}/${PLANNED.second}"] .title`).click();
    await fx.page.locator('#queue-toggle').click();
    await fx.page.locator('#qctl').waitFor();
    assert.deepEqual(await sideScroll(fx, columns), [], 'the board');
    assert.deepEqual(await outside(), [], 'the cards of Needs you');
    if (width < 1100) {
      // A row of the shared card is as easy to touch as a button.
      const rows = await fx.page.locator('#list-you .member').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
      assert.ok(rows.every((height) => height >= 44), JSON.stringify(rows));
    }
    await fx.page.locator('#board-search').fill('the');
    await fx.page.locator('#list-landed [data-group="landed:archive"]').waitFor();
    assert.deepEqual(await sideScroll(fx, [...columns, '#list-landed']), [], 'the board with a search');
  });
}

// The daily worklog on while run goes on, so the top bar has all its entries.
async function withWorklog(run: () => Promise<void>): Promise<void> {
  const configDir = process.env.SF_CONFIG_DIR!;
  const registry = await loadRegistry(configDir);
  await saveRegistry({ ...registry, worklog: { on: true } }, configDir);
  try {
    await run();
  } finally {
    await saveRegistry(registry, configDir);
  }
}

browserTest('top bar: at 1280, 1100, 1099, 768, 767 and 360 px it fits every kind of page, nothing scrolls sideways; one row from 1100 px, each page begins at its lower edge; at 360 px a job\'s three tabs stay in one row', (fx) => withWorklog(async () => {
  for (const width of [1280, 1100, 1099, 768, 767, 360]) {
    await fx.page.setViewportSize({ width, height: 800 });
    // The browser goes to the element that the address names, which is the Board: under the bar.
    await fx.page.goto('about:blank');
    await fx.open('board');
    for (const [address, page] of [
      ['board', '#board'], ['stats', '#stats'], ['digest', '#digest'], ['worklog', '#worklog'], ['workflows', '#workflows'], ['workflow', '#workflow'],
      ['settings/workspaces', '#settings'], ['settings/skills', '#settings'], ['settings/checks', '#checks'], ['settings/digest', '#settings'], ['settings/worklog', '#settings'], ['new-ticket', '#new-ticket'],
      [`${WS}/${JOBS.ready}`, '#job'], [`${WS}/${JOBS.ready}/changes`, '#job'], [`${WS}/${JOBS.ready}/mr`, '#job'], [`${WS}/${PLANNED.unqueued}/ticket`, '#ticket'],
    ] as const) {
      await fx.open(address);
      await fx.page.locator(page).waitFor();
      await eventually(() => fx.page.locator('#open-worklog').evaluate((node) => (node as HTMLElement).hidden), false);
      const at = `#${address} at ${width} px`;
      assert.deepEqual(await sideScroll(fx, ['.topbar', page]), [], at);
      const bar = await box(fx, '.topbar');
      const edge = await fx.page.locator(page).evaluate((node) => node.getBoundingClientRect().top);
      assert.deepEqual([bar.x, bar.y, bar.width, Math.round(edge - bar.height), bar.height <= 49], [0, 0, width, 0, width >= 1100], `${at}: the bar ${bar.height} px high, the page from ${edge}`);
      if (page === '#job') {
        await jobTabsFit(fx, width);
      }
    }
  }
  assert.deepEqual(fx.problems, []);
}));

browserTest('top bar: at 360 px it scrolls away with the Board and stays in sight above a job; at 1280 px it stays above the Board; a short message covers no entry', async (fx) => {
  await fx.page.setViewportSize({ width: 360, height: 640 });
  await fx.open('board');
  await fx.page.locator('#cols .card').first().waitFor();
  const barTop = async (): Promise<number> => (await box(fx, '.topbar')).y;
  await fx.page.evaluate(() => window.scrollTo(0, 400));
  await eventually(async () => await barTop() < -100, true);
  // A job: the bar above it stays while the job scrolls, wherever the window stood.
  await fx.page.locator(`#cols .card[data-key="${WS}/${JOBS.ready}"] .title`).click();
  await fx.page.locator('#job').waitFor();
  await eventually(barTop, 0);
  const headTop = (await box(fx, '#jhead')).y;
  await fx.page.locator('#job-scroll').evaluate((node) => node.scrollTo(0, 500));
  await eventually(() => fx.page.locator('#job-scroll').evaluate((node) => node.scrollTop > 0), true);
  assert.deepEqual([await barTop(), (await box(fx, '#jhead')).y], [0, headTop]);

  await fx.page.setViewportSize({ width: 1280, height: 400 });
  await fx.open('board');
  await fx.page.locator('#cols .card').first().waitFor();
  await fx.page.evaluate(() => window.scrollTo(0, 1000));
  assert.ok(await fx.page.evaluate(() => window.scrollY) > 0);
  assert.equal(await barTop(), 0);
  await fx.page.locator('#queue-toggle').click();
  for (const [width, step] of [[1280, 'One job fewer'], [360, 'One job more']] as const) {
    await fx.page.setViewportSize({ width, height: 800 });
    await fx.page.getByRole('button', { name: step }).click();
    await fx.page.locator('#toast').waitFor();
    const [bar, toast] = [await box(fx, '.topbar'), await box(fx, '#toast')];
    assert.equal(Math.round(toast.y - bar.height), 12, `at ${width} px: ${JSON.stringify([bar, toast])}`);
    await fx.page.locator('#toast-close').click();
    await fx.page.locator('#toast').waitFor({ state: 'hidden' });
  }
});

browserTest('top bar (SF-160): one 48 px row with the tabs from 1100 px, all five with the counts of Board and Worklog; below, a second row with the page and workspace selects half the width each and a third with the search; at 420 px nothing scrolls sideways and below it the name keeps its icon only', (fx) => withWorklog(async () => {
  await fx.page.setViewportSize({ width: 1100, height: 800 });
  await fx.open('board');
  await fx.page.locator('#cols .card').first().waitFor();
  await fx.page.locator('#workspace-filter').waitFor();
  await fx.page.locator('#open-worklog').waitFor();
  assert.deepEqual(await fx.page.locator('.topbar .tab:visible').evaluateAll((nodes) => nodes.map((node) => node.textContent!.replace(/\s+/g, ' ').trim())), ['Board 3', 'Stats', 'Digest', 'Worklog (0)', 'Settings ▾']);
  const bar = await box(fx, '.topbar');
  assert.ok(bar.height <= 49, `top bar ${bar.height} px high`);
  const beside = await Promise.all([box(fx, '#board-search'), box(fx, '#workspace-filter')]);
  assert.ok(beside[0].width >= 60 && beside[0].x + beside[0].width <= beside[1].x && beside[0].y + beside[0].height <= bar.y + bar.height, JSON.stringify(beside));
  // A long workspace name and the pill's longest words keep the one row: they shrink.
  await fx.page.evaluate(() => {
    const option = document.createElement('option');
    option.textContent = 'a-workspace-with-a-very-long-name-that-goes-on-and-on-and-on';
    document.getElementById('workspace-filter')!.append(option);
    document.getElementById('health-words')!.textContent = 'sf serve does not answer';
  });
  assert.ok((await box(fx, '.topbar')).height <= 49, `top bar ${(await box(fx, '.topbar')).height} px high with long names`);
  assert.deepEqual(await sideScroll(fx, ['.topbar']), []);
  assert.deepEqual([await fx.page.locator('.topbar .tabs').isVisible(), await fx.page.locator('#page-select').isVisible()], [true, false]);
  await fx.page.setViewportSize({ width: 1099, height: 800 });
  await eventually(() => fx.page.locator('#page-select').isVisible(), true);
  assert.equal(await fx.page.locator('.topbar .tabs').isVisible(), false);
  const [pages, filter, search] = await Promise.all([box(fx, '#page-select'), box(fx, '#workspace-filter'), box(fx, '#board-search')]);
  assert.ok(Math.abs(pages.y - filter.y) <= 1 && Math.abs(pages.width - filter.width) <= 1 && pages.y > bar.y + 30, JSON.stringify([pages, filter]));
  assert.ok(search.y >= pages.y + pages.height && search.width >= pages.width + filter.width, JSON.stringify([pages, filter, search]));
  await fx.page.setViewportSize({ width: 420, height: 800 });
  await eventually(() => sideScroll(fx, ['.topbar']), []);
  assert.equal(await fx.page.locator('.topbar .bname').isVisible(), true);
  await fx.page.locator('#health-light').click();
  await fx.page.locator('#health-panel').waitFor();
  assert.deepEqual(await sideScroll(fx, ['.topbar', '#health-panel']), []);
  await fx.page.setViewportSize({ width: 400, height: 800 });
  await eventually(() => fx.page.locator('.topbar .bname').isVisible(), false);
  assert.equal(await fx.page.locator('.topbar .brand img').isVisible(), true);
}));

browserTest('top bar: on a touchscreen of 1100 px and more it stays one row of at most 49 px, with targets at least 44 px high inside it and the page at its lower edge', (fx) => withWorklog(async () => {
  // A touchscreen is a matter of the whole context, so the page opens in one of its own.
  const context = await fx.page.context().browser()!.newContext({ viewport: { width: 1100, height: 800 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    const touch: Fixture = { ...fx, page };
    for (const width of [1100, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${fx.url}#board`);
      await page.locator('#cols .card').first().waitFor();
      await page.locator('#open-worklog').waitFor();
      assert.equal(await page.evaluate(() => window.matchMedia('(hover: none)').matches), true);
      const targets = page.locator('.topbar .tab:visible, #health-light, #board-search, #workspace-filter, #open-new-ticket');
      const fits = async (what: string): Promise<void> => {
        const bar = await box(touch, '.topbar');
        const boxes = await targets.evaluateAll((nodes) => nodes.map((node) => {
          const { top, bottom, height } = node.getBoundingClientRect();
          return { id: node.id, top, bottom, height };
        }));
        assert.equal(boxes.length, 9, JSON.stringify(boxes));
        assert.ok(bar.height <= 49 && boxes.every(({ top, bottom, height }) => height >= 44 && top >= bar.y && bottom <= bar.y + bar.height), `${what} at ${width} px: ${JSON.stringify([bar, boxes])}`);
        assert.deepEqual(await sideScroll(touch, ['.topbar']), [], `${what} at ${width} px`);
      };
      await fits('the Board');
      await page.evaluate(() => {
        const option = document.createElement('option');
        option.textContent = 'a-workspace-with-a-very-long-name-that-goes-on-and-on-and-on';
        document.getElementById('workspace-filter')!.append(option);
        document.getElementById('health-words')!.textContent = 'sf serve does not answer';
      });
      await fits('long names');
      await page.locator('#open-stats').tap();
      await page.locator('#stats').waitFor();
      const [bar, stats] = [await box(touch, '.topbar'), await box(touch, '#stats')];
      assert.deepEqual([bar.height <= 49, Math.round(stats.y - bar.height)], [true, 0], JSON.stringify([bar, stats]));
    }
  } finally {
    await context.close();
  }
}));

browserTest('phone (SF-119, SF-432): at 390 px the card of a stop has its field over the full width with Send under it, primary first, each button at least 44 x 44; an open confirmation\'s buttons too; a disabled button keeps its reason as its title, no reasons line', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  // The simplification: Skip and Send in the card (Abort… is Job ▾'s).
  await fx.open(`${WS}/${JOBS.simplify}`);
  await eventually(() => fx.page.locator('#stopblock #msg').isEnabled(), true);
  const [msg, words] = await Promise.all([box(fx, '#msg'), box(fx, '#stopblock .stop-words')]);
  assert.ok(Math.abs(msg.width - words.width) <= 1, `${msg.width} and ${words.width}`);
  const acts = await fx.page.locator('#stopblock .stop-choice .btn').evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { text: (node as HTMLElement).innerText.trim(), primary: node.classList.contains('primary'), top: rect.top, width: rect.width, height: rect.height };
  }));
  assert.deepEqual(acts.map(({ text, primary }) => [text, primary]), [['Skip', true], ['Send', false]]);
  assert.deepEqual(acts.filter((act) => act.height < 44 || act.width < 44), []);
  assert.ok(acts[1]!.top >= msg.y + msg.height, JSON.stringify([msg, acts]));
  // The folded message is a target for a thumb too, and opens without a scroll sideways.
  const message = fx.page.locator('#stop-message > summary');
  assert.ok((await message.boundingBox())!.height >= 44);
  await message.click();
  assert.deepEqual(await sideScroll(fx, ['#stopblock', '#stopblock .stop-words', '#stop-message', '#job-scroll']), []);

  const skip = fx.page.locator('#stopblock').getByRole('button', { name: 'Skip' });
  await skip.click();
  await fx.page.locator('#confirm').waitFor();
  for (const id of ['#confirm-ok', '#confirm-cancel']) {
    const button = await box(fx, id);
    assert.ok(button.height >= 44, `${id}: ${JSON.stringify(button)}`);
  }
  await eventually(() => skip.isDisabled(), true);
  assert.equal(await skip.getAttribute('title'), 'a confirmation is open: confirm or cancel it first.');
  assert.deepEqual([await fx.page.locator('#acts-why').count(), await fx.page.locator('#composer .why').count()], [0, 0]);
});

browserTest('phone (SF-119): at 390 px a Stream row\'s time and actor are above its text; at 1400 px beside it', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await fx.open(`${WS}/${JOBS.working}`);
  // The Bash row continues the Implementer's turn (its actor is .who.cont, hidden on a phone, rule
  // 14); the turn's first row, the text, shows the actor beside the time.
  // The tool calls are Show everything's.
  await fx.page.locator('#rounds-bar [data-everything]').click();
  const tool = fx.page.locator('#stream li.e-tool').filter({ hasText: 'npm test' }).first();
  const text = fx.page.locator('#stream li.e-text').filter({ hasText: 'Reading the Task file first.' }).first();
  await tool.waitFor();
  const boxOf = async (row: typeof tool, part: string) => {
    const found = await row.locator(part).boundingBox();
    assert.ok(found !== null, `${part} has a box`);
    return found;
  };
  const [ts, body] = await Promise.all([boxOf(tool, '.ts'), boxOf(tool, '.body')]);
  assert.ok(ts.y + ts.height <= body.y + 0.5, JSON.stringify({ ts, body }));
  assert.ok(Math.abs(ts.x - body.x) <= 1, JSON.stringify({ ts, body }));
  assert.deepEqual([await tool.locator('.who').getAttribute('class'), await tool.locator('.who').isVisible()], ['who cont', false]);
  const [textTs, textWho, textBody] = await Promise.all([boxOf(text, '.ts'), boxOf(text, '.who'), boxOf(text, '.body')]);
  assert.ok(Math.abs(textTs.y - textWho.y) <= 1, JSON.stringify({ textTs, textWho }));
  assert.ok(textTs.y + textTs.height <= textBody.y + 0.5, JSON.stringify({ textTs, textBody }));

  await fx.page.setViewportSize({ width: 1400, height: 900 });
  await eventually(async () => {
    const [wideTs, wideBody] = await Promise.all([boxOf(tool, '.ts'), boxOf(tool, '.body')]);
    return Math.abs(wideTs.y - wideBody.y) <= 1 && wideBody.x > wideTs.x + wideTs.width;
  }, true);
});

browserTest('phone (SF-119, SF-432): Changes is unified below 768 px with no layout switch; at 390 px a file\'s click or Enter shows its diff with the tree and the filter still shown, / focuses the filter, a folder opens and closes; side by side comes back at 768 px', async (fx) => {
  await fx.open(`${WS}/${JOBS.ready}/changes`);
  await eventually(() => fx.page.locator('#tlist .trow').count(), 3);
  await eventually(() => fx.page.locator('#dbody .dfile').getAttribute('class'), 'dfile');
  assert.equal(await fx.page.locator('#dtool [data-mode]').count(), 2);
  assert.equal(await fx.page.locator('#cxtree').count(), 0);

  await fx.page.setViewportSize({ width: 390, height: 844 });
  await eventually(() => fx.page.locator('#dbody .dfile').getAttribute('class'), 'dfile uni');
  assert.equal(await fx.page.locator('#dtool [data-mode]').count(), 0);
  assert.equal(await fx.page.evaluate(() => localStorage.getItem('sf-diff-mode')), null);
  assert.equal(await fx.page.locator('#cxtree').count(), 0);
  const shown = async (): Promise<boolean[]> => Promise.all(['#cxq', '#tlist', '#dbody .dfile'].map((selector) => fx.page.locator(selector).isVisible()));
  // A click on a file: its diff, the tree and the filter still shown.
  await fx.page.locator('#tlist .trow').filter({ hasText: 'a.ts' }).click();
  await eventually(() => fx.page.locator('#dtool .dpath').innerText(), 'src/a.ts');
  await eventually(shown, [true, true, true]);
  assert.equal(await fx.page.locator('#toast').isHidden(), true);
  // / focuses the filter; Arrow Down from it goes to the tree, on the file shown; Enter on it shows
  // its diff and focuses it, the tree and the filter still shown.
  await fx.page.locator('#dbody').focus();
  await fx.page.keyboard.press('/');
  assert.equal(await fx.page.evaluate(() => document.activeElement?.id ?? ''), 'cxq');
  await fx.page.keyboard.press('ArrowDown');
  assert.equal(await fx.page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.trow ?? ''), 'f:src/a.ts');
  await fx.page.keyboard.press('Enter');
  await eventually(() => fx.page.evaluate(() => document.activeElement?.id ?? ''), 'dbody');
  assert.equal(await fx.page.locator('#dtool .dpath').innerText(), 'src/a.ts');
  await eventually(shown, [true, true, true]);
  // A folder under the cursor closes on a click and opens again.
  const folder = fx.page.locator('#tlist .trow[data-trow^="d:"]').first();
  if (await folder.count() > 0) {
    await folder.click();
    await folder.click();
    await eventually(() => folder.getAttribute('aria-expanded'), 'false');
    await folder.click();
    await eventually(() => folder.getAttribute('aria-expanded'), 'true');
  }
  assert.deepEqual(await sideScroll(fx, ['#scrChanges', '#scrChanges .tree', '#tlist', '#dtool', '#dbody']), []);

  await fx.page.setViewportSize({ width: 768, height: 1024 });
  await eventually(() => fx.page.locator('#dbody .dfile').getAttribute('class'), 'dfile');
  assert.equal(await fx.page.locator('#dtool [data-mode]').count(), 2);
});

browserTest('phone (SF-432): at 390 px a click on the job header\'s workspace chip or its title shows no toast, their titles stay', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await fx.open(`${WS}/${JOBS.working}`);
  // On the Stream the facts are a part of the record on a phone.
  const chip = fx.page.locator('#jhead-record .t2 .wschip');
  await chip.click();
  await fx.page.locator('#jhead .t1 .title').click();
  assert.equal(await chip.getAttribute('title'), 'Workspace app');
  assert.equal(await fx.page.locator('#toast').isHidden(), true);
  assert.equal(await fx.page.locator('#job').isVisible(), true);
});

for (const width of [360, 767] as const) {
  browserTest(`phone: at ${width} px the first row and the tabs of a job stay in sight on the Stream while the steps and the facts scroll away; Changes and Merge request keep the whole head; every control is in reach`, async (fx) => {
    const height = 740;
    for (let index = 0; index < 60; index += 1) {
      await fx.jobs.appendEvent(WS, JOBS.ready, {
        ts: `2026-11-01T11:${String(index).padStart(2, '0')}:00.000Z`, iteration: 1, message: { type: 'assistant', message: { content: [{ type: 'text', text: `The work goes on, part ${index + 1}.` }] } },
      });
    }
    await fx.page.setViewportSize({ width, height });
    await fx.open(`${WS}/${JOBS.ready}`);
    await fx.page.locator('#streamwrap[data-stream-opened]').waitFor();
    const inSight = (selector: string): Promise<boolean> => fx.page.locator(selector).evaluate((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      const scroll = document.getElementById('job-scroll')!;
      const frame = scroll.contains(node) ? scroll.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      return bottom > frame.top + 1 && top < frame.bottom - 1;
    });
    const FIRST = ['#jhead .crumbs', '#jhead .t1', '#jhead .sentence', '#jhead .tools', '#jhead .switch'];
    const all = async (selectors: readonly string[]): Promise<boolean[]> => Promise.all(selectors.map(inSight));
    // A ready job opens at the top of its record, which the steps and the facts begin.
    await eventually(async () => [await all(FIRST), await all(['#jhead-record .strip', '#jhead-record .t2'])], [FIRST.map(() => true), [true, true]]);
    await jobTabsFit(fx, width);
    await fx.page.locator('#job-scroll').evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await eventually(() => all(['#jhead-record .strip', '#jhead-record .t2']), [false, false]);
    assert.deepEqual(await all(FIRST), FIRST.map(() => true));
    // Job ▾ opens from the fixed head, and the row at the lower edge takes a click.
    await fx.page.locator('#jhead [data-jobmenu]').click();
    await fx.page.locator('#jhead .job-menu').waitFor();
    await fx.page.keyboard.press('Escape');
    const row = await box(fx, '#composer');
    assert.ok(row.y > height / 4 && row.y + row.height <= height + 1, JSON.stringify(row));
    for (const screen of ['changes', 'mr'] as const) {
      await fx.page.locator(`#jhead [data-goto="${screen}"]`).click();
      await fx.page.locator('#jhead .strip').waitFor();
      assert.deepEqual([await all([...FIRST, '#jhead .strip', '#jhead .t2']), await fx.page.locator('#jhead-record').isVisible()], [[...FIRST, '', ''].map(() => true), false], screen);
      await jobTabsFit(fx, width);
      const scroller = screen === 'mr' ? '#scrMr' : '#scrChanges';
      const [head, body] = [await box(fx, '#jhead'), await box(fx, scroller)];
      assert.ok(body.y >= head.y + head.height - 1 && body.y + body.height <= height + 1, `${screen}: ${JSON.stringify([head, body])}`);
    }
    // Back on the Stream the place is the one that was left.
    await fx.page.locator('#jhead [data-goto="stream"]').click();
    await eventually(() => all(['#jhead-record .strip', '#stream li.e:last-child']), [false, true]);
    assert.deepEqual(fx.problems, []);
  });
}

browserTest('phone (SF-119): the viewport meta lets the page use the whole screen', async (fx) => {
  await fx.open('');
  assert.equal(await fx.page.locator('meta[name="viewport"]').getAttribute('content'), 'width=device-width, initial-scale=1, viewport-fit=cover');
});

for (const width of [360, 390] as const) {
  browserTest(`phone (SF-119): at ${width} px the hand-over panel and the handed-over job's Merge request screen fit the screen with 44 px buttons, its hand-over actions kept`, async (fx) => {
    // The handed-over job as SF-107's test in job-page.test.ts creates it.
    const ticket = 'SF-H1';
    const ready = (await fx.jobs.read(WS, JOBS.ready))!;
    const commit = 'a'.repeat(40);
    await fx.jobs.write({
      ...ready, ticket, branch: `${ticket}-work`, state: 'handed_over', prepared_commit: commit, worktree: null, session_id: `session-${ticket}`,
      handover: {
        branch: `${ticket}-work`, saved: commit, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null,
        at: '2026-11-01T10:40:00.000Z', checked_at: null, step: null,
      },
    });
    await fx.jobs.writeMrText(WS, ticket, `${MR_TEXT}\n`);
    fx.actions.mrHost = { host: 'github', reason: null } as typeof fx.actions.mrHost;
    await fx.page.setViewportSize({ width, height: 800 });
    await fx.open(`${WS}/${ticket}`);
    await fx.page.locator('#handover-panel .ho-next').waitFor();
    const low = (selector: string) => fx.page.locator(selector).evaluateAll((nodes) => nodes
      .filter((node) => (node as HTMLElement).offsetParent !== null)
      .map((node) => ({ text: (node as HTMLElement).innerText.trim(), height: node.getBoundingClientRect().height }))
      .filter((button) => button.height < 44));
    assert.deepEqual(await low('#handover-panel .btn'), []);
    assert.deepEqual(await sideScroll(fx, ['#job', '#jhead', '#composer', '#handover-panel']), []);

    // The panel leads to the Merge request screen, which keeps the hand-over's actions.
    await fx.page.locator('#handover-panel').getByRole('button', { name: 'View merge request' }).click();
    await fx.page.locator('#mrActions').waitFor();
    assert.equal(new URL(fx.page.url()).hash, `#${WS}/${ticket}/mr`);
    assert.deepEqual(await fx.page.locator('#mrActions .mr-act .btn').allInnerTexts(), ['Open merge request', 'I opened the MR', 'Refresh MR status', 'Merged — archive']);
    assert.deepEqual(await low('#mrActions .btn'), []);
    assert.deepEqual(await sideScroll(fx, ['#job', '#jhead', '#scrMr .form2', '#mrMain', '#mrSide', '#mrActions']), []);
  });
}

// The ready panel (SF-286) of the ready job, the same with the workspace's hand-over on and off: the
// row with its first action, More ▾ a sheet across the bottom of a phone's screen and above its
// toggle from 768 px; Escape closes it.
for (const width of [360, 390, 768, 1200] as const) {
  browserTest(`phone (SF-286): at ${width} px the ready panel's row fits the screen, More ▾ at the end of its last line (Abort is Job ▾'s), and More ▾ opens inside the screen`, async (fx) => {
    const height = 800;
    await fx.page.setViewportSize({ width, height });
    await fx.open(`${WS}/${JOBS.ready}`);
    await fx.page.locator('#ready-panel .rd-row').waitFor();
    const buttons = await fx.page.locator('#ready-panel .rd-row > .btn, #ready-panel .rd-row > .ho-more > .btn').evaluateAll((nodes) => nodes
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { text: (node as HTMLElement).innerText.trim(), x: rect.x, y: rect.y, right: rect.right, height: rect.height };
      }));
    assert.deepEqual(buttons.map((button) => button.text), ['Review the merge request', 'Ask for a change', 'More ▾']);
    assert.deepEqual(buttons.filter((button) => button.x < 0 || button.right > width || (width < 768 && button.height < 44)), [], JSON.stringify(buttons));
    // More ▾ on the last line.
    const last = buttons.at(-1)!;
    assert.ok(buttons.every((button) => button.y <= last.y), JSON.stringify(buttons));
    assert.deepEqual(await sideScroll(fx, ['#job', '#composer', '#ready-panel']), []);

    const more = fx.page.locator('#ready-panel [data-homenu]');
    await more.click();
    const menu = await box(fx, '#ready-panel .ho-menu');
    assert.ok(menu.x >= 0 && menu.x + menu.width <= width && menu.y >= 0 && menu.y + menu.height <= height, JSON.stringify(menu));
    if (width < 768) {
      // A sheet across the bottom of the screen, with 44 px items.
      assert.ok(menu.x <= 16 && menu.x + menu.width >= width - 16 && menu.y + menu.height >= height - 16, JSON.stringify(menu));
      const low = await fx.page.locator('#ready-panel .ho-item').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height).filter((each) => each < 44));
      assert.deepEqual(low, []);
    } else {
      const toggle = await box(fx, '#ready-panel [data-homenu]');
      assert.ok(menu.y + menu.height <= toggle.y, JSON.stringify({ menu, toggle }));
    }
    assert.equal(await fx.page.evaluate(() => document.activeElement?.getAttribute('role')), 'menuitem');
    await fx.page.keyboard.press('Escape');
    assert.equal(await fx.page.locator('#ready-panel .ho-menu').isVisible(), false);
    assert.deepEqual(await fx.page.evaluate(() => [document.activeElement?.hasAttribute('data-homenu'), document.activeElement?.getAttribute('aria-expanded')]), [true, 'false']);
    assert.equal(await fx.page.locator('#job').isVisible(), true);
  });
}
