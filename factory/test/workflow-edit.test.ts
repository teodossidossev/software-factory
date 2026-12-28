// One value of a workspace's workflow file changed in its text (src/workflow-edit.ts): a model, an
// effort, a switch, who checks or the rounds replaced, added at its place or given back, every other
// byte kept (comments, order, line ends, a missing final newline), and each refusal with its sentence
// and its line. The base at the root changed alone, or refused with its line. A whole step added and
// removed, the comments of its neighbours kept. And the place each line of such a text belongs to.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { addWorkflowStep, changeWorkflowBase, changeWorkflowText, removeWorkflowStep, WORKFLOW_VALUE_PATTERN, type WorkflowNewStep, type WorkflowValue, workflowPlaces } from '../src/workflow-edit.js';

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

const addedTo = (content: string, step: WorkflowNewStep = HUMAN, row: readonly string[] = []): string => {
  const result = addWorkflowStep(content, step, row);
  assert.ok('content' in result, `not added: ${JSON.stringify(result)}`);
  return result.content;
};
const removedFrom = (content: string, id: string): string => {
  const result = removeWorkflowStep(content, id);
  assert.ok('content' in result, `not removed: ${JSON.stringify(result)}`);
  return result.content;
};
const HUMAN: WorkflowNewStep = { after: 'implement', id: 'human-review', skill: 'human-review' };
// The entry of HUMAN at two spaces of indent, and the block with it alone.
const ENTRY = '  - after: implement\n    step:\n      id: human-review\n      executor: claude\n      action: skill\n      skills: [human-review]\n      optional: true\n';
const BLOCK = `insert_after:\n${ENTRY}`;

test('a step added: the block at the end of the file, before a closing ..., in an empty text too; the first entry of a block that is there, over the comment of the one after it; indented as its neighbours, with the line ends of the file', () => {
  for (const [text, next] of [
    ['', BLOCK], ['# mine\n', `# mine\n${BLOCK}`], ['# mine', `# mine\n${BLOCK.slice(0, -1)}`], ['---\n', `---\n${BLOCK}`],
    [HEAD, `${HEAD}${BLOCK}`], [HEAD.slice(0, -1), `${HEAD}${BLOCK.slice(0, -1)}`], [`\uFEFF${HEAD}`, `\uFEFF${HEAD}${BLOCK}`],
    [`${HEAD}\nsteps:\n  fix:\n    effort: low # c\n\n# the end\n`, `${HEAD}\nsteps:\n  fix:\n    effort: low # c\n\n# the end\n${BLOCK}`],
    [`${HEAD}...\n# after\n`, `${HEAD}${BLOCK}...\n# after\n`],
  ] as const) {
    assert.equal(addedTo(text), next, JSON.stringify(text));
    assert.equal(addedTo(crlf(text)), text.includes('\n') ? crlf(next) : next, `CRLF ${JSON.stringify(text)}`);
  }
  // Before the entries that are there, whose comments stay above them.
  const there = `${HEAD}insert_after: # ours\n  # the tidy one\n  - after: fix\n    step:\n      id: tidy\n      executor: claude\n      action: commit\n  # another\n  - after: clean\n    step: { id: other }\nlimits:\n  cost_usd: 5\n`;
  assert.equal(addedTo(there), there.replace('# ours\n', `# ours\n${ENTRY}`));
  assert.equal(addedTo(crlf(there)), crlf(there.replace('# ours\n', `# ours\n${ENTRY}`)));
  assert.equal(addedTo(`${HEAD}insert_after:\n- after: fix\n  step:\n    id: tidy\n`), `${HEAD}${BLOCK.replaceAll('\n  ', '\n')}- after: fix\n  step:\n    id: tidy\n`);
  assert.equal(addedTo(`${HEAD}insert_after: # none yet\nlimits:\n  cost_usd: 5\n`), `${HEAD}insert_after: # none yet\n${ENTRY}limits:\n  cost_usd: 5\n`);
  // Four spaces of indent, shown by another block or by the entry that is there.
  const wide = 'insert_after:\n    - after: implement\n      step:\n          id: human-review\n          executor: claude\n          action: skill\n          skills: [human-review]\n          optional: true\n';
  const steps = `${HEAD}steps:\n    fix:\n        effort: low\n`;
  assert.equal(addedTo(steps), `${steps}${wide}`);
  const entry = '    - after: fix\n      step:\n          id: tidy\n';
  assert.equal(addedTo(`${steps}insert_after:\n${entry}`), `${steps}${wide}${entry}`);
  assert.equal(addedTo(`${HEAD}insert_after:\n    -   after: fix\n        step:\n            id: tidy\n`),
    `${HEAD}insert_after:\n    -   after: implement\n        step:\n            id: human-review\n            executor: claude\n            action: skill\n            skills: [human-review]\n            optional: true\n    -   after: fix\n        step:\n            id: tidy\n`);
  // A name that YAML would read as something else gets quotes.
  assert.equal(addedTo(HEAD, { after: 'implement', id: 'null', skill: 'true' }), `${HEAD}${BLOCK.replace('id: human-review', 'id: "null"').replace('[human-review]', '["true"]')}`);
});

test('the loader builds the step that was added right after its place, before the entry that was there', () => {
  const after = (text: string): string[] => loaded(text).flow.children.map((node) => node.id);
  const own = `${HEAD}insert_after:\n  - after: implement\n    step:\n      id: tidy\n      executor: claude\n      action: simplify\n`;
  const at = (text: string): string[] => after(text).slice(after(text).indexOf('implement'), after(text).indexOf('implement') + 3);
  assert.deepEqual(at(addedTo(HEAD)).slice(0, 2), ['implement', 'human-review']);
  assert.deepEqual(at(addedTo(own)), ['implement', 'human-review', 'tidy']);
  const step = loaded(addedTo(HEAD)).flow.children.find((node) => node.id === 'human-review') as unknown as Record<string, unknown>;
  assert.deepEqual([step.executor, step.action, step.skills, step.optional], ['claude', 'skill', ['human-review'], true]);
});

test('a step removed: its entry with the comments in it, the only one with insert_after, whose own comment stays; the comments above and below it and every other entry stay', () => {
  const step = (id: string): string => `  - after: implement # here\n    # what it is\n    step: # new\n      id: ${id} # its name\n      # who\n      executor: claude\n      action: skill\n      skills: [${id}] # one\n`;
  const [one, two, three] = ['one', 'two', 'three'].map(step) as [string, string, string];
  const whole = `${HEAD}insert_after: # ours\n  # first\n${one}  # second\n${two}\n  # third\n${three}  # last\nlimits:\n  cost_usd: 5\n`;
  for (const [id, entry] of [['one', one], ['two', two], ['three', three]] as const) {
    assert.equal(removedFrom(whole, id), whole.replace(entry, ''), id);
    assert.equal(removedFrom(crlf(whole), id), crlf(whole.replace(entry, '')), `CRLF ${id}`);
  }
  assert.equal(removedFrom(`${HEAD}insert_after: # ours\n  # above\n${one}  # below\nlimits:\n  cost_usd: 5\n`, 'one'), `${HEAD}# ours\n  # above\n  # below\nlimits:\n  cost_usd: 5\n`);
  assert.equal(removedFrom(`${HEAD}insert_after:\n${one}`, 'one'), HEAD);
  assert.equal(removedFrom(`${HEAD}insert_after:\n${one}${two}`.trimEnd(), 'two'), `${HEAD}insert_after:\n${one}`.trimEnd());
  // An entry that says its place last, one with another action, and one whose last value has several lines.
  assert.equal(removedFrom(`${HEAD}insert_after:\n  -\n    step:\n      id: x\n    after: fix\n`, 'x'), HEAD);
  assert.equal(removedFrom(`${HEAD}insert_after:\n  - after: fix\n    step:\n      id: x\n      action: command\n      command: |\n        a\n        b\n${two}`, 'x'), `${HEAD}insert_after:\n${two}`);
});

test('a step added and removed again leaves the text byte for byte', () => {
  const base = `# head\n${HEAD}\nsteps:\n  # a\n  simplify: # b\n    enabled: false # c\n\n# tail\n\n`;
  for (const text of ['', '# mine\n', '---\n', HEAD, `${HEAD}\n\n`, `${HEAD}...\n`, base, `${HEAD}${CUSTOM}`, `${HEAD}insert_after: # ours\n\n      # deep\n${CUSTOM.slice('insert_after:\n'.length)}# end\n`]) {
    for (const form of [text, text.trimEnd(), crlf(text), `\uFEFF${text}`]) {
      assert.equal(removedFrom(addedTo(form), 'human-review'), form, JSON.stringify(form));
    }
  }
});

// The step before Implement, its entry and the block with it alone.
const EARLY: WorkflowNewStep = { before: 'implement', id: 'human-review', skill: 'human-review' };
const EARLY_ENTRY = ENTRY.replace('after:', 'before:');
const EARLY_BLOCK = BLOCK.replaceAll('after:', 'before:');

test('a step added before Implement: the block at the end of the file where the list is missing, otherwise the last entry of the list, behind the comments that stand in the entry before it; a comment above, below and between the entries stays where it was, and removing gives the text back', () => {
  for (const [text, next] of [
    ['', EARLY_BLOCK], [HEAD, `${HEAD}${EARLY_BLOCK}`], [HEAD.slice(0, -1), `${HEAD}${EARLY_BLOCK.slice(0, -1)}`], [`${HEAD}...\n# after\n`, `${HEAD}${EARLY_BLOCK}...\n# after\n`],
    [`${HEAD}${BLOCK.replaceAll('human-review', 'tidy')}`, `${HEAD}${BLOCK.replaceAll('human-review', 'tidy')}${EARLY_BLOCK}`],
    [`${HEAD}insert_before: # none yet\nlimits:\n  cost_usd: 5\n`, `${HEAD}insert_before: # none yet\n${EARLY_ENTRY}limits:\n  cost_usd: 5\n`],
  ] as const) {
    assert.equal(addedTo(text, EARLY), next, JSON.stringify(text));
    assert.equal(addedTo(crlf(text), EARLY), text.includes('\n') ? crlf(next) : next, `CRLF ${JSON.stringify(text)}`);
  }
  const [head, tail] = [`${HEAD}insert_before: # ours\n  # the first\n  - {before: implement, step: {id: one}} # in brackets\n  # the second\n  - before: implement\n    step:\n      id: two # its name\n      # inside it\n`, '  # below\n\nlimits:\n  cost_usd: 5\n'];
  assert.equal(addedTo(`${head}${tail}`, EARLY), `${head}${EARLY_ENTRY}${tail}`);
  assert.equal(addedTo(crlf(`${head}${tail}`), EARLY), crlf(`${head}${EARLY_ENTRY}${tail}`));
  // A comment of the entry stays in it over a blank line too, and the blank line above another one stays there.
  const spaced = `${head}\n      # effort: low\n\n\n    # its end\n`;
  assert.equal(addedTo(`${spaced}\n${tail}`, EARLY), `${spaced}${EARLY_ENTRY}\n${tail}`);
  assert.equal(addedTo(crlf(`${spaced}\n${tail}`), EARLY), crlf(`${spaced}${EARLY_ENTRY}\n${tail}`));
  for (const text of [HEAD, `${head}${tail}`, `${spaced}\n${tail}`, spaced, `${head}${tail}`.trimEnd(), head, head.slice(0, -1), `${HEAD}${BLOCK.replaceAll('human-review', 'tidy')}`]) {
    for (const form of [text, crlf(text)]) {
      assert.equal(removedFrom(addedTo(form, EARLY), 'human-review'), form, JSON.stringify(form));
    }
  }
  assert.deepEqual(loaded(addedTo(`${HEAD}insert_before:\n  - {before: implement, step: {id: look, executor: claude, action: skill, skills: [tdd]}}\n`, EARLY)).flow.children.slice(0, 3).map((node) => [node.id, (node as { findings?: string }).findings]),
    [['look', 'comments'], ['human-review', 'comments'], ['implement', undefined]]);
});

test('a step added after Implement goes behind the last entry of the file that puts a step of the row there, and to the front of the list where none does; each comment stays with its entry', () => {
  const [tidy, look, other] = [
    '  # makes it small\n  - after: implement\n    step:\n      id: tidy\n      action: simplify\n', '  # reads it\n  - after: implement\n    step:\n      id: look\n      # in it\n      action: skill\n        # deep\n', '  # last\n  - after: clean\n    step: {id: other}\n',
  ];
  const file = (...entries: string[]): string => `${HEAD}insert_after: # ours\n${entries.join('')}# end\n`;
  // Beside an entry with another action at the same Implement: behind the reader, and in front without one.
  for (const [entries, row, next] of [
    [[tidy, look, other], ['look'], [tidy, look, ENTRY, other]], [[look, tidy], ['look'], [look, ENTRY, tidy]], [[tidy, other], [], [ENTRY, tidy, other]],
    [[look, tidy, look.replace('id: look', 'id: more')], ['look', 'more'], [look, tidy, look.replace('id: look', 'id: more'), ENTRY]],
    // A reader of a file below has no entry here, and a name that no entry has moves nothing.
    [[tidy, look], ['shared_look', 'look'], [tidy, look, ENTRY]], [[tidy, other], ['shared_look'], [ENTRY, tidy, other]],
  ] as const) {
    assert.equal(addedTo(file(...entries), HUMAN, row), file(...next), JSON.stringify(row));
    assert.equal(addedTo(crlf(file(...entries)), HUMAN, row), crlf(file(...next)), `CRLF ${JSON.stringify(row)}`);
    assert.equal(removedFrom(file(...next), 'human-review'), file(...entries));
  }
});

test('a step before Implement is changed, given back and removed in its own entry, and one that both lists have is refused', () => {
  const [one, two] = ['one', 'two'].map((id) => `  # ${id}\n  - before: implement\n    step:\n      id: ${id}\n      action: skill # reads\n      skills: [tdd]\n`) as [string, string];
  const file = `${HEAD}insert_before: # ours\n${one}${two}  # below\n${BLOCK}`;
  for (const [field, value] of [['model', 'opus'], ['effort', 'low'], ['findings', 'fail'], ['enabled', false]] as const) {
    const next = changed(file, `steps.two.${field}`, value);
    assert.equal(next, file.replace(two, `${two}      ${field}: ${String(value)}\n`));
    assert.equal(changed(next, `steps.two.${field}`, null), file);
  }
  assert.equal(changed(file, 'steps.fix.effort', 'low'), `${file}steps:\n  fix:\n    effort: low\n`);
  assert.equal(removedFrom(file, 'one'), file.replace(one.replace('  # one\n', ''), ''));
  assert.equal(removedFrom(file, 'two'), file.replace(two.replace('  # two\n', ''), ''));
  assert.equal(removedFrom(`${HEAD}insert_before: # ours\n${one}`, 'one'), `${HEAD}# ours\n  # one\n`);
  const twice = `${file}${BLOCK.replace('insert_after:\n', '').replace('human-review', 'one')}`;
  assert.deepEqual(removeWorkflowStep(twice, 'one'), { refused: 'Change it in the YAML: this step cannot be changed alone here.' });
  assert.equal(refused(twice, 'steps.one.model', 'opus'), 'Change it in the YAML: this value cannot be changed alone here.');
  const flow = `${HEAD}insert_before:\n  - {before: implement, step: {id: one, action: skill}}\n`;
  assert.equal(refused(flow, 'steps.one.model', 'opus'), 'Change it in the YAML: line 4 holds several values at once.');
  assert.deepEqual(removeWorkflowStep(flow, 'one'), { refused: 'Change it in the YAML: this step cannot be changed alone here.' });
  assert.deepEqual(addWorkflowStep(`${HEAD}insert_before: []\n`, EARLY), { refused: 'Change it in the YAML: this step cannot be changed alone here.' });
});

test('the lines of an entry of insert_before have the places of its step, as those of insert_after', () => {
  assert.deepEqual(workflowPlaces('insert_before:\n  # reads\n  - before: implement\n    step:\n      id: look\n      model: opus\n  - {before: implement, step: {id: more}}\ninsert_after:\n  - after: implement\n    step: {id: look_back}\n'),
    ['insert_before', 'insert_before', 'steps.look', 'steps.look', 'steps.look.id', 'steps.look.model', 'steps.more', 'insert_after', 'steps.look_back', 'steps.look_back', 'steps.look_back']);
});

test('a step is neither added nor removed where the file has brackets, an anchor, an alias or a tag on the way, nor removed where its ID is there twice or not at all', () => {
  const CANNOT = 'Change it in the YAML: this step cannot be changed alone here.';
  const refusedStep = (result: ReturnType<typeof addWorkflowStep>, text: string): string => {
    assert.ok('refused' in result, `changed: ${text}`);
    return result.refused;
  };
  const own = '{ id: human-review, executor: claude, action: skill, skills: [human-review] }';
  for (const text of [
    `${HEAD}insert_after: [{ after: implement, step: ${own} }]\n`, `${HEAD}insert_after: &a\n${ENTRY}`, `${HEAD}insert_after: !!seq\n${ENTRY}`, `${HEAD}&k insert_after:\n${ENTRY}`,
    `{ schema_version: 1, insert_after: [{ after: implement, step: ${own} }] }\n`, `--- !!map\n${HEAD}${BLOCK}`, `${HEAD}? insert_after\n:\n${ENTRY}`,
  ]) {
    assert.equal(refusedStep(addWorkflowStep(text, HUMAN), text), CANNOT, text);
    assert.equal(refusedStep(removeWorkflowStep(text, 'human-review'), text), CANNOT, text);
  }
  for (const text of ['classic\n', '- a\n', `${HEAD}insert_after: []\n`, `${HEAD}insert_after: 5\n`, `${HEAD}insert_after: null\n`]) {
    assert.equal(refusedStep(addWorkflowStep(text, HUMAN), text), CANNOT, text);
  }
  for (const text of [
    HEAD, '', `${HEAD}insert_after:\n${ENTRY}${ENTRY}`, `${HEAD}insert_after:\n  - { after: implement, step: ${own} }\n`, `${HEAD}insert_after:\n  - after: implement\n    step: ${own}\n`,
    `${HEAD}insert_after:\n  - &a\n    after: implement\n    step:\n      id: human-review\n`, `${HEAD}insert_after:\n  - after: implement\n    step: &a\n      id: human-review\n`,
    // An anchor in the entry that something else goes by.
    `${HEAD}insert_after:\n  - after: implement\n    step:\n      id: human-review\n      skills: &a [x]\nsteps:\n  implement:\n    skills: *a\n`,
  ]) {
    assert.equal(refusedStep(removeWorkflowStep(text, 'human-review'), text), CANNOT, text);
  }
  const broken = `${HEAD}steps:\n  fix:\n    effort: "low" high\n`;
  assert.equal(refusedStep(addWorkflowStep(broken, HUMAN), broken), 'Change it in the YAML: the file has an error on line 5.');
  assert.equal(refusedStep(removeWorkflowStep(broken, 'tidy'), broken), 'Change it in the YAML: the file has an error on line 5.');
});

test('what becomes of a step\'s findings is a value like the others: in the entry of a step that the file adds, under steps for another file\'s', () => {
  const file = `${HEAD}${BLOCK}`;
  assert.equal(changed(file, 'steps.human-review.findings', 'comments'), `${file}      findings: comments\n`);
  assert.equal(changed(`${file}      findings: comments # quiet\n`, 'steps.human-review.findings', 'fix'), `${file}      findings: fix # quiet\n`);
  assert.equal(changed(`${file}      findings: comments\n`, 'steps.human-review.findings', null), file);
  assert.equal(changed(HEAD, 'steps.human-review.findings', 'comments'), `${HEAD}steps:\n  human-review:\n    findings: comments\n`);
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

test('the base at the root is changed and no other byte: a plain and a quoted value, in a block and in brackets, with a comment, a byte order mark, CRLF and no final newline; a name that YAML reads as another type gets quotes; the former value comes back', () => {
  const based = (content: string, base: string): { content: string; previous: string } => {
    const result = changeWorkflowBase(content, base);
    assert.ok('content' in result, `not changed: ${JSON.stringify(result)}`);
    return result;
  };
  // The text before the value, the value as it is written, and the text after it.
  for (const [before, value, after] of [
    ['schema_version: 1\nextends: ', 'classic', ' # ours, not extends: classic\nsteps:\n  fix:\n    effort: low\n# end\n'],
    ['# first\nextends:   ', '"classic"', '   # quoted\nschema_version: 1\n'], ['"extends": ', "'classic'", '\n\n\nschema_version: 1'],
    ['---\nschema_version: 1\nextends:\n  ', 'classic', '\n...\n# after\n'], ['steps:\n  extends:\n    effort: low\nextends: ', 'classic', '\n'],
    ['{ schema_version: 1, extends: ', 'classic', ', steps: { fix: { effort: low } } } # flow\n'], ['{"extends":', '"classic"', ',"schema_version":1}'],
  ] as const) {
    for (const [form, of] of [['LF', (text: string) => text], ['CRLF', crlf], ['a byte order mark', (text: string) => text]] as const) {
      const mark = form === 'a byte order mark' ? '﻿' : '';
      const written = (as: string): string => `${mark}${of(before)}${as}${of(after)}`;
      for (const [base, as] of [['mine', 'mine'], ['shared', 'shared'], ['true', '"true"'], ['null', '"null"'], ['yes', 'yes'], ['a_b-1', 'a_b-1']] as const) {
        assert.deepEqual(based(written(value), base), { content: written(as), previous: 'classic' }, `${form}: ${before}`);
      }
      assert.deepEqual(based(written('"true"'), 'classic'), { content: written('classic'), previous: 'true' }, form);
    }
  }
});

test('a base that stands in another form is refused with its line, for a person to change: a block scalar, an anchor, an alias, a tag, no text, none at all, and a text that cannot be read', () => {
  for (const [text, line] of [
    ['schema_version: 1\nextends: >-\n  classic\n', 2], ['schema_version: 1\nextends: |\n  classic\n', 2], ['schema_version: 1\nextends: &base classic\n', 2], ['schema_version: 1\nextends: &base\n  classic\n', 2],
    ['schema_version: 1\nother: &base classic\nextends: *base\n', 3], ['schema_version: 1\n\nextends: !!str classic\n', 3], ['extends: 5\n', 1], ['schema_version: 1\nextends:\n', 2], ['schema_version: 1\nextends: [classic]\n', 2], ['# none\nschema_version: 1\n', 2], ['', 1], ['- extends: classic\n', 1],
    ['{ schema_version: 1,\n  extends }\n', 2], ['schema_version: 1\nextends: classic\nextends: mine\n', 3], ['schema_version: 1\nsteps:\n  extends: classic\n', 1],
  ] as const) {
    for (const [form, given] of [['LF', text], ['CRLF', crlf(text)]] as const) {
      assert.deepEqual(changeWorkflowBase(given, 'mine'), { refused: 'Change extends in this file by hand.', line }, `${form}: ${text}`);
    }
  }
  // It is no value of the form.
  assert.equal(refused(HEAD, 'extends', 'mine'), 'Change it in the YAML: this value cannot be changed alone here.');
});

test('the places of the values are one pattern', () => {
  for (const at of ['steps.implement.model', 'steps.my-step_2.effort', 'steps.simplify.enabled', 'steps.human-review.findings', 'planning.task_check.enabled', 'planning.task_check.executor', 'planning.plan_revision.enabled', 'planning.plan_revision.rounds', 'planning.task_check.claude.model', 'planning.task_check.claude.effort', 'planning.task_check.codex.model', 'planning.task_check.codex.effort', 'planning.plan_revision.model', 'planning.plan_revision.effort']) {
    assert.match(at, WORKFLOW_VALUE_PATTERN);
  }
  for (const at of ['', 'steps.implement', 'steps.implement.optional', 'steps.implement.executor', 'steps.Implement.enabled', 'steps.a.b.enabled', 'steps.__proto__.model', 'planning.task_check.model', 'planning.task_check.rounds', 'planning.task_check.claude.enabled', 'planning.plan_revision.claude.model', 'planning.plan_revision.executor', 'planning.approval.mode', 'steps.fix.enabled\n', 'xsteps.fix.model', 'limits.cost_usd']) {
    assert.doesNotMatch(at, WORKFLOW_VALUE_PATTERN);
    assert.equal(refused(HEAD, at, 'high'), 'Change it in the YAML: this value cannot be changed alone here.');
  }
});
