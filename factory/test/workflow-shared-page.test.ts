// The settings all workspaces share (workflows/_shared.yaml) on the Workflow page and in its editor:
// each value names the file that set it, in the answer and in the page's words (the planning values,
// a step's own model and effort); the line above the YAML names the files that take part; a fault in
// the shared file is named with its line on the page, and before its message in Preview and Save,
// never quoted; the editor's first text extends the shared file wherever its entry exists. The page
// is the fake one of test/support/fake-dom.ts, its reads and posts answered by a real dashboard over
// a settings folder of the test's own.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { stringify } from 'yaml';
import { loadConfig } from '../src/config.js';
import { type RunningDashboard, startDashboard } from '../src/dashboard.js';
import { projectWorkflowView, type WorkflowViewSelection, type WorkflowViewStep } from '../src/dashboard-workflow.js';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { buildWorkflow } from '../src/workflow.js';
import { act, fakeActions, fetchRaw } from './support/dashboard-client.js';
import { type FakeElement, loadPage, type Page } from './support/fake-dom.js';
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

// A dashboard with the editor on it, over a settings folder with the workspace app.
async function withSite(work: (site: Site) => Promise<void>): Promise<void> {
  const name = `shared-page-${counter++}`;
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, env.config);
  await mkdir(join(env.config, 'workflows'));
  await mkdir(env.state, { recursive: true });
  const config = loadConfig({ HOME: env.home, SF_STATE_DIR: env.state, SF_GATE: 'off', SF_CLAUDE_REVIEW: 'always' });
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

// The page's workflow requests answered by the dashboard until it makes no more.
async function deliver(page: Page, { dashboard }: Site, from = 0): Promise<number> {
  let next = from;
  await page.flush();
  while (next < page.requests.length) {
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

// The Workflow page opened, its first read still to be answered.
async function openPage(): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [] } : undefined));
  page.location.hash = '#workflow';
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

// The settings a step's or a planning stage's details show, by name.
function details(page: Page, key: string): Record<string, string> {
  root(page).querySelectorAll('.wp-railcard button[data-wfstep]').find((node) => node.dataset.wfstep === key)!.click();
  const part = root(page).querySelectorAll('.wf-inspector .wf-part').find((node) => node.querySelector('h4')!.textContent === 'Settings')!;
  const cells = part.querySelectorAll('dt, dd').map((node) => node.textContent);
  return Object.fromEntries(cells.flatMap((name, index) => (index % 2 === 0 ? [[name, cells[index + 1]!]] : [])));
}

// Each planning value a settings file can set: its stage and field, the value of the shared file and
// the workspace's, and its row in the details with the words of each.
const VALUES: Array<{ stage: string; field: string[]; shared: unknown; own: unknown; row: string; words: [string, string] }> = [
  { stage: 'task_check', field: ['enabled'], shared: false, own: true, row: 'Automatic checks in this workspace', words: ['off', 'on'] },
  { stage: 'task_check', field: ['executor'], shared: 'codex', own: 'claude', row: 'Who checks', words: ['Codex alone', 'Claude alone'] },
  { stage: 'task_check', field: ['claude', 'model'], shared: 'claude-common', own: 'claude-own', row: 'Claude model', words: ['claude-common', 'claude-own'] },
  { stage: 'task_check', field: ['claude', 'effort'], shared: 'medium', own: 'low', row: 'Claude effort', words: ['medium', 'low'] },
  { stage: 'task_check', field: ['codex', 'model'], shared: 'gpt-common', own: 'gpt-own', row: 'Codex model', words: ['gpt-common', 'gpt-own'] },
  { stage: 'task_check', field: ['codex', 'effort'], shared: 'medium', own: 'low', row: 'Codex effort', words: ['medium', 'low'] },
  { stage: 'plan_revision', field: ['enabled'], shared: true, own: false, row: 'Revision in this workspace', words: ['on', 'off'] },
  { stage: 'plan_revision', field: ['executor'], shared: 'codex', own: 'codex', row: 'Who revises', words: ['codex', 'codex'] },
  { stage: 'plan_revision', field: ['rounds'], shared: 4, own: 2, row: 'Rounds', words: ['4', '2'] },
  { stage: 'plan_revision', field: ['model'], shared: 'gpt-common', own: 'gpt-own', row: 'Codex model', words: ['gpt-common', 'gpt-own'] },
  { stage: 'plan_revision', field: ['effort'], shared: 'high', own: 'low', row: 'Codex effort', words: ['high', 'low'] },
  { stage: 'approval', field: ['mode'], shared: 'required', own: 'advisory', row: 'Approval mode', words: ['required', 'advisory'] },
  { stage: 'request', field: ['planning_source'], shared: 'jira', own: 'planner', row: 'Plan source', words: ['a Jira issue', 'a planner session'] },
];
const nameOf = ({ stage, field }: (typeof VALUES)[number]): string => [stage, ...field].join('.');

// The planning block of a settings file with these values.
function planning(values: typeof VALUES, of: 'shared' | 'own'): Body {
  const block: Record<string, Record<string, unknown>> = {};
  for (const value of values) {
    const stage = block[value.stage] ??= {};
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

test('the planning values: each one the shared file set is shared in the answer and "Shared settings" on the page; the one the workspace states is its overlay\'s, the others stay shared; a file that extends the template names no shared one', async () => {
  await withSite(async (site) => {
    const common = file('classic', planning(VALUES, 'shared'));
    const all = (source: string) => Object.fromEntries(VALUES.map((value) => [nameOf(value), source]));
    // changed: the values the workspace states over the shared file; none: no file of its own.
    const check = async (changed: typeof VALUES): Promise<void> => {
      await site.put(common, changed.length === 0 ? undefined : file('shared', planning(changed, 'own')));
      const expected = { ...all('shared'), ...Object.fromEntries(changed.map((value) => [nameOf(value), 'overlay'])) };
      assert.deepEqual(sources(await readOk(site)), expected);
      const page = await shownPage(site);
      const rows = Object.fromEntries([...new Set(VALUES.map(({ stage }) => stage))].map((stage) => [stage, details(page, `plan:${stage}`)]));
      for (const value of VALUES) {
        const own = changed.includes(value);
        const where = `${own ? 'Workspace overlay' : 'Shared settings'}${value.stage === 'plan_revision' ? `: planning.plan_revision.${value.field[0]}` : ''}`;
        assert.equal(rows[value.stage]![value.row], `${value.words[own ? 1 : 0]} (${where})`, `${nameOf(value)}, changed: ${changed.map(nameOf).join(' ')}`);
      }
      // The plan check's own row about the revision says the cap's file too; the canvas names none.
      const cap = changed.some((value) => nameOf(value) === 'plan_revision.rounds') ? '2 (planning.plan_revision.rounds, Workspace overlay)' : '4 (planning.plan_revision.rounds, Shared settings)';
      const off = changed.some((value) => nameOf(value) === 'plan_revision.enabled');
      assert.ok(rows.task_check!['Plan revision']!.includes(off ? 'off in this workspace' : cap), rows.task_check!['Plan revision']);
      assert.doesNotMatch(root(page).querySelector('.wp-railcard')!.textContent, /Shared settings|Workspace overlay/);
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
    assert.deepEqual([details(first, 'implement').Model, details(first, 'implement').Effort], ['common (this step, Shared settings)', 'high (this step, Shared settings)']);

    await site.put(shared, file('shared', { steps: { implement: { effort: 'low' }, claude_review: { model: 'own', effort: 'high' }, polish: { model: 'own' }, simplify: { model: null } } }));
    const changed = await readOk(site);
    assert.deepEqual(own(stepIn(changed, 'implement')), ['common', 'step', 'shared', 'low', 'step', 'overlay']);
    // The same number the shared file has, stated by the workspace: the workspace's.
    assert.deepEqual(own(stepIn(changed, 'claude_review')), ['own', 'step', 'overlay', 'high', 'step', 'overlay']);
    assert.deepEqual(own(stepIn(changed, 'polish')), ['own', 'step', 'overlay', 'high', 'step', 'shared']);
    // Set back to none, and never set: no value of the step's own, so no file.
    assert.deepEqual([stepIn(changed, 'simplify').model, stepIn(changed, 'simplify').model_in, stepIn(changed, 'fix').model_in, stepIn(changed, 'fix').effort_in], [null, null, null, null]);
    const page = await shownPage(site);
    assert.deepEqual([details(page, 'implement').Model, details(page, 'implement').Effort], ['common (this step, Shared settings)', 'low (this step, Workspace overlay)']);
    assert.deepEqual([details(page, 'polish').Model, details(page, 'polish').Effort], ['own (this step, Workspace overlay)', 'high (this step, Shared settings)']);
    assert.doesNotMatch(root(page).querySelector('.wp-railcard')!.textContent, /this step|Shared settings|Workspace overlay/);

    // The classic template gives no step a value of its own: the same template with one.
    const template = (await readFile(CLASSIC, 'utf8')).replace(/( +- id: implement\n +executor: claude\n +action: implement\n +model:) null\n/, '$1 from-template\n');
    const loaded = buildWorkflow('classic', template, { workspace: 'app', text: file('classic', { steps: { implement: { effort: 'low' } } }) });
    const selection = projectWorkflowView('app', loaded, { read_checkout: '/srv/app' }, site.config);
    assert.deepEqual(own(stepIn(selection, 'implement')), ['from-template', 'step', null, 'low', 'step', 'overlay']);
    const templated = await openPage();
    templated.requests.find((request) => request.path === 'api/workflows')!.respond(200, { workspaces: ['app'], selection, can_edit_overlay: false });
    await templated.flush();
    assert.deepEqual([details(templated, 'implement').Model, details(templated, 'implement').Effort], ['from-template (this step)', 'low (this step, Workspace overlay)']);
  });
});

test('a step\'s skills: its own list with the settings file that set it, an empty one too, else its role\'s as Settings > Skills has it now, none where the launch uses none; Preview and Save refuse a skill that is not installed and a list at such a step', async () => {
  await withSite(async (site) => {
    const skills = (selection: Ok, id: string): unknown[] => { const step = stepIn(selection, id); return [step.skills, step.skills_from, step.skills_in]; };
    const shared = file('classic', { steps: { fix: { skills: ['tdd'] }, claude_review: { skills: ['code-review', 'grilling'] } } });
    await site.put(shared, file('shared', { steps: { claude_review: { skills: [] } } }));
    await writeFile(join(site.config.stateDir, 'skill-roles.json'), JSON.stringify({ version: 1, roles: { codex_gate: ['prototype'] } }));
    const selection = await readOk(site);
    const implementer = ['implement', 'tdd', 'code-review', 'grilling'];
    assert.deepEqual(['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate'].map((id) => skills(selection, id)), [
      [implementer, 'role', null], [['tdd'], 'step', 'shared'], [implementer, 'role', null], [[], 'step', 'overlay'], [['prototype'], 'role', null],
    ]);
    assert.deepEqual(['simplify', 'last_review', 'tests', 'commit'].map((id) => skills(selection, id)), Array(4).fill([[], null, null]));
    const page = await shownPage(site);
    assert.deepEqual(['implement', 'fix', 'claude_review', 'codex_gate', 'simplify'].map((id) => details(page, id).Skills), [
      'implement, tdd, code-review, grilling (Settings → Skills)', 'tdd (this step, Shared settings)', 'none (this step, Workspace overlay)', 'prototype (Settings → Skills)', undefined,
    ]);

    // The template's own list is the step's, with no settings file's name.
    const template = (await readFile(CLASSIC, 'utf8')).replace(/( +- id: implement\n( +)executor: claude\n)/, '$1$2skills: [tdd]\n');
    const byTemplate = projectWorkflowView('app', buildWorkflow('classic', template), { read_checkout: '/srv/app' }, site.config);
    assert.deepEqual(skills(byTemplate, 'implement'), [['tdd'], 'step', null]);
    const templated = await openPage();
    templated.requests.find((request) => request.path === 'api/workflows')!.respond(200, { workspaces: ['app'], selection: byTemplate, can_edit_overlay: false });
    await templated.flush();
    assert.equal(details(templated, 'implement').Skills, 'tdd (this step)');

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
    await check([['tdd'], 'step', 'shared'], 'tdd (this step, Shared settings)', false);
    await site.put(list('classic', ['tdd']), list('shared', ['grilling', 'tdd']));
    await check([['grilling', 'tdd'], 'step', 'overlay'], 'grilling, tdd (this step, Workspace overlay)', false);
    await site.put(list('classic', ['tdd']), list('shared', []));
    await check([[], 'step', 'overlay'], 'none (this step, Workspace overlay)', false);
    await site.put(list('classic', []));
    await check([[], 'step', 'shared'], 'none (this step, Shared settings)', false);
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
    assert.equal(details(good, 'implement').Model, 'common (this step, Shared settings)');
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
    assert.equal(root(broken).querySelector('textarea'), null);

    await site.put(undefined);
    assert.deepEqual(await overlayRead(), { content: null, sha256: null });
    const [plain] = await edit();
    opened(plain, EXTENDS_CLASSIC, ['schema_version: 1', 'extends: classic'], 'The draft passes its checks.');
  });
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
