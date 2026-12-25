// One value of a workspace's workflow file changed in its text (src/workflow-edit.ts): a model or an
// effort replaced, added at its place or given back, every other byte kept (comments, order, line
// ends, a missing final newline), and each refusal with its sentence and its line.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { changeWorkflowText, WORKFLOW_VALUE_PATTERN } from '../src/workflow-edit.js';

const TEMPLATE = readFileSync(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
const HEAD = 'schema_version: 1\nextends: classic\n';

const changed = (content: string, at: string, value: string | null): string => {
  const result = changeWorkflowText(content, at, value);
  assert.ok('content' in result, `not changed: ${JSON.stringify(result)}`);
  return result.content;
};
const refused = (content: string, at: string, value: string | null): string => {
  const result = changeWorkflowText(content, at, value);
  assert.ok('refused' in result, `changed: ${JSON.stringify(result)}`);
  return result.refused;
};
const crlf = (text: string): string => text.replaceAll('\n', '\r\n');

type Node = EffectiveWorkflow['flow'] | EffectiveWorkflow['flow']['children'][number];
// A step of the workflow the loader builds from the text over the shipped template.
function loadedStep(text: string, id: string): { model?: string | null | undefined; effort?: string | null | undefined } {
  const find = (node: Node): object | undefined => (node.id === id ? node : 'children' in node ? node.children.map(find).find((found) => found !== undefined) : undefined);
  return find(buildWorkflow('classic', TEMPLATE, { workspace: 'app', text }).workflow.flow) as object;
}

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
      for (const at of ['steps.fix.effort', 'steps.simplify.effort', 'steps.tidy.effort', 'planning.task_check.claude.model', 'planning.plan_revision.effort']) {
        assert.equal(changed(changed(form, at, 'low'), at, null), form, `${at} in ${JSON.stringify(form)}`);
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
  for (const name of ['', ' opus', '-x', 'a b', 'a[1m', 'a[1m]b', 'a\nb', '~/x', '$X']) {
    assert.equal(refused(HEAD, 'steps.implement.model', name), "A model's name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.", name);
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

test('the places of a model or an effort are one pattern', () => {
  for (const at of ['steps.implement.model', 'steps.my-step_2.effort', 'planning.task_check.claude.model', 'planning.task_check.claude.effort', 'planning.task_check.codex.model', 'planning.task_check.codex.effort', 'planning.plan_revision.model', 'planning.plan_revision.effort']) {
    assert.match(at, WORKFLOW_VALUE_PATTERN);
  }
  for (const at of ['', 'steps.implement', 'steps.implement.enabled', 'steps.Implement.model', 'steps.a.b.model', 'steps.__proto__.model', 'planning.task_check.model', 'planning.plan_revision.claude.model', 'planning.plan_revision.rounds', 'steps.fix.model\n', 'xsteps.fix.model', 'limits.cost_usd']) {
    assert.doesNotMatch(at, WORKFLOW_VALUE_PATTERN);
    assert.equal(refused(HEAD, at, 'high'), 'Change it in the YAML: this value cannot be changed alone here.');
  }
});
