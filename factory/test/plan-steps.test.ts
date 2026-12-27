// A workspace's own step that reads the plan with the plan check (insert_after: after: task_check): the
// settings file (src/workflow-places.ts), the sessions beside the check's, what their findings and their
// failures make of the check, the record, the lines of the ticket's page and of sf check-task
// (src/plan-steps.ts, src/task-check.ts). The checks run in this process with the fake Claude and Codex.
// Sessions that begin together take the fake's entries in any order, so each step has a model of its own
// and its entry names it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { addAttachment } from '../src/attachments.js';
import { loadConfig } from '../src/config.js';
import { JobStore } from '../src/jobs.js';
import { MAX_STEP_FINDINGS, MAX_STEP_SUMMARY_CHARS, PLAN_STEP_TIMEOUT_MS, type PlanStepLine, planStepLines, type PlanStepRecord, stepName, stepReading } from '../src/plan-steps.js';
import { checkPrompt } from '../src/prompts.js';
import { WITHHELD } from '../src/redact.js';
import { REVIEW_DENIED_TOOLS, SEVERITY_DEFINITIONS } from '../src/review.js';
import { DASHBOARD_TOKEN_FILE, MCP_TOKEN_FILE } from '../src/secrets.js';
import { skillMembers } from '../src/skills.js';
import { codexCheckPrompt } from '../src/task-check-codex.js';
import { type CheckFinding, type CheckOutput, type CheckRecord, type CheckRun, CheckStore, checkLines, checkSettings, checkSummary, runTaskCheck, TaskChecks, taskSha256 } from '../src/task-check.js';
import { FINDING_KIND_DEFINITIONS, POINTS_INSTRUCTION, proposalId } from '../src/task-check-output.js';
import { manualCheckSettings } from '../src/task-check-settings.js';
import { DRAFT_MARKER, writeTask } from '../src/task-file.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { planningExecutor } from '../src/workflow-agent.js';
import { prepareWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { formatDiagnostic, loadWorkflow, WorkflowError } from '../src/workflow.js';
import type { Template } from '../src/workflow-schema.js';
import { assertPathDenials, bwrapLog, codexLog, codexScript, type Env, fakeCodex, git, newEnv, newRepo, processEnv, reviewLog, reviewScript, runCli, skillsSourceDir, temp } from './support/harness.js';

let counter = 0;

// ---------- The settings file ----------

// The step of the Goal's example, and a file that inserts it with some lines replaced (an undefined one
// leaves the line out), more lines of the file and another place.
const EXAMPLE = { id: 'plan_security', executor: 'claude', action: 'skill', skills: '[grilling]', findings: 'fix' };
const lines = (fields: Record<string, string | undefined>): string[] => Object.entries(fields).flatMap(([field, value]) => (value === undefined ? [] : [`      ${field}: ${value}`]));
const insert = (fields: Record<string, string | undefined>, after = 'task_check'): string[] => [`  - after: ${after}`, '    step:', ...lines(fields)];
const planStep = (changes: Record<string, string | undefined> = {}, more: string[] = [], after = 'task_check', base = 'classic'): string =>
  ['schema_version: 1', `extends: ${base}`, 'insert_after:', ...insert({ ...EXAMPLE, ...changes }, after), ...more, ''].join('\n');
const LOADED = { ...EXAMPLE, skills: ['grilling'] };

// A settings folder with the workspace demo's own file and the shared one, when given.
async function folder(own?: string, shared?: string): Promise<string> {
  const root = join(temp, `plan-steps-config-${counter++}`);
  await mkdir(join(root, 'workflows'), { recursive: true });
  for (const [name, text] of [['demo', own], ['_shared', shared]] as const) {
    if (text !== undefined) {
      await writeFile(join(root, 'workflows', `${name}.yaml`), text);
    }
  }
  return root;
}
const effective = async (own?: string, shared?: string): Promise<Template> => (await loadWorkflow('demo', await folder(own, shared))).workflow;

// The diagnostics a failing load throws, formatted.
async function failure(run: () => Promise<unknown>): Promise<string[]> {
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

// The line:column of needle in text, one-based.
function at(text: string, needle: string): string {
  const index = text.indexOf(needle);
  assert.notEqual(index, -1, `${needle} not in the text`);
  const before = text.slice(0, index).split('\n');
  return `${before.length}:${before.at(-1)!.length + 1}`;
}

test('the example of the guide loads: the step stands in planning.steps and not in the flow, the rest is the template\'s; sf workflow validate prints it under planning', async () => {
  const classic = await effective();
  const workflow = await effective(planStep());
  assert.deepEqual(workflow, { ...classic, planning: { ...classic.planning!, steps: [LOADED] } });
  assert.equal(Object.hasOwn(classic.planning!, 'steps'), false);
  const env = await newEnv('plan-steps-validate');
  await newRepo(env, 'plan-steps-validate-repo', false);
  await putFile(env, planStep());
  const run = await runCli(env, ['workflow', 'validate', 'app']);
  assert.equal(run.code, 0, run.stderr);
  const printed = parseYaml(run.stdout) as Template;
  assert.deepEqual([printed.planning!.steps, JSON.stringify(printed.flow).includes('plan_security')], [[LOADED], false]);
});

test('a step of the shared file comes before the workspace\'s; the workspace changes the shared one by its ID and switches an optional one off; a step after implement stands beside them', async () => {
  const shared = planStep({ optional: 'true' });
  const second = insert({ id: 'plan_wording', executor: 'claude', action: 'skill', skills: '[tdd]', findings: 'comments' });
  const own = (steps: string): string => ['schema_version: 1', 'extends: shared', 'insert_after:', ...second, `steps: ${steps}`, ''].join('\n');
  const both = (await effective(own('{plan_security: {model: opus, effort: low, timeout_ms: 90000, findings: comments, skills: [tdd]}}'), shared)).planning!.steps!;
  assert.deepEqual(both.map(({ id, model, effort, timeout_ms: limit, findings, skills }) => [id, model, effort, limit, findings, skills]), [
    ['plan_security', 'opus', 'low', 90_000, 'comments', ['tdd']], ['plan_wording', undefined, undefined, undefined, 'comments', ['tdd']],
  ]);
  const off = (await effective(own('{plan_security: {enabled: false}}'), shared)).planning!.steps!;
  assert.deepEqual(off.map(({ id, enabled }) => [id, enabled]), [['plan_security', false], ['plan_wording', undefined]]);
  // It keeps the file that set it: the place a message about its skills names.
  const loaded = await loadWorkflow('demo', await folder(own('{plan_security: {skills: [tdd]}}'), shared));
  assert.deepEqual([0, 1].map((index) => loaded.setIn(['planning', 'steps', index, 'skills'])), ['workflows/demo.yaml', 'workflows/demo.yaml']);
  // The job's own step, and its transition, are untouched by one with the plan check.
  const beside = await effective(planStep({}, insert({ id: 'human_review', executor: 'claude', action: 'skill', skills: '[tdd]' }, 'implement')));
  assert.deepEqual([beside.flow.children[1]!.id, beside.transitions!.at(-1)!.id, beside.planning!.steps!.map(({ id }) => id)], ['human_review', 'human_review-fix', ['plan_security']]);
});

test('a job never sees the step: its snapshot has the same bytes with and without it, and a Task cannot change it', async () => {
  const env = await newEnv('plan-steps-snapshot', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_CODEX: fakeCodex });
  const config = loadConfig(processEnv(env));
  const workspace = { name: 'demo', readCheckout: '/repo', workCheckout: '/repo', testCommand: 'npm test' };
  const task = '---\nticket: T-1\ntitle: Task\nbase: main\n---\n\n# T-1: Task\n';
  const bytes = async (own?: string): Promise<Buffer> => prepareWorkflowSnapshot(workspace, config, task, undefined, await folder(own));
  assert.deepEqual(await bytes(planStep()), await bytes());
  assert.deepEqual(await bytes(planStep({ executor: 'codex' })), await bytes());
  for (const override of ['plan_security:model=opus', 'plan_security:enabled=false']) {
    const read = taskWorkflow(task.replace('base: main\n', `base: main\noverrides: ${override}\n`), 'T-1.md');
    assert.deepEqual(await failure(async () => loadWorkflow('demo', await folder(planStep({ optional: 'true' })), read)), ['T-1.md: overrides entry 1: Unknown step.']);
  }
});

const BEFORE_START = 'Before the start a step of your own stands only with the plan check: write after: task_check.';
const ONLY_SKILL = 'With the plan check only a step with the action skill can stand: write action: skill.';
const OTHER_FIELD = 'With the plan check a step takes only id, executor, action, skills, model, effort, timeout_ms, findings, optional and enabled: remove it here.';
const NO_SKILL = 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].';

test('who reads is the handler of the executor that the workflow binds, and Codex by its name alone where none is bound', async () => {
  const readerOf = async (text: string): Promise<string | undefined> => {
    const { bindings, planning } = await effective(text);
    return planningExecutor(bindings, planning!.steps![0]!)?.handler;
  };
  assert.equal(await readerOf(planStep()), 'claude');
  assert.equal(await readerOf(planStep({ executor: 'reader' }, ['bindings: {executors: {reader: {kind: agent, handler: codex}}}'])), 'codex');
  assert.equal(planningExecutor({ executors: { claude: { kind: 'agent', handler: 'claude' } } }, { executor: 'codex' })?.handler, 'codex');
  assert.equal(planningExecutor({}, { executor: 'reader' }), undefined);
  const swapped = 'bindings: {executors: {codex: {kind: agent, handler: claude}}, actions: {skill: {executor: codex, handler: skill}}}';
  assert.equal(await readerOf(planStep({ executor: 'codex' }, [swapped])), 'claude');
});

test('each mistake is refused at its line and without a value of the file: another stage, a step after an added one, another action, a field it does not take, no skill, another executor, a switch, an effort, an ID that is taken, a skill that is not installed', async () => {
  const of = 'insert_after.0.step';
  const second = (fields: Record<string, string | undefined>, after: string): string => planStep({}, insert({ ...EXAMPLE, ...fields }, after).map((line) => line.replace('after: ', 'after:  ')));
  // Each refusal is the only one of its file: [the file, the text it is cited at, the field, the message].
  const refusals: Array<[string, string, string, string]> = [
    ...['request', 'planner_session', 'write_task', 'points', 'plan_revision', 'approval', 'queue'].map((stage): [string, string, string, string] => [planStep({}, [], stage), 'after: ', 'insert_after.0.after', BEFORE_START]),
    [planStep({ action: 'clean', executor: 'builtin', skills: undefined, findings: undefined }, [], 'approval'), 'after: ', 'insert_after.0.after', BEFORE_START],
    [second({ id: 'second_look' }, 'plan_security'), 'after:  ', 'insert_after.1.after', BEFORE_START],
    [planStep({ action: 'clean', executor: 'builtin', skills: undefined, findings: undefined }), 'action', `${of}.action`, ONLY_SKILL],
    [planStep({ action: 'claude_review', skills: undefined, findings: undefined }), 'action', `${of}.action`, ONLY_SKILL],
    ...['session: fresh', 'hooks: {before: []}', 'principles: [SENTINEL]', 'when: {fact: fix_due, equals: true}', 'escalate: true', 'budget: {cost_usd: 1}', 'floor: review', 'title: SENTINEL', 'to: SENTINEL', 'command: SENTINEL', 'color: SENTINEL', 'session: {SENTINEL: 1}']
      .map((line): [string, string, string, string] => {
        const field = line.split(':')[0]!;
        return [planStep({ [field]: line.slice(field.length + 2) }), `${field}: `, `${of}.${field}`, OTHER_FIELD];
      }),
    [planStep({ skills: '[]' }), 'skills', `${of}.skills`, NO_SKILL],
    [planStep({ skills: undefined }), 'step:', `${of}.skills`, NO_SKILL],
    [planStep({ enabled: 'false' }), 'enabled', `${of}.enabled`, 'Only an optional step can be disabled.'],
    [planStep({ effort: 'minimal' }), 'effort', `${of}.effort`, 'Effort must be one of low, medium, high, xhigh, max.'],
    [planStep({ executor: 'codex', effort: 'max' }), 'effort', `${of}.effort`, 'Effort must be one of low, medium, high, xhigh.'],
    [planStep({ executor: 'command' }), 'executor', `${of}.executor`, 'Write executor: claude or executor: codex for a skill step beside the plan check.'],
    ...['implement', 'delivery', 'approval', 'task_check', 'merge'].map((id): [string, string, string, string] => [planStep({ id }), 'id: ', `${of}.id`, 'Duplicate node ID.']),
    [second({ skills: '[tdd]' }, 'task_check'), 'id: plan_security\n      executor: claude\n      action: skill\n      skills: [tdd]', 'insert_after.1.step.id', 'Duplicate node ID.'],
  ];
  for (const [text, needle, field, message] of refusals) {
    assert.deepEqual(await failure(() => effective(text)), [`workflows/demo.yaml:${at(text, needle)}: ${field}: ${message}`], text);
  }
  // The same in the shared file, and in the workspace's change of a shared step: cited where the mistake stands.
  const field = planStep({ session: 'fresh' });
  assert.deepEqual(await failure(() => effective(undefined, field)), [`workflows/_shared.yaml:${at(field, 'session')}: ${of}.session: ${OTHER_FIELD}`]);
  for (const [patch, needle, message] of [['{skills: []}', 'skills', NO_SKILL], ['{when: {fact: fix_due, equals: true}}', 'when', OTHER_FIELD], ['{enabled: false}', 'enabled', 'Only an optional step can be disabled.']] as const) {
    const own = `schema_version: 1\nextends: shared\nsteps:\n  plan_security: ${patch}\n`;
    assert.deepEqual(await failure(() => effective(own, planStep())), [`workflows/demo.yaml:${at(own, needle)}: steps.plan_security.${needle}: ${message}`]);
  }
  // A field that no patch has, one that no such step takes in a wrong form, and a preview in either form.
  for (const patch of ['color: SENTINEL', 'floor: SENTINEL', 'session: {SENTINEL: 1}', 'budget: SENTINEL', 'title: SENTINEL', 'preview: {command: web, port: 4000}', 'preview: {SENTINEL: 1}']) {
    const [name] = patch.split(':');
    const own = `schema_version: 1\nextends: shared\nsteps:\n  plan_security:\n    ${patch}\n`;
    assert.deepEqual([...new Set(await failure(() => effective(own, planStep())))], [`workflows/demo.yaml:${at(own, `${name}: `)}: steps.plan_security.${name}: ${OTHER_FIELD}`], patch);
  }
  // Two at once, each at its own; a wrong value of a field that it takes, and a step of the job, keep today's words.
  const mixed = 'schema_version: 1\nextends: shared\nsteps:\n  plan_security: {color: x, timeout_ms: soon, shape: y}\n  implement: {color: x}\n  simplify: {preview: {command: web, port: 4000}}\n';
  assert.deepEqual((await failure(() => effective(mixed, planStep()))).map((line) => line.replace(/^\S+ /, '')), [
    `steps.plan_security.color: ${OTHER_FIELD}`, 'steps.plan_security.timeout_ms: Expected number.', `steps.plan_security.shape: ${OTHER_FIELD}`, 'steps.implement.color: Unknown field.',
  ]);
  const elsewhere = 'schema_version: 1\nextends: shared\nsteps:\n  simplify: {preview: {command: web, port: 4000}}\n';
  assert.deepEqual((await failure(() => effective(elsewhere, planStep()))).map((line) => line.replace(/^\S+ /, '')), ['steps.simplify.preview: Only the template\'s builtin handover step takes a preview.']);
  // A skill that is not installed, where the lists of the planning stages are asked.
  const missing = planStep({ skills: '[grilling, SENTINEL]'.toLowerCase() });
  assert.deepEqual(await failure(async () => loadWorkflow('demo', await folder(missing), undefined, undefined, undefined, () => skillMembers())),
    [`workflows/demo.yaml:${at(missing, 'skills')}: ${of}.skills: Skill 2 is not installed (sf skills lists the installed ones).`]);
});

// ---------- The check ----------

const finding = (severity: CheckFinding['severity'], problem = `A ${severity} problem.`, kind: CheckFinding['kind'] = 'decision'): CheckFinding => ({ kind, severity, where: '## Behaviour', problem, expected: 'Say which.' });
const READY: CheckOutput = { paraphrase: 'The Task greets the reader.', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };
const NOTE = finding('nit', 'The title is long.', 'unclear');
const OWN = finding('major', 'It names no test.', 'missing');
const SUMMARY = 'Read the plan and the README.';

// The step's own model, the entry of the fake Claude that answers it, and one of the check's.
const SECURITY = 'fake-security';
const WORDING = 'fake-wording';
const says = (findings: CheckFinding[], more: Record<string, unknown> = {}, model = SECURITY): Record<string, unknown> => ({ model, output: { summary: SUMMARY, findings }, ...more });
const checked = (output: Partial<CheckOutput> = {}, more: Record<string, unknown> = {}): Record<string, unknown> => ({ output: { ...READY, ...output }, ...more });

const putFile = async (env: Env, text: string): Promise<void> => {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), text);
};

// A Task of a hundred lines, those of changed put otherwise: a revision of a few lines is one a follow-up reads.
// It states its points, so the check is asked for no estimate; points '' leaves them out.
const taskText = (changed: readonly number[] = [], points = 'points: 3\n'): string => `---\nticket: C-1\ntitle: Greet the reader\nbase: main\n${points}scope: [README.md]\n---\n\n# C-1: Greet the reader\n\n${Array.from({ length: 90 }, (_, index) => `${changed.includes(index) ? 'changed' : 'line'} ${index}`).join('\n')}\n`;

// A workspace app with the settings file and a Task C-1; its checks, made in this process with the
// environment of env (the fake Claude and Codex, the test run's own temporary folder).
interface Bench {
  env: Env;
  workspace: { name: string; readCheckout: string; workCheckout: string };
  checks: TaskChecks;
  put: (text: string) => Promise<void>;
  start: (signal?: AbortSignal) => Promise<CheckRecord | undefined>;
  check: (reviews: unknown[], signal?: AbortSignal) => Promise<CheckRecord>;
  lines: () => Promise<PlanStepLine[] | undefined>;
}
// The harness makes the fake Codex before the first test.
const codex = (): Record<string, string> => ({ SF_GATE: 'codex', SF_CODEX: fakeCodex });
const AS_ENV = ['HOME', 'PATH', 'TMPDIR'] as const;
async function bench(t: TestContext, file: string | undefined, extra: Record<string, string> = {}): Promise<Bench> {
  const name = `plan-steps-${counter++}`;
  const env = await newEnv(name, { SF_REVIEW_MODEL: 'fake-checker', SF_REVIEW_EFFORT: 'high', SF_TASK_CHECK_MAX_TURNS: '9', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  if (file !== undefined) {
    await putFile(env, file);
  }
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const put = async (text: string): Promise<void> => void await writeTask(workspace, 'C-1', text, new JobStore(env.state));
  await put(taskText());
  const saved = AS_ENV.map((key) => [key, process.env[key]] as const);
  const given = processEnv(env);
  AS_ENV.forEach((key) => { process.env[key] = given[key]; });
  t.after(() => saved.forEach(([key, value]) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }));
  const checks = new TaskChecks({ ...checkSettings(loadConfig(given), env.config), resolve: async () => workspace });
  const start = async (signal = new AbortController().signal): Promise<CheckRecord | undefined> => (await checks.startAuto('app', 'C-1', signal)).ended;
  const check = async (reviews: unknown[], signal?: AbortSignal): Promise<CheckRecord> => {
    await reviewScript(env, reviews);
    const record = await start(signal) ?? assert.fail('the check stored no record');
    // What a later reader gets is what the check answered.
    assert.deepEqual(await checks.store.read('app', 'C-1', record.sha256), JSON.parse(JSON.stringify(record)));
    return record;
  };
  return { env, workspace, checks, put, start, check, lines: async () => (await checks.view('app', 'C-1', undefined, { steps: true })).step_lines };
}

const option = (argv: string[], name: string): string | undefined => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
type LoggedReview = Awaited<ReturnType<typeof reviewLog>>[number];
const sessionOf = async (env: Env, model: string): Promise<LoggedReview> => (await reviewLog(env)).filter(({ argv }) => option(argv, 'model') === model).at(-1) ?? assert.fail(`no session of ${model}`);
const verdictOf = (record: CheckRecord): unknown[] => [record.status, record.output?.verdict, record.output?.findings];
const FIX = planStep({ model: SECURITY });
const COMMENTS = planStep({ model: SECURITY, findings: 'comments' });
const TWO = (first: string, second: string): string => planStep({ model: SECURITY, findings: first }, insert({ id: 'plan-wording', executor: 'claude', action: 'skill', skills: '[tdd]', model: WORDING, findings: second }));

test('findings: fix, also left out: a major after a ready check makes the plan not ready, stands once at the end of the list with the step\'s name, and counts once; a nit leaves it ready; a contradiction is a blocker', async (t) => {
  const { env, checks, check, put } = await bench(t, planStep({ model: SECURITY, findings: undefined }));
  const major = finding('major', 'The token goes to the log.');
  const held = await check([says([major, finding('nit')]), checked({ findings: [NOTE] })]);
  assert.deepEqual(verdictOf(held), ['checked', 'not_ready', [NOTE, { ...major, problem: 'Plan security: The token goes to the log.' }, { ...finding('nit'), problem: 'Plan security: A nit problem.' }]]);
  const summary = await checks.summary('app', 'C-1');
  assert.deepEqual([summary.state, summary.blockers, summary.majors, summary.nits], ['not_ready', 0, 1, 2]);
  assert.deepEqual(checkSummary(held, held.sha256, false), summary);
  const [step, ...none] = held.own_steps!;
  assert.deepEqual([none, { ...step!, started_at: '', ended_at: '' }], [[], {
    id: 'plan_security', findings: 'fix', output: { summary: SUMMARY, findings: [major, finding('nit')] }, error: null, model: 'fake-model', effort: 'high', skills: ['grilling'], cost_usd: 0.0456, started_at: '', ended_at: '',
  } satisfies PlanStepRecord]);
  assert.ok(step!.started_at <= step!.ended_at);

  await put(taskText([1]));
  const ready = await check([says([finding('nit')]), checked()]);
  assert.deepEqual(verdictOf(ready), ['checked', 'ready', [{ ...finding('nit'), problem: 'Plan security: A nit problem.' }]]);
  await put(taskText([1, 2]));
  const contradiction = finding('nit', 'The README is not empty.', 'contradiction');
  const blocked = await check([says([contradiction]), checked()]);
  assert.deepEqual(verdictOf(blocked), ['checked', 'not_ready', [{ ...contradiction, severity: 'blocker', problem: 'Plan security: The README is not empty.' }]]);
  assert.equal(blocked.own_steps![0]!.output!.findings[0]!.severity, 'blocker');
  // Every check read by two sessions.
  assert.equal((await reviewLog(env)).length, 6);
});

test('findings: comments: a blocker changes nothing in the verdict, the list and the counts, of a ready plan and of one that is not', async (t) => {
  const { checks, check, put } = await bench(t, COMMENTS);
  const comments = [finding('blocker'), finding('major', 'x', 'contradiction')];
  const ready = await check([says(comments), checked({ findings: [NOTE] })]);
  assert.deepEqual(verdictOf(ready), ['checked', 'ready', [NOTE]]);
  assert.deepEqual([ready.own_steps![0]!.findings, ready.own_steps![0]!.output!.findings.map(({ severity }) => severity)], ['comments', ['blocker', 'blocker']]);
  const summary = await checks.summary('app', 'C-1');
  assert.deepEqual([summary.state, summary.blockers, summary.majors, summary.nits], ['ready', 0, 0, 1]);
  await put(taskText([1]));
  assert.deepEqual(verdictOf(await check([says(comments), checked({ findings: [OWN], verdict: 'not_ready' })])), ['checked', 'not_ready', [OWN]]);
});

test('two steps keep the files\' order whichever ends first, and both answers are kept as decided: the 30 most severe findings, the summary cut at 400 characters', async (t) => {
  const { check, put } = await bench(t, TWO('fix', 'fix'));
  const many = [...Array.from({ length: 31 }, (_, index) => finding('nit', `nit ${index}`)), finding('major', 'the last one')];
  for (const [index, slow] of [SECURITY, WORDING].entries()) {
    await put(taskText([index]));
    const late = (model: string): Record<string, unknown> => (model === slow ? { delayMs: 400 } : {});
    const record = await check([says([finding('nit', 'first')], late(SECURITY)), { model: WORDING, output: { summary: '😀'.repeat(300), findings: many }, ...late(WORDING) }, checked()]);
    assert.deepEqual(record.own_steps!.map(({ id }) => id), ['plan_security', 'plan-wording']);
    const [first, last] = record.own_steps!;
    assert.equal(first!.ended_at > last!.ended_at, slow === SECURITY);
    assert.deepEqual(record.output!.findings.map(({ problem }) => problem), ['Plan security: first', ...many.slice(0, 29).map(({ problem }) => `Plan wording: ${problem}`), 'Plan wording: the last one']);
    assert.equal(last!.output!.findings.length, MAX_STEP_FINDINGS);
    const { summary } = last!.output!;
    assert.ok(summary.length <= MAX_STEP_SUMMARY_CHARS && summary.length > MAX_STEP_SUMMARY_CHARS - 3 && /^(?:😀)+…$/u.test(summary), summary);
  }
});

test('the session: the check\'s checkout, tools and denials, turns and guard; its own model, effort and time limit, else the check\'s and ten minutes; the prompt keeps the check\'s lines but for the opening and the answer', async (t) => {
  const asked: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { asked.push(ms); return timeout(ms); });
  const { env, check, put } = await bench(t, planStep({ model: SECURITY, effort: 'low', timeout_ms: '123456' }), { SF_REVIEW: 'off' });
  await check([says([], { probes: [{ tool: 'Read', input: { file_path: '/etc/passwd' } }, { tool: 'Read', input: { file_path: 'README.md' } }] }), checked()]);
  const [own, main] = [await sessionOf(env, SECURITY), await sessionOf(env, 'fake-checker')];
  assert.equal(own.cwd, main.cwd);
  assert.deepEqual(['tools', 'disallowedTools', 'max-turns', 'effort', 'permission-mode', 'setting-sources'].map((name) => option(own.argv, name)),
    [...['tools', 'disallowedTools', 'max-turns'].map((name) => option(main.argv, name)), 'low', ...['permission-mode', 'setting-sources'].map((name) => option(main.argv, name))]);
  assert.deepEqual([option(own.argv, 'tools'), option(own.argv, 'max-turns'), option(main.argv, 'effort')], ['Read,Grep,Glob', '9', 'high']);
  assertPathDenials(own.argv, env, own.cwd, REVIEW_DENIED_TOOLS);
  const settingsOf = ({ argv }: LoggedReview): unknown => JSON.parse(argv[argv.indexOf('--settings') + 1]!);
  // The sandbox but for each session's own temporary folder.
  const bare = (entry: LoggedReview): string => JSON.stringify(settingsOf(entry)).replaceAll(entry.tmpdir?.path ?? 'none', '<tmp>');
  assert.equal(bare(own), bare(main));
  assert.ok(asked.includes(123_456) && !asked.includes(PLAN_STEP_TIMEOUT_MS), asked.join());
  // The guard of the check holds the step's reads: outside refused, inside answered.
  const probes = (await readFile(join(env.home, 'fake-probe.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { tool: string; decision: string });
  assert.deepEqual(probes.filter(({ tool }) => tool === 'Read').map(({ decision }) => decision), ['deny', 'allow']);

  assert.match(own.prompt, /\n<skill name="grilling">\n[^]*Interview the user relentlessly[^]*<\/skill>\n/);
  assert.ok(own.prompt.startsWith('The step Plan security (plan_security) reads the Task file of ticket C-1, before an Implementer builds it. You read; you change nothing.\n'), own.prompt);
  for (const line of [...Object.values(FINDING_KIND_DEFINITIONS), ...Object.values(SEVERITY_DEFINITIONS)]) {
    assert.ok(own.prompt.includes(`: ${line}.`), line);
  }
  assert.ok(own.prompt.includes('holds the start until the Task file is changed') && own.prompt.includes('At most 30 findings are kept') && own.prompt.endsWith(`<task_file path=".software-factory/C-1.md">\n${taskText().trimEnd()}\n</task_file>`));
  assert.ok(!own.prompt.includes('paraphrase') && !main.prompt.includes('<skill'));
  assert.equal(main.prompt, checkPrompt('C-1', taskText()));
  assert.deepEqual(Object.keys((JSON.parse(option(own.argv, 'json-schema')!) as { properties: object }).properties), ['summary', 'findings']);
  // The line on the checkout and the tools is the check's, word for word.
  assert.equal(own.prompt.split('\n')[1], main.prompt.split('\n')[1]);
  assert.match(own.prompt.split('\n')[1]!, /^The current directory is a checkout .*Read, Grep and Glob/);

  // Without a model and an effort of its own it has the check's, those of the workspace's plan check first.
  asked.length = 0;
  await putFile(env, planStep({}, ['planning: {task_check: {claude: {model: fake-policy, effort: xhigh, max_turns: 4}}}']));
  await put(taskText([1]));
  await check([{ model: 'fake-policy', output: { summary: SUMMARY, findings: [] } }]);
  const both = (await reviewLog(env)).filter(({ argv }) => option(argv, 'model') === 'fake-policy');
  assert.deepEqual(both.map(({ argv }) => [option(argv, 'effort'), option(argv, 'max-turns')]), [['xhigh', '4'], ['xhigh', '4']]);
  assert.ok(asked.includes(PLAN_STEP_TIMEOUT_MS), asked.join());
  assert.equal(PLAN_STEP_TIMEOUT_MS, 600_000);
});

test('a step of comments is told that nothing of it holds the start, and the name in words follows the pages\' rule', () => {
  const [fix, comments] = (['fix', 'comments'] as const).map((findings) => stepReading('C-1', { id: 'plan_security', findings }).lines.join('\n'));
  assert.ok(fix!.includes('Your findings join those of the plan check') && comments!.includes('none holds the start, and none goes to the Implementer'));
  assert.deepEqual(['plan_security', 'plan-security', 'a__b--c', 'one', 'read_', '_'].map(stepName), ['Plan security', 'Plan security', 'A b c', 'One', 'Read', '_']);
});

test('it runs beside Claude, beside Codex alone and beside both; with Codex alone its finding counts like any other', async (t) => {
  const codexAnswer = { output: { ...READY, paraphrase: 'Codex read it.' } };
  for (const [executor, sessions, runs] of [['claude', 2, 0], ['codex', 1, 1], ['both', 2, 1]] as const) {
    const { env, check } = await bench(t, planStep({ model: SECURITY }, [`planning: {task_check: {executor: ${executor}}}`]), codex());
    await codexScript(env, [codexAnswer]);
    const record = await check([says([OWN]), checked()]);
    assert.deepEqual(verdictOf(record), ['checked', 'not_ready', [{ ...OWN, problem: `Plan security: ${OWN.problem}` }]], executor);
    assert.deepEqual([(await reviewLog(env)).length, runs === 0 ? 0 : (await codexLog(env)).length], [sessions, runs], executor);
    assert.deepEqual([record.own_steps!.length, record.codex?.status], [1, executor === 'both' ? 'checked' : undefined], executor);
    if (runs > 0) {
      assert.equal((await codexLog(env))[0]!.prompt, codexCheckPrompt(checkPrompt('C-1', taskText())), executor);
    }
    // A step of Claude says nothing of an executor or of tokens.
    assert.deepEqual(['executor', 'tokens'].map((field) => Object.hasOwn(record.own_steps![0]!, field)), [false, false], executor);
  }
});

// ---------- A step that Codex reads ----------

const WITH_CLAUDE = 'planning: {task_check: {executor: claude}}';
const argAfter = (argv: string[], name: string): string => argv[argv.indexOf(name) + 1]!;

test('a Codex step reads in the check\'s checkout and in the sandbox of the Codex check, with the plan, its skills and a folder of its own; its tokens stand beside the check\'s dollars', async (t) => {
  const file = planStep({ executor: 'codex', model: 'gpt-5.4', effort: 'xhigh' }, [WITH_CLAUDE]);
  const { env, workspace, check, lines: linesNow } = await bench(t, file, { ...codex(), SF_CODEX_MODEL: 'gpt-5.3-codex', SF_CODEX_EFFORT: 'low' });
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [finding('nit')] } }]);
  const ready = await check([checked()]);
  assert.deepEqual(verdictOf(ready), ['checked', 'ready', [{ ...finding('nit'), problem: 'Plan security: A nit problem.' }]]);
  const [step] = ready.own_steps!;
  assert.deepEqual([step!.executor, step!.model, step!.effort, step!.tokens, step!.cost_usd, ready.cost_usd, ready.codex_tokens, ready.codex], [
    'codex', 'gpt-5.4', 'xhigh', { input: 1000, cached_input: 200, output: 100 }, 0, 0.0456, undefined, undefined,
  ]);
  const ms = Date.parse(step!.ended_at) - Date.parse(step!.started_at);
  assert.deepEqual(await linesNow(), [{ text: `Plan security (Codex) read this plan: 1 note. ${SUMMARY} 1100 tokens.`, failed: false, run: { model: 'gpt-5.4', cost_usd: null, ms } }]);

  const [[own], [main]] = [await codexLog(env), await reviewLog(env)];
  assert.equal(own!.cwd, main!.cwd);
  assert.equal(main!.prompt, checkPrompt('C-1', taskText()));
  // The prompt of a Claude step but for the line about its tools.
  const reading = stepReading('C-1', { id: 'plan_security', findings: 'fix' });
  const skill = /<skill name="grilling">\n[^]*?<\/skill>/.exec(own!.prompt)![0];
  const claudes = checkPrompt('C-1', taskText(), undefined, skill, undefined, undefined, undefined, undefined, reading).split('\n');
  const codexs = own!.prompt.split('\n');
  assert.deepEqual(codexs.filter((_, index) => index !== 1), claudes.filter((_, index) => index !== 1));
  assert.match(codexs[1]!, /read-only commands inside this directory.*do not read credentials.*output schema: summary and findings\./);
  assert.doesNotMatch(own!.prompt, /paraphrase|Read, Grep and Glob/);
  assert.equal(argAfter(own!.argv, '--model'), 'gpt-5.4');
  assert.ok(own!.argv.includes('model_reasoning_effort=xhigh'));

  // The sandbox: the checkout read-only, one folder to write in, and the work checkout's Task folder hidden.
  const wrapped = (await bwrapLog(env)).find(({ argv }) => argv.includes(fakeCodex))!.argv;
  const checkout = wrapped.indexOf(own!.cwd);
  assert.deepEqual(wrapped.slice(checkout - 1, checkout + 2), ['--ro-bind', own!.cwd, own!.cwd]);
  const hidden = wrapped.flatMap((arg, index) => (arg === '--tmpfs' ? [wrapped[index + 1]!] : []));
  const taskDir = join(workspace.workCheckout, '.software-factory');
  assert.ok(hidden.some((path) => taskDir === path || taskDir.startsWith(`${path}/`)), hidden.join());
  assert.ok(!wrapped.includes(workspace.workCheckout));
  const folder = wrapped[wrapped.lastIndexOf('--bind') + 1]!;
  assert.match(folder, /\/skill-[^/]+$/);
  assert.deepEqual([dirname(folder), dirname(argAfter(own!.argv, '--output-schema')), dirname(argAfter(own!.argv, '--output-last-message'))], [dirname(own!.cwd), folder, folder]);
});

test('a Codex step gets the check\'s pictures, and of a repository that keeps its Task files the checkout\'s Task folder is hidden too, after the checkout is mounted', async (t) => {
  const { env, workspace, check, put } = await bench(t, planStep({ executor: 'codex' }, [WITH_CLAUDE]), codex());
  await writeFile(join(workspace.workCheckout, '.software-factory', 'OTHER.md'), 'Another plan.\n');
  git(workspace.workCheckout, 'add', '-f', '.software-factory/OTHER.md');
  git(workspace.workCheckout, 'commit', '-q', '-m', 'another plan');
  const picture = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
  await addAttachment(workspace, 'C-1', picture, new JobStore(env.state));
  await put(`${taskText()}\n![the mockup](C-1/1.png)\n`);
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [] } }]);
  assert.equal((await check([checked()])).status, 'checked');
  const [own] = await codexLog(env);
  assert.deepEqual(own!.images.map(({ sha256 }) => sha256), [createHash('sha256').update(picture).digest('hex')]);
  const wrapped = (await bwrapLog(env)).find(({ argv }) => argv.includes(fakeCodex))!.argv;
  const hidden = wrapped.indexOf(join(own!.cwd, '.software-factory'));
  assert.deepEqual([wrapped[hidden - 1], hidden > wrapped.indexOf(own!.cwd)], ['--tmpfs', true], wrapped.join(' '));
});

test('a blocker and a major of a Codex step hold the start; a follow-up gives it its own earlier findings and the diff', async (t) => {
  const { env, check, put } = await bench(t, planStep({ executor: 'codex' }, [WITH_CLAUDE]), codex());
  const [blocker, major] = [finding('blocker', 'The token goes to the log.'), finding('major', 'It names no owner.')];
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [blocker] } }]);
  assert.deepEqual(verdictOf(await check([checked()])), ['checked', 'not_ready', [{ ...blocker, problem: `Plan security: ${blocker.problem}` }]]);
  await put(taskText([1]));
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [blocker, major] } }]);
  await check([checked({ findings: [OWN], verdict: 'not_ready' })]);
  await put(taskText([1, 2]));
  const previous = [{ id: 'F1', status: 'resolved', note: 'The revision answers it.' }, { id: 'F2', status: 'open', note: 'Still none.' }];
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [], previous } }]);
  const followed = await check([{ output: { ...READY, previous: [{ id: 'F1', status: 'resolved', note: 'Fixed.' }] } }]);
  assert.deepEqual([followed.mode, followed.own_steps![0]!.previous, ...verdictOf(followed)], ['follow_up', previous, 'checked', 'not_ready', [{ ...major, problem: `Plan security: ${major.problem}` }]]);
  const { prompt } = (await codexLog(env)).at(-1)!;
  assert.deepEqual([...prompt.matchAll(/^  problem: (.*)$/gm)].map((match) => match[1]), [blocker.problem, major.problem]);
  assert.match(prompt.split('\n')[1]!, /output schema: summary, findings and previous\. /);
  assert.match(prompt, /<task_file_diff>\n[^]*-line 2\n\+changed 2/);
});

test('a Codex step that failed after it started: an exit code, no answer, one that does not fit, too many tokens and the time limit, each with its line; a limit that no timer can hold does not end it', async (t) => {
  const file = (timeout_ms?: string): string => planStep({ executor: 'codex', timeout_ms }, [WITH_CLAUDE]);
  const { env, check, put, lines: linesNow } = await bench(t, file(), { ...codex(), SF_GATE_MAX_TOKENS: '1200', SF_CODEX_MODEL: 'gpt-5.3-codex', SF_CODEX_EFFORT: 'medium' });
  const cases: Array<[run: Record<string, unknown>, error: RegExp, tokens: number | null, timeout?: string]> = [
    [{ exitCode: 7 }, /^Codex exited with code 7: fake codex: something went wrong$/, 1100],
    [{ noOutput: true }, /^Codex wrote no output\.$/, 1100],
    [{ output: { summary: SUMMARY, findings: [{ severity: 'major' }] } }, /^Codex returned an invalid answer: findings\..+/, 1100],
    [{ output: { summary: SUMMARY, findings: [] }, usage: { input_tokens: 1200, cached_input_tokens: 50, output_tokens: 100 } }, /^Codex used 1300 tokens, over SF_GATE_MAX_TOKENS \(1200\)\.$/, 1300],
    [{ exitCode: 7, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }, /^Codex exited with code 7/, null],
    [{ waitFile: 'never' }, /^It reached its time limit of 1 second\.$/, null, '1000'],
  ];
  for (const [index, [run, error, tokens, timeout]] of cases.entries()) {
    await putFile(env, file(timeout));
    await put(taskText([index]));
    await codexScript(env, [run]);
    const record = await check([checked()]);
    const [step] = record.own_steps!;
    assert.match(step!.error!, error);
    assert.deepEqual([record.status, record.error!.startsWith(`Plan security failed: ${step!.error!}`)], ['failed', true], record.error!);
    assert.deepEqual([step!.output, step!.model, step!.effort, step!.cost_usd, record.cost_usd], [null, 'gpt-5.3-codex', 'medium', 0, 0.0456]);
    assert.equal(step!.tokens === null ? null : step!.tokens!.input + step!.tokens!.output, tokens);
    // Only where Codex told its tokens does the line have them, and the model and the time below it.
    const said = `Plan security (Codex) did not finish reading this plan: ${step!.error!}`;
    const ms = Date.parse(step!.ended_at) - Date.parse(step!.started_at);
    assert.deepEqual(await linesNow(), [tokens === null ? { text: said, failed: true } : { text: `${said.endsWith('.') ? said : `${said}.`} ${tokens} tokens.`, failed: true, run: { model: 'gpt-5.3-codex', cost_usd: null, ms } }]);
    // No session of Claude took its place.
    assert.equal((await reviewLog(env)).length, index + 1);
  }
  await putFile(env, file('3000000000'));
  await put(taskText([40]));
  await codexScript(env, [{ output: { summary: SUMMARY, findings: [] }, delayMs: 300 }]);
  assert.deepEqual(verdictOf(await check([checked()])), ['checked', 'ready', []]);
});

test('a Codex step that never started, with Codex switched off or without its sandbox, has failed without tokens and without another reader; one of comments holds nothing', async (t) => {
  for (const [extra, error] of [[{ SF_GATE: 'off' }, /^Codex is not available \(/], [{ ...codex(), SF_SANDBOX: 'off' }, /^Codex reads a plan only in its read-only sandbox, and SF_SANDBOX is off\.$/]] as const) {
    const { env, check, put, lines: linesNow } = await bench(t, planStep({ executor: 'codex' }, [WITH_CLAUDE]), extra);
    const record = await check([checked()]);
    const [step] = record.own_steps!;
    assert.match(step!.error!, error);
    assert.deepEqual([record.status, record.error], ['failed', `Plan security failed: ${step!.error!} The plan check itself found the plan ready.`]);
    assert.deepEqual([step!.executor, step!.tokens, step!.cost_usd, record.cost_usd], ['codex', null, 0, 0.0456]);
    assert.deepEqual(await linesNow(), [{ text: `Plan security (Codex) did not finish reading this plan: ${step!.error!}`, failed: true }]);
    await putFile(env, planStep({ executor: 'codex', findings: 'comments' }, [WITH_CLAUDE]));
    await put(taskText([1]));
    assert.deepEqual([...verdictOf(await check([checked()])), (await reviewLog(env)).length], ['checked', 'ready', [], 2]);
    await assert.rejects(codexLog(env), { code: 'ENOENT' });
  }
});

test('two Codex steps beside a Codex check: each of the three has its own folder, answer, tokens, model, effort and skills, and the steps never take the check\'s', async (t) => {
  const second = insert({ ...EXAMPLE, id: 'plan_words', executor: 'codex', model: 'gpt-5.2-codex', effort: 'high' });
  const file = planStep({ executor: 'codex' }, [...second, 'planning: {task_check: {executor: codex, codex: {model: gpt-5.4, effort: high, skills: [tdd]}}}']);
  const { env, check } = await bench(t, file, { ...codex(), SF_CODEX_MODEL: 'gpt-5.3-codex', SF_CODEX_EFFORT: 'low' });
  const usage = (input_tokens: number): Record<string, number> => ({ input_tokens, cached_input_tokens: 0, output_tokens: 1 });
  await codexScript(env, [
    { model: 'gpt-5.4', output: READY, usage: usage(10) },
    { model: 'gpt-5.3-codex', output: { summary: 'Security read.', findings: [] }, usage: usage(20) },
    { model: 'gpt-5.2-codex', output: { summary: 'Words read.', findings: [finding('nit')] }, usage: usage(30) },
  ]);
  const record = await check([]);
  assert.deepEqual(verdictOf(record), ['checked', 'ready', [{ ...finding('nit'), problem: 'Plan words: A nit problem.' }]]);
  assert.deepEqual([record.codex_tokens?.input, record.cost_usd], [10, 0]);
  assert.deepEqual(record.own_steps!.map(({ id, model, effort, output, tokens }) => [id, model, effort, output?.summary, tokens?.input]), [
    ['plan_security', 'gpt-5.3-codex', 'low', 'Security read.', 20], ['plan_words', 'gpt-5.2-codex', 'high', 'Words read.', 30],
  ]);
  const runs = await codexLog(env);
  assert.deepEqual(runs.map(({ argv, prompt }) => [argAfter(argv, '--model'), argv.find((arg) => arg.startsWith('model_reasoning_effort=')), prompt.includes('<skill name="grilling">'), prompt.includes('<skill name="tdd">')]).sort(), [
    ['gpt-5.2-codex', 'model_reasoning_effort=high', true, false], ['gpt-5.3-codex', 'model_reasoning_effort=low', true, false], ['gpt-5.4', 'model_reasoning_effort=high', false, true],
  ]);
  const folders = runs.map(({ argv }) => ['--output-schema', '--output-last-message'].map((name) => dirname(argAfter(argv, name))));
  assert.ok(folders.every(([schema, answer]) => schema === answer));
  assert.equal(new Set(folders.flat()).size, 3);
});

test('a cancel ends the check\'s session and the steps\' and stores nothing; the checkout is gone', async (t) => {
  const { env, checks, start } = await bench(t, `${TWO('fix', 'comments')}${insert({ ...EXAMPLE, id: 'plan_words', executor: 'codex' }).join('\n')}\n`, codex());
  const waits = (name: string): Record<string, unknown> => ({ startFile: `${name}.pid`, waitFile: 'never' });
  await codexScript(env, [waits('codex')]);
  await reviewScript(env, [says([], waits('one')), says([], waits('two'), WORDING), checked({}, waits('check'))]);
  const controller = new AbortController();
  const ended = start(controller.signal);
  const pids: number[] = [];
  const deadline = Date.now() + 60_000;
  for (const name of ['one', 'two', 'codex', 'check']) {
    for (;;) {
      const pid = Number(await readFile(join(env.home, `${name}.pid`), 'utf8').catch(() => '')); // not written yet: its session has not begun
      if (pid > 0) {
        pids.push(pid);
        break;
      }
      assert.ok(Date.now() < deadline, `the session ${name} did not begin`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  const parent = join(process.env.TMPDIR!, `sf-task-checks-${process.getuid!()}`);
  assert.equal((await readdir(parent)).length, 1);
  controller.abort();
  assert.equal(await ended, undefined);
  assert.equal(await checks.store.last('app', 'C-1'), undefined);
  assert.deepEqual(await readdir(parent), []);
  for (const pid of pids) {
    while (alive(pid)) {
      assert.ok(Date.now() < deadline, `the session ${pid} still runs`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
});
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch { // no such process: it ended
    return false;
  }
}

// ---------- The failures ----------

test('a step that failed: the check\'s own error first, then a plan that is not ready by anyone, then the whole check fails for a fix step, and a step of comments holds nothing', async (t) => {
  // Ten minutes, the first step's limit, pass at once; every other limit stays, the second step's own too.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === PLAN_STEP_TIMEOUT_MS ? limit : ms));
  let limit = 500;
  const { env, checks, check, put, lines: linesNow } = await bench(t, TWO('fix', 'fix').replace(`model: ${WORDING}\n`, `model: ${WORDING}\n      timeout_ms: 300000\n`), { ...codex(), SF_TASK_CHECK_FOLLOW_UP: 'off' });
  let version = 0;
  const next = async (reviews: unknown[]): Promise<CheckRecord> => {
    await put(taskText([version++]));
    return check(reviews);
  };
  const late = { model: SECURITY, waitFile: 'never' };
  const clean = says([], {}, WORDING);
  const turns = { subtype: 'error_max_turns', errors: ['turn limit reached'] };
  const LIMIT = 'It reached its time limit of 10 minutes.';
  const READY_ELSE = 'The plan check itself found the plan ready.';

  // The check itself failed: its error stands, and the steps' are in own_steps.
  const both = await next([late, clean, turns]);
  assert.deepEqual([both.status, both.output, both.error], ['failed', null, 'The check ended with error_max_turns: turn limit reached']);
  assert.deepEqual(both.own_steps!.map(({ error, output }) => [error, output !== null]), [[LIMIT, false], [null, true]]);
  // Not ready by the check, or by another step: it stays so.
  assert.deepEqual(verdictOf(await next([late, clean, checked({ findings: [OWN], verdict: 'not_ready' })])), ['checked', 'not_ready', [OWN]]);
  assert.deepEqual(verdictOf(await next([late, says([OWN], {}, WORDING), checked()])), ['checked', 'not_ready', [{ ...OWN, problem: `Plan wording: ${OWN.problem}` }]]);
  // Ready but for the step: failed, with the error of the first such step, whatever the way it failed.
  const timed = await next([late, { model: WORDING, ...turns }, checked()]);
  assert.deepEqual([timed.status, timed.output, timed.error], ['failed', null, `Plan security failed: ${LIMIT} ${READY_ELSE}`]);
  assert.deepEqual((await linesNow())!.map(({ text }) => text), [`Plan security did not finish reading this plan: ${LIMIT}`, 'Plan wording did not finish reading this plan: The step ended with error_max_turns: turn limit reached']);
  assert.equal((await checks.summary('app', 'C-1')).state, 'failed');
  const ways: Array<[Record<string, unknown>, RegExp]> = [
    [turns, /^Plan security failed: The step ended with error_max_turns: turn limit reached\. The plan check itself found the plan ready\.$/],
    [{ noOutput: true }, /^Plan security failed: The step returned no structured output\. The plan check itself found the plan ready\.$/],
    [{ output: { summary: 'x', findings: [{ severity: 'major' }] } }, /^Plan security failed: The step returned an invalid answer: .+[.] The plan check itself found the plan ready\.$/],
    [{ output: { summary: 'x', findings: [], verdict: 'ready' } }, /^Plan security failed: The step returned an invalid answer: .+[.] The plan check itself found the plan ready\.$/],
  ];
  limit = PLAN_STEP_TIMEOUT_MS;
  for (const [way, message] of ways) {
    const failed = await next([{ model: SECURITY, ...way }, clean, checked()]);
    assert.deepEqual([failed.status, failed.output], ['failed', null]);
    assert.match(failed.error!, message);
  }
  limit = 500;
  // A step of comments holds nothing, ready or not.
  await putFile(env, COMMENTS);
  const ready = await next([late, checked({ findings: [NOTE] })]);
  assert.deepEqual([...verdictOf(ready), ready.error, ready.own_steps![0]!.error], ['checked', 'ready', [NOTE], null, LIMIT]);
  // Not ready by the Codex part alone: a fix step that failed leaves it so.
  await putFile(env, planStep({ model: SECURITY }, ['planning: {task_check: {executor: both}}']));
  await codexScript(env, [{ output: { ...READY, findings: [OWN], verdict: 'not_ready' } }]);
  const byCodex = await next([late, checked()]);
  assert.deepEqual([...verdictOf(byCodex), byCodex.codex?.output?.verdict], ['checked', 'ready', [], 'not_ready']);
  assert.equal((await checks.summary('app', 'C-1')).state, 'not_ready');
});

test('a skill of a step that is not installed fails the check before any session; one that cannot be sent fails only its step, without a session and at no cost', async (t) => {
  const { env, check, put, lines: linesNow } = await bench(t, planStep({ model: SECURITY, skills: '[grilling, security-audit]' }));
  await assert.rejects(readFile(join(env.home, 'fake-review.log')));
  const missing = await check([says([]), checked()]);
  assert.deepEqual([missing.status, missing.error, missing.own_steps], ['failed', 'workflows/app.yaml: the step plan_security: Skill 2 ("security-audit") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.', undefined]);
  await assert.rejects(readFile(join(env.home, 'fake-review.log')), { code: 'ENOENT' });
  assert.deepEqual((await linesNow())!.map(({ text }) => text), ['Plan security has not read this plan. It reads only with the plan check: Check again runs both.']);

  // Installed, but over the room of a prompt.
  const lock = join(temp, 'agents', '.skill-lock.json');
  const { skills, ...rest } = JSON.parse(await readFile(lock, 'utf8')) as { skills: Record<string, unknown> };
  await writeFile(lock, JSON.stringify({ ...rest, skills: { ...skills, 'plan-vast': { skillFolderHash: 'x' } } }));
  await mkdir(join(skillsSourceDir(), 'plan-vast'), { recursive: true });
  await writeFile(join(skillsSourceDir(), 'plan-vast', 'SKILL.md'), `---\nname: plan-vast\ndescription: x\n---\n\n${'x'.repeat(70_000)}\n`);
  await putFile(env, planStep({ model: SECURITY, skills: '[grilling, plan-vast]' }));
  await put(taskText([1]));
  const sent = 'The skill "plan-vast" could not be sent: it has no readable SKILL.md, or the skills of this step are too long together.';
  const failed = await check([says([]), checked()]);
  assert.deepEqual([failed.status, failed.error], ['failed', `Plan security failed: ${sent} The plan check itself found the plan ready.`]);
  assert.deepEqual([failed.own_steps![0]!.error, failed.own_steps![0]!.cost_usd, failed.own_steps![0]!.model, failed.cost_usd], [sent, 0, SECURITY, 0.0456]);
  assert.equal((await reviewLog(env)).length, 1);
  // No session: the line says nothing of what it took.
  assert.deepEqual(await linesNow(), [{ text: `Plan security did not finish reading this plan: ${sent}`, failed: true }]);
});

test('a secret and the checkout\'s path are redacted in an answer, whole and before the summary is cut, and in an error', async (t) => {
  const { check, put } = await bench(t, TWO('fix', 'comments'));
  const key = `sk-${'a'.repeat(40)}`;
  const record = await check([
    says([finding('major', `The log shows ${key}.`)]), { model: WORDING, output: { summary: `${'x '.repeat(190)}${key}`, findings: [] } }, checked(),
  ]);
  assert.ok(!JSON.stringify(record).includes('sk-a'), JSON.stringify(record));
  assert.equal(record.output!.findings[0]!.problem, 'Plan security: The log shows [redacted].');
  assert.ok(record.own_steps![1]!.output!.summary.endsWith('[redacted]'));
  await put(taskText([1]));
  const failed = await check([{ model: SECURITY, subtype: 'error_during_execution', errors: [`denied: ${key}`] }, says([], {}, WORDING), checked()]);
  assert.equal(failed.error, 'Plan security failed: The step ended with error_during_execution: denied: [redacted]. The plan check itself found the plan ready.');
  assert.ok(!JSON.stringify(failed).includes(key));
});

test('the factory\'s own tokens, which have the form of no key, are redacted in a step\'s answer and in its error, also one that the cut of a long error went through; an error that names a file of the home stays withheld', async (t) => {
  const { env, checks, check, put } = await bench(t, TWO('fix', 'comments'));
  const [dashboard, mcp] = ['0123456789abcdef'.repeat(4), 'fedcba9876543210'.repeat(4)];
  await writeFile(join(env.state, DASHBOARD_TOKEN_FILE), `${dashboard}\n`, { mode: 0o600 });
  await writeFile(join(env.state, MCP_TOKEN_FILE), `${mcp}\n`, { mode: 0o600 });
  const none = (record: CheckRecord): void => [dashboard, mcp].forEach((token) => assert.ok(!JSON.stringify(record).includes(token.slice(0, 8)) && !checkLines(record).join('\n').includes(token.slice(0, 8)), JSON.stringify(record)));
  const error = (text: string): Record<string, unknown> => ({ subtype: 'error_during_execution', errors: [text] });
  none(await check([says([finding('major', `The log shows ${dashboard}.`)]), says([finding('nit', mcp)], {}, WORDING), checked()]));

  await put(taskText([1]));
  const failed = await check([{ model: SECURITY, ...error(`refused ${dashboard}, then ${mcp}`) }, { model: WORDING, ...error(`token=${mcp}`) }, checked()]);
  assert.equal(failed.error, 'Plan security failed: The step ended with error_during_execution: refused [redacted], then [redacted]. The plan check itself found the plan ready.');
  assert.deepEqual(failed.own_steps!.map((step) => step.error), ['The step ended with error_during_execution: refused [redacted], then [redacted]', 'The step ended with error_during_execution: token=[redacted]']);
  none(failed);
  assert.ok(!JSON.stringify(await checks.view('app', 'C-1', undefined, { steps: true })).includes(dashboard));

  // The session cuts its message at 1000 characters: here after 20 of the token's.
  await put(taskText([1, 2]));
  const lead = 'The step ended with error_during_execution: ';
  const long = await check([{ model: SECURITY, ...error(`${'x '.repeat((980 - lead.length) / 2)}${dashboard}`) }, { model: WORDING, ...error(`${mcp} at ${join(env.home, '.codex', 'auth.json')}`) }, checked()]);
  assert.ok(long.own_steps![0]!.error!.endsWith('x x [redacted]'), long.own_steps![0]!.error!);
  assert.equal(long.own_steps![1]!.error, `${lead}${WITHHELD}`);
  none(long);

  // The note that answers an earlier finding is saved too.
  await put(taskText([1, 2, 3]));
  await check([says([finding('major', 'It logs the token.')]), says([], {}, WORDING), checked({ findings: [OWN] })]);
  await put(taskText([1, 2, 3, 4]));
  const noted = await check([
    says([], { output: { summary: SUMMARY, findings: [], previous: [{ id: 'F1', status: 'resolved', note: `The log showed ${dashboard}.` }] } }),
    says([], { output: { summary: SUMMARY, findings: [], previous: [] } }, WORDING), { output: { ...READY, previous: [{ id: 'F1', status: 'resolved', note: 'Names one.' }] } },
  ]);
  assert.deepEqual([noted.mode, noted.own_steps![0]!.previous], ['follow_up', [{ id: 'F1', status: 'resolved', note: 'The log showed [redacted].' }]]);
  none(noted);
});

// ---------- The follow-up, the cost, the points, the lines ----------

test('a follow-up gives the check and each step their own findings and the same diff, then the check after one that only a step held is full', async (t) => {
  const { env, check, put } = await bench(t, TWO('fix', 'comments'));
  const secret = finding('major', 'The token goes to the log.');
  const wording = finding('blocker', 'A comment of the wording.');
  const first = await check([says([NOTE, secret]), says([wording], {}, WORDING), checked({ findings: [OWN], verdict: 'not_ready' })]);
  assert.deepEqual([first.mode, first.output?.findings.length], ['full', 3], first.error ?? undefined);
  const second = taskText([1]);
  await put(second);
  const resolved = [{ id: 'F1', status: 'resolved', note: 'The revision answers it.' }];
  const open = [{ id: 'F2', status: 'open', note: 'It still goes to the log.' }];
  const restated = { ...wording, problem: 'The wording still needs work.' };
  const followed = await check([
    says([], { output: { summary: SUMMARY, findings: [], previous: [...resolved, ...open] } }),
    says([], { output: { summary: SUMMARY, findings: [{ ...restated, previous_id: 'F1' }], previous: [] } }, WORDING),
    { output: { ...READY, previous: resolved } },
  ]);
  assert.deepEqual([followed.mode, followed.follow_up_of, followed.previous], ['follow_up', first.sha256, resolved]);
  const sessions = await Promise.all(['fake-checker', SECURITY, WORDING].map((model) => sessionOf(env, model)));
  const problems = (prompt: string): string[] => [...prompt.matchAll(/^  problem: (.*)$/gm)].map((match) => match[1]!);
  assert.deepEqual(sessions.map(({ prompt }) => problems(prompt)), [[OWN.problem], [NOTE.problem, secret.problem], [wording.problem]]);
  const diffs = sessions.map(({ prompt }) => /<task_file_diff>\n([^]*?)\n<\/task_file_diff>/.exec(prompt)?.[1]);
  assert.match(diffs[0]!, /-line 1\n\+changed 1/);
  assert.deepEqual(diffs, [diffs[0], diffs[0], diffs[0]]);
  assert.deepEqual(followed.own_steps!.map((step) => step.output?.findings), [[secret], [restated]]);
  assert.deepEqual(followed.own_steps![0]!.previous, [...resolved, ...open]);
  assert.deepEqual(verdictOf(followed), ['checked', 'not_ready', [{ ...secret, problem: 'Plan security: The token goes to the log.' }]]);
  // Only the step held that one: the next is full.
  await put(taskText([1, 2]));
  const third = await check([says([]), says([], {}, WORDING), checked()]);
  assert.deepEqual([third.mode, third.follow_up_of, third.output!.verdict], ['full', undefined, 'ready']);
  assert.equal((await sessionOf(env, 'fake-checker')).prompt, checkPrompt('C-1', taskText([1, 2])));
});

test('a failed step and a new step get the full prompt and schema when the check follows up', async (t) => {
  const { env, check, put } = await bench(t, COMMENTS);
  const first = await check([{ model: SECURITY, noOutput: true }, checked({ findings: [OWN] })]);
  assert.equal(first.own_steps![0]!.output, null);
  const full = await sessionOf(env, SECURITY);
  await putFile(env, TWO('comments', 'comments'));
  await put(taskText([1]));
  const second = await check([says([]), says([], {}, WORDING), { output: { ...READY, previous: [] } }]);
  assert.equal(second.mode, 'follow_up');
  for (const model of [SECURITY, WORDING]) {
    const step = await sessionOf(env, model);
    assert.doesNotMatch(step.prompt, /<previous_findings>|<task_file_diff>/);
    assert.ok(step.prompt.includes(taskText([1]).trimEnd()));
    assert.equal(option(step.argv, 'json-schema'), option(full.argv, 'json-schema'));
  }
  assert.deepEqual(second.own_steps!.map(({ output, previous }) => [output?.findings, previous]), [[[], undefined], [[], undefined]]);
});

test('a step whose skills changed, by a name, by their order alone or by one less, gets the full prompt and schema when the check follows up', async (t) => {
  for (const [before, after] of [['[grilling, tdd]', '[grilling, prototype]'], ['[grilling, tdd]', '[tdd, grilling]'], ['[grilling, tdd]', '[grilling]']] as const) {
    const { env, check, put } = await bench(t, planStep({ model: SECURITY, findings: 'comments', skills: before }));
    await check([says([finding('major', 'The token goes to the log.')]), checked({ findings: [OWN] })]);
    const first = await sessionOf(env, SECURITY);
    await putFile(env, planStep({ model: SECURITY, findings: 'comments', skills: after }));
    await put(taskText([1]));
    const record = await check([says([NOTE]), { output: { ...READY, previous: [] } }]);
    assert.equal(record.mode, 'follow_up', after);
    const { prompt, argv } = await sessionOf(env, SECURITY);
    // A manual check of the same text with the same skills is a full one: the prompt is its, to the byte.
    await reviewScript(env, [says([NOTE]), checked()]);
    assert.equal((await runCli(env, ['check-task', 'app', 'C-1'])).code, 0);
    assert.equal(prompt, (await sessionOf(env, SECURITY)).prompt, after);
    assert.equal(option(argv, 'json-schema'), option(first.argv, 'json-schema'), after);
    const [own] = record.own_steps!;
    assert.deepEqual([own!.output?.findings, Object.hasOwn(own!, 'previous')], [[NOTE], false], after);
  }
});

test('the step cuts to its most severe findings after keeping earlier open ones', async (t) => {
  const { check, put } = await bench(t, FIX);
  const old = finding('major', 'An open finding.');
  await check([says([old]), checked({ findings: [OWN] })]);
  await put(taskText([1]));
  const nits = Array.from({ length: MAX_STEP_FINDINGS }, (_, index) => finding('nit', `nit ${index}`));
  const record = await check([
    says([], { output: { summary: SUMMARY, findings: nits.map((nit) => ({ ...nit, previous_id: null })), previous: [] } }),
    { output: { ...READY, previous: [] } },
  ]);
  assert.deepEqual(record.own_steps![0]!.output?.findings, [...nits.slice(0, -1), old]);
});

test('the cost is the check\'s and its steps\' together, unknown when a part is; the run\'s usage is the sum over the Claude sessions, and none for Codex alone', async (t) => {
  const usage = (input: number, output: number): Record<string, unknown> => ({
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: { m: { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 1, maxOutputTokens: 1 } },
  });
  const { env, workspace } = await bench(t, TWO('fix', 'comments'), codex());
  const run = async (reviews: unknown[]): Promise<CheckRun> => {
    await reviewScript(env, reviews);
    const settings = await manualCheckSettings(loadConfig(processEnv(env)), env.config, 'app');
    return runTaskCheck(workspace, 'C-1', taskText(), { ...settings, signal: new AbortController().signal });
  };
  const costs = ({ record }: CheckRun): unknown[] => [record.cost_usd, record.own_steps?.map((step) => step.cost_usd)];
  const own = [says([], { costTotal: 0.25, ...usage(100, 10) }), says([], { costTotal: 0.5, ...usage(30, 3) }, WORDING)];
  const known = await run([...own, checked({}, { costTotal: 1, ...usage(5, 1) })]);
  assert.deepEqual(costs(known), [1.75, [0.25, 0.5]]);
  assert.deepEqual(known.usage, { tokens: { input: 135, cached_input: 0, output: 14 }, costUsd: 1.75 });
  // A session that its time limit ended has no result: what it cost is not known.
  await putFile(env, planStep({ model: SECURITY, findings: 'comments', timeout_ms: '300' }));
  const unknown = await run([{ model: SECURITY, waitFile: 'never' }, checked({}, { costTotal: 1, ...usage(5, 1) })]);
  assert.deepEqual([costs(unknown), unknown.record.own_steps![0]!.error, unknown.usage], [[null, [null]], 'It reached its time limit of 0.3 seconds.', null]);
  // Its line still says what is known of that session.
  const [ended] = unknown.record.own_steps!;
  assert.deepEqual(planStepLines(unknown.record).map((line) => line.run), [{ model: ended!.model, cost_usd: null, ms: Date.parse(ended!.ended_at) - Date.parse(ended!.started_at) }]);
  // The record of a check that failed itself gives no cost, whatever its steps'; its usage has all of them.
  await putFile(env, TWO('fix', 'comments'));
  const failed = await run([...own, checked({}, { subtype: 'error_max_turns', errors: ['x'], costTotal: 1 })]);
  assert.deepEqual([costs(failed), failed.usage?.costUsd], [[null, [0.25, 0.5]], 1.75]);
  // Codex alone, which costs no USD: the step's, and no usage of Claude, though a session of a step was launched.
  await putFile(env, planStep({ model: SECURITY }, ['planning: {task_check: {executor: codex}}']));
  await codexScript(env, [{ output: READY }]);
  const alone = await run(own.slice(0, 1));
  assert.deepEqual([alone.record.status, ...costs(alone), Object.hasOwn(alone, 'usage'), alone.launched], ['checked', 0.25, [0.25], false, true]);
});

test('the proposal of points of a ready check still counts beside a step, its times being the check\'s own; a check that a step failed proposes none', async (t) => {
  const { env, checks, check, put } = await bench(t, FIX);
  await put(taskText([], ''));
  const reason = 'One module and its tests.';
  const estimated = checked({ points_estimate: { points: 3, split: false, reason } } as never);
  const ready = await check([says([NOTE], { delayMs: 500 }), estimated]);
  assert.ok(ready.ended_at < ready.own_steps![0]!.ended_at, 'the record ends with the check, not with the step');
  const proposal = { points: 3, split: false, reason, sha256: taskSha256(taskText([], '')), proposal_id: proposalId(ready.sha256, ready.ended_at, 3, reason) };
  assert.deepEqual([ready.output!.verdict, ready.points_proposal], ['ready', proposal]);
  assert.deepEqual((await checks.view('app', 'C-1')).points_proposal, proposal);
  // The step is asked for no points.
  assert.equal((await sessionOf(env, 'fake-checker')).prompt, `${checkPrompt('C-1', taskText([], ''))}${POINTS_INSTRUCTION}`);
  assert.ok(!(await sessionOf(env, SECURITY)).prompt.includes('points_estimate'));
  await put(taskText([1], ''));
  const failed = await check([{ model: SECURITY, noOutput: true }, estimated]);
  assert.deepEqual([failed.status, failed.points_proposal, (await checks.view('app', 'C-1')).points_proposal], ['failed', undefined, undefined]);
});

// What a step's session took, by the record its check returned: the times are the clock's.
const took = ({ model, cost_usd, started_at, ended_at }: PlanStepRecord): PlanStepLine['run'] => ({ model, cost_usd, ms: Date.parse(ended_at) - Date.parse(started_at) });

test('what a step took, by its record: the model, the cost and the time from its start to its end, also of a session that failed; a cost that is not known and a time that cannot be read are null; none without a session and for a step that has not read the plan', () => {
  const record = (changes: Partial<PlanStepRecord> = {}): PlanStepRecord => ({
    id: 'plan_security', findings: 'fix', output: { summary: SUMMARY, findings: [] }, error: null, model: 'claude-opus-5-5', effort: 'high', skills: ['grilling'], cost_usd: 0.31,
    started_at: '2026-12-25T10:00:00.000Z', ended_at: '2026-12-25T10:02:05.250Z', ...changes,
  });
  const run = { model: 'claude-opus-5-5', cost_usd: 0.31, ms: 125_250 };
  const failed = { output: null, error: 'It reached its time limit of 10 minutes.' };
  const cases: Array<[Partial<PlanStepRecord>, PlanStepLine['run']]> = [
    [{}, run],
    [failed, run],
    [{ ...failed, cost_usd: null }, { ...run, cost_usd: null }],
    [{ model: null }, { ...run, model: null }],
    [{ cost_usd: 0.0001 }, { ...run, cost_usd: 0.0001 }],
    [{ ended_at: '2026-12-25T10:00:00.000Z' }, { ...run, ms: 0 }],
    [{ ended_at: '2026-12-25T09:59:59.999Z' }, { ...run, ms: null }],
    [{ started_at: '' }, { ...run, ms: null }],
    [{ ended_at: 'soon' }, { ...run, ms: null }],
  ];
  for (const [changes, expected] of cases) {
    assert.deepEqual(planStepLines({ own_steps: [record(changes)] }).map((line) => line.run), [expected], JSON.stringify(changes));
  }
  const without = planStepLines({ own_steps: [record({ output: null, error: 'The skill could not be sent.', cost_usd: 0 })] }, [{ id: 'plan_security' }, { id: 'plan_costs' }]);
  assert.deepEqual(without.map((line) => [line.text.split(' ').slice(0, 4).join(' '), Object.hasOwn(line, 'run')]), [['Plan security did not', false], ['Plan costs has not', false]]);
});

test('the lines of the ticket\'s page: what a step found, by its way, with what its session took, that it failed, and that it has not read this plan; none without asking, during a check, for another version\'s record and from settings that cannot be read', async (t) => {
  const { env, checks, check, start, put, lines: linesNow } = await bench(t, TWO('fix', 'comments'));
  const unread = (name: string): PlanStepLine => ({ text: `${name} has not read this plan. It reads only with the plan check: Check again runs both.`, failed: false });
  const line = (text: string, failed = false): PlanStepLine => ({ text, failed });
  // No check yet.
  assert.deepEqual(await linesNow(), [unread('Plan security'), unread('Plan wording')]);
  assert.equal(Object.hasOwn(await checks.view('app', 'C-1'), 'step_lines'), false);
  let version = 0;
  // Every step of these checks had a session, the failed one too: each line says what its own took.
  const shows = async (reviews: unknown[], expected: PlanStepLine[]): Promise<void> => {
    await put(taskText([version++]));
    const record = await check(reviews);
    assert.deepEqual(record.own_steps!.map(({ cost_usd }) => cost_usd), [0.0456, 0.0456]);
    assert.deepEqual(await linesNow(), expected.map((each, index) => ({ ...each, run: took(record.own_steps![index]!) })));
  };
  const [major, nit] = [finding('major'), finding('nit')];
  await shows([says([finding('blocker'), major, nit]), says([major, nit, nit], {}, WORDING), checked()], [line(`Plan security read this plan: 2 to fix, 1 note. ${SUMMARY}`), line(`Plan wording read this plan: 3 comments. ${SUMMARY}`)]);
  await shows([says([major]), says([nit], {}, WORDING), checked()], [line(`Plan security read this plan: 1 to fix. ${SUMMARY}`), line(`Plan wording read this plan: 1 comment. ${SUMMARY}`)]);
  await shows([says([nit, nit]), says([], {}, WORDING), checked()], [line(`Plan security read this plan: 2 notes. ${SUMMARY}`), line(`Plan wording read this plan and found nothing. ${SUMMARY}`)]);
  await shows([says([]), { model: WORDING, noOutput: true }, checked()], [line(`Plan security read this plan and found nothing. ${SUMMARY}`), line('Plan wording did not finish reading this plan: The step returned no structured output.', true)]);

  // A step added after the check has not read the plan; one that is off has no line but the record's.
  await putFile(env, TWO('fix', 'comments').replace('id: plan-wording', 'id: plan_costs'));
  assert.deepEqual((await linesNow())!.map(({ text }) => text.split(' ').slice(0, 5).join(' ')), ['Plan security read this plan', 'Plan wording did not finish', 'Plan costs has not read']);
  await putFile(env, planStep({ optional: 'true', enabled: 'false' }));
  assert.equal((await linesNow())!.length, 2);
  // Settings that cannot be read: the record's lines alone.
  await putFile(env, planStep({ skills: '[]' }));
  assert.equal((await linesNow())!.length, 2);
  // Another version: the record says nothing of it.
  await put(taskText([50]));
  assert.equal(await linesNow(), undefined);
  await putFile(env, TWO('fix', 'comments'));
  assert.deepEqual(await linesNow(), [unread('Plan security'), unread('Plan wording')]);
  // While a check runs there is none.
  await reviewScript(env, [says([]), says([], {}, WORDING), checked({}, { startFile: 'running', waitFile: 'go' })]);
  const ended = start();
  assert.equal(await linesNow(), undefined);
  await writeFile(join(env.home, 'go'), '');
  assert.equal((await ended)?.status, 'checked');
  assert.equal((await linesNow())!.length, 2);
  // A plan that is not written yet.
  await put(`${taskText()}\n${DRAFT_MARKER}\n`);
  assert.ok((await checks.view('app', 'C-1')).current_sha256 !== null);
  assert.equal(await linesNow(), undefined);
});

test('a plan put back as it was before the last check: the lines and the steps\' findings of the view are both of its own record, also where the last check had no such step; a check of the current plan needs no second list', async (t) => {
  const { env, checks, check, put } = await bench(t, COMMENTS);
  const view = async () => checks.view('app', 'C-1', undefined, { steps: true });
  const [first, second] = [finding('major', 'A comment on A.'), finding('nit', 'A comment on B.')];
  const a = await check([says([first, first], { costTotal: 0.25 }), checked()]);
  assert.deepEqual([(await view()).stale, Object.hasOwn(await view(), 'own_steps')], [false, false]);
  await put(taskText([1]));
  // B has no record yet: the last check is A's, and nothing says that a step read B.
  assert.deepEqual([(await view()).stale, Object.hasOwn(await view(), 'own_steps'), (await view()).step_lines!.map(({ text }) => text)], [true, false, ['Plan security has not read this plan. It reads only with the plan check: Check again runs both.']]);
  const b = await check([says([second], { costTotal: 0.5 }), checked()]);
  await put(taskText());
  const back = await view();
  assert.deepEqual([back.stale, back.check!.sha256, back.current_sha256], [true, b.sha256, a.sha256]);
  // What it took is A's too, not what the same step took on B.
  assert.deepEqual([a.own_steps![0]!.cost_usd, b.own_steps![0]!.cost_usd], [0.25, 0.5]);
  assert.deepEqual(back.step_lines, [{ text: `Plan security read this plan: 2 comments. ${SUMMARY}`, failed: false, run: took(a.own_steps![0]!) }]);
  assert.deepEqual(back.own_steps, a.own_steps);
  assert.equal(Object.hasOwn(await checks.view('app', 'C-1'), 'own_steps'), false);
  // B checked again by other steps, none of them A's.
  await put(taskText([1]));
  await putFile(env, planStep({ id: 'plan_costs', model: WORDING }));
  await check([says([second], {}, WORDING), checked()]);
  await put(taskText());
  const other = await view();
  assert.deepEqual([other.check!.own_steps!.map(({ id }) => id), other.own_steps!.map(({ id }) => id)], [['plan_costs'], ['plan_security']]);
  assert.deepEqual(other.step_lines!.map(({ text }) => text), [`Plan security read this plan: 2 comments. ${SUMMARY}`, 'Plan costs has not read this plan. It reads only with the plan check: Check again runs both.']);
});

test('sf check-task prints the line of each step that ran before the verdict, with the findings that are not in the check\'s list under it, also of a failed check; without a step the record, the view and the prompt are as without the file', async (t) => {
  const { env, check, put } = await bench(t, TWO('fix', 'comments'));
  await reviewScript(env, [says([OWN]), says([finding('major', 'Too long.')], {}, WORDING), checked()]);
  const run = await runCli(env, ['check-task', 'app', 'C-1']);
  const printed = (own: string[], verdict: string): string => ['', ...own, '', `Verdict: ${verdict}`].join('\n');
  const comment = '  - [major] [decision] ## Behaviour: Too long. Expected: Say which.';
  assert.ok(run.stdout.includes(printed([`Plan security read this plan: 1 to fix. ${SUMMARY}`, `Plan wording read this plan: 1 comment. ${SUMMARY}`, comment], 'not ready (0 blocker, 1 major, 0 nit)')), run.stdout);
  assert.equal(run.stdout.split(OWN.problem).length, 2, 'the finding stands once');
  await put(taskText([1]));
  const failed = await check([says([OWN]), says([finding('major', 'Too long.')], {}, WORDING), { noOutput: true }]);
  assert.deepEqual(checkLines(failed).slice(1), [
    'Check failed: The check returned no structured output.', '', `Plan security read this plan: 1 to fix. ${SUMMARY}`, `  - [major] [missing] ## Behaviour: ${OWN.problem} Expected: Say which.`,
    `Plan wording read this plan: 1 comment. ${SUMMARY}`, comment, 'Verdict: failed (a failed check never counts as ready)',
  ]);

  // Without a step, by a file that has none and by one whose step is off.
  for (const file of [undefined, planStep({ optional: 'true', enabled: 'false' })]) {
    const plain = await bench(t, file);
    const record = await plain.check([checked({ findings: [NOTE] })]);
    assert.deepEqual([Object.hasOwn(record, 'own_steps'), record.cost_usd, ...verdictOf(record)], [false, 0.0456, 'checked', 'ready', [NOTE]]);
    assert.equal(await plain.lines(), undefined);
    assert.deepEqual(await plain.checks.view('app', 'C-1', undefined, { steps: true }), await plain.checks.view('app', 'C-1'));
    const sessions = await reviewLog(plain.env);
    assert.deepEqual(sessions.map(({ prompt }) => prompt), [checkPrompt('C-1', taskText())]);
    assert.ok(!checkLines(record).join('\n').includes('this plan'));
    assert.deepEqual((await new CheckStore(plain.env.state).last('app', 'C-1')), JSON.parse(JSON.stringify(record)));
  }
});
