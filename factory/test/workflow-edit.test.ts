// One value of a workspace's workflow file changed in its text (src/workflow-edit.ts): a model, an
// effort, a switch, who checks or the rounds replaced, added at its place or given back, every other
// byte kept (comments, order, line ends, a missing final newline), and each refusal with its sentence
// and its line. And the place each line of such a text belongs to.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { changeWorkflowText, WORKFLOW_VALUE_PATTERN, type WorkflowValue, workflowPlaces } from '../src/workflow-edit.js';

const TEMPLATE = readFileSync(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
const HEAD = 'schema_version: 1\nextends: classic\n';

const changed = (content: string, at: string, value: WorkflowValue | null): string => {
  const result = changeWorkflowText(content, at, value);
  assert.ok('content' in result, `not changed: ${JSON.stringify(result)}`);
  return result.content;
};
const refused = (content: string, at: string, value: WorkflowValue | null): string => {
  const result = changeWorkflowText(content, at, value);
  assert.ok('refused' in result, `changed: ${JSON.stringify(result)}`);
  return result.refused;
};
const crlf = (text: string): string => text.replaceAll('\n', '\r\n');

type Node = EffectiveWorkflow['flow'] | EffectiveWorkflow['flow']['children'][number];
const loaded = (text: string): EffectiveWorkflow => buildWorkflow('classic', TEMPLATE, { workspace: 'app', text }).workflow;
// A step of the workflow the loader builds from the text over the shipped template.
function loadedStep(text: string, id: string): { model?: string | null | undefined; effort?: string | null | undefined; enabled?: boolean | undefined } {
  const find = (node: Node): object | undefined => (node.id === id ? node : 'children' in node ? node.children.map(find).find((found) => found !== undefined) : undefined);
  return find(loaded(text).flow) as object;
}
// A planning stage of that workflow.
const loadedStage = (text: string, id: string): object | undefined => loaded(text).planning?.stages.find((stage) => stage.id === id);

const CUSTOM = `insert_after:
  - after: implement
    step:
      id: tidy # ours
      executor: claude
      action: skill
      skills: [tidy]
      # the big one
      model: opus
`;

test('a plain value, a quoted one and one with a comment on its line are replaced and nothing else differs, with CRLF and without a final newline too', () => {
  const file = `${HEAD}# ours\nsteps:\n  implement:\n    model: opus\n    effort: "high" # was medium\n  fix: # small\n    effort:   'low'   # c\n`;
  for (const [form, text] of [['LF', file], ['CRLF', crlf(file)], ['no final newline', file.slice(0, -1)], ['a byte order mark', `\uFEFF${file}`]] as const) {
    assert.equal(changed(text, 'steps.implement.model', 'claude-opus-5-6[1m]'), text.replace('opus', 'claude-opus-5-6[1m]'), form);
    assert.equal(changed(text, 'steps.implement.effort', 'max'), text.replace('"high"', 'max'), form);
    assert.equal(changed(text, 'steps.fix.effort', 'medium'), text.replace("'low'", 'medium'), form);
  }
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    effort: low`, 'steps.fix.effort', 'high'), `${HEAD}steps:\n  fix:\n    effort: high`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    effort: # mine\n`, 'steps.fix.effort', 'high'), `${HEAD}steps:\n  fix:\n    effort: high # mine\n`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    effort:\n      low\n`, 'steps.fix.effort', 'high'), `${HEAD}steps:\n  fix:\n    effort:\n      high\n`);
  const planning = `${HEAD}planning:\n  task_check:\n    claude: { model: a }\n    codex:\n      model: gpt-6\n  plan_revision:\n    effort: low\n`;
  assert.equal(changed(planning, 'planning.task_check.codex.model', 'gpt-7'), planning.replace('gpt-6', 'gpt-7'));
  assert.equal(changed(planning, 'planning.plan_revision.effort', 'high'), planning.replace('low', 'high'));
});

test('a name gets quotes only where YAML would read it as something else, and the loader reads each as that name', () => {
  for (const [name, written] of [['claude-opus-5-6[1m]', 'claude-opus-5-6[1m]'], ['null', '"null"'], ['123', '"123"'], ['x:', '"x:"'], ['true', '"true"'], ['1e3', '"1e3"'], ['yes', 'yes'], ['a:b/c', 'a:b/c']] as const) {
    const text = changed(HEAD, 'steps.implement.model', name);
    assert.equal(text, `${HEAD}steps:\n  implement:\n    model: ${written}\n`);
    assert.equal(loadedStep(text, 'implement').model, name);
    assert.equal(loadedStep(changed(`${HEAD}steps:\n  implement:\n    model: 'opus'\n`, 'steps.implement.model', name), 'implement').model, name);
  }
  // An effort's word is the loader's to judge; here it only stays one word.
  for (const word of ['*a', '&a', '!a b', '', 'a # b', '- a']) {
    assert.equal(changed(HEAD, 'steps.fix.effort', word), `${HEAD}steps:\n  fix:\n    effort: "${word}"\n`);
  }
});

test('what is missing is added: the block at the end, before a closing ..., the step after the last step, the field after the last field', () => {
  assert.equal(changed(HEAD, 'steps.fix.effort', 'low'), `${HEAD}steps:\n  fix:\n    effort: low\n`);
  assert.equal(changed(HEAD, 'planning.task_check.codex.effort', 'low'), `${HEAD}planning:\n  task_check:\n    codex:\n      effort: low\n`);
  assert.equal(changed(HEAD, 'planning.plan_revision.model', 'gpt-6'), `${HEAD}planning:\n  plan_revision:\n    model: gpt-6\n`);
  assert.equal(changed(HEAD.slice(0, -1), 'steps.fix.effort', 'low'), `${HEAD}steps:\n  fix:\n    effort: low`);
  assert.equal(changed(crlf(HEAD), 'steps.fix.effort', 'low'), crlf(`${HEAD}steps:\n  fix:\n    effort: low\n`));
  assert.equal(changed(`${HEAD}# the end\n`, 'steps.fix.effort', 'low'), `${HEAD}# the end\nsteps:\n  fix:\n    effort: low\n`);
  assert.equal(changed(`---\n${HEAD}...\n# after\n`, 'steps.fix.effort', 'low'), `---\n${HEAD}steps:\n  fix:\n    effort: low\n...\n# after\n`);
  assert.equal(changed(`${HEAD}...`, 'steps.fix.effort', 'low'), `${HEAD}steps:\n  fix:\n    effort: low\n...`);

  // Keys that stand there without entries take their first one.
  assert.equal(changed(`${HEAD}steps: # mine\nlimits:\n  cost_usd: 5\n`, 'steps.fix.effort', 'low'), `${HEAD}steps: # mine\n  fix:\n    effort: low\nlimits:\n  cost_usd: 5\n`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    # none\n  simplify:\n    enabled: true\n`, 'steps.fix.effort', 'low'),
    `${HEAD}steps:\n  fix:\n    effort: low\n    # none\n  simplify:\n    enabled: true\n`);

  // A step after the last step, a field after the last field, each at its neighbours' indent.
  const file = `${HEAD}steps:\n    implement:\n        effort: high # c\n        # model: x\n\n    simplify:\n        enabled: true # on\n\nlimits:\n    cost_usd: 5\n`;
  assert.equal(changed(file, 'steps.implement.model', 'opus'), file.replace('high # c\n', 'high # c\n        model: opus\n'));
  assert.equal(changed(file, 'steps.fix.effort', 'low'), file.replace('true # on\n', 'true # on\n    fix:\n        effort: low\n'));
  assert.equal(changed(file, 'planning.plan_revision.effort', 'low'), `${file}planning:\n    plan_revision:\n        effort: low\n`);
  const block = `${HEAD}planning:\n  task_check:\n    claude:\n      model: opus\n    enabled: true\n`;
  assert.equal(changed(block, 'planning.task_check.claude.effort', 'low'), block.replace('model: opus\n', 'model: opus\n      effort: low\n'));
  assert.equal(changed(block, 'planning.task_check.codex.effort', 'low'), `${block}    codex:\n      effort: low\n`);
  // After a last entry that is a list or a text of several lines.
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    skills:\n      - a\n      - b # last\n`, 'steps.fix.effort', 'low'), `${HEAD}steps:\n  fix:\n    skills:\n      - a\n      - b # last\n    effort: low\n`);
  assert.equal(changed(`${HEAD}steps:\n  e2e:\n    when: |\n      a\n      b\n`, 'steps.fix.effort', 'low'), `${HEAD}steps:\n  e2e:\n    when: |\n      a\n      b\n  fix:\n    effort: low\n`);
});

test('a step this file adds is changed in its entry of insert_after, every other step under steps', () => {
  const file = `${HEAD}${CUSTOM}`;
  assert.equal(changed(file, 'steps.tidy.model', 'sonnet'), file.replace('model: opus', 'model: sonnet'));
  assert.equal(changed(file, 'steps.tidy.effort', 'low'), `${file}      effort: low\n`);
  assert.equal(changed(file, 'steps.tidy.model', null), file.replace('      model: opus\n', ''));
  assert.equal(changed(file, 'steps.fix.effort', 'low'), `${file}steps:\n  fix:\n    effort: low\n`);
  assert.equal(loadedStep(changed(file, 'steps.tidy.effort', 'low'), 'tidy').effort, 'low');
});

test('a switch, who checks and the rounds are changed, added and given back at each place, the switches and the number as such, and the loader reads them so', () => {
  const file = `${HEAD}# ours\nsteps:\n  simplify: # small\n    enabled: true # for now\n    effort: low\nplanning:\n  task_check:\n    enabled: true # daily\n    executor: "both" # two\n  plan_revision:\n    enabled: true # with it\n    rounds: 3 # enough\n# end\n`;
  for (const [at, before, value, after] of [
    ['steps.simplify.enabled', 'enabled: true # for now', false, 'enabled: false # for now'], ['planning.task_check.enabled', 'enabled: true # daily', false, 'enabled: false # daily'],
    ['planning.task_check.executor', '"both" # two', 'claude', 'claude # two'], ['planning.plan_revision.enabled', 'enabled: true # with it', false, 'enabled: false # with it'],
    ['planning.plan_revision.rounds', '3 # enough', 2, '2 # enough'],
  ] as const) {
    for (const text of [file, crlf(file), file.slice(0, -1)]) {
      assert.equal(changed(text, at, value), text.replace(before, after), at);
    }
  }
  // Given back, a line leaves its comment alone.
  assert.equal(changed(file, 'planning.plan_revision.rounds', null), file.replace('    rounds: 3 # enough\n', '    # enough\n'));
  assert.equal(changed(`${HEAD}steps:\n  simplify:\n    enabled: false\n`, 'steps.simplify.enabled', null), HEAD);

  // Four choices one after the other in a new file, in this order.
  let text = HEAD;
  for (const [at, value] of [['steps.simplify.enabled', false], ['planning.task_check.executor', 'claude'], ['planning.plan_revision.rounds', 2], ['planning.plan_revision.enabled', true]] as const) {
    text = changed(text, at, value);
  }
  assert.equal(text, `${HEAD}steps:\n  simplify:\n    enabled: false\nplanning:\n  task_check:\n    executor: claude\n  plan_revision:\n    rounds: 2\n    enabled: true\n`);
  const off = changed(text, 'planning.task_check.enabled', false);
  assert.equal(off, text.replace('executor: claude\n', 'executor: claude\n    enabled: false\n'));
  assert.equal(loadedStep(off, 'simplify').enabled, false);
  const check = loadedStage(off, 'task_check') as { enabled?: unknown; executor?: unknown };
  assert.deepEqual([check.enabled, check.executor], [false, 'claude']);
  const revision = loadedStage(off, 'plan_revision') as { enabled?: unknown; rounds?: unknown };
  assert.deepEqual([revision.enabled, revision.rounds], [true, 2]);

  // An added step in its entry of insert_after, another one under steps.
  const added = `${HEAD}${CUSTOM}      optional: true\n`;
  const without = changed(added, 'steps.tidy.enabled', false);
  assert.equal(without, `${added}      enabled: false\n`);
  assert.equal(loadedStep(without, 'tidy').enabled, false);
  assert.equal(changed(without, 'steps.tidy.enabled', true), `${added}      enabled: true\n`);
  assert.equal(changed(without, 'steps.tidy.enabled', null), added);
  assert.equal(changed(added, 'steps.simplify.enabled', false), `${added}steps:\n  simplify:\n    enabled: false\n`);
});

test('a value given back: its line goes, then each key above it with nothing left; comments stay, and a file without the value stays as it is', () => {
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    # cheaper for small repairs\n    effort: low # was medium\n  simplify:\n    enabled: false\n`, 'steps.fix.effort', null),
    `${HEAD}steps:\n    # cheaper for small repairs\n    # was medium\n  simplify:\n    enabled: false\n`);
  assert.equal(changed(`${HEAD}steps: # ours\n  # the repairs\n  fix: # small\n    effort: low\n# end\n`, 'steps.fix.effort', null), `${HEAD}# ours\n  # the repairs\n  # small\n# end\n`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    model: opus\n    effort: low\n`, 'steps.fix.effort', null), `${HEAD}steps:\n  fix:\n    model: opus\n`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    model: null\n`, 'steps.fix.model', null), HEAD);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    model: # none\n    effort: low\n`, 'steps.fix.model', null), `${HEAD}steps:\n  fix:\n    # none\n    effort: low\n`);
  assert.equal(changed(`${HEAD}steps:\n  fix:\n    effort: # a\n      # b\n      low # c\n    model: opus\n`, 'steps.fix.effort', null), `${HEAD}steps:\n  fix:\n    # a\n      # b\n      # c\n    model: opus\n`);
  assert.equal(changed(`steps:\n  fix:\n    effort: low\n${HEAD}`, 'steps.fix.effort', null), HEAD);
  const planning = `${HEAD}planning:\n  task_check:\n    codex:\n      effort: low\n  approval:\n    mode: required\n`;
  assert.equal(changed(planning, 'planning.task_check.codex.effort', null), `${HEAD}planning:\n  approval:\n    mode: required\n`);
  // Not in the file: nothing changes, also where a {…} on the way lacks it.
  for (const text of [HEAD, planning, `${HEAD}steps: {}\n`, `${HEAD}steps:\n  fix: { effort: low }\n`, `${HEAD}steps:\n`]) {
    assert.equal(changed(text, 'steps.fix.model', null), text);
  }
});

test('a value added and given back leaves the text byte for byte', () => {
  const base = `# head\n${HEAD}\nsteps:\n  # a\n  simplify: # b\n    enabled: false # c\n\n# tail\n\n`;
  for (const text of [HEAD, HEAD.slice(0, -1), `${HEAD}\n\n`, `${HEAD}...\n`, base, base.trimEnd(), `${HEAD}${CUSTOM}`, `${HEAD}${CUSTOM}`.slice(0, -1)]) {
    for (const form of [text, crlf(text), `\uFEFF${text}`]) {
      for (const [at, value] of [
        ['steps.fix.effort', 'low'], ['steps.simplify.effort', 'low'], ['steps.tidy.effort', 'low'], ['planning.task_check.claude.model', 'low'], ['planning.plan_revision.effort', 'low'],
        ['steps.last_review.enabled', false], ['steps.tidy.enabled', false], ['planning.task_check.enabled', false], ['planning.task_check.executor', 'both'],
        ['planning.plan_revision.enabled', true], ['planning.plan_revision.rounds', 2],
      ] as const) {
        assert.equal(changed(changed(form, at, value), at, null), form, `${at} in ${JSON.stringify(form)}`);
      }
    }
  }
});

test('each refusal has its sentence and its line, for a change and for giving back', () => {
  const steps = `${HEAD}steps:\n`;
  const cases: Array<[string, string, string]> = [
    [`${steps}  fix:\n    effort: "low" high\n`, 'steps.fix.effort', 'Change it in the YAML: the file has an error on line 5.'],
    [`${steps}  fix:\n    effort: low\n    effort: high\n`, 'steps.fix.effort', 'Change it in the YAML: the file has an error on line 6.'],
    [`${steps}  fix: { effort: low }\n`, 'steps.fix.effort', 'Change it in the YAML: line 4 holds several values at once.'],
    [`${HEAD}steps: { fix: { effort: low } }\n`, 'steps.fix.effort', 'Change it in the YAML: line 3 holds several values at once.'],
    ['{ schema_version: 1, extends: classic, steps: { fix: { effort: low } } }\n', 'steps.fix.effort', 'Change it in the YAML: line 1 holds several values at once.'],
    [`${HEAD}insert_after:\n  - { after: implement, step: { id: tidy, effort: low } }\n`, 'steps.tidy.effort', 'Change it in the YAML: line 4 holds several values at once.'],
    [`${steps}  fix:\n    effort: >-\n      low\n`, 'steps.fix.effort', 'Change it in the YAML: the value on line 5 stands on several lines.'],
    [`${steps}  fix:\n    model: "a\n      b"\n`, 'steps.fix.model', 'Change it in the YAML: the value on line 5 stands on several lines.'],
    [`${steps}  fix: &a\n    effort: low\n`, 'steps.fix.effort', 'Change it in the YAML: line 4 uses an anchor, an alias or a tag.'],
    [`${steps}  simplify: &a\n    effort: low\n  fix: *a\n`, 'steps.fix.effort', 'Change it in the YAML: line 6 uses an anchor, an alias or a tag.'],
    [`${steps}  fix:\n    effort: !!str low\n`, 'steps.fix.effort', 'Change it in the YAML: line 5 uses an anchor, an alias or a tag.'],
    [`${steps}  &k fix:\n    effort: low\n`, 'steps.fix.effort', 'Change it in the YAML: line 4 uses an anchor, an alias or a tag.'],
    [`--- !!map\n${steps}  fix:\n    effort: low\n`, 'steps.fix.effort', 'Change it in the YAML: line 1 uses an anchor, an alias or a tag.'],
    [`${steps}  ? fix\n  : effort: low\n`, 'steps.fix.effort', 'Change it in the YAML: this value cannot be changed alone here.'],
    [`${steps}  fix:\n    effort:\n      deep: low\n`, 'steps.fix.effort', 'Change it in the YAML: this value cannot be changed alone here.'],
  ];
  for (const [text, at, sentence] of cases) {
    assert.equal(refused(text, at, 'high'), sentence, text);
    assert.equal(refused(text, at, null), sentence, text);
    assert.equal(refused(crlf(text), at, 'high'), sentence, `CRLF ${text}`);
  }
  // Nothing to add to: a text that is no mapping, a key whose value is no mapping or an explicit null.
  for (const text of ['', '# only a comment\n', 'classic\n', `${HEAD}steps: 5\n`, `${HEAD}steps: null\n`, `${HEAD}steps:\n  - fix\n`]) {
    assert.equal(refused(text, 'steps.fix.effort', 'high'), 'Change it in the YAML: this value cannot be changed alone here.', text);
  }
  for (const name of ['', ' opus', '-x', 'a b', 'a[1m', 'a[1m]b', 'a\nb', '~/x', '$X', 5, true, false]) {
    assert.equal(refused(HEAD, 'steps.implement.model', name), "A model's name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.", String(name));
  }
});

test('a step named as what every object inherits is a step like any other: changed, given back and refused with nothing outside the text touched', () => {
  const before = Object.getOwnPropertyNames(Object);
  for (const field of ['model', 'effort']) {
    const at = `steps.constructor.${field}`;
    for (const text of [HEAD, `${HEAD}steps:\n  fix:\n    effort: low\n`, `${HEAD}planning:\n  approval:\n    mode: required\n`]) {
      const next = changed(text, at, 'low');
      assert.equal(next, `${text}${text.includes('steps:') ? '' : 'steps:\n'}  constructor:\n    ${field}: low\n`);
      assert.equal(changed(next, at, 'high'), next.replace(/low\n$/, 'high\n'));
      assert.equal(changed(next, at, null), text);
      assert.equal(changed(text, at, null), text);
    }
    assert.equal(refused(`${HEAD}steps: { fix: { effort: low } }\n`, at, 'low'), 'Change it in the YAML: line 3 holds several values at once.');
    assert.equal(refused(`${HEAD}steps:\n  constructor: 5\n`, at, 'low'), 'Change it in the YAML: this value cannot be changed alone here.');
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object), before);
  assert.deepEqual([Object.hasOwn(Object, 'model'), Object.hasOwn(Object, 'effort'), ({} as { model?: unknown }).model], [false, false, undefined]);
});

test('each line has the place of the last key at or above it: a step, a planning stage, an added step by its id wherever it stands, comments and empty lines, a value over several lines, a step named constructor', () => {
  const file = [
    ['# ours', null],
    ['schema_version: 1', 'schema_version'],
    ['extends: classic', 'extends'],
    ['', 'extends'],
    ['steps:', 'steps'],
    ['  # the big one', 'steps'],
    ['  implement:', 'steps.implement'],
    ['    effort: high # c', 'steps.implement.effort'],
    ['', 'steps.implement.effort'],
    ['    skills:', 'steps.implement.skills'],
    ['      - tidy', 'steps.implement.skills'],
    ['      - own', 'steps.implement.skills'],
    ['  constructor:', 'steps.constructor'],
    ['    model: opus', 'steps.constructor.model'],
    ['  e2e:', 'steps.e2e'],
    ['    title: >', 'steps.e2e.title'],
    ['      effort: no key', 'steps.e2e.title'],
    ['      model: none either', 'steps.e2e.title'],
    ['planning:', 'planning'],
    ['  task_check:', 'planning.task_check'],
    ['    executor: claude', 'planning.task_check.executor'],
    ['    claude:', 'planning.task_check.claude'],
    ['      model: opus', 'planning.task_check.claude.model'],
    ['insert_after:', 'insert_after'],
    ['  - after: implement', 'steps.tidy'],
    ['    step:', 'steps.tidy'],
    ['      executor: claude', 'steps.tidy.executor'],
    ['      id: tidy', 'steps.tidy.id'],
    ['      effort: low', 'steps.tidy.effort'],
    ['  - step: { model: opus, id: other }', 'steps.other'],
    ['    # its place', 'steps.other'],
    ['    after: fix', 'steps.other'],
    ['# the end', 'steps.other'],
    ['', 'steps.other'],
  ] as const;
  const text = file.map(([line]) => line).join('\n');
  const places = file.map(([, place]) => place);
  assert.deepEqual(workflowPlaces(text), places);
  assert.deepEqual(workflowPlaces(crlf(text)), places);
  assert.deepEqual(workflowPlaces(`﻿${text}`), places);
});

test('several keys on one line are the first one\'s, quoted keys their names, an entry without an id its number; an empty text and one that cannot be read have no places', () => {
  assert.deepEqual(workflowPlaces('steps:\n  fix: { model: opus, effort: low }\n  simplify: { model: opus,\n    effort: low, enabled: true }\n'),
    ['steps', 'steps.fix', 'steps.simplify', 'steps.simplify.effort', 'steps.simplify.effort']);
  assert.deepEqual(workflowPlaces('"steps":\n  \'fix\':\n    "effort": low'), ['steps', 'steps.fix', 'steps.fix.effort']);
  assert.deepEqual(workflowPlaces('{ steps: { fix: { effort: low } } }'), ['steps']);
  assert.deepEqual(workflowPlaces('insert_after:\n  - after: fix\ntransitions:\n  - from: fix\n    to: end\n'),
    ['insert_after', 'insert_after.0.after', 'transitions', 'transitions.0.from', 'transitions.0.to', 'transitions.0.to']);
  assert.deepEqual(workflowPlaces(''), [null]);
  assert.deepEqual(workflowPlaces('\n# nothing\n'), [null, null, null]);
  assert.deepEqual(workflowPlaces('steps: [\n  a: 1\n'), [null, null, null]);
});

test('the places of the values are one pattern', () => {
  for (const at of ['steps.implement.model', 'steps.my-step_2.effort', 'steps.simplify.enabled', 'planning.task_check.enabled', 'planning.task_check.executor', 'planning.plan_revision.enabled', 'planning.plan_revision.rounds', 'planning.task_check.claude.model', 'planning.task_check.claude.effort', 'planning.task_check.codex.model', 'planning.task_check.codex.effort', 'planning.plan_revision.model', 'planning.plan_revision.effort']) {
    assert.match(at, WORKFLOW_VALUE_PATTERN);
  }
  for (const at of ['', 'steps.implement', 'steps.implement.optional', 'steps.implement.executor', 'steps.Implement.enabled', 'steps.a.b.enabled', 'steps.__proto__.model', 'planning.task_check.model', 'planning.task_check.rounds', 'planning.task_check.claude.enabled', 'planning.plan_revision.claude.model', 'planning.plan_revision.executor', 'planning.approval.mode', 'steps.fix.enabled\n', 'xsteps.fix.model', 'limits.cost_usd']) {
    assert.doesNotMatch(at, WORKFLOW_VALUE_PATTERN);
    assert.equal(refused(HEAD, at, 'high'), 'Change it in the YAML: this value cannot be changed alone here.');
  }
});
