// The job page in a real browser (SF-091): the Stream, the Changes screen with its tree's keys, the
// Merge request screen, and the page's own keys.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resultConversation } from '../../src/conversation.js';
import type { Job } from '../../src/jobs.js';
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
  // By default: Round 1, open, with the Task and the Implementer's message, no tool call.
  const read: Array<[string, string]> = [['prompt', 'The Implementer got the Task file'], ['text', 'Reading the Task file first.']];
  await eventually(normalised(read), lines(read));
  assert.deepEqual(await roundNames(fx), ['Round 1']);
  await fx.page.locator('#rounds-bar [data-everything]').click();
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
  const discuss = fx.page.locator('#planner-discuss-link');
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
  await start.waitFor();
  const request = fx.posted(`api/tickets/${WS}/${JOBS.gate}/planner/discuss`);
  await start.click();
  assert.deepEqual((await request).postDataJSON(), {});
  await eventually(() => fx.page.locator('#planner [role="status"]').filter({ hasText: 'Planner session' }).innerText().catch(() => ''), `Planner session "sf-plan-${WS}-${JOBS.gate}" runs; its link shows here once it first waits for you, or find it under that name in the Claude app or on claude.ai/code.`);
  assert.deepEqual(fx.planner.starts, [[WS, JOBS.gate, { iteration }]]);
  assert.equal(await fx.page.locator('#planner [data-act="planner-copy"]').count(), 0);
  assert.deepEqual(fx.problems, []);
});

// A job of a workflow of the workspace's own steps: each has run once, the last one failed and sent it
// back to the step `here`, which is in place. Each visit has its entry in the Stream.
const OWN_TICKET = 'SF-O1';
const OWN_IDS = Array.from({ length: 20 }, (_, index) => (index === 19 ? 'compare_translations_of_greeting' : `read_part_${index + 1}`));
interface OwnSteps { ids: readonly string[]; here: string; when: Readonly<Record<string, Predicate>>; transitions: NonNullable<Template['transitions']> }
const TWENTY_STEPS: OwnSteps = {
  ids: OWN_IDS, here: OWN_IDS[2]!, when: { [OWN_IDS[3]!]: { result: OWN_IDS[1]!, status: 'pass' } },
  transitions: [{ id: 'again', from: { node: OWN_IDS[19]!, status: 'fail' }, to: OWN_IDS[2]!, cap: 3 }],
};
// Names of one unbroken word each. Every step but the first has a condition, and every step leads to
// the two after it on a pass and on a fail.
const longName = (index: number): string => `compare${'translations'.repeat(5)}${String.fromCharCode(97 + index)}`;
function longSteps(count: number): OwnSteps {
  const ids = Array.from({ length: count }, (_, index) => longName(index));
  const here = ids[Math.min(2, count - 2)]!;
  return {
    ids, here, when:Object.fromEntries(ids.slice(1).map((id): [string, Predicate] => [id, { result: ids[0]!, status: 'pass' }])),
    transitions: [
      ...ids.flatMap((node, index) => ids.slice(index + 1, index + 3).flatMap((to, step) => (['pass', 'fail'] as const).map((status) => ({ id: `edge_${index}_${step}_${status}`, from: { node, status }, to })))),
      { id: 'again', from: { node: ids[count - 1]!, status: 'fail' as const }, to: here, cap: 3 },
    ],
  };
}
// With said the workflow has completed after its last step, which said that.
async function writeOwnSteps(fx: Fixture, { ids, here, when, transitions }: OwnSteps = TWENTY_STEPS, said?: string): Promise<void> {
  const lastId = ids.at(-1)!;
  const at = (minutes: number): string => new Date(Date.parse('2026-11-01T10:00:00.000Z') + minutes * 60_000).toISOString();
  const start = at(0);
  const job: Job = {
    workspace: WS, ticket: OWN_TICKET, branch: `${OWN_TICKET}-work`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: said === undefined ? 'running_step' : 'completed', engine: 'workflow', iteration: 0, session_id: null, mr: null,
    created_at: start, updated_at: said === undefined ? start : at(ids.length + 1), ...(said === undefined ? {} : { completion_note: 'The branch stays: it has settings of its own.' }),
  };
  await fx.jobs.write(job);
  const steps = ids.map((id): Step => ({ id, executor: 'claude', action: 'skill', skills: ['read'], findings: 'comments', ...(when[id] === undefined ? {} : { when: when[id] }) }));
  const payload: WorkflowSnapshotV1 = {
    schema_version: 1, template_id: 'greetings', required_check_ids: [], floor_gaps: [], command_fingerprints: {},
    workflow: {
      schema_version: 1, id: 'greetings', limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false },
      bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { skill: { executor: 'claude', handler: 'skill' } } },
      flow: { id: 'root', kind: 'sequential', children: steps }, transitions,
    },
  };
  const digest = workflowSnapshotDigest(payload);
  const dir = fx.jobs.dir(WS, OWN_TICKET);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const attempt = (n: number): string => `20261101T100000000Z-${String(n).padStart(8, '0')}`;
  const status = (id: string): 'pass' | 'fail' => (id === lastId && said === undefined ? 'fail' : 'pass');
  const visits = said === undefined ? [...ids, here] : ids;
  const checkpoint: WorkflowCheckpointV1 = {
    schema_version: 1, workspace: WS, ticket: OWN_TICKET, created_at: start, snapshot_digest: digest, position: { stepId: visits.at(-1)!, attempt: attempt(visits.length) },
    attempts: Object.fromEntries(visits.map((stepId, index) => [attempt(index + 1), { stepId, startedAt: start, usageKeys: [], disposition: index === ids.length ? 'active' as const : 'completed' as const, artifacts: [] }])),
    results: Object.fromEntries(ids.map((stepId, index) => [stepId, { stepId, attempt: attempt(index + 1), status: status(stepId), findings: [] }])),
    counters: { iterations: 0, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
    decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
  };
  if (said !== undefined) {
    // The last visit is bound to what its session saved, as the engine binds it.
    const [visit, session] = [attempt(visits.length), attempt(visits.length + 100)];
    const published = (await recordLaunchedResult(fx.jobs, job, 0, session, (_scrub, id) => ({
      ...skillResult(0, lastId, { status: 'pass', reason: null, findings: [] }, { model: null, model_version: null, effort: null, seconds: 1, cost_usd: 0, tokens: null, role: 'advisory' }, id),
      own: { workflow_attempt: visit, started_at: start, ended_at: start, summary: said, left_out: 0, routable: true, error: null },
    })))!;
    Object.assign(checkpoint.attempts[visit]!, {
      own_launch: { session, iteration: 0 }, adapterAttempt: session,
      resultRef: { path: published.path, attempt: session, iteration: 0, step: 'skill', sha256: createHash('sha256').update(await readFile(join(dir, published.path))).digest('hex') },
    });
  }
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
  await fx.jobs.appendEvent(WS, OWN_TICKET, { ts: start, iteration: 0, state: { from: 'starting', to: 'running_step' } });
  for (const [index, step] of ids.entries()) {
    await fx.jobs.appendEvent(WS, OWN_TICKET, {
      ts: at(index + 1), iteration: 0, type: 'own_step', step, attempt: null, summary: `What ${step} read.`, comments: 0, to_fix: 0, ...(status(step) === 'fail' ? { error: 'The translations differ.' } : {}),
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

browserTest('job page: the steps of a workflow without an Implementer stand in one row above the Stream at 1280, 1000 and 390 px, open to all 20 with the tabs and the Stream in reach, and lead to their entries', async (fx) => {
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
    const row = await box('#job-own-steps');
    assert.ok(row.y + row.height <= (await box('#streamwrap')).y, `the row stands above the Stream at ${width}`);

    await page.getByRole('button', { name: 'Show all 20 steps' }).click();
    assert.equal(await cells.count(), 20);
    assert.deepEqual(await fits(), [true, true, true, true], `open at ${width}`);
    assert.ok((await box('#job-own-steps')).height <= height * 0.36 + 1, `the open list keeps its frame at ${width}`);
    // The switch of the screens and a part of the Stream stay in the window.
    const [tabs, stream] = [await box('#jhead .switch'), await box('#streamwrap')];
    assert.ok(tabs.y + tabs.height <= height && stream.y + 100 <= height && stream.height >= 100, `tabs ${JSON.stringify(tabs)}, Stream ${JSON.stringify(stream)} at ${width}`);
    await buttonsInReach(fx, ['Pause', 'Stop…'], `at ${width}`);
    assert.equal(await page.locator('#pause-note').innerText(), PAUSE_LINE);
    await list.getByRole('link', { name: 'Compare translations of greeting' }).click();
    await eventually(() => page.evaluate(() => document.activeElement?.querySelector('[data-own-step]')?.getAttribute('data-own-step') ?? ''), OWN_IDS[19]!);
    const entry = (await page.locator('#stream li.e:focus').boundingBox())!;
    assert.ok(entry.y >= stream.y - 1 && entry.y < height, `the entry is in sight at ${width}`);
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
  assert.match(await list.locator('[aria-current="step"]').innerText(), /^Read part 4\s+running, 2nd time\s+Only when Read part 2 passes$/);
  assert.deepEqual(fx.problems, []);
});

// What reaches out of its box at the side, in the element and in all that stands in it.
const tooWide = (fx: Fixture, selector: string): Promise<string[]> => fx.page.locator(selector).evaluateAll((nodes) => nodes.flatMap((node) => [node, ...node.querySelectorAll('*')])
  .filter((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth).map((node) => `${node.className}: ${node.scrollWidth} in ${node.clientWidth}`));

for (const count of [3, 20]) {
  browserTest(`job page: ${count} steps with long names, conditions and edges scroll in the frame of their row, with the tabs and the Stream in reach`, async (fx) => {
    await writeOwnSteps(fx, longSteps(count));
    const { page } = fx;
    const row = page.locator('#job-own-steps');
    for (const [width, height] of [[1280, 900], [1280, 720], [1000, 900], [390, 900], [390, 800]] as const) {
      await page.setViewportSize({ width, height });
      await fx.open(`${WS}/${OWN_TICKET}`);
      // The row has its room, and the links of its steps, once the entries are there.
      const room = width >= 1160 ? 7 : width >= 768 ? 5 : 3;
      await eventually(() => row.evaluate((node) => [node.children.length, node.querySelectorAll('li:not(.hidden-steps)').length - node.querySelectorAll('a').length]), [Math.min(count, room), 0]);
      assert.deepEqual(await tooWide(fx, '#jhead .job-own-strip, #jhead .sentence, #composer-sentence'), [], `at ${width}`);
      // Scrolled to its end, the row shows its last line. It is measured in one go, as news draws it again.
      const at = await row.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
        const edges = (part: Element): { top: number; bottom: number } => (({ top, bottom }) => ({ top, bottom }))(part.getBoundingClientRect());
        return {
          whole: node.scrollHeight, frame: edges(node), end: Math.max(...[...node.querySelectorAll('li > :last-child')].map((line) => edges(line).bottom)),
          tabs: edges(document.querySelector('#jhead .switch')!), stream: edges(document.getElementById('streamwrap')!),
        };
      });
      const { whole, frame, end, tabs, stream } = at;
      const where = `${JSON.stringify(at)} at ${width} x ${height}`;
      assert.ok(whole > frame.bottom - frame.top && frame.bottom - frame.top <= height * 0.36 + 1, `the row scrolls in its frame: ${where}`);
      assert.ok(end <= frame.bottom, `its last line: ${where}`);
      assert.ok(tabs.top >= frame.bottom && tabs.bottom <= stream.top + 1, `the tabs: ${where}`);
      assert.ok(stream.bottom <= height && stream.bottom - stream.top >= 100, `the Stream: ${where}`);
      await buttonsInReach(fx, ['Pause', 'Stop…'], where);
      assert.equal(await page.locator('#pause-note').innerText(), PAUSE_LINE);
      // Both take a click: the other screen, and from there the entry of a step.
      await page.locator('#jhead .switch [data-goto="changes"]').click();
      await eventually(() => page.locator('#scrChanges').isVisible(), true);
      await row.getByRole('link').first().click();
      await eventually(() => page.evaluate(() => document.activeElement?.id.startsWith('workflow-entry-') ?? false), true);
      const entry = (await page.locator('#stream li.e:focus').boundingBox())!;
      assert.ok(entry.y < stream.bottom && entry.y + entry.height > stream.top, `the entry is in sight: ${where}`);
    }
    assert.deepEqual(fx.problems, []);
  });
}

// A result of 2,000 characters, its last line one that no card has room for.
const LAST_LINE = `The second greeting is the warmest of the three, ${'and it is as short as the first one '.repeat(8)}with ${'translations'.repeat(8)}.`;
const LONG_RESULT = `${'What the three greetings say to a reader who is new here. '.repeat(40).slice(0, 1998 - LAST_LINE.length)}\n\n${LAST_LINE}`;

browserTest('job page: a completed workflow of 20 steps shows its Result above the Stream, with the tabs, the Stream and Archive in reach beside 2,000 characters; its card on the Board says the last line on one line', async (fx) => {
  assert.equal(LONG_RESULT.length, 2000);
  await writeOwnSteps(fx, TWENTY_STEPS, LONG_RESULT);
  const { page } = fx;
  const panel = page.getByRole('region', { name: 'Result' });
  const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
  for (const [width, height] of [[1280, 900], [1280, 720], [390, 800], [360, 800]] as const) {
    await page.setViewportSize({ width, height });
    await fx.open(`${WS}/${OWN_TICKET}`);
    await panel.waitFor();
    assert.deepEqual([await panel.locator('.bh').innerText(), await panel.locator('.summary').allInnerTexts()].flat().map((text) => text.replace(/\s+/g, ' ')), [
      'Result Workflow completed in 21 min.', LONG_RESULT.replace(/\s+/g, ' '), 'The branch stays: it has settings of its own.',
    ]);
    for (const steps of ['folded', 'open']) {
      if (steps === 'open') {
        await page.getByRole('button', { name: 'Show all 20 steps' }).click();
      }
      const at = await page.evaluate(() => Object.fromEntries(['#job-own-steps', '#jhead .switch', '#last-review', '#streamwrap', '#composer'].map((selector) => {
        const { top, bottom } = document.querySelector(selector)!.getBoundingClientRect();
        return [selector, [top, bottom] as [number, number]];
      })));
      const where = `${JSON.stringify(at)} ${steps} at ${width} x ${height}`;
      const [tabs, result, stream, composer] = [at['#jhead .switch']!, at['#last-review']!, at['#streamwrap']!, at['#composer']!];
      assert.ok(tabs[0] >= at['#job-own-steps']![1] && tabs[1] <= result[0] + 1, `the tabs: ${where}`);
      // Its head and the first lines at the least.
      assert.ok(result[1] <= stream[0] + 1 && result[1] - result[0] >= 70, `the Result: ${where}`);
      assert.ok(stream[1] - stream[0] >= 100 && stream[1] <= composer[0] + 1 && composer[1] <= height, `the Stream: ${where}`);
      assert.deepEqual(await tooWide(fx, '#last-review'), [], where);
      await buttonsInReach(fx, ['Archive…'], where);
    }
    // The end of a long result is reached with the keyboard.
    await panel.focus();
    await page.keyboard.press('End');
    await eventually(() => panel.evaluate((node) => node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1), true);
    // The question before Archive makes the part below the Stream higher, with its buttons in the window.
    await page.locator('#archive-button').click();
    for (const id of ['#confirm-ok', '#confirm-cancel']) {
      const [answer, stream] = [await box(id), await box('#streamwrap')];
      assert.ok(answer.y >= stream.y + stream.height && answer.y + answer.height <= height, `${id} ${JSON.stringify(answer)} at ${width} x ${height}`);
    }
    await page.locator('#confirm-cancel').click();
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
    await card.getByRole('button', { name: 'Open the results' }).waitFor();
  }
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
