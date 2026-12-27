// The Task check's Codex part: who wrote the Task text decides whether Codex checks it (the owner,
// then the history's writes), its prompt (the Claude check's with the tools sentence adapted), its
// strict schema, the record's combined verdict and counts, the setting, the redaction of its free
// text, the runner shared with the gate; then end to end with the fake Claude and the fake Codex:
// sf check-task with Codex beside the Claude check, in the same worktree and in the gate's wrapper;
// last the readers outside the dashboard: task_check, the notification, the queue's plan check and
// the ticket's history.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { CheckChain } from '../src/builds-on.js';
import { loadConfig, taskCheckCodexSetting } from '../src/config.js';
import { FactoryError } from '../src/errors.js';
import { type CodexTask, GATE_TASK, gateArgs, type GateOptions, runCodex, runGate } from '../src/gate.js';
import { GoalsRecords } from '../src/goals-records.js';
import { JobStore } from '../src/jobs.js';
import { taskCheckNotification } from '../src/notify.js';
import { approvePlan } from '../src/plan-approval.js';
import { ticketCheckResults } from '../src/review-result-store.js';
import { checkPrompt } from '../src/prompts.js';
import { Redactor } from '../src/redact.js';
import type { PathDenials } from '../src/sandbox-denials.js';
import {
  CHECK_SCHEMA, type CheckFinding, type CheckOutput, type CheckRecord, checkSettings, checkSummary, recordCounts, recordVerdict, TaskChecks, taskSha256,
} from '../src/task-check.js';
import { planCheck } from '../src/task-check-auto.js';
import { POINTS_INSTRUCTION } from '../src/task-check-output.js';
import {
  BOTH_REASON, CHECK_TOOLS_SENTENCE, type CodexCheck, codexCheckLines, CODEX_CHECK_OUTPUT_FILE, CODEX_CHECK_SCHEMA_FILE, CODEX_TOOLS_SENTENCE, codexCheckDue, codexCheckPrompt, codexCheckSchema,
  combinedCounts, revisionFindings, withTaskFolderHidden,
} from '../src/task-check-codex.js';
import { writeTask } from '../src/task-file.js';
import { within } from '../src/test-command.js';
import { checkSkills, listSkills, type SkillBlocks, type SkillList } from '../src/planning-skills.js';
import { TicketHistory } from '../src/ticket-history.js';
import { bwrapLog, call, codexLog, codexScript, type Env, FAKE_SKILLS, fakeCodex, newEnv, newRepo, processEnv, reviewLog, reviewScript, runCli, serve, stop, temp } from './support/harness.js';

const OUTSIDE = 'it was written outside the factory\'s tools (an editor or a session\'s file tools)';

const finding = (severity: CheckFinding['severity'], kind: CheckFinding['kind'] = 'decision', where = '## Behaviour', problem = `A ${severity} problem.`): CheckFinding =>
  ({ kind, severity, where, problem, expected: 'Say which.' });

const output = (findings: CheckFinding[], verdict: CheckOutput['verdict']): CheckOutput =>
  ({ paraphrase: 'The Task greets the reader.', findings, files: [{ path: 'README.md', action: 'modify' }], verdict });

function codexPart(out: CheckOutput | null): CodexCheck {
  return {
    reason: OUTSIDE, status: out === null ? 'failed' : 'checked', output: out, error: out === null ? 'Codex timed out after 1 ms and was stopped.' : null,
    model: null, tokens: { input: 1000, cached_input: 200, output: 100 }, started_at: '2026-11-20T10:00:00.000Z', ended_at: '2026-11-20T10:01:00.000Z',
  };
}

function record(claude: CheckOutput | null, codex?: CodexCheck): CheckRecord {
  return {
    workspace: 'app', ticket: 'C-1', sha256: 'a'.repeat(64), commit: 'c'.repeat(40), status: claude === null ? 'failed' : 'checked', output: claude,
    error: claude === null ? 'The check ended with error_max_turns: limit' : null, model: 'fake-model', cost_usd: 0.01,
    started_at: '2026-11-20T10:00:00.000Z', ended_at: '2026-11-20T10:01:00.000Z', ...(codex !== undefined ? { codex } : {}),
  };
}

// front: the last line of the front matter; '' for a Task whose check is asked for an estimate.
function taskText(ticket: string, body = 'Greet the reader in README.md.', front = 'points: 3\n'): string {
  return `---\nticket: ${ticket}\ntitle: Greet the reader\nbase: main\n${front}---\n\n# ${ticket}: Greet the reader\n\n${body}\n`;
}

test('CC-1: codexCheckDue: the owner first, then the last write of the text in the history; queued_by_itself is no write; an unreadable history is none', async () => {
  const state = join(temp, 'due-state');
  const task = taskText('T-1');
  const sha = taskSha256(task);
  const other = taskSha256('another text');
  const historyFile = join(state, 'tickets', 'app', 'T-1', 'history.jsonl');
  const ownerFile = join(state, 'requests', 'app', 'T-1.owner');
  await mkdir(dirname(historyFile), { recursive: true });
  await mkdir(dirname(ownerFile), { recursive: true });
  const history = async (...events: Array<[string, string, string]>): Promise<void> => {
    await writeFile(historyFile, events.map(([kind, by, sha256], index) => `${JSON.stringify({ ts: `2026-11-20T10:0${index}:00.000Z`, kind, by, sha256 })}\n`).join(''));
  };
  const due = (): Promise<unknown> => codexCheckDue(state, 'app', 'T-1', task);

  // No owner file, no history: written outside the factory's tools.
  assert.deepEqual(await due(), { due: true, reason: OUTSIDE });
  // written by write_task: not due, also with a later queued_by_itself of the same text.
  await history(['created', 'you', other], ['written', 'context_owner', sha], ['queued_by_itself', 'factory', sha]);
  assert.deepEqual(await due(), { due: false });
  await writeFile(ownerFile, 'chatgpt\n');
  assert.deepEqual(await due(), { due: false });
  // The owner Claude Code: due whatever the history says.
  await writeFile(ownerFile, 'claude_code\n');
  assert.deepEqual(await due(), { due: true, reason: 'the ticket\'s planner is Claude Code' });
  await writeFile(ownerFile, 'chatgpt');
  // The last write of the text decides.
  await history(['written', 'context_owner', sha], ['edited', 'you', sha]);
  assert.deepEqual(await due(), { due: true, reason: 'you wrote it on the ticket\'s page' });
  await history(['created', 'you', sha]);
  assert.deepEqual(await due(), { due: true, reason: 'you wrote it on the ticket\'s page' });
  await history(['written', 'context_owner', sha], ['fix_added', 'factory', sha]);
  assert.deepEqual(await due(), { due: true, reason: 'the factory added a Fix section to it' });
  // The factory's plan revision: due, saying so; the owner Claude Code still wins over it.
  await history(['written', 'context_owner', other], ['revised', 'factory', sha]);
  assert.deepEqual(await due(), { due: true, reason: 'the factory revised the plan' });
  await writeFile(ownerFile, 'claude_code\n');
  assert.deepEqual(await due(), { due: true, reason: 'the ticket\'s planner is Claude Code' });
  await writeFile(ownerFile, 'chatgpt');
  // Writes of other texts do not count: none of this text.
  await history(['written', 'context_owner', other], ['queued_by_itself', 'factory', sha]);
  assert.deepEqual(await due(), { due: true, reason: OUTSIDE });
  // A history that cannot be read (a directory in its place) is none; it never throws.
  const broken = join(temp, 'due-broken');
  await mkdir(join(broken, 'tickets', 'app', 'T-1', 'history.jsonl'), { recursive: true });
  assert.deepEqual(await codexCheckDue(broken, 'app', 'T-1', task), { due: true, reason: OUTSIDE });
  assert.deepEqual(await codexCheckDue(broken, 'app', 'bad ticket', task), { due: true, reason: OUTSIDE });
});

test('CC-2: the Codex prompt is the Claude check\'s with the second line\'s tools sentence replaced; a quote of it elsewhere stays', () => {
  const task = taskText('T-2');
  const commit = `1a2b3c4d5e6f${'0'.repeat(28)}`;
  const chain: CheckChain = [{ ticket: 'T-1', path: '.software-factory/T-1.md', text: taskText('T-1') }];
  for (const prompt of [
    checkPrompt('T-2', task, '<rules>\nr\n</rules>', '<skill name="s">\nx\n</skill>'),
    checkPrompt('T-2', task, '', '', undefined, chain),
    checkPrompt('T-2', task, '', '', undefined, chain, { ticket: 'T-1', commit }),
  ]) {
    assert.ok(prompt.split('\n')[1]!.includes(CHECK_TOOLS_SENTENCE));
    const codex = codexCheckPrompt(prompt);
    assert.ok(codex.includes(CODEX_TOOLS_SENTENCE));
    assert.ok(!codex.includes(CHECK_TOOLS_SENTENCE), codex);
    const lines = codex.split('\n');
    lines[1] = lines[1]!.replace(CODEX_TOOLS_SENTENCE, CHECK_TOOLS_SENTENCE);
    assert.equal(lines.join('\n'), prompt);
  }
  // A Task that quotes the sentence keeps the quote.
  const quoting = taskText('T-3', `The check says: "${CHECK_TOOLS_SENTENCE}"`);
  const prompt = checkPrompt('T-3', quoting);
  const codex = codexCheckPrompt(prompt);
  assert.ok(!codex.split('\n')[1]!.includes(CHECK_TOOLS_SENTENCE));
  assert.ok(codex.includes(`<task_file path=".software-factory/T-3.md">\n${quoting.trimEnd()}\n</task_file>`));
  assert.equal(codex.split(CHECK_TOOLS_SENTENCE).length, 2);
});

test('CC-3: the Codex schema is the check\'s, strict, without $schema or minLength, its properties in the check\'s order', () => {
  const schema = codexCheckSchema(CHECK_SCHEMA);
  assert.ok(JSON.stringify(CHECK_SCHEMA).includes('"minLength"'));
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') {
      return;
    }
    const object = node as Record<string, unknown>;
    assert.equal(object.$schema, undefined);
    assert.equal(object.minLength, undefined);
    if (object.type === 'object') {
      assert.equal(object.additionalProperties, false);
      assert.deepEqual(object.required, Object.keys(object.properties as object));
    }
    Object.values(object).forEach(walk);
  };
  walk(schema);
  assert.deepEqual(Object.keys(schema.properties as object), ['paraphrase', 'findings', 'files', 'verdict']);
});

test('CC-4 and CC-12: recordVerdict and recordCounts combine the Claude check and its Codex part; a finding both carry counts once', () => {
  const ready = output([finding('nit')], 'ready');
  const notReady = output([finding('blocker', 'contradiction', 'README.md:1'), finding('major')], 'not_ready');
  // Claude ready, Codex not ready: not ready, the counts summed.
  const both = record(ready, codexPart(notReady));
  assert.equal(recordVerdict(both), 'not_ready');
  assert.deepEqual(recordCounts(both), { blocker: 1, major: 1, nit: 1 });
  const summary = checkSummary(both, both.sha256);
  assert.deepEqual([summary.state, summary.blockers, summary.majors, summary.nits, summary.start_note], ['not_ready', 1, 1, 1, 'not ready: 1 blocker, 1 major']);
  // Claude ready, Codex failed: ready.
  assert.equal(recordVerdict(record(ready, codexPart(null))), 'ready');
  assert.deepEqual(recordCounts(record(ready, codexPart(null))), { blocker: 0, major: 0, nit: 1 });
  // Claude not ready, Codex ready: not ready.
  assert.equal(recordVerdict(record(notReady, codexPart(ready))), 'not_ready');
  // Claude failed: failed, whatever Codex says.
  assert.equal(recordVerdict(record(null, codexPart(ready))), 'failed');
  // No codex key: today's.
  assert.equal(recordVerdict(record(ready)), 'ready');
  assert.equal(recordVerdict(record(notReady)), 'not_ready');
  assert.deepEqual(recordCounts(record(notReady)), { blocker: 1, major: 1, nit: 0 });
  assert.deepEqual(checkSummary(undefined, undefined).blockers, 0);

  // CC-12: the same scope: finding in both outputs counts once; one that differs in its problem counts.
  const scope: CheckFinding = { kind: 'missing', severity: 'major', where: 'scope:', problem: 'src/a.ts (modify) is a file the change needs, and scope: does not name it.', expected: 'Add src/a.ts to scope:, or say why it does not change.' };
  const shared = record(output([scope], 'not_ready'), codexPart(output([scope, finding('major', 'missing', 'scope:')], 'not_ready')));
  assert.deepEqual(recordCounts(shared), { blocker: 0, major: 2, nit: 0 });
});

test('CC-9: SF_TASK_CHECK_CODEX is auto or off, off by default; anything else is invalid_config', () => {
  assert.equal(taskCheckCodexSetting({}), 'off');
  assert.equal(taskCheckCodexSetting({ SF_TASK_CHECK_CODEX: '' }), 'off');
  assert.equal(taskCheckCodexSetting({ SF_TASK_CHECK_CODEX: 'auto' }), 'auto');
  assert.equal(taskCheckCodexSetting({ SF_TASK_CHECK_CODEX: 'off' }), 'off');
  assert.throws(() => taskCheckCodexSetting({ SF_TASK_CHECK_CODEX: 'on' }), (error: unknown) =>
    error instanceof FactoryError && error.code === 'invalid_config' && error.message === 'SF_TASK_CHECK_CODEX must be auto or off, got "on".');
});

test('CC-5 (unit): withTaskFolderHidden puts the work checkout\'s .software-factory last in the sandbox\'s denyRead, everything else as given', () => {
  const denials = { tools: ['Read(//x/**)'], sandbox: { denyRead: ['/a', '/b'], denyWrite: ['/c'] }, claudeTmp: { denyRead: [], allowRead: [], allowWrite: [] }, kept: ['/k'], hooks: undefined } as unknown as PathDenials;
  const hidden = withTaskFolderHidden(denials, '/work/repo');
  assert.deepEqual(hidden.sandbox.denyRead, ['/a', '/b', '/work/repo/.software-factory']);
  assert.deepEqual({ ...hidden, sandbox: { ...hidden.sandbox, denyRead: denials.sandbox.denyRead } }, denials);
  assert.deepEqual(denials.sandbox.denyRead, ['/a', '/b']);
});

test('CC-11 (unit): Redactor.output of a check output redacts the paraphrase and each finding\'s where, problem and expected; nothing else', () => {
  const secret = 'check-secret-value-307';
  const redactor = new Redactor({ cwd: '/work', env: { OPENAI_FAKE_SECRET: secret } });
  const leaked: CheckOutput = {
    paraphrase: `It reads ${secret}.`,
    findings: [{ kind: 'missing', severity: 'major', where: `src/${secret}.ts:1`, problem: `Holds ${secret}.`, expected: `Drop ${secret}.` }],
    files: [{ path: 'README.md', action: 'modify' }],
    verdict: 'not_ready',
  };
  assert.deepEqual(redactor.output(leaked), {
    paraphrase: 'It reads [redacted].',
    findings: [{ kind: 'missing', severity: 'major', where: 'src/[redacted].ts:1', problem: 'Holds [redacted].', expected: 'Drop [redacted].' }],
    files: [{ path: 'README.md', action: 'modify' }],
    verdict: 'not_ready',
  });
  // A setting's public value stays: SF_TASK_CHECK_CODEX is no secret.
  assert.equal(new Redactor({ cwd: '/work', env: { SF_TASK_CHECK_CODEX: 'off' } }).failure('turned off'), 'turned off');
});

test('CC-10 (unit): runGate is runCodex with GATE_TASK; another task names its own noun and files', async () => {
  const dir = join(temp, 'run-codex');
  await mkdir(dir, { recursive: true });
  const options: GateOptions = {
    codexPath: '/nonexistent/codex', cwd: dir, dir, model: undefined, timeoutMs: 30_000, signal: new AbortController().signal,
    wrapper: ['--die-with-parent'], bwrapPath: undefined, platform: 'linux',
  };
  const strip = (outcome: { startedAt: string; endedAt: string }): unknown => ({ ...outcome, startedAt: '', endedAt: '' });
  assert.deepEqual(strip(await runCodex('p', options, GATE_TASK)), strip(await runGate('p', options)));
  const check: CodexTask<unknown> = { noun: 'Codex check', schema: {}, schemaFile: CODEX_CHECK_SCHEMA_FILE, outputFile: CODEX_CHECK_OUTPUT_FILE, parse: (json) => ({ ok: true, output: json }) };
  const refused = await runCodex('p', options, check);
  assert.ok(!refused.ok && refused.message.startsWith('The Codex check did not start: it runs only inside bubblewrap, and there is no bwrap on PATH'), JSON.stringify(refused));
  const args = { cwd: dir, dir, model: undefined };
  assert.deepEqual(gateArgs(args), gateArgs(args, GATE_TASK));
  assert.deepEqual(gateArgs(args, check), gateArgs(args).map((arg) => arg.replace('gate-schema.json', CODEX_CHECK_SCHEMA_FILE).replace('gate-output.json', CODEX_CHECK_OUTPUT_FILE)));
});

// A workspace with a Task file written outside the factory's tools (no history), the Codex check
// on and the gate the fake Codex, unless extra says otherwise. front: taskText's.
async function codexEnv(name: string, ticket: string, extra: Record<string, string> = {}, front?: string): Promise<{ env: Env; repo: string; content: string }> {
  const env = await newEnv(name, { SF_REVIEW_MODEL: 'fake-checker', SF_TASK_CHECK_CODEX: 'auto', SF_GATE: 'codex', SF_CODEX: fakeCodex, ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  const content = taskText(ticket, undefined, front);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, content, new JobStore(env.state));
  return { env, repo, content };
}

const CLAUDE: CheckOutput = output([finding('nit', 'unclear', '## Title')], 'ready');
const CODEX: CheckOutput = output([{ kind: 'contradiction', severity: 'major', where: 'README.md:1', problem: 'The Task says the README is empty; it says hello.', expected: 'Describe the README as it is.' }], 'ready');

const stored = async (env: Env, ticket: string, content: string): Promise<CheckRecord> =>
  JSON.parse(await readFile(join(env.state, 'checks', 'app', ticket, `${taskSha256(content).slice(0, 16)}.json`), 'utf8')) as CheckRecord;

test('CC-5: sf check-task with the Codex check: Codex runs once beside the Claude check, in its worktree, inside the gate\'s wrapper with .software-factory hidden; the record holds both', async () => {
  const { env, repo, content } = await codexEnv('codex-cli', 'X-1');
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: CODEX }]);
  const run = await runCli(env, ['check-task', 'app', 'X-1']);
  assert.equal(run.code, 0, run.stderr);

  const [claude] = await reviewLog(env);
  const runs = await codexLog(env);
  assert.equal(runs.length, 1);
  const [codex] = runs;
  const folder = dirname(claude!.cwd);
  assert.deepEqual(codex!.argv, [
    'exec', '--ephemeral', '--sandbox', 'read-only', '--disable', 'memories', '-c', 'memories.use_memories=false', '--cd', claude!.cwd,
    '--output-schema', join(folder, 'codex', CODEX_CHECK_SCHEMA_FILE), '--output-last-message', join(folder, 'codex', CODEX_CHECK_OUTPUT_FILE), '--json', '-',
  ]);
  assert.equal(codex!.cwd, claude!.cwd);
  assert.equal(codex!.prompt, codexCheckPrompt(claude!.prompt));
  assert.equal(claude!.prompt, checkPrompt('X-1', content));
  // Inside the gate's wrapper: "--", the codex executable and its argv; the work checkout's
  // .software-factory hidden (by its own tmpfs, or by the wrapper's /tmp when it lies under /tmp).
  const [wrapped] = await bwrapLog(env);
  const cut = wrapped!.argv.indexOf('--');
  assert.deepEqual(wrapped!.argv.slice(cut), ['--', fakeCodex, ...codex!.argv]);
  assert.deepEqual(wrapped!.argv.slice(0, 2), ['--die-with-parent', '--unshare-pid']);
  const taskFolder = join(repo, '.software-factory');
  const args = wrapped!.argv.slice(0, cut);
  const hidden = args.some((arg, index) => arg === taskFolder && args[index - 1] === '--tmpfs');
  assert.ok(hidden || (within(taskFolder, '/tmp') && args.some((arg, index) => arg === '/tmp' && args[index - 1] === '--tmpfs')), args.join(' '));
  assert.deepEqual(args.slice(-3), ['--bind', join(folder, 'codex'), join(folder, 'codex')]);

  // The record: the Claude check and the Codex part, its output settled (the contradiction a blocker).
  const record = await stored(env, 'X-1', content);
  assert.equal(record.status, 'checked');
  assert.deepEqual(record.output?.findings.map((item) => item.severity), ['nit']);
  const { started_at: startedAt, ended_at: endedAt, ...part } = record.codex!;
  assert.deepEqual(part, {
    executor: 'codex', reason: OUTSIDE, status: 'checked', output: { ...CODEX, findings: [{ ...CODEX.findings[0]!, severity: 'blocker' }], verdict: 'not_ready' }, error: null,
    model: null, model_source: 'unknown', reasoning_effort: null, reasoning_effort_source: 'unknown', tokens: { input: 1000, cached_input: 200, output: 100 },
  });
  assert.ok(startedAt <= endedAt);
  assert.equal(recordVerdict(record), 'not_ready');

  // The output: the Codex lines after the Files lines, before the Verdict line, which counts both.
  const out = run.stdout;
  const at = (text: string): number => {
    const index = out.indexOf(text);
    assert.ok(index >= 0, `${text} not in:\n${out}`);
    return index;
  };
  assert.ok(at('Files:\n  modify README.md') < at(`\n\nCodex check (${OUTSIDE}), model unknown, 1100 tokens\nCodex findings:\n  blocker (1):\n    - [contradiction] README.md:1: The Task says the README is empty; it says hello. Expected: Describe the README as it is.\n  major (0): none\n  nit (0): none\nCodex verdict: not ready\n\nVerdict: not ready (1 blocker, 0 major, 1 nit)`));
  // The check folder, with the codex folder, is gone; the checkout has no other worktree.
  assert.equal(existsSync(folder), false);
});

test('SF-379: for a Task without points the Claude check estimates and Codex does not: Codex gets the full prompt without the instruction and the strict check output (an estimate of its own fails its part); the proposal is Claude\'s', async () => {
  const { env, content } = await codexEnv('codex-points', 'X-9', {}, '');
  const estimate = { points: 3, split: false, reason: 'One module.' };
  await reviewScript(env, [{ output: { ...CLAUDE, points_estimate: estimate } }, { output: { ...CLAUDE, points_estimate: estimate } }]);
  await codexScript(env, [{ output: CODEX }, { output: { ...CODEX, points_estimate: estimate } }]);
  const run = await runCli(env, ['check-task', 'app', 'X-9']);
  assert.equal(run.code, 0, run.stderr);
  const [claude] = await reviewLog(env);
  const [codex] = await codexLog(env);
  assert.equal(claude!.prompt, `${checkPrompt('X-9', content)}${POINTS_INSTRUCTION}`);
  assert.equal(codex!.prompt, codexCheckPrompt(checkPrompt('X-9', content)));
  assert.ok(!codex!.prompt.includes('points_estimate'));
  const record = await stored(env, 'X-9', content);
  assert.deepEqual([record.codex?.status, Object.keys(record.codex!.output!)], ['checked', ['paraphrase', 'findings', 'files', 'verdict']]);
  assert.deepEqual([record.points_proposal?.points, record.points_proposal?.reason], [3, 'One module.']);
  // A Codex answer with an estimate is not the check's output: its part fails, Claude's proposal stands.
  assert.equal((await runCli(env, ['check-task', 'app', 'X-9'])).code, 0);
  const again = await stored(env, 'X-9', content);
  assert.deepEqual([again.codex?.status, again.points_proposal?.points], ['failed', 3]);
});

test('SF-350: a checked and a failed Codex part keep the model and effort the run started with and their sources; the output names the model', async () => {
  const settingsOf = (part: CodexCheck | undefined): unknown =>
    ({ model: part?.model, model_source: part?.model_source, reasoning_effort: part?.reasoning_effort, reasoning_effort_source: part?.reasoning_effort_source });
  const codexConfig = async (env: Env, text: string): Promise<void> => {
    await mkdir(join(env.home, '.codex'), { recursive: true });
    await writeFile(join(env.home, '.codex', 'config.toml'), text);
  };
  // A checked part: the model from the selected profile, the effort from SF_CODEX_EFFORT.
  const checked = await codexEnv('codex-settings', 'X-13', { SF_CODEX_EFFORT: 'high' });
  await codexConfig(checked.env, 'profile = "work"\nmodel = "gpt-5.4"\nmodel_reasoning_effort = "low"\n\n[profiles.work]\nmodel = "gpt-6.1-terra"\n');
  await reviewScript(checked.env, [{ output: CLAUDE }]);
  await codexScript(checked.env, [{ output: CODEX }]);
  const run = await runCli(checked.env, ['check-task', 'app', 'X-13']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(checked.env, 'X-13', checked.content);
  assert.equal(record.codex?.status, 'checked');
  assert.deepEqual(settingsOf(record.codex), { model: 'gpt-6.1-terra', model_source: 'config:work', reasoning_effort: 'high', reasoning_effort_source: 'env' });
  assert.ok(run.stdout.includes(`\n\nCodex check (${OUTSIDE}), model gpt-6.1-terra, 1100 tokens\n`), run.stdout);
  // A failed part: the model from SF_CODEX_MODEL, the effort from the config's top level.
  const failed = await codexEnv('codex-settings-failed', 'X-14', { SF_CODEX_MODEL: 'fake-gpt' });
  await codexConfig(failed.env, 'model = "gpt-5.4"\nmodel_reasoning_effort = "minimal"\n');
  await reviewScript(failed.env, [{ output: CLAUDE }]);
  await codexScript(failed.env, [{ invalid: true }]);
  const failedRun = await runCli(failed.env, ['check-task', 'app', 'X-14']);
  assert.equal(failedRun.code, 0, failedRun.stderr);
  const failedRecord = await stored(failed.env, 'X-14', failed.content);
  assert.equal(failedRecord.codex?.status, 'failed');
  assert.deepEqual(settingsOf(failedRecord.codex), { model: 'fake-gpt', model_source: 'env', reasoning_effort: 'minimal', reasoning_effort_source: 'config' });
  assert.ok(failedRun.stdout.includes(`\n\nCodex check (${OUTSIDE}), model fake-gpt, `), failedRun.stdout);
  // A part stored before the sources, its model null: the output says unknown.
  assert.equal(codexCheckLines(codexPart(null))[1], `Codex check (${OUTSIDE}), model unknown, 1100 tokens`);
});

test('the Codex check and the Claude check run at once: each waits for the other to have started', { timeout: 120_000 }, async () => {
  const { env, content } = await codexEnv('codex-parallel', 'X-7');
  await reviewScript(env, [{ output: CLAUDE, startFile: 'claude-started', waitFile: 'codex-started' }]);
  await codexScript(env, [{ output: CODEX, startFile: 'codex-started', waitFile: 'claude-started' }]);
  const run = await runCli(env, ['check-task', 'app', 'X-7']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(env, 'X-7', content);
  assert.deepEqual([record.status, record.codex?.status], ['checked', 'checked']);
});

test('CC-6: with the gate off the Codex part is failed and holds nothing: the Claude check\'s verdict, exit 0', async () => {
  const { env, content } = await codexEnv('codex-off', 'X-2', { SF_GATE: 'off' });
  await reviewScript(env, [{ output: CLAUDE }]);
  const run = await runCli(env, ['check-task', 'app', 'X-2']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(env, 'X-2', content);
  assert.deepEqual([record.codex?.status, record.codex?.error, record.codex?.output, recordVerdict(record)], ['failed', 'Codex is not available (SF_GATE=off); the Claude check decides alone.', null, 'ready']);
  assert.deepEqual(record.codex?.tokens, { input: 0, cached_input: 0, output: 0 });
  assert.equal(record.codex?.started_at, record.codex?.ended_at);
  assert.match(run.stdout, /Codex check failed: Codex is not available \(SF_GATE=off\); the Claude check decides alone\. \(it does not hold the plan\)\n\nVerdict: ready \(0 blocker, 0 major, 1 nit\)/);
  assert.equal(existsSync(join(env.home, 'fake-codex.log')), false);
});

test('CC-7: a Task ChatGPT wrote through write_task (owner chatgpt, its last write written): no Codex run, no codex key', async () => {
  const { env, content } = await codexEnv('codex-chatgpt', 'X-3');
  await mkdir(join(env.state, 'requests', 'app'), { recursive: true });
  await writeFile(join(env.state, 'requests', 'app', 'X-3.owner'), 'chatgpt\n');
  await mkdir(join(env.state, 'tickets', 'app', 'X-3'), { recursive: true });
  await writeFile(join(env.state, 'tickets', 'app', 'X-3', 'history.jsonl'), `${JSON.stringify({ ts: '2026-11-20T10:00:00.000Z', kind: 'written', by: 'context_owner', sha256: taskSha256(content) })}\n`);
  await reviewScript(env, [{ output: CLAUDE }]);
  const run = await runCli(env, ['check-task', 'app', 'X-3']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(env, 'X-3', content);
  assert.equal('codex' in record, false);
  assert.ok(!run.stdout.includes('Codex'), run.stdout);
  assert.equal(existsSync(join(env.home, 'fake-codex.log')), false);
});

test('SF-320-2: with SF_CODEX_EFFORT the Codex check runs with -c model_reasoning_effort=<effort> right after the memories pair; without it, none', async () => {
  // The fake Codex's argv after the memories pair, up to --cd.
  const afterMemories = async (name: string, ticket: string, extra: Record<string, string>): Promise<string[]> => {
    const { env } = await codexEnv(name, ticket, extra);
    await reviewScript(env, [{ output: CLAUDE }]);
    await codexScript(env, [{ output: CODEX }]);
    const run = await runCli(env, ['check-task', 'app', ticket]);
    assert.equal(run.code, 0, run.stderr);
    const [codex] = await codexLog(env);
    return codex!.argv.slice(codex!.argv.indexOf('memories.use_memories=false') + 1, codex!.argv.indexOf('--cd'));
  };
  assert.deepEqual(await afterMemories('codex-effort', 'X-11', { SF_CODEX_EFFORT: 'high' }), ['-c', 'model_reasoning_effort=high']);
  assert.deepEqual(await afterMemories('codex-no-effort', 'X-12', {}), []);
});

test('CC-8: over SF_GATE_MAX_TOKENS the Codex part is failed and its findings are not applied', async () => {
  const { env, content } = await codexEnv('codex-tokens', 'X-4', { SF_GATE_MAX_TOKENS: '1' });
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: CODEX }]);
  const run = await runCli(env, ['check-task', 'app', 'X-4']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(env, 'X-4', content);
  assert.deepEqual([record.codex?.status, record.codex?.output, record.codex?.error], ['failed', null, 'Codex used 1100 tokens, over SF_GATE_MAX_TOKENS (1); its findings are not applied.']);
  assert.deepEqual(record.codex?.tokens, { input: 1000, cached_input: 200, output: 100 });
  assert.equal(recordVerdict(record), 'ready');
});

test('CC-10: Codex answering text that is not JSON is a failed part; the Claude check decides', async () => {
  const { env, content } = await codexEnv('codex-invalid', 'X-5');
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ invalid: true }]);
  const run = await runCli(env, ['check-task', 'app', 'X-5']);
  assert.equal(run.code, 0, run.stderr);
  const record = await stored(env, 'X-5', content);
  assert.equal(record.codex?.status, 'failed');
  assert.match(record.codex?.error ?? '', /^Codex returned output that is not JSON: /);
  assert.equal(recordVerdict(record), 'ready');
});

test('CC-11: a secret of the check\'s environment in a Codex finding is stored and printed as [redacted]', async () => {
  const secret = 'fake-secret-value-307';
  const { env, content } = await codexEnv('codex-redact', 'X-6', { OPENAI_FAKE_SECRET: secret });
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: output([finding('major', 'missing', '## Files', `The key ${secret} is in the Task.`)], 'not_ready') }]);
  const run = await runCli(env, ['check-task', 'app', 'X-6']);
  assert.equal(run.code, 0, run.stderr);
  const text = await readFile(join(env.state, 'checks', 'app', 'X-6', `${taskSha256(content).slice(0, 16)}.json`), 'utf8');
  assert.ok(!text.includes(secret) && !run.stdout.includes(secret), run.stdout);
  const record = JSON.parse(text) as CheckRecord;
  assert.equal(record.codex?.output?.findings[0]?.problem, 'The key [redacted] is in the Task.');
  assert.ok(run.stdout.includes('[missing] ## Files: The key [redacted] is in the Task.'), run.stdout);
});

// task_check of the ticket through sf serve.
async function taskCheckOf(env: Env, ticket: string): Promise<Record<string, any>> {
  const served = await serve(env);
  try {
    return await call(served, 'task_check', { workspace: 'app', ticket });
  } finally {
    await stop(served);
  }
}

test('TC-1: task_check answers the combined verdict, the Claude check\'s fields and the Codex part beside them, its findings settled', async () => {
  const { env, content } = await codexEnv('codex-tool', 'X-8');
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: CODEX }]);
  const run = await runCli(env, ['check-task', 'app', 'X-8']);
  assert.equal(run.code, 0, run.stderr);
  const answer = await taskCheckOf(env, 'X-8');
  const record = await stored(env, 'X-8', content);
  assert.deepEqual(answer, {
    verdict: 'not_ready', sha256: taskSha256(content), executor: 'claude', paraphrase: CLAUDE.paraphrase, findings: CLAUDE.findings, files: CLAUDE.files, error: null, model: 'fake-model',
    checked_at: record.ended_at, running: false, pending: false,
    codex: { verdict: 'not_ready', reason: OUTSIDE, findings: [{ ...CODEX.findings[0]!, severity: 'blocker' }], error: null, model: null },
  });
});

test('TC-2: task_check of a failed Codex part: its verdict failed, its error, no findings; the top-level verdict the Claude check\'s', async () => {
  const { env } = await codexEnv('codex-tool-failed', 'X-9');
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ invalid: true }]);
  assert.equal((await runCli(env, ['check-task', 'app', 'X-9'])).code, 0);
  const answer = await taskCheckOf(env, 'X-9');
  assert.equal(answer.verdict, 'ready');
  assert.deepEqual(answer.findings, CLAUDE.findings);
  assert.deepEqual([answer.codex.verdict, answer.codex.findings, answer.codex.reason, answer.codex.model], ['failed', [], OUTSIDE, null]);
  assert.match(answer.codex.error, /^Codex returned output that is not JSON: /);
});

test('TC-3: task_check of a Task ChatGPT wrote through write_task: codex null', async () => {
  const { env, content } = await codexEnv('codex-tool-chatgpt', 'X-10');
  await mkdir(join(env.state, 'requests', 'app'), { recursive: true });
  await writeFile(join(env.state, 'requests', 'app', 'X-10.owner'), 'chatgpt\n');
  await mkdir(join(env.state, 'tickets', 'app', 'X-10'), { recursive: true });
  await writeFile(join(env.state, 'tickets', 'app', 'X-10', 'history.jsonl'), `${JSON.stringify({ ts: '2026-11-20T10:00:00.000Z', kind: 'written', by: 'context_owner', sha256: taskSha256(content) })}\n`);
  await reviewScript(env, [{ output: CLAUDE }]);
  assert.equal((await runCli(env, ['check-task', 'app', 'X-10'])).code, 0);
  const answer = await taskCheckOf(env, 'X-10');
  assert.deepEqual([answer.verdict, answer.codex, answer.findings], ['ready', null, CLAUDE.findings]);
});

// A Claude check ready without findings and a Codex part with one blocker and two majors.
const codexHeld = (): CheckRecord =>
  record(output([], 'ready'), codexPart(output([finding('blocker'), finding('major', 'missing', '## A'), finding('major', 'missing', '## B')], 'not_ready')));

test('TC-4: the "plan not ready" notification counts the Codex part\'s findings; a record without one keeps today\'s text', () => {
  assert.deepEqual(taskCheckNotification(codexHeld()), { title: 'C-1: plan not ready', body: '1 blocker, 2 major · app', priority: 'default', tags: 'warning' });
  assert.equal(taskCheckNotification(record(output([finding('major')], 'not_ready')))?.body, '0 blocker, 1 major · app');
  assert.equal(taskCheckNotification(record(output([], 'ready'), codexPart(null))), undefined);
});

test('TC-5: planCheck counts the Codex part\'s findings: the queue\'s reason counts both checks', async () => {
  const of = (held: CheckRecord): Promise<unknown> => planCheck({
    view: async () => ({ check: held, stale: false, running: false, current_sha256: held.sha256, check_reason: null }),
    store: { read: async () => held } as unknown as Parameters<typeof planCheck>[0]['store'],
  }, undefined, 'app', 'C-1');
  assert.deepEqual(await of(codexHeld()), { state: 'not_ready', blockers: 1, majors: 2 });
  assert.deepEqual(await of(record(output([finding('major')], 'not_ready'))), { state: 'not_ready', blockers: 0, majors: 1 });
});

test('TC-6: the ticket\'s history says the combined verdict and counts and names the Codex part; a shared finding counts once', async () => {
  const state = join(temp, 'codex-history');
  const dir = join(state, 'checks', 'app', 'T-1');
  await mkdir(dir, { recursive: true });
  const scope: CheckFinding = { kind: 'missing', severity: 'major', where: 'scope:', problem: 'src/a.ts (modify) is not in scope:.', expected: 'Add it.' };
  const records: Array<[string, CheckRecord]> = [
    ['2026-11-20T10:01:00.000Z', { ...record(output([], 'ready'), codexPart(output([finding('major')], 'not_ready'))), cost_usd: 0.48 }],
    ['2026-11-20T10:02:00.000Z', { ...record(output([], 'ready'), codexPart(null)), cost_usd: 0.31 }],
    ['2026-11-20T10:03:00.000Z', { ...record(output([], 'ready')), cost_usd: 0.48 }],
    ['2026-11-20T10:04:00.000Z', { ...record(output([scope], 'not_ready'), codexPart(output([scope], 'not_ready'))), cost_usd: 0.2 }],
    ['2026-11-20T10:05:00.000Z', { ...record(null, codexPart(output([], 'ready'))), cost_usd: 0.1 }],
  ];
  for (const [index, [endedAt, held]] of records.entries()) {
    await writeFile(join(dir, `${String(index).repeat(16)}.json`), JSON.stringify({ ...held, ticket: 'T-1', ended_at: endedAt }));
  }
  const timeline = await new TicketHistory(state).timeline('app', 'T-1');
  // Records written before SF-412: a Claude primary of unknown effort, the nested part Codex's beside it.
  const legacy = ' · by Claude fake-model, effort unknown';
  assert.deepEqual(timeline.filter((entry) => entry.kind === 'checked').map((entry) => entry.text), [
    `Check failed${legacy} · Codex ready · $0.10`,
    `Checked: not ready (0 blockers, 1 major)${legacy} · Codex not ready · $0.20`,
    `Checked: ready${legacy} · $0.48`,
    `Checked: ready${legacy} · Codex failed · $0.31`,
    `Checked: not ready (0 blockers, 1 major)${legacy} · Codex not ready · $0.48`,
  ]);
  // The shared scope: major counts once, as planCheck and the notification count it.
  const shared = { ...records[3]![1], ticket: 'T-1' };
  assert.deepEqual(recordCounts(shared), { blocker: 0, major: 1, nit: 0 });
  assert.equal(taskCheckNotification(shared)?.body, '0 blocker, 1 major · app');
});

// ------------------------------------------------------------------ who checks, by the workspace's policy (SF-412)

// The workspace app's overlay with its plan check policy's lines; none removes it.
async function policy(env: Env, lines?: string[]): Promise<void> {
  const path = join(env.config, 'workflows', 'app.yaml');
  await mkdir(dirname(path), { recursive: true });
  if (lines === undefined) {
    await rm(path, { force: true });
    return;
  }
  await writeFile(path, ['schema_version: 1', 'extends: classic', 'planning:', '  task_check:', ...lines.map((line) => `    ${line}`), ''].join('\n'));
}

// The ticket's Task as ChatGPT wrote it through write_task: by default, Codex does not check it.
async function chatgptWrote(env: Env, ticket: string, content: string): Promise<void> {
  await mkdir(join(env.state, 'requests', 'app'), { recursive: true });
  await writeFile(join(env.state, 'requests', 'app', `${ticket}.owner`), 'chatgpt\n');
  await mkdir(join(env.state, 'tickets', 'app', ticket), { recursive: true });
  await writeFile(join(env.state, 'tickets', 'app', ticket, 'history.jsonl'), `${JSON.stringify({ ts: '2026-11-20T10:00:00.000Z', kind: 'written', by: 'context_owner', sha256: taskSha256(content) })}\n`);
}

const TOKENS = { input: 1000, cached_input: 200, output: 100 };

test('SF-412: Codex alone, with SF_TASK_CHECK_CODEX off and a Task ChatGPT wrote: no Claude session, its check the record\'s primary (executor, model, effort and tokens from the overlay\'s settings, no Claude USD); labelled in the output, task_check, the History, the sidecar and Goals', async () => {
  const { env, content } = await codexEnv('policy-codex', 'P-1', { SF_TASK_CHECK_CODEX: 'off' });
  await chatgptWrote(env, 'P-1', content);
  await policy(env, ['executor: codex', 'codex: {model: gpt-overlay, effort: high}']);
  await codexScript(env, [{ output: CODEX }]);
  const run = await runCli(env, ['check-task', 'app', 'P-1']);
  assert.equal(run.code, 0, run.stderr);
  await assert.rejects(reviewLog(env));
  const [codex] = await codexLog(env);
  assert.deepEqual([codex!.argv.includes('model_reasoning_effort=high'), codex!.argv.at(-2)], [true, 'gpt-overlay']);
  assert.equal(codex!.prompt, codexCheckPrompt(checkPrompt('P-1', content)));
  const record = await stored(env, 'P-1', content);
  assert.deepEqual([record.executor, record.model, record.effort, record.codex_tokens, record.cost_usd, record.codex, record.mode], ['codex', 'gpt-overlay', 'high', TOKENS, 0, undefined, 'full']);
  // Its output settled as Claude's is: the contradiction a blocker.
  assert.deepEqual([record.output?.findings.map((item) => item.severity), recordVerdict(record)], [['blocker'], 'not_ready']);
  assert.ok(run.stdout.startsWith(`Task check of app/P-1 (.software-factory/P-1.md, sha256 ${taskSha256(content).slice(0, 16)}), primary check by Codex, model gpt-overlay, 1100 tokens\n`), run.stdout);
  assert.ok(!run.stdout.includes('\nCodex check ('));
  // task_check: the primary's executor, no supplemental part.
  const answer = await taskCheckOf(env, 'P-1');
  assert.deepEqual([answer.verdict, answer.executor, answer.model, answer.codex, answer.findings.length], ['not_ready', 'codex', 'gpt-overlay', null, 1]);
  // The History: by Codex, its tokens instead of a Claude cost.
  const timeline = await new TicketHistory(env.state).timeline('app', 'P-1');
  assert.deepEqual(timeline.filter((entry) => entry.kind === 'checked').map((entry) => entry.text), ['Checked: not ready (1 blocker, 0 majors) · by Codex gpt-overlay, effort high · 1100 tokens']);
  // The sidecar: the primary's measurements with its executor, its findings Codex's; no supplemental metrics.
  const sidecars = await ticketCheckResults(new JobStore(env.state), 'app', 'P-1');
  const result = sidecars.results[0]!.result;
  assert.deepEqual([result.metrics.executor, result.metrics.role, result.metrics.tokens, result.metrics.cost_usd, result.metrics.model, result.metrics.effort, result.metrics.codex], ['codex', 'primary', TOKENS, null, 'gpt-overlay', 'high', undefined]);
  assert.deepEqual(result.findings.map((item) => item.source), ['codex']);
  // Goals: Codex tokens only, no Claude usage, one attempt for the record and its sidecar.
  const { attempts } = await new GoalsRecords(new JobStore(env.state)).checks('app', 'P-1');
  assert.equal(attempts.length, 1);
  assert.deepEqual([attempts[0]!.codex, 'usd' in attempts[0]!, 'claude' in attempts[0]!], [TOKENS, false, false]);
});

async function followUpBench(t: TestContext, ticket: string) {
  const { env, repo, content } = await codexEnv('follow-up-codex', ticket, { SF_TASK_CHECK_CODEX: 'off' });
  await policy(env, ['executor: codex']);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const given = processEnv(env);
  // os.tmpdir() reads the environment of the process, not an object put in its place. Without this the
  // checkouts go to the machine's folder of Task checks, which a sandbox may mount read-only.
  const own = process.env;
  const { TMPDIR: before } = own;
  own.TMPDIR = given.TMPDIR;
  t.after(() => {
    if (before === undefined) {
      delete own.TMPDIR;
    } else {
      own.TMPDIR = before;
    }
  });
  t.mock.property(process, 'env', { ...own, HOME: given.HOME, PATH: given.PATH });
  const checks = new TaskChecks({ ...checkSettings(loadConfig(given), env.config), resolve: async () => workspace });
  const revised = content.replace('Greet the reader in README.md.', 'Greet the reader twice in README.md.');
  return {
    env, revised,
    check: async () => (await (await checks.startAuto('app', ticket, new AbortController().signal)).ended) ?? assert.fail('the check stored no record'),
    revise: async () => writeTask(workspace, ticket, revised, new JobStore(env.state)),
  };
}

test('a Codex primary follow-up reads the earlier findings and diff, and keeps only findings that stay open', async (t) => {
  const { env, check, revise } = await followUpBench(t, 'P-8');
  const fixed = finding('major', 'missing', '## Tests', 'No test is named.');
  const open = finding('major', 'decision', '## Behaviour', 'The greeting is unclear.');
  const previous = [{ id: 'F1', status: 'resolved', note: 'Names a test.' }, { id: 'F2', status: 'open', note: 'Still unclear beside API_TOKEN=abc123def456' }];
  const saved = [previous[0]!, { ...previous[1]!, note: 'Still unclear beside API_TOKEN=[redacted]' }];
  await codexScript(env, [{ output: output([fixed, open], 'not_ready') }, { output: { ...output([], 'ready'), previous } }]);
  const first = await check();
  assert.deepEqual([first.executor, first.mode, first.output?.verdict], ['codex', 'full', 'not_ready']);
  await revise();
  const second = await check();
  assert.deepEqual([second.status, second.mode, second.follow_up_of, second.previous], ['checked', 'follow_up', first.sha256, saved], second.error ?? undefined);
  assert.deepEqual([second.output?.verdict, second.output?.findings], ['not_ready', [open]]);
  const { prompt } = (await codexLog(env)).at(-1)!;
  assert.match(prompt, /<previous_findings>\nF1 [^]*No test is named\.[^]*F2 [^]*The greeting is unclear\./);
  assert.match(prompt, /<task_file_diff>\n[^]*-Greet the reader in README\.md\.\n\+Greet the reader twice in README\.md\./);
});

test('SF-412: the executor rule: omitted, Codex beside Claude only with SF_TASK_CHECK_CODEX=auto and an author that asks for it; claude never runs Codex; both always does whoever wrote it, its reason the workspace\'s choice and the overlay\'s model cited as overlay; each omitted field inherits its setting', async () => {
  // Omitted with the switch off: Claude alone, even for a Task written outside the factory.
  const off = await codexEnv('policy-default-off', 'P-2', { SF_TASK_CHECK_CODEX: 'off', SF_REVIEW_EFFORT: 'medium' });
  await reviewScript(off.env, [{ output: CLAUDE }]);
  assert.equal((await runCli(off.env, ['check-task', 'app', 'P-2'])).code, 0);
  const plain = await stored(off.env, 'P-2', off.content);
  // The model the session reported (the fake Claude's), the effort SF_REVIEW_EFFORT's.
  assert.deepEqual([plain.executor, plain.model, plain.effort, plain.codex], ['claude', 'fake-model', 'medium', undefined]);
  assert.ok((await reviewLog(off.env))[0]!.argv.join(' ').includes('fake-checker'));
  // claude with the switch on and a Task written outside: no Codex.
  const claudeOnly = await codexEnv('policy-claude', 'P-3');
  await policy(claudeOnly.env, ['executor: claude', 'claude: {model: claude-overlay}']);
  await reviewScript(claudeOnly.env, [{ output: CLAUDE }]);
  assert.equal((await runCli(claudeOnly.env, ['check-task', 'app', 'P-3'])).code, 0);
  assert.equal(existsSync(join(claudeOnly.env.home, 'fake-codex.log')), false);
  const own = await stored(claudeOnly.env, 'P-3', claudeOnly.content);
  // The overlay's Claude model; the effort inherited from SF_REVIEW_EFFORT's default.
  assert.deepEqual([own.executor, own.effort, own.codex], ['claude', 'high', undefined]);
  assert.ok((await reviewLog(claudeOnly.env))[0]!.argv.join(' ').includes('claude-overlay'));
  // both with the switch off and a Task ChatGPT wrote: Codex beside Claude, the reason the choice.
  const both = await codexEnv('policy-both', 'P-4', { SF_TASK_CHECK_CODEX: 'off', SF_CODEX_EFFORT: 'low' });
  await chatgptWrote(both.env, 'P-4', both.content);
  await policy(both.env, ['executor: both', 'codex: {model: gpt-overlay}']);
  await reviewScript(both.env, [{ output: CLAUDE }]);
  await codexScript(both.env, [{ output: CODEX }]);
  const bothRun = await runCli(both.env, ['check-task', 'app', 'P-4']);
  assert.equal(bothRun.code, 0, bothRun.stderr);
  const pair = await stored(both.env, 'P-4', both.content);
  assert.deepEqual([pair.executor, pair.codex?.executor, pair.codex?.reason, pair.codex?.status], ['claude', 'codex', BOTH_REASON, 'checked']);
  assert.deepEqual([pair.codex?.model, pair.codex?.model_source, pair.codex?.reasoning_effort, pair.codex?.reasoning_effort_source], ['gpt-overlay', 'overlay', 'low', 'env']);
  assert.ok(bothRun.stdout.includes(`\n\nCodex check (${BOTH_REASON}), model gpt-overlay, 1100 tokens\n`), bothRun.stdout);
  // The record's findings by checker: Claude's primary, Codex's beside it.
  assert.deepEqual(revisionFindings(pair).map((item) => item.checkers), [['claude'], ['codex']]);
});

test('SF-412: a gate that is off fails Codex alone with the gate\'s reason (the check failed, exit 1); beside Claude it is a failed part with that reason and Claude\'s verdict stands', async () => {
  const alone = await codexEnv('policy-gate-codex', 'P-5', { SF_GATE: 'off' });
  await policy(alone.env, ['executor: codex']);
  const run = await runCli(alone.env, ['check-task', 'app', 'P-5']);
  assert.equal(run.code, 1);
  const record = await stored(alone.env, 'P-5', alone.content);
  assert.deepEqual([record.executor, record.status, record.error, record.output, recordVerdict(record), record.cost_usd], ['codex', 'failed', 'Codex is not available (SF_GATE=off).', null, 'failed', 0]);
  assert.match(run.stdout, /primary check by Codex, model unknown, 0 tokens\nCheck failed: Codex is not available \(SF_GATE=off\)\./);
  const beside = await codexEnv('policy-gate-both', 'P-6', { SF_GATE: 'off', SF_TASK_CHECK_CODEX: 'off' });
  await policy(beside.env, ['executor: both']);
  await reviewScript(beside.env, [{ output: CLAUDE }]);
  assert.equal((await runCli(beside.env, ['check-task', 'app', 'P-6'])).code, 0);
  const pair = await stored(beside.env, 'P-6', beside.content);
  assert.deepEqual([pair.executor, pair.codex?.status, pair.codex?.reason, pair.codex?.error, recordVerdict(pair)], ['claude', 'failed', BOTH_REASON, 'Codex is not available (SF_GATE=off); the Claude check decides alone.', 'ready']);
});

test('SF-412: a settings change reaches the next check, the stored results and proposals stay; for a Task without points Codex alone estimates them with the instruction and schema; approval refuses a stale text and a proposal a later check superseded', async () => {
  const { env, repo, content } = await codexEnv('policy-points', 'P-7', {}, '');
  await policy(env, ['executor: codex']);
  await codexScript(env, [{ output: { ...CLAUDE, points_estimate: { points: 5, split: false, reason: 'Two modules.' } } }]);
  assert.equal((await runCli(env, ['check-task', 'app', 'P-7'])).code, 0);
  const [codex] = await codexLog(env);
  assert.equal(codex!.prompt, codexCheckPrompt(`${checkPrompt('P-7', content)}${POINTS_INSTRUCTION}`));
  const first = await stored(env, 'P-7', content);
  assert.deepEqual([first.executor, first.points_proposal?.points, first.points_proposal?.reason, Object.keys(first.output!)], ['codex', 5, 'Two modules.', ['paraphrase', 'findings', 'files', 'verdict']]);
  const firstId = first.points_proposal!.proposal_id!;
  // The overlay edited: the stored result and its proposal stay until the next check.
  await policy(env, ['executor: claude']);
  assert.deepEqual((await stored(env, 'P-7', content)).points_proposal, first.points_proposal);
  // The next check of the same text is Claude's, with its own proposal: the earlier one is superseded.
  await reviewScript(env, [{ output: { ...CLAUDE, points_estimate: { points: 3, split: false, reason: 'One module.' } } }]);
  assert.equal((await runCli(env, ['check-task', 'app', 'P-7'])).code, 0);
  const second = await stored(env, 'P-7', content);
  assert.deepEqual([second.executor, second.points_proposal?.points], ['claude', 3]);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const history = new TicketHistory(env.state);
  const jobs = new JobStore(env.state);
  await assert.rejects(approvePlan(workspace, 'P-7', history, jobs, taskSha256(content), firstId), (error: FactoryError) => error.code === 'task_changed');
  await assert.rejects(approvePlan(workspace, 'P-7', history, jobs, taskSha256(`${content}x`), second.points_proposal!.proposal_id!), (error: FactoryError) => error.code === 'task_changed');
  const approved = await approvePlan(workspace, 'P-7', history, jobs, taskSha256(content), second.points_proposal!.proposal_id!);
  assert.equal(approved.recorded, true);
});

// ------------------------------------------------------------------ the checkers' own lists of skills

// The prompt block of one installed fake skill.
const block = (name: string): string => `<skill name="${name}">\n---\nname: ${name}\ndescription: The fake ${name} skill\n---\n\n${FAKE_SKILLS[name]}\n</skill>`;
// The names a prompt has blocks of.
const blocksIn = (prompt: string): string[] => [...prompt.matchAll(/^<skill name="([^"]+)">$/gm)].map((match) => match[1]!);
const missing = (field: string, place: number, name: string): string =>
  `workflows/app.yaml: planning.task_check.${field}.skills: Skill ${place} ("${name}") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.`;

test('the checkers\' lists: Claude and Codex each get their own list\'s blocks from the installed skills, and the codex part its own names; Codex alone uses its own list, whatever Claude\'s names; a change reaches the next check', async () => {
  const { env, content } = await codexEnv('lists-both', 'L-1');
  // No snapshot of the factory's skills is needed for a list.
  await policy(env, ['executor: both', 'claude: {skills: [tdd]}', 'codex: {skills: [grilling, prototype]}']);
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: CODEX }, { output: CODEX }]);
  const run = await runCli(env, ['check-task', 'app', 'L-1']);
  assert.equal(run.code, 0, run.stderr);
  const [claude] = await reviewLog(env);
  const [codex] = await codexLog(env);
  assert.deepEqual([blocksIn(claude!.prompt), blocksIn(codex!.prompt)], [['tdd'], ['grilling', 'prototype']]);
  assert.equal(claude!.prompt, checkPrompt('L-1', content, '', block('tdd')));
  assert.equal(codex!.prompt, codexCheckPrompt(checkPrompt('L-1', content, '', `${block('grilling')}\n${block('prototype')}`)));
  const record = await stored(env, 'L-1', content);
  assert.deepEqual([record.skills, record.skills_omitted, record.codex?.skills, record.codex?.skills_omitted], [['tdd'], [], ['grilling', 'prototype'], []]);

  // Codex alone: its list, and the record's names are its own. Claude does not check, so a missing skill in its list says nothing.
  await policy(env, ['executor: codex', 'claude: {skills: [absent]}', 'codex: {skills: [tdd]}']);
  const alone = await runCli(env, ['check-task', 'app', 'L-1']);
  assert.equal(alone.code, 0, alone.stderr);
  assert.deepEqual([(await reviewLog(env)).length, blocksIn((await codexLog(env))[1]!.prompt)], [1, ['tdd']]);
  const own = await stored(env, 'L-1', content);
  assert.deepEqual([own.executor, own.skills, own.skills_omitted, own.codex], ['codex', ['tdd'], [], undefined]);
});

test('a listed skill that is not installed fails the check before any session, with its place, name and what to do; of two lists Claude\'s is looked at first, and Codex\'s fails Claude\'s check too; the record has no names', async () => {
  const { env, content } = await codexEnv('lists-missing', 'L-2');
  await reviewScript(env, [{ output: CLAUDE }]);
  await codexScript(env, [{ output: CODEX }]);
  for (const [lines, error] of [
    [['executor: both', 'claude: {skills: [tdd, absent]}', 'codex: {skills: [gone]}'], missing('claude', 2, 'absent')],
    [['executor: both', 'claude: {skills: [tdd]}', 'codex: {skills: [gone]}'], missing('codex', 1, 'gone')],
    [['executor: claude', 'claude: {skills: [absent]}'], missing('claude', 1, 'absent')],
    [['executor: codex', 'codex: {skills: [grilling, gone]}'], missing('codex', 2, 'gone')],
  ] as const) {
    await policy(env, [...lines]);
    const run = await runCli(env, ['check-task', 'app', 'L-2']);
    assert.equal(run.code, 1, run.stdout);
    assert.ok(run.stdout.includes(`Check failed: ${error}`), run.stdout);
    const record = await stored(env, 'L-2', content);
    assert.deepEqual([record.status, record.error, record.output, recordVerdict(record)], ['failed', error, null, 'failed']);
    assert.deepEqual(['skills', 'skills_omitted', 'codex'].filter((key) => key in record), []);
  }
  await assert.rejects(reviewLog(env));
  await assert.rejects(codexLog(env));
  // Claude alone: Codex's list does not count.
  await policy(env, ['executor: claude', 'codex: {skills: [gone]}']);
  assert.equal((await runCli(env, ['check-task', 'app', 'L-2'])).code, 0);
});

test('an empty list gives no block and writes the empty pair; beside a list the other checker has no skill and the codex part says so; without a list neither has one, whatever an earlier skill-roles.json chose, and the record has no names', async () => {
  const { env, content } = await codexEnv('lists-empty', 'L-3');
  await writeFile(join(env.state, 'skill-roles.json'), JSON.stringify({ version: 1, roles: { task_check: ['tdd'] } }));
  const check = async (lines: string[]): Promise<{ prompts: string[][]; record: CheckRecord }> => {
    await policy(env, ['executor: both', ...lines]);
    await reviewScript(env, [{ output: CLAUDE }]);
    await codexScript(env, [{ output: CODEX }]);
    const run = await runCli(env, ['check-task', 'app', 'L-3']);
    assert.equal(run.code, 0, run.stderr);
    return { prompts: [(await reviewLog(env)).at(-1)!, (await codexLog(env)).at(-1)!].map(({ prompt }) => blocksIn(prompt)), record: await stored(env, 'L-3', content) };
  };
  const names = (record: CheckRecord): unknown[] => [record.skills, record.skills_omitted, record.codex?.skills, record.codex?.skills_omitted];
  const empty = await check(['claude: {skills: []}', 'codex: {skills: []}']);
  assert.deepEqual([empty.prompts, names(empty.record)], [[[], []], [[], [], [], []]]);
  const claudes = await check(['claude: {skills: [grilling]}']);
  assert.deepEqual([claudes.prompts, names(claudes.record)], [[['grilling'], []], [['grilling'], [], [], []]]);
  // The leading checker without a list: no names of its own on the record.
  const codexs = await check(['codex: {skills: [grilling]}']);
  assert.deepEqual([codexs.prompts, names(codexs.record)], [[[], ['grilling']], [undefined, undefined, ['grilling'], []]]);
  const plain = await check([]);
  assert.deepEqual([plain.prompts, 'skills' in plain.record, 'skills' in plain.record.codex!], [[[], []], false, false]);
  assert.equal((await reviewLog(env)).at(-1)!.prompt, checkPrompt('L-3', content));
});

test('the template\'s lists for the checkers: a skill of one that is not installed is passed over, and the record names it left out; a settings file\'s own list with the same name fails the check', async () => {
  const { env, content } = await codexEnv('lists-template', 'L-4');
  const list = (names: string[], field: string): SkillList => ({ names, file: null, field });
  const [claude, codex] = await checkSkills([list(['tdd', 'absent'], 'planning.task_check.claude.skills'), list(['gone'], 'planning.task_check.codex.skills')]) as SkillBlocks[];
  assert.deepEqual([claude!.names, blocksIn(claude!.text)], [{ skills: ['tdd'], skills_omitted: ['absent'] }, ['tdd']]);
  assert.deepEqual([codex!.names, codex!.text], [{ skills: [], skills_omitted: ['gone'] }, '']);
  assert.deepEqual(await listSkills(list(['absent'], 'planning.plan_revision.skills')), { text: '', names: { skills: [], skills_omitted: ['absent'] } });
  // Through the check: the same name in the workspace's file is refused before any session.
  await policy(env, ['executor: claude', 'claude: {skills: [tdd, absent]}']);
  assert.equal((await runCli(env, ['check-task', 'app', 'L-4'])).code, 1);
  assert.match(String((await stored(env, 'L-4', content)).error), /^workflows\/app\.yaml: planning\.task_check\.claude\.skills: Skill 2 \("absent"\) is not installed/);
});

test('SF-412: legacy records read as before: a record without an executor is Claude\'s and its nested part Codex\'s; a primary Codex record\'s findings carry its checker into the revision and the counts', () => {
  const legacy = record(output([finding('major')], 'not_ready'), codexPart(output([finding('major'), finding('blocker', 'missing', 'scope:')], 'not_ready')));
  assert.deepEqual(revisionFindings(legacy).map((item) => [item.severity, item.checkers]), [['major', ['claude', 'codex']], ['blocker', ['codex']]]);
  const primary: CheckRecord = { ...record(output([finding('major'), finding('blocker')], 'not_ready')), executor: 'codex', model: 'gpt-x', effort: 'high', codex_tokens: TOKENS, cost_usd: 0 };
  assert.deepEqual(revisionFindings(primary).map((item) => item.checkers), [['codex'], ['codex']]);
  assert.deepEqual([combinedCounts(primary), recordCounts(primary), recordVerdict(primary)], [{ blocker: 1, major: 1, nit: 0 }, { blocker: 1, major: 1, nit: 0 }, 'not_ready']);
});
