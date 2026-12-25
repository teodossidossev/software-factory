// Where the installed skills are used (src/skill-uses.ts): the lists in force of every registered
// workspace, as the Workflow page's own read gives them, for GET api/skills and sf skills. On real
// settings folders in temp directories, with a fake installation of skills; the lines of the command are
// what most cases compare, being the shortest form that names each place and workspace.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { readWorkflowView } from '../src/dashboard-workflow.js';
import { saveRegistry, type WorkspaceEntry } from '../src/registry.js';
import { skillsForClients, skillsLines, type SkillsView, skillsView } from '../src/skill-uses.js';

const SKILLS = ['code-review', 'grilling', 'implement', 'prototype', 'tdd'];

// What a case has: the workspaces (their entries' own settings), the workflow files by name (_shared: the
// shared one), the installed skills and more environment.
interface Setup { workspaces?: Record<string, Partial<WorkspaceEntry>>; files?: Record<string, string[]>; skills?: string[]; env?: Record<string, string> }
interface Site { root: string; config: string; repoOf: (workspace: string) => string }

const fileText = (base: 'classic' | 'shared', lines: string[]): string => ['schema_version: 1', `extends: ${base}`, ...lines, ''].join('\n');

// The site of a setup while work runs, with the process's environment pointed at it: skillsView reads the
// skills' folder, the settings folder and the coordinator's workspace there. The machine's own SF_ values
// are out of the way meanwhile.
async function withSite(setup: Setup, work: (site: Site) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-skill-uses-')));
  const { workspaces = { app: {} }, files = {}, skills = SKILLS, env = {} } = setup;
  const config = join(root, 'config');
  const repoOf = (workspace: string): string => join(root, 'repos', workspace);
  for (const skill of skills) {
    await mkdir(join(root, 'agents', 'skills', skill), { recursive: true });
    await writeFile(join(root, 'agents', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: The ${skill} skill\n---\n\nText.\n`);
  }
  await mkdir(join(root, 'agents'), { recursive: true });
  await writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: Object.fromEntries(skills.map((skill) => [skill, { source: 'owner/skills', updatedAt: '2026-11-10T08:00:00.000Z' }])) }));
  for (const name of Object.keys(workspaces)) {
    await mkdir(repoOf(name), { recursive: true });
    execFileSync('git', ['init', '-q', repoOf(name)]);
  }
  await mkdir(join(config, 'workflows'), { recursive: true });
  if (Object.keys(workspaces).length > 0) {
    await saveRegistry({ workspaces: Object.fromEntries(Object.entries(workspaces).map(([name, entry]) => [name, { read_checkout: repoOf(name), ...entry }])) }, config);
  }
  for (const [name, lines] of Object.entries(files)) {
    await writeFile(join(config, 'workflows', `${name}.yaml`), fileText(name !== '_shared' && files._shared !== undefined ? 'shared' : 'classic', lines));
  }
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('SF_')));
  const clear = (): void => Object.keys(process.env).filter((key) => key.startsWith('SF_')).forEach((key) => delete process.env[key]);
  clear();
  Object.assign(process.env, { SF_CONFIG_DIR: config, SF_SKILLS_DIR: join(root, 'agents', 'skills'), SF_STATE_DIR: join(root, 'state'), ...env });
  try {
    await work({ root, config, repoOf });
  } finally {
    clear();
    Object.assign(process.env, saved);
    await rm(root, { recursive: true, force: true });
  }
}

// The lines on the uses: used, missing and unread.
const lines = (view: SkillsView): string[] => skillsLines(view).filter((line) => /^(?:used|missing|unread): /.test(line));
const linesAt = async (setup: Setup): Promise<string[]> => {
  let found: string[] = [];
  await withSite(setup, async () => {
    found = lines(await skillsView());
  });
  return found;
};
const usedAt = async (setup: Setup, skill: string): Promise<string | undefined> => (await linesAt(setup)).find((line) => line.startsWith(`used: ${skill}: `))?.slice(`used: ${skill}: `.length);

// The template's lists, of one workspace or of all.
const TEMPLATE = (of: string): string[] => [
  `used: code-review: implement, fix, claude_review, codex_gate, mr_text (${of})`,
  `used: grilling: planning.planner_session, implement, fix, mr_text (${of})`,
  `used: implement: implement, fix, mr_text (${of})`,
  `used: prototype: planning.planner_session (${of})`,
  `used: tdd: implement, fix, mr_text (${of})`,
];

test('without a file the template\'s lists count, in the order of the Workflow page: the planning, then the job; every workspace of several is "all workspaces", the only one is named', async () => {
  assert.deepEqual(await linesAt({}), TEMPLATE('app'));
  assert.deepEqual(await linesAt({ workspaces: { web: {}, app: {} } }), TEMPLATE('all workspaces'));
});

test('a shared list counts for every workspace, an own list for its workspace alone, an empty one for none; the places with the same workspaces share an entry, in the order in which they first come up', async () => {
  await withSite({
    workspaces: { web: {}, app: {}, zoo: {} },
    files: { _shared: ['steps:', '  codex_gate: {skills: [tdd]}'], app: ['steps:', '  implement: {skills: [prototype]}', '  fix: {skills: []}'], web: ['steps:', '  claude_review: {skills: [tdd]}'] },
  }, async () => {
    const view = await skillsView();
    const place = (step: string) => ({ step, label: null, agent: null });
    assert.deepEqual(view.skills.map(({ name, used_by }) => [name, used_by]), [
      ['code-review', [
        { places: [place('claude_review')], workspaces: ['app', 'zoo'], all: false },
        { places: [place('mr_text')], workspaces: ['app', 'web', 'zoo'], all: true },
        { places: [place('implement'), place('fix')], workspaces: ['web', 'zoo'], all: false },
      ]],
      ['grilling', [
        { places: [{ step: 'plan:planner_session', label: 'Planner session', agent: null }, place('mr_text')], workspaces: ['app', 'web', 'zoo'], all: true },
        { places: [place('implement'), place('fix')], workspaces: ['web', 'zoo'], all: false },
      ]],
      ['implement', [
        { places: [place('mr_text')], workspaces: ['app', 'web', 'zoo'], all: true },
        { places: [place('implement'), place('fix')], workspaces: ['web', 'zoo'], all: false },
      ]],
      ['prototype', [
        { places: [{ step: 'plan:planner_session', label: 'Planner session', agent: null }], workspaces: ['app', 'web', 'zoo'], all: true },
        { places: [place('implement')], workspaces: ['app'], all: false },
      ]],
      ['tdd', [
        { places: [place('codex_gate'), place('mr_text')], workspaces: ['app', 'web', 'zoo'], all: true },
        { places: [place('implement'), place('fix')], workspaces: ['web', 'zoo'], all: false },
        { places: [place('claude_review')], workspaces: ['web'], all: false },
      ]],
    ]);
    assert.deepEqual([view.missing, view.unread], [[], []]);
    assert.equal(lines(view).at(-1), 'used: tdd: codex_gate, mr_text (all workspaces); implement, fix (web, zoo); claude_review (web)');
  });
});

test('a step of the workspace\'s own counts where it is; a step that is off does not, Simplify by SF_SIMPLIFY too', async () => {
  const own = ['insert_after:', '  - after: implement', '    step: {id: human_review, executor: claude, action: skill, skills: [prototype], findings: fix}'];
  assert.equal(await usedAt({ files: { app: own } }, 'prototype'), 'planning.planner_session, human_review (app)');
  // Off by the file: the gate; on by it, and off again: the added step.
  const off = await linesAt({ files: { app: ['steps:', '  codex_gate: {enabled: false}', '  implement: {skills: []}'] } });
  assert.equal(off[0], 'used: code-review: fix, claude_review, mr_text (app)');
  const simplify = { files: { app: ['steps:', '  simplify: {skills: [prototype]}'] } };
  assert.equal(await usedAt({ ...simplify, env: { SF_SIMPLIFY: 'on' } }, 'prototype'), 'planning.planner_session, simplify (app)');
  assert.equal(await usedAt({ ...simplify, env: { SF_SIMPLIFY: 'off' } }, 'prototype'), 'planning.planner_session (app)');
});

test('a step that reads the plan counts as one of the job, right after the plan check and before the plan revision; one that is off does not', async () => {
  const files = (enabled: string): Record<string, string[]> => ({
    app: [
      'planning:', '  task_check: {executor: both, claude: {skills: [audits]}, codex: {skills: [audits]}}', '  plan_revision: {enabled: true, rounds: 2, skills: [audits]}', 'insert_after:',
      `  - {after: task_check, step: {id: plan_security, executor: claude, action: skill, skills: [audits, reads], optional: true${enabled}}}`,
      '  - {after: implement, step: {id: human_review, executor: claude, action: skill, skills: [audits], findings: fix}}',
    ],
  });
  const skills = [...SKILLS, 'audits', 'reads'];
  await withSite({ files: files(''), skills }, async () => {
    const view = await skillsView();
    const usedBy = (skill: string): unknown => view.skills.find(({ name }) => name === skill)!.used_by;
    const check = (agent: string) => ({ step: 'plan:task_check', label: 'Plan check', agent });
    const [reads, job] = ['plan_security', 'human_review'].map((step) => ({ step, label: null, agent: null }));
    assert.deepEqual(usedBy('reads'), [{ places: [reads], workspaces: ['app'], all: false }]);
    assert.deepEqual(usedBy('audits'), [{ places: [check('claude'), check('codex'), reads, { step: 'plan:plan_revision', label: 'Plan revision', agent: null }, job], workspaces: ['app'], all: false }]);
    assert.ok(lines(view).includes('used: reads: plan_security (app)'));
  });
  assert.equal(await usedAt({ files: files(', enabled: false'), skills }, 'reads'), undefined);
  assert.equal(await usedAt({ files: files(', enabled: false'), skills }, 'audits'), 'planning.task_check.claude, planning.task_check.codex, planning.plan_revision, human_review (app)');
});

test('at the plan check the list of each agent that checks there counts, also while the automatic checks are off', async () => {
  // A list for each agent, by the executor of the file, or none there.
  const setup = (executor: string | null, env: Record<string, string> = {}): Setup => ({
    env, skills: [...SKILLS, 'by-claude', 'by-codex'],
    files: { app: ['planning:', '  task_check:', ...(executor === null ? [] : [`    executor: ${executor}`]), '    claude: {skills: [by-claude]}', '    codex: {skills: [by-codex]}'] },
  });
  const checking = async (of: Setup): Promise<string[]> => (await linesAt(of)).filter((line) => line.startsWith('used: by-'));
  const [claude, codex] = ['used: by-claude: planning.task_check.claude (app)', 'used: by-codex: planning.task_check.codex (app)'] as const;
  assert.deepEqual(await checking(setup('both')), [claude, codex]);
  assert.deepEqual(await checking(setup('claude')), [claude]);
  assert.deepEqual(await checking(setup('codex')), [codex]);
  // Without an executor: Claude, with Codex beside it unless SF_TASK_CHECK_CODEX is off.
  assert.deepEqual(await checking(setup(null, { SF_TASK_CHECK_CODEX: 'auto' })), [claude, codex]);
  assert.deepEqual(await checking(setup(null, { SF_TASK_CHECK_CODEX: 'off' })), [claude]);
  assert.deepEqual(await checking(setup('both', { SF_TASK_CHECK_AUTO: 'off' })), [claude, codex]);
  // The agent is named, one that checks alone too.
  await withSite(setup('codex'), async () => {
    const used = (await skillsView()).skills.find(({ name }) => name === 'by-codex')!.used_by;
    assert.deepEqual(used, [{ places: [{ step: 'plan:task_check', label: 'Plan check', agent: 'codex' }], workspaces: ['app'], all: false }]);
  });
});

test('the plan revision\'s list counts where a revision runs: it is on with rounds and the automatic checks are on, on this machine and in the workspace', async () => {
  const at = (revision: string, more: { check?: string; env?: Record<string, string> } = {}): Promise<string | undefined> => usedAt({
    env: more.env ?? {}, skills: [...SKILLS, 'revises'],
    files: { app: ['planning:', `  plan_revision: {${revision}skills: [revises]}`, ...(more.check === undefined ? [] : [`  task_check: {${more.check}}`])] },
  }, 'revises');
  assert.equal(await at('enabled: true, rounds: 2, '), 'planning.plan_revision (app)');
  // Off by the file, and by default.
  assert.equal(await at('enabled: false, rounds: 2, '), undefined);
  assert.equal(await at(''), undefined);
  assert.equal(await at('enabled: true, rounds: 2, ', { check: 'enabled: false' }), undefined);
  assert.equal(await at('enabled: true, rounds: 2, ', { env: { SF_TASK_CHECK_AUTO: 'off' } }), undefined);
});

test('ChatGPT\'s own list, the shared file\'s, is named beside the planning copy\'s where the two differ', async () => {
  await withSite({
    workspaces: { app: {}, web: {} }, skills: [...SKILLS, 'shared-plans', 'own-plans'],
    files: { _shared: ['planning: {planner_session: {skills: [shared-plans]}}'], app: ['planning: {planner_session: {skills: [own-plans]}}'] },
  }, async () => {
    const view = await skillsView();
    const session = (agent: string | null) => [{ step: 'plan:planner_session', label: 'Planner session', agent }];
    assert.deepEqual(view.skills.filter(({ name }) => name.endsWith('-plans')).map(({ name, used_by }) => [name, used_by]), [
      ['own-plans', [{ places: session('claude'), workspaces: ['app'], all: false }]],
      ['shared-plans', [{ places: session('chatgpt'), workspaces: ['app'], all: false }, { places: session(null), workspaces: ['web'], all: false }]],
    ]);
    assert.deepEqual(lines(view).filter((line) => line.includes('-plans')), [
      'used: own-plans: planning.planner_session (app)', 'used: shared-plans: planning.planner_session for ChatGPT (app); planning.planner_session (web)',
    ]);
  });
});

test('a workspace whose workflow cannot be loaded is named and the others count, never as "all"; one whose checkout is gone counts', async () => {
  await withSite({ workspaces: { api: {}, app: {}, web: {} }, files: { api: ['steps: {nothing: {effort: low}}'] } }, async ({ repoOf }) => {
    await rm(repoOf('web'), { recursive: true });
    const view = await skillsView();
    assert.deepEqual(view.unread, ['api']);
    assert.deepEqual(lines(view), [...TEMPLATE('app, web'), 'unread: api: its workflow cannot be read (sf workflow validate api says why)']);
  });
});

test('a skill of the template\'s list that is not installed is missing, with its uses; one that a settings file names makes its workspace unread', async () => {
  const skills = SKILLS.filter((skill) => skill !== 'prototype' && skill !== 'grilling');
  assert.deepEqual(await linesAt({ workspaces: { app: {}, web: {} }, skills }), [
    ...TEMPLATE('all workspaces').filter((line) => !/^used: (?:prototype|grilling):/.test(line)),
    'missing: grilling: planning.planner_session, implement, fix, mr_text (all workspaces); not installed, so it is passed over',
    'missing: prototype: planning.planner_session (all workspaces); not installed, so it is passed over',
  ]);
  const view = await linesAt({ workspaces: { app: {}, web: {} }, files: { app: ['steps: {fix: {skills: [absent]}}'] } });
  assert.deepEqual(view, [...TEMPLATE('web'), 'unread: app: its workflow cannot be read (sf workflow validate app says why)']);
});

test('without a registry no skill is in use; a registry that cannot be read is the view\'s error', async () => {
  await withSite({ workspaces: {} }, async ({ config }) => {
    const view = await skillsView();
    assert.deepEqual([view.skills.map(({ used_by }) => used_by), view.missing, view.unread], [SKILLS.map(() => []), [], []]);
    await writeFile(join(config, 'workspaces.json'), '{ nope');
    await assert.rejects(skillsView(), { code: 'registry_invalid' });
  });
});

test('the view goes by the settings it is given, as the Workflow page\'s read does, and counts the steps and lists that page shows; no absolute path is in the dashboard\'s form', async () => {
  await withSite({ workspaces: { 'software-factory': {}, app: {} }, files: { app: ['steps:', '  simplify: {skills: [prototype]}'] } }, async ({ root, config }) => {
    const settings = { ...loadConfig(), simplify: true };
    const view = await skillsView(config, settings);
    const used = view.skills.find(({ name }) => name === 'prototype')!.used_by;
    assert.deepEqual(used.map(({ places, workspaces }) => [places.map(({ step }) => step), workspaces]), [[['plan:planner_session'], ['app', 'software-factory']], [['simplify'], ['app']]]);
    // Each step of the job that the page shows as on has its list here, and no other.
    for (const workspace of ['app', 'software-factory']) {
      const selection = (await readWorkflowView(workspace, config, true, settings))?.selection;
      assert.ok(selection?.state === 'ok');
      const shown = selection.nodes.flatMap((node) => (node.type === 'step' && node.enabled ? node.skills.map((skill) => `${skill} ${node.id}`) : []));
      const counted = view.skills.flatMap(({ name, used_by }) => used_by.filter(({ workspaces }) => workspaces.includes(workspace)).flatMap(({ places }) => places.filter(({ label }) => label === null).map(({ step }) => `${name} ${step}`)));
      assert.deepEqual(counted.sort(), shown.sort(), workspace);
    }
    const answer = skillsForClients(view);
    assert.deepEqual(answer.coordinator, { workspace: 'software-factory', skills: Object.fromEntries(SKILLS.map((skill) => [skill, 'on'])) });
    assert.ok(!JSON.stringify(answer).includes(root));
  });
});

test('a skill installed from a local folder: its source, the folder\'s absolute path, stays in sf skills and is null in the dashboard\'s form; a source that is no path stays in both', async () => {
  await withSite({}, async ({ root }) => {
    const folder = join(root, 'my-skills');
    const sources: Record<string, string> = { 'code-review': 'owner/skills', grilling: folder, implement: `file://${folder}`, prototype: 'https://example.com/skills.git', tdd: 'git@example.com:owner/skills.git' };
    await writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, { source, sourceType: 'any' }])) }));
    const view = await skillsView();
    const answer = skillsForClients(view);
    assert.deepEqual(Object.fromEntries(answer.skills.map(({ name, source }) => [name, source])), { ...sources, grilling: null, implement: null });
    assert.ok(!JSON.stringify(answer).includes(root));
    assert.deepEqual(answer.skills.map(({ used_by }) => used_by), view.skills.map(({ used_by }) => used_by));
    assert.deepEqual(skillsLines(view).slice(1, 6).map((line) => line.split(/ +/)[1]), Object.values(sources));
  });
});

test('sf skills: the table with the coordinator\'s column (on, -, the override), then the uses, the coordinator\'s file and where a list is changed; without its state no column and the reason', async () => {
  const CHANGED = 'A step\'s skills are changed in the workflow files: workflows/<workspace>.yaml, or workflows/_shared.yaml for all workspaces.';
  await withSite({ workspaces: { 'software-factory': {} } }, async ({ repoOf }) => {
    const settings = join(repoOf('software-factory'), '.claude', 'settings.local.json');
    await mkdir(join(settings, '..'));
    await writeFile(settings, JSON.stringify({ skillOverrides: { grilling: 'name-only', tdd: 'off' } }));
    const text = skillsLines(await skillsView());
    assert.match(text[0]!, /^skill +source +updated +coordinator +description$/);
    assert.match(text[1]!, /^code-review +owner\/skills +2026-11-10 +on +The code-review skill$/);
    assert.match(text[2]!, /^grilling +owner\/skills +2026-11-10 +name-only +The grilling skill$/);
    assert.match(text[5]!, /^tdd +owner\/skills +2026-11-10 +- +The tdd skill$/);
    assert.deepEqual(text.slice(6), [...TEMPLATE('software-factory'), `coordinator: Claude Code's skillOverrides in ${settings}; it applies to the next Claude Code session there (or after /skills).`, CHANGED]);
  });
  await withSite({ skills: ['tdd'] }, async () => {
    const text = skillsLines(await skillsView());
    assert.match(text[0]!, /^skill +source +updated +description$/);
    assert.deepEqual(text.slice(-2), ['coordinator: No coordinator workspace (SF_COORDINATOR_WORKSPACE): "software-factory" is not registered.', CHANGED]);
  });
  await withSite({ skills: [], workspaces: {} }, async () => assert.equal(skillsLines(await skillsView())[0], 'No skills installed (npx skills add installs one).'));
});
