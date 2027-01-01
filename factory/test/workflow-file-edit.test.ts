// Check and Save of one of a workspace's own workflows (src/workflow-file-edit.ts). Check judges the
// text given as the claim of a Task that names it: a missing file or folder and a saved file with bad
// YAML do not matter, each kind of fault comes with its file and place, and the workspace's default is
// judged alone first and then with its settings. A file of differences is judged over its template or
// the shared settings, with the rounds of the settings' plan revision. It takes no lock and writes nothing. Save writes the
// exact bytes at 0600 in a folder made at 0700, over the digest that was read, under the locks of the
// settings' Save. What another writer does during its check is found at the last look: a file that
// came, changed, went, grew over the limit or became a link, and a folder that was renamed and made
// anew or became a link. A changed folder is told also when the check fails, before the fault. Check
// never opens the saved file, and Save opens it only to compare a digest. Unsafe entries, the limits
// and the names that the factory keeps are refused by both.
// Delete renames the file to a copy beside it and Undo renames that copy back, whatever the bytes say.
// Delete keeps the default and refuses when the settings cannot tell it; both take the locks of a save
// and look at the folders and the names right before the rename, and a refusal leaves both names.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { projectWorkflowView, type WorkflowViewProjection } from '../src/dashboard-workflow.js';
import { workflowList } from '../src/dashboard-workflow-catalog.js';
import { FactoryError } from '../src/errors.js';
import { claimHookProblem } from '../src/execution/workflow-hooks.js';
import { shownChatGptList } from '../src/planning-skills.js';
import { tryLock } from '../src/pid-lock.js';
import { saveRegistry } from '../src/registry.js';
import { skillMembers } from '../src/skills.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { ticketWorkflows } from '../src/ticket-workflows.js';
import { loadWorkflow } from '../src/workflow.js';
import { workflowCommand } from '../src/workflow-cli.js';
import { checkWorkflowFile,deleteWorkflowFile, restoreWorkflowFile, saveWorkflowFile, WORKFLOW_FILE_ERRORS } from '../src/workflow-file-edit.js';
import { type OverlayService, saveWorkflowOverlay } from '../src/workflow-overlay.js';
import { prepareClaim } from '../src/workflow-snapshot.js';
import { newEnv, newRepo, temp } from './support/harness.js';

const CONFIG: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: true, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};

const LOOK = `schema_version: 1
id: look
flow:
  id: job
  kind: sequential
  children:
    - {id: first, action: skill, skills: [tdd]}
    - {id: second, action: skill, skills: [tdd]}
`;
const DEFAULT = 'schema_version: 1\nextends: look\n';
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const HOOK = '#!/bin/sh\nexit 0\n';
const hooks = (digest: string): string => `bindings:\n  hooks:\n    lint: {script: lint, sha256: "${digest}", timeout_ms: 5000}\n`;

interface Site { root: string; service: OverlayService; folder: string; file: string }

// A settings folder with app and web registered.
async function site(name: string, settings?: string): Promise<Site> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: repo } } }, env.config);
  const folder = join(env.config, 'workflows', 'app');
  const at = { root: env.config, service: { config: CONFIG, configRoot: env.config }, folder, file: join(folder, 'look.yaml') };
  if (settings !== undefined) {
    await mkdir(dirname(folder), { mode: 0o700 });
    await writeFile(join(dirname(folder), 'app.yaml'), settings);
  }
  return at;
}
async function put(at: Site, bytes: string | Buffer = LOOK): Promise<string> {
  await mkdir(at.folder, { recursive: true });
  await writeFile(at.file, bytes);
  return sha(bytes);
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const check = (at: Site, content: string, id = 'look') => checkWorkflowFile('app', { id, content }, at.service);
const save = (at: Site, content: string, digest: string | null, id = 'look') => saveWorkflowFile('app', { id, content }, digest, at.service);
const refusal = (code: string, message = (WORKFLOW_FILE_ERRORS as Record<string, string>)[code]) => (error: unknown): boolean => {
  assert.ok(error instanceof FactoryError, String(error));
  assert.deepEqual([error.code, error.message], [code, message]);
  return true;
};
const invalid = (file: string, line: number | null, column: number | null, message: string) => ({ valid: false, diagnostic: { code: 'workflow_file_invalid', file, line, column, message } });
const FILE = 'workflows/app/look.yaml';

// Check and Save refuse the text alike, and Save leaves what is saved.
async function refusedBoth(at: Site, content: string, file: string, line: number | null, column: number | null, message: string): Promise<void> {
  const before = await readFile(at.file).catch(() => null);
  assert.deepEqual(await check(at, content), invalid(file, line, column, message));
  await assert.rejects(save(at, content, before === null ? null : sha(before)), refusal('workflow_file_invalid', `${file}${line === null ? '' : `:${line}:${column}`}: ${message}`));
  assert.deepEqual(await readFile(at.file).catch(() => null), before);
}

// What the page shows of the workflow that a Task gets from the saved files: one that names the ID,
// or one that names none.
async function taskView(at: Site, id?: string): Promise<WorkflowViewProjection> {
  const task = id === undefined ? undefined : taskWorkflow(`---\nworkflow: ${id}\n---\n`);
  const loaded = await loadWorkflow('app', at.root, task, undefined, undefined, () => skillMembers());
  const { workspaces } = JSON.parse(await readFile(join(at.root, 'workspaces.json'), 'utf8')) as { workspaces: { app: { read_checkout: string } } };
  return projectWorkflowView('app', loaded, workspaces.app, CONFIG, await shownChatGptList(at.root));
}

// Run work, and once meanwhile, right before a read of the given file by the check. CLAIMED: the
// claim has read the settings files by the time that it reads the classic template. A default that is
// checked alone first reads them again after that; for any other workflow only the last look is left.
// UNCLAIMED: the second read of the registry, after the first look and before the claim reads a setting.
const CLAIMED = ['classic.yaml', 1] as const;
const UNCLAIMED = ['workspaces.json', 2] as const;
async function during<T>(meanwhile: () => Promise<void>, work: () => Promise<T>, [file, nth]: readonly [string, number] = CLAIMED): Promise<T> {
  const { readFile: read } = fs.promises;
  let reads = 0;
  fs.promises.readFile = (async (...args: Parameters<typeof read>) => {
    if (basename(String(args[0])) === file && ++reads === nth) {
      await meanwhile();
    }
    return read(...args);
  }) as typeof read;
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    fs.promises.readFile = read;
    syncBuiltinESMExports();
    assert.ok(reads >= nth, `the check read ${file}`);
  }
}

test('Check: a text without a file or a folder passes and makes neither; one over a saved file with bad YAML passes; the projection is the one of a Task that names the workflow', async () => {
  const at = await site('wf-file-check');
  const alone = await check(at, LOOK);
  assert.equal(await exists(join(at.root, 'workflows')), false);
  await put(at, 'flow: [');
  const repair = await check(at, LOOK);
  assert.equal(await readFile(at.file, 'utf8'), 'flow: [');
  await put(at);
  const projection = await taskView(at, 'look');
  assert.deepEqual([projection.own_file, projection.template_id, projection.nodes.map(({ id }) => id)], [FILE, 'look', ['job', 'first', 'second']]);
  assert.deepEqual([alone, repair], [{ valid: true, projection }, { valid: true, projection }]);
});

test('Check and Save refuse the first fault with its file, line and column: YAML, the ID, the schema, what the file leaves out, the order of the steps, a skill that is not installed', async () => {
  const at = await site('wf-file-faults');
  await put(at);
  for (const [text, line, column, message] of [
    ['flow: [\n', 2, 1, 'Fix the YAML syntax. Put quotes around text that contains punctuation.'],
    [LOOK.replace('id: look', 'id: other'), 2, 1, 'Set id to match the file name without .yaml.'],
    [LOOK.replace('kind: sequential', 'kind: SENTINEL'), 5, 3, 'Expected "sequential".'],
    [LOOK.replace('{id: first, action: skill, skills: [tdd]}', '{id: first, action: run}'), 7, 7, 'Write the command in shell.'],
    [LOOK.replace('{id: first,', '{id: first, when: {result: second, status: pass},'), 7, 26, 'Use the result of an earlier step.'],
    [LOOK.replace('[tdd]', '[missing]'), 7, 43, 'Skill 1 is not installed (sf skills lists the installed ones).'],
  ] as const) {
    await refusedBoth(at, text, FILE, line, column, message);
  }
});

test('an own file that names a quick fix\'s two sizes, a complete one and one of differences: Check passes it, Save writes it as it is, and its projection is the one of the file without them; a wrong number is refused at its line', async () => {
  const at = await site('wf-file-sizes');
  let digest: string | null = null;
  for (const text of [LOOK, CODE]) {
    const sized = `${text}limits:\n  quick_fix_max_lines: 60 # ours\n  quick_fix_max_files: 4\n`;
    const plain = await check(at, text);
    assert.deepEqual(await check(at, sized), plain);
    const saved = await save(at, sized, digest);
    digest = sha(sized);
    assert.deepEqual([{ valid: true, projection: saved.projection }, saved.sha256, await readFile(at.file, 'utf8')], [plain, digest, sized]);
    assert.doesNotMatch(JSON.stringify(saved.projection), /quick_fix_max|SF_QUICK_FIX/);
    await refusedBoth(at, sized.replace('files: 4', 'files: 0'), FILE, sized.split('\n').length - 1, 3, 'Must be at least 1.');
  }
});

test('the look at the hooks of a claim\'s snapshot names the binding and what is wrong with its script: missing, then changed; the registered script passes', async () => {
  const at = await site('wf-file-hooks', `schema_version: 1\nextends: classic\n${hooks(sha(HOOK))}steps:\n  implement: {hooks: {before: [lint]}}\n`);
  const { snapshot } = await prepareClaim({ name: 'app', readCheckout: at.root, workCheckout: at.root }, CONFIG, '', undefined, at.root);
  const problem = (message: string) => ({ id: 'lint', script: 'hooks/lint.sh', message: `bindings.hooks.lint: ${message}` });
  assert.deepEqual(await claimHookProblem(snapshot, at.root), problem('The hook\'s script is missing.'));
  await mkdir(join(at.root, 'hooks'));
  await writeFile(join(at.root, 'hooks', 'lint.sh'), `${HOOK}# edited\n`);
  assert.deepEqual(await claimHookProblem(snapshot, at.root), problem('The hook\'s script is not the registered one: its SHA-256 differs.'));
  await writeFile(join(at.root, 'hooks', 'lint.sh'), HOOK);
  assert.equal(await claimHookProblem(snapshot, at.root), undefined);
});

test('no step of an own workflow takes a hook, neither in its file nor from the settings: Check and Save refuse it where it stands, before any script is read', async () => {
  const at = await site('wf-file-own-hooks');
  await put(at);
  const none = 'A step with the action skill takes no hooks: put them on the implement step.';
  await refusedBoth(at, `${LOOK.replace('id: first, action: skill,', 'id: first, action: skill, hooks: {before: [lint]},')}${hooks(sha(HOOK))}`, FILE, 7, 34, none);
  await writeFile(join(at.root, 'workflows', 'app.yaml'), `${DEFAULT}${hooks(sha(HOOK))}steps:\n  first: {hooks: {before: [lint]}}\n`);
  await refusedBoth(at, LOOK, 'workflows/app.yaml', 7, 11, none);
});

test('the workspace\'s default passes with the change that its settings make over it, and another own workflow has no such change; Check and Save give the projection of a Task with that choice', async () => {
  const at = await site('wf-file-default', `${DEFAULT}steps:\n  first: {model: sonnet}\n`);
  await put(at);
  const other = LOOK.replace('id: look', 'id: other');
  const [asDefault, chosen] = [await check(at, LOOK), await check(at, other, 'other')];
  const saved = [await save(at, LOOK, sha(LOOK)), await save(at, other, null, 'other')];
  const views = [await taskView(at, 'look'), await taskView(at, 'other')];
  assert.deepEqual([asDefault, chosen], views.map((projection) => ({ valid: true, projection })));
  assert.deepEqual(saved.map(({ projection }) => projection), views);
  assert.deepEqual(views[0], await taskView(at));
  const models = views.map(({ nodes }) => nodes.flatMap((node) => (node.type === 'step' ? [node.model] : [])));
  assert.deepEqual(models, [['sonnet', null], [null, null]]);
  assert.deepEqual(views.map(({ planning }) => planning === null), [false, true]);
});

test('the workspace\'s default is checked alone first: its own fault is told at its line although the settings write over that field; a step that it drops is told at the settings that still change it', async () => {
  const at = await site('wf-file-layers', `${DEFAULT}steps:\n  first: {skills: [tdd]}\n`);
  await put(at);
  const missing = 'Skill 1 is not installed (sf skills lists the installed ones).';
  const broken = LOOK.replace('[tdd]', '[missing]');
  await refusedBoth(at, broken, FILE, 7, 43, missing);
  assert.equal((await check(at, LOOK)).valid, true);
  await writeFile(join(at.root, 'workflows', 'app.yaml'), `${DEFAULT}steps:\n  second: {model: sonnet}\n`);
  const dropped = LOOK.replace('    - {id: second, action: skill, skills: [tdd]}\n', '');
  await refusedBoth(at, dropped, 'workflows/app.yaml', 4, 3, 'Unknown template step.');
  // The faults of both: the file's comes first.
  await refusedBoth(at, dropped.replace('[tdd]', '[missing]'), FILE, 7, 43, missing);
});

const CODE = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: sonnet}\n';

test('a new file of differences: Check and Save give the projection of a Task that names it, over the template or the shared settings, without planning and landing; one over itself or another own file is refused at extends', async () => {
  const at = await site('wf-file-differences');
  const checked = await check(at, CODE);
  const saved = await save(at, CODE, null);
  const projection = await taskView(at, 'look');
  assert.deepEqual([checked, saved], [{ valid: true, projection }, { sha256: sha(CODE), projection }]);
  assert.deepEqual([projection.own_file, projection.template_id, projection.planning, projection.landing], [FILE, 'classic', null, undefined]);
  const implement = projection.nodes.find(({ id }) => id === 'implement');
  assert.ok(implement?.type === 'step' && implement.model === 'sonnet');
  assert.equal(await readFile(at.file, 'utf8'), CODE);

  await writeFile(join(at.root, 'workflows', '_shared.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  implement: {effort: high}\n');
  const over = CODE.replace('classic', 'shared');
  const shared = await save(at, over, sha(CODE));
  assert.deepEqual([await check(at, over), shared.projection], [{ valid: true, projection: await taskView(at, 'look') }, await taskView(at, 'look')]);
  const both = shared.projection.nodes.find(({ id }) => id === 'implement');
  assert.deepEqual(both?.type === 'step' && [both.model, both.effort], ['sonnet', 'high']);

  await writeFile(join(at.folder, 'other.yaml'), LOOK.replace('id: look', 'id: other'));
  for (const base of ['look', 'other']) {
    await refusedBoth(at, CODE.replace('classic', base), FILE, 2, 1, 'Extend an installed template, shared or default.');
  }
  await refusedBoth(at, CODE.replace('classic', 'nobody'), FILE, 2, 1, 'Unknown template.');
  await refusedBoth(at, `${CODE}planning: {approval: {mode: required}}\n`, FILE, 5, 1, 'Set planning in the workspace settings file.');
});

const FROM_DEFAULT = 'schema_version: 1\nextends: default\nsteps:\n  implement: {effort: low}\n';
const effortAndModel = ({ nodes }: WorkflowViewProjection, id: string) => {
  const step = nodes.find((node) => node.id === id);
  return step?.type === 'step' && [step.effort, step.model];
};

test('a file that starts from the default: Check and Save give the projection of a Task that names it, with the settings under its values and without planning and landing; its own fault is told at its line, a fault of the settings at theirs', async () => {
  const settings = 'schema_version: 1\nextends: classic\nplanning: {approval: {mode: required}}\nsteps:\n  implement: {effort: high, model: opus}\n';
  const at = await site('wf-file-from-default', settings);
  const checked = await check(at, FROM_DEFAULT);
  const saved = await save(at, FROM_DEFAULT, null);
  const projection = await taskView(at, 'look');
  assert.deepEqual([checked, saved], [{ valid: true, projection }, { sha256: sha(FROM_DEFAULT), projection }]);
  assert.deepEqual([projection.own_file, projection.planning, projection.landing], [FILE, null, undefined]);
  assert.deepEqual([effortAndModel(projection, 'implement'), effortAndModel(await taskView(at), 'implement')], [['low', 'opus'], ['high', 'opus']]);
  await refusedBoth(at, FROM_DEFAULT.replace('implement', 'nobody'), FILE, 4, 3, 'Unknown template step.');
  await refusedBoth(at, `${FROM_DEFAULT}planning: {approval: {mode: required}}\n`, FILE, 5, 1, 'Set planning in the workspace settings file.');
  await writeFile(join(at.root, 'workflows', 'app.yaml'), settings.replace('implement', 'nobody'));
  await refusedBoth(at, FROM_DEFAULT, 'workflows/app.yaml', 5, 3, 'Unknown template step.');
});

test('a file that the settings extend cannot start from the default: Check, Save of the file and Save of the settings refuse it at its extends', async () => {
  const at = await site('wf-file-circle', DEFAULT);
  const digest = await put(at);
  const circle = 'This file starts from the workspace\'s default, so it cannot be the default. Extend an installed template or shared.';
  await refusedBoth(at, FROM_DEFAULT, FILE, 2, 1, circle);
  await writeFile(join(at.root, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\n');
  await save(at, FROM_DEFAULT, digest);
  await assert.rejects(saveWorkflowOverlay('app', DEFAULT, sha('schema_version: 1\nextends: classic\n'), at.service), refusal('overlay_invalid', `${FILE}:2:1: ${circle}`));
  assert.equal(await readFile(join(at.root, 'workflows', 'app.yaml'), 'utf8'), 'schema_version: 1\nextends: classic\n');
});

test('a Save of the settings that breaks a file over the default goes through, and the file is unusable in the list and in New ticket until the settings are repaired', async () => {
  const plain = 'schema_version: 1\nextends: classic\n';
  const settings = `${plain}insert_after:\n  - after: implement\n    step: {id: reader, executor: claude, action: skill, skills: [tdd]}\n`;
  const at = await site('wf-file-default-breaks', settings);
  await save(at, 'schema_version: 1\nextends: default\nsteps:\n  reader: {model: opus}\n', null);
  const problems = async () => {
    const row = (await workflowList(at.root)).workspaces.find(({ workspace }) => workspace === 'app')!.rows!.find(({ id }) => id === 'look')!;
    const choice = (await ticketWorkflows('app', at.root)).find(({ id }) => id === 'look')!;
    assert.equal(choice.problem, row.problem);
    return [row.problem, row.follows_default];
  };
  assert.deepEqual(await problems(), [null, true]);
  await saveWorkflowOverlay('app', plain, sha(settings), at.service);
  assert.equal(await readFile(join(at.root, 'workflows', 'app.yaml'), 'utf8'), plain);
  const [problem, follows] = await problems();
  assert.ok(typeof problem === 'string');
  assert.equal(follows, true);
  await assert.rejects(taskView(at, 'look'), { message: `${FILE}:4:3: steps.reader: Unknown template step.` });
  await saveWorkflowOverlay('app', settings, sha(plain), at.service);
  assert.deepEqual(await problems(), [null, true]);
});

test('a default made of differences is checked over its named base alone and then with the settings: its own fault is told although they write over it, theirs at their line; what passes is the projection of a Task without a choice', async () => {
  const at = await site('wf-file-differences-default', `${DEFAULT}steps:\n  implement: {effort: high}\n  reader: {skills: [tdd]}\n`);
  const reader = `${CODE}insert_after:\n  - after: implement\n    step: {id: reader, executor: claude, action: skill, skills: [tdd]}\n`;
  await put(at, reader);
  const saved = await save(at, reader, sha(reader));
  const projection = await taskView(at);
  assert.deepEqual([await check(at, reader), saved.projection], [{ valid: true, projection }, projection]);
  assert.ok(projection.planning !== null && projection.landing !== undefined);
  assert.deepEqual(projection, await taskView(at, 'look'));
  await refusedBoth(at, reader.replace('[tdd]', '[missing]'), FILE, 7, 57, 'Skill 1 is not installed (sf skills lists the installed ones).');
  // Without the step, the settings are the ones that still change it.
  await refusedBoth(at, CODE, 'workflows/app.yaml', 5, 3, 'Unknown template step.');
});

test('a default whose order only its settings repair: Check and Save refuse the file, sf workflow validate and a claim take the two together', async () => {
  const at = await site('wf-file-order', `${DEFAULT}steps:\n  proofread: {action: simplify}\n`);
  const reading = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: proofread, executor: claude, action: claude_review}\n';
  const none = 'No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.';
  await refusedBoth(at, reading, FILE, 5, 45, none);
  await put(at, reading);
  await refusedBoth(at, reading, FILE, 5, 45, none);
  for (const args of [['validate', 'app'], ['validate', 'app', 'look']]) {
    const [out, lines] = [[] as string[], [] as string[]];
    const code = await workflowCommand(args, { stdout: (text) => void out.push(text), stderr: (line) => void lines.push(line), configRoot: at.root });
    assert.deepEqual([code, lines.filter((line) => !line.startsWith('warning: ')), out.join('').includes('id: proofread\n')], [0, [], true], args.join(' '));
  }
  for (const line of ['', '---\nworkflow: look\n---\n']) {
    const { loaded } = await prepareClaim({ name: 'app', readCheckout: at.root, workCheckout: at.root }, CONFIG, line, undefined, at.root, { members: () => skillMembers() });
    assert.equal(loaded.template, FILE);
  }
  // As the default of no workspace it stands alone, and every reader refuses it.
  await rm(join(at.root, 'workflows', 'app.yaml'));
  await refusedBoth(at, reading, FILE, 5, 45, none);
});

test('Check and Save of a file of differences ask for the rounds of the settings\' plan revision, for the default and for another file; for a complete definition they do not', async () => {
  const revision = 'planning: {plan_revision: {enabled: true}}\n';
  const missing = 'Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
  const at = await site('wf-file-rounds', `${DEFAULT}${revision}`);
  await refusedBoth(at, CODE, 'workflows/app.yaml', 3, 12, missing);
  assert.equal((await check(at, LOOK)).valid, true);
  await writeFile(join(at.root, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\n${revision}`);
  await refusedBoth(at, CODE, 'workflows/app.yaml', 3, 12, missing);
  assert.equal((await check(at, LOOK)).valid, true);
  const { workspaces } = JSON.parse(await readFile(join(at.root, 'workspaces.json'), 'utf8')) as { workspaces: { app: { read_checkout: string } } };
  await saveRegistry({ workspaces: { app: { ...workspaces.app, plan_revision: { rounds: 2 } } } }, at.root);
  assert.deepEqual(await check(at, CODE), { valid: true, projection: (await save(at, CODE, null)).projection });
});

test('settings that do not load refuse a workflow that they do not extend, as they refuse every Task', async () => {
  const at = await site('wf-file-settings', 'schema_version: 1\nextends: nobody\n');
  await refusedBoth(at, LOOK, 'workflows/app.yaml', 2, 1, 'Unknown template.');
  await writeFile(join(at.root, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: base\n');
  await put(at);
  await writeFile(join(at.folder, 'base.yaml'), LOOK);
  await refusedBoth(at, LOOK, 'workflows/app/base.yaml', 2, 1, 'Set id to match the file name without .yaml.');
  // A fault without a place in the text has no coordinates.
  await rm(join(at.root, 'workflows', 'app.yaml'));
  await symlink(join(at.folder, 'base.yaml'), join(at.root, 'workflows', 'app.yaml'));
  await refusedBoth(at, LOOK, 'workflows/app.yaml', null, null, 'The workflow file is a symbolic link.');
});

test('Check ends while a save of the settings holds both locks, and writes nothing', async () => {
  const at = await site('wf-file-lockless', 'schema_version: 1\nextends: classic\n');
  const locks = ['_shared', 'app'].map((name) => join(at.root, 'workflows', `${name}.yaml.lock`));
  const held = await Promise.all(locks.map((path) => tryLock(path)));
  assert.equal((await check(at, LOOK)).valid, true);
  assert.deepEqual((await readdir(join(at.root, 'workflows'))).sort(), ['_shared.yaml.lock', 'app.yaml', 'app.yaml.lock']);
  for (const lock of held) {
    assert.ok('held' in lock);
    await lock.held.release();
  }
});

test('Save writes the exact bytes and answers their digest: comments, blank lines, a byte order mark, Unicode, CRLF and no final newline; 0600 in a folder of 0700, also over an open file and in an empty folder', async () => {
  const at = await site('wf-file-bytes');
  const text = `﻿# é ✓ 𝄞\r\n\r\n${LOOK.trimEnd().replaceAll('\n', '\r\n')}\r\n\r\n# the end`;
  const first = await save(at, text, null);
  const bytes = await readFile(at.file);
  assert.deepEqual(bytes, Buffer.from(text, 'utf8'));
  assert.equal(first.sha256, sha(bytes));
  const modes = async (): Promise<number[]> => Promise.all([at.file, at.folder, dirname(at.folder)].map(async (path) => (await stat(path)).mode & 0o777));
  assert.deepEqual(await modes(), [0o600, 0o700, 0o700]);
  await chmod(at.file, 0o644);
  assert.equal((await save(at, LOOK, first.sha256)).sha256, sha(LOOK));
  assert.deepEqual([await readFile(at.file, 'utf8'), await modes()], [LOOK, [0o600, 0o700, 0o700]]);
  // What a first save leaves that ended after it made the folder.
  await rm(at.file);
  await save(at, LOOK, null);
  assert.deepEqual([await readdir(at.folder), await readdir(dirname(at.folder))], [['look.yaml'], ['app']]);
});

test('Save refuses a file that is not the one that was read: changed, gone, or there for a new one; of two saves over one digest, or of two first ones, one wins', async () => {
  const at = await site('wf-file-conflicts');
  const conflict = refusal('workflow_file_conflict');
  await assert.rejects(save(at, LOOK, sha(LOOK)), conflict);
  const theirs = `${LOOK}# theirs\n`;
  await put(at, theirs);
  await assert.rejects(save(at, LOOK, sha(LOOK)), conflict);
  await assert.rejects(save(at, LOOK, null), conflict);
  assert.equal(await readFile(at.file, 'utf8'), theirs);
  await rm(at.file);
  await assert.rejects(save(at, LOOK, sha(theirs)), conflict);
  assert.deepEqual(await readdir(at.folder), []);

  for (const digest of [null, await put(at)]) {
    if (digest === null) {
      await rm(at.folder, { recursive: true });
    }
    const texts = [`${LOOK}# one\n`, `${LOOK}# two\n`];
    const saves = await Promise.allSettled(texts.map((text) => save(at, text, digest)));
    const won = saves.findIndex(({ status }) => status === 'fulfilled');
    const lost = saves[1 - won]!;
    assert.ok(lost.status === 'rejected' && conflict(lost.reason));
    assert.equal(await readFile(at.file, 'utf8'), texts[won]);
    assert.deepEqual([await readdir(at.folder), await readdir(dirname(at.folder))], [['look.yaml'], ['app']]);
    await put(at);
  }
});

test('Save finds at its last look what another writer did during the check: a file that came, changed, went, grew over the limit or became a link stays as that writer left it, and no temporary file is left', async () => {
  const theirs = `${LOOK}# theirs\n`;
  const large = 'x'.repeat(65_537);
  const cases: Array<[string, 'first' | 'replacement', (at: Site) => Promise<unknown>, string, string | null]> = [
    ['came', 'first', (at) => put(at, theirs), 'workflow_file_conflict', theirs],
    ['changed', 'replacement', (at) => put(at, theirs), 'workflow_file_conflict', theirs],
    ['went', 'replacement', (at) => rm(at.file), 'workflow_file_conflict', null],
    ['grew', 'replacement', (at) => put(at, large), 'workflow_file_conflict', large],
    ['link', 'replacement', async (at) => {
      await writeFile(join(at.root, 'elsewhere.yaml'), LOOK);
      await rm(at.file);
      await symlink(join(at.root, 'elsewhere.yaml'), at.file);
    }, 'workflow_file_unsafe', LOOK],
    ['hard link', 'replacement', (at) => link(at.file, join(at.root, 'twin.yaml')), 'workflow_file_unsafe', LOOK],
  ];
  for (const [name, kind, meanwhile, code, left] of cases) {
    const at = await site(`wf-file-look-${name.replace(' ', '-')}`);
    const digest = kind === 'first' ? null : await put(at);
    await assert.rejects(during(async () => void await meanwhile(at), () => save(at, `${LOOK}# mine\n`, digest)), refusal(code), name);
    assert.equal(await readFile(at.file, 'utf8').catch(() => null), left, name);
    assert.deepEqual([await readdir(at.folder), await readdir(dirname(at.folder))], [left === null ? [] : ['look.yaml'], ['app']], name);
  }
});

test('Save puts nothing into a folder that changed during the check: the workflows folder and the workspace\'s, each renamed and made anew, gone, and replaced by a link', async () => {
  for (const which of ['workflows', 'workspace'] as const) {
    for (const how of ['anew', 'gone', 'link'] as const) {
      const at = await site(`wf-file-folder-${which}-${how}`);
      const digest = await put(at);
      const folder = which === 'workspace' ? at.folder : dirname(at.folder);
      const aside = join(at.root, 'aside');
      const swap = async (): Promise<void> => {
        await rename(folder, aside);
        if (how === 'link') {
          await symlink(aside, folder);
        } else if (how === 'anew') {
          await put(at);
        }
      };
      await assert.rejects(during(swap, () => save(at, `${LOOK}# mine\n`, digest)), refusal(how === 'link' ? 'workflow_file_unsafe' : 'workflow_file_conflict'), `${which} ${how}`);
      const old = which === 'workspace' ? aside : join(aside, 'app');
      assert.deepEqual([await readdir(old), await readFile(join(old, 'look.yaml'), 'utf8')], [['look.yaml'], LOOK], `${which} ${how}`);
      if (how === 'anew') {
        assert.deepEqual([await readdir(at.folder), await readFile(at.file, 'utf8')], [['look.yaml'], LOOK], which);
      }
    }
  }
});

test('a folder that changed during the check is told before a fault of the settings read through it: before the first claim of a default and between its two, as a link and as another folder with bad settings', async () => {
  for (const [when, at] of [[UNCLAIMED, await site('wf-file-passes-first', DEFAULT)], [CLAIMED, await site('wf-file-passes-second', DEFAULT)]] as const) {
    const digest = await put(at);
    const folder = dirname(at.folder);
    const aside = join(at.root, 'aside');
    const back = async (): Promise<void> => {
      await rm(folder, { recursive: true });
      await rename(aside, folder);
    };
    const linked = async (): Promise<void> => {
      await rename(folder, aside);
      await symlink(aside, folder);
    };
    const anew = async (): Promise<void> => {
      await rename(folder, aside);
      await put(at);
      await writeFile(join(folder, 'app.yaml'), 'flow: [');
    };
    for (const [swap, code] of [[linked, 'workflow_file_unsafe'], [anew, 'workflow_file_conflict']] as const) {
      await assert.rejects(during(swap, () => save(at, `${LOOK}# mine\n`, digest), when), refusal(code), `${when[0]} ${code}`);
      for (const place of [aside, folder]) {
        assert.deepEqual([await readdir(join(place, 'app')), await readFile(join(place, 'app', 'look.yaml'), 'utf8')], [['look.yaml'], LOOK], `${when[0]} ${code}`);
      }
      await back();
    }
    // Check refuses an unsafe folder alike. It has no digest to hold on to, so it judges the settings
    // of another folder as they are.
    await assert.rejects(during(linked, () => check(at, LOOK), when), refusal('workflow_file_unsafe'));
    await back();
    assert.deepEqual(await during(anew, () => check(at, LOOK), when), invalid('workflows/app.yaml', 1, 8, 'Invalid YAML (BAD_INDENT).'));
  }
});

test('the workspace\'s folder that changed during the check is told before a fault of the settings\' own base in it, also where a first save found no folder', async () => {
  const BASED = 'schema_version: 1\nextends: base\n';
  for (const [how, code] of [['link', 'workflow_file_unsafe'], ['anew', 'workflow_file_conflict'], ['new link', 'workflow_file_unsafe']] as const) {
    const at = await site(`wf-file-base-${how.replace(' ', '-')}`, BASED);
    const aside = join(at.root, 'aside');
    const digest = how === 'new link' ? null : await put(at);
    await (how === 'new link' ? mkdir(aside) : writeFile(join(at.folder, 'base.yaml'), LOOK.replace('id: look', 'id: base')));
    const swap = async (): Promise<void> => {
      if (how !== 'new link') {
        await rename(at.folder, aside);
      }
      await (how === 'anew' ? mkdir(at.folder) : symlink(aside, at.folder));
    };
    await assert.rejects(during(swap, () => save(at, `${LOOK}# mine\n`, digest), UNCLAIMED), refusal(code), how);
    assert.deepEqual([(await readdir(aside)).sort(), await readdir(at.folder).then((names) => names.length)], how === 'anew' ? [['base.yaml', 'look.yaml'], 0] : how === 'link' ? [['base.yaml', 'look.yaml'], 2] : [[], 0], how);
  }
});

test('a first save makes no folder in a workflows folder that was deleted during the check: gone or made anew it is a conflict, a link in its place is unsafe', async () => {
  for (const [how, code] of [['gone', 'workflow_file_conflict'], ['anew', 'workflow_file_conflict'], ['link', 'workflow_file_unsafe']] as const) {
    const at = await site(`wf-file-deleted-${how}`);
    const folder = dirname(at.folder);
    const elsewhere = join(at.root, 'elsewhere');
    await mkdir(elsewhere);
    const swap = async (): Promise<void> => {
      await rm(folder, { recursive: true });
      await (how === 'anew' ? mkdir(folder) : how === 'link' ? symlink(elsewhere, folder) : undefined);
    };
    await assert.rejects(during(swap, () => save(at, LOOK, null)), refusal(code), how);
    assert.deepEqual([await readdir(elsewhere), await readdir(folder).catch(() => null)], [[], how === 'gone' ? null : []], how);
  }
});

test('Save waits for the locks of a settings save, the shared one first, and its check sees what was written meanwhile', async () => {
  for (const held of ['_shared', 'app']) {
    const at = await site(`wf-file-wait-${held.replace('_', '')}`, DEFAULT);
    const digest = await put(at);
    const folder = join(at.root, 'workflows');
    const lock = await tryLock(join(folder, `${held}.yaml.lock`));
    assert.ok('held' in lock);
    let ended = false;
    const outcome = assert.rejects(save(at, `${LOOK}# mine\n`, digest).finally(() => { ended = true; }), refusal('workflow_file_invalid', 'workflows/app.yaml:4:3: Unknown template step.'));
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    assert.deepEqual([ended, (await readdir(folder)).filter((name) => name.endsWith('.lock')).sort()], [false, held === 'app' ? ['_shared.yaml.lock', 'app.yaml.lock'] : ['_shared.yaml.lock']]);
    await writeFile(join(folder, 'app.yaml'), `${DEFAULT}steps:\n  third: {model: sonnet}\n`);
    await lock.held.release();
    await outcome;
    assert.equal(await readFile(at.file, 'utf8'), LOOK);
  }
  // Two saves at once that only together would break the workspace: one is refused.
  const at = await site('wf-file-both', DEFAULT);
  const digest = await put(at);
  const saves = await Promise.allSettled([
    save(at, LOOK.replace('id: second', 'id: third'), digest), saveWorkflowOverlay('app', `${DEFAULT}steps:\n  second: {model: sonnet}\n`, sha(DEFAULT), at.service),
  ]);
  assert.deepEqual(saves.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await taskView(at)).state, 'ok');
});

test('a publication that fails before its rename keeps the saved bytes, leaves no temporary file and frees the locks; the failure is thrown as it is', async () => {
  const at = await site('wf-file-failed');
  const digest = await put(at);
  const { rename: move } = fs.promises;
  fs.promises.rename = async () => {
    throw Object.assign(new Error('rename refused'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(save(at, `${LOOK}# mine\n`, digest), { code: 'EIO' });
  } finally {
    fs.promises.rename = move;
    syncBuiltinESMExports();
  }
  assert.deepEqual([await readFile(at.file, 'utf8'), await readdir(at.folder), await readdir(dirname(at.folder))], [LOOK, ['look.yaml'], ['app']]);
  assert.equal((await save(at, `${LOOK}# mine\n`, digest)).sha256, sha(`${LOOK}# mine\n`));
});

test('Check and Save refuse what is not the workspace\'s own plain file: either folder as a link or a file; the file as a link, a dangling one, a second hard link, a folder, a pipe or a socket', async () => {
  const unsafe = refusal('workflow_file_unsafe');
  const at = await site('wf-file-unsafe');
  const elsewhere = join(at.root, 'elsewhere');
  await mkdir(join(elsewhere, 'app'), { recursive: true });
  await writeFile(join(elsewhere, 'app', 'look.yaml'), LOOK);
  const refused = async (layout: string): Promise<void> => {
    await assert.rejects(check(at, LOOK), unsafe, layout);
    for (const digest of [null, sha(LOOK)]) {
      await assert.rejects(save(at, `${LOOK}# mine\n`, digest), unsafe, layout);
    }
    assert.deepEqual([await readdir(elsewhere), await readdir(join(elsewhere, 'app')), await readFile(join(elsewhere, 'app', 'look.yaml'), 'utf8')], [['app'], ['look.yaml'], LOOK], layout);
  };
  for (const [path, target] of [[dirname(at.folder), elsewhere], [at.folder, join(elsewhere, 'app')]] as const) {
    for (const [layout, make] of [['link', () => symlink(target, path)], ['dangling link', () => symlink(join(at.root, 'nowhere'), path)], ['file', () => writeFile(path, 'a file')]] as const) {
      await make();
      await refused(`${layout} at ${path}`);
      await rm(path);
    }
    await mkdir(path);
  }
  const socket = (): void => void execFileSync(process.execPath, ['-e', 'const s = require("node:net").createServer().listen("look.yaml", () => process.kill(process.pid, "SIGKILL"));'], { cwd: at.folder, stdio: 'ignore' });
  for (const [layout, make] of [
    ['link', () => symlink(join(elsewhere, 'app', 'look.yaml'), at.file)], ['dangling link', () => symlink(join(at.root, 'nowhere.yaml'), at.file)], ['hard link', () => link(join(elsewhere, 'app', 'look.yaml'), at.file)],
    ['folder', () => mkdir(at.file)], ['pipe', async () => void execFileSync('mkfifo', [at.file])],
    ['socket', async () => {
      assert.throws(socket);
      assert.equal((await stat(at.file)).isSocket(), true);
    }],
  ] as const) {
    await make();
    await refused(layout);
    await rm(at.file, { recursive: true });
  }
});

// Run work, which opens the workspace's folder and never the saved file.
async function unopened(work: () => Promise<unknown>): Promise<void> {
  const { open } = fs.promises;
  const opened: string[] = [];
  fs.promises.open = (async (...args: Parameters<typeof open>) => {
    opened.push(basename(String(args[0])));
    return open(...args);
  }) as typeof open;
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    fs.promises.open = open;
    syncBuiltinESMExports();
  }
  assert.deepEqual([opened.includes('app'), opened.includes('look.yaml')], [true, false]);
}

test('Check never opens the saved file: one that nobody may read does not matter to it', async () => {
  const at = await site('wf-file-unread');
  await put(at);
  await chmod(at.file, 0o000);
  await unopened(async () => assert.equal((await check(at, LOOK)).valid, true));
});

test('Save tells without opening a saved file that nobody may read what its entry shows: a second hard link is unsafe, over the limit it is too large, for a new file the name is occupied; at the last look one that became unreadable is a conflict or unsafe', async () => {
  const mine = `${LOOK}# mine\n`;
  const large = 'x'.repeat(65_537);
  const [unsafe, conflict] = [refusal('workflow_file_unsafe'), refusal('workflow_file_conflict')];
  const at = await site('wf-file-unread-save');
  const twin = join(at.root, 'twin.yaml');
  const locked = async (bytes: string): Promise<void> => {
    await put(at, bytes);
    await chmod(at.file, 0o000);
  };
  // The file is as locked put it. It can be read and written again after this.
  const unlockLeft = async (bytes: string): Promise<void> => {
    assert.equal((await stat(at.file)).mode & 0o777, 0);
    await chmod(at.file, 0o600);
    assert.deepEqual([await readFile(at.file, 'utf8'), await readdir(at.folder)], [bytes, ['look.yaml']]);
  };

  const digest = sha(LOOK);
  await locked(LOOK);
  await unopened(() => assert.rejects(save(at, mine, null), conflict));
  await link(at.file, twin);
  for (const given of [null, digest]) {
    await unopened(() => assert.rejects(save(at, mine, given), unsafe));
  }
  await rm(twin);
  await unlockLeft(LOOK);
  await locked(large);
  await unopened(() => assert.rejects(save(at, mine, sha(large)), refusal('workflow_file_too_large')));
  await unlockLeft(large);

  // What another writer puts there during the check.
  await rm(at.file);
  await unopened(() => assert.rejects(during(() => locked(LOOK), () => save(at, mine, null)), conflict));
  await unlockLeft(LOOK);
  for (const theirs of [large, `${LOOK}# theirs\n`]) {
    await put(at);
    await assert.rejects(during(() => locked(theirs), () => save(at, mine, digest)), conflict);
    await unlockLeft(theirs);
  }
  await put(at);
  await assert.rejects(during(async () => {
    await locked(LOOK);
    await link(at.file, twin);
  }, () => save(at, mine, digest)), unsafe);
  await unlockLeft(LOOK);
});

test('the size: 65,536 bytes are checked and saved and one more is refused; a saved file over the limit does not matter to a check, is a conflict for a new one and too large to replace', async () => {
  const at = await site('wf-file-size');
  const filled = (bytes: number): string => `${LOOK}# ${'é'.repeat(Math.floor((bytes - LOOK.length - 2) / 2))}${(bytes - LOOK.length) % 2 === 1 ? 'x' : ''}`;
  const [largest, over] = [filled(65_536), filled(65_537)];
  assert.deepEqual([Buffer.byteLength(largest), Buffer.byteLength(over)], [65_536, 65_537]);
  assert.equal((await check(at, largest)).valid, true);
  assert.equal((await save(at, largest, null)).sha256, sha(largest));
  const tooLarge = refusal('workflow_file_too_large');
  await assert.rejects(check(at, over), tooLarge);
  await assert.rejects(save(at, over, sha(largest)), tooLarge);
  await put(at, over);
  assert.equal((await check(at, LOOK)).valid, true);
  await assert.rejects(save(at, LOOK, null), refusal('workflow_file_conflict'));
  await assert.rejects(save(at, LOOK, sha(over)), tooLarge);
  assert.equal(await readFile(at.file, 'utf8'), over);
});

// ---------- Delete and Undo ----------

const remove = (at: Site, id = 'look') => deleteWorkflowFile('app', id, at.service);
const restore = (at: Site, sha256: string, id = 'look') => restoreWorkflowFile('app', { id, sha256 }, at.service);
const copyOf = (at: Site): string => `${at.file}.deleted`;
// What each name in the workspace's folder leads to: the target of a link, the bytes of a file.
async function entriesOf(at: Site): Promise<Record<string, string>> {
  const names = (await readdir(at.folder)).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => {
    const path = join(at.folder, name);
    const stats = await lstat(path);
    return [name, stats.isSymbolicLink() ? `-> ${await readlink(path)}` : stats.isFile() ? await readFile(path, 'latin1') : 'no file'] as const;
  })));
}
// Refused, with every name of the folder as it was.
async function keeps(at: Site, work: () => Promise<unknown>, code: string, label = code): Promise<void> {
  const before = await entriesOf(at);
  await assert.rejects(work(), refusal(code), label);
  assert.deepEqual(await entriesOf(at), before, label);
  assert.deepEqual((await readdir(dirname(at.folder))).filter((name) => name.endsWith('.lock')), [], label);
}
// Run work, and once meanwhile, right after it opened the entry of this name or found none. The
// settings are read between the two looks at the file.
async function afterOpen<T>(name: string, meanwhile: () => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  const { open } = fs.promises;
  let done = false;
  fs.promises.open = (async (...args: Parameters<typeof open>) => {
    const opened = await open(...args);
    if (basename(String(args[0])) === name && !done) {
      done = true;
      await meanwhile();
    }
    return opened;
  }) as typeof open;
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    fs.promises.open = open;
    syncBuiltinESMExports();
    assert.ok(done, `${name} was opened`);
  }
}

test('Delete and Undo move a usable file, a faulty one and one that is no UTF-8, each byte for byte; other files stay and no list of workflows has the copy', async () => {
  const at = await site('wf-file-delete', 'schema_version: 1\nextends: classic\n');
  for (const bytes of [Buffer.from(LOOK), Buffer.from('flow: [\r\n'), Buffer.from([0xc3, 0x28, 0x00, 0xff, 0x0a]), Buffer.alloc(0)]) {
    await put(at, bytes);
    await chmod(at.file, 0o640);
    await writeFile(join(at.folder, 'other.yaml'), LOOK.replace('id: look', 'id: other'));
    const others = { 'other.yaml': LOOK.replace('id: look', 'id: other') };
    const ids = async (): Promise<string[]> => (await workflowList(at.root)).workspaces.find(({ workspace }) => workspace === 'app')!.rows!.map(({ id }) => id);
    assert.deepEqual(await ids(), ['classic', 'look', 'other']);
    const moved = { id: 'look', sha256: sha(bytes) };
    assert.deepEqual(await remove(at), moved);
    assert.deepEqual(await entriesOf(at), { 'look.yaml.deleted': bytes.toString('latin1'), ...others });
    assert.deepEqual(await ids(), ['classic', 'other']);
    assert.deepEqual(await restore(at, moved.sha256), moved);
    assert.deepEqual(await entriesOf(at), { 'look.yaml': bytes.toString('latin1'), ...others });
    assert.equal((await stat(at.file)).mode & 0o777, 0o640);
    assert.deepEqual((await readdir(dirname(at.folder))).sort(), ['app', 'app.yaml']);
    // The Undo is used up, and the name is taken.
    await keeps(at, () => restore(at, moved.sha256), 'workflow_file_conflict');
  }
  // A new workflow of the name leaves the copy, which then has no way back until the name is free.
  await remove(at);
  await put(at);
  await keeps(at, () => restore(at, sha('')), 'workflow_file_conflict');
  assert.equal((await stat(copyOf(at))).size, 0);
});

test('a second deletion under the same name takes the place of the first copy, and only its digest restores; so does one over a copy of more than the limit or with a second hard link', async () => {
  const at = await site('wf-file-delete-twice');
  const first = await put(at);
  await remove(at);
  const second = await put(at, `${LOOK}# second\n`);
  assert.equal((await remove(at)).sha256, second);
  assert.deepEqual(await entriesOf(at), { 'look.yaml.deleted': `${LOOK}# second\n` });
  await keeps(at, () => restore(at, first), 'workflow_file_conflict');
  await restore(at, second);
  assert.deepEqual(await entriesOf(at), { 'look.yaml': `${LOOK}# second\n` });

  await writeFile(copyOf(at), 'x'.repeat(65_537));
  await remove(at);
  assert.deepEqual(await entriesOf(at), { 'look.yaml.deleted': `${LOOK}# second\n` });
  await put(at);
  const twin = join(at.root, 'twin.yaml');
  await link(copyOf(at), twin);
  await remove(at);
  assert.deepEqual([await entriesOf(at), await readFile(twin, 'utf8')], [{ 'look.yaml.deleted': LOOK }, `${LOOK}# second\n`]);
});

test('Delete refuses an absent file, a link, a second hard link and another kind of entry at the file\'s name, a link and another kind at the copy\'s, and a file over the limit; both names and the target of a link stay', async () => {
  const bare = await site('wf-file-delete-bare');
  await assert.rejects(remove(bare), refusal('workflow_file_conflict'));
  await assert.rejects(restore(bare, sha(LOOK)), refusal('workflow_file_conflict'));
  assert.equal(await exists(join(bare.root, 'workflows')), false);
  await mkdir(join(bare.root, 'workflows'));
  await assert.rejects(remove(bare), refusal('workflow_file_conflict'));
  await assert.rejects(restore(bare, sha(LOOK)), refusal('workflow_file_conflict'));
  assert.deepEqual(await readdir(join(bare.root, 'workflows')), []);

  const at = await site('wf-file-delete-unsafe');
  await mkdir(at.folder, { recursive: true });
  await keeps(at, () => remove(at), 'workflow_file_conflict');
  const target = join(at.root, 'target.yaml');
  await writeFile(target, LOOK);
  const entries = (path: string) => [
    ['a link', () => symlink(target, path)], ['a dangling link', () => symlink(join(at.root, 'nowhere.yaml'), path)], ['a folder', () => mkdir(path)], ['a pipe', async () => void execFileSync('mkfifo', [path])],
  ] as const;
  for (const [name, make] of [...entries(at.file), ['a hard link', () => link(target, at.file)] as const]) {
    await make();
    await keeps(at, () => remove(at), 'workflow_file_unsafe', name);
    await rm(at.file, { recursive: true });
  }
  await put(at);
  for (const [name, make] of entries(copyOf(at))) {
    await make();
    await keeps(at, () => remove(at), 'workflow_file_unsafe', `${name} at the copy`);
    await rm(copyOf(at), { recursive: true });
  }
  assert.equal(await readFile(target, 'utf8'), LOOK);
  await put(at, 'x'.repeat(65_537));
  await keeps(at, () => remove(at), 'workflow_file_too_large');
  await put(at, 'x'.repeat(65_536));
  assert.equal((await remove(at)).sha256, sha('x'.repeat(65_536)));
});

test('Undo refuses a missing copy, one over the limit, one of another digest and a taken name as a conflict, a dangling link too, and a copy that is a link, has a second hard link or is no file as unsafe', async () => {
  const at = await site('wf-file-restore');
  await mkdir(at.folder, { recursive: true });
  const digest = sha(LOOK);
  await keeps(at, () => restore(at, digest), 'workflow_file_conflict', 'no copy');
  const large = 'x'.repeat(65_537);
  await writeFile(copyOf(at), large);
  await keeps(at, () => restore(at, sha(large)), 'workflow_file_conflict', 'too large');
  await writeFile(copyOf(at), `${LOOK}# theirs\n`);
  await keeps(at, () => restore(at, digest), 'workflow_file_conflict', 'another digest');
  await writeFile(copyOf(at), LOOK);
  for (const [name, make] of [
    ['a file', () => writeFile(at.file, LOOK)], ['a dangling link', () => symlink(join(at.root, 'nowhere.yaml'), at.file)], ['a folder', () => mkdir(at.file)],
  ] as const) {
    await make();
    await keeps(at, () => restore(at, digest), 'workflow_file_conflict', name);
    await rm(at.file, { recursive: true });
  }
  const twin = join(at.root, 'twin.yaml');
  await link(copyOf(at), twin);
  await keeps(at, () => restore(at, digest), 'workflow_file_unsafe', 'a second hard link');
  for (const [name, make] of [['a link', () => symlink(twin, copyOf(at))], ['a dangling link', () => symlink(join(at.root, 'nowhere.yaml'), copyOf(at))], ['a folder', () => mkdir(copyOf(at))]] as const) {
    await rm(copyOf(at), { recursive: true });
    await make();
    await keeps(at, () => restore(at, digest), 'workflow_file_unsafe', name);
  }
  assert.equal(await readFile(twin, 'utf8'), LOOK);
  await rm(copyOf(at), { recursive: true });
  await writeFile(copyOf(at), LOOK);
  assert.deepEqual([await restore(at, digest), await entriesOf(at)], [{ id: 'look', sha256: digest }, { 'look.yaml': LOOK }]);
});

test('Delete keeps the default that the settings name, also a faulty one that no row marks; settings that cannot tell it refuse every deletion, a fault elsewhere in them and no settings file do not', async () => {
  const at = await site('wf-file-delete-default', DEFAULT);
  const settings = join(at.root, 'workflows', 'app.yaml');
  await put(at);
  await keeps(at, () => remove(at), 'workflow_is_default');
  await put(at, 'flow: [');
  assert.deepEqual((await workflowList(at.root)).workspaces[0]!.rows!.filter((row) => row.default), []);
  await keeps(at, () => remove(at), 'workflow_is_default');
  await writeFile(settings, `﻿# é\n${DEFAULT}steps: 7\n`);
  await keeps(at, () => remove(at), 'workflow_is_default', 'a fault elsewhere');

  const unknown = async (name: string): Promise<void> => keeps(at, () => remove(at), 'workflow_default_unknown', name);
  for (const text of ['extends: [\n', 'extends: other\nextends: other\n', 'schema_version: 1\n', 'extends:\n', 'extends: 7\n', 'extends: [other]\n', 'extends: ""\n', 'extends: Other\n', 'extends: other.yaml\n', '- extends: other\n', 'other\n', '', 'steps: {extends: other}\n', 'x'.repeat(65_537)]) {
    await writeFile(settings, text);
    await unknown(text.slice(0, 40));
  }
  await writeFile(settings, Buffer.concat([Buffer.from('extends: other # '), Buffer.from([0xc3, 0x28, 0x0a])]));
  await unknown('no UTF-8');
  await writeFile(settings, 'extends: other\n');
  await chmod(settings, 0o000);
  await unknown('not readable');
  await chmod(settings, 0o600);
  await link(settings, join(at.root, 'twin.yaml'));
  await unknown('a second hard link');
  for (const [name, make] of [['a link', () => symlink(join(at.root, 'twin.yaml'), settings)], ['a dangling link', () => symlink(join(at.root, 'nowhere.yaml'), settings)], ['a folder', () => mkdir(settings)]] as const) {
    await rm(settings, { recursive: true });
    await make();
    await unknown(name);
  }
  await rm(settings, { recursive: true });

  // nobody and shared are named and load nothing here.
  for (const text of ['extends: classic\n', 'extends: shared\nsteps: 7\n', 'extends: nobody\nunknown: true\n', null]) {
    await (text === null ? rm(settings) : writeFile(settings, text));
    const { sha256 } = await remove(at);
    assert.deepEqual(await entriesOf(at), { 'look.yaml.deleted': 'flow: [' }, String(text));
    await restore(at, sha256);
  }
});

test('Delete finds at its last look what another writer did after the first: a file that changed, went, grew, became a link or unreadable, a link at the copy\'s name, and folders that were renamed, made anew or became links; nothing is moved', async () => {
  const theirs = `${LOOK}# theirs\n`;
  for (const [name, meanwhile, code] of [
    ['changed', (at: Site) => put(at, theirs), 'workflow_file_conflict'], ['went', (at: Site) => rm(at.file), 'workflow_file_conflict'], ['grew', (at: Site) => put(at, 'x'.repeat(65_537)), 'workflow_file_conflict'],
    ['unreadable', (at: Site) => chmod(at.file, 0o000), 'workflow_file_conflict'],
    ['link', async (at: Site) => {
      await rename(at.file, join(at.root, 'elsewhere.yaml'));
      await symlink(join(at.root, 'elsewhere.yaml'), at.file);
    }, 'workflow_file_unsafe'],
    ['copy', (at: Site) => symlink(join(at.root, 'elsewhere.yaml'), copyOf(at)), 'workflow_file_unsafe'],
  ] as const) {
    const at = await site(`wf-file-delete-look-${name}`, 'extends: classic\n');
    await put(at);
    let after: Array<[string, string]> = [];
    const names = async (): Promise<Array<[string, string]>> => Promise.all((await readdir(at.folder)).sort().map(async (each) => {
      const stats = await lstat(join(at.folder, each));
      return [each, `${stats.ino} ${stats.size}`];
    }));
    await assert.rejects(afterOpen('app.yaml', async () => {
      await meanwhile(at);
      after = await names();
    }, () => remove(at)), refusal(code), name);
    assert.deepEqual(await names(), after, name);
  }
  for (const which of ['workflows', 'app'] as const) {
    for (const how of ['anew', 'gone', 'link'] as const) {
      const at = await site(`wf-file-delete-folder-${which}-${how}`, 'extends: classic\n');
      const digest = await put(at);
      const folder = which === 'app' ? at.folder : dirname(at.folder);
      const aside = join(at.root, 'aside');
      const swap = async (): Promise<void> => {
        await rename(folder, aside);
        await (how === 'link' ? symlink(aside, folder) : how === 'anew' ? put(at) : undefined);
      };
      const old = which === 'app' ? aside : join(aside, 'app');
      const code = how === 'link' ? 'workflow_file_unsafe' : 'workflow_file_conflict';
      await assert.rejects(afterOpen('app.yaml', swap, () => remove(at)), refusal(code), `${which} ${how}`);
      assert.deepEqual([await readdir(old), await readFile(join(old, 'look.yaml'), 'utf8')], [['look.yaml'], LOOK], `${which} ${how}`);
      if (how === 'anew') {
        assert.deepEqual(await entriesOf(at), { 'look.yaml': LOOK });
      }
      // The same change right after Undo opened the workspace's folder.
      await rm(folder, { recursive: true, force: true });
      await rename(aside, folder);
      await remove(at);
      await assert.rejects(afterOpen('app', swap, () => restore(at, digest)), refusal(code), `Undo ${which} ${how}`);
      assert.deepEqual([await readdir(old), await readFile(join(old, 'look.yaml.deleted'), 'utf8')], [['look.yaml.deleted'], LOOK], `Undo ${which} ${how}`);
    }
  }
});

test('Delete waits for the locks of a settings save and then sees the default that it wrote; of two deletions one is a conflict; a rename that fails keeps both names, frees the locks and is thrown as it is', async () => {
  const at = await site('wf-file-delete-wait', 'extends: classic\n');
  const folder = join(at.root, 'workflows');
  const digest = await put(at);
  for (const held of ['_shared', 'app']) {
    await writeFile(join(folder, 'app.yaml'), 'extends: classic\n');
    const lock = await tryLock(join(folder, `${held}.yaml.lock`));
    assert.ok('held' in lock);
    let ended = false;
    const outcome = assert.rejects(remove(at).finally(() => { ended = true; }), refusal('workflow_is_default'));
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    assert.equal(ended, false, held);
    await writeFile(join(folder, 'app.yaml'), DEFAULT);
    await lock.held.release();
    await outcome;
  }
  await writeFile(join(folder, 'app.yaml'), 'extends: classic\n');

  const { rename: moved } = fs.promises;
  for (const [work, name] of [[() => remove(at), 'look.yaml'], [() => restore(at, digest), 'look.yaml.deleted']] as const) {
    fs.promises.rename = async (from, to) => {
      if (String(to).includes('look.yaml')) {
        throw Object.assign(new Error('rename refused'), { code: 'EIO' });
      }
      return moved(from, to);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(work(), { code: 'EIO' });
    } finally {
      fs.promises.rename = moved;
      syncBuiltinESMExports();
    }
    assert.deepEqual([await entriesOf(at), (await readdir(folder)).sort()], [{ [name]: LOOK }, ['app', 'app.yaml']]);
    if (name === 'look.yaml') {
      const both = await Promise.allSettled([remove(at), remove(at)]);
      assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
      const lost = both.find((each) => each.status === 'rejected')!;
      assert.ok(refusal('workflow_file_conflict')(lost.reason));
      assert.deepEqual(await entriesOf(at), { 'look.yaml.deleted': LOOK });
    }
  }
});

test('the ID of an installed template is refused as the reserved ones are, by its file name alone; a workspace that is not registered under its own key is refused, the shared settings too', async () => {
  const at = await site('wf-file-names');
  const templates = await mkdtemp(join(temp, 'wf-file-templates-'));
  await writeFile(join(templates, 'look.yaml'), 'flow: [');
  const taken = refusal('workflow_id_unavailable');
  await assert.rejects(checkWorkflowFile('app', { id: 'look', content: LOOK }, at.service, templates), taken);
  await assert.rejects(saveWorkflowFile('app', { id: 'look', content: LOOK }, null, at.service, templates), taken);
  await assert.rejects(deleteWorkflowFile('app', 'look', at.service, templates), taken);
  await assert.rejects(restoreWorkflowFile('app', { id: 'look', sha256: sha(LOOK) }, at.service, templates), taken);
  for (const id of ['classic', 'shared', 'default', '../look', '']) {
    await assert.rejects(check(at, LOOK, id), taken, id);
    await assert.rejects(save(at, LOOK, null, id), taken, id);
    await assert.rejects(remove(at, id), taken, id);
    await assert.rejects(restore(at, sha(LOOK), id), taken, id);
  }
  const unknown = refusal('workspace_invalid');
  for (const workspace of ['_shared', 'ghost', 'constructor', '__proto__', '../app', 'App', '']) {
    await assert.rejects(checkWorkflowFile(workspace, { id: 'look', content: LOOK }, at.service), unknown, workspace);
    await assert.rejects(saveWorkflowFile(workspace, { id: 'look', content: LOOK }, null, at.service), unknown, workspace);
    await assert.rejects(deleteWorkflowFile(workspace, 'look', at.service), unknown, workspace);
    await assert.rejects(restoreWorkflowFile(workspace, { id: 'look', sha256: sha(LOOK) }, at.service), unknown, workspace);
  }
  assert.equal(await exists(join(at.root, 'workflows')), false);
  // With a folder that has no such template the same name is free.
  await rm(join(templates, 'look.yaml'));
  assert.equal((await saveWorkflowFile('app', { id: 'look', content: LOOK }, null, at.service, templates)).sha256, sha(LOOK));
});
