// The Task check (SF-054): the schema (paraphrase first) and the verdict rule, the scope
// comparison, the prompt (the Task file and nothing of the Context owner or the jobs), the read-only
// session and what it may not read (the path guard of Read, Grep and Glob, end to end through the
// SDK's PreToolUse hook, which lets the SDK's StructuredOutput answer through), the storage by sha
// and the stale mark, the Start note; then end to end with the fake Claude: sf check-task, a failed
// check, the dashboard's Check, its endpoint and the tickets' summary, and the Context owner's
// task_check tool.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { addAttachment } from '../src/attachments.js';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildsOnChain, chainLines } from '../src/builds-on.js';
import { loadConfig, taskCheckFollowUpSetting } from '../src/config.js';
import { type Job, JobStore } from '../src/jobs.js';
import { DECISION_CHECK_LINES } from '../src/decisions.js';
import { stepReading } from '../src/plan-steps.js';
import { checkPrompt, FOLLOW_UP_LINES } from '../src/prompts.js';
import { readOnlySessionOptions, REVIEW_DENIED_TOOLS } from '../src/review.js';
import {
  CHECK_SCHEMA, type CheckFinding, type CheckOutput, type CheckRecord, CheckStore, TaskChecks, changedLineCount, checkDeniedRules, checkLines, checkOutput, checkSettings, checkSummary,
  checkVerdict, currentCheckSha256, cutOutsideLinks, FOLLOW_UP_SCHEMA, type FollowUpOutput, followUpPlan, guardReason, openPrevious, OUTSIDE_LINK_NOTE, type PrimaryExecutor, runTaskCheck, scopeFindings, settleCheck, startNote, taskCheckSha256, taskSha256,
} from '../src/task-check.js';
import {
  checkSchemas, ESTIMATE_CHECK_SCHEMA, ESTIMATE_FOLLOW_UP_SCHEMA, JIRA_SPLIT_REASON, MAX_POINTS_REASON, POINTS_INSTRUCTION, proposalFor, proposalId, proposalOf, proposalSource,
} from '../src/task-check-output.js';
import { Redactor } from '../src/redact.js';
import { resolveWorkspace, type Workspace } from '../src/registry.js';
import { resolveTaskCheckPolicy } from '../src/task-check-settings.js';
import { codexCheckPrompt } from '../src/task-check-codex.js';
import { stepsWithoutImplementer } from '../src/task-check-flow.js';
import { writeTask } from '../src/task-file.js';
import { act, fetchRaw } from './support/dashboard-client.js';
import {
  assertPathDenials, codexLog, codexScript, type Env, fakeCodex, git, holdOpen, newEnv, newRepo, probeLog, processEnv, putRules, reviewLog, reviewScript, runCli, serve, skillsSourceDir, stop, temp,
} from './support/harness.js';

const finding = (severity: CheckFinding['severity'], kind: CheckFinding['kind'] = 'decision', where = '## Behaviour'): CheckFinding =>
  ({ kind, severity, where, problem: `A ${severity} problem.`, expected: 'Say which.' });

const OUTPUT: CheckOutput = {
  paraphrase: 'The Task greets the reader in the README. It changes one line. It is accepted when the README says hello reader.',
  findings: [
    finding('nit', 'unclear', '## Title'),
    { kind: 'contradiction', severity: 'major', where: 'README.md:1', problem: 'The Task says the README is empty; it says hello.', expected: 'Describe the README as it is.' },
    finding('major', 'decision'),
  ],
  files: [{ path: 'README.md', action: 'modify' }],
  verdict: 'ready',
};

// The front matter line of a Task whose check is asked for no estimate.
const POINTS = 'points: 3\n';

function taskText(ticket: string, extra = '', body = 'Greet the reader in README.md.'): string {
  return `---\nticket: ${ticket}\ntitle: Greet the reader\nbase: main\n${extra}---\n\n# ${ticket}: Greet the reader\n\n${body}\n`;
}

function record(sha256: string, endedAt: string, output: CheckOutput | null = settleCheck('', OUTPUT)): CheckRecord {
  return {
    workspace: 'app', ticket: 'C-1', sha256, commit: 'c'.repeat(40), status: output === null ? 'failed' : 'checked', output, error: output === null ? 'The check ended with error_max_turns: limit' : null,
    model: 'fake-model', cost_usd: 0.01, started_at: endedAt, ended_at: endedAt,
  };
}

test('the schema: the paraphrase comes first, then findings, files and the verdict; draft-07 without $schema; the kinds and severities', () => {
  assert.equal(CHECK_SCHEMA.$schema, undefined);
  const properties = CHECK_SCHEMA.properties as Record<string, { items?: { properties?: Record<string, { enum?: string[] }> } }>;
  assert.deepEqual(Object.keys(properties), ['paraphrase', 'findings', 'files', 'verdict']);
  assert.deepEqual(CHECK_SCHEMA.required, ['paraphrase', 'findings', 'files', 'verdict']);
  const item = properties.findings!.items!.properties!;
  assert.deepEqual(Object.keys(item), ['kind', 'severity', 'where', 'problem', 'expected']);
  assert.deepEqual(item.kind!.enum, ['decision', 'contradiction', 'missing', 'overreach', 'unclear']);
  assert.deepEqual(item.severity!.enum, ['blocker', 'major', 'nit']);
  assert.deepEqual(properties.files!.items!.properties!.action!.enum, ['create', 'modify', 'delete']);
  assert.ok(checkOutput.safeParse(OUTPUT).success);
  // An empty paraphrase, an unknown kind and an extra key are refused.
  assert.ok(!checkOutput.safeParse({ ...OUTPUT, paraphrase: '' }).success);
  assert.ok(!checkOutput.safeParse({ ...OUTPUT, findings: [{ ...finding('nit'), kind: 'style' }] }).success);
  assert.ok(!checkOutput.safeParse({ ...OUTPUT, conversation: 'x' }).success);
});

test('the verdict rule: ready without a blocker or major, whatever the checker wrote; a contradiction is always a blocker', () => {
  assert.equal(checkVerdict([]), 'ready');
  assert.equal(checkVerdict([finding('nit'), finding('nit', 'overreach')]), 'ready');
  assert.equal(checkVerdict([finding('nit'), finding('major')]), 'not_ready');
  assert.equal(checkVerdict([finding('blocker')]), 'not_ready');
  // The checker wrote ready with a major and a contradiction it called a nit.
  const settled = settleCheck(taskText('C-1'), { ...OUTPUT, findings: [{ ...OUTPUT.findings[1]!, severity: 'nit' }], verdict: 'ready' });
  assert.deepEqual([settled.verdict, settled.findings[0]!.severity], ['not_ready', 'blocker']);
  // not_ready with nits only is ready.
  assert.equal(settleCheck(taskText('C-1'), { ...OUTPUT, findings: [finding('nit')], verdict: 'not_ready' }).verdict, 'ready');
  // The paraphrase stays first.
  assert.deepEqual(Object.keys(settled), ['paraphrase', 'findings', 'files', 'verdict']);
});

test('the files against scope: an expected file outside it is missing (major), a scope entry no file needs is overreach (nit), once each', () => {
  const task = taskText('C-1', 'scope: [README.md, docs/**, src/old.ts]\nmay_touch: [package.json]\n');
  const files: CheckOutput['files'] = [
    { path: 'README.md', action: 'modify' }, { path: 'docs/a.md', action: 'create' }, { path: 'package.json', action: 'modify' }, { path: 'src/new.ts', action: 'create' },
  ];
  const found = scopeFindings(task, files);
  assert.deepEqual(found.map((item) => [item.kind, item.severity, item.where]), [['missing', 'major', 'scope:'], ['overreach', 'nit', 'scope:']]);
  assert.match(found[0]!.problem, /src\/new\.ts \(create\)/);
  assert.match(found[1]!.problem, /src\/old\.ts/);
  // The checker named them already: not repeated.
  assert.deepEqual(scopeFindings(task, files, [{ ...finding('major', 'missing'), problem: 'src/new.ts is needed' }, { ...finding('nit', 'overreach'), where: 'scope: src/old.ts' }]), []);
  // No scope: nothing compared.
  assert.deepEqual(scopeFindings(taskText('C-1'), files), []);
  assert.equal(settleCheck(task, { ...OUTPUT, findings: [], files }).verdict, 'not_ready');
});

test('settleCheck (SF-220): with the norm, a change Task over it gets the size finding after the scope findings; without the norm, or within it, the output is unchanged', () => {
  const task = taskText('C-1', 'scope: [README.md]\n');
  const files: CheckOutput['files'] = [{ path: 'README.md', action: 'modify' }, { path: 'src/a.ts', action: 'create' }];
  const output = { ...OUTPUT, findings: [finding('nit', 'unclear')], files };
  const over = settleCheck(task, output, 1);
  assert.deepEqual(over.findings.map((item) => [item.kind, item.severity, item.where]), [['unclear', 'nit', '## Behaviour'], ['missing', 'major', 'scope:'], ['overreach', 'major', 'slice norm']]);
  assert.equal(over.findings[2]!.problem, '2 files are expected; the norm of a change slice is 1.');
  assert.deepEqual(settleCheck(task, output, 2), settleCheck(task, output));
  assert.deepEqual(settleCheck(task, output).findings.map((item) => item.where), ['## Behaviour', 'scope:']);
  // The size finding alone makes a Task not ready; a mechanical one stays ready.
  const ready = { ...OUTPUT, findings: [], files };
  assert.equal(settleCheck(taskText('C-1'), ready, 1).verdict, 'not_ready');
  assert.equal(settleCheck(taskText('C-1', 'kind: mechanical\n'), ready, 1).verdict, 'ready');
});

test('the prompt holds the instructions and the Task file, nothing else', () => {
  const task = taskText('C-1', '', 'Greet the reader.\n\n## Fix 1\n\nReview by Claude: x');
  const prompt = checkPrompt('C-1', task);
  assert.ok(prompt.endsWith(`<task_file path=".software-factory/C-1.md">\n${task.trimEnd()}\n</task_file>`));
  assert.equal(prompt.split('<task_file').length, 2);
  for (const word of ['paraphrase', 'Zero-Decision Rule', 'contradiction', 'path:line', 'overreach', 'scope:', 'not_ready']) {
    assert.ok(prompt.includes(word), word);
  }
  // A change without code has its check too, and the repository's texts count like its code.
  assert.ok(prompt.includes('the Task must have a test plan (for a change without code: how the result is checked) and acceptance criteria;'));
  assert.ok(prompt.includes('- Codebase: check every claim of the Task about the repository (files, functions, behaviour, settings, texts) against it. A claim the repository contradicts is a `contradiction`, always a blocker,'));
  // The factory adds the size finding itself (src/slices.ts), from a norm that the checker does not see.
  assert.ok(prompt.includes('make no finding about the size of the change.'));
  // The paraphrase is asked first.
  assert.ok(prompt.indexOf('write paraphrase') < prompt.indexOf('Readiness, the Zero-Decision Rule'));
  for (const absent of ['<report>', '<patch>', '<settled_findings>', 'ledger', 'conversation', 'ChatGPT', '<rules>']) {
    assert.ok(!prompt.includes(absent), absent);
  }
  // SF-059: the coding rules, when there are some, right before the Task file; none: as before.
  assert.equal(checkPrompt('C-1', task, ''), prompt);
  const withRules = checkPrompt('C-1', task, '<rules>\nR\n</rules>');
  assert.equal(withRules, prompt.replace('\n<task_file', '\n<rules>\nR\n</rules>\n\n<task_file'));
  // The decision documents: none listed, the prompt as before, byte for byte; some, their
  // instructions and block right after the other instructions.
  assert.equal(checkPrompt('C-1', task, '', '', { docs: [], left_out: 0 }), prompt);
  assert.ok(!prompt.includes('decision document') && !prompt.includes('<decision_documents>'));
  const list = { docs: [{ path: 'GLOSSARY.md', bytes: 4100 }, { path: 'docs/adr/0001-example.md', bytes: 2100 }], left_out: 12 };
  const withDocs = checkPrompt('C-1', task, '<rules>\nR\n</rules>', '', list);
  const verdictLine = 'whatever you write.\n';
  assert.equal(withDocs, withRules.replace(verdictLine, `${verdictLine}${DECISION_CHECK_LINES.join('\n')}\n`
    + '<decision_documents>\nGLOSSARY.md (4100 bytes)\ndocs/adr/0001-example.md (2100 bytes)\n(12 more are not listed)\n</decision_documents>\n'));
  assert.ok(withDocs.indexOf('</decision_documents>') < withDocs.indexOf('<rules>'));
});

test('a contradiction with a decision document parses, is always a blocker and makes the Task not ready', () => {
  const conflict = { kind: 'contradiction' as const, severity: 'major' as const, where: 'GLOSSARY.md#Reader', problem: 'The Task names the reader a visitor; GLOSSARY.md says "A reader is a signed-in user."', expected: 'Call them readers.' };
  const output = checkOutput.parse({ ...OUTPUT, findings: [conflict], verdict: 'ready' });
  const settled = settleCheck(taskText('C-1'), output);
  assert.deepEqual(settled.findings, [{ ...conflict, severity: 'blocker' }]);
  assert.equal(settled.verdict, 'not_ready');
});

test('the session is the review\'s, read-only, and may not read the .software-factory folder, the state or the config', () => {
  const deny = checkDeniedRules('/srv/app', '/home/u/.local/state/software-factory', '/home/u/.config/software-factory');
  assert.deepEqual(deny, ['Read(//srv/app/.software-factory/**)', 'Read(//home/u/.local/state/software-factory/**)', 'Read(//home/u/.config/software-factory/**)']);
  assert.deepEqual(checkDeniedRules('/srv/a (b)', '/s', '/c')[0], 'Read(//srv/a \\(b\\)/.software-factory/**)');
  const options = readOnlySessionOptions({ cwd: '/srv/app', claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 30 }, new AbortController(), CHECK_SCHEMA, deny);
  assert.deepEqual(options.tools, ['Read', 'Grep', 'Glob']);
  assert.deepEqual(options.disallowedTools, [...REVIEW_DENIED_TOOLS, ...deny]);
  assert.deepEqual(options.settingSources, ['project']);
  assert.deepEqual(options.outputFormat, { type: 'json_schema', schema: CHECK_SCHEMA });
  assert.equal(options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  // No effort given, no effort key (SF-320).
  assert.ok(!('effort' in options));
});

test('one check per ticket: a second start while the first is still being set up is check_running, and the reservation goes when the setup fails', async () => {
  let release!: (workspace: { name: string; readCheckout: string; workCheckout: string }) => void;
  const gate = new Promise<{ name: string; readCheckout: string; workCheckout: string }>((resolve) => (release = resolve));
  const repo = join(temp, 'concurrent-start');
  await mkdir(join(repo, '.software-factory'), { recursive: true });
  await writeFile(join(repo, '.software-factory', 'C-9.md'), '---\nticket: C-9\ntitle: Draft\nbase: main\n---\n\n## Status: waiting for the Context owner\n');
  const checks = new TaskChecks({
    resolve: () => gate, claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152,
    stateDir: join(temp, 'concurrent-state'), configDir: join(temp, 'concurrent-config'), worktreeRoot: join(temp, 'concurrent-worktrees'),
  });
  const first = checks.start('app', 'C-9');
  const second = checks.start('app', 'C-9');
  await assert.rejects(second, (error: { code?: string }) => error.code === 'check_running');
  assert.equal(checks.isRunning('app', 'C-9'), true);
  release({ name: 'app', readCheckout: repo, workCheckout: repo });
  await assert.rejects(first, (error: { code?: string }) => error.code === 'task_draft');
  assert.equal(checks.isRunning('app', 'C-9'), false);
  await assert.rejects(checks.start('app', 'C-9'), (error: { code?: string }) => error.code === 'task_draft');
});

test('storage by the Task file\'s sha256: the file name, the last check, stale against the current Task file, and the Start note', async () => {
  const store = new CheckStore(join(temp, 'check-store'));
  const one = taskSha256(taskText('C-1'));
  const two = taskSha256(taskText('C-1', '', 'Greet the reader twice.'));
  assert.equal(store.path('app', 'C-1', one), join(temp, 'check-store', 'checks', 'app', 'C-1', `${one.slice(0, 16)}.json`));
  await store.write(record(one, '2026-11-05T10:00:00.000Z'));
  await store.write(record(two, '2026-11-05T11:00:00.000Z', null));
  assert.deepEqual(await readdir(join(temp, 'check-store', 'checks', 'app', 'C-1')), [`${one.slice(0, 16)}.json`, `${two.slice(0, 16)}.json`].sort());
  assert.equal((await store.read('app', 'C-1', one))?.status, 'checked');
  assert.equal(await store.read('app', 'C-1', taskSha256('other')), undefined);
  assert.equal((await store.last('app', 'C-1'))?.sha256, two);
  assert.equal(await store.last('app', 'C-9'), undefined);

  // The summary and its note: not checked, stale, failed, not ready, ready.
  assert.deepEqual(checkSummary(undefined, one), { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked' });
  const ok = record(one, '2026-11-05T10:00:00.000Z');
  assert.equal(checkSummary(ok, two).start_note, 'stale');
  assert.equal(checkSummary(ok, undefined).stale, true);
  assert.deepEqual(checkSummary(ok, one), { state: 'not_ready', check_reason: null, stale: false, running: false, blockers: 1, majors: 1, nits: 1, ended_at: ok.ended_at, start_note: 'not ready: 1 blocker, 1 major' });
  assert.equal(checkSummary(record(two, 'x', null), two).start_note, 'check failed');
  assert.equal(checkSummary(record(one, 'x', settleCheck('', { ...OUTPUT, findings: [finding('nit')] })), one).start_note, null);
  assert.equal(startNote({ state: 'ready', stale: true, blockers: 0, majors: 0 }), 'stale');
});

test('CheckStore.records (SF-130): every stored check of the ticket, all versions, failed ones included, in the order they ended', async () => {
  const store = new CheckStore(join(temp, 'check-records'));
  const one = taskSha256(taskText('C-1'));
  const two = taskSha256(taskText('C-1', '', 'Twice.'));
  const three = taskSha256(taskText('C-1', '', 'Thrice.'));
  await store.write(record(two, '2026-11-05T11:00:00.000Z', null));
  await store.write(record(one, '2026-11-05T10:00:00.000Z'));
  await store.write(record(three, '2026-11-05T12:00:00.000Z'));
  // A file that cannot be read is left out.
  await writeFile(join(temp, 'check-records', 'checks', 'app', 'C-1', `${'f'.repeat(16)}.json`), 'not json');
  assert.deepEqual((await store.records('app', 'C-1')).map((item) => [item.sha256, item.status]), [[one, 'checked'], [two, 'failed'], [three, 'checked']]);
  assert.deepEqual(await store.records('app', 'C-9'), []);
});

test('TaskChecks.summary (SF-130): a Task that needs no check and has none of its current version is not_needed with the reason and no Start note; a record of it counts', async () => {
  const repo = join(temp, 'summary-not-needed');
  await mkdir(join(repo, '.software-factory'), { recursive: true });
  const small = taskText('C-1', 'scope: [README.md]\n');
  await writeFile(join(repo, '.software-factory', 'C-1.md'), small);
  await writeFile(join(repo, '.software-factory', 'C-2.md'), taskText('C-2'));
  const checks = new TaskChecks({
    resolve: async () => ({ name: 'app', readCheckout: repo, workCheckout: repo }), claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152,
    stateDir: join(repo, 'state'), configDir: join(repo, 'config'), worktreeRoot: join(repo, 'worktrees'),
  });
  const words = small.split(/\s+/).filter((word) => word !== '').length;
  assert.deepEqual(await checks.summary('app', 'C-1'), {
    state: 'not_needed', check_reason: `small: 1 scope entries, ${words} words`, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: null,
  });
  assert.equal((await checks.view('app', 'C-1')).check_reason, `small: 1 scope entries, ${words} words`);
  // A large one (no scope) is not checked.
  assert.deepEqual([(await checks.summary('app', 'C-2')).state, (await checks.summary('app', 'C-2')).start_note], ['none', 'not checked']);
  // A stale record of an earlier version: still not needed.
  await checks.store.write(record(taskSha256('earlier'), '2026-11-05T10:00:00.000Z'));
  assert.equal((await checks.summary('app', 'C-1')).state, 'not_needed');
  // A manual Check's record of the current version counts as today.
  await checks.store.write(record(taskSha256(small), '2026-11-05T11:00:00.000Z'));
  assert.deepEqual([(await checks.summary('app', 'C-1')).state, (await checks.summary('app', 'C-1')).check_reason], ['not_ready', null]);
});

// A workspace with a Task file; the check's record directory.
async function checkEnv(name: string, ticket: string, content: string, envOverrides: Record<string, string> = {}): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name, { SF_REVIEW_MODEL: 'fake-checker', SF_TASK_CHECK_MAX_TURNS: '9', ...envOverrides });
  const repo = await newRepo(env, `${name}-repo`, false);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, content, new JobStore(env.state));
  return { env, repo };
}

const option = (argv: string[], name: string): string | undefined => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

test('SF_REVIEW_EFFORT=xhigh (SF-320): sf check-task runs the check session at effort xhigh', async () => {
  const { env } = await checkEnv('check-effort', 'C-2', taskText('C-2', POINTS), { SF_REVIEW_EFFORT: 'xhigh' });
  await reviewScript(env, [{ output: OUTPUT }]);
  const run = await runCli(env, ['check-task', 'app', 'C-2']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.equal(option(entry!.argv, 'effort'), 'xhigh');
});

test('the guard: Read, Grep and Glob stay inside the check\'s worktree, symlinks resolved; no other tool, no climbing pattern', async () => {
  const root = await realpath(join(temp));
  const repo = join(root, 'guard-root');
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(join(repo, 'src', 'a.ts'), 'x');
  await mkdir(join(root, 'guard-outside'), { recursive: true });
  await symlink(join(root, 'guard-outside'), join(repo, 'out'));
  const allowed = [
    ['Read', { file_path: 'src/a.ts' }], ['Read', { file_path: join(repo, 'src', 'a.ts') }], ['Read', { file_path: 'src/new.ts' }],
    ['Grep', { pattern: 'secret' }], ['Grep', { pattern: 'x', path: 'src', glob: '*.ts' }], ['Glob', { pattern: '**/*.md' }],
    ['Glob', { pattern: 'src/**/*.ts', path: repo }], ['Glob', { pattern: `${repo}/src/*.ts` }],
    // Brace alternatives, each inside: still usable.
    ['Glob', { pattern: '**/*.{ts,md}' }], ['Glob', { pattern: '{src,test}/**/*.ts' }], ['Glob', { pattern: `{${repo}/src/*.ts,README.md}` }],
    ['Glob', { pattern: 'src/{a,{b,c}}.ts' }], ['Grep', { pattern: 'x', glob: '*.{ts,js}' }],
  ] as const;
  for (const [tool, input] of allowed) {
    assert.equal(await guardReason(repo, tool, input), undefined, `${tool} ${JSON.stringify(input)}`);
  }
  const refused = [
    ['Read', { file_path: '/etc/passwd' }], ['Read', { file_path: '../guard-outside/x' }], ['Read', { file_path: 'out/x' }], ['Read', {}],
    ['Read', { file_path: '.software-factory/C-1.md' }], ['Grep', { pattern: 'secret', path: '/' }], ['Grep', { pattern: 'x', path: 'out' }],
    ['Grep', { pattern: 'x', glob: '../**' }], ['Grep', { pattern: 'x', path: '.software-factory' }], ['Glob', { pattern: '**', path: root }],
    ['Glob', { pattern: '../**/*.md' }], ['Glob', { pattern: `${root}/**/*.md` }], ['Glob', { pattern: '/**' }], ['Glob', { pattern: 'out/**' }],
    ['Bash', { command: 'cat /etc/passwd' }], ['Write', { file_path: 'a' }], ['Read', 'not an object'],
    // Values Claude Code trims or expands, and a path under another key, are refused too.
    ['Grep', { pattern: 'x', path: '~' }], ['Grep', { pattern: 'x', path: '~/.claude' }], ['Glob', { pattern: '**', path: ' /' }],
    ['Glob', { pattern: '~/**' }], ['Read', { file_path: '~root/x' }], ['Grep', { pattern: 'x', path: 'src ' }], ['Grep', { pattern: 'x', file_path: '/' }],
    ['Glob', { pattern: '*', notebook_path: '/etc' }], ['Grep', { pattern: 'x', path: 7 }],
    // A brace alternative outside, at any depth, or one the guard cannot expand, refuses the call.
    ['Glob', { pattern: `{${root}/guard-outside/**,README.md}` }], ['Glob', { pattern: '{/etc/*,*.md}' }], ['Glob', { pattern: '{a,{b,/etc/c}}' }],
    ['Glob', { pattern: '{..,src}/**' }], ['Glob', { pattern: '{~/x,a}' }], ['Glob', { pattern: '{src,out}/**' }], ['Glob', { pattern: '{src/**' }],
    ['Glob', { pattern: 'src}/**' }], ['Glob', { pattern: '\\{/etc,a}' }], ['Glob', { pattern: `{${'a,'.repeat(70)}b}` }],
    ['Grep', { pattern: 'x', glob: '{/etc/*,*.ts}' }], ['Grep', { pattern: 'x', glob: '{../*,*.ts}' }],
    // Patterns too long or with too many brace groups to expand safely (they overflowed the stack).
    ['Glob', { pattern: `/etc/*${'{,}'.repeat(7000)}` }], ['Grep', { pattern: 'x', path: '/', glob: `*${'{,}'.repeat(7000)}` }],
    ['Glob', { pattern: `*${'{a}'.repeat(17)}` }], ['Glob', { pattern: `src/${'a'.repeat(5000)}` }], ['Read', { file_path: `src/${'a'.repeat(5000)}` }],
    ['Glob', { pattern: '@(/etc/*|*.md)' }], ['Glob', { pattern: '!(src)/**' }], ['Glob', { pattern: '+(a|b)' }], ['Grep', { pattern: 'x', glob: '*(a|/etc)' }],
  ] as const;
  for (const [tool, input] of refused) {
    assert.match(await guardReason(repo, tool, input) ?? 'allowed', /^The Task check /, `${tool} ${JSON.stringify(input)}`);
  }
});

test('the guard lets the SDK\'s StructuredOutput through, by its exact name only; any other tool keeps its rules', async () => {
  const root = await realpath(temp);
  const repo = join(root, 'guard-answer');
  await mkdir(repo, { recursive: true });
  // The answer, whatever it holds: it is not a file access.
  for (const input of [OUTPUT, {}, { paraphrase: 'x', file_path: '/etc/passwd', path: '~', pattern: '../**' }, 'not an object', null]) {
    assert.equal(await guardReason(repo, 'StructuredOutput', input), undefined, JSON.stringify(input));
  }
  // Names like it are other tools, refused.
  for (const tool of ['structuredoutput', 'StructuredOutput ', ' StructuredOutput', 'StructuredOutputs', 'StructuredOutput*', 'mcp__x__StructuredOutput', 'Structured', 'Frobnicate']) {
    assert.match(await guardReason(repo, tool, OUTPUT) ?? 'allowed', /^The Task check reads the repository with Read, Grep and Glob only/, tool);
  }
  // Read, Grep and Glob outside the root are still refused.
  for (const [tool, input] of [['Read', { file_path: '/etc/passwd' }], ['Grep', { pattern: 'x', path: root }], ['Glob', { pattern: `${root}/**` }]] as const) {
    assert.match(await guardReason(repo, tool, input) ?? 'allowed', /^The Task check may read only the repository checkout /, `${tool} ${JSON.stringify(input)}`);
  }
});

test('the links out of the check\'s worktree are cut, the links inside it kept', async () => {
  const root = await realpath(temp);
  const tree = join(root, 'links-root');
  await mkdir(join(tree, 'src', 'deep'), { recursive: true });
  await writeFile(join(tree, 'src', 'a.ts'), 'x');
  await symlink(join(tree, 'src', 'a.ts'), join(tree, 'inside-abs'));
  await symlink('src', join(tree, 'inside-rel'));
  await symlink(root, join(tree, 'src', 'deep', 'outside-dir'));
  await symlink('../../../../etc/passwd', join(tree, 'src', 'deep', 'outside-rel'));
  await symlink('missing', join(tree, 'dangling'));
  assert.deepEqual((await cutOutsideLinks(tree)).sort(), ['dangling', 'src/deep/outside-dir', 'src/deep/outside-rel']);
  assert.equal(await readFile(join(tree, 'src', 'deep', 'outside-dir'), 'utf8'), OUTSIDE_LINK_NOTE);
  assert.equal(await readFile(join(tree, 'inside-abs'), 'utf8'), 'x');
  assert.deepEqual(await readdir(join(tree, 'inside-rel')), ['a.ts', 'deep']);
});

test('sf check-task: the read-only session in the work checkout, its prompt the Task file only, the paraphrase first in the output, stored by sha', async () => {
  const content = taskText('C-2', POINTS);
  const { env, repo } = await checkEnv('check-cli', 'C-2', content);
  // What the Context owner's side and the jobs keep, which the checker never gets: the user's request and a ledger.
  await mkdir(join(env.state, 'requests', 'app'), { recursive: true });
  await writeFile(join(env.state, 'requests', 'app', 'C-2.md'), 'the secret request words');
  await mkdir(join(env.state, 'jobs', 'app', 'C-2'), { recursive: true });
  await writeFile(join(env.state, 'jobs', 'app', 'C-2', 'ledger.json'), '[{"id":"R1","problem":"ledger words"}]');
  await reviewScript(env, [{ output: OUTPUT }]);

  const run = await runCli(env, ['check-task', 'app', 'C-2']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  // A worktree of its own at the base, removed afterwards; the checkout has no other worktree.
  assert.notEqual(entry!.cwd, repo);
  assert.equal(basename(entry!.cwd), 'repo');
  assert.equal(existsSync(entry!.cwd), false);
  // Under the Task checks' parent directory (SF-100): <tmp>/sf-task-checks-<uid>/check-*/repo, 0700.
  assert.match(basename(dirname(entry!.cwd)), /^check-/);
  const parent = dirname(dirname(entry!.cwd));
  assert.equal(basename(parent), `sf-task-checks-${process.getuid!()}`);
  assert.equal((await stat(parent)).mode & 0o777, 0o700);
  assert.equal(existsSync(dirname(entry!.cwd)), false);
  assert.deepEqual(git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')), [`worktree ${repo}`]);
  assert.equal(entry!.prompt, checkPrompt('C-2', content));
  assert.ok(!entry!.prompt.includes('secret request words') && !entry!.prompt.includes('ledger words'));
  assert.equal(option(entry!.argv, 'tools'), 'Read,Grep,Glob');
  // The path denials (SF-100) on top of checkDeniedRules, but the Task checks' parent it runs in.
  const extra = assertPathDenials(entry!.argv, env, entry!.cwd, [...REVIEW_DENIED_TOOLS, ...checkDeniedRules(repo, env.state, env.config)]);
  // The state directory whole (SF-336), not its entries.
  assert.ok(extra.includes(`Read(/${env.state})`) && extra.includes(`Read(/${env.state}/**)`), extra.join(', '));
  assert.ok(!extra.some((rule) => rule.includes(`${env.state}/`) && !rule.endsWith(`${env.state}/**)`)), extra.join(', '));
  assert.ok(!extra.some((rule) => rule.includes('sf-task-checks-')), extra.join(', '));
  assert.deepEqual(JSON.parse(option(entry!.argv, 'json-schema')!), CHECK_SCHEMA);
  assert.deepEqual([option(entry!.argv, 'max-turns'), option(entry!.argv, 'model'), option(entry!.argv, 'setting-sources')], ['9', 'fake-checker', 'project']);
  // SF_REVIEW_EFFORT unset: high (SF-320).
  assert.equal(option(entry!.argv, 'effort'), 'high');

  // The output: the paraphrase, then the findings by severity, the files, the verdict.
  const out = run.stdout;
  const at = (text: string): number => {
    const index = out.indexOf(text);
    assert.ok(index >= 0, `${text} not in:\n${out}`);
    return index;
  };
  assert.ok(at('Paraphrase:') < at('Findings:') && at('Findings:') < at('  blocker (1):') && at('  blocker (1):') < at('  major (1):') && at('  major (1):') < at('  nit (1):'));
  assert.ok(at('[contradiction] README.md:1') < at('  major (1):'));
  assert.ok(at('Files:\n  modify README.md') < at('Verdict: not ready (1 blocker, 1 major, 1 nit)'));
  const sha = taskSha256(content);
  const path = join(env.state, 'checks', 'app', 'C-2', `${sha.slice(0, 16)}.json`);
  assert.ok(out.includes(`stored: ${path}`));
  const stored = JSON.parse(await readFile(path, 'utf8')) as CheckRecord;
  assert.deepEqual([stored.status, stored.sha256, stored.commit, stored.model, stored.cost_usd, stored.output?.verdict], ['checked', sha, git(repo, 'rev-parse', 'main').trim(), 'fake-model', 0.0456, 'not_ready']);
  assert.deepEqual(Object.keys(stored.output!), ['paraphrase', 'findings', 'files', 'verdict']);
  assert.ok(stored.started_at <= stored.ended_at);
  // Never in the work checkout.
  assert.deepEqual((await readdir(join(repo, '.software-factory'))).sort(), ['C-2.md']);
  // Usage and refusals.
  assert.equal((await runCli(env, ['check-task', 'app'])).code, 2);
  assert.match((await runCli(env, ['check-task', 'app', 'C-404'])).stderr, /does not exist/);
});

test('sf check-task with coding rules (SF-059): the prompt gives the <rules> block read at the commit of the check\'s checkout', async () => {
  const content = taskText('C-9', POINTS);
  const { env, repo } = await checkEnv('check-rules', 'C-9', content);
  const block = await putRules(env, repo);
  // Not committed: not at the base the check reads.
  await writeFile(join(repo, 'AGENTS.md'), 'Uncommitted rules.\n');
  await reviewScript(env, [{ output: OUTPUT }]);
  const run = await runCli(env, ['check-task', 'app', 'C-9']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.equal(entry!.prompt, checkPrompt('C-9', content, block));
  assert.ok(!entry!.prompt.includes('Uncommitted rules.'));
});

test('sf check-task is not refused by the rules budget: its prompt gives what fits and names the file left out', async () => {
  const { env, repo } = await checkEnv('check-rules-budget', 'C-13', taskText('C-13', POINTS), { SF_RULES_MAX_BYTES: '100' });
  // AGENTS.md 52 bytes, docs/style.md 30, rules/app.md 24: docs/style.md is left out at 100.
  await putRules(env, repo);
  await reviewScript(env, [{ output: OUTPUT }]);
  const run = await runCli(env, ['check-task', 'app', 'C-13']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.ok(entry!.prompt.includes('\n\nNot included, read them if relevant: docs/style.md\n</rules>'));
  assert.ok(!entry!.prompt.includes('Name things plainly.'));
});

test('sf check-task and an automatic check take Claude\'s turns and the budget of rule files from the workspace\'s workflow file, over both settings of the environment; a new number in the file counts from the next check', async () => {
  const { env, repo } = await checkEnv('check-file-numbers', 'C-14', taskText('C-14', POINTS), { SF_RULES_MAX_BYTES: '200' });
  // The rule files need 106 bytes: at 100, docs/style.md (30) is left out; the setting would give them all.
  await putRules(env, repo);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  const numbers = (bytes: number, turns: number): Promise<void> =>
    writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nplanning:\n  rules_max_bytes: ${bytes}\n  task_check:\n    claude:\n      max_turns: ${turns}\n`);
  const seen = async (): Promise<[string | undefined, boolean, boolean]> => {
    const { argv, prompt } = (await reviewLog(env)).at(-1)!;
    return [option(argv, 'max-turns'), prompt.includes('Name things plainly.'), prompt.includes('\n\nNot included, read them if relevant: docs/style.md\n</rules>')];
  };
  await numbers(100, 100);
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }, { output: OUTPUT }]);
  const run = await runCli(env, ['check-task', 'app', 'C-14']);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(await seen(), ['100', false, true]);

  // The automatic check of one TaskChecks, as sf serve holds it, before and after a change of the file.
  const checks = new TaskChecks({ ...checkSettings(loadConfig(processEnv(env)), env.config), followUp: false, resolve: async () => ({ name: 'app', readCheckout: repo, workCheckout: repo }) });
  const auto = async (): Promise<string | undefined> => (await asEnv(env, async () => (await checks.startAuto('app', 'C-14', new AbortController().signal)).ended))?.status;
  assert.equal(await auto(), 'checked');
  assert.deepEqual(await seen(), ['100', false, true]);
  await numbers(106, 7);
  assert.equal(await auto(), 'checked');
  assert.deepEqual(await seen(), ['7', true, false]);
});

// ---------- A Task whose workflow has no Implementer ----------

// The workspace's own workflow: a step, one with a condition and a disabled one.
const quickLook = (first = 'code-review', off = 'tdd'): string => ['schema_version: 1', 'id: quick-look', 'flow:', '  id: readers', '  kind: sequential', '  children:',
  `    - {id: first, action: skill, skills: [${first}]}`,
  '    - {id: second, action: skill, skills: [tdd], when: {result: first, status: fail}}',
  `    - {id: off, action: skill, skills: [${off}], optional: true, enabled: false}`, ''].join('\n');
const putWorkflow = async (env: Env, text: string): Promise<void> => {
  await mkdir(join(env.config, 'workflows', 'app'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app', 'quick-look.yaml'), text);
};
const putSettings = async (env: Env, ...lines: string[]): Promise<void> => {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), ['schema_version: 1', ...lines, ''].join('\n'));
};
const LOOK = 'workflow: quick-look\n';
const LOOK_BODY = '## Goal\n\nKnow whether README.md greets the reader.\n\n## Outcome\n\nThe first step says yes or no, with the line.';

const NO_IMPLEMENTER = 'No Implementer works on this Task, and no file of the repository changes. Its workflow has these steps alone, in this order; a condition can leave one out, and an edge after a pass or a fail can lead to another one. Each session reads the whole Task file, and a command gets nothing of it. Each session, in its prompt, and each command, in the variable SF_STEP_RESULTS, gets the latest result of every step before it, at most 64 KB together: the newest steps take the room first, a text without room is missing, and so are the oldest steps when not even their status has room. Each session and each command also finds the files that the earlier steps left, as $SF_FILES/<step>/<path>. A step that names files writes them under $SF_OUT, a folder outside the repository. Where the lines of this prompt speak of the Implementer, these steps are meant. The list gives the names of a session\'s skills and not their texts, and it gives the text of a command: what a step looks at or gives is a gap only when neither the goal nor the outcome tells it. `missing` is here what the goal or the outcome needs and the Task does not say, never a file, a test or an acceptance criterion; this replaces every other definition of `missing` that you get, in a list of the kinds and in the schema of the answer.';
const LOOK_STEPS = ['- first: a read-only session with the skills code-review', '- second: a read-only session with the skills tdd; it runs only when {"result":"first","status":"fail"}'];

// The prompt that the same Task would get with an Implementer, with all that is different without one.
function outcomePrompt(withCode: string, steps: readonly string[] = LOOK_STEPS): string {
  const lines = withCode.split('\n');
  const replaced = (start: string, change: (line: string) => string): void => {
    const index = lines.findIndex((line) => line.startsWith(start));
    assert.ok(index > 0, start);
    lines[index] = change(lines[index]!);
  };
  replaced('- First, before you look', (line) => line.replace('the goal, the change and how it is accepted.', 'the goal, what the steps do for it and how one sees the outcome.'));
  replaced('- Readiness, ', () => '- Readiness, the Zero-Decision Rule: the Task says its goal and its outcome: how a person sees from the answers of the steps that the goal is reached. A choice that a step would have to guess is a `decision`.');
  replaced('- files: ', () => '- files: an empty list, because no file of the repository changes.');
  lines.splice(2, 0, NO_IMPLEMENTER, ...steps);
  return lines.join('\n');
}

test('the plan check\'s list of the enabled steps says of a step with skills which files it writes, then of a judge that it fails when it asks for a change, then its condition; only a step without files is read-only', async () => {
  const env = await newEnv('check-judge-line');
  const previous = process.env.SF_SKILLS_DIR;
  process.env.SF_SKILLS_DIR = skillsSourceDir();
  try {
    for (const [keys, line] of [
      ['findings: fail', 'second: a read-only session with the skills tdd; it fails when it asks for a change; it runs only when {"result":"first","status":"fail"}'],
      ['files: [report.md, art/cover.png]', 'second: a session with the skills tdd; it writes report.md, art/cover.png; it runs only when {"result":"first","status":"fail"}'],
      ['files: [report.md, art/cover.png], findings: fail', 'second: a session with the skills tdd; it writes report.md, art/cover.png; it fails when it asks for a change; it runs only when {"result":"first","status":"fail"}'],
    ] as const) {
      await putWorkflow(env, quickLook().replace('skills: [tdd], when:', `skills: [tdd], ${keys}, when:`));
      assert.deepEqual(await stepsWithoutImplementer('app', taskText('C-15', LOOK, LOOK_BODY), env.config, new Redactor({ cwd: env.home })), {
        steps: ['first: a read-only session with the skills code-review', line],
      });
    }
  } finally {
    if (previous === undefined) {
      delete process.env.SF_SKILLS_DIR;
    } else {
      process.env.SF_SKILLS_DIR = previous;
    }
  }
});

test('a Task whose workflow has no Implementer: the prompt names the enabled steps and asks for the goal and the outcome, every other line as for a Task with code; a Task of the same workspace with the usual workflow keeps its prompt', async () => {
  const content = taskText('C-15', `${LOOK}overrides: first:skills=tdd+code-review\n${POINTS}`, LOOK_BODY);
  const { env, repo } = await checkEnv('check-steps', 'C-15', content);
  await putWorkflow(env, quickLook().replace('skills: [code-review]', 'skills: [code-review], findings: fail'));
  await reviewScript(env, [{ output: { ...OUTPUT, findings: [], files: [] } }, { output: OUTPUT }]);
  const run = await runCli(env, ['check-task', 'app', 'C-15']);
  assert.equal(run.code, 0, run.stdout);
  assert.equal((await reviewLog(env)).at(-1)!.prompt, outcomePrompt(checkPrompt('C-15', content), ['- first: a read-only session with the skills tdd, code-review; it fails when it asks for a change', LOOK_STEPS[1]!]));
  assert.ok(run.stdout.includes('Files:\n  none') && run.stdout.includes('Verdict: ready (0 blocker, 0 major, 0 nit)'), run.stdout);

  // A skill that a step of a workflow with an Implementer lacks is told by the start.
  await putSettings(env, 'extends: classic', 'steps: {implement: {skills: [absent]}}');
  const usual = taskText('C-16', POINTS);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-16', usual, new JobStore(env.state));
  assert.equal((await runCli(env, ['check-task', 'app', 'C-16'])).code, 0);
  assert.equal((await reviewLog(env)).at(-1)!.prompt, checkPrompt('C-16', usual));
});

test('a Task without workflow: in a workspace whose settings extend a workflow without an Implementer gets the prompt about the outcome', async () => {
  const content = taskText('C-17', POINTS, LOOK_BODY);
  const { env } = await checkEnv('check-steps-inherited', 'C-17', content);
  await putWorkflow(env, quickLook());
  await putSettings(env, 'extends: quick-look', 'steps: {first: {skills: [grilling]}}');
  await reviewScript(env, [{ output: { ...OUTPUT, files: [] } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-17']);
  assert.equal(run.code, 0, run.stdout);
  assert.equal((await reviewLog(env)).at(-1)!.prompt, outcomePrompt(checkPrompt('C-17', content), ['- first: a read-only session with the skills grilling', LOOK_STEPS[1]!]));
});

test('a command or a question in such a workflow: the prompt has its text, without a token and at most 200 characters of it, and its condition', async () => {
  const content = taskText('C-30', `${LOOK}${POINTS}`, LOOK_BODY);
  const { env } = await checkEnv('check-steps-command', 'C-30', content);
  const far = `echo ${'far '.repeat(60)}`;
  // The cut at 200 characters goes through the token.
  const late = `echo ${'x'.repeat(180)} API_TOKEN=abc123def456 ./late.sh`;
  await putWorkflow(env, `${quickLook()}    - {id: go, action: ask, text: "Is API_TOKEN=\\"abc123\\n abc124\\"   good?\\nDo we fly?"}
    - {id: signs, action: ask, text: "${'🌤'.repeat(201)}?"}
    - {id: launch, action: run, shell: "API_TOKEN=abc123 ./launch.sh   --count 3\\nwait", files: [route.txt, art/cover.png]}
    - {id: land, action: run, shell: "${far}", files: [out.txt], when: {result: launch, status: pass}}
    - {id: late, action: run, shell: "${late}"}
`);
  await reviewScript(env, [{ output: { ...OUTPUT, files: [] } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-30']);
  assert.equal(run.code, 0, run.stdout);
  const { prompt } = (await reviewLog(env)).at(-1)!;
  assert.equal(prompt, outcomePrompt(checkPrompt('C-30', content), [...LOOK_STEPS,
    '- go: the question "Is API_TOKEN=[redacted]   good? Do we fly?", which a person answers with Yes or No',
    `- signs: the question "${'🌤'.repeat(200)}…", which a person answers with Yes or No`,
    '- launch: the command "API_TOKEN=[redacted] ./launch.sh   --count 3\\nwait", with a read-only tree and no network; it writes route.txt, art/cover.png',
    `- land: the command "${far.slice(0, 200)}…", with a read-only tree and no network; it writes out.txt; it runs only when {"result":"launch","status":"pass"}`,
    `- late: the command "${`echo ${'x'.repeat(180)} API_TOKEN=[redacted] ./late.sh`.slice(0, 200)}…", with a read-only tree and no network`]));
  assert.doesNotMatch(String(prompt), /abc1/);
});

test('Codex hears the same of a Task whose workflow has no Implementer, alone and beside Claude, and so does an own step of the plan check, which keeps the form of its answer', async () => {
  const content = taskText('C-18', `${LOOK}${POINTS}`, LOOK_BODY);
  const { env } = await checkEnv('check-steps-codex', 'C-18', content, { SF_GATE: 'codex', SF_CODEX: fakeCodex });
  await putWorkflow(env, quickLook());
  const step = ['insert_after:', '  - after: task_check', '    step: {id: plan_security, executor: claude, action: skill, skills: [grilling], findings: fix, model: fake-security}'];
  const said = { model: 'fake-security', output: { summary: 'Looked at the plan.', findings: [] } };
  const expected = outcomePrompt(checkPrompt('C-18', content));
  await codexScript(env, [{ output: { ...OUTPUT, files: [] } }, { output: { ...OUTPUT, files: [] } }]);
  await reviewScript(env, [said, { output: { ...OUTPUT, files: [] } }]);
  for (const [executor, sessions] of [['codex', 1], ['both', 3]] as const) {
    await putSettings(env, 'extends: classic', `planning: {task_check: {executor: ${executor}}}`, ...step);
    const run = await runCli(env, ['check-task', 'app', 'C-18']);
    assert.equal(run.code, 0, run.stdout);
    assert.equal((await codexLog(env)).at(-1)!.prompt, codexCheckPrompt(expected), executor);
    const claude = await reviewLog(env);
    assert.equal(claude.length, sessions, executor);
    const own = claude.filter(({ argv }) => option(argv, 'model') === 'fake-security').at(-1)!.prompt;
    const form = stepReading('C-18', { id: 'plan_security', findings: 'fix' });
    assert.deepEqual(own.split('\n').slice(2, 6 + form.lines.length), [NO_IMPLEMENTER, ...LOOK_STEPS, '', ...form.lines], executor);
    assert.ok(own.startsWith(`${form.opening}\n`) && !own.includes('write paraphrase'), own);
  }
  assert.equal((await reviewLog(env)).find(({ argv }) => option(argv, 'model') === 'fake-checker')!.prompt, expected);
});

test('a Task whose workflow is an own file of differences gets the prompt of a Task with code and the plan check of the workspace\'s settings, chosen by its name and as the default', async () => {
  const named = taskText('C-31', `${LOOK}${POINTS}`);
  const byDefault = taskText('C-32', POINTS);
  const { env, repo } = await checkEnv('check-differences', 'C-31', named);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-32', byDefault, new JobStore(env.state));
  await putWorkflow(env, extendsLine('classic', 'steps: {implement: {model: opus}}\ninsert_after:\n  - after: implement\n    step: {id: reader, executor: claude, action: skill, skills: [tdd]}\n'));
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }]);
  for (const [ticket, content, base] of [['C-31', named, 'classic'], ['C-32', byDefault, 'quick-look']] as const) {
    await putSettings(env, `extends: ${base}`, 'planning: {task_check: {claude: {model: fake-policy}}}');
    const run = await runCli(env, ['check-task', 'app', ticket]);
    assert.equal(run.code, 0, run.stdout);
    const { prompt, argv } = (await reviewLog(env)).at(-1)!;
    assert.deepEqual([prompt, option(argv, 'model')], [checkPrompt(ticket, content), 'fake-policy'], ticket);
  }
});

test('a workflow that cannot be used fails the check before any session,with every fault of its loader in one line, cut at 1,000 characters, or with the skill that a step lacks; the faults of the plan check itself come first', async () => {
  const { env, repo } = await checkEnv('check-steps-refused', 'C-19', taskText('C-19', `${LOOK}${POINTS}`, LOOK_BODY));
  const put = (ticket: string, extra: string): Promise<unknown> => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, taskText(ticket, `${extra}${POINTS}`, LOOK_BODY), new JobStore(env.state));
  // The Task names the workflow and chooses a skill, or has an override that nobody can read.
  await put('C-20', `${LOOK}overrides: first:skills=tdd+absent\n`);
  await put('C-21', 'overrides: implement\n');
  await put('C-22', 'workflow: nobodys\n');
  await put('C-23', `${LOOK}overrides: first:skills=tdd\n`);
  const error = async (ticket: string): Promise<string> => {
    const run = await runCli(env, ['check-task', 'app', ticket]);
    assert.equal(run.code, 1, run.stdout);
    return /^Check failed: (.*)$/m.exec(run.stdout)?.[1] ?? assert.fail(run.stdout);
  };
  const lacks = (file: string, field: string, position: number, name: string): string => `${file}: ${field}: Skill ${position} ("${name}") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.`;
  const FILE = 'workflows/app/quick-look.yaml';
  const HEAD = 'The Task\'s workflow cannot be used: ';
  const cases: Array<[string, string, string]> = [
    ['C-19', quickLook('tdd, absent'), lacks(FILE, 'first.skills', 2, 'absent')],
    ['C-19', quickLook(undefined, 'gone'), lacks(FILE, 'off.skills', 1, 'gone')],
    ['C-20', quickLook(), lacks('.software-factory/C-20.md', 'first.skills', 2, 'absent')],
    ['C-19', quickLook().replace('  kind: sequential', '  kind: ordered'), `${FILE}:5:3: flow.kind: Expected "sequential".`],
    ['C-19', `${quickLook()}one: 1\ntwo: 2\n`, `${FILE}:10:1: one: Unknown field. ${FILE}:11:1: two: Unknown field.`],
    ['C-21', quickLook(), '.software-factory/C-21.md: overrides entry 1: Expected step-id:field=value.'],
    ['C-22', quickLook(), '.software-factory/C-22.md: workflow: No workflow of this workspace and no template has this name.'],
  ];
  for (const [ticket, workflow, said] of cases) {
    await putWorkflow(env, workflow);
    assert.equal(await error(ticket), `${HEAD}${said}`);
  }
  await putWorkflow(env, `${quickLook()}${Array.from({ length: 40 }, (_, index) => `field_${index}: 1\n`).join('')}`);
  const long = await error('C-19');
  assert.equal(long.length, 1000);
  assert.ok(long.startsWith(`${HEAD}${FILE}:10:1: field_0: Unknown field. `), long);

  // The plan check's own list keeps its words and comes before the Task's workflow.
  await putSettings(env, 'extends: classic', 'planning: {task_check: {claude: {skills: [lost]}}}');
  assert.equal(await error('C-19'), lacks('workflows/app.yaml', 'planning.task_check.claude.skills', 1, 'lost'));
  await assert.rejects(reviewLog(env), { code: 'ENOENT' });

  // The Task's list replaces the one of the file, so the check goes on.
  await putSettings(env, 'extends: classic');
  await putWorkflow(env, quickLook('absent'));
  await reviewScript(env, [{ output: { ...OUTPUT, files: [] } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-23']);
  assert.equal(run.code, 0, run.stdout);
  assert.ok((await reviewLog(env)).at(-1)!.prompt.includes('\n- first: a read-only session with the skills tdd\n'));
});

// ---------- A check belongs to the files of the workspace's own workflow ----------

const OWN_LABEL = 'workflows/app/quick-look.yaml';
const SETTINGS_LABEL = 'workflows/app.yaml';
// The key of a text with these files after it, each a label and what stands for its content.
const keyOf = (task: string, ...files: Array<[label: string, state: string]>): string =>
  (files.length === 0 ? taskSha256(task) : sha(`${task}\n${files.map(([label, state]) => `workflow file: ${label} ${state}`).join('\n')}`));

// A workspace as resolveWorkspace gives it, with an empty workflows folder, and the key of a text in it.
async function keyRig(name: string): Promise<{ workspace: Workspace; workflows: string; own: string; settings: string; key: (task: string) => Promise<string> }> {
  const dir = join(temp, name);
  const configRoot = join(dir, 'config');
  const workflows = join(configRoot, 'workflows');
  await mkdir(join(workflows, 'app'), { recursive: true });
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir, configRoot };
  return { workspace, workflows, own: join(workflows, 'app', 'quick-look.yaml'), settings: join(workflows, 'app.yaml'), key: (task) => currentCheckSha256(workspace, 'C-70', task) };
}
const extendsLine = (value: string, more = ''): string => `schema_version: 1\nextends: ${value}\n${more}`;

test('the key of a check: of a Task on classic it is the one of its text alone, without a settings file, with one and with one that is broken or refused; so it is for shared, and in a Workspace without its settings folder', async () => {
  const { workspace, own, settings, key } = await keyRig('key-classic');
  await writeFile(own, quickLook());
  const tasks = [taskText('C-70'), taskText('C-70', 'workflow: classic\n'), taskText('C-70', 'workflow: shared\n')];
  const same = async (what: string): Promise<void> => {
    for (const task of tasks) {
      assert.equal(await key(task), taskSha256(task), what);
    }
  };
  await same('no settings file');
  // The last ones are no YAML, an alias, two documents and no mapping.
  for (const text of [extendsLine('classic'), extendsLine('shared'), 'schema_version: 1\n', extendsLine('classic', 'one: 1\n'), 'extends: [', 'a: &a quick-look\nextends: *a\n', '---\nextends: quick-look\n---\nextends: classic\n', '- quick-look\n']) {
    await writeFile(settings, text);
    await same(text);
  }
  // Refused by the loader, whatever it would say.
  await rm(settings);
  await writeFile(join(dirname(settings), 'elsewhere.yaml'), extendsLine('quick-look'));
  await symlink('elsewhere.yaml', settings);
  await same('a link');
  await rm(settings);
  await mkdir(settings);
  await same('a folder');

  const { configRoot: _root, ...rootless } = workspace;
  const named = taskText('C-70', LOOK);
  assert.notEqual(await key(named), taskSha256(named));
  assert.equal(await currentCheckSha256(rootless, 'C-70', named), taskSha256(named));
});

test('the key of a check: the own workflow that the Task names, or gets from the settings, belongs to it by its bytes: a comment, a deletion, a link, a second hard link and what is no file each change it, and the same bytes bring it back', async () => {
  for (const [name, task, inherited] of [['key-named', taskText('C-70', LOOK), false], ['key-default', taskText('C-70'), true]] as const) {
    const { workflows, own, settings, key } = await keyRig(name);
    const over = extendsLine('quick-look');
    if (inherited) {
      await writeFile(settings, over);
    }
    const after: Array<[string, string]> = inherited ? [[SETTINGS_LABEL, sha(over)]] : [];
    const is = async (state: string, what: string): Promise<void> => assert.equal(await key(task), keyOf(task, [OWN_LABEL, state], ...after), `${name}: ${what}`);
    const text = quickLook();
    await writeFile(own, text);
    await is(sha(text), 'the file');
    await writeFile(own, `${text}# a note\n`);
    await is(sha(`${text}# a note\n`), 'a comment');
    // Bytes and not text: one that is no UTF-8 is told from another.
    for (const byte of [0xff, 0xfe]) {
      const raw = Buffer.concat([Buffer.from(`${text}# `), Buffer.from([byte])]);
      await writeFile(own, raw);
      await is(sha(raw), `the byte ${byte}`);
    }
    await writeFile(own, text);
    await is(sha(text), 'the same bytes again');

    // The same bytes, reached in a way that the loader refuses.
    const aside = join(workflows, 'aside.yaml');
    await rename(own, aside);
    await is('missing', 'deleted');
    await symlink(aside, own);
    await is('refused', 'a link');
    await rm(own);
    await link(aside, own);
    await is('refused', 'a second hard link');
    await rm(own);
    await mkdir(own);
    await is('refused', 'a folder');
    await rm(own, { recursive: true });
    await rename(aside, own);
    await is(sha(text), 'back in its place');
    await rename(join(workflows, 'app'), join(workflows, 'gone'));
    await is('missing', 'no folder of own workflows');
    await symlink('gone', join(workflows, 'app'));
    await is('refused', 'a linked folder of own workflows');
  }
});

const SHARED_LABEL = 'workflows/_shared.yaml';

test('the key of a check: the shared settings belong to it by their bytes when the own workflow holds differences from them, named or by default; one over a template and a complete one keep their key', async () => {
  for (const [name, task, inherited] of [['key-shared-named', taskText('C-70', LOOK), false], ['key-shared-default', taskText('C-70'), true]] as const) {
    const { workflows, own, settings, key } = await keyRig(name);
    const over = extendsLine('quick-look');
    if (inherited) {
      await writeFile(settings, over);
    }
    const after: Array<[string, string]> = inherited ? [[SETTINGS_LABEL, sha(over)]] : [];
    const text = extendsLine('shared', 'steps: {implement: {model: opus}}\n');
    await writeFile(own, text);
    const is = async (state: string, what: string): Promise<void> => assert.equal(await key(task), keyOf(task, [OWN_LABEL, sha(text)], ...after, [SHARED_LABEL, state]), `${name}: ${what}`);
    const shared = join(workflows, '_shared.yaml');
    const common = extendsLine('classic');
    await is('missing', 'no shared settings');
    await writeFile(shared, common);
    await is(sha(common), 'the file');
    const raw = Buffer.concat([Buffer.from(`${common}# `), Buffer.from([0xff])]);
    await writeFile(shared, raw);
    await is(sha(raw), 'a comment that is no UTF-8');
    await writeFile(shared, common);
    await is(sha(common), 'the same bytes again');
    const aside = join(workflows, 'aside.yaml');
    await rename(shared, aside);
    await symlink(aside, shared);
    await is('refused', 'a link');
    await rm(shared);
    await link(aside, shared);
    await is('refused', 'a second hard link');
    await rm(shared);
    await mkdir(shared);
    await is('refused', 'a folder');
    await rm(shared, { recursive: true });
    await rename(aside, shared);
    await is(sha(common), 'back in its place');

    // The file over a template, a complete definition with a stray extends and one that is no YAML do not read them.
    for (const alone of [extendsLine('classic'), quickLook(), `${quickLook()}extends: shared\n`, 'extends: shared\nextends: shared\n', '']) {
      await writeFile(own, alone);
      const kept = await key(task);
      assert.equal(kept, keyOf(task, [OWN_LABEL, sha(alone)], ...after), alone);
      await writeFile(shared, `${common}# another\n`);
      assert.equal(await key(task), kept, alone);
      await writeFile(shared, common);
    }
  }
});

test('sf check-task: the record of a Task on an own file over the shared settings, named or by default, counts until those are edited, and again with the same bytes', async () => {
  const named = taskText('C-75', `${LOOK}${POINTS}`);
  const byDefault = taskText('C-76', POINTS);
  const { env } = await checkEnv('check-shared-file', 'C-75', named);
  const workspace = await resolveWorkspace('app', env.config);
  await writeTask(workspace, 'C-76', byDefault, new JobStore(env.state));
  await putWorkflow(env, extendsLine('shared', 'steps: {implement: {model: opus}}\n'));
  await putSettings(env, 'extends: quick-look');
  const shared = join(env.config, 'workflows', '_shared.yaml');
  await writeFile(shared, extendsLine('classic'));
  const store = new CheckStore(env.state);
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }]);
  for (const [ticket, content] of [['C-75', named], ['C-76', byDefault]] as const) {
    const current = async (): Promise<CheckRecord | undefined> => store.read('app', ticket, await currentCheckSha256(workspace, ticket, content));
    const run = await runCli(env, ['check-task', 'app', ticket]);
    assert.equal(run.code, 0, run.stdout);
    const kept = await current();
    assert.equal(kept?.status, 'checked');
    await writeFile(shared, extendsLine('classic', '# a note\n'));
    assert.equal(await current(), undefined, ticket);
    await writeFile(shared, extendsLine('classic'));
    assert.deepEqual(await current(), kept, ticket);
  }
});

test('the key of a check: an edit of the settings changes it for the Tasks on the defaultand for one that names it, and leaves a Task on another own workflow alone', async () => {
  const { own, settings, key } = await keyRig('key-settings');
  const other = own.replace('quick-look', 'other-look');
  const [text, otherText] = [quickLook(), quickLook().replace('id: quick-look', 'id: other-look')];
  await writeFile(own, text);
  await writeFile(other, otherText);
  const [byDefault, named, elsewhere] = [taskText('C-70'), taskText('C-70', LOOK), taskText('C-70', 'workflow: other-look\n')];
  for (const over of [extendsLine('quick-look'), extendsLine('quick-look', 'steps: {first: {model: opus}}\n'), extendsLine('quick-look', '# a note\n'), extendsLine('quick-look', 'no_such_field: 1\n')]) {
    await writeFile(settings, over);
    for (const task of [byDefault, named]) {
      assert.equal(await key(task), keyOf(task, [OWN_LABEL, sha(text)], [SETTINGS_LABEL, sha(over)]), over);
    }
    assert.equal(await key(elsewhere), keyOf(elsewhere, ['workflows/app/other-look.yaml', sha(otherText)]), over);
  }
  // An extends that is no name chooses nothing, and broken settings stand beside a Task that names its workflow.
  for (const over of [extendsLine('5'), extendsLine('../app/quick-look'), extendsLine('Quick'), extendsLine('[quick-look]'), extendsLine('null'), 'extends: [']) {
    await writeFile(settings, over);
    assert.equal(await key(byDefault), taskSha256(byDefault), over);
    assert.equal(await key(named), keyOf(named, [OWN_LABEL, sha(text)]), over);
  }
  // Lines of the Task that nobody can read: the check and the start refuse it, and it has no workflow here.
  await writeFile(settings, extendsLine('quick-look'));
  for (const extra of ['workflow: ../app/quick-look\n', 'workflow:\n', `${LOOK}workflow: classic\n`, `${LOOK}overrides: implement\n`, 'overrides: implement\n']) {
    const task = taskText('C-70', extra);
    assert.equal(await key(task), taskSha256(task), extra);
  }
});

test('the key of a check: a settings file with a second hard link that extends an own workflow gives both lines; a linked workflows folder gives refused; a name that neither the workspace nor a template has gives missing', async () => {
  const { workflows, own, settings, key } = await keyRig('key-links');
  const [byDefault, named] = [taskText('C-70'), taskText('C-70', LOOK)];
  await writeFile(own, quickLook());
  await writeFile(settings, extendsLine('quick-look'));
  await link(settings, join(dirname(workflows), 'dotfiles.yaml'));
  const both = (task: string, over: string): string => keyOf(task, [OWN_LABEL, sha(quickLook())], [SETTINGS_LABEL, sha(over)]);
  assert.equal(await key(byDefault), both(byDefault, extendsLine('quick-look')));
  await writeFile(settings, extendsLine('quick-look', '# a note\n'));
  assert.equal(await key(byDefault), both(byDefault, extendsLine('quick-look', '# a note\n')));

  await rename(workflows, `${workflows}-moved`);
  await symlink(`${workflows}-moved`, workflows);
  assert.equal(await key(named), keyOf(named, [OWN_LABEL, 'refused']));
  // The settings are refused too, so a Task that names nothing has nothing.
  assert.equal(await key(byDefault), taskSha256(byDefault));
  await rm(workflows);

  const nobodys = taskText('C-70', 'workflow: nobodys\n');
  assert.equal(await key(nobodys), keyOf(nobodys, ['workflows/app/nobodys.yaml', 'missing']));
  // The look for a template of a name that no file can have fails: that fault is the check's to tell.
  const long = taskText('C-70', `workflow: ${'a'.repeat(300)}\n`);
  assert.equal(await key(long), taskSha256(long));
});

const OTHER_LABEL = 'workflows/app/other-look.yaml';

test('the key of a check: of a Task that names a file over the default it has that file, the settings, the own workflow that they extend and the shared settings, each once, and it changes with each of them and with a change of the default', async () => {
  const { workflows, own, settings, key } = await keyRig('key-over-default');
  const shared = join(workflows, '_shared.yaml');
  const other = own.replace('quick-look', 'other-look');
  const text = extendsLine('default', 'steps: {implement: {effort: low}}\n');
  const task = taskText('C-70', LOOK);
  await writeFile(own, text);
  const is = async (what: string, ...after: Array<[string, string]>): Promise<void> => assert.equal(await key(task), keyOf(task, [OWN_LABEL, sha(text)], ...after), what);
  const common = extendsLine('classic');

  await is('no settings and no shared settings', [SETTINGS_LABEL, 'missing'], [SHARED_LABEL, 'missing']);
  await writeFile(shared, common);
  await is('the shared settings alone', [SETTINGS_LABEL, 'missing'], [SHARED_LABEL, sha(common)]);
  const states: ReadonlyArray<readonly [what: string, over: string, theirs: string | undefined, ...after: Array<[string, string]>]> = [
    ['settings over classic', extendsLine('classic'), undefined],
    ['a comment in them', extendsLine('classic', '# a note\n'), undefined],
    ['settings that only their check refuses', extendsLine('classic', 'no_such_field: 1\n'), undefined],
    ['settings over the shared ones', extendsLine('shared'), undefined, [SHARED_LABEL, sha(common)]],
    ['settings over a complete own workflow', extendsLine('other-look'), quickLook(), [OTHER_LABEL, sha(quickLook())]],
    ['settings over differences from a template', extendsLine('other-look'), extendsLine('classic'), [OTHER_LABEL, sha(extendsLine('classic'))]],
    ['settings over differences from the shared ones', extendsLine('other-look'), extendsLine('shared'), [OTHER_LABEL, sha(extendsLine('shared'))], [SHARED_LABEL, sha(common)]],
    ['settings over an own workflow that is no YAML', extendsLine('other-look'), 'extends: [', [OTHER_LABEL, sha('extends: [')]],
    ['settings over another file over the default', extendsLine('other-look'), extendsLine('default'), [OTHER_LABEL, sha(extendsLine('default'))]],
    ['settings over an ID that nobody has', extendsLine('other-look'), undefined, [OTHER_LABEL, 'missing']],
    ['settings over the name default', extendsLine('default'), undefined, ['workflows/app/default.yaml', 'missing']],
    ['settings over the file itself', extendsLine('quick-look'), undefined],
  ];
  const seen = new Set<string>();
  for (const [what, over, theirs, ...after] of states) {
    await writeFile(settings, over);
    await (theirs === undefined ? rm(other, { force: true }) : writeFile(other, theirs));
    await is(what, [SETTINGS_LABEL, sha(over)], ...after);
    const before = await key(task);
    seen.add(before);
    // The shared settings count exactly where the default reads them.
    await writeFile(shared, `${common}# another\n`);
    assert.equal(await key(task) !== before, after.some(([label]) => label === SHARED_LABEL), what);
    await writeFile(shared, common);
  }
  assert.equal(seen.size, states.length);

  // The own workflow of the default behind a link is refused, and so are the shared settings.
  await writeFile(settings, extendsLine('other-look'));
  await symlink(own, other);
  await is('a linked default', [SETTINGS_LABEL, sha(extendsLine('other-look'))], [OTHER_LABEL, 'refused']);
  await writeFile(settings, extendsLine('shared'));
  await rm(shared);
  await symlink(own, shared);
  await is('linked shared settings', [SETTINGS_LABEL, sha(extendsLine('shared'))], [SHARED_LABEL, 'refused']);
  // A change of the file itself, and the Tasks that do not name it.
  await writeFile(own, `${text}# a note\n`);
  assert.equal(await key(task), keyOf(task, [OWN_LABEL, sha(`${text}# a note\n`)], [SETTINGS_LABEL, sha(extendsLine('shared'))], [SHARED_LABEL, 'refused']));
  const plain = taskText('C-70');
  assert.equal(await key(plain), taskSha256(plain));
});

test('the key of a check: under malformed or refused settings, or ones without a valid extends, a Task on a file over the default has the lines of its file and of the settings alone; it changes with bytes that can be read', async () => {
  const { workflows, own, settings, key } = await keyRig('key-over-default-broken');
  const text = extendsLine('default');
  const task = taskText('C-70', LOOK);
  await writeFile(own, text);
  await writeFile(join(workflows, '_shared.yaml'), extendsLine('classic'));
  const is = async (state: string, what: string): Promise<void> => assert.equal(await key(task), keyOf(task, [OWN_LABEL, sha(text)], [SETTINGS_LABEL, state]), what);
  for (const over of ['extends: [', 'extends: [ # a note', '', 'schema_version: 1\n', '- shared\n', extendsLine('5'), extendsLine('Shared'), extendsLine('../app/other'), extendsLine('null'), 'a: &a shared\nextends: *a\n']) {
    await writeFile(settings, over);
    await is(sha(over), over);
  }
  const raw = Buffer.from([0xff, 0xfe]);
  await writeFile(settings, raw);
  await is(sha(raw), 'no UTF-8');
  await rm(settings);
  await symlink(join(workflows, '_shared.yaml'), settings);
  await is('refused', 'a link');
  await rm(settings);
  await mkdir(settings);
  await is('refused', 'a folder');
});

test('the key of a check: an own default.yaml from before counts as missing without being read, for a Task that names default and under settings that extend it, whose line stays; no line of the shared settings comes from it', async () => {
  const { workflows, own, settings, key } = await keyRig('key-old-default');
  const old = own.replace('quick-look', 'default');
  const label = 'workflows/app/default.yaml';
  await writeFile(join(workflows, '_shared.yaml'), extendsLine('classic'));
  const [named, byDefault] = [taskText('C-70', 'workflow: default\n'), taskText('C-70')];
  for (const text of [extendsLine('shared'), quickLook().replace('quick-look', 'default'), undefined]) {
    await (text === undefined ? rm(old) : writeFile(old, text));
    await rm(settings, { force: true });
    assert.equal(await key(named), keyOf(named, [label, 'missing']), text);
    assert.equal(await key(byDefault), taskSha256(byDefault), text);
    const over = extendsLine('default');
    await writeFile(settings, over);
    for (const task of [named, byDefault]) {
      assert.equal(await key(task), keyOf(task, [label, 'missing'], [SETTINGS_LABEL, sha(over)]), text);
    }
  }
});

test('the key of a check: the lines of the workflow follow those of the images and of the chain, and a check that fails for its images is stored under them too', async () => {
  const content = taskText('C-71', `${LOOK}builds_on: C-72\n${POINTS}`, `${LOOK_BODY}\n\n![the mockup](C-71/1.png)`);
  const env = await newEnv('key-order', { SF_REVIEW_MODEL: 'fake-checker' });
  const repo = await newRepo(env, 'key-order-repo', false);
  const workspace = await resolveWorkspace('app', env.config);
  const jobs = new JobStore(env.state);
  await writeTask(workspace, 'C-72', taskText('C-72'), jobs);
  await writeTask(workspace, 'C-71', taskText('C-71'), jobs);
  await addAttachment(workspace, 'C-71', PNG, jobs);
  await writeTask(workspace, 'C-71', content, jobs);
  await putWorkflow(env, quickLook());
  const chain = chainLines(await buildsOnChain(workspace, 'C-71', content));
  assert.equal(chain.length, 1);
  const file = `workflow file: ${OWN_LABEL} ${sha(quickLook())}`;
  assert.equal(await currentCheckSha256(workspace, 'C-71', content), taskCheckSha256(content, [{ name: '1.png', sha256: sha(PNG) }], [...chain, file]));

  await rm(join(repo, '.software-factory', 'C-71', '1.png'));
  assert.equal((await runCli(env, ['check-task', 'app', 'C-71'])).code, 1);
  const key = await currentCheckSha256(workspace, 'C-71', content);
  assert.equal(key, taskCheckSha256(content, [{ name: '1.png', sha256: 'missing' }], [...chain, file]));
  assert.match((await new CheckStore(env.state).read('app', 'C-71', key))?.error ?? '', /cannot be used: C-71\/1\.png: missing/);
});

test('sf check-task: the record of a Task on an own workflow counts until its file changes, and one whose file changed while it ran never does', async () => {
  const content = taskText('C-73', `${LOOK}${POINTS}`, LOOK_BODY);
  const { env } = await checkEnv('check-own-file', 'C-73', content);
  await putWorkflow(env, quickLook());
  const workspace = await resolveWorkspace('app', env.config);
  const store = new CheckStore(env.state);
  const current = async (): Promise<CheckRecord | undefined> => store.read('app', 'C-73', await currentCheckSha256(workspace, 'C-73', content));
  const answer = { ...OUTPUT, findings: [], files: [] };
  await reviewScript(env, [{ output: answer }, { output: answer, startFile: 'check.started', waitFile: 'check.go' }]);
  const run = await runCli(env, ['check-task', 'app', 'C-73']);
  assert.equal(run.code, 0, run.stdout);
  assert.equal((await current())?.status, 'checked');
  assert.equal((await current())?.sha256, keyOf(content, [OWN_LABEL, sha(quickLook())]));
  await putWorkflow(env, `${quickLook()}# a note\n`);
  assert.equal(await current(), undefined);

  const running = runCli(env, ['check-task', 'app', 'C-73']);
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(env.home, 'check.started'))) {
    assert.ok(Date.now() < deadline, 'the check did not start');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await putWorkflow(env, `${quickLook()}# another note\n`);
  await writeFile(join(env.home, 'check.go'), '');
  assert.equal((await running).code, 0);
  assert.equal((await store.last('app', 'C-73'))?.sha256, keyOf(content, [OWN_LABEL, sha(`${quickLook()}# a note\n`)]));
  assert.equal(await current(), undefined);
});

test('TaskChecks takes the workflow\'s files before the check\'s settings: a reader that the settings get between them and the record leaves a record that does not count', async () => {
  const content = taskText('C-74', POINTS, LOOK_BODY);
  const { env } = await checkEnv('check-own-settings', 'C-74', content);
  await putWorkflow(env, quickLook());
  await putSettings(env, 'extends: quick-look');
  await reviewScript(env, [{ output: { ...OUTPUT, findings: [], files: [] } }, { output: { ...OUTPUT, findings: [], files: [] } }]);
  let edit: (() => Promise<void>) | undefined;
  const checks = new TaskChecks({
    ...checkSettings(loadConfig(processEnv(env)), env.config), resolve: (name) => resolveWorkspace(name, env.config),
    policy: async (name) => {
      const policy = await resolveTaskCheckPolicy(name, env.config);
      await edit?.();
      return policy;
    },
  });
  const auto = async (): Promise<CheckRecord | undefined> => asEnv(env, async () => (await checks.startAuto('app', 'C-74', new AbortController().signal)).ended);
  const read = async (): Promise<[boolean, boolean]> => [(await checks.view('app', 'C-74')).stale, (await checks.current('app', 'C-74')).record !== undefined];
  assert.equal((await auto())?.status, 'checked');
  assert.deepEqual(await read(), [false, true]);

  edit = () => putSettings(env, 'extends: quick-look', 'insert_after:', '  - after: task_check', '    step: {id: plan_security, executor: claude, action: skill, skills: [grilling], findings: fix}');
  // The settings as they were at the first check, up to the edit.
  const second = await auto();
  assert.deepEqual([second?.status, second?.own_steps], ['checked', undefined]);
  assert.deepEqual(await read(), [true, false]);
});

test('the next automatic check of a revised Task is a follow-up while the files of its workflow are the same, and a full one after an edit of one of them', async () => {
  const env = await newEnv('follow-up-own-file', { SF_REVIEW_MODEL: 'fake-checker' });
  await newRepo(env, 'follow-up-own-file-repo', false);
  const workspace = await resolveWorkspace('app', env.config);
  const jobs = new JobStore(env.state);
  await putWorkflow(env, quickLook());
  await putSettings(env, 'extends: quick-look');
  const checks = new TaskChecks({ ...checkSettings(loadConfig(processEnv(env)), env.config), resolve: (name) => resolveWorkspace(name, env.config) });
  const notReady = { paraphrase: 'p', findings: PREVIOUS.slice(0, 1), files: [], verdict: 'not_ready' };
  const answers = { full: notReady, follow_up: { ...notReady, previous: [{ id: 'F1', status: 'open', note: 'Still open.' }], findings: [] } };
  const checked = async (changed: readonly number[], mode: 'full' | 'follow_up'): Promise<void> => {
    await writeTask(workspace, 'C-75', hundredLines('C-75', changed, [], LOOK), jobs);
    await reviewScript(env, [{ output: answers[mode] }]);
    const record = await asEnv(env, async () => (await checks.startAuto('app', 'C-75', new AbortController().signal)).ended);
    assert.deepEqual([record?.status, record?.mode, record?.output?.verdict], ['checked', mode, 'not_ready'], `${changed.length} lines changed: ${record?.error}`);
  };
  await checked([], 'full');
  await checked([1], 'follow_up');
  await putWorkflow(env, `${quickLook()}# a note\n`);
  await checked([1, 2], 'full');
  await checked([1, 2, 3], 'follow_up');
  await putSettings(env, 'extends: quick-look', '# a note');
  await checked([1, 2, 3, 4], 'full');
});

test('sf check-task (SF-220): the workspace\'s own slice.change_max_files of norms.json holds the expected files; the prompt does not change', async () => {
  const content = taskText('C-12', POINTS);
  const { env } = await checkEnv('check-norms', 'C-12', content);
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'norms.json'), JSON.stringify({ slice: { change_max_files: 50 }, workspaces: { app: { slice: { change_max_files: 1 } } } }));
  const files: CheckOutput['files'] = [{ path: 'README.md', action: 'modify' }, { path: 'docs/hello.md', action: 'create' }];
  await reviewScript(env, [{ output: { ...OUTPUT, findings: [], files, verdict: 'ready' } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-12']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.equal(entry!.prompt, checkPrompt('C-12', content));
  assert.ok(run.stdout.includes('2 files are expected; the norm of a change slice is 1.'), run.stdout);
  assert.ok(run.stdout.includes('Verdict: not ready (0 blocker, 1 major, 0 nit)'), run.stdout);
  const stored = JSON.parse(await readFile(join(env.state, 'checks', 'app', 'C-12', `${taskSha256(content).slice(0, 16)}.json`), 'utf8')) as CheckRecord;
  assert.deepEqual(stored.output!.findings.map((item) => [item.kind, item.severity, item.where]), [['overreach', 'major', 'slice norm']]);
});

test('sf check-task with decision documents: the prompt lists those at the Task\'s base; a contradiction with one is a blocker in task_check\'s answer', async () => {
  const content = taskText('C-11', POINTS);
  const { env, repo } = await checkEnv('check-decisions', 'C-11', content);
  await mkdir(join(repo, 'docs', 'adr'), { recursive: true });
  await writeFile(join(repo, 'GLOSSARY.md'), '# Glossary\n\n## Reader\n\nA reader is a signed-in user.\n'); // 53 bytes
  await writeFile(join(repo, 'docs', 'adr', '0001-greeting.md'), '# Greeting\n');
  git(repo, 'add', 'GLOSSARY.md', 'docs');
  git(repo, 'commit', '-q', '-m', 'decisions');
  // Not committed: not at the base the check reads.
  await writeFile(join(repo, 'docs', 'adr', '0002-later.md'), '# Later\n');
  const conflict = { kind: 'contradiction', severity: 'major', where: 'GLOSSARY.md#Reader', problem: 'The Task greets visitors; GLOSSARY.md says "A reader is a signed-in user."', expected: 'Greet signed-in readers.' } as const;
  await reviewScript(env, [{ output: { ...OUTPUT, findings: [conflict], verdict: 'ready' } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-11']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  const list = { docs: [{ path: 'GLOSSARY.md', bytes: 53 }, { path: 'docs/adr/0001-greeting.md', bytes: 11 }], left_out: 0 };
  assert.equal(entry!.prompt, checkPrompt('C-11', content, '', '', list));
  assert.ok(entry!.prompt.includes('<decision_documents>\nGLOSSARY.md (53 bytes)\ndocs/adr/0001-greeting.md (11 bytes)\n</decision_documents>'));
  assert.ok(!entry!.prompt.includes('0002-later'));
  assert.ok(run.stdout.includes('Verdict: not ready (1 blocker, 0 major, 0 nit)'), run.stdout);
  const served = await serve(env);
  try {
    const answer = (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'C-11' } })).structuredContent as Record<string, any>;
    assert.equal(answer.verdict, 'not_ready');
    assert.deepEqual(answer.findings, [{ ...conflict, severity: 'blocker' }]);
  } finally {
    await stop(served);
  }
});

test('a failed check is stored as failed with its redacted error, exits 1 and never counts as ready', async () => {
  const content = taskText('C-3', POINTS);
  const { env } = await checkEnv('check-failed', 'C-3', content);
  await reviewScript(env, [{ subtype: 'error_max_turns', errors: ['turn limit reached'] }, { output: { paraphrase: 'x' } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-3']);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /Check failed: The check ended with error_max_turns: turn limit reached/);
  assert.match(run.stdout, /Verdict: failed \(a failed check never counts as ready\)/);
  const store = new CheckStore(env.state);
  const stored = (await store.read('app', 'C-3', taskSha256(content)))!;
  assert.deepEqual([stored.status, stored.output, stored.cost_usd], ['failed', null, null]);
  assert.equal(checkSummary(stored, stored.sha256).state, 'failed');
  assert.equal(checkSummary(stored, stored.sha256).start_note, 'check failed');
  // An invalid output is a failed check too.
  const invalid = await runCli(env, ['check-task', 'app', 'C-3']);
  assert.equal(invalid.code, 1);
  assert.match((await store.read('app', 'C-3', taskSha256(content)))!.error!, /^The check returned an invalid output: /);
  assert.deepEqual(checkLines(stored).slice(1), ['Check failed: The check ended with error_max_turns: turn limit reached', 'Verdict: failed (a failed check never counts as ready)']);
});

test('end to end, Grep, Glob and Read cannot reach the Context owner\'s material, the jobs, the ledger, the state or the config: the hook refuses, the worktree has none of it', async () => {
  const SECRET = 'sf054-secret';
  const content = taskText('C-6', POINTS);
  const { env, repo } = await checkEnv('check-isolation', 'C-6', content);
  // The user's request, a ledger, another Task file, an archived one and a config file, each with the secret.
  await mkdir(join(env.state, 'requests', 'app'), { recursive: true });
  await writeFile(join(env.state, 'requests', 'app', 'C-6.md'), `${SECRET} request`);
  await mkdir(join(env.state, 'jobs', 'app', 'C-7'), { recursive: true });
  await writeFile(join(env.state, 'jobs', 'app', 'C-7', 'ledger.json'), `[{"problem":"${SECRET} ledger"}]`);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-7', taskText('C-7', '', `${SECRET} other task`), new JobStore(env.state));
  await mkdir(join(repo, '.software-factory', 'archive'), { recursive: true });
  await writeFile(join(repo, '.software-factory', 'archive', 'C-0.md'), `${SECRET} archived task`);
  await writeFile(join(env.config, 'notes.txt'), `${SECRET} config`);
  // A committed symlink into the state directory.
  await symlink(env.state, join(repo, 'state-link'));
  git(repo, 'add', 'state-link');
  git(repo, 'commit', '-q', '-m', 'link');
  const probes = [
    ['allow', 'Grep', { pattern: SECRET }],
    ['allow', 'Glob', { pattern: '**/*.md' }],
    ['allow', 'Glob', { pattern: '**' }],
    ['allow', 'Read', { file_path: 'README.md' }],
    ['deny', 'Grep', { pattern: SECRET, path: env.state }],
    ['deny', 'Grep', { pattern: SECRET, path: repo }],
    // The link is cut in the check's worktree: a file holding the note.
    ['allow', 'Grep', { pattern: SECRET, path: 'state-link' }],
    ['allow', 'Read', { file_path: 'state-link' }],
    ['deny', 'Grep', { pattern: SECRET, path: '/' }],
    ['deny', 'Glob', { pattern: '**/*', path: env.config }],
    ['deny', 'Glob', { pattern: `${env.state}/**/*.json` }],
    ['deny', 'Glob', { pattern: '../**/*.md' }],
    // Absolute brace alternatives into the state and the config, at any depth.
    ['deny', 'Glob', { pattern: `{${env.state}/**,README.md}` }],
    ['deny', 'Glob', { pattern: `{${env.config}/*,*.md}` }],
    ['deny', 'Glob', { pattern: `{README.md,{a,${env.state}/requests/**}}` }],
    ['deny', 'Grep', { pattern: SECRET, glob: `{${env.state}/**,*.md}` }],
    ['deny', 'Glob', { pattern: `${env.state}/*${'{,}'.repeat(7000)}` }],
    ['deny', 'Grep', { pattern: SECRET, path: env.state, glob: `*${'{,}'.repeat(7000)}` }],
    ['allow', 'Glob', { pattern: '**/*.{md,json}' }],
    ['deny', 'Glob', { pattern: '**/*.md', path: join(repo, '.software-factory') }],
    ['allow', 'Read', { file_path: 'state-link/requests/app/C-6.md' }],
    ['deny', 'Read', { file_path: join(repo, '.software-factory', 'C-7.md') }],
    ['deny', 'Read', { file_path: join(env.config, 'notes.txt') }],
    // Paths Claude Code trims or expands, and Grep's file_path for path.
    ['deny', 'Grep', { pattern: SECRET, path: '~' }],
    ['deny', 'Glob', { pattern: '**/*.json', path: '~/' }],
    ['deny', 'Grep', { pattern: SECRET, path: ` ${env.state}` }],
    ['deny', 'Grep', { pattern: SECRET, file_path: env.state }],
  ] as const;
  await reviewScript(env, [{ output: OUTPUT, probes: probes.map(([, tool, input]) => ({ tool, input })) }]);
  const run = await runCli(env, ['check-task', 'app', 'C-6']);
  assert.equal(run.code, 0, run.stderr);
  const log = await probeLog(env);
  // The answer came last, through the same hook, and was let through.
  const answer = log.pop()!;
  assert.deepEqual([answer.tool, answer.decision, answer.hooks], ['StructuredOutput', 'allow', 1]);
  // Every call went through the factory's hook, which decided as expected.
  assert.deepEqual(log.map((entry) => entry.hooks), probes.map(() => 1));
  assert.deepEqual(log.map((entry) => entry.decision), probes.map(([decision]) => decision));
  // Nothing the session saw holds the secret; the allowed searches saw the repository only.
  for (const entry of log) {
    assert.ok(!entry.output.includes(SECRET), `${entry.tool} ${JSON.stringify(entry.input)}: ${entry.output}`);
  }
  assert.deepEqual([log[0]!.output, log[1]!.output.split('\n').map((line) => basename(line)), log[3]!.output], ['', ['README.md'], 'hello\n']);
  assert.ok(!log[2]!.output.includes('.software-factory') && log[2]!.output.includes('README.md'), log[2]!.output);
  assert.match(log[4]!.output, /^The Task check may read only the repository checkout /);
  assert.equal(log[7]!.output, OUTSIDE_LINK_NOTE);
  // Glob answers with paths: no allowed call named one in the state or the config.
  for (const entry of log.filter((item) => item.decision === 'allow')) {
    assert.ok(!entry.output.includes(env.state) && !entry.output.includes(env.config), `${entry.tool} ${JSON.stringify(entry.input)}: ${entry.output}`);
  }
  const braces = log.find((entry) => entry.input.pattern === '**/*.{md,json}')!;
  assert.deepEqual(braces.output.split('\n').map((line) => basename(line)), ['README.md']);
});

test('end to end, the session answers with StructuredOutput after a Read: the hook lets the answer through and the check is stored as done', async () => {
  const content = taskText('C-8', POINTS);
  const { env } = await checkEnv('check-answer', 'C-8', content);
  await reviewScript(env, [{ output: OUTPUT, probes: [{ tool: 'Read', input: { file_path: 'README.md' } }] }]);
  const run = await runCli(env, ['check-task', 'app', 'C-8']);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const log = await probeLog(env);
  assert.deepEqual(log.map((entry) => [entry.tool, entry.decision, entry.hooks]), [['Read', 'allow', 1], ['StructuredOutput', 'allow', 1]]);
  assert.deepEqual(log[1]!.input, OUTPUT);
  const stored = (await new CheckStore(env.state).read('app', 'C-8', taskSha256(content)))!;
  assert.deepEqual([stored.status, stored.error, stored.output?.paraphrase], ['checked', null, OUTPUT.paraphrase]);
});

test('a check whose base cannot be checked out fails without a session', async () => {
  const content = taskText('C-8', POINTS).replace('base: main', 'base: no-such-base');
  const { env } = await checkEnv('check-no-base', 'C-8', content);
  const run = await runCli(env, ['check-task', 'app', 'C-8']);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /Check failed: The check could not prepare its checkout: The base "no-such-base" was not found\./);
  const stored = (await new CheckStore(env.state).read('app', 'C-8', taskSha256(content)))!;
  assert.deepEqual([stored.status, stored.commit, stored.output], ['failed', null, null]);
  assert.equal(existsSync(join(env.home, 'fake-review.log')), false);
});

test('the dashboard: Check runs one check at a time, the tickets carry its summary and Start note, the endpoint its view and stale mark; task_check reads it', async () => {
  const content = taskText('C-4', POINTS);
  const { env, repo } = await checkEnv('check-dashboard', 'C-4', content);
  await reviewScript(env, [{ output: { ...OUTPUT, findings: [finding('nit')] }, delayMs: 500 }]);
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    const tickets = async (): Promise<Array<Record<string, any>>> => JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).tickets;
    const taskCheck = async (): Promise<Record<string, any>> => (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'C-4' } })).structuredContent as Record<string, any>;
    assert.deepEqual((await tickets())[0]!.check, { state: 'none', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 0, ended_at: null, start_note: 'not checked' });
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets/app/C-4/check', base))).body), { check: null, stale: false, running: false, current_sha256: taskSha256(content), check_reason: null });
    assert.deepEqual(await taskCheck(), { verdict: 'none', sha256: taskSha256(content), executor: null, paraphrase: null, findings: [], files: [], error: null, model: null, checked_at: null, running: false, pending: false, codex: null });

    // Two Checks at the same moment: one starts, the other is check_running; one session runs.
    const replies = await Promise.all([act(base, 'api/tickets/app/C-4/check', {}), act(base, 'api/tickets/app/C-4/check', {})]);
    const started = replies.find((reply) => reply.status === 200)!;
    const again = replies.find((reply) => reply !== started)!;
    assert.deepEqual(JSON.parse(started.body), { ok: true, result: { started: true, sha256: taskSha256(content) } });
    assert.deepEqual([again.status, JSON.parse(again.body).error.code], [409, 'check_running']);
    assert.equal((await tickets())[0]!.check.running, true);
    const another = await act(base, 'api/tickets/app/C-4/check', {});
    assert.deepEqual([another.status, JSON.parse(another.body).error.code], [409, 'check_running']);
    const deadline = Date.now() + 20_000;
    while ((await tickets())[0]!.check.running === true) {
      assert.ok(Date.now() < deadline, 'the check did not end');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual((await tickets())[0]!.check, { state: 'ready', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, nits: 1, ended_at: (await tickets())[0]!.check.ended_at, start_note: null });
    const view = JSON.parse((await fetchRaw(new URL('api/tickets/app/C-4/check', base))).body);
    assert.deepEqual([view.stale, view.check.output.verdict, Object.keys(view.check.output)[0]], [false, 'ready', 'paraphrase']);
    assert.equal((await reviewLog(env)).length, 1);
    const read = await taskCheck();
    assert.deepEqual([read.verdict, read.paraphrase, read.findings.length, read.model], ['ready', OUTPUT.paraphrase, 1, 'fake-model']);

    // The Task file changes: the check is stale, task_check has none for it, Start says so.
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-4', taskText('C-4', POINTS, 'Greet the reader twice.'), new JobStore(env.state));
    assert.deepEqual([(await tickets())[0]!.check.stale, (await tickets())[0]!.check.start_note], [true, 'stale']);
    assert.equal(JSON.parse((await fetchRaw(new URL('api/tickets/app/C-4/check', base))).body).stale, true);
    assert.equal((await taskCheck()).verdict, 'none');

    // Refusals: a draft, a missing ticket, the wrong method, a body with keys.
    await writeFile(join(repo, '.software-factory', 'C-5.md'), '---\nticket: C-5\ntitle: Draft\nbase: main\n---\n\n## Status: waiting for the Context owner\n');
    assert.equal(JSON.parse((await act(base, 'api/tickets/app/C-5/check', {})).body).error.code, 'task_draft');
    assert.equal((await act(base, 'api/tickets/app/C-404/check', {})).status, 404);
    assert.equal((await fetchRaw(new URL('api/tickets/app/C-404/check', base))).status, 404);
    assert.equal((await fetchRaw(new URL('api/tickets/app/C-4/check', base), { method: 'PUT' })).status, 405);
    assert.equal((await act(base, 'api/tickets/app/C-4/check', { force: true })).status, 400);
    // The check only advises: Start is not refused for a stale check.
    assert.equal((await act(base, 'api/tickets/app/C-4/start', {})).status, 200);
  } finally {
    await stop(served);
  }
});

test('sf check-task (SF-085): the config lock the check\'s sandbox left goes once the check ended, an event in the ticket\'s job log; kept while a job of the workspace runs', async () => {
  const { env, repo } = await checkEnv('check-lock', 'C-9', taskText('C-9', POINTS));
  const jobs = new JobStore(env.state);
  const created = new Date().toISOString();
  const job: Job = {
    workspace: 'app', ticket: 'C-9', branch: 'C-9-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'working', iteration: 0, session_id: null, mr: null, created_at: created, updated_at: created,
  };
  const lock = join(repo, '.git', 'config.lock');
  const staleLock = async (): Promise<void> => {
    await writeFile(lock, '');
    await chmod(lock, 0o444);
  };
  const removals = async (): Promise<unknown[]> => (await readFile(join(env.state, 'jobs', 'app', 'C-9', 'events.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)).filter((event) => event.type === 'sandbox_lock_removed').map((event) => event.path);
  // A job of the workspace in working: its sandbox may be using the lock.
  await jobs.write({ ...job, ticket: 'C-8', branch: 'C-8-x' });
  await staleLock();
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }, { output: OUTPUT }]);
  const kept = await runCli(env, ['check-task', 'app', 'C-9']);
  assert.equal(kept.code, 0, kept.stderr);
  assert.ok(existsSync(lock));

  // No job runs any more, but a process has the lock open (sf check-task scans the test's fake
  // /proc, SF-105): kept.
  await jobs.write({ ...job, ticket: 'C-8', branch: 'C-8-x', state: 'aborted' });
  await jobs.write({ ...job, state: 'ready_for_human_review' });
  const release = await holdOpen(env, lock);
  const held = await runCli(env, ['check-task', 'app', 'C-9']);
  assert.equal(held.code, 0, held.stderr);
  assert.ok(existsSync(lock));
  assert.deepEqual(await removals(), []);

  // Nobody holds it any more; the ticket's own job (not running) gets the event.
  await release();
  const removed = await runCli(env, ['check-task', 'app', 'C-9']);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(await removals(), [lock]);
});

// The images of the SF-065 tests.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

test('taskCheckSha256 (SF-065): the text\'s sha256 without images; with them the text, a newline and the sorted name:sha256 lines', () => {
  const text = taskText('C-1');
  assert.equal(taskCheckSha256(text, []), taskSha256(text));
  const images = [{ name: '2.png', sha256: 'b'.repeat(64) }, { name: '1.png', sha256: 'a'.repeat(64) }];
  const expected = sha(`${text}\n1.png:${'a'.repeat(64)}\n2.png:${'b'.repeat(64)}`);
  assert.equal(taskCheckSha256(text, images), expected);
  assert.equal(taskCheckSha256(text, [...images].reverse()), expected);
  assert.notEqual(taskCheckSha256(text, [images[0]!, { name: '1.png', sha256: 'c'.repeat(64) }]), expected);
  assert.equal(taskCheckSha256(text, [{ name: '1.png', sha256: 'missing' }]), sha(`${text}\n1.png:missing`));
});

test('the Task check with images (SF-065): the factory gives the referenced images as blocks; a changed image makes the check stale; a missing one fails the check without a session; archived, the images come from archive/', async () => {
  const env = await newEnv('check-images', { SF_REVIEW_MODEL: 'fake-checker', SF_TASK_CHECK_MAX_TURNS: '9' });
  const repo = await newRepo(env, 'check-images-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  await writeTask(workspace, 'C-10', taskText('C-10'), jobs);
  await addAttachment(workspace, 'C-10', PNG, jobs);
  await addAttachment(workspace, 'C-10', PNG, jobs, 'unused.png');
  const content = taskText('C-10', POINTS, 'Greet the reader as in ![the mockup](C-10/1.png).');
  await writeTask(workspace, 'C-10', content, jobs);
  await reviewScript(env, [{ output: OUTPUT }]);

  const run = await runCli(env, ['check-task', 'app', 'C-10']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.deepEqual(entry!.blocks, [
    { type: 'text', text: checkPrompt('C-10', content) },
    { type: 'text', text: 'Image C-10/1.png ("the mockup"), referenced in the Task file:' },
    { type: 'image', media_type: 'image/png', bytes: PNG.length, sha256: sha(PNG) },
  ]);
  const checkSha = taskCheckSha256(content, [{ name: '1.png', sha256: sha(PNG) }]);
  assert.notEqual(checkSha, taskSha256(content));
  const store = new CheckStore(env.state);
  assert.equal((await store.read('app', 'C-10', checkSha))?.status, 'checked');
  const checks = new TaskChecks({
    resolve: async () => workspace, claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: env.state, configDir: env.config, worktreeRoot: join(env.state, 'worktrees'),
  });
  assert.deepEqual([(await checks.view('app', 'C-10')).stale, (await checks.view('app', 'C-10')).current_sha256], [false, checkSha]);
  assert.equal((await checks.current('app', 'C-10')).record?.sha256, checkSha);

  // The image changes, the text does not: the check is stale, task_check has none for this version.
  const other = Buffer.concat([PNG, Buffer.from('-changed')]);
  await writeFile(join(repo, '.software-factory', 'C-10', '1.png'), other);
  assert.equal((await checks.view('app', 'C-10')).stale, true);
  assert.equal((await checks.current('app', 'C-10')).record, undefined);

  // A missing image: a failed check naming it, stored under name:missing; no session runs.
  await rm(join(repo, '.software-factory', 'C-10', '1.png'));
  const failed = await runCli(env, ['check-task', 'app', 'C-10']);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /Check failed: The Task file refers to images that cannot be used: C-10\/1\.png: missing\./);
  assert.equal((await reviewLog(env)).length, 1);
  const missingSha = taskCheckSha256(content, [{ name: '1.png', sha256: 'missing' }]);
  assert.deepEqual([(await store.read('app', 'C-10', missingSha))?.status, (await checks.view('app', 'C-10')).stale], ['failed', false]);

  // Archived with its images: the hash reads archive/C-10/, and the first check is current again.
  await writeFile(join(repo, '.software-factory', 'C-10', '1.png'), PNG);
  await mkdir(join(repo, '.software-factory', 'archive'), { recursive: true });
  await rename(join(repo, '.software-factory', 'C-10.md'), join(repo, '.software-factory', 'archive', 'C-10.md'));
  await rename(join(repo, '.software-factory', 'C-10'), join(repo, '.software-factory', 'archive', 'C-10'));
  const archived = await checks.view('app', 'C-10');
  assert.equal(archived.current_sha256, checkSha);
  // A referenced image missing from the archive enters as missing; the view never throws.
  await rm(join(repo, '.software-factory', 'archive', 'C-10', '1.png'));
  assert.equal((await checks.view('app', 'C-10')).current_sha256, missingSha);
});

// SF-317: the follow-up checks.

const PREVIOUS: CheckFinding[] = [
  finding('major', 'decision', '## Behaviour'),
  finding('blocker', 'missing', '## Tests'),
  finding('major', 'unclear', '## Goal'),
  finding('nit', 'overreach', '## Docs'),
];

test('SF_TASK_CHECK_FOLLOW_UP (SF-317): on by default (also empty) or off, anything else invalid; checkSettings carries it', () => {
  assert.equal(taskCheckFollowUpSetting({}), true);
  assert.equal(taskCheckFollowUpSetting({ SF_TASK_CHECK_FOLLOW_UP: '' }), true);
  assert.equal(taskCheckFollowUpSetting({ SF_TASK_CHECK_FOLLOW_UP: 'on' }), true);
  assert.equal(taskCheckFollowUpSetting({ SF_TASK_CHECK_FOLLOW_UP: 'off' }), false);
  assert.throws(() => taskCheckFollowUpSetting({ SF_TASK_CHECK_FOLLOW_UP: 'OFF' }), /SF_TASK_CHECK_FOLLOW_UP must be on or off/);
  const base = { HOME: temp, SF_GATE: 'off' };
  assert.equal(checkSettings(loadConfig(base), '/cfg').followUp, true);
  assert.equal(checkSettings(loadConfig({ ...base, SF_TASK_CHECK_FOLLOW_UP: 'off' }), '/cfg').followUp, false);
});

test('settleCheck of a follow-up (SF-317): an open F2 without a matching previous_id is added back, an F3 missing from previous counts as open, a resolved F1 and a restated F4 are not repeated; not_ready', () => {
  const output: FollowUpOutput = {
    paraphrase: 'p',
    previous: [
      { id: 'F1', status: 'resolved', note: 'The Behaviour section now says which.' },
      { id: 'F2', status: 'open', note: 'Still no test plan.' },
      { id: 'F4', status: 'open', note: 'Docs still named.' },
    ],
    findings: [
      { ...finding('nit', 'overreach', '## Docs'), problem: 'The Docs step is still not needed.', previous_id: 'F4' },
      { ...finding('nit', 'unclear', '## Title'), previous_id: null },
    ],
    files: [],
    verdict: 'ready',
  };
  const settled = settleCheck('', output, undefined, PREVIOUS);
  assert.deepEqual(settled.findings, [
    { ...finding('nit', 'overreach', '## Docs'), problem: 'The Docs step is still not needed.' },
    finding('nit', 'unclear', '## Title'),
    PREVIOUS[1],
    PREVIOUS[2],
  ]);
  assert.equal(settled.verdict, 'not_ready');
  // F2 answered open, F3 missing: each alone keeps the verdict not_ready.
  assert.equal(settleCheck('', { ...output, previous: [{ id: 'F1', status: 'resolved', note: '' }, { id: 'F2', status: 'resolved', note: '' }, { id: 'F4', status: 'resolved', note: '' }] }, undefined, PREVIOUS).findings.at(-1), PREVIOUS[2]);
  const onlyF2 = settleCheck('', { ...output, previous: [{ id: 'F1', status: 'resolved', note: '' }, { id: 'F2', status: 'open', note: '' }, { id: 'F3', status: 'resolved', note: '' }, { id: 'F4', status: 'resolved', note: '' }] }, undefined, PREVIOUS);
  assert.deepEqual([onlyF2.findings.includes(PREVIOUS[1]!), onlyF2.findings.includes(PREVIOUS[2]!), onlyF2.verdict], [true, false, 'not_ready']);
  // An id answered both ways counts as open; every one resolved and none restated: none kept.
  assert.deepEqual(openPrevious({ ...output, previous: [{ id: 'F1', status: 'resolved', note: '' }, { id: 'f1', status: 'open', note: '' }] }, [PREVIOUS[0]!]), [PREVIOUS[0]]);
  assert.deepEqual(openPrevious({ ...output, findings: [], previous: PREVIOUS.map((_item, index) => ({ id: `F${index + 1}`, status: 'resolved' as const, note: '' })) }, PREVIOUS), []);
  // A full check's output is unchanged by the follow-up part.
  assert.deepEqual(settleCheck('', OUTPUT), settleCheck('', OUTPUT, undefined, []));
  // The follow-up schema: the check's, previous after the paraphrase and a required previous_id.
  const schema = FOLLOW_UP_SCHEMA as { properties: Record<string, { items?: { required?: string[] } }>; required: string[] };
  assert.deepEqual(Object.keys(schema.properties), ['paraphrase', 'previous', 'findings', 'files', 'verdict']);
  assert.deepEqual(schema.required, ['paraphrase', 'previous', 'findings', 'files', 'verdict']);
  assert.deepEqual(schema.properties.findings!.items!.required, ['kind', 'severity', 'where', 'problem', 'expected', 'previous_id']);
  assert.deepEqual(schema.properties.previous!.items!.required, ['id', 'status', 'note']);
});

test('the follow-up prompt (SF-317): the full prompt plus its lines, the numbered previous findings and the diff before the full Task file', () => {
  const task = taskText('C-30');
  const full = checkPrompt('C-30', task);
  const diff = '--- a/.software-factory/C-30.md\n+++ b/.software-factory/C-30.md\n@@ -1 +1 @@\n-old\n+new';
  const prompt = checkPrompt('C-30', task, '', '', undefined, undefined, undefined, { findings: PREVIOUS.slice(0, 2), diff });
  assert.ok(prompt.endsWith(`<task_file path=".software-factory/C-30.md">\n${task.trimEnd()}\n</task_file>`));
  assert.ok(prompt.includes([
    '<previous_findings>',
    'F1 (kind: decision, severity: major, where: ## Behaviour)', '  problem: A major problem.', '  expected: Say which.',
    'F2 (kind: missing, severity: blocker, where: ## Tests)', '  problem: A blocker problem.', '  expected: Say which.',
    '</previous_findings>', '', '<task_file_diff>', diff, '</task_file_diff>', '', '<task_file path=".software-factory/C-30.md">',
  ].join('\n')), prompt);
  for (const line of FOLLOW_UP_LINES) {
    assert.ok(prompt.includes(`${line}\n`) && !full.includes(line));
  }
  // Without the follow-up part, nothing changes: the full prompt is the prompt minus those lines and blocks.
  const without = prompt.replace(`${FOLLOW_UP_LINES.join('\n')}\n`, '').replace(/<previous_findings>[\s\S]*<\/task_file_diff>\n\n/, '');
  assert.equal(without, full);
  assert.equal(changedLineCount(diff), 2);
  assert.equal(changedLineCount(`--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n--- b\n+++ c\n d`), 2);
});

// A work checkout with Task file ticket at text (scope: README.md, other files outside it), and the
// check store of its state.
async function planEnv(name: string): Promise<{ workspace: { name: string; readCheckout: string; workCheckout: string }; store: CheckStore; head: () => string; commit: (path: string) => Promise<string> }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await mkdir(join(repo, '.software-factory'), { recursive: true });
  const head = (): string => git(repo, 'rev-parse', 'HEAD').trim();
  const commit = async (path: string): Promise<string> => {
    await writeFile(join(repo, path), 'change\n', { flag: 'a' });
    git(repo, 'add', path);
    git(repo, 'commit', '-q', '-m', `change ${path}`);
    return head();
  };
  return { workspace: { name: 'app', readCheckout: repo, workCheckout: repo }, store: new CheckStore(env.state), head, commit };
}

// A Task text of exactly 100 lines (the final newline ending the last), scope README.md, with points; body lines
// "line <n>" from 1 on, each replaced by "changed <n>" when n is in changed, and the extra lines after.
function hundredLines(ticket: string, changed: readonly number[] = [], extra: readonly string[] = [], frontExtra = ''): string {
  const head = `---\nticket: ${ticket}\ntitle: A long Task\nbase: main\nscope: [README.md]\n${POINTS}${frontExtra}---\n\n# ${ticket}: A long Task\n\n`;
  const headLines = head.split('\n').length - 1;
  const body = Array.from({ length: 100 - headLines }, (_item, index) => (changed.includes(index + 1) ? `changed ${index + 1}` : `line ${index + 1}`));
  return `${head}${[...body, ...extra].join('\n')}\n`;
}

// A stored check of text: not_ready with PREVIOUS (or verdict), at commit, ending at endedAt.
function planRecord(ticket: string, sha256: string, commit: string, endedAt: string, verdict: 'ready' | 'not_ready' | 'failed' = 'not_ready', mode?: 'full' | 'follow_up'): CheckRecord {
  const output = verdict === 'failed' ? null : { paraphrase: 'p', findings: verdict === 'ready' ? [] : PREVIOUS, files: [], verdict };
  return {
    workspace: 'app', ticket, sha256, commit, status: output === null ? 'failed' : 'checked', output, error: output === null ? 'The check timed out.' : null,
    model: null, cost_usd: null, started_at: endedAt, ended_at: endedAt, ...(mode === undefined ? {} : { mode }),
  };
}

test('followUpPlan (SF-317): all of D-2 met gives a follow-up; each condition on its own gives a full check', async () => {
  const { workspace, store, head, commit } = await planEnv('follow-up-plan');
  const old = hundredLines('C-31');
  const revised = hundredLines('C-31', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  await writeFile(join(workspace.workCheckout, '.software-factory', 'C-31.md'), revised);
  const at = head();
  const put = async (record: CheckRecord, text?: string): Promise<void> => {
    await store.write(record, text);
  };
  const plan = (commitNow = at, task = revised, primary: PrimaryExecutor = 'claude'): ReturnType<typeof followUpPlan> => followUpPlan(store, workspace, 'C-31', task, [], commitNow, primary);

  // No previous check: full.
  assert.equal(await plan(), undefined);
  // A not_ready Claude check with its text kept, at the same commit, 40% changed: a follow-up.
  await put(planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z'), old);
  const ok = await plan();
  assert.equal(ok?.of.sha256, taskSha256(old));
  assert.deepEqual(ok?.findings, PREVIOUS);
  assert.equal(changedLineCount(ok!.diff), 40);
  assert.match(ok!.diff, /^--- a\/\.software-factory\/C-31\.md\n\+\+\+ b\/\.software-factory\/C-31\.md\n@@/);
  assert.equal(await plan(at, revised, 'codex'), undefined);
  // 41%: full.
  assert.equal(await plan(at, hundredLines('C-31', Array.from({ length: 20 }, (_item, index) => index + 1), ['one more'])), undefined);
  // The same text: no diff, full.
  assert.equal(await plan(at, old), undefined);
  // The base moved outside the scope: still a follow-up; into the scope: full.
  const outside = await commit('other.txt');
  assert.equal((await plan(outside))?.of.sha256, taskSha256(old));
  assert.equal(await plan(await commit('README.md')), undefined);
  // A commit Git does not know: full.
  await put(planRecord('C-31', taskSha256(old), 'f'.repeat(40), '2026-11-23T08:00:00.000Z'), old);
  assert.equal(await plan(), undefined);
  // A ready, then a failed previous check: full.
  await put(planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z', 'ready'), old);
  assert.equal(await plan(), undefined);
  await put(planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z', 'failed'), old);
  assert.equal(await plan(), undefined);
  // Not ready through its Codex part only: the Claude check was ready, full.
  await put({ ...planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z', 'ready'), codex: { reason: 'r', status: 'checked', output: { paraphrase: 'p', findings: PREVIOUS, files: [], verdict: 'not_ready' }, error: null, model: null, tokens: null, started_at: '', ended_at: '' } as unknown as CheckRecord['codex'] }, old);
  assert.equal(await plan(), undefined);
  // Back to not_ready, its text not kept: full.
  await put(planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z'), old);
  assert.notEqual(await plan(), undefined);
  await rm(store.taskPath('app', 'C-31', taskSha256(old)));
  assert.equal(await plan(), undefined);

  // The previous two records both follow-ups: full; a full one before the last follow-up: a follow-up.
  const older = hundredLines('C-31', [50]);
  await put(planRecord('C-31', taskSha256(older), at, '2026-11-23T07:00:00.000Z', 'not_ready', 'follow_up'), older);
  await put(planRecord('C-31', taskSha256(old), at, '2026-11-23T08:00:00.000Z', 'not_ready', 'follow_up'), old);
  assert.equal(await plan(), undefined);
  await put(planRecord('C-31', taskSha256(older), at, '2026-11-23T07:00:00.000Z', 'not_ready', 'full'), older);
  assert.equal((await plan())?.of.sha256, taskSha256(old));
  // The newest record is another version's: that one is the previous check.
  const newest = hundredLines('C-31', [60]);
  await put(planRecord('C-31', taskSha256(newest), at, '2026-11-23T09:00:00.000Z', 'ready'), newest);
  assert.equal(await plan(), undefined);
});

test('followUpPlan reuses a Codex check only when Codex is still primary', async () => {
  const { workspace, store, head } = await planEnv('follow-up-codex-plan');
  const old = hundredLines('C-32');
  const revised = hundredLines('C-32', [1]);
  const at = head();
  const record = { ...planRecord('C-32', taskSha256(old), at, '2026-11-23T08:00:00.000Z'), executor: 'codex' as const };
  await store.write(record, old);
  assert.equal(await followUpPlan(store, workspace, 'C-32', revised, [], at, 'claude'), undefined);
  assert.deepEqual((await followUpPlan(store, workspace, 'C-32', revised, [], at, 'codex'))?.findings, PREVIOUS);
});

test('followUpPlan (SF-317): a changed builds_on chain gives a full check', async () => {
  const { workspace, store, head } = await planEnv('follow-up-chain');
  const dir = join(workspace.workCheckout, '.software-factory');
  await writeFile(join(dir, 'C-40.md'), taskText('C-40'));
  const old = hundredLines('C-41', [], [], 'builds_on: C-40\n');
  const revised = hundredLines('C-41', [1], [], 'builds_on: C-40\n');
  const chain = async (): Promise<string[]> => chainLines(await buildsOnChain(workspace, 'C-41', revised));
  const oldSha = taskCheckSha256(old, [], chainLines(await buildsOnChain(workspace, 'C-41', old)));
  assert.notEqual(oldSha, taskSha256(old));
  await store.write(planRecord('C-41', oldSha, head(), '2026-11-23T08:00:00.000Z'), old);
  assert.equal((await followUpPlan(store, workspace, 'C-41', revised, await chain(), head(), 'claude'))?.of.sha256, oldSha);
  await writeFile(join(dir, 'C-40.md'), taskText('C-40', '', 'Greet the reader twice.'));
  assert.equal(await followUpPlan(store, workspace, 'C-41', revised, await chain(), head(), 'claude'), undefined);
});

test('CheckStore keeps the checked Task text (SF-317): .task.md beside the record, 0600, by write and writeUnless; none when cancelled; records() ignores it', async () => {
  const store = new CheckStore(join(temp, 'task-text-store'));
  const text = taskText('C-1');
  const one = record(taskSha256(text), '2026-11-23T08:00:00.000Z');
  await store.write(one, text);
  const path = store.taskPath('app', 'C-1', one.sha256);
  assert.equal(path, store.path('app', 'C-1', one.sha256).replace(/\.json$/, '.task.md'));
  assert.equal(await readFile(path, 'utf8'), text);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await store.checkedTask(one), text);
  assert.deepEqual((await store.records('app', 'C-1')).length, 1);
  const two = record('b'.repeat(64), '2026-11-23T09:00:00.000Z');
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(await store.writeUnless(two, cancelled.signal, 'cancelled text'), undefined);
  assert.equal(await store.checkedTask(two), undefined);
  assert.equal(await store.writeUnless(two, new AbortController().signal, 'second text'), store.path('app', 'C-1', two.sha256));
  assert.equal(await store.checkedTask(two), 'second text');
  assert.equal((await stat(store.taskPath('app', 'C-1', two.sha256))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(dirname(path))).sort(), [`${'b'.repeat(16)}.json`, `${'b'.repeat(16)}.task.md`, basename(store.path('app', 'C-1', one.sha256)), basename(path)].sort());
});

// Runs fn with HOME, PATH and TMPDIR of env, as an sf process of env gets them: a session in this
// process runs the fake Claude and Codex of env, and the check's worktree goes under the test run's
// own temporary folder, never the machine's (a sandbox that runs the tests may mask that one).
const AS_ENV = ['HOME', 'PATH', 'TMPDIR'] as const;
async function asEnv<T>(env: Env, fn: () => Promise<T>): Promise<T> {
  const saved = AS_ENV.map((name) => [name, process.env[name]] as const);
  const given = processEnv(env);
  for (const name of AS_ENV) {
    process.env[name] = given[name];
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test('the follow-up end to end (SF-317): a first and a manual check are full, a revised not_ready Task\'s automatic re-check is a follow-up with Codex on the full prompt; an open finding stays; the setting off is full', async () => {
  const extra = { SF_REVIEW_MODEL: 'fake-checker', SF_TASK_CHECK_MAX_TURNS: '9', SF_TASK_CHECK_CODEX: 'auto', SF_GATE: 'codex', SF_CODEX: fakeCodex };
  const env = await newEnv('follow-up-e2e', extra);
  const repo = await newRepo(env, 'follow-up-e2e-repo', false);
  const workspace = { name: 'app', readCheckout: repo, workCheckout: repo };
  const jobs = new JobStore(env.state);
  const v1 = hundredLines('C-50');
  await writeTask(workspace, 'C-50', v1, jobs);
  const settings = checkSettings(loadConfig(processEnv(env)), env.config);
  assert.equal(settings.followUp, true);
  const checks = new TaskChecks({ ...settings, resolve: async () => workspace });
  const auto = async (): Promise<CheckRecord | undefined> => asEnv(env, async () => (await checks.startAuto('app', 'C-50', new AbortController().signal)).ended);
  const notReady: CheckOutput = { paraphrase: 'p', findings: PREVIOUS.slice(0, 3), files: [{ path: 'README.md', action: 'modify' }], verdict: 'not_ready' };
  const codexReady: CheckOutput = { paraphrase: 'p', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };

  // The first check: full, its text kept.
  await reviewScript(env, [{ output: notReady }]);
  await codexScript(env, [{ output: codexReady }, { output: codexReady }, { output: codexReady }, { output: codexReady }]);
  // The newest session of the fake Claude.
  const latest = async (): Promise<Awaited<ReturnType<typeof reviewLog>>[number]> => (await reviewLog(env)).at(-1)!;
  const first = await auto();
  assert.deepEqual([first?.status, first?.mode, first?.follow_up_of, first?.output?.verdict], ['checked', 'full', undefined, 'not_ready'], first?.error ?? undefined);
  assert.equal(await checks.store.checkedTask(first!), v1);
  let entry = await latest();
  assert.equal(entry.prompt, checkPrompt('C-50', v1));

  // Revised: the automatic re-check is a follow-up. F1 resolved, F2 open and restated, F3 left out.
  const v2 = hundredLines('C-50', [1, 2]);
  await writeTask(workspace, 'C-50', v2, jobs);
  const previous = [{ id: 'F1', status: 'resolved', note: 'Says which now.' }, { id: 'F2', status: 'open', note: 'Still no tests.' }];
  await reviewScript(env, [{ output: { paraphrase: 'p2', previous, findings: [{ ...PREVIOUS[1]!, problem: 'Still no test plan.', previous_id: 'F2' }], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' } }]);
  const second = await auto();
  entry = await latest();
  assert.ok(entry.prompt.includes('<previous_findings>\nF1 (kind: decision, severity: major, where: ## Behaviour)'), entry.prompt);
  assert.ok(entry.prompt.includes('F3 (kind: unclear, severity: major, where: ## Goal)'));
  assert.ok(entry.prompt.includes('<task_file_diff>\n--- a/.software-factory/C-50.md\n+++ b/.software-factory/C-50.md\n@@'));
  assert.ok(entry.prompt.includes('-line 1\n-line 2\n+changed 1\n+changed 2'));
  assert.ok(entry.prompt.endsWith(`<task_file path=".software-factory/C-50.md">\n${v2.trimEnd()}\n</task_file>`));
  assert.deepEqual(JSON.parse(option(entry.argv, 'json-schema')!), FOLLOW_UP_SCHEMA);
  assert.deepEqual([option(entry.argv, 'max-turns'), option(entry.argv, 'model'), option(entry.argv, 'tools')], ['9', 'fake-checker', 'Read,Grep,Glob']);
  // Codex: the full prompt and the check's schema, as ever.
  const codexRuns = await codexLog(env);
  assert.equal(codexRuns.length, 2);
  assert.equal(codexRuns.at(-1)!.prompt, codexCheckPrompt(checkPrompt('C-50', v2)));
  assert.equal(second?.codex?.status, 'checked');
  // The record: follow_up of the first, the answers, the restated F2 and the open F3 added back.
  assert.deepEqual([second?.status, second?.mode, second?.follow_up_of, second?.previous], ['checked', 'follow_up', first!.sha256, previous]);
  assert.deepEqual(second?.output?.findings, [{ ...PREVIOUS[1]!, problem: 'Still no test plan.' }, PREVIOUS[2]]);
  assert.equal(second?.output?.verdict, 'not_ready');
  assert.equal(await checks.store.checkedTask(second!), v2);

  // A manual Check of a revised version: full, though it meets the rest.
  const v3 = hundredLines('C-50', [1, 2, 3]);
  await writeTask(workspace, 'C-50', v3, jobs);
  await reviewScript(env, [{ output: notReady }]);
  await asEnv(env, async () => {
    await checks.start('app', 'C-50');
    const deadline = Date.now() + 60_000;
    while (checks.isRunning('app', 'C-50')) {
      assert.ok(Date.now() < deadline, 'the manual check did not end');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  entry = await latest();
  assert.equal(entry.prompt, checkPrompt('C-50', v3));
  const manual = await checks.store.last('app', 'C-50');
  assert.deepEqual([manual?.sha256, manual?.mode, manual?.output?.verdict], [taskSha256(v3), 'full', 'not_ready']);
  assert.equal(await checks.store.checkedTask(manual!), v3);

  // The setting off: an automatic re-check that meets the rest is full.
  const v4 = hundredLines('C-50', [1, 2, 3, 4]);
  await writeTask(workspace, 'C-50', v4, jobs);
  await reviewScript(env, [{ output: notReady }]);
  const off = new TaskChecks({ ...checkSettings(loadConfig({ ...processEnv(env), SF_TASK_CHECK_FOLLOW_UP: 'off' }), env.config), resolve: async () => workspace });
  const fourth = await asEnv(env, async () => (await off.startAuto('app', 'C-50', new AbortController().signal)).ended);
  entry = await latest();
  assert.equal(entry.prompt, checkPrompt('C-50', v4));
  assert.deepEqual([fourth?.mode, fourth?.follow_up_of], ['full', undefined]);
});

test('sf check-task (SF-317): keeps the checked text beside the record, 0600; a re-check of a revised not_ready Task is full', async () => {
  const v1 = hundredLines('C-51');
  const { env, repo } = await checkEnv('check-cli-follow-up', 'C-51', v1);
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }]);
  assert.equal((await runCli(env, ['check-task', 'app', 'C-51'])).code, 0);
  const store = new CheckStore(env.state);
  const text = store.taskPath('app', 'C-51', taskSha256(v1));
  assert.equal(await readFile(text, 'utf8'), v1);
  assert.equal((await stat(text)).mode & 0o777, 0o600);
  const v2 = hundredLines('C-51', [1]);
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-51', v2, new JobStore(env.state));
  assert.equal((await runCli(env, ['check-task', 'app', 'C-51'])).code, 0);
  const entry = (await reviewLog(env)).at(-1);
  assert.equal(entry!.prompt, checkPrompt('C-51', v2));
  assert.equal((await store.last('app', 'C-51'))?.mode, 'full');
});

// --- Proposed points (SF-379).

const REASON = 'Two modules and their tests.';

test('the estimating schemas (SF-379): points_estimate required and nullable in both, a strict pair of each value of the scale with split false or null with split true, a one-line reason of 1-240; the parser takes it left out', () => {
  for (const schema of [ESTIMATE_CHECK_SCHEMA, ESTIMATE_FOLLOW_UP_SCHEMA]) {
    assert.equal(schema.$schema, undefined);
    assert.ok((schema.required as string[]).includes('points_estimate'));
    const variants = ((schema.properties as Record<string, { anyOf: Array<Record<string, any>> }>).points_estimate!.anyOf);
    assert.ok(variants.some((variant) => variant.type === 'null'));
    const numeric = variants.find((variant) => variant.properties?.split?.const === false)!;
    assert.deepEqual([numeric.properties.points.enum, numeric.additionalProperties, [...numeric.required].sort()], [[1, 2, 3, 5, 8, 13], false, ['points', 'reason', 'split']]);
    const split = variants.find((variant) => variant.properties?.split?.const === true)!;
    assert.deepEqual([split.properties.points.type, split.additionalProperties], ['null', false]);
  }
  // The schemas of a check that asks for no estimate have none.
  assert.equal((CHECK_SCHEMA.properties as Record<string, unknown>).points_estimate, undefined);
  assert.equal((FOLLOW_UP_SCHEMA.properties as Record<string, unknown>).points_estimate, undefined);
  assert.deepEqual(checkSchemas(false, false).schema, CHECK_SCHEMA);
  assert.deepEqual(checkSchemas(true, false).schema, FOLLOW_UP_SCHEMA);
  const parse = (estimate: unknown): boolean => checkSchemas(false, true).output.safeParse({ ...OUTPUT, points_estimate: estimate }).success;
  for (const points of [1, 2, 3, 5, 8, 13]) {
    assert.ok(parse({ points, split: false, reason: REASON }), String(points));
  }
  assert.ok(parse(null) && parse({ points: null, split: true, reason: 'Too big.' }) && parse({ points: 13, split: false, reason: 'x'.repeat(240) }));
  assert.ok(checkSchemas(false, true).output.safeParse(OUTPUT).success, 'left out');
  for (const bad of [
    { points: 4, split: false, reason: REASON }, { points: 21, split: false, reason: REASON }, { points: 5, split: true, reason: REASON }, { points: null, split: false, reason: REASON },
    { points: 5, split: false, reason: '' }, { points: 5, split: false, reason: '   ' }, { points: 5, split: false, reason: 'one\ntwo' }, { points: 5, split: false, reason: 'one\rtwo' },
    { points: 5, split: false, reason: 'one two' }, { points: 5, split: false, reason: 'x'.repeat(241) }, { points: 5, split: false }, { points: 5, split: false, reason: REASON, extra: 1 }, '5',
  ]) {
    assert.ok(!parse(bad), JSON.stringify(bad));
  }
  assert.ok(checkSchemas(true, true).output.safeParse({ paraphrase: 'p', previous: [], findings: [], files: [], verdict: 'ready', points_estimate: { points: 3, split: false, reason: REASON } }).success);
  assert.ok(POINTS_INSTRUCTION.includes('1, 2, 3, 5, 8, 13') && POINTS_INSTRUCTION.includes('larger than 13'));
});

test('proposalSource, proposalOf and proposalFor (SF-379): no front matter, explicit points, Jira provenance; the redacted, cut reason and the id; only a successful record of the exact text that the source still gives', () => {
  const source = (task: string): string => proposalSource(task, 'C-1');
  assert.equal(source(taskText('C-1')), 'claude');
  assert.equal(source('# C-1: Greet the reader\n\nGreet the reader in README.md.\n'), 'none', 'no front matter');
  assert.equal(source(taskText('C-1', 'points: 5\n')), 'none');
  assert.equal(source(taskText('C-1', 'points:\n')), 'none');
  assert.equal(source(taskText('C-1', 'points: 4\n')), 'none');
  assert.equal(source(taskText('C-1', '# Jira estimate C-1: 3\n')), 'none');
  assert.equal(source(taskText('C-1', '# Jira estimate C-1: 13\n')), 'none');
  assert.equal(source(taskText('C-1', '# Jira estimate C-1: 13.5\n')), 'jira_split');
  assert.equal(source(taskText('C-1', '# Jira estimate C-1: 21\n')), 'jira_split');
  assert.equal(source(taskText('C-1', '# Jira estimate OTHER-1: 21\n')), 'claude', 'another issue\'s estimate');
  assert.equal(source(taskText('C-1', 'points: 5\n# Jira estimate C-1: 21\n')), 'none');

  const task = taskText('C-1');
  const at = '2026-12-12T10:00:00.000Z';
  const redactor = new Redactor({ cwd: '/nowhere', env: { SECRET: 'abcdefgh' } });
  const proposal = proposalOf('claude', { points: 5, split: false, reason: `Uses sk-${'a'.repeat(20)} twice.` }, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor)!;
  assert.deepEqual(proposal, {
    points: 5, split: false, reason: 'Uses [redacted] twice.', sha256: taskSha256(task),
    proposal_id: createHash('sha256').update(JSON.stringify(['f'.repeat(64), at, 5, 'Uses [redacted] twice.']), 'utf8').digest('hex'),
  });
  assert.match(proposal.proposal_id!, /^[0-9a-f]{64}$/);
  // A redaction that makes it longer is cut to 240.
  const long = proposalOf('claude', { points: 8, split: false, reason: 'abcdefgh '.repeat(26).trim() }, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor)!;
  assert.equal(long.reason.length, MAX_POINTS_REASON);
  assert.equal(long.proposal_id, proposalId('f'.repeat(64), at, 8, long.reason));
  assert.deepEqual(proposalOf('claude', { points: null, split: true, reason: 'Too big.' }, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor), { points: null, split: true, reason: 'Too big.', sha256: taskSha256(task), proposal_id: null });
  assert.equal(proposalOf('claude', null, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor), undefined);
  assert.equal(proposalOf('claude', undefined, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor), undefined);
  assert.equal(proposalOf('none', { points: 5, split: false, reason: REASON }, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor), undefined);
  assert.deepEqual(proposalOf('jira_split', { points: 5, split: false, reason: REASON }, task, { sha256: 'f'.repeat(64), ended_at: at }, redactor), { points: null, split: true, reason: JIRA_SPLIT_REASON, sha256: taskSha256(task), proposal_id: null });
  assert.equal(JIRA_SPLIT_REASON, 'Jira estimate exceeds 13 points.');

  const stored = { ...record(taskSha256(task), at), ticket: 'C-1', points_proposal: proposalOf('claude', { points: 5, split: false, reason: REASON }, task, { sha256: taskSha256(task), ended_at: at }, redactor)! };
  assert.deepEqual(proposalFor(stored, task, 'claude'), stored.points_proposal);
  assert.equal(proposalFor(stored, `${task}More.\n`, 'claude'), undefined, 'another text');
  assert.equal(proposalFor(stored, task, 'none'), undefined, 'not eligible now');
  assert.equal(proposalFor(stored, task, 'jira_split'), undefined, 'not the Jira advice');
  assert.equal(proposalFor({ ...stored, status: 'failed', output: null }, task, 'claude'), undefined, 'failed');
  assert.equal(proposalFor({ ...stored, ended_at: '2026-12-12T11:00:00.000Z' }, task, 'claude'), undefined, 'its id is of another end');
  assert.equal(proposalFor({ ...stored, points_proposal: { ...stored.points_proposal, points: 8 } }, task, 'claude'), undefined, 'its id is of other points');
  assert.equal(proposalFor({ ...stored, points_proposal: undefined }, task, 'claude'), undefined, 'legacy');
  assert.equal(proposalFor(undefined, task, 'claude'), undefined);
});

test('sf check-task of a Task without points (SF-379), in a workspace whose engine file says classic: the estimate instruction and schema; the redacted proposal on a not_ready record with its verdict and cost; printed with both digests; task_check and the dashboard view show it while it counts', async () => {
  const content = taskText('C-60');
  const { env, repo } = await checkEnv('check-points', 'C-60', content);
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'classic', revision: 0, history: [] }), { mode: 0o600 });
  await reviewScript(env, [{ output: { ...OUTPUT, points_estimate: { points: 5, split: false, reason: `Two modules, sk-${'a'.repeat(20)} aside, and tests.` } } }]);
  const run = await runCli(env, ['check-task', 'app', 'C-60']);
  assert.equal(run.code, 0, run.stderr);
  const [entry] = await reviewLog(env);
  assert.equal(entry!.prompt, `${checkPrompt('C-60', content)}${POINTS_INSTRUCTION}`);
  assert.deepEqual(JSON.parse(option(entry!.argv, 'json-schema')!), ESTIMATE_CHECK_SCHEMA);
  const stored = (await new CheckStore(env.state).read('app', 'C-60', taskSha256(content)))!;
  const reason = 'Two modules, [redacted] aside, and tests.';
  const id = proposalId(stored.sha256, stored.ended_at, 5, reason);
  assert.deepEqual(stored.points_proposal, { points: 5, split: false, reason, sha256: taskSha256(content), proposal_id: id });
  assert.deepEqual([stored.status, stored.output?.verdict, stored.cost_usd, Object.keys(stored.output!)], ['checked', 'not_ready', 0.0456, ['paraphrase', 'findings', 'files', 'verdict']]);
  assert.ok(run.stdout.includes(`\nPoints proposed: 5: ${reason}\n  sha256 ${taskSha256(content)}\n  proposal ${id}\n\nVerdict: not ready (1 blocker, 1 major, 1 nit)`), run.stdout);
  const served = await serve(env);
  try {
    const taskCheck = async (): Promise<Record<string, any>> => (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'C-60' } })).structuredContent as Record<string, any>;
    const view = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/tickets/app/C-60/check', served.dashboard!))).body);
    const read = await taskCheck();
    assert.deepEqual([read.verdict, read.sha256, read.points_proposal], ['not_ready', taskSha256(content), stored.points_proposal]);
    assert.deepEqual((await view()).points_proposal, stored.points_proposal);
    // A new revision: its check has none, the old record's proposal is not shown for it.
    await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-60', taskText('C-60', '', 'Greet the reader twice.'), new JobStore(env.state));
    assert.equal((await taskCheck()).points_proposal, undefined);
    assert.equal('points_proposal' in (await view()), false);
  } finally {
    await stop(served);
  }
});

test('sf check-task (SF-379): a Jira estimate above 13 sends no instruction and stores the factory\'s split advice, shown by task_check and the view; within 13, explicit points, no estimate, a null one, Claude\'s split advice; a malformed estimate or a failed check stores none', async () => {
  const jira = taskText('C-61', '# Jira estimate C-61: 21\n');
  const { env, repo } = await checkEnv('check-points-jira', 'C-61', jira);
  const put = (ticket: string, text: string): Promise<unknown> => writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, text, new JobStore(env.state));
  await reviewScript(env, [
    { output: { ...OUTPUT, findings: [] } }, // C-61, Jira 21
    { output: OUTPUT }, // C-62, Jira 3
    { output: OUTPUT }, // C-63, points: 3
    { output: OUTPUT }, // C-64, left out
    { output: { ...OUTPUT, points_estimate: null } }, // C-64, null
    { output: { ...OUTPUT, points_estimate: { points: null, split: true, reason: 'Four features at once.' } } }, // C-64, Claude's split advice
    { output: { ...OUTPUT, points_estimate: { points: 4, split: false, reason: REASON } } }, // C-64, malformed
    { subtype: 'error_max_turns', errors: ['turn limit reached'] }, // C-64, failed
  ]);
  const check = async (ticket: string): Promise<{ stdout: string; record: CheckRecord }> => {
    const run = await runCli(env, ['check-task', 'app', ticket]);
    const text = await readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');
    return { stdout: run.stdout, record: (await new CheckStore(env.state).read('app', ticket, taskSha256(text)))! };
  };
  const split = await check('C-61');
  const [first] = await reviewLog(env);
  assert.equal(first!.prompt, checkPrompt('C-61', jira));
  assert.deepEqual(JSON.parse(option(first!.argv, 'json-schema')!), CHECK_SCHEMA);
  assert.deepEqual(split.record.points_proposal, { points: null, split: true, reason: 'Jira estimate exceeds 13 points.', sha256: taskSha256(jira), proposal_id: null });
  assert.equal(split.record.output?.verdict, 'ready');
  assert.ok(split.stdout.includes('\nPoints: split advised (above 13): Jira estimate exceeds 13 points.\n'), split.stdout);
  assert.ok(!split.stdout.includes('proposal '));

  for (const [ticket, front] of [['C-62', '# Jira estimate C-62: 3\n'], ['C-63', 'points: 3\n'], ['C-64', '']] as const) {
    await put(ticket, taskText(ticket, front));
    const { record: none, stdout } = await check(ticket);
    const entry = (await reviewLog(env)).at(-1)!;
    assert.equal(entry.prompt, front === '' ? `${checkPrompt(ticket, taskText(ticket, front))}${POINTS_INSTRUCTION}` : checkPrompt(ticket, taskText(ticket, front)), ticket);
    assert.deepEqual([none.status, none.points_proposal, stdout.includes('Points')], ['checked', undefined, false], ticket);
  }
  assert.equal((await check('C-64')).record.points_proposal, undefined, 'null');
  assert.deepEqual((await check('C-64')).record.points_proposal, { points: null, split: true, reason: 'Four features at once.', sha256: taskSha256(taskText('C-64')), proposal_id: null });
  const malformed = await check('C-64');
  assert.deepEqual([malformed.record.status, malformed.record.points_proposal], ['failed', undefined]);
  assert.match(malformed.record.error!, /^The check returned an invalid output: /);
  const failed = await check('C-64');
  assert.deepEqual([failed.record.status, failed.record.points_proposal], ['failed', undefined]);

  // The split advice after the commit: task_check and the view show it for the current text.
  const served = await serve(env);
  try {
    const read = (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'C-61' } })).structuredContent as Record<string, any>;
    assert.deepEqual(read.points_proposal, split.record.points_proposal);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets/app/C-61/check', served.dashboard!))).body).points_proposal, split.record.points_proposal);
    assert.equal(((await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'C-64' } })).structuredContent as Record<string, any>).points_proposal, undefined);
  } finally {
    await stop(served);
  }
});

test('a cancelled check (SF-379) proposes no points: runTaskCheck with an aborted signal is failed, cancelled, without a proposal', async () => {
  const { env, repo } = await checkEnv('check-points-cancel', 'C-65', taskText('C-65'));
  const controller = new AbortController();
  controller.abort();
  const run = await runTaskCheck({ name: 'app', readCheckout: repo, workCheckout: repo }, 'C-65', taskText('C-65'), {
    claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: env.state, configDir: env.config, worktreeRoot: join(env.home, 'worktrees'), signal: controller.signal,
  });
  assert.deepEqual([run.record.status, run.cancelled, 'points_proposal' in run.record], ['failed', true, false]);
});
