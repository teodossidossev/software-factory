// The settings all workspaces share (workflows/_shared.yaml) on the Workflow page and in its editor:
// each value names the file that set it, in the answer and in the page's words (the planning values,
// a step's own model and effort, the limits of its session); the line above the YAML names the files that take part; a fault in
// the shared file is named with its line on the page, and before its message in Preview and Save,
// never quoted; the editor's first text extends the shared file wherever its entry exists. Then the
// form: a step's and the planning's model and effort, the switches, who checks a plan and the rounds
// chosen on the page, from the click to the file on the disk, with the sentences that say what a
// value takes away. Last, the entry "All workspaces", which shows and changes the shared file alone:
// who gets a value, the pair that leads there and back, unsaved changes in both files, a Save that ends
// while another entry is shown, the first shared file and the one that is mended, a value that
// would break a workspace, what each workspace has of its own in workspaces.json, the old engine, and
// its words beside a workspace's. The page is the fake one of test/support/fake-dom.ts, its reads and posts
// answered by a real dashboard over a settings folder of the test's own; one test opens that dashboard
// in the host's Chrome and measures the pair with a long name.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { stringify } from 'yaml';
import { loadConfig } from '../src/config.js';
import { type RunningDashboard, startDashboard } from '../src/dashboard.js';
import { chromePath } from '../src/dashboard-screenshots.js';
import { projectWorkflowView, type WorkflowViewSelection, type WorkflowViewStep } from '../src/dashboard-workflow.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { buildWorkflow } from '../src/workflow.js';
import { act, fakeActions, fetchRaw } from './support/dashboard-client.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';
import { newEnv, newRepo } from './support/harness.js';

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

// The Chrome or Chromium of this host, as the capture of the pictures finds it, for the one test that
// measures the page; found before any test is registered.
const chrome = await chromePath({}).catch(() => undefined);
// Chrome's own socket stands in the temporary folder; a Unix socket's path has at most 107 bytes.
const chromeSkip = chrome === undefined ? 'no Chrome or Chromium is installed here'
  : join(tmpdir(), 'com.google.Chrome.XXXXXX', 'SingletonSocket').length > 107 ? 'the temporary folder\'s path is too long for Chrome\'s socket (set a shorter TMPDIR)' : false;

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

// The workspace app on the workflow engine, as its switch wrote it.
const CANARIES = ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'];
const SWITCHED = { schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: CANARIES }] };

// A dashboard with the editor on it, over a settings folder with the workspace app (and the others
// named), app on the workflow engine unless old, and so are the others in switched; settings: more of
// the factory's environment; entry: more of app's entry in workspaces.json.
async function withSite(work: (site: Site) => Promise<void>, { old = false, settings = {}, others = [], switched = [], entry = {} }: { old?: boolean; settings?: Record<string, string>; others?: string[]; switched?: string[]; entry?: Body } = {}): Promise<void> {
  const name = `shared-page-${counter++}`;
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: Object.fromEntries(['app', ...others].map((workspace) => [workspace, { read_checkout: repo, ...(workspace === 'app' ? entry : {}) }])) }, env.config);
  await mkdir(join(env.config, 'workflows'));
  await mkdir(env.state, { recursive: true });
  for (const workspace of [...(old ? [] : ['app']), ...switched]) {
    await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.state, 'workspace-engines', `${workspace}.json`), JSON.stringify({ ...SWITCHED, workspace }), { mode: 0o600 });
  }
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
    if (request.path.startsWith('api/workflows') || request.path.startsWith('api/workspaces/')) {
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

async function shownPage(site: Site): Promise<Page> {
  const page = await openPage();
  await deliver(page, site);
  return page;
}

const root = (page: Page): FakeElement => page.$('workflow');
const control = (page: Page, name: string): FakeElement => root(page).querySelectorAll('button, textarea').find((node) => node.dataset.wf === name)!;
const yamlLine = (page: Page): string => root(page).querySelector('.wf-def p')!.textContent;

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
      assert.equal(yamlLine(await shownPage(site)), `Read-only: template classic, schema version 1, ${words}; without command bodies, credentials or settings' values.`);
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
const status = (page: Page): string => root(page).querySelector('.we-status')!.textContent;
const title = (page: Page): string => root(page).querySelector('.jhead .t2')!.textContent;
const added = (page: Page): string[] => root(page).querySelectorAll('.we-diff .r.add').map((row) => row.querySelector('.c')!.textContent);

test('the editor of a workspace without a file: on a text that extends the shared file wherever its entry exists, a broken one too, else on its own; no unsaved change, the difference shown against nothing', async () => {
  await withSite(async (site) => {
    const EXTENDS_SHARED = 'schema_version: 1\nextends: shared\n';
    const EXTENDS_CLASSIC = 'schema_version: 1\nextends: classic\n';
    const overlayRead = async () => JSON.parse((await fetchRaw(new URL(OVERLAY_API, site.dashboard.url))).body);
    // The editor opened by Edit, its read and first check answered.
    const edit = async (): Promise<[Page, number]> => {
      const page = await openPage();
      const at = await deliver(page, site);
      control(page, 'edit').click();
      return [page, await deliver(page, site, at)];
    };
    const opened = (page: Page, text: string, lines: string[], says: string): void => {
      assert.equal(source(page).value, text);
      assert.equal(title(page), 'app · editing workflows/app.yaml · no saved file yet');
      assert.deepEqual(added(page), lines);
      assert.equal(root(page).querySelectorAll('.we-diff .r.del').length, 0);
      assert.equal(status(page), says);
    };

    await site.put(file('classic', { steps: { implement: { model: 'common' } } }));
    assert.deepEqual(await overlayRead(), { content: null, sha256: null, starter: EXTENDS_SHARED });
    const [good, at] = await edit();
    opened(good, EXTENDS_SHARED, ['schema_version: 1', 'extends: shared'], 'The draft passes its checks.');
    assert.equal(details(good, 'implement').Model, 'common · from the shared settings');
    // An edit is a change, its undoing none; then Save writes the text as it stands.
    source(good).value = `${EXTENDS_SHARED}# mine\n`;
    source(good).dispatch('input');
    assert.match(title(good), / · unsaved changes$/);
    source(good).value = EXTENDS_SHARED;
    source(good).dispatch('input');
    assert.doesNotMatch(title(good), /unsaved/);
    good.tick(300);
    const checked = await deliver(good, site, at);
    control(good, 'save').click();
    await deliver(good, site, checked);
    assert.equal(status(good), 'Saved workflows/app.yaml.');
    assert.equal(await readFile(site.path('app'), 'utf8'), EXTENDS_SHARED);
    // With a file of its own the read gives no starter.
    const saved = await overlayRead();
    assert.deepEqual([Object.keys(saved), saved.content], [['content', 'sha256'], EXTENDS_SHARED]);

    await site.put(undefined);
    await symlink(join(site.path('app'), '..', 'nowhere.yaml'), site.path('_shared'));
    assert.deepEqual(await overlayRead(), { content: null, sha256: null, starter: EXTENDS_SHARED });
    const [broken] = await edit();
    opened(broken, EXTENDS_SHARED, ['schema_version: 1', 'extends: shared'], `The draft does not pass its checks: ${SHARED}: The workflow file is a symbolic link.`);
    // No change: Cancel closes at once.
    control(broken, 'cancel').click();
    await broken.flush();
    assert.ok(root(broken).querySelector('textarea') === null);

    await site.put(undefined);
    assert.deepEqual(await overlayRead(), { content: null, sha256: null });
    const [plain] = await edit();
    opened(plain, EXTENDS_CLASSIC, ['schema_version: 1', 'extends: classic'], 'The draft passes its checks.');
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

test('the form in a workspace without a file: the rail\'s value opens its row with the focus on the pressed level; a click shows the old and the new value without a setting\'s name, the rail "only here, not saved"; Save writes a file that extends the shared one with that value alone; Undo all at the second click', async () => {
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
    assert.deepEqual(page.requests.slice(before).map((request) => `${request.method} ${request.path}`), [`GET ${OVERLAY_API}`, `POST ${OVERLAY_API}/validate`, `POST ${OVERLAY_API}/validate`]);
    assert.equal(barOf(page)!.querySelector('.fm-title')!.textContent, 'Unsaved changes in workflows/app.yaml, a new file');
    assert.deepEqual(barLines(page), ['Implement, Effort: high · from the shared settings → low · set for this workspace']);
    assert.ok(barOf(page)!.textContent.includes('Edit shows every changed line.') && barOf(page)!.textContent.includes(RUNS));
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
    named(page, 'cancel')!.click();
    assert.deepEqual([barButtons(page), onRail(page, IMPLEMENT_EFFORT)], [['Save', 'Click again to discard'], 'Effort max only here, not saved']);
    named(page, 'cancel')!.click();
    await form.settle();
    assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT), page.document.activeElement?.dataset.wfstep], [false, 'Effort low only here', 'implement']);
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

test('actions whose bindings the workspace\'s file changes or leaves out: on each engine the rail, the details, the pressed choices and the buttons that give back say what the step\'s launch takes there; a model named as an effort is a model', async () => {
  const bindings = [
    'bindings:', '  actions:', '    implement: {executor: claude, handler: implement}', '    fix: {executor: claude, handler: fix, settings: {model: SF_REVIEW_MODEL, effort: SF_REVIEW_EFFORT}}', '    mr_text: {executor: claude, handler: mr_text}',
    '    claude_review: {executor: claude, handler: claude_review, settings: {model: SF_REVIEW_EFFORT}}', '    codex_gate: {executor: codex, handler: codex_gate}', '    design_review: {executor: claude, handler: design_review}', '',
  ].join('\n');
  const settings = { SF_MODEL: 'claude-opus-5-5', SF_REVIEW_MODEL: 'claude-sonnet-5-1', SF_REVIEW_EFFORT: 'high', SF_CODEX_MODEL: 'gpt-set', SF_CODEX_EFFORT: 'low' };
  const by = (words: string, setting: string): string => `${words} · set for the whole factory (${setting})`;
  const [OPUS, SONNET, HIGH] = [by('Opus 5.5', 'SF_MODEL'), by('Sonnet 5.1', 'SF_REVIEW_MODEL'), by('high', 'SF_REVIEW_EFFORT')];
  const [CLAUDE, CODEX] = ['Claude Code default', 'Codex default'];
  const expected = {
    old: { implement: [OPUS, CLAUDE], fix: [OPUS, CLAUDE], mr_text: [OPUS, CLAUDE], claude_review: [SONNET, HIGH], codex_gate: [by('gpt-set', 'SF_CODEX_MODEL'), by('low', 'SF_CODEX_EFFORT')], design_review: [SONNET, HIGH] },
    new: { implement: [CLAUDE, CLAUDE], fix: [SONNET, CLAUDE], mr_text: [CLAUDE, CLAUDE], claude_review: [CLAUDE, HIGH], codex_gate: [CODEX, by('low', 'SF_CODEX_EFFORT')], design_review: [SONNET, HIGH] },
  };
  for (const old of [true, false]) {
    await withSite(async (site) => {
      await site.put(undefined, `${HEAD}steps:\n  design_review:\n    enabled: true\n${bindings}`);
      const form = await openForm(site);
      const { page } = form;
      const pressed = (at: string): string[] => offered(page, at).filter((name) => name.endsWith('*'));
      for (const [id, [model, effort]] of Object.entries(expected[old ? 'old' : 'new']) as Array<[string, [string, string]]>) {
        const shown = details(page, id);
        const words = [model, effort].map((text) => text.split(' · ')[0]!);
        assert.deepEqual([shown.Model, shown.Effort], [model, effort], id);
        // On its row, its card or under Implement: the values beside the step's own name.
        const facts = root(page).querySelectorAll('.wp-railcard .wp-facts').find((node) => node.parentNode!.querySelectorAll('button').find((button) => button.dataset.wfstep !== undefined)?.dataset.wfstep === id);
        assert.equal(facts?.textContent,`Model ${words[0]}Effort ${words[1]}`, id);
        assert.deepEqual(pressed(`steps.${id}.effort`), old || words[1] === CLAUDE ? [] : [`${words[1]}*`], id);
      }
      if (old) {
        return;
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
    }, { old, settings });
  }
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
    named(page, 'edit')!.click();
    await form.settle();
    assert.equal(source(page).value, 'schema_version: 1\nextends: shared\n');
    // A change made in the editor counts as one made here.
    source(page).value = own('a/b/e');
    source(page).dispatch('input');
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

test('an answer to a choice that comes after the page was left, after another workspace was chosen or after Edit was opened changes nothing; the page opened again shows the unsaved draft again, and so does its workspace chosen again', async () => {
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
      () => root(page).querySelector('[data-back]')!.click(), () => pickWorkspace('beta'), () => named(page, 'edit')!.click(),
    ]) {
      pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
      const read = await form.next();
      leave();
      await form.pass(read);
      await form.settle();
      if (root(page).querySelector('textarea') !== null) {
        assert.equal(source(page).value, 'schema_version: 1\nextends: shared\n');
        named(page, 'cancel')!.click();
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
    root(page).querySelector('[data-back]')!.click();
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

    // The one change taken back after a conflict: nothing unsaved is left, so the page is read again,
    // scrolled as it was, with the focus on the value in force.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, theirs.replace('max', 'medium'));
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual(barButtons(page), ['Save (off)', 'Reload']);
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
    await site.put(COMMON, theirs);
    named(page, 'save')!.click();
    await form.settle();
    await site.put(COMMON, theirs.replace('max', 'medium'));
    root(page).querySelector('.form2')!.scrollTop = 0;
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.pass(await form.next());
    named(page, 'workspace')!.focus();
    await form.settle();
    assert.deepEqual([barShown(page), focused(page)], [false, 'workspace']);

    // A read that fails takes the steps away and says so; the focus then waits on Back.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, theirs);
    named(page, 'save')!.click();
    await form.settle();
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.pass(await form.next());
    (await form.next()).fail('cut');
    await page.flush();
    assert.deepEqual([root(page).querySelector('.wf-body')!.textContent, focused(page), barShown(page)], ['The workflow could not be read (cut).Retry', 'back', false]);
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

test('the last change taken back after a Save that was refused, and the page\'s read then never answers: after the time limit the page says so, nothing is off, and Retry shows the file as it is', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    await site.put(COMMON, `${HEAD}steps:\n  implement:\n    effort: max\n`);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual(barButtons(page), ['Save (off)', 'Reload']);
    pickOf(page, IMPLEMENT_EFFORT, 'high')!.click();
    await form.pass(await form.next());
    const stalled = await form.next();
    assert.deepEqual([stalled.method, stalled.path.startsWith('api/workflows'), noteOf(page, IMPLEMENT_EFFORT)], ['GET', true, 'Checking your choice…']);
    page.tick(60_000);
    await page.flush();
    const says = 'The workflow could not be read (no answer within 60 s).Retry';
    assert.deepEqual([root(page).querySelector('.wf-body')!.textContent, focused(page), barShown(page)], [says, 'back', false]);
    // Its answer after all is late: it changes nothing.
    await form.pass(stalled);
    assert.equal(root(page).querySelector('.wf-body')!.textContent, says);
    named(page, 'retry')!.click();
    await form.settle();
    select(page, 'implement');
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled], ['Effort max only here', false]);

    // The editor's own read has the same limit, and then its buttons.
    named(page, 'edit')!.click();
    await form.next();
    page.tick(60_000);
    await page.flush();
    assert.ok(root(page).querySelector('.we')!.textContent.startsWith('The workflow file could not be read (no answer within 60 s).'));
    named(page, 'reload')!.click();
    await form.settle();
    assert.deepEqual([source(page).value, status(page)], [`${HEAD}steps:\n  implement:\n    effort: max\n`, 'The draft passes its checks.']);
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
      root(page).querySelector('[data-back]')!.click();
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
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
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

test('the draft\'s original text typed again in Edit after the page read a changed file: the bar compares the next change with the file as last read, Save still meets the changed file; so does a draft without changes, and one whose workspace was chosen again; an answer from before a Save does not count', async () => {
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
      assert.equal(named(page, 'steps')!.disabled, false);
    };
    const edit = async (): Promise<void> => {
      named(page, 'edit')!.click();
      await form.settle();
    };
    // The bar after "max" was typed; Save is refused, and Reload brings the page back to "high".
    const compared = async (): Promise<void> => {
      await write(effort('max'));
      named(page, 'steps')!.click();
      assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_EFFORT)], [[line('medium', 'max')], 'Effort max only here, not saved']);
      named(page, 'save')!.click();
      await form.settle();
      assert.deepEqual([barButtons(page), barLines(page), await ownText(site)], [['Save (off)', 'Reload'], [line('medium', 'max')], theirs]);
      await site.put(undefined, effort('high'));
      named(page, 'reload')!.click();
      named(page, 'reload')!.click();
      await form.settle();
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort high only here']);
    };

    // A choice, the file changed while the page was away, and the original text typed again.
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    root(page).querySelector('[data-back]')!.click();
    await site.put(undefined, theirs);
    await reopen();
    await edit();
    await write(effort('high'));
    await compared();

    // The page left with the editor open on a draft without changes.
    await edit();
    root(page).querySelector('[data-back]')!.click();
    await site.put(undefined, theirs);
    await reopen();
    await edit();
    assert.equal(source(page).value, effort('high'));
    await compared();

    // Another workspace and the first one again, the editor open all the time.
    await edit();
    pickWorkspace('beta');
    await form.settle();
    await site.put(undefined, theirs);
    pickWorkspace('app');
    await form.settle();
    assert.equal(source(page).value, effort('high'));
    await compared();

    // The same while a Save is under way: the page's read from before it answers after it.
    await edit();
    await write(effort('low'));
    named(page, 'save')!.click();
    const save = await form.next();
    pickWorkspace('beta');
    await form.settle();
    pickWorkspace('app');
    await form.pass(await form.next());
    const read = await form.next();
    assert.deepEqual([save.method, read.method, read.path], ['POST', 'GET', 'api/workflows?workspace=app']);
    const before = await fetchRaw(new URL(read.path, site.dashboard.url));
    await form.pass(save);
    read.respond(before.status, before.body);
    await form.settle();
    await write(effort('max'));
    named(page, 'steps')!.click();
    assert.deepEqual([barLines(page), await ownText(site)], [[line('low', 'max')], effort('low')]);
  }, { others: ['beta'] });
});

test('the bar compares with the file as last read, whoever read it: a choice that found its value in the file already, the editor\'s Reload before an older read of the page answers, and the editor\'s first check, answered after the person began to type', async () => {
  await withSite(async (site) => {
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const write = (text: string): void => {
      source(page).value = text;
      source(page).dispatch('input');
    };
    // "max" typed over a file that says medium, and all of it dropped again.
    const compared = async (): Promise<void> => {
      write(effort('max'));
      page.tick(300);
      await form.settle();
      named(page, 'steps')!.click();
      assert.deepEqual(barLines(page), ['Implement, Effort: medium · set for this workspace → max · set for this workspace']);
      await site.put(undefined, effort('high'));
      named(page, 'cancel')!.click();
      named(page, 'cancel')!.click();
      await form.settle();
      assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort high only here']);
    };

    // The editor left with a draft without changes; then the choice reads the changed file.
    named(page, 'edit')!.click();
    await form.settle();
    root(page).querySelector('[data-back]')!.click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.settle();
    await site.put(undefined, effort('medium'));
    pickOf(page, IMPLEMENT_EFFORT, 'medium')!.click();
    await form.settle();
    assert.deepEqual([barShown(page), onRail(page, IMPLEMENT_EFFORT)], [false, 'Effort medium only here']);
    named(page, 'edit')!.click();
    await form.settle();
    assert.equal(source(page).value, effort('medium'));
    await compared();

    // The page's read of the workspace chosen again answers last, with the file from before.
    named(page, 'edit')!.click();
    await form.settle();
    const pick = root(page).querySelector('.dg-pick')!;
    pick.value = 'app';
    pick.dispatch('change');
    const read = await form.next();
    assert.deepEqual([read.method, read.path], ['GET', 'api/workflows?workspace=app']);
    const before = await fetchRaw(new URL(read.path, site.dashboard.url));
    await site.put(undefined, effort('medium'));
    named(page, 'reload')!.click();
    await form.settle();
    read.respond(before.status, before.body);
    await form.settle();
    assert.equal(source(page).value, effort('medium'));
    await compared();

    // Typed before the check of the text as read answered.
    await site.put(undefined, effort('medium'));
    named(page, 'edit')!.click();
    await form.pass(await form.next());
    const check = await form.next();
    assert.equal(check.method, 'POST');
    write(effort('low'));
    await form.pass(check);
    await compared();
  });
});

test('the check of the text as read, answered after a later one: the bar and the rail compare with it at once, in the steps and in the editor\'s preview; the newer draft\'s check, the focus and the scroll stay', async () => {
  await withSite(async (site) => {
    const line = (from: string): string => `Implement, Effort: ${from} · set for this workspace → max · set for this workspace`;
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    // The page has read "high" and the editor reads "medium", whose check waits; the text typed over it
    // passes its own first.
    await site.put(undefined, effort('medium'));
    const typedFirst = async (level: string): Promise<FetchRequest> => {
      named(page, 'edit')!.click();
      await form.pass(await form.next());
      const check = await form.next();
      assert.deepEqual([check.method, JSON.parse(check.body!)], ['POST', { content: effort('medium') }]);
      source(page).value = effort(level);
      source(page).dispatch('input');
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

    // The page reads "high" again, and so does the draft typed in the editor.
    await site.put(undefined, effort('high'));
    named(page, 'cancel')!.click();
    named(page, 'cancel')!.click();
    await form.settle();
    await site.put(undefined, effort('medium'));
    const inEditor = await typedFirst('high');
    assert.equal(onRail(page, IMPLEMENT_EFFORT), 'Effort high only here');
    const step = (): FakeElement => root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === 'fix')!;
    step().focus();
    scroll();
    await form.pass(inEditor);
    assert.deepEqual([onRail(page, IMPLEMENT_EFFORT), status(page), source(page).value], ['Effort high only here, not saved', 'The draft passes its checks; it is not saved yet.', effort('high')]);
    assert.deepEqual([page.document.activeElement === step(), scrolled()], [true, [240, 90]]);
  });
});

test('typed in the editor while a Save is under way: the Save\'s text, digest and values are the saved ones, but only a draft that is that text says it is saved; the newer one says it is not, in the editor and in the bar, and a second Save takes it', async () => {
  await withSite(async (site) => {
    const unsaved = 'The draft passes its checks; it is not saved yet.';
    await site.put(undefined, effort('high'));
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const write = (text: string): void => {
      source(page).value = text;
      source(page).dispatch('input');
    };
    const checked = async (): Promise<void> => {
      page.tick(300);
      await form.settle();
    };
    const saving = async (level: string): Promise<FetchRequest> => {
      write(effort(level));
      await checked();
      named(page, 'save')!.click();
      const save = await form.next();
      assert.deepEqual([save.path, status(page)], [OVERLAY_API, 'Saving…']);
      return save;
    };
    // The bar after "Back to the steps", and its Save.
    const compared = async (from: string, to: string): Promise<void> => {
      assert.equal(status(page), unsaved);
      named(page, 'steps')!.click();
      assert.deepEqual([barLines(page), barSays(page), barButtons(page)], [[`Implement, Effort: ${from} · set for this workspace → ${to} · set for this workspace`], unsaved, ['Save', 'Undo all']]);
      assert.equal(await ownText(site), effort(from));
      named(page, 'save')!.click();
      await form.settle();
      assert.deepEqual([barSays(page), barButtons(page), await ownText(site)], ['Saved workflows/app.yaml.', [], effort(to)]);
    };
    named(page, 'edit')!.click();
    await form.settle();

    // The Save answers before the newer text is checked.
    const first = await saving('low');
    write(effort('max'));
    await form.pass(first);
    assert.equal(status(page), 'Checking the draft…');
    await checked();
    await compared('low', 'max');

    // The newer text passes its check before the Save answers.
    named(page, 'edit')!.click();
    await form.settle();
    const second = await saving('medium');
    write(effort('xhigh'));
    await checked();
    assert.equal(status(page), 'Saving…');
    await form.pass(second);
    await compared('medium', 'xhigh');

    // Typed and taken back meanwhile: the draft is the saved text.
    named(page, 'edit')!.click();
    await form.settle();
    const third = await saving('low');
    write(effort('max'));
    write(effort('low'));
    await form.pass(third);
    await checked();
    assert.deepEqual([status(page), named(page, 'save')!.disabled, await ownText(site)], ['Saved workflows/app.yaml.', true, effort('low')]);
  });
});

test('the page left and opened again while a Save is under way: the controls wait for its answer, which takes no choice away; a text typed meanwhile is checked and said as it is; a check that fails beside the Save does not hide that it is saved', async () => {
  await withSite(async (site) => {
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    const reopen = async (): Promise<void> => {
      root(page).querySelector('[data-back]')!.click();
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

    // The first file: the starter saved as it is, so the draft has no unsaved change meanwhile.
    named(page, 'edit')!.click();
    await form.settle();
    const first = await save();
    await reopen();
    assert.equal(pickOf(page, IMPLEMENT_EFFORT, 'low')!.disabled, true);
    const asked = page.requests.length;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await page.flush();
    assert.equal(page.requests.length, asked);
    await form.pass(first);
    await form.settle();
    assert.deepEqual([barSays(page), await ownText(site)], ['Saved workflows/app.yaml.', HEAD]);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    named(page, 'save')!.click();
    await form.settle();
    assert.equal(await ownText(site), effort('low'));

    // The text from before typed again during a Save, and the page left before its check answers.
    named(page, 'edit')!.click();
    await form.settle();
    write(effort('max'));
    await form.settle();
    const second = await save();
    write(effort('low'));
    await form.next();
    await reopen();
    assert.equal(pickOf(page, IMPLEMENT_EFFORT, 'xhigh')!.disabled, true);
    await form.pass(second);
    await form.settle();
    assert.deepEqual([barLines(page), barSays(page), barButtons(page), await ownText(site)], [
      ['Implement, Effort: max · set for this workspace → low · set for this workspace'], 'The draft passes its checks; it is not saved yet.', ['Save', 'Undo all'], effort('max'),
    ]);

    // Saved from the steps, Edit opened meanwhile; its check fails before the Save answers, or after.
    for (const [level, checkFirst] of [['low', true], ['max', false]] as const) {
      if (!checkFirst) {
        named(page, 'steps')!.click();
        await form.settle();
        pickOf(page, IMPLEMENT_EFFORT, level)!.click();
        await form.settle();
      }
      const third = await save();
      named(page, 'edit')!.click();
      const check = await form.next();
      assert.equal(check.path, `${OVERLAY_API}/validate`);
      if (checkFirst) {
        check.fail('cut');
        await page.flush();
      }
      await form.pass(third);
      if (!checkFirst) {
        check.fail('cut');
        await page.flush();
      }
      assert.deepEqual([status(page), onRail(page, IMPLEMENT_EFFORT), await ownText(site)], ['Saved workflows/app.yaml.', `Effort ${level} only here`, effort(level)]);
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
    root(page).querySelector('[data-back]')!.click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.deepEqual([barLines(page), onRail(page, IMPLEMENT_MODEL), onRail(page, IMPLEMENT_EFFORT)], [[line], 'Model Opus 5.5', 'Effort low only here, not saved']);
  });
});

test('one draft, two views: Edit shows the form\'s text, its preview without controls and what runs beside Save; "Back to the steps" keeps the draft and is off while it fails its checks; with nothing unsaved it closes the editor', async () => {
  await withSite(async (site) => {
    await site.put(COMMON);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    named(page, 'edit')!.click();
    await form.settle();
    const text = 'schema_version: 1\nextends: shared\nsteps:\n  implement:\n    effort: low\n';
    assert.deepEqual([source(page).value, root(page).querySelectorAll('.fm').length, barShown(page), root(page).querySelector('.we-runs')!.textContent], [text, 0, false, RUNS]);
    // The rail's values lead to their rows here too.
    named(page, `rail:${IMPLEMENT_EFFORT}`)!.click();
    assert.equal(focused(page), `row:${IMPLEMENT_EFFORT}`);

    source(page).value = `${text}nope: 1\n`;
    source(page).dispatch('input');
    assert.equal(named(page, 'steps')!.disabled, true);
    page.tick(300);
    await form.settle();
    assert.equal(named(page, 'steps')!.disabled, true);
    source(page).value = text.replace('low', 'max');
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    named(page, 'steps')!.click();
    assert.deepEqual([root(page).querySelector('textarea') === null, barLines(page), focused(page)], [true,['Implement, Effort: high · from the shared settings → max · set for this workspace'], 'edit']);
    pickOf(page, IMPLEMENT_EFFORT, 'low')!.click();
    await form.settle();
    assert.deepEqual(barLines(page), ['Implement, Effort: high · from the shared settings → low · set for this workspace']);

    named(page, 'edit')!.click();
    await form.settle();
    named(page, 'save')!.click();
    await form.settle();
    named(page, 'steps')!.click();
    await form.settle();
    assert.deepEqual([root(page).querySelector('textarea') === null, barShown(page), onRail(page, IMPLEMENT_EFFORT), await ownText(site)], [true, false, 'Effort low only here', text]);
  });
});

test('a workspace on the old engine: its steps show the factory\'s settings on the rail, as text, and in the details, without controls, whatever the file says, with the sentence at both places; the plan check and the plan revision keep their values and controls', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { steps: { implement: { model: 'own', effort: 'low' } }, planning: { task_check: { claude: { effort: 'low' } }, plan_revision: { enabled: true, rounds: 2 } } }));
    const { page, settle } = await openForm(site, '#workflow/implement');
    const sentence = 'This workspace runs on the old engine: its steps take the factory\'s settings. Values chosen here for a step count once it runs on the new one.';
    assert.deepEqual([root(page).querySelector('.wp-railcard .wp-engine')!.textContent, settingsPart(page).querySelector('.wp-engine')!.textContent], [sentence, sentence]);
    assert.deepEqual([onRail(page, IMPLEMENT_MODEL), root(page).querySelector('[data-wfrow="implement"] .wp-facts')!.textContent], [undefined, 'Model Opus 5.5Effort Claude Code default']);
    assert.deepEqual([valueOf(rows(page).Model!), valueOf(rows(page).Effort!), root(page).querySelectorAll('.fm').length], ['Opus 5.5 · set for the whole factory (SF_MODEL)', 'Claude Code default', 0]);
    select(page, 'plan:task_check');
    assert.ok(settingsPart(page).querySelector('.wp-engine') === null);
    assert.deepEqual([onRail(page, 'planning.task_check.claude.effort'), offered(page, 'planning.task_check.claude.effort')], ['Claude effort low only here', ['low*', 'medium', 'high', 'xhigh', 'max']]);
    select(page, 'plan:plan_revision');
    pickOf(page, 'planning.plan_revision.effort', 'high')!.click();
    await settle();
    const planned = 'Plan revision, Codex effort: Codex default → high · set for this workspace';
    assert.deepEqual(barLines(page), [planned]);
    // A step's model changed in the editor: as the rail, the bar does not say that jobs take it.
    named(page, 'edit')!.click();
    await settle();
    const text = source(page).value;
    source(page).value = text.replace('model: own', 'model: other');
    assert.notEqual(source(page).value, text);
    source(page).dispatch('input');
    page.tick(300);
    await settle();
    named(page, 'steps')!.click();
    assert.deepEqual([barLines(page), barButtons(page)], [[planned], ['Save', 'Undo all']]);
  }, { old: true, settings: { SF_MODEL: 'claude-opus-5-5' } });
});

test('a workspace on the old engine whose saved file is not valid, repaired in Edit: the preview and the steps show the factory\'s settings with the sentence, the bar lists no step\'s value; so does a draft from before the file broke', async () => {
  await withSite(async (site) => {
    const steps = 'steps:\n  implement:\n    model: own\n    effort: low\n';
    const facts = (page: Page): string => root(page).querySelector('[data-wfrow="implement"] .wp-facts')!.textContent;
    const old = (page: Page): unknown[] => {
      select(page, 'implement');
      return [root(page).querySelector('.wp-railcard .wp-engine') !== null, settingsPart(page).querySelector('.wp-engine') !== null, facts(page), valueOf(rows(page).Model!), root(page).querySelectorAll('.fm').length];
    };
    const FACTORY = [true, true, 'Model Opus 5.5Effort Claude Code default', 'Opus 5.5 · set for the whole factory (SF_MODEL)', 0];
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
    named(page, 'edit')!.click();
    await form.settle();
    await write(form, `${HEAD}${steps}`);
    assert.deepEqual(old(page), FACTORY);
    named(page, 'steps')!.click();
    assert.deepEqual([old(page), barLines(page), barButtons(page)], [FACTORY, [], ['Save', 'Undo all']]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([old(page), barSays(page), await ownText(site)], [FACTORY, 'Saved workflows/app.yaml.', `${HEAD}${steps}`]);

    // The old values are known here: the planning's line alone.
    named(page, 'edit')!.click();
    await form.settle();
    await write(form, `${HEAD}${steps.replace('own', 'other')}planning:\n  plan_revision:\n    effort: high\n`);
    named(page, 'steps')!.click();
    const planned = ['Plan revision, Codex effort: Codex default → high · set for this workspace'];
    assert.deepEqual(barLines(page), planned);
    root(page).querySelector('[data-back]')!.click();
    await site.put(undefined, `${HEAD}nope: 1\n`);
    page.location.hash = '#workflow';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.deepEqual([old(page), barLines(page)], [FACTORY, planned]);
  }, { old: true, settings: { SF_MODEL: 'claude-opus-5-5' } });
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
    for (const [hash, title] of [['#workflow/implement', 'Implement'], ['#workflow/plan:task_check', 'Plan check'], ['#workflow/unknown', 'Where you act'], ['#workflow/fix-login', 'Where you act']] as const) {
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
      root(page).querySelector('[data-back]')!.click();
      page.location.hash = hash;
      page.window.dispatch('hashchange');
      await form.pass(await form.next());
      assert.deepEqual([heading(), barSays(page)], ['Where you act', 'Checking the draft…'], hash);
      return form.next();
    };
    named(page, 'edit')!.click();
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
    assert.equal(heading(), 'Where you act');
    check = await reopen('#workflow/polish');
    check.fail('cut');
    await page.flush();
    assert.deepEqual([heading(), barSays(page)], ['Where you act', 'The draft could not be checked (cut).']);

    // A step both have is open at once, and closed before the answer it stays closed.
    root(page).querySelector('[data-back]')!.click();
    page.location.hash = '#workflow/implement';
    page.window.dispatch('hashchange');
    await form.pass(await form.next());
    assert.equal(heading(), 'Implement');
    root(page).querySelector('.wf-inspector [data-wf="close"]')!.click();
    await form.settle();
    assert.equal(heading(), 'Where you act');

    // A Save under way when the page was left, answered before the check: its answer decides.
    named(page, 'save')!.click();
    const save = await form.next();
    root(page).querySelector('[data-back]')!.click();
    page.location.hash = '#workflow/polish';
    page.window.dispatch('hashchange');
    await form.pass(await form.next());
    check = await form.next();
    assert.equal(heading(), 'Where you act');
    await form.pass(save);
    assert.deepEqual([heading(), barSays(page)], ['Polish', 'Saved workflows/app.yaml.']);
    await form.pass(check);
    assert.deepEqual([heading(), barSays(page)], ['Polish', 'Saved workflows/app.yaml.']);
  });
});

test('the editor open while another workspace is chosen: its preview waits for the page\'s read of that workspace, so it never shows the engine of the one before; a read that fails says so, and Retry brings the preview', async () => {
  await withSite(async (site) => {
    // app runs on the new engine, beta on the old one; both files say the same.
    const text = `${HEAD}steps:\n  implement:\n    effort: low\n`;
    await site.put(undefined, text);
    await writeFile(site.path('beta'), text);
    const form = await openForm(site);
    const { page } = form;
    named(page, 'edit')!.click();
    await form.settle();
    const preview = (): string => root(page).querySelector('.we-panes')!.textContent;
    const facts = (): string | undefined => root(page).querySelector('[data-wfrow="implement"] .wp-facts')?.textContent;
    const engine = (): boolean => root(page).querySelector('.wp-railcard .wp-engine') !== null;
    // The workspace chosen, and its draft's check answered before the page's read, which is returned.
    const choose = async (name: string, drafted: boolean): Promise<FetchRequest> => {
      const pick = root(page).querySelector('.dg-pick')!;
      pick.value = name;
      pick.dispatch('change');
      const first = await form.next();
      const read = await form.next();
      assert.ok(read.path.startsWith('api/workflows?'), read.path);
      await form.pass(first);
      if (!drafted) {
        await form.pass(await form.next());
      }
      assert.deepEqual([status(page), preview(), facts()], ['The draft passes its checks.', 'The workflow preview appears once the workspace\'s settings are read.', undefined], name);
      return read;
    };
    assert.deepEqual([facts(), engine()], ['Model Claude Code defaultEffort low only here', false]);
    await form.pass(await choose('beta', false));
    assert.deepEqual([facts(), engine(), onRail(page, IMPLEMENT_EFFORT)], ['Model Claude Code defaultEffort Claude Code default', true, undefined]);
    await form.pass(await choose('app', true));
    assert.deepEqual([facts(), engine()], ['Model Claude Code defaultEffort low only here', false]);

    (await choose('beta', true)).fail('cut');
    await page.flush();
    assert.deepEqual([preview(), facts()], ['The workspace\'s settings could not be read (cut). The preview needs them.Retry', undefined]);
    named(page, 'retry')!.click();
    await form.settle();
    assert.deepEqual([facts(), engine(), source(page).value], ['Model Claude Code defaultEffort Claude Code default', true, text]);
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

test('what a step\'s switch means, by its action and only in that state: the last review and Design review off, the last review on without a skill; none for Simplify and Hand-over; the editor\'s preview says it too', async () => {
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
    // In the editor the same rows and sentences, without a control.
    named(page, 'edit')!.click();
    await form.settle();
    assert.deepEqual([saidAt(page, 'last_review'), root(page).querySelectorAll('.fm').length], [['Nobody reads the finished change once more before the commit.'], 0]);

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

test('on the old engine a step\'s switch says the file\'s word, without a control and a sentence; the four planning rows have theirs', async () => {
  await withSite(async (site) => {
    await site.put(undefined, file('classic', { steps: { last_review: { enabled: false } }, insert_after: [adds('tidy', 'implement')], planning: { task_check: { enabled: false, executor: 'claude' } } }));
    const form = await openForm(site);
    const { page } = form;
    for (const [id, words] of [['last_review', 'off · set for this workspace'], ['design_review', 'off · the factory\'s own'], ['simplify', UNSET], ['tidy', UNSET]] as const) {
      select(page, id);
      assert.deepEqual([valueOf(rows(page).Enabled!), said(page, 'Enabled'), root(page).querySelectorAll('.fm').length], [words, [], 0], id);
    }
    assert.deepEqual([saidAt(page, 'plan:task_check', 'Automatic checks in this workspace'), said(page, 'Codex model')], [UNCHECKED, ['Not used: only Claude checks.']]);
    assert.deepEqual([offered(page, CHECKS), offered(page, WHO)], [starred(SWITCH, 'Off'), starred(PEOPLE, 'Claude alone')]);
    assert.deepEqual(saidAt(page, 'plan:plan_revision', 'Revision in this workspace'), NOT_REVISED);
    await choose(form, ROUNDS, 5);
    assert.deepEqual([offered(page, REVISION), barLines(page)], [starred(SWITCH, 'On'), ['Plan revision, Rounds: 2 · from workspaces.json → 5 · set for this workspace']]);
  }, { old: true, entry: { plan_revision: { rounds: 2 } } });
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

test('the planning\'s skills: a row for each checker, the revision and the planner with a shared list, an own, an empty one or the template\'s, the sentence on the YAML under it for who can edit, outside the editor; an agent without a list has none; ChatGPT\'s row only where its skills differ, without that sentence', async () => {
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
    // In the editor the YAML is there to be written: no sentence on it.
    named(page, 'edit')!.click();
    await form.settle();
    assert.deepEqual(saidAt(page, 'plan:task_check', 'Codex skills'), []);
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
    assert.deepEqual(preview.answer.result, { valid: true, projection: before });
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

test('the limits of a step are those its next job gets: the shared file\'s 300 at Implement, Fix and the MR text, the workspace\'s own over it, with the rounds of the route; a draft in Edit shows its number', async () => {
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
    assert.deepEqual(reviewRoute(form.page), ['Findings go back to Fix, up to 2 rounds', 'Findings go back to Fix, up to 2 rounds.']);
    // The draft's number, before it is saved.
    named(form.page, 'edit')!.click();
    await form.settle();
    source(form.page).value = file('shared', { limits: { implementer_max_turns: 420 } });
    source(form.page).dispatch('input');
    form.page.tick(300);
    await form.settle();
    assert.equal(limitRows(form.page, 'implement')['Turn limit'], '420 · set for this workspace');
    assert.equal(limitRows(form.page, 'fix')['Rounds without progress'], '4 · from the shared settings');
    assert.deepEqual(reviewRoute(form.page), ['Findings go back to Fix, up to 4 rounds', 'Findings go back to Fix, up to 4 rounds.']);
  }, { settings: { SF_MAX_TURNS: '80', SF_REVIEW_MAX_TURNS: '45' } });
});

test('the limits on the old engine: the settings\' numbers in the rows and in the route, whatever the files say', async () => {
  await withSite(async (site) => {
    const limits = { implementer_max_turns: 300, review_max_turns: 90, stalled_review_rounds: 2, stalled_gate_rounds: 9, gate_token_budget: { tokens_per_block: 600, changed_lines_per_block: 100 } };
    await site.put(file('classic', { limits }), file('shared', { limits: { implementer_turn_limit_continues: 0 } }));
    const page = await shownPage(site);
    const turns = { 'Turn limit': '80 · set for the whole factory (SF_MAX_TURNS)', 'Continues after the turn limit': '1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)' };
    assert.deepEqual(['implement', 'mr_text', 'fix', 'last_review', 'codex_gate'].map((id) => limitRows(page, id)), [
      turns, turns, { ...turns, 'Rounds without progress': '6 · set for the whole factory (SF_MAX_ITERATIONS)' }, { 'Turn limit': '60 · the factory\'s own (SF_REVIEW_MAX_TURNS is not set)' },
      { 'Token budget': '5,000,000 tokens for every started 2,000 changed lines · the factory\'s own (SF_GATE_MAX_TOKENS is not set)', 'Rounds without progress': '5 · the factory\'s own (SF_GATE_MAX_ROUNDS is not set)' },
    ]);
    assert.deepEqual(reviewRoute(page), ['Findings go back to Fix, up to 6 rounds', 'Findings go back to Fix, up to 6 rounds.']);
  }, { old: true, settings: { SF_MAX_TURNS: '80', SF_MAX_ITERATIONS: '6' } });
});

test('the limits under All workspaces: the shared file\'s, set for all workspaces, never one workspace\'s own, a draft\'s before it is saved; the settings\' numbers once every workspace that reads the file runs on the old engine', async () => {
  const limits = { implementer_max_turns: 300, stalled_review_rounds: 4 };
  const continues = { 'Continues after the turn limit': '1 · the factory\'s own (SF_TURN_LIMIT_CONTINUES is not set)' };
  const settings = { SF_MAX_TURNS: '80', SF_MAX_ITERATIONS: '6' };
  for (const { old, switched, turns, rounds, count } of [
    { old: false, switched: [], turns: '300 · set for all workspaces', rounds: '4 · set for all workspaces', count: 4 },
    // One reader on each engine: the new one's.
    { old: true, switched: ['docs'], turns: '300 · set for all workspaces', rounds: '4 · set for all workspaces', count: 4 },
    { old: true, switched: [], turns: '80 · set for the whole factory (SF_MAX_TURNS)', rounds: '6 · set for the whole factory (SF_MAX_ITERATIONS)', count: 6 },
  ]) {
    await withSite(async (site) => {
      await site.put(file('classic', { limits }), file('shared', { limits: { implementer_max_turns: 150, stalled_review_rounds: 2 } }));
      const form = await openForm(site, '#workflow/_shared');
      const { page } = form;
      assert.deepEqual([limitRows(page, 'implement'), limitRows(page, 'fix')], [{ 'Turn limit': turns, ...continues }, { 'Turn limit': turns, ...continues, 'Rounds without progress': rounds }]);
      assert.deepEqual(reviewRoute(page), [`Findings go back to Fix, up to ${count} rounds`, `Findings go back to Fix, up to ${count} rounds.`]);
      if (old) { // the draft once, with app on the new engine
        return;
      }
      named(page, 'edit')!.click();
      await form.settle();
      source(page).value = file('classic', { limits: { implementer_max_turns: 420 } });
      source(page).dispatch('input');
      page.tick(300);
      await form.settle();
      assert.deepEqual([limitRows(page, 'implement')['Turn limit'], limitRows(page, 'fix')['Rounds without progress']], ['420 · set for all workspaces', '6 · set for the whole factory (SF_MAX_ITERATIONS)']);
    }, { old, switched, others: ['docs'], settings });
  }
});

test('the effective workflow and its sources are the same in Preview, after Save and on the page', async () => {
  await withSite(async (site) => {
    await site.put(file('classic', { ...planning(VALUES, 'shared'), limits: { review_max_turns: 8 }, steps: { implement: { model: 'common', effort: 'high' } } }));
    const draft = file('shared', { ...planning(VALUES.filter((_value, index) => index % 2 === 0), 'own'), steps: { implement: { model: 'own' } } });
    const preview = await post(site, `${OVERLAY_API}/validate`, { content: draft });
    const save = await post(site, OVERLAY_API, { content: draft, sha256: null });
    const shown = await readOk(site);
    assert.deepEqual(preview.answer.result, { valid: true, projection: shown });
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
    assert.deepEqual([entries(page), heading(page), page.location.hash], [['All workspaces*', 'app', 'docs'], 'Implement', '#workflow']);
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
  }, { others: ['docs'], switched: ['docs'] });
});

test('who gets a shared value: each workspace once, by its file and its engine, for one and for several, at a step\'s value and at a planning one, for somebody who cannot edit and in Edit\'s preview; not at an action\'s setting that is named like a value of the form', async () => {
  const shared = file('classic', { bindings: { actions: { simplify: { executor: 'claude', handler: 'simplify', settings: { enabled: 'SF_HANDOFF' } } } } });
  const own = `${over('low').replace('low', 'null')}planning:\n  task_check:\n    executor: both\n`;
  const [broken, apart] = ['steps: [', HEAD];
  const OLD = 'on the old engine, which does not read a step\'s settings.';
  const cases: Array<[files: Record<string, string>, others: string[], switched: string[], step: string, planned: string]> = [
    [{}, [], [], 'Changes 1 of 1 workspace: app.', 'Changes 1 of 1 workspace: app.'],
    [{ app: own }, [], [], 'Changes no workspace. app has its own value.', 'Changes no workspace. app has its own value.'],
    [{ api: broken, blog: apart, docs: own }, ['api', 'blog', 'docs', 'shop'], ['docs'],
      `Changes 1 of 5 workspaces: app. docs has its own value. shop runs ${OLD} blog does not read the shared settings. The file of api cannot be read.`,
      'Changes 2 of 5 workspaces: app, shop. docs has its own value. blog does not read the shared settings. The file of api cannot be read.'],
    [{ ape: 'schema_version: 1\n', api: broken, apt: broken, blog: apart, brook: apart, docs: own, dove: own }, ['ape', 'api', 'apt', 'blog', 'brook', 'docs', 'dove', 'shed', 'shop', 'web'], ['docs', 'dove', 'web'],
      `Changes 2 of 11 workspaces: app, web. docs and dove have their own value. shed and shop run ${OLD} blog and brook do not read the shared settings. The files of ape, api and apt cannot be read.`,
      'Changes 4 of 11 workspaces: app, shed, shop, web. docs and dove have their own value. blog and brook do not read the shared settings. The files of ape, api and apt cannot be read.'],
  ];
  for (const [files, others, switched, step, planned] of cases) {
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
      assert.deepEqual(told(page), [step, planned]);
      // Simplify's own switch has it, its action's setting of that name not.
      select(page, 'simplify');
      const cells = settingsPart(page).querySelectorAll('dt, dd');
      const switches = cells.flatMap((cell, index) => (cell.tagName === 'DT' && cell.textContent === 'Enabled' ? [cells[index + 1]!.querySelectorAll('p').map((node) => node.textContent).at(-1)] : []));
      assert.deepEqual(switches.map((text) => text?.startsWith('Changes ') === true), [false, true]);
      named(page, 'edit')!.click();
      await form.settle();
      assert.deepEqual([told(page), root(page).querySelectorAll('.fm').length], [[step, planned], 0]);

      const reader = await openPage('#workflow/_shared');
      const request = reader.requests.find(({ path }) => path.startsWith('api/workflows'))!;
      request.respond(200, { ...JSON.parse((await fetchRaw(new URL(request.path, site.dashboard.url))).body), can_edit_overlay: false });
      await reader.flush();
      assert.deepEqual([told(reader), root(reader).querySelectorAll('.fm').length], [[step, planned], 0]);
      // A workspace's own view says nothing of it.
      enter(page, 'app');
      await form.settle();
      assert.doesNotMatch(root(page).textContent, /Changes \d|Changes no/);
    }, { others, switched });
  }
});

test('a switch that only the unsaved draft gives a shared step: a workspace whose own file says it already has its own value there', async () => {
  await withSite(async (site) => {
    const text = file('classic', { insert_after: [adds('polish', 'clean')] });
    await site.put(text, `${EXTENDS_SHARED}steps:\n  polish:\n    enabled: true\n`);
    const form = await openForm(site, '#workflow/_shared:polish');
    const { page } = form;
    assert.equal(reached(page, 'Effort'), 'Changes 2 of 2 workspaces: app, docs.');
    named(page, 'edit')!.click();
    await form.settle();
    source(page).value = file('classic', { insert_after: [adds('polish', 'clean', { optional: true })] });
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    assert.deepEqual([heading(page), reached(page, 'Enabled')], ['Polish', 'Changes 1 of 2 workspaces: docs. app has its own value.']);
  }, { others: ['docs'], switched: ['docs'] });
});

test('a whole step that only the unsaved shared draft adds: a workspace whose own file already sets its effort has its own value, in Edit\'s preview, in the steps and after Save', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, `${EXTENDS_SHARED}steps:\n  polish:\n    effort: low\n`);
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    named(page, 'edit')!.click();
    await form.settle();
    source(page).value = file('classic', { insert_after: [adds('polish', 'clean', { effort: 'medium' })] });
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    const told = (): Array<string | undefined> => {
      select(page, 'polish');
      return ['Effort', 'Model'].map((row) => reached(page, row));
    };
    const says = ['Changes 1 of 2 workspaces: docs. app has its own value.', 'Changes 2 of 2 workspaces: app, docs.'];
    assert.deepEqual(told(), says);
    named(page, 'steps')!.click();
    assert.deepEqual([barShown(page), told()], [true, says]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([barSays(page), told()], ['Saved workflows/_shared.yaml.', says]);
    // And as the page reads it anew.
    const anew = (await openForm(site, '#workflow/_shared:polish')).page;
    assert.deepEqual(['Effort', 'Model'].map((row) => reached(anew, row)), says);
  }, { others: ['docs'], switched: ['docs'] });
});

test('a workspace\'s Save that ends under All workspaces: who gets the values is said anew, in the steps and in Edit, at the unsaved draft too, which stays with the focus and a typed name; a choice under way is finished first', async () => {
  const both = 'Changes 2 of 2 workspaces: app, docs.';
  const one = 'Changes 1 of 2 workspaces: docs. app has its own value.';
  for (const way of ['steps', 'edit', 'choice'] as const) {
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
        assert.deepEqual([barLines(page), reached(page, 'Effort'), onRail(page, IMPLEMENT_EFFORT), entries(page)], [[line(one)], one, 'Effort max not saved', ['All workspaces*', 'app', 'docs']]);
        assert.deepEqual([focused(page), partOfRow(page, IMPLEMENT_MODEL, 'name')!.value], [`fm:${IMPLEMENT_MODEL}:name`, 'half a na']);
      } else if (way === 'edit') {
        named(page, 'edit')!.click();
        await form.settle();
        select(page, 'implement');
        assert.equal(reached(page, 'Effort'), both);
        await form.pass(save);
        // Typed before the answers: it is what is checked and kept.
        source(page).value = effort('xhigh');
        source(page).dispatch('input');
        await form.settle();
        assert.deepEqual([source(page).value, status(page)], [effort('xhigh'), 'Checking the draft…']);
        page.tick(300);
        await form.settle();
        assert.deepEqual([heading(page), reached(page, 'Effort'), title(page)], ['Implement', one, 'All workspaces · editing workflows/_shared.yaml · unsaved changes']);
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
    }, { others: ['docs'], switched: ['docs'] });
  }
});

test('the shared draft is not saved while a workspace\'s Save is under way or its answers are read: in the steps and in Edit Save is off and says why until who gets the values is said anew, also where a read fails; after a Save that is refused it is on at once', async () => {
  const both = 'Changes 2 of 2 workspaces: app, docs.';
  const one = 'Changes 1 of 2 workspaces: docs. app has its own value.';
  const line = (says: string): string => `Implement, Effort: high · set for all workspaces → max · set for all workspaces. ${says}`;
  for (const editing of [false, true]) {
    for (const way of ['read', 'page cut', 'check cut', 'refused'] as const) {
      const name = `${way}, ${editing ? 'Edit' : 'steps'}`;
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
        if (editing) {
          named(page, 'edit')!.click();
          await form.settle();
          select(page, 'implement');
        }
        const says = (): string => (editing ? status(page) : barSays(page));
        const shown = (): string[] => [says(), reached(page, 'Effort')!, ...(editing ? [] : barLines(page))];
        const drawn = (text: string, who: string): string[] => [text, who, ...(editing ? [] : [line(who)])];
        // Save clicked, where there is one, and how many Saves of the shared file went out by then.
        const tries = async (): Promise<number> => {
          named(page, 'save')?.click();
          await page.flush();
          return page.requests.filter(({ method, path }) => method === 'POST' && path === 'api/workspaces/_shared/workflow-overlay').length;
        };
        assert.deepEqual([shown(), await tries()], [drawn('Waiting for the Save of workflows/app.yaml.', both), 0], name);
        if (way === 'refused') {
          await writeFile(site.path('app'), `${EXTENDS_SHARED}# by hand\n`);
          const asked = page.requests.length;
          await form.pass(save);
          assert.deepEqual([shown(), page.requests.length], [drawn('The draft passes its checks; it is not saved yet.', both), asked], name);
          assert.equal(await tries(), 1);
          return;
        }
        await form.pass(save);
        const reading = drawn('Reading the settings files again after another Save.', both);
        assert.deepEqual([shown(), await tries()], [reading, 0], name);
        const [read, check] = [await form.next(), await form.next()];
        assert.deepEqual([read.path, check.path], ['api/workflows?workspace=_shared', 'api/workspaces/_shared/workflow-overlay/validate']);
        if (way === 'check cut') {
          check.fail('cut');
        } else {
          await form.pass(check);
          assert.deepEqual([shown(), await tries()], [reading, 0], name);
        }
        if (way === 'page cut') {
          read.fail('cut');
        } else if (way === 'read') {
          await form.pass(read);
        }
        if (way !== 'read') {
          // The page is read once more, then the draft checked: nothing is saved before that.
          const again = await form.next();
          assert.equal(await tries(), 0, name);
          await form.pass(again);
          assert.equal(await tries(), 0, name);
          await form.settle();
        }
        assert.deepEqual(shown(), drawn('The draft passes its checks; it is not saved yet.', one), name);
        assert.deepEqual([await tries(), await textIn(site, '_shared')], [1, effort('high')], name);
        await form.settle();
        assert.deepEqual([await textIn(site, '_shared'), await textIn(site, 'app')], [effort('max'), over('low')], name);
      }, { others: ['docs'], switched: ['docs'] });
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
      assert.deepEqual([valueOf(rows(page).Effort!), onRail(page, IMPLEMENT_EFFORT), entries(page)], ['max · from the shared settings', 'Effort max', ['All workspaces', 'app*']], way);
      assert.deepEqual(way === 'draft' ? barLines(page) : barShown(page), way === 'draft' ? ['Claude review, Effort: high · the factory\'s own → low · set for this workspace'] : false);
      assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared')], [EXTENDS_SHARED, effort('max')]);
    });
  }
});

test('Edit opened for a workspace while no file exists, then the first shared file saved: back there the draft without a change starts anew and extends it, also when that Save ends only then; the workspace\'s file takes the shared values. A draft with a change stays', async () => {
  for (const way of ['saved', 'late', 'edited'] as const) {
    await withSite(async (site) => {
      await site.put(undefined);
      const form = await openForm(site);
      const { page } = form;
      const write = async (text: string): Promise<void> => {
        source(page).value = text;
        source(page).dispatch('input');
        page.tick(300);
        await form.settle();
      };
      named(page, 'edit')!.click();
      await form.settle();
      assert.equal(source(page).value, HEAD);
      if (way === 'edited') {
        await write(`${HEAD}# mine\n`);
      }
      enter(page, '_shared');
      await form.settle();
      await write(effort('medium'));
      named(page, 'save')!.click();
      const save = await form.next();
      if (way !== 'late') {
        await form.pass(save);
      }
      enter(page, 'app');
      await form.settle();
      if (way === 'edited') {
        assert.deepEqual([source(page).value, title(page)], [`${HEAD}# mine\n`, 'app · editing workflows/app.yaml · no saved file yet · unsaved changes']);
        return;
      }
      if (way === 'late') {
        assert.equal(source(page).value, HEAD);
        await form.pass(save);
        await form.settle();
      }
      assert.deepEqual([source(page).value, title(page), details(page, 'implement').Effort], [EXTENDS_SHARED, 'app · editing workflows/app.yaml · no saved file yet', 'medium · from the shared settings'], way);
      const text = `${EXTENDS_SHARED}steps:\n  simplify:\n    enabled: false\n`;
      await write(text);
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
      // Typed into the source, with the check's wait over; whether the field takes what a person types.
      const write = async (text: string): Promise<boolean> => {
        const takes = Reflect.get(source(page), 'readOnly') !== true;
        source(page).value = text;
        source(page).dispatch('input');
        page.tick(300);
        await page.flush();
        return takes;
      };
      if (way === 'edited') {
        named(page, 'edit')!.click();
        await form.settle();
        assert.equal(await write(`${HEAD}# mine\n`), true);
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
        named(page, 'edit')!.click();
        await form.settle();
        if (way === 'edited') {
          assert.equal(await write(`${HEAD}# mine, too\n`), true);
          await form.settle();
          assert.deepEqual([source(page).value, status(page), control(page, 'save').disabled], [`${HEAD}# mine, too\n`, waiting, true]);
          await form.pass(save);
          await form.settle();
          assert.deepEqual([source(page).value, control(page, 'save').disabled], [`${HEAD}# mine, too\n`, false]);
          // With the change taken back it is a text to start from again: today's, not the one it was.
          assert.equal(await write(HEAD), true);
          assert.equal(control(page, 'save')?.disabled ?? true, true);
          await form.settle();
          assert.deepEqual([source(page).value, title(page)], [EXTENDS_SHARED, 'app · editing workflows/app.yaml · no saved file yet']);
          return;
        }
        assert.deepEqual([await write(HEAD + ON), source(page).value, status(page)], [false, HEAD, waiting]);
        if (way === 'refused') {
          await writeFile(site.path('_shared'), effort('low'));
          await form.pass(save);
          assert.deepEqual([await write(HEAD + ON), source(page).value], [true, HEAD + ON]);
          return;
        }
        await form.pass(save);
        // The page and the text to start from are asked for; both answers are still to come.
        const asked = [await form.next(), await form.next()];
        assert.deepEqual(asked.map(({ path }) => path), ['api/workflows?workspace=app', OVERLAY_API]);
        assert.deepEqual([await write(HEAD + ON), source(page).value, status(page)], [false, HEAD, 'Reading the settings files again after another Save.']);
        named(page, 'save')!.click();
        if (way === 'read cut') {
          asked[1]!.fail('cut');
          await form.pass(asked[0]!);
        } else {
          await form.pass(asked[1]!);
          assert.deepEqual([await write(HEAD + ON), source(page).value], [false, HEAD]);
          await form.pass(asked[0]!);
        }
        await form.settle();
        assert.deepEqual([source(page).value, await textIn(site, 'app')], [EXTENDS_SHARED, null], way);
        assert.equal(await write(EXTENDS_SHARED + ON), true);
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

test('a value chosen in a workspace\'s unsaved draft that was the shared one until a Save under way changed it: the workspace\'s file states it, and does not take the new shared one', async () => {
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

test('the editor open while another entry\'s Save ends: the focus and the open details stay, at a starter read anew and where the read for it fails once', async () => {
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
      named(page, 'edit')!.click();
      await form.settle();
      select(page, 'implement');
      root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === 'implement')!.focus();
      assert.deepEqual([source(page).value, focusedStep(page)], [HEAD, 'implement']);
      await form.pass(save);
      if (failing) {
        const request = await form.next();
        assert.equal(request.path, 'api/workflows?workspace=app');
        request.fail('cut');
        await form.settle();
      } else {
        await form.settle();
        assert.equal(focusedStep(page), 'implement');
      }
      assert.deepEqual([source(page).value, heading(page), valueOf(rows(page).Effort!)], [EXTENDS_SHARED, 'Implement', 'medium · from the shared settings'], String(failing));
    });
  }
});

test('typed in the editor while the read after another entry\'s Save fails: the text stays, and the open details come back with the draft\'s check', async () => {
  await withSite(async (site) => {
    await site.put(effort('high'), EXTENDS_SHARED);
    const form = await openForm(site, '#workflow/implement');
    const { page } = form;
    await choose(form, IMPLEMENT_EFFORT, 'low');
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, '_shared');
    await form.settle();
    named(page, 'edit')!.click();
    await form.settle();
    select(page, 'implement');
    await form.pass(save);
    const read = await form.next();
    source(page).value = effort('max');
    source(page).dispatch('input');
    read.fail('cut');
    await form.settle();
    assert.deepEqual([source(page).value, heading(page), reached(page, 'Effort')], [effort('max'), 'Implement', 'Changes no workspace. app has its own value.']);
  });
});

test('the first shared Save ends while the read of the workspace in the open editor failed: its starter is read anew all the same, and Retry shows the preview over it', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site);
    const { page } = form;
    named(page, 'edit')!.click();
    await form.settle();
    enter(page, '_shared');
    await form.settle();
    source(page).value = effort('medium');
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    named(page, 'save')!.click();
    const save = await form.next();
    enter(page, 'app');
    for (let request = await form.next(); ; request = await form.next()) {
      if (request.path.startsWith('api/workflows')) {
        request.fail('cut');
        break;
      }
      await form.pass(request);
    }
    await form.settle();
    assert.equal(source(page).value, HEAD);
    await form.pass(save);
    await form.settle();
    assert.deepEqual([source(page).value, status(page)], [EXTENDS_SHARED, 'The draft passes its checks.']);
    named(page, 'retry')!.click();
    await form.settle();
    assert.equal(details(page, 'implement').Effort, 'medium · from the shared settings');
  });
});

test('from one workspace to all and back by the pair, at a step and at the plan check: the same details there, the focus on Back while the page is read and then on the step\'s name; an entry that lacks the step selects nothing; none at the workspace\'s own step, after the page was loaded anew, in Edit\'s preview and for somebody who cannot edit', async () => {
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
        assert.deepEqual([read.path, focused(page), root(page).querySelector('.wf-body')!.textContent], [`api/workflows?workspace=${asked}`, 'back', 'Loading the workflow…']);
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
    assert.deepEqual([heading(page), focused(page)], ['Where you act', 'back']);
    // Where the person moved the focus meanwhile it stays.
    select(page, 'implement');
    other(page).click();
    const read = await form.next();
    named(page, 'workspace')!.focus();
    await form.pass(read);
    assert.deepEqual([heading(page), focused(page)], ['Implement', 'workspace']);
    named(page, 'edit')!.click();
    await form.settle();
    select(page, 'implement');
    assert.deepEqual([heading(page), pair(page)], ['Implement', []]);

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
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ executablePath: chrome! });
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
  }, { others: [long], switched: [long] });
});

test('a step that only the unsaved draft of the other entry has: the pair waits for that draft\'s check, then opens its details with the focus on its name', async () => {
  await withSite(async (site) => {
    await site.put(HEAD, HEAD);
    const form = await openForm(site);
    const { page } = form;
    const draft = async (): Promise<void> => {
      named(page, 'edit')!.click();
      await form.settle();
      source(page).value = `${HEAD}insert_after:\n  - after: clean\n    step:\n      id: polish\n      executor: claude\n      action: simplify\n`;
      source(page).dispatch('input');
      page.tick(300);
      await form.settle();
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
    assert.deepEqual([heading(page), focused(page)], ['Where you act', 'back']);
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
    assert.deepEqual([entries(page), pair(page)], [['All workspaces', 'app*'], ['Only app*', 'All workspaces']]);
    other(page).click();
    await form.settle();
    assert.deepEqual([entries(page), pair(page), barShown(page), onRail(page, IMPLEMENT_EFFORT)], [['All workspaces*', 'app · not saved'], ['Only app · not saved', 'All workspaces*'], false, 'Effort high']);
    await choose(form, IMPLEMENT_EFFORT, 'max');
    const all = 'Implement, Effort: high · set for all workspaces → max · set for all workspaces. Changes 1 of 1 workspace: app.';
    assert.deepEqual(barLines(page), [all]);
    other(page).click();
    await form.settle();
    assert.deepEqual([entries(page), pair(page), barLines(page)], [['All workspaces · not saved', 'app*'], ['Only app*', 'All workspaces · not saved'], ['Implement, Effort: high · from the shared settings → low · set for this workspace']]);
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([await textIn(site, 'app'), await textIn(site, '_shared'), entries(page)], [over('low'), effort('high'), ['All workspaces · not saved', 'app*']]);

    // The other one's Save under way while this one is shown, in the steps and with Edit open.
    let level = 'max';
    for (const editing of [false, true]) {
      enter(page, '_shared');
      await form.settle();
      select(page, 'implement');
      if (editing) {
        level = 'medium';
        await choose(form, IMPLEMENT_EFFORT, level);
        named(page, 'edit')!.click();
        await form.settle();
      }
      named(page, 'save')!.click();
      const save = await form.next();
      assert.equal(save.path, 'api/workspaces/_shared/workflow-overlay');
      enter(page, 'app');
      await form.settle();
      if (!editing) {
        select(page, 'implement');
        assert.equal(pair(page)[1], 'All workspaces · not saved');
      }
      assert.deepEqual(entries(page), ['All workspaces · not saved', 'app*']);
      await form.pass(save);
      assert.deepEqual([entries(page), await textIn(site, '_shared'), await textIn(site, 'app')], [['All workspaces', 'app*'], effort(level), over('low')]);
      if (editing) {
        assert.equal(title(page), 'app · editing workflows/app.yaml');
      } else {
        assert.deepEqual(pair(page), ['Only app*', 'All workspaces']);
      }
    }
    named(page, 'cancel')!.click();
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
    assert.deepEqual([entries(page), pair(page), barShown(page), onRail(page, IMPLEMENT_EFFORT)], [['All workspaces', 'app*'], ['Only app*', 'All workspaces'], false, 'Effort low only here']);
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

test('a value that would break a workspace is refused by its name beside the control, in Edit, in the bar and by Save, and the draft stays as it was', async () => {
  await withSite(async (site) => {
    await site.put(undefined);
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    const refusal = 'docs would not pass its checks: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
    await choose(form, IMPLEMENT_EFFORT, 'low');
    const draft = barLines(page);
    await choose(form, REVISION, true);
    assert.deepEqual([noteOf(page, REVISION), offered(page, REVISION), barLines(page), barButtons(page)], [`Not changed. ${refusal}`, SWITCH, draft, ['Save', 'Undo all']]);
    named(page, 'edit')!.click();
    await form.settle();
    const text = source(page).value;
    assert.equal(text, effort('low'));
    source(page).value = `${text}planning:\n  plan_revision:\n    enabled: true\n`;
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    assert.deepEqual([status(page), named(page, 'save')!.disabled], [`The draft does not pass its checks (line 7, column 3): ${refusal}`, true]);
    // The page opened again shows that draft's state in the bar.
    root(page).querySelector('[data-back]')!.click();
    page.location.hash = '#workflow/_shared';
    page.window.dispatch('hashchange');
    await form.settle();
    assert.equal(barSays(page), `The draft does not pass its checks (line 7, column 3): ${refusal}`);

    // A draft that passed while docs had its rounds; they are gone when it is saved.
    named(page, 'cancel')!.click();
    named(page, 'cancel')!.click();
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
  }, { others: ['docs'], switched: ['docs'], entry: { plan_revision: { rounds: 4, force_majors: true }, last_review_skill: '/srv/skills/last-review', test_merged: true, e2e_command: 'npm run e2e', e2e_ports: [4100], handoff: 'off', auto_queue: true } });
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

test('the old engine under All workspaces: with all readers on it the steps have its sentence, no control and no word on who gets a value, the planning both; with only some on it they are named, but not at the last review\'s switch where it has a list of skills', async () => {
  const LAST = 'steps.last_review.enabled';
  const listed = file('classic', { steps: { last_review: { skills: ['code-review'] }, implement: { effort: 'low' } } });
  await withSite(async (site) => {
    await site.put(listed);
    // It runs on the new engine, but does not read the shared settings.
    await writeFile(site.path('blog'), HEAD);
    const { page } = await openForm(site, '#workflow/_shared:implement');
    const sentence = 'Every workspace that reads these settings runs on the old engine: its steps take the factory\'s settings. Values chosen here for a step count once a workspace runs on the new one.';
    assert.deepEqual([root(page).querySelector('.wp-railcard .wp-engine')!.textContent, settingsPart(page).querySelector('.wp-engine')!.textContent], [sentence, sentence]);
    assert.deepEqual([valueOf(rows(page).Effort!), root(page).querySelectorAll('.fm').length, onRail(page, IMPLEMENT_EFFORT)], ['Claude Code default', 0, undefined]);
    for (const key of ['implement', 'last_review']) {
      select(page, key);
      assert.doesNotMatch(settingsPart(page).textContent, /Changes/, key);
    }
    select(page, 'plan:task_check');
    assert.deepEqual([reached(page, 'Who checks'), offered(page, WHO).length], ['Changes 2 of 3 workspaces: app, docs. blog does not read the shared settings.', 3]);
  }, { old: true, others: ['blog', 'docs'], switched: ['blog'] });
  await withSite(async (site) => {
    for (const [text, says] of [[listed, 'Changes 2 of 2 workspaces: app, docs.'], [HEAD, 'Changes 1 of 2 workspaces: app. docs runs on the old engine, which does not read a step\'s settings.']] as const) {
      await site.put(text);
      const { page } = await openForm(site, '#workflow/_shared:last_review');
      assert.ok(settingsPart(page).querySelector('.wp-engine') === null);
      assert.deepEqual([reached(page, 'Enabled'), offered(page, LAST).length], [says, 2]);
      assert.equal(reached(page, 'Effort'), 'Changes 1 of 2 workspaces: app. docs runs on the old engine, which does not read a step\'s settings.');
    }
  }, { others: ['docs'] });
});

test('the words of All workspaces beside a workspace\'s own: the lede, the rows, "off", what a file may change, the line above the YAML, Edit and the editor, a file that is not valid', async () => {
  await withSite(async (site) => {
    const body: Body = { steps: { simplify: { enabled: false }, claude_review: { effort: null } }, planning: { task_check: { enabled: false } }, insert_after: [adds('tidy', 'clean')] };
    const words = async (entry: '_shared' | 'app'): Promise<Record<string, unknown>> => {
      const form = await openForm(site, entry === '_shared' ? '#workflow/_shared' : '#workflow');
      const { page } = form;
      const part = (name: string): FakeElement => root(page).querySelectorAll('.wf-inspector .wf-part').find((node) => node.querySelector('h4')!.textContent.includes(name))!;
      const lede = title(page);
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
      const yaml = yamlLine(page);
      const edit = named(page, 'edit')!.getAttribute('title');
      const others = ['handover', 'e2e'].flatMap((key) => Object.keys(details(page, key)).filter((name) => /Hand-over|ports/.test(name) && name !== 'Hand-over by default'));
      await choose(form, 'steps.claude_review.effort', 'low');
      const [line] = barLines(page);
      const rail = onRail(page, 'steps.claude_review.effort');
      named(page, 'edit')!.click();
      await form.settle();
      const head = title(page);
      // The preview's words while the page's read of this entry is to come, and after it failed.
      enter(page, entry === 'app' ? '_shared' : 'app');
      await form.settle();
      enter(page, entry);
      await form.pass(await form.next());
      const waits = root(page).querySelector('.we-panes')!.textContent;
      (await form.next()).fail('cut');
      await page.flush();
      const failed = root(page).querySelector('.we-panes')!.textContent;
      return { lede, names, controls, simplify, rule, may, without, tags: [...new Set(tags)], checks: checks.includes('Automatic checks off in this workspace'), yaml, edit, others, line, rail, head, waits, failed };
    };
    const yaml = (files: string): string => `Read-only: template classic, schema version 1, ${files}; without command bodies, credentials or settings' values.`;
    const may = 'may change "a step\'s fields, an optional step on or off, a step added after a named one."';
    const without = (name: string): string[] => [`It has no switch. For one, add the line "optional: true" to this step in workflows/${name}.yaml.`];
    await site.put(file('classic', body), file('classic', body));
    assert.deepEqual(await words('_shared'), {
      lede: 'The shared settings: these values hold for every workspace that does not set its own.', names: ['Automatic checks', 'Who checks', 'Revision', 'Rounds'], controls: [2, 2],
      simplify: 'off · set for all workspaces', rule: 'What the shared settings may change', may: `The shared settings ${may}`, without: [...without('_shared')], tags: ['off'], checks: false,
      yaml: yaml('with the shared settings'), edit: 'Edit workflows/_shared.yaml, the settings of all workspaces', others: ['Hand-over', 'End-to-end ports'],
      line: 'Claude review, Effort: high · the factory\'s own, as the shared file says → low · set for all workspaces. Changes no workspace. app does not read the shared settings.', rail: 'Effort low not saved',
      head: 'All workspaces · editing workflows/_shared.yaml · unsaved changes', waits: 'The workflow preview appears once the settings are read.', failed: 'The settings could not be read (cut). The preview needs them.Retry',
    });
    assert.deepEqual(await words('app'), {
      lede: 'From your request to a merge in app. You act at the request, the grilling and the plan approval; after Start only when the factory asks.', names: ['Automatic checks in this workspace', 'Who checks', 'Revision in this workspace', 'Rounds'], controls: [2, 2],
      simplify: 'off · set for this workspace', rule: 'What the workspace overlay may change', may: `A workspace overlay ${may}`, without: without('app'), tags: ['off in this workspace'], checks: true,
      yaml: yaml('with the workspace overlay'), edit: 'Edit workflows/app.yaml, the workspace\'s overlay', others: ['Hand-over in this workspace', 'The workspace\'s end-to-end ports'],
      line: 'Claude review, Effort: high · the factory\'s own, as this workspace\'s file says → low · set for this workspace', rail: 'Effort low only here, not saved',
      head: 'app · editing workflows/app.yaml · unsaved changes', waits: 'The workflow preview appears once the workspace\'s settings are read.', failed: 'The workspace\'s settings could not be read (cut). The preview needs them.Retry',
    });
    // Nothing under All workspaces speaks of one, but what is true of each.
    const { page } = await openForm(site, '#workflow/_shared');
    for (const key of root(page).querySelectorAll('.wp-railcard button[data-wfstep]').map((node) => node.dataset.wfstep!)) {
      select(page, key);
      assert.doesNotMatch(root(page).textContent, /this workspace|only here|The workspace's end-to-end ports|workspace overlay/i, key);
    }

    await site.put(undefined, undefined);
    for (const [hash, files] of [['#workflow/_shared', 'no shared settings'], ['#workflow', 'no workspace overlay']] as const) {
      assert.equal(yamlLine((await openForm(site, hash)).page), yaml(files));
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
      return planner(page);
    };
    assert.deepEqual(planner(page), [`Skills: prototype · ${all}`]);
    named(page, 'edit')!.click();
    await form.settle();
    const factory = 'Skills: grilling, prototype · the factory\'s own';
    assert.deepEqual(await draft(lists()), [factory]);
    assert.deepEqual(await draft(lists(['tdd', 'grilling'])), [`Skills: tdd, grilling · ${all}`]);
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

test('a shared file that is not valid is mended in Edit under All workspaces, with the workspaces that read it; then a workspace shows its value again', async () => {
  await withSite(async (site) => {
    await site.put(`${HEAD}nope: 1\n`, EXTENDS_SHARED);
    await writeFile(site.path('blog'), HEAD);
    await writeFile(site.path('docs'), over('high'));
    const form = await openForm(site, '#workflow/_shared');
    const { page } = form;
    named(page, 'edit')!.click();
    await form.settle();
    assert.equal(status(page), 'The draft does not pass its checks (line 3, column 1): Unknown field.');
    source(page).value = effort('low');
    source(page).dispatch('input');
    page.tick(300);
    await form.settle();
    // Who gets the values is said before Save, in the preview and in the steps.
    const says = ['Changes 1 of 3 workspaces: app. docs has its own value. blog does not read the shared settings.', 'Changes 2 of 3 workspaces: app, docs. blog does not read the shared settings.'];
    const told = (): Array<string | undefined> => [['implement', 'Effort'], ['plan:task_check', 'Who checks']].map(([key, row]) => {
      select(page, key!);
      return reached(page, row!);
    });
    assert.deepEqual([await textIn(site, '_shared'), told()], [`${HEAD}nope: 1\n`, says]);
    named(page, 'steps')!.click();
    assert.deepEqual(told(), says);
    named(page, 'edit')!.click();
    await form.settle();
    named(page, 'save')!.click();
    await form.settle();
    assert.deepEqual([status(page), await textIn(site, '_shared'), told()], ['Saved workflows/_shared.yaml.', effort('low'), says]);
    enter(page, 'app');
    await form.settle();
    assert.equal(details(page, 'implement').Effort, 'low · from the shared settings');
  }, { others: ['blog', 'docs'], switched: ['docs'] });
});
