// The workflow editor's storage (src/workflow-overlay.ts): the overlay read as its exact UTF-8 text
// with the digest of its bytes (none without a file, a byte order mark kept, bytes that are not
// UTF-8 refused), a draft checked alone (the schema, the graph and the quality floor, the first
// problem's message with its coordinates only inside the draft), and Save under the folder's lock
// over the digest read (a file created, changed or removed since refused; two first or two
// replacement saves at once: one wins), writing the exact bytes at 0600 in a folder made at 0700.
// A link at the folder or the file, a file that is not regular or has two links, and a source over
// 65,536 bytes are refused; a name that is malformed or not the registry's own is workspace_invalid;
// a failed replacement keeps the previous file; the repository's templates never change. The
// claim's own read keeps taking a hard-linked overlay, and loadWorkflow's supplied text replaces the
// file's whatever is at its path. Last, the settings all workspaces share by the name _shared: read,
// checked and saved as a workspace's, checked alone and then under each workspace that reads them, a
// refusal by the workspace's name, what does not hold a Save back, and two Saves that only together
// would break a workspace; who reviews the next job and how closely, with who set it; and that the
// check ignores saved workspace routing. Among them a draft checked with a
// step to add or to remove.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chmod, link, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { type Config, settingSources } from '../src/config.js';
import { NOT_SHOWN, readWorkflowView, type WorkflowViewStep } from '../src/dashboard-workflow.js';
import { FactoryError } from '../src/errors.js';
import { tryLock } from '../src/pid-lock.js';
import { saveRegistry, type WorkspaceEntry } from '../src/registry.js';
import { loadWorkflow, workflowOverlayPath } from '../src/workflow.js';
import { MAX_OVERLAY_BYTES, OVERLAY_ERRORS, OVERLAY_UNDECODABLE, openWorkflowOverlay, type OverlayPreview, type OverlayService, previewWorkflowOverlay, readWorkflowOverlay, saveWorkflowOverlay } from '../src/workflow-overlay.js';
import { newEnv, newRepo } from './support/harness.js';

const CONFIG: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: true, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};

const STARTER = 'schema_version: 1\nextends: classic\n';
// The quality floor's refusal of a file that puts a command of its own in the place of the workspace's check.
const NO_CHECK = 'Every route to a delivery step must run the workspace\'s check, and one does not: the step tests must run test_command of workspaces.json, not a command of a workflow file, and no condition may skip it.';
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const TEMPLATES = new URL('../../workflows/', import.meta.url);

// A settings folder with app and web registered (each a Git checkout), and the service.
async function settings(name: string): Promise<{ root: string; service: OverlayService; repo: string }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: repo } } }, env.config);
  return { root: env.config, service: { config: CONFIG, configRoot: env.config }, repo };
}

const refusal = (code: string, message?: string) => (error: unknown): boolean => {
  assert.ok(error instanceof FactoryError, String(error));
  assert.equal(error.code, code);
  if (message !== undefined) {
    assert.equal(error.message, message);
  }
  return true;
};

const overlay = (root: string, workspace = 'app'): string => workflowOverlayPath(root, workspace);

test('workflowOverlayPath names workflows/<ws>.yaml in the settings folder; loadWorkflow\'s supplied text replaces the file\'s, even where the path is absent or a link', async () => {
  const { root } = await settings('ov-path');
  assert.equal(overlay(root), join(root, 'workflows', 'app.yaml'));
  const supplied = { text: `${STARTER}steps:\n  simplify: {enabled: false}\n` };
  const absent = await loadWorkflow('app', root, undefined, supplied);
  assert.equal(absent.overlay, 'workflows/app.yaml');
  await mkdir(join(root, 'elsewhere'));
  await writeFile(join(root, 'elsewhere', 'app.yaml'), 'not: [valid');
  await symlink(join(root, 'elsewhere'), join(root, 'workflows'));
  await assert.rejects(loadWorkflow('app', root), { name: 'WorkflowError' });
  const linked = await loadWorkflow('app', root, undefined, supplied);
  assert.deepEqual(linked.workflow, absent.workflow);
});

test('the read: no file is {content: null, sha256: null}; the exact UTF-8 text and the digest of its bytes, a byte order mark, CRLF and no final newline kept; bytes that are not UTF-8 are overlay_invalid', async () => {
  const { root } = await settings('ov-read');
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: null, sha256: null });
  await mkdir(join(root, 'workflows'));
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: null, sha256: null });
  const text = '﻿schema_version: 1\r\nextends: classic\r\n# é ✓ 𝄞';
  const bytes = Buffer.from(text, 'utf8');
  await writeFile(overlay(root), bytes);
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: text, sha256: sha(bytes) });
  assert.match(sha(bytes), /^[0-9a-f]{64}$/);
  await writeFile(overlay(root), Buffer.from([0x65, 0x78, 0xff, 0x0a]));
  await assert.rejects(readWorkflowOverlay('app', root), refusal('overlay_invalid', OVERLAY_UNDECODABLE));
  // An empty file is a file: its text and digest.
  await writeFile(overlay(root), '');
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: '', sha256: sha('') });
});

test('Preview: a valid draft\'s projection is the one the Workflow page reads once it is saved; schema, graph and floor refusals give the first problem\'s message, with coordinates only inside the draft; nothing is read or written', async () => {
  const { root, service } = await settings('ov-preview');
  const draft = `${STARTER}steps:\n  simplify: {enabled: false}\n`;
  const preview = await previewWorkflowOverlay('app', draft, service);
  assert.equal(preview.valid, true);
  assert.equal(await stat(join(root, 'workflows')).then(() => true, () => false), false, 'Preview writes nothing');
  const saved = await saveWorkflowOverlay('app', draft, null, service);
  // The page's read with sf serve's Config, as Preview and Save have it (the plan check's inherited values).
  const view = await readWorkflowView('app', root, false, CONFIG);
  assert.deepEqual(preview.valid && preview.projection, view?.selection);
  assert.deepEqual(saved.projection, view?.selection);

  // The schema: two problems, the first one's message and place in the draft.
  const schema = await previewWorkflowOverlay('app', `${STARTER}steps:\n  implement:\n    escalate: SENTINEL_VALUE\n    sentinel_key: 1\n`, service);
  assert.deepEqual(schema, { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Expected boolean.', line: 5, column: 5 } });
  // The graph: a condition naming no node.
  const graph = await previewWorkflowOverlay('app', `${STARTER}insert_after:\n  - {after: clean, step: {id: x, executor: builtin, action: clean, when: {result: nope, status: pass}}}\n`, service);
  assert.equal(graph.valid, false);
  assert.deepEqual(!graph.valid && [graph.diagnostic.message, graph.diagnostic.line], ['Unknown node.', 4]);
  // A YAML error: the parser's code and its place in the draft.
  assert.deepEqual(await previewWorkflowOverlay('app', 'a: [1\n', service), { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Invalid YAML (BAD_INDENT).', line: 2, column: 1 } });
  // The floor: no coordinates.
  const floor = await previewWorkflowOverlay('app', `${STARTER}bindings:\n  commands:\n    own: {shell: make check}\nsteps:\n  tests: {command: own}\n`, service);
  assert.deepEqual(floor, { valid: false, diagnostic: { code: 'overlay_invalid', message: NO_CHECK } });
  // A problem cited in the template has no coordinates either.
  const unknownTemplate = await previewWorkflowOverlay('app', 'schema_version: 1\nextends: nope\n', service);
  assert.deepEqual(!unknownTemplate.valid && unknownTemplate.diagnostic.message, 'Unknown template.');
  // Preview checks the draft alone: a linked overlay is not read.
  await rm(overlay(root));
  await symlink('/etc/passwd', overlay(root));
  assert.equal((await previewWorkflowOverlay('app', STARTER, service)).valid, true);
  for (const reply of [schema, graph, floor]) {
    assert.ok(!JSON.stringify(reply).includes('SENTINEL') && !JSON.stringify(reply).includes(root));
  }
});

test('the page opens the file with its check: the text or, without a file, the text to start from beside a shared file and without one, each with the check Preview answers; an error with its line; a checkout that is gone gives the text without a check', async () => {
  const { root, service, repo } = await settings('ov-open');
  const alone = await openWorkflowOverlay('app', service);
  assert.deepEqual(alone, { content: null, sha256: null, starter: STARTER, check: await previewWorkflowOverlay('app', STARTER, service) });
  assert.equal(alone.check?.valid, true);
  assert.equal(await stat(join(root, 'workflows')).then(() => true, () => false), false, 'opening writes nothing');

  await mkdir(join(root, 'workflows'));
  await writeFile(overlay(root, '_shared'), `${STARTER}steps:\n  implement: {effort: low}\n`);
  const beside = await openWorkflowOverlay('app', service);
  assert.deepEqual(beside, { content: null, sha256: null, starter: EXTENDS_SHARED, check: await previewWorkflowOverlay('app', EXTENDS_SHARED, service) });
  assert.equal(beside.check?.valid, true);

  const text = `${STARTER}steps:\n  implement:\n    effort: medium\n`;
  await writeFile(overlay(root), text);
  const found = await openWorkflowOverlay('app', service);
  assert.deepEqual(found, { content: text, sha256: sha(text), check: await previewWorkflowOverlay('app', text, service) });
  assert.deepEqual(found.check?.valid && [found.check.places, found.check.content], [['schema_version', 'extends', 'steps', 'steps.implement', 'steps.implement.effort', 'steps.implement.effort'], undefined]);
  // Sent with a change, the places are those of the changed text.
  const changed = await previewWorkflowOverlay('app', text, service, { change: { at: 'steps.implement.model', value: 'opus' } });
  assert.deepEqual(changed.valid && [changed.content, changed.places], [`${text}    model: opus\n`, [...found.check!.valid ? found.check!.places.slice(0, 5) : [], 'steps.implement.model', 'steps.implement.model']]);

  const broken = `${STARTER}steps:\n  implement:\n    escalate: 1\n`;
  await writeFile(overlay(root), broken);
  assert.deepEqual(await openWorkflowOverlay('app', service), { content: broken, sha256: sha(broken), check: { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Expected boolean.', line: 5, column: 5 } } });
  // A refusal of the file is the read's own.
  await writeFile(overlay(root), Buffer.from([0xff]));
  await assert.rejects(openWorkflowOverlay('app', service), refusal('overlay_invalid', OVERLAY_UNDECODABLE));

  await writeFile(overlay(root), text);
  await saveRegistry({ workspaces: { app: { read_checkout: join(root, 'gone') }, web: { read_checkout: repo } } }, root);
  assert.deepEqual(await openWorkflowOverlay('app', service), { content: text, sha256: sha(text), check: null });
  await assert.rejects(openWorkflowOverlay('nobody', service), refusal('workspace_invalid', OVERLAY_ERRORS.workspace_invalid));
});

test('SF-416: GET, Preview and Save answer the same projection: the policy, a nondefault cap with its source, the revision settings with and without the workspace\'s policy, a model patch, Simplify off and an insert', async () => {
  const { root, repo } = await settings('ov-parity');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 4 } }, web: { read_checkout: repo } } }, root);
  const config: Config = { ...CONFIG, maxIterations: 7, model: 'claude-opus-5-5', sources: { ...settingSources({}), SF_MAX_ITERATIONS: 'environment', SF_MODEL: 'environment' } };
  const service: OverlayService = { config, configRoot: root };
  const draft = [
    STARTER.trimEnd(), 'planning:', '  task_check:', '    executor: both', 'steps:', '  implement:', '    model: claude-opus-4-1', '  simplify:', '    enabled: false',
    'insert_after:', '  - after: implement', '    step: {id: own_reading, executor: claude, action: skill, skills: [tdd]}', '',
  ].join('\n');
  for (const workspace of ['app', 'web']) {
    const preview = await previewWorkflowOverlay(workspace, draft, service);
    assert.equal(preview.valid, true, workspace);
    const saved = await saveWorkflowOverlay(workspace, draft, null, service);
    const view = await readWorkflowView(workspace, root, false, config);
    assert.deepEqual(preview.valid && preview.projection, view?.selection, workspace);
    assert.deepEqual(saved.projection, view?.selection, workspace);
    const selection = view?.selection;
    assert.ok(selection?.state === 'ok');
    const rows = Object.fromEntries(selection.settings.map((row) => [row.name, [row.value, row.source]]));
    // The revision's settings: the workspace's own, or not known without its policy.
    assert.deepEqual([rows['plan_revision.rounds'], rows['plan_revision.force_majors']], workspace === 'app' ? [[4, 'workspaces.json'], [false, 'default']] : [[null, null], [null, null]]);
    // The nondefault cap, resolved and with its source; the model setting with its own.
    assert.deepEqual([selection.transitions[0]!.resolved_cap, rows.SF_MAX_ITERATIONS, rows.SF_MODEL], [7, [7, 'environment'], ['claude-opus-5-5', 'environment']]);
    const step = (id: string) => selection.nodes.find((node): node is Extract<typeof node, { type: 'step' }> => node.type === 'step' && node.id === id)!;
    assert.deepEqual([step('implement').model, step('implement').model_from, step('simplify').enabled, step('own_reading').origin], ['claude-opus-4-1', 'step', false, 'inserted']);
    assert.equal(selection.planning!.stages.find((stage) => stage.id === 'task_check')!.policy!.executor.value, 'both');
  }
});

test('the limits of the next job: GET, Preview and Save answer the same job_limits for a draft with limits: its numbers over the settings\', a setting\'s where it says nothing, the factory\'s own without one, a cap by the same number', async () => {
  const { root } = await settings('ov-limits');
  const config: Config = { ...CONFIG, maxTurns: 40, maxIterations: 7, reviewMaxTurns: 70, sources: { ...settingSources({}), SF_MAX_TURNS: 'environment', SF_MAX_ITERATIONS: 'environment', SF_REVIEW_MAX_TURNS: 'environment' } };
  const service: OverlayService = { config, configRoot: root };
  const draft = `${STARTER}limits: {implementer_max_turns: 300, stalled_review_rounds: 2, gate_token_budget: {tokens_per_block: 600, changed_lines_per_block: 100}}\n`;
  const preview = await previewWorkflowOverlay('app', draft, service);
  assert.ok(preview.valid);
  const saved = await saveWorkflowOverlay('app', draft, null, service);
  const selection = (await readWorkflowView('app', root, false, config))?.selection;
  assert.ok(selection?.state === 'ok');
  assert.deepEqual(preview.projection, selection);
  assert.deepEqual(saved.projection, selection);
  const limits = selection.job_limits;
  assert.deepEqual([limits.implementer_max_turns, limits.stalled_review_rounds, limits.gate_token_budget, limits.review_max_turns, limits.implementer_turn_limit_continues], [
    { value: 300, from: 'overlay', setting: 'SF_MAX_TURNS' }, { value: 2, from: 'overlay', setting: 'SF_MAX_ITERATIONS' },
    { value: { tokens_per_block: 600, changed_lines_per_block: 100 }, from: 'overlay', setting: 'SF_GATE_MAX_TOKENS' }, { value: 70, from: 'setting', setting: 'SF_REVIEW_MAX_TURNS' },
    { value: 1, from: 'default', setting: 'SF_TURN_LIMIT_CONTINUES' },
  ]);
  assert.equal(selection.transitions.find(({ id }) => id === 'review_fix')!.resolved_cap, 2);
});

test('the plan check\'s policy (SF-412): GET, Preview and Save answer the same projection with sf serve\'s Config, the policy from overlay, a model shaped like a path not shown in any; a refused field is overlay_invalid at its line', async () => {
  const { root, service, repo } = await settings('ov-policy');
  // plan_revision registered: the revision loop's rounds project alike in all three.
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 3 } }, web: { read_checkout: repo } } }, root);
  const draft =`${STARTER}planning:\n  task_check:\n    executor: codex\n    codex: {model: a/b/c, effort: high}\n`;
  const preview = await previewWorkflowOverlay('app', draft, service);
  assert.equal(preview.valid, true);
  const saved = await saveWorkflowOverlay('app', draft, null, service);
  const view = await readWorkflowView('app', root, false, CONFIG);
  assert.deepEqual(preview.valid && preview.projection, view?.selection);
  assert.deepEqual(saved.projection, view?.selection);
  const selection = view?.selection;
  const loops = selection?.state === 'ok' ? selection.planning!.stages.flatMap((stage) => stage.loop === null ? [] : [[stage.loop.cap, stage.loop.rounds]]) : [];
  assert.deepEqual(loops, [['plan_revision.rounds', 3]]);
  const policy = selection?.state === 'ok' ? selection.planning!.stages.find((stage) => stage.id === 'task_check')!.policy : null;
  assert.deepEqual([policy?.executor, policy?.codex.model, policy?.codex.effort, policy?.codex_beside], [
    { value: 'codex', from: 'overlay', setting: null }, { value: NOT_SHOWN, from: 'overlay', setting: null }, { value: 'high', from: 'overlay', setting: null }, null,
  ]);
  // CONFIG has the automatic checks off; Claude's effort is the default high.
  assert.deepEqual([policy?.automatic.value, policy?.claude.effort.value], ['off', 'high']);
  assert.match(selection?.state === 'ok' ? selection.yaml : '', /\nplanning:\n {2}task_check:\n {4}executor: codex\n {4}codex:\n {6}model: "<may be a path: not shown>"\n {6}effort: high\n/);
  for (const reply of [preview, saved, view]) {
    assert.ok(!JSON.stringify(reply).includes('a/b/c'));
  }
  const refused = await previewWorkflowOverlay('app', `${STARTER}planning:\n  task_check:\n    executor: gemini\n`, service);
  assert.deepEqual(refused, { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Expected "claude" or "codex" or "both".', line: 5, column: 5 } });
});

test('the plan revision\'s cap: an explicit enablement without rounds and no plan_revision in workspaces.json is overlay_invalid at plan_revision for Preview, refused by Save with nothing written, and invalid on GET; with the registry\'s cap GET, Preview and Save answer the same policy and sources, the loop off with its rounds when disabled', async () => {
  const { root, service, repo } = await settings('ov-revision');
  const draft = `${STARTER}planning:\n  plan_revision:\n    enabled: true\n`;
  const message = 'Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
  // The omitted rounds are cited where their parent, plan_revision, stands: line 4, column 3.
  assert.deepEqual(await previewWorkflowOverlay('app', draft, service), { valid: false, diagnostic: { code: 'overlay_invalid', message, line: 4, column: 3 } });
  await assert.rejects(saveWorkflowOverlay('app', draft, null, service), refusal('overlay_invalid', message));
  assert.deepEqual(await readdir(join(root, 'workflows')), []);
  // Another workspace's cap does not count; the same text written by hand reads as invalid on the page.
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: repo, plan_revision: { rounds: 2 } } } }, root);
  assert.equal((await previewWorkflowOverlay('app', draft, service)).valid, false);
  await writeFile(overlay(root), draft);
  const invalid = await readWorkflowView('app', root, false, CONFIG);
  assert.deepEqual(invalid?.selection?.state === 'invalid' ? [invalid.selection.diagnostic.file, invalid.selection.diagnostic.line, invalid.selection.diagnostic.column] : null, ['workflows/app.yaml', 4, 3]);
  await rm(overlay(root));
  // With the registry's cap: the same projection from all three, each value with its source.
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 3, force_majors: true } }, web: { read_checkout: repo } } }, root);
  const config = { ...CONFIG, codexModel: 'gate-model' };
  const withSettings = { config, configRoot: root };
  const preview = await previewWorkflowOverlay('app', draft, withSettings);
  const saved = await saveWorkflowOverlay('app', draft, null, withSettings);
  const view = await readWorkflowView('app', root, false, config);
  assert.equal(preview.valid, true);
  assert.deepEqual(preview.valid && preview.projection, view?.selection);
  assert.deepEqual(saved.projection, view?.selection);
  const stage = view?.selection?.state === 'ok' ? view.selection.planning!.stages.find((item) => item.id === 'plan_revision')! : undefined;
  assert.deepEqual(stage?.revision_policy, {
    enabled: { value: true, source: 'overlay' }, executor: { value: 'codex', source: 'default' }, rounds: { value: 3, source: 'workspaces.json' },
    model: { value: 'gate-model', source: 'SF_CODEX_MODEL' }, effort: { value: null, source: 'default' }, force_majors: { value: true, source: 'workspaces.json' },
  });
  assert.deepEqual(stage?.loop, { to: 'task_check', cap: 'plan_revision.rounds', rounds: 3, enabled: true });
  assert.match(view?.selection?.state === 'ok' ? view.selection.yaml : '', /\nplanning:\n {2}plan_revision:\n {4}enabled: true\n/);
  // The overlay's rounds win; a disablement keeps them, its loop off; a model shaped like a path is not shown.
  const disabled = await previewWorkflowOverlay('app', `${STARTER}planning:\n  plan_revision: {enabled: false, rounds: 2, model: a/b/c, effort: high}\n`, withSettings);
  const off = disabled.valid ? disabled.projection.planning!.stages.find((item) => item.id === 'plan_revision')! : undefined;
  assert.deepEqual([off?.revision_policy?.enabled, off?.revision_policy?.rounds, off?.revision_policy?.model, off?.revision_policy?.effort, off?.loop?.rounds, off?.loop?.enabled], [
    { value: false, source: 'overlay' }, { value: 2, source: 'overlay' }, { value: NOT_SHOWN, source: 'overlay' }, { value: 'high', source: 'overlay' }, 2, false,
  ]);
  assert.ok(!JSON.stringify(disabled).includes('a/b/c'));
});

test('Save: refused drafts are overlay_invalid with the message only and keep the file; the exact bytes are written at 0600 in a folder made at 0700; the templates never change', async () => {
  const { root, service } = await settings('ov-save');
  const templates = await Promise.all((await readdir(TEMPLATES)).map(async (name) => [name, await readFile(new URL(name, TEMPLATES))] as const));
  await assert.rejects(saveWorkflowOverlay('app', `${STARTER}steps:\n  implement:\n    escalate: SENTINEL_VALUE\n`, null, service), refusal('overlay_invalid', 'Expected boolean.'));
  await assert.rejects(saveWorkflowOverlay('app', `${STARTER}steps:\n  tests: {command: own}\nbindings:\n  commands:\n    own: {shell: x}\n`, null, service), refusal('overlay_invalid', NO_CHECK));
  assert.deepEqual(await readdir(join(root, 'workflows')), [], 'nothing published, no temporary file or lock left');
  assert.equal((await stat(join(root, 'workflows'))).mode & 0o777, 0o700);

  const text = '﻿# é ✓\r\nschema_version: 1\r\nextends: classic\r\nsteps:\r\n  simplify: {enabled: false}';
  const first = await saveWorkflowOverlay('app', text, null, service);
  const bytes = await readFile(overlay(root));
  assert.deepEqual(bytes, Buffer.from(text, 'utf8'));
  assert.equal(first.sha256, sha(bytes));
  assert.equal((await stat(overlay(root))).mode & 0o777, 0o600);
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: text, sha256: first.sha256 });
  const simplify = first.projection.nodes.find((node) => node.id === 'simplify');
  assert.deepEqual([simplify?.type, simplify?.type === 'step' && simplify.enabled, first.projection.overlay], ['step', false, true]);

  // A replacement over a 0644 file is 0600 again.
  await chmod(overlay(root), 0o644);
  const second = await saveWorkflowOverlay('app', STARTER, first.sha256, service);
  assert.equal((await stat(overlay(root))).mode & 0o777, 0o600);
  assert.equal(await readFile(overlay(root), 'utf8'), STARTER);
  // An invalid draft over it keeps the file.
  await assert.rejects(saveWorkflowOverlay('app', 'a: [1\n', second.sha256, service), refusal('overlay_invalid'));
  assert.equal(await readFile(overlay(root), 'utf8'), STARTER);
  assert.deepEqual((await readdir(join(root, 'workflows'))).sort(), ['app.yaml']);
  for (const [name, before] of templates) {
    assert.deepEqual(await readFile(new URL(name, TEMPLATES)), before, name);
  }
});

test('Preview and Save check the reviews a draft turns off as a claim would: the gate off is taken and both off are refused, also beside a last review', async () => {
  const { root, service, repo } = await settings('ov-reviews');
  // Claude reviews only where the gate is off or a Task asks for it, so that the gate counts.
  const config: Config = { ...service.config, stateDir: join(root, 'state'), gate: { on: true, codexPath: 'codex' }, claudeReview: 'ticket' };
  const at: OverlayService = { ...service, config };
  const gateOff = `${STARTER}steps:\n  codex_gate: {enabled: false}\n`;
  const bothOff = `${gateOff}  claude_review: {enabled: false}\n`;
  const invalid = (message: string) => ({ valid: false, diagnostic: { code: 'overlay_invalid', message } });
  const NONE = 'No review is left: the Claude review is off here, and the Codex gate is off too (workflows/app.yaml: steps.codex_gate.enabled). The last review does not replace them.';
  const skill = join(root, 'team-review');
  await mkdir(skill);
  await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\nRead every changed line.\n');
  const lastReview = (on: boolean): Promise<void> => saveRegistry({ workspaces: { app: { read_checkout: repo, ...(on ? { last_review_skill: skill } : {}) } } }, root);

  await lastReview(true);
  assert.deepEqual(await previewWorkflowOverlay('app', bothOff, at), invalid(NONE), 'beside a last review');
  await lastReview(false);
  assert.deepEqual(await previewWorkflowOverlay('app', bothOff, at), invalid(NONE));
  await assert.rejects(saveWorkflowOverlay('app', bothOff, null, at), refusal('overlay_invalid', NONE));
  assert.equal((await previewWorkflowOverlay('app', gateOff, at)).valid, true);
  await saveWorkflowOverlay('app', gateOff, null, at);
  assert.equal(await readFile(overlay(root), 'utf8'), gateOff);
});

test('a draft whose steps stand where no job can go on: Preview answers with the sentence and its place in the draft and Save refuses it and keeps the file; a shared draft is refused by the name of the workspace it would stop', async () => {
  const reading = '  - after: clean\n    step:\n      id: proofread\n      executor: claude\n      action: claude_review\n';
  const draft = `${STARTER}insert_after:\n${reading}`;
  const message = 'No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.';
  const [line, column] = [8, 7];
  assert.equal(draft.split('\n')[line - 1]!.slice(column - 1), 'action: claude_review');

  const site = await sharing('ov-order', { app: {}, web: {} }, { app: STARTER });
  const { root, service } = site;
  assert.deepEqual(await previewWorkflowOverlay('app', draft, service), refused(message, line, column));
  await assert.rejects(saveWorkflowOverlay('app', draft, sha(STARTER), service), refusal('overlay_invalid', message));
  assert.equal(await textOf(root, 'app'), STARTER);
  // The fault in the shared file under a workspace's own draft: that file is named, without a place in the draft.
  await writeFile(overlay(root, '_shared'), draft);
  const own = `${EXTENDS_SHARED}steps:\n  implement: {effort: low}\n`;
  assert.deepEqual(await previewWorkflowOverlay('app', own, service), refused(`workflows/_shared.yaml: ${message}`));

  // The shared draft: app reads the shared settings once it has no file of its own; the saved ones pass.
  await rm(overlay(root));
  await writeFile(overlay(root, '_shared'), STARTER);
  await refusedBoth(site, draft, `app would not pass its checks: ${message}`, line, column);
});

test('Save compares the digest under the lock: a file created, changed or removed since it was read is overlay_changed and stays as it is', async () => {
  const { root, service } = await settings('ov-conflicts');
  await mkdir(join(root, 'workflows'), { mode: 0o700 });
  // Created since a read that found none.
  await writeFile(overlay(root), `${STARTER}# theirs\n`);
  await assert.rejects(saveWorkflowOverlay('app', STARTER, null, service), refusal('overlay_changed', OVERLAY_ERRORS.overlay_changed));
  assert.equal(await readFile(overlay(root), 'utf8'), `${STARTER}# theirs\n`);
  // Changed since it was read.
  const read = await readWorkflowOverlay('app', root);
  await writeFile(overlay(root), `${STARTER}# changed\n`);
  await assert.rejects(saveWorkflowOverlay('app', STARTER, read.sha256, service), refusal('overlay_changed'));
  assert.equal(await readFile(overlay(root), 'utf8'), `${STARTER}# changed\n`);
  // Removed since it was read.
  const again = await readWorkflowOverlay('app', root);
  await rm(overlay(root));
  await assert.rejects(saveWorkflowOverlay('app', STARTER, again.sha256, service), refusal('overlay_changed'));
  assert.equal(await stat(overlay(root)).then(() => true, () => false), false);
  // A digest of another workspace's file does not open this one.
  await writeFile(overlay(root, 'web'), STARTER);
  await assert.rejects(saveWorkflowOverlay('app', STARTER, sha(STARTER), service), refusal('overlay_changed'));
});

test('two first saves at once, and two replacements over the same digest: one wins, the other is overlay_changed; the file holds the winner\'s bytes', async () => {
  const { root, service } = await settings('ov-race');
  const drafts = [`${STARTER}# one\n`, `${STARTER}# two\n`];
  const firsts = await Promise.allSettled(drafts.map((draft) => saveWorkflowOverlay('app', draft, null, service)));
  const won = firsts.findIndex((result) => result.status === 'fulfilled');
  assert.equal(firsts.filter((result) => result.status === 'fulfilled').length, 1);
  const lost = firsts[1 - won]!;
  assert.ok(lost.status === 'rejected' && refusal('overlay_changed')(lost.reason));
  assert.equal(await readFile(overlay(root), 'utf8'), drafts[won]);
  const digest = sha(drafts[won]!);
  const replacements = [`${STARTER}# three\n`, `${STARTER}# four\n`];
  const next = await Promise.allSettled(replacements.map((draft) => saveWorkflowOverlay('app', draft, digest, service)));
  const nextWon = next.findIndex((result) => result.status === 'fulfilled');
  assert.equal(next.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await readFile(overlay(root), 'utf8'), replacements[nextWon]);
  assert.deepEqual((await readdir(join(root, 'workflows'))).sort(), ['app.yaml'], 'the lock released, no temporary file left');
});

test('a link or a folder that is not one at the workflows folder, and a link, a FIFO, a folder or a hard-linked file at the overlay, are overlay_unsafe for the read and Save; the claim still reads a hard-linked overlay', async () => {
  const { root, service } = await settings('ov-unsafe');
  const unsafe = refusal('overlay_unsafe', OVERLAY_ERRORS.overlay_unsafe);
  const elsewhere = join(root, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, 'app.yaml'), STARTER);
  // The folder: a link, then a regular file.
  await symlink(elsewhere, join(root, 'workflows'));
  await assert.rejects(readWorkflowOverlay('app', root), unsafe);
  await assert.rejects(saveWorkflowOverlay('app', STARTER, null, service), unsafe);
  assert.equal(await readFile(join(elsewhere, 'app.yaml'), 'utf8'), STARTER);
  assert.deepEqual(await readdir(elsewhere), ['app.yaml'], 'nothing written through the link');
  await rm(join(root, 'workflows'));
  await writeFile(join(root, 'workflows'), 'a file');
  await assert.rejects(readWorkflowOverlay('app', root), unsafe);
  await assert.rejects(saveWorkflowOverlay('app', STARTER, null, service), unsafe);
  await rm(join(root, 'workflows'));
  await mkdir(join(root, 'workflows'));
  // The file: a link (to a file and dangling), a FIFO, a folder, a second hard link.
  const layouts: Array<[string, () => Promise<void>]> = [
    ['link to a file', () => symlink(join(elsewhere, 'app.yaml'), overlay(root))],
    ['dangling link', () => symlink(join(root, 'nowhere.yaml'), overlay(root))],
    ['FIFO', async () => {
      execFileSync('mkfifo', [overlay(root)]);
    }],
    ['folder', () => mkdir(overlay(root))],
    ['hard link', () => link(join(elsewhere, 'app.yaml'), overlay(root))],
  ];
  for (const [layout, make] of layouts) {
    await make();
    const before = await readFile(join(elsewhere, 'app.yaml'), 'utf8');
    await assert.rejects(readWorkflowOverlay('app', root), unsafe, layout);
    await assert.rejects(saveWorkflowOverlay('app', `${STARTER}# mine\n`, null, service), unsafe, layout);
    await assert.rejects(saveWorkflowOverlay('app', `${STARTER}# mine\n`, sha(before), service), unsafe, layout);
    assert.equal(await readFile(join(elsewhere, 'app.yaml'), 'utf8'), before, layout);
    if (layout === 'hard link') {
      // The claim's read (readOverlay) keeps taking a hard-linked overlay.
      assert.equal((await loadWorkflow('app', root)).overlay, 'workflows/app.yaml');
    }
    await rm(overlay(root), { recursive: true });
  }
});

test('names: malformed, unregistered or inherited ones are workspace_invalid before any file is touched; one workspace\'s Save never touches another\'s file', async () => {
  const { root, service } = await settings('ov-names');
  const invalid = refusal('workspace_invalid', OVERLAY_ERRORS.workspace_invalid);
  await mkdir(join(root, 'workflows'));
  await writeFile(overlay(root, 'ghost'), STARTER);
  for (const name of ['ghost', 'App', '../app', '', 'constructor', '__proto__', 'toString', 'a'.repeat(65), 'app/x']) {
    await assert.rejects(readWorkflowOverlay(name, root), invalid, name);
    await assert.rejects(previewWorkflowOverlay(name, STARTER, service), invalid, name);
    await assert.rejects(saveWorkflowOverlay(name, STARTER, null, service), invalid, name);
  }
  assert.equal(await readFile(overlay(root, 'ghost'), 'utf8'), STARTER);
  // A registered name whose checkout is no longer valid: Preview and Save need its floor facts.
  await saveRegistry({ workspaces: { app: { read_checkout: join(root, 'gone') }, web: { read_checkout: join(root, 'gone') } } }, root);
  await assert.rejects(previewWorkflowOverlay('app', STARTER, service), invalid);
  const { root: other, service: otherService, repo } = await settings('ov-names-isolated');
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: repo } } }, other);
  await saveWorkflowOverlay('web', `${STARTER}# web\n`, null, otherService);
  await saveWorkflowOverlay('app', STARTER, null, otherService);
  assert.equal(await readFile(overlay(other, 'web'), 'utf8'), `${STARTER}# web\n`);
  assert.equal(await readFile(overlay(other, 'app'), 'utf8'), STARTER);
});

test('sizes: 65,536 source bytes are read, checked and saved; one more is overlay_too_large for the read, Preview and Save', async () => {
  const { root, service } = await settings('ov-sizes');
  const pad = (bytes: number): string => `${STARTER}# ${'é'.repeat(Math.floor((bytes - STARTER.length - 2) / 2))}${(bytes - STARTER.length - 2) % 2 === 1 ? 'x' : ''}`;
  const largest = pad(MAX_OVERLAY_BYTES);
  assert.equal(Buffer.byteLength(largest), MAX_OVERLAY_BYTES);
  assert.equal((await previewWorkflowOverlay('app', largest, service)).valid, true);
  const saved = await saveWorkflowOverlay('app', largest, null, service);
  assert.deepEqual(await readWorkflowOverlay('app', root), { content: largest, sha256: saved.sha256 });
  const over = pad(MAX_OVERLAY_BYTES + 1);
  assert.equal(Buffer.byteLength(over), MAX_OVERLAY_BYTES + 1);
  const tooLarge = refusal('overlay_too_large', OVERLAY_ERRORS.overlay_too_large);
  await assert.rejects(previewWorkflowOverlay('app', over, service), tooLarge);
  await assert.rejects(saveWorkflowOverlay('app', over, saved.sha256, service), tooLarge);
  await writeFile(overlay(root), over);
  await assert.rejects(readWorkflowOverlay('app', root), tooLarge);
});

test('a replacement that fails before its rename keeps the previous file, leaves no temporary file and releases the lock; the failure is thrown as it is', async () => {
  const { root, service } = await settings('ov-failed');
  const first = await saveWorkflowOverlay('app', STARTER, null, service);
  const rename = fs.promises.rename;
  fs.promises.rename = async () => {
    throw Object.assign(new Error('rename refused'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(saveWorkflowOverlay('app', `${STARTER}# next\n`, first.sha256, service), { code: 'EIO' });
  } finally {
    fs.promises.rename = rename;
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(overlay(root), 'utf8'), STARTER);
  assert.deepEqual(await readdir(join(root, 'workflows')), ['app.yaml']);
  const next = await saveWorkflowOverlay('app', `${STARTER}# next\n`, first.sha256, service);
  assert.equal(next.sha256, sha(`${STARTER}# next\n`));
});

// ---------- The settings all workspaces share ----------

const EXTENDS_SHARED = 'schema_version: 1\nextends: shared\n';
const NO_REVIEW = 'No review is left: the Claude review is off here, and the Codex gate is off too (workflows/_shared.yaml: steps.codex_gate.enabled). The last review does not replace them.';
const CLAUDE_OFF = 'steps:\n  claude_review: {enabled: false}\n';
const GATE_OFF = 'steps:\n  codex_gate: {enabled: false}\n';
const BOTH_OFF = `${GATE_OFF}  claude_review: {enabled: false}\n`;

// A settings folder with these workspaces (more of each one's entry) and these files. The Codex gate is
// on here and Claude reviews where a Task asks for it.
async function sharing(name: string, entries: Record<string, Partial<WorkspaceEntry>>, files: Record<string, string> = {}): Promise<{ root: string; service: OverlayService }> {
  const env = await newEnv(name);
  const root = env.config;
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: Object.fromEntries(Object.entries(entries).map(([workspace, entry]) => [workspace, { read_checkout: repo, ...entry }])) }, root);
  await mkdir(join(root, 'workflows'), { mode: 0o700 });
  for (const [workspace, text] of Object.entries(files)) {
    await writeFile(overlay(root, workspace), text);
  }
  return { root, service: { configRoot: root, config: { ...CONFIG, stateDir: join(root, 'state'), gate: { on: true, codexPath: 'codex' }, claudeReview: 'ticket' } } };
}
const textOf = (root: string, workspace: string): Promise<string | null> => readFile(overlay(root, workspace), 'utf8').catch(() => null);
const digestOf = async (root: string, workspace: string): Promise<string | null> => {
  const text = await textOf(root, workspace);
  return text === null ? null : sha(text);
};
const refused = (message: string, line?: number, column?: number) => ({ valid: false, diagnostic: { code: 'overlay_invalid', message, ...(line === undefined ? {} : { line, column }) } });

// A shared draft refused by its check and by Save alike, with nothing written.
async function refusedBoth(site: { root: string; service: OverlayService }, draft: string, message: string, line?: number, column?: number): Promise<void> {
  const before = await textOf(site.root, '_shared');
  assert.deepEqual(await previewWorkflowOverlay('_shared', draft, site.service), refused(message, line, column));
  await assert.rejects(saveWorkflowOverlay('_shared', draft, await digestOf(site.root, '_shared'), site.service), refusal('overlay_invalid', message));
  assert.equal(await textOf(site.root, '_shared'), before);
}

test('_shared is read, checked and saved as a workspace\'s file: the digest, the page\'s projection, a changed file, the bound, a link and a hard link, a first Save that makes it at 0600; without a registered workspace it is workspace_invalid', async () => {
  const { root, service } = await settings('ov-shared');
  assert.deepEqual(await readWorkflowOverlay('_shared', root), { content: null, sha256: null });
  const draft = `${STARTER}# for all\nsteps:\n  implement:\n    effort: medium\n`;
  const preview = await previewWorkflowOverlay('_shared', draft, service);
  assert.equal(await stat(join(root, 'workflows')).then(() => true, () => false), false, 'the check writes nothing');
  const saved = await saveWorkflowOverlay('_shared', draft, null, service);
  assert.deepEqual([(await stat(join(root, 'workflows'))).mode & 0o777, (await stat(overlay(root, '_shared'))).mode & 0o777], [0o700, 0o600]);
  assert.deepEqual([await textOf(root, '_shared'), saved.sha256, await readdir(join(root, 'workflows'))], [draft, sha(draft), ['_shared.yaml']]);
  assert.deepEqual(await readWorkflowOverlay('_shared', root), { content: draft, sha256: sha(draft) });
  const view = await readWorkflowView('_shared', root, false, CONFIG);
  // The page's read has who gets the values in form.
  const projection = { ...view?.selection, reach: view?.form?.reach };
  assert.equal(projection.reach?.length, 2);
  assert.deepEqual([preview.valid && preview.projection, saved.projection], [projection, projection]);
  // One value changed in the text, as for a workspace.
  const changed = await previewWorkflowOverlay('_shared', draft, service, { change: { at: 'steps.implement.effort', value: 'high' } });
  assert.equal(changed.valid && changed.content, draft.replace('medium', 'high'));

  await assert.rejects(saveWorkflowOverlay('_shared', STARTER, null, service), refusal('overlay_changed'));
  await assert.rejects(saveWorkflowOverlay('_shared', STARTER, sha(STARTER), service), refusal('overlay_changed'));
  const over = `${STARTER}# ${'x'.repeat(MAX_OVERLAY_BYTES)}\n`;
  await assert.rejects(previewWorkflowOverlay('_shared', over, service), refusal('overlay_too_large'));
  await assert.rejects(saveWorkflowOverlay('_shared', over, saved.sha256, service), refusal('overlay_too_large'));
  assert.equal(await textOf(root, '_shared'), draft);
  await writeFile(join(root, 'elsewhere.yaml'), STARTER);
  for (const make of [symlink, link]) {
    await rm(overlay(root, '_shared'));
    await make(join(root, 'elsewhere.yaml'), overlay(root, '_shared'));
    await assert.rejects(readWorkflowOverlay('_shared', root), refusal('overlay_unsafe'));
    await assert.rejects(saveWorkflowOverlay('_shared', draft, sha(STARTER), service), refusal('overlay_unsafe'));
  }
  assert.equal(await readFile(join(root, 'elsewhere.yaml'), 'utf8'), STARTER);
  assert.deepEqual(await readdir(join(root, 'workflows')), ['_shared.yaml'], 'no lock and no temporary file left');

  await saveRegistry({ workspaces: {} }, root);
  const invalid = refusal('workspace_invalid', OVERLAY_ERRORS.workspace_invalid);
  await assert.rejects(readWorkflowOverlay('_shared', root), invalid);
  await assert.rejects(previewWorkflowOverlay('_shared', STARTER, service), invalid);
  await assert.rejects(saveWorkflowOverlay('_shared', STARTER, null, service), invalid);
});

// ---------- The reviews of the next job ----------

type Reviews = NonNullable<Extract<Awaited<ReturnType<typeof saveWorkflowOverlay>>['projection'], { state: 'ok' }>['job_reviews']>;
const REVIEW_SETTINGS = { claude_review: 'SF_CLAUDE_REVIEW', gate_level: 'SF_GATE_LEVEL', gate_full_paths: 'SF_GATE_FULL_PATHS', sensitive_paths: 'SF_SENSITIVE_PATHS' } as const;
// The four values as [value, from], in the section's order, each with its setting's name.
const reviewsAs = (...values: Array<[value: string | string[], from: Reviews['gate_level']['from']]>): unknown =>
  Object.fromEntries(Object.entries(REVIEW_SETTINGS).map(([field, setting], index) => [field, { value: values[index]![0], from: values[index]![1], setting }]));
// A Config whose environment sets all four; the gate of sharing is on.
const REVIEW_ENV: Partial<Config> = {
  claudeReview: 'always', gateLevel: 'full', gateFullPaths: ['env/full/**'], sensitivePaths: ['env/sensitive/**'],
  sources: { ...settingSources({}), SF_CLAUDE_REVIEW: 'environment', SF_GATE_LEVEL: 'environment', SF_GATE_FULL_PATHS: 'environment', SF_SENSITIVE_PATHS: 'environment' },
};
const OF_ENV = reviewsAs(['always', 'setting'], ['full', 'setting'], [['env/full/**'], 'setting'], [['env/sensitive/**'], 'setting']);
const OF_NOBODY = reviewsAs(['ticket', 'default'], ['auto', 'default'], [[], 'default'], [[], 'default']);
// The page's selection with sf serve's Config.
async function selected(site: { root: string; service: OverlayService }, workspace = 'app') {
  const selection = (await readWorkflowView(workspace, site.root, false, site.service.config))?.selection;
  assert.ok(selection?.state === 'ok', JSON.stringify(selection));
  return selection;
}

test('the reviews of the next job: GET, Preview and Save answer the same job_reviews and the same YAML for a draft with the section, its values over the settings\', and the settings\' for a draft without it', async () => {
  const site = await sharing('ov-job-reviews', { app: {} });
  Object.assign(site.service.config, REVIEW_ENV);
  const draft = `${STARTER}reviews:\n  sensitive_paths: [src/keys/**, "*.pem"]\n  claude_review: ticket\n  gate_full_paths: [migrations/**]\n  gate_level: auto\n`;
  const preview = await previewWorkflowOverlay('app', draft, site.service);
  assert.ok(preview.valid);
  const saved = await saveWorkflowOverlay('app', draft, null, site.service);
  const selection = await selected(site);
  assert.deepEqual(preview.projection, selection);
  assert.deepEqual(saved.projection, selection);
  assert.deepEqual(selection.job_reviews, reviewsAs(['ticket', 'overlay'], ['auto', 'overlay'], [['migrations/**'], 'overlay'], [['src/keys/**', '*.pem'], 'overlay']));
  // The section stands right after the limits.
  assert.match(selection.yaml, /\nlimits:\n(?: {2}.*\n)+reviews:\n {2}claude_review: ticket\n {2}gate_level: auto\n {2}gate_full_paths:\n {4}- migrations\/\*\*\n {2}sensitive_paths:\n {4}- src\/keys\/\*\*\n {4}- "\*\.pem"\nplanning:\n/);
  // No control for them, and no setting of theirs among the rows.
  assert.ok(Object.keys(selection.choices ?? {}).every((at) => !at.startsWith('reviews')));
  // Without the section: none in the YAML, and the settings' values.
  await saveWorkflowOverlay('app', STARTER, saved.sha256, site.service);
  const without = await selected(site);
  assert.doesNotMatch(without.yaml, /^reviews:/m);
  assert.deepEqual(without.job_reviews, OF_ENV);
});

test('who set each of the four, by itself: the workspace\'s file, the shared one, the environment, nobody; an empty list of a file is a value over a setting\'s; the shared settings alone, and a workspace that does not take them', async () => {
  const shared = `${STARTER}reviews:\n  claude_review: ticket\n  gate_level: full\n  gate_full_paths: [shared/**]\n`;
  const own = `${EXTENDS_SHARED}reviews:\n  gate_level: auto\n  gate_full_paths: []\n`;
  const site = await sharing('ov-job-reviews-origin', { app: {}, web: {}, docs: {} }, { _shared: shared, app: own, web: STARTER });
  // Nobody sets the setting of the sensitive paths.
  Object.assign(site.service.config, REVIEW_ENV, { sensitivePaths: [], sources: { ...REVIEW_ENV.sources, SF_SENSITIVE_PATHS: 'default' } });
  assert.deepEqual((await selected(site)).job_reviews, reviewsAs(['ticket', 'shared'], ['auto', 'overlay'], [[], 'overlay'], [[], 'default']));
  assert.match((await selected(site)).yaml, /\nreviews:\n {2}claude_review: ticket\n {2}gate_level: auto\n {2}gate_full_paths: \[\]\nplanning:\n/);
  // web's file extends the template: the shared section is not its own.
  assert.deepEqual((await selected(site, 'web')).job_reviews, reviewsAs(['always', 'setting'], ['full', 'setting'], [['env/full/**'], 'setting'], [[], 'default']));
  assert.doesNotMatch((await selected(site, 'web')).yaml, /^reviews:/m);
  // docs has no file, and the shared settings alone have the same values.
  const ofShared = reviewsAs(['ticket', 'shared'], ['full', 'shared'], [['shared/**'], 'shared'], [[], 'default']);
  for (const workspace of ['docs', '_shared']) {
    assert.deepEqual((await selected(site, workspace)).job_reviews, ofShared, workspace);
  }
  // A shared draft's before it is saved.
  const draft = await previewWorkflowOverlay('_shared', `${STARTER}reviews:\n  sensitive_paths: [draft/**]\n`, site.service);
  assert.deepEqual(draft.valid && draft.projection.job_reviews, reviewsAs(['always', 'setting'], ['full', 'setting'], [['env/full/**'], 'setting'], [['draft/**'], 'shared']));
  // Nothing anywhere: nobody, also with a Config made by hand, which has no word for the Claude review.
  Object.assign(site.service.config, { claudeReview: 'ticket', gateLevel: 'auto', gateFullPaths: [], sources: settingSources({}) });
  assert.deepEqual((await selected(site, 'web')).job_reviews, OF_NOBODY);
  delete site.service.config.claudeReview;
  delete site.service.config.sources;
  assert.deepEqual((await selected(site, 'web')).job_reviews.claude_review, { value: 'always', from: 'default', setting: 'SF_CLAUDE_REVIEW' });
});

test('every: a gate that a draft turns off, or that is off in the configuration, also because Codex is not there, leaves Claude every Task; who set the word stays', async () => {
  const site = await sharing('ov-job-reviews-every', { app: {} });
  const word = (value: string, from: string): unknown => ({ value, from, setting: 'SF_CLAUDE_REVIEW' });
  const preview = async (text: string): Promise<unknown> => {
    const answer = await previewWorkflowOverlay('app', text, site.service);
    assert.ok(answer.valid, JSON.stringify(answer));
    return answer.projection.job_reviews.claude_review;
  };
  const says = `${STARTER}reviews: {claude_review: ticket}\n`;
  assert.deepEqual(await preview(says), word('ticket', 'overlay'));
  assert.deepEqual(await preview(`${says}${GATE_OFF}`), word('every', 'overlay'));
  assert.deepEqual(await preview(`${STARTER}${GATE_OFF}`), word('every', 'default'));
  for (const gate of [{ on: false, reason: 'SF_GATE=off' }, { on: false, reason: 'no codex on PATH; set SF_CODEX', missing: true }] as const) {
    site.service.config.gate = gate;
    assert.deepEqual(await preview(says), word('every', 'overlay'), gate.reason);
    assert.deepEqual((await selected(site)).job_reviews.claude_review, word('every', 'default'), gate.reason);
  }
});

test('a pattern that may be a path of the machine is not shown, of a file and of a setting, in job_reviews and in the YAML; the others, their order and their number stay', async () => {
  const site = await sharing('ov-job-reviews-paths', { app: {} });
  const hidden = ['/srv/SENTINEL/**', '~/SENTINEL', '~', 'src/../SENTINEL', 'SENTINEL..x', 'SENTINEL\\x', 'SENTINEL\tx', 'SENTINEL\u0085x', 'C:/SENTINEL', 'c:SENTINEL'];
  const kept = ['src/**', '**/*.{ts,tsx}', '.github/**', 'a.b/~c', 'docs/a:b/**', 'über/**', 'with space/*'];
  const list = [...kept.slice(0, 3), ...hidden, ...kept.slice(3)];
  const shown = [...kept.slice(0, 3), ...hidden.map(() => NOT_SHOWN), ...kept.slice(3)];
  Object.assign(site.service.config, { gateFullPaths: list, sensitivePaths: ['/srv/SENTINEL', 'a/**'] });
  const draft = `${STARTER}reviews:\n  sensitive_paths: ${JSON.stringify(list)}\n`;
  const preview = await previewWorkflowOverlay('app', draft, site.service);
  assert.ok(preview.valid);
  const ofFile = preview.projection.job_reviews;
  const ofSettings = (await selected(site)).job_reviews;
  assert.deepEqual([ofFile.sensitive_paths.value, ofFile.gate_full_paths.value, ofSettings.gate_full_paths.value, ofSettings.sensitive_paths.value], [shown, shown, shown, [NOT_SHOWN, 'a/**']]);
  const { reviews } = parse(preview.projection.yaml) as { reviews: unknown };
  assert.deepEqual(reviews, { sensitive_paths: shown });
  assert.ok(!JSON.stringify(preview.projection).includes('SENTINEL'));
});

test('a shared draft that breaks a workspace whose default reads the shared settings through its own file is refused with that file, in Preview and in Save, and the saved bytes stay; another own file over them is not asked', async () => {
  const inserting = `${STARTER}insert_after:\n  - {after: clean, step: {id: polish, executor: claude, action: simplify}}\n`;
  const site = await sharing('ov-shared-through-own', { app: {}, web: {} }, { _shared: inserting, app: 'schema_version: 1\nextends: careful\n' });
  const put = async (workspace: string, id: string, text: string): Promise<void> => {
    await mkdir(join(site.root, 'workflows', workspace), { recursive: true });
    await writeFile(join(site.root, 'workflows', workspace, `${id}.yaml`), text);
  };
  const patch = `${EXTENDS_SHARED}steps:\n  polish: {effort: low}\n`;
  await put('app', 'careful', patch);
  // No workspace has this one as its default, so only its own check and the start of its Task tell a fault.
  await put('web', 'careful', patch);
  await refusedBoth(site, STARTER, 'app would not pass its checks (workflows/app/careful.yaml, line 4): Unknown template step.');
  await put('app', 'careful', `${EXTENDS_SHARED}${CLAUDE_OFF}`);
  await refusedBoth(site, `${inserting}${GATE_OFF}`, `app would not pass its checks (workflows/app/careful.yaml): ${NO_REVIEW}`);

  // What passes with that file is saved; a complete definition, and differences from a template, do not read it.
  const effort = `${inserting}steps:\n  implement: {effort: high}\n`;
  const preview = await previewWorkflowOverlay('_shared', effort, site.service);
  const saved = await saveWorkflowOverlay('_shared', effort, await digestOf(site.root, '_shared'), site.service);
  assert.deepEqual([preview.valid && preview.projection, await textOf(site.root, '_shared')], [saved.projection, effort]);
  for (const alone of [`${STARTER}${CLAUDE_OFF}`, 'schema_version: 1\nid: careful\nflow:\n  id: job\n  kind: sequential\n  children:\n    - {id: first, action: skill, skills: [tdd]}\n']) {
    await put('app', 'careful', alone);
    assert.equal((await previewWorkflowOverlay('_shared', `${STARTER}${GATE_OFF}`, site.service)).valid, true, alone);
  }
});

test('a shared draft that breaks a workspace is refused by its name:the first one in the list\'s order, with the draft\'s place where the fault is there, else with the workspace\'s file and line in the sentence', async () => {
  const inserting = `${STARTER}insert_after:\n  - {after: clean, step: {id: polish, executor: claude, action: simplify}}\n`;
  // web is registered first; the list is sorted.
  const site = await sharing('ov-shared-names', { web: {}, app: { plan_revision: { rounds: 2 } } }, { _shared: inserting });
  const { root } = site;
  await refusedBoth(site, `${STARTER}steps:\n  implement:\n    escalate: SENTINEL\n`, 'Expected boolean.', 5, 5);
  await refusedBoth(site, STARTER + BOTH_OFF, `app would not pass its checks: ${NO_REVIEW}`);
  await writeFile(overlay(root), STARTER);
  await refusedBoth(site, STARTER + BOTH_OFF, `web would not pass its checks: ${NO_REVIEW}`);
  await rm(overlay(root));
  // The rounds of app are in workspaces.json, those of web nowhere: it is named, at the draft's own line.
  const on = `${STARTER}planning:\n  plan_revision:\n    enabled: true\n`;
  await refusedBoth(site, on, 'web would not pass its checks: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.', 4, 3);
  assert.equal((await previewWorkflowOverlay('_shared', `${on}    rounds: 3\n`, site.service)).valid, true);
  // A step of the shared file that app's own file changes goes: the fault stands in that file.
  await writeFile(overlay(root), `${EXTENDS_SHARED}steps:\n  implement: {effort: low}\n  polish: {effort: low}\n`);
  await refusedBoth(site, STARTER, 'app would not pass its checks (workflows/app.yaml, line 5): Unknown template step.');
});

test('Preview and Save refuse a draft that no job could follow: both reviews off, a step where no job can go on; a refused Save leaves the file; a shared draft is refused by the first workspace that would break, by name', async () => {
  const unknownOrder = 'insert_after:\n  - after: clean\n    step:\n      id: proofread\n      executor: claude\n      action: claude_review\n';
  const noOrder = 'No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.';
  for (const engine of ['no file', 'classic', 'workflow'] as const) {
    const site = await sharing(`ov-any-engine-${engine.replace(' ', '-')}`, { app: {}, own: {}, web: {} }, { _shared: STARTER, app: STARTER, own: STARTER });
    const { root, service } = site;
    if (engine !== 'no file') {
      const folder = join(service.config.stateDir, 'workspace-engines');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const switched = { mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] };
      const history = engine === 'workflow' ? [switched] : [];
      for (const workspace of ['app', 'own', 'web']) {
        await writeFile(join(folder, `${workspace}.json`), JSON.stringify({ schema_version: 1, workspace, mode: engine, revision: history.length, history }), { mode: 0o600 });
      }
    }
    for (const [body, message, place] of [[BOTH_OFF, NO_REVIEW, []], [unknownOrder, noOrder, [8, 7]]] as Array<[string, string, number[]]>) {
      const draft = STARTER + body;
      const own = message.replace('_shared.yaml', 'app.yaml');
      assert.deepEqual(await previewWorkflowOverlay('app', draft, service), refused(own, ...place), engine);
      await assert.rejects(saveWorkflowOverlay('app', draft, sha(STARTER), service), refusal('overlay_invalid', own), engine);
      assert.equal(await textOf(root, 'app'), STARTER, engine);
      // app and own have files of their own: web is the one that reads the shared settings.
      await refusedBoth(site, draft, `web would not pass its checks: ${message}`, ...place);
    }
    assert.deepEqual((await readdir(join(root, 'workflows'))).sort(), ['_shared.yaml', 'app.yaml', 'own.yaml'], engine);
  }
});

// The step that reads the change by the skill tdd, as an addition writes it (id: another ID than the skill's).
const readsBy = (id = 'tdd'): string => `  - after: implement\n    step:\n      id: ${id}\n      executor: claude\n      action: skill\n      skills: [tdd]\n      optional: true\n`;
type Passed = Extract<OverlayPreview, { valid: true }>;
const passed = (preview: OverlayPreview): Passed => {
  assert.ok(preview.valid, JSON.stringify(preview));
  return preview;
};
const stepOf = ({ projection }: Passed, id: string) => projection.nodes.find((node) => node.type === 'step' && node.id === id) as WorkflowViewStep | undefined;

test('a step added to a draft and removed again: the text that was checked with its places, the step right after Implement in the projection with what becomes of its findings; nothing is written', async () => {
  const { root, service } = await sharing('ov-step', { app: {}, web: {} }, { _shared: STARTER });
  const add = { after: 'implement', id: 'tdd', skill: 'tdd' };
  for (const [workspace, starter] of [['app', STARTER], ['_shared', STARTER], ['app', EXTENDS_SHARED]] as const) {
    const draft = `${starter}# mine\n`;
    const added = passed(await previewWorkflowOverlay(workspace, draft, service, { add }));
    assert.equal(added.content, `${draft}insert_after:\n${readsBy()}`);
    assert.deepEqual(added.places.slice(3, 7), ['insert_after', 'steps.tdd', 'steps.tdd', 'steps.tdd.id']);
    const ids = added.projection.nodes.map((node) => node.id);
    assert.equal(ids[ids.indexOf('implement') + 1], 'tdd');
    const step = stepOf(added, 'tdd')!;
    const file = workspace === '_shared' ? 'shared' : 'overlay';
    assert.deepEqual([step.origin, step.added_in, step.optional, step.enabled, step.skills, step.findings, step.findings_in], ['inserted', file, true, true, ['tdd'], 'fix', null]);
    assert.deepEqual(added.projection.choices?.['steps.tdd.findings'], { values: ['fix', 'comments'], own: false, below: { value: 'fix', from: 'default', setting: null } });
    const removed = passed(await previewWorkflowOverlay(workspace, added.content!, service, { remove: 'tdd' }));
    assert.deepEqual([removed.content, stepOf(removed, 'tdd')], [draft, undefined]);
    assert.deepEqual(removed, { ...passed(await previewWorkflowOverlay(workspace, draft, service)), content: draft });
  }
  assert.deepEqual([await readdir(join(root, 'workflows')), await textOf(root, '_shared')], [['_shared.yaml'], STARTER]);
  // No other step has findings.
  const plain = passed(await previewWorkflowOverlay('app', STARTER, service));
  assert.ok(plain.projection.nodes.every((node) => node.type !== 'step' || (node.findings === null && node.findings_in === null)));
  assert.ok(Object.keys(plain.projection.choices!).every((at) => !at.endsWith('.findings')));
});

test('a second step that reads the change joins the row of the draft, and over the shared file\'s it comes last; each has its values, sources and choices, and each of the two is removed alone', async () => {
  const { service, root } = await sharing('ov-step-row', { app: {}, web: {} }, { _shared: STARTER });
  const add = { after: 'implement', id: 'grilling', skill: 'grilling' };
  const row = (preview: Passed): string[] => preview.projection.nodes.map(({ id }) => id).filter((id) => ['implement', 'tdd', 'grilling', 'fix'].includes(id));
  for (const workspace of ['app', '_shared']) {
    const draft = `${STARTER}insert_after:\n${readsBy()}`;
    const both = passed(await previewWorkflowOverlay(workspace, draft, service, { add }));
    // The new entry stands behind the reader of its file, and the entries of a file keep their order.
    const second = readsBy('grilling').replace('[tdd]', '[grilling]');
    assert.deepEqual([both.content, row(both)], [`${draft}${second}`, ['implement', 'tdd', 'grilling', 'fix']]);
    assert.deepEqual(both.projection.transitions.filter(({ to, from }) => to === 'fix' && ['tdd', 'grilling'].includes(from)).map(({ id }) => id), ['tdd-fix', 'grilling-fix']);
    // A third one joins them at the end, over the comment of the message that follows. Only a workspace's own file has messages.
    const message = workspace === '_shared' ? '  # the end\n' : '  # to the team\n  - after: merge\n    step: {id: tell_team, executor: builtin, action: message, to: SF_TEAM_SECRET, text: done}\n';
    const third = passed(await previewWorkflowOverlay(workspace, `${both.content}${message}`, service, { add: { after: 'implement', id: 'tdd_2', skill: 'tdd' } }));
    assert.deepEqual([third.content, third.projection.own_step_places?.at(-1)], [`${both.content}${readsBy('tdd_2')}${message}`, { side: 'after', anchor: 'implement', row: 'tdd_2' }]);
    // With another step between the reader and fix the settings refuse a second one.
    const apart = `${draft}  - after: tdd\n    step: { id: polish, executor: claude, action: simplify, optional: true, enabled: false }\n`;
    const between = await previewWorkflowOverlay(workspace, apart, service, { add });
    assert.match(between.valid ? '' : between.diagnostic.message, /Put this step behind fix: between implement and fix stand only readers, commands and questions\.$/);
    assert.deepEqual(passed(await previewWorkflowOverlay(workspace, apart, service)).projection.own_step_places, [{ side: 'before', anchor: 'implement', row: 'implement' }]);
    assert.equal(passed(await previewWorkflowOverlay(workspace, both.content!, service, { remove: 'grilling' })).content, draft);
    assert.equal(passed(await previewWorkflowOverlay(workspace, both.content!, service, { remove: 'tdd' })).content, `${STARTER}insert_after:\n${second}`);
  }
  await writeFile(overlay(root, '_shared'), `${STARTER}insert_after:\n${readsBy()}`);
  const over = passed(await previewWorkflowOverlay('app', `${EXTENDS_SHARED}steps:\n  tdd: { findings: comments }\n`, service, { add }));
  assert.deepEqual(row(over), ['implement', 'tdd', 'grilling', 'fix']);
  assert.deepEqual(['tdd', 'grilling'].map((id) => stepOf(over, id)!).map((step) => [step.added_in, step.skills, step.findings, step.findings_in]), [['shared', ['tdd'], 'comments', 'overlay'], ['overlay', ['grilling'], 'fix', null]]);
  // The places are those of the draft, also when it changes extends: with the reader of the shared file or
  // without it, and over a workflow without an Implementer. With the reviews off the first one stays.
  await mkdir(join(root, 'workflows', 'app'), { mode: 0o700 });
  await writeFile(join(root, 'workflows', 'app', 'alone.yaml'), 'schema_version: 1\nid: alone\nflow:\n  id: job\n  kind: sequential\n  children:\n    - {id: first, action: skill, skills: [tdd]}\n');
  await writeFile(overlay(root), EXTENDS_SHARED);
  const [before, after] = [{ side: 'before', anchor: 'implement', row: 'implement' }, { side: 'after', anchor: 'implement' }];
  for (const [draft, places] of [[EXTENDS_SHARED, [before, { ...after, row: 'tdd' }]], [STARTER, [before, { ...after, row: 'implement' }]], ['schema_version: 1\nextends: alone\n', []]] as const) {
    assert.deepEqual(passed(await previewWorkflowOverlay('app', draft, service)).projection.own_step_places, places, draft);
    assert.deepEqual(passed(await previewWorkflowOverlay('app', draft, { ...service, config: { ...service.config, review: false } })).projection.own_step_places, places.slice(0, 1), draft);
  }
  assert.deepEqual(['tdd', 'grilling'].map((id) => over.projection.choices?.[`steps.${id}.findings`]), [
    { values: ['fix', 'comments'], own: true, below: { value: 'fix', from: 'default', setting: null } }, { values: ['fix', 'comments'], own: false, below: { value: 'fix', from: 'default', setting: null } },
  ]);
});

// The step that reads the Task before Implement, as an addition writes it.
const readsTask = (id = 'tdd', skill = id): string => readsBy(id).replace('after:', 'before:').replace('[tdd]', `[${skill}]`);
const early = (id = 'tdd', skill = id) => ({ add: { before: 'implement', id, skill } });
// The IDs of the steps up to Implement, as the draft has them.
const upTo = ({ projection }: Passed): string[] => {
  const ids = projection.nodes.filter((node) => node.type === 'step').map(({ id }) => id);
  return ids.slice(0, ids.indexOf('implement') + 1);
};

test('a step added before Implement and removed again, in a workspace\'s file and in the shared one: the last entry of insert_before and the last step of its row, with its comments going to the first prompt; what is saved is what was checked', async () => {
  const { root, service } = await sharing('ov-early', { app: {}, web: {} }, { _shared: STARTER });
  for (const [workspace, starter] of [['app', STARTER], ['_shared', STARTER], ['app', EXTENDS_SHARED]] as const) {
    const one = passed(await previewWorkflowOverlay(workspace, starter, service, early()));
    assert.deepEqual([one.content, upTo(one), one.places.slice(2, 6)], [`${starter}insert_before:\n${readsTask()}`, ['tdd', 'implement'], ['insert_before', 'steps.tdd', 'steps.tdd', 'steps.tdd.id']]);
    // Beside an entry with comments, and with a reader after Implement in the file.
    const draft = `${one.content}      # its last word\n  # below\ninsert_after:\n${readsBy('back')}`;
    const two = passed(await previewWorkflowOverlay(workspace, draft, service, early('grilling')));
    assert.deepEqual([two.content, upTo(two)], [draft.replace('  # below\n', `${readsTask('grilling')}  # below\n`), ['tdd', 'grilling', 'implement']]);
    const step = stepOf(two, 'grilling')!;
    assert.deepEqual([step.origin, step.added_in, step.before_implement, step.optional, step.enabled, step.skills, step.findings, step.findings_in, step.overlay_paths],
      ['inserted', workspace === '_shared' ? 'shared' : 'overlay', true, true, true, ['grilling'], 'comments', null, ['insert_before[].step']]);
    assert.deepEqual(two.projection.choices?.['steps.grilling.findings'], { values: ['comments', 'fail'], own: false, below: { value: 'comments', from: 'default', setting: null } });
    assert.equal(passed(await previewWorkflowOverlay(workspace, two.content!, service, { remove: 'grilling' })).content, draft);
    const saved = await saveWorkflowOverlay(workspace, two.content!, await digestOf(root, workspace), service);
    assert.deepEqual([saved.projection, await textOf(root, workspace)], [passed(await previewWorkflowOverlay(workspace, two.content!, service)).projection, two.content!]);
    // Removed after the save, and the file as it was put back.
    const left = passed(await previewWorkflowOverlay(workspace, two.content!, service, { remove: 'tdd' }));
    assert.deepEqual([left.content, upTo(left)], [two.content!.replace(readsTask(), ''), ['grilling', 'implement']]);
    await writeFile(overlay(root, '_shared'), STARTER);
    await rm(overlay(root), { force: true });
  }
});

test('a reader before Implement is changed and given back in the entry of the edited file, and under steps for one of the file below, whose value stands under the choice; a Fix is refused there', async () => {
  const { root, service } = await sharing('ov-early-change', { app: {}, web: {} }, { _shared: `${STARTER}insert_before:\n${readsTask('grilling')}      findings: fail\n` });
  const draft = `${EXTENDS_SHARED}insert_before:\n${readsTask()}`;
  for (const [id, below] of [['tdd', { value: 'comments', from: 'default', setting: null }], ['grilling', { value: 'fail', from: 'shared', setting: null }]] as const) {
    for (const [field, value] of [['model', 'claude-opus-5-6'], ['effort', 'low'], ['enabled', false], ['findings', id === 'tdd' ? 'fail' : 'comments']] as const) {
      const at = `steps.${id}.${field}`;
      const next = passed(await previewWorkflowOverlay('app', draft, service, { change: { at, value } }));
      assert.equal(next.content, id === 'tdd' ? `${draft}      ${field}: ${String(value)}\n` : `${draft}steps:\n  grilling:\n    ${field}: ${String(value)}\n`, at);
      const step = stepOf(next, id)!;
      assert.deepEqual([step[field], step[`${field}_in`], next.projection.choices?.[at]?.own], [value, 'overlay', true], at);
      assert.deepEqual(next.projection.choices?.[`steps.${id}.findings`]?.below, below, at);
      assert.equal(passed(await previewWorkflowOverlay('app', next.content!, service, { change: { at, value: null } })).content, draft, at);
    }
    const fix = await previewWorkflowOverlay('app', draft, service, { change: { at: `steps.${id}.findings`, value: 'fix' } });
    assert.equal(fix.valid ? '' : fix.diagnostic.message, 'There is no change to fix before implement. Write findings: comments or findings: fail.', id);
  }
  // A step that another line refers to, a taken ID, a skill that is not there, and a shared file that would break a workspace.
  assert.deepEqual(await previewWorkflowOverlay('app', `${draft}steps:\n  tdd: {effort: low}\n`, service, { remove: 'tdd' }), refused('Unknown template step.', 4, 3));
  assert.equal((await previewWorkflowOverlay('app', draft, service, early())).valid, false);
  assert.deepEqual(await previewWorkflowOverlay('app', draft, service, early('absent')), refused('Skill 1 is not installed (sf skills lists the installed ones).', 16, 7));
  assert.match(JSON.stringify(await previewWorkflowOverlay('app', `${STARTER}steps:\n  implement: {when: {fact: fix_due, equals: false}}\n`, service, early())), /Write before: implement over a template with Implement in its job sequence\./);
  await writeFile(overlay(root), draft);
  assert.deepEqual(await previewWorkflowOverlay('_shared', STARTER, service, early()), refused('app would not pass its checks (workflows/app.yaml, line 6): Duplicate node ID.'));
  await writeFile(overlay(root), `${EXTENDS_SHARED}steps:\n  grilling: {effort: low}\n`);
  assert.deepEqual(await previewWorkflowOverlay('_shared', (await textOf(root, '_shared'))!, service, { remove: 'grilling' }), refused('app would not pass its checks (workflows/app.yaml, line 4): Unknown template step.'));
});

test('of the steps before Implement the form changes and removes only a reader: an optional command and an optional question are refused for every field, for a value given back and for a removal, at their entry or at steps for one of the file below, and before the refusal of the value itself', async () => {
  const setup = '  - before: implement\n    step:\n      id: setup\n      action: run\n      shell: ./setup.sh\n      optional: true\n';
  const ready = '  - before: implement\n    step:\n      id: ready\n      action: ask\n      text: Are we ready?\n      optional: true\n';
  const row = `insert_before:\n${setup}${readsTask()}${ready}`;
  const IN_YAML = 'Change it in the YAML: the form changes and removes only a step that reads by a skill.';
  const { root, service } = await sharing('ov-early-kinds', { app: {}, web: {} }, { _shared: STARTER });
  for (const workspace of ['app', '_shared']) {
    const draft = `${STARTER}${row}`;
    for (const [id, line] of [['setup', 4], ['ready', 17]] as const) {
      for (const change of [{ at: `steps.${id}.enabled`, value: false }, { at: `steps.${id}.enabled`, value: null }, { at: `steps.${id}.model`, value: 'claude-opus-5-6' }, { at: `steps.${id}.findings`, value: 'comments' }]) {
        assert.deepEqual(await previewWorkflowOverlay(workspace, draft, service, { change }), refused(IN_YAML, line, 5), `${workspace} ${JSON.stringify(change)}`);
      }
      assert.deepEqual(await previewWorkflowOverlay(workspace, draft, service, { remove: id }), refused(IN_YAML, line, 5), `${workspace} ${id}`);
    }
    assert.equal(passed(await previewWorkflowOverlay(workspace, draft, service, { remove: 'tdd' })).content, `${STARTER}insert_before:\n${setup}${ready}`);
    // Alone in the file: the binding of its action goes with the entry. So it is where the entry is what the draft fails at.
    for (const [id, entry] of [['setup', setup], ['ready', ready]] as const) {
      assert.deepEqual(await previewWorkflowOverlay(workspace, `${STARTER}insert_before:\n${entry}`, service, { remove: id }), refused(IN_YAML, 4, 5));
      const broken = `${STARTER}insert_before:\n${entry}      session: fresh\n`;
      assert.equal((await previewWorkflowOverlay(workspace, broken, service)).valid, false);
      assert.deepEqual(await previewWorkflowOverlay(workspace, broken, service, { remove: id }), refused(IN_YAML, 4, 5));
    }
  }
  // Those of the shared file under a workspace's own.
  await writeFile(overlay(root, '_shared'), `${STARTER}${row}`);
  for (const id of ['setup', 'ready']) {
    const at = `steps.${id}.enabled`;
    assert.deepEqual(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { change: { at, value: false } }), refused(IN_YAML, 4, 3), id);
    assert.deepEqual(await previewWorkflowOverlay('app', `${EXTENDS_SHARED}steps:\n  ${id}: {}\n`, service, { change: { at, value: null } }), refused(IN_YAML, 4, 3), id);
    assert.deepEqual(await previewWorkflowOverlay('app', `${EXTENDS_SHARED}steps:\n  ${id}:\n    enabled: false\n`, service, { change: { at, value: null } }), refused(IN_YAML, 4, 3), id);
  }
  passed(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { change: { at: 'steps.tdd.enabled', value: false } }));
});

test('beside a command and a question after Implement the form adds a reader at the end of the row, and changes and removes the readers alone: at their entry or at steps for one of the file below, also where the entry is what the draft fails at', async () => {
  const setup = '  - after: implement\n    step:\n      id: setup\n      action: run\n      shell: ./setup.sh\n      optional: true\n';
  const ready = '  - after: implement\n    step:\n      id: ready\n      action: ask\n      text: Are we ready?\n      optional: true\n';
  const row = ({ projection }: Passed): string[] => projection.nodes.map(({ id }) => id).filter((id) => ['implement', 'setup', 'tdd', 'ready', 'grilling', 'fix'].includes(id));
  const mixed = `insert_after:\n${setup}${readsBy()}${ready}`;
  const IN_YAML = 'Change it in the YAML: the form changes and removes only a step that reads by a skill.';
  const { root, service } = await sharing('ov-late-kinds', { app: {}, web: {} }, { _shared: STARTER });
  const add = { after: 'implement', id: 'grilling', skill: 'grilling' };
  for (const workspace of ['app', '_shared']) {
    const draft = `${STARTER}${mixed}`;
    const more = passed(await previewWorkflowOverlay(workspace, draft, service, { add }));
    const second = readsBy('grilling').replace('[tdd]', '[grilling]');
    assert.deepEqual([more.content, row(more), more.projection.own_step_places?.at(-1)], [`${draft}${second}`, ['implement', 'setup', 'tdd', 'ready', 'grilling', 'fix'], { side: 'after', anchor: 'implement', row: 'grilling' }]);
    for (const [id, line] of [['setup', 4], ['ready', 17]] as const) {
      for (const change of [{ at: `steps.${id}.enabled`, value: false }, { at: `steps.${id}.enabled`, value: null }, { at: `steps.${id}.model`, value: 'claude-opus-5-6' }, { at: `steps.${id}.findings`, value: 'comments' }]) {
        assert.deepEqual(await previewWorkflowOverlay(workspace, draft, service, { change }), refused(IN_YAML, line, 5), `${workspace} ${JSON.stringify(change)}`);
      }
      assert.deepEqual(await previewWorkflowOverlay(workspace, draft, service, { remove: id }), refused(IN_YAML, line, 5), `${workspace} ${id}`);
    }
    assert.equal(passed(await previewWorkflowOverlay(workspace, draft, service, { remove: 'tdd' })).content, `${STARTER}insert_after:\n${setup}${ready}`);
    passed(await previewWorkflowOverlay(workspace, draft, service, { change: { at: 'steps.tdd.findings', value: 'comments' } }));
    for (const [id, entry] of [['setup', setup], ['ready', ready]] as const) {
      assert.deepEqual(await previewWorkflowOverlay(workspace, `${STARTER}insert_after:\n${entry}`, service, { remove: id }), refused(IN_YAML, 4, 5));
      const broken = `${STARTER}insert_after:\n${entry}      session: fresh\n`;
      assert.equal((await previewWorkflowOverlay(workspace, broken, service)).valid, false);
      assert.deepEqual(await previewWorkflowOverlay(workspace, broken, service, { remove: id }), refused(IN_YAML, 4, 5));
    }
  }
  // Those of the shared file under a workspace's own, whose reader stands behind them.
  await writeFile(overlay(root, '_shared'), `${STARTER}${mixed}`);
  for (const id of ['setup', 'ready']) {
    assert.deepEqual(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { change: { at: `steps.${id}.enabled`, value: false } }), refused(IN_YAML, 4, 3), id);
  }
  assert.deepEqual(row(passed(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { add }))), ['implement', 'setup', 'tdd', 'ready', 'grilling', 'fix']);
});

test('an addition and a removal that the checks refuse, each with the message: a skill that is not installed, an ID that is there, a step that another one needs, brackets', async () => {
  const { service, root } = await sharing('ov-step-refused', { app: {}, web: {} });
  const draft = `${STARTER}insert_after:\n${readsBy()}`;
  const add = { after: 'implement', id: 'grilling', skill: 'grilling' };
  const absent = await previewWorkflowOverlay('app', STARTER, service, { add: { ...add, id: 'absent', skill: 'absent' } });
  assert.deepEqual([absent.valid, !absent.valid && absent.diagnostic.message], [false, 'Skill 1 is not installed (sf skills lists the installed ones).']);
  const taken = await previewWorkflowOverlay('app', STARTER, service, { add: { ...add, id: 'clean' } });
  assert.equal(taken.valid, false);
  // Between that step and the reviews no job runs another one: this one is off, and needs its place all the same.
  const needed = `${draft}  - after: tdd\n    step: { id: polish, executor: claude, action: simplify, optional: true, enabled: false }\n`;
  passed(await previewWorkflowOverlay('web', needed, service));
  assert.deepEqual(await previewWorkflowOverlay('web', needed, service, { remove: 'tdd' }), refused('Unknown step.', 4, 5));
  const alone = refused('Change it in the YAML: this step cannot be changed alone here.');
  const brackets = `${STARTER}insert_after: [{ after: implement, step: { id: tdd, executor: claude, action: skill, skills: [tdd] } }]\n`;
  assert.deepEqual(await previewWorkflowOverlay('app', brackets, service, { add }), alone);
  assert.deepEqual(await previewWorkflowOverlay('app', brackets, service, { remove: 'tdd' }), alone);
  assert.deepEqual(await previewWorkflowOverlay('app', STARTER, service, { remove: 'tdd' }), alone);

  // Of the shared file: the first workspace that the change would break, by its name; one that starts from
  // a template, cannot be read or has a problem already does not hold it up.
  await writeFile(overlay(root, '_shared'), draft);
  await writeFile(overlay(root, 'web'), `${EXTENDS_SHARED}steps:\n  tdd: { findings: comments }\n`);
  assert.deepEqual(await previewWorkflowOverlay('_shared', draft, service, { remove: 'tdd' }), refused('web would not pass its checks (workflows/web.yaml, line 4): Unknown template step.'));
  for (const own of [`${STARTER}steps:\n  implement: { effort: low }\n`, 'steps: [', `${EXTENDS_SHARED}steps:\n  tdd: { findings: comments }\n  nowhere: { effort: low }\n`, undefined]) {
    await (own === undefined ? rm(overlay(root, 'web')) : writeFile(overlay(root, 'web'), own));
    assert.equal(passed(await previewWorkflowOverlay('_shared', draft, service, { remove: 'tdd' })).content, STARTER, String(own));
  }
  await writeFile(overlay(root, '_shared'), STARTER);
  // A step of web's own behind Implement does not hold a second reader up, but one behind web's reader does.
  const mine = `${EXTENDS_SHARED}insert_after:\n${readsBy('mine')}`;
  await writeFile(overlay(root, 'web'), mine);
  passed(await previewWorkflowOverlay('_shared', STARTER, service, { add }));
  await writeFile(overlay(root, 'web'), `${mine}  - after: mine\n    step: { id: polish, executor: claude, action: simplify, optional: true, enabled: false }\n`);
  const both = await previewWorkflowOverlay('_shared', STARTER, service, { add });
  assert.match(both.valid ? '' : both.diagnostic.message, /^web would not pass its checks.*: Put this step behind fix: between implement and fix stand only readers, commands and questions\./);
});

test('a step is not added where the settings bind the action skill to something else than reading the change: in the draft, in the shared file under it, and in the file of a workspace that reads the shared draft, by its name', async () => {
  const add = { after: 'implement', id: 'tdd', skill: 'tdd' };
  const binds = (handler: string): string => `bindings:\n  actions:\n    skill: {executor: claude, handler: ${handler}}\n`;
  const OTHER = 'A step with the action skill would not read the change here: the settings bind that action to something else (bindings.actions.skill).';
  const { root, service } = await sharing('ov-step-bound', { app: {}, web: {} }, { _shared: STARTER });
  for (const [workspace, starter] of [['app', STARTER], ['app', EXTENDS_SHARED], ['_shared', STARTER]] as const) {
    const draft = `${starter}${binds('simplify')}`;
    assert.deepEqual(await previewWorkflowOverlay(workspace, draft, service, { add }), refused(OTHER), `${workspace} ${starter}`);
    // Typed by hand, the same text is refused for the step's place, at its action: only an addition says what its step does.
    assert.deepEqual(await previewWorkflowOverlay(workspace, `${draft}insert_after:\n${readsBy()}`, service),
      refused(`${workspace === '_shared' ? 'app would not pass its checks: ' : ''}No job can run the step tdd here: to change how a job simplifies, set the fields of steps.simplify.`, 11, 7), `${workspace} ${starter}`);
    // Nor is it added as a command or a question, which stand there too.
    for (const kind of ['run', 'question']) {
      assert.equal((await previewWorkflowOverlay(workspace, `${starter}${binds(kind)}`, service, { add })).valid, false, `${workspace} ${starter} ${kind}`);
    }
    // Bound anew to its own handler, the action reads the change.
    assert.equal(stepOf(passed(await previewWorkflowOverlay(workspace, `${starter}${binds('skill')}`, service, { add })), 'tdd')!.action_handler, 'skill');
  }
  await writeFile(overlay(root, '_shared'), `${STARTER}${binds('simplify')}`);
  assert.deepEqual(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { add }), refused(OTHER));
  // A workspace's own binding over a shared draft that has none; one that starts from the template does not hold it up.
  await writeFile(overlay(root, '_shared'), STARTER);
  await writeFile(overlay(root, 'web'), `${EXTENDS_SHARED}${binds('simplify')}`);
  assert.deepEqual(await previewWorkflowOverlay('_shared', STARTER, service, { add }), refused(`web would not pass its checks (workflows/web.yaml): ${OTHER}`));
  await writeFile(overlay(root, 'web'), `${STARTER}${binds('simplify')}`);
  passed(await previewWorkflowOverlay('_shared', STARTER, service, { add }));
});

test('a message after the merge is not removed as a step, alone in the file or beside one; the step beside it is, and the message stays as it was', async () => {
  const { service } = await sharing('ov-step-message', { app: {} });
  const message = '  # to the team\n  - after: merge\n    step:\n      id: tell_team\n      executor: builtin\n      action: message\n      to: SF_TEAM_SECRET\n      text: "{ticket} is merged"\n';
  const alone = `${STARTER}insert_after:\n${message}`;
  const notHere = refused('Change it in the YAML: this message goes out after the merge, so it is no step of the job.');
  passed(await previewWorkflowOverlay('app', alone, service));
  assert.deepEqual(await previewWorkflowOverlay('app', alone, service, { remove: 'tell_team' }), notHere);
  const added = passed(await previewWorkflowOverlay('app', alone, service, { add: { after: 'implement', id: 'tdd', skill: 'tdd' } }));
  assert.equal(added.content, `${STARTER}insert_after:\n${readsBy()}${message}`);
  assert.deepEqual(await previewWorkflowOverlay('app', added.content!, service, { remove: 'tell_team' }), notHere);
  assert.equal(passed(await previewWorkflowOverlay('app', added.content!, service, { remove: 'tdd' })).content, alone);
});

test('a step that reads the plan with the plan check is removed, in a workspace\'s file and in the shared one; it leaves the place after Implement free, and stays as it was when a step is added there and removed', async () => {
  const { service } = await sharing('ov-step-plan', { app: {} }, { _shared: STARTER });
  const reads = '  # reads the plan\n  - after: task_check\n    step:\n      id: plan_security\n      executor: claude\n      action: skill\n      skills: [grilling]\n';
  const alone = `${STARTER}insert_after:\n${reads}`;
  const planSteps = (preview: OverlayPreview): string[] | undefined => passed(preview).projection.planning!.steps?.map(({ id }) => id);
  for (const workspace of ['app', '_shared']) {
    assert.deepEqual(planSteps(await previewWorkflowOverlay(workspace, alone, service)), ['plan_security']);
    const without = await previewWorkflowOverlay(workspace, alone, service, { remove: 'plan_security' });
    assert.deepEqual([passed(without).content, planSteps(without)], [`${STARTER}  # reads the plan\n`, undefined]);
    const added = passed(await previewWorkflowOverlay(workspace, alone, service, { add: { after: 'implement', id: 'tdd', skill: 'tdd' } }));
    assert.equal(added.content, `${STARTER}insert_after:\n${readsBy()}${reads}`);
    assert.equal(stepOf(added, 'tdd')!.action_handler, 'skill');
    const kept = passed(await previewWorkflowOverlay(workspace, added.content!, service, { remove: 'plan_security' }));
    assert.deepEqual([kept.content, stepOf(kept, 'tdd')!.action_handler], [`${STARTER}insert_after:\n${readsBy()}  # reads the plan\n`, 'skill']);
    assert.equal(passed(await previewWorkflowOverlay(workspace, added.content!, service, { remove: 'tdd' })).content, alone);
    // One that can stand nowhere is a fault of the file, which its removal repairs.
    const misplaced = alone.replace('after: task_check', 'after: approval');
    assert.equal((await previewWorkflowOverlay(workspace, misplaced, service)).valid, false);
    assert.equal(passed(await previewWorkflowOverlay(workspace, misplaced, service, { remove: 'plan_security' })).content, `${STARTER}  # reads the plan\n`);
  }
});

test('a step that reads the plan is told from a step of the job by the entries before it: with a step named task_check below it in the file each of the two is removed alone; one after a step named task_check above it, or in the shared file, is a step of the job', async () => {
  const { root, service } = await sharing('ov-step-plan-order', { app: {} }, { _shared: STARTER });
  const entry = (after: string, id: string, ...fields: string[]): string => [`  - after: ${after}`, '    step:', ...[`id: ${id}`, 'executor: claude', ...fields].map((field) => `      ${field}`), ''].join('\n');
  const plan = `${STARTER}insert_after:\n${entry('task_check', 'plan_security', 'action: skill', 'skills: [grilling]')}`;
  for (const workspace of ['app', '_shared']) {
    for (const job of [entry('clean', 'task_check', 'action: simplify'), entry('implement', 'task_check', 'action: skill', 'skills: [tdd]')]) {
      const both = passed(await previewWorkflowOverlay(workspace, plan + job, service)).projection;
      assert.deepEqual([both.planning!.steps?.map(({ id }) => id), both.nodes.filter(({ id }) => id === 'plan_security')], [['plan_security'], []]);
      const alone = passed(await previewWorkflowOverlay(workspace, plan + job, service, { remove: 'plan_security' }));
      assert.deepEqual([alone.content, stepOf(alone, 'task_check')!.id], [`${STARTER}insert_after:\n${job}`, 'task_check'], `${workspace} ${job}`);
      const removed = passed(await previewWorkflowOverlay(workspace, plan + job, service, { remove: 'task_check' }));
      assert.deepEqual([removed.content, stepOf(removed, 'task_check')], [plan, undefined]);
    }
    // The other order: task_check is the job's own step for the entry below it.
    const named = `${STARTER}insert_after:\n${entry('clean', 'task_check', 'action: simplify')}`;
    const both = named + entry('task_check', 'tidy', 'action: simplify');
    assert.ok(stepOf(passed(await previewWorkflowOverlay(workspace, both, service)), 'tidy'));
    assert.equal(passed(await previewWorkflowOverlay(workspace, both, service, { remove: 'tidy' })).content, named);
  }
  await writeFile(overlay(root, '_shared'), `${STARTER}insert_after:\n${entry('clean', 'task_check', 'action: simplify')}`);
  const own = `${EXTENDS_SHARED}insert_after:\n${entry('task_check', 'tidy', 'action: simplify')}`;
  assert.ok(stepOf(passed(await previewWorkflowOverlay('app', own, service)), 'tidy'));
  assert.equal(passed(await previewWorkflowOverlay('app', own, service, { remove: 'tidy' })).content, EXTENDS_SHARED);
});

test('a message is told from a step by the workflow that the files make: with a step named merge below it in the file, and with its action named in the shared file, it is not removed; a step after the shared file\'s step named merge, or after the draft\'s own, is', async () => {
  const { root, service } = await sharing('ov-step-merge', { app: {} }, { _shared: STARTER });
  const entry = (after: string, id: string, fields = ['executor: claude', 'action: simplify']): string => [`  - after: ${after}`, '    step:', ...[`id: ${id}`, ...fields].map((field) => `      ${field}`), ''].join('\n');
  const message = (action: string): string => entry('merge', 'tell_team', ['executor: builtin', `action: ${action}`, 'to: SF_TEAM_SECRET', 'text: done']);
  const notHere = refused('Change it in the YAML: this message goes out after the merge, so it is no step of the job.');
  const removes = async (draft: string, id: string): Promise<OverlayPreview> => {
    passed(await previewWorkflowOverlay('app', draft, service));
    return previewWorkflowOverlay('app', draft, service, { remove: id });
  };
  // The entries count in their order: merge is the stage for the message, whatever a later entry adds.
  const later = `${STARTER}insert_after:\n${message('message')}`;
  const merge = entry('clean', 'merge');
  assert.deepEqual(await removes(later + merge, 'tell_team'), notHere);
  assert.equal(passed(await removes(later + merge, 'merge')).content, later);
  assert.equal(passed(await removes(`${later}${merge}${entry('merge', 'tidy')}`, 'tidy')).content, later + merge);
  // Another name for the action, which only the shared file knows.
  await writeFile(overlay(root, '_shared'), `${STARTER}bindings:\n  actions:\n    notice: { executor: builtin, handler: message }\n`);
  assert.deepEqual(await removes(`${EXTENDS_SHARED}insert_after:\n${message('notice')}`, 'tell_team'), notHere);
  // The job has a step named merge from the shared file: what a workspace puts after it is a step.
  await writeFile(overlay(root, '_shared'), `${STARTER}insert_after:\n${merge}`);
  assert.equal(passed(await removes(`${EXTENDS_SHARED}insert_after:\n${entry('merge', 'tidy')}`, 'tidy')).content, EXTENDS_SHARED);
});

test('what becomes of a step\'s findings, with the value below: the factory\'s own under the file that adds the step, the shared file\'s under a workspace that sets its own', async () => {
  const { root, service } = await sharing('ov-findings', { app: {} });
  const AT = 'steps.tdd.findings';
  const shown = (preview: OverlayPreview): unknown[] => {
    const step = stepOf(passed(preview), 'tdd')!;
    const { own, below } = passed(preview).projection.choices![AT]!;
    return [step.findings, step.findings_in, own, below.value, below.from];
  };
  const draft = `${STARTER}insert_after:\n${readsBy()}`;
  const set = passed(await previewWorkflowOverlay('app', draft, service, { change: { at: AT, value: 'comments' } }));
  assert.equal(set.content, `${draft}      findings: comments\n`);
  assert.deepEqual(shown(set), ['comments', 'overlay', true, 'fix', 'default']);
  for (const [shared, from] of [['', 'default'], ['      findings: comments\n', 'shared'], ['      findings: fix\n', 'shared']] as const) {
    await writeFile(overlay(root, '_shared'), `${draft}${shared}`);
    const value = shared.includes('comments') ? 'comments' : 'fix';
    assert.deepEqual(shown(await previewWorkflowOverlay('app', EXTENDS_SHARED, service)), [value, from === 'shared' ? 'shared' : null, false, value, from]);
    const other = value === 'fix' ? 'comments' : 'fix';
    const over = passed(await previewWorkflowOverlay('app', EXTENDS_SHARED, service, { change: { at: AT, value: other } }));
    assert.equal(over.content, `${EXTENDS_SHARED}steps:\n  tdd:\n    findings: ${other}\n`);
    assert.deepEqual(shown(over), [other, 'overlay', true, value, from]);
  }
  const wrong = await previewWorkflowOverlay('app', draft, service, { change: { at: AT, value: 'nowhere' } });
  assert.equal(wrong.valid, false);
});

test('_shared opened: without a file the text that extends the template, else its own text, with a check that names the workspace which the text breaks', async () => {
  const site = await sharing('ov-shared-open', { app: {}, web: {} });
  const none = await openWorkflowOverlay('_shared', site.service);
  assert.deepEqual([none.content, none.sha256, none.starter, none.check?.valid], [null, null, STARTER, true]);
  assert.deepEqual(none.check, await previewWorkflowOverlay('_shared', STARTER, site.service));
  const inserting = `${STARTER}insert_after:\n  - {after: clean, step: {id: polish, executor: claude, action: simplify}}\n`;
  await writeFile(overlay(site.root, '_shared'), inserting);
  const found = await openWorkflowOverlay('_shared', site.service);
  assert.deepEqual([found.content, found.sha256, 'starter' in found, found.check?.valid && found.check.places], [inserting, sha(inserting), false, ['schema_version', 'extends', 'insert_after', 'steps.polish', 'steps.polish']]);
  await writeFile(overlay(site.root, '_shared'), `${STARTER}steps:\n  implement:\n    escalate: 1\n`);
  assert.deepEqual((await openWorkflowOverlay('_shared', site.service)).check, refused('Expected boolean.', 5, 5));
  // The step that app's own file changes is in the saved text, which passes; a text without it names app.
  await writeFile(overlay(site.root, 'app'), `${EXTENDS_SHARED}steps:\n  polish: {effort: low}\n`);
  await writeFile(overlay(site.root, '_shared'), inserting);
  assert.equal((await openWorkflowOverlay('_shared', site.service)).check?.valid, true);
  assert.deepEqual(await previewWorkflowOverlay('_shared', STARTER, site.service), refused('app would not pass its checks (workflows/app.yaml, line 4): Unknown template step.'));
});

test('the reviews that a shared draft turns off are checked with each workspace\'s own file: both off for all are refused, and so is the Codex gate off where a workspace\'s own file turns the Claude review off; without such a file it is taken', async () => {
  const site = await sharing('ov-shared-reviews', { app: {}, web: {} });
  await refusedBoth(site, STARTER + BOTH_OFF, `app would not pass its checks: ${NO_REVIEW}`);
  // web's own file turns the Claude review off: the fault stands there, without a line.
  await writeFile(overlay(site.root, 'web'), EXTENDS_SHARED + CLAUDE_OFF);
  await refusedBoth(site, STARTER + GATE_OFF, `web would not pass its checks (workflows/web.yaml): ${NO_REVIEW}`);
  await rm(overlay(site.root, 'web'));
  await saveWorkflowOverlay('_shared', STARTER + GATE_OFF, null, site.service);
  assert.equal(await textOf(site.root, '_shared'), STARTER + GATE_OFF);
});

test('a workspace that extends a template, one with a fault of its own and one whose checkout is gone do not hold a shared draft back; a sound one that reads it does', async () => {
  const files = { app: STARTER, broken: 'steps: [', faulty: `${EXTENDS_SHARED}steps:\n  nowhere: {model: m}\n`, nothing: 'schema_version: 1\n' };
  const site = await sharing('ov-shared-free', { app: {}, broken: {}, faulty: {}, gone: { read_checkout: '/nonexistent' }, nothing: {} }, files);
  await saveWorkflowOverlay('_shared', STARTER + BOTH_OFF, null, site.service);
  assert.equal(await textOf(site.root, '_shared'), STARTER + BOTH_OFF);
  for (const [workspace, text] of Object.entries(files)) {
    assert.equal(await textOf(site.root, workspace), text);
  }
  // The fault of faulty mended: it passed before, over the saved file from before.
  await writeFile(overlay(site.root, '_shared'), STARTER);
  await writeFile(overlay(site.root, 'faulty'), EXTENDS_SHARED);
  await refusedBoth(site, STARTER + BOTH_OFF, `faulty would not pass its checks: ${NO_REVIEW}`);
});

test('a shared file that cannot be parsed, one that names no template and a missing one are mended or made here; a draft that turns both reviews off is refused all the same, by the name of the workspace, with a file that extends the shared one and without', async () => {
  let site = 0;
  for (const saved of ['steps: [', 'schema_version: 1\nextends: nope\n', undefined]) {
    for (const own of [undefined, EXTENDS_SHARED]) {
      const files = { ...(saved === undefined ? {} : { _shared: saved }), ...(own === undefined ? {} : { app: own }) };
      const { root, service } = await sharing(`ov-shared-mend-${site++}`, { app: {} }, files);
      await refusedBoth({ root, service }, STARTER + BOTH_OFF, `app would not pass its checks: ${NO_REVIEW}`);
      const draft = `${STARTER}steps:\n  implement: {effort: low}\n`;
      assert.equal((await previewWorkflowOverlay('_shared', draft, service)).valid, true);
      await saveWorkflowOverlay('_shared', draft, await digestOf(root, '_shared'), service);
      assert.equal(await textOf(root, '_shared'), draft);
      assert.equal((await readWorkflowView('app', root, false, service.config))?.selection?.state, 'ok');
    }
  }
});

test('where no workspace reads the shared file its draft is checked alone: a fault of its form, a skill that is not installed and a step\'s preview are refused without the file\'s name, a review turned off is not', async () => {
  const site = await sharing('ov-shared-alone', { app: {} }, { app: STARTER });
  await refusedBoth(site, 'a: [1\n', 'Invalid YAML (BAD_INDENT).', 2, 1);
  await refusedBoth(site, 'schema_version: 1\nextends: nope\n', 'Unknown template.', 2, 1);
  await refusedBoth(site, `${STARTER}nope: 1\n`, 'Unknown field.', 3, 1);
  for (const place of ['steps:\n  implement:', 'planning:\n  planner_session:']) {
    await refusedBoth(site, `${STARTER}${place}\n    skills: [sf-absent-skill]\n`, 'Skill 1 is not installed (sf skills lists the installed ones).', 5, 5);
  }
  await refusedBoth(site, `${STARTER}steps:\n  handover:\n    preview: {command: tests, port: 4000}\n`, 'Set per workspace: the shared settings file cannot set a step\'s preview.', 5, 5);
  await saveWorkflowOverlay('_shared', STARTER + BOTH_OFF, null, site.service);
  assert.equal(await textOf(site.root, '_shared'), STARTER + BOTH_OFF);
});

test('a workspace\'s Save waits while the shared file\'s lock is held and is then checked over what was written meanwhile; of two Saves at once, one of each file, that only together leave no review, one is refused', async () => {
  const { root, service } = await sharing('ov-shared-locks', { app: {} }, { _shared: STARTER });
  const none = (by: string): string => `No review is left: the Claude review is off here, and the Codex gate is off too (${by}: steps.codex_gate.enabled). The last review does not replace them.`;
  const lock = await tryLock(`${overlay(root, '_shared')}.lock`);
  assert.ok('held' in lock);
  let ended = false;
  const waiting = saveWorkflowOverlay('app', EXTENDS_SHARED + CLAUDE_OFF, null, service).finally(() => { ended = true; });
  const outcome = assert.rejects(waiting, refusal('overlay_invalid', none('workflows/_shared.yaml')));
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual([ended, await readdir(join(root, 'workflows'))], [false, ['_shared.yaml', '_shared.yaml.lock']]);
  await writeFile(overlay(root, '_shared'), STARTER + GATE_OFF);
  await lock.held.release();
  await outcome;
  assert.equal(await textOf(root, 'app'), null);

  for (const order of [['_shared', 'app'], ['app', '_shared']]) {
    await writeFile(overlay(root, '_shared'), STARTER);
    await rm(overlay(root), { force: true });
    const drafts: Record<string, [string, string | null]> = { _shared: [STARTER + GATE_OFF, sha(STARTER)], app: [EXTENDS_SHARED + CLAUDE_OFF, null] };
    const saves = await Promise.allSettled(order.map((name) => saveWorkflowOverlay(name, ...drafts[name]!, service)));
    assert.deepEqual(saves.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    const lost = saves.find((save) => save.status === 'rejected')!;
    assert.match(String((lost.reason as FactoryError).message), /No review is left/);
    assert.equal((await readWorkflowView('app', root, false, service.config))?.selection?.state, 'ok');
    assert.equal(Number(await textOf(root, '_shared') === STARTER) + Number(await textOf(root, 'app') === null), 1);
    assert.deepEqual((await readdir(join(root, 'workflows'))).filter((name) => !name.endsWith('.yaml')), []);
  }
});

// ---------- A draft that extends a workflow of the workspace's own ----------

test('a fault in the workspace\'s own workflow that a draft extends: Preview and Save name that file with its line and column and mark no place in the draft; one of the draft is told at its place there', async () => {
  const { root, service } = await sharing('ov-own', { app: {} }, { app: STARTER });
  const own = join(root, 'workflows', 'app', 'readers.yaml');
  await mkdir(join(own, '..'));
  const sound = 'schema_version: 1\nid: readers\nflow:\n  id: job\n  kind: sequential\n  children:\n    - {id: first, action: skill, skills: [tdd]}\n';
  const draft = 'schema_version: 1\nextends: readers\n';
  for (const [text, message] of [
    [sound.replace('skills: [tdd]', 'skills: [missing]'), 'workflows/app/readers.yaml:7:43: Skill 1 is not installed (sf skills lists the installed ones).'],
    [sound.replace('action: skill', 'action: message'), 'workflows/app/readers.yaml:7:19: Use the action skill, which reads, run, which runs a command, or ask, which asks a person.'],
    [sound.replace('id: readers', 'id: other'), 'workflows/app/readers.yaml:2:1: Set id to match the file name without .yaml.'],
  ] as const) {
    await writeFile(own, text);
    assert.deepEqual(await previewWorkflowOverlay('app', draft, service), refused(message));
    await assert.rejects(saveWorkflowOverlay('app', draft, sha(STARTER), service), refusal('overlay_invalid', message));
    assert.equal(await textOf(root, 'app'), STARTER);
  }
  // A file that cannot be read has no place.
  await rm(own);
  await mkdir(own);
  assert.deepEqual(await previewWorkflowOverlay('app', draft, service), refused('workflows/app/readers.yaml: The workflow file is not a regular file.'));
  await rm(own, { recursive: true });

  await writeFile(own, sound);
  assert.deepEqual(await previewWorkflowOverlay('app', `${draft}steps:\n  first: {findings: fix}\n`, service), refused('Use findings: comments or findings: fail. This workflow has no Fix step.', 4, 11));
  const saved = await saveWorkflowOverlay('app', draft, sha(STARTER), service);
  assert.deepEqual([saved.sha256, await textOf(root, 'app')], [sha(draft), draft]);
});

test('a judge beside the factory\'s steps or in the planning is refused at its findings, with what to write instead', async () => {
  const { root } = await settings('mixed-judge');
  for (const [after, instead] of [['implement', 'sends the comments to a Fix'], ['task_check', 'adds the comments to the findings of the plan check']] as const) {
    const text = `schema_version: 1
extends: classic
insert_after:
  - after: ${after}
    step:
      id: judge
      executor: claude
      action: skill
      skills: [tdd]
      findings: fail
`;
    await assert.rejects(loadWorkflow('app', root, undefined, { text }), (error: unknown) => String(error).includes(
      `workflows/app.yaml:10:7: insert_after.0.step.findings: findings: fail stands only before implement and in a workflow that has the workspace's own steps alone. Here use findings: fix, which ${instead}.`,
    ), after);
  }
});
