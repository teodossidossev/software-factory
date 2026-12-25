// The order of a workflow's steps for the workflow engine (src/workflow-order.ts), through the check that a
// claim, Preview, Save and sf workflow validate share (validateWorkflowLayers), on files in a settings
// folder of its own. First what a job can run and is never refused: the template with each of its optional
// steps on and off, and every added step that another test runs a job with, in that test's words. Then what
// no job can finish, each as the one line it gives: the place in the file and what to write instead.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Config } from '../src/config.js';
import type { Workspace } from '../src/registry.js';
import { formatDiagnostic, WorkflowError } from '../src/workflow.js';
import { validateWorkflowLayers } from '../src/workflow-snapshot.js';

const WORKSPACE: Workspace = { name: 'demo', readCheckout: '/repo', workCheckout: '/repo', testCommand: 'npm test' };
const E2E: Workspace = { ...WORKSPACE, e2eCommand: 'npm run e2e' };
const HEAD = 'schema_version: 1\nextends: classic\n';
// The Config fields that a check reads: both reviewers on, or SF_REVIEW=off.
const configWith = (review: boolean): Config => ({ review, gate: { on: true, codexPath: '/usr/bin/codex' } }) as unknown as Config;

let temp: string;
let counter = 0;

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-workflow-order-')));
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

type Options = { workspace?: Workspace; review?: boolean; shared?: string; workflow?: boolean };

// The lines that the check of these files gives on the workflow engine; none when they pass.
async function lines(own: string | undefined, { workspace = WORKSPACE, review = true, shared, workflow = true }: Options = {}): Promise<string[]> {
  const root = join(temp, `config-${counter++}`);
  await mkdir(join(root, 'workflows'), { recursive: true });
  for (const [name, text] of [['demo', own], ['_shared', shared]] as const) {
    if (text !== undefined) {
      await writeFile(join(root, 'workflows', `${name}.yaml`), text);
    }
  }
  try {
    await validateWorkflowLayers(workspace, configWith(review), '', undefined, { configRoot: root, workflow });
    return [];
  } catch (error) {
    if (error instanceof WorkflowError) {
      return error.diagnostics.map(formatDiagnostic);
    }
    throw error;
  }
}

// The line:column of the last needle in text, one-based.
function at(text: string, needle: string): string {
  const index = text.lastIndexOf(needle);
  assert.notEqual(index, -1, `${needle} is not in the text`);
  const start = text.slice(0, index).split('\n');
  return `${start.length}:${start.at(-1)!.length + 1}`;
}

// A file that adds steps, each [after, the step's fields]; more: the file's other lines.
const adding = (steps: ReadonlyArray<readonly [string, string]>, more = ''): string => `${HEAD}${more}insert_after:\n${steps.map(([anchor, step]) => `  - after: ${anchor}\n    step: {${step}}\n`).join('')}`;
const COMMAND = 'timeout_ms: 600000, lock: null, ports: []';
const VISUAL = 'bindings:\n  actions:\n    visual: {executor: command, handler: visual, settings: {on_unavailable: evidence}}\n  commands:\n    visual: {shell: "sh capture.sh"}\n';

const NO_REVIEW = /: Every route to a delivery step must run a review; one does not\.$/;

test('the template with each of its optional steps on and off, with and without an e2e command and a last review: no order is refused', async () => {
  const optional = ['claude_review', 'codex_gate', 'simplify', 'last_review', 'design_review', 'handover'];
  for (let mask = 0; mask < 2 ** optional.length; mask += 1) {
    const on = (id: string): boolean => (mask & (1 << optional.indexOf(id))) !== 0;
    const text = `${HEAD}steps:\n${optional.map((id) => `  ${id}: {enabled: ${on(id)}}\n`).join('')}`;
    // With both reviews off a claim takes the file only without the review (SF_REVIEW=off).
    const review = on('claude_review') || on('codex_gate');
    for (const workspace of [WORKSPACE, E2E]) {
      for (const lastReviewSkill of [undefined, '/skills/last']) {
        const found = await lines(text, { workspace: lastReviewSkill === undefined ? workspace : { ...workspace, lastReviewSkill }, review });
        // What is left then is the floor's own gap, where no last review fills it.
        const gap = !review && !(on('last_review') && lastReviewSkill !== undefined);
        assert.ok(gap ? found.length === 1 && NO_REVIEW.test(found[0]!) : found.length === 0, `${text}\n${found.join('\n')}`);
      }
    }
  }
  assert.deepEqual(await lines(undefined), []);
});

test('SF_REVIEW=off: the template passes, and a workspace\'s own reading after the change is still refused where no job can go on', async () => {
  assert.deepEqual(await lines(HEAD, { review: false }), []);
  const text = adding([['clean', 'id: proofread, executor: claude, action: claude_review']]);
  assert.deepEqual(await lines(text, { review: false }), [`workflows/demo.yaml:${at(text, 'action:')}: insert_after.0.step.action: No job can run the step proofread here: to have the finished change read once more, name the skill at steps.last_review.skills.`]);
});

test('every added step that a test runs a job with on the workflow engine passes, word for word from that test', async () => {
  // The skill of a workspace's own step, an action that the template binds.
  const own = (fields: string[], more: string[] = []): string => [
    'schema_version: 1', 'extends: classic', 'insert_after:', '  - after: implement', '    step:', '      id: human_review', '      executor: claude', '      action: skill', '      skills: [human-review]',
    ...fields.map((line) => `      ${line}`), ...more, '',
  ].join('\n');
  const passing: ReadonlyArray<readonly [string, string]> = [
    ['own-step: no findings', own([])],
    ['own-step: findings: comments', own(['findings: comments'])],
    ['own-step: and a condition of its own on fix', own(['findings: comments'], ['steps:', '  fix: {when: {any: [{fact: simplify_due, equals: true}, {fact: fix_due, equals: true}]}}'])],
    ['workflow: the guide\'s example', own(['model: claude-opus-5-5', 'effort: high', 'findings: fix'])],
    ...['fresh', '{resume: implement}'].map((session) => [`guard-flow: session ${session}`, adding([['implement', `id: guard_fix, executor: claude, action: fix, when: {fact: fix_due, equals: true}, session: ${session}`]])] as const),
    ['workflow-landing-recovery', adding([['implement', 'id: own_fix, executor: claude, action: fix, when: {fact: fix_due, equals: true}, session: {resume: implement}']])],
    ['workflow-step-model', adding([['simplify', 'id: tidy, executor: claude, action: simplify, model: own-tidy, session: fresh, when: {fact: simplify_due, equals: true}']], 'steps:\n  simplify:\n    model: own-simplify\n    enabled: false\n')],
    ['workflow-visual', adding([['last_review', `id: visual, executor: command, action: visual, command: visual, ${COMMAND}`]], VISUAL)],
    ['merge-request', adding([['last_review', 'id: visual, executor: command, action: visual, command: visual, timeout_ms: 60000, lock: null, ports: []']], VISUAL)],
    ['workflow-principles: the capture before the review', adding([['last_review', 'id: visual, executor: command, action: visual, command: visual, timeout_ms: 60000, lock: null, ports: []']], `${VISUAL}steps:\n  design_review: {enabled: true}\n`)],
    ...['mr_text', 'last_review', 'last_review_triage'].map((step) => [`workflow-principles: after ${step}`, adding([[step, 'id: placed_design, executor: claude, action: design_review']])] as const),
  ];
  for (const [name, text] of passing) {
    for (const workspace of [WORKSPACE, E2E]) {
      for (const each of [workspace, { ...workspace, lastReviewSkill: '/skills/last' }]) {
        assert.deepEqual(await lines(text, { workspace: each }), [], name);
      }
    }
  }
  // escalation-fix-flow: a workspace without an e2e command, whose job never runs the step; with one it would run right after the Fix.
  const early = adding([['fix', 'id: early_clean, executor: builtin, action: clean, when: {fact: e2e_configured, equals: true}']]);
  assert.deepEqual(await lines(early), []);
  assert.deepEqual(await lines(early, { workspace: E2E }), [`workflows/demo.yaml:${at(early, 'action:')}: insert_after.0.step.action: No job can run the step early_clean here: ${LEAVE_OUT}`]);
});

const LAST_REVIEW = 'to have the finished change read once more, name the skill at steps.last_review.skills.';
const OWN_CHECK = 'a job runs only the workspace\'s own commands, so put this check into test_command in workspaces.json.';
const PERSON = 'a job asks a person only where it stops and at the hand-over, so leave this step out; to be asked before the start, write planning.approval.mode: required.';
const LEAVE_OUT = 'leave this step out.';

test('an added step where no job can go on gives one line at its action, with what to write instead for its handler', async () => {
  const cases: ReadonlyArray<readonly [string, string, string, { more?: string; workspace?: Workspace }?]> = [
    ['clean', 'executor: claude, action: claude_review', LAST_REVIEW],
    ['clean', 'executor: codex, action: codex_gate', LAST_REVIEW],
    ['clean', 'executor: claude, action: last_review', LAST_REVIEW],
    // Right before the template's own: the added one is named, not the template's.
    ['fix', 'executor: claude, action: claude_review', LAST_REVIEW],
    ['clean', `executor: command, action: tests, command: tests, ${COMMAND}`, OWN_CHECK],
    ['simplify', `executor: command, action: tests, command: tests, ${COMMAND}`, OWN_CHECK],
    ['mr_text', `executor: command, action: tests, command: tests, ${COMMAND}`, OWN_CHECK],
    ['clean', `executor: command, action: e2e, command: e2e, ${COMMAND}`, OWN_CHECK, { workspace: E2E }],
    ['clean', 'executor: human, action: review_stop', PERSON],
    ['mr_text', 'executor: human, action: review_stop', PERSON],
    // A person answers the step, whatever handler its action has.
    ['clean', 'executor: human, action: ask', PERSON, { more: 'bindings:\n  actions:\n    ask: {executor: human, handler: clean}\n' }],
    ['implement', 'executor: claude, action: implement', 'to give the Implementer a skill, name it at steps.implement.skills.'],
    ['implement', 'executor: claude, action: fix', 'what a review finds goes to the step fix by itself, so leave this step out.'],
    ['implement', 'executor: claude, action: simplify', 'to change how a job simplifies, set the fields of steps.simplify.'],
    ['clean', 'executor: claude, action: design_review', 'write after: mr_text.'],
    ['dashboard_screenshots', 'executor: claude, action: design_review', 'write after: mr_text.'],
    ['clean', `executor: command, action: visual, command: visual, ${COMMAND}`, 'write after: last_review.', { more: VISUAL }],
    ['mr_text', 'executor: claude, action: mr_text', LEAVE_OUT],
    ['handover', 'executor: builtin, action: commit', LEAVE_OUT],
    ['clean', 'executor: builtin, action: evidence', LEAVE_OUT],
    ['clean', 'executor: builtin, action: note', LEAVE_OUT, { more: 'bindings:\n  actions:\n    note: {executor: builtin, handler: constructor}\n' }],
  ];
  for (const [anchor, step, instead, { more, workspace } = {}] of cases) {
    const text = adding([[anchor, `id: added, ${step}`]], more);
    const expected = [`workflows/demo.yaml:${at(text, 'action:')}: insert_after.0.step.action: No job can run the step added here: ${instead}`];
    assert.deepEqual(await lines(text, workspace === undefined ? {} : { workspace }), expected, text);
    // On the classic engine, which runs no added step, nothing of the order is refused.
    assert.deepEqual((await lines(text, { workflow: false, ...(workspace === undefined ? {} : { workspace }) })).filter((line) => line.includes('No job can run')), [], text);
  }
});

test('a paired capture right before the last review is named, and not the last review it would skip', async () => {
  const text = adding([['mr_text', `id: visual, executor: command, action: visual, command: visual, ${COMMAND}`]], VISUAL);
  const expected = [`workflows/demo.yaml:${at(text, 'action:')}: insert_after.0.step.action: No job can run the step visual here: write after: last_review.`];
  assert.deepEqual(await lines(text, { workspace: { ...WORKSPACE, lastReviewSkill: '/skills/last' } }), expected);
  // Without a last review nothing stands between them.
  assert.deepEqual(await lines(text), []);
});

test('two added steps with a fault each give two lines, in the order of the flow; the line is the shared file\'s where the step is', async () => {
  const text = adding([['mr_text', 'id: second, executor: human, action: review_stop'], ['clean', 'id: first, executor: claude, action: claude_review']]);
  assert.deepEqual(await lines(text), [
    `workflows/demo.yaml:${at(text, 'action: claude_review')}: insert_after.1.step.action: No job can run the step first here: ${LAST_REVIEW}`,
    `workflows/demo.yaml:${at(text, 'action: review_stop')}: insert_after.0.step.action: No job can run the step second here: ${PERSON}`,
  ]);
  // The first reading may follow the Fix, so its fault shows only at the review after it, behind the second one's.
  const readings = adding([['fix', 'id: first, executor: claude, action: claude_review'], ['first', 'id: second, executor: codex, action: codex_gate']]);
  assert.deepEqual(await lines(readings), [
    `workflows/demo.yaml:${at(readings, 'action: claude_review')}: insert_after.0.step.action: No job can run the step first here: ${LAST_REVIEW}`,
    `workflows/demo.yaml:${at(readings, 'action: codex_gate')}: insert_after.1.step.action: No job can run the step second here: ${LAST_REVIEW}`,
  ]);
  const own = 'schema_version: 1\nextends: shared\nsteps:\n  implement: {effort: low}\n';
  assert.deepEqual(await lines(own, { shared: text }), (await lines(text)).map((line) => line.replace('workflows/demo.yaml', 'workflows/_shared.yaml')));
});

test('a step of the template with another action gives one line where the settings file wrote it, whatever stands behind it', async () => {
  const withAction = (id: string): string => `No job can run the step ${id} with this action: leave its action out.`;
  for (const [id, fields] of [
    ['evidence', 'action: clean'],
    // What follows the step is right as the template has it, so it is not named too.
    ['clean', 'action: evidence'],
    ['mr_text', 'executor: builtin, action: clean, session: fresh, model: null'],
    // Allowed where it stands, but what the template has after it is not.
    ['simplify', 'action: mr_text, when: {fact: review_enabled, equals: true}'],
    ['clean', 'executor: human, action: review_stop'],
    // A step of the review round: the round is one place.
    ['codex_gate', 'executor: claude, action: simplify'],
  ] as const) {
    const text = `${HEAD}steps:\n  ${id}: {${fields}}\n`;
    const skills = id === 'mr_text' ? text.replace('model: null', 'model: null, skills: []') : text;
    assert.deepEqual(await lines(skills), [`workflows/demo.yaml:${at(skills, 'action:')}: steps.${id}.action: ${withAction(id)}`], skills);
  }
  // The action's own binding: the handler that the file gave it.
  const bound = `${HEAD}bindings:\n  actions:\n    clean: {executor: builtin, handler: evidence}\n`;
  assert.deepEqual(await lines(bound), [`workflows/demo.yaml:${at(bound, 'handler:')}: bindings.actions.clean.handler: ${withAction('clean')}`]);
  const asking = `${HEAD}bindings:\n  actions:\n    clean: {executor: human, handler: clean}\nsteps:\n  clean: {executor: human}\n`;
  assert.deepEqual(await lines(asking), [`workflows/demo.yaml:${at(asking, 'executor: human, handler')}: bindings.actions.clean.executor: ${withAction('clean')}`]);
  const person = `${HEAD}bindings:\n  executors:\n    builtin: {kind: human, handler: builtin}\n`;
  // One binding that several steps share is one fault: the first of them is named.
  assert.deepEqual(await lines(person), [`workflows/demo.yaml:${at(person, 'kind:')}: bindings.executors.builtin.kind: ${withAction('clean')}`]);
  // An action of another name with the template's own handler runs as the template's.
  const named = 'bindings:\n  actions:\n    our_review: {executor: claude, handler: claude_review, settings: {max_turns: SF_REVIEW_MAX_TURNS}}\nsteps:\n  claude_review: {action: our_review}\n';
  assert.deepEqual(await lines(HEAD + named), []);
  // And the fault before it stays the added step's.
  const both = adding([['fix', 'id: added, executor: claude, action: claude_review']], named);
  assert.deepEqual(await lines(both), [`workflows/demo.yaml:${at(both, 'action: claude_review')}: insert_after.0.step.action: No job can run the step added here: ${LAST_REVIEW}`]);
});

test('an action of the shared file that the workspace\'s file binds to another handler is named at that binding, and not at the step', async () => {
  const EMPTY = 'schema_version: 1\nextends: shared\n';
  const over = (bindings: string, more = ''): string => `${EMPTY}bindings:\n${bindings}${more}`;
  const tidy = (executor: string, handler: string): string => `  actions:\n    tidy: {executor: ${executor}, handler: ${handler}}\n`;
  const refusal = 'No job can run the step clean with this action: leave its action out.';
  // A step of the template.
  const alias = `${HEAD}bindings:\n${tidy('builtin', 'clean')}steps:\n  clean: {action: tidy}\n`;
  assert.deepEqual(await lines(EMPTY, { shared: alias }), []);
  const evidence = over(tidy('builtin', 'evidence'));
  assert.deepEqual(await lines(evidence, { shared: alias }), [`workflows/demo.yaml:${at(evidence, 'handler:')}: bindings.actions.tidy.handler: ${refusal}`]);
  const person = over(tidy('human', 'clean'), 'steps:\n  clean: {executor: human}\n');
  assert.deepEqual(await lines(person, { shared: alias }), [`workflows/demo.yaml:${at(person, 'executor: human, handler')}: bindings.actions.tidy.executor: ${refusal}`]);
  const kind = over('  executors:\n    builtin: {kind: human, handler: builtin}\n');
  assert.deepEqual(await lines(kind, { shared: alias }), [`workflows/demo.yaml:${at(kind, 'kind:')}: bindings.executors.builtin.kind: ${refusal}`]);
  // What the shared file bound differently without changing what runs is not named for it.
  for (const [id, handler] of [['clean', 'clean'], ['simplify', 'clean']] as const) {
    const robot = `${HEAD}bindings:\n  executors:\n    robot: {kind: builtin, handler: builtin}\n  actions:\n    ${id}: {executor: robot, handler: ${handler}}\nsteps:\n  ${id}: {executor: robot${id === 'simplify' ? ', skills: [], model: null, session: fresh, when: {fact: review_enabled, equals: true}' : ''}}\n`;
    assert.deepEqual(await lines(EMPTY, { shared: robot }), []);
    const asked = over('  executors:\n    robot: {kind: human, handler: builtin}\n');
    assert.deepEqual(await lines(asked, { shared: robot }), [`workflows/demo.yaml:${at(asked, 'kind:')}: bindings.executors.robot.kind: No job can run the step ${id} with this action: leave its action out.`]);
  }
  // The workspace's own choice of the action is what to leave out, whatever it binds the name to.
  const chosen = over(tidy('builtin', 'evidence'), 'steps:\n  clean: {action: tidy}\n');
  assert.deepEqual(await lines(chosen, { shared: `${HEAD}bindings:\n${tidy('builtin', 'clean')}` }), [`workflows/demo.yaml:${at(chosen, 'action:')}: steps.clean.action: ${refusal}`]);

  // A step that the shared file adds: what the workspace's file bound is to leave out, not the step.
  const rebound = 'No job can run the step added with this action: leave its action out.';
  const design = (anchor: string): string => adding([[anchor, 'id: added, executor: claude, action: tidy']], `bindings:\n${tidy('claude', 'design_review')}`);
  assert.deepEqual(await lines(EMPTY, { shared: design('mr_text') }), []);
  const reading = over(tidy('claude', 'claude_review'));
  assert.deepEqual(await lines(reading, { shared: design('mr_text') }), [`workflows/demo.yaml:${at(reading, 'handler:')}: bindings.actions.tidy.handler: ${rebound}`]);
  const robot = adding([['mr_text', 'id: added, executor: robot, action: tidy']], `bindings:\n  executors:\n    robot: {kind: builtin, handler: builtin}\n${tidy('robot', 'evidence')}`);
  assert.deepEqual(await lines(EMPTY, { shared: robot }), []);
  const answered = over(tidy('human', 'evidence'), 'steps:\n  added: {executor: human}\n');
  assert.deepEqual(await lines(answered, { shared: robot }), [`workflows/demo.yaml:${at(answered, 'executor: human, handler')}: bindings.actions.tidy.executor: ${rebound}`]);
  const asked = over('  executors:\n    robot: {kind: human, handler: builtin}\n');
  assert.deepEqual(await lines(asked, { shared: robot }), [`workflows/demo.yaml:${at(asked, 'kind:')}: bindings.executors.robot.kind: ${rebound}`]);
  // Bound again to the same handler it stands wrong as the shared file wrote it.
  const same = over(tidy('claude', 'design_review'));
  const misplaced = design('clean');
  assert.deepEqual(await lines(same, { shared: misplaced }), [`workflows/_shared.yaml:${at(misplaced, 'action: tidy')}: insert_after.0.step.action: No job can run the step added here: write after: mr_text.`]);
});

test('a condition of a template step that breaks the order is named at its when; one that only the job knows is not refused', async () => {
  const asTemplate = (id: string): string => `A job needs the step ${id} as the template has it: leave its when out.`;
  const refused = async (id: string, when: string, options: Options = {}): Promise<void> => {
    const text = `${HEAD}steps:\n  ${id}: {when: ${when}}\n`;
    assert.deepEqual(await lines(text, options), [`workflows/demo.yaml:${at(text, 'when:')}: steps.${id}.when: ${asTemplate(id)}`], text);
  };
  // Left out: the check after it would follow the reviews.
  await refused('clean', '{fact: e2e_configured, equals: true}');
  assert.deepEqual(await lines(`${HEAD}steps:\n  clean: {when: {fact: e2e_configured, equals: true}}\n`, { workspace: E2E }), []);
  await refused('mr_text', '{fact: fix_due, equals: true}');
  // Run where the template does not run it.
  await refused('fix', '{fact: review_enabled, equals: true}');
  await refused('review_stop', '{fact: review_enabled, equals: true}');
  // Two of them: the one that the next step needs is named.
  const two = `${HEAD}steps:\n  simplify: {when: {fact: e2e_configured, equals: true}}\n  clean: {when: {fact: e2e_configured, equals: true}}\n`;
  assert.deepEqual(await lines(two), [`workflows/demo.yaml:${at(two, 'when:')}: steps.clean.when: ${asTemplate('clean')}`]);
  // Only the job knows: the command's fact, a result, a simplification.
  for (const when of ['{fact: simplify_due, equals: true}', '{result: implement, status: pass}', '{fact: dashboard_screenshots_required, equals: false}']) {
    assert.deepEqual(await lines(`${HEAD}steps:\n  clean: {when: ${when}}\n`), [], when);
    assert.deepEqual(await lines(adding([['clean', `id: added, executor: claude, action: claude_review, when: ${when}`]])), [], when);
  }
});

test('a message holds the step\'s ID and no other value of a file', async () => {
  const text = adding([['clean', 'id: added, executor: claude, action: sentinel_action, principles: [sentinel_principle]']], 'bindings:\n  actions:\n    sentinel_action: {executor: claude, handler: sentinel_handler}\n');
  const [line, ...more] = await lines(text);
  assert.deepEqual(more, []);
  assert.ok(line!.endsWith(`: No job can run the step added here: ${LEAVE_OUT}`) && !line!.includes('sentinel'), line);
});
