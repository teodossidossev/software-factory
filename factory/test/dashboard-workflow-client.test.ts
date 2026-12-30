// The Workflow page in workflow-planning.js and workflow-view.js, run under node:vm against the fake
// page of test/support/fake-dom.ts: #workflow and the old address #settings/workflow open Workflow
// settings and read api/workflows; the list Workflows (workflows.js), to which it belongs; the bar and Escape; a workspace change reads again,
// clearing the rail and the details, and an older answer or one to a page left is dropped; an
// explicit choice is remembered (sf-workflow-workspace), a remembered one the server no longer knows
// is removed and the default read silently; the loading, empty, error and invalid states with Retry.
// The rail (SF-416): the planning, the Start rule and the job in the effective order, sequential
// groups flattened, parallel groups as cards with their join, the classic names, actors as tags,
// dots, disabled steps; every route a bracket in the gutter (shared when rows, direction and cap
// match, split otherwise, on lanes of their own where they overlap, a compact loop on one row) with
// its words beside the row it leaves; "Who does what" highlights an actor; the keyboard moves the
// selection; the details panel in its order, IDs only with Show step IDs; the keys of the workflow in
// force and the selected step's lines. The page's address with its views, Back and Forward, and both
// views for somebody who cannot edit. Then the file as text beside the steps: late answers, a conflict,
// a Save without an answer, Reload's second click, Ctrl+S and Escape, and the browser's question before
// unsaved changes are lost. Then a step of the user's own: where "Add a step" stands, "New step" with
// its search, and the words of such a step and of one that reads a plan. Last, the comparison of the
// workspaces (workflow-compare.js): its rows and columns, "Only where they differ", when each column is
// read, a cell and the way back to it, unsaved changes in several, and its address, over answers made by
// the factory's own functions from files of the test's. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { MessageHistoryItem } from '../src/dashboard-messages.js';
import { workflowFileProblem } from '../src/dashboard-own-workflow-editor.js';
import { projectWorkflowView, readWorkflowFile, readWorkflowView, type WorkflowFileAnswer, type WorkflowViewPayload } from '../src/dashboard-workflow.js';
import { workflowList } from '../src/dashboard-workflow-catalog.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { buildWorkflow } from '../src/workflow.js';
import { changeWorkflowText, workflowPlaces, type WorkflowValue } from '../src/workflow-edit.js';
import { checkWorkflowFile, deleteWorkflowFile, restoreWorkflowFile, saveWorkflowFile } from '../src/workflow-file-edit.js';
import { openWorkflowOverlay, previewWorkflowOverlay, saveWorkflowOverlay, setWorkflowDefault } from '../src/workflow-overlay.js';
import { CODEX_EFFORTS } from '../src/workflow-schema.js';
import { FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';
import { newEnv, newRepo } from './support/harness.js';
import { pushedJob } from './support/merged.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);

// A projected step; template_when follows when unless given (the template's own condition).
function stepNode(id: string, parent: string, extra: Record<string, unknown> = {}) {
  const step = {
    type: 'step', id, parent, origin: 'template', overlay_paths: [`steps.${id}.model`], executor: 'claude', executor_kind: 'agent', executor_handler: 'claude', action: id, action_handler: id,
    action_settings: [], model: null, model_from: 'undeclared', effort: null, effort_from: 'undeclared', when: null, session: null, escalate: null,
    skills: [], principles: [], timeout_ms: null, budget: null, optional: false, enabled: true, floor: null, command: null, lock: null, ports: [], ...extra,
  };
  return { ...step, template_when: Object.hasOwn(extra, 'template_when') ? extra.template_when : step.when };
}
const groupNode = (id: string, kind: string, parent: string | null) => ({ type: 'group', id, kind, join: kind === 'parallel' ? 'all_pass' : null, parent });
const edge = (id: string, from: string, status: string, to: string, cap: number | null, direction: string, extra: Record<string, unknown> = {}) =>
  ({ id, from, status, to, when: null, cap, resolved_cap: cap, direction, answer: null, stop: null, command: false, ...extra });
// A command edge: the user's answer at a stop.
const answerEdge = (id: string, from: string, to: string, direction: string, answer: string, stop: string | null) =>
  edge(id, from, 'needs_human', to, null, direction, { answer, stop, command: true, when: `(command_${answer} = true${stop === null ? '' : ` and ${stop} = true`})` });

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
  quick_fix_max_lines: null, quick_fix_max_files: null, tool_stall_minutes: null, technical_failure_retries: 1,
};

// app: a parallel group with a nested sequence (its steps the group's cards), a disabled optional
// conditional step, an inserted step, and routes back (capped, from a card, into a card, uncapped),
// forward and onto one row.
function appSelection() {
  const nodes = [
    groupNode('job', 'sequential', null),
    stepNode('implement', 'job', { session: 'fresh', model_from: 'default', action_handler: 'implement' }),
    stepNode('fix', 'job', { when: 'fix_due = true', session: { resume: 'implement' }, action_handler: 'fix' }),
    groupNode('review_round', 'parallel', 'job'),
    stepNode('claude_review', 'review_round', { model_from: 'setting', effort_from: 'setting', optional: true, floor: 'review', skills: ['code-review'], principles: ['small'] }),
    groupNode('checks', 'sequential', 'review_round'),
    stepNode('lint', 'checks', { executor: 'command', executor_kind: 'command', executor_handler: 'command', command: 'lint', lock: null, ports: [], origin: 'inserted', overlay_paths: ['insert_after[].step'] }),
    stepNode('tests', 'checks', { executor: 'command', executor_kind: 'command', executor_handler: 'command', command: 'tests', lock: 'e2e', ports: [9000, 9001], timeout_ms: 600000, floor: 'tests' }),
    stepNode('simplify', 'job', { when: '<b>simplify_due</b> = true', optional: true, enabled: false, effort: 'high', effort_from: 'step', escalate: true, budget: { cost_usd: 2, codex_tokens: null } }),
    stepNode('commit', 'job', { executor: 'builtin', executor_kind: 'builtin', executor_handler: 'builtin' }),
  ];
  return {
    workspace: 'app', state: 'ok', template_id: 'classic', schema_version: 1, overlay: true, planning: null, nodes, limits: LIMITS, settings: [],
    transitions: [
      edge('review_fix', 'review_round', 'findings', 'fix', 3, 'backward', { cap: { setting: 'SF_MAX_ITERATIONS' } }),
      // From a card of review_round: its group's row.
      edge('review_retry', 'claude_review', 'fail', 'implement', 1, 'backward'),
      // Into a card of review_round (the inner sequence of its second branch).
      edge('recheck', 'simplify', 'findings', 'lint', 2, 'backward'),
      edge('simplify_failed', 'simplify', 'fail', 'commit', null, 'forward', { when: 'claude_review is findings (blocking major)' }),
      edge('fix_again', 'fix', 'fail', 'implement', null, 'backward'),
      edge('commit_again', 'commit', 'fail', 'commit', 3, 'self'),
    ],
    ...yamlOf(['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']),
  };
}

// web: a different definition, two steps and no transitions.
function webSelection() {
  return {
    workspace: 'web', state: 'ok', template_id: 'classic', schema_version: 1, overlay: false, planning: null, limits: LIMITS, transitions: [], settings: [],
    nodes: [groupNode('job', 'sequential', null), stepNode('build', 'job'), stepNode('ship', 'job', { executor: 'human', executor_kind: 'human', executor_handler: 'human' })],
    ...yamlOf(['build', 'ship']),
  };
}

const answer = (selection: unknown, workspaces = ['app', 'web']) => ({ workspaces, selection });

// Codex's own settings as the answer carries them (codex_defaults): each value with its profile.
const codexOf = (model: string | null, effort: string | null, profile: string | null = null) =>
  ({ model: { value: model, profile: model === null ? null : profile }, effort: { value: effort, profile: effort === null ? null : profile } });
type CodexDefaults = ReturnType<typeof codexOf>;

function job(ticketName: string, state: string) {
  return {
    workspace: 'app', ticket: ticketName, branch: `${ticketName}-x`, base: 'main', state, iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
    error: null, prepared_commit: null, worktree: `/wt/${ticketName}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: `Ticket ${ticketName}`,
    cost_usd: null, review: null, review_ended_at: null, gate: null, now: null, tool_calls: 0, stop: null,
  };
}

// A localStorage over a map.
const storageOf = (map: Map<string, string>) => ({
  getItem: (name: string) => map.get(name) ?? null, setItem: (name: string, value: string) => void map.set(name, value), removeItem: (name: string) => void map.delete(name),
});

// The page at the hash, with the board's data; GETs of api/workflows stay pending for the test. loaded:
// called once its scripts ran, before the page starts.
async function openPage(hash: string, globals: Record<string, unknown> = {}, loaded: (page: Page) => void = () => undefined): Promise<Page> {
  const jobs = [job('T-1', 'working')];
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined), undefined, globals);
  loaded(page);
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

// The page at the hash with a history as a browser keeps it: its entries with their states, Back or
// Forward, and a link followed by a plain click.
async function openWithHistory(hash: string, globals: Record<string, unknown> = {}): Promise<{ page: Page; entries: () => string[]; go: (by: number) => Promise<void>; follow: (link: FakeElement) => Promise<void> }> {
  const entries = [hash];
  const states: unknown[] = [null];
  let at = 0;
  let page: Page | undefined;
  const history = {
    get state(): unknown {
      return states[at];
    },
    // Without a URL (the history mark of the page's start) the entry keeps its own.
    replaceState: (state: unknown, _title: string, url = entries[at]!): void => {
      entries[at] = url;
      states[at] = state;
      page!.location.hash = url;
    },
    pushState: (state: unknown, _title: string, url: string): void => {
      at += 1;
      entries.splice(at, entries.length, url);
      states.splice(at, states.length, state);
      page!.location.hash = url;
    },
  };
  await openPage(hash, { ...globals, history }, (loaded) => {
    page = loaded;
  });
  const shown = page!;
  const go = async (by: number): Promise<void> => {
    at += by;
    assert.ok(entries[at] !== undefined, 'the history has that entry');
    shown.location.hash = entries[at]!;
    shown.window.dispatch('hashchange');
    await shown.flush();
  };
  // The new entry has no state of its own; the one that is left keeps the state it has.
  const follow = async (link: FakeElement): Promise<void> => {
    const state = states[at];
    const event = link.dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
    assert.ok(state !== null && states[at] === state, 'the entry that is left has its history mark');
    if (event.defaultPrevented) {
      return;
    }
    at += 1;
    const href = link.getAttribute('href')!;
    entries.splice(at, entries.length, href);
    states.splice(at, states.length, null);
    shown.location.hash = href;
    shown.window.dispatch('hashchange');
    await shown.flush();
  };
  return { page: shown, entries: () => entries.map((entry, index) => (index === at ? `> ${entry}` : entry)), go, follow };
}

const reads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path.startsWith('api/workflows'));
const root = (page: Page): FakeElement => page.$('workflow');
// Settings opened from the top bar, then the bare address of Workflow settings, as the link of that name on Skills has it.
async function openFromSettings(page: Page): Promise<void> {
  await openSettings(page);
  assert.equal(page.$('settings').hidden, false);
  page.location.hash = '#workflow';
  page.window.dispatch('hashchange');
  await page.flush();
}
async function openSettings(page: Page): Promise<void> {
  page.$('open-settings').click();
  page.$('menu-workspaces').closest('a')!.click();
  await page.flush();
}
const body = (page: Page): FakeElement => root(page).querySelector('.st-body')!;
const stepButton = (page: Page, key: string): FakeElement => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === key)!;
const railKeys = (page: Page): string[] => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').map((node) => node.dataset.wfstep!);
const inspector = (page: Page): FakeElement => root(page).querySelector('.wf-inspector')!;
const detailsTitle = (page: Page): string => inspector(page).querySelector('h3')!.textContent;
// The details' parts by their heading, and the rows of a part's list (Settings by default).
const partOf = (page: Page, title: string): FakeElement | undefined => inspector(page).querySelectorAll('.wf-part').find((node) => node.querySelector('h4')!.textContent === title);
const settingRows = (page: Page, title = 'Settings'): Record<string, string> => {
  const cells = partOf(page, title)?.querySelectorAll('dt, dd') ?? [];
  const rows: Record<string, string> = {};
  for (let index = 0; index < cells.length; index += 2) {
    rows[cells[index]!.textContent] = cells[index + 1]!.textContent;
  }
  return rows;
};
// The entry chosen in the list, and the view by its button.
async function pickEntry(page: Page, name: string): Promise<void> {
  const pick = root(page).querySelector('select')!;
  pick.value = name;
  pick.dispatch('change');
  await page.flush();
}
async function pickView(page: Page, view: 'steps' | 'compare' | 'yaml'): Promise<void> {
  const chosen = control(page, view)!;
  chosen.focus();
  chosen.click();
  await page.flush();
}
const viewShown = (page: Page): string | undefined => ['steps', 'compare', 'yaml'].find((view) => control(page, view)?.getAttribute('aria-pressed') === 'true');
const lede = (page: Page): string => root(page).querySelector('.jhead .t2')!.textContent;
const marked = (page: Page): string[] => root(page).querySelectorAll('.wf-yaml li.hl').map((line) => line.querySelector('code')!.textContent);
const control = (page: Page, name: string): FakeElement | undefined => root(page).querySelectorAll('button, select, textarea, input').find((node) => node.dataset.wf === name);
// The rows of a band, by their data-wfrow.
const rowsOf = (page: Page, band: string): FakeElement[] => root(page).querySelectorAll('.wp-band').find((node) => node.getAttribute('aria-label') === band)!.querySelectorAll('li.wp-stage');
const rowOf = (page: Page, id: string): FakeElement => root(page).querySelectorAll('li.wp-stage').find((node) => node.dataset.wfrow === id)!;
// A row's own children of a class (not its sub-steps' or cards').
const own = (row: FakeElement, className: string): FakeElement[] => (row.children as FakeElement[]).filter((node) => 'classList' in node && node.classList.contains(className));
// The facts of a node's own settings line, buttons and text alike, "<label>|<value>", the value the
// whole bold part, with "|<words after it>" where it has some.
const pairs = (node: FakeElement): string[] => own(node, 'wp-facts').flatMap((line) => line.querySelectorAll('.wp-fact, .wp-value').map((fact) => {
  const value = fact.querySelector('b')!.textContent;
  const after = fact.querySelector('.wp-mark')?.textContent ?? '';
  assert.ok(fact.textContent.endsWith(` ${value}${after}`), fact.textContent);
  return `${fact.textContent.slice(0, -value.length - after.length - 1)}|${value}${after === '' ? '' : `|${after.trim()}`}`;
}));
// A value's button on the rail, by its place in the workspace's file.
const valueButton = (page: Page, at: string): FakeElement | undefined => control(page, `rail:${at}`);
// The words of an origin, which the rail does not hold.
const ORIGINS = ['set for this workspace', 'shared settings', 'whole factory', 'factory\'s own', 'this step', 'Workspace overlay', 'inherited from'];
// Each route label: its routes and its words.
const labels = (page: Page): Array<[string, string]> => root(page).querySelectorAll('.wp-looplabel').map((node) => [node.dataset.wfroute!, node.textContent]);
// The bracket pieces of a route (its data-wfroute), by the row they are in: piece class and lane.
function pieces(page: Page, routes: string): Array<[string, string, string]> {
  return root(page).querySelectorAll('li.wp-stage').flatMap((row) => row.querySelectorAll('.wp-br').filter((node) => node.parentNode === row && node.dataset.wfroute === routes)
    .map((node): [string, string, string] => [row.dataset.wfrow!, node.className.replace(/ wp-a-\w+$/, ''), node.style.getPropertyValue('--lane')]));
}
// The text a node shows: its own and its children's, a hidden element's left out.
const shownText = (node: FakeElement): string => (node.hidden ? '' : node.children.map((child) => ('tagName' in child ? shownText(child as FakeElement) : child.textContent)).join(''));

// The page with the selection read; codex: the answer's codex_defaults, absent without it.
async function openWorkflow(selection: unknown = appSelection(), codex?: CodexDefaults): Promise<Page> {
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, { ...answer(selection), ...(codex === undefined ? {} : { codex_defaults: codex }) });
  await page.flush();
  return page;
}

// The classic selection without its stock command edges (the user's commands answered at a stop):
// the routes the flow takes on its own, whose layout the route tests below pin.
const withoutCommands = (selection: Awaited<ReturnType<typeof classic>>): Awaited<ReturnType<typeof classic>> =>
  ({ ...selection, transitions: selection.transitions.filter((edge) => edge.when?.includes('command_') !== true) });

// The classic projection of a registry (app with two revision rounds, web and the factory's own
// workspace, software-factory, without), with SF_MODEL and SF_MAX_ITERATIONS set in the environment,
// and env's settings beside them; overlay: the lines of the workspace's workflow file after its first
// two, no file without them; shared: those of the file that all workspaces share.
async function classic(workspace = 'app', env: NodeJS.ProcessEnv = {}, overlay: string[] = [], shared: string[] = []) {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-view-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2 } }, web: { read_checkout: '/srv/web' }, 'software-factory': { read_checkout: '/srv/software-factory' } } }, config);
    await mkdir(join(config, 'workflows'));
    for (const [name, lines] of [[workspace, overlay], ['_shared', shared]] as const) {
      if (lines.length > 0) {
        await writeFile(join(config, 'workflows', `${name}.yaml`), ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n'));
      }
    }
    const data = await readWorkflowView(workspace, config, false, loadConfig({ HOME: config, SF_STATE_DIR: join(config, 'state'), SF_MODEL: 'claude-opus-5-5', SF_MAX_ITERATIONS: '8', ...env }));
    assert.ok(data?.selection?.state === 'ok');
    return data.selection;
  } finally {
    await rm(config, { recursive: true, force: true });
  }
}

test('workflow client: #workflow is the settings of a workspace\'s default: it opens with the focus on its crumb Workflows, which leads to the list, and reads api/workflows; it has no name of a workspace before one is known; the bar has the one entry Workflows for both; the bar\'s Board and Escape go to the board', async () => {
  const page = await openPage('#workflow');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.$('stats').hidden], [false, true, true]);
  assert.deepEqual(reads(page).map((request) => request.path), ['api/workflows']);
  assert.match(body(page).textContent, /Loading the workflow…/);
  assert.deepEqual([root(page).querySelector('.jhead .title')!.tagName, root(page).querySelector('.jhead .title')!.textContent], ['H2', 'Workflow settings']);
  assert.equal(root(page).getAttribute('aria-label'), 'Workflow settings');
  assert.equal(root(page).querySelector('.crumbs')!.textContent, 'Workflows›Workflow settings');
  assert.deepEqual([root(page).querySelector('[data-back]'), page.document.activeElement?.dataset.wf], [null, 'list'], 'the bar leads to the Board, and the focus is on the first crumb');

  // The entries of the bar are links, Settings a button with its menu, which has the page.
  assert.deepEqual(page.document.querySelectorAll('.topbar .tabs > a').map((link) => link.getAttribute('href')), ['#board', '#stats', '#digest', '#worklog']);
  assert.deepEqual([page.$('open-settings').tagName, page.$('open-settings').getAttribute('aria-haspopup'), page.$('open-settings').getAttribute('aria-current')], ['BUTTON', 'menu', 'page']);
  assert.deepEqual(page.$('settings-menu').querySelectorAll('a').map((link) => [link.getAttribute('role'), link.getAttribute('href'), link.querySelector('b')!.textContent]), [
    ['menuitem', '#settings/workspaces', 'Workspaces'], ['menuitem', '#workflows', 'Workflows'], ['menuitem', '#settings/skills', 'Skills'], ['menuitem', '#settings/checks', 'Checks'],['menuitem', '#settings/digest', 'Digest settings'], ['menuitem', '#settings/worklog', 'Worklog settings'],
  ]);
  // The page is no entry of the select, which says where it stands in a line that cannot be chosen.
  assert.deepEqual([page.$('page-select').value, page.$('page-none').textContent, page.$('page-none').hidden, page.document.title], ['', 'Workflows › Workflow settings', false, 'Workflow settings · Software Factory']);
  assert.deepEqual(page.$('settings-menu').querySelectorAll('[aria-current]').map((link) => [link.dataset.page, link.getAttribute('aria-current')]), [['workflows', 'true']]);
  // The first crumb leads to the list, whose heading takes the focus.
  const listed = await openPage('#workflow');
  listed.document.activeElement!.click();
  await listed.flush();
  assert.deepEqual([root(listed).hidden, listed.$('workflows').hidden, listed.location.hash, listed.document.activeElement?.textContent], [true, false, '#workflows', 'Workflows']);
  // From a page of Settings, which hides.
  const board = await openPage('');
  assert.equal(root(board).hidden, true);
  await openFromSettings(board);
  assert.deepEqual([root(board).hidden, board.$('settings').hidden, board.location.hash, reads(board).map((request) => request.path)], [false, true, '#workflow', ['api/workflows']]);

  // The bar's Board goes to the board; so does Escape on the page (the select only blurs).
  board.$('open-board').click();
  await board.flush();
  assert.deepEqual([root(board).hidden, board.$('board').hidden], [true, false]);
  reads(page)[0]!.respond(200, answer(appSelection()));
  await page.flush();
  const pick = root(page).querySelector('select')!;
  pick.focus();
  page.key('Escape');
  assert.equal(root(page).hidden, false);
  root(page).querySelector('[data-wf="title"]')!.focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, page.$('board').hidden, page.location.hash], [true, false, '#board']);
  // The other pages hide it. The old address of Goals opens Stats.
  for (const [hash, shown] of [['#app/T-1', 'job'], ['#goals', 'stats'], ['#stats', 'stats'], ['', 'board']] as const) {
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

// What the settings are called: in the heading, the crumbs, the label of the page, the narrow select and the tab.
const settingsNames = (page: Page): unknown[] => [root(page).querySelector('.jhead .title')!.textContent, root(page).querySelector('.crumbs')!.textContent, root(page).getAttribute('aria-label'), page.$('page-none').textContent, page.document.title];
const namesOf = (name: string): unknown[] => [name, `Workflows›${name}`, name, `Workflows › ${name}`, `${name} · Software Factory`];

test('workflow client: the settings are named by the default that was read: "Default workflow in <workspace>" while it is read, after a failed read and where it cannot be told; the shared page is "Shared settings"; a late answer names nothing', async () => {
  const page = await openPage('#workflow?ws=app');
  assert.deepEqual(settingsNames(page), namesOf('Default workflow in app'));
  reads(page)[0]!.respond(200, answer(appSelection()));
  await page.flush();
  assert.deepEqual(settingsNames(page), namesOf('Classic in app'));
  // Another workspace: its name at once, and the older answer changes nothing.
  await pickEntry(page, 'web');
  const late = reads(page).at(-1)!;
  assert.deepEqual(settingsNames(page), namesOf('Default workflow in web'));
  await pickEntry(page, '_shared');
  assert.deepEqual(settingsNames(page), namesOf('Shared settings'));
  late.respond(200, answer(webSelection()));
  await page.flush();
  assert.deepEqual(settingsNames(page), namesOf('Shared settings'));
  reads(page).at(-1)!.respond(200, answer({ ...appSelection(), workspace: '_shared' }));
  await page.flush();
  assert.deepEqual(settingsNames(page), namesOf('Shared settings'));
  // An own file names itself and not the template that it extends.
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, answer({ ...appSelection(), own_file: 'workflows/app/my_review.yaml' }));
  await page.flush();
  assert.deepEqual(settingsNames(page), namesOf('My review in app'));

  const failed = await openPage('#workflow?ws=web');
  reads(failed)[0]!.respond(500, '');
  await failed.flush();
  assert.deepEqual([settingsNames(failed), body(failed).querySelectorAll('button').map((node) => node.textContent)], [namesOf('Default workflow in web'), ['Retry']]);
  body(failed).querySelector('button')!.click();
  await failed.flush();
  reads(failed).at(-1)!.respond(200, answer({ workspace: 'web', state: 'invalid', diagnostic: { message: 'Unknown template step.', file: 'workflows/web.yaml', line: 4, column: 3, problems: 1 } }));
  await failed.flush();
  assert.deepEqual(settingsNames(failed), namesOf('Default workflow in web'));
});

// The list of the workflows (workflows.js).
const CLASSIC_ROW = { id: 'classic', description: 'Implement, Fix', code: true, default: true, problem: null as string | null, source: 'template', changed_at: null as string | null, exportable: false, follows_shared: false, follows_default: false };
// Noon of that day in the test's own time zone, which is the page's too.
const FILE_CHANGED = new Date(2026, 11, 4, 12).toISOString();
const LISTED = [
  { workspace: 'app', rows: [
    { ...CLASSIC_ROW, default: false },
    { ...CLASSIC_ROW, id: 'my_review', description: 'Reads it.', source: 'own', changed_at: FILE_CHANGED, exportable: true },
    { ...CLASSIC_ROW, id: 'broken', description: '', default: false, problem: 'This workflow could not be loaded.', source: 'own', changed_at: FILE_CHANGED, exportable: true },
    { ...CLASSIC_ROW, id: 'linked', description: '', default: false, problem: 'This workflow could not be loaded.', source: 'own' },
    { ...CLASSIC_ROW, id: 'My Notes.yaml', description: '', default: false, problem: 'This workflow file has an invalid name.', source: 'invalid-name' },
  ] },
  { workspace: 'web', rows: [CLASSIC_ROW] },
];
const listReads = (page: Page): FetchRequest[] => page.requests.filter(({ path }) => path === 'api/workflow-list');
const list = (page: Page): FakeElement => page.$('workflows');
const listStatus = (page: Page): string | null => (page.$('workflows-status').hidden ? null : page.$('workflows-status').textContent);
// Each card with its workspaces: those that have a group, or a line under a workflow of the factory.
const sectionNames = (page: Page): string[] => list(page).querySelectorAll('.wfl-sec')
  .map((card) => `${card.querySelector('h3')!.textContent}: ${[...new Set(card.querySelectorAll('h4, .wfl-entry .wfl-about a').map((each) => each.textContent))].join(', ')}`);
const LISTED_NAMES = ['Your own: app', 'Comes with the factory: web, app'];
// What a row says, in order, and its controls by their accessible names; the ones in More follow it.
const rowSays = (row: FakeElement): unknown[] => [
  row.querySelector('.wfl-about')!.children.map((part) => (part as FakeElement).textContent),
  row.querySelectorAll('.wfl-acts button, .wfl-acts a').map((action) => [action.textContent, action.getAttribute('aria-label')]),
];
const rowsIn = (page: Page, card: 'own' | 'factory'): FakeElement[] => list(page).querySelectorAll('.wfl-sec').filter((section) => section.dataset.card === card).flatMap((section) => section.querySelectorAll('.wfl-row'));
const inBar = (page: Page, key: string): FakeElement | undefined => list(page).querySelector('.wfl-bar')?.querySelectorAll('[data-wfl]').find((node) => node.dataset.wfl === key);
// The workspace that New workflow and Import are for: how it is named, and where the two lead.
const targetOf = (page: Page): unknown[] => [
  inBar(page, 'pick') === undefined ? list(page).querySelector('.wfl-for')!.textContent : [inBar(page, 'pick')!.value, ...inBar(page, 'pick')!.querySelectorAll('option').map((option) => option.textContent)],
  ...['new', 'import'].map((key) => [inBar(page, key)!.getAttribute('aria-label'), inBar(page, key)!.getAttribute('href')]),
];
const waysTo = (name: string): unknown[] => [[`New workflow in ${name}`, `#workflows?ws=${name}&mode=new`], [`Import a workflow into ${name}`, `#workflows?ws=${name}&mode=import`]];
const answerList = async (page: Page, workspaces: unknown = LISTED, read: FetchRequest = listReads(page).at(-1)!): Promise<void> => {
  read.respond(200, { workspaces });
  await page.flush();
};
const registered = async (page: Page, ...names: string[]): Promise<void> => {
  page.streams.at(-1)!.emit('workspaces', { workspaces: names.map((name) => ({ name, path: `/srv/${name}`, liveJobs: 0, problem: null, handoff: null, color: 'teal' })) });
  await page.flush();
};
const filterTo = async (page: Page, name: string): Promise<void> => {
  page.$('workspace-filter').value = name;
  page.$('workspace-filter').dispatch('change');
  await page.flush();
};
// The list with app and web registered and its first read under way.
async function openList(from = '#board'): Promise<Page> {
  const page = await openPage(from);
  await registered(page, 'app', 'web');
  page.$('open-settings').click();
  page.$('menu-workflows').closest('a')!.click();
  await page.flush();
  return page;
}
// The list before the page knows the registered workspaces, with its first read under way.
async function openEarly(): Promise<Page> {
  const page = await loadPage(STATIC_DIR, () => undefined);
  page.location.hash = '#workflows';
  page.document.dispatch('DOMContentLoaded');
  page.streams.at(-1)!.emit('open');
  await page.flush();
  return page;
}

test('workflow list: Workflows of the menu and of the page select opens #workflows with the focus on its heading and reads the workflows; the user\'s own stand first under their workspace, then those of the factory; a row says its name, mark, description and problem, and offers New ticket, and in More Export, Make default when it can be used and Delete for a file of the workspace, neither of them for the default; one action without New ticket stands in the row', async () => {
  const page = await openList();
  assert.deepEqual([page.location.hash, list(page).hidden, root(page).hidden, page.document.activeElement?.textContent, page.document.title], ['#workflows', false, true, 'Workflows', 'Workflows · Software Factory']);
  assert.equal(list(page).querySelector('.t2')!.textContent, 'The steps a ticket goes through. Each workspace has a default and can have others.');
  assert.deepEqual([listStatus(page), listReads(page).length, sectionNames(page)], ['Reading workflows…', 1, []]);
  await answerList(page);
  assert.deepEqual([listStatus(page), sectionNames(page), page.document.activeElement?.textContent], [null, LISTED_NAMES, 'Workflows']);
  assert.deepEqual([inBar(page, 'shared')!.textContent, inBar(page, 'shared')!.getAttribute('href'), list(page).querySelectorAll('.wfl-bar').length], ['Shared settings', '#workflow?ws=_shared', 1]);
  const more = (name: string): string[] => ['More', `More for ${name}`];
  assert.deepEqual(rowsIn(page, 'own').map(rowSays), [
    [['My review default', 'Reads it.'], [['New ticket', 'New ticket with My review in app'], more('My review in app'), ['Export', 'Export My review from app']]],
    [['Broken', 'This workflow could not be loaded.'], [more('Broken in app'), ['Export', 'Export Broken from app'], ['Delete', 'Delete Broken from app']]],
    [['Linked', 'This workflow could not be loaded.'], [['Delete', 'Delete Linked from app']]],
    [['My Notes.yaml', 'This workflow file has an invalid name.'], []],
  ]);
  // Both workspaces under the one name and description, the one that has it as the default first.
  const [entry] = list(page).querySelectorAll('.wfl-entry') as [FakeElement];
  assert.deepEqual([list(page).querySelectorAll('.wfl-entry').length, entry.children.slice(0, 2).map((part) => (part as FakeElement).textContent)], [1, ['Classic', 'Implement, Fix']]);
  assert.deepEqual(rowsIn(page, 'factory').map(rowSays), [
    [['Its settings in web default'], [['New ticket', 'New ticket with Classic in web']]],
    [['In app'], [['New ticket', 'New ticket with Classic in app'], more('Classic in app'), ['Make default', 'Make default: Classic in app']]],
  ]);
  // The default leads to the settings of its workspace and has their name, every other one leads to its
  // page, also one that cannot be used. An invalid name is no link.
  assert.deepEqual((['own', 'factory'] as const).map((card) => rowsIn(page, card).flatMap((row) => row.querySelectorAll('.wfl-about a')).map((link) => [link.textContent, link.getAttribute('aria-label'), link.getAttribute('href')])), [
    [['My review', 'My review in app', '#workflow?ws=app'], ['Broken', null, '#workflows?ws=app&id=broken'], ['Linked', null, '#workflows?ws=app&id=linked']],
    [['web', 'Classic in web', '#workflow?ws=web'], ['app', 'Classic in app', '#workflows?ws=app&id=classic']],
  ]);
  assert.deepEqual(list(page).querySelectorAll('[download]').map((link) => link.getAttribute('href')), ['api/workflow-export?workspace=app&id=my_review', 'api/workflow-export?workspace=app&id=broken']);

  const narrow = await openPage('#stats');
  narrow.$('page-select').value = 'workflows';
  narrow.$('page-select').dispatch('change');
  await narrow.flush();
  assert.deepEqual([narrow.location.hash, narrow.document.activeElement?.textContent, narrow.$('page-select').value], ['#workflows', 'Workflows', 'workflows']);
});

test('workflow list: a workflow that starts from the default says so and offers no Make default; with a fault its row keeps the words, the reason and Delete; no row says where a workflow comes from or when it changed', async () => {
  const page = await openList();
  const quick = { ...CLASSIC_ROW, id: 'quick_check', default: false, source: 'own', changed_at: FILE_CHANGED, exportable: true, follows_default: true };
  await answerList(page, [{ workspace: 'app', rows: [CLASSIC_ROW, quick, { ...quick, id: 'faulty', description: '', problem: 'This workflow could not be loaded.' }] }, LISTED[1]]);
  assert.deepEqual(rowsIn(page, 'own').map((row) => [row.querySelector('.wfl-about')!.children.map((part) => (part as FakeElement).textContent), row.querySelectorAll('.wfl-acts button, .wfl-acts a').map((action) => action.textContent)]), [
    [['Quick check', 'Implement, Fix', 'Starts from the default'], ['New ticket', 'More', 'Export', 'Delete']],
    [['Faulty', 'This workflow could not be loaded.', 'Starts from the default'], ['More', 'Export', 'Delete']],
  ]);
  assert.doesNotMatch(page.$('workflows-list').textContent, /comes with the factory|Changed|2026/);
});

test('workflow list: a workflow of the factory stands once with the first description that the list gives and is marked once when it is every default, else at each workspace that has it so; the line of a workspace says its own description and fault', async () => {
  const page = await openList();
  const row = (id: string, isDefault: boolean, extra: object = {}): object => ({ ...CLASSIC_ROW, id, default: isDefault, description: `The words of ${id}.`, ...extra });
  await registered(page, 'app', 'web', 'more');
  await answerList(page, [
    { workspace: 'app', rows: [row('audit', false, { description: '' }), row('classic', false), row('nobodys', false)] },
    { workspace: 'web', rows: [row('audit', false, { description: 'Reads the code.' }), row('classic', true, { description: 'Other words.' }), row('nobodys', false, { problem: 'This workflow names a skill that is not installed.' })] },
    { workspace: 'more', rows: [row('all', true)] },
  ]);
  const says = (): unknown[] => list(page).querySelectorAll('.wfl-entry').map((entry) => [
    ...entry.children.slice(0, -1).map((part) => (part as FakeElement).textContent), entry.querySelectorAll('.wfl-about').map((about) => about.children.map((part) => (part as FakeElement).textContent)),
  ]);
  // The default of app is of no workflow in its list: its settings cannot be read, so it has a group.
  assert.deepEqual(sectionNames(page), ['Your own: app', 'Comes with the factory: app, web, more']);
  assert.deepEqual(says(), [
    ['Audit', 'Reads the code.', [['In app'], ['In web']]],
    ['Classic', 'The words of classic.', [['Its settings in web default', 'Other words.'], ['In app']]],
    ['Nobodys', 'The words of nobodys.', [['In app'], ['In web', 'This workflow names a skill that is not installed.']]],
    ['All default', 'The words of all.', [['Its settings in more']]],
  ]);
  // A line that has only a fault and no action has no empty place for one.
  assert.deepEqual(rowsIn(page, 'factory').map((line) => line.querySelectorAll('.wfl-acts').length), [1, 1, 1, 1, 1, 0, 1]);
  // Every default among the workspaces that the page shows: the mark goes to the name.
  await filterTo(page, 'web');
  assert.deepEqual(says()[1], ['Classic default', 'Other words.', [['Its settings in web']]]);
  assert.deepEqual(sectionNames(page), ['Comes with the factory: web']);
});

test('workflow list: an own workflow with the ID of one of the factory stands in the group of its workspace; a workspace without a default in its list, or without a list, has a group with the link to its settings', async () => {
  const page = await openList();
  await registered(page, 'app', 'web', 'more');
  await answerList(page, [
    { workspace: 'app', rows: [{ ...CLASSIC_ROW, source: 'own', description: 'Mine.', exportable: true }] }, { workspace: 'web', rows: [{ ...CLASSIC_ROW, default: false }] }, { workspace: 'more', rows: null },
  ]);
  assert.deepEqual(sectionNames(page), ['Your own: app, web, more', 'Comes with the factory: web']);
  const groups = list(page).querySelectorAll('.wfl-group').map((group) => group.children.map((part) => (part as FakeElement).textContent));
  assert.deepEqual([groups[0]!.length, groups.slice(1)], [2, [['web', 'Default workflow in web'], ['more', 'Default workflow in more', 'This workspace\'s workflows could not be read.']]]);
  assert.deepEqual([['web'], ['more']].map(([name]) => list(page).querySelectorAll('a').find((link) => link.dataset.wfl === `settings ${name}`)!.getAttribute('href')), ['#workflow?ws=web', '#workflow?ws=more']);
  assert.deepEqual(rowSays(rowsIn(page, 'own')[0]!)[0], ['Classic default', 'Mine.']);
  // Without an own workflow and with a default everywhere there is no "Your own".
  await filterTo(page, 'web');
  assert.deepEqual(sectionNames(page), ['Your own: web', 'Comes with the factory: web']);
});

test('workflow list: the toolbar is for the workspace of the bar, and offers a choice while the bar shows several; the choice starts with the first of the list, changes no filter, and lasts until the bar changes, the page is left or the workspace is gone', async () => {
  const page = await openList();
  await answerList(page);
  await filterTo(page, 'web');
  assert.deepEqual([targetOf(page), sectionNames(page)], [['web', ...waysTo('web')], ['Comes with the factory: web']]);
  await filterTo(page, '');
  assert.deepEqual(targetOf(page), [['app', 'app', 'web'], ...waysTo('app')]);
  const choose = async (name: string): Promise<void> => {
    const pick = inBar(page, 'pick')!;
    pick.focus();
    pick.value = name;
    pick.dispatch('change');
    await page.flush();
  };
  await choose('web');
  assert.deepEqual([targetOf(page), sectionNames(page), page.$('workspace-filter').value, page.document.activeElement === inBar(page, 'pick'), listReads(page).length], [[['web', 'app', 'web'], ...waysTo('web')], LISTED_NAMES, '', true, 1]);
  // A redraw keeps it, with the focus; a list without the workspace starts anew.
  await registered(page, 'api', 'app', 'web');
  await answerList(page, [{ workspace: 'api', rows: [CLASSIC_ROW] }, ...LISTED]);
  assert.deepEqual(targetOf(page), [['web', 'api', 'app', 'web'], ...waysTo('web')]);
  await registered(page, 'api', 'app');
  await answerList(page, [{ workspace: 'api', rows: [CLASSIC_ROW] }, LISTED[0]]);
  assert.deepEqual(targetOf(page), [['api', 'api', 'app'], ...waysTo('api')]);
  await choose('app');
  await filterTo(page, 'api');
  assert.deepEqual(targetOf(page), ['api', ...waysTo('api')]);
  await filterTo(page, '');
  assert.deepEqual(targetOf(page), [['api', 'api', 'app'], ...waysTo('api')]);
  await choose('app');
  page.$('open-board').click();
  page.$('menu-workflows').closest('a')!.click();
  await page.flush();
  await answerList(page, [{ workspace: 'api', rows: [CLASSIC_ROW] }, LISTED[0]]);
  assert.deepEqual(targetOf(page), [['api', 'api', 'app'], ...waysTo('api')]);
  // An answer without any workspace drops the choice too.
  await choose('app');
  await registered(page);
  await answerList(page, []);
  assert.equal(inBar(page, 'pick'), undefined);
  await registered(page, 'api', 'app');
  await answerList(page, [{ workspace: 'api', rows: [CLASSIC_ROW] }, LISTED[0]]);
  assert.deepEqual(targetOf(page), [['api', 'api', 'app'], ...waysTo('api')]);
  // One registered workspace is no choice, also when the bar shows all.
  await registered(page, 'app');
  await answerList(page, [LISTED[0]]);
  assert.deepEqual([targetOf(page), page.$('workspace-filter').value], [['app', ...waysTo('app')], '']);
});

test('workflow list: the links to the settings of the default and of all workspaces open that page, whose crumb leads back; each entry reads again, also with Back', async () => {
  const { page, entries, go, follow } = await openWithHistory('#workflows', { localStorage: storageOf(new Map([['sf-workflow-workspace', 'web']])) });
  await registered(page, 'app', 'web');
  for (const [index, [key, entry]] of ([['shared', '_shared'], ['settings app my_review', 'app']] as const).entries()) {
    await answerList(page);
    await follow(list(page).querySelectorAll('a').find((link) => link.dataset.wfl === key)!);
    assert.deepEqual([await answerEntry(page), list(page).hidden, root(page).hidden, root(page).querySelector('select')!.value, page.document.activeElement?.textContent], [`api/workflows?workspace=${entry}`, true, false, entry, 'Workflows']);
    if (index === 0) {
      root(page).querySelector('.crumbs .back')!.click();
    } else {
      await go(-1);
    }
    await page.flush();
    assert.deepEqual([page.location.hash, list(page).hidden, listReads(page).length, listStatus(page)], ['#workflows', false, index + 2, 'Reading workflows…']);
  }
  assert.deepEqual(entries(), ['#workflows', '#workflow?ws=_shared', '> #workflows', '#workflow?ws=app']);
  page.document.activeElement = null;
  page.key('Escape');
  assert.equal(page.location.hash, '#board');
});

test('workflow list: it shows the workspace that the bar has chosen, on entry and while it is open, without another read; a workspace that could not be read stands beside the others', async () => {
  const page = await openPage('#board');
  await registered(page, 'app', 'web');
  await filterTo(page, 'web');
  page.location.hash = '#workflows';
  page.window.dispatch('hashchange');
  await page.flush();
  await answerList(page, [{ workspace: 'app', rows: null }, LISTED[1]]);
  assert.deepEqual([sectionNames(page), page.$('workspace-filter').hidden, page.$('workspace-filter').value], [['Comes with the factory: web'], false, 'web']);
  await filterTo(page, '');
  assert.deepEqual(list(page).querySelectorAll('.wfl-sec').map((section) => section.querySelectorAll('.err-text').map((line) => line.textContent)), [['This workspace\'s workflows could not be read.'], []]);
  assert.deepEqual([sectionNames(page), list(page).querySelectorAll('.wfl-row').length], [['Your own: app', 'Comes with the factory: web'], 1]);
  await filterTo(page, 'app');
  assert.deepEqual([sectionNames(page), listReads(page).length, page.location.hash], [['Your own: app'], 1, '#workflows']);
  // A redraw of the bar leaves the list and the focus in it alone.
  await filterTo(page, 'web');
  const button = list(page).querySelector('.wfl-acts button')!;
  button.focus();
  page.streams.at(-1)!.emit('jobs', { jobs: [job('T-2', 'working')] });
  await registered(page, 'app', 'web');
  assert.deepEqual([page.document.activeElement === button, list(page).contains(button), listReads(page).length], [true, true, 1]);
});

test('workflow list: a failed read, also one of another shape, offers Try again; a superseded reply, and one after the page was left, is dropped; an empty registry says where to add a workspace', async () => {
  const page = await openList();
  for (const fail of [(read: FetchRequest) => read.fail(), (read: FetchRequest) => read.respond(500, ''), (read: FetchRequest) => read.respond(200, { workspaces: null })]) {
    fail(listReads(page).at(-1)!);
    await page.flush();
    const again = list(page).querySelector('button')!;
    assert.deepEqual([listStatus(page), again.textContent, sectionNames(page)], ['Workflows could not be read.', 'Try again', []]);
    again.focus();
    again.click();
    await page.flush();
    assert.deepEqual([listStatus(page), page.document.activeElement?.textContent], ['Reading workflows…', 'Workflows'], 'the heading takes the focus of the button');
  }
  const late = listReads(page).at(-1)!;
  page.$('open-board').click();
  page.$('menu-workflows').closest('a')!.click();
  await page.flush();
  await answerList(page, LISTED, late);
  assert.deepEqual([listStatus(page), sectionNames(page)], ['Reading workflows…', []]);
  const left = listReads(page).at(-1)!;
  page.$('open-board').click();
  await answerList(page, LISTED, left);
  assert.deepEqual([sectionNames(page), list(page).hidden], [[], true]);
  page.$('menu-workflows').closest('a')!.click();
  await registered(page);
  await answerList(page, []);
  assert.deepEqual([listStatus(page), page.$('workflows-list').textContent, list(page).querySelector('.wfl-bar')], [null, 'No workspace is registered: add one under Workspaces.', null]);
});

// The key and what it leaves: whether the browser may do its own part, the open menu and the focus.
const pressKey = (page: Page, key: string): boolean => page.key(key).defaultPrevented;
const openMenus = (page: Page): string[] => list(page).querySelectorAll('.wfl-more').filter((more) => !more.querySelector('.navmenu')!.hidden).map((more) => more.querySelector('button')!.dataset.wfl!);

test('workflow list: More opens with a click, Down and Up, its keys are those of the bar\'s menu, and Tab, Escape, another menu and a click outside close it; Export leaves the focus on More, or on itself where it stands in the row', async () => {
  const page = await openList();
  await answerList(page, [{ workspace: 'app', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'mine', default: false, source: 'own', exportable: true }, { ...CLASSIC_ROW, id: 'worn', default: false, source: 'template', problem: 'No.', exportable: true }] }, { workspace: 'web', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'notes', default: false, source: 'own' }] }]);
  const at = (): string | undefined => page.document.activeElement?.dataset.wfl;
  const more = (): FakeElement => list(page).querySelectorAll('button').find((node) => node.dataset.wfl === 'more app mine')!;
  const menu = more().parentElement!.querySelector('.navmenu')!;
  assert.deepEqual([more().getAttribute('aria-haspopup'), more().getAttribute('aria-expanded'), menu.getAttribute('role'), menu.children.map((node) => [(node as FakeElement).getAttribute('role'), (node as FakeElement).getAttribute('tabindex')])], ['menu', 'false', 'menu', Array(3).fill(['menuitem', '-1'])]);
  // Enter and Space are the button's own click.
  more().focus();
  more().click();
  assert.deepEqual([openMenus(page), more().getAttribute('aria-expanded'), at()], [['more app mine'], 'true', 'export app mine']);
  for (const [key, focus] of [['ArrowDown', 'default app mine'], ['ArrowDown', 'delete app mine'], ['ArrowDown', 'export app mine'], ['ArrowUp', 'delete app mine'], ['Home', 'export app mine'], ['End', 'delete app mine']] as const) {
    assert.deepEqual([pressKey(page, key), at()], [true, focus], key);
  }
  pressKey(page, 'Escape');
  assert.deepEqual([openMenus(page), more().getAttribute('aria-expanded'), at(), page.location.hash], [[], 'false', 'more app mine', '#workflows']);
  for (const [key, focus] of [['ArrowDown', 'export app mine'], ['ArrowUp', 'delete app mine']] as const) {
    assert.deepEqual([pressKey(page, key), openMenus(page), at()], [true, ['more app mine'], focus], key);
    // Tab goes on from the button by the browser's own step.
    assert.deepEqual([pressKey(page, 'Tab'), openMenus(page), at()], [false, [], 'more app mine'], key);
  }
  more().click();
  page.$('workflows-status').click();
  assert.deepEqual(openMenus(page), []);
  more().click();
  list(page).querySelectorAll('button').find((node) => node.dataset.wfl === 'more web notes')!.click();
  assert.deepEqual([openMenus(page), at()], [['more web notes'], 'default web notes']);
  // A redraw keeps the menu with its focus, and a list without the row closes it.
  await registered(page, 'app', 'web', 'more');
  const again = [{ workspace: 'app', rows: [CLASSIC_ROW] }, { workspace: 'web', rows: [CLASSIC_ROW] }, { workspace: 'more', rows: [CLASSIC_ROW] }];
  await answerList(page, again);
  assert.deepEqual([openMenus(page), page.document.activeElement?.textContent], [[], 'Workflows']);

  // Space chooses, as Enter does by itself on a link or a button.
  const next = await openList();
  await answerList(next, [{ workspace: 'app', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'mine', default: false, source: 'own', exportable: true }, { ...CLASSIC_ROW, id: 'worn', default: false, problem: 'No.', source: 'template', exportable: true }] }, LISTED[1]]);
  const own = list(next).querySelectorAll('button').find((node) => node.dataset.wfl === 'more app mine')!;
  own.focus();
  pressKey(next, 'ArrowDown');
  assert.deepEqual([pressKey(next, ' '), openMenus(next), next.document.activeElement === own], [true, [], true]);
  const direct = list(next).querySelectorAll('a').find((node) => node.dataset.wfl === 'export app worn')!;
  assert.deepEqual([direct.getAttribute('role'), direct.closest('.wfl-more')], [null, null]);
  direct.focus();
  direct.click();
  assert.ok(next.document.activeElement === direct);
  // A choice of a question closes it, and the question has the focus.
  own.focus();
  pressKey(next, 'ArrowUp');
  pressKey(next, ' ');
  await next.flush();
  assert.deepEqual([openMenus(next), next.document.activeElement?.dataset.wfl], [[], 'ask app mine']);
});

test('workflow list: a workspace that is added or removed is read again, under All workspaces and under its own choice; the choice that is gone follows the bar to All workspaces, and the older reply is dropped', async () => {
  const api = { workspace: 'api', rows: [CLASSIC_ROW] };
  const page = await openList();
  await answerList(page);
  await registered(page, 'api', 'app', 'web');
  assert.deepEqual([listReads(page).length, listStatus(page)], [2, 'Reading workflows…']);
  await answerList(page, [api, ...LISTED]);
  assert.deepEqual(sectionNames(page), ['Your own: app', 'Comes with the factory: api, web, app']);
  // Another workspace goes while one is chosen: the choice stays.
  await filterTo(page, 'web');
  await registered(page, 'app', 'web');
  assert.equal(listReads(page).length, 3);
  const older = listReads(page).at(-1)!;
  // Then the chosen one goes, while that read is still out.
  await registered(page, 'app');
  assert.deepEqual([listReads(page).length, page.$('workspace-filter').value], [4, '']);
  await answerList(page, LISTED, older);
  assert.deepEqual([listStatus(page), sectionNames(page)], ['Reading workflows…', []]);
  await answerList(page, [LISTED[0]]);
  assert.deepEqual(sectionNames(page), ['Your own: app', 'Comes with the factory: app']);
  await registered(page, 'app', 'web');
  await answerList(page);
  assert.deepEqual([listReads(page).length, sectionNames(page)], [5, LISTED_NAMES]);
});

test('workflow list: opened before the page knows the registered workspaces, it reads again once when its answer and the first names differ, whichever comes first, and not when they agree', async () => {
  const names = LISTED_NAMES;
  // The answer first, of a registry before or after the page's: the names that follow ask for a new one.
  for (const older of [[], [LISTED[0]], [...LISTED, { workspace: 'gone', rows: [CLASSIC_ROW] }]]) {
    const page = await openEarly();
    await answerList(page, older);
    assert.deepEqual([listStatus(page), listReads(page).length], [null, 1]);
    await registered(page, 'web', 'app');
    assert.deepEqual([listStatus(page), listReads(page).length], ['Reading workflows…', 2]);
    await answerList(page);
    assert.deepEqual([sectionNames(page), listReads(page).length], [names, 2]);
  }
  // The names first, while the read is out: its answer is not shown when it is of another registry.
  for (const older of [[], [LISTED[0]]]) {
    const page = await openEarly();
    await registered(page, 'app', 'web');
    assert.deepEqual([listStatus(page), listReads(page).length], ['Reading workflows…', 1]);
    await answerList(page, older);
    assert.deepEqual([listStatus(page), sectionNames(page), listReads(page).length], ['Reading workflows…', [], 2]);
    // One read at most, also when the server's registry stays another one.
    await answerList(page, older);
    assert.deepEqual([listStatus(page), listReads(page).length], [null, 2]);
  }
  for (const first of ['answer', 'names']) {
    const page = await openEarly();
    await (first === 'answer' ? answerList(page) : registered(page, 'app', 'web'));
    await (first === 'answer' ? registered(page, 'app', 'web') : answerList(page));
    assert.deepEqual([listStatus(page), sectionNames(page), listReads(page).length], [null, names, 1], first);
    // The next change of the registry counts from there.
    await registered(page, 'app');
    assert.deepEqual([listStatus(page), listReads(page).length], ['Reading workflows…', 2], first);
  }
  // A failed read stays with its Try again when the first names come, and a later change reads again.
  const failed = await openEarly();
  listReads(failed)[0]!.fail();
  await registered(failed, 'app');
  assert.deepEqual([listStatus(failed), listReads(failed).length], ['Workflows could not be read.', 1]);
  await registered(failed, 'app', 'web');
  assert.deepEqual([listStatus(failed), listReads(failed).length], ['Reading workflows…', 2]);
});

// The page of one workflow (workflow-file.js).
const FILE = '#workflows?ws=app&id=broken';
const SAVED = '# A note.\nschema_version: 1\n\nid: broken   # <b>kept</b>\n';
const filePage = (page: Page): FakeElement => page.$('workflow-file');
const fileReads = (page: Page): FetchRequest[] => page.requests.filter(({ path }) => path.startsWith('api/workflow?'));
const fileAnswer = (selection: unknown = appSelection(), extra: Record<string, unknown> = {}) =>
  ({ workspaces: ['app', 'web'], selection, can_edit_overlay: false, id: 'broken', description: 'Reads it.', file: 'workflows/app/broken.yaml', saved_text: SAVED, ...extra });
const fileInvalid = (diagnostic: Record<string, unknown> = {}) =>
  ({ workspace: 'app', state: 'invalid', diagnostic: { message: 'This workflow names a skill that is not installed.', file: 'workflows/app/broken.yaml', line: 4, column: 5, problems: 1, ...diagnostic } });
const answerFile = async (page: Page, answered: unknown = fileAnswer(), read = fileReads(page).at(-1)!): Promise<void> => {
  read.respond(200, answered);
  await page.flush();
};
const fileControl = (page: Page, name: string): FakeElement => filePage(page).querySelectorAll('button').find((node) => node.dataset.wff === name)!;
const fileView = (page: Page): string | undefined => ['steps', 'yaml'].find((view) => fileControl(page, view)?.getAttribute('aria-pressed') === 'true');
const fileKeys = (page: Page): string[] => filePage(page).querySelectorAll('button[data-wfstep]').map((node) => node.dataset.wfstep!);
const fileStep = (page: Page, key: string): FakeElement => filePage(page).querySelectorAll('button[data-wfstep]').find((node) => node.dataset.wfstep === key)!;
const chosenStep = (page: Page): string[] => filePage(page).querySelectorAll('button[data-wfstep]').filter((node) => node.getAttribute('aria-pressed') === 'true').map((node) => node.dataset.wfstep!);
const fileDetails = (page: Page): FakeElement => filePage(page).querySelector('.wf-inspector')!;
const fileBody = (page: Page): string => filePage(page).querySelector('.st-body')!.textContent;
const fileText = (page: Page): string[] => filePage(page).querySelectorAll('.wf-yaml li code').map((line) => line.textContent);
const focusAt = (page: Page): string | undefined => page.document.activeElement?.dataset.wff;
const goTo = async (page: Page, hash: string): Promise<void> => {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await page.flush();
};
async function openFile(hash = FILE, answered: unknown = fileAnswer()): Promise<Page> {
  const page = await openPage(hash);
  await answerFile(page, answered);
  return page;
}

test('workflow page: a name of the list opens it with the focus on the crumb; it names the workflow in its title, its crumbs, its label, the select of the narrow bar and the tab, hides the choice of a workspace and shows the steps with the details of the first; the crumb and Back lead to the list', async () => {
  const { page, entries, go, follow } = await openWithHistory('#workflows');
  await registered(page, 'app', 'web');
  await answerList(page);
  const link = (): FakeElement => list(page).querySelectorAll('a').find((node) => node.dataset.wfl === 'open app broken')!;
  await follow(link());
  assert.deepEqual([page.location.hash, filePage(page).hidden, list(page).hidden, root(page).hidden, focusAt(page)], [FILE, false, true, true, 'list']);
  assert.deepEqual(fileReads(page).map(({ method, path }) => [method, path]), [['GET', 'api/workflow?workspace=app&id=broken']]);
  const named = (): unknown[] => [filePage(page).querySelector('.title')!.textContent, filePage(page).querySelector('.crumbs')!.textContent, filePage(page).getAttribute('aria-label'), page.$('page-none').textContent, page.$('page-none').hidden, page.$('page-select').value, page.document.title];
  const names = ['Broken', 'Workflows›Broken', 'Broken', 'Workflows › Broken', false, '', 'Broken · Software Factory'];
  assert.deepEqual([named(), fileBody(page), filePage(page).querySelector('.t2')!.textContent, fileView(page)], [names, 'Reading the workflow…', 'app', undefined]);
  await answerFile(page);
  assert.deepEqual([named(), focusAt(page), fileView(page)], [names, 'list', 'steps']);
  assert.deepEqual(filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), ['app', 'Reads it.']);
  assert.deepEqual([page.$('workspace-filter').hidden, page.$('open-settings').getAttribute('aria-current')], [true, 'page']);
  assert.deepEqual(page.$('settings-menu').querySelectorAll('[aria-current]').map((node) => node.dataset.page), ['workflows']);

  // The rail with the details of its first step, which are for reading only.
  assert.deepEqual([fileKeys(page), chosenStep(page)], [['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit'], ['implement']]);
  assert.deepEqual([fileDetails(page).querySelector('h3')!.textContent, fileDetails(page).querySelector('.wf-stepid')!.textContent], ['Implement', 'Step ID implement']);
  assert.ok(filePage(page).querySelectorAll('.wp-id').every((node) => node.hidden), 'no ID on the rail');
  for (const key of fileKeys(page)) {
    fileStep(page, key).click();
    assert.deepEqual([chosenStep(page), fileDetails(page).querySelector('.wf-stepid')!.textContent], [[key], `Step ID ${key}`]);
    assert.deepEqual(filePage(page).querySelectorAll('select, input, textarea, .ws-add, .wp-value').length, 0, key);
    assert.deepEqual(filePage(page).querySelectorAll('button').filter((node) => node.dataset.wff === undefined && node.dataset.wfstep === undefined), [], key);
  }

  await go(-1);
  assert.deepEqual([page.location.hash, list(page).hidden, filePage(page).hidden, listReads(page).length], ['#workflows', false, true, 2]);
  await answerList(page);
  await follow(link());
  fileControl(page, 'list').click();
  await page.flush();
  assert.deepEqual([entries(), list(page).hidden, page.document.activeElement?.textContent], [['#workflows', FILE, '> #workflows'], false, 'Workflows']);
});

test('workflow page: an address without a workspace or an ID, or with an empty one, opens the list; the first of a repeated key counts, others and unknown views are passed over; the address is written in its own form into the same entry, so one Back leaves it', async () => {
  for (const [hash, written] of [
    ['#workflows', '#workflows'], ['#workflows?', '#workflows'], ['#workflows?ws=app', '#workflows'], ['#workflows?id=broken', '#workflows'], ['#workflows?ws=&id=broken', '#workflows'], ['#workflows?ws=app&id=', '#workflows'],
    ['#workflows?ws=&ws=app&id=broken', '#workflows'], ['#workflows?view=yaml', '#workflows'], ['#workflows?x=1', '#workflows'],
    [FILE, FILE], ['#workflows?id=broken&ws=app', FILE], ['#workflows?ws=app&ws=web&id=broken&id=other', FILE], ['#workflows?ws=app&x=1&id=broken&step=lint', FILE], [`${FILE}&view=steps`, FILE], [`${FILE}&view=compare`, FILE], [`${FILE}&view=`, FILE],
    [`${FILE}&view=yaml`, `${FILE}&view=yaml`], ['#workflows?view=yaml&view=steps&id=broken&ws=app', `${FILE}&view=yaml`], ['#workflows?ws=a%26b&id=x%3Dy', '#workflows?ws=a%26b&id=x%3Dy'],
  ] as const) {
    // From the Board, so that an entry stands before it.
    const { page, entries, go, follow } = await openWithHistory('#board');
    const link = page.document.createElement('a');
    link.setAttribute('href', hash);
    await follow(link);
    assert.deepEqual([entries(), page.location.hash], [['#board', `> ${written}`], written], hash);
    const isFile = written.includes('?');
    assert.deepEqual([filePage(page).hidden, list(page).hidden, fileReads(page).length, listReads(page).length], [!isFile, isFile, isFile ? 1 : 0, isFile ? 0 : 1], hash);
    await go(-1);
    assert.deepEqual([page.$('board').hidden, filePage(page).hidden, list(page).hidden], [false, true, true], hash);
  }
});

test('workflow page: Steps and YAML are entries of the history, which Back and Forward go through without a read and with the selected step kept; the button keeps the focus; YAML shows the saved text as text', async () => {
  const { page, entries, go } = await openWithHistory(FILE);
  await answerFile(page);
  fileStep(page, 'tests').click();
  const turn = async (view: string): Promise<void> => {
    fileControl(page, view).focus();
    fileControl(page, view).click();
    await page.flush();
  };
  await turn('steps');
  assert.deepEqual(entries(), [`> ${FILE}`], 'the view that shows is no choice');
  await turn('yaml');
  assert.deepEqual([entries(), fileView(page), focusAt(page)], [[FILE, `> ${FILE}&view=yaml`], 'yaml', 'yaml']);
  assert.deepEqual([fileText(page), filePage(page).querySelector('.wf-def p')!.textContent, filePage(page).querySelectorAll('li.hl').length], [['# A note.', 'schema_version: 1', '', 'id: broken   # <b>kept</b>', ''], 'The saved workflow file.', 0]);
  assert.deepEqual([filePage(page).querySelector('.wf-inspector'), fileKeys(page)], [null, []]);
  await turn('steps');
  assert.deepEqual([entries(), fileView(page), focusAt(page), chosenStep(page), fileDetails(page).querySelector('h3')!.textContent], [[FILE, `${FILE}&view=yaml`, `> ${FILE}`], 'steps', 'steps', ['tests'], 'Tests']);
  await go(-1);
  assert.deepEqual([fileView(page), page.location.hash], ['yaml', `${FILE}&view=yaml`]);
  await go(-1);
  assert.deepEqual([fileView(page), chosenStep(page), page.location.hash], ['steps', ['tests'], FILE]);
  await go(1);
  assert.deepEqual([fileView(page), fileReads(page).length, entries()], ['yaml', 1, [FILE, `> ${FILE}&view=yaml`, FILE]]);
  // Another workflow is read, and its first step is selected.
  await goTo(page, '#workflows?ws=web&id=broken');
  assert.deepEqual([fileReads(page).length, fileBody(page)], [2, 'Reading the workflow…']);
  await answerFile(page, fileAnswer(webSelection()));
  assert.deepEqual([fileView(page), chosenStep(page), filePage(page).querySelector('.t2')!.children[0]!.textContent], ['steps', ['build'], 'web']);
  // An address with YAML opens it, and its first Steps has the first step.
  const yaml = await openFile(`${FILE}&view=yaml`);
  assert.deepEqual([fileView(yaml), fileText(yaml).join('\n'), focusAt(yaml)], ['yaml', SAVED, 'list']);
  fileControl(yaml, 'steps').click();
  assert.deepEqual([fileView(yaml), chosenStep(yaml), yaml.location.hash], ['steps', ['implement'], FILE]);
});

test('workflow page: the first step is the first of the rail, also inside a group; Up, Down, Home and End move from step to step with the focus and stop at the ends; Skip leads to the crumb, and Escape to the Board', async () => {
  const nodes = [groupNode('job', 'sequential', null), groupNode('both', 'parallel', 'job'), stepNode('left', 'both'), stepNode('right', 'both'), stepNode('last', 'job')];
  const page = await openFile(FILE, fileAnswer({ ...webSelection(), workspace: 'app', nodes, ...yamlOf(['left', 'right', 'last']) }));
  assert.deepEqual([fileKeys(page), chosenStep(page), fileDetails(page).querySelector('h3')!.textContent], [['left', 'right', 'last'], ['left'], 'Left']);
  fileStep(page, 'left').focus();
  for (const [key, step] of [['ArrowUp', 'left'], ['ArrowDown', 'right'], ['ArrowDown', 'last'], ['ArrowDown', 'last'], ['ArrowUp', 'right'], ['End', 'last'], ['Home', 'left']] as const) {
    const event = page.document.activeElement!.dispatch('keydown', { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
    assert.deepEqual([event.defaultPrevented, page.document.activeElement?.dataset.wfstep, chosenStep(page), fileDetails(page).querySelector('.wf-stepid')!.textContent], [true, step, [step], `Step ID ${step}`], key);
  }
  page.$('skip').dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
  assert.equal(focusAt(page), 'list');
  page.key('Escape');
  await page.flush();
  assert.deepEqual([page.location.hash, page.$('board').hidden, filePage(page).hidden], ['#board', false, true]);
});

test('workflow page: a file that cannot be used opens at YAML in the same entry, with Steps off and the reason and its place over the text; the line is marked only where the diagnostic names this file; a text that is missing says so; Retry reads again', async () => {
  const { page, entries } = await openWithHistory(FILE);
  await answerFile(page, fileAnswer(fileInvalid()));
  const shown = (): unknown[] => [fileView(page), fileControl(page, 'steps').disabled, filePage(page).querySelectorAll('.card2 p').map((line) => line.textContent)];
  const reason = 'This workflow names a skill that is not installed.';
  assert.deepEqual([entries(), shown()], [[`> ${FILE}&view=yaml`], ['yaml', true, [reason, 'First problem at workflows/app/broken.yaml:4:5. 1 problem.']]]);
  assert.deepEqual([filePage(page).querySelectorAll('li.hl').map((line) => line.querySelector('code')!.textContent), fileText(page).join('\n')], [['id: broken   # <b>kept</b>'], SAVED]);
  assert.deepEqual(filePage(page).querySelectorAll('.card2 button').map((node) => node.textContent), ['Retry'], 'no way into an editor');
  // The address of Steps stays with YAML in its own entry.
  await goTo(page, FILE);
  assert.deepEqual([page.location.hash, fileView(page), fileReads(page).length], [`${FILE}&view=yaml`, 'yaml', 1]);

  const again = async (selection: unknown, extra: Record<string, unknown> = {}): Promise<void> => {
    const count = fileReads(page).length;
    const retry = filePage(page).querySelector('.card2 button')!;
    retry.focus();
    retry.click();
    await page.flush();
    assert.deepEqual([fileReads(page).length, fileBody(page), focusAt(page), reads(page)], [count + 1, 'Reading the workflow…', 'list', []]);
    await answerFile(page, fileAnswer(selection, extra));
  };
  // The settings are at fault: their line 4 is no line of this file. A diagnostic without a column or a place.
  await again(fileInvalid({ message: 'This workflow could not be loaded.', file: 'workflows/app.yaml', column: null, problems: 2 }));
  assert.deepEqual([shown()[2], filePage(page).querySelectorAll('li.hl'), fileText(page).join('\n')], [['This workflow could not be loaded.', 'First problem at workflows/app.yaml:4. 2 problems.'], [], SAVED]);
  await again(fileInvalid({ line: null, column: null }), { saved_text: null });
  assert.deepEqual([shown()[2], filePage(page).querySelector('.wf-yaml'), fileBody(page).endsWith('The workflow file could not be read.')], [[reason, 'First problem at workflows/app/broken.yaml. 1 problem.'], null, true]);
  assert.equal(filePage(page).querySelector('.crumbs')!.textContent, 'Workflows›Broken');
  // An empty file is a text too.
  await again(fileInvalid({ file: null, line: null, column: null }), { saved_text: '' });
  assert.deepEqual([shown()[2], filePage(page).querySelector('.wf-yaml') !== null], [[reason, '1 problem.'], true]);
  // It can be used again: YAML stays, and Steps is there.
  await again(appSelection());
  assert.deepEqual([fileView(page), fileControl(page, 'steps').disabled, filePage(page).querySelector('.card2')], ['yaml', false, null]);
  fileControl(page, 'steps').click();
  assert.deepEqual(chosenStep(page), ['implement']);
});

test('workflow page: a saved file with more lines than one call takes arguments shows every line, the reason over it and the marked line', async () => {
  const count = 200_000;
  const lines = Array.from({ length: count }, (_, index) => (index % 2 === 0 ? '' : `# ${index + 1}`));
  assert.throws(() => ((...all: string[]) => all.length)(...lines), RangeError);
  const page = await openFile(FILE, fileAnswer(fileInvalid({ line: count }), { saved_text: lines.join('\n') }));
  const items = filePage(page).querySelector('.wf-yaml')!.children as FakeElement[];
  assert.equal(items.length, count);
  assert.ok(items.every((item, index) => item.dataset.line === String(index + 1) && item.textContent === `${index + 1}${lines[index]}`));
  assert.deepEqual(items.filter((item) => item.classList.contains('hl')).map((item) => item.dataset.line), [String(count)]);
  assert.match(fileBody(page), /^This workflow names a skill that is not installed\./);
});

test('workflow page: a read that fails says so and offers Retry, also for an answer of another workflow or shape; a workflow that is gone could not be found; the crumbs stay', async () => {
  const page = await openPage(FILE);
  const crumbs = 'Workflows›Broken';
  for (const fail of [
    (read: FetchRequest) => read.fail(), (read: FetchRequest) => read.respond(500, { ok: false, error: { code: 'workflow_changed', message: 'x' } }), (read: FetchRequest) => read.respond(200, null), (read: FetchRequest) => read.respond(200, { default: false }),
    (read: FetchRequest) => read.respond(200, fileAnswer(webSelection())), (read: FetchRequest) => read.respond(200, fileAnswer(appSelection(), { id: 'other' })), (read: FetchRequest) => read.respond(200, fileAnswer(null)), (read: FetchRequest) => read.respond(200, fileAnswer(appSelection(), { saved_text: 1 })),
  ]) {
    fail(fileReads(page).at(-1)!);
    await page.flush();
    assert.deepEqual([fileBody(page), filePage(page).querySelector('.crumbs')!.textContent, fileView(page)], ['The workflow could not be read.Retry', crumbs, undefined]);
    filePage(page).querySelector('.card2 button')!.click();
    await page.flush();
  }
  assert.deepEqual([fileReads(page).length, reads(page).length], [9, 0]);
  fileReads(page).at(-1)!.respond(404, '');
  await page.flush();
  assert.deepEqual([fileBody(page), filePage(page).querySelector('.crumbs')!.textContent, page.document.title], ['This workflow could not be found.', crumbs, 'Broken · Software Factory']);
});

test('workflow page: the address of the default opens the settings of its workspace in the same entry, also from YAML', async () => {
  for (const hash of [FILE, `${FILE}&view=yaml`]) {
    const { page, entries, go, follow } = await openWithHistory('#stats');
    const link = page.document.createElement('a');
    link.setAttribute('href', hash);
    await follow(link);
    await answerFile(page, { default: true });
    assert.deepEqual([entries(), filePage(page).hidden, root(page).hidden, reads(page).at(-1)!.path, page.document.activeElement?.dataset.wf], [['#stats', '> #workflow?ws=app'], true, false, 'api/workflows?workspace=app', 'list']);
    await answerEntry(page);
    assert.deepEqual([viewShown(page), page.document.title], ['steps', 'Classic in app · Software Factory']);
    await go(-1);
    assert.equal(page.$('stats').hidden, false);
  }
});

test('workflow page: a reply for a workflow that was left, for a page that was left, or older than another read changes nothing', async () => {
  const page = await openPage(FILE);
  await goTo(page, '#workflows?ws=app&id=other');
  const [older, newer] = fileReads(page) as [FetchRequest, FetchRequest];
  await answerFile(page, { default: true }, older);
  assert.deepEqual([fileBody(page), page.location.hash], ['Reading the workflow…', '#workflows?ws=app&id=other']);
  await answerFile(page, fileAnswer(appSelection(), { id: 'other', description: 'The other.' }), newer);
  assert.equal(filePage(page).querySelector('.t2')!.textContent, 'appThe other.');
  // There and back: the first read of the same workflow is an older one.
  await goTo(page, FILE);
  const first = fileReads(page).at(-1)!;
  await goTo(page, '#workflows?ws=app&id=other');
  await goTo(page, FILE);
  await answerFile(page, fileAnswer(appSelection(), { description: 'Old.' }), first);
  assert.equal(fileBody(page), 'Reading the workflow…');
  // The page is left for the Board, the list and the settings, which keep their place.
  for (const [hash, id] of [['#board', 'board'], ['#workflows', 'workflows'], ['#workflow', 'workflow'], ['#stats', 'stats']] as const) {
    for (const reply of [{ default: true }, fileAnswer(fileInvalid())]) {
      await goTo(page, FILE);
      const left = fileReads(page).at(-1)!;
      await goTo(page, hash);
      const [focus, count] = [page.document.activeElement, page.requests.length];
      await answerFile(page, reply, left);
      assert.deepEqual([page.location.hash, page.$(id).hidden, filePage(page).hidden, page.requests.length, page.document.activeElement === focus], [hash, false, true, count, true], hash);
    }
  }
});

test('workflow client (SF-435): an older projection without action_settings draws the rail, Implement with its executor\'s default model, and opens each step\'s details on that fallback', async () => {
  const selection = await classic('software-factory');
  const older = { ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' ? Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'action_settings' && key !== 'launch_settings')) : node)) };
  assert.ok(older.nodes.every((node) => !Object.hasOwn(node, 'action_settings') && !Object.hasOwn(node, 'launch_settings')));
  const page = await openWorkflow(older);
  assert.equal(root(page).querySelector('.wp-railcard') !== null, true);
  assert.deepEqual(pairs(rowOf(page, 'implement')), ['Model|Claude Code default', 'Effort|Claude Code default']);
  stepButton(page, 'implement').click();
  assert.equal(detailsTitle(page), 'Implement');
  assert.equal(settingRows(page).Model, 'Claude Code default');
  stepButton(page, 'dashboard_screenshots').click();
  assert.equal(detailsTitle(page), 'Dashboard screenshots');
  assert.equal(settingRows(page).Browser, undefined);
});

test('workflow client (SF-435): the dashboard screenshots\' browser shows only whether SF_DASHBOARD_CHROME is set and where: set from the environment with a path, not set by default when missing or empty; the path itself never in the projection nor on the page', async () => {
  const sentinel = '/opt/sentinel-browser-4f1c/chrome';
  const browser = async (env: NodeJS.ProcessEnv) => {
    const selection = await classic('software-factory', env);
    const page = await openWorkflow(selection);
    stepButton(page, 'dashboard_screenshots').click();
    return { row: settingRows(page).Browser, projection: JSON.stringify(selection), page: shownText(root(page)) };
  };
  const set = await browser({ SF_DASHBOARD_CHROME: sentinel });
  assert.equal(set.row, 'set (SF_DASHBOARD_CHROME, environment)');
  assert.ok(!set.projection.includes('sentinel-browser') && !set.page.includes('sentinel-browser'));
  assert.equal((await browser({})).row, 'not set (SF_DASHBOARD_CHROME, default)');
  assert.equal((await browser({ SF_DASHBOARD_CHROME: '' })).row, 'not set (SF_DASHBOARD_CHROME, default)');
});

test('workflow client (SF-416): the classic workflow on one rail: the title, the lede and the tools; the planning, the Start rule and the job in order, groups flattened or as cards with their join, the classic names, actors, dots and settings lines', async () => {
  const page = await openWorkflow(await classic());
  const head = root(page).querySelector('.jhead')!;
  assert.equal(head.querySelector('.t2')!.textContent, 'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.');
  assert.deepEqual(head.querySelectorAll('.tools button, .tools select').map((node) => node.dataset.wf), ['workspace', 'steps', 'compare', 'yaml']);
  // The first sentence is the workflow's own line, as text; one that says nothing of itself has the page's words.
  // A line without an end of a sentence gets a full stop.
  const { description: _description, ...silent } = await classic();
  for (const [shown, first] of [
    [{ ...silent, description: 'Reads <b>two</b> pages.' }, 'Reads <b>two</b> pages.'], [silent, 'From your request to a merge in app.'],
    [{ ...silent, description: 'W'.repeat(160) }, `${'W'.repeat(160)}.`],
    ...['Reads two pages', 'Reads <b>two</b>', 'Reads two pages '].map((description) => [{ ...silent, description }, `${description.trimEnd()}.`]),
    ...['.', '!', '?', '…'].map((end) => [{ ...silent, description: `Reads two pages${end}` }, `Reads two pages${end}`]),
  ] as Array<[unknown, string]>) {
    const opened = await openWorkflow(shown);
    assert.equal(lede(opened), first);
    assert.deepEqual(root(opened).querySelectorAll('.jhead .t2 b'), [], first);  }
  // The three views, one of them pressed.
  const view = head.querySelector('.tools .seg2')!;
  assert.deepEqual([view.getAttribute('role'), view.getAttribute('aria-label')], ['group', 'View']);
  assert.deepEqual(view.querySelectorAll('button').map((node) => [node.textContent, node.getAttribute('aria-pressed')]), [['Steps', 'true'], ['Compare workspaces', 'false'], ['YAML', 'false']]);
  // The rail: Planning, the Start rule, the job, the line Done, what comes after it.
  const rail = root(page).querySelector('.wp-railcard')!;
  assert.deepEqual((rail.children as FakeElement[]).map((node) => `${node.className}:${node.getAttribute('aria-label')}`), ['wp-band:Planning', 'wp-gate:Start: the queue starts the job in its own worktree', 'wp-band:The job', 'wp-gate:Done: the job is over; the change is with you', 'wp-band:After the job']);
  assert.deepEqual(rail.querySelectorAll('.wp-pill').map((pill) => pill.textContent), ['Start', 'Done']);
  assert.deepEqual(rowsOf(page, 'Planning').map((row) => row.dataset.wfrow), ['request', 'planner_session', 'task_check', 'plan_revision', 'approval', 'queue']);
  // Sub-steps indented; Story points folded into the plan check's details.
  assert.deepEqual(rowOf(page, 'planner_session').querySelectorAll('.wp-sub').map((node) => node.dataset.wfrow), ['grill', 'prototype', 'write_task']);
  assert.deepEqual(rowOf(page, 'task_check').querySelectorAll('.wp-sub'), []);
  // Each sub-step with its own actors' tags, the user's and the others'.
  assert.deepEqual(rowOf(page, 'planner_session').querySelectorAll('.wp-sub').map((sub) => [sub.dataset.wfrow, sub.querySelectorAll('.wp-tag').map((tag) => `${tag.textContent}:${tag.className}`)]), [
    ['grill', ['You:wp-tag wp-a-you', 'ChatGPT:wp-tag wp-a-chatgpt', 'Claude:wp-tag wp-a-claude']],
    ['prototype', ['Claude:wp-tag wp-a-claude']],
    ['write_task', ['Factory:wp-tag wp-a-factory']],
  ]);
  // The You chip: Grill, a user's sub-step, stays highlighted inside Planner session, whose own dot,
  // title and purpose dim with its other sub-steps.
  root(page).querySelectorAll('.wf-who .wp-chip').find((chip) => chip.textContent === 'You')!.click();
  const session = rowOf(page, 'planner_session');
  const sub = (id: string) => session.querySelectorAll('.wp-sub').find((node) => node.dataset.wfrow === id)!;
  assert.deepEqual([session.classList.contains('wp-dim'), sub('grill').classList.contains('wp-dim'), sub('prototype').classList.contains('wp-dim'), sub('write_task').classList.contains('wp-dim')], [false, false, true, true]);
  assert.deepEqual(['wp-dot', 'wp-title', 'wp-does'].map((name) => own(session, name)[0]!.classList.contains('wp-dim')), [true, true, true]);
  // A row without sub-steps dims whole; the user's own rows stay.
  assert.deepEqual([rowOf(page, 'task_check').classList.contains('wp-dim'), rowOf(page, 'request').classList.contains('wp-dim'), own(rowOf(page, 'request'), 'wp-title')[0]!.classList.contains('wp-dim')], [true, false, false]);
  root(page).querySelectorAll('.wf-who .wp-chip').find((chip) => chip.textContent === 'You')!.click();
  assert.deepEqual(root(page).querySelectorAll('.wp-dim'), []);
  // The job in the effective order: Fix under Implement, delivery flattened, the parallel groups one row of cards each.
  const job = rowsOf(page, 'The job');
  assert.deepEqual(job.map((row) => row.dataset.wfrow), ['implement', 'review_round', 'review_stop', 'clean', 'simplify', 'mr_prep', 'mr_text', 'last_review', 'evidence', 'design_review', 'last_review_triage', 'commit', 'handover']);
  assert.deepEqual(job.map((row) => row.querySelector('.wp-name')!.textContent), [
    'Implement', 'Reviews', 'Review stop', 'Clean', 'Simplify', 'Tests and end-to-end', 'Merge request text', 'Last review', 'Evidence check', 'Design review', 'Last review triage', 'Commit', 'Hand-over',
  ]);
  // Simplify, which nobody turned on, and the Design review, the one step the template leaves off: dimmed, said in words, Claude's.
  assert.deepEqual(job.filter((row) => row.classList.contains('wp-off')).map((row) => row.dataset.wfrow), ['simplify', 'design_review']);
  const design = rowOf(page, 'design_review');
  assert.deepEqual([design.querySelector('.wp-offtag')?.textContent, own(design, 'wp-title')[0]!.querySelectorAll('.wp-tag').map((tag) => `${tag.textContent}:${tag.className}`), design.querySelector('.wp-when')?.textContent, design.querySelector('.wp-does')?.textContent], [
    'off in this workspace', ['Claude:wp-tag wp-a-claude'], 'when the Task claims a design principle to judge', 'A fresh Claude session judges the change against the design principles its Task claims.',
  ]);
  // The triage's own words: when it runs and what it does.
  const triage = rowOf(page, 'last_review_triage');
  assert.deepEqual([triage.querySelector('.wp-when')?.textContent, triage.querySelector('.wp-does')?.textContent], [
    'when the last review left comments', 'The comments to fix are chosen, by you or, where the workspace allows it, by the arbiter. One Fix and a fresh last review follow.',
  ]);
  // Fix, Implement's sub-step: its name and purpose, a filled sub-dot in the Implementer's colour, no tag of its own (Implement's covers it), its timing left to its details.
  const fix = rowOf(page, 'implement').querySelector('.wp-sub')!;
  assert.deepEqual([fix.dataset.wfrow, fix.dataset.actors, fix.querySelector('.wp-name')!.textContent, fix.querySelector('.wp-does')!.textContent, fix.querySelector('.wp-dot')!.className], [
    'fix', 'impl', 'Fix', 'When a review or a check finds something, the Implementer fixes it in a new round. Then the reviews run again.', 'wp-dot wp-fill wp-a-impl wp-subdot',
  ]);
  assert.deepEqual([fix.querySelectorAll('.wp-tag'), fix.querySelectorAll('.wp-when'), fix.querySelectorAll('.wp-offtag')], [[], [], []]);
  // The stop lines, after the routes and the sub-steps: each with the user's ring.
  const stopLine = (id: string) => own(rowOf(page, id), 'wp-stops')[0]?.textContent ?? null;
  assert.deepEqual(job.map((row) => [row.dataset.wfrow, stopLine(row.dataset.wfrow!)]).filter(([, line]) => line !== null), [
    ['implement', 'Stops for you only when the Implementer asks you something. You answer.'],
    ['review_round', 'Stops for you only when the reviews cannot settle. You accept or answer.'],
    ['simplify', 'Stops for you with its suggestions. You apply them, skip them or answer.'],
    ['mr_prep', 'Stops for you when a failure is left after those rounds, or a check cannot run. You accept, run it again or answer.'],
    ['evidence', 'Stops for you when a required check is unmet or has no readable proof. You run it again or answer.'],
    // A rebase conflict its resolution turn could not resolve: the stock Say routes from Commit.
    ['commit', 'Can stop for you. You answer.'],
  ]);
  assert.deepEqual(own(rowOf(page, 'review_round'), 'wp-stops')[0]!.querySelector('.wp-stopring')!.getAttribute('aria-hidden'), 'true');
  assert.deepEqual((rowOf(page, 'implement').children as FakeElement[]).slice(-2).map((node) => node.className), ['wp-subs', 'wp-stops']);
  assert.deepEqual((rowOf(page, 'review_round').children as FakeElement[]).slice(-2).map((node) => node.className), ['wp-looplabel wp-a-impl', 'wp-stops']);
  const cards = (id: string) => rowOf(page, id).querySelectorAll('.wp-card').map((card) => [card.querySelector('.wp-cardname')!.textContent, card.querySelector('.wp-carddoes')!.textContent]);
  assert.deepEqual(cards('review_round'), [['Claude review', 'Spec and the repository\'s standards.'], ['Codex gate', 'An independent check by the other vendor.']]);
  assert.deepEqual(cards('mr_prep').map(([name]) => name), ['Tests', 'End-to-end']);
  assert.equal(rowOf(page, 'review_round').querySelector('.wp-does')!.textContent, 'Two vendors review the same change at once. Both must pass.');
  assert.equal(rowOf(page, 'mr_prep').querySelector('.wp-does')!.textContent, 'The configured checks run at once on the finished change. Both must pass.');
  // The purposes and timings keyed by ID.
  assert.equal(rowOf(page, 'review_stop').querySelector('.wp-when')!.textContent, 'only when review is off');
  assert.equal(rowOf(page, 'review_stop').querySelector('.wp-does')!.textContent, 'The job waits for you: you read the change yourself and mark it Clean.');
  assert.deepEqual([rowOf(page, 'evidence').querySelector('.wp-name')!.textContent, rowOf(page, 'evidence').querySelector('.wp-does')!.textContent],
    ['Evidence check', 'Before the commit, each required check needs readable proof of a pass on this change or of a failure you explicitly accepted.']);
  assert.equal(rowOf(page, 'commit').querySelector('.wp-does')!.textContent, 'Prepares the commit.');
  assert.deepEqual([rowOf(page, 'handover').querySelector('.wp-when')!.textContent, rowOf(page, 'handover').querySelector('.wp-does')!.textContent], ['when due', 'Delivers the change to your checkout.']);
  // Actors: Implement and Fix the Implementer's, a builtin the factory's, the user's step ringed, optional ones dashed.
  const tags = (id: string) => own(rowOf(page, id), 'wp-title')[0]!.querySelectorAll('.wp-tag').map((tag) => tag.textContent);
  assert.deepEqual([tags('implement'), tags('review_round'), tags('review_stop'), tags('clean'), tags('mr_prep'), tags('mr_text')], [['Implementer'], ['Claude', 'Codex'], ['You'], ['Factory'], ['Factory'], ['Claude']]);
  const dot = (id: string) => rowOf(page, id).querySelector('.wp-dot')!.className;
  assert.deepEqual([dot('implement'), dot('review_stop'), dot('simplify'), dot('request')], ['wp-dot wp-fill wp-a-impl', 'wp-dot wp-ring wp-a-you', 'wp-dot wp-optional wp-a-claude', 'wp-dot wp-ring wp-a-you']);
  // One short settings line at most: an agent step's model and effort, the plan check's Claude, the revision's Codex, the queue's wait.
  assert.deepEqual(['implement', 'task_check', 'queue', 'clean', 'plan_revision'].map((id) => pairs(rowOf(page, id))), [
    ['Model|Opus 5.5', 'Effort|Claude Code default'], ['Claude model|Claude Code default', 'Claude effort|high'], ['Waits for|dependencies, plan, approval where required, slot, machine'], [],
    ['Codex model|Codex default', 'Codex effort|Codex default'],
  ]);
  assert.deepEqual(pairs(fix), ['Model|Opus 5.5', 'Effort|Claude Code default']);
  // No setting named on the canvas; no IDs shown.
  assert.doesNotMatch(shownText(rail), /SF_|plan_revision\.|workspaces\.json/);
  assert.deepEqual(rail.querySelectorAll('.wp-id').filter((node) => !node.hidden), []);
  // "Who does what" and "Choose a step".
  assert.deepEqual(root(page).querySelectorAll('.wf-who .wp-chip').map((chip) => chip.textContent), ['You', 'ChatGPT', 'Claude', 'Implementer', 'Codex', 'Factory']);
  assert.equal(inspector(page).getAttribute('aria-label'), 'Choose a step');
  assert.deepEqual(inspector(page).children.map((node) => (node as FakeElement).className), ['', 'fs13', 'wf-acts']);
  assert.equal(inspector(page).querySelector('p')!.textContent, 'Everything else runs by itself. Select a step to see what drives it.');
  assert.deepEqual(inspector(page).querySelectorAll('.wf-acts li').map((item) => item.textContent), ['Request','Planner session', 'Approve the plan', 'Review stop', 'Merge']);
});

test('workflow client: the factory\'s own page, and it alone, has the capture of its dashboard between the checks and the merge request text: the name, when it runs, the Factory\'s tag, no model; the triage\'s return passes it', async () => {
  const page = await openWorkflow(await classic('software-factory'));
  const ids = rowsOf(page, 'The job').map((row) => row.dataset.wfrow);
  assert.deepEqual(ids, ['implement', 'review_round', 'review_stop', 'clean', 'simplify', 'mr_prep', 'dashboard_screenshots', 'mr_text', 'last_review', 'evidence', 'design_review', 'last_review_triage', 'commit', 'handover']);
  const row = rowOf(page, 'dashboard_screenshots');
  assert.deepEqual([row.querySelector('.wp-name')!.textContent, row.querySelector('.wp-when')!.textContent, own(row, 'wp-title')[0]!.querySelectorAll('.wp-tag').map((tag) => tag.textContent), pairs(row)],
    ['Dashboard screenshots', 'for changes to the factory\'s dashboard', ['Factory'], []]);
  assert.deepEqual(own(row, 'wp-br').map((piece) => [piece.dataset.wfroute, piece.className]), [['last_review_triage_fix', 'wp-br wp-br-through wp-a-impl']]);
  const other = await openWorkflow(await classic('web'));
  assert.deepEqual(rowsOf(other, 'The job').map((entry) => entry.dataset.wfrow), ids.filter((id) => id !== 'dashboard_screenshots'));
  assert.doesNotMatch(root(other).textContent, /factory's dashboard|Dashboard screenshots/);
});

test('workflow client (SF-416): the classic routes: only the automatic returns, two brackets into Implement (Fix\'s row), tests_fix and e2e_fix sharing one, on lanes apart where they overlap, the planning loop with the workspace\'s rounds; their words in the row they leave', async () => {
  const selection = await classic();
  const page = await openWorkflow(selection);
  // The command edges (the user's answers) and the forward simplify_failed draw nothing: no "no round limit" anywhere.
  assert.deepEqual(labels(page), [
    ['plan_revision', '↺ Back to Plan check, up to 2 rounds'],
    ['review_fix', '↺ Findings go back to Fix, up to 8 rounds without progress'],
    ['tests_fix e2e_fix', '↺ A failure goes back to Fix, up to 2 rounds each'],
    // The triage's capped route keeps the generic route words.
    ['last_review_triage_fix', '↺ Findings go back to Fix, up to 1 round'],
  ]);
  assert.doesNotMatch(root(page).querySelector('.wp-railcard')!.textContent, /no round limit/);
  assert.deepEqual(pieces(page, 'simplify_failed'), []);
  assert.deepEqual(root(page).querySelectorAll('.wp-br').filter((node) => /accept|say|retry|simplify/.test(node.dataset.wfroute!)), []);
  // The same rail without the command edges: the same brackets.
  assert.deepEqual(labels(await openWorkflow(withoutCommands(selection))), labels(page));
  // Each label in the row its routes leave.
  assert.deepEqual(['plan_revision', 'review_round', 'simplify', 'mr_prep'].map((id) => own(rowOf(page, id), 'wp-looplabel').length), [1, 1, 0, 1]);
  // Two brackets into Implement, Fix's row. The shared one: out of the checks' row, through the rows between, into Implement with the arrowhead; on the outer lane, since it spans the short one.
  const into = root(page).querySelectorAll('.wp-br-in').filter((node) => node.parentNode === rowOf(page, 'implement'));
  assert.deepEqual(into.map((node) => node.dataset.wfroute), ['review_fix', 'tests_fix e2e_fix', 'last_review_triage_fix']);
  assert.deepEqual(pieces(page, 'tests_fix e2e_fix'), [
    ['implement', 'wp-br wp-br-in wp-down', '1'], ['review_round', 'wp-br wp-br-through', '1'], ['review_stop', 'wp-br wp-br-through', '1'], ['clean', 'wp-br wp-br-through', '1'],
    ['simplify', 'wp-br wp-br-through', '1'], ['mr_prep', 'wp-br wp-br-out wp-up', '1'],
  ]);
  assert.deepEqual(pieces(page, 'review_fix'), [['implement', 'wp-br wp-br-in wp-down', '0'], ['review_round', 'wp-br wp-br-out wp-up', '0']]);
  assert.deepEqual(pieces(page, 'plan_revision'), [['task_check', 'wp-br wp-br-in wp-down', '0'], ['plan_revision', 'wp-br wp-br-out wp-up', '0']]);
  const band = (label: string) => root(page).querySelectorAll('.wp-band').find((node) => node.getAttribute('aria-label') === label)!;
  // The job's three lanes: the triage's bracket into Implement spans the checks' one.
  assert.deepEqual([band('Planning').style.getPropertyValue('--lanes'), band('The job').style.getPropertyValue('--lanes')], ['1', '3']);
  // The bracket takes the colour of the row it enters (Implement: the Implementer's).
  assert.match(into[0]!.className, /wp-a-impl$/);

  // Different resolved caps split the shared bracket; each then says its own, a cap of one in the singular.
  const split = { ...selection, transitions: selection.transitions.map((item) => (item.id === 'e2e_fix' ? { ...item, cap: 1, resolved_cap: 1 } : item)) };
  const other = await openWorkflow(split);
  assert.deepEqual(labels(other).slice(-3, -1), [['tests_fix', '↺ A failure goes back to Fix, up to 2 rounds'], ['e2e_fix', '↺ A failure goes back to Fix, up to 1 round']]);
  assert.deepEqual([pieces(other, 'tests_fix')[0]![2], pieces(other, 'e2e_fix')[0]![2]], ['1', '2']);
  // The review's return counts the rounds without progress only under its setting; a number of the workflow's own counts every round. Two returns that share the setting: "each" last.
  const reviewReturns = async (...edges: Array<Partial<Classic['transitions'][number]>>): Promise<Array<[string, string]>> => labels(await openWorkflow({
    ...selection, transitions: selection.transitions.flatMap((item) => (item.id === 'review_fix' ? edges.map((given) => ({ ...item, ...given })) : [item])),
  })).filter(([routes]) => routes.startsWith('review_fix'));
  assert.deepEqual(await reviewReturns({ cap: 8, resolved_cap: 8 }), [['review_fix', '↺ Findings go back to Fix, up to 8 rounds']]);
  assert.deepEqual(await reviewReturns({ resolved_cap: 1 }), [['review_fix', '↺ Findings go back to Fix, up to 1 round without progress']]);
  assert.deepEqual(await reviewReturns({}, { id: 'review_fix_too' }), [['review_fix review_fix_too', '↺ Findings go back to Fix, up to 8 rounds without progress each']]);
  // A destination of its own splits it too, with the same words otherwise.
  const elsewhere = { ...selection, transitions: selection.transitions.map((item) => (item.id === 'e2e_fix' ? { ...item, to: 'implement' } : item)) };
  assert.deepEqual(labels(await openWorkflow(elsewhere)).slice(-3, -1), [['tests_fix', '↺ A failure goes back to Fix, up to 2 rounds'], ['e2e_fix', '↺ A failure goes back to Implement, up to 2 rounds']]);
  // Without plan_revision in the registry the loop is off in this workspace.
  const web = await openWorkflow(withoutCommands(await classic('web')));
  assert.equal(labels(web)[0]![1], '↺ Back to Plan check; off in this workspace');
});

test('workflow client (SF-416): changed endpoints and caps: a card\'s return leaves its group\'s row, one into a card enters it naming the card, an uncapped return inside a row has no round limit beside the node it leaves, a forward route none, a loop on one row repeats it compactly', async () => {
  const page = await openWorkflow();
  assert.deepEqual(rowsOf(page, 'The job').map((row) => row.dataset.wfrow), ['implement', 'review_round', 'simplify', 'commit']);
  // review_round's children: Claude review's card and the nested sequence's branch card, its steps inside in their order, the inserted one humanized.
  assert.deepEqual(rowOf(page, 'review_round').querySelectorAll('.wp-cardname').map((node) => node.textContent), ['Claude review', 'Checks', 'Lint', 'Tests']);
  // Not the classic two vendors: the group's own words and its ID for its name.
  assert.equal(rowOf(page, 'review_round').querySelector('.wp-does')!.textContent, 'These run at once: Claude review and Checks. Both must pass.');
  assert.deepEqual(labels(page), [
    ['fix_again', '↺ A failure goes back to Implement, no round limit'],
    ['review_fix', '↺ Findings go back to Fix, up to 3 rounds without progress'],
    ['review_retry', '↺ A failure goes back to Implement, up to 1 round'],
    ['recheck', '↺ Findings go back to Lint, up to 2 rounds'],
    ['commit_again', '↺ Repeat Commit, up to 3 rounds'],
  ]);
  // Fix's return to Implement, both on Implement's row: no bracket, its words beside Fix.
  assert.deepEqual([pieces(page, 'fix_again'), rowOf(page, 'implement').querySelector('.wp-sub')!.querySelector('.wp-inner')!.dataset.wfroute], [[], 'fix_again']);
  assert.deepEqual(pieces(page, 'review_retry').map(([row, piece]) => `${row} ${piece}`), ['implement wp-br wp-br-in wp-down', 'review_round wp-br wp-br-out wp-up']);
  assert.deepEqual(pieces(page, 'recheck').map(([row, piece]) => `${row} ${piece}`), ['review_round wp-br wp-br-in wp-down', 'simplify wp-br wp-br-out wp-up']);
  assert.deepEqual(pieces(page, 'commit_again'), [['commit', 'wp-br wp-br-self', '0']]);
  // The forward simplify_failed only in the details.
  assert.deepEqual(pieces(page, 'simplify_failed'), []);
  // Overlapping spans on lanes apart: review_fix and review_retry [0,1] apart, recheck [1,2] outside both; the loop on the first lane.
  const lane = (id: string) => pieces(page, id)[0]![2];
  assert.deepEqual(['review_fix', 'review_retry', 'recheck', 'commit_again'].map(lane), ['0', '1', '2', '0']);
  // The condition of the inserted step and of a changed one: their condition or In sequence.
  assert.equal(rowOf(page, 'simplify').querySelector('.wp-when')!.textContent, 'when it finds something worth it');
  const changed = appSelection();
  changed.nodes[2] = stepNode('fix', 'job', { when: 'review_enabled = true', template_when: 'fix_due = true', action_handler: 'fix' });
  const other = await openWorkflow(changed);
  stepButton(other, 'fix').click();
  assert.equal(inspector(other).querySelector('.wf-when')!.textContent, 'Runs when review_enabled = true.');
  // Strings of the answer stay text; the disabled step is marked.
  assert.equal(rowOf(page, 'simplify').querySelectorAll('b').length, 0);
  assert.deepEqual([rowOf(page, 'simplify').classList.contains('wp-off'), rowOf(page, 'simplify').querySelector('.wp-offtag')!.textContent], [true, 'off in this workspace']);
});

test('workflow client (SF-416): a card says when it runs by the rows\' rules: a changed condition, an inserted step\'s condition, nothing where it runs with its group', async () => {
  const selection = await classic();
  const changed = {
    ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' && node.id === 'codex_gate' ? { ...node, when: 'gate_forced = true' }
      : node.type === 'step' && node.id === 'e2e' ? { ...node, origin: 'inserted' as const, template_when: null } : node)),
  };
  const page = await openWorkflow(changed);
  const when = (row: string) => rowOf(page, row).querySelectorAll('.wp-card').map((card) => [card.querySelector('.wp-cardname')!.textContent, card.querySelector('.wp-when')?.textContent ?? null]);
  // Codex gate's condition changed from the template's; Claude review's kept: the classic timing (none).
  assert.deepEqual(when('review_round'), [['Claude review', null], ['Codex gate', 'when gate_forced = true']]);
  // An inserted step's own condition, with Tests unchanged.
  assert.deepEqual(when('mr_prep'), [['Tests', null], ['E2e', 'when e2e_configured = true']]);
  // Its children no longer the classic ones: the group says what it holds, under its ID; Reviews, unchanged children, keeps its words.
  assert.deepEqual([rowOf(page, 'mr_prep').querySelector('.wp-name')!.textContent, rowOf(page, 'mr_prep').querySelector('.wp-does')!.textContent],
    ['Mr prep', 'These run at once: Tests and E2e. Both must pass.']);
  assert.equal(rowOf(page, 'review_round').querySelector('.wp-does')!.textContent, 'Two vendors review the same change at once. Both must pass.');
  // An inserted card in the fixture with a condition of its own, and its details say it too.
  const app = appSelection();
  app.nodes[6] = stepNode('lint', 'checks', { executor: 'command', executor_kind: 'command', executor_handler: 'command', command: 'lint', lock: null, ports: [], origin: 'inserted', when: 'lint_due = true', template_when: null });
  const other = await openWorkflow(app);
  const lint = root(other).querySelectorAll('.wp-branchpart').find((node) => node.querySelector('.wp-cardname')!.textContent === 'Lint')!;
  assert.equal(lint.querySelector('.wp-when')!.textContent, 'when lint_due = true');
  stepButton(other, 'lint').click();
  assert.equal(inspector(other).querySelector('.wf-when')!.textContent, 'Runs when lint_due = true.');
});

test('workflow client (SF-416): a sequential branch inside a parallel group is one card with its steps numbered in their order, a parallel one at once; its route anchors stay the group\'s row', async () => {
  const page = await openWorkflow();
  const branch = rowOf(page, 'review_round').querySelectorAll('.wp-branch').find((node) => node.dataset.wfbranch === 'checks')!;
  assert.deepEqual([branch.querySelector('.wp-cardname')!.textContent, branch.querySelector('.wp-when')!.textContent], ['Checks', 'one after the other']);
  const list = branch.querySelector('.wp-branchparts')!;
  assert.deepEqual([list.tagName, list.querySelectorAll('.wp-branchpart').map((node) => node.querySelector('.wp-cardname')!.textContent)], ['OL', ['Lint', 'Tests']]);
  // Two children: Both must pass; a route into the branch's step enters the group's row.
  assert.equal(rowOf(page, 'review_round').querySelector('.wp-does')!.textContent, 'These run at once: Claude review and Checks. Both must pass.');
  assert.deepEqual(labels(page).find(([routes]) => routes === 'recheck'), ['recheck', '↺ Findings go back to Lint, up to 2 rounds']);
  assert.deepEqual(pieces(page, 'recheck').map(([row, piece]) => `${row} ${piece}`), ['review_round wp-br wp-br-in wp-down', 'simplify wp-br wp-br-out wp-up']);
  // The details of a branch step: in order within its branch; of a direct card: at once.
  stepButton(page, 'tests').click();
  assert.equal(inspector(page).querySelector('.wf-when')!.textContent, 'Runs in order within its branch, beside the group\'s other branches.');
  stepButton(page, 'claude_review').click();
  assert.equal(inspector(page).querySelector('.wf-when')!.textContent, 'Runs at once with the other steps of its group.');
  // A parallel branch: its steps at once, in an unnumbered list; a group's own name humanized.
  const nested = appSelection();
  nested.nodes[5] = groupNode('checks', 'parallel', 'review_round');
  const other = await openWorkflow(nested);
  const at = root(other).querySelectorAll('.wp-branch')[0]!;
  assert.deepEqual([at.querySelector('.wp-when')!.textContent, at.querySelector('.wp-branchparts')!.tagName], ['at once', 'UL']);
  assert.equal(rowOf(other, 'review_round').querySelectorAll('.wp-branch').length, 1);
});

test('workflow client (SF-416): a return between two steps of one parallel row names the step it goes to, beside the step it leaves, with no bracket; a forward one there only in the details; a card\'s own loop repeats that card', async () => {
  const app = appSelection();
  app.transitions.push(
    edge('lint_ok', 'lint', 'pass', 'tests', null, 'forward'),
    edge('tests_back', 'tests', 'fail', 'lint', 2, 'backward'),
    edge('tests_back_too', 'tests', 'needs_human', 'lint', null, 'backward'),
    edge('lint_again', 'lint', 'fail', 'lint', null, 'self'),
    // From the group to one of its own steps: in the group's row, beside its cards.
    edge('round_retest', 'review_round', 'findings', 'tests', 1, 'backward'),
  );
  const page = await openWorkflow(app);
  const entry = (name: string) => root(page).querySelectorAll('.wp-branchpart').find((node) => node.querySelector('.wp-cardname')!.textContent === name)!;
  const inner = (name: string) => entry(name).querySelectorAll('.wp-inner').map((node) => [node.dataset.wfroute, node.textContent]);
  assert.deepEqual(inner('Lint'), []);
  assert.deepEqual(inner('Tests'), [['tests_back', '↺ A failure goes back to Lint, up to 2 rounds'], ['tests_back_too', '↺ Back to Lint, no round limit']]);
  assert.deepEqual(own(rowOf(page, 'review_round'), 'wp-inner').map((node) => [node.dataset.wfroute, node.textContent]), [['round_retest', '↺ Findings go back to Tests, up to 1 round']]);
  // No bracket for them; none of them a loop of the row.
  for (const id of ['lint_ok', 'tests_back', 'tests_back_too', 'round_retest']) {
    assert.deepEqual(pieces(page, id), [], id);
  }
  assert.equal(labels(page).some(([routes]) => routes === 'lint_ok'), false);
  // A card's own loop: on the row's gutter, repeating the card, not the group.
  assert.deepEqual([pieces(page, 'lint_again').map(([row, piece]) => `${row} ${piece}`), labels(page).find(([routes]) => routes === 'lint_again')],
    [['review_round wp-br wp-br-self'], ['lint_again', '↺ Repeat Lint, no round limit']]);
  // The details: by itself, in the rail's words, a forward route inside the row naming the step it goes to.
  stepButton(page, 'tests').click();
  assert.deepEqual(inspector(page).querySelectorAll('.wf-routes li').map((node) => node.textContent), [
    'Findings go back to Fix, up to 3 rounds without progress.', 'On pass: goes on to Tests.', 'A failure goes back to Lint, up to 2 rounds.', 'Back to Lint, no round limit.', 'Findings go back to Tests, up to 1 round.',
  ]);
  stepButton(page, 'lint').click();
  assert.deepEqual(inspector(page).querySelectorAll('.wf-routes li').map((node) => node.textContent), [
    'Findings go back to Fix, up to 3 rounds without progress.', 'Findings go back to Lint, up to 2 rounds.', 'On pass: goes on to Tests.', 'A failure goes back to Lint, up to 2 rounds.', 'Back to Lint, no round limit.',
    'Repeat Lint, no round limit.', 'Findings go back to Tests, up to 1 round.',
  ]);
});

test('workflow client: a stop line for each job row that can stop for you: its copy or "Can stop for you.", the answers of the row, its cards, its branches and its Fix in their order, each once; a command edge draws no bracket', async () => {
  const app = appSelection();
  // An inserted step the user answers at, after Commit.
  app.nodes.push(stepNode('ask', 'job', { origin: 'inserted', overlay_paths: ['insert_after[].step'], executor: 'human', executor_kind: 'human', executor_handler: 'human' }));
  app.transitions.push(
    answerEdge('ask_say', 'ask', 'implement', 'backward', 'say', 'escalated'),
    // From a step inside the branch of Reviews and from the branch itself.
    answerEdge('lint_retry', 'lint', 'lint', 'self', 'retry', 'tests_unavailable'),
    answerEdge('checks_accept', 'checks', 'commit', 'forward', 'accept', 'tests_failed'),
    // Two at Fix: Implement's row says them once.
    answerEdge('fix_say', 'fix', 'fix', 'self', 'say', 'escalated'),
    answerEdge('fix_say_too', 'fix', 'implement', 'backward', 'say', null),
    // Skip and sf simplify on the simplification's offer, in the answers' order whatever the edges'.
    answerEdge('simplify_say', 'simplify', 'fix', 'backward', 'say', 'simplify_offered'),
    answerEdge('simplify_skip', 'simplify', 'commit', 'forward', 'accept', 'simplify_offered'),
    answerEdge('simplify_apply', 'simplify', 'fix', 'backward', 'simplify', 'simplify_offered'),
    answerEdge('simplify_accept', 'simplify', 'commit', 'forward', 'accept', null),
    // A command edge without a known answer: no line of its own.
    edge('commit_fix', 'commit', 'needs_human', 'fix', null, 'backward', { command: true, when: '(command_fix = true)' }),
  );
  const page = await openWorkflow(app);
  const stopLine = (id: string) => own(rowOf(page, id), 'wp-stops')[0]?.textContent ?? null;
  assert.deepEqual(['implement', 'review_round', 'simplify', 'commit', 'ask'].map(stopLine), [
    'Stops for you only when the Implementer asks you something. You answer.', 'Stops for you only when the reviews cannot settle. You accept or run it again.',
    'Stops for you with its suggestions. You apply them, skip them, accept or answer.', null, 'Can stop for you. You answer.',
  ]);
  // The copy belongs to the template's step: inserted under the same ID, the step says only what its edges carry.
  const renamed = appSelection();
  renamed.nodes[1] = stepNode('implement', 'job', { origin: 'inserted', action_handler: 'implement' });
  assert.equal(own(rowOf(await openWorkflow(renamed), 'implement'), 'wp-stops').length, 0);
  // No bracket and no words on the rail for any command edge.
  for (const id of ['ask_say', 'lint_retry', 'checks_accept', 'fix_say', 'fix_say_too', 'simplify_say', 'simplify_skip', 'simplify_apply', 'simplify_accept', 'commit_fix']) {
    assert.deepEqual([pieces(page, id), labels(page).filter(([routes]) => routes.split(' ').includes(id))], [[], []], id);
  }
  // Its details: no reason for a stop it does not name; Send to Implement for the Implementer; Accept at Simplify by its two labels.
  stepButton(page, 'ask').click();
  assert.deepEqual([partOf(page, 'When it stops for you')?.querySelectorAll('li').map((node) => node.textContent), settingRows(page, 'Your answers')], [['Question for you'], { Send: 'your message goes to the Implementer.' }]);
  stepButton(page, 'simplify').click();
  assert.deepEqual(settingRows(page, 'Your answers'), {
    Send: 'your message goes to the Implementer.', Skip: 'goes on to Commit.', 'sf simplify': 'goes back to Fix.', 'Accept and prepare MR': 'goes on to Commit.',
  });
  stepButton(page, 'lint').click();
  assert.deepEqual(settingRows(page, 'Your answers'), { Retry: 'runs Lint again.', 'Accept and prepare MR': 'goes on to Commit.' });
  // An Accept onto its own node goes on as it is; a Say onto a step that is not the Implementer's runs it again.
  const self = appSelection();
  self.transitions.push(answerEdge('commit_accept', 'commit', 'commit', 'self', 'accept', 'tests_failed'), answerEdge('commit_say', 'commit', 'commit', 'self', 'say', 'escalated'));
  const other = await openWorkflow(self);
  stepButton(other, 'commit').click();
  assert.deepEqual(settingRows(other, 'Your answers'), { 'Accept and prepare MR': 'the change goes on as it is.', Send: 'runs Commit again.' });
  assert.equal(own(rowOf(other, 'commit'), 'wp-stops')[0]!.textContent, 'Can stop for you. You accept or answer.');
});

test('workflow client: Fix folds under Implement only when the two pair up without doubt and Fix comes right after Implement; selecting Fix opens its own details, and the actors\' highlight treats it as the Implementer\'s', async () => {
  const page = await openWorkflow(await classic());
  // Selected and pressed from its sub-step; its own timing in its details.
  stepButton(page, 'fix').click();
  assert.deepEqual([detailsTitle(page), stepButton(page, 'fix').getAttribute('aria-pressed'), stepButton(page, 'implement').getAttribute('aria-pressed')], ['Fix', 'true', 'false']);
  assert.deepEqual([inspector(page).querySelector('.wf-purpose')!.textContent, inspector(page).querySelector('.wf-when')!.textContent], [
    'Implementer When a review or a check finds something, the Implementer fixes it in a new round. Then the reviews run again.', 'Runs when a review or a check found something.',
  ]);
  // The highlight: the Implementer keeps Implement and Fix, Claude dims Fix with Implement.
  const chip = (name: string) => root(page).querySelectorAll('.wf-who .wp-chip').find((node) => node.textContent === name)!;
  const sub = () => rowOf(page, 'implement').querySelector('.wp-sub')!;
  chip('Implementer').click();
  assert.deepEqual([rowOf(page, 'implement').classList.contains('wp-dim'), sub().classList.contains('wp-dim'), rowOf(page, 'review_round').classList.contains('wp-dim')], [false, false, true]);
  chip('Claude').click();
  assert.deepEqual([rowOf(page, 'implement').classList.contains('wp-dim'), sub().classList.contains('wp-dim')], [true, true]);
  chip('Claude').click();

  const selection = await classic();
  const at = selection.nodes.findIndex((node) => node.id === 'fix');
  const fixNode = selection.nodes[at]!;
  assert.ok(fixNode.type === 'step');
  const rowIds = async (nodes: typeof selection.nodes) => rowsOf(await openWorkflow({ ...selection, nodes }), 'The job').map((row) => row.dataset.wfrow).slice(0, 3);
  // A step inserted after Implement: Fix keeps a row of its own, and the returns enter it.
  const inserted = { ...fixNode, id: 'note', action: 'note', action_handler: 'note', origin: 'inserted' as const, when: null, template_when: null, session: null };
  const separate = await openWorkflow({ ...selection, nodes: [...selection.nodes.slice(0, at), inserted, ...selection.nodes.slice(at)] });
  assert.deepEqual(rowsOf(separate, 'The job').map((row) => row.dataset.wfrow).slice(0, 4), ['implement', 'note', 'fix', 'review_round']);
  assert.deepEqual([rowOf(separate, 'implement').querySelectorAll('.wp-sub'), rowOf(separate, 'fix').querySelector('.wp-tag')!.textContent], [[], 'Implementer']);
  assert.deepEqual(pieces(separate, 'review_fix'), [['fix', 'wp-br wp-br-in wp-down', '0'], ['review_round', 'wp-br wp-br-out wp-up', '0']]);
  assert.equal(own(rowOf(separate, 'fix'), 'wp-stops')[0]!.textContent, 'Can stop for you. You answer.');
  // Another executor, a second Fix, or Fix inside a parallel group: no fold either.
  assert.deepEqual(await rowIds(selection.nodes.map((node) => (node.id === 'fix' ? { ...fixNode, executor: 'codex' } : node))), ['implement', 'fix', 'review_round']);
  assert.deepEqual(await rowIds([...selection.nodes, { ...fixNode, id: 'fix_more', parent: 'job' }]), ['implement', 'fix', 'review_round']);
  assert.deepEqual(await rowIds(selection.nodes.map((node) => (node.id === 'fix' ? { ...fixNode, action_handler: 'implement' } : node))), ['implement', 'fix', 'review_round']);
  // Two pairs, each on its own executor and each Fix right after its Implement: both fold; a third
  // Implement on one of those executors leaves that executor's pair apart, the other still folds.
  const implementNode = selection.nodes.find((node) => node.id === 'implement')!;
  const second = [{ ...implementNode, id: 'implement_b', executor: 'codex' }, { ...fixNode, id: 'fix_b', executor: 'codex' }];
  const twoPairs = await openWorkflow({ ...selection, nodes: [...selection.nodes.slice(0, at + 1), ...second, ...selection.nodes.slice(at + 1)] });
  assert.deepEqual(rowsOf(twoPairs, 'The job').map((row) => row.dataset.wfrow).slice(0, 3), ['implement', 'implement_b', 'review_round']);
  assert.deepEqual(['implement', 'implement_b'].map((row) => rowOf(twoPairs, row).querySelectorAll('.wp-sub [data-wfstep]').map((node) => node.dataset.wfstep)), [['fix'], ['fix_b']]);
  const third = { ...implementNode, id: 'implement_c', executor: 'codex' };
  assert.deepEqual(await rowIds([...selection.nodes.slice(0, at + 1), ...second, third, ...selection.nodes.slice(at + 1)]), ['implement', 'implement_b', 'fix_b']);
});

test('workflow client: a Fix folded out of a sequential group still anchors that group on Implement\'s row, so routes into the group enter Implement', async () => {
  const selection = await classic();
  const at = selection.nodes.findIndex((node) => node.id === 'fix');
  const fixNode = selection.nodes[at]!;
  assert.ok(fixNode.type === 'step');
  const group = groupNode('fixing', 'sequential', fixNode.parent) as unknown as typeof fixNode;
  const into = selection.transitions.map((item) => (item.id === 'review_fix' ? { ...item, to: 'fixing' } : item));
  // Fix alone in the group: the group has no row of its own, its route still enters Implement.
  const alone = await openWorkflow({ ...selection, transitions: into, nodes: [...selection.nodes.slice(0, at), group, { ...fixNode, parent: 'fixing' }, ...selection.nodes.slice(at + 1)] });
  assert.deepEqual(rowsOf(alone, 'The job').map((row) => row.dataset.wfrow).slice(0, 2), ['implement', 'review_round']);
  assert.deepEqual(pieces(alone, 'review_fix'), [['implement', 'wp-br wp-br-in wp-down', '0'], ['review_round', 'wp-br wp-br-out wp-up', '0']]);
  // Fix and a step after it: the group enters at Implement, not at the step's row.
  const note = { ...fixNode, id: 'note', action: 'note', action_handler: 'note', origin: 'inserted' as const, when: null, template_when: null, session: null, parent: 'fixing' };
  const more = await openWorkflow({ ...selection, transitions: into, nodes: [...selection.nodes.slice(0, at), group, { ...fixNode, parent: 'fixing' }, note, ...selection.nodes.slice(at + 1)] });
  assert.deepEqual(rowsOf(more, 'The job').map((row) => row.dataset.wfrow).slice(0, 3), ['implement', 'note', 'review_round']);
  assert.deepEqual(pieces(more, 'review_fix'), [['implement', 'wp-br wp-br-in wp-down', '0'], ['note', 'wp-br wp-br-through', '0'], ['review_round', 'wp-br wp-br-out wp-up', '0']]);
});

test('workflow client (SF-416): every card and nested step carries its own actor tag', async () => {
  const page = await openWorkflow(await classic());
  const tags = (row: string) => rowOf(page, row).querySelectorAll('.wp-cardhead').map((head) => [head.querySelector('.wp-cardname')!.textContent, head.querySelector('.wp-tag')?.className ?? null, head.querySelector('.wp-tag')?.textContent ?? null]);
  assert.deepEqual(tags('review_round'), [['Claude review', 'wp-tag wp-a-claude', 'Claude'], ['Codex gate', 'wp-tag wp-a-codex', 'Codex']]);
  assert.deepEqual(tags('mr_prep'), [['Tests', 'wp-tag wp-a-factory', 'Factory'], ['End-to-end', 'wp-tag wp-a-factory', 'Factory']]);
  assert.equal(own(rowOf(page, 'mr_text'), 'wp-title')[0]!.querySelector('.wp-tag')!.className, 'wp-tag wp-a-claude');
  // In a branch: each step its own tag; the branch's head none of its own.
  const app = await openWorkflow();
  const branch = rowOf(app, 'review_round').querySelectorAll('.wp-branch')[0]!;
  assert.deepEqual(branch.querySelectorAll('.wp-branchpart .wp-tag').map((tag) => tag.textContent), ['Factory', 'Factory']);
  assert.equal(branch.querySelector('.wp-cardhead')!.querySelector('.wp-tag'), null);
});

test('workflow client (SF-416): two loops on one row with different caps draw on lanes apart with their own words; a loop and a bracket ending at its row too', async () => {
  const app = appSelection();
  app.transitions.push(edge('commit_retry', 'commit', 'needs_human', 'commit', 5, 'self'), edge('commit_back', 'commit', 'pass', 'simplify', 2, 'backward'));
  const page = await openWorkflow(app);
  assert.deepEqual(labels(page).slice(-3), [['commit_again', '↺ Repeat Commit, up to 3 rounds'], ['commit_retry', '↺ Repeat Commit, up to 5 rounds'], ['commit_back', '↺ Back to Simplify, up to 2 rounds']]);
  assert.deepEqual([pieces(page, 'commit_again'), pieces(page, 'commit_retry')], [[['commit', 'wp-br wp-br-self', '0']], [['commit', 'wp-br wp-br-self', '1']]]);
  // commit_back leaves Commit: on a lane neither loop holds, nor recheck, which enters Simplify's row on lane 2.
  assert.deepEqual([pieces(page, 'commit_back').find(([row]) => row === 'commit')![2], pieces(page, 'recheck')[0]![2]], ['3', '2']);
  // The same loop with the same cap twice shares one, "each".
  const twice = appSelection();
  twice.transitions.push(edge('commit_again_too', 'commit', 'needs_human', 'commit', 3, 'self'));
  const other = await openWorkflow(twice);
  assert.deepEqual(labels(other).at(-1), ['commit_again commit_again_too', '↺ Repeat Commit, up to 3 rounds each']);
});

test('workflow client (SF-416): "Who does what" highlights an actor\'s rows and cards; the arrows, Home and End move the selection; Close and Escape put the focus back on the step\'s name', async () => {
  const page = await openWorkflow();
  const chip = (name: string) => root(page).querySelectorAll('.wf-who .wp-chip').find((node) => node.textContent === name)!;
  assert.deepEqual(root(page).querySelectorAll('.wf-who .wp-chip').map((node) => node.textContent), ['Claude', 'Implementer', 'Factory']);
  chip('Implementer').click();
  // The rows, sub-steps and cards dimmed (a row's own parts beside its sub-steps left out).
  const dim = (): string[] => root(page).querySelectorAll('[data-actors]').filter((node) => node.classList.contains('wp-dim'))
    .flatMap((node) => node.dataset.wfrow ?? node.querySelector('.wp-cardname')?.textContent ?? []);
  assert.deepEqual(dim(), ['review_round', 'Claude review', 'Checks', 'Lint', 'Tests', 'simplify', 'commit']);
  assert.equal(chip('Implementer').getAttribute('aria-pressed'), 'true');
  chip('Factory').click();
  assert.deepEqual(dim(), ['implement', 'fix', 'Claude review', 'simplify']);
  chip('Factory').click();
  assert.deepEqual(dim(), []);

  // The names are buttons in the rail's order, cards included; the arrows move between them.
  assert.deepEqual(railKeys(page), ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']);
  assert.equal(stepButton(page, 'implement').getAttribute('type'), 'button');
  stepButton(page, 'implement').focus();
  page.key('ArrowDown');
  assert.deepEqual([page.document.activeElement?.dataset.wfstep, detailsTitle(page), stepButton(page, 'fix').getAttribute('aria-pressed')], ['fix', 'Fix', 'true']);
  page.key('End');
  assert.deepEqual([page.document.activeElement?.dataset.wfstep, detailsTitle(page)], ['commit', 'Commit']);
  page.key('ArrowUp');
  page.key('ArrowUp');
  assert.deepEqual([page.document.activeElement?.dataset.wfstep, detailsTitle(page)], ['tests', 'Tests']);
  page.key('Home');
  assert.equal(detailsTitle(page), 'Implement');
  // Close: back to "Choose a step", the focus on the step's name.
  control(page, 'close')!.click();
  assert.deepEqual([inspector(page).getAttribute('aria-label'), detailsTitle(page), page.document.activeElement?.dataset.wfstep], ['Choose a step', 'Choose a step', 'implement']);
  // Escape closes the details first, then leaves the page.
  stepButton(page, 'lint').click();
  stepButton(page, 'lint').focus();
  page.key('Escape');
  assert.deepEqual([root(page).hidden, detailsTitle(page), page.document.activeElement?.dataset.wfstep], [false, 'Choose a step', 'lint']);
  // A "Choose a step" link selects its step and focuses its name.
  const web = await openWorkflow(webSelection());
  inspector(web).querySelectorAll('.wf-act').find((node) => node.textContent === 'Ship')!.click();
  assert.deepEqual([detailsTitle(web), web.document.activeElement?.dataset.wfstep], ['Ship', 'ship']);
});

test('workflow client (SF-416): a step\'s details in order: what it does with its actor, when, its settings with values and sources, by itself, when it stops for you, your answers, what the overlay may change, its origin; the ID only with Show step IDs', async () => {
  const page = await openWorkflow(await classic());
  stepButton(page, 'tests').click();
  assert.equal(inspector(page).getAttribute('aria-label'), 'Step details');
  const partNames = () => (inspector(page).children as FakeElement[]).map((node) => node.className === 'wf-part' ? node.querySelector('h4')!.textContent : node.className);
  assert.deepEqual(partNames(), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'By itself', 'When it stops for you', 'Your answers', 'What the workspace overlay may change', 'wf-origin']);
  assert.deepEqual([inspector(page).querySelector('.wf-purpose')!.textContent, inspector(page).querySelector('.wf-when')!.textContent], ['Factory The workspace\'s test command.', 'Runs at once with the other steps of its group.']);
  assert.deepEqual(settingRows(page), {
    'Time limit': '30 min (SF_TEST_TIMEOUT_MS, default)', 'Test lane': 'on (SF_TEST_LANE, default)', 'Tests on the merged change': 'no (test_merged, default)',
    'Quality floor': 'the tests must pass', Command: 'tests', Lock: 'none', Ports: 'none',
  });
  // By itself: the forward one into delivery, the group around it, and its own return in the rail's words; no command edge.
  const lines = (title: string) => partOf(page, title)?.querySelectorAll('li').map((node) => node.textContent) ?? [];
  assert.deepEqual(lines('By itself'), ['On failure: goes on to Tests and end-to-end.', 'A failure goes back to Fix, up to 2 rounds each.']);
  // Its group's stops, each reason once, and the answers there: Accept's two self edges in one wording, Retry running the checks again, Send to the Implementer.
  assert.deepEqual(lines('When it stops for you'), ['Tests keep failing', 'E2E specs keep failing', 'Tests could not run', 'E2E specs could not run']);
  assert.deepEqual(settingRows(page, 'Your answers'), {
    'Accept and prepare MR': 'the change goes on as it is.', Retry: 'runs Tests and end-to-end again.', Send: 'your message goes to the Implementer.',
  });
  assert.doesNotMatch(inspector(page).textContent, /command_|tests_unavailable|no round limit/);
  assert.equal(inspector(page).querySelectorAll('.wf-paths li')[2]!.textContent, 'steps.tests.model (null only)');
  assert.equal(inspector(page).querySelector('.wf-origin')!.textContent, 'Template step');
  assert.equal(inspector(page).querySelector('.wf-stepid'), null);
  // The Group and raw Transitions rows are gone.
  assert.doesNotMatch(inspector(page).textContent, /Group|Transitions|review_round/);

  // Implement: the model from SF_MODEL, set in the environment; its routes in and out.
  stepButton(page, 'implement').click();
  assert.deepEqual([settingRows(page).Model, settingRows(page)['Turn limit'], settingRows(page).Session], ['Opus 5.5 · set for the whole factory (SF_MODEL)', '150 · the factory\'s own (SF_MAX_TURNS is not set)', 'a fresh session']);
  assert.deepEqual([lines('By itself'), lines('When it stops for you'), settingRows(page, 'Your answers')], [[], ['Question for you'], { Send: 'your message goes to the Implementer.' }]);
  stepButton(page, 'fix').click();
  assert.deepEqual(lines('By itself'), ['Findings go back to Fix, up to 8 rounds without progress.', 'A failure goes back to Fix, up to 2 rounds each.', 'Findings go back to Fix, up to 1 round.']);
  assert.deepEqual([lines('When it stops for you'), settingRows(page, 'Your answers')], [['Question for you'], { Send: 'your message goes to the Implementer.' }]);
  assert.equal(settingRows(page).Session, 'resumes Implement\'s session');
  // A card of Reviews: its group's stops and answers, each once.
  stepButton(page, 'claude_review').click();
  assert.deepEqual(partNames(), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'By itself', 'When it stops for you', 'Your answers', 'What the workspace overlay may change', 'wf-origin']);
  assert.deepEqual(lines('By itself'), ['Findings go back to Fix, up to 8 rounds without progress.']);
  assert.deepEqual(lines('When it stops for you'), [
    'Codex round limit reached', 'Codex token budget used up', 'Codex gate gave no verdict', 'Fixes keep making findings', 'A reviewer disputes a contest', 'Fix round limit reached',
  ]);
  assert.deepEqual(settingRows(page, 'Your answers'), { 'Accept and prepare MR': 'goes on to Tests and end-to-end.', Send: 'your message goes to the Implementer.' });
  // Simplify: Skip at its offer, sf simplify back to Fix; its forward failure route by itself.
  stepButton(page, 'simplify').click();
  assert.deepEqual([lines('By itself'), lines('When it stops for you')], [['On failure: goes on to Tests and end-to-end.'], ['Simplification offered']]);
  assert.deepEqual(settingRows(page, 'Your answers'), { Skip: 'goes on to Tests and end-to-end.', 'sf simplify': 'goes back to Fix.', Send: 'your message goes to the Implementer.' });
  // Commit: a rebase conflict its resolution turn left, answered by Send through the stock Say routes; no route by itself.
  stepButton(page, 'commit').click();
  assert.deepEqual(partNames(), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'When it stops for you', 'Your answers', 'What the workspace overlay may change', 'wf-origin']);
  assert.deepEqual([lines('When it stops for you'), settingRows(page, 'Your answers')], [['Rebase conflict'], { Send: 'your message goes to the Implementer.' }]);
  // A step without routes or stops: none of the three parts.
  stepButton(page, 'handover').click();
  assert.deepEqual(partNames(), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'What the workspace overlay may change', 'wf-origin']);
  // Evidence check: its stop line's answers are the rail's copy only.
  stepButton(page, 'evidence').click();
  assert.deepEqual([partOf(page, 'When it stops for you'), partOf(page, 'Your answers')], [undefined, undefined]);
  // The plan check: its policy, the check-needed and story point rules and the revision, then its overlay paths.
  stepButton(page, 'plan:task_check').click();
  const check = settingRows(page);
  assert.equal(check['Who checks']!.startsWith('Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto'), true);
  assert.match(check['Check needed']!, /^always for a plan whose front matter says required, never for one that says skip; otherwise not needed for a small plan: /);
  assert.match(check['Story points']!, /^When a plan lacks points and has no Jira estimate usable on the scale \(1, 2, 3, 5, 8, 13\), Plan check can propose points or advise a split\. Off-scale Jira estimates round up, with split advice above 13\. Approved numeric proposals are saved\.$/);
  assert.equal(check['Plan revision'], 'A Task enters plan revision only when queued: 2 (plan_revision.rounds, workspaces.json); majors alone start the job at the cap: no (plan_revision.force_majors, default)');
  assert.deepEqual([check['Claude turn limit'], check.SF_TASK_CHECK_MAX_TURNS], ['30 · the factory\'s own (SF_TASK_CHECK_MAX_TURNS is not set)', undefined]);
  assert.deepEqual(inspector(page).querySelectorAll('.wf-paths li').map((node) => node.textContent).slice(0, 2), ['planning.task_check.enabled', 'planning.task_check.executor']);
  assert.match(inspector(page).textContent, /A workspace overlay may change "a step's fields, an optional step on or off, a step added after a named one\."/);
  // The planner's stage: its skills first, the one field the overlay may change; the planning dir only as set or not.
  stepButton(page, 'plan:planner_session').click();
  assert.deepEqual(Object.keys(settingRows(page)), ['Skills', 'auto_planner', 'SF_PLANNING_DIR']);
  assert.deepEqual([settingRows(page).SF_PLANNING_DIR, settingRows(page).auto_planner], ['not set (SF_PLANNING_DIR, default)', 'no (auto_planner, default)']);
  assert.deepEqual(inspector(page).querySelectorAll('.wf-paths li').map((node) => node.textContent), ['planning.planner_session.skills']);
  // The queue: nothing the overlay may change.
  stepButton(page, 'plan:queue').click();
  assert.match(inspector(page).textContent, /Nothing: the planning is the template's\./);
  // The plan revision without the policy: off in this workspace.
  const web = await openWorkflow(await classic('web'));
  stepButton(web, 'plan:plan_revision').click();
  assert.match(settingRows(web)['Revision in this workspace']!, /^off /);
  assert.match(settingRows(web).Rounds!, /^not set /);
  assert.match(settingRows(web)['Start anyway with majors left at the cap']!, /^off /);
  assert.match(inspector(web).querySelector('.wf-routes')!.textContent, /off in this workspace/);

  // Show step IDs: the IDs on the rail and the step's ID in its details.
  const app = await openWorkflow();
  stepButton(app, 'lint').click();
  // With the IDs hidden, the inserted step's entry is described without its ID, and no part of the details names it.
  assert.deepEqual([inspector(app).querySelector('.wf-origin')!.textContent, inspector(app).querySelector('.wf-paths')!.textContent], ['Inserted step', 'insert_after[].step (the entry whose step.id is this step\'s ID)']);
  assert.doesNotMatch(inspector(app).textContent, /\blint\b/);
  const ids = control(app, 'ids')!;
  ids.checked = true;
  ids.dispatch('change');
  assert.equal(inspector(app).querySelector('.wf-stepid')!.textContent, 'Step ID lint');
  assert.equal(inspector(app).querySelector('.wf-paths')!.textContent, 'insert_after[].step (the entry whose step.id is lint)');
  assert.deepEqual(root(app).querySelectorAll('.wp-railcard .wp-id').filter((node) => !node.hidden).map((node) => node.textContent), ['implement', 'fix', 'review_round', 'claude_review', 'checks', 'lint', 'tests', 'simplify', 'commit']);
  ids.checked = false;
  ids.dispatch('change');
  assert.deepEqual([inspector(app).querySelector('.wf-stepid'), root(app).querySelectorAll('.wp-id').filter((node) => !node.hidden).length], [null, 0]);
  assert.equal(inspector(app).querySelector('.wf-paths')!.textContent, 'insert_after[].step (the entry whose step.id is this step\'s ID)');
});

test('workflow client (SF-416): without edit access YAML is the whole workflow in the place of the rail, unfolded and without a read of the file: its keys marked, the lines of the step chosen in Steps highlighted and scrolled into view, its details beside them; for a workspace and for all', async () => {
  const page = await openWorkflow();
  assert.equal(root(page).querySelector('.wf-def'), null);
  await pickView(page, 'yaml');
  // Nothing chosen: "Choose a step" beside it.
  assert.deepEqual([viewShown(page), lede(page), detailsTitle(page), marked(page)], ['yaml', 'The workflow in force in app, as text.', 'Choose a step', []]);
  assert.equal(page.document.activeElement, control(page, 'yaml'));
  const main = root(page).querySelector('.wf-main')!;
  assert.deepEqual((main.children as FakeElement[]).map((node) => node.className), ['wf-def', 'wf-inspector']);
  assert.equal(main.querySelector('.wf-def')!.getAttribute('aria-label'), 'The whole workflow in force');
  assert.deepEqual([root(page).querySelector('.wf-who'), root(page).querySelector('.wp-railcard'), root(page).querySelector('textarea'), root(page).querySelector('details')], [null, null, null, null]);
  await pickView(page, 'steps');
  assert.deepEqual([viewShown(page), root(page).querySelector('.wf-def'), page.document.activeElement === control(page, 'steps')], ['steps', null, true]);
  stepButton(page, 'tests').click();
  await pickView(page, 'yaml');
  assert.deepEqual([detailsTitle(page), control(page, 'close'), marked(page)], ['Tests', undefined, ['  - id: tests', '    executor: claude', '    action: tests']]);
  const line = root(page).querySelectorAll('.wf-yaml li').find((node) => node.querySelector('code')!.textContent === '  - id: tests')!;
  assert.deepEqual([line.classList.contains('hl'), line.querySelector('.wf-yk')!.textContent, line.querySelector('.ln')!.textContent], [true, 'id', '16']);
  assert.ok(line.scrolledIntoView > 0);
  // The step stays chosen on the way back.
  await pickView(page, 'steps');
  assert.deepEqual([detailsTitle(page), stepButton(page, 'tests').getAttribute('aria-pressed')], ['Tests', 'true']);
  // A planning stage has no lines of its own.
  const classicPage = await openWorkflow(await classic());
  stepButton(classicPage, 'plan:request').click();
  await pickView(classicPage, 'yaml');
  assert.deepEqual([detailsTitle(classicPage), marked(classicPage)], ['Request', []]);
  // What the shared settings give.
  const shared = await openPage('#workflow?ws=_shared&view=yaml');
  reads(shared)[0]!.respond(200, answer(await classic('_shared')));
  await shared.flush();
  assert.deepEqual([lede(shared), root(shared).querySelectorAll('.wf-yaml li').length > 10], ['What the shared settings give, as text.', true]);
  for (const each of [page, classicPage, shared]) {
    assert.deepEqual(each.requests.filter((request) => request.path.includes('workflow-overlay')), []);
  }
  // The factory's own attempts at a technical failure: the number in force, whether a file names it or not.
  for (const [overlay, number] of [[[], 1], [['limits: {technical_failure_retries: 0}'], 0], [['limits: {technical_failure_retries: 3}'], 3]] as const) {
    const selection = await classic('app', {}, [...overlay]);
    assert.equal(selection.limits.technical_failure_retries, number);
    const text = await openWorkflow(selection);
    await pickView(text, 'yaml');
    const lines = root(text).querySelectorAll('.wf-yaml li').map((node) => node.querySelector('code')!.textContent);
    assert.deepEqual(lines.filter((text) => text.includes('technical_failure_retries')), [`  technical_failure_retries: ${number}`]);
  }
});

test('workflow client (SF-416): the workspace: the default read without a query, an explicit choice remembered and read by name on the next page, a remembered one the server no longer knows removed and the default read silently', async () => {
  const stored = new Map<string, string>();
  const page = await openPage('#workflow', { localStorage: storageOf(stored) });
  assert.deepEqual(reads(page).map((request) => request.path), ['api/workflows']);
  reads(page)[0]!.respond(200, answer(appSelection()));
  await page.flush();
  assert.deepEqual([root(page).querySelector('select')!.value, stored.size], ['app', 0]);
  const pick = root(page).querySelector('select')!;
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  assert.deepEqual([reads(page).at(-1)!.path, stored.get('sf-workflow-workspace')], ['api/workflows?workspace=web', 'web']);

  // A new page reads the remembered workspace by name.
  const next = await openPage('#workflow', { localStorage: storageOf(stored) });
  assert.deepEqual(reads(next).map((request) => request.path), ['api/workflows?workspace=web']);
  // Gone from the registry: an empty 404 removes it, and the default is read at once without an error.
  reads(next)[0]!.respond(404, '');
  await next.flush();
  assert.deepEqual([reads(next).map((request) => request.path), stored.has('sf-workflow-workspace')], [['api/workflows?workspace=web', 'api/workflows'], false]);
  assert.match(body(next).textContent, /^Loading the workflow…$/);
  reads(next)[1]!.respond(200, answer(appSelection()));
  await next.flush();
  assert.deepEqual([root(next).querySelector('select')!.value, railKeys(next)[0]], ['app', 'implement']);
  // A 404 of the default read is an error with Retry.
  const empty = await openPage('#workflow', { localStorage: storageOf(new Map()) });
  reads(empty)[0]!.respond(404, '');
  await empty.flush();
  assert.match(body(empty).textContent, /api\/workflows: HTTP 404/);
});

test('workflow client: "Shared settings" is the list\'s first entry, never chosen by itself; it is remembered as a workspace is, and forgotten after a 404; no entry without a registered workspace', async () => {
  const stored = new Map<string, string>();
  const page = await openPage('#workflow', { localStorage: storageOf(stored) });
  const options = (of: Page): string[] => root(of).querySelectorAll('.dg-pick option').map((option) => `${option.value}: ${option.textContent}`);
  reads(page)[0]!.respond(200, answer(appSelection()));
  await page.flush();
  const list = ['_shared: Shared settings', 'app: app', 'web: web'];
  assert.deepEqual([options(page), root(page).querySelector('select')!.value, stored.size], [list, 'app', 0]);
  const pick = root(page).querySelector('select')!;
  pick.value = '_shared';
  pick.dispatch('change');
  await page.flush();
  assert.deepEqual([reads(page).at(-1)!.path, stored.get('sf-workflow-workspace')], ['api/workflows?workspace=_shared', '_shared']);
  reads(page).at(-1)!.respond(200, answer({ ...appSelection(), workspace: '_shared' }));
  await page.flush();
  assert.deepEqual([options(page), root(page).querySelector('select')!.value], [list, '_shared']);

  const next = await openPage('#workflow', { localStorage: storageOf(stored) });
  assert.deepEqual(reads(next).map((request) => request.path), ['api/workflows?workspace=_shared']);
  reads(next)[0]!.respond(404, '');
  await next.flush();
  assert.deepEqual([reads(next).map((request) => request.path), stored.has('sf-workflow-workspace')], [['api/workflows?workspace=_shared', 'api/workflows'], false]);
  reads(next)[1]!.respond(200, { workspaces: [], selection: null });
  await next.flush();
  assert.deepEqual([options(next), root(next).querySelector('select')!.disabled], [[], true]);
});

test('workflow client: #workflow/_shared and #workflow?ws=_shared open the page on "Shared settings", the first with :<step> or :plan:<stage> on its details; the address is not remembered, the page opened again shows the one that is, and a 404 of it leaves that one', async () => {
  const shared = await classic('_shared');
  for (const [hash, title] of [['#workflow/_shared', 'Choose a step'], ['#workflow/_shared:implement', 'Implement'], ['#workflow/_shared:plan:task_check', 'Plan check'], ['#workflow/_shared:unknown', 'Choose a step'], ['#workflow?ws=_shared', 'Choose a step']] as const) {
    const stored = new Map([['sf-workflow-workspace', 'web']]);
    const { page, entries } = await openWithHistory(hash, { localStorage: storageOf(stored) });
    // The entry of history takes the page's own address.
    assert.deepEqual([reads(page).map((request) => request.path), entries()], [['api/workflows?workspace=_shared'], ['> #workflow?ws=_shared']], hash);
    assert.equal(root(page).querySelector('select')!.value, '_shared');
    reads(page)[0]!.respond(200, answer(shared));
    await page.flush();
    assert.deepEqual([detailsTitle(page), root(page).querySelector('select')!.value, stored.get('sf-workflow-workspace')], [title, '_shared', 'web'], hash);
    // Retry and another step's address stay with what each names; the page opened again goes back.
    page.$('open-board').click();
    await openFromSettings(page);
    assert.deepEqual([reads(page).at(-1)!.path, stored.get('sf-workflow-workspace'), page.location.hash], ['api/workflows?workspace=web', 'web', '#workflow?ws=web'], hash);
    reads(page).at(-1)!.respond(200, answer(webSelection()));
    await page.flush();
    assert.deepEqual([detailsTitle(page), root(page).querySelector('select')!.value], ['Choose a step', 'web'], hash);
  }
  // A workspace chosen while the address shows is remembered.
  const stored = new Map([['sf-workflow-workspace', 'web']]);
  const page = await openPage('#workflow/_shared', { localStorage: storageOf(stored) });
  reads(page)[0]!.respond(200, answer(shared));
  await page.flush();
  const pick = root(page).querySelector('select')!;
  pick.value = 'app';
  pick.dispatch('change');
  await page.flush();
  assert.deepEqual([reads(page).at(-1)!.path, stored.get('sf-workflow-workspace')], ['api/workflows?workspace=app', 'app']);
  // The address of nobody: the remembered one is read, and stays remembered.
  const gone = await openPage('#workflow/_shared:implement', { localStorage: storageOf(stored) });
  reads(gone)[0]!.respond(404, '');
  await gone.flush();
  assert.deepEqual([reads(gone).map((request) => request.path), stored.get('sf-workflow-workspace'), gone.location.hash], [['api/workflows?workspace=_shared', 'api/workflows?workspace=app'], 'app', '#workflow?ws=app']);
  // No such address: neither a step nor that name.
  for (const hash of ['#workflow/_other', '#workflow/_shared:', '#workflow/_shared:Implement', '#workflow/_sharedx']) {
    assert.deepEqual(reads(await openPage(hash)).map((request) => request.path), [], hash);
  }
});

test('workflow client: #workflow/<workspace>:<step> opens Steps with that step\'s details in that workspace and takes the address with ws in the same history entry, beside the remembered one; a workspace not registered is dropped with its step, which opens nowhere; plan before the colon stays the planning\'s', async () => {
  const template = await classic('app');
  for (const [hash, entry, title] of [
    ['#workflow/app:fix', 'app', 'Fix'], ['#workflow/app:plan:task_check', 'app', 'Plan check'], ['#workflow/app:plan:fix', 'app', 'Choose a step'], ['#workflow/web:implement', 'web', 'Implement'], ['#workflow/app:unknown', 'app', 'Choose a step'],
    ['#workflow/2nd-app:implement', '2nd-app', 'Implement'], ['#workflow/plan-b:implement', 'plan-b', 'Implement'], ['#workflow/implement:implement', 'implement', 'Implement'],
  ] as const) {
    const stored = new Map([['sf-workflow-workspace', 'web']]);
    const { page, entries } = await openWithHistory(hash, { localStorage: storageOf(stored) });
    reads(page)[0]!.respond(200, answer({ ...template, workspace: entry }));
    await page.flush();
    assert.deepEqual([reads(page).map((request) => request.path), entries(), detailsTitle(page), viewShown(page), stored.get('sf-workflow-workspace')], [[`api/workflows?workspace=${entry}`], [`> #workflow?ws=${entry}`], title, 'steps', 'web'], hash);
  }
  // From the page in its YAML view, another entry shown: a followed link turns it to the step.
  const turned = await openWithHistory('#workflow?ws=web&view=yaml', { localStorage: storageOf(new Map()) });
  await answerEntry(turned.page);
  turned.page.location.hash = '#workflow/app:fix';
  turned.page.window.dispatch('hashchange');
  await turned.page.flush();
  assert.deepEqual([await answerEntry(turned.page), detailsTitle(turned.page), viewShown(turned.page), turned.page.location.hash], ['api/workflows?workspace=app', 'Fix', 'steps', '#workflow?ws=app']);

  // Not registered: the remembered workspace, else the default, with nothing selected, now and at the next read.
  for (const [remembered, paths, entry] of [['web', ['?workspace=gone', '?workspace=web'], '#workflow?ws=web'], [null, ['?workspace=gone', ''], '#workflow']] as const) {
    const stored = new Map(remembered === null ? [] : [['sf-workflow-workspace', remembered]]);
    const { page, entries } = await openWithHistory('#workflow/gone:implement', { localStorage: storageOf(stored) });
    reads(page)[0]!.respond(404, '');
    await page.flush();
    await answerEntry(page);
    assert.deepEqual([reads(page).map((request) => request.path), entries(), detailsTitle(page)], [paths.map((query) => `api/workflows${query}`), [`> ${entry}`], 'Choose a step']);
    await pickEntry(page, 'app');
    await answerEntry(page);
    assert.equal(detailsTitle(page), 'Choose a step');
  }
  // A remembered workspace that is gone keeps the step of an address without one.
  const page = await openPage('#workflow/fix', { localStorage: storageOf(new Map([['sf-workflow-workspace', 'gone']])) });
  reads(page)[0]!.respond(404, '');
  await page.flush();
  await answerEntry(page);
  assert.equal(detailsTitle(page), 'Fix');

  // plan is the planning's word there, also where a workspace has that name.
  const planning = await openPage('#workflow/plan:task_check', { localStorage: storageOf(new Map([['sf-workflow-workspace', 'web']])) });
  assert.deepEqual(reads(planning).map((request) => request.path), ['api/workflows?workspace=web']);
  for (const hash of ['#workflow/plan:plan:task_check', '#workflow/app:', '#workflow/App:fix', '#workflow/-app:fix', '#workflow/app:Fix', '#workflow/app:fix:fix']) {
    assert.deepEqual(reads(await openPage(hash)).map((request) => request.path), [], hash);
  }
});

test('workflow client: #settings/workflow, the old address, opens the settings of the default with the remembered workspace, else the default one, in the same history entry; it opens it from another page too', async () => {
  for (const [remembered, path, entry] of [['web', 'api/workflows?workspace=web', '#workflow?ws=web'], [null, 'api/workflows', '#workflow']] as const) {
    const { page, entries } = await openWithHistory('#settings/workflow', { localStorage: storageOf(new Map(remembered === null ? [] : [['sf-workflow-workspace', remembered]])) });
    assert.equal(await answerEntry(page), path);
    assert.deepEqual([root(page).hidden, page.$('settings').hidden, entries(), viewShown(page), page.document.activeElement?.dataset.wf, page.document.title], [false, true, [`> ${entry}`], 'steps', 'list', `Classic in ${remembered ?? 'app'} · Software Factory`]);
  }
  // In a page that shows already, as the address bar opens it.
  const page = await openPage('#stats');
  page.location.hash = '#settings/workflow';
  page.window.dispatch('hashchange');
  await answerEntry(page);
  assert.deepEqual([root(page).hidden, page.$('stats').hidden, page.location.hash], [false, true, '#workflow']);
});

// What the server answers for the entry a read of api/workflows names, the default app's without one.
async function answerEntry(page: Page): Promise<string> {
  const { path } = reads(page).at(-1)!;
  const name = new URLSearchParams(path.split('?')[1] ?? '').get('workspace') ?? 'app';
  reads(page).at(-1)!.respond(200, answer({ ...(name === 'web' ? webSelection() : appSelection()), workspace: name }));
  await page.flush();
  return path;
}

test('workflow client: the address names the workspace and the YAML view; the entry of the first choice gets the workspace it showed; a view and a workspace chosen are entries of their own, which Back and Forward go through, the remembered choice kept', async () => {
  const stored = new Map<string, string>();
  const { page, entries, go } = await openWithHistory('#workflow', { localStorage: storageOf(stored) });
  await answerEntry(page);
  // The default without a choice has the bare address; the read alone puts nothing into it.
  assert.deepEqual([entries(), viewShown(page)], [['> #workflow'], 'steps']);
  // The view that shows already is no choice.
  await pickView(page, 'steps');
  assert.deepEqual(entries(), ['> #workflow']);
  // The first choice may be a view: both entries say the workspace that showed; none is remembered.
  await pickView(page, 'yaml');
  assert.deepEqual([entries(), stored.get('sf-workflow-workspace')], [['#workflow?ws=app', '> #workflow?ws=app&view=yaml'], undefined]);
  await pickEntry(page, 'web');
  assert.deepEqual([await answerEntry(page), entries(), viewShown(page)], ['api/workflows?workspace=web', ['#workflow?ws=app', '#workflow?ws=app&view=yaml', '> #workflow?ws=web&view=yaml'], 'yaml']);
  await pickView(page, 'steps');
  await pickEntry(page, '_shared');
  await answerEntry(page);
  const all = ['#workflow?ws=app', '#workflow?ws=app&view=yaml', '#workflow?ws=web&view=yaml', '#workflow?ws=web', '#workflow?ws=_shared'];
  assert.deepEqual([entries(), stored.get('sf-workflow-workspace')], [[...all.slice(0, 4), `> ${all[4]}`], '_shared']);
  const seen = async (): Promise<unknown[]> => [root(page).querySelector('select')!.value, viewShown(page), reads(page).length];
  const count = reads(page).length;
  await go(-1);
  assert.equal(await answerEntry(page), 'api/workflows?workspace=web');
  assert.deepEqual(await seen(), ['web', 'steps', count + 1]);
  // Between the two views of one workspace nothing is read again.
  await go(-1);
  assert.deepEqual(await seen(), ['web', 'yaml', count + 1]);
  await go(-1);
  assert.equal(await answerEntry(page), 'api/workflows?workspace=app');
  assert.deepEqual(await seen(), ['app', 'yaml', count + 2]);
  await go(-1);
  assert.deepEqual(await seen(), ['app', 'steps', count + 2]);
  // No entry is made on the way, and the choice remembered is the last one made in the list.
  assert.deepEqual([entries(), stored.get('sf-workflow-workspace')], [[`> ${all[0]}`, ...all.slice(1)], '_shared']);
  await go(3);
  assert.equal(await answerEntry(page), 'api/workflows?workspace=web');
  assert.deepEqual(await seen(), ['web', 'steps', count + 3]);
  // Two entries of the same view and workspace apart, over another page of the dashboard.
  await go(1);
  await answerEntry(page);
  await openSettings(page);
  await go(-1);
  assert.deepEqual([root(page).hidden, await answerEntry(page), entries().at(-1)], [false, 'api/workflows?workspace=_shared', '#settings/workspaces']);
  // From another page's link: the choice remembered, in Steps.
  await go(-2);
  await answerEntry(page);
  assert.equal(viewShown(page), 'yaml');
  page.$('open-board').click();
  await page.flush();
  await openFromSettings(page);
  assert.deepEqual([await answerEntry(page), viewShown(page), page.location.hash], ['api/workflows?workspace=_shared', 'steps', '#workflow?ws=_shared']);
});

test('workflow client: "Change it for" makes a history entry of its own in either view, also as the first choice; Back and Forward go over them from one workspace to all and back, each with its own file, and make no entry', async () => {
  const shown = { app: await classic(), _shared: await classic('_shared') };
  const texts = { app: `${STARTER}steps:\n  implement:\n    effort: high\n`, _shared: `${STARTER}# for all\nsteps:\n  implement:\n    effort: low\n` };
  for (const view of ['steps', 'yaml'] as const) {
    const stored = new Map<string, string>();
    const end = view === 'yaml' ? '&view=yaml' : '';
    const { page, entries, go } = await openWithHistory(view === 'yaml' ? '#workflow?view=yaml' : '#workflow', { localStorage: storageOf(stored) });
    // The page's read answered, and in YAML the file's; what shows then, with the number of page reads.
    const arrive = async (name: 'app' | '_shared'): Promise<unknown[]> => {
      reads(page).at(-1)!.respond(200, { ...editable(shown[name]), form: FORM });
      await page.flush();
      if (view === 'yaml') {
        overlayReads(page, name).at(-1)!.respond(200, fileOf(texts[name], shown[name]));
        await page.flush();
      }
      return [reads(page).at(-1)!.path, root(page).querySelector('select')!.value, viewShown(page), view === 'yaml' ? source(page).value : null, reads(page).length];
    };
    const at = (name: 'app' | '_shared', count: number, path = `api/workflows?workspace=${name}`): unknown[] => [path, name, view, view === 'yaml' ? texts[name] : null, count];
    // The pair of the step that shows: the pressed button, and the step's name.
    const pair = (): string[] => [control(page, 'pair:here')!.textContent, detailsTitle(page)];
    const change = async (): Promise<void> => {
      control(page, 'pair:other')!.click();
      await page.flush();
    };
    const [one, all] = [`#workflow?ws=app${end}`, `#workflow?ws=_shared${end}`];

    assert.deepEqual(await arrive('app'), at('app', 1, 'api/workflows'), view);
    if (view === 'steps') {
      stepButton(page, 'implement').click();
    }
    assert.deepEqual([entries(), pair()], [[`> #workflow${end.replace('&', '?')}`], ['Only app', 'Implement']], view);
    await change();
    assert.deepEqual([await arrive('_shared'), entries(), pair(), stored.get('sf-workflow-workspace')], [at('_shared', 2), [one, `> ${all}`], ['All workspaces', 'Implement'], '_shared'], view);
    await change();
    assert.deepEqual([await arrive('app'), entries(), pair(), stored.get('sf-workflow-workspace')], [at('app', 3), [one, all, `> ${one}`], ['Only app', 'Implement'], 'app'], view);
    // Back over both changes, and Forward over them again.
    for (const [index, [by, name, where]] of ([[-1, '_shared', 1], [-1, 'app', 0], [1, '_shared', 1], [1, 'app', 2]] as const).entries()) {
      await go(by);
      const expected = [one, all, one].map((entry, place) => (place === where ? `> ${entry}` : entry));
      assert.deepEqual([await arrive(name), entries(), stored.get('sf-workflow-workspace')], [at(name, 4 + index), expected, 'app'], `${view}, ${index}`);
      assert.equal(page.location.hash, expected[where]!.slice(2), `${view}, ${index}`);
    }
    // Two entries back the same workspace and view show: nothing is read. Changed again from there, the
    // new entry takes the place of those after it.
    await go(-2);
    assert.deepEqual([entries(), reads(page).length], [[`> ${one}`, all, one], 7], view);
    if (view === 'steps') {
      stepButton(page, 'implement').click();
    }
    await change();
    assert.deepEqual([await arrive('_shared'), entries()], [at('_shared', 8), [one, `> ${all}`]], view);
    await go(-1);
    assert.deepEqual([await arrive('app'), entries()], [at('app', 9), [`> ${one}`, all]], view);
  }
});

test('workflow client: an address is read beside the remembered workspace, which it leaves alone; an unknown workspace of it falls back to the remembered one and then to the default, an unknown view to Steps, each in the same entry; a step\'s old address opens Steps', async () => {
  const cases: Array<{ hash: string; remembered: string | null; missing?: string[]; paths: string[]; entry: string; view: string; keeps: string | undefined }> = [
    { hash: '#workflow', remembered: 'web', paths: ['?workspace=web'], entry: '#workflow?ws=web', view: 'steps', keeps: 'web' },
    { hash: '#workflow?view=yaml', remembered: null, paths: [''], entry: '#workflow?view=yaml', view: 'yaml', keeps: undefined },
    { hash: '#workflow?view=yaml', remembered: 'web', paths: ['?workspace=web'], entry: '#workflow?ws=web&view=yaml', view: 'yaml', keeps: 'web' },
    { hash: '#workflow?ws=app&view=yaml', remembered: 'web', paths: ['?workspace=app'], entry: '#workflow?ws=app&view=yaml', view: 'yaml', keeps: 'web' },
    { hash: '#workflow?ws=_shared&view=yaml', remembered: null, paths: ['?workspace=_shared'], entry: '#workflow?ws=_shared&view=yaml', view: 'yaml', keeps: undefined },
    { hash: '#workflow?ws=gone&view=yaml', remembered: 'web', missing: ['gone'], paths: ['?workspace=gone', '?workspace=web'], entry: '#workflow?ws=web&view=yaml', view: 'yaml', keeps: 'web' },
    { hash: '#workflow?ws=gone', remembered: 'old', missing: ['gone', 'old'], paths: ['?workspace=gone', '?workspace=old', ''], entry: '#workflow', view: 'steps', keeps: undefined },
    { hash: '#workflow?ws=gone&view=yaml', remembered: null, missing: ['gone'], paths: ['?workspace=gone', ''], entry: '#workflow?view=yaml', view: 'yaml', keeps: undefined },
    { hash: '#workflow?ws=web&view=graph', remembered: null, paths: ['?workspace=web'], entry: '#workflow?ws=web', view: 'steps', keeps: undefined },
    { hash: '#workflow?ws=&view=', remembered: null, paths: [''], entry: '#workflow', view: 'steps', keeps: undefined },
    { hash: '#workflow/tests', remembered: 'app', paths: ['?workspace=app'], entry: '#workflow?ws=app', view: 'steps', keeps: 'app' },
  ];
  for (const { hash, remembered, missing = [], paths, entry, view, keeps } of cases) {
    const stored = new Map(remembered === null ? [] : [['sf-workflow-workspace', remembered]]);
    const { page, entries } = await openWithHistory(hash, { localStorage: storageOf(stored) });
    for (const name of missing) {
      assert.equal(reads(page).at(-1)!.path, `api/workflows?workspace=${name}`, hash);
      reads(page).at(-1)!.respond(404, '');
      await page.flush();
    }
    await answerEntry(page);
    assert.deepEqual([reads(page).map((request) => request.path), entries(), viewShown(page), stored.get('sf-workflow-workspace')], [paths.map((query) => `api/workflows${query}`), [`> ${entry}`], view, keeps], hash);
    assert.equal(detailsTitle(page), hash.endsWith('/tests') ? 'Tests' : 'Choose a step', hash);
  }
  // Turned to by hand while the page is open: the same rules.
  const stored = new Map([['sf-workflow-workspace', 'web']]);
  const { page, entries } = await openWithHistory('#workflow', { localStorage: storageOf(stored) });
  await answerEntry(page);
  page.location.hash = '#workflow?ws=gone&view=graph';
  page.window.dispatch('hashchange');
  await page.flush();
  reads(page).at(-1)!.respond(404, '');
  await page.flush();
  assert.deepEqual([await answerEntry(page), entries(), stored.get('sf-workflow-workspace')], ['api/workflows?workspace=web', ['> #workflow?ws=web'], 'web']);
});

test('workflow client: a workspace change reads again and clears the rail and the details; an older answer, or one after the page was left, is dropped; the choice is kept', async () => {
  const page = await openWorkflow();
  stepButton(page, 'tests').click();
  const pick = root(page).querySelector('select')!;
  pick.value = 'web';
  pick.dispatch('change');
  await page.flush();
  assert.deepEqual(reads(page).map((request) => request.path), ['api/workflows', 'api/workflows?workspace=web']);
  assert.match(body(page).textContent, /^Loading the workflow…$/);
  assert.deepEqual([root(page).querySelector('.wp-railcard'), root(page).querySelector('.wf-inspector'), root(page).querySelector('.wf-def')], [null, null, null]);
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
  assert.deepEqual(railKeys(page), ['implement', 'fix', 'claude_review', 'lint', 'tests', 'simplify', 'commit']);
  assert.deepEqual([detailsTitle(page), root(page).querySelectorAll('button[aria-pressed="true"][data-wfstep]').length], ['Choose a step', 0]);

  // web's own rail, details and lines.
  const third = root(page).querySelector('select')!;
  third.value = 'web';
  third.dispatch('change');
  await page.flush();
  reads(page)[3]!.respond(200, answer(webSelection()));
  await page.flush();
  assert.deepEqual([railKeys(page), root(page).querySelectorAll('.wp-br')], [['build', 'ship'], []]);
  stepButton(page, 'ship').click();
  assert.deepEqual([detailsTitle(page), inspector(page).querySelector('.wf-purpose .wp-tag')!.textContent, settingRows(page).Model], ['Ship', 'You', undefined]);
  await pickView(page, 'yaml');
  assert.deepEqual(marked(page), ['  - id: ship', '    executor: claude', '    action: ship']);
  await pickView(page, 'steps');

  // The page left and opened again reads the workspace chosen and keeps the step.
  page.$('open-board').click();
  await page.flush();
  await openFromSettings(page);
  assert.equal(reads(page).at(-1)!.path, 'api/workflows?workspace=web');
  page.$('open-board').click();
  await page.flush();
  reads(page).at(-1)!.respond(200, answer(appSelection()));
  await page.flush();
  assert.equal(root(page).hidden, true);
  await openFromSettings(page);
  reads(page).at(-1)!.respond(200, answer(webSelection()));
  await page.flush();
  assert.deepEqual([root(page).querySelector('select')!.value, detailsTitle(page), stepButton(page, 'ship').getAttribute('aria-pressed')], ['web', 'Ship', 'true']);
});

test('workflow client: loading, empty, failed and invalid states, the same in both views; Retry reads again; the rail beside the details', async () => {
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

  page.$('open-board').click();
  await page.flush();
  await openFromSettings(page);
  reads(page).at(-1)!.respond(200, answer({
    workspace: 'bad', state: 'invalid',
    diagnostic: { message: 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.', file: 'workflows/bad.yaml', line: 5, column: 7, problems: 2 },
  }, ['app', 'bad']));
  await page.flush();
  assert.match(body(page).textContent, /^The workflow does not pass its checks\. Run sf workflow validate with the workspace for the details\.First problem at workflows\/bad\.yaml:5:7\. 2 problems\.Retry$/);
  const pick = root(page).querySelector('select')!;
  assert.deepEqual([pick.value, pick.disabled, pick.querySelectorAll('option').map((option) => option.textContent)], ['bad', false, ['Shared settings', 'app', 'bad']]);
  // The workspace is known, so both views are there; without edit access each has the same card.
  const card = body(page).textContent;
  await pickView(page, 'yaml');
  assert.deepEqual([viewShown(page), body(page).textContent, control(page, 'saved-line')], ['yaml', card, undefined]);
  await pickView(page, 'steps');
  // The page's own loading and error in YAML: the same words, no buttons before the workspace is known.
  const text = await openPage('#workflow?view=yaml');
  assert.deepEqual([body(text).textContent, control(text, 'steps'), text.location.hash], ['Loading the workflow…', undefined, '#workflow?view=yaml']);
  reads(text)[0]!.respond(500, '');
  await text.flush();
  assert.equal(body(text).textContent, 'The workflow could not be read (api/workflows: HTTP 500).Retry');
  control(text, 'retry')!.click();
  await text.flush();
  reads(text)[1]!.respond(200, answer(appSelection()));
  await text.flush();
  assert.deepEqual([viewShown(text), root(text).querySelector('.wf-def') !== null], ['yaml', true]);
  root(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
  await page.flush();
  assert.equal(reads(page).at(-1)!.path, 'api/workflows?workspace=bad', 'the one that showed at the first change of the view');
  reads(page).at(-1)!.respond(200, answer({ ...appSelection(), workspace: 'bad' }, ['app', 'bad']));
  await page.flush();
  assert.deepEqual((body(page).children as FakeElement[]).map((node) => node.className), ['wf-who', 'wf-main']);
  assert.deepEqual((root(page).querySelector('.wf-main')!.children as FakeElement[]).map((node) => node.className), ['wp-railcard', 'wf-inspector']);
});

test('workflow client: the classic checks send both failure routes through the gutter, outside the cards and standalone delivery steps', async () => {
  const selection = await classic();
  const page = await openWorkflow(selection);
  const checks = rowOf(page, 'mr_prep');
  assert.deepEqual(checks.querySelectorAll('.wp-card .wp-br'), []);
  assert.equal(own(checks, 'wp-br').filter((piece) => piece.dataset.wfroute === 'tests_fix e2e_fix').length, 1);
  assert.deepEqual(pieces(page, 'tests_fix e2e_fix').map(([id]) => id), ['implement', 'review_round', 'review_stop', 'clean', 'simplify', 'mr_prep']);
  // Only the triage's return passes the merge request text, on its way up from the triage to Implement.
  assert.deepEqual(own(rowOf(page, 'mr_text'), 'wp-br').map((piece) => [piece.dataset.wfroute, piece.className]), [['last_review_triage_fix', 'wp-br wp-br-through wp-a-impl']]);
  // The earlier three-card join still describes its cards and uses the same gutter.
  const legacy = await openWorkflow({ ...selection, nodes: selection.nodes.map((node) => node.id === 'mr_text' ? { ...node, parent: 'mr_prep' } : node) });
  const oldChecks = rowOf(legacy, 'mr_prep');
  assert.equal(oldChecks.querySelector('.wp-name')!.textContent, 'Tests, end-to-end and the merge request text');
  assert.equal(oldChecks.querySelector('.wp-does')!.textContent, 'Three things at once on the finished change. All must pass.');
  assert.deepEqual(oldChecks.querySelectorAll('.wp-cardname').map((card) => card.textContent), ['Tests', 'End-to-end', 'Merge request text']);
  assert.deepEqual(oldChecks.querySelectorAll('.wp-card .wp-br'), []);
  assert.deepEqual(pieces(legacy, 'tests_fix e2e_fix'), pieces(page, 'tests_fix e2e_fix'));
});

test('workflow client: the Planning band keeps stage order, names, IDs, actors, dots and Start, with settings in the inspector', async () => {
  const selection = await classic();
  const page = await openWorkflow(selection);
  const band = root(page).querySelector('.wp-band')!;
  assert.equal(band.querySelector('.wp-note')!.textContent, 'before Start, nothing touches the code yet');
  const names = band.querySelectorAll('.wp-name');
  assert.deepEqual(names.map((name) => name.textContent), ['Request', 'Planner session', 'Grill', 'Prototype', 'Write the plan', 'Plan check', 'Plan revision', 'Approve the plan', 'Queue']);
  const ids = band.querySelectorAll('.wp-id');
  assert.ok(names.every((name, index) => name.parentNode!.children.indexOf(ids[index]!) === name.parentNode!.children.indexOf(name) + 1));
  assert.ok(ids.every((id) => id.hidden));
  const toggle = control(page, 'ids')!;
  assert.deepEqual([toggle.type, toggle.checked], ['checkbox', false]);
  toggle.checked = true;
  toggle.dispatch('change');
  assert.ok(ids.every((id) => !id.hidden));
  toggle.checked = false;
  toggle.dispatch('change');
  assert.ok(ids.every((id) => id.hidden));
  const dot = (id: string) => band.querySelectorAll('[data-wfrow]').find((node) => node.dataset.wfrow === id)!.querySelector('.wp-dot')!.className;
  assert.deepEqual(['request', 'planner_session', 'grill', 'prototype', 'approval', 'queue'].map(dot), [
    'wp-dot wp-ring wp-a-you', 'wp-dot wp-fill wp-a-chatgpt', 'wp-dot wp-ring wp-a-you wp-subdot',
    'wp-dot wp-optional wp-a-claude wp-subdot', 'wp-dot wp-ring wp-a-you', 'wp-dot wp-fill wp-a-factory',
  ]);
  assert.match(rowOf(page, 'task_check').querySelector('.wp-when')!.textContent, /^60 seconds after the plan last changed/);
  assert.equal(root(page).querySelector('.wp-gatenote')!.textContent, 'the queue starts the job in its own worktree');
  assert.doesNotMatch(shownText(band), /SF_|plan_revision\.|auto_queue|auto_planner|issue_import|factory\/src|CheckStore/);
  stepButton(page, 'plan:plan_revision').click();
  assert.equal(settingRows(page).Rounds, '2 (workspaces.json: plan_revision.rounds)');
  // The approval's only setting is its mode with its source; it records the approval in the History.
  stepButton(page, 'plan:approval').click();
  assert.equal(settingRows(page)['Approval mode'], 'advisory · the factory\'s own');
  assert.match(inspector(page).textContent, /recorded in the ticket's History/);
  assert.match(selection.planning!.stages.find((stage) => stage.id === 'approval')!.records[0]!.writers.join(), /approvePlan/);
});

test('workflow client (SF-412): Plan check actors, loop colour and facts follow the workspace policy', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-policy-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2 } } } }, config);
    await mkdir(join(config, 'workflows'));
    const overlay = join(config, 'workflows', 'app.yaml');
    const shown = async (executor: string | null, supplement = 'off') => {
      if (executor === null) {
        await rm(overlay, { force: true });
      } else {
        await writeFile(overlay, `schema_version: 1\nextends: classic\nplanning:\n  task_check:\n    executor: ${executor}\n`);
      }
      const data = await readWorkflowView('app', config, false, loadConfig({ HOME: config, SF_TASK_CHECK_CODEX: supplement }));
      assert.ok(data?.selection?.state === 'ok');
      const page = await openWorkflow(data.selection);
      const row = rowOf(page, 'task_check');
      stepButton(page, 'plan:task_check').click();
      const details = settingRows(page);
      assert.match(details['Check needed']!, /always for a plan whose front matter says required.*otherwise not needed for a small plan/);
      const appearance = [
        row.querySelector('.wp-title')!.querySelectorAll('.wp-tag').map((tag) => tag.textContent),
        row.querySelector('.wp-dot')!.className,
        row.querySelector('.wp-br')!.className,
        pairs(row),
      ];
      return { appearance, details };
    };
    const claude = ['Claude model|Claude Code default', 'Claude effort|high'];
    const codex = ['Codex model|Codex default', 'Codex effort|Codex default'];
    const claudeDot = 'wp-dot wp-fill wp-a-claude';
    const claudeLoop = 'wp-br wp-br-in wp-down wp-a-claude';
    assert.deepEqual((await shown('codex')).appearance, [['Codex'], 'wp-dot wp-fill wp-a-codex', 'wp-br wp-br-in wp-down wp-a-codex', codex]);
    assert.deepEqual((await shown('claude')).appearance, [['Claude'], claudeDot, claudeLoop, claude]);
    assert.deepEqual((await shown('both')).appearance, [['Claude', 'Codex'], claudeDot, claudeLoop, [...claude, ...codex]]);
    assert.deepEqual((await shown(null)).appearance, [['Claude'], claudeDot, claudeLoop, claude]);
    const auto = await shown(null, 'auto');
    assert.deepEqual(auto.appearance, [['Claude', 'Codex'], claudeDot, claudeLoop, [...claude, ...codex, 'Codex|when enabled and a second vendor is due']]);
    assert.match(auto.details['Who checks']!, /Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket's planner is Claude Code or the Task's text was not last written by ChatGPT/);
    assert.match(auto.details['Codex beside Claude']!, /^auto /);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client: the plan revision\'s loop and detail follow the workspace\'s policy: the overlay\'s rounds over workspaces.json\'s, each inherited value with its setting and source, an overlay that turns it off keeps the rounds and its loop reads off; no setting named on the canvas', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-revision-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', plan_revision: { rounds: 2, force_majors: true } } } }, config);
    await mkdir(join(config, 'workflows'));
    const settings = loadConfig({ HOME: config, SF_STATE_DIR: join(config, 'state'), SF_TASK_CHECK_CODEX: 'off', SF_CODEX_MODEL: 'gate-model' });
    // The plan_revision row's loop label, then its detail's revision rows (name: value with source).
    const shown = async (lines: string[] | null) => {
      if (lines === null) {
        await rm(join(config, 'workflows', 'app.yaml'), { force: true });
      } else {
        await writeFile(join(config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'planning:', '  plan_revision:', ...lines.map((line) => `    ${line}`), ''].join('\n'));
      }
      const data = await readWorkflowView('app', config, false, settings);
      assert.ok(data?.selection?.state === 'ok');
      const page = await openWorkflow(data.selection);
      const canvas = shownText(root(page).querySelector('.wp-band')!);
      stepButton(page, 'plan:plan_revision').click();
      const routes = inspector(page).querySelector('.wf-routes')!.textContent;
      const label = rowOf(page, 'plan_revision').querySelector('.wp-looplabel')!.textContent;
      assert.match(routes, label.includes('off in this workspace') ? /off in this workspace/ : /up to [24] rounds/);
      const rows = settingRows(page);
      stepButton(page, 'plan:task_check').click();
      // The rail's disabled marker on the revision's row, and the Plan check's (enabled throughout).
      const marker = (id: string) => [rowOf(page, id).className, rowOf(page, id).querySelector('.wp-offtag')?.textContent ?? null];
      assert.deepEqual(marker('task_check'), ['wp-stage', null]);
      return { label, canvas, rows, summary: settingRows(page)['Plan revision'], marker: marker('plan_revision') };
    };
    const inherited = await shown(null);
    assert.equal(inherited.label, '↺ Back to Plan check, up to 2 rounds');
    assert.deepEqual(inherited.rows, {
      'Revision in this workspace': 'on (workspaces.json: plan_revision)',
      Rounds: '2 (workspaces.json: plan_revision.rounds)',
      'Who revises': 'codex · the factory\'s own (Codex, the only one)',
      'Codex model': 'gate-model · set for the whole factory (SF_CODEX_MODEL)',
      'Codex effort': 'Codex default (SF_CODEX_EFFORT is not set)',
      'Start anyway with majors left at the cap': 'on (workspaces.json: plan_revision.force_majors)',
    });
    // The overlay's rounds and effort win; enablement and the model stay inherited.
    const overlay = await shown(['rounds: 4', 'effort: high']);
    assert.equal(overlay.label, '↺ Back to Plan check, up to 4 rounds');
    assert.match(overlay.summary!, /only when queued: 4 \(set for this workspace\)/);
    assert.deepEqual([overlay.rows.Rounds, overlay.rows['Codex effort'], overlay.rows['Revision in this workspace'], overlay.rows['Codex model']], [
      '4 · set for this workspace', 'high · set for this workspace', 'on (workspaces.json: plan_revision)', 'gate-model · set for the whole factory (SF_CODEX_MODEL)',
    ]);
    // Turned off by the overlay: the loop reads off, the rounds kept in the detail.
    const off = await shown(['enabled: false']);
    assert.equal(off.label, '↺ Back to Plan check; off in this workspace');
    assert.match(off.summary!, /off in this workspace/);
    assert.deepEqual([off.rows['Revision in this workspace'], off.rows.Rounds], ['off · set for this workspace', '2 (workspaces.json: plan_revision.rounds)']);
    // The rail marks the revision off beside its off loop; an enabled revision has no marker.
    assert.deepEqual(off.marker, ['wp-stage wp-off', 'off in this workspace']);
    for (const { marker } of [inherited, overlay]) {
      assert.deepEqual(marker, ['wp-stage', null]);
    }
    for (const { canvas } of [inherited, overlay, off]) {
      for (const name of ['SF_', 'plan_revision.', 'workspaces.json', ...ORIGINS]) {
        assert.ok(!canvas.includes(name), name);
      }
    }
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client: the plan approval\'s details show its mode and where it comes from: advisory by default without an overlay or a mode, the overlay\'s mode otherwise; no other stage shows it and the canvas names no source', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-approval-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, config);
    await mkdir(join(config, 'workflows'));
    const settings = loadConfig({ HOME: config, SF_STATE_DIR: join(config, 'state') });
    // The approval stage's details rows (name: value), the projection's approval_mode, the other stages'
    // Approval mode rows, and the canvas.
    const shown = async (text: string | null): Promise<{ rows: Record<string, string>; mode: unknown; others: string[]; canvas: string }> => {
      if (text === null) {
        await rm(join(config, 'workflows', 'app.yaml'), { force: true });
      } else {
        await writeFile(join(config, 'workflows', 'app.yaml'), text);
      }
      const data = await readWorkflowView('app', config, false, settings);
      assert.ok(data?.selection?.state === 'ok');
      const stages = data.selection.planning!.stages;
      const page = await openWorkflow(data.selection);
      const canvas = shownText(root(page).querySelector('.wp-band')!);
      // Every other stage the rail offers to select.
      const others = stages.filter((stage) => stage.id !== 'approval' && railKeys(page).includes(`plan:${stage.id}`)).filter((stage) => {
        stepButton(page, `plan:${stage.id}`).click();
        return Object.hasOwn(settingRows(page), 'Approval mode');
      }).map((stage) => stage.id);
      stepButton(page, 'plan:approval').click();
      return { rows: settingRows(page), mode: stages.find((stage) => stage.id === 'approval')!.approval_mode, others, canvas };
    };
    const overlay = (body: string): string => `schema_version: 1\nextends: classic\nplanning:\n${body}`;
    const cases: Array<[string | null, string, unknown]> = [
      [null, 'advisory · the factory\'s own', { value: 'advisory', from: 'default', setting: null }],
      [overlay('  approval: {}\n'), 'advisory · the factory\'s own', { value: 'advisory', from: 'default', setting: null }],
      [overlay('  approval: {mode: advisory}\n'), 'advisory · set for this workspace', { value: 'advisory', from: 'overlay', setting: null }],
      [overlay('  approval: {mode: required}\n'), 'required · set for this workspace', { value: 'required', from: 'overlay', setting: null }],
    ];
    for (const [text, label, mode] of cases) {
      const view = await shown(text);
      assert.equal(view.rows['Approval mode'], label, String(text));
      assert.deepEqual(view.mode, mode, String(text));
      assert.deepEqual(view.others, [], String(text));
      for (const name of ['planning.approval', 'Approval mode', ...ORIGINS]) {
        assert.ok(!view.canvas.includes(name), `${name}: ${String(text)}`);
      }
    }
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('workflow client: the Request details show the plan source and where it comes from: a planner session by default, the overlay\'s source otherwise; no other stage shows it and the canvas names no source', async () => {
  const config = await mkdtemp(join(tmpdir(), 'sf-workflow-source-'));
  try {
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, config);
    await mkdir(join(config, 'workflows'));
    const settings = loadConfig({ HOME: config, SF_STATE_DIR: join(config, 'state') });
    const shown = async (text: string | null): Promise<{ rows: Record<string, string>; source: unknown; others: string[]; canvas: string }> => {
      if (text === null) {
        await rm(join(config, 'workflows', 'app.yaml'), { force: true });
      } else {
        await writeFile(join(config, 'workflows', 'app.yaml'), text);
      }
      const data = await readWorkflowView('app', config, false, settings);
      assert.ok(data?.selection?.state === 'ok');
      const stages = data.selection.planning!.stages;
      const page = await openWorkflow(data.selection);
      const canvas = shownText(root(page).querySelector('.wp-band')!);
      const others = stages.filter((stage) => stage.id !== 'request' && railKeys(page).includes(`plan:${stage.id}`)).filter((stage) => {
        stepButton(page, `plan:${stage.id}`).click();
        return Object.hasOwn(settingRows(page), 'Plan source');
      }).map((stage) => stage.id);
      stepButton(page, 'plan:request').click();
      return { rows: settingRows(page), source: stages.find((stage) => stage.id === 'request')!.planning_source, others, canvas };
    };
    const overlay = (body: string): string => `schema_version: 1\nextends: classic\nplanning:\n${body}`;
    const cases: Array<[string | null, string, unknown]> = [
      [null, 'a planner session · the factory\'s own', { value: 'planner', from: 'default', setting: null }],
      [overlay('  request: {}\n'), 'a planner session · the factory\'s own', { value: 'planner', from: 'default', setting: null }],
      [overlay('  request: {planning_source: planner}\n'), 'a planner session · set for this workspace', { value: 'planner', from: 'overlay', setting: null }],
      [overlay('  request: {planning_source: jira}\n'), 'a Jira issue · set for this workspace', { value: 'jira', from: 'overlay', setting: null }],
    ];
    for (const [text, label, source] of cases) {
      const view = await shown(text);
      assert.equal(view.rows['Plan source'], label, String(text));
      assert.deepEqual(view.source, source, String(text));
      assert.deepEqual(view.others, [], String(text));
      for (const name of ['planning.request', 'planning_source', 'Plan source', ...ORIGINS]) {
        assert.ok(!view.canvas.includes(name), `${name}: ${String(text)}`);
      }
    }
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

const cardOf = (page: Page, name: string): FakeElement => root(page).querySelectorAll('.wp-card').find((node) => node.querySelector('.wp-cardname')!.textContent === name)!;

test('workflow client: the canvas shows the model and effort of every enabled agent step: rows, Fix, cards; the step\'s own value over its setting\'s, a Codex setting over Codex\'s own value; no line on a disabled step or one that is no agent\'s, no setting or source named', async () => {
  const env = { SF_MODEL: 'claude-opus-5-6[1m]', SF_REVIEW_MODEL: 'claude-sonnet-5-1', SF_REVIEW_EFFORT: 'xhigh', SF_CODEX_EFFORT: 'high', SF_SIMPLIFY: 'on' };
  const page = await openWorkflow(await classic('app', env), codexOf('gpt-6.3-astra', 'low', 'work'));
  const fix = rowOf(page, 'implement').querySelector('.wp-sub')!;
  assert.deepEqual([pairs(rowOf(page, 'implement')), pairs(fix), pairs(cardOf(page, 'Claude review')), pairs(cardOf(page, 'Codex gate')), pairs(rowOf(page, 'simplify')), pairs(rowOf(page, 'last_review')), pairs(rowOf(page, 'mr_text'))], [
    ['Model|Opus 5.6 [1m]', 'Effort|Claude Code default'], ['Model|Opus 5.6 [1m]', 'Effort|Claude Code default'], ['Model|Sonnet 5.1', 'Effort|xhigh'], ['Model|gpt-6.3-astra', 'Effort|high'],
    ['Model|Sonnet 5.1', 'Effort|xhigh'], ['Model|Sonnet 5.1', 'Effort|xhigh'], ['Model|Opus 5.6 [1m]', 'Effort|Claude Code default'],
  ]);
  // Each a button, on a row, at Fix and on a card, that says its step first.
  assert.deepEqual(['implement', 'fix', 'codex_gate'].map((id) => [valueButton(page, `steps.${id}.effort`)!.tagName, valueButton(page, `steps.${id}.effort`)!.getAttribute('aria-label')]), [
    ['BUTTON', 'Implement: Effort Claude Code default'], ['BUTTON', 'Fix: Effort Claude Code default'], ['BUTTON', 'Codex gate: Effort high'],
  ]);
  // The disabled Design review, the parallel rows themselves and the steps of no agent: none.
  for (const id of ['design_review', 'review_round', 'review_stop', 'clean', 'mr_prep', 'commit']) {
    assert.deepEqual(pairs(rowOf(page, id)), [], id);
  }
  assert.deepEqual(cardOf(page, 'Tests').querySelectorAll('.wp-facts'), []);
  assert.doesNotMatch(shownText(root(page).querySelector('.wp-railcard')!), new RegExp(['SF_', 'config\\.toml', 'profile', ...ORIGINS].join('|')));

  // Nothing set: Codex's own values for the gate alone; without them, each agent's default.
  const bare = await classic('app', { SF_MODEL: '' });
  const codexOwn = await openWorkflow(bare, codexOf('gpt-6.3-astra', 'medium'));
  assert.deepEqual([pairs(rowOf(codexOwn, 'implement')), pairs(cardOf(codexOwn, 'Codex gate')), pairs(cardOf(codexOwn, 'Claude review'))], [['Model|Claude Code default', 'Effort|Claude Code default'], ['Model|gpt-6.3-astra', 'Effort|medium'], ['Model|Claude Code default', 'Effort|high']]);
  const none = await openWorkflow(bare, codexOf(null, null));
  assert.deepEqual(pairs(cardOf(none, 'Codex gate')), ['Model|Codex default', 'Effort|Codex default']);

  // The workflow file's own values win, each "only here"; a card turned off loses its line.
  const file = await openWorkflow(await classic('app', { ...env, SF_CODEX_MODEL: 'gpt-env' }, [
    'steps:', '  codex_gate: {model: gpt-file, effort: low}', '  simplify: {model: opus, effort: max}', '  claude_review: {enabled: false}',
  ]), codexOf('gpt-6.3-astra', 'medium'));
  assert.deepEqual([pairs(cardOf(file, 'Codex gate')), pairs(rowOf(file, 'simplify')), pairs(cardOf(file, 'Claude review'))], [['Model|gpt-file|only here', 'Effort|low|only here'], ['Model|opus|only here', 'Effort|max|only here'], []]);
  assert.deepEqual([valueButton(file, 'steps.simplify.effort')!.className, valueButton(file, 'steps.implement.effort')!.className], ['wp-value wp-here', 'wp-value']);
});

test('workflow client: the plan check\'s line has a pair per vendor with its own model and effort, the default rule\'s words for a second check kept; the plan revision\'s its Codex model and effort; turned off, the check says so and the revision has none', async () => {
  const codex = codexOf('gpt-6.3-astra', 'medium');
  const env = { SF_REVIEW_MODEL: 'claude-sonnet-5-1', SF_TASK_CHECK_CODEX: 'auto' };
  const lines = async (overlay: string[], given: NodeJS.ProcessEnv = env, change = (selection: Awaited<ReturnType<typeof classic>>) => selection) => {
    const page = await openWorkflow(change(await classic('app', given, overlay.length === 0 ? [] : ['planning:', ...overlay])), codex);
    assert.ok(own(rowOf(page, 'task_check'), 'wp-facts').length <= 1);
    return [pairs(rowOf(page, 'task_check')), pairs(rowOf(page, 'plan_revision'))];
  };
  const claude = ['Claude model|Sonnet 5.1', 'Claude effort|high'];
  const codexOwn = ['Codex model|gpt-6.3-astra', 'Codex effort|medium'];
  assert.deepEqual(await lines([]), [[...claude, ...codexOwn, 'Codex|when enabled and a second vendor is due'], codexOwn]);
  assert.deepEqual(await lines([], { ...env, SF_TASK_CHECK_CODEX: 'off' }), [claude, codexOwn]);
  assert.deepEqual(await lines(['  task_check: {executor: claude}']), [claude, codexOwn]);
  assert.deepEqual(await lines(['  task_check: {executor: codex}']), [codexOwn, codexOwn]);
  assert.deepEqual(await lines(['  task_check: {executor: both, claude: {model: opus, effort: low}, codex: {effort: xhigh}}', '  plan_revision: {model: gpt-file}'], { ...env, SF_CODEX_EFFORT: 'high' }), [
    ['Claude model|opus|only here', 'Claude effort|low|only here', 'Codex model|gpt-6.3-astra', 'Codex effort|xhigh|only here'], ['Codex model|gpt-file|only here', 'Codex effort|high'],
  ]);
  assert.deepEqual(await lines(['  task_check: {enabled: false}', '  plan_revision: {enabled: false}']), [['Automatic checks|off in this workspace'], []]);
  // A template without the Codex fact: the Codex pair with its values.
  assert.deepEqual(await lines([], env, (selection) => ({
    ...selection, planning: { ...selection.planning!, stages: selection.planning!.stages.map((stage) => ({ ...stage, facts: stage.facts.filter((fact) => fact.label !== 'Codex') })) },
  })), [[...claude, ...codexOwn], codexOwn]);
});

test('workflow client: the plan check\'s details have Claude\'s turns after its effort and the rules budget after Codex\'s effort, each with who set it; with Codex alone the turns are not used and the budget is; an older answer keeps the row of the setting', async () => {
  const [TURNS, BUDGET] = ['Claude turn limit', 'Rules budget (plan check and Start)'];
  const env = { SF_TASK_CHECK_MAX_TURNS: '100', SF_RULES_MAX_BYTES: '409600' };
  const opened = async (selection: Awaited<ReturnType<typeof classic>>): Promise<Record<string, string>> => {
    const page = await openWorkflow(selection);
    // Neither number is on the canvas.
    assert.doesNotMatch(shownText(root(page).querySelector('.wp-railcard')!), /turn limit|409,600|49,152|Rules budget/i);
    stepButton(page, 'plan:task_check').click();
    return settingRows(page);
  };
  const numbers = ['planning:', '  rules_max_bytes: 409600', '  task_check: {claude: {max_turns: 100}}'];
  for (const [given, overlay, turns, budget] of [
    [{}, [], '30 · the factory\'s own (SF_TASK_CHECK_MAX_TURNS is not set)', '49,152 bytes · the factory\'s own (SF_RULES_MAX_BYTES is not set)'],
    [env, [], '100 · set for the whole factory (SF_TASK_CHECK_MAX_TURNS)', '409,600 bytes · set for the whole factory (SF_RULES_MAX_BYTES)'],
    [{ SF_TASK_CHECK_MAX_TURNS: '9', SF_RULES_MAX_BYTES: '9' }, numbers, '100 · set for this workspace', '409,600 bytes · set for this workspace'],
  ] as const) {
    const rows = await opened(await classic('app', given, [...overlay]));
    assert.deepEqual([rows[TURNS], rows[BUDGET]], [turns, budget]);
    const names = Object.keys(rows);
    assert.deepEqual(names.slice(names.indexOf('Claude model'), names.indexOf('Check needed')), ['Claude model', 'Claude effort', TURNS, 'Codex model', 'Codex effort', BUDGET]);
    assert.ok(names.every((name) => name !== 'SF_TASK_CHECK_MAX_TURNS' && name !== 'SF_RULES_MAX_BYTES'));
  }
  const shared = await classic('app', {}, numbers);
  const policy = shared.planning!.stages.find((stage) => stage.id === 'task_check')!.policy!;
  policy.claude.max_turns.from = 'shared';
  policy.rules_max_bytes.from = 'shared';
  const common = await opened(shared);
  assert.deepEqual([common[TURNS], common[BUDGET]], ['100 · from the shared settings', '409,600 bytes · from the shared settings']);

  // Codex alone.
  const alone = await opened(await classic('app', {}, ['planning:', '  task_check: {executor: codex}']));
  assert.deepEqual([alone[TURNS], alone[BUDGET]], ['30 · the factory\'s own (SF_TASK_CHECK_MAX_TURNS is not set)Not used: only Codex checks.', '49,152 bytes · the factory\'s own (SF_RULES_MAX_BYTES is not set)']);

  // An older answer.
  const older = await classic('app', env) as unknown as { planning: { stages: Array<{ policy: { claude: { max_turns?: unknown }; rules_max_bytes?: unknown } | null }> } };
  for (const { policy: old } of older.planning.stages) {
    delete old?.claude.max_turns;
    delete old?.rules_max_bytes;
  }
  const before = await opened(older as unknown as Awaited<ReturnType<typeof classic>>);
  assert.deepEqual([before[TURNS], before[BUDGET], before.SF_TASK_CHECK_MAX_TURNS], [undefined, undefined, '100 (SF_TASK_CHECK_MAX_TURNS, environment)']);
});

// A step's rows between Effort and what the step itself declares, in their order: its action's
// settings and its limits, a name that comes twice twice.
const DECLARED = ['Time limit', 'Session', 'Escalation', 'Skills', 'What it finds', 'Principles', 'Budget', 'Quality floor', 'Optional', 'Enabled'];
const REVIEWS = ['Which Tasks', 'When it runs in full', 'More paths that make it full', 'More sensitive paths'];
function namedRows(page: Page, key: string): Array<readonly [name: string, text: string]> {
  stepButton(page, key).click();
  const cells = partOf(page, 'Settings')!.querySelectorAll('dt, dd').map((node) => node.textContent);
  return cells.flatMap((name, index) => (index % 2 === 0 ? [[name, cells[index + 1]!] as const] : []));
}
const actionRows = (page: Page, key: string): string[] =>
  namedRows(page, key).filter(([name]) => name !== 'Model' && name !== 'Effort' && ![...DECLARED, ...REVIEWS].includes(name)).map(([name, text]) => `${name}|${text}`);
// Its rows from the first one of the reviews to its last row, whatever that is; none without one.
function reviewRows(page: Page, key: string): string[] {
  const all = namedRows(page, key);
  const first = all.findIndex(([name]) => REVIEWS.includes(name));
  return first === -1 ? [] : all.slice(first).map(([name, text]) => `${name}|${text}`);
}
type Classic = Awaited<ReturnType<typeof classic>>;
// A legacy response with engine-keyed settings and a workspace engine field.
function ofTwoEngines(selection: Classic, engine: string): Record<string, unknown> {
  const twice = <T>(value: T): { classic: T; workflow: T } => ({ classic: value, workflow: value });
  return {
    ...answer({
      ...selection, job_limits: twice(selection.job_limits), job_reviews: twice(selection.job_reviews),
      nodes: selection.nodes.map((node) => (node.type === 'step' && node.launch_settings !== null ? { ...node, launch_settings: twice(node.launch_settings) } : node)),
    }),
    form: { ...FORM, engine }, can_edit_overlay: true,
  };
}

test('workflow client: a step\'s limits by its action: each once, in the place of its setting\'s row, with its number and who set it: the workspace\'s file, the shared one, the environment, nobody', async () => {
  const [TURNS, CONTINUES, ROUNDS, BUDGET, HUNG, LINES, FILES] = ['Turn limit', 'Continues after the turn limit', 'Rounds without progress', 'Token budget', 'Hung command', 'Quick fix without a review, changed lines', 'Quick fix without a review, files'];
  const files = ['limits:', '  implementer_max_turns: 3000', '  implementer_turn_limit_continues: 0', '  review_max_turns: 90', '  stalled_review_rounds: 6', '  stalled_gate_rounds: 9', '  gate_token_budget: {tokens_per_block: 7000000, changed_lines_per_block: 300}', '  quick_fix_max_lines: 1500', '  quick_fix_max_files: 6', '  tool_stall_minutes: 25'];
  const env = { SF_MAX_TURNS: '3000', SF_TURN_LIMIT_CONTINUES: '0', SF_REVIEW_MAX_TURNS: '90', SF_MAX_ITERATIONS: '6', SF_GATE_MAX_ROUNDS: '9', SF_GATE_MAX_TOKENS: '7000000', SF_QUICK_FIX_MAX_LINES: '1500', SF_QUICK_FIX_MAX_FILES: '6', SF_TOOL_STALL_MIN: '25' };
  const set = { turns: '3,000', continues: '0', review: '90', rounds: '6', gate: '9', budget: '7,000,000 tokens for every started 300 changed lines', lines: 'at most 1,500', files: 'at most 6', hung: 'ended after 25 minutes with no process running' };
  const factory = { turns: '150', continues: '1', review: '60', rounds: '3', gate: '5', budget: '5,000,000 tokens for every started 2,000 changed lines', lines: 'at most 30', files: 'at most 2', hung: 'ended after 10 minutes with no process running' };
  // The answer of the shared file's limits: the same numbers, each from that file (test/workflow-shared-page.test.ts reads one from the disk).
  const shared = await classic('app', {}, files);
  Object.values(shared.job_limits).forEach((limit) => { limit.from = 'shared'; });
  // The design review's row: its setting's, as every action's setting is said.
  const [ofEnv, ofFactory] = ['90 (SF_REVIEW_MAX_TURNS, environment)', '60 (SF_REVIEW_MAX_TURNS, default)'];
  for (const [selection, numbers, words, design] of [
    [await classic('app', env, files), set, () => 'set for this workspace', ofEnv],
    [shared, set, () => 'from the shared settings', ofFactory],
    [await classic('app', env), { ...set, budget: '7,000,000 tokens for every started 2,000 changed lines' }, (name: string) => `set for the whole factory (${name})`, ofEnv],
    [await classic('app', { SF_MAX_ITERATIONS: '' }), factory, (name: string) => `the factory's own (${name} is not set)`, ofFactory],
  ] as Array<[Classic, typeof set, (name: string) => string, string]>) {
    const page = await openWorkflow(selection);
    const turns = [`${TURNS}|${numbers.turns} · ${words('SF_MAX_TURNS')}`, `${CONTINUES}|${numbers.continues} · ${words('SF_TURN_LIMIT_CONTINUES')}`];
    const review = `${TURNS}|${numbers.review} · ${words('SF_REVIEW_MAX_TURNS')}`;
    const hung = `${HUNG}|${numbers.hung} · ${words('SF_TOOL_STALL_MIN')}`;
    assert.deepEqual([actionRows(page, 'implement'), actionRows(page, 'mr_text')], [[...turns, hung], [...turns, hung]]);
    assert.deepEqual(actionRows(page, 'fix'), [
      ...turns, `${ROUNDS}|${numbers.rounds} · ${words('SF_MAX_ITERATIONS')}`, hung,
      `${LINES}|${numbers.lines} · ${words('SF_QUICK_FIX_MAX_LINES')}`, `${FILES}|${numbers.files} · ${words('SF_QUICK_FIX_MAX_FILES')}`, 'Fix session|resume (SF_FIX_SESSION, default)',
    ]);
    assert.deepEqual([actionRows(page, 'claude_review'), actionRows(page, 'simplify')], [[review], [review]]);
    assert.deepEqual(actionRows(page, 'last_review'), [review, 'Last review skill|not set (last_review_skill, default)']);
    assert.deepEqual(actionRows(page, 'codex_gate').slice(-2), [`${BUDGET}|${numbers.budget} · ${words('SF_GATE_MAX_TOKENS')}`, `${ROUNDS}|${numbers.gate} · ${words('SF_GATE_MAX_ROUNDS')}`]);
    // The design review's session takes the setting whatever the file says; a step without a session has no limit.
    assert.deepEqual(actionRows(page, 'design_review'), [`${TURNS}|${design}`]);
    assert.ok(actionRows(page, 'tests').every((row) => ![TURNS, CONTINUES, ROUNDS, BUDGET, HUNG, LINES, FILES].includes(row.split('|')[0]!)));
    // No limit on the canvas but the rounds of a route.
    assert.doesNotMatch(shownText(root(page).querySelector('.wp-railcard')!).replace(/, up to \d+ rounds without progress/, ''), /turn limit|token budget|without progress|hung command|quick fix/i);
  }
  for (const [minutes, words] of [[1, 'ended after 1 minute with no process running'], [0, 'not watched']] as const) {
    const page = await openWorkflow(await classic('app', {}, [`limits: {tool_stall_minutes: ${minutes}}`]));
    assert.deepEqual(['implement', 'fix', 'mr_text'].map((key) => actionRows(page, key).filter((row) => row.startsWith(`${HUNG}|`))), Array(3).fill([`${HUNG}|${words} · set for this workspace`]));
  }
});

test('workflow client: the limits go by the action\'s handler, not by a step\'s name: an added step with the action skill, and actions that bind the settings in part, elsewhere or not at all', async () => {
  const template = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  const project = (lines: string[], settings: NodeJS.ProcessEnv = {}): Classic => projectWorkflowView('app', buildWorkflow('classic', template, { workspace: 'app', text: ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n') }), { read_checkout: '/srv/app' }, loadConfig({ HOME: '/srv/home', ...settings }));
  const skill = ['insert_after:', '  - after: implement', '    step: {id: own_look, executor: claude, action: skill, skills: [look], findings: fix}'];
  const added = await openWorkflow(project([...skill, 'limits: {review_max_turns: 12}']));
  assert.deepEqual(actionRows(added, 'own_look'), ['Turn limit|12 · set for this workspace']);

  const [turns, continues, rounds] = [
    'Turn limit|150 · the factory\'s own (SF_MAX_TURNS is not set)', 'Continues after the turn limit|1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)', 'Rounds without progress|3 · the factory\'s own (SF_MAX_ITERATIONS is not set)',
  ];
  // The three no setting of the action is bound for, always after the last of those that are.
  const more = [
    'Hung command|ended after 10 minutes with no process running · the factory\'s own (SF_TOOL_STALL_MIN is not set)',
    'Quick fix without a review, changed lines|at most 30 · the factory\'s own (SF_QUICK_FIX_MAX_LINES is not set)', 'Quick fix without a review, files|at most 2 · the factory\'s own (SF_QUICK_FIX_MAX_FILES is not set)',
  ];
  const bound = (selection: Classic, handler: string, settings: Array<[string, string]>): Classic => ({
    ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' && node.action_handler === handler ? { ...node, action_settings: settings.map(([field, setting]) => ({ field, setting })) } : node)),
  });
  const plain = project([]);
  for (const [settings, expected] of [
    // None of its limits' settings: at the end of the action's.
    [[['session', 'SF_FIX_SESSION']], ['Fix session|resume (SF_FIX_SESSION, default)', turns, continues, rounds, ...more]],
    [[], [turns, continues, rounds, ...more]],
    // One of them: the others right after it.
    [[['turn_limit_continues', 'SF_TURN_LIMIT_CONTINUES'], ['session', 'SF_FIX_SESSION']], [continues, turns, rounds, ...more, 'Fix session|resume (SF_FIX_SESSION, default)']],
    // The rounds bound too, before the turns: each in its setting's place.
    [[['rounds', 'SF_MAX_ITERATIONS'], ['session', 'SF_FIX_SESSION'], ['max_turns', 'SF_MAX_TURNS']], [rounds, 'Fix session|resume (SF_FIX_SESSION, default)', turns, continues, ...more]],
    // The reviewers' setting as its turn limit, which its session never takes.
    [[['max_turns', 'SF_REVIEW_MAX_TURNS'], ['session', 'SF_FIX_SESSION']], ['Fix session|resume (SF_FIX_SESSION, default)', turns, continues, rounds, ...more]],
    // One setting twice.
    [[['max_turns', 'SF_MAX_TURNS'], ['more_turns', 'SF_MAX_TURNS']], [turns, continues, rounds, ...more]],
  ] as Array<[Array<[string, string]>, string[]]>) {
    assert.deepEqual(actionRows(await openWorkflow(bound(plain, 'fix', settings)), 'fix'), expected, JSON.stringify(settings));
  }
});

test('workflow client: an answer without job_limits shows the settings\' rows and the route\'s resolved cap, and one whose job_limits does not know a limit leaves its row out; a route\'s number is its resolved cap, on a return and forward', async () => {
  const selection = await classic('app', { SF_MAX_TURNS: '80', SF_TOOL_STALL_MIN: '0' }, ['limits: {implementer_max_turns: 300, stalled_review_rounds: 2, stalled_gate_rounds: 9, quick_fix_max_lines: 60, tool_stall_minutes: 25}']);
  const { job_limits: jobLimits, ...older } = selection;
  // As a server that knows the first six alone answers.
  const knowsSix = { ...selection, job_limits: Object.fromEntries(Object.entries(jobLimits).slice(0, 6)) };
  assert.deepEqual(actionRows(await openWorkflow(knowsSix), 'fix'), [
    'Turn limit|300 · set for this workspace', 'Continues after the turn limit|1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)',
    'Rounds without progress|2 · set for this workspace', 'Fix session|resume (SF_FIX_SESSION, default)',
  ]);
  const route = (page: Page, id = 'review_fix'): string => labels(page).find(([routes]) => routes.split(' ').includes(id))![1];
  const before = await openWorkflow(older);
  assert.deepEqual(actionRows(before, 'fix'), ['Turn limit|80 (SF_MAX_TURNS, environment)', 'Continues after the turn limit|1 (SF_TURN_LIMIT_CONTINUES, default)', 'Fix session|resume (SF_FIX_SESSION, default)']);
  assert.deepEqual(actionRows(before, 'codex_gate').slice(-2), ['Tokens per 2000 changed lines|5000000 (SF_GATE_MAX_TOKENS, default)', 'Rounds without progress|5 (SF_GATE_MAX_ROUNDS, default)']);
  assert.equal(route(before), '↺ Findings go back to Fix, up to 2 rounds without progress');
  const full = await openWorkflow(selection);
  assert.deepEqual([route(full), route(full, 'tests_fix')], ['↺ Findings go back to Fix, up to 2 rounds without progress', '↺ A failure goes back to Fix, up to 2 rounds each']);
  // The gate's rounds behind the cap, on a return and on a forward route, which the details alone show.
  const gated = {
    ...selection, transitions: selection.transitions.map((item) => (item.id === 'review_fix' ? { ...item, cap: { setting: 'SF_GATE_MAX_ROUNDS' as const }, resolved_cap: 9 }
      : item.id === 'simplify_failed' ? { ...item, cap: { setting: 'SF_MAX_ITERATIONS' as const }, resolved_cap: 2 } : item)),
  };
  const byItself = (page: Page, key: string): string[] => {
    stepButton(page, key).click();
    return partOf(page, 'By itself')!.querySelectorAll('li').map((node) => node.textContent);
  };
  const page = await openWorkflow(gated);
  assert.deepEqual([route(page), byItself(page, 'claude_review'), byItself(page, 'simplify')], [
    '↺ Findings go back to Fix, up to 9 rounds', ['Findings go back to Fix, up to 9 rounds.'], ['On failure: goes on to Tests and end-to-end, up to 2 rounds.'],
  ]);
});

test('workflow client: an answer that names no engine has a step\'s controls and says what each switched-off step means; no page speaks of an old engine', async () => {
  const off = ['claude_review', 'last_review', 'design_review'];
  const means: Record<string, string> = {
    claude_review: 'Codex alone reviews every change. A Task that asks for the Claude review does not start.',
    codex_gate: 'Claude alone reviews every change. A Task that asks for the Codex gate does not start.',
    last_review: 'Nobody reads the finished change once more before the commit.',
    design_review: 'A Task that claims a redesign or a nontrivial change does not start without a waiver.',
  };
  for (const steps of [off, ['codex_gate']]) {
    const page = await openPage('#workflow');
    const selection = await classic('app', GATED, ['steps:', ...steps.map((id) => `  ${id}: {enabled: false}`)]);
    reads(page).at(-1)!.respond(200, { ...answer(selection), form: FORM, can_edit_overlay: true });
    await page.flush();
    for (const id of steps) {
      stepButton(page, id).click();
      assert.deepEqual([offered(page, `steps.${id}.enabled`), settingRows(page).Enabled!.includes(means[id]!)], [['On', 'Off*'], true], id);
      assert.ok(offered(page, `steps.${id}.effort`).length > 0, id);
      assert.doesNotMatch(root(page).textContent, /(?:old|classic) engine/i);
    }
  }
});

test('workflow client: an older server\'s answer, with its values once for each of two engines, draws the rail and every step\'s details; a limit and a review have no row, and Model and Effort show the settings that the step\'s action binds', async () => {
  const selection = await classic('app', { ...GATED, SF_REVIEW_MODEL: 'review-model', SF_REVIEW_EFFORT: 'xhigh', SF_CODEX_MODEL: 'gate-model', SF_CODEX_EFFORT: 'low' });
  const { job_limits: _limits, job_reviews: _reviews, ...without } = selection;
  const bare = await openPage('#workflow');
  reads(bare).at(-1)!.respond(200, { ...answer(without), form: FORM, can_edit_overlay: true });
  await bare.flush();
  for (const engine of ['classic', 'workflow']) {
    const page = await openPage('#workflow');
    reads(page).at(-1)!.respond(200, ofTwoEngines(selection, engine));
    await page.flush();
    assert.ok(root(page).querySelector('.wp-railcard') !== null, engine);
    assert.deepEqual([railKeys(page), labels(page)], [railKeys(bare), labels(bare)], engine);
    for (const key of railKeys(page)) {
      stepButton(page, key).click();
      stepButton(bare, key).click();
      assert.deepEqual([detailsTitle(page), settingRows(page)], [detailsTitle(bare), settingRows(bare)], `${engine} ${key}`);
      assert.doesNotMatch(root(page).textContent, /(?:old|classic) engine|undefined|NaN|\[object/i, key);
    }
    assert.deepEqual(['claude_review', 'codex_gate', 'handover'].flatMap((key) => reviewRows(page, key)), [], engine);
    // The words that only a limit's row has: who set it, in place of the setting's source.
    assert.ok(['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review'].every((key) => actionRows(page, key).every((row) => !/ · |^Hung command|^Quick fix/.test(row))), engine);
    const launch = (key: string): unknown[] => {
      stepButton(page, key).click();
      return [settingRows(page).Model, settingRows(page).Effort].map((text) => text?.match(/^(\S+(?: \S+)*? · set for the whole factory \(SF_\w+\))/)?.[1]);
    };
    assert.deepEqual([launch('implement')[0], launch('claude_review'), launch('codex_gate')], [
      'Opus 5.5 · set for the whole factory (SF_MODEL)',
      ['review-model · set for the whole factory (SF_REVIEW_MODEL)', 'xhigh · set for the whole factory (SF_REVIEW_EFFORT)'],
      ['gate-model · set for the whole factory (SF_CODEX_MODEL)', 'low · set for the whole factory (SF_CODEX_EFFORT)'],
    ], engine);
  }
});

// The Codex gate on, by an executable file.
const GATED = { SF_CODEX: process.execPath };
const [TASKS, FULL, FULL_PATHS, SENSITIVE] = REVIEWS as [string, string, string, string];
const TICKET = 'only a Task that asks for it (review: claude)';
const ALWAYS = 'every Task but one that asks for Codex alone (review: codex)';
const EVERY = 'every Task, because the Codex gate is off';
const BY_RISK = 'by the risk of the change, and always where it reviews alone';

test('workflow client: who reviews and how closely, as the last rows of the Claude review, the Codex gate and the hand-over: each text with each origin, no control and no place in the file, and in no other step', async () => {
  const files = ['reviews:', '  claude_review: always', '  gate_level: full', '  gate_full_paths: [migrations/**, src/billing/**]', '  sensitive_paths: [src/keys/**]'];
  const others = ['reviews:', '  claude_review: ticket', '  gate_level: auto', '  gate_full_paths: []', '  sensitive_paths: []'];
  const env = { ...GATED, SF_CLAUDE_REVIEW: 'always', SF_GATE_LEVEL: 'full', SF_GATE_FULL_PATHS: 'migrations/**,src/billing/**', SF_SENSITIVE_PATHS: 'src/keys/**' };
  const set = [ALWAYS, 'always', 'migrations/**, src/billing/**', 'src/keys/**'];
  const unset = [TICKET, BY_RISK, 'none', 'none'];
  const factory = (name: string): string => `set for the whole factory (${name})`;
  const nobody = (name: string): string => `the factory's own (${name} is not set)`;
  for (const [selection, texts, words] of [
    [await classic('app', GATED, files), set, () => 'set for this workspace'],
    [await classic('app', env, others), unset, () => 'set for this workspace'],
    [await classic('app', GATED, [], files), set, () => 'from the shared settings'],
    [await classic('app', env, [], others), unset, () => 'from the shared settings'],
    [await classic('app', env), set, factory],
    [await classic('app', { ...GATED, SF_CLAUDE_REVIEW: 'ticket', SF_GATE_LEVEL: 'auto' }), unset, (name: string) => (name === 'SF_CLAUDE_REVIEW' || name === 'SF_GATE_LEVEL' ? factory(name) : nobody(name))],
    [await classic('app', GATED), unset, nobody],
  ] as Array<[Classic, string[], (name: string) => string]>) {
    const page = await openWorkflow(selection);
    const sensitive = `${SENSITIVE}|${texts[3]} · ${words('SF_SENSITIVE_PATHS')}`;
    assert.deepEqual(reviewRows(page, 'claude_review'), [`${TASKS}|${texts[0]} · ${words('SF_CLAUDE_REVIEW')}`]);
    assert.equal(partOf(page, 'Settings')!.querySelectorAll('dt').at(-1)!.dataset.at, undefined);
    assert.deepEqual(reviewRows(page, 'codex_gate'), [`${FULL}|${texts[1]} · ${words('SF_GATE_LEVEL')}`, `${FULL_PATHS}|${texts[2]} · ${words('SF_GATE_FULL_PATHS')}`, sensitive]);
    assert.deepEqual(reviewRows(page, 'handover'), [sensitive]);
    for (const node of selection.nodes) {
      if (node.type === 'step' && !['claude_review', 'codex_gate', 'handover'].includes(node.id) && root(page).querySelectorAll('button').some((each) => each.dataset.wfstep === node.id)) {
        assert.deepEqual(reviewRows(page, node.id), [], node.id);
      }
    }
  }
  // The settings of all workspaces, on their own page.
  const all = await openPage('#workflow?ws=_shared');
  reads(all)[0]!.respond(200, answer(await classic('_shared', GATED, files)));
  await all.flush();
  assert.deepEqual([...reviewRows(all, 'claude_review'), ...reviewRows(all, 'codex_gate')], [
    `${TASKS}|${ALWAYS} · set for all workspaces`, `${FULL}|always · set for all workspaces`, `${FULL_PATHS}|migrations/**, src/billing/** · set for all workspaces`, `${SENSITIVE}|src/keys/** · set for all workspaces`,
  ]);
});

test('workflow client: "Which Tasks" says why alone where the gate is off, by the setting or by the workflow; the row is gone where the workflow turns the Claude review off', async () => {
  const off = await openWorkflow(await classic('app', { SF_GATE: 'off', SF_CLAUDE_REVIEW: 'always' }));
  assert.deepEqual(reviewRows(off, 'claude_review'), [`${TASKS}|${EVERY}`]);
  const gateOff = await classic('app', GATED, ['steps: {codex_gate: {enabled: false}}', 'reviews: {claude_review: ticket}']);
  assert.deepEqual(reviewRows(await openWorkflow(gateOff), 'claude_review'), [`${TASKS}|${EVERY}`]);

  const claudeOff = await classic('app', GATED, ['steps: {claude_review: {enabled: false}}', 'reviews: {claude_review: always, gate_level: full, gate_full_paths: [a/**], sensitive_paths: [b/**]}']);
  const page = await openWorkflow(claudeOff);
  assert.deepEqual(reviewRows(page, 'claude_review'), []);
  assert.match(settingRows(page).Enabled!, /^off · set for this workspace\s*Codex alone reviews every change\./);
  assert.equal(reviewRows(page, 'codex_gate')[0], `${FULL}|always · set for this workspace`);
});

test('workflow client: the rows of the reviews go by the action\'s handler, not by a step\'s ID or label; a setting of theirs that an action binds has no second row; an older answer without job_reviews has none of them', async () => {
  const selection = await classic('app', { ...GATED, SF_GATE_LEVEL: 'full' });
  // The loader refuses such a step, so the client gets it as an answer: another ID and action, the same handler.
  const renamed = { ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' && node.id === 'claude_review' ? { ...node, id: 'second_look', action: 'second_look' } : node)) };
  assert.deepEqual(reviewRows(await openWorkflow(renamed), 'second_look'), [`${TASKS}|${TICKET} · the factory's own (SF_CLAUDE_REVIEW is not set)`]);
  // A step of the name with another handler has none.
  const other = { ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' && node.id === 'claude_review' ? { ...node, action_handler: 'skill' } : node)) };
  assert.deepEqual(reviewRows(await openWorkflow(other), 'claude_review'), []);

  // The gate's action binds one of the four; the server then has its row, only as set.
  const actions = ['bindings:', '  actions:', '    codex_gate: {executor: codex, handler: codex_gate, settings: {level: SF_GATE_LEVEL, max_rounds: SF_GATE_MAX_ROUNDS}}'];
  const bound = await classic('app', { ...GATED, SF_GATE_LEVEL: 'full' }, actions);
  assert.deepEqual(bound.settings.find(({ name }) => name === 'SF_GATE_LEVEL'), { name: 'SF_GATE_LEVEL', value: 'set', source: 'environment' });
  const page = await openWorkflow(bound);
  assert.deepEqual(namedRows(page, 'codex_gate').filter(([, text]) => text.includes('SF_GATE_LEVEL')), [[FULL, 'always · set for the whole factory (SF_GATE_LEVEL)']]);
  assert.ok(actionRows(page, 'codex_gate').every((row) => row.startsWith('Token budget|') || row.startsWith('Rounds without progress|')));

  const { job_reviews: _reviews, ...older } = selection;
  const before = await openWorkflow(older);
  assert.deepEqual(['claude_review', 'codex_gate', 'handover'].flatMap((key) => reviewRows(before, key)), []);
});

test('workflow client: the details\' Model and Effort say each value and where it comes from: the step, its setting, Codex\'s config.toml at its top level or in a profile, else the agent\'s default, for a step, the plan check and the plan revision', async () => {
  const pair = (page: Page, key: string, names = ['Model', 'Effort']) => {
    stepButton(page, key).click();
    return names.map((name) => settingRows(page)[name]);
  };
  const codexNames = ['Codex model', 'Codex effort'];
  // The default rule may ask Codex too, so no row of the plan check says that nothing uses it.
  const bare = await classic('app', { SF_MODEL: '', SF_TASK_CHECK_CODEX: 'auto' });
  const model = 'SF_CODEX_MODEL is not set';
  const effort = 'SF_CODEX_EFFORT is not set';
  // Codex's three cases, alike in the gate, the plan check and the plan revision.
  const cases: Array<[CodexDefaults | undefined, string[]]> = [
    [codexOf('gpt-6.3-astra', 'high'), [`gpt-6.3-astra (Codex's config.toml; ${model})`, `high (Codex's config.toml; ${effort})`]],
    [codexOf('gpt-6.3-astra', 'high', 'work'), [`gpt-6.3-astra (Codex's config.toml, profile work; ${model})`, `high (Codex's config.toml, profile work; ${effort})`]],
    [codexOf(null, null), [`Codex default (${model})`, `Codex default (${effort})`]],
    [undefined, [`Codex default (${model})`, `Codex default (${effort})`]],
  ];
  for (const [codex, expected] of cases) {
    const page = await openWorkflow(bare, codex);
    assert.deepEqual([pair(page, 'codex_gate'), pair(page, 'plan:task_check', codexNames), pair(page, 'plan:plan_revision', codexNames)], [expected, expected, expected]);
    // Claude's steps never take Codex's values: with a setting, and without one for the effort.
    assert.deepEqual(pair(page, 'implement'), ['Claude Code default (SF_MODEL is not set)', 'Claude Code default']);
    assert.deepEqual(pair(page, 'claude_review'), ['Claude Code default (SF_REVIEW_MODEL is not set)', 'high · the factory\'s own (SF_REVIEW_EFFORT is not set)']);
    // The plan check's Claude rows say the same.
    assert.deepEqual(pair(page, 'plan:task_check', ['Claude model', 'Claude effort']), pair(page, 'claude_review'));
  }
  // A Claude effort setting without a value, by its name.
  const unset = { ...bare, settings: bare.settings.map((setting) => (setting.name === 'SF_REVIEW_EFFORT' ? { ...setting, value: null } : setting)) };
  assert.equal(pair(await openWorkflow(unset), 'simplify')[1], 'Claude Code default (SF_REVIEW_EFFORT is not set)');

  // Steps whose actions bind no setting: Codex's three cases, and Claude's default.
  const plain = appSelection();
  plain.nodes.push(stepNode('second', 'job', { executor: 'codex', executor_handler: 'codex' }));
  for (const [codex, expected] of [
    [codexOf('gpt-6.3-astra', 'high'), ['gpt-6.3-astra (Codex\'s config.toml)', 'high (Codex\'s config.toml)']],
    [codexOf('gpt-6.3-astra', 'high', 'work'), ['gpt-6.3-astra (Codex\'s config.toml, profile work)', 'high (Codex\'s config.toml, profile work)']],
    [codexOf(null, null), ['Codex default', 'Codex default']],
  ] as const) {
    const page = await openWorkflow(plain, codex);
    assert.deepEqual([pair(page, 'second'), pair(page, 'implement')], [expected, ['Claude Code default', 'Claude Code default']]);
  }

  // The environment's values, then the workflow file's over them.
  const env = { SF_MODEL: 'claude-opus-5-6[1m]', SF_CODEX_MODEL: 'gpt-env', SF_CODEX_EFFORT: 'low', SF_REVIEW_EFFORT: 'xhigh', SF_TASK_CHECK_CODEX: 'auto' };
  const codexOwn = codexOf('gpt-6.3-astra', 'high');
  const set = await openWorkflow(await classic('app', env), codexOwn);
  assert.deepEqual([pair(set, 'implement')[0], pair(set, 'claude_review')[1], pair(set, 'codex_gate')], ['Opus 5.6 [1m] · set for the whole factory (SF_MODEL)', 'xhigh · set for the whole factory (SF_REVIEW_EFFORT)', ['gpt-env · set for the whole factory (SF_CODEX_MODEL)', 'low · set for the whole factory (SF_CODEX_EFFORT)']]);
  const inherited = pair(set, 'codex_gate');
  assert.deepEqual([pair(set, 'plan:task_check', codexNames), pair(set, 'plan:plan_revision', codexNames)], [inherited, inherited]);
  const file = await openWorkflow(await classic('app', env, [
    'planning:', '  task_check: {codex: {model: gpt-file, effort: medium}}', '  plan_revision: {model: gpt-file, effort: medium}', 'steps:', '  codex_gate: {model: gpt-file, effort: medium}',
  ]), codexOwn);
  assert.deepEqual([pair(file, 'codex_gate'), pair(file, 'plan:task_check', codexNames), pair(file, 'plan:plan_revision', codexNames)], Array(3).fill(['gpt-file · set for this workspace', 'medium · set for this workspace']));
});

test('workflow client: a value on the rail leads to its row in the details, scrolled into view, with the focus on the row while it has no control; only the own file\'s value is "only here"; one choices lacks is text; the arrow keys go from name to name; without can_edit_overlay, form or choices no row has a control', async () => {
  const selection = await classic('app', {}, ['steps:', '  design_review: {enabled: true}', '  implement: {effort: low}']);
  const open = async (given: Record<string, unknown>): Promise<Page> => {
    const page = await openPage('#workflow');
    reads(page).at(-1)!.respond(200, { ...answer(selection), form: FORM, can_edit_overlay: true, ...given });
    await page.flush();
    return page;
  };
  const page = await open({ can_edit_overlay: false });
  const model = valueButton(page, 'steps.implement.model')!;
  assert.deepEqual([model.dataset.wfstep, model.getAttribute('aria-pressed'), model.textContent, valueButton(page, 'steps.implement.effort')!.textContent], [undefined, null, 'Model Opus 5.5', 'Effort low only here']);
  // The shared file's value is not the workspace's own.
  const shared = structuredClone(selection);
  Object.assign(shared.nodes.find((node) => node.id === 'implement')!, { effort_in: 'shared' });
  shared.choices!['steps.implement.effort']!.own = false;
  assert.equal(valueButton(await open({ selection: shared }), 'steps.implement.effort')!.textContent, 'Effort low');
  // Design review's model: text in the same words.
  assert.deepEqual([valueButton(page, 'steps.design_review.model') === undefined, pairs(rowOf(page, 'design_review'))], [true,['Model|Claude Code default', 'Effort|high']]);
  for (const [at, title] of [['steps.implement.model', 'Implement'], ['steps.fix.effort', 'Fix'], ['steps.codex_gate.effort', 'Codex gate'], ['planning.task_check.claude.effort', 'Plan check'], ['planning.plan_revision.model', 'Plan revision']] as const) {
    valueButton(page, at)!.click();
    const row = inspector(page).querySelectorAll('dd').find((node) => node.dataset.wf === `row:${at}`)!;
    assert.deepEqual([detailsTitle(page), page.document.activeElement === row, row.getAttribute('tabindex'), row.scrolledIntoView], [title, true, '-1', 1], at);
  }
  // From a name to the next name, past the values' buttons.
  stepButton(page, 'implement').focus();
  page.key('ArrowDown');
  assert.equal(page.document.activeElement?.dataset.wfstep, 'fix');

  for (const given of [{ can_edit_overlay: false }, { form: undefined }, { selection: { ...selection, choices: undefined } }]) {
    const shown = await open(given);
    for (const key of ['implement', 'design_review', 'plan:task_check', 'plan:plan_revision']) {
      stepButton(shown, key).click();
      assert.equal(inspector(shown).querySelectorAll('dd button, dd input').length, 0, `${key} ${Object.keys(given)[0]}`);
    }
  }
  // An older server's answer: the same words, as text.
  const older = await open({ selection: { ...selection, choices: undefined } });
  assert.deepEqual([valueButton(older, 'steps.implement.model') === undefined, pairs(rowOf(older, 'implement'))], [true,['Model|Opus 5.5', 'Effort|low']]);
  const full = await open({});
  stepButton(full, 'implement').click();
  assert.ok(inspector(full).querySelectorAll('dd button').length > 0);
});

// The form's part of an answer.
const FORM = { models: { claude: ['claude-opus-5-6[1m]'], codex: [] }, efforts: { claude: ['low', 'high'], codex: ['low'] } };
// The buttons of a value's group in the details, the pressed one marked by a star.
const offered = (page: Page, at: string): string[] => inspector(page).querySelectorAll('dd button').filter((node) => node.dataset.wf?.startsWith(`fm:${at}=`) === true)
  .map((node) => `${node.textContent}${node.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);

test('workflow client: the switches, who checks and the rounds as buttons, none pressed under the default rule or without rounds; an answer whose choices lack them shows the same rows without a control', async () => {
  const selection = await classic('web');
  const open = async (choices: unknown): Promise<Page> => {
    const page = await openPage('#workflow');
    reads(page).at(-1)!.respond(200, { ...answer({ ...selection, choices }), form: FORM, can_edit_overlay: true });
    await page.flush();
    return page;
  };
  const full = await open(selection.choices);
  const older = await open(Object.fromEntries(Object.entries(selection.choices!).filter(([, choice]) => choice.values === undefined)));
  for (const [key, at, row, text, buttons] of [
    ['simplify', 'steps.simplify.enabled', 'Enabled', 'off · the factory\'s own (SF_SIMPLIFY is not set)', ['On', 'Off*']],
    ['handover', 'steps.handover.enabled', 'Enabled', 'on · the factory\'s own', ['On*', 'Off']],
    ['plan:task_check', 'planning.task_check.enabled', 'Automatic checks in this workspace', undefined, ['On*', 'Off']],
    ['plan:task_check', 'planning.task_check.executor', 'Who checks', undefined, ['Claude alone', 'Codex alone', 'Claude and Codex']],
    ['plan:plan_revision', 'planning.plan_revision.enabled', 'Revision in this workspace', undefined, ['On', 'Off*']],
    ['plan:plan_revision', 'planning.plan_revision.rounds', 'Rounds', undefined, ['1', '2', '3', '4', '5']],
  ] as const) {
    stepButton(full, key).click();
    assert.deepEqual(offered(full, at), buttons, at);
    const cell = inspector(full).querySelectorAll('dd').find((node) => node.dataset.wf === `row:${at}`)!;
    // An effort's control: one group with the row's name.
    assert.deepEqual([cell.querySelectorAll('.seg2').length, cell.querySelector('.seg2')!.getAttribute('aria-label'), cell.querySelectorAll('input').length], [1, row, 0], at);
    stepButton(older, key).click();
    assert.equal(settingRows(older)[row], cell.querySelector('.wf-value')!.textContent, at);
    assert.ok(text === undefined || settingRows(older)[row] === text, settingRows(older)[row]);
    assert.deepEqual(offered(older, at), [], at);
  }
  // The answer still has the other values: they keep their controls.
  assert.ok(offered(older, 'planning.plan_revision.effort').length > 0);
  // What a switch takes away goes by the step's action, not by its name.
  const renamed = await openPage('#workflow');
  const off = { optional: true, enabled: false, enabled_in: 'overlay' };
  const nodes = [groupNode('job', 'sequential', null), stepNode('second_look', 'job', { ...off, action_handler: 'claude_review' }), stepNode('codex_gate', 'job', { ...off, action_handler: 'simplify' })];
  reads(renamed).at(-1)!.respond(200, { ...answer({ ...webSelection(), nodes }), form: FORM, can_edit_overlay: false });
  await renamed.flush();
  stepButton(renamed, 'second_look').click();
  assert.equal(settingRows(renamed).Enabled, 'off · set for this workspaceCodex alone reviews every change. A Task that asks for the Claude review does not start.');
  stepButton(renamed, 'codex_gate').click();
  assert.equal(settingRows(renamed).Enabled, 'off · set for this workspace');
  // An answer from before the files were named says on or off, without who set it, and what off means.
  const before = await openWorkflow({ ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' ? { ...node, enabled_in: undefined, added_in: undefined } : node)) });
  stepButton(before, 'design_review').click();
  assert.equal(settingRows(before).Enabled, 'offA Task that claims a redesign or a nontrivial change does not start without a waiver.');
});

test('workflow client: whether Simplify runs and who decides: the workspace\'s file, the shared one, the setting in the environment or nobody; where it does not run the rail shows it grey, without its model and effort; the bar\'s line names no setting; an answer without the setting as before', async () => {
  const lines = (enabled: boolean): string[] => ['steps:', `  simplify: {enabled: ${enabled}}`];
  const read = async (page: Page): Promise<{ row: string; off: string[]; grey: boolean; facts: number }> => {
    stepButton(page, 'simplify').click();
    const row = rowOf(page, 'simplify');
    return { row: settingRows(page).Enabled!, off: row.querySelectorAll('.wp-offtag').map((tag) => tag.textContent), grey: row.classList.contains('wp-off'), facts: pairs(row).length };
  };
  const shows = async (selection: unknown, on: boolean, who: string, off = 'off in this workspace'): Promise<void> => {
    assert.deepEqual(await read(await openWorkflow(selection)), { row: `${on ? 'on' : 'off'}${who}`, off: on ? [] : [off], grey: !on, facts: on ? 2 : 0 }, `${on}${who}`);
  };
  for (const on of [true, false]) {
    const against = { SF_SIMPLIFY: on ? 'off' : 'on' };
    await shows(await classic('app', against, lines(on)), on, ' · set for this workspace');
    await shows(await classic('app', against, [], lines(on)), on, ' · from the shared settings');
    await shows(await classic('_shared', against, [], lines(on)), on, ' · set for all workspaces', 'off');
    for (const workspace of ['app', '_shared']) {
      await shows(await classic(workspace, { SF_SIMPLIFY: on ? 'on' : 'off' }), on, ' · set for the whole factory (SF_SIMPLIFY)', workspace === 'app' ? undefined : 'off');
    }
  }
  const nobody = await classic();
  await shows(nobody, false, ' · the factory\'s own (SF_SIMPLIFY is not set)');
  await shows(await classic('_shared'), false, ' · the factory\'s own (SF_SIMPLIFY is not set)', 'off');
  // A source that is not known, and an answer of an older factory, which says on and no setting.
  const simplifyAs = (more: Record<string, unknown>): unknown => ({ ...nobody, nodes: nobody.nodes.map((node) => (node.id === 'simplify' ? { ...node, ...more } : node)) });
  await shows(simplifyAs({ enabled_setting: { name: 'SF_SIMPLIFY', value: 'off', source: null } }), false, ' (SF_SIMPLIFY)');
  await shows(simplifyAs({ enabled: true, enabled_setting: undefined }), true, ' · the factory\'s own');
  // Another step's row names no setting.
  const page = await openWorkflow(await classic('app', { SF_SIMPLIFY: 'on' }));
  stepButton(page, 'handover').click();
  assert.equal(settingRows(page).Enabled, 'on · the factory\'s own');

  // Turned on by its switch: the bar's line, and the button that gives it back.
  const editing = await openPage('#workflow');
  reads(editing).at(-1)!.respond(200, { ...answer(nobody), form: FORM, can_edit_overlay: true });
  await editing.flush();
  stepButton(editing, 'simplify').click();
  let seen = editing.requests.length;
  control(editing, 'fm:steps.simplify.enabled=true')!.click();
  await editing.flush();
  for (; seen < editing.requests.length; seen += 1) {
    const request = editing.requests[seen]!;
    if (request.method === 'GET') {
      request.respond(200, fileOf(null, nobody));
    } else {
      const { content, change } = JSON.parse(request.body!) as { content: string; change?: unknown };
      assert.deepEqual([content, change], [STARTER, { at: 'steps.simplify.enabled', value: true }]);
      const changed = `${content}steps:\n  simplify:\n    enabled: true\n`;
      request.respond(200, { ok: true, result: { ...passes(changed, await classic('app', {}, lines(true))), content: changed } });
    }
    await editing.flush();
  }
  assert.deepEqual(root(editing).querySelectorAll('.fm-bar .fm-changes li').map((node) => node.textContent), ['Simplify, Enabled: off · the factory\'s own → on · set for this workspace']);
  assert.equal(control(editing, 'fm:steps.simplify.enabled:back')!.textContent, 'Use the factory\'s value: off');
  assert.deepEqual([rowOf(editing, 'simplify').classList.contains('wp-off'), pairs(rowOf(editing, 'simplify')).length], [false, 2]);
});

test('workflow client: the rail shows a draft\'s switches, who checks and the rounds: a step turned off grey and without its values, a card "off", the agents that check, the loop\'s rounds; without a button or a mark of their own', async () => {
  const env = { SF_TASK_CHECK_CODEX: 'auto', SF_SIMPLIFY: 'on' };
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, { ...answer(await classic('app', env)), form: FORM, can_edit_overlay: true });
  await page.flush();
  let seen = page.requests.length;
  // A choice clicked, its requests answered as the server would: the text changed, its projection.
  const choose = async (key: string, at: string, value: WorkflowValue): Promise<void> => {
    stepButton(page, key).click();
    control(page, `fm:${at}=${value}`)!.click();
    await page.flush();
    for (; seen < page.requests.length; seen += 1) {
      const request = page.requests[seen]!;
      if (request.method === 'GET') {
        request.respond(200, { content: null, sha256: null, starter: STARTER, check: { valid: true, projection: await classic('app', env), places: workflowPlaces(STARTER) } });
      } else {
        const { content, change } = JSON.parse(request.body!) as { content: string; change?: { at: string; value: WorkflowValue | null } };
        const changed = change === undefined ? { content } : changeWorkflowText(content, change.at, change.value);
        assert.ok('content' in changed);
        const projection = await classic('app', env, changed.content.split('\n').slice(2, -1));
        request.respond(200, { ok: true, result: { valid: true, projection, places: workflowPlaces(changed.content), ...(change === undefined ? {} : { content: changed.content }) } });
      }
      await page.flush();
    }
  };
  const tagged = (node: FakeElement): string[] => node.querySelectorAll('.wp-offtag').map((tag) => tag.textContent);
  const simplify = rowOf(page, 'simplify');
  assert.deepEqual([simplify.classList.contains('wp-off'), tagged(simplify), pairs(simplify).length], [false, [], 2]);
  await choose('simplify', 'steps.simplify.enabled', false);
  await choose('codex_gate', 'steps.codex_gate.enabled', false);
  await choose('plan:task_check', 'planning.task_check.executor', 'codex');
  await choose('plan:plan_revision', 'planning.plan_revision.rounds', 4);
  const [off, card] = [rowOf(page, 'simplify'), cardOf(page, 'Codex gate')];
  assert.deepEqual([off.classList.contains('wp-off'), tagged(off), pairs(off)], [true, ['off in this workspace'], []]);
  assert.deepEqual([card.classList.contains('wp-off'), tagged(card), pairs(card)], [true, ['off'], []]);
  assert.deepEqual(pairs(rowOf(page, 'task_check')), ['Codex model|Codex default', 'Codex effort|Codex default']);
  assert.equal(rowOf(page, 'plan_revision').querySelector('.wp-looplabel')!.textContent, '↺ Back to Plan check, up to 4 rounds');
  const rail = root(page).querySelector('.wp-railcard')!;
  assert.deepEqual(rail.querySelectorAll('button').filter((node) => /\.(?:enabled|executor|rounds)$/.test(node.dataset.wf ?? '')).length, 0);
  assert.equal(rail.querySelectorAll('.wp-mark').length, 0);
  assert.deepEqual(root(page).querySelectorAll('.fm-bar .fm-changes li').map((node) => node.textContent), [
    'Plan check, Who checks: the default rule → Codex alone · set for this workspace', 'Plan revision, Rounds: 2 · from workspaces.json → 4 · set for this workspace',
    'Codex gate, Enabled: on · the factory\'s own → off · set for this workspace', 'Simplify, Enabled: on · set for the whole factory → off · set for this workspace',
  ]);
  await choose('plan:task_check', 'planning.task_check.enabled', false);
  assert.deepEqual([rowOf(page, 'task_check').classList.contains('wp-off'), pairs(rowOf(page, 'task_check'))], [true, ['Automatic checks|off in this workspace']]);
});

test('workflow client: a workflow without planning has no Planning band and no Start rule', async () => {
  const page = await openWorkflow();
  assert.deepEqual((root(page).querySelector('.wp-railcard')!.children as FakeElement[]).map((node) => node.getAttribute('aria-label')), ['The job']);
  assert.equal(root(page).querySelector('.wp-gate'), null);
});

// ---------- SF-404: the workspace's file as text (workflow-editor.js, workflow-yaml.js) ----------

const STARTER = 'schema_version: 1\nextends: classic\n';
const DIGEST = 'a'.repeat(64);
const editable = (selection: unknown = appSelection()) => ({ workspaces: ['app', 'web'], selection, can_edit_overlay: true });
const overlayReads = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === `api/workspaces/${workspace}/workflow-overlay`);
const checksOf = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/workspaces/${workspace}/workflow-overlay/validate`);
const savesOf = (page: Page, workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/workspaces/${workspace}/workflow-overlay`);
const source = (page: Page): FakeElement => root(page).querySelector('textarea')!;
const status = (page: Page): string | undefined => root(page).querySelector('.fm-bar .fm-status')?.textContent;
// The panel's title, or what stands there without one.
const panel = (page: Page): string => (inspector(page).querySelector('h3') ?? inspector(page)).textContent;
// The lines of the layer behind the text with a mark: the cursor's, and an error's with its message.
const layerMarks = (page: Page): string[] => root(page).querySelectorAll('.wy-layer li').flatMap((line) => [
  ...(line.classList.contains('cur') ? [`cursor ${line.dataset.line}`] : []), ...(line.classList.contains('err') ? [`error ${line.dataset.line}: ${line.querySelector('.wy-message')!.textContent}`] : []),
]);
const foldOf = (page: Page, name: string): FakeElement => root(page).querySelectorAll('details.wy-fold').find((node) => node.dataset.fold === name)!;
function openFold(page: Page, name: string): FakeElement {
  const fold = foldOf(page, name);
  fold.open = true;
  fold.dispatch('toggle');
  return fold;
}
const diffRows = (page: Page): string[] => foldOf(page, 'lines').querySelectorAll('.r').map((row) => `${row.className === 'r' ? ' ' : row.className === 'r add' ? '+' : '-'}${row.querySelector('.c')!.textContent}`);
const passes = (text: string, projection: unknown = appSelection()) => ({ valid: true, projection, places: workflowPlaces(text) });
// The answer to a check: the projection the server gives for its text, or its refusal.
const checked = (request: FetchRequest, projection: unknown = appSelection()): void =>
  request.respond(200, { ok: true, result: passes((JSON.parse(request.body!) as { content: string }).content, projection) });
const refused = (message: string, at: { line?: number; column?: number } = {}) => ({ ok: true, result: { valid: false, diagnostic: { code: 'overlay_invalid', message, ...at } } });
// The file's read as it is answered, with its check; no file: with the text it starts from.
const fileOf = (content: string | null, projection: unknown = appSelection()) =>
  ({ content, sha256: content === null ? null : DIGEST, ...(content === null ? { starter: STARTER } : {}), check: passes(content ?? STARTER, projection) });

async function typeInto(page: Page, text: string): Promise<void> {
  const area = source(page);
  area.value = text;
  area.dispatch('input');
  await page.flush();
}
// Typed, and its check answered.
async function typeChecked(page: Page, text: string, workspace = 'app'): Promise<void> {
  await typeInto(page, text);
  page.tick(300);
  await page.flush();
  checked(checksOf(page, workspace).at(-1)!, workspace === 'web' ? webSelection() : appSelection());
  await page.flush();
}
async function press(page: Page, name: string): Promise<void> {
  control(page, name)!.click();
  await page.flush();
}

// The Workflow page with can_edit_overlay, YAML pressed and the file's read answered.
async function openText(content: string | null = null, selection: unknown = appSelection()): Promise<Page> {
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, editable(selection));
  await page.flush();
  await pickView(page, 'yaml');
  overlayReads(page).at(-1)!.respond(200, fileOf(content, selection));
  await page.flush();
  return page;
}

test('workflow text: with can_edit_overlay YAML shows the workspace\'s file, read with its check once the view opens: one field over its numbered lines, the folds closed under it, the focus on the button; without a file the text it starts from, which is no change; a read that fails says so and Retry reads again', async () => {
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  await pickView(page, 'yaml');
  assert.deepEqual([overlayReads(page).length, reads(page).length, viewShown(page), lede(page)], [1, 1, 'yaml', 'The same settings as text. A change here shows in the steps, and a change there is written here.']);
  assert.equal(body(page).textContent, 'Reading the workflow file…');
  overlayReads(page)[0]!.respond(500, '');
  await page.flush();
  assert.equal(body(page).textContent, 'The workflow file could not be read (api/workspaces/app/workflow-overlay: HTTP 500).Retry');
  await press(page, 'retry');
  assert.deepEqual([overlayReads(page).length, body(page).textContent], [2, 'Reading the workflow file…']);
  // The focus waits on the page's title while the file is read, then goes to the text.
  assert.equal(page.document.activeElement?.dataset.wf, 'title');
  overlayReads(page)[1]!.respond(200, fileOf(null));
  await page.flush();
  assert.equal(page.document.activeElement, source(page));
  // The text to start from, named and explained; nothing to save, nothing checked again.
  const file = root(page).querySelector('.wy-file')!;
  assert.deepEqual([file.querySelector('h3')!.textContent, file.querySelector('.wy-holds')!.textContent, source(page).value], ['workflows/app.yaml', 'app has no file of its own yet. Save writes this one.', STARTER]);
  assert.deepEqual([checksOf(page), root(page).querySelector('.fm-bar'), control(page, 'save'), root(page).querySelector('.wf-who')], [[], null, undefined, null]);
  // One field, named, without the browser's help; its lines behind it for the eye alone.
  const area = source(page);
  assert.deepEqual([area.getAttribute('aria-label'), area.getAttribute('spellcheck'), area.getAttribute('autocomplete'), area.getAttribute('autocapitalize'), area.getAttribute('translate'), area.getAttribute('aria-invalid'), area.getAttribute('aria-describedby')], ['workflows/app.yaml', 'false', 'off', 'off', 'no', 'false', null]);
  const layer = root(page).querySelector('.wy-layer')!;
  assert.equal(root(page).querySelector('.wy-behind')!.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(layer.querySelectorAll('li').map((line) => [line.querySelector('.ln')!.textContent, line.querySelector('.wf-yk')?.textContent, line.querySelector('code')!.textContent]), [['1', 'schema_version', 'schema_version: 1'], ['2', 'extends', 'extends: classic'], ['3', undefined, '']]);
  // No line of a step: the cursor at the top, and the panel says what that is.
  assert.deepEqual([layerMarks(page), inspector(page).textContent, control(page, 'close')], [['cursor 1'], 'This lineIt belongs to no step. On a line of a step its values show here, and you can change them. A step that this file does not name yet is changed in Steps.', undefined]);
  // The folds after the text and the panel, closed; no changed lines yet.
  assert.deepEqual((body(page).children as FakeElement[]).map((node) => node.dataset.fold ?? node.className), ['wf-main', 'lines', 'whole']);
  assert.deepEqual([foldOf(page, 'lines').hidden, foldOf(page, 'whole').hidden, foldOf(page, 'whole').open, foldOf(page, 'whole').querySelector('.wf-yaml')], [true, false, false, null]);
  assert.deepEqual(openFold(page, 'whole').querySelectorAll('.wf-yaml li').length, 24);

  // From the button the focus stays there; the file with its own sentence, the cursor at the first step's line.
  const saved = `${STARTER}steps:\n  tests: {command: tests}\n`;
  const there = await openText(saved);
  assert.equal(there.document.activeElement, control(there, 'yaml'));
  assert.deepEqual([root(there).querySelector('.wy-holds')!.textContent, layerMarks(there), panel(there)], ['Only what app sets apart. Everything else comes from what this file extends.', ['cursor 4'], 'Tests']);
  // The chosen step's lines of the whole workflow are marked.
  openFold(there, 'whole');
  assert.deepEqual(marked(there), ['  - id: tests', '    executor: claude', '    action: tests']);
  // Steps and back without a change: the file is read again, for it may have another text by now.
  await pickView(there, 'steps');
  assert.deepEqual([root(there).querySelector('textarea'), railKeys(there).length, detailsTitle(there)], [null, 7, 'Tests']);
  await pickView(there, 'yaml');
  assert.deepEqual([overlayReads(there).length, reads(there).length, checksOf(there)], [2, 1, []]);
});

test('workflow text: the draft is drawn with the Codex values of the page\'s last answer, on the rail and in the details; without codex_defaults it says the default', async () => {
  const draft = await classic('app', { SF_MODEL: '' });
  for (const [codex, line, row] of [
    [codexOf('gpt-6.3-astra', 'high', 'work'), ['Model|gpt-6.3-astra', 'Effort|high'], 'gpt-6.3-astra (Codex\'s config.toml, profile work; SF_CODEX_MODEL is not set)'],
    [undefined, ['Model|Codex default', 'Effort|Codex default'], 'Codex default (SF_CODEX_MODEL is not set)'],
  ] as const) {
    const page = await openPage('#workflow');
    reads(page).at(-1)!.respond(200, { ...editable(), ...(codex === undefined ? {} : { codex_defaults: codex }) });
    await page.flush();
    await pickView(page, 'yaml');
    overlayReads(page).at(-1)!.respond(200, fileOf(null));
    await page.flush();
    // The draft's projection, another one than the page's.
    await typeInto(page, `${STARTER}steps:\n  codex_gate: {enabled: true}\n`);
    page.tick(300);
    await page.flush();
    checked(checksOf(page)[0]!, draft);
    await page.flush();
    source(page).setSelectionRange(STARTER.length + 10, STARTER.length + 10);
    source(page).dispatch('keyup');
    assert.deepEqual([panel(page), settingRows(page).Model], ['Codex gate', row]);
    await pickView(page, 'steps');
    assert.deepEqual([pairs(cardOf(page, 'Codex gate')), detailsTitle(page), settingRows(page).Model], [line.map((pair) => `${pair}|not saved`), 'Codex gate', row]);
  }
});

test('workflow text: the text, its lines, an error and the changed lines are set as text, never as markup', async () => {
  const saved = `${STARTER}# <b>bold</b> &amp; <img src=x onerror=alert(1)>\n`;
  const page = await openText(saved);
  assert.equal(source(page).value, saved);
  openFold(page, 'whole');
  await typeInto(page, `${saved}# <script>alert(2)</script>\n`);
  openFold(page, 'lines');
  assert.deepEqual(diffRows(page).filter((row) => row.startsWith('+')), ['+# <script>alert(2)</script>']);
  assert.ok(diffRows(page).includes(' # <b>bold</b> &amp; <img src=x onerror=alert(1)>'));
  assert.equal(root(page).querySelectorAll('.wy-layer li')[2]!.querySelector('code')!.textContent, '# <b>bold</b> &amp; <img src=x onerror=alert(1)>');
  page.tick(300);
  await page.flush();
  checksOf(page)[0]!.respond(200, refused('Unknown field <i>x</i>.', { line: 3, column: 1 }));
  await page.flush();
  assert.equal(status(page), 'workflows/app.yaml, line 3: Unknown field <i>x</i>.');
  assert.deepEqual([panel(page), inspector(page).querySelector('.err-text')!.textContent, layerMarks(page)[0]], ['Error on line 3', 'Unknown field <i>x</i>.', 'error 3: Unknown field <i>x</i>.']);
  assert.deepEqual(['b', 'i', 'img', 'script'].map((name) => root(page).querySelectorAll(name).length), [0, 0, 0, 0]);
});

test('workflow text: a text is checked 300 ms after the last edit, the panel as it was until the answer; one projection fills the panel, the whole workflow and the steps; an error marks its line and stands in the panel; answers to an older text, another workspace or a view left since are dropped', async () => {
  const saved = `${STARTER}steps:\n  tests: {command: tests}\n  lint: {command: lint}\n`;
  const page = await openText(saved);
  source(page).focus();
  assert.equal(root(page).querySelector('.fm-bar'), null, 'nothing to save in an unchanged file');
  const field = source(page);
  await typeInto(page, `${saved}# a\n`);
  // The panel of before, and the line of the cursor right away.
  source(page).setSelectionRange(STARTER.length + 8, STARTER.length + 8);
  page.document.dispatch('selectionchange');
  assert.deepEqual([status(page), panel(page), layerMarks(page)], ['Checking the draft…', 'Tests', ['cursor 4']]);
  assert.deepEqual([page.document.activeElement === field, source(page) === field], [true, true]);
  await typeInto(page, `${saved}# ab\n`);
  // One timer per quiet time: the first edit's was cleared.
  assert.deepEqual(page.timers.filter((timer) => timer.ms === 300).map((timer) => timer.cleared), [true, false]);
  assert.equal(page.tick(300), 1);
  await page.flush();
  assert.deepEqual(checksOf(page).map((request) => JSON.parse(request.body!)), [{ content: `${saved}# ab\n` }]);
  // An edit while the check runs: its answer is stale and dropped.
  await typeInto(page, `${saved}# abc\n`);
  checked(checksOf(page)[0]!, webSelection());
  await page.flush();
  assert.equal(status(page), 'Checking the draft…');
  page.tick(300);
  await page.flush();
  // A refusal: its line marked with the message, the panel of it, the field said to be invalid.
  checksOf(page)[1]!.respond(200, refused('Expected boolean.', { line: 4, column: 5 }));
  await page.flush();
  assert.deepEqual(layerMarks(page), ['error 4: Expected boolean.', 'cursor 7']);
  assert.deepEqual([...(inspector(page).children as FakeElement[]).map((node) => node.textContent)], ['Error on line 4', 'Expected boolean.', 'The values show here again once it is repaired.']);
  assert.deepEqual([field.getAttribute('aria-invalid'), field.getAttribute('aria-describedby'), inspector(page).id], ['true', 'wy-panel', 'wy-panel']);
  assert.deepEqual([status(page), control(page, 'save')!.disabled, control(page, 'line')!.textContent], ['workflows/app.yaml, line 4: Expected boolean.', false, 'Go to line 4']);
  // The error stays while the next text is checked; its line's mark goes, since the text is another one.
  await typeInto(page, `${saved}# abcd\n`);
  assert.deepEqual([panel(page), layerMarks(page)], ['Error on line 4', ['cursor 7']]);
  page.tick(300);
  await page.flush();
  // An error without a line in this file, as a floor's refusal: no mark and no button.
  const floor = 'Every route to a delivery step must run the workspace\'s check, and one does not: the step tests must run test_command of workspaces.json, not a command of a workflow file, and no condition may skip it.';
  checksOf(page)[2]!.respond(200, refused(floor));
  await page.flush();
  assert.deepEqual([status(page), panel(page), layerMarks(page), control(page, 'line')], [floor, 'Error', ['cursor 7'], undefined]);
  await typeChecked(page, `${saved}# abcde\n`);
  assert.deepEqual([status(page), field.getAttribute('aria-invalid'), field.getAttribute('aria-describedby')], ['The draft passes its checks; it is not saved yet.', 'false', null]);
  // The panel of the cursor's line, the lines of that step in the whole workflow, and the steps from the one projection.
  openFold(page, 'whole');
  field.setSelectionRange(saved.length - 3, saved.length - 3);
  page.document.dispatch('selectionchange');
  assert.deepEqual([detailsTitle(page), marked(page)], ['Lint', ['  - id: lint', '    executor: claude', '    action: lint']]);
  await pickView(page, 'steps');
  assert.deepEqual([detailsTitle(page), root(page).querySelectorAll('button[aria-pressed="true"][data-wfstep]').map((node) => node.dataset.wfstep)], ['Lint', ['lint']]);
  await pickView(page, 'yaml');
  assert.deepEqual([source(page).value, checksOf(page).length, overlayReads(page).length, detailsTitle(page)], [`${saved}# abcde\n`, 4, 1, 'Lint']);
  // A failed check: its reason; Save asks for a new one.
  await typeInto(page, `${saved}# x\n`);
  page.tick(300);
  await page.flush();
  checksOf(page)[4]!.fail();
  await page.flush();
  assert.equal(status(page), 'The draft could not be checked (Failed to fetch).');
  assert.deepEqual([control(page, 'save')!.disabled, panel(page)], [false, 'Lint']);

  // Another workspace chosen while app's check runs: app's answer is dropped there.
  await typeInto(page, `${saved}# y\n`);
  page.tick(300);
  await page.flush();
  const pending = checksOf(page).at(-1)!;
  await pickEntry(page, 'web');
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  overlayReads(page, 'web')[0]!.respond(200, fileOf(null, webSelection()));
  await page.flush();
  pending.respond(200, refused('Expected boolean.', { line: 1, column: 1 }));
  await page.flush();
  assert.deepEqual([source(page).value, layerMarks(page), panel(page), root(page).querySelector('.fm-bar')], [STARTER, ['cursor 1'], 'This line', null]);
  // The view left and opened again while web's text is checked: the answer to the older one is dropped.
  await typeInto(page, `${STARTER}# z\n`);
  page.tick(300);
  await page.flush();
  const oldCheck = checksOf(page, 'web')[0]!;
  page.$('open-board').click();
  await page.flush();
  await openFromSettings(page);
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  await pickView(page, 'yaml');
  oldCheck.respond(200, refused('Expected boolean.', { line: 1, column: 1 }));
  await page.flush();
  assert.deepEqual([layerMarks(page), panel(page), status(page)], [['cursor 1'], 'This line', 'Checking the draft…']);
  checked(checksOf(page, 'web')[1]!, webSelection());
  await page.flush();
  assert.equal(status(page), 'The draft passes its checks; it is not saved yet.');
  await pickView(page, 'steps');
  assert.deepEqual(railKeys(page), ['build', 'ship']);
});

test('workflow text: each workspace keeps its draft in memory, marked in the list where it does not show; the list switches the text shown, reading only a workspace without unsaved changes; the page left and opened again shows it in both views', async () => {
  const page = await openText(STARTER);
  await typeInto(page, `${STARTER}# app draft\n`);
  await pickEntry(page, 'web');
  assert.deepEqual(root(page).querySelectorAll('.dg-pick option').map((option) => option.textContent), ['Shared settings', 'app · not saved', 'web']);
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  assert.equal(overlayReads(page, 'web').length, 1);
  overlayReads(page, 'web')[0]!.respond(200, fileOf(`${STARTER}# web saved\n`, webSelection()));
  await page.flush();
  assert.equal(source(page).value, `${STARTER}# web saved\n`);
  await typeInto(page, `${STARTER}# web draft\n`);
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  assert.deepEqual([overlayReads(page, 'app').length, source(page).value, JSON.parse(checksOf(page).at(-1)!.body!).content], [1, `${STARTER}# app draft\n`, `${STARTER}# app draft\n`]);
  assert.equal(root(page).querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/app.yaml');
  // The page left and opened again: Steps, the draft kept and checked again.
  page.$('open-board').click();
  await page.flush();
  await openFromSettings(page);
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  assert.deepEqual([viewShown(page), status(page), JSON.parse(checksOf(page).at(-1)!.body!).content], ['steps', 'Checking the draft…', `${STARTER}# app draft\n`]);
  await pickView(page, 'yaml');
  assert.deepEqual([overlayReads(page, 'app').length, source(page).value], [1, `${STARTER}# app draft\n`]);
  checked(checksOf(page).at(-1)!);
  await page.flush();
  assert.equal(status(page), 'The draft passes its checks; it is not saved yet.');
});

const CHANGED = { ok: false, error: { code: 'overlay_changed', message: 'The workflow file changed since it was read: Reload it.' } };
// Reload confirmed by its second click, then the page and the file read, which has that text now.
async function reload(page: Page, content: string): Promise<void> {
  await press(page, 'reload');
  await press(page, 'reload');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  overlayReads(page).at(-1)!.respond(200, fileOf(content));
  await page.flush();
}

test('workflow text: Save sends the text over the digest read and adopts the text, the new digest and the projection it answers; a conflict keeps the draft and offers Reload; an answer that does not arrive leaves Save off until Reload', async () => {
  const page = await openText(STARTER);
  const draft = `${STARTER}steps:\n  simplify: {enabled: false}\n`;
  await typeChecked(page, draft);
  await press(page, 'save');
  assert.deepEqual(savesOf(page).map((request) => JSON.parse(request.body!)), [{ content: draft, sha256: DIGEST }]);
  assert.deepEqual([control(page, 'save')!.disabled, control(page, 'save')!.textContent, status(page)], [true, 'Saving…', 'Saving…']);
  // While the Save is unresolved nothing can drop the draft: "Undo all" is off, and a click does nothing.
  assert.deepEqual([control(page, 'undo')!.disabled, control(page, 'reload')], [true, undefined]);
  await press(page, 'undo');
  assert.deepEqual([overlayReads(page).length, source(page).value, reads(page).length], [1, draft, 1]);
  const next = 'b'.repeat(64);
  savesOf(page)[0]!.respond(200, { ok: true, result: { sha256: next, projection: { ...webSelection(), workspace: 'app' } } });
  await page.flush();
  assert.deepEqual([status(page), control(page, 'save'), source(page).value, foldOf(page, 'lines').hidden], ['Saved workflows/app.yaml.', undefined, draft, true]);
  assert.equal(root(page).querySelector('.wy-holds')!.textContent, 'Only what app sets apart. Everything else comes from what this file extends.');
  assert.deepEqual([reads(page).length, overlayReads(page).length, checksOf(page).length], [1, 1, 1], 'Save reads nothing again');
  // The projection the Save answered is what the whole workflow shows, and the steps.
  assert.ok(openFold(page, 'whole').textContent.includes('- id: ship'));

  // A conflict: the draft kept, the refusal shown, Reload offered in the place of "Undo all".
  await typeChecked(page, `${draft}# mine\n`);
  await press(page, 'save');
  assert.equal(JSON.parse(savesOf(page)[1]!.body!).sha256, next, 'the digest Save answered');
  savesOf(page)[1]!.respond(409, CHANGED);
  await page.flush();
  assert.equal(source(page).value, `${draft}# mine\n`);
  assert.match(status(page)!, /^The file changed since it was read; your draft is kept\./);
  assert.match(control(page, 'reload')!.className, /primary/);
  // Save waits for Reload: a retry over the same digest would only conflict again.
  assert.deepEqual([control(page, 'save')!.disabled, control(page, 'undo')], [true, undefined]);
  await reload(page, draft);
  assert.deepEqual([source(page).value, root(page).querySelector('.fm-bar')], [draft, null]);
  await typeChecked(page, `${draft}# mine\n`);
  assert.equal(control(page, 'save')!.disabled, false);
  // Another refusal: its message; the text stays.
  await press(page, 'save');
  assert.equal(JSON.parse(savesOf(page)[2]!.body!).sha256, DIGEST, 'the digest Reload read');
  savesOf(page)[2]!.respond(400, { ok: false, error: { code: 'overlay_invalid', message: 'Expected boolean.' } });
  await page.flush();
  assert.deepEqual([status(page), source(page).value], ['Not saved: Expected boolean.', `${draft}# mine\n`]);

  // No answer: the save may have happened; Save stays off, even after a new valid check.
  await press(page, 'save');
  savesOf(page)[3]!.fail();
  await page.flush();
  assert.equal(status(page), 'The answer did not arrive (Failed to fetch): the file may or may not be saved. Reload to read it before saving again.');
  assert.equal(control(page, 'save')!.disabled, true);
  await typeChecked(page, `${draft}# mine again\n`);
  assert.deepEqual([control(page, 'save')!.disabled, control(page, 'undo'), savesOf(page).length], [true, undefined, 4]);
  // Reload reads the file again; Save works again.
  await reload(page, draft);
  assert.equal(source(page).value, draft);
  await typeChecked(page, `${draft}# after reload\n`);
  assert.equal(control(page, 'save')!.disabled, false);
});

test('workflow text: a refused Save is said until the text changes or a later check of it, on the page opened again, finds an error or has no answer, which the bar then says', async () => {
  const sent = `${STARTER}steps:\n  simplify: {enabled: false}\n`;
  for (const [answer, says] of [
    [checked, 'Not saved: The disk is full.'],
    [(check: FetchRequest) => check.respond(200, refused('Expected boolean.', { line: 4, column: 3 })), 'workflows/app.yaml, line 4: Expected boolean.'],
    [(check: FetchRequest) => check.fail(), 'The draft could not be checked (Failed to fetch).'],
  ] as const) {
    const page = await openText(STARTER);
    await typeChecked(page, sent);
    await press(page, 'save');
    savesOf(page)[0]!.respond(400, { ok: false, error: { code: 'overlay_unwritable', message: 'The disk is full.' } });
    await page.flush();
    assert.equal(status(page), 'Not saved: The disk is full.');
    page.$('open-board').click();
    await page.flush();
    await openFromSettings(page);
    reads(page).at(-1)!.respond(200, editable());
    await page.flush();
    answer(checksOf(page).at(-1)!);
    await page.flush();
    assert.equal(status(page), says);
    await pickView(page, 'yaml');
    await typeChecked(page, `${sent}# more\n`);
    assert.equal(status(page), 'The draft passes its checks; it is not saved yet.');
  }
});

test('workflow text: Reload of a draft with changes arms in place (no confirm()), a second click within ARM_MS discards it, ARM_MS later it disarms; typed text disarms it; so also where the draft is the saved text again after a conflict', async () => {
  const page = await openText(STARTER);
  await typeChecked(page, `${STARTER}# change\n`);
  await press(page, 'save');
  savesOf(page)[0]!.respond(409, CHANGED);
  await page.flush();
  // The first click arms, with its title; ARM_MS later it disarms.
  assert.deepEqual([control(page, 'reload')!.textContent, control(page, 'reload')!.getAttribute('title')], ['Reload', 'Discards your changes and reads the saved file again. Click twice.']);
  await press(page, 'reload');
  assert.deepEqual([control(page, 'reload')!.textContent, overlayReads(page).length, reads(page).length, source(page).value], ['Click again to discard', 1, 1, `${STARTER}# change\n`]);
  assert.equal(page.tick(4000), 1);
  assert.equal(control(page, 'reload')!.textContent, 'Reload');
  // Armed, then typed into: the next click arms again.
  await press(page, 'reload');
  await typeChecked(page, `${STARTER}# change more\n`);
  assert.equal(control(page, 'reload')!.textContent, 'Reload');
  // Armed then clicked again: the draft is discarded, the page and the file read, the focus in the text.
  await reload(page, `${STARTER}# saved\n`);
  assert.deepEqual([source(page).value, reads(page).length, overlayReads(page).length, page.document.activeElement === source(page)], [`${STARTER}# saved\n`, 2, 2, true]);
  // The text typed back to the one read, after another conflict: an unsaved change still, so nothing is
  // read by itself, the browser asks, and Reload needs its second click.
  await typeChecked(page, `${STARTER}# change\n`);
  await press(page, 'save');
  savesOf(page)[1]!.respond(409, CHANGED);
  await page.flush();
  await typeChecked(page, `${STARTER}# saved\n`);
  assert.deepEqual([reads(page).length, overlayReads(page).length, asksToLeave(page), control(page, 'save')!.disabled], [2, 2, true, true]);
  assert.match(status(page)!, /^The file changed since it was read; your draft is kept\./);
  await reload(page, `${STARTER}# theirs\n`);
  assert.deepEqual([source(page).value, root(page).querySelector('.fm-bar'), asksToLeave(page)], [`${STARTER}# theirs\n`, null, false]);
});

test('workflow text: a Save under way while the workspace changes: its answer is its own workspace\'s, shown when that shows again; the other\'s text stays', async () => {
  const page = await openText(STARTER);
  await typeChecked(page, `${STARTER}# mine\n`);
  await press(page, 'save');
  await pickEntry(page, 'web');
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  overlayReads(page, 'web')[0]!.respond(200, fileOf(`${STARTER}# web saved\n`, webSelection()));
  await page.flush();
  // Another workspace's Save holds nothing up here.
  await typeChecked(page, `${STARTER}# web draft\n`, 'web');
  assert.deepEqual([control(page, 'save')!.disabled, status(page)], [false, 'The draft passes its checks; it is not saved yet.']);
  savesOf(page)[0]!.respond(200, { ok: true, result: { sha256: 'b'.repeat(64), projection: appSelection() } });
  await page.flush();
  assert.deepEqual([source(page).value, status(page), root(page).querySelectorAll('.dg-pick option').map((option) => option.textContent)], [`${STARTER}# web draft\n`, 'The draft passes its checks; it is not saved yet.', ['Shared settings', 'app', 'web']]);
  // app again: saved, so its file is read anew.
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  assert.equal(overlayReads(page).length, 2);
  overlayReads(page)[1]!.respond(200, fileOf(`${STARTER}# mine\n`));
  await page.flush();
  assert.deepEqual([source(page).value, root(page).querySelector('.fm-bar')], [`${STARTER}# mine\n`, null]);
});

// Ctrl+S or Cmd+S where the focus is: whether the browser's own dialog was kept away.
async function ctrlS(page: Page, init: Record<string, unknown> = { ctrlKey: true }): Promise<boolean> {
  const event = page.key('s', init);
  await page.flush();
  return event.defaultPrevented;
}

test('workflow keys: Ctrl+S saves from the text, a field of the panel, a step of the rail and the page itself, and does nothing where there is nothing to save or Save is off, never with the browser\'s dialog; on the bar, on the skip link and on another page the key is the browser\'s', async () => {
  const shown = { ...editable(await classic()), form: FORM };
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, shown);
  await page.flush();
  // Nothing to save, in Steps and in YAML.
  stepButton(page, 'implement').focus();
  assert.deepEqual([await ctrlS(page), savesOf(page).length], [true, 0]);
  await pickView(page, 'yaml');
  assert.equal(await ctrlS(page), true);
  const text = `${STARTER}steps:\n  implement: {effort: high}\n`;
  overlayReads(page).at(-1)!.respond(200, fileOf(text, await classic('app', {}, text.split('\n').slice(2, -1))));
  await page.flush();
  source(page).focus();
  assert.deepEqual([await ctrlS(page), savesOf(page).length, root(page).querySelector('.fm-bar')], [true, 0, null]);
  const projection = await classic('app', {}, ['steps:', '  implement: {effort: low}']);
  let saved = text;
  // Unsaved changes, checked; then the key at each place saves them.
  const places: Array<[string, () => FakeElement, Record<string, unknown>]> = [
    ['the text', () => source(page), { ctrlKey: true }],
    ['a field of the panel', () => control(page, 'fm:steps.implement.model:name')!, { metaKey: true }],
    ['the list of workspaces', () => control(page, 'workspace')!, { ctrlKey: true }],
    ['a button of the head', () => control(page, 'yaml')!, { ctrlKey: true }],
    ['the bar', () => control(page, 'save')!, { ctrlKey: true }],
  ];
  for (const [index, [where, node, init]] of places.entries()) {
    await typeInto(page, `${text}# ${index}\n`);
    page.tick(300);
    await page.flush();
    checked(checksOf(page).at(-1)!, projection);
    await page.flush();
    const at = node();
    at.focus();
    assert.equal(await ctrlS(page, init), true, where);
    assert.deepEqual([savesOf(page).length, JSON.parse(savesOf(page).at(-1)!.body!).content], [index + 1, `${text}# ${index}\n`], where);
    // During its own Save the key does nothing more.
    assert.deepEqual([await ctrlS(page, init), savesOf(page).length], [true, index + 1], where);
    saved = `${text}# ${index}\n`;
    savesOf(page).at(-1)!.respond(200, { ok: true, result: { sha256: DIGEST, projection } });
    await page.flush();
    assert.equal(status(page), 'Saved workflows/app.yaml.', where);
    // The focus stays where it was, but for the bar, whose button is gone.
    assert.equal(page.document.activeElement === (where === 'the bar' ? root(page).querySelector('.fm-bar') : node()), true, where);
  }
  // In Steps, from a value of the rail.
  await typeInto(page, `${saved}# steps\n`);
  page.tick(300);
  await page.flush();
  checked(checksOf(page).at(-1)!, projection);
  await page.flush();
  await pickView(page, 'steps');
  // The bar above the page and the skip link keep the key: nothing is saved from there.
  for (const id of ['open-stats', 'open-settings', 'page-select', 'skip']) {
    page.$(id).focus();
    assert.deepEqual([await ctrlS(page), await ctrlS(page, { metaKey: true }), savesOf(page).length], [false, false, places.length], id);
  }
  page.$('open-settings').click();
  assert.equal(page.document.activeElement?.dataset.page, 'settings/workspaces');
  assert.deepEqual([await ctrlS(page), savesOf(page).length, page.$('settings-menu').hidden], [false, places.length, false]);
  page.key('Escape');
  valueButton(page, 'steps.implement.effort')!.focus();
  assert.deepEqual([await ctrlS(page), savesOf(page).length], [true, places.length + 1]);
  savesOf(page).at(-1)!.fail();
  await page.flush();
  // Off after a Save without an answer.
  assert.deepEqual([control(page, 'save')!.disabled, await ctrlS(page), savesOf(page).length], [true, true, places.length + 1]);
  // With Alt, or the letter alone: not this key; nor on another page.
  assert.deepEqual([await ctrlS(page, { ctrlKey: true, altKey: true }), await ctrlS(page, {})], [false, false]);
  page.$('open-board').click();
  await page.flush();
  assert.deepEqual([await ctrlS(page), savesOf(page).length], [false, places.length + 1]);
});

test('workflow keys: Escape in the panel, its fields too, closes the details in Steps, back to the value that led there or to the step\'s name, and in YAML goes to the text at its line; elsewhere it does what it did', async () => {
  const lines = ['steps:', '  implement: {effort: high}'];
  const selection = await classic('app', {}, lines);
  const page = await openPage('#workflow');
  reads(page).at(-1)!.respond(200, { ...editable(selection), form: FORM });
  await page.flush();
  const field = (): FakeElement => control(page, 'fm:steps.implement.model:name')!;
  // A value of the rail led into the panel; Escape from the field goes back to it.
  valueButton(page, 'steps.implement.effort')!.click();
  assert.equal(page.document.activeElement?.dataset.wf, 'fm:steps.implement.effort=high');
  field().focus();
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).hidden, detailsTitle(page), page.document.activeElement?.dataset.wf, page.location.hash], [false, 'Choose a step', 'rail:steps.implement.effort', '#workflow']);
  // The step's name led there: from a button and from a field alike.
  for (const from of [() => control(page, 'fm:steps.implement.effort=high')!, field]) {
    stepButton(page, 'implement').click();
    from().focus();
    page.key('Escape');
    await page.flush();
    assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'implement')], ['Choose a step', true]);
  }
  // The value of a step that was left for another one does not lead back.
  valueButton(page, 'steps.implement.effort')!.click();
  stepButton(page, 'commit').click();
  control(page, 'close')!.focus();
  page.key('Escape');
  await page.flush();
  assert.equal(page.document.activeElement, stepButton(page, 'commit'));
  // On the rail with open details Escape closes them; the page stays. Then it goes to the board.
  stepButton(page, 'implement').click();
  stepButton(page, 'implement').focus();
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).hidden, detailsTitle(page)], [false, 'Choose a step']);

  // YAML: from the panel to the text at its line; from the text, a field, only out of it.
  stepButton(page, 'implement').click();
  await pickView(page, 'yaml');
  overlayReads(page).at(-1)!.respond(200, fileOf(`${STARTER}${lines.join('\n')}\n`, selection));
  await page.flush();
  for (const from of [() => control(page, 'fm:steps.implement.effort=high')!, field]) {
    from().focus();
    page.key('Escape');
    await page.flush();
    assert.deepEqual([page.document.activeElement === source(page), source(page).selectionStart, detailsTitle(page), root(page).hidden], [true, STARTER.length + 7, 'Implement', false]);
  }
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).hidden, source(page).value.startsWith(STARTER)], [false, true]);
  // From the page's head, beside the text, it goes to the board.
  control(page, 'steps')!.focus();
  page.key('Escape');
  await page.flush();
  assert.deepEqual([root(page).hidden, page.$('board').hidden], [true, false]);
});

// Whether the browser asks before the page is closed now.
function asksToLeave(page: Page): boolean {
  let prevented = false;
  const event = page.window.dispatch('beforeunload', { preventDefault: () => { prevented = true; } });
  assert.equal(event.returnValue, prevented ? '' : undefined);
  return prevented;
}

test('workflow text: the browser asks before the page is closed while any workspace has unsaved changes, also one that does not show and on another page of the dashboard; not without any', async () => {
  const page = await openText(STARTER);
  const asks = (): boolean => asksToLeave(page);
  assert.equal(asks(), false);
  // From the first letter, before its check.
  await typeInto(page, `${STARTER}# app draft\n`);
  assert.equal(asks(), true);
  await pickEntry(page, 'web');
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  overlayReads(page, 'web')[0]!.respond(200, fileOf(STARTER, webSelection()));
  await page.flush();
  assert.equal(asks(), true, 'for a workspace that does not show');
  // The dashboard itself asks nothing on the way to another page, where the browser still does.
  page.$('open-board').click();
  await page.flush();
  assert.deepEqual([root(page).hidden, asks()], [true, true]);
  await openFromSettings(page);
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  // The text is the file's again.
  await pickView(page, 'yaml');
  await typeInto(page, STARTER);
  assert.equal(asks(), false);
  await typeInto(page, `${STARTER}# again\n`);
  assert.equal(asks(), true);
  await press(page, 'undo');
  assert.equal(asks(), false);
});

test('workflow text: a text whose Save is under way is an unsaved change until the answer: the browser asks, also with another workspace or another page of the dashboard shown, and the list says so; saved, nothing is left to ask for', async () => {
  const [old, sent] = [`${STARTER}# low\n`, `${STARTER}# max\n`];
  const page = await openText(old);
  const listed = (): string[] => root(page).querySelectorAll('.dg-pick option').map((option) => option.textContent);
  await typeChecked(page, sent);
  await press(page, 'save');
  assert.equal(asksToLeave(page), true);
  await pickEntry(page, 'web');
  assert.deepEqual([asksToLeave(page), listed()], [true, ['Shared settings', 'app · not saved', 'web']]);
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  overlayReads(page, 'web')[0]!.respond(200, fileOf(STARTER, webSelection()));
  await page.flush();
  page.$('open-board').click();
  await page.flush();
  assert.deepEqual([root(page).hidden, asksToLeave(page)], [true, true]);
  savesOf(page)[0]!.respond(200, { ok: true, result: { sha256: 'b'.repeat(64), projection: appSelection() } });
  await page.flush();
  assert.equal(asksToLeave(page), false);
  await openFromSettings(page);
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  assert.deepEqual([listed(), root(page).querySelector('.fm-bar')], [['Shared settings', 'app', 'web'], null]);
});

test('workflow text: after a Save without an answer the text from before it, typed again, is an unsaved change too: it stays through the views, the workspaces and the pages, the bar offers Reload and the browser asks until then', async () => {
  const [old, sent] = [`${STARTER}# low\n`, `${STARTER}# max\n`];
  const page = await openText(old);
  const kept = (where: string): void => {
    assert.deepEqual([asksToLeave(page), control(page, 'save')!.disabled, control(page, 'reload')!.textContent, status(page)], [true, true, 'Reload', 'The answer did not arrive (Failed to fetch): the file may or may not be saved. Reload to read it before saving again.'], where);
  };
  await typeChecked(page, sent);
  await press(page, 'save');
  savesOf(page)[0]!.fail();
  await page.flush();
  await typeChecked(page, old);
  kept('in YAML');
  // Nothing was changed as far as the page knows, so there is nothing to list.
  assert.equal(foldOf(page, 'lines').hidden, true);
  await pickView(page, 'steps');
  kept('in Steps');
  await pickView(page, 'yaml');
  await pickEntry(page, 'web');
  assert.equal(asksToLeave(page), true);
  reads(page).at(-1)!.respond(200, editable(webSelection()));
  await page.flush();
  page.$('open-board').click();
  await page.flush();
  assert.equal(asksToLeave(page), true);
  await openFromSettings(page);
  await pickEntry(page, 'app');
  reads(page).at(-1)!.respond(200, editable());
  await page.flush();
  await pickView(page, 'yaml');
  assert.deepEqual([source(page).value, overlayReads(page).length], [old, 1]);
  kept('opened again');
  // Reload says what the file has.
  await reload(page, sent);
  assert.deepEqual([source(page).value, root(page).querySelector('.fm-bar'), asksToLeave(page)], [sent, null, false]);
});

// ---------- A step of the user's own (workflow-step.js) ----------

const OWN = { ...FORM, own_step: 'runs' };
const [ADD_BEFORE, ADD_AFTER] = ['step:add-before:implement', 'step:add:implement'];
const [BEFORE, AFTER] = ['Add a step before Implement', 'Add a step after Implement'];
// The offers of a workflow with one Implement; row: the last step behind it.
const beforeIt = { side: 'before', anchor: 'implement', row: 'implement' };
const afterIt = (anchor = 'implement', row = anchor) => ({ side: 'after', anchor, row });
// The lines of a file that adds a step by which Claude reads the change; more: more of the step.
const readsBy = (...more: string[]): string[] => ['insert_after:', '  - after: implement', '    step:', ...['id: human-review', 'executor: claude', 'action: skill', 'skills: [human-review]', 'optional: true', ...more].map((line) => `      ${line}`)];
// The workflow of app with a file of these lines, whichever skills are installed here; group: the ID of
// the template's group around the job's steps.
async function withFile(lines: string[] = [], group = 'job', env: Record<string, string> = {}): Promise<Classic> {
  const template = (await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).replace('\nflow:\n  id: job\n', `\nflow:\n  id: ${group}\n`);
  return projectWorkflowView('app', buildWorkflow('classic', template, { workspace: 'app', text: `${STARTER}${lines.map((line) => `${line}\n`).join('')}` }), { read_checkout: '/srv/app' }, loadConfig({ HOME: '/srv/home', ...env }));
}
async function openSteps(selection: unknown, given: Record<string, unknown> = {}, hash = '#workflow'): Promise<Page> {
  const page = await openPage(hash);
  reads(page).at(-1)!.respond(200, { ...editable(selection), form: OWN, ...given });
  await page.flush();
  return page;
}
const adders = (page: Page): string[] => root(page).querySelectorAll('.ws-add button').map((node) => node.getAttribute('aria-label')!);
const focusOn = (page: Page): string | undefined => page.document.activeElement?.dataset.wf;
const skillReads = (page: Page): FetchRequest[] => page.requests.filter((request) => request.path === 'api/skills');
const skillRow = (name: string, description: string | null = null) => ({ name, source: null, updated: null, description });
const SKILLS = [skillRow('human-review', 'Reads a change the way a Person would.'), skillRow('look'), skillRow('tdd', 'Red, then green.'), skillRow('Not-A-Name', 'person'), skillRow('9lives'), skillRow('with.dot')];
const listed = (page: Page): string[] => inspector(page).querySelectorAll('.ws-skill b').map((node) => node.textContent);
const underSearch = (page: Page): string => inspector(page).querySelector('.ws-list')!.textContent;
const search = (page: Page): FakeElement => control(page, 'step:search')!;
function searchFor(page: Page, text: string): string[] {
  search(page).value = text;
  search(page).dispatch('input');
  return listed(page);
}
// "New step" opened by its button, the skills read.
async function openNew(page: Page, skills = SKILLS, add = ADD_AFTER): Promise<void> {
  await press(page, add);
  skillReads(page).at(-1)!.respond(200, { skills });
  await page.flush();
}

// The rows of the job in their order, "+" for "Add a step".
const railOrder = (page: Page): string[] => rowsOf(page, 'The job').map((row) => (row.classList.contains('ws-add') ? '+' : row.dataset.wfrow!));
// A workflow with two Implement steps, called Implement and Write.
function twoImplements(behind: object[] = []): Classic {
  const claude = (id: string, action: string, more: object = {}): object => ({ id, executor: 'claude', action, ...more });
  const template = JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: Object.fromEntries(['implement', 'fix', 'skill'].map((action) => [action, { executor: 'claude', handler: action }])) },
    flow: { id: 'root', kind: 'sequential', children: [claude('implement', 'implement'), claude('write', 'implement'), ...behind, claude('fix', 'fix', { when: { fact: 'fix_due', equals: true } })] },
  });
  return projectWorkflowView('app', buildWorkflow('own', template, { workspace: 'app', text: 'schema_version: 1\nextends: own\n' }), { read_checkout: '/srv/app' }, loadConfig({ HOME: '/srv/home' }));
}

test('workflow step: "Add a step" is a row at each place that the answer names, right in front of its step or right behind it, passed by the routes beside the rail; none without the places, for whoever cannot edit and while the controls are off', async () => {
  const selection = await classic();
  assert.deepEqual(selection.own_step_places, [beforeIt, afterIt()]);
  const page = await openSteps(selection);
  assert.deepEqual([adders(page), railOrder(page).slice(0, 4)], [[BEFORE, AFTER], ['+', 'implement', '+', 'review_round']]);
  const rows = rowsOf(page, 'The job');
  const at = rows.findLastIndex((row) => row.classList.contains('ws-add'));
  // Each route through the row above and the row below passes this one, on its own lane.
  const lanes = (row: FakeElement): string[] => own(row, 'wp-br').map((piece) => `${piece.dataset.wfroute} ${piece.style.getPropertyValue('--lane')}`);
  const through = lanes(rows[at - 1]!).filter((lane) => lanes(rows[at + 1]!).includes(lane));
  assert.deepEqual([lanes(rows[at]!), through.length > 1], [through, true]);
  assert.ok(own(rows[at]!, 'wp-br').every((piece) => piece.classList.contains('wp-br-through')));
  // It is no step: nothing to select, and "Choose a step" and the arrows pass it.
  stepButton(page, 'implement').focus();
  page.key('End');
  page.key('Home');
  assert.equal(root(page).querySelectorAll('.ws-add button[data-wfstep]').length, 0);

  // With readers on both sides, one of them off: in front of Implement behind those there, and behind the
  // last one. A place whose step the page does not show is none.
  const second = readsBy('enabled: false').slice(1).map((line) => line.replace('id: human-review', 'id: again'));
  const between = await withFile([...readsBefore('id: early, executor: claude, skills: [tdd]', 'id: off, executor: claude, skills: [tdd], optional: true, enabled: false'), ...readsBy(), ...second]);
  for (const own_step of ['runs', 'reviews_off']) {
    const both = await openSteps({ ...between, own_step_places: [...between.own_step_places!, afterIt('implement', 'nowhere')] }, { form: { ...OWN, own_step } });
    assert.deepEqual([between.own_step_places, adders(both), railOrder(both).slice(0, 7)], [[beforeIt, afterIt('implement', 'again')], [BEFORE, AFTER], ['early', 'off', '+', 'implement', 'human-review', 'again', '+']]);
  }
  // The routes still go between the same steps, by the same words.
  assert.deepEqual(labels(page), labels(await openSteps({ ...selection, own_step_places: undefined })));

  // Each of two Implement steps by its name, and with a reader behind the second one that one alone.
  const two = await openSteps(twoImplements());
  assert.deepEqual([adders(two), railOrder(two).slice(0, 5)], [[BEFORE, AFTER, 'Add a step after Write'], ['+', 'implement', '+', 'write', '+']]);
  const joined = await openSteps(twoImplements([{ id: 'look', executor: 'claude', action: 'skill', skills: ['look'] }]));
  assert.deepEqual([adders(joined), railOrder(joined).slice(0, 5)], [[BEFORE, 'Add a step after Write'], ['+', 'implement', 'write', 'look', '+']]);

  const reading = await withFile(readsBy());
  const shared = { ...reading, nodes: reading.nodes.map((node) => (node.type === 'step' && node.id === 'human-review' ? { ...node, added_in: 'shared' } : node)) };
  for (const [name, of, given] of [
    ['no field', { ...selection, own_step_places: undefined }, {}], ['no places', { ...selection, own_step_places: [] }, {}],
    ['no edit', selection, { can_edit_overlay: false }], ['no form', selection, { form: undefined }],
  ] as const) {
    assert.deepEqual(adders(await openSteps(of, given)), [], name);
  }
  assert.deepEqual(adders(await openSteps({ ...selection, own_step_places: [beforeIt] })), [BEFORE]);
  assert.deepEqual(adders(await openSteps({ ...selection, workspace: '_shared' }, { workspaces: ['app'] })), [BEFORE, AFTER]);
  // Where one of the shared file is removed is said to whoever cannot edit too.
  for (const canEdit of [true, false]) {
    const reader = await openSteps(shared, { can_edit_overlay: canEdit });
    stepButton(reader, 'human-review').click();
    assert.deepEqual([inspector(reader).textContent.endsWith('This step comes from workflows/_shared.yaml, so it is removed there.'), control(reader, 'step:remove:human-review')], [true, undefined], String(canEdit));
  }

  // While a choice is under way the controls are off, and so are these.
  stepButton(page, 'implement').click();
  await press(page, 'fm:steps.implement.effort=high');
  assert.deepEqual(adders(page), []);
  overlayReads(page).at(-1)!.fail('cut');
  await page.flush();
  assert.deepEqual(adders(page), [BEFORE, AFTER]);
});

test('workflow step: "Add a step" that had the focus when the controls went off gets it back with them, on either side of Implement', async () => {
  await withWorld({ app: STARTER }, async (world) => {
    for (const [add, level] of [[ADD_BEFORE, 'low'], [ADD_AFTER, 'max']] as const) {
      const page = await openCompare(world, '#workflow?ws=app');
      stepButton(page, 'implement').click();
      await clicked(world, page, `fm:steps.implement.effort=${level}`);
      control(page, add)!.focus();
      assert.equal(await ctrlS(page), true);
      assert.deepEqual([world.waiting(page), adders(page)], [['save app'], []], add);
      await world.settle(page);
      assert.deepEqual([adders(page), page.document.activeElement === control(page, add), await world.text('app')], [[BEFORE, AFTER], true, `${STARTER}steps:\n  implement:\n    effort: ${level}\n`], add);
    }
  });
});

test('workflow step: "Enabled" says of a step that is on and does not run that the reviews are off, to whoever cannot edit too; nothing of one that is off, while the reviews are on, and in an answer without the field', async () => {
  const REVIEWS_OFF = 'It does not run while the reviews are off (SF_REVIEW=off).';
  const [on, off] = [await withFile(readsBy()), await withFile(readsBy('enabled: false'))];
  const reviewsOff = { ...OWN, own_step: 'reviews_off' };
  for (const [name, selection, given, expected] of [
    ['on', on, { form: reviewsOff }, REVIEWS_OFF], ['on, no edit', on, { form: reviewsOff, can_edit_overlay: false }, REVIEWS_OFF],    ['off', off, { form: reviewsOff }, null], ['it runs', on, {}, null], ['no field', on, { form: FORM }, null],
  ] as const) {
    const page = await openSteps(selection, given);
    stepButton(page, 'human-review').click();
    assert.equal(settingRows(page).Enabled!.includes('It does not run'), expected !== null, name);
    assert.ok(expected === null || settingRows(page).Enabled!.includes(expected), name);
  }
});

test('workflow step: "New step" reads the skills, says so, why they could not be read, with Retry, and that there is none; the search takes the words of a name or a description, without the spaces around them and in capitals too; a name that no workflow file takes is neither listed nor counted', async () => {
  const selection = await classic();
  const page = await openSteps(selection);
  const sentence = (of: Page): string => inspector(of).querySelector('p')!.textContent;
  await press(page, 'step:add:implement');
  assert.deepEqual([detailsTitle(page), inspector(page).getAttribute('aria-label'), focusOn(page), underSearch(page), search(page).getAttribute('placeholder')], ['New step', 'New step', 'step:search', 'Reading the skills…', null]);
  assert.equal(sentence(page), 'Claude reads the change by the skill you choose: once, right after Implement and before the reviews. It changes nothing itself.');
  // What is typed before the answer holds after it.
  assert.deepEqual(searchFor(page, 'td'), []);
  skillReads(page).at(-1)!.fail('cut');
  await page.flush();
  assert.equal(underSearch(page), 'The skills could not be read (cut).Retry');
  await press(page, 'step:retry');
  assert.deepEqual([underSearch(page), focusOn(page), skillReads(page).length], ['Reading the skills…', 'step:search', 2]);
  skillReads(page).at(-1)!.respond(200, { skills: SKILLS });
  await page.flush();
  assert.deepEqual([listed(page), search(page).value, focusOn(page), search(page).getAttribute('placeholder')], [['tdd'], 'td', 'step:search', 'Search the 3 installed skills…']);
  assert.deepEqual([searchFor(page, ''), searchFor(page, '  PERSON '), searchFor(page, 'human-r'), searchFor(page, 'n')], [['human-review', 'look', 'tdd'], ['human-review'], ['human-review'], ['human-review', 'tdd']]);
  assert.deepEqual([searchFor(page, 'nothing has this'), underSearch(page), focusOn(page)], [[], 'No skill has these words.', 'step:search']);
  assert.deepEqual([searchFor(page, 'human'), inspector(page).querySelector('.ws-skill span')!.textContent], [['human-review'], 'Reads a change the way a Person would.']);

  // Opened again it reads again, with an empty search; no skill, and none that a file takes.
  for (const skills of [[], SKILLS.slice(3)]) {
    await press(page, 'step:cancel');
    await openNew(page, skills);
    assert.deepEqual([search(page).value, underSearch(page), search(page).getAttribute('placeholder')], ['', 'No skills installed: npx skills add <source> installs one.', null]);
  }
  // One skill is no plural. Each place has its own sentence: before Implement, behind the steps that are
  // there, and behind an Implement with another name.
  const CHANGES = 'It changes nothing itself.';
  const joins = await withFile(readsBy());
  for (const [of, add, expected] of [
    [selection, ADD_BEFORE, `Claude reads the Task and the code by the skill you choose: once, before the Implementer begins. ${CHANGES}`],
    [joins, ADD_BEFORE, `Claude reads the Task and the code by the skill you choose: once, before the Implementer begins. ${CHANGES}`],
    [joins, ADD_AFTER, `Claude reads the change by the skill you choose: once, after the other steps there and before the reviews. ${CHANGES}`],
    [twoImplements(), 'step:add:write', `Claude reads the change by the skill you choose: once, right after Write. ${CHANGES}`],
  ] as const) {
    const other = await openSteps(of);
    await openNew(other, [skillRow('look')], add);
    assert.deepEqual([sentence(other), search(other).getAttribute('placeholder')], [expected, 'Search the 1 installed skill…']);
  }
});

test('workflow step: "Cancel" and Escape lead back to "Add a step", and drop an addition under way; an answer of the skills after the panel was closed, or for another workspace, changes nothing; another step and the YAML view close it', async () => {
  const selection = await classic();
  const page = await openSteps(selection);
  const closed = (): unknown[] => [detailsTitle(page), focusOn(page), page.location.hash];
  for (const add of [ADD_BEFORE, ADD_AFTER]) {
    for (const leave of [() => control(page, 'step:cancel')!.click(), () => page.key('Escape'), () => {
      control(page, 'step:skill:look')!.focus();
      page.key('Escape');
    }]) {
      control(page, add)!.focus();
      await openNew(page, SKILLS, add);
      assert.equal(focusOn(page), 'step:search');
      leave();
      await page.flush();
      assert.deepEqual(closed(), ['Choose a step', add, '#workflow']);
    }
  }
  await press(page, 'step:add:implement');
  page.key('Escape');
  await page.flush();
  const late = skillReads(page).at(-1)!;
  late.respond(200, { skills: SKILLS });
  await page.flush();
  assert.deepEqual(closed(), ['Choose a step', 'step:add:implement', '#workflow']);
  // Opened again before an older answer: only its own counts.
  await press(page, 'step:add:implement');
  await press(page, 'step:cancel');
  await press(page, 'step:add:implement');
  skillReads(page).at(-2)!.respond(200, { skills: [skillRow('older')] });
  await page.flush();
  assert.equal(underSearch(page), 'Reading the skills…');
  skillReads(page).at(-1)!.respond(200, { skills: SKILLS });
  await page.flush();

  // An addition under way, then Cancel: its answer is dropped, and nothing is unsaved.
  control(page, 'step:skill:look')!.focus();
  await press(page, 'step:skill:look');
  assert.deepEqual([inspector(page).querySelector('.fm-note')!.textContent, focusOn(page), control(page, 'step:skill:tdd')!.disabled, control(page, 'step:skill:look')!.getAttribute('aria-disabled')], ['Checking your choice…', 'step:skill:look', true, 'true']);
  overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
  await page.flush();
  const asked = checksOf(page).at(-1)!;
  assert.deepEqual(JSON.parse(asked.body!), { content: STARTER, add: { after: 'implement', id: 'look', skill: 'look' } });
  await press(page, 'step:cancel');
  assert.deepEqual(closed(), ['Choose a step', 'step:add:implement', '#workflow']);
  asked.respond(200, { ok: true, result: { ...passes(STARTER, selection), content: `${STARTER}# added\n` } });
  await page.flush();
  assert.deepEqual([detailsTitle(page), root(page).querySelector('.fm-bar') === null], ['Choose a step', true]);

  // The same where the read of the file, or the check of the text it read, fails only then: nothing is said
  // of the addition, and the choice begun meanwhile stays under way.
  const EFFORT = 'steps.implement.effort';
  const underEffort = (): string => inspector(page).querySelectorAll('dd').find((node) => node.dataset.wf === `row:${EFFORT}`)!.querySelector('.fm-note')!.textContent;
  for (const [name, fail] of [
    ['the read', async (request: FetchRequest) => request.fail('cut')],
    ['the check', async (request: FetchRequest, before: () => void) => {
      request.respond(200, { ...fileOf(STARTER, selection), check: null });
      await page.flush();
      before();
      checksOf(page).at(-1)!.respond(200, refused('Not this text.'));
    }],
  ] as const) {
    for (const next of [false, true]) {
      await openNew(page);
      await press(page, 'step:skill:look');
      const request = overlayReads(page).at(-1)!;
      const leave = (): void => {
        control(page, 'step:cancel')!.click();
        if (next) {
          stepButton(page, 'implement').click();
          control(page, `fm:${EFFORT}=high`)!.click();
        }
      };
      if (name === 'the read') {
        leave();
        await page.flush();
      }
      await fail(request, leave);
      await page.flush();
      const at = `${name}, ${next ? 'a choice under way' : 'nothing else'}`;
      if (next) {
        assert.deepEqual([detailsTitle(page), underEffort(), control(page, `fm:${EFFORT}=low`)!.disabled, adders(page)], ['Implement', 'Checking your choice…', true, []], at);
        // The choice ends as its own answer says.
        overlayReads(page).at(-1)!.fail('gone');
        await page.flush();
        assert.equal(underEffort(), 'Not changed. The workflow file could not be read (gone).', at);
        page.key('Escape');
        await page.flush();
      } else {
        assert.deepEqual([...closed(), root(page).querySelectorAll('.err-text').map((node) => node.textContent)], ['Choose a step', 'step:add:implement', '#workflow', []], at);
      }
    }
  }

  // Another step, the other view and another workspace close it.
  await openNew(page);
  stepButton(page, 'commit').click();
  assert.equal(detailsTitle(page), 'Commit');
  await openNew(page);
  await pickView(page, 'yaml');
  overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
  await page.flush();
  await pickView(page, 'steps');
  assert.notEqual(detailsTitle(page), 'New step');
  await press(page, 'step:add:implement');
  await pickEntry(page, 'web');
  reads(page).at(-1)!.respond(200, { ...editable({ ...selection, workspace: 'web' }), form: OWN });
  await page.flush();
  skillReads(page).at(-1)!.respond(200, { skills: SKILLS });
  await page.flush();
  assert.deepEqual([detailsTitle(page), listed(page)], ['Choose a step', []]);
});

test('workflow step: a skill clicked adds the step, numbered on where the workflow has the ID as a step or a group; then it is open with the focus on "What it finds"; a refusal keeps the panel and says why; where another step was opened meanwhile, that stays', async () => {
  const [selection, added] = [await withFile(), await withFile(readsBy())];
  const text = `${STARTER}${readsBy().join('\n')}\n`;
  const page = await openSteps(selection);
  await openNew(page, [skillRow('human-review'), skillRow('implement'), skillRow('review_round')]);
  for (const [skill, id] of [['implement', 'implement-2'], ['review_round', 'review_round-2']] as const) {
    control(page, `step:skill:${skill}`)!.focus();
    await press(page, `step:skill:${skill}`);
    overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
    await page.flush();
    assert.deepEqual(JSON.parse(checksOf(page).at(-1)!.body!).add, { after: 'implement', id, skill });
    checksOf(page).at(-1)!.respond(200, refused('Skill 1 is not installed.'));
    await page.flush();
    assert.deepEqual([detailsTitle(page), inspector(page).querySelector('.fm-note')!.textContent, focusOn(page)], ['New step', 'Not added. Skill 1 is not installed.', `step:skill:${skill}`]);
  }
  const add = async (meanwhile: () => void = () => undefined): Promise<void> => {
    await press(page, 'step:skill:human-review');
    overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
    await page.flush();
    meanwhile();
    checksOf(page).at(-1)!.respond(200, { ok: true, result: { ...passes(text, added), content: text } });
    await page.flush();
  };
  const changes = (): string[] => root(page).querySelectorAll('.fm-bar .fm-changes li').map((node) => node.textContent);
  await add();
  // The place goes with the row of the draft: behind the step that was added.
  assert.deepEqual([detailsTitle(page), focusOn(page), changes(), railOrder(page).slice(0, 5)], ['Human review', 'fm:steps.human-review.findings=fix', ['Added: Human review'], ['+', 'implement', 'human-review', '+', 'fix']]);
  assert.ok(stepButton(page, 'human-review').getAttribute('aria-pressed') === 'true');
  // "Undo all" takes it away again, and the place is right behind Implement.
  await press(page, 'undo');
  assert.deepEqual([railKeys(page).includes('human-review'), railOrder(page).slice(0, 4)], [false, ['+', 'implement', '+', 'review_round']]);
  await openNew(page);
  await add(() => {
    stepButton(page, 'commit').click();
    stepButton(page, 'commit').focus();
  });
  assert.deepEqual([detailsTitle(page), page.document.activeElement?.dataset.wfstep, changes()], ['Commit', 'commit', ['Added: Human review']]);
});

test('workflow step: what a step with the action skill says, with one skill and with two, for both values of "What it finds", with a condition of its own and in an older answer; a step with another action keeps its words; whoever cannot edit reads all of it without controls', async () => {
  const words = (page: Page, key: string): string[] => {
    stepButton(page, key).click();
    const row = rowOf(page, key);
    const said = [own(row, 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(row, 'wp-does')[0]!.textContent];
    // The rail and the details say the same.
    assert.equal(inspector(page).querySelector('.wf-purpose')!.textContent, `Claude ${said[1]}`);
    assert.equal(inspector(page).querySelector('.wf-when')!.textContent, `Runs ${said[0]!.charAt(0).toLowerCase()}${said[0]!.slice(1)}.`);
    return said;
  };
  const AFTER = 'once, right after Implement';
  const FIX = 'What it asks to change goes to a fix before the reviews.';
  const COMMENTS = 'Its comments stay on the job\'s page.';
  const two = (lines: string[]): string[] => lines.map((line) => line.replace('[human-review]', '[human-review, look]'));
  for (const [lines, when, does, finds] of [
    [readsBy(), AFTER, `Claude reads the change by the skill human-review. ${FIX}`, 'goes to a fix · the factory\'s own'],
    [readsBy('findings: fix'), AFTER, `Claude reads the change by the skill human-review. ${FIX}`, 'goes to a fix · set for this workspace'],
    [two(readsBy('findings: comments')), AFTER, `Claude reads the change by the skills human-review and look. ${COMMENTS}`, 'stays as comments · set for this workspace'],
    [two(readsBy('when: {fact: claude_review_eligible, equals: true}')), 'when claude_review_eligible = true',`Claude reads the change by the skills human-review and look. ${FIX}`, 'goes to a fix · the factory\'s own'],
  ] as const) {
    const selection = await withFile(lines);
    for (const canEdit of [true, false]) {
      const page = await openSteps(selection, { can_edit_overlay: canEdit });
      assert.deepEqual(words(page, 'human-review'), [when, does]);
      const row = inspector(page).querySelectorAll('dd').find((node) => node.dataset.wf === 'row:steps.human-review.findings')!;
      assert.equal(row.querySelector('.wf-value')!.textContent, finds);
      assert.deepEqual([offered(page, 'steps.human-review.findings'), control(page, 'step:remove:human-review') !== undefined, inspector(page).querySelectorAll('dd button').length > 0],
        canEdit ? [finds.startsWith('goes') ? ['Goes to a fix*', 'Stays as comments'] : ['Goes to a fix', 'Stays as comments*'], true, true] : [[], false, false]);
    }
    // An older answer does not say what becomes of what it finds.
    const older = await openSteps({ ...selection, choices: undefined, nodes: selection.nodes.map((node) => (node.type === 'step' ? { ...node, findings: undefined, findings_in: undefined, added_in: undefined } : node)) });
    assert.deepEqual(words(older, 'human-review'), [when, does.replace(` ${FIX}`, '').replace(` ${COMMENTS}`, '')]);
    assert.deepEqual([settingRows(older)['What it finds'], control(older, 'step:remove:human-review')], [undefined, undefined]);
  }
  const other = await openSteps(await withFile(['insert_after:', '  - after: clean', '    step: {id: polish, executor: claude, action: simplify}']));
  assert.deepEqual(words(other, 'polish'), ['In sequence', 'Runs the configured action.']);
  assert.equal(settingRows(other)['What it finds'], undefined);
});

// A value of the open step, without its controls.
const valueAt = (page: Page, at: string): string => inspector(page).querySelectorAll('dd').find((node) => node.dataset.wf === `row:${at}`)!.querySelector('.wf-value')!.textContent;
// The lines of a file that adds steps with the action skill before Implement.
const readsBefore = (...steps: string[]): string[] => ['insert_before:', ...steps.map((step) => `  - {before: implement, step: {action: skill, ${step}}}`)];

test('workflow step: a reader before Implement says that it reads the Task and the code before the Implementer begins and what becomes of its comments, on the rail and in the details, for one skill and for two, for Claude and for Codex, also when it is off and while the reviews are off', async () => {
  const GOES = 'Its summary and comments go to the Implementer with the first prompt.';
  const STOPS = 'A comment asking for a change stops the job before the first change.';
  const FIRST = 'goes to the first prompt';
  const HOLDS = 'a comment asking for a change stops the job';
  const readers = [
    ['plain', 'executor: claude, skills: [look]', 'Claude', 'skill look', GOES, `${FIRST} · the factory's own`],
    ['told', 'executor: codex, skills: [look, tdd], findings: comments', 'Codex', 'skills look and tdd', GOES, `${FIRST} · set for this workspace`],
    ['judge', 'executor: claude, skills: [look, tdd], findings: fail', 'Claude', 'skills look and tdd', STOPS, `${HOLDS} · set for this workspace`],
    ['codex_judge', 'executor: codex, skills: [tdd], findings: fail', 'Codex', 'skill tdd', STOPS, `${HOLDS} · set for this workspace`],
    ['off', 'executor: claude, skills: [tdd], optional: true, enabled: false', 'Claude', 'skill tdd', GOES, `${FIRST} · the factory's own`],
  ] as const;
  const selection = await withFile([...readsBefore(...readers.map(([id, more]) => `id: ${id}, ${more}`)), ...readsBy()]);
  for (const given of [{}, { form: { ...OWN, own_step: 'reviews_off' } }, { can_edit_overlay: false }]) {
    const page = await openSteps(selection, given);
    // They stand on the job's rail in their order, right before Implement.
    const canEdit = !('can_edit_overlay' in given);
    const order = railOrder(page);
    assert.deepEqual(order.slice(0, order.indexOf('implement') + 1), [...readers.map(([id]) => id), ...(canEdit ? ['+'] : []), 'implement']);
    for (const [id, , who, skills, then, finds] of readers) {
      const does = `${who} reads the Task and the code by the ${skills}. ${then}`;
      const row = rowOf(page, id);
      assert.deepEqual([own(row, 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(row, 'wp-does')[0]!.textContent], ['before the Implementer begins', does], id);
      stepButton(page, id).click();
      assert.deepEqual([inspector(page).querySelector('.wf-purpose')!.textContent, inspector(page).querySelector('.wf-when')!.textContent], [`${who} ${does}`, 'Runs before the Implementer begins.'], id);
      // Whoever can edit has both values as buttons under it, and a way to take the step out.
      const choices = [`Goes to the first prompt${finds.startsWith(FIRST) ? '*' : ''}`, `A comment asking for a change stops the job${finds.startsWith(HOLDS) ? '*' : ''}`];
      assert.deepEqual([valueAt(page, `steps.${id}.findings`), offered(page, `steps.${id}.findings`), control(page, `step:remove:${id}`) !== undefined], [finds, canEdit ? choices : [], canEdit], id);
      assert.doesNotMatch(inspector(page).textContent, /It does not run|reads the change|SF_REVIEW=off/, id);
      assert.match(inspector(page).textContent, /insert_before\[\]\.step \(the entry whose step\.id is this step's ID\)/, id);
    }
    // The reader after Implement keeps its words, also the one on the reviews.
    stepButton(page, 'human-review').click();
    assert.equal(inspector(page).querySelector('.wf-purpose')!.textContent, 'Claude Claude reads the change by the skill human-review. What it asks to change goes to a fix before the reviews.');
    assert.equal(inspector(page).querySelector('.wf-when')!.textContent, 'Runs once, right after Implement.');
    assert.equal(settingRows(page).Enabled!.includes('It does not run while the reviews are off (SF_REVIEW=off).'), 'form' in given);
  }
  // A step of the same row with another action has the place's time and the words of its own action.
  const nodes = selection.nodes.map((node) => (node.type !== 'step' ? node
    : node.id === 'plain' ? { ...node, action_handler: 'run', executor_kind: 'command', skills: [], findings: null } : node.id === 'told' ? { ...node, action_handler: 'question', executor_kind: 'builtin', skills: [], findings: null, question: 'Do we fly?' } : node));
  const others = await openSteps({ ...selection, nodes });
  assert.deepEqual(['plain', 'told'].map((id) => [own(rowOf(others, id), 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(rowOf(others, id), 'wp-does')[0]!.textContent]), [
    ['before the Implementer begins', 'The factory runs this step\'s command. Exit code 0 is a pass.'], ['before the Implementer begins', 'The job stops and asks you: “Do we fly?” Yes is a pass, No is a fail.'],
  ]);
  // A command and a question of the file itself: no choice, no way to take one out, and the place in the
  // file without the words about its entry.
  const typed = await openSteps(await withFile(['insert_before:', '  - {before: implement, step: {id: setup, action: run, shell: ./setup.sh, optional: true}}', '  - {before: implement, step: {id: ready, action: ask, text: Do we fly?, optional: true}}']));
  assert.deepEqual(railOrder(typed).slice(0, 4), ['setup', 'ready', '+', 'implement']);
  for (const id of ['setup', 'ready']) {
    stepButton(typed, id).click();
    assert.deepEqual([inspector(typed).querySelectorAll('dd button').length, root(typed).querySelector('.ws-remove')], [0, null], id);
    assert.match(inspector(typed).textContent, /insert_before\[\]\.step(?! \(the entry)/, id);
  }
});

test('workflow step: in a template whose group of the job\'s steps has the ID of the plan check, a reader before Implement keeps its words on the rail, in the details and at "What it finds"; a step that reads the plan keeps its own beside such a reader', async () => {
  const PLAN = 'Claude reads the plan by the skill look. A blocker or a major that it finds holds the start.';
  const TASK = 'Claude reads the Task and the code by the skill look.';
  const readers = readsBefore('id: told, executor: claude, skills: [look]', 'id: judge, executor: claude, skills: [look], findings: fail');
  const selection = await withFile(readers, 'task_check');
  assert.deepEqual(selection.nodes.flatMap((node) => (node.parent === 'task_check' && node.type === 'step' ? [node.id] : [])).slice(0, 3), ['told', 'judge', 'implement']);
  const said = (page: Page, id: string, row: FakeElement): unknown[] => {
    stepButton(page, id).click();
    const details = inspector(page);
    return [own(row, 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(row, 'wp-does')[0]!.textContent, details.querySelector('.wf-purpose')!.textContent, details.querySelector('.wf-when')!.textContent, valueAt(page, `steps.${id}.findings`)];
  };
  // Settings add a step that reads the plan only where no group has that ID.
  const planned = await withFile([...readers, 'insert_after:', '  - {after: task_check, step: {id: plan_look, executor: claude, action: skill, skills: [look]}}']);
  const [page, usual] = [await openSteps(selection), await openSteps(planned, { can_edit_overlay: false })];
  for (const [id, does, finds] of [
    ['told', `${TASK} Its summary and comments go to the Implementer with the first prompt.`, 'goes to the first prompt · the factory\'s own'],
    ['judge', `${TASK} A comment asking for a change stops the job before the first change.`, 'a comment asking for a change stops the job · set for this workspace'],
  ] as const) {
    for (const each of [page, usual]) {
      assert.deepEqual(said(each, id, rowOf(each, id)), ['before the Implementer begins', does, `Claude ${does}`, 'Runs before the Implementer begins.', finds], id);
    }
  }
  assert.deepEqual(said(usual, 'plan_look', subOf(usual, 'plan_look')), ['beside the plan check', PLAN, `Claude ${PLAN}`, RUNS_PLAN, 'fixed before the start · the factory\'s own']);
});

test('workflow step: in such a template the way back from a model and an effort of a reader, before Implement or after it, leads to what the reviews use, not to the plan check\'s values; a step that reads the plan goes back to those', async () => {
  const CHECK = ['planning:', '  task_check: {claude: {model: claude-sonnet-5-1, effort: low}}'];
  const env = { SF_REVIEW_MODEL: 'claude-opus-5-5', SF_REVIEW_EFFORT: 'medium' };
  const own = 'executor: claude, skills: [look], model: claude-haiku-5-1, effort: high';
  const readers = [...readsBefore(`id: told, ${own}`), 'insert_after:', `  - {after: implement, step: {id: back, action: skill, ${own}}}`];
  const ways = (page: Page, id: string): Array<string | undefined> => {
    stepButton(page, id).click();
    return ['model', 'effort'].map((field) => control(page, `fm:steps.${id}.${field}:back`)?.textContent);
  };
  const below = (selection: Classic, id: string): unknown[] => ['model', 'effort'].map((field) => selection.choices![`steps.${id}.${field}`]!.below);
  const REVIEWS = [{ value: 'claude-opus-5-5', from: 'setting', setting: 'SF_REVIEW_MODEL' }, { value: 'medium', from: 'setting', setting: 'SF_REVIEW_EFFORT' }];
  for (const group of ['task_check', 'job']) {
    const selection = await withFile([...CHECK, ...readers], group, env);
    const page = await openSteps(selection);
    for (const id of ['told', 'back']) {
      assert.deepEqual([below(selection, id), ways(page, id)], [REVIEWS, ['Use the factory\'s value: Opus 5.5', 'Use the factory\'s value: medium']], `${group}, ${id}`);
    }
  }
  const planned = await withFile([...CHECK, ...readers, `  - {after: task_check, step: {id: plan_look, action: skill, ${own}}}`], 'job', env);
  assert.deepEqual(below(planned, 'plan_look'), [{ value: 'claude-sonnet-5-1', from: 'task_check', setting: null }, { value: 'low', from: 'task_check', setting: null }]);
  assert.deepEqual(ways(await openSteps(planned), 'plan_look'), ['Use the plan check\'s value: Sonnet 5.1', 'Use the plan check\'s value: low']);
});

test('workflow step: an address of a reader before Implement brings its whole row into view, and before that the row of Implement; one of the step after Implement the name alone', async (t) => {
  const selection = await withFile([...readsBefore('id: first, executor: claude, skills: [look]', 'id: second, executor: claude, skills: [tdd]'), ...readsBy()]);
  // What is scrolled to, in its order. The last one is in view for sure.
  const scrolled: string[] = [];
  t.mock.method(FakeElement.prototype, 'scrollIntoView', function (this: FakeElement) {
    scrolled.push(this.dataset.wfrow === undefined ? `the name ${this.dataset.wfstep}` : `the row ${this.dataset.wfrow}`);
  });
  for (const [key, expected] of [['first', ['the row implement', 'the row first']], ['second', ['the row implement', 'the row second']], ['human-review', ['the name human-review']]] as const) {
    scrolled.length = 0;
    await openSteps(selection, {}, `#workflow/${key}`);
    assert.deepEqual(scrolled, expected, key);
  }
});

test('workflow step: a command of a workspace\'s own workflow says what runs and its time limit; under the ID of a step that the page describes, a command and a step with the action skill keep the words of an own step', async () => {
  const COMMAND = 'The factory runs this step\'s command. Exit code 0 is a pass.';
  const selection = await withFile(readsBy());
  // The page with one step of the sample in the place of the skill step.
  const withStep = (id: string, more: Record<string, unknown>): Promise<Page> =>
    openSteps({ ...selection, nodes: selection.nodes.map((node) => (node.type === 'step' && node.id === 'human-review' ? { ...node, id, ...more } : node)) });
  const said = (page: Page, id: string): string[] => {
    const row = rowOf(page, id);
    return [own(row, 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(row, 'wp-does')[0]!.textContent];
  };
  const run = { action_handler: 'run', executor_kind: 'command', skills: [] };
  const after = 'once, right after Implement';
  const command = await withStep('launch', run);
  assert.deepEqual(said(command, 'launch'), [after, COMMAND]);
  stepButton(command, 'launch').click();
  assert.equal(settingRows(command)['Time limit'], '10 min · the factory\'s own');
  const limited = await withStep('launch', { ...run, timeout_ms: 5 * 60_000 });
  stepButton(limited, 'launch').click();
  assert.equal(settingRows(limited)['Time limit'], '5 min (this step)');
  const words = said(await openSteps(selection), 'human-review');
  for (const [more, expected] of [[{ ...run, origin: 'template' }, [words[0]!, COMMAND]], [{ origin: 'template' }, words]] as const) {
    const named = await withStep('tests', more);
    assert.deepEqual(said(named, 'tests'), expected);
    assert.equal(stepButton(named, 'tests').textContent.includes('Tests'), true);
    // The page's own line about the stops of the step evidence is no line of an own step.
    assert.equal(own(rowOf(await withStep('evidence', more), 'evidence'), 'wp-stops').length, 0);
  }
  // A question, under a name of its own and under the ID of a step that the page describes.
  for (const id of ['go_ahead', 'tests']) {
    const asking = await withStep(id, { action_handler: 'question', executor_kind: 'builtin', skills: [], origin: 'template', question: 'Do we fly?' });
    assert.deepEqual(said(asking, id), [after, 'The job stops and asks you: “Do we fly?” Yes is a pass, No is a fail.']);
    assert.deepEqual(own(rowOf(asking, id), 'wp-title')[0]!.querySelectorAll('.wp-tag').map(({ textContent }) => textContent), ['You']);
  }
});

// ---------- The steps that read a plan ----------

// The lines of a file whose plan check has a model and an effort for its Claude, and which adds a step
// that reads the plan and is on, and one that is off, with values and a list of skills of its own.
const PLANNED = [
  'planning:', '  task_check:', '    claude:', '      model: claude-sonnet-5-5', '      effort: high', 'insert_after:',
  '  - after: task_check', '    step: {id: plan_security, executor: claude, action: skill, skills: [security-audit]}',
  '  - after: task_check', '    step: {id: plan_words, executor: claude, action: skill, skills: [look, tdd], model: claude-opus-5-6, effort: low, findings: comments, timeout_ms: 600000, optional: true, enabled: false}',
];
const subsOf = (page: Page, row: string): FakeElement[] => rowOf(page, row).querySelectorAll('li.wp-sub');
const subOf = (page: Page, id: string): FakeElement => root(page).querySelectorAll('li.wp-sub').find((node) => node.dataset.wfrow === id)!;
const titleOf = (sub: FakeElement): string[] => own(sub, 'wp-title')[0]!.querySelectorAll('.wp-tag, .wp-offtag, .wp-when').map((node) => node.textContent);
const partNames = (page: Page): string[] => (inspector(page).children as FakeElement[]).map((node) => (node.className === 'wf-part' ? node.querySelector('h4')!.textContent : node.className));
const RUNS_PLAN = 'Runs whenever the plan check runs, at the same time and in a session of its own. A plan that needs no plan check starts without it.';

test('workflow plan step: under Plan check on the rail with who reads, when, what it does and the model and effort, the plan check\'s where it has none; its details with their origins, when it runs and what it costs; the same while the reviews are off, and without controls for whoever cannot edit', async () => {
  const selection = await withFile(PLANNED);
  const SECURITY = 'Claude reads the plan by the skill security-audit. A blocker or a major that it finds holds the start.';
  const WORDS = 'Claude reads the plan by the skills look and tdd. Its comments stay on the ticket\'s page.';
  for (const given of [{}, { form: { ...OWN, own_step: 'reviews_off' } }, { can_edit_overlay: false }]) {
    const page = await openSteps(selection, given);
    const edits = !('can_edit_overlay' in given);
    // Each on the rail once, in the file's order, and Fix under Implement as ever.
    assert.deepEqual([subsOf(page, 'task_check'), subsOf(page, 'implement')].map((subs) => subs.map((sub) => sub.dataset.wfrow)), [['plan_security', 'plan_words'], ['fix']]);
    assert.deepEqual(railKeys(page).filter((key) => /^plan_(?!revision)/.test(key)), ['plan_security', 'plan_words']);
    const [security, words, fix] = [subOf(page, 'plan_security'), subOf(page, 'plan_words'), subOf(page, 'fix')];
    assert.deepEqual([titleOf(security), titleOf(words), titleOf(fix)], [['Claude', 'beside the plan check'], ['Claude', 'off in this workspace', 'beside the plan check'], []]);
    assert.deepEqual([own(security, 'wp-does')[0]!.textContent, own(words, 'wp-does')[0]!.textContent], [SECURITY, WORDS]);
    assert.deepEqual([pairs(security), pairs(words)], [['Model|Sonnet 5.5', 'Effort|high'], []]);
    assert.deepEqual([security, words].map((sub) => [sub.classList.contains('wp-off'), sub.dataset.actors, sub.querySelector('.wp-subdot')!.className.includes('wp-optional')]), [[false, 'claude', false], [true, 'claude', true]]);

    stepButton(page, 'plan_security').click();
    assert.deepEqual([detailsTitle(page), inspector(page).querySelector('.wf-purpose')!.textContent, inspector(page).querySelector('.wf-when')!.textContent], ['Plan security', `Claude ${SECURITY}`, RUNS_PLAN]);
    assert.deepEqual(partNames(page), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'Cost', 'What the workspace overlay may change', 'wf-origin', ...(edits ? ['ws-remove'] : [])]);
    assert.equal(partOf(page, 'Cost')!.querySelector('p')!.textContent, 'One more Claude session at every check of a plan. What it took stands on the ticket\'s page.');
    const values = (): Array<[string, string]> => {
      const cells = partOf(page, 'Settings')!.querySelectorAll('dt, dd');
      return cells.flatMap((cell, index): Array<[string, string]> => (index % 2 === 1 ? [] : [[cell.textContent, (cells[index + 1]!.querySelector('.wf-value') ?? cells[index + 1]!.children[0] as FakeElement).textContent]]));
    };
    assert.deepEqual(values(), [
      ['Model', 'Sonnet 5.5 · as the plan check'], ['Effort', 'high · as the plan check'], ['Skills', 'security-audit · set for this workspace'],
      ['What it finds', 'fixed before the start · the factory\'s own'], ['Enabled', 'on · the factory\'s own'],
    ]);
    assert.deepEqual(offered(page, 'steps.plan_security.effort'), edits ? ['low', 'high*'] : []);
    assert.deepEqual(offered(page, 'steps.plan_security.findings'), edits ? ['Fixed before the start*', 'Stays as comments'] : []);
    // The reviews that are off say nothing of it.
    assert.doesNotMatch(inspector(page).textContent, /SF_REVIEW|Turn limit/);

    stepButton(page, 'plan_words').click();
    assert.equal(inspector(page).querySelector('.wf-when')!.textContent, RUNS_PLAN);
    assert.deepEqual(values(), [
      ['Model', 'Opus 5.6 · set for this workspace'], ['Effort', 'low · set for this workspace'], ['Time limit', '10 min (this step)'], ['Skills', 'look, tdd · set for this workspace'],
      ['What it finds', 'stays as comments · set for this workspace'], ['Optional', 'yes: a workspace may turn it off'], ['Enabled', 'off · set for this workspace'],
    ]);
    assert.deepEqual(offered(page, 'steps.plan_words.findings'), edits ? ['Fixed before the start', 'Stays as comments*'] : []);
    // Its own values are given back to the plan check's.
    assert.deepEqual(['model', 'effort'].map((field) => control(page, `fm:steps.plan_words.${field}:back`)?.textContent), edits ? ['Use the plan check\'s value: Sonnet 5.5', 'Use the plan check\'s value: high'] : [undefined, undefined]);
  }
  // A plan check without values of its own: what decides there decides here.
  const bare = await openSteps(await withFile(PLANNED.slice(5)));
  assert.deepEqual(pairs(subOf(bare, 'plan_security')), pairs(rowOf(bare, 'task_check')).slice(0, 2).map((pair) => pair.replace('Claude m', 'M').replace('Claude e', 'E')));
  stepButton(bare, 'plan_security').click();
  assert.match(inspector(bare).querySelector('dd')!.textContent, /^Claude Code default · as the plan check/);
});

test('workflow plan step: one that Codex reads names Codex on the rail and in its details, with the values, the efforts and the settings of Codex', async () => {
  const page = await openSteps(await withFile([
    ...PLANNED.slice(0, 6), '  - after: task_check', '    step: {id: plan_security, executor: codex, action: skill, skills: [security-audit]}',
    '  - after: task_check', '    step: {id: plan_words, executor: codex, action: skill, skills: [look], model: gpt-5.6-terra, effort: low, findings: comments}',
  ]));
  assert.deepEqual([titleOf(subOf(page, 'plan_security')), own(subOf(page, 'plan_security'), 'wp-does')[0]!.textContent, subOf(page, 'plan_security').dataset.actors], [
    ['Codex', 'beside the plan check'], 'Codex reads the plan by the skill security-audit. A blocker or a major that it finds holds the start.', 'codex',
  ]);
  stepButton(page, 'plan_security').click();
  assert.equal(partOf(page, 'Cost')!.querySelector('p')!.textContent, 'One more Codex session at every check of a plan. What it took stands on the ticket\'s page.');
  assert.match(partOf(page, 'Settings')!.textContent, /SF_CODEX_MODEL.*SF_CODEX_EFFORT/);
  assert.doesNotMatch(partOf(page, 'Settings')!.textContent, /as the plan check|Sonnet/);
  assert.deepEqual(offered(page, 'steps.plan_security.effort').map((choice) => choice.replace('*', '')), FORM.efforts.codex);
  stepButton(page, 'plan_words').click();
  const rows = settingRows(page);
  assert.deepEqual([rows.Model, rows.Effort].map((value) => value!.split(' · ')[0]), ['gpt-5.6-terra', 'low']);
});

test('workflow plan step: with Codex alone checking, Plan check\'s details call a value of Claude\'s not used only where no step that is on takes it', async () => {
  const UNUSED = 'Not used: only Codex checks.';
  const step = (more: string): string[] => ['insert_after:', '  - after: task_check', `    step: {id: plan_security, executor: claude, action: skill, skills: [security-audit]${more}}`];
  for (const [added, unused] of [
    [[], ['Claude model', 'Claude effort', 'Claude turn limit']],
    [step(', enabled: false, optional: true'), ['Claude model', 'Claude effort', 'Claude turn limit']],
    [step(''), []],
    // Its own model and effort take the place of the plan check's; the turns are always the plan check's.
    [step(', model: claude-opus-5-6'), ['Claude model']],
    [step(', model: claude-opus-5-6, effort: low'), ['Claude model', 'Claude effort']],
    [step('').map((line) => line.replace('executor: claude', 'executor: codex')), ['Claude model', 'Claude effort', 'Claude turn limit']],
  ] as const) {
    const page = await openSteps(await withFile(['planning:', '  task_check: {executor: codex, claude: {skills: [look]}}', ...added]), {}, '#workflow/plan:task_check');
    const said = Object.entries(settingRows(page)).filter(([, value]) => value.includes(UNUSED)).map(([name]) => name);
    assert.deepEqual(said, [...unused, 'Claude skills'], added.at(-1) ?? 'no step');
  }
});

test('workflow plan step: Plan check\'s details name each one that is on as a link to it, and Close leads the focus back to the step\'s name; without one that is on the part is absent; beside the text the link leads to the step\'s lines', async () => {
  const selection = await withFile(PLANNED);
  const page = await openSteps(selection, {}, '#workflow/plan:task_check');
  assert.deepEqual(partNames(page).slice(0, 6), ['wf-ihead', 'wf-purpose', 'wf-when', 'Settings', 'Also reads this plan', 'Routes']);
  const links = (of: Page): FakeElement[] => partOf(of, 'Also reads this plan')?.querySelectorAll('button') ?? [];
  assert.deepEqual(links(page).map((link) => link.textContent), ['Plan security']);
  links(page)[0]!.focus();
  links(page)[0]!.click();
  assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'plan_security')], ['Plan security', true]);
  control(page, 'close')!.focus();
  control(page, 'close')!.click();
  assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'plan_security')], ['Choose a step', true]);
  // The step has an address of its own.
  assert.equal(detailsTitle(await openSteps(selection, {}, '#workflow/plan_words')), 'Plan words');
  for (const lines of [[], [...PLANNED.slice(0, 6), ...PLANNED.slice(8)]]) {
    const without = await openSteps(await withFile(lines), {}, '#workflow/plan:task_check');
    assert.equal(partOf(without, 'Also reads this plan'), undefined);
  }
  const text = `${STARTER}${PLANNED.join('\n')}\n`;
  const beside = await openText(text, selection);
  assert.equal(detailsTitle(beside), 'Plan check');
  links(beside)[0]!.click();
  const field = source(beside);
  // The first line of its entry: "- after: task_check", right above the one with its ID.
  const ahead = text.slice(0, field.selectionStart!).split('\n').length;
  assert.deepEqual([detailsTitle(beside), beside.document.activeElement === field, text.split('\n')[ahead]!.includes('id: plan_security')], ['Plan security', true, true]);
  // Where the page shows the workflow in force as text, the step has no name to lead to.
  const seen = await openSteps(selection, { can_edit_overlay: false }, '#workflow/plan:task_check');
  await pickView(seen, 'yaml');
  links(seen)[0]!.click();
  assert.deepEqual([detailsTitle(seen), focusOn(seen)], ['Plan security', 'title']);
});

test('workflow step: an added step\'s details name the settings that add it, a job\'s step and one that reads the plan alike, in the workspace\'s view and in the one of all workspaces', async () => {
  const entries = (after: string, id: string): string[] => ['insert_after:', `  - {after: ${after}, step: {id: ${id}, executor: claude, action: skill, skills: [tdd]}}`];
  // The words and the link in them, "<text> → <address>", for whoever can edit.
  const originAt = (page: Page, key: string): string[] => {
    stepButton(page, key).click();
    const origin = inspector(page).querySelector('.wf-origin')!;
    return [origin.textContent, ...origin.querySelectorAll('a').map((link) => `${link.textContent} → ${link.href}`)];
  };
  const linked = (entry: string, name: string, id: string): string[] => [`Added in ${name}`, `${name} → #workflow?ws=${entry}&view=yaml&step=${id}`];
  const READER = { can_edit_overlay: false };
  const template = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  const show = (workspace: string, lines: string[]) => projectWorkflowView(workspace, buildWorkflow('classic', template, { workspace, text: `${STARTER}${lines.join('\n')}\n` }), workspace === '_shared' ? undefined : { read_checkout: '/srv/app' }, loadConfig({ HOME: '/srv/home' }));
  for (const [after, id] of [['implement', 'reads_change'], ['task_check', 'reads_plan']] as const) {
    const lines = entries(after, id);
    assert.deepEqual(originAt(await openSteps(show('app', lines)), id), linked('app', 'Classic in app', id));
    assert.deepEqual(originAt(await openSteps(show('app', lines), READER), id), ['Added in Classic in app']);
    const shared = show('app', lines);
    // As the answer has a step of the shared file (test/workflow-shared-page.test.ts reads one from the disk).
    const from = <Step extends object>(step: Step): Step => ({ ...step, added_in: 'shared' });
    const ofAll = { ...shared, planning: { ...shared.planning!, ...(shared.planning!.steps === undefined ? {} : { steps: shared.planning!.steps.map(from) }) }, nodes: shared.nodes.map((node) => (node.id === id ? from(node) : node)) };
    for (const [selection, given] of [[ofAll, {}], [{ ...ofAll, workspace: '_shared' }, { workspaces: ['app'] }]] as const) {
      assert.deepEqual(originAt(await openSteps(selection, given), id), linked('_shared', 'Shared settings', id));
      assert.deepEqual(originAt(await openSteps(selection, { ...given, ...READER }), id), ['Added in Shared settings']);
    }
    assert.deepEqual(originAt(await openSteps(show('app', lines)), 'implement'), ['Template step']);
    // An older answer does not say which file adds the step.
    const unsaid = { ...shared, planning: { ...shared.planning!, steps: shared.planning!.steps?.map((step) => ({ ...step, added_in: undefined })) }, nodes: shared.nodes.map((node) => (node.id === id ? { ...node, added_in: undefined } : node)) };
    assert.deepEqual(originAt(await openSteps(unsaid), id), ['Inserted step']);
  }
});

test('workflow step: a skill whose name a step that reads the plan has as its ID is added under a number', async () => {
  const selection = await withFile(['insert_after:', '  - {after: task_check, step: {id: look, executor: claude, action: skill, skills: [look]}}']);
  const page = await openSteps(selection);
  await openNew(page);
  await press(page, 'step:skill:look');
  overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
  await page.flush();
  assert.deepEqual(JSON.parse(checksOf(page).at(-1)!.body!).add, { after: 'implement', id: 'look-2', skill: 'look' });
});

// ---------- After the job ----------

const sends = (id: string, to: string, text: string): string[] => ['  - after: merge', `    step: {id: ${id}, executor: builtin, action: message, to: ${to}, text: "${text}"}`];
const MESSAGES = ['insert_after:', ...sends('tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.'), ...sends('tell_team', 'SF_TEAM_SECRET', '{ticket} is merged: {title}\\n{link}')];
const ADDRESSES = { SF_TEAM_SECRET: true, SF_BOSS_SECRET: false };
const AT_MERGE = 'Sends this text after every merge in app, however the factory learns of it: its own merge, the Merge button, or a merge at your Git host.';
const TRIED = 'A message that does not get through is tried again after 5 minutes and once more 15 minutes later. Then you are told. The merge stays as it is.';
const NO_BOSS = 'There is no https address under SF_BOSS_SECRET. Until there is one, nothing is sent: add the line to secrets.env.';
const TEMPLATES = 'Nothing: what comes after the job is the template\'s.';
// The details' text in order, a part's under its heading.
const saysAll = (page: Page): Array<string | string[]> => (inspector(page).children as FakeElement[]).slice(1).map((node) => (node.className === 'wf-part' ? node.children.map((child) => child.textContent) : node.textContent));

test('workflow after the job: the line Done and the stages with the messages between Merge and Archive, drawn as the planning is; a message without an address looks as a step that is off; the actors, the links and the line under the title count them, and without this part all is as it was', async () => {
  const selection = await withFile(MESSAGES);
  const page = await openSteps(selection, { addresses: ADDRESSES });
  const band = root(page).querySelectorAll('.wp-band').at(-1)!;
  assert.deepEqual([band.getAttribute('aria-label'), band.querySelector('.wp-note')!.textContent], ['After the job', 'after the job, the change waits for its merge']);
  const rowText = (row: FakeElement): unknown[] => [
    row.dataset.wfrow, row.querySelector('.wp-name')!.textContent, row.querySelector('.wp-dot')!.className, row.querySelectorAll('.wp-tag').map((tag) => tag.textContent),
    row.querySelector('.wp-when')!.textContent, row.querySelector('.wp-does')!.textContent, pairs(row), row.querySelector('.wp-offtag')?.textContent, row.classList.contains('wp-off'),
  ];
  const [check, merge, archive] = selection.landing!.stages;
  assert.deepEqual(rowsOf(page, 'After the job').map(rowText), [
    ['merge_check', 'Merge check', 'wp-dot wp-optional wp-a-factory', ['Factory'], check!.when, check!.does, [], undefined, false],
    // The workspace leaves the merge to the user: the factory is no actor of it. When it is made says no setting's name.
    ['merge', 'Merge', 'wp-dot wp-ring wp-a-you', ['You'], 'by you, with the Merge button or at your Git host; by the factory itself where the workspace lets it', merge!.does, [], undefined, false],
    ['tell_boss', 'Tell boss', 'wp-dot wp-fill wp-a-factory', ['Factory'], 'right after the merge', 'Sends a message to the configured address.', ['Text|{ticket} is merged.'], 'no address', true],
    ['tell_team', 'Tell team', 'wp-dot wp-fill wp-a-factory', ['Factory'], 'right after the merge', 'Sends a message to the configured address.', ['Text|{ticket} is merged: {title}\n{link}'], undefined, false],
    ['archive', 'Archive', 'wp-dot wp-fill wp-a-factory', ['Factory'], archive!.when, archive!.does, [], undefined, false],
  ]);
  assert.deepEqual(railKeys(page).slice(-5), ['after_job:merge_check', 'after_job:merge', 'tell_boss', 'tell_team', 'after_job:archive']);
  // No control, and no name of an address or of a setting, on the rail; none in "Choose a step" either.
  const settings = selection.landing!.stages.flatMap((stage) => stage.settings.map(({ name }) => name));
  assert.ok(settings.includes('auto_land') && settings.includes('test_command'));
  assert.deepEqual([band.querySelectorAll('.wp-value, .ws-add'), /SF_/.test(shownText(band))], [[], false]);
  assert.deepEqual(settings.filter((name) => `${shownText(band)} ${shownText(inspector(page))}`.includes(name)), []);
  // The chip You keeps Merge and dims the others.
  root(page).querySelectorAll('.wf-who .wp-chip').find((chip) => chip.textContent === 'You')!.click();
  assert.deepEqual(rowsOf(page, 'After the job').filter((row) => !row.classList.contains('wp-dim')).map((row) => row.dataset.wfrow), ['merge']);
  const acts = (of: Page): string[] => inspector(of).querySelectorAll('.wf-act').map((link) => link.textContent);
  assert.equal(acts(page).at(-1), 'Merge');
  inspector(page).querySelectorAll('.wf-act').at(-1)!.click();
  assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'after_job:merge')], ['Merge', true]);

  // An answer that has a name's address nowhere, as an older server's, says nothing of one.
  const silent = await openSteps(selection);
  assert.deepEqual(root(silent).querySelectorAll('.wp-band').at(-1)!.querySelectorAll('.wp-offtag'), []);

  const { landing: _landing, ...bare } = selection;
  const without = await openSteps(bare);
  assert.deepEqual((root(without).querySelector('.wp-railcard')!.children as FakeElement[]).map((node) => node.getAttribute('aria-label')), ['Planning', 'Start: the queue starts the job in its own worktree', 'The job']);
  assert.deepEqual(acts(without), acts(await openSteps(selection)).slice(0, -1));
  assert.deepEqual([page, without].map(lede), [
    'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.',
    'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.',
  ]);
  // The rows before are the same with this part and without it.
  for (const name of ['Planning', 'The job']) {
    assert.deepEqual(rowsOf(await openSteps(selection), name).map((row) => row.textContent), rowsOf(without, name).map((row) => row.textContent), name);
  }
});

test('workflow after the job: #workflow/after_job:<id> opens a stage alone, in a workspace and in the shared settings; its details have what a planning stage\'s have, with what the files may change after the job', async () => {
  const selection = await withFile(MESSAGES);
  for (const hash of ['#workflow/after_job:merge', '#workflow/app:after_job:merge']) {
    const page = await openSteps(selection, { addresses: ADDRESSES }, hash);
    assert.deepEqual([detailsTitle(page), saysAll(page)], ['Merge', [
      `You ${selection.landing!.stages[1]!.does}`, `Runs ${selection.landing!.stages[1]!.when}.`, ['Settings', 'The factory merges by itselfno (auto_land, default)'],
      ['What the workspace overlay may change', 'A message after it, in the workspace\'s own file.'], 'Template step',
    ]], hash);
    control(page, 'close')!.click();
    assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'after_job:merge')], ['Choose a step', true], hash);
  }
  const page = await openSteps(selection);
  const mayChange = (key: string): string => {
    stepButton(page, key).click();
    return partOf(page, 'What the workspace overlay may change')!.children[1]!.textContent;
  };
  assert.deepEqual(['after_job:merge_check', 'after_job:archive', 'plan:queue'].map(mayChange), [TEMPLATES, TEMPLATES, 'Nothing: the planning is the template\'s.']);
  stepButton(page, 'after_job:merge_check').click();
  assert.equal(settingRows(page)['Check command'], 'not set (test_command, default)');
  // The shared file holds no message.
  const all = await openSteps({ ...await withFile(), workspace: '_shared' }, { workspaces: ['app'] }, '#workflow/_shared:after_job:merge');
  assert.deepEqual([detailsTitle(all), partOf(all, 'What the shared settings may change')!.children[1]!.textContent], ['Merge', TEMPLATES]);
  // A stage that the template lacks selects nothing.
  assert.equal(detailsTitle(await openSteps(selection, {}, '#workflow/after_job:nope')), 'Choose a step');
});

test('workflow after the job: an address of this part brings the whole row into view, one of the planning or of the job the name alone', async () => {
  const selection = await withFile(MESSAGES);
  const scrolled = async (key: string): Promise<number[]> => {
    const page = await openSteps(selection, { addresses: ADDRESSES }, `#workflow/${key}`);
    const name = stepButton(page, key);
    return [name.scrolledIntoView, name.closest('[data-wfrow]')!.scrolledIntoView];
  };
  for (const key of ['tell_team', 'after_job:merge']) {
    assert.deepEqual(await scrolled(key), [0, 1], key);
  }
  for (const key of ['plan:task_check', 'implement']) {
    assert.deepEqual(await scrolled(key), [1, 0], key);
  }
});

test('workflow details: a plan revision that also reads settings of the stages after the job shows them; only the two that its policy\'s rows say are left out', async () => {
  const selection = await withFile(MESSAGES);
  const added = selection.landing!.stages.flatMap((stage) => stage.settings.filter(({ name }) => name === 'auto_land' || name === 'test_command'));
  const stages = selection.planning!.stages.map((stage) => (stage.id === 'plan_revision' ? { ...stage, settings: [...stage.settings, ...added] } : stage));
  const rowsWith = async (planning: unknown): Promise<Record<string, string>> => settingRows(await openSteps({ ...selection, planning }, {}, '#workflow/plan:plan_revision'));
  const before = await rowsWith(selection.planning);
  assert.ok('Rounds' in before && !('Majors alone start the job at the cap' in before));
  assert.deepEqual(await rowsWith({ ...selection.planning!, stages }), { ...before, 'Check command': 'not set (test_command, default)', 'The factory merges by itself': 'no (auto_land, default)' });
});

test('workflow after the job: a message\'s details: what it sends with a sample, where to and whether that address is there, what happens when it fails and the settings that add it; the same beside the YAML at any of its lines; Close leads the focus back to its name', async () => {
  const selection = await withFile(MESSAGES);
  const TEXTS = { tell_boss: ['{ticket} is merged.', 'APP-12 is merged.'], tell_team: ['{ticket} is merged: {title}\n{link}', 'APP-12 is merged: Greet the whole world\nhttps://git.example/app/12'] } as const;
  const said = (id: keyof typeof TEXTS, to: string, ...address: string[]): unknown[] => [
    `Factory ${AT_MERGE}`, ['Text', TEXTS[id][0], 'It knows {ticket}, {title} and {link}.', 'Like this:', TEXTS[id][1]],
    ['Sent to', `the address in ${to}, a line of secrets.env or machine.env`, ...address], TRIED, 'Added in Classic in app',
  ];
  const page = await openSteps(selection, { addresses: ADDRESSES }, '#workflow/tell_team');
  assert.deepEqual([detailsTitle(page), saysAll(page)], ['Tell team', said('tell_team', 'SF_TEAM_SECRET', 'The address is set.')]);
  stepButton(page, 'tell_boss').click();
  assert.deepEqual([detailsTitle(page), saysAll(page)], ['Tell boss', said('tell_boss', 'SF_BOSS_SECRET', NO_BOSS)]);
  // The file's name is a link to the message's lines, for whoever can edit.
  const links = (of: Page): string[] => inspector(of).querySelectorAll('.wf-origin a').map((link) => `${link.textContent} → ${link.href}`);
  assert.deepEqual(links(page), ['Classic in app → #workflow?ws=app&view=yaml&step=tell_boss']);
  const reader = await openSteps(selection, { addresses: ADDRESSES, can_edit_overlay: false }, '#workflow/tell_boss');
  assert.deepEqual([saysAll(reader), links(reader)], [said('tell_boss', 'SF_BOSS_SECRET', NO_BOSS), []]);
  // Its ID with Show step IDs alone, and no control.
  assert.deepEqual(inspector(page).querySelectorAll('button').map((node) => node.textContent), ['Close']);
  const ids = control(page, 'ids')!;
  ids.checked = true;
  ids.dispatch('change');
  assert.equal(inspector(page).children.at(-1)!.textContent, 'Step ID tell_boss');
  control(page, 'close')!.focus();
  control(page, 'close')!.click();
  assert.deepEqual([detailsTitle(page), page.document.activeElement === stepButton(page, 'tell_boss')], ['Choose a step', true]);
  // A name that the answer does not have: not a word of the address.
  assert.deepEqual(saysAll(await openSteps(selection, { addresses: { SF_BOSS_SECRET: false } }, '#workflow/tell_team')), said('tell_team', 'SF_TEAM_SECRET'));

  const text = `${STARTER}${MESSAGES.join('\n')}\n`;
  const beside = await openText(text, selection);
  const cursorAt = (line: number): void => {
    const at = text.split('\n').slice(0, line).join('\n').length + 1;
    source(beside).setSelectionRange(at, at);
    source(beside).dispatch('click');
  };
  for (const [line, name] of [[3, 'Tell boss'], [4, 'Tell boss'], [5, 'Tell team'], [6, 'Tell team']] as const) {
    cursorAt(line);
    assert.equal(detailsTitle(beside), name, `line ${line + 1}`);
  }
  assert.deepEqual([saysAll(beside).slice(-5), links(beside)], [said('tell_team', 'SF_TEAM_SECRET'), ['Classic in app → #workflow?ws=app&view=yaml&step=tell_team']]);
});

// A last result of tell_team, tried at that hour of a day of November 2026 in the browser's zone.
const tried = (ticket: string, day: number, hour: number, extra: Partial<MessageHistoryItem> = {}): MessageHistoryItem => ({
  ticket, run: `2026-11-0${day}T06:00:00.000Z`, step: 'tell_team', status: 'sent', attempts: 1, attempted_at: new Date(2026, 10, day, hour, 20).toISOString(), next_at: null, reason: null, ...extra,
});
// The page's clock: twenty minutes to one on the 5th.
class Noon extends Date {
  constructor(...given: unknown[]) {
    super(...(given.length === 0 ? [2026, 10, 5, 12, 40] : given) as [number, number]);
  }
}
const lastOf = (page: Page): string[] | undefined => partOf(page, 'Last messages')?.children.slice(1).map((node) => node.textContent);
const NONE_YET = 'None yet: a result shows here after the next merge.';

test('workflow after the job: a message\'s last results stand between where it goes and what happens when it fails, in the answer\'s order, each with the link to its run; the same beside the YAML; none yet is said, and of a message that the read did not have nothing', async () => {
  const selection = await withFile(MESSAGES);
  const results = [
    tried('APP-12', 5, 12), tried('APP-11', 5, 9, { status: 'pending', next_at: new Date(2026, 10, 5, 12, 45).toISOString(), attempts: 2, reason: 'No answer within ten seconds.' }),
    tried('APP/9 b', 4, 8, { status: 'failed', attempts: 3, reason: '<b>404</b>' }),
  ];
  const lines = ['APP-12 · sent today at 12:20', 'APP-11 · not sent yet: No answer within ten seconds. Next try at 12:45', 'APP/9 b · not sent: <b>404</b>. It was tried three times'];
  const page = await openPage('#workflow/tell_team', { Date: Noon });
  reads(page).at(-1)!.respond(200, { ...editable(selection), form: OWN, addresses: ADDRESSES, last_messages: { tell_team: results, tell_boss: [] } });
  await page.flush();
  assert.deepEqual(saysAll(page).slice(2), [['Sent to', 'the address in SF_TEAM_SECRET, a line of secrets.env or machine.env', 'The address is set.'], ['Last messages', ...lines], TRIED, 'Added in Classic in app']);
  const links = partOf(page, 'Last messages')!.querySelectorAll('a');
  const runOf = ({ run }: MessageHistoryItem): string => new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(run));
  assert.deepEqual(links.map((link) => [link.textContent, link.href, link.getAttribute('aria-label')]), [
    ['APP-12', `#archive/app/APP-12/${encodeURIComponent(results[0]!.run)}/mr`, `APP-12, run started ${runOf(results[0]!)}`],
    ['APP-11', `#archive/app/APP-11/${encodeURIComponent(results[1]!.run)}/mr`, `APP-11, run started ${runOf(results[1]!)}`],
    ['APP/9 b', `#archive/app/APP%2F9%20b/${encodeURIComponent(results[2]!.run)}/mr`, `APP/9 b, run started ${runOf(results[2]!)}`],
  ]);
  stepButton(page, 'tell_boss').click();
  assert.deepEqual(lastOf(page), [NONE_YET]);

  // The YAML view beside a message; a message that only the unsaved text has is not in the read.
  await pickView(page, 'yaml');
  const more = `${STARTER}${[...MESSAGES, ...sends('tell_all', 'SF_TEAM_SECRET', 'Merged.')].join('\n')}\n`;
  overlayReads(page).at(-1)!.respond(200, fileOf(more, await withFile([...MESSAGES, ...sends('tell_all', 'SF_TEAM_SECRET', 'Merged.')])));
  await page.flush();
  const besides = ['tell_boss', 'tell_team', 'tell_all'].map((id) => {
    const at = more.indexOf(`id: ${id}`);
    source(page).setSelectionRange(at, at);
    source(page).dispatch('click');
    return [detailsTitle(page), ...saysAll(page).slice(-4)];
  });
  const team = ['Sent to', 'the address in SF_TEAM_SECRET, a line of secrets.env or machine.env', 'The address is set.'];
  assert.deepEqual(besides.map((said) => said.slice(0, -2)), [
    ['Tell boss', ['Sent to', 'the address in SF_BOSS_SECRET, a line of secrets.env or machine.env', NO_BOSS], ['Last messages', NONE_YET]], ['Tell team', team, ['Last messages', ...lines]],
    ['Tell all', ['Text', 'Merged.', 'It knows {ticket}, {title} and {link}.', 'Like this:', 'Merged.'], team],
  ]);
  assert.deepEqual(besides.map((said) => said.at(-2)), [TRIED, TRIED, TRIED]);

  // An answer without the results, as when the archived jobs could not be listed: not "None yet".
  assert.equal(lastOf(await openSteps(selection, { addresses: ADDRESSES }, '#workflow/tell_team')), undefined);
  assert.equal(lastOf(await openSteps(selection, { addresses: ADDRESSES, last_messages: { tell_boss: [] } }, '#workflow/tell_team')), undefined);
});

test('workflow after the job: another workspace shows the last results of its own messages, and one whose answer has none does not keep the ones before', async () => {
  const selection = await withFile(MESSAGES);
  const page = await openPage('#workflow', { Date: Noon });
  const answer = async (workspace: string, given: Record<string, unknown>): Promise<string[] | undefined> => {
    reads(page).at(-1)!.respond(200, { ...editable({ ...selection, workspace }), addresses: ADDRESSES, ...given });
    await page.flush();
    stepButton(page, 'tell_team').click();
    return lastOf(page);
  };
  assert.deepEqual(await answer('app', { last_messages: { tell_team: [tried('APP-12', 5, 12)], tell_boss: [] } }), ['APP-12 · sent today at 12:20']);
  await pickEntry(page, 'web');
  assert.deepEqual(await answer('web', { last_messages: { tell_team: [tried('WEB-3', 4, 9)], tell_boss: [] } }), ['WEB-3 · sent 2026-11-04 at 09:20']);
  assert.equal(partOf(page, 'Last messages')!.querySelector('a')!.href, `#archive/web/WEB-3/${encodeURIComponent('2026-11-04T06:00:00.000Z')}/mr`);
  await pickEntry(page, 'app');
  assert.equal(await answer('app', {}), undefined);
});

test('workflow after the job: a step of the user\'s own gets no ID that a message or a stage after the job has', async () => {
  const messages = await withFile(['insert_after:', ...sends('look', 'SF_TEAM_SECRET', 'Merged.')]);
  const plain = await withFile();
  const stages = { ...plain, landing: { ...plain.landing!, stages: plain.landing!.stages.map((stage) => (stage.id === 'archive' ? { ...stage, id: 'look' } : stage)) } };
  for (const selection of [messages, stages]) {
    const page = await openSteps(selection);
    await openNew(page);
    await press(page, 'step:skill:look');
    overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, selection));
    await page.flush();
    assert.deepEqual(JSON.parse(checksOf(page).at(-1)!.body!).add, { after: 'implement', id: 'look-2', skill: 'look' });
  }
});

// ---------- The comparison of the workspaces (workflow-compare.js) ----------

// The settings folder that a comparison is read from: the page's requests in it, each answered once, by
// the factory's own functions over the files as they are then.
interface World {
  // The job store whose archived runs the reads look at.
  jobs: JobStore;
  // Writes the file of a workspace or of all ("_shared"); null: none.
  put(name: string, text: string | null): Promise<void>;
  text(name: string): Promise<string | null>;
  // What the page's read of that entry answers now.
  view(name: string): Promise<WorkflowViewPayload>;
  // What the read of one workflow of the list answers now, which the test answers itself.
  file(workspace: string, id: string): Promise<WorkflowFileAnswer>;
  // The requests of the settings not answered yet, as "GET web", "check web", "file web", "save web".
  waiting(page: Page): string[];
  // The oldest one that waits, taken for the test to answer; the same answered, and all until none is left.
  take(page: Page): FetchRequest;
  next(page: Page): Promise<string>;
  settle(page: Page): Promise<void>;
}
let worlds = 0;
const COMPARE = '#workflow?view=compare';
const READS_SHARED = 'schema_version: 1\nextends: shared\n';
const effortFile = (level: string, head = READS_SHARED): string => `${head}steps:\n  implement:\n    effort: ${level}\n`;

async function withWorld(files: Record<string, string>, work: (world: World) => Promise<void>, { names = ['app', 'web'], entries = {}, edits = true, env: factorySettings = {} }: { names?: string[]; entries?: Record<string, object>; edits?: boolean; env?: Record<string, string> } = {}): Promise<void> {
  worlds += 1;
  const env = await newEnv(`compare-${worlds}`);
  const checkout = await newRepo(env, `compare-${worlds}-repo`, false);
  const configRoot = env.config;
  const pathOf = (name: string): string => join(configRoot, 'workflows', `${name}.yaml`);
  const put = async (name: string, text: string | null): Promise<void> => (text === null ? rm(pathOf(name), { force: true }) : writeFile(pathOf(name), text));
  const service = { configRoot, config: loadConfig({ HOME: env.home, SF_STATE_DIR: env.state, ...factorySettings }) };
  const jobs = new JobStore(env.state);
  const answered = new WeakSet<FetchRequest>();
  const open = (page: Page): FetchRequest[] => page.requests.filter((request) => /^api\/(workflows|workspaces\/)/.test(request.path) && !answered.has(request));
  const partsOf = ({ method, path }: FetchRequest): { kind: string; name: string } => {
    const [at, query] = path.split('?') as [string, string?];
    return at === 'api/workflows' ? { kind: 'GET', name: new URLSearchParams(query).get('workspace') ?? '' }
      : { kind: method === 'GET' ? 'file' : at.endsWith('/validate') ? 'check' : 'save', name: at.split('/')[2]! };
  };
  const answerOf = async (request: FetchRequest): Promise<unknown> => {
    const { kind, name } = partsOf(request);
    const sent = JSON.parse(request.body ?? '{}') as { content: string; sha256: string | null; change?: { at: string; value: WorkflowValue | null } };
    switch (kind) {
      case 'GET': return readWorkflowView(name === '' ? undefined : name, configRoot, edits, service.config, jobs);
      case 'file': return openWorkflowOverlay(name, service);
      case 'check': return { ok: true, result: await previewWorkflowOverlay(name, sent.content, service, sent) };
      default: return { ok: true, result: await saveWorkflowOverlay(name, sent.content, sent.sha256, service) };
    }
  };
  const world: World = {
    jobs, put, text: (name) => readFile(pathOf(name), 'utf8').catch(() => null),
    view: async (name) => (await readWorkflowView(name, configRoot, edits, service.config, jobs))!,
    file: async (workspace, id) => (await readWorkflowFile(workspace, id, configRoot, service.config))!,
    waiting: (page) => open(page).map((request) => Object.values(partsOf(request)).join(' ').trim()),
    take: (page) => {
      const request = open(page)[0];
      assert.ok(request !== undefined, 'no request is waiting');
      answered.add(request);
      return request;
    },
    next: async (page) => {
      const [said] = world.waiting(page);
      const request = world.take(page);
      const [status, body] = await answerOf(request).then((answer) => [200, answer] as const, (error: { code: string; message: string }) => [409, { ok: false, error: { code: error.code, message: error.message } }] as const);
      request.respond(status, body);
      await page.flush();
      return said!;
    },
    settle: async (page) => {
      await page.flush();
      for (let count = 0; open(page).length > 0; count += 1) {
        assert.ok(count < 50, `the page goes on asking: ${world.waiting(page).join(', ')}`);
        await world.next(page);
      }
    },
  };
  await saveRegistry({ workspaces: Object.fromEntries(names.map((name) => [name, { read_checkout: checkout, ...entries[name] }])) }, configRoot);
  // A name with a folder is a workspace's own workflow: "app/quick-look".
  await Promise.all(['', ...Object.keys(files)].map((name) => mkdir(dirname(pathOf(name)), { recursive: true })));
  await Promise.all(Object.entries(files).map(([name, text]) => put(name, text)));
  await work(world);
}
// The page opened at the hash, every answer there.
async function openCompare(world: World, hash = COMPARE, globals: Record<string, unknown> = {}): Promise<Page> {
  const page = await openPage(hash, globals);
  await world.settle(page);
  return page;
}
// A control clicked, and everything that it asks for answered.
async function clicked(world: World, page: Page, name: string): Promise<void> {
  control(page, name)!.click();
  await world.settle(page);
}
const table = (page: Page): FakeElement | null => root(page).querySelector('.cw-table');
const columnsOf = (page: Page): string[] => table(page)!.querySelectorAll('thead th').map((node) => node.textContent);
// A row's cells: a value with the words after it, or why there is none; "-" where the column is not read.
const cellsOf = (row: FakeElement): string[] => row.querySelectorAll('td').map((cell) => (cell.querySelector('.cw-cell') ?? cell.querySelector('.cw-lacks'))?.textContent ?? '-');
// The table's rows: a step's name, and each of its values with the cells after its name.
const tableRows = (page: Page): string[] => table(page)?.querySelectorAll('tbody tr').map((row) => (row.classList.contains('cw-step') ? row.textContent : `  ${[row.querySelector('th')!.textContent, ...cellsOf(row)].join(' | ')}`)) ?? [];
const valuesAt = (page: Page, at: string): string[] => cellsOf(table(page)!.querySelectorAll('tbody tr').find((row) => row.dataset.at === at)!);
const cellAt = (page: Page, workspace: string, at: string): FakeElement | undefined => control(page, `cell:${workspace}:${at}`);
async function onlyWhere(page: Page, on: boolean): Promise<void> {
  const box = control(page, 'compare:only')!;
  box.checked = on;
  box.dispatch('change');
  await page.flush();
}
// The requests answered one after another until none is left, as they were.
async function sequence(world: World, page: Page): Promise<string[]> {
  const said: string[] = [];
  await page.flush();
  while (world.waiting(page).length > 0) {
    assert.ok(said.length < 50, said.join(', '));
    said.push(await world.next(page));
  }
  return said;
}
const selected = (page: Page): string | undefined => root(page).querySelector('.jhead select')?.value;
const hint = 'Choose a value in the table. It opens here, with where it comes from and what else it can be.';
const EFFORT = 'steps.implement.effort';
const MODEL = 'steps.implement.model';
// The settings of all workspaces, which web takes, and app's own file: another effort, a step that reads
// the plan and one that reads the change, whose findings stay as comments.
const FOR_ALL = `${effortFile('medium', STARTER)}planning:\n  task_check:\n    claude:\n      model: claude-sonnet-5-5\n`;
const FOR_APP = `${effortFile('max')}insert_after:\n  - after: task_check\n    step: {id: plan_security, executor: claude, action: skill, skills: [tdd]}\n  - after: implement\n    step:\n      id: human-review\n      executor: claude\n      action: skill\n      skills: [tdd]\n      findings: comments\n`;

test('workflow comparison: a column for each workspace, "Shared settings" first, and a row for each value in the order of the rail under its step\'s name; "only here", "no such step", "each workspace\'s own" and the plan check\'s value in their words; the unsaved ones "not saved"; a table with a caption and head cells', async () => {
  await withWorld({ _shared: FOR_ALL, app: FOR_APP }, async (world) => {
    const page = await openCompare(world);
    assert.deepEqual([viewShown(page), lede(page)], ['compare', 'The values of all workspaces side by side. Choose one to change it.']);
    // No list of workspaces, and none of what belongs to the rail.
    assert.deepEqual([selected(page), root(page).querySelector('.wf-who'), root(page).querySelector('.wp-railcard')], [undefined, null, null]);
    assert.deepEqual(columnsOf(page), ['Value', 'Shared settings', 'app', 'web']);
    const same = (name: string, value: string): string => `  ${[name, value, value, value].join(' | ')}`;
    const MODEL_OF_CLAUDE = same('Model', 'Claude Code default');
    assert.deepEqual(tableRows(page), [
      'Plan check', same('Automatic checks', 'on'), same('Who checks', 'the default rule'), same('Claude model', 'Sonnet 5.5'), same('Claude effort', 'high'), same('Codex model', 'Codex default'), same('Codex effort', 'Codex default'),
      'Plan security', '  Model | no such step | Sonnet 5.5 · as the plan check | no such step', '  Effort | no such step | high · as the plan check | no such step', '  What it finds | no such step | fixed before the start | no such step',
      'Plan revision', '  Revision | each workspace\'s own | on | off', '  Rounds | each workspace\'s own | 2 | not set', same('Codex model', 'Codex default'), same('Codex effort', 'Codex default'),
      'Implement', MODEL_OF_CLAUDE, '  Effort | medium | max only here | medium',
      'Human review', '  Model | no such step | Claude Code default | no such step', '  Effort | no such step | high | no such step', '  What it finds | no such step | stays as comments only here | no such step',
      'Fix', MODEL_OF_CLAUDE, same('Effort', 'Claude Code default'),
      'Claude review', MODEL_OF_CLAUDE, same('Effort', 'high'), same('Enabled', 'on'),
      'Codex gate', same('Model', 'Codex default'), same('Effort', 'Codex default'), same('Enabled', 'on'),
      'Simplify', MODEL_OF_CLAUDE, same('Effort', 'high'), same('Enabled', 'off'),
      'Merge request text', MODEL_OF_CLAUDE, same('Effort', 'Claude Code default'),
      'Last review', MODEL_OF_CLAUDE, same('Effort', 'high'), same('Enabled', 'on'),
      'Design review', same('Effort', 'high'), same('Enabled', 'off'),
      'Hand-over', same('Enabled', 'on'),
    ]);
    // Neither the limits nor the skills are there.
    assert.doesNotMatch(table(page)!.textContent, /limit|Skills/i);

    // What a screen reader has: the caption, the head cells with their roles, which a block would lose, and
    // each cell's full name.
    const row = table(page)!.querySelectorAll('tbody tr').find((node) => node.dataset.at === EFFORT)!;
    assert.deepEqual([table(page)!.querySelector('caption')!.textContent, table(page)!.getAttribute('role'), row.getAttribute('role')], ['Workflow values by workspace', 'table', 'row']);
    assert.deepEqual(table(page)!.querySelectorAll('thead th').map((node) => [node.getAttribute('scope'), node.getAttribute('role')]), Array(4).fill(['col', 'columnheader']));
    assert.deepEqual([row.querySelector('th')!.getAttribute('scope'), row.querySelector('th')!.getAttribute('role'), row.querySelectorAll('td').map((node) => node.getAttribute('role'))], ['row', 'rowheader', Array(3).fill('cell')]);
    assert.deepEqual(['_shared', 'app', 'web'].map((name) => cellAt(page, name, EFFORT)!.getAttribute('aria-label')), ['Implement, Effort in All workspaces: medium', 'Implement, Effort in app: max, only here', 'Implement, Effort in web: medium']);
    // A value that is not there is no button.
    assert.equal(cellAt(page, 'web', 'steps.human-review.effort'), undefined);

    // With unsaved changes a column has its text's values, those that differ from the file marked.
    await clicked(world, page, `cell:web:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}=high`);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT), cellAt(page, 'web', EFFORT)!.getAttribute('aria-label')], [['Value', 'Shared settings', 'app', 'web · not saved'], ['medium', 'max only here', 'high only here, not saved'], 'Implement, Effort in web: high, only here, not saved']);
    // The value given back to the shared one is not the workspace's own any more, and not saved either.
    await clicked(world, page, `cell:app:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}:back`);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not saved', 'web · not saved'], ['medium', 'medium not saved', 'high only here, not saved']]);
    // A text with an error: the column has what is saved, and its head still says that there is more.
    await pickView(page, 'yaml');
    await typeInto(page, `${STARTER}steps: 7\n`);
    page.tick(300);
    await world.settle(page);
    await pickView(page, 'compare');
    await world.settle(page);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not saved', 'web · not saved'], ['medium', 'max only here', 'high only here, not saved']]);
  }, { entries: { app: { plan_revision: { rounds: 2 } } } });
});

test('workflow comparison: a step that no column before it has stands right after the one it follows in its own workspace, and one of which a workspace lacks a value alone says so', async () => {
  const more = (after: string, id: string, last = ''): string => `  - after: ${after}\n    step: {id: ${id}, executor: claude, action: simplify${last}}\n`;
  await withWorld({ app: `${STARTER}insert_after:\n${more('clean', 'polish', ', optional: true')}${more('polish', 'comb')}`, web: `${STARTER}insert_after:\n${more('clean', 'brush')}${more('brush', 'polish')}` }, async (world) => {
    const page = await openCompare(world);
    const steps = tableRows(page).filter((row) => !row.startsWith(' '));
    assert.deepEqual(steps.slice(steps.indexOf('Codex gate'), steps.indexOf('Simplify') + 1), ['Codex gate', 'Brush', 'Polish', 'Comb', 'Simplify']);
    assert.deepEqual(valuesAt(page, 'steps.polish.enabled'), ['no such step', 'off', 'no such value']);
  });
});

test('workflow comparison: "Only where they differ" goes by the values that hold, "Shared settings" among them, not by their words; a step that one lacks is a difference, a value that each workspace decides is not compared; the open row stays until its panel closes; the choice stays with the page', async () => {
  const differing = async (files: Record<string, string>, given: Parameters<typeof withWorld>[2] = {}): Promise<string[]> => {
    let found: string[] = [];
    await withWorld(files, async (world) => {
      const page = await openCompare(world);
      const all = tableRows(page).length;
      await onlyWhere(page, true);
      found = tableRows(page);
      const said = root(page).querySelector('.cw-same')?.textContent;
      assert.deepEqual([said, table(page) === null], found.length === 0 ? ['Every workspace has the same values.', true] : [undefined, false]);
      await onlyWhere(page, false);
      assert.deepEqual([tableRows(page).length, root(page).querySelector('.cw-same')], [all, null]);
    }, given);
    return found;
  };
  // All the same: a value set by each file on its own is no difference, nor is what each workspace decides.
  assert.deepEqual(await differing({}), []);
  assert.deepEqual(await differing({ _shared: effortFile('high', STARTER), app: effortFile('high'), web: effortFile('high', STARTER) }), []);
  assert.deepEqual(await differing({}, { entries: { app: { plan_revision: { rounds: 2 } }, web: { plan_revision: { rounds: 2 } } } }), []);
  // The workspaces alike and the shared settings another; one workspace apart; what each decides, differently.
  assert.deepEqual(await differing({ _shared: effortFile('low', STARTER), app: effortFile('high'), web: effortFile('high') }), ['Implement', '  Effort | low | high only here | high only here']);
  assert.deepEqual(await differing({ web: effortFile('high', STARTER) }), ['Implement', '  Effort | Claude Code default | Claude Code default | high only here']);
  assert.deepEqual(await differing({}, { entries: { app: { plan_revision: { rounds: 2 } }, web: { plan_revision: { rounds: 3 } } } }), ['Plan revision', '  Rounds | each workspace\'s own | 2 | 3']);
  // A step that one of them has: each of its values.
  assert.deepEqual(await differing({ web: `${STARTER}insert_after:\n  - after: clean\n    step: {id: polish, executor: claude, action: simplify, optional: true}\n` }), [
    'Polish', '  Model | no such step | no such step | Claude Code default', '  Effort | no such step | no such step | high', '  Enabled | no such step | no such step | off',
  ]);
  // Names that are not shown have the same words, and differ all the same.
  const HIDDEN = '<may be a path: not shown>';
  const model = (name: string, head = STARTER): string => `${head}steps:\n  implement:\n    model: ${name}\n`;
  assert.deepEqual(await differing({ _shared: model('x/y/z'), app: model('x/y/z', READS_SHARED), web: model('x/y/z') }), []);
  assert.deepEqual(await differing({ _shared: model('x/y/z'), app: model('a/b/c', READS_SHARED) }), ['Implement', `  Model | ${HIDDEN} | ${HIDDEN} only here | ${HIDDEN}`]);

  await withWorld({ _shared: FOR_ALL, app: effortFile('max') }, async (world) => {
    const page = await openCompare(world);
    const only = '  Effort | medium | max only here | medium';
    await clicked(world, page, `cell:web:${MODEL}`);
    await onlyWhere(page, true);
    const open = '  Model | Claude Code default | Claude Code default | Claude Code default';
    assert.deepEqual([tableRows(page), detailsTitle(page)], [['Implement', open, only], 'web: Implement']);
    // Its row goes with the panel, and the focus to the checkbox.
    await clicked(world, page, 'close');
    assert.deepEqual([tableRows(page), focusOn(page)], [['Implement', only], 'compare:only']);
    // A choice that ends the difference leaves the row too, until the panel closes.
    await clicked(world, page, `cell:app:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}:back`);
    assert.deepEqual([tableRows(page), root(page).querySelector('.cw-same')], [['Implement', '  Effort | medium | medium not saved | medium'], null]);
    await clicked(world, page, 'close');
    assert.deepEqual([tableRows(page), root(page).querySelector('.cw-same')?.textContent, focusOn(page)], [[], 'Every workspace has the same values.', 'compare:only']);
    await clicked(world, page, 'undo');
    assert.deepEqual(tableRows(page), ['Implement', only]);

    // In the view opened again it is on as before, and until two columns are read every row is there.
    await pickView(page, 'steps');
    await pickView(page, 'compare');
    assert.deepEqual([control(page, 'compare:only')!.checked, columnsOf(page)], [true, ['Value', 'Shared settingsReading…', 'app', 'webReading…']]);
    assert.ok(tableRows(page).length > 20);
    assert.deepEqual(valuesAt(page, EFFORT), ['-', 'max only here', '-']);
    await world.next(page);
    assert.deepEqual(tableRows(page), ['Implement', '  Effort | medium | max only here | -']);
    await world.settle(page);
    assert.deepEqual(tableRows(page), ['Implement', only]);
  });
});

test('workflow comparison: up to six columns stand side by side, with more each row is a block that names the workspace of each value; with one workspace there is no such view', async () => {
  const names = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7'];
  for (const [count, blocks] of [[2, false], [5, false], [6, true], [7, true]] as const) {
    await withWorld({ w2: effortFile('max', STARTER) }, async (world) => {
      const page = await openCompare(world);
      const of = names.slice(0, count);
      assert.deepEqual([columnsOf(page), table(page)!.classList.contains('cw-blocks')], [['Value', 'Shared settings', ...of], blocks], String(count));
      const row = table(page)!.querySelectorAll('tbody tr').find((node) => node.dataset.at === EFFORT)!;
      assert.deepEqual(row.querySelectorAll('td').map((cell) => cell.textContent), ['Shared settingsClaude Code default', ...of.map((name) => `${name}${name === 'w2' ? 'max only here' : 'Claude Code default'}`)]);
      // The name is there for the eyes: the head cell says it to a screen reader. Both with the mark of
      // unsaved changes, since a block shows no head.
      assert.ok(row.querySelectorAll('.cw-col').every((node) => node.getAttribute('aria-hidden') === 'true'));
      await clicked(world, page, `cell:w1:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=low`);
      const marked = table(page)!.querySelectorAll('tbody tr').find((node) => node.dataset.at === MODEL)!.querySelectorAll('.cw-col').map((node) => node.textContent);
      assert.deepEqual([marked, columnsOf(page)], [['Shared settings', 'w1 · not saved', ...of.slice(1)], ['Value', 'Shared settings', 'w1 · not saved', ...of.slice(1)]]);
    }, { names: names.slice(0, count) });
  }
  await withWorld({}, async (world) => {
    const page = await openCompare(world, '#workflow');
    assert.deepEqual([root(page).querySelectorAll('.tools button').map((node) => node.dataset.wf), root(page).querySelectorAll('.tools option').length], [['steps', 'yaml'], 2]);
  }, { names: ['app'] });
});

test('workflow comparison: the view reads the workspaces that the page does not show one after another; a column says "Reading…", and "Could not be read" with "Retry" after a failure, an answer for another workspace or one that cannot be drawn; the page still shows its own; an answer after the view was left or opened anew changes nothing', async () => {
  await withWorld({ _shared: FOR_ALL }, async (world) => {
    const page = await openPage(COMPARE);
    assert.deepEqual([world.waiting(page), body(page).textContent], [['GET'], 'Loading the workflow…']);
    await world.next(page);
    // app, the page's own, is there; the others one after another.
    assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT)], [['GET _shared'], ['Value', 'Shared settingsReading…', 'app', 'webReading…'], ['-', 'medium', '-']]);
    await world.next(page);
    assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT)], [['GET web'], ['Value', 'Shared settings', 'app', 'webReading…'], ['medium', 'medium', '-']]);

    const { selection: app } = await world.view('app');
    assert.ok(app?.state === 'ok');
    const failures: Array<(request: FetchRequest) => void> = [
      (request) => request.fail(), (request) => request.respond(500, ''), (request) => request.respond(200, { workspaces: ['app', 'web'], selection: null, can_edit_overlay: true }),
      (request) => request.respond(200, { workspaces: ['app', 'web'], selection: app, can_edit_overlay: true }),
      // The drawing of this one throws, in the middle of its cells.
      (request) => request.respond(200, { workspaces: ['app', 'web'], selection: { ...app, workspace: 'web', nodes: app.nodes.map((node) => (node.id === 'handover' ? { ...node, action_settings: 7 } : node)) }, can_edit_overlay: false }),
    ];
    for (const [index, failure] of failures.entries()) {
      failure(world.take(page));
      await page.flush();
      assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT)], [[], ['Value', 'Shared settings', 'app', 'webCould not be readRetry'], ['medium', 'medium', '-']], String(index));
      // The page still is app's, for whoever can edit.
      assert.deepEqual([lede(page), root(page).querySelector('.err-text')?.textContent], ['The values of all workspaces side by side. Choose one to change it.', 'Could not be read'], String(index));
      assert.equal(control(page, 'compare:retry:web')!.getAttribute('aria-label'), 'Retry: read web');
      await press(page, 'compare:retry:web');
      assert.deepEqual([world.waiting(page), columnsOf(page).at(-1), focusOn(page)], [['GET web'], 'webReading…', 'compare:only'], String(index));
    }
    await world.settle(page);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['medium', 'medium', 'medium']]);
    await clicked(world, page, `cell:app:${EFFORT}`);
    assert.deepEqual([detailsTitle(page), page.location.hash], ['app: Implement', '#workflow?ws=app&view=compare']);
    await pickView(page, 'steps');
    assert.deepEqual([selected(page), lede(page), detailsTitle(page)], ['app', 'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.', 'Implement']);

    // Left with a read under way: its answer, which is from before, is not taken by the view opened anew.
    await pickView(page, 'compare');
    const reading = world.take(page);
    const before = await world.view('_shared');
    await pickView(page, 'steps');
    await world.put('_shared', FOR_ALL.replace('effort: medium', 'effort: low'));
    await pickView(page, 'compare');
    assert.deepEqual(world.waiting(page), ['GET _shared']);
    reading.respond(200, before);
    await page.flush();
    assert.deepEqual([columnsOf(page)[1], valuesAt(page, EFFORT)[0], world.waiting(page)], ['Shared settingsReading…', '-', ['GET _shared']]);
    await world.settle(page);
    assert.deepEqual(valuesAt(page, EFFORT), ['low', 'medium', 'low']);
    // The page's own read failed: its column says so, with a Retry of its own beside the others, in the
    // view opened after that and in the one that the page was turned to.
    const FAILED = ['Value', 'Shared settings', 'app', 'webCould not be readRetry'];
    await pickView(page, 'steps');
    await pickEntry(page, 'web');
    world.take(page).respond(500, '');
    await page.flush();
    await pickView(page, 'compare');
    assert.deepEqual([await sequence(world, page), columnsOf(page), valuesAt(page, EFFORT)], [['GET _shared', 'GET app'], FAILED, ['low', 'low', '-']]);
    await press(page, 'compare:retry:web');
    assert.deepEqual([world.waiting(page), columnsOf(page).at(-1)], [['GET web'], 'webReading…']);
    await world.settle(page);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['low', 'low', 'low']]);
    await clicked(world, page, `cell:app:${EFFORT}`);
    page.location.hash = '#workflow?ws=web&view=compare';
    page.window.dispatch('hashchange');
    await page.flush();
    world.take(page).fail();
    assert.deepEqual([await sequence(world, page), columnsOf(page)], [['GET _shared', 'GET app'], FAILED]);
    // A cell of another column leaves it for later.
    await press(page, `cell:app:${EFFORT}`);
    assert.deepEqual([columnsOf(page), detailsTitle(page), world.waiting(page)], [FAILED, 'app: Implement', []]);
    await clicked(world, page, 'compare:retry:web');
    assert.deepEqual(valuesAt(page, EFFORT), ['low', 'low', 'low']);

    // The whole page left: nothing more is asked for, and nothing of it shows.
    await pickView(page, 'steps');
    await pickView(page, 'compare');
    page.$('open-board').click();
    await world.next(page);
    assert.deepEqual([root(page).hidden, world.waiting(page)], [true, []]);
  });
});

test('workflow comparison: a malformed answer is a failed read with "Retry", and the column after it is read all the same; so is one to the check of unsaved changes, and one to the page\'s own read', async () => {
  await withWorld({ _shared: FOR_ALL, app: effortFile('max') }, async (world) => {
    const page = await openPage(COMPARE);
    await world.next(page);
    const { selection: ok, ...rest } = await world.view('_shared');
    assert.ok(ok?.state === 'ok');
    const malformed = (workspace: string): object[] => {
      const as = { ...ok, workspace };
      return [
        { ...rest, selection: { workspace, state: 'invalid' } }, { ...rest, selection: { workspace, state: 'invalid', diagnostic: null } }, { ...rest, selection: { workspace, state: 'invalid', diagnostic: { file: null, line: null } } },
        { ...rest, selection: { workspace, state: 'invalid', diagnostic: { message: 'No.', file: 7, line: null } } }, { ...rest, selection: { workspace, state: 'invalid', diagnostic: { message: 'No.', file: null, line: '3' } } },
        { ...rest, selection: { ...as, state: 'later' } }, { ...rest, selection: { workspace } }, { ...rest, selection: { workspace, state: 'ok' } }, { ...rest, selection: { ...as, nodes: {} } }, { ...rest, selection: { ...as, planning: {} } },
        { ...rest, selection: { ...as, choices: 'all' } }, { ...rest, selection: { ...as, choices: { ...ok.choices, [EFFORT]: null } } }, { ...rest, selection: { ...as, transitions: [null] } }, { ...rest, selection: { ...as, nodes: [null] } }, { ...rest, selection: as, form: {} }, { ...rest, selection: as, workspaces: null }, { selection: null }, [],
        { ...rest, selection: { ...as, landing: {} } }, { ...rest, selection: { ...as, landing: { ...ok.landing, stages: [null] } } }, { ...rest, selection: { ...as, landing: { ...ok.landing, messages: [null] } } },
      ];
    };
    for (const [index, answer] of malformed('_shared').entries()) {
      // web waits behind the column that fails: at first unread, then with what it had.
      assert.deepEqual(world.waiting(page), ['GET _shared'], String(index));
      world.take(page).respond(200, answer);
      await page.flush();
      const FAILED = 'Shared settingsCould not be readRetry';
      assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT)], [['GET web'], ['Value', FAILED, 'app', 'webReading…'], ['-', 'max only here', '-']], String(index));
      await world.settle(page);
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', FAILED, 'app', 'web'], ['-', 'max only here', 'medium']], String(index));
      // Read anew with the view, for the next one.
      await pickView(page, 'steps');
      await pickView(page, 'compare');
    }
    world.take(page).respond(200, malformed('_shared')[0]);
    await world.settle(page);
    await clicked(world, page, 'compare:retry:_shared');
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['medium', 'max only here', 'medium']]);

    // The check of a column's unsaved changes, with a column behind it.
    await clicked(world, page, `cell:app:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}=low`);
    await clicked(world, page, `cell:web:${EFFORT}`);
    const app = (await world.view('app')).selection!;
    for (const [index, result] of [{}, { valid: true, places: [] }, { valid: true, places: [], projection: { ...app, nodes: [null] } }, { valid: true, places: [], projection: { ...app, workspace: 'web' } }, { valid: false }].entries()) {
      await pickView(page, 'steps');
      await pickView(page, 'compare');
      assert.deepEqual([await world.next(page), await world.next(page), world.waiting(page)], ['GET _shared', 'GET app', ['check app']], String(index));
      world.take(page).respond(200, { ok: true, result });
      await page.flush();
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not savedCould not be readRetry', 'web'], ['medium', '-', 'medium']], String(index));
      await clicked(world, page, 'compare:retry:app');
      assert.deepEqual(valuesAt(page, EFFORT), ['medium', 'low only here, not saved', 'medium'], String(index));
    }

    const goTo = async (hash: string): Promise<void> => {
      page.location.hash = hash;
      page.window.dispatch('hashchange');
      await page.flush();
    };
    // The check of the page's own unsaved changes: the bar says that it failed, the column has what is
    // saved, and the others are read.
    await pickView(page, 'steps');
    await goTo('#workflow?ws=app&view=compare');
    assert.equal(await world.next(page), 'GET app');
    const asked = [world.take(page), world.take(page)];
    assert.deepEqual([asked.map(({ path }) => path).sort(), world.waiting(page)], [['api/workflows?workspace=_shared', 'api/workspaces/app/workflow-overlay/validate'], []]);
    asked.find(({ path }) => path.endsWith('/validate'))!.respond(200, { ok: true, result: { valid: true, places: [] } });
    asked.find(({ path }) => !path.endsWith('/validate'))!.respond(200, await world.view('_shared'));
    assert.deepEqual([await sequence(world, page), valuesAt(page, EFFORT), status(page)], [['GET web'], ['medium', 'max only here', 'medium'], 'The draft could not be checked (the answer is not a check for app).']);

    // The page's own read, by which web's column goes: it fails once, and at each Retry.
    await goTo('#workflow?ws=web&view=compare');
    world.take(page).fail();
    await world.settle(page);
    for (const [index, answer] of malformed('web').entries()) {
      await press(page, 'compare:retry:web');
      assert.deepEqual(world.waiting(page), ['GET web'], String(index));
      world.take(page).respond(200, answer);
      await page.flush();
      assert.deepEqual(world.waiting(page), [], String(index));
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not saved', 'webCould not be readRetry'], ['medium', 'low only here, not saved', '-']], String(index));
    }
    await clicked(world, page, 'compare:retry:web');
    assert.deepEqual(valuesAt(page, EFFORT), ['medium', 'low only here, not saved', 'medium']);
  });
});

test('workflow comparison: the page\'s own read answered for another workspace, on Reload and after another entry\'s Save, is a failed one with "Retry": the workspace stays the one of the cell, and so do its unsaved changes and the file that Save writes; in Steps the same', async () => {
  await withWorld({ _shared: FOR_ALL, app: effortFile('max') }, async (world) => {
    // Opened without a workspace of its own, so the first answer names it.
    const page = await openCompare(world);
    const [app, web] = [await world.view('app'), await world.view('web')];
    const FAILED = ['Value', 'Shared settings', 'appCould not be readRetry', 'web'];
    const isApps = (at: string): void => assert.deepEqual([page.location.hash, lede(page)], ['#workflow?ws=app&view=compare', 'The values of all workspaces side by side. Choose one to change it.'], at);

    // Reload after a file changed by hand, answered with web's workflow, and with none.
    for (const [index, answer] of [web, { ...app, selection: null }].entries()) {
      await clicked(world, page, `cell:app:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=low`);
      await world.put('app', effortFile('max', `# by hand ${index}\n${READS_SHARED}`));
      await clicked(world, page, 'save');
      await press(page, 'reload');
      await press(page, 'reload');
      assert.deepEqual(world.waiting(page), ['GET app']);
      world.take(page).respond(200, answer);
      await page.flush();
      assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT), inspector(page).textContent], [[], FAILED, ['medium', '-', 'medium'], hint], String(index));
      isApps(String(index));
      await clicked(world, page, 'compare:retry:app');
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['medium', 'max only here', 'medium']], String(index));
    }

    // A Save of the shared settings, with app's cell open and unsaved when its answer comes. The read after
    // it is made once more, as after any other failure: first only one of the two is answered with web's
    // workflow, then both.
    await clicked(world, page, `cell:app:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}=low`);
    for (const [index, level] of ['high', 'xhigh'].entries()) {
      const twice = index === 1;
      await clicked(world, page, `cell:_shared:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=${level}`);
      await press(page, 'save');
      await press(page, `cell:app:${EFFORT}`);
      const said: string[] = [];
      let wrong = 0;
      await page.flush();
      while (world.waiting(page).length > 0) {
        if (world.waiting(page)[0] === 'GET app' && wrong < (twice ? 2 : 1)) {
          wrong += 1;
          said.push('web for app');
          world.take(page).respond(200, web);
          await page.flush();
          // Never web's value in app's column.
          assert.ok(['low only here, not saved', '-', 'max only here'].includes(valuesAt(page, EFFORT)[1]!), valuesAt(page, EFFORT)[1]);
          isApps(level);
        } else {
          said.push(await world.next(page));
        }
      }
      assert.deepEqual([wrong, said.filter((item) => item === 'GET app').length], [twice ? 2 : 1, twice ? 0 : 1], said.join(', '));
      if (twice) {
        assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not savedCould not be readRetry', 'web'], [level, '-', level]]);
        await clicked(world, page, 'compare:retry:app');
        await clicked(world, page, `cell:app:${EFFORT}`);
      }
      isApps(level);
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT), detailsTitle(page)], [['Value', 'Shared settings', 'app · not saved', 'web'], [level, 'low only here, not saved', level], 'app: Implement'], level);
    }
    await clicked(world, page, 'save');
    assert.deepEqual([await world.text('app'), await world.text('web')], [effortFile('low', `# by hand 1\n${READS_SHARED}`), null]);

    // In Steps: no other workspace's rail under the name of the one chosen.
    await pickView(page, 'steps');
    await pickEntry(page, 'web');
    world.take(page).respond(200, app);
    await page.flush();
    assert.deepEqual([body(page).textContent, selected(page), page.location.hash], ['The workflow could not be read (the answer is not one for web).Retry', 'web', '#workflow?ws=web']);
    await clicked(world, page, 'retry');
    assert.deepEqual([selected(page), root(page).querySelector('.wp-railcard') !== null], ['web', true]);

    // The workspace is not registered any more, and the read of the default in its place fails: the page
    // shows none, and says so with "Retry".
    await pickView(page, 'compare');
    await world.settle(page);
    await clicked(world, page, `cell:_shared:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}=low`);
    await world.put('_shared', `# by hand\n${(await world.text('_shared'))!}`);
    await clicked(world, page, 'save');
    await press(page, 'reload');
    await press(page, 'reload');
    world.take(page).respond(404, '');
    await page.flush();
    assert.deepEqual(world.waiting(page), ['GET']);
    world.take(page).respond(500, '');
    await page.flush();
    assert.deepEqual([table(page), root(page).querySelector('.err-text')?.textContent.startsWith('The workflow could not be read'), control(page, 'retry') !== undefined], [null, true, true]);
    await clicked(world, page, 'retry');
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['xhigh', 'low only here', 'xhigh']]);
  });
});

test('workflow comparison: a Save answered for another workspace, or without a workflow that can be drawn, is one without an answer, also once a cell of another column is open: its column never has the other\'s values, the changes stay unsaved until Reload, and the columns that the file may have changed are read again; in Steps the same; so is a read of the file answered for another workspace a failed one', async () => {
  await withWorld({ _shared: FOR_ALL, app: effortFile('max'), web: effortFile('high') }, async (world) => {
    const page = await openCompare(world);
    const [{ selection: app }, { selection: web }] = [await world.view('app'), await world.view('web')];
    assert.ok(app?.state === 'ok' && web?.state === 'ok');
    const sha256 = 'b'.repeat(64);
    const uncertain = /^The answer cannot be used \(.+\): the file may or may not be saved\. Reload to read it before saving again\.$/;
    const answers: unknown[] = [
      { sha256, projection: web }, { sha256, projection: { ...app, workspace: '_shared' } }, { projection: app }, { sha256: null, projection: app }, { sha256 }, { sha256, projection: null }, null, [],
      { sha256, projection: { ...app, state: 'later' } }, { sha256, projection: { workspace: 'app', state: 'invalid', diagnostic: { message: 'No.', file: null, line: null } } }, { sha256, projection: { ...app, nodes: [null] } }, { sha256, projection: { ...app, choices: 'all' } },
      { sha256, projection: { ...app, landing: null } },
    ];
    let before = 'max';
    for (const [index, result] of answers.entries()) {
      const level = index % 2 === 0 ? 'low' : 'xhigh';
      await clicked(world, page, `cell:app:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=${level}`);
      await press(page, 'save');
      // Two come after web's cell was opened, then two while app's own is open still.
      const left = index % 4 < 2;
      if (left) {
        await press(page, `cell:web:${EFFORT}`);
      }
      assert.deepEqual(world.waiting(page), ['save app'], String(index));
      world.take(page).respond(200, { ok: true, result });
      await page.flush();
      const heads = ['Value', 'Shared settings', 'app · not saved', 'web'];
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [heads, ['medium', `${level} only here, not saved`, 'high only here']], String(index));
      assert.deepEqual([(await sequence(world, page)).sort(), columnsOf(page), valuesAt(page, EFFORT)], [['GET _shared', 'GET app', 'check app'], heads, ['medium', `${level} only here, not saved`, 'high only here']], String(index));
      assert.deepEqual([asksToLeave(page), await world.text('app'), await world.text('web')], [true, effortFile(before), effortFile('high')], String(index));
      if (left) {
        assert.equal(detailsTitle(page), 'web: Implement', String(index));
        await clicked(world, page, `cell:app:${EFFORT}`);
      }
      assert.match(status(page)!, uncertain, String(index));
      assert.deepEqual([control(page, 'save')!.disabled, control(page, 'undo')], [true, undefined], String(index));
      // The file was written after all, which Reload finds.
      before = level;
      await world.put('app', effortFile(level));
      await press(page, 'reload');
      await clicked(world, page, 'reload');
      assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT), asksToLeave(page)], [['Value', 'Shared settings', 'app', 'web'], ['medium', `${level} only here`, 'high only here'], false], String(index));
    }

    // The file that the first change begins from, read with the check of web's.
    await clicked(world, page, `cell:app:${EFFORT}`);
    await press(page, `fm:${EFFORT}=max`);
    assert.deepEqual(world.waiting(page), ['file app']);
    world.take(page).respond(200, { content: effortFile('high'), sha256, check: { valid: true, projection: web, places: [] } });
    await page.flush();
    assert.deepEqual([world.waiting(page), valuesAt(page, EFFORT), root(page).querySelector('.fm-bar')], [[], ['medium', `${before} only here`, 'high only here'], null]);
    assert.ok(inspector(page).textContent.includes('The workflow file could not be read (the answer is not a check for app).'));
    // The check of the change itself, answered with web's.
    await press(page, `fm:${EFFORT}=max`);
    assert.equal(await world.next(page), 'file app');
    assert.deepEqual(world.waiting(page), ['check app']);
    world.take(page).respond(200, { ok: true, result: { valid: true, projection: web, places: [] } });
    await page.flush();
    assert.deepEqual([world.waiting(page), valuesAt(page, EFFORT)], [[], ['medium', `${before} only here`, 'high only here']]);
    assert.ok(inspector(page).textContent.includes('The answer cannot be used (the answer is not a check for app). Choose again.'), inspector(page).textContent);
    await clicked(world, page, `fm:${EFFORT}=max`);
    await clicked(world, page, 'save');
    assert.deepEqual([valuesAt(page, EFFORT), await world.text('app'), await world.text('web')], [['medium', 'max only here', 'high only here'], effortFile('max'), effortFile('high')]);

    // In Steps: app's rail and its changes stay, also where only drawing shows that the answer is none.
    await pickView(page, 'steps');
    await world.settle(page);
    const onRail = (): string | undefined => control(page, `rail:${EFFORT}`)?.textContent;
    for (const [index, projection] of [web, { ...app, nodes: app.nodes.map((node) => (node.type === 'step' ? { type: 'step', id: node.id, parent: node.parent } : node)) }].entries()) {
      await clicked(world, page, `rail:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=low`);
      const drawn = onRail();
      await press(page, 'save');
      world.take(page).respond(200, { ok: true, result: { sha256, projection } });
      await world.settle(page);
      assert.deepEqual([selected(page), onRail(), asksToLeave(page)], ['app', drawn, true], String(index));
      assert.match(status(page)!, uncertain, String(index));
      await press(page, 'reload');
      await clicked(world, page, 'reload');
    }
    // The YAML view does not take web's file for app's either.
    await pickView(page, 'yaml');
    assert.deepEqual(world.waiting(page), ['file app']);
    world.take(page).respond(200, { content: effortFile('high'), sha256, check: { valid: true, projection: web, places: [] } });
    await page.flush();
    assert.ok(body(page).textContent.includes('The workflow file could not be read (the answer is not a check for app).'), body(page).textContent);
  });
});

test('workflow comparison: after a Save the columns that go by that file are read again, all others after one for all workspaces and "Shared settings" after one for a workspace; its own too where the answer did not come; none after a refused one; after Reload its own; until then each keeps what it shows', async () => {
  await withWorld({ _shared: FOR_ALL, app: effortFile('max') }, async (world) => {
    const page = await openCompare(world);
    const choose = async (name: string, level: string): Promise<void> => {
      await clicked(world, page, `cell:${name}:${EFFORT}`);
      await clicked(world, page, `fm:${EFFORT}=${level}`);
    };
    const save = async (): Promise<void> => {
      await press(page, 'save');
      assert.equal(world.waiting(page).length, 1);
    };
    await choose('web', 'high');
    await save();
    assert.equal(await world.next(page), 'save web');
    // The column keeps its values while it is read again.
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app', 'web'], ['medium', 'max only here', 'high only here']]);
    assert.deepEqual(await sequence(world, page), ['GET _shared']);
    assert.equal(await world.text('web'), effortFile('high'));

    await choose('_shared', 'low');
    await save();
    assert.deepEqual(await sequence(world, page), ['save _shared', 'GET app', 'GET web']);
    assert.deepEqual(valuesAt(page, EFFORT), ['low', 'max only here', 'high only here']);

    // A Save whose cell is not the open one any more when its answer comes: its column has the values.
    await choose('app', 'xhigh');
    await save();
    await press(page, `cell:web:${EFFORT}`);
    assert.deepEqual([columnsOf(page), detailsTitle(page)], [['Value', 'Shared settings', 'app · not saved', 'web'], 'web: Implement']);
    assert.deepEqual(await sequence(world, page), ['save app', 'GET _shared']);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT), detailsTitle(page), await world.text('app')], [['Value', 'Shared settings', 'app', 'web'], ['low', 'xhigh only here', 'high only here'], 'web: Implement', effortFile('xhigh')]);

    // Refused: nothing is read, and the changes stay.
    await choose('web', 'max');
    await save();
    world.take(page).respond(400, { ok: false, error: { code: 'overlay_unwritable', message: 'The disk is full.' } });
    await page.flush();
    assert.deepEqual([world.waiting(page), columnsOf(page).at(-1), status(page)], [[], 'web · not saved', 'Not saved: The disk is full.']);

    // No answer: the file may have been written, so its own column is read again too.
    await save();
    world.take(page).fail();
    assert.deepEqual((await sequence(world, page)).sort(), ['GET _shared', 'GET web', 'check web']);
    assert.deepEqual([valuesAt(page, EFFORT), status(page)?.startsWith('The answer did not arrive')], [['low', 'xhigh only here', 'max only here, not saved'], true]);
    // Reload, at its second click: the workspace's own column alone; the table stays meanwhile.
    await world.put('web', effortFile('medium'));
    await press(page, 'reload');
    await press(page, 'reload');
    assert.deepEqual([world.waiting(page), columnsOf(page), valuesAt(page, EFFORT)[2]], [['GET web'], ['Value', 'Shared settings', 'app', 'web'], 'high only here']);
    assert.deepEqual([await sequence(world, page), valuesAt(page, EFFORT)], [['GET web'], ['low', 'xhigh only here', 'medium only here']]);
    assert.deepEqual([detailsTitle(page), focusOn(page)], ['web: Implement', `cell:web:${EFFORT}`]);

    // Reload, and another view before its answer: that view waits for a read of its own, so no choice is
    // made over the values from before.
    for (const view of ['steps', 'yaml'] as const) {
      await choose('web', view === 'steps' ? 'high' : 'xhigh');
      await world.put('web', effortFile('medium', `# by hand, before ${view}\n${READS_SHARED}`));
      await clicked(world, page, 'save');
      await press(page, 'reload');
      await press(page, 'reload');
      assert.equal(control(page, `fm:${EFFORT}=max`)!.disabled, true, 'off while the page is read');
      await pickView(page, view);
      assert.deepEqual([body(page).textContent, control(page, `fm:${EFFORT}=max`)], ['Loading the workflow…', undefined], view);
      await world.settle(page);
      assert.equal(offered(page, EFFORT).find((name) => name.endsWith('*')), 'medium*', view);
      await pickView(page, 'compare');
      await world.settle(page);
      assert.deepEqual([columnsOf(page).at(-1), valuesAt(page, EFFORT)[2]], ['web', 'medium only here']);
    }

    // The same without an answer while another cell is open.
    await choose('app', 'max');
    await save();
    await press(page, `cell:web:${EFFORT}`);
    world.take(page).fail();
    assert.deepEqual(await sequence(world, page), ['GET _shared', 'GET app', 'check app']);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not saved', 'web'], ['low', 'max only here, not saved', 'medium only here']]);
  });
});

test('workflow comparison: a workspace whose saved file has an error has no column: the sentence says the line of its own file, or that its workflow does not pass its checks, for all workspaces too; "Open its YAML" leads to its text', async () => {
  const broken = `${STARTER}steps:\n  implement:\n    effort: [7]\n`;
  await withWorld({ _shared: broken, app: READS_SHARED, web: effortFile('max', STARTER), zeta: effortFile('[7]', STARTER) }, async (world) => {
    const page = await openCompare(world);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'web'], ['max only here']]);
    assert.deepEqual(root(page).querySelectorAll('.cw-refused').map((node) => node.textContent), [
      'The shared settings are not compared: workflows/_shared.yaml has an error on line 5. Open its YAML',
      'app is not compared: its workflow does not pass its checks. Open its YAML',
      'zeta is not compared: workflows/zeta.yaml has an error on line 5. Open its YAML',
    ]);
    assert.equal(control(page, 'compare:yaml:zeta')!.getAttribute('aria-label'), 'Open the YAML of zeta');
    await clicked(world, page, 'compare:yaml:zeta');
    assert.deepEqual([viewShown(page), selected(page), source(page).value, page.location.hash], ['yaml', 'zeta', broken, '#workflow?ws=zeta&view=yaml']);
    // Mended there, it is compared again.
    await pickView(page, 'compare');
    await world.settle(page);
    await clicked(world, page, 'compare:yaml:zeta');
    assert.deepEqual([viewShown(page), selected(page), source(page).value], ['yaml', 'zeta', broken]);
    await typeInto(page, effortFile('low', STARTER));
    page.tick(300);
    await world.settle(page);
    await clicked(world, page, 'save');
    await pickView(page, 'compare');
    await world.settle(page);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'web', 'zeta'], ['max only here', 'low only here']]);
  }, { names: ['app', 'web', 'zeta'] });
});

test('workflow comparison: #workflow/<workspace>:<step>?view=compare opens it at that step\'s rows, and after each column that arrives they are in view again, until a value is chosen, the user scrolls, another view shows or every column is read; the address then names no step; a workspace that is not registered takes the step with it, and with one workspace Steps opens the step', async (t) => {
  const reader = `insert_before:\n${readsBefore('id: read_task, executor: claude, skills: [tdd], findings: fail').slice(1).join('\n')}\n`;
  const scrolled: string[] = [];
  t.mock.method(FakeElement.prototype, 'scrollIntoView', function (this: FakeElement) {
    scrolled.push(this.dataset.at ?? this.dataset.wfstep ?? this.dataset.wf ?? '');
  });
  const since = (): string[] => scrolled.splice(0);
  const ROWS = ['steps.read_task.findings', 'steps.read_task.model'];
  const HASH = '#workflow/web:read_task?view=compare';
  await withWorld({ web: `${STARTER}${reader}` }, async (world) => {
    const { page, entries } = await openWithHistory(HASH, { localStorage: storageOf(new Map([['sf-workflow-workspace', 'app']])) });
    const reading = [await world.next(page), since(), await world.next(page), since(), await world.next(page), since()];
    assert.deepEqual(reading, ['GET web', ROWS, 'GET _shared', ROWS, 'GET app', ROWS]);
    assert.deepEqual([world.waiting(page), entries(), viewShown(page), inspector(page).textContent], [[], ['> #workflow?ws=web&view=compare'], 'compare', hint]);
    assert.deepEqual(valuesAt(page, ROWS[0]!), ['no such step', 'no such step', 'a comment asking for a change stops the job only here']);
    // Every column is read, so a later draw leaves the page where it is.
    control(page, 'compare:only')!.dispatch('change');
    assert.deepEqual(since(), []);

    // A value chosen while a column is read: its panel's row alone is brought into view.
    const chosen = await openPage(HASH);
    await world.next(chosen);
    since();
    control(chosen, `cell:web:${EFFORT}`)!.click();
    await world.settle(chosen);
    assert.deepEqual([since().filter((at) => ROWS.includes(at)), detailsTitle(chosen)], [[], 'web: Implement']);

    // Nor once the user scrolls, or after another view.
    const read = await openPage(HASH);
    await world.next(read);
    root(read).querySelector('.form2')!.scrollTop = 200;
    since();
    await world.settle(read);
    assert.deepEqual([since(), root(read).querySelector('.form2')!.scrollTop], [[], 200]);
    const turned = await openPage(HASH);
    await world.next(turned);
    control(turned, 'steps')!.click();
    control(turned, 'compare')!.click();
    since();
    await world.settle(turned);
    assert.deepEqual([since(), viewShown(turned)], [[], 'compare']);

    // A workspace that is not registered is dropped with its step.
    const gone = await openPage('#workflow/gone:implement?view=compare');
    world.take(gone).respond(404, '');
    await world.settle(gone);
    assert.deepEqual([since(), viewShown(gone), gone.location.hash], [[], 'compare', '#workflow?view=compare']);
  });
  await withWorld({ web: `${STARTER}${reader}` }, async (world) => {
    const page = await openPage(HASH);
    await world.settle(page);
    assert.deepEqual([viewShown(page), detailsTitle(page), page.location.hash], ['steps', 'Read task', '#workflow?ws=web']);
  }, { names: ['web'] });
});

test('workflow comparison: a cell opens its value in the panel for the workspace of its column, without a read, with the focus on its row; Close and Escape lead back to it; "Change it for" goes to the cell of the other column; no step is removed here', async () => {
  await withWorld({ _shared: FOR_ALL, app: FOR_APP }, async (world) => {
    const stored = new Map<string, string>();
    const page = await openCompare(world, COMPARE, { localStorage: storageOf(stored) });
    assert.deepEqual([inspector(page).textContent, inspector(page).getAttribute('aria-label')], [hint, 'The value chosen']);
    const pressed = (): string[] => table(page)!.querySelectorAll('.cw-cell').filter((node) => node.getAttribute('aria-pressed') === 'true').map((node) => node.dataset.wf!);
    // A cell, its panel, and the way back by Close and by Escape.
    for (const [name, back] of [['web', 'close'], ['app', 'Escape'], ['_shared', 'close'], ['web', 'Escape']] as const) {
      const cell = `cell:${name}:${EFFORT}`;
      await press(page, cell);
      const title = `${name === '_shared' ? 'All workspaces' : name}: Implement`;
      assert.deepEqual([world.waiting(page), pressed(), detailsTitle(page), page.location.hash, stored.get('sf-workflow-workspace')], [[], [cell], title, `#workflow?ws=${name}&view=compare`, name], name);
      assert.equal(focusOn(page), `fm:${EFFORT}=${name === 'app' ? 'max' : 'medium'}`, name);
      assert.ok(root(page).all().find((node) => node.dataset.wf === `row:${EFFORT}`)!.scrolledIntoView > 0);
      if (back === 'close') {
        await press(page, 'close');
      } else {
        page.key('Escape');
        await page.flush();
      }
      assert.deepEqual([pressed(), focusOn(page), inspector(page).textContent, viewShown(page)], [[], cell, hint, 'compare'], name);
    }

    // The pair: the same row of the other column, and back to the workspace that it came from.
    await press(page, `cell:app:${MODEL}`);
    assert.deepEqual([control(page, 'pair:here')!.textContent, control(page, 'pair:other')!.textContent, control(page, 'pair:other')!.disabled], ['Only app', 'All workspaces', false]);
    await press(page, 'pair:other');
    assert.deepEqual([pressed(), detailsTitle(page), control(page, 'pair:other')!.textContent, focusOn(page)?.startsWith(`fm:${MODEL}`), world.waiting(page)], [[`cell:_shared:${MODEL}`], 'All workspaces: Implement', 'Only app', true, []]);
    await press(page, 'pair:other');
    assert.deepEqual([pressed(), detailsTitle(page)], [[`cell:app:${MODEL}`], 'app: Implement']);
    page.key('Escape');
    assert.equal(focusOn(page), `cell:app:${MODEL}`);

    // An added step has its way out in Steps, not here; its first value from the plan check's details.
    await press(page, 'cell:app:steps.human-review.findings');
    assert.deepEqual([detailsTitle(page), root(page).querySelector('.ws-remove'), control(page, 'pair:other')], ['app: Human review', null, undefined]);
    await press(page, 'cell:app:planning.task_check.executor');
    partOf(page, 'Also reads this plan')!.querySelector('button')!.click();
    await page.flush();
    assert.deepEqual([pressed(), detailsTitle(page)], [['cell:app:steps.plan_security.model'], 'app: Plan security']);
    await pickView(page, 'steps');
    stepButton(page, 'human-review').click();
    assert.ok(root(page).querySelector('.ws-remove') !== null);
    // The step chosen in Steps is no cell: the panel is as before one.
    await pickView(page, 'compare');
    assert.equal(inspector(page).textContent, hint);
    // "Change it for" while the other column is not read yet.
    await press(page, `cell:app:${EFFORT}`);
    assert.deepEqual([columnsOf(page)[1], control(page, 'pair:other')!.disabled], ['Shared settingsReading…', true]);
    await world.settle(page);
    assert.equal(control(page, 'pair:other')!.disabled, false);

    // The step of the open cell is gone once its workspace is read again: the panel waits for a cell, and
    // the focus is on the checkbox.
    await press(page, 'cell:app:steps.human-review.effort');
    await clicked(world, page, 'fm:steps.human-review.effort=low');
    await world.put('app', effortFile('max'));
    // The file changed since it was read: Reload, at its second click.
    await clicked(world, page, 'save');
    await press(page, 'reload');
    await clicked(world, page, 'reload');
    assert.deepEqual([inspector(page).textContent, pressed(), tableRows(page).includes('Human review'), focusOn(page)], [hint, [], false, 'compare:only']);
  });
});

test('workflow comparison: a choice changes the text of its column alone and Save writes that one\'s file; the unsaved changes of the others stay, and theirs is the bar once a cell of them is open', async () => {
  await withWorld({ _shared: FOR_ALL, app: effortFile('max') }, async (world) => {
    const page = await openCompare(world);
    await clicked(world, page, `cell:app:${EFFORT}`);
    await clicked(world, page, `fm:${EFFORT}=low`);
    const changes = (): string[] => root(page).querySelectorAll('.fm-changes li').map((node) => node.textContent);
    const ofApp = ['Implement, Effort: max · set for this workspace → low · set for this workspace'];
    assert.deepEqual([changes(), columnsOf(page)], [ofApp, ['Value', 'Shared settings', 'app · not saved', 'web']]);
    // Another column: no bar of app's, whose changes the browser still asks about.
    await clicked(world, page, `cell:web:${EFFORT}`);
    assert.deepEqual([root(page).querySelector('.fm-bar'), columnsOf(page)[2], valuesAt(page, EFFORT), asksToLeave(page)], [null, 'app · not saved', ['medium', 'low only here, not saved', 'medium'], true]);
    await clicked(world, page, `fm:${EFFORT}=high`);
    assert.deepEqual([changes(), columnsOf(page), valuesAt(page, EFFORT)], [['Implement, Effort: medium · from the shared settings → high · set for this workspace'], ['Value', 'Shared settings', 'app · not saved', 'web · not saved'], ['medium', 'low only here, not saved', 'high only here, not saved']]);
    await clicked(world, page, 'save');
    assert.deepEqual([await world.text('web'), await world.text('app'), await world.text('_shared')], [effortFile('high'), effortFile('max'), FOR_ALL]);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT)], [['Value', 'Shared settings', 'app · not saved', 'web'], ['medium', 'low only here, not saved', 'high only here']]);
    await clicked(world, page, `cell:app:${EFFORT}`);
    assert.deepEqual([changes(), focusOn(page)], [ofApp, `fm:${EFFORT}=low`]);
    await clicked(world, page, 'save');
    assert.deepEqual([await world.text('web'), await world.text('app'), await world.text('_shared')], [effortFile('high'), effortFile('low'), FOR_ALL]);
    assert.deepEqual([columnsOf(page), valuesAt(page, EFFORT), asksToLeave(page)], [['Value', 'Shared settings', 'app', 'web'], ['medium', 'low only here', 'high only here'], false]);

    // The answer to a choice that comes after a cell of another column was opened changes nothing.
    await press(page, `fm:${EFFORT}=max`);
    await press(page, `cell:web:${EFFORT}`);
    await world.settle(page);
    assert.deepEqual([valuesAt(page, EFFORT), columnsOf(page), detailsTitle(page), root(page).querySelector('.fm-bar .fm-changes')], [['medium', 'low only here', 'high only here'], ['Value', 'Shared settings', 'app', 'web'], 'web: Implement', null]);
  });
});

test('workflow comparison: its address opens it, with one workspace the steps in the same history entry; the view is an entry of its own, a cell none: it changes the workspace of that entry, and Back leads to the one before', async () => {
  await withWorld({}, async (world) => {
    for (const hash of [COMPARE, '#workflow?ws=app&view=compare']) {
      const { page, entries } = await openWithHistory(hash);
      await world.settle(page);
      assert.deepEqual([entries(), viewShown(page), control(page, 'compare'), root(page).querySelector('.wp-railcard') !== null], [[`> ${hash.replace(/[?&]view=compare/, '')}`], 'steps', undefined, true]);
      // Turned to by hand while the page is open: the same.
      page.location.hash = '#workflow?ws=app&view=compare';
      page.window.dispatch('hashchange');
      await world.settle(page);
      assert.deepEqual([entries(), viewShown(page)], [['> #workflow?ws=app'], 'steps']);
    }
  }, { names: ['app'] });
  await withWorld({ web: effortFile('max', STARTER) }, async (world) => {
    const { page, entries, go } = await openWithHistory('#workflow');
    await world.settle(page);
    await pickView(page, 'compare');
    await world.settle(page);
    assert.deepEqual([entries(), viewShown(page), focusOn(page)], [['#workflow?ws=app', '> #workflow?ws=app&view=compare'], 'compare', 'compare']);
    await press(page, `cell:web:${EFFORT}`);
    await press(page, `cell:_shared:${EFFORT}`);
    await press(page, `cell:web:${EFFORT}`);
    assert.deepEqual(entries(), ['#workflow?ws=app', '> #workflow?ws=web&view=compare']);
    await go(-1);
    await world.settle(page);
    assert.deepEqual([entries(), viewShown(page), selected(page)], [['> #workflow?ws=app', '#workflow?ws=web&view=compare'], 'steps', 'app']);
    // Forward: the comparison, all columns read anew, with web the page's own.
    await go(1);
    assert.deepEqual(await sequence(world, page), ['GET web', 'GET _shared', 'GET app']);
    assert.deepEqual([viewShown(page), columnsOf(page), inspector(page).textContent], ['compare', ['Value', 'Shared settings', 'app', 'web'], hint]);
    // Steps and YAML show the workspace of the last cell.
    await press(page, `cell:_shared:${EFFORT}`);
    await pickView(page, 'steps');
    assert.deepEqual([selected(page), entries()], ['_shared', ['#workflow?ws=app', '#workflow?ws=_shared&view=compare', '> #workflow?ws=_shared']]);
  });
});

test('workflow comparison: the part after the job has no row, with messages in one workspace alone too; Steps opened after a cell say of a message\'s address what the read of that cell\'s workspace found, without a new read', async () => {
  const saved = process.env.SF_ENV_FILE;
  const folder = await mkdtemp(join(tmpdir(), 'sf-compare-addresses-'));
  process.env.SF_ENV_FILE = join(folder, 'secrets.env');
  try {
    await writeFile(process.env.SF_ENV_FILE, 'SF_APP_SECRET=https://hooks.example/app\n');
    const tells = (to: string): string => `${STARTER}insert_after:\n${sends('tell_team', to, '{ticket} is merged.').join('\n')}\n`;
    await withWorld({ app: tells('SF_APP_SECRET'), web: tells('SF_WEB_SECRET') }, async (world) => {
      const page = await openCompare(world);
      assert.deepEqual(tableRows(page).filter((row) => /^(Merge check|Merge|Tell team|Archive)$/.test(row)), []);
      await onlyWhere(page, true);
      assert.equal(root(page).querySelector('.cw-same')?.textContent, 'Every workspace has the same values.');
      await onlyWhere(page, false);
      const address = (): string[] => {
        stepButton(page, 'tell_team').click();
        return partOf(page, 'Sent to')!.children.slice(1).map((node) => node.textContent);
      };
      const WEB = ['the address in SF_WEB_SECRET, a line of secrets.env or machine.env', 'There is no https address under SF_WEB_SECRET. Until there is one, nothing is sent: add the line to secrets.env.'];
      const APP = ['the address in SF_APP_SECRET, a line of secrets.env or machine.env', 'The address is set.'];
      await press(page, `cell:web:${EFFORT}`);
      await pickView(page, 'steps');
      assert.deepEqual([world.waiting(page), selected(page), rowOf(page, 'tell_team').querySelector('.wp-offtag')?.textContent, address()], [[], 'web', 'no address', WEB]);
      // A message that is open leaves the comparison without an open cell. There and back again: what the
      // page had goes with the column that is left.
      await pickView(page, 'compare');
      await world.settle(page);
      assert.equal(inspector(page).textContent, hint);
      await press(page, `cell:app:${EFFORT}`);
      await press(page, `cell:web:${EFFORT}`);
      await press(page, `cell:app:${EFFORT}`);
      await pickView(page, 'steps');
      assert.deepEqual([world.waiting(page), selected(page), rowOf(page, 'tell_team').querySelector('.wp-offtag')?.textContent, address()], [[], 'app', undefined, APP]);
    });
    await withWorld({ app: tells('SF_APP_SECRET') }, async (world) => {
      const page = await openCompare(world);
      await onlyWhere(page, true);
      assert.deepEqual(tableRows(page), []);
    });
  } finally {
    if (saved === undefined) {
      delete process.env.SF_ENV_FILE;
    } else {
      process.env.SF_ENV_FILE = saved;
    }
    await rm(folder, { recursive: true, force: true });
  }
});

test('workflow comparison: a cell of another column chosen and then one of the first again, Steps show each workspace\'s own last messages, without a new read; the table says nothing of them', async () => {
  const tells = `${STARTER}insert_after:\n${sends('tell_team', 'SF_TEAM_SECRET', '{ticket} is merged.').join('\n')}\n`;
  await withWorld({ app: tells, web: tells }, async (world) => {
    for (const [workspace, ticket] of [['app', 'APP-12'], ['web', 'WEB-3']] as const) {
      const job = { ...pushedJob(ticket, `${ticket}-x`, 'a'.repeat(40)), workspace };
      const dir = join(world.jobs.root, workspace, `${ticket}.20261105T120000Z`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'job.json'), JSON.stringify(job));
      const { ticket: _ticket, run, next_at: _next, ...message } = tried(ticket, 5, 12);
      await writeFile(join(dir, 'landing-messages.json'), JSON.stringify({ version: 1, created_at: job.created_at, messages: [{ ...message, to: 'SF_TEAM_SECRET', text: `${ticket} is merged.` }] }));
      assert.notEqual(run, job.created_at);
    }
    const page = await openCompare(world, COMPARE, { Date: Noon });
    assert.doesNotMatch(root(page).textContent, /Last messages|sent today/);
    const historyAfter = async (...cells: string[]): Promise<unknown[]> => {
      await pickView(page, 'compare');
      await world.settle(page);
      for (const workspace of cells) {
        await press(page, `cell:${workspace}:${EFFORT}`);
      }
      await pickView(page, 'steps');
      stepButton(page, 'tell_team').click();
      return [world.waiting(page), selected(page), lastOf(page)];
    };
    assert.deepEqual(await historyAfter('web', 'app'), [[], 'app', ['APP-12 · sent today at 12:20']]);
    assert.deepEqual(await historyAfter('app', 'web'), [[], 'web', ['WEB-3 · sent today at 12:20']]);
    assert.deepEqual(await historyAfter('web', '_shared', 'app'), [[], 'app', ['APP-12 · sent today at 12:20']]);
  });
});

test('workflow comparison: somebody who cannot edit sees the values and opens them, without a control', async () => {
  await withWorld({ _shared: FOR_ALL, app: FOR_APP }, async (world) => {
    const page = await openCompare(world);
    assert.deepEqual([lede(page), columnsOf(page), valuesAt(page, EFFORT)], ['The values of all workspaces side by side. Choose one to see where it comes from.', ['Value', 'Shared settings', 'app', 'web'], ['medium', 'max only here', 'medium']]);
    await press(page, `cell:app:${EFFORT}`);
    assert.deepEqual([detailsTitle(page), settingRows(page).Effort, focusOn(page), offered(page, EFFORT), control(page, 'pair:other'), control(page, 'save')], ['app: Implement', 'max · set for this workspace', `row:${EFFORT}`, [], undefined, undefined]);
    page.key('Escape');
    assert.deepEqual([focusOn(page), world.waiting(page)], [`cell:app:${EFFORT}`, []]);
  }, { edits: false });
});

// ---------- "Added in", the link to a step's lines, and an address that names a step ----------

// What all workspaces share adds a step that reads the plan, app's own file one that reads the change and
// a message; each one's first line in its file, and its name.
const ADDS_ALL = `${STARTER}insert_after:\n  - after: task_check\n    step: {id: plan_words, executor: claude, action: skill, skills: [tdd]}\n`;
const ADDS_APP = `${effortFile('max')}insert_after:\n  - after: implement\n    step: {id: human-review, executor: claude, action: skill, skills: [tdd]}\n${sends('tell_boss', 'SF_BOSS_SECRET', 'Merged.').join('\n')}\n`;
const ADDED = { plan_words: { entry: '_shared', line: 4, name: 'Plan words' }, 'human-review': { entry: 'app', line: 7, name: 'Human review' }, tell_boss: { entry: 'app', line: 9, name: 'Tell boss' } } as const;
type Added = keyof typeof ADDED;
const linkTo = (id: Added): string => `#workflow?ws=${ADDED[id].entry}&view=yaml&step=${id}`;
// These files' world; its answers look for the message's address in no settings file.
async function withAdded(work: (world: World) => Promise<void>, options: Parameters<typeof withWorld>[2] = {}): Promise<void> {
  const saved = process.env.SF_ENV_FILE;
  process.env.SF_ENV_FILE = '';
  try {
    await withWorld({ _shared: ADDS_ALL, app: ADDS_APP }, work, options);
  } finally {
    if (saved === undefined) {
      delete process.env.SF_ENV_FILE;
    } else {
      process.env.SF_ENV_FILE = saved;
    }
  }
}
async function openAdded(world: World, hash: string): Promise<Awaited<ReturnType<typeof openWithHistory>>> {
  const opened = await openWithHistory(hash);
  await world.settle(opened.page);
  return opened;
}
const addedIn = (page: Page): FakeElement => inspector(page).querySelector('.wf-origin a')!;
// The name of the settings that add it.
const addedBy = (id: Added): string => (ADDED[id].entry === '_shared' ? 'Shared settings' : `Classic in ${ADDED[id].entry}`);
// The view, the entry, the marks of the text's lines and the panel's title.
const nowAt = (page: Page): unknown[] => [viewShown(page), selected(page), layerMarks(page), panel(page)];
const atLines = (id: Added): unknown[] => ['yaml', ADDED[id].entry, [`cursor ${ADDED[id].line}`], ADDED[id].name];
// An address put in by hand, or a link of another page, while the page is open.
async function turnTo(world: World, page: Page, hash: string): Promise<void> {
  page.location.hash = hash;
  page.window.dispatch('hashchange');
  await world.settle(page);
}
function cursorTo(page: Page, line: number): void {
  const at = source(page).value.split('\n').slice(0, line - 1).join('\n').length + 1;
  source(page).setSelectionRange(at, at);
  source(page).dispatch('click');
}

test('workflow link: "Added in" leads from Steps, the YAML and the comparison to the step\'s first line in the file that adds it, of the workspace or of all; each Back opens the step\'s details in Steps, in the workspace that the link was in, and Forward the lines again', async () => {
  await withAdded(async (world) => {
    type Opened = Awaited<ReturnType<typeof openWithHistory>>;
    const chosen = async (page: Page, id: Added): Promise<void> => {
      stepButton(page, id).click();
      await page.flush();
    };
    const cases: Array<{ from: string; id: Added; workspace: string; open: () => Promise<Opened>; before: string[] }> = [
      ...(['human-review', 'plan_words', 'tell_boss'] as const).flatMap((id) => [
        {
          from: 'Steps', id, workspace: 'app', before: [], open: async () => {
            const opened = await openAdded(world, '#workflow?ws=app');
            await chosen(opened.page, id);
            return opened;
          },
        },
        {
          // The shared step is not in this file: its details stay beside the text, from Steps.
          from: 'the YAML', id, workspace: 'app', before: ['#workflow?ws=app'], open: async () => {
            const opened = await openAdded(world, '#workflow?ws=app');
            await chosen(opened.page, id);
            await pickView(opened.page, 'yaml');
            await world.settle(opened.page);
            return opened;
          },
        },
      ]),
      // A message has no value to compare.
      ...([['human-review', 'app'], ['plan_words', 'app'], ['plan_words', 'web'], ['plan_words', '_shared']] as const).map(([id, workspace]) => ({
        from: 'the comparison', id, workspace, before: [], open: async () => {
          const opened = await openAdded(world, '#workflow?ws=app&view=compare');
          await clicked(world, opened.page, `cell:${workspace}:steps.${id}.effort`);
          return opened;
        },
      })),
    ];
    for (const { from, id, workspace, open, before } of cases) {
      const said = `${id} from ${from}, ${workspace}`;
      const { page, entries, go, follow } = await open();
      assert.deepEqual([addedIn(page).textContent, addedIn(page).href], [addedBy(id), linkTo(id)], said);
      await follow(addedIn(page));
      await world.settle(page);
      const left = `#workflow?ws=${workspace}&step=${id}`;
      assert.deepEqual([nowAt(page), entries()], [atLines(id), [...before, left, `> ${linkTo(id)}`]], said);
      for (const by of [-1, 1, -1]) {
        await go(by);
        await world.settle(page);
        assert.deepEqual([nowAt(page), entries()], by === 1 ? [atLines(id), [...before, left, `> ${linkTo(id)}`]]
          : [['steps', workspace, [], ADDED[id].name], [...before, `> ${left}`, linkTo(id)]], `${said}, ${by}`);
      }
    }
  });
});

test('workflow link: an address with a step opens it in its view, directly or while the page is open, and goes on naming it; one that the file does not name leaves the cursor at the top with its details, an unknown one chooses none, an error gets the cursor; the comparison\'s names none', async () => {
  await withAdded(async (world) => {
    const cases: Array<[string, unknown[]]> = [
      ...(Object.keys(ADDED) as Added[]).map((id): [string, unknown[]] => [linkTo(id), atLines(id)]),
      ['#workflow?ws=app&step=human-review', ['steps', 'app', [], 'Human review']],
      ['#workflow?ws=app&view=yaml&step=fix', ['yaml', 'app', ['cursor 1'], 'Fix']],
      // The first line of any step.
      ['#workflow?ws=app&view=yaml&step=gone', ['yaml', 'app', ['cursor 4'], 'Implement']],
      ['#workflow?ws=app&step=gone', ['steps', 'app', [], 'Choose a step']],
    ];
    for (const [hash, there] of cases) {
      const { page, entries } = await openAdded(world, hash);
      assert.deepEqual([nowAt(page), entries()], [there, [`> ${hash}`]], hash);
      // The same address again while the page is open, from the other view and from another workspace.
      for (const other of ['#workflow?ws=app&view=yaml', '#workflow?ws=app', '#workflow?ws=web']) {
        await turnTo(world, page, other);
        assert.equal(page.location.hash, other, hash);
        await turnTo(world, page, hash);
        assert.deepEqual([nowAt(page), page.location.hash], [there, hash], `${hash} after ${other}`);
      }
    }
    // Another step chosen, by the cursor or by a click, leaves the address as it is.
    const { page, entries } = await openAdded(world, linkTo('human-review'));
    cursorTo(page, 4);
    assert.deepEqual([nowAt(page), entries()], [['yaml', 'app', ['cursor 4'], 'Implement'], [`> ${linkTo('human-review')}`]]);
    await turnTo(world, page, '#workflow?ws=app&step=human-review');
    stepButton(page, 'fix').click();
    assert.deepEqual([detailsTitle(page), page.location.hash], ['Fix', '#workflow?ws=app&step=human-review']);

    // The comparison takes no step, directly and while the page is open.
    const compared = await openAdded(world, '#workflow?ws=app&view=compare&step=human-review');
    assert.deepEqual([viewShown(compared.page), inspector(compared.page).textContent, compared.entries()], ['compare', hint, ['> #workflow?ws=app&view=compare']]);
    await turnTo(world, compared.page, linkTo('human-review'));
    await turnTo(world, compared.page, '#workflow?ws=app&view=compare&step=human-review');
    assert.deepEqual([viewShown(compared.page), compared.entries()], ['compare', ['> #workflow?ws=app&view=compare']]);

    // A file that does not pass its checks.
    await world.put('app', ADDS_APP.replace('effort: max', 'effort: most'));
    const refused = await openAdded(world, linkTo('human-review'));
    assert.deepEqual([layerMarks(refused.page)[0], panel(refused.page), refused.entries()], ['cursor 5', 'Error on line 5', [`> ${linkTo('human-review')}`]]);
  });
  // With one workspace that address shows Steps, without the step.
  await withAdded(async (world) => {
    const { page, entries } = await openAdded(world, '#workflow?ws=app&view=compare&step=human-review');
    assert.deepEqual([nowAt(page), entries()], [['steps', 'app', [], 'Choose a step'], ['> #workflow?ws=app']]);
    await turnTo(world, page, '#workflow?ws=app&view=compare&step=human-review');
    assert.deepEqual([nowAt(page), entries()], [['steps', 'app', [], 'Choose a step'], ['> #workflow?ws=app']]);
  }, { names: ['app'] });
});

test('workflow link: whoever cannot edit gets the workflow in force at such an address, the step\'s details beside it without a link and its lines, where that text has some, marked and in view', async () => {
  await withAdded(async (world) => {
    for (const id of ['human-review', 'plan_words', 'tell_boss'] as const) {
      const hash = `#workflow?ws=app&view=yaml&step=${id}`;
      const { page, entries } = await openAdded(world, hash);
      const origin = inspector(page).querySelector('.wf-origin')!;
      assert.deepEqual([viewShown(page), source(page), detailsTitle(page), entries()], ['yaml', null, ADDED[id].name, [`> ${hash}`]], id);
      assert.deepEqual([origin.textContent, origin.querySelectorAll('a')], [`Added in ${addedBy(id)}`, []], id);
      // The answer's text is of the job: it has neither a step that reads the plan nor a message.
      const lines = root(page).querySelectorAll('.wf-yaml li.hl');
      assert.deepEqual([lines[0], lines.at(-1)].map((line) => [line?.querySelector('code')!.textContent.trim(), line?.scrolledIntoView]), id !== 'human-review' ? [[undefined, undefined], [undefined, undefined]]
        : [['- id: human-review', 1], ['- tdd', 1]], id);
      // While the page is open too.
      await turnTo(world, page, '#workflow?ws=app&view=yaml&step=fix');
      assert.deepEqual([detailsTitle(page), marked(page)[0]?.trim(), root(page).querySelector('.wf-yaml li.hl')!.scrolledIntoView], ['Fix', '- id: fix', 1], id);
    }
  }, { edits: false });
});

test('workflow link: with unsaved changes the cursor goes to the step\'s line in them, the draft stays and nothing is saved, a Save that waited for its check neither', async () => {
  await withAdded(async (world) => {
    const { page, entries, follow } = await openAdded(world, linkTo('human-review'));
    const typed = `# one\n# two\n${ADDS_APP}`;
    await typeInto(page, typed);
    // The Save waits for the check, which is not even asked for yet.
    await press(page, 'save');
    assert.deepEqual([status(page), world.waiting(page)], ['Checking, then saving…', []]);
    // The address is the one that shows already; the entry that is left gets its own before.
    await follow(addedIn(page));
    await world.settle(page);
    assert.deepEqual([nowAt(page), source(page).value === typed], [['yaml', 'app', ['cursor 9'], 'Human review'], true]);
    assert.deepEqual(entries(), ['#workflow?ws=app&step=human-review', `> ${linkTo('human-review')}`]);
    // To the file of all and back again.
    await turnTo(world, page, '#workflow?ws=app&step=plan_words');
    await follow(addedIn(page));
    await world.settle(page);
    assert.deepEqual([nowAt(page), source(page).value], [atLines('plan_words'), ADDS_ALL]);
    await turnTo(world, page, linkTo('tell_boss'));
    assert.deepEqual([nowAt(page), source(page).value === typed, asksToLeave(page)], [['yaml', 'app', ['cursor 11'], 'Tell boss'], true, true]);
    assert.deepEqual([savesOf(page), await world.text('app'), await world.text('_shared')], [[], ADDS_APP, ADDS_ALL]);
  });
});

test('workflow link: a step that somebody else added to the file after its YAML was open here gets the cursor and its details at the first click on its link', async () => {
  await withAdded(async (world) => {
    for (const id of Object.keys(ADDED) as Added[]) {
      const { entry } = ADDED[id];
      // The file without any added step, as the page reads and keeps it.
      const [before, after] = entry === 'app' ? [effortFile('max'), ADDS_APP] : [STARTER, ADDS_ALL];
      await world.put(entry, before);
      const { page, entries, follow } = await openAdded(world, `#workflow?ws=${entry}&view=yaml`);
      assert.equal(source(page).value, before, id);
      await world.put(entry, after);
      await pickView(page, 'steps');
      await pickEntry(page, 'web');
      await world.settle(page);
      await pickEntry(page, entry);
      await world.settle(page);
      stepButton(page, id).click();
      await page.flush();
      const left = entries().length;
      await follow(addedIn(page));
      await world.settle(page);
      assert.deepEqual([nowAt(page), source(page).value], [atLines(id), after], id);
      assert.deepEqual(entries().slice(left - 1), [`#workflow?ws=${entry}&step=${id}`, `> ${linkTo(id)}`], id);
    }
  });
});

test('workflow link: an answer that comes after another workspace was chosen moves no cursor there: the file\'s, and the check\'s of a draft', async () => {
  const WEB = `${effortFile('high')}  fix:\n    effort: low\n`;
  await withAdded(async (world) => {
    await world.put('web', WEB);
    for (const drafted of [false, true]) {
      const { page, entries, follow } = await openAdded(world, '#workflow?ws=app&view=yaml');
      const text = `# one\n${ADDS_APP}`;
      if (drafted) {
        await typeInto(page, text);
        page.tick(300);
        await world.settle(page);
      }
      cursorTo(page, drafted ? 8 : 7);
      await follow(addedIn(page));
      // The page's own read, then the one whose answer comes late.
      assert.equal(await world.next(page), 'GET app');
      assert.deepEqual(world.waiting(page), [drafted ? 'check app' : 'file app']);
      const late = world.take(page);
      const { selection } = await world.view('app');
      await pickEntry(page, 'web');
      assert.deepEqual(entries(), ['#workflow?ws=app&step=human-review', linkTo('human-review'), '> #workflow?ws=web&view=yaml']);
      await world.settle(page);
      cursorTo(page, 6);
      const there = [['yaml', 'web', ['cursor 6'], 'Fix'], WEB];
      assert.deepEqual([nowAt(page), source(page).value], there);
      late.respond(200, drafted ? { ok: true, result: passes(text, selection) } : fileOf(ADDS_APP, selection));
      await world.settle(page);
      assert.deepEqual([nowAt(page), source(page).value], there, `drafted: ${drafted}`);
    }
  });
});

test('workflow link: a workspace or a view chosen, and an address with an unknown workspace, take the step out of the address, the entry that is left keeps it; a click for a new tab or window leaves the history as it was', async () => {
  await withAdded(async (world) => {
    const { page, entries, go } = await openAdded(world, linkTo('human-review'));
    await pickEntry(page, 'web');
    await world.settle(page);
    assert.deepEqual(entries(), [linkTo('human-review'), '> #workflow?ws=web&view=yaml']);
    await go(-1);
    await world.settle(page);
    assert.deepEqual([nowAt(page), entries()], [atLines('human-review'), [`> ${linkTo('human-review')}`, '#workflow?ws=web&view=yaml']]);
    await pickView(page, 'steps');
    await world.settle(page);
    assert.deepEqual([nowAt(page), entries()], [['steps', 'app', [], 'Human review'], [linkTo('human-review'), '> #workflow?ws=app']]);

    // The keys that a browser opens a link elsewhere with.
    const before = entries();
    for (const held of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
      const event = addedIn(page).dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...held });
      assert.deepEqual([event.defaultPrevented, entries(), detailsTitle(page), world.waiting(page)], [false, before, 'Human review', []], JSON.stringify(held));
    }

    // Unknown: the default entry, with nothing chosen, and also while the page is open.
    for (const open of [() => openWithHistory('#workflow?ws=gone&view=yaml&step=human-review'), async () => {
      const opened = await openAdded(world, linkTo('human-review'));
      opened.page.location.hash = '#workflow?ws=gone&view=yaml&step=human-review';
      opened.page.window.dispatch('hashchange');
      await opened.page.flush();
      return opened;
    }]) {
      const gone = await open();
      assert.deepEqual(world.waiting(gone.page), ['GET gone']);
      world.take(gone.page).respond(404, '');
      await gone.page.flush();
      assert.deepEqual(gone.entries(), ['> #workflow?view=yaml']);
      await world.settle(gone.page);
      assert.deepEqual([gone.entries(), viewShown(gone.page)], [['> #workflow?view=yaml'], 'yaml']);
      assert.notEqual(panel(gone.page), 'Human review');
    }

    // The first choice where nobody had chosen a workspace: the entry that is left says it, beside its step.
    const first = await openAdded(world, '#workflow?step=human-review');
    const shown = selected(first.page);
    await pickView(first.page, 'yaml');
    assert.deepEqual(first.entries(), [`#workflow?ws=${shown}&step=human-review`, `> #workflow?ws=${shown}&view=yaml`]);
  });
});

test('yaml: where the settings extend a workflow of the workspace\'s own, a link to its editor stands beside the name of the settings file, in the read-only view in the place of the instruction, and the settings file is edited and saved as before', async () => {
  // A file of differences has the template_id of its template: the ID of the link is the file's name.
  const own = { ...appSelection(), template_id: 'classic', own_file: 'workflows/app/quick-look.yaml' };
  const overlay = 'schema_version: 1\nextends: quick-look\n';
  const link = (of: Page): FakeElement | undefined => root(of).querySelectorAll('a').find((node) => node.textContent === 'Edit this workflow' && !node.hidden);
  const page = await openText(overlay, own);
  assert.deepEqual([source(page).value, source(page).getAttribute('aria-label')], [overlay, 'workflows/app.yaml']);
  // Beside the name above the textarea while the fold below is closed.
  assert.equal(foldOf(page, 'whole').open, false);
  assert.deepEqual([link(page)!.getAttribute('href'), link(page)!.parentElement!.textContent], ['#workflows?ws=app&id=quick-look&mode=edit', 'workflows/app.yamlEdit this workflow']);
  assert.equal(openFold(page, 'whole').querySelector('.wf-def p')!.textContent, 'Read-only.');
  await typeInto(page, `${overlay}planning: {approval: {mode: required}}\n`);
  page.tick(300);
  await page.flush();
  checked(checksOf(page).at(-1)!, own);
  await page.flush();
  assert.equal(control(page, 'save')?.disabled, false);
  await press(page, 'save');
  assert.deepEqual(JSON.parse(savesOf(page).at(-1)!.body!), { content: `${overlay}planning: {approval: {mode: required}}\n`, sha256: DIGEST });
  savesOf(page).at(-1)!.respond(200, { ok: true, result: { sha256: 'b'.repeat(64), projection: own } });
  await page.flush();
  assert.equal(status(page), 'Saved workflows/app.yaml.');
  // A refusal of the draft for a fault in that file is said whole, and no line of the draft is marked.
  const message = 'workflows/app/quick-look.yaml:7:19: Use the action skill, which reads, or run, which runs a command.';
  await typeInto(page, `${overlay}planning: {approval: {mode: advisory}}\n`);
  page.tick(300);
  await page.flush();
  checksOf(page).at(-1)!.respond(200, refused(message));
  await page.flush();
  assert.ok(root(page).textContent.includes(message));
  assert.deepEqual(layerMarks(page).filter((mark) => mark.startsWith('error')), []);
  assert.equal(link(page)!.getAttribute('href'), '#workflows?ws=app&id=quick-look&mode=edit', 'the link stays while the draft fails');
  // For a template the sentence stays the template's, and there is no link.
  const template = await openText(overlay);
  assert.match(openFold(template, 'whole').querySelector('.wf-def p')!.textContent, /^Read-only: template /);
  assert.equal(link(template), undefined);
  // Without the settings' editor the link follows the word in the one text that shows.
  const reader = await openPage('#workflow?ws=app&view=yaml');
  reads(reader).at(-1)!.respond(200, { ...editable(own), can_edit_overlay: false });
  await reader.flush();
  assert.equal(root(reader).querySelector('.wf-def p')!.textContent, 'Read-only. Edit this workflow');
  assert.deepEqual([link(reader)!.getAttribute('href'), root(reader).querySelector('textarea')], ['#workflows?ws=app&id=quick-look&mode=edit', null]);
});

test('workflow step: while the reviews are off, "Enabled" goes by the workflow that the page shows: a step of a template does not run and one of an own file does, also when a draft, or its Save, changes which of them the settings extend', async () => {
  const OWN_FILE = 'schema_version: 1\nid: quick-look\nflow:\n  id: readers\n  kind: sequential\n  children:\n    - {id: first, action: skill, skills: [tdd], optional: true, enabled: true}\n';
  const [ofTemplate, ofOwn] = [`${STARTER}${readsBy('enabled: true').join('\n').replace('[human-review]', '[tdd]')}\n`, 'schema_version: 1\nextends: quick-look\n'];
  const files = { 'app/quick-look': OWN_FILE, app: ofTemplate, web: ofOwn, 'web/quick-look': OWN_FILE };
  await withWorld(files, async (world) => {
    // Whether the details of that step say that it does not run.
    const stopped = async (page: Page, id: string): Promise<boolean> => {
      await pickView(page, 'steps');
      stepButton(page, id).click();
      await world.settle(page);
      const { Enabled: words } = settingRows(page);
      assert.ok(words!.startsWith('on'), words);
      return words!.includes('It does not run while the reviews are off (SF_REVIEW=off).');
    };
    const drafted = async (page: Page, text: string): Promise<void> => {
      await pickView(page, 'yaml');
      await world.settle(page);
      await typeInto(page, text);
      page.tick(300);
      await world.settle(page);
    };
    for (const [name, saved, draft] of [['app', { id: 'human-review', off: true, text: ofTemplate }, { id: 'first', off: false, text: ofOwn }], ['web', { id: 'first', off: false, text: ofOwn }, { id: 'human-review', off: true, text: ofTemplate }]] as const) {
      const page = await openCompare(world, `#workflow?ws=${name}`);
      assert.equal(await stopped(page, saved.id), saved.off, `${name}, saved`);
      await drafted(page, draft.text);
      assert.equal(await stopped(page, draft.id), draft.off, `${name}, draft`);
      await drafted(page, saved.text);
      assert.equal(await stopped(page, saved.id), saved.off, `${name}, draft taken back`);
      await drafted(page, draft.text);
      await clicked(world, page, 'save');
      assert.equal(await world.text(name), draft.text);
      assert.equal(await stopped(page, draft.id), draft.off, `${name}, draft saved`);
    }
  }, { env: { SF_REVIEW: 'off' } });
});

test('workflow step: while the reviews are off, "Enabled" says of a step after Implement that it does not run also where the settings extend the workspace\'s own file of differences, before and after a draft and its Save; it says nothing of a step that reads a plan', async () => {
  const added = readsBy('enabled: true').join('\n').replace('[human-review]', '[tdd]');
  const own = `${STARTER}${added}\n`;
  // The settings on top of that file add the step that reads a plan.
  const settings = 'schema_version: 1\nextends: careful\ninsert_after:\n  - after: task_check\n    step: {id: plan-reader, executor: claude, action: skill, skills: [tdd], optional: true, enabled: true}\n';
  await withWorld({ app: settings, 'app/careful': own }, async (world) => {
    const page = await openCompare(world, '#workflow?ws=app');
    const says = async (when: string): Promise<void> => {
      await pickView(page, 'steps');
      for (const [id, off] of [['human-review', true], ['plan-reader', false]] as const) {
        stepButton(page, id).click();
        await world.settle(page);
        const { Enabled: words } = settingRows(page);
        assert.ok(words!.startsWith('on'), `${when}, ${id}: ${words}`);
        assert.equal(words!.includes('It does not run while the reviews are off (SF_REVIEW=off).'), off, `${when}, ${id}`);
      }
    };
    await says('saved');
    const draft = `${settings}steps: {implement: {effort: high}}\n`;
    await pickView(page, 'yaml');
    await world.settle(page);
    await typeInto(page, draft);
    page.tick(300);
    await world.settle(page);
    await says('Preview');
    await clicked(world, page, 'save');
    assert.equal(await world.text('app'), draft);
    await says('Save');
  }, { env: { SF_REVIEW: 'off' } });
});

// ---------- The page of one workflow beside the settings (workflow-file.js) ----------

// An own workflow that says most of what a step can say.
const PIECE = `# The whole piece.
schema_version: 1
id: full
flow:
  id: piece
  kind: sequential
  children:
    - {id: idea, action: skill, skills: [tdd], model: claude-opus-5-5, effort: high, timeout_ms: 120000}
    - {id: look, action: skill, skills: [tdd], optional: true, findings: comments}
    - {id: like_it, action: ask, text: "Do you like it?"}
    - {id: play, action: run, shell: "./play.sh"}
`;
// The words of a value's source, and of what the settings may change.
const SOURCES = /the factory's own|set for (this|all|the whole)|set in |shared settings|workspaces\.json|environment|, default\)|\(this step\)|may change|may turn|Template step|Inserted step|as the plan check/;
// The skill of these files, which their read looks for among the installed ones.
async function installTdd(t: TestContext): Promise<void> {
  const [folder, before] = [await mkdtemp(join(tmpdir(), 'sf-workflow-page-')), process.env.SF_SKILLS_DIR];
  await mkdir(join(folder, 'skills', 'tdd'), { recursive: true });
  await writeFile(join(folder, 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: Test first.\n---\n');
  await writeFile(join(folder, '.skill-lock.json'), JSON.stringify({ skills: { tdd: {} } }));
  process.env.SF_SKILLS_DIR = join(folder, 'skills');
  t.after(() => {
    if (before === undefined) {
      delete process.env.SF_SKILLS_DIR;
    } else {
      process.env.SF_SKILLS_DIR = before;
    }
    return rm(folder, { recursive: true, force: true });
  });
}
const openFileOf = async (world: World, id: string): Promise<Page> => openFile(`#workflows?ws=app&id=${id}`, { ...await world.file('app', id), codex_defaults: codexOf('gpt-6.3-astra', 'high', 'work') });

// The rows of each step of that page, which offers nothing to change in any of them.
function rowsOfSteps(page: Page): Record<string, Record<string, string>> {
  return Object.fromEntries(fileKeys(page).map((key) => {
    fileStep(page, key).click();
    const details = fileDetails(page);
    assert.deepEqual([details.querySelector('.wf-origin'), details.querySelector('.wf-paths'), details.querySelectorAll('button, select, input, textarea').length], [null, null, 0], key);
    const cells = details.querySelectorAll('.wf-dl dt, .wf-dl dd').map((cell) => cell.textContent);
    return [key, Object.fromEntries(cells.flatMap((name, index) => (index % 2 === 0 ? [[name, cells[index + 1]!]] : [])))];
  }));
}

test('workflow page: the details of a complete file and of a template have no words for where a value comes from and nothing about the settings, those of a file of differences only for the first; a Codex step without a model says where the value of its own files comes from on each', async (t) => {
  await installTdd(t);
  const careful = `${STARTER}steps:\n  implement: {effort: low, model: claude-opus-5-5}\n  simplify: {enabled: true}\ninsert_after:\n  - after: implement\n    step: {id: polish, executor: claude, action: skill, skills: [tdd], optional: true}\n`;
  await withWorld({ app: 'schema_version: 1\nextends: usual\n', 'app/usual': PIECE.replace('id: full', 'id: usual'), 'app/full': PIECE, 'app/careful': careful, _shared: `${STARTER}steps:\n  codex_gate: {timeout_ms: 600000}\n` }, async (world) => {
    const seen: Record<string, Record<string, Record<string, string>>> = {};
    for (const id of ['full', 'careful', 'classic']) {
      const page = await openFileOf(world, id);
      const steps = rowsOfSteps(page);
      for (const key of id === 'careful' ? [] : fileKeys(page)) {
        fileStep(page, key).click();
        assert.doesNotMatch(fileDetails(page).textContent.replaceAll(/ \(Codex's config\.toml[^)]*\)/g, ''), SOURCES, `${id}, ${key}`);
      }
      // The steps of this workflow alone: neither the planning nor what follows the merge.
      assert.deepEqual(filePage(page).querySelectorAll('.wp-band').map((band) => band.getAttribute('aria-label')), ['The job'], id);
      seen[id] = steps;
    }
    const { full, careful: differs, classic: template } = seen as Record<'full' | 'careful' | 'classic', Record<string, Record<string, string>>>;
    assert.deepEqual([Object.keys(full), full.idea!.Model, full.idea!.Effort, full.idea!['Time limit'], full.play!['Time limit'], full.look!.Optional], [['idea', 'look', 'like_it', 'play'], 'Opus 5.5', 'high', '2 min', '10 min', 'yes']);
    assert.deepEqual([differs.implement!.Model, differs.implement!.Effort, differs.simplify!.Enabled, differs.polish!.Skills, differs.polish!.Optional], [...['Opus 5.5', 'low', 'on', 'tdd'].map((value) => `${value} · set in this file`), 'yes']);
    // A template has an optional step too, and its page says no more of it.
    assert.deepEqual([template.implement!.Model, template.simplify!.Optional], ['Claude Code default', 'yes']);
    // web has the template as its default, so its settings show the same step.
    const settings = await openPage('#workflow?ws=web');
    reads(settings).at(-1)!.respond(200, { ...await world.view('web'), codex_defaults: codexOf('gpt-6.3-astra', 'high', 'work') });
    await settings.flush();
    stepButton(settings, 'codex_gate').click();
    assert.match(settingRows(settings).Model!, /^gpt-6\.3-astra \(Codex's config\.toml, profile work/);
    assert.deepEqual([template.codex_gate!.Model, differs.codex_gate!.Model], [settingRows(settings).Model, settingRows(settings).Model]);
    // Without edit rights the settings show the values as text, as the page of the workflow does.
  }, { edits: false });
});

test('workflow page: each value of a file of differences says which file set it: this one, the settings, the own file under them by its name, the shared settings or none; the settings of that workspace keep their words', async (t) => {
  await installTdd(t);
  const reader = 'insert_after:\n  - after: implement\n    step: {id: reader, executor: claude, action: skill, skills: [tdd], model: claude-opus-5-5, effort: low, optional: true}\n';
  const files = {
    _shared: `${STARTER}limits: {stalled_gate_rounds: 4}\nreviews: {sensitive_paths: ["shared/**"]}\nsteps:\n  implement: {effort: low}\n${reader}`,
    'app/careful-work': `${READS_SHARED}limits: {tool_stall_minutes: 8}\nreviews: {gate_level: full}\nsteps:\n  reader: {effort: medium}\n  fix: {effort: medium}\n`,
    app: 'schema_version: 1\nextends: careful-work\nsteps:\n  reader: {skills: [tdd]}\n  codex_gate: {timeout_ms: 600000}\n',
    'app/quick-check': 'schema_version: 1\nextends: default\nlimits: {implementer_max_turns: 90}\nreviews: {claude_review: ticket, gate_full_paths: ["src/**"]}\nsteps:\n  reader: {enabled: true}\n  implement: {effort: low, model: null}\n  fix: {effort: null}\n  last_review: {skills: []}\n',
    'app/on-shared': `${READS_SHARED}steps:\n  reader: {effort: high}\n`, 'app/on-classic': `${STARTER}steps:\n  implement: {effort: high}\n`,
  };
  await withWorld(files, async (world) => {
    const page = await openFileOf(world, 'quick-check');
    const rows = rowsOfSteps(page);
    const { Model, Effort, Skills, Optional, Enabled, 'What it finds': finds } = rows.reader!;
    assert.deepEqual([Model, Effort, Skills, Enabled, finds, Optional], [
      'Opus 5.5 · from the shared settings', 'medium · from Careful work', 'tdd · set for this workspace', 'on · set in this file', 'goes to a fix · the factory\'s own', 'yes',
    ]);
    // It repeats the effort of the shared settings, and lets go the model of Implement and the effort of Fix.
    assert.deepEqual([rows.implement!.Effort, rows.implement!.Model, rows.fix!.Effort], ['low · set in this file', 'fable-5 · set for the whole factory (SF_MODEL)', 'Claude Code default']);
    assert.equal(rows.last_review!.Skills, 'none · set in this file');
    // The limits and the review rules, one of each file, of the environment and of the factory.
    assert.deepEqual([rows.implement!['Turn limit'], rows.implement!['Hung command'], rows.codex_gate!['Rounds without progress'], rows.reader!['Turn limit'], rows.fix!['Rounds without progress']], [
      '90 · set in this file', 'ended after 8 minutes with no process running · from Careful work', '4 · from the shared settings', '70 · set for the whole factory (SF_REVIEW_MAX_TURNS)', '3 · the factory\'s own (SF_MAX_ITERATIONS is not set)',
    ]);
    assert.deepEqual([rows.claude_review!['Which Tasks'], rows.codex_gate!['When it runs in full'], rows.codex_gate!['More paths that make it full'], rows.codex_gate!['More sensitive paths']], [
      'only a Task that asks for it (review: claude) · set in this file', 'always · from Careful work', 'src/** · set in this file', 'shared/** · from the shared settings',
    ]);
    // The rows that name no file in the settings name none here.
    assert.deepEqual([rows.codex_gate!['Time limit'], rows.implement!.Session], ['10 min (this step)', 'a fresh session']);

    // The files over the shared settings and over Classic, which have nothing to do with these settings.
    const shared = rowsOfSteps(await openFileOf(world, 'on-shared'));
    assert.deepEqual([shared.reader!.Effort, shared.reader!.Model, shared.reader!.Skills, shared.implement!.Effort], ['high · set in this file', 'Opus 5.5 · from the shared settings', 'tdd · from the shared settings', 'low · from the shared settings']);
    const classic = rowsOfSteps(await openFileOf(world, 'on-classic'));
    assert.deepEqual([classic.implement!.Effort, classic.implement!.Model, classic.codex_gate!['When it runs in full'], Object.hasOwn(classic, 'reader')], ['high · set in this file', 'fable-5 · set for the whole factory (SF_MODEL)', 'by the risk of the change, and always where it reviews alone · set for the whole factory (SF_GATE_LEVEL)', false]);

    // The own file under the settings has no name of its own in Workflow settings.
    const settings = await openCompare(world, '#workflow?ws=app');
    stepButton(settings, 'reader').click();
    const { Effort: effort, Skills: skills, Optional: optional } = settingRows(settings);
    assert.deepEqual([effort, skills, optional], ['medium · the factory\'s own', 'tdd · set for this workspace', 'yes: a workspace may turn it off']);
    stepButton(settings, 'codex_gate').click();
    assert.equal(settingRows(settings)['When it runs in full'], 'always · the factory\'s own (SF_GATE_LEVEL is not set)');
    stepButton(settings, 'implement').click();
    assert.equal(settingRows(settings)['Hung command'], 'ended after 8 minutes with no process running · set for this workspace');
  }, { edits: false, env: { ...GATED, SF_MODEL: 'fable-5', SF_REVIEW_MAX_TURNS: '70', SF_GATE_LEVEL: 'auto' } });
});

test('workflow page: over settings that extend a complete file the values of that file have its name and what the factory filled into it has none; with the Codex gate off the review rule of a file says so without a source', async (t) => {
  await installTdd(t);
  const piece = PIECE.replace('id: full', 'id: whole-piece').replace('findings: comments', 'findings: fail').concat('limits: {review_max_turns: 12}\n');
  const files = {
    app: 'schema_version: 1\nextends: whole-piece\n', 'app/whole-piece': piece, 'app/quick-check': 'schema_version: 1\nextends: default\nsteps:\n  look: {effort: low}\n',
    'app/on-classic': `${STARTER}reviews: {claude_review: ticket, gate_level: full}\n`,
  };
  await withWorld(files, async (world) => {
    const { idea, look, play } = rowsOfSteps(await openFileOf(world, 'quick-check'));
    assert.deepEqual([idea!.Model, idea!.Effort, idea!.Skills, idea!['Time limit'], idea!['Turn limit']], ['Opus 5.5 · from Whole piece', 'high · from Whole piece', 'tdd · from Whole piece', '2 min (this step)', '12 · from Whole piece']);
    // idea leaves out what its comments do, and play its time limit.
    assert.deepEqual([idea!['What it finds'], look!['What it finds'], look!.Effort, look!.Optional, look!.Enabled], ['stays as comments · the factory\'s own', 'a comment asking for a change fails the step · from Whole piece', 'low · set in this file', 'yes', 'on · the factory\'s own']);
    assert.equal(play!['Time limit'], '10 min · the factory\'s own');
    const reviews = rowsOfSteps(await openFileOf(world, 'on-classic'));
    assert.deepEqual([reviews.claude_review!['Which Tasks'], reviews.codex_gate!['When it runs in full']], [EVERY, 'always · set in this file']);
  }, { edits: false, env: { SF_GATE: 'off' } });
});

test('workflow page: a Save of the settings of a workspace, or of all, that ends while a workflow is open changes nothing on the page and is saved; an unsaved draft of another workspace, Show step IDs and the words of the settings are there on the way back', async (t) => {
  await installTdd(t);
  const kept = `${STARTER}steps:\n  implement: {effort: max}\n`;
  for (const [name, answered] of [['app', true], ['_shared', true], ['app', false]] as const) {
    await withWorld({ app: `${READS_SHARED}# low\n`, _shared: `${STARTER}# low\n`, web: `${STARTER}# low\n`, 'app/full': PIECE }, async (world) => {
      const page = await openCompare(world, '#workflow?ws=web');
      const ids = control(page, 'ids')!;
      ids.checked = true;
      ids.dispatch('change');
      const type = async (entry: string, text: string): Promise<void> => {
        await pickEntry(page, entry);
        await world.settle(page);
        await typeInto(page, text);
        page.tick(300);
        await world.settle(page);
      };
      await pickView(page, 'yaml');
      await world.settle(page);
      await type('web', kept);
      const sent = `${name === 'app' ? READS_SHARED : STARTER}# high\n`;
      await type(name, sent);
      await press(page, 'save');
      assert.deepEqual(world.waiting(page), [`save ${name}`]);

      await goTo(page, '#workflows?ws=app&id=full');
      await answerFile(page, await world.file('app', 'full'));
      assert.deepEqual([fileKeys(page), chosenStep(page)], [['idea', 'look', 'like_it', 'play'], ['idea']]);
      fileStep(page, 'like_it').click();
      fileStep(page, 'like_it').focus();
      const shown = (): unknown[] => [filePage(page).textContent, filePage(page).hidden, root(page).hidden, page.document.activeElement?.dataset.wfstep, page.location.hash, page.document.title, page.requests.length, filePage(page).querySelectorAll('.wp-id').filter((node) => !node.hidden).length];
      const before = shown();
      assert.deepEqual(before.slice(1), [false, true, 'like_it', '#workflows?ws=app&id=full', 'Full · Software Factory', before[6], 0]);
      if (answered) {
        await world.next(page);
        assert.equal(await world.text(name), sent);
      } else {
        world.take(page).fail();
        await page.flush();
      }
      assert.deepEqual([shown(), world.waiting(page)], [before, []]);

      // The draft of web is there, and the picker marks the other entries with unsaved changes.
      await goTo(page, '#workflow?ws=web&view=yaml');
      await world.settle(page);
      const unsaved = root(page).querySelectorAll('.dg-pick option').map((option) => option.textContent).filter((text) => text.endsWith('not saved'));
      assert.deepEqual([source(page).value, control(page, 'save')!.disabled, unsaved], [kept, false, answered ? [] : ['app · not saved']]);
      await pickView(page, 'steps');
      await world.settle(page);
      assert.deepEqual([control(page, 'ids')!.checked, root(page).querySelectorAll('.wp-railcard .wp-id').some((node) => !node.hidden)], [true, true]);
      stepButton(page, 'tests').click();
      await world.settle(page);
      assert.deepEqual([inspector(page).querySelector('.wf-origin')!.textContent, inspector(page).querySelector('.wf-stepid')!.textContent], ['Template step', 'Step ID tests']);
      stepButton(page, 'implement').click();
      await world.settle(page);
      assert.match(inspector(page).textContent, SOURCES);
      // The steps of the settings are chosen from the draft's own, and the page of the workflow leaves no mark.
      control(page, 'ids')!.checked = false;
      control(page, 'ids')!.dispatch('change');
      await goTo(page, '#workflows?ws=app&id=full');
      await answerFile(page, await world.file('app', 'full'));
      assert.equal(fileDetails(page).querySelector('.wf-stepid')!.textContent, 'Step ID idea');
      await goTo(page, '#workflow?ws=web');
      await world.settle(page);
      stepButton(page, 'tests').click();
      await world.settle(page);
      assert.deepEqual([control(page, 'ids')!.checked, inspector(page).querySelector('.wf-stepid')], [false, null]);
    });
  }
});

test('the settings of a workflow of own steps say what a judge does and where that is set, also of a step that they make a judge or a reader, and offer no control for it; a step beside the factory\'s own and one that reads the plan keep their words and both choices', async (t) => {
  await installTdd(t);
  const workflow = `schema_version: 1
id: quick-look
flow:
  id: readers
  kind: sequential
  children:
    - {id: reader, action: skill, skills: [tdd]}
    - id: verdict
      kind: sequential
      children:
        - {id: judge, action: skill, skills: [tdd], findings: fail}
`;
  const planned = 'insert_after:\n  - after: task_check\n    step: {id: plan_words, executor: claude, action: skill, skills: [tdd]}\n';
  const settings = `schema_version: 1\nextends: quick-look\n${planned}`;
  const web = `${STARTER}${planned}  - after: implement\n    step: {id: look, executor: claude, action: skill, skills: [tdd]}\n`;
  const FAILS = 'a comment asking for a change fails the step';
  const JUDGES = 'Claude reads the repository by the skill tdd. A comment asking for a change fails the step.';
  const READS = 'Claude reads the repository by the skill tdd. Its comments stay on the job\'s page.';
  const PLAN = ['plan_words', 'Claude reads the plan by the skill tdd. A blocker or a major that it finds holds the start.', 'fixed before the start · the factory\'s own', ['Fixed before the start*', 'Stays as comments']] as const;
  await withWorld({ 'app/quick-look': workflow, app: settings, web }, async (world) => {
    const says = async (workspace: string, rows: ReadonlyArray<readonly [id: string, does: string, finds: string, choices: readonly string[]]>): Promise<void> => {
      const page = await openCompare(world, `#workflow?ws=${workspace}`);
      for (const [id, does, finds, choices] of rows) {
        stepButton(page, id).click();
        await world.settle(page);
        // The rail and the details say the same.
        const row = root(page).querySelectorAll('li').find((node) => node.dataset.wfrow === id)!;
        assert.deepEqual([own(row, 'wp-does')[0]!.textContent, inspector(page).querySelector('.wf-purpose')!.textContent], [does, `Claude ${does}`], id);
        const found = inspector(page).querySelectorAll('dd').find((node) => node.dataset.at === `steps.${id}.findings`)!;
        assert.equal((found.querySelector('.wf-value') ?? found).textContent, finds, id);
        assert.deepEqual([offered(page, `steps.${id}.findings`), found.querySelectorAll('button').length], [choices, choices.length], id);
      }
    };
    await says('app', [
      ['reader', READS, 'stays as comments · the factory\'s own', []], ['judge', JUDGES, `${FAILS} · from the workflow's own file`, []], PLAN,
    ]);
    await says('web', [
      ['look', 'Claude reads the change by the skill tdd. What it asks to change goes to a fix before the reviews.', 'goes to a fix · the factory\'s own', ['Goes to a fix*', 'Stays as comments']], PLAN,
    ]);
    // The comparison has a row for the findings only where a workspace can choose them.
    const compared = await openCompare(world, '#workflow?ws=app&view=compare');
    const rows = table(compared)!.querySelectorAll('tbody tr').flatMap((row) => (row.dataset.at?.endsWith('.findings') === true ? [row.dataset.at] : []));
    assert.deepEqual(rows.sort(), ['steps.look.findings', 'steps.plan_words.findings']);
    // Its own page says the same without where the value is set. The default of a workspace has no such page.
    await world.put('app', STARTER);
    const page = await openFileOf(world, 'quick-look');
    fileStep(page, 'judge').click();
    const cells = fileDetails(page).querySelectorAll('.wf-dl dt, .wf-dl dd').map((cell) => cell.textContent);
    assert.deepEqual([fileDetails(page).querySelector('.wf-purpose')!.textContent, cells[cells.indexOf('What it finds') + 1]], [`Claude ${JUDGES}`, FAILS]);
    // The settings make a judge of the reader and a reader of the judge.
    await world.put('app', `${settings}steps:\n  reader: {findings: fail}\n  judge: {findings: comments}\n`);
    await says('app', [
      ['reader', JUDGES, `${FAILS} · set for this workspace`, []], ['judge', READS, 'stays as comments · set for this workspace', []], PLAN,
    ]);
  });
});

test('a job\'s step that Codex reads names Codex on the rail and in its details, with the settings of Codex and without a turn limit, in a workflow of its own and before the reviews', async (t) => {
  await installTdd(t);
  const workflow = `schema_version: 1
id: quick-look
flow:
  id: readers
  kind: sequential
  children:
    - {id: reader, executor: codex, action: skill, skills: [tdd]}
    - {id: judge, executor: codex, action: skill, skills: [tdd], findings: fail, model: gpt-5.6-terra, effort: low}
    - {id: beside, action: skill, skills: [tdd]}
`;
  const web = `${STARTER}insert_after:\n  - after: implement\n    step: {id: look, executor: codex, action: skill, skills: [tdd]}\n`;
  await withWorld({ 'app/quick-look': workflow, app: 'schema_version: 1\nextends: quick-look\n', web }, async (world) => {
    const shown = async (workspace: string, id: string) => {
      const page = await openCompare(world, `#workflow?ws=${workspace}`);
      stepButton(page, id).click();
      await world.settle(page);
      const row = root(page).querySelectorAll('li').find((node) => node.dataset.wfrow === id)!;
      const tags = [own(row, 'wp-title')[0]!, inspector(page)].map((node) => node.querySelectorAll('.wp-tag').map((tag) => `${tag.textContent}:${tag.className}`));
      return { page, tags, does: own(row, 'wp-does')[0]!.textContent, purpose: inspector(page).querySelector('.wf-purpose')!.textContent, settings: partOf(page, 'Settings')!.textContent };
    };
    const TAG = ['Codex:wp-tag wp-a-codex'];
    for (const [workspace, id, does] of [
      ['app', 'reader', 'Codex reads the repository by the skill tdd. Its comments stay on the job\'s page.'],
      ['app', 'judge', 'Codex reads the repository by the skill tdd. A comment asking for a change fails the step.'],
      ['web', 'look', 'Codex reads the change by the skill tdd. What it asks to change goes to a fix before the reviews.'],
    ] as const) {
      const { page, tags, does: said, purpose, settings } = await shown(workspace, id);
      assert.deepEqual([tags, said, purpose], [[TAG, TAG], does, `Codex ${does}`], id);
      assert.doesNotMatch(settings, /Turn limit|SF_REVIEW|Claude/, id);
      const { Model: model, Effort: effort } = settingRows(page);
      if (id === 'judge') {
        assert.deepEqual([model, effort].map((value) => value!.split(' · ')[0]), ['gpt-5.6-terra', 'low']);
      } else {
        assert.match(`${model} ${effort}`, /SF_CODEX_MODEL.*SF_CODEX_EFFORT/, id);
      }
      // Its own workflow is changed in its file. Beside the factory's steps the efforts are those of Codex.
      if (workspace === 'web') {
        assert.deepEqual(offered(page, `steps.${id}.effort`).map((choice) => choice.replace('*', '')), CODEX_EFFORTS);
      }
    }
    // A step that Claude reads beside them keeps its turn limit.
    const beside = await shown('app', 'beside');
    assert.deepEqual(beside.tags[0], ['Claude:wp-tag wp-a-claude']);
    assert.match(beside.settings, /Turn limit/);
  });
});

test('the page of an own file says of a reader before Implement what the settings say, with the file of its value, and nothing of the reviews that are off', async (t) => {
  await installTdd(t);
  const readers = 'insert_before:\n  - {before: implement, step: {id: early, executor: claude, action: skill, skills: [tdd]}}\n  - {before: implement, step: {id: judge, executor: codex, action: skill, skills: [tdd], findings: fail}}\n';
  await withWorld({ app: STARTER, 'app/careful': `${STARTER}${readers}` }, async (world) => {
    const page = await openFileOf(world, 'careful');
    const rows = rowsOfSteps(page);
    for (const [id, does, finds] of [
      ['early', 'Claude reads the Task and the code by the skill tdd. Its summary and comments go to the Implementer with the first prompt.', 'goes to the first prompt · the factory\'s own'],
      ['judge', 'Codex reads the Task and the code by the skill tdd. A comment asking for a change stops the job before the first change.', 'a comment asking for a change stops the job · set in this file'],
    ] as const) {
      fileStep(page, id).click();
      const row = filePage(page).querySelectorAll('li.wp-stage').find((node) => node.dataset.wfrow === id)!;
      assert.deepEqual([own(row, 'wp-title')[0]!.querySelector('.wp-when')!.textContent, own(row, 'wp-does')[0]!.textContent], ['before the Implementer begins', does], id);
      assert.deepEqual([fileDetails(page).querySelector('.wf-purpose')!.textContent, fileDetails(page).querySelector('.wf-when')!.textContent, rows[id]!['What it finds']], [`${does.split(' ')[0]} ${does}`, 'Runs before the Implementer begins.', finds], id);
      assert.doesNotMatch(fileDetails(page).textContent, /It does not run/, id);
    }
  }, { edits: false, env: { SF_REVIEW: 'off' } });
});

test('"Add a step" on either side of Implement joins the steps that stand there, one that is off too: the focus is on "What it finds", the next place is behind the step added, and Save writes each entry behind its own', async (t) => {
  await installTdd(t);
  const readers = 'insert_before:\n  - {before: implement, step: {id: early, executor: claude, action: skill, skills: [tdd]}}\n  - {before: implement, step: {id: off, executor: claude, action: skill, skills: [tdd], optional: true, enabled: false}}\n';
  const entry = (side: string, id: string): string => `  - ${side}: implement\n    step:\n      id: ${id}\n      executor: claude\n      action: skill\n      skills: [tdd]\n      optional: true\n`;
  await withWorld({ app: `${STARTER}${readers}` }, async (world) => {
    const page = await openCompare(world, '#workflow?ws=app');
    const order = (): string[] => railOrder(page).slice(0, railOrder(page).lastIndexOf('+') + 1);
    assert.deepEqual([adders(page), order()], [[BEFORE, AFTER], ['early', 'off', '+', 'implement', '+']]);
    const added = async (add: string): Promise<unknown[]> => {
      await openNew(page, [skillRow('tdd')], add);
      await clicked(world, page, 'step:skill:tdd');
      return [detailsTitle(page), focusOn(page), order()];
    };
    assert.deepEqual(await added(ADD_AFTER), ['Tdd', 'fm:steps.tdd.findings=fix', ['early', 'off', '+', 'implement', 'tdd', '+']]);
    assert.deepEqual(await added(ADD_AFTER), ['Tdd 2', 'fm:steps.tdd-2.findings=fix', ['early', 'off', '+', 'implement', 'tdd', 'tdd-2', '+']]);
    assert.deepEqual(await added(ADD_BEFORE), ['Tdd 3', 'fm:steps.tdd-3.findings=comments', ['early', 'off', 'tdd-3', '+', 'implement', 'tdd', 'tdd-2', '+']]);
    // Changed and given back, and taken out and brought back, as the ones after Implement.
    await clicked(world, page, 'fm:steps.tdd-3.findings=fail');
    assert.equal(valueAt(page, 'steps.tdd-3.findings'), 'a comment asking for a change stops the job · set for this workspace');
    await clicked(world, page, 'fm:steps.tdd-3.findings:back');
    assert.equal(valueAt(page, 'steps.tdd-3.findings'), 'goes to the first prompt · the factory\'s own');
    await clicked(world, page, 'step:remove:tdd-3');
    assert.deepEqual(order(), ['early', 'off', '+', 'implement', 'tdd', 'tdd-2', '+']);
    await clicked(world, page, 'step:back');
    assert.deepEqual(order(), ['early', 'off', 'tdd-3', '+', 'implement', 'tdd', 'tdd-2', '+']);
    await clicked(world, page, 'save');
    assert.equal(await world.text('app'), `${STARTER}${readers}${entry('before', 'tdd-3')}insert_after:\n${entry('after', 'tdd')}${entry('after', 'tdd-2')}`);
    // Read again, each place is where it was.
    assert.deepEqual(railOrder(await openCompare(world, '#workflow?ws=app')).slice(0, 8), ['early', 'off', 'tdd-3', '+', 'implement', 'tdd', 'tdd-2', '+']);
  });
});

test('a reader before Implement in the YAML and in the comparison: its details lead to its lines and its lines to it, a fault marks the line of its entry, and a choice in a cell changes the text of that column alone', async (t) => {
  await installTdd(t);
  const reader = (more = ''): string => `insert_before:\n  - before: implement\n    step:\n      id: early\n      executor: claude\n      action: skill\n      skills: [tdd]\n${more}`;
  const FINDS = 'steps.early.findings';
  await withWorld({ app: `${STARTER}${reader('      findings: fail\n')}`, web: `${STARTER}${reader()}` }, async (world) => {
    const page = await openCompare(world, '#workflow?ws=app');
    stepButton(page, 'early').click();
    await page.flush();
    assert.equal(addedIn(page).textContent, 'Classic in app');
    await pickView(page, 'yaml');
    await world.settle(page);
    assert.deepEqual([panel(page), layerMarks(page)], ['Early', ['cursor 4']]);
    // The cursor at another step's line and back at each field of the reader.
    for (const [line, name] of [[4, 'Early'], [6, 'Early'], [10, 'Early']] as const) {
      cursorTo(page, line);
      assert.deepEqual([panel(page), layerMarks(page)], [name, [`cursor ${line}`]]);
    }
    await typeInto(page, `${STARTER}${reader('      findings: fix\n')}`);
    page.tick(300);
    await world.settle(page);
    assert.equal(layerMarks(page)[0], 'error 10: There is no change to fix before implement. Write findings: comments or findings: fail.');

    const compared = await openCompare(world);
    assert.deepEqual(valuesAt(compared, FINDS), ['no such step', 'a comment asking for a change stops the job only here', 'goes to the first prompt']);
    await clicked(world, compared, `cell:web:${FINDS}`);
    assert.deepEqual([detailsTitle(compared), offered(compared, FINDS)], ['web: Early', ['Goes to the first prompt*', 'A comment asking for a change stops the job']]);
    await clicked(world, compared, `fm:${FINDS}=fail`);
    assert.deepEqual([columnsOf(compared), valuesAt(compared, FINDS)[2]], [['Value', 'Shared settings', 'app', 'web · not saved'], 'a comment asking for a change stops the job only here, not saved']);
    await clicked(world, compared, 'save');
    assert.deepEqual([await world.text('web'), await world.text('app')], [`${STARTER}${reader('      findings: fail\n')}`, `${STARTER}${reader('      findings: fail\n')}`]);
  });
});

// ---------- The editor of an own workflow (workflow-file-editor.js) ----------

const EDIT = `${FILE}&mode=edit`;
const OWN_LABEL = 'workflows/app/broken.yaml';
const NEXT = 'b'.repeat(64);
const BOM = String.fromCharCode(0xfeff);
const EFFECT = 'Running jobs keep the workflow they started with. Plan checks for Tasks that use this workflow become stale when the saved text changes.';
const KEPT = 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.';
const ownFile = (extra: Record<string, unknown> = {}, selection: unknown = appSelection()) => fileAnswer(selection, { saved_sha256: DIGEST, edit_problem: null, ...extra });
const editButtons = (page: Page): FakeElement[] => filePage(page).querySelectorAll('button').filter((node) => node.dataset.wfe !== undefined && !node.hidden);
const editButton = (page: Page, name: string): FakeElement | undefined => editButtons(page).find((node) => node.dataset.wfe === name);
// The buttons that show, those that are off in brackets.
const editRow = (page: Page): string[] => editButtons(page).map((node) => (node.disabled ? `(${node.textContent})` : node.textContent));
const editArea = (page: Page): FakeElement & { readOnly?: boolean } => filePage(page).querySelector('textarea')!;
const editWords = (page: Page): string[] => filePage(page).querySelectorAll('.fm-status').filter((node) => !node.hidden).map((node) => node.textContent);
const editMarks = (page: Page): string[] => filePage(page).querySelectorAll('.wy-layer li').flatMap((line) => (line.classList.contains('err') ? [`${line.dataset.line}: ${line.querySelector('.wy-message')!.textContent}`] : []));
const ownPosts = (page: Page, path = 'workflow-file', workspace = 'app'): FetchRequest[] => page.requests.filter((request) => request.method === 'POST' && request.path === `api/workspaces/${workspace}/${path}`);
const ownChecks = (page: Page): FetchRequest[] => ownPosts(page, 'workflow-file/validate');
const editLink = (page: Page): FakeElement | undefined => filePage(page).querySelectorAll('a').find((node) => node.textContent === 'Edit');
const ownFault = (extra: Record<string, unknown> = {}) => ({ ok: true, result: { valid: false, diagnostic: { code: 'workflow_file_invalid', file: OWN_LABEL, line: 4, column: 3, message: 'Expected a list.', ...extra } } });
async function editPress(page: Page, name: string): Promise<void> {
  editButton(page, name)!.click();
  await page.flush();
}
async function editType(page: Page, text: string): Promise<void> {
  const area = editArea(page);
  area.value = text;
  area.dispatch('input');
  await page.flush();
}
async function answerPost(page: Page, body: unknown, status = 200, request = ownPosts(page).at(-1)!): Promise<void> {
  request.respond(status, body);
  await page.flush();
}
const savedAs = (sha256: unknown) => ({ ok: true, result: { sha256, projection: appSelection() } });
const refusedAs = (code: string, message: string) => ({ ok: false, error: { code, message } });
// The editor at its address, with its read answered.
async function openEdit(extra: Record<string, unknown> = {}): Promise<Page> {
  const page = await openPage(EDIT);
  await answerFile(page, ownFile(extra));
  return page;
}
// A plain click on a link that the page answers itself.
async function clickLink(page: Page, link: FakeElement): Promise<void> {
  assert.equal(link.dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }).defaultPrevented, true);
  await page.flush();
}

test('workflow editor: "Edit" stands on the page of an own workflow whose file is read, also on a broken one that opens at YAML and on one that cannot be saved from here; not for a template or a file that is not read; a click with a key is the browser\'s', async () => {
  for (const [answered, address] of [
    [ownFile(), FILE], [ownFile({}, fileInvalid()), `${FILE}&view=yaml`], [ownFile({ edit_problem: 'By hand.' }), FILE],
    [fileAnswer(), null], [fileAnswer(fileInvalid({ line: null, column: null }), { saved_text: null, saved_sha256: null, edit_problem: null }), null],
  ] as const) {
    const page = await openFile(FILE, answered);
    assert.equal(editLink(page)?.getAttribute('href'), address === null ? undefined : EDIT);
    if (address !== null) {
      assert.deepEqual([page.location.hash, editLink(page)!.parentElement!.textContent], [address, 'StepsYAMLEdit']);
      for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
        assert.equal(editLink(page)!.dispatch('click', { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init }).defaultPrevented, false);
      }
      assert.equal(page.location.hash, address);
    }
  }
});

test('workflow editor: it opens from the page with its own title, crumbs, tab and line in the narrow bar, the description from the start of the text, the saved text with its numbers and the words beside Save; the crumb has the focus until the text comes; Back, Escape, and the browser\'s Back lead to the page with the focus on Edit', async () => {
  const { page, entries, go } = await openWithHistory(FILE);
  await answerFile(page, ownFile());
  await clickLink(page, editLink(page)!);
  assert.deepEqual([entries(), focusAt(page), fileBody(page), fileReads(page).length], [[FILE, `> ${EDIT}`], 'list', 'Reading the workflow file…', 2]);
  assert.deepEqual([filePage(page).querySelector('.title')!.textContent, filePage(page).querySelector('.crumbs')!.textContent, filePage(page).getAttribute('aria-label'), page.$('page-none').textContent, page.document.title],
    ['Edit Broken', 'Workflows›Edit Broken', 'Edit Broken', 'Workflows › Edit Broken', 'Edit Broken · Software Factory']);
  assert.deepEqual(page.$('settings-menu').querySelectorAll('[aria-current]').map((node) => node.dataset.page), ['workflows']);
  assert.deepEqual([editRow(page), filePage(page).querySelector('textarea')], [['Back'], null], 'no Check and no Save before the text');
  await answerFile(page, ownFile());
  assert.deepEqual(filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), ['app', 'Reads it.']);
  assert.ok(page.document.activeElement === editArea(page), 'the text takes the focus from the crumb');
  assert.deepEqual([editArea(page).value, editArea(page).getAttribute('aria-label'), filePage(page).querySelector('.wy-file h3')!.textContent], [SAVED, OWN_LABEL, OWN_LABEL]);
  assert.deepEqual([filePage(page).querySelectorAll('.wy-layer .ln').map((node) => node.textContent), filePage(page).querySelectorAll('.wy-layer code').map((node) => node.textContent).join('\n')], [['1', '2', '3', '4', '5'], SAVED]);
  assert.deepEqual([editRow(page), editWords(page), filePage(page).querySelector('.fm-bar .acts p')!.textContent], [['Check', '(Save)', 'Back'], [], EFFECT]);

  // Each way back reads the page again and gives Edit the focus.
  const backOnEdit = async (shown: string[]): Promise<void> => {
    assert.deepEqual([entries(), focusAt(page), fileBody(page)], [shown, 'list', 'Reading the workflow…']);
    await answerFile(page, ownFile());
    assert.ok(page.document.activeElement === editLink(page), 'Edit has the focus');
  };
  await editPress(page, 'back');
  await backOnEdit([FILE, EDIT, `> ${FILE}`]);
  await go(-1);
  await answerFile(page, ownFile());
  assert.ok(page.document.activeElement === editArea(page));
  // Escape leaves the text too, at once.
  page.key('Escape');
  await page.flush();
  await backOnEdit([FILE, EDIT, `> ${FILE}`]);
  await go(-1);
  await answerFile(page, ownFile());
  await go(-1);
  await backOnEdit([`> ${FILE}`, EDIT, FILE]);
  await go(1);
  assert.deepEqual([page.location.hash, filePage(page).querySelector('.title')!.textContent], [EDIT, 'Edit Broken']);
  await answerFile(page, ownFile());
  // The crumb leads to the list.
  fileControl(page, 'list').click();
  await page.flush();
  assert.deepEqual([page.location.hash, page.document.activeElement?.textContent], ['#workflows', 'Workflows']);
  // On a page that comes after it the focus stays where that page puts it.
  await goTo(page, FILE);
  await answerFile(page, ownFile());
  assert.equal(focusAt(page), 'list');
});

test('workflow editor: opened at its address, Back and Escape lead to Workflows; a focus that was moved meanwhile stays; Escape first closes a short message', async () => {
  for (const leave of ['back', 'Escape']) {
    const { page, entries } = await openWithHistory(EDIT);
    editButton(page, 'back')!.focus();
    await answerFile(page, ownFile());
    assert.equal(page.document.activeElement?.dataset.wfe, 'back', 'the text takes no focus from Back');
    if (leave === 'back') {
      await editPress(page, 'back');
    } else {
      page.$('toast').hidden = false;
      page.key('Escape');
      await page.flush();
      assert.deepEqual([page.$('toast').hidden, page.location.hash], [true, EDIT]);
      page.key('Escape');
      await page.flush();
    }
    assert.deepEqual([entries(), list(page).hidden, listReads(page).length, page.document.activeElement?.textContent], [[EDIT, '> #workflows'], false, 1, 'Workflows'], leave);
  }
});

test('workflow editor: the link of an own default opens the editor from Workflow settings, also at the settings\' own address, and Back gives the link the focus; its reply is the default\'s with the file', async () => {
  const own = { ...appSelection(), own_file: OWN_LABEL };
  const link = (page: Page): FakeElement => root(page).querySelectorAll('a').find((node) => node.textContent === 'Edit this workflow' && !node.hidden)!;
  for (const canEdit of [true, false]) {
    const { page, entries } = await openWithHistory('#workflow?view=yaml');
    const settle = async (): Promise<void> => {
      reads(page).at(-1)!.respond(200, { ...editable(own), can_edit_overlay: canEdit });
      await page.flush();
      if (canEdit) {
        overlayReads(page).at(-1)!.respond(200, fileOf(STARTER, own));
        await page.flush();
      }
    };
    await settle();
    await clickLink(page, link(page));
    // The entry that is left names the workspace that the server chose.
    assert.deepEqual([entries(), fileReads(page).map(({ path }) => path)], [['#workflow?ws=app&view=yaml', `> ${EDIT}`], ['api/workflow?workspace=app&id=broken']]);
    await answerFile(page, { default: true, file: OWN_LABEL, description: 'Reads it.', saved_text: SAVED, saved_sha256: DIGEST, edit_problem: null });
    assert.deepEqual([editArea(page).value, filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), editRow(page)], [SAVED, ['app', 'Reads it.'], ['Check', '(Save)', 'Back']]);
    page.key('Escape');
    await page.flush();
    await settle();
    assert.deepEqual([entries(), root(page).hidden, page.document.activeElement === link(page)], [['#workflow?ws=app&view=yaml', EDIT, '> #workflow?ws=app&view=yaml'], false, true], String(canEdit));
  }
});

test('workflow editor: Check sends the ID and the text and writes nothing; both buttons are off until it answers; it says a pass, a fault with its place, a failure; the line is marked and offered only for a fault in this file, and typing takes the words away', async () => {
  const page = await openEdit();
  await editPress(page, 'check');
  assert.deepEqual([ownChecks(page).map(({ body }) => JSON.parse(body!)), ownPosts(page).length], [[{ id: 'broken', content: SAVED }], 0]);
  assert.deepEqual([editWords(page), editRow(page)], [['Checking the draft…'], ['(Check)', '(Save)', 'Back']]);
  const answer = (body: unknown, status = 200): Promise<void> => answerPost(page, body, status, ownChecks(page).at(-1)!);
  await answer({ ok: true, result: { valid: true, projection: appSelection() } });
  assert.deepEqual([editWords(page), editRow(page)], [['The draft passes its checks.'], ['Check', '(Save)', 'Back']]);

  await editPress(page, 'check');
  await answer(ownFault());
  assert.deepEqual([editWords(page), editMarks(page), editRow(page), editArea(page).getAttribute('aria-invalid')], [[`${OWN_LABEL}:4:3: Expected a list.`], ['4: Expected a list.'], ['Check', '(Save)', 'Go to line 4', 'Back'], 'true']);
  await editPress(page, 'line');
  const at = SAVED.indexOf('id: broken') + 2;
  assert.deepEqual([page.document.activeElement === editArea(page), editArea(page).selectionStart, editArea(page).selectionEnd], [true, at, at]);
  await editType(page, `${SAVED}# more\n`);
  assert.deepEqual([editWords(page), editMarks(page), editRow(page), editArea(page).getAttribute('aria-invalid')], [[], [], ['Check', 'Save', 'Back'], 'false']);

  for (const [fault, words] of [
    [{ file: 'workflows/app.yaml', line: 2, column: null }, 'workflows/app.yaml:2: Expected a list.'], [{ line: null, column: null }, `${OWN_LABEL}: Expected a list.`],
  ] as const) {
    await editPress(page, 'check');
    await answer(ownFault(fault));
    assert.deepEqual([editWords(page), editMarks(page), editRow(page)], [[words], [], ['Check', 'Save', 'Back']]);
  }
  for (const [reply, reason] of [
    [() => answer(refusedAs('workflow_file_unsafe', 'The file is a link.'), 409), 'The file is a link.'], [() => answer({ ok: true, result: { valid: false } }), 'the answer is not a check'],
    [async () => {
      ownChecks(page).at(-1)!.fail('no network');
      await page.flush();
    }, 'no network'],
  ] as const) {
    await editPress(page, 'check');
    await reply();
    assert.deepEqual([editWords(page), editMarks(page), editRow(page)], [[`The draft could not be checked (${reason}).`], [], ['Check', 'Save', 'Back']]);
  }
  assert.equal(ownPosts(page).length, 0);
});

test('workflow editor: a Check\'s answer for older text, and one that comes after the page was left, says nothing; until it comes no other request starts, and the text keeps its node, its cursor and what was typed', async () => {
  const page = await openEdit();
  await editPress(page, 'check');
  const area = editArea(page);
  area.selectionStart = 3;
  area.selectionEnd = 3;
  await editType(page, `${SAVED}# newer\n`);
  assert.deepEqual([editRow(page), editWords(page)], [['(Check)', '(Save)', 'Back'], ['Checking the draft…']]);
  editButton(page, 'save')!.click();
  editButton(page, 'check')!.click();
  await page.flush();
  assert.deepEqual([ownChecks(page).length, ownPosts(page).length], [1, 0]);
  await answerPost(page, ownFault(), 200, ownChecks(page)[0]!);
  assert.deepEqual([editRow(page), editWords(page), editMarks(page), editArea(page) === area, area.value], [['Check', 'Save', 'Back'], [], [], true, `${SAVED}# newer\n`]);

  await editPress(page, 'check');
  await goTo(page, '#stats');
  await goTo(page, EDIT);
  assert.deepEqual([editRow(page), editWords(page)], [['Check', 'Save', 'Back'], []]);
  await editPress(page, 'check');
  await answerPost(page, ownFault(), 200, ownChecks(page)[1]!);
  assert.deepEqual([editWords(page), editMarks(page)], [['Checking the draft…'], []], 'the answer of the page that was left');
  await answerPost(page, { ok: true, result: { valid: true, projection: appSelection() } }, 200, ownChecks(page)[2]!);
  assert.deepEqual(editWords(page), ['The draft passes its checks.']);
});

test('workflow editor: Save sends the text over the digest of the read, and the next one over the digest of the answer; it is off for the saved text; the text is locked until the answer; a refusal has the server\'s words, marks no line and leaves the next try to the user', async () => {
  const page = await openEdit();
  const [one, two] = [`${SAVED}# one\n`, `${SAVED}# two\n`];
  await editType(page, one);
  assert.deepEqual(editRow(page), ['Check', 'Save', 'Back']);
  await editType(page, SAVED);
  assert.deepEqual(editRow(page), ['Check', '(Save)', 'Back'], 'an edit that was taken back');
  await editType(page, one);
  // No Check has to come first.
  await editPress(page, 'save');
  assert.deepEqual([ownPosts(page).map(({ body }) => JSON.parse(body!)), ownChecks(page).length], [[{ id: 'broken', content: one, sha256: DIGEST }], 0]);
  assert.deepEqual([editWords(page), editRow(page), editArea(page).readOnly], [['Saving…'], ['(Check)', '(Saving…)', 'Back'], true]);
  await editType(page, two);
  assert.equal(editArea(page).value, one, 'nothing is typed under a Save');
  await answerPost(page, savedAs(NEXT));
  assert.deepEqual([editWords(page), editRow(page), editArea(page).readOnly, page.location.hash], [[`Saved ${OWN_LABEL}.`], ['Check', '(Save)', 'Back'], false, EDIT]);

  await editType(page, two);
  await editPress(page, 'save');
  assert.deepEqual(JSON.parse(ownPosts(page)[1]!.body!), { id: 'broken', content: two, sha256: NEXT });
  await answerPost(page, refusedAs('workflow_file_invalid', `${OWN_LABEL}:4:3: Expected a list.`), 400);
  assert.deepEqual([editWords(page), editMarks(page), editRow(page), editArea(page).value], [[`Not saved. ${OWN_LABEL}:4:3: Expected a list.`], [], ['Check', 'Save', 'Back'], two]);
  await editPress(page, 'check');
  await answerPost(page, ownFault(), 200, ownChecks(page)[0]!);
  assert.deepEqual(editMarks(page), ['4: Expected a list.'], 'Check marks it');
  await editPress(page, 'save');
  assert.deepEqual([JSON.parse(ownPosts(page)[2]!.body!).sha256, editMarks(page)], [NEXT, []]);
  await answerPost(page, refusedAs('workflow_file_invalid', 'workflows/app.yaml:2:1: Unknown key.'), 400);
  assert.deepEqual([editWords(page), editMarks(page), ownPosts(page).length], [['Not saved. workflows/app.yaml:2:1: Unknown key.'], [], 3]);
});

test('workflow editor: a conflict and a Save without a usable answer keep the draft and hold Save, also while the user types and beside a later Check; the second click on Reload discards it, and the next Save has the digest that was read then; no Save after a failed read until Retry', async () => {
  const lost = (arrived: string, reason: string): string => `The answer ${arrived} (${reason}): the file may or may not be saved. Reload to read it before saving again.`;
  const none = lost('cannot be used', 'no digest in the answer');
  for (const [reply, words] of [
    [(page: Page) => answerPost(page, refusedAs('workflow_file_conflict', 'Load it again.'), 409), KEPT],
    [async (page: Page) => {
      ownPosts(page).at(-1)!.fail('no network');
      await page.flush();
    }, lost('did not arrive', 'no network')],
    [(page: Page) => answerPost(page, { ok: true, result: { projection: appSelection() } }), none], [(page: Page) => answerPost(page, savedAs(`${'b'.repeat(63)}B`)), none], [(page: Page) => answerPost(page, { ok: true, result: null }), none],
  ] as const) {
    const page = await openEdit();
    const draft = `${SAVED}# mine\n`;
    await editType(page, draft);
    await editPress(page, 'save');
    await reply(page);
    assert.deepEqual([editWords(page), editRow(page), editArea(page).value, editArea(page).readOnly], [[words], ['Check', '(Save)', 'Reload', 'Back'], draft, false]);
    await editType(page, `${draft}# more\n`);
    await editPress(page, 'check');
    await answerPost(page, ownFault(), 200, ownChecks(page)[0]!);
    assert.deepEqual([editWords(page), editMarks(page), editRow(page)], [[words, `${OWN_LABEL}:4:3: Expected a list.`], ['4: Expected a list.'], ['Check', '(Save)', 'Go to line 4', 'Reload', 'Back']]);

    // The first click only arms it, for a moment.
    await editPress(page, 'reload');
    assert.deepEqual([editButton(page, 'reload')!.textContent, fileReads(page).length], ['Click again to discard', 1]);
    page.tick(4000);
    assert.equal(editButton(page, 'reload')!.textContent, 'Reload');
    await editPress(page, 'reload');
    await editPress(page, 'reload');
    assert.deepEqual([fileBody(page), fileReads(page).length, editRow(page)], ['Reading the workflow file…', 2, ['Back']]);
    fileReads(page)[1]!.fail();
    await page.flush();
    assert.deepEqual([filePage(page).querySelector('.card2 p')!.textContent, editRow(page), filePage(page).querySelector('textarea')], ['The workflow file could not be read.', ['Back'], null]);
    filePage(page).querySelectorAll('button').find((node) => node.textContent === 'Retry')!.click();
    await page.flush();
    await answerFile(page, ownFile({ saved_text: 'id: theirs\n', saved_sha256: NEXT }));
    assert.deepEqual([editArea(page).value, editWords(page), editRow(page), page.document.activeElement === editArea(page)], ['id: theirs\n', [], ['Check', '(Save)', 'Back'], true]);
    await editType(page, 'id: ours\n');
    await editPress(page, 'save');
    assert.deepEqual([JSON.parse(ownPosts(page).at(-1)!.body!), ownPosts(page).length], [{ id: 'broken', content: 'id: ours\n', sha256: NEXT }, 2]);
  }
});

test('workflow editor: a draft with changes comes back as it was left, over its first digest and without a read; one without is read again; each workflow keeps its own, and the browser asks before the page is closed', async () => {
  const page = await openEdit();
  assert.equal(asksToLeave(page), false);
  const draft = `${SAVED}# mine\n`;
  await editType(page, draft);
  assert.equal(asksToLeave(page), true);
  await goTo(page, FILE);
  await answerFile(page, ownFile({ saved_text: 'id: theirs\n', saved_sha256: NEXT, description: 'Theirs.' }));
  assert.equal(asksToLeave(page), true, 'also on another page');
  // Another workspace's file of the same ID has a draft of its own.
  await goTo(page, '#workflows?ws=web&id=broken&mode=edit');
  await answerFile(page, { ...ownFile(), selection: webSelection(), file: 'workflows/web/broken.yaml' });
  assert.equal(editArea(page).value, SAVED);
  const count = fileReads(page).length;
  await goTo(page, EDIT);
  assert.deepEqual([fileReads(page).length, editArea(page).value, filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), page.document.activeElement === editArea(page)], [count, draft, ['app', 'Reads it.'], true]);
  await editPress(page, 'save');
  assert.equal(JSON.parse(ownPosts(page).at(-1)!.body!).sha256, DIGEST, 'so a change made meanwhile is a conflict');
  await answerPost(page, refusedAs('workflow_file_conflict', 'Load it again.'), 409);
  // Taken back to the saved text, the conflict still holds the draft.
  await editType(page, SAVED);
  await goTo(page, '#stats');
  assert.equal(asksToLeave(page), true);
  await goTo(page, EDIT);
  assert.deepEqual([editWords(page), editRow(page), fileReads(page).length], [[KEPT], ['Check', '(Save)', 'Reload', 'Back'], count]);
  // The one without a change is read again.
  await goTo(page, '#workflows?ws=web&id=broken&mode=edit');
  assert.deepEqual([fileReads(page).length, fileBody(page)], [count + 1, 'Reading the workflow file…']);
});

test('workflow editor: a Save belongs to its draft also when the page was left: back before the answer the text is locked, after it there is the saved file, the refusal or the unknown result', async () => {
  const draft = `${SAVED}# mine\n`;
  const begin = async (): Promise<Page> => {
    const page = await openEdit();
    await editType(page, draft);
    await editPress(page, 'save');
    await goTo(page, '#stats');
    return page;
  };
  // Back before the answer.
  const early = await begin();
  await goTo(early, EDIT);
  assert.deepEqual([editWords(early), editRow(early), editArea(early).readOnly, editArea(early).value], [['Saving…'], ['(Check)', '(Saving…)', 'Back'], true, draft]);
  await answerPost(early, savedAs(NEXT));
  assert.deepEqual([editWords(early), editArea(early).readOnly, fileReads(early).length], [[`Saved ${OWN_LABEL}.`], false, 1]);
  await editType(early, SAVED);
  await editPress(early, 'save');
  assert.equal(JSON.parse(ownPosts(early).at(-1)!.body!).sha256, NEXT);

  const saved = await begin();
  assert.equal(asksToLeave(saved), true);
  await answerPost(saved, savedAs(NEXT));
  assert.equal(asksToLeave(saved), false);
  await goTo(saved, EDIT);
  assert.equal(fileReads(saved).length, 2, 'the saved file is read');
  await answerFile(saved, ownFile({ saved_text: draft, saved_sha256: NEXT }));
  assert.deepEqual([editArea(saved).value, editRow(saved)], [draft, ['Check', '(Save)', 'Back']]);

  const unknown = await begin();
  await answerPost(unknown, { ok: true, result: {} });
  await goTo(unknown, EDIT);
  assert.deepEqual([editWords(unknown).length, editWords(unknown)[0]!.includes('(no digest in the answer)'), editRow(unknown), editArea(unknown).value, fileReads(unknown).length], [1, true, ['Check', '(Save)', 'Reload', 'Back'], draft, 1]);

  const refusedPage = await begin();
  await answerPost(refusedPage, refusedAs('workflow_file_invalid', 'Unknown key.'), 400);
  await goTo(refusedPage, EDIT);
  assert.deepEqual([editWords(refusedPage), editRow(refusedPage)], [['Not saved. Unknown key.'], ['Check', 'Save', 'Back']]);
});

test('workflow editor: a byte order mark and the line endings stay as they were read; the mark is no text of the field, and a fault on its line is found', async () => {
  const text = `${BOM}id: broken\r\nflow:\r\n  - one\r\n`;
  const page = await openEdit({ saved_text: text });
  assert.deepEqual([editArea(page).value, editRow(page)], ['id: broken\nflow:\n  - one\n', ['Check', '(Save)', 'Back']]);
  await editPress(page, 'check');
  assert.equal(JSON.parse(ownChecks(page)[0]!.body!).content, text);
  await answerPost(page, ownFault({ line: 1, column: 6 }), 200, ownChecks(page)[0]!);
  await editPress(page, 'line');
  assert.equal(editArea(page).selectionStart, 4);
  // Everything cut and brought back is the saved text; something else typed instead has its line endings.
  await editType(page, '');
  assert.deepEqual(editRow(page), ['Check', 'Save', 'Back']);
  await editType(page, 'id: broken\nflow:\n  - one\n');
  assert.deepEqual(editRow(page), ['Check', '(Save)', 'Back']);
  await editType(page, '');
  await editType(page, 'id: other\nflow: []\n');
  await editPress(page, 'check');
  assert.equal(JSON.parse(ownChecks(page)[1]!.body!).content, `${BOM}id: other\r\nflow: []\r\n`);
  await answerPost(page, ownFault(), 200, ownChecks(page)[1]!);
  await editType(page, '# first\nid: broken\nflow:\n  - one\n  - two\n');
  await editPress(page, 'save');
  assert.equal(JSON.parse(ownPosts(page)[0]!.body!).content, `${BOM}# first\r\nid: broken\r\nflow:\r\n  - one\r\n  - two\r\n`);
});

test('workflow editor: a file that cannot be saved from here says why and has no Check and no Save; a read that fails, or one without a text or a usable digest, offers Retry; an answer for a page that was left changes nothing', async () => {
  const page = await openPage(EDIT);
  await answerFile(page, ownFile({ edit_problem: 'It must be UTF-8 text.' }));
  assert.deepEqual([filePage(page).querySelectorAll('.card2 p').map((node) => node.textContent), editRow(page), filePage(page).querySelector('textarea')], [['This workflow cannot be edited here.', 'It must be UTF-8 text.'], ['Back'], null]);
  for (const [status, answered] of [
    [404, ''], [500, { ok: false, error: { code: 'internal_error', message: 'x' } }], [200, ownFile({ saved_text: null, saved_sha256: null })], [200, ownFile({ saved_sha256: 'A'.repeat(64) })], [200, ownFile({ id: 'other' })],
    [200, { default: true, file: OWN_LABEL, description: '', saved_text: null, saved_sha256: null, edit_problem: null }],
  ] as const) {
    const failed = await openPage(EDIT);
    fileReads(failed)[0]!.respond(status, answered);
    await failed.flush();
    assert.deepEqual([filePage(failed).querySelector('.card2 p')!.textContent, editRow(failed), failed.location.hash], ['The workflow file could not be read.', ['Back'], EDIT]);
  }
  const left = await openPage(EDIT);
  const [late] = fileReads(left);
  await goTo(left, FILE);
  await answerFile(left, ownFile());
  await answerFile(left, ownFile({ saved_text: 'id: late\n' }), late!);
  assert.deepEqual([left.location.hash, fileView(left), filePage(left).querySelector('textarea')], [FILE, 'steps', null]);
});

test('workflow editor: the edit address of a workflow of the factory is replaced by that of its page, and of the default by Workflow settings, in the same entry', async () => {
  for (const [answered, hash] of [[fileAnswer(), FILE], [{ default: true }, '#workflow?ws=app']] as const) {
    const { page, entries } = await openWithHistory('#stats');
    await goTo(page, EDIT);
    await answerFile(page, answered);
    assert.deepEqual([page.location.hash, entries().at(-1)!.replace('> ', ''), filePage(page).hidden, root(page).hidden], [hash, hash, hash !== FILE, hash === FILE]);
    assert.equal(filePage(page).querySelector('textarea'), null);
  }
});

// One own workflow of the settings folder of a test, and the page's requests about it answered by the
// factory's own functions over the files as they are then.
async function withOwn(name: string, files: Record<string, string | Buffer>, work: (world: { configRoot: string; put(file: string, text: string): Promise<void>; bytes(file: string): Promise<Buffer>; settle(page: Page): Promise<void> }) => Promise<void>): Promise<void> {
  const env = await newEnv(`own-${name}`);
  const checkout = await newRepo(env, `own-${name}-repo`, false);
  const service = { configRoot: env.config, config: loadConfig({ HOME: env.home, SF_STATE_DIR: env.state }) };
  const pathOf = (file: string): string => join(env.config, 'workflows', `${file}.yaml`);
  await saveRegistry({ workspaces: { app: { read_checkout: checkout } } }, env.config);
  await mkdir(join(env.config, 'workflows', 'app'), { recursive: true });
  await Promise.all(Object.entries(files).map(([file, text]) => writeFile(pathOf(file), text)));
  const answered = new WeakSet<FetchRequest>();
  const answerOf = async ({ method, path, body }: FetchRequest): Promise<unknown> => {
    const { pathname, searchParams } = new URL(path, 'http://page/');
    const sent = JSON.parse(body ?? '{}') as { id: string; content: string; sha256: string | null; extends?: string };
    switch (`${method} ${pathname}`) {
      case 'GET /api/workflow': return readWorkflowFile(searchParams.get('workspace')!, searchParams.get('id')!, service.configRoot, service.config, workflowFileProblem);
      case 'GET /api/workflow-list': return workflowList(service.configRoot);
      case 'GET /api/workflows': return readWorkflowView(searchParams.get('workspace') ?? undefined, service.configRoot, true, service.config);
      case 'GET /api/workspaces/app/workflow-overlay': return openWorkflowOverlay('app', service);
      case 'POST /api/workspaces/app/workflow-overlay/validate': return { ok: true, result: await previewWorkflowOverlay('app', sent.content, service, {}) };
      case 'POST /api/workspaces/app/workflow-overlay': return { ok: true, result: await saveWorkflowOverlay('app', sent.content, sent.sha256, service) };
      case 'POST /api/workspaces/app/workflow-overlay/default':
        return { ok: true, result: await setWorkflowDefault('app', sent.extends === undefined ? { id: sent.id } : { extends: sent.extends }, sent.sha256, service) };
      case 'POST /api/workspaces/app/workflow-file/validate': return { ok: true, result: await checkWorkflowFile('app', sent, service) };
      case 'POST /api/workspaces/app/workflow-file': return { ok: true, result: await saveWorkflowFile('app', sent, sent.sha256, service) };
      case 'POST /api/workspaces/app/workflow-file/delete': return { ok: true, result: await deleteWorkflowFile('app', sent.id, service) };
      case 'POST /api/workspaces/app/workflow-file/restore': return { ok: true, result: await restoreWorkflowFile('app', { id: sent.id, sha256: sent.sha256! }, service) };
      default: throw new Error(`the test answers no ${method} ${path}`);
    }
  };
  await work({
    configRoot: env.config, put: (file, text) => writeFile(pathOf(file), text), bytes: (file) => readFile(pathOf(file)),
    settle: async (page) => {
      await page.flush();
      for (;;) {
        const request = page.requests.find((each) => /^api\/(workflow|workspaces\/)/.test(each.path) && !answered.has(each));
        if (request === undefined) {
          return;
        }
        answered.add(request);
        const [status, answer] = await answerOf(request).then((found) => [200, found] as const, (error: { code: string; message: string }) => [409, refusedAs(error.code, error.message)] as const);
        request.respond(status, answer);
        await page.flush();
      }
    },
  });
}
const ownYaml = (id: string, description: string): string => `schema_version: 1\nid: ${id}\ndescription: ${description}\nflow:\n  id: readers\n  kind: sequential\n  children:\n    - {id: look, action: ask, text: "Go on?"}\n`;

test('workflow editor over the real files: a broken file with a byte order mark is repaired from its page, over the digest of its bytes; the page and the list then read the new text and description; a change made outside is a conflict, and Reload takes it', async () => {
  const broken = `${BOM}${ownYaml('broken', 'Old.').replace('kind: sequential', 'kind: nothing').replaceAll('\n', '\r\n')}`;
  await withOwn('repair', { 'app/broken': broken }, async (world) => {
    const { page } = await openWithHistory(FILE);
    await world.settle(page);
    assert.equal(fileView(page), 'yaml');
    await clickLink(page, editLink(page)!);
    await world.settle(page);
    await editPress(page, 'check');
    await world.settle(page);
    assert.match(editWords(page)[0]!, /^workflows\/app\/broken\.yaml:6:\d+: /);
    assert.deepEqual([editMarks(page).length, editButton(page, 'line')!.textContent, (await world.bytes('app/broken')).equals(Buffer.from(broken))], [1, 'Go to line 6', true]);
    await editType(page, editArea(page).value.replace('kind: nothing', 'kind: sequential').replace('Old.', 'New.'));
    await editPress(page, 'save');
    await world.settle(page);
    assert.deepEqual([editWords(page), editRow(page)], [[`Saved ${OWN_LABEL}.`], ['Check', '(Save)', 'Back']]);
    const repaired = `${BOM}${ownYaml('broken', 'New.').replaceAll('\n', '\r\n')}`;
    assert.ok((await world.bytes('app/broken')).equals(Buffer.from(repaired)));

    // The page that opened the editor asks again, and so does the list.
    await editPress(page, 'back');
    await world.settle(page);
    assert.deepEqual([filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), filePage(page).querySelector('.card2 .err-text')], [['app', 'New.'], null]);
    fileControl(page, 'yaml').click();
    await page.flush();
    assert.equal(fileText(page)[2], 'description: New.\r');
    fileControl(page, 'list').click();
    await world.settle(page);
    assert.ok(list(page).textContent.includes('New.'));

    // Back with a changed draft, after somebody changed the file.
    await goTo(page, EDIT);
    await world.settle(page);
    const mine = editArea(page).value.replace('New.', 'Mine.');
    await editType(page, mine);
    await goTo(page, '#stats');
    await world.put('app/broken', ownYaml('broken', 'Theirs.'));
    await goTo(page, EDIT);
    await world.settle(page);
    assert.equal(editArea(page).value, mine);
    await editPress(page, 'save');
    await world.settle(page);
    assert.deepEqual([editWords(page), editArea(page).value, (await world.bytes('app/broken')).toString('utf8')], [[KEPT], mine, ownYaml('broken', 'Theirs.')]);
    await editPress(page, 'reload');
    await editPress(page, 'reload');
    await world.settle(page);
    assert.equal(editArea(page).value, ownYaml('broken', 'Theirs.'));
    await editType(page, ownYaml('broken', 'Both.'));
    await editPress(page, 'save');
    await world.settle(page);
    assert.deepEqual([editWords(page), (await world.bytes('app/broken')).toString('utf8')], [[`Saved ${OWN_LABEL}.`], ownYaml('broken', 'Both.')]);
  });
});

test('workflow editor over the real files: the link of the settings follows a passing draft from one own file to another, stays while a draft fails and goes with one that extends a template; the editor of the default, a file of differences, shows its description', async () => {
  const settings = 'schema_version: 1\nextends: one\n';
  await withOwn('follow', { app: settings, 'app/one': 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: low}\n', 'app/two': ownYaml('two', 'The second.') }, async (world) => {
    const page = await openPage('#workflow?ws=app&view=yaml');
    await world.settle(page);
    const link = (): FakeElement | undefined => root(page).querySelectorAll('.wy-file a').find((node) => !node.hidden);
    const to = (): string | undefined => link()?.getAttribute('href') ?? undefined;
    const draft = async (text: string): Promise<void> => {
      await typeInto(page, text);
      page.tick(300);
      await world.settle(page);
    };
    const [one, two] = ['#workflows?ws=app&id=one&mode=edit', '#workflows?ws=app&id=two&mode=edit'];
    assert.equal(to(), one);
    await draft(settings.replace('one', 'two'));
    assert.equal(to(), two);
    await draft(settings.replace('one', 'nowhere'));
    assert.equal(to(), two, 'a draft that fails changes nothing');
    await draft(settings.replace('one', 'classic'));
    assert.equal(to(), undefined);
    await draft(settings);
    assert.equal(to(), one);
    await clickLink(page, link()!);
    await world.settle(page);
    assert.deepEqual([page.location.hash, editWords(page), editArea(page).value.split('\n')[1]], [one, [], 'extends: classic']);
    const described = filePage(page).querySelector('.t2')!.children.map((part) => part.textContent);
    const listed = (await workflowList(world.configRoot)).workspaces[0]!.rows!.find(({ id }) => id === 'one')!;
    assert.deepEqual(described, ['app', listed.description]);
    assert.notEqual(listed.description, '');
  });
});

test('workflow editor over the real files: after a Save of the own default, "Undo all" of a draft of the settings that was left open shows the workflow as it is saved now; an own default that cannot be saved from here says why at its link', async () => {
  const settings = 'schema_version: 1\nextends: two\n';
  await withOwn('undo', { app: settings, 'app/two': ownYaml('two', 'The second.') }, async (world) => {
    const { page } = await openWithHistory('#workflow?ws=app&view=yaml');
    await world.settle(page);
    openFold(page, 'whole');
    const inForce = (): string => foldOf(page, 'whole').textContent;
    const link = (): FakeElement => root(page).querySelectorAll('.wy-file a').find((node) => !node.hidden)!;
    await typeInto(page, `${settings}# mine\n`);
    page.tick(300);
    await world.settle(page);
    assert.ok(inForce().includes('look') && !inForce().includes('listen'));
    await clickLink(page, link());
    await world.settle(page);
    await editType(page, editArea(page).value.replace('id: look', 'id: listen'));
    await editPress(page, 'save');
    await world.settle(page);
    assert.deepEqual(editWords(page), ['Saved workflows/app/two.yaml.']);
    await editPress(page, 'back');
    await world.settle(page);
    assert.deepEqual([page.location.hash, source(page).value], ['#workflow?ws=app&view=yaml', `${settings}# mine\n`]);
    await press(page, 'undo');
    await world.settle(page);
    assert.deepEqual([source(page).value, inForce().includes('listen'), inForce().includes('look')], [settings, true, false]);

    await world.put('app/two', `${ownYaml('two', 'The second.')}#${'x'.repeat(65_536)}\n`);
    await clickLink(page, link());
    await world.settle(page);
    assert.deepEqual([filePage(page).querySelectorAll('.card2 p').map((node) => node.textContent), editRow(page)],
      [['This workflow cannot be edited here.', 'It must be UTF-8 text without NUL characters, at most 65,536 bytes.'], ['Back']]);
  });
});

// ---------- New workflow and Import workflow (workflow-file-start.js) ----------

const NEW = '#workflows?ws=app&mode=new';
const IMPORT = '#workflows?ws=app&mode=import';
const editOf = (id: string): string => `#workflows?ws=app&id=${id}&mode=edit`;
const labelOf = (id: string): string => `workflows/app/${id}.yaml`;
const TAKEN = 'A workflow with this name already exists. Choose another name.';
const BAD_NAME = 'Start with a lowercase letter. Use lowercase letters, digits, underscores or hyphens, up to 100 characters.';
const IN_TAB = 'This tab holds an unsaved text of a workflow with this name. Choose another name.';
const BAD_FILE = 'Choose a UTF-8 .yaml file of at most 65,536 bytes.';
const FACTORY_ID = 'The factory uses this ID itself. Choose another.';
const UNSAFE = 'The workflow file or its folder is a symbolic link, not a regular file or folder, or linked more than once.';
const stepsText = (id: string): string => `schema_version: 1\nid: "${id}"\nflow:\n  id: steps\n  kind: sequential\n  children:\n    - id: ready\n      action: ask\n      text: Is this ready?\n`;
const extendsText = (id: string): string => `schema_version: 1\nextends: ${id}\n`;
const DEFAULT_TEXT = `${extendsText('default')}# Add only what differs, for example another effort for a step.\n`;
const startPart = (page: Page, name: string): FakeElement | undefined => filePage(page).querySelectorAll('[data-wfe]').find((node) => node.dataset.wfe === name);
const nameInput = (page: Page): FakeElement => page.$('wfs-name');
// The messages of the setup or of "Change name" that show, each after its place.
const setupSays = (page: Page): string[] => ['wfs-name-error', 'wfs-file-error', 'wfs-source-error', 'wfs-status'].flatMap((id) => {
  const node = filePage(page).querySelector(`#${id}`);
  return node === null || node.hidden ? [] : [`${id.slice(4).replace('-error', '')}: ${node.textContent}`];
});
const chosenStart = (page: Page): string[] => filePage(page).querySelectorAll('.nt-choice input').filter((node) => node.checked).map((node) => node.value);
const copySource = (page: Page): string | null => (page.$('wfs-source').hidden ? null : startPart(page, 'source')!.value);
async function setField(page: Page, name: string, value: string, event = 'input'): Promise<void> {
  const node = startPart(page, name)!;
  node.value = value;
  node.dispatch(event);
  await page.flush();
}
const typeName = (page: Page, name: string): Promise<void> => setField(page, 'name', name);
async function startWith(page: Page, start: string, source?: string): Promise<void> {
  startPart(page, `start-${start}`)!.dispatch('change');
  if (source !== undefined) {
    await setField(page, 'source', source, 'change');
  }
  await page.flush();
}
// The setup at an address with its names answered, and the editor after "Continue".
async function openSetup(hash = NEW, workspaces: unknown = LISTED): Promise<Page> {
  const page = await openPage(hash, { TextDecoder });
  await answerList(page, workspaces);
  return page;
}
async function beginNew(name: string, start = 'steps', hash = NEW): Promise<Page> {
  const page = await openSetup(hash);
  await typeName(page, name);
  await startWith(page, start);
  await editPress(page, 'go');
  return page;
}
async function chooseFile(page: Page, name: string, content: string | Uint8Array<ArrayBuffer>): Promise<void> {
  const chooser = startPart(page, 'file')! as FakeElement & { files: File[] };
  chooser.files = [new File([content], name)];
  chooser.dispatch('change');
  await page.flush();
}
const sentOf = (request: FetchRequest): { id: string; content: string; sha256?: string | null } => JSON.parse(request.body!);
const factoryPosts = (page: Page): FetchRequest[] => page.requests.filter(({ method }) => method === 'POST');
// A loaded history around the same setup.
async function setupWithHistory(hash: string): Promise<Awaited<ReturnType<typeof openWithHistory>>> {
  const opened = await openWithHistory(hash, { TextDecoder });
  await answerList(opened.page);
  return opened;
}

test('new workflow: "New workflow" and "Import" of the toolbar open the setup of the workspace chosen there, also one whose workflows could not be read; Back, Escape, the crumb and the browser\'s Back give the link the focus, and the toolbar has its first workspace again; an entry of the top bar goes to the heading', async () => {
  const { page, entries, go } = await setupWithHistory('#workflows');
  await registered(page, 'app', 'web');
  const rows = [LISTED[0], { workspace: 'web', rows: null }];
  await answerList(page, rows);
  assert.deepEqual(targetOf(page), [['app', 'app', 'web'], ...waysTo('app')]);

  const linkNamed = (key: string): FakeElement => inBar(page, key)!;
  for (const [key, title, first, workspace] of [
    ['new', 'New workflow', 'name', 'app'], ['import', 'Import workflow', 'choose', 'app'], ['new', 'New workflow', 'name', 'web'], ['import', 'Import workflow', 'choose', 'web'],
  ] as const) {
    const hash = `#workflows?ws=${workspace}&mode=${key}`;
    const ways: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      ['Back', () => editPress(page, 'back')], ['Escape', async () => {
        page.key('Escape');
        await page.flush();
      }],
      ['the crumb', async () => {
        fileControl(page, 'list').click();
        await page.flush();
      }], ['the browser', () => go(-1)],
    ];
    for (const [way, leave] of ways) {
      const pick = inBar(page, 'pick')!;
      pick.value = workspace;
      pick.dispatch('change');
      await clickLink(page, linkNamed(key));
      assert.deepEqual([entries().at(-1), focusAt(page), fileBody(page), editRow(page)], [`> ${hash}`, 'list', 'Reading the workflow names…', ['Back']], way);
      assert.deepEqual([filePage(page).querySelector('.title')!.textContent, filePage(page).querySelector('.crumbs')!.textContent, filePage(page).querySelector('.t2')!.textContent, filePage(page).getAttribute('aria-label'), page.$('page-none').textContent, page.document.title],
        [title, `Workflows›${title}`, workspace, title, `Workflows › ${title}`, `${title} · Software Factory`]);
      assert.deepEqual(page.$('settings-menu').querySelectorAll('[aria-current]').map((node) => node.dataset.page), ['workflows']);
      await answerList(page);
      assert.equal(page.document.activeElement?.dataset.wfe, first, way);
      await leave();
      assert.equal(page.document.activeElement?.textContent, 'Workflows', way);
      await answerList(page, rows);
      assert.deepEqual([page.location.hash, page.document.activeElement === linkNamed(key), targetOf(page)], ['#workflows', true, [['app', 'app', 'web'], ...waysTo('app')]], `${way} ${workspace}`);
    }
  }
  // The setup asks nothing and keeps nothing.
  await clickLink(page, linkNamed('new'));
  await answerList(page);
  await typeName(page, 'mine');
  await startWith(page, 'steps');
  assert.equal(asksToLeave(page), false);
  page.$('open-settings').click();
  page.$('menu-workflows').closest('a')!.focus();
  page.$('menu-workflows').closest('a')!.click();
  await page.flush();
  await answerList(page);
  assert.equal(page.document.activeElement?.textContent, 'Workflows', 'an entry of the bar goes to the heading');
  await clickLink(page, linkNamed('new'));
  await answerList(page);
  assert.deepEqual([nameInput(page).value, chosenStart(page), setupSays(page), factoryPosts(page).length], ['', ['default'], [], 0]);
});

test('new workflow: "New workflow from this" stands on the page of a workflow of the factory and in the settings whose default is one, and opens New with that workflow; not on an own one, one whose file could not be read, an own default, the shared settings or the comparison', async () => {
  const { page, entries } = await openWithHistory(FILE);
  await answerFile(page, fileAnswer());
  const start = (): FakeElement | undefined => filePage(page).querySelectorAll('a').find((node) => node.textContent === 'New workflow from this');
  assert.deepEqual([start()!.getAttribute('href'), start()!.parentElement!.textContent], [`${NEW}&from=broken`, 'StepsYAMLNew workflow from this']);
  await clickLink(page, start()!);
  await answerList(page, [{ workspace: 'app', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'broken', default: false }] }]);
  assert.deepEqual([entries(), chosenStart(page), copySource(page), page.document.activeElement?.dataset.wfe], [[FILE, `> ${NEW}&from=broken`], ['copy'], 'broken', 'name']);
  await typeName(page, 'from_it');
  await editPress(page, 'go');
  assert.deepEqual([editArea(page).value, fileReads(page).length], [extendsText('broken'), 1]);
  await editPress(page, 'back');
  await answerFile(page, fileAnswer());
  assert.ok(page.document.activeElement === start(), 'the link has the focus again');

  const file = await openPage(FILE);
  for (const answered of [ownFile(), ownFile({ edit_problem: 'By hand.' }), fileAnswer(fileInvalid({ line: null, column: null }), { saved_text: null, saved_sha256: null, edit_problem: null })]) {
    await goTo(file, FILE);
    await answerFile(file, answered);
    assert.equal(filePage(file).textContent.includes('New workflow from this'), false);
    await goTo(file, '#stats');
  }

  // Without a workspace in the address the entry gets it, so that Back shows the same settings.
  const settings = await openWithHistory('#workflow');
  const [shown] = [settings.page];
  reads(shown).at(-1)!.respond(200, editable());
  await shown.flush();
  const from = (): FakeElement | undefined => root(shown).querySelectorAll('.jhead a').find((node) => node.textContent === 'New workflow from this');
  assert.equal(from()!.getAttribute('href'), `${NEW}&from=classic`);
  await clickLink(shown, from()!);
  await answerList(shown);
  assert.deepEqual([settings.entries(), chosenStart(shown), copySource(shown)], [['#workflow?ws=app', `> ${NEW}&from=classic`], ['copy'], 'classic']);
  await editPress(shown, 'back');
  reads(shown).at(-1)!.respond(200, editable());
  await shown.flush();
  assert.ok(shown.document.activeElement === from(), 'the link of the settings has the focus again');
  for (const [hash, selection] of [
    ['#workflow?ws=app', { ...appSelection(), own_file: OWN_LABEL }], ['#workflow?ws=_shared', { ...appSelection(), workspace: '_shared' }], ['#workflow?ws=app&view=compare', appSelection()],
  ] as const) {
    const other = await openPage(hash);
    reads(other).at(-1)!.respond(200, editable(selection));
    await other.flush();
    assert.equal(root(other).querySelectorAll('.jhead a').some((node) => node.textContent === 'New workflow from this'), false, hash);
  }
});

test('new workflow: its addresses open the setups; without a workspace they open the list, and one that is not registered is named; a "from" that is no workflow of the factory is left out; Copy offers every workflow but a file with a wrong name, the default first', async () => {
  for (const hash of ['#workflows?mode=new', '#workflows?mode=import', '#workflows?mode=new&from=classic']) {
    const page = await openPage(hash);
    assert.deepEqual([page.location.hash, list(page).hidden, filePage(page).hidden], ['#workflows', false, true], hash);
  }
  for (const hash of ['#workflows?ws=gone&mode=new', '#workflows?ws=gone&mode=import']) {
    const page = await openSetup(hash);
    assert.deepEqual([fileBody(page), editRow(page), page.location.hash], ['This workspace is not registered.', ['Back'], hash]);
  }
  const page = await openSetup();
  assert.deepEqual([filePage(page).querySelectorAll('.wfs label, .wfs legend').map((node) => (node.querySelector('b') ?? node).textContent), chosenStart(page), copySource(page), editRow(page), page.document.activeElement === nameInput(page)],
    [['Workflow name', 'Start from', 'The default, with your settings', 'Classic with code', 'Own steps without code', 'Copy a workflow', 'Workflow to copy'], ['default'], null, ['Continue', 'Back'], true]);
  assert.equal(filePage(page).querySelector('.nt-choice')!.textContent, 'The default, with your settingsRuns as this workspace usually does. The file names only what differs.');
  await startWith(page, 'copy');
  assert.deepEqual([copySource(page), startPart(page, 'source')!.children.map((node) => [(node as FakeElement).value, node.textContent])], ['my_review', [
    ['classic', 'Classic'], ['my_review', 'My review (default)'], ['broken', 'Broken · cannot be used'], ['linked', 'Linked · cannot be used'],
  ]]);
  for (const from of ['my_review', 'broken', 'nowhere', '']) {
    const other = await openSetup(`${NEW}&from=${from}`);
    assert.deepEqual(chosenStart(other), ['default'], from);
  }
  // Without a default the first row is chosen.
  const without = await openSetup(NEW, [{ workspace: 'app', rows: LISTED[0]!.rows.map((row) => ({ ...row, default: false })) }]);
  await startWith(without, 'copy');
  assert.equal(copySource(without), 'classic');
  // An address of the other setup, or of another "from", opens that one.
  await goTo(page, IMPORT);
  await answerList(page);
  assert.deepEqual([filePage(page).querySelector('.title')!.textContent, page.$('wfs-file-name').textContent], ['Import workflow', 'No file chosen.']);
  await goTo(page, `${NEW}&from=classic`);
  await answerList(page);
  assert.deepEqual([chosenStart(page), copySource(page)], [['copy'], 'classic']);
});

test('new workflow: a bad name and one of the list are refused at the name, Classic also when the default is an own workflow; the same name in another workspace is free; Enter goes on; nothing is sent', async () => {
  for (const hash of [NEW, IMPORT]) {
    const page = await openSetup(hash);
    if (hash === IMPORT) {
      await chooseFile(page, 'Draft.yaml', 'a: 1\n');
    }
    for (const [name, message] of [
      ['', BAD_NAME], ['Mine', BAD_NAME], ['1st', BAD_NAME], ['my review', BAD_NAME], [' mine', BAD_NAME], ['mine.yaml', BAD_NAME], ['é', BAD_NAME], [`a${'b'.repeat(100)}`, BAD_NAME],
      ['classic', TAKEN], ['my_review', TAKEN], ['linked', TAKEN],
    ] as const) {
      await typeName(page, name);
      assert.deepEqual(setupSays(page), []);
      await editPress(page, 'go');
      assert.deepEqual([setupSays(page), nameInput(page).getAttribute('aria-invalid'), page.document.activeElement === nameInput(page), filePage(page).querySelector('textarea')], [[`name: ${message}`], 'true', true, null], name);
    }
    await typeName(page, `a${'b'.repeat(99)}`);
    assert.equal(filePage(page).querySelector('form')!.dispatch('submit').defaultPrevented, true);
    await page.flush();
    assert.deepEqual([filePage(page).querySelector('.wy-file h3')!.textContent, page.document.activeElement === editArea(page), page.location.hash, factoryPosts(page).length], [labelOf(`a${'b'.repeat(99)}`), true, hash, 0]);
  }
  const web = await openSetup('#workflows?ws=web&mode=new');
  await typeName(web, 'my_review');
  await editPress(web, 'go');
  assert.equal(filePage(web).querySelector('.wy-file h3')!.textContent, 'workflows/web/my_review.yaml');
});

test('new workflow: names that cannot be read leave the setup with "Retry" and no way on; what was typed and chosen stays, and the next read lets it go on', async () => {
  const failing: ReadonlyArray<(page: Page) => void> = [
    (page) => listReads(page).at(-1)!.respond(500, { ok: false }), (page) => listReads(page).at(-1)!.respond(200, { workspaces: 'none' }),
    (page) => listReads(page).at(-1)!.respond(200, { workspaces: [{ workspace: 'app', rows: null }] }),
  ];
  for (const fail of failing) {
    const page = await openPage(`${NEW}&from=classic`);
    fail(page);
    await page.flush();
    assert.deepEqual([setupSays(page), editRow(page)], [['status: Workflow names could not be read.'], ['(Continue)', 'Retry', 'Back']]);
    await typeName(page, 'mine');
    await startWith(page, 'steps');
    await editPress(page, 'retry');
    assert.deepEqual([setupSays(page), editRow(page), page.document.activeElement === nameInput(page)], [['status: Reading the workflow names…'], ['(Continue)', 'Back'], true]);
    fail(page);
    await page.flush();
    await editPress(page, 'retry');
    await answerList(page);
    assert.deepEqual([setupSays(page), nameInput(page).value, chosenStart(page), listReads(page).length], [[], 'mine', ['steps'], 3]);
    await editPress(page, 'go');
    assert.equal(editArea(page).value, stepsText('mine'));
  }
  // An answer after the page was left, or for the setup before, changes nothing.
  const left = await openPage(NEW);
  const [late] = listReads(left);
  await goTo(left, IMPORT);
  await answerList(left, LISTED, late);
  assert.equal(fileBody(left), 'Reading the workflow names…');
  await answerList(left);
  assert.ok(startPart(left, 'choose') !== undefined);
});

test('new workflow: the starters open as unsaved text that can be saved as it is, with "Start over" and never Reload; Check and Save send the name, the text and no digest; a workspace has one draft of New, whatever "from" says, and one of Import', async () => {
  const { page, entries } = await setupWithHistory(NEW);
  await typeName(page, 'mine');
  await editPress(page, 'go');
  assert.deepEqual([editArea(page).value, editRow(page), editWords(page), asksToLeave(page), entries(), filePage(page).querySelector('.title')!.textContent],
    [DEFAULT_TEXT, ['Check', 'Save', 'Start over', 'Back'], [], true, [`> ${NEW}`], 'New workflow']);
  assert.deepEqual([factoryPosts(page).length, editButton(page, 'reload')!.getAttribute('title')], [0, 'Discards this text and opens the setup again. Click twice.']);
  await editType(page, `${extendsText('classic')}# mine\n`);
  await editPress(page, 'check');
  assert.deepEqual([sentOf(ownChecks(page)[0]!), editRow(page)], [{ id: 'mine', content: `${extendsText('classic')}# mine\n` }, ['(Check)', '(Save)', 'Start over', 'Back']]);
  await answerPost(page, ownFault({ file: labelOf('mine'), line: 2, column: 1 }), 200, ownChecks(page)[0]!);
  assert.deepEqual([editMarks(page), editWords(page)], [['2: Expected a list.'], [`${labelOf('mine')}:2:1: Expected a list.`]]);
  await editPress(page, 'save');
  assert.deepEqual([sentOf(ownPosts(page)[0]!), editRow(page), editArea(page).readOnly], [{ id: 'mine', content: `${extendsText('classic')}# mine\n`, sha256: null }, ['(Check)', '(Saving…)', '(Start over)', 'Back'], true]);
  await answerPost(page, refusedAs('workflow_file_invalid', 'Unknown key.'), 409);
  assert.deepEqual([editWords(page), editRow(page)], [['Not saved. Unknown key.'], ['Check', 'Save', 'Start over', 'Back']]);

  // Import has a draft of its own, and so has the other workspace.
  await goTo(page, IMPORT);
  await answerList(page);
  await chooseFile(page, 'mine.yaml', 'other: 1\n');
  await editPress(page, 'go');
  await goTo(page, '#workflows?ws=web&mode=new');
  assert.equal(fileBody(page), 'Reading the workflow names…');
  await goTo(page, `${NEW}&from=classic`);
  assert.deepEqual([editArea(page).value, page.document.activeElement === editArea(page), page.location.hash], [`${extendsText('classic')}# mine\n`, true, `${NEW}&from=classic`]);
  await editPress(page, 'reload');
  assert.deepEqual([editRow(page).includes('Click again to discard'), editArea(page).value], [true, `${extendsText('classic')}# mine\n`]);
  await editPress(page, 'reload');
  assert.equal(fileBody(page), 'Reading the workflow names…');
  await answerList(page);
  assert.deepEqual([chosenStart(page), copySource(page), nameInput(page).value, page.document.activeElement === nameInput(page), page.location.hash], [['copy'], 'classic', '', true, `${NEW}&from=classic`]);
  await goTo(page, IMPORT);
  assert.equal(editArea(page).value, 'other: 1\n', 'the draft of Import is still there');
  // The first click alone passes after a while.
  await editPress(page, 'reload');
  page.tick(4000);
  await page.flush();
  assert.deepEqual(editRow(page), ['Check', 'Save', 'Start over', 'Back']);
});

test('new workflow: a copy reads the saved text of an own workflow; a read that fails offers Retry, a file that could not be saved from here says why, both with the setup kept; an answer after the page was left or for another choice is dropped', async () => {
  const page = await openSetup();
  await typeName(page, 'copied');
  await startWith(page, 'copy', 'broken');
  await editPress(page, 'go');
  assert.deepEqual([fileReads(page).map(({ path }) => path), setupSays(page), editRow(page), nameInput(page).disabled, page.document.activeElement?.className], [['api/workflow?workspace=app&id=broken'], ['status: Reading the workflow file…'], ['(Continue)', 'Back'], true, 'composer fm-bar']);
  fileReads(page)[0]!.respond(500, { ok: false });
  await page.flush();
  assert.deepEqual([setupSays(page), editRow(page), page.document.activeElement?.dataset.wfe, nameInput(page).value, copySource(page)], [['status: The workflow file could not be read.'], ['Continue', 'Retry', 'Back'], 'retry', 'copied', 'broken']);
  await editPress(page, 'retry');
  await answerFile(page, ownFile({ edit_problem: 'It must be UTF-8 text.' }, fileInvalid()));
  assert.deepEqual([setupSays(page), page.document.activeElement?.dataset.wfe, nameInput(page).value, filePage(page).querySelector('textarea')], [['source: It must be UTF-8 text.'], 'source', 'copied', null]);
  // Another choice takes the reason away. One of the factory needs no read.
  await startWith(page, 'copy', 'classic');
  assert.deepEqual(setupSays(page), []);
  await startWith(page, 'copy', 'broken');
  await editPress(page, 'go');
  await answerFile(page, ownFile());
  assert.deepEqual([editArea(page).value, filePage(page).querySelector('.wy-file h3')!.textContent, page.document.activeElement === editArea(page)], ['# A note.\nschema_version: 1\n\nid: "copied"   # <b>kept</b>\n', labelOf('copied'), true]);

  const left = await openSetup();
  await typeName(left, 'copied');
  await startWith(left, 'copy', 'broken');
  await editPress(left, 'go');
  await goTo(left, '#stats');
  await answerFile(left, ownFile());
  assert.equal(asksToLeave(left), false);
  await goTo(left, NEW);
  await answerList(left);
  assert.equal(nameInput(left).value, '');

  const factory = await openSetup();
  await typeName(factory, 'copied');
  await startWith(factory, 'copy', 'classic');
  await editPress(factory, 'go');
  assert.deepEqual([editArea(factory).value, fileReads(factory).length], [extendsText('classic'), 0]);
});

test('new workflow over the real files: the starters and a copy pass Check, also under the name true; a copy changes the root id that holds the old name, plain, quoted or with a comment behind it, and no other byte; one without such a line stays as it is, and the server says what is missing; the source stays as saved', async () => {
  const body = ownYaml('one', 'Any.').split('\n').slice(2).join('\n');
  const own = (id: string): string => `schema_version: 1\nid: ${id}\n${body}`;
  const nested = `schema_version: 1\n${body.replace('id: readers', 'id: named')}id: named\n`;
  const cases: ReadonlyArray<readonly [source: string, text: string, copy: (name: string) => string, fault: RegExp | null]> = [
    ['plain', own('plain'), (name) => own(`"${name}"`), null],
    ['single', own('\'single\''), (name) => own(`"${name}"`), null],
    ['double', own('"double"  '), (name) => own(`"${name}"  `), null],
    ['noted', own('noted # noted'), (name) => own(`"${name}" # noted`), null],
    ['named', nested, (name) => nested.replace('\nid: named', `\nid: "${name}"`), null],
    ['crlf', `${BOM}${own('crlf').replaceAll('\n', '\r\n')}`, (name) => `${BOM}${own(`"${name}"`).replaceAll('\n', '\r\n')}`, null],
    ['differs', 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: low}\n', () => 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: low}\n', null],
    ['another', own('other_name'), () => own('other_name'), /:2:\d+: Set id to match the file name without \.yaml\./],
    ['longer', own('longer_x'), () => own('longer_x'), /:2:\d+: Set id to match the file name without \.yaml\./],
    ['bare', `schema_version: 1\n${body}`, () => `schema_version: 1\n${body}`, /\bid\b/],
  ];
  await withOwn('copies', Object.fromEntries(cases.map(([source, text]) => [`app/${source}`, text])), async (world) => {
    const check = async (page: Page): Promise<string> => {
      await editPress(page, 'check');
      await world.settle(page);
      return editWords(page).join(' ');
    };
    for (const [source, text, copied, fault] of cases) {
      for (const name of ['copied', 'true']) {
        const page = await openPage(NEW);
        await world.settle(page);
        await typeName(page, name);
        await startWith(page, 'copy', source);
        await editPress(page, 'go');
        await world.settle(page);
        const said = await check(page);
        assert.equal(sentOf(ownChecks(page)[0]!).content, copied(name), source);
        assert.match(said, fault ?? /^The draft passes its checks\.$/, source);
      }
      assert.ok((await world.bytes(`app/${source}`)).equals(Buffer.from(text)), 'the source stays as saved');
    }
    for (const [start, text] of [['default', DEFAULT_TEXT], ['classic', extendsText('classic')], ['steps', stepsText('true')]] as const) {
      const page = await openPage(NEW);
      await world.settle(page);
      await typeName(page, 'true');
      await startWith(page, start);
      await editPress(page, 'go');
      assert.deepEqual([editArea(page).value, await check(page)], [text, 'The draft passes its checks.']);
    }
  });
});

test('import workflow: the file gives the text and the name, which another file changes unless the person did; one that cannot be taken clears the one before, and a cancelled choice nothing; "Continue" without a file says the same; nothing is sent before Check', async () => {
  const page = await openSetup(IMPORT);
  const state = (): unknown[] => [page.$('wfs-file-name').textContent, nameInput(page).value, setupSays(page)];
  assert.deepEqual([state(), startPart(page, 'file')!.getAttribute('accept'), startPart(page, 'file')!.hidden, editRow(page)], [['No file chosen.', '', []], '.yaml', true, ['Choose YAML file', 'Continue', 'Back']]);
  await typeName(page, 'typed');
  await editPress(page, 'go');
  assert.deepEqual([state(), page.document.activeElement?.dataset.wfe], [['No file chosen.', 'typed', [`file: ${BAD_FILE}`]], 'choose']);

  const other = await openSetup(IMPORT);
  const now = (): unknown[] => [other.$('wfs-file-name').textContent, nameInput(other).value, setupSays(other)];
  await chooseFile(other, 'first.yaml', 'id: first\n');
  assert.deepEqual(now(), ['first.yaml', 'first', []]);
  const chooser = startPart(other, 'file')! as FakeElement & { files: File[] };
  chooser.files = [];
  chooser.dispatch('change');
  await other.flush();
  assert.deepEqual(now(), ['first.yaml', 'first', []], 'a cancelled choice');
  await chooseFile(other, 'second.yaml', 'id: second\n');
  assert.deepEqual(now(), ['second.yaml', 'second', []]);
  const refusedFiles: ReadonlyArray<readonly [string, string | Uint8Array<ArrayBuffer>]> = [
    ['third.yml', 'id: third\n'], ['third.YAML', 'id: third\n'], ['third.yaml.txt', 'id: third\n'], ['third.yaml', new Uint8Array([0x69, 0x64, 0x3a, 0xff])], ['third.yaml', `#${'x'.repeat(65_536)}`],
  ];
  for (const [name, content] of refusedFiles) {
    await chooseFile(other, 'second.yaml', 'id: second\n');
    await chooseFile(other, name, content);
    assert.deepEqual(now(), ['No file chosen.', '', [`file: ${BAD_FILE}`]], name);
    await editPress(other, 'go');
    assert.deepEqual([now()[2], filePage(other).querySelector('textarea')], [[`name: ${BAD_NAME}`, `file: ${BAD_FILE}`], null]);
  }
  await typeName(other, 'typed');
  await chooseFile(other, 'fourth.yaml', 'id: [not yaml\n');
  assert.deepEqual(now(), ['fourth.yaml', 'typed', []]);
  // Of two files the later one counts, whichever is read first.
  const slow = new File(['id: slow\n'], 'slow.yaml');
  let give: (bytes: ArrayBuffer) => void = () => undefined;
  slow.arrayBuffer = () => new Promise((resolve) => {
    give = resolve;
  });
  chooser.files = [slow];
  chooser.dispatch('change');
  await other.flush();
  assert.deepEqual([other.$('wfs-file-name').textContent, editRow(other)], ['Reading the file…', ['Choose YAML file', '(Continue)', 'Back']]);
  await chooseFile(other, 'fifth.yaml', 'id: [not yaml\n');
  give(new ArrayBuffer(3));
  await other.flush();
  assert.deepEqual(now(), ['fifth.yaml', 'typed', []]);
  await editPress(other, 'go');
  assert.deepEqual([editArea(other).value, other.requests.some(({ method, path, body }) => method !== 'GET' || /typed|fifth|not yaml/.test(`${path}${body ?? ''}`))], ['id: [not yaml\n', false]);
  await editPress(other, 'check');
  assert.deepEqual(sentOf(ownChecks(other)[0]!), { id: 'typed', content: 'id: [not yaml\n' });

  // A file of the longest size, with a mark and the line ends of Windows, goes as it was.
  const full = `${BOM}# é\r\n`;
  const text = `${full}#${'x'.repeat(65_536 - Buffer.byteLength(full) - 1)}`;
  const exact = await openSetup(IMPORT);
  await chooseFile(exact, 'full.yaml', text);
  await editPress(exact, 'go');
  await editPress(exact, 'check');
  assert.ok(sentOf(ownChecks(exact)[0]!).content === text);
});

test('new workflow: a confirmed Save makes the page the editor of the file in the same entry, with the same field and its focus, and the next Save goes over the returned digest; Back then leads to the link that opened the setup', async () => {
  for (const hash of [NEW, IMPORT]) {
    const { page, entries } = await setupWithHistory('#workflows');
    await registered(page, 'app', 'web');
    await answerList(page);
    await clickLink(page, list(page).querySelectorAll('a').find((node) => node.getAttribute('href') === hash)!);
    await answerList(page);
    await (hash === IMPORT ? chooseFile(page, 'mine.yaml', stepsText('mine')) : typeName(page, 'mine'));
    await editPress(page, 'go');
    const area = editArea(page);
    await editPress(page, 'save');
    assert.equal(sentOf(ownPosts(page)[0]!).sha256, null);
    await answerPost(page, { ok: true, result: { sha256: NEXT, projection: { ...appSelection(), description: 'Mine.' } } });
    assert.deepEqual([entries(), editArea(page) === area, editRow(page), editWords(page), asksToLeave(page)], [['#workflows', `> ${editOf('mine')}`], true, ['Check', '(Save)', 'Back'], [`Saved ${labelOf('mine')}.`], false]);
    assert.deepEqual([filePage(page).querySelector('.title')!.textContent, filePage(page).querySelector('.crumbs')!.textContent, filePage(page).querySelector('.t2')!.children.map((part) => part.textContent), filePage(page).getAttribute('aria-label'), page.$('page-none').textContent, page.document.title],
      ['Edit Mine', 'Workflows›Edit Mine', ['app', 'Mine.'], 'Edit Mine', 'Workflows › Edit Mine', 'Edit Mine · Software Factory']);
    await editType(page, `${area.value}# more\n`);
    await editPress(page, 'save');
    assert.deepEqual(sentOf(ownPosts(page)[1]!), { id: 'mine', content: area.value, sha256: NEXT });
    await answerPost(page, refusedAs('workflow_file_conflict', 'Load it again.'), 409);
    assert.deepEqual([editWords(page), editRow(page)], [[KEPT], ['Check', '(Save)', 'Reload', 'Back']]);
    await editPress(page, 'back');
    await answerList(page);
    assert.ok(page.document.activeElement === list(page).querySelectorAll('a').find((node) => node.getAttribute('href') === hash));
    // The setup is free again.
    await goTo(page, hash);
    await answerList(page);
    assert.equal(nameInput(page).value, '');
  }
});

test('new workflow: left during a Save that creates the file, an open list is read again and the address stays; back before the answer the page becomes Edit; on another page nothing changes and the draft is gone', async () => {
  const saving = async (): Promise<Awaited<ReturnType<typeof openWithHistory>>> => {
    const opened = await setupWithHistory(NEW);
    await typeName(opened.page, 'mine');
    await editPress(opened.page, 'go');
    await editPress(opened.page, 'save');
    return opened;
  };
  const away = await saving();
  await goTo(away.page, '#workflows');
  await answerList(away.page);
  const [before, count] = [away.entries(), listReads(away.page).length];
  await answerPost(away.page, savedAs(NEXT));
  assert.deepEqual([listReads(away.page).length, away.entries(), away.page.location.hash], [count + 1, before, '#workflows']);
  await answerList(away.page, [{ workspace: 'app', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'mine', default: false, source: 'own' }] }]);
  assert.ok(list(away.page).textContent.includes('Mine'));
  assert.equal(asksToLeave(away.page), false);

  const back = await saving();
  await goTo(back.page, '#stats');
  await goTo(back.page, NEW);
  assert.deepEqual([editWords(back.page), editRow(back.page), editArea(back.page).readOnly], [['Saving…'], ['(Check)', '(Saving…)', '(Start over)', 'Back'], true]);
  await answerPost(back.page, savedAs(NEXT));
  assert.deepEqual([back.page.location.hash, editRow(back.page), filePage(back.page).querySelector('.title')!.textContent, listReads(back.page).length], [editOf('mine'), ['Check', '(Save)', 'Back'], 'Edit Mine', 1]);

  const other = await saving();
  await goTo(other.page, IMPORT);
  await answerList(other.page);
  await answerPost(other.page, savedAs(NEXT));
  assert.deepEqual([other.page.location.hash, startPart(other.page, 'choose') !== undefined, asksToLeave(other.page)], [IMPORT, true, false]);
  await goTo(other.page, NEW);
  assert.equal(fileBody(other.page), 'Reading the workflow names…');
});

test('new workflow: an unknown Save keeps the text, names "Start over" and not Reload and refuses further saves until it was clicked twice; the setup then reads the names again', async () => {
  for (const [answered, reason] of [[{ ok: true, result: {} }, 'The answer cannot be used (no digest in the answer)'], [null, 'The answer did not arrive']] as const) {
    const page = await beginNew('mine');
    await editPress(page, 'save');
    if (answered === null) {
      ownPosts(page)[0]!.respond(500, 'no JSON');
      await page.flush();
    } else {
      await answerPost(page, answered);
    }
    const [said, ...more] = editWords(page);
    assert.ok(said!.startsWith(reason) && said!.endsWith(': the file may or may not be saved. Start over discards this text and reads the names again.'), said);
    assert.deepEqual([more, editRow(page), editArea(page).value], [[], ['Check', '(Save)', 'Start over', 'Back'], stepsText('mine')]);
    await editType(page, `${stepsText('mine')}# more\n`);
    assert.deepEqual(editRow(page), ['Check', '(Save)', 'Start over', 'Back']);
    await goTo(page, '#stats');
    assert.equal(asksToLeave(page), true);
    await goTo(page, NEW);
    const count = listReads(page).length;
    await editPress(page, 'reload');
    assert.deepEqual([editArea(page).value, listReads(page).length], [`${stepsText('mine')}# more\n`, count]);
    await editPress(page, 'reload');
    assert.deepEqual([listReads(page).length, ownPosts(page).length, asksToLeave(page)], [count + 1, 1, false]);
  }
});

test('new workflow over the real files: a file that appeared after the setup refuses the name and keeps the text; "Change name" shows the old one, "Cancel" and Escape keep everything, a name that the list has is refused, and the new one renames the text and is saved by the next Save alone', async () => {
  await withOwn('appears', {}, async (world) => {
    for (const hash of [NEW, IMPORT]) {
      const [name, next] = hash === NEW ? ['mine', 'yours'] : ['theirs', 'ours'];
      const page = await openPage(hash, { TextDecoder });
      await world.settle(page);
      if (hash === NEW) {
        await typeName(page, name);
        await startWith(page, 'steps');
      } else {
        await chooseFile(page, `${name}.yaml`, stepsText(name));
      }
      await editPress(page, 'go');
      const text = `# first\n${stepsText(name)}# mine\n`;
      await editType(page, text);
      const taken = ownYaml(name, 'Theirs.');
      await world.put(`app/${name}`, taken);
      await editPress(page, 'save');
      await world.settle(page);
      assert.deepEqual([editWords(page), editRow(page), editArea(page).value, (await world.bytes(`app/${name}`)).toString('utf8')], [[TAKEN], ['Check', 'Save', 'Change name', 'Start over', 'Back'], text, taken]);
      for (const leave of ['cancel', 'Escape']) {
        await editPress(page, 'rename');
        assert.deepEqual([nameInput(page).value, page.document.activeElement === nameInput(page), editRow(page), editWords(page)], [name, true, ['Use this name', 'Cancel', '(Check)', '(Save)', 'Start over', 'Back'], []]);
        await typeName(page, 'never');
        if (leave === 'cancel') {
          await editPress(page, 'cancel');
        } else {
          page.key('Escape');
          await page.flush();
        }
        assert.deepEqual([editWords(page), editRow(page), editArea(page).value, page.document.activeElement?.dataset.wfe, page.location.hash], [[TAKEN], ['Check', 'Save', 'Change name', 'Start over', 'Back'], text, 'rename', hash], leave);
      }
      await editPress(page, 'rename');
      for (const [bad, message] of [[name, TAKEN], ['classic', TAKEN], ['Bad', BAD_NAME]] as const) {
        await typeName(page, bad);
        await editPress(page, 'go');
        await world.settle(page);
        assert.deepEqual([setupSays(page), page.document.activeElement === nameInput(page), editArea(page).value], [[`name: ${message}`], true, text], bad);
      }
      const area = editArea(page);
      area.setSelectionRange(text.length, text.length);
      await typeName(page, next);
      const posts = factoryPosts(page).length;
      await editPress(page, 'go');
      assert.deepEqual([setupSays(page), editRow(page)], [['status: Reading the workflow names…'], ['(Use this name)', 'Cancel', '(Check)', '(Save)', 'Start over', 'Back']]);
      await world.settle(page);
      const renamed = text.replace(`id: "${name}"`, `id: "${next}"`);
      assert.deepEqual([editArea(page) === area, area.value, filePage(page).querySelector('.wy-file h3')!.textContent, area.getAttribute('aria-label'), editRow(page), editWords(page), factoryPosts(page).length, page.document.activeElement?.dataset.wfe],
        [true, renamed, labelOf(next), labelOf(next), ['Check', 'Save', 'Start over', 'Back'], [], posts, 'save']);
      await editPress(page, 'save');
      assert.equal(sentOf(ownPosts(page).at(-1)!).sha256, null);
      await world.settle(page);
      assert.deepEqual([page.location.hash, editWords(page), (await world.bytes(`app/${next}`)).toString('utf8'), (await world.bytes(`app/${name}`)).toString('utf8')], [editOf(next), [`Saved ${labelOf(next)}.`], renamed, taken]);
    }
  });
});

test('new workflow over the real files: a name that the factory uses itself is refused by Check and by Save with the server\'s words and "Change name", and the next name is saved', async () => {
  await withOwn('factory-id', {}, async (world) => {
    for (const [ask, next] of [['check', 'one'], ['save', 'two']] as const) {
      const page = await openPage(NEW);
      await world.settle(page);
      await typeName(page, 'shared');
      await startWith(page, 'steps');
      await editPress(page, 'go');
      await editPress(page, ask);
      await world.settle(page);
      assert.deepEqual([editWords(page), editRow(page), editArea(page).value], [[FACTORY_ID], ['Check', 'Save', 'Change name', 'Start over', 'Back'], stepsText('shared')], ask);
      await editPress(page, 'rename');
      await editPress(page, 'cancel');
      assert.deepEqual([editWords(page), editArea(page).value], [[FACTORY_ID], stepsText('shared')]);
      await editPress(page, 'rename');
      await typeName(page, next);
      filePage(page).querySelector('form')!.dispatch('submit');
      await world.settle(page);
      await editPress(page, 'save');
      assert.deepEqual(sentOf(ownPosts(page).at(-1)!), { id: next, content: stepsText(next), sha256: null });
      await world.settle(page);
      assert.deepEqual([page.location.hash, (await world.bytes(`app/${next}`)).toString('utf8')], [editOf(next), stepsText(next)]);
    }
  });
});

test('new workflow over the real files: a link that appeared under the name after the setup is refused by Check and by Save with the server\'s words and "Change name", with the text kept; the next name is saved and the link stays; a Check after the link is gone takes the words away', async () => {
  await withOwn('unsafe', {}, async (world) => {
    const theirs = join(world.configRoot, 'theirs.yaml');
    const target = ownYaml('mine', 'Theirs.');
    await writeFile(theirs, target);
    for (const [hash, ask, put] of [[NEW, 'save', symlink], [IMPORT, 'save', link], [NEW, 'check', symlink]] as const) {
      const [name, next] = [`mine-${put.name}-${ask}`, `next-${put.name}-${ask}`];
      const place = join(world.configRoot, 'workflows', 'app', `${name}.yaml`);
      const page = await openPage(hash, { TextDecoder });
      await world.settle(page);
      if (hash === NEW) {
        await typeName(page, name);
        await startWith(page, 'steps');
      } else {
        await chooseFile(page, `${name}.yaml`, stepsText(name));
      }
      await editPress(page, 'go');
      const text = `${stepsText(name)}# mine\n`;
      await editType(page, text);
      await put(theirs, place);
      const refused = async (): Promise<void> => {
        await editPress(page, ask);
        await world.settle(page);
        assert.deepEqual([editWords(page), editRow(page), editArea(page).value, page.location.hash], [[UNSAFE], ['Check', 'Save', 'Change name', 'Start over', 'Back'], text, hash], name);
      };
      await refused();
      if (ask === 'check') {
        await rm(place);
        await editPress(page, 'check');
        await world.settle(page);
        assert.deepEqual([editWords(page), editRow(page)], [['The draft passes its checks.'], ['Check', 'Save', 'Start over', 'Back']]);
        await put(theirs, place);
        await refused();
      }
      await editPress(page, 'rename');
      await typeName(page, next);
      await editPress(page, 'go');
      await world.settle(page);
      await editPress(page, 'save');
      const renamed = text.replace(`id: "${name}"`, `id: "${next}"`);
      assert.deepEqual(sentOf(ownPosts(page).at(-1)!), { id: next, content: renamed, sha256: null });
      await world.settle(page);
      assert.deepEqual([page.location.hash, editWords(page), (await world.bytes(`app/${next}`)).toString('utf8'), (await readFile(place)).toString('utf8')], [editOf(next), [`Saved ${labelOf(next)}.`], renamed, target]);
    }
  });
});

test('new workflow: "Change name" says when the names cannot be read and offers Retry with the text and the name kept; an answer after Cancel or after the page was left renames nothing', async () => {
  const page = await beginNew('mine');
  await editPress(page, 'save');
  await answerPost(page, refusedAs('workflow_file_conflict', 'Load it again.'), 409);
  await editPress(page, 'rename');
  await typeName(page, 'yours');
  await editPress(page, 'go');
  listReads(page).at(-1)!.respond(500, { ok: false });
  await page.flush();
  assert.deepEqual([setupSays(page), nameInput(page).value, editRow(page), page.document.activeElement?.dataset.wfe], [['status: Workflow names could not be read.'], 'yours', ['Use this name', 'Retry', 'Cancel', '(Check)', '(Save)', 'Start over', 'Back'], 'retry']);
  await editPress(page, 'retry');
  await editPress(page, 'cancel');
  await answerList(page);
  assert.deepEqual([editArea(page).value, editWords(page), filePage(page).querySelector('form')], [stepsText('mine'), [TAKEN], null]);
  await editPress(page, 'rename');
  await typeName(page, 'yours');
  await editPress(page, 'go');
  await goTo(page, '#stats');
  await goTo(page, NEW);
  await answerList(page);
  assert.deepEqual([editArea(page).value, editWords(page), editRow(page)], [stepsText('mine'), [TAKEN], ['Check', 'Save', 'Change name', 'Start over', 'Back']]);
});

test('new workflow: a name under which this tab holds an unsaved text of Edit is refused in New, in Import, at "Change name" and right before Save sends, also after an unknown Save; one that arises during the Save stays with the conflict of Edit; no text is lost', async () => {
  const mine = `${SAVED}# mine\n`;
  const withoutIt = [{ workspace: 'app', rows: [CLASSIC_ROW] }, LISTED[1]!];
  // The text of Edit, unsaved or with a Save that got no answer.
  const holdEdit = async (page: Page, unknown = false): Promise<void> => {
    await goTo(page, EDIT);
    await answerFile(page, ownFile());
    await editType(page, mine);
    if (unknown) {
      await editPress(page, 'save');
      await answerPost(page, { ok: true, result: {} });
    }
  };
  const keeps = async (page: Page): Promise<void> => {
    await goTo(page, EDIT);
    assert.equal(editArea(page).value, mine);
  };
  for (const unknown of [false, true]) {
    const page = await openPage('#stats', { TextDecoder });
    await holdEdit(page, unknown);
    for (const hash of [NEW, IMPORT]) {
      await goTo(page, hash);
      await answerList(page, withoutIt);
      await (hash === IMPORT ? chooseFile(page, 'broken.yaml', stepsText('broken')) : typeName(page, 'broken'));
      await editPress(page, 'go');
      assert.deepEqual([setupSays(page), filePage(page).querySelector('textarea')], [[`name: ${IN_TAB}`], null], hash);
    }
    await typeName(page, 'free');
    await editPress(page, 'go');
    await editPress(page, 'save');
    await answerPost(page, refusedAs('workflow_file_conflict', 'Load it again.'), 409);
    await editPress(page, 'rename');
    await typeName(page, 'broken');
    await editPress(page, 'go');
    await answerList(page, withoutIt);
    assert.deepEqual([setupSays(page), editArea(page).value], [[`name: ${IN_TAB}`], stepsText('broken')]);
    await keeps(page);
    // The same name in the other workspace is free.
    await goTo(page, '#workflows?ws=web&mode=new');
    await answerList(page, withoutIt);
    await typeName(page, 'broken');
    await editPress(page, 'go');
    assert.equal(filePage(page).querySelector('.wy-file h3')!.textContent, 'workflows/web/broken.yaml');
  }

  // It arises after the setup and before Save, which sends nothing.
  const before = await openPage(NEW);
  await answerList(before, withoutIt);
  await typeName(before, 'broken');
  await editPress(before, 'go');
  await holdEdit(before);
  await goTo(before, NEW);
  await editPress(before, 'save');
  assert.deepEqual([ownPosts(before).length, editWords(before), editRow(before), editArea(before).value], [0, [IN_TAB], ['Check', 'Save', 'Change name', 'Start over', 'Back'], DEFAULT_TEXT]);
  await keeps(before);

  // And during the Save: the file is there, and the page shows the text of Edit.
  const during = await openPage(NEW);
  await answerList(during, withoutIt);
  await typeName(during, 'broken');
  await editPress(during, 'go');
  await editPress(during, 'save');
  const [creation] = ownPosts(during);
  await holdEdit(during);
  await goTo(during, NEW);
  await answerPost(during, savedAs(NEXT), 200, creation);
  assert.deepEqual([during.location.hash, editArea(during).value, editWords(during), editRow(during), asksToLeave(during)], [EDIT, mine, [KEPT], ['Check', '(Save)', 'Reload', 'Back'], true]);
  await editPress(during, 'reload');
  await editPress(during, 'reload');
  await answerFile(during, ownFile({ saved_text: extendsText('classic'), saved_sha256: NEXT }));
  assert.equal(editArea(during).value, extendsText('classic'));

  // The text of Edit is on the screen, or on none, when the creation is confirmed: the page and the history
  // stay, and Edit holds its Save at once.
  for (const stay of [true, false]) {
    const { page: away, entries } = await openWithHistory(NEW);
    await answerList(away, withoutIt);
    await typeName(away, 'broken');
    await editPress(away, 'go');
    await editPress(away, 'save');
    const [pending] = ownPosts(away);
    await holdEdit(away);
    const area = editArea(away);
    if (!stay) {
      await goTo(away, '#stats');
    }
    const before = entries();
    await answerPost(away, savedAs(NEXT), 200, pending);
    assert.deepEqual([entries(), away.location.hash, asksToLeave(away)], [before, stay ? EDIT : '#stats', true]);
    if (stay) {
      assert.ok(editArea(away) === area);
    } else {
      await goTo(away, EDIT);
    }
    assert.deepEqual([editArea(away).value, editWords(away), editRow(away)], [mine, [KEPT], ['Check', '(Save)', 'Reload', 'Back']], String(stay));
    await editType(away, `${mine}# more\n`);
    await editPress(away, 'save');
    assert.deepEqual([ownPosts(away).length, editWords(away)], [1, [KEPT]]);
    await goTo(away, NEW);
    assert.equal(fileBody(away), 'Reading the workflow names…');
  }

  // A Save of Edit that was under way knew the file when the server confirms it: no conflict is left.
  const both = await openPage(NEW);
  await answerList(both, withoutIt);
  await typeName(both, 'broken');
  await editPress(both, 'go');
  await editPress(both, 'save');
  const [first] = ownPosts(both);
  await holdEdit(both);
  await editPress(both, 'save');
  await answerPost(both, savedAs(DIGEST), 200, first);
  assert.deepEqual(editWords(both), [KEPT, 'Saving…']);
  await answerPost(both, savedAs(NEXT));
  assert.deepEqual([editWords(both), editRow(both), editArea(both).value, asksToLeave(both)], [[`Saved ${OWN_LABEL}.`], ['Check', '(Save)', 'Back'], mine, false]);
});

// ---------- Make default on the page Workflows (workflow-default.js) ----------

const inList = (page: Page, key: string): FakeElement | undefined => list(page).querySelectorAll('[data-wfl]').find((node) => node.dataset.wfl === key);
const listFocus = (page: Page): string | undefined => page.document.activeElement?.dataset.wfl ?? page.document.activeElement?.textContent;
// An action in the menu More is pressed there, after More.
async function pressRow(page: Page, key: string): Promise<void> {
  const node = inList(page, key);
  assert.ok(node !== undefined, `the list has ${key}`);
  if (node.closest('[hidden]') !== null) {
    node.closest('.wfl-more')!.querySelector('button')!.click();
  }
  assert.equal(node.closest('[hidden]'), null, `${key} is in sight`);
  node.click();
  await page.flush();
}
// The row that an element of the list stands under, by the name of the workflow, with its mark in that
// workspace: the line of a workspace has the name above it.
function rowOver(node: FakeElement): string {
  const items = node.closest('li')!.parentNode!.children as FakeElement[];
  const row = items.slice(0, items.indexOf(node.closest('li')!)).findLast((item) => item.classList.contains('wfl-row'));
  const entry = row?.closest('.wfl-entry')?.querySelector('b');
  return row === undefined ? 'no row' : entry == null ? row.querySelector('b')!.textContent : `${entry.textContent}${row.querySelector('.nt-default') === null ? '' : ' default'}`;
}
const shownIn = (node: FakeElement, selector: string): FakeElement[] => node.querySelectorAll(selector).filter((each) => !each.hidden);
const controlsOf = (node: FakeElement): string[] => shownIn(node, 'button, a').map((each) => (each.disabled || each.getAttribute('aria-disabled') === 'true' ? `(${each.textContent})` : each.textContent));
const theQuestion = (page: Page): FakeElement | null => list(page).querySelector('.wfl-ask');
// The open question: its row, what it says of the read, and its controls.
const questionSays = (page: Page): unknown[] | null => {
  const node = theQuestion(page);
  return node === null ? null : [rowOver(node), shownIn(node, '.err-text, .muted, .nt-err').map((each) => each.textContent).filter((text) => text !== ''), controlsOf(node)];
};
// What stands under rows besides the question: the row, the words and the controls.
const listNotes = (page: Page): unknown[] => list(page).querySelectorAll('.wfl-note').map((note) => [rowOver(note), note.querySelector('[role]')!.textContent, ...controlsOf(note)]);
const defaultPosts = (page: Page): FetchRequest[] => page.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/workflow-overlay/default'));
const postedDefaults = (page: Page): unknown[] => defaultPosts(page).map(({ path, body }) => [path.split('/')[2], JSON.parse(body!)]);
// The settings of app with my_review as the default, as the list has it.
const REVIEW = { ...appSelection(), own_file: 'workflows/app/my_review.yaml' };
const REVIEWED = 'schema_version: 1\nextends: my_review\n';
async function answerRequest(page: Page, request: FetchRequest, body: unknown, status = 200): Promise<void> {
  request.respond(status, body);
  await page.flush();
}
const changedTo = (id: string, previous_extends: string, sha256 = NEXT) => ({ ok: true, result: { id, sha256, previous_extends } });
const SETTINGS_CHANGED = 'The settings changed meanwhile. Reload the workflows and choose again.';
const DEFAULT_UNKNOWN = 'The default may have changed. Reload the workflows before trying again.';
// The list as it is once this workflow of app is the default.
const listedWith = (id: string) => [{ workspace: 'app', rows: LISTED[0]!.rows.map((row) => ({ ...row, default: row.id === id })) }, LISTED[1]!];
// The list with app and web, web with a second workflow too, and the question of Classic in app open with its read answered.
const NOTED = [{ workspace: 'app', rows: [...LISTED[0]!.rows, { ...CLASSIC_ROW, id: 'quick', default: false, source: 'own' }] }, { workspace: 'web', rows: [CLASSIC_ROW, { ...CLASSIC_ROW, id: 'notes', default: false, source: 'own' }] }];
async function openAsked(workspaces: unknown = LISTED): Promise<Page> {
  const page = await openList();
  await answerList(page, workspaces);
  await askClassic(page);
  return page;
}
async function askClassic(page: Page): Promise<void> {
  await pressRow(page, 'default app classic');
  await answerRequest(page, overlayReads(page).at(-1)!, fileOf(REVIEWED, REVIEW));
  assert.deepEqual(questionSays(page), ['Classic', [], ['Make default', 'Cancel']]);
}

test('make default: the question stands under its row with its effect and has the focus; it can be confirmed once the settings were read; another row takes it over, and Cancel, Escape, a filter without the row and leaving close it, with the focus back on the row\'s action', async () => {
  const page = await openList();
  await answerList(page, [{ workspace: 'app', rows: [{ ...CLASSIC_ROW, default: false, follows_shared: true }, ...LISTED[0]!.rows.slice(1), { ...CLASSIC_ROW, id: 'quick', default: false, source: 'own' }] }, LISTED[1]!]);
  assert.deepEqual(list(page).querySelectorAll('button').map((node) => node.dataset.wfl).filter((key) => key?.startsWith('default ')), ['default app quick', 'default app classic']);
  await pressRow(page, 'default app classic');
  const node = theQuestion(page)!;
  const title = node.querySelector('b')!;
  assert.deepEqual([node.getAttribute('role'), node.getAttribute('aria-labelledby') === title.id, title.textContent, page.document.activeElement === node], ['group', true, 'Make Classic the default of app?', true]);
  assert.deepEqual(node.querySelectorAll('p').slice(0, 2).map((each) => each.textContent), [
    'New ticket opens with it chosen, and this workspace’s settings then apply to it. Tasks that name no workflow and have not started use it, after a new plan check where they need one. Running jobs keep their steps.',
    'It follows the settings for all workspaces.',
  ]);
  assert.deepEqual([questionSays(page), overlayReads(page).length], [['Classic', ['Reading workflow settings…'], ['(Make default)', 'Cancel']], 1]);
  inList(page, 'confirm app classic')!.click();
  assert.equal(defaultPosts(page).length, 0);
  const [first] = overlayReads(page);

  // Another row takes the question over, and the answer for the first one is dropped.
  await pressRow(page, 'default app quick');
  assert.deepEqual([list(page).querySelectorAll('.wfl-ask').length, theQuestion(page)!.querySelector('b')!.textContent, listFocus(page)], [1, 'Make Quick the default of app?', 'ask app quick']);
  assert.ok(!theQuestion(page)!.textContent.includes('It follows'));
  await answerRequest(page, first!, fileOf(REVIEWED, REVIEW));
  assert.deepEqual(questionSays(page), ['Quick', ['Reading workflow settings…'], ['(Make default)', 'Cancel']]);
  await answerRequest(page, overlayReads(page)[1]!, fileOf(REVIEWED, REVIEW));
  assert.deepEqual([questionSays(page), listFocus(page)], [['Quick', [], ['Make default', 'Cancel']], 'ask app quick']);

  await pressRow(page, 'cancel app quick');
  assert.deepEqual([theQuestion(page), listFocus(page), page.location.hash], [null, 'more app quick', '#workflows']);
  await pressRow(page, 'default app classic');
  page.key('Escape');
  await page.flush();
  assert.deepEqual([theQuestion(page), listFocus(page), page.location.hash], [null, 'more app classic', '#workflows']);
  await answerRequest(page, overlayReads(page).at(-1)!, fileOf(REVIEWED, REVIEW));
  assert.deepEqual([theQuestion(page), defaultPosts(page).length], [null, 0]);

  // The filter keeps it with its row and closes it without.
  await pressRow(page, 'default app classic');
  await filterTo(page, 'app');
  assert.equal(theQuestion(page)!.querySelector('b')!.textContent, 'Make Classic the default of app?');
  await filterTo(page, 'web');
  await filterTo(page, '');
  assert.equal(theQuestion(page), null);
  // The next Escape is the page's.
  await pressRow(page, 'default app classic');
  await goTo(page, '#stats');
  await answerRequest(page, overlayReads(page).at(-1)!, fileOf(REVIEWED, REVIEW));
  await goTo(page, '#workflows');
  await answerList(page);
  assert.equal(theQuestion(page), null);
  page.key('Escape');
  assert.equal(page.location.hash, '#board');
});

test('make default: settings that cannot be read, do not pass or name another default than the list each say so in the question and leave nothing to confirm; Reload closes it and reads the list, and a new question can', async () => {
  const page = await openList();
  await answerList(page);
  await pressRow(page, 'default app classic');
  const says = (...words: string[]): unknown[] => ['Classic', words, ['(Make default)', ...(words.length === 1 ? ['Try again'] : ['Default workflow in app']), 'Cancel']];
  const blocked = (): void => {
    inList(page, 'confirm app classic')!.click();
    assert.equal(defaultPosts(page).length, 0);
  };
  const unreadable = [
    { ...fileOf(REVIEWED, REVIEW), check: null }, { ...fileOf(REVIEWED, REVIEW), sha256: 'A'.repeat(64) }, { ...fileOf(REVIEWED, REVIEW), sha256: null }, { ...fileOf(null, REVIEW), sha256: DIGEST }, fileOf(REVIEWED, webSelection()), {}, 'no JSON', null,
    { ...fileOf(REVIEWED, REVIEW), sha256: [DIGEST] },
    // A default that is none: my_review is the one of the list, so that only its form is at fault.
    ...[null, '', 7, ['workflows/app/my_review.yaml'], 'my_review', 'workflows/app/my_review', 'workflows/web/my_review.yaml', 'workflows/app/My review.yaml'].map((own_file) => fileOf(REVIEWED, { ...REVIEW, own_file })),
    ...[undefined, null, '', ['my_review'], 'My review', 'shared'].map((template_id) => fileOf(REVIEWED, { ...appSelection(), template_id })),
  ];
  for (const answered of unreadable) {
    await answerRequest(page, overlayReads(page).at(-1)!, answered);
    assert.deepEqual(questionSays(page), says('Workflow settings could not be read.'), JSON.stringify(answered).slice(0, 200));
    blocked();
    inList(page, 'reread app classic')!.focus();
    await pressRow(page, 'reread app classic');
    // The focus of a control that went is on the question.
    assert.deepEqual([questionSays(page), listFocus(page)], [['Classic', ['Reading workflow settings…'], ['(Make default)', 'Cancel']], 'ask app classic']);
  }
  await answerRequest(page, overlayReads(page).at(-1)!, refusedAs('overlay_unsafe', 'A link.'), 409);
  assert.deepEqual(questionSays(page), says('Workflow settings could not be read.'));
  await pressRow(page, 'reread app classic');
  overlayReads(page).at(-1)!.fail();
  await page.flush();
  assert.deepEqual(questionSays(page), says('Workflow settings could not be read.'));
  await pressRow(page, 'reread app classic');
  // An answer that does not come within the editor's wait.
  page.tick(60_000);
  await page.flush();
  assert.deepEqual(questionSays(page), says('Workflow settings could not be read.'));

  for (const [at, fault] of [[{ line: 4, column: 3 }, 'Line 4, column 3: Unknown template step.'], [{ line: 4 }, 'Line 4: Unknown template step.'], [{}, 'Unknown template step.']] as const) {
    await pressRow(page, 'cancel app classic');
    await pressRow(page, 'default app classic');
    await answerRequest(page, overlayReads(page).at(-1)!, { content: REVIEWED, sha256: DIGEST, check: refused('Unknown template step.', at).result });
    assert.deepEqual(questionSays(page), says('Workflow settings could not be read.', fault));
    assert.equal(inList(page, 'repair app classic')!.getAttribute('href'), '#workflow?ws=app&view=yaml');
    blocked();
  }

  // Another default than the list has, by the file's name and by the template.
  for (const other of [appSelection(), { ...appSelection(), own_file: 'workflows/app/quick.yaml' }]) {
    await pressRow(page, 'cancel app classic');
    await pressRow(page, 'default app classic');
    await answerRequest(page, overlayReads(page).at(-1)!, fileOf(REVIEWED, other));
    assert.deepEqual(questionSays(page), ['Classic', ['The default changed. Reload the workflows and choose again.'], ['(Make default)', 'Reload', 'Cancel']]);
    blocked();
  }
  const count = listReads(page).length;
  await pressRow(page, 'reload app classic');
  assert.deepEqual([theQuestion(page), listReads(page).length, listStatus(page), listFocus(page)], [null, count + 1, 'Reading workflows…', 'more app classic']);
  // The rows of before stay, and nothing starts from them.
  await pressRow(page, 'default app classic');
  assert.equal(theQuestion(page), null);
  await answerList(page);
  // The action that did nothing is still in sight in its menu.
  assert.deepEqual([listStatus(page), listFocus(page)], [null, 'default app classic']);
  await askClassic(page);
  await pressRow(page, 'confirm app classic');
  assert.deepEqual(postedDefaults(page), [['app', { id: 'classic', sha256: DIGEST }]]);
});

test('make default: a confirmed change sends one write over the digest, says so under the new default with Undo, reads the list again and keeps the focus in the row; Undo sends the former value once and leaves no further Undo', async () => {
  const page = await openAsked();
  const confirm = inList(page, 'confirm app classic')!;
  confirm.click();
  confirm.click();
  await page.flush();
  assert.deepEqual([theQuestion(page), postedDefaults(page), listNotes(page), listFocus(page)], [null, [['app', { id: 'classic', sha256: DIGEST }]], [['Classic', 'Saving default workflow…']], 'more app classic']);
  assert.equal(inList(page, 'default app classic')!.getAttribute('aria-disabled'), 'true');
  await pressRow(page, 'default app classic');
  assert.deepEqual([theQuestion(page), overlayReads(page).length], [null, 1]);
  await answerRequest(page, defaultPosts(page)[0]!, changedTo('classic', 'my_review'));
  const done = ['Classic', 'Classic is now the default of app.', 'Undo'];
  assert.deepEqual([listNotes(page), listReads(page).length, listStatus(page), listFocus(page)], [[done], 2, null, 'default app classic']);
  await answerList(page, listedWith('classic'));
  // The action is gone, and the name leads to the settings of the workspace.
  assert.deepEqual([listNotes(page), listFocus(page), inList(page, 'default app my_review') !== undefined], [[['Classic default', ...done.slice(1)]], 'settings app classic', true]);

  inList(page, 'undo app classic')!.focus();
  const undo = inList(page, 'undo app classic')!;
  undo.click();
  undo.click();
  await page.flush();
  assert.deepEqual([postedDefaults(page).slice(1), listNotes(page), listFocus(page)], [[['app', { extends: 'my_review', sha256: NEXT }]], [['Classic default', 'Saving default workflow…']], 'settings app classic']);
  await answerRequest(page, defaultPosts(page)[1]!, changedTo('my_review', 'classic', DIGEST));
  // A control that the person moved to keeps the focus.
  inList(page, 'ticket web classic')!.focus();
  await answerList(page);
  assert.deepEqual([listNotes(page), listFocus(page), listReads(page).length], [[['My review default', 'My review is now the default of app.']], 'ticket web classic', 3]);
  // Told once, it is gone on the next visit.
  await goTo(page, '#stats');
  await goTo(page, '#workflows');
  await answerList(page);
  assert.deepEqual(listNotes(page), []);
});

test('make default: only the last confirmed change has Undo, in whatever workspace; a refused Undo takes it away and shows the reason; no read of the list does, and an Undo over settings that changed since meets the conflict', async () => {
  const page = await openAsked(NOTED);
  await pressRow(page, 'confirm app classic');
  await answerRequest(page, defaultPosts(page)[0]!, changedTo('classic', 'my_review'));
  await answerList(page, [listedWith('classic')[0], NOTED[1]]);
  await pressRow(page, 'default web notes');
  await answerRequest(page, overlayReads(page, 'web')[0]!, fileOf(null, webSelection()));
  // The earlier one stays while the new write can still be refused.
  await pressRow(page, 'confirm web notes');
  assert.deepEqual([listNotes(page), postedDefaults(page)[1]], [[['Notes', 'Saving default workflow…'], ['Classic default', 'Classic is now the default of app.', '(Undo)']], ['web', { id: 'notes', sha256: null }]]);
  await pressRow(page, 'undo app classic');
  assert.equal(defaultPosts(page).length, 2);
  await answerRequest(page, defaultPosts(page)[1]!, changedTo('notes', 'shared'));
  const both = [listedWith('classic')[0], { workspace: 'web', rows: NOTED[1]!.rows.map((row) => ({ ...row, default: row.id === 'notes' })) }];
  await answerList(page, both);
  assert.deepEqual(listNotes(page), [['Notes default', 'Notes is now the default of web.', 'Undo']]);
  await pressRow(page, 'undo web notes');
  assert.deepEqual(postedDefaults(page)[2], ['web', { extends: 'shared', sha256: NEXT }]);
  await answerRequest(page, defaultPosts(page)[2]!, refusedAs('overlay_invalid', 'workflows/_shared.yaml:4:3: Unknown template step.'), 400);
  assert.deepEqual([listNotes(page), inList(page, 'repair web notes')!.getAttribute('href'), listReads(page).length], [[['Notes default', 'workflows/_shared.yaml:4:3: Unknown template step.', 'Notes in web']], '#workflow?ws=web&view=yaml', 3]);
  // A refusal holds nothing, and a fault that is not one of the settings has no link to them.
  await pressRow(page, 'default web classic');
  assert.deepEqual(listNotes(page), []);
  await answerRequest(page, overlayReads(page, 'web').at(-1)!, fileOf(REVIEWED, { ...webSelection(), own_file: 'workflows/web/notes.yaml' }));
  await pressRow(page, 'confirm web classic');
  await answerRequest(page, defaultPosts(page)[3]!, refusedAs('update_in_progress', 'The factory is being updated.'), 409);
  assert.deepEqual([listNotes(page), listFocus(page)], [[['Classic', 'The factory is being updated.']], 'more web classic']);

  // Lists without any default, without the workspace, without its rows and with another writer's default.
  const other = await openAsked();
  await pressRow(other, 'confirm app classic');
  await answerRequest(other, defaultPosts(other)[0]!, changedTo('classic', 'my_review'));
  await answerList(other, listedWith('none'));
  assert.deepEqual(listNotes(other), [['Classic', 'Classic is now the default of app.', 'Undo']]);
  for (const [listed, row] of [[[LISTED[1]], 'no row'], [[], 'no row'], [[{ workspace: 'app', rows: null }, LISTED[1]], 'no row'], [LISTED, 'Classic']] as const) {
    await goTo(other, '#stats');
    await goTo(other, '#workflows');
    await answerList(other, listed);
    assert.deepEqual(listNotes(other), [[row, 'Classic is now the default of app.', 'Undo']], JSON.stringify(listed).slice(0, 100));
  }
  await pressRow(other, 'undo app classic');
  assert.deepEqual(postedDefaults(other)[1], ['app', { extends: 'my_review', sha256: NEXT }]);
  await answerRequest(other, defaultPosts(other)[1]!, CHANGED, 409);
  assert.deepEqual(listNotes(other), [['Classic', SETTINGS_CHANGED, 'Reload']]);
});

test('make default: a receipt that is not one to this write, of a row or of Undo, counts as an unknown outcome', async () => {
  const receipt = (changes: object): unknown => ({ ok: true, result: { id: 'classic', sha256: NEXT, previous_extends: 'my_review', ...changes } });
  for (const changes of [
    { previous_extends: '' }, { previous_extends: null }, { previous_extends: 'My review' }, { previous_extends: ['my_review'] }, { sha256: [NEXT] }, { sha256: NEXT.toUpperCase().replace(/^./, 'A') }, { sha256: null }, { id: ['classic'] }, { id: '' },
  ]) {
    const page = await openAsked();
    await pressRow(page, 'confirm app classic');
    await answerRequest(page, defaultPosts(page)[0]!, receipt(changes));
    assert.deepEqual(listNotes(page), [['Classic', DEFAULT_UNKNOWN, 'Reload']], JSON.stringify(changes));
  }
  // Undo knows the workflow that it brings back, unless that is the one of the shared settings.
  for (const [previous, changes, confirmed] of [
    ['my_review', { id: 'my_review' }, 'My review'], ['my_review', { id: 'quick' }, null], ['my_review', { id: 'classic' }, null], ['my_review', { id: 'my_review', previous_extends: '' }, null],
    ['shared', { id: 'my_review' }, 'My review'], ['shared', { id: 'shared' }, null], ['shared', { id: 'My review' }, null],
  ] as const) {
    const page = await openAsked();
    await pressRow(page, 'confirm app classic');
    await answerRequest(page, defaultPosts(page)[0]!, changedTo('classic', previous));
    await answerList(page, listedWith('classic'));
    await pressRow(page, 'undo app classic');
    assert.deepEqual(postedDefaults(page)[1], ['app', { extends: previous, sha256: NEXT }]);
    await answerRequest(page, defaultPosts(page)[1]!, receipt({ previous_extends: 'classic', ...changes }));
    const said = confirmed === null ? ['Classic default', DEFAULT_UNKNOWN, 'Reload'] : [confirmed, `${confirmed} is now the default of app.`];
    assert.deepEqual(listNotes(page), [said], JSON.stringify([previous, changes]));
  }
});

test('make default: a Reload whose list leaves the workspace of the write out keeps the hold and the button, and no other workspace sends a write', async () => {
  for (const [text, status, body] of [[SETTINGS_CHANGED, 409, CHANGED], [DEFAULT_UNKNOWN, 200, {}]] as const) {
    const page = await openAsked(NOTED);
    await pressRow(page, 'confirm app classic');
    await answerRequest(page, defaultPosts(page)[0]!, body, status);
    for (const left of [[NOTED[1]], [], [NOTED[1]]]) {
      inList(page, 'reload app classic')!.focus();
      await pressRow(page, 'reload app classic');
      await answerList(page, left);
      assert.deepEqual([listNotes(page), listFocus(page)], [[['no row', text, 'Reload']], 'reload app classic']);
    }
    await pressRow(page, 'default web notes');
    assert.deepEqual([listNotes(page), theQuestion(page), overlayReads(page, 'web').length, defaultPosts(page).length], [[['Notes', text, 'Reload']], null, 0, 1]);
    // The rows of app end it.
    await pressRow(page, 'reload web notes');
    await answerList(page, NOTED);
    assert.deepEqual(listNotes(page), []);
    await askClassic(page);
    await pressRow(page, 'confirm app classic');
    assert.equal(defaultPosts(page).length, 2);
  }
});

test('make default: after a conflict and after an unknown outcome no row, workspace or Undo sends anything until a person had the list read again with the rows of that workspace; a failed Reload and one without them keep Reload', async () => {
  const unknown: Array<(page: Page, request: FetchRequest) => unknown> = [
    (_page, request) => request.respond(500, refusedAs('internal_error', 'x')), (_page, request) => request.fail(), (page) => page.tick(60_000), (_page, request) => request.respond(200, 'no JSON'), (_page, request) => request.respond(200, changedTo('quick', 'my_review')),
    (_page, request) => request.respond(200, changedTo('classic', 'my_review', 'short')), (_page, request) => request.respond(200, { ok: true, result: { id: 'classic', sha256: NEXT } }),
  ];
  for (const [text, reply] of [[SETTINGS_CHANGED, (_page: Page, request: FetchRequest) => request.respond(409, CHANGED)] as const, ...unknown.map((each) => [DEFAULT_UNKNOWN, each] as const)]) {
    const page = await openList();
    await answerList(page, NOTED);
    // An Undo of web is there.
    await pressRow(page, 'default web notes');
    await answerRequest(page, overlayReads(page, 'web')[0]!, fileOf(null, webSelection()));
    await pressRow(page, 'confirm web notes');
    await answerRequest(page, defaultPosts(page)[0]!, changedTo('notes', 'classic'));
    const now = [NOTED[0]!, { workspace: 'web', rows: NOTED[1]!.rows.map((row) => ({ ...row, default: row.id === 'notes' })) }];
    await answerList(page, now);
    await askClassic(page);
    await pressRow(page, 'confirm app classic');
    reply(page, defaultPosts(page)[1]!);
    await page.flush();
    const held = (row: string, off = false): unknown[] => [[row, text, off ? '(Reload)' : 'Reload']];
    assert.deepEqual([listNotes(page), listReads(page).length], [held('Classic'), 2], text);
    assert.equal(inList(page, 'undo web notes'), undefined);

    // Another row, another workspace: the words move there and nothing is read or sent.
    const requests = page.requests.length;
    for (const [workspace, id, row] of [['app', 'quick', 'Quick'], ['web', 'classic', 'Classic'], ['app', 'classic', 'Classic']] as const) {
      await pressRow(page, `default ${workspace} ${id}`);
      assert.deepEqual([listNotes(page), theQuestion(page), page.requests.length, inList(page, `reload ${workspace} ${id}`) !== undefined], [held(row), null, requests, true]);
    }
    // A visit reads the list by itself, which is no Reload.
    await goTo(page, '#stats');
    await goTo(page, '#workflows');
    await answerList(page, now);
    assert.deepEqual(listNotes(page), held('Classic'));
    await registered(page, 'app', 'web', 'more');
    await answerList(page, [...now, { workspace: 'more', rows: [] }]);
    assert.deepEqual(listNotes(page), held('Classic'));

    // A Reload that fails, then one without the rows of app.
    await pressRow(page, 'reload app classic');
    assert.deepEqual([listNotes(page), listStatus(page)], [held('Classic', true), 'Reading workflows…']);
    listReads(page).at(-1)!.respond(500, '');
    await page.flush();
    assert.deepEqual([listNotes(page), listStatus(page), inList(page, 'again') !== undefined], [held('no row'), 'Workflows could not be read.', true]);
    await pressRow(page, 'again');
    await answerList(page, [{ workspace: 'app', rows: null }, now[1]!, { workspace: 'more', rows: [] }]);
    assert.deepEqual(listNotes(page), held('no row'));
    await pressRow(page, 'default web classic');
    assert.deepEqual([listNotes(page), defaultPosts(page).length, overlayReads(page, 'web').length], [held('Classic'), 2, 1]);

    await pressRow(page, 'reload web classic');
    // One more workspace during the read: the read that takes its place is still the one asked for.
    await registered(page, 'app', 'web');
    await answerList(page, now);
    assert.deepEqual([listNotes(page), defaultPosts(page).length], [[], 2]);
    await askClassic(page);
    await pressRow(page, 'confirm app classic');
    assert.equal(defaultPosts(page).length, 3);
  }
});

test('make default: a page that is left during the write sends nothing more and is not called back; a visit before the reply shows it saving, one after it the receipt or the words that ask for Reload', async () => {
  const leave = async (): Promise<Page> => {
    const page = await openAsked();
    await pressRow(page, 'confirm app classic');
    await goTo(page, '#stats');
    return page;
  };
  // Back before the reply, during the read of the visit: the reply asks for a newer one.
  const before = await leave();
  await goTo(before, '#workflows');
  const early = listReads(before).at(-1)!;
  await answerRequest(before, defaultPosts(before)[0]!, changedTo('classic', 'my_review'));
  assert.equal(listReads(before).length, 3);
  await answerList(before, listedWith('classic'));
  await answerList(before, LISTED, early);
  assert.deepEqual([listNotes(before), listFocus(before)], [[['Classic default', 'Classic is now the default of app.', 'Undo']], 'Workflows']);
  const saving = await leave();
  await goTo(saving, '#workflows');
  await answerList(saving);
  assert.deepEqual([listNotes(saving), inList(saving, 'default app classic')!.getAttribute('aria-disabled')], [[['Classic', 'Saving default workflow…']], 'true']);
  await pressRow(saving, 'default app classic');
  assert.deepEqual([theQuestion(saving), defaultPosts(saving).length], [null, 1]);

  // The reply on another page: it stays there, reads no list and moves no focus.
  for (const [answered, status, note, listed] of [
    [changedTo('classic', 'my_review'), 200, ['Classic default', 'Classic is now the default of app.', 'Undo'], listedWith('classic')], [CHANGED, 409, ['Classic', SETTINGS_CHANGED, 'Reload'], LISTED],
    [{}, 200, ['Classic', DEFAULT_UNKNOWN, 'Reload'], LISTED], [refusedAs('overlay_invalid', 'No.'), 400, ['Classic', 'No.', 'My review in app'], LISTED],
  ] as const) {
    const page = await leave();
    const [at, reads] = [page.document.activeElement, listReads(page).length];
    await answerRequest(page, defaultPosts(page)[0]!, answered, status);
    assert.deepEqual([page.location.hash, list(page).hidden, listReads(page).length, page.document.activeElement === at], ['#stats', true, reads, true]);
    await goTo(page, '#workflows');
    await answerList(page, listed);
    assert.deepEqual([listNotes(page), listFocus(page)], [[note], 'Workflows']);
  }
});

test('make default: a list that never answers after a return to the page ends after the wait and shows the words that ask for Reload, with Try again and nothing sent, whether the write ended before or after the return', async () => {
  type Wait = Page['timers'][number];
  // The wait that this step begins. The Board and Stats have timers of the same length, so none of them is opened here.
  const waitOf = async (page: Page, step: () => Promise<void>): Promise<Wait> => {
    const count = page.timers.length;
    await step();
    const begun = page.timers.slice(count).filter(({ ms, cleared }) => ms === 60_000 && !cleared);
    assert.equal(begun.length, 1);
    return begun[0]!;
  };
  const over = async (page: Page): Promise<void> => {
    page.tick(60_000);
    await page.flush();
  };
  const endings: Array<[string, (request: FetchRequest, wait: Wait) => unknown]> = [
    [DEFAULT_UNKNOWN, (_request, wait) => wait.fire()], [DEFAULT_UNKNOWN, (request) => request.fail()], [SETTINGS_CHANGED, (request) => request.respond(409, CHANGED)],
  ];
  // A read that takes the place of the one of the return: none, one for a workspace that was added
  // meanwhile, and one for an answer of another registry than the page then knew.
  const replaced = async (page: Page, how: string): Promise<void> => {
    const count = listReads(page).length;
    if (how === 'added') {
      await registered(page, 'app', 'web', 'more');
    } else if (how === 'answered') {
      await registered(page, 'app');
      await answerList(page, NOTED);
    }
    assert.equal(listReads(page).length, count + (how === 'none' ? 0 : 1), how);
  };
  for (const [text, end] of endings) {
    for (const when of ['before', 'after']) {
      for (const how of ['none', 'added', 'answered']) {
        const page = how === 'answered' ? await openEarly() : await openList('#workspaces');
        await answerList(page, NOTED);
        await askClassic(page);
        const wait = await waitOf(page, () => pressRow(page, 'confirm app classic'));
        await goTo(page, '#workspaces');
        const [write] = defaultPosts(page);
        if (when === 'before') {
          end(write!, wait);
          await page.flush();
        }
        await goTo(page, '#workflows');
        if (when === 'after') {
          end(write!, wait);
          await page.flush();
        }
        await replaced(page, how);
        const label = JSON.stringify([text, when, how]);
        assert.deepEqual([listStatus(page), listNotes(page)], ['Reading workflows…', []], label);
        const late = listReads(page).at(-1)!;
        await over(page);
        const held = ['Workflows could not be read.', [['no row', text, 'Reload']], true];
        const shown = (): unknown[] => [listStatus(page), listNotes(page), inList(page, 'again') !== undefined];
        assert.deepEqual(shown(), held, label);
        // Its answer after the wait changes nothing. A Reload without an answer keeps the hold, too.
        await answerList(page, NOTED, late);
        assert.deepEqual(shown(), held, label);
        await pressRow(page, 'reload app classic');
        await over(page);
        assert.deepEqual(shown(), held, label);
        await pressRow(page, 'reload app classic');
        await answerList(page, NOTED);
        assert.deepEqual([listStatus(page), listNotes(page), defaultPosts(page).length], [null, [], 1], label);
        await askClassic(page);
      }
    }
  }

  // The read ends while the write still waits: it says so, and the end of the write then asks for Reload.
  const page = await openList('#workspaces');
  await answerList(page, NOTED);
  await askClassic(page);
  await pressRow(page, 'confirm app classic');
  await goTo(page, '#workspaces');
  (await waitOf(page, () => goTo(page, '#workflows'))).fire();
  await page.flush();
  assert.deepEqual([listStatus(page), listNotes(page)], ['Workflows could not be read.', [['no row', 'Saving default workflow…']]]);
  await over(page);
  assert.deepEqual([listStatus(page), listNotes(page), inList(page, 'again') !== undefined], ['Workflows could not be read.', [['no row', DEFAULT_UNKNOWN, 'Reload']], true]);
});

test('make default: settings for all workspaces that are opened during the write are read again after its reply, so that a Save there goes out', async () => {
  for (const [reply, status] of [[changedTo('classic', 'my_review'), 200], [{}, 200]] as const) {
    const page = await openAsked();
    await pressRow(page, 'confirm app classic');
    await goTo(page, '#workflow?ws=_shared&view=yaml');
    const shared = { ...appSelection(), workspace: '_shared' };
    const count = reads(page).length;
    reads(page).at(-1)!.respond(200, editable(shared));
    await page.flush();
    await answerRequest(page, overlayReads(page, '_shared').at(-1)!, fileOf(STARTER, shared));
    await answerRequest(page, defaultPosts(page)[0]!, reply, status);
    assert.deepEqual([reads(page).length, checksOf(page, '_shared').length], [count + 1, 1]);
    checked(checksOf(page, '_shared')[0]!, shared);
    await answerRequest(page, reads(page).at(-1)!, editable(shared));
    await typeInto(page, `${STARTER}# more\n`);
    page.tick(300);
    await page.flush();
    checked(checksOf(page, '_shared').at(-1)!, shared);
    await page.flush();
    await press(page, 'save');
    assert.equal(savesOf(page, '_shared').length, 1);
  }
});

test('make default over the real files: a file of differences is named after itself, not after its template', async () => {
  await withOwn('differences', { 'app/careful': 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: low}\n' }, async (world) => {
    const page = await openPage('#workflows');
    await world.settle(page);
    await pressRow(page, 'default app careful');
    await world.settle(page);
    await pressRow(page, 'confirm app careful');
    await world.settle(page);
    assert.deepEqual([(await world.bytes('app')).toString('utf8'), listNotes(page)], ['schema_version: 1\nextends: careful\n', [['Careful default', 'Careful is now the default of app.', 'Undo']]]);
    // The next question compares the default by the same name.
    await pressRow(page, 'default app classic');
    await world.settle(page);
    assert.deepEqual(questionSays(page), ['Classic', [], ['Make default', 'Cancel']]);
  });
});

test('workflow settings over the real files: the page keeps the name of the saved default while another one waits to be saved, and has the new name everywhere after the Save', async () => {
  await withOwn('names', { app: 'schema_version: 1\nextends: classic\n', 'app/two': ownYaml('two', 'The second.') }, async (world) => {
    const page = await openPage('#workflow?ws=app&view=yaml');
    await world.settle(page);
    assert.deepEqual(settingsNames(page), namesOf('Classic in app'));
    await typeInto(page, 'schema_version: 1\nextends: two\n');
    page.tick(300);
    await world.settle(page);
    assert.deepEqual([status(page), settingsNames(page)], ['The draft passes its checks; it is not saved yet.', namesOf('Classic in app')]);
    await pickView(page, 'steps');
    await world.settle(page);
    assert.deepEqual(settingsNames(page), namesOf('Classic in app'));
    await press(page, 'save');
    await world.settle(page);
    assert.deepEqual([(await world.bytes('app')).toString('utf8'), settingsNames(page)], ['schema_version: 1\nextends: two\n', namesOf('Two in app')]);
  });
});

test('make default over the real files: from shared Classic to an own workflow and back, by Undo and by the row of Classic, the settings say shared; an unsaved draft of them stays and its Save meets the conflict; New ticket opens with the saved default', async () => {
  await withOwn('default', { _shared: 'schema_version: 1\nextends: classic\n', app: 'schema_version: 1\nextends: shared\n', 'app/two': ownYaml('other', 'The second.').replace('id: other', 'id: two') }, async (world) => {
    const base = async (): Promise<string> => /^extends: (.*)$/m.exec((await world.bytes('app')).toString('utf8'))![1]!;
    const { page } = await openWithHistory('#workflow?ws=app&view=yaml');
    await world.settle(page);
    const draft = `${source(page).value}# mine\n`;
    await typeInto(page, draft);
    page.tick(300);
    await world.settle(page);
    assert.equal(status(page), 'The draft passes its checks; it is not saved yet.');
    await goTo(page, '#workflows');
    await world.settle(page);

    const make = async (id: string): Promise<void> => {
      await pressRow(page, `default app ${id}`);
      await world.settle(page);
      assert.equal(theQuestion(page)!.textContent.includes('It follows the settings for all workspaces.'), id === 'classic');
      await pressRow(page, `confirm app ${id}`);
      await world.settle(page);
    };
    await make('two');
    assert.deepEqual([await base(), listNotes(page), listFocus(page)], ['two', [['Two default', 'Two is now the default of app.', 'Undo']], 'more app two'], 'the row still has Export');
    await pressRow(page, 'undo app two');
    await world.settle(page);
    assert.deepEqual([await base(), listNotes(page)], ['shared', [['Classic default', 'Classic is now the default of app.']]]);
    await make('two');
    await make('classic');
    assert.equal(await base(), 'shared');
    await make('two');

    // New ticket has the choices of the factory's own list, whose default is the saved one.
    const ticket = await openPage('#new-ticket');
    const asked = ticket.requests.filter(({ path }) => path.startsWith('api/workflows?')).at(-1)!;
    const rows = (await workflowList(world.configRoot)).workspaces[0]!.rows!;
    await answerRequest(ticket, asked, { workspaces: ['app'], selection: appSelection(), ticket_workflows: rows });
    assert.deepEqual(ticket.$('ticket-workflows').querySelectorAll('input').filter((radio) => radio.checked).map((radio) => radio.value), ['two']);

    await goTo(page, '#workflow?ws=app&view=yaml');
    await world.settle(page);
    assert.equal(source(page).value, draft);
    page.tick(300);
    await world.settle(page);
    await press(page, 'save');
    await world.settle(page);
    assert.deepEqual([source(page).value, await base()], [draft, 'two']);
    assert.match(status(page)!, /^The file changed since it was read; your draft is kept\./);
  });
});

// ---------- Delete on the page Workflows, and the waiting Tasks of both questions ----------

const movePosts = (page: Page): FetchRequest[] => page.requests.filter(({ method, path }) => method === 'POST' && /\/workflow-file\/(delete|restore)$/.test(path));
const postedMoves = (page: Page): unknown[] => movePosts(page).map(({ path, body }) => [...path.split('/').slice(2).filter((part) => part !== 'workflow-file'), JSON.parse(body!)]);
const movedAs = (id: unknown, sha256: unknown = DIGEST) => ({ ok: true, result: { id, sha256 } });
const FILE_CONFLICT = refusedAs('workflow_file_conflict', 'The workflow file is not the one that was read, or a file has this name already. Load it again.');
const FILE_CHANGED_WORDS = 'The workflow changed meanwhile. Reload the workflows and choose again.';
const FILE_UNKNOWN = 'The workflow may have changed. Reload the workflows before trying again.';
// The list without these workflows of app.
const listedWithout = (...ids: string[]) => [{ workspace: 'app', rows: NOTED[0]!.rows.filter(({ id }) => !ids.includes(id)) }, NOTED[1]!];
const askWords = (page: Page): string[] => theQuestion(page)!.querySelectorAll('p').map((each) => each.textContent).filter((text) => text !== '');
const askTasks = (page: Page): string[] | null => theQuestion(page)!.querySelector('ul')?.children.map((each) => (each as FakeElement).textContent) ?? null;
async function openNoted(): Promise<Page> {
  const page = await openList();
  await answerList(page, NOTED);
  return page;
}
// The list with quick of app deleted and read again without it.
async function openDeleted(): Promise<Page> {
  const page = await openNoted();
  await pressRow(page, 'delete app quick');
  await pressRow(page, 'confirm app quick');
  await answerRequest(page, movePosts(page)[0]!, movedAs('quick'));
  await answerList(page, listedWithout('quick'));
  return page;
}
const taskRow = (ticket: string, extra: Record<string, unknown> = {}) => ({
  workspace: 'app', ticket, title: `Title ${ticket}`, base: 'main', draft: false, owner: 'chatgpt', job: null, lands_after: [], attachments: [], planning_chat: null, queue_position: null, queue_error: null, queue_reason: null,
  queue_force: false, queue_retry: null, planner_waiting_since: null, queue_queued_at: null, conversation: { message: 'Plan it.', url: null }, workflow: null, ...extra,
});

test('delete a workflow: every file of the workspace that is not the default has it, also a faulty one; the question has the focus, says what happens to the file, reads nothing and can be confirmed at once; Keep it, Escape, a filter and leaving close it', async () => {
  const page = await openNoted();
  assert.deepEqual(list(page).querySelectorAll('button').map((node) => node.dataset.wfl).filter((key) => key?.startsWith('delete ')), ['delete app broken', 'delete app linked', 'delete app quick', 'delete web notes']);
  const requests = page.requests.length;
  await pressRow(page, 'delete app broken');
  const node = theQuestion(page)!;
  const title = node.querySelector('b')!;
  assert.deepEqual([node.getAttribute('role'), node.getAttribute('aria-labelledby') === title.id, title.textContent, page.document.activeElement === node], ['group', true, 'Delete Broken?', true]);
  assert.deepEqual([askWords(page), questionSays(page), inList(page, 'confirm app broken')!.className], [
    ['Running jobs keep their steps. The file stays in the settings folder as broken.yaml.deleted until you delete a workflow of that name again.'], ['Broken', [], ['Delete', 'Keep it']], 'btn danger small',
  ]);
  assert.equal(page.requests.length, requests, 'opening it reads nothing');
  // The same button again keeps the question.
  await pressRow(page, 'delete app broken');
  assert.ok(theQuestion(page) === node);

  await pressRow(page, 'cancel app broken');
  assert.deepEqual([theQuestion(page), listFocus(page)], [null, 'more app broken']);
  // An action that stands in the row itself takes the focus back.
  for (const close of [() => pressRow(page, 'cancel app linked'), async () => {
    page.key('Escape');
    await page.flush();
  }]) {
    await pressRow(page, 'delete app linked');
    await close();
    assert.deepEqual([theQuestion(page), listFocus(page), page.location.hash], [null, 'delete app linked', '#workflows']);
  }
  await pressRow(page, 'delete app quick');
  page.key('Escape');
  await page.flush();
  assert.deepEqual([theQuestion(page), listFocus(page), page.location.hash], [null, 'more app quick', '#workflows']);
  await pressRow(page, 'delete app quick');
  await filterTo(page, 'app');
  assert.equal(theQuestion(page)!.querySelector('b')!.textContent, 'Delete Quick?');
  await filterTo(page, 'web');
  await filterTo(page, '');
  assert.equal(theQuestion(page), null);
  await pressRow(page, 'delete app quick');
  await goTo(page, '#stats');
  await goTo(page, '#workflows');
  await answerList(page, NOTED);
  assert.deepEqual([theQuestion(page), movePosts(page).length], [null, 0]);
  // A list that marks the row as the default takes the question away.
  await pressRow(page, 'delete app quick');
  await registered(page, 'app', 'web', 'more');
  await answerList(page, [{ workspace: 'app', rows: NOTED[0]!.rows.map((row) => ({ ...row, default: row.id === 'quick' })) }, NOTED[1], { workspace: 'more', rows: [] }]);
  assert.deepEqual([theQuestion(page), inList(page, 'delete app quick')], [null, undefined]);
});

test('delete a workflow: one question of either kind is open; each takes the other over in the same row and in another one, and the read of a new default that was left is dropped', async () => {
  const page = await openNoted();
  await pressRow(page, 'default app quick');
  const [read] = overlayReads(page);
  await pressRow(page, 'delete app quick');
  assert.deepEqual([list(page).querySelectorAll('.wfl-ask').length, theQuestion(page)!.querySelector('b')!.textContent, listFocus(page)], [1, 'Delete Quick?', 'ask app quick']);
  await answerRequest(page, read!, fileOf(REVIEWED, REVIEW));
  assert.deepEqual([questionSays(page), theQuestion(page)!.querySelector('b')!.textContent], [['Quick', [], ['Delete', 'Keep it']], 'Delete Quick?']);
  await pressRow(page, 'default app quick');
  assert.deepEqual([questionSays(page), overlayReads(page).length], [['Quick', ['Reading workflow settings…'], ['(Make default)', 'Cancel']], 2]);
  await pressRow(page, 'delete web notes');
  assert.deepEqual([questionSays(page), list(page).querySelectorAll('.wfl-ask').length], [['Notes', [], ['Delete', 'Keep it']], 1]);
  await askClassic(page);
  await pressRow(page, 'cancel app classic');
  assert.deepEqual([listFocus(page), movePosts(page).length, defaultPosts(page).length], ['more app classic', 0, 0]);
});

test('waiting Tasks: each question names those of its workspace that it concerns, five of six in the order of the rows and one more; drafts, other workspaces, a Task with a job at work or ended and one whose workflow is unknown are left out, and a later event does not redraw it', async () => {
  const page = await openNoted();
  const stream = page.streams.at(-1)!;
  const { workflow: _none, ...unknown } = taskRow('U-1');
  // The jobs list can be newer than the tickets: T-1 is at work there and has no job in its row.
  const others = (workflow: string | null) => [
    taskRow('D-1', { workflow, draft: true }), taskRow('W-1', { workflow, workspace: 'web' }), taskRow('T-1', { workflow }), taskRow('T-2', { workflow }), taskRow('E-1', { workflow, job: 'failed' }), taskRow('E-2', { workflow, job: 'completed' }), unknown, taskRow('O-1', { workflow: 'other' }),
  ];
  const six = (workflow: string | null) => [9, 8, 1, 2, 3, 4].map((n) => taskRow(`P-${n}`, { workflow, title: n === 9 ? 'A <b>bold</b> plan' : `Plan ${n}` }));
  stream.emit('jobs', { jobs: [job('T-1', 'working'), job('T-2', 'pushed')] });
  stream.emit('tickets', { tickets: [...others(null), ...six(null), ...others('quick'), ...six('quick')], archived: [] });
  await page.flush();
  const requests = page.requests.length;
  const named = ['P-9: A <b>bold</b> plan', 'P-8: Plan 8', 'P-1: Plan 1', 'P-2: Plan 2', 'P-3: Plan 3', 'and 1 more'];
  await pressRow(page, 'delete app quick');
  assert.deepEqual([askTasks(page), askWords(page)[1], page.requests.length], [named, 'These Tasks cannot start until they name another workflow:', requests]);
  const parts = (): string[] => theQuestion(page)!.children.map((each) => (each as FakeElement).tagName);
  assert.deepEqual(parts(), ['B', 'P', 'P', 'UL', 'DIV']);
  await pressRow(page, 'default app quick');
  assert.deepEqual([askTasks(page), parts().slice(0, 3), askWords(page).includes('These Tasks cannot start until they name another workflow:')], [named, ['B', 'P', 'UL'], false]);

  // Fewer: no line for more. A later event leaves the open question.
  stream.emit('tickets', { tickets: six('quick').slice(0, 5), archived: [] });
  await page.flush();
  assert.deepEqual(askTasks(page), named);
  await pressRow(page, 'delete app quick');
  assert.deepEqual(askTasks(page), [...named.slice(0, 4), 'P-3: Plan 3']);
  // Without any there is neither the list nor the sentence.
  for (const key of ['default app quick', 'delete app linked', 'delete web notes']) {
    await pressRow(page, key);
    assert.deepEqual([askTasks(page), theQuestion(page)!.textContent.includes('These Tasks')], [null, false], key);
  }
});

test('waiting Tasks: the question of "Make default" also names those on a workflow that starts from the default, after the ones that name none, with one sentence, one limit and one count; without one it says nothing of them', async () => {
  const page = await openList();
  const own = { ...CLASSIC_ROW, default: false, source: 'own' };
  // One of the two that start from the default does not load, and its Tasks follow the default all the same.
  await answerList(page, [
    { workspace: 'app', rows: [CLASSIC_ROW, { ...own, id: 'careful', follows_default: true }, { ...own, id: 'quick', problem: 'This workflow could not be loaded.', follows_default: true }, { ...own, id: 'notes' }] },
    { workspace: 'web', rows: [CLASSIC_ROW, { ...own, id: 'notes', follows_default: true }] },
  ]);
  const effect = 'New ticket opens with it chosen, and this workspace’s settings then apply to it. Tasks that name no workflow and have not started use it, after a new plan check where they need one. Running jobs keep their steps.';
  const sentence = ' Tasks on a workflow that starts from the default change with it.';
  const on = (prefix: string, count: number, workflow: string | null) => Array.from({ length: count }, (_, n) => taskRow(`${prefix}-${n + 1}`, { workflow, title: prefix }));
  const asked = async (tickets: unknown[]): Promise<[string | undefined, string[] | null]> => {
    page.streams.at(-1)!.emit('tickets', { tickets, archived: [] });
    await page.flush();
    await pressRow(page, 'default app notes');
    const says: [string | undefined, string[] | null] = [askWords(page)[0], askTasks(page)];
    await pressRow(page, 'cancel app notes');
    return says;
  };
  // Those of web's own notes, of app's notes and a draft are none of them.
  const others = [...on('W', 1, 'notes').map((row) => ({ ...row, workspace: 'web' })), ...on('N', 1, 'notes'), taskRow('D-1', { workflow: 'quick', draft: true })];
  assert.deepEqual(await asked([...others, ...on('A', 1, null)]), [effect, ['A-1: A']]);
  assert.deepEqual(await asked(others), [effect, null]);
  const [q1, q2] = on('Q', 2, 'quick');
  const [c1] = on('C', 1, 'careful');
  // In the order of the list and not by workflow, behind the ones that name none.
  assert.deepEqual(await asked([q1, c1, ...on('A', 1, null), q2, ...others]), [effect + sentence, ['A-1: A', 'Q-1: Q', 'C-1: C', 'Q-2: Q']]);
  assert.deepEqual(await asked([q1]), [effect + sentence, ['Q-1: Q']]);
  assert.deepEqual(await asked([q1, q2, c1, ...on('A', 4, null)]), [effect + sentence, ['A-1: A', 'A-2: A', 'A-3: A', 'A-4: A', 'Q-1: Q', 'and 2 more']]);
  assert.deepEqual(await asked([q1, ...on('A', 6, null)]), [effect + sentence, ['A-1: A', 'A-2: A', 'A-3: A', 'A-4: A', 'A-5: A', 'and 2 more']]);
});

test('delete a workflow: one write goes, the row says so and then that it is deleted, with Undo; when the row is gone this stands above the groups, and the heading of its workspace takes the focus, or that of the page when it is gone too; Undo sends the digest once, and the workflow is back without a further Undo', async () => {
  const page = await openNoted();
  await pressRow(page, 'delete app quick');
  const confirm = inList(page, 'confirm app quick')!;
  confirm.click();
  confirm.click();
  await page.flush();
  assert.deepEqual([theQuestion(page), postedMoves(page), listNotes(page), listFocus(page)], [null, [['app', 'delete', { id: 'quick' }]], [['Quick', 'Deleting Quick…']], 'more app quick']);
  assert.deepEqual(['delete app quick', 'default app quick', 'delete web notes'].map((key) => inList(page, key)!.getAttribute('aria-disabled')), ['true', 'true', 'true']);
  await answerRequest(page, movePosts(page)[0]!, movedAs('quick'));
  assert.deepEqual([listNotes(page), listReads(page).length, listFocus(page)], [[['Quick', 'Quick is deleted.', 'Undo']], 2, 'more app quick']);
  await answerList(page, listedWithout('quick'));
  assert.deepEqual([listNotes(page), listFocus(page), page.document.activeElement?.tagName], [[['no row', 'Quick is deleted.', 'Undo']], 'section app', 'H4']);
  const parts = page.$('workflows-list').children as FakeElement[];
  assert.deepEqual([parts.map((part) => part.className), parts[1]!.contains(inList(page, 'undo app quick')!)], [['wfl-bar', 'wfl-rows', 'wfl-sec', 'wfl-sec'], true]);

  inList(page, 'undo app quick')!.focus();
  const undo = inList(page, 'undo app quick')!;
  undo.click();
  undo.click();
  await page.flush();
  assert.deepEqual([postedMoves(page).slice(1), listNotes(page), listFocus(page)], [[['app', 'restore', { id: 'quick', sha256: DIGEST }]], [['no row', 'Restoring Quick…']], 'section app']);
  await answerRequest(page, movePosts(page)[1]!, movedAs('quick'));
  await answerList(page, NOTED);
  assert.deepEqual([listNotes(page), listFocus(page)], [[['Quick', 'Quick is back.']], 'section app']);
  await goTo(page, '#stats');
  await goTo(page, '#workflows');
  await answerList(page, NOTED);
  assert.deepEqual(listNotes(page), []);

  // A control that the person moved to keeps the focus, in the list and outside it.
  for (const move of [(at: Page) => inList(at, 'ticket web classic')!, (at: Page) => at.$('workspace-filter')]) {
    const moved = await openNoted();
    await pressRow(moved, 'delete app quick');
    await pressRow(moved, 'confirm app quick');
    move(moved).focus();
    await answerRequest(moved, movePosts(moved)[0]!, movedAs('quick'));
    await answerList(moved, listedWithout('quick'));
    assert.ok(moved.document.activeElement === move(moved));
  }

  // The only own workflow of web: its group goes with it, and the focus to the page's heading.
  const only = await openNoted();
  await pressRow(only, 'delete web notes');
  await pressRow(only, 'confirm web notes');
  await answerRequest(only, movePosts(only)[0]!, movedAs('notes'));
  await answerList(only, [NOTED[0], { workspace: 'web', rows: [CLASSIC_ROW] }]);
  assert.deepEqual([listNotes(only), listFocus(only), inList(only, 'section web')], [[['no row', 'Notes is deleted.', 'Undo']], 'Workflows', undefined]);
});

test('delete a workflow: one with the ID of a workflow of the factory gives way to that one, whose line in the workspace has the receipt with Undo, and the focus goes to its link; Undo brings the own row back with the focus on its name', async () => {
  const own = { ...CLASSIC_ROW, id: 'audit', default: false, source: 'own', description: 'Mine.', exportable: true };
  const theirs = { ...own, source: 'template', description: 'Reads the code.', exportable: false };
  const listed = (row: object): unknown[] => [{ workspace: 'app', rows: [CLASSIC_ROW, row] }, { workspace: 'web', rows: [CLASSIC_ROW, theirs] }];
  const page = await openList();
  await answerList(page, listed(own));
  await pressRow(page, 'delete app audit');
  await pressRow(page, 'confirm app audit');
  assert.equal(listFocus(page), 'more app audit');
  await answerRequest(page, movePosts(page)[0]!, movedAs('audit'));
  await answerList(page, listed(theirs));
  const card = (): string | undefined => page.document.activeElement?.closest('.wfl-sec')?.dataset.card;
  assert.deepEqual([listNotes(page), listFocus(page), page.document.activeElement?.getAttribute('aria-label'), card()], [[['Audit', 'Audit is deleted.', 'Undo']], 'open app audit', 'Audit in app', 'factory']);
  assert.deepEqual(rowsIn(page, 'own'), []);
  inList(page, 'undo app audit')!.focus();
  await pressRow(page, 'undo app audit');
  assert.equal(listFocus(page), 'open app audit');
  await answerRequest(page, movePosts(page)[1]!, movedAs('audit'));
  await answerList(page, listed(own));
  assert.deepEqual([listNotes(page), listFocus(page), page.document.activeElement?.textContent, card()], [[['Audit', 'Audit is back.']], 'open app audit', 'Audit', 'own']);
});

test('delete a workflow: a click during a write of the other kind does nothing, and the newest confirmed change of either kind owns the one Undo; a refused one leaves the former', async () => {
  const page = await openDeleted();
  await askClassic(page);
  await pressRow(page, 'confirm app classic');
  assert.deepEqual(listNotes(page), [['no row', 'Quick is deleted.', '(Undo)'], ['Classic', 'Saving default workflow…']]);
  for (const key of ['delete app broken', 'delete web notes', 'undo app quick']) {
    await pressRow(page, key);
  }
  assert.deepEqual([theQuestion(page), movePosts(page).length], [null, 1]);
  await answerRequest(page, defaultPosts(page)[0]!, changedTo('classic', 'my_review'));
  const now = [{ workspace: 'app', rows: listedWithout('quick')[0]!.rows.map((row) => ({ ...row, default: row.id === 'classic' })) }, NOTED[1]!];
  await answerList(page, now);
  assert.deepEqual(listNotes(page), [['Classic default', 'Classic is now the default of app.', 'Undo']]);

  await pressRow(page, 'delete web notes');
  await pressRow(page, 'confirm web notes');
  for (const key of ['default app my_review', 'undo app classic']) {
    await pressRow(page, key);
  }
  assert.deepEqual([theQuestion(page), defaultPosts(page).length], [null, 1]);
  // A refusal takes the Undo of the change before it from nobody.
  await answerRequest(page, movePosts(page)[1]!, refusedAs('workflow_file_unsafe', 'A link.'), 409);
  assert.deepEqual(listNotes(page), [['Notes', 'A link.'], ['Classic default', 'Classic is now the default of app.', 'Undo']]);
  await pressRow(page, 'delete web notes');
  await pressRow(page, 'confirm web notes');
  await answerRequest(page, movePosts(page)[2]!, movedAs('notes', NEXT));
  await answerList(page, [now[0], { workspace: 'web', rows: [CLASSIC_ROW] }]);
  assert.deepEqual(listNotes(page), [['no row', 'Notes is deleted.', 'Undo']]);
  await pressRow(page, 'undo web notes');
  assert.deepEqual(postedMoves(page).at(-1), ['web', 'restore', { id: 'notes', sha256: NEXT }]);
});

test('delete a workflow: a conflict and an unknown outcome of the deletion and of its Undo hold every write of both kinds and drop the Undo, until a Reload brings the rows of that workspace; a failed Reload keeps it', async () => {
  const replies: Array<[string, (page: Page, request: FetchRequest) => unknown]> = [
    [FILE_CHANGED_WORDS, (_page, request) => request.respond(409, FILE_CONFLICT)], [FILE_UNKNOWN, (_page, request) => request.respond(500, refusedAs('internal_error', 'x'))], [FILE_UNKNOWN, (_page, request) => request.fail()], [FILE_UNKNOWN, (page) => page.tick(60_000)],
    ...[{}, 'no JSON', movedAs('other'), movedAs(['quick']), movedAs(null), movedAs('quick', 'short'), movedAs('quick', [DIGEST]), movedAs('quick', null)].map((body) => [FILE_UNKNOWN, (_page: Page, request: FetchRequest) => request.respond(200, body)] as [string, (page: Page, request: FetchRequest) => unknown]),
  ];
  for (const undo of [false, true]) {
    for (const [index, [text, reply]] of replies.entries()) {
      const label = `${undo} ${index}`;
      const page = await openDeleted();
      if (undo) {
        await pressRow(page, 'undo app quick');
      } else {
        await pressRow(page, 'delete app broken');
        await pressRow(page, 'confirm app broken');
      }
      reply(page, movePosts(page).at(-1)!);
      await page.flush();
      assert.deepEqual([listNotes(page), listReads(page).length], [[[undo ? 'no row' : 'Broken', text, 'Reload']], 2], label);
      // Both kinds, in both workspaces: the words move there and nothing is read or sent.
      const requests = page.requests.length;
      for (const [key, name] of [['default app classic', 'Classic'], ['delete web notes', 'Notes'], ['delete app broken', 'Broken']] as const) {
        await pressRow(page, key);
        assert.deepEqual([listNotes(page), theQuestion(page), page.requests.length], [[[name, text, 'Reload']], null, requests], `${label} ${key}`);
      }
      await pressRow(page, 'reload app broken');
      listReads(page).at(-1)!.respond(500, '');
      await page.flush();
      assert.deepEqual([listStatus(page), listNotes(page)], ['Workflows could not be read.', [['no row', text, 'Reload']]], label);
      await pressRow(page, 'reload app broken');
      await answerList(page, [NOTED[1]]);
      assert.deepEqual(listNotes(page), [['no row', text, 'Reload']], label);
      inList(page, 'reload app broken')!.focus();
      await pressRow(page, 'reload app broken');
      await answerList(page, listedWithout('quick', 'broken'));
      assert.deepEqual([listNotes(page), listFocus(page)], [[], 'section app'], label);
      await pressRow(page, 'delete web notes');
      assert.equal(theQuestion(page)!.querySelector('b')!.textContent, 'Delete Notes?', label);
    }
  }
});

test('delete a workflow: another refusal of the deletion stands under its row and one of the Undo above the groups, with the reason of the server and, when the default cannot be told, the link to the settings; it stays until it was seen and the page is left', async () => {
  const refusals: Array<[string, string, number, string[]]> = [
    ['workflow_is_default', 'This workflow is the default. Make another workflow the default first.', 409, []], ['workflow_default_unknown', 'The default cannot be told. Repair the workspace\'s settings first.', 409, ['Default workflow in app']],
    ['workflow_file_too_large', 'Too large.', 413, []], ['workflow_file_unsafe', 'A link.', 409, []], ['update_in_progress', 'The factory is being updated.', 409, []],
  ];
  for (const undo of [false, true]) {
    for (const [code, message, status, controls] of refusals) {
      for (const left of [false, true]) {
        const page = undo ? await openDeleted() : await openNoted();
        const rows = undo ? listedWithout('quick') : NOTED;
        if (undo) {
          await pressRow(page, 'undo app quick');
        } else {
          await pressRow(page, 'delete app quick');
          await pressRow(page, 'confirm app quick');
        }
        const note = [[undo ? 'no row' : 'Quick', message, ...controls]];
        const reads = listReads(page).length;
        if (left) {
          await goTo(page, '#stats');
        }
        await answerRequest(page, movePosts(page).at(-1)!, refusedAs(code, message), status);
        assert.deepEqual([listReads(page).length, theQuestion(page)], [reads, null]);
        if (left) {
          await goTo(page, '#workflows');
          await answerList(page, rows);
        }
        assert.deepEqual(listNotes(page), note, `${undo} ${code} ${left}`);
        if (controls.length > 0) {
          assert.equal(inList(page, 'repair app quick')!.getAttribute('href'), '#workflow?ws=app&view=yaml');
        }
        await goTo(page, '#stats');
        await goTo(page, '#workflows');
        await answerList(page, rows);
        assert.deepEqual(listNotes(page), []);
      }
    }
  }
  // It holds nothing: a question of either kind takes it away.
  const page = await openNoted();
  await pressRow(page, 'delete app quick');
  await pressRow(page, 'confirm app quick');
  // Another read of the list during the write took the row away.
  await registered(page, 'app', 'web', 'more');
  await answerList(page, [...listedWithout('quick'), { workspace: 'more', rows: [] }]);
  assert.deepEqual(listNotes(page), [['no row', 'Deleting Quick…']]);
  await answerRequest(page, movePosts(page)[0]!, refusedAs('workflow_file_unsafe', 'A link.'), 409);
  assert.deepEqual(listNotes(page), [['no row', 'A link.']]);
  await askClassic(page);
  assert.deepEqual(listNotes(page), []);
});

test('delete a workflow: a refusal that comes while the filter hides its workspace waits there, through a question of either kind and a write in another workspace, until it was seen', async () => {
  const refuse = (page: Page, request: FetchRequest, text: string): Promise<void> => answerRequest(page, request, refusedAs('workflow_file_unsafe', text), 409);
  for (const undo of [false, true]) {
    for (const other of ['delete web notes', 'default web notes']) {
      const label = `${undo} ${other}`;
      const page = undo ? await openDeleted() : await openNoted();
      await registered(page, 'app', 'web', 'more');
      await answerList(page, [...(undo ? listedWithout('quick') : NOTED), { workspace: 'more', rows: [] }]);
      if (undo) {
        await pressRow(page, 'undo app quick');
      } else {
        await pressRow(page, 'delete app quick');
        await pressRow(page, 'confirm app quick');
      }
      await filterTo(page, 'web');
      await refuse(page, movePosts(page).at(-1)!, 'A link.');
      assert.deepEqual(listNotes(page), [], label);
      const first = [undo ? 'no row' : 'Quick', 'A link.'];

      // A question alone, closed again.
      await pressRow(page, other);
      assert.notEqual(theQuestion(page), null, label);
      await pressRow(page, 'cancel web notes');
      // A write that is refused too: each refusal stands in its own place.
      await pressRow(page, 'delete web notes');
      await pressRow(page, 'confirm web notes');
      await refuse(page, movePosts(page).at(-1)!, 'A folder.');
      assert.deepEqual(listNotes(page), [['Notes', 'A folder.']], label);
      await filterTo(page, 'more');
      await filterTo(page, 'app');
      assert.deepEqual(listNotes(page), [first], label);
      await filterTo(page, '');
      assert.deepEqual(listNotes(page), [first, ['Notes', 'A folder.']], label);

      // Both were seen: they go with the next question.
      await pressRow(page, other);
      assert.deepEqual(listNotes(page), [], label);
    }
  }

  // The page is left and opened with the other workspace: the refusal still waits, also through a deletion there.
  const page = await openNoted();
  await pressRow(page, 'delete app quick');
  await pressRow(page, 'confirm app quick');
  await filterTo(page, 'web');
  await refuse(page, movePosts(page)[0]!, 'A link.');
  await goTo(page, '#stats');
  await goTo(page, '#workflows');
  await answerList(page, NOTED);
  await pressRow(page, 'delete web notes');
  await pressRow(page, 'confirm web notes');
  await answerRequest(page, movePosts(page)[1]!, movedAs('notes'));
  await answerList(page, [NOTED[0], { workspace: 'web', rows: [CLASSIC_ROW] }]);
  assert.deepEqual(listNotes(page), [['no row', 'Notes is deleted.', 'Undo']]);
  await filterTo(page, 'app');
  assert.deepEqual(listNotes(page), [['Quick', 'A link.']]);
  await goTo(page, '#stats');
  await goTo(page, '#workflows');
  await answerList(page, NOTED);
  assert.deepEqual(listNotes(page), []);
});

test('delete a workflow: a page that is left during the write shows it on the way back,and after the reply the receipt with its Undo or the words that ask for Reload; the reply moves nothing on another page', async () => {
  const leave = async (): Promise<Page> => {
    const page = await openNoted();
    await pressRow(page, 'delete app quick');
    await pressRow(page, 'confirm app quick');
    await goTo(page, '#stats');
    return page;
  };
  const back = await leave();
  await goTo(back, '#workflows');
  await answerList(back, NOTED);
  assert.deepEqual([listNotes(back), listFocus(back), inList(back, 'delete app quick')!.getAttribute('aria-disabled')], [[['Quick', 'Deleting Quick…']], 'Workflows', 'true']);
  await answerRequest(back, movePosts(back)[0]!, movedAs('quick'));
  await answerList(back, listedWithout('quick'));
  assert.deepEqual([listNotes(back), listFocus(back)], [[['no row', 'Quick is deleted.', 'Undo']], 'Workflows']);
  // Back before the reply, during the read of the visit: the older answer still has the row.
  const early = await leave();
  await goTo(early, '#workflows');
  const older = listReads(early).at(-1)!;
  await answerRequest(early, movePosts(early)[0]!, movedAs('quick'));
  await answerList(early, listedWithout('quick'));
  await answerList(early, NOTED, older);
  assert.deepEqual([listNotes(early), inList(early, 'delete app quick')], [[['no row', 'Quick is deleted.', 'Undo']], undefined]);

  for (const [body, status, note, rows] of [
    [movedAs('quick'), 200, ['no row', 'Quick is deleted.', 'Undo'], listedWithout('quick')], [FILE_CONFLICT, 409, ['no row', FILE_CHANGED_WORDS, 'Reload'], listedWithout('quick')], [{}, 200, ['Quick', FILE_UNKNOWN, 'Reload'], NOTED],
  ] as const) {
    const page = await leave();
    const [at, count] = [page.document.activeElement, listReads(page).length];
    await answerRequest(page, movePosts(page)[0]!, body, status);
    assert.deepEqual([page.location.hash, listReads(page).length, page.document.activeElement === at], ['#stats', count, true]);
    await goTo(page, '#workflows');
    await answerList(page, rows);
    assert.deepEqual([listNotes(page), listFocus(page)], [[note], 'Workflows']);
    // An Undo stays also after it was seen.
    await goTo(page, '#stats');
    await goTo(page, '#workflows');
    await answerList(page, rows);
    assert.deepEqual(listNotes(page), [note]);
  }
});

test('delete a workflow over the real files: the file goes to its other name and back byte for byte; an unsaved text of it stays and its Save meets the conflict; another writer\'s file under the name makes the Undo a conflict', async () => {
  const two = ownYaml('two', 'The second.');
  await withOwn('delete', { app: 'schema_version: 1\nextends: classic\n', 'app/two': two, 'app/bad': 'flow: [' }, async (world) => {
    const page = await openPage('#workflows?ws=app&id=two&mode=edit');
    await world.settle(page);
    await editType(page, `${two}# mine\n`);
    await goTo(page, '#workflows');
    await world.settle(page);
    const remove = async (id: string): Promise<void> => {
      await pressRow(page, `delete app ${id}`);
      await pressRow(page, `confirm app ${id}`);
      await world.settle(page);
    };
    const copy = (id: string): Promise<string> => readFile(join(world.configRoot, 'workflows', 'app', `${id}.yaml.deleted`), 'utf8');
    await remove('bad');
    assert.deepEqual([listNotes(page), inList(page, 'open app bad'), await copy('bad'), listFocus(page)], [[['no row', 'Bad is deleted.', 'Undo']], undefined, 'flow: [', 'section app']);
    await pressRow(page, 'undo app bad');
    await world.settle(page);
    assert.deepEqual([listNotes(page), (await world.bytes('app/bad')).toString('utf8')], [[['Bad', 'Bad is back.']], 'flow: [']);

    await remove('two');
    await goTo(page, '#workflows?ws=app&id=two&mode=edit');
    await world.settle(page);
    assert.equal(editArea(page).value, `${two}# mine\n`);
    await editPress(page, 'save');
    await world.settle(page);
    assert.deepEqual([editWords(page), editArea(page).value, await copy('two')], [[KEPT], `${two}# mine\n`, two]);
    await assert.rejects(world.bytes('app/two'), { code: 'ENOENT' });

    await world.put('app/two', ownYaml('two', 'Theirs.'));
    await goTo(page, '#workflows');
    await world.settle(page);
    assert.deepEqual(listNotes(page), [['Two', 'Two is deleted.', 'Undo']]);
    await pressRow(page, 'undo app two');
    await world.settle(page);
    assert.deepEqual([listNotes(page), (await world.bytes('app/two')).toString('utf8'), await copy('two')], [[['Two', FILE_CHANGED_WORDS, 'Reload']], ownYaml('two', 'Theirs.'), two]);

    // Another page made it the default after the list was read.
    await pressRow(page, 'reload app two');
    await world.settle(page);
    await pressRow(page, 'delete app two');
    await world.put('app', 'schema_version: 1\nextends: two\n');
    await pressRow(page, 'confirm app two');
    await world.settle(page);
    assert.deepEqual(listNotes(page), [['Two', 'This workflow is the default. Make another workflow the default first.']]);
  });
});
