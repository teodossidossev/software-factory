// The settings all workspaces share (workflows/_shared.yaml in the settings folder, src/workflow.ts):
// which files take part, the merge of the shared file and the workspace's own over a template, the
// checks of each layer with the file and field each refusal names, where a value comes from (setIn),
// the order of a claim's limits, the reviews section with the frozen Claude review it leads to, and the shared file through every reader of a workspace's workflow:
// the plan check, the plan revision, the approval, the plan source, the editor's Preview and
// sf workflow validate; and that a message after the merge stands in a workspace's own file alone. A real claim freezes the shared file's values while the file changes for the next one. Last, the
// workspace's own workflows (src/workflow-own.ts) under these settings: which one a Task gets, what
// always comes from the settings, and the settings' changes of an own file.
import assert from 'node:assert/strict';
import fs, { chmod, link, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import type { Config } from '../src/config.js';
import { readWorkflowView } from '../src/dashboard-workflow.js';
import { JobStore } from '../src/jobs.js';
import { checkPlanApproval } from '../src/plan-approval.js';
import { revisionPolicy } from '../src/plan-revision-settings.js';
import { type SkillList, skillListOf } from '../src/planning-skills.js';
import { readPlanningSource } from '../src/planning-source.js';
import { FACTORY_WORKSPACE } from '../src/workspace-engine.js';
import { resolveTaskCheckPolicy, rulesBudget } from '../src/task-check-settings.js';
import { writeTask } from '../src/task-file.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { previewWorkflowOverlay } from '../src/workflow-overlay.js';
import { place } from '../src/workflow-graph.js';
import { LIMIT_NAMES, type Step, type Template } from '../src/workflow-schema.js';
import { parseSnapshot, prepareWorkflowSnapshot, resolveLimits, SNAPSHOT_FILE, type SnapshotClaim, validateWorkflowLayers, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { NO_TEST_COMMAND_WARNING, workflowWarnings } from '../src/workflow-warnings.js';
import { buildWorkflow, type CapCheck, formatDiagnostic, loadWorkflow, WorkflowError } from '../src/workflow.js';
import { exists, until } from './support/gate.js';
import { call, type Env, fakeLog, git, newEnv, newRepo, refused, reviewScript, runCli, script, serve, stop, task, temp, waitFor } from './support/harness.js';

const SHARED = 'workflows/_shared.yaml';
const OWN = 'workflows/app.yaml';
const TASK = '.software-factory/T-1.md';
const CLASSIC = 'classic.yaml';
const UNKNOWN = `${TASK}: workflow: No workflow of this workspace and no template has this name.`;
const file = (base: string, ...lines: string[]): string => ['schema_version: 1', `extends: ${base}`, ...lines, ''].join('\n');
const taskText = (...lines: string[]): string => ['---', 'ticket: T-1', 'title: Task', 'base: main', ...lines, '---', '', '# T-1: Task', ''].join('\n');
const taskOf = (...lines: string[]) => taskWorkflow(taskText(...lines), TASK);

let counter = 0;
// A fresh settings folder with the shared file and the workspace's own, each when given.
async function settings(shared?: string, own?: string, workspace = 'app'): Promise<string> {
  const root = join(temp, `shared-config-${counter++}`);
  await mkdir(join(root, 'workflows'), { recursive: true });
  for (const [name, text] of [['_shared', shared], [workspace, own]] as const) {
    if (text !== undefined) {
      await writeFile(join(root, 'workflows', `${name}.yaml`), text);
    }
  }
  return root;
}

// The diagnostics a refused load throws, formatted.
async function failure(run: () => Promise<unknown>): Promise<string[]> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof WorkflowError, String(error));
    return error.diagnostics.map(formatDiagnostic);
  }
  return assert.fail('expected a WorkflowError');
}

// <label>:<line>:<column> of the first needle in a file's text, one-based.
function at(label: string, text: string, needle: string): string {
  const index = text.indexOf(needle);
  assert.notEqual(index, -1, needle);
  const before = text.slice(0, index).split('\n');
  return `${label}:${before.length}:${before.at(-1)!.length + 1}`;
}

const stepOf = (workflow: Template, id: string): Step => (place(workflow.flow).find(({ node }) => node.id === id)?.node ?? assert.fail(`no step ${id}`)) as Step;
// The path of a step's field in the effective workflow.
const pathOf = (workflow: Template, id: string, field: string) => [...place(workflow.flow).find(({ node }) => node.id === id)!.path, field];
const childIds = (workflow: Template): string[] => workflow.flow.children.map(({ id }) => id);

test('selection: a workspace without a file inherits the shared one, a file that extends it builds on it, and a file that extends a template never reads it', async () => {
  const shared = file('classic', 'steps:', '  implement: {model: common}');
  const inherited = await loadWorkflow('app', await settings(shared));
  assert.deepEqual([inherited.template, inherited.shared, inherited.overlay, stepOf(inherited.workflow, 'implement').model], [CLASSIC, SHARED, undefined, 'common']);
  assert.deepEqual(inherited.layers().map(({ layer, label }) => [layer, label]), [['template', CLASSIC], ['shared', SHARED]]);
  const extending = await loadWorkflow('app', await settings(shared, file('shared', 'steps:', '  fix: {model: own}')), taskOf('overrides: mr_text:model=mine'));
  assert.deepEqual([extending.shared, extending.overlay, ...['implement', 'fix', 'mr_text'].map((id) => stepOf(extending.workflow, id).model)], [SHARED, OWN, 'common', 'own', 'mine']);
  assert.deepEqual(extending.layers().map(({ layer, label }) => [layer, label]), [['template', CLASSIC], ['shared', SHARED], ['overlay', OWN], ['task', TASK]]);
  // Nothing of the shared file reaches a workspace that extends the template, nor can it stop it.
  const direct = file('classic', 'steps:', '  fix: {model: own}');
  const alone = await loadWorkflow('app', await settings(undefined, direct));
  for (const broken of [shared, 'steps: [', file('nope'), file('shared')]) {
    const loaded = await loadWorkflow('app', await settings(broken, direct));
    assert.deepEqual([loaded.workflow, loaded.shared, loaded.template], [alone.workflow, undefined, CLASSIC], broken);
  }
  const unsafe = await settings(undefined, direct);
  await mkdir(join(unsafe, 'workflows', '_shared.yaml'));
  assert.deepEqual((await loadWorkflow('app', unsafe)).workflow, alone.workflow);
  // Without either, classic; the editor's supplied text is the workspace's file.
  assert.equal((await loadWorkflow('app', await settings())).shared, undefined);
  assert.equal(stepOf((await loadWorkflow('app', await settings(shared), undefined, { text: file('shared') })).workflow, 'implement').model, 'common');
});

test('the shared file alone, no workspace named: over its template, the template alone without the file, its faults with their place; the same from a supplied text while another one is saved', async () => {
  const shared = file('classic', 'steps:', '  implement: {model: common}');
  const layersOf = (loaded: Awaited<ReturnType<typeof loadWorkflow>>) => loaded.layers().map(({ layer, label }) => [layer, label]);
  const alone = await loadWorkflow(undefined, await settings(shared, file('shared', 'steps:', '  implement: {model: own}')));
  assert.deepEqual([alone.template, alone.shared, alone.overlay, stepOf(alone.workflow, 'implement').model], [CLASSIC, SHARED, undefined, 'common']);
  assert.deepEqual(layersOf(alone), [['template', CLASSIC], ['shared', SHARED]]);
  assert.equal(alone.setIn(pathOf(alone.workflow, 'implement', 'model')), SHARED);
  const bare = await loadWorkflow(undefined, await settings(undefined, file('classic', 'steps:', '  implement: {model: own}')));
  assert.deepEqual([bare.shared, bare.overlay, stepOf(bare.workflow, 'implement').model, layersOf(bare)], [undefined, undefined, null, [['template', CLASSIC]]]);

  const members = async (): Promise<ReadonlySet<string>> => new Set(['tdd']);
  const wrong = file('classic', 'steps:', '  implement: {escalate: 1}');
  const skill = file('classic', 'steps:', '  implement: {skills: [nobody]}');
  for (const [text, message] of [
    ['steps: [', `${SHARED}:1:9: (root): Invalid YAML (BAD_INDENT).`], [file('nope'), `${at(SHARED, file('nope'), 'extends')}: extends: Unknown template.`],
    [file('shared'), `${at(SHARED, file('shared'), 'extends')}: extends: The shared settings file must extend a template.`],
    [wrong, `${at(SHARED, wrong, 'escalate')}: steps.implement.escalate: Expected boolean.`],
    [skill, `${at(SHARED, skill, 'skills')}: steps.implement.skills: Skill 1 is not installed (sf skills lists the installed ones).`],
  ] as const) {
    for (const [saved, supplied] of [[text, undefined], [shared, { shared: text }]] as const) {
      assert.deepEqual(await failure(async () => loadWorkflow(undefined, await settings(saved), undefined, supplied, undefined, members)), [message], text);
    }
  }
  // A supplied text in the place of the saved one, of a broken one and of none.
  for (const saved of [file('classic', 'steps:', '  implement: {model: saved}'), 'steps: [', undefined]) {
    assert.equal(stepOf((await loadWorkflow(undefined, await settings(saved), undefined, { shared })).workflow, 'implement').model, 'common');
  }
  // No rule of one workspace: neither the revision's cap nor an approval that one keeps advisory.
  await loadWorkflow(undefined, await settings(file('classic', 'planning: {plan_revision: {enabled: true}, approval: {mode: required}}')), undefined, undefined, 'registry');
});

test('a supplied shared text reaches a workspace without a file and one that extends the shared file, over what is saved, and not one that extends a template', async () => {
  const saved = file('classic', 'steps:', '  implement: {model: saved}');
  const supplied = { shared: file('classic', 'steps:', '  implement: {model: common}') };
  const modelOf = async (common: string | undefined, own: string | undefined, texts: { text?: string; shared?: string }): Promise<unknown> => {
    const loaded = await loadWorkflow('app', await settings(common, own), undefined, texts);
    return [loaded.shared, stepOf(loaded.workflow, 'implement').model, stepOf(loaded.workflow, 'fix').model];
  };
  const extending = file('shared', 'steps:', '  fix: {model: own}');
  const direct = file('classic', 'steps:', '  fix: {model: own}');
  for (const common of [saved, 'steps: [', undefined]) {
    assert.deepEqual(await modelOf(common, undefined, supplied), [SHARED, 'common', null]);
    assert.deepEqual(await modelOf(common, extending, supplied), [SHARED, 'common', 'own']);
    assert.deepEqual(await modelOf(common, direct, supplied), [undefined, null, 'own']);
    assert.deepEqual(await modelOf(common, direct, { ...supplied, text: extending }), [SHARED, 'common', 'own']);
  }
});

test('the merge: the workspace replaces a text, a limit and a list of the shared file, an empty list too, sets policies field by field and changes, or inserts after, a step the shared file inserted', async () => {
  const shared = file('classic', 'limits: {implementer_max_turns: 9, review_max_turns: 8}', 'planning:', '  task_check: {executor: both, claude: {model: common}}', 'steps:',
    '  implement: {model: common, effort: high}', '  claude_review: {skills: [tdd, implement]}', '  fix: {skills: [tdd]}',
    'insert_after:', '  - {after: clean, step: {id: polish, executor: claude, action: simplify, model: common, principles: [tdd]}}');
  const own = file('shared', 'limits: {review_max_turns: 5}', 'planning:', '  task_check: {claude: {effort: low}}', 'steps:', '  implement: {model: own}', '  claude_review: {skills: [frontend-design]}', '  fix: {skills: []}',
    '  polish: {model: null, principles: [implement]}', 'insert_after:', '  - {after: polish, step: {id: shine, executor: claude, action: simplify}}', '  - {after: clean, step: {id: first, executor: claude, action: simplify}}');
  const { workflow } = await loadWorkflow('app', await settings(shared, own));
  assert.deepEqual([stepOf(workflow, 'implement').model, stepOf(workflow, 'implement').effort], ['own', 'high']);
  assert.deepEqual(['claude_review', 'fix'].map((id) => stepOf(workflow, id).skills), [['frontend-design'], []]);
  assert.deepEqual([stepOf(workflow, 'polish').model, stepOf(workflow, 'polish').principles], [null, ['implement']]);
  assert.deepEqual([workflow.limits.implementer_max_turns, workflow.limits.review_max_turns], [9, 5]);
  const check = workflow.planning!.stages.find(({ id }) => id === 'task_check')!;
  assert.deepEqual([check.executor, check.claude], ['both', { model: 'common', effort: 'low' }]);
  assert.deepEqual(childIds(workflow).slice(childIds(workflow).indexOf('clean'), childIds(workflow).indexOf('simplify') + 1), ['clean', 'first', 'polish', 'shine', 'simplify']);
  // As in a single overlay, a file cannot patch what it inserts itself.
  const patching = file('classic', 'steps:', '  polish: {model: m}', 'insert_after:', '  - {after: clean, step: {id: polish, executor: claude, action: simplify}}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(patching))), [`${at(SHARED, patching, 'polish')}: steps.polish: Unknown template step.`]);
});

test('setIn names the file that set a value: the template, the shared file, the workspace\'s and the Task; none where no file sets one', async () => {
  const shared = file('classic', 'limits: {implementer_max_turns: 9, review_max_turns: 8}', 'planning: {approval: {mode: required}, task_check: {claude: {model: common}}}', 'steps:', '  implement: {model: common, effort: high}',
    'insert_after:', '  - {after: clean, step: {id: polish, executor: claude, action: simplify, model: common}}');
  const own = file('shared', 'limits: {review_max_turns: 8}', 'planning: {task_check: {claude: {effort: low}}}', 'steps:', '  implement: {model: common}', '  polish: {model: own}');
  const { workflow, setIn } = await loadWorkflow('app', await settings(shared, own), taskOf('overrides: fix:model=mine'));
  const planned = (id: string, ...field: string[]) => ['planning', 'stages', workflow.planning!.stages.findIndex((stage) => stage.id === id), ...field];
  for (const [path, label] of [
    [['limits', 'stalled_review_rounds'], CLASSIC], [['limits', 'implementer_max_turns'], SHARED], [['limits', 'review_max_turns'], OWN], [['limits'], CLASSIC],
    [pathOf(workflow, 'commit', 'action'), CLASSIC], [pathOf(workflow, 'implement', 'effort'), SHARED], [pathOf(workflow, 'implement', 'model'), OWN], [pathOf(workflow, 'fix', 'model'), TASK],
    [pathOf(workflow, 'polish', 'action'), SHARED], [pathOf(workflow, 'polish', 'model'), OWN],
    [planned('approval', 'mode'), SHARED], [planned('approval', 'label'), CLASSIC], [planned('task_check', 'claude', 'model'), SHARED], [planned('task_check', 'claude', 'effort'), OWN],
    [pathOf(workflow, 'implement', 'skills'), CLASSIC], [planned('planner_session', 'skills'), CLASSIC],
    // Omitted, a default filled in, no field at all.
    [pathOf(workflow, 'simplify', 'skills'), undefined], [['limits', 'calibrated_budget'], undefined], [['constructor'], undefined],
  ] as const) {
    assert.equal(setIn(path), label, path.join('.'));
  }
  const inherited = await loadWorkflow('app', await settings(shared));
  assert.equal(inherited.setIn(['limits', 'review_max_turns']), SHARED);
  assert.equal((await loadWorkflow('app', await settings())).setIn(['limits', 'review_max_turns']), CLASSIC);
  // A preview's fields: the workflow holds a default for each one the file leaves out, which no file set.
  for (const [written, readiness, timeout] of [['', undefined, undefined], [', readiness_path: /', OWN, undefined], [', timeout_ms: 30000', undefined, OWN], [', readiness_path: /up, timeout_ms: 5000', OWN, OWN]] as const) {
    for (const base of ['shared', 'classic']) {
      const previewing = file(base, 'bindings: {commands: {dev: {shell: npm start}}}', 'steps:', `  handover: {preview: {command: dev, port: 4000${written}}}`);
      const loaded = await loadWorkflow('app', await settings(shared, previewing));
      const preview = pathOf(loaded.workflow, 'handover', 'preview');
      assert.deepEqual([[], ['command'], ['port'], ['readiness_path'], ['timeout_ms']].map((field) => loaded.setIn([...preview, ...field])), [OWN, OWN, OWN, readiness, timeout], base + written);
      assert.ok(stepOf(loaded.workflow, 'handover').preview!.timeout_ms > 0);
    }
  }
});

test('the refusals of the selection: a missing shared file, one that extends the shared word or no template, and a Task that names a workflow nobody has, each at its file and field', async () => {
  const extending = file('shared');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(undefined, extending))), [`${at(OWN, extending, 'extends')}: extends: The shared settings file ${SHARED} does not exist.`]);
  assert.deepEqual(await failure(async () => loadWorkflow('app', join(temp, 'no-such-config'), undefined, { text: extending })), [`${at(OWN, extending, 'extends')}: extends: The shared settings file ${SHARED} does not exist.`]);
  const plain = file('classic');
  const unknown = file('nope');
  for (const own of [undefined, extending]) {
    const root = await settings(plain, own);
    assert.equal((await loadWorkflow('app', root, taskOf('workflow: classic'))).shared, SHARED);
    for (const named of ['other', 'shared']) {
      assert.deepEqual(await failure(() => loadWorkflow('app', root, taskOf(`workflow: ${named}`))), [UNKNOWN]);
    }
    assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(extending, own))), [`${at(SHARED, extending, 'extends')}: extends: The shared settings file must extend a template.`]);
    // The shared file's own fault comes before the Task's.
    for (const lines of [[], ['workflow: classic']]) {
      assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(unknown, own), taskOf(...lines))), [`${at(SHARED, unknown, 'extends')}: extends: Unknown template.`]);
    }
  }
  // Without the shared file the message is the same; the reserved word is no template there either.
  for (const own of [undefined, plain]) {
    for (const named of ['other', 'shared']) {
      assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(own, own), taskOf(`workflow: ${named}`))), [UNKNOWN]);
    }
  }
});

test('what the shared file cannot set: the template-only fields, the budget fuse\'s switch, a preview and run_on, each refused once at its field whatever its value; the workspace sets the last three over it', async () => {
  const stages = file('classic', 'planning:', '  note: mine', '  stages: []');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(stages))), ['note', 'stages'].map((field) => `${at(SHARED, stages, field)}: planning.${field}: Template-only: the shared settings file cannot set planning.${field}.`));
  const each = (field: string): string => `${field}: Set per workspace: the shared settings file cannot set ${field}.`;
  for (const [budget, preview] of [['true', '{command: tests, port: 4000}'], ['false', '{port: nowhere}'], ['sometimes', 'null']]) {
    const shared = file('classic', 'limits:', `  calibrated_budget: ${budget}`, 'steps:', '  handover:', `    preview: ${preview}`, '  fix: {escalate: 1}');
    for (const own of [undefined, file('shared', 'limits: {calibrated_budget: false}')]) {
      assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(shared, own))), [
        `${at(SHARED, shared, 'calibrated_budget')}: ${each('limits.calibrated_budget')}`, `${at(SHARED, shared, 'preview')}: ${each('steps.handover.preview')}`, `${at(SHARED, shared, 'escalate')}: steps.fix.escalate: Expected boolean.`,
      ]);
    }
  }
  const runs = (value: string, action = 'tests'): string[] => ['bindings:', '  actions:', `    ${action}: {executor: command, handler: tests, settings: {run_on: ${value}}}`];
  const github = file('shared', ...runs('github'));
  for (const value of ['github', 'here', 'elsewhere', 'null', '[1]']) {
    // The message names no action: the page shows it, and never repeats a key of the file.
    const setting = file('classic', ...runs(value, 'mine'));
    for (const own of [undefined, github]) {
      assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(setting, own))), [`${at(SHARED, setting, 'run_on')}: bindings.actions.mine.settings.run_on: Set per workspace: the shared settings file cannot set run_on.`], value);
    }
  }
  assert.equal((await loadWorkflow('app', await settings(file('classic'), github))).workflow.bindings.actions!.tests!.settings!.run_on, 'github');
  const shared = file('classic', 'bindings: {commands: {dev: {shell: npm start}}}', 'insert_after:', '  - {after: handover, step: {id: second, executor: builtin, action: handover}}');
  const { workflow } = await loadWorkflow('app', await settings(shared, file('shared', 'limits: {calibrated_budget: true}', 'steps:', '  handover: {preview: {command: dev, port: 4000}}')));
  assert.deepEqual([workflow.limits.calibrated_budget, stepOf(workflow, 'handover').preview?.port], [true, 4000]);
  // Only the template's own handover step takes one, not a step the shared file inserted.
  const second = file('shared', 'steps:', '  second: {preview: {command: dev, port: 4000}}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(shared, second))), [`${at(OWN, second, 'preview')}: steps.second.preview: Only the template's builtin handover step takes a preview.`]);
});

test('a message after the merge stands only in a workspace\'s own file: the shared file is refused with after: merge and with the action message at any place, at after and without a value, also beside a workspace\'s own file; it cannot set landing; a file over it may hold one', async () => {
  const NOT_SHARED = 'Set per workspace: a step after the merge sends something outside, so it stands only in a workspace\'s own file.';
  const insert = (base: string, after: string, step: string, ...more: string[]): string => file(base, 'insert_after:', `  - after: ${after}`, `    step: {id: tell_team, executor: builtin, ${step}}`, ...more);
  const MESSAGE = 'action: message, to: SF_TEAM_SECRET, text: "{ticket} is merged"';
  const notice = 'bindings: {actions: {notice: {executor: builtin, handler: message}}}';
  for (const shared of [
    insert('classic', 'merge', MESSAGE), insert('classic', 'clean', MESSAGE), insert('classic', 'archive', MESSAGE), insert('classic', 'nowhere', MESSAGE),
    // Another action after the merge, the action under another name, and a message whose own fields are wrong too.
    insert('classic', 'merge', 'action: clean'), insert('classic', 'clean', 'action: notice, to: SF_TEAM_SECRET, text: x', notice), insert('classic', 'merge', 'action: message, to: SENTINEL'),
  ]) {
    for (const own of [undefined, file('shared')]) {
      assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(shared, own))), [`${at(SHARED, shared, 'after: ')}: insert_after.0.after: ${NOT_SHARED}`], shared);
    }
  }
  const landing = file('classic', 'landing: {note: SENTINEL}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(landing))), [`${at(SHARED, landing, 'landing')}: landing: Template-only: the shared settings file cannot set landing.`]);
  // The workspace's own file over it, also with the shared file's name for the action.
  for (const [shared, own] of [[file('classic'), insert('shared', 'merge', MESSAGE)], [file('classic', notice), insert('shared', 'merge', 'action: notice, to: SF_TEAM_SECRET, text: x')]] as const) {
    const { workflow } = await loadWorkflow('app', await settings(shared, own));
    assert.deepEqual([workflow.landing!.steps!.map(({ id }) => id), place(workflow.flow).some(({ node }) => node.id === 'tell_team')], [['tell_team'], false]);
  }
  // Under the shared file's name for the action too, a field at fault is refused in the message's own words.
  for (const [wrong, message] of [['executor: 5', 'The factory sends the message itself: write executor: builtin.'], ['color: red', 'A step with the action message takes only id, executor, action, to and text: remove it here.']] as const) {
    const own = file('shared', 'insert_after:', '  - after: merge', `    step: {id: tell_team, action: notice, to: SF_TEAM_SECRET, text: x, ${wrong}${wrong.startsWith('executor') ? '' : ', executor: builtin'}}`);
    assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(file('classic', notice), own))), [`${at(OWN, own, wrong)}: insert_after.0.step.${wrong.split(':')[0]!}: ${message}`]);
  }
});

test('the shared file is read as a regular file with one link: a link, a folder, a hard link, an unreadable or a malformed file is refused, never taken as absent', async () => {
  const good = file('classic');
  const cases: Array<[string, (path: string, root: string) => Promise<unknown>, string]> = [
    ['a symbolic link', async (path, root) => { await writeFile(join(root, 'real.yaml'), good); await symlink(join(root, 'real.yaml'), path); }, `${SHARED}: (root): The workflow file is a symbolic link.`],
    ['a dangling link', (path, root) => symlink(join(root, 'nowhere.yaml'), path), `${SHARED}: (root): The workflow file is a symbolic link.`],
    ['a folder', (path) => mkdir(path), `${SHARED}: (root): The workflow file is not a regular file.`],
    ['a hard link', async (path, root) => { await writeFile(join(root, 'real.yaml'), good); await link(join(root, 'real.yaml'), path); }, `${SHARED}: (root): The workflow file has more than one link.`],
    ['malformed', (path) => writeFile(path, `${good}extends: classic\n`), `${SHARED}:3:1: (root): Duplicate key.`],
    ['empty', (path) => writeFile(path, ''), `${SHARED}: (root): Expected object.`],
  ];
  if (process.getuid?.() !== 0) {
    cases.push(['unreadable', async (path) => { await writeFile(path, good); await chmod(path, 0); }, `${SHARED}: (root): The workflow file could not be read (EACCES).`]);
  }
  for (const [name, arrange, message] of cases) {
    for (const own of [undefined, file('shared')]) {
      const root = await settings(undefined, own);
      await arrange(join(root, 'workflows', '_shared.yaml'), root);
      const [first] = await failure(() => loadWorkflow('app', root));
      assert.equal(first!.replace(/^(\S+?):1:1: /, '$1: '), message, name);
    }
  }
  // The workspace's own file keeps its rule: a hard-linked one is read.
  const root = await settings(good);
  await writeFile(join(root, 'real.yaml'), file('shared'));
  await link(join(root, 'real.yaml'), join(root, 'workflows', 'app.yaml'));
  assert.deepEqual([(await loadWorkflow('app', root)).shared, (await loadWorkflow('app', root)).overlay], [SHARED, OWN]);
});

test('a shape, reference or graph fault is refused in the file that holds it, the shared file\'s before the workspace\'s hides it; a fault the workspace brings to a shared field is cited in the workspace\'s file', async () => {
  const wrong = file('classic', 'steps:', '  implement: {escalate: 1}');
  const ladder = file('classic', 'steps:', '  codex_gate: {effort: max}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(wrong, file('shared', 'steps:', '  implement: {escalate: true}')))), [`${at(SHARED, wrong, 'escalate')}: steps.implement.escalate: Expected boolean.`]);
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(ladder, file('shared', 'steps:', '  codex_gate: {effort: high}')))), [`${at(SHARED, ladder, 'effort')}: steps.codex_gate.effort: Effort must be one of low, medium, high, xhigh.`]);
  const own = file('shared', 'steps:', '  nowhere: {model: m}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(file('classic'), own))), [`${at(OWN, own, 'nowhere')}: steps.nowhere: Unknown template step.`]);
  // The shared model was fine until the workspace bound the step's action to a handler that takes none.
  const model = file('classic', 'steps:', '  mr_text: {model: common}');
  const rebound = file('shared', 'bindings:', '  actions:', '    mr_text: {executor: claude, handler: arbiter}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(model, rebound))), [`${at(OWN, rebound, 'mr_text')}: bindings.actions.mr_text: This step's launch takes no model.`]);
  // A repeated ID is the workspace's insert's.
  const inserting = (base: string): string => file(base, 'insert_after:', '  - {after: clean, step: {id: polish, executor: claude, action: simplify}}');
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(inserting('classic'), inserting('shared')))), [`${at(OWN, inserting('shared'), 'id: polish')}: insert_after.0.step.id: Duplicate node ID.`]);
});

const WORKSPACE = { name: 'app', readCheckout: '/repo', workCheckout: '/repo', testCommand: 'npm test' };
const CONFIG = { review: true, gate: { on: true, codexPath: '/usr/bin/codex' }, maxTurns: 40, turnLimitContinues: 3, reviewMaxTurns: 30, sources: {} } as unknown as Config;
const CLAIM: SnapshotClaim = { members: async () => new Set() };
const prepare = (root: string, lines: string[] = [], config = CONFIG, claim = CLAIM): Promise<Buffer> => prepareWorkflowSnapshot(WORKSPACE, config, taskText(...lines), undefined, root, claim);

test('the reviews, the quality floor and the skills are checked with the shared file alone too: files that leave no review are refused where each review was turned off, the shared file\'s gap and its unknown skill are cited there, also when the workspace\'s file or the Task mends them', async () => {
  const reviews = (base: string, claude: boolean | undefined, gate?: boolean): string =>
    file(base, 'steps:', ...(claude === undefined ? [] : [`  claude_review: {enabled: ${claude}}`]), ...(gate === undefined ? [] : [`  codex_gate: {enabled: ${gate}}`]));
  const refusal = async (shared: string, own?: string, lines: string[] = []): Promise<string[]> => failure(async () => prepare(await settings(shared, own), lines));
  const none = (claude: string, gate: string): string => `${claude}: steps.claude_review.enabled: No review is left: the Claude review is off here, and the Codex gate is off too (${gate}: steps.codex_gate.enabled). The last review does not replace them.`;
  // Both off in the end: the job's workflow has no reviewer, each one off by the last file that says so.
  const off = reviews('classic', false, false);
  assert.deepEqual(await refusal(off), [none(SHARED, SHARED)]);
  assert.deepEqual(await refusal(off, file('shared')), [none(SHARED, SHARED)]);
  assert.deepEqual(await refusal(file('classic'), reviews('shared', false, false)), [none(OWN, OWN)]);
  assert.deepEqual(await refusal(reviews('classic', undefined, false), reviews('shared', false)), [none(OWN, SHARED)]);
  // One on again above the shared file: a job would have its reviewer, and the shared file is refused for its own gap.
  const gap = [`${SHARED}: (root): Every route to a delivery step must run a review; one does not.`];
  assert.deepEqual(await refusal(off, reviews('shared', true)), gap);
  assert.deepEqual(await refusal(off, reviews('shared', undefined, true)), gap);
  assert.deepEqual(await refusal(off, undefined, ['overrides: claude_review:enabled=true']), gap);
  // Skills, installed: tdd alone.
  const members = async (): Promise<ReadonlySet<string>> => new Set(['tdd']);
  const unknown = file('classic', 'steps:', '  implement: {skills: [tdd, nobody]}');
  const cited = [`${at(SHARED, unknown, 'skills')}: steps.implement.skills: Skill 2 is not installed (sf skills lists the installed ones).`];
  for (const own of [undefined, file('shared', 'steps:', '  implement: {skills: []}')]) {
    assert.deepEqual(await failure(async () => prepare(await settings(unknown, own), [], CONFIG, { members })), cited);
  }
});

const PLANNED: ReadonlyArray<readonly [string, ...string[]]> = [['task_check', 'claude'], ['task_check', 'codex'], ['plan_revision'], ['planner_session']];

test('the planning\'s four skill lists: from the shared file, each replaced whole by the workspace\'s, an empty one too, the other fields of the section untouched; setIn names each one\'s file', async () => {
  const planning = (workflow: Template, stage: string) => workflow.planning!.stages.find(({ id }) => id === stage)!;
  const lists = (workflow: Template) => [planning(workflow, 'task_check').claude?.skills, planning(workflow, 'task_check').codex?.skills, planning(workflow, 'plan_revision').skills, planning(workflow, 'planner_session').skills];
  const files = ({ workflow, setIn }: Awaited<ReturnType<typeof loadWorkflow>>) => PLANNED.map(([stage, ...field]) => setIn(['planning', 'stages', workflow.planning!.stages.findIndex(({ id }) => id === stage), ...field, 'skills']));
  const shared = file('classic', 'planning:', '  task_check: {executor: both, claude: {model: common, skills: [tdd]}, codex: {effort: low, skills: [tdd, grilling]}}', '  plan_revision: {rounds: 2, skills: [tdd]}', '  planner_session: {skills: [grilling, prototype]}');
  const inherited = await loadWorkflow('app', await settings(shared));
  assert.deepEqual(lists(inherited.workflow), [['tdd'], ['tdd', 'grilling'], ['tdd'], ['grilling', 'prototype']]);
  assert.deepEqual(files(inherited), [SHARED, SHARED, SHARED, SHARED]);
  const own = file('shared', 'planning:', '  task_check: {claude: {skills: []}}', '  plan_revision: {skills: [prototype, tdd]}', '  planner_session: {skills: []}');
  const merged = await loadWorkflow('app', await settings(shared, own));
  assert.deepEqual(lists(merged.workflow), [[], ['tdd', 'grilling'], ['prototype', 'tdd'], []]);
  assert.deepEqual(files(merged), [OWN, SHARED, OWN, OWN]);
  const check = planning(merged.workflow, 'task_check');
  assert.deepEqual([check.executor, check.claude?.model, check.codex?.effort, planning(merged.workflow, 'plan_revision').rounds], ['both', 'common', 'low', 2]);
  // No list of a settings file: the template's for the planner, and no field and no file elsewhere.
  const plain = await loadWorkflow('app', await settings());
  assert.deepEqual([lists(plain.workflow), files(plain)], [[undefined, undefined, undefined, ['grilling', 'prototype']], [undefined, undefined, undefined, CLASSIC]]);
});

test('a step given to an executor that takes no skills: the template\'s list there is passed over, a list of the shared file, the workspace\'s or the Task is refused, also when it repeats the template\'s', async () => {
  const gemini = ['bindings:', '  executors:', '    gemini: {kind: agent, handler: gemini}', '  actions:', '    codex_gate: {executor: gemini, handler: codex_gate}'];
  const bound = (base: string, list = ''): string => file(base, ...gemini, 'steps:', `  codex_gate: {executor: gemini${list}}`);
  const listed = file('classic', 'steps:', '  codex_gate: {skills: [code-review]}');
  const refusal = 'steps.codex_gate.skills: Only a Claude or Codex agent step takes skills.';
  for (const [shared, own] of [[bound('classic'), undefined], [undefined, bound('classic')], [file('classic'), bound('shared')]] as Array<[string | undefined, string | undefined]>) {
    const { workflow } = await loadWorkflow('app', await settings(shared, own));
    assert.deepEqual([stepOf(workflow, 'codex_gate').skills, stepOf(workflow, 'claude_review').skills], [undefined, ['code-review']]);
  }
  // A workspace that gives the step back to Codex has the template's list again.
  const back = file('shared', 'bindings:', '  actions:', '    codex_gate: {executor: codex, handler: codex_gate}', 'steps:', '  codex_gate: {executor: codex}');
  assert.deepEqual(stepOf((await loadWorkflow('app', await settings(bound('classic'), back))).workflow, 'codex_gate').skills, ['code-review']);
  const [shared, own] = [bound('classic', ', skills: [code-review]'), bound('shared', ', skills: [code-review]')];
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(shared))), [`${at(SHARED, shared, 'skills')}: ${refusal}`]);
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(file('classic'), own))), [`${at(OWN, own, 'skills')}: ${refusal}`]);
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(bound('classic')), taskOf('overrides: codex_gate:skills=code-review'))), [`${TASK}: overrides entry 1: Only a Claude or Codex agent step takes skills.`]);
  // The shared file's list was fine until the workspace gave the step away: cited where it did.
  assert.deepEqual(await failure(async () => loadWorkflow('app', await settings(listed, bound('shared')))), [`${at(OWN, bound('shared'), 'executor: gemini}')}: steps.codex_gate.executor: Only a Claude or Codex agent step takes skills.`]);
});

test('the planning\'s skills are among the installed ones: a wrong name is refused by its place at its file and field, in the shared file also where the workspace\'s list replaces it; the plan check\'s policy is read whatever is installed', async () => {
  const installed = async (): Promise<ReadonlySet<string>> => new Set(['tdd']);
  const message = (n: number): string => `Skill ${n} is not installed (sf skills lists the installed ones).`;
  for (const place of PLANNED) {
    const holding = (base: string, list: string): string => file(base, 'planning:', `  ${place.join(': {')}: {skills: ${list}}${'}'.repeat(place.length - 1)}`);
    const field = `planning.${place.join('.')}.skills`;
    const load = async (shared: string, own?: string) => loadWorkflow('app', await settings(shared, own), undefined, undefined, undefined, installed);
    const wrong = holding('classic', '[tdd, nobody]');
    assert.deepEqual(await failure(() => load(wrong)), [`${at(SHARED, wrong, 'skills')}: ${field}: ${message(2)}`], field);
    assert.deepEqual(await failure(() => load(wrong, holding('shared', '[]'))), [`${at(SHARED, wrong, 'skills')}: ${field}: ${message(2)}`], field);
    const own = holding('shared', '[nobody, tdd]');
    assert.deepEqual(await failure(() => load(holding('classic', '[tdd]'), own)), [`${at(OWN, own, 'skills')}: ${field}: ${message(1)}`], field);
    await load(holding('classic', '[tdd]'), holding('shared', '[]'));
    // At a claim too, and never at a read without the installed names.
    assert.deepEqual(await failure(async () => prepare(await settings(wrong), [], CONFIG, { members: installed })), [`${at(SHARED, wrong, 'skills')}: ${field}: ${message(2)}`], field);
    assert.equal((await resolveTaskCheckPolicy('app', await settings(wrong))).enabled, true);
    // A repeated name is the schema's to refuse, as at a step.
    const twice = holding('classic', '[tdd, tdd]');
    assert.deepEqual(await failure(() => load(twice)), [`${at(SHARED, twice, 'skills')}: ${field}: Skills must be distinct.`], field);
  }
});

test('without a workspace: the template with the shared settings file, or alone; a broken one is refused, a workspace\'s own file and the revision\'s cap are not asked', async () => {
  const shared = file('classic', 'planning: {planner_session: {skills: [tdd]}, plan_revision: {enabled: true}}');
  const loaded = await loadWorkflow(undefined, await settings(shared, 'steps: ['), undefined, undefined, 'registry');
  assert.deepEqual([loaded.template, loaded.shared, loaded.overlay], [CLASSIC, SHARED, undefined]);
  assert.deepEqual(loaded.workflow, (await loadWorkflow('app', await settings(shared))).workflow);
  const alone = await loadWorkflow(undefined, await settings());
  assert.deepEqual([alone.shared, alone.workflow], [undefined, (await loadWorkflow('app', await settings())).workflow]);
  const broken = file('nope');
  assert.deepEqual(await failure(async () => loadWorkflow(undefined, await settings(broken))), [`${at(SHARED, broken, 'extends')}: extends: Unknown template.`]);
});

test('the factory\'s own workspace refuses required as its effective approval, at the file that set it; a required its own file replaces is no fault', async () => {
  const mode = (base: string, value: string): string => file(base, 'planning:', '  approval:', `    mode: ${value}`);
  const load = async (shared: string, own?: string) => loadWorkflow(FACTORY_WORKSPACE, await settings(shared, own, FACTORY_WORKSPACE));
  const refusal = `planning.approval.mode: The ${FACTORY_WORKSPACE} workspace keeps plan approval advisory.`;
  const required = mode('classic', 'required');
  assert.deepEqual(await failure(() => load(required)), [`${at(SHARED, required, 'mode')}: ${refusal}`]);
  assert.deepEqual(await failure(() => load(required, file('shared'))), [`${at(SHARED, required, 'mode')}: ${refusal}`]);
  const own = mode('shared', 'required');
  for (const shared of [mode('classic', 'advisory'), required]) {
    assert.deepEqual(await failure(() => load(shared, own)), [`${at(`workflows/${FACTORY_WORKSPACE}.yaml`, own, 'mode')}: ${refusal}`]);
  }
  await load(required, mode('shared', 'advisory'));
  await load(required, file('classic'));
});

test('the plan revision\'s cap is met by the rounds of the shared file, the workspace\'s or the registry; without any, the last file that turned the revision on is named', async () => {
  const revision = (base: string, ...fields: string[]): string => file(base, 'planning:', '  plan_revision:', ...fields.map((field) => `    ${field}`));
  const load = async (shared: string, own?: string, caps: CapCheck = { rounds: undefined }) => loadWorkflow('app', await settings(shared, own), undefined, undefined, caps);
  const on = revision('classic', 'enabled: true');
  await load(revision('classic', 'enabled: true', 'rounds: 2'));
  await load(revision('classic', 'rounds: 2'), revision('shared', 'enabled: true'));
  await load(on, revision('shared', 'rounds: 2'));
  await load(on, undefined, { rounds: 2 });
  await load(on, revision('shared', 'enabled: false'));
  const registered = await settings(on);
  await writeFile(join(registered, 'workspaces.json'), '{"workspaces":{"app":{"read_checkout":"/nonexistent","plan_revision":{"rounds":3}}}}');
  await loadWorkflow('app', registered, undefined, undefined, 'registry');
  const missing = 'planning.plan_revision.rounds: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
  for (const own of [undefined, file('shared'), revision('shared', 'model: own')]) {
    assert.deepEqual(await failure(() => load(on, own)), [`${at(SHARED, on, 'plan_revision')}: ${missing}`]);
  }
  const own = revision('shared', 'enabled: true');
  for (const shared of [on, revision('classic', 'enabled: false'), file('classic')]) {
    assert.deepEqual(await failure(() => load(shared, own)), [`${at(OWN, own, 'plan_revision')}: ${missing}`]);
  }
});

test('the order of a claim\'s limits: the workspace\'s file, the shared file, an explicit setting, the template, the factory\'s default', async () => {
  const explicit = { ...CONFIG, sources: { SF_MAX_TURNS: 'environment', SF_TURN_LIMIT_CONTINUES: 'environment', SF_REVIEW_MAX_TURNS: 'environment' } } as unknown as Config;
  const limitsOf = async (shared: string, own?: string, config = explicit): Promise<unknown[]> => {
    const { workflow, resolved_limits: resolved } = parseSnapshot(await prepare(await settings(shared, own), [], config, CLAIM), 'workflow').payload;
    assert.deepEqual(resolved, LIMIT_NAMES);
    return (['implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns'] as const).map((name) => workflow.limits[name]);
  };
  const shared = file('classic', 'limits: {implementer_max_turns: 9, implementer_turn_limit_continues: 0}');
  assert.deepEqual(await limitsOf(shared), [9, 0, 30]);
  assert.deepEqual(await limitsOf(shared, file('shared', 'limits: {implementer_max_turns: 5}')), [5, 0, 30]);
  assert.deepEqual(await limitsOf(shared, file('classic')), [40, 3, 30]);
  assert.deepEqual(await limitsOf(shared, undefined, CONFIG), [9, 0, 60]);
  // The template's own number, stated in the shared file, still wins over the setting.
  assert.deepEqual(await limitsOf(file('classic', 'limits: {implementer_max_turns: 150}')), [150, 3, 30]);
  const { workflow } = await loadWorkflow('app', await settings());
  const sources = (overlaid: string[], common: string[]) => Object.fromEntries(resolveLimits(workflow.limits, overlaid, { ...explicit, sources: { SF_REVIEW_MAX_TURNS: 'environment', SF_GATE_MAX_TOKENS: 'environment' } } as Config, common).map(({ field, source }) => [field, source]));
  assert.deepEqual(sources(['implementer_max_turns', 'stalled_gate_rounds'], ['implementer_max_turns', 'implementer_turn_limit_continues', 'stalled_review_rounds', 'stalled_gate_rounds']), {
    stalled_review_rounds: 'shared', stalled_gate_rounds: 'overlay', implementer_max_turns: 'overlay', implementer_turn_limit_continues: 'shared', review_max_turns: 'environment', gate_token_budget: 'environment',
    quick_fix_max_lines: 'default', quick_fix_max_files: 'default', tool_stall_minutes: 'default',
  });
  assert.deepEqual(sources([], ['gate_token_budget']), {
    stalled_review_rounds: 'template', stalled_gate_rounds: 'template', implementer_max_turns: 'template', implementer_turn_limit_continues: 'template', review_max_turns: 'environment', gate_token_budget: 'shared',
    quick_fix_max_lines: 'default', quick_fix_max_files: 'default', tool_stall_minutes: 'default',
  });
});

test('the shared file\'s quick fix sizes and minutes of a hung command: over an explicit setting and under the workspace\'s own file, each on its own; a number out of bounds is cited there', async () => {
  const set = { SF_QUICK_FIX_MAX_LINES: 'environment', SF_QUICK_FIX_MAX_FILES: 'environment', SF_TOOL_STALL_MIN: 'environment' };
  const explicit = { ...CONFIG, quickFixMaxLines: 50, quickFixMaxFiles: 5, toolStallMin: 15, sources: set } as unknown as Config;
  const limitsOf = async (shared: string, own?: string): Promise<unknown[]> => {
    const { limits } = parseSnapshot(await prepare(await settings(shared, own), [], explicit, CLAIM), 'workflow').payload.workflow;
    return [limits.quick_fix_max_lines, limits.quick_fix_max_files, limits.tool_stall_minutes];
  };
  const shared = file('classic', 'limits: {quick_fix_max_lines: 60, quick_fix_max_files: 4, tool_stall_minutes: 0}');
  assert.deepEqual(await limitsOf(shared), [60, 4, 0]);
  assert.deepEqual(await limitsOf(shared, file('shared', 'limits: {quick_fix_max_lines: 1}')), [1, 4, 0]);
  assert.deepEqual(await limitsOf(shared, file('shared', 'limits: {quick_fix_max_files: 2, tool_stall_minutes: 25}')), [60, 2, 25]);
  // A shared file that names one alone leaves the others their settings; one that extends classic never reads it.
  assert.deepEqual(await limitsOf(file('classic', 'limits: {tool_stall_minutes: 25}')), [50, 5, 25]);
  assert.deepEqual(await limitsOf(shared, file('classic')), [50, 5, 15]);
  const { workflow } = await loadWorkflow('app', await settings());
  const sources = resolveLimits({ ...workflow.limits, quick_fix_max_lines: 60, tool_stall_minutes: 0 }, ['tool_stall_minutes'], explicit, ['quick_fix_max_lines', 'tool_stall_minutes']).slice(-3).map(({ source }) => source);
  assert.deepEqual(sources, ['shared', 'environment', 'overlay']);
  const wrong = file('classic', 'limits: {tool_stall_minutes: 61}');
  assert.deepEqual(await failure(() => limitsOf(wrong, file('shared', 'limits: {tool_stall_minutes: 5}'))), [`${at(SHARED, wrong, 'tool_stall_minutes')}: limits.tool_stall_minutes: Must be at most 60.`]);
});

test('the shared file\'s limits of the reviews: over an explicit setting and under the workspace\'s own file, whose budget replaces the shared one whole', async () => {
  const explicit = { ...CONFIG, maxIterations: 8, gateMaxRounds: 7, gateMaxTokens: 9000, sources: { SF_MAX_ITERATIONS: 'environment', SF_GATE_MAX_ROUNDS: 'environment', SF_GATE_MAX_TOKENS: 'environment' } } as unknown as Config;
  const limitsOf = async (shared: string, own?: string, config = explicit): Promise<unknown[]> => {
    const { limits } = parseSnapshot(await prepare(await settings(shared, own), [], config, CLAIM), 'workflow').payload.workflow;
    return [limits.stalled_review_rounds, limits.stalled_gate_rounds, limits.gate_token_budget];
  };
  const budget = (tokens: number, lines: number) => ({ tokens_per_block: tokens, changed_lines_per_block: lines });
  const shared = file('classic', 'limits:', '  stalled_review_rounds: 4', '  stalled_gate_rounds: 2', '  gate_token_budget: {tokens_per_block: 600, changed_lines_per_block: 100}');
  assert.deepEqual(await limitsOf(shared), [4, 2, budget(600, 100)]);
  assert.deepEqual(await limitsOf(shared, file('shared', 'limits: {stalled_gate_rounds: 1}')), [4, 1, budget(600, 100)]);
  assert.deepEqual(await limitsOf(shared, file('shared', 'limits: {gate_token_budget: {tokens_per_block: 50, changed_lines_per_block: 7}}')), [4, 2, budget(50, 7)]);
  // One number of its own beside the shared file's other is no budget.
  const half = file('shared', 'limits:', '  gate_token_budget: {tokens_per_block: 50}');
  assert.deepEqual(await failure(() => limitsOf(shared, half)), [`${at(OWN, half, 'gate_token_budget')}: limits.gate_token_budget.changed_lines_per_block: Required field is missing.`]);
  // A shared file that names one alone leaves the others their settings; one that extends classic never reads it.
  assert.deepEqual(await limitsOf(file('classic', 'limits: {stalled_review_rounds: 4}')), [4, 7, budget(9000, 2000)]);
  assert.deepEqual(await limitsOf(shared, file('classic')), [8, 7, budget(9000, 2000)]);
});

test('the reviews section: from the shared file, from the workspace\'s and from one over the other, each field with its file; an empty one says nothing; a wrong word, an unknown field and the section in a template are refused at their line', async () => {
  const says = (base: string, word: string): string => file(base, 'reviews:', `  claude_review: ${word}`);
  const reviewsOf = async (shared?: string, own?: string) => {
    const { workflow, setIn } = await loadWorkflow('app', await settings(shared, own));
    return [workflow.reviews, setIn(['reviews', 'claude_review'])];
  };
  assert.deepEqual(await reviewsOf(says('classic', 'always')), [{ claude_review: 'always' }, SHARED]);
  assert.deepEqual(await reviewsOf(says('classic', 'always'), file('shared')), [{ claude_review: 'always' }, SHARED]);
  assert.deepEqual(await reviewsOf(undefined, says('classic', 'ticket')), [{ claude_review: 'ticket' }, OWN]);
  assert.deepEqual(await reviewsOf(says('classic', 'always'), says('shared', 'ticket')), [{ claude_review: 'ticket' }, OWN]);
  assert.deepEqual(await reviewsOf(file('classic'), says('shared', 'always')), [{ claude_review: 'always' }, OWN]);
  // A file that extends the template never reads the shared one.
  assert.deepEqual(await reviewsOf(says('classic', 'always'), file('classic')), [undefined, undefined]);
  // An empty section, alone and over another file's word.
  const empty = (base: string): string => file(base, 'reviews: {}');
  assert.equal('reviews' in (await loadWorkflow('app', await settings(empty('classic'), empty('shared')))).workflow, false);
  assert.deepEqual(await reviewsOf(says('classic', 'always'), empty('shared')), [{ claude_review: 'always' }, SHARED]);
  assert.deepEqual(await reviewsOf(empty('classic'), says('shared', 'always')), [{ claude_review: 'always' }, OWN]);
  for (const [label, base] of [[SHARED, 'classic'], [OWN, 'shared']] as const) {
    const load = async (text: string) => loadWorkflow('app', label === SHARED ? await settings(text) : await settings(file('classic'), text));
    const never = says(base, 'never');
    assert.deepEqual(await failure(() => load(never)), [`${at(label, never, 'claude_review')}: reviews.claude_review: Expected "ticket" or "always".`]);
    const unknown = file(base, 'reviews:', '  claude_review: ticket', '  codex_review: always');
    assert.deepEqual(await failure(() => load(unknown)), [`${at(label, unknown, 'codex_review')}: reviews.codex_review: Unknown field.`]);
  }
  const template = `${await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')}\nreviews: {claude_review: always}\n`;
  assert.deepEqual(await failure(async () => buildWorkflow('classic', template)), [`${at(CLASSIC, template, 'reviews: {')}: reviews: Unknown field.`]);
});

test('the review rules of the reviews section: each alone from the shared file and from the workspace\'s, each with its file; a list takes the place of the shared one whole, an empty one too; a wrong word, a text for a list and an empty text are refused at their line', async () => {
  const rules = (base: string, ...lines: string[]): string => file(base, 'reviews:', ...lines.map((line) => `  ${line}`));
  const reviewsOf = async (shared?: string, own?: string) => {
    const { workflow, setIn } = await loadWorkflow('app', await settings(shared, own));
    return [workflow.reviews, ...['gate_level', 'gate_full_paths', 'sensitive_paths'].map((field) => setIn(['reviews', field]))];
  };
  const [LEVEL, FULL, SENSITIVE] = ['gate_level: full', 'gate_full_paths: ["migrations/**", "*.sql"]', 'sensitive_paths: ["deploy/**"]'] as const;
  const alone = [
    [LEVEL, { gate_level: 'full' }], [FULL, { gate_full_paths: ['migrations/**', '*.sql'] }], [SENSITIVE, { sensitive_paths: ['deploy/**'] }],
  ] as const;
  for (const [index, [line, value]] of alone.entries()) {
    const from = (label: string): unknown[] => [value, ...[0, 1, 2].map((place) => (place === index ? label : undefined))];
    assert.deepEqual(await reviewsOf(rules('classic', line)), from(SHARED));
    assert.deepEqual(await reviewsOf(undefined, rules('classic', line)), from(OWN));
  }
  // Field by field: each from the last file that says it.
  const shared = rules('classic', LEVEL, FULL, SENSITIVE);
  assert.deepEqual(await reviewsOf(shared, rules('shared', 'gate_level: auto', 'gate_full_paths: ["src/billing/**"]')),
    [{ gate_level: 'auto', gate_full_paths: ['src/billing/**'], sensitive_paths: ['deploy/**'] }, OWN, OWN, SHARED]);
  assert.deepEqual(await reviewsOf(shared, rules('shared', 'gate_full_paths: []', 'sensitive_paths: []')),
    [{ gate_level: 'full', gate_full_paths: [], sensitive_paths: [] }, SHARED, OWN, OWN]);
  for (const [label, base] of [[SHARED, 'classic'], [OWN, 'shared']] as const) {
    const refusal = async (text: string): Promise<string[]> => failure(async () => loadWorkflow('app', label === SHARED ? await settings(text) : await settings(file('classic'), text)));
    const light = rules(base, SENSITIVE, 'gate_level: light');
    assert.deepEqual(await refusal(light), [`${at(label, light, 'gate_level')}: reviews.gate_level: Expected "auto" or "full".`]);
    for (const field of ['gate_full_paths', 'sensitive_paths']) {
      const bare = rules(base, LEVEL, `${field}: src/**`);
      assert.deepEqual(await refusal(bare), [`${at(label, bare, field)}: reviews.${field}: Expected array.`]);
      const empty = rules(base, LEVEL, `${field}: ["src/**", ""]`);
      assert.deepEqual(await refusal(empty), [`${at(label, empty, '""')}: reviews.${field}.1: Must not be empty.`]);
    }
  }
  // What the claim freezes: the merged values, and nothing for a field no file says.
  const frozen = async (...files: string[]) => parseSnapshot(await prepare(await settings(...files), [], CONFIG, CLAIM), 'workflow').payload.workflow.reviews;
  assert.deepEqual(await frozen(shared, rules('shared', 'sensitive_paths: []')), { gate_level: 'full', gate_full_paths: ['migrations/**', '*.sql'], sensitive_paths: [] });
  assert.deepEqual(await frozen(file('classic', 'reviews: {claude_review: always}')), { claude_review: 'always' });
  assert.equal(await frozen(file('classic')), undefined);
});

test('the frozen Claude review follows the files\' claude_review, under the Task\'s key and at each layer', async () => {
  const frozen = async (word: string, review: 'claude' | 'codex' | undefined, claudeReview: 'ticket' | 'always'): Promise<unknown[]> => {
    const root = await settings(file('classic', 'reviews:', `  claude_review: ${word}`));
    const bytes = await prepareWorkflowSnapshot(WORKSPACE, { ...CONFIG, claudeReview }, taskText(...(review === undefined ? [] : [`review: ${review}`])), review, root, CLAIM);
    const { payload } = parseSnapshot(bytes, 'workflow');
    assert.deepEqual(payload.workflow.reviews, { claude_review: word });
    return [stepOf(payload.workflow, 'claude_review').enabled, payload.required_check_ids[0]];
  };
  const alone = { any_of: ['codex_gate'] };
  const joint = { any_of: ['claude_review', 'codex_gate'] };
  for (const setting of ['ticket', 'always'] as const) {
    assert.deepEqual(await frozen('always', undefined, setting), [true, joint]);
    assert.deepEqual(await frozen('ticket', undefined, setting), [false, alone]);
    for (const word of ['ticket', 'always']) {
      assert.deepEqual(await frozen(word, 'claude', setting), [true, joint]);
      assert.deepEqual(await frozen(word, 'codex', setting), [false, alone]);
    }
  }
  // Each layer by its own word; with the gate's step off, Claude reviews whatever the word.
  const root = await settings(file('classic', 'reviews: {claude_review: always}'), file('shared', 'reviews: {claude_review: ticket}'));
  const { settled } = await validateWorkflowLayers(WORKSPACE, { ...CONFIG, claudeReview: 'ticket' }, taskText(), undefined, { configRoot: root });
  assert.deepEqual(settled.layers.map(({ layer, workflow }) => [layer, stepOf(workflow, 'claude_review').enabled]), [['template', false], ['shared', true], ['overlay', false]]);
  const gateOff = await settings(file('classic', 'reviews: {claude_review: ticket}', 'steps:', '  codex_gate: {enabled: false}'));
  assert.equal(stepOf(parseSnapshot(await prepare(gateOff, [], CONFIG, CLAIM), 'workflow').payload.workflow, 'claude_review').enabled, true);
});

test('every reader of a workspace without a file goes by the shared one: the plan check, the plan revision, the approval, the plan source, the Workflow page, the editor\'s Preview and sf workflow validate', async () => {
  const env = await newEnv('shared-readers');
  const repo = await newRepo(env, 'shared-readers-repo', false, 'echo all tests passed');
  const shared = file('classic', 'planning:', '  task_check: {enabled: false, executor: codex, codex: {effort: low}}', '  plan_revision: {enabled: true, rounds: 4, model: common}', '  approval: {mode: required}', '  request: {planning_source: jira}', 'reviews: {claude_review: always}');
  await mkdir(join(env.config, 'workflows'));
  const path = join(env.config, 'workflows', '_shared.yaml');
  await writeFile(path, shared);
  const policy = await resolveTaskCheckPolicy('app', env.config);
  assert.deepEqual([policy.enabled, policy.executor, policy.codex], [false, 'codex', { effort: 'low' }]);
  const revision = revisionPolicy(policy.revisionPatch, undefined);
  assert.deepEqual([revision.enabled, revision.rounds, revision.model], [true, 4, 'common']);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-1', task('T-1', 'Task'), new JobStore(env.state));
  await assert.rejects(checkPlanApproval({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-1', env.config, { approvedAt: async () => undefined }), { code: 'plan_approval_required' });
  assert.deepEqual(await readPlanningSource('app', env.config), { planning_source: 'jira', planning_problem: null });
  assert.equal((await readWorkflowView('app', env.config))?.selection?.state, 'ok');
  const service = { configRoot: env.config, config: { ...CONFIG, reviewModel: undefined, codexModel: undefined } as Config };
  assert.equal((await previewWorkflowOverlay('app', file('shared', 'planning: {approval: {mode: advisory}}', 'reviews: {claude_review: ticket}'), service)).valid, true);
  // The merged result, printed; then the shared file's fault on stderr, the file named.
  const printed = await runCli(env, ['workflow', 'validate', 'app']);
  assert.deepEqual([printed.code, printed.stderr], [0, '']);
  const effective = parseYaml(printed.stdout) as Template;
  assert.deepEqual(effective.reviews, { claude_review: 'always' });
  const stages = effective.planning!.stages;
  const stage = (id: string) => stages.find((each) => each.id === id)!;
  assert.deepEqual([stage('task_check').executor, stage('plan_revision').rounds, stage('approval').mode, stage('request').planning_source], ['codex', 4, 'required', 'jira']);
  await writeFile(path, `${shared}limits: {calibrated_budget: true}\n`);
  const broken = await runCli(env, ['workflow', 'validate', 'app']);
  assert.deepEqual([broken.code, broken.stdout, broken.stderr], [1, '', `${at(SHARED, `${shared}limits: {calibrated_budget: true}\n`, 'calibrated_budget')}: limits.calibrated_budget: Set per workspace: the shared settings file cannot set limits.calibrated_budget.\n`]);
  // Preview has a place only for a problem in the draft.
  assert.deepEqual(await previewWorkflowOverlay('app', file('shared'), service), { valid: false, diagnostic: { code: 'overlay_invalid', message: `${SHARED}: Set per workspace: the shared settings file cannot set limits.calibrated_budget.` } });
  assert.ok((await runCli(env, ['help'])).stdout.includes('workflows/_shared.yaml'));
});

test('a claim refuses a Task that names a workflow nobody has at the Task\'s workflow field, with or without a shared file and a workspace file; a known name leaves the routing\'s refusal', { timeout: 300_000 }, async () => {
  const env = await newEnv('shared-routing');
  const repo = await newRepo(env, 'shared-routing-repo', false);
  const jobs = new JobStore(env.state);
  const put = (ticket: string, front: string) => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Greet').replace('---\n', `---\n${front}`), jobs);
  await put('R-1', 'workflow: other\noverrides: simplify:enabled=false\n');
  await put('R-2', 'workflow: classic\noverrides: simplify:enabled=false\n');
  await mkdir(join(env.config, 'workflows'));
  const [common, own] = ['_shared', 'app'].map((name) => join(env.config, 'workflows', `${name}.yaml`)) as [string, string];
  const nobody = ['invalid_content', '.software-factory/R-1.md: workflow: No workflow of this workspace and no template has this name.'];
  const variant = (changes: string): string[] => ['workflow_routing_variant', `A workflow claim runs the workspace's routing; the Task changes ${changes} (only model, effort and skills overrides are allowed).`];
  const served = await serve(env);
  // The refusal of a start, which leaves no job.
  const start = async (ticket: string): Promise<string[]> => {
    const { code, message } = await refused(served, 'start', { workspace: 'app', ticket });
    assert.equal(await jobs.read('app', ticket), undefined);
    return [code, message];
  };
  try {
    // No settings file, then a shared one that the workspace's file does not extend, one that it
    // does, and the shared one alone.
    assert.deepEqual(await start('R-1'), nobody);
    await writeFile(common, file('classic'));
    await writeFile(own, file('classic'));
    assert.deepEqual(await start('R-1'), nobody);
    await writeFile(own, file('shared'));
    assert.deepEqual(await start('R-1'), nobody);
    await rm(own);
    assert.deepEqual(await start('R-1'), nobody);
    // A workflow that there is: the routing's own refusal stays.
    assert.deepEqual(await start('R-2'), variant('simplify:enabled'));
  } finally {
    await stop(served);
  }
});

test('a real claim freezes the shared file\'s limits over the settings and the Task\'s override over its model; a later change of the file reaches the next claim, not the running job, in a new runner too', { timeout: 300_000 }, async () => {
  const env: Env = await newEnv('shared-claim', { SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30', SF_MODEL: 'set-implementer' });
  const repo = await newRepo(env, 'shared-claim-repo', false);
  const jobs = new JobStore(env.state);
  const put = (ticket: string, front = '') => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, task(ticket, 'Greet').replace('---\n', `---\n${front}`), jobs);
  await put('S-1', 'overrides: implement:model=task-model\n');
  await put('S-2');
  await mkdir(join(env.config, 'workflows'));
  const save = (name: string, text: string): Promise<void> => writeFile(join(env.config, 'workflows', `${name}.yaml`), text);
  const common = (turns: number, model: string, ...lines: string[]): string => file('classic', `limits: {implementer_max_turns: ${turns}, implementer_turn_limit_continues: 2, stalled_review_rounds: ${turns}, gate_token_budget: {tokens_per_block: ${turns}, changed_lines_per_block: 7}}`, 'steps:', `  implement: {model: ${model}}`, ...lines);
  const frozen = async (ticket: string): Promise<unknown[]> => {
    const { payload } = JSON.parse(await readFile(join(jobs.dir('app', ticket), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
    return [LIMIT_NAMES.map((name) => payload.workflow.limits[name]), payload.resolved_limits, stepOf(payload.workflow, 'implement').model];
  };
  // The turn cap and the model each Implementer turn that ended was started with, sorted (a turn the
  // pause cut off leaves no line in the log).
  const launched = async (): Promise<string[]> => (await exists(join(env.home, 'fake-claude.log')) ? await fakeLog(env) : []).map(({ argv }) => ['--max-turns', '--model'].map((flag) => {
    const index = argv.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
    return argv[index] === flag ? argv[index + 1] : argv[index]?.slice(flag.length + 1);
  }).join(' ')).sort();
  const held = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}`, startFile: `${name}.started`, waitFile: `${name}.go` });
  const started = (name: string): Promise<void> => until(`${name} to start`, () => exists(join(env.home, `${name}.started`)));
  const release = (name: string): Promise<void> => writeFile(join(env.home, `${name}.go`), '');
  const cli = async (...args: string[]): Promise<void> => {
    const done = await runCli(env, args);
    assert.equal(done.code, 0, done.stdout + done.stderr);
  };
  await script(env, [held('first'), held('again'), held('next')]);

  await save('_shared', common(9, 'shared-model', 'planning: {approval: {mode: required}}'));
  let served = await serve(env);
  try {
    // The shared file's approval mode holds the start until the workspace's own file replaces it.
    assert.equal((await refused(served, 'start', { workspace: 'app', ticket: 'S-1' })).code, 'plan_approval_required');
    await save('app', file('shared', 'planning: {approval: {mode: advisory}}'));
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    await started('first');
    // The gate's rounds, which no file names, are the template's; the last three, the factory's own.
    const limitsOf = (turns: number): unknown[] => [turns, 5, turns, 2, 30, { tokens_per_block: turns, changed_lines_per_block: 7 }, 30, 2, 10];
    const first = [limitsOf(9), LIMIT_NAMES, 'task-model'];
    assert.deepEqual(await frozen('S-1'), first);
    await save('_shared', common(11, 'later-model'));
    await cli('pause', 'app', 'S-1');
    await waitFor(served, 'S-1', 'paused');
    await stop(served);
    served = await serve(env);
    await cli('resume', 'app', 'S-1');
    await started('again');
    assert.deepEqual(await frozen('S-1'), first);
    await call(served, 'start', { workspace: 'app', ticket: 'S-2' });
    await started('next');
    assert.deepEqual(await frozen('S-2'), [limitsOf(11), LIMIT_NAMES, 'later-model']);
    await release('again');
    await release('next');
    await until('both turns to end', async () => (await launched()).length >= 2);
    assert.deepEqual(await launched(), ['11 later-model', '9 task-model']);
    await cli('abort', 'app', 'S-1');
    await cli('abort', 'app', 'S-2');
  } finally {
    await stop(served);
  }
});

// ---------- The workspace's own workflows (workflows/<workspace>/<id>.yaml) under the settings ----------

const READERS = 'workflows/app/readers.yaml';
// Two skill steps, and bindings of the file's own. The same text for another name of the file.
const readers = (id = 'readers'): string => [
  'schema_version: 1', `id: ${id}`, 'bindings: {actions: {skill: {executor: claude, handler: skill, settings: {prompt: Look twice}}}}',
  'flow:', '  id: job', '  kind: sequential', '  children:',
  '    - {id: first, action: skill, skills: [tdd]}', '    - {id: second, action: skill, skills: [tdd], when: {result: first, status: pass}}', '',
].join('\n');

async function putReaders(root: string, id = 'readers', text = readers(id)): Promise<void> {
  await mkdir(join(root, 'workflows', 'app'), { recursive: true });
  await writeFile(join(root, 'workflows', 'app', `${id}.yaml`), text);
}

// A second template in this process alone: other tests read the factory's folder at the same time.
async function secondTemplate(id: string): Promise<() => void> {
  const path = (name: string): string => fileURLToPath(new URL(`../../workflows/${name}.yaml`, import.meta.url));
  const text = (await readFile(path('classic'), 'utf8')).replace('\nid: classic\n', `\nid: ${id}\n`);
  const read = fs.readFile;
  fs.readFile = (async (...args: Parameters<typeof read>) => (String(args[0]) === path(id) ? text : read(...args))) as typeof read;
  syncBuiltinESMExports();
  return () => {
    fs.readFile = read;
    syncBuiltinESMExports();
  };
}

test('a file of the workspace and a template of one name are two: shared settings change the template alone, and a Task that names the name gets the file as it stands; a file with the taken name classic is never read', async (t) => {
  t.after(await secondTemplate('readers'));
  const shared = file('readers', 'steps: {implement: {model: shared-model}}');
  for (const own of [undefined, file('shared', 'steps: {simplify: {model: own-model}}')]) {
    const root = await settings(shared, own);
    // Without the workspace's file the name means the template, with every change of the settings.
    assert.deepEqual([(await loadWorkflow('app', root, taskOf('workflow: readers'))).template, stepOf((await loadWorkflow('app', root, taskOf('workflow: readers'))).workflow, 'implement').model], ['readers.yaml', 'shared-model']);
    await putReaders(root);
    await putReaders(root, 'classic', 'schema_version: 1\n');
    const inherited = await loadWorkflow('app', root);
    assert.deepEqual([inherited.template, inherited.own, inherited.shared, stepOf(inherited.workflow, 'implement').model], ['readers.yaml', undefined, SHARED, 'shared-model']);
    const chosen = await loadWorkflow('app', root, taskOf('workflow: readers', 'overrides: first:model=task-model'));
    assert.deepEqual([chosen.template, chosen.own, chosen.shared, chosen.overlay, childIds(chosen.workflow), stepOf(chosen.workflow, 'first').model], [READERS, true, undefined, undefined, ['first', 'second'], 'task-model']);
    const other = await loadWorkflow('app', root, taskOf('workflow: classic'));
    assert.deepEqual([other.template, other.own, other.shared, stepOf(other.workflow, 'implement').model], [CLASSIC, undefined, undefined, null]);
  }
  // The workspace's own extends finds its file first; without any settings a workspace runs classic.
  const root = await settings(undefined, file('readers', 'steps: {first: {model: own-model}}'));
  await putReaders(root);
  for (const lines of [[], ['workflow: readers']]) {
    const loaded = await loadWorkflow('app', root, taskOf(...lines));
    assert.deepEqual([loaded.template, loaded.own, loaded.overlay, stepOf(loaded.workflow, 'first').model], [READERS, true, OWN, 'own-model']);
  }
  const bare = await settings();
  await putReaders(bare);
  await putReaders(bare, 'classic', 'schema_version: 1\n');
  assert.deepEqual([(await loadWorkflow('app', bare)).template, (await loadWorkflow('app', bare, taskOf('workflow: classic'))).template], [CLASSIC, CLASSIC]);
});

test('the plan check, the size of the rules, the approval and the planner\'s skills come from the workspace\'s settings, whichever workflow a Task names; without a word there, from the classic template', async () => {
  const workspace = { name: 'app', readCheckout: temp, workCheckout: temp };
  const planned = ['planning:', '  rules_max_bytes: 43210', '  approval: {mode: required}', '  task_check: {executor: codex}'];
  const approval = (root: string, ...lines: string[]) => checkPlanApproval(workspace, 'T-1', root, { approvedAt: async () => undefined }, taskText(...lines));
  for (const own of [file('classic', ...planned), file('readers', ...planned)]) {
    const root = await settings(undefined, own);
    await putReaders(root);
    await putReaders(root, 'look');
    for (const named of ['readers', 'look', 'classic']) {
      await assert.rejects(approval(root, `workflow: ${named}`), { code: 'plan_approval_required' });
    }
    assert.deepEqual(await rulesBudget('app', root, 1), { maxBytes: 43210, file: OWN });
    assert.equal((await resolveTaskCheckPolicy('app', root)).executor, 'codex');
    const [planner, classic] = [await loadWorkflow('app', root), await loadWorkflow('app', await settings())].map((loaded) => skillListOf(loaded, 'planner_session')) as [SkillList, SkillList];
    assert.deepEqual(planner, classic);
    assert.deepEqual([planner.file, planner.names.length > 0], [null, true]);
  }
  // A Task that names an own file brings no approval, no plan check and no size of the rules.
  const root = await settings();
  await putReaders(root);
  assert.equal(await approval(root, 'workflow: readers'), 'advisory');
  assert.deepEqual(await rulesBudget('app', root, 1), { maxBytes: 1 });
});

test('the bindings of an own file reach the plan steps of the settings that extend it, and of no other; the warning about the tests goes by the workflow that a Task names', async () => {
  const planStep = 'insert_after: [{after: task_check, step: {id: plan_words, executor: claude, action: skill, skills: [tdd], findings: comments}}]';
  const read = async (own: string): Promise<unknown[]> => {
    const root = await settings(undefined, own);
    await putReaders(root);
    const { workflow } = await loadWorkflow('app', root);
    return [workflow.planning!.steps!.map(({ id }) => id), workflow.bindings.actions!.skill!.settings?.prompt];
  };
  assert.deepEqual(await read(file('readers', planStep)), [['plan_words'], 'Look twice']);
  assert.deepEqual(await read(file('classic', planStep)), [['plan_words'], undefined]);
  // A plan step keeps its own rules: left out, its findings are no fault of the own workflow.
  assert.deepEqual(await read(file('readers', planStep.replace(', findings: comments', ''))), [['plan_words'], 'Look twice']);

  const warned = async (own: string | undefined, ...lines: string[]): Promise<boolean> => {
    const root = await settings(undefined, own);
    await putReaders(root);
    return (await workflowWarnings({ name: 'app' }, root, (await loadWorkflow('app', root, taskOf(...lines))).workflow)).includes(NO_TEST_COMMAND_WARNING);
  };
  assert.deepEqual([await warned(undefined), await warned(undefined, 'workflow: readers'), await warned(file('readers')), await warned(file('readers'), 'workflow: classic')], [true, false, false, true]);
  const off = structuredClone((await loadWorkflow('app', await settings())).workflow);
  stepOf(off, 'tests').enabled = false;
  assert.deepEqual(await workflowWarnings({ name: 'app' }, await settings(), off), []);
});

test('settings that do not load refuse a Task that names a sound workflow; so does an own file at fault that they extend, and one that nobody names refuses nothing', async () => {
  const wrong = file('classic', 'steps: {missing: {model: m}}');
  const root = await settings(undefined, wrong);
  await putReaders(root);
  const said = `${at(OWN, wrong, 'missing')}: steps.missing: `;
  for (const lines of [[], ['workflow: readers'], ['workflow: classic'], ['workflow: nobody']]) {
    const [first] = await failure(() => loadWorkflow('app', root, taskOf(...lines)));
    assert.ok(first!.startsWith(said), first);
  }
  const broken = readers('look').replace('second, action: skill', 'second, action: tests');
  await putReaders(root, 'look', broken);
  await writeFile(join(root, OWN), file('look'));
  for (const lines of [[], ['workflow: readers']]) {
    assert.deepEqual(await failure(() => loadWorkflow('app', root, taskOf(...lines))), [`${at('workflows/app/look.yaml', broken, 'action: tests')}: flow.children.1.action: Use the action skill, which reads, run, which runs a command, or ask, which asks a person.`]);
  }
  await rm(join(root, OWN));
  assert.equal((await loadWorkflow('app', root, taskOf('workflow: readers'))).template, READERS);
});

test('the rules of an own file hold for what the settings make of it: a fault that a change brings is cited at the line of that change, also a changed binding', async () => {
  const insert = (step: string, after = 'first'): string => file('readers', 'insert_after:', `  - after: ${after}`, `    step: {id: again, executor: claude, ${step}}`);
  const root = await settings();
  await putReaders(root);
  const FIX = 'Use findings: comments or findings: fail. This workflow has no Fix step.';
  const ACTION = 'Use the action skill, which reads, run, which runs a command, or ask, which asks a person.';
  const HANDLER = 'bindings: {actions: {skill: {executor: claude, handler: tests}}}';
  const cases: ReadonlyArray<readonly [own: string, ...told: Array<readonly [needle: string, rest: string]>]> = [
    [file('readers', 'steps: {first: {findings: fix}}'), ['findings: fix', `steps.first.findings: ${FIX}`]],
    [insert('action: skill, skills: [tdd], findings: fix'), ['findings: fix', `insert_after.0.step.findings: ${FIX}`]],
    [insert('action: implement'), ['action: implement', `insert_after.0.step.action: ${ACTION}`]],
    // Both faults of the step are told at once.
    [insert('action: implement, findings: fix'), ['action: implement', `insert_after.0.step.action: ${ACTION}`], ['findings: fix', `insert_after.0.step.findings: ${FIX}`]],
    [insert('action: implement, findings: comments'), ['action: implement', `insert_after.0.step.action: ${ACTION}`]],
    // Both steps have this action. The one line is told once.
    [file('readers', HANDLER), ['handler', `bindings.actions.skill.handler: ${ACTION}`]],
    [insert('action: skill, skills: [tdd], findings: comments, when: {result: second, status: pass}'), ['result', 'insert_after.0.step.when.result: Use the result of an earlier step.']],
    [insert('action: skill, skills: [tdd], findings: comments, when: {result: first, status: findings}'), ['status', 'insert_after.0.step.when.status: Write status: pass or status: fail.']],
  ];
  for (const [own, ...told] of cases) {
    await writeFile(join(root, OWN), own);
    assert.deepEqual(await failure(() => loadWorkflow('app', root)), told.map(([needle, rest]) => `${at(OWN, own, needle)}: ${rest}`), own);
  }
  // The step got the executor of its action before the settings changed the binding.
  const bound = file('readers', 'bindings: {actions: {skill: {executor: builtin, handler: skill}}}');
  await writeFile(join(root, OWN), bound);
  for (const line of await failure(() => loadWorkflow('app', root))) {
    assert.ok(line.startsWith(`${at(OWN, bound, 'executor')}: bindings.actions.skill.executor: `), line);
  }
  // Sound changes make one flow: the inserted step runs, and a later condition reads it. Without a
  // word on its findings it has comments, as a step of the file has.
  for (const [field, findings] of [['', 'comments'], [', findings: comments', 'comments'], [', findings: fail', 'fail']] as const) {
    await writeFile(join(root, OWN), insert(`action: skill, skills: [tdd], when: {result: second, status: fail}${field}`, 'second'));
    const { workflow } = await loadWorkflow('app', root);
    assert.deepEqual([childIds(workflow), stepOf(workflow, 'again').findings], [['first', 'second', 'again'], findings], field);
  }
  // The settings make a judge of a step of the file, and the other steps stay as they are.
  await writeFile(join(root, OWN), file('readers', 'steps: {first: {findings: fail}}'));
  for (const text of [readers(), readers().replace('id: first, action: skill,', 'id: first, action: skill, findings: comments,')]) {
    await putReaders(root, 'readers', text);
    const { workflow } = await loadWorkflow('app', root);
    assert.deepEqual(['first', 'second'].map((id) => stepOf(workflow, id).findings), ['fail', 'comments'], text);
  }
});

test('a start whose settings extend an own file that breaks before the rules are collected stops with rules_failed and names the file; a restart after the correction runs it', { timeout: 300_000 }, async () => {
  const env = await newEnv('own-rules');
  const repo = await newRepo(env, 'own-rules-repo', false);
  const path = join(env.config, 'workflows', 'app', 'readers.yaml');
  await putReaders(env.config);
  await writeFile(join(env.config, 'workflows', 'app.yaml'), file('readers'));
  // Git runs this filter when it writes the worktree, after the claim has read the file. It breaks the
  // file once.
  await writeFile(join(repo, '.gitattributes'), 'README.md filter=late\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'filter');
  git(repo, 'config', 'filter.late.smudge', `sh -c 'test -e "${env.home}/broken" || { echo "extends: classic" >> "${path}"; touch "${env.home}/broken"; }; cat'`);
  const jobs = new JobStore(env.state);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'R-1', task('R-1', 'Look'), jobs);
  const answer = { output: { summary: 'Nothing to say.', comments: [] }, costTotal: 0.02 };
  await reviewScript(env, [answer, answer]);
  const served = await serve(env);
  try {
    const said = `The plan check settings of app cannot be read: ${at(READERS, `${readers()}extends`, 'extends')}: extends: Remove extends. This file defines the whole workflow. Fix it, then sf restart the ticket.`;
    assert.deepEqual(await refused(served, 'start', { workspace: 'app', ticket: 'R-1' }), { code: 'rules_failed', message: said });
    const failed = await jobs.read('app', 'R-1');
    assert.deepEqual([failed?.state, failed?.error?.code], ['failed', 'rules_failed']);
    await putReaders(env.config);
    const again = await runCli(env, ['restart', 'app', 'R-1']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    await waitFor(served, 'R-1', 'completed');
  } finally {
    await stop(served);
  }
});
