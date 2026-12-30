// The dashboard's layout in a real browser (SF-091): the light and dark colour schemes with their
// contrast (WCAG relative luminance), a narrow phone-sized window, the Workflow page's settings file
// as text and its "New step" at 1280 and 375 px, and the job page's Stream at 600, 1200 and 2000 px (SF-113).
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { DigestRecord } from '../../src/digest-run.js';
import type { EventRecord } from '../../src/jobs.js';
import { loadRegistry, saveRegistry } from '../../src/registry.js';
import { browserTest, contrast, eventually, type Fixture, JOBS, PLANNED, WS } from './support.js';

interface Colours {
  color: string;
  background: string;
}

// An element's computed color and its background: its own background-color, or, while that is
// transparent, the one of the nearest ancestor whose background is not.
async function coloursOf(page: Page, selector: string): Promise<Colours[]> {
  return page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
    const transparent = (value: string): boolean => value === 'transparent' || /^rgba\(.*,\s*0\)$/.test(value);
    let at: Element | null = node;
    let background = 'rgb(255, 255, 255)';
    while (at !== null) {
      const value = getComputedStyle(at).backgroundColor;
      if (!transparent(value)) {
        background = value;
        break;
      }
      at = at.parentElement;
    }
    return { color: getComputedStyle(node).color, background };
  }));
}

// The text of what has at least 4.5:1 against its background (WCAG 2, AA for normal text).
function assertContrast(what: string, { color, background }: Colours): void {
  const ratio = contrast(color, background);
  assert.ok(ratio >= 4.5, `${what}: ${color} on ${background} is ${ratio.toFixed(2)}:1`);
}

async function board(fx: Fixture, scheme: 'light' | 'dark'): Promise<void> {
  await fx.page.emulateMedia({ colorScheme: scheme });
  await fx.open();
  await fx.page.locator('#cols .card .title').first().waitFor();
}

browserTest('light and dark: body\'s background-color and color differ between the two schemes', async (fx) => {
  await board(fx, 'light');
  const [light] = await coloursOf(fx.page, 'body');
  await fx.page.emulateMedia({ colorScheme: 'dark' });
  const [dark] = await coloursOf(fx.page, 'body');
  assert.notEqual(light!.background, dark!.background, 'background-color');
  assert.notEqual(light!.color, dark!.color, 'color');
});

for (const scheme of ['light', 'dark'] as const) {
  browserTest(`light and dark: in the ${scheme} scheme the board's text and its cards' titles have a contrast of at least 4.5:1`, async (fx) => {
    await board(fx, scheme);
    const [body] = await coloursOf(fx.page, 'body');
    assertContrast('body', body!);
    const titles = await coloursOf(fx.page, '#cols .card .title');
    assert.ok(titles.length > 0);
    // The card itself (.card) has var(--panel): its background, not the column's.
    const cards = await coloursOf(fx.page, '#cols .card');
    assert.deepEqual(titles.map((title) => title.background), cards.map((card) => card.background));
    for (const title of titles) {
      assertContrast('.card .title', title);
    }
  });

  browserTest(`light and dark: in the ${scheme} scheme the job page's text has a contrast of at least 4.5:1`, async (fx) => {
    await fx.page.emulateMedia({ colorScheme: scheme });
    await fx.open(`${WS}/${JOBS.working}`);
    await fx.page.locator('#job').waitFor();
    const [body] = await coloursOf(fx.page, 'body');
    assertContrast('body', body!);
  });
}

const horizontalScroll = (page: Page): Promise<{ scrollWidth: number; innerWidth: number }> =>
  page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth }));

browserTest('narrow width: at 390 x 844 the board has no horizontal scroll', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await fx.open();
  await fx.page.locator('#cols .card').first().waitFor();
  const { scrollWidth, innerWidth } = await horizontalScroll(fx.page);
  assert.ok(scrollWidth <= innerWidth, `scrollWidth ${scrollWidth} > innerWidth ${innerWidth}`);
});

browserTest('narrow width: at 390 x 844 the job page has no horizontal scroll and the stopped job\'s Skip is in view, with no Simplify', async (fx) => {
  await fx.page.setViewportSize({ width: 390, height: 844 });
  await fx.open(`${WS}/${JOBS.simplify}`);
  const card = fx.page.locator('#stopblock');
  const skip = card.getByRole('button', { name: 'Skip', exact: true });
  await skip.waitFor();
  await eventually(() => skip.isVisible(), true);
  assert.equal(await fx.page.getByRole('button', { name: 'Simplify', exact: true }).count(), 0);
  // Skip and Send, each with its line under it, and nothing of them at the lower edge.
  assert.deepEqual(await card.locator('.stop-choice').evaluateAll((rows) => rows.map((row) => [...row.children].map((node) => node.textContent))), [
    ['Skip', 'Goes on without these changes.'], ['Send', 'The Implementer gets your words and works on.'],
  ]);
  assert.equal(await fx.page.locator('#composer .crow').isVisible(), false);
  const box = await skip.boundingBox();
  assert.ok(box !== null);
  assert.ok(box.x >= 0 && box.x + box.width <= 390, `Skip spans x ${box.x}-${box.x + box.width}`);
  assert.ok(box.y >= 0 && box.y + box.height <= 844, `Skip spans y ${box.y}-${box.y + box.height}`);
  const { scrollWidth, innerWidth } = await horizontalScroll(fx.page);
  assert.ok(scrollWidth <= innerWidth, `scrollWidth ${scrollWidth} > innerWidth ${innerWidth}`);
});

// The heads of a title and tools, each page with what its head shows once it is drawn and the number of
// its crumbs that lead back: all of them stay inside the window.
const PLAIN_HEADS = [
  ['digest', '#digest .jhead .dg-lang', 0],
  ['worklog', '#worklog .jhead .title', 0],
  ['workflow', '#workflow .jhead [data-wf="yaml"]', 1],
] as const;
// A digest in two languages: its head has the widest tools, the language switch, the earlier
// digests and Generate now.
const DIGEST: DigestRecord = {
  id: '20261106T070000Z-scheduled', trigger: 'scheduled', started_at: '2026-11-06T07:00:00.000Z', ended_at: '2026-11-06T07:02:00.000Z',
  period: { from: '2026-11-05T07:00:00.000Z', to: '2026-11-06T07:00:00.000Z' },
  daily_days: {
    yesterday: { from: '2026-11-05T07:00:00.000Z', to: '2026-11-06T00:00:00.000Z' },
    today: { from: '2026-11-06T00:00:00.000Z', to: '2026-11-06T07:00:00.000Z' },
  },
  model: 'sonnet', language: 'Bulgarian', workspaces: [], daily_sources: [],
  output: { repos: [], cross_repo: [], dailies: [] },
  cost_usd: 0.31, error: null, notes: [], counts: { landed: 0, live_branches: 0, impact: 0 }, in_progress: [],
};

browserTest('page heads: a long name of a workspace and of its default, with words or without a place to break, is there in full in the heading and the crumbs of the settings, at 320, 375, 767, 1280 and 2000 px', async (fx) => {
  const configDir = process.env.SF_CONFIG_DIR!;
  const registry = await loadRegistry(configDir);
  const other = `workspace-${'long-'.repeat(8)}name`;
  await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, [other]: registry.workspaces[WS]! } }, configDir);
  const folder = join(configDir, 'workflows');
  await mkdir(join(folder, other), { recursive: true });
  try {
    for (const id of [`read-${'the-very-long-guide-'.repeat(4)}twice`, `r${'x'.repeat(95)}`]) {
      await writeFile(join(folder, other, `${id}.yaml`), `schema_version: 1\nid: ${id}\nflow:\n  id: steps\n  kind: sequential\n  children:\n    - {id: ready, action: ask, text: "Is this ready?"}\n`);
      await writeFile(join(folder, `${other}.yaml`), `schema_version: 1\nextends: ${id}\n`);
      const name = `R${id.slice(1).replaceAll('-', ' ')} in ${other}`;
      for (const width of [320, 375, 767, 1280, 2000] as const) {
        await fx.page.setViewportSize({ width, height: 900 });
        await fx.page.goto('about:blank');
        await fx.open(`workflow?ws=${other}`);
        await eventually(() => fx.page.locator('#workflow .jhead .title').textContent(), name);
        const head = await fx.page.evaluate(() => {
          const node = document.querySelector<HTMLElement>('#workflow .jhead')!;
          const parts = ['.title', '.crumbs > :last-child', '.t2 > span', '.tools'].map((selector) => node.querySelector<HTMLElement>(selector)!);
          return {
            crumb: parts[1]!.textContent, page: document.documentElement.scrollWidth <= innerWidth && node.scrollWidth <= node.clientWidth,
            whole: parts.map((part) => part.scrollWidth <= part.clientWidth + 1 || getComputedStyle(part).display === 'inline'),
            inside: parts.map((part) => part.getBoundingClientRect()).every(({ left, right }) => left >= 0 && right <= innerWidth),
          };
        });
        assert.deepEqual(head, { crumb: name, page: true, whole: [true, true, true, true], inside: true }, `${id} at ${width} px`);
      }
    }
  } finally {
    await saveRegistry(registry, configDir);
    await rm(join(folder, other), { recursive: true, force: true });
    await rm(join(folder, `${other}.yaml`), { force: true });
  }
});

browserTest('page heads: at 320, 375, 767, 1440 and 2000 px the title and the tools of Digest, Worklog and the settings of a workflow stay in the window, and so do the crumbs of these settings', async (fx) => {
  fx.digests.records.push(DIGEST);
  for (const width of [320, 375, 767, 1440, 2000] as const) {
    await fx.page.setViewportSize({ width, height: 900 });
    for (const [name, drawn, crumbs] of PLAIN_HEADS) {
      await fx.open(name);
      await fx.page.locator(drawn).waitFor();
      const head = await fx.page.evaluate((id) => {
        const node = document.querySelector<HTMLElement>(`#${id} .jhead`)!;
        const parts = ['h2.title', '.tools', '.crumbs > *'].flatMap((selector) => [...node.querySelectorAll(selector)].map((part) => {
          const { left, right } = part.getBoundingClientRect();
          return { selector, left, right };
        }));
        return { parts, buttons: node.querySelectorAll('.back').length, over: node.scrollWidth - node.clientWidth };
      }, name);
      assert.deepEqual([head.parts.length, head.buttons, head.over, head.parts.filter(({ left, right }) => left < 0 || right > width)], [2 + 3 * crumbs, crumbs, 0, []], `#${name} at ${width} px: ${JSON.stringify(head.parts)}`);
    }
  }
});

// The pages that lie under the top bar, each with what shows that it is drawn.
const LOW_PAGES = [
  [`${WS}/${JOBS.working}`, '#job', '#stream li.e'], [`${WS}/${JOBS.ready}/changes`, '#job', '#tlist .trow'], [`${WS}/${JOBS.ready}/mr`, '#job', '#mrTitle'],
  [`${WS}/${PLANNED.unqueued}/ticket`, '#ticket', '#ticket h2'], ['stats', '#stats', '#stats h2'], ['settings/checks', '#checks', '#checks-title'], ['digest', '#digest', '#digest h2'], ['worklog', '#worklog', '#worklog h2'],
  ['workflows', '#workflows', '.wfl-row'], ['workflow', '#workflow', '[data-wfstep="implement"]'], [`workflows?ws=${WS}&mode=new`, '#workflow-file', '#wfs-name'],
  ['settings/workspaces', '#settings', '#set-workspaces'], [`archive/${WS}/SF-X/2026-11-01T10%3A00%3A00.000Z/mr`, '#archived-mr', '#archived-mr h2'],
] as const;

browserTest('pages: each one uses the window down to its lower edge at 1280 and 390 px, and keeps clear only what the phone keeps for itself', async (fx) => {
  const device = await fx.page.context().newCDPSession(fx.page);
  for (const [width, height] of [[1280, 900], [390, 844]] as const) {
    await fx.page.setViewportSize({ width, height });
    for (const inset of [0, 34]) {
      await device.send('Emulation.setSafeAreaInsetsOverride' as 'Emulation.clearDeviceMetricsOverride', { insets: { bottom: inset } } as never);
      for (const [address, page, drawn] of LOW_PAGES) {
        await fx.open(address);
        await fx.page.locator(drawn).first().waitFor();
        const at = await fx.page.evaluate((selector) => {
          const node = document.querySelector(selector)!;
          const parts = [...node.children].filter((part) => part.getClientRects().length > 0 && getComputedStyle(part).position === 'static');
          return { bottom: node.getBoundingClientRect().bottom, free: Number.parseFloat(getComputedStyle(node).paddingBottom), last: Math.max(...parts.map((part) => part.getBoundingClientRect().bottom)) };
        }, page);
        const where = `#${address} at ${width} px, ${inset} px kept: ${JSON.stringify(at)}`;
        assert.deepEqual([at.bottom, at.free], [height, inset], where);
        assert.ok(Math.abs(at.last - (height - inset)) <= 1, where);
      }
      // New ticket is only as high as its fields, so a low window shows its edge. The space that the phone
      // keeps is under the buttons there: inside their bar on a narrow window, below the form on a wide one.
      await fx.page.setViewportSize({ width, height: 460 });
      await fx.open('new-ticket');
      await fx.page.locator('#nt-rail li').first().waitFor();
      const form = await fx.page.evaluate(() => {
        const foot = document.querySelector('.nt-foot')!;
        const { bottom } = foot.getBoundingClientRect();
        return { page: document.querySelector('#new-ticket')!.getBoundingClientRect().bottom, form: document.querySelector('#ticket-form')!.getBoundingClientRect().bottom, foot: bottom, buttons: bottom - Number.parseFloat(getComputedStyle(foot).paddingBottom) };
      });
      const [foot, buttons] = width === 1280 ? [448 - inset, 438 - inset] : [460, 450 - inset];
      assert.deepEqual(form, { page: 460, form: 460, foot, buttons }, `New ticket at ${width} px, ${inset} px kept`);
      await fx.page.setViewportSize({ width, height });
    }
  }
});

// The workspace's settings file in the Workflow page's YAML view, with two lines of 300 characters,
// one of words and one without a space: the text wraps instead of scrolling, the field is as high as
// its text and as the layer behind it, and each of the layer's lines has the height its text takes in
// the field (a field of that line alone, measured in the page).
const WORDS = `# ${'what this workspace sets apart and why '.repeat(8)}`.slice(0, 299) + '.';
const UNBROKEN = `# ${'x'.repeat(298)}`;
const SETTINGS = `${WORDS}\nschema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: medium\n${UNBROKEN}\n`;

for (const width of [1280, 375] as const) {
  browserTest(`the settings file as text: at ${width} px a line of 300 characters wraps, neither the page nor the field scrolls sideways, and the field is as high as its text and the layer behind it`, async (fx) => {
    const folder = join(process.env.SF_CONFIG_DIR!, 'workflows');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${WS}.yaml`), SETTINGS);
    try {
      await fx.page.setViewportSize({ width, height: 900 });
      await fx.open('workflow?view=yaml');
      const field = fx.page.locator('#workflow .wy-field');
      await field.waitFor();
      assert.equal(await field.inputValue(), SETTINGS);
      const measured = await fx.page.evaluate(() => {
        const text = document.querySelector<HTMLTextAreaElement>('#workflow .wy-field')!;
        const layer = document.querySelector<HTMLElement>('#workflow .wy-layer')!;
        const copy = text.cloneNode() as HTMLTextAreaElement;
        copy.style.height = '0';
        text.after(copy);
        const linesAlone = text.value.split('\n').map((line) => {
          copy.value = line;
          return copy.scrollHeight;
        });
        copy.remove();
        return {
          innerWidth, page: document.documentElement.scrollWidth,
          sideways: [text, layer, document.querySelector<HTMLElement>('#workflow .wy-file')!, document.getElementById('workflow')!]
            .filter((node) => node.scrollWidth > node.clientWidth).map((node) => `${node.className || node.id}: ${node.scrollWidth} > ${node.clientWidth}`),
          field: { height: text.clientHeight, text: text.scrollHeight }, layer: layer.getBoundingClientRect().height,
          linesAlone, lines: [...layer.children].map((line) => line.getBoundingClientRect().height),
        };
      });
      assert.ok(measured.page <= measured.innerWidth, `the page is ${measured.page} px wide, the window ${measured.innerWidth}`);
      assert.deepEqual(measured.sideways, []);
      assert.equal(measured.field.height, measured.field.text);
      assert.ok(Math.abs(measured.layer - measured.field.height) <= 1, `the layer is ${measured.layer} px high, the field ${measured.field.height}`);
      assert.ok(measured.lines[0]! > 1.5 * measured.lines[1]! && measured.lines[6]! > 1.5 * measured.lines[1]!, `both long lines wrap: ${measured.lines.join(', ')}`);
      for (const [index, line] of measured.lines.entries()) {
        assert.ok(Math.abs(line - measured.linesAlone[index]!) <= 1, `line ${index + 1} is ${line} px high behind the field, ${measured.linesAlone[index]} px in it`);
      }
      // A click on the letters of a line puts the cursor there, and its line is marked.
      for (const line of [2, 7]) {
        const box = (await fx.page.locator(`#workflow .wy-layer li[data-line="${line}"] code`).boundingBox())!;
        await fx.page.mouse.click(box.x + 20, box.y + 5);
        await fx.page.locator(`#workflow .wy-layer li.cur[data-line="${line}"]`).waitFor();
        assert.deepEqual(await field.evaluate((node: HTMLTextAreaElement) => [document.activeElement === node, node.value.slice(0, node.selectionStart).split('\n').length]), [true, line]);
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
}

// "New step" on the Workflow page over 60 skills, one with a name of 60 letters without a place to break
// and long descriptions: nothing scrolls sideways, a description takes two lines at most, and at 375 px
// everything to click is at least 44 px high.
const LONG_NAME = 'x'.repeat(60);
const SKILLS = Array.from({ length: 60 }, (_, index) => ({
  name: index === 1 ? LONG_NAME : `skill-${index + 1}`, source: null, updated: null, description: index === 2 ? 'Short.' : `Number ${index + 1}. ${'What this skill looks at in a change and how it says so. '.repeat(6)}${'y'.repeat(80)}`,
}));

for (const width of [1280, 375] as const) {
  browserTest(`a new step: at ${width} px the panel over 60 skills, one with a name of 60 letters, does not make the page scroll sideways${width === 375 ? ', and its buttons are 44 px high' : ''}`, async (fx) => {
    await fx.page.route(/\/api\/skills$/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ skills: SKILLS }) }));
    await fx.page.setViewportSize({ width, height: 900 });
    await fx.open(`workflow?ws=${WS}`);
    await fx.page.getByRole('button', { name: 'Add a step after Implement' }).click();
    const search = fx.page.getByPlaceholder('Search the 60 installed skills…');
    await search.waitFor();
    await eventually(() => search.evaluate((node) => document.activeElement === node), true);
    const measured = await fx.page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('#workflow .wf-inspector')!;
      const box = panel.getBoundingClientRect();
      const buttons = [...document.querySelectorAll<HTMLElement>('#workflow .ws-add button, #workflow .wf-inspector :is(button, input)')];
      const texts = [...panel.querySelectorAll<HTMLElement>('.ws-skill span')];
      return {
        innerWidth, page: document.documentElement.scrollWidth, skills: panel.querySelectorAll('.ws-skill').length,
        sideways: [document.getElementById('workflow')!, document.querySelector<HTMLElement>('#workflow .form2')!, panel, ...panel.querySelectorAll<HTMLElement>('.ws-skill')]
          .filter((node) => node.scrollWidth > node.clientWidth).map((node) => `${node.className || node.id}: ${node.scrollWidth} > ${node.clientWidth}`),
        outside: buttons.filter((node) => panel.contains(node) && (node.getBoundingClientRect().left < box.left || node.getBoundingClientRect().right > box.right)).map((node) => node.dataset.wf),
        lowest: Math.min(...buttons.map((node) => node.getBoundingClientRect().height)),
        lines: Math.max(...texts.map((node) => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)))),
      };
    });
    assert.ok(measured.page <= measured.innerWidth, `the page is ${measured.page} px wide, the window ${measured.innerWidth}`);
    assert.deepEqual([measured.skills, measured.sideways, measured.outside, measured.lines], [60, [], [], 2]);
    if (width === 375) {
      assert.ok(measured.lowest >= 44, `the lowest button is ${measured.lowest} px high`);
    }
    // The search leaves the one with the long name, and Escape leads back.
    await search.fill(` ${LONG_NAME.toUpperCase()} `);
    await eventually(() => fx.page.locator('#workflow .ws-skill').count(), 1);
    await search.press('Escape');
    assert.equal(await fx.page.evaluate(() => (document.activeElement as HTMLElement).dataset.wf), 'step:add:implement');

    // That skill chosen, installed here for the check: its step's name and words wrap on the rail and in
    // the details, the IDs shown too, and no letter goes past the edge of either.
    const installed = process.env.SF_SKILLS_DIR;
    process.env.SF_SKILLS_DIR = join(fx.state, 'agents', 'skills');
    try {
      await mkdir(join(process.env.SF_SKILLS_DIR, LONG_NAME), { recursive: true });
      await writeFile(join(fx.state, 'agents', '.skill-lock.json'), JSON.stringify({ skills: { [LONG_NAME]: {} } }));
      await writeFile(join(process.env.SF_SKILLS_DIR, LONG_NAME, 'SKILL.md'), `---\nname: ${LONG_NAME}\ndescription: A long name\n---\n\nLook.\n`);
      await fx.page.getByRole('button', { name: 'Add a step after Implement' }).click();
      await fx.page.locator(`#workflow [data-wf="step:skill:${LONG_NAME}"]`).click();
      await fx.page.locator(`#workflow [data-wf="step:remove:${LONG_NAME}"]`).waitFor();
      await fx.page.getByLabel('Show step IDs').check();
      const added = await fx.page.evaluate((id) => {
        const panel = document.querySelector<HTMLElement>('#workflow .wf-inspector')!;
        const rail = document.querySelector<HTMLElement>('#workflow .wp-railcard')!;
        const row = rail.querySelector<HTMLElement>(`[data-wfrow="${id}"]`)!;
        // The letters themselves: a box may be as wide as it should be while its text runs out of it.
        const past = (box: HTMLElement): string[] => {
          const { left, right } = box.getBoundingClientRect();
          const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
          const found: string[] = [];
          while (walker.nextNode() !== null) {
            const range = document.createRange();
            range.selectNodeContents(walker.currentNode);
            const letters = range.getBoundingClientRect();
            if (letters.width > 0 && (letters.left < left || letters.right > right)) {
              found.push(`${walker.currentNode.parentElement!.className}: ${Math.round(letters.right)} > ${Math.round(right)}`);
            }
          }
          return found;
        };
        return {
          innerWidth, page: document.documentElement.scrollWidth,
          sideways: [document.getElementById('workflow')!, document.querySelector<HTMLElement>('#workflow .form2')!, panel, rail].filter((node) => node.scrollWidth > node.clientWidth).map((node) => `${node.className || node.id}: ${node.scrollWidth} > ${node.clientWidth}`),
          past: [...past(panel), ...past(rail)],
          name: row.querySelector('.wp-name')!.textContent, does: row.querySelector('.wp-does')!.textContent, purpose: panel.querySelector('.wf-purpose')!.textContent,
        };
      }, LONG_NAME);
      assert.ok(added.page <= added.innerWidth, `with the step, the page is ${added.page} px wide, the window ${added.innerWidth}`);
      assert.deepEqual([added.sideways, added.past], [[], []]);
      assert.deepEqual([added.name, added.does?.includes(LONG_NAME), added.purpose?.includes(LONG_NAME)], [`X${LONG_NAME.slice(1)}`, true, true]);
    } finally {
      if (installed === undefined) {
        delete process.env.SF_SKILLS_DIR;
      } else {
        process.env.SF_SKILLS_DIR = installed;
      }
    }
  });
}

// SF-113: the job page's Stream at three widths, with an Implementer call whose failed result makes
// its line about 250 characters long and a Codex gate command of about 130. The Stream spans its
// scroller, the lines are as wide as their rows (cut with an ellipsis where they do not fit), the
// opened calls' Input and Output wrap inside their rows, and neither the document, #job nor
// #job-scroll (the scroller, which the document's check alone does not see) scrolls sideways.
const command = `/bin/bash -lc "sed -n '1,400p' ${'factory/src/'.repeat(30)}x.ts"`;
const bashCommand = `sed -n '1,400p' ${'src/very/long/path/'.repeat(20)}file.ts`;
const bashResult = `${'x'.repeat(300)}\n${'y'.repeat(3000)}`;
const codexOutput = 'z'.repeat(5000);
// The start of each line, as the Stream shows it.
const IMPLEMENTER_LINE = 'Bash sed -n';
const CODEX_LINE = '$ /bin/bash -lc';
const longRecords: EventRecord[] = [
  { ts: '2026-11-01T10:19:00.000Z', iteration: 1, message: { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: bashCommand } }] } } },
  { ts: '2026-11-01T10:19:01.000Z', iteration: 1, message: { type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'toolu_long', content: bashResult, is_error: true }] } } },
  { ts: '2026-11-01T10:19:02.000Z', iteration: 1, type: 'gate_event', reviewer: 'codex',
    event: { type: 'item.started', item: { id: 'item_long', type: 'command_execution', command, status: 'in_progress' } } },
  { ts: '2026-11-01T10:19:03.000Z', iteration: 1, type: 'gate_event', reviewer: 'codex',
    event: { type: 'item.completed', item: { id: 'item_long', type: 'command_execution', command, exit_code: 0, aggregated_output: codexOutput, status: 'completed' } } },
];

for (const width of [600, 1200, 2000] as const) {
  browserTest(`stream width (SF-113): at ${width} x 900 the Stream spans the page, a long tool row ends in an ellipsis inside its row, a long output wraps, and nothing scrolls sideways`, async (fx) => {
    for (const record of longRecords) {
      await fx.jobs.appendEvent(WS, JOBS.reviewing, record);
    }
    await fx.page.setViewportSize({ width, height: 900 });
    await fx.open(`${WS}/${JOBS.reviewing}`);
    // The tool calls are Show everything's.
    await fx.page.locator('#rounds-bar [data-everything]').click();
    const rows = fx.page.locator('#stream li.e-tool');
    const implementer = rows.filter({ has: fx.page.locator('.line', { hasText: IMPLEMENTER_LINE }) });
    const codex = rows.filter({ has: fx.page.locator('.line', { hasText: CODEX_LINE }) });
    await eventually(() => Promise.all([implementer.count(), codex.count()]), [1, 1]);
    await implementer.locator('.line').click();
    await codex.locator('.line').click();
    await eventually(() => Promise.all([implementer.locator('.more pre').count(), codex.locator('.more pre').count()]), [2, 2]);
    // A cut line still opens to its full Input and Output.
    const [implementerInput, implementerOutput] = await implementer.locator('.more pre').allTextContents();
    const [codexInput, codexOutputShown] = await codex.locator('.more pre').allTextContents();
    assert.ok(implementerInput!.includes(bashCommand), 'the Implementer call\'s Input holds its whole command');
    assert.equal(implementerOutput, bashResult);
    assert.ok(codexInput!.includes(JSON.stringify(command)), 'the Codex call\'s Input holds its whole command');
    assert.equal(codexOutputShown, codexOutput);

    const measured = await fx.page.evaluate(({ implementerText, codexText }) => {
      const wrap = document.getElementById('streamwrap')!;
      const stream = document.getElementById('stream')!;
      const wrapStyle = getComputedStyle(wrap);
      const padLeft = parseFloat(wrapStyle.paddingLeft);
      const padRight = parseFloat(wrapStyle.paddingRight);
      const lineOf = (text: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('#stream li.e-tool .line')]
        .find((line) => (line.textContent ?? '').includes(text))!;
      const measureLine = (node: HTMLElement) => {
        const body = node.closest('.body')!.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return {
          textOverflow: getComputedStyle(node).textOverflow,
          width: box.width,
          bodyWidth: body.width,
          right: box.right,
          bodyRight: body.right,
          cut: node.scrollWidth > node.clientWidth,
          title: node.title,
        };
      };
      const box = stream.getBoundingClientRect();
      return {
        innerWidth,
        documentScroll: document.documentElement.scrollWidth,
        overflowing: [document.documentElement, document.getElementById('job')!, document.getElementById('job-scroll')!, wrap]
          .filter((node) => node.scrollWidth > node.clientWidth)
          .map((node) => `${node.id || node.nodeName}: ${node.scrollWidth} > ${node.clientWidth}`),
        stream: { left: box.left, width: box.width, expectedLeft: wrap.getBoundingClientRect().left + padLeft, expectedWidth: wrap.clientWidth - padLeft - padRight },
        implementer: measureLine(lineOf(implementerText)),
        codex: measureLine(lineOf(codexText)),
        pres: [...document.querySelectorAll<HTMLElement>('#stream li.e-tool .more pre')].map((pre) => ({
          right: pre.getBoundingClientRect().right,
          bodyRight: pre.closest('.body')!.getBoundingClientRect().right,
          scrollWidth: pre.scrollWidth,
          clientWidth: pre.clientWidth,
        })),
      };
    }, { implementerText: IMPLEMENTER_LINE, codexText: CODEX_LINE });

    // No sideways scroll: the document, #job and the Stream's scroller.
    assert.ok(measured.documentScroll <= measured.innerWidth, `document scrollWidth ${measured.documentScroll} > innerWidth ${measured.innerWidth}`);
    assert.deepEqual(measured.overflowing, []);

    // The Stream spans its scroller, less the scroller's side padding.
    const { stream } = measured;
    assert.ok(Math.abs(stream.left - stream.expectedLeft) <= 1, `#stream left ${stream.left}, expected ${stream.expectedLeft}`);
    assert.ok(Math.abs(stream.width - stream.expectedWidth) <= 1, `#stream width ${stream.width}, expected ${stream.expectedWidth}`);
    // 16 px of padding on each side and up to 20 px of vertical scrollbar: far wider than the old
    // 1180 px column at 2000 px.
    assert.ok(stream.width >= measured.innerWidth - 52, `#stream width ${stream.width} < ${measured.innerWidth - 52}`);

    // Each line is as wide as its row and ends inside it.
    for (const [who, line] of [['implementer', measured.implementer], ['codex', measured.codex]] as const) {
      assert.equal(line.textOverflow, 'ellipsis', `${who} text-overflow`);
      assert.ok(Math.abs(line.width - line.bodyWidth) <= 1, `${who} line width ${line.width}, row ${line.bodyWidth}`);
      assert.ok(line.right <= line.bodyRight + 0.5, `${who} line right ${line.right} > row right ${line.bodyRight}`);
    }

    // The lines certainly longer than their rows are cut.
    if (width === 600) {
      assert.ok(measured.implementer.cut, 'the Implementer line is cut at 600 px');
      assert.ok(measured.codex.cut, 'the Codex line is cut at 600 px');
    } else if (width === 1200) {
      assert.ok(measured.implementer.cut, 'the Implementer line is cut at 1200 px');
    }

    // The full line is kept in the title.
    assert.ok(measured.implementer.title.startsWith(IMPLEMENTER_LINE), measured.implementer.title);
    assert.ok(measured.implementer.title.includes('→ failed: '), measured.implementer.title);
    assert.ok(measured.codex.title.startsWith(CODEX_LINE), measured.codex.title);
    assert.ok(measured.codex.title.includes('→ exit 0'), measured.codex.title);

    // The opened calls' Input and Output wrap inside their rows.
    assert.equal(measured.pres.length, 4);
    for (const [index, pre] of measured.pres.entries()) {
      assert.ok(pre.right <= pre.bodyRight + 0.5, `pre ${index} right ${pre.right} > row right ${pre.bodyRight}`);
      assert.ok(pre.scrollWidth <= pre.clientWidth, `pre ${index} scrollWidth ${pre.scrollWidth} > clientWidth ${pre.clientWidth}`);
    }
  });
}
