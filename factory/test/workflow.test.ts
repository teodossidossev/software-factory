// Workflow files (src/workflow.ts, src/workflow-graph.ts, src/workflow-schema.ts) and sf workflow
// validate (src/workflow-cli.ts): the classic template pinned (tree, settings, caps), the JSON
// Schema file pinned to the runtime schema byte for byte, the overlay merge (fallback, whole
// replacement, isolation, null clears, protected fields, toggles, inserts and their order), the
// safe YAML read, the binding, effort, graph and resume checks with the file, line, column and
// field each diagnostic cites, and the built CLI run from a temporary folder with its own settings
// folder: help, exact YAML, diagnostics, registry errors and exit codes 0, 1 and 2. Then a Task's
// workflow and overrides (src/task-workflow.ts: selection, grammar, limits, precedence, the checks
// at the Task's layer), the quality floor (src/workflow-quality.ts: joins, jumps, predicates,
// removal at either patch layer, replacement reviewers) and the workflow snapshot
// (src/workflow-snapshot.ts: reviewer flags, required checks, gaps, fingerprints, canonical bytes).
// And the template's planning: classic's ten stages, their checks, the printed order (right before
// flow), the overlay's refusal, its absence from the snapshot and its projection for the page. And
// the Design review's step: when the evaluator skips it and when it reaches it. And a workspace's own
// step after Implement (the action skill): its transition, its refusals, its place on the Workflow page
// and in the snapshot, its skills' way to the job.
// And the form of the merge request (title and template of the step with the handler mr_text): whose
// value counts, its bounds, its refusal on any other step, its place in the snapshot and on the page.
// Last, the template's landing, the stages after the job,
// and a workspace's messages after the merge in it (the action message): where they load, each refusal at
// its line, their absence from the snapshot and the warning of a name without an address.
// And the workflows that a workspace writes itself (workflows/<workspace>/<id>.yaml): what the short
// file leaves out, each refusal at its line, unsafe files, sf workflow validate and the page's data.
// And what a workflow says of itself (description): its limits, where it shows, its absence from the snapshot.
// Last, the own files that hold only differences from a template or the shared settings: which layer
// has the last word, what each refusal names, their claim and the documents and warnings of the command.
// And the workspace's own steps before Implement (insert_before): the same of them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import fs, { appendFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { socketCommand } from '../src/commands.js';
import { type Config, loadConfig, settingSources } from '../src/config.js';
import { NOT_SHOWN, projectWorkflowFile, projectWorkflowView, readWorkflowView, workflowCheckSettings, type WorkflowViewConfig, type WorkflowViewSelection } from '../src/dashboard-workflow.js';
import { loadEnvFile } from '../src/env-file.js';
import type { SkillList } from '../src/planning-skills.js';
import type { Workspace, WorkspaceEntry } from '../src/registry.js';
import { TASK_POINTS } from '../src/jobs.js';
import { revisionCodexSettings, revisionPolicy, revisionStance, sourcedRevisionPolicy } from '../src/plan-revision-settings.js';
import { DEFAULT_TASK_CHECK_POLICY, policyOf, resolveTaskCheckPolicy, rulesBudget } from '../src/task-check-settings.js';
import { CHECK_NEED_MAX_SCOPE, CHECK_NEED_MAX_WORDS, type TaskReview, taskWriteFiles } from '../src/task-file.js';
import { evaluateSequential } from '../src/workflow-evaluator.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { codexReads } from '../src/workflow-agent.js';
import { ownSequence, place } from '../src/workflow-graph.js';
import { ownWarnings, questionLine } from '../src/workflow-own.js';
import { buildWorkflow, type BuiltWorkflow, formatDiagnostic, loadWorkflow, validateEffectiveWorkflow, WorkflowError, workflowYaml } from '../src/workflow.js';
import { changeWorkflowText } from '../src/workflow-edit.js';
import { type FloorReport, validateQualityFloor } from '../src/workflow-quality.js';
import { NO_TEST_COMMAND_WARNING, noAddressWarning } from '../src/workflow-warnings.js';
import { approvalMode, type Group, isGroup, LIMIT_NAMES, PATCH_FIELDS, planningSource, SAVED_LIMIT_NAMES, type Step, technicalRetries, type Template, workflowJsonSchema } from '../src/workflow-schema.js';
import { readPlanningSource } from '../src/planning-source.js';
import { claimLimits, parseSnapshot, prepareWorkflowSnapshot, readWorkflowSnapshot, resolveLimits, type SnapshotClaim, workflowSnapshotBytes, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { E2E_FIX_ROUNDS } from '../src/e2e-command.js';
import { TEST_FIX_ROUNDS } from '../src/test-command.js';
import { STOCK_EDGES } from '../src/execution/workflow-dispatch-adapters.js';
import { Redactor, WITHHELD_LINE } from '../src/redact.js';
import { saveRegistry } from '../src/registry.js';
import { DEFAULT_ROLES } from '../src/skill-roles.js';
import { jobSkills, stepLists, turnSkills } from '../src/skills.js';
import { call, newEnv, newRepo, putTask, reviewScript, script, serve, stop, waitFor } from './support/harness.js';

// The quality floor's refusal of a file that takes the workspace's check out of the way.
const NO_CHECK = 'Every route to a delivery step must run the workspace\'s check, and one does not: the step tests must run test_command of workspaces.json, not a command of a workflow file, and no condition may skip it.';
// The loader's message for a model ID of another form.
const MODEL_FORM = String.raw`Must match ^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[[A-Za-z0-9._-]+\])?$.`;

// What the classic template says of itself.
const CLASSIC_LINE = 'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.';

// The tests run from dist/test: the package is two levels up, the built CLI in dist/src.
const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

let temp: string;
let counter = 0;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-workflow-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// A fresh settings folder with the workspace's overlay when text is given.
async function settings(text?: string, workspace = 'demo'): Promise<string> {
  const root = join(temp, `config-${counter++}`);
  await mkdir(join(root, 'workflows'), { recursive: true });
  if (text !== undefined) {
    await writeFile(join(root, 'workflows', `${workspace}.yaml`), text);
  }
  return root;
}

// The diagnostics a failing call throws, formatted.
async function failure(run: () => unknown): Promise<string[]> {
  try {
    await run();
  } catch (error) {
    if (error instanceof WorkflowError) {
      return error.diagnostics.map(formatDiagnostic);
    }
    throw error;
  }
  return assert.fail('expected a WorkflowError');
}

// The line:column of the occurrence-th needle in text, one-based.
function at(text: string, needle: string, occurrence = 1): string {
  let index = -1;
  for (let seen = 0; seen < occurrence; seen += 1) {
    index = text.indexOf(needle, index + 1);
    assert.notEqual(index, -1, `${needle} #${occurrence} not in the text`);
  }
  const before = text.slice(0, index).split('\n');
  return `${before.length}:${before.at(-1)!.length + 1}`;
}

// A small template for the graph checks: its flow's children and its transitions, one flow-style
// line each.
function mini(children: string[], transitions: string[] = []): string {
  return [
    'schema_version: 1',
    'id: mini',
    'facts: [ready]',
    'bindings:',
    '  executors:',
    '    claude: {kind: agent, handler: claude}',
    '    codex: {kind: agent, handler: codex}',
    '    other: {kind: agent, handler: gemini}',
    '    sh: {kind: command, handler: command}',
    '    bot: {kind: builtin, handler: builtin}',
    '  actions:',
    '    think: {executor: claude, handler: think}',
    '    gate: {executor: codex, handler: gate}',
    '    guess: {executor: other, handler: guess}',
    '    run: {executor: sh, handler: shell}',
    '    tidy: {executor: bot, handler: tidy, settings: {mode: SF_MODE}}',
    '  commands:',
    '    check: {shell: npm test, credentials: {TOKEN: {env: SF_TOKEN}}}',
    'limits: {iterations: 3, cost_usd: 1.5, codex_tokens: null}',
    'flow:',
    '  id: root',
    '  kind: sequential',
    '  children:',
    ...children.map((child) => `    ${child}`),
    ...(transitions.length > 0 ? ['transitions:', ...transitions.map((transition) => `  - ${transition}`)] : []),
    '',
  ].join('\n');
}

const A = '- {id: a, executor: claude, action: think, session: fresh}';
const B = '- {id: b, executor: claude, action: think}';

test('classic: the tree in order, every step\'s fields, the parallel joins filled in', async () => {
  const { workflow, template, overlay } = await loadWorkflow('demo', await settings());
  assert.equal(template, 'classic.yaml');
  assert.equal(overlay, undefined);
  assert.equal(workflow.schema_version, 1);
  assert.equal(workflow.id, 'classic');
  const when = (fact: string, equals = true): { fact: string; equals: boolean } => ({ fact, equals });
  // The factory's own lists of skills, the same for the Implementer's three steps.
  const [skills, method] = [['implement', 'tdd', 'code-review', 'grilling'], ['code-review']];
  assert.deepEqual(workflow.flow, {
    id: 'job', kind: 'sequential', children: [
      { id: 'implement', executor: 'claude', action: 'implement', model: null, skills, session: 'fresh' },
      { id: 'fix', executor: 'claude', action: 'fix', model: null, skills, when: when('fix_due'), session: { resume: 'implement' } },
      {
        id: 'review_round', kind: 'parallel', join: 'all_pass', children: [
          { id: 'claude_review', executor: 'claude', action: 'claude_review', model: null, effort: null, skills: method, when: when('claude_review_eligible'), session: 'fresh', optional: true, floor: 'review' },
          { id: 'codex_gate', executor: 'codex', action: 'codex_gate', model: null, effort: null, timeout_ms: null, skills: method, when: when('gate_eligible'), optional: true, floor: 'review' },
        ],
      },
      { id: 'review_stop', executor: 'human', action: 'review_stop', when: when('review_enabled', false) },
      { id: 'clean', executor: 'builtin', action: 'clean' },
      { id: 'simplify', executor: 'claude', action: 'simplify', model: null, effort: null, when: when('simplify_due'), session: 'fresh', optional: true },
      {
        id: 'delivery', kind: 'sequential', children: [
          {
            id: 'mr_prep', kind: 'parallel', join: 'all_pass', children: [
              { id: 'tests', executor: 'command', action: 'tests', timeout_ms: null, floor: 'tests', command: 'tests', lock: null, ports: [] },
              { id: 'e2e', executor: 'command', action: 'e2e', timeout_ms: null, when: when('e2e_configured'), floor: 'e2e', command: 'e2e', lock: null, ports: [] },
            ],
          },
          // After the checks, before the MR text: the dashboard screenshots, only where the iteration changes the dashboard.
          { id: 'dashboard_screenshots', executor: 'builtin', action: 'dashboard_screenshots', when: when('dashboard_screenshots_required') },
          { id: 'mr_text', executor: 'claude', action: 'mr_text', model: null, skills, session: { resume: 'implement' } },
          { id: 'last_review', executor: 'claude', action: 'last_review', model: null, effort: null, timeout_ms: 600_000, when: when('last_review_configured'), session: 'fresh', optional: true, floor: 'review' },
          { id: 'evidence', executor: 'builtin', action: 'evidence', floor: 'evidence' },
          // Off, and without a floor: a fresh judgment of the Task's design principles, after the evidence.
          { id: 'design_review', executor: 'claude', action: 'design_review', model: null, effort: null, timeout_ms: 600_000, when: when('design_review_due'), session: 'fresh', optional: true, enabled: false },
        ],
      },
      // Between delivery and the commit: the last review's triage, under its fact (inactive without a last_review_comments binding).
      { id: 'last_review_triage', executor: 'builtin', action: 'last_review_triage', when: when('last_review_triage_due') },
      { id: 'commit', executor: 'builtin', action: 'commit' },
      { id: 'handover', executor: 'builtin', action: 'handover', when: when('handover_due'), optional: true },
    ],
  });
  assert.deepEqual(workflow.facts, [
    'fix_due', 'claude_review_eligible', 'gate_eligible', 'review_enabled', 'simplify_due', 'tests_configured', 'e2e_configured', 'last_review_configured', 'handover_due',
    'dashboard_screenshots_required', 'last_review_triage_due', 'design_review_due',
    'command_accept', 'command_simplify', 'command_retry', 'command_say', 'gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit',
    'simplify_offered', 'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable', 'escalated', 'mr_conflict', 'owns_implement', 'owns_fix',
  ]);
});

test('classic: the Workflow page draws the dashboard screenshots after the checks and before the MR text, a builtin step under its fact, in the factory\'s own workspace alone', async () => {
  const own = await loadWorkflow('software-factory', await settings());
  const projection = projectWorkflowView('software-factory', own, ENTRY, VIEW_CONFIG);
  const delivery = projection.nodes.filter((node) => node.parent === 'delivery').map((node) => node.id);
  assert.deepEqual(delivery, ['mr_prep', 'dashboard_screenshots', 'mr_text', 'last_review', 'evidence', 'design_review']);
  const design = projection.nodes.find((node) => node.id === 'design_review');
  assert.ok(design !== undefined && design.type === 'step');
  assert.deepEqual([design.executor, design.executor_kind, design.action, design.when, design.session, design.timeout_ms, design.optional, design.enabled, design.floor],
    ['claude', 'agent', 'design_review', 'design_review_due = true', 'fresh', 600_000, true, false, null]);
  assert.deepEqual([design.model_from, design.effort_from], ['setting', 'setting']);
  assert.deepEqual(projection.nodes.filter((node) => node.parent === 'mr_prep').map((node) => node.id), ['tests', 'e2e']);
  const step = projection.nodes.find((node) => node.id === 'dashboard_screenshots');
  assert.ok(step !== undefined && step.type === 'step');
  assert.deepEqual([step.executor, step.executor_kind, step.action, step.optional, step.enabled, step.floor], ['builtin', 'builtin', 'dashboard_screenshots', false, true, null]);
  assert.match(step.when ?? '', /dashboard_screenshots_required/);
  const mrText = projection.nodes.find((node) => node.id === 'mr_text');
  assert.ok(mrText !== undefined && mrText.type === 'step');
  assert.deepEqual(mrText.session, { resume: 'implement' });
  assert.ok(projection.settings.some(({ name }) => name === 'SF_DASHBOARD_CHROME'));

  // Where the capture cannot run, the answer is the same without the step: in another workspace, and in
  // the factory's own when it is registered as a product.
  const product = projectWorkflowView('software-factory', own, { ...ENTRY, product: true }, VIEW_CONFIG);
  const demo = projectWorkflowView('demo', await loadWorkflow('demo', await settings()), ENTRY, VIEW_CONFIG);
  for (const view of [product, demo]) {
    assert.deepEqual(view.nodes, projection.nodes.filter((node) => node.id !== 'dashboard_screenshots'), view.workspace);
    assert.deepEqual(view.nodes.filter((node) => node.parent === 'delivery').map((node) => node.id), ['mr_prep', 'mr_text', 'last_review', 'evidence', 'design_review'], view.workspace);
    assert.ok(!view.yaml.includes('dashboard_screenshots'), view.workspace);
    assert.deepEqual(Object.keys(view.lines), Object.keys(projection.lines).filter((id) => id !== 'dashboard_screenshots'), view.workspace);
    assert.deepEqual(view.settings, projection.settings.filter(({ name }) => name !== 'SF_DASHBOARD_CHROME'), view.workspace);
  }
  const { nodes: _nodes, yaml, lines: _lines, settings: _settings, ...rest } = projection;
  const { nodes: _productNodes, yaml: productYaml, lines: _productLines, settings: _productSettings, ...productRest } = product;
  assert.deepEqual(productRest, rest);
  // The YAML loses the step's own lines in the flow and its action's among the bindings, no other.
  const text = yaml.split('\n');
  const { start, end } = projection.lines.dashboard_screenshots!;
  const binding = text.indexOf('    dashboard_screenshots:');
  assert.deepEqual(text.slice(binding, binding + 3).map((line) => line.trim()), ['dashboard_screenshots:', 'executor: builtin', 'handler: dashboard_screenshots']);
  assert.equal(productYaml, text.filter((_line, index) => !(index >= start - 1 && index < end) && !(index >= binding && index < binding + 3)).join('\n'));

  // The step is known by its action's handler, whatever the two are called; a setting that another
  // action reads as well stays.
  const { workflow } = own;
  const { dashboard_screenshots: capture, ...actions } = workflow.bindings.actions!;
  const renamed = structuredClone(workflow.flow) as Group;
  const placed = (renamed.children.find((node) => node.id === 'delivery') as Group).children[1] as Step;
  placed.id = 'pictures';
  placed.action = 'shoot';
  const reading = { ...workflow, flow: renamed, bindings: { ...workflow.bindings, actions: { ...actions, shoot: capture!, evidence: { ...actions.evidence!, settings: { chrome: 'SF_DASHBOARD_CHROME' } } } } } as Template;
  const elsewhere = projectWorkflowView('demo', { workflow: reading, template: 'classic.yaml', layers: () => [] }, ENTRY, VIEW_CONFIG);
  assert.ok(!elsewhere.nodes.some((node) => node.id === 'pictures') && !Object.hasOwn(elsewhere.lines, 'pictures') && !/pictures|shoot|dashboard_screenshots/.test(elsewhere.yaml));
  assert.ok(elsewhere.settings.some(({ name }) => name === 'SF_DASHBOARD_CHROME'));

  // The steps behind it keep their places in the files: a value still names the one that sets it, and
  // its choice what the file under that one gives.
  const mrModel = async (root: string) => {
    const view = projectWorkflowView('demo', await loadWorkflow('demo', root), ENTRY, VIEW_CONFIG);
    const shown = view.nodes.find((node) => node.id === 'mr_text');
    assert.ok(shown?.type === 'step');
    const { own: stated, below } = view.choices!['steps.mr_text.model']!;
    return [shown.model, shown.model_in, stated, below];
  };
  const file = (base: string, model: string): string => `schema_version: 1\nextends: ${base}\nsteps:\n  mr_text: {model: ${model}}\n`;
  assert.deepEqual(await mrModel(await settings(file('classic', 'opus'))), ['opus', 'overlay', true, { value: null, from: 'default', setting: 'SF_MODEL' }]);
  assert.deepEqual(await mrModel(await sharing(file('classic', 'sonnet'), file('shared', 'opus'))), ['opus', 'overlay', true, { value: 'sonnet', from: 'shared', setting: null }]);
});

test('classic: executors, actions with their settings by source name, commands, null limits and the capped transitions', async () => {
  const { workflow } = await loadWorkflow('demo', await settings());
  assert.deepEqual(workflow.bindings.executors, {
    claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, command: { kind: 'command', handler: 'command' },
    builtin: { kind: 'builtin', handler: 'builtin' }, human: { kind: 'human', handler: 'human' },
  });
  const implementer = { model: 'SF_MODEL', max_turns: 'SF_MAX_TURNS', turn_limit_continues: 'SF_TURN_LIMIT_CONTINUES' };
  const reviewer = { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT', max_turns: 'SF_REVIEW_MAX_TURNS' };
  assert.deepEqual(workflow.bindings.actions, {
    implement: { executor: 'claude', handler: 'implement', settings: implementer },
    fix: { executor: 'claude', handler: 'fix', settings: { ...implementer, session: 'SF_FIX_SESSION' } },
    claude_review: { executor: 'claude', handler: 'claude_review', settings: reviewer },
    codex_gate: {
      executor: 'codex', handler: 'codex_gate',
      settings: { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT', timeout_ms: 'SF_GATE_TIMEOUT_MS', tokens_per_2000_changed_lines: 'SF_GATE_MAX_TOKENS', joint_stalled_rounds: 'SF_GATE_MAX_ROUNDS' },
    },
    review_stop: { executor: 'human', handler: 'review_stop' },
    clean: { executor: 'builtin', handler: 'clean' },
    simplify: { executor: 'claude', handler: 'simplify', settings: reviewer },
    tests: { executor: 'command', handler: 'tests', settings: { timeout_ms: 'SF_TEST_TIMEOUT_MS', lane: 'SF_TEST_LANE', merged: 'test_merged' } },
    e2e: { executor: 'command', handler: 'e2e', settings: { timeout_ms: 'SF_E2E_TIMEOUT_MS', ports: 'e2e_ports' } },
    dashboard_screenshots: { executor: 'builtin', handler: 'dashboard_screenshots', settings: { chrome: 'SF_DASHBOARD_CHROME' } },
    mr_text: { executor: 'claude', handler: 'mr_text', settings: implementer },
    last_review: { executor: 'claude', handler: 'last_review', settings: { ...reviewer, skill: 'last_review_skill' } },
    skill: { executor: 'claude', handler: 'skill', settings: reviewer },
    message: { executor: 'builtin', handler: 'message' },
    evidence: { executor: 'builtin', handler: 'evidence' },
    design_review: { executor: 'claude', handler: 'design_review', settings: reviewer },
    last_review_triage: { executor: 'builtin', handler: 'last_review_triage' },
    commit: { executor: 'builtin', handler: 'commit' },
    handover: { executor: 'builtin', handler: 'handover', settings: { mode: 'handoff', default_mode: 'SF_HANDOFF' } },
  });
  // The classic template binds no decision: the triage stays inactive (its fact false) by default.
  assert.equal(workflow.bindings.decisions, undefined);
  assert.deepEqual(workflow.bindings.commands, { tests: { setting: 'test_command' }, e2e: { setting: 'e2e_command' } });
  assert.deepEqual({ iterations: workflow.limits.iterations, cost_usd: workflow.limits.cost_usd, codex_tokens: workflow.limits.codex_tokens }, { iterations: null, cost_usd: null, codex_tokens: null });
  // The capped edges and the simplification's failure, then the code's table of command edges.
  assert.deepEqual(workflow.transitions, [
    { id: 'review_fix', from: { node: 'review_round', status: 'findings' }, to: 'fix', cap: { setting: 'SF_MAX_ITERATIONS' } },
    { id: 'simplify_failed', from: { node: 'simplify', status: 'fail' }, to: 'delivery' },
    { id: 'tests_fix', from: { node: 'tests', status: 'fail' }, to: 'fix', cap: TEST_FIX_ROUNDS },
    { id: 'e2e_fix', from: { node: 'e2e', status: 'fail' }, to: 'fix', cap: E2E_FIX_ROUNDS },
    // One triage Fix per job, then a fresh delivery and last review.
    { id: 'last_review_triage_fix', from: { node: 'last_review_triage', status: 'findings' }, to: 'fix', cap: 1 },
    ...STOCK_EDGES,
  ]);
  assert.deepEqual([TEST_FIX_ROUNDS, E2E_FIX_ROUNDS], [2, 2]);
});

test('the JSON Schema file is the runtime schema\'s, byte for byte: Draft 2020-12, its $id, an anyOf of template, overlay and a workspace\'s own workflow', async () => {
  const schema = workflowJsonSchema();
  const file = await readFile(join(PACKAGE, 'workflows', 'workflow-v1.schema.json'), 'utf8');
  assert.equal(file, `${JSON.stringify(schema, null, 2)}\n`, 'workflows/workflow-v1.schema.json is stale: npm run workflow-schema');
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'urn:software-factory:workflow:v1');
  const options = schema.anyOf as { required: string[]; properties: Record<string, { required?: string[] }> }[];
  assert.equal(options.length, 3);
  assert.deepEqual(options[0]!.required, ['schema_version', 'id', 'bindings', 'limits', 'flow']);
  assert.deepEqual(options[1]!.required, ['schema_version', 'extends']);
  // The third form: no stages, and neither the bindings nor a core limit nor a step's executor is asked for.
  assert.deepEqual(options[2]!.required, ['schema_version', 'id', 'flow']);
  assert.deepEqual(Object.keys(options[0]!.properties).filter((field) => !Object.hasOwn(options[2]!.properties, field)), ['planning', 'landing']);
  assert.deepEqual([options[0]!.properties.limits!.required, options[2]!.properties.limits!.required], [['iterations', 'cost_usd', 'codex_tokens'], undefined]);
  const steps = ['node', 'own_node'].map((name) => (schema.$defs as Record<string, { oneOf: { required?: string[] }[] }>)[name]!.oneOf.at(-1)!.required);
  assert.deepEqual(steps, [['id', 'executor', 'action'], ['id', 'action']]);
  // Facts and every ports list refuse repeats, as the runtime schema does.
  const template = options[0] as unknown as { properties: { facts: { uniqueItems?: boolean } } };
  assert.equal(template.properties.facts.uniqueItems, true);
  const portsLists: unknown[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'ports' && (child as { type?: unknown }).type === 'array') {
          portsLists.push(child);
        }
        walk(child);
      }
    }
  };
  walk(schema);
  assert.equal(portsLists.length, 5, 'a template step\'s, a patch\'s, the two inserted steps\' and an own workflow\'s step\'s ports');
  for (const ports of portsLists) {
    assert.equal((ports as { uniqueItems?: boolean }).uniqueItems, true);
  }
});

test('without a workflows folder or without the workspace\'s file the workspace runs classic', async () => {
  const noFolder = join(temp, 'no-folder');
  await mkdir(noFolder, { recursive: true });
  const classic = await loadWorkflow('demo', await settings());
  assert.deepEqual((await loadWorkflow('demo', noFolder)).workflow, classic.workflow);
  assert.deepEqual((await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\n', 'other'))).workflow, classic.workflow);
});

test('an overlay with nothing to change gives classic, and names its file', async () => {
  const loaded = await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\n'));
  assert.equal(loaded.overlay, 'workflows/demo.yaml');
  assert.deepEqual(loaded.workflow, (await loadWorkflow('demo', await settings())).workflow);
});

test('a binding entry is replaced whole: a template command\'s credentials and setting are dropped, a new name is added', async () => {
  const text = mini([A, '- {id: t, executor: sh, action: run, command: check, lock: null, ports: [8080, 8081]}']);
  assert.deepEqual(buildWorkflow('mini', text).workflow.bindings.commands, { check: { shell: 'npm test', credentials: { TOKEN: { env: 'SF_TOKEN' } } } });
  const overlay = 'schema_version: 1\nextends: mini\nbindings:\n  commands:\n    check: {setting: test_command}\n    lint: {shell: npm run lint}\n  actions:\n    tidy: {executor: bot, handler: sweep}\n';
  const { workflow } = buildWorkflow('mini', text, { workspace: 'demo', text: overlay });
  assert.deepEqual(workflow.bindings.commands, { check: { setting: 'test_command' }, lint: { shell: 'npm run lint' } });
  assert.deepEqual(workflow.bindings.actions!.tidy, { executor: 'bot', handler: 'sweep' });
  const classic = await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nbindings:\n  commands:\n    tests: {shell: npm test, credentials: {NPM_TOKEN: {env: SF_NPM_TOKEN}}}\n'));
  assert.deepEqual(classic.workflow.bindings.commands!.tests, { shell: 'npm test', credentials: { NPM_TOKEN: { env: 'SF_NPM_TOKEN' } } });
});

test('isolation: one workspace\'s overlay never reaches another\'s workflow or classic, nor does a change to a returned workflow', async () => {
  const first = await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nsteps:\n  implement: {model: opus}\n'));
  assert.equal((first.workflow.flow.children[0] as { model: string }).model, 'opus');
  (first.workflow.flow.children as unknown[]).length = 0;
  first.workflow.bindings.executors!.claude!.handler = 'changed';
  const second = await loadWorkflow('other', await settings('schema_version: 1\nextends: classic\nsteps:\n  fix: {model: sonnet}\n', 'other'));
  assert.equal((second.workflow.flow.children[0] as { model: unknown }).model, null);
  assert.equal((second.workflow.flow.children[1] as { model: unknown }).model, 'sonnet');
  assert.equal(second.workflow.bindings.executors!.claude!.handler, 'claude');
  const classic = await loadWorkflow('demo', await settings());
  assert.equal(classic.workflow.flow.children.length, 10);
  assert.equal((classic.workflow.flow.children[1] as { model: unknown }).model, null);
});

test('null clears a nullable field, a field is replaced whole, and null on any other field is refused at its line', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nsteps:\n  last_review:\n    timeout_ms: null\n    model: opus\n    when: {not: {fact: fix_due, equals: true}}\n  tests:\n    lock: e2e\n    ports: [9000]\n';
  const { workflow } = await loadWorkflow('demo', await settings(overlay));
  const delivery = workflow.flow.children[6] as unknown as { children: [{ children: Record<string, unknown>[] }, ...Record<string, unknown>[]] };
  const lastReview = (delivery.children as Record<string, unknown>[]).find((child) => child.id === 'last_review')!;
  assert.equal(lastReview.timeout_ms, null);
  assert.equal(lastReview.model, 'opus');
  assert.deepEqual(lastReview.when, { not: { fact: 'fix_due', equals: true } });
  assert.equal(delivery.children[0].children[0]!.lock, 'e2e');
  assert.deepEqual(delivery.children[0].children[0]!.ports, [9000]);
  const refused = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    escalate: null\n    principles: null\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'escalate')}: steps.implement.escalate: Expected boolean.`,
    `workflows/demo.yaml:${at(refused, 'principles')}: steps.implement.principles: Expected array.`,
  ]);
});

test('protected fields: optional, floor, id and kind cannot be patched; a patch names a template step, never a group or an insert', async () => {
  const fields = 'schema_version: 1\nextends: classic\nsteps:\n  tests:\n    floor: review\n    optional: true\n    id: other\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(fields))), [
    `workflows/demo.yaml:${at(fields, 'floor')}: steps.tests.floor: Unknown field.`,
    `workflows/demo.yaml:${at(fields, 'optional')}: steps.tests.optional: Unknown field.`,
    `workflows/demo.yaml:${at(fields, 'id:')}: steps.tests.id: Unknown field.`,
  ]);
  const names = 'schema_version: 1\nextends: classic\nsteps:\n  review_round: {model: x}\n  nothing: {model: x}\n  extra: {model: x}\ninsert_after:\n  - after: clean\n    step: {id: extra, executor: builtin, action: clean}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(names))), [
    `workflows/demo.yaml:${at(names, 'review_round')}: steps.review_round: Only steps can be patched, not groups.`,
    `workflows/demo.yaml:${at(names, 'nothing')}: steps.nothing: Unknown template step.`,
    `workflows/demo.yaml:${at(names, 'extra')}: steps.extra: Unknown template step.`,
  ]);
});

test('toggles: an optional step can be turned off and on again; a required one cannot be turned off, cited at the overlay\'s field', async () => {
  const off = await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {enabled: false}\n  simplify: {enabled: true}\n'));
  const round = off.workflow.flow.children[2] as { children: Record<string, unknown>[] };
  assert.equal(round.children[1]!.enabled, false);
  assert.equal((off.workflow.flow.children[5] as Record<string, unknown>).enabled, true);
  const required = 'schema_version: 1\nextends: classic\nsteps:\n  tests:\n    enabled: false\n  commit:\n    enabled: false\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(required))), [
    `workflows/demo.yaml:${at(required, 'enabled', 1)}: steps.tests.enabled: Only an optional step can be disabled.`,
    `workflows/demo.yaml:${at(required, 'enabled', 2)}: steps.commit.enabled: Only an optional step can be disabled.`,
  ]);
});

test('an inserted step may declare an empty skills list, and can be off only with its own optional: true', async () => {
  const ok = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: lint, executor: builtin, action: clean, skills: [], optional: true, enabled: false}\n';
  const { workflow } = await loadWorkflow('demo', await settings(ok));
  assert.deepEqual(workflow.flow.children[5], { id: 'lint', executor: 'builtin', action: 'clean', skills: [], optional: true, enabled: false });
  const refused = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: lint, executor: builtin, action: clean, skills: [], enabled: false}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'enabled')}: insert_after.0.step.enabled: Only an optional step can be disabled.`,
  ]);
});

test('insert order: after the same anchor in declaration order, each insert followed at once by those anchored on it; anchors are earlier steps of sequential groups', async () => {
  const step = (id: string): string => `{id: ${id}, executor: builtin, action: clean}`;
  const text = `schema_version: 1\nextends: classic\ninsert_after:\n  - {after: clean, step: ${step('s1')}}\n  - {after: s1, step: ${step('s2')}}\n  - {after: clean, step: ${step('s3')}}\n  - {after: s2, step: ${step('s4')}}\n  - {after: last_review, step: ${step('s5')}}\n  - {after: handover, step: ${step('s6')}}\n`;
  const { workflow } = await loadWorkflow('demo', await settings(text));
  assert.deepEqual(workflow.flow.children.map((child) => child.id), ['implement', 'fix', 'review_round', 'review_stop', 'clean', 's1', 's2', 's4', 's3', 'simplify', 'delivery', 'last_review_triage', 'commit', 'handover', 's6']);
  assert.deepEqual((workflow.flow.children[10] as { children: { id: string }[] }).children.map((child) => child.id), ['mr_prep', 'dashboard_screenshots', 'mr_text', 'last_review', 's5', 'evidence', 'design_review']);
  const anchors = `schema_version: 1\nextends: classic\ninsert_after:\n  - {after: later, step: ${step('early')}}\n  - {after: clean, step: ${step('later')}}\n  - {after: tests, step: ${step('t')}}\n  - {after: delivery, step: ${step('d')}}\n`;
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(anchors))), [
    `workflows/demo.yaml:${at(anchors, 'after: later')}: insert_after.0.after: Unknown step.`,
    `workflows/demo.yaml:${at(anchors, 'after: tests')}: insert_after.2.after: Inserts go after a step of a sequential group.`,
    `workflows/demo.yaml:${at(anchors, 'after: delivery')}: insert_after.3.after: Inserts go after a step, not a group.`,
  ]);
});

test('unsafe YAML is refused at its line: duplicate keys, aliases, merge keys, custom tags, keys that are not strings, non-finite numbers, two documents, YAML 1.1', async () => {
  const alias = 'schema_version: 1\nextends: &x classic\nsteps:\n  implement: {model: *x}\n';
  const merge = 'schema_version: 1\nextends: classic\nbase: &b {model: x}\nsteps:\n  implement:\n    <<: *b\n';
  const tag = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: !secret x}\n';
  const binary = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {model: !!binary aGk=}\n';
  const infinite = 'schema_version: 1\nextends: classic\nsteps:\n  last_review: {timeout_ms: .inf}\n';
  const cases: [string, string[]][] = [
    ['schema_version: 1\nextends: classic\nextends: classic\n', ['workflows/demo.yaml:3:1: (root): Duplicate key.']],
    [alias, [`workflows/demo.yaml:${at(alias, 'model: *x')}: steps.implement.model: Aliases are not allowed.`]],
    [merge, [`workflows/demo.yaml:${at(merge, '<<')}: steps.implement.<<: Merge keys are not allowed.`]],
    [tag, [`workflows/demo.yaml:${at(tag, 'model: !secret')}: steps.implement.model: Custom tags are not allowed.`]],
    [binary, [`workflows/demo.yaml:${at(binary, 'model: !!binary')}: steps.implement.model: Custom tags are not allowed.`]],
    ['schema_version: 1\nextends: classic\nsteps: [&a x, *a]\n', [`workflows/demo.yaml:${at('schema_version: 1\nextends: classic\nsteps: [&a x, *a]\n', '*a')}: steps.1: Aliases are not allowed.`]],
    ['schema_version: 1\nextends: classic\n1: x\n', ['workflows/demo.yaml:3:1: (root): Keys must be strings.']],
    ['schema_version: 1\nextends: classic\n? [a]\n: x\n', ['workflows/demo.yaml:3:3: (root): Keys must be strings.']],
    [infinite, [`workflows/demo.yaml:${at(infinite, 'timeout_ms')}: steps.last_review.timeout_ms: Numbers must be finite.`]],
    ['schema_version: 1\nextends: classic\n---\nschema_version: 1\n', ['workflows/demo.yaml:3:1: (root): Only one YAML document is allowed.']],
    ['%YAML 1.1\n---\nschema_version: 1\nextends: classic\n', ['workflows/demo.yaml: (root): Only YAML 1.2 is accepted.']],
  ];
  for (const [text, expected] of cases) {
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), expected, text);
  }
});

test('a diagnostic never quotes the supplied value', async () => {
  const text = 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: sk-live-SECRET}\n  implement: {timeout_ms: sk-live-SECRET}\n';
  const lines = await failure(async () => loadWorkflow('demo', await settings(text)));
  assert.equal(lines.length, 1);
  assert.ok(lines.every((line) => !line.includes('SECRET')), lines.join('\n'));
  assert.deepEqual(lines, [`workflows/demo.yaml:${at(text, 'timeout_ms')}: steps.implement.timeout_ms: Expected number.`]);
});

test('incompatible bindings: an action of another executor, unknown executors and commands, command fields on other kinds, effort on non-agents', () => {
  const steps = [
    '- {id: a, executor: claude, action: gate}',
    '- {id: b, executor: nobody, action: think}',
    '- {id: c, executor: sh, action: run}',
    '- {id: d, executor: sh, action: run, command: nothing, lock: null, ports: []}',
    '- {id: e, executor: bot, action: tidy, command: check, lock: x, ports: [1], effort: high, escalate: true}',
    '- {id: f, executor: bot, action: missing}',
  ];
  const text = mini(steps);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', text)), [
    `mini.yaml:${at(text, 'action: gate')}: flow.children.0.action: The action is bound to another executor.`,
    `mini.yaml:${at(text, 'executor: nobody')}: flow.children.1.executor: Unknown executor.`,
    `mini.yaml:${at(text, '{id: c')}: flow.children.2.command: A command step requires command.`,
    `mini.yaml:${at(text, '{id: c')}: flow.children.2.lock: A command step requires lock.`,
    `mini.yaml:${at(text, '{id: c')}: flow.children.2.ports: A command step requires ports.`,
    `mini.yaml:${at(text, 'command: nothing')}: flow.children.3.command: Unknown command.`,
    `mini.yaml:${at(text, 'command: check')}: flow.children.4.command: Only a command step takes command.`,
    `mini.yaml:${at(text, 'lock: x')}: flow.children.4.lock: Only a command step takes lock.`,
    `mini.yaml:${at(text, 'ports: [1]')}: flow.children.4.ports: Only a command step takes ports.`,
    `mini.yaml:${at(text, 'effort: high')}: flow.children.4.effort: Only an agent step takes an effort.`,
    `mini.yaml:${at(text, 'escalate: true')}: flow.children.4.escalate: Only an agent step escalates.`,
    `mini.yaml:${at(text, 'action: missing')}: flow.children.5.action: Unknown action.`,
  ]);
  const bound = mini([A]).replace('tidy: {executor: bot, handler: tidy, settings: {mode: SF_MODE}}', 'tidy: {executor: bot, handler: tidy, settings: {effort: SF_X}}').replace('guess: {executor: other', 'guess: {executor: ghost');
  assert.deepEqual(failureSync(() => buildWorkflow('mini', bound)), [
    `mini.yaml:${at(bound, 'executor: ghost')}: bindings.actions.guess.executor: Unknown executor.`,
    `mini.yaml:${at(bound, 'effort: SF_X')}: bindings.actions.tidy.settings.effort: Only agent actions take an effort.`,
  ]);
  const ports = mini([A, '- {id: t, executor: sh, action: run, command: check, lock: null, ports: [80, 80]}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', ports)), [`mini.yaml:${at(ports, 'ports')}: flow.children.1.ports: Ports must be distinct.`]);
});

test('an overlay\'s executor change that breaks the template\'s fields is cited at the overlay\'s executor', async () => {
  const text = 'schema_version: 1\nextends: classic\nsteps:\n  tests:\n    executor: claude\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [
    `workflows/demo.yaml:${at(text, 'executor')}: steps.tests.executor: The action is bound to another executor.`,
    `workflows/demo.yaml:${at(text, 'executor')}: steps.tests.executor: Only a command step takes command.`,
    `workflows/demo.yaml:${at(text, 'executor')}: steps.tests.executor: Only a command step takes lock.`,
    `workflows/demo.yaml:${at(text, 'executor')}: steps.tests.executor: Only a command step takes ports.`,
  ]);
});

test('an overlay\'s binding entry that breaks the template\'s steps is cited at the overlay\'s binding field', async () => {
  const action = 'schema_version: 1\nextends: classic\nbindings:\n  actions:\n    implement: {executor: codex, handler: implement}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(action))), [
    `workflows/demo.yaml:${at(action, 'executor: codex')}: bindings.actions.implement.executor: The action is bound to another executor.`,
  ]);
  const kind = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    human: {kind: command, handler: human}\n    codex: {kind: agent, handler: gemini}\nsteps:\n  codex_gate: {effort: turbo}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(kind))), [
    `workflows/demo.yaml:${at(kind, 'kind: command')}: bindings.executors.human.kind: A command step requires command.`,
    `workflows/demo.yaml:${at(kind, 'kind: command')}: bindings.executors.human.kind: A command step requires lock.`,
    `workflows/demo.yaml:${at(kind, 'kind: command')}: bindings.executors.human.kind: A command step requires ports.`,
  ]);
  const ladder = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    codex: {kind: agent, handler: claude}\nsteps:\n  codex_gate: {effort: max}\n';
  assert.equal((await loadWorkflow('demo', await settings(ladder))).workflow.bindings.executors!.codex!.handler, 'claude');
  const narrowed = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    claude: {kind: agent, handler: codex}\nsteps:\n  claude_review: {effort: max}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(narrowed))), [
    `workflows/demo.yaml:${at(narrowed, 'effort: max')}: steps.claude_review.effort: Effort must be one of low, medium, high, xhigh.`,
  ]);
});

test('effort: max only for Claude, the ladder only for the Claude and Codex handlers, any non-empty effort for other agents', async () => {
  const ok = 'schema_version: 1\nextends: classic\nsteps:\n  claude_review: {effort: max}\n  codex_gate: {effort: xhigh}\n';
  const { workflow } = await loadWorkflow('demo', await settings(ok));
  assert.deepEqual((workflow.flow.children[2] as { children: { effort: string }[] }).children.map((child) => child.effort), ['max', 'xhigh']);
  const refused = 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: max}\n  implement: {effort: turbo}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'effort: turbo')}: steps.implement.effort: Effort must be one of low, medium, high, xhigh, max.`,
    `workflows/demo.yaml:${at(refused, 'effort: max')}: steps.codex_gate.effort: Effort must be one of low, medium, high, xhigh.`,
  ]);
  assert.equal(buildWorkflow('mini', mini([A, '- {id: g, executor: other, action: guess, effort: turbo, escalate: true}'])).workflow.flow.children.length, 2);
  const empty = mini([A, '- {id: g, executor: other, action: guess, effort: ""}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', empty)), [`mini.yaml:${at(empty, 'effort: ""')}: flow.children.1.effort: Must not be empty.`]);
});

test('escalate: allowed without a base effort, literal or bound; refused on the top rung and on a non-agent', async () => {
  const ok = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {escalate: true}\n  claude_review: {escalate: true, effort: xhigh}\n  codex_gate: {escalate: true}\n';
  const { workflow } = await loadWorkflow('demo', await settings(ok));
  assert.equal((workflow.flow.children[0] as { escalate: boolean }).escalate, true);
  const refused = 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate: {escalate: true, effort: xhigh}\n  clean: {escalate: true}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'escalate', 1)}: steps.codex_gate.escalate: There is no effort above this step's to escalate to.`,
    `workflows/demo.yaml:${at(refused, 'escalate', 2)}: steps.clean.escalate: Only an agent step escalates.`,
  ]);
});

test('transitions: a jump between two branches of a parallel group is refused; backward and self edges need a cap, forward ones do not', () => {
  const group = '- {id: p, kind: parallel, children: [{id: x, executor: claude, action: think}, {id: y, executor: codex, action: gate}]}';
  const sibling = mini([A, group], ['{id: jump, from: {node: x, status: fail}, to: y}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', sibling)), [`mini.yaml:${at(sibling, 'to: y')}: transitions.0.to: A transition cannot join two branches of a parallel group.`]);
  const cycles = mini([A, B, group], [
    '{id: forward, from: {node: a, status: pass}, to: p}',
    '{id: back, from: {node: b, status: fail}, to: a}',
    '{id: self, from: {node: b, status: findings}, to: b}',
    '{id: inner, from: {node: p, status: fail}, to: x}',
    '{id: out, from: {node: x, status: fail}, to: a, cap: 1}',
    '{id: capped, from: {node: p, status: needs_human}, to: root, cap: {setting: SF_MAX_ITERATIONS}}',
  ]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', cycles)), [
    `mini.yaml:${at(cycles, '{id: back')}: transitions.1.cap: A backward or self transition requires a cap.`,
    `mini.yaml:${at(cycles, '{id: self')}: transitions.2.cap: A backward or self transition requires a cap.`,
    `mini.yaml:${at(cycles, '{id: inner')}: transitions.3.cap: A backward or self transition requires a cap.`,
  ]);
  const zero = mini([A, B], ['{id: back, from: {node: b, status: fail}, to: a, cap: 0}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', zero)), [`mini.yaml:${at(zero, 'cap: 0')}: transitions.0.cap: Must be greater than 0.`]);
});

test('references: duplicate IDs (an insert\'s cited at the insert), unknown nodes and undeclared facts', async () => {
  const text = mini([A, '- {id: a, executor: claude, action: think, when: {all: [{fact: ready, equals: true}, {not: {fact: later, equals: false}}, {result: nowhere, status: pass}]}}'], [
    '{id: t, from: {node: ghost, status: fail}, to: a, cap: 1}',
    '{id: t, from: {node: a, status: fail}, to: void, when: {any: [{fact: nope, equals: true}]}}',
  ]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', text)), [
    `mini.yaml:${at(text, 'id: a', 2)}: flow.children.1.id: Duplicate node ID.`,
    `mini.yaml:${at(text, 'fact: later')}: flow.children.1.when.all.1.not.fact: Undeclared fact.`,
    `mini.yaml:${at(text, 'result: nowhere')}: flow.children.1.when.all.2.result: Unknown node.`,
    `mini.yaml:${at(text, 'node: ghost')}: transitions.0.from.node: Unknown node.`,
    `mini.yaml:${at(text, 'id: t', 2)}: transitions.1.id: Duplicate transition ID.`,
    `mini.yaml:${at(text, 'to: void')}: transitions.1.to: Unknown node.`,
    `mini.yaml:${at(text, 'fact: nope')}: transitions.1.when.any.0.fact: Undeclared fact.`,
  ]);
  const insert = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: implement\n    step: {id: handover, executor: builtin, action: handover}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(insert))), [
    `workflows/demo.yaml:${at(insert, 'id: handover')}: insert_after.0.step.id: Duplicate node ID.`,
  ]);
});

test('resume: valid on an earlier unconditional enabled step of the same agent; refused when forward, conditional, disabled, of another binding, in a sibling branch or skippable', async () => {
  assert.equal(buildWorkflow('mini', mini([A, '- {id: b, executor: claude, action: think, session: {resume: a}, when: {fact: ready, equals: true}}'])).workflow.flow.children.length, 2);
  const forward = 'schema_version: 1\nextends: classic\nsteps:\n  fix:\n    session: {resume: mr_text}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(forward))), [
    `workflows/demo.yaml:${at(forward, 'resume')}: steps.fix.session.resume: The resumed step does not run earlier on every path into this step.`,
  ]);
  const conditional = 'schema_version: 1\nextends: classic\nsteps:\n  mr_text:\n    session: {resume: simplify}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(conditional))), [
    `workflows/demo.yaml:${at(conditional, 'resume')}: steps.mr_text.session.resume: The resumed step is conditional.`,
  ]);
  const disabled = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: implement\n    step: {id: plan, executor: claude, action: implement, optional: true, enabled: false}\nsteps:\n  mr_text:\n    session: {resume: plan}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(disabled))), [
    `workflows/demo.yaml:${at(disabled, 'resume')}: steps.mr_text.session.resume: The resumed step is disabled.`,
  ]);
  const template = mini([A, '- {id: b, executor: claude, action: think, optional: true, enabled: false}', '- {id: c, executor: claude, action: think, session: {resume: b}}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', template)), [`mini.yaml:${at(template, 'resume: b')}: flow.children.2.session.resume: The resumed step is disabled.`]);
  const disabledInOverlay = 'schema_version: 1\nextends: mini\nsteps:\n  b:\n    enabled: false\n';
  const optionalB = mini([A, '- {id: b, executor: claude, action: think, optional: true}', '- {id: c, executor: claude, action: think, session: {resume: b}}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', optionalB, { workspace: 'demo', text: disabledInOverlay })), [
    `workflows/demo.yaml:${at(disabledInOverlay, 'enabled')}: steps.b.enabled: The resumed step is disabled.`,
  ]);
  const self = 'schema_version: 1\nextends: classic\nsteps:\n  fix:\n    session: {resume: fix}\n  mr_text:\n    session: {resume: codex_gate}\n  clean:\n    session: {resume: implement}\n  simplify:\n    session: {resume: review_round}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(self))), [
    `workflows/demo.yaml:${at(self, 'resume: fix')}: steps.fix.session.resume: A step cannot resume itself.`,
    `workflows/demo.yaml:${at(self, 'resume: implement')}: steps.clean.session.resume: Only an agent step resumes a session.`,
    `workflows/demo.yaml:${at(self, 'resume: review_round')}: steps.simplify.session.resume: Unknown step.`,
    `workflows/demo.yaml:${at(self, 'resume: codex_gate')}: steps.mr_text.session.resume: The resumed step uses another agent binding.`,
  ]);
  const group = '- {id: p, kind: parallel, children: [{id: x, executor: claude, action: think}, {id: y, executor: claude, action: think, session: {resume: x}}]}';
  const sibling = mini([A, group]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', sibling)), [`mini.yaml:${at(sibling, 'resume: x')}: flow.children.1.children.1.session.resume: The resumed step is in a sibling branch of a parallel group.`]);
  const skipped = mini([A, B, '- {id: c, executor: claude, action: think, session: {resume: b}}'], ['{id: skip, from: {node: a, status: pass}, to: c}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', skipped)), [`mini.yaml:${at(skipped, 'resume: b')}: flow.children.2.session.resume: The resumed step does not run earlier on every path into this step.`]);
  const looped = mini([A, B, '- {id: c, executor: claude, action: think, session: {resume: b}}'], ['{id: again, from: {node: c, status: fail}, to: c, cap: 2}']);
  assert.equal(buildWorkflow('mini', looped).workflow.flow.children.length, 3);
});

test('resume: an empty group\'s transition that bypasses the resumed step is refused, at the start of the flow or landed on later', () => {
  const empty = (id: string): string => `- {id: ${id}, kind: sequential, children: []}`;
  const resumesA = '- {id: b, executor: claude, action: think, session: {resume: a}}';
  const first = mini([empty('e'), A, resumesA], ['{id: skip, from: {node: e, status: pass}, to: b}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', first)), [`mini.yaml:${at(first, 'resume: a')}: flow.children.2.session.resume: The resumed step does not run earlier on every path into this step.`]);
  const nested = mini([`- {id: outer, kind: sequential, children: [{id: e, kind: parallel, children: []}]}`, A, resumesA], ['{id: skip, from: {node: e, status: pass}, to: b}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', nested)), [`mini.yaml:${at(nested, 'resume: a')}: flow.children.2.session.resume: The resumed step does not run earlier on every path into this step.`]);
  const landed = mini([empty('start'), A, empty('e'), resumesA], [
    '{id: into, from: {node: start, status: pass}, to: e}',
    '{id: past, from: {node: e, status: pass}, to: b}',
  ]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', landed)), [`mini.yaml:${at(landed, 'resume: a')}: flow.children.3.session.resume: The resumed step does not run earlier on every path into this step.`]);
  const after = mini([A, B, empty('e'), '- {id: c, executor: claude, action: think, session: {resume: b}}'], [
    '{id: into, from: {node: c, status: fail}, to: e, cap: 1}',
    '{id: past, from: {node: e, status: pass}, to: c}',
  ]);
  assert.equal(buildWorkflow('mini', after).workflow.flow.children.length, 4);
  const around = mini([A, empty('e'), B, '- {id: c, executor: claude, action: think, session: {resume: b}}'], [
    '{id: into, from: {node: c, status: fail}, to: e, cap: 1}',
    '{id: past, from: {node: e, status: findings}, to: c}',
  ]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', around)), [`mini.yaml:${at(around, 'resume: b')}: flow.children.3.session.resume: The resumed step does not run earlier on every path into this step.`]);
  const behind = mini([A, empty('e'), resumesA], ['{id: skip, from: {node: e, status: pass}, to: b}']);
  assert.equal(buildWorkflow('mini', behind).workflow.flow.children.length, 3);
});

test('a template\'s own conflict, with no overlay field involved, is cited in the template', () => {
  const own = mini([A, '- {id: b, executor: bot, action: tidy, session: {resume: a}}']);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', own)), [`mini.yaml:${at(own, 'resume: a')}: flow.children.1.session.resume: Only an agent step resumes a session.`]);
});

test('the template\'s id must match its file, an overlay must extend an existing template, and a sequential group takes no join', async () => {
  const text = mini([A]);
  assert.deepEqual(failureSync(() => buildWorkflow('other', text)), [`other.yaml:${at(text, 'id: mini')}: id: The template's id must match its file name.`]);
  const unknown = 'schema_version: 1\nextends: nothing\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(unknown))), ['workflows/demo.yaml:2:1: extends: Unknown template.']);
  const join = text.replace('  kind: sequential\n', '  kind: sequential\n  join: all_pass\n');
  assert.deepEqual(failureSync(() => buildWorkflow('mini', join)), [`mini.yaml:${at(join, 'join')}: flow.join: Unknown field.`]);
  const shape = 'schema_version: 2\nextends: classic\nsurprise: true\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(shape))), [
    'workflows/demo.yaml:1:1: schema_version: Expected 1.',
    'workflows/demo.yaml:3:1: surprise: Unknown field.',
  ]);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(''))), ['workflows/demo.yaml: (root): Expected object.']);
});

test('the printed YAML: keys sorted, two-space indents, joins filled in, explicit nulls kept and omissions left out', () => {
  const text = mini([A, '- {id: p, kind: parallel, children: [{id: x, executor: codex, action: gate, model: null}]}']);
  assert.equal(workflowYaml(buildWorkflow('mini', text).workflow), [
    'bindings:',
    '  actions:',
    '    gate:',
    '      executor: codex',
    '      handler: gate',
    '    guess:',
    '      executor: other',
    '      handler: guess',
    '    run:',
    '      executor: sh',
    '      handler: shell',
    '    think:',
    '      executor: claude',
    '      handler: think',
    '    tidy:',
    '      executor: bot',
    '      handler: tidy',
    '      settings:',
    '        mode: SF_MODE',
    '  commands:',
    '    check:',
    '      credentials:',
    '        TOKEN:',
    '          env: SF_TOKEN',
    '      shell: npm test',
    '  executors:',
    '    bot:',
    '      handler: builtin',
    '      kind: builtin',
    '    claude:',
    '      handler: claude',
    '      kind: agent',
    '    codex:',
    '      handler: codex',
    '      kind: agent',
    '    other:',
    '      handler: gemini',
    '      kind: agent',
    '    sh:',
    '      handler: command',
    '      kind: command',
    'facts:',
    '  - ready',
    'flow:',
    '  children:',
    '    - action: think',
    '      executor: claude',
    '      id: a',
    '      session: fresh',
    '    - children:',
    '        - action: gate',
    '          executor: codex',
    '          id: x',
    '          model: null',
    '      id: p',
    '      join: all_pass',
    '      kind: parallel',
    '  id: root',
    '  kind: sequential',
    'id: mini',
    'limits:',
    '  calibrated_budget: false',
    '  codex_tokens: null',
    '  cost_usd: 1.5',
    '  iterations: 3',
    'schema_version: 1',
    '',
  ].join('\n'));
});

test('the overlay is read only as a regular file in a real workflows folder: links, folders and FIFOs are refused', async () => {
  const real = await settings('schema_version: 1\nextends: classic\n', 'real');
  const cases: [string, (root: string) => Promise<void>, string][] = [
    ['file link', (root) => symlink(join(real, 'workflows', 'real.yaml'), join(root, 'workflows', 'demo.yaml')), 'The workflow file is a symbolic link.'],
    ['dangling link', (root) => symlink(join(root, 'nowhere.yaml'), join(root, 'workflows', 'demo.yaml')), 'The workflow file is a symbolic link.'],
    ['folder', (root) => mkdir(join(root, 'workflows', 'demo.yaml')), 'The workflow file is not a regular file.'],
  ];
  for (const [name, arrange, message] of cases) {
    const root = await settings();
    await arrange(root);
    assert.deepEqual(await failure(() => loadWorkflow('demo', root)), [`workflows/demo.yaml: (root): ${message}`], name);
  }
  const linkedFolder = join(temp, `linked-${counter++}`);
  await mkdir(linkedFolder);
  await symlink(join(real, 'workflows'), join(linkedFolder, 'workflows'));
  assert.deepEqual(await failure(() => loadWorkflow('real', linkedFolder)), ['workflows/real.yaml: (root): The workflows folder is a symbolic link.']);
  const fileFolder = join(temp, `file-${counter++}`);
  await mkdir(fileFolder);
  await writeFile(join(fileFolder, 'workflows'), 'not a folder');
  assert.deepEqual(await failure(() => loadWorkflow('demo', fileFolder)), ['workflows/demo.yaml: (root): The workflows folder is not a folder.']);
  const fifo = await settings();
  if (spawnSync('mkfifo', [join(fifo, 'workflows', 'demo.yaml')]).status === 0) {
    assert.deepEqual(await failure(() => loadWorkflow('demo', fifo)), ['workflows/demo.yaml: (root): The workflow file is not a regular file.']);
  }
  const spaced = await settings('schema_version: 1\nextends: classic\n', 'my-work-1');
  assert.equal((await loadWorkflow('my-work-1', spaced)).overlay, 'workflows/my-work-1.yaml');
});

// The diagnostics a failing synchronous call throws, formatted.
function failureSync(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof WorkflowError) {
      return error.diagnostics.map(formatDiagnostic);
    }
    throw error;
  }
  return assert.fail('expected a WorkflowError');
}

// sf with args, run from a temporary folder with only its own settings folder, home and state.
function sf(args: string[], config: string, extra: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const cwd = join(temp, `cwd-${counter++}`);
  mkdirSync(join(cwd, 'home'), { recursive: true });
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(cwd, 'home'), XDG_CONFIG_HOME: join(cwd, 'home', '.config'), SF_CONFIG_DIR: config, SF_STATE_DIR: join(cwd, 'state'), ...extra };
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function registered(text?: string, registry = '{"workspaces":{"demo":{"read_checkout":"/nonexistent","test_command":"npm test"}}}'): Promise<string> {
  const root = await settings(text);
  await writeFile(join(root, 'workspaces.json'), registry);
  return root;
}

test('sf workflow validate: the effective workflow as YAML, exit 0', async () => {
  const config = await registered('schema_version: 1\nextends: classic\nsteps:\n  implement: {model: opus}\n  last_review: {timeout_ms: null}\n');
  const result = sf(['workflow', 'validate', 'demo'], config);
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, workflowYaml((await loadWorkflow('demo', config)).workflow));
  assert.ok(result.stdout.startsWith('bindings:\n  actions:\n    claude_review:\n      executor: claude\n'), result.stdout.slice(0, 200));
  assert.ok(result.stdout.includes('  children:\n    - action: implement\n      executor: claude\n      id: implement\n      model: opus\n      session: fresh\n'));
  assert.ok(result.stdout.includes('          timeout_ms: null\n          when:\n            equals: true\n            fact: last_review_configured\n'));
  assert.equal(result.stdout.match(/^ *join: all_pass$/gm)?.length, 2);
  const classic = sf(['workflow', 'validate', 'demo'], await registered());
  assert.equal(classic.status, 0);
  assert.equal(classic.stdout, workflowYaml((await loadWorkflow('demo', await settings())).workflow));
});

// ---------- sf workflow validate checks what a start checks ----------

// Run sf workflow validate for workspace demo with its own settings, state and environment.
// Both reviewers are on unless extra or the environment file says otherwise.
// more: other settings files, by name.
async function validated(own: string | undefined, { engine, env, extra = REVIEWERS, more = {}, entry = {} }: { engine?: 'workflow' | 'classic'; env?: string; extra?: Record<string, string>; more?: Record<string, string>; entry?: Record<string, unknown> } = {}): Promise<{ status: number | null; stdout: string; stderr: string; config: string }> {
  const config = await registered(own, JSON.stringify({ workspaces: { demo: { read_checkout: '/nonexistent', test_command: 'npm test', ...entry } } }));
  for (const [name, text] of Object.entries(more)) {
    await mkdir(join(config, name, '..'), { recursive: true });
    await writeFile(join(config, name), text);
  }
  if (env !== undefined) {
    await writeFile(join(config, 'machine.env'), env);
  }
  const state = join(config, 'state');
  if (engine !== undefined) {
    await mkdir(join(state, 'workspace-engines'), { recursive: true, mode: 0o700 });
    const switched = { mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] };
    const history = engine === 'workflow' ? [switched] : [];
    await writeFile(join(state, 'workspace-engines', 'demo.json'), JSON.stringify({ schema_version: 1, workspace: 'demo', mode: engine, revision: history.length, history }), { mode: 0o600 });
  }
  return { ...sf(['workflow', 'validate', 'demo'], config, { SF_STATE_DIR: state, ...extra }), config };
}
const REVIEWERS = { SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'always', SF_GATE: 'codex', SF_CODEX: process.execPath };
// Exit 1 with these lines on stderr alone.
const refusedWith = ({ status, stdout, stderr }: { status: number | null; stdout: string; stderr: string }, ...lines: string[]): void => assert.deepEqual([status, stdout, stderr], [1, '', lines.map((line) => `${line}\n`).join('')]);

const READING = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step:\n      id: proofread\n      executor: claude\n      action: claude_review\n';
const NO_READING = 'insert_after.0.step.action: No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.';
const BOTH_REVIEWS_OFF = 'schema_version: 1\nextends: classic\nsteps:\n  claude_review: {enabled: false}\n  codex_gate: {enabled: false}\n';

test('sf workflow validate refuses an order that no job can go through, in the workspace\'s file and in the shared one, at its line and column, also where the state folder still says classic; a file that passes prints the merged workflow', async () => {
  for (const engine of ['workflow', 'classic'] as const) {
    refusedWith(await validated(READING, { engine }), `workflows/demo.yaml:8:7: ${NO_READING}`);
  }
  refusedWith(await validated(undefined, { more: { 'workflows/_shared.yaml': READING } }), `workflows/_shared.yaml:8:7: ${NO_READING}`);
  // As merged and not as settled: a gate that a setting turns off, and the e2e steps of a workspace without the command, stay.
  const passed = await validated('schema_version: 1\nextends: classic\nsteps:\n  implement: {effort: low}\n', { extra: { ...REVIEWERS, SF_GATE: 'off' } });
  assert.deepEqual([passed.status, passed.stderr, passed.stdout], [0, '', workflowYaml((await loadWorkflow('demo', passed.config)).workflow)]);
  assert.ok(passed.stdout.includes('id: e2e\n') && !passed.stdout.includes('enabled: true'));
});

test('sf workflow validate warns on stderr, in one line and with exit 0, of a workspace without a test command, also where the state folder still says classic; with the command it does not, and a refused file gives its refusal alone', async () => {
  const none = { test_command: undefined };
  const quiet = await validated(undefined);
  assert.deepEqual([quiet.status, quiet.stderr, quiet.stdout], [0, '', workflowYaml((await loadWorkflow('demo', quiet.config)).workflow)]);
  for (const engine of ['workflow', 'classic'] as const) {
    const warned = await validated(undefined, { engine, entry: none });
    assert.deepEqual([warned.status, warned.stderr, warned.stdout], [0, `warning: ${NO_TEST_COMMAND_WARNING}\n`, quiet.stdout]);
  }
  refusedWith(await validated(READING, { entry: none }), `workflows/demo.yaml:8:7: ${NO_READING}`);
  // Refused at the last check, a hook's script.
  const hooked = `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    lint: {script: lint, sha256: ${'a'.repeat(64)}, timeout_ms: 5000}\nsteps:\n  implement:\n    hooks: {before: [lint]}\n`;
  refusedWith(await validated(hooked, { entry: none }), 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is missing.');
});

test('sf workflow validate refuses what the quality floor and the reviewers\' check of a start refuse: both reviews off, and a command of the file\'s own in the place of the workspace\'s check, by the workspace\'s commands', async () => {
  const noReview = 'workflows/demo.yaml: steps.claude_review.enabled: No review is left: the Claude review is off here, and the Codex gate is off too (workflows/demo.yaml: steps.codex_gate.enabled). The last review does not replace them.';
  refusedWith(await validated(BOTH_REVIEWS_OFF), noReview);
  const ownCheck = 'schema_version: 1\nextends: classic\nbindings:\n  commands:\n    own: {shell: make check}\nsteps:\n  tests: {command: own}\n';
  refusedWith(await validated(ownCheck), `workflows/demo.yaml: (root): ${NO_CHECK}`);
  // The entry decides: its e2e command.
  const skipped = 'schema_version: 1\nextends: classic\nsteps:\n  e2e: {when: {fact: fix_due, equals: true}}\n';
  assert.equal((await validated(skipped)).status, 0);
  assert.match((await validated(skipped, { entry: { e2e_command: 'npm run e2e' } })).stderr, /^workflows\/demo\.yaml: \(root\): Every route to a delivery step must run the workspace's end-to-end check, and one does not: the step e2e must run e2e_command of workspaces\.json, /);
});

test('sf workflow validate checks the script of each hook that a step names: a missing one, also where the state folder still says classic, and one that is not the script of its digest are refused in the words of a start', async () => {
  const script = '#!/bin/sh\nexit 0\n';
  const hooked = `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    lint: {script: lint, sha256: ${createHash('sha256').update(script).digest('hex')}, timeout_ms: 5000}\nsteps:\n  implement:\n    hooks: {before: [lint]}\n`;
  for (const engine of ['workflow', 'classic'] as const) {
    refusedWith(await validated(hooked, { engine }), 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is missing.');
  }
  refusedWith(await validated(hooked, { more: { 'hooks/lint.sh': `${script}# changed\n` } }), 'hooks/lint.sh: bindings.hooks.lint: The hook\'s script is not the registered one: its SHA-256 differs.');
  const kept = await validated(hooked, { more: { 'hooks/lint.sh': script } });
  assert.deepEqual([kept.status, kept.stderr], [0, '']);
});

test('sf workflow validate reads the environment file first: its SF_REVIEW decides; a broken file ends the command without its line, also before a name that cannot be a workspace\'s, and a wrong command line does not read it; a refused setting ends it with its message', async () => {
  // With SF_REVIEW=off there, a claim takes a file that leaves the last review alone; without it, it does not.
  const { SF_REVIEW: _, ...unsaid } = REVIEWERS;
  const entry = { last_review_skill: '/skills/last' };
  assert.equal((await validated(BOTH_REVIEWS_OFF, { extra: unsaid, entry })).status, 1);
  const off = await validated(BOTH_REVIEWS_OFF, { env: 'SF_REVIEW=off\n', extra: unsaid, entry });
  assert.deepEqual([off.status, off.stderr], [0, '']);
  // A wrong order is refused all the same.
  refusedWith(await validated(READING, { env: 'SF_REVIEW=off\n', extra: unsaid }), `workflows/demo.yaml:8:7: ${NO_READING}`);

  const broken = await validated(undefined, { env: 'not a SENTINEL line\n' });
  refusedWith(broken, 'sf: machine.env: Not a KEY=VALUE line: line 1.');
  refusedWith(sf(['workflow', 'validate', 'Bad_Name'], broken.config), 'sf: machine.env: Not a KEY=VALUE line: line 1.');
  // The form with an ID reads it too.
  refusedWith(sf(['workflow', 'validate', 'demo', 'quick-look'], broken.config), 'sf: machine.env: Not a KEY=VALUE line: line 1.');
  for (const args of [['workflow', 'validate'], ['workflow', 'validate', 'demo', 'quick-look', 'extra'], ['workflow', 'check', 'demo']]) {
    const wrong = sf(args, broken.config);
    assert.deepEqual([wrong.status, wrong.stdout, wrong.stderr.split('\n')[0]], [2, '', 'sf: workflow needs validate <workspace> [<id>].'], args.join(' '));
  }
  refusedWith(await validated(undefined, { extra: { ...REVIEWERS, SF_CLAUDE: 'claude' } }), 'sf: SF_CLAUDE must be an absolute path.');
});

test('no word chooses the engine of a workspace or of a job: sf workflow engine, bare and with an engine, and sf start --workflow-canary end with the usage and exit code 2 and change nothing; the socket has no command workflow-engine', async () => {
  const config = await registered(undefined, '{"workspaces":{"app":{"read_checkout":"/nonexistent"}}}');
  const state = join(config, 'state');
  await mkdir(join(state, 'workspace-engines'), { recursive: true });
  await writeFile(join(state, 'workspace-engines', 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'classic', revision: 0, history: [] }));
  const files = async (): Promise<unknown> => Promise.all((await readdir(config, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort().map(async (path) => [path, await readFile(path, 'utf8')]));
  const before = await files();
  for (const [args, message] of [
    [['workflow', 'engine', 'app'], 'workflow needs validate <workspace> [<id>].'],
    [['workflow', 'engine', 'app', 'classic'], 'workflow needs validate <workspace> [<id>].'],
    [['start', 'app', 'T-1', '--workflow-canary'], 'start needs <workspace> <ticket>.'],
  ] as const) {
    const result = sf([...args], config, { SF_STATE_DIR: state });
    assert.deepEqual([result.status, result.stdout], [2, ''], args.join(' '));
    assert.ok(result.stderr.startsWith(`sf: ${message}\n\nUsage:\n`), result.stderr.slice(0, 200));
    assert.doesNotMatch(result.stderr, /canary|sf workflow engine/);
    assert.deepEqual(await files(), before, args.join(' '));
  }
  assert.equal(socketCommand('workflow-engine'), undefined);
});

const PLANNING_STAGES = ['request', 'planner_session', 'grill', 'prototype', 'write_task', 'task_check', 'points', 'plan_revision', 'approval', 'queue'];

// The effective workflow as sf workflow validate prints it: the approval stage states its effective
// mode and the request stage its plan source.
const printed = (workflow: Template, mode = 'advisory', source: 'planner' | 'jira' = 'planner'): Template => ({
  ...workflow, planning: { ...workflow.planning!, stages: workflow.planning!.stages.map((stage) => (stage.id === 'approval' ? { ...stage, mode: mode as 'advisory' | 'required' }
    : stage.id === 'request' ? { ...stage, planning_source: source } : stage)) },
});

test('planning: classic describes the ten stages before the job, in order, with their executors, nesting, loop and settings by name', async () => {
  const { workflow } = await loadWorkflow('demo', await settings());
  const planning = workflow.planning!;
  assert.equal(planning.note, 'before Start, nothing touches the code yet');
  assert.deepEqual(planning.stages.map((stage) => stage.id), PLANNING_STAGES);
  assert.deepEqual(planning.stages.map((stage) => stage.label), ['Request', 'Planner session', 'Grill', 'Prototype', 'Write the plan', 'Plan check', 'Story points', 'Plan revision', 'Approve the plan', 'Queue']);
  const stage = (id: string) => planning.stages.find((entry) => entry.id === id)!;
  const actors = (id: string): string[] => stage(id).executors.map((executor) => `${executor.kind}:${executor.handler}`);
  assert.deepEqual(PLANNING_STAGES.map(actors), [
    ['human:user'], ['agent:chatgpt', 'agent:claude'], ['human:user', 'agent:chatgpt', 'agent:claude'], ['agent:claude'], ['builtin:write_task'], ['agent:claude', 'agent:codex'], ['agent:claude', 'builtin:points'],
    ['agent:codex'], ['human:user'], ['builtin:queue'],
  ]);
  assert.deepEqual(PLANNING_STAGES.map((id) => stage(id).within ?? null), [null, null, 'planner_session', 'planner_session', 'planner_session', null, 'task_check', null, null, null]);
  assert.deepEqual(PLANNING_STAGES.filter((id) => stage(id).optional === true), ['prototype']);
  assert.deepEqual(stage('plan_revision').loop, { to: 'task_check', cap: 'plan_revision.rounds' });
  const names = (id: string): string[] => (stage(id).settings ?? []).map((setting) => setting.name);
  assert.deepEqual(names('task_check'), ['SF_TASK_CHECK_AUTO', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_TASK_CHECK_MAX_TURNS', 'SF_TASK_CHECK_CODEX', 'check: skip | required (the Task\'s front matter)']);
  assert.deepEqual(names('plan_revision'), ['plan_revision.rounds', 'plan_revision.force_majors']);
  assert.deepEqual(names('planner_session'), ['auto_planner', 'SF_PLANNING_DIR']);
  assert.deepEqual(names('queue'), ['auto_queue', 'SF_MAX_JOBS', 'SF_QUEUE_MAX_LOAD', 'SF_QUEUE_MIN_MEMORY_GB', 'SF_QUEUE_MIN_DISK_GB']);
  // The plan check's rule as checkNeed applies it: skip and required first, then the small-plan limits.
  const fact = (id: string, label: string): string => stage(id).facts!.find((entry) => entry.label === label)!.value;
  assert.equal(fact('task_check', 'Needed'), 'always for a plan whose front matter says required, never for one that says skip');
  assert.equal(fact('task_check', 'Otherwise not needed for a small plan'), `a scope of at most ${CHECK_NEED_MAX_SCOPE} entries without a glob, no ticket of another workspace to land after, at most ${CHECK_NEED_MAX_WORDS} words`);
  // Points as proposalSource chooses them, on the scale writeProposal saves.
  assert.equal(fact('points', 'Scale'), TASK_POINTS.join(', '));
  assert.match(stage('points').does, /Without a Jira estimate the check proposes .*within the scale gets no proposal, one above it gets split advice/);
  assert.equal(stage('points').when, 'for a plan with front matter and no points');
  assert.deepEqual(names('points'), ['points and the Jira estimate (the Task\'s front matter)']);
  assert.deepEqual(stage('points').settings!.flatMap((setting) => setting.readers), ['proposalSource (factory/src/task-check-output.ts)', 'writeProposal (factory/src/plan-approval.ts)']);
  // Where the check's results and the approval are kept, with the code that writes them; no other stage records.
  assert.deepEqual(planning.stages.filter((entry) => entry.records !== undefined).map((entry) => [entry.id, entry.records!.flatMap((record) => record.writers)]), [
    ['task_check', ['CheckStore (factory/src/task-check.ts)']],
    ['approval', ['approvePlan (factory/src/plan-approval.ts), run by sf plan approve (planApprove, factory/src/commands.ts)', 'TicketHistory (factory/src/ticket-history.ts)']],
  ]);
  assert.match(stage('approval').does, /recorded in the ticket's History/);
  // The queue starts on a ready, not needed or forced check, and an approved plan where approval is required.
  assert.equal(stage('queue').when, 'when the plan check is ready, not needed or forced, and the plan is approved where approval is required');
  assert.equal(fact('queue', 'Forced'), 'by hand with Force, or by a revision whose last round left only majors; Force never skips a required approval');
  // The approval in both modes.
  assert.match(stage('approval').when, /^advisory by default: Start and the queue do not wait for it; required where the workspace sets it/);
  assert.equal(fact('approval', 'Advisory'), 'the default, and always in the factory\'s own workspace');
  assert.equal(fact('approval', 'Required'), 'Start, Restart and the queue wait for it; Start anyway skips only the plan check');
  // Every setting names the code that reads it, as a repository path, never a host's.
  for (const setting of planning.stages.flatMap((entry) => entry.settings ?? [])) {
    assert.ok(setting.readers.length > 0 && setting.readers.every((reader) => /(^|\()factory\/src\/[a-z-]+\.ts\)?$/.test(reader)), setting.name);
  }
});

test('planning: sf workflow validate prints it right before flow, its ten stages in order before implement; the output reads back as the same workflow', async () => {
  const result = sf(['workflow', 'validate', 'demo'], await registered());
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  const lines = result.stdout.split('\n');
  assert.deepEqual(lines.filter((line) => /^\S/.test(line)), ['bindings:', `description: ${JSON.stringify(CLASSIC_LINE)}`, 'facts:', 'planning:', 'flow:', 'landing:', 'id: classic', 'limits:', 'schema_version: 1', 'transitions:']);
  const at = (needle: string): number => lines.indexOf(needle);
  const stages = PLANNING_STAGES.map((id) => at(`      id: ${id}`));
  assert.ok(stages.every((index, position) => index > at('planning:') && (position === 0 || index > stages[position - 1]!)), stages.join(','));
  assert.ok(stages.at(-1)! < at('flow:') && at('flow:') < at('      id: implement'));
  // Read back as an effective workflow: the template's, its approval stage stating the default mode.
  assert.deepEqual(validateEffectiveWorkflow(parseYaml(result.stdout)), printed((await loadWorkflow('demo', await settings())).workflow));
  // A workflow without planning prints as before: keys sorted.
  const bare = workflowYaml(buildWorkflow('mini', mini([A])).workflow).split('\n').filter((line) => /^\S/.test(line));
  assert.deepEqual(bare, ['bindings:', 'facts:', 'flow:', 'id: mini', 'limits:', 'schema_version: 1']);
});

// A mini template with a planning block of the stages given, one flow-style line each.
const planned = (stages: string[], note = 'before Start'): string => mini([A]).replace('flow:\n', ['planning:', `  note: ${note}`, '  stages:', ...stages.map((stage) => `    ${stage}`), 'flow:', ''].join('\n'));
const stageLine = (id: string, extra = '', executors = '[{kind: human, handler: user}]'): string => `- {id: ${id}, label: The ${id}, executors: ${executors}, when: always, does: something${extra}}`;

test('planning: optional in a template; its shape and references checked, each problem at its field', () => {
  assert.equal(buildWorkflow('mini', mini([A])).workflow.planning, undefined);
  const good = planned([
    stageLine('s_one'), stageLine('s_sub', ', within: s_one, optional: true'),
    stageLine('s_two', ', facts: [{label: Waits for, value: a slot}], settings: [{name: rounds, readers: [r (x.ts)]}], loop: {to: s_one, cap: rounds}', '[{kind: agent, handler: claude}, {kind: builtin, handler: queue}]'),
  ]);
  assert.deepEqual(buildWorkflow('mini', good).workflow.planning!.stages.map((stage) => [stage.id, stage.within ?? null, stage.executors.length]), [['s_one', null, 1], ['s_sub', 's_one', 1], ['s_two', null, 2]]);
  // References: a repeated ID, within a later, an unknown or a nested stage, a loop forward or onto
  // itself, a cap that is not one of the stage's settings.
  const references = planned([
    stageLine('s_one'), stageLine('s_one'), stageLine('s_in', ', within: s_one'), stageLine('s_deep', ', within: s_in'), stageLine('s_early', ', within: s_late'),
    stageLine('s_late', ', settings: [{name: rounds, readers: [x]}], loop: {to: s_late, cap: rounds}'), stageLine('s_cap', ', loop: {to: s_one, cap: other}'),
    // Within an earlier top-level stage, but not the last one: shown under it, it would leave the declared order.
    stageLine('s_back', ', within: s_late'),
  ]);
  const within = 'A stage runs within the last top-level stage before it.';
  assert.deepEqual(failureSync(() => buildWorkflow('mini', references)), [
    `mini.yaml:${at(references, 'id: s_one', 2)}: planning.stages.1.id: Stage IDs must be distinct.`,
    `mini.yaml:${at(references, 'within: s_in')}: planning.stages.3.within: ${within}`,
    `mini.yaml:${at(references, 'within: s_late')}: planning.stages.4.within: ${within}`,
    `mini.yaml:${at(references, 'to: s_late')}: planning.stages.5.loop.to: A loop goes back to an earlier stage.`,
    `mini.yaml:${at(references, 'cap: other')}: planning.stages.6.loop.cap: A loop's cap names one of the stage's settings.`,
    `mini.yaml:${at(references, 'within: s_late', 2)}: planning.stages.7.within: ${within}`,
  ]);
  // The order A, B, then a stage within A is refused; A, its stage, then B is accepted.
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('s_a'), stageLine('s_b'), stageLine('s_c', ', within: s_a')]))).map((line) => line.replace(/:\d+:\d+:/, ':L:C:')), [`mini.yaml:L:C: planning.stages.2.within: ${within}`]);
  assert.deepEqual(buildWorkflow('mini', planned([stageLine('s_a'), stageLine('s_c', ', within: s_a'), stageLine('s_b')])).workflow.planning!.stages.map((stage) => stage.id), ['s_a', 's_c', 's_b']);
  // Shape: no stages, no executor, an empty label, a missing does, an unknown field, an executor kind.
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([]).replace('  stages:\n', '  stages: []\n'))).map((line) => line.replace(/:\d+:\d+:/, ':L:C:')), ['mini.yaml:L:C: planning.stages: Must be at least 1.']);
  const shape = planned([
    '- {id: s_a, label: A, executors: [], when: w, does: d}', '- {id: s_b, label: "", executors: [{kind: human, handler: user}], when: w, does: d}',
    '- {id: s_c, label: C, executors: [{kind: human, handler: user}], when: w}', '- {id: s_d, label: D, executors: [{kind: robot, handler: user}], when: w, does: d, colour: red}',
  ]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', shape)), [
    `mini.yaml:${at(shape, 'executors: []')}: planning.stages.0.executors: Must be at least 1.`,
    `mini.yaml:${at(shape, 'label: ""')}: planning.stages.1.label: Must not be empty.`,
    `mini.yaml:${at(shape, '{id: s_c')}: planning.stages.2.does: Required field is missing.`,
    `mini.yaml:${at(shape, 'kind: robot')}: planning.stages.3.executors.0.kind: Expected "agent" or "command" or "builtin" or "human".`,
    `mini.yaml:${at(shape, 'colour: red')}: planning.stages.3.colour: Unknown field.`,
  ]);
  // Any non-empty text: long labels, spaces, colons and quotes are accepted as they are.
  const wide = `${'Wide label '.repeat(40).trim()}`;
  assert.equal(buildWorkflow('mini', planned([`- {id: s_w, label: "${wide}", executors: [{kind: human, handler: user}], when: "a: b", does: "it's \\"quoted\\""}`])).workflow.planning!.stages[0]!.label, wide);
});

test('planning is template-only but for the plan check\'s policy: an overlay that sets its note or stages is refused there, by the loader and by sf workflow validate; planning: {} changes nothing', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nplanning:\n  note: mine\n  stages: []\n';
  const messages = [
    `workflows/demo.yaml:${at(overlay, 'note')}: planning.note: Template-only: a workspace overlay cannot set planning.note.`,
    `workflows/demo.yaml:${at(overlay, 'stages')}: planning.stages: Template-only: a workspace overlay cannot set planning.stages.`,
  ];
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(overlay))), messages);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('s_one')]), { workspace: 'demo', text: overlay.replace('classic', 'mini') })), messages);
  assert.deepEqual((await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nplanning: {}\n'))).workflow, (await loadWorkflow('demo', await settings())).workflow);
  // With another problem too, both in the file's order; a field named like it deeper is unknown as ever.
  const mixed = 'schema_version: 1\nextends: classic\nplanning: {note: x}\nsteps:\n  implement: {planning: 1}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(mixed))), [
    `workflows/demo.yaml:${at(mixed, 'note')}: planning.note: Template-only: a workspace overlay cannot set planning.note.`,
    `workflows/demo.yaml:${at(mixed, 'planning: 1')}: steps.implement.planning: Unknown field.`,
  ]);
  const result = sf(['workflow', 'validate', 'demo'], await registered(overlay));
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', `${messages.join('\n')}\n`]);
});

// SF-412: a workspace overlay's plan check policy, its lines under planning.task_check.
const policyOverlay = (lines: string[], template = 'classic'): string => ['schema_version: 1', `extends: ${template}`, 'planning:', '  task_check:', ...lines.map((line) => `    ${line}`), ''].join('\n');
const checkStage = (workflow: Template) => workflow.planning!.stages.find((stage) => stage.id === 'task_check')!;

test('the plan check\'s policy (SF-412): an overlay patches the task_check stage field by field, a provider\'s model and effort each; every other stage and the job stay the template\'s', async () => {
  const declared = (await loadWorkflow('demo', await settings())).workflow;
  const partial = (await loadWorkflow('demo', await settings(policyOverlay(['codex: {effort: high}'])))).workflow;
  const { enabled, executor, claude, codex, ...rest } = checkStage(partial);
  assert.deepEqual([enabled, executor, claude, codex], [undefined, undefined, undefined, { effort: 'high' }]);
  assert.deepEqual(rest, checkStage(declared));
  const others = (workflow: Template) => workflow.planning!.stages.filter((stage) => stage.id !== 'task_check');
  assert.deepEqual(others(partial), others(declared));
  assert.deepEqual([partial.flow, partial.bindings, partial.limits], [declared.flow, declared.bindings, declared.limits]);
  const full = (await loadWorkflow('demo', await settings(policyOverlay(['enabled: false', 'executor: both', 'claude: {model: claude-opus-4-1, effort: max}', 'codex: {model: gpt-5.1-codex}'])))).workflow;
  const stage = checkStage(full);
  assert.deepEqual([stage.enabled, stage.executor, stage.claude, stage.codex], [false, 'both', { model: 'claude-opus-4-1', effort: 'max' }, { model: 'gpt-5.1-codex' }]);
  // The merged document passes the effective checks read back as a value (a snapshot's check).
  assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(full))), full);
});

test('the plan check\'s policy: wrong types, unknown fields, a model\'s form and Codex\'s effort ladder refused at their overlay fields, no value quoted', async () => {
  const text = policyOverlay(['enabled: "no"', 'executor: gemini', 'colour: red', 'claude: {model: "two words", effort: max, temperature: 1}', 'codex: {effort: max}']);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [
    `workflows/demo.yaml:${at(text, 'enabled')}: planning.task_check.enabled: Expected boolean.`,
    `workflows/demo.yaml:${at(text, 'executor')}: planning.task_check.executor: Expected "claude" or "codex" or "both".`,
    `workflows/demo.yaml:${at(text, 'colour')}: planning.task_check.colour: Unknown field.`,
    `workflows/demo.yaml:${at(text, 'model')}: planning.task_check.claude.model: ${MODEL_FORM}`,
    `workflows/demo.yaml:${at(text, 'temperature')}: planning.task_check.claude.temperature: Unknown field.`,
    `workflows/demo.yaml:${at(text, 'effort', 2)}: planning.task_check.codex.effort: Expected "low" or "medium" or "high" or "xhigh".`,
  ]);
  // planning.task_check of the wrong type, and a stage other than task_check and plan_revision: unknown.
  const typed = 'schema_version: 1\nextends: classic\nplanning:\n  task_check: on\n  points: {enabled: false}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(typed))), [
    `workflows/demo.yaml:${at(typed, 'task_check')}: planning.task_check: Expected object.`,
    `workflows/demo.yaml:${at(typed, 'points')}: planning.points: Unknown field.`,
  ]);
});

test('the planning\'s skills: a template\'s stage and an overlay\'s planning take a list at the four places and at no other; a template without the planner_session stage refuses the overlay\'s', async () => {
  const overlay = [
    'schema_version: 1', 'extends: classic', 'planning:', '  skills: [a]', '  task_check: {skills: [b]}', '  approval: {skills: [c]}', '  request: {skills: [d]}', '  grill: {skills: [e]}', '  planner_session: {skills: [f], model: g}', '',
  ].join('\n');
  assert.deepEqual((await failure(async () => loadWorkflow('demo', await settings(overlay)))).map((line) => line.replace(/^\S+ /, '')), [
    'planning.skills: Unknown field.', 'planning.task_check.skills: Unknown field.', 'planning.approval.skills: Unknown field.', 'planning.request.skills: Unknown field.', 'planning.grill: Unknown field.',
    'planning.planner_session.model: Unknown field.',
  ]);
  // Names, each once, of the ID pattern: a step's form.
  const form = 'schema_version: 1\nextends: classic\nplanning: {planner_session: {skills: [tdd, "Two words"]}, plan_revision: {skills: tdd}}\n';
  assert.deepEqual((await failure(async () => loadWorkflow('demo', await settings(form)))).map((line) => line.replace(/^\S+ /, '')), [
    'planning.planner_session.skills.1: Must match ^[a-z][a-z0-9_-]*$.', 'planning.plan_revision.skills: Expected array.',
  ]);
  // classic without the planner's list, so that every stage can be given one.
  const plain = (await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8')).replace('      skills: [grilling, prototype]\n', '');
  for (const [index, id] of PLANNING_STAGES.entries()) {
    const given = (line: string): string => {
      const text = plain.replace(`    - id: ${id}\n`, `    - id: ${id}\n      ${line}\n`);
      assert.notEqual(text, plain);
      return text;
    };
    // A template's stage takes a list where a settings file does, and only there.
    for (const [line, takes] of [['skills: [tdd]', ['planner_session', 'plan_revision']], ['claude: {skills: [tdd]}', ['task_check']], ['codex: {skills: []}', ['task_check']]] as const) {
      const field = line.slice(0, line.indexOf(':'));
      if ((takes as readonly string[]).includes(id)) {
        const stage = buildWorkflow('classic', given(line)).workflow.planning!.stages[index]!;
        assert.deepEqual(stage[field as 'skills' | 'claude' | 'codex'], (parseYaml(line) as Record<string, unknown>)[field], `${id} ${line}`);
      } else {
        assert.deepEqual(failureSync(() => buildWorkflow('classic', given(line))), [`classic.yaml:${at(given(line), line)}: planning.stages.${index}.${field}: Unknown field.`]);
      }
    }
  }
  // A checker of a template holds its skills alone, and the names keep a step's form.
  for (const [line, field, message] of [
    ['claude: {skills: [tdd], model: opus}', 'claude.model', 'Unknown field.'], ['codex: {effort: low}', 'codex.effort', 'Unknown field.'],
    ['claude: {skills: ["Two words"]}', 'claude.skills.0', 'Must match ^[a-z][a-z0-9_-]*$.'], ['codex: {skills: [tdd, tdd]}', 'codex.skills', 'Skills must be distinct.'],
  ] as const) {
    assert.deepEqual(failureSync(() => buildWorkflow('classic', plain.replace('    - id: task_check\n', `    - id: task_check\n      ${line}\n`))).map((text) => text.replace(/^\S+ /, '')), [`planning.stages.5.${field}: ${message}`]);
  }
  // In an effective workflow: on the plan revision's and the planner's stages only.
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings())).workflow)) as Template;
  for (const stage of value.planning!.stages) {
    stage.skills = ['tdd'];
  }
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), PLANNING_STAGES.flatMap((id, index) => (['planner_session', 'plan_revision'].includes(id) ? [] : [`workflow: planning.stages.${index}.skills: Unknown field.`])));
  const planner = 'schema_version: 1\nextends: mini\nplanning: {planner_session: {skills: []}}\n';
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('s_one')]), { workspace: 'demo', text: planner })), [
    `workflows/demo.yaml:${at(planner, 'planner_session')}: planning.planner_session: The template has no planner_session planning stage.`,
  ]);
});

test('the plan check\'s policy: a template without a task_check stage is refused at the overlay\'s planning.task_check; a template with one takes it', () => {
  const overlay = policyOverlay(['enabled: false'], 'mini');
  const message = `workflows/demo.yaml:${at(overlay, 'task_check')}: planning.task_check: The template has no task_check planning stage.`;
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: overlay })), [message]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('s_one')]), { workspace: 'demo', text: overlay })), [message]);
  assert.equal(checkStage(buildWorkflow('mini', planned([stageLine('task_check')]), { workspace: 'demo', text: overlay }).workflow).enabled, false);
});

test('the plan check\'s policy is the overlay\'s alone: a template declaring enabled: false on classic\'s sixth stage is Unknown field at planning.stages.5.enabled; an effective workflow takes the fields on task_check only', async () => {
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const text = classic.replace('    - id: task_check\n', '    - id: task_check\n      enabled: false\n');
  assert.notEqual(text, classic);
  assert.deepEqual(failureSync(() => buildWorkflow('classic', text)), [`classic.yaml:${at(text, 'enabled: false')}: planning.stages.5.enabled: Unknown field.`]);
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings())).workflow)) as Template;
  value.planning!.stages[0]!.executor = 'codex';
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), ['workflow: planning.stages.0.executor: Unknown field.']);
  value.planning!.stages[0]!.executor = undefined;
  value.planning!.stages[5]!.executor = 'codex';
  assert.equal(checkStage(validateEffectiveWorkflow(JSON.parse(JSON.stringify(value)))).executor, 'codex');
});

test('the plan check\'s policy: sf workflow validate prints the merged stage before flow, read back as the same effective workflow; the job snapshot\'s bytes and digest do not change; a Task cannot override it', async () => {
  const text = policyOverlay(['executor: codex', 'codex: {effort: low}']);
  const result = sf(['workflow', 'validate', 'demo'], await registered(text));
  assert.deepEqual([result.status, result.stderr], [0, '']);
  const lines = result.stdout.split('\n');
  const stage = lines.indexOf('      id: task_check');
  const next = lines.indexOf('      id: points');
  assert.ok(lines.indexOf('planning:') < stage && stage < next && next < lines.indexOf('flow:'));
  // The stage's own lines, its keys sorted: from the item that holds its ID to the next stage's.
  const starts = lines.flatMap((line, index) => (line.startsWith('    - ') && index <= stage ? [index] : []));
  const own = lines.slice(starts.at(-1)!, next).join('\n');
  assert.match(own, /(^|\n) {4}- codex:\n {8}effort: low\n/);
  assert.match(own, /\n {6}executor: codex\n/);
  const loaded = (await loadWorkflow('demo', await settings(text))).workflow;
  assert.deepEqual(validateEffectiveWorkflow(parseYaml(result.stdout)), printed(loaded));
  const plain = await prepare();
  const policed = await prepare({ overlay: policyOverlay(['enabled: false', 'executor: codex', 'claude: {model: opus}']) });
  assert.deepEqual([policed.bytes, policed.digest], [plain.bytes, plain.digest]);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text), taskWorkflow(taskText('overrides: task_check:executor=claude'), TASK))), [`${TASK}: overrides entry 1: Unknown step.`]);
});

test('planning is left out of the job snapshot: the classic snapshot holds none, and a difference in planning alone gives the same bytes and digest', async () => {
  assert.ok((await loadWorkflow('demo', await settings())).workflow.planning !== undefined);
  const { bytes, payload } = await prepare();
  assert.equal(Object.hasOwn(payload.workflow, 'planning'), false);
  assert.ok(!bytes.toString('utf8').includes('planner_session'));
  const snapshot = (text: string): Buffer => {
    const { workflow } = buildWorkflow('mini', text);
    return workflowSnapshotBytes(workflow, validateQualityFloor(workflow, new Map(), true), [], WORKSPACE);
  };
  const without = snapshot(mini([A]));
  const one = snapshot(planned([stageLine('s_one')]));
  const other = snapshot(planned([stageLine('s_two'), stageLine('s_three', ', within: s_two')], 'another note'));
  assert.deepEqual([one, other], [without, without]);
  const digest = (bytes: Buffer): string => (JSON.parse(bytes.toString('utf8')) as { digest: string }).digest;
  assert.equal(digest(one), digest(without));
  // The rest still counts: a change of the flow changes the bytes.
  assert.notDeepEqual(snapshot(planned([stageLine('s_one')]).replace('session: fresh', 'session: fresh, effort: high')), without);
});

// The parts of sf serve's Config the Workflow page's projection reads, at loadConfig's defaults with
// no source known.
const VIEW_CONFIG: WorkflowViewConfig = {
  model: undefined, maxTurns: 150, turnLimitContinues: 1, fixSession: 'resume', maxIterations: 3, reviewModel: undefined, reviewEffort: 'high', reviewMaxTurns: 60,
  codexModel: undefined, codexEffort: undefined, gateTimeoutMs: 900_000, gateMaxTokens: 5_000_000, gateMaxRounds: 5, testTimeoutMs: 1_800_000, testLane: true,
  e2eTimeoutMs: 1_800_000, handoff: 'checkout', taskCheckAuto: true, taskCheckMaxTurns: 30, taskCheckCodex: 'off', rulesMaxBytes: 49_152, maxJobs: 3, queueMaxLoad: 4, queueMinMemoryGb: 6, queueMinDiskGb: 15,
};
const ENTRY = { read_checkout: '/repo' } as WorkspaceEntry;

test('planning on the Workflow page: the stages copied in order, the user\'s marked, a loop\'s cap with the workspace\'s value or null; none without planning', async () => {
  const loaded = await loadWorkflow('demo', await settings());
  const view = projectWorkflowView('demo', loaded, { read_checkout: '/repo', plan_revision: { rounds: 3 } } as WorkspaceEntry, VIEW_CONFIG).planning!;
  assert.equal(view.note, 'before Start, nothing touches the code yet');
  assert.deepEqual(view.stages.map((stage) => stage.id), PLANNING_STAGES);
  assert.deepEqual(view.stages.filter((stage) => stage.user).map((stage) => stage.id), ['request', 'grill', 'approval']);
  assert.deepEqual(view.stages.find((stage) => stage.id === 'plan_revision')!.loop, { to: 'task_check', cap: 'plan_revision.rounds', rounds: 3, enabled: true });
  assert.deepEqual(view.stages.find((stage) => stage.id === 'prototype')!, {
    id: 'prototype', label: 'Prototype', executors: [{ kind: 'agent', handler: 'claude' }], user: false, within: 'planner_session', optional: true,
    when: 'when needed, in a Claude planner session', does: 'Only when a decision needs to be seen: a throwaway page or state model.', facts: [], settings: [], records: [], loop: null, policy: null,
    overlay_paths: [], revision_policy: null, approval_mode: null, planning_source: null, skills: [],
  });
  assert.deepEqual(view.stages.filter((stage) => stage.policy !== null).map((stage) => stage.id), ['task_check']);
  assert.deepEqual(view.stages.filter((stage) => stage.revision_policy !== null).map((stage) => stage.id), ['plan_revision']);
  assert.deepEqual(view.stages.filter((stage) => stage.approval_mode !== null).map((stage) => [stage.id, stage.approval_mode]), [['approval', { value: 'advisory', from: 'default', setting: null }]]);
  assert.deepEqual(view.stages.filter((stage) => stage.planning_source !== null).map((stage) => [stage.id, stage.planning_source]), [['request', { value: 'planner', from: 'default', setting: null }]]);
  // The request, planner, plan check, revision and approval stages expose the fields an overlay may set.
  assert.deepEqual(view.stages.filter((stage) => stage.overlay_paths.length > 0).map((stage) => [stage.id, stage.overlay_paths]), [['request', ['planning.request.planning_source']], ['planner_session', ['planning.planner_session.skills']], ['task_check', [
    'planning.task_check.enabled', 'planning.task_check.executor', 'planning.task_check.claude.model', 'planning.task_check.claude.effort', 'planning.task_check.claude.max_turns', 'planning.task_check.claude.skills',
    'planning.task_check.codex.model', 'planning.task_check.codex.effort', 'planning.task_check.codex.skills', 'planning.rules_max_bytes',
  ]], ['plan_revision', [
    'planning.plan_revision.enabled', 'planning.plan_revision.executor', 'planning.plan_revision.model', 'planning.plan_revision.effort', 'planning.plan_revision.rounds', 'planning.plan_revision.targeted', 'planning.plan_revision.skills',
  ]], ['approval', ['planning.approval.mode']]]);
  assert.deepEqual(view.stages.find((stage) => stage.id === 'planner_session')!.settings.map(({ name }) => name), ['auto_planner', 'SF_PLANNING_DIR']);
  // Without plan_revision in the registry the cap is null.
  const rounds = (entry: WorkspaceEntry): number | null | undefined => projectWorkflowView('demo', loaded, entry, VIEW_CONFIG).planning!.stages.find((stage) => stage.id === 'plan_revision')!.loop?.rounds;
  assert.equal(rounds(ENTRY), null);
  // The job's nodes are the same with or without planning in the template.
  const bare = buildWorkflow('mini', mini([A]));
  const withPlanning = buildWorkflow('mini', planned([stageLine('s_one')]));
  assert.equal(projectWorkflowView('demo', bare, ENTRY, VIEW_CONFIG).planning, null);
  const { planning: _planning, settings: _settings, ...job } = projectWorkflowView('demo', withPlanning, ENTRY, VIEW_CONFIG);
  const { planning: _none, settings: _noSettings, ...bareJob } = projectWorkflowView('demo', bare, ENTRY, VIEW_CONFIG);
  assert.deepEqual(job, bareJob);
});

test('planning on the Workflow page: each stage\'s agents with their skills, a list with its file, the template\'s, none; ChatGPT\'s only where they differ from the planning copy\'s; the lists in the YAML', async () => {
  // ChatGPT's list: the template's (file null) or the shared settings file's.
  const list = (file: string | null, ...names: string[]): SkillList => ({ names, file, field: 'planning.planner_session.skills' });
  const template = list(null, 'grilling', 'prototype');
  const view = async (overlay?: string, chatGpt: SkillList | undefined = template) => projectWorkflowView('demo', await loadWorkflow('demo', await settings(overlay)), ENTRY, VIEW_CONFIG, chatGpt);
  const skillsIn = (shown: Awaited<ReturnType<typeof view>>, id: string) => shown.planning!.stages.find((stage) => stage.id === id)!.skills;
  const factory = (agent: string, ...skills: string[]) => ({ agent, skills, skills_from: 'step', skills_in: null });
  const none = (agent: string) => ({ agent, skills: [], skills_from: null, skills_in: null });
  const plain = await view();
  assert.deepEqual(plain.planning!.stages.filter((stage) => stage.skills.length > 0).map((stage) => [stage.id, stage.skills]), [
    ['planner_session', [factory('claude', 'grilling', 'prototype')]], ['task_check', [none('claude'), none('codex')]], ['plan_revision', [none('codex')]],
  ]);
  assert.deepEqual((parseYaml(plain.yaml) as { planning: unknown }).planning, { planner_session: { skills: ['grilling', 'prototype'] } });
  const listed = await view('schema_version: 1\nextends: classic\nplanning:\n  task_check: {codex: {skills: []}}\n  plan_revision: {skills: [tdd]}\n  planner_session: {skills: [grilling, tdd]}\n', list('workflows/_shared.yaml', 'tdd'));
  const own = (agent: string, ...skills: string[]) => ({ agent, skills, skills_from: 'step', skills_in: 'overlay' });
  assert.deepEqual(skillsIn(listed, 'task_check'), [none('claude'), own('codex')]);
  assert.deepEqual(skillsIn(listed, 'plan_revision'), [own('codex', 'tdd')]);
  assert.deepEqual(skillsIn(listed, 'planner_session'), [own('claude', 'grilling', 'tdd'), { agent: 'chatgpt', skills: ['tdd'], skills_from: 'step', skills_in: 'shared' }]);
  assert.deepEqual((parseYaml(listed.yaml) as { planning: unknown }).planning, { task_check: { codex: { skills: [] } }, plan_revision: { skills: ['tdd'] }, planner_session: { skills: ['grilling', 'tdd'] } });
  // The same names in another order differ; the same list does not, whatever each comes from.
  const reordered = 'schema_version: 1\nextends: classic\nplanning: {planner_session: {skills: [prototype, grilling]}}\n';
  assert.deepEqual(skillsIn(await view(reordered), 'planner_session'), [own('claude', 'prototype', 'grilling'), factory('chatgpt', 'grilling', 'prototype')]);
  assert.deepEqual(skillsIn(await view(reordered, list('workflows/_shared.yaml', 'prototype', 'grilling')), 'planner_session'), [own('claude', 'prototype', 'grilling')]);
  assert.deepEqual(skillsIn(await view(undefined, list('workflows/_shared.yaml')), 'planner_session'), [factory('claude', 'grilling', 'prototype'), { agent: 'chatgpt', skills: [], skills_from: 'step', skills_in: 'shared' }]);
  assert.deepEqual((await view('schema_version: 1\nextends: classic\nplanning: {task_check: {claude: {skills: []}}}\n')).planning!.stages.find(({ id }) => id === 'task_check')!.skills, [own('claude'), none('codex')]);
});

test('the Workflow page\'s steps (SF-416): what an overlay may set by the executor\'s kind and the step\'s optionality, the origin and the template\'s condition, the effective handlers and the action\'s settings', async () => {
  const overlay = [
    'schema_version: 1', 'extends: classic', 'steps:', '  implement:', '    model: claude-opus-5-5', '  simplify:', '    enabled: false', '  clean:', '    when: {fact: review_enabled, equals: true}',
    'insert_after:', '  - after: clean', '    step: {id: lint_check, executor: command, action: tests, command: tests, lock: null, ports: []}', '',
  ].join('\n');
  const view = projectWorkflowView('demo', await loadWorkflow('demo', await settings(overlay)), ENTRY, VIEW_CONFIG);
  const step = (id: string) => view.nodes.find((node): node is Extract<typeof node, { type: 'step' }> => node.type === 'step' && node.id === id)!;
  const paths = (id: string): string[] => step(id).overlay_paths;
  // An agent step: the agent's fields, enabled only when it is optional.
  const agent = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'principles', 'budget', 'when', 'session', 'escalate'];
  assert.deepEqual(paths('implement'), agent.map((field) => `steps.implement.${field}`));
  assert.deepEqual(paths('simplify'), [...agent, 'enabled'].map((field) => `steps.simplify.${field}`));
  // Design review's launch takes no model: only null there, as on a step that is no agent's.
  assert.deepEqual(paths('design_review'), [...agent, 'enabled'].map((field) => `steps.design_review.${field}${field === 'model' ? ' (null only)' : ''}`));
  // A command step: the agent's list with model and effort null only, session fresh only and escalate false only, then command, lock and ports.
  const limited = (id: string, fields: string[]): string[] => fields.map((field) => `steps.${id}.${field}${{ model: ' (null only)', effort: ' (null only)', session: ' (fresh only)', escalate: ' (false only)' }[field] ?? ''}`);
  assert.deepEqual(paths('tests'), limited('tests', [...agent, 'command', 'lock', 'ports']));
  // A builtin and a human step: the agent's list, limited alike; an optional builtin step adds enabled.
  assert.deepEqual(paths('clean'), limited('clean', agent));
  assert.deepEqual(paths('review_stop'), limited('review_stop', agent));
  assert.deepEqual(paths('handover'), limited('handover', [...agent, 'enabled']));
  // An inserted step: its insert_after entry's step; the template's are template steps.
  assert.deepEqual([step('lint_check').origin, paths('lint_check'), step('clean').origin], ['inserted', ['insert_after[].step'], 'template']);
  // The template's condition beside the effective one: clean's changed, fix's kept, an inserted one's none.
  assert.deepEqual([step('clean').when, step('clean').template_when], ['review_enabled = true', null]);
  assert.deepEqual([step('fix').when, step('fix').template_when], ['fix_due = true', 'fix_due = true']);
  assert.equal(step('lint_check').template_when, null);
  // The effective bindings: Implement's and Fix's handlers, a command's, the literal model the overlay set and simplify off.
  assert.deepEqual([step('implement').executor_handler, step('implement').action_handler, step('fix').action_handler, step('tests').executor_handler], ['claude', 'implement', 'fix', 'command']);
  assert.deepEqual([step('implement').model, step('simplify').enabled], ['claude-opus-5-5', false]);
  assert.deepEqual(step('implement').action_settings, [{ field: 'model', setting: 'SF_MODEL' }, { field: 'max_turns', setting: 'SF_MAX_TURNS' }, { field: 'turn_limit_continues', setting: 'SF_TURN_LIMIT_CONTINUES' }]);
  // Each cap resolved: review_fix's SF_MAX_ITERATIONS by the job's limit of review rounds, the numbers as they are.
  assert.deepEqual(view.transitions.slice(0, 5).map((edge) => [edge.id, edge.resolved_cap]), [['review_fix', 3], ['simplify_failed', null], ['tests_fix', 2], ['e2e_fix', 2], ['last_review_triage_fix', 1]]);
  // The 38 stock command edges after them, uncapped (cap: null).
  assert.deepEqual(view.transitions.slice(5).map((edge) => [edge.cap, edge.resolved_cap]), Array.from({ length: 38 }, () => [null, null]));
  assert.equal(projectWorkflowView('demo', await loadWorkflow('demo', await settings(overlay)), ENTRY, { ...VIEW_CONFIG, maxIterations: 8, sources: { ...settingSources({}), SF_MAX_ITERATIONS: 'environment' } }).transitions[0]!.resolved_cap, 8);
  // A workflow loaded without its template layer: every step counts as the template's.
  const flat = projectWorkflowView('demo', { workflow: (await loadWorkflow('demo', await settings())).workflow, template: 'classic.yaml', layers: () => [] }, ENTRY, VIEW_CONFIG);
  assert.ok(flat.nodes.every((node) => node.type === 'group' || node.origin === 'template'));
});

test('the plan check\'s policy on the Workflow page (SF-412): each value the overlay states from overlay, each omission inherited from its setting when the environment sets it, else the default naming it', async () => {
  const value = (v: string | null, from: 'overlay' | 'setting' | 'default', setting: string | null = null) => ({ value: v, from, setting });
  // SF_REVIEW_MODEL and SF_CODEX_EFFORT set; the rest left to their defaults.
  const config: WorkflowViewConfig = {
    ...VIEW_CONFIG, reviewModel: 'claude-opus-4-1', codexEffort: 'medium',
    sources: { ...settingSources({}), SF_REVIEW_MODEL: 'environment', SF_CODEX_EFFORT: 'environment' },
  };
  assert.deepEqual(workflowCheckSettings(config).reviewEffort, { value: 'high', set: false });
  const inherited = (await loadWorkflow('demo', await settings())).workflow;
  const policyOf = (loaded: Template, given: WorkflowViewConfig = config) => projectWorkflowView('demo', { workflow: loaded, template: 'classic.yaml', layers: () => [] }, ENTRY, given).planning!.stages.find((stage) => stage.id === 'task_check')!.policy;
  assert.deepEqual(policyOf(inherited), {
    enabled: value('on', 'default'), automatic: value('on', 'default', 'SF_TASK_CHECK_AUTO'), executor: value('default', 'default'), codex_beside: value('off', 'default', 'SF_TASK_CHECK_CODEX'),
    claude: { model: value('claude-opus-4-1', 'setting', 'SF_REVIEW_MODEL'), effort: value('high', 'default', 'SF_REVIEW_EFFORT'), max_turns: value('30', 'default', 'SF_TASK_CHECK_MAX_TURNS') },
    codex: { model: value(null, 'default', 'SF_CODEX_MODEL'), effort: value('medium', 'setting', 'SF_CODEX_EFFORT') },
    rules_max_bytes: value('49152', 'default', 'SF_RULES_MAX_BYTES'),
  });
  // Stated by the overlay: from overlay, a model with a path's shape not shown; an explicit executor drops SF_TASK_CHECK_CODEX.
  const stated = (await loadWorkflow('demo', await settings(policyOverlay(['enabled: false', 'executor: codex', 'claude: {effort: low}', 'codex: {model: org/team/model, effort: xhigh}'])))).workflow;
  assert.deepEqual(policyOf(stated), {
    enabled: value('off', 'overlay'), automatic: value('on', 'default', 'SF_TASK_CHECK_AUTO'), executor: value('codex', 'overlay'), codex_beside: null,
    claude: { model: value('claude-opus-4-1', 'setting', 'SF_REVIEW_MODEL'), effort: value('low', 'overlay'), max_turns: value('30', 'default', 'SF_TASK_CHECK_MAX_TURNS') },
    codex: { model: value(NOT_SHOWN, 'overlay'), effort: value('xhigh', 'overlay') },
    rules_max_bytes: value('49152', 'default', 'SF_RULES_MAX_BYTES'),
  });
  // A Config without sources (one made by hand): every inherited value counts as a default; the overlay's still show.
  const bare = projectWorkflowView('demo', { workflow: stated, template: 'classic.yaml', layers: () => [] }, ENTRY, VIEW_CONFIG).planning!.stages.find((stage) => stage.id === 'task_check')!.policy!;
  assert.deepEqual([bare.automatic, bare.claude.model, bare.codex.effort], [value('on', 'default', 'SF_TASK_CHECK_AUTO'), value(null, 'default', 'SF_REVIEW_MODEL'), value('xhigh', 'overlay')]);
  // The YAML pane: the declared policy under planning.task_check, the model filtered; none without one.
  const yaml = projectWorkflowView('demo', { workflow: stated, template: 'classic.yaml', layers: () => [] }, ENTRY, config).yaml;
  assert.match(yaml, /\nplanning:\n {2}task_check:\n {4}enabled: false\n {4}executor: codex\n {4}claude:\n {6}effort: low\n {4}codex:\n {6}model: "<may be a path: not shown>"\n {6}effort: xhigh\n/);
  assert.ok(!yaml.includes('org/team'));
  assert.ok(!projectWorkflowView('demo', { workflow: inherited, template: 'classic.yaml', layers: () => [] }, ENTRY, config).yaml.includes('task_check'));
});

// The two numbers of the planning a settings file may state: the budget of rule files and the turns of
// the plan check's Claude, each left out when undefined.
const numbersFile = (base: string, bytes?: number | string, turns?: number | string): string => [
  'schema_version: 1', `extends: ${base}`, 'planning:', ...(bytes === undefined ? [] : [`  rules_max_bytes: ${bytes}`]), ...(turns === undefined ? [] : ['  task_check:', '    claude:', `      max_turns: ${turns}`]), '',
].join('\n');

test('the budget of rule files and the turns of the plan check: from the workspace\'s file, from the shared one, the own over the shared one by one, from neither; the plan check\'s policy, the budget of a Start, the page with each origin and its YAML; the snapshot stays the same', async () => {
  const value = (v: string, from: string, setting: string | null = null) => ({ value: v, from, setting });
  const [OWN, SHARED] = ['workflows/demo.yaml', 'workflows/_shared.yaml'];
  const both = numbersFile('classic', 409_600, 100);
  const config: WorkflowViewConfig = { ...VIEW_CONFIG, taskCheckMaxTurns: 45, rulesMaxBytes: 60_000, sources: { ...settingSources({}), SF_TASK_CHECK_MAX_TURNS: 'environment', SF_RULES_MAX_BYTES: 'environment' } };
  const set = { turns: value('45', 'setting', 'SF_TASK_CHECK_MAX_TURNS'), bytes: value('60000', 'setting', 'SF_RULES_MAX_BYTES') };
  // The settings folder, then the number of each with the file that states it (undefined: neither does), the page's two values and the planning in its YAML beside the template's list for the planner.
  const cases: Array<[string, { turns?: number; bytes?: [number, string]; page: { turns: unknown; bytes: unknown }; yaml: unknown }]> = [
    [await settings(), { page: set, yaml: {} }],
    [await settings(both), { turns: 100, bytes: [409_600, OWN], page: { turns: value('100', 'overlay'), bytes: value('409600', 'overlay') }, yaml: { rules_max_bytes: 409_600, task_check: { claude: { max_turns: 100 } } } }],
    [await sharing(both), { turns: 100, bytes: [409_600, SHARED], page: { turns: value('100', 'shared'), bytes: value('409600', 'shared') }, yaml: { rules_max_bytes: 409_600, task_check: { claude: { max_turns: 100 } } } }],
    [await sharing(both, numbersFile('shared', 1)), { turns: 100, bytes: [1, OWN], page: { turns: value('100', 'shared'), bytes: value('1', 'overlay') }, yaml: { rules_max_bytes: 1, task_check: { claude: { max_turns: 100 } } } }],
    [await sharing(both, numbersFile('shared', undefined, 1)), { turns: 1, bytes: [409_600, SHARED], page: { turns: value('1', 'overlay'), bytes: value('409600', 'shared') }, yaml: { rules_max_bytes: 409_600, task_check: { claude: { max_turns: 1 } } } }],
    // The most each may be, and one alone.
    [await settings(numbersFile('classic', 16_777_216, 100_000)), { turns: 100_000, bytes: [16_777_216, OWN], page: { turns: value('100000', 'overlay'), bytes: value('16777216', 'overlay') }, yaml: { rules_max_bytes: 16_777_216, task_check: { claude: { max_turns: 100_000 } } } }],
    [await settings(numbersFile('classic', 5)), { bytes: [5, OWN], page: { ...set, bytes: value('5', 'overlay') }, yaml: { rules_max_bytes: 5 } }],
    // A file that extends the template takes nothing of the shared one.
    [await sharing(both, 'schema_version: 1\nextends: classic\n'), { page: set, yaml: {} }],
  ];
  for (const [root, expected] of cases) {
    const loaded = await loadWorkflow('demo', root);
    const policy = await resolveTaskCheckPolicy('demo', root);
    assert.deepEqual(policy, {
      ...DEFAULT_TASK_CHECK_POLICY, claude: expected.turns === undefined ? {} : { max_turns: expected.turns }, ...(expected.bytes === undefined ? {} : { rulesMaxBytes: expected.bytes[0] }),
    });
    const [bytes, file] = expected.bytes ?? [];
    assert.deepEqual(await rulesBudget('demo', root, 70_000), file === undefined ? { maxBytes: 70_000 } : { maxBytes: bytes, file });
    const view = projectWorkflowView('demo', loaded, ENTRY, config);
    const shown = view.planning!.stages.find((stage) => stage.id === 'task_check')!.policy!;
    assert.deepEqual({ turns: shown.claude.max_turns, bytes: shown.rules_max_bytes }, expected.page);
    const { planner_session: planner, ...own } = (parseYaml(view.yaml) as { planning: Record<string, unknown> }).planning;
    assert.deepEqual([own, planner], [expected.yaml, { skills: DEFAULT_ROLES.planner }]);
    // The merged document passes the effective checks read back as a value.
    assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(loaded.workflow))), loaded.workflow);
  }
  // The setting's default, where neither a file nor the environment has a number.
  const plain = projectWorkflowView('demo', await loadWorkflow('demo', await settings()), ENTRY, { ...VIEW_CONFIG, sources: settingSources({}) }).planning!.stages.find((stage) => stage.id === 'task_check')!.policy!;
  assert.deepEqual([plain.claude.max_turns, plain.rules_max_bytes], [value('30', 'default', 'SF_TASK_CHECK_MAX_TURNS'), value('49152', 'default', 'SF_RULES_MAX_BYTES')]);
  // sf workflow validate prints both, read back the same.
  const printedOut = sf(['workflow', 'validate', 'demo'], await registered(both));
  assert.deepEqual([printedOut.status, printedOut.stderr], [0, '']);
  assert.deepEqual(validateEffectiveWorkflow(parseYaml(printedOut.stdout)), printed((await loadWorkflow('demo', await settings(both))).workflow));
  // A job's snapshot has neither.
  const [without, numbered] = [await prepare(), await prepare({ overlay: both })];
  assert.deepEqual([numbered.bytes, numbered.digest], [without.bytes, without.digest]);
});

test('the budget of rule files and the turns of the plan check refused at their line: out of bounds, no whole number, turns under codex, in a template, for a template without planning; a Start\'s budget says so as rules_failed, and asks for no rounds of the plan revision and no installed skill', async () => {
  const refusal = async (text: string): Promise<string[]> => failure(async () => loadWorkflow('demo', await settings(text)));
  for (const [bad, message] of [[0, 'Must be at least 1.'], [16_777_217, 'Must be at most 16777216.'], ['many', 'Expected number.'], [1.5, 'Expected int.'], ['null', 'Expected number.']] as const) {
    const text = numbersFile('classic', bad);
    assert.deepEqual(await refusal(text), [`workflows/demo.yaml:${at(text, 'rules_max_bytes')}: planning.rules_max_bytes: ${message}`], String(bad));
  }
  for (const [bad, message] of [[0, 'Must be at least 1.'], [100_001, 'Must be at most 100000.'], ['many', 'Expected number.'], [1.5, 'Expected int.']] as const) {
    const text = numbersFile('classic', undefined, bad);
    assert.deepEqual(await refusal(text), [`workflows/demo.yaml:${at(text, 'max_turns')}: planning.task_check.claude.max_turns: ${message}`], String(bad));
  }
  const codex = policyOverlay(['codex: {max_turns: 5}']);
  assert.deepEqual(await refusal(codex), [`workflows/demo.yaml:${at(codex, 'max_turns')}: planning.task_check.codex.max_turns: Unknown field.`]);
  // A template states neither.
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const budgeted = classic.replace('planning:\n', 'planning:\n  rules_max_bytes: 5\n');
  assert.deepEqual(failureSync(() => buildWorkflow('classic', budgeted)), [`classic.yaml:${at(budgeted, 'rules_max_bytes')}: planning.rules_max_bytes: Unknown field.`]);
  const turned = classic.replace('    - id: task_check\n', '    - id: task_check\n      claude: {max_turns: 5}\n');
  assert.deepEqual(failureSync(() => buildWorkflow('classic', turned)), [`classic.yaml:${at(turned, 'max_turns: 5')}: planning.stages.5.claude.max_turns: Unknown field.`]);
  // The budget needs a planning, and no stage of it.
  const mine = numbersFile('mini', 5);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: mine })), [`workflows/demo.yaml:${at(mine, 'rules_max_bytes')}: planning.rules_max_bytes: The template has no planning section.`]);
  const stageless = buildWorkflow('mini', planned([stageLine('s_one')]), { workspace: 'demo', text: mine });
  assert.deepEqual([stageless.workflow.planning!.rules_max_bytes, policyOf(stageless)], [5, { ...DEFAULT_TASK_CHECK_POLICY, rulesMaxBytes: 5 }]);

  const broken = numbersFile('classic', 16_777_217);
  await assert.rejects(rulesBudget('demo', await settings(broken), 100), {
    code: 'rules_failed', message: `The plan check settings of demo cannot be read: workflows/demo.yaml:${at(broken, 'rules_max_bytes')}: planning.rules_max_bytes: Must be at most 16777216.`,
  });
  // The revision on without rounds, and a skill nobody installed: the plan check's reader refuses the first.
  const open = await settings(`${numbersFile('classic', 5)}  plan_revision: {enabled: true}\n  task_check: {claude: {skills: [nobody-has-it]}}\n`);
  await assert.rejects(resolveTaskCheckPolicy('demo', open), WorkflowError);
  assert.deepEqual(await rulesBudget('demo', open, 100), { maxBytes: 5, file: 'workflows/demo.yaml' });
});

// A workspace overlay's plan revision patch, its lines under planning.plan_revision.
const revisionOverlay = (lines: string[], template = 'classic'): string => ['schema_version: 1', `extends: ${template}`, 'planning:', '  plan_revision:', ...lines.map((line) => `    ${line}`), ''].join('\n');
const revisionStage = (workflow: Template) => workflow.planning!.stages.find((stage) => stage.id === 'plan_revision')!;

test('the plan revision\'s patch: an overlay patches the plan_revision stage field by field; sf workflow validate prints them in the stage, read back the same; the other stages, the job and its snapshot stay; a Task cannot override it', async () => {
  const declared = (await loadWorkflow('demo', await settings())).workflow;
  const text = revisionOverlay(['enabled: true', 'executor: codex', 'model: gpt-5.1-codex', 'effort: high', 'rounds: 3']);
  const loaded = (await loadWorkflow('demo', await settings(text))).workflow;
  const { enabled, executor, model, effort, rounds, ...rest } = revisionStage(loaded);
  assert.deepEqual([enabled, executor, model, effort, rounds], [true, 'codex', 'gpt-5.1-codex', 'high', 3]);
  assert.deepEqual(rest, revisionStage(declared));
  const others = (workflow: Template) => workflow.planning!.stages.filter((stage) => stage.id !== 'plan_revision');
  assert.deepEqual(others(loaded), others(declared));
  assert.deepEqual([loaded.flow, loaded.bindings, loaded.limits], [declared.flow, declared.bindings, declared.limits]);
  // Rounds alone: only that field is set.
  const partial = revisionStage((await loadWorkflow('demo', await settings(revisionOverlay(['rounds: 1'])))).workflow);
  assert.deepEqual([partial.enabled, partial.executor, partial.model, partial.effort, partial.rounds], [undefined, undefined, undefined, undefined, 1]);
  // sf workflow validate: the stage's own lines, keys sorted, between its item and the next stage's.
  const result = sf(['workflow', 'validate', 'demo'], await registered(text));
  assert.deepEqual([result.status, result.stderr], [0, '']);
  const lines = result.stdout.split('\n');
  const stage = lines.indexOf('      id: plan_revision');
  const next = lines.indexOf('      id: approval');
  assert.ok(lines.indexOf('planning:') < stage && stage < next && next < lines.indexOf('flow:'));
  const own = lines.slice(lines.flatMap((line, index) => (line.startsWith('    - ') && index <= stage ? [index] : [])).at(-1)!, next).join('\n');
  for (const line of ['effort: high', 'enabled: true', 'executor: codex', 'model: gpt-5.1-codex', 'rounds: 3']) {
    assert.match(own, new RegExp(`\\n {6}${line}\\n`), line);
  }
  assert.deepEqual(validateEffectiveWorkflow(parseYaml(result.stdout)), printed(loaded));
  // The job's snapshot leaves planning out: the same bytes and digest.
  const plain = await prepare();
  const revised = await prepare({ overlay: text });
  assert.deepEqual([revised.bytes, revised.digest], [plain.bytes, plain.digest]);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text), taskWorkflow(taskText('overrides: plan_revision:model=opus'), TASK))), [`${TASK}: overrides entry 1: Unknown step.`]);
});

test('the plan revision\'s patch: wrong types, unknown fields, an executor other than Codex, a model\'s form, Codex\'s effort ladder and rounds of 0, 6 and 1.5 refused at their overlay fields, no value quoted; a template without the stage is refused at planning.plan_revision; a template cannot declare the patch', async () => {
  const text = revisionOverlay(['enabled: "yes"', 'executor: claude', 'model: "two words"', 'effort: max', 'rounds: 0', 'force_majors: true', 'label: Mine']);
  const refused = await failure(async () => loadWorkflow('demo', await settings(text)));
  assert.deepEqual(refused, [
    `workflows/demo.yaml:${at(text, 'enabled')}: planning.plan_revision.enabled: Expected boolean.`,
    `workflows/demo.yaml:${at(text, 'executor')}: planning.plan_revision.executor: Expected "codex".`,
    `workflows/demo.yaml:${at(text, 'model')}: planning.plan_revision.model: ${MODEL_FORM}`,
    `workflows/demo.yaml:${at(text, 'effort')}: planning.plan_revision.effort: Expected "low" or "medium" or "high" or "xhigh".`,
    `workflows/demo.yaml:${at(text, 'rounds')}: planning.plan_revision.rounds: Must be at least 1.`,
    `workflows/demo.yaml:${at(text, 'force_majors')}: planning.plan_revision.force_majors: Unknown field.`,
    `workflows/demo.yaml:${at(text, 'label')}: planning.plan_revision.label: Unknown field.`,
  ]);
  assert.ok(refused.every((line) => !line.includes('two words') && !line.includes('Mine') && !line.includes('yes')));
  for (const [value, message] of [['6', 'Must be at most 5.'], ['1.5', 'Expected int.'], ['"2"', 'Expected number.']] as const) {
    const bad = revisionOverlay([`rounds: ${value}`]);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(bad))), [`workflows/demo.yaml:${at(bad, 'rounds')}: planning.plan_revision.rounds: ${message}`], value);
  }
  for (const value of ['1', '5']) {
    assert.equal(revisionStage((await loadWorkflow('demo', await settings(revisionOverlay([`rounds: ${value}`])))).workflow).rounds, Number(value));
  }
  const typed = 'schema_version: 1\nextends: classic\nplanning:\n  plan_revision: [rounds]\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(typed))), [`workflows/demo.yaml:${at(typed, 'plan_revision')}: planning.plan_revision: Expected object.`]);
  // A template without a plan_revision stage refuses the patch at the overlay's planning.plan_revision.
  const overlay = revisionOverlay(['rounds: 2'], 'mini');
  const message = `workflows/demo.yaml:${at(overlay, 'plan_revision')}: planning.plan_revision: The template has no plan_revision planning stage.`;
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: overlay })), [message]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('task_check')]), { workspace: 'demo', text: overlay })), [message]);
  assert.equal(revisionStage(buildWorkflow('mini', planned([stageLine('plan_revision')]), { workspace: 'demo', text: overlay }).workflow).rounds, 2);
  // A template's own declarations stay strict: rounds on its plan_revision stage is an unknown field.
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const declaring = classic.replace('    - id: plan_revision\n', '    - id: plan_revision\n      rounds: 2\n');
  assert.notEqual(declaring, classic);
  const index = PLANNING_STAGES.indexOf('plan_revision');
  assert.deepEqual(failureSync(() => buildWorkflow('classic', declaring)), [`classic.yaml:${at(declaring, 'rounds: 2')}: planning.stages.${index}.rounds: Unknown field.`]);
  // An effective workflow read back: the patch on plan_revision alone, its executor Codex only.
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings())).workflow)) as Template;
  value.planning!.stages[PLANNING_STAGES.indexOf('task_check')]!.rounds = 2;
  value.planning!.stages[index]!.executor = 'claude';
  value.planning!.stages[index]!.claude = { model: 'opus' };
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), [
    `workflow: planning.stages.${PLANNING_STAGES.indexOf('task_check')}.rounds: Unknown field.`,
    `workflow: planning.stages.${index}.claude: Unknown field.`,
    `workflow: planning.stages.${index}.executor: Expected "codex".`,
  ]);
});

test('the sensitive patterns of a plan revision: the policy of the plan check carries reviews.sensitive_paths of the workspace\'s default workflow, an empty list too; they take the place of the factory\'s own list, which counts where the setting is absent', async () => {
  const reviews = (base: string, list?: string): string => differences(base, ...(list === undefined ? [] : [`reviews: {sensitive_paths: ${list}}`]));
  const own = ['env/**'];
  const cases: Array<[root: string, inPolicy: string[] | undefined]> = [
    [await settings(), undefined],
    [await settings(reviews('classic')), undefined],
    [await settings(reviews('classic', '["conf/**", "*.pem"]')), ['conf/**', '*.pem']],
    [await settings(reviews('classic', '[]')), []],
    [await sharing(reviews('classic', '["shared/**"]')), ['shared/**']],
    [await sharing(reviews('classic', '["shared/**"]'), reviews('shared')), ['shared/**']],
    [await sharing(reviews('classic', '["shared/**"]'), reviews('shared', '[]')), []],
    // The other settings of reviews say nothing about them.
    [await settings(differences('classic', 'reviews: {gate_level: full}')), undefined],
  ];
  for (const [root, inPolicy] of cases) {
    const policy = await resolveTaskCheckPolicy('demo', root);
    assert.deepEqual(policy, { ...DEFAULT_TASK_CHECK_POLICY, ...(inPolicy === undefined ? {} : { sensitivePaths: inPolicy }) });
    const stance = revisionStance(true, { kind: 'on', policy }, { planRevision: { rounds: 2, forceMajors: false } });
    const base = { gate: GATE_ON, model: undefined, timeoutMs: 1000, maxTokens: 50, sensitivePaths: own };
    assert.deepEqual(revisionCodexSettings(base, stance.policy!).sensitivePaths, inPolicy ?? own);
  }
});

test('the plan revision\'s targeted: off without a word and with an explicit false; the shared file\'s true is inherited and the workspace\'s own value wins; it turns no revision on; a wrong type and a wrong stage are refused; the page lists its path and shows it in the YAML alone', async () => {
  const lines = (base: string, ...fields: string[]): string => revisionOverlay(fields, base);
  const entry = { rounds: 2, forceMajors: false };
  const resolved = async (root: string, registered = true) => {
    const { enabled, rounds, targeted } = revisionPolicy((await resolveTaskCheckPolicy('demo', root)).revisionPatch, registered ? entry : undefined);
    return { enabled, rounds, targeted };
  };
  const on = lines('classic', 'targeted: true');
  assert.deepEqual(await resolved(await settings()), { enabled: true, rounds: 2, targeted: false });
  assert.deepEqual(await resolved(await settings(lines('classic', 'targeted: false'))), { enabled: true, rounds: 2, targeted: false });
  assert.deepEqual(await resolved(await settings(on)), { enabled: true, rounds: 2, targeted: true });
  // The shared file: read by a workspace without a file and by one that extends it, whose own value wins.
  assert.deepEqual(await resolved(await sharing(on)), { enabled: true, rounds: 2, targeted: true });
  assert.deepEqual(await resolved(await sharing(on, lines('shared', 'rounds: 4'))), { enabled: true, rounds: 4, targeted: true });
  assert.deepEqual(await resolved(await sharing(on, lines('shared', 'targeted: false'))), { enabled: true, rounds: 2, targeted: false });
  assert.deepEqual(await resolved(await sharing(lines('classic', 'targeted: false'), lines('shared', 'targeted: true'))), { enabled: true, rounds: 2, targeted: true });
  // Enablement stays with enabled and the registry's plan_revision.
  assert.deepEqual(await resolved(await settings(on), false), { enabled: false, rounds: undefined, targeted: true });
  assert.deepEqual(await resolved(await settings(lines('classic', 'enabled: false', 'targeted: true'))), { enabled: false, rounds: 2, targeted: true });
  for (const value of ['"yes"', '1', 'null']) {
    const bad = lines('classic', `targeted: ${value}`);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(bad))), [`workflows/demo.yaml:${at(bad, 'targeted')}: planning.plan_revision.targeted: Expected boolean.`], value);
  }
  const elsewhere = 'schema_version: 1\nextends: classic\nplanning:\n  task_check: {targeted: true}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(elsewhere))), [`workflows/demo.yaml:${at(elsewhere, 'targeted')}: planning.task_check.targeted: Unknown field.`]);
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings(on))).workflow)) as Template;
  assert.equal(validateEffectiveWorkflow(value).planning!.stages[PLANNING_STAGES.indexOf('plan_revision')]!.targeted, true);
  value.planning!.stages[PLANNING_STAGES.indexOf('approval')]!.targeted = true;
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), [`workflow: planning.stages.${PLANNING_STAGES.indexOf('approval')}.targeted: Unknown field.`]);
  // The Workflow page: declared values stand in its YAML; the stage's policy has no row for it.
  for (const [text, declared] of [[undefined, undefined], [on, { targeted: true }], [lines('classic', 'targeted: false', 'rounds: 3'), { rounds: 3, targeted: false }]] as const) {
    const view = projectWorkflowView('demo', await loadWorkflow('demo', await settings(text)), ENTRY, VIEW_CONFIG);
    assert.deepEqual((parseYaml(view.yaml) as { planning: Record<string, unknown> }).planning.plan_revision, declared);
    const stage = view.planning!.stages.find((each) => each.id === 'plan_revision')!;
    assert.ok(stage.overlay_paths.includes('planning.plan_revision.targeted'));
    assert.deepEqual(Object.keys(stage.revision_policy!).toSorted(), ['effort', 'enabled', 'executor', 'force_majors', 'model', 'rounds']);
  }
});

test('the plan revision\'s cap (loadWorkflow\'s caps): an explicit enabled without rounds takes workspaces.json\'s plan_revision.rounds, read only then; without one, or with a registry that cannot be read, refused at planning.plan_revision.rounds where plan_revision stands; structural loads and job snapshots never look', async () => {
  const enabledOnly = revisionOverlay(['enabled: true']);
  const where = at(enabledOnly, 'plan_revision');
  const missing = [`workflows/demo.yaml:${where}: planning.plan_revision.rounds: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.`];
  const unreadable = [`workflows/demo.yaml:${where}: planning.plan_revision.rounds: Workspace registry is unreadable or invalid.`];
  const root = await settings(enabledOnly);
  const load = (caps: Parameters<typeof loadWorkflow>[4], supplied?: { text: string }, folder = root) => loadWorkflow('demo', folder, undefined, supplied, caps);
  // Structural only (no caps): it loads.
  assert.equal(revisionStage((await load(undefined)).workflow).enabled, true);
  // The caller's rounds.
  assert.deepEqual(await failure(() => load({ rounds: undefined })), missing);
  assert.equal(revisionStage((await load({ rounds: 2 })).workflow).enabled, true);
  // The registry: none, an entry without plan_revision, another workspace's, then the workspace's own.
  const registry = async (text: string): Promise<void> => writeFile(join(root, 'workspaces.json'), text);
  assert.deepEqual(await failure(() => load('registry')), missing);
  await registry('{"workspaces":{"demo":{"read_checkout":"/nonexistent"},"other":{"read_checkout":"/nonexistent","plan_revision":{"rounds":2}}}}');
  assert.deepEqual(await failure(() => load('registry')), missing);
  await registry('{"workspaces":{"demo":{"read_checkout":"/nonexistent","plan_revision":{"rounds":2}}}}');
  assert.equal(revisionStage((await load('registry')).workflow).enabled, true);
  // Unreadable or invalid: not JSON, an unknown key, a folder in its place.
  for (const bad of ['not json', '{"workspaces":{},"colour":1}']) {
    await registry(bad);
    assert.deepEqual(await failure(() => load('registry')), unreadable, bad);
  }
  const folder = await settings(enabledOnly);
  await mkdir(join(folder, 'workspaces.json'));
  assert.deepEqual(await failure(() => load('registry', undefined, folder)), unreadable);
  // Read only when needed: with the invalid registry, an overlay that needs no cap loads (rounds of
  // its own, rounds alone, a disablement, a model alone, none).
  await registry('not json');
  for (const text of [revisionOverlay(['enabled: true', 'rounds: 1']), revisionOverlay(['rounds: 4']), revisionOverlay(['enabled: false']), revisionOverlay(['model: gpt-5.1-codex'])]) {
    assert.ok((await load('registry', { text })).workflow.planning, text);
  }
  assert.ok((await loadWorkflow('demo', await settings(), undefined, undefined, 'registry')).workflow.planning);
  // The supplied text is the one checked, whatever the file holds.
  const fine = await settings(revisionOverlay(['rounds: 2']));
  assert.deepEqual(await failure(() => load({ rounds: undefined }, { text: enabledOnly }, fine)), missing);
  // sf workflow validate checks it against the entry it read: refused without the entry's plan_revision, exit 1; printed with it.
  const refused = sf(['workflow', 'validate', 'demo'], await registered(enabledOnly));
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', `${missing[0]}\n`]);
  const printed = sf(['workflow', 'validate', 'demo'], await registered(enabledOnly, '{"workspaces":{"demo":{"read_checkout":"/nonexistent","test_command":"npm test","plan_revision":{"rounds":3}}}}'));
  assert.deepEqual([printed.status, printed.stderr], [0, '']);
  // A job's snapshot checks the structure alone: with the registry's fallback gone, the same bytes and digest.
  const plain = await prepare();
  const without = await prepare({ overlay: enabledOnly });
  assert.deepEqual([without.bytes, without.digest], [plain.bytes, plain.digest]);
});

const approvalOverlay = (lines: string[], template = 'classic'): string => ['schema_version: 1', `extends: ${template}`, 'planning:', '  approval:', ...lines.map((line) => `    ${line}`), ''].join('\n');
const approvalStage = (workflow: Template) => workflow.planning!.stages.find((stage) => stage.id === 'approval')!;
// The fields sf workflow validate prints at the approval stage's own level, between its item and the next stage's.
function approvalLines(stdout: string): string[] {
  const lines = stdout.split('\n');
  const stage = lines.indexOf('      id: approval');
  const first = lines.flatMap((line, index) => (line.startsWith('    - ') && index <= stage ? [index] : [])).at(-1)!;
  return lines.slice(first, lines.indexOf('      id: queue')).filter((line) => /^( {4}- | {6})mode: /.test(line)).map((line) => line.trim().replace(/^- /, ''));
}

test('the plan approval\'s mode: omitted it is advisory, stated by no field (the default\'s source) and printed by sf workflow validate; advisory and required are merged onto the approval stage alone; a workflow without the stage is advisory; the job snapshot\'s bytes and digest stay; a Task cannot override it', async () => {
  const plain = (await loadWorkflow('demo', await settings())).workflow;
  const empty = (await loadWorkflow('demo', await settings(approvalOverlay([]).replace('  approval:\n', '  approval: {}\n')))).workflow;
  for (const workflow of [plain, empty]) {
    assert.equal(Object.hasOwn(approvalStage(workflow), 'mode'), false);
    assert.equal(approvalMode(workflow), 'advisory');
  }
  assert.deepEqual(empty, plain);
  for (const [overlay, mode] of [[undefined, 'advisory'], [approvalOverlay(['mode: advisory']), 'advisory'], [approvalOverlay(['mode: required']), 'required']] as const) {
    const loaded = (await loadWorkflow('demo', await settings(overlay))).workflow;
    assert.equal(approvalMode(loaded), mode);
    if (overlay !== undefined) {
      const { mode: stated, ...rest } = approvalStage(loaded);
      assert.equal(stated, mode);
      assert.deepEqual(rest, approvalStage(plain));
      const others = (workflow: Template) => workflow.planning!.stages.filter((stage) => stage.id !== 'approval');
      assert.deepEqual(others(loaded), others(plain));
      assert.deepEqual([loaded.flow, loaded.bindings, loaded.limits], [plain.flow, plain.bindings, plain.limits]);
    }
    // sf workflow validate prints the effective mode in the stage, the default too, and reads back.
    const result = sf(['workflow', 'validate', 'demo'], await registered(overlay));
    assert.deepEqual([result.status, result.stderr, approvalLines(result.stdout)], [0, '', [`mode: ${mode}`]], mode);
    assert.deepEqual(validateEffectiveWorkflow(parseYaml(result.stdout)), printed(loaded, mode));
    // The job's snapshot leaves planning out: the same bytes and digest in every mode.
    const snapshot = await prepare(overlay === undefined ? {} : { overlay });
    const base = await prepare();
    assert.deepEqual([snapshot.bytes, snapshot.digest], [base.bytes, base.digest]);
  }
  assert.equal(approvalMode(buildWorkflow('mini', mini([A])).workflow), 'advisory');
  assert.equal(approvalMode(buildWorkflow('mini', planned([stageLine('task_check')])).workflow), 'advisory');
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(approvalOverlay(['mode: required'])), taskWorkflow(taskText('overrides: approval:enabled=false'), TASK))), [`${TASK}: overrides entry 1: Unknown step.`]);
  assert.throws(() => taskWorkflow(taskText('overrides: approval:mode=advisory'), TASK), /The field must be one of model, effort, executor, enabled, skills\./);
});

test('the plan approval\'s mode: an invalid mode, an unknown key and a template without the stage refused at their overlay fields, no value quoted; a template cannot declare it; required is refused for the factory\'s own workspace, saved, supplied and by sf workflow validate, advisory taken', async () => {
  const text = approvalOverlay(['mode: always', 'label: Mine']);
  const refused = await failure(async () => loadWorkflow('demo', await settings(text)));
  assert.deepEqual(refused, [
    `workflows/demo.yaml:${at(text, 'mode')}: planning.approval.mode: Expected "advisory" or "required".`,
    `workflows/demo.yaml:${at(text, 'label')}: planning.approval.label: Unknown field.`,
  ]);
  assert.ok(refused.every((line) => !line.includes('always') && !line.includes('Mine')));
  for (const value of ['true', '"Required"', 'null']) {
    const bad = approvalOverlay([`mode: ${value}`]);
    assert.equal((await failure(async () => loadWorkflow('demo', await settings(bad)))).length, 1, value);
  }
  // A template without an approval stage refuses the mode at the overlay's planning.approval.
  const overlay = approvalOverlay(['mode: required'], 'mini');
  const message = `workflows/demo.yaml:${at(overlay, 'approval')}: planning.approval: The template has no approval planning stage.`;
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: overlay })), [message]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('task_check')]), { workspace: 'demo', text: overlay })), [message]);
  assert.equal(approvalStage(buildWorkflow('mini', planned([stageLine('approval')]), { workspace: 'demo', text: overlay }).workflow).mode, 'required');
  // A template's own declarations stay strict: mode on its approval stage is an unknown field.
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const declaring = classic.replace('    - id: approval\n', '    - id: approval\n      mode: required\n');
  assert.notEqual(declaring, classic);
  const index = PLANNING_STAGES.indexOf('approval');
  assert.deepEqual(failureSync(() => buildWorkflow('classic', declaring)), [`classic.yaml:${at(declaring, 'mode: required')}: planning.stages.${index}.mode: Unknown field.`]);
  // An effective workflow read back: the mode on the approval stage alone, of the two values.
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings())).workflow)) as Template;
  (value.planning!.stages[PLANNING_STAGES.indexOf('queue')] as { mode?: string }).mode = 'required';
  (value.planning!.stages[index] as { mode?: string }).mode = 'always';
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), [
    `workflow: planning.stages.${index}.mode: Expected "advisory" or "required".`,
    `workflow: planning.stages.${PLANNING_STAGES.indexOf('queue')}.mode: Unknown field.`,
  ]);
  // The factory's own workspace keeps approval advisory: required is refused at planning.approval.mode, saved or supplied.
  const required = approvalOverlay(['mode: required']);
  const factory = [`workflows/software-factory.yaml:${at(required, 'mode')}: planning.approval.mode: The software-factory workspace keeps plan approval advisory.`];
  const factoryRoot = await settings(required, 'software-factory');
  assert.deepEqual(await failure(() => loadWorkflow('software-factory', factoryRoot)), factory);
  assert.deepEqual(await failure(async () => loadWorkflow('software-factory', await settings(), undefined, { text: required })), factory);
  assert.deepEqual(failureSync(() => buildWorkflow('classic', classic, { workspace: 'software-factory', text: required })), factory);
  await writeFile(join(factoryRoot, 'workspaces.json'), '{"workspaces":{"software-factory":{"read_checkout":"/nonexistent"}}}');
  const cli = sf(['workflow', 'validate', 'software-factory'], factoryRoot);
  assert.deepEqual([cli.status, cli.stdout, cli.stderr.trim().split('\n')], [1, '', factory]);
  // Advisory is taken there, and required in any other workspace.
  assert.equal(approvalMode((await loadWorkflow('software-factory', await settings(approvalOverlay(['mode: advisory']), 'software-factory'))).workflow), 'advisory');
  assert.equal(approvalMode((await loadWorkflow('other', await settings(required, 'other'))).workflow), 'required');
});

const requestOverlay = (lines: string[], template = 'classic'): string => ['schema_version: 1', `extends: ${template}`, 'planning:', '  request:', ...lines.map((line) => `    ${line}`), ''].join('\n');
const requestStage = (workflow: Template) => workflow.planning!.stages.find((stage) => stage.id === 'request')!;

test('the plan source: omitted it is planner, stated by no field and printed by sf workflow validate; planner and jira are merged onto the request stage alone; the job snapshot\'s bytes and digest stay; a Task cannot override it', async () => {
  const plain = (await loadWorkflow('demo', await settings())).workflow;
  assert.equal(Object.hasOwn(requestStage(plain), 'planning_source'), false);
  assert.equal(planningSource(plain), 'planner');
  const base = await prepare();
  for (const [overlay, source] of [[undefined, 'planner'], [requestOverlay(['planning_source: planner']), 'planner'], [requestOverlay(['planning_source: jira']), 'jira']] as const) {
    const loaded = (await loadWorkflow('demo', await settings(overlay))).workflow;
    assert.equal(planningSource(loaded), source);
    if (overlay !== undefined) {
      const { planning_source: stated, ...rest } = requestStage(loaded);
      assert.equal(stated, source);
      assert.deepEqual(rest, requestStage(plain));
      const others = (workflow: Template) => workflow.planning!.stages.filter((stage) => stage.id !== 'request');
      assert.deepEqual(others(loaded), others(plain));
      assert.deepEqual([loaded.flow, loaded.bindings, loaded.limits], [plain.flow, plain.bindings, plain.limits]);
    }
    // sf workflow validate prints the effective source in the request stage, the default too, and reads back.
    const result = sf(['workflow', 'validate', 'demo'], await registered(overlay));
    assert.deepEqual([result.status, result.stderr, result.stdout.match(/^ {6}planning_source: .*$/gm)], [0, '', [`      planning_source: ${source}`]], source);
    assert.deepEqual(validateEffectiveWorkflow(parseYaml(result.stdout)), printed(loaded, 'advisory', source));
    // The job's snapshot leaves planning out: the same bytes and digest for every source.
    const snapshot = await prepare(overlay === undefined ? {} : { overlay });
    assert.deepEqual([snapshot.bytes, snapshot.digest], [base.bytes, base.digest]);
    // The workspace's rows read the same source, with no problem.
    assert.deepEqual(await readPlanningSource('demo', await settings(overlay)), { planning_source: source, planning_problem: null });
  }
  // A workflow without a request stage is planner.
  assert.equal(planningSource(buildWorkflow('mini', mini([A])).workflow), 'planner');
  assert.throws(() => taskWorkflow(taskText('overrides: request:planning_source=jira'), TASK), /The field must be one of model, effort, executor, enabled, skills\./);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(requestOverlay(['planning_source: jira'])), taskWorkflow(taskText('overrides: request:enabled=false'), TASK))), [`${TASK}: overrides entry 1: Unknown step.`]);
});

test('the plan source: an invalid value, an unknown key and a template without the request stage refused at their overlay fields, no value quoted; a template cannot declare it; a workflow that does not load is planner with its diagnostics', async () => {
  const text = requestOverlay(['planning_source: confluence', 'label: Mine']);
  const refused = await failure(async () => loadWorkflow('demo', await settings(text)));
  assert.deepEqual(refused, [
    `workflows/demo.yaml:${at(text, 'planning_source')}: planning.request.planning_source: Expected "planner" or "jira".`,
    `workflows/demo.yaml:${at(text, 'label')}: planning.request.label: Unknown field.`,
  ]);
  assert.ok(refused.every((line) => !line.includes('confluence') && !line.includes('Mine')));
  // The workspace's rows: planner, with the diagnostics as the problem.
  assert.deepEqual(await readPlanningSource('demo', await settings(text)), { planning_source: 'planner', planning_problem: refused.join('\n') });
  // A template without a request stage refuses the source at the overlay's planning.request.
  const overlay = requestOverlay(['planning_source: jira'], 'mini');
  const message = `workflows/demo.yaml:${at(overlay, 'request')}: planning.request: The template has no request planning stage.`;
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: overlay })), [message]);
  assert.deepEqual(failureSync(() => buildWorkflow('mini', planned([stageLine('task_check')]), { workspace: 'demo', text: overlay })), [message]);
  assert.equal(requestStage(buildWorkflow('mini', planned([stageLine('request')]), { workspace: 'demo', text: overlay }).workflow).planning_source, 'jira');
  // A template's own declarations stay strict.
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const declaring = classic.replace('    - id: request\n', '    - id: request\n      planning_source: jira\n');
  assert.notEqual(declaring, classic);
  assert.deepEqual(failureSync(() => buildWorkflow('classic', declaring)), [`classic.yaml:${at(declaring, 'planning_source: jira')}: planning.stages.0.planning_source: Unknown field.`]);
  // An effective workflow read back: the source on the request stage alone, of the two values.
  const value = JSON.parse(JSON.stringify((await loadWorkflow('demo', await settings())).workflow)) as Template;
  (value.planning!.stages[0] as { planning_source?: string }).planning_source = 'email';
  (value.planning!.stages[PLANNING_STAGES.indexOf('queue')] as { planning_source?: string }).planning_source = 'jira';
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(value)), [
    'workflow: planning.stages.0.planning_source: Expected "planner" or "jira".',
    `workflow: planning.stages.${PLANNING_STAGES.indexOf('queue')}.planning_source: Unknown field.`,
  ]);
});

test('the plan revision\'s policy (src/plan-revision-settings.ts): the overlay\'s rounds win and an explicit disablement keeps them; enablement inherits the entry\'s plan_revision, rounds alone too; force_majors from the entry alone; model and effort each the overlay\'s, else their setting\'s', () => {
  const entry = { rounds: 4, forceMajors: true };
  const policy = (enabled: boolean, rounds: number | undefined, forceMajors = false, model?: string, effort?: string) => ({ enabled, rounds, forceMajors, model, effort, targeted: false });
  assert.deepEqual(revisionPolicy(undefined, undefined), policy(false, undefined));
  assert.deepEqual(revisionPolicy(undefined, entry), policy(true, 4, true));
  assert.deepEqual(revisionPolicy({ rounds: 2 }, undefined), policy(false, 2));
  assert.deepEqual(revisionPolicy({ rounds: 2 }, entry), policy(true, 2, true));
  assert.deepEqual(revisionPolicy({ enabled: false }, entry), policy(false, 4, true));
  assert.deepEqual(revisionPolicy({ enabled: true }, { rounds: 1, forceMajors: false }), policy(true, 1));
  assert.deepEqual(revisionPolicy({ enabled: true, rounds: 5, model: 'gpt-5.1-codex', effort: 'low' }, undefined), policy(true, 5, false, 'gpt-5.1-codex', 'low'));
  const sourced = (value: unknown, source: string) => ({ value, source });
  assert.deepEqual(sourcedRevisionPolicy({}, undefined, { model: undefined, effort: undefined }), {
    enabled: sourced(false, 'default'), executor: sourced('codex', 'default'), rounds: sourced(null, 'default'), model: sourced(null, 'default'), effort: sourced(null, 'default'), force_majors: sourced(false, 'default'),
  });
  assert.deepEqual(sourcedRevisionPolicy({ rounds: 2 }, { rounds: 4 }, { model: 'gate-model', effort: 'medium' }), {
    enabled: sourced(true, 'workspaces.json'), executor: sourced('codex', 'default'), rounds: sourced(2, 'overlay'), model: sourced('gate-model', 'SF_CODEX_MODEL'),
    effort: sourced('medium', 'SF_CODEX_EFFORT'), force_majors: sourced(false, 'default'),
  });
  assert.deepEqual(sourcedRevisionPolicy({ enabled: false, executor: 'codex', effort: 'xhigh' }, { rounds: 3, forceMajors: true }, { model: 'gate-model', effort: undefined }), {
    enabled: sourced(false, 'overlay'), executor: sourced('codex', 'overlay'), rounds: sourced(3, 'workspaces.json'), model: sourced('gate-model', 'SF_CODEX_MODEL'),
    effort: sourced('xhigh', 'overlay'), force_majors: sourced(true, 'workspaces.json'),
  });
  // The Codex settings of one revision: the gate's, each of model and effort the overlay's when stated.
  const base = { gate: GATE_ON, model: 'gate-model', effort: 'medium' as const, timeoutMs: 1000, maxTokens: 50, overlay: { model: true as const } };
  assert.deepEqual(revisionCodexSettings(base, { model: 'gpt-5.1-codex', effort: undefined }), { gate: GATE_ON, model: 'gpt-5.1-codex', effort: 'medium', timeoutMs: 1000, maxTokens: 50 });
  assert.deepEqual(revisionCodexSettings(base, { model: undefined, effort: 'high' }), { gate: GATE_ON, model: 'gate-model', effort: 'high', timeoutMs: 1000, maxTokens: 50 });
});

test('sf workflow validate: each diagnostic on stderr with its file, line, column and field, exit 1', async () => {
  const text = 'schema_version: 1\nextends: classic\nsteps:\n  codex_gate:\n    effort: max\n  tests:\n    enabled: false\n';
  const result = sf(['workflow', 'validate', 'demo'], await registered(text));
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'workflows/demo.yaml:5:5: steps.codex_gate.effort: Effort must be one of low, medium, high, xhigh.\nworkflows/demo.yaml:7:5: steps.tests.enabled: Only an optional step can be disabled.\n');
  // fix and mr_text of classic.yaml resume implement: one line for both, at the overlay's when.
  const resume = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    when: {fact: fix_due, equals: true}\n';
  const cited = sf(['workflow', 'validate', 'demo'], await registered(resume));
  assert.equal(cited.status, 1);
  assert.equal(cited.stderr, `workflows/demo.yaml:${at(resume, 'when')}: steps.implement.when: The resumed step is conditional.\n`);
  const insert = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: lint, executor: command, action: tests}\n';
  const template = sf(['workflow', 'validate', 'demo'], await registered(insert));
  assert.equal(template.status, 1);
  assert.equal(template.stderr, [
    `workflows/demo.yaml:${at(insert, 'step:')}: insert_after.0.step.command: A command step requires command.`,
    `workflows/demo.yaml:${at(insert, 'step:')}: insert_after.0.step.lock: A command step requires lock.`,
    `workflows/demo.yaml:${at(insert, 'step:')}: insert_after.0.step.ports: A command step requires ports.`,
    '',
  ].join('\n'));
  const broken = 'schema_version: 1\nextends: classic\nsteps:\n  fix:\n    model: opus\n  tests:\n    executor: builtin\n    action: clean\n';
  const inTemplate = sf(['workflow', 'validate', 'demo'], await registered(broken));
  assert.equal(inTemplate.status, 1);
  assert.equal(inTemplate.stderr, [
    `workflows/demo.yaml:${at(broken, 'executor: builtin')}: steps.tests.executor: Only a command step takes command.`,
    `workflows/demo.yaml:${at(broken, 'executor: builtin')}: steps.tests.executor: Only a command step takes lock.`,
    `workflows/demo.yaml:${at(broken, 'executor: builtin')}: steps.tests.executor: Only a command step takes ports.`,
    '',
  ].join('\n'));
  // Every template step and action of the claude binding now breaks; each is cited at the
  // overlay's kind, once.
  const reference = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    claude: {kind: builtin, handler: claude}\n';
  const fromBinding = sf(['workflow', 'validate', 'demo'], await registered(reference));
  assert.equal(fromBinding.status, 1);
  const kindAt = `workflows/demo.yaml:${at(reference, 'kind: builtin')}: bindings.executors.claude.kind: `;
  assert.deepEqual(fromBinding.stderr.split('\n').filter((line) => line !== ''), [
    `${kindAt}Only agent actions take an effort.`,
    `${kindAt}Only an agent step resumes a session.`,
  ]);
});

test('sf workflow validate: registry failures name workspaces.json only, exit 1', async () => {
  const missing = sf(['workflow', 'validate', 'demo'], await settings());
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [1, '', 'workspaces.json: (root): Workspace is not registered.\n']);
  const other = sf(['workflow', 'validate', 'other'], await registered());
  assert.deepEqual([other.status, other.stderr], [1, 'workspaces.json: (root): Workspace is not registered.\n']);
  const inherited = sf(['workflow', 'validate', 'constructor'], await registered());
  assert.deepEqual([inherited.status, inherited.stderr], [1, 'workspaces.json: (root): Workspace is not registered.\n']);
  const broken = sf(['workflow', 'validate', 'demo'], await registered(undefined, '{"workspaces": oops'));
  assert.deepEqual([broken.status, broken.stdout, broken.stderr], [1, '', 'workspaces.json: (root): Workspace registry is unreadable or invalid.\n']);
  const invalid = sf(['workflow', 'validate', 'demo'], await registered(undefined, '{"workspaces":{"demo":{}}}'));
  assert.deepEqual([invalid.status, invalid.stderr], [1, 'workspaces.json: (root): Workspace registry is unreadable or invalid.\n']);
});

test('sf workflow: wrong arguments and invalid names are usage errors with the help, exit 2; sf help lists the command', async () => {
  const config = await registered();
  for (const args of [['workflow'], ['workflow', 'validate'], ['workflow', 'check', 'demo'], ['workflow', 'validate', 'demo', 'quick-look', 'extra'], ['workflow', 'validate', 'demo', 'Quick'], ['workflow', 'validate', 'demo', '../quick'], ['workflow', 'validate', 'Bad_Name'], ['workflow', 'validate', '../demo'], ['workflow', 'validate', '--help']]) {
    const result = sf(args, config);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^sf: (workflow needs validate <workspace> \[<id>\]\.|the (workspace name|workflow ID) must .+\.)\n\nUsage:\n/, args.join(' '));
    assert.ok(result.stderr.includes('\n  sf workflow validate <workspace> [<id>]  '), args.join(' '));
  }
  const help = sf(['help'], config);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('\n  sf workflow validate <workspace> [<id>]               Check the workspace\'s workflow'));
});

// A Task file's text with extra front-matter lines.
const taskText = (...lines: string[]): string => ['---', 'ticket: T-1', 'title: Task', 'base: main', ...lines, '---', '', '# T-1: Task', ''].join('\n');
const TASK = '.software-factory/T-1.md';

// The step with an ID anywhere in a flow.
function stepOf(workflow: Template, id: string): Step {
  const find = (group: Group): Step | undefined => group.children.map((child) => (isGroup(child) ? find(child) : child.id === id ? child : undefined)).find((step) => step !== undefined);
  return find(workflow.flow) ?? assert.fail(`no step ${id}`);
}

const WORKSPACE: Workspace = { name: 'demo', readCheckout: '/repo', workCheckout: '/repo', testCommand: 'npm test' };
// The Config fields the snapshot reads: the review, the gate and SF_CLAUDE_REVIEW.
const configWith = (review: boolean, gate: Config['gate'], claudeReview?: 'ticket' | 'always'): Config => ({ review, gate, ...(claudeReview !== undefined ? { claudeReview } : {}) }) as unknown as Config;
const GATE_ON: Config['gate'] = { on: true, codexPath: '/usr/bin/codex' };
const GATE_OFF: Config['gate'] = { on: false, reason: 'SF_GATE=off' };
const CODEX_MISSING: Config['gate'] = { on: false, reason: 'no codex on PATH; set SF_CODEX', missing: true };
const BOTH = configWith(true, GATE_ON);

type Prepared = { bytes: Buffer; digest: string; payload: WorkflowSnapshotV1 };

// The snapshot prepared for the workspace (WORKSPACE with changes) from a settings folder with the
// overlay, a Task with the front-matter lines, the config and the Task's review key.
async function prepare(options: { overlay?: string; lines?: string[]; workspace?: Workspace; config?: Config; review?: TaskReview } = {}): Promise<Prepared> {
  const bytes = await prepareWorkflowSnapshot(options.workspace ?? WORKSPACE, options.config ?? BOTH, taskText(...(options.lines ?? [])), options.review, await settings(options.overlay));
  const { digest, payload } = JSON.parse(bytes.toString('utf8')) as { digest: string; payload: WorkflowSnapshotV1 };
  return { bytes, digest, payload };
}

test('Task input: workflow and overrides from the front matter, comments and quotes dropped, unrelated keys and the body ignored', async () => {
  assert.deepEqual(taskWorkflow(taskText()), { label: 'Task file', workflow: undefined, overrides: [] });
  const read = taskWorkflow(taskText('workflow: classic # the default', 'overrides: "implement:model=claude-opus-4-1, simplify:enabled=false ,claude_review:effort=max , codex_gate:executor=codex" # tuned', 'overrides_note: x', 'review: codex'), 'T.md');
  assert.deepEqual(read, {
    label: 'T.md', workflow: 'classic', overrides: [
      { entry: 1, step: 'implement', field: 'model', value: 'claude-opus-4-1' },
      { entry: 2, step: 'simplify', field: 'enabled', value: false },
      { entry: 3, step: 'claude_review', field: 'effort', value: 'max' },
      { entry: 4, step: 'codex_gate', field: 'executor', value: 'codex' },
    ],
  });
  // A literal value: never substituted, a setting's name or "null" included.
  assert.deepEqual(taskWorkflow(taskText('overrides: implement:model=SF_MODEL, fix:model=null, simplify:enabled=true')).overrides.map((entry) => entry.value), ['SF_MODEL', 'null', true]);
  // The body's lines are not the header's, and a comment or blank line continues nothing.
  assert.deepEqual(taskWorkflow(`${taskText('overrides: fix:model=a', '# a note', '', 'size: small')}overrides: nope\nworkflow: x\n`).overrides.length, 1);
});

test('Task input: malformed entries, blank values, repeats, invalid IDs, fields and values; the entry and byte limits; repeated and continued keys', async () => {
  const fails = (...lines: string[]): Promise<string[]> => failure(() => taskWorkflow(taskText(...lines)));
  assert.deepEqual(await fails('overrides: implement, fix:model, :model=x, Fix:model=x, fix:colour=red, fix:model=  , fix:model=a, fix:model=b, simplify:enabled=yes, simplify:executor=Claude, implement:model=x,'), [
    'Task file: overrides entry 1: Expected step-id:field=value.',
    'Task file: overrides entry 2: Expected step-id:field=value.',
    'Task file: overrides entry 3: Step IDs must match ^[a-z][a-z0-9_-]*$.',
    'Task file: overrides entry 4: Step IDs must match ^[a-z][a-z0-9_-]*$.',
    'Task file: overrides entry 5: The field must be one of model, effort, executor, enabled, skills.',
    'Task file: overrides entry 6: The value must not be blank.',
    'Task file: overrides entry 8: The step\'s field is already assigned.',
    'Task file: overrides entry 9: enabled takes true or false.',
    'Task file: overrides entry 10: Executor names must match ^[a-z][a-z0-9_-]*$.',
    'Task file: overrides entry 12: Expected step-id:field=value.',
  ]);
  assert.deepEqual(await fails('overrides: simplify:enabled=True'), ['Task file: overrides entry 1: enabled takes true or false.']);
  for (const blank of ['overrides:', 'overrides:   ', 'overrides: # none', 'overrides: ""']) {
    assert.deepEqual(await fails(blank), ['Task file: overrides: The overrides must not be blank.'], blank);
  }
  const entries = (count: number): string => Array.from({ length: count }, (_, index) => `s${index}:model=m`).join(',');
  assert.equal(taskWorkflow(taskText(`overrides: ${entries(32)}`)).overrides.length, 32);
  assert.deepEqual(await fails(`overrides: ${entries(33)}`), ['Task file: overrides: At most 32 entries are allowed.']);
  // The raw text after "overrides:", its spaces, quotes and comment included, a two-byte character
  // counted as two, the line ending (CRLF here) not.
  const raw = (bytes: number): string => {
    const head = ' "implement:model=m" # é';
    return head + 'x'.repeat(bytes - Buffer.byteLength(head, 'utf8'));
  };
  assert.equal(Buffer.byteLength(raw(4096), 'utf8'), 4096);
  assert.equal(taskWorkflow(taskText(`overrides:${raw(4096)}`).replaceAll('\n', '\r\n')).overrides.length, 1);
  assert.deepEqual(await fails(`overrides:${raw(4097)}`), ['Task file: overrides: The overrides take at most 4096 bytes.']);
  assert.deepEqual(await fails('workflow: classic', 'overrides: fix:model=a', 'workflow: classic', 'overrides: fix:model=a'), ['Task file: workflow: The key is given more than once.', 'Task file: overrides: The key is given more than once.']);
  assert.deepEqual(await fails('overrides:', '  - fix:model=a'), ['Task file: overrides: The value must stay on one line.']);
  assert.deepEqual(await fails('workflow: >', '  classic'), ['Task file: workflow: The value must stay on one line.']);
  for (const value of ['Classic', '', 'workflow-v1.schema', '../classic']) {
    assert.deepEqual(await fails(`workflow: ${value}`), ['Task file: workflow: Must match ^[a-z][a-z0-9_-]*$.'], value);
  }
});

test('selection: classic by default; a Task\'s workflow names an installed template, with the settings\' changes when they extend it; a name that nobody has is refused at the Task\'s field', async () => {
  const unknown = 'No workflow of this workspace and no template has this name.';
  const bare = await settings();
  assert.equal((await loadWorkflow('demo', bare, taskWorkflow(taskText()))).template, 'classic.yaml');
  assert.equal((await loadWorkflow('demo', bare, taskWorkflow(taskText('workflow: classic')))).template, 'classic.yaml');
  assert.deepEqual(await failure(async () => loadWorkflow('demo', bare, taskWorkflow(taskText('workflow: missing'), TASK))), [`${TASK}: workflow: ${unknown}`]);
  const overlay = await settings('schema_version: 1\nextends: classic\n');
  assert.equal((await loadWorkflow('demo', overlay, taskWorkflow(taskText('workflow: classic')))).overlay, 'workflows/demo.yaml');
  assert.deepEqual(await failure(async () => loadWorkflow('demo', overlay, taskWorkflow(taskText('workflow: other'), TASK))), [`${TASK}: workflow: ${unknown}`]);
  // The word for the shared settings is no workflow.
  assert.deepEqual(await failure(async () => loadWorkflow('demo', overlay, taskWorkflow(taskText('workflow: shared'), TASK))), [`${TASK}: workflow: ${unknown}`]);
});

test('precedence: the template, the overlay, then the Task; each layer checked and listed, a Task without overrides adds none', async () => {
  const root = await settings('schema_version: 1\nextends: classic\nsteps:\n  implement: {model: opus, effort: high}\n  simplify: {enabled: false}\n');
  const loaded = await loadWorkflow('demo', root, taskWorkflow(taskText('overrides: implement:model=us.anthropic.claude-sonnet-4:1/v2, simplify:enabled=true'), TASK));
  assert.deepEqual([stepOf(loaded.workflow, 'implement').model, stepOf(loaded.workflow, 'implement').effort, stepOf(loaded.workflow, 'simplify').enabled], ['us.anthropic.claude-sonnet-4:1/v2', 'high', true]);
  assert.equal(loaded.task, TASK);
  assert.deepEqual(loaded.layers().map(({ layer, label, workflow }) => [layer, label, stepOf(workflow, 'implement').model, stepOf(workflow, 'simplify').enabled]), [
    ['template', 'classic.yaml', null, undefined], ['overlay', 'workflows/demo.yaml', 'opus', false], ['task', TASK, 'us.anthropic.claude-sonnet-4:1/v2', true],
  ]);
  // The action keeps its bound setting's name; the step's literal is what wins over it.
  assert.equal(loaded.workflow.bindings.actions!.implement!.settings!.model, 'SF_MODEL');
  assert.deepEqual((await loadWorkflow('demo', root, taskWorkflow(taskText('workflow: classic')))).layers().map(({ layer }) => layer), ['template', 'overlay']);
  // The same overrides never reach another workspace or a later load without them.
  assert.equal(stepOf((await loadWorkflow('demo', root)).workflow, 'implement').model, 'opus');
});

test('a model\'s one suffix in square brackets: taken as written on a step, by the plan check, by the plan revision and in a Task\'s overrides; an empty, open, inner or second one, one with a space and one without a name refused in each', async () => {
  const quoted = (model: string): string => JSON.stringify(model);
  const step = (model: string): string => `schema_version: 1\nextends: classic\nsteps:\n  fix:\n    model: ${quoted(model)}\n`;
  const task = (model: string) => taskWorkflow(taskText(`overrides: implement:model=${model}`), TASK);
  for (const model of ['claude-opus-5-6[1m]', 'us.anthropic.claude-sonnet-4:1/v2[a-B_1.2]']) {
    assert.equal(stepOf((await loadWorkflow('demo', await settings(step(model)))).workflow, 'fix').model, model);
    const check = checkStage((await loadWorkflow('demo', await settings(policyOverlay([`claude: {model: ${quoted(model)}}`, `codex: {model: ${quoted(model)}}`])))).workflow);
    assert.deepEqual([check.claude, check.codex], [{ model }, { model }]);
    assert.equal(revisionStage((await loadWorkflow('demo', await settings(revisionOverlay([`model: ${quoted(model)}`])))).workflow).model, model);
    assert.equal(stepOf((await loadWorkflow('demo', await settings(), task(model))).workflow, 'implement').model, model);
  }
  // A plain YAML scalar in block style holds the brackets as they are.
  assert.equal(stepOf((await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nsteps:\n  fix:\n    model: claude-opus-5-6[1m]\n'))).workflow, 'fix').model, 'claude-opus-5-6[1m]');
  for (const model of ['[1m]', 'name[]', 'name[1m', 'name[1m]x', 'name[1m][2m]', 'name[a b]']) {
    const refused = [
      await failure(async () => loadWorkflow('demo', await settings(step(model)))),
      await failure(async () => loadWorkflow('demo', await settings(policyOverlay([`claude: {model: ${quoted(model)}}`])))),
      await failure(async () => loadWorkflow('demo', await settings(revisionOverlay([`model: ${quoted(model)}`])))),
      await failure(async () => loadWorkflow('demo', await settings(), task(model))),
    ];
    assert.deepEqual(refused.map((lines) => [lines.length, lines[0]!.endsWith(`: ${MODEL_FORM}`)]), Array(4).fill([1, true]), model);
  }
});

test('Task overrides: models and efforts for agents only, the model\'s form, the resolved executor\'s ladder, declared executors, steps not groups, enabled only on optional steps; no value quoted', async () => {
  const root = await settings();
  const fails = (overrides: string): Promise<string[]> => failure(async () => loadWorkflow('demo', root, taskWorkflow(taskText(`overrides: ${overrides}`), TASK)));
  assert.deepEqual(await fails('nope:model=x, review_round:effort=high, tests:enabled=false'), [
    `${TASK}: overrides entry 1: Unknown step.`,
    `${TASK}: overrides entry 2: Only steps can be overridden, not groups.`,
    `${TASK}: overrides entry 3: Only an optional step can be turned on or off.`,
  ]);
  assert.deepEqual(await fails('mr_text:effort=high, commit:model=x'), [`${TASK}: overrides entry 2: Only an agent step takes a model.`]);
  const secret = await fails('implement:model=-secret-model');
  assert.deepEqual(secret, [`${TASK}: overrides entry 1: ${MODEL_FORM}`]);
  assert.deepEqual(await fails('codex_gate:effort=max'), [`${TASK}: overrides entry 1: Effort must be one of low, medium, high, xhigh.`]);
  assert.deepEqual(await fails('commit:effort=high'), [`${TASK}: overrides entry 1: Only an agent step takes an effort.`]);
  assert.deepEqual(await fails('simplify:escalate=true'), [`${TASK}: overrides entry 1: The field must be one of model, effort, executor, enabled, skills.`]);
  const robot = await fails('implement:executor=robot');
  assert.ok(robot.includes(`${TASK}: overrides entry 1: Unknown executor.`), robot.join('\n'));
  assert.deepEqual(await fails('implement:executor=codex'), [`${TASK}: overrides entry 1: The action is bound to another executor.`, `${TASK}: overrides entry 1: The resumed step uses another agent binding.`]);
  assert.ok(![...secret, ...robot].some((line) => line.includes('secret') || line.includes('robot')));
  // Valid: Claude's max, a literal model on an agent, the same executor, optional steps toggled.
  const loaded = await loadWorkflow('demo', root, taskWorkflow(taskText('overrides: claude_review:effort=max, codex_gate:effort=xhigh, mr_text:model=claude-opus-4-1, simplify:executor=claude, handover:enabled=false, last_review:enabled=true')));
  assert.deepEqual([stepOf(loaded.workflow, 'claude_review').effort, stepOf(loaded.workflow, 'codex_gate').effort, stepOf(loaded.workflow, 'handover').enabled, stepOf(loaded.workflow, 'last_review').enabled], ['max', 'xhigh', false, true]);
});

test('a literal model only on an agent step, at every layer: the template\'s, an overlay\'s patch or insert, an executor change; null and bound settings stay', async () => {
  const bot = '- {id: t, executor: bot, action: tidy, model: m}';
  const text = mini([A, bot]);
  assert.deepEqual(await failure(() => buildWorkflow('mini', text)), [`mini.yaml:${at(text, 'model: m')}: flow.children.1.model: Only an agent step takes a model.`]);
  assert.equal(buildWorkflow('mini', mini([A, '- {id: t, executor: bot, action: tidy, model: null}'])).workflow.bindings.actions!.tidy!.settings!.mode, 'SF_MODE');
  const patched = 'schema_version: 1\nextends: classic\nsteps:\n  tests: {model: claude-opus-4-1}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(patched))), [`workflows/demo.yaml:${at(patched, 'model')}: steps.tests.model: Only an agent step takes a model.`]);
  const inserted = 'schema_version: 1\nextends: classic\ninsert_after:\n  - {after: clean, step: {id: tidy, executor: builtin, action: clean, model: m}}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(inserted))), [`workflows/demo.yaml:${at(inserted, 'model')}: insert_after.0.step.model: Only an agent step takes a model.`]);
  // A template step's literal model kept while an overlay moves the step to a builtin executor:
  // the overlay's executor is cited.
  const moved = 'schema_version: 1\nbindings:\n  actions:\n    think: {executor: bot, handler: think}\nextends: mini\n';
  const withModel = mini(['- {id: a, executor: claude, action: think, model: m}']).replace('handler: think', 'handler: simplify');
  const movedText = `${moved}steps:\n  a: {executor: bot}\n`;
  assert.deepEqual(await failure(() => buildWorkflow('mini', withModel, { workspace: 'demo', text: movedText })), [`workflows/demo.yaml:${at(movedText, 'executor: bot}')}: steps.a.executor: Only an agent step takes a model.`]);
});

test('a literal model no launch takes is refused, from an overlay and from a Task override: a step without an agent, an action no launch reads a model for, parallel children of one handler with different models', async () => {
  const NO_AGENT = 'Only an agent step takes a model.';
  const NO_LAUNCH = 'This step\'s launch takes no model.';
  const TWINS = 'Parallel steps of one handler take the same model.';
  const overlay = (bindings: string[], models: Array<[step: string, model: string]> = []): string => ['schema_version: 1', 'extends: classic', ...bindings,
    ...(models.length === 0 ? [] : ['steps:', ...models.flatMap(([step, model]) => [`  ${step}:`, `    model: ${model}`])]), ''].join('\n');
  const arbiter = ['bindings:', '  actions:', '    mr_text: {executor: claude, handler: arbiter}'];
  const twins = ['bindings:', '  executors:', '    codex: {kind: agent, handler: claude}', '  actions:', '    codex_gate: {executor: codex, handler: claude_review}'];
  const load = async (text: string, overrides?: string) => loadWorkflow('demo', await settings(text), overrides === undefined ? undefined : taskWorkflow(taskText(`overrides: ${overrides}`), TASK));
  for (const [bindings, step, message] of [[[], 'tests', NO_AGENT], [arbiter, 'mr_text', NO_LAUNCH], [twins, 'claude_review', TWINS]] as Array<[string[], string, string]>) {
    const text = overlay(bindings, [[step, 'opus']]);
    assert.deepEqual(await failure(() => load(text)), [`workflows/demo.yaml:${at(text, 'model: opus')}: steps.${step}.model: ${message}`]);
    assert.deepEqual(await failure(() => load(overlay(bindings), `${step}:model=opus`)), [`${TASK}: overrides entry 1: ${message}`]);
    // Null is the same as no model.
    await load(overlay(bindings, [[step, 'null']]));
  }
  // Two literals that differ are refused too, one model on both is not.
  await assert.rejects(load(overlay(twins, [['claude_review', 'opus'], ['codex_gate', 'sonnet']])), WorkflowError);
  await load(overlay(twins, [['claude_review', 'opus'], ['codex_gate', 'opus']]));
  await load(overlay(twins), 'claude_review:model=opus, codex_gate:model=opus');
});

test('run_on is taken by the action with the handler tests only, and only here or github, each refused at its line; a frozen snapshot with another value still loads', async () => {
  const overlay = (action: string): string => `schema_version: 1\nextends: classic\nbindings:\n  actions:\n    ${action}\n`;
  const load = async (text: string) => loadWorkflow('demo', await settings(text));
  for (const value of ['here', 'github']) {
    const { workflow } = await load(overlay(`tests: {executor: command, handler: tests, settings: {run_on: ${value}}}`));
    assert.equal(workflow.bindings.actions!.tests!.settings!.run_on, value);
  }
  assert.equal((await load('schema_version: 1\nextends: classic\n')).workflow.bindings.actions!.tests!.settings?.run_on, undefined, 'the template has no line');
  for (const value of ['GitHub', '"on"', 'SF_TEST_RUN_ON', 'true', 'null', '""', '1', '[github]']) {
    const text = overlay(`tests: {executor: command, handler: tests, settings: {run_on: ${value}}}`);
    assert.deepEqual(await failure(() => load(text)), [`workflows/demo.yaml:${at(text, 'run_on')}: bindings.actions.tests.settings.run_on: Expected "here" or "github".`], value);
  }
  for (const value of ['github', 'elsewhere', 'true', '""']) {
    const text = overlay(`e2e: {executor: command, handler: e2e, settings: {run_on: ${value}}}`);
    assert.deepEqual(await failure(() => load(text)), [`workflows/demo.yaml:${at(text, 'run_on')}: bindings.actions.e2e.settings.run_on: Only the action with the handler tests takes run_on.`], value);
  }
  // A template's line is judged in the same words.
  const template = mini(['- {id: one, executor: sh, action: run}']).replace('handler: shell}', 'handler: tests, settings: {run_on: true}}');
  assert.deepEqual(failureSync(() => buildWorkflow('mini', template)), [`mini.yaml:${at(template, 'run_on')}: bindings.actions.run.settings.run_on: Expected "here" or "github".`]);
  const frozen = structuredClone((await load(overlay('tests: {executor: command, handler: tests, settings: {run_on: github}}'))).workflow);
  frozen.bindings.actions!.tests!.settings!.run_on = 'elsewhere';
  frozen.bindings.actions!.e2e!.settings = { run_on: 'github' };
  assert.equal(validateEffectiveWorkflow(frozen).bindings.actions!.tests!.settings!.run_on, 'elsewhere');
});

test('parallel children of one handler with different models: the model field that exists is cited, the one a patch set first', async () => {
  const TWINS = 'Parallel steps of one handler take the same model.';
  const group = (...models: string[]): string => mini([`- {id: p, kind: parallel, children: [${models.map((model, index) => `{id: s${index}, executor: claude, action: think${model}}`).join(', ')}]}`]).replace('handler: think', 'handler: simplify');
  const cites = async (text: string, needle: string, child: number): Promise<void> => {
    assert.deepEqual(await failure(() => buildWorkflow('mini', text)), [`mini.yaml:${at(text, needle)}: flow.children.0.children.${child}.model: ${TWINS}`]);
  };
  // The first child's literal, the others without a model: one diagnostic, at the literal.
  await cites(group(', model: one', ''), 'model: one', 0);
  await cites(group(', model: one', '', ''), 'model: one', 0);
  await cites(group('', ', model: two'), 'model: two', 1);
  await cites(group(', model: one', ', model: two'), 'model: two', 1);
  await cites(group(', model: one', ', model: null'), 'model: null', 1);
  buildWorkflow('mini', group('', ', model: null'));
  // An overlay's patch is cited before the template's fields, whichever child it sets.
  for (const [text, step, model] of [[group(', model: one', ', model: one'), 's0', 'null'], [group(', model: one', ', model: one', ', model: one'), 's1', 'null'], [group('', ''), 's0', 'two']] as const) {
    const overlay = `schema_version: 1\nextends: mini\nsteps:\n  ${step}: {model: ${model}}\n`;
    assert.deepEqual(await failure(() => buildWorkflow('mini', text, { workspace: 'demo', text: overlay })), [`workflows/demo.yaml:${at(overlay, 'model')}: steps.${step}.model: ${TWINS}`]);
  }
});

test('Task overrides: resume references are checked again, cited at the entry that breaks them', async () => {
  const overlay = [
    'schema_version: 1', 'extends: classic', 'insert_after:',
    '  - {after: clean, step: {id: draft, executor: claude, action: simplify, optional: true}}',
    '  - {after: draft, step: {id: polish, executor: claude, action: simplify, session: {resume: draft}}}', '',
  ].join('\n');
  const root = await settings(overlay);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', root, taskWorkflow(taskText('overrides: simplify:model=m, draft:enabled=false'), TASK))), [`${TASK}: overrides entry 2: The resumed step is disabled.`]);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', root, taskWorkflow(taskText('overrides: implement:executor=codex'), TASK))), [`${TASK}: overrides entry 1: The action is bound to another executor.`, `${TASK}: overrides entry 1: The resumed step uses another agent binding.`]);
});

// A template for the floor's routes: a tests, an e2e, a review, an evidence and a delivery action.
function floorTemplate(children: string[], transitions: string[] = []): Template {
  const text = [
    'schema_version: 1', 'id: floor', 'facts: [ready]', 'bindings:', '  executors:',
    '    claude: {kind: agent, handler: claude}', '    codex: {kind: agent, handler: codex}', '    sh: {kind: command, handler: command}', '    bot: {kind: builtin, handler: builtin}',
    '  actions:',
    '    review: {executor: claude, handler: claude_review}', '    gate: {executor: codex, handler: codex_gate}', '    lookalike: {executor: codex, handler: claude_review}',
    '    run: {executor: sh, handler: tests}', '    proof: {executor: bot, handler: evidence}', '    ship: {executor: bot, handler: commit}', '    push: {executor: bot, handler: push}',
    '  commands:', '    tests: {setting: test_command}', '    e2e: {setting: e2e_command}', '    own: {shell: make check}',
    'limits: {iterations: null, cost_usd: null, codex_tokens: null}',
    'flow:', '  id: root', '  kind: sequential', '  children:', ...children.map((child) => `    ${child}`),
    ...(transitions.length > 0 ? ['transitions:', ...transitions.map((transition) => `  - ${transition}`)] : []), '',
  ].join('\n');
  return buildWorkflow('floor', text).workflow;
}

const FT = '{id: t, executor: sh, action: run, floor: tests, command: tests, lock: null, ports: []}';
const FE = '{id: e, executor: sh, action: run, floor: e2e, command: e2e, lock: null, ports: []}';
const FR = '{id: r, executor: claude, action: review, floor: review}';
const FV = '{id: v, executor: bot, action: proof, floor: evidence}';
const FC = '{id: c, executor: bot, action: ship}';

test('the floor: every route to a delivery step, through sequences, parallel joins and jumps, under resolved and unresolved predicates', () => {
  const gaps = (workflow: Template, facts: Record<string, boolean> = {}, e2e = true): string[] => validateQualityFloor(workflow, new Map(Object.entries(facts)), e2e).gaps.map((gap) => gap.floor);
  const all = floorTemplate([FT, FE, FR, FV, FC].map((step) => `- ${step}`));
  assert.deepEqual(gaps(all), []);
  assert.deepEqual(validateQualityFloor(all, new Map(), true).eligible, { tests: ['t'], e2e: ['e'], review: ['r'], evidence: ['v'] });
  // Without an e2e command no route needs e2e specs.
  const noE2e = floorTemplate([FT, FR, FV, FC].map((step) => `- ${step}`));
  assert.deepEqual([gaps(noE2e, {}, false), gaps(noE2e, {}, true)], [[], ['e2e']]);
  // A parallel group joins only when every child passed: each of its children counts.
  assert.deepEqual(gaps(floorTemplate([`- {id: p, kind: parallel, children: [${FT}, ${FE}, ${FR}]}`, `- ${FV}`, `- ${FC}`])), []);
  // Parallel branches run side by side: a jump out of one branch does not wait for its siblings, so
  // their checks do not count on that route; checks before the group do, and a jump back runs it all.
  assert.deepEqual(gaps(floorTemplate([`- {id: p, kind: parallel, children: [${FT}, ${FE}, ${FR}]}`, `- ${FV}`, `- ${FC}`], ['{id: out, from: {node: e, status: fail}, to: c}'])), ['tests', 'review', 'evidence']);
  assert.deepEqual(gaps(floorTemplate([`- {id: p, kind: parallel, children: [${FR}, ${FE}]}`, `- ${FT}`, `- ${FV}`, `- ${FC}`], ['{id: out, from: {node: e, status: fail}, to: t}'])), ['review']);
  assert.deepEqual(gaps(floorTemplate([`- ${FT}`, `- {id: p, kind: parallel, children: [${FE}, ${FR}]}`, `- ${FV}`, `- ${FC}`], ['{id: out, from: {node: r, status: fail}, to: v}'])), ['e2e']);
  assert.deepEqual(gaps(floorTemplate([`- ${FT}`, `- {id: p, kind: parallel, children: [${FE}, ${FR}]}`, `- ${FV}`, `- ${FC}`], ['{id: back, from: {node: e, status: fail}, to: t, cap: 2}'])), []);
  // A branch that is a group: a jump from its later step keeps that group's earlier steps, not its siblings'.
  assert.deepEqual(gaps(floorTemplate([`- {id: p, kind: parallel, children: [{id: g, kind: sequential, children: [${FT}, ${FE}]}, ${FR}]}`, `- ${FV}`, `- ${FC}`], ['{id: out, from: {node: e, status: fail}, to: v}'])), ['review']);
  // A check in a branch beside a delivery step can run before it, declared after it or before it,
  // nested in a group too: eligible (though the delivery step's own branch alone misses it).
  const beside = (children: string): FloorReport => validateQualityFloor(floorTemplate([`- ${FE}`, `- ${FV}`, `- {id: p, kind: parallel, children: [${children}]}`]), new Map(), true);
  assert.deepEqual([beside(`${FC}, ${FR}, ${FT}`).eligible, beside(`${FC}, ${FR}, ${FT}`).gaps.map((gap) => gap.floor)], [{ tests: ['t'], e2e: ['e'], review: ['r'], evidence: ['v'] }, ['tests', 'review']]);
  assert.deepEqual(beside(`${FR}, ${FC}, {id: g, kind: sequential, children: [${FT}]}`).eligible, { tests: ['t'], e2e: ['e'], review: ['r'], evidence: ['v'] });
  // A check after a delivery step in its own branch never runs before it: a sibling does not lead
  // back into the check's own branch, declared before or after it.
  const X = '{id: x, executor: bot, action: proof}';
  const G = `{id: g, kind: sequential, children: [${FC}, ${FT}]}`;
  for (const children of [`${G}, ${X}`, `${X}, ${G}`]) {
    const own = floorTemplate([`- ${FT.replace('id: t,', 'id: t0,')}`, `- ${FV}`, `- ${FR.replace('id: r,', 'id: r0,')}`, `- {id: p, kind: parallel, children: [${children}]}`]);
    assert.deepEqual(validateQualityFloor(own, new Map(), false).eligible.tests, ['t0'], children);
  }
  // A jump that stays inside the sibling keeps it bounded: still no way back into the check's branch.
  const XS = '{id: xs, kind: sequential, children: [{id: a, executor: bot, action: proof}, {id: b, executor: bot, action: proof}]}';
  for (const children of [`${XS}, ${G}`, `${G}, ${XS}`]) {
    const inner = floorTemplate([`- ${FT.replace('id: t,', 'id: t0,')}`, `- ${FV}`, `- ${FR.replace('id: r,', 'id: r0,')}`, `- {id: p, kind: parallel, children: [${children}]}`], ['{id: hop, from: {node: a, status: fail}, to: b}']);
    assert.deepEqual(validateQualityFloor(inner, new Map(), false).eligible.tests, ['t0'], children);
  }
  // A step after the last delivery step runs on no delivery route: not eligible, and a gap.
  const late = floorTemplate([FT, FE, FR, FC, FV].map((step) => `- ${step}`));
  assert.deepEqual([gaps(late), validateQualityFloor(late, new Map(), true).eligible.evidence], [['evidence'], []]);
  // A forward jump over a check opens a route without it; a capped backward jump does not.
  assert.deepEqual(gaps(floorTemplate([FT, FE, FR, FV, FC].map((step) => `- ${step}`), ['{id: skip, from: {node: r, status: fail}, to: c}'])), ['evidence']);
  assert.deepEqual(gaps(floorTemplate([FT, FE, FR, FV, FC].map((step) => `- ${step}`), ['{id: again, from: {node: v, status: fail}, to: t, cap: 2}'])), []);
  // A jump whose `when` the facts rule out is no route; one left open may happen.
  const guardedJump = floorTemplate([FT, FE, FR, FV, FC].map((step) => `- ${step}`), ['{id: skip, from: {node: r, status: fail}, to: c, when: {fact: ready, equals: true}}']);
  assert.deepEqual([gaps(guardedJump, { ready: false }), gaps(guardedJump)], [[], ['evidence']]);
  // A jump from a step that never runs (disabled, or its `when` ruled out) is no route either.
  const source = (fields: string): Template => floorTemplate([FT, FE, `{id: s, executor: claude, action: review, optional: true${fields}}`, FR, FV, FC].map((step) => `- ${step}`), ['{id: skip, from: {node: s, status: fail}, to: c}']);
  assert.deepEqual([gaps(source('')), gaps(source(', enabled: false')), gaps(source(', when: {fact: ready, equals: true}'), { ready: false }), gaps(source(', when: {fact: ready, equals: true}'))], [['review', 'evidence'], [], [], ['review', 'evidence']]);
  // A jump into a group's middle passes its later children only.
  assert.deepEqual(gaps(floorTemplate([`- {id: g, kind: sequential, children: [${FR}, ${FT}]}`, `- ${FE}`, `- ${FV}`, `- ${FC}`], ['{id: in, from: {node: e, status: fail}, to: g, cap: 1}'])), []);
  // A predicate counts only when resolved true; unresolved or result predicates may skip the step.
  const guarded = (when: string): Template => floorTemplate([FT, FE, FR.replace('}', `, when: ${when}}`), FV, FC].map((step) => `- ${step}`));
  assert.deepEqual(gaps(guarded('{fact: ready, equals: true}')), ['review']);
  assert.deepEqual(gaps(guarded('{fact: ready, equals: true}'), { ready: true }), []);
  assert.deepEqual(gaps(guarded('{not: {fact: ready, equals: false}}'), { ready: true }), []);
  assert.deepEqual(gaps(guarded('{any: [{fact: ready, equals: true}, {result: t, status: pass}]}'), { ready: true }), []);
  assert.deepEqual(gaps(guarded('{all: [{fact: ready, equals: true}, {result: t, status: pass}]}'), { ready: true }), ['review']);
  assert.deepEqual(validateQualityFloor(guarded('{fact: ready, equals: true}'), new Map(), true).eligible.review, ['r']);
  assert.deepEqual(validateQualityFloor(guarded('{fact: ready, equals: true}'), new Map([['ready', false]]), true).eligible.review, []);
  // A disabled step never counts; a mark on a step that does not fit its category counts for nothing.
  assert.deepEqual(gaps(floorTemplate([FT, FE, FR.replace('}', ', optional: true, enabled: false}'), FV, FC].map((step) => `- ${step}`))), ['review']);
  assert.deepEqual(gaps(floorTemplate([FT.replace('command: tests', 'command: own'), FE, FR, FV, FC].map((step) => `- ${step}`))), ['tests']);
  assert.deepEqual(gaps(floorTemplate([FT, FE, '{id: r, executor: codex, action: lookalike, floor: review}', FV, FC].map((step) => `- ${step}`))), ['review']);
  assert.deepEqual(gaps(floorTemplate([FT, FE, '{id: r, executor: codex, action: gate, floor: review}', FV, FC].map((step) => `- ${step}`))), []);
  // Every delivery handler is a target: a push after the commit is reached on its own routes.
  assert.deepEqual(gaps(floorTemplate([FT, FE, FR, FC, '{id: x, executor: bot, action: push}'].map((step) => `- ${step}`), ['{id: back, from: {node: c, status: fail}, to: e, cap: 1}'])), ['evidence']);
});

const extendingClassic = (...lines: string[]): string => ['schema_version: 1', 'extends: classic', ...lines, ''].join('\n');
const REVIEWERS_OFF = ['steps:', '  claude_review: {enabled: false}', '  codex_gate: {enabled: false}'];
// The refusal of a workflow without a reviewer: where the Claude review is off, then where the gate is.
const noReviewer = (claude: string, gate: string): string => `${claude}: No review is left: the Claude review is off here, and the Codex gate is off too (${gate}). The last review does not replace them.`;
const FILE_REVIEWERS_OFF = [noReviewer('workflows/demo.yaml: steps.claude_review.enabled', 'workflows/demo.yaml: steps.codex_gate.enabled')];

// The floor alone, without a snapshot's other checks: of the workflow at each layer of this overlay and of
// these Task overrides, the categories missed and the reviews that count. facts: those that differ from a
// job's with both reviewers on, no last review and no e2e command.
async function floorAt(overlay: string, overrides?: string, facts: Record<string, boolean> = {}): Promise<Array<[layer: string, gaps: string[], reviews: string[]]>> {
  const { layers } = await loadWorkflow('demo', await settings(overlay), taskWorkflow(taskText(...(overrides === undefined ? [] : [`overrides: ${overrides}`])), TASK));
  const resolved = new Map(Object.entries({ review_enabled: true, claude_review_eligible: true, last_review_configured: false, e2e_configured: false, ...facts }));
  return layers().map(({ layer, workflow }) => {
    const { gaps, eligible } = validateQualityFloor(workflow, resolved, false);
    return [layer, gaps.map(({ floor }) => floor), eligible.review];
  });
}

test('the floor of a workflow by its layers, without the reviewers\' and the order\'s checks: a replacement reviewer, a jump over it, a reviewer that does not fit; a Task closes no gap of the overlay\'s layer', async () => {
  const BOTH_ON = ['template', [], ['claude_review', 'codex_gate']];
  const [holds, misses] = [['overlay', [], ['own_review']], ['overlay', ['review'], ['own_review']]];
  const added = (after: string, action = 'claude_review', executor = 'claude'): string[] => ['insert_after:', `  - {after: ${after}, step: {id: own_review, executor: ${executor}, action: ${action}, floor: review}}`];
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF)), [BOTH_ON, ['overlay', ['review'], []]]);
  assert.deepEqual(await floorAt(extendingClassic('steps:', '  evidence: {action: clean}')), [BOTH_ON, ['overlay', ['evidence'], ['claude_review', 'codex_gate']]]);
  // A replacement reviewer after clean holds the floor; after simplify, its failure's jump to delivery skips it.
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, ...added('clean'))), [BOTH_ON, holds]);
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, ...added('simplify'))), [BOTH_ON, misses]);
  // With simplify turned off its failure's jump never happens: the replacement after it holds. A
  // Task that turns it off closes the gap at its own layer alone, not at the overlay's.
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, '  simplify: {enabled: false}', ...added('simplify'))), [BOTH_ON, holds]);
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, ...added('simplify')), 'simplify:enabled=false'), [BOTH_ON, misses, ['task', [], ['own_review']]]);
  // At the Task's layer: a Task that turns Claude off and keeps a replacement Claude step after a
  // disabled simplify holds; the jump of an enabled simplify would skip it.
  const GATE_FACT = { gate_eligible: false };
  const claudeAlone = [['template', [], ['claude_review']], ['overlay', [], ['claude_review', 'own_review']]];
  assert.deepEqual(await floorAt(extendingClassic(...added('simplify')), 'claude_review:enabled=false, simplify:enabled=false', GATE_FACT), [...claudeAlone, ['task', [], ['own_review']]]);
  assert.deepEqual(await floorAt(extendingClassic(...added('simplify')), 'claude_review:enabled=false', GATE_FACT), [...claudeAlone, ['task', ['review'], ['own_review']]]);
  const lookalike = ['bindings:', '  actions:', '    lookalike: {executor: codex, handler: claude_review}', ...REVIEWERS_OFF, ...added('clean', 'lookalike', 'codex')];
  assert.deepEqual(await floorAt(extendingClassic(...lookalike)), [BOTH_ON, ['overlay', ['review'], []]]);
});

test('the snapshot\'s refusals at either patch layer: the reviewers and the order of the steps in their own words before the floor; the floor\'s gap cited at the layer that breaks it', async () => {
  const fails = async (options: Parameters<typeof prepare>[0]): Promise<string[]> => failure(async () => prepare(options));
  const NO_REVIEW = 'Every route to a delivery step must run a review; one does not.';
  assert.deepEqual(await fails({ overlay: extendingClassic('bindings:', '  commands:', '    own: {shell: make check}', 'steps:', '  tests: {command: own}') }), [`workflows/demo.yaml: (root): ${NO_CHECK}`]);
  assert.deepEqual(await fails({ overlay: extendingClassic('steps:', '  tests: {when: {fact: fix_due, equals: true}}') }), [`workflows/demo.yaml: (root): ${NO_CHECK}`]);
  assert.deepEqual(await fails({ overlay: extendingClassic('steps:', '  evidence: {when: {fact: fix_due, equals: true}}') }), ['workflows/demo.yaml: (root): Every route to a delivery step must run the evidence check; one does not.']);
  // The order before the floor: an evidence step with another step's action.
  const evidence = extendingClassic('steps:', '  evidence: {action: clean}');
  assert.deepEqual(await fails({ overlay: evidence }), [`workflows/demo.yaml:${at(evidence, 'action:')}: steps.evidence.action: No job can run the step evidence with this action: leave its action out.`]);
  // The reviewers before both: off in the file, and off by the Task beside a gate that a setting turns off.
  assert.deepEqual(await fails({ overlay: extendingClassic(...REVIEWERS_OFF) }), FILE_REVIEWERS_OFF);
  assert.deepEqual(await fails({ overlay: extendingClassic(...REVIEWERS_OFF, '  evidence: {action: clean}') }), FILE_REVIEWERS_OFF);
  assert.deepEqual(await fails({ config: configWith(true, GATE_OFF), lines: ['overrides: claude_review:enabled=false'] }), [noReviewer(`${TASK}: overrides entry 1`, 'SF_GATE=off')]);
  assert.deepEqual(await fails({ review: 'codex', lines: ['overrides: codex_gate:enabled=false'] }), [`${TASK}: overrides entry 1: The Task asks for this review (review: codex), but the job's workflow turns it off. Change one of the two.`]);
  // A replacement reviewer, which alone would hold the floor, is no reviewer of the round.
  assert.deepEqual(await fails({ overlay: extendingClassic(...REVIEWERS_OFF, 'insert_after:', '  - {after: clean, step: {id: own_review, executor: claude, action: claude_review, floor: review}}') }), FILE_REVIEWERS_OFF);
  // With both reviewers on, either one off still leaves a review.
  assert.deepEqual((await prepare({ review: 'claude', lines: ['overrides: codex_gate:enabled=false'] })).payload.required_check_ids, [{ any_of: ['claude_review'] }, 'evidence', 'tests']);
  // The overlay's gap is refused even when the Task's overrides would close it again.
  assert.deepEqual(await fails({ overlay: extendingClassic('steps:', '  claude_review: {enabled: false}'), config: configWith(true, GATE_OFF), lines: ['overrides: claude_review:enabled=true'] }), [`workflows/demo.yaml: (root): ${NO_REVIEW}`]);
  // Optional toggles that leave the floor whole are frozen as given.
  const toggled = (await prepare({ lines: ['overrides: simplify:enabled=false, handover:enabled=false, last_review:enabled=true'] })).payload.workflow;
  assert.deepEqual(['simplify', 'handover', 'last_review'].map((id) => stepOf(toggled, id).enabled), [false, false, true]);
});

test('the floor by a last review: with both reviewers off a last review that runs holds it, and one switched off does not; a snapshot refuses the missing reviewers first, whatever the last review; with the review off a list at last_review decides before last_review_skill', async () => {
  const off = (lastReview?: string): string => extendingClassic(...REVIEWERS_OFF, ...(lastReview === undefined ? [] : [`  last_review: ${lastReview}`]));
  const overlayFloor = async (lastReview: string | undefined, configured: boolean): Promise<unknown> => (await floorAt(off(lastReview), undefined, { last_review_configured: configured })).at(-1);
  const [holds, missed] = [['overlay', [], ['last_review']], ['overlay', ['review'], []]];
  assert.deepEqual([await overlayFloor('{skills: [tdd]}', true), await overlayFloor(undefined, true)], [holds, holds]);
  assert.deepEqual([await overlayFloor('{skills: [tdd], enabled: false}', true), await overlayFloor('{skills: []}', false), await overlayFloor(undefined, false)], [missed, missed, missed]);
  const keyed = { ...WORKSPACE, lastReviewSkill: '/skills/last' };
  for (const workspace of [WORKSPACE, keyed]) {
    for (const lastReview of ['{skills: [tdd]}', '{skills: [tdd], enabled: false}', '{skills: []}', undefined]) {
      assert.deepEqual(await failure(async () => prepare({ workspace, overlay: off(lastReview) })), FILE_REVIEWERS_OFF, lastReview);
    }
    // Which last review a snapshot counts, with the review off: the list's where there is one, else the key's.
    const counted = async (lastReview?: string): Promise<unknown[]> => {
      const { payload } = await prepare({ workspace, config: configWith(false, GATE_OFF), ...(lastReview === undefined ? {} : { overlay: extendingClassic('steps:', `  last_review: ${lastReview}`) }) });
      return [payload.required_check_ids, payload.floor_gaps];
    };
    const held = ['evidence', { any_of: ['last_review'] }, 'tests'];
    const none = [['evidence', 'tests'], ['review']];
    // The template's own layer has a last review by the key alone: without it that layer keeps the allowed gap.
    assert.deepEqual(await counted('{skills: [tdd]}'), [held, workspace === keyed ? [] : ['review']]);
    assert.deepEqual([await counted('{skills: [tdd], enabled: false}'), await counted('{skills: []}')], [none, none]);
    assert.deepEqual(await counted(), workspace === keyed ? [held, []] : none);
  }
});

test('the snapshot\'s reviewers: flags frozen from SF_REVIEW, the gate\'s step, SF_CLAUDE_REVIEW and the Task\'s review; with the review on the gate keeps its declared flag, also with the gate off by a setting; the group and the allowed gap', async () => {
  const settled = async (config: Config, review?: TaskReview, workspace = WORKSPACE, overlay?: string): Promise<unknown[]> => {
    const { payload } = await prepare({ config, ...(review !== undefined ? { review } : {}), workspace, ...(overlay !== undefined ? { overlay } : {}) });
    return [stepOf(payload.workflow, 'claude_review').enabled, stepOf(payload.workflow, 'codex_gate').enabled, payload.required_check_ids.filter((check) => typeof check !== 'string'), payload.floor_gaps];
  };
  const group = (...ids: string[]): { any_of: string[] }[] => [{ any_of: ids }];
  assert.deepEqual(await settled(BOTH, 'claude'), [true, true, group('claude_review', 'codex_gate'), []]);
  assert.deepEqual(await settled(BOTH, 'codex'), [false, true, group('codex_gate'), []]);
  // The gate off by a setting: its step says what the files say, and the required checks leave it out.
  assert.deepEqual(await settled(configWith(true, GATE_OFF), 'codex'), [true, true, group('claude_review'), []]);
  assert.deepEqual(await settled(configWith(true, CODEX_MISSING), 'codex'), [true, true, group('claude_review'), []]);
  // Its step off in the file, whatever the setting.
  for (const gate of [GATE_ON, GATE_OFF]) {
    assert.deepEqual(await settled(configWith(true, gate), undefined, WORKSPACE, extendingClassic('steps:', '  codex_gate: {enabled: false}')), [true, false, group('claude_review'), []]);
  }
  // Without the Task's review key SF_CLAUDE_REVIEW decides: the environment's default is ticket,
  // a Config without it counts as always.
  assert.deepEqual(await settled(configWith(true, GATE_ON, 'ticket')), [false, true, group('codex_gate'), []]);
  assert.deepEqual(await settled(configWith(true, GATE_ON, 'always')), [true, true, group('claude_review', 'codex_gate'), []]);
  assert.deepEqual(await settled(BOTH), [true, true, group('claude_review', 'codex_gate'), []]);
  // Both switches off and no last review: no reviewer, the gap SF_REVIEW=off allows.
  assert.deepEqual(await settled(configWith(false, GATE_OFF)), [false, false, [], ['review']]);
  assert.deepEqual(await settled(configWith(false, GATE_ON), 'claude'), [false, false, [], ['review']]);
  // A last review is a review of its own: no gap.
  assert.deepEqual(await settled(configWith(false, GATE_OFF), undefined, { ...WORKSPACE, lastReviewSkill: '/skills/last' }), [false, false, group('last_review'), []]);
  // Claude's flag agrees with the decision that Start records (claudeReviewDecision); the gate's is the declared one with the review on.
  const { claudeReviewDecision } = await import('../src/config.js');
  for (const [config, review] of [[BOTH, 'claude'], [BOTH, 'codex'], [configWith(true, GATE_OFF), 'codex'], [configWith(true, GATE_ON, 'ticket'), undefined], [configWith(false, GATE_ON), undefined]] as const) {
    const [claude, codex] = await settled(config, review);
    assert.deepEqual([claude, codex], [config.review && claudeReviewDecision(config, review).claude_review, config.review]);
  }
  // The allowed gap needs the review alone missing: with the tests broken too both are refused, each
  // at the first layer that misses it.
  const broken = 'schema_version: 1\nextends: classic\nbindings:\n  commands:\n    own: {shell: make check}\nsteps:\n  tests: {command: own}\n';
  assert.deepEqual(await failure(async () => prepare({ config: configWith(false, GATE_OFF), overlay: broken })), [
    'classic.yaml: flow.children.8: Every route to a delivery step must run a review; one does not.',
    `workflows/demo.yaml: (root): ${NO_CHECK}`,
  ]);
  // And it needs the review on to close it at every layer: an overlay that turns Claude off does
  // not, and is the layer cited.
  assert.deepEqual(await failure(async () => prepare({ config: configWith(false, GATE_OFF), overlay: 'schema_version: 1\nextends: classic\nsteps:\n  claude_review: {enabled: false}\n' })), [
    'workflows/demo.yaml: (root): Every route to a delivery step must run a review; one does not.',
  ]);
  assert.deepEqual(await failure(async () => prepare({ config: configWith(false, GATE_OFF), lines: ['overrides: claude_review:enabled=false'] })), [
    `${TASK}: overrides: Every route to a delivery step must run a review; one does not.`,
  ]);
});

test('the snapshot\'s payload: the classic excerpts, e2e and tests slots, command fingerprints by binding, no command text or environment value', async () => {
  const pick = ({ payload }: Prepared): string => JSON.stringify({ floor_gaps: payload.floor_gaps, required_check_ids: payload.required_check_ids });
  assert.equal(pick(await prepare({ review: 'claude' })), '{"floor_gaps":[],"required_check_ids":[{"any_of":["claude_review","codex_gate"]},"evidence","tests"]}');
  assert.equal(pick(await prepare({ review: 'codex' })), '{"floor_gaps":[],"required_check_ids":[{"any_of":["codex_gate"]},"evidence","tests"]}');
  const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
  const plain = (await prepare()).payload;
  assert.equal(plain.schema_version, 1);
  assert.equal(plain.template_id, 'classic');
  assert.deepEqual(plain.command_fingerprints, { tests: sha('npm test') });
  assert.equal(JSON.stringify(plain.workflow).includes('"id":"e2e"'), false);
  // Without an e2e step its Fix edge goes; the command edges (from mr_prep, never from e2e) all stay.
  assert.deepEqual(plain.workflow.transitions!.map((transition) => transition.id), ['review_fix', 'simplify_failed', 'tests_fix', 'last_review_triage_fix', ...STOCK_EDGES.map((edge) => edge.id)]);
  // No test command: the tests slot stays, required, its fingerprint null.
  const { name, readCheckout, workCheckout } = WORKSPACE;
  const untested = (await prepare({ workspace: { name, readCheckout, workCheckout } })).payload;
  assert.deepEqual([untested.command_fingerprints, untested.required_check_ids.includes('tests'), stepOf(untested.workflow, 'tests').floor], [{ tests: null }, true, 'tests']);
  // An e2e command: the e2e step, its ID and its fingerprint; the exact bytes are hashed.
  const e2e = (await prepare({ workspace: { ...WORKSPACE, e2eCommand: ' npm run e2e é ' } })).payload;
  assert.deepEqual([e2e.required_check_ids, e2e.command_fingerprints], [[{ any_of: ['claude_review', 'codex_gate'] }, 'e2e', 'evidence', 'tests'], { e2e: sha(' npm run e2e é '), tests: sha('npm test') }]);
  assert.equal(stepOf(e2e.workflow, 'e2e').floor, 'e2e');
  // An e2e command present but its step skippable: the floor is broken.
  assert.deepEqual(await failure(async () => prepare({ workspace: { ...WORKSPACE, e2eCommand: 'npm run e2e' }, overlay: 'schema_version: 1\nextends: classic\nsteps:\n  e2e: {when: {fact: fix_due, equals: true}}\n' })), [
    'workflows/demo.yaml: (root): Every route to a delivery step must run the workspace\'s end-to-end check, and one does not: the step e2e must run e2e_command of workspaces.json, not a command of a workflow file, and no condition may skip it.',
  ]);
  // Without one, a reference to the pruned step is refused where it is made.
  const pointer = 'schema_version: 1\nextends: classic\ninsert_after:\n  - {after: clean, step: {id: after_e2e, executor: builtin, action: clean, when: {result: e2e, status: pass}}}\n';
  const refused = await failure(async () => prepare({ overlay: pointer }));
  assert.deepEqual(refused.map((line) => line.replace(/:\d+:\d+:/, ':L:C:')), ['workflows/demo.yaml:L:C: insert_after.0.step.when.result: Unknown node.']);
  // Setting names and credential mappings stay; no command text or environment value is stored.
  const credentials = 'schema_version: 1\nextends: classic\nbindings:\n  commands:\n    tests: {setting: test_command, credentials: {NPM_TOKEN: {env: SF_NPM_TOKEN}}}\n';
  const kept = await prepare({ overlay: credentials, workspace: { ...WORKSPACE, testCommand: 'npm test --token=hidden' } });
  assert.deepEqual(kept.payload.workflow.bindings.commands!.tests, { setting: 'test_command', credentials: { NPM_TOKEN: { env: 'SF_NPM_TOKEN' } } });
  assert.equal(kept.payload.workflow.bindings.actions!.implement!.settings!.model, 'SF_MODEL');
  assert.ok(!kept.bytes.toString('utf8').includes('hidden') && !kept.bytes.toString('utf8').includes('npm test'));
});

test('the snapshot\'s bytes: digest then payload in its key order, two-space indents, one final LF; the digest is the canonical payload\'s, stable under reordered keys, not under reordered arrays or an edited command', async () => {
  const { bytes, digest, payload } = await prepare();
  const text = bytes.toString('utf8');
  assert.equal(text, `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  assert.ok(text.startsWith('{\n  "digest": "') && text.endsWith('}\n') && !text.endsWith('\n\n'));
  assert.deepEqual(Object.keys(payload), ['schema_version', 'template_id', 'workflow', 'required_check_ids', 'floor_gaps', 'command_fingerprints']);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(workflowSnapshotDigest(payload), digest);
  // The canonical form: compact, keys sorted by code unit at every depth (B, _x, a, é), arrays in order.
  const small = { schema_version: 1, template_id: 't', workflow: { b: [2, 1], é: true, a: { d: null, c: 'é' }, _x: 1, B: 0 }, required_check_ids: ['x', { any_of: ['a', 'b'] }], floor_gaps: [], command_fingerprints: { tests: null } } as unknown as WorkflowSnapshotV1;
  const canonical = '{"command_fingerprints":{"tests":null},"floor_gaps":[],"required_check_ids":["x",{"any_of":["a","b"]}],"schema_version":1,"template_id":"t","workflow":{"B":0,"_x":1,"a":{"c":"é","d":null},"b":[2,1],"é":true}}';
  assert.equal(workflowSnapshotDigest(small), createHash('sha256').update(canonical, 'utf8').digest('hex'));
  const reverseKeys = (value: unknown): unknown => (Array.isArray(value) ? value.map(reverseKeys) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)])) : value);
  assert.equal(workflowSnapshotDigest(reverseKeys(payload) as WorkflowSnapshotV1), digest);
  assert.notEqual(workflowSnapshotDigest({ ...payload, required_check_ids: [...payload.required_check_ids].reverse() }), digest);
  assert.notEqual(workflowSnapshotDigest({ ...payload, workflow: { ...payload.workflow, transitions: [...payload.workflow.transitions!].reverse() } }), digest);
  // The same inputs give the same bytes; an edited command changes its fingerprint and the digest.
  assert.deepEqual((await prepare()).bytes, bytes);
  const edited = await prepare({ workspace: { ...WORKSPACE, testCommand: 'npm test ' } });
  assert.notEqual(edited.payload.command_fingerprints.tests, payload.command_fingerprints.tests);
  assert.notEqual(edited.digest, digest);
});

test('a decision binding of an overlay replaces the template\'s entry whole; the effective workflow checks it against the registry, cited at the overlay', async () => {
  const caps = '    caps: {category_handler: cap_reached, mode: propose, rule_version: v1, actions: {stop: stop, accept: accept}, arbitration: {actions: [accept], disputed_vendors: {claude: codex_gate, codex: claude_review}}}\n';
  const template = mini([A]).replace('  commands:\n', `  decisions:\n${caps}  commands:\n`).replace('    gate: {executor: codex, handler: gate}\n', '    gate: {executor: codex, handler: gate}\n    codex_gate: {executor: codex, handler: codex_gate}\n    claude_review: {executor: claude, handler: claude_review}\n');
  assert.deepEqual(buildWorkflow('mini', template).workflow.bindings.decisions!.caps!.arbitration!.actions, ['accept']);
  // The overlay's entry replaces the whole entry: its arbitration is gone with the human mode.
  const overlay = 'schema_version: 1\nextends: mini\nbindings:\n  decisions:\n    caps: {category_handler: cap_reached, mode: human, rule_version: v1, actions: {stop: stop}}\n';
  assert.deepEqual(buildWorkflow('mini', template, { workspace: 'demo', text: overlay }).workflow.bindings.decisions, { caps: { category_handler: 'cap_reached', mode: 'human', rule_version: 'v1', actions: { stop: 'stop' } } });
  const broken = 'schema_version: 1\nextends: mini\nbindings:\n  decisions:\n    caps: {category_handler: cap_reached, mode: human, rule_version: v1, actions: {stop: retry}}\n';
  assert.deepEqual(failureSync(() => buildWorkflow('mini', template, { workspace: 'demo', text: broken })), [
    `workflows/demo.yaml:${at(broken, 'stop: retry')}: bindings.decisions.caps.actions.stop: Not an action handler of the category.`,
  ]);
  // A frozen snapshot's workflow is checked the same way on its own.
  const workflow = buildWorkflow('mini', template).workflow;
  assert.deepEqual(validateEffectiveWorkflow(workflow), workflow);
  const versioned = structuredClone(workflow) as unknown as { bindings: { decisions: { caps: { rule_version: string } } } };
  versioned.bindings.decisions.caps.rule_version = 'v2';
  assert.deepEqual(failureSync(() => validateEffectiveWorkflow(versioned)), ['workflow: bindings.decisions.caps.rule_version: Expected "v1".']);
});

// The managed preview: an overlay's patch of the template's builtin handover step, with a shell
// command binding of its own.
const previewOverlay = (preview: string, commands = '    preview: {shell: npm run dev}'): string =>
  `schema_version: 1\nextends: classic\nbindings:\n  commands:\n${commands}\nsteps:\n  handover:\n    preview: ${preview}\n`;
const handoverOf = (workflow: Template): Step => {
  const find = (node: Group | Step): Step | undefined => (isGroup(node) ? node.children.map(find).find((step) => step !== undefined) : node.id === 'handover' ? node : undefined);
  return find(workflow.flow)!;
};

test('a preview on the builtin handover step: its defaults filled in, kept by the snapshot\'s own check, and in the JSON Schema only under an overlay\'s step patch', async () => {
  const loaded = await loadWorkflow('demo', await settings(previewOverlay('{command: preview, port: 4173}')));
  assert.deepEqual(handoverOf(loaded.workflow).preview, { command: 'preview', port: 4173, readiness_path: '/', timeout_ms: 30000 });
  assert.deepEqual(validateEffectiveWorkflow(structuredClone(loaded.workflow)), loaded.workflow);
  const explicit = await loadWorkflow('demo', await settings(previewOverlay('{command: preview, port: 1024, readiness_path: /health/ready, timeout_ms: 120000}')));
  assert.deepEqual(handoverOf(explicit.workflow).preview, { command: 'preview', port: 1024, readiness_path: '/health/ready', timeout_ms: 120000 });
  // Generated and runtime schemas agree: the overlay's patch has it, a template step does not.
  const schema = workflowJsonSchema();
  const patchProperties = ((schema.anyOf as Array<{ properties: Record<string, { additionalProperties?: { properties: Record<string, unknown> } }> }>)[1]!.properties.steps!.additionalProperties!.properties);
  assert.deepEqual(Object.keys(patchProperties.preview as { properties: object }).includes('properties'), true);
  assert.deepEqual(Object.keys((patchProperties.preview as { properties: object }).properties), ['command', 'port', 'readiness_path', 'timeout_ms']);
  assert.equal(JSON.stringify((schema.$defs as Record<string, unknown>).node).includes('preview'), false);
});

test('a preview is refused anywhere but the template\'s builtin handover step: a template step, an insert, another step\'s patch, a handover patched off its handler, and a Task override', async () => {
  const template = mini([`- {id: a, executor: builtin, action: handover, preview: {command: preview, port: 4173}}`]).replace('  commands:', '  commands:\n    preview: {shell: npm run dev}');
  assert.match((await failure(() => buildWorkflow('mini', template))).join('\n'), /flow\.children\.0\.preview: Unknown field\./);
  const inserted = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: extra, executor: builtin, action: handover, preview: {command: tests, port: 4173}}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(inserted))), [`workflows/demo.yaml:${at(inserted, 'preview')}: insert_after.0.step.preview: Unknown field.`]);
  const other = previewOverlay('{command: preview, port: 4173}').replace('  handover:', '  clean:');
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(other))), [`workflows/demo.yaml:${at(other, 'preview', 2)}: steps.clean.preview: Only the template's builtin handover step takes a preview.`]);
  // The overlay's own changes do not make a target: the template's step is what counts, and the merged step is checked too.
  const moved = previewOverlay('{command: preview, port: 4173}').replace('    preview: {command', '    action: commit\n    preview: {command');
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(moved))), [`workflows/demo.yaml:${at(moved, 'preview', 2)}: steps.handover.preview: Only the template's builtin handover step takes a preview.`]);
  const rebound = `${previewOverlay('{command: preview, port: 4173}').replace('bindings:\n', 'bindings:\n  actions:\n    handover: {executor: builtin, handler: commit}\n')}`;
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(rebound))), [`workflows/demo.yaml:${at(rebound, 'preview', 2)}: steps.handover.preview: Only the template's builtin handover step takes a preview.`]);
  // A Task's overrides keep their own fields.
  assert.throws(() => taskWorkflow(taskText('overrides: handover:preview=npm'), TASK), /The field must be one of model, effort, executor, enabled, skills\./);
});

test('a preview\'s command is a shell binding without credentials; a missing binding, a setting and a credentialed shell are refused at the command', async () => {
  const cases: Array<[string, string]> = [
    ['{command: missing, port: 4173}', '    preview: {shell: npm run dev}'],
    ['{command: tests, port: 4173}', '    preview: {shell: npm run dev}'],
    ['{command: preview, port: 4173}', '    preview: {shell: npm run dev, credentials: {TOKEN: {env: SF_TOKEN}}}'],
  ];
  for (const [preview, commands] of cases) {
    const text = previewOverlay(preview, commands);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, 'command:', 1)}: steps.handover.preview.command: The preview's command must be a shell command binding without credentials.`], preview + commands);
  }
  // An empty credentials map holds none.
  await loadWorkflow('demo', await settings(previewOverlay('{command: preview, port: 4173}', '    preview: {shell: npm run dev, credentials: {}}')));
});

test('a preview\'s readiness path has exactly one leading slash and no backslash, whitespace, control, query or fragment; its port and timeout keep their bounds', async () => {
  const accepted = ['/', '/check', '/health', '/a/b.json', '/a//b', '/a%20b', '/é', '/健康', '/😀'];
  for (const path of accepted) {
    const loaded = await loadWorkflow('demo', await settings(previewOverlay(`{command: preview, port: 4173, readiness_path: ${JSON.stringify(path)}}`)));
    assert.equal(handoverOf(loaded.workflow).preview!.readiness_path, path);
  }
  const refused: string[] = [];
  for (const path of ['', 'health', '//host', '/a\u0000', '/a\u001f', '/a\u007f', '/a\u009f', '/a ', '/a b', '/a\tb', '/a\\b', '/a?x=1', '/a#top', '/a\u0007', '/a\u0085', '/a b']) {
    refused.push(path);
    const text = previewOverlay(`{command: preview, port: 4173, readiness_path: ${JSON.stringify(path)}}`);
    const found = await failure(async () => loadWorkflow('demo', await settings(text)));
    assert.equal(found.length, 1, JSON.stringify(path));
    assert.match(found[0]!, /steps\.handover\.preview\.readiness_path: Must match /, JSON.stringify(path));
  }
  // The generated JSON Schema carries only the pattern's source, no flag. Compiled without a flag (a
  // plain JSON Schema consumer) and with the Unicode flag, it accepts and refuses the same paths as the runtime.
  const patch = (workflowJsonSchema().anyOf as Array<{ properties: Record<string, { additionalProperties: { properties: Record<string, { properties: Record<string, { pattern?: string }> }> } }> }>)[1]!;
  const source = patch.properties.steps!.additionalProperties.properties.preview!.properties.readiness_path!.pattern!;
  for (const compiled of [new RegExp(source), new RegExp(source, 'u')]) {
    for (const path of accepted) assert.equal(compiled.test(path), true, `/${compiled.flags} ${JSON.stringify(path)}`);
    for (const path of refused) assert.equal(compiled.test(path), false, `/${compiled.flags} ${JSON.stringify(path)}`);
  }
  const bounds: Array<[string, string]> = [
    ['port: 1023', 'port: Must be at least 1024.'], ['port: 65536', 'port: Must be at most 65535.'], ['port: 4173.5', 'port: Expected int.'],
    ['timeout_ms: 999', 'timeout_ms: Must be at least 1000.'], ['timeout_ms: 120001', 'timeout_ms: Must be at most 120000.'],
  ];
  for (const [field, message] of bounds) {
    const text = previewOverlay(`{command: preview, port: 4173, ${field}}`.replace('port: 4173, port', 'port'));
    assert.deepEqual((await failure(async () => loadWorkflow('demo', await settings(text)))).map((line) => line.replace(/^[^ ]+ /, '')), [`steps.handover.preview.${message}`], field);
  }
  await loadWorkflow('demo', await settings(previewOverlay('{command: preview, port: 65535, timeout_ms: 1000}')));
  assert.deepEqual((await failure(async () => loadWorkflow('demo', await settings(previewOverlay('{port: 4173}'))))).map((line) => line.replace(/^[^ ]+ /, '')), ['steps.handover.preview.command: Required field is missing.']);
  assert.deepEqual((await failure(async () => loadWorkflow('demo', await settings(previewOverlay('{command: preview, port: 4173, host: 0.0.0.0}'))))).map((line) => line.replace(/^[^ ]+ /, '')), ['steps.handover.preview.host: Unknown field.']);
});

// An MR text the factory takes as valid.
const FLOOR_MR_TEXT = [
  'feat(T-1): Change the README', '',
  '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
  '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'Not checked: nothing to run.', '## Screenshots', 'N/A',
  '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
].join('\n');

test('the quality floor before the commit is met by a passing run whose output names home files: its log kept with those lines replaced, cited as the tests\' evidence, the run never pinned', async () => {
  const env = await newEnv('workflow-floor-masked', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'workflow-floor-masked-repo', true);
  // The factory's own test names mention home dotfiles the short way.
  const command = "printf '%s\\n' '✔ refuses ~/.codex/auth.json' 'ok 2 - reads the worktree' '✔ never reads ~/.ssh/id_rsa' 'ℹ pass 3'";
  await saveRegistry({ workspaces: { app: { read_checkout: repo, test_command: command } } }, env.config);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { '.software-factory/T-1.mr.md': FLOOR_MR_TEXT }, text: 'prepared' }]);
  await reviewScript(env, [{ output: { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'ready_for_human_review', 1);
    const jobDir = join(env.state, 'jobs', 'app', 'T-1');
    const attempts = await readdir(join(jobDir, 'evidence', 'tests'));
    assert.equal(attempts.length, 1);
    assert.equal(await readFile(join(jobDir, 'evidence', 'tests', attempts[0]!, 'output.log'), 'utf8'), `${WITHHELD_LINE}\nok 2 - reads the worktree\n${WITHHELD_LINE}\nℹ pass 3\n`);
    const checkpoint = JSON.parse(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8')) as { results: Record<string, { status: string }>; superseded?: string };
    assert.deepEqual([checkpoint.results.evidence?.status, checkpoint.superseded], ['pass', undefined]);
  } finally {
    await stop(served);
  }
});

// ---------- Skill selection (ADR 0006, Part 4B) ----------

// The installed skills' names a list is checked against (src/skills.ts's skillMembers).
const installed = async (): Promise<ReadonlySet<string>> => new Set(['implement', 'tdd', 'frontend-design']);

// The same, counting its reads.
function countedMembers(): { members: () => Promise<ReadonlySet<string>>; reads: () => number } {
  let reads = 0;
  return { members: () => { reads += 1; return installed(); }, reads: () => reads };
}

const loadSkills = async (root: string, task?: string, members = installed): Promise<Template> => (await loadWorkflow('demo', root, task === undefined ? undefined : taskWorkflow(taskText(task), TASK), undefined, undefined, members)).workflow;

test('skills: the schema shares one ordered, unique ID list between steps and overlay patches, and the JSON Schema says so', () => {
  const schema = JSON.stringify(workflowJsonSchema());
  const lists = schema.match(/"skills":\{"type":"array","items":\{"type":"string","pattern":"\^\[a-z\]\[a-z0-9_-\]\*\$"\},"uniqueItems":true\}/g) ?? [];
  assert.equal(lists.length, 12, 'a template step\'s skills and the three of a template\'s planning stage, an overlay patch\'s, the two inserted steps\', the overlay\'s four lists of the planning and an own workflow\'s step\'s');
  assert.ok(PATCH_FIELDS.includes('skills'));
});

test('skills: template, overlay and Task layers each replace a step\'s list whole, in order; [] clears; the installed skills are read once, only when a layer names one', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd, implement]}\n  claude_review: {skills: [frontend-design]}\n  fix: {skills: []}\n';
  const root = await settings(overlay);
  const byOverlay = await loadSkills(root);
  assert.deepEqual([stepOf(byOverlay, 'implement').skills, stepOf(byOverlay, 'claude_review').skills, stepOf(byOverlay, 'fix').skills], [['tdd', 'implement'], ['frontend-design'], []]);
  const byTask = await loadSkills(root, 'overrides: implement:skills=implement+tdd, claude_review:skills=[], codex_gate:skills=tdd');
  assert.deepEqual([stepOf(byTask, 'implement').skills, stepOf(byTask, 'claude_review').skills, stepOf(byTask, 'codex_gate').skills], [['implement', 'tdd'], [], ['tdd']]);
  // One read whatever the layers name; none when no layer names a skill (a clearing list names none).
  const counted = countedMembers();
  await loadWorkflow('demo', root, taskWorkflow(taskText('overrides: fix:skills=tdd'), TASK), undefined, undefined, counted.members);
  assert.equal(counted.reads(), 1);
  const none = await settings('schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: []}\n');
  const silent = countedMembers();
  await loadWorkflow('demo', none, taskWorkflow(taskText('overrides: fix:skills=[]'), TASK), undefined, undefined, silent.members);
  assert.equal(silent.reads(), 0);
  // Without the opt-in (a structural load: the routing) any name passes.
  assert.deepEqual(stepOf((await loadWorkflow('demo', none, taskWorkflow(taskText('overrides: fix:skills=nobody'), TASK))).workflow, 'fix').skills, ['nobody']);
});

test('skills: a skill that is not installed is refused at the layer that names it, before a later layer replaces it, by its place and never its name', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd, secret-skill]}\n';
  const root = await settings(overlay);
  const cited = [`workflows/demo.yaml:${at(overlay, 'skills')}: steps.implement.skills: Skill 2 is not installed (sf skills lists the installed ones).`];
  assert.deepEqual(await failure(() => loadSkills(root)), cited);
  // The Task's replacement does not save the overlay's list: it is checked at its own layer first.
  assert.deepEqual(await failure(() => loadSkills(root, 'overrides: implement:skills=tdd')), cited);
  const clean = await settings('schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd]}\n');
  const lines = await failure(() => loadSkills(clean, 'overrides: fix:model=m, implement:skills=tdd+hidden-name'));
  assert.deepEqual(lines, [`${TASK}: overrides entry 2: Skill 2 is not installed (sf skills lists the installed ones).`]);
  assert.ok(!lines.join('\n').includes('hidden-name') && !lines.join('\n').includes('secret-skill'));
  // An inserted step's list is cited at its insert; with no skill installed every name is refused.
  const inserted = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: polish, executor: claude, action: claude_review, skills: [tdd]}\n';
  assert.deepEqual(await failure(async () => loadSkills(await settings(inserted), undefined, async () => new Set())), [`workflows/demo.yaml:${at(inserted, 'skills')}: insert_after.0.step.skills: Skill 1 is not installed (sf skills lists the installed ones).`]);
});

test('skills: with none of the skills installed the template\'s own lists stand and nothing is read for them; the same names in the shared file, the workspace\'s own and a Task are refused at their file and field', async () => {
  let reads = 0;
  const nothing = async (): Promise<ReadonlySet<string>> => { reads += 1; return new Set(); };
  const factory = await loadSkills(await settings(), undefined, nothing);
  assert.deepEqual(stepLists(factory), {
    implement: DEFAULT_ROLES.implementer, fix: DEFAULT_ROLES.implementer, mr_text: DEFAULT_ROLES.implementer, claude_review: DEFAULT_ROLES.claude_review, codex_gate: DEFAULT_ROLES.codex_gate,
  });
  assert.deepEqual(factory.planning!.stages.flatMap((stage) => (stage.skills ?? stage.claude ?? stage.codex) === undefined ? [] : [[stage.id, stage.skills]]), [['planner_session', DEFAULT_ROLES.planner]]);
  assert.equal(reads, 0);
  // The template's names again, each from a person: at a step and at the planner's stage.
  const refused = (place: string, names: readonly string[]): string[] => names.map((_name, index) => `${place}: Skill ${index + 1} is not installed (sf skills lists the installed ones).`);
  const step =(from: string): string => `schema_version: 1\nextends: ${from}\nsteps:\n  implement: {skills: [implement, tdd, code-review, grilling]}\n`;
  const planner = (from: string): string => `schema_version: 1\nextends: ${from}\nplanning: {planner_session: {skills: [grilling, prototype]}}\n`;
  for (const [text, field, names] of [[step, 'steps.implement.skills', DEFAULT_ROLES.implementer], [planner, 'planning.planner_session.skills', DEFAULT_ROLES.planner]] as const) {
    const [shared, own] = [text('classic'), text('shared')];
    assert.deepEqual(await failure(async () => loadSkills(await sharing(shared), undefined, nothing)), refused(`workflows/_shared.yaml:${at(shared, 'skills')}: ${field}`, names));
    assert.deepEqual(await failure(async () => loadSkills(await sharing('schema_version: 1\nextends: classic\n', own), undefined, nothing)), refused(`workflows/demo.yaml:${at(own, 'skills')}: ${field}`, names));
  }
  assert.deepEqual(await failure(async () => loadSkills(await settings(), 'overrides: claude_review:skills=code-review', nothing)), refused(`${TASK}: overrides entry 1`, DEFAULT_ROLES.claude_review));
});

test('skills: a step whose launch uses none takes no nonempty list, at every layer; an empty one goes anywhere; every other Claude or Codex step takes one at each', async () => {
  const refusal = 'This step\'s launch takes no skills.';
  const listed = (step: string, list = '[tdd]'): string => `schema_version: 1\nextends: classic\nsteps:\n  ${step}: {skills: ${list}}\n`;
  const overlay = listed('design_review');
  assert.deepEqual(await failure(async () => loadSkills(await settings(overlay))), [`workflows/demo.yaml:${at(overlay, 'skills')}: steps.design_review.skills: ${refusal}`]);
  assert.deepEqual(await failure(async () => loadSkills(await sharing(overlay))), [`workflows/_shared.yaml:${at(overlay, 'skills')}: steps.design_review.skills: ${refusal}`]);
  assert.deepEqual(await failure(async () => loadSkills(await settings(), 'overrides: design_review:skills=tdd')), [`${TASK}: overrides entry 1: ${refusal}`]);
  assert.deepEqual(stepOf(await loadSkills(await settings(listed('design_review', '[]'))), 'design_review').skills, []);
  for (const step of ['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review']) {
    assert.deepEqual(stepOf(await loadSkills(await settings(listed(step))), step).skills, ['tdd'], step);
    assert.deepEqual(stepOf(await loadSkills(await sharing(listed(step))), step).skills, ['tdd'], step);
    assert.deepEqual(stepOf(await loadSkills(await sharing(listed(step), listed(step, '[implement, tdd]').replace('classic', 'shared'))), step).skills, ['implement', 'tdd'], step);
    assert.deepEqual(stepOf(await loadSkills(await settings(listed(step, '[]')), `overrides: ${step}:skills=tdd`), step).skills, ['tdd'], step);
    // The template's own list.
    const text = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
    const bare = text.replace(new RegExp(`( +- id: ${step}\\n(?: +[a-z_]+: [a-z_]+\\n)+) +skills: .*\\n`, 'u'), '$1');
    const template = bare.replace(new RegExp(`( +- id: ${step}\\n( +)executor: [a-z]+\\n)`, 'u'), '$1$2skills: [tdd]\n');
    assert.notEqual(template, bare, step);
    assert.deepEqual(stepOf(buildWorkflow('classic', template).workflow, step).skills, ['tdd'], step);
  }
});

test('skills: malformed and repeated IDs refused at the overlay\'s field and the Task\'s entry; a group or an unknown step takes none', async () => {
  const malformed = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [Bad_Name]}\n  fix: {skills: [tdd, tdd]}\n';
  assert.deepEqual(await failure(async () => loadSkills(await settings(malformed))), [
    `workflows/demo.yaml:${at(malformed, 'Bad_Name')}: steps.implement.skills.0: Must match ^[a-z][a-z0-9_-]*$.`,
    `workflows/demo.yaml:${at(malformed, 'skills', 2)}: steps.fix.skills: Skills must be distinct.`,
  ]);
  const entries = 'overrides: implement:skills=a++b, fix:skills=tdd+tdd, simplify:skills=Upper, mr_text:skills=, review_round:skills=tdd, nowhere:skills=tdd';
  assert.deepEqual(await failure(() => taskWorkflow(taskText(entries), TASK)), [
    `${TASK}: overrides entry 1: Skill IDs must match ^[a-z][a-z0-9_-]*$, joined by + (or [] for none).`,
    `${TASK}: overrides entry 2: Skills must be distinct.`,
    `${TASK}: overrides entry 3: Skill IDs must match ^[a-z][a-z0-9_-]*$, joined by + (or [] for none).`,
    `${TASK}: overrides entry 4: The value must not be blank.`,
  ]);
  assert.deepEqual(await failure(async () => loadSkills(await settings(), 'overrides: review_round:skills=tdd, nowhere:skills=tdd')), [
    `${TASK}: overrides entry 1: Only steps can be overridden, not groups.`,
    `${TASK}: overrides entry 2: Unknown step.`,
  ]);
  assert.deepEqual(taskWorkflow(taskText('overrides: " implement:skills= implement + tdd " # spaced')).overrides, [{ entry: 1, step: 'implement', field: 'skills', value: ['implement', 'tdd'] }]);
});

test('skills: only a Claude or Codex agent step takes a nonempty list, at every layer; an empty list goes anywhere', async () => {
  const command = 'schema_version: 1\nextends: classic\nsteps:\n  tests: {skills: [tdd]}\n  clean: {skills: []}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(command))), [`workflows/demo.yaml:${at(command, 'skills')}: steps.tests.skills: Only a Claude or Codex agent step takes skills.`]);
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(), taskWorkflow(taskText('overrides: handover:skills=tdd'), TASK))), [`${TASK}: overrides entry 1: Only a Claude or Codex agent step takes skills.`]);
  const other = 'schema_version: 1\nextends: classic\nbindings:\n  executors:\n    gemini: {kind: agent, handler: gemini}\n  actions:\n    gemini_review: {executor: gemini, handler: claude_review}\ninsert_after:\n  - after: clean\n    step: {id: second_look, executor: gemini, action: gemini_review, skills: [tdd]}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(other))), [`workflows/demo.yaml:${at(other, 'skills')}: insert_after.0.step.skills: Only a Claude or Codex agent step takes skills.`]);
  // An executor change that leaves a list on a step no agent runs is cited at the change.
  const moved = 'schema_version: 1\nextends: classic\nsteps:\n  claude_review: {skills: [tdd]}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(moved), taskWorkflow(taskText('overrides: claude_review:executor=builtin, claude_review:model=m'), TASK))).then((lines) => lines.filter((line) => line.includes('skills'))), [`${TASK}: overrides entry 1: Only a Claude or Codex agent step takes skills.`]);
  assert.deepEqual(stepOf((await loadWorkflow('demo', await settings(command.replace('{skills: [tdd]}', '{skills: []}')))).workflow, 'tests').skills, []);
});

test('skills: the overrides keep 32 entries and 4096 bytes after overrides:, spaces, quotes and comments included', async () => {
  const entries = Array.from({ length: 32 }, (_, index) => `step${index}:skills=${index % 2 === 0 ? 'tdd+implement' : '[]'}`);
  assert.deepEqual(taskWorkflow(taskText(`overrides: ${entries.join(', ')}`)).overrides.map((entry) => entry.value).slice(0, 2), [['tdd', 'implement'], []]);
  assert.deepEqual(await failure(() => taskWorkflow(taskText(`overrides: ${[...entries, 'fix:skills=[]'].join(', ')}`))), ['Task file: overrides: At most 32 entries are allowed.']);
  const head = ' "implement:skills=tdd+implement" # é';
  const fill = (bytes: number): string => head + 'x'.repeat(bytes - Buffer.byteLength(head, 'utf8'));
  assert.deepEqual(taskWorkflow(taskText(`overrides:${fill(4096)}`)).overrides, [{ entry: 1, step: 'implement', field: 'skills', value: ['tdd', 'implement'] }]);
  assert.deepEqual(await failure(() => taskWorkflow(taskText(`overrides:${fill(4097)}`))), ['Task file: overrides: The overrides take at most 4096 bytes.']);
});

test('sf workflow validate: each layer\'s skills checked against the installed ones; its diagnostics name the place, never the skill', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nsteps:\n  implement: {skills: [tdd, private-skill]}\n';
  const config = await registered(overlay);
  const agents = join(config, 'agents');
  for (const name of ['tdd', 'frontend-design']) {
    await mkdir(join(agents, 'skills', name), { recursive: true });
    await writeFile(join(agents, 'skills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  }
  await writeFile(join(agents, '.skill-lock.json'), JSON.stringify({ version: 3, skills: { tdd: { skillFolderHash: 'a1' }, 'frontend-design': {} } }));
  const skills = { SF_SKILLS_DIR: join(agents, 'skills') };
  const refused = sf(['workflow', 'validate', 'demo'], config, skills);
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, `workflows/demo.yaml:${at(overlay, 'skills')}: steps.implement.skills: Skill 2 is not installed (sf skills lists the installed ones).\n`);
  assert.ok(!refused.stderr.includes('private-skill'));
  const elsewhere = 'schema_version: 1\nextends: classic\nsteps:\n  design_review: {skills: [tdd]}\n';
  await writeFile(join(config, 'workflows', 'demo.yaml'), elsewhere);
  const misplaced = sf(['workflow', 'validate', 'demo'], config, skills);
  assert.deepEqual([misplaced.status, misplaced.stderr], [1, `workflows/demo.yaml:${at(elsewhere, 'skills')}: steps.design_review.skills: This step's launch takes no skills.\n`]);
  await writeFile(join(config, 'workflows', 'demo.yaml'), overlay.replace('private-skill', 'frontend-design'));
  const valid = sf(['workflow', 'validate', 'demo'], config, skills);
  assert.equal(valid.stderr, '');
  assert.equal(valid.status, 0);
  assert.ok(valid.stdout.includes('      skills:\n        - tdd\n        - frontend-design\n'), valid.stdout);
});

test('skills: parallel children of one action handler carry one list (absent and empty alike), so no launch can take a sibling\'s; other handlers and sequential steps differ freely', () => {
  const template = (r2: unknown, gate: unknown = ['tdd']) => JSON.stringify({
    schema_version: 1, id: 'par', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' } }, actions: { review: { executor: 'claude', handler: 'claude_review' }, gate: { executor: 'codex', handler: 'codex_gate' } } },
    flow: { id: 'root', kind: 'sequential', children: [
      { id: 'round', kind: 'parallel', children: [{ id: 'r1', executor: 'claude', action: 'review', skills: ['code-review'] }, { id: 'r2', executor: 'claude', action: 'review', ...(r2 === undefined ? {} : { skills: r2 }) }, { id: 'g', executor: 'codex', action: 'gate', skills: gate }] },
      { id: 'after', executor: 'claude', action: 'review', skills: ['other'] },
    ] },
  });
  const refused = /^par\.yaml:\d+:\d+: flow\.children\.0\.children\.1\.skills: Parallel steps of one handler take the same skills\.$/;
  for (const r2 of [['tdd'], undefined, []]) {
    const lines = failureSync(() => buildWorkflow('par', template(r2)));
    assert.equal(lines.length, 1, JSON.stringify(r2));
    assert.match(lines[0]!, refused);
  }
  assert.equal(buildWorkflow('par', template(['code-review'])).workflow.id, 'par', 'one list, the gate\'s its own');
  // An overlay that changes one sibling's list is refused at its field.
  const overlay = 'schema_version: 1\nextends: par\nsteps:\n  r1: {skills: []}\n';
  assert.deepEqual(failureSync(() => buildWorkflow('par', template(['code-review']), { workspace: 'demo', text: overlay })), [`workflows/demo.yaml:${at(overlay, 'skills')}: steps.r1.skills: Parallel steps of one handler take the same skills.`]);
});

test('the Design review: an approved Task may write the template; the stock step is skipped even with its fact true; a workspace that enables it skips it with the fact unset and reaches it with the fact true', async () => {
  assert.deepEqual(taskWriteFiles('# T-1: Reviewers publish\n\n## Files\n\n- Modify `factory/workflows/classic.yaml`: declare the fact.\n'), ['factory/workflows/classic.yaml']);
  const { workflow: stock } = await loadWorkflow('demo', await settings());
  const { workflow: enabled } = await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nsteps:\n  design_review: {enabled: true}\n'));
  const after = (workflow: typeof stock, facts: Record<string, boolean>): string | null => {
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const decision = evaluateSequential(workflow, { stepId: 'evidence', attempt: 'A1', iterations: 1, edgeUses: {} }, { stepId: 'evidence', attempt: 'A1', status: 'pass', findings: [] }, { facts, results: {}, usage, now: 0, edgeCapSettings: {} });
    assert.equal(decision.kind, 'advance');
    return decision.kind === 'advance' ? decision.to : null;
  };
  assert.deepEqual([after(stock, {}), after(stock, { design_review_due: true })], ['commit', 'commit']);
  assert.deepEqual([after(enabled, {}), after(enabled, { design_review_due: false }), after(enabled, { design_review_due: true })], ['commit', 'commit', 'design_review']);
});

test('the budget fuse\'s switch: limits.calibrated_budget defaults to false (classic, a template without it); an overlay sets it with limits alone, an explicit false over a template\'s true; a limit no overlay may set, an empty limits or a non-boolean is refused at its overlay field; the JSON Schema has it', async () => {
  const { workflow: classic } = await loadWorkflow('demo', await settings());
  assert.equal(classic.limits.calibrated_budget, false);
  assert.equal(buildWorkflow('mini', mini([A])).workflow.limits.calibrated_budget, false);
  const on = 'schema_version: 1\nextends: classic\nlimits: {calibrated_budget: true}\n';
  const loaded = await loadWorkflow('demo', await settings(on));
  assert.deepEqual([loaded.workflow.limits.calibrated_budget, loaded.workflow.limits.cost_usd, loaded.overlay], [true, null, 'workflows/demo.yaml']);
  // Each layer: the template's default, then the overlay's value.
  assert.deepEqual(loaded.layers().map((layer) => [layer.layer, layer.workflow.limits.calibrated_budget]), [['template', false], ['overlay', true]]);
  const opted = mini([A]).replace('limits: {iterations: 3, cost_usd: 1.5, codex_tokens: null}', 'limits: {iterations: 3, cost_usd: 1.5, codex_tokens: null, calibrated_budget: true}');
  assert.equal(buildWorkflow('mini', opted).workflow.limits.calibrated_budget, true);
  const off = 'schema_version: 1\nextends: mini\nlimits: {calibrated_budget: false}\n';
  const overridden = buildWorkflow('mini', opted, { workspace: 'demo', text: off }).workflow;
  assert.deepEqual([overridden.limits.calibrated_budget, overridden.limits.cost_usd], [false, 1.5]);
  for (const [text, field, message] of [
    ['schema_version: 1\nextends: mini\nlimits: {calibrated_budget: yes please}\n', 'calibrated_budget', 'limits.calibrated_budget: Expected boolean.'],
    ['schema_version: 1\nextends: mini\nlimits: {calibrated_budget: true, cost_usd: 9}\n', 'cost_usd', 'limits.cost_usd: Unknown field.'],
  ] as const) {
    assert.deepEqual(failureSync(() => buildWorkflow('mini', opted, { workspace: 'demo', text })), [`workflows/demo.yaml:${at(text, field)}: ${message}`], text);
  }
  const empty = 'schema_version: 1\nextends: mini\nlimits: {}\n';
  assert.deepEqual(failureSync(() => buildWorkflow('mini', opted, { workspace: 'demo', text: empty })).map((line) => line.replace(/^workflows\/demo\.yaml:\d+:\d+: /, '')), ['limits.calibrated_budget: Required field is missing.']);
  // The same words at a claim and without one.
  for (const claim of [CLAIM, undefined]) {
    const lines = await failure(async () => prepareWorkflowSnapshot(WORKSPACE, await limitConfig({}), taskText(), undefined, await settings(limitsOverlay('')), claim));
    assert.deepEqual(lines.map((line) => line.replace(/^workflows\/demo\.yaml:\d+:\d+: /, '')), ['limits.calibrated_budget: Required field is missing.']);
  }
  // The generated schema: both files' limits take it (optional), the overlay's beside the resolved limits and the two that a file may still name, at least one field in all.
  const options = workflowJsonSchema().anyOf as Array<{ properties: { limits: { properties: Record<string, { type?: string }>; required?: string[]; additionalProperties?: boolean; minProperties?: number } } }>;
  assert.equal(options[0]!.properties.limits.properties.calibrated_budget!.type, 'boolean');
  assert.ok(!(options[0]!.properties.limits.required ?? []).includes('calibrated_budget'));
  const overlaid = options[1]!.properties.limits;
  assert.deepEqual([Object.keys(overlaid.properties), overlaid.required, overlaid.additionalProperties, overlaid.minProperties], [['calibrated_budget', ...SAVED_LIMIT_NAMES, 'technical_failure_retries'], undefined, false, 1]);
  assert.deepEqual(overlaid.properties.implementer_turn_limit_continues, { type: 'integer', minimum: 0, maximum: 10 });
});

const limitsOverlay = (limits: string, id = 'classic'): string => `schema_version: 1\nextends: ${id}\nlimits: {${limits}}\n`;

test('an overlay\'s turn limits: each merged alone over the template\'s, the budget switch kept; the template\'s validators and the setting\'s most continuations hold; resolved_limits is no field of a workflow file', async () => {
  const { workflow: classic } = await loadWorkflow('demo', await settings());
  const loaded = async (limits: string): Promise<[Template['limits'], readonly string[] | undefined]> => {
    const { workflow, overlayLimits } = await loadWorkflow('demo', await settings(limitsOverlay(limits)));
    return [workflow.limits, overlayLimits];
  };
  assert.equal((await loadWorkflow('demo', await settings())).overlayLimits, undefined);
  assert.deepEqual(await loaded('review_max_turns: 12'), [{ ...classic.limits, review_max_turns: 12 }, ['review_max_turns']]);
  assert.deepEqual(await loaded('implementer_turn_limit_continues: 0'), [{ ...classic.limits, implementer_turn_limit_continues: 0 }, ['implementer_turn_limit_continues']]);
  // The template's own number is still the overlay's.
  assert.deepEqual(await loaded('implementer_max_turns: 150'), [classic.limits, ['implementer_max_turns']]);
  assert.deepEqual((await loaded('calibrated_budget: false, implementer_turn_limit_continues: 10'))[0], { ...classic.limits, calibrated_budget: false, implementer_turn_limit_continues: 10 });
  const opted = mini([A]).replace('codex_tokens: null}', 'codex_tokens: null, calibrated_budget: true}');
  assert.deepEqual(buildWorkflow('mini', opted, { workspace: 'demo', text: limitsOverlay('review_max_turns: 5', 'mini') }).workflow.limits, { iterations: 3, cost_usd: 1.5, codex_tokens: null, calibrated_budget: true, review_max_turns: 5 });
  for (const [field, value, message] of [
    ['implementer_max_turns', '0', 'Must be greater than 0.'], ['implementer_max_turns', 'null', 'Expected number.'], ['review_max_turns', '1.5', 'Expected int.'], ['review_max_turns', '"9"', 'Expected number.'],
    ['implementer_turn_limit_continues', '-1', 'Must be at least 0.'], ['implementer_turn_limit_continues', '11', 'Must be at most 10.'], ['iterations', '2', 'Unknown field.'], ['resolved_limits', '[review_max_turns]', 'Unknown field.'],
  ] as const) {
    const text = limitsOverlay(`${field}: ${value}`);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, field)}: limits.${field}: ${message}`], text);
  }
  const top = 'schema_version: 1\nextends: classic\nresolved_limits: [review_max_turns]\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(top))), [`workflows/demo.yaml:${at(top, 'resolved_limits')}: resolved_limits: Unknown field.`]);
  for (const [text, path] of [[`resolved_limits: [review_max_turns]\n${mini([A])}`, 'resolved_limits'], [mini([A]).replace('codex_tokens: null}', 'codex_tokens: null, resolved_limits: [review_max_turns]}'), 'limits.resolved_limits']] as const) {
    assert.deepEqual(await failure(() => buildWorkflow('mini', text)), [`mini.yaml:${at(text, 'resolved_limits')}: ${path}: Unknown field.`]);
  }
});

const budgetLine = (tokens: number, lines: number): string => `gate_token_budget: {tokens_per_block: ${tokens}, changed_lines_per_block: ${lines}}`;
const budgetOf = (tokens: number, lines = 2000) => ({ tokens_per_block: tokens, changed_lines_per_block: lines });

test('a settings file\'s limits of the reviews: each alone and with the others, the gate\'s budget replaced whole; 0, a text, a budget with one number or an unknown key is refused at its line', async () => {
  const { workflow: classic } = await loadWorkflow('demo', await settings());
  const loaded = async (limits: string) => {
    const { workflow, overlayLimits } = await loadWorkflow('demo', await settings(limitsOverlay(limits)));
    return [workflow.limits, overlayLimits];
  };
  assert.deepEqual(await loaded('stalled_review_rounds: 4'), [{ ...classic.limits, stalled_review_rounds: 4 }, ['stalled_review_rounds']]);
  assert.deepEqual(await loaded('stalled_gate_rounds: 1'), [{ ...classic.limits, stalled_gate_rounds: 1 }, ['stalled_gate_rounds']]);
  assert.deepEqual(await loaded(budgetLine(8_000_000, 1)), [{ ...classic.limits, gate_token_budget: budgetOf(8_000_000, 1) }, ['gate_token_budget']]);
  assert.deepEqual((await loaded(`review_max_turns: 12, ${budgetLine(7, 300)}, stalled_gate_rounds: 2, stalled_review_rounds: 9`))[0], {
    ...classic.limits, stalled_review_rounds: 9, stalled_gate_rounds: 2, review_max_turns: 12, gate_token_budget: budgetOf(7, 300),
  });
  for (const field of ['stalled_review_rounds', 'stalled_gate_rounds']) {
    for (const [value, message] of [['0', 'Must be greater than 0.'], ['"4"', 'Expected number.'], ['1.5', 'Expected int.'], ['null', 'Expected number.']] as const) {
      const text = limitsOverlay(`${field}: ${value}`);
      assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, field)}: limits.${field}: ${message}`], text);
    }
  }
  // Each number of the budget on its own line, so that the line cited is the field's.
  const inBudget = (...lines: string[]): string => ['schema_version: 1', 'extends: classic', 'limits:', '  gate_token_budget:', ...lines.map((line) => `    ${line}`), ''].join('\n');
  for (const [text, needle, message] of [
    [limitsOverlay('gate_token_budget: 0'), 'gate_token_budget', 'limits.gate_token_budget: Expected object.'],
    [limitsOverlay('gate_token_budget: "8000000"'), 'gate_token_budget', 'limits.gate_token_budget: Expected object.'],
    [inBudget('tokens_per_block: 8000000'), 'gate_token_budget', 'limits.gate_token_budget.changed_lines_per_block: Required field is missing.'],
    [inBudget('changed_lines_per_block: 2000'), 'gate_token_budget', 'limits.gate_token_budget.tokens_per_block: Required field is missing.'],
    [inBudget('tokens_per_block: 0', 'changed_lines_per_block: 2000'), 'tokens_per_block', 'limits.gate_token_budget.tokens_per_block: Must be greater than 0.'],
    [inBudget('tokens_per_block: 8000000', 'changed_lines_per_block: "2000"'), 'changed_lines_per_block', 'limits.gate_token_budget.changed_lines_per_block: Expected number.'],
    [inBudget('tokens_per_block: 8000000', 'changed_lines_per_block: 2000', 'files: 3'), 'files', 'limits.gate_token_budget.files: Unknown field.'],
  ] as const) {
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, needle)}: ${message}`], text);
  }
});

// A claim's skills, none selected.
const CLAIM: SnapshotClaim = { members: async () => new Set() };
// The factory's Config with the limits a claim resolves as env sets them, the environment file's values merged in as sf serve does.
async function limitConfig(env: Record<string, string>, file = ''): Promise<Config> {
  const path = join(await settings(), 'machine.env');
  await writeFile(path, file);
  const merged: NodeJS.ProcessEnv = { ...env };
  loadEnvFile(merged, [path]);
  const number = (name: string, fallback: number): number => Number(merged[name] || fallback);
  return {
    ...BOTH, toolStallMin: number('SF_TOOL_STALL_MIN', 10),
    maxTurns: number('SF_MAX_TURNS', 150), turnLimitContinues: number('SF_TURN_LIMIT_CONTINUES', 1), reviewMaxTurns: number('SF_REVIEW_MAX_TURNS', 60),
    maxIterations: number('SF_MAX_ITERATIONS', 3), gateMaxRounds: number('SF_GATE_MAX_ROUNDS', 5), gateMaxTokens: number('SF_GATE_MAX_TOKENS', 5_000_000), sources: settingSources(merged),
  };
}
async function claimed(config: Config, overlay?: string): Promise<{ bytes: Buffer; payload: WorkflowSnapshotV1 }> {
  const bytes = await prepareWorkflowSnapshot(WORKSPACE, config, taskText(), undefined, await settings(overlay), CLAIM);
  return { bytes, payload: parseSnapshot(bytes, 'workflow').payload };
}
const TURN_LIMITS = ['implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns'] as const;
const REVIEW_LIMITS = ['stalled_review_rounds', 'stalled_gate_rounds', 'gate_token_budget'] as const;
// The minutes of a hung command, which the template leaves to the factory's own.
const FACTORY_WORK = { tool_stall_minutes: 10 };
// A file and an older snapshot may name these two, which are no limits of a job.
const INERT = ['quick_fix_max_lines', 'quick_fix_max_files'] as const;
const INERT_ENTRIES = 'quick_fix_max_lines: 60, quick_fix_max_files: 4';
// The effective workflow or the snapshot names neither of the two anywhere.
const withoutInert = (value: unknown, what?: string): void => assert.doesNotMatch(JSON.stringify(value), /quick_fix_max/, what);
const turnLimits = ({ workflow: { limits } }: WorkflowSnapshotV1): unknown[] => TURN_LIMITS.map((name) => limits[name]);
const reviewLimits = ({ workflow: { limits } }: WorkflowSnapshotV1): unknown[] => REVIEW_LIMITS.map((name) => limits[name]);

test('a workflow claim freezes each turn limit on its own: the overlay\'s, else an explicit setting (the environment file\'s and 0 too), else the template\'s; a snapshot prepared without a claim resolves none.', async () => {
  const smoke = { SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30' };
  for (const [what, env, file, overlay, expected] of [
    ['the smoke\'s settings, no overlay', smoke, '', undefined, [40, 1, 30]],
    ['nothing set', {}, '', undefined, [150, 1, 60]],
    ['a partial overlay', smoke, '', 'review_max_turns: 12', [40, 1, 12]],
    ['the template\'s own number in the overlay', smoke, '', 'implementer_max_turns: 150', [150, 1, 30]],
    ['an overlay\'s 0 over a setting', { SF_TURN_LIMIT_CONTINUES: '3' }, '', 'implementer_turn_limit_continues: 0', [150, 0, 60]],
    ['an explicit 0', { SF_TURN_LIMIT_CONTINUES: '0' }, '', undefined, [150, 0, 60]],
    ['the environment file\'s', {}, 'SF_MAX_TURNS=77\nSF_TURN_LIMIT_CONTINUES=0\n', undefined, [77, 0, 60]],
    ['an empty setting', { SF_MAX_TURNS: '' }, '', 'calibrated_budget: false', [150, 1, 60]],
  ] as const) {
    const { payload } = await claimed(await limitConfig(env, file), overlay === undefined ? undefined : limitsOverlay(overlay));
    assert.deepEqual([turnLimits(payload), payload.resolved_limits], [expected, LIMIT_NAMES], what);
  }
  // The other limits stay the template's, and the factory's where it states none.
  const { workflow: classic } = await loadWorkflow('demo', await settings());
  const { payload } = await claimed(await limitConfig(smoke));
  assert.deepEqual(payload.workflow.limits, { ...classic.limits, ...FACTORY_WORK, implementer_max_turns: 40, review_max_turns: 30 });
  // Without a claim: the limits as merged, no key, the digest the settings do not touch.
  const plain = await prepare({ config: await limitConfig(smoke) });
  assert.deepEqual([turnLimits(plain.payload), Object.hasOwn(plain.payload, 'resolved_limits'), plain.digest], [[150, 1, 60], false, (await prepare()).digest]);
});

test('a workflow claim freezes each limit of the reviews on its own: the file\'s, else an explicit setting (the environment file\'s too), else the template\'s; the budget\'s two numbers never come from two sources; the claim names all seven limits', async () => {
  const six = ['stalled_review_rounds', 'stalled_gate_rounds', 'implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns', 'gate_token_budget'];
  assert.deepEqual([[...LIMIT_NAMES], [...SAVED_LIMIT_NAMES]], [[...six, 'tool_stall_minutes'], [...six, ...INERT, 'tool_stall_minutes']]);
  const set = { SF_MAX_ITERATIONS: '8', SF_GATE_MAX_ROUNDS: '7', SF_GATE_MAX_TOKENS: '9000' };
  for (const [what, env, file, overlay, expected] of [
    ['nothing set: the template\'s', {}, '', undefined, [3, 5, budgetOf(5_000_000)]],
    ['the settings', set, '', undefined, [8, 7, budgetOf(9000)]],
    ['the environment file\'s', {}, 'SF_MAX_ITERATIONS=6\nSF_GATE_MAX_ROUNDS=4\nSF_GATE_MAX_TOKENS=1234\n', undefined, [6, 4, budgetOf(1234)]],
    ['one of the environment file\'s', {}, 'SF_GATE_MAX_TOKENS=1234\n', undefined, [3, 5, budgetOf(1234)]],
    ['a file\'s review rounds beside the settings', set, '', 'stalled_review_rounds: 2', [2, 7, budgetOf(9000)]],
    ['a file\'s gate rounds beside the settings', set, '', 'stalled_gate_rounds: 1', [8, 1, budgetOf(9000)]],
    ['a file\'s budget, both its numbers, beside the settings', set, '', budgetLine(600, 100), [8, 7, budgetOf(600, 100)]],
    ['the template\'s own numbers in the file', set, '', `stalled_review_rounds: 3, stalled_gate_rounds: 5, ${budgetLine(5_000_000, 2000)}`, [3, 5, budgetOf(5_000_000)]],
    ['empty settings', { SF_MAX_ITERATIONS: '', SF_GATE_MAX_TOKENS: '' }, '', undefined, [3, 5, budgetOf(5_000_000)]],
  ] as const) {
    const { payload } = await claimed(await limitConfig(env, file), overlay === undefined ? undefined : limitsOverlay(overlay));
    assert.deepEqual([reviewLimits(payload), turnLimits(payload), payload.resolved_limits], [expected, [150, 1, 60], LIMIT_NAMES], what);
  }
  // A template whose budget has another block: the setting's budget replaces that whole too.
  const { limits } = (await loadWorkflow('demo', await settings())).workflow;
  const budgetFrom = async (env: Record<string, string>, declared: Template['limits']) => resolveLimits(declared, [], await limitConfig(env)).find(({ field }) => field === 'gate_token_budget');
  const other = { ...limits, gate_token_budget: budgetOf(70, 30) };
  assert.deepEqual(await budgetFrom({ SF_GATE_MAX_TOKENS: '9000' }, other), { field: 'gate_token_budget', value: budgetOf(9000), source: 'environment' });
  assert.deepEqual(await budgetFrom({}, other), { field: 'gate_token_budget', value: budgetOf(70, 30), source: 'template' });
  // Without a claim: the template's as merged, the settings apart.
  const plain = await prepare({ config: await limitConfig(set) });
  assert.deepEqual([reviewLimits(plain.payload), plain.digest], [[3, 5, budgetOf(5_000_000)], (await prepare()).digest]);
});

test('a file\'s minutes of a hung command and its two sizes of a quick fix, which the effective workflow leaves out: each alone and with the others, in a settings file and in a template alike; what is outside their bounds, a text or a fraction is refused at its line; 0 minutes is a number', async () => {
  const { workflow: classic } = await loadWorkflow('demo', await settings());
  assert.equal(Object.hasOwn(classic.limits, 'tool_stall_minutes'), false);
  const loaded = async (limits: string) => {
    const { workflow, overlayLimits } = await loadWorkflow('demo', await settings(limitsOverlay(limits)));
    return [workflow.limits, overlayLimits];
  };
  const template = (limits: string): string => mini([A]).replace('codex_tokens: null}', `codex_tokens: null, ${limits}}`);
  for (const value of [25, 0, 60]) {
    assert.deepEqual(await loaded(`tool_stall_minutes: ${value}`), [{ ...classic.limits, tool_stall_minutes: value }, ['tool_stall_minutes']]);
    assert.equal(buildWorkflow('mini', template(`tool_stall_minutes: ${value}`)).workflow.limits.tool_stall_minutes, value);
  }
  for (const field of INERT) {
    for (const value of [1, 60, 100_000]) {
      assert.deepEqual(await loaded(`${field}: ${value}`), [classic.limits, undefined]);
      withoutInert(buildWorkflow('mini', template(`${field}: ${value}`)).workflow);
    }
  }
  assert.deepEqual(await loaded(`tool_stall_minutes: 25, review_max_turns: 12, ${INERT_ENTRIES}`), [{ ...classic.limits, tool_stall_minutes: 25, review_max_turns: 12 }, ['review_max_turns', 'tool_stall_minutes']]);
  const size = [['0', 'Must be at least 1.'], ['100001', 'Must be at most 100000.'], ['"60"', 'Expected number.'], ['2.5', 'Expected int.'], ['null', 'Expected number.']] as const;
  for (const [field, refused] of [
    ['quick_fix_max_lines', size], ['quick_fix_max_files', size],
    ['tool_stall_minutes', [['-1', 'Must be at least 0.'], ['61', 'Must be at most 60.'], ['2.5', 'Expected int.'], ['"25"', 'Expected number.'], ['null', 'Expected number.']]],
  ] as const) {
    for (const [value, message] of refused) {
      const text = limitsOverlay(`${field}: ${value}`);
      assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, field)}: limits.${field}: ${message}`], text);
      const own = template(`${field}: ${value}`);
      assert.deepEqual(await failure(() => buildWorkflow('mini', own)), [`mini.yaml:${at(own, field)}: limits.${field}: ${message}`], own);
    }
  }
  const options = workflowJsonSchema().anyOf as Array<{ properties: { limits: { properties: Record<string, unknown> } } }>;
  const bounds = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
  assert.deepEqual(options.map(({ properties: { limits } }) => [...INERT, 'tool_stall_minutes'].map((name) => limits.properties[name])), Array(3).fill([bounds(1, 100_000), bounds(1, 100_000), bounds(0, 60)]));
});

test('a workflow claim freezes the minutes of a hung command: the own file\'s, the shared one\'s, an explicit setting (the environment file\'s and 0 too), the template\'s, the factory\'s; a Config without them counts as 10', async () => {
  const set = { SF_TOOL_STALL_MIN: '15' };
  for (const [what, env, file, root, expected] of [
    ['nothing set: the factory\'s own', {}, '', await settings(), 10],
    ['the setting', set, '', await settings(), 15],
    ['the environment file\'s 0', {}, 'SF_TOOL_STALL_MIN=0\n', await settings(), 0],
    ['an empty setting', { SF_TOOL_STALL_MIN: '' }, '', await settings(), 10],
    ['the own file\'s 0 minutes over a setting', set, '', await settings(limitsOverlay('tool_stall_minutes: 0')), 0],
    ['the factory\'s own number in the file', set, '', await settings(limitsOverlay('tool_stall_minutes: 10')), 10],
    ['the shared file\'s', set, '', await sharing(limitsOverlay('tool_stall_minutes: 25')), 25],
    ['the own file over the shared one', set, '', await sharing(limitsOverlay('tool_stall_minutes: 25'), limitsOverlay('tool_stall_minutes: 5', 'shared')), 5],
    ['an own file that leaves the shared one', set, '', await sharing(limitsOverlay('tool_stall_minutes: 25'), 'schema_version: 1\nextends: classic\n'), 15],
  ] as const) {
    const { payload } = parseSnapshot(await prepareWorkflowSnapshot(WORKSPACE, await limitConfig(env, file), taskText(), undefined, root, CLAIM), 'workflow');
    assert.deepEqual([payload.workflow.limits.tool_stall_minutes, turnLimits(payload), reviewLimits(payload), payload.resolved_limits], [expected, [150, 1, 60], [3, 5, budgetOf(5_000_000)], LIMIT_NAMES], what);
  }
  // A template that states them: over the factory's own, under an explicit setting.
  const { limits } = (await loadWorkflow('demo', await settings())).workflow;
  const from = async (env: Record<string, string>) => resolveLimits({ ...limits, tool_stall_minutes: 0 }, [], await limitConfig(env)).at(-1);
  assert.deepEqual([await from({}), await from(set)], [{ field: 'tool_stall_minutes', value: 0, source: 'template' }, { field: 'tool_stall_minutes', value: 15, source: 'environment' }]);
  // A Config written by hand without them, and one with 0 minutes.
  const { toolStallMin: _minutes, ...bare } = await limitConfig({});
  assert.equal((await claimed(bare as Config)).payload.workflow.limits.tool_stall_minutes, 10);
  assert.equal((await claimed({ ...bare, toolStallMin: 0 } as Config)).payload.workflow.limits.tool_stall_minutes, 0);
  // Without a claim: none of them, the settings apart.
  const plain = await prepare({ config: await limitConfig(set) });
  assert.deepEqual([Object.hasOwn(plain.payload.workflow.limits, 'tool_stall_minutes'), plain.digest], [false, (await prepare()).digest]);
});

test('SF_QUICK_FIX_MAX_LINES and SF_QUICK_FIX_MAX_FILES, in the environment and in its file, a word too: the settings load as without them, their sources do not name them, and a claim is the same', async () => {
  const path = join(await settings(), 'machine.env');
  const configFrom = async (env: Record<string, string>, file: string): Promise<Config> => {
    await writeFile(path, file);
    const merged: NodeJS.ProcessEnv = { HOME: '/srv/home', SF_GATE: 'off', SF_MAX_TURNS: '40', ...env };
    loadEnvFile(merged, [path]);
    return loadConfig(merged);
  };
  const plain = await configFrom({}, 'SF_TOOL_STALL_MIN=15\n');
  assert.deepEqual([plain.maxTurns, plain.toolStallMin, plain.sources!.SF_TOOL_STALL_MIN], [40, 15, 'environment']);
  const { bytes } = await claimed(plain);
  for (const [env, file] of [
    [{ SF_QUICK_FIX_MAX_LINES: '50' }, 'SF_TOOL_STALL_MIN=15\nSF_QUICK_FIX_MAX_FILES=many\n'],
    [{ SF_QUICK_FIX_MAX_FILES: '0' }, 'SF_QUICK_FIX_MAX_LINES=70\nSF_TOOL_STALL_MIN=15\n'],
  ] as const) {
    const config = await configFrom(env, file);
    assert.deepEqual(config, plain, file);
    assert.deepEqual(Object.keys(config.sources!).filter((name) => name.includes('QUICK_FIX')), []);
    assert.deepEqual((await claimed(config)).bytes, bytes, file);
  }
});

test('limits.technical_failure_retries: 0 to 3 in a template and in a settings file, any other value refused at its line; a claim freezes it beside resolved_limits, and none without it; 1 is the default', async () => {
  const field = 'technical_failure_retries';
  const template = (value: string): string => mini([A]).replace('codex_tokens: null}', `codex_tokens: null, ${field}: ${value}}`);
  for (const value of [0, 3]) {
    assert.equal(buildWorkflow('mini', template(String(value))).workflow.limits.technical_failure_retries, value);
    const { workflow, overlayLimits } = await loadWorkflow('demo', await settings(limitsOverlay(`${field}: ${value}`)));
    assert.deepEqual([workflow.limits.technical_failure_retries, overlayLimits], [value, [field]]);
  }
  // The settings file's number replaces the template's.
  assert.equal(buildWorkflow('mini', template('3'), { workspace: 'demo', text: limitsOverlay(`${field}: 0`, 'mini') }).workflow.limits.technical_failure_retries, 0);
  for (const [value, message] of [['-1', 'Must be at least 0.'], ['4', 'Must be at most 3.'], ['1.5', 'Expected int.'], ['null', 'Expected number.'], ['"2"', 'Expected number.']] as const) {
    const text = limitsOverlay(`${field}: ${value}`);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(text))), [`workflows/demo.yaml:${at(text, field)}: limits.${field}: ${message}`], text);
    assert.deepEqual(await failure(() => buildWorkflow('mini', template(value))), [`mini.yaml:${at(template(value), field)}: limits.${field}: ${message}`], value);
  }
  // The claim: the number stands in the frozen limits alone, no resolved limit and no setting of the environment.
  const frozen = await claimed(await limitConfig({}), limitsOverlay(`${field}: 2`));
  assert.deepEqual([frozen.payload.workflow.limits.technical_failure_retries, frozen.payload.resolved_limits, technicalRetries(frozen.payload.workflow.limits)], [2, LIMIT_NAMES, 2]);
  const { payload } = await claimed(await limitConfig({}));
  assert.deepEqual([Object.hasOwn(payload.workflow.limits, field), technicalRetries(payload.workflow.limits), technicalRetries({ technical_failure_retries: 0 })], [false, 1, 0]);
  const options = workflowJsonSchema().anyOf as Array<{ properties: { limits: { properties: Record<string, unknown> } } }>;
  assert.deepEqual(options.map((option) => option.properties.limits.properties[field]), Array(3).fill({ type: 'integer', minimum: 0, maximum: 3, default: 1 }));
});

test('resolveLimits: each limit with its source; a limit the template omits takes the factory\'s default, and a Config without sources sets nothing', async () => {
  const config = await limitConfig({ SF_MAX_TURNS: '40' });
  const { workflow: { limits } } = await loadWorkflow('demo', await settings());
  const omitted = Object.fromEntries(Object.entries(limits).filter(([name]) => !(LIMIT_NAMES as readonly string[]).includes(name))) as Template['limits'];
  assert.deepEqual(resolveLimits({ ...omitted, implementer_turn_limit_continues: 2, stalled_gate_rounds: 6 }, [], config), [
    { field: 'stalled_review_rounds', value: 3, source: 'default' }, { field: 'stalled_gate_rounds', value: 6, source: 'template' },
    { field: 'implementer_max_turns', value: 40, source: 'environment' }, { field: 'implementer_turn_limit_continues', value: 2, source: 'template' }, { field: 'review_max_turns', value: 60, source: 'default' },
    { field: 'gate_token_budget', value: budgetOf(5_000_000), source: 'default' },
    { field: 'tool_stall_minutes', value: 10, source: 'default' },
  ]);
  const { sources: _sources, ...sourceless } = config;
  assert.deepEqual(resolveLimits({ ...omitted, implementer_max_turns: 9, review_max_turns: 8, gate_token_budget: budgetOf(7, 8) }, ['review_max_turns', 'gate_token_budget'], sourceless).map(({ value, source }) => [value, source]), [
    [3, 'default'], [5, 'default'], [9, 'template'], [1, 'default'], [8, 'overlay'], [budgetOf(7, 8), 'overlay'], [10, 'default'],
  ]);
});

test('a snapshot\'s resolved_limits read back: a nonempty list of registered limits in their order, each in workflow.limits; any other shape, or one on a classic job, is malformed; a snapshot without it is read as it is', async () => {
  const { payload } = await claimed(await limitConfig({}));
  const read = (resolved: unknown, engine: 'classic' | 'workflow' | undefined = 'workflow', change: (limits: Template['limits']) => void = () => undefined): WorkflowSnapshotV1 => {
    const { resolved_limits: _own, ...rest } = structuredClone(payload);
    change(rest.workflow.limits);
    const next = { ...rest, ...(resolved !== undefined ? { resolved_limits: resolved } : {}) } as WorkflowSnapshotV1;
    return parseSnapshot(Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(next), payload: next })), engine).payload;
  };
  // The turn limits alone and the first six alone: as a claim froze them before the others joined the list.
  const six = LIMIT_NAMES.slice(0, 6);
  for (const valid of [LIMIT_NAMES, ['review_max_turns'], ['implementer_max_turns', 'review_max_turns'], [...TURN_LIMITS], ['stalled_gate_rounds', 'gate_token_budget'], six, ['tool_stall_minutes']]) {
    assert.deepEqual(read(valid).resolved_limits, valid);
  }
  // Such a snapshot of six holds no number of the later ones.
  const older = read(six, 'workflow', (limits) => void delete limits.tool_stall_minutes);
  assert.deepEqual([older.resolved_limits, Object.hasOwn(older.workflow.limits, 'tool_stall_minutes')], [six, false]);
  // An older claim froze a quick fix's two sizes too: both names before the minutes, each with its number.
  const sized = (limits: Template['limits']): void => void Object.assign(limits, { quick_fix_max_lines: 60, quick_fix_max_files: 4 });
  const nine = [...six, ...INERT, 'tool_stall_minutes'];
  for (const valid of [nine, [...INERT], ['quick_fix_max_files'], LIMIT_NAMES]) {
    const { resolved_limits: resolved, workflow: { limits } } = read(valid, 'workflow', sized);
    assert.deepEqual([resolved, limits.quick_fix_max_lines, limits.quick_fix_max_files], [valid, 60, 4]);
  }
  for (const invalid of [[...six, 'quick_fix_max_files', 'quick_fix_max_lines', 'tool_stall_minutes'], [...six, 'tool_stall_minutes', ...INERT], [...INERT, ...LIMIT_NAMES]]) {
    assert.throws(() => read(invalid, 'workflow', sized), { code: 'snapshot_malformed' }, JSON.stringify(invalid));
  }
  assert.throws(() => read(nine), { code: 'snapshot_malformed' });
  assert.equal(Object.hasOwn(read(undefined), 'resolved_limits'), false);
  assert.equal(Object.hasOwn(read(undefined, 'classic'), 'resolved_limits'), false);
  for (const invalid of [[], null, 'review_max_turns', { 0: 'review_max_turns' }, [1], ['iterations'], ['review_max_turns', 'review_max_turns'], ['review_max_turns', 'implementer_max_turns'], [...LIMIT_NAMES, 'stalled_gate_rounds'], [...TURN_LIMITS, 'stalled_review_rounds']]) {
    assert.throws(() => read(invalid), { code: 'snapshot_malformed' }, JSON.stringify(invalid));
  }
  assert.throws(() => read(['review_max_turns'], 'workflow', (limits) => void delete limits.review_max_turns), { code: 'snapshot_malformed' });
  assert.throws(() => read(['review_max_turns'], 'classic'), { code: 'snapshot_malformed' });
});

test('the page\'s limits of the next job: for every source the numbers a claim freezes from the same files and settings, each with where it comes from; a cap that names a setting has the claim\'s number', async () => {
  const env = { SF_MAX_TURNS: '40', SF_MAX_ITERATIONS: '8', SF_GATE_MAX_TOKENS: '9000', SF_TOOL_STALL_MIN: '0' };
  const setting: Record<string, string> = {
    stalled_review_rounds: 'SF_MAX_ITERATIONS', stalled_gate_rounds: 'SF_GATE_MAX_ROUNDS', implementer_max_turns: 'SF_MAX_TURNS', implementer_turn_limit_continues: 'SF_TURN_LIMIT_CONTINUES',
    review_max_turns: 'SF_REVIEW_MAX_TURNS', gate_token_budget: 'SF_GATE_MAX_TOKENS', tool_stall_minutes: 'SF_TOOL_STALL_MIN',
  };
  type Shown = Record<string, { value: unknown; from: string }>;
  const allFrom = (from: string, values: Record<string, unknown>): Shown => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value, from }]));
  const own = allFrom('default', { stalled_review_rounds: 3, stalled_gate_rounds: 5, implementer_max_turns: 150, implementer_turn_limit_continues: 1, review_max_turns: 60, gate_token_budget: budgetOf(5_000_000), ...FACTORY_WORK });
  const set: Shown = {
    ...own, implementer_max_turns: { value: 40, from: 'setting' }, stalled_review_rounds: { value: 8, from: 'setting' }, gate_token_budget: { value: budgetOf(9000), from: 'setting' },
    tool_stall_minutes: { value: 0, from: 'setting' },
  };
  const named = (limits: Shown): unknown => Object.fromEntries(Object.entries(limits).map(([name, limit]) => [name, { ...limit, setting: setting[name] }]));
  const viewOf = (loaded: Parameters<typeof projectWorkflowView>[1], config: Config) => projectWorkflowView('demo', loaded, ENTRY, { ...VIEW_CONFIG, ...config });
  const capOf = (view: ReturnType<typeof viewOf>): unknown[] => view.transitions.filter(({ id }) => id === 'review_fix' || id === 'tests_fix').map((edge) => edge.resolved_cap);
  const all = `implementer_max_turns: 300, implementer_turn_limit_continues: 3, review_max_turns: 90, stalled_review_rounds: 6, stalled_gate_rounds: 9, ${budgetLine(700, 30)}, ${INERT_ENTRIES}, tool_stall_minutes: 25`;
  const everywhere = (from: string): Shown => allFrom(from, {
    implementer_max_turns: 300, implementer_turn_limit_continues: 3, review_max_turns: 90, stalled_review_rounds: 6, stalled_gate_rounds: 9, gate_token_budget: budgetOf(700, 30),
    tool_stall_minutes: 25,
  });
  const extending = (limits: string): string => limitsOverlay(limits, 'shared');
  for (const [what, given, root, expected] of [
    ['nothing set: the template', {}, await settings(), own],
    ['the settings', env, await settings(), set],
    ['the own file, every limit', env, await settings(limitsOverlay(all)), everywhere('overlay')],
    ['the shared file, every limit', env, await sharing(limitsOverlay(all)), everywhere('shared')],
    ['the template\'s own number in the own file', env, await settings(limitsOverlay('implementer_max_turns: 150')), { ...set, implementer_max_turns: { value: 150, from: 'overlay' } }],
    ['the template\'s own number in the shared file', env, await sharing(limitsOverlay('implementer_max_turns: 150')), { ...set, implementer_max_turns: { value: 150, from: 'shared' } }],
    ['no continuation in the own file', { ...env, SF_TURN_LIMIT_CONTINUES: '2' }, await settings(limitsOverlay('implementer_turn_limit_continues: 0')), { ...set, implementer_turn_limit_continues: { value: 0, from: 'overlay' } }],
    ['no continuation by the setting', { SF_TURN_LIMIT_CONTINUES: '0' }, await settings(), { ...own, implementer_turn_limit_continues: { value: 0, from: 'setting' } }],
    ['one number of the own file over the shared one\'s', env, await sharing(limitsOverlay('implementer_max_turns: 300, review_max_turns: 90'), extending('review_max_turns: 12')),
      { ...set, implementer_max_turns: { value: 300, from: 'shared' }, review_max_turns: { value: 12, from: 'overlay' } }],
    ['a quick fix\'s files and no watch in the own file, its lines in the shared one', { SF_TOOL_STALL_MIN: '15' }, await sharing(limitsOverlay(INERT_ENTRIES), extending('quick_fix_max_files: 5, tool_stall_minutes: 0')),
      { ...own, tool_stall_minutes: { value: 0, from: 'overlay' } }],
    ['an own file that leaves the shared one', env, await sharing(limitsOverlay(all), 'schema_version: 1\nextends: classic\n'), set],
  ] as const) {
    const config = await limitConfig(given);
    const payload = parseSnapshot(await prepareWorkflowSnapshot(WORKSPACE, config, taskText(), undefined, root, CLAIM), 'workflow').payload;
    const view = viewOf(await loadWorkflow('demo', root), config);
    assert.deepEqual(view.job_limits, named(expected), what);
    withoutInert(view, what);
    assert.doesNotMatch(JSON.stringify(view), /SF_QUICK_FIX/, what);
    assert.deepEqual(Object.fromEntries(LIMIT_NAMES.map((name) => [name, view.job_limits[name].value])), Object.fromEntries(LIMIT_NAMES.map((name) => [name, payload.workflow.limits[name]])), what);
    assert.deepEqual(capOf(view), [payload.workflow.limits.stalled_review_rounds, 2], what);
  }
  // A template without the fields, frozen as the claim does it: the factory's numbers, which its other numbers do not hide.
  const template = (await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8')).replace('  stalled_review_rounds: 3\n', '').replace('  review_max_turns: 60\n', '').replace('  stalled_gate_rounds: 5\n', '  stalled_gate_rounds: 4\n');
  const loaded = buildWorkflow('classic', template);
  assert.deepEqual([loaded.workflow.limits.stalled_review_rounds, loaded.workflow.limits.review_max_turns], [undefined, undefined]);
  const config = { ...await limitConfig({}), maxIterations: 11, reviewMaxTurns: 61, gateMaxRounds: 12 };
  const bytes = workflowSnapshotBytes(loaded.workflow, validateQualityFloor(loaded.workflow, new Map(), true), [], WORKSPACE, claimLimits(loaded, loaded.workflow.limits, config));
  const view = viewOf(loaded, config);
  assert.deepEqual(view.job_limits, named({ ...own, stalled_review_rounds: { value: 11, from: 'default' }, review_max_turns: { value: 61, from: 'default' }, stalled_gate_rounds: { value: 4, from: 'default' } }));
  assert.deepEqual(LIMIT_NAMES.map((name) => view.job_limits[name].value), LIMIT_NAMES.map((name) => parseSnapshot(bytes, 'workflow').payload.workflow.limits[name]));
  assert.deepEqual(capOf(view), [11, 2]);
  // What the files say stays beside it: the limits and the YAML of a template without the field.
  assert.deepEqual([view.limits.review_max_turns, view.yaml.includes('review_max_turns')], [null, false]);
  assert.deepEqual([view.limits.tool_stall_minutes, view.yaml.includes('tool_stall_minutes')], [null, false]);
  // A stated one alone, 0 minutes too.
  const stated = viewOf(await loadWorkflow('demo', await settings(limitsOverlay(`${INERT_ENTRIES}, tool_stall_minutes: 0`))), await limitConfig(env));
  assert.deepEqual([stated.limits.tool_stall_minutes, /^ {2}tool_stall_minutes: 0$/m.test(stated.yaml)], [0, true]);
  // An action that binds the setting has its value, with its source. The two of a quick fix are no settings, so their rows stay out.
  const binding = structuredClone(loaded.workflow);
  Object.assign(binding.bindings.actions!.fix!.settings!, { stall: 'SF_TOOL_STALL_MIN', lines: 'SF_QUICK_FIX_MAX_LINES', files: 'SF_QUICK_FIX_MAX_FILES' });
  const { settings: referenced } = viewOf({ workflow: binding, template: 'classic.yaml', layers: () => [] }, await limitConfig(env));
  assert.deepEqual(referenced.filter(({ name }) => /TOOL_STALL|QUICK_FIX/.test(name)), [
    { name: 'SF_TOOL_STALL_MIN', value: 0, source: 'environment' },
  ]);
  // The gate's rounds behind a cap too, and a loaded workflow without setIn: no number is the shared file's.
  const gated = structuredClone(loaded.workflow);
  gated.transitions!.find(({ id }) => id === 'review_fix')!.cap = { setting: 'SF_GATE_MAX_ROUNDS' };
  assert.deepEqual(capOf(viewOf({ workflow: gated, template: 'classic.yaml', shared: 'workflows/_shared.yaml', layers: () => [] }, config)), [4, 2]);
  assert.ok(claimLimits({ shared: 'workflows/_shared.yaml' }, loaded.workflow.limits, config).every(({ source }) => source === 'template' || source === 'default'));
});

// ---------- The form of the merge request: title and template of the step with the handler mr_text ----------

const TITLE_REFUSED = 'The form of a title is one line of at most 128 characters with {summary} once, {type} and {ticket} at most once, and no other braces.';
const TEMPLATE_REFUSED = 'A template is at most 16 KiB of Markdown with 1 to 16 different ## headings.';
const onlyMrText = (field: string): string => `Only a step with the action mr_text takes ${field}: remove it here.`;
// A settings file whose step mr_text has these fields; the value as a double-quoted text of YAML.
const quoted = (value: string): string => JSON.stringify(value).replaceAll(' ', '\\u2028');
const formFile = (fields: Record<string, string>, base = 'classic', step = 'mr_text'): string =>
  ['schema_version: 1', `extends: ${base}`, 'steps:', `  ${step}:`, ...Object.entries(fields).map(([field, value]) => `    ${field}: ${quoted(value)}`), ''].join('\n');
const formOf = ({ title, template }: Step): [string | undefined, string | undefined] => [title, template];

test('the form of the merge request: each field on its own, the workspace\'s file before the shared one before the template; a template is replaced whole; a file that extends a template skips the shared one', async () => {
  const form = async (own?: Record<string, string>, shared?: Record<string, string>, base = 'shared'): Promise<unknown> => {
    const text = own === undefined ? undefined : formFile(own, base);
    return formOf(stepOf(await effective(shared === undefined ? await settings(text) : await sharing(formFile(shared), text)), 'mr_text'));
  };
  const [title, template] = ['{ticket} | {summary}', '## What changes\nOne paragraph.\n\n## How to check it\nThe steps.\n'];
  const lower = { title: '{ticket}: {summary}', template: '## Lower\nIts own words.\n' };
  assert.deepEqual(await form(), [undefined, undefined]);
  // The workspace's own file, both and one alone.
  assert.deepEqual(await form({ title, template }, undefined, 'classic'), [title, template]);
  assert.deepEqual(await form({ title }, undefined, 'classic'), [title, undefined]);
  assert.deepEqual(await form({ template }, undefined, 'classic'), [undefined, template]);
  // The shared one's, alone, under the workspace's, and skipped by a file that extends the template.
  assert.deepEqual(await form(undefined, lower), [lower.title, lower.template]);
  assert.deepEqual(await form({ title }, lower), [title, lower.template]);
  assert.deepEqual(await form({ template }, lower), [lower.title, template]);
  assert.deepEqual(await form({ title, template }, lower), [title, template]);
  assert.deepEqual(await form({ title }, lower, 'classic'), [title, undefined]);
  // The template's, under either file.
  const line = '          action: mr_text\n';
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  assert.equal(classic.split(line).length, 2);
  const stated = classic.replace(line, `${line}          title: ${quoted(lower.title)}\n          template: ${quoted(lower.template)}\n`);
  const over = (workspace: string, fields: Record<string, string>): unknown => formOf(stepOf(buildWorkflow('classic', stated, { workspace, text: formFile(fields) }).workflow, 'mr_text'));
  assert.deepEqual(formOf(stepOf(buildWorkflow('classic', stated).workflow, 'mr_text')), [lower.title, lower.template]);
  assert.deepEqual([over('_shared', { template }), over('demo', { title }), over('demo', { title, template })], [[lower.title, template], [title, lower.template], [title, template]]);
  // A block of YAML as a person writes it, and nothing else of the workflow changes.
  const block = await effective(await settings('schema_version: 1\nextends: classic\nsteps:\n  mr_text:\n    title: "{ticket} | {summary}"\n    template: |\n      ## What changes\n      One paragraph.\n\n      ## How to check it\n      The steps.\n'));
  assert.deepEqual(formOf(stepOf(block, 'mr_text')), [title, template]);
  const { title: _title, template: _template, ...rest } = stepOf(block, 'mr_text');
  const plain = await effective(await settings());
  assert.deepEqual(rest, stepOf(plain, 'mr_text'));
  Object.assign(stepOf(plain, 'mr_text'), { title, template });
  assert.deepEqual(block, plain);
});

test('the form of the merge request: every bound of a title and of a template, refused at the field in the loader\'s words, by a frozen snapshot\'s check too', async () => {
  const headings = (count: number): string => Array.from({ length: count }, (_, index) => `## Part ${index}\n`).join('');
  const kib = (bytes: number, letter = 'x'): string => `## A\n${letter.repeat((bytes - 5) / Buffer.byteLength(letter))}`;
  const accepted: Record<'title' | 'template', string[]> = {
    // 128 code points (an emoji is two UTF-16 units), a form longer than a title may be, one that ends with a period.
    title: ['{summary}', '{type}({ticket}): {summary}', '{summary} [{ticket}/{type}]', `${'🎈'.repeat(119)}{summary}`, '{summary}.', ' {summary}'],
    template: ['## A', headings(1), headings(16), kib(16 * 1024 - 1, 'é'), kib(16 * 1024), '## A\r\n## a\r\n', '# One\n\n## A\n### B\n### B\n```\n## A\n```\n'],
  };
  const refused: Record<'title' | 'template', string[]> = {
    title: ['', 'Change it', '{ticket}', '{summary} {summary}', '{type} {type} {summary}', '{ticket} {ticket} {summary}', '{other} {summary}', '{Summary}', '{summary', '{ {summary}', '{summary} }', '{{summary}}', '{} {summary}',
      `${'🎈'.repeat(120)}{summary}`, '{ticket}\n{summary}', '{summary}\n', '{ticket}\r{summary}', '{ticket} {summary}'],
    template: ['', 'Only words.', '# A\n### B\n', '##\n## \n', ' ## A\n', '```\n## A\n```\n', headings(17), '## A\n## B\n## A\n', '## A\n## A  \n', kib(16 * 1024 + 1), kib(16 * 1024 + 1, 'é')],
  };
  const words = { title: TITLE_REFUSED, template: TEMPLATE_REFUSED };
  const frozen = await effective(await settings());
  for (const field of ['title', 'template'] as const) {
    for (const value of accepted[field]) {
      assert.equal(stepOf(await effective(await settings(formFile({ [field]: value }))), 'mr_text')[field], value, JSON.stringify(value.slice(0, 80)));
    }
    for (const value of refused[field]) {
      const text = formFile({ [field]: value });
      assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, `${field}:`)}: steps.mr_text.${field}: ${words[field]}`], JSON.stringify(value.slice(0, 80)));
      const snapshot = structuredClone(frozen);
      stepOf(snapshot, 'mr_text')[field] = value;
      assert.ok(failureSync(() => validateEffectiveWorkflow(snapshot)).some((line) => line.endsWith(`.${field}: ${words[field]}`)));
    }
  }
  // {checks} once, alone on its line under a ## heading, loads as it is written.
  for (const value of ['## A\n{checks}', '## A\nx\n{checks}\ny\n## B\n', '## A\n```\nx\n```\n  {checks} \n', '# One\n## A\n### B\n{checks}\r\n',
    // After a fence of each kind, closed by its own sign at its own length or more, whatever it holds.
    '## A\n~~~\n# x\n```\n~~~~\r\n{checks}\n', '## A\n   ```sh\nx\n  ``` \n{checks}\n', '## A\n````\n```\n````\n{checks}\n', '## A\n~~~ `a`\n~~~\n{checks}\n',
    // No fence: four spaces before the marks, or a backtick after them.
    '## A\n    ~~~\n{checks}\n', '## A\n ```x```\n{checks}\n',
    // After a fence in a list, closed there or ended by a heading.
    '## A\n- ```sh\n  x\n  ```\n{checks}\n', '## A\n- ```sh\n  x\n## B\n{checks}\n', '## A\n- x\n  1. ~~~\n\n\t x\n     ~~~\n{checks}\n']) {
    assert.equal(stepOf(await effective(await settings(formFile({ template: value }))), 'mr_text').template, value, JSON.stringify(value));
  }
  const elsewhere: Array<[string, string]> = [
    ['twice', '## A\n{checks}\n## B\n{checks}\n'], ['twice on a line', '## A\n{checks} {checks}\n'], ['before the first heading', '{checks}\n## A\n'], ['after a line "# "', '## A\n# One\n{checks}\n'],
    ['inside a sentence', '## A\nThe results: {checks}\n'], ['alone and in a sentence', '## A\nSee {checks}.\n{checks}\n'], ['in a heading', '## A {checks}\n'], ['in a list', '## A\n- {checks}\n'],
    ['in a code fence', '## A\n```\n{checks}\n```\n'], ['alone and in a code fence', '## A\n{checks}\n```\n{checks}\n```\n'],
    ['in a fence of tildes', '## A\n~~~\n{checks}\n~~~'], ['in an indented fence', '## A\n   ```\n{checks}\n   ```\n'], ['in an indented fence of tildes', '## A\n ~~~sh\n{checks}\n ~~~\n'],
    ['in a fence that a shorter one does not close', '## A\n````\n```\n{checks}\n````\n'], ['in a fence that another sign does not close', '## A\n~~~\n```\n{checks}\n~~~\n'],
    ['in a fence that marks with a word do not close', '## A\n```\n```sh\n{checks}\n```\n'], ['in a fence that nothing closes', '## A\n~~~\n{checks}\n'], ['under a heading in a fence of tildes', '~~~\n## A\n~~~\n{checks}\n'],
    ['in a fence on the line of a list item', '## A\n- ```\n  {checks}\n  ```\n'], ['in a fence in a list, after an empty line', '## A\n1. x\n   - ~~~\n\n     {checks}\n     ~~~\n'],
    ['in a fence of the outer list, after the inner one', '## A\n10. x\n    - y\n\n    ```\n    {checks}\n    ```\n'],
    ['with no heading at all', '{checks}'], ['in a sentence with no heading at all', 'See {checks}.\n'],
  ];
  for (const [what, value] of elsewhere) {
    const text = formFile({ template: value });
    assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, 'template:')}: steps.mr_text.template: {checks} stands once, on a line of its own under a ## heading.`], what);
  }
  // Another kind of value is the schema's to refuse, and both faults of one file are told, each once.
  const number = 'schema_version: 1\nextends: classic\nsteps:\n  mr_text: {title: 12}\n';
  assert.deepEqual(await failure(async () => effective(await settings(number))), [`workflows/demo.yaml:${at(number, 'title')}: steps.mr_text.title: Expected string.`]);
  const both = formFile({ title: 'Change it', template: 'Only words.' });
  assert.deepEqual(await failure(async () => effective(await settings(both))), [`workflows/demo.yaml:${at(both, 'title:')}: steps.mr_text.title: ${TITLE_REFUSED}`, `workflows/demo.yaml:${at(both, 'template:')}: steps.mr_text.template: ${TEMPLATE_REFUSED}`]);
});

test('the form of the merge request on any other step is refused, at the field or at what made the step another one: an own step, a step of the template, a step whose action or whose action\'s handler changed; the step goes by the handler, not by its name', async () => {
  const good = { title: '{summary}', template: '## A' };
  for (const field of ['title', 'template'] as const) {
    for (const step of ['implement', 'fix', 'last_review', 'claude_review', 'tests', 'commit']) {
      const text = formFile({ [field]: good[field] }, 'classic', step);
      assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, `${field}:`)}: steps.${step}.${field}: ${onlyMrText(field)}`], step);
    }
    // A workspace's own step, whatever form the value has.
    for (const value of [good[field], 'x']) {
      const text = ownStep({ [field]: quoted(value) });
      assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, `${field}:`)}: insert_after.0.step.${field}: ${onlyMrText(field)}`]);
    }
    // Stated in the shared file, and the workspace gives the step another action: cited at that line.
    const other = 'schema_version: 1\nextends: shared\nsteps:\n  mr_text: {action: fix}\n';
    assert.ok((await failure(async () => effective(await sharing(formFile({ [field]: good[field] }), other)))).includes(`workflows/demo.yaml:${at(other, 'action')}: steps.mr_text.action: ${onlyMrText(field)}`));
  }
  // An action of another name with the handler mr_text takes both, on a step of another name.
  const mini = (handler: string): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { describe: { executor: 'claude', handler } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'words', executor: 'claude', action: 'describe', ...good }] },
  });
  assert.deepEqual(formOf(stepOf(buildWorkflow('own', mini('mr_text')).workflow, 'words')), [good.title, good.template]);
  assert.deepEqual(failureSync(() => buildWorkflow('own', mini('implement'))).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, '')), ['title', 'template'].map((field) => `flow.children.0.${field}: ${onlyMrText(field)}`));
});

test('the form of the merge request outside the loader: sf workflow validate gives the refusal alone, else both in its YAML; a claim freezes them; the Workflow page lists both only at mr_text and shows them in its YAML; the JSON Schema has both', async () => {
  const form = { title: '{ticket} | {summary}', template: '## What changes\nOne paragraph.\n\n## How to check it\nThe steps.\n' };
  const wrong = formFile({ title: 'Change it' });
  const refused = sf(['workflow', 'validate', 'demo'], await registered(wrong));
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', `workflows/demo.yaml:${at(wrong, 'title:')}: steps.mr_text.title: ${TITLE_REFUSED}\n`]);
  const misplaced = formFile({ template: '## A' }, 'classic', 'fix');
  assert.deepEqual(sf(['workflow', 'validate', 'demo'], await registered(misplaced)), { status: 1, stdout: '', stderr: `workflows/demo.yaml:${at(misplaced, 'template:')}: steps.fix.template: ${onlyMrText('template')}\n` });
  const printed = sf(['workflow', 'validate', 'demo'], await registered(formFile(form)));
  assert.deepEqual([printed.status, printed.stderr, formOf(stepOf(parseYaml(printed.stdout) as Template, 'mr_text'))], [0, '', [form.title, form.template]]);
  // Frozen with the step at the claim, and absent where nobody states them.
  const { payload } = await prepare({ overlay: formFile(form) });
  assert.deepEqual(formOf(stepOf(payload.workflow, 'mr_text')), [form.title, form.template]);
  const { payload: plain } = await prepare();
  assert.deepEqual(['title', 'template'].map((field) => Object.hasOwn(stepOf(plain.workflow, 'mr_text'), field)), [false, false]);

  const view = projectWorkflowView('demo', await loadWorkflow('demo', await settings(formFile(form))), ENTRY, VIEW_CONFIG);
  const { start, end } = view.lines.mr_text!;
  const lines = view.yaml.split('\n').slice(start - 1, end).join('\n');
  assert.match(lines, /^\s*(?:- )?template: \|\n\s+## What changes\n\s+One paragraph\.\n\n\s+## How to check it\n\s+The steps\.$/m);
  assert.match(lines, /^\s*(?:- )?title: "\{ticket\} \| \{summary\}"$/m);
  const offered = view.nodes.flatMap((node) => (node.type === 'step' ? node.overlay_paths : [])).filter((path) => /\.(?:title|template)$/.test(path));
  assert.deepEqual(offered, ['steps.mr_text.title', 'steps.mr_text.template']);

  // A template's step, a settings file's change of one, the two steps it inserts and an own workflow's step.
  assert.equal(JSON.stringify(workflowJsonSchema()).split('"title":{"type":"string"},"template":{"type":"string"}').length - 1, 5);
});

// ---------- A workspace's own step after Implement (the action skill) ----------

// A settings file that inserts one step: the guide's example (docs/guide/planning.md), or its step's
// lines with some replaced (an undefined one leaves the line out), and more lines of the file.
const EXAMPLE = { id: 'human_review', executor: 'claude', action: 'skill', skills: '[human-review]', model: 'claude-opus-5-5', effort: 'high', findings: 'fix' };
const ownStep = (changes: Record<string, string | undefined> = {}, more: string[] = [], after = 'implement'): string => [
  'schema_version: 1', 'extends: classic', 'insert_after:', `  - after: ${after}`, '    step:',
  ...Object.entries({ ...EXAMPLE, ...changes }).flatMap(([field, value]) => (value === undefined ? [] : [`      ${field}: ${value}`])), ...more, '',
].join('\n');
// A settings folder with the shared settings file and the workspace's own, when given.
async function sharing(shared: string, own?: string): Promise<string> {
  const root = await settings(own);
  await writeFile(join(root, 'workflows', '_shared.yaml'), shared);
  return root;
}
const OWN_FIX = { id: 'human_review-fix', from: { node: 'human_review', status: 'findings' }, to: 'fix' };
const effective = async (root: string): Promise<Template> => (await loadWorkflow('demo', root)).workflow;

test('an own step: the example loads in the workspace\'s file and in the shared one, right after implement, with the one transition human_review-fix after the template\'s; the rest is the template\'s', async () => {
  const classic = await effective(await settings());
  const step = { ...EXAMPLE, skills: ['human-review'] };
  for (const root of [await settings(ownStep()), await sharing(ownStep())]) {
    const workflow = await effective(root);
    assert.deepEqual(workflow.flow.children.slice(0, 2), [classic.flow.children[0], step]);
    // No cap field at all, not one that is null.
    assert.deepEqual(workflow.transitions, [...classic.transitions!, OWN_FIX]);
    assert.deepEqual({ ...workflow, transitions: classic.transitions, flow: { ...workflow.flow, children: workflow.flow.children.filter(({ id }) => id !== 'human_review') } }, classic);
  }
  // An absent findings leads to a Fix too, also on an optional step that is off; comments to none.
  assert.deepEqual((await effective(await settings(ownStep({ findings: undefined })))).transitions!.at(-1), OWN_FIX);
  assert.deepEqual((await effective(await settings(ownStep({ optional: 'true', enabled: 'false' })))).transitions!.at(-1), OWN_FIX);
  assert.deepEqual((await effective(await settings(ownStep({ findings: 'comments' })))).transitions, classic.transitions);
  // Several skills in one step, a condition and a time limit.
  const several = stepOf(await effective(await settings(ownStep({ skills: '[human-review, tdd]', when: '{fact: simplify_due, equals: true}', timeout_ms: '60000' }))), 'human_review');
  assert.deepEqual([several.skills, several.when, several.timeout_ms], [['human-review', 'tdd'], { fact: 'simplify_due', equals: true }, 60_000]);
});

test('an own step: a workspace turns the shared step\'s findings, model and skills into its own, and switches an optional one off; the transition follows the value in the end', async () => {
  const patch = (fields: string): string => `schema_version: 1\nextends: shared\nsteps:\n  human_review: ${fields}\n`;
  const own = await effective(await sharing(ownStep(), patch('{findings: comments, model: claude-sonnet-5, skills: [tdd]}')));
  const { findings, model, skills, effort } = stepOf(own, 'human_review');
  assert.deepEqual([findings, model, skills, effort], ['comments', 'claude-sonnet-5', ['tdd'], 'high']);
  assert.ok(own.transitions!.every(({ id }) => id !== OWN_FIX.id));
  const back = await effective(await sharing(ownStep({ findings: 'comments' }), patch('{findings: fix}')));
  assert.deepEqual([stepOf(back, 'human_review').findings, back.transitions!.at(-1)], ['fix', OWN_FIX]);
  assert.equal(stepOf(await effective(await sharing(ownStep({ optional: 'true' }), patch('{enabled: false}'))), 'human_review').enabled, false);
  // A refusal of the workspace's change is cited in the workspace's file, one of the insert in the shared one.
  const none = patch('{skills: []}');
  assert.deepEqual(await failure(async () => effective(await sharing(ownStep(), none))), [`workflows/demo.yaml:${at(none, 'skills')}: steps.human_review.skills: ${NO_SKILL}`]);
  const session = ownStep({ session: 'fresh' });
  assert.deepEqual(await failure(async () => effective(await sharing(session))), [`workflows/_shared.yaml:${at(session, 'session')}: insert_after.0.step.session: A step with the action skill takes no session: it always runs in a session of its own.`]);
});

const NO_SKILL = 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].';
const ONLY_READERS = 'Write executor: claude or executor: codex for a skill step.';
const PLACE = 'A step with the action skill stands right before or right after implement in the job\'s own sequence: insert it with before: implement or after: implement.';

test('an own step refused, each at its line in words that say what to write: no skill, another place, a second one behind the first, a field it does not take, another executor, and findings on any other step', async () => {
  // Each refusal is the only one of its file: [the file, the text it is cited at, the field, the message].
  const second = '  - {after: human_review, step: {id: second_look, executor: claude, action: skill, skills: [tdd]}}';
  const refusals: Array<[string, string, string, string]> = [
    [ownStep({ skills: '[]' }), 'skills', 'insert_after.0.step.skills', NO_SKILL],
    [ownStep({ skills: undefined }), 'step:', 'insert_after.0.step.skills', NO_SKILL],
    [ownStep({}, [], 'clean'), 'action', 'insert_after.0.step.action', PLACE],
    [ownStep({}, [], 'mr_text'), 'action', 'insert_after.0.step.action', PLACE],
    [ownStep({}, [second]), 'after: human_review', 'insert_after.1.after', 'Add another step with insert_after and after: implement.'],
    [ownStep({ session: 'fresh' }), 'session', 'insert_after.0.step.session', 'A step with the action skill takes no session: it always runs in a session of its own.'],
    [ownStep({ hooks: '{before: []}' }), 'hooks', 'insert_after.0.step.hooks', 'A step with the action skill takes no hooks: put them on the implement step.'],
    [ownStep({ principles: '[tdd]' }), 'principles', 'insert_after.0.step.principles', 'A step with the action skill takes no principles: write them into a skill the step names.'],
    [ownStep({ escalate: 'true' }), 'escalate', 'insert_after.0.step.escalate', 'A step with the action skill takes no escalate: set the effort it needs in effort.'],
    [ownStep({ budget: '{cost_usd: 1}' }), 'budget', 'insert_after.0.step.budget', 'A step with the action skill takes no budget: set the run\'s limits instead.'],
    [ownStep({ floor: 'review' }), 'floor', 'insert_after.0.step.floor', 'A step with the action skill takes no floor: it does not count as a review of the quality floor.'],
    [ownStep({}, ['steps:', '  mr_text: {session: {resume: human_review}}']), 'resume', 'steps.mr_text.session.resume', 'No step goes on in the session of human_review, which ends with that step: resume implement instead.'],
    [ownStep({}, ['steps:', '  fix: {findings: comments}']), 'findings: comments', 'steps.fix.findings', 'Only a step with the action skill takes findings: remove it here.'],
    [ownStep({ action: 'claude_review', effort: undefined }, [], 'clean'), 'findings', 'insert_after.0.step.findings', 'Only a step with the action skill takes findings: remove it here.'],
  ];
  for (const [text, needle, field, message] of refusals) {
    assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, needle)}: ${field}: ${message}`]);
  }
  // Codex as the reader: by its name, also with a model and with an action bound to it, and by another
  // name that the workflow binds to Codex. Its Fix leads to the reviews as Claude's does.
  for (const codex of [
    ownStep({ executor: 'codex' }), ownStep({ executor: 'codex', model: undefined }, ['bindings:', '  actions:', '    skill: {executor: codex, handler: skill}']),
    ownStep({ executor: 'reader' }, ['bindings:', '  executors:', '    reader: {kind: agent, handler: codex}']),
    ownStep({ executor: 'reader', action: 'study' }, ['bindings:', '  executors:', '    reader: {kind: agent, handler: codex}', '  actions:', '    study: {executor: claude, handler: skill}']),
  ]) {
    const workflow = await effective(await settings(codex));
    assert.deepEqual([stepOf(workflow, 'human_review').skills, workflow.transitions!.at(-1)], [['human-review'], OWN_FIX], codex);
  }
  // Any other reader, bound or not, gets the words for a skill step.
  for (const [other, more] of [['nobody', []], ['builtin', []], ['reader', ['bindings:', '  executors:', '    reader: {kind: command, handler: codex}']], ['reader', ['bindings:', '  executors:', '    reader: {kind: agent, handler: gemini}']]] as Array<[string, string[]]>) {
    const text = ownStep({ executor: other, model: undefined, effort: undefined }, more);
    const lines = await failure(async () => effective(await settings(text)));
    assert.ok(lines.includes(`workflows/demo.yaml:${at(text, 'executor')}: insert_after.0.step.executor: ${ONLY_READERS}`), lines.join('\n'));
    assert.ok(lines.every((line) => !line.includes('Unknown executor')), lines.join('\n'));
  }
  // Claude under the name of Codex keeps the check of its action's binding.
  const swapped = ownStep({ executor: 'codex' }, ['bindings:', '  executors:', '    codex: {kind: agent, handler: claude}']);
  assert.deepEqual(await failure(async () => effective(await settings(swapped))), [`workflows/demo.yaml:${at(swapped, 'action: skill')}: insert_after.0.step.action: The action is bound to another executor.`]);
  // The effort of a step that Codex reads is one of Codex's, by whatever name it has.
  for (const more of [[], ['bindings:', '  executors:', '    codex: {kind: agent, handler: codex}']]) {
    const effort = ownStep({ executor: 'codex', effort: 'max' }, more);
    assert.deepEqual(await failure(async () => effective(await settings(effort))), [`workflows/demo.yaml:${at(effort, 'effort')}: insert_after.0.step.effort: Effort must be one of low, medium, high, xhigh.`]);
  }
  // Another value of findings, as the schema refuses it.
  const ask = ownStep({ findings: 'ask' });
  const [line, ...rest] = await failure(async () => effective(await settings(ask)));
  assert.deepEqual([rest, line!.startsWith(`workflows/demo.yaml:${at(ask, 'findings')}: insert_after.0.step.findings: `)], [[], true]);
});

test('a step beside the plan check takes Claude or Codex, by the handler of its executor; every other executor, bound or not, another action and an effort that Codex has not are refused, each alone and at its line', async () => {
  const beside = (changes: Record<string, string | undefined>, more: string[] = []): string => ownStep(changes, more, 'task_check');
  const bindings = (...lines: string[]): string[] => ['bindings:', ...lines.map((line) => `  ${line}`)];
  const swapped = 'executors: {codex: {kind: agent, handler: claude}}';
  const skillOfCodex = 'actions: {skill: {executor: codex, handler: skill}}';
  for (const text of [
    beside({}), beside({ executor: 'codex' }), beside({ executor: 'codex' }, bindings(skillOfCodex)), beside({ executor: 'reader' }, bindings('executors: {reader: {kind: agent, handler: codex}}')),
    beside({ executor: 'codex' }, bindings(swapped, skillOfCodex)),
  ]) {
    assert.deepEqual((await effective(await settings(text))).planning!.steps!.map(({ id }) => id), ['human_review'], text);
  }
  const READERS = 'Write executor: claude or executor: codex for a skill step beside the plan check.';
  const ONLY_SKILL = 'With the plan check only a step with the action skill can stand: write action: skill.';
  const refusals: Array<[string, string, string]> = [
    [beside({ executor: 'builtin' }), 'executor', READERS],
    [beside({ executor: 'nobody' }), 'executor', READERS],
    [beside({ executor: 'reader' }, bindings('executors: {reader: {kind: command, handler: codex}}')), 'executor', READERS],
    [beside({ executor: 'codex', action: 'codex_gate' }), 'action', ONLY_SKILL],
    [beside({ executor: 'codex', effort: 'max' }), 'effort', 'Effort must be one of low, medium, high, xhigh.'],
    // Claude under the name of Codex: its action has to be bound to it, as for any step of Claude.
    [beside({ executor: 'codex' }, bindings(swapped)), 'action', 'The action is bound to another executor.'],
  ];
  for (const [text, field, message] of refusals) {
    assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, `${field}: `)}: insert_after.0.step.${field}: ${message}`], text);
  }
});

test('an own step whose findings, or the user\'s message at its failure, the step fix could not take is refused at that step\'s field, with findings: fix and with comments: a condition that is not true by a due Fix alone, or another action; every other form of both loads', async () => {
  const fix = (fields: string): string[] => ['steps:', `  fix: ${fields}`];
  const forFindings = 'The step human_review needs the step fix for its findings and for a message when it failed';
  const forMessage = 'The step human_review needs the step fix for a message when it failed';
  const SKIPS = ', but this condition can skip it: write when: {fact: fix_due, equals: true}.';
  // False there, false there by its second part, unknown there (a fact the job may lack, a review without
  // a result yet), no condition the round's own Fix would meet, never true with a Fix due.
  const skipping = [
    '{fact: simplify_due, equals: true}', '{all: [{fact: fix_due, equals: true}, {fact: simplify_due, equals: true}]}', '{all: [{fact: fix_due, equals: true}, {fact: tests_configured, equals: true}]}',
    '{result: claude_review, status: findings}', '{result: human_review, status: findings}', '{not: {fact: fix_due, equals: true}}',
  ];
  for (const when of skipping) {
    for (const [changes, needs] of [[{}, forFindings], [{ findings: undefined }, forFindings], [{ findings: 'comments' }, forMessage]] as const) {
      const text = ownStep(changes, fix(`{when: ${when}}`));
      assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, 'when')}: steps.fix.when: ${needs}${SKIPS}`]);
    }
    // Without a step that runs, the condition is the workspace's own matter.
    assert.ok(stepOf(await effective(await settings(ownStep({ optional: 'true', enabled: 'false' }, fix(`{when: ${when}}`)))), 'fix').when !== undefined);
  }
  // The shared file's step and the workspace's condition: cited where the condition stands.
  const own = `schema_version: 1\nextends: shared\nsteps:\n  fix: {when: ${skipping[0]}}\n`;
  assert.deepEqual(await failure(async () => effective(await sharing(ownStep(), own))), [`workflows/demo.yaml:${at(own, 'when')}: steps.fix.when: ${forFindings}${SKIPS}`]);
  // The shared file's condition beside its step that is off, which the workspace switches on: cited there.
  const on = 'schema_version: 1\nextends: shared\nsteps:\n  human_review: {enabled: true}\n';
  const off = ownStep({ optional: 'true', enabled: 'false' }, fix(`{when: ${skipping[0]}}`));
  assert.deepEqual(await failure(async () => effective(await sharing(off, on))), [`workflows/demo.yaml:${at(on, 'enabled')}: steps.human_review.enabled: ${forFindings}${SKIPS}`]);
  for (const when of ['{any: [{fact: simplify_due, equals: true}, {fact: fix_due, equals: true}]}', '{not: {fact: fix_due, equals: false}}']) {
    assert.equal((await effective(await settings(ownStep({}, fix(`{when: ${when}}`))))).transitions!.at(-1)!.id, OWN_FIX.id);
    assert.ok(stepOf(await effective(await settings(ownStep({ findings: 'comments' }, fix(`{when: ${when}}`)))), 'fix').when !== undefined);
  }
  for (const [findings, needs] of [['fix', forFindings], ['comments', forMessage]] as const) {
    const other = ownStep({ findings }, fix('{action: simplify}'));
    assert.ok((await failure(async () => effective(await settings(other)))).includes(`workflows/demo.yaml:${at(other, 'action: simplify')}: steps.fix.action: ${needs}, so that step must have the action fix: write action: fix.`));
  }
});

test('a condition of the step fix that can start it after an own step that asks for no change is refused at that field, with findings: fix and with comments; one that a pass always skips loads', async () => {
  const fix = (when: string): string[] => ['steps:', `  fix: {when: ${when}}`];
  const STARTS = 'When the step human_review asks for no change, the reviews follow, but the step fix could start instead: write when: {fact: fix_due, equals: true}.';
  const or = (other: string): string => `{any: [{fact: fix_due, equals: true}, ${other}]}`;
  const refused = async (findings: string, when: string): Promise<void> => {
    const text = ownStep({ findings }, fix(when));
    assert.deepEqual(await failure(async () => effective(await settings(text))), [`workflows/demo.yaml:${at(text, 'when')}: steps.fix.when: ${STARTS}`], `${findings} ${when}`);
  };
  // True after the pass itself, after the Implement before it, by another round's result and by a fact the job may have.
  for (const other of ['{result: human_review, status: pass}', '{result: implement, status: pass}', '{not: {result: human_review, status: findings}}', '{result: claude_review, status: findings}', '{fact: tests_configured, equals: true}']) {
    await refused('fix', or(other));
    await refused('comments', or(other));
  }
  for (const other of ['{result: human_review, status: findings}', '{result: human_review, status: fail}', '{fact: simplify_due, equals: true}']) {
    assert.equal((await effective(await settings(ownStep({}, fix(or(other)))))).transitions!.at(-1)!.id, OWN_FIX.id);
    assert.ok(stepOf(await effective(await settings(ownStep({ findings: 'comments' }, fix(or(other))))), 'fix').when !== undefined);
  }
  // The step switched off runs into nothing.
  assert.ok(stepOf(await effective(await settings(ownStep({ optional: 'true', enabled: 'false' }, fix(or('{result: implement, status: pass}'))))), 'fix').when !== undefined);
});

test('an own step in a template: refused in a parallel group and after another step than one of the handler implement; a transition of its Fix\'s id is refused as any double one', () => {
  const template = (children: unknown[], transitions: unknown[] = []): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { write:{ executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children }, transitions,
  });
  const write = { id: 'write', executor: 'claude', action: 'write' };
  const look = { id: 'look', executor: 'claude', action: 'skill', skills: ['tdd'] };
  const fix = { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } };
  // A Fix without a condition would start after a pass too.
  const { when: _when, ...always } = fix;
  assert.match(failureSync(() => buildWorkflow('own', template([write, look, always]))).join('\n'), /^own\.yaml:\d+:\d+: flow\.children\.2\.when: When the step look asks for no change, [^\n]+$/);
  // The place goes by the handler, not by the step's name.
  assert.deepEqual(buildWorkflow('own', template([write, look, fix])).workflow.transitions, [{ id: 'look-fix', from: { node: 'look', status: 'findings' }, to: 'fix' }]);
  const messages = (children: unknown[], transitions?: unknown[]): string[] => failureSync(() => buildWorkflow('own', template(children, transitions))).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, ''));
  assert.deepEqual(messages([look, fix]), [`flow.children.0.action: ${PLACE}`]);
  assert.deepEqual(messages([write, fix, look]), [`flow.children.2.action: ${PLACE}`]);
  assert.deepEqual(messages([write, { id: 'both', kind: 'parallel', children: [look] }, fix]), [`flow.children.1.children.0.action: ${PLACE}`]);
  assert.deepEqual(messages([{ id: 'inner', kind: 'sequential', children: [write, look] }, fix]), [`flow.children.0.children.1.action: ${PLACE}`]);
  assert.deepEqual(messages([write, look, fix], [{ id: 'look-fix', from: { node: 'look', status: 'fail' }, to: 'fix' }]).map((line) => line.replace(/^\S+: /, '')), ['Duplicate transition ID.']);
});

// ---------- Several readers after Implement: a row ----------

const ONE_ROW = 'Put all the steps after implement in one row.';
const BEHIND_FIX = 'Put this step behind fix: between implement and fix stand only readers, commands and questions.';
const NAME_IMPLEMENT = 'Add another step with insert_after and after: implement.';
const NO_ROW_EDGE = 'No transition begins or ends at a step of a row: remove it.';
const needsFix = (id: string): string => `The step ${id} needs the step fix, which stands in the job's sequence behind the steps.`;
const childIds = (workflow: Template): string[] => workflow.flow.children.map(({ id }) => id);
const upToFix = (workflow: Template): string[] => childIds(workflow).slice(0, childIds(workflow).indexOf('fix') + 1);
const toFix = (id: string): object => ({ id: `${id}-fix`, from: { node: id, status: 'findings' }, to: 'fix' });
const later = (id: string, more = '', after = 'implement'): string => `  - {after: ${after}, step: {${readerStep(id, more)}}}`;
const inserts = (...lines: string[]): string[] => ['insert_after:', ...lines];

// A template of one job sequence. Its Implement is called write, and fix has the one condition of a Fix.
const R = {
  write: { id: 'write', executor: 'claude', action: 'write' },
  look: { id: 'look', executor: 'claude', action: 'skill', skills: ['tdd'] },
  again: { id: 'again', executor: 'claude', action: 'skill', skills: ['tdd'] },
  check: { id: 'check', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] },
  fix: { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } },
};
const advising = (step: object): object => ({ ...step, findings: 'comments' });
const rowTemplate = (children: unknown[], transitions: unknown[] = []): string => JSON.stringify({
  schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, command: { kind: 'command', handler: 'command' } },
    actions: { write: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, skill: { executor: 'claude', handler: 'skill' }, tests: { executor: 'command', handler: 'tests' } },
    commands: { tests: { setting: 'test_command' } },
  },
  flow: { id: 'root', kind: 'sequential', children }, transitions,
});
const rowOf = (children: unknown[], transitions?: unknown[]): Template => buildWorkflow('own', rowTemplate(children, transitions)).workflow;
const rowRefusals = (children: unknown[], transitions?: unknown[]): string[] => failureSync(() => rowOf(children, transitions)).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, ''));

test('a row of readers after Implement from the settings files: the shared file\'s first, then those of an own workflow and of the workspace over it, each file in its own order; a later file changes one by its ID; a reader with findings: comments gets no transition', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', ...inserts(later('shared_one', ', optional: true'),later('shared_two', ', findings: comments'))),
    'demo.yaml': differences('shared', 'steps: {shared_one: {model: own-model, enabled: false}, shared_two: {findings: fix}}', ...inserts(later('mine_one'), later('mine_two', ', findings: comments'))),
    'demo/quick.yaml': differences('default', 'steps: {mine_two: {effort: low}}', ...inserts(later('over'))),
  });
  const mine = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  assert.deepEqual(upToFix(mine.workflow), ['implement', 'shared_one', 'shared_two', 'mine_one', 'mine_two', 'fix']);
  const { transitions } = await effective(await settings());
  assert.deepEqual(mine.workflow.transitions, [...transitions!, toFix('shared_one'), toFix('shared_two'), toFix('mine_one')]);
  assert.deepEqual([saysAt(mine, 'shared_one', 'model'), saysAt(mine, 'shared_two', 'findings'), saysAt(mine, 'shared_two', 'skills')], [['own-model', DEMO_FILE], ['fix', DEMO_FILE], [['tdd'], 'workflows/_shared.yaml']]);
  const quick = await loadChosen(root, QUICK);
  assert.deepEqual(upToFix(quick.workflow), ['implement', 'shared_one', 'shared_two', 'mine_one', 'mine_two', 'over', 'fix']);
  assert.deepEqual([saysAt(quick, 'mine_two', 'effort'), saysAt(quick, 'over', 'action')], [['low', QUICK_FILE], ['skill', QUICK_FILE]]);
  // An own workflow under the workspace's settings comes between the shared file and them.
  await writeFile(join(root, 'workflows', 'demo', 'careful.yaml'), differences('shared', ...inserts(later('own_one'))));
  await writeFile(join(root, 'workflows', 'demo.yaml'), differences('careful', ...inserts(later('mine_one'))));
  assert.deepEqual(upToFix((await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers)).workflow), ['implement', 'shared_one', 'shared_two', 'own_one', 'mine_one', 'fix']);
});

test('a row that one Fix cannot name is refused at the step that has no room any more; the steps of the shared settings and of the workspace count together, also one that is off', async () => {
  // Each takes 1000 bytes of the 64,000, so 64 of them fit and nothing more does.
  const long = (from: string, count: number): string[] => Array.from({ length: count }, (_each, n) => `${from}${n}_`.padEnd(900, 'x'));
  const commands = (ids: readonly string[], more = ''): string[] => inserts(...ids.map((id) => `  - {after: implement, step: {id: ${id}, action: run, shell: "true"${more}}}`));
  const [shared, mine] = [long('s', 32), long('m', 32)];
  const load = async (own: string[]) => loadWorkflow('demo', await sharing(differences('classic', ...commands(shared, ', optional: true, enabled: false')), differences('shared', ...own)));
  assert.deepEqual(upToFix((await load(commands(mine))).workflow), ['implement', ...shared, ...mine, 'fix']);
  // The files alone are far from the bound.
  assert.deepEqual(await failure(() => load([...commands(mine), later('one')])), [`${DEMO_FILE}:36:58: insert_after.32.step.action: Too many steps stand after implement: one Fix has to name them all. Take some out.`]);
});

test('the readers of a row on the Workflow page: each is a step with its own values, their files and its choices, and each transition shows', async () => {
  const root = await sharing(differences('classic', ...inserts(later('first', ', model: shared-model'))), differences('shared', 'steps: {first: {effort: low}}', ...inserts('  - {after: implement, step: {id: second, executor: codex, action: skill, skills: [tdd], findings: comments}}')));
  const view = projectWorkflowView('demo', await loadWorkflow('demo', root), ENTRY, VIEW_CONFIG);
  const steps = ['first', 'second'].map((id) => view.nodes.find((node) => node.id === id)!);
  assert.deepEqual(steps.map((step) => step.type === 'step' && [step.added_in, step.executor_handler, step.model, step.model_in, step.effort, step.effort_in, step.findings, step.findings_in, step.skills, step.enabled]), [
    ['shared', 'claude', 'shared-model', 'shared', 'low', 'overlay', 'fix', null, ['tdd'], true], ['overlay', 'codex', null, null, null, null, 'comments', 'overlay', ['tdd'], true],
  ]);
  assert.deepEqual(['first', 'second'].map((id) => view.choices?.[`steps.${id}.effort`]?.agent), ['claude', 'codex']);
  assert.deepEqual(['first', 'second'].map((id) => view.choices?.[`steps.${id}.findings`]?.own), [false, true]);
  assert.deepEqual(view.transitions.filter(({ id }) => ['first-fix', 'second-fix'].includes(id)).map(({ from, status, to, cap }) => [from, status, to, cap]), [['first', 'findings', 'fix', null]]);
});

test('a saved workflow with a row: it reads back with the transition of the reader that takes one, and any other transition at a reader is refused, also that form at a reader with findings: comments', async () => {
  const saved = JSON.parse(JSON.stringify(await effective(await settings(differences('classic', ...inserts(later('asks'), later('advises', ', findings: comments'))))))) as Template;
  assert.deepEqual(saved.transitions!.filter(({ from }) => ['asks', 'advises'].includes(from.node)), [toFix('asks')]);
  assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(saved))), saved);
  const refused = async (...more: object[]): Promise<string[]> => failure(() => validateEffectiveWorkflow({ ...saved, transitions: [...saved.transitions!.filter(({ id }) => id !== 'asks-fix'), ...more] }));
  const index = saved.transitions!.length - 1;
  const at = (field: string): string => `transitions.${index}.${field}: ${NO_ROW_EDGE}`;
  // One that is missing is not looked for.
  assert.doesNotThrow(() => validateEffectiveWorkflow({ ...saved, transitions: saved.transitions!.slice(0, -1) }));
  for (const [edge, field] of [
    [toFix('advises'), 'from.node'], [{ ...toFix('asks'), id: 'mine' }, 'from.node'], [{ ...toFix('asks'), when: { fact: 'fix_due', equals: true } }, 'from.node'], [{ ...toFix('asks'), cap: 3 }, 'from.node'],
    [{ ...toFix('asks'), from: { node: 'asks', status: 'pass' } }, 'from.node'], [{ ...toFix('asks'), to: 'review_round' }, 'from.node'], [{ id: 'in', from: { node: 'implement', status: 'fail' }, to: 'advises' }, 'to'],
  ] as const) {
    const said = await refused(edge);
    assert.ok(said.some((line) => line.endsWith(at(field))), `${JSON.stringify(edge)}\n${said.join('\n')}`);
  }
});

test('a row in a template: the readers in one unbroken row behind the Implement that they read, each told its place, and only readers up to fix', () => {
  const { write, look, again, check, fix } = R;
  assert.deepEqual(rowOf([write, look, advising(again), fix]).transitions, [toFix('look')]);
  assert.deepEqual(rowOf([write, look, again, fix]).transitions, [toFix('look'), toFix('again')]);
  // The place of a second reader.
  assert.deepEqual(rowRefusals([write, look, fix, again]), [`flow.children.3.action: ${ONE_ROW}`]);
  assert.deepEqual(rowRefusals([write, look, fix, { id: 'inner', kind: 'sequential', children: [again] }]), [`flow.children.3.children.0.action: ${ONE_ROW}`]);
  assert.deepEqual(rowRefusals([write, { id: 'both', kind: 'parallel', join: 'all_pass', children: [look, again] }, fix]), [`flow.children.1.children.0.action: ${ONE_ROW}`, `flow.children.1.children.1.action: ${ONE_ROW}`]);
  // Between Implement and fix: before the row, in it and behind it, a step at its action and a group at its ID, also an empty one.
  const inner = { id: 'inner', kind: 'sequential', children: [check] };
  const empty = { id: 'empty', kind: 'sequential', children: [] };
  for (const readers of [[look, again], [advising(look), advising(again)], [look, advising(again)]]) {
    for (const [between, field] of [[check, 'action'], [inner, 'id'], [empty, 'id']] as const) {
      for (const place of [0, 1, 2]) {
        assert.deepEqual(rowRefusals([write, ...readers.toSpliced(place, 0, between), fix]), [`flow.children.${place + 1}.${field}: ${BEHIND_FIX}`], `${JSON.stringify(between)} ${place}`);
      }
    }
  }
  // Behind a single reader another step still stands, as before.
  assert.deepEqual(childIds(rowOf([write, advising(look), check, fix])), ['write', 'look', 'check', 'fix']);
});

test('each reader of a row that is on needs the step fix behind it, with findings: comments too, and a condition of fix is held against every one of them; a row that is off needs none', () => {
  const { write, look, again, fix } = R;
  const off = { optional: true, enabled: false };
  const both = (at: number): string[] => [`flow.children.${at}.action: ${needsFix('look')}`, `flow.children.${at + 1}.action: ${needsFix('again')}`];
  assert.deepEqual(rowRefusals([write, advising(look), advising(again)]), both(1));
  assert.deepEqual(rowRefusals([write, advising(look), { ...advising(again), ...off }]), both(1).slice(0, 1));
  assert.deepEqual(rowRefusals([write, look, again, { ...fix, ...off }]), both(1));
  assert.ok(both(1).every((line) => rowRefusals([write, look, again, { id: 'inner', kind: 'sequential', children: [fix] }]).includes(line)));
  assert.ok(both(2).every((line) => rowRefusals([fix, write, look, again]).includes(line)));
  assert.deepEqual(childIds(rowOf([write, { ...advising(look), ...off }, { ...advising(again), ...off }])), ['write', 'look', 'again']);
  // A single reader with findings: comments needs none either, and the job goes on behind it.
  const single = rowOf([write, advising(look), R.check]);
  assert.deepEqual([childIds(single), single.transitions], [['write', 'look', 'check'], []]);
  const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
  const next = (stepId: string): unknown => {
    const decision = evaluateSequential(single, { stepId, attempt: 'A1', iterations: 1, edgeUses: {} }, { stepId, attempt: 'A1', status: 'pass', findings: [] }, { facts: { fix_due: false }, results: {}, usage, now: 0, edgeCapSettings: {} });
    return 'to' in decision ? decision.to : decision.kind;
  };
  assert.deepEqual([next('write'), next('look')], ['look', 'check']);
  const { when: _when, ...always } = fix;
  assert.deepEqual(rowRefusals([write, look, advising(again), always]).map((line) => line.replace(/ asks for no change.*/s, '')), ['flow.children.3.when: When the step look', 'flow.children.3.when: When the step again']);
  // All of them have passed there, so a Fix that one's pass could start is refused.
  assert.equal(rowRefusals([write, look, again, { ...fix, when: { any: [fix.when, { all: [{ result: 'look', status: 'pass' }, { result: 'again', status: 'pass' }] }] } }]).length, 2);
});

test('no transition begins or ends at a reader of a row but the loader\'s own, whose ID stays taken; one from Implement past the row holds, and a single reader keeps its transitions', () => {
  const { write, look, again, fix } = R;
  const row = [write, look, advising(again), fix];
  const edge = (from: string, to: string, status = 'fail'): object => ({ id: 'edge', from: { node: from, status }, to, cap: 1 });
  assert.deepEqual(rowRefusals(row, [edge('look', 'fix')]), [`transitions.0.from.node: ${NO_ROW_EDGE}`]);
  assert.deepEqual(rowRefusals(row, [edge('fix', 'again')]), [`transitions.0.to: ${NO_ROW_EDGE}`]);
  assert.deepEqual(rowRefusals(row, [edge('look', 'again')]), [`transitions.0.from.node: ${NO_ROW_EDGE}`, `transitions.0.to: ${NO_ROW_EDGE}`]);
  assert.deepEqual(rowRefusals(row, [toFix('again')]), [`transitions.0.from.node: ${NO_ROW_EDGE}`]);
  assert.ok(rowRefusals(row, [toFix('look')]).some((line) => line.endsWith(': Duplicate transition ID.')));
  assert.deepEqual(rowOf([...row, R.check], [{ id: 'past', from: { node: 'write', status: 'pass' }, to: 'check' }]).transitions!.map(({ id }) => id), ['past', 'look-fix']);
  assert.deepEqual(rowOf([write, look, fix], [edge('look', 'fix')]).transitions!.map(({ id }) => id), ['edge', 'look-fix']);
});

test('two Implement steps: a reader behind each makes no row, one between them is a single reader, and one behind an Implement that is off or has a condition reads before the second', () => {
  const { write, look, again, fix } = R;
  const rewrite = { ...write, id: 'rewrite' };
  const said = rowRefusals([write, look, rewrite, again, fix]);
  assert.ok(said.includes(`flow.children.3.action: ${ONE_ROW}`), said.join('\n'));
  assert.deepEqual(rowOf([write, look, rewrite, fix]).transitions, [toFix('look')]);
  for (const passed of [{ optional: true, enabled: false }, { when: { fact: 'fix_due', equals: true } }]) {
    const workflow = rowOf([{ ...write, ...passed }, look, rewrite, again, fix]);
    assert.deepEqual([workflow.flow.children.map((node) => (node as Step).findings), workflow.transitions], [[undefined, 'comments', undefined, undefined, undefined], [toFix('again')]]);
    assert.deepEqual(rowOf([{ ...write, ...passed }, look, rewrite, again, { ...look, id: 'third' }, fix]).transitions, [toFix('again'), toFix('third')]);
  }
});

test('an entry of insert_after beside a row is refused at after: one that adds a reader by the name of another, also of the same file and of a lower one, one that puts another step between implement and fix, by any name; a single reader keeps such a step behind it', async () => {
  const simplify = (after: string, more = ''): string => `  - {after: ${after}, step: {id: polish, executor: claude, action: simplify${more}}}`;
  const resumed = 'steps: {fix: {session: {resume: polish}}}';
  const cases: Array<[text: string, needle: string, line: string]> = [
    [differences('classic', ...inserts(later('one'), later('two', '', 'one'))), 'after: one', `insert_after.1.after: ${NAME_IMPLEMENT}`],
    [differences('classic', ...inserts(later('one'), later('two'), later('three', '', 'two'))), 'after: two', `insert_after.2.after: ${NAME_IMPLEMENT}`],
    [differences('classic', resumed, ...inserts(later('one', ', findings: comments'), later('two', ', findings: comments'), simplify('two'))), 'after: two', `insert_after.2.after: ${BEHIND_FIX}`],
    [differences('classic', ...inserts(later('one'), later('two', ', findings: comments'), simplify('two'))), 'after: two', `insert_after.2.after: ${BEHIND_FIX}`],
    [differences('classic', ...inserts(later('one'), later('two'), simplify('one'))), 'after: one', `insert_after.2.after: ${BEHIND_FIX}`],
    [differences('classic', ...inserts(simplify('implement'), later('one'), later('two'))), 'after: implement', `insert_after.0.after: ${BEHIND_FIX}`],
  ];
  for (const [text, needle, line] of cases) {
    assert.deepEqual(await failure(async () => effective(await settings(text))), [`${DEMO_FILE}:${at(text, needle)}: ${line}`], text);
  }
  const behind = differences('shared', ...inserts(later('two', '', 'one')));
  assert.deepEqual(await failure(async () => effective(await sharing(differences('classic', ...inserts(later('one'))), behind))), [`${DEMO_FILE}:${at(behind, 'after: one')}: insert_after.0.after: ${NAME_IMPLEMENT}`]);
  // The shared file puts its step behind its single reader. The workspace's second one makes the row, and the shared entry is the one in the way.
  const shared = differences('classic', ...inserts(later('one'), simplify('one', ', optional: true, enabled: false')));
  assert.deepEqual(await failure(async () => effective(await sharing(shared, differences('shared', ...inserts(later('two')))))), [`workflows/_shared.yaml:${at(shared, 'after: one')}: insert_after.1.after: ${BEHIND_FIX}`]);
  // Behind a reader before Implement nothing is inserted, as before.
  const early = differences('classic', ...readersOf(readerLine('early')), ...inserts(later('one'), later('two', '', 'early')));
  assert.deepEqual(await failure(async () => effective(await settings(early))), [`${DEMO_FILE}:${at(early, 'after: early')}: insert_after.1.after: ${AFTER}`]);
  const single = await effective(await settings(differences('classic', resumed, ...inserts(later('one', ', findings: comments'), simplify('one')))));
  assert.deepEqual([upToFix(single), stepOf(single, 'fix').session], [['implement', 'one', 'polish', 'fix'], { resume: 'polish' }]);
});

test('an own step on the Workflow page: its YAML holds findings and the page shows the transition; no step of the template offers findings', async () => {
  const view = projectWorkflowView('demo', await loadWorkflow('demo', await sharing(ownStep(), 'schema_version: 1\nextends: shared\nsteps:\n  human_review: {findings: comments}\n')), ENTRY, VIEW_CONFIG);
  const { start, end } = view.lines.human_review!;
  assert.match(view.yaml.split('\n').slice(start - 1, end).join('\n'), /^\s*findings: comments$/m);
  assert.ok(view.transitions.every(({ id }) => id !== OWN_FIX.id));
  assert.ok(view.nodes.every((node) => node.type === 'group' || node.overlay_paths.every((path) => !path.includes('findings'))));
  const fixing = projectWorkflowView('demo', await loadWorkflow('demo', await settings(ownStep())), ENTRY, VIEW_CONFIG);
  assert.deepEqual(fixing.transitions.filter(({ id }) => id === OWN_FIX.id).map(({ from, status, to, cap }) => [from, status, to, cap]), [['human_review', 'findings', 'fix', null]]);
  assert.ok(parseYaml(fixing.yaml).transitions.some((edge: Record<string, unknown>) => edge.id === OWN_FIX.id && !Object.hasOwn(edge, 'cap')));
});

test('an own step that Codex reads: the page names the reader, offers Codex\'s models and efforts over the factory\'s two Codex settings and nothing of the action\'s binding; a claim freezes the reader, its skills and no more, and reads it back', async () => {
  const config: WorkflowViewConfig = {
    ...VIEW_CONFIG, reviewModel: 'claude-opus-5-5', codexModel: 'gpt-5.4', codexEffort: 'xhigh', sources: settingSources({ SF_REVIEW_MODEL: 'claude-opus-5-5', SF_CODEX_MODEL: 'gpt-5.4', SF_CODEX_EFFORT: 'xhigh' }),
  };
  // By its own name, which the workflow binds, and through an alias of the executor and of the action,
  // whose binding stays Claude's and names Claude's setting.
  const alias = ['bindings:', '  executors:', '    reader: {kind: agent, handler: codex}', '  actions:', '    study: {executor: claude, handler: skill, settings: {model: SF_REVIEW_MODEL}}'];
  for (const [changes, more] of [[{ executor: 'codex' }, []], [{ executor: 'reader', action: 'study' }, alias]] as Array<[Record<string, string>, string[]]>) {
    const text = ownStep({ ...changes, model: undefined, effort: undefined }, more);
    const view = projectWorkflowView('demo', await loadWorkflow('demo', await settings(text)), ENTRY, config);
    const step = view.nodes.find((node) => node.id === 'human_review');
    assert.ok(step?.type === 'step');
    assert.deepEqual([step.executor_kind, step.executor_handler, step.action_settings, step.launch_settings, step.skills, step.findings], ['agent', 'codex', [], { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' }, ['human-review'], 'fix'], text);
    assert.deepEqual(['model', 'effort'].map((field) => view.choices![`steps.human_review.${field}`]), [
      { agent: 'codex', own: false, below: { value: 'gpt-5.4', from: 'setting', setting: 'SF_CODEX_MODEL' } }, { agent: 'codex', own: false, below: { value: 'xhigh', from: 'setting', setting: 'SF_CODEX_EFFORT' } },
    ], text);
    assert.deepEqual(['SF_CODEX_MODEL', 'SF_CODEX_EFFORT'].map((name) => view.settings.find((setting) => setting.name === name)?.value), ['gpt-5.4', 'xhigh'], text);
    // The claim keeps what the file says. The two settings are read when the session starts.
    const { bytes, payload } = await prepare({ overlay: text });
    const frozen = parseSnapshot(bytes, 'workflow').payload.workflow;
    const kept = stepOf(frozen, 'human_review');
    assert.deepEqual([codexReads(frozen.bindings, kept), kept.executor, kept.model, kept.effort, payload.workflow.transitions!.at(-1)], [true, changes.executor, undefined, undefined, OWN_FIX], text);
  }
  // Claude's step keeps its own settings.
  const claude = projectWorkflowView('demo', await loadWorkflow('demo', await settings(ownStep({ model: undefined, effort: undefined }))), ENTRY, config).nodes.find((node) => node.id === 'human_review');
  assert.deepEqual(claude?.type === 'step' && [claude.executor_handler, claude.launch_settings], ['claude', { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT' }]);
});

test('an own step\'s skills reach the job under the step\'s id, also when that id is a role\'s, whose own list stays', async () => {
  const steps = stepLists(await effective(await settings(ownStep({ id: 'implementer' }, ['steps:', '  fix: {skills: [tdd]}']))));
  const { claude_review, codex_gate, implementer } = DEFAULT_ROLES;
  assert.deepEqual(steps, { implementer: ['human-review'], implement: implementer, fix: ['tdd'], mr_text: implementer, claude_review, codex_gate });
  // In an event with the roles' lists too, as an earlier factory wrote it, a step without a list has its role's.
  const earlier = { implementer: steps.implementer!, fix: steps.fix! };
  const events = join(await settings(), 'events.jsonl');
  const roles = { implementer: ['implement'], claude_review: ['code-review'], codex_gate: [], task_check: [], planner: [] };
  await writeFile(events, `${JSON.stringify({ ts: '2026-12-24T10:00:00.000Z', iteration: 0, type: 'skills', versions: {}, roles, steps: earlier })}\n`);
  const job = await jobSkills(temp, events);
  assert.deepEqual([job.steps, job.roles.implementer, turnSkills(job, 'implement'), turnSkills(job, 'fix')], [earlier, ['implement'], ['implement'], ['tdd']]);
});

test('an own step is no review of the quality floor, and a snapshot freezes it with its transition', async () => {
  const { payload } = await prepare({ overlay: ownStep() });
  assert.deepEqual([payload.floor_gaps, payload.required_check_ids], [[], [{ any_of: ['claude_review', 'codex_gate'] }, 'evidence', 'tests']]);
  assert.deepEqual([stepOf(payload.workflow, 'human_review').findings, payload.workflow.transitions!.at(-1)], ['fix', OWN_FIX]);
  // Without the reviews the floor asks for, the workflow is refused as it is without the step.
  const skippable = ['steps:', '  claude_review: {when: {fact: simplify_due, equals: true}}', '  codex_gate: {when: {fact: simplify_due, equals: true}}'];
  const refused = async (overlay: string): Promise<string[]> => (await failure(async () => prepare({ overlay }))).map((line) => line.replace(/^workflows\/demo\.yaml:(\d+:\d+:)? /, ''));
  const alone = await refused(['schema_version: 1', 'extends: classic', ...skippable, ''].join('\n'));
  assert.ok(alone.some((line) => /every route to a delivery step/i.test(line)), alone.join('\n'));
  assert.deepEqual(await refused(ownStep({}, skippable)), alone);
});

// ---------- The stages after the job, and a workspace's messages after the merge (the action message) ----------

// The step of the guide's example (docs/guide/planning.md), as its file writes it; a file that inserts it,
// with some lines replaced (an undefined one leaves the line out) and more lines of the file.
const MESSAGE = { id: 'tell_team', executor: 'builtin', action: 'message', to: 'SF_TEAM_SECRET', text: '"{ticket} is merged: {title} {link}"' };
const MESSAGE_STEP = { ...MESSAGE, text: '{ticket} is merged: {title} {link}' };
const messageStep = (changes: Record<string, string | undefined> = {}, more: string[] = [], after = 'merge'): string => [
  'schema_version: 1', 'extends: shared', 'insert_after:', `  - after: ${after}`, '    step:',
  ...Object.entries({ ...MESSAGE, ...changes }).flatMap(([field, value]) => (value === undefined ? [] : [`      ${field}: ${value}`])), ...more, '',
].join('\n');
const SHARED_EMPTY = 'schema_version: 1\nextends: classic\n';

test('landing: classic describes the three stages after the job, in order, with their executors; each setting\'s reader and each record\'s writer stands in the file it names; sf workflow validate prints it right after flow', async () => {
  const { workflow } = await loadWorkflow('demo', await settings());
  const landing = workflow.landing!;
  assert.equal(landing.note, 'after the job, the change waits for its merge');
  assert.deepEqual(landing.stages.map(({ id, label, optional, executors }) => [id, label, optional ?? false, executors.map(({ kind, handler }) => `${kind}:${handler}`)]), [
    ['merge_check', 'Merge check', true, ['command:merge_check']], ['merge', 'Merge', false, ['human:user', 'builtin:auto_land']], ['archive', 'Archive', false, ['builtin:archive']],
  ]);
  assert.equal(Object.hasOwn(landing, 'steps'), false);
  assert.deepEqual(landing.stages.map(({ settings: used }) => (used ?? []).map(({ name }) => name)), [['test_command', 'SF_TEST_TIMEOUT_MS', 'SF_TEST_LANE'], ['auto_land'], []]);
  const code = landing.stages.flatMap(({ settings: used, records }) => [...(used ?? []).flatMap(({ readers }) => readers), ...(records ?? []).flatMap(({ writers }) => writers)]);
  assert.equal(code.length, 8);
  for (const each of code) {
    const [, name, path] = /^(\w+) \(factory\/(src\/[a-z/-]+\.ts)\)$/.exec(each) ?? assert.fail(each);
    assert.match(await readFile(join(PACKAGE, path!), 'utf8'), new RegExp(`(?:function|class|async|const) ${name}\\b`), each);
  }
  // Right after flow, also with a message in it; the output reads back as the same workflow.
  for (const root of [await registered(), await registered(messageStep().replace('shared', 'classic'))]) {
    const { stdout, status } = sf(['workflow', 'validate', 'demo'], root);
    assert.equal(status, 0);
    const top = stdout.split('\n').filter((line) => /^\S/.test(line));
    assert.equal(top[top.indexOf('flow:') + 1], 'landing:');
    assert.deepEqual(validateEffectiveWorkflow(parseYaml(stdout)), printed(await effective(root)));
  }
});

test('a message after the merge: the example over the shared file loads into landing, not into the job; two keep the file\'s order, an action of another name bound to the handler counts, and a braced text that is no word passes', async () => {
  const classic = await effective(await settings());
  const workflow = await effective(await sharing(SHARED_EMPTY, messageStep()));
  assert.deepEqual(workflow, { ...classic, landing: { ...classic.landing!, steps: [MESSAGE_STEP] } });
  const second = ['  - {after: merge, step: {id: tell_boss, executor: builtin, action: notice, to: SF_1_SECRET, text: "{} { ticket } {a b} { <!here>"}}', 'bindings: {actions: {notice: {executor: builtin, handler: message}}}'];
  const two = await effective(await settings(messageStep({}, second).replace('shared', 'classic')));
  assert.deepEqual(two.landing!.steps!.map(({ id, to, text }) => [id, to, text]), [['tell_team', 'SF_TEAM_SECRET', MESSAGE_STEP.text], ['tell_boss', 'SF_1_SECRET', '{} { ticket } {a b} { <!here>']]);
  assert.deepEqual(two.flow, classic.flow);
  // It keeps where it came from.
  assert.equal((await loadWorkflow('demo', await sharing(SHARED_EMPTY, messageStep()))).setIn(['landing', 'steps', 0, 'text']), 'workflows/demo.yaml');
  // A step of the job takes the name before a stage does: another step may be put after it.
  const named = messageStep({ id: 'archive', action: 'clean', to: undefined, text: undefined }, ['  - {after: archive, step: {id: again, executor: builtin, action: clean}}'], 'clean');
  assert.deepEqual((await effective(await sharing(SHARED_EMPTY, named))).flow.children.map(({ id }) => id).filter((id) => ['clean', 'archive', 'again'].includes(id)), ['clean', 'archive', 'again']);
});

const AFTER_JOB = 'After the job only a message can stand, right after the merge: write after: merge and action: message.';
const ONLY_AFTER_MERGE = 'A step with the action message stands only after the merge: add it with insert_after and after: merge.';
const ADDRESS_LINE = 'to is the name of the line that holds the address, best in secrets.env, never the address itself: SF_, capital letters, digits and _, and _SECRET at the end, for example SF_TEAM_SECRET.';
const TEXT_LENGTH = 'text is the message, from 1 to 2,000 characters.';
const TEXT_WORDS = 'text knows {ticket}, {title} and {link} only.';
const MESSAGE_TAKES = 'A step with the action message takes only id, executor, action, to and text: remove it here.';
const BUILTIN_ONLY = 'The factory sends the message itself: write executor: builtin.';

test('a message after the merge refused, each at its line and without the value: another stage or action, a place in the job, to, text, a word, another field, another executor, an ID that is taken, and to or text on another step', async () => {
  // Each refusal is the only one of its file: [the file, the text it is cited at, the field, the message].
  const of = 'insert_after.0.step';
  const steps = (id: string, fields: string): string => `schema_version: 1\nextends: shared\nsteps:\n  ${id}: ${fields}\n`;
  const refusals: Array<[string, string, string, string]> = [
    ...['merge_check', 'archive'].map((stage): [string, string, string, string] => [messageStep({}, [], stage), 'after: ', 'insert_after.0.after', AFTER_JOB]),
    [messageStep({ action: 'clean', to: undefined, text: undefined }), 'action', `${of}.action`, AFTER_JOB],
    [messageStep({ action: 'clean', to: undefined, text: undefined }, [], 'archive'), 'after: ', 'insert_after.0.after', AFTER_JOB],
    ...['implement', 'handover', 'delivery', 'nowhere'].map((step): [string, string, string, string] => [messageStep({}, [], step), 'after: ', 'insert_after.0.after', ONLY_AFTER_MERGE]),
    [messageStep({ action: 'notice' }, ['bindings: {actions: {notice: {executor: builtin, handler: message}}}'], 'clean'), 'after: ', 'insert_after.0.after', ONLY_AFTER_MERGE],
    [steps('clean', '{action: message}'), 'action', 'steps.clean.action', ONLY_AFTER_MERGE],
    [steps('simplify', '{executor: builtin, action: message, enabled: false}'), 'action', 'steps.simplify.action', ONLY_AFTER_MERGE],
    [messageStep({ to: undefined }), 'step:', `${of}.to`, ADDRESS_LINE],
    ...['https://chat.invalid/SENTINEL', 'SF_SECRET', 'SF_team_SECRET', 'TEAM_SECRET', 'SF_TEAM_SECRET_2', '12', 'null', '[SF_TEAM_SECRET]', '{name: SENTINEL}'].map((to): [string, string, string, string] => [messageStep({ to }), 'to: ', `${of}.to`, ADDRESS_LINE]),
    [messageStep({ text: undefined }), 'step:', `${of}.text`, TEXT_LENGTH],
    ...['""', `"${'x'.repeat(2001)}"`, '12', 'null', '[SENTINEL]', '{ticket}'].map((text): [string, string, string, string] => [messageStep({ text }), 'text: ', `${of}.text`, TEXT_LENGTH]),
    ...['{author}', '{Ticket}', '{ticket}{SENTINEL-1}', '{größe}'].map((text): [string, string, string, string] => [messageStep({ text: `"${text}"` }), 'text: ', `${of}.text`, TEXT_WORDS]),
    ...['model: SENTINEL', 'when: {fact: fix_due, equals: true}', 'enabled: false', 'optional: true', 'hooks: {before: []}', 'skills: [tdd]', 'timeout_ms: SENTINEL', 'title: "{summary}"', 'template: "## SENTINEL"', 'color: SENTINEL', 'files: [route.txt]', 'findings: fail'].map((line): [string, string, string, string] => {
      const field = line.split(':')[0]!;
      return [messageStep({ [field]: line.slice(field.length + 2) }), `${field}: `, `${of}.${field}`, MESSAGE_TAKES];
    }),
    [messageStep({ executor: 'claude' }), 'executor', `${of}.executor`, BUILTIN_ONLY],
    [messageStep({ executor: undefined }), 'step:', `${of}.executor`, BUILTIN_ONLY],
    // A step, a group and a stage after the job.
    ...['implement', 'delivery', 'merge'].map((id): [string, string, string, string] => [messageStep({ id }), 'id: ', `${of}.id`, 'Duplicate node ID.']),
    [messageStep({}, ['  - {after: merge, step: {id: tell_team, executor: builtin, action: message, to: SF_TEAM_SECRET, text: x}}']), 'id: tell_team, ', 'insert_after.1.step.id', 'Duplicate node ID.'],
    [messageStep({ action: 'clean', text: undefined }, [], 'clean'), 'to: ', `${of}.to`, 'Only a step with the action message takes to: remove it here.'],
    [messageStep({ action: 'clean', to: undefined, text: 'SENTINEL' }, [], 'clean'), 'text: ', `${of}.text`, 'Only a step with the action message takes text: remove it here.'],
    // A patch does not know them, whatever its step.
    [steps('implement', '{to: SF_TEAM_SECRET}'), 'to: ', 'steps.implement.to', 'Unknown field.'],
    [steps('implement', '{text: SENTINEL}'), 'text: ', 'steps.implement.text', 'Unknown field.'],
    [steps('tell_team', '{enabled: false}'), 'tell_team', 'steps.tell_team', 'Unknown template step.'],
    ['schema_version: 1\nextends: shared\nlanding: {note: SENTINEL}\n', 'landing', 'landing', 'Template-only: a workspace overlay cannot set landing.'],
  ];
  for (const [text, needle, field, message] of refusals) {
    const lines = await failure(async () => effective(await sharing(SHARED_EMPTY, text)));
    assert.deepEqual(lines, [`workflows/demo.yaml:${at(text, needle)}: ${field}: ${message}`], text);
  }
  // The two ends of a text's length.
  for (const text of ['x', 'x'.repeat(2000)]) {
    assert.equal((await effective(await sharing(SHARED_EMPTY, messageStep({ text })))).landing!.steps![0]!.text, text);
  }
  // Everything wrong at once is told at once, still without a value; validate and a start's reading say the same.
  const all = messageStep({ to: 'https://chat.invalid/SENTINEL', text: '"{SENTINEL}"', model: 'SENTINEL' });
  const lines = [['to: ', 'to', ADDRESS_LINE], ['text: ', 'text', TEXT_WORDS], ['model: ', 'model', MESSAGE_TAKES]].map(([needle, field, message]) => `workflows/demo.yaml:${at(all, needle!)}: ${of}.${field}: ${message}`);
  assert.deepEqual(await failure(async () => effective(await sharing(SHARED_EMPTY, all))), lines);
  refusedWith(await validated(all, { more: { 'workflows/_shared.yaml': SHARED_EMPTY } }), ...lines);
  assert.deepEqual(await failure(async () => prepare({ overlay: all.replace('shared', 'classic') })), lines);
});

test('a message after the merge: a template without landing refuses it in the words of an unknown step, and a Task that overrides one is refused with Unknown step', async () => {
  const own = messageStep({}, ['bindings: {actions: {message: {executor: bot, handler: message}}}']).replace('extends: shared', 'extends: mini').replace('executor: builtin', 'executor: bot');
  assert.deepEqual(failureSync(() => buildWorkflow('mini', mini([A]), { workspace: 'demo', text: own })), [`demo.yaml:${at(own, 'after: ')}: insert_after.0.after: Unknown step.`].map((line) => `workflows/${line}`));
  for (const value of ['enabled=false', 'model=opus']) {
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(messageStep().replace('shared', 'classic')), taskWorkflow(taskText(`overrides: tell_team:${value}`), TASK))), [`${TASK}: overrides entry 1: Unknown step.`]);
  }
});

test('landing is left out of the job snapshot: the same bytes with a message and without, and nothing of the stages', async () => {
  const plain = await prepare();
  const messaging = await prepare({ overlay: messageStep().replace('shared', 'classic') });
  assert.deepEqual([messaging.bytes, messaging.digest], [plain.bytes, plain.digest]);
  assert.equal(Object.hasOwn(plain.payload.workflow, 'landing'), false);
  assert.ok(!/merge_check|tell_team|SF_TEAM_SECRET/.test(messaging.bytes.toString('utf8')));
});

test('sf workflow validate warns of a message without an https address in secrets.env or machine.env, in the file\'s order and also where the state folder still says classic, and never shows the value; an address there is enough, a name that only the environment has is not', async () => {
  const own = messageStep({}, ['  - {after: merge, step: {id: tell_boss, executor: builtin, action: message, to: SF_BOSS_SECRET, text: x}}']).replace('shared', 'classic');
  const [team, boss] = [['tell_team', 'SF_TEAM_SECRET'], ['tell_boss', 'SF_BOSS_SECRET']].map(([step, to]) => `warning: ${noAddressWarning(step!, to!)}\n`);
  assert.equal(noAddressWarning('tell_team', 'SF_TEAM_SECRET'), 'The step tell_team sends its message to the address in SF_TEAM_SECRET, but there is no https address under that name in secrets.env or machine.env. Add the line to secrets.env.');
  const said = async (options: Parameters<typeof validated>[1]): Promise<string> => {
    const { status, stdout, stderr } = await validated(own, options);
    assert.equal(status, 0, stderr);
    assert.ok(!`${stdout}${stderr}`.includes('SENTINEL'));
    return stderr;
  };
  const [good, plain, none] = ['https://chat.invalid/SENTINEL-1', 'http://chat.invalid/SENTINEL-2', 'SENTINEL-3'];
  assert.equal(await said({}), `${team}${boss}`);
  assert.equal(await said({ engine: 'classic' }), `${team}${boss}`);
  assert.equal(await said({ more: { 'secrets.env': `SF_TEAM_SECRET=${good}\n` } }), boss);
  assert.equal(await said({ more: { 'secrets.env': `SF_BOSS_SECRET=${good}\nSF_TEAM_SECRET=${plain}\n` } }), team);
  assert.equal(await said({ more: { 'secrets.env': `SF_BOSS_SECRET=${none}\nSF_TEAM_SECRET=\n` } }), `${team}${boss}`);
  assert.equal(await said({ more: { 'secrets.env': `SF_BOSS_SECRET=${good}\nSF_TEAM_SECRET=${good}\n` } }), '');
  assert.equal(await said({ extra: { ...REVIEWERS, SF_TEAM_SECRET: good!, SF_BOSS_SECRET: good! } }), `${team}${boss}`);
  // After the warning of a missing test command.
  assert.equal(await said({ entry: { test_command: undefined } }), `warning: ${NO_TEST_COMMAND_WARNING}\n${team}${boss}`);
});

// ---------- A workspace's own workflow (workflows/<workspace>/<id>.yaml) ----------

const LOOK = `schema_version: 1
id: quick-look
flow:
  id: readers
  kind: sequential
  children:
    - {id: first, action: skill, skills: [code-review]}
    - {id: second, action: skill, skills: [tdd], when: {result: first, status: pass}}
`;
// A group inside the flow, conditions at two places and an edge of each kind.
const NESTED = `schema_version: 1
id: quick-look
flow:
  id: readers
  kind: sequential
  children:
    - {id: pair, kind: sequential, children: [{id: first, action: skill, skills: [tdd]}, {id: second, action: skill, skills: [tdd]}]}
    - {id: third, action: skill, skills: [tdd], when: {result: first, status: pass}}
transitions:
  - {id: forward, from: {node: first, status: fail}, to: third, when: {result: first, status: fail}}
  - {id: again, from: {node: third, status: fail}, to: first, cap: 1}
`;
const LOOK_FILE = 'workflows/demo/quick-look.yaml';
const lookTask = taskText('workflow: quick-look');
const lookMembers = async (): Promise<ReadonlySet<string>> => new Set(['code-review', 'tdd']);
const STATUS_WORDS = 'Write status: pass or status: fail.';
const FORWARD_WORDS = 'After a pass the workflow only goes forward. Name a later step, or go back on status: fail.';
const PAUSE_WORDS = 'If this step still fails after the automatic tries, the job pauses for a person. Add a failure transition to send it to another step.';
const NAME_WORDS = 'Begin the name with a small letter and use small letters, digits, _ and -. The names classic, shared and default are taken.';

async function putOwn(root: string, text = LOOK, id = 'quick-look'): Promise<string> {
  const path = join(root, 'workflows', 'demo', `${id}.yaml`);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
  return path;
}
const loadLook = (root: string) => loadWorkflow('demo', root, taskWorkflow(lookTask, TASK), undefined, undefined, lookMembers);
const freezeLook = async (root: string, config: Config) => parseSnapshot(await prepareWorkflowSnapshot(WORKSPACE, config, lookTask, undefined, root, { members: lookMembers }), 'workflow');

// A registered settings folder with the two skills installed, and sf workflow validate on it: the exit
// code, the ids of the printed documents, the lines on stderr and the output.
async function ownWorld(own?: string, entry: Record<string, unknown> = {}): Promise<{ root: string; validate: (id?: string, extra?: Record<string, string>) => { status: number | null; ids: string[]; lines: string[]; stdout: string } }> {
  const root = await registered(own, JSON.stringify({ workspaces: { demo: { read_checkout: '/nonexistent', ...entry } } }));
  for (const name of ['tdd', 'code-review']) {
    await mkdir(join(root, 'agents', 'skills', name), { recursive: true });
    await writeFile(join(root, 'agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  }
  await writeFile(join(root, 'agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: { tdd: {}, 'code-review': {} } }));
  return {
    root, validate: (id, extra = {}) => {
      const { status, stdout, stderr } = sf(['workflow', 'validate', 'demo', ...(id === undefined ? [] : [id])], root, { ...REVIEWERS, SF_SKILLS_DIR: join(root, 'agents', 'skills'), ...extra });
      return { status, stdout, lines: stderr.split('\n').slice(0, -1), ids: stdout === '' ? [] : stdout.split(/^---\n/m).map((text) => (parseYaml(text) as { id: string }).id) };
    },
  };
}

test('an own workflow: what the short file leaves out is filled in, and the short file and the whole one that it stands for give the same job; a template leaves out nothing more', async () => {
  const root = await settings();
  await putOwn(root);
  const loaded = await loadLook(root);
  const { workflow } = loaded;
  assert.deepEqual([loaded.template, loaded.own, loaded.overlayLimits, workflow.facts, workflow.planning, workflow.landing], [LOOK_FILE, true, undefined, [], undefined, undefined]);
  assert.deepEqual(workflow.limits, { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false });
  assert.deepEqual(workflow.flow.children, [
    { id: 'first', executor: 'claude', action: 'skill', skills: ['code-review'], findings: 'comments' },
    { id: 'second', executor: 'claude', action: 'skill', skills: ['tdd'], when: { result: 'first', status: 'pass' }, findings: 'comments' },
  ]);
  const { bindings } = (await loadWorkflow('demo', root)).workflow;
  assert.deepEqual(workflow.bindings, {
    executors: { claude: bindings.executors!.claude, command: bindings.executors!.command, builtin: bindings.executors!.builtin },
    actions: { skill: bindings.actions!.skill, run: { executor: 'command', handler: 'run' }, ask: { executor: 'builtin', handler: 'question' }, message: bindings.actions!.message },
  });
  const config = await limitConfig({});
  const short = await freezeLook(root, config);
  await putOwn(root, workflowYaml(workflow));
  assert.deepEqual(await freezeLook(root, config), short);
  // Neither a template nor a settings file has the short form.
  const missing = 'Required field is missing.';
  assert.deepEqual(failureSync(() => buildWorkflow('quick-look', LOOK)).map((line) => line.replace(/^quick-look\.yaml:\d+:\d+: /, '')), [`bindings: ${missing}`, `limits: ${missing}`, `flow.children.0.executor: ${missing}`, `flow.children.1.executor: ${missing}`]);
});

test('the settings form shows the Codex planning reader separately from the Claude check, also after a model is chosen', async () => {
  const overlay = 'schema_version: 1\nextends: quick-look\ninsert_after:\n  - after: task_check\n    step:\n      id: plan_words\n      executor: codex\n      action: skill\n      skills: [tdd]\n';
  const root = await settings(overlay);
  await putOwn(root);
  const config: WorkflowViewConfig = {
    ...VIEW_CONFIG, codexModel: 'gpt-5.4', codexEffort: 'xhigh', sources: settingSources({ SF_CODEX_MODEL: 'gpt-5.4', SF_CODEX_EFFORT: 'xhigh' }),
  };
  const loaded = await loadWorkflow('demo', root);
  const view = projectWorkflowView('demo', loaded, ENTRY, config);
  const [step] = view.planning!.steps!;
  assert.deepEqual([step!.executor_handler, step!.skills, step!.launch_settings], ['codex', ['tdd'], { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' }]);
  assert.deepEqual(['model', 'effort'].map((field) => view.choices![`steps.plan_words.${field}`]), [
    { agent: 'codex', own: false, below: { value: 'gpt-5.4', from: 'setting', setting: 'SF_CODEX_MODEL' } }, { agent: 'codex', own: false, below: { value: 'xhigh', from: 'setting', setting: 'SF_CODEX_EFFORT' } },
  ]);
  assert.equal(loaded.workflow.bindings.executors?.codex, undefined);
  const edit = changeWorkflowText(overlay, 'steps.plan_words.model', 'gpt-5.3-codex');
  assert.ok('content' in edit);
  const edited = await loadWorkflow('demo', root, undefined, { text: edit.content });
  const editedView = projectWorkflowView('demo', edited, ENTRY, config);
  assert.deepEqual([editedView.planning!.steps![0]!.executor_handler, editedView.planning!.steps![0]!.model, editedView.choices!['steps.plan_words.model']!.own], ['codex', 'gpt-5.3-codex', true]);
});

test('an own workflow: a binding of the file replaces the one of its name whole and the others stay; it may bind another action to the read-only handler and a decision for a reached cap', async () => {
  const root = await settings();
  const { bindings } = (await loadWorkflow('demo', root)).workflow;
  const text = LOOK.replace('second, action: skill', 'second, action: scan').concat(`bindings:
  executors: {reader: {kind: agent, handler: claude}}
  actions:
    skill: {executor: claude, handler: skill}
    scan: {executor: reader, handler: skill, settings: {model: SF_MODEL}}
  decisions: {caps: {category_handler: cap_reached, mode: human, rule_version: v1, actions: {stop: stop}}}
`);
  await putOwn(root, text);
  const { workflow } = await loadLook(root);
  assert.deepEqual(workflow.bindings, {
    executors: { claude: bindings.executors!.claude, command: bindings.executors!.command, builtin: bindings.executors!.builtin, reader: { kind: 'agent', handler: 'claude' } },
    actions: { skill: { executor: 'claude', handler: 'skill' }, run: { executor: 'command', handler: 'run' }, ask: { executor: 'builtin', handler: 'question' }, message: bindings.actions!.message, scan: { executor: 'reader', handler: 'skill', settings: { model: 'SF_MODEL' } } },
    decisions: { caps: { category_handler: 'cap_reached', mode: 'human', rule_version: 'v1', actions: { stop: 'stop' } } },
  });
  // A step that leaves out its executor has the one of its action.
  assert.equal(stepOf(workflow, 'second').executor, 'reader');
  // The rules of a template hold for these bindings, at the file's own line.
  const wrong = text.replace('category_handler: cap_reached', 'category_handler: nothing');
  await putOwn(root, wrong);
  assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}:${at(wrong, 'category_handler')}: bindings.decisions.caps.category_handler: Unknown decision category handler.`]);
  // The executor that the step leaves out comes from this binding, so the fault stands there.
  const other = text.replace('scan: {executor: reader', 'scan: {executor: builtin');
  await putOwn(root, other);
  assert.ok((await failure(() => loadLook(root))).includes(`${LOOK_FILE}:${at(other, 'executor: builtin')}: bindings.actions.scan.executor: ${ONLY_READERS}`));
  // The handler decides who reads: the name claude can stand for Codex.
  await putOwn(root, `${LOOK}bindings: {executors: {claude: {kind: agent, handler: codex}}}\n`);
  const read = (await loadLook(root)).workflow;
  assert.deepEqual(['first', 'second'].map((id) => [stepOf(read, id).executor, codexReads(read.bindings, stepOf(read, id))]), [['claude', true], ['claude', true]]);
});

test('an own workflow: a limit that the file writes holds over the environment\'s and is one of the workspace on the page; for one that it leaves out the environment counts, also after the printed file is read again', async () => {
  const root = await settings();
  await putOwn(root, `${LOOK}limits: {cost_usd: 3, review_max_turns: 12, implementer_turn_limit_continues: 40}\n`);
  const config = await limitConfig({ SF_REVIEW_MAX_TURNS: '50', SF_TOOL_STALL_MIN: '15' });
  const short = await freezeLook(root, config);
  const { cost_usd, iterations, review_max_turns, tool_stall_minutes, implementer_turn_limit_continues } = short.payload.workflow.limits;
  // The last is more than a settings file may write.
  assert.deepEqual([cost_usd, iterations, review_max_turns, tool_stall_minutes, implementer_turn_limit_continues], [3, null, 12, 15, 40]);
  const { workflow } = await loadLook(root);
  assert.deepEqual([workflow.limits.review_max_turns, Object.hasOwn(workflow.limits, 'tool_stall_minutes')], [12, false]);
  await putOwn(root, workflowYaml(workflow));
  assert.deepEqual(await freezeLook(root, config), short);
  // A settings file over it: its limits and the file's both hold like the workspace's.
  await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: quick-look\nlimits: {tool_stall_minutes: 7}\n');
  const both = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  const sources = claimLimits(both, both.workflow.limits, config).filter(({ field }) => ['review_max_turns', 'tool_stall_minutes', 'stalled_gate_rounds'].includes(field));
  assert.deepEqual(sources.map(({ field, value, source }) => [field, value, source]).sort(), [['review_max_turns', 12, 'overlay'], ['stalled_gate_rounds', 5, 'default'], ['tool_stall_minutes', 7, 'overlay']]);
});

test('an own workflow: each refusal names the file, the line, the column and the field, and says what to write', async () => {
  const root = await settings();
  const edge = (text: string): string => `${LOOK}transitions:\n  - ${text}\n`;
  const when = (text: string): string => LOOK.replace('{result: first, status: pass}', text);
  // Each file with the place of its fault in it, the field and the words.
  const cases: ReadonlyArray<readonly [string, string, string, string]> = [
    [LOOK.replace('quick-look', 'other'), 'id: other', 'id', 'Set id to match the file name without .yaml.'],
    [LOOK.replace('id: quick-look\n', 'extends: classic\nid: quick-look\n'), 'extends', 'extends', 'Remove extends. This file defines the whole workflow.'],
    [LOOK.replace('[tdd]', '[tdd, absent]'), 'absent', 'flow.children.1.skills.1', 'Skill 2 is not installed (sf skills lists the installed ones).'],
    [edge('{id: go, from: {node: first, status: fail}, to: nowhere}'), 'to: nowhere', 'transitions.0.to', 'The destination does not exist. Name a step or a group of this workflow.'],
    [edge('{id: go, from: {node: nowhere, status: fail}, to: second}'), 'node: nowhere', 'transitions.0.from.node', 'The source step does not exist. Name a step of this workflow.'],
    [edge('{id: go, from: {node: readers, status: fail}, to: second}'), 'node: readers', 'transitions.0.from.node', 'The source step does not exist. Name a step of this workflow.'],
    [when('{result: nowhere, status: pass}'), 'result: nowhere', 'flow.children.1.when.result', 'The result step does not exist. Name a step of this workflow.'],
    [when('{result: readers, status: pass}'), 'result: readers', 'flow.children.1.when.result', 'The result step does not exist. Name a step of this workflow.'],
    [when('{result: second, status: pass}'), 'result: second', 'flow.children.1.when.result', 'Use the result of an earlier step.'],
    [LOOK.replace('[code-review]}', '[code-review], when: {result: second, status: pass}}'), 'result: second', 'flow.children.0.when.result', 'Use the result of an earlier step.'],
    [`${LOOK}facts: [fix_due]\n`, 'facts', 'facts', 'Remove facts. A condition of this workflow reads the results of its steps.'],
    [when('{fact: fix_due, equals: true}'), 'fact: fix_due', 'flow.children.1.when.fact', 'Use the result of a step. This workflow has no facts.'],
    [LOOK.replace('id: first,', 'id: task_check,').replace('result: first', 'result: task_check'), 'id: task_check', 'flow.children.0.id', 'A stage of the factory has this name. Choose another.'],
    [LOOK.replace('id: readers', 'id: merge'), 'id: merge', 'flow.id', 'A stage of the factory has this name. Choose another.'],
    [edge('{id: go, from: {node: second, status: pass}, to: first, cap: 1}'), 'to: first', 'transitions.0.to', FORWARD_WORDS],
    [edge('{id: go, from: {node: second, status: pass}, to: second, cap: 1}'), 'to: second', 'transitions.0.to', FORWARD_WORDS],
    [edge('{id: go, from: {node: first, status: findings}, to: second}'), 'status: findings', 'transitions.0.from.status', STATUS_WORDS],
    [when('{result: first, status: needs_human}'), 'status: needs_human', 'flow.children.1.when.status', STATUS_WORDS],
    [when('{result: first, status: fail, blocking_severity: major}'), 'blocking_severity', 'flow.children.1.when.blocking_severity', 'Remove blocking_severity. A condition of this workflow reads only how a step ended.'],
    [LOOK.replace('kind: sequential', 'kind: parallel'), 'flow', 'flow', 'Write a sequence with at least one step.'],
    [LOOK.replace(/children:\n[^]*$/, 'children: []\n'), 'flow', 'flow', 'Write a sequence with at least one step.'],
    [LOOK.concat('    - {id: empty, kind: sequential, children: []}\n'), '{id: empty', 'flow.children.2', 'Write a sequence with at least one step.'],
    [LOOK.replace('second, action: skill', 'second, action: nobody'), 'action: nobody', 'flow.children.1.action', 'Use the action skill, which reads, run, which runs a command, or ask, which asks a person.'],
    [LOOK.replace('second, action: skill', 'second, action: message'), 'action: message', 'flow.children.1.action', 'Use the action skill, which reads, run, which runs a command, or ask, which asks a person.'],
    [LOOK.replace('second, action: skill', 'second, findings: fix, action: skill'), 'findings', 'flow.children.1.findings', 'Use findings: comments or findings: fail. This workflow has no Fix step.'],
    // Rules of the templates that hold here too.
    [LOOK.replace(', skills: [tdd]', ''), '{id: second', 'flow.children.1.skills', 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].'],
    [LOOK.replace('second, action: skill', 'second, executor: codex, effort: max, action: skill'), 'effort: max', 'flow.children.1.effort', 'Effort must be one of low, medium, high, xhigh.'],
    [LOOK.replace('second, action: skill', 'second, executor: gemini, action: skill'), 'executor: gemini', 'flow.children.1.executor', ONLY_READERS],
    [LOOK.replace('second, action: skill', 'second, session: fresh, action: skill'), 'session', 'flow.children.1.session', 'A step with the action skill takes no session: it always runs in a session of its own.'],
    [LOOK.replace('id: second', 'id: implement'), 'id: implement', 'flow.children.1.id', 'The factory has a step of its own with the ID implement. Give this step another ID.'],
    [LOOK.concat('planning: {}\n'), 'planning', 'planning', 'Unknown field.'],
  ];
  for (const [text, needle, field, message] of cases) {
    await putOwn(root, text);
    assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}:${at(text, needle)}: ${field}: ${message}`], text);
  }
  await putOwn(root, `${LOOK}limits: "broken\n`);
  const [syntax, ...more] = await failure(() => loadLook(root));
  assert.match(syntax!, /^workflows\/demo\/quick-look\.yaml:\d+:\d+: \(root\): Fix the YAML syntax\. Put quotes around text that contains punctuation\.$/);
  assert.deepEqual(more, []);
  await putOwn(root, '');
  assert.deepEqual((await failure(() => loadLook(root))).map((line) => line.replace(/:\d+:\d+/, '')), [`${LOOK_FILE}: (root): Expected object.`]);
});

test('an own workflow: what the schema refuses, a wrong id and extends come together and first; then all that is no sequence of own steps; then the rest, also together', async () => {
  const root = await settings();
  const said = async (text: string): Promise<string[]> => {
    await putOwn(root, text);
    return (await failure(() => loadLook(root))).map((line) => line.replace(/^workflows\/demo\/quick-look\.yaml:\d+:\d+: /, '').split(': ')[0]!);
  };
  const last = NESTED.replace('to: third,', 'to: nowhere,').replace('when: {result: first, status: pass}', 'when: {result: third, status: findings}').replace(', cap: 1', '');
  assert.deepEqual(await said(last), ['flow.children.1.when.result', 'flow.children.1.when.status', 'transitions.0.to', 'transitions.1.cap']);
  // One step with a stage's name and another action, one with a Fix, and a parallel group beside facts.
  const foreign = last.replace('second, action: skill', 'merge, action: nobody, findings: fix').replace('pair, kind: sequential', 'pair, kind: parallel').concat('facts: [ready]\n');
  assert.deepEqual(await said(foreign), ['facts', 'flow.children.0', 'flow.children.0.children.1.id', 'flow.children.0.children.1.action', 'flow.children.0.children.1.findings']);
  assert.deepEqual(await said(foreign.replace('id: quick-look', 'id: other').replace('flow:', 'extends: classic\nlandings: 1\nflow:')), ['id', 'extends', 'landings']);
});

test('an own workflow: an edge whose ends stand gets one refusal, the status before the way back on pass before the cap; a missing end, a condition\'s faults at any depth and an ID that stands twice are told each', async () => {
  const root = await settings();
  // An edge may lead to a group, and its condition may name the step that it leaves.
  for (const text of [NESTED, NESTED.replace('to: first, cap: 1', 'to: pair, cap: 1'), NESTED.replace('to: first, cap: 1', 'to: third, cap: 1')]) {
    await putOwn(root, text);
    assert.equal((await loadLook(root)).workflow.transitions?.length, 2);
  }
  const back = '{node: third, status: fail}, to: first, cap: 1';
  const cases: ReadonlyArray<readonly [string, ...string[]]> = [
    [NESTED.replace(back, '{node: third, status: findings}, to: first'), `transitions.1.from.status: ${STATUS_WORDS}`],
    [NESTED.replace(back, '{node: third, status: pass}, to: third, cap: null'), `transitions.1.to: ${FORWARD_WORDS}`],
    [NESTED.replace(back, '{node: third, status: pass}, to: pair'), `transitions.1.to: ${FORWARD_WORDS}`],
    [NESTED.replace(back, '{node: third, status: fail}, to: third'), 'transitions.1.cap: A backward or self transition requires a cap.'],
    [NESTED.replace(back, '{node: third, status: fail}, to: first, cap: null'), 'transitions.1.cap: Only a command edge may be uncapped (cap: null).'],
    // A source that is no step: neither its status nor the order of a result is asked.
    [NESTED.replace('{node: first, status: fail}, to: third, when: {result: first', '{node: pair, status: findings}, to: nowhere, when: {result: third'),
      'transitions.0.from.node: The source step does not exist. Name a step of this workflow.', 'transitions.0.to: The destination does not exist. Name a step or a group of this workflow.'],
    [NESTED.replace('to: third, when: {result: first, status: fail}', 'to: third, when: {result: third, status: fail}'), 'transitions.0.when.result: Use the result of an earlier step.'],
    [NESTED.replace('{result: first, status: pass}', '{all: [{result: first, status: pass}, {any: [{not: {result: third, status: findings, blocking_severity: major}}, {fact: ready, equals: true}, {result: pair, status: pass}]}]}'),
      'flow.children.1.when.all.1.any.0.not.result: Use the result of an earlier step.', `flow.children.1.when.all.1.any.0.not.status: ${STATUS_WORDS}`,
      'flow.children.1.when.all.1.any.0.not.blocking_severity: Remove blocking_severity. A condition of this workflow reads only how a step ended.',
      'flow.children.1.when.all.1.any.1.fact: Use the result of a step. This workflow has no facts.', 'flow.children.1.when.all.1.any.2.result: The result step does not exist. Name a step of this workflow.'],
    [NESTED.replace('id: again', 'id: forward').replace(', cap: 1', ''), 'transitions.1.id: Duplicate transition ID.', 'transitions.1.cap: A backward or self transition requires a cap.'],
  ];
  for (const [text, ...lines] of cases) {
    await putOwn(root, text);
    assert.deepEqual((await failure(() => loadLook(root))).map((line) => line.replace(/^workflows\/demo\/quick-look\.yaml:\d+:\d+: /, '')), lines, text);
  }
});

const LAUNCH = `schema_version: 1
id: quick-look
flow:
  id: mission
  kind: sequential
  children:
    - {id: launch, action: run, shell: ./mission/launch.sh}
    - {id: tell, action: skill, skills: [tdd]}
`;
const PLAIN_WORDS = 'A step with the action run takes a shell command without credentials.';

test('an own workflow: the text of a command stands in its step or in the list of the file, and the job is the same; the printed form reads back', async () => {
  const { root, validate } = await ownWorld();
  const load = async (text: string) => (await putOwn(root, text), loadLook(root));
  const { workflow } = await load(LAUNCH);
  assert.deepEqual([workflow.bindings.commands, workflow.flow.children[0]], [
    { launch: { shell: './mission/launch.sh' } }, { id: 'launch', action: 'run', executor: 'command', lock: null, ports: [], command: 'launch' },
  ]);
  // A command is never tried again by itself.
  const stops = PAUSE_WORDS.replace('step still fails after the automatic tries', 'command fails');
  const { stdout, lines } = validate('quick-look');
  assert.deepEqual(lines, [`warning: ${LOOK_FILE}:7:7: flow.children.0: ${stops}`, `warning: ${LOOK_FILE}:8:7: flow.children.1: ${PAUSE_WORDS}`]);
  assert.deepEqual((await load(stdout)).workflow, workflow);
  const listed = await load(`${LAUNCH.replace('shell: ./mission/launch.sh', 'command: launch')}bindings:\n  commands: {launch: {shell: ./mission/launch.sh}}\n`);
  assert.deepEqual(listed.workflow, workflow);
  const both = await load(`${LAUNCH.replace('action: skill, skills: [tdd]', 'action: run, command: horn, timeout_ms: 2147483647, skills: []')}bindings:\n  commands: {horn: {shell: make tell, credentials: {}}}\n`);
  assert.deepEqual([both.workflow.bindings.commands, both.workflow.flow.children.map((step) => 'command' in step && step.command)], [
    { horn: { shell: 'make tell', credentials: {} }, launch: { shell: './mission/launch.sh' } }, ['launch', 'horn'],
  ]);
});

test('an own workflow: settings may change a command\'s time limit and listed text, name another one and insert a step that names one', async () => {
  const root = await settings();
  const load = async (text: string) => {
    await putOwn(root, LAUNCH);
    await writeFile(join(root, 'workflows', 'demo.yaml'), `schema_version: 1\nextends: quick-look\n${text}\n`);
    return loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  };
  const more = 'bindings: {commands: {more: {shell: ./more.sh}}}';
  const inserted = (...fields: string[]): string => `${more}\ninsert_after: [{after: tell, step: {${['id: more', 'action: run', 'executor: command', ...fields].join(', ')}}}]`;
  for (const [text, steps, commands] of [
    ['steps: {launch: {timeout_ms: 5000}}', [['launch', 'launch', 5000], ['tell']], { launch: './mission/launch.sh' }],
    ['bindings: {commands: {launch: {shell: ./more.sh}}}', [['launch', 'launch'], ['tell']], { launch: './more.sh' }],
    [`${more}\nsteps: {launch: {command: more}}`, [['launch', 'more'], ['tell']], { launch: './mission/launch.sh', more: './more.sh' }],
    [inserted('command: more', 'lock: null', 'ports: []'), [['launch', 'launch'], ['tell'], ['more', 'more']], { launch: './mission/launch.sh', more: './more.sh' }],
  ] as const) {
    const { flow, bindings } = (await load(text)).workflow;
    assert.deepEqual(flow.children.map((step) => 'action' in step && [step.id, step.command, step.timeout_ms].filter((value) => value != null)), steps, text);
    assert.deepEqual(Object.fromEntries(Object.entries(bindings.commands ?? {}).map(([name, listed]) => [name, 'shell' in listed && listed.shell])), commands, text);
  }
  for (const [text, problem] of [
    ['steps: {launch: {shell: ./more.sh}}', 'steps.launch.shell: Unknown field.'],
    ['steps: {launch: {timeout_ms: 2147483648}}', 'steps.launch.timeout_ms: Write at most 2147483647, which is 24 days.'],
    [inserted('shell: ./more.sh', 'lock: null', 'ports: []'), 'insert_after.0.step.shell: Unknown field.'],
    // An inserted step is written in full, as every command step is.
    [inserted('lock: null', 'ports: []'), 'insert_after.0.step.command: A command step requires command.'],
    [inserted('command: more', 'ports: []'), 'insert_after.0.step.lock: A command step requires lock.'],
    [inserted('command: more', 'lock: null'), 'insert_after.0.step.ports: A command step requires ports.'],
    [inserted('command: more', 'lock: pad', 'ports: []'), 'insert_after.0.step.lock: Remove lock. A step with the action run takes none.'],
    [inserted('command: more', 'lock: null', 'ports: [8080]'), 'insert_after.0.step.ports: Remove ports. A step with the action run takes none.'],
    ['bindings: {actions: {run: {executor: claude, handler: run}}}', 'bindings.actions.run.executor: Bind the action run to an executor of the kind command.'],
    ['bindings: {commands: {launch: {setting: test_command}}}', `bindings.commands.launch.setting: ${PLAIN_WORDS}`],
    ['bindings: {commands: {launch: {shell: ./more.sh, credentials: {TOKEN: {env: SF_TOKEN}}}}}', `bindings.commands.launch.credentials: ${PLAIN_WORDS}`],
  ] as const) {
    const said = await failure(() => load(text));
    assert.ok(said.some((line) => line.startsWith('workflows/demo.yaml:') && line.endsWith(` ${problem}`)), `${problem}\n${said.join('\n')}`);
  }
});

test('an own workflow: a command takes a shell text alone, and beside the factory\'s own steps it stands only next to Implement', async () => {
  const root = await settings();
  const load = () => loadLook(root);
  const listed = (command: string) => `${LAUNCH.replace('shell: ./mission/launch.sh', 'command: go')}bindings:\n  commands:\n    go: ${command}\n`;
  const step = (more: string) => LAUNCH.replace('launch.sh}', `launch.sh, ${more}}`);
  const NONE = 'A step with the action run takes no';
  // Each refusal at its own line, with the text that it points at.
  for (const [text, needle, problem] of [
    [LAUNCH.replace(', shell: ./mission/launch.sh', ''), '{id: launch', 'flow.children.0.shell: Write the command in shell.'],
    [step('command: go'), 'shell: ./', 'flow.children.0.shell: Write shell or command, not both.'],
    [`${LAUNCH}bindings:\n  commands: {launch: {shell: ./more.sh}}\n`, 'shell: ./mission', 'flow.children.0.shell: bindings.commands has a command with this step\'s name. Rename the step, or name that command in command.'],
    [LAUNCH.replace('skills: [tdd]', 'skills: [tdd], shell: make tell'), 'shell: make', 'flow.children.1.shell: Only a step with the action run takes shell.'],
    [listed('{setting: test_command}'), 'setting: test', `bindings.commands.go.setting: ${PLAIN_WORDS}`],
    [listed('{shell: ./go.sh, credentials: {TOKEN: {env: SF_TOKEN}}}'), 'credentials', `bindings.commands.go.credentials: ${PLAIN_WORDS}`],
    [step('lock: pad'), 'lock: pad', 'flow.children.0.lock: Remove lock. A step with the action run takes none.'],
    [step('ports: [8080]'), 'ports', 'flow.children.0.ports: Remove ports. A step with the action run takes none.'],
    [step('skills: [tdd]'), 'skills: [tdd]}', 'flow.children.0.skills: Remove skills. A step with the action run takes none.'],
    [step('timeout_ms: 2147483648'), 'timeout_ms', 'flow.children.0.timeout_ms: Write at most 2147483647, which is 24 days.'],
    [step('findings: comments'), 'findings', 'flow.children.0.findings: Only a step with the action skill takes findings: remove it here.'],
    [step('principles: [usability]'), 'principles', `flow.children.0.principles: ${NONE} principles.`],
    [step('session: fresh'), 'session', `flow.children.0.session: ${NONE} session.`],
    [step('hooks: {after: [note]}'), 'hooks', `flow.children.0.hooks: ${NONE} hooks.`],
    [step('escalate: true'), 'escalate', `flow.children.0.escalate: ${NONE} escalate.`],
    [step('budget: {cost_usd: 1}'), 'budget', `flow.children.0.budget: ${NONE} budget.`],
    [step('floor: tests'), 'floor', `flow.children.0.floor: ${NONE} floor.`],
    [`${LAUNCH}bindings:\n  actions: {run: {executor: claude, handler: run}}\n`, 'action: run', 'flow.children.0.action: Bind the action run to an executor of the kind command.'],
    [`${step('executor: command')}bindings:\n  actions: {run: {executor: claude, handler: run}}\n`, 'action: run', 'flow.children.0.action: Bind the action run to an executor of the kind command.'],
    [`${LAUNCH}bindings:\n  actions: {run: {executor: claude, handler: skill}}\n`, 'shell: ./', 'flow.children.0.shell: Only a step with the action run takes shell.'],
    [LAUNCH.replace('id: launch', 'id: implement'), 'id: implement', 'flow.children.0.id: The factory has a step of its own with the ID implement. Give this step another ID.'],
  ] as const) {
    await putOwn(root, text);
    const said = await failure(load);
    assert.ok(said.includes(`${LOOK_FILE}:${at(text, needle)}: ${problem}`), `${at(text, needle)} ${problem}\n${said.join('\n')}`);
  }
  // Another name bound to the same handler is the same action.
  await putOwn(root, `${LAUNCH.replace('action: run', 'action: fly')}bindings:\n  actions: {fly: {executor: command, handler: run}}\n`);
  assert.deepEqual((await load()).workflow.bindings.commands, { launch: { shell: './mission/launch.sh' } });
  // A listed command that no step names runs nowhere, so its credentials are no fault.
  await putOwn(root, `${LAUNCH}bindings:\n  commands: {spare: {shell: ./spare.sh, credentials: {TOKEN: {env: SF_TOKEN}}}}\n`);
  assert.deepEqual(Object.keys((await load()).workflow.bindings.commands ?? {}).toSorted(), ['launch', 'spare']);
  // The file has to hold by itself: a command that it may not have is not mended by the settings.
  const alone = listed('{setting: test_command}');
  await putOwn(root, alone);
  await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: quick-look\nbindings: {commands: {go: {shell: ./go.sh}}}\n');
  assert.deepEqual(await failure(load), [`${LOOK_FILE}:${at(alone, 'setting: test')}: bindings.commands.go.setting: ${PLAIN_WORDS}`]);
  // Among the factory's own steps a command stands nowhere.
  const beside = `schema_version: 1
extends: classic
bindings:
  actions: {run: {executor: command, handler: run}}
  commands: {go: {shell: ./go.sh}}
insert_after:
  - after: simplify
    step: {id: go, action: run, executor: command, command: go, lock: null, ports: []}
`;
  await writeFile(join(root, 'workflows', 'demo.yaml'), beside);
  const said = await failure(() => loadWorkflow('demo', root));
  assert.ok(said.includes(`workflows/demo.yaml:${at(beside, 'action: run')}: insert_after.0.step.action: ${elsewhere('run')}`), said.join('\n'));
});

test('a template may bind the handler run for an action that no step uses, and refuses a step with it beside other steps', () => {
  const bound = (children: string[]): string => mini(children).replace('handler: shell}', 'handler: run}');
  assert.equal(buildWorkflow('mini', bound([A])).workflow.bindings.actions!.run!.handler, 'run');
  const text = bound([A, '- {id: go, executor: sh, action: run, command: check, lock: null, ports: []}']);
  const said = failureSync(() => buildWorkflow('mini', text));
  assert.ok(said.some((line) => line.startsWith(`mini.yaml:${at(text, 'action: run')}: `) && line.endsWith(elsewhere('run'))), said.join('\n'));
  assert.ok(said.some((line) => line.endsWith(`bindings.commands.check.credentials: ${PLAIN_WORDS}`)), said.join('\n'));
});

test('an own workflow: the printed form of a reader and of a judge reads back; a judge without a failure edge has a warning of its own, and a command or a question takes no findings', async () => {
  const root = await settings();
  const text = LOOK.replace('skills: [code-review]', 'skills: [code-review], findings: comments').replace('skills: [tdd]', 'skills: [tdd], findings: fail');
  await putOwn(root, text);
  const loaded = await loadLook(root);
  const { workflow } = loaded;
  const warnings = (of: typeof loaded): string[] => ownWarnings(of.workflow, of.layers().at(-1)!.cite).map(formatDiagnostic);
  const [reader, judge] = [
    `${LOOK_FILE}:7:7: flow.children.0: ${PAUSE_WORDS}`,
    `${LOOK_FILE}:8:7: flow.children.1: If this step asks for changes, the job stops for you. Add a failure transition to send them back to another step.`,
  ];
  assert.deepEqual(warnings(loaded), [reader, judge]);
  const printed = workflowYaml(workflow);
  assert.match(printed, /findings: comments/);
  assert.match(printed, /findings: fail/);
  await putOwn(root, printed);
  assert.deepEqual((await loadLook(root)).workflow, workflow);
  await putOwn(root, `${text}transitions: [{id: revise, from: {node: second, status: fail}, to: first, cap: 2}]\n`);
  assert.deepEqual(warnings(await loadLook(root)), [reader]);
  for (const [step, more] of [['action: run, shell: ls', []], ['action: ask, text: Ready?', ['A step with the action ask takes no findings.']]] as const) {
    const invalid = LOOK.replace('action: skill, skills: [code-review]', `${step}, findings: fail`);
    await putOwn(root, invalid);
    assert.deepEqual(await failure(() => loadLook(root)), [...more, 'Only a step with the action skill takes findings: remove it here.'].map((line) => `${LOOK_FILE}:${at(invalid, 'findings')}: flow.children.0.findings: ${line}`), step);
  }
});

test('an own workflow: a question takes its text alone, and beside the factory\'s own steps it stands only next to Implement', async () => {
  const { root, validate } = await ownWorld();
  const load = async (text: string) => (await putOwn(root, text), loadLook(root));
  const asks = (fields: string): string => LAUNCH.replace('{id: launch, action: run, shell: ./mission/launch.sh}', `{id: launch, action: ask${fields}}`);
  const text = 'Do we fly?';
  const { workflow } = await load(asks(`, text: ${text}`));
  assert.deepEqual(workflow.flow.children[0], { id: 'launch', action: 'ask', executor: 'builtin', text });
  const { stdout, lines: warnings } = validate('quick-look');
  assert.deepEqual(warnings, [`warning: ${LOOK_FILE}:7:7: flow.children.0: If the answer is No, the job asks again. Add a failure transition to send it to another step.`, `warning: ${LOOK_FILE}:8:7: flow.children.1: ${PAUSE_WORDS}`]);
  assert.match(stdout, /action: ask\n\s+(?:text: Do we fly\?\n\s+)?executor: builtin/);
  assert.deepEqual((await load(stdout)).workflow, workflow);
  assert.deepEqual((await load(asks(`, text: ${text}, executor: builtin`))).workflow, workflow);
  // A template's handler ask is something else, which no job runs.
  const bound = (handler: string) => ({ ...workflow, bindings: { ...workflow.bindings, actions: { ...workflow.bindings.actions, ask: { executor: 'builtin', handler } } } });
  assert.deepEqual([ownSequence(bound('question')), ownSequence(bound('ask'))], [true, false]);
  // The rocket is one character on the screen and two in the file's text.
  const longest = `${'a'.repeat(498)}\u{1F680}`;
  assert.deepEqual((await load(asks(`, text: ${longest}`))).workflow.flow.children[0], { id: 'launch', action: 'ask', executor: 'builtin', text: longest });
  const missing = 'flow.children.0.text: Write the question in text, in at most 500 characters.';
  // Each file with the place of its fault in it.
  for (const [fields, needle, problem] of [
    ['', '{id: launch', missing], [', text: " "', 'text', missing], [`, text: ${'a'.repeat(501)}`, 'text', missing], [`, text: a${longest}`, 'text', missing],
    ...['timeout_ms: 5000', 'principles: [usability]', 'session: fresh', 'floor: review', 'lock: null', 'ports: []', 'model: null', 'command: launch'].map((field) => {
      const name = field.split(':')[0]!;
      return [`, text: ${text}, ${field}`, field, `flow.children.0.${name}: A step with the action ask takes no ${name}.`] as const;
    }),
    [`, text: ${text}, executor: claude`, 'action: ask', 'flow.children.0.action: Bind the action ask to an executor of the kind builtin.'],
    [`, text: ${text}, skills: [tdd]`, 'skills: [tdd]}', 'flow.children.0.skills: Only a Claude or Codex agent step takes skills.'],
    [`, text: ${text}, shell: ls`, 'shell: ls', 'flow.children.0.shell: Only a step with the action run takes shell.'],
    [`, text: ${text}, to: SF_WEBHOOK`, 'to: SF_', 'flow.children.0.to: Only a step with the action message takes to: remove it here.'],
  ] as const) {
    const own = asks(fields);
    const lines = await failure(() => load(own));
    assert.ok(lines.includes(`${LOOK_FILE}:${at(own, needle)}: ${problem}`), `${at(own, needle)} ${problem}\n${lines.join('\n')}`);
  }
  const human = `${asks(`, text: ${text}`)}bindings:\n  actions: {ask: {executor: person, handler: question}}\n  executors: {person: {kind: human, handler: human}}\n`;
  const person = await failure(() => load(human));
  assert.ok(person.includes(`${LOOK_FILE}:${at(human, 'action: ask')}: flow.children.0.action: Bind the action ask to an executor of the kind builtin.`), person.join('\n'));
  // A settings file's own question, and its change of the binding, go through the same checks, at its line.
  await load(asks(`, text: ${text}`));
  await writeFile(join(root, 'workflows', 'demo.yaml'), `schema_version: 1
extends: quick-look
insert_after:
  - after: launch
    step: {id: again, action: ask, executor: builtin}
`);
  const inserted = await failure(() => loadWorkflow('demo', root));
  assert.ok(inserted.some((line) => line.startsWith('workflows/demo.yaml:5:') && line.endsWith('Write the question in text, in at most 500 characters.')), inserted.join('\n'));
  await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: quick-look\nbindings: {actions: {ask: {executor: claude, handler: question}}}\n');
  const changed = await failure(() => loadWorkflow('demo', root));
  assert.ok(changed.some((line) => line.startsWith('workflows/demo.yaml:3:') && line.endsWith('Bind the action ask to an executor of the kind builtin.')), changed.join('\n'));
  // Each change stands at the field that makes the fault, beside one that is right.
  const kindWords = 'Bind the action ask to an executor of the kind builtin.';
  const boundTo = (executor: string): string => `bindings:\n  actions:\n    ask:\n      handler: question\n      executor: ${executor}\n`;
  for (const [change, needle, problem] of [
    ['steps:\n  launch:\n    when: {result: launch, status: pass}\n    executor: claude\n', 'executor: claude', `steps.launch.executor: ${kindWords}`],
    [`steps:\n  launch:\n    executor: claude\n${boundTo('builtin')}`, 'executor: claude', `steps.launch.executor: ${kindWords}`],
    [`steps:\n  launch:\n    executor: builtin\n${boundTo('claude')}`, 'executor: claude', `bindings.actions.ask.executor: ${kindWords}`],
    ['bindings:\n  executors:\n    builtin:\n      handler: human\n      kind: human\n', 'kind: human', `bindings.executors.builtin.kind: ${kindWords}`],
    ['steps:\n  tell:\n    executor: builtin\n    action: ask\n', 'action: ask', 'steps.tell.action: Write the question in text, in at most 500 characters.'],
  ] as const) {
    const overlay = `schema_version: 1\nextends: quick-look\n${change}`;
    await writeFile(join(root, 'workflows', 'demo.yaml'), overlay);
    const lines = await failure(() => loadWorkflow('demo', root));
    assert.ok(lines.includes(`workflows/demo.yaml:${at(overlay, needle)}: ${problem}`), `${at(overlay, needle)} ${problem}\n${lines.join('\n')}`);
  }
  await writeFile(join(root, 'workflows', 'demo.yaml'), `schema_version: 1
extends: classic
bindings:
  actions: {ask: {executor: builtin, handler: question}}
insert_after:
  - after: simplify
    step: {id: go, action: ask, executor: builtin, text: Do we fly?}
`);
  const mixed = await failure(() => loadWorkflow('demo', root));
  assert.ok(mixed.some((line) => line.startsWith('workflows/demo.yaml:7:') && line.endsWith(elsewhere('ask'))), mixed.join('\n'));
});

test('a question names in choose an earlier step with the action skill, whose drafts it offers: the field stays in the printed workflow, and any other use of it is refused where it stands', async () => {
  const { root, validate } = await ownWorld();
  const load = async (text: string) => (await putOwn(root, text), loadLook(root));
  const file = (...children: string[]): string => `schema_version: 1\nid: quick-look\nflow:\n  id: audit\n  kind: sequential\n  children:\n${children.map((child) => `    - {${child}}\n`).join('')}`;
  const drafts = 'id: drafts, action: skill, skills: [tdd]';
  const listing = 'id: listing, action: run, shell: ls';
  const asks = (choose: string): string => `id: pick, action: ask, text: Which drafts?, choose: ${choose}`;
  // It need not stand right before the question, and one that is off leaves a plain question.
  for (const first of [drafts, `${drafts}, optional: true, enabled: false`]) {
    const { workflow } = await load(file(first, listing, asks('drafts')));
    assert.deepEqual(workflow.flow.children[2], { id: 'pick', action: 'ask', executor: 'builtin', text: 'Which drafts?', choose: 'drafts' });
    const { status, stdout } = validate('quick-look');
    assert.equal(status, 0);
    assert.match(stdout, /\n\s+choose: drafts\n/);
    assert.deepEqual((await load(stdout)).workflow, workflow);
    assert.deepEqual((await load(workflowYaml(workflow))).workflow, workflow);
  }
  // A step in an earlier group stands before the question too.
  const group = 'id: looks, kind: sequential, children: [{id: drafts, action: skill, skills: [tdd]}]';
  assert.equal(((await load(file(group, asks('drafts')))).workflow.flow.children[1] as Step).choose, 'drafts');

  const [EARLIER, ONLY_ASK] = ['Name an earlier step with the action skill.', 'Only a step with the action ask takes choose.'];
  for (const [children, index, problem] of [
    [[drafts, asks('draft')], 1, EARLIER],
    [[drafts, asks('pick')], 1, EARLIER],
    [[asks('drafts'), drafts], 0, EARLIER],
    [[listing, asks('listing')], 1, EARLIER],
    [[group, asks('looks')], 1, EARLIER],
    [['id: ready, action: ask, text: Ready?', asks('ready')], 1, EARLIER],
    [[drafts, `${listing}, choose: drafts`], 1, ONLY_ASK],
    [[drafts, 'id: score, action: skill, skills: [tdd], choose: drafts'], 1, ONLY_ASK],
  ] as const) {
    const text = file(...children);
    assert.deepEqual(await failure(() => load(text)), [`${LOOK_FILE}:${at(text, 'choose')}: flow.children.${index}.choose: ${problem}`], text);
  }
  const shapeless = file(drafts, asks('"The drafts"'));
  assert.ok((await failure(() => load(shapeless))).every((line) => line.startsWith(`${LOOK_FILE}:${at(shapeless, 'choose')}: flow.children.1.choose: `)));
});

test('choose at a question before Implement and after it, in each of the three files: a reader of the row counts, a step of the factory does not', async () => {
  const [reader, asks] = ['id: drafts, action: skill, skills: [tdd]', (choose: string): string => `id: pick, action: ask, text: Which drafts?, choose: ${choose}`];
  for (const [list, key, step] of [[readersOf, 'insert_before', entryOf], [inserts, 'insert_after', behind]] as const) {
    await inEachFile(async (_file, _text, load) => {
      const workflow = await load();
      assert.equal(stepOf(workflow, 'pick').choose, 'drafts');
      assert.deepEqual(validateEffectiveWorkflow(parseYaml(workflowYaml(workflow))).flow, workflow.flow);
    }, ...list(step(reader), step(asks('drafts'))));
    for (const other of ['implement', 'claude_review']) {
      await inEachFile(async (file, text, load) => {
        const said = await failure(load);
        assert.ok(said.includes(`${file}:${at(text, 'choose')}: ${key}.1.step.choose: Name an earlier step with the action skill.`), said.join('\n'));
      }, ...list(step(reader), step(asks(other))));
    }
  }
});

test('the JSON Schema has choose on a step as a step ID and says what it is for', () => {
  const defs = workflowJsonSchema().$defs as Record<string, { oneOf: { properties: Record<string, Record<string, unknown>> }[] }>;
  for (const name of ['node', 'own_node']) {
    const { choose, id } = defs[name]!.oneOf.at(-1)!.properties;
    assert.deepEqual([choose!.type, choose!.pattern], ['string', id!.pattern ?? choose!.pattern], name);
    assert.match(String(choose!.description), /^Only for a step with the action ask: the ID of an earlier step with the action skill\./);
  }
});

test('a question is shown on one line without a secret that a line break splits, or that has one itself', () => {
  const scrub = new Redactor({ cwd: '', env: { SF_TEST_LINES: 'first-line\nsecond-line' } });
  for (const [text, shown] of [
    ['Is API_TOKEN="abc\ndef" right?', 'Is API_TOKEN=[redacted] right?'],
    ['Is {"password": "abc\r\n  def"} right?', 'Is {"password": "[redacted]"} right?'],
    ['Is first-line\nsecond-line right?', 'Is [redacted] right?'],
    ['\nGo   on?  Now?\n', 'Go   on? Now?'],
  ] as const) {
    assert.equal(questionLine(text, scrub), shown);
  }
});

test('an own workflow is read as a regular file with one link in a real folder, for a claim and for sf workflow validate; only a file that is not there leads on to the templates', async () => {
  const { root, validate } = await ownWorld();
  const target = join(root, 'source.yaml');
  await writeFile(target, LOOK);
  const path = await putOwn(root);
  const folder = join(path, '..');
  await rm(path);
  const cases: ReadonlyArray<readonly [() => Promise<unknown>, string]> = [
    [() => symlink(target, path), 'The workflow file is a symbolic link.'],
    [() => symlink(join(root, 'nowhere'), path), 'The workflow file is a symbolic link.'],
    [() => link(target, path), 'The workflow file has more than one link.'],
    [() => mkdir(path), 'The workflow file is not a regular file.'],
    [async () => assert.equal(spawnSync('mkfifo', [path]).status, 0), 'The workflow file is not a regular file.'],
  ];
  for (const [make, message] of cases) {
    await make();
    assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}: (root): ${message}`]);
    for (const id of [undefined, 'quick-look']) {
      const { status, stdout, lines } = validate(id);
      assert.deepEqual([status, stdout, lines.filter((line) => !line.startsWith('warning: '))], [1, '', [`${LOOK_FILE}: (root): ${message}`]]);
    }
    await rm(path, { recursive: true });
  }
  // The folder: a link, a file, and one that is not there.
  const said = 'The folder of the workspace\'s own workflows';
  await rm(folder, { recursive: true });
  await mkdir(join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), folder);
  assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}: (root): ${said} is a symbolic link.`]);
  assert.deepEqual(validate().lines.at(-1), `workflows/demo: (root): ${said} is a symbolic link.`);
  await rm(folder);
  await writeFile(folder, LOOK);
  assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}: (root): ${said} is not a folder.`]);
  await rm(folder);
  assert.deepEqual(await failure(() => loadLook(root)), [`${TASK}: workflow: No workflow of this workspace and no template has this name.`]);
});

test('sf workflow validate <workspace> <id>: one own file as the claim of a Task that names it, printed without planning and landing as a file that gives the same job, with a warning for each step that no failure edge leaves; taken names and a missing file are refused, before the settings are read', async () => {
  const { root, validate } = await ownWorld();
  await putOwn(root);
  const one = validate('quick-look');
  // Without a word about the test command that the workspace has not, because no step runs it.
  assert.deepEqual([one.status, one.ids, one.lines], [0, ['quick-look'], ['7:7: flow.children.0', '8:7: flow.children.1'].map((where) => `warning: ${LOOK_FILE}:${where}: ${PAUSE_WORDS}`)]);
  const printed = parseYaml(one.stdout) as Record<string, unknown>;
  assert.deepEqual([printed.planning, printed.landing, printed.limits], [undefined, undefined, { calibrated_budget: false, codex_tokens: null, cost_usd: null, iterations: null }]);
  const config = await limitConfig({});
  const job = await freezeLook(root, config);
  await putOwn(root, one.stdout);
  assert.deepEqual(await freezeLook(root, config), job);
  assert.equal(validate('quick-look').stdout, one.stdout);
  // An edge on fail, with a condition or without one, and a step that is off give none.
  await putOwn(root, NESTED.replace('second, action: skill', 'second, optional: true, enabled: false, action: skill'));
  assert.deepEqual([validate('quick-look').status, validate('quick-look').lines], [0, []]);

  // Settings that do not load refuse every claim, but not a name and an absence.
  await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: nowhere\n');
  await putOwn(root, LOOK, 'classic');
  for (const [id, line] of [['classic', `workflows/demo/classic.yaml: (root): ${NAME_WORDS}`], ['shared', `workflows/demo/shared.yaml: (root): ${NAME_WORDS}`], ['absent', 'workflows/demo/absent.yaml: (root): The file does not exist.'],
    ['quick-look', 'workflows/demo.yaml:2:1: extends: Unknown template.']] as const) {
    const refused = validate(id);
    assert.deepEqual([refused.status, refused.stdout, refused.lines], [1, '', [line]]);
  }
});

test('sf workflow validate <workspace>: the settings, then every own file by its ID; all of them are checked, and only when all pass they are printed', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const plain = validate();
  assert.deepEqual([plain.status, plain.lines, plain.stdout], [0, [], workflowYaml((await loadWorkflow('demo', root)).workflow)]);
  await putOwn(root, LOOK);
  await putOwn(root, LOOK.replace('quick-look', 'quick'), 'quick');
  // Not a workflow: another ending, and a folder without the ending.
  await writeFile(join(root, 'workflows', 'demo', 'notes.md'), 'no workflow\n');
  await mkdir(join(root, 'workflows', 'demo', 'old'));
  const all = validate();
  assert.deepEqual([all.status, all.ids], [0, ['classic', 'quick', 'quick-look']]);
  assert.equal(all.stdout, [plain, validate('quick'), validate('quick-look')].map(({ stdout }) => stdout).join('---\n'));
  assert.deepEqual(all.lines, [...validate('quick').lines, ...validate('quick-look').lines]);

  // A file with an error, a name that is no ID and a taken one: the file without a fault keeps its warnings.
  const wrong = LOOK.replace('[tdd]', '[absent]');
  await putOwn(root, wrong);
  await putOwn(root, LOOK, 'classic');
  await putOwn(root, LOOK, 'Quick');
  const refused = validate();
  assert.deepEqual([refused.status, refused.stdout], [1, '']);
  assert.deepEqual(refused.lines.toSorted(), [
    ...validate('quick').lines, `${LOOK_FILE}:${at(wrong, 'absent')}: flow.children.1.skills.0: Skill 1 is not installed (sf skills lists the installed ones).`,
    ...['Quick', 'classic'].map((id) => `workflows/demo/${id}.yaml: (root): ${NAME_WORDS}`),
  ].toSorted());
});

test('sf workflow validate where the settings extend an own file: it is checked and printed once with their changes; settings that do not load tell their own faults and those of names alone; settings that only a claim or their plan revision refuses leave every file checked', async () => {
  const patch = 'schema_version: 1\nextends: quick-look\nsteps:\n  first: {model: sonnet}\n  second: {enabled: true}\n';
  const { root, validate } = await ownWorld(patch);
  await putOwn(root, LOOK.replace('second, action', 'second, optional: true, enabled: false, action'));
  await putOwn(root, LOOK.replace('quick-look', 'alpha'), 'alpha');
  const warning = (file: string, line: number): string => `warning: workflows/demo/${file}.yaml:${line}:7: flow.children.${line - 7}: ${PAUSE_WORDS}`;
  const all = validate();
  assert.deepEqual([all.status, all.ids], [0, ['quick-look', 'alpha']]);
  // The warning about the step that the settings turn on names the step in its file.
  assert.deepEqual(all.lines, [warning('quick-look', 7), warning('quick-look', 8), warning('alpha', 7), warning('alpha', 8)]);
  const [first, second] = all.stdout.split(/^---\n/m).map((text) => parseYaml(text) as Record<string, unknown>);
  assert.deepEqual([Object.hasOwn(first!, 'planning'), Object.hasOwn(first!, 'landing'), Object.hasOwn(second!, 'planning')], [true, true, false]);
  assert.match(all.stdout, /model: sonnet/);
  // By its ID it is printed with the changes and without the stages.
  const named = parseYaml(validate('quick-look').stdout) as Record<string, unknown>;
  const { planning: _planning, landing: _landing, ...job } = first!;
  assert.deepEqual(named, job);

  // Broken settings: no Task can start, so the other fault of alpha is not told.
  await putOwn(root, LOOK, 'alpha');
  await putOwn(root, LOOK, 'shared');
  await writeFile(join(root, 'workflows', 'demo.yaml'), patch.replace('first', 'absent'));
  const broken = ['workflows/demo.yaml:4:3: steps.absent: Unknown template step.'];
  assert.deepEqual([validate().status, validate().lines], [1, [...broken, `workflows/demo/shared.yaml: (root): ${NAME_WORDS}`]]);
  assert.deepEqual(validate('quick-look').lines, broken);
  await rm(join(root, 'workflows', 'demo', 'shared.yaml'));

  // A plan revision without its rounds is asked for the settings' document alone.
  await writeFile(join(root, 'workflows', 'demo.yaml'), `${patch}planning: {plan_revision: {enabled: true}}\n`);
  const revision = 'workflows/demo.yaml:6:12: planning.plan_revision.rounds: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
  const open = validate();
  // The file that the settings extend is then checked by itself: its second step is off there.
  assert.deepEqual([open.status, open.stdout, open.lines], [1, '', [revision, 'workflows/demo/alpha.yaml:2:1: id: Set id to match the file name without .yaml.', warning('quick-look', 7)]]);
  const claimed = validate('quick-look');
  assert.deepEqual([claimed.status, claimed.ids, claimed.lines], [0, ['quick-look'], [warning('quick-look', 7), warning('quick-look', 8)]]);

  // What only a claim refuses: both reviewers off in the settings of classic.
  await writeFile(join(root, 'workflows', 'demo.yaml'), BOTH_REVIEWS_OFF);
  await putOwn(root, LOOK.replace('quick-look', 'alpha'), 'alpha');
  await putOwn(root);
  const reviews = validate();
  assert.deepEqual([reviews.status, reviews.stdout], [1, '']);
  assert.match(reviews.lines[0]!, /^workflows\/demo\.yaml: steps\.claude_review\.enabled: No review is left/);
  assert.deepEqual(reviews.lines.slice(1), [warning('alpha', 7), warning('alpha', 8), warning('quick-look', 7), warning('quick-look', 8)]);
  assert.equal(validate('alpha').status, 0);
});

test('a workflow says in one line what it is for: a template and an own file may hold it, the page and the printed YAML have it, a job\'s snapshot does not; a settings file cannot hold one', async () => {
  const LINE = 'Reads the change twice: once for its style, once for its tests.';
  const described = (value: string): string => LOOK.replace('id: quick-look\n', `id: quick-look\ndescription: ${value}\n`);
  const { root, validate } = await ownWorld('schema_version: 1\nextends: quick-look\n');
  const config = await limitConfig({});
  const frozen = (): Promise<Buffer> => prepareWorkflowSnapshot(WORKSPACE, config, lookTask, undefined, root, { members: lookMembers });
  const view = async () => {
    const { selection } = (await readWorkflowView('demo', root, true, VIEW_CONFIG))!;
    return selection?.state === 'ok' ? selection : assert.fail('the workflow does not load');
  };
  const topLines = (yaml: string): string[] => yaml.split('\n').filter((line) => /^\S/.test(line));
  await putOwn(root);
  const [silent, bytes] = [await view(), await frozen()];
  assert.equal(Object.hasOwn((await loadLook(root)).workflow, 'description'), false);
  assert.equal(Object.hasOwn(silent, 'description'), false);
  assert.deepEqual(topLines(silent.yaml).slice(0, 3), ['schema_version: 1', 'id: quick-look', 'limits:']);

  await putOwn(root, described(JSON.stringify(LINE)));
  assert.equal((await loadLook(root)).workflow.description, LINE);
  assert.equal((await frozen()).toString('utf8'), bytes.toString('utf8'));
  assert.equal((parseYaml(validate('quick-look').stdout) as { description?: string }).description, LINE);
  const shown = await view();
  assert.equal(shown.description, LINE);
  assert.deepEqual(topLines(shown.yaml).slice(0, 4), ['schema_version: 1', 'id: quick-look', `description: ${JSON.stringify(LINE)}`, 'limits:']);

  // A template says it too, settings over it keep its line, and its job has none.
  assert.equal((await loadWorkflow('demo', await settings('schema_version: 1\nextends: classic\nlimits: {tool_stall_minutes: 7}\n'))).workflow.description, CLASSIC_LINE);
  assert.equal(Object.hasOwn((await prepare()).payload.workflow, 'description'), false);

  // 160 characters are the most, on one line, in an own file and in a template.
  const template = (value: string): string => mini([A]).replace('id: mini\n', `id: mini\ndescription: ${value}\n`);
  await putOwn(root, described('x'.repeat(160)));
  assert.deepEqual([(await loadLook(root)).workflow.description, buildWorkflow('mini', template('x'.repeat(160))).workflow.description], ['x'.repeat(160), 'x'.repeat(160)]);
  for (const [value, message] of [
    ['x'.repeat(161), 'Must be at most 160 characters.'], ['"one\\ntwo"', 'Write one line of text.'], ['"one\\rtwo"', 'Write one line of text.'], ['"one\\n"', 'Write one line of text.'],
    ['"  "', 'Write one line of text.'], ['""', 'Write one line of text.'], ['7', 'Expected string.'],
  ] as const) {
    await putOwn(root, described(value));
    assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}:3:1: description: ${message}`], value);
    assert.deepEqual(failureSync(() => buildWorkflow('mini', template(value))), [`mini.yaml:3:1: description: ${message}`], value);
  }
  const overlay = 'schema_version: 1\nextends: classic\ndescription: Reads the change twice.\n';
  for (const name of ['demo', '_shared']) {
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(overlay, name))), [`workflows/${name}.yaml:3:1: description: Unknown field.`]);
  }
});

test('the Workflow page of settings that extend an own file: its label, the limits that it writes as the workspace\'s, its steps, and with the reviews off the switch beside the label; a refusal names the file', async () => {
  const { root } = await ownWorld('schema_version: 1\nextends: quick-look\nsteps: {first: {model: sonnet}}\n');
  const path = await putOwn(root, `${LOOK.replaceAll(/\[(?:code-review|tdd)\]/g, '[tdd]')}limits: {review_max_turns: 12}\n`);
  const before = process.env.SF_SKILLS_DIR;
  process.env.SF_SKILLS_DIR = join(root, 'agents', 'skills');
  try {
    const { selection: shown, form } = (await readWorkflowView('demo', root, true, { ...VIEW_CONFIG, review: false }))!;
    assert.ok(shown?.state === 'ok');
    assert.deepEqual([shown.own_file, shown.template_id, shown.job_limits.review_max_turns.value, shown.job_limits.review_max_turns.from, shown.job_limits.stalled_gate_rounds.from], [LOOK_FILE, 'quick-look', 12, 'overlay', 'default']);
    assert.ok(shown.planning!.stages.some(({ id }) => id === 'task_check') && shown.landing!.stages.length > 0);
    assert.deepEqual(shown.nodes.map((node) => [node.id, node.type === 'step' ? node.origin : null]), [['readers', null], ['first', 'template'], ['second', 'template']]);
    // The form says only that the reviews are off; without an Implementer the page knows that these steps run.
    assert.equal(form!.own_step, 'reviews_off');
    // The template has an Implementer and no label, so there the reviews decide.
    await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: classic\n');
    const classic = (await readWorkflowView('demo', root, true, { ...VIEW_CONFIG, review: false }))!;
    assert.deepEqual([Object.hasOwn(classic.selection!, 'own_file'), classic.form!.own_step], [false, 'reviews_off']);
    await writeFile(join(root, 'workflows', 'demo.yaml'), 'schema_version: 1\nextends: quick-look\n');
    await writeFile(path, LOOK.replace('[tdd]', '[absent]'));
    const refused = (await readWorkflowView('demo', root, true, VIEW_CONFIG))!.selection;
    assert.ok(refused?.state === 'invalid');
    assert.deepEqual([refused.diagnostic.file, refused.diagnostic.line, refused.diagnostic.column], [LOOK_FILE, 8, 44]);
  } finally {
    if (before === undefined) {
      delete process.env.SF_SKILLS_DIR;
    } else {
      process.env.SF_SKILLS_DIR = before;
    }
  }
});

test('ADR 0006 records interrupted delivery recovery and the approved Commit conflict behavior', async () => {
  const adr = (await readFile(join(PACKAGE, '..', 'docs', 'adr', '0006-workflow-engine.md'), 'utf8')).replace(/\s+/g, ' ');
  const paragraph = adr.slice(adr.indexOf('**Snapshot and restart.**'), adr.indexOf('**Switch and rollback**'));
  const kept = 'Delivery steps (commit, hand-over, push) are the exception for now (amended 2026-12-12, coordinator default): on both engines they use classic\'s delivery and its recovery, so a restart never gives an interrupted delivery step a new attempt. An interrupted commit stops the job, and an interrupted hand-over is undone or stops the job, as on classic, and the run stays on the workflow (SF-499-2).';
  const added = [
    'The user approved on 2026-12-21, in the split of SF-472 into SF-472-1 and SF-472-2, that a proved rebase conflict at Commit on a workflow run with the stock conflict Say routes resolves on the workflow engine and returns to review on success.',
    'Since the decision of 2026-12-23 it resolves there whatever Say routes the workflow has (SF-499-2).',
    'Pickup in SF-472-1 stops at `workflow_recovery_invalid` when it finds `commit-conflict.json` and leaves the worktree and record in place.',
    'In this part, a sandbox or sign-in hold of that conflict turn offers Restart and Abort without a Retry decision request.',
  ];
  assert.ok(paragraph.includes(`${kept} ${added.join(' ')}`), paragraph);
});

test('own workflow files are validated at their declaration and survive printing and settings inserts', async () => {
  const root = await settings();
  const withFiles = (value: string) => LAUNCH.replace('launch.sh}', `launch.sh, files: ${value}}`);
  for (const [value, field, reason] of [
    ['[]', 'files', 'Write files as a list of 1 to 20 relative paths.'],
    ['one', 'files', 'Write files as a list of 1 to 20 relative paths.'],
    [JSON.stringify(Array.from({ length: 21 }, (_, index) => `f${index}`)), 'files', 'Write files as a list of 1 to 20 relative paths.'],
    ...['', '/abs', 'ends/', 'two//parts', './dot', 'some/../file', 'dir\\file', 'bad\u007f', 'z'.repeat(201), 'я'.repeat(101), 3].map((path) => [
      JSON.stringify([path]), 'files.0', 'Write a relative path of at most 200 bytes, with no empty, . or .. part, backslash or control character.',
    ]),
    ['[route.txt, route.txt]', 'files.1', 'Write each file path only once.'],
    ['[art, art/cover.png]', 'files.1', 'Write file paths where none is a folder of another.'],
    ['[art/cover.png, art]', 'files.1', 'Write file paths where none is a folder of another.'],
  ] as const) {
    await putOwn(root, withFiles(value));
    const lines = await failure(() => loadLook(root));
    assert.ok(lines.some((line) => line.startsWith(`${LOOK_FILE}:7:`) && line.endsWith(`flow.children.0.${field}: ${reason}`)), lines.join('\n'));
  }
  await putOwn(root, LAUNCH.replace('action: skill, skills: [tdd]', 'action: ask, text: Do we go?, files: [other.txt]'));
  const asks = await failure(() => loadLook(root));
  assert.deepEqual(asks.map((line) => line.replace(/:8:\d+: /u, ':8: ')), [`${LOOK_FILE}:8: flow.children.1.files: Only a step with the action run or skill takes files.`]);
  const beside = await settings(ownStep({ id: 'plan_security', skills: '[tdd]', files: '[route.txt]' }, [], 'task_check'));
  assert.deepEqual(await failure(() => effective(beside)), ['workflows/demo.yaml:13:7: insert_after.0.step.files: With the plan check a step takes only id, executor, action, skills, model, effort, timeout_ms, findings, optional and enabled: remove it here.']);
  await putOwn(root, withFiles('[route.txt, art/cover.png]'));
  await putOwn(root, workflowYaml((await loadLook(root)).workflow));
  const filesOf = async () => (await loadLook(root)).workflow.flow.children.map((step) => 'action' in step && step.files);
  assert.deepEqual(await filesOf(), [['route.txt', 'art/cover.png'], undefined]);

  const overlay = join(root, 'workflows', 'demo.yaml');
  await writeFile(overlay, `schema_version: 1
extends: quick-look
bindings: {commands: {more: {shell: ./more.sh}}}
insert_after:
  - after: tell
    step: {id: more, action: run, executor: command, command: more, lock: null, ports: [], files: [other.txt]}
`);
  assert.deepEqual(await filesOf(), [['route.txt', 'art/cover.png'], undefined, ['other.txt']]);
  await appendFile(overlay, 'steps: {launch: {files: [different.txt]}}\n');
  const lines = await failure(() => loadLook(root));
  assert.ok(lines.some((line) => line.startsWith('workflows/demo.yaml:7:') && line.endsWith('steps.launch.files: Unknown field.')), lines.join('\n'));
});

test('the files of a step with skills: they survive printing and a settings insert, also under another name of the action or the executor; the rules of their paths are those of a command', async () => {
  const root = await settings();
  const withFiles = (files: string, more = ''): string => LAUNCH.replace('skills: [tdd]}', `skills: [tdd], files: ${files}${more}}`);
  const filesOf = async () => (await loadLook(root)).workflow.flow.children.map((step) => ('action' in step ? [step.id, step.files] : []));
  const DRAWN = ['report.md', 'art/cover.png'];
  await putOwn(root, withFiles('[report.md, art/cover.png]', ', findings: fail'));
  await putOwn(root, workflowYaml((await loadLook(root)).workflow));
  assert.deepEqual(await filesOf(), [['launch', undefined], ['tell', DRAWN]]);
  // The step has the files with an action of another name, and with an executor that only has Codex's name.
  const bindings = 'bindings:\n  executors: {codex: {kind: agent, handler: claude}}\n  actions: {study: {executor: codex, handler: skill}}\n';
  const alias = withFiles('[report.md, art/cover.png]').replace('action: skill', 'executor: codex, action: study').concat(bindings);
  await putOwn(root, alias);
  await putOwn(root, workflowYaml((await loadLook(root)).workflow));
  assert.deepEqual(await filesOf(), [['launch', undefined], ['tell', DRAWN]]);

  const overlay = join(root, 'workflows', 'demo.yaml');
  await writeFile(overlay, `schema_version: 1
extends: quick-look
insert_after:
  - after: tell
    step: {id: more, action: study, executor: codex, skills: [code-review], files: [other.txt]}
`);
  assert.deepEqual(await filesOf(), [['launch', undefined], ['tell', DRAWN], ['more', ['other.txt']]]);
  await rm(overlay);

  for (const [files, field, reason] of [
    ['[]', 'files', 'Write files as a list of 1 to 20 relative paths.'], ['[../report.md]', 'files.0', 'Write a relative path of at most 200 bytes, with no empty, . or .. part, backslash or control character.'],
    ['[a.md, a.md]', 'files.1', 'Write each file path only once.'], ['[art, art/cover.png]', 'files.1', 'Write file paths where none is a folder of another.'],
  ] as const) {
    await putOwn(root, withFiles(files));
    const lines = await failure(() => loadLook(root));
    assert.ok(lines.some((line) => line.startsWith(`${LOOK_FILE}:8:`) && line.endsWith(`flow.children.1.${field}: ${reason}`)), lines.join('\n'));
  }
  // The tools of a session cannot write these names. A command can leave each of them.
  for (const path of ['.env', '.env.local', 'notes/.env', 'notes/.env.example', 'report.md ', 'report.md ', 'report.md　']) {
    const files = JSON.stringify(['first.md', path]);
    await putOwn(root, withFiles(files));
    assert.deepEqual((await failure(() => loadLook(root))).map((line) => line.replace(/:8:\d+: /u, ':8: ')), [`${LOOK_FILE}:8: flow.children.1.files.1: A step with skills cannot write this file.`], JSON.stringify(path));
    await putOwn(root, LAUNCH.replace('launch.sh}', `launch.sh, files: ${files}}`));
    assert.deepEqual((await filesOf())[0], ['launch', ['first.md', path]]);
  }
  await putOwn(root, withFiles('[env.md, .envrc, notes/.environment, "a .env", " report.md"]'));
  assert.equal((await filesOf())[1]![1]!.length, 5);
});

test('files on a step with skills are refused where the workflow has other steps than the workspace\'s own, and where Codex would read', async () => {
  const mixed = ownStep({ files: '[report.md]' });
  assert.deepEqual(await failure(async () => effective(await settings(mixed))), [`workflows/demo.yaml:${at(mixed, 'files')}: insert_after.0.step.files: files stands only in a workflow that has the workspace's own steps alone.`]);
  // Beside the plan check, the older refusal stays, whoever reads.
  for (const executor of ['claude', 'codex']) {
    const beside = ownStep({ executor, files: '[report.md]' }, [], 'task_check');
    const lines = await failure(async () => effective(await settings(beside)));
    assert.deepEqual(lines, [`workflows/demo.yaml:${at(beside, 'files')}: insert_after.0.step.files: With the plan check a step takes only id, executor, action, skills, model, effort, timeout_ms, findings, optional and enabled: remove it here.`]);
  }

  const root = await settings();
  const ONLY_CLAUDE = 'Only a Claude step can write files.';
  const files = 'skills: [tdd], files: [report.md]';
  const codexed = LAUNCH.replace('action: skill, skills: [tdd]', `executor: codex, action: skill, ${files}`);
  const alias = LAUNCH.replace('action: skill, skills: [tdd]', `executor: reader, action: study, ${files}`).concat('bindings:\n  executors: {reader: {kind: agent, handler: codex}}\n  actions: {study: {executor: reader, handler: skill}}\n');
  for (const [text, needle] of [[codexed, 'executor: codex'], [alias, 'executor: reader']] as const) {
    await putOwn(root, text);
    assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}:${at(text, needle)}: flow.children.1.executor: ${ONLY_CLAUDE}`], text);
    // Without files Codex reads the step.
    await putOwn(root, text.replace(', files: [report.md]', ''));
    const { workflow } = await loadLook(root);
    assert.equal(codexReads(workflow.bindings, stepOf(workflow, 'tell')), true, text);
  }
  // The name codex needs no binding at an action with skills either: the step takes it from there, or
  // names it too. The job's frozen workflow says the same.
  const unbound = LAUNCH.replace('action: skill, skills: [tdd]', 'action: study, skills: [tdd]').concat('bindings: {actions: {study: {executor: codex, handler: skill}}}\n');
  for (const text of [unbound, unbound.replace('action: study', 'executor: codex, action: study')]) {
    await putOwn(root, text);
    for (const { workflow } of [await loadLook(root), (await freezeLook(root, await limitConfig({}))).payload]) {
      const tell = stepOf(workflow, 'tell');
      assert.deepEqual([tell.executor, codexReads(workflow.bindings, tell), Object.hasOwn(workflow.bindings.executors!, 'codex')], ['codex', true, false], text);
    }
  }
  // Another name, a binding of the name codex, and an action of another handler keep their rules.
  const missing = unbound.replace('executor: codex, handler', 'executor: gemini, handler');
  await putOwn(root, missing);
  assert.ok((await failure(() => loadLook(root))).includes(`${LOOK_FILE}:${at(missing, 'executor: gemini')}: bindings.actions.study.executor: Unknown executor.`));
  await putOwn(root, unbound.replace('bindings: {', 'bindings: {executors: {codex: {kind: agent, handler: claude}}, '));
  const { workflow: claudes } = await loadLook(root);
  assert.equal(codexReads(claudes.bindings, stepOf(claudes, 'tell')), false);
  const gate = LAUNCH.concat('bindings: {actions: {other: {executor: codex, handler: codex_gate}}}\n');
  await putOwn(root, gate);
  assert.deepEqual(await failure(() => loadLook(root)), [`${LOOK_FILE}:${at(gate, 'executor: codex')}: bindings.actions.other.executor: Unknown executor.`]);
  // Where the step leaves out its executor, the fault stands at the binding that makes it Codex.
  const bound = LAUNCH.replace('skills: [tdd]', files).concat('bindings: {executors: {claude: {kind: agent, handler: codex}}}\n');
  await putOwn(root, bound);
  const lines = await failure(() => loadLook(root));
  assert.ok(lines.includes(`${LOOK_FILE}:${at(bound, 'handler: codex')}: bindings.executors.claude.handler: ${ONLY_CLAUDE}`), lines.join('\n'));
});

// ---------- An own file of differences (workflows/<workspace>/<id>.yaml with extends) ----------

const SHARED_FILE = 'workflows/_shared.yaml';
const DEMO_FILE = 'workflows/demo.yaml';
const CAREFUL_FILE = 'workflows/demo/careful.yaml';
const differences = (base: string, ...lines: string[]): string => ['schema_version: 1', `extends: ${base}`, ...lines, ''].join('\n');
const insertOf = (after: string, step: string): string[] => ['insert_after:', `  - after: ${after}`, `    step: {${step}}`];
const chosenBy = (...lines: string[]) => taskWorkflow(taskText(...lines), TASK);
const CAREFUL = chosenBy('workflow: careful');
const loadChosen = (root: string, task = CAREFUL) => loadWorkflow('demo', root, task, undefined, undefined, lookMembers);
const claimText = (root: string, config: Config, ...lines: string[]) => prepareWorkflowSnapshot(WORKSPACE, config, taskText(...lines), undefined, root, { members: lookMembers });

// A settings folder with these files, each under its name in workflows/.
async function worldOf(files: Record<string, string>): Promise<string> {
  const root = await settings();
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, 'workflows', name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, text);
  }
  return root;
}

// A second template in this process alone: other tests read the factory's folder at the same time.
async function secondTemplate(id: string): Promise<() => void> {
  const path = (name: string): string => join(PACKAGE, 'workflows', `${name}.yaml`);
  const text = (await readFile(path('classic'), 'utf8')).replace('\nid: classic\n', `\nid: ${id}\n`);
  const read = fs.readFile;
  fs.readFile = (async (...args: Parameters<typeof read>) => (String(args[0]) === path(id) ? text : read(...args))) as typeof read;
  syncBuiltinESMExports();
  return () => {
    fs.readFile = read;
    syncBuiltinESMExports();
  };
}

test('an own file of differences: the template, the shared settings, the file, the settings that extend it and the Task, each over the one before, with the file of each value; its sibling over the template has none of them', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', 'limits: {review_max_turns: 20, stalled_gate_rounds: 4}', 'steps:', '  implement: {model: shared-model, effort: low}', '  fix: {model: shared-fix, effort: low}', '  last_review: {model: shared-last}'),
    'demo/careful.yaml': differences('shared', 'limits: {review_max_turns: 30}', 'reviews: {claude_review: always}', 'steps:', '  implement: {model: own-model}', '  fix: {model: own-fix}', '  last_review: {model: null}'),
    'demo/quick.yaml': differences('classic', 'steps: {implement: {effort: high}}'),
    'demo.yaml': differences('careful', 'planning: {approval: {mode: required}}', 'steps: {fix: {model: settings-fix}}'),
  });
  const plain = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  const named = await loadChosen(root, chosenBy('workflow: careful', 'overrides: fix:effort=high'));
  for (const loaded of [plain, named]) {
    const { workflow } = loaded;
    assert.deepEqual([loaded.id, workflow.id, loaded.template, loaded.own, loaded.complete, loaded.shared, loaded.overlay], ['careful', 'classic', CAREFUL_FILE, true, undefined, SHARED_FILE, DEMO_FILE]);
    assert.deepEqual([workflow.description, workflow.reviews, approvalMode(workflow)], [CLASSIC_LINE, { claude_review: 'always' }, 'required']);
    const of = (id: string, field: 'model' | 'effort'): unknown[] => {
      const index = workflow.flow.children.findIndex((child) => child.id === id);
      return [(workflow.flow.children[index] as Step)[field], loaded.setIn(['flow', 'children', index, field])];
    };
    assert.deepEqual([of('implement', 'model'), of('implement', 'effort'), of('fix', 'model')], [['own-model', CAREFUL_FILE], ['low', SHARED_FILE], ['settings-fix', DEMO_FILE]]);
    assert.deepEqual(of('fix', 'effort'), loaded === named ? ['high', TASK] : ['low', SHARED_FILE]);
    assert.equal(stepOf(workflow, 'last_review').model, null);
    assert.deepEqual([workflow.limits.review_max_turns, workflow.limits.stalled_gate_rounds, loaded.overlayLimits], [30, 4, ['review_max_turns']]);
    assert.deepEqual([loaded.setIn(['limits', 'review_max_turns']), loaded.setIn(['limits', 'stalled_gate_rounds'])], [CAREFUL_FILE, SHARED_FILE]);
  }
  assert.deepEqual(named.layers().map(({ layer, label, workflow }) => [layer, label, stepOf(workflow, 'fix').model]), [
    ['template', 'classic.yaml', null], ['shared', SHARED_FILE, 'shared-fix'], ['own', CAREFUL_FILE, 'own-fix'], ['overlay', DEMO_FILE, 'settings-fix'], ['task', TASK, 'settings-fix'],
  ]);
  // The other file changes the template and nothing else, so it has no planning and no landing to run.
  const sibling = await loadChosen(root, chosenBy('workflow: quick'));
  const { planning: _planning, landing: _landing, ...job } = (await loadWorkflow('demo', await settings())).workflow;
  const { flow, ...rest } = structuredClone(sibling.workflow);
  assert.deepEqual([sibling.id, sibling.template, sibling.own, sibling.shared, sibling.overlay, stepOf(sibling.workflow, 'implement').effort], ['quick', 'workflows/demo/quick.yaml', true, undefined, undefined, 'high']);
  delete (flow.children[0] as Step).effort;
  assert.deepEqual({ ...rest, flow }, job);
  assert.ok(sibling.layers().every(({ workflow }) => !Object.hasOwn(workflow, 'planning') && !Object.hasOwn(workflow, 'landing')));
});

test('an own file of differences: its limits and those of the shared settings hold over the environment\'s, the environment\'s over the template\'s; a claim keeps the template\'s ID and the review settings of the file', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', 'limits: {review_max_turns: 20, stalled_gate_rounds: 4}'),
    'demo/careful.yaml': differences('shared', 'limits: {review_max_turns: 30, tool_stall_minutes: 4}', 'reviews: {claude_review: always}'),
  });
  const config = await limitConfig({ SF_REVIEW_MAX_TURNS: '50', SF_GATE_MAX_ROUNDS: '7', SF_TOOL_STALL_MIN: '9', SF_MAX_TURNS: '40' });
  const { payload } = parseSnapshot(await claimText(root, config, 'workflow: careful'), 'workflow');
  const { limits, reviews } = payload.workflow;
  assert.deepEqual([payload.template_id, payload.workflow.id, reviews], ['classic', 'classic', { claude_review: 'always' }]);
  assert.deepEqual([limits.review_max_turns, limits.stalled_gate_rounds, limits.tool_stall_minutes, limits.implementer_max_turns], [30, 4, 4, 40]);
  const loaded = await loadChosen(root);
  const sources = Object.fromEntries(claimLimits(loaded, loaded.workflow.limits, config).map(({ field, source }) => [field, source]));
  assert.deepEqual([sources.review_max_turns, sources.tool_stall_minutes, sources.stalled_gate_rounds, sources.implementer_max_turns, sources.stalled_review_rounds], ['overlay', 'overlay', 'shared', 'environment', 'template']);
});

test('the two sizes of a quick fix in the shared settings, a workspace\'s settings, a complete own file and one of differences: each file loads as without them, also where its limits hold nothing else; its workflow, its YAML, its layers and its claim are the same', async () => {
  const config = await limitConfig({ SF_TOOL_STALL_MIN: '15' });
  const worldWith = (limits: string): Promise<string> => worldOf({
    '_shared.yaml': differences('classic', limits), 'demo.yaml': differences('shared', limits), 'demo/quick-look.yaml': `${LOOK}${limits}\n`,
    'demo/careful.yaml': differences('shared', limits), 'demo/quick.yaml': differences('default', limits),
  });
  for (const [limits, same] of [[`limits: {${INERT_ENTRIES}}`, ''], [`limits: {${INERT_ENTRIES}, review_max_turns: 12}`, 'limits: {review_max_turns: 12}']] as const) {
    const [root, plain] = [await worldWith(limits), await worldWith(same)];
    for (const line of ['', 'workflow: quick-look', 'workflow: careful', 'workflow: quick']) {
      const what = `${limits} ${line}`;
      const lines = line === '' ? [] : [line];
      const [loaded, expected] = [await loadChosen(root, chosenBy(...lines)), await loadChosen(plain, chosenBy(...lines))];
      assert.deepEqual([loaded.workflow, loaded.overlayLimits, loaded.setIn(['limits', 'quick_fix_max_lines'])], [expected.workflow, expected.overlayLimits, undefined], what);
      withoutInert([loaded.workflow, workflowYaml(loaded.workflow), loaded.layers().map(({ workflow }) => workflow)], what);
      const bytes = await claimText(root, config, ...lines);
      assert.deepEqual(bytes, await claimText(plain, config, ...lines), what);
      const { payload } = parseSnapshot(bytes, 'workflow');
      withoutInert(payload, what);
      assert.deepEqual([payload.resolved_limits, payload.workflow.limits.tool_stall_minutes], [LIMIT_NAMES, 15], what);
    }
  }
});

test('an own file of differences: a skill step after implement leads to a Fix and the settings change it; a Task turns the file\'s optional steps on and off; a skill that is not installed is told at its layer', async () => {
  const careful = differences('classic', 'steps: {simplify: {enabled: false}}', ...insertOf('implement', 'id: reader, executor: claude, action: skill, skills: [code-review], optional: true'));
  const root = await worldOf({ 'demo/careful.yaml': careful });
  const edge = { id: 'reader-fix', from: { node: 'reader', status: 'findings' }, to: 'fix' };
  const loaded = await loadChosen(root);
  assert.deepEqual([loaded.workflow.flow.children.slice(0, 3).map(({ id }) => id), loaded.workflow.transitions!.at(-1)], [['implement', 'reader', 'fix'], edge]);
  assert.equal(loaded.setIn(['flow', 'children', 1, 'skills']), CAREFUL_FILE);
  // The step after it keeps the transition while it is off: a Task can turn both of them.
  const turned = await loadChosen(root, chosenBy('workflow: careful', 'overrides: simplify:enabled=true, reader:enabled=false'));
  assert.deepEqual([stepOf(loaded.workflow, 'simplify').enabled, stepOf(turned.workflow, 'simplify').enabled, stepOf(turned.workflow, 'reader').enabled], [false, true, false]);
  assert.deepEqual(await failure(() => loadChosen(root, chosenBy('workflow: careful', 'overrides: tests:enabled=false'))), [`${TASK}: overrides entry 1: Only an optional step can be turned on or off.`]);

  const settingsText = differences('careful', 'steps: {reader: {skills: [tdd], findings: comments, model: sonnet}}');
  await writeFile(join(root, DEMO_FILE), settingsText);
  const patched = (await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers)).workflow;
  assert.deepEqual([stepOf(patched, 'reader').skills, stepOf(patched, 'reader').model, patched.transitions!.some(({ id }) => id === edge.id)], [['tdd'], 'sonnet', false]);

  const absent = 'Skill 1 is not installed (sf skills lists the installed ones).';
  const wrongSettings = settingsText.replace('tdd', 'absent');
  await writeFile(join(root, DEMO_FILE), wrongSettings);
  assert.deepEqual(await failure(() => loadChosen(root)), [`${DEMO_FILE}:${at(wrongSettings, 'skills')}: steps.reader.skills: ${absent}`]);
  // The settings name an installed one over it, and the file is refused all the same.
  await writeFile(join(root, DEMO_FILE), settingsText);
  const wrong = careful.replace('code-review', 'absent');
  await writeFile(join(root, CAREFUL_FILE), wrong);
  for (const task of [CAREFUL, undefined]) {
    assert.deepEqual(await failure(() => loadWorkflow('demo', root, task, undefined, undefined, lookMembers)), [`${CAREFUL_FILE}:${at(wrong, 'skills')}: insert_after.0.step.skills: ${absent}`]);
  }
});

test('an own file of differences extends an installed template or the shared settings: its own name, another own file, also one with a template\'s name, an unknown name and shared settings that are not there are refused at extends', async (t) => {
  t.after(await secondTemplate('second'));
  const ONLY = 'Extend an installed template, shared or default.';
  const refusedAs = async (files: Record<string, string>, message: string, task = CAREFUL): Promise<void> => {
    const root = await worldOf(files);
    assert.deepEqual(await failure(() => loadChosen(root, task)), [`workflows/demo/${task.workflow}.yaml:2:1: extends: ${message}`]);
  };
  await refusedAs({ 'demo/careful.yaml': differences('careful') }, ONLY);
  await refusedAs({ 'demo/careful.yaml': differences('quick-look'), 'demo/quick-look.yaml': LOOK }, ONLY);
  // The other file is not read, so its own faults change nothing.
  await refusedAs({ 'demo/careful.yaml': differences('quick'), 'demo/quick.yaml': '{' }, ONLY);
  await refusedAs({ 'demo/careful.yaml': differences('nowhere') }, 'Unknown template.');
  await refusedAs({ 'demo/careful.yaml': differences('shared') }, `The shared settings file ${SHARED_FILE} does not exist.`);
  // The settings that extend the file do not hide it, and a file with the name of a template is one of the workspace.
  await refusedAs({ 'demo/careful.yaml': differences('careful'), 'demo.yaml': differences('careful') }, ONLY);
  await refusedAs({ 'demo/careful.yaml': differences('second'), 'demo/second.yaml': LOOK.replace('quick-look', 'second') }, ONLY);
  await refusedAs({ 'demo/second.yaml': differences('second') }, ONLY, chosenBy('workflow: second'));

  // Without such a file the name means the template, and the file over it keeps the template's ID.
  const root = await worldOf({ 'demo/careful.yaml': differences('second', 'steps: {implement: {model: own-model}}') });
  const loaded = await loadChosen(root);
  assert.deepEqual([loaded.id, loaded.workflow.id, stepOf(loaded.workflow, 'implement').model, loaded.layers()[0]!.label], ['careful', 'second', 'own-model', 'second.yaml']);
  // A file of the workspace with the template's name wins at a selection and changes the classic template.
  await writeFile(join(root, 'workflows', 'demo', 'second.yaml'), differences('classic'));
  await rm(join(root, CAREFUL_FILE));
  assert.deepEqual([(await loadChosen(root, chosenBy('workflow: second'))).template, (await loadChosen(root, chosenBy('workflow: second'))).workflow.id], ['workflows/demo/second.yaml', 'classic']);

  // Another own file that is not there may be looked for only: a link in its place counts, and nothing follows it.
  const linked = await worldOf({ 'demo/careful.yaml': differences('second') });
  await symlink(join(linked, 'nowhere'), join(linked, 'workflows', 'demo', 'second.yaml'));
  assert.deepEqual(await failure(() => loadChosen(linked)), [`${CAREFUL_FILE}:2:1: extends: ${ONLY}`]);
});

test('an own file of differences changes the job alone: planning and landing, their stages and a step beside the plan check are refused where the file names them; a file with id or flow is a complete definition and takes no extends', async () => {
  const [PLANNED, LANDED] = ['Set planning in the workspace settings file.', 'Set landing in the workspace settings file.'];
  const shared = differences('classic', ...insertOf('task_check', 'id: plan_words, executor: claude, action: skill, skills: [tdd]'));
  const step = (id: string): string => `step: {id: ${id}, executor: claude, action: skill, skills: [tdd]}`;
  const cases: ReadonlyArray<readonly [text: string, ...told: string[]]> = [
    [differences('shared', 'planning: {approval: {mode: required}}', 'landing: {stages: []}'), `3:1: planning: ${PLANNED}`, `4:1: landing: ${LANDED}`],
    [differences('shared', 'insert_after:', ...['task_check', 'approval', 'plan_words', 'merge', 'archive', 'nowhere'].flatMap((after, index) => [`  - after: ${after}`, `    ${step(`s${index}`)}`])),
      ...['task_check', 'approval', 'plan_words'].map((_after, index) => `${4 + 2 * index}:5: insert_after.${index}.after: ${PLANNED}`), ...['merge', 'archive'].map((_after, index) => `${10 + 2 * index}:5: insert_after.${index + 3}.after: ${LANDED}`), '14:5: insert_after.5.after: Unknown step.'],
    [differences('shared', 'steps: {plan_words: {model: m}, nowhere: {model: m}}'), `3:9: steps.plan_words: ${PLANNED}`, '3:33: steps.nowhere: Unknown template step.'],
    [differences('shared', 'description: Mine', 'transitions: []', 'steps: {implement: {effort: 7}}'), '3:1: description: Unknown field.', '4:1: transitions: Unknown field.', '5:21: steps.implement.effort: Expected string.'],
    ['schema_version: 1\nsteps: {}\n', '1:1: extends: Required field is missing.'],
    [`${LOOK.replace('quick-look', 'careful')}extends: classic\n`, '9:1: extends: Remove extends. This file defines the whole workflow.'],
    [differences('shared', 'id: careful'), '1:1: flow: Required field is missing.', '2:1: extends: Remove extends. This file defines the whole workflow.'],
  ];
  for (const [text, ...told] of cases) {
    const root = await worldOf({ '_shared.yaml': shared, 'demo/careful.yaml': text });
    assert.deepEqual(await failure(() => loadChosen(root)), told.map((line) => `${CAREFUL_FILE}:${line}`), text);
  }
  // The settings over the file may change all of it, and only they reach the plan's step.
  const root = await worldOf({ '_shared.yaml': shared, 'demo/careful.yaml': differences('shared'), 'demo.yaml': differences('careful', 'steps: {plan_words: {model: sonnet}}', ...insertOf('task_check', 'id: plan_more, executor: claude, action: skill, skills: [tdd]')) });
  const { workflow } = await loadWorkflow('demo', root);
  assert.deepEqual(workflow.planning!.steps!.map(({ id, model }) => [id, model]), [['plan_words', 'sonnet'], ['plan_more', undefined]]);
});

test('an own file of differences: a fault of a lower file is refused there, also where a later one repairs it; the quality floor and the reviewers name the file; the order is asked of the finished workflow alone', async () => {
  const offReviews = ['steps:', '  claude_review: {enabled: false}', '  codex_gate: {enabled: false}'];
  const REVIEW = '(root): Every route to a delivery step must run a review; one does not.';
  const claimed = async (files: Record<string, string>, ...lines: string[]): Promise<string[]> => {
    const root = await worldOf(files);
    return failure(() => claimText(root, BOTH, ...lines));
  };
  const effort = differences('classic', 'steps: {implement: {effort: turbo}}');
  assert.deepEqual(await claimed({ 'demo/careful.yaml': effort, 'demo.yaml': differences('careful', 'steps: {implement: {effort: high}}') }), await claimed({ 'demo/careful.yaml': effort }, 'workflow: careful'));
  assert.match((await claimed({ 'demo/careful.yaml': effort }, 'workflow: careful'))[0]!, new RegExp(`^${CAREFUL_FILE}:${at(effort, 'effort')}: steps\\.implement\\.effort: `));
  const back = 'steps: {codex_gate: {enabled: true}}';
  assert.deepEqual(await claimed({ '_shared.yaml': differences('classic', ...offReviews), 'demo/careful.yaml': differences('shared', back) }, 'workflow: careful'), [`${SHARED_FILE}: ${REVIEW}`]);
  assert.deepEqual(await claimed({ 'demo/careful.yaml': differences('classic', ...offReviews), 'demo.yaml': differences('careful', back) }), [`${CAREFUL_FILE}: ${REVIEW}`]);
  assert.deepEqual(await claimed({ 'demo/careful.yaml': differences('classic', ...offReviews) }, 'workflow: careful'), [
    `${CAREFUL_FILE}: steps.claude_review.enabled: No review is left: the Claude review is off here, and the Codex gate is off too (${CAREFUL_FILE}: steps.codex_gate.enabled). The last review does not replace them.`,
  ]);
  const ownCheck = differences('classic', 'bindings: {commands: {own: {shell: make check}}}', 'steps: {tests: {command: own}}');
  assert.deepEqual(await claimed({ 'demo/careful.yaml': ownCheck }, 'workflow: careful'), [`${CAREFUL_FILE}: (root): ${NO_CHECK}`]);
  // A later file that breaks what a lower one wrote is the one that is named.
  const reader = differences('classic', ...insertOf('implement', 'id: reader, executor: claude, action: skill, skills: [tdd]'));
  const none = differences('careful', 'bindings: {actions: {skill: {executor: claude, handler: tests}}}');
  for (const line of await claimed({ 'demo/careful.yaml': reader, 'demo.yaml': none })) {
    assert.ok(line.startsWith(`${DEMO_FILE}:3:`), line);
  }

  const reading = differences('classic', ...insertOf('clean', 'id: proofread, executor: claude, action: claude_review'));
  assert.deepEqual(await claimed({ 'demo/careful.yaml': reading }, 'workflow: careful'), [`${CAREFUL_FILE}:${at(reading, 'action')}: ${NO_READING}`]);
  const repaired = await worldOf({ 'demo/careful.yaml': reading, 'demo.yaml': differences('careful', 'steps: {proofread: {action: simplify}}') });
  assert.equal(parseSnapshot(await claimText(repaired, BOTH), 'workflow').payload.template_id, 'classic');
});

test('sf workflow validate of own files of differences: the settings first and the default once, each file alone without planning and landing; only the steps of the file and of the settings over it are warned of', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const skill = (id: string, more = ''): string => `id: ${id}, executor: claude, action: skill, skills: [tdd]${more}`;
  const careful = differences('classic', ...insertOf('implement', skill('reader')));
  await putOwn(root, careful, 'careful');
  await putOwn(root, LOOK);
  const warning = (where: string): string => `warning: ${where}: ${PAUSE_WORDS}`;
  const ofCareful = warning(`${CAREFUL_FILE}:5:5: insert_after.0.step`);
  const ofLook = ['7:7: flow.children.0', '8:7: flow.children.1'].map((where) => warning(`${LOOK_FILE}:${where}`));
  const all = validate();
  // A file over the template prints the template's ID, because that is what the engine knows it by.
  assert.deepEqual([all.status, all.ids, all.lines], [0, ['classic', 'classic', 'quick-look'], [ofCareful, ...ofLook]]);
  const one = validate('careful');
  assert.deepEqual([one.status, one.lines, one.stdout], [0, [ofCareful], all.stdout.split('---\n')[1]]);
  assert.deepEqual(parseYaml(one.stdout), parseYaml(workflowYaml((await loadChosen(root)).workflow)));
  assert.ok(!/^(?:planning|landing):/m.test(one.stdout));

  // The default over the shared settings: a step that those insert is none of the file's, and one that is off gives none.
  const settingsText = differences('careful', 'steps: {reader: {enabled: false}}', 'bindings: {commands: {go: {shell: ./go.sh}}}');
  await writeFile(join(root, SHARED_FILE), differences('classic', ...insertOf('implement', skill('shared_reader'))));
  await putOwn(root, differences('shared', 'steps: {shared_reader: {model: sonnet}}'), 'careful');
  await writeFile(join(root, DEMO_FILE), differences('careful'));
  const inherited = validate();
  assert.deepEqual([inherited.status, inherited.ids, inherited.lines], [0, ['classic', 'quick-look'], ofLook]);
  await rm(join(root, SHARED_FILE));
  await putOwn(root, careful.replace('skills: [tdd]', 'skills: [tdd], optional: true'), 'careful');
  await writeFile(join(root, DEMO_FILE), settingsText);
  assert.deepEqual([validate('careful').status, validate('careful').lines], [0, []]);

  // One that the settings insert over the file is named in the settings.
  await putOwn(root, differences('classic'), 'careful');
  await writeFile(join(root, DEMO_FILE), differences('careful', 'planning: {approval: {mode: required}}', ...insertOf('implement', skill('late'))));
  const late = validate();
  assert.deepEqual([late.status, late.ids, late.lines], [0, ['classic', 'quick-look'], [warning(`${DEMO_FILE}:6:5: insert_after.0.step`), ...ofLook]]);
  const [document] = late.stdout.split('---\n').map((text) => parseYaml(text) as Record<string, unknown>);
  const { planning, landing, ...job } = document!;
  assert.ok(planning !== undefined && landing !== undefined);
  assert.deepEqual(parseYaml(validate('careful').stdout), job);

  // An own complete definition keeps its warnings when settings that a claim refuses extend a file of differences.
  await putOwn(root, careful, 'careful');
  await writeFile(join(root, DEMO_FILE), differences('careful', 'steps:', '  claude_review: {enabled: false}', '  codex_gate: {enabled: false}'));
  const refused = validate();
  assert.deepEqual([refused.status, refused.stdout, refused.lines.slice(1)], [1, '', [ofCareful, ...ofLook]]);
  assert.match(refused.lines[0]!, /^workflows\/demo\.yaml: steps\.claude_review\.enabled: No review is left/);
});

test('sf workflow validate of own files of differences asks for the rounds of the settings\' plan revision, for the default and for another file, and once for all; a complete definition and a claim do not', async () => {
  const revision = 'planning: {plan_revision: {enabled: true}}';
  const { root, validate } = await ownWorld(differences('careful', revision));
  const missing = `${DEMO_FILE}:3:12: planning.plan_revision.rounds: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.`;
  await putOwn(root, differences('classic'), 'careful');
  await putOwn(root, differences('classic', 'steps: {implement: {model: sonnet}}'), 'other');
  await putOwn(root, LOOK);
  for (const id of ['careful', 'other', undefined]) {
    const { status, stdout, lines } = validate(id);
    assert.deepEqual([status, stdout, lines.filter((line) => !line.startsWith('warning: '))], [1, '', [missing]], id);
  }
  assert.equal(validate('quick-look').status, 0);
  await claimText(root, BOTH, 'workflow: careful');
  await writeFile(join(root, 'workspaces.json'), JSON.stringify({ workspaces: { demo: { read_checkout: '/nonexistent', plan_revision: { rounds: 2 } } } }));
  assert.deepEqual([validate('careful').status, validate('other').status, validate().status], [0, 0, 0]);
});

// ---------- An own file that starts from the workspace's default (extends: default) ----------

const QUICK_FILE = 'workflows/demo/quick.yaml';
const QUICK = chosenBy('workflow: quick');
const readerStep = (id: string, more = ''): string => `id: ${id}, executor: claude, action: skill, skills: [tdd]${more}`;
// What a step says in one field, and the file that says it.
const saysAt = (loaded: BuiltWorkflow, id: string, field: keyof Step): unknown[] => {
  const { node, path } = place(loaded.workflow.flow).find((placed) => placed.node.id === id)!;
  return [(node as Step)[field], loaded.setIn([...path, field])];
};
const SETTINGS_LINES = ['limits: {review_max_turns: 25, implementer_turn_limit_continues: 3}', 'steps:', '  implement: {model: settings-model, effort: high}', '  fix: {effort: medium}', ...insertOf('implement', readerStep('reader'))];
const QUICK_TEXT = differences('default', 'limits: {implementer_turn_limit_continues: 5}', 'steps:', '  implement: {effort: low}', '  reader: {skills: [code-review]}', '  fix: {model: quick-fix}');

test('an own file over the default: it gets the limits, the own step and the values of the settings, then its differences, then those of the Task; each value, limit and layer has the file that wrote it, also over the shared settings and over an own file of differences', async () => {
  const shared = differences('classic', 'limits: {review_max_turns: 20, stalled_gate_rounds: 4}', 'steps:', '  implement: {model: shared-model}', '  last_review: {model: shared-last}');
  const cases: ReadonlyArray<readonly [Record<string, string>, ReadonlyArray<readonly [string, string]>, string | undefined]> = [
    [{ 'demo.yaml': differences('classic', ...SETTINGS_LINES) }, [['template', 'classic.yaml'], ['overlay', DEMO_FILE]], undefined],
    [{ 'demo.yaml': differences('shared', ...SETTINGS_LINES), '_shared.yaml': shared }, [['template', 'classic.yaml'], ['shared', SHARED_FILE], ['overlay', DEMO_FILE]], SHARED_FILE],
    [{ 'demo.yaml': differences('careful', ...SETTINGS_LINES), '_shared.yaml': shared, 'demo/careful.yaml': differences('shared', 'limits: {tool_stall_minutes: 8}', 'steps: {last_review: {model: own-last}}') },
      [['template', 'classic.yaml'], ['shared', SHARED_FILE], ['own', CAREFUL_FILE], ['overlay', DEMO_FILE]], CAREFUL_FILE],
  ];
  for (const [files, under, last] of cases) {
    const root = await worldOf({ ...files, 'demo/quick.yaml': QUICK_TEXT });
    const plain = await loadChosen(root, QUICK);
    const named = await loadChosen(root, chosenBy('workflow: quick', 'overrides: implement:effort=max, fix:model=task-fix'));
    for (const loaded of [plain, named]) {
      const { workflow } = loaded;
      assert.deepEqual([loaded.id, workflow.id, loaded.template, loaded.own, loaded.complete, loaded.shared, loaded.overlay, loaded.extended], ['quick', 'classic', QUICK_FILE, true, undefined, under.some(([layer]) => layer === 'shared') ? SHARED_FILE : undefined, DEMO_FILE, undefined]);
      assert.deepEqual([workflow.planning, workflow.landing, workflow.flow.children.slice(0, 3).map(({ id }) => id)], [undefined, undefined, ['implement', 'reader', 'fix']]);
      assert.deepEqual(saysAt(loaded, 'implement', 'model'), ['settings-model', DEMO_FILE]);
      assert.deepEqual([saysAt(loaded, 'reader', 'skills'), saysAt(loaded, 'reader', 'action'), saysAt(loaded, 'fix', 'effort')], [[['code-review'], QUICK_FILE], ['skill', DEMO_FILE], ['medium', DEMO_FILE]]);
      assert.deepEqual([saysAt(loaded, 'implement', 'effort'), saysAt(loaded, 'fix', 'model')], loaded === named ? [['max', TASK], ['task-fix', TASK]] : [['low', QUICK_FILE], ['quick-fix', QUICK_FILE]]);
      assert.equal(saysAt(loaded, 'last_review', 'model')[1], last ?? 'classic.yaml');
      const { review_max_turns: turns, implementer_turn_limit_continues: continues } = workflow.limits;
      assert.deepEqual([turns, loaded.setIn(['limits', 'review_max_turns']), continues, loaded.setIn(['limits', 'implementer_turn_limit_continues'])], [25, DEMO_FILE, 5, QUICK_FILE]);
      assert.deepEqual([...new Set(loaded.overlayLimits)].toSorted(), ['implementer_turn_limit_continues', 'review_max_turns', ...(last === CAREFUL_FILE ? ['tool_stall_minutes'] : [])]);
    }
    // A limit of the shared settings alone is still theirs.
    if (last !== undefined) {
      assert.deepEqual([plain.workflow.limits.stalled_gate_rounds, plain.setIn(['limits', 'stalled_gate_rounds'])], [4, SHARED_FILE]);
      const sources = Object.fromEntries(claimLimits(plain, plain.workflow.limits, await limitConfig({ SF_TURN_LIMIT_CONTINUES: '9' })).map(({ field, source }) => [field, source]));
      assert.deepEqual([sources.stalled_gate_rounds, sources.review_max_turns, sources.implementer_turn_limit_continues], ['shared', 'overlay', 'overlay']);
    }
    assert.deepEqual(named.layers().map(({ layer, label }) => [layer, label]), [...under, ['over_default', QUICK_FILE], ['task', TASK]]);
    assert.deepEqual(named.layers().map(({ workflow }) => stepOf(workflow, 'implement').effort ?? null).slice(-3), ['high', 'low', 'max']);
    assert.ok(named.layers().every(({ workflow }) => !Object.hasOwn(workflow, 'planning') && !Object.hasOwn(workflow, 'landing')));
    // The default itself stays without these differences.
    const home = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
    assert.deepEqual([stepOf(home.workflow, 'implement').effort, home.workflow.planning !== undefined, home.template], ['high', true, last === CAREFUL_FILE ? CAREFUL_FILE : 'classic.yaml']);
  }
});

test('an own file over the default without a settings file: over Classic, and over the shared settings and their template while those exist', async () => {
  const root = await worldOf({ 'demo/quick.yaml': differences('default', 'steps: {implement: {effort: low}}') });
  const plain = await loadChosen(root, QUICK);
  const like = await loadChosen(await worldOf({ 'demo/quick.yaml': differences('classic', 'steps: {implement: {effort: low}}') }), QUICK);
  assert.deepEqual([plain.workflow, plain.id, plain.template, plain.shared, plain.overlay, plain.complete], [like.workflow, 'quick', QUICK_FILE, undefined, undefined, undefined]);
  assert.deepEqual(plain.layers().map(({ layer }) => layer), ['template', 'over_default']);
  const tasked = await loadChosen(root, chosenBy('workflow: quick', 'overrides: implement:model=task-model'));
  assert.deepEqual([saysAt(tasked, 'implement', 'model'), saysAt(tasked, 'implement', 'effort')], [['task-model', TASK], ['low', QUICK_FILE]]);
  await writeFile(join(root, SHARED_FILE), differences('classic', 'limits: {review_max_turns: 20}', 'steps: {implement: {model: shared-model, effort: high}}', ...insertOf('implement', readerStep('reader'))));
  const over = await loadChosen(root, chosenBy('workflow: quick', 'overrides: fix:model=task-fix'));
  assert.deepEqual([saysAt(over, 'reader', 'action'), saysAt(over, 'fix', 'model')], [['skill', SHARED_FILE], ['task-fix', TASK]]);
  assert.deepEqual([saysAt(over, 'implement', 'model'), saysAt(over, 'implement', 'effort'), over.workflow.limits.review_max_turns, over.shared], [['shared-model', SHARED_FILE], ['low', QUICK_FILE], 20, SHARED_FILE]);
  assert.deepEqual(over.layers().map(({ layer }) => layer), ['template', 'shared', 'over_default', 'task']);
  await writeFile(join(root, SHARED_FILE), differences('nowhere'));
  assert.deepEqual(await failure(() => loadChosen(root, QUICK)), [`${SHARED_FILE}:2:1: extends: Unknown template.`]);
});

// What the page of the workflow quick says of a step's values: each with the kind of file that set it.
const PAGE_CONFIG = { ...VIEW_CONFIG, maxTurns: 40, sources: { ...settingSources({}), SF_MAX_TURNS: 'environment' as const } };
type Shown = Extract<WorkflowViewSelection, { state: 'ok' }>;
function pageOf(loaded: BuiltWorkflow): Shown {
  const view = projectWorkflowFile('demo', loaded, ENTRY, PAGE_CONFIG);
  return view.state === 'ok' ? view : assert.fail('no view');
}
function kindsOf({ nodes }: Shown, id: string): Record<string, unknown> {
  const step = nodes.find((node) => node.type === 'step' && node.id === id);
  assert.ok(step?.type === 'step', id);
  const { model, model_in, effort, effort_in, skills, skills_in, enabled, enabled_in, findings, findings_in, added_in } = step;
  return { model: [model, model_in], effort: [effort, effort_in], skills: [skills, skills_in], enabled: [enabled, enabled_in], findings: [findings, findings_in], added_in };
}

test('the page of an own file of differences gives each value the kind of its file: this one, the settings, the own file under them and the shared settings; so do a limit and a review rule; the settings under it keep their two kinds', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', 'limits: {stalled_gate_rounds: 4, implementer_turn_limit_continues: 2}', 'reviews: {sensitive_paths: ["shared/**"]}', 'steps:', '  implement: {model: shared-model, effort: high}', '  fix: {model: shared-fix}',
      ...insertOf('implement', readerStep('reader', ', model: shared-model, effort: low, optional: true'))),
    'demo/careful.yaml': differences('shared', 'limits: {tool_stall_minutes: 8, implementer_turn_limit_continues: 3, review_max_turns: 30}', 'reviews: {gate_level: full, gate_full_paths: ["careful/**"]}', 'steps:', '  reader: {effort: medium, skills: [code-review]}', '  fix: {effort: medium}'),
    'demo.yaml': differences('careful', 'limits: {review_max_turns: 25}', 'planning: {task_check: {executor: claude, claude: {skills: [tdd]}}}', 'steps:', '  reader: {skills: [tdd], enabled: false}', '  fix: {model: settings-fix}'),
    'demo/quick.yaml': differences('default', 'limits: {implementer_turn_limit_continues: 5}', 'reviews: {claude_review: always, gate_full_paths: ["quick/**"]}', 'steps:', '  reader: {enabled: true}', '  implement: {model: null, effort: high}', '  fix: {effort: null}', '  last_review: {skills: []}'),
  });
  const loaded = await loadChosen(root, QUICK);
  const page = pageOf(loaded);
  assert.deepEqual([page.differences, page.base_id, page.own_file, page.planning], [true, 'careful', QUICK_FILE, null]);
  // One step with a value of each of the four files, and one that no file wrote.
  assert.deepEqual(kindsOf(page, 'reader'), { model: ['shared-model', 'shared'], effort: ['medium', 'base'], skills: [['tdd'], 'overlay'], enabled: [true, 'own'], findings: ['fix', null], added_in: 'shared' });
  // The value that the file repeats is its own. One that it sets to null has no file, whoever set it below.
  const { model, effort } = kindsOf(page, 'implement');
  assert.deepEqual([model, effort], [[null, null], ['high', 'own']]);
  const fix = kindsOf(page, 'fix');
  assert.deepEqual([fix.model, fix.effort], [['settings-fix', 'overlay'], [null, null]]);
  assert.deepEqual(kindsOf(page, 'last_review').skills, [[], 'own']);
  const from = ({ job_limits: limits, job_reviews: reviews }: Shown): unknown[] => [
    Object.fromEntries((['implementer_turn_limit_continues', 'tool_stall_minutes', 'review_max_turns', 'stalled_gate_rounds', 'implementer_max_turns', 'stalled_review_rounds'] as const).map((name) => [name, [limits[name].value, limits[name].from]])),
    Object.fromEntries(Object.entries(reviews).map(([name, rule]) => [name, rule.from])),
  ];
  assert.deepEqual(from(page), [
    { implementer_turn_limit_continues: [5, 'own'], tool_stall_minutes: [8, 'base'], review_max_turns: [25, 'overlay'], stalled_gate_rounds: [4, 'shared'], implementer_max_turns: [40, 'setting'], stalled_review_rounds: [3, 'default'] },
    { claude_review: 'own', gate_level: 'base', gate_full_paths: 'own', sensitive_paths: 'shared' },
  ]);

  // The settings of the workspace, whose default is that own file.
  const home = projectWorkflowView('demo', await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers), ENTRY, PAGE_CONFIG);
  assert.ok(!Object.hasOwn(home, 'differences') && !Object.hasOwn(home, 'base_id'));
  assert.deepEqual(kindsOf(home, 'reader'), { model: ['shared-model', 'shared'], effort: ['medium', null], skills: [['tdd'], 'overlay'], enabled: [false, 'overlay'], findings: ['fix', null], added_in: 'shared' });
  assert.deepEqual(from(home), [
    { implementer_turn_limit_continues: [3, 'overlay'], tool_stall_minutes: [8, 'overlay'], review_max_turns: [25, 'overlay'], stalled_gate_rounds: [4, 'shared'], implementer_max_turns: [40, 'setting'], stalled_review_rounds: [3, 'default'] },
    { claude_review: 'default', gate_level: 'default', gate_full_paths: 'default', sensitive_paths: 'shared' },
  ]);
  assert.deepEqual(home.choices!['steps.reader.enabled']!.below, { value: true, from: 'default', setting: null });
  assert.deepEqual(home.choices!['steps.reader.effort'], { agent: 'claude', own: false, below: { value: 'medium', from: 'default', setting: null } });
  // Their planning names the settings files alone, and the factory's lists as before.
  const check = home.planning!.stages.find(({ id }) => id === 'task_check')!;
  assert.deepEqual([check.policy!.executor, check.skills.map(({ agent, skills_in: file }) => [agent, file])], [{ value: 'claude', from: 'overlay', setting: null }, [['claude', 'overlay'], ['codex', null]]]);
  assert.deepEqual(home.planning!.stages.find(({ id }) => id === 'planner_session')!.skills.map(({ skills_in: file }) => file), [null, null]);

  // Its own page, asked for by name, has no file under the settings.
  for (const base of ['shared', 'classic']) {
    await putOwn(root, differences(base, 'limits: {implementer_turn_limit_continues: 6}', 'steps: {implement: {effort: low}}'), 'quick');
    const alone = pageOf(await loadChosen(root, QUICK));
    assert.deepEqual([alone.differences, Object.hasOwn(alone, 'base_id'), alone.job_limits.implementer_turn_limit_continues.from, alone.job_limits.stalled_gate_rounds.from], [true, false, 'own', base === 'shared' ? 'shared' : 'default']);
    const step = kindsOf(alone, 'implement');
    assert.deepEqual([step.model, step.effort], [base === 'shared' ? ['shared-model', 'shared'] : [null, null], ['low', 'own']]);
  }
});

test('the page of an own file over settings that extend a complete own file: a value that this one wrote is of the file under the settings, one that the factory filled into it is of no file; a complete definition and a template have no such kinds', async () => {
  const complete = `schema_version: 1
id: quick-look
limits: {review_max_turns: 12, tool_stall_minutes: 8}
flow:
  id: readers
  kind: sequential
  children:
    - {id: first, action: skill, skills: [tdd], effort: high}
    - {id: judge, action: skill, skills: [tdd], findings: fail}
`;
  const root = await worldOf({
    'demo/quick-look.yaml': complete, 'demo.yaml': differences('quick-look', 'steps: {judge: {effort: medium}}'),
    'demo/quick.yaml': differences('default', 'limits: {review_max_turns: 9}', 'steps: {first: {model: opus}}', ...insertOf('first', readerStep('second', ', effort: low'))),
  });
  const loaded = await loadChosen(root, QUICK);
  const page = pageOf(loaded);
  assert.deepEqual([loaded.complete, page.differences, page.base_id, loaded.base?.id, loaded.base?.label], [true, true, 'quick-look', 'quick-look', LOOK_FILE]);
  assert.deepEqual(kindsOf(page, 'first'), { model: ['opus', 'own'], effort: ['high', 'base'], skills: [['tdd'], 'base'], enabled: [true, null], findings: ['comments', null], added_in: null });
  assert.deepEqual(kindsOf(page, 'second'), { model: [null, null], effort: ['low', 'own'], skills: [['tdd'], 'own'], enabled: [true, null], findings: ['comments', null], added_in: null });
  assert.deepEqual([kindsOf(page, 'judge').findings, kindsOf(page, 'judge').effort], [['fail', 'base'], ['medium', 'overlay']]);
  assert.deepEqual([page.job_limits.review_max_turns.from, page.job_limits.tool_stall_minutes.from, page.job_limits.stalled_review_rounds.from], ['own', 'base', 'default']);
  // The executor of a step that names none comes from the factory, although its label is the file's. The
  // steps after an insert stand elsewhere than in the file.
  const { path } = place(loaded.workflow.flow).find(({ node }) => node.id === 'judge')!;
  assert.deepEqual([loaded.setIn([...path, 'executor']), loaded.base!.wrote([...path, 'executor']), loaded.base!.wrote([...path, 'findings']), loaded.base!.wrote([...path, 'effort'])], [LOOK_FILE, false, true, false]);

  await writeFile(join(root, DEMO_FILE), differences('classic'));
  for (const id of ['quick-look', 'classic']) {
    const alone = pageOf(await loadChosen(root, chosenBy(`workflow: ${id}`)));
    assert.ok(!Object.hasOwn(alone, 'differences') && !Object.hasOwn(alone, 'base_id'), id);
    assert.ok(alone.nodes.every((node) => node.type !== 'step' || [node.model_in, node.effort_in, node.skills_in, node.enabled_in, node.findings_in, node.added_in].every((file) => file === null)), id);
  }
});

test('an own file over a default that is a complete definition: it changes those steps and has the rules of one, so a claim asks for no reviewer; its own step stands where the file says', async () => {
  const text = differences('default', 'limits: {review_max_turns: 9}', 'steps: {first: {model: opus}}', ...insertOf('second', 'id: third, executor: claude, action: skill, skills: [tdd]'));
  const root = await worldOf({ 'demo/quick-look.yaml': LOOK.concat('limits: {cost_usd: 3, review_max_turns: 12}\n'), 'demo.yaml': differences('quick-look', 'steps: {first: {model: sonnet, effort: high}}'), 'demo/quick.yaml': text });
  const loaded = await loadChosen(root, QUICK);
  assert.deepEqual([loaded.id, loaded.workflow.id, loaded.template, loaded.own, loaded.complete, loaded.workflow.planning], ['quick', 'quick-look', QUICK_FILE, true, true, undefined]);
  assert.deepEqual([saysAt(loaded, 'first', 'model'), saysAt(loaded, 'first', 'effort'), saysAt(loaded, 'first', 'action'), saysAt(loaded, 'third', 'action')], [['opus', QUICK_FILE], ['high', DEMO_FILE], ['skill', LOOK_FILE], ['skill', QUICK_FILE]]);
  assert.deepEqual([loaded.workflow.limits.cost_usd, loaded.workflow.limits.review_max_turns, loaded.workflow.flow.children.map(({ id }) => id)], [3, 9, ['first', 'second', 'third']]);
  // The limit and the step of the settings under it, and the Task's own value over it.
  const settings = differences('quick-look', 'limits: {tool_stall_minutes: 8}', 'steps: {first: {model: sonnet, effort: high}}', ...insertOf('first', readerStep('late')));
  await writeFile(join(root, DEMO_FILE), settings);
  await writeFile(join(root, QUICK_FILE), text.replace('{first: {model: opus}}', '{first: {model: opus}, late: {effort: low}}'));
  const named = await loadChosen(root, chosenBy('workflow: quick', 'overrides: first:model=haiku'));
  assert.deepEqual([saysAt(named, 'late', 'action'), saysAt(named, 'late', 'effort'), saysAt(named, 'first', 'model')], [['skill', DEMO_FILE], ['low', QUICK_FILE], ['haiku', TASK]]);
  assert.deepEqual([named.workflow.limits.tool_stall_minutes, named.setIn(['limits', 'tool_stall_minutes']), named.workflow.flow.children.map(({ id }) => id)], [8, DEMO_FILE, ['first', 'late', 'second', 'third']]);
  // A change of what a lower file's step does is told at the change, also beside an insert that is right.
  for (const id of ['late', 'first']) {
    const turned = differences('default', `steps: {${id}: {executor: command, action: run, command: make}}`, ...insertOf('first', readerStep('extra')));
    await writeFile(join(root, QUICK_FILE), turned);
    const told = await failure(() => loadChosen(root, QUICK));
    assert.ok(told.includes(`${QUICK_FILE}:${at(turned, 'action: run')}: steps.${id}.action: Remove skills. A step with the action run takes none.`), told.join('\n'));
    assert.ok(told.every((line) => line.includes(`: steps.${id}.`)), told.join('\n'));
  }
  await writeFile(join(root, DEMO_FILE), differences('quick-look'));
  await writeFile(join(root, QUICK_FILE), text);
  const { payload } = parseSnapshot(await claimText(root, await limitConfig({}), 'workflow: quick'), 'workflow');
  assert.deepEqual([payload.template_id,stepOf(payload.workflow, 'first').model, payload.workflow.limits.review_max_turns], ['quick-look', 'opus', 9]);
  // The rules of a complete definition: a step that writes a Fix has no place, told at this file's line.
  const wrong = text.replace('skills: [tdd]', 'findings: fix, skills: [tdd]');
  await writeFile(join(root, QUICK_FILE), wrong);
  assert.deepEqual(await failure(() => loadChosen(root, QUICK)), [`${QUICK_FILE}:${at(wrong, 'findings')}: insert_after.0.step.findings: Use findings: comments or findings: fail. This workflow has no Fix step.`]);
});

test('an own file over the default: what the merged workflow does not allow is refused at its line in this file, a fault of the settings at theirs; a skill that is not installed too', async () => {
  const settingsText = differences('shared', 'steps: {implement: {effort: high}}', ...insertOf('implement', readerStep('reader')), '  - after: task_check', `    step: {${readerStep('plan_words')}}`,
    '  - after: merge', '    step: {id: tell_team, executor: builtin, action: message, to: SF_TEAM_SECRET, text: Merged}');
  const root = await worldOf({ '_shared.yaml': differences('classic'), 'demo.yaml': settingsText });
  const [PLANNED, LANDED] = ['Set planning in the workspace settings file.', 'Set landing in the workspace settings file.'];
  const cases: ReadonlyArray<readonly [text: string, ...told: Array<readonly [needle: string, line: string]>]> = [
    [differences('default', 'steps: {implement: {effort: turbo}}'), ['effort', 'steps.implement.effort: Effort must be one of low, medium, high, xhigh, max.']],
    [differences('default', 'steps: {reader: {skills: [absent]}}'), ['skills', 'steps.reader.skills: Skill 1 is not installed (sf skills lists the installed ones).']],
    [differences('default', 'steps: {reader: {enabled: false}}'), ['enabled', 'steps.reader.enabled: Only an optional step can be disabled.']],
    // Behind the settings' own step, elsewhere, and with an ID that the end has.
    [differences('default', ...insertOf('reader', readerStep('mine'))), ['after: reader', 'insert_after.0.after: Add another step with insert_after and after: implement.']],
    [differences('default', ...insertOf('clean', readerStep('tell_team', ', findings: comments'))), ['action', `insert_after.0.step.action: ${ONE_ROW}`], ['id: tell_team', 'insert_after.0.step.id: Duplicate node ID.']],
    [differences('default', 'steps: {plan_words: {model: m}, nowhere: {model: m}}'), ['plan_words', `steps.plan_words: ${PLANNED}`], ['nowhere', 'steps.nowhere: Unknown template step.']],
    [differences('default', ...insertOf('plan_words', readerStep('mine'))), ['after: plan', `insert_after.0.after: ${PLANNED}`]],
    [differences('default', ...insertOf('merge', readerStep('mine'))), ['after: merge', `insert_after.0.after: ${LANDED}`]],
    [differences('default', 'planning: {approval: {mode: required}}', 'landing: {}'), ['planning', `planning: ${PLANNED}`], ['landing', `landing: ${LANDED}`]],
    [differences('default', 'limits: {}', 'description: Mine'), ['limits', 'limits.calibrated_budget: Required field is missing.'], ['description', 'description: Unknown field.']],
  ];
  for (const [text, ...told] of cases) {
    await writeFile(join(root, 'workflows', 'demo.yaml'), settingsText);
    await putOwn(root, text, 'quick');
    assert.deepEqual((await failure(() => loadChosen(root, QUICK))).toSorted(), told.map(([needle, line]) => `${QUICK_FILE}:${at(text, needle)}: ${line}`).toSorted(), text);
  }
  // A binding that breaks the settings' step is named at the binding.
  const bound = differences('default', 'bindings: {actions: {skill: {executor: claude, handler: tests}}}');
  await putOwn(root, bound, 'quick');
  for (const line of await failure(() => loadChosen(root, QUICK))) {
    assert.ok(line.startsWith(`${QUICK_FILE}:3:`), line);
  }
  // A Task that breaks a step of the settings under such a file is named itself.
  await putOwn(root, differences('default'), 'quick');
  assert.deepEqual(await failure(() => loadChosen(root, chosenBy('workflow: quick', 'overrides: implement:effort=turbo'))), [`${TASK}: overrides entry 1: Effort must be one of low, medium, high, xhigh, max.`]);
  // The settings are asked first, whatever the file repairs.
  const broken = differences('classic', 'steps: {implement: {effort: turbo}}');
  await writeFile(join(root, DEMO_FILE), broken);
  await putOwn(root, differences('default', 'steps: {implement: {effort: low}}'), 'quick');
  assert.deepEqual(await failure(() => loadChosen(root, QUICK)), [`${DEMO_FILE}:${at(broken, 'effort')}: steps.implement.effort: Effort must be one of low, medium, high, xhigh, max.`]);
  // The change of the settings that takes a step away leaves the file with a fault of its own.
  await writeFile(join(root, DEMO_FILE), differences('classic'));
  const patch = differences('default', 'steps: {reader: {model: opus}}');
  await putOwn(root, patch, 'quick');
  assert.deepEqual(await failure(() => loadChosen(root, QUICK)), [`${QUICK_FILE}:${at(patch, 'reader')}: steps.reader: Unknown template step.`]);
});

test('an own file over the default: a fault that shows at a value of the settings or of the default is told at the difference that causes it', async () => {
  const E2E_ONLY = 'Only an e2e command step runs a command with a baseline.';
  const TWIN_MODEL = 'Parallel steps of one handler take the same model.';
  const TWIN_SKILLS = 'Parallel steps of one handler take the same skills.';
  const baseline = differences('classic', 'bindings: {commands: {e2e: {setting: e2e_command, baseline: frozen_target}}}');
  const arbiter = differences('classic', 'bindings:', '  decisions:', '    caps: {category_handler: cap_reached, mode: arbiter, rule_version: v1, actions: {stop: stop, accept: accept}, arbitration: {actions: [accept], disputed_vendors: {claude: codex_gate, codex: claude_review}}}');
  const messenger = differences('classic', 'bindings:', '  executors: {post: {kind: builtin, handler: builtin}}', '  actions: {tell: {executor: post, handler: message}}', ...insertOf('merge', 'id: tell_team, executor: builtin, action: tell, to: SF_TEAM_SECRET, text: Merged'));
  const preview = differences('classic', 'bindings: {commands: {web: {shell: make web}}}', 'steps: {handover: {preview: {command: web, port: 4000}}}');
  const resumed = differences('classic', ...insertOf('implement', readerStep('reader', ', findings: comments')), '  - {after: reader, step: {id: polish, executor: claude, action: simplify}}', 'steps: {fix: {session: {resume: polish}}}');
  const cases: ReadonlyArray<readonly [settingsText: string, text: string, needle: string, line: string]> = [
    [baseline, differences('default', 'steps: {tests: {command: e2e}}'), 'command', `steps.tests.command: ${E2E_ONLY}`],
    [baseline, differences('default', 'steps: {e2e: {action: tests}}'), 'action', `steps.e2e.action: ${E2E_ONLY}`],
    [differences('classic', 'steps: {claude_review: {model: opus}}'), differences('default', 'steps: {codex_gate: {executor: claude, action: claude_review}}'), 'action', `steps.codex_gate.action: ${TWIN_MODEL}`],
    // The same where the other step of the two has the value that the settings gave.
    [differences('classic', 'steps: {codex_gate: {model: gpt-5}}'), differences('default', 'steps: {claude_review: {executor: codex, action: codex_gate}}'), 'action', `steps.claude_review.action: ${TWIN_MODEL}`],
    [differences('classic', 'steps: {codex_gate: {model: gpt-5}}'), differences('default', 'bindings: {actions: {claude_review: {executor: claude, handler: codex_gate}}}'), 'claude_review', `bindings.actions.claude_review: ${TWIN_MODEL}`],
    [differences('classic', 'steps: {codex_gate: {skills: [tdd]}}'), differences('default', 'steps: {claude_review: {executor: codex, action: codex_gate}}'), 'action', `steps.claude_review.action: ${TWIN_SKILLS}`],
    [differences('classic', 'steps: {claude_review: {skills: [tdd]}}'), differences('default', 'steps: {codex_gate: {executor: claude, action: claude_review}}'), 'action', `steps.codex_gate.action: ${TWIN_SKILLS}`],
    [preview, differences('default', 'bindings: {commands: {web: {setting: test_command}}}'), 'web', 'bindings.commands.web: The preview\'s command must be a shell command binding without credentials.'],
    [resumed, differences('default', 'steps: {reader: {findings: fix}}'), 'findings', 'steps.reader.findings: The resumed step does not run earlier on every path into this step.'],
    [arbiter, differences('default', 'bindings: {executors: {codex: {kind: agent, handler: claude}}}'), 'codex', 'bindings.executors.codex: Must name an agent action of codex, the other vendor.'],
    [messenger, differences('default', 'bindings: {executors: {post: {kind: command, handler: command}}}'), 'post', 'bindings.executors.post: The factory sends the message itself: write executor: builtin.'],
  ];
  const told: string[][] = [];
  for (const [settingsText, text] of cases) {
    const root = await worldOf({ 'demo.yaml': settingsText, 'demo/quick.yaml': differences('default') });
    await loadChosen(root, QUICK);
    await putOwn(root, text, 'quick');
    told.push(await failure(() => loadChosen(root, QUICK)));
  }
  assert.deepEqual(told, cases.map(([, text, needle, line]) => [`${QUICK_FILE}:${at(text, needle)}: ${line}`]));
  // The same for the command of a step in a default that is a complete definition.
  const launch = LOOK.concat('bindings: {commands: {launch: {setting: test_command}}}\n').replace('    - {id: first,', '    - {id: check, action: run, shell: make check}\n    - {id: first,');
  const text = differences('default', 'steps: {check: {command: launch}}');
  const root = await worldOf({ 'demo.yaml': differences('quick-look'), 'demo/quick-look.yaml': launch, 'demo/quick.yaml': text });
  assert.deepEqual(await failure(() => loadChosen(root, QUICK)), [`${QUICK_FILE}:${at(text, 'command')}: steps.check.command: ${PLAIN_WORDS}`]);
});

test('an own file over the default: the layers are checked in their order by a claim, and a floor or a reviewer that it takes away is told at it', async () => {
  const REVIEW = '(root): Every route to a delivery step must run a review; one does not.';
  const claims = async (settingsText: string, text: string): Promise<string[]> => {
    const root = await worldOf({ 'demo.yaml': settingsText, 'demo/quick.yaml': text });
    return failure(() => claimText(root, BOTH, 'workflow: quick'));
  };
  const off = (id: string): string => `steps: {${id}: {enabled: false}}`;
  assert.deepEqual(await claims(differences('classic', off('claude_review')), differences('default', off('codex_gate'))), [
    `${DEMO_FILE}: steps.claude_review.enabled: No review is left: the Claude review is off here, and the Codex gate is off too (${QUICK_FILE}: steps.codex_gate.enabled). The last review does not replace them.`,
  ]);
  const none = ['steps:', '  claude_review: {enabled: false}', '  codex_gate: {enabled: false}'];
  assert.deepEqual(await claims(differences('classic', ...none), differences('default', 'steps: {codex_gate: {enabled: true}}')), [`${DEMO_FILE}: ${REVIEW}`]);
  assert.deepEqual(await claims(differences('classic'), differences('default', 'bindings: {commands: {own: {shell: make check}}}', 'steps: {tests: {command: own}}')), [`${QUICK_FILE}: (root): ${NO_CHECK}`]);
});

test('the default cannot start from itself: settings that extend such a file are refused at its line for every Task, and so is the name default in a Task, in the settings and in the shared settings', async () => {
  const NOT_DEFAULT = `${CAREFUL_FILE}:2:1: extends: This file starts from the workspace's default, so it cannot be the default. Extend an installed template or shared.`;
  // Its other faults do not hide that one.
  for (const text of [differences('default'), differences('default', 'planning: {}', 'steps: {nowhere: {}}')]) {
    const root = await worldOf({ 'demo.yaml': differences('careful'), 'demo/careful.yaml': text, 'demo/quick.yaml': differences('default'), 'demo/quick-look.yaml': LOOK });
    for (const task of [undefined, CAREFUL, QUICK, chosenBy('workflow: quick-look'), chosenBy('workflow: classic')]) {
      assert.deepEqual(await failure(() => loadWorkflow('demo', root, task, undefined, undefined, lookMembers)), [NOT_DEFAULT], `${task?.workflow}`);
    }
    // The text of a check in place of the file, alone and with the settings.
    for (const alone of [true, false]) {
      assert.deepEqual(await failure(() => loadWorkflow('demo', root, CAREFUL, { own: { id: 'careful', text, alone } })), [NOT_DEFAULT]);
    }
  }
  const ONLY = 'Extend an installed template, shared or default.';
  const root = await worldOf({ 'demo/careful.yaml': differences('quick'), 'demo/quick.yaml': differences('default') });
  assert.deepEqual(await failure(() => loadChosen(root)), [`${CAREFUL_FILE}:2:1: extends: ${ONLY}`]);
  const noLine = `${TASK}: workflow: Leave this line out to run the workspace's default.`;
  const unknown = (file: string): string => `${file}:2:1: extends: Unknown template.`;
  // A file of that name from before is not read, whatever it says.
  for (const old of [undefined, LOOK.replace('quick-look', 'default'), differences('classic'), '{']) {
    const files: Record<string, string> = old === undefined ? {} : { 'demo/default.yaml': old };
    assert.deepEqual(await failure(async () => loadChosen(await worldOf(files), chosenBy('workflow: default'))), [noLine]);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await worldOf({ ...files, 'demo.yaml': differences('default') }))), [unknown(DEMO_FILE)]);
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await worldOf({ ...files, '_shared.yaml': differences('default') }))), [unknown(SHARED_FILE)]);
  }
});

test('a claim of a Task on a file over the default freezes the workflow: a later change of the default, of the settings or of the file reaches the next claim and not the snapshot that is there', async () => {
  const root = await worldOf({ 'demo.yaml': differences('classic', 'steps: {implement: {model: opus}}'), 'demo/careful.yaml': differences('classic', 'steps: {fix: {effort: max}}'), 'demo/quick.yaml': differences('default', 'steps: {implement: {effort: low}}') });
  const dir = join(root, 'job');
  await writeWorkflowSnapshot(dir, await claimText(root, BOTH, 'workflow: quick'));
  const frozen = await readWorkflowSnapshot(dir);
  const says = ({ workflow }: WorkflowSnapshotV1): unknown[] => [stepOf(workflow, 'implement').model, stepOf(workflow, 'implement').effort, stepOf(workflow, 'fix').effort];
  const before = says(frozen!);
  assert.deepEqual(before.slice(0, 2), ['opus', 'low']);
  const next = async (): Promise<unknown[]> => says(parseSnapshot(await claimText(root, BOTH, 'workflow: quick'), 'workflow').payload);
  await writeFile(join(root, DEMO_FILE), differences('careful', 'steps: {implement: {model: sonnet}}'));
  assert.deepEqual(await next(), ['sonnet', 'low', 'max']);
  await putOwn(root, differences('default', 'steps: {implement: {effort: medium}}'), 'quick');
  assert.deepEqual(await next(), ['sonnet', 'medium', 'max']);
  assert.deepEqual(await readWorkflowSnapshot(dir), frozen);
  assert.deepEqual(says((await readWorkflowSnapshot(dir))!), before);
});

test('buildWorkflow with the differences of a file over the default gives what the loader gives for a Task that names it', async () => {
  const settingsText = differences('classic', ...SETTINGS_LINES);
  const root = await worldOf({ 'demo.yaml': settingsText, 'demo/quick.yaml': QUICK_TEXT });
  const classic = await readFile(join(PACKAGE, 'workflows', 'classic.yaml'), 'utf8');
  const { layers: _built, setIn: _from, ...built } = buildWorkflow('classic', classic, { workspace: 'demo', text: settingsText }, undefined, { workspace: 'demo', id: 'quick', text: QUICK_TEXT });
  const { layers: _loaded, setIn: _in, ...loaded } = await loadChosen(root, QUICK);
  assert.deepEqual(built, loaded);
});

test('sf workflow validate of a file over the default warns of the steps that the file inserts and of no other, over a complete default and over one that is a template; a step that the settings insert over a complete one keeps its warning in their document', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const warning = (where: string): string => `warning: ${where}: ${PAUSE_WORDS}`;
  const complete = differences('default', ...insertOf('second', readerStep('third')));
  await putOwn(root, LOOK);
  await writeFile(join(root, DEMO_FILE), differences('quick-look', ...insertOf('first', readerStep('late'))));
  await putOwn(root, complete, 'quick');
  const mine = warning(`${QUICK_FILE}:5:5: insert_after.0.step`);
  const one = validate('quick');
  assert.deepEqual([one.status, one.ids, one.lines], [0, ['quick-look'], [mine]]);
  assert.deepEqual(parseYaml(one.stdout), parseYaml(workflowYaml((await loadChosen(root, QUICK)).workflow)));
  const all = validate();
  assert.deepEqual([all.status, all.ids, all.lines.toSorted()], [0, ['quick-look', 'quick-look'], [
    mine, warning(`${DEMO_FILE}:5:5: insert_after.0.step`), ...['7:7: flow.children.0', '8:7: flow.children.1'].map((where) => warning(`${LOOK_FILE}:${where}`)),
  ].toSorted()]);

  await rm(join(root, LOOK_FILE));
  await writeFile(join(root, DEMO_FILE), differences('classic'));
  await putOwn(root, differences('default', ...insertOf('implement', readerStep('mine'))), 'quick');
  assert.deepEqual([validate('quick').status, validate('quick').lines], [0, [mine]]);
  await writeFile(join(root, DEMO_FILE), differences('classic', ...insertOf('implement', readerStep('late'))));
  await putOwn(root, differences('default', 'steps: {late: {model: opus}}'), 'quick');
  assert.deepEqual([validate('quick').status, validate('quick').lines], [0, []]);
  assert.deepEqual([validate().status, validate().lines], [0, []]);

  // The rounds of the settings' plan revision are asked for it as for one over a template.
  await writeFile(join(root, DEMO_FILE), differences('classic', 'planning: {plan_revision: {enabled: true}}'));
  await putOwn(root, differences('default'), 'quick');
  assert.deepEqual([validate('quick').status, validate('quick').lines], [1, [`${DEMO_FILE}:3:12: planning.plan_revision.rounds: Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.`]]);
  // The settings that extend it, and a file that has the taken name.
  await writeFile(join(root, DEMO_FILE), differences('quick'));
  assert.deepEqual([validate().status, validate().lines], [1, [`${QUICK_FILE}:2:1: extends: This file starts from the workspace's default, so it cannot be the default. Extend an installed template or shared.`]]);
  await rm(join(root, DEMO_FILE));
  await putOwn(root, differences('classic'), 'default');
  const named = `workflows/demo/default.yaml: (root): ${NAME_WORDS}`;
  assert.deepEqual([validate('default').lines, validate().lines], [[named], [named]]);
});

// ---------- A workspace's own steps before Implement (insert_before) ----------

const readerLine = (id: string, more = '', before = 'implement'): string => `  - {before: ${before}, step: {id: ${id}, executor: claude, action: skill, skills: [tdd]${more}}}`;
const readersOf = (...lines: string[]): string[] => ['insert_before:', ...lines];
const PLACED = 'Write before: implement over a template with Implement in its job sequence.';
const AFTER = 'Add another step with insert_before and before: implement.';
const ONLY_KINDS = 'Write action: skill, run or ask for a step before implement.';
const elsewhere = (action: string): string => `A step with the action ${action} stands before or after implement, with insert_before or insert_after, or in a workflow that has the workspace's own steps alone (workflows/<workspace>/<id>.yaml).`;
const staysA = (id: string, action: string): string => `The step ${id} stays a step with the action ${action}: insert another one with insert_before.`;
const NO_EDGE = 'No transition begins or ends at a step before implement: the job goes through them in their order.';

test('readers before Implement: those of the shared settings, of the own file and of the workspace\'s settings in that order, each list in its own; a later file patches one by its ID; the rest, the step after Implement and the printed YAML', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', ...readersOf(readerLine('look_first'), readerLine('look_next', ', optional: true'))),
    'demo/careful.yaml': differences('shared', 'steps: {look_first: {model: own-model}}', ...readersOf('  - {before: implement, step: {id: codex_look, executor: codex, action: skill, skills: [code-review]}}'), ...insertOf('implement', 'id: look_back, executor: claude, action: skill, skills: [tdd]')),
    'demo.yaml': differences('careful', 'steps: {look_first: {effort: low}, look_next: {enabled: false}, codex_look: {findings: fail}}', ...readersOf(readerLine('last_look', ', timeout_ms: 60000'))),
  });
  const classic = (await loadWorkflow('demo', await settings(), undefined, undefined, undefined, lookMembers)).workflow;
  for (const loaded of [await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers), await loadChosen(root)]) {
    const { workflow } = loaded;
    assert.deepEqual(workflow.flow.children.slice(0, 6), [
      { id: 'look_first', executor: 'claude', action: 'skill', skills: ['tdd'], model: 'own-model', effort: 'low', findings: 'comments' },
      { id: 'look_next', executor: 'claude', action: 'skill', skills: ['tdd'], optional: true, enabled: false, findings: 'comments' },
      { id: 'codex_look', executor: 'codex', action: 'skill', skills: ['code-review'], findings: 'fail' },
      { id: 'last_look', executor: 'claude', action: 'skill', skills: ['tdd'], timeout_ms: 60_000, findings: 'comments' },
      classic.flow.children[0], { id: 'look_back', executor: 'claude', action: 'skill', skills: ['tdd'] },
    ]);
    assert.deepEqual(workflow.flow.children.slice(6), classic.flow.children.slice(1));
    // Only the step after Implement has its edge to a Fix.
    assert.deepEqual(workflow.transitions, [...classic.transitions!, { id: 'look_back-fix', from: { node: 'look_back', status: 'findings' }, to: 'fix' }]);
    const from = (index: number, field?: string): string | undefined => loaded.setIn(['flow', 'children', index, ...(field === undefined ? [] : [field])]);
    assert.deepEqual([from(0), from(0, 'model'), from(0, 'effort'), from(0, 'findings'), from(2), from(2, 'findings'), from(3)], [SHARED_FILE, CAREFUL_FILE, DEMO_FILE, undefined, CAREFUL_FILE, DEMO_FILE, DEMO_FILE]);
  }
  const printed = parseYaml(workflowYaml((await loadChosen(root)).workflow)) as Template;
  assert.deepEqual(printed.flow.children.slice(0, 4).map((node) => [node.id, (node as Step).findings]), [['look_first', 'comments'], ['look_next', 'comments'], ['codex_look', 'fail'], ['last_look', 'comments']]);
  // The claim takes the order, with the reviews on and off, and its snapshot reads back.
  for (const config of [BOTH, { ...BOTH, review: false } as Config]) {
    const { payload } = parseSnapshot(await claimText(root, config), 'workflow');
    assert.deepEqual(payload.workflow.flow.children.slice(0, 5).map(({ id }) => id), ['look_first', 'look_next', 'codex_look', 'last_look', 'implement']);
    assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(payload.workflow))), payload.workflow);
  }
});

test('a reader before Implement refused, each at its line with what to write: another place, another action, a Fix, a condition, files, an ID of the factory or one that is taken, a second file\'s insert after it, and a session that goes on in it', async () => {
  const own = (id: string): string => `The factory has a step of its own with the ID ${id}. Give this step another ID.`;
  // [the reader's line, the text that is cited, the field, the message].
  const refusals: Array<[string, string, string, string]> = [
    [readerLine('look_first', '', 'fix'), 'before: fix', 'before', PLACED],
    [readerLine('look_first', '', 'delivery'), 'before: delivery', 'before', PLACED],
    [readerLine('look_first').replace('action: skill', 'action: claude_review'), 'action', 'step.action', ONLY_KINDS],
    [readerLine('look_first').replace('action: skill', 'action: message'), 'action', 'step.action', ONLY_KINDS],
    [readerLine('look_first', ', findings: fix'), 'findings', 'step.findings', 'There is no change to fix before implement. Write findings: comments or findings: fail.'],
    [readerLine('look_first', ', when: {fact: simplify_due, equals: true}'), 'when', 'step.when', 'A step before implement takes no when: the steps before it have passed by then.'],
    [readerLine('look_first', ', files: [report.md]'), 'files', 'step.files', 'files stands only in a workflow that has the workspace\'s own steps alone.'],
    [readerLine('look_first', ', session: fresh'), 'session', 'step.session', 'A step with the action skill takes no session: it always runs in a session of its own.'],
    [readerLine('look_first').replace('skills: [tdd]', 'skills: []'), 'skills', 'step.skills', NO_SKILL],
    [readerLine('look_first').replace('executor: claude', 'executor: builtin'), 'executor: builtin', 'step.executor', ONLY_READERS],
    [readerLine('clean'), 'id: clean', 'step.id', 'Duplicate node ID.'],
  ];
  for (const [line, needle, field, message] of refusals) {
    for (const file of [DEMO_FILE, SHARED_FILE, CAREFUL_FILE]) {
      const text = differences('classic', ...readersOf(line));
      const root = await worldOf({ [file.slice('workflows/'.length)]: text, ...(file === SHARED_FILE ? { 'demo.yaml': differences('shared') } : {}) });
      const said = await failure(() => (file === CAREFUL_FILE ? loadChosen(root) : effective(root)));
      const cited = `${file}:${at(text, needle)}: insert_before.0.${field}: ${message}`;
      assert.ok(said.includes(cited), `${cited}\n${said.join('\n')}`);
      assert.ok(field !== 'before' || said.length === 1, said.join('\n'));
    }
  }
  // One of the factory's IDs, by itself and beside the step that has it.
  for (const id of ['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review', 'design_review']) {
    const text = differences('classic', ...readersOf(readerLine(id)));
    assert.ok((await failure(async () => effective(await settings(text)))).includes(`${DEMO_FILE}:${at(text, `id: ${id}`)}: insert_before.0.step.id: ${own(id)}`), id);
  }
  // A step after it, of the same file and of a later one.
  const both = differences('classic', ...readersOf(readerLine('look_first')), ...insertOf('look_first', 'id: more, executor: claude, action: skill, skills: [tdd]'));
  assert.deepEqual(await failure(async () => effective(await settings(both))), [`${DEMO_FILE}:${at(both, 'after: look')}: insert_after.0.after: ${AFTER}`]);
  const late = differences('shared', ...insertOf('look_first', 'id: more, executor: claude, action: skill, skills: [tdd]'));
  assert.deepEqual(await failure(async () => effective(await sharing(differences('classic', ...readersOf(readerLine('look_first'))), late))), [`${DEMO_FILE}:${at(late, 'after: look')}: insert_after.0.after: ${AFTER}`]);
  const resumed = differences('classic', ...readersOf(readerLine('look_first')), 'steps:', '  mr_text: {session: {resume: look_first}}');
  assert.deepEqual(await failure(async () => effective(await settings(resumed))), [`${DEMO_FILE}:${at(resumed, 'resume')}: steps.mr_text.session.resume: No step goes on in the session of look_first, which ends with that step: resume implement instead.`]);
  // A later file that takes Implement out of the way is the one that is cited.
  const conditional = differences('shared', 'steps: {implement: {when: {fact: fix_due, equals: false}}}');
  assert.ok((await failure(async () => effective(await sharing(differences('classic', ...readersOf(readerLine('look_first'))), conditional)))).includes(`${DEMO_FILE}:${at(conditional, 'when')}: steps.implement.when: ${PLACE}`));
  // Without Implement: over a complete definition of the workspace.
  const root = await worldOf({ 'demo/quick-look.yaml': LOOK, 'demo.yaml': differences('quick-look', ...readersOf(readerLine('look_first'))) });
  assert.deepEqual(await failure(() => effective(root)), [`${DEMO_FILE}:4:6: insert_before.0.before: ${PLACED}`]);
});

test('a reader before Implement keeps the handler skill under every later file: another action or another binding of its action is refused where that file writes it, also at a reader that is off; another name for the handler is taken', async () => {
  const shared = differences('classic', ...readersOf(readerLine('look_first', ', optional: true'), readerLine('look_next', ', optional: true')));
  // The files of a workspace whose reader comes from the shared settings, and of one whose reader comes from its own file.
  const under: Array<[later: string, base: string, files: Record<string, string>]> = [
    [DEMO_FILE, 'shared', { '_shared.yaml': shared }],
    [CAREFUL_FILE, 'shared', { '_shared.yaml': shared }],
    [DEMO_FILE, 'careful', { 'demo/careful.yaml': shared }],
  ];
  const later = async (index: number, ...lines: string[]): Promise<{ file: string; text: string; load: () => Promise<Template> }> => {
    const [file, base, files] = under[index]!;
    const text = differences(base, ...lines);
    const root = await worldOf({ ...files, [file.slice('workflows/'.length)]: text });
    return { file, text, load: async () => (file === CAREFUL_FILE ? await loadChosen(root) : await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers)).workflow };
  };
  for (const index of under.keys()) {
    for (const id of ['look_first', 'look_next']) {
      for (const [patch, needle] of [['action: claude_review, enabled: false', 'action'], ['action: claude_review', 'action'], ['action: clean, executor: builtin, enabled: false', 'action'], ['action: nowhere, enabled: false', 'action']] as const) {
        const { file, text, load } = await later(index, `steps: {${id}: {${patch}}}`);
        const said = await failure(load);
        assert.ok(said.includes(`${file}:${at(text, needle)}: steps.${id}.action: ${ONLY_KINDS}`), `${id} ${patch}\n${said.join('\n')}`);
        // The reader before it stands in the wrong place then, and the later file is at fault for that too.
        assert.ok(said.every((line) => !line.endsWith(PLACE) || line.includes(`: steps.${id}.action: `)), said.join('\n'));
        assert.ok(id === 'look_first' || said.some((line) => line.endsWith(PLACE)), said.join('\n'));
      }
    }
    // The action keeps its name and gets another handler.
    const bound = await later(index, 'steps: {look_first: {enabled: false}, look_next: {enabled: false}}', 'bindings: {actions: {skill: {executor: claude, handler: claude_review}}}');
    const said = await failure(bound.load);
    assert.ok(said.includes(`${bound.file}:${at(bound.text, 'handler')}: bindings.actions.skill.handler: ${ONLY_KINDS}`), said.join('\n'));
    const renamed = await (await later(index, 'steps: {look_first: {action: study, enabled: false}}', 'bindings: {actions: {study: {executor: claude, handler: skill}}}')).load();
    assert.deepEqual(renamed.flow.children.slice(0, 3).map((node) => [node.id, (node as Step).action]), [['look_first', 'study'], ['look_next', 'skill'], ['implement', 'implement']]);
  }
  // One file inserts the reader and binds its action to another handler.
  const both = differences('classic', 'bindings: {actions: {skill: {executor: claude, handler: claude_review}}}', ...readersOf(readerLine('look_first', ', optional: true, enabled: false')));
  assert.deepEqual(await failure(async () => effective(await settings(both))), [`${DEMO_FILE}:${at(both, 'handler')}: bindings.actions.skill.handler: ${ONLY_KINDS}`]);
});

test('readers before Implement in a template: a row right before the first one, the role of a step between two, no transition from or to a reader, and none of the factory\'s IDs', () => {
  const template = (children: unknown[], transitions: unknown[] = []): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { write: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, study: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children }, transitions,
  });
  const write = { id: 'write', executor: 'claude', action: 'write' };
  const look = { id: 'look', executor: 'claude', action: 'study', skills: ['tdd'] };
  const again = { ...look, id: 'again' };
  const fix = { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } };
  const messages = (children: unknown[], transitions?: unknown[]): string[] => failureSync(() => buildWorkflow('own', template(children, transitions))).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, ''));
  const { workflow } = buildWorkflow('own', template([look, again, write, fix]));
  assert.deepEqual([workflow.flow.children.slice(0, 2), workflow.transitions], [[{ ...look, findings: 'comments' }, { ...again, findings: 'comments' }], []]);
  // A step between two Implement steps keeps its default and its edge, beside a reader before the first.
  const between = buildWorkflow('own', template([look, write, again, { ...write, id: 'rewrite' }, fix])).workflow;
  assert.deepEqual([(between.flow.children[2] as Step).findings, between.transitions], [undefined, [{ id: 'again-fix', from: { node: 'again', status: 'findings' }, to: 'fix' }]]);
  // The walk can pass by a first Implement that is off or has a condition, so it stands before the second then.
  for (const passed of [{ optional: true, enabled: false }, { when: { fact: 'fix_due', equals: true } }]) {
    const { flow, transitions } = buildWorkflow('own', template([{ ...write, ...passed }, look, { ...write, id: 'rewrite' }, fix])).workflow;
    assert.deepEqual([(flow.children[1] as Step).findings, transitions], ['comments', []]);
  }
  // Settings put a reader only before a step that is called implement.
  const over = differences('own', ...readersOf(readerLine('look_first')));
  assert.deepEqual(failureSync(() => buildWorkflow('own', template([write, fix]), { workspace: 'demo', text: over })), [`${DEMO_FILE}:${at(over, 'before: implement')}: insert_before.0.before: ${PLACED}`]);
  assert.deepEqual(messages([write, look, again, { ...write, id: 'rewrite' }, fix]), [`flow.children.3.action: ${BEHIND_FIX}`]);
  assert.deepEqual(messages([look, fix, write]), [`flow.children.0.action: ${PLACE}`]);
  assert.deepEqual(messages([{ ...look, findings: 'fail' }, { ...write, optional: true, enabled: false }, fix]).map((line) => line.split(':')[0]), ['flow.children.0.findings', 'flow.children.0.action']);
  assert.deepEqual(messages([{ ...look, id: 'mr_text' }, write, fix]), ['flow.children.0.id: The factory has a step of its own with the ID mr_text. Give this step another ID.']);
  const edge = (from: string, to: string): unknown[] => [{ id: 'edge', from: { node: from, status: 'fail' }, to, cap: 1 }];
  assert.deepEqual(messages([look, write, fix], edge('look', 'fix')), [`transitions.0.from.node: ${NO_EDGE}`]);
  assert.deepEqual(messages([look, write, fix], edge('fix', 'look')), [`transitions.0.to: ${NO_EDGE}`]);
  assert.deepEqual(messages([look, write, fix], edge('fix', 'root')), [`transitions.0.to: ${NO_EDGE}`]);
  assert.equal(buildWorkflow('own', template([look, write, fix], edge('fix', 'write'))).workflow.transitions!.length, 1);
});

test('no transition ends in front of an Implement that has a reader before it: neither at the whole sequence nor at a step or a group there, whether that is on, off or has a condition; without a reader each is taken', () => {
  const claude = (id: string, action: string, more: object = {}): object => ({ id, executor: 'claude', action, ...more });
  const template = (children: object[], from: string, to: string): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [...children, claude('implement', 'implement'), claude('fix', 'fix', { when: { fact: 'fix_due', equals: true } })] },
    transitions: [{ id: 'edge', from: { node: from, status: 'fail' }, to, cap: 1 }],
  });
  const look = claude('look', 'skill', { skills: ['tdd'] });
  const [off, conditional] = [{ optional: true, enabled: false }, { when: { fact: 'fix_due', equals: true } }].map((passed) => claude('write', 'implement', passed)) as [object, object];
  const taken = (text: string): void => assert.deepEqual(buildWorkflow('own', text).workflow.transitions, (JSON.parse(text) as Template).transitions);
  const cases: Array<[before: object[], targets: string[]]> = [
    [[off], ['root', 'write']],
    [[conditional], ['root', 'write']],
    // A step that always runs, and groups with all that is in them.
    [[claude('first', 'fix'), off], ['root', 'first', 'write']],
    [[{ id: 'outer', kind: 'sequential', children: [{ id: 'inner', kind: 'sequential', children: [conditional] }] }], ['root', 'outer', 'inner', 'write']],
    [[{ id: 'both', kind: 'parallel', children: [off, claude('first', 'fix')] }], ['root', 'both', 'write', 'first']],
  ];
  for (const [before, targets] of cases) {
    for (const to of targets) {
      const text = template([...before, look], 'fix', to);
      assert.deepEqual(failureSync(() => buildWorkflow('own', text)).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, '')), [`transitions.0.to: ${NO_EDGE}`], `${JSON.stringify(before)} ${to}`);
      taken(template(before, 'fix', to));
    }
    taken(template([...before, look], 'fix', 'implement'));
  }
  // Only a reader is refused as the source.
  taken(template([conditional, look], 'write', 'implement'));
});

test('the settings over a template with two Implement steps: insert_before goes to the first one that is on and has no condition, and insert_after names no reader of that one', () => {
  const claude = (id: string, action: string, more: object = {}): object => ({ id, executor: 'claude', action, ...more });
  const reader = (id: string): object => claude(id, 'skill', { skills: ['tdd'] });
  const template = (...children: object[]): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [...children, claude('fix', 'fix', { when: { fact: 'fix_due', equals: true } })] },
  });
  const [implement, after] = [claude('implement', 'implement'), insertOf('look', 'id: more, executor: claude, action: skill, skills: [tdd]')];
  for (const [workspace, file] of [['demo', DEMO_FILE], ['_shared', SHARED_FILE]] as const) {
    const over = (base: string, ...lines: string[]): { text: string; load: () => Template } => {
      const text = differences('own', ...lines);
      return { text, load: () => buildWorkflow('own', base, { workspace, text }).workflow };
    };
    for (const passed of [{ optional: true, enabled: false }, { when: { fact: 'fix_due', equals: true } }]) {
      const write = claude('write', 'implement', passed);
      // Behind the template's own reader and without one, in the order of the file.
      for (const own of [[reader('look')], []]) {
        const { flow, transitions } = over(template(write, ...own, implement), ...readersOf(readerLine('look_first'), readerLine('look_next'))).load();
        const ids = [...own.map(() => 'look'), 'look_first', 'look_next'];
        assert.deepEqual([flow.children.map(({ id }) => id), transitions], [['write', ...ids, 'implement', 'fix'], undefined]);
        assert.deepEqual(flow.children.slice(1, 1 + ids.length).map((node) => (node as Step).findings), ids.map(() => 'comments'));
      }
      const behind = over(template(write, reader('look'), implement), ...after);
      assert.deepEqual(failureSync(behind.load), [`${file}:${at(behind.text, 'after: look')}: insert_after.0.after: ${AFTER}`]);
      // Behind a reader that the same file inserts.
      const inserted = over(template(write, implement), ...readersOf(readerLine('look')), ...after);
      assert.deepEqual(failureSync(inserted.load), [`${file}:${at(inserted.text, 'after: look')}: insert_after.0.after: ${AFTER}`]);
      // A step inserted behind the Implement that is passed by is a reader too, and none goes behind it.
      const chained = ['insert_after:', ...['write', 'look'].map((anchor, index) => `  - {after: ${anchor}, step: {id: ${['look', 'more'][index]}, executor: claude, action: skill, skills: [tdd]}}`)];
      assert.deepEqual(over(template(write, implement), ...chained.slice(0, 2)).load().flow.children.map((node) => [node.id, (node as Step).findings]), [['write', undefined], ['look', 'comments'], ['implement', undefined], ['fix', undefined]]);
      const chain = over(template(write, implement), ...chained);
      assert.deepEqual(failureSync(chain.load), [`${file}:${at(chain.text, 'after: look')}: insert_after.1.after: ${AFTER}`]);
      // The step called implement is the one that the walk can pass by, so the Implement that counts has another ID.
      const other = over(template(claude('implement', 'implement', passed), claude('write', 'implement')), ...readersOf(readerLine('look')));
      assert.deepEqual(failureSync(other.load), [`${file}:${at(other.text, 'before: implement')}: insert_before.0.before: ${PLACED}`]);
    }
  }
  // The file that puts a condition on the first Implement decides before its own readers find their place.
  const both = differences('own', 'steps: {write: {when: {fact: fix_due, equals: true}}}', ...readersOf(readerLine('look')));
  assert.deepEqual(buildWorkflow('own', template(claude('write', 'implement'), implement), { workspace: 'demo', text: both }).workflow.flow.children.map(({ id }) => id), ['write', 'look', 'implement', 'fix']);
});

// The nodes of a view that have the mark of a reader before Implement.
const earlyIn = ({ nodes }: Pick<ReturnType<typeof projectWorkflowView>, 'nodes'>): unknown[] => nodes.flatMap((node) => (Object.hasOwn(node, 'before_implement') ? [[node.id, (node as { before_implement?: unknown }).before_implement]] : []));

test('a reader before Implement on the Workflow page: its place and its mark, its file and its choices as after Implement, also in the shared settings; its values are those of its file, and where a file changes them is said', async () => {
  const text = differences('classic', ...readersOf(readerLine('look_first', ', model: claude-sonnet-5, optional: true')), ...insertOf('implement', 'id: look_back, executor: claude, action: skill, skills: [tdd]'));
  const views = [
    projectWorkflowView('demo', await loadWorkflow('demo', await settings(text)), ENTRY, VIEW_CONFIG), projectWorkflowView('_shared', await loadWorkflow(undefined, await sharing(text)), undefined, VIEW_CONFIG),
    projectWorkflowView('demo', await loadChosen(await worldOf({ 'demo/careful.yaml': text })), ENTRY, VIEW_CONFIG),
  ];
  for (const [index, view] of views.entries()) {
    const [reader, after] = [view.nodes.find(({ id }) => id === 'look_first')!, view.nodes.find(({ id }) => id === 'look_back')!];
    assert.ok(reader.type === 'step' && after.type === 'step');
    const file = ['overlay', 'shared', null][index];
    assert.deepEqual([reader.origin, reader.added_in, reader.overlay_paths, reader.findings, reader.model, reader.skills, reader.optional], ['inserted', file, ['insert_before[].step'], 'comments', 'claude-sonnet-5', ['tdd'], true]);
    assert.deepEqual([after.added_in, after.overlay_paths], [file, ['insert_after[].step']]);
    const of = (id: string): string[] => Object.keys(view.choices!).filter((key) => key.startsWith(`steps.${id}.`));
    assert.deepEqual([of('look_first'), of('look_back')], [['model', 'effort', 'enabled', 'findings'].map((field) => `steps.look_first.${field}`), ['steps.look_back.model', 'steps.look_back.effort', 'steps.look_back.findings']]);
    assert.deepEqual([view.choices!['steps.look_first.findings'], view.choices!['steps.look_back.findings']!.values], [{ values: ['comments', 'fail'], own: false, below: { value: 'comments', from: 'default', setting: null } }, ['fix', 'comments']]);
    assert.ok(view.lines.look_first !== undefined);
    assert.deepEqual(earlyIn(view), [['look_first', true]]);
  }
  // An entry of insert_after that puts a reader in front of the Implement that runs: its place is there.
  const behindOff = JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'write', executor: 'claude', action: 'implement', optional: true, enabled: false }, { id: 'implement', executor: 'claude', action: 'implement' }] },
  });
  for (const [workspace, entry, file] of [['demo', ENTRY, 'overlay'], ['_shared', undefined, 'shared']] as const) {
    for (const more of ['', ', optional: true']) {
      const view = projectWorkflowView(workspace, buildWorkflow('own', behindOff, { workspace, text: differences('own', ...insertOf('write', `id: look, executor: claude, action: skill, skills: [tdd]${more}`)) }), entry, VIEW_CONFIG);
      const look = view.nodes.find(({ id }) => id === 'look')!;
      assert.ok(look.type === 'step');
      assert.deepEqual([earlyIn(view), look.added_in, look.overlay_paths, view.choices!['steps.look.findings']?.values], [[['look', true]], file, ['insert_after[].step'], ['comments', 'fail']]);
      assert.equal(Object.hasOwn(view.choices!, 'steps.look.enabled'), more !== '');
    }
  }
  // The template writes the first reader itself, and the settings patch it and add another behind it.
  const template = JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'look', executor: 'claude', action: 'skill', skills: ['tdd'], optional: true }, { id: 'implement', executor: 'claude', action: 'implement' }] },
  });
  const fields = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'findings'];
  for (const [workspace, entry] of [['demo', ENTRY], ['_shared', undefined]] as const) {
    const built = buildWorkflow('own', template, { workspace, text: differences('own', 'steps: {look: {model: claude-sonnet-5, enabled: false, findings: fail}}', ...readersOf(readerLine('look_next'))) });
    const view = projectWorkflowView(workspace, built, entry, VIEW_CONFIG);
    const steps = view.nodes.filter((node) => node.type === 'step');
    assert.deepEqual(steps.slice(0, 2).map(({ id, origin, added_in, overlay_paths, findings, model, enabled }) => [id, origin, added_in, overlay_paths, findings, model, enabled]), [
      ['look', 'template', null, [...fields, 'enabled'].map((field) => `steps.look.${field}`), 'fail', 'claude-sonnet-5', false],
      ['look_next', 'inserted', workspace === 'demo' ? 'overlay' : 'shared', ['insert_before[].step'], 'comments', null, true],
    ]);
    assert.ok(steps[2]!.overlay_paths.includes('steps.implement.model'));
    assert.deepEqual(Object.keys(view.choices!).filter((key) => key.startsWith('steps.')), [
      ...['model', 'effort', 'enabled', 'findings'].map((field) => `steps.look.${field}`), ...['model', 'effort', 'findings'].map((field) => `steps.look_next.${field}`), 'steps.implement.model', 'steps.implement.effort',
    ]);
    assert.deepEqual(view.choices!['steps.look.findings'], { values: ['comments', 'fail'], own: true, below: { value: 'comments', from: 'default', setting: null } });
    // One that is not optional cannot be switched off.
    const always = projectWorkflowView(workspace, buildWorkflow('own', template.replace(',"optional":true', ''), { workspace, text: differences('own') }), entry, VIEW_CONFIG);
    assert.deepEqual([(always.nodes.find(({ id }) => id === 'look') as { overlay_paths: string[] }).overlay_paths, Object.hasOwn(always.choices!, 'steps.look.enabled')], [fields.map((field) => `steps.look.${field}`), false]);
    // One of the template that is off has the mark too.
    assert.deepEqual(earlyIn(view), [['look', true], ['look_next', true]]);
  }
  // The steps of a workflow without an Implementer stand before none.
  const { root } = await ownWorld(differences('quick-look'));
  await putOwn(root);
  const alone = projectWorkflowView('demo', await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers), ENTRY, VIEW_CONFIG);
  assert.deepEqual([alone.nodes.map(({ id }) => id), earlyIn(alone)], [['readers', 'first', 'second'], []]);
});

test('the places for a step more: before Implement where the settings insert, also with the reviews off; after each Implement that surely runs while no step stands there, otherwise behind the last one of the row alone, and only when Fix follows and no file wrote a transition there', async () => {
  const claude = (id: string, action: string, more: object = {}): object => ({ id, executor: 'claude', action, ...more });
  const reader = (id: string, more: object = {}): object => claude(id, 'skill', { skills: ['tdd'], ...more });
  const when = { when: { fact: 'fix_due', equals: true } };
  const off = { optional: true, enabled: false };
  const [implement, write, tidy, fix] = [claude('implement', 'implement'), claude('write', 'implement'), claude('tidy', 'simplify'), claude('fix', 'fix', when)];
  const loaded = (children: object[], transitions?: object[]): BuiltWorkflow => buildWorkflow('own', JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: Object.fromEntries(['implement', 'fix', 'skill', 'simplify'].map((action) => [action, { executor: 'claude', handler: action }])) },
    flow: { id: 'root', kind: 'sequential', children }, ...(transitions === undefined ? {} : { transitions }),
  }), { workspace: 'demo', text: differences('own') });
  const placesOn = (built: BuiltWorkflow, review = true): unknown => projectWorkflowView('demo', built, ENTRY, { ...VIEW_CONFIG, review }).own_step_places;
  const before = { side: 'before', anchor: 'implement', row: 'implement' };
  const after = (anchor: string, row = anchor): object => ({ side: 'after', anchor, row });
  const comments = { findings: 'comments' };
  const cases: Array<[children: object[], places: object[], transitions?: object[]]> = [
    [[implement, fix], [before, after('implement')]],
    [[reader('look'), reader('more', off), implement, fix], [before, after('implement')]],
    [[implement, reader('one'), fix], [before, after('implement', 'one')]],
    [[reader('look'), implement, reader('one'), reader('two'), fix], [before, after('implement', 'two')]],
    // One that is off is a step of the row, at its end and alone.
    [[implement, reader('one'), reader('two', off), fix], [before, after('implement', 'two')]],
    [[implement, reader('one', off), fix], [before, after('implement', 'one')]],
    // Two Implement steps: each, or the one with steps behind it.
    [[implement, write, fix], [before, after('implement'), after('write')]],
    [[implement, write, reader('one'), fix], [before, after('write', 'one')]],
    // An Implement that is off or has a condition takes none, on either side.
    [[claude('implement', 'implement', off), fix], []],
    [[claude('implement', 'implement', when), fix], []],
    [[claude('implement', 'implement', off), write, fix], [after('write')]],
    [[implement, claude('write', 'implement', when), fix], [before, after('implement')]],
    // Another step between the reader and Fix, also a second Implement.
    [[implement, reader('one'), tidy, fix], [before]],
    [[implement, reader('one'), write, fix], [before]],
    // Without Fix, or with one that is off: none behind a reader, and the first one all the same.
    [[implement, reader('one', comments)], [before]],
    [[implement, reader('one', comments), claude('fix', 'fix', { ...when, ...off })], [before]],
    [[implement], [before, after('implement')]],
    [[implement, claude('fix', 'fix', { ...when, ...off })], [before, after('implement')]],
    // A transition that a file wrote from the reader or to it.
    [[implement, reader('one', comments), fix], [before], [{ id: 'mine', from: { node: 'one', status: 'fail' }, to: 'fix' }]],
    [[implement, reader('one', comments), fix], [before], [{ id: 'mine', from: { node: 'implement', status: 'fail' }, to: 'one' }]],
    [[implement, reader('one'), fix], [before, after('implement', 'one')], [{ id: 'mine', from: { node: 'implement', status: 'fail' }, to: 'fix' }]],
    // No Implement.
    [[tidy, fix], []],
  ];
  for (const [children, places, transitions] of cases) {
    const built = loaded(children, transitions);
    const name = JSON.stringify([children, transitions]);
    assert.deepEqual(placesOn(built), places, name);
    assert.deepEqual(placesOn(built, false), places.filter((place) => place === before), name);
  }
  // Where a row has no place after it, a second reader that a file inserts all the same is refused by the
  // settings, which the check of a draft shows. Only a template of the factory can be such a workflow.
  const joining = (children: object[], transitions?: object[]): string[] => failureSync(() => buildWorkflow('own', JSON.stringify({ ...loaded([implement, fix]).workflow, flow: { id: 'root', kind: 'sequential', children }, ...(transitions === undefined ? {} : { transitions }) }), {
    workspace: 'demo', text: differences('own', ...insertOf('implement', 'id: late, executor: claude, action: skill, skills: [tdd]')),
  }));
  const [between, noFix, written] = [BEHIND_FIX, needsFix('late'), NO_ROW_EDGE];
  const without = cases.filter(([children, places]) => places.length === 1 && children.some((node) => (node as Step).id === 'one'));
  assert.deepEqual(without.map(([children, , transitions]) => joining(children, transitions).at(-1)!.replace(/^\S+ \S+: /, '')), [between, between, noFix, noFix, written, written]);
  // Commands and questions before Implement are no places after it, and the page of one workflow has none.
  const classic = await loadWorkflow('demo', await settings(differences('classic', ...readersOf(entryOf(SETUP), entryOf(READY)))));
  assert.deepEqual([placesOn(classic), placesOn(await loadWorkflow(undefined, await sharing(differences('classic'))))], [[before, after('implement')], [before, after('implement')]]);
  // Those after Implement are steps of the row, alone and beside a reader.
  for (const [steps, last] of [[[SETUP], 'setup'], [[READY], 'ready'], [[READS, SETUP], 'setup'], [[SETUP, READS, `${READY}, optional: true, enabled: false`], 'ready'], [[READY, READS], 'look']] as const) {
    const built = await loadWorkflow('demo', await settings(differences('classic', ...inserts(...steps.map((step) => behind(step))))));
    assert.deepEqual([placesOn(built), placesOn(built, false)], [[before, after('implement', last)], [before]], last);
  }
  assert.equal(Object.hasOwn(pageOf(await loadChosen(await worldOf({ 'demo/careful.yaml': differences('classic') }))), 'own_step_places'), false);
  const { root } = await ownWorld(differences('quick-look'));
  await putOwn(root);
  assert.deepEqual(placesOn(await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers)), []);
});

test('sf workflow validate has no warning for a reader before Implement, judging or not, in an own file of differences and in the settings over it; the step after Implement keeps its own', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const careful = differences('classic', ...readersOf(readerLine('look_first'), readerLine('judge', ', findings: fail')), ...insertOf('implement', 'id: look_back, executor: claude, action: skill, skills: [tdd]'));
  await putOwn(root, careful, 'careful');
  const warning = `warning: ${CAREFUL_FILE}:${at(careful, 'step: {id: look_back').split(':')[0]}:5: insert_after.0.step: ${PAUSE_WORDS}`;
  const named = validate('careful');
  assert.deepEqual([named.status, named.lines], [0, [warning]]);
  assert.deepEqual((parseYaml(named.stdout) as Template).flow.children.slice(0, 4).map(({ id }) => id), ['look_first', 'judge', 'implement', 'look_back']);
  await writeFile(join(root, DEMO_FILE), differences('careful', ...readersOf(readerLine('late_judge', ', findings: fail'))));
  assert.deepEqual([validate().status, validate().lines], [0, [warning]]);
});

test('readers before Implement and an own file over the default: its readers stand behind those of the default and get no warning; it patches those by their ID; its page names the file of each value; a fault is told at its difference', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  await writeFile(join(root, SHARED_FILE), differences('classic', ...readersOf(readerLine('look_first', ', effort: low'))));
  await writeFile(join(root, DEMO_FILE), differences('shared', ...readersOf(readerLine('judge', ', findings: fail'))));
  await putOwn(root, differences('default', 'steps: {look_first: {model: opus}, judge: {effort: high}}', ...readersOf(readerLine('mine', ', findings: fail'))), 'quick');
  const loaded = await loadChosen(root, QUICK);
  assert.deepEqual(loaded.workflow.flow.children.slice(0, 4).map(({ id }) => id), ['look_first', 'judge', 'mine', 'implement']);
  assert.deepEqual([validate('quick').status, validate('quick').lines], [0, []]);
  const page = pageOf(loaded);
  assert.deepEqual(kindsOf(page, 'look_first'), { model: ['opus', 'own'], effort: ['low', 'shared'], skills: [['tdd'], 'shared'], enabled: [true, null], findings: ['comments', null], added_in: 'shared' });
  assert.deepEqual(kindsOf(page, 'judge'), { model: [null, null], effort: ['high', 'own'], skills: [['tdd'], 'overlay'], enabled: [true, null], findings: ['fail', 'overlay'], added_in: 'overlay' });
  assert.deepEqual(kindsOf(page, 'mine'), { model: [null, null], effort: [null, null], skills: [['tdd'], 'own'], enabled: [true, null], findings: ['fail', 'own'], added_in: null });
  const steps = page.nodes.filter((node) => node.type === 'step').slice(0, 3);
  assert.deepEqual(steps.map(({ overlay_paths: paths }) => paths), steps.map(() => ['insert_before[].step']));
  assert.deepEqual(earlyIn(page), [['look_first', true], ['judge', true], ['mine', true]]);

  // [the line of the own file, the text that is cited, the field, the messages at it].
  const JUDGES = 'findings: fail stands only before implement and in a workflow that has the workspace\'s own steps alone. Here use findings: fix, which sends the comments to a Fix.';
  const cases: ReadonlyArray<readonly [line: string, needle: string, field: string, ...messages: string[]]> = [
    ['steps: {look_first: {findings: fix}}', 'findings', 'steps.look_first.findings', 'There is no change to fix before implement. Write findings: comments or findings: fail.'],
    ['steps: {mr_text: {session: {resume: judge}}}', 'resume', 'steps.mr_text.session.resume', 'No step goes on in the session of judge, which ends with that step: resume implement instead.'],
    [insertOf('judge', readerStep('late')).join('\n'), 'after: judge', 'insert_after.0.after', AFTER],
    // Without its Implement the readers of the default stand in the wrong place.
    ['steps: {implement: {action: simplify}}', 'action', 'steps.implement.action', PLACE, JUDGES],
  ];
  for (const [line, needle, field, ...messages] of cases) {
    const text = differences('default', line);
    await putOwn(root, text, 'quick');
    assert.deepEqual((await failure(() => loadChosen(root, QUICK))).toSorted(), messages.map((message) => `${QUICK_FILE}:${at(text, needle)}: ${field}: ${message}`).toSorted(), line);
  }
});

// Commands and questions in the same row

const entryOf = (step: string): string => `  - {before: implement, step: {${step}}}`;
const SETUP = 'id: setup, action: run, shell: ./setup.sh';
const READY = 'id: ready, action: ask, text: Are we ready?';
const READS = 'id: look, action: skill, skills: [tdd]';
const COMMAND_STEP = { action: 'run', executor: 'command', lock: null, ports: [] };
const RUN_BINDING = { executor: 'command', handler: 'run' };
const ASK_BINDING = { executor: 'builtin', handler: 'question' };

// The three places of a file that can put steps before Implement, each over the classic template.
const inEachFile = async (check: (file: string, text: string, load: () => Promise<Template>) => Promise<void>, ...lines: string[]): Promise<void> => {
  for (const file of [DEMO_FILE, SHARED_FILE, CAREFUL_FILE]) {
    const text = differences('classic', ...lines);
    const root = await worldOf({ [file.slice('workflows/'.length)]: text, ...(file === SHARED_FILE ? { 'demo.yaml': differences('shared') } : {}) });
    await check(file, text, async () => (file === CAREFUL_FILE ? (await loadChosen(root)).workflow : effective(root)));
  }
};

test('commands and questions before Implement: a shell text, a listed command, a reader and a question of the three files stand in one row with what they leave out filled in; each value names its file, and the claim and the printed YAML read back', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', ...readersOf(entryOf(SETUP), entryOf(READS))),
    'demo/careful.yaml': differences('shared', 'bindings: {commands: {go: {shell: ./go.sh}}}', ...readersOf(entryOf('id: listed, action: run, command: go, optional: true'))),
    'demo.yaml': differences('careful', 'steps: {setup: {timeout_ms: 60000}, listed: {enabled: false}}', ...readersOf(entryOf(READY))),
  });
  const classic = await effective(await settings());
  const loaded = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  const { workflow } = loaded;
  assert.deepEqual(workflow.flow.children, [
    { id: 'setup', ...COMMAND_STEP, command: 'setup', timeout_ms: 60_000 },
    { id: 'look', action: 'skill', executor: 'claude', skills: ['tdd'], findings: 'comments' },
    { id: 'listed', ...COMMAND_STEP, command: 'go', optional: true, enabled: false },
    { id: 'ready', action: 'ask', executor: 'builtin', text: 'Are we ready?' },
    ...classic.flow.children,
  ]);
  assert.deepEqual([workflow.bindings.actions!.run, workflow.bindings.actions!.ask, workflow.bindings.commands], [RUN_BINDING, ASK_BINDING, { ...classic.bindings.commands, setup: { shell: './setup.sh' }, go: { shell: './go.sh' } }]);
  assert.deepEqual([workflow.bindings.executors, workflow.transitions], [classic.bindings.executors, classic.transitions]);
  const from = (...path: (string | number)[]): string | undefined => loaded.setIn(path);
  assert.deepEqual([from('flow', 'children', 0), from('flow', 'children', 0, 'timeout_ms'), from('flow', 'children', 0, 'lock'), from('bindings', 'commands', 'setup', 'shell'), from('flow', 'children', 2), from('bindings', 'commands', 'go', 'shell'), from('flow', 'children', 3, 'text')],
    [SHARED_FILE, DEMO_FILE, undefined, SHARED_FILE, CAREFUL_FILE, CAREFUL_FILE, DEMO_FILE]);
  for (const config of [BOTH, { ...BOTH, review: false } as Config]) {
    const { payload } = parseSnapshot(await claimText(root, config), 'workflow');
    assert.deepEqual(payload.workflow.flow.children.slice(0, 5).map(({ id }) => id), ['setup', 'look', 'listed', 'ready', 'implement']);
    assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(payload.workflow))), payload.workflow);
  }
  const printed = validateEffectiveWorkflow(parseYaml(workflowYaml(workflow)));
  assert.deepEqual([printed.flow, printed.bindings], [workflow.flow, workflow.bindings]);
});

test('a command and a question before Implement beside a row of readers after it: each row keeps its order and its rules, and a command or a question joins the row after it by the name of Implement alone', async () => {
  const rows = [...readersOf(entryOf(SETUP), entryOf(READY)), ...inserts(later('one'), later('two', ', findings: comments'))];
  const { transitions } = await effective(await settings());
  await inEachFile(async (_file, _text, load) => {
    const workflow = await load();
    assert.deepEqual([upToFix(workflow), workflow.transitions], [['setup', 'ready', 'implement', 'one', 'two', 'fix'], [...transitions!, toFix('one')]]);
    assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(workflow))), workflow);
  }, ...rows);
  for (const step of ['id: launch, executor: command, action: run, command: setup, lock: null, ports: []', 'id: launch, executor: builtin, action: ask, text: Go?']) {
    await inEachFile(async (_file, _text, load) => {
      const workflow = await load();
      assert.deepEqual([upToFix(workflow), workflow.transitions], [['setup', 'ready', 'implement', 'one', 'two', 'launch', 'fix'], [...transitions!, toFix('one')]]);
    }, ...rows, `  - {after: implement, step: {${step}}}`);
    for (const after of ['one', 'two']) {
      await inEachFile(async (file, text, load) => {
        assert.deepEqual(await failure(load), [`${file}:${at(text, `after: ${after}, step: {id: launch`)}: insert_after.2.after: ${NAME_IMPLEMENT}`], `${step} ${after}`);
      }, ...rows, `  - {after: ${after}, step: {${step}}}`);
    }
  }
});

// Commands and questions in the row after Implement

const behind = (step: string, after = 'implement'): string => `  - {after: ${after}, step: {${step}}}`;

test('commands and questions after Implement: in the three files, with what they leave out filled in, in the order of the files behind the readers there; each value names its file, and the claim and the printed YAML read back', async () => {
  const root = await worldOf({
    '_shared.yaml': differences('classic', ...inserts(behind(`${SETUP}, when: {result: implement, status: pass}`), behind(READS))),
    'demo/careful.yaml': differences('shared', 'bindings: {commands: {go: {shell: ./go.sh}}}', ...inserts(behind('id: listed, action: run, command: go, optional: true, when: {result: setup, status: fail}'))),
    'demo.yaml': differences('careful', 'steps: {setup: {timeout_ms: 60000}, listed: {enabled: false}}', ...inserts(behind(READY))),
  });
  const classic = await effective(await settings());
  const loaded = await loadWorkflow('demo', root, undefined, undefined, undefined, lookMembers);
  const { workflow } = loaded;
  const [implement, ...rest] = classic.flow.children;
  assert.deepEqual(workflow.flow.children, [
    implement,
    { id: 'setup', ...COMMAND_STEP, command: 'setup', timeout_ms: 60_000, when: { result: 'implement', status: 'pass' } },
    { id: 'look', action: 'skill', executor: 'claude', skills: ['tdd'] },
    { id: 'listed', ...COMMAND_STEP, command: 'go', optional: true, enabled: false, when: { result: 'setup', status: 'fail' } },
    { id: 'ready', action: 'ask', executor: 'builtin', text: 'Are we ready?' },
    ...rest,
  ]);
  assert.deepEqual([workflow.bindings.actions!.run, workflow.bindings.actions!.ask, workflow.bindings.commands], [RUN_BINDING, ASK_BINDING, { ...classic.bindings.commands, setup: { shell: './setup.sh' }, go: { shell: './go.sh' } }]);
  // Only the reader, whose findings go to a Fix when they are left out, gets a transition.
  assert.deepEqual([workflow.bindings.executors, workflow.transitions], [classic.bindings.executors, [...classic.transitions!, toFix('look')]]);
  const from = (...path: (string | number)[]): string | undefined => loaded.setIn(path);
  assert.deepEqual([from('flow', 'children', 1), from('flow', 'children', 1, 'timeout_ms'), from('flow', 'children', 1, 'lock'), from('bindings', 'commands', 'setup', 'shell'), from('flow', 'children', 3), from('bindings', 'commands', 'go', 'shell'), from('flow', 'children', 4, 'text')],
    [SHARED_FILE, DEMO_FILE, undefined, SHARED_FILE, CAREFUL_FILE, CAREFUL_FILE, DEMO_FILE]);
  for (const config of [BOTH, { ...BOTH, review: false } as Config]) {
    const { payload } = parseSnapshot(await claimText(root, config), 'workflow');
    assert.deepEqual(upToFix(payload.workflow), ['implement', 'setup', 'look', 'listed', 'ready', 'fix']);
    assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(payload.workflow))), payload.workflow);
  }
  const printed = validateEffectiveWorkflow(parseYaml(workflowYaml(workflow)));
  assert.deepEqual([printed.flow, printed.bindings, printed.transitions], [workflow.flow, workflow.bindings, workflow.transitions]);
  // Alone each makes a row, without a transition.
  for (const step of [SETUP, READY]) {
    await inEachFile(async (_file, _text, load) => {
      const alone = await load();
      assert.deepEqual([upToFix(alone).length, alone.transitions], [3, classic.transitions]);
    }, ...inserts(behind(step)));
  }
});

test('a command or a question after Implement refused at its line in each file: the forms of its text, another executor, credentials, a lock, files, findings, the ID of a listed command or of the factory, the step fix that it needs, and an action that the files bind to something else', async () => {
  const QUESTION = 'Write the question in text, in at most 500 characters.';
  const commands = (binding: string): string => `bindings: {commands: {go: ${binding}}}`;
  const fix = (fields: string): string => `steps: {fix: {${fields}}}`;
  const OTHER_KIND = 'Write action: skill, run or ask for a step after implement.';
  const skips = (id: string, what: string): string => `The step ${id} needs the step fix for ${what} and for a message when it failed, but this condition can skip it: write when: {fact: fix_due, equals: true}.`;
  const starts = (id: string): string => `When the step ${id} asks for no change, the reviews follow, but the step fix could start instead: write when: {fact: fix_due, equals: true}.`;
  // [the step, the text that is cited, the field under step or the whole path, the message, other lines of the file].
  const cases: ReadonlyArray<readonly [step: string, needle: string, field: string, message: string, more?: string]> = [
    ['id: setup, action: run', 'step: {id: setup', 'shell', 'Write the command in shell.'],
    [`${SETUP}, command: go`, 'shell: ./setup', 'shell', 'Write shell or command, not both.', commands('{shell: ./go.sh}')],
    ['id: go, action: run, shell: ./setup.sh', 'shell: ./setup', 'shell', 'bindings.commands has a command with this step\'s name. Rename the step, or name that command in command.', commands('{shell: ./go.sh}')],
    [`${SETUP}, executor: claude`, 'action: run', 'action', 'Bind the action run to an executor of the kind command.'],
    ['id: setup, action: run, command: go', 'credentials', 'bindings.commands.go.credentials', PLAIN_WORDS, commands('{shell: ./go.sh, credentials: {TOKEN: {env: SF_TOKEN}}}')],
    [`${SETUP}, lock: tests`, 'lock', 'lock', 'Remove lock. A step with the action run takes none.'],
    [`${SETUP}, files: [out.txt]`, 'files', 'files', 'files stands only in a workflow that has the workspace\'s own steps alone.'],
    [`${SETUP}, findings: fix`, 'findings', 'findings', 'Only a step with the action skill takes findings: remove it here.'],
    ['id: ready, action: ask', 'step: {id: ready', 'text', QUESTION],
    [`${READY}, executor: claude`, 'action: ask', 'action', 'Bind the action ask to an executor of the kind builtin.'],
    [`${READY}, files: [out.txt]`, 'files', 'files', 'Only a step with the action run or skill takes files.'],
    [`${READY}, timeout_ms: 5000`, 'timeout_ms', 'timeout_ms', 'A step with the action ask takes no timeout_ms.'],
    [`${READS}, shell: ls`, 'shell', 'shell', 'Only a step with the action run takes shell.'],
    ['id: clean, action: run, shell: ls', 'id: clean', 'id', 'Duplicate node ID.'],
    ['id: simplify, action: ask, text: Go?', 'id: simplify', 'id', 'The factory has a step of its own with the ID simplify. Give this step another ID.'],
    [SETUP, 'when', 'steps.fix.when', skips('setup', 'its failure'), fix('when: {fact: simplify_due, equals: true}')],
    [READY, 'when', 'steps.fix.when', skips('ready', 'a No'), fix('when: {fact: simplify_due, equals: true}')],
    [SETUP, 'when', 'steps.fix.when', starts('setup'), fix('when: {any: [{fact: fix_due, equals: true}, {result: setup, status: pass}]}')],
    [SETUP, 'handler', 'bindings.actions.run.handler', OTHER_KIND, 'bindings: {actions: {run: {executor: command, handler: tests}}}'],
    [READY, 'handler', 'bindings.actions.ask.handler', OTHER_KIND, 'bindings: {actions: {ask: {executor: human, handler: ask}}}'],
  ];
  for (const [step, needle, field, message, more] of cases) {
    await inEachFile(async (file, text, load) => {
      const said = await failure(load);
      const cited = `${file}:${at(text, needle)}: ${field.includes('.') ? field : `insert_after.0.step.${field}`}: ${message}`;
      assert.ok(said.includes(cited), `${cited}\n${said.join('\n')}`);
    }, ...(more === undefined ? [] : [more]), ...inserts(behind(step)));
  }
  // Behind a step of the row only a step of another kind can be meant, and that one stands behind fix.
  for (const [id, step] of [['setup', SETUP], ['ready', READY]] as const) {
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, `after: ${id}`)}: insert_after.1.after: ${NAME_IMPLEMENT}`]), ...inserts(behind(step), later('more', '', id)));
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, `after: ${id}`)}: insert_after.1.after: ${BEHIND_FIX}`]), ...inserts(behind(step), `  - {after: ${id}, step: {id: polish, executor: claude, action: simplify}}`));
  }
  // An entry that holds nothing or no mapping is refused where it stands, also before one that is whole.
  for (const entry of ['null', '~', 'setup', '[]']) {
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, `${entry}\n`)}: insert_after.0: Expected object.`], entry), ...inserts(`  - ${entry}`, behind(SETUP)));
  }
  await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, 'step: null')}: insert_after.0.step: Expected object.`]), ...inserts('  - {after: implement, step: null}'));
  // A step of the factory between Implement and the reviews still names its executor, and takes no shell.
  await inEachFile(async (_file, _text, load) => assert.deepEqual((await failure(load)).map((line) => line.replace(/^\S+: /, '')).toSorted(), ['insert_after.0.step.executor: Required field is missing.', 'insert_after.0.step.shell: Unknown field.']), ...inserts(behind('id: polish, action: simplify, shell: ls', 'clean')));
});

test('a later file changes a command or a question after Implement by its ID, but none makes it another kind; a later question text is no patch', async () => {
  const row = differences('classic', ...inserts(behind(`${SETUP}, optional: true`), behind(`${READY}, optional: true`)));
  const after = (id: string, action: string): string => staysA(id, action).replace('insert_before', 'insert_after');
  for (const [lines, needle, line] of [
    [['steps: {setup: {action: ask}}'], 'action', `steps.setup.action: ${after('setup', 'run')}`],
    [['steps: {setup: {action: skill, enabled: false}}'], 'action', `steps.setup.action: ${after('setup', 'run')}`],
    [['bindings: {actions: {ask: {executor: command, handler: run}}}'], 'handler', `bindings.actions.ask.handler: ${after('ready', 'ask')}`],
    [['steps: {setup: {action: simplify}}'], 'action', 'steps.setup.action: Write action: skill, run or ask for a step after implement.'],
    [['steps: {ready: {text: Now?}}'], 'text', 'steps.ready.text: Unknown field.'],
  ] as const) {
    const text = differences('shared', ...lines);
    const said = await failure(async () => effective(await sharing(row, text)));
    assert.ok(said.includes(`${DEMO_FILE}:${at(text, needle)}: ${line}`), `${line}\n${said.join('\n')}`);
  }
  // A reader there keeps its kind too, once it could be a command.
  const reader = differences('shared', 'steps: {look: {action: run, executor: command, command: tests}}');
  assert.ok((await failure(async () => effective(await sharing(differences('classic', ...inserts(behind(READS), behind(SETUP))), reader)))).includes(`${DEMO_FILE}:${at(reader, 'action')}: steps.look.action: ${after('look', 'skill')}`));
  const changed = await effective(await sharing(row, differences('shared', 'steps: {setup: {timeout_ms: 5000, enabled: false}, ready: {when: {result: setup, status: fail}}}')));
  assert.deepEqual(changed.flow.children.slice(1, 3).map((node) => [node.id, (node as Step).timeout_ms, (node as Step).enabled, (node as Step).when]), [['setup', 5000, false, undefined], ['ready', undefined, undefined, { result: 'setup', status: 'fail' }]]);
});

test('a command and a question after Implement on the Workflow page: the place insert_after[].step, no file and no choices, and the reader in the row keeps its own', async () => {
  const text = differences('classic', ...inserts(behind(`${SETUP}, optional: true`), behind(`${READY}, optional: true`), behind(READS)));
  for (const [index, view] of [
    projectWorkflowView('demo', await loadWorkflow('demo', await settings(text)), ENTRY, VIEW_CONFIG), projectWorkflowView('_shared', await loadWorkflow(undefined, await sharing(text)), undefined, VIEW_CONFIG),
    projectWorkflowView('demo', await loadChosen(await worldOf({ 'demo/careful.yaml': text })), ENTRY, VIEW_CONFIG),
  ].entries()) {
    const steps = view.nodes.filter((node) => node.type === 'step').slice(1, 4);
    assert.deepEqual(steps.map(({ id, origin, added_in, overlay_paths, question, action_handler, executor_kind, findings }) => [id, origin, added_in, overlay_paths, question, action_handler, executor_kind, findings]), [
      ['setup', 'inserted', null, ['insert_after[].step'], null, 'run', 'command', null], ['ready', 'inserted', null, ['insert_after[].step'], 'Are we ready?', 'question', 'builtin', null],
      ['look', 'inserted', ['overlay', 'shared', null][index], ['insert_after[].step'], null, 'skill', 'agent', 'fix'],
    ]);
    assert.deepEqual([...new Set(Object.keys(view.choices!).map((key) => /^steps\.(setup|ready|look)\./.exec(key)?.[1]).filter((id) => id !== undefined))], ['look']);
    assert.deepEqual(earlyIn(view), []);
  }
});

test('sf workflow validate has no warning for a command or a question after Implement, and the reader in that row keeps its own; the quality floor counts neither', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const lines = inserts(behind(SETUP), behind(READY));
  await putOwn(root, differences('classic', ...lines), 'careful');
  await writeFile(join(root, DEMO_FILE), differences('classic', ...lines));
  for (const { status, lines: warnings } of [validate('careful'), validate()]) {
    assert.deepEqual([status, warnings], [0, []]);
  }
  const mixed = differences('classic', ...lines, behind(READS));
  await putOwn(root, mixed, 'careful');
  assert.deepEqual([validate('careful').status, validate('careful').lines], [0, [`warning: ${CAREFUL_FILE}:${at(mixed, 'step: {id: look')}: insert_after.2.step: ${PAUSE_WORDS}`]]);
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, ...lines)), await floorAt(extendingClassic(...REVIEWERS_OFF)));
});

test('the bindings of run and ask before Implement: each comes with an entry of its action alone and brings its executor; what a file or its base binds stays; without a command or a question the workflow is byte for byte the one without them', () => {
  const template = (bindings: { executors?: object; actions?: object } = {}, ...before: object[]): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' }, ...bindings.executors }, actions: { implement: { executor: 'claude', handler: 'implement' }, skill: { executor: 'claude', handler: 'skill' }, ...bindings.actions } },
    flow: { id: 'root', kind: 'sequential', children: [...before, { id: 'implement', executor: 'claude', action: 'implement' }] },
  });
  const over = (base: string, ...lines: string[]): Template => buildWorkflow('own', base, { workspace: 'demo', text: differences('own', ...lines) }).workflow;
  const [command, builtin] = [{ kind: 'command', handler: 'command' }, { kind: 'builtin', handler: 'builtin' }];
  const names = ({ bindings: { executors, actions } }: Template): string[][] => [Object.keys(executors!), Object.keys(actions!)];
  const [run, ask] = [over(template(), ...readersOf(entryOf(SETUP))), over(template(), ...readersOf(entryOf(READY)))];
  assert.deepEqual([names(run), run.bindings.executors!.command, run.bindings.actions!.run], [[['claude', 'command'], ['implement', 'skill', 'run']], command, RUN_BINDING]);
  assert.deepEqual([names(ask), ask.bindings.executors!.builtin, ask.bindings.actions!.ask, ask.bindings.commands], [[['claude', 'builtin'], ['implement', 'skill', 'ask']], builtin, ASK_BINDING, undefined]);
  const both = over(template(), ...readersOf(entryOf(READY), entryOf(SETUP), entryOf(SETUP.replace('id: setup', 'id: again'))));
  assert.deepEqual([names(both).map((each) => each.toSorted()), Object.keys(both.bindings.commands!)], [[['builtin', 'claude', 'command'], ['ask', 'implement', 'run', 'skill']], ['setup', 'again']]);
  // What the file binds itself, and what the template binds.
  const mine = { executors: { shell: { kind: 'command', handler: 'other' }, command: { kind: 'command', handler: 'mine' } }, actions: { run: { executor: 'shell', handler: 'run', settings: { note: 'kept' } } } };
  for (const kept of [over(template(), `bindings: ${JSON.stringify(mine)}`, ...readersOf(entryOf(SETUP))), over(template(mine), ...readersOf(entryOf(SETUP)))]) {
    assert.deepEqual([kept.bindings.actions!.run, kept.bindings.executors!.command, kept.bindings.executors!.shell, (kept.flow.children[0] as Step).executor], [mine.actions.run, mine.executors.command, mine.executors.shell, 'shell']);
  }
  // Another name for the handler gets no binding of the usual one.
  const named = over(template({ executors: { command } }), 'bindings: {actions: {launch: {executor: command, handler: run}}}', ...readersOf(entryOf('id: setup, action: launch, shell: ./setup.sh')));
  assert.deepEqual([names(named)[1], named.flow.children[0]], [['implement', 'skill', 'launch'], { id: 'setup', ...COMMAND_STEP, action: 'launch', command: 'setup' }]);
  // A row of readers alone and no row: the same as a template that writes them itself.
  const look = { id: 'look', executor: 'claude', action: 'skill', skills: ['tdd'] };
  const written = (base: string): string => JSON.stringify(buildWorkflow('own', base).workflow);
  assert.equal(JSON.stringify(over(template(), ...readersOf(readerLine('look')))), written(template({}, look)));
  assert.equal(JSON.stringify(over(template())), written(template()));
  // An action called run that reads is a reader, so nothing is bound for a command.
  for (const action of ['run', 'ask']) {
    const reading = { actions: { [action]: { executor: 'claude', handler: 'skill' } } };
    assert.equal(JSON.stringify(over(template(reading), ...readersOf(entryOf(`id: look, action: ${action}, skills: [tdd]`)))), written(template(reading, { ...look, action })));
    // So it is in a workflow that was saved with its executor written out.
    const saved = JSON.parse(written(template(reading, { ...look, action }))) as Template;
    assert.deepEqual([validateEffectiveWorkflow(saved), (saved.flow.children[0] as Step).findings], [saved, 'comments']);
  }
});

test('a command or a question before Implement refused at its line in each file: the forms of its text, another executor, credentials, a lock, ports, a condition, files, findings, and the ID of a listed command', async () => {
  const WHEN = 'A step before implement takes no when: the steps before it have passed by then.';
  const NO_FINDINGS = 'Only a step with the action skill takes findings: remove it here.';
  const QUESTION = 'Write the question in text, in at most 500 characters.';
  const LISTED = 'bindings.commands has a command with this step\'s name. Rename the step, or name that command in command.';
  const commands = (binding: string): string => `bindings: {commands: {go: ${binding}}}`;
  // [the step, the text that is cited, the field under step or the whole path, the message, other lines of the file].
  const cases: ReadonlyArray<readonly [step: string, needle: string, field: string, message: string, more?: string]> = [
    ['id: setup, action: run', 'step: {id: setup', 'shell', 'Write the command in shell.'],
    [`${SETUP}, command: go`, 'shell: ./setup', 'shell', 'Write shell or command, not both.', commands('{shell: ./go.sh}')],
    ['id: go, action: run, shell: ./setup.sh', 'shell: ./setup', 'shell', LISTED, commands('{shell: ./go.sh}')],
    [`${SETUP}, executor: claude`, 'action: run', 'action', 'Bind the action run to an executor of the kind command.'],
    ['id: setup, action: run, command: go', 'credentials', 'bindings.commands.go.credentials', PLAIN_WORDS, commands('{shell: ./go.sh, credentials: {TOKEN: {env: SF_TOKEN}}}')],
    ['id: setup, action: run, command: go', 'setting', 'bindings.commands.go.setting', PLAIN_WORDS, commands('{setting: test_command}')],
    ['id: setup, action: run, command: nowhere', 'command: nowhere', 'command', 'Unknown command.'],
    [`${SETUP}, lock: tests`, 'lock', 'lock', 'Remove lock. A step with the action run takes none.'],
    [`${SETUP}, ports: [4000]`, 'ports', 'ports', 'Remove ports. A step with the action run takes none.'],
    [`${SETUP}, when: {fact: fix_due, equals: true}`, 'when', 'when', WHEN],
    [`${SETUP}, files: [out.txt]`, 'files', 'files', 'files stands only in a workflow that has the workspace\'s own steps alone.'],
    [`${SETUP}, findings: comments`, 'findings', 'findings', NO_FINDINGS],
    [`${SETUP}, session: fresh`, 'session', 'session', 'A step with the action run takes no session.'],
    ['id: ready, action: ask', 'step: {id: ready', 'text', QUESTION],
    ['id: ready, action: ask, text: " "', 'text', 'text', QUESTION],
    [`id: ready, action: ask, text: ${'a'.repeat(501)}`, 'text', 'text', QUESTION],
    [`${READY}, executor: claude`, 'action: ask', 'action', 'Bind the action ask to an executor of the kind builtin.'],
    [`${READY}, shell: ls`, 'shell', 'shell', 'Only a step with the action run takes shell.'],
    [`${READY}, when: {fact: fix_due, equals: true}`, 'when', 'when', WHEN],
    [`${READY}, files: [out.txt]`, 'files', 'files', 'Only a step with the action run or skill takes files.'],
    [`${READY}, findings: comments`, 'findings', 'findings', NO_FINDINGS],
    [`${READY}, timeout_ms: 5000`, 'timeout_ms', 'timeout_ms', 'A step with the action ask takes no timeout_ms.'],
    [`${READS}, shell: ls`, 'shell', 'shell', 'Only a step with the action run takes shell.'],
    ['id: fix, action: run, shell: ls', 'id: fix', 'id', 'The factory has a step of its own with the ID fix. Give this step another ID.'],
  ];
  for (const [step, needle, field, message, more] of cases) {
    await inEachFile(async (file, text, load) => {
      const said = await failure(load);
      const cited = `${file}:${at(text, needle)}: ${field.startsWith('bindings') ? field : `insert_before.0.step.${field}`}: ${message}`;
      assert.ok(said.includes(cited), `${cited}\n${said.join('\n')}`);
    }, ...(more === undefined ? [] : [more]), ...readersOf(entryOf(step)));
  }
  // The place comes before the action, and a refused text beside it.
  await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [
    `${file}:${at(text, 'before: fix')}: insert_before.0.before: ${PLACED}`, `${file}:${at(text, 'step: {id: setup')}: insert_before.1.step.shell: Write the command in shell.`,
  ]), ...readersOf(entryOf('id: odd, action: message').replace('before: implement', 'before: fix'), entryOf('id: setup, action: run')));
  // The command that has the name of the step can be listed in a file below. The text of a step below is none.
  const late = differences('shared', ...readersOf(entryOf('id: go, action: run, shell: ./setup.sh')));
  assert.deepEqual(await failure(async () => effective(await sharing(differences('classic', commands('{shell: ./go.sh}')), late))), [`${DEMO_FILE}:${at(late, 'shell')}: insert_before.0.step.shell: ${LISTED}`]);
  const twice = differences('shared', ...readersOf(entryOf(SETUP)));
  assert.deepEqual(await failure(async () => effective(await sharing(differences('classic', ...readersOf(entryOf(SETUP))), twice))), [`${DEMO_FILE}:${at(twice, 'id: setup')}: insert_before.0.step.id: Duplicate node ID.`]);
});

test('a command and a question in another place of a workflow with an Implementer, bound or not, and an insert behind a step of the row: each file is told where they stand', async () => {
  const steps = { run: 'id: extra, executor: command, action: run, command: test_command, lock: null, ports: []', ask: 'id: extra, executor: builtin, action: ask, text: Are we ready?' };
  for (const [action, step] of Object.entries(steps)) {
    const bound = `bindings: {actions: {${action}: ${JSON.stringify(action === 'run' ? RUN_BINDING : ASK_BINDING)}}}`;
    for (const lines of [[], [bound]]) {
      await inEachFile(async (file, text, load) => {
        const said = await failure(load);
        assert.ok(said.includes(`${file}:${at(text, `action: ${action},`)}: insert_after.0.step.action: ${elsewhere(action)}`), said.join('\n'));
        assert.ok(!said.some((line) => line.endsWith('Unknown action.')), said.join('\n'));
      }, ...lines, ...insertOf('simplify', step));
    }
  }
  for (const [id, step] of [['setup', SETUP], ['ready', READY], ['look', READS]] as const) {
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, `after: ${id}`)}: insert_after.0.after: ${AFTER}`]), ...readersOf(entryOf(step)), ...insertOf(id, 'id: more, executor: claude, action: skill, skills: [tdd]'));
  }
  // A later file that takes Implement out of the way is the one that is cited, for each kind.
  const conditional = differences('shared', 'steps: {implement: {when: {fact: fix_due, equals: false}}}');
  const said = await failure(async () => effective(await sharing(differences('classic', ...readersOf(entryOf(SETUP), entryOf(READY))), conditional)));
  for (const action of ['run', 'ask']) {
    assert.ok(said.includes(`${DEMO_FILE}:${at(conditional, 'when')}: steps.implement.when: ${elsewhere(action)}`), said.join('\n'));
  }
});

test('no transition begins or ends at a command or a question before Implement, and a step right before Implement in a template belongs to the row, whatever its kind', () => {
  const claude = (id: string, action: string, more: object = {}): object => ({ id, executor: 'claude', action, ...more });
  const row = [{ id: 'setup', ...COMMAND_STEP, command: 'go' }, claude('look', 'skill', { skills: ['tdd'] }), { id: 'ready', executor: 'builtin', action: 'ask', text: 'Are we ready?' }];
  const template = (children: object[], from?: string, to?: string): string => JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, command: { kind: 'command', handler: 'command' }, builtin: { kind: 'builtin', handler: 'builtin' } }, commands: { go: { shell: './go.sh' } },
      actions: { implement: { executor: 'claude', handler: 'implement' }, fix: { executor: 'claude', handler: 'fix' }, skill: { executor: 'claude', handler: 'skill' }, run: RUN_BINDING, ask: ASK_BINDING },
    },
    flow: { id: 'root', kind: 'sequential', children }, ...(from === undefined ? {} : { transitions: [{ id: 'edge', from: { node: from, status: 'fail' }, to, cap: 1 }] }),
  });
  const said = (text: string): string[] => failureSync(() => buildWorkflow('own', text)).map((line) => line.replace(/^own\.yaml:\d+:\d+: /, ''));
  const whole = [...row, claude('implement', 'implement'), claude('fix', 'fix')];
  const { workflow } = buildWorkflow('own', template(whole));
  // Only the reader gets the default of a missing findings.
  assert.deepEqual(workflow.flow.children.map((node) => (node as Step).findings), [undefined, 'comments', undefined, undefined, undefined]);
  for (const id of ['setup', 'look', 'ready']) {
    assert.deepEqual(said(template(whole, id, 'fix')), [`transitions.0.from.node: ${NO_EDGE}`]);
    assert.deepEqual(said(template(whole, 'fix', id)), [`transitions.0.to: ${NO_EDGE}`]);
  }
  // One other step in between parts the row from the steps in front of it.
  assert.deepEqual(said(template([row[0]!, claude('first', 'fix'), row[2]!, claude('implement', 'implement')])), [`flow.children.0.action: ${elsewhere('run')}`]);
  // Behind Implement they are a row, which needs the step fix. Behind fix they stand apart from it.
  assert.deepEqual(said(template([claude('implement', 'implement'), row[0]!, row[2]!])), [`flow.children.1.action: ${needsFix('setup')}`, `flow.children.2.action: ${needsFix('ready')}`]);
  assert.deepEqual(said(template([claude('implement', 'implement'), claude('fix', 'fix'), row[0]!, row[2]!])), [`flow.children.2.action: ${elsewhere('run')}`, `flow.children.3.action: ${elsewhere('ask')}`]);
  const behindIt = [claude('implement', 'implement'), row[0]!, row[2]!, claude('fix', 'fix', { when: { fact: 'fix_due', equals: true } })];
  const declared = (text: string): string => JSON.stringify({ ...JSON.parse(text) as object, facts: ['fix_due'] });
  assert.equal(buildWorkflow('own', declared(template(behindIt))).workflow.transitions, undefined);
  for (const id of ['setup', 'ready']) {
    assert.deepEqual(said(declared(template(behindIt, id, 'fix'))), [`transitions.0.from.node: ${NO_ROW_EDGE}`]);
    assert.deepEqual(said(declared(template(behindIt, 'fix', id))), [`transitions.0.to: ${NO_ROW_EDGE}`]);
  }
});

test('an action before Implement with another handler: refused at the binding of skill, run and ask, in the file that writes it, be it the inserting one, one below or a later one, and at the step for another name', async () => {
  const outside = { skill: '{executor: claude, handler: claude_review}', run: '{executor: command, handler: tests}', ask: '{executor: human, handler: ask}' };
  const steps = { skill: READS, run: SETUP, ask: READY };
  for (const action of ['skill', 'run', 'ask'] as const) {
    const [binds, inserts] = [`bindings: {actions: {${action}: ${outside[action]}}}`, readersOf(entryOf(`${steps[action]}, optional: true`))];
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, 'handler')}: bindings.actions.${action}.handler: ${ONLY_KINDS}`]), binds, ...inserts);
    const [below, above] = [differences('classic', binds), differences('shared', ...inserts)];
    assert.deepEqual(await failure(async () => effective(await sharing(below, above))), [`${SHARED_FILE}:${at(below, 'handler')}: bindings.actions.${action}.handler: ${ONLY_KINDS}`]);
    // The later file binds it, also when the step is off.
    for (const off of [[], [`steps: {${steps[action].split(',')[0]!.slice('id: '.length)}: {enabled: false}}`]]) {
      const later = differences('shared', binds, ...off);
      const said = await failure(async () => effective(await sharing(differences('classic', ...inserts), later)));
      assert.ok(said.includes(`${DEMO_FILE}:${at(later, 'handler')}: bindings.actions.${action}.handler: ${ONLY_KINDS}`), said.join('\n'));
    }
  }
  // A later file gives the step the action run, which a file below has bound to another handler.
  const [below, later] = [differences('classic', `bindings: {actions: {run: ${outside.run}}}`, ...readersOf(entryOf(READS))), differences('shared', 'steps: {look: {action: run}}')];
  const taken = await failure(async () => effective(await sharing(below, later)));
  assert.ok(taken.includes(`${SHARED_FILE}:${at(below, 'handler')}: bindings.actions.run.handler: ${ONLY_KINDS}`), taken.join('\n'));
  for (const more of [[], ['bindings: {actions: {study: {executor: claude, handler: claude_review}}}']]) {
    await inEachFile(async (file, text, load) => assert.deepEqual(await failure(load), [`${file}:${at(text, 'action: study')}: insert_before.0.step.action: ${ONLY_KINDS}`]), ...more, ...readersOf(entryOf(READS.replace('action: skill', 'action: study'))));
  }
  // No file and no template binds skill: there is no binding to cite.
  const bare = JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement' }] },
  });
  const text = differences('own', ...readersOf(entryOf(READS)));
  assert.deepEqual(failureSync(() => buildWorkflow('own', bare, { workspace: 'demo', text })), [`${DEMO_FILE}:${at(text, 'action: skill')}: insert_before.0.step.action: ${ONLY_KINDS}`]);
});

test('a later file changes a step before Implement by its ID, but none makes it another kind, by its action or by its binding, also when it is off and beside other faults', async () => {
  const kinds = {
    skill: { step: `${READS}, optional: true`, id: 'look', binding: '{executor: claude, handler: skill}' },
    run: { step: `${SETUP}, optional: true`, id: 'setup', binding: '{executor: command, handler: run}' },
    ask: { step: `${READY}, optional: true`, id: 'ready', binding: '{executor: builtin, handler: question}' },
  };
  const names = ['skill', 'run', 'ask'] as const;
  const row = differences('classic', ...readersOf(...names.map((name) => entryOf(kinds[name].step))));
  // The later file is the workspace's over the shared settings or over its own file, or that own file.
  const under: Array<[later: string, base: string, files: Record<string, string>]> = [
    [DEMO_FILE, 'shared', { '_shared.yaml': row }], [CAREFUL_FILE, 'shared', { '_shared.yaml': row }], [DEMO_FILE, 'careful', { 'demo/careful.yaml': row }],
  ];
  for (const [file, base, files] of under) {
    const load = async (text: string): Promise<Template> => {
      const root = await worldOf({ ...files, [file.slice('workflows/'.length)]: text });
      return file === CAREFUL_FILE ? (await loadChosen(root)).workflow : effective(root);
    };
    const refused = async (needle: string, field: string, message: string, ...lines: string[]): Promise<string[]> => {
      const text = differences(base, ...lines);
      const said = await failure(() => load(text));
      const cited = `${file}:${at(text, needle)}: ${field}: ${message}`;
      assert.ok(said.includes(cited), `${cited}\n${said.join('\n')}`);
      return said;
    };
    for (const name of names) {
      const { id } = kinds[name];
      for (const other of names.filter((each) => each !== name)) {
        for (const off of ['', ', enabled: false']) {
          await refused('action', `steps.${id}.action`, staysA(id, name), `steps: {${id}: {action: ${other}${off}}}`);
          await refused('handler', `bindings.actions.${name}.handler`, staysA(id, name), `bindings: {actions: {${name}: ${kinds[other].binding}}}`, ...(off === '' ? [] : [`steps: {${id}: {enabled: false}}`]));
        }
      }
      // Beside a fault of the merge, and beside one that the result has.
      const another = name === 'run' ? 'ask' : 'run';
      const merged = await refused('action', `steps.${id}.action`, staysA(id, name), `steps: {${id}: {action: ${another}}, nowhere: {effort: low}}`);
      assert.ok(merged.some((line) => line.endsWith('steps.nowhere: Unknown template step.')), merged.join('\n'));
      const result = await refused('action', `steps.${id}.action`, staysA(id, name), `steps: {${id}: {action: ${another}}, mr_text: {when: {fact: nowhere, equals: true}}}`);
      assert.ok(result.some((line) => line.endsWith('Undeclared fact.')), result.join('\n'));
    }
    // The fields of the other kind may even fit.
    await refused('action', 'steps.setup.action', staysA('setup', 'run'), 'steps: {setup: {action: skill, executor: claude, skills: [tdd]}}');
    // Another name for the same handler is no other kind, by a new binding or by the action.
    const renamed = await load(differences(base, 'bindings: {actions: {launch: {executor: command, handler: run}, query: {executor: builtin, handler: question}}}', 'steps: {setup: {action: launch, timeout_ms: 1000}, ready: {action: query}}'));
    assert.deepEqual(renamed.flow.children.slice(0, 4).map((node) => [node.id, (node as Step).action, (node as Step).timeout_ms]), [['look', 'skill', undefined], ['setup', 'launch', 1000], ['ready', 'query', undefined], ['implement', 'implement', undefined]]);
    const off = await load(differences(base, 'steps: {look: {enabled: false}, setup: {enabled: false}, ready: {enabled: false}}'));
    assert.deepEqual(off.flow.children.slice(0, 4).map((node) => [node.id, (node as Step).enabled]), [['look', false], ['setup', false], ['ready', false], ['implement', undefined]]);
  }
  const always = differences('classic', ...readersOf(entryOf(SETUP)));
  const text = differences('shared', 'steps: {setup: {enabled: false}}');
  assert.deepEqual(await failure(async () => effective(await sharing(always, text))), [`${DEMO_FILE}:${at(text, 'enabled')}: steps.setup.enabled: Only an optional step can be disabled.`]);
});

test('a later file that gives a step before Implement an action that no file and no template binds is refused at that action, by its name alone it is no other kind, also when it is off', async () => {
  const steps = { run: [SETUP, 'setup'], ask: [READY, 'ready'], skill: [READS, 'look'] } as const;
  const check = (said: string[], file: string, text: string, id: string): void => {
    assert.ok(said.includes(`${file}:${at(text, 'action')}: steps.${id}.action: ${ONLY_KINDS}`), said.join('\n'));
    assert.ok(!said.some((line) => line.includes('stays a step with the action')), said.join('\n'));
  };
  // The classic template binds skill, and a row of one kind leaves run or ask unbound.
  for (const [name, other] of [['run', 'ask'], ['ask', 'run'], ['skill', 'run'], ['skill', 'ask'], ['run', 'nowhere']] as const) {
    const [step, id] = steps[name];
    const row = differences('classic', ...readersOf(entryOf(`${step}, optional: true`)));
    for (const off of ['', ', enabled: false']) {
      for (const [file, base, files] of [[DEMO_FILE, 'shared', { '_shared.yaml': row }], [CAREFUL_FILE, 'shared', { '_shared.yaml': row }], [DEMO_FILE, 'careful', { 'demo/careful.yaml': row }]] as const) {
        const text = differences(base, `steps: {${id}: {action: ${other}${off}}}`);
        const root = await worldOf({ ...files, [file.slice('workflows/'.length)]: text });
        check(await failure(async () => (file === CAREFUL_FILE ? (await loadChosen(root)).workflow : effective(root))), file, text, id);
      }
    }
  }
  // A template without skill. The own file that changes the step stands over the settings that insert it.
  const bare = JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { implement: { executor: 'claude', handler: 'implement' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'implement' }] },
  });
  for (const name of ['run', 'ask'] as const) {
    const [step, id] = steps[name];
    for (const off of ['', ', enabled: false']) {
      const text = differences('default', `steps: {${id}: {action: skill${off}}}`);
      const inserting = { workspace: 'demo', text: differences('own', ...readersOf(entryOf(`${step}, optional: true`))) };
      check(failureSync(() => buildWorkflow('own', bare, inserting, undefined, { workspace: 'demo', id: 'careful', text })), CAREFUL_FILE, text, id);
    }
  }
});

test('a command and a question before Implement on the Workflow page:their place, no file and no choices, and the question as it is asked', async () => {
  const text = differences('classic', ...readersOf(entryOf(`${SETUP}, optional: true`), entryOf(`${READY}, optional: true`)));
  for (const view of [
    projectWorkflowView('demo', await loadWorkflow('demo', await settings(text)), ENTRY, VIEW_CONFIG), projectWorkflowView('_shared', await loadWorkflow(undefined, await sharing(text)), undefined, VIEW_CONFIG),
    projectWorkflowView('demo', await loadChosen(await worldOf({ 'demo/careful.yaml': text })), ENTRY, VIEW_CONFIG),
  ]) {
    const steps = view.nodes.filter((node) => node.type === 'step').slice(0, 2);
    assert.deepEqual(steps.map(({ id, origin, added_in, overlay_paths, question, action_handler, executor_kind, findings }) => [id, origin, added_in, overlay_paths, question, action_handler, executor_kind, findings]), [
      ['setup', 'inserted', null, ['insert_before[].step'], null, 'run', 'command', null], ['ready', 'inserted', null, ['insert_before[].step'], 'Are we ready?', 'question', 'builtin', null],
    ]);
    assert.deepEqual(Object.keys(view.choices!).filter((key) => /^steps\.(?:setup|ready)\./.test(key)), []);
  }
});

test('sf workflow validate prints the filled-in steps before Implement without a warning for them, and the quality floor counts neither a command nor a question', async () => {
  const { root, validate } = await ownWorld(undefined, { test_command: 'npm test' });
  const lines = readersOf(entryOf(SETUP), entryOf(READY));
  await putOwn(root, differences('classic', ...lines), 'careful');
  await writeFile(join(root, DEMO_FILE), differences('classic', ...lines));
  for (const { status, lines: warnings, stdout } of [validate('careful'), validate()]) {
    assert.deepEqual([status, warnings], [0, []]);
    for (const printed of stdout.split(/^---$/mu)) {
      assert.deepEqual((parseYaml(printed) as Template).flow.children.slice(0, 2), [{ id: 'setup', ...COMMAND_STEP, command: 'setup' }, { id: 'ready', action: 'ask', executor: 'builtin', text: 'Are we ready?' }]);
    }
  }
  assert.deepEqual(await floorAt(extendingClassic(...REVIEWERS_OFF, ...lines)), await floorAt(extendingClassic(...REVIEWERS_OFF)));
});
