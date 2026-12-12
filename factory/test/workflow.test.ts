// Workflow files (src/workflow.ts, src/workflow-graph.ts, src/workflow-schema.ts) and sf workflow
// validate (src/workflow-cli.ts): the classic template pinned (tree, settings, caps), the JSON
// Schema file pinned to the runtime schema byte for byte, the overlay merge (fallback, whole
// replacement, isolation, null clears, protected fields, toggles, inserts and their order), the
// safe YAML read, the binding, effort, graph and resume checks with the file, line, column and
// field each diagnostic cites, and the built CLI run from a temporary folder with its own settings
// folder: help, exact YAML, diagnostics, registry errors and exit codes 0, 1 and 2.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWorkflow, formatDiagnostic, loadWorkflow, WorkflowError, workflowYaml } from '../src/workflow.js';
import { workflowJsonSchema } from '../src/workflow-schema.js';
import { E2E_FIX_ROUNDS } from '../src/e2e-command.js';
import { TEST_FIX_ROUNDS } from '../src/test-command.js';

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
    '    run: {executor: sh, handler: run}',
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
  assert.deepEqual(workflow.flow, {
    id: 'job', kind: 'sequential', children: [
      { id: 'implement', executor: 'claude', action: 'implement', model: null, session: 'fresh' },
      { id: 'fix', executor: 'claude', action: 'fix', model: null, when: when('fix_due'), session: { resume: 'implement' } },
      {
        id: 'review_round', kind: 'parallel', join: 'all_pass', children: [
          { id: 'claude_review', executor: 'claude', action: 'claude_review', model: null, effort: null, when: when('claude_review_eligible'), session: 'fresh', optional: true, floor: 'review' },
          { id: 'codex_gate', executor: 'codex', action: 'codex_gate', model: null, effort: null, timeout_ms: null, when: when('gate_eligible'), optional: true, floor: 'review' },
        ],
      },
      { id: 'review_stop', executor: 'human', action: 'review_stop', when: when('review_enabled', false) },
      { id: 'clean', executor: 'builtin', action: 'clean' },
      { id: 'simplify', executor: 'claude', action: 'simplify', model: null, effort: null, when: when('simplify_due'), session: 'fresh', optional: true },
      {
        id: 'delivery', kind: 'sequential', children: [
          {
            id: 'mr_prep', kind: 'parallel', join: 'all_pass', children: [
              { id: 'tests', executor: 'command', action: 'tests', timeout_ms: null, when: when('tests_configured'), floor: 'tests', command: 'tests', lock: null, ports: [] },
              { id: 'e2e', executor: 'command', action: 'e2e', timeout_ms: null, when: when('e2e_configured'), floor: 'e2e', command: 'e2e', lock: null, ports: [] },
              { id: 'mr_text', executor: 'claude', action: 'mr_text', model: null, session: { resume: 'implement' } },
            ],
          },
          { id: 'last_review', executor: 'claude', action: 'last_review', model: null, effort: null, timeout_ms: 600_000, when: when('last_review_configured'), session: 'fresh', optional: true, floor: 'review' },
        ],
      },
      { id: 'commit', executor: 'builtin', action: 'commit' },
      { id: 'handover', executor: 'builtin', action: 'handover', when: when('handover_due'), optional: true },
    ],
  });
  assert.deepEqual(workflow.facts, ['fix_due', 'claude_review_eligible', 'gate_eligible', 'review_enabled', 'simplify_due', 'tests_configured', 'e2e_configured', 'last_review_configured', 'handover_due']);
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
    mr_text: { executor: 'claude', handler: 'mr_text', settings: implementer },
    last_review: { executor: 'claude', handler: 'last_review', settings: { ...reviewer, skill: 'last_review_skill' } },
    commit: { executor: 'builtin', handler: 'commit' },
    handover: { executor: 'builtin', handler: 'handover', settings: { mode: 'handoff', default_mode: 'SF_HANDOFF' } },
  });
  assert.deepEqual(workflow.bindings.commands, { tests: { setting: 'test_command' }, e2e: { setting: 'e2e_command' } });
  assert.deepEqual({ iterations: workflow.limits.iterations, cost_usd: workflow.limits.cost_usd, codex_tokens: workflow.limits.codex_tokens }, { iterations: null, cost_usd: null, codex_tokens: null });
  assert.deepEqual(workflow.transitions, [
    { id: 'review_fix', from: { node: 'review_round', status: 'findings' }, to: 'fix', cap: { setting: 'SF_MAX_ITERATIONS' } },
    { id: 'simplify_failed', from: { node: 'simplify', status: 'fail' }, to: 'delivery' },
    { id: 'tests_fix', from: { node: 'tests', status: 'fail' }, to: 'fix', cap: TEST_FIX_ROUNDS },
    { id: 'e2e_fix', from: { node: 'e2e', status: 'fail' }, to: 'fix', cap: E2E_FIX_ROUNDS },
  ]);
  assert.deepEqual([TEST_FIX_ROUNDS, E2E_FIX_ROUNDS], [2, 2]);
});

test('the JSON Schema file is the runtime schema\'s, byte for byte: Draft 2020-12, its $id, a oneOf of template and overlay', async () => {
  const schema = workflowJsonSchema();
  const file = await readFile(join(PACKAGE, 'workflows', 'workflow-v1.schema.json'), 'utf8');
  assert.equal(file, `${JSON.stringify(schema, null, 2)}\n`, 'workflows/workflow-v1.schema.json is stale: npm run workflow-schema');
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'urn:software-factory:workflow:v1');
  const options = schema.oneOf as { required: string[] }[];
  assert.equal(options.length, 2);
  assert.deepEqual(options[0]!.required, ['schema_version', 'id', 'bindings', 'limits', 'flow']);
  assert.deepEqual(options[1]!.required, ['schema_version', 'extends']);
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
  assert.equal(portsLists.length, 3, 'a template step\'s, a patch\'s and an inserted step\'s ports');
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
  assert.equal(classic.workflow.flow.children.length, 9);
  assert.equal((classic.workflow.flow.children[1] as { model: unknown }).model, null);
});

test('null clears a nullable field, a field is replaced whole, and null on any other field is refused at its line', async () => {
  const overlay = 'schema_version: 1\nextends: classic\nsteps:\n  last_review:\n    timeout_ms: null\n    model: opus\n    when: {not: {fact: fix_due, equals: true}}\n  tests:\n    lock: e2e\n    ports: [9000]\n';
  const { workflow } = await loadWorkflow('demo', await settings(overlay));
  const delivery = workflow.flow.children[6] as unknown as { children: [{ children: Record<string, unknown>[] }, Record<string, unknown>] };
  assert.equal(delivery.children[1].timeout_ms, null);
  assert.equal(delivery.children[1].model, 'opus');
  assert.deepEqual(delivery.children[1].when, { not: { fact: 'fix_due', equals: true } });
  assert.equal(delivery.children[0].children[0]!.lock, 'e2e');
  assert.deepEqual(delivery.children[0].children[0]!.ports, [9000]);
  const refused = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    escalate: null\n    principles: null\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'escalate')}: steps.implement.escalate: Expected boolean.`,
    `workflows/demo.yaml:${at(refused, 'principles')}: steps.implement.principles: Expected array.`,
  ]);
});

test('protected fields: skills, optional, floor, id and kind cannot be patched; a patch names a template step, never a group or an insert', async () => {
  const fields = 'schema_version: 1\nextends: classic\nsteps:\n  tests:\n    floor: review\n    optional: true\n    skills: [x]\n    id: other\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(fields))), [
    `workflows/demo.yaml:${at(fields, 'floor')}: steps.tests.floor: Unknown field.`,
    `workflows/demo.yaml:${at(fields, 'optional')}: steps.tests.optional: Unknown field.`,
    `workflows/demo.yaml:${at(fields, 'skills')}: steps.tests.skills: Unknown field.`,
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

test('an inserted step may declare skills, and can be off only with its own optional: true', async () => {
  const ok = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: lint, executor: builtin, action: clean, skills: [lint-rules], optional: true, enabled: false}\n';
  const { workflow } = await loadWorkflow('demo', await settings(ok));
  assert.deepEqual(workflow.flow.children[5], { id: 'lint', executor: 'builtin', action: 'clean', skills: ['lint-rules'], optional: true, enabled: false });
  const refused = 'schema_version: 1\nextends: classic\ninsert_after:\n  - after: clean\n    step: {id: lint, executor: builtin, action: clean, skills: [lint-rules], enabled: false}\n';
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await settings(refused))), [
    `workflows/demo.yaml:${at(refused, 'enabled')}: insert_after.0.step.enabled: Only an optional step can be disabled.`,
  ]);
});

test('insert order: after the same anchor in declaration order, each insert followed at once by those anchored on it; anchors are earlier steps of sequential groups', async () => {
  const step = (id: string): string => `{id: ${id}, executor: builtin, action: clean}`;
  const text = `schema_version: 1\nextends: classic\ninsert_after:\n  - {after: clean, step: ${step('s1')}}\n  - {after: s1, step: ${step('s2')}}\n  - {after: clean, step: ${step('s3')}}\n  - {after: s2, step: ${step('s4')}}\n  - {after: last_review, step: ${step('s5')}}\n  - {after: handover, step: ${step('s6')}}\n`;
  const { workflow } = await loadWorkflow('demo', await settings(text));
  assert.deepEqual(workflow.flow.children.map((child) => child.id), ['implement', 'fix', 'review_round', 'review_stop', 'clean', 's1', 's2', 's4', 's3', 'simplify', 'delivery', 'commit', 'handover', 's6']);
  assert.deepEqual((workflow.flow.children[10] as { children: { id: string }[] }).children.map((child) => child.id), ['mr_prep', 'last_review', 's5']);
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
    '      handler: run',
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
function sf(args: string[], config: string): { status: number | null; stdout: string; stderr: string } {
  const cwd = join(temp, `cwd-${counter++}`);
  mkdirSync(join(cwd, 'home'), { recursive: true });
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(cwd, 'home'), XDG_CONFIG_HOME: join(cwd, 'home', '.config'), SF_CONFIG_DIR: config, SF_STATE_DIR: join(cwd, 'state') };
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function registered(text?: string, registry = '{"workspaces":{"demo":{"read_checkout":"/nonexistent"}}}'): Promise<string> {
  const root = await settings(text);
  await writeFile(join(root, 'workspaces.json'), registry);
  return root;
}

test('sf workflow validate: the effective workflow as YAML, exit 0, before the environment file is read', async () => {
  const config = await registered('schema_version: 1\nextends: classic\nsteps:\n  implement: {model: opus}\n  last_review: {timeout_ms: null}\n');
  await writeFile(join(config, 'auth.env'), 'not a KEY=VALUE line\n');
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
  for (const args of [['workflow'], ['workflow', 'validate'], ['workflow', 'check', 'demo'], ['workflow', 'validate', 'demo', 'extra'], ['workflow', 'validate', 'Bad_Name'], ['workflow', 'validate', '../demo'], ['workflow', 'validate', '--help']]) {
    const result = sf(args, config);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^sf: (workflow needs validate <workspace>\.|the workspace name must be .+\.)\n\nUsage:\n/, args.join(' '));
    assert.ok(result.stderr.includes('\n  sf workflow validate <workspace>  '), args.join(' '));
  }
  const help = sf(['help'], config);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('\n  sf workflow validate <workspace>                      Check the workspace\'s workflow'));
});
