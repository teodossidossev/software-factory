// The job page in a real browser (SF-091): the Stream, the Changes screen with its tree's keys, the
// Merge request screen, and the page's own keys.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resultConversation } from '../../src/conversation.js';
import { fixtureReply, streamEvents } from '../../src/dashboard-fixtures.js';
import type { EventRecord, Job } from '../../src/jobs.js';
import { recordLaunchedResult } from '../../src/review-result-store.js';
import { skillResult } from '../../src/review-results.js';
import { CHECKPOINT_FILE,type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import type { Predicate, Step, Template } from '../../src/workflow-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../../src/workflow-snapshot.js';
import { commandJob, wav } from '../support/dashboard-client.js';
import { browserTest, eventually, type Fixture, FILES, JOBS, MR_BODY, MR_TEXT, MR_TITLE, WS } from './support.js';

// The Stream as the user reads it: each line of its open rounds, its kind and its text, without the time.
const streamLines = (fx: Fixture): Promise<string[]> => fx.page.locator('#stream li.e').evaluateAll((items) => items.map((item) => {
  const kind = [...item.classList].find((name) => name.startsWith('e-'))?.slice(2) ?? '?';
  return `${kind}: ${(item.querySelector('.body') as HTMLElement | null)?.innerText.replace(/\s+/g, ' ').trim() ?? ''}`;
}));
// The names on the rounds' rows, in order.
const roundNames = (fx: Fixture): Promise<string[]> => fx.page.locator('#stream > li.round .rname').allTextContents();
// The rows of the Changes tree: the name of each, the folder's ▾ or ▸ before it.
const treeRows = (fx: Fixture): Promise<string[]> => fx.page.locator('#tlist .trow').evaluateAll((rows) => rows.map((row) =>
  `${row.querySelector('.tw')?.textContent ?? ''}${row.querySelector('.nm')?.textContent ?? ''}`));
const focusedRow = (fx: Fixture): Promise<string | null> => fx.page.evaluate(() => {
  const active = document.activeElement;
  return active?.classList.contains('trow') === true ? `${active.querySelector('.tw')?.textContent ?? ''}${active.querySelector('.nm')?.textContent ?? ''}` : null;
});
const selectedRow = (fx: Fixture): Promise<string[]> => fx.page.locator('#tlist .trow.sel .nm').allTextContents();
const shownPath = (fx: Fixture): Promise<string> => fx.page.locator('#dtool .dpath').innerText();
const activeId = (fx: Fixture): Promise<string> => fx.page.evaluate(() => document.activeElement?.id ?? '');

// The Changes screen of the ready job, its tree drawn: src/ (a.ts) and README.md, README.md selected.
async function openChanges(fx: Fixture): Promise<void> {
  await fx.open(`${WS}/${JOBS.ready}/changes`);
  await eventually(() => treeRows(fx), ['▾src', 'a.ts', 'README.md']);
  await eventually(() => selectedRow(fx), ['README.md']);
  await fx.page.locator('#tlist .trow.sel').focus();
}

browserTest('job page: the Stream shows the job round by round, the current round open without its tool calls; Show everything shows its entries in order, a tool call joined with its result, and new lines as they are appended', async (fx) => {
  await fx.open(`${WS}/${JOBS.working}`);
  // Each line of the Stream (the state lines aside) by its kind and the text it shows.
  const shown = async (): Promise<string[]> => (await streamLines(fx)).filter((line) => !line.startsWith('state:'));
  // A line that has the expected kind and text reads as "<kind>: <text>"; any other stays as shown.
  const normalised = (expected: Array<[string, string]>) => async (): Promise<string[]> => (await shown()).map((line, index) => {
    const [kind, text] = expected[index] ?? ['', '\0'];
    return line.startsWith(`${kind}: `) && line.includes(text) ? `${kind}: ${text}` : line;
  });
  const lines = (expected: Array<[string, string]>): string[] => expected.map(([kind, text]) => `${kind}: ${text}`);
  // By default: Round 1, open, with the plan and the Implementer's message, no tool call and no plain state.
  const read: Array<[string, string]> = [['prompt', 'The Implementer got the plan Open the plan'], ['text', 'Reading the Task file first.']];
  await eventually(normalised(read), lines(read));
  assert.deepEqual([await roundNames(fx), (await streamLines(fx)).length], [['Round 1'], read.length]);
  const everything = fx.page.locator('#rounds-bar [data-everything]');
  await everything.click();
  const before: Array<[string, string]> = [
    ['prompt', `/implement .software-factory/${JOBS.working}.md`],
    ['text', 'Reading the Task file first.'],
    ['tool', 'Bash npm test → 2 lines'],
  ];
  await eventually(normalised(before), lines(before));
  // The result is joined to its call by id: no line of its own.
  assert.equal(await fx.page.locator('#stream li.e-tool_result').count(), 0);
  await fx.jobs.appendEvent(WS, JOBS.working, {
    ts: '2026-11-01T10:20:00.000Z', iteration: 0,
    message: { type: 'assistant', message: { content: [{ type: 'text', text: 'The tests pass now.' }] } },
  });
  const after: Array<[string, string]> = [...before, ['text', 'The tests pass now.']];
  await eventually(normalised(after), lines(after));
  assert.equal((await shown()).at(-1), 'text: The tests pass now.');

  // Back in the short view a service line that comes live is not there, and a warning after it is. The full
  // view has both, in the order of the record.
  await everything.click();
  await fx.jobs.appendEvent(WS, JOBS.working, { ts: '2026-11-01T10:21:00.000Z', iteration: 0, type: 'placeholders_removed', paths: ['.bashrc'] });
  await fx.jobs.appendEvent(WS, JOBS.working, { ts: '2026-11-01T10:22:00.000Z', iteration: 0, type: 'notify_failed', channel: 'ntfy', message: 'down' });
  const warned: [string, string] = ['note', 'notification via ntfy failed: down'];
  const short: Array<[string, string]> = [...read, ['text', 'The tests pass now.'], warned];
  await eventually(normalised(short), lines(short));
  await everything.click();
  const full: Array<[string, string]> = [...after, ['note', 'placeholders removed: .bashrc'], warned];
  await eventually(normalised(full), lines(full));
});

browserTest('job page: Changes shows the file tree with its folder and a file\'s diff', async (fx) => {
  await openChanges(fx);
  assert.equal(await fx.page.locator('#tlist .trow.dir .cnt').innerText(), '1');
  assert.equal(await shownPath(fx), 'README.md');
  await fx.page.locator('#tlist .trow', { hasText: 'a.ts' }).click();
  await eventually(() => shownPath(fx), 'src/a.ts');
  await eventually(() => fx.page.locator('#dbody .c.del').allInnerTexts(), [FILES['src/a.ts'].before.trimEnd()]);
  assert.deepEqual(await fx.page.locator('#dbody .c.add').allInnerTexts(), [FILES['src/a.ts'].after.trimEnd()]);
});

browserTest('ArrowDown and ArrowUp in the Changes tree move the selection', async (fx) => {
  await openChanges(fx);
  await fx.page.keyboard.press('ArrowUp');
  await eventually(() => focusedRow(fx), 'a.ts');
  assert.deepEqual(await selectedRow(fx), ['a.ts']);
  await eventually(() => shownPath(fx), 'src/a.ts');
  await fx.page.keyboard.press('ArrowUp');
  await eventually(() => focusedRow(fx), '▾src');
  await fx.page.keyboard.press('ArrowDown');
  await fx.page.keyboard.press('ArrowDown');
  await eventually(() => focusedRow(fx), 'README.md');
  assert.deepEqual(await selectedRow(fx), ['README.md']);
  await eventually(() => shownPath(fx), 'README.md');
});

browserTest('ArrowLeft and ArrowRight in the Changes tree collapse and expand a folder', async (fx) => {
  await openChanges(fx);
  await fx.page.keyboard.press('ArrowUp');
  await fx.page.keyboard.press('ArrowUp');
  await eventually(() => focusedRow(fx), '▾src');
  await fx.page.keyboard.press('ArrowLeft');
  await eventually(() => treeRows(fx), ['▸src', 'README.md']);
  assert.equal(await fx.page.locator('#tlist .trow.dir').getAttribute('aria-expanded'), 'false');
  assert.equal(await focusedRow(fx), '▸src');
  await fx.page.keyboard.press('ArrowRight');
  await eventually(() => treeRows(fx), ['▾src', 'a.ts', 'README.md']);
  assert.equal(await fx.page.locator('#tlist .trow.dir').getAttribute('aria-expanded'), 'true');
});

browserTest('Enter on a file in the Changes tree opens its diff and focuses #dbody', async (fx) => {
  await openChanges(fx);
  await fx.page.keyboard.press('ArrowUp');
  await eventually(() => focusedRow(fx), 'a.ts');
  await fx.page.keyboard.press('Enter');
  await eventually(() => activeId(fx), 'dbody');
  assert.equal(await shownPath(fx), 'src/a.ts');
  await eventually(() => fx.page.locator('#dbody .c.add').allInnerTexts(), [FILES['src/a.ts'].after.trimEnd()]);
});

browserTest('job page: the Merge request screen shows the title and the body of the MR text', async (fx) => {
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  await eventually(() => fx.page.locator('#mrTitle').inputValue(), MR_TITLE);
  assert.equal(await fx.page.locator('#mrBody').inputValue(), MR_BODY);
  assert.equal(await fx.page.locator('#scrMr [data-err="title"]').innerText(), '');
});

for (const width of [1280, 900] as const) {
  browserTest(`job page: at ${width} px a refusal of 300 characters leaves the row of a ready job on one line with its state and its controls whole; Merge request shows all of it beside the action`, async (fx) => {
    const { page } = fx;
    const refusal = 'The branch of this ticket cannot come into your checkout. '.repeat(6).slice(0, 300);
    await page.route('**/handover', (route) => route.fulfill({ status: 409, json: { ok: false, error: { code: 'checkout_busy', message: refusal } } }));
    await page.setViewportSize({ width, height: 900 });
    await fx.open(`${WS}/${JOBS.ready}`);
    const hand = page.locator('#ready-handover-button');
    await hand.waitFor();
    const low = (await page.locator('#ready-panel').boundingBox())!.height;
    await hand.click();
    const why = page.locator('#ready-handover-why');
    await eventually(() => why.textContent(), refusal);
    assert.equal((await page.locator('#ready-panel').boundingBox())!.height, low);
    const parts = await page.locator('#ready-panel > *').evaluateAll((nodes) => nodes.map((node) => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return { id: node.id || node.className, left, right, middle: (top + bottom) / 2, whole: node.scrollWidth <= node.clientWidth + 1 };
    }));
    assert.deepEqual(parts.map(({ id, whole }) => [id, whole]), [['ready-chip', true], ['mr-screen-button', true], ['ask-button', true], ['ready-handover-why', false], ['ready-handover-button', true]]);
    assert.ok(parts.every(({ left, right, middle }) => left >= 0 && right <= width && Math.abs(middle - parts[0]!.middle) <= 1), JSON.stringify(parts));
    assert.equal(await why.evaluate((node) => getComputedStyle(node).textOverflow), 'ellipsis');
    const pageScrolls = (): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(await pageScrolls(), false);

    await page.locator('#mr-screen-button').click();
    const beside = page.locator('#handover-button ~ .mr-why');
    await eventually(() => beside.textContent(), refusal);
    assert.deepEqual(await beside.evaluate((node) => [node.scrollWidth <= node.clientWidth + 1, node.getClientRects().length > 1 || node.getBoundingClientRect().height > 30]), [true, true]);
    assert.equal(await pageScrolls(), false);
  });
}

browserTest('job page: the current Merge request step leads by keyboard to the tab of its ready job, keeps the focus over a redraw and posts nothing', async (fx) => {
  const { page } = fx;
  const posted: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') {
      posted.push(request.url());
    }
  });
  await fx.open(`${WS}/${JOBS.ready}`);
  const link = page.locator('#mr-step-link');
  await link.waitFor();
  assert.equal(await page.locator('#jhead .strip a').count(), 1);
  await link.focus();
  const drawn = await link.elementHandle();
  await fx.jobs.write({ ...(await fx.jobs.read(WS, JOBS.ready))!, updated_at: '2026-11-01T18:00:00.000Z' });
  fx.dashboard.refreshJob(WS, JOBS.ready);
  await eventually(() => drawn!.evaluate((node) => node.isConnected), false);
  await eventually(() => activeId(fx), 'mr-step-link');
  await page.keyboard.press('Enter');
  await eventually(() => page.locator('#mrTitle').inputValue(), MR_TITLE);
  assert.equal(new URL(page.url()).hash, `#${WS}/${JOBS.ready}/mr`);
  assert.deepEqual(posted, []);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: the questions of Merge request begin with the focus on Cancel and give it back: Open merge request, and Archive as merged… also after its four seconds and when a new state takes its button away', async (fx) => {
  const { page } = fx;
  fx.actions.mrHost = { host: 'github', reason: null } as typeof fx.actions.mrHost;
  const ready = (await fx.jobs.read(WS, JOBS.ready))!;
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  await eventually(() => page.locator('#mrTitle').inputValue(), MR_TITLE);
  const visible = (): Promise<string[]> => page.locator('#mrActions button:visible').allInnerTexts();
  const before = await visible();
  assert.deepEqual(before, ['Open merge request', 'Hand over to my checkout', 'Archive as merged…']);
  const ask = async (id: string, cancel: string, asked: string[]): Promise<void> => {
    await page.locator(`#${id}`).focus();
    await page.keyboard.press('Enter');
    await eventually(() => activeId(fx), cancel);
    assert.deepEqual(await visible(), asked);
    assert.deepEqual([await page.locator('#mrTitle').isVisible(), await page.locator('#mrAttention').isVisible()], [true, true]);
  };
  const [OPEN, ARCHIVE] = [['mr-open-button', 'confirm-cancel', ['Open merge request', 'Cancel']], ['merged-archive-button', 'merged-archive-cancel', ['Click again to archive', 'Cancel']]] as const;
  for (const [id, cancel, asked] of [OPEN, ARCHIVE]) {
    for (const key of ['Enter', 'Escape']) {
      await ask(id, cancel, [...asked]);
      await page.keyboard.press(key);
      await eventually(() => activeId(fx), id);
      assert.deepEqual([await visible(), new URL(page.url()).hash], [before, `#${WS}/${JOBS.ready}/mr`]);
    }
  }
  await ask(ARCHIVE[0], ARCHIVE[1], [...ARCHIVE[2]]);
  await page.locator('#archive-question').waitFor({ state: 'detached', timeout: 8_000 });
  await eventually(() => activeId(fx), ARCHIVE[0]);
  // The job goes back to work from elsewhere: the button that asked is gone, so the card has the focus.
  await ask(ARCHIVE[0], ARCHIVE[1], [...ARCHIVE[2]]);
  await fx.jobs.write({ ...ready, state: 'working', updated_at: '2026-11-01T18:00:00.000Z' });
  fx.dashboard.refreshJob(WS, JOBS.ready);
  await page.locator('#archive-question').waitFor({ state: 'detached', timeout: 3_000 });
  await eventually(() => activeId(fx), 'mrActions');
  assert.deepEqual(fx.actions.calls.filter(({ method }) => ['createMergeRequest', 'markMerged'].includes(method)), []);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: Escape on the checkbox of Push branch only closes the question and gives the focus back to its button', async (fx) => {
  const { page } = fx;
  fx.actions.mrHost = { host: null, reason: 'SF_GITHUB_TOKEN is not set' } as unknown as typeof fx.actions.mrHost;
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  await eventually(() => page.locator('#mrTitle').inputValue(), MR_TITLE);
  await page.locator('#mr-push-button').focus();
  await page.keyboard.press('Enter');
  await eventually(() => activeId(fx), 'confirm-cancel');
  await page.locator('#as-is').focus();
  await page.keyboard.press('Escape');
  await eventually(() => activeId(fx), 'mr-push-button');
  assert.deepEqual([await page.locator('#confirm').isVisible(), new URL(page.url()).hash], [false, `#${WS}/${JOBS.ready}/mr`]);
  assert.deepEqual(fx.actions.calls.filter(({ method }) => method === 'approve'), []);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: an invalid MR title shows its problem', async (fx) => {
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  const title = fx.page.locator('#mrTitle');
  await eventually(() => title.inputValue(), MR_TITLE);
  await title.fill('Add the greeting');
  await eventually(() => fx.page.locator('#scrMr [data-err="title"]').innerText(),
    `The title must read "<type>(${JOBS.ready}): <summary>", with <type> one of feat, fix, chore, refactor, docs, test, perf, build, ci, style, revert.`);
});

browserTest('Ctrl+S on the Merge request screen posts the save', async (fx) => {
  await fx.open(`${WS}/${JOBS.ready}/mr`);
  const body = fx.page.locator('#mrBody');
  await eventually(() => body.inputValue(), MR_BODY);
  await body.focus();
  await fx.page.keyboard.press('Control+End');
  await fx.page.keyboard.type('\nOne more line.');
  const request = fx.posted(`api/jobs/${WS}/${JOBS.ready}/mr-save`);
  await fx.page.keyboard.press('Control+s');
  const expected = { title: MR_TITLE, body: `${MR_BODY}\nOne more line.` };
  assert.deepEqual((await request).postDataJSON(), expected);
  await eventually(() => fx.page.locator('#toast-text').innerText(), 'MR text saved');
  assert.deepEqual(fx.actions.calls.map((call) => [call.method, ...call.args]), [['saveMr', WS, JOBS.ready, expected]]);
});

browserTest('Escape in a field on a job page blurs the field', async (fx) => {
  await fx.open(`${WS}/${JOBS.working}`);
  const box = fx.page.locator('#msg');
  await eventually(() => box.isEnabled(), true);
  await box.focus();
  assert.equal(await activeId(fx), 'msg');
  await fx.page.keyboard.press('Escape');
  assert.notEqual(await activeId(fx), 'msg');
  // Still on the job page: Escape in a field only leaves the field.
  assert.equal(await fx.page.locator('#job').isVisible(), true);
});

browserTest('Ctrl+Enter in #msg posts say', async (fx) => {
  await fx.open(`${WS}/${JOBS.working}`);
  const box = fx.page.locator('#msg');
  await eventually(() => box.isEnabled(), true);
  await box.fill('Use the new helper.');
  const request = fx.posted(`api/jobs/${WS}/${JOBS.working}/say`);
  await box.press('Control+Enter');
  assert.deepEqual((await request).postDataJSON(), { message: 'Use the new helper.' });
  await eventually(async () => fx.actions.calls.map((call) => [call.method, ...call.args]), [['say', WS, JOBS.working, 'Use the new helper.']]);
});

// The hand-over panel of a handed-over job (created here, not in the shared fixture, so the board's
// tests keep their jobs) leads to its Merge request screen: the text and the side panel side by side
// at 1280 px, stacked at 600 px, and no horizontal scroll.
browserTest('job page: the hand-over panel leads to the Merge request screen, its two columns side by side at 1280 px and stacked at 600 px, without a horizontal scroll', async (fx) => {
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
  await fx.page.setViewportSize({ width: 1280, height: 900 });
  await fx.open(`${WS}/${ticket}`);
  await fx.page.locator('#handover-panel .ho-next').getByRole('button', { name: 'View merge request' }).click();
  await eventually(() => fx.page.locator('#mrActions .mr-act .btn').allInnerTexts(), ['Open merge request', 'I opened the MR', 'Refresh MR status', 'Merged — archive']);
  assert.equal(new URL(fx.page.url()).hash, `#${WS}/${ticket}/mr`);
  const boxes = async () => Promise.all([fx.page.locator('#mrMain').boundingBox(), fx.page.locator('#mrSide').boundingBox()]);
  const noScroll = (): Promise<boolean> => fx.page.evaluate(() => [document.documentElement, document.getElementById('job')!, document.getElementById('scrMr')!]
    .every((node) => node.scrollWidth <= node.clientWidth));

  // Side by side: the text on the left, the side panel on its right.
  const [a, b] = await boxes();
  assert.ok(a !== null && b !== null);
  assert.ok(Math.abs(a.y - b.y) < 1, `same top: ${a.y} and ${b.y}`);
  assert.ok(b.x >= a.x + a.width, `side right of the text: ${a.x}+${a.width} and ${b.x}`);
  assert.equal(await noScroll(), true);

  // Stacked at 980 px and below: the side panel under the text, as far left, inside the viewport.
  await fx.page.setViewportSize({ width: 600, height: 900 });
  await eventually(async () => {
    const [top, bottom] = await boxes();
    return top !== null && bottom !== null && bottom.y >= top.y + top.height && Math.abs(top.x - bottom.x) < 1 && bottom.x + bottom.width <= 600;
  }, true);
  assert.equal(await noScroll(), true);
});

// SF-308-3: Discuss the result of a waiting job whose ticket Claude Code plans. claude.ai is a
// route stub: no network.
browserTest('job page (SF-308-3): Claude Code plans the ticket: Discuss the result ↗ opens its session in a new page, the message on the clipboard; with no session, Discuss the result posts discuss and the session it started shows', async (fx) => {
  const link = 'https://claude.ai/code/session_01Ab';
  const { iteration } = (await fx.jobs.read(WS, JOBS.gate))!;
  fx.setup.owners.set(JOBS.gate, 'claude_code');
  fx.planner.sessions.set(`${WS}/${JOBS.gate}`, { workspace: WS, ticket: JOBS.gate, name: `sf-plan-${WS}-${JOBS.gate}`, id: 'planner-0', pid: process.pid, started_at: '2026-11-01T10:40:00.000Z', link });
  const context = fx.page.context();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(fx.url).origin });
  await context.route('https://claude.ai/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>The planner session</title>' }));
  await fx.open(`${WS}/${JOBS.gate}`);
  const menu = fx.page.locator('#jhead [data-jobmenu]');
  const discuss = fx.page.locator('#jhead .job-menu #planner-discuss-link');
  await discuss.waitFor({ state: 'attached' });
  await menu.click();
  await discuss.waitFor();
  assert.deepEqual([await discuss.innerText(), await discuss.getAttribute('target'), await discuss.getAttribute('rel')], ['Discuss the result ↗', '_blank', 'noopener noreferrer']);
  const opened = context.waitForEvent('page');
  await discuss.click();
  const tab = await opened;
  await tab.waitForLoadState();
  assert.equal(tab.url(), link);
  await tab.close();
  await eventually(() => fx.page.evaluate(() => navigator.clipboard.readText()), resultConversation(WS, JOBS.gate, 'claude_code'));

  // No session: the button posts discuss, and the session started on this result shows its line.
  fx.planner.sessions.clear();
  await fx.page.reload();
  await fx.page.waitForFunction(() => document.getElementById('health-light')?.dataset.stream === 'live');
  const start = fx.page.locator('#planner-discuss-button');
  await start.waitFor({ state: 'attached' });
  await menu.click();
  await start.waitFor();
  const request = fx.posted(`api/tickets/${WS}/${JOBS.gate}/planner/discuss`);
  await start.click();
  assert.deepEqual((await request).postDataJSON(), {});
  const running = fx.page.locator('#jhead .job-menu [role="menuitem"] .muted').filter({ hasText: 'Planner session' });
  await eventually(() => running.textContent().catch(() => ''), `Planner session "sf-plan-${WS}-${JOBS.gate}" runs; its link shows here once it first waits for you, or find it under that name in the Claude app or on claude.ai/code.`);
  assert.deepEqual(fx.planner.starts, [[WS, JOBS.gate, { iteration }]]);
  assert.equal(await fx.page.locator('#jhead [data-act="planner-copy"]').count(), 0);
  assert.equal(await fx.page.locator('#planner').isVisible(), false);
  assert.deepEqual(fx.problems, []);
});

// A job of a workflow of the workspace's own steps: each has run once, the last one failed and sent it
// back to the step `here`, which is in place. Each visit has its entry in the Stream.
const OWN_TICKET = 'SF-O1';
const OWN_IDS = Array.from({ length: 20 }, (_, index) => (index === 19 ? 'compare_translations_of_greeting' : `read_part_${index + 1}`));
// With seen only so many of the first steps have run, and the last of these sent it back. With
// implementer the steps stand before Implement, where they have no condition and no edge, and the job has
// its three tabs.
interface OwnSteps { ids: readonly string[]; here: string; when: Readonly<Record<string, Predicate>>; transitions: NonNullable<Template['transitions']>; seen?: number; implementer?: boolean }
const TWENTY_STEPS: OwnSteps = {
  ids: OWN_IDS, here: OWN_IDS[2]!, when: { [OWN_IDS[3]!]: { result: OWN_IDS[1]!, status: 'pass' } },
  transitions: [{ id: 'again', from: { node: OWN_IDS[19]!, status: 'fail' }, to: OWN_IDS[2]!, cap: 3 }],
};
// Names of one unbroken word each. Every step but the first has a condition, and every step leads to
// the two after it on a pass and on a fail.
const longName = (index: number): string => `compare${'translations'.repeat(5)}${String.fromCharCode(97 + index)}`;
function longSteps(count: number): OwnSteps {
  const ids = Array.from({ length: count }, (_, index) => longName(index));
  const seen = Math.min(4, count - 1);
  const here = ids[seen - 1]!;
  return {
    ids, here, seen, when:Object.fromEntries(ids.slice(1).map((id): [string, Predicate] => [id, { result: ids[0]!, status: 'pass' }])),
    transitions: [
      ...ids.flatMap((node, index) => ids.slice(index + 1, index + 3).flatMap((to, step) => (['pass', 'fail'] as const).map((status) => ({ id: `edge_${index}_${step}_${status}`, from: { node, status }, to })))),
      { id: 'again', from: { node: ids[count - 1]!, status: 'fail' as const }, to: here, cap: 3 },
    ],
  };
}
// With said the workflow has completed after its last step, which said that. The first step left comments
// and no words of its own.
async function writeOwnSteps(fx: Fixture, { ids, here, when, transitions, seen = ids.length, implementer = false }: OwnSteps = TWENTY_STEPS, said?: string, comments: readonly string[] = []): Promise<void> {
  const ran = ids.slice(0, seen);
  const lastId = ran.at(-1)!;
  const at = (minutes: number): string => new Date(Date.parse('2026-11-01T10:00:00.000Z') + minutes * 60_000).toISOString();
  const start = at(0);
  const job: Job = {
    workspace: WS, ticket: OWN_TICKET, branch: `${OWN_TICKET}-work`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: said === undefined ? 'running_step' : 'completed', engine: 'workflow', iteration: 0, session_id: null, mr: null,
    created_at: start, updated_at: said === undefined ? start : at(ids.length + 1), ...(said === undefined ? {} : { completion_note: 'The branch stays: it has settings of its own.' }),
  };
  await fx.jobs.write(job);
  const steps = ids.map((id): Step => ({ id, executor: 'claude', action: 'skill', skills: ['read'], findings: 'comments', ...(when[id] === undefined || implementer ? {} : { when: when[id] }) }));
  if (implementer) {
    steps.push({ id: 'implement', executor: 'claude', action: 'implement' });
  }
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: 'greetings', required_check_ids: [], floor_gaps: [], command_fingerprints: {},
    workflow: {
      schema_version: 1, id: 'greetings', limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false },
      bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { skill: { executor: 'claude', handler: 'skill' }, ...(implementer ? { implement: { executor: 'claude', handler: 'implement' } } : {}) } },
      flow: { id: 'root', kind: 'sequential', children: steps }, ...(implementer ? {} : { transitions }),
    },
  };
  const digest = workflowSnapshotDigest(payload);
  const dir = fx.jobs.dir(WS, OWN_TICKET);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const attempt = (n: number): string => `20261101T100000000Z-${String(n).padStart(8, '0')}`;
  const status = (id: string): 'pass' | 'fail' => (id === lastId && said === undefined ? 'fail' : 'pass');
  const visits = said === undefined ? [...ran, here] : ran;
  const checkpoint: WorkflowCheckpointV1 = {
    schema_version: 1, workspace: WS, ticket: OWN_TICKET, created_at: start, snapshot_digest: digest, position: { stepId: visits.at(-1)!, attempt: attempt(visits.length) },
    attempts: Object.fromEntries(visits.map((stepId, index) => [attempt(index + 1), { stepId, startedAt: start, usageKeys: [], disposition: index === ran.length ? 'active' as const : 'completed' as const, artifacts: [] }])),
    results: Object.fromEntries(ran.map((stepId, index) => [stepId, { stepId, attempt: attempt(index + 1), status: status(stepId), findings: [] }])),
    counters: { iterations: 0, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
    decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
  };
  // A visit is bound to what its session saved, as the engine binds it.
  const bind = async (n: number, summary: string, texts: readonly string[]): Promise<void> => {
    const [visit, session] = [attempt(n), attempt(n + 100)];
    const published = (await recordLaunchedResult(fx.jobs, job, 0, session, (_scrub, id) => ({
      ...skillResult(0, visits[n - 1]!, { status: 'pass', reason: null, findings: texts.map((text) => ({ severity: 'advice', path: null, line: null, text, source: visits[n - 1]! })) },
        { model: null, model_version: null, effort: null, seconds: 1, cost_usd: 0, tokens: null, role: 'advisory' }, id),
      own: { workflow_attempt: visit, started_at: start, ended_at: start, summary, left_out: 0, routable: true, error: null },
    })))!;
    Object.assign(checkpoint.attempts[visit]!, {
      own_launch: { session, iteration: 0 }, adapterAttempt: session,
      resultRef: { path: published.path, attempt: session, iteration: 0, step: 'skill', sha256: createHash('sha256').update(await readFile(join(dir, published.path))).digest('hex') },
    });
  };
  if (comments.length > 0) {
    await bind(1, '', comments);
  }
  if (said !== undefined) {
    await bind(visits.length, said, []);
  }
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
  await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: start, iteration: 0, state: { from: 'starting', to: 'running_step' } });
  for (const [index, step] of ran.entries()) {
    const count = index === 0 ? comments.length : 0;
    await fx.jobs.appendEvent(WS, OWN_TICKET, {
      ts: at(index + 1), iteration: 0, type: 'own_step', step, attempt: count > 0 ? attempt(index + 101) : null, summary: `What ${step} read.`, comments: count, to_fix: 0, ...(status(step) === 'fail' ? { error: 'The translations differ.' } : {}),
    });
  }
  if (said !== undefined) {
    await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: at(ids.length + 1), iteration: 0, state: { from: 'running_step', to: 'completed' } });
  }
}
// The buttons below the Stream and the line beside Pause, all in the window and inside its width.
async function buttonsInReach(fx: Fixture, names: readonly string[], where: string): Promise<void> {
  const acts = fx.page.locator('#acts');
  assert.deepEqual(await acts.locator('button').allInnerTexts(), names, where);
  const { width, height } = fx.page.viewportSize()!;
  for (const part of await acts.locator(':scope > *').all()) {
    const box = (await part.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height, `${await part.innerText()} ${JSON.stringify(box)}: ${where}`);
  }
}
const PAUSE_LINE = 'Pause stops the step; Resume runs it again.';

browserTest('job page: the steps of a workflow without an Implementer stand in one row above the Stream at 1280, 1000 and 390 px, open to all 20 with the Stream in reach and no tabs, and lead to their entries', async (fx) => {
  await writeOwnSteps(fx);
  const { page } = fx;
  const list = page.getByRole('list', { name: 'Workflow progress' });
  const cells = list.locator(':scope > li');
  const height = 900;
  const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
  const fits = (): Promise<boolean[]> => page.evaluate(() => ['job-own-steps', 'jhead', 'job'].map((id) => document.getElementById(id)!).concat(document.documentElement).map((node) => node.scrollWidth <= node.clientWidth));
  for (const [width, room, words] of [[1280, 7, ['1 earlier', '14 more']], [1000, 5, ['1 earlier', '16 more']], [390, 3, ['2 earlier', '17 more']]] as const) {
    await page.setViewportSize({ width, height });
    await fx.open(`${WS}/${OWN_TICKET}`);
    await list.getByRole('link', { name: 'Read part 3', exact: true }).waitFor();
    assert.equal(await page.locator('#jhead .sentence').innerText(), 'Read part 3 is running, 2nd time');
    // One row: every cell begins at the same height, in the room of the width.
    assert.deepEqual([await cells.count(), await cells.first().innerText(), await cells.last().innerText()], [room, ...words]);
    assert.equal(new Set(await cells.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)))).size, 1);
    assert.match(await list.locator('[aria-current="step"]').innerText(), /^Read part 3\s+running, 2nd time$/);
    assert.deepEqual(await fits(), [true, true, true, true], `folded at ${width}`);
    // In the head, or on a phone at the beginning of the record.
    assert.equal(await page.locator(width < 768 ? '#jhead-record #job-own-steps' : '#jhead #job-own-steps').count(), 1, `at ${width}`);
    const row = await box('#job-own-steps');
    assert.ok(row.y + row.height <= (await box(width < 768 ? '#streamwrap' : '#job-scroll')).y, `the row stands above the Stream at ${width}`);

    await page.getByRole('button', { name: 'Show all 20 steps' }).click();
    assert.equal(await cells.count(), 20);
    assert.deepEqual(await fits(), [true, true, true, true], `open at ${width}`);
    if (width >= 768) {
      assert.ok((await box('#job-own-steps')).height <= height * 0.36 + 1, `the open list keeps its frame at ${width}`);
    }
    // The head, which has no tabs, and a part of the record stay in the window.
    const [head, record] = [await box('#jhead'), await box('#job-scroll')];
    assert.ok(head.y + head.height <= record.y + 1 && record.y + record.height <= height && record.height >= 100, `head ${JSON.stringify(head)}, record ${JSON.stringify(record)} at ${width}`);
    assert.equal(await page.getByRole('tab').count(), 0, `at ${width}`);
    await buttonsInReach(fx, ['Pause', 'Stop…'], `at ${width}`);
    assert.equal(await page.locator('#pause-note').innerText(), PAUSE_LINE);
    await list.getByRole('link', { name: 'Compare translations of greeting' }).click();
    await eventually(() => page.evaluate(() => document.activeElement?.querySelector('[data-own-step]')?.getAttribute('data-own-step') ?? ''), OWN_IDS[19]!);
    const entry = (await page.locator('#stream li.e:focus').boundingBox())!;
    assert.ok(entry.y >= record.y - 1 && entry.y + entry.height <= record.y + record.height + 1, `the entry is in sight at ${width}: ${JSON.stringify([entry, record])}`);
    await page.getByRole('button', { name: 'Show fewer steps' }).click();
    assert.equal(await cells.count(), room);
  }
  // The row takes its room anew when the window changes.
  await page.setViewportSize({ width: 1280, height });
  await eventually(() => cells.count(), 7);
  // The next step begins with a write of the checkpoint alone, and the page follows the server's news.
  const path = join(fx.jobs.dir(WS, OWN_TICKET), CHECKPOINT_FILE);
  const next = '20261101T100000000Z-00000022';
  const saved = JSON.parse(await readFile(path, 'utf8')) as WorkflowCheckpointV1;
  const third = saved.position.attempt!;
  await writeFile(path, JSON.stringify({
    ...saved, position: { stepId: OWN_IDS[3], attempt: next }, results: { ...saved.results, [OWN_IDS[2]!]: { stepId: OWN_IDS[2], attempt: third, status: 'pass', findings: [] } },
    attempts: { ...saved.attempts, [third]: { ...saved.attempts[third], disposition: 'completed' }, [next]: { stepId: OWN_IDS[3], startedAt: saved.created_at, usageKeys: [], disposition: 'active', artifacts: [] } },
  }));
  fx.dashboard.refreshJob(WS, OWN_TICKET);
  await eventually(() => page.locator('#jhead .sentence').innerText(), 'Read part 4 is running, 2nd time');
  assert.match(await list.locator('[aria-current="step"]').innerText(), /^Read part 4\s+running, 2nd time$/);
  assert.deepEqual(fx.problems, []);
});

// What reaches out of its box at the side, in the element and in all that stands in it.
const tooWide = (fx: Fixture, selector: string): Promise<string[]> => fx.page.locator(selector).evaluateAll((nodes) => nodes.flatMap((node) => [node, ...node.querySelectorAll('*')])
  .filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth).map((node) => `${node.className}: ${node.scrollWidth} in ${node.clientWidth}`));

for (const count of [3, 20]) {
  browserTest(`job page: ${count} steps with long names, conditions and edges scroll in the frame of their row, or on a phone with the record, with the record in reach`, async (fx) => {
    await writeOwnSteps(fx, longSteps(count));
    const { page } = fx;
    const row = page.locator('#job-own-steps');
    for (const [width, height] of [[1280, 900], [1280, 720], [1000, 900], [390, 900], [390, 800]] as const) {
      await page.setViewportSize({ width, height });
      await fx.open(`${WS}/${OWN_TICKET}`);
      // The row has its room, and the links of the steps that ran, once the entries are there.
      const room = width >= 1160 ? 7 : width >= 768 ? 5 : 3;
      const drawn = (): Promise<[number, number]> => row.evaluate((node) => [node.children.length, [...node.querySelectorAll('li:not(.hidden-steps)')].filter((step) => step.querySelector('a') === null && step.querySelector('span')?.textContent !== 'not yet').length]);
      await eventually(drawn, [Math.min(count, room), 0]);
      const phone = width < 768;
      const steps = phone ? '#jhead-record .job-own-strip' : '#jhead .job-own-strip';
      assert.deepEqual(await tooWide(fx, `${steps}, #jhead .sentence, #composer-sentence`), [], `at ${width}`);
      if (count === 20) {
        await page.getByRole('button', { name: 'Show all 20 steps' }).click();
        assert.deepEqual([await row.locator(':scope > li').count(), await tooWide(fx, steps)], [20, []], `open at ${width}`);
      }
      // Scrolled to its end, the row shows its last line. It is measured in one go, as news draws it again.
      const at = await row.evaluate((node) => {
        document.getElementById('job-scroll')!.scrollTop = 0;
        node.scrollTop = node.scrollHeight;
        const edges = (part: Element): { top: number; bottom: number } => (({ top, bottom }) => ({ top, bottom }))(part.getBoundingClientRect());
        return {
          whole: node.scrollHeight, frame: edges(node), end: Math.max(...[...node.querySelectorAll('li > :last-child')].map((line) => edges(line).bottom)),
          head: edges(document.getElementById('jhead')!), record: edges(document.getElementById('job-scroll')!),
        };
      });
      const { whole, frame, end, head, record } = at;
      const where = `${JSON.stringify(at)} at ${width} x ${height}`;
      const high = frame.bottom - frame.top;
      assert.ok(phone ? Math.abs(whole - high) <= 1 && frame.top >= record.top : high <= height * 0.36 + 1 && head.bottom >= frame.bottom, `the row in its place: ${where}`);
      if (count === 20) {
        assert.ok(phone ? frame.bottom > record.bottom : whole > high + 1, `the open list scrolls: ${where}`);
      }
      assert.ok(end <= frame.bottom, `its last line: ${where}`);
      assert.ok(head.bottom <= record.top + 1 && record.bottom <= height && record.bottom - record.top >= 100, `the head and the record: ${where}`);
      await buttonsInReach(fx, ['Pause', 'Stop…'], where);
      assert.equal(await page.locator('#pause-note').innerText(), PAUSE_LINE);
      await row.getByRole('link').first().click();
      await eventually(() => page.evaluate(() => document.activeElement?.id.startsWith('workflow-entry-') ?? false), true);
      const entry = (await page.locator('#stream li.e:focus').boundingBox())!;
      assert.ok(entry.y < record.bottom && entry.y + entry.height > record.top, `the entry is in sight: ${where}`);
      if (count === 20) {
        await page.getByRole('button', { name: 'Show fewer steps' }).click();
      }
    }
    assert.deepEqual(fx.problems, []);
  });
}

// A result of 2,000 characters, its last line one that no card has room for.
const LAST_LINE = `The second greeting is the warmest of the three, ${'and it is as short as the first one '.repeat(8)}with ${'translations'.repeat(8)}.`;
const LONG_RESULT = `${'What the three greetings say to a reader who is new here. '.repeat(40).slice(0, 1998 - LAST_LINE.length)}\n\n${LAST_LINE}`;

browserTest('job page: a completed workflow of 20 steps opens at its Result of 2,000 characters without tabs; one scroll reaches its end by keyboard, the folded steps and the question before Archive; the line of an earlier step leads to its visit; its card on the Board says the last line on one line', async (fx) => {
  assert.equal(LONG_RESULT.length, 2000);
  await writeOwnSteps(fx, TWENTY_STEPS, LONG_RESULT, ['[change] Name the reader.', 'The first one is short.']);
  const { page } = fx;
  const panel = page.getByRole('region', { name: 'Result' });
  for (const [width, height] of [[1280, 900], [1280, 720], [390, 800], [360, 800]] as const) {
    await page.setViewportSize({ width, height });
    // From the Board each time: an opening of its own.
    await fx.open('board');
    await fx.open(`${WS}/${OWN_TICKET}`);
    await panel.waitFor();
    assert.deepEqual([await panel.locator('.bh').innerText(), await panel.locator('.summary').allInnerTexts()].flat().map((text) => text.replace(/\s+/g, ' ')), [
      'Result: Compare translations of greeting the last of 1 step · no comments · $0.00 · 1 s', LONG_RESULT.replace(/\s+/g, ' '), 'The branch stays: it has settings of its own.',
    ]);
    assert.deepEqual([await panel.locator('.also').allInnerTexts(), await page.getByRole('tab').count(), await page.locator('#jhead .sentence').innerText()], [['Read part 1: 2 comments'], 0, 'Results']);
    // The Result is what the reader sees first, whole in the scroll that the Stream shares.
    await page.locator('#streamwrap[data-stream-opened]').waitFor();
    const scroll = page.locator('#job-scroll');
    assert.equal(await scroll.evaluate((node) => node.scrollTop), 0);
    const whole = await panel.evaluate((node) => [node.scrollHeight - node.clientHeight, getComputedStyle(node).overflowY]);
    assert.deepEqual(whole, [0, 'visible'], `the Result has no scroll of its own at ${width} x ${height}`);
    for (const steps of ['folded', 'open']) {
      if (steps === 'open') {
        await page.getByRole('button', { name: 'Show all 20 steps' }).click();
      }
      const at = await page.evaluate(() => Object.fromEntries(['#jhead', '#last-review', '#streamwrap', '#job-scroll', '#composer', '#composer-sentence', '#acts'].map((selector) => {
        const { top, bottom } = document.querySelector(selector)!.getBoundingClientRect();
        return [selector, [top, bottom] as [number, number]];
      })));
      const where = `${JSON.stringify(at)} ${steps} at ${width} x ${height}`;
      const record = at['#job-scroll']!;
      assert.ok(at['#jhead']![1] <= record[0] + 1, `the head: ${where}`);
      // Archive stands beside what it does, at the right, at every width.
      assert.ok(at['#acts']![0] < at['#composer-sentence']![1] && at['#composer-sentence']![0] < at['#acts']![1], `one row: ${where}`);
      const [words, archive] = [(await page.locator('#composer-sentence').boundingBox())!, (await page.locator('#archive-button').boundingBox())!];
      assert.ok(archive.x >= words.x + words.width && archive.x + archive.width <= width, `Archive at the right: ${JSON.stringify([words, archive])} ${where}`);
      assert.deepEqual(await tooWide(fx, '#composer'), [], where);
      assert.equal(await page.locator('#planner').isVisible(), false, `the planning chat is in Job ▾: ${where}`);
      assert.ok(record[1] - record[0] >= 100 && record[1] <= at['#composer']![0] + 1 && at['#composer']![1] <= height, `the record: ${where}`);
      assert.ok(at['#last-review']![1] <= at['#streamwrap']![0] + 1, `the Result above the Stream: ${where}`);
      assert.deepEqual(await tooWide(fx, '#last-review'), [], where);
      await buttonsInReach(fx, ['Archive…'], where);
    }
    // Whether the lower edge of the element stands in the scroll's window.
    const endsInSight = (selector: string): Promise<boolean> => page.evaluate((target) => {
      const [node, box] = [document.querySelector(target)!.getBoundingClientRect(), document.getElementById('job-scroll')!.getBoundingClientRect()];
      return node.bottom > box.top && node.bottom <= box.bottom + 1;
    }, selector);
    // The steps are folded, and the row says how much there is to read.
    const steps = page.locator('#stream .rhead');
    assert.deepEqual([await steps.getAttribute('aria-expanded'), await page.locator('#stream li.e').count(), await page.locator('#composer-sentence b').innerText()], ['false', 0, 'Read: 2 comments in 1 step.']);
    // The keyboard goes on from the Result to its end, and to the end of the Stream.
    await panel.focus();
    for (let presses = 0; presses < 30 && !(await endsInSight('#last-review .summary:last-child')); presses += 1) {
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(150);
    }
    assert.equal(await endsInSight('#last-review .summary:last-child'), true, `the end of the Result at ${width} x ${height}`);
    await page.keyboard.press('End');
    await eventually(() => endsInSight('#streamwrap'), true);
    // The question before Archive stands at the end of the record, with both answers in its window.
    await page.locator('#archive-button').click();
    await eventually(() => endsInSight('#confirm-ok'), true);
    await eventually(() => endsInSight('#confirm-cancel'), true);
    assert.equal(await page.locator('#job-scroll > #stream-confirm-slot > #confirm').count(), 1);
    await page.locator('#confirm-cancel').click();
    // The line of the first step opens the steps by keyboard and leads to its visit.
    await panel.getByRole('link', { name: 'Read part 1: 2 comments' }).focus();
    await page.keyboard.press('Enter');
    await eventually(() => page.evaluate(() => document.activeElement?.querySelector('[data-own-step]')?.getAttribute('data-own-step') ?? ''), OWN_IDS[0]!);
    assert.equal(await steps.getAttribute('aria-expanded'), 'true');
    const [visit, frame] = [page.locator('#stream li.e:focus'), (await page.locator('#job-scroll').boundingBox())!];
    const place = (await visit.boundingBox())!;
    assert.ok(place.y >= frame.y - 1 && place.y < frame.y + frame.height, `the visit is in sight: ${JSON.stringify([place, frame])} at ${width} x ${height}`);
    assert.deepEqual(await visit.locator('.finding .kind').allTextContents(), ['Change']);
    // The list stays open for the next size otherwise.
    await page.getByRole('button', { name: 'Show fewer steps' }).click();
  }

  const card = page.locator(`#cols .card[data-key="${WS}/${OWN_TICKET}"]`);
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await fx.open('board');
    if (!(await card.isVisible())) {
      await page.locator('#board').getByRole('button', { name: 'Results to read' }).click();
    }
    const say = card.locator('.say');
    assert.equal(await say.textContent(), LAST_LINE);
    const [inner, outer] = [(await say.boundingBox())!, (await card.boundingBox())!];
    const line = await say.evaluate((node) => ({ cut: node.scrollWidth > node.clientWidth, ellipsis: getComputedStyle(node).textOverflow, lines: node.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(node).fontSize) }));
    const where = `${JSON.stringify({ inner, outer, line })} at ${width}`;
    assert.ok(inner.x >= outer.x && inner.x + inner.width <= outer.x + outer.width && outer.x + outer.width <= width, `inside its card: ${where}`);
    assert.ok(line.cut && line.ellipsis === 'ellipsis' && line.lines < 2, `one line: ${where}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), where);
    await card.getByRole('button', { name: 'Results' }).waitFor();
  }
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: the old addresses of the tabs of a running workflow without an Implementer lead to its one view in the same entry of the history, and c and m do nothing there', async (fx) => {
  await writeOwnSteps(fx);
  const { page } = fx;
  const entries = (): Promise<number> => page.evaluate(() => history.length);
  for (const screen of ['changes', 'mr']) {
    await fx.open('board');
    await fx.open(`${WS}/${OWN_TICKET}`);
    await eventually(() => page.getByRole('tab').count(), 0);
    await fx.open('board');
    const before = await entries();
    await fx.open(`${WS}/${OWN_TICKET}/${screen}`);
    await eventually(() => page.evaluate(() => location.hash), `#${WS}/${OWN_TICKET}`);
    await eventually(() => page.locator('#scrStream').isVisible(), true);
    assert.deepEqual([await page.getByRole('tab').count(), await page.locator('#scrChanges').isVisible(), await page.locator('#scrMr').isVisible(), await entries() - before], [0, false, false, 1], screen);
    await page.keyboard.press('c');
    await page.keyboard.press('m');
    assert.deepEqual([await page.evaluate(() => location.hash), await page.locator('#scrStream').isVisible()], [`#${WS}/${OWN_TICKET}`, true], screen);
    // Back does not visit the old address.
    await page.goBack();
    await eventually(() => page.evaluate(() => location.hash), '#board');
  }
  assert.deepEqual(fx.problems, []);
});

// ---------- The place in a long record ----------

const LONG = 60;
const textEvent = (ts: string, text: string, iteration = 0): EventRecord => ({ ts, iteration, message: { type: 'assistant', message: { content: [{ type: 'text', text }] } } });
const partName = (n: number): string => `The work goes on, part ${n}.`;
// A job with a record of 60 messages, far longer than the window, before what happened last.
async function writeLong(fx: Fixture, ticket: string, from: string, patch: Partial<Job> = {}, last: readonly EventRecord[] = []): Promise<void> {
  const job = (await fx.jobs.read(WS, from))!;
  await fx.jobs.write({ ...job, ticket, branch: `${ticket}-work`, iteration: 0, ...patch });
  await fx.jobs.appendEvent(WS, ticket, { ts: '2026-11-01T10:10:00.000Z', iteration: 0, state: { from: 'starting', to: 'working' } });
  await fx.jobs.appendEvent(WS, ticket, { ts: '2026-11-01T10:11:00.000Z', iteration: 0, prompt: `/implement .software-factory/${ticket}.md` });
  await addParts(fx, ticket, 1, LONG);
  for (const event of last) {
    await fx.jobs.appendEvent(WS, ticket, event);
  }
}
async function addParts(fx: Fixture, ticket: string, first: number, last: number, iteration = 0): Promise<void> {
  for (let n = first; n <= last; n += 1) {
    await fx.jobs.appendEvent(WS, ticket, textEvent(`2026-11-01T1${2 + Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}:00.000Z`, partName(n), iteration));
  }
}
const opened = (fx: Fixture): Promise<void> => fx.page.locator('#streamwrap[data-stream-opened]').waitFor();
const scrollTop = (fx: Fixture): Promise<number> => fx.page.locator('#job-scroll').evaluate((node) => node.scrollTop);
const fromEnd = (fx: Fixture): Promise<number> => fx.page.locator('#job-scroll').evaluate((node) => Math.round(node.scrollHeight - node.clientHeight - node.scrollTop));
const atEnd = async (fx: Fixture): Promise<boolean> => (await fromEnd(fx)) <= 1;
const newEntries = (fx: Fixture) => fx.page.getByRole('button', { name: 'New entries' });
const part = (fx: Fixture, n: number) => fx.page.locator('#stream li.e', { hasText: partName(n) });
// The wheel is the reader's own scroll: it moves the record by so many pixels.
async function wheel(fx: Fixture, by: number): Promise<void> {
  const box = (await fx.page.locator('#job-scroll').boundingBox())!;
  const before = await scrollTop(fx);
  await fx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await fx.page.mouse.wheel(0, by);
  await eventually(async () => Math.abs((await scrollTop(fx)) - before - by) <= 1, true);
}

browserTest('job page: a long record opens at its end while the job works, at the decision when it stopped, at the top when it is paused, and at the step that a link names', async (fx) => {
  const { page } = fx;
  await writeLong(fx, 'SF-L1', JOBS.working);
  await writeLong(fx, 'SF-L2', JOBS.gate, {}, [{ ts: '2026-11-01T14:00:00.000Z', iteration: 0, state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'gate_rounds', message: 'Codex asked for fixes 2 times, the limit.' } } }]);
  await writeLong(fx, 'SF-L3', JOBS.working, { state: 'paused' }, [{ ts: '2026-11-01T14:00:00.000Z', iteration: 0, state: { from: 'working', to: 'paused' } }]);
  await writeOwnSteps(fx, { ...TWENTY_STEPS, implementer: true });
  await fx.open(`${WS}/SF-L1`);
  await opened(fx);
  assert.deepEqual([await atEnd(fx), await scrollTop(fx) > 0, await newEntries(fx).isVisible()], [true, true, false]);
  await fx.open(`${WS}/SF-L2`);
  await opened(fx);
  // The detail of the job draws the record again right after the opening, so both are measured in one step.
  const beginsInSight = (selector: string): Promise<boolean> => page.evaluate((target) => {
    const [node, frame] = [document.querySelector(target)?.getBoundingClientRect(), document.getElementById('job-scroll')!.getBoundingClientRect()];
    return node !== undefined && node.top >= frame.top - 1 && node.top < frame.bottom;
  }, selector);
  await eventually(() => beginsInSight('#stopblock'), true);
  assert.ok(await scrollTop(fx) > 0);
  await fx.open(`${WS}/SF-L3`);
  await opened(fx);
  assert.deepEqual([await scrollTop(fx), await atEnd(fx)], [0, false]);

  // From Changes, before the Stream was seen: the link's step counts, and not the end of the running job.
  await fx.open(`${WS}/${OWN_TICKET}/changes`);
  await page.getByRole('button', { name: 'Show all 20 steps' }).click();
  await page.locator('#job-own-steps').getByRole('link', { name: 'Read part 1', exact: true }).click();
  await eventually(() => page.evaluate(() => document.activeElement?.querySelector('[data-own-step]')?.getAttribute('data-own-step') ?? ''), OWN_IDS[0]!);
  await eventually(() => beginsInSight('#stream li.e:focus'), true);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: a new entry is followed at the end; away from it the place holds and New entries leads to the end and goes', async (fx) => {
  await writeLong(fx, 'SF-L1', JOBS.working);
  await fx.open(`${WS}/SF-L1`);
  await opened(fx);
  await addParts(fx, 'SF-L1', 61, 62);
  await part(fx, 62).waitFor();
  await eventually(() => atEnd(fx), true);
  assert.equal(await newEntries(fx).isVisible(), false);
  await wheel(fx, -500);
  const place = await scrollTop(fx);
  await addParts(fx, 'SF-L1', 63, 63);
  await newEntries(fx).waitFor();
  assert.equal(await scrollTop(fx), place);
  // The button stands in the window, over the record's lower edge.
  const [at, record] = [(await newEntries(fx).boundingBox())!, (await fx.page.locator('#job-scroll').boundingBox())!];
  assert.ok(at.y >= record.y && at.y + at.height <= record.y + record.height + 1, JSON.stringify([at, record]));
  await newEntries(fx).click();
  await eventually(() => atEnd(fx), true);
  await eventually(() => newEntries(fx).isVisible(), false);
  assert.equal(await activeId(fx), 'streamwrap');
  // The reader's own way to the end takes the button away too.
  await wheel(fx, -500);
  await addParts(fx, 'SF-L1', 64, 64);
  await newEntries(fx).waitFor();
  await fx.page.locator('#job-scroll').evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await eventually(() => newEntries(fx).isVisible(), false);
  assert.deepEqual(fx.problems, []);
});

for (const [screen, name] of [['changes', 'Changes'], ['mr', 'Merge request']] as const) {
  browserTest(`job page: ${name} and back keeps the place in the Stream, at the end and earlier, and what came meanwhile stands behind New entries`, async (fx) => {
    const { page } = fx;
    await writeLong(fx, 'SF-L1', JOBS.working);
    await fx.open(`${WS}/SF-L1`);
    await opened(fx);
    // The message row grows when the detail comes and takes its one line a moment later. The end moves with it,
    // so the place is read after that.
    await eventually(() => page.locator('#msg').isEnabled(), true);
    await page.waitForTimeout(400);
    let next = LONG + 1;
    for (const by of [0, -700]) {
      await eventually(() => atEnd(fx), true);
      if (by !== 0) {
        await wheel(fx, by);
      }
      const place = await scrollTop(fx);
      await page.locator(`#jhead [data-goto="${screen}"]`).click();
      await page.locator('#scrStream').waitFor({ state: 'hidden' });
      await addParts(fx, 'SF-L1', next, next + 1);
      // The page has them while the other tab is in sight.
      await part(fx, next + 1).waitFor({ state: 'attached' });
      await page.locator('#jhead [data-goto="stream"]').click();
      await newEntries(fx).waitFor();
      assert.deepEqual([await scrollTop(fx), await atEnd(fx)], [place, false], `from ${by}`);
      await newEntries(fx).click();
      await eventually(() => atEnd(fx), true);
      await eventually(() => newEntries(fx).isVisible(), false);
      next += 2;
    }
    assert.deepEqual(fx.problems, []);
  });
}

browserTest('job page: a job at work that is opened on Changes shows the end of its Stream at the first visit, and keeps the place at the next', async (fx) => {
  const { page } = fx;
  await writeLong(fx, 'SF-L1', JOBS.working);
  await fx.open(`${WS}/SF-L1/changes`);
  await part(fx, LONG).waitFor({ state: 'attached' });
  await addParts(fx, 'SF-L1', 61, 62);
  await part(fx, 62).waitFor({ state: 'attached' });
  await page.locator('#jhead [data-goto="stream"]').click();
  await opened(fx);
  await eventually(() => atEnd(fx), true);
  assert.equal(await newEntries(fx).isVisible(), false);
  const place = await scrollTop(fx);
  await page.locator('#jhead [data-goto="changes"]').click();
  await addParts(fx, 'SF-L1', 63, 64);
  await part(fx, 64).waitFor({ state: 'attached' });
  await page.locator('#jhead [data-goto="stream"]').click();
  await newEntries(fx).waitFor();
  assert.deepEqual([await scrollTop(fx), await atEnd(fx)], [place, false]);
  assert.deepEqual(fx.problems, []);
});

// The first round is published: its reviews run, and the next Fix begins the second one.
const publishFirst = (fx: Fixture, ticket: string): Promise<void> => fx.jobs.writeIteration(WS, ticket, {
  report: `# Report: ${ticket}, iteration 1\n## Done\nThe change.\n`, patch: Buffer.from(''),
  meta: {
    iteration: 1, started_at: '2026-11-01T10:10:00.000Z', ended_at: '2026-11-01T13:30:00.000Z', denials: [], changed_files: [], files: [], patch_truncated: false,
    submodule_changed: [], cost_usd: 0.4, cost_usd_total: 0.4, duration_ms: 180_000,
  },
});

browserTest('job page: a round that the reader opens or folds keeps its header in its place, with its first entries under it, also while entries of the next round are in sight', async (fx) => {
  const { page } = fx;
  await publishFirst(fx, 'SF-L1');
  await writeLong(fx, 'SF-L1', JOBS.working, { iteration: 1 }, [
    { ts: '2026-11-01T13:30:00.000Z', iteration: 1, state: { from: 'working', to: 'awaiting_review' } },
    { ts: '2026-11-01T14:00:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'working' } },
    { ts: '2026-11-01T14:00:01.000Z', iteration: 1, prompt: '## Fix 1\n\n1. Escape the greeting.' },
  ]);
  await addParts(fx, 'SF-L1', LONG + 1, 2 * LONG, 1);
  await fx.open(`${WS}/SF-L1`);
  await opened(fx);
  await part(fx, 2 * LONG).waitFor();
  const record = (await page.locator('#job-scroll').boundingBox())!;
  const first = page.locator('#stream > li.round .rhead').first();
  const bar = page.locator('#rounds-bar');
  const top = async (node: typeof first): Promise<number> => Math.round((await node.boundingBox())!.y);
  const inSight = async (node: typeof first): Promise<boolean> => {
    const box = (await node.boundingBox())!;
    return box.y >= record.y - 1 && box.y + box.height <= record.y + record.height + 1;
  };
  // The record is scrolled: the line above the rounds crosses the upper edge, and the second round begins below.
  await wheel(fx, await top(bar) - Math.round(record.y) + 10);
  assert.deepEqual([await first.getAttribute('aria-expanded'), await part(fx, LONG + 1).count(), await inSight(part(fx, LONG + 1))], ['false', 1, true]);
  const stood = await top(first);
  const holds = async (expanded: string, way: string): Promise<void> => {
    await eventually(() => first.getAttribute('aria-expanded'), expanded);
    assert.ok(Math.abs((await top(first)) - stood) <= 1, `${way}: ${await top(first)} and ${stood}`);
    assert.equal(await inSight(part(fx, expanded === 'true' ? 1 : LONG + 1)), true, way);
  };
  await first.click();
  await holds('true', 'opened by a click');
  await first.click();
  await holds('false', 'folded by a click');
  await page.keyboard.press('Enter');
  await holds('true', 'opened by a key');
  assert.equal(await first.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Enter');
  await holds('false', 'folded by a key');
  // The controls above the rounds stay in sight too, with the first round under them.
  await page.getByRole('button', { name: 'Open all rounds' }).click();
  await eventually(() => first.getAttribute('aria-expanded'), 'true');
  assert.deepEqual([await inSight(bar), await inSight(first), await inSight(part(fx, 1))], [true, true, true]);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: a round that begins while the reader is in the one before it leaves that round open and the entry where it stands', async (fx) => {
  await publishFirst(fx, 'SF-L1');
  await writeLong(fx, 'SF-L1', JOBS.reviewing, { iteration: 1 }, [{ ts: '2026-11-01T13:30:00.000Z', iteration: 1, state: { from: 'working', to: 'awaiting_review' } }]);
  await fx.open(`${WS}/SF-L1`);
  await opened(fx);
  await part(fx, LONG).waitFor();
  const record = (await fx.page.locator('#job-scroll').boundingBox())!;
  const top = async (): Promise<number> => Math.round((await part(fx, 45).boundingBox())!.y);
  await wheel(fx, await top() - Math.round(record.y) - 200);
  const rounds = fx.page.locator('#stream > li.round');
  const before = await rounds.count();
  const stood = await top();
  assert.ok(stood > record.y - 40 && stood < record.y + record.height, `the entry is being read: ${stood} in ${JSON.stringify(record)}`);
  const job = (await fx.jobs.read(WS, 'SF-L1'))!;
  await fx.jobs.write({ ...job, state: 'working' });
  await fx.jobs.appendEvent(WS, 'SF-L1', { ts: '2026-11-01T14:00:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'working' } });
  await fx.jobs.appendEvent(WS, 'SF-L1', { ts: '2026-11-01T14:00:01.000Z', iteration: 1, prompt: '## Fix 1\n\n1. Escape the greeting.' });
  fx.dashboard.refreshJob(WS, 'SF-L1');
  await eventually(() => rounds.count(), before + 1);
  await newEntries(fx).waitFor();
  assert.ok(Math.abs((await top()) - stood) <= 1, `${await top()} and ${stood}`);
  assert.deepEqual(await rounds.evaluateAll((nodes) => nodes.slice(-2).map((node) => node.classList.contains('open'))), [true, true]);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: while a job works its message row is one line beside Send; it opens for writing, keeps the text, and Send and Ctrl+Enter send it', async (fx) => {
  const { page } = fx;
  await fx.open(`${WS}/${JOBS.working}`);
  await opened(fx);
  const [field, send] = [page.locator('#msg'), page.locator('#composer').getByRole('button', { name: 'Send', exact: true })];
  const boxes = async () => [(await field.boundingBox())!, (await send.boundingBox())!] as const;
  const high = async (): Promise<number> => (await field.boundingBox())!.height;
  await eventually(() => field.isEnabled(), true);
  // An empty field takes its one line a quarter of a second after the job came or the focus went.
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#composer-sentence').isVisible(), false);
  const [low, beside] = await boxes();
  assert.ok(low.height <= 44 && beside.x >= low.x + low.width - 1 && beside.y < low.y + low.height && low.y < beside.y + beside.height, JSON.stringify([low, beside]));
  await field.focus();
  await eventually(async () => (await high()) > low.height + 10, true);
  await field.fill('Use the short greeting.');
  await page.locator('#streamwrap').focus();
  // One with words stays open.
  await page.waitForTimeout(400);
  assert.deepEqual([await field.inputValue(), await high() > low.height + 10], ['Use the short greeting.', true]);
  const said = () => fx.actions.calls.filter(({ method }) => method === 'say').map(({ args }) => (args[2] as string | { text?: string }));
  await send.click();
  await eventually(async () => said().length, 1);
  await eventually(() => field.inputValue(), '');
  await field.fill('And the long one too.');
  await field.press('Control+Enter');
  await eventually(async () => said().length, 2);
  assert.match(JSON.stringify(said()), /Use the short greeting\..*And the long one too\./);
  await eventually(() => field.inputValue(), '');
  await page.locator('#streamwrap').focus();
  await eventually(high, low.height);
  // The link editor beside Job ▾ stays open while the field below the Stream is used, and its Save is one click.
  await page.locator('#jhead [data-jobmenu]').click();
  await page.locator('#job-chat-edit').click();
  await page.locator('#job-chat-input').fill('https://claude.ai/code/session_01Ab');
  await field.focus();
  await eventually(async () => (await high()) > low.height + 10, true);
  const save = (await page.locator('#job-chat').getByRole('button', { name: 'Save' }).boundingBox())!;
  const sent = page.waitForRequest((request) => request.method() === 'POST');
  await page.mouse.move(save.x + save.width / 2, save.y + save.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(100);
  await page.mouse.up();
  assert.match((await sent).postData() ?? '', /session_01Ab/);
});

// A job of the dashboard's fixtures. Each live stream ends at once, and the browser asks for the next one,
// which draws the page again. From the second one of the job on, mayRedraw holds them back.
const atOnce = (): Promise<void> => Promise.resolve();
async function openFixtureJob(fx: Fixture, ticket: string, size: { width: number; height: number }, mayRedraw = atOnce): Promise<void> {
  const { page } = fx;
  await page.setViewportSize(size);
  await page.route((url) => url.pathname.includes('/api/') && !url.pathname.endsWith('/api/stream'), (route) => {
    const url = new URL(route.request().url());
    const reply = fixtureReply(url.pathname.slice(url.pathname.indexOf('/api/')), url.searchParams);
    return reply?.kind === 'json' ? route.fulfill({ json: reply.body }) : reply === undefined ? route.fulfill({ status: 404 }) : route.fulfill({ body: reply.body, contentType: reply.contentType });
  });
  let drawn = false;
  await page.route('**/api/stream*', async (route) => {
    const job = new URL(route.request().url()).searchParams.get('job');
    if (drawn) {
      await mayRedraw();
    }
    drawn ||= job !== null;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: streamEvents(job).map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
    });
  });
  await page.goto(`${fx.url}#fixture/${ticket}`);
  await opened(fx);
}

browserTest('job page: on a phone a long question is read from its first line and answered with Yes below it in its card; when the job asks again later, the first question stays where it is and New entries leads to the new one', async (fx) => {
  const { page } = fx;
  await page.setViewportSize({ width: 390, height: 844 });
  await writeOwnSteps(fx);
  const running = (await fx.jobs.read(WS, OWN_TICKET))!;
  const time = (minute: number): string => `2026-11-01T11:${String(minute).padStart(2, '0')}:00.000Z`;
  const ask = async (minute: number, message: string): Promise<void> => {
    const error = { code: 'workflow_question', message };
    await fx.jobs.write({ ...running, state: 'needs_human', error, updated_at: time(minute) });
    await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: time(minute), iteration: 0, state: { from: 'running_step', to: 'needs_human', error } });
    fx.dashboard.refreshJob(WS, OWN_TICKET);
  };
  const [first, second] = [`The step asks: ${'Is this greeting the right one for a reader who is new here? '.repeat(40)}`, 'The step asks: Shall the second greeting go out too?'];
  await ask(1, first);
  await fx.open(`${WS}/${OWN_TICKET}`);
  await opened(fx);
  const yes = page.locator('#stopblock').getByRole('button', { name: 'Yes', exact: true });
  await yes.waitFor();
  await page.waitForTimeout(400);
  const asked = page.locator('#stream li.e', { hasText: 'Is this greeting the right one' });
  const top = async (): Promise<number> => (await asked.boundingBox())!.y;
  const record = (await page.locator('#job-scroll').boundingBox())!;
  const begins = await top();
  assert.ok(Math.abs(begins - record.y) <= 20 && await fromEnd(fx) > 100, `the question fills the window from its first line: ${begins} in ${JSON.stringify(record)}`);
  // The browser fixture has no engine, so the answer is taken here and the job goes on by itself.
  await page.route('**/answer', (route) => route.fulfill({ json: { state: 'running_step' } }));
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/answer'));
  await yes.click();
  assert.match((await sent).postData() ?? '', /"answer":"yes"/);
  await fx.jobs.write({ ...running, updated_at: time(2) });
  await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: time(2), iteration: 0, state: { from: 'needs_human', to: 'running_step' } });
  for (let minute = 3; minute < 15; minute += 1) {
    await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: time(minute), iteration: 0, type: 'own_step', step: OWN_IDS[3]!, attempt: null, summary: `Reading ${minute}.`, comments: 0, to_fix: 0 });
  }
  fx.dashboard.refreshJob(WS, OWN_TICKET);
  await page.locator('#stream li.e', { hasText: 'Reading 14.' }).waitFor({ state: 'attached' });
  await eventually(() => page.locator('#stopblock').count(), 0);
  // The choices went with the card. The place where the reader is after that is kept.
  await page.waitForTimeout(400);
  const stood = await top();
  await ask(20, second);
  await page.locator('#stopblock', { hasText: 'Shall the second greeting go out too?' }).waitFor({ state: 'attached' });
  await yes.waitFor();
  // The page keeps a place when the new sizes come too, so some frames pass first.
  await page.waitForTimeout(400);
  assert.ok(Math.abs((await top()) - stood) <= 1, `the first question moved: ${await top()} and ${stood}`);
  await newEntries(fx).click();
  await eventually(() => atEnd(fx), true);
  assert.equal(await page.locator('#stopblock').isVisible(), true);
  await eventually(() => newEntries(fx).isVisible(), false);
  assert.deepEqual(fx.problems, []);
});

// The step asks again before the page saw the job at work, so the next card takes the place of the first at once.
for (const elsewhere of [false, true]) {
  browserTest(`job page: a reader partway through the card of a long question stays at that question when the job asks a later one ${elsewhere ? 'while another tab is open' : 'at once'}; Go to it leads to the later one`, async (fx) => {
    const { page } = fx;
    await page.setViewportSize({ width: 390, height: 844 });
    await writeOwnSteps(fx, { ...TWENTY_STEPS, implementer: elsewhere });
    const running = (await fx.jobs.read(WS, OWN_TICKET))!;
    const time = (minute: number): string => `2026-11-01T11:${String(minute).padStart(2, '0')}:00.000Z`;
    const ask = async (minute: number, message: string): Promise<void> => {
      const error = { code: 'workflow_question', message };
      await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: time(minute), iteration: 0, state: { from: 'running_step', to: 'needs_human', error } });
      await fx.jobs.write({ ...running, state: 'needs_human', error, updated_at: time(minute) });
      fx.dashboard.refreshJob(WS, OWN_TICKET);
    };
    await ask(1, `The step asks: ${'Is this greeting the right one for a reader who is new here? '.repeat(60)}`);
    await fx.open(`${WS}/${OWN_TICKET}`);
    await opened(fx);
    const card = page.locator('#stopblock');
    await card.getByRole('button', { name: 'Yes', exact: true }).waitFor();
    await page.waitForTimeout(400);
    await wheel(fx, 250);
    const first = page.locator('#stream li.e', { hasText: 'Is this greeting the right one' });
    const top = async (): Promise<number> => (await first.boundingBox())!.y;
    const record = (await page.locator('#job-scroll').boundingBox())!;
    const stood = await top();
    assert.ok(stood < record.y - 200 && await fromEnd(fx) > 100, `the reader is inside the card: ${stood} in ${JSON.stringify(record)}`);
    if (elsewhere) {
      await page.locator('#jhead .switch [data-goto="changes"]').click();
      await eventually(() => page.locator('#scrChanges').isVisible(), true);
    }
    await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: time(2), iteration: 0, state: { from: 'needs_human', to: 'running_step' } });
    await ask(20, `The step asks: ${'Shall the second greeting go out too? '.repeat(60)}`);
    await page.locator('#stopblock', { hasText: 'Shall the second greeting go out too?' }).waitFor({ state: 'attached' });
    if (elsewhere) {
      await page.locator('#jhead .switch [data-goto="stream"]').click();
    }
    // The page keeps a place when the new sizes come too, so some frames pass first.
    await page.waitForTimeout(400);
    assert.equal(await first.locator('#stopblock').count(), 0, 'the first question is one of the past');
    assert.ok(Math.abs((await top()) - stood) <= 1, `the first question moved: ${await top()} and ${stood}`);
    await page.getByRole('button', { name: 'Go to it ↓' }).click();
    await eventually(() => activeId(fx), 'stopblock');
    assert.equal(await beginsInSight(fx, '#stopblock'), true);
    assert.deepEqual(fx.problems, []);
  });
}

// The stopped one in a short window: a long review above the stop, and under it the proposals of the workflow.
const openStoppedFixture = (fx: Fixture, mayRedraw = atOnce): Promise<void> => openFixtureJob(fx, 'SF-5', { width: 1280, height: 520 }, mayRedraw);

// The record is short: until the hand-over panel takes its room, the whole of it is in sight, so its top is its
// end too.
browserTest('job page: on a phone the short record of a handed-over job opens at its top and stays there when the hand-over panel takes the room', async (fx) => {
  const { page } = fx;
  await openFixtureJob(fx, 'SF-11', { width: 390, height: 844 });
  await page.locator('#handover-panel').waitFor();
  // The page keeps a place when the new sizes come, so some frames pass first.
  await page.waitForTimeout(400);
  const range = await page.locator('#job-scroll').evaluate((node) => node.scrollHeight - node.clientHeight);
  assert.deepEqual([await scrollTop(fx), range > 0], [0, true]);
});

browserTest('job page: on a phone Tab reaches Reviews, Rounds and both switches above the Stream, each opens or switches with a key, and nothing is wider than the page', async (fx) => {
  const { page } = fx;
  await openFixtureJob(fx, 'SF-5', { width: 390, height: 844 });
  // The next detail brings the results of the reviews too.
  const detailOf = (ticket: string): Record<string, unknown> => (fixtureReply(`/api/jobs/fixture/${ticket}`, new URLSearchParams()) as { body: Record<string, unknown> }).body;
  const { review_results } = detailOf('SF-1');
  await page.route('**/api/stream*', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: streamEvents('fixture/SF-5').map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(event === 'job' ? { ...(data as Record<string, unknown>), review_results } : data)}\n\n`).join(''),
  }));
  await page.locator('#review-results > summary').waitFor();
  const focused = (): Promise<string> => page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return active?.closest('.record-row') == null ? '' : active.tagName === 'SUMMARY' ? active.parentElement!.id : active.dataset.everything !== undefined ? 'everything' : active.dataset.rounds !== undefined ? 'rounds' : '';
  });
  const isOpen = (id: string): Promise<boolean> => page.locator(`#${id}`).evaluate((node) => (node as HTMLDetailsElement).open);
  const fits = (): Promise<boolean> => page.evaluate(() => [document.documentElement, document.getElementById('job-scroll')!].every((node) => node.scrollWidth <= node.clientWidth));
  await page.locator('#streamwrap').evaluate((node) => (node as HTMLElement).focus());
  for (const id of ['review-results', 'round-causes']) {
    await page.keyboard.press('Tab');
    assert.deepEqual([await focused(), await isOpen(id)], [id, false]);
    await page.keyboard.press('Enter');
    await eventually(() => isOpen(id), true);
    assert.equal(await fits(), true, id);
    await page.keyboard.press('Enter');
    await eventually(() => isOpen(id), false);
  }
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'rounds');
  await page.keyboard.press('Enter');
  await eventually(() => page.locator('#rounds-bar [data-rounds]').innerText(), 'Close all rounds');
  assert.equal(await focused(), 'rounds');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'everything');
  await page.keyboard.press('Space');
  await eventually(() => page.locator('#rounds-bar [data-everything]').getAttribute('aria-checked'), 'true');
  assert.deepEqual([await focused(), await fits()], ['everything', true]);
});

browserTest('job page: with Show everything off a service line that comes live leaves the reader\'s place and the focus alone, and New entries stays away until a line that shows', async (fx) => {
  const { page } = fx;
  await writeLong(fx, 'SF-L9', JOBS.working);
  await fx.open(`${WS}/SF-L9`);
  await opened(fx);
  await wheel(fx, -400);
  await page.locator('#streamwrap').evaluate((node) => (node as HTMLElement).focus({ preventScroll: true }));
  const stood = await scrollTop(fx);
  const append = (second: number, event: Record<string, unknown>): Promise<void> => fx.jobs.appendEvent(WS, 'SF-L9', { ts: `2026-11-01T13:00:0${second}.000Z`, iteration: 0, ...event } as EventRecord);
  // A line that is not shown leaves nothing to wait for. The full view at the end tells that it came.
  await append(1, { type: 'placeholders_removed', paths: ['.bashrc'] });
  await page.waitForTimeout(1_500);
  assert.deepEqual([await scrollTop(fx), await activeId(fx), await newEntries(fx).isVisible()], [stood, 'streamwrap', false]);
  await append(2, { type: 'notify_failed', channel: 'ntfy', message: 'down' });
  await newEntries(fx).waitFor();
  assert.deepEqual([await scrollTop(fx), await page.locator('#stream li.e', { hasText: 'placeholders removed' }).count()], [stood, 0]);
  await newEntries(fx).click();
  await eventually(() => atEnd(fx), true);
  await page.locator('#rounds-bar [data-everything]').click();
  await eventually(() => page.locator('#stream li.e', { hasText: 'placeholders removed' }).count(), 1);
});

browserTest('job page: a reader who goes from the decision to the end of the record in one movement of the wheel keeps the proposals in sight when the page is drawn again', async (fx) => {
  const { page } = fx;
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  await openStoppedFixture(fx, () => released);
  const answer = page.locator('#job-scroll > #workflow-confirmation button').last();
  await answer.waitFor();
  const answerInSight = async (): Promise<boolean> => {
    const [at, frame] = [(await answer.boundingBox())!, (await page.locator('#job-scroll').boundingBox())!];
    return at.y >= frame.y && at.y + at.height <= frame.y + frame.height + 1;
  };
  assert.deepEqual([await answerInSight(), await atEnd(fx)], [false, false], 'the page opens at the decision, with the proposals below');
  await wheel(fx, await fromEnd(fx));
  assert.deepEqual([await answerInSight(), await atEnd(fx)], [true, true]);
  const place = await scrollTop(fx);
  const title = (await page.locator('#jhead .t1').elementHandle())!;
  release();
  await eventually(() => title.evaluate((node) => node.isConnected), false);
  // The page keeps a place when the new sizes come too, so a frame passes first.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual([await answerInSight(), await scrollTop(fx)], [true, place]);
});

browserTest('job page: in a short window the long review and the open question are read and answered by scrolling the record, with the head in sight', async (fx) => {
  const { page } = fx;
  await openStoppedFixture(fx);
  const inSight = (selector: string): Promise<boolean> => page.evaluate((target) => {
    const [node, frame] = [document.querySelector(target)!.getBoundingClientRect(), document.getElementById('job-scroll')!.getBoundingClientRect()];
    return node.bottom > frame.top && node.bottom <= frame.bottom + 1;
  }, selector);
  const head = (await page.locator('#jhead').boundingBox())!;
  const record = page.locator('#job-scroll');
  assert.ok(await record.evaluate((node) => node.scrollHeight > node.clientHeight));
  // The proposals of the workflow with their two answers, at the end of the record.
  const answers = page.locator('#job-scroll > #workflow-confirmation button');
  assert.ok(await answers.count() >= 2);
  for (const answer of await answers.all()) {
    await answer.scrollIntoViewIfNeeded();
    const [at, frame] = [(await answer.boundingBox())!, (await record.boundingBox())!];
    assert.ok(at.y >= frame.y - 1 && at.y + at.height <= frame.y + frame.height + 1, JSON.stringify([at, frame]));
  }
  await page.locator('#jhead [data-jobmenu]').click();
  await page.locator('#jhead .job-menu').getByRole('menuitem', { name: /Abort/ }).click();
  await eventually(() => inSight('#confirm-ok'), true);
  assert.equal(await page.locator('#job-scroll #confirm').count(), 1);
  // From the question up to the first line of the record and down again.
  await record.evaluate((node) => node.scrollTo(0, 0));
  await eventually(() => inSight('#confirm-ok'), false);
  assert.equal(await scrollTop(fx), 0);
  await record.evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await eventually(() => inSight('#confirm-ok'), true);
  assert.deepEqual(await page.locator('#jhead').boundingBox(), head);
  // The keyboard brings its target into view from anywhere: from Cancel, which has the focus, and back to it.
  await record.evaluate((node) => node.scrollTo(0, 0));
  assert.equal(await activeId(fx), 'confirm-cancel');
  await page.keyboard.press('Shift+Tab');
  await eventually(() => inSight(':focus'), true);
  assert.equal(await page.locator('#confirm :focus').count(), 1);
  await page.keyboard.press('Tab');
  await eventually(() => inSight('#confirm-cancel:focus'), true);
  await page.keyboard.press('Enter');
  await page.locator('#confirm').waitFor({ state: 'hidden' });
});

const focusInCard = (fx: Fixture): Promise<boolean> => fx.page.evaluate(() => document.getElementById('stopblock')?.contains(document.activeElement) === true);
const beginsInSight = (fx: Fixture, selector: string): Promise<boolean> => fx.page.evaluate((target) => {
  const [node, frame] = [document.querySelector(target)?.getBoundingClientRect(), document.getElementById('job-scroll')!.getBoundingClientRect()];
  return node !== undefined && node.top >= frame.top - 1 && node.top < frame.bottom;
}, selector);

browserTest('job page: away from the decision “Go to it” leads back to its card and focuses it, beside New entries with its own way to the end; it stands only while no part of the card is in sight', async (fx) => {
  const { page } = fx;
  const stoppedAt = '2026-11-01T14:00:00.000Z';
  const error = { code: 'gate_rounds', message: 'Codex asked for fixes 2 times, the limit.' };
  await writeLong(fx, 'SF-L2', JOBS.gate, { error, updated_at: stoppedAt }, [{ ts: stoppedAt, iteration: 0, state: { from: 'awaiting_review', to: 'needs_human', error } }]);
  await fx.open(`${WS}/SF-L2`);
  await opened(fx);
  const toStop = page.getByRole('button', { name: 'Go to it ↓' });
  await page.locator('#stopblock').waitFor();
  assert.deepEqual([await page.locator('.stop-card').count(), await toStop.isVisible(), await page.locator('#composer .crow').isVisible()], [1, false, false]);
  await wheel(fx, -1500);
  await toStop.waitFor();
  await fx.jobs.appendEvent(WS, 'SF-L2', textEvent('2026-11-01T14:01:00.000Z', 'A word after the stop.', 0));
  await newEntries(fx).waitFor();
  assert.equal(await toStop.isVisible(), true);
  // Both stand in the window, one beside the other, and over nothing of the head.
  const boxes = [(await toStop.boundingBox())!, (await newEntries(fx).boundingBox())!];
  assert.ok(boxes.every(({ y, height }) => y > 0 && y + height <= 900) && boxes[0]!.x + boxes[0]!.width <= boxes[1]!.x, JSON.stringify(boxes));
  await toStop.press('Enter');
  await eventually(() => activeId(fx), 'stopblock');
  assert.equal(await beginsInSight(fx, '#stopblock'), true);
  await eventually(() => toStop.isVisible(), false);
  await wheel(fx, -1500);
  await toStop.waitFor();
  await fx.jobs.appendEvent(WS, 'SF-L2', textEvent('2026-11-01T14:02:00.000Z', 'Another word after the stop.', 0));
  await newEntries(fx).waitFor();
  await newEntries(fx).click();
  await eventually(() => atEnd(fx), true);
  assert.deepEqual([await activeId(fx), await page.locator('.stop-card').count()], ['streamwrap', 1]);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: a question of the card opens in sight with the focus and takes the choices away until it is answered', async (fx) => {
  const { page } = fx;
  await fx.open(`${WS}/${JOBS.gate}`);
  await opened(fx);
  const accept = page.locator('#stopblock').getByRole('button', { name: 'Accept the risk…' });
  await accept.click();
  await page.locator('#confirm').waitFor();
  assert.equal(await page.evaluate(() => document.getElementById('confirm')!.contains(document.activeElement)), true);
  assert.deepEqual([await accept.isDisabled(), await page.locator('#stopblock #sf-send').isDisabled()], [true, true]);
  // The order of the record's end: the card, then the question.
  assert.equal(await page.evaluate(() => (document.getElementById('stopblock')!.compareDocumentPosition(document.getElementById('confirm')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0), true);
  await page.locator('#confirm-cancel').click();
  await page.locator('#confirm').waitFor({ state: 'hidden' });
  await eventually(() => accept.isDisabled(), false);
  assert.deepEqual(fx.actions.calls.filter(({ method }) => method === 'accept'), []);
});

browserTest('job page: the drafts of a question are ticked and its words written with the keyboard, and a redraw of the card keeps the ticks, the words and the focus with its selection', async (fx) => {
  const { page } = fx;
  // The first drawing stays until the test lets the next one come.
  let redraw = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    redraw = resolve;
  });
  await openFixtureJob(fx, 'SF-47', { width: 1280, height: 900 }, () => held);
  const card = page.locator('#stopblock');
  const [yes, field] = [card.locator('#answer-yes-button'), card.getByRole('textbox', { name: 'Words with your answer, if you like' })];
  const box = (name: string) => card.getByRole('checkbox', { name, exact: false });
  // The details of the job bring the drafts, all at once, and can come after the Stream has opened.
  await card.locator('.dr-row').first().waitFor();
  assert.deepEqual([await card.locator('.dr-row').count(), await card.locator('input:checked').count(), await yes.isDisabled(), await yes.innerText()], [6, 0, true, 'Yes, the ticked ones']);
  // From the disclosure Tab goes through the ticks to the field, and Space ticks.
  await card.getByText('The whole question').focus();
  await page.keyboard.press('Enter');
  assert.equal(await card.locator('#draft-question').getAttribute('open'), '');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert.deepEqual([await activeId(fx), await yes.innerText()], ['draft-tick-0', 'Yes, this one: 1 point']);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  assert.deepEqual([await activeId(fx), await yes.innerText(), await yes.isDisabled()], ['draft-tick-2', 'Yes, these 2: 4 points', false]);
  for (const id of ['draft-tick-3', 'draft-tick-4', 'draft-tick-5', 'msg']) {
    await page.keyboard.press('Tab');
    assert.equal(await activeId(fx), id);
  }
  await page.keyboard.type('Keep the tests.');
  await field.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(5, 8));

  // The same question comes again, because an answer from another device was not saved.
  const status = 'The last answer could not be saved.';
  const again = (row: { ticket: string; error: unknown; updated_at: string }): object =>
    (row.ticket === 'SF-47' ? { ...row, updated_at: '2026-12-10T11:30:00.000Z', error: { ...(row.error as object), message: `${(row.error as { message: string }).message}\n${status}` } } : row);
  await page.route('**/api/stream*', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: streamEvents(new URL(route.request().url()).searchParams.get('job')).map(({ event, data }) => {
      const changed = event === 'jobs' ? { ...(data as object), jobs: (data as { jobs: Array<Parameters<typeof again>[0]> }).jobs.map(again) } : event === 'job' ? { ...(data as object), job: again((data as { job: Parameters<typeof again>[0] }).job) } : data;
      return `event: ${event}\ndata: ${JSON.stringify(changed)}\n\n`;
    }).join(''),
  }));
  redraw();
  await card.getByText(status, { exact: true }).first().waitFor();
  assert.deepEqual([await box('D1').isChecked(), await box('D2').isChecked(), await box('D3').isChecked(), await card.locator('input:checked').count()], [true, false, true, 2]);
  assert.deepEqual([await yes.innerText(), await field.inputValue(), await activeId(fx), await card.locator('#draft-question').getAttribute('open')], ['Yes, these 2: 4 points', 'Keep the tests.', 'msg', '']);
  assert.deepEqual(await field.evaluate((node) => [(node as HTMLTextAreaElement).selectionStart, (node as HTMLTextAreaElement).selectionEnd]), [5, 8]);
  // The answer names the stop of this drawing.
  await page.route('**/answer', (route) => route.fulfill({ json: { ok: true, result: { state: 'running_step' } } }));
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/answer'));
  await yes.press('Enter');
  assert.deepEqual(JSON.parse((await sent).postData()!), { answer: 'yes', at: '2026-12-10T11:30:00.000Z', text: 'D1, D3\nKeep the tests.' });
});

browserTest('job page: on a phone the drafts of a question, its field and its three answers are reached by scrolling down alone', async (fx) => {
  const { page } = fx;
  await openFixtureJob(fx, 'SF-47', { width: 390, height: 844 }, () => new Promise(() => undefined));
  const card = page.locator('#stopblock');
  // The drafts can come after the Stream has opened, and the loop below goes only through those that are there.
  await card.locator('.dr-row').first().waitFor();
  assert.equal(await card.locator('.dr-row').count(), 6);
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    assert.deepEqual(await tooWide(fx, '#stopblock'), [], `at ${width}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `at ${width}`);
    const frame = (await page.locator('#job-scroll').boundingBox())!;
    for (const node of [...await card.locator('.dr-row label, .dr-row input').all(), card.locator('#msg'), ...['#answer-yes-button', '#answer-none-button', '#answer-no-button'].map((id) => card.locator(id))]) {
      await node.scrollIntoViewIfNeeded();
      const at = (await node.boundingBox())!;
      assert.ok(at.x >= 0 && at.x + at.width <= width && at.y >= frame.y - 1 && at.y + at.height <= frame.y + frame.height + 1, `${JSON.stringify([at, frame])} at ${width}`);
    }
  }
  // A tap on the title ticks its draft too.
  await card.getByText('Show the new name when the reader changes').click();
  assert.equal(await card.locator('#answer-yes-button').innerText(), 'Yes, this one: 1 point');
});

// Walks with j to the first entry of the Stream that opens, and answers with what that entry shows.
async function selectOpening(fx: Fixture): Promise<() => Promise<string>> {
  const { page } = fx;
  const selected = page.locator('#stream li.e.sel');
  await page.locator('#streamwrap').focus();
  for (let presses = 0; await selected.locator('[data-toggle]').count() === 0; presses += 1) {
    assert.ok(presses < 100, 'the record has an entry that opens');
    await page.keyboard.press('j');
  }
  // A click into another entry moves the selection, so the entry is found by its key.
  const entry = page.locator(`#stream li.e[data-k="${await selected.getAttribute('data-k')}"]`);
  const shown = (): Promise<string> => entry.innerText();
  const before = await shown();
  // While no control has the focus, Enter does open and close it.
  await page.keyboard.press('Enter');
  await eventually(async () => await shown() !== before, true);
  await page.keyboard.press('Enter');
  await eventually(shown, before);
  return shown;
}

browserTest('job page: with an earlier entry selected that opens, Enter on the focused “The factory’s message” opens and closes the message and leaves that entry as it is', async (fx) => {
  const { page } = fx;
  await openFixtureJob(fx, 'SF-5', { width: 1280, height: 900 });
  const entry = await selectOpening(fx);
  const before = await entry();
  assert.equal(await page.locator('#stream li.e.sel #stopblock').count(), 0);
  const message = page.locator('#stop-message');
  const isOpen = (): Promise<boolean> => message.evaluate((node) => (node as HTMLDetailsElement).open);
  const onSummary = (): Promise<boolean> => page.evaluate(() => document.activeElement?.matches('#stop-message > summary') === true);
  await page.locator('#stopblock #sf-note').focus();
  for (let tabs = 0; !(await onSummary()); tabs += 1) {
    assert.ok(tabs < 20, 'Tab reaches the disclosure from the field');
    await page.keyboard.press('Tab');
  }
  assert.equal(await isOpen(), false);
  for (const open of [true, false]) {
    await page.keyboard.press('Enter');
    await eventually(isOpen, open);
    assert.deepEqual([await entry(), await onSummary()], [before, true]);
  }
});

browserTest('job page: with an entry selected that opens, Enter on the focused link of a step follows the link and leaves that entry as it is', async (fx) => {
  const { page } = fx;
  await writeOwnSteps(fx);
  await fx.jobs.appendEvent(WS, OWN_TICKET, textEvent('2026-11-01T11:00:00.000Z', Array.from({ length: 30 }, (_, line) => `Line ${line + 1} of a long word.`).join('\n\n')));
  await fx.open(`${WS}/${OWN_TICKET}`);
  await opened(fx);
  const long = await selectOpening(fx);
  const before = await long();
  const link = page.locator('#job-own-steps a.step-jump').last();
  await link.focus();
  await page.keyboard.press('Enter');
  await eventually(() => page.evaluate(() => document.activeElement?.id.startsWith('workflow-entry-') === true), true);
  assert.deepEqual(await long(), before);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: the link of a step whose only entry is its stop leads to the decision card', async (fx) => {
  const { page } = fx;
  await openFixtureJob(fx, 'SF-23', { width: 1280, height: 420 });
  await page.locator('#job-scroll').evaluate((node) => node.scrollTo(0, 0));
  await page.locator('#job-own-steps').getByRole('link', { name: 'Go on' }).click();
  await eventually(() => page.evaluate(() => document.activeElement?.querySelector('#stopblock') !== null), true);
  assert.equal(await beginsInSight(fx, '#stopblock'), true);
});

browserTest('job page: Job ▾ opens, moves and closes with the keys of a menu, its links too, and the link editor beside it is a form: arrows, Home, End and Tab stay in it, Escape closes it and keeps what was typed', async (fx) => {
  const { page } = fx;
  const chat = 'https://chatgpt.com/c/one';
  await page.context().route('https://chatgpt.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>The planning chat</title>' }));
  // The fixture's server saves no link.
  await page.route(`**/api/tickets/${WS}/${JOBS.gate}/chat`, (route) => route.fulfill({ json: { ok: true, result: { planning_chat: (route.request().postDataJSON() as { url: string | null }).url } } }));
  const saved = fx.page.locator('#jhead [data-jobmenu]');
  await fx.open(`${WS}/${JOBS.gate}`);
  await opened(fx);
  const menu = page.locator('#jhead .job-menu');
  const items = menu.locator('[role="menuitem"]');
  // Its link is stored first, so that the menu has one.
  await saved.click();
  await page.locator('#job-chat-edit').click();
  await eventually(() => activeId(fx), 'job-chat-input');
  assert.equal(await menu.isVisible(), false);
  await page.keyboard.type(chat);
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Save');
  await page.keyboard.press('Enter');
  await page.locator('#job-chat').getByRole('button', { name: 'Remove' }).waitFor();
  assert.equal(await page.locator('#job-chat').isVisible(), true);
  await page.locator('#job-chat').getByRole('button', { name: 'Close' }).click();
  assert.deepEqual([await page.locator('#job-chat').count(), await page.evaluate(() => (document.activeElement as HTMLElement).dataset.jobmenu)], [0, '']);

  const focused = (): Promise<string> => page.evaluate(() => (document.activeElement?.closest('.job-menu') === null ? '' : document.activeElement?.textContent ?? ''));
  const names = await items.allTextContents();
  assert.deepEqual(names.slice(-2), ['Open the planning chat ↗', 'Planning chat link…']);
  for (const [key, at] of [['Enter', 0], ['Space', 0], ['ArrowDown', 0], ['ArrowUp', names.length - 1]] as const) {
    await saved.focus();
    await page.keyboard.press(key);
    await eventually(focused, names.at(at)!);
    await page.keyboard.press('Escape');
    assert.deepEqual([await menu.isVisible(), await page.evaluate(() => (document.activeElement as HTMLElement).dataset.jobmenu)], [false, ''], key);
  }
  await page.keyboard.press('ArrowDown');
  const walked = [await focused()];
  for (let index = 0; index < names.length; index += 1) {
    await page.keyboard.press('ArrowDown');
    walked.push(await focused());
  }
  assert.deepEqual(walked, [...names, names[0]]);
  await page.keyboard.press('ArrowUp');
  assert.equal(await focused(), names.at(-1));
  await page.keyboard.press('Home');
  assert.equal(await focused(), names[0]);
  await page.keyboard.press('End');
  assert.equal(await focused(), names.at(-1));
  // The link opens with Enter like every entry, and the menu closes.
  await page.keyboard.press('ArrowUp');
  const tab = page.context().waitForEvent('page');
  await page.keyboard.press('Enter');
  const chatPage = await tab;
  await chatPage.waitForLoadState();
  assert.equal(chatPage.url(), chat);
  await chatPage.close();
  await eventually(() => menu.isVisible(), false);
  await saved.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.deepEqual([await menu.isVisible(), await page.evaluate(() => document.activeElement?.closest('.job-menu') === null)], [false, true]);

  // In the editor the keys are those of a form.
  await saved.focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await eventually(() => activeId(fx), 'job-chat-input');
  const input = page.locator('#job-chat-input');
  const caret = (): Promise<number | null> => input.evaluate((node) => (node as HTMLInputElement).selectionStart);
  await page.keyboard.press('Home');
  assert.equal(await caret(), 0);
  await page.keyboard.press('ArrowRight');
  assert.equal(await caret(), 1);
  await page.keyboard.press('End');
  assert.equal(await caret(), chat.length);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  assert.deepEqual([await activeId(fx), await menu.isVisible()], ['job-chat-input', false]);
  await page.keyboard.press('Control+A');
  await page.keyboard.type('https://evil.example/c/1');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Save');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Remove');
  await page.keyboard.press('Escape');
  assert.deepEqual([await page.locator('#job-chat').count(), await page.evaluate(() => (document.activeElement as HTMLElement).dataset.jobmenu), await page.locator('#job').isVisible()], [0, '', true]);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await eventually(() => input.inputValue(), 'https://evil.example/c/1');
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: what is typed at a stop stays with its focus and its caret when the page is drawn again', async (fx) => {
  const { page } = fx;
  await fx.open(`${WS}/${JOBS.simplify}`);
  await opened(fx);
  const field = page.locator('#stopblock #msg');
  await eventually(() => field.isEnabled(), true);
  await field.click();
  await page.keyboard.type('Keep the helper.');
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  const job = (await fx.jobs.read(WS, JOBS.simplify))!;
  await fx.jobs.write({ ...job, gate_tokens: job.gate_tokens + 1 });
  const card = (await page.locator('#stopblock .stop-head').elementHandle())!;
  fx.dashboard.refreshJob(WS, JOBS.simplify);
  await eventually(() => card.evaluate((node) => node.isConnected), false);
  const { value, start, end } = await field.evaluate((node) => ({ value: (node as HTMLTextAreaElement).value, start: (node as HTMLTextAreaElement).selectionStart, end: (node as HTMLTextAreaElement).selectionEnd }));
  assert.deepEqual([value, start, end, await activeId(fx), await focusInCard(fx)], ['Keep the helper.', 0, 16, 'msg', true]);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: a sound that a command left plays on, and its time advances, after a new entry draws the Stream again; leaving for the Board stops it. A picture opens whole in a new tab, and a download has its own name', async (fx) => {
  const { page } = fx;
  const from = (await fx.jobs.read(WS, JOBS.working))!;
  const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const commands = await commandJob(fx.jobs, { ...from, ticket: 'SF-T41', worktree: null }, { draw: ['art/cover.png', 'tone.wav'], tell: null });
  await commands.visit('draw', 'bound', { 'art/cover.png': picture, 'tone.wav': wav(60) });
  await fx.open(`${WS}/SF-T41`);
  const row = (name: string) => page.locator('#stream .step-file', { hasText: name });
  await row('cover.png').locator('img[data-loaded]').waitFor();

  const sound = row('tone.wav').getByLabel('Listen to tone.wav');
  await sound.focus();
  await page.keyboard.press('Space');
  const audio = (await sound.elementHandle())!;
  const state = (): Promise<{ paused: boolean; time: number; connected: boolean; focused: boolean }> => audio.evaluate((node) => {
    const player = node as HTMLAudioElement;
    return { paused: player.paused, time: player.currentTime, connected: player.isConnected, focused: document.activeElement === player };
  });
  await eventually(async () => (await state()).time > 0, true);
  const before = await state();
  const entry = await page.locator('#stream [data-own-step="draw"]').elementHandle();
  await commands.visit('tell', 'bound', {});
  await page.locator('#stream [data-own-step="tell"]').waitFor();
  assert.equal(await entry!.evaluate((node) => node.isConnected), false, 'the entry was drawn again');
  await eventually(async () => (await state()).time > before.time + 0.5, true);
  assert.deepEqual({ ...await state(), time: 0 }, { paused: false, time: 0, connected: true, focused: true });

  const opened = page.waitForEvent('popup');
  await row('cover.png').getByRole('link', { name: 'Open cover.png' }).click();
  const tab = await opened;
  await tab.waitForLoadState();
  assert.equal(await tab.evaluate(() => document.images[0]?.naturalWidth), 1);
  await tab.close();
  const saved = page.waitForEvent('download');
  await row('cover.png').getByRole('button', { name: 'Download cover.png' }).click();
  const download = await saved;
  assert.deepEqual([download.suggestedFilename(), await readFile(await download.path())], ['cover.png', picture]);

  assert.equal((await state()).paused, false);
  await page.locator('#jhead .crumbs').getByRole('button', { name: 'Board' }).click();
  await page.locator('#board').waitFor();
  assert.deepEqual(await audio.evaluate((node) => [(node as HTMLAudioElement).paused, node.getAttribute('src')]), [true, null]);
  assert.deepEqual(fx.problems, []);
});

browserTest('job page: a long unbroken name of a step wraps on its card on the Board and in the sentence beside the message box, at 1280 and 390 px', async (fx) => {
  await writeOwnSteps(fx, longSteps(3));
  const name = `C${longName(1).slice(1)}`;
  const card = `#cols .card[data-key="${WS}/${OWN_TICKET}"]`;
  const running = (await fx.jobs.read(WS, OWN_TICKET))!;
  const parked = { paused: { from: 'running_step', step: 'workflow_step', at: running.created_at } } as const;
  const states: Array<[Partial<Job>, string, string]> = [
    [{}, `${name} is running, 2nd time`, `${name} is running, 2nd time · step 2 of 3`],
    [{ state: 'paused', ...parked }, `Paused by you during ${name}`, `Paused by you during ${name}`],
    [{ state: 'waiting_limit', ...parked, limit: { provider: 'claude', resets_at: '2036-11-05T01:00:00.000Z' } }, `(${name})`, `Waiting for limits at ${name}, 2nd time · step 2 of 3`],
  ];
  for (const [change, sentence, words] of states) {
    await fx.jobs.write({ ...running, ...change });
    fx.dashboard.refreshJob(WS, OWN_TICKET);
    for (const width of [1280, 390]) {
      const place = `${change.state ?? 'running'} at ${width}`;
      await fx.page.setViewportSize({ width, height: 900 });
      await fx.open('board');
      if (change.state === 'paused' && width === 1280) {
        // Folded at first; it stays open for the next width.
        await fx.page.locator('#board').getByRole('button', { name: 'Paused' }).click();
      }
      await eventually(async () => (await fx.page.locator(card).innerText()).includes(words), true);
      assert.deepEqual(await tooWide(fx, card), [], `the Board, ${place}`);
      await fx.open(`${WS}/${OWN_TICKET}`);
      await eventually(async () => (await fx.page.locator('#composer-sentence').innerText()).includes(sentence), true);
      assert.deepEqual(await tooWide(fx, '#composer-sentence, #jhead .sentence'), [], `the job page, ${place}`);
    }
  }
  assert.deepEqual(fx.problems, []);
});
