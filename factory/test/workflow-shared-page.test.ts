// The settings all workspaces share (workflows/_shared.yaml) on the Workflow page, in its views:
// each value names the file that set it, in the answer and in the page's words (the planning values,
// a step's own model and effort, the limits of its session, who reviews and how closely); the line above the YAML names the files that take part; a fault in
// the shared file is named with its line on the page, and before its message in Preview and Save,
// never quoted; the text a workspace starts from extends the shared file wherever its entry exists. Then the
// form: a step's and the planning's model and effort, the switches, who checks a plan and the rounds
// chosen on the page, from the click to the file on the disk, with the sentences that say what a
// value takes away. Then the entry "Shared settings", which shows and changes the shared file alone:
// who gets a value, the pair that leads there and back, unsaved changes in both files, a Save that ends
// while another entry is shown, the first shared file and the one that is mended, a value that
// would break a workspace, what each workspace has of its own in workspaces.json, and its words beside a
// workspace's. Then the text of the YAML view: the panel of the cursor's line, an
// error, Save during a check, "Undo all" and when the file is read. Then a step of the user's own: added
// by "Add a step", set, saved, removed and brought back, in a workspace and for all of them; and the part
// after the job with a workspace's messages, over an environment file of the test's own. Last, the
// comparison of two workspaces over one shared file: the words of each one's rail, and a value chosen from
// a cell down to the one file that it changes. The page is the fake one of test/support/fake-dom.ts, its reads and posts
// answered by a real dashboard over a settings folder of the test's own; one test opens that dashboard
// in the host's Chrome and measures the pair with a long name.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Browser } from 'playwright';
import { stringify } from 'yaml';
import { loadConfig } from '../src/config.js';
import { type RunningDashboard, startDashboard } from '../src/dashboard.js';
import { workflowView } from '../src/dashboard-fixture-workflow.js';
import { chromePath } from '../src/dashboard-screenshots.js';
import { projectWorkflowView, type WorkflowViewSelection, type WorkflowViewStep } from '../src/dashboard-workflow.js';
import { JobStore } from '../src/jobs.js';
import { finishedText } from '../src/landing-messages.js';
import { loadRegistry, saveRegistry } from '../src/registry.js';
import { buildWorkflow } from '../src/workflow.js';
import { workflowPlaces } from '../src/workflow-edit.js';
import { act, fakeActions, fetchRaw } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';
import { newEnv, newRepo, skillsSourceDir } from './support/harness.js';
import { pushedJob } from './support/merged.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
const CLASSIC = new URL('../../workflows/classic.yaml', import.meta.url);
const SHARED = 'workflows/_shared.yaml';
const OVERLAY_API = 'api/workspaces/app/workflow-overlay';
// A text of a broken shared file that no answer may have; a valid name, so it can be a step's too.
const SENTINEL = 'sentinel_value';

// The dashboard reads Codex's own settings for the page: an empty Codex home, not the machine's.
const codexHome = await mkdtemp(join(tmpdir(), 'sf-shared-page-codex-'));
process.env.CODEX_HOME = codexHome;
after(() => rm(codexHome, { recursive: true, force: true }));

// The Chrome or Chromium of this host, as the capture of the pictures finds it, for the tests in a
// real browser; found before any test is registered.
const chrome = await chromePath({}).catch(() => undefined);
// Chrome's own socket stands in the temporary folder; a Unix socket's path has at most 107 bytes.
const chromeSkip = chrome === undefined ? 'no Chrome or Chromium is installed here'
  : join(tmpdir(), 'com.google.Chrome.XXXXXX', 'SingletonSocket').length > 107 ? 'the temporary folder\'s path is too long for Chrome\'s socket (set a shorter TMPDIR)' : false;
// Starts it with a home of its own: Chrome ends at once where it cannot write its settings folder,
// and the sandbox of a test run has the user's home read-only.
async function openChrome(): Promise<Browser> {
  const { chromium } = await import('playwright');
  const home = await mkdtemp(join(tmpdir(), 'sf-shared-page-chrome-'));
  after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  return chromium.launch({ executablePath: chrome!, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') } });
}

type Ok = Extract<WorkflowViewSelection, { state: 'ok' }>;
type Body = Record<string, unknown>;
const file = (base: string, body: Body = {}): string => stringify({ schema_version: 1, extends: base, ...body });

let counter = 0;
interface Site {
  dashboard: RunningDashboard;
  // Writes the shared file and the workspace's own; undefined: no such file.
  put(shared: string | undefined, own?: string): Promise<void>;
  path(name: string): string;
  config: ReturnType<typeof loadConfig>;
}

// A dashboard with the editor on it, over a settings folder with the workspace app (and the others
// named); settings: more of the factory's environment; entry: more of app's entry in workspaces.json.
async function withSite(work: (site: Site) => Promise<void>, { settings = {}, others = [], entry = {} }: { settings?: Record<string, string>; others?: string[]; entry?: Body } = {}): Promise<void> {
  const name = `shared-page-${counter++}`;
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: Object.fromEntries(['app', ...others].map((workspace) => [workspace, { read_checkout: repo, ...(workspace === 'app' ? entry : {}) }])) }, env.config);
  await mkdir(join(env.config, 'workflows'));
  await mkdir(env.state, { recursive: true });
  const config = loadConfig({ HOME: env.home, SF_STATE_DIR: env.state, SF_GATE: 'off', SF_CLAUDE_REVIEW: 'always', ...settings });
  const dashboard = await startDashboard(0, env.state, new JobStore(env.state), fakeActions(), undefined, { workflowEditor: { config, configRoot: env.config } });
  const path = (of: string): string => join(env.config, 'workflows', `${of}.yaml`);
  const put = async (shared: string | undefined, own?: string): Promise<void> => {
    for (const [of, text] of [['_shared', shared], ['app', own]] as const) {
      await rm(path(of), { force: true });
      if (text !== undefined) {
        await writeFile(path(of), text);
      }
    }
  };
  try {
    await work({ dashboard, put, path, config });
  } finally {
    await dashboard.close();
  }
}

const read = async ({ dashboard }: Site): Promise<WorkflowViewSelection> => JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', dashboard.url))).body).selection;
async function readOk(site: Site): Promise<Ok> {
  const selection = await read(site);
  assert.ok(selection.state === 'ok', JSON.stringify(selection));
  return selection;
}
const post = async ({ dashboard }: Site, path: string, body: unknown): Promise<{ status: number; text: string; answer: any }> => {
  const reply = await act(dashboard.url, path, body);
  return { status: reply.status, text: reply.body, answer: JSON.parse(reply.body) };
};

// The page's workflow requests answered by the dashboard until it makes no more; one that makes 50
// requests meanwhile fails.
async function deliver(page: Page, { dashboard }: Site, from = 0): Promise<number> {
  let next = from;
  await page.flush();
  while (next < page.requests.length) {
    assert.ok(next - from < 50, `the page goes on asking: ${page.requests.slice(-3).map((request) => `${request.method} ${request.path}`).join(', ')}`);
    const request = page.requests[next]!;
    next += 1;
    if (request.path.startsWith('api/workflows') || request.path.startsWith('api/workspaces/') || request.path === 'api/skills') {
      const reply = await (request.method === 'GET' ? fetchRaw(new URL(request.path, dashboard.url)) : act(dashboard.url, request.path, undefined, { body: request.body! }));
      request.respond(reply.status, reply.body);
      await page.flush();
    }
  }
  return next;
}

// The page opened at the hash, with the jobs given; its first read of the workflow still to be answered.
async function openPage(hash = '#workflow', jobs: unknown[] = []): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs } : undefined));
  page.location.hash = hash;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  return page;
}

async function shownPage(site: Site, hash = '#workflow'): Promise<Page> {
  const page = await openPage(hash);
  await deliver(page, site);
  return page;
}

const root = (page: Page): FakeElement => page.$('workflow');
const control = (page: Page, name: string): FakeElement => root(page).querySelectorAll('button, textarea').find((node) => node.dataset.wf === name)!;
// A fold under the text, opened.
function foldOpen(page: Page, name: 'lines' | 'whole'): FakeElement {
  const fold = root(page).querySelectorAll('details.wy-fold').find((node) => node.dataset.fold === name)!;
  if (!fold.open) {
    fold.open = true;
    fold.dispatch('toggle');
  }
  return fold;
}
// The line above the whole workflow in force, in the YAML view.
const yamlLine = (page: Page): string => foldOpen(page, 'whole').querySelector('.wf-def p')!.textContent;

// The part of the details with the settings of what is selected, and its rows by name.
const settingsPart = (page: Page): FakeElement => root(page).querySelectorAll('.wf-inspector .wf-part').find((node) => node.querySelector('h4')!.textContent === 'Settings')!;
function rows(page: Page): Record<string, FakeElement> {
  const cells = settingsPart(page).querySelectorAll('dt, dd');
  return Object.fromEntries(cells.flatMap((name, index) => (index % 2 === 0 ? [[name.textContent, cells[index + 1]!]] : [])));
}
// A row's value with its origin, without the controls and the sentences under it.
function valueOf(row: FakeElement): string {
  const under = row.querySelectorAll('p').map((node) => node.textContent).join('');
  return row.querySelector('.wf-value')?.textContent ?? row.textContent.slice(0, row.textContent.length - under.length);
}
const select = (page: Page, key: string): void => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === key)!.click();

// The settings a step's or a planning stage's details show, by name.
function details(page: Page, key: string): Record<string, string> {
  select(page, key);
  return Object.fromEntries(Object.entries(rows(page)).map(([name, row]) => [name, valueOf(row)]));
}

// Each planning value a settings file can set: its stage and field, the value of the shared file and
// the workspace's, and its row in the details with the words of each. top: the file has it directly
// under planning, though the answer and the page have it at the stage.
const VALUES: Array<{ stage: string; field: string[]; shared: unknown; own: unknown; row: string; words: [string, string]; top?: true }> = [
  { stage: 'task_check', field: ['enabled'], shared: false, own: true, row: 'Automatic checks in this workspace', words: ['off', 'on'] },
  { stage: 'task_check', field: ['executor'], shared: 'codex', own: 'claude', row: 'Who checks', words: ['Codex alone', 'Claude alone'] },
  { stage: 'task_check', field: ['claude', 'model'], shared: 'claude-common', own: 'claude-own', row: 'Claude model', words: ['claude-common', 'claude-own'] },
  { stage: 'task_check', field: ['claude', 'effort'], shared: 'medium', own: 'low', row: 'Claude effort', words: ['medium', 'low'] },
  { stage: 'task_check', field: ['codex', 'model'], shared: 'gpt-common', own: 'gpt-own', row: 'Codex model', words: ['gpt-common', 'gpt-own'] },
  { stage: 'task_check', field: ['codex', 'effort'], shared: 'medium', own: 'low', row: 'Codex effort', words: ['medium', 'low'] },
  { stage: 'task_check', field: ['claude', 'max_turns'], shared: 40, own: 90, row: 'Claude turn limit', words: ['40', '90'] },
  { stage: 'task_check', field: ['rules_max_bytes'], shared: 200_000, own: 300_000, row: 'Rules budget (plan check and Start)', words: ['200,000 bytes', '300,000 bytes'], top: true },
  { stage: 'plan_revision', field: ['enabled'], shared: true, own: false, row: 'Revision in this workspace', words: ['on', 'off'] },
  { stage: 'plan_revision', field: ['executor'], shared: 'codex', own: 'codex', row: 'Who revises', words: ['codex', 'codex'] },
  { stage: 'plan_revision', field: ['rounds'], shared: 4, own: 2, row: 'Rounds', words: ['4', '2'] },
  { stage: 'plan_revision', field: ['model'], shared: 'gpt-common', own: 'gpt-own', row: 'Codex model', words: ['gpt-common', 'gpt-own'] },
  { stage: 'plan_revision', field: ['effort'], shared: 'high', own: 'low', row: 'Codex effort', words: ['high', 'low'] },
  { stage: 'approval', field: ['mode'], shared: 'required', own: 'advisory', row: 'Approval mode', words: ['required', 'advisory'] },
  { stage: 'request', field: ['planning_source'], shared: 'jira', own: 'planner', row: 'Plan source', words: ['a Jira issue', 'a planner session'] },
];
// The words of an origin, which the rail does not hold.
const ORIGINS = /set for this workspace|shared settings|whole factory|the factory's own|this step|Workspace overlay/i;
const nameOf = ({ stage, field }: (typeof VALUES)[number]): string => [stage, ...field].join('.');

// The planning block of a settings file with these values.
function planning(values: typeof VALUES, of: 'shared' | 'own'): Body {
  const block: Record<string, unknown> = {};
  for (const value of values) {
    const stage = value.top === true ? block : (block[value.stage] ??= {}) as Record<string, unknown>;
    const [first, second] = value.field as [string, string?];
    if (second === undefined) {
      stage[first] = value[of];
    } else {
      stage[first] = { ...(stage[first] as Body | undefined), [second]: value[of] };
    }
  }
  return { planning: block };
}

// Where the answer says each value of VALUES comes from.
function sources(selection: Ok): Record<string, string> {
  const stage = (id: string) => selection.planning!.stages.find((item) => item.id === id)!;
  return Object.fromEntries(VALUES.map((value) => {
    const at = stage(value.stage);
    if (at.revision_policy !== null) {
      return [nameOf(value), at.revision_policy[value.field[0] as keyof typeof at.revision_policy].source];
    }
    const policy = at.policy as unknown as Record<string, any> | null;
    const item = at.approval_mode ?? at.planning_source ?? value.field.reduce<any>((from, key) => from[key], policy);
    return [nameOf(value), item.from];
  }));
}

test('the planning values: each one the shared file set is shared in the answer and "from the shared settings" on the page; the one the workspace states is its overlay\'s, the others stay shared; a file that extends the template names no shared one', async () => {
  await withSite(async (site) => {
    const common = file('classic', planning(VALUES, 'shared'));
    const all = (source: string) => Object.fromEntries(VALUES.map((value) => [nameOf(value), source]));
    // changed: the values the workspace states over the shared file; none: no file of its own.
    const check = async (changed: typeof VALUES): Promise<void> => {
      await site.put(common, changed.length === 0 ? undefined : file('shared', planning(changed, 'own')));
      const expected = { ...all('shared'), ...Object.fromEntries(changed.map((value) => [nameOf(value), 'overlay'])) };
      assert.deepEqual(sources(await readOk(site)), expected);
      const page = await shownPage(site);
      const shown = Object.fromEntries([...new Set(VALUES.map(({ stage }) => stage))].map((stage) => [stage, details(page, `plan:${stage}`)]));
      for (const value of VALUES) {
        const own = changed.includes(value);
        assert.equal(shown[value.stage]![value.row], `${value.words[own ? 1 : 0]} · ${own ? 'set for this workspace' : 'from the shared settings'}`, `${nameOf(value)}, changed: ${changed.map(nameOf).join(' ')}`);
      }
      // The plan check's own row about the revision says the cap's file too; the canvas names none.
      const cap = changed.some((value) => nameOf(value) === 'plan_revision.rounds') ? '2 (set for this workspace)' : '4 (from the shared settings)';
      const off = changed.some((value) => nameOf(value) === 'plan_revision.enabled');
      assert.ok(shown.task_check!['Plan revision']!.includes(off ? 'off in this workspace' : cap), shown.task_check!['Plan revision']);
      assert.doesNotMatch(root(page).querySelector('.wp-railcard')!.textContent, ORIGINS);
    };
    await check([]);
    for (const value of VALUES) {
      await check([value]);
    }
    await check(VALUES);
    await site.put(common, file('classic', planning(VALUES, 'own')));
    assert.deepEqual(sources(await readOk(site)), all('overlay'));
  });
});

const stepIn = (selection: Ok, id: string): WorkflowViewStep => selection.nodes.find((node): node is WorkflowViewStep => node.type === 'step' && node.id === id)!;
const own = (step: WorkflowViewStep): unknown[] => [step.model, step.model_from, step.model_in, step.effort, step.effort_from, step.effort_in];

test('a step\'s own model and effort: model_in and effort_in name the shared file, the workspace\'s or none for the template\'s value, each on its own, an inserted step\'s too, and the page says so', async () => {
  await withSite(async (site) => {
    const shared = file('classic', {
      steps: { implement: { model: 'common', effort: 'high' }, claude_review: { model: 'common', effort: 'high' }, simplify: { model: 'common' } },
      insert_after: [{ after: 'clean', step: { id: 'polish', executor: 'claude', action: 'simplify', model: 'common', effort: 'high' } }],
    });
    await site.put(shared);
    const inherited = await readOk(site);
    for (const id of ['implement', 'claude_review', 'polish']) {
      assert.deepEqual(own(stepIn(inherited, id)), ['common', 'step', 'shared', 'high', 'step', 'shared'], id);
    }
    const first = await shownPage(site);
    assert.deepEqual([details(first, 'implement').Model, details(first, 'implement').Effort], ['common · from the shared settings', 'high · from the shared settings']);

    await site.put(shared, file('shared', { steps: { implement: { effort: 'low' }, claude_review: { model: 'own', effort: 'high' }, polish: { model: 'own' }, simplify: { model: null } } }));
    const changed = await readOk(site);
    assert.deepEqual(own(stepIn(changed, 'implement')), ['common', 'step', 'shared', 'low', 'step', 'overlay']);
    // The same number the shared file has, stated by the workspace: the workspace's.
    assert.deepEqual(own(stepIn(changed, 'claude_review')), ['own', 'step', 'overlay', 'high', 'step', 'overlay']);
    assert.deepEqual(own(stepIn(changed, 'polish')), ['own', 'step', 'overlay', 'high', 'step', 'shared']);
    // Set back to none, and never set: no value of the step's own, so no file.
    assert.deepEqual([stepIn(changed, 'simplify').model, stepIn(changed, 'simplify').model_in, stepIn(changed, 'fix').model_in, stepIn(changed, 'fix').effort_in], [null, null, null, null]);
    const page = await shownPage(site);
    assert.deepEqual([details(page, 'implement').Model, details(page, 'implement').Effort], ['common · from the shared settings', 'low · set for this workspace']);
    assert.deepEqual([details(page, 'polish').Model, details(page, 'polish').Effort], ['own · set for this workspace', 'high · from the shared settings']);
    assert.doesNotMatch(root(page).querySelector('.wp-railcard')!.textContent, ORIGINS);

    // The classic template gives no step a value of its own: the same template with one.
    const template = (await readFile(CLASSIC, 'utf8')).replace(/( +- id: implement\n +executor: claude\n +action: implement\n +model:) null\n/, '$1 from-template\n');
    const loaded = buildWorkflow('classic', template, { workspace: 'app', text: file('classic', { steps: { implement: { effort: 'low' } } }) });
    const selection = projectWorkflowView('app', loaded, { read_checkout: '/srv/app' }, site.config);
    assert.deepEqual(own(stepIn(selection, 'implement')), ['from-template', 'step', null, 'low', 'step', 'overlay']);
    const templated = await openPage();
    templated.requests.find((request) => request.path === 'api/workflows')!.respond(200, { workspaces: ['app'], selection, can_edit_overlay: false });
    await templated.flush();
    assert.deepEqual([details(templated, 'implement').Model, details(templated, 'implement').Effort], ['from-template · the factory\'s own', 'low · set for this workspace']);
  });
});

test('a step\'s skills: its list with the settings file that set it, an empty one too, else the template\'s, none where there is no list or the launch uses none; Preview and Save refuse a skill that is not installed and a list at such a step', async () => {
  await withSite(async (site) => {
    const skills = (selection: Ok, id: string): unknown[] => { const step = stepIn(selection, id); return [step.skills, step.skills_from, step.skills_in]; };
    const shared = file('classic', { steps: { fix: { skills: ['tdd'] }, claude_review: { skills: ['code-review', 'grilling'] } } });
    await site.put(shared, file('shared', { steps: { claude_review: { skills: [] } } }));
    // An earlier choice by role says nothing about a step any more.
    await writeFile(join(site.config.stateDir, 'skill-roles.json'), JSON.stringify({ version: 1, roles: { codex_gate: ['prototype'] } }));
    const selection = await readOk(site);
    const implementer = ['implement', 'tdd', 'code-review', 'grilling'];
    assert.deepEqual(['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate'].map((id) => skills(selection, id)), [
      [implementer, 'step', null], [['tdd'], 'step', 'shared'], [implementer, 'step', null], [[], 'step', 'overlay'], [['code-review'], 'step', null],
    ]);
    assert.deepEqual(['simplify', 'last_review', 'tests', 'commit'].map((id) => skills(selection, id)), Array(4).fill([[], null, null]));
    const page = await shownPage(site);
    assert.deepEqual(['implement', 'fix', 'claude_review', 'codex_gate', 'simplify'].map((id) => details(page, id).Skills), [
      'implement, tdd, code-review, grilling · the factory\'s own', 'tdd · from the shared settings', 'none · set for this workspace', 'code-review · the factory\'s own', undefined,
    ]);

    // Another template's step without a list has no skill and no row, whatever the step: nothing fills one in.
    const template = (await readFile(CLASSIC, 'utf8')).replace(/( +- id: implement\n(?: +[a-z]+: [a-z]+\n)+) +skills: .*\n/, '$1');
    const byTemplate = projectWorkflowView('app', buildWorkflow('classic', template), { read_checkout: '/srv/app' }, site.config);
    assert.deepEqual([skills(byTemplate, 'implement'), skills(byTemplate, 'fix')], [[[], null, null], [implementer, 'step', null]]);
    const templated = await openPage();
    templated.requests.find((request) => request.path === 'api/workflows')!.respond(200, { workspaces: ['app'], selection: byTemplate, can_edit_overlay: false });
    await templated.flush();
    assert.equal(details(templated, 'implement').Skills, undefined);

    // A step given to an executor that takes no skills: the template's list is passed over, with no row.
    await site.put(undefined, file('classic', {
      bindings: { executors: { gemini: { kind: 'agent', handler: 'gemini' } }, actions: { codex_gate: { executor: 'gemini', handler: 'codex_gate' } } }, steps: { codex_gate: { executor: 'gemini' } },
    }));
    assert.deepEqual(skills(await readOk(site), 'codex_gate'), [[], null, null]);
    assert.equal(details(await shownPage(site), 'codex_gate').Skills, undefined);
    await site.put(shared, file('shared', { steps: { claude_review: { skills: [] } } }));

    const saved = await readFile(site.path('app'), 'utf8');
    const { sha256 } = JSON.parse((await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body) as { sha256: string };
    for (const [steps, message] of [
      [{ fix: { skills: ['tdd', 'absent'] } }, 'Skill 2 is not installed (sf skills lists the installed ones).'],
      [{ design_review: { skills: ['tdd'] } }, "This step's launch takes no skills."],
    ] as const) {
      const content = file('shared', { steps });
      const preview = await post(site, `${OVERLAY_API}/validate`, { content });
      assert.deepEqual([preview.answer.result.valid, preview.answer.result.diagnostic.code, preview.answer.result.diagnostic.message], [false, 'overlay_invalid', message]);
      assert.equal(typeof preview.answer.result.diagnostic.line, 'number', message);
      const save = await post(site, OVERLAY_API, { content, sha256 });
      assert.notEqual(save.status, 200, save.text);
      assert.ok(save.text.includes(message.replaceAll('"', '\\"')), save.text);
      assert.equal(await readFile(site.path('app'), 'utf8'), saved);
    }
  });
});

test('Simplify and the last review: a list of the shared file, of the workspace\'s own and an empty one, each with its file in the answer and in the row Skills; a last review with a list has no row "Last review skill"; without a list neither step has a row Skills, and that row is there', async () => {
  await withSite(async (site) => {
    const STEPS = ['simplify', 'last_review'] as const;
    const list = (base: string, skills: string[]): string => file(base, { steps: Object.fromEntries(STEPS.map((id) => [id, { skills: [...skills] }])) });
    // The step's list, its place and its file in the answer, and whether its settings have last_review_skill's field.
    const answer = (selection: Ok, id: string): unknown[] => { const step = stepIn(selection, id); return [step.skills, step.skills_from, step.skills_in, step.action_settings.some(({ field }) => field === 'skill')]; };
    const check = async (expected: unknown[], row: string | undefined, key: boolean): Promise<void> => {
      const selection = await readOk(site);
      assert.deepEqual(STEPS.map((id) => answer(selection, id)), [[...expected, false], [...expected, key]]);
      const page = await shownPage(site);
      const rows = STEPS.map((id) => details(page, id));
      assert.deepEqual(rows.map((step) => step.Skills), [row, row]);
      assert.deepEqual(rows.map((step) => Object.hasOwn(step, 'Last review skill')), [false, key]);
    };
    await site.put(undefined);
    await check([[], null, null], undefined, true);
    await site.put(list('classic', ['tdd']));
    await check([['tdd'], 'step', 'shared'], 'tdd · from the shared settings', false);
    await site.put(list('classic', ['tdd']), list('shared', ['grilling', 'tdd']));
    await check([['grilling', 'tdd'], 'step', 'overlay'], 'grilling, tdd · set for this workspace', false);
    await site.put(list('classic', ['tdd']), list('shared', []));
    await check([[], 'step', 'overlay'], 'none · set for this workspace', false);
    await site.put(list('classic', []));
    await check([[], 'step', 'shared'], 'none · from the shared settings', false);
    // The words of the last review's step.
    const page = await shownPage(site);
    root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === 'last_review')!.click();
    assert.match(root(page).querySelector('.wf-inspector')!.textContent, /Claude reviews the finished change once more by the skills set for it\./);
    assert.match(root(page).textContent, /when it has a skill/);
  });
});

test('the line above the YAML names the settings files that take part, and the answer says so: neither, the workspace\'s alone (the shared file there but not extended), the shared one, both', async () => {
  await withSite(async (site) => {
    const shared = file('classic', { limits: { review_max_turns: 8 } });
    for (const [common, mine, words, flags] of [
      [undefined, undefined, 'no workspace overlay', [false, false]],
      [shared, file('classic'), 'with the workspace overlay', [false, true]],
      [shared, undefined, 'with the shared settings', [true, false]],
      [shared, file('shared'), 'with the shared settings and the workspace overlay', [true, true]],
    ] as const) {
      await site.put(common, mine);
      const selection = await readOk(site);
      assert.deepEqual([selection.shared, selection.overlay], flags, words);
      assert.equal(yamlLine(await shownPage(site, '#workflow?view=yaml')), `Read-only: template classic, schema version 1, ${words}; without command bodies, credentials or settings' values.`);
    }
  });
});

test('Fix and the Claude review: a list of the shared file, of the workspace\'s own and an empty one, each with its file in the answer and with who set it in the row Skills; without one the row names the factory\'s own', async () => {
  await withSite(async (site) => {
    const STEPS = ['fix', 'claude_review'] as const;
    const list = (base: string, skills: string[]): string => file(base, { steps: Object.fromEntries(STEPS.map((id) => [id, { skills: [...skills] }])) });
    const answer = (selection: Ok, id: string): unknown[] => { const step = stepIn(selection, id); return [step.skills, step.skills_from, step.skills_in]; };
    const check = async (expected: unknown[], row: string): Promise<void> => {
      const selection = await readOk(site);
      assert.deepEqual(STEPS.map((id) => answer(selection, id)), [expected, expected]);
      const page = await shownPage(site);
      assert.deepEqual(STEPS.map((id) => details(page, id).Skills), [row, row]);
    };
    await site.put(undefined);
    const page = await shownPage(site);
    assert.deepEqual(STEPS.map((id) => details(page, id).Skills), ['implement, tdd, code-review, grilling · the factory\'s own', 'code-review · the factory\'s own']);
    await site.put(list('classic', ['tdd']));
    await check([['tdd'], 'step', 'shared'], 'tdd · from the shared settings');
    await site.put(list('classic', ['tdd']), list('shared', ['grilling', 'tdd']));
    await check([['grilling', 'tdd'], 'step', 'overlay'], 'grilling, tdd · set for this workspace');
    await site.put(list('classic', ['tdd']), list('shared', []));
    await check([[], 'step', 'overlay'], 'none · set for this workspace');
    await site.put(list('classic', []));
    await check([[], 'step', 'shared'], 'none · from the shared settings');
  });
});

test('a fault in the shared file: the page names the file with its line and column, Preview its name and the message without a position, Save refuses and leaves the workspace\'s file as it was; no answer quotes the file', async () => {
  await withSite(async (site) => {
    const head = 'schema_version: 1\nextends: classic\n';
    for (const [text, at, message] of [
      [`${head}steps:\n  ${SENTINEL}: [\n`, /^workflows\/_shared\.yaml:\d+:\d+$/, /^Invalid YAML \([A-Z_]+\)\.$/],
      [`${head}# ${SENTINEL}\nlimits:\n  calibrated_budget: true\n`, /^workflows\/_shared\.yaml:5:3$/, /^Set per workspace: the shared settings file cannot set limits\.calibrated_budget\.$/],
      // The refused field's path has the step's name: the message describes the field instead.
      ...['null', `{command: ${SENTINEL}, port: 4000}`].map((value) => [`${head}steps:\n  ${SENTINEL}:\n    preview: ${value}\n`, /^workflows\/_shared\.yaml:5:5$/, /^Set per workspace: the shared settings file cannot set a step's preview\.$/] as const),
    ] as const) {
      for (const mine of [undefined, file('shared')]) {
        await site.put(text, mine);
        const selection = await read(site);
        assert.ok(selection.state === 'invalid');
        const { file: name, line, column } = selection.diagnostic;
        assert.match(`${name}:${line}:${column}`, at);
        const page = await shownPage(site);
        assert.ok(root(page).querySelector('.st-body')!.textContent.includes(`First problem at ${SHARED}:${line}:${column}. 1 problem.`), root(page).querySelector('.st-body')!.textContent);

        const draft = file('shared', { limits: { review_max_turns: 5 } });
        const preview = await post(site, `${OVERLAY_API}/validate`, { content: draft });
        const { diagnostic } = preview.answer.result;
        assert.deepEqual([preview.status, preview.answer.result.valid, Object.keys(diagnostic)], [200, false, ['code', 'message']]);
        assert.equal(diagnostic.code, 'overlay_invalid');
        assert.ok(diagnostic.message.startsWith(`${SHARED}: `));
        assert.match(diagnostic.message.slice(SHARED.length + 2), message);

        const before = JSON.parse((await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body);
        const save = await post(site, OVERLAY_API, { content: draft, sha256: before.sha256 });
        assert.deepEqual([save.status, save.answer], [400, { ok: false, error: { code: 'overlay_invalid', message: diagnostic.message } }]);
        assert.equal(await readFile(site.path('app'), 'utf8').catch((error: NodeJS.ErrnoException) => error.code), mine ?? 'ENOENT');
        for (const answer of [JSON.stringify(selection), preview.text, save.text, root(page).textContent]) {
          assert.ok(!answer.includes(SENTINEL));
        }
      }
      // A file that extends the template is not touched by the fault.
      await site.put(text, file('classic'));
      assert.equal((await readOk(site)).shared, false);
    }
    // A fault of the draft itself keeps its position and names no file.
    await site.put(file('classic'));
    assert.deepEqual((await post(site, `${OVERLAY_API}/validate`, { content: `${file('shared')}nope: 1\n` })).answer.result.diagnostic, { code: 'overlay_invalid', message: 'Unknown field.', line: 3, column: 1 });
  });
});

const source = (page: Page): FakeElement => root(page).querySelector('textarea')!;
// A text typed into the field, its check due.
const write = (page: Page, text: string): void => {
  source(page).value = text;
  source(page).dispatch('input');
};
// The same, checked, as after the wait of a person who stopped typing.
async function writeChecked(form: Form, text: string): Promise<void> {
  write(form.page, text);
  form.page.tick(300);
  await form.settle();
}
// The cursor put on a line of the text, by a click there.
function cursorTo(page: Page, line: number): void {
  const at = source(page).value.split('\n').slice(0, line - 1).reduce((sum, each) => sum + each.length + 1, 0);
  source(page).setSelectionRange(at, at);
  source(page).dispatch('click');
}
// The line the mark of the cursor is on.
const lineAt = (page: Page): number => Number(root(page).querySelector('.wy-layer li.cur')?.dataset.line);
// What the YAML view says under the file's name, and in the panel beside the text.
const holds = (page: Page): string => root(page).querySelector('.wy-holds')!.textContent;
const panel = (page: Page): string => root(page).querySelector('.wf-inspector')!.textContent;
// The bar's word of the unsaved changes or of a Save; empty without a bar.
const status = (page: Page): string => root(page).querySelector('.fm-bar .fm-status')?.textContent ?? '';
const lede = (page: Page): string => root(page).querySelector('.jhead .t2')!.textContent;
const added = (page: Page): string[] => foldOpen(page, 'lines').querySelectorAll('.r.add').map((row) => row.querySelector('.c')!.textContent);

test('the YAML view of a workspace without a file: the text to start from extends the shared file wherever its entry exists, a broken one too, else it stands on its own; it is no unsaved change and opening it writes nothing; Save writes it with the first change', async () => {
  await withSite(async (site) => {
    const EXTENDS_SHARED = 'schema_version: 1\nextends: shared\n';
    const EXTENDS_CLASSIC = 'schema_version: 1\nextends: classic\n';
    const overlayRead = async () => JSON.parse((await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body);
    // The YAML view opened by its button: the file read once, with its check, after the page where that
    // has an error; the answers' count.
    const open = async (): Promise<[Page, number]> => {
      const page = await openPage();
      const at = await deliver(page, site);
      const broken = root(page).querySelector('.wp-railcard') === null;
      control(page, 'yaml').click();
      const to = await deliver(page, site, at);
      assert.deepEqual(page.requests.slice(at).map((request) => `${request.method} ${request.path}`), [...(broken ? ['GET api/workflows?workspace=app'] : []), `GET ${OVERLAY_API}`]);
      return [page, to];
    };
    const opened = (page: Page, text: string): void => {
      assert.deepEqual([source(page).value, holds(page), root(page).querySelector('.fm-bar') === null, foldOpen(page, 'lines').hidden], [text, 'app has no file of its own yet. Save writes this one.', true, true]);
    };

    await site.put(file('classic', { steps: { implement: { model: 'common' } } }));
    const first = await overlayRead();
    assert.deepEqual([first.content, first.sha256, first.starter, first.check.valid], [null, null, EXTENDS_SHARED, true]);
    const [good, at] = await open();
    opened(good, EXTENDS_SHARED);
    assert.ok(panel(good).startsWith('This line'));
    // Ctrl+S has nothing to save.
    good.key('s', { ctrlKey: true });
    assert.equal(await deliver(good, site, at), at);
    assert.equal(await readFile(site.path('app'), 'utf8').catch(() => null), null);
    // An edit is a change, its undoing none; the next one is saved as it stands.
    write(good, `${EXTENDS_SHARED}# mine\n`);
    assert.equal(root(good).querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/app.yaml, a new file');
    write(good, EXTENDS_SHARED);
    assert.ok(root(good).querySelector('.fm-bar') === null);
    write(good, `${EXTENDS_SHARED}# mine\n`);
    good.tick(300);
    const checked = await deliver(good, site, at);
    assert.deepEqual(added(good), ['schema_version: 1', 'extends: shared', '# mine']);
    control(good, 'save').click();
    await deliver(good, site, checked);
    assert.equal(root(good).querySelector('.fm-status')!.textContent, 'Saved workflows/app.yaml.');
    assert.equal(await readFile(site.path('app'), 'utf8'), `${EXTENDS_SHARED}# mine\n`);
    assert.equal(holds(good), 'Only what app sets apart. Everything else comes from what this file extends.');
    // With a file of its own the read gives no starter.
    const saved = await overlayRead();
    assert.deepEqual([Object.keys(saved), saved.content], [['content', 'sha256', 'check'], `${EXTENDS_SHARED}# mine\n`]);

    // The page itself loads, for no file of the workspace goes by the broken one yet.
    await site.put(undefined);
    await symlink(join(site.path('app'), '..', 'nowhere.yaml'), site.path('_shared'));
    const linked = await overlayRead();
    assert.deepEqual([linked.content, linked.starter, linked.check], [null, EXTENDS_SHARED, { valid: false, diagnostic: { code: 'overlay_invalid', message: `${SHARED}: The workflow file is a symbolic link.` } }]);
    const [broken] = await open();
    opened(broken, EXTENDS_SHARED);
    assert.equal(panel(broken), `Error${SHARED}: The workflow file is a symbolic link.The values show here again once it is repaired.`);

    await site.put(undefined);
    assert.equal((await overlayRead()).starter, EXTENDS_CLASSIC);
    const [plain] = await open();
    opened(plain, EXTENDS_CLASSIC);
  });
});

// ---------- The form ----------

// The page over a site: settle has the dashboard answer every request, next gives the test the
// next unanswered one, pass has the dashboard answer that one.
interface Form {
  page: Page;
  settle(): Promise<void>;
  next(): Promise<FetchRequest>;
  pass(request: FetchRequest): Promise<void>;
  // The file's read answered without its check, as where the workspace's checkout is gone: the page
  // then asks for the check itself.
  unchecked(request: FetchRequest): Promise<void>;
}
async function openForm(site: Site, hash = '#workflow', jobs: unknown[] = []): Promise<Form> {
  const page = await openPage(hash, jobs);
  let at = 0;
  const form: Form = {
    page,
    settle: async () => {
      at = await deliver(page, site, at);
    },
    next: async () => {
      await page.flush();
      const found = page.requests.findIndex((request, index) => index >= at && request.path.startsWith('api/work'));
      assert.notEqual(found, -1, 'no request is waiting');
      at = found + 1;
      return page.requests[found]!;
    },
    pass: async (request) => {
      const reply = await (request.method === 'GET' ? fetchRaw(new URL(request.path, site.dashboard.url)) : act(site.dashboard.url, request.path, undefined, { body: request.body! }));
      request.respond(reply.status, reply.body);
      await page.flush();
    },
    unchecked: async (request) => {
      assert.ok(request.method === 'GET' && request.path.endsWith('/workflow-overlay'), request.path);
      request.respond(200, { ...JSON.parse((await fetchRaw(new URL(request.path, site.dashboard.url))).body), check: null });
      await page.flush();
    },
  };
  await form.settle();
  return form;
}

const IMPLEMENT_EFFORT = 'steps.implement.effort';
const IMPLEMENT_MODEL = 'steps.implement.model';
// An element of the page by its data-wf.
const named = (page: Page, name: string): FakeElement | undefined => root(page).all().find((node) => node.dataset.wf === name);
// A value's control: a name or a level, or "name", "use" and "back".
const pickOf = (page: Page, at: string, name: string): FakeElement | undefined => named(page, `fm:${at}=${name}`);
const partOfRow = (page: Page, at: string, part: 'name' | 'use' | 'back'): FakeElement | undefined => named(page, `fm:${at}:${part}`);
// The names of a row's group with the pressed one marked by a star.
const offered = (page: Page, at: string): string[] => root(page).all().filter((node) => node.dataset.wf?.startsWith(`fm:${at}=`) === true)
  .map((node) => `${node.textContent}${node.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);
const noteOf = (page: Page, at: string): string => named(page, `row:${at}`)!.querySelector('.fm-note')!.textContent;
const onRail = (page: Page, at: string): string | undefined => named(page, `rail:${at}`)?.textContent;
const focused = (page: Page): string | undefined => page.document.activeElement?.dataset.wf;
// The effort the panel beside the text shows, for the step at its cursor.
const onPanel = (page: Page): string | undefined => (settingsPart(page) === undefined ? undefined : valueOf(rows(page).Effort!));
const barOf = (page: Page): FakeElement | null => root(page).querySelector('.fm-bar');
// Whether the page has a bar. No assertion compares an element itself: one holds the whole page, and
// a comparison that fails would print it, which takes all the memory there is instead of failing.
const barShown = (page: Page): boolean => barOf(page) !== null;
const barLines = (page: Page): string[] => root(page).querySelectorAll('.fm-bar .fm-changes li').map((node) => node.textContent);
const barSays = (page: Page): string => root(page).querySelector('.fm-bar .fm-status')!.textContent;
const barButtons = (page: Page): string[] => root(page).querySelectorAll('.fm-bar button').map((node) => `${node.textContent}${node.disabled ? ' (off)' : ''}`);
const ownText = (site: Site): Promise<string | null> => readFile(site.path('app'), 'utf8').catch(() => null);
const type = (page: Page, at: string, name: string): void => {
  const field = partOfRow(page, at, 'name')!;
  field.value = name;
  field.dispatch('input');
};
const RUNS = 'Jobs, plan checks and plan revisions that start after Save take these values; running ones keep theirs. A plan revision that these values no longer allow stops.';
const HEAD = 'schema_version: 1\nextends: classic\n';
// A workspace's file that sets Implement's effort alone.
const effort = (level: string): string => `${HEAD}steps:\n  implement:\n    effort: ${level}\n`;
const COMMON = file('classic', { steps: { implement: { model: 'claude-opus-5-6[1m]', effort: 'high' } } });

test('the form in a workspace without a file: the rail\'s value opens its row with the focus on the pressed level; a click shows the old and the new value without a setting\'s name, the rail "only here, not saved"; Save writes a file that extends the shared one with that value alone; Undo all at once', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site);
    const { page } = form;
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), named(page, `rail:${IMPLEMENT_EFFORT}`)!.getAttribute('aria-label'), barShown(page)], ['Effort high', 'Implement: Effort high', false]);
    named(page, `rail:${IMPLEMENT_EFFORT}`)!.click();
    assert.equal(root(page).querySelector('.wf-inspector h3')!.textContent, 'Implement');
    assert.deepEqual([focused(page), offered(page, IMPLEMENT_EFFORT)], [`fm:${IMPLEMENT_EFFORT}=high`, ['low', 'medium', 'high*', 'xhigh', 'max']]);
    // The level in force does nothing.
    const before = page.requests.length;
    pickOf(page, IMPLEMENT_EFFORT, 'high')!.click();
    await page.flush();
    assert.equal(page.requests.length, before);

    // The page and the details stay scrolled where they were.
    root(page).querySelector('.form2')!.scrollTop = 120;
    root(page).querySelector('.wf-inspector')!.scrollTop = 40;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    assert.deepEqual([root(page).querySelector('.form2')!.scrollTop, root(page).querySelector('.wf-inspector')!.scrollTop], [120, 40]);
    assert.deepEqual(page.requests.slice(before).map((request) => `${request.method} ${request.path}`), [`GET ${OVERLAY_API}`, `POST ${OVERLAY_API}/validate`]);
    assert.deepEqual(JSON.parse(page.requests.at(-1)!.body!), { content: 'schema_version: 1\nextends: shared\n', change: { at: IMPLEMENT_EFFORT, value: 'low' } });
    assert.equal(barOf(page)!.querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/app.yaml, a new file');
    assert.deepEqual(barLines(page), ['Implement, Effort: high · from the shared settings → low · set for this workspace']);
    assert.ok(barOf(page)!.textContent.includes('YAML shows every changed line.') && barOf(page)!.textContent.includes(RUNS));
    assert.deepEqual([barSays(page), barButtons(page)], ['The draft passes its checks; it is not saved yet.', ['Save', 'Undo all']]);
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), focused(page), offered(page, IMPLEMENT_EFFORT)], ['Effort low only here, not saved', `fm:${IMPLEMENT_EFFORT}=low`, ['low*', 'medium', 'high', 'xhigh', 'max']]);
    assert.equal(await ownText(site), null);

    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    effort: low\n');
    assert.deepEqual([barSays(page), barButtons(page), barOf(page)!.textContent.includes(RUNS), focused(page)], ['Saved workflows/app.yaml.', [], true, 'bar']);
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), valueOf(rows(page).Effort!)], ['Effort low only here', 'low · set for this workspace']);

    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    await form.settle();
    assert.equal(barOf(page)!.querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/app.yaml');
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), barLines(page)], ['Effort max only here, not saved', ['Implement, Effort: low · set for this workspace → max · set for this workspace']]);
    const asked = page.requests.length;
    named(page, 'undo')!.click();
    // At once and without a read, the bar with the focus and the way back.
    assert.deepEqual([barSays(page), barButtons(page), focused(page), onRail(page, IMPLEMENT_EFFORT), heading(page)], ['Your changes in workflows/app.yaml are undone.', ['Bring them back'], 'bar', 'Effort low only here', 'Implement']);
    await form.settle();
    assert.equal(page.requests.length, asked);
    assert.equal(await ownText(site), 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    effort: low\n');
  });
});

test('a model: the names in use with their exact names, a typed one by its button or Enter without the spaces around it; one no model can have and one in force already say so and keep the text; the bar names no setting', async () => {
  await withSite(async (site) => {
    await site.put(file('classic', { steps: { claude_review: { model: 'claude-opus-5-6[1m]' }, codex_gate: { model: 'gpt-common' } } }));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    assert.deepEqual(offered(page, IMPLEMENT_MODEL), ['Opus 5.5 claude-opus-5-5*', 'Opus 5.6 [1m] claude-opus-5-6[1m]']);
    assert.ok(rows(page).Model!.textContent.includes('Nothing checks this name before a job starts with it.'));
    pickOf(page, IMPLEMENT_MODEL, 'claude-opus-5-6[1m]')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), ['Implement, Model: Opus 5.5 · set for the whole factory → Opus 5.6 [1m] · set for this workspace']);
    assert.doesNotMatch(barOf(page)!.textContent, /SF_|config\.toml/);

    // The button is off while the field is empty; Enter does what it does.
    assert.equal(partOfRow(page, IMPLEMENT_MODEL, 'use')!.disabled, true);
    type(page, IMPLEMENT_MODEL, '  ');
    assert.equal(partOfRow(page, IMPLEMENT_MODEL, 'use')!.disabled, true);
    type(page, IMPLEMENT_MODEL, ' my model ');
    assert.equal(partOfRow(page, IMPLEMENT_MODEL, 'use')!.disabled, false);
    partOfRow(page, IMPLEMENT_MODEL, 'use')!.focus();
    partOfRow(page, IMPLEMENT_MODEL, 'use')!.click();
    await form.settle();
    assert.equal(noteOf(page, IMPLEMENT_MODEL), 'Not changed. A model\'s name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.');
    assert.deepEqual([partOfRow(page, IMPLEMENT_MODEL, 'name')!.value, focused(page)], [' my model ', `fm:${IMPLEMENT_MODEL}:use`]);
    assert.equal(barLines(page).length, 1);
    type(page, IMPLEMENT_MODEL, 'claude-opus-5-6[1m]');
    partOfRow(page, IMPLEMENT_MODEL, 'use')!.click();
    await page.flush();
    assert.equal(noteOf(page, IMPLEMENT_MODEL), 'Not changed. This value is in force already.');
    type(page, IMPLEMENT_MODEL, ' my-model ');
    // The text survives another selection and back.
    select(page, 'fix');
    select(page, 'implement');
    assert.equal(partOfRow(page, IMPLEMENT_MODEL, 'name')!.value, ' my-model ');
    partOfRow(page, IMPLEMENT_MODEL, 'name')!.focus();
    page.key('Enter');
    await form.settle();
    assert.deepEqual([noteOf(page, IMPLEMENT_MODEL), partOfRow(page, IMPLEMENT_MODEL, 'name')!.value, focused(page)], ['', '', `fm:${IMPLEMENT_MODEL}:name`]);
    assert.deepEqual(offered(page, IMPLEMENT_MODEL), ['Opus 5.5 claude-opus-5-5', 'Opus 5.6 [1m] claude-opus-5-6[1m]', 'my-model*']);
    assert.deepEqual(barLines(page), ['Implement, Model: Opus 5.5 · set for the whole factory → my-model · set for this workspace']);
    // A name that may be a path is taken, shown nowhere and offered nowhere; once more it is in force.
    for (const [says, left] of [['', ''], ['Not changed. This value is in force already.', 'a/b/c']]) {
      type(page, IMPLEMENT_MODEL, 'a/b/c');
      partOfRow(page, IMPLEMENT_MODEL, 'use')!.click();
      await form.settle();
      assert.deepEqual([noteOf(page, IMPLEMENT_MODEL), partOfRow(page, IMPLEMENT_MODEL, 'name')!.value], [says, left]);
      assert.deepEqual(offered(page, IMPLEMENT_MODEL), ['Opus 5.5 claude-opus-5-5', 'Opus 5.6 [1m] claude-opus-5-6[1m]']);
      assert.deepEqual(barLines(page), ['Implement, Model: Opus 5.5 · set for the whole factory → <may be a path: not shown> · set for this workspace']);
    }
    // Codex's names only under Codex.
    select(page, 'codex_gate');
    assert.deepEqual(offered(page, 'steps.codex_gate.model'), ['gpt-common*']);
    select(page, 'plan:task_check');
    assert.ok(rows(page)['Claude model']!.textContent.includes('Nothing checks this name before a plan check starts with it.'));
    select(page, 'plan:plan_revision');
    assert.ok(rows(page)['Codex model']!.textContent.includes('Nothing checks this name before a plan revision starts with it.'));
  }, { settings: { SF_MODEL: 'claude-opus-5-5' } });
});

test('a value given back: to the shared file\'s and to the factory\'s, by its button, which names what then holds, and by a click on that value; the focus goes to the value in force, else to the group\'s first; the draft that is the saved text again goes', async () => {
  await withSite(async (site) => {
    const text = 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: my-model # ours\n    effort: low\n  claude_review:\n    effort: low\n';
    await site.put(COMMON, text);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    assert.deepEqual([partOfRow(page, IMPLEMENT_MODEL, 'back')!.textContent, partOfRow(page, IMPLEMENT_EFFORT, 'back')!.textContent], ['Use the shared value: Opus 5.6 [1m]', 'Use the shared value: high']);
    partOfRow(page, IMPLEMENT_EFFORT, 'back')!.focus();
    partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
    await form.settle();
    assert.deepEqual([partOfRow(page, IMPLEMENT_EFFORT, 'back') === undefined, focused(page), onRail(page, IMPLEMENT_EFFORT)], [true,`fm:${IMPLEMENT_EFFORT}=high`, 'Effort high not saved']);
    assert.deepEqual(barLines(page), ['Implement, Effort: low · set for this workspace → high · from the shared settings']);
    // The value underneath, clicked, gives the own one back: no second line for it.
    pickOf(page, IMPLEMENT_MODEL, 'claude-opus-5-6[1m]')!.click();
    await form.settle();
    select(page, 'claude_review');
    assert.equal(partOfRow(page, 'steps.claude_review.effort', 'back')!.textContent, 'Use the factory\'s value: high');
    pickOf(page, 'steps.claude_review.effort', 'high')!.click();
    await form.settle();
    assert.equal(valueOf(rows(page).Effort!), 'high · the factory\'s own (SF_REVIEW_EFFORT is not set)');
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), 'schema_version: 1\nextends: shared\n    # ours\n');

    // A value that nothing gives: no button is pressed, and the focus goes to the first.
    await site.put(undefined, 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: low\n');
    const other = await openForm(site, '#workflow/implement');
    assert.equal(partOfRow(other.page, IMPLEMENT_EFFORT, 'back')!.textContent, 'Use the factory\'s value: Claude Code default');
    partOfRow(other.page, IMPLEMENT_EFFORT, 'back')!.focus();
    partOfRow(other.page, IMPLEMENT_EFFORT, 'back')!.click();
    await other.settle();
    assert.deepEqual([offered(other.page, IMPLEMENT_EFFORT), focused(other.page)], [['low', 'medium', 'high', 'xhigh', 'max'], `fm:${IMPLEMENT_EFFORT}=low`]);
    assert.deepEqual(barLines(other.page), ['Implement, Effort: low · set for this workspace → Claude Code default']);
    // Chosen again: the saved text, so the draft and its bar go.
    pickOf(other.page, IMPLEMENT_EFFORT, 'low')!.click();
    await other.settle();
    assert.deepEqual([barShown(other.page), onRail(other.page, IMPLEMENT_EFFORT)], [false, 'Effort low only here']);
  });
});

test('a typed name that is the value underneath gives the own one back, by Enter as by its button: the focus goes to the value in force, else to the group\'s first, also when the draft goes with it; where the person moved it meanwhile it stays', async () => {
  await withSite(async (site) => {
    const below = 'claude-opus-5-6[1m]';
    const taken = async (form: Form, name: string, by: 'name' | 'use'): Promise<unknown[]> => {
      const { page } = form;
      type(page, IMPLEMENT_MODEL, name);
      partOfRow(page, IMPLEMENT_MODEL, by)!.focus();
      if (by === 'name') {
        page.key('Enter');
      } else {
        partOfRow(page, IMPLEMENT_MODEL, by)!.click();
      }
      await form.settle();
      return [focused(page), partOfRow(page, IMPLEMENT_MODEL, 'name')!.value, partOfRow(page, IMPLEMENT_MODEL, 'back') === undefined, barShown(page)];
    };
    for (const by of ['name', 'use'] as const) {
      // The saved file has a value of its own: the draft is what takes it out.
      await site.put(COMMON, `schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: my-model\n`);
      assert.deepEqual(await taken(await openForm(site, '#workflow/implement'), below, by), [`fm:${IMPLEMENT_MODEL}=${below}`, '', true, true]);
      // The draft alone has one: with it the draft goes, and the page is read again.
      await site.put(COMMON);
      const form = await openForm(site, '#workflow/implement');
      assert.deepEqual(await taken(form, 'my-model', by), [by === 'name' ? `fm:${IMPLEMENT_MODEL}:name` : `fm:${IMPLEMENT_MODEL}=my-model`, '', false, true]);
      assert.deepEqual(await taken(form, below, by), [`fm:${IMPLEMENT_MODEL}=${below}`, '', true, false]);
    }
    // A name underneath that is not shown has no button: the first one.
    await site.put(file('classic', { steps: { implement: { model: 'a/b/c' } } }), 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: my-model\n');
    const hidden = await openForm(site, '#workflow/implement');
    assert.deepEqual([await taken(hidden, 'a/b/c', 'name'), offered(hidden.page, IMPLEMENT_MODEL)], [[`fm:${IMPLEMENT_MODEL}=my-model`, '', true, true], ['my-model']]);

    await site.put(COMMON, 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: my-model\n');
    const moved = await openForm(site, '#workflow/implement');
    type(moved.page, IMPLEMENT_MODEL, below);
    partOfRow(moved.page, IMPLEMENT_MODEL, 'name')!.focus();
    moved.page.key('Enter');
    await moved.page.flush();
    named(moved.page, `rail:${IMPLEMENT_EFFORT}`)!.focus();
    await moved.settle();
    assert.deepEqual([focused(moved.page), onRail(moved.page, IMPLEMENT_MODEL)], [`rail:${IMPLEMENT_EFFORT}`, 'Model Opus 5.6 [1m] not saved']);
  });
});

test('actions whose bindings the workspace\'s file changes or leaves out: the rail, the details, the pressed choices and the buttons that give back say what the step\'s launch takes there; a model named as an effort is a model', async () => {
  const bindings = [
    'bindings:', '  actions:', '    implement: {executor: claude, handler: implement}', '    fix: {executor: claude, handler: fix, settings: {model: SF_REVIEW_MODEL, effort: SF_REVIEW_EFFORT}}', '    mr_text: {executor: claude, handler: mr_text}',
    '    claude_review: {executor: claude, handler: claude_review, settings: {model: SF_REVIEW_EFFORT}}', '    codex_gate: {executor: codex, handler: codex_gate}', '    design_review: {executor: claude, handler: design_review}', '',
  ].join('\n');
  const settings = { SF_MODEL: 'claude-opus-5-5', SF_REVIEW_MODEL: 'claude-sonnet-5-1', SF_REVIEW_EFFORT: 'high', SF_CODEX_MODEL: 'gpt-set', SF_CODEX_EFFORT: 'low' };
  const by = (words: string, setting: string): string => `${words} · set for the whole factory (${setting})`;
  const [SONNET, HIGH] = [by('Sonnet 5.1', 'SF_REVIEW_MODEL'), by('high', 'SF_REVIEW_EFFORT')];
  const [CLAUDE, CODEX] = ['Claude Code default', 'Codex default'];
  const expected: Record<string, [string, string]> = {
    implement: [CLAUDE, CLAUDE], fix: [SONNET, CLAUDE], mr_text: [CLAUDE, CLAUDE], claude_review: [CLAUDE, HIGH], codex_gate: [CODEX, by('low', 'SF_CODEX_EFFORT')], design_review: [SONNET, HIGH],
  };
  await withSite(async (site) => {
    await site.put(undefined, `${HEAD}steps:\n  design_review:\n    enabled: true\n${bindings}`);
    const form = await openForm(site);
    const { page } = form;
    const pressed = (at: string): string[] => offered(page, at).filter((name) => name.endsWith('*'));
    for (const [id, [model, effort]] of Object.entries(expected)) {
      const shown = details(page, id);
      const words = [model, effort].map((text) => text.split(' · ')[0]!);
      assert.deepEqual([shown.Model, shown.Effort], [model, effort], id);
      // On its row, its card or under Implement: the values beside the step's own name.
      const facts = root(page).querySelectorAll('.wp-railcard .wp-facts').find((node) => node.parentNode!.querySelectorAll('button').find((button) => button.dataset.wfstep !== undefined)?.dataset.wfstep === id);
      assert.equal(facts?.textContent,`Model ${words[0]}Effort ${words[1]}`, id);
      assert.deepEqual(pressed(`steps.${id}.effort`), words[1] === CLAUDE ? [] : [`${words[1]}*`], id);
    }
    const at = 'steps.claude_review.model';
    const effort = 'steps.claude_review.effort';
    select(page, 'claude_review');
    assert.deepEqual([pressed(at), offered(page, at).includes('high')], [[], false]);
    // The setting the action binds as its model gives an effort, which is no model of the launch's.
    const back = 'Use the factory\'s value: Claude Code default';
    type(page, at, 'high');
    partOfRow(page, at, 'name')!.focus();
    page.key('Enter');
    await form.settle();
    assert.deepEqual([noteOf(page, at), pressed(at), partOfRow(page, at, 'back')!.textContent, barLines(page)], ['', ['high*'], back, ['Claude review, Model: Claude Code default → high · set for this workspace']]);
    named(page, 'save')!.click();
    await form.settle();
    const step = (name: string): Promise<WorkflowViewStep> => readOk(site).then((selection) => stepIn(selection, name));
    assert.equal((await step('claude_review')).model, 'high');
    // Another one, and high again: it is a choice of its own, not the value underneath.
    for (const name of ['my-model', 'high']) {
      type(page, at, name);
      partOfRow(page, at, 'use')!.click();
      await form.settle();
      assert.deepEqual([pressed(at), partOfRow(page, at, 'back')!.textContent], [[`${name}*`], back]);
    }
    partOfRow(page, at, 'back')!.click();
    await form.settle();
    assert.deepEqual([onRail(page, at), valueOf(rows(page).Model!), pressed(at)], ['Model Claude Code default not saved', CLAUDE, []]);
    // The effort that nothing binds: the launch's own setting holds underneath.
    pickOf(page, effort, 'low')!.click();
    await form.settle();
    assert.equal(partOfRow(page, effort, 'back')!.textContent, 'Use the factory\'s value: high');
    pickOf(page, effort, 'high')!.click();
    await form.settle();
    assert.deepEqual([partOfRow(page, effort, 'back') === undefined, valueOf(rows(page).Effort!), pressed(effort)], [true, HIGH, ['high*']]);
    // An Implementer turn has none, whatever its action binds: high is a choice there.
    select(page, 'fix');
    pickOf(page, 'steps.fix.effort', 'high')!.click();
    await form.settle();
    assert.deepEqual([valueOf(rows(page).Effort!), partOfRow(page, 'steps.fix.effort', 'back')!.textContent], ['high · set for this workspace', back]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([(await step('claude_review')).model, (await step('claude_review')).effort, (await step('fix')).effort], [null, null, 'high']);
  }, { settings });
});

test('a null in the workspace\'s own file is its value:over a setting, over nothing and over the shared file the row says what holds, the rail "only here", and the button gives the null back; the bar says what the file asked for', async () => {
  await withSite(async (site) => {
    await site.put(undefined, `${HEAD}steps:\n  implement:\n    model: null\n    effort: null # none\n`);
    const { choices } = await readOk(site);
    assert.deepEqual([IMPLEMENT_MODEL, IMPLEMENT_EFFORT, 'steps.fix.model', 'planning.task_check.claude.model'].map((at) => choices![at]!.own), [true, true, false, false]);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    assert.deepEqual([onRail(page, IMPLEMENT_MODEL), onRail(page, IMPLEMENT_EFFORT)], ['Model Opus 5.5 only here', 'Effort Claude Code default only here']);
    assert.deepEqual([valueOf(rows(page).Model!), valueOf(rows(page).Effort!)], ['Opus 5.5 · set for the whole factory (SF_MODEL)', 'Claude Code default']);
    assert.deepEqual([partOfRow(page, IMPLEMENT_MODEL, 'back')!.textContent, partOfRow(page, IMPLEMENT_EFFORT, 'back')!.textContent], ['Use the factory\'s value: Opus 5.5', 'Use the factory\'s value: Claude Code default']);
    partOfRow(page, IMPLEMENT_MODEL, 'back')!.click();
    await form.settle();
    assert.deepEqual([partOfRow(page, IMPLEMENT_MODEL, 'back') === undefined, onRail(page, IMPLEMENT_MODEL)], [true, 'Model Opus 5.5 not saved']);
    const modelLine = 'Implement, Model: Opus 5.5 · set for the whole factory, as this workspace\'s file says → Opus 5.5 · set for the whole factory';
    assert.deepEqual(barLines(page), [modelLine]);
    partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), [modelLine, 'Implement, Effort: Claude Code default, as this workspace\'s file says → Claude Code default']);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), `${HEAD}    # none\n`);
    assert.deepEqual([onRail(page, IMPLEMENT_MODEL), onRail(page, IMPLEMENT_EFFORT)], ['Model Opus 5.5', 'Effort Claude Code default']);

    // Over the shared file's value the null has the setting's hold, and what it hides is what comes back.
    await site.put(COMMON, 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: null\n');
    const over = await openForm(site, '#workflow/implement');
    assert.deepEqual([onRail(over.page, IMPLEMENT_MODEL), partOfRow(over.page, IMPLEMENT_MODEL, 'back')!.textContent], ['Model Opus 5.5 only here', 'Use the shared value: Opus 5.6 [1m]']);
    partOfRow(over.page, IMPLEMENT_MODEL, 'back')!.click();
    await over.settle();
    assert.deepEqual(barLines(over.page), ['Implement, Model: Opus 5.5 · set for the whole factory, as this workspace\'s file says → Opus 5.6 [1m] · from the shared settings']);
  }, { settings: { SF_MODEL: 'claude-opus-5-5' } });
});

test('names that are not shown are told apart without being said: one changed to another is a line of the bar and "not saved"; the one in force, also in quotes, is no choice; the original one and the one underneath leave nothing unsaved', async () => {
  await withSite(async (site) => {
    const HIDDEN = '<may be a path: not shown>';
    const own = (model: string): string => `schema_version: 1\nextends: shared\nsteps:\n  implement:\n    model: ${model}\n`;
    await site.put(file('classic', { steps: { implement: { model: 'x/y/z' } } }), own('a/b/c'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const use = async (name: string): Promise<void> => {
      type(page, IMPLEMENT_MODEL, name);
      partOfRow(page, IMPLEMENT_MODEL, 'use')!.click();
      await form.settle();
    };
    const changedLine = `Implement, Model: ${HIDDEN} · set for this workspace → another ${HIDDEN} · set for this workspace`;
    await use('a/b/d');
    assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_MODEL), noteOf(page, IMPLEMENT_MODEL)], [[changedLine], `Model ${HIDDEN} only here, not saved`, '']);
    await use('a/b/c');
    assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_MODEL)], [false,`Model ${HIDDEN} only here`]);
    // The name underneath gives the own one back.
    await use('x/y/z');
    assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_MODEL)], [[`Implement, Model: ${HIDDEN} · set for this workspace → ${HIDDEN} · from the shared settings`], `Model ${HIDDEN} not saved`]);
    named(page, 'yaml')!.click();
    await form.settle();
    assert.equal(source(page).value, 'schema_version: 1\nextends: shared\n');
    // A change made in the text counts as one made here.
    write(page, own('a/b/e'));
    page.tick(300);
    await form.settle();
    named(page, 'steps')!.click();
    assert.deepEqual(barLines(page), [changedLine]);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), own('a/b/e'));

    // In quotes in the file: typed again it is in force, and the quotes stay.
    await site.put(undefined, `${HEAD}steps:\n  implement:\n    model: "a/b/c"\n`);
    const quoted = await openForm(site, '#workflow/implement');
    type(quoted.page, IMPLEMENT_MODEL, 'a/b/c');
    partOfRow(quoted.page, IMPLEMENT_MODEL, 'use')!.click();
    await quoted.settle();
    assert.deepEqual([noteOf(quoted.page, IMPLEMENT_MODEL), barShown(quoted.page), onRail(quoted.page, IMPLEMENT_MODEL)], ['Not changed. This value is in force already.', false,`Model ${HIDDEN} only here`]);
    // No answer of the workflow says the name, and its mark is no plain digest of it.
    const answer = (await fetchRaw(new URL('api/workflows?workspace=app', site.dashboard.url))).body;
    const { mark } = JSON.parse(answer).selection.choices[IMPLEMENT_MODEL];
    assert.ok(typeof mark === 'string' && !answer.includes('a/b/c'));
    assert.notEqual(mark, createHash('sha256').update('a/b/c').digest('base64url'));
  });
});

test('a step, an added step, the plan check and the plan revision changed one after another and saved with one Save over the digest that was read; the file\'s comments and other lines are the same', async () => {
  await withSite(async (site) => {
    const text = [
      '# app\'s own settings', 'schema_version: 1', 'extends: classic', 'planning:', '  task_check:', '    executor: both # both vendors', '    codex: {}', 'steps:', '  fix:', '    # cheaper', '    effort: "low" # was medium',
      'insert_after:', '  - after: clean', '    step:', '      id: polish', '      executor: claude', '      action: simplify', '      effort: low', 'limits:', '  review_max_turns: 8', '',
    ].join('\n').replace('    codex: {}\n', '');
    await site.put(undefined, text);
    const form = await openForm(site);
    const { page } = form;
    const digest = JSON.parse((await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body).sha256 as string;
    for (const [step, at, name] of [
      ['fix', 'steps.fix.effort', 'high'], ['polish', 'steps.polish.effort', 'max'], ['plan:task_check', 'planning.task_check.codex.effort', 'xhigh'], ['plan:plan_revision', 'planning.plan_revision.effort', 'medium'],
    ] as const) {
      select(page, step);
      pickOf(page, at, name)!.click();
      await form.settle();
      assert.ok(offered(page, at).includes(`${name}*`), at);
    }
    assert.deepEqual(barLines(page), [
      'Plan check, Codex effort: Codex default → xhigh · set for this workspace', 'Plan revision, Codex effort: Codex default → medium · set for this workspace',
      'Fix, Effort: low · set for this workspace → high · set for this workspace', 'Polish, Effort: low · set for this workspace → max · set for this workspace',
    ]);
    named(page, 'save')!.click();
    const save = await form.next();
    assert.equal(JSON.parse(save.body!).sha256, digest);
    assert.deepEqual([barSays(page), barButtons(page), partOfRow(page, 'planning.plan_revision.effort', 'back')!.disabled], ['Saving…', ['Saving… (off)', 'Undo all (off)'], true]);
    await form.pass(save);
    await form.settle();
    assert.equal(barSays(page), 'Saved workflows/app.yaml.');
    assert.equal(page.requests.filter((request) => request.method === 'POST' && request.path === OVERLAY_API).length, 1);
    assert.equal(await ownText(site), text.replace('"low" # was', 'high # was').replace('effort: low\nlimits', 'effort: max\nlimits')
      .replace('    executor: both # both vendors\n', '    executor: both # both vendors\n    codex:\n      effort: xhigh\n  plan_revision:\n    effort: medium\n'));
  });
});

test('a choice that is not taken says why beside its control, or named above another step\'s settings, and leaves the draft from before: a {…}, a file that cannot be read, one that no longer passes its checks, an answer that fails or never comes; meanwhile the controls are off', async () => {
  await withSite(async (site) => {
    const braces = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {effort: low}\n';
    await site.put(undefined, braces);
    const form = await openForm(site, '#workflow/fix');
    const { page } = form;
    const fix = 'steps.fix.effort';
    pickOf(page, fix, 'high')!.click();
    await form.settle();
    const before = barLines(page);
    assert.deepEqual(before, ['Fix, Effort: Claude Code default → high · set for this workspace']);

    select(page, 'implement');
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.focus();
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    assert.equal(noteOf(page, IMPLEMENT_EFFORT), 'Checking your choice…');
    // Everything is off; the control that was used keeps the focus.
    assert.deepEqual([pickOf(page, IMPLEMENT_EFFORT, 'high')!.disabled, pickOf(page, IMPLEMENT_EFFORT, 'max')!.getAttribute('aria-disabled'), focused(page), barButtons(page)],
      [true, 'true', `fm:${IMPLEMENT_EFFORT}=max`, ['Save (off)', 'Undo all (off)']]);
    const sent = page.requests.length;
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    await page.flush();
    assert.equal(page.requests.length, sent);
    await form.settle();
    const refused = 'Not changed. Change it in the YAML: line 4 holds several values at once.';
    assert.deepEqual([noteOf(page, IMPLEMENT_EFFORT), barLines(page), focused(page), pickOf(page, IMPLEMENT_EFFORT, 'high')!.disabled], [refused, before, `fm:${IMPLEMENT_EFFORT}=max`, false]);

    // Another step was selected before the answer: named above that step's settings, until the next.
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    select(page, 'fix');
    root(page).querySelector('.wf-inspector [data-wf="close"]')!.focus();
    await form.settle();
    assert.equal(settingsPart(page).querySelector('.fm-note')!.textContent, `Implement, Effort: ${refused}`);
    assert.equal(focused(page), 'close');
    select(page, 'commit');
    assert.ok(settingsPart(page).querySelector('.fm-note') === null);

    // The focus moved to a step's name before the answer stays on it, in the page as drawn then.
    select(page, 'fix');
    pickOf(page, fix, 'high')!.click();
    pickOf(page, fix, 'max')!.click();
    const nameOfStep = (): FakeElement => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === 'commit')!;
    select(page, 'commit');
    const first = nameOfStep();
    first.focus();
    await form.settle();
    assert.deepEqual([nameOfStep() === first, page.document.activeElement === nameOfStep()], [false, true]);
    select(page, 'fix');
    pickOf(page, fix, 'high')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), before);

    // An answer that fails, and one that never comes: the controls are on again.
    select(page, 'fix');
    for (const [end, reason] of [[(request: FetchRequest) => request.fail('cut'), 'cut'], [() => page.tick(60_000), 'no answer within 60 s']] as const) {
      pickOf(page, fix, 'max')!.click();
      end(await form.next());
      await page.flush();
      assert.deepEqual([noteOf(page, fix), pickOf(page, fix, 'low')!.disabled, barLines(page)], [`Not changed. The answer did not arrive (${reason}). Choose again.`, false, before]);
    }

    // Without a draft the file is read first.
    const fresh = await openForm(site, '#workflow/fix');
    pickOf(fresh.page, fix, 'high')!.click();
    (await fresh.next()).fail('cut');
    await fresh.page.flush();
    assert.equal(noteOf(fresh.page, fix), 'Not changed. The workflow file could not be read (cut).');
    await site.put(undefined, `${braces}nope: 1\n`);
    pickOf(fresh.page, fix, 'high')!.click();
    await fresh.settle();
    assert.deepEqual([noteOf(fresh.page, fix), barShown(fresh.page)], ['Not changed. Unknown field.', false]);
  });
});

test('an answer to a choice that comes after the page was left or after another workspace was chosen changes nothing, one after YAML was opened brings its text there; the page opened again shows the unsaved draft again, and so does its workspace chosen again', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const pickWorkspace = (name: string): void => {
      const select = root(page).querySelector('.dg-pick')!;
      select.value = name;
      select.dispatch('change');
    };
    for (const leave of [
      () => page.$('open-board').click(), () => pickWorkspace('beta'), () => named(page, 'yaml')!.click(),
    ]) {
      pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
      const read = await form.next();
      leave();
      await form.pass(read);
      await form.settle();
      if (root(page).querySelector('textarea') !== null) {
        assert.deepEqual([source(page).value, lineAt(page), focused(page)], [`${EXTENDS_SHARED}steps:\n  implement:\n    effort: low\n`, 4, 'yaml']);
        named(page, 'undo')!.click();
      }
      page.location.hash = '#board';
      page.window.dispatch('hashchange');
      page.location.hash = '#workflow/implement';
      page.window.dispatch('hashchange');
      await form.settle();
      pickWorkspace('app');
      await form.settle();
      select(page, 'implement');
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled], [false, 'Effort high', false]);
    }

    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    const lines = barLines(page);
    assert.equal(lines.length, 1);
    // Left and opened again: the file's values without controls until the draft's check passed.
    page.$('open-board').click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.pass(await form.next());
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low') === undefined, barSays(page), barLines(page)], ['Effort high', true,'Checking the draft…', []]);
    await form.settle();
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), barLines(page), barButtons(page)], ['Effort low only here, not saved', lines, ['Save', 'Undo all']]);
    pickWorkspace('beta');
    await form.settle();
    assert.equal(barShown(page), false);
    pickWorkspace('app');
    await form.settle();
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), barLines(page)], ['Effort low only here, not saved', lines]);
  }, { others: ['beta'] });
});

test('a file that changed before Save, and a Save without an answer: the draft is kept, Save waits, and Reload in place of Undo all reads the file again at its second click', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const reload = async (): Promise<void> => {
      assert.deepEqual(barButtons(page), ['Save (off)', 'Reload']);
      named(page, 'reload')!.click();
      assert.deepEqual(barButtons(page), ['Save (off)', 'Click again to discard']);
      named(page, 'reload')!.click();
      await form.settle();
      assert.equal(barShown(page), false);
    };
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    const theirs = 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    effort: max\n';
    await site.put(COMMON, theirs);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(barSays(page), 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.');
    assert.deepEqual([barLines(page).length, onRail(page, IMPLEMENT_EFFORT), await ownText(site)], [1, 'Effort low only here, not saved', theirs]);
    await reload();
    assert.equal(onRail(page, IMPLEMENT_EFFORT), 'Effort max only here');

    // The one change taken back without a Save: nothing unsaved is left, so the page is read again,
    // scrolled as it was, with the focus on the value in force.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, theirs.replace('max', 'medium'));
    const takeBack = async (): Promise<void> => {
      root(page).querySelector('.form2')!.scrollTop = 240;
      root(page).querySelector('.wf-inspector')!.scrollTop = 90;
      pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
      await form.pass(await form.next());
      // While it is read the steps stay, their controls off, and so does the focus.
      assert.deepEqual([focused(page), noteOf(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled], [`fm:${IMPLEMENT_EFFORT}=max`, 'Checking your choice…', true]);
      await form.settle();
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort medium only here']);
      assert.deepEqual([root(page).querySelector('.form2')!.scrollTop, root(page).querySelector('.wf-inspector')!.scrollTop], [240, 90]);
    };
    await takeBack();
    assert.equal(focused(page), `fm:${IMPLEMENT_EFFORT}=max`);
    // Where the person moved the focus while the page was read, it stays.
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    await form.settle();
    root(page).querySelector('.form2')!.scrollTop = 0;
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.pass(await form.next());
    named(page, 'workspace')!.focus();
    await form.settle();
    assert.deepEqual([barShown(page), focused(page)], [false, 'workspace']);

    // A read that fails takes the steps away and says so; the focus then waits on the page's title.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, theirs);
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.pass(await form.next());
    (await form.next()).fail('cut');
    await page.flush();
    assert.deepEqual([root(page).querySelector('.wf-body')!.textContent, focused(page), barShown(page)], ['The workflow could not be read (cut).Retry', 'title', false]);
    named(page, 'retry')!.click();
    await form.settle();
    select(page, 'implement');

    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    named(page, 'save')!.click();
    (await form.next()).fail('cut');
    await page.flush();
    assert.equal(barSays(page), 'The answer did not arrive (cut): the file may or may not be saved. Reload to read it before saving again.');
    await reload();
    assert.equal(onRail(page, IMPLEMENT_EFFORT), 'Effort max only here');
  });
});

test('the last change taken back, and the page\'s read then never answers: after the time limit the page says so, nothing is off, and Retry shows the file as it is', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, `${HEAD}steps:\n  implement:\n    effort: max\n`);
    pickOf(page, IMPLEMENT_EFFORT, 'high')!.click();
    await form.pass(await form.next());
    const stalled = await form.next();
    assert.deepEqual([stalled.method, stalled.path.startsWith('api/workflows'), noteOf(page, IMPLEMENT_EFFORT)], ['GET', true, 'Checking your choice…']);
    page.tick(60_000);
    await page.flush();
    const says = 'The workflow could not be read (no answer within 60 s).Retry';
    assert.deepEqual([root(page).querySelector('.wf-body')!.textContent, focused(page), barShown(page)], [says, 'title', false]);
    // Its answer after all is late: it changes nothing.
    await form.pass(stalled);
    assert.equal(root(page).querySelector('.wf-body')!.textContent, says);
    named(page, 'retry')!.click();
    await form.settle();
    select(page, 'implement');
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled], ['Effort max only here', false]);

    // The file's own read has the same limit, and then its button.
    named(page, 'yaml')!.click();
    await form.next();
    page.tick(60_000);
    await page.flush();
    assert.equal(root(page).querySelector('.wf-body')!.textContent, 'The workflow file could not be read (no answer within 60 s).Retry');
    named(page, 'retry')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, panel(page).startsWith('Implement'), barShown(page)], [`${HEAD}steps:\n  implement:\n    effort: max\n`, true, false]);
  });
});

test('the file changed while the page was away, and the draft\'s last change taken back without a Save: the page shows the file as it is, not the text the draft began with; a draft kept instead still meets the changed file at Save', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    // Chosen, then the file changed by someone else while another page showed.
    const away = async (level: string): Promise<void> => {
      pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
      await form.settle();
      page.$('open-board').click();
      await site.put(undefined, effort(level));
      page.location.hash = '#workflow/implement';
      page.window.dispatch('hashchange');
      await form.settle();
      assert.deepEqual(barLines(page), [`Implement, Effort: ${level} · set for this workspace → low · set for this workspace`]);
    };
    const shows = (level: string): void => assert.deepEqual(
      [barShown(page), onRail(page, IMPLEMENT_EFFORT), valueOf(rows(page).Effort!), offered(page, IMPLEMENT_EFFORT).filter((name) => name.endsWith('*'))],
      [false,`Effort ${level} only here`, `${level} · set for this workspace`, [`${level}*`]],
    );
    await away('medium');
    pickOf(page, IMPLEMENT_EFFORT, 'high')!.click();
    await form.settle();
    shows('medium');

    await away('max');
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barButtons(page), await ownText(site)], [['Save (off)', 'Reload'], effort('max')]);
    // Taken back after the conflict: only Reload leads on.
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.settle();
    assert.deepEqual([barButtons(page), onRail(page, IMPLEMENT_EFFORT)], [['Save (off)', 'Reload'], 'Effort medium only here, not saved']);
    named(page, 'reload')!.click();
    named(page, 'reload')!.click();
    await form.settle();
    shows('max');

    // The file changed while the steps stayed open: they show it too.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(undefined, effort('xhigh'));
    pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
    await form.settle();
    shows('xhigh');
  });
});

test('the draft\'s original text typed again after the page read a changed file: the bar compares the next change with the file as last read, Save still meets the changed file; without unsaved changes the file is read again, after the page was left and after another workspace; an answer from before a Save does not count', async () => {
  await withSite(async (site) => {
    const theirs = effort('medium');
    const line = (from: string, to: string): string => `Implement, Effort: ${from} · set for this workspace → ${to} · set for this workspace`;
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const reopen = async (): Promise<void> => {
      page.location.hash = '#workflow/implement';
      page.window.dispatch('hashchange');
      await form.settle();
    };
    const pickWorkspace = (name: string): void => {
      const pick = root(page).querySelector('.dg-pick')!;
      pick.value = name;
      pick.dispatch('change');
    };
    const write = async (text: string): Promise<void> => {
      source(page).value = text;
      source(page).dispatch('input');
      page.tick(300);
      await form.settle();
    };
    const edit = async (): Promise<void> => {
      named(page, 'yaml')!.click();
      await form.settle();
    };
    const steps = async (): Promise<void> => {
      named(page, 'steps')!.click();
      await form.settle();
    };
    // The bar after "max" was typed. old: over a text the file no longer has, so Save is refused and
    // Reload brings the page back to "high"; else Save writes it, and the file is "high" again.
    const compared = async (old: boolean): Promise<void> => {
      await write(effort('max'));
      await steps();
      assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_EFFORT)], [[line('medium', 'max')], 'Effort max only here, not saved']);
      named(page, 'save')!.click();
      await form.settle();
      if (old) {
        assert.deepEqual([barButtons(page), barLines(page), await ownText(site)], [['Save (off)', 'Reload'], [line('medium', 'max')], theirs]);
        await site.put(undefined, effort('high'));
        named(page, 'reload')!.click();
        named(page, 'reload')!.click();
        await form.settle();
      } else {
        assert.deepEqual([barSays(page), await ownText(site)], ['Saved workflows/app.yaml.', effort('max')]);
        await site.put(undefined, effort('high'));
        await reopen();
      }
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort high only here']);
    };

    // A choice, the file changed while the page was away, and the original text typed again.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    page.$('open-board').click();
    await site.put(undefined, theirs);
    await reopen();
    await edit();
    await write(effort('high'));
    await compared(true);

    // The page left with the text open and no change in it.
    await edit();
    page.$('open-board').click();
    await site.put(undefined, theirs);
    await reopen();
    await edit();
    assert.equal(source(page).value, theirs);
    await compared(false);

    // Another workspace and the first one again, the text open all the time.
    await edit();
    pickWorkspace('beta');
    await form.settle();
    await site.put(undefined, theirs);
    pickWorkspace('app');
    await form.settle();
    assert.equal(source(page).value, theirs);
    await compared(false);

    // The same while a Save is under way: the page's read from before it answers after it.
    await edit();
    await write(effort('low'));
    named(page, 'save')!.click();
    const save = await form.next();
    pickWorkspace('beta');
    await form.settle();
    pickWorkspace('app');
    const read = await form.next();
    assert.deepEqual([save.method, read.method, read.path], ['POST', 'GET', 'api/workflows?workspace=app']);
    const before = await fetchRaw(new URL(read.path, site.dashboard.url));
    await form.pass(save);
    read.respond(before.status, before.body);
    await form.settle();
    await write(effort('max'));
    await steps();
    assert.deepEqual([barLines(page), await ownText(site)], [[line('low', 'max')], effort('low')]);
  }, { others: ['beta'] });
});

test('the bar compares with the file as last read, whoever read it: a choice that found its value in the file already, a newer read of the page before an older one answers, and the first check of a text read without one, answered after the person began to type', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const reopen = async (): Promise<void> => {
      page.$('open-board').click();
      page.location.hash = '#workflow/implement';
      page.window.dispatch('hashchange');
      await form.settle();
    };
    // "max" typed over a file that says medium, and all of it undone again.
    const compared = async (): Promise<void> => {
      write(page, effort('max'));
      page.tick(300);
      await form.settle();
      named(page, 'steps')!.click();
      assert.deepEqual(barLines(page), ['Implement, Effort: medium · set for this workspace → max · set for this workspace']);
      await site.put(undefined, effort('high'));
      named(page, 'undo')!.click();
      assert.deepEqual([barButtons(page), onRail(page, IMPLEMENT_EFFORT)], [['Bring them back'], 'Effort medium only here']);
      await reopen();
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort high only here']);
    };

    // The text left without changes; then the choice reads the changed file.
    named(page, 'yaml')!.click();
    await form.settle();
    await reopen();
    await site.put(undefined, effort('medium'));
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.settle();
    assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort medium only here']);
    named(page, 'yaml')!.click();
    await form.settle();
    assert.equal(source(page).value, effort('medium'));
    await compared();

    // The page's read of the workspace chosen again answers last, with the file from before.
    named(page, 'yaml')!.click();
    await form.settle();
    const pick = root(page).querySelector('.dg-pick')!;
    pick.value = 'app';
    pick.dispatch('change');
    const read = await form.next();
    assert.deepEqual([read.method, read.path], ['GET', 'api/workflows?workspace=app']);
    const before = await fetchRaw(new URL(read.path, site.dashboard.url));
    await site.put(undefined, effort('medium'));
    pick.dispatch('change');
    await form.settle();
    read.respond(before.status, before.body);
    await form.settle();
    assert.equal(source(page).value, effort('medium'));
    await compared();

    // Typed before the check of the text as read answered.
    await site.put(undefined, effort('medium'));
    named(page, 'yaml')!.click();
    await form.unchecked(await form.next());
    const check = await form.next();
    assert.deepEqual([check.method, panel(page)], ['POST', 'Checking the file…']);
    write(page, effort('low'));
    await form.pass(check);
    await compared();
  });
});

test('the check of the text as read, answered after a later one: the bar and the rail compare with it at once, in the steps and beside the text; the newer draft\'s check, the focus and the scroll stay', async () => {
  await withSite(async (site) => {
    const line = (from: string): string => `Implement, Effort: ${from} · set for this workspace → max · set for this workspace`;
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    // The page has read "high" and the text is read as "medium", whose check waits; the text typed over
    // it passes its own first.
    await site.put(undefined, effort('medium'));
    const typedFirst = async (level: string): Promise<FetchRequest> => {
      named(page, 'yaml')!.click();
      await form.unchecked(await form.next());
      const check = await form.next();
      assert.deepEqual([check.method, JSON.parse(check.body!)], ['POST', { content: effort('medium') }]);
      write(page, effort(level));
      page.tick(300);
      await form.settle();
      assert.equal(status(page), 'The draft passes its checks; it is not saved yet.');
      return check;
    };
    const scrolled = (): number[] => ['.form2', '.wf-inspector'].map((part) => root(page).querySelector(part)!.scrollTop);
    const scroll = (): void => {
      root(page).querySelector('.form2')!.scrollTop = 240;
      root(page).querySelector('.wf-inspector')!.scrollTop = 90;
    };

    const inSteps = await typedFirst('max');
    named(page, 'steps')!.click();
    assert.deepEqual(barLines(page), [line('high')]);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.focus();
    scroll();
    const asked = page.requests.length;
    await form.pass(inSteps);
    assert.deepEqual([barLines(page), barSays(page), barButtons(page)], [[line('medium')], 'The draft passes its checks; it is not saved yet.', ['Save', 'Undo all']]);
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), focused(page), scrolled(), page.requests.length], ['Effort max only here, not saved', `fm:${IMPLEMENT_EFFORT}=low`, [240, 90], asked]);
    assert.deepEqual(offered(page, IMPLEMENT_EFFORT).filter((name) => name.endsWith('*')), ['max*']);

    // The page reads "high" again, and that is typed over the file's "medium".
    await site.put(undefined, effort('high'));
    named(page, 'undo')!.click();
    page.$('open-board').click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.settle();
    await site.put(undefined, effort('medium'));
    const besideText = await typedFirst('high');
    assert.deepEqual(barLines(page), []);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.focus();
    scroll();
    await form.pass(besideText);
    assert.deepEqual([barLines(page), status(page), source(page).value], [['Implement, Effort: medium · set for this workspace → high · set for this workspace'], 'The draft passes its checks; it is not saved yet.', effort('high')]);
    assert.deepEqual([focused(page), scrolled(), onPanel(page)], [`fm:${IMPLEMENT_EFFORT}=low`, [240, 90], 'high · set for this workspace']);
  });
});

test('during a draft\'s own Save its text is read-only and the panel takes no choice, with the focus, the selection and the scroll as they were; once it is saved, refused, in conflict or without an answer the text can be edited again, and the bar says it of the text in the field; a Save that only waits for its check locks nothing', async () => {
  for (const [way, says, buttons] of [
    ['saved', 'Saved workflows/app.yaml.', []],
    ['refused', 'Not saved: workflows/_shared.yaml: Unknown field.', ['Save', 'Undo all']],
    ['changed', 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.', ['Save (off)', 'Reload']],
    ['cut', 'The answer did not arrive (cut): the file may or may not be saved. Reload to read it before saving again.', ['Save (off)', 'Reload']],
    ['too late', 'The answer did not arrive (no answer within 60 s): the file may or may not be saved. Reload to read it before saving again.', ['Save (off)', 'Reload']],
  ] as const) {
    await withSite(async (site) => {
      await site.put(HEAD, over('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      const text = over('max');
      const locked = (): boolean => Reflect.get(source(page), 'readOnly') === true;
      write(page, text);
      const field = source(page);
      field.focus();
      field.setSelectionRange(4, text.indexOf('effort') + 2);
      field.dispatch('select');
      root(page).querySelector('.form2')!.scrollTop = 120;
      const stands = (): unknown[] => [source(page) === field, field.value, field.selectionStart, field.selectionEnd, focused(page), root(page).querySelector('.form2')!.scrollTop, heading(page)];
      const before = [true, text, 4, text.indexOf('effort') + 2, 'text', 120, 'Implement'];
      page.key('s', { ctrlKey: true });
      assert.deepEqual([status(page), locked()], ['Checking, then saving…', false], way);
      page.tick(300);
      await form.pass(await form.next());
      const save = await form.next();
      assert.deepEqual([`${save.method} ${save.path}`, status(page), locked(), stands()], [`POST ${OVERLAY_API}`, 'Saving…', true, before], way);
      // No word of it beside the text: the bar has it.
      assert.equal(root(page).querySelector('.wy-held')!.hidden, true);

      if (way === 'refused') {
        await writeFile(site.path('_shared'), `${HEAD}nope: 1\n`);
      } else if (way === 'changed') {
        await site.put(HEAD, over('medium'));
      }
      if (way === 'cut') {
        save.fail('cut');
        await page.flush();
      } else if (way === 'too late') {
        page.tick(60_000);
        await page.flush();
      } else {
        await form.pass(save);
      }
      assert.deepEqual([status(page), barButtons(page), locked(), stands()], [says, buttons, false, before], way);
      if (way === 'changed') {
        // The draft is an unsaved change still, so the way on from the conflict is there.
        named(page, 'reload')!.click();
        named(page, 'reload')!.click();
        await form.settle();
        assert.deepEqual([source(page).value, barShown(page), locked()], [over('medium'), false, false]);
      } else if (way === 'refused') {
        await writeFile(site.path('_shared'), HEAD);
      }
      await writeChecked(form, over('high'));
      assert.deepEqual([source(page).value, onPanel(page)], [over('high'), 'high · set for this workspace'], way);
    });
  }

  // What reaches the field or a control during the Save all the same changes nothing.
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    await writeChecked(form, over('max'));
    named(page, 'save')!.click();
    const save = await form.next();
    const asked = page.requests.length;
    write(page, over('low'));
    page.tick(300);
    assert.equal(pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled, true);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await page.flush();
    assert.deepEqual([source(page).value, status(page), page.requests.length], [over('max'), 'Saving…', asked]);
    await site.put(HEAD, over('medium'));
    await form.pass(save);
    assert.deepEqual([source(page).value, barButtons(page), await ownText(site)], [over('max'), ['Save (off)', 'Reload'], over('medium')]);
  });
});

test('after a conflict the old text again, typed or given back in the panel, is an unsaved change until Reload: nothing is read by itself, and the bar keeps the conflict and Reload in both views; a Reload whose read of the file fails says so, with Retry', async () => {
  const says = 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.';
  for (const way of ['typed', 'given back'] as const) {
    await withSite(async (site) => {
      await site.put(HEAD, over('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      await writeChecked(form, over('max'));
      await site.put(HEAD, over('medium'));
      named(page, 'save')!.click();
      await form.settle();
      const kept = (): void => assert.deepEqual([status(page), barButtons(page), barLines(page)], [says, ['Save (off)', 'Reload'], []], way);

      const asked = page.requests.length;
      if (way === 'typed') {
        await writeChecked(form, over('low'));
      } else {
        pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
        await form.settle();
      }
      // One check of the text, and no read of the page or of the file.
      assert.deepEqual(page.requests.slice(asked).map((request) => `${request.method} ${request.path}`), [`POST ${OVERLAY_API}/validate`], way);
      assert.equal(source(page).value, over('low'));
      kept();
      named(page, 'steps')!.click();
      await form.settle();
      kept();
      named(page, 'yaml')!.click();
      await form.settle();
      kept();

      named(page, 'reload')!.click();
      assert.deepEqual([barButtons(page), source(page).value], [['Save (off)', 'Click again to discard'], over('low')]);
      named(page, 'reload')!.click();
      await form.pass(await form.next());
      (await form.next()).fail('cut');
      await page.flush();
      assert.equal(root(page).querySelector('.wf-body')!.textContent, 'The workflow file could not be read (cut).Retry');
      named(page, 'retry')!.click();
      await form.settle();
      assert.deepEqual([source(page).value, barShown(page), onPanel(page)], [over('medium'), false, 'medium · set for this workspace'], way);
    });
  }
});

test('Ctrl+S from the field "Another name", in both views: off during the Save, it has the focus and its selection again once the answer is there, saved, refused, in conflict or missing; where the person moved the focus meanwhile it stays', async () => {
  for (const view of ['steps', 'yaml'] as const) {
    for (const way of ['saved', 'refused', 'changed', 'cut', 'moved'] as const) {
      await withSite(async (site) => {
        const where = `${view}, ${way}`;
        await site.put(HEAD, over('low'));
        const form = await openForm(site, '#workflow/implement');
        const { page } = form;
        if (view === 'yaml') {
          await openYaml(form);
        }
        pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
        await form.settle();
        type(page, IMPLEMENT_MODEL, 'half a name');
        const field = (): FakeElement => partOfRow(page, IMPLEMENT_MODEL, 'name')!;
        field().focus();
        field().setSelectionRange(2, 6, 'backward');
        page.key('s', { ctrlKey: true });
        const save = await form.next();
        assert.deepEqual([`${save.method} ${save.path}`, status(page), field().disabled], [`POST ${OVERLAY_API}`, 'Saving…', true], where);
        if (way === 'moved') {
          named(page, 'workspace')!.focus();
        } else if (way === 'refused') {
          await writeFile(site.path('_shared'), `${HEAD}nope: 1\n`);
        } else if (way === 'changed') {
          await site.put(HEAD, over('medium'));
        }
        if (way === 'cut') {
          save.fail('cut');
          await page.flush();
        } else {
          await form.pass(save);
        }
        const at = page.document.activeElement;
        if (way === 'moved') {
          assert.equal(at === named(page, 'workspace'), true, where);
          return;
        }
        assert.deepEqual([at === field(), field().disabled, field().value], [true, false, 'half a name'], where);
        assert.deepEqual([field().selectionStart, field().selectionEnd, field().selectionDirection], [2, 6, 'backward'], where);
      });
    }
  }
});

test('in a real browser: Ctrl+S from the field "Another name" gives it the focus and its selection back once the Save is answered, in both views', { skip: chromeSkip, timeout: 120_000 }, async () => {
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const browser = await openChrome();
    try {
      for (const [hash, level] of [['#workflow/implement', 'high'], ['#workflow?ws=app&view=yaml', 'max']] as const) {
        const page = await browser.newPage();
        // The Save waits until the test lets it go.
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(`**/${OVERLAY_API}`, async (route) => {
          if (route.request().method() === 'POST') {
            await held;
          }
          await route.continue();
        });
        await page.goto(new URL(hash, site.dashboard.url).href);
        await page.locator(`#workflow [data-wf="fm:${IMPLEMENT_EFFORT}=${level}"]`).click();
        await page.locator('#workflow .fm-status', { hasText: 'The draft passes its checks' }).waitFor();
        const field = page.locator(`#workflow [data-wf="fm:${IMPLEMENT_MODEL}:name"]`);
        await field.fill('half a name');
        await field.evaluate((node: HTMLInputElement) => node.setSelectionRange(2, 6, 'backward'));
        await field.press('Control+s');
        await page.locator('#workflow .fm-status', { hasText: 'Saving…' }).waitFor();
        assert.equal(await field.isDisabled(), true, hash);
        release();
        await page.locator('#workflow .fm-status', { hasText: 'Saved workflows/app.yaml.' }).waitFor();
        const found = await field.evaluate((node: HTMLInputElement) => [document.activeElement === node, node.value, node.selectionStart, node.selectionEnd, node.selectionDirection]);
        assert.deepEqual(found, [true, 'half a name', 2, 6, 'backward'], hash);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});

test('the page left and opened again while a Save is under way: the controls wait for its answer, which takes no choice away, and the browser asks until then; a check that fails beside the Save does not hide that it is saved', async () => {
  await withSite(async (site) => {
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const reopen = async (): Promise<void> => {
      page.$('open-board').click();
      page.location.hash = '#workflow/implement';
      page.window.dispatch('hashchange');
      await form.settle();
    };
    const write = (text: string): void => {
      source(page).value = text;
      source(page).dispatch('input');
      page.tick(300);
    };
    const save = async (): Promise<FetchRequest> => {
      named(page, 'save')!.click();
      const request = await form.next();
      assert.equal(request.path, OVERLAY_API);
      return request;
    };

    named(page, 'yaml')!.click();
    await form.settle();
    write(effort('high'));
    await form.settle();
    const asks = (): boolean => page.window.dispatch('beforeunload', {}).returnValue === '';
    const first = await save();
    await reopen();
    assert.deepEqual([pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled, barSays(page), asks()], [true, 'Saving…', true]);
    const asked = page.requests.length;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await page.flush();
    assert.equal(page.requests.length, asked);
    await form.pass(first);
    await form.settle();
    assert.deepEqual([barSays(page), asks(), await ownText(site)], ['Saved workflows/app.yaml.', false, effort('high')]);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), barButtons(page)], ['The draft passes its checks; it is not saved yet.', ['Save', 'Undo all']]);

    // Saved from the steps, the page opened again with the text meanwhile; its check fails before the
    // Save answers, or after.
    for (const [level, checkFirst] of [['low', true], ['max', false]] as const) {
      if (!checkFirst) {
        named(page, 'steps')!.click();
        await form.settle();
        pickOf(page, IMPLEMENT_EFFORT, level)!.click();
        await form.settle();
      }
      const third = await save();
      page.$('open-board').click();
      page.location.hash = '#workflow?view=yaml';
      page.window.dispatch('hashchange');
      await form.pass(await form.next());
      const check = await form.next();
      assert.equal(check.path, `${OVERLAY_API}/validate`);
      if (checkFirst) {
        check.fail('cut');
        await page.flush();
      }
      // The text opened during the Save is read-only until its answer, too.
      assert.equal(Reflect.get(source(page), 'readOnly'), true);
      await form.pass(third);
      assert.equal(Reflect.get(source(page), 'readOnly'), false);
      if (!checkFirst) {
        check.fail('cut');
        await page.flush();
      }
      assert.deepEqual([status(page), onPanel(page), source(page).value, await ownText(site)], ['Saved workflows/app.yaml.', `${level} · set for this workspace`, effort(level), effort(level)]);
    }
  });
});

test('the shared file changed while a draft waits: once the page is read again the bar names the draft\'s change alone, not the other file\'s', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    const line = 'Implement, Effort: high · from the shared settings → low · set for this workspace';
    assert.deepEqual(barLines(page), [line]);
    await site.put(COMMON.replace('claude-opus-5-6[1m]', 'claude-opus-5-5'));
    page.$('open-board').click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_MODEL), onRail(page, IMPLEMENT_EFFORT)], [[line], 'Model Opus 5.5', 'Effort low only here, not saved']);
  });
});

test('one draft, two views: YAML shows the form\'s text with the step\'s controls beside it and the same bar; the steps show what is typed, and the saved file without controls while the text has an error; nothing is lost on the way between them; a Save in YAML leaves the text open', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    named(page, 'yaml')!.click();
    await form.settle();
    const text = 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    effort: low\n';
    const changed = (level: string): string => `Implement, Effort: high · from the shared settings → ${level} · set for this workspace`;
    assert.deepEqual([source(page).value, lineAt(page), offered(page, IMPLEMENT_EFFORT), barLines(page), barButtons(page)], [text, 4, ['low*', 'medium', 'high', 'xhigh', 'max'], [changed('low')], ['Save', 'Undo all']]);
    assert.ok(barOf(page)!.textContent.includes(RUNS) && !barOf(page)!.textContent.includes('YAML shows'));

    // An error: the steps show the saved file, and say where the values cannot be changed and why.
    write(page, `${text}nope: 1\n`);
    named(page, 'steps')!.click();
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low') === undefined, barSays(page)], ['Effort high', true, 'Checking the draft…']);
    page.tick(300);
    await form.settle();
    const locked = 'These values cannot be changed now: workflows/app.yaml has an error on line 6.';
    select(page, 'implement');
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), offered(page, IMPLEMENT_EFFORT), settingsPart(page).querySelector('.fm-note')!.textContent], ['Effort high', [], locked]);
    assert.deepEqual([barSays(page), barButtons(page), barOf(page)!.textContent.includes('The steps show the saved file until it is repaired.')], ['workflows/app.yaml, line 6: Unknown field.', ['Save', 'Undo all', 'Go to line 6'], true]);
    named(page, 'line')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, focused(page), lineAt(page), barOf(page)!.textContent.includes('The steps show')], [`${text}nope: 1\n`, 'text', 6, false]);

    // Repaired: the steps show what was typed, with the controls.
    write(page, text.replace('low', 'max'));
    page.tick(300);
    await form.settle();
    named(page, 'steps')!.click();
    select(page, 'implement');
    assert.deepEqual([root(page).querySelector('textarea') === null, barLines(page), onRail(page, IMPLEMENT_EFFORT), offered(page, IMPLEMENT_EFFORT).at(-1), settingsPart(page).querySelector('.fm-note')!.textContent], [true, [changed('max')], 'Effort max only here, not saved', 'max*', '']);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), [changed('low')]);

    named(page, 'yaml')!.click();
    await form.settle();
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, barSays(page), focused(page), await ownText(site)], [text, 'Saved workflows/app.yaml.', 'bar', text]);
    named(page, 'steps')!.click();
    await form.settle();
    assert.deepEqual([root(page).querySelector('textarea') === null, barButtons(page), onRail(page, IMPLEMENT_EFFORT)], [true, [], 'Effort low only here']);
  });
});

test('a workspace whose saved file is not valid, repaired in YAML: the panel there and the steps show the text\'s values, and their controls once it is saved; the bar lists no value while the saved ones are not known; a draft from before the file broke keeps its values and its lines', async () => {
  await withSite(async (site) => {
    const steps = 'steps:\n  implement:\n    model: own\n    effort: low\n';
    // Implement's model and effort on the rail, its Model row and that row's pressed name.
    const shown = (page: Page): unknown[] => {
      select(page, 'implement');
      return [onRail(page, IMPLEMENT_MODEL), onRail(page, IMPLEMENT_EFFORT), valueOf(rows(page).Model!), offered(page, IMPLEMENT_MODEL).filter((name) => name.endsWith('*'))];
    };
    const write = async (form: Form, text: string): Promise<void> => {
      source(form.page).value = text;
      source(form.page).dispatch('input');
      form.page.tick(300);
      await form.settle();
    };
    await site.put(undefined, `${HEAD}${steps}nope: 1\n`);
    const form = await openForm(site);
    const { page } = form;
    assert.ok(root(page).querySelector('.wf-body')!.textContent.includes('The workflow does not pass its checks.'));
    named(page, 'yaml')!.click();
    await form.settle();
    await write(form, `${HEAD}${steps}`);
    // Beside the text: the step's details with the text's value.
    cursorTo(page, 4);
    assert.deepEqual([valueOf(rows(page).Model!), root(page).querySelectorAll('.fm').length], ['own · set for this workspace', 0]);
    named(page, 'steps')!.click();
    assert.deepEqual([shown(page), barLines(page), barButtons(page)], [['Model own only here', 'Effort low only here', 'own · set for this workspace', []], [], ['Save', 'Undo all']]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([shown(page), barSays(page), await ownText(site)], [['Model own only here', 'Effort low only here', 'own · set for this workspace', ['own*']], 'Saved workflows/app.yaml.', `${HEAD}${steps}`]);

    // The saved values are known here: a line for each change.
    named(page, 'yaml')!.click();
    await form.settle();
    await write(form, `${HEAD}${steps.replace('own', 'other')}planning:\n  plan_revision:\n    effort: high\n`);
    named(page, 'steps')!.click();
    const planned = ['Implement, Model: own · set for this workspace → other · set for this workspace', 'Plan revision, Codex effort: Codex default → high · set for this workspace'];
    assert.deepEqual([...barLines(page)].sort(), planned);
    page.$('open-board').click();
    await site.put(undefined, `${HEAD}nope: 1\n`);
    page.location.hash = '#workflow';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.deepEqual([shown(page), [...barLines(page)].sort()], [['Model other only here, not saved', 'Effort low only here', 'other · set for this workspace', []], planned]);
  }, { settings: { SF_MODEL: 'claude-opus-5-5' } });
});

test('Design review offers its effort alone and says why; where its model is chosen the skills\' row says so too; everybody sees the values, the controls only who can edit', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { steps: { design_review: { enabled: true } } }));
    const form = await openForm(site, '#workflow/design_review');
    const { page } = form;
    const effort = 'steps.design_review.effort';
    assert.deepEqual([rows(page).Model!.textContent, rows(page).Model!.querySelectorAll('button').length], ['Claude Code default (SF_REVIEW_MODEL is not set)This step always takes the factory\'s model.', 0]);
    assert.deepEqual([onRail(page, 'steps.design_review.model'), onRail(page, effort), offered(page, effort).length], [undefined, 'Effort high', 5]);
    pickOf(page, effort, 'low')!.focus();
    pickOf(page, effort, 'low')!.click();
    await form.settle();
    assert.deepEqual([focused(page), onRail(page, effort)], [`fm:${effort}=low`, 'Effort low only here, not saved']);
    select(page, 'claude_review');
    assert.ok(rows(page).Skills!.textContent.endsWith('Skills are chosen in the YAML, step by step.'));
  });
});

test('the address of one step: #workflow/<step> and #workflow/plan:<id> open the page with that step\'s details and leave #workflow; a step the workflow lacks selects nothing; a job of a workspace named workflow keeps its address', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const heading = (page: Page): string => root(page).querySelector('.wf-inspector h3')!.textContent;
    for (const [hash, title] of [['#workflow/implement', 'Implement'], ['#workflow/plan:task_check', 'Plan check'], ['#workflow/unknown', 'Choose a step'], ['#workflow/fix-login', 'Choose a step']] as const) {
      const { page } = await openForm(site, hash);
      assert.deepEqual([root(page).hidden, page.location.hash, heading(page), page.pushed], [false, '#workflow', title, []], hash);
    }
    const row = (ticket: string) => ({
      workspace: 'workflow', ticket, branch: ticket, base: 'main', state: 'working', iteration: 1, mr_attempts: 0, updated_at: '2026-11-05T10:00:00.000Z', created_at: '2026-11-05T10:00:00.000Z',
      error: null, prepared_commit: null, worktree: `/wt/${ticket}`, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: ticket, cost_usd: null, review: null, review_ended_at: null,
      gate: null, now: null, tool_calls: 0, stop: null,
    });
    for (const ticket of ['SF-1', 'fix-login']) {
      const page = await openPage(`#workflow/${ticket}`, [row('SF-1'), row('fix-login')]);
      assert.deepEqual([root(page).hidden, page.$('job').hidden, page.location.hash], [true, false, `#workflow/${ticket}`], ticket);
    }
  });
});

test('a step that only the unsaved draft has: its address, and the page opened again while it was selected, wait for the draft\'s check and then open its details; a step chosen meanwhile, or a closed panel, stays; one the draft lacks too selects nothing', async () => {
  await withSite(async (site) => {
    await site.put(undefined, HEAD);
    const form = await openForm(site);
    const { page } = form;
    const heading = (): string => root(page).querySelector('.wf-inspector h3')!.textContent;
    const reopen = async (hash: string): Promise<FetchRequest> => {
      page.$('open-board').click();
      page.location.hash = hash;
      page.window.dispatch('hashchange');
      await form.pass(await form.next());
      assert.deepEqual([heading(), barSays(page)], ['Choose a step', 'Checking the draft…'], hash);
      return form.next();
    };
    named(page, 'yaml')!.click();
    await form.settle();
    source(page).value = `${HEAD}insert_after:\n  - after: clean\n    step:\n      id: polish\n      executor: claude\n      action: simplify\n`;
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    named(page, 'steps')!.click();

    await form.pass(await reopen('#workflow/polish'));
    const name = (): FakeElement => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === 'polish')!;
    assert.deepEqual([heading(), name().getAttribute('aria-pressed'), name().scrolledIntoView, page.location.hash], ['Polish', 'true', 1, '#workflow']);
    // Opened again without a step's address: the selected one comes back the same way.
    await form.pass(await reopen('#workflow'));
    assert.equal(heading(), 'Polish');

    let check = await reopen('#workflow/polish');
    select(page, 'fix');
    await form.pass(check);
    assert.equal(heading(), 'Fix');
    check = await reopen('#workflow/unknown');
    await form.pass(check);
    assert.equal(heading(), 'Choose a step');
    check = await reopen('#workflow/polish');
    check.fail('cut');
    await page.flush();
    assert.deepEqual([heading(), barSays(page)], ['Choose a step', 'The draft could not be checked (cut).']);

    // A step both have is open at once, and closed before the answer it stays closed.
    page.$('open-board').click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.pass(await form.next());
    assert.equal(heading(), 'Implement');
    root(page).querySelector('.wf-inspector [data-wf="close"]')!.click();
    await form.settle();
    assert.equal(heading(), 'Choose a step');

    // A Save under way when the page was left, answered before the check: its answer decides.
    named(page, 'save')!.click();
    const save = await form.next();
    page.$('open-board').click();
    page.location.hash = '#workflow/polish';
    page.window.dispatch('hashchange');
    await form.pass(await form.next());
    check = await form.next();
    assert.equal(heading(), 'Choose a step');
    await form.pass(save);
    assert.deepEqual([heading(), barSays(page)], ['Polish', 'Saved workflows/app.yaml.']);
    await form.pass(check);
    assert.deepEqual([heading(), barSays(page)], ['Polish', 'Saved workflows/app.yaml.']);
  });
});

test('the text open while another workspace is chosen: it waits for the page\'s read of that workspace, so the panel never shows the values of the one before; a read that fails says so, and Retry brings the text', async () => {
  await withSite(async (site) => {
    const text = effort('high');
    await site.put(undefined, effort('low'));
    await writeFile(site.path('beta'), text);
    const form = await openForm(site);
    const { page } = form;
    named(page, 'yaml')!.click();
    await form.settle();
    const said = (): string => root(page).querySelector('.wf-body')!.textContent;
    // The workspace chosen: its page read, which is returned, comes before anything of its file.
    const choose = async (name: string): Promise<FetchRequest> => {
      const pick = root(page).querySelector('.dg-pick')!;
      pick.value = name;
      pick.dispatch('change');
      const asked = page.requests.length;
      const read = await form.next();
      assert.equal(read.path, `api/workflows?workspace=${name}`);
      assert.deepEqual([page.requests.length, said(), root(page).querySelector('.wf-inspector') === null], [asked, 'Loading the workflow…', true], name);
      return read;
    };
    assert.equal(onPanel(page), 'low · set for this workspace');
    await form.pass(await choose('beta'));
    assert.equal(said(), 'Reading the workflow file…');
    await form.settle();
    assert.deepEqual([onPanel(page), offered(page, IMPLEMENT_EFFORT), lineAt(page)], ['high · set for this workspace', ['low', 'medium', 'high*', 'xhigh', 'max'], 4]);
    await form.pass(await choose('app'));
    await form.settle();
    assert.deepEqual([onPanel(page), offered(page, IMPLEMENT_EFFORT)], ['low · set for this workspace', ['low*', 'medium', 'high', 'xhigh', 'max']]);

    (await choose('beta')).fail('cut');
    await page.flush();
    assert.equal(said(), 'The workflow could not be read (cut).Retry');
    named(page, 'retry')!.click();
    await form.settle();
    assert.deepEqual([onPanel(page), source(page).value], ['high · set for this workspace', text]);
  }, { others: ['beta'] });
});

// ---------- The form's other values: on or off, who checks a plan, the rounds ----------

const SIMPLIFY = 'steps.simplify.enabled';
const CHECKS = 'planning.task_check.enabled';
const WHO = 'planning.task_check.executor';
const REVISION = 'planning.plan_revision.enabled';
const ROUNDS = 'planning.plan_revision.rounds';
// The details that hold a value, by its place.
const holderOf = (at: string): string => (at.startsWith('steps.') ? at.split('.')[1]! : `plan:${at.split('.')[1]}`);
// A value's button clicked where its details are open, its requests answered.
async function choose(form: Form, at: string, value: string | number | boolean): Promise<void> {
  select(form.page, holderOf(at));
  pickOf(form.page, at, String(value))!.click();
  await form.settle();
}
// The sentences right under a row's value: what the value means, or why it has no switch.
const said = (page: Page, row: string): string[] => (rows(page)[row]!.children as FakeElement[]).filter((node) => node.tagName === 'P').map((node) => node.textContent);
// The same after its details are selected.
function saidAt(page: Page, key: string, row = 'Enabled'): string[] {
  select(page, key);
  return said(page, row);
}
const SWITCH = ['On', 'Off'];
const starred = (names: string[], pressed: string): string[] => names.map((name) => (name === pressed ? `${name}*` : name));
const PEOPLE = ['Claude alone', 'Codex alone', 'Claude and Codex'];

// The row of a Simplify step where no file and nobody else says a word.
const UNSET = 'off · the factory\'s own (SF_SIMPLIFY is not set)';

test('a workspace without a file: Simplify on, Claude alone, two rounds and the revision on, each by a click with its line in the bar and no setting\'s name; one Save writes them, the switches and the number as such', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    const here = 'set for this workspace';
    const planned: string[] = [];
    const steps: string[] = [];
    for (const [at, value, before, after, line] of [
      [SIMPLIFY, true, starred(SWITCH, 'Off'), starred(SWITCH, 'On'), `Simplify, Enabled: off · the factory's own → on · ${here}`],
      [WHO, 'claude', PEOPLE, starred(PEOPLE, 'Claude alone'), `Plan check, Who checks: the default rule → Claude alone · ${here}`],
      [ROUNDS, 2, ['1', '2', '3', '4', '5'], ['1', '2*', '3', '4', '5'], `Plan revision, Rounds: not set → 2 · ${here}`],
      [REVISION, true, starred(SWITCH, 'Off'), starred(SWITCH, 'On'), `Plan revision, Revision in this workspace: off · the factory's own → on · ${here}`],
    ] as const) {
      select(page, holderOf(at));
      assert.deepEqual(offered(page, at), before, at);
      await choose(form, at, value);
      assert.deepEqual([offered(page, at), focused(page)], [after, `fm:${at}=${value}`], at);
      (at === SIMPLIFY ? steps : planned).push(line);
      assert.deepEqual([...barLines(page)].sort(), [...planned, ...steps].sort());
      assert.doesNotMatch(barOf(page)!.textContent, /SF_|\(.*\)|config\.toml|plan_revision|task_check/);
      assert.equal(await ownText(site), null);
    }
    assert.ok(barOf(page)!.textContent.includes(RUNS));
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), `${HEAD}steps:\n  simplify:\n    enabled: true\nplanning:\n  task_check:\n    executor: claude\n  plan_revision:\n    rounds: 2\n    enabled: true\n`);
    assert.deepEqual([barSays(page), barOf(page)!.textContent.includes(RUNS)], ['Saved workflows/app.yaml.', true]);
    assert.deepEqual([details(page, 'simplify').Enabled, details(page, 'plan:plan_revision').Rounds], ['on · set for this workspace', '2 · set for this workspace']);
  });
});

test('Simplify by its switch against what the setting says, saved, then given back, with nothing set and with SF_SIMPLIFY=on: the row, the bar, the button and the file each time', async () => {
  for (const [settings, from, unsaved, before] of [[{}, false, 'the factory\'s own', UNSET], [{ SF_SIMPLIFY: 'on' }, true, 'set for the whole factory', 'on · set for the whole factory (SF_SIMPLIFY)']] as const) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      const [was, now] = from ? ['on', 'off'] : ['off', 'on'];
      assert.equal(details(page, 'simplify').Enabled, before);
      await choose(form, SIMPLIFY, !from);
      assert.deepEqual([valueOf(rows(page).Enabled!), barLines(page)], [`${now} · set for this workspace`, [`Simplify, Enabled: ${was} · ${unsaved} → ${now} · set for this workspace`]]);
      named(page, 'save')!.click();
      await form.settle();
      assert.equal(await ownText(site), `${HEAD}steps:\n  simplify:\n    enabled: ${!from}\n`);
      select(page, 'simplify');
      assert.equal(partOfRow(page, SIMPLIFY, 'back')!.textContent, `Use the factory's value: ${was}`);
      partOfRow(page, SIMPLIFY, 'back')!.click();
      await form.settle();
      assert.deepEqual([valueOf(rows(page).Enabled!), barLines(page)], [before, [`Simplify, Enabled: ${now} · set for this workspace → ${was} · ${unsaved}`]]);
      named(page, 'save')!.click();
      await form.settle();
      assert.equal(await ownText(site), HEAD);
      assert.deepEqual([details(page, 'simplify').Enabled, partOfRow(page, SIMPLIFY, 'back')], [before, undefined]);
    }, { settings });
  }
});

test('a switch, who checks and the rounds given back to the shared file\'s, the factory\'s and the value of workspaces.json: the button says what then holds, and a click on the value underneath does the same', async () => {
  const common = file('classic', { steps: { simplify: { enabled: false } }, planning: { task_check: { executor: 'codex' } } });
  // Each value the own file states, what its button says, the value underneath and its button (none for the default rule and for no rounds), and the row after.
  const cases = async (shared: string | undefined, entry: Body, list: Array<[at: string, own: unknown, says: string, under: string | null, row: string, after: string]>): Promise<void> => withSite(async (site) => {
    for (const [at, own, says, under, row, after] of list) {
      const [first, second, field] = at.split('.') as [string, string, string];
      const text = `${stringify({ schema_version: 1, extends: shared === undefined ? 'classic' : 'shared' })}# ours\n${stringify({ [first]: { [second]: { [field]: own } } })}`;
      for (const by of ['button', 'value']) {
        if (by === 'value' && under === null) {
          continue;
        }
        await site.put(shared, text);
        const form = await openForm(site);
        const { page } = form;
        select(page, holderOf(at));
        assert.equal(partOfRow(page, at, 'back')!.textContent, says, at);
        (by === 'button' ? partOfRow(page, at, 'back') : pickOf(page, at, under!))!.click();
        await form.settle();
        assert.deepEqual([valueOf(rows(page)[row]!), partOfRow(page, at, 'back') === undefined], [after, true], `${at} by its ${by}`);
        named(page, 'save')!.click();
        await form.settle();
        assert.equal(await ownText(site), `${stringify({ schema_version: 1, extends: shared === undefined ? 'classic' : 'shared' })}# ours\n`, `${at} by its ${by}`);
      }
    }
  }, { entry });
  await cases(common, {}, [
    [SIMPLIFY, true, 'Use the shared value: off', 'false', 'Enabled', 'off · from the shared settings'],
    [WHO, 'both', 'Use the shared value: Codex alone', 'codex', 'Who checks', 'Codex alone · from the shared settings'],
  ]);
  await cases(undefined, {}, [
    [SIMPLIFY, true, 'Use the factory\'s value: off', 'false', 'Enabled', UNSET],
    [CHECKS, false, 'Use the factory\'s value: on', 'true', 'Automatic checks in this workspace', 'on · the factory\'s own'],
    [WHO, 'claude', 'Use the factory\'s value: the default rule', null, 'Who checks', 'Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket\'s planner is Claude Code or the Task\'s text was not last written by ChatGPT (the default rule) · the factory\'s own'],
    [ROUNDS, 3, 'Use the factory\'s value: not set', null, 'Rounds', 'not set (default: set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json)'],
  ]);
  await cases(undefined, { plan_revision: { rounds: 2 } }, [
    [ROUNDS, 3, 'Use the value from workspaces.json: 2', '2', 'Rounds', '2 (workspaces.json: plan_revision.rounds)'],
    [REVISION, false, 'Use the value from workspaces.json: on', 'true', 'Revision in this workspace', 'on (workspaces.json: plan_revision)'],
  ]);
});

test('the revision turned on while no rounds are set is refused in its row and the draft stays; with the rounds chosen it is taken, and then the rounds cannot be given back', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    const refusal = 'Not changed. Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
    await choose(form, SIMPLIFY, true);
    const draft = barLines(page);
    await choose(form, REVISION, true);
    assert.deepEqual([noteOf(page, REVISION), offered(page, REVISION), focused(page), barLines(page)], [refusal, starred(SWITCH, 'Off'), `fm:${REVISION}=true`, draft]);
    await choose(form, ROUNDS, 2);
    await choose(form, REVISION, true);
    assert.deepEqual([noteOf(page, REVISION), offered(page, REVISION), barLines(page).length], ['', starred(SWITCH, 'On'), 3]);
    partOfRow(page, ROUNDS, 'back')!.click();
    await form.settle();
    assert.deepEqual([noteOf(page, ROUNDS), offered(page, ROUNDS)], [refusal, ['1', '2*', '3', '4', '5']]);
  });
});

test('the Codex gate turned off is taken, the Claude review after it refused: no review would be left', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    await choose(form, 'steps.codex_gate.enabled', false);
    assert.deepEqual([said(page, 'Enabled'), barLines(page)], [
      ['Claude alone reviews every change. A Task that asks for the Codex gate does not start.'], ['Codex gate, Enabled: on · the factory\'s own → off · set for this workspace'],
    ]);
    await choose(form, 'steps.claude_review.enabled', false);
    assert.equal(noteOf(page, 'steps.claude_review.enabled'), 'Not changed. No review is left: the Claude review is off here, and the Codex gate is off too (workflows/app.yaml: steps.codex_gate.enabled). The last review does not replace them.');
    assert.deepEqual([offered(page, 'steps.claude_review.enabled'), said(page, 'Enabled'), barLines(page).length], [starred(SWITCH, 'On'), [], 1]);
    // The gate on again, the Claude review goes.
    await choose(form, 'steps.codex_gate.enabled', true);
    await choose(form, 'steps.claude_review.enabled', false);
    assert.deepEqual([said(page, 'Enabled'), saidAt(page, 'codex_gate')], [['Codex alone reviews every change. A Task that asks for the Claude review does not start.'], []]);
  }, { settings: { SF_GATE: 'codex', SF_CODEX: process.execPath } });
});

const NO_SKILL = ['It does not run: no skill is set for it.'];
const UNCHECKED = ['No plan is checked unless somebody asks for it, and none is revised. Where plans start by themselves, a new one starts unchecked.'];
const NOT_REVISED = ['It does not run while the automatic plan checks are off.'];

test('what a step\'s switch means, by its action and only in that state: the last review and Design review off, the last review on without a skill; none for Simplify and Hand-over; the panel beside the text says it too', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    assert.deepEqual([saidAt(page, 'last_review'), saidAt(page, 'design_review')], [NO_SKILL, ['A Task that claims a redesign or a nontrivial change does not start without a waiver.']]);
    await choose(form, 'steps.last_review.enabled', false);
    assert.deepEqual(said(page, 'Enabled'), ['Nobody reads the finished change once more before the commit.']);
    await choose(form, 'steps.design_review.enabled', true);
    assert.deepEqual(said(page, 'Enabled'), []);
    for (const [id, on] of [['simplify', true], ['handover', false]] as const) {
      assert.deepEqual(saidAt(page, id), [], id);
      await choose(form, `steps.${id}.enabled`, on);
      assert.deepEqual([valueOf(rows(page).Enabled!), said(page, 'Enabled')], [`${on ? 'on' : 'off'} · set for this workspace`, []], id);
    }
    // Beside the text the same row, sentence and controls.
    select(page, 'last_review');
    named(page, 'yaml')!.click();
    await form.settle();
    assert.deepEqual([said(page, 'Enabled'), offered(page, 'steps.last_review.enabled')], [['Nobody reads the finished change once more before the commit.'], ['On', 'Off*']]);

    // A list of its own, an empty one too, decides over the workspace's key.
    for (const [skills, says] of [[['code-review'], []], [[], NO_SKILL]] as const) {
      await site.put(undefined, file('classic', { steps: { last_review: { skills } } }));
      assert.deepEqual(saidAt((await openForm(site)).page, 'last_review'), says);
    }
    // Its action bound without the workspace's key: the page does not know whether it has a skill.
    await site.put(undefined, file('classic', { bindings: { actions: { last_review: { executor: 'claude', handler: 'last_review' } } } }));
    assert.deepEqual(saidAt((await openForm(site)).page, 'last_review'), []);
  });
  await withSite(async (site) => {
    await site.put(undefined);
    assert.deepEqual(saidAt((await openForm(site)).page, 'last_review'), [], 'the workspace\'s key alone');
    await site.put(undefined, file('classic', { steps: { last_review: { skills: [] } } }));
    assert.deepEqual(saidAt((await openForm(site)).page, 'last_review'), NO_SKILL, 'the empty list wins');
  }, { entry: { last_review_skill: '/srv/skills/last-review' } });
});

test('what the planning\'s values mean: the checks off, the revision on without them, here or on this machine, and the agent that does not check, whose controls stay', async () => {
  const row = 'Automatic checks in this workspace';
  const revision = 'Revision in this workspace';
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    const claude = (): string[][] => ['Claude model', 'Claude effort'].map((name) => saidAt(page, 'plan:task_check', name));
    const codex = (): string[][] => ['Codex model', 'Codex effort'].map((name) => saidAt(page, 'plan:task_check', name));
    const [none, onlyClaude, onlyCodex] = [[[], []], Array(2).fill(['Not used: only Claude checks.']), Array(2).fill(['Not used: only Codex checks.'])];
    assert.deepEqual([saidAt(page, 'plan:task_check', row), saidAt(page, 'plan:plan_revision', revision)], [[], []]);
    await choose(form, WHO, 'claude');
    assert.deepEqual([claude(), codex()], [none, onlyClaude]);
    assert.deepEqual([offered(page, 'planning.task_check.codex.effort').length, partOfRow(page, 'planning.task_check.codex.model', 'name') !== undefined], [4, true]);
    await choose(form, WHO, 'codex');
    assert.deepEqual([claude(), codex()], [onlyCodex, none]);
    await choose(form, WHO, 'both');
    assert.deepEqual([claude(), codex()], [none, none]);
    await choose(form, CHECKS, false);
    assert.deepEqual([said(page, row), saidAt(page, 'plan:plan_revision', revision)], [UNCHECKED, NOT_REVISED]);
    await choose(form, REVISION, false);
    assert.deepEqual(said(page, revision), []);
    await choose(form, REVISION, true);
    await choose(form, CHECKS, true);
    assert.deepEqual([said(page, row), saidAt(page, 'plan:plan_revision', revision)], [[], []]);
  }, { entry: { plan_revision: { rounds: 2 } } });
  await withSite(async (site) => {
    await site.put(undefined);
    const { page } = await openForm(site);
    assert.deepEqual([saidAt(page, 'plan:task_check', row), saidAt(page, 'plan:plan_revision', revision)], [[], NOT_REVISED]);
  }, { entry: { plan_revision: { rounds: 2 } }, settings: { SF_TASK_CHECK_AUTO: 'off' } });
});

// A settings file's entry that adds a step after another one.
const adds = (id: string, after: string, more: Body = {}): Body => ({ after, step: { id, executor: 'claude', action: 'simplify', ...more } });

test('what a saved file says of the planning is pressed in its rows, whose choices stay with the checks off and Claude alone; a step\'s switch says the file\'s word', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { planning: { task_check: { claude: { effort: 'low' } }, plan_revision: { enabled: true, rounds: 2 } } }));
    const form = await openForm(site);
    const { page } = form;
    const [claude, codex] = ['planning.task_check.claude.effort', 'planning.plan_revision.effort'];
    select(page, 'plan:task_check');
    assert.deepEqual([onRail(page, claude), offered(page, claude)], ['Claude effort low only here', ['low*', 'medium', 'high', 'xhigh', 'max']]);
    select(page, 'plan:plan_revision');
    assert.deepEqual([offered(page, REVISION), offered(page, ROUNDS), offered(page, codex)], [starred(SWITCH, 'On'), ['1', '2*', '3', '4', '5'], ['low', 'medium', 'high', 'xhigh']]);
    await choose(form, codex, 'high');
    assert.deepEqual([offered(page, codex), barLines(page), barButtons(page)],
      [['low', 'medium', 'high*', 'xhigh'], ['Plan revision, Codex effort: Codex default → high · set for this workspace'], ['Save', 'Undo all']]);
  });
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { steps: { last_review: { enabled: false } }, insert_after: [adds('tidy', 'clean')], planning: { task_check: { enabled: false, executor: 'claude' } } }));
    const form = await openForm(site);
    const { page } = form;
    for (const [id, words, choices] of [['last_review', 'off · set for this workspace', starred(SWITCH, 'Off')], ['design_review', 'off · the factory\'s own', starred(SWITCH, 'Off')], ['simplify', UNSET, starred(SWITCH, 'Off')], ['tidy', UNSET, []]] as const) {
      select(page, id);
      assert.deepEqual([valueOf(rows(page).Enabled!), offered(page, `steps.${id}.enabled`)], [words, choices], id);
    }
    assert.deepEqual([saidAt(page, 'plan:task_check', 'Automatic checks in this workspace'), said(page, 'Codex model')], [UNCHECKED, ['Not used: only Claude checks.']]);
    // Claude's effort, which the file does not say: the one in force is pressed.
    assert.deepEqual([offered(page, CHECKS), offered(page, WHO), offered(page, 'planning.task_check.claude.effort')], [starred(SWITCH, 'Off'), starred(PEOPLE, 'Claude alone'), ['low', 'medium', 'high*', 'xhigh', 'max']]);
    assert.deepEqual(saidAt(page, 'plan:plan_revision', 'Revision in this workspace'), NOT_REVISED);
    // The rounds of workspaces.json have the revision on; other ones chosen here leave it on.
    await choose(form, ROUNDS, 5);
    assert.deepEqual([offered(page, REVISION), barLines(page)], [starred(SWITCH, 'On'), ['Plan revision, Rounds: 2 · from workspaces.json → 5 · set for this workspace']]);
  }, { entry: { plan_revision: { rounds: 2 } } });
});

test('an added step: with optional: true it is turned on, the own file\'s in its entry, the shared file\'s under steps; without the line its row says it has no switch and names the file that adds it; the answer names the file of each switch and of each added step', async () => {
  await withSite(async (site) => {
    const shared = file('classic', { insert_after: [adds('common', 'clean', { optional: true }), adds('common_fixed', 'common')], steps: { handover: { enabled: false } } });
    const own = `${file('shared', { insert_after: [adds('tidy', 'clean', { optional: true }), adds('tidy_fixed', 'tidy')], steps: { design_review: { enabled: true } } })}# the end\n`;
    await site.put(shared, own);
    const shown = await readOk(site);
    const files = (id: string): Array<string | null> => {
      const step = stepIn(shown, id);
      return [step.enabled_in, step.added_in];
    };
    assert.deepEqual(['simplify', 'handover', 'design_review', 'common', 'tidy'].map(files), [[null, null], ['shared', null], ['overlay', null], [null, 'shared'], [null, 'overlay']]);

    const form = await openForm(site);
    const { page } = form;
    for (const [id, name] of [['tidy_fixed', 'workflows/app.yaml'], ['common_fixed', 'workflows/_shared.yaml']] as const) {
      select(page, id);
      assert.deepEqual([valueOf(rows(page).Enabled!), offered(page, `steps.${id}.enabled`), said(page, 'Enabled')],
        [UNSET, [], [`It has no switch. For one, add the line "optional: true" to this step in ${name}.`]], id);
    }
    // A step of the template without a switch has no such row.
    select(page, 'implement');
    assert.equal(Object.hasOwn(rows(page), 'Enabled'), false);
    await choose(form, 'steps.tidy.enabled', true);
    assert.deepEqual([valueOf(rows(page).Enabled!), said(page, 'Enabled')], ['on · set for this workspace', []]);
    await choose(form, 'steps.common.enabled', true);
    named(page, 'save')!.click();
    await form.settle();
    const entry = '      id: tidy\n      executor: claude\n      action: simplify\n      optional: true\n';
    assert.ok(own.includes(entry));
    assert.equal(await ownText(site), own.replace('    enabled: true\n', '    enabled: true\n  common:\n    enabled: true\n').replace(entry, `${entry}      enabled: true\n`));
    assert.deepEqual([stepIn(await readOk(site), 'tidy').enabled_in, stepIn(await readOk(site), 'common').enabled_in], ['overlay', 'overlay']);
  });
});

test('an action\'s own setting named "enabled" or "skills" stays plain text: the switch, its sentences and the one on skills stand only at the step\'s own row, which the click changes', async () => {
  await withSite(async (site) => {
    const binding = (handler: string): Body => ({ executor: 'claude', handler, settings: { enabled: 'SF_HANDOFF', skills: 'SF_HANDOFF' } });
    const text = file('classic', {
      bindings: { actions: { simplify: binding('simplify'), design_review: binding('design_review'), last_review: binding('last_review') } },
      insert_after: [adds('tidy', 'clean')], steps: { last_review: { skills: ['code-review'] } },
    });
    await site.put(undefined, text);
    const form = await openForm(site);
    const { page } = form;
    // Every row of that name: its value, its place, its sentences and how many controls it has.
    const all = (name: string): unknown[] => {
      const cells = settingsPart(page).querySelectorAll('dt, dd');
      return cells.flatMap((cell, index) => (index % 2 === 0 && cell.textContent === name ? [cells[index + 1]!] : []))
        .map((cell) => [valueOf(cell), cell.dataset.wf, (cell.children as FakeElement[]).filter((node) => node.tagName === 'P').map((node) => node.textContent), cell.querySelectorAll('.fm').length]);
    };
    const bound = ['checkout (SF_HANDOFF, default)', undefined, [], 0];
    const off = ['A Task that claims a redesign or a nontrivial change does not start without a waiver.'];
    const at = 'steps.design_review.enabled';
    select(page, 'design_review');
    assert.deepEqual(all('Enabled'), [bound, ['off · the factory\'s own', `row:${at}`, off, 1]]);
    assert.deepEqual(offered(page, at), starred(SWITCH, 'Off'));
    await choose(form, at, true);
    assert.deepEqual(all('Enabled'), [bound, ['on · set for this workspace', `row:${at}`, [], 1]]);
    // An added step without a switch, and the sentence on a step's skills.
    select(page, 'tidy');
    assert.deepEqual(all('Enabled'), [bound, [UNSET, undefined, ['It has no switch. For one, add the line "optional: true" to this step in workflows/app.yaml.'], 0]]);
    select(page, 'last_review');
    assert.deepEqual(all('Skills'), [bound, ['code-review · set for this workspace', undefined, ['Skills are chosen in the YAML, step by step.'], 0]]);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), `${text}  design_review:\n    enabled: true\n`);
  });
});

test('somebody who cannot edit sees the rows and what the values mean, no control, and not how an added step gets a switch', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { insert_after: [adds('tidy', 'implement')], planning: { task_check: { enabled: false, executor: 'claude' } } }));
    const page = await openPage();
    const request = page.requests.find(({ path }) => path.startsWith('api/workflows'))!;
    const reply = await fetchRaw(new URL(request.path, site.dashboard.url));
    // The dashboard's answer, as one without the editor gives it.
    request.respond(200, { ...JSON.parse(reply.body), can_edit_overlay: false });
    await page.flush();
    assert.deepEqual([saidAt(page, 'last_review'), saidAt(page, 'tidy'), valueOf(rows(page).Enabled!), details(page, 'simplify').Enabled], [NO_SKILL, [], UNSET, UNSET]);
    assert.deepEqual([saidAt(page, 'plan:task_check', 'Automatic checks in this workspace'), said(page, 'Codex effort'), valueOf(rows(page)['Who checks']!)], [UNCHECKED, ['Not used: only Claude checks.'], 'Claude alone · set for this workspace']);
    for (const key of ['simplify', 'last_review', 'tidy', 'plan:task_check', 'plan:plan_revision']) {
      select(page, key);
      assert.equal(root(page).querySelectorAll('.fm').length, 0, key);
    }
  });
});

// The skills of the planning's agents: each one's stage and place in the file, and its row.
const SKILL_ROWS = [['task_check', 'claude', 'Claude skills'], ['task_check', 'codex', 'Codex skills'], ['plan_revision', undefined, 'Codex skills'], ['planner_session', undefined, 'Skills']] as const;
const IN_YAML = 'Skills are chosen in the YAML, step by step.';
// The planning block of a settings file with these lists, in the order of SKILL_ROWS; undefined: no list there.
const skillLists = (...lists: Array<string[] | undefined>): Body => {
  const [claude, codex, revision, planner] = lists.map((skills) => (skills === undefined ? undefined : { skills: [...skills] }));
  return { planning: { ...(claude ?? codex ? { task_check: { ...(claude && { claude }), ...(codex && { codex }) } } : {}), ...(revision && { plan_revision: revision }), ...(planner && { planner_session: planner }) } };
};

test('the planning\'s skills: a row for each checker, the revision and the planner with a shared list, an own, an empty one or the template\'s, the sentence on the YAML under it for who can edit; an agent without a list has none; ChatGPT\'s row only where its skills differ, without that sentence', async () => {
  await withSite(async (site) => {
    // Each row's text, in the order of SKILL_ROWS, then ChatGPT's.
    const shown = (page: Page): Array<string | undefined> => [
      ...SKILL_ROWS.map(([stage, , name]) => details(page, `plan:${stage}`)[name]), details(page, 'plan:planner_session')['ChatGPT\'s skills'],
    ];
    const check = async (expected: Array<string | undefined>): Promise<Page> => {
      const { page } = await openForm(site);
      assert.deepEqual(shown(page), expected);
      for (const [index, [stage, provider, name]] of SKILL_ROWS.entries()) {
        if (expected[index] !== undefined) {
          assert.deepEqual(saidAt(page, `plan:${stage}`, name), [...(provider === 'codex' ? ['Not used: only Claude checks.'] : []), IN_YAML], name);
          assert.equal(offered(page, ['planning', stage, ...(provider === undefined ? [] : [provider]), 'skills'].join('.')).length, 0);
        }
      }
      if (expected[4] !== undefined) {
        assert.deepEqual(saidAt(page, 'plan:planner_session', 'ChatGPT\'s skills'), []);
      }
      return page;
    };
    const factory = 'grilling, prototype · the factory\'s own';
    const alone = 'ChatGPT does not read a workspace\'s file';
    await site.put(undefined);
    await check([undefined, undefined, undefined, factory, undefined]);

    const common = file('classic', skillLists(['tdd'], ['grilling', 'tdd'], ['tdd'], ['prototype']));
    const of = 'from the shared settings';
    await site.put(common);
    const listed = await check([`tdd · ${of}`, `grilling, tdd · ${of}`, `tdd · ${of}`, `prototype · ${of}`, undefined]);
    // The rows come after the policy's, before the rules.
    select(listed, 'plan:task_check');
    const names = Object.keys(rows(listed));
    assert.deepEqual(names.slice(names.indexOf('Codex effort'), names.indexOf('Codex effort') + 4), ['Codex effort', 'Rules budget (plan check and Start)', 'Claude skills', 'Codex skills']);
    const own = 'set for this workspace';
    await site.put(common, file('shared', skillLists(['grilling'], [], [], ['tdd'])));
    await check([`grilling · ${own}`, `none · ${own}`, `none · ${own}`, `tdd · ${own}`, `prototype · ${of} (${alone})`]);
    // A workspace that extends the template: ChatGPT still has the shared list; its own list in another order differs.
    await site.put(common, file('classic'));
    await check([undefined, undefined, undefined, factory, `prototype · ${of} (${alone})`]);
    await site.put(undefined, file('classic', skillLists(undefined, undefined, undefined, [])));
    await check([undefined, undefined, undefined, `none · ${own}`, `${factory} (${alone})`]);
    // A shared file with a fault: ChatGPT has the factory's own, as its planning takes it then.
    await site.put('steps: [', file('classic', skillLists(undefined, undefined, undefined, ['tdd'])));
    await check([undefined, undefined, undefined, `tdd · ${own}`, `${factory} (${alone})`]);
    await site.put(file('classic', skillLists(undefined, undefined, undefined, [])), file('shared', skillLists(['tdd'], undefined, undefined, ['tdd', 'grilling'])));
    await check([`tdd · ${own}`, undefined, undefined, `tdd, grilling · ${own}`, `none · ${of} (${alone})`]);

    // Somebody who cannot edit has the rows without the sentence.
    const page = await openPage();
    const request = page.requests.find(({ path }) => path.startsWith('api/workflows'))!;
    request.respond(200, { ...JSON.parse((await fetchRaw(new URL(request.path, site.dashboard.url))).body), can_edit_overlay: false });
    await page.flush();
    assert.deepEqual([saidAt(page, 'plan:task_check', 'Claude skills'), saidAt(page, 'plan:planner_session', 'Skills'), valueOf(rows(page).Skills!)], [[], [], `tdd, grilling · ${own}`]);
  });
});

test('the skills of an agent that does not check are said to be not used; a change of who checks reaches the sentence before Save', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { planning: { task_check: { executor: 'claude', claude: { skills: ['grilling'] }, codex: { skills: ['tdd'] } } } }));
    const form = await openForm(site);
    const { page } = form;
    assert.deepEqual([saidAt(page, 'plan:task_check', 'Claude skills'), said(page, 'Codex skills')], [[IN_YAML], ['Not used: only Claude checks.', IN_YAML]]);
    await choose(form, WHO, 'codex');
    assert.deepEqual([said(page, 'Claude skills'), said(page, 'Codex skills')], [['Not used: only Codex checks.', IN_YAML], [IN_YAML]]);
    // The list stays in the file through a save of the form.
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), file('classic', { planning: { task_check: { executor: 'codex', claude: { skills: ['grilling'] }, codex: { skills: ['tdd'] } } } }));
    // Beside the text the YAML is there to be written: no sentence on it.
    named(page, 'yaml')!.click();
    await form.settle();
    assert.deepEqual([heading(page), said(page, 'Claude skills'), said(page, 'Codex skills')], ['Plan check', ['Not used: only Codex checks.'], []]);
  });
});

test('Preview and Save refuse a skill of the planning that is not installed, at its place and without its name; a broken shared file leaves the page, Preview and Save of a workspace that extends the template as they are', async () => {
  await withSite(async (site) => {
    const good = file('classic', skillLists(['tdd'], undefined, undefined, ['grilling']));
    await site.put(undefined, good);
    const sha256 = createHash('sha256').update(good).digest('hex');
    const message = 'Skill 2 is not installed (sf skills lists the installed ones).';
    for (const index of SKILL_ROWS.keys()) {
      const content = file('classic', skillLists(...SKILL_ROWS.map((_row, at) => (at === index ? ['tdd', 'absent'] : undefined))));
      const preview = await post(site, `${OVERLAY_API}/validate`, { content });
      assert.deepEqual([preview.answer.result.valid, preview.answer.result.diagnostic.message, typeof preview.answer.result.diagnostic.line], [false, message, 'number']);
      const save = await post(site, OVERLAY_API, { content, sha256 });
      assert.notEqual(save.status, 200, save.text);
      assert.ok(save.text.includes(message) && !save.text.includes('absent'), save.text);
      assert.equal(await readFile(site.path('app'), 'utf8'), good);
    }
    const before = await readOk(site);
    await writeFile(site.path('_shared'), `schema_version: 1\nextends: classic\nplanning:\n  planner_session: ${SENTINEL}\n`);
    assert.deepEqual(await readOk(site), before);
    assert.equal(details(await shownPage(site), 'plan:planner_session').Skills, 'grilling · set for this workspace');
    const preview = await post(site, `${OVERLAY_API}/validate`, { content: good });
    assert.deepEqual(preview.answer.result, { valid: true, projection: before, places: workflowPlaces(good) });
    assert.equal((await post(site, OVERLAY_API, { content: good, sha256 })).status, 200);
  });
});

// The rows of a step's details that say a limit, by name.
const LIMIT_ROWS = ['Turn limit', 'Continues after the turn limit', 'Rounds without progress', 'Token budget'];
const limitRows = (page: Page, key: string): Record<string, string> => Object.fromEntries(Object.entries(details(page, key)).filter(([name]) => LIMIT_ROWS.includes(name)));
// The rounds of the return from Reviews to Fix, on the rail and in Fix's details.
function reviewRoute(page: Page): Array<string | undefined> {
  const on = root(page).querySelectorAll('.wp-looplabel').find((node) => node.dataset.wfroute!.split(' ').includes('review_fix'))?.textContent.replace('↺ ', '');
  select(page, 'fix');
  const part = root(page).querySelectorAll('.wf-inspector .wf-part').find((node) => node.querySelector('h4')!.textContent === 'By itself')!;
  return [on, part.querySelectorAll('li').map((node) => node.textContent).find((line) => line.startsWith('Findings go back to Fix, up to') && !line.endsWith('up to 1 round.'))];
}
// Its words in both places: the cap counts the rounds without progress alone.
const returns = (rounds: number): string[] => ['', '.'].map((end) => `Findings go back to Fix, up to ${rounds} rounds without progress${end}`);

test('the limits of a step are those its next job gets: the shared file\'s 300 at Implement, Fix and the MR text, the workspace\'s own over it, with the rounds of the route; a draft typed in YAML shows its number beside the text and in Steps', async () => {
  await withSite(async (site) => {
    const look = { id: 'human_review', executor: 'claude', action: 'skill', skills: ['tdd'], findings: 'fix' };
    await site.put(file('classic', { limits: { implementer_max_turns: 300, stalled_review_rounds: 1200 }, insert_after: [{ after: 'implement', step: look }] }));
    const turns = { 'Turn limit': '300 · from the shared settings', 'Continues after the turn limit': '1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)' };
    const page = await shownPage(site);
    assert.deepEqual([limitRows(page, 'implement'), limitRows(page, 'mr_text')], [turns, turns]);
    assert.deepEqual(limitRows(page, 'fix'), { ...turns, 'Rounds without progress': '1,200 · from the shared settings' });
    const reviewer = { 'Turn limit': '45 · set for the whole factory (SF_REVIEW_MAX_TURNS)' };
    assert.deepEqual([limitRows(page, 'claude_review'), limitRows(page, 'human_review')], [reviewer, reviewer]);

    await site.put(file('classic', { limits: { implementer_max_turns: 300, stalled_review_rounds: 4 } }), file('shared', { limits: { implementer_max_turns: 150, stalled_review_rounds: 2 } }));
    const form = await openForm(site, '#workflow/implement');
    const own = { ...turns, 'Turn limit': '150 · set for this workspace' };
    assert.deepEqual([limitRows(form.page, 'implement'), limitRows(form.page, 'fix')], [own, { ...own, 'Rounds without progress': '2 · set for this workspace' }]);
    assert.deepEqual(reviewRoute(form.page), returns(2));
    // The draft's number, before it is saved: beside the text on a line of the step, then in Steps.
    named(form.page, 'yaml')!.click();
    await form.settle();
    await writeChecked(form, file('shared', { limits: { implementer_max_turns: 420 }, steps: { implement: { effort: 'low' } } }));
    cursorTo(form.page, 7);
    assert.deepEqual([heading(form.page), valueOf(rows(form.page)['Turn limit']!)], ['Implement', '420 · set for this workspace']);
    named(form.page, 'steps')!.click();
    assert.equal(limitRows(form.page, 'implement')['Turn limit'], '420 · set for this workspace');
    assert.equal(limitRows(form.page, 'fix')['Rounds without progress'], '4 · from the shared settings');
    assert.deepEqual(reviewRoute(form.page), returns(4));
  }, { settings: { SF_MAX_TURNS: '80', SF_REVIEW_MAX_TURNS: '45' } });
});

test('the limits that no file says: the settings\' numbers in the rows and in the route, else the factory\'s own', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const page = await shownPage(site);
    const turns = { 'Turn limit': '80 · set for the whole factory (SF_MAX_TURNS)', 'Continues after the turn limit': '1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)' };
    assert.deepEqual(['implement', 'mr_text', 'fix', 'last_review', 'codex_gate'].map((id) => limitRows(page, id)), [
      turns, turns, { ...turns, 'Rounds without progress': '6 · set for the whole factory (SF_MAX_ITERATIONS)' }, { 'Turn limit': '60 · the factory\'s own (SF_REVIEW_MAX_TURNS is not set)' },
      { 'Token budget': '5,000,000 tokens for every started 2,000 changed lines · the factory\'s own (SF_GATE_MAX_TOKENS is not set)', 'Rounds without progress': '5 · the factory\'s own (SF_GATE_MAX_ROUNDS is not set)' },
    ]);
    assert.deepEqual(reviewRoute(page), returns(6));
  }, { settings: { SF_MAX_TURNS: '80', SF_MAX_ITERATIONS: '6' } });
});

test('the limits under All workspaces: the shared file\'s, set for all workspaces, never one workspace\'s own, a draft\'s before it is saved', async () => {
  const limits = { implementer_max_turns: 300, stalled_review_rounds: 4 };
  const continues = { 'Continues after the turn limit': '1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)' };
  const turns = '300 · set for all workspaces';
  await withSite(async (site) => {
    await site.put(file('classic', { limits }), file('shared', { limits: { implementer_max_turns: 150, stalled_review_rounds: 2 } }));
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    assert.deepEqual([limitRows(page, 'implement'), limitRows(page, 'fix')], [{ 'Turn limit': turns, ...continues }, { 'Turn limit': turns, ...continues, 'Rounds without progress': '4 · set for all workspaces' }]);
    assert.deepEqual(reviewRoute(page), returns(4));
    named(page, 'yaml')!.click();
    await form.settle();
    await writeChecked(form, file('classic', { limits: { implementer_max_turns: 420 } }));
    named(page, 'steps')!.click();
    assert.deepEqual([limitRows(page, 'implement')['Turn limit'], limitRows(page, 'fix')['Rounds without progress']], ['420 · set for all workspaces', '6 · set for the whole factory (SF_MAX_ITERATIONS)']);
  }, { others: ['docs'], settings: { SF_MAX_TURNS: '80', SF_MAX_ITERATIONS: '6' } });
});

const REVIEW_ROWS = ['Which Tasks', 'When it runs in full', 'More paths that make it full', 'More sensitive paths'];
// Who reviews and how closely, as the details of the three steps that go by it say.
const reviewRows = (page: Page): string[][] => ['claude_review', 'codex_gate', 'handover'].map((key) => Object.entries(details(page, key)).filter(([name]) => REVIEW_ROWS.includes(name)).map(([name, text]) => `${name}: ${text}`));
// The Codex gate on (by an executable file), with two of the settings of the reviews.
const REVIEW_SETTINGS = { SF_GATE: 'codex', SF_CODEX: process.execPath, SF_CLAUDE_REVIEW: 'always', SF_GATE_FULL_PATHS: 'deploy/**' };

test('the reviews of a workspace: the shared file\'s values in the rows of the Claude review, the Codex gate and the hand-over, the workspace\'s own over them, else the settings\'; a draft typed in YAML shows its own beside the text and in Steps, without a control', async () => {
  await withSite(async (site) => {
    const reviews = { claude_review: 'ticket', gate_full_paths: ['migrations/**', 'src/billing/**'], sensitive_paths: ['src/keys/**'] };
    await site.put(file('classic', { reviews }));
    const page = await shownPage(site);
    const level = 'When it runs in full: by the risk of the change, and always where it reviews alone · the factory\'s own (SF_GATE_LEVEL is not set)';
    assert.deepEqual(reviewRows(page), [
      ['Which Tasks: only a Task that asks for it (review: claude) · from the shared settings'],
      [level, 'More paths that make it full: migrations/**, src/billing/** · from the shared settings', 'More sensitive paths: src/keys/** · from the shared settings'],
      ['More sensitive paths: src/keys/** · from the shared settings'],
    ]);

    await site.put(file('classic', { reviews }), file('shared', { reviews: { gate_level: 'full', gate_full_paths: [] } }));
    const form = await openForm(site, '#workflow/codex_gate');
    assert.deepEqual(reviewRows(form.page), [
      ['Which Tasks: only a Task that asks for it (review: claude) · from the shared settings'],
      ['When it runs in full: always · set for this workspace', 'More paths that make it full: none · set for this workspace', 'More sensitive paths: src/keys/** · from the shared settings'],
      ['More sensitive paths: src/keys/** · from the shared settings'],
    ]);
    // The draft's, before it is saved: beside the text on a line of the step, then in Steps.
    named(form.page, 'yaml')!.click();
    await form.settle();
    await writeChecked(form, file('classic', { steps: { codex_gate: { effort: 'low' } }, reviews: { claude_review: 'always', sensitive_paths: ['own/**', '/srv/secret/**'] } }));
    cursorTo(form.page, 5);
    assert.equal(heading(form.page), 'Codex gate');
    const typed = rows(form.page)['More sensitive paths']!;
    assert.deepEqual([valueOf(typed), typed.querySelectorAll('button, input').length], ['own/**, <may be a path: not shown> · set for this workspace', 0]);
    named(form.page, 'steps')!.click();
    assert.deepEqual(reviewRows(form.page), [
      ['Which Tasks: every Task but one that asks for Codex alone (review: codex) · set for this workspace'],
      [level, 'More paths that make it full: deploy/** · set for the whole factory (SF_GATE_FULL_PATHS)', 'More sensitive paths: own/**, <may be a path: not shown> · set for this workspace'],
      ['More sensitive paths: own/**, <may be a path: not shown> · set for this workspace'],
    ]);
  }, { settings: REVIEW_SETTINGS });
});

test('the reviews of which no file says a word: the settings\' values in the rows, else the factory\'s own', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const sensitive = 'More sensitive paths: none · the factory\'s own (SF_SENSITIVE_PATHS is not set)';
    assert.deepEqual(reviewRows(await shownPage(site)), [
      ['Which Tasks: every Task but one that asks for Codex alone (review: codex) · set for the whole factory (SF_CLAUDE_REVIEW)'],
      ['When it runs in full: by the risk of the change, and always where it reviews alone · the factory\'s own (SF_GATE_LEVEL is not set)', 'More paths that make it full: deploy/** · set for the whole factory (SF_GATE_FULL_PATHS)', sensitive],
      [sensitive],
    ]);
  }, { settings: REVIEW_SETTINGS });
});

test('in a real browser: the pictures\' ten patterns, and one long name without a break, wrap in the Codex gate\'s details, whole and inside the panel, and nothing scrolls sideways at 1280 px, in light and in dark', { skip: chromeSkip, timeout: 120_000 }, async () => {
  const { selection } = workflowView('fixture', ['fixture', 'other']);
  assert.ok(selection?.state === 'ok');
  const patterns = selection.job_reviews!.gate_full_paths.value as string[];
  assert.equal(patterns.length, 10);
  const full = [...patterns, `src/${'w'.repeat(90)}/**`];
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { reviews: { gate_level: 'full', gate_full_paths: full } }));
    const browser = await openChrome();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(new URL('#workflow/codex_gate', site.dashboard.url).href);
      const row = page.locator('#workflow .wf-inspector dt', { hasText: 'More paths that make it full' }).locator('+ dd');
      await row.waitFor();
      assert.equal(await row.textContent(), `${full.join(', ')} · set for this workspace`);
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await row.scrollIntoViewIfNeeded();
        const found = await row.evaluate((node) => {
          const panel = node.closest('.wf-inspector')!;
          const box = panel.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(node);
          const lines = [...text.getClientRects()];
          return {
            wraps: new Set(lines.map((line) => line.top)).size > 3, cut: lines.some((line) => line.left < box.left || line.right > box.right),
            sideways: panel.scrollWidth > panel.clientWidth || document.documentElement.scrollWidth > innerWidth,
          };
        });
        assert.deepEqual(found, { wraps: true, cut: false, sideways: false }, colorScheme);
      }
    } finally {
      await browser.close();
    }
  }, { settings: REVIEW_SETTINGS });
});

test('the effective workflow and its sources are the same in Preview, after Save and on the page', async () => {
  await withSite(async (site) => {
    await site.put(file('classic', { ...planning(VALUES, 'shared'), limits: { review_max_turns: 8 }, steps: { implement: { model: 'common', effort: 'high' } } }));
    const draft = file('shared', { ...planning(VALUES.filter((_value, index) => index % 2 === 0), 'own'), steps: { implement: { model: 'own' } } });
    const preview = await post(site, `${OVERLAY_API}/validate`, { content: draft });
    const save = await post(site, OVERLAY_API, { content: draft, sha256: null });
    const shown = await readOk(site);
    assert.deepEqual(preview.answer.result, { valid: true, projection: shown, places: workflowPlaces(draft) });
    assert.deepEqual(save.answer.result.projection, shown);
    assert.deepEqual(Object.values(sources(shown)), VALUES.map((_value, index) => (index % 2 === 0 ? 'overlay' : 'shared')));
    assert.deepEqual([shown.limits.review_max_turns, ...own(stepIn(shown, 'implement'))], [8, 'own', 'step', 'overlay', 'high', 'step', 'shared']);
  });
});

// ---------- All workspaces ----------

const EXTENDS_SHARED = 'schema_version: 1\nextends: shared\n';
// A workspace's file that sets Implement's effort over the shared one.
const over = (level: string): string => `${EXTENDS_SHARED}steps:\n  implement:\n    effort: ${level}\n`;
const heading = (page: Page): string => root(page).querySelector('.wf-inspector h3')!.textContent;
const pickers = (page: Page): FakeElement => root(page).querySelector('.dg-pick')!;
// The names of the page's list, the entry shown marked by a star.
const entries = (page: Page): string[] => pickers(page).querySelectorAll('option').map((node) => `${node.textContent}${node.value === pickers(page).value ? '*' : ''}`);
function enter(page: Page, name: string): void {
  pickers(page).value = name;
  pickers(page).dispatch('change');
}
// The pair at the top of the settings, the pressed button marked by a star; none without it.
const pair = (page: Page): string[] => (settingsPart(page).querySelectorAll('.seg2').find((node) => node.getAttribute('aria-label') === 'Change it for')?.querySelectorAll('button') ?? [])
  .map((node) => `${node.textContent}${node.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);
const other = (page: Page): FakeElement => named(page, 'pair:other')!;
const focusedStep = (page: Page): string | undefined => page.document.activeElement?.dataset.wfstep;
const textIn = (site: Site, name: string): Promise<string | null> => readFile(site.path(name), 'utf8').catch(() => null);
// The sentence last in a row, which says who gets the value.
const reached = (page: Page, row: string): string | undefined => (rows(page)[row]!.children as FakeElement[]).at(-1)?.textContent;

test('All workspaces: a value chosen there is a line of the bar with who gets it; Save writes the shared file with its comments and no other file, and a workspace that takes the value shows it', async () => {
  await withSite(async (site) => {
    await site.put(`${HEAD}# for the team\nsteps:\n  implement: # writes the code\n    effort: high # enough\n`);
    await writeFile(site.path('docs'), over('low'));
    const form = await openForm(site, '#workflow/_shared:implement');
    const { page } = form;
    assert.deepEqual([entries(page), heading(page), page.location.hash], [['Shared settings*', 'app', 'docs'], 'Implement', '#workflow?ws=_shared']);
    assert.deepEqual([valueOf(rows(page).Effort!), onRail(page, IMPLEMENT_EFFORT), offered(page, IMPLEMENT_EFFORT)], ['high · set for all workspaces', 'Effort high', ['low', 'medium', 'high*', 'xhigh', 'max']]);
    const says = 'Changes 1 of 2 workspaces: app. docs has its own value.';
    assert.equal(reached(page, 'Effort'), says);
    await choose(form, IMPLEMENT_EFFORT, 'max');
    assert.equal(barOf(page)!.querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/_shared.yaml');
    assert.deepEqual(barLines(page), [`Implement, Effort: high · set for all workspaces → max · set for all workspaces. ${says}`]);
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), reached(page, 'Effort'), focused(page)], ['Effort max not saved', says, `fm:${IMPLEMENT_EFFORT}=max`]);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(barSays(page), 'Saved workflows/_shared.yaml.');
    assert.deepEqual([await textIn(site, '_shared'), await textIn(site, 'app'), await textIn(site, 'docs')], [`${HEAD}# for the team\nsteps:\n  implement: # writes the code\n    effort: max # enough\n`, null, over('low')]);
    assert.equal(onRail(page, IMPLEMENT_EFFORT), 'Effort max');
    enter(page, 'app');
    await form.settle();
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), details(page, 'implement').Effort], ['Effort max', 'max · from the shared settings']);
    enter(page, 'docs');
    await form.settle();
    assert.equal(onRail(page, IMPLEMENT_EFFORT), 'Effort low only here');
  }, { others: ['docs'] });
});

test('a quick fix\'s two sizes in the shared file and in a workspace\'s: no row names them, another value saved in either file leaves their lines as they are written, and the YAML view shows the file with them', async () => {
  await withSite(async (site) => {
    const sizes = 'limits: # since spring\n  quick_fix_max_lines:   60 # ours\n  quick_fix_max_files: 4\n';
    const steps = (level: string): string => `steps:\n  implement:\n    effort: ${level}\n`;
    await site.put(`${HEAD}${sizes}${steps('high')}`, `${EXTENDS_SHARED}${sizes}${steps('low')}`);
    for (const [hash, name, head, saved] of [['#workflow/_shared:implement', '_shared', HEAD, 'max'], ['#workflow/app:implement', 'app', EXTENDS_SHARED, 'medium']] as const) {
      const form = await openForm(site, hash);
      const { page } = form;
      await choose(form, IMPLEMENT_EFFORT, saved);
      await clickNamed(form, 'save');
      assert.equal(barSays(page), `Saved workflows/${name}.yaml.`);
      assert.equal(await textIn(site, name), `${head}${sizes}${steps(saved)}`);
      select(page, 'fix');
      assert.deepEqual([heading(page), Object.keys(rows(page)).filter((row) => /quick/i.test(row))], ['Fix', []]);
      control(page, 'yaml').click();
      await form.settle();
      assert.equal(source(page).value, `${head}${sizes}${steps(saved)}`);
    }
    const selection = await readOk(site);
    assert.equal(stepIn(selection, 'implement').effort, 'medium');
    assert.doesNotMatch(JSON.stringify(selection), /quick_fix_max|SF_QUICK_FIX/);
  });
});

test('who gets a shared value: each workspace once, by its file, for one and for several, at a step\'s value and at a planning one, for somebody who cannot edit and in the panel beside the text; not at an action\'s setting that is named like a value of the form', async () => {
  const shared = file('classic', { bindings: { actions: { simplify: { executor: 'claude', handler: 'simplify', settings: { enabled: 'SF_HANDOFF' } } } } });
  const own = `${over('low').replace('low', 'null')}planning:\n  task_check:\n    executor: both\n`;
  const [broken, apart] = ['steps: [', HEAD];
  const cases: Array<[files: Record<string, string>, others: string[], says: string]> = [
    [{}, [], 'Changes 1 of 1 workspace: app.'],
    [{ app: own }, [], 'Changes no workspace. app has its own value.'],
    [{ api: broken, blog: apart, docs: own }, ['api', 'blog', 'docs', 'shop'],
      'Changes 2 of 5 workspaces: app, shop. docs has its own value. blog does not read the shared settings. The file of api cannot be read.'],
    [{ ape: 'schema_version: 1\n', api: broken, apt: broken, blog: apart, brook: apart, docs: own, dove: own }, ['ape', 'api', 'apt', 'blog', 'brook', 'docs', 'dove', 'shed', 'shop', 'web'],
      'Changes 4 of 11 workspaces: app, shed, shop, web. docs and dove have their own value. blog and brook do not read the shared settings. The files of ape, api and apt cannot be read.'],
  ];
  for (const [files, others, says] of cases) {
    await withSite(async (site) => {
      await site.put(shared, files.app);
      for (const name of others.filter((each) => files[each] !== undefined)) {
        await writeFile(site.path(name), files[name]!);
      }
      const told = (page: Page): Array<string | undefined> => {
        select(page, 'implement');
        const effort = reached(page, 'Effort');
        select(page, 'plan:task_check');
        return [effort, reached(page, 'Who checks')];
      };
      const form = await openForm(site, '#workflow/_shared');
      const { page } = form;
      assert.deepEqual(told(page), [says, says]);
      // Simplify's own switch has it, its action's setting of that name not.
      select(page, 'simplify');
      const cells = settingsPart(page).querySelectorAll('dt, dd');
      const switches = cells.flatMap((cell, index) => (cell.tagName === 'DT' && cell.textContent === 'Enabled' ? [cells[index + 1]!.querySelectorAll('p').map((node) => node.textContent).at(-1)] : []));
      assert.deepEqual(switches.map((text) => text?.startsWith('Changes ') === true), [false, true]);
      // Beside the text, which has a line of neither: the one chosen in the steps stays.
      const beside: Array<string | undefined> = [];
      for (const [key, row] of [['implement', 'Effort'], ['plan:task_check', 'Who checks']] as const) {
        select(page, key);
        named(page, 'yaml')!.click();
        await form.settle();
        assert.equal(lineAt(page), 1);
        beside.push(reached(page, row));
        named(page, 'steps')!.click();
      }
      assert.deepEqual(beside, [says, says]);

      const reader = await openPage('#workflow/_shared');
      const request = reader.requests.find(({ path }) => path.startsWith('api/workflows'))!;
      request.respond(200, { ...JSON.parse((await fetchRaw(new URL(request.path, site.dashboard.url))).body), can_edit_overlay: false });
      await reader.flush();
      assert.deepEqual([told(reader), root(reader).querySelectorAll('.fm').length], [[says, says], 0]);
      // The unsaved draft's line says the same.
      const drafting = await openForm(site, '#workflow/_shared:implement');
      await choose(drafting, IMPLEMENT_EFFORT, 'max');
      assert.deepEqual([barLines(drafting.page), reached(drafting.page, 'Effort')], [[`Implement, Effort: Claude Code default → max · set for all workspaces. ${says}`], says]);
      // A workspace's own view says nothing of it.
      enter(page, 'app');
      await form.settle();
      assert.doesNotMatch(root(page).textContent, /Changes \d|Changes no/);
    }, { others });
  }
});

test('the last review under All workspaces: its switch can be changed and says who gets it, with a list of skills in the shared file and without one, as its effort and a planning value do; a workspace that extends the template is named', async () => {
  const LAST = 'steps.last_review.enabled';
  const listed = file('classic', { steps: { last_review: { skills: ['code-review'] }, implement: { effort: 'low' } } });
  const says = 'Changes 2 of 3 workspaces: app, docs. blog does not read the shared settings.';
  await withSite(async (site) => {
    for (const text of [listed, HEAD]) {
      await site.put(text);
      await writeFile(site.path('blog'), HEAD);
      const form = await openForm(site, '#workflow/_shared:last_review');
      const { page } = form;
      assert.deepEqual([rows(page).Skills !== undefined, offered(page, LAST), reached(page, 'Enabled'), reached(page, 'Effort')], [text === listed, starred(SWITCH, 'On'), says, says], text);
      select(page, 'plan:task_check');
      assert.deepEqual([reached(page, 'Who checks'), offered(page, WHO)], [says, PEOPLE], text);
      await choose(form, LAST, false);
      assert.deepEqual([offered(page, LAST), reached(page, 'Enabled'), barLines(page)],
        [starred(SWITCH, 'Off'), says, [`Last review, Enabled: on · the factory's own → off · set for all workspaces. ${says}`]], text);
    }
    await site.put(listed);
    const { page } = await openForm(site, '#workflow/_shared:implement');
    assert.deepEqual([valueOf(rows(page).Effort!), offered(page, IMPLEMENT_EFFORT), reached(page, 'Effort')], ['low · set for all workspaces', ['low*', 'medium', 'high', 'xhigh', 'max'], says]);
  }, { others: ['blog', 'docs'] });
});

test('a switch that only the unsaved draft gives a shared step: a workspace whose own file says it already has its own value there', async () => {
  await withSite(async (site) => {
    const text = file('classic', { insert_after: [adds('polish', 'clean')] });
    await site.put(text, `${EXTENDS_SHARED}steps:\n  polish:\n    enabled: true\n`);
    const form = await openForm(site, '#workflow/_shared:polish');
    const { page } = form;
    assert.equal(reached(page, 'Effort'), 'Changes 2 of 2 workspaces: app, docs.');
    named(page, 'yaml')!.click();
    await form.settle();
    await writeChecked(form, file('classic', { insert_after: [adds('polish', 'clean', { optional: true })] }));
    assert.deepEqual([heading(page), reached(page, 'Enabled')], ['Polish', 'Changes 1 of 2 workspaces: docs. app has its own value.']);
  }, { others: ['docs'] });
});

test('a whole step that only the unsaved shared draft adds: a workspace whose own file already sets its effort has its own value, beside the text, in the steps and after Save', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, `${EXTENDS_SHARED}steps:\n  polish:\n    effort: low\n`);
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    named(page, 'yaml')!.click();
    await form.settle();
    await writeChecked(form, file('classic', { insert_after: [adds('polish', 'clean', { effort: 'medium' })] }));
    const told = (): Array<string | undefined> => ['Effort', 'Model'].map((row) => reached(page, row));
    const says = ['Changes 1 of 2 workspaces: docs. app has its own value.', 'Changes 2 of 2 workspaces: app, docs.'];
    assert.deepEqual([heading(page), told()], ['Polish', says]);
    named(page, 'steps')!.click();
    assert.deepEqual([barShown(page), heading(page), told()], [true, 'Polish', says]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), told()], ['Saved workflows/_shared.yaml.', says]);
    // And as the page reads it anew.
    const anew = (await openForm(site, '#workflow/_shared:polish')).page;
    assert.deepEqual(['Effort', 'Model'].map((row) => reached(anew, row)), says);
  }, { others: ['docs'] });
});

test('a workspace\'s Save that ends under All workspaces: who gets the values is said anew, in the steps and beside the text, at the unsaved draft too, which stays with the focus and a typed name; a choice under way is finished first', async () => {
  const both = 'Changes 2 of 2 workspaces: app, docs.';
  const one = 'Changes 1 of 2 workspaces: docs. app has its own value.';
  for (const way of ['steps', 'yaml', 'choice'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), EXTENDS_SHARED);
      const form = await openForm(site, '#workflow/implement');
      const { page } = form;
      await choose(form, IMPLEMENT_EFFORT, 'low');
      named(page, 'save')!.click();
      const save = await form.next();
      other(page).click();
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'max');
      const line = (says: string, level = 'max'): string => `Implement, Effort: high · set for all workspaces → ${level} · set for all workspaces. ${says}`;
      assert.deepEqual([barLines(page), reached(page, 'Effort')], [[line(both)], both], way);
      if (way === 'steps') {
        type(page, IMPLEMENT_MODEL, 'half a na');
        partOfRow(page, IMPLEMENT_MODEL, 'name')!.focus();
        await form.pass(save);
        // Until the answers are there the steps stay as they are drawn.
        assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), barLines(page)], ['Effort max not saved', [line(both)]]);
        await form.settle();
        assert.deepEqual([barLines(page), reached(page, 'Effort'), onRail(page, IMPLEMENT_EFFORT), entries(page)], [[line(one)], one, 'Effort max not saved', ['Shared settings*', 'app', 'docs']]);
        assert.deepEqual([focused(page), partOfRow(page, IMPLEMENT_MODEL, 'name')!.value], [`fm:${IMPLEMENT_MODEL}:name`, 'half a na']);
      } else if (way === 'yaml') {
        named(page, 'yaml')!.click();
        await form.settle();
        assert.deepEqual([heading(page), reached(page, 'Effort')], ['Implement', both]);
        await form.pass(save);
        // Typed before the answers: it is what is checked and kept.
        write(page, effort('xhigh'));
        await form.settle();
        assert.deepEqual([source(page).value, status(page)], [effort('xhigh'), 'Checking the draft…']);
        page.tick(300);
        await form.settle();
        assert.deepEqual([heading(page), reached(page, 'Effort'), barLines(page)], ['Implement', one, [line(one, 'xhigh')]]);
        named(page, 'steps')!.click();
        assert.deepEqual(barLines(page), [line(one, 'xhigh')]);
      } else {
        pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
        const choice = await form.next();
        const asked = page.requests.length;
        await form.pass(save);
        assert.deepEqual([page.requests.length, noteOf(page, IMPLEMENT_EFFORT)], [asked, 'Checking your choice…']);
        await form.pass(choice);
        await form.settle();
        assert.deepEqual([barLines(page), focused(page)], [[line(one, 'medium')], `fm:${IMPLEMENT_EFFORT}=medium`]);
      }
      assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared')], [over('low'), effort('high')], way);
    }, { others: ['docs'] });
  }
});

test('the shared draft is not saved while a workspace\'s Save is under way or before its answers are read: in the steps and in YAML Save is off and says why during that Save, and then waits until who gets the values is said anew, also where a read fails; after a Save that is refused it is on at once', async () => {
  const both = 'Changes 2 of 2 workspaces: app, docs.';
  const one = 'Changes 1 of 2 workspaces: docs. app has its own value.';
  const line = (says: string): string => `Implement, Effort: high · set for all workspaces → max · set for all workspaces. ${says}`;
  for (const view of ['steps', 'yaml'] as const) {
    for (const way of ['read', 'page cut', 'check cut', 'refused'] as const) {
      const name = `${way}, ${view}`;
      await withSite(async (site) => {
        await site.put(effort('high'), EXTENDS_SHARED);
        const form = await openForm(site, '#workflow/implement');
        const { page } = form;
        await choose(form, IMPLEMENT_EFFORT, 'low');
        named(page, 'save')!.click();
        const save = await form.next();
        other(page).click();
        await form.settle();
        await choose(form, IMPLEMENT_EFFORT, 'max');
        if (view === 'yaml') {
          named(page, 'yaml')!.click();
          await form.settle();
        }
        const shown = (): string[] => [barSays(page), reached(page, 'Effort')!, ...barLines(page)];
        const drawn = (text: string, who: string): string[] => [text, who, line(who)];
        // How many Saves of the shared file went out.
        const sent = (): number => page.requests.filter(({ method, path }) => method === 'POST' && path === 'api/workspaces/_shared/workflow-overlay').length;
        const press = async (): Promise<void> => {
          named(page, 'save')!.click();
          await page.flush();
        };
        await press();
        assert.deepEqual([shown(), named(page, 'save')!.disabled, sent()], [drawn('Waiting for the Save of workflows/app.yaml.', both), true, 0], name);
        const passes = drawn('The draft passes its checks; it is not saved yet.', both);
        if (way === 'refused') {
          await writeFile(site.path('app'), `${EXTENDS_SHARED}# by hand\n`);
          const asked = page.requests.length;
          await form.pass(save);
          assert.deepEqual([shown(), page.requests.length], [passes, asked], name);
          await press();
          assert.equal(sent(), 1);
          return;
        }
        await form.pass(save);
        assert.deepEqual([shown(), named(page, 'save')!.disabled], [passes, false], name);
        await press();
        const waits = drawn('Checking, then saving…', both);
        assert.deepEqual([shown(), sent()], [waits, 0], name);
        const [read, check] = [await form.next(), await form.next()];
        assert.deepEqual([read.path, check.path], ['api/workflows?workspace=_shared', 'api/workspaces/_shared/workflow-overlay/validate']);
        if (way === 'check cut') {
          check.fail('cut');
        } else {
          await form.pass(check);
          assert.deepEqual([shown(), sent()], [waits, 0], name);
        }
        if (way === 'page cut') {
          read.fail('cut');
        } else if (way === 'read') {
          await form.pass(read);
        }
        if (way !== 'read') {
          // The page is read once more, then the draft checked: nothing is saved before that.
          const again = await form.next();
          assert.equal(sent(), 0, name);
          await form.pass(again);
          assert.equal(sent(), 0, name);
          await form.pass(await form.next());
        }
        assert.deepEqual([shown(), sent(), await textIn(site, '_shared')], [drawn('Saving…', one), 1, effort('high')], name);
        await form.settle();
        assert.deepEqual([await textIn(site, '_shared'), await textIn(site, 'app')], [effort('max'), over('low')], name);
      }, { others: ['docs'] });
    }
  }
});

test('the shared Save that ends under a workspace: the value it takes is shown at once, with its unsaved draft or without one, also when the Save ends while that workspace is read; where the read for it fails the page reads again', async () => {
  const REVIEW = 'steps.claude_review.effort';
  for (const way of ['clean', 'draft', 'reading', 'failing'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), EXTENDS_SHARED);
      const form = await openForm(site, '#workflow/implement');
      const { page } = form;
      if (way === 'draft') {
        await choose(form, REVIEW, 'low');
        select(page, 'implement');
      }
      other(page).click();
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'max');
      named(page, 'save')!.click();
      const save = await form.next();
      other(page).click();
      if (way === 'reading') {
        // The read has the file from before the Save, and is answered after it.
        const read = await form.next();
        const old = (await fetchRaw(new URL(read.path, site.dashboard.url))).body;
        await form.pass(save);
        read.respond(200, old);
        await page.flush();
        assert.deepEqual([valueOf(rows(page).Effort!), focusedStep(page)], ['high · from the shared settings', 'implement']);
        await form.settle();
        assert.equal(focusedStep(page), 'implement');
      } else {
        await form.settle();
        assert.equal(valueOf(rows(page).Effort!), 'high · from the shared settings', way);
        await form.pass(save);
        if (way === 'failing') {
          (await form.next()).fail('cut');
        }
        await form.settle();
      }
      assert.deepEqual([valueOf(rows(page).Effort!), onRail(page, IMPLEMENT_EFFORT), entries(page)], ['max · from the shared settings', 'Effort max', ['Shared settings', 'app*']], way);
      assert.deepEqual(way === 'draft' ? barLines(page) : barShown(page), way === 'draft' ? ['Claude review, Effort: high · the factory\'s own → low · set for this workspace'] : false);
      assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared')], [EXTENDS_SHARED, effort('max')]);
    });
  }
});

test('YAML opened for a workspace while no file exists, then the first shared file saved: back there the draft without a change starts anew and extends it, also when that Save ends only then; the workspace\'s file takes the shared values. A draft with a change stays', async () => {
  for (const way of ['saved', 'late', 'edited'] as const) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      named(page, 'yaml')!.click();
      await form.settle();
      assert.equal(source(page).value, HEAD);
      if (way === 'edited') {
        await writeChecked(form, `${HEAD}# mine\n`);
      }
      enter(page, '_shared');
      await form.settle();
      await writeChecked(form, effort('medium'));
      named(page, 'save')!.click();
      const save = await form.next();
      if (way !== 'late') {
        await form.pass(save);
      }
      enter(page, 'app');
      await form.settle();
      if (way === 'edited') {
        assert.deepEqual([source(page).value, barOf(page)!.querySelector('.fm-title')!.textContent], [`${HEAD}# mine\n`, 'Unsaved changes in workflows/app.yaml, a new file']);
        return;
      }
      if (way === 'late') {
        assert.equal(source(page).value, HEAD);
        await form.pass(save);
        await form.settle();
      }
      assert.deepEqual([source(page).value, barShown(page), holds(page)], [EXTENDS_SHARED, false, 'app has no file of its own yet. Save writes this one.'], way);
      named(page, 'steps')!.click();
      assert.equal(details(page, 'implement').Effort, 'medium · from the shared settings', way);
      named(page, 'yaml')!.click();
      await form.settle();
      const text = `${EXTENDS_SHARED}steps:\n  simplify:\n    enabled: false\n`;
      await writeChecked(form, text);
      named(page, 'save')!.click();
      await form.settle();
      assert.deepEqual([status(page), await textIn(site, 'app'), await textIn(site, '_shared')], ['Saved workflows/app.yaml.', text, effort('medium')]);
      const step = stepIn(await readOk(site), 'implement');
      assert.deepEqual([step.effort, step.effort_in], ['medium', 'shared']);
    });
  }
});

test('a workspace\'s text to start from takes no edit while the first shared Save is under way or that text is read anew: what is typed or chosen after that is saved over the shared file; a draft with a change, and any text once that Save was refused, can be edited', async () => {
  const ON = 'steps:\n  simplify:\n    enabled: true\n';
  for (const way of ['typed', 'read cut', 'refused', 'edited', 'form'] as const) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      // Typed, with the check's wait over; whether the field takes what a person types.
      const typed = async (text: string): Promise<boolean> => {
        const takes = Reflect.get(source(page), 'readOnly') !== true;
        write(page, text);
        page.tick(300);
        await page.flush();
        return takes;
      };
      if (way === 'edited') {
        named(page, 'yaml')!.click();
        await form.settle();
        assert.equal(await typed(`${HEAD}# mine\n`), true);
        await form.settle();
        named(page, 'steps')!.click();
      }
      enter(page, '_shared');
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'medium');
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      const waiting = 'Waiting for the Save of workflows/_shared.yaml.';
      if (way === 'form') {
        select(page, 'simplify');
        const asked = page.requests.length;
        pickOf(page, SIMPLIFY, 'true')!.click();
        await page.flush();
        assert.deepEqual([noteOf(page, SIMPLIFY), pickOf(page, SIMPLIFY, 'true')!.disabled, page.requests.length], [waiting, true, asked]);
        await form.pass(save);
        await form.settle();
        assert.equal(noteOf(page, SIMPLIFY), '');
        await choose(form, SIMPLIFY, true);
      } else {
        named(page, 'yaml')!.click();
        await form.settle();
        if (way === 'edited') {
          assert.equal(await typed(`${HEAD}# mine, too\n`), true);
          await form.settle();
          assert.deepEqual([source(page).value, status(page), control(page, 'save').disabled], [`${HEAD}# mine, too\n`, waiting, true]);
          await form.pass(save);
          await form.settle();
          assert.deepEqual([source(page).value, control(page, 'save').disabled], [`${HEAD}# mine, too\n`, false]);
          // With the change taken back it is a text to start from again: today's, not the one it was.
          assert.equal(await typed(HEAD), true);
          assert.equal(barShown(page), false);
          await form.settle();
          assert.deepEqual([source(page).value, barShown(page)], [EXTENDS_SHARED, false]);
          return;
        }
        const held = (): string => root(page).querySelector('.wy-held')!.textContent;
        assert.deepEqual([await typed(HEAD + ON), source(page).value, held(), barShown(page)], [false, HEAD, waiting, false]);
        if (way === 'refused') {
          await writeFile(site.path('_shared'), effort('low'));
          await form.pass(save);
          assert.deepEqual([held(), await typed(HEAD + ON), source(page).value], ['', true, HEAD + ON]);
          return;
        }
        await form.pass(save);
        // The page and the text to start from are asked for; both answers are still to come.
        const asked = [await form.next(), await form.next()];
        assert.deepEqual(asked.map(({ path }) => path), ['api/workflows?workspace=app', OVERLAY_API]);
        assert.deepEqual([await typed(HEAD + ON), source(page).value, held()], [false, HEAD, 'Reading the settings files again after another Save.']);
        page.key('s', { ctrlKey: true });
        if (way === 'read cut') {
          asked[1]!.fail('cut');
          await form.pass(asked[0]!);
        } else {
          await form.pass(asked[1]!);
          assert.deepEqual([await typed(HEAD + ON), source(page).value], [false, HEAD]);
          await form.pass(asked[0]!);
        }
        await form.settle();
        assert.deepEqual([source(page).value, await textIn(site, 'app')], [EXTENDS_SHARED, null], way);
        assert.equal(await typed(EXTENDS_SHARED + ON), true);
        await form.settle();
      }
      named(page, 'save')!.click();
      await form.settle();
      assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared')], [EXTENDS_SHARED + ON, effort('medium')], way);
      const step = stepIn(await readOk(site), 'implement');
      assert.deepEqual([step.effort, step.effort_in], ['medium', 'shared'], way);
    });
  }
});

test('a workspace\'s changes from before the first shared file, undone, typed back or given back in YAML: the text to start from takes no edit and no choice until today\'s is read, where that read fails neither until "Retry" read it, and the first change saved then extends the shared file; what was undone can be brought back meanwhile', async () => {
  const OFF = 'steps:\n  simplify:\n    enabled: false\n';
  const READING = 'Reading the settings files again after another Save.';
  for (const way of ['undone', 'typed back', 'given back'] as const) {
    for (const failing of [false, true]) {
      const name = `${way}, ${failing}`;
      await withSite(async (site) => {
        await site.put(undefined);
        const form = await openForm(site);
        const { page } = form;
        await openYaml(form);
        await writeChecked(form, effort('low'));
        enter(page, '_shared');
        await form.settle();
        await writeChecked(form, effort('medium'));
        named(page, 'save')!.click();
        const save = await form.next();
        enter(page, 'app');
        await form.settle();
        await form.pass(save);
        await form.settle();
        assert.deepEqual([source(page).value, control(page, 'save').disabled], [effort('low'), false], name);

        const held = (): string => root(page).querySelector('.wy-held')!.textContent;
        // Whether "Retry" shows under the file's name.
        const again = (): boolean => root(page).querySelector('.wy-again')?.hidden === false;
        // Neither the field nor the panel changes the text of before; the panel has controls where the step stays.
        const untouched = async (says: string): Promise<void> => {
          const asked = page.requests.length;
          assert.deepEqual([Reflect.get(source(page), 'readOnly'), held(), again()], [true, says, says !== READING], name);
          write(page, HEAD + OFF);
          page.tick(300);
          if (way === 'given back') {
            assert.deepEqual([pickOf(page, IMPLEMENT_EFFORT, 'max')!.disabled, noteOf(page, IMPLEMENT_EFFORT)], [true, says], name);
            pickOf(page, IMPLEMENT_EFFORT, 'max')!.click();
          }
          await page.flush();
          assert.deepEqual([source(page).value, barButtons(page), page.requests.length], [HEAD, way === 'undone' ? ['Bring them back'] : [], asked], name);
        };
        if (way === 'undone') {
          named(page, 'undo')!.click();
        } else if (way === 'typed back') {
          write(page, HEAD);
        } else {
          cursorTo(page, 4);
          partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
          await form.pass(await form.next());
          await form.pass(await form.next());
        }
        let read = await form.next();
        assert.equal(`${read.method} ${read.path}`, `GET ${OVERLAY_API}`, name);
        await untouched(READING);
        if (failing) {
          const asked = page.requests.length;
          read.fail('cut');
          await form.settle();
          // The check this read stopped begins again; a text given back came with its own.
          assert.deepEqual(since(page, asked), way === 'given back' ? [] : [CHECK], name);
          await untouched('The workflow file could not be read (cut).');
          if (way === 'undone') {
            named(page, 'bring')!.click();
            await form.settle();
            assert.deepEqual([source(page).value, Reflect.get(source(page), 'readOnly'), held(), again()], [effort('low'), false, '', false]);
            named(page, 'undo')!.click();
            (await form.next()).fail('cut');
            await form.settle();
          }
          named(page, 'retry')!.click();
          assert.equal(focused(page), 'title', name);
          read = await form.next();
          await untouched(READING);
        }
        await form.pass(read);
        await form.settle();
        assert.deepEqual([source(page).value, held(), again(), focused(page) === 'text'], [EXTENDS_SHARED, '', false, failing], name);
        await writeChecked(form, EXTENDS_SHARED + OFF);
        named(page, 'save')!.click();
        await form.settle();
        assert.deepEqual([status(page), await textIn(site, 'app')], ['Saved workflows/app.yaml.', EXTENDS_SHARED + OFF], name);
        const step = stepIn(await readOk(site), 'implement');
        assert.deepEqual([step.effort, step.effort_in], ['medium', 'shared'], name);
      });
    }
  }
});

test('the first shared Save ends while a workspace\'s text to start from is read again: an answer from before that Save, with its check or without, does not stand in the place of the one read after it, nor in the steps of what is in force', async () => {
  for (const [checked, view] of [[true, 'yaml'], [false, 'yaml'], [true, 'steps']] as const) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      await writeChecked(form, effort('low'));
      enter(page, '_shared');
      await form.settle();
      await writeChecked(form, effort('medium'));
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      // The last change given back: the page and then its file are read again.
      cursorTo(page, 4);
      partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
      await form.pass(await form.next());
      await form.pass(await form.next());
      const before = await form.next();
      assert.equal(`${before.method} ${before.path}`, `GET ${OVERLAY_API}`);
      const old = JSON.parse((await fetchRaw(new URL(before.path, site.dashboard.url))).body);
      if (view === 'steps') {
        named(page, 'steps')!.click();
        await form.pass(save);
        await form.settle();
        before.respond(200, old);
        await form.settle();
        assert.equal(details(page, 'implement').Effort, 'medium · from the shared settings');
        return;
      }
      await form.pass(save);
      const after = [await form.next(), await form.next()];
      before.respond(200, checked ? old : { ...old, check: null });
      await page.flush();
      for (const request of after) {
        await form.pass(request);
      }
      await form.settle();
      assert.deepEqual([source(page).value, Reflect.get(source(page), 'readOnly'), barShown(page)], [EXTENDS_SHARED, false, false], String(checked));
    });
  }
});

test('a value chosen in a workspace\'s unsaved draft that was the shared one until a Save under way changed it:the workspace\'s file states it, and does not take the new shared one', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), over('low'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    await choose(form, 'steps.claude_review.effort', 'low');
    enter(page, '_shared');
    await form.settle();
    await choose(form, IMPLEMENT_EFFORT, 'max');
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, 'app');
    await form.settle();
    select(page, 'implement');
    // The file is written; its answer is still to come.
    const reply = await act(site.dashboard.url, save.path, undefined, { body: save.body! });
    await choose(form, IMPLEMENT_EFFORT, 'high');
    save.respond(reply.status, reply.body);
    await form.settle();
    assert.deepEqual([valueOf(rows(page).Effort!), barLines(page)[0]], ['high · set for this workspace', 'Implement, Effort: low · set for this workspace → high · set for this workspace']);
    named(page, 'save')!.click();
    await form.settle();
    const step = stepIn(await readOk(site), 'implement');
    assert.deepEqual([step.effort, step.effort_in, await textIn(site, '_shared')], ['high', 'overlay', effort('max')]);
  });
});

test('YAML open while another entry\'s Save ends: the focus in the text and the details beside it stay, at a starter read anew and where the read for it fails once', async () => {
  for (const failing of [false, true]) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      enter(page, '_shared');
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'medium');
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      select(page, 'implement');
      named(page, 'yaml')!.click();
      await form.settle();
      source(page).focus();
      assert.deepEqual([source(page).value, heading(page), valueOf(rows(page).Effort!)], [HEAD, 'Implement', 'Claude Code default']);
      await form.pass(save);
      if (failing) {
        const request = await form.next();
        assert.equal(request.path, 'api/workflows?workspace=app');
        request.fail('cut');
      }
      await form.settle();
      assert.deepEqual([focused(page), source(page).value, heading(page), valueOf(rows(page).Effort!)], ['text', EXTENDS_SHARED, 'Implement', 'medium · from the shared settings'], String(failing));
    });
  }
});

test('the first shared Save ends while text is selected in the text a workspace starts from: both ends of the selection and its direction stay at their letters or in what replaced them, also where the page\'s read after that Save fails once', async () => {
  const [from, to] = [HEAD.indexOf('classic'), HEAD.indexOf('classic') + 'classic'.length];
  const cases: Array<{ before: [number, number, string]; after: [number, number, string] }> = [
    { before: [2, 10, 'forward'], after: [2, 10, 'forward'] },
    { before: [2, 10, 'backward'], after: [2, 10, 'backward'] },
    { before: [from, to, 'backward'], after: [from, from + 'shared'.length, 'backward'] },
    { before: [2, to - 1, 'forward'], after: [2, from + 'shared'.length, 'forward'] },
    { before: [5, HEAD.length, 'forward'], after: [5, EXTENDS_SHARED.length, 'forward'] },
  ];
  for (const { before, after } of cases) {
    for (const failing of [false, true]) {
      await withSite(async (site) => {
        await site.put(undefined);
        const form = await openForm(site, '#workflow?ws=_shared');
        const { page } = form;
        await choose(form, IMPLEMENT_EFFORT, 'medium');
        named(page, 'save')!.click();
        const save = await form.next();
        enter(page, 'app');
        await form.settle();
        await openYaml(form);
        const field = source(page);
        field.focus();
        field.setSelectionRange(...before);
        field.dispatch('select');
        await form.pass(save);
        if (failing) {
          (await form.next()).fail('cut');
        }
        await form.settle();
        const now = source(page);
        assert.deepEqual([now === field, now.value, focused(page), [now.selectionStart, now.selectionEnd, now.selectionDirection]], [true, EXTENDS_SHARED, 'text', after], `${before.join(' ')}, ${failing}`);
      });
    }
  }
});

test('typed in the text while the read after another entry\'s Save fails: the text stays, and the details beside it are the draft\'s with its check', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), EXTENDS_SHARED);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    await choose(form, IMPLEMENT_EFFORT, 'low');
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, '_shared');
    await form.settle();
    named(page, 'yaml')!.click();
    await form.settle();
    await form.pass(save);
    const read = await form.next();
    write(page, effort('max'));
    read.fail('cut');
    await form.settle();
    assert.deepEqual([source(page).value, heading(page), reached(page, 'Effort')], [effort('max'), 'Implement', 'Changes no workspace. app has its own value.']);
  });
});

test('the first shared Save ends while the read of the workspace failed in YAML: the page says so until Retry, which reads the text to start from as it is by then', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    named(page, 'yaml')!.click();
    await form.settle();
    enter(page, '_shared');
    await form.settle();
    await writeChecked(form, effort('medium'));
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, 'app');
    const read = await form.next();
    assert.equal(read.path, 'api/workflows?workspace=app');
    read.fail('cut');
    await form.settle();
    const body = (): string => root(page).querySelector('.wf-body')!.textContent;
    assert.equal(body(), 'The workflow could not be read (cut).Retry');
    await form.pass(save);
    await form.settle();
    assert.equal(body(), 'The workflow could not be read (cut).Retry');
    named(page, 'retry')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, barShown(page)], [EXTENDS_SHARED, false]);
    named(page, 'steps')!.click();
    assert.equal(details(page, 'implement').Effort, 'medium · from the shared settings');
  });
});

test('from one workspace to all and back by the pair, at a step and at the plan check: the same details there, the focus on the title while the page is read and then on the step\'s name; an entry that lacks the step selects nothing; none at the workspace\'s own step, after the page was loaded anew and for somebody who cannot edit; beside the text as in the steps', async () => {
  await withSite(async (site) => {
    const polish = (base: string, id: string): string => file(base, { insert_after: [adds(id, 'clean')] });
    await site.put(polish('classic', 'common'), polish('classic', 'tidy'));
    const form = await openForm(site);
    const { page } = form;
    for (const [key, title] of [['implement', 'Implement'], ['plan:task_check', 'Plan check']] as const) {
      for (const [before, after, asked] of [[['Only app*', 'All workspaces'], ['Only app', 'All workspaces*'], '_shared'], [['Only app', 'All workspaces*'], ['Only app*', 'All workspaces'], 'app']] as const) {
        select(page, key);
        assert.deepEqual(pair(page), before);
        other(page).focus();
        other(page).click();
        const read = await form.next();
        assert.deepEqual([read.path, focused(page), root(page).querySelector('.wf-body')!.textContent], [`api/workflows?workspace=${asked}`, 'title', 'Loading the workflow…']);
        await form.pass(read);
        assert.deepEqual([heading(page), pair(page), focusedStep(page), pickers(page).value], [title, after, key, asked]);
      }
    }
    // The pressed one leads nowhere.
    const asked = page.requests.length;
    named(page, 'pair:here')!.click();
    assert.equal(page.requests.length, asked);
    select(page, 'tidy');
    assert.deepEqual([pair(page), settingsPart(page).querySelectorAll('p').some((node) => node.textContent === 'Only app has this step.')], [[], true]);
    // A step without a control has neither.
    select(page, 'commit');
    assert.deepEqual([pair(page), settingsPart(page).textContent.includes('Only app')], [[], false]);
    enter(page, '_shared');
    await form.settle();
    select(page, 'common');
    assert.deepEqual(pair(page), ['Only app', 'All workspaces*']);
    other(page).click();
    await form.settle();
    assert.deepEqual([heading(page), focused(page)], ['Choose a step', 'title']);
    // Where the person moved the focus meanwhile it stays.
    select(page, 'implement');
    other(page).click();
    const read = await form.next();
    named(page, 'workspace')!.focus();
    await form.pass(read);
    assert.deepEqual([heading(page), focused(page)], ['Implement', 'workspace']);
    named(page, 'yaml')!.click();
    await form.settle();
    assert.deepEqual([heading(page), pair(page)], ['Implement', ['Only app', 'All workspaces*']]);

    const anew = (await openForm(site, '#workflow/_shared:implement')).page;
    assert.deepEqual([heading(anew), offered(anew, IMPLEMENT_EFFORT).length, pair(anew)], ['Implement', 5, []]);
    for (const hash of ['#workflow/implement', '#workflow/tidy']) {
      const reader = await openPage(hash);
      const request = reader.requests.find(({ path }) => path.startsWith('api/workflows'))!;
      request.respond(200, { ...JSON.parse((await fetchRaw(new URL(request.path, site.dashboard.url))).body), can_edit_overlay: false });
      await reader.flush();
      assert.deepEqual([settingsPart(reader).textContent.includes('Change it for'), settingsPart(reader).textContent.includes('Only app')], [false, false], hash);
    }
  });
});

test('in a real browser: the longest workspace name, without a hyphen, wraps on the pair with its "· not saved" and in the sentence that stands in the pair\'s place, whole and inside the panel, at 375 px and at 1280 px, in light and in dark', { skip: chromeSkip, timeout: 120_000 }, async () => {
  const long = 'w'.repeat(64);
  await withSite(async (site) => {
    await site.put(HEAD);
    await writeFile(site.path(long), file('shared', { insert_after: [adds('tidy', 'clean')] }));
    const browser = await openChrome();
    try {
      const page = await browser.newPage();
      // At each width and in each theme: every line of the texts inside the box that would cut it off (the
      // pair's, else the panel), and neither the panel nor the page scrolls sideways.
      const whole = async (selector: string, said: string[]): Promise<void> => {
        for (const width of [375, 1280]) {
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 900 });
            await page.emulateMedia({ colorScheme });
            const found = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => {
              const panel = node.closest('.wf-inspector')!;
              const box = (node.closest('.seg2') ?? panel).getBoundingClientRect();
              const text = document.createRange();
              text.selectNodeContents(node);
              const lines = [...text.getClientRects()];
              return {
                text: node.textContent,
                cut: lines.length === 0 || lines.some((line) => line.left < box.left || line.right > box.right || line.top < box.top || line.bottom > box.bottom),
                sideways: panel.scrollWidth > panel.clientWidth || document.documentElement.scrollWidth > innerWidth,
              };
            }));
            assert.deepEqual(found, said.map((text) => ({ text, cut: false, sideways: false })), `${width} px, ${colorScheme}`);
          }
        }
      };
      const PAIR = '#workflow .wf-inspector [data-wf^="pair:"]';
      await page.goto(new URL('#workflow/implement', site.dashboard.url).href);
      await page.locator('#workflow [data-wf="workspace"]').selectOption(long);
      await page.locator('#workflow [data-wfstep="implement"]').click();
      await page.locator(PAIR).first().waitFor();
      await whole(PAIR, [`Only ${long}`, 'All workspaces']);
      await page.locator(`#workflow [data-wf="fm:${IMPLEMENT_EFFORT}=max"]`).click();
      await page.locator('#workflow .fm-bar').waitFor();
      await page.locator('#workflow [data-wf="pair:other"]').click();
      await page.locator('#workflow [data-wf="pair:here"]', { hasText: 'All workspaces' }).waitFor();
      await whole(PAIR, [`Only ${long} · not saved`, 'All workspaces']);
      await page.locator('#workflow [data-wf="pair:other"]').click();
      await page.locator('#workflow [data-wfstep="tidy"]').click();
      const alone = '#workflow .wf-inspector p:text("has this step.")';
      await page.locator(alone).waitFor();
      await whole(alone, [`Only ${long} has this step.`]);
    } finally {
      await browser.close();
    }
  }, { others: [long] });
});

test('a step that only the unsaved draft of the other entry has: the pair waits for that draft\'s check, then opens its details with the focus on its name', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, HEAD);
    const form = await openForm(site);
    const { page } = form;
    const draft = async (): Promise<void> => {
      named(page, 'yaml')!.click();
      await form.settle();
      await writeChecked(form, `${HEAD}insert_after:\n  - after: clean\n    step:\n      id: polish\n      executor: claude\n      action: simplify\n`);
      named(page, 'steps')!.click();
    };
    await draft();
    enter(page, '_shared');
    await form.settle();
    await draft();
    select(page, 'polish');
    assert.deepEqual(pair(page), ['Only app · not saved', 'All workspaces*']);
    other(page).click();
    await form.pass(await form.next());
    assert.deepEqual([heading(page), focused(page)], ['Choose a step', 'title']);
    await form.settle();
    assert.deepEqual([heading(page), focusedStep(page)], ['Polish', 'polish']);
  });
});

test('unsaved changes in both files at once: the entry not shown says so in the list and on the pair, each comes back with its own bar, each Save writes its own file, a Save that ends under the other entry takes the words away, and a choice under way is dropped', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), EXTENDS_SHARED);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    await choose(form, IMPLEMENT_EFFORT, 'low');
    assert.deepEqual([entries(page), pair(page)], [['Shared settings', 'app*'], ['Only app*', 'All workspaces']]);
    other(page).click();
    await form.settle();
    assert.deepEqual([entries(page), pair(page), barShown(page), onRail(page, IMPLEMENT_EFFORT)], [['Shared settings*', 'app · not saved'], ['Only app · not saved', 'All workspaces*'], false, 'Effort high']);
    await choose(form, IMPLEMENT_EFFORT, 'max');
    const all = 'Implement, Effort: high · set for all workspaces → max · set for all workspaces. Changes 1 of 1 workspace: app.';
    assert.deepEqual(barLines(page), [all]);
    other(page).click();
    await form.settle();
    assert.deepEqual([entries(page), pair(page), barLines(page)], [['Shared settings · not saved', 'app*'], ['Only app*', 'All workspaces · not saved'], ['Implement, Effort: high · from the shared settings → low · set for this workspace']]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared'), entries(page)], [over('low'), effort('high'), ['Shared settings · not saved', 'app*']]);

    // The other one's Save under way while this one is shown, in the steps and in YAML.
    let level = 'max';
    for (const view of ['steps', 'yaml'] as const) {
      enter(page, '_shared');
      await form.settle();
      select(page, 'implement');
      if (view === 'yaml') {
        level = 'medium';
        await choose(form, IMPLEMENT_EFFORT, level);
        named(page, 'yaml')!.click();
        await form.settle();
      }
      named(page, 'save')!.click();
      const save = await form.next();
      assert.equal(save.path, 'api/workspaces/_shared/workflow-overlay');
      enter(page, 'app');
      await form.settle();
      if (view === 'steps') {
        select(page, 'implement');
      }
      assert.deepEqual([entries(page), pair(page)[1]], [['Shared settings · not saved', 'app*'], 'All workspaces · not saved']);
      await form.pass(save);
      assert.deepEqual([entries(page), await textIn(site, '_shared'), await textIn(site, 'app')], [['Shared settings', 'app*'], effort(level), over('low')]);
      assert.deepEqual([pair(page), barShown(page)], [['Only app*', 'All workspaces'], false]);
    }
    named(page, 'steps')!.click();
    await form.settle();

    // A choice still being checked when the other entry is chosen.
    select(page, 'implement');
    other(page).click();
    await form.settle();
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    const first = await form.next();
    other(page).click();
    await form.pass(first);
    await form.settle();
    assert.deepEqual([entries(page), pair(page), barShown(page), onRail(page, IMPLEMENT_EFFORT)], [['Shared settings', 'app*'], ['Only app*', 'All workspaces'], false, 'Effort low only here']);
    assert.equal(await textIn(site, '_shared'), effort('medium'));
  });
});

test('without a shared file: the first value begins a new one that extends the template, and goes with the last change; Save makes the file; a value given back is the factory\'s', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site, '#workflow/_shared:implement');
    const { page } = form;
    const line = 'Implement, Effort: Claude Code default → medium · set for all workspaces. Changes 1 of 1 workspace: app.';
    await choose(form, IMPLEMENT_EFFORT, 'medium');
    assert.deepEqual([barOf(page)!.querySelector('.fm-title')!.textContent, barLines(page)], ['Unsaved changes in workflows/_shared.yaml, a new file', [line]]);
    assert.equal(partOfRow(page, IMPLEMENT_EFFORT, 'back')!.textContent, 'Use the factory\'s value: Claude Code default');
    partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
    await form.settle();
    assert.deepEqual([barShown(page), await textIn(site, '_shared')], [false, null]);
    await choose(form, IMPLEMENT_EFFORT, 'medium');
    await choose(form, 'steps.claude_review.effort', 'low');
    assert.equal(partOfRow(page, 'steps.claude_review.effort', 'back')!.textContent, 'Use the factory\'s value: high');
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await textIn(site, '_shared'), `${effort('medium')}  claude_review:\n    effort: low\n`);
    partOfRow(page, 'steps.claude_review.effort', 'back')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), ['Claude review, Effort: low · set for all workspaces → high · the factory\'s own. Changes 1 of 1 workspace: app.']);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await textIn(site, '_shared'), effort('medium'));
    enter(page, 'app');
    await form.settle();
    assert.equal(details(page, 'implement').Effort, 'medium · from the shared settings');
  });
});

test('a value that would break a workspace is refused by its name beside the control, in YAML, in the bar and by Save, and the draft stays as it was', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    const refusal = 'docs would not pass its checks: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
    await choose(form, IMPLEMENT_EFFORT, 'low');
    const draft = barLines(page);
    await choose(form, REVISION, true);
    assert.deepEqual([noteOf(page, REVISION), offered(page, REVISION), barLines(page), barButtons(page)], [`Not changed. ${refusal}`, SWITCH, draft, ['Save', 'Undo all']]);
    named(page, 'yaml')!.click();
    await form.settle();
    const text = source(page).value;
    assert.equal(text, effort('low'));
    await writeChecked(form, `${text}planning:\n  plan_revision:\n    enabled: true\n`);
    const says = `workflows/_shared.yaml, line 7: ${refusal}`;
    assert.deepEqual([status(page), panel(page), lineAt(page)], [says, `Error on line 7${refusal}The values show here again once it is repaired.`, 9]);
    // Save writes nothing and leads to that line.
    const asked = page.requests.length;
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([status(page), lineAt(page), focused(page), page.requests.length], [`Not saved. ${says}`, 7, 'text', asked]);
    // The page opened again shows that draft's state in the bar.
    page.$('open-board').click();
    page.location.hash = '#workflow/_shared';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.ok(barSays(page).endsWith(says), barSays(page));

    // A draft that passed while docs had its rounds; they are gone when it is saved.
    named(page, 'undo')!.click();
    await form.settle();
    const registry = join(site.path('_shared'), '..', '..', 'workspaces.json');
    const before = await readFile(registry, 'utf8');
    const rounds = JSON.parse(before) as { workspaces: Record<string, Body> };
    rounds.workspaces.docs!.plan_revision = { rounds: 2 };
    await writeFile(registry, JSON.stringify(rounds));
    await choose(form, REVISION, true);
    const lines = barLines(page);
    assert.deepEqual([noteOf(page, REVISION), lines], ['', ['Plan revision, Revision: each workspace\'s own → on · set for all workspaces. Changes 2 of 2 workspaces: app, docs.']]);
    await writeFile(registry, before);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), barLines(page), await textIn(site, '_shared')], [`Not saved: ${refusal}`, lines, null]);
  }, { others: ['docs'], entry: { plan_revision: { rounds: 2 } } });
});

test('what workspaces.json decides is each workspace\'s own under All workspaces, whatever one of them has there: the rows, no button pressed, the rail, the loop and the routes; a shared value of it given back', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site, '#workflow/_shared:plan:plan_revision');
    const { page } = form;
    const EACH = 'each workspace\'s own';
    const railed = (id: string): FakeElement => root(page).querySelectorAll('.wp-railcard [data-wfrow]').find((node) => node.dataset.wfrow === id)!;
    const loop = (): string[] => root(page).querySelectorAll('.wp-looplabel').filter((node) => node.dataset.wfroute === 'plan_revision').map((node) => node.textContent);
    const routes = (): string[] => root(page).querySelectorAll('.wf-routes li').map((node) => node.textContent);
    const off = (id: string): string[] => railed(id).querySelectorAll('.wp-offtag').map((node) => node.textContent);
    const shown = (): string[] => ['Revision', 'Rounds', 'Start anyway with majors left at the cap'].map((name) => valueOf(rows(page)[name]!));
    const unset = [`${EACH} (workspaces.json: plan_revision)`, `${EACH} (workspaces.json: plan_revision.rounds)`, `${EACH} (workspaces.json: plan_revision.force_majors)`];
    assert.deepEqual([heading(page), shown(), offered(page, REVISION), offered(page, ROUNDS)], ['Plan revision', unset, SWITCH, ['1', '2', '3', '4', '5']]);
    assert.deepEqual([off('plan_revision'), railed('plan_revision').className.includes('wp-off'), onRail(page, 'planning.plan_revision.model'), onRail(page, 'planning.plan_revision.effort')], [[], false, 'Codex model Codex default', 'Codex effort Codex default']);
    assert.deepEqual([loop(), routes()], [[`↺ Back to Plan check; ${EACH} rounds`], [`Plan revision: back to Plan check, ${EACH} rounds.`]]);
    const revising = `A Task enters plan revision only when queued: ${EACH} (plan_revision.rounds, workspaces.json); majors alone start the job at the cap: ${EACH} (plan_revision.force_majors, workspaces.json)`;
    assert.equal(details(page, 'plan:task_check')['Plan revision'], revising);
    assert.equal(details(page, 'last_review')['Last review skill'], `${EACH} (last_review_skill, workspaces.json)`);
    assert.deepEqual(said(page, 'Enabled'), ['Changes 2 of 2 workspaces: app, docs.'], 'not that no skill is set');
    assert.equal(details(page, 'tests')['Tests on the merged change'], `${EACH} (test_merged, workspaces.json)`);
    assert.equal(details(page, 'e2e')['End-to-end ports'], `${EACH} (e2e_ports, workspaces.json)`);
    assert.equal(details(page, 'handover')['Hand-over'], `${EACH} (handoff, workspaces.json)`);
    assert.equal(details(page, 'plan:queue').auto_queue, `${EACH} (auto_queue, workspaces.json)`);

    const reach = 'Changes 2 of 2 workspaces: app, docs.';
    await choose(form, ROUNDS, 3);
    assert.deepEqual([barLines(page), partOfRow(page, ROUNDS, 'back')!.textContent, offered(page, ROUNDS)], [[`Plan revision, Rounds: ${EACH} → 3 · set for all workspaces. ${reach}`], 'Use each workspace\'s own value', ['1', '2', '3*', '4', '5']]);
    assert.deepEqual([loop(), routes(), valueOf(rows(page).Rounds!)], [['↺ Back to Plan check, up to 3 rounds'], ['Plan revision: back to Plan check, up to 3 rounds.'], '3 · set for all workspaces']);
    named(page, 'save')!.click();
    await form.settle();
    partOfRow(page, ROUNDS, 'back')!.click();
    await form.settle();
    assert.deepEqual([barLines(page), shown(), partOfRow(page, ROUNDS, 'back') === undefined], [[`Plan revision, Rounds: 3 · set for all workspaces → ${EACH}. ${reach}`], unset, true]);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await textIn(site, '_shared'), HEAD);

    // Turned off in the shared file: off, without a word about one workspace.
    await choose(form, REVISION, false);
    assert.deepEqual([off('plan_revision'), onRail(page, 'planning.plan_revision.model'), loop(), routes()], [['off'], undefined, ['↺ Back to Plan check; off'], ['Plan revision: back to Plan check, off.']]);
    assert.equal(details(page, 'plan:task_check')['Plan revision'], 'A Task enters plan revision only when queued; off');
    // The one workspace's own view has its numbers.
    enter(page, 'app');
    await form.settle();
    assert.deepEqual([details(page, 'plan:plan_revision').Rounds, details(page, 'last_review')['Last review skill'], loop()], ['4 (workspaces.json: plan_revision.rounds)', 'set (last_review_skill, workspaces.json)', ['↺ Back to Plan check, up to 4 rounds']]);
  }, { others: ['docs'], entry: { plan_revision: { rounds: 4, force_majors: true }, last_review_skill: '/srv/skills/last-review', test_merged: true, e2e_command: 'npm run e2e', e2e_ports: [4100], handoff: 'off', auto_queue: true } });
});

test('Claude\'s turns and the rules budget under All workspaces: set for all workspaces, else the factory\'s own; the form sets neither, so they have no control and no word on who gets them', async () => {
  await withSite(async (site) => {
    for (const [text, turns, budget] of [
      [file('classic', { planning: { rules_max_bytes: 200_000, task_check: { claude: { max_turns: 40 } } } }), '40 · set for all workspaces', '200,000 bytes · set for all workspaces'],
      [HEAD, '30 · the factory\'s own (SF_TASK_CHECK_MAX_TURNS is not set)', '49,152 bytes · the factory\'s own (SF_RULES_MAX_BYTES is not set)'],
    ] as const) {
      await site.put(text);
      const { page } = await openForm(site, '#workflow/_shared:plan:task_check');
      const shown = rows(page);
      assert.deepEqual([shown['Claude turn limit']!.textContent, shown['Rules budget (plan check and Start)']!.textContent], [turns, budget]);
      assert.equal(reached(page, 'Who checks'), 'Changes 1 of 1 workspace: app.');
    }
  });
});

test('the words of All workspaces beside a workspace\'s own: the lede, the rows, "off", what a file may change, the line above the YAML, the views, a file that is not valid', async () => {
  await withSite(async (site) => {
    const body: Body = { steps: { simplify: { enabled: false }, claude_review: { effort: null } }, planning: { task_check: { enabled: false } }, insert_after: [adds('tidy', 'clean')] };
    const words = async (entry: '_shared' | 'app'): Promise<Record<string, unknown>> => {
      const form = await openForm(site, entry === '_shared' ? '#workflow/_shared' : '#workflow');
      const { page } = form;
      const part = (name: string): FakeElement => root(page).querySelectorAll('.wf-inspector .wf-part').find((node) => node.querySelector('h4')!.textContent.includes(name))!;
      const steps = lede(page);
      const rowsAt = (key: string, places: string[]): Array<string | undefined> => {
        select(page, key);
        return places.map((at) => Object.entries(rows(page)).find(([, row]) => row.dataset.wf === `row:${at}`)?.[0]);
      };
      const names = [...rowsAt('plan:task_check', [CHECKS, WHO]), ...rowsAt('plan:plan_revision', [REVISION, ROUNDS])];
      const controls = [CHECKS, REVISION].map((at) => {
        select(page, holderOf(at));
        return offered(page, at).length;
      });
      const simplify = details(page, 'simplify').Enabled;
      const [rule, may] = [part('may change').querySelector('h4')!.textContent, part('may change').querySelector('p')!.textContent];
      select(page, 'tidy');
      const without = said(page, 'Enabled');
      const tags = root(page).querySelectorAll('.wp-railcard .wp-offtag').map((node) => node.textContent);
      const checks = root(page).querySelectorAll('.wp-railcard [data-wfrow]').find((node) => node.dataset.wfrow === 'task_check')!.textContent;
      const others = ['handover', 'e2e'].flatMap((key) => Object.keys(details(page, key)).filter((name) => /Hand-over|ports/.test(name) && name !== 'Hand-over by default'));
      await choose(form, 'steps.claude_review.effort', 'low');
      const [line] = barLines(page);
      const rail = onRail(page, 'steps.claude_review.effort');
      named(page, 'yaml')!.click();
      await form.settle();
      const text = [root(page).querySelector('.wy-file h3')!.textContent, holds(page), lede(page), root(page).querySelector('.fm-title')!.textContent];
      const yaml = yamlLine(page);
      // The page's own words while its read of this entry is to come, and after it failed; the draft is kept.
      enter(page, entry === 'app' ? '_shared' : 'app');
      await form.settle();
      enter(page, entry);
      const waits = root(page).querySelector('.wf-body')!.textContent;
      (await form.next()).fail('cut');
      await page.flush();
      const failed = root(page).querySelector('.wf-body')!.textContent;
      named(page, 'retry')!.click();
      await form.settle();
      assert.deepEqual([source(page).value.includes('effort: low'), barLines(page).length], [true, 1]);
      return { steps, names, controls, simplify, rule, may, without, tags: [...new Set(tags)], checks: checks.includes('Automatic checks off in this workspace'), yaml, others, line, rail, text, waits, failed };
    };
    const [waits, failed] = ['Loading the workflow…', 'The workflow could not be read (cut).Retry'];
    const asText = 'The same settings as text. A change here shows in the steps, and a change there is written here.';
    const yaml = (files: string): string => `Read-only: template classic, schema version 1, ${files}; without command bodies, credentials or settings' values.`;
    const may = 'may change "a step\'s fields, an optional step on or off, a step added after a named one."';
    const without = (name: string): string[] => [`It has no switch. For one, add the line "optional: true" to this step in workflows/${name}.yaml.`];
    await site.put(file('classic', body), file('classic', body));
    assert.deepEqual(await words('_shared'), {
      steps: 'The shared settings: these values hold for every workspace that does not set its own.', names: ['Automatic checks', 'Who checks', 'Revision', 'Rounds'], controls: [2, 2],
      simplify: 'off · set for all workspaces', rule: 'What the shared settings may change', may: `The shared settings ${may}`, without: [...without('_shared')], tags: ['off'], checks: false,
      yaml: yaml('with the shared settings'), others: ['Hand-over', 'End-to-end ports'],
      line: 'Claude review, Effort: high · the factory\'s own, as the shared file says → low · set for all workspaces. Changes no workspace. app does not read the shared settings.', rail: 'Effort low not saved',
      text: [SHARED, 'These values hold for every workspace that does not set its own. Everything else comes from what this file extends.', asText, `Unsaved changes in ${SHARED}`], waits, failed,
    });
    assert.deepEqual(await words('app'), {
      steps: 'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.', names: ['Automatic checks in this workspace', 'Who checks', 'Revision in this workspace', 'Rounds'], controls: [2, 2],
      simplify: 'off · set for this workspace', rule: 'What the workspace overlay may change', may: `A workspace overlay ${may}`, without: without('app'), tags: ['off in this workspace'], checks: true,
      yaml: yaml('with the workspace overlay'), others: ['Hand-over in this workspace', 'The workspace\'s end-to-end ports'],
      line: 'Claude review, Effort: high · the factory\'s own, as this workspace\'s file says → low · set for this workspace', rail: 'Effort low only here, not saved',
      text: ['workflows/app.yaml', 'Only what app sets apart. Everything else comes from what this file extends.', asText, 'Unsaved changes in workflows/app.yaml'], waits, failed,
    });
    // Nothing under All workspaces speaks of one, but what is true of each.
    const { page } = await openForm(site, '#workflow/_shared');
    for (const key of root(page).querySelectorAll('.wp-railcard button[data-wfstep]').map((node) => node.dataset.wfstep!)) {
      select(page, key);
      assert.doesNotMatch(root(page).textContent, /this workspace|only here|The workspace's end-to-end ports|workspace overlay/i, key);
    }

    await site.put(undefined, undefined);
    for (const [hash, files, none] of [['#workflow?ws=_shared&view=yaml', 'no shared settings', 'There is no file for all workspaces yet. Save writes this one.'], ['#workflow?view=yaml', 'no workspace overlay', 'app has no file of its own yet. Save writes this one.']] as const) {
      const { page: without } = await openForm(site, hash);
      assert.deepEqual([yamlLine(without), holds(without)], [yaml(files), none]);
    }
    await site.put('steps: [');
    const broken = (await openForm(site, '#workflow/_shared')).page;
    assert.ok(root(broken).querySelector('.wf-body')!.textContent.startsWith(`The shared settings do not pass their checks. Run sf workflow validate with a workspace that reads them for the details.First problem at ${SHARED}:1:9. 1 problem.`), root(broken).querySelector('.wf-body')!.textContent);
  });
});

test('the planning\'s skills under All workspaces: set for all workspaces in the rows, and the planner\'s, which ChatGPT takes too, from the draft shown before it is saved; a workspace that leaves the shared file out then names ChatGPT\'s new list', async () => {
  await withSite(async (site) => {
    const lists = (...planner: string[][]): string => file('classic', skillLists(['tdd'], [], ['grilling', 'tdd'], ...planner));
    await site.put(lists(['prototype']), file('classic'));
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    const all = 'set for all workspaces';
    for (const [[stage, , name], text] of [[SKILL_ROWS[0], 'tdd'], [SKILL_ROWS[1], 'none'], [SKILL_ROWS[2], 'grilling, tdd'], [SKILL_ROWS[3], 'prototype']] as const) {
      assert.equal(details(page, `plan:${stage}`)[name], `${text} · ${all}`, stage);
      assert.equal(said(page, name).at(-1), IN_YAML, stage);
    }
    // The planner's row says the list of the text shown, whatever the saved file has, and stands alone.
    const planner = (of: Page): string[] => Object.entries(details(of, 'plan:planner_session')).filter(([name]) => /skills/i.test(name)).map(([name, text]) => `${name}: ${text}`);
    const draft = async (text: string): Promise<string[]> => {
      source(page).value = text;
      source(page).dispatch('input');
      page.tick(300);
      await form.settle();
      named(page, 'steps')!.click();
      await form.settle();
      const said = planner(page);
      named(page, 'yaml')!.click();
      await form.settle();
      return said;
    };
    assert.deepEqual(planner(page), [`Skills: prototype · ${all}`]);
    named(page, 'yaml')!.click();
    await form.settle();
    const factory = 'Skills: grilling, prototype · the factory\'s own';
    assert.deepEqual(await draft(lists()), [factory]);
    assert.deepEqual(await draft(lists(['tdd', 'grilling'])), [`Skills: tdd, grilling · ${all}`]);
    // The panel beside the text says the same, for the step the file names there.
    assert.equal(valueOf(rows(page).Skills!), `tdd, grilling · ${all}`);
    named(page, 'steps')!.click();
    assert.deepEqual(planner(page), [`Skills: tdd, grilling · ${all}`]);
    // A workspace's view goes by the saved file until the Save.
    const alone = 'ChatGPT does not read a workspace\'s file';
    const inApp = async (): Promise<string[]> => planner((await openForm(site)).page);
    assert.deepEqual(await inApp(), [factory, `ChatGPT's skills: prototype · from the shared settings (${alone})`]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), planner(page), await textIn(site, '_shared')], ['Saved workflows/_shared.yaml.', [`Skills: tdd, grilling · ${all}`], lists(['tdd', 'grilling'])]);
    assert.deepEqual(await inApp(), [factory, `ChatGPT's skills: tdd, grilling · from the shared settings (${alone})`]);
  });
});

test('a shared file that is not valid is mended in YAML under All workspaces, where the card of the steps leads to its line; with the workspaces that read it; then a workspace shows its value again', async () => {
  await withSite(async (site) => {
    await site.put(`${HEAD}nope: 1\n`, EXTENDS_SHARED);
    await writeFile(site.path('blog'), HEAD);
    await writeFile(site.path('docs'), over('high'));
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    assert.deepEqual(root(page).querySelectorAll('.wf-body button').map((node) => node.textContent), ['Retry', 'Go to line 3']);
    named(page, 'saved-line')!.click();
    await form.settle();
    // The focus in the text, at the start of the line.
    assert.deepEqual([focused(page), source(page).selectionStart, panel(page), barShown(page)], ['text', HEAD.length, 'Error on line 3Unknown field.The values show here again once it is repaired.', false]);
    write(page, effort('low'));
    page.tick(300);
    await form.settle();
    assert.equal(heading(page), 'Implement');
    named(page, 'steps')!.click();
    await form.settle();
    // Who gets the values is said before Save.
    const says = ['Changes 1 of 3 workspaces: app. docs has its own value. blog does not read the shared settings.', 'Changes 2 of 3 workspaces: app, docs. blog does not read the shared settings.'];
    const told = (): Array<string | undefined> => [['implement', 'Effort'], ['plan:task_check', 'Who checks']].map(([key, row]) => {
      select(page, key!);
      return reached(page, row!);
    });
    assert.deepEqual([await textIn(site, '_shared'), told()], [`${HEAD}nope: 1\n`, says]);
    named(page, 'yaml')!.click();
    await form.settle();
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), await textIn(site, '_shared'), source(page).value], ['Saved workflows/_shared.yaml.', effort('low'), effort('low')]);
    named(page, 'steps')!.click();
    await form.settle();
    assert.deepEqual(told(), says);
    enter(page, 'app');
    await form.settle();
    assert.equal(details(page, 'implement').Effort, 'low · from the shared settings');
  }, { others: ['blog', 'docs'] });
});

// A file with a line of every kind the panel tells apart; its lines are counted from one.
const EVERY = `schema_version: 1
extends: classic
# who writes the code
steps:
  implement: # writes it
    effort: low # enough
    model: opus
  fix:
    skills: [tdd]
insert_after:
  - after: clean
    step:
      id: polish
      executor: claude
      action: simplify
      effort: medium
planning:
  task_check:
    executor: codex # alone
  planner_session:
    skills: [grilling]
limits:
  review_max_turns: 8
`;
// The names of the panel's rows that are marked as the cursor's line.
const marked = (page: Page): string[] => root(page).querySelectorAll('.wf-inspector dt.wy-row').map((node) => node.textContent);
const THIS_LINE = 'This lineIt belongs to no step. On a line of a step its values show here, and you can change them. A step that this file does not name yet is changed in Steps.';
// The requests to the dashboard since a count, each as its method and its path.
const since = (page: Page, count: number): string[] => page.requests.slice(count).map(({ method, path }) => `${method} ${path}`);
const CHECK = `POST ${OVERLAY_API}/validate`;
const READ = 'GET api/workflows?workspace=app';
// A value chosen in the panel that shows, in either view.
async function pick(form: Form, at: string, value: string): Promise<void> {
  pickOf(form.page, at, value)!.click();
  await form.settle();
}
async function openYaml(form: Form): Promise<void> {
  named(form.page, 'yaml')!.click();
  await form.settle();
}

test('one text in both views: a value typed in YAML shows in Steps, and one chosen in either changes its own line, with every other line and comment as they were; given back it leads to its step',async () => {
  await withSite(async (site) => {
    await site.put(undefined, EVERY);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    const typed = EVERY.replace('executor: codex # alone', 'executor: claude # alone');
    await writeChecked(form, typed);
    named(page, 'steps')!.click();
    assert.equal(details(page, 'plan:task_check')['Who checks'], 'Claude alone · set for this workspace');
    await choose(form, IMPLEMENT_EFFORT, 'high');
    await choose(form, 'steps.polish.effort', 'max');
    await openYaml(form);
    const text = typed.replace('low # enough', 'high # enough').replace('effort: medium', 'effort: max');
    // The cursor at the step chosen last; then a choice beside the text leads it to its line.
    assert.deepEqual([source(page).value, lineAt(page), marked(page)], [text, 11, []]);
    cursorTo(page, 5);
    source(page).focus();
    await pick(form, IMPLEMENT_EFFORT, 'xhigh');
    assert.deepEqual([source(page).value, lineAt(page), marked(page), source(page).selectionStart], [text.replace('high # enough', 'xhigh # enough'), 6, ['Effort'], source(page).value.indexOf('    effort: xhigh')]);
    // Given back, its line goes, but not the comment that was on it: the cursor at the step's first line.
    partOfRow(page, IMPLEMENT_EFFORT, 'back')!.click();
    await form.settle();
    const without = text.replace('effort: high # enough', '# enough');
    assert.deepEqual([source(page).value, lineAt(page), heading(page)], [without, 5, 'Implement']);
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), without);
    // A setting the file does not have yet: its parents are put in, and the cursor goes to it.
    named(page, 'steps')!.click();
    select(page, 'claude_review');
    await openYaml(form);
    assert.deepEqual([heading(page), lineAt(page)], ['Claude review', 1]);
    await pick(form, 'steps.claude_review.effort', 'low');
    assert.deepEqual([heading(page), marked(page), source(page).value.split('\n')[lineAt(page) - 1]], ['Claude review', ['Effort'], '    effort: low']);
    // Given back it takes the parent it needed along: the step stays, the cursor is where it was.
    partOfRow(page, 'steps.claude_review.effort', 'back')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, heading(page), barShown(page)], [without, 'Claude review', false]);
  });
});

test('the panel is of the cursor\'s line: a step, an added step, a planning stage, their values with the row marked, skills too, and "This line" at any other; also after lines were put in above, and while the text is checked it stays, with its controls off', async () => {
  await withSite(async (site) => {
    await site.put(undefined, EVERY);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    source(page).focus();
    const expected: Array<[line: number, heading: string, rows: string[]]> = [
      [1, 'This line', []], [3, 'This line', []], [4, 'This line', []], [5, 'Implement', []], [6, 'Implement', ['Effort']], [7, 'Implement', ['Model']], [8, 'Fix', []], [9, 'Fix', ['Skills']],
      [10, 'This line', []], [11, 'Polish', []], [13, 'Polish', []], [16, 'Polish', ['Effort']], [17, 'This line', []], [18, 'Plan check', []], [19, 'Plan check', ['Who checks']],
      [20, 'Planner session', []], [21, 'Planner session', ['Skills']], [22, 'This line', []], [23, 'This line', []],
    ];
    const asked = page.requests.length;
    const at = (line: number): [number, string, string[]] => {
      cursorTo(page, line);
      assert.equal(lineAt(page), line);
      return [line, heading(page), marked(page)];
    };
    assert.deepEqual(expected.map(([line]) => at(line)), expected);
    assert.deepEqual([panel(page), named(page, 'close') === undefined, focused(page), page.requests.length], [THIS_LINE, true, 'text', asked]);
    // A row without a choice is marked all the same, and the skills' sentence stands in Steps alone.
    at(9);
    assert.deepEqual([valueOf(rows(page).Skills!), panel(page).includes('Skills are chosen in the YAML')], ['tdd · set for this workspace', false]);

    // Two lines above: until they are checked the panel stays, its controls off.
    at(6);
    write(page, `# one\n# two\n${EVERY}`);
    source(page).setSelectionRange(0, 0);
    source(page).dispatch('click');
    assert.deepEqual([heading(page), marked(page), offered(page, IMPLEMENT_EFFORT).length, root(page).querySelectorAll('.wf-inspector dd button').filter((node) => !node.disabled).map((node) => node.dataset.wf)], ['Implement', ['Effort'], 5, []]);
    page.tick(300);
    await form.settle();
    assert.equal(heading(page), 'This line');
    assert.deepEqual(expected.map(([line]) => at(line + 2)), expected.map(([line, name, names]) => [line + 2, name, names]));
    at(8);
    assert.ok(root(page).querySelectorAll('.wf-inspector .fm-pick').every((node) => !node.disabled));
    // The step of the cursor is the one that Steps shows.
    at(18);
    named(page, 'steps')!.click();
    assert.deepEqual([heading(page), lede(page).startsWith('Changes the code: ')], ['Polish', true]);
  });
});

test('beside a line whose value has no choice its row is marked too: a limit of a step, a budget by each of its lines, the approval\'s mode, the plan source and who revises', async () => {
  await withSite(async (site) => {
    const text = `${HEAD}steps:\n  implement:\n    timeout_ms: 60000\n    budget:\n      cost_usd: 5\n    session: fresh\nplanning:\n  approval:\n    mode: required\n  request:\n    planning_source: jira\n  plan_revision:\n    executor: codex\n`;
    await site.put(undefined, text);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    const at = (line: number): [string, string[]] => {
      cursorTo(page, line);
      return [heading(page), marked(page)];
    };
    assert.deepEqual([5, 6, 7, 8, 11, 13, 15].map(at), [
      ['Implement', ['Time limit']], ['Implement', ['Budget']], ['Implement', ['Budget']], ['Implement', ['Session']], ['Approve the plan', ['Approval mode']], ['Request', ['Plan source']], ['Plan revision', ['Who revises']],
    ]);
  });
});

test('"Bring them back" while a choice made after "Undo all" is being checked: the choice is dropped, and the text undone is there whole', async () => {
  for (const view of ['yaml', 'steps'] as const) {
    await withSite(async (site) => {
      const text = `${over('low')}    model: opus\n`;
      await site.put(HEAD, over('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      await writeChecked(form, text);
      named(page, view)!.click();
      named(page, 'undo')!.click();
      if (view === 'steps') {
        select(page, 'implement');
      } else {
        cursorTo(page, 4);
      }
      pickOf(page, IMPLEMENT_EFFORT, 'high')!.click();
      const choice = await form.next();
      // The bar is there until the choice is taken.
      named(page, 'bring')!.click();
      await form.pass(choice);
      await form.settle();
      assert.deepEqual([barLines(page), barButtons(page).slice(0, 2)], [['Implement, Model: Claude Code default → opus · set for this workspace'], ['Save', 'Undo all']], view);
      await openYaml(form);
      assert.equal(source(page).value, text, view);
    });
  }
});

test('a draft that is there before the YAML view\'s read of the file was answered, brought back or made by a choice in the steps, stays when another entry\'s Save ends then: that read and the follow-up put nothing over it', async () => {
  for (const [entry, saves] of [['app', '_shared'], ['_shared', 'app']] as const) {
    for (const way of ['brought back', 'chosen'] as const) {
      const name = `${way}, ${entry}`;
      await withSite(async (site) => {
        await site.put(effort('high'), over('low'));
        const texts = { app: over, _shared: effort };
        const form = await openForm(site, `#workflow?ws=${saves}`);
        const { page } = form;
        await choose(form, IMPLEMENT_EFFORT, 'max');
        named(page, 'save')!.click();
        const save = await form.next();
        enter(page, entry);
        await form.settle();
        select(page, 'implement');
        let opening: FetchRequest;
        if (way === 'brought back') {
          await choose(form, IMPLEMENT_EFFORT, 'medium');
          named(page, 'undo')!.click();
          named(page, 'yaml')!.click();
          opening = await form.next();
          named(page, 'bring')!.click();
        } else {
          named(page, 'yaml')!.click();
          opening = await form.next();
          named(page, 'steps')!.click();
          await choose(form, IMPLEMENT_EFFORT, 'medium');
        }
        assert.equal(`${opening.method} ${opening.path}`, `GET api/workspaces/${entry}/workflow-overlay`, name);
        await form.pass(save);
        await form.settle();
        await form.pass(opening);
        await form.settle();
        await openYaml(form);
        assert.deepEqual([source(page).value, barButtons(page), status(page)], [texts[entry]('medium'), ['Save', 'Undo all'], 'The draft passes its checks; it is not saved yet.'], name);
        named(page, 'save')!.click();
        await form.settle();
        assert.deepEqual([await textIn(site, entry), await textIn(site, saves)], [texts[entry]('medium'), texts[saves]('max')], name);
      });
    }
  }
});

test('another entry\'s Save that ends while the YAML view reads its file: changes brought back after the page\'s read are compared with what that read gave; back in the steps the scroll of the panel stays', async () => {
  for (const way of ['brought back', 'steps'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), over('low'));
      const form = await openForm(site, '#workflow?ws=_shared');
      const { page } = form;
      await choose(form, 'steps.fix.effort', 'max');
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'medium');
      named(page, 'undo')!.click();
      named(page, 'yaml')!.click();
      await form.next();
      if (way === 'steps') {
        named(page, 'steps')!.click();
        root(page).querySelector('.wf-inspector')!.scrollTop = 77;
        await form.pass(save);
        assert.equal(root(page).querySelector('.wf-inspector')!.scrollTop, 77);
        await form.settle();
        assert.deepEqual([root(page).querySelector('.wf-inspector')!.scrollTop, details(page, 'fix').Effort], [77, 'max · from the shared settings']);
        return;
      }
      await form.pass(save);
      const again = [await form.next(), await form.next()];
      const read = again.find(({ path }) => path === 'api/workflows?workspace=app')!;
      await form.pass(read);
      named(page, 'bring')!.click();
      await form.settle();
      assert.deepEqual([source(page).value, barLines(page)], [over('medium'), ['Implement, Effort: low · set for this workspace → medium · set for this workspace']]);
    });
  }
});

test('a choice under way when what another entry\'s Save changed is to be read, dropped by typing or by "Bring them back": what is in force follows that Save, and a Save pressed then is done without another action', async () => {
  for (const way of ['typed', 'typed after the read', 'brought back', 'brought back in the steps'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), over('low'));
      const form = await openForm(site, '#workflow?ws=_shared');
      const { page } = form;
      await choose(form, 'steps.fix.effort', 'max');
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      await openYaml(form);
      const text = `${over('low')}    model: opus\n`;
      const back = way.startsWith('brought back');
      if (back) {
        await writeChecked(form, text);
        named(page, 'undo')!.click();
      }
      cursorTo(page, 5);
      if (way === 'brought back in the steps') {
        named(page, 'steps')!.click();
      }
      const picked = async (): Promise<FetchRequest> => {
        pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
        return form.next();
      };
      let choice: FetchRequest;
      if (way === 'typed after the read') {
        // The choice begins during the follow-up, whose answers then wait for it too.
        await form.pass(save);
        const read = await form.next();
        const check = await form.next();
        choice = await picked();
        await form.pass(read);
        await form.pass(check);
      } else {
        choice = await picked();
        await form.pass(save);
      }
      if (back) {
        named(page, 'bring')!.click();
      } else {
        write(page, text);
      }
      named(page, 'save')!.click();
      assert.equal(status(page), 'Checking, then saving…', way);
      page.tick(300);
      await form.settle();
      await form.pass(choice);
      await form.settle();
      assert.deepEqual([status(page), await textIn(site, 'app')], ['Saved workflows/app.yaml.', text], way);
      named(page, 'steps')!.click();
      assert.equal(details(page, 'fix').Effort, 'max · from the shared settings', way);
      await openYaml(form);
      assert.equal(source(page).value, text, way);
    });
  }
});

test('"Undo all" in YAML after a Save of the shared file: what is in force is with the new shared value, not as the saved text was checked before', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), EXTENDS_SHARED);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    await writeChecked(form, `${EXTENDS_SHARED}steps:\n  implement:\n    model: opus\n`);
    enter(page, '_shared');
    await form.settle();
    await writeChecked(form, effort('max'));
    named(page, 'save')!.click();
    await form.settle();
    enter(page, 'app');
    await form.settle();
    assert.equal(onPanel(page), 'max · from the shared settings');
    named(page, 'undo')!.click();
    assert.equal(source(page).value, EXTENDS_SHARED);
    await form.settle();
    const inForce = foldOpen(page, 'whole').querySelector('.wf-yaml')!.textContent;
    assert.deepEqual([inForce.includes('effort: max'), inForce.includes('effort: high'), barButtons(page)], [true, false, ['Bring them back']]);
    named(page, 'steps')!.click();
    assert.equal(details(page, 'implement').Effort, 'max · from the shared settings');
  });
});

test('a Save that waits for the page to be read after another entry\'s Save is dropped when that cannot be read: nothing is written, and after Retry the change is unsaved', async () => {
  for (const view of ['yaml', 'steps'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), EXTENDS_SHARED);
      const form = await openForm(site, '#workflow/implement');
      const { page } = form;
      await choose(form, IMPLEMENT_EFFORT, 'low');
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, '_shared');
      await form.settle();
      await choose(form, IMPLEMENT_EFFORT, 'max');
      named(page, view)!.click();
      await form.settle();
      await form.pass(save);
      named(page, 'save')!.click();
      assert.equal(status(page), 'Checking, then saving…');
      const [read, check] = [await form.next(), await form.next()];
      await form.pass(check);
      read.fail('cut');
      await page.flush();
      (await form.next()).fail('cut');
      await form.settle();
      assert.equal(root(page).querySelector('.wf-body')!.textContent, 'The workflow could not be read (cut).Retry');
      named(page, 'retry')!.click();
      await form.settle();
      assert.deepEqual([status(page), await textIn(site, '_shared')], ['The draft passes its checks; it is not saved yet.', effort('high')], view);
    });
  }
});

test('the cursor at the opening of YAML: at the error, else at the first line of the step chosen, else of any step; where the file has no line of it at the top, with that step beside it until the cursor moves; so at a change of the workspace too', async () => {
  await withSite(async (site) => {
    await site.put(undefined, EVERY);
    await writeFile(site.path('docs'), `${HEAD}limits:\n  review_max_turns: 8\nsteps:\n  fix:\n    effort: high\n`);
    await writeFile(site.path('blog'), `${HEAD}steps:\n  fix:\n    effort: 7\n`);
    const form = await openForm(site);
    const { page } = form;
    const opened = async (key: string | null): Promise<[number, string, number | null]> => {
      named(page, 'steps')!.click();
      await form.settle();
      if (key !== null) {
        select(page, key);
      }
      await openYaml(form);
      return [lineAt(page), heading(page), source(page).selectionStart];
    };
    const start = (line: number): number => EVERY.split('\n').slice(0, line - 1).join('\n').length + (line === 1 ? 0 : 1);
    assert.deepEqual(await opened(null), [5, 'Implement', start(5)]);
    assert.deepEqual(await opened('fix'), [8, 'Fix', start(8)]);
    assert.deepEqual(await opened('polish'), [11, 'Polish', start(11)]);
    assert.deepEqual(await opened('plan:task_check'), [18, 'Plan check', start(18)]);
    assert.deepEqual(await opened('codex_gate'), [1, 'Codex gate', 0]);
    // A check of the same text leaves that step; the cursor on another line does not.
    await writeChecked(form, `${EVERY}`);
    cursorTo(page, 2);
    assert.deepEqual([lineAt(page), panel(page)], [2, THIS_LINE]);

    enter(page, 'docs');
    await form.settle();
    assert.deepEqual([lineAt(page), heading(page)], [6, 'Fix']);
    // The saved file's own error.
    enter(page, 'blog');
    await form.settle();
    assert.deepEqual([lineAt(page), heading(page), barShown(page)], [5, 'Error on line 5', false]);
    // A file without a line of any step.
    enter(page, 'none');
    await form.settle();
    assert.deepEqual([lineAt(page), panel(page)], [1, THIS_LINE]);
  }, { others: ['blog', 'docs', 'none'] });
});

test('All workspaces in YAML, without a file and with one: its sentences, the text to start from that nobody can save, and a value typed there and saved that a workspace takes', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site, '#workflow?ws=_shared&view=yaml');
    const { page } = form;
    const title = (): string => root(page).querySelector('.wy-file h3')!.textContent;
    assert.deepEqual([title(), holds(page), lede(page), source(page).value, barShown(page)], ['workflows/_shared.yaml', 'There is no file for all workspaces yet. Save writes this one.', 'The same settings as text. A change here shows in the steps, and a change there is written here.', HEAD, false]);
    await writeChecked(form, effort('max'));
    assert.deepEqual([barOf(page)!.querySelector('.fm-title')!.textContent, barLines(page)], ['Unsaved changes in workflows/_shared.yaml, a new file', ['Implement, Effort: Claude Code default → max · set for all workspaces. Changes 1 of 1 workspace: app.']]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([await textIn(site, '_shared'), holds(page)], [effort('max'), 'These values hold for every workspace that does not set its own. Everything else comes from what this file extends.']);
    enter(page, 'app');
    await form.settle();
    assert.deepEqual([title(), source(page).value, holds(page)], ['workflows/app.yaml', EXTENDS_SHARED, 'app has no file of its own yet. Save writes this one.']);
    named(page, 'steps')!.click();
    assert.equal(details(page, 'implement').Effort, 'max · from the shared settings');
    assert.equal(await ownText(site), null);
  });
});

test('"Change it for" in YAML opens the other file at the same step, with the focus on the title while it is read and then in the text; a file without the step has the cursor at the top and the step beside it; each is a history entry', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), EVERY);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    cursorTo(page, 6);
    const go = async (): Promise<void> => {
      other(page).focus();
      other(page).click();
      const read = await form.next();
      assert.equal(focused(page), 'title');
      await form.pass(read);
      assert.equal(focused(page), 'title', 'while the file is read');
      await form.settle();
    };
    await go();
    assert.deepEqual([source(page).value, lineAt(page), heading(page), pair(page), focused(page), page.location.hash], [effort('high'), 4, 'Implement', ['Only app', 'All workspaces*'], 'text', '#workflow?ws=_shared&view=yaml']);
    await go();
    assert.deepEqual([source(page).value, lineAt(page), heading(page), focused(page), page.location.hash], [EVERY, 5, 'Implement', 'text', '#workflow?ws=app&view=yaml']);
    // Fix is in the one file alone; the added step has no pair.
    cursorTo(page, 9);
    await go();
    assert.deepEqual([lineAt(page), heading(page), pair(page), focused(page)], [1, 'Fix', ['Only app', 'All workspaces*'], 'text']);
    await go();
    assert.deepEqual([lineAt(page), heading(page)], [8, 'Fix']);
    cursorTo(page, 11);
    assert.deepEqual([pair(page), panel(page).includes('Only app has this step.')], [[], true]);
  });
});

test('the shared Save that ends under a workspace\'s unsaved text: the field, what is typed in it, the focus, the selection and the scroll stay, what is in force follows, and a reply from before a later read says nothing', async () => {
  await withSite(async (site) => {
    const text = `${EXTENDS_SHARED}steps:\n  simplify:\n    enabled: false\n`;
    await site.put(effort('high'), EXTENDS_SHARED);
    const form = await openForm(site, '#workflow?ws=_shared');
    const { page } = form;
    // The shared file saved while the workspace's text shows; its answer is still to come.
    const saving = async (level: string): Promise<FetchRequest> => {
      await choose(form, IMPLEMENT_EFFORT, level);
      named(page, 'save')!.click();
      const save = await form.next();
      enter(page, 'app');
      await form.settle();
      return save;
    };
    const save = await saving('max');
    await openYaml(form);
    await writeChecked(form, text);
    const field = source(page);
    field.focus();
    field.setSelectionRange(4, text.indexOf('simplify') + 2);
    field.dispatch('select');
    root(page).querySelector('.form2')!.scrollTop = 120;
    const inForce = (): string => foldOpen(page, 'whole').querySelector('.wf-yaml')!.textContent;
    const stands = (): unknown[] => [source(page) === field, field.value, field.selectionStart, field.selectionEnd, focused(page), root(page).querySelector('.form2')!.scrollTop, lineAt(page), heading(page)];
    const before = [true, text, 4, text.indexOf('simplify') + 2, 'text', 120, 4, 'Simplify'];
    assert.deepEqual([stands(), inForce().includes('effort: high'), status(page), control(page, 'save').disabled], [before, true, 'Waiting for the Save of workflows/_shared.yaml.', true]);
    await form.pass(save);
    assert.deepEqual([stands(), control(page, 'save').disabled], [before, false]);
    await form.settle();
    assert.deepEqual([stands(), inForce().includes('effort: max'), status(page)], [before, true, 'The draft passes its checks; it is not saved yet.']);

    // Another one, whose follow-up is answered after the workspace was left and chosen again: those
    // answers, with the values of before, are dropped.
    enter(page, '_shared');
    named(page, 'steps')!.click();
    await form.settle();
    const second = await saving('low');
    await openYaml(form);
    await form.pass(second);
    const late = [await form.next(), await form.next()];
    assert.deepEqual(late.map(({ method, path }) => `${method} ${path}`), [READ, CHECK]);
    const old = await Promise.all(late.map(async (request) => (await (request.method === 'GET' ? fetchRaw(new URL(request.path, site.dashboard.url)) : act(site.dashboard.url, request.path, undefined, { body: request.body! }))).body.replaceAll('effort: low', 'effort: stale').replaceAll('"low"', '"max"')));
    enter(page, '_shared');
    await form.settle();
    enter(page, 'app');
    await form.settle();
    late.forEach((request, index) => request.respond(200, old[index]!));
    await form.settle();
    assert.deepEqual([source(page).value, inForce().includes('effort: low'), inForce().includes('stale')], [text, true, false]);
    named(page, 'steps')!.click();
    assert.equal(details(page, 'implement').Effort, 'low · from the shared settings');
  });
});

// A file whose seventh line has a value that is too high.
const HIGH = `${HEAD}planning:\n  plan_revision:\n    enabled: true\n    executor: codex\n    rounds: 9\n`;
const TOO_HIGH = 'Must be at most 5.';
const LOCKED = 'These values cannot be changed now: workflows/app.yaml ';
const errorLines = (page: Page): string[] => root(page).querySelectorAll('.wy-layer li.err').map((node) => `${node.dataset.line}: ${node.querySelector('.wy-message')!.textContent}`);

test('an error with a line: the mark on it, the panel, the bar; the steps show the saved file without controls and say why; "Go to line 7" and Save lead there from either view and write nothing; the text stays over a change of the view, the workspace and the page; repaired, the controls are back', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('low'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    await openYaml(form);
    await writeChecked(form, HIGH);
    const said = `workflows/app.yaml, line 7: ${TOO_HIGH}`;
    const wrong = (): unknown[] => [source(page).value, errorLines(page), panel(page), source(page).getAttribute('aria-invalid'), source(page).getAttribute('aria-describedby'), barButtons(page)];
    const errors = [HIGH, [`7: ${TOO_HIGH}`], `Error on line 7${TOO_HIGH}The values show here again once it is repaired.`, 'true', root(page).querySelector('.wf-inspector')!.id, ['Save', 'Undo all', 'Go to line 7']];
    assert.deepEqual([wrong(), status(page)], [errors, said]);
    assert.equal(foldOpen(page, 'whole').querySelector('.wf-yaml') === null, true);
    const saves = (): number => page.requests.filter(({ method, path }) => method === 'POST' && path === OVERLAY_API).length;
    for (const used of ['line', 'save'] as const) {
      for (const view of ['yaml', 'steps'] as const) {
        cursorTo(page, 1);
        named(page, view)!.click();
        if (view === 'steps') {
          select(page, 'implement');
          assert.deepEqual([settingsPart(page).querySelectorAll('p')[0]!.textContent, root(page).querySelectorAll('.fm').length, onRail(page, IMPLEMENT_EFFORT)], [`${LOCKED}has an error on line 7.`, 0, 'Effort low only here']);
          assert.ok(barOf(page)!.textContent.includes(`${TOO_HIGH}The steps show the saved file until it is repaired.`));
        }
        named(page, used)!.click();
        await form.settle();
        assert.deepEqual([wrong(), lineAt(page), focused(page), status(page)], [errors, 7, 'text', `${used === 'save' ? 'Not saved. ' : ''}${said}`], `${used}, ${view}`);
      }
    }
    // Ctrl+S is that Save.
    cursorTo(page, 1);
    page.key('s', { ctrlKey: true });
    assert.deepEqual([lineAt(page), saves()], [7, 0]);

    enter(page, 'docs');
    await form.settle();
    assert.deepEqual([source(page).value, errorLines(page), source(page).getAttribute('aria-invalid')], [HEAD, [], 'false']);
    enter(page, 'app');
    await form.settle();
    assert.deepEqual([wrong(), lineAt(page), status(page)], [errors, 7, said]);
    page.$('open-board').click();
    page.location.hash = '#workflow?ws=app&view=yaml';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.deepEqual([wrong(), lineAt(page), await ownText(site)], [errors, 7, effort('low')]);

    await writeChecked(form, HIGH.replace('9', '3'));
    assert.deepEqual([errorLines(page), source(page).getAttribute('aria-invalid'), source(page).getAttribute('aria-describedby'), heading(page), marked(page), offered(page, ROUNDS)], [[], 'false', null, 'Plan revision', ['Rounds'], ['1', '2', '3*', '4', '5']]);
    named(page, 'steps')!.click();
    assert.deepEqual([offered(page, ROUNDS).length, panel(page).includes(LOCKED)], [5, false]);
  }, { others: ['docs'] });
});

test('an error without a line in this file: no line is marked, the panel is headed "Error", the message stands alone in the bar without a button to a line; the steps say that the file does not pass its checks, and Save there writes nothing', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    await writeFile(site.path('_shared'), `${HEAD}nope: 1\n`);
    await writeChecked(form, over('max'));
    const message = 'workflows/_shared.yaml: Unknown field.';
    assert.deepEqual([errorLines(page), panel(page), status(page), barButtons(page)], [[], `Error${message}The values show here again once it is repaired.`, message, ['Save', 'Undo all']]);
    named(page, 'steps')!.click();
    select(page, 'implement');
    assert.deepEqual([settingsPart(page).querySelectorAll('p')[0]!.textContent, root(page).querySelectorAll('.fm').length], [`${LOCKED}does not pass its checks.`, 0]);
    const asked = page.requests.length;
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), named(page, 'steps')!.getAttribute('aria-pressed'), page.requests.length, await ownText(site)], [`Not saved. ${message}`, 'true', asked, over('low')]);
  });
});

test('Save pressed while the text is still to be checked: it waits, and writes exactly what passed over the digest read; with an error it writes nothing and leads to the line; typing or leaving the draft before the answer drops it, a change of the view does not; a check without an answer is made again; a refusal after a check that passed keeps the text', async () => {
  const text = effort('max');
  for (const way of ['passes', 'view', 'fails', 'typed', 'workspace', 'page', 'cut', 'refused'] as const) {
    await withSite(async (site) => {
      await site.put(HEAD, effort('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      const digest = createHash('sha256').update(effort('low')).digest('hex');
      write(page, way === 'fails' ? HIGH : text);
      const saves = (): Array<{ content: string; sha256: string | null }> => page.requests.filter(({ method, path }) => method === 'POST' && path === OVERLAY_API).map(({ body }) => JSON.parse(String(body)));
      const waits = 'Checking, then saving…';
      if (way !== 'cut') {
        page.key('s', { ctrlKey: true });
        assert.deepEqual([status(page), named(page, 'save')!.disabled], [waits, true], way);
      }
      page.tick(300);
      const check = await form.next();
      assert.deepEqual([`${check.method} ${check.path}`, saves().length], [CHECK, 0], way);
      if (way === 'passes' || way === 'view') {
        if (way === 'view') {
          named(page, 'steps')!.click();
          assert.equal(status(page), waits);
        }
        await form.pass(check);
        assert.deepEqual([saves(), status(page)], [[{ content: text, sha256: digest }], 'Saving…'], way);
        await form.settle();
        assert.deepEqual([await ownText(site), status(page)], [text, 'Saved workflows/app.yaml.'], way);
        return;
      }
      if (way === 'fails') {
        cursorTo(page, 1);
        await form.pass(check);
        assert.deepEqual([status(page), lineAt(page), focused(page), saves()], [`Not saved. workflows/app.yaml, line 7: ${TOO_HIGH}`, 7, 'text', []]);
        return;
      }
      if (way === 'typed') {
        write(page, effort('high'));
        await form.pass(check);
        assert.deepEqual([status(page), saves()], ['Checking the draft…', []]);
        page.tick(300);
        await form.settle();
        assert.deepEqual([status(page), saves(), source(page).value], ['The draft passes its checks; it is not saved yet.', [], effort('high')]);
        return;
      }
      if (way === 'cut') {
        check.fail('cut');
        await page.flush();
        assert.equal(status(page), 'The draft could not be checked (cut).');
        named(page, 'save')!.click();
        assert.equal(status(page), waits);
        await form.settle();
        assert.deepEqual([saves(), await ownText(site)], [[{ content: text, sha256: digest }], text]);
        return;
      }
      if (way === 'refused') {
        // The shared file does not matter to this one; the registry's word on the revision does.
        await writeFile(site.path('app'), `${effort('low')}# by hand\n`);
        await form.pass(check);
        await form.settle();
        assert.deepEqual([saves().length, source(page).value, await ownText(site), barButtons(page)], [1, text, `${effort('low')}# by hand\n`, ['Save (off)', 'Reload']]);
        assert.ok(status(page).startsWith('The file changed since it was read; your draft is kept.'));
        return;
      }
      if (way === 'workspace') {
        enter(page, 'docs');
      } else {
        page.$('open-board').click();
      }
      await form.pass(check);
      await form.settle();
      if (way === 'workspace') {
        enter(page, 'app');
      } else {
        page.location.hash = '#workflow?ws=app&view=yaml';
        page.window.dispatch('hashchange');
      }
      await form.settle();
      assert.deepEqual([source(page).value, status(page), saves(), await ownText(site)], [text, 'The draft passes its checks; it is not saved yet.', [], effort('low')], way);
    }, { others: ['docs'] });
  }
});

test('a Save refused by the server after its check passed: its message in the bar, the text unsaved and as it was, in both views', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    await writeChecked(form, over('max'));
    await writeFile(site.path('_shared'), `${HEAD}nope: 1\n`);
    named(page, 'save')!.click();
    await form.settle();
    const says = 'Not saved: workflows/_shared.yaml: Unknown field.';
    assert.deepEqual([source(page).value, status(page), barButtons(page), await ownText(site)], [over('max'), says, ['Save', 'Undo all'], over('low')]);
    named(page, 'steps')!.click();
    assert.deepEqual([barSays(page), barLines(page)], [says, ['Implement, Effort: low · set for this workspace → max · set for this workspace']]);
  });
});

test('"Undo all" and "Bring them back" in either view, with an error too: at once and without a read, the focus on the bar; it is there until the next change, another workspace or another page', async () => {
  const UNDONE = 'Your changes in workflows/app.yaml are undone.';
  for (const view of ['yaml', 'steps'] as const) {
    for (const [name, text] of [['passing', effort('max')], ['with an error', HIGH]] as const) {
      await withSite(async (site) => {
        await site.put(undefined, effort('low'));
        const form = await openForm(site);
        const { page } = form;
        await openYaml(form);
        await writeChecked(form, text);
        const says = status(page);
        named(page, view)!.click();
        const shows = (): string => (view === 'yaml' ? source(page).value : onRail(page, IMPLEMENT_EFFORT)!);
        const of = (level: string, unsaved: boolean): string => (view === 'yaml' ? effort(level) : `Effort ${level} only here${unsaved ? ', not saved' : ''}`);
        const asked = page.requests.length;
        const undo = (): void => {
          named(page, 'undo')!.click();
          assert.deepEqual([shows(), status(page), barButtons(page), focused(page)], [of('low', false), UNDONE, ['Bring them back'], 'bar'], `${view}, ${name}`);
        };
        undo();
        assert.equal(page.requests.length, asked);
        named(page, 'bring')!.click();
        assert.deepEqual([since(page, asked), focused(page)], [[CHECK], 'bar']);
        await form.settle();
        assert.deepEqual([status(page), barButtons(page).slice(0, 2)], [says, ['Save', 'Undo all']]);
        if (view === 'yaml' || name === 'passing') {
          assert.equal(shows(), name === 'passing' ? of('max', true) : HIGH);
        }
        if (view === 'yaml') {
          assert.deepEqual(errorLines(page), name === 'passing' ? [] : [`7: ${TOO_HIGH}`]);
        }
        // The next change takes it away, and so do another workspace and another page.
        const implement = (): void => (view === 'yaml' ? cursorTo(page, 4) : select(page, 'implement'));
        undo();
        implement();
        await pick(form, IMPLEMENT_EFFORT, 'high');
        assert.equal(barButtons(page)[0], 'Save');
        undo();
        enter(page, 'docs');
        await form.settle();
        enter(page, 'app');
        await form.settle();
        assert.equal(barShown(page), false);
        implement();
        await pick(form, IMPLEMENT_EFFORT, 'high');
        undo();
        page.$('open-board').click();
        page.location.hash = '#workflow?ws=app';
        page.window.dispatch('hashchange');
        await form.settle();
        assert.deepEqual([barShown(page), await ownText(site)], [false, effort('low')]);
      }, { others: ['docs'] });
    }
  }
});

test('the last changed setting given back in YAML: the draft goes and the page and its file are read again, so what somebody else wrote meanwhile shows', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('low'));
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    type(page, IMPLEMENT_MODEL, 'opus');
    partOfRow(page, IMPLEMENT_MODEL, 'use')!.click();
    await form.settle();
    assert.deepEqual([heading(page), marked(page), barShown(page)], ['Implement', ['Model'], true]);
    const by = `${effort('low')}# by hand\n`;
    await site.put(undefined, by);
    const asked = page.requests.length;
    partOfRow(page, IMPLEMENT_MODEL, 'back')!.click();
    await form.settle();
    assert.deepEqual(since(page, asked), [CHECK, READ, `GET ${OVERLAY_API}`]);
    assert.deepEqual([source(page).value, barShown(page), heading(page), offered(page, IMPLEMENT_EFFORT)[0]], [by, false, 'Implement', 'low*']);
  });
});

// The next read of the file, still to be answered; the dashboard answers what the page asks before it.
async function fileRead(form: Form): Promise<FetchRequest> {
  for (;;) {
    const request = await form.next();
    if (request.method === 'GET' && request.path.endsWith('/workflow-overlay')) {
      return request;
    }
    await form.pass(request);
  }
}
const UNREAD = 'The workflow file could not be read (cut).';
// What the file's card says over the text, and whether "Retry" shows there.
const cardSays = (page: Page): [string, boolean] => [root(page).querySelector('.wy-held')!.textContent, root(page).querySelector('.wy-again')!.hidden === false];
const BY_HAND = '# by hand\n';

test('every read of the file that fails, whatever it was made for, says so with "Retry", however often: a text that shows stays and takes no edit and no choice until a read succeeded, which brings what the file has by then', async () => {
  const READING = 'Reading the workflow file…';
  // app's file on the disk is the text without a change, and a Save of the shared settings is under way.
  const sharedSave = async (form: Form, text = `${HEAD}# all\n`): Promise<FetchRequest> => {
    enter(form.page, '_shared');
    await form.settle();
    await writeChecked(form, text);
    named(form.page, 'save')!.click();
    return form.next();
  };
  // app's own text to start from, changed before the first shared file was saved.
  const oldStarter = async (form: Form): Promise<void> => {
    await openYaml(form);
    await writeChecked(form, effort('low'));
    await form.pass(await sharedSave(form, effort('medium')));
    enter(form.page, 'app');
    await form.settle();
  };
  const givenBack = async (form: Form, change: () => Promise<void>): Promise<FetchRequest> => {
    cursorTo(form.page, 4);
    await pick(form, IMPLEMENT_EFFORT, 'max');
    await change();
    pickOf(form.page, IMPLEMENT_EFFORT, 'low')!.click();
    return fileRead(form);
  };
  // Each way to a read of the file (edLoad's callers): the files before it, the text that shows while it
  // is read (null: none does), and what the file has at the end. start: up to that read, not answered yet.
  const own = `${effort('high')}${BY_HAND}`;
  const over2 = `${over('high')}${BY_HAND}`;
  const ways: Array<{ name: string; files: [string | undefined, string?]; shows: string | null; reading?: string; then: string; start: (form: Form, site: Site) => Promise<FetchRequest> }> = [
    { name: 'the view opened by its button', files: [undefined, own], shows: null, then: own, start: async (form) => {
      named(form.page, 'yaml')!.click();
      return fileRead(form);
    } },
    { name: 'the page opened at the view\'s address', files: [undefined, own], shows: null, then: own, start: async ({ page, ...form }) => {
      page.$('open-board').click();
      page.location.hash = '#workflow?ws=app&view=yaml';
      page.window.dispatch('hashchange');
      return fileRead({ page, ...form });
    } },
    { name: 'the view opened during a choice that is not taken', files: [undefined, own], shows: null, then: own, start: async (form) => {
      select(form.page, 'implement');
      pickOf(form.page, IMPLEMENT_EFFORT, 'max')!.click();
      const first = await fileRead(form);
      named(form.page, 'yaml')!.click();
      first.fail('cut');
      return fileRead(form);
    } },
    { name: 'Reload after a conflict', files: [undefined, effort('low')], shows: null, then: own, start: async (form, site) => {
      await openYaml(form);
      await writeChecked(form, effort('max'));
      await site.put(undefined, own);
      named(form.page, 'save')!.click();
      await form.settle();
      named(form.page, 'reload')!.click();
      named(form.page, 'reload')!.click();
      return fileRead(form);
    } },
    { name: 'a shared Save that ends while the file is read for the first time', files: [HEAD, over('low')], shows: null, then: over('low'), start: async (form) => {
      await openYaml(form);
      const save = await sharedSave(form);
      enter(form.page, 'app');
      await fileRead(form);
      await form.pass(save);
      return fileRead(form);
    } },
    { name: 'the last change given back', files: [undefined, effort('low')], shows: effort('low'), then: own, start: async (form, site) => {
      await openYaml(form);
      return givenBack(form, () => site.put(undefined, own));
    } },
    { name: 'the last change given back, for all workspaces without a file', files: [undefined], shows: HEAD, then: own, start: async (form, site) => {
      await openYaml(form);
      enter(form.page, '_shared');
      await form.settle();
      await writeChecked(form, effort('low'));
      cursorTo(form.page, 4);
      await site.put(own);
      partOfRow(form.page, IMPLEMENT_EFFORT, 'back')!.click();
      return fileRead(form);
    } },
    { name: 'a Save that mends the file', files: [undefined, HIGH], shows: effort('low'), then: own, start: async (form, site) => {
      await openYaml(form);
      await writeChecked(form, effort('low'));
      named(form.page, 'save')!.click();
      await form.pass(await form.next());
      await site.put(undefined, own);
      return fileRead(form);
    } },
    { name: 'a shared Save that ends while the text\'s file is read', files: [HEAD, over('low')], shows: over('low'), then: over2, start: async (form, site) => {
      await openYaml(form);
      const save = await sharedSave(form);
      enter(form.page, 'app');
      await form.settle();
      await givenBack(form, () => site.put(HEAD, over2));
      await form.pass(save);
      return fileRead(form);
    } },
    { name: 'the page read as after "Retry" because the one after a shared Save failed', files: [HEAD, over('low')], shows: over('low'), then: over2, start: async (form, site) => {
      await openYaml(form);
      const save = await sharedSave(form);
      enter(form.page, 'app');
      await form.settle();
      await form.pass(save);
      await site.put(HEAD, over2);
      (await form.next()).fail('cut');
      return fileRead(form);
    } },
    { name: '"Undo all" over an old text to start from', files: [undefined], shows: HEAD, reading: 'Reading the settings files again after another Save.', then: EXTENDS_SHARED, start: async (form) => {
      await oldStarter(form);
      named(form.page, 'undo')!.click();
      return fileRead(form);
    } },
    { name: 'an old text to start from typed back', files: [undefined], shows: HEAD, reading: 'Reading the settings files again after another Save.', then: EXTENDS_SHARED, start: async (form) => {
      await oldStarter(form);
      write(form.page, HEAD);
      return fileRead(form);
    } },
  ];
  for (const { name, files, shows, reading = READING, then, start } of ways) {
    await withSite(async (site) => {
      await site.put(...files);
      const form = await openForm(site);
      const { page } = form;
      // The buttons that change a value; the pair "Change it for" only leads to the other file.
      const controls = (): FakeElement[] => root(page).querySelectorAll('.wf-inspector button').filter((node) => node.dataset.wf?.startsWith('fm:') === true);
      // The page says that, with "Retry" or not, and neither the field nor a control changes anything.
      const held = async (says: string, retry: boolean): Promise<void> => {
        if (shows === null) {
          assert.deepEqual([root(page).querySelector('.wf-body')!.textContent, root(page).querySelector('textarea') === null], [`${says}${retry ? 'Retry' : ''}`, true], name);
          return;
        }
        assert.deepEqual([cardSays(page), source(page).value, Reflect.get(source(page), 'readOnly')], [[says, retry], shows, true], name);
        const asked = page.requests.length;
        write(page, `${shows}# mine\n`);
        page.tick(300);
        for (const node of controls()) {
          assert.equal(node.disabled, true, `${name}: ${node.dataset.wf}`);
          node.click();
        }
        await page.flush();
        assert.deepEqual([source(page).value, named(page, 'save') === undefined, page.requests.length], [shows, true, asked], name);
      };
      let request = await start(form, site);
      for (let time = 0; time < 2; time += 1) {
        request.fail('cut');
        await form.settle();
        await held(UNREAD, true);
        if (time === 0 && shows === effort('low')) {
          assert.ok(controls().length > 0, name);
        }
        named(page, 'retry')!.click();
        assert.equal(focused(page), 'title', name);
        request = await form.next();
        assert.ok(request.method === 'GET' && request.path.endsWith('/workflow-overlay'), `${name}: ${request.method} ${request.path}`);
        await held(reading, false);
      }
      await form.pass(request);
      await form.settle();
      // "Use this name" is off while no name is typed.
      const off = controls().filter((node) => node.disabled && !node.dataset.wf!.endsWith(':use')).map((node) => node.dataset.wf);
      assert.deepEqual([source(page).value, cardSays(page), Reflect.get(source(page), 'readOnly'), focused(page), off], [then, ['', false], false, 'text', []], name);
      await writeChecked(form, `${then}# mine\n`);
      assert.deepEqual([source(page).value, barButtons(page)], [`${then}# mine\n`, ['Save', 'Undo all']], name);
    });
  }
});

test('changes brought back where the file could not be read are editable; undone again, the text is held as after that read, until "Retry" read the file', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('low'));
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    await writeChecked(form, effort('max'));
    named(page, 'undo')!.click();
    named(page, 'steps')!.click();
    const by = `${effort('high')}${BY_HAND}`;
    await site.put(undefined, by);
    named(page, 'yaml')!.click();
    (await fileRead(form)).fail('cut');
    await form.settle();
    named(page, 'bring')!.click();
    await form.settle();
    const held = (): unknown[] => [source(page).value, cardSays(page), Reflect.get(source(page), 'readOnly')];
    assert.deepEqual(held(), [effort('max'), ['', false], false]);
    named(page, 'undo')!.click();
    assert.deepEqual(held(), [effort('low'), [UNREAD, true], true]);
    named(page, 'retry')!.click();
    await form.settle();
    assert.deepEqual(held(), [by, ['', false], false]);
  });
});

test('something typed or chosen while the file is read again, and that read fails: the draft stays editable and nothing is said of the read; its Save finds that somebody else changed the file', async () => {
  for (const way of ['typed', 'chosen', 'choosing'] as const) {
    await withSite(async (site) => {
      await site.put(undefined, effort('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      cursorTo(page, 4);
      await pick(form, IMPLEMENT_EFFORT, 'max');
      const by = `${effort('high')}${BY_HAND}`;
      await site.put(undefined, by);
      pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
      const reread = await fileRead(form);
      if (way === 'typed') {
        write(page, effort('medium'));
      } else {
        pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
        const check = await form.next();
        if (way === 'choosing') {
          reread.fail('cut');
          await page.flush();
        }
        await form.pass(check);
      }
      if (way !== 'choosing') {
        reread.fail('cut');
        await page.flush();
      }
      page.tick(300);
      await form.settle();
      assert.deepEqual([source(page).value, cardSays(page), Reflect.get(source(page), 'readOnly'), pickOf(page, IMPLEMENT_EFFORT, 'xhigh')!.disabled, barButtons(page)], [effort('medium'), ['', false], false, false, ['Save', 'Undo all']], way);
      await writeChecked(form, effort('xhigh'));
      named(page, 'save')!.click();
      await form.settle();
      assert.deepEqual([await ownText(site), source(page).value, barButtons(page)], [by, effort('xhigh'), ['Save (off)', 'Reload']], way);
    });
  }
});

test('typed while the file is read again, and that read fails: one check, 300 ms after the last key, and the Save pressed meanwhile is done on its answer; where another entry\'s Save has the same text checked again, on the answer of the newer check alone', async () => {
  const SAVE = `POST ${OVERLAY_API}`;
  const waits = 'Checking, then saving…';
  for (const failing of ['before the check', 'during the check'] as const) {
    await withSite(async (site) => {
      await site.put(undefined, effort('low'));
      const form = await openForm(site);
      const { page } = form;
      await openYaml(form);
      cursorTo(page, 4);
      await pick(form, IMPLEMENT_EFFORT, 'max');
      pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
      const reread = await fileRead(form);
      const asked = page.requests.length;
      const cut = async (): Promise<void> => {
        reread.fail('cut');
        await page.flush();
      };
      write(page, effort('medium'));
      page.key('s', { ctrlKey: true });
      if (failing === 'before the check') {
        await cut();
        assert.deepEqual([since(page, asked), status(page)], [[], waits], failing);
      }
      page.tick(300);
      const check = await form.next();
      if (failing === 'during the check') {
        await cut();
      }
      assert.deepEqual([since(page, asked), status(page)], [[CHECK], waits], failing);
      await form.pass(check);
      await form.settle();
      assert.deepEqual([since(page, asked).slice(0, 2), since(page, asked).filter((each) => each === CHECK).length, await ownText(site), status(page)], [[CHECK, SAVE], 1, effort('medium'), 'Saved workflows/app.yaml.'], failing);
    });
  }
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const form = await openForm(site, '#workflow?ws=_shared&view=yaml');
    const { page } = form;
    await writeChecked(form, `${HEAD}# all\n`);
    named(page, 'save')!.click();
    const shared = await form.next();
    enter(page, 'app');
    await form.settle();
    write(page, over('medium'));
    page.tick(300);
    const older = await form.next();
    await form.pass(shared);
    page.key('s', { ctrlKey: true });
    const asked = page.requests.length;
    assert.equal(status(page), waits);
    older.fail('cut');
    await page.flush();
    assert.deepEqual([since(page, asked), status(page)], [[], waits]);
    await form.settle();
    assert.deepEqual([since(page, asked)[0], await ownText(site), status(page)], [SAVE, over('medium'), 'Saved workflows/app.yaml.']);
  });
});

test('the check of the text shown, or of the text to start from, made again after another entry\'s Save, fails beside the newer one of what was typed meanwhile, before that one passes or after it: nothing is read again, the page\'s answer is taken, and the Save that waits is done; where the page\'s read fails too it is read again', async () => {
  const waits = 'Checking, then saving…';
  for (const order of ['before the newer', 'after the newer', 'with the page\'s read'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), over('low'));
      const form = await openForm(site, '#workflow?ws=_shared&view=yaml');
      const { page } = form;
      await writeChecked(form, effort('max'));
      named(page, 'save')!.click();
      const shared = await form.next();
      enter(page, 'app');
      await form.settle();
      await form.pass(shared);
      const [read, check] = [await form.next(), await form.next()];
      assert.deepEqual([read, check].map(({ method, path }) => `${method} ${path}`), [READ, CHECK]);
      const text = `${EXTENDS_SHARED}steps:\n  implement:\n    model: opus\n`;
      write(page, text);
      page.key('s', { ctrlKey: true });
      page.tick(300);
      const newer = await form.next();
      const asked = page.requests.length;
      if (order === 'after the newer') {
        await form.pass(newer);
      }
      check.fail('cut');
      await page.flush();
      assert.deepEqual([since(page, asked), status(page), source(page).value], [[], waits, text], order);
      if (order === 'with the page\'s read') {
        read.fail('cut');
        await page.flush();
        assert.deepEqual(since(page, asked), [READ]);
      } else {
        await form.pass(read);
        if (order === 'before the newer') {
          assert.deepEqual([since(page, asked), status(page)], [[], waits]);
          await form.pass(newer);
        }
        assert.deepEqual(since(page, asked), [`POST ${OVERLAY_API}`], order);
      }
      await form.settle();
      assert.deepEqual([await ownText(site), status(page), source(page).value, onPanel(page)], [text, 'Saved workflows/app.yaml.', text, 'max · from the shared settings'], order);
    });
  }
  // The text to start from comes without its check, and its own fails beside that of the changes brought back.
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    await openYaml(form);
    const text = `${HEAD}steps:\n  implement:\n    model: opus\n`;
    await writeChecked(form, text);
    enter(page, '_shared');
    await form.settle();
    await writeChecked(form, effort('max'));
    named(page, 'save')!.click();
    const shared = await form.next();
    enter(page, 'app');
    await form.settle();
    named(page, 'undo')!.click();
    await page.flush();
    await form.pass(shared);
    const [read, starter] = [await form.next(), await form.next()];
    assert.deepEqual([read, starter].map(({ method, path }) => `${method} ${path}`), [READ, `GET ${OVERLAY_API}`]);
    const found = JSON.parse((await fetchRaw(new URL(starter.path, site.dashboard.url))).body);
    assert.deepEqual([found.content, found.starter, found.check.valid], [null, EXTENDS_SHARED, true]);
    starter.respond(200, { ...found, check: null });
    const check = await form.next();
    assert.deepEqual([`${check.method} ${check.path}`, JSON.parse(check.body!)], [CHECK, { content: EXTENDS_SHARED }]);
    named(page, 'bring')!.click();
    const newer = await form.next();
    assert.deepEqual(JSON.parse(newer.body!), { content: text });
    page.key('s', { ctrlKey: true });
    const asked = page.requests.length;
    check.fail('cut');
    await page.flush();
    await form.pass(read);
    assert.deepEqual([since(page, asked), status(page), source(page).value], [[], waits, text]);
    await form.pass(newer);
    assert.deepEqual(since(page, asked), [`POST ${OVERLAY_API}`]);
    await form.settle();
    assert.deepEqual([await ownText(site), status(page), source(page).value], [text, 'Saved workflows/app.yaml.', text]);
  });
});

test('a check of the saved text that was sent before a Save of the shared file and answers after it says nothing of that text: "Undo all" then shows what is in force after that Save, in YAML by a check of its own', async () => {
  for (const view of ['yaml', 'steps'] as const) {
    await withSite(async (site) => {
      await site.put(effort('high'), EXTENDS_SHARED);
      const form = await openForm(site, '#workflow?ws=_shared&view=yaml');
      const { page } = form;
      await writeChecked(form, effort('max'));
      named(page, 'save')!.click();
      const shared = await form.next();
      enter(page, 'app');
      await form.settle();
      write(page, `${EXTENDS_SHARED}# mine\n`);
      write(page, EXTENDS_SHARED);
      page.tick(300);
      const older = await form.next();
      assert.deepEqual([`${older.method} ${older.path}`, JSON.parse(older.body!)], [CHECK, { content: EXTENDS_SHARED }]);
      const before = (await act(site.dashboard.url, older.path, undefined, { body: older.body! })).body;
      assert.ok(before.includes('effort: high'));
      write(page, `${EXTENDS_SHARED}steps:\n  implement:\n    model: opus\n`);
      page.tick(300);
      await form.pass(await form.next());
      await form.pass(shared);
      older.respond(200, before);
      await form.settle();
      assert.equal(onPanel(page), 'max · from the shared settings');
      named(page, view)!.click();
      const asked = page.requests.length;
      named(page, 'undo')!.click();
      await form.settle();
      assert.deepEqual([since(page, asked), barButtons(page)], [view === 'yaml' ? [CHECK] : [], ['Bring them back']], view);
      if (view === 'yaml') {
        const inForce = foldOpen(page, 'whole').querySelector('.wf-yaml')!.textContent;
        assert.deepEqual([source(page).value, inForce.includes('effort: max'), inForce.includes('effort: high')], [EXTENDS_SHARED, true, false]);
        named(page, 'steps')!.click();
      }
      assert.equal(details(page, 'implement').Effort, 'max · from the shared settings', view);
    });
  }
});

test('a Save of the shared settings ends while the file of a text without changes is read again: what somebody else wrote shows, also where that read\'s answer comes last', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, over('low'));
    const form = await openForm(site, '#workflow?ws=_shared&view=yaml');
    const { page } = form;
    await writeChecked(form, `${HEAD}# all\n`);
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, 'app');
    await form.settle();
    cursorTo(page, 4);
    await pick(form, IMPLEMENT_EFFORT, 'max');
    const by = `${over('low')}# by hand\n`;
    await site.put(HEAD, by);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.pass(await form.next());
    await form.pass(await form.next());
    const reread = await form.next();
    assert.equal(`${reread.method} ${reread.path}`, `GET ${OVERLAY_API}`);
    await form.pass(save);
    await form.settle();
    await form.pass(reread);
    await form.settle();
    assert.deepEqual([source(page).value, barShown(page), root(page).querySelector('.wy-held')!.textContent], [by, false, '']);
  });
});

test('the file\'s reads: YAML without unsaved changes reads the file at each opening, by one request with its check, and shows what somebody else wrote; with unsaved changes it reads nothing; the first choice in Steps makes two requests', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('low'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    let asked = page.requests.length;
    await openYaml(form);
    assert.deepEqual([since(page, asked), source(page).value], [[`GET ${OVERLAY_API}`], effort('low')]);
    named(page, 'steps')!.click();
    await site.put(undefined, effort('high'));
    await openYaml(form);
    assert.deepEqual([source(page).value, onPanel(page), barShown(page)], [effort('high'), 'high · set for this workspace', false]);
    // The steps show the file as it was read there.
    asked = page.requests.length;
    named(page, 'steps')!.click();
    await form.settle();
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), page.requests.length], ['Effort high only here', asked]);

    await choose(form, IMPLEMENT_EFFORT, 'max');
    assert.deepEqual(since(page, asked), [`GET ${OVERLAY_API}`, CHECK]);
    assert.deepEqual(JSON.parse(String(page.requests.at(-1)!.body)), { content: effort('high'), change: { at: IMPLEMENT_EFFORT, value: 'max' } });
    asked = page.requests.length;
    await openYaml(form);
    assert.deepEqual([page.requests.length, source(page).value], [asked, effort('max')]);
  });
});

// ---------- A step of the user's own: added, set, removed and brought back ----------

const ADD = 'step:add:implement';
const ADD_BEFORE = 'step:add-before:implement';
const FINDINGS = 'steps.tdd.findings';
const REMOVE = 'step:remove:tdd';
// The entry the page writes for a step by which Claude reads the change by a skill.
const readsBy = (skill: string, id = skill): string => `  - after: implement\n    step:\n      id: ${id}\n      executor: claude\n      action: skill\n      skills: [${skill}]\n      optional: true\n`;
const withTdd = (head: string, more = ''): string => `${head}insert_after:\n${readsBy('tdd')}${more}`;
// "Add a step" and then a skill clicked, each with its answers.
async function addStep(form: Form, skill = 'tdd', add = ADD): Promise<void> {
  named(form.page, add)!.click();
  await form.settle();
  await clickNamed(form, `step:skill:${skill}`);
}
async function clickNamed(form: Form, name: string): Promise<void> {
  named(form.page, name)!.click();
  await form.settle();
}
const skillsListed = (page: Page): string[] => root(page).querySelectorAll('.ws-skill b').map((node) => node.textContent);
const inBar = (page: Page): string[] => root(page).querySelectorAll('.fm-bar .fm-status').map((node) => node.textContent);
// The first words of the details, under the heading.
const purposeOf = (page: Page): string => root(page).querySelector('.wf-purpose')!.textContent;
const FIX = 'Claude Claude reads the change by the skill tdd. What it asks to change goes to a fix before the reviews.';

test('a step added on the page, in a workspace with a file and in one without: it opens with the focus on what becomes of what it finds, is set to stay as comments and turned off, and one Save writes its lines with these two values and changes nothing else', async () => {
  const other = '# before\n  - after: clean # its own\n    step: { id: polish, executor: claude, action: simplify }\n';
  const mine = `# app's own\n${EXTENDS_SHARED}insert_after:\n${other}\n# the end\n`;
  for (const [own, expected] of [
    [undefined, (entry: string) => `${EXTENDS_SHARED}insert_after:\n${entry}`],
    [mine, (entry: string) => mine.replace(`insert_after:\n${other}`, `insert_after:\n${entry}${other}`)],
  ] as const) {
    await withSite(async (site) => {
      await site.put(HEAD, own);
      const form = await openForm(site);
      const { page } = form;
      named(page, ADD)!.click();
      await form.settle();
      assert.deepEqual([heading(page), focused(page), skillsListed(page)], ['New step', 'step:search', ['code-review', 'grilling', 'implement', 'prototype', 'tdd']]);
      await clickNamed(form, 'step:skill:tdd');
      assert.deepEqual([heading(page), focused(page), offered(page, FINDINGS), named(page, ADD) === undefined], ['Tdd', `fm:${FINDINGS}=fix`, ['Goes to a fix*', 'Stays as comments'], false]);
      assert.deepEqual([valueOf(rows(page)['What it finds']!), purposeOf(page), root(page).querySelector('.wf-when')!.textContent], ['goes to a fix · the factory\'s own', FIX, 'Runs once, right after Implement.']);
      assert.deepEqual([barLines(page), await ownText(site)], [['Added: Tdd'], own ?? null]);

      await pick(form, FINDINGS, 'comments');
      await pick(form, 'steps.tdd.enabled', 'false');
      assert.deepEqual([valueOf(rows(page)['What it finds']!), purposeOf(page)], ['stays as comments · set for this workspace', 'Claude Claude reads the change by the skill tdd. Its comments stay on the job\'s page.']);
      assert.deepEqual(barLines(page), ['Added: Tdd']);
      await clickNamed(form, 'save');
      assert.equal(await ownText(site), expected(`${readsBy('tdd')}      findings: comments\n      enabled: false\n`));
      assert.deepEqual(inBar(page), ['Saved workflows/app.yaml.']);
      const step = stepIn(await readOk(site), 'tdd');
      assert.deepEqual([step.findings, step.enabled, step.added_in], ['comments', false, 'overlay']);
      // One that is off is a step of the row too: the next one comes behind it.
      const reread = await shownPage(site);
      const rail = root(reread).querySelectorAll('.wp-rail > li').map((row) => row.dataset.wfrow ?? row.querySelector('button')!.dataset.wf);
      assert.deepEqual(rail.slice(rail.indexOf('implement') - 1, rail.indexOf('fix') + 1), [ADD_BEFORE, 'implement', 'tdd', ADD, 'fix']);

      // A value given back is a line of the bar as any other.
      await pick(form, FINDINGS, 'fix');
      assert.deepEqual(barLines(page), ['Tdd, What it finds: stays as comments · set for this workspace → goes to a fix · the factory\'s own']);
    });
  }
});

test('the ID of an added step: the skill\'s name, numbered on where the workflow has it; a skill that was uninstalled meanwhile is not added, the panel stays and says why, and another one is taken', async (t) => {
  await withSite(async (site) => {
    await site.put(undefined, HEAD);
    const form = await openForm(site);
    const { page } = form;
    await addStep(form, 'implement');
    assert.deepEqual([heading(page), barLines(page)], ['Implement 2', ['Added: Implement 2']]);
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), `${HEAD}insert_after:\n${readsBy('implement', 'implement-2')}`);

    await site.put(undefined, HEAD);
    const again = await openForm(site);
    named(again.page, ADD)!.click();
    await again.settle();
    const folder = join(skillsSourceDir(), 'tdd');
    await rename(folder, `${folder}-away`);
    t.after(() => rename(`${folder}-away`, folder).catch(() => undefined));
    await clickNamed(again, 'step:skill:tdd');
    const note = (): string => root(again.page).querySelector('.ws-new .fm-note')!.textContent;
    assert.deepEqual([heading(again.page), note(), focused(again.page), barShown(again.page), await ownText(site)],
      ['New step', 'Not added. Skill 1 is not installed (sf skills lists the installed ones).', 'step:skill:tdd', false, HEAD]);
    await clickNamed(again, 'step:skill:grilling');
    assert.deepEqual([heading(again.page), barLines(again.page)], ['Grilling', ['Added: Grilling']]);
    await rename(`${folder}-away`, folder);
  });
});

test('a step removed: before its Save nothing unsaved is left and the bar still brings it back; after its Save it is brought back before the Save of the removal and after it, and "Undo all" undoes the removal; each the same in YAML, where the panel goes on with the line of the cursor', async () => {
  for (const view of ['steps', 'yaml'] as const) {
    await withSite(async (site) => {
      const text = `${HEAD}# mine\n`;
      const saved = withTdd(text);
      await site.put(undefined, text);
      const form = await openForm(site);
      const { page } = form;
      await addStep(form);
      if (view === 'yaml') {
        await openYaml(form);
        assert.deepEqual([source(page).value, heading(page), lineAt(page)], [saved, 'Tdd', 5]);
      }
      // The step's details, in YAML by the cursor on its line.
      const open = (): void => (view === 'yaml' ? cursorTo(page, 7) : select(page, 'tdd'));
      const inText = (): string | null => (view === 'yaml' ? source(page).value : null);
      const after = view === 'yaml' ? 'This line' : 'Choose a step';

      open();
      await clickNamed(form, REMOVE);
      assert.deepEqual([heading(page), focused(page), inBar(page), barButtons(page), barLines(page)], [after, 'bar', ['Tdd is removed.'], ['Bring it back'], []], view);
      assert.deepEqual([inText(), named(page, ADD) !== undefined], view === 'yaml' ? [text, false] : [null, true]);
      await clickNamed(form, 'step:back');
      assert.deepEqual([barLines(page), focused(page), barButtons(page), inText()], [['Added: Tdd'], 'bar', ['Save', 'Undo all'], view === 'yaml' ? saved : null], view);
      await clickNamed(form, 'save');
      assert.equal(await ownText(site), saved);

      open();
      await clickNamed(form, REMOVE);
      assert.deepEqual([focused(page), inBar(page)[0], barLines(page), barButtons(page)], ['bar', 'Tdd is removed.', ['Removed: Tdd'], ['Bring it back', 'Save', 'Undo all']], view);
      await clickNamed(form, 'step:back');
      // The text is the saved one again: no bar, so the focus goes to the step, in YAML to the text.
      assert.deepEqual([barShown(page), view === 'yaml' ? focused(page) : focusedStep(page), inText()], view === 'yaml' ? [false, 'text', saved] : [false, 'tdd', null], view);

      open();
      await clickNamed(form, REMOVE);
      await clickNamed(form, 'undo');
      assert.deepEqual([barButtons(page), inText()], [['Bring them back'], view === 'yaml' ? saved : null], view);
      open();
      assert.equal(heading(page), 'Tdd');
      await clickNamed(form, REMOVE);
      await clickNamed(form, 'save');
      assert.deepEqual([await ownText(site), inBar(page), barButtons(page)], [text, ['Saved workflows/app.yaml.', 'Tdd is removed.'], ['Bring it back']], view);
      await clickNamed(form, 'step:back');
      assert.deepEqual([barLines(page), await ownText(site)], [['Added: Tdd'], text], view);
      await clickNamed(form, 'save');
      assert.deepEqual([await ownText(site), stepIn(await readOk(site), 'tdd').findings], [saved, 'fix'], view);
    });
  }
});

test('"Bring it back" ends with the next change, another workspace and the page left, and undoes nothing that somebody else wrote since; a removal that the checks refuse says why at its button; a step with another action that the file adds is removed too', async () => {
  await withSite(async (site) => {
    // Between tdd and the reviews no job runs another step: this one is off, and needs its place all the same.
    const text = withTdd(HEAD, '  - after: tdd\n    step:\n      id: polish\n      executor: claude\n      action: simplify\n      optional: true\n      enabled: false\n');
    await site.put(undefined, text);
    const form = await openForm(site);
    const { page } = form;
    select(page, 'tdd');
    await clickNamed(form, REMOVE);
    const note = (): string => root(page).querySelector('.ws-remove .fm-note')!.textContent;
    assert.match(note(), /^Not removed\. .*Unknown step\.$/);
    assert.deepEqual([heading(page), focused(page), barShown(page)], ['Tdd', REMOVE, false]);
    // Above another step's settings it names the step.
    named(page, REMOVE)!.click();
    select(page, 'fix');
    await form.settle();
    assert.match(settingsPart(page).querySelector('.fm-note')!.textContent, /^Tdd: Not removed\. .*Unknown step\.$/);

    select(page, 'polish');
    await clickNamed(form, 'step:remove:polish');
    assert.deepEqual([inBar(page)[0], barLines(page)], ['Polish is removed.', ['Removed: Polish']]);
    // The next removal has the record.
    select(page, 'tdd');
    await clickNamed(form, REMOVE);
    assert.deepEqual([inBar(page)[0], barLines(page)], ['Tdd is removed.', ['Removed: Tdd', 'Removed: Polish']]);
    await clickNamed(form, 'step:back');
    assert.deepEqual(barLines(page), ['Removed: Polish']);
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), withTdd(HEAD));
  });
  await withSite(async (site) => {
    const form = await openForm(site);
    const { page } = form;
    const removed = async (text = withTdd(HEAD)): Promise<void> => {
      await site.put(undefined, text);
      page.location.hash = '#workflow/tdd';
      page.window.dispatch('hashchange');
      await form.settle();
      await clickNamed(form, REMOVE);
      await clickNamed(form, 'save');
      assert.deepEqual(barButtons(page), ['Bring it back']);
    };
    // What somebody writes meanwhile below the step's place, or above it, stays, also where the step's
    // lines were the last of the file or the first, and where a value above or below them has changed.
    const [effort, first] = ['steps:\n  implement:\n    effort: medium\n  fix:\n    effort: low\n', withTdd('')];
    for (const [text, now, back] of [
      [withTdd(HEAD), `${HEAD}# by hand\n`, `${withTdd(HEAD)}# by hand\n`],
      [`${withTdd(HEAD)}# end\n`, `# by hand\n${HEAD}# end\n`, `# by hand\n${withTdd(HEAD)}# end\n`],
      [withTdd(HEAD), `# by hand\n${HEAD}`, `# by hand\n${withTdd(HEAD)}`],
      // A file without a line end at its end, and one that somebody's editor gave it.
      [withTdd(HEAD).trimEnd(), `# by hand\n${HEAD.trimEnd()}`, `# by hand\n${withTdd(HEAD).trimEnd()}`],
      [withTdd(HEAD).trimEnd(), `# by hand\n${HEAD}`, `# by hand\n${withTdd(HEAD)}`],
      [withTdd(HEAD).trimEnd(), `${HEAD}# by hand\n`, `${withTdd(HEAD)}# by hand\n`],
      [withTdd(`${HEAD}${effort}`), `# by hand\n${HEAD}${effort.replace('medium', 'high')}`, withTdd(`# by hand\n${HEAD}${effort.replace('medium', 'high')}`)],
      [`${first}${HEAD}`, `# by hand\n${HEAD}`, `# by hand\n${first}${HEAD}`],
      [`${first}${HEAD}${effort}`, `${HEAD}${effort.replace('medium', 'high')}`, `${first}${HEAD}${effort.replace('medium', 'high')}`],
    ] as const) {
      await removed(text);
      await site.put(undefined, now);
      await clickNamed(form, 'step:back');
      assert.deepEqual([barLines(page), await ownText(site)], [['Added: Tdd'], now]);
      await clickNamed(form, 'save');
      assert.equal(await ownText(site), back);
      page.$('open-board').click();
    }
    await removed();
    await site.put(undefined, `# by hand\n${HEAD}# by hand\n`);
    await clickNamed(form, 'step:back');
    assert.deepEqual([inBar(page), focused(page), await ownText(site)], [['Tdd is removed.', 'Not brought back. The file has another text since the step was removed.'], 'bar', `# by hand\n${HEAD}# by hand\n`]);
    page.$('open-board').click();
    await removed();
    await choose(form, IMPLEMENT_EFFORT, 'max');
    assert.deepEqual(barButtons(page), ['Save', 'Undo all']);
    await clickNamed(form, 'undo');
    page.$('open-board').click();
    await removed();
    enter(page, 'beta');
    await form.settle();
    enter(page, 'app');
    await form.settle();
    assert.equal(barShown(page), false);
    await site.put(undefined, withTdd(HEAD));
    page.$('open-board').click();
    await removed();
    page.$('open-board').click();
    page.location.hash = '#workflow';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.equal(barShown(page), false);
  }, { others: ['beta'] });
});

test('a step of the shared file in a workspace: no "Remove this step", but where it is removed; its values are set for the workspace alone, and "Add a step" stands behind it', async () => {
  await withSite(async (site) => {
    const shared = withTdd(HEAD);
    await site.put(shared);
    const form = await openForm(site, '#workflow/tdd');
    const { page } = form;
    assert.deepEqual([heading(page), named(page, ADD) !== undefined, named(page, REMOVE)], ['Tdd', true, undefined]);
    assert.ok(panel(page).endsWith('This step comes from workflows/_shared.yaml, so it is removed there.'), panel(page));
    await pick(form, FINDINGS, 'comments');
    assert.deepEqual(barLines(page), ['Tdd, What it finds: goes to a fix · the factory\'s own → stays as comments · set for this workspace']);
    await pick(form, 'steps.tdd.enabled', 'false');
    await clickNamed(form, 'save');
    assert.deepEqual([await ownText(site), await textIn(site, '_shared')], [`${EXTENDS_SHARED}steps:\n  tdd:\n    findings: comments\n    enabled: false\n`, shared]);
    assert.ok(panel(page).endsWith('so it is removed there.'));
  });
});

test('All workspaces: a step added, saved and removed again in the shared file alone; a removal is refused by the name of the workspace whose file names the step, and one more is added also where a workspace has such a step of its own', async () => {
  await withSite(async (site) => {
    await site.put(HEAD);
    const form = await openForm(site, '#workflow?ws=_shared');
    const { page } = form;
    await addStep(form);
    assert.deepEqual([heading(page), barLines(page)], ['Tdd', ['Added: Tdd']]);
    await clickNamed(form, 'save');
    assert.deepEqual([await textIn(site, '_shared'), await ownText(site)], [withTdd(HEAD), null]);
    assert.equal(stepIn(await readOk(site), 'tdd').added_in, 'shared');

    await writeFile(site.path('beta'), `${EXTENDS_SHARED}steps:\n  tdd: { findings: comments }\n`);
    await clickNamed(form, REMOVE);
    const REFUSED = 'beta would not pass its checks (workflows/beta.yaml, line 4): Unknown template step.';
    assert.deepEqual([root(page).querySelector('.ws-remove .fm-note')!.textContent, focused(page), barLines(page)], [`Not removed. ${REFUSED}`, REMOVE, []]);
    await writeFile(site.path('beta'), EXTENDS_SHARED);
    await clickNamed(form, REMOVE);
    assert.deepEqual([barLines(page), named(page, ADD) !== undefined], [['Removed: Tdd'], true]);
    await clickNamed(form, 'save');
    assert.equal(await textIn(site, '_shared'), HEAD);

    // Beside a reader of beta's own the shared file's is a second one, and it stands first there.
    await writeFile(site.path('beta'), withTdd(EXTENDS_SHARED));
    await addStep(form, 'grilling');
    assert.deepEqual([heading(page), barLines(page)], ['Grilling', ['Added: Grilling']]);
    await clickNamed(form, 'save');
    const { selection } = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=beta', site.dashboard.url))).body) as { selection: Ok };
    const beta = selection.nodes.map(({ id }) => id);
    assert.deepEqual(beta.slice(beta.indexOf('implement'), beta.indexOf('fix') + 1), ['implement', 'grilling', 'tdd', 'fix']);
    assert.deepEqual(selection.own_step_places?.at(-1), { side: 'after', anchor: 'implement', row: 'tdd' }, 'one more reader can still stand after Implement');
  }, { others: ['beta'] });
});

// The entry the page writes for a step by which Claude reads the Task before Implement.
const readsTask = (skill: string, id = skill): string => readsBy(skill, id).replace('after:', 'before:');

test('a step before Implement in the settings for all workspaces and in one of them: added last in the list with the comments beside it kept, set, changed for the workspace alone, removed and brought back before and after a Save; who has a value of its own is said', async () => {
  await withSite(async (site) => {
    const there = `# ours\n${HEAD}insert_before: # first of all\n  # looks around\n${readsTask('grilling')}  # until here\n# the end\n`;
    await site.put(there);
    const form = await openForm(site, '#workflow?ws=_shared');
    const { page } = form;
    await addStep(form, 'tdd', ADD_BEFORE);
    assert.deepEqual([heading(page), focused(page), offered(page, FINDINGS), barLines(page)], ['Tdd', `fm:${FINDINGS}=comments`, ['Goes to the first prompt*', 'A comment asking for a change stops the job'], ['Added: Tdd']]);
    assert.equal(purposeOf(page), 'Claude Claude reads the Task and the code by the skill tdd. Its summary and comments go to the Implementer with the first prompt.');
    await pick(form, FINDINGS, 'fail');
    await clickNamed(form, 'save');
    const both = there.replace('  # until here\n', `${readsTask('tdd')}      findings: fail\n  # until here\n`);
    assert.deepEqual([await textIn(site, '_shared'), await ownText(site)], [both, null]);

    // In a workspace its values are its own, under steps. The step itself is removed in the shared file.
    const mine = await openForm(site, '#workflow/tdd');
    assert.deepEqual([heading(mine.page), named(mine.page, REMOVE), backOf(mine.page, FINDINGS)], ['Tdd', undefined, undefined]);
    await pick(mine, FINDINGS, 'comments');
    await pick(mine, 'steps.tdd.enabled', 'false');
    assert.deepEqual(barLines(mine.page), ['Tdd, Enabled: on · the factory\'s own → off · set for this workspace', 'Tdd, What it finds: a comment asking for a change stops the job · from the shared settings → goes to the first prompt · set for this workspace']);
    await clickNamed(mine, 'save');
    assert.deepEqual([await ownText(site), await textIn(site, '_shared')], [`${EXTENDS_SHARED}steps:\n  tdd:\n    findings: comments\n    enabled: false\n`, both]);

    // The shared page names the workspace, and refuses to take out a step that its file sets.
    const again = await openForm(site, '#workflow?ws=_shared&step=tdd');
    assert.match(root(again.page).querySelector(`[data-wf="row:${FINDINGS}"]`)!.textContent, /app has its own value\./);
    await clickNamed(again, REMOVE);
    assert.equal(root(again.page).querySelector('.ws-remove .fm-note')!.textContent, 'Not removed. app would not pass its checks (workflows/app.yaml, line 4): Unknown template step.');
    await site.put(both, EXTENDS_SHARED);
    await clickNamed(again, REMOVE);
    await clickNamed(again, 'step:back');
    assert.equal(barShown(again.page), false);
    select(again.page, 'tdd');
    await clickNamed(again, REMOVE);
    await clickNamed(again, 'save');
    assert.equal(await textIn(site, '_shared'), there);
    await clickNamed(again, 'step:back');
    await clickNamed(again, 'save');
    assert.equal(await textIn(site, '_shared'), both);
  });
});

// ---------- The steps that read a plan ----------

// An entry that adds a step by which Claude reads the plan beside the plan check; more: more of it.
const readsPlan = (id: string, skill: string, more = ''): string => `  - after: task_check\n    step:\n      id: ${id}\n      executor: claude\n      action: skill\n      skills: [${skill}]\n${more}`;
// The shared file's step has a model and no effort, and leaves its findings as comments; the
// workspace's own has a switch alone. The plan check's Claude has a model of the workspace's and an
// effort of the shared file.
const PLAN_SHARED = `${HEAD}planning:\n  task_check:\n    claude:\n      effort: medium\ninsert_after:\n${readsPlan('plan_words', 'tdd', '      model: claude-opus-5-6\n      findings: comments\n')}`;
const PLAN_OWN = `# app's own\n${EXTENDS_SHARED}planning:\n  task_check:\n    claude:\n      model: claude-sonnet-5-5\ninsert_after:\n${readsPlan('plan_security', 'grilling', '      optional: true # its switch\n')}# the end\n`;
const originOf = (page: Page): string => root(page).querySelector('.wf-origin')!.textContent;
const backOf = (page: Page, at: string): string | undefined => partOfRow(page, at, 'back')?.textContent;

test('the steps that read the plan: the shared file\'s and the workspace\'s own, each with its values, who set them and the file that adds it; what a step leaves out is the plan check\'s, also as a draft changes that, which the bar says once', async () => {
  await withSite(async (site) => {
    await site.put(PLAN_SHARED, PLAN_OWN);
    const saved = (await readOk(site)).planning!;
    assert.deepEqual(saved.steps!.map((step) => [step.id, step.parent, step.added_in, ...own(step), step.action_settings, step.launch_settings]), [
      ['plan_words', 'task_check', 'shared', 'claude-opus-5-6', 'step', 'shared', 'medium', 'task_check', null, [], null],
      ['plan_security', 'task_check', 'overlay', 'claude-sonnet-5-5', 'task_check', null, 'medium', 'task_check', null, [], null],
    ]);
    const form = await openForm(site);
    const { page } = form;
    assert.deepEqual(details(page, 'plan_words'), {
      Model: 'Opus 5.6 · from the shared settings', Effort: 'medium · as the plan check', Skills: 'tdd · from the shared settings', 'What it finds': 'stays as comments · from the shared settings', Enabled: 'on · the factory\'s own',
    });
    assert.equal(originOf(page), 'Added in Shared settings');
    const mine = { Skills: 'grilling · set for this workspace', 'What it finds': 'fixed before the start · the factory\'s own', Optional: 'yes: a workspace may turn it off', Enabled: 'on · the factory\'s own' };
    assert.deepEqual(details(page, 'plan_security'), { Model: 'Sonnet 5.5 · as the plan check', Effort: 'medium · as the plan check', ...mine });
    assert.equal(originOf(page), 'Added in Classic in app');

    // The plan check's own values, changed in the draft: those of the steps without one follow.
    await choose(form, 'planning.task_check.claude.model', 'claude-opus-5-6');
    await choose(form, 'planning.task_check.claude.effort', 'max');
    assert.deepEqual(details(page, 'plan_security'), { Model: 'Opus 5.6 · as the plan check', Effort: 'max · as the plan check', ...mine });
    assert.deepEqual([details(page, 'plan_words').Model, details(page, 'plan_words').Effort], ['Opus 5.6 · from the shared settings', 'max · as the plan check']);
    assert.deepEqual(['plan_security', 'plan_words'].map((id) => ['model', 'effort'].map((field) => onRail(page, `steps.${id}.${field}`))), [
      ['Model Opus 5.6 not saved', 'Effort max not saved'], ['Model Opus 5.6', 'Effort max not saved'],
    ]);
    assert.deepEqual(barLines(page), [
      'Plan check, Claude model: Sonnet 5.5 · set for this workspace → Opus 5.6 · set for this workspace', 'Plan check, Claude effort: medium · from the shared settings → max · set for this workspace',
    ]);
    // A value of its own is given back to the draft's.
    await choose(form, 'steps.plan_security.effort', 'low');
    assert.equal(backOf(page, 'steps.plan_security.effort'), 'Use the plan check\'s value: max');
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), PLAN_OWN.replace('model: claude-sonnet-5-5\n', 'model: claude-opus-5-6\n      effort: max\n').replace('# its switch\n', '# its switch\n      effort: low\n'));
    assert.equal(await textIn(site, '_shared'), PLAN_SHARED);
  });
});

test('the steps that read the plan: a model, an effort and what becomes of the findings chosen on the page change that step\'s lines alone, in the file that is shown; each given back leaves the shared file\'s value where that has one, else the plan check\'s', async () => {
  await withSite(async (site) => {
    await site.put(PLAN_SHARED, PLAN_OWN);
    const form = await openForm(site);
    const { page } = form;
    const at = (id: string, field: string): string => `steps.${id}.${field}`;
    // The names in use are offered, the one that only the shared file's step has among them.
    select(page, 'plan_security');
    assert.deepEqual(offered(page, at('plan_security', 'model')), ['Opus 5.6 claude-opus-5-6', 'Sonnet 5.5 claude-sonnet-5-5*']);
    await choose(form, at('plan_security', 'model'), 'claude-opus-5-6');
    await choose(form, at('plan_security', 'effort'), 'high');
    await choose(form, at('plan_security', 'findings'), 'comments');
    assert.deepEqual(barLines(page), [
      'Plan security, Model: Sonnet 5.5 · as the plan check → Opus 5.6 · set for this workspace', 'Plan security, Effort: medium · as the plan check → high · set for this workspace',
      'Plan security, What it finds: fixed before the start · the factory\'s own → stays as comments · set for this workspace',
    ]);
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), PLAN_OWN.replace('# its switch\n', '# its switch\n      model: claude-opus-5-6\n      effort: high\n      findings: comments\n'));
    select(page, 'plan_security');
    assert.equal(root(page).querySelector('.wf-purpose')!.textContent, 'Claude Claude reads the plan by the skill grilling. Its comments stay on the ticket\'s page.');
    assert.deepEqual(['model', 'effort', 'findings'].map((field) => backOf(page, at('plan_security', field))), ['Use the plan check\'s value: Sonnet 5.5', 'Use the plan check\'s value: medium', 'Use the factory\'s value: fixed before the start']);
    for (const field of ['model', 'effort', 'findings']) {
      await clickNamed(form, `fm:${at('plan_security', field)}:back`);
    }
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), PLAN_OWN);

    // The shared file's step: the workspace's values stand under steps, and what they are given back to.
    await choose(form, at('plan_words', 'model'), 'claude-sonnet-5-5');
    await choose(form, at('plan_words', 'effort'), 'low');
    await choose(form, at('plan_words', 'findings'), 'fix');
    assert.deepEqual(['model', 'effort', 'findings'].map((field) => backOf(page, at('plan_words', field))), ['Use the shared value: Opus 5.6', 'Use the plan check\'s value: medium', 'Use the shared value: stays as comments']);
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), `${PLAN_OWN}steps:\n  plan_words:\n    model: claude-sonnet-5-5\n    effort: low\n    findings: fix\n`);
    for (const field of ['model', 'effort', 'findings']) {
      await clickNamed(form, `fm:${at('plan_words', field)}:back`);
    }
    assert.deepEqual([valueOf(rows(page).Model!), valueOf(rows(page).Effort!), valueOf(rows(page)['What it finds']!)], ['Opus 5.6 · from the shared settings', 'medium · as the plan check', 'stays as comments · from the shared settings']);
    await clickNamed(form, 'save');
    assert.deepEqual([await ownText(site), await textIn(site, '_shared')], [PLAN_OWN, PLAN_SHARED]);

    // For all workspaces the entry itself changes, and nothing in the workspace's file; the value that
    // holds without the line takes it out.
    const all = await openForm(site, '#workflow?ws=_shared');
    await choose(all, at('plan_words', 'effort'), 'max');
    await choose(all, at('plan_words', 'findings'), 'fix');
    assert.deepEqual(barLines(all.page), [
      'Plan words, Effort: medium · as the plan check → max · set for all workspaces. Changes 1 of 1 workspace: app.',
      'Plan words, What it finds: stays as comments · set for all workspaces → fixed before the start · the factory\'s own. Changes 1 of 1 workspace: app.',
    ]);
    await clickNamed(all, 'save');
    assert.deepEqual([await textIn(site, '_shared'), await ownText(site)], [PLAN_SHARED.replace('      findings: comments\n', '      effort: max\n'), PLAN_OWN]);
  });
});

test('the steps that read the plan: a null of a step\'s own has the plan check\'s value; the bar says it when the null is given back and when it is typed, and only the plan check\'s own line while the null stays', async () => {
  await withSite(async (site) => {
    const nulls = PLAN_OWN.replace('# its switch\n', '# its switch\n      model: null\n      effort: null\n');
    await site.put(PLAN_SHARED, nulls);
    const [MODEL, EFFORT] = ['steps.plan_security.model', 'steps.plan_security.effort'];
    const form = await openForm(site, '#workflow/plan_security');
    const { page } = form;
    assert.deepEqual([onRail(page, MODEL), onRail(page, EFFORT)], ['Model Sonnet 5.5 only here', 'Effort medium only here']);
    assert.deepEqual([valueOf(rows(page).Model!), valueOf(rows(page).Effort!)], ['Sonnet 5.5 · as the plan check', 'medium · as the plan check']);
    assert.deepEqual([backOf(page, MODEL), backOf(page, EFFORT)], ['Use the plan check\'s value: Sonnet 5.5', 'Use the plan check\'s value: medium']);

    // The plan check's value changes under a null that stays: its own line says it.
    await choose(form, 'planning.task_check.claude.effort', 'max');
    const checkLine = 'Plan check, Claude effort: medium · from the shared settings → max · set for this workspace';
    assert.deepEqual([barLines(page), onRail(page, EFFORT)], [[checkLine], 'Effort max only here, not saved']);
    await clickNamed(form, 'undo');

    select(page, 'plan_security');
    await clickNamed(form, `fm:${MODEL}:back`);
    const modelLine = 'Plan security, Model: Sonnet 5.5 · as the plan check, as this workspace\'s file says → Sonnet 5.5 · as the plan check';
    assert.deepEqual([barLines(page), onRail(page, MODEL), backOf(page, MODEL)], [[modelLine], 'Model Sonnet 5.5 not saved', undefined]);
    await clickNamed(form, `fm:${EFFORT}:back`);
    assert.deepEqual(barLines(page), [modelLine, 'Plan security, Effort: medium · as the plan check, as this workspace\'s file says → medium · as the plan check']);
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), PLAN_OWN);

    // The other way round, typed in the YAML view.
    await openYaml(form);
    await writeChecked(form, nulls);
    assert.deepEqual(barLines(page), [
      'Plan security, Model: Sonnet 5.5 · as the plan check → Sonnet 5.5 · as the plan check, as this workspace\'s file says', 'Plan security, Effort: medium · as the plan check → medium · as the plan check, as this workspace\'s file says',
    ]);
  });
});

test('the steps that read the plan: a name that is not shown is known as the plan check\'s where a step takes it from there, and typed at a step with another one it gives that one back', async () => {
  await withSite(async (site) => {
    const [HIDDEN, OTHER] = ['provider/team/model', 'provider/team/other'];
    const text = PLAN_OWN.replace('claude-sonnet-5-5', HIDDEN);
    await site.put(HEAD, text.replace('# its switch\n', `# its switch\n      model: ${OTHER}\n`));
    const { choices } = await readOk(site);
    const [check, reads] = [choices!['planning.task_check.claude.model']!, choices!['steps.plan_security.model']!];
    assert.deepEqual([typeof check.mark, reads.own, reads.below.from, reads.below_mark === check.mark, reads.mark !== undefined && reads.mark !== check.mark], ['string', true, 'task_check', true, true]);
    assert.ok(!JSON.stringify(choices).includes('provider/team'));
    const form = await openForm(site, '#workflow/plan_security');
    type(form.page, 'steps.plan_security.model', HIDDEN);
    await clickNamed(form, 'fm:steps.plan_security.model:use');
    await clickNamed(form, 'save');
    assert.equal(await ownText(site), text);
    const after = (await readOk(site)).choices!['steps.plan_security.model']!;
    assert.deepEqual([after.own, after.mark, after.below_mark], [false, check.mark, check.mark]);
  });
});

// ---------- After the job ----------

const message = (id: string, to: string, text: string): string => `  - after: merge\n    step:\n      id: ${id}\n      executor: builtin\n      action: message\n      to: ${to}\n      text: "${text}"\n`;
const TELL_BOSS = message('tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.');
const TELL_TEAM = message('tell_team', 'SF_TEAM_SECRET', '<{link}|{ticket}> is merged: {title}');
const TELLS = `${HEAD}insert_after:\n${TELL_BOSS}${TELL_TEAM}`;
const afterJob = (page: Page): Array<[string, string | undefined]> => root(page).querySelectorAll('.wp-band').at(-1)!.querySelectorAll('li.wp-stage').map((row) => [row.dataset.wfrow!, row.querySelector('.wp-offtag')?.textContent]);
const factoryMerges = (selection: Ok): boolean => selection.landing!.stages.find(({ id }) => id === 'merge')!.executors.some(({ kind }) => kind === 'builtin');

test('after the job: the stages and the workspace\'s messages in the answer, with who merges, whether a check command is set and whether the settings files have an https address under each name now; the address itself stands in no answer and on no page', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'sf-shared-page-env-'));
  const saved = process.env.SF_ENV_FILE;
  t.after(async () => {
    if (saved === undefined) {
      delete process.env.SF_ENV_FILE;
    } else {
      process.env.SF_ENV_FILE = saved;
    }
    await rm(folder, { recursive: true, force: true });
  });
  process.env.SF_ENV_FILE = join(folder, 'secrets.env');
  const environment = (...lines: string[]): Promise<void> => writeFile(join(folder, 'secrets.env'), lines.map((line) => `${line}\n`).join(''));
  const team = 'SF_TEAM_SECRET=https://hooks.sentinel-host.example/services/T0SENTINEL/part-of-it';
  const whole = async ({ dashboard }: Site, workspace = 'app') => {
    const { body } = await fetchRaw(new URL(`api/workflows?workspace=${workspace}`, dashboard.url));
    return { body, payload: JSON.parse(body) };
  };

  await withSite(async (site) => {
    await site.put(undefined, TELLS);
    await environment(team, 'SF_BOSS_SECRET=http://boss.sentinel-host.example/T0SENTINEL', 'SF_OTHER_SECRET=https://sentinel-host.example/other');
    // An archived run of app whose message to the team went out, and whose other one is not in the file.
    const run = { ...pushedJob('APP-12', 'APP-12-x', 'a'.repeat(40)), created_at: '2026-11-04T10:00:00.000Z' };
    const kept = join(site.config.stateDir, 'jobs', 'app', 'APP-12.20261104T130000Z');
    await mkdir(kept, { recursive: true });
    await writeFile(join(kept, 'job.json'), JSON.stringify(run));
    const result = { attempts: 1, attempted_at: '2026-11-04T12:20:00.000Z', status: 'sent', reason: null };
    await writeFile(join(kept, 'landing-messages.json'), JSON.stringify({ version: 1, created_at: run.created_at, messages: ['tell_team', 'tell_all'].map((step) => ({ step, to: 'SF_TEAM_SECRET', text: 'APP-12 is merged', ...result })) }));
    const { body, payload } = await whole(site);
    assert.deepEqual(payload.last_messages, { tell_boss: [], tell_team: [{ ticket: 'APP-12', run: run.created_at, step: 'tell_team', next_at: null, ...result }] });
    const landing = payload.selection.landing as NonNullable<Ok['landing']>;
    assert.deepEqual([landing.note, landing.stages.map(({ id }) => id)], ['after the job, the change waits for its merge', ['merge_check', 'merge', 'archive']]);
    const values = { ticket: 'APP-12', title: 'Greet the whole world', link: 'https://git.example/app/12' };
    assert.deepEqual(landing.messages, [['tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.'], ['tell_team', 'SF_TEAM_SECRET', '<{link}|{ticket}> is merged: {title}']].map(([id, to, text]) => ({ id, to, text, sample: finishedText(text!, values), added_in: 'overlay' })));
    assert.equal(landing.messages[1]!.sample, '<https://git.example/app/12|APP-12> is merged: Greet the whole world');
    // Only the names of the messages, not another one of the file's.
    assert.deepEqual(payload.addresses, { SF_BOSS_SECRET: false, SF_TEAM_SECRET: true });
    // Who merges and the command are the workspace's: the user alone, and set.
    assert.equal(factoryMerges(payload.selection), false);
    const setting = (name: string) => payload.selection.settings.find((row: { name: string }) => row.name === name);
    assert.deepEqual(['auto_land', 'test_command'].map(setting), [{ name: 'auto_land', value: false, source: 'default' }, { name: 'test_command', value: 'set', source: 'workspaces.json' }]);

    const form = await openForm(site, '#workflow/tell_boss');
    const { page } = form;
    assert.deepEqual(afterJob(page), [['merge_check', undefined], ['merge', undefined], ['tell_boss', 'no address'], ['tell_team', undefined], ['archive', undefined]]);
    assert.ok(panel(page).includes('There is no https address under SF_BOSS_SECRET.'), panel(page));
    select(page, 'tell_team');
    assert.ok(panel(page).includes('a line of secrets.env or machine.envThe address is set.Last messagesAPP-12 · sent '), panel(page));
    // Its link leads to the run that the archived run's own read opens.
    const [link] = root(page).querySelectorAll('.wf-inspector a').filter((node) => node.textContent === 'APP-12');
    assert.equal(link!.href, `#archive/app/APP-12/${encodeURIComponent(run.created_at)}/mr`);
    const opened = JSON.parse((await fetchRaw(new URL(`api/jobs/app/APP-12/archived-mr?run=${encodeURIComponent(run.created_at)}`, site.dashboard.url))).body);
    assert.deepEqual([opened.ticket, opened.created_at, opened.messages.map(({ step, status }: { step: string; status: string }) => [step, status])], ['APP-12', run.created_at, [['tell_team', 'sent'], ['tell_all', 'sent']]]);
    const pages = [root(page).textContent];

    // A message that is not saved: its row and its details, and not a word on its address or on results.
    await openYaml(form);
    const draft = `${TELLS}${message('tell_ops', 'SF_OTHER_SECRET', 'Merged: {title}')}`;
    await writeChecked(form, draft);
    cursorTo(page, draft.split('\n').findIndex((line) => line.includes('SF_OTHER_SECRET')) + 1);
    const details = 'the address in SF_OTHER_SECRET, a line of secrets.env or machine.envA message that does not get through';
    assert.deepEqual([heading(page), panel(page).includes(details)], ['Tell ops', true], panel(page));
    named(page, 'steps')!.click();
    await form.settle();
    assert.deepEqual(afterJob(page).slice(2, 5), [['tell_boss', 'no address'], ['tell_team', undefined], ['tell_ops', undefined]]);
    select(page, 'tell_ops');
    assert.deepEqual([heading(page), panel(page).includes(details), panel(page).includes('Merged: Greet the whole world')], ['Tell ops', true, true]);
    pages.push(root(page).textContent);

    // The check of a text and the file's read share the projection.
    const answers = [body, (await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body, (await post(site, `${OVERLAY_API}/validate`, { content: draft })).text];
    for (const text of [...answers, ...pages]) {
      assert.doesNotMatch(text, /sentinel|part-of-it|hooks\.|npm run secret-check/i);
    }

    // Read anew each time: the line gone, a file that is not there, and the same name twice.
    await environment(team);
    assert.deepEqual((await whole(site)).payload.addresses, { SF_BOSS_SECRET: false, SF_TEAM_SECRET: true });
    await rm(join(folder, 'secrets.env'));
    assert.deepEqual((await whole(site)).payload.addresses, { SF_BOSS_SECRET: false, SF_TEAM_SECRET: false });
    await environment(team);
    await site.put(undefined, `${HEAD}insert_after:\n${TELL_TEAM}${message('tell_all', 'SF_TEAM_SECRET', 'Merged.')}`);
    assert.deepEqual((await whole(site)).payload.addresses, { SF_TEAM_SECRET: true });

    // Without a message, for all workspaces and for a file that is not valid there are no such fields.
    const without = async (workspace: string): Promise<unknown[]> => {
      const { payload: { addresses, last_messages: last, selection } } = await whole(site, workspace);
      return [addresses, last, selection.state, selection.landing?.messages];
    };
    assert.deepEqual(await without('_shared'), [undefined, undefined, 'ok', []]);
    await site.put(undefined, `${TELLS}nope: 1\n`);
    assert.deepEqual(await without('app'), [undefined, undefined, 'invalid', undefined]);
    await site.put(undefined, HEAD);
    assert.deepEqual(await without('app'), [undefined, undefined, 'ok', []]);
    // For all workspaces the factory may merge, and what it goes by is each one's own.
    const all = (await whole(site, '_shared')).payload.selection as Ok;
    assert.deepEqual([factoryMerges(all), all.settings.find(({ name }) => name === 'auto_land')], [true, { name: 'auto_land', value: null, source: 'workspaces.json' }]);
  }, { entry: { test_command: 'npm run secret-check' } });

  // The one workspace that may have the factory merge (src/registry.ts), with that on and off.
  await withSite(async (site) => {
    const config = join(site.path('app'), '..', '..');
    for (const on of [true, false]) {
      const registry = await loadRegistry(config);
      await saveRegistry({ workspaces: { ...registry.workspaces, 'software-factory': { ...registry.workspaces['software-factory']!, auto_land: on } } }, config);
      const { selection } = (await whole(site, 'software-factory')).payload as { selection: Ok };
      assert.deepEqual([factoryMerges(selection), ...['auto_land', 'test_command'].map((name) => selection.settings.find((row) => row.name === name)!.value)], [on, on, 'not set']);
      const page = await shownPage(site, '#workflow/software-factory:after_job:merge');
      const row = root(page).querySelectorAll('li.wp-stage').find((node) => node.dataset.wfrow === 'merge')!;
      assert.deepEqual([heading(page), row.querySelectorAll('.wp-tag').map((tag) => tag.textContent), row.querySelector('.wp-dot')!.className], ['Merge', on ? ['You', 'Factory'] : ['You'], 'wp-dot wp-ring wp-a-you']);
      assert.deepEqual(details(page, 'after_job:merge'), { 'The factory merges by itself': `${on ? 'yes' : 'no'} (auto_land, workspaces.json)` });
    }
  }, { others: ['software-factory'] });
});

test('in a real browser: the address of a message brings its whole row into view at the capture\'s size, with the heading of the part after the job and the other message above it, in light and in dark', { skip: chromeSkip, timeout: 120_000 }, async (t) => {
  // An environment file of its own, with the address of one message and without the other's.
  const folder = await mkdtemp(join(tmpdir(), 'sf-shared-page-env-'));
  const saved = process.env.SF_ENV_FILE;
  t.after(async () => {
    if (saved === undefined) {
      delete process.env.SF_ENV_FILE;
    } else {
      process.env.SF_ENV_FILE = saved;
    }
    await rm(folder, { recursive: true, force: true });
  });
  process.env.SF_ENV_FILE = join(folder, 'secrets.env');
  await writeFile(join(folder, 'secrets.env'), 'SF_TEAM_SECRET=https://hooks.example/team\n');

  await withSite(async (site) => {
    await site.put(undefined, TELLS);
    const browser = await openChrome();
    try {
      for (const colorScheme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme });
        await page.goto(new URL('#workflow/tell_team', site.dashboard.url).href);
        await page.locator('#workflow .wf-inspector .wl-text').first().waitFor();
        const seen = await page.locator('#workflow .form2').evaluate((form) => {
          const box = form.getBoundingClientRect();
          const band = form.querySelector('.wp-band[aria-label="After the job"]')!;
          // A pixel's part may stand over the edge.
          return [band.firstElementChild!, ...['tell_boss', 'tell_team'].map((id) => band.querySelector(`[data-wfrow="${id}"]`)!)].map((node) => {
            const { top, bottom } = node.getBoundingClientRect();
            return top >= box.top - 1 && bottom <= Math.min(box.bottom, innerHeight) + 1;
          });
        });
        assert.deepEqual(seen, [true, true, true], colorScheme);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
});

test('the steps that read the plan: "Remove this step" and its way back, in a workspace\'s file and in the shared one, before the Save and after it; the shared file\'s step is removed there alone', async () => {
  for (const [hash, id, name, text, without] of [
    ['#workflow', 'plan_security', 'app', PLAN_OWN, `${PLAN_OWN.slice(0, PLAN_OWN.indexOf('insert_after:'))}# the end\n`],
    ['#workflow?ws=_shared', 'plan_words', '_shared', PLAN_SHARED, PLAN_SHARED.slice(0, PLAN_SHARED.indexOf('insert_after:'))],
  ] as const) {
    await withSite(async (site) => {
      await site.put(PLAN_SHARED, PLAN_OWN);
      const form = await openForm(site, hash);
      const { page } = form;
      const words = id === 'plan_security' ? 'Plan security' : 'Plan words';
      const remove = `step:remove:${id}`;
      select(page, id);
      await clickNamed(form, remove);
      assert.deepEqual([focused(page), inBar(page)[0], barLines(page), barButtons(page)], ['bar', `${words} is removed.`, [`Removed: ${words}`], ['Bring it back', 'Save', 'Undo all']]);
      assert.equal(onRail(page, `steps.${id}.model`), undefined);
      await clickNamed(form, 'step:back');
      assert.deepEqual([barShown(page), focusedStep(page), onRail(page, `steps.${id}.model`) !== undefined], [false, id, true]);

      select(page, id);
      await clickNamed(form, remove);
      await clickNamed(form, 'save');
      assert.equal(await textIn(site, name), without);
      await clickNamed(form, 'step:back');
      assert.deepEqual(barLines(page), [`Added: ${words}`]);
      await clickNamed(form, 'save');
      assert.deepEqual([await textIn(site, '_shared'), await ownText(site)], [PLAN_SHARED, PLAN_OWN]);
      assert.equal(await textIn(site, name), text);
      if (name === 'app') {
        select(page, 'plan_words');
        assert.equal(named(page, 'step:remove:plan_words'), undefined);
        assert.ok(panel(page).endsWith('This step comes from workflows/_shared.yaml, so it is removed there.'), panel(page));
      }
    });
  }
});

// ---------- The comparison of the workspaces ----------

const COMPARE = '#workflow?view=compare';
const cell = (name: string, at: string): string => `cell:${name}:${at}`;
// The comparison's columns by their heads, and what a row has in each: a value with the words after it, or
// why there is none.
const heads = (page: Page): string[] => root(page).querySelectorAll('.cw-table thead th').slice(1).map((node) => node.textContent);
const across = (page: Page, at: string): string[] => root(page).querySelectorAll('.cw-table tbody tr').find((row) => row.dataset.at === at)!.querySelectorAll('td')
  .map((node) => (node.querySelector('.cw-cell') ?? node.querySelector('.cw-lacks'))!.textContent);
const TDD_EFFORT = 'steps.tdd.effort';

test('the comparison over one shared file: each column has the words that the rail of its workspace has, and the steps stand in the rail\'s order; a step that one of them adds is in its column alone, with "What it finds"', async () => {
  await withSite(async (site) => {
    const shared = file('classic', { steps: { implement: { model: 'claude-opus-5-6[1m]', effort: 'high' }, simplify: { enabled: true } }, planning: { task_check: { executor: 'claude', claude: { effort: 'medium' } }, plan_revision: { enabled: true, rounds: 2 } } });
    await site.put(shared, `${PLAN_OWN.replace('# the end\n', '')}${readsBy('tdd')}steps:\n  implement:\n    effort: max\n`);
    await writeFile(site.path('beta'), file('shared', { steps: { simplify: { enabled: false }, claude_review: { model: 'a/b/c' } } }));
    const form = await openForm(site, COMPARE);
    const { page } = form;
    assert.deepEqual(heads(page), ['Shared settings', 'app', 'beta']);
    // What the table says of a value beside the rail's words: that it is the plan check's.
    const table = Object.fromEntries(['_shared', 'app', 'beta'].map((name) => [name, new Map(root(page).querySelectorAll('.cw-cell').filter((node) => node.dataset.wf!.startsWith(`cell:${name}:`))
      .map((node) => [node.dataset.wf!.slice(`cell:${name}:`.length), node.textContent.replace(' · as the plan check', '')]))]));
    const order = root(page).querySelectorAll('.cw-step').map((node) => node.textContent);
    assert.deepEqual(across(page, 'steps.implement.effort'), ['high', 'max only here', 'high']);
    assert.deepEqual([across(page, FINDINGS), across(page, 'steps.plan_security.model')], [['no such step', 'goes to a fix', 'no such step'], ['no such step', 'Sonnet 5.5 · as the plan check', 'no such step']]);
    await clickNamed(form, 'steps');
    for (const name of ['_shared', 'app', 'beta']) {
      enter(page, name);
      await form.settle();
      const onIt = root(page).all().filter((node) => node.dataset.wf?.startsWith('rail:') === true);
      assert.ok(onIt.length > 12, name);
      for (const node of onIt) {
        const at = node.dataset.wf!.slice('rail:'.length);
        // After the value's own name on the rail, "Model" or "Claude effort".
        assert.ok(table[name]!.has(at) && node.textContent.endsWith(` ${table[name]!.get(at)}`), `${name}, ${at}: ${node.textContent}, ${table[name]!.get(at)}`);
      }
      const names = root(page).querySelectorAll('.wp-railcard [data-wfstep] .wp-name, .wp-railcard [data-wfstep] .wp-cardname, .wp-railcard .wp-name[data-wfstep], .wp-railcard .wp-cardname[data-wfstep]').map((node) => node.textContent);
      assert.ok(names.length > 12, names.join(', '));
      const here = order.filter((step) => names.includes(step));
      assert.deepEqual(names.filter((step) => order.includes(step)), here, name);
    }
  }, { others: ['beta'] });
});

test('the comparison: a value chosen from a cell and saved changes one line of that workspace\'s file alone; the other\'s unsaved changes stay and are saved after it; a step removed in Steps leaves "no such step"', async () => {
  await withSite(async (site) => {
    const own = `# app's own\n${withTdd(EXTENDS_SHARED)}steps:\n  implement: # writes the code\n    effort: low # enough\n# the end\n`;
    await site.put(HEAD, own);
    await writeFile(site.path('beta'), over('medium'));
    const form = await openForm(site, COMPARE);
    const { page } = form;
    // Another step's value in beta, unsaved; then app's.
    await clickNamed(form, cell('beta', 'steps.fix.effort'));
    await pick(form, 'steps.fix.effort', 'high');
    await clickNamed(form, cell('app', IMPLEMENT_EFFORT));
    assert.deepEqual([heading(page), focused(page), barShown(page), heads(page)], ['app: Implement', `fm:${IMPLEMENT_EFFORT}=low`, false, ['Shared settings', 'app', 'beta · not saved']]);
    await pick(form, IMPLEMENT_EFFORT, 'max');
    assert.deepEqual([barLines(page), across(page, IMPLEMENT_EFFORT)], [['Implement, Effort: low · set for this workspace → max · set for this workspace'], ['Claude Code default', 'max only here, not saved', 'medium only here']]);
    assert.deepEqual([await ownText(site), await textIn(site, 'beta'), await textIn(site, '_shared')], [own, over('medium'), HEAD]);
    await clickNamed(form, 'save');
    assert.deepEqual([await ownText(site), await textIn(site, 'beta'), await textIn(site, '_shared')], [own.replace('effort: low', 'effort: max'), over('medium'), HEAD]);
    assert.deepEqual([heads(page), across(page, 'steps.fix.effort')], [['Shared settings', 'app', 'beta · not saved'], ['Claude Code default', 'Claude Code default', 'high only here, not saved']]);
    await clickNamed(form, cell('beta', 'steps.fix.effort'));
    assert.deepEqual(barLines(page), ['Fix, Effort: Claude Code default → high · set for this workspace']);
    await clickNamed(form, 'save');
    assert.deepEqual([await textIn(site, 'beta'), await ownText(site), heads(page)], [`${over('medium')}  fix:\n    effort: high\n`, own.replace('effort: low', 'effort: max'), ['Shared settings', 'app', 'beta']]);

    // A step has its way out in Steps, where the workspace of the cell shows.
    await clickNamed(form, cell('app', TDD_EFFORT));
    assert.deepEqual([heading(page), named(page, REMOVE)], ['app: Tdd', undefined]);
    await clickNamed(form, 'steps');
    assert.deepEqual([heading(page), pickers(page).value], ['Tdd', 'app']);
    await clickNamed(form, REMOVE);
    // Unsaved the column has the text's steps, and no other workspace has this one: its rows are gone.
    await clickNamed(form, 'compare');
    assert.deepEqual([heads(page), named(page, cell('app', TDD_EFFORT))], [['Shared settings', 'app · not saved', 'beta'], undefined]);
    await clickNamed(form, 'save');
    assert.equal((await ownText(site))!.includes('tdd'), false);
    await writeFile(site.path('beta'), withTdd(EXTENDS_SHARED));
    await clickNamed(form, 'steps');
    await clickNamed(form, 'compare');
    assert.deepEqual([heads(page), across(page, TDD_EFFORT)], [['Shared settings', 'app', 'beta'], ['no such step', 'no such step', 'high']]);
  }, { others: ['beta'] });
});

test('the comparison: a value chosen under "Shared settings" and saved shows in the column of the workspace that takes it, not in that of one with its own', async () => {
  await withSite(async (site) => {
    await site.put(COMMON, over('low'));
    await writeFile(site.path('beta'), EXTENDS_SHARED);
    const form = await openForm(site, COMPARE);
    const { page } = form;
    assert.deepEqual(across(page, IMPLEMENT_EFFORT), ['high', 'low only here', 'high']);
    await clickNamed(form, cell('_shared', IMPLEMENT_EFFORT));
    assert.equal(heading(page), 'All workspaces: Implement');
    await pick(form, IMPLEMENT_EFFORT, 'max');
    // Before the Save the others have what their files give.
    assert.deepEqual([heads(page), across(page, IMPLEMENT_EFFORT)], [['Shared settings · not saved', 'app', 'beta'], ['max not saved', 'low only here', 'high']]);
    await clickNamed(form, 'save');
    assert.deepEqual([await textIn(site, '_shared'), await ownText(site), await textIn(site, 'beta')], [COMMON.replace('effort: high', 'effort: max'), over('low'), EXTENDS_SHARED]);
    assert.deepEqual([heads(page), across(page, IMPLEMENT_EFFORT), heading(page)], [['Shared settings', 'app', 'beta'], ['max', 'low only here', 'max'], 'All workspaces: Implement']);
  }, { others: ['beta'] });
});
