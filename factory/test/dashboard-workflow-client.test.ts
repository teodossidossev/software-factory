// The Workflow page in workflow-view.js and workflow-graph.js, run under node:vm against the fake
// page of test/support/fake-dom.ts: #workflow, the Workflow tab right after Goals and the page
// select's option open it and read api/workflows; Back and Escape; a workspace change reads again,
// clearing the graph, the inspector and the definition, and an older answer or one to a page left
// is dropped; the choice is kept on a later open; the loading, empty, error and invalid states with
// Retry. The graph: the declared order, a parallel group's fork and join bars around its branches,
// a nested group's frame, conditional, optional and disabled steps marked, explicit transitions
// labelled with their ID, condition and cap, backward and self edges told apart, and no line running
// through a box but its own two (a transition from a left parallel branch included, and the classic
// workflow as the server projects it). The inspector says where a model and effort come from. The selection from
// the graph and from the step buttons (Arrow keys too) is the same in the graph, the inspector and
// the Definition pane's lines; closing the inspector puts the focus back on the step's button.
// The Planning band of workflow-planning.js above the job and the Start gate: the stages on one
// rail, the actors' tags and dots, sub-steps, the loop's bracket and label, IDs behind their toggle,
// settings only in a stage's detail. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readWorkflowView } from '../src/dashboard-workflow.js';
import { saveRegistry } from '../src/registry.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

function stepNode(id: string, parent: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'step', id, parent, executor: 'claude', executor_kind: 'agent', action: id, model: null, model_from: 'undeclared', effort: null, effort_from: 'undeclared', when: null, session: null, escalate: null,
    skills: [], principles: [], timeout_ms: null, budget: null, optional: false, enabled: true, floor: null, command: null, lock: null, ports: [], ...extra,
  };
}
const groupNode = (id: string, kind: string, parent: string | null) => ({ type: 'group', id, kind, join: kind === 'parallel' ? 'all_pass' : null, parent });

// A YAML text with one block of lines per step, and each step's line range.
function yamlOf(steps: string[]): { yaml: string; lines: Record<string, { start: number; end: number }> } {
  const text = ['schema_version: 1', 'id: classic', 'flow:'];
  const lines: Record<string, { start: number; end: number }> = {};
  for (const id of steps) {
    lines[id] = { start: text.length + 1, end: text.length + 3 };
    text.push(`  - id: ${id}`, '    executor: claude', `    action: ${id}`);
  }
  return { yaml: `${text.join('\n')}\n`, lines };
}

const LIMITS = {
  iterations: null, cost_usd: null, codex_tokens: null, stalled_review_rounds: 3, stalled_gate_rounds: 5, implementer_max_turns: 150,
  implementer_turn_limit_continues: 1, review_max_turns: 60, gate_token_budget: { tokens_per_block: 5_000_000, changed_lines_per_block: 2000 },
};

// app: nested groups, a parallel join, a disabled optional conditional step, and backward,
// forward, conditional and self transitions.
function appSelection() {
  const nodes = [
    groupNode('job', 'sequential', null),
    stepNode('implement', 'job', { session: 'fresh', model_from: 'default' }),
    stepNode('fix', 'job', { when: 'fix_due = true', session: { resume: 'implement' } }),
    groupNode('review_round', 'parallel', 'job'),
    stepNode('claude_review', 'review_round', { model_from: 'setting', effort_from: 'setting', optional: true, floor: 'review', skills: ['code-review'], principles: ['small'] }),
    groupNode('checks', 'sequential', 'review_round'),
    stepNode('lint', 'checks', { executor: 'command', executor_kind: 'command', command: 'lint', lock: null, ports: [] }),
    stepNode('tests', 'checks', { executor: 'command', executor_kind: 'command', command: 'tests', lock: 'e2e', ports: [9000, 9001], timeout_ms: 600000, floor: 'tests' }),
    stepNode('simplify', 'job', { when: '<b>simplify_due</b> = true', optional: true, enabled: false, effort: 'high', effort_from: 'step', escalate: true, budget: { cost_usd: 2, codex_tokens: null } }),
    stepNode('commit', 'job', { executor: 'builtin', executor_kind: 'builtin' }),
  ];
  return {
    workspace: 'app', state: 'ok', template_id: 'classic', schema_version: 1, overlay: true, planning: null, nodes, limits: LIMITS,
    transitions: [
      { id: 'review_fix', from: 'review_round', status: 'findings', to: 'fix', when: null, cap: { setting: 'SF_MAX_ITERATIONS' }, direction: 'backward' },
      // From the left branch of review_round, with the checks branch beside it.
      { id: 'review_retry', from: 'claude_review', status: 'fail', to: 'implement', when: null, cap: 1, direction: 'backward' },
      // Into the inner sequence of the right branch, from below it.
      { id: 'recheck', from: 'simplify', status: 'findings', to: 'lint', when: null, cap: 2, direction: 'backward' },
      { id: 'simplify_failed', from: 'simplify', status: 'fail', to: 'commit', when: 'claude_review is findings (blocking major)', cap: null, direction: 'forward' },
      { id: 'commit_again', from: 'commit', status: 'fail', to: 'commit', when: null, cap: 3, direction: 'self' },
    ],
    ...yamlOf(['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']),
  };
}

// web: a different definition, two steps and no transitions.
function webSelection() {
  return {
    workspace: 'web', state: 'ok', template_id: 'classic', schema_version: 1, overlay: false, planning: null, limits: LIMITS, transitions: [],
    nodes: [groupNode('job', 'sequential', null), stepNode('build', 'job'), stepNode('ship', 'job', { executor: 'human', executor_kind: 'human' })],
    ...yamlOf(['build', 'ship']),
  };
}

const answer = (selection: unknown, workspaces = ['app', 'web']) => ({ workspaces, selection });

function job(ticketName: string, state: string) {
  return {
    workspace: 'app', ticket: ticketName, branch: `${ticketName}-x`, base: 'main', state, iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticketName}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticketName}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

// The page at the hash, with the board's data; GETs of api/workflows stay pending for the test.
async function openPage(hash: string): Promise<Page> {
  const jobs = [job('T-1', 'working')];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs });
  stream.emit('workspaces', { workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 0, problem: null, handoff: null, color: 'teal' }] });
  stream.emit('tickets', { tickets: [], archived: [] });
  await page.flush();
  return page;
}

const reads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/workflows'));
const root = (page: Page): FakeElement => page.$('workflow');
const body = (page: Page): FakeElement => root(page).querySelector('.st-body')!;
const box = (page: Page, id: string): FakeElement => root(page).querySelectorAll('g[data-wfstep]').find((node) => node.dataset.wfstep === id)!;
const stepButton = (page: Page, id: string): FakeElement => root(page).querySelectorAll('button[data-wfstep]').find((node) => node.dataset.wfstep === id)!;
const rect = (node: FakeElement) => {
  const shape = node.tagName === 'RECT' ? node : node.querySelector('rect')!;
  return { x: Number(shape.getAttribute('x')), y: Number(shape.getAttribute('y')), w: Number(shape.getAttribute('width')), h: Number(shape.getAttribute('height')) };
};
const inspector = (page: Page): FakeElement => root(page).querySelector('.wf-inspector')!;
const inspectorRows = (page: Page): Record<string, string> => {
  const cells = inspector(page).querySelectorAll('dt, dd');
  const rows: Record<string, string> = {};
  for (let index = 0; index < cells.length; index += 2) {
    rows[cells[index]!.textContent] = cells[index + 1]!.textContent;
  }
  return rows;
};
// The transitions whose line runs through a step box other than its source's and destination's,
// as "<transition> runs through <step>"; a line's parts are straight.
function crossings(page: Page, transitions: ReadonlyArray<{ id: string; from: string; to: string }>): string[] {
  const found: string[] = [];
  const steps = root(page).querySelectorAll('g[data-wfstep]').map((node) => ({ id: node.dataset.wfstep!, r: rect(node) }));
  for (const edge of transitions) {
    const line = root(page).querySelectorAll('g[data-wfedge]').find((node) => node.dataset.wfedge === edge.id)!;
    const numbers = line.querySelector('path')!.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number);
    const points = numbers.flatMap((value, index) => (index % 2 === 0 ? [{ x: value, y: numbers[index + 1]! }] : []));
    points.slice(1).forEach((point, index) => {
      const previous = points[index]!;
      assert.ok(point.x === previous.x || point.y === previous.y, `${edge.id}: a straight part`);
      for (const { id, r } of steps.filter((step) => step.id !== edge.from && step.id !== edge.to)) {
        const through = point.y === previous.y
          ? point.y > r.y && point.y < r.y + r.h && Math.max(point.x, previous.x) > r.x && Math.min(point.x, previous.x) < r.x + r.w
          : point.x > r.x && point.x < r.x + r.w && Math.max(point.y, previous.y) > r.y && Math.min(point.y, previous.y) < r.y + r.h;
        if (through) {
          found.push(`${edge.id} runs through ${id}`);
        }
      }
    });
  }
  return found;
}

const marked = (page: Page): string[] => root(page).querySelectorAll('.wf-yaml li.hl').map((line) => line.querySelector('code')!.textContent);

async function openWorkflow(selection: unknown = appSelection()): Promise<Page> {
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, answer(selection));
  await page.flush();
  return page;
}

test('workflow client: #workflow, the Workflow tab after Goals and the page select open the page and read api/workflows; Back and Escape go to the board', async () => {
  const page = await openPage('#workflow');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('goals').hidden], [false, true, true]);
  assert.deepEqual(reads(page).map((request) => request.path), ['api/workflows']);
  assert.match(body(page).textContent, /Loading the workflow…/);
  assert.equal(root(page).querySelector('.jhead .title')!.textContent, 'Workspace workflow');

  const tabs = page.document.querySelectorAll('.topbar .tabs button').map((tab) => tab.id);
  assert.equal(tabs.indexOf('open-workflow'), tabs.indexOf('open-goals') + 1);
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  board.$('open-workflow').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.location.hash, reads(board).map((request) => request.path)], [false, '#workflow', ['api/workflows']]);
  const phone = await openPage('');
  phone.window.innerWidth = 390;
  const pages = phone.$('page-select');
  const options = (pages.children as FakeElement[]).map((option) => option.getAttribute('value'));
  assert.equal(options.indexOf('workflow'), options.indexOf('goals') + 1);
  pages.value = 'workflow';
  pages.dispatch('change');
  await phone.flush();
  assert.deepEqual([root(phone).hidden, phone.location.hash, pages.value, reads(phone).length], [false, '#workflow', 'board', 1]);

  // Back goes to the board; so does Escape on the page (the select only blurs).
  root(board).querySelector('[data-back]')!.click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden], [true, false]);
  reads(page)[0]!.respond(200, answer(appSelection()));
  await page.flush();
  const pick = root(page).querySelector('select')!;
  pick.focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  root(page).querySelector('[data-back]')!.focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#']);
  // The other pages hide it.
  for (const [hash, shown] of [['#app/T-1', 'job'], ['#goals', 'goals'], ['#stats', 'stats'], ['', 'board']] as const) {
    page.location.hash = '#workflow';
    page.window.dispatch('hashchange');
    await page.flush();
    assert.equal(root(page).hidden, false, hash);
    page.location.hash = hash;
    page.window.dispatch('hashchange');
    await page.flush();
    assert.deepEqual([root(page).hidden, page.$(shown).hidden], [true, false], hash);
  }
});

test('workflow client: the graph keeps the declared order, a parallel group between its fork and join bars, a nested group\'s frame, and marks conditional, optional and disabled steps', async () => {
  const page = await openWorkflow();
  const head = root(page).querySelector('.jhead')!.textContent;
  assert.match(head, /app · template classic · schema version 1 · with the workspace overlay/);
  const pick = root(page).querySelector('select')!;
  assert.deepEqual([pick.getAttribute('aria-label'), pick.querySelectorAll('option').map((option) => option.textContent), pick.value], ['Workspace', ['app', 'web'], 'app']);
  const svg = root(page).querySelector('.wf-graph svg')!;
  assert.deepEqual(svg.querySelectorAll('g[data-wfstep]').map((node) => node.dataset.wfstep), ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']);

  // The flow's sequence runs top-down; the parallel branches sit side by side at one height.
  const [implement, fix, claude, lint, tests, simplify, commit] = ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit'].map((id) => rect(box(page, id)));
  assert.ok(implement!.y < fix!.y && fix!.y < claude!.y && claude!.y < simplify!.y && simplify!.y < commit!.y);
  const frames: Record<string, FakeElement> = Object.fromEntries(svg.querySelectorAll('g[data-wfgroup]').map((node) => [node.dataset.wfgroup!, node]));
  assert.deepEqual(Object.keys(frames), ['review_round', 'checks']);
  assert.deepEqual(svg.querySelectorAll('.wg-glabel').map((node) => node.textContent), ['review_round · parallel', 'checks · sequence']);
  const round = rect(frames.review_round!);
  const checks = rect(frames.checks!);
  // checks is the second branch: beside claude_review, and holds lint above tests.
  assert.equal(checks.x > claude!.x + claude!.w, true);
  assert.ok(lint!.y < tests!.y && lint!.x >= checks.x && tests!.y + tests!.h <= checks.y + checks.h);
  for (const inner of [claude!, checks]) {
    assert.ok(inner.x >= round.x && inner.x + inner.w <= round.x + round.w && inner.y > round.y && inner.y + inner.h < round.y + round.h);
  }
  // The fork bar above the branches and the join bar below them, inside the frame, with its rule.
  const bars = svg.querySelectorAll('line.wg-bar').map((line) => Number(line.getAttribute('y1')));
  assert.equal(bars.length, 2);
  assert.ok(bars[0]! < claude!.y && bars[0]! < checks.y && bars[1]! > checks.y + checks.h && bars[1]! < round.y + round.h);
  assert.deepEqual(svg.querySelectorAll('.wg-join').map((node) => node.textContent), ['join: all pass']);
  // The declared order: an arrow from each step down to the next, and from the fork to each branch.
  const orders = svg.querySelectorAll('line.wg-order').map((line) => [Number(line.getAttribute('y1')), Number(line.getAttribute('y2'))]);
  assert.ok(orders.some(([from, to]) => from === implement!.y + implement!.h && to === fix!.y));
  assert.ok(orders.some(([from, to]) => from === bars[0] && to === checks.y));
  assert.ok(orders.some(([from, to]) => from === lint!.y + lint!.h && to === tests!.y));

  // Marks: the conditional step "if", the disabled optional one kept, greyed and marked.
  assert.equal(box(page, 'fix').querySelector('.wg-mark')!.textContent, 'if');
  assert.equal(box(page, 'simplify').querySelector('.wg-mark')!.textContent, 'if · optional · disabled');
  assert.equal(box(page, 'simplify').classList.contains('wg-disabled'), true);
  assert.equal(box(page, 'implement').querySelector('.wg-mark'), null);
  assert.equal(box(page, 'tests').querySelector('.wg-sub')!.textContent, 'command · tests');
  assert.match(stepButton(page, 'simplify').textContent, /simplify · disabled/);
  // The step buttons follow the nesting.
  assert.deepEqual(root(page).querySelectorAll('.wf-outline .wf-glabel').map((node) => node.textContent), ['review_round · parallel, join all pass', 'checks · sequence']);
  // Every string is text: no element comes from a condition's markup; nothing has a style attribute.
  assert.deepEqual([root(page).querySelectorAll('b').length, root(page).querySelectorAll('[style]').length], [0, 0]);
});

test('workflow client: a step box is as wide as its longest line and holds its marks on a line of their own; long IDs never overlap a sibling branch', async () => {
  const long = 'a_very_long_step_identifier_that_goes_on_and_on_and_on';
  const page = await openWorkflow({
    workspace: 'app', state: 'ok', template_id: 'classic', schema_version: 1, overlay: true, planning: null, limits: LIMITS, transitions: [],
    nodes: [
      groupNode('job', 'sequential', null),
      groupNode('round', 'parallel', 'job'),
      stepNode(long, 'round', { action: 'an_action_with_a_rather_long_name_too' }),
      stepNode('x', 'round', { when: 'fix_due = true', optional: true, enabled: false }),
      stepNode('plain', 'job'),
    ],
    ...yamlOf([long, 'x', 'plain']),
  });
  // The ID's 12 px bold and the other lines' 11 px, both monospace (app.css): at most 7.6 and 6.8 px a character.
  const widths: Record<string, number> = { 'wg-id': 7.6, 'wg-sub': 6.8, 'wg-mark': 6.8 };
  for (const id of [long, 'x', 'plain']) {
    const r = rect(box(page, id));
    const lines = box(page, id).querySelectorAll('text');
    for (const line of lines) {
      const x = Number(line.getAttribute('x'));
      const y = Number(line.getAttribute('y'));
      assert.ok(x >= r.x && x + line.textContent.length * widths[line.className]! <= r.x + r.w, `${id}: ${line.className} fits across`);
      assert.ok(y > r.y && y < r.y + r.h, `${id}: ${line.className} fits down`);
      assert.equal(line.getAttribute('text-anchor'), null, `${id}: ${line.className} starts at the left`);
    }
    // Each line has its own height.
    const ys = lines.map((line) => Number(line.getAttribute('y')));
    assert.equal(new Set(ys).size, ys.length, id);
  }
  assert.ok(rect(box(page, long)).w > 176);
  // The conditional, optional and disabled step: its marks under its executor and action, inside the box.
  const marks = box(page, 'x').querySelector('.wg-mark')!;
  assert.equal(marks.textContent, 'if · optional · disabled');
  assert.ok(Number(marks.getAttribute('y')) > Number(box(page, 'x').querySelector('.wg-sub')!.getAttribute('y')));
  assert.equal(rect(box(page, 'plain')).h, 46);
  assert.ok(rect(box(page, 'x')).h > 46);
  // The wide branch pushes its sibling right: no overlap.
  assert.ok(rect(box(page, long)).x + rect(box(page, long)).w < rect(box(page, 'x')).x);
});

test('workflow client: a group\'s frame is at least as wide as its label; long group IDs in a parallel layout stay inside their frames and never reach a sibling branch', async () => {
  const outer = 'a_parallel_group_with_a_very_long_identifier_indeed_that_keeps_going';
  const inner = 'a_nested_sequence_whose_identifier_is_much_longer_than_its_steps';
  const page = await openWorkflow({
    workspace: 'app', state: 'ok', template_id: 'classic', schema_version: 1, overlay: true, planning: null, limits: LIMITS, transitions: [],
    nodes: [
      groupNode('job', 'sequential', null),
      groupNode(outer, 'parallel', 'job'),
      groupNode(inner, 'sequential', outer),
      stepNode('a', inner),
      stepNode('b', outer),
      stepNode('after', 'job'),
    ],
    ...yamlOf(['a', 'b', 'after']),
  });
  const svg = root(page).querySelector('.wf-graph svg')!;
  const frame = (id: string) => svg.querySelectorAll('g[data-wfgroup]').find((node) => node.dataset.wfgroup === id)!;
  // The label's 11 px monospace: at most 6.8 px a character.
  for (const id of [outer, inner]) {
    const r = rect(frame(id));
    const label = frame(id).querySelector('.wg-glabel')!;
    assert.ok(label.textContent.startsWith(id));
    const x = Number(label.getAttribute('x'));
    assert.ok(x >= r.x && x + label.textContent.length * 6.8 <= r.x + r.w, `${id}: the label fits its frame`);
  }
  // The nested sequence's frame (and its label) ends before the sibling branch; its step sits centred in it.
  const nested = rect(frame(inner));
  const sibling = rect(box(page, 'b'));
  assert.ok(nested.x + nested.w < sibling.x);
  const a = rect(box(page, 'a'));
  assert.ok(Math.abs(a.x + a.w / 2 - (nested.x + nested.w / 2)) < 1);
  // Both branches inside the outer frame; the graph wide enough for it.
  const parallel = rect(frame(outer));
  assert.ok(nested.x > parallel.x && sibling.x + sibling.w < parallel.x + parallel.w);
  assert.ok(Number(svg.getAttribute('width')) >= parallel.x + parallel.w);
});

test('workflow client: explicit transitions are labelled with their ID, condition and cap; backward, forward and self edges differ; the table repeats them', async () => {
  const page = await openWorkflow();
  const svg = root(page).querySelector('.wf-graph svg')!;
  const edges: Record<string, FakeElement> = Object.fromEntries(svg.querySelectorAll('g[data-wfedge]').map((node) => [node.dataset.wfedge!, node]));
  assert.deepEqual(Object.keys(edges).sort(), ['commit_again', 'recheck', 'review_fix', 'review_retry', 'simplify_failed']);
  assert.deepEqual(Object.entries(edges).map(([id, node]) => [id, node.className]).sort(), [
    ['commit_again', 'wg-edge wg-self'], ['recheck', 'wg-edge wg-backward'], ['review_fix', 'wg-edge wg-backward'], ['review_retry', 'wg-edge wg-backward'], ['simplify_failed', 'wg-edge wg-forward'],
  ]);
  const labels = (id: string) => [edges[id]!.querySelector('.wg-elabel')!.textContent, edges[id]!.querySelector('.wg-enote')?.textContent ?? null];
  assert.deepEqual(labels('review_fix'), ['review_fix · findings', 'cap SF_MAX_ITERATIONS']);
  assert.deepEqual(labels('simplify_failed'), ['simplify_failed · fail', 'if claude_review is findings (blocking major)']);
  assert.deepEqual(labels('commit_again'), ['commit_again · fail', 'cap 3']);
  // Each line's corners, in order.
  const path = (id: string): Array<{ x: number; y: number }> => {
    const numbers = edges[id]!.querySelector('path')!.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number);
    return numbers.flatMap((value, index) => (index % 2 === 0 ? [{ x: value, y: numbers[index + 1]! }] : []));
  };
  const boxes = Object.fromEntries(['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit'].map((id) => [id, rect(box(page, id))]));
  // No line runs through a box but its own two.
  assert.deepEqual(crossings(page, appSelection().transitions), []);
  // A line leaves its source's right edge and ends at its destination's (6 short of it, for the head).
  const route = (id: string, from: string | null, to: string) => {
    const points = path(id);
    const last = points.at(-1)!;
    const target = boxes[to]!;
    assert.ok(last.x === target.x + target.w + 6 && last.y > target.y && last.y < target.y + target.h, id);
    if (from !== null) {
      const source = boxes[from]!;
      assert.ok(points[0]!.x === source.x + source.w && points[0]!.y > source.y && points[0]!.y < source.y + source.h, id);
    }
    return points;
  };
  // A backward edge goes up from its source to its destination, right of the flow.
  const fixLine = route('review_fix', null, 'fix');
  assert.ok(fixLine.at(-1)!.y < fixLine[0]!.y);
  // From the left branch, with the checks branch beside it: down the gap right of its branch,
  // below the parallel group, then out to its lane; never at claude_review's height past checks.
  const frame = (id: string) => rect(root(page).querySelectorAll('g[data-wfgroup]').find((node) => node.dataset.wfgroup === id)!);
  const retry = route('review_retry', 'claude_review', 'implement');
  const claude = boxes.claude_review!;
  assert.ok(retry[1]!.x > claude.x + claude.w && retry[1]!.x < frame('checks').x);
  assert.ok(retry[2]!.y > frame('review_round').y + frame('review_round').h && retry[2]!.y < boxes.simplify!.y);
  // Into the inner sequence of the right branch, and between nodes of the flow.
  route('recheck', 'simplify', 'lint');
  route('simplify_failed', 'simplify', 'commit');
  // A self edge leaves and enters one box.
  const self = route('commit_again', 'commit', 'commit');
  assert.ok(self.length === 4 && self[0]!.y !== self.at(-1)!.y);
  const ys = Object.values(edges).map((node) => Number(node.querySelector('.wg-elabel')!.getAttribute('y'))).sort((a, b) => a - b);
  assert.ok(ys.every((y, index) => index === 0 || y - ys[index - 1]! >= 28));
  const svgHeight = Number(svg.getAttribute('height'));
  assert.ok(ys.at(-1)! < svgHeight);

  const table = root(page).querySelectorAll('section').find((section) => section.querySelector('h3')?.textContent === 'Transitions')!;
  assert.deepEqual(table.querySelectorAll('tbody > tr').map((row) => (row.children as FakeElement[]).map((cell) => cell.textContent)), [
    ['review_fix', 'review_round', 'findings', 'fix', 'backward', '—', 'SF_MAX_ITERATIONS'],
    ['review_retry', 'claude_review', 'fail', 'implement', 'backward', '—', '1'],
    ['recheck', 'simplify', 'findings', 'lint', 'backward', '—', '2'],
    ['simplify_failed', 'simplify', 'fail', 'commit', 'forward', 'claude_review is findings (blocking major)', '—'],
    ['commit_again', 'commit', 'fail', 'commit', 'self', '—', '3'],
  ]);
  const limits = root(page).querySelectorAll('section').find((section) => section.querySelector('h3')?.textContent === 'Limits')!;
  assert.match(limits.textContent, /Iterations \(backward and self traversals\)off/);
  assert.match(limits.textContent, /Gate tokens5000000 per 2000 changed lines/);
});

test('workflow client: a step selected in the graph or by its button is the same in the graph, the inspector and the Definition\'s lines; the arrows move it; Close and Escape put the focus back on its button', async () => {
  const page = await openWorkflow();
  assert.equal(inspector(page).hidden, true);
  assert.equal(root(page).querySelector('.wf-def')!.hidden, true);

  // From the graph.
  box(page, 'tests').click();
  assert.equal(box(page, 'tests').classList.contains('wg-sel'), true);
  assert.equal(root(page).querySelectorAll('g.wg-sel').length, 1);
  assert.deepEqual(root(page).querySelectorAll('button[aria-pressed="true"][data-wfstep]').map((node) => node.dataset.wfstep), ['tests']);
  assert.equal(inspector(page).hidden, false);
  assert.deepEqual(inspectorRows(page), {
    Step: 'tests', Group: 'job (sequence) › review_round (parallel) › checks (sequence)', Executor: 'command (command)', Action: 'tests', Condition: 'always',
    Timeout: '600000 ms', 'Quality floor': 'tests', Command: 'tests', Lock: 'e2e', Ports: '9000, 9001',
  });

  // The Definition pane: the step's lines marked and scrolled into view.
  const toggle = root(page).querySelectorAll('button').find((node) => node.dataset.wf === 'definition')!;
  toggle.click();
  const pane = root(page).querySelector('.wf-def')!;
  assert.deepEqual([pane.hidden, toggle.getAttribute('aria-pressed')], [false, 'true']);
  const numbers = pane.querySelectorAll('.wf-yaml li').map((line) => line.querySelector('.ln')!.textContent);
  assert.deepEqual(numbers.slice(0, 3), ['1', '2', '3']);
  assert.deepEqual(marked(page), ['  - id: tests', '    executor: claude', '    action: tests']);
  const first = pane.querySelectorAll('.wf-yaml li.hl')[0]!;
  assert.equal(first.scrolledIntoView, 1);
  // Closing the inspector scrolls nothing again.
  inspector(page).querySelector('button')!.click();
  assert.equal(first.scrolledIntoView, 1);

  // From a button, then the arrows: graph, inspector and lines follow.
  stepButton(page, 'claude_review').click();
  assert.deepEqual([box(page, 'claude_review').classList.contains('wg-sel'), box(page, 'tests').classList.contains('wg-sel')], [true, false]);
  assert.deepEqual(marked(page)[0], '  - id: claude_review');
  const rows = inspectorRows(page);
  assert.deepEqual([rows.Model, rows.Effort, rows.Skills, rows.Principles, rows.Optional, rows['Quality floor']], ['the action\'s setting', 'the action\'s setting', 'code-review', 'small', 'yes', 'review']);
  stepButton(page, 'claude_review').focus();
  const down = page.key('ArrowDown');
  assert.equal(down.defaultPrevented, true);
  assert.equal(page.document.activeElement, stepButton(page, 'lint'));
  assert.deepEqual([inspectorRows(page).Step, marked(page)[0], box(page, 'lint').classList.contains('wg-sel')], ['lint', '  - id: lint', true]);
  page.key('End');
  assert.equal(page.document.activeElement, stepButton(page, 'commit'));
  assert.deepEqual(inspectorRows(page).Transitions, 'commit_again: on fail → commit (cap 3)');
  page.key('ArrowUp');
  const simplify = inspectorRows(page);
  assert.deepEqual([simplify.Step, simplify.Condition, simplify.Enabled, simplify.Effort, simplify.Escalation, simplify.Budget, simplify.Transitions], [
    'simplify', '<b>simplify_due</b> = true', 'no: disabled', 'high', 'escalates', '$2', 'recheck: on findings → lint (cap 2); simplify_failed: on fail → commit (if claude_review is findings (blocking major))',
  ]);
  page.key('Home');
  // implement declares a null model without the action's setting, and no effort.
  const implement = inspectorRows(page);
  assert.deepEqual([page.document.activeElement, implement.Session, implement.Model, implement.Effort], [stepButton(page, 'implement'), 'fresh', 'the executor\'s default', 'not declared']);

  // Escape closes the inspector only; the step stays selected and its button has the focus.
  stepButton(page, 'fix').click();
  box(page, 'fix').click();
  page.document.activeElement = null;
  page.key('Escape');
  assert.deepEqual([inspector(page).hidden, root(page).hidden, page.document.activeElement, box(page, 'fix').classList.contains('wg-sel')], [true, false, stepButton(page, 'fix'), true]);
  assert.deepEqual(marked(page)[0], '  - id: fix');
  // Close does the same; a second Escape leaves the page.
  box(page, 'tests').click();
  inspector(page).querySelector('button')!.click();
  assert.deepEqual([inspector(page).hidden, page.document.activeElement], [true, stepButton(page, 'tests')]);
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden], [true, false]);
});

test('workflow client: a workspace change reads again and clears the graph, inspector and definition; an older answer, or one after the page was left, is dropped; the choice is kept', async () => {
  const page = await openWorkflow();
  box(page, 'tests').click();
  root(page).querySelectorAll('button').find((node) => node.dataset.wf === 'definition')!.click();
  const pick = root(page).querySelector('select')!;
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  assert.deepEqual(reads(page).map((request) => request.path), ['api/workflows', 'api/workflows?workspace=web']);
  assert.match(body(page).textContent, /^Loading the workflow…$/);
  assert.deepEqual([root(page).querySelector('svg'), root(page).querySelector('.wf-inspector'), root(page).querySelector('.wf-def')], [null, null, null]);
  // The picker stays usable during the read.
  assert.deepEqual([root(page).querySelector('select')!.value, root(page).querySelector('select')!.disabled], ['web', false]);

  // A newer read (back to app) answered first; the older web answer arriving later is dropped.
  const again = root(page).querySelector('select')!;
  again.value = 'app';
  again.dispatch('change');
  await page.flush();
  reads(page)[2]!.respond(200, answer(appSelection()));
  await page.flush();
  reads(page)[1]!.respond(200, answer(webSelection()));
  await page.flush();
  assert.deepEqual(root(page).querySelectorAll('g[data-wfstep]').map((node) => node.dataset.wfstep), ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']);
  // The workspace change cleared the selection.
  assert.deepEqual([inspector(page).hidden, root(page).querySelectorAll('g.wg-sel').length], [true, 0]);

  // web's own graph, inspector and lines.
  const third = root(page).querySelector('select')!;
  third.value = 'web';
  third.dispatch('change');
  await page.flush();
  reads(page)[3]!.respond(200, answer(webSelection()));
  await page.flush();
  assert.match(root(page).querySelector('.jhead')!.textContent, /web · template classic · schema version 1 · no workspace overlay/);
  assert.deepEqual(root(page).querySelectorAll('g[data-wfstep]').map((node) => node.dataset.wfstep), ['build', 'ship']);
  assert.deepEqual(root(page).querySelectorAll('g[data-wfedge]'), []);
  stepButton(page, 'ship').click();
  assert.deepEqual([inspectorRows(page).Executor, inspectorRows(page).Model], ['human (human)', undefined]);
  assert.deepEqual(marked(page), ['  - id: ship', '    executor: claude', '    action: ship']);

  // Retry reads the same workspace again, keeping the step; an answer after the page was left is
  // dropped, and the next open reads the workspace chosen.
  root(page).querySelector('[data-back]')!.click();
  await page.flush();
  page.$('open-workflow').click();
  await page.flush();
  assert.equal(reads(page).at(-1)!.path, 'api/workflows?workspace=web');
  root(page).querySelector('[data-back]')!.click();
  await page.flush();
  reads(page).at(-1)!.respond(200, answer(appSelection()));
  await page.flush();
  assert.equal(root(page).hidden, true);
  page.$('open-workflow').click();
  await page.flush();
  reads(page).at(-1)!.respond(200, answer(webSelection()));
  await page.flush();
  assert.deepEqual([root(page).querySelector('select')!.value, inspectorRows(page).Step, box(page, 'ship').classList.contains('wg-sel')], ['web', 'ship', true]);

  // A chosen workspace no longer registered (an empty 404): Retry reads the first one.
  const fourth = root(page).querySelector('select')!;
  fourth.value = 'app';
  fourth.dispatch('change');
  await page.flush();
  reads(page).at(-1)!.respond(404, '');
  await page.flush();
  assert.match(body(page).textContent, /api\/workflows\?workspace=app: HTTP 404/);
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(reads(page).at(-1)!.path, 'api/workflows');
});

test('workflow client: loading, empty, failed and invalid states; Retry reads again; the page is in one column of graph, inspector, definition and steps', async () => {
  const page = await openPage('#workflow');
  reads(page)[0]!.respond(500, '');
  await page.flush();
  assert.match(body(page).textContent, /^The workflow could not be read \(api\/workflows: HTTP 500\)\.Retry$/);
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(reads(page).length, 2);
  assert.match(body(page).textContent, /^Loading the workflow…$/);
  reads(page)[1]!.respond(200, { workspaces: [], selection: null });
  await page.flush();
  assert.match(body(page).textContent, /^No workspace is registered: add one under Workspaces\.$/);
  assert.equal(root(page).querySelector('select')!.disabled, true);

  root(page).querySelector('[data-back]')!.click();
  await page.flush();
  page.$('open-workflow').click();
  await page.flush();
  reads(page).at(-1)!.respond(200, answer({
    workspace: 'bad', state: 'invalid',
    diagnostic: { message: 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.', file: 'workflows/bad.yaml', line: 5, column: 7, problems: 2 },
  }, ['app', 'bad']));
  await page.flush();
  assert.match(body(page).textContent, /^The workflow does not pass its checks\. Run sf workflow validate with the workspace for the details\.First problem at workflows\/bad\.yaml:5:7\. 2 problems\.Retry$/);
  const pick = root(page).querySelector('select')!;
  assert.deepEqual([pick.value, pick.disabled, pick.querySelectorAll('option').map((option) => option.textContent)], ['bad', false, ['app', 'bad']]);
  assert.equal(root(page).querySelector('[data-wf="definition"]'), null);
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(reads(page).at(-1)!.path, 'api/workflows?workspace=bad');
  reads(page).at(-1)!.respond(200, answer({ ...appSelection(), workspace: 'bad' }, ['app', 'bad']));
  await page.flush();
  // The order the narrow screen stacks: graph (in its own scrolling box), inspector, definition, steps.
  page.window.innerWidth = 390;
  assert.deepEqual((root(page).querySelector('.wf-main')!.children as FakeElement[]).map((node) => node.className), ['wf-graph', 'wf-inspector', 'wf-def', 'wf-outline']);
  assert.equal(root(page).querySelector('.wf-graph')!.getAttribute('aria-label'), 'Graph');
});

test('workflow client: the classic workflow as the server projects it: tests_fix and e2e_fix leave mr_prep\'s left branches without running behind e2e or mr_text, and no line runs through another box', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-view-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, config);
    const data = await readWorkflowView(undefined, config);
    assert.ok(data?.selection?.state === 'ok');
    const page = await openWorkflow(data.selection);
    assert.deepEqual(crossings(page, data.selection.transitions), []);
    // tests sits left of e2e and mr_text at their height: its line goes down the gap beside it, not across them.
    const line = root(page).querySelectorAll('g[data-wfedge]').find((node) => node.dataset.wfedge === 'tests_fix')!;
    const numbers = line.querySelector('path')!.getAttribute('d')!.match(/-?[\d.]+/g)!.map(Number);
    const tests = rect(box(page, 'tests'));
    const e2e = rect(box(page, 'e2e'));
    assert.deepEqual([numbers[0], numbers[1]! > tests.y && numbers[1]! < tests.y + tests.h], [tests.x + tests.w, true]);
    assert.ok(numbers[2]! > tests.x + tests.w && numbers[2]! < e2e.x && numbers[3] === numbers[1] && numbers[4] === numbers[2] && numbers[5]! > tests.y + tests.h);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

// The text a node shows: its own and its children's, a hidden element's left out.
const shownText = (node: FakeElement): string => (node.hidden ? '' : node.children.map((child) => ('tagName' in child ? shownText(child as FakeElement) : child.textContent)).join(''));

test('workflow client: the Planning band above the job and the Start gate, from the classic projection: the stages in order on one rail, actors as tags, the user\'s ring and the optional dashed dots, sub-steps indented, the loop\'s bracket and label with the workspace\'s rounds; IDs behind Show step IDs; settings only in a stage\'s detail', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-planning-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2 } }, web: { read_checkout: '/srv/web' } } }, config);
    const data = await readWorkflowView(undefined, config);
    assert.ok(data?.selection?.state === 'ok');
    const page = await openWorkflow(data.selection);
    // The band, then the gate, then the job's panes as before.
    assert.deepEqual((body(page).children as FakeElement[]).map((node) => node.className).slice(0, 3), ['wp-band', 'wp-gate', 'wf-main']);
    const band = root(page).querySelector('.wp-band')!;
    assert.equal(band.getAttribute('aria-label'), 'Planning');
    assert.deepEqual([band.querySelector('h3')!.textContent, band.querySelector('.wp-note')!.textContent], ['Planning', 'before Start, nothing touches the code yet']);
    const rows = band.querySelectorAll('.wp-stage');
    assert.deepEqual(rows.map((row) => row.dataset.wpstage), ['request', 'planner_session', 'task_check', 'plan_revision', 'approval', 'queue']);
    const row = (id: string): FakeElement => band.querySelectorAll('[data-wpstage]').find((node) => node.dataset.wpstage === id)!;
    assert.deepEqual(row('planner_session').querySelectorAll('.wp-sub').map((node) => node.dataset.wpstage), ['grill', 'prototype', 'write_task']);
    assert.deepEqual(row('task_check').querySelectorAll('.wp-sub').map((node) => node.dataset.wpstage), ['points']);
    // The labels in order, each followed by its ID, the IDs hidden until Show step IDs.
    const names = band.querySelectorAll('.wp-name');
    assert.deepEqual(names.map((node) => node.textContent), ['Request', 'Planner session', 'Grill', 'Prototype', 'Write the plan', 'Plan check', 'Story points', 'Plan revision', 'Approve the plan', 'Queue']);
    const ids = band.querySelectorAll('.wp-id');
    assert.deepEqual(ids.map((node) => node.textContent), ['request', 'planner_session', 'grill', 'prototype', 'write_task', 'task_check', 'points', 'plan_revision', 'approval', 'queue']);
    assert.ok(names.every((name, index) => name.parentNode!.children.indexOf(ids[index]!) === name.parentNode!.children.indexOf(name) + 1));
    assert.ok(ids.every((node) => node.hidden));
    const toggle = band.querySelector('input')!;
    assert.deepEqual([toggle.type, toggle.checked, shownText(band.querySelector('.wp-toggle')!)], ['checkbox', false, ' Show step IDs']);
    toggle.checked = true;
    toggle.dispatch('change');
    assert.ok(ids.every((node) => !node.hidden));
    toggle.checked = false;
    toggle.dispatch('change');
    assert.ok(ids.every((node) => node.hidden));
    // Who acts, as tags in the actors' tokens; the dots: the user's a ring, an optional one dashed.
    const tags = (id: string): string[] => row(id).querySelector('.wp-title')!.querySelectorAll('.wp-tag').map((node) => `${node.textContent}:${node.className.replace('wp-tag wp-a-', '')}`);
    assert.deepEqual(['request', 'planner_session', 'task_check', 'points', 'plan_revision', 'queue'].map(tags), [
      ['You:you'], ['ChatGPT:chatgpt', 'Claude:claude'], ['Claude:claude', 'Codex:codex'], ['Claude:claude', 'Factory:factory'], ['Codex:codex'], ['Factory:factory'],
    ]);
    const dot = (id: string): string => row(id).querySelector('.wp-dot')!.className;
    assert.deepEqual(['request', 'planner_session', 'grill', 'prototype', 'approval', 'queue'].map(dot), [
      'wp-dot wp-ring wp-a-you', 'wp-dot wp-fill wp-a-chatgpt', 'wp-dot wp-ring wp-a-you wp-subdot', 'wp-dot wp-optional wp-a-claude wp-subdot', 'wp-dot wp-ring wp-a-you', 'wp-dot wp-fill wp-a-factory',
    ]);
    assert.match(row('task_check').querySelector('.wp-when')!.textContent, /^60 seconds after the plan last changed/);
    // The loop: its bracket from plan_revision back to task_check, in the plan check's colour; its label in the stage.
    assert.deepEqual(rows.map((node) => node.querySelector('.wp-loop')?.className ?? null), [null, null, 'wp-loop wp-loop-head wp-a-claude', 'wp-loop wp-loop-tail wp-a-claude', null, null]);
    assert.equal(row('plan_revision').querySelector('.wp-looplabel')!.textContent, '↺ Back to the plan check, up to 2 rounds');
    // No setting is named on the canvas; a stage's name opens its detail, which holds them.
    const canvas = shownText(band);
    for (const name of ['SF_', 'plan_revision.rounds', 'auto_queue', 'auto_planner', 'issue_import', 'factory/src']) {
      assert.ok(!canvas.includes(name), name);
    }
    const revision = names.find((node) => node.dataset.wpstage === 'plan_revision')!;
    assert.equal(revision.getAttribute('aria-expanded'), 'false');
    revision.click();
    const detail = row('plan_revision').querySelector('.wp-detail')!;
    assert.deepEqual([revision.getAttribute('aria-expanded'), revision.getAttribute('aria-controls'), detail.id, detail.hidden], ['true', 'wp-detail-plan_revision', 'wp-detail-plan_revision', false]);
    assert.match(shownText(detail), /plan_revision\.rounds.*read by resolveWorkspace \(factory\/src\/registry\.ts\), factory\/src\/plan-revision\.ts/);
    revision.click();
    assert.deepEqual([revision.getAttribute('aria-expanded'), detail.hidden], ['false', true]);
    // The approval's detail: no setting, and what it records with the code that writes it.
    names.find((node) => node.dataset.wpstage === 'approval')!.click();
    const approval = shownText(row('approval').querySelector('.wp-detail')!);
    assert.match(approval, /^It reads no setting\.What it records, and the code that writes it\.the approval of the saved revision, with its sha256, in the ticket's Historywritten by approvePlan \(factory\/src\/plan-approval\.ts\)/);
    assert.ok(!shownText(row('task_check')).includes('CheckStore'), 'records only in the detail');
    // The gate: a dark pill and its words.
    const gate = root(page).querySelector('.wp-gate')!;
    assert.deepEqual([gate.querySelector('.wp-pill')!.textContent, gate.querySelector('.wp-gatenote')!.textContent], ['Start', 'the queue starts the job in its own worktree']);
    // A workspace without plan_revision: the loop is off there.
    const web = await readWorkflowView('web', config);
    assert.ok(web?.selection?.state === 'ok');
    const other = await openWorkflow(web.selection);
    assert.deepEqual(root(other).querySelectorAll('.wp-looplabel').map((node) => node.textContent), ['↺ Back to the plan check; off in this workspace']);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client (SF-412): the plan check\'s tags, dot, loop colour and agent-named facts follow who checks in the workspace: Codex alone, Claude alone, both, the default rule with Codex beside it off', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-policy-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2 } } } }, config);
    await mkdir(join(config, 'workflows'));
    const settings = { taskCheckAuto: true, taskCheckCodex: 'off' } as Parameters<typeof readWorkflowView>[3];
    // The task_check row's tags, dot, loop bracket and facts with the overlay's planning (none: the default rule).
    const shown = async (overlay: string | null): Promise<unknown[]> => {
      if (overlay === null) {
        await rm(join(config, 'workflows', 'app.yaml'), { force: true });
      } else {
        await writeFile(join(config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nplanning:\n  task_check:\n    ${overlay}\n`);
      }
      const data = await readWorkflowView('app', config, false, settings);
      assert.ok(data?.selection?.state === 'ok');
      const row = root(await openWorkflow(data.selection)).querySelectorAll('.wp-stage').find((node) => node.dataset.wpstage === 'task_check')!;
      return [
        row.querySelector('.wp-title')!.querySelectorAll('.wp-tag').map((node) => `${node.textContent}:${node.className.replace('wp-tag wp-a-', '')}`),
        row.querySelector('.wp-dot')!.className, row.querySelector('.wp-loop')!.className,
        row.querySelector('.wp-facts')!.children.filter((node) => (node as FakeElement).className === 'wp-fact').map((node) => shownText(node as FakeElement).split(' ')[0]),
      ];
    };
    const others = ['Needed', 'Otherwise'];
    assert.deepEqual(await shown('executor: codex'), [['Codex:codex'], 'wp-dot wp-fill wp-a-codex', 'wp-loop wp-loop-head wp-a-codex', ['In', ...others]]);
    assert.deepEqual(await shown('executor: claude'), [['Claude:claude'], 'wp-dot wp-fill wp-a-claude', 'wp-loop wp-loop-head wp-a-claude', ['In', ...others]]);
    assert.deepEqual(await shown('executor: both'), [['Claude:claude', 'Codex:codex'], 'wp-dot wp-fill wp-a-claude', 'wp-loop wp-loop-head wp-a-claude', ['In', ...others]]);
    // The default rule with SF_TASK_CHECK_CODEX off: Claude alone, the template's Codex fact left out.
    assert.deepEqual(await shown(null), [['Claude:claude'], 'wp-dot wp-fill wp-a-claude', 'wp-loop wp-loop-head wp-a-claude', others]);
    // The default rule with Codex beside it (auto): both tags and the template's Codex fact.
    const auto = await readWorkflowView('app', config, false, { ...settings!, taskCheckCodex: 'auto' });
    assert.ok(auto?.selection?.state === 'ok');
    const row = root(await openWorkflow(auto.selection)).querySelectorAll('.wp-stage').find((node) => node.dataset.wpstage === 'task_check')!;
    assert.deepEqual(row.querySelector('.wp-title')!.querySelectorAll('.wp-tag').map((node) => node.textContent), ['Claude', 'Codex']);
    assert.match(shownText(row.querySelector('.wp-facts')!), /^Codex when enabled and a second vendor is due/);
    // The detail words the default rule as codexCheckDue applies it: a Claude Code planner makes Codex due too.
    row.querySelector('.wp-name')!.click();
    assert.match(shownText(row.querySelector('.wp-detail')!), /Who checks.*Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket's planner is Claude Code or the Task's text was not last written by ChatGPT \(the default rule\) \(inherited from the default\)Codex beside/);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client: the plan revision\'s loop and detail follow the workspace\'s policy: the overlay\'s rounds over workspaces.json\'s, each inherited value with its setting and source, an overlay that turns it off keeps the rounds and its loop reads off; no setting named on the canvas', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-revision-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2, force_majors: true } } } }, config);
    await mkdir(join(config, 'workflows'));
    const settings = { taskCheckAuto: true, taskCheckCodex: 'off', codexModel: 'gate-model', codexEffort: undefined } as Parameters<typeof readWorkflowView>[3];
    // The plan_revision row's loop label, then its detail's revision rows (name: value with source).
    const shown = async (lines: string[] | null): Promise<{ label: string; canvas: string; rows: Record<string, string> }> => {
      if (lines === null) {
        await rm(join(config, 'workflows', 'app.yaml'), { force: true });
      } else {
        await writeFile(join(config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'planning:', '  plan_revision:', ...lines.map((line) => `    ${line}`), ''].join('\n'));
      }
      const data = await readWorkflowView('app', config, false, settings);
      assert.ok(data?.selection?.state === 'ok');
      const band = root(await openWorkflow(data.selection)).querySelector('.wp-band')!;
      const row = band.querySelectorAll('.wp-stage').find((node) => node.dataset.wpstage === 'plan_revision')!;
      const canvas = shownText(band);
      row.querySelector('.wp-name')!.click();
      const list = row.querySelector('.wp-detail')!.querySelectorAll('dl')[0]!;
      const terms = list.querySelectorAll('dt').map((node) => node.textContent);
      const values = list.querySelectorAll('dd').map((node) => node.textContent);
      return { label: row.querySelector('.wp-looplabel')!.textContent, canvas, rows: Object.fromEntries(terms.map((term, index) => [term, values[index]!])) };
    };
    const inherited = await shown(null);
    assert.equal(inherited.label, '↺ Back to the plan check, up to 2 rounds');
    assert.deepEqual(inherited.rows, {
      'Revision in this workspace': 'on (workspaces.json: plan_revision)',
      Rounds: '2 (workspaces.json: plan_revision.rounds)',
      'Who revises': 'codex (default: Codex, the only one)',
      'Codex model': 'gate-model (inherited from SF_CODEX_MODEL)',
      'Codex effort': 'Codex\'s config.toml or its profile decides (default: SF_CODEX_EFFORT is not set)',
      'Start anyway with majors left at the cap': 'on (workspaces.json: plan_revision.force_majors)',
    });
    // The overlay's rounds and effort win; enablement and the model stay inherited.
    const overlay = await shown(['rounds: 4', 'effort: high']);
    assert.equal(overlay.label, '↺ Back to the plan check, up to 4 rounds');
    assert.deepEqual([overlay.rows.Rounds, overlay.rows['Codex effort'], overlay.rows['Revision in this workspace'], overlay.rows['Codex model']], [
      '4 (Workspace overlay: planning.plan_revision.rounds)', 'high (Workspace overlay: planning.plan_revision.effort)', 'on (workspaces.json: plan_revision)', 'gate-model (inherited from SF_CODEX_MODEL)',
    ]);
    // Turned off by the overlay: the loop reads off, the rounds kept in the detail.
    const off = await shown(['enabled: false']);
    assert.equal(off.label, '↺ Back to the plan check; off in this workspace');
    assert.deepEqual([off.rows['Revision in this workspace'], off.rows.Rounds], ['off (Workspace overlay: planning.plan_revision.enabled)', '2 (workspaces.json: plan_revision.rounds)']);
    for (const { canvas } of [inherited, overlay, off]) {
      for (const name of ['SF_', 'plan_revision.', 'workspaces.json', 'Workspace overlay']) {
        assert.ok(!canvas.includes(name), name);
      }
    }
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client: a workflow without planning has no band and no gate', async () => {
  const page = await openWorkflow();
  assert.deepEqual([root(page).querySelector('.wp-band'), root(page).querySelector('.wp-gate')], [null, null]);
  assert.equal((body(page).children as FakeElement[])[0]!.className, 'wf-main');
});

// ---------- SF-404: the overlay's editor (workflow-editor.js) ----------

const STARTER = 'schema_version: 1\nextends: classic\n';
const DIGEST = 'a'.repeat(64);
const editable = (selection: unknown = appSelection()) => ({ workspaces: ['app', 'web'], selection, can_edit_overlay: true });
const control = (page: Page, name: string): FakeElement | undefined => root(page).querySelectorAll('button, select, textarea').find((node) => node.dataset.wf === name);
const overlayReads = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === `api/workspaces/${workspace}/workflow-overlay`);
const checksOf = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/workspaces/${workspace}/workflow-overlay/validate`);
const savesOf = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/workspaces/${workspace}/workflow-overlay`);
const source = (page: Page): FakeElement => root(page).querySelector('textarea')!;
const status = (page: Page): string => root(page).querySelector('.we-status')!.textContent;
const diffRows = (page: Page): string[] => root(page).querySelectorAll('.we-diff .r').map((row) => `${row.className === 'r' ? ' ' : row.className === 'r add' ? '+' : '-'}${row.querySelector('.c')!.textContent}`);
const graphSteps = (page: Page): string[] => root(page).querySelectorAll('g[data-wfstep]').map((node) => node.dataset.wfstep!);
// The three panes the draft's projection fills: the graph, the inspector and the definition.
const panes = (page: Page) => [root(page).querySelector('svg'), root(page).querySelector('.wf-inspector'), root(page).querySelector('.wf-def')];
const valid = (projection: unknown = appSelection()) => ({ ok: true, result: { valid: true, projection } });
const refused = (message: string, at: { line?: number; column?: number } = {}) => ({ ok: true, result: { valid: false, diagnostic: { code: 'overlay_invalid', message, ...at } } });

async function typeInto(page: Page, text: string): Promise<void> {
  const area = source(page);
  area.value = text;
  area.dispatch('input');
  await page.flush();
}

// The Workflow page with can_edit_overlay, Edit pressed and the overlay's read answered.
async function openEditor(content: string | null = null, sha256: string | null = null, selection: unknown = appSelection()): Promise<Page> {
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, editable(selection));
  await page.flush();
  control(page, 'edit')!.click();
  await page.flush();
  overlayReads(page).at(-1)!.respond(200, { content, sha256 });
  await page.flush();
  return page;
}

test('workflow editor: Edit shows only with can_edit_overlay, for a valid and a diagnostic selection; it is a button the keyboard reaches; the read starts from the starter without a file, diffed against nothing, the focus in the source', async () => {
  const off = await openWorkflow();
  assert.equal(control(off, 'edit'), undefined, 'no Edit without can_edit_overlay');
  const invalid = await openPage('#workflow');
  reads(invalid).at(-1)!.respond(200, editable({ workspace: 'app', state: 'invalid', diagnostic: { message: 'The workflow does not pass its checks.', file: 'workflows/app.yaml', line: 3, column: 1, problems: 1 } }));
  await invalid.flush();
  assert.equal(control(invalid, 'edit')?.tagName, 'BUTTON');

  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  const edit = control(page, 'edit')!;
  assert.deepEqual([edit.tagName, edit.getAttribute('type'), edit.getAttribute('title')], ['BUTTON', 'button', 'Edit workflows/app.yaml, the workspace\'s overlay']);
  edit.focus();
  edit.click();
  await page.flush();
  assert.deepEqual(overlayReads(page).length, 1);
  assert.match(body(page).textContent, /Reading the workflow file…/);
  overlayReads(page)[0]!.respond(200, { content: null, sha256: null });
  await page.flush();
  // The starter, diffed against nothing; the focus in the source, which its label names.
  assert.equal(source(page).value, STARTER);
  assert.equal(page.document.activeElement, source(page));
  assert.equal(root(page).querySelector('label')!.getAttribute('for'), source(page).id);
  assert.deepEqual(diffRows(page).filter((row) => row !== ' '), ['+schema_version: 1', '+extends: classic']);
  assert.match(root(page).querySelector('.jhead .t2')!.textContent, /^app · editing workflows\/app\.yaml · no saved file yet$/);
  // Checked at once: the panes empty, Save off, until the answer.
  assert.deepEqual(checksOf(page).map((request) => JSON.parse(request.body!)), [{ content: STARTER }]);
  assert.deepEqual(panes(page), [null, null, null]);
  assert.equal(control(page, 'save')!.disabled, true);
  assert.match(status(page), /^Checking the draft…$/);
  assert.equal(root(page).querySelector('.we-status')!.getAttribute('role'), 'status');
  checksOf(page)[0]!.respond(200, valid());
  await page.flush();
  assert.deepEqual(graphSteps(page), ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']);
  // A starter without a file can be saved; the buttons are buttons.
  assert.equal(control(page, 'save')!.disabled, false);
  assert.deepEqual(['save', 'reload', 'cancel'].map((name) => control(page, name)!.tagName), ['BUTTON', 'BUTTON', 'BUTTON']);
  assert.equal(page.document.activeElement, source(page), 'the check\'s answer leaves the focus in the source');
});

test('workflow editor: the source and the diff are set as text, never as markup', async () => {
  const saved = `${STARTER}# <b>bold</b> &amp; <img src=x onerror=alert(1)>\n`;
  const page = await openEditor(saved, DIGEST);
  assert.equal(source(page).value, saved);
  await typeInto(page, `${saved}# <script>alert(2)</script>\n`);
  assert.deepEqual(diffRows(page).filter((row) => row.startsWith('+')), ['+# <script>alert(2)</script>']);
  assert.ok(diffRows(page).includes(' # <b>bold</b> &amp; <img src=x onerror=alert(1)>'));
  assert.deepEqual([root(page).querySelectorAll('b').length, root(page).querySelectorAll('img').length, root(page).querySelectorAll('script').length], [0, 0, 0]);
  checksOf(page)[0]!.respond(200, refused('Unknown field <i>x</i>.', { line: 3, column: 1 }));
  page.tick(300);
  await page.flush();
  checksOf(page)[1]!.respond(200, refused('Unknown field <i>x</i>.', { line: 3, column: 1 }));
  await page.flush();
  assert.equal(status(page), 'The draft does not pass its checks (line 3, column 1): Unknown field <i>x</i>.');
  assert.equal(root(page).querySelectorAll('i').length, 0);
});

test('workflow editor: an edit clears the three panes and turns Save off until its check, sent 300 ms after the last edit; one projection fills the graph, the inspector and the definition; answers to an older draft, another workspace or an older editor are dropped', async () => {
  const page = await openEditor(STARTER, DIGEST);
  checksOf(page)[0]!.respond(200, valid());
  await page.flush();
  assert.equal(control(page, 'save')!.disabled, true, 'nothing to save in an unchanged file');
  await typeInto(page, `${STARTER}# a\n`);
  assert.deepEqual(panes(page), [null, null, null]);
  assert.equal(control(page, 'save')!.disabled, true);
  assert.equal(page.document.activeElement, source(page));
  await typeInto(page, `${STARTER}# ab\n`);
  // One timer per quiet time: the first edit's was cleared.
  assert.deepEqual(page.timers.filter((timer) => timer.ms === 300).map((timer) => timer.cleared), [true, false]);
  assert.equal(page.tick(300), 1);
  await page.flush();
  assert.deepEqual(checksOf(page).map((request) => JSON.parse(request.body!).content), [STARTER, `${STARTER}# ab\n`]);
  // An edit while the check runs: its answer is dropped.
  await typeInto(page, `${STARTER}# abc\n`);
  checksOf(page)[1]!.respond(200, valid(webSelection()));
  await page.flush();
  assert.deepEqual(panes(page), [null, null, null]);
  page.tick(300);
  await page.flush();
  // A refusal: no panes, Save off, the message and its place.
  checksOf(page)[2]!.respond(200, refused('Expected boolean.', { line: 5, column: 5 }));
  await page.flush();
  assert.deepEqual([panes(page), control(page, 'save')!.disabled, status(page)], [[null, null, null], true, 'The draft does not pass its checks (line 5, column 5): Expected boolean.']);
  await typeInto(page, `${STARTER}# abcd\n`);
  page.tick(300);
  await page.flush();
  // A floor refusal has no place.
  checksOf(page)[3]!.respond(200, refused('Every route to a delivery step must run the tests; one does not.'));
  await page.flush();
  assert.equal(status(page), 'The draft does not pass its checks: Every route to a delivery step must run the tests; one does not.');
  await typeInto(page, `${STARTER}# abcde\n`);
  page.tick(300);
  await page.flush();
  checksOf(page)[4]!.respond(200, valid());
  await page.flush();
  // The graph, the inspector and the definition of the one projection, the selection shared.
  assert.equal(control(page, 'save')!.disabled, false);
  box(page, 'tests').click();
  control(page, 'definition')!.click();
  assert.deepEqual([inspector(page).hidden, inspectorRows(page).Step, marked(page)], [false, 'tests', ['  - id: tests', '    executor: claude', '    action: tests']]);
  stepButton(page, 'lint').click();
  assert.deepEqual([inspectorRows(page).Step, marked(page)[0], root(page).querySelectorAll('g.wg-sel').map((node) => node.dataset.wfstep)], ['lint', '  - id: lint', ['lint']]);
  // A failed check: its reason, the panes empty.
  await typeInto(page, `${STARTER}# x\n`);
  page.tick(300);
  await page.flush();
  checksOf(page)[5]!.fail();
  await page.flush();
  assert.match(status(page), /^The draft could not be checked \(Failed to fetch\)\.$/);
  assert.deepEqual(panes(page), [null, null, null]);

  // Another workspace chosen while app's check runs: app's answer is dropped there.
  page.tick(300);
  await typeInto(page, `${STARTER}# y\n`);
  page.tick(300);
  await page.flush();
  const pending = checksOf(page).at(-1)!;
  const pick = control(page, 'workspace')!;
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  overlayReads(page, 'web')[0]!.respond(200, { content: null, sha256: null });
  await page.flush();
  pending.respond(200, valid());
  await page.flush();
  assert.deepEqual([source(page).value, panes(page)], [STARTER, [null, null, null]]);
  // An older editor's answer: Cancel, Edit again, then the old check answers.
  const oldCheck = checksOf(page, 'web')[0]!;
  control(page, 'cancel')!.click();
  await page.flush();
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  control(page, 'edit')!.click();
  await page.flush();
  overlayReads(page, 'web')[1]!.respond(200, { content: null, sha256: null });
  await page.flush();
  oldCheck.respond(200, valid(appSelection()));
  await page.flush();
  assert.deepEqual(panes(page), [null, null, null]);
  checksOf(page, 'web')[1]!.respond(200, valid(webSelection()));
  await page.flush();
  assert.deepEqual(graphSteps(page), ['build', 'ship']);
});

test('workflow editor: each workspace keeps its draft in memory; the picker switches the draft shown, reading only a workspace without one', async () => {
  const page = await openEditor(STARTER, DIGEST);
  await typeInto(page, `${STARTER}# app draft\n`);
  const pick = control(page, 'workspace')!;
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  assert.equal(overlayReads(page, 'web').length, 1);
  overlayReads(page, 'web')[0]!.respond(200, { content: `${STARTER}# web saved\n`, sha256: DIGEST });
  await page.flush();
  assert.equal(source(page).value, `${STARTER}# web saved\n`);
  await typeInto(page, `${STARTER}# web draft\n`);
  const back = control(page, 'workspace')!;
  back.value = 'app';
  back.dispatch('change');
  await page.flush();
  assert.deepEqual([overlayReads(page, 'app').length, source(page).value], [1, `${STARTER}# app draft\n`]);
  assert.match(root(page).querySelector('.jhead .t2')!.textContent, /^app · editing workflows\/app\.yaml · unsaved changes$/);
  // The page left and opened again: Edit shows the draft kept, checked again.
  root(page).querySelector('[data-back]')!.click();
  await page.flush();
  page.$('open-workflow').click();
  await page.flush();
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  control(page, 'edit')!.click();
  await page.flush();
  assert.deepEqual([overlayReads(page, 'app').length, source(page).value, JSON.parse(checksOf(page).at(-1)!.body!).content], [1, `${STARTER}# app draft\n`, `${STARTER}# app draft\n`]);
});

test('workflow editor: Save sends the text over the digest read and adopts the text, the new digest and the projection it answers; a conflict keeps the draft and offers Reload; an answer that does not arrive leaves Save off until Reload', async () => {
  const page = await openEditor(STARTER, DIGEST);
  checksOf(page)[0]!.respond(200, valid());
  const draft = `${STARTER}steps:\n  simplify: {enabled: false}\n`;
  await typeInto(page, draft);
  page.tick(300);
  await page.flush();
  checksOf(page)[1]!.respond(200, valid());
  await page.flush();
  control(page, 'save')!.click();
  await page.flush();
  assert.deepEqual(savesOf(page).map((request) => JSON.parse(request.body!)), [{ content: draft, sha256: DIGEST }]);
  assert.deepEqual([control(page, 'save')!.disabled, control(page, 'save')!.textContent, status(page)], [true, 'Saving…', 'Saving…']);
  // While the Save is unresolved, Reload and Cancel can neither drop the draft nor read the file
  // again: both are off, and a click does nothing.
  assert.deepEqual([control(page, 'reload')!.disabled, control(page, 'cancel')!.disabled], [true, true]);
  for (const name of ['reload', 'reload', 'cancel', 'cancel']) {
    control(page, name)!.click();
    await page.flush();
  }
  assert.deepEqual([overlayReads(page).length, source(page).value, reads(page).length], [1, draft, 1]);
  const next = 'b'.repeat(64);
  savesOf(page)[0]!.respond(200, { ok: true, result: { sha256: next, projection: webSelection() } });
  await page.flush();
  assert.deepEqual([control(page, 'reload')!.disabled, control(page, 'cancel')!.disabled], [false, false]);
  assert.deepEqual([status(page), graphSteps(page), diffRows(page)], ['Saved workflows/app.yaml.', ['build', 'ship'], []]);
  assert.equal(root(page).querySelector('.we-diff')!.textContent, 'No difference.');
  assert.equal(control(page, 'save')!.disabled, true, 'nothing left to save');
  assert.equal(page.requests.filter((request) => request.path.startsWith('api/workflows')).length, 1, 'Save reads no other page data');

  // A conflict: the draft kept, the refusal shown, Reload offered.
  await typeInto(page, `${draft}# mine\n`);
  page.tick(300);
  await page.flush();
  checksOf(page).at(-1)!.respond(200, valid());
  await page.flush();
  control(page, 'save')!.click();
  await page.flush();
  assert.equal(JSON.parse(savesOf(page)[1]!.body!).sha256, next, 'the digest Save answered');
  savesOf(page)[1]!.respond(409, { ok: false, error: { code: 'overlay_changed', message: 'The workflow file changed since it was read: Reload it.' } });
  await page.flush();
  assert.equal(source(page).value, `${draft}# mine\n`);
  assert.match(status(page), /^The file changed since it was read; your draft is kept\./);
  assert.match(control(page, 'reload')!.className, /primary/);
  // Save waits for Reload: a retry over the same digest would only conflict again.
  assert.equal(control(page, 'save')!.disabled, true);
  control(page, 'reload')!.click();
  control(page, 'reload')!.click();
  await page.flush();
  overlayReads(page).at(-1)!.respond(200, { content: draft, sha256: next });
  await page.flush();
  await typeInto(page, `${draft}# mine\n`);
  page.tick(300);
  await page.flush();
  checksOf(page).at(-1)!.respond(200, valid());
  await page.flush();
  assert.equal(control(page, 'save')!.disabled, false);
  // Another refusal: its message.
  control(page, 'save')!.click();
  await page.flush();
  savesOf(page)[2]!.respond(400, { ok: false, error: { code: 'overlay_invalid', message: 'Expected boolean.' } });
  await page.flush();
  assert.equal(status(page), 'Not saved: Expected boolean.');

  // No answer: the save may have happened; Save stays off, even after a new valid check.
  control(page, 'save')!.click();
  await page.flush();
  savesOf(page)[3]!.fail();
  await page.flush();
  assert.match(status(page), /^The answer did not arrive \(Failed to fetch\): the file may or may not be saved\. Reload to read it before saving again\.$/);
  assert.equal(control(page, 'save')!.disabled, true);
  await typeInto(page, `${draft}# mine again\n`);
  page.tick(300);
  await page.flush();
  checksOf(page).at(-1)!.respond(200, valid());
  await page.flush();
  assert.equal(control(page, 'save')!.disabled, true);
  // Reload (armed, the draft has changes) reads the file again; Save works again.
  control(page, 'reload')!.click();
  control(page, 'reload')!.click();
  await page.flush();
  overlayReads(page).at(-1)!.respond(200, { content: draft, sha256: next });
  await page.flush();
  assert.equal(source(page).value, draft);
  await typeInto(page, `${draft}# after reload\n`);
  page.tick(300);
  await page.flush();
  checksOf(page).at(-1)!.respond(200, valid());
  await page.flush();
  assert.equal(control(page, 'save')!.disabled, false);
});

test('workflow editor: Reload and Cancel of a draft with changes arm in place (no confirm()), a second click within ARM_MS discards it, ARM_MS later they disarm; with no change they act at once', async () => {
  const page = await openEditor(STARTER, DIGEST);
  checksOf(page)[0]!.respond(200, valid());
  await page.flush();
  // Clean: Reload reads again at once.
  control(page, 'reload')!.click();
  await page.flush();
  assert.equal(overlayReads(page).length, 2);
  overlayReads(page)[1]!.respond(200, { content: STARTER, sha256: DIGEST });
  await page.flush();
  // Dirty: the first click arms, with its title; ARM_MS later it disarms.
  await typeInto(page, `${STARTER}# change\n`);
  const reload = control(page, 'reload')!;
  assert.equal(reload.getAttribute('title'), 'Discards your changes and reads the saved file again. Click twice.');
  reload.click();
  await page.flush();
  assert.deepEqual([control(page, 'reload')!.textContent, /primary/.test(control(page, 'reload')!.className), overlayReads(page).length], ['Click again to discard', true, 2]);
  assert.equal(page.tick(4000), 1);
  assert.equal(control(page, 'reload')!.textContent, 'Reload');
  // Armed then clicked again: the draft is discarded and the file read.
  control(page, 'reload')!.click();
  control(page, 'reload')!.click();
  await page.flush();
  assert.equal(overlayReads(page).length, 3);
  overlayReads(page)[2]!.respond(200, { content: `${STARTER}# saved\n`, sha256: DIGEST });
  await page.flush();
  assert.equal(source(page).value, `${STARTER}# saved\n`);
  // Cancel of a draft with changes arms; a second click closes the editor and drops the draft.
  await typeInto(page, `${STARTER}# change\n`);
  control(page, 'cancel')!.click();
  await page.flush();
  assert.deepEqual([control(page, 'cancel')!.textContent, control(page, 'cancel')!.getAttribute('title')], ['Click again to discard', 'Discards your changes and closes the editor. Click twice.']);
  control(page, 'cancel')!.click();
  await page.flush();
  assert.equal(root(page).querySelector('textarea'), null);
  // The page reads the workflow again; Edit then reads the file again (no draft kept).
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  control(page, 'edit')!.click();
  await page.flush();
  assert.equal(overlayReads(page).length, 4);
  overlayReads(page)[3]!.respond(200, { content: STARTER, sha256: DIGEST });
  await page.flush();
  // Clean: Cancel closes at once.
  control(page, 'cancel')!.click();
  await page.flush();
  assert.equal(root(page).querySelector('textarea'), null);
});
