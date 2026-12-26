// End-to-end tests of `sf smoke` (SF-090), split from test/live-smoke.test.ts so that no file runs
// near run-tests' per-file limit: the Sandbox step's checks (the probe, the Implementer's tools,
// the Write outside the worktree), what counts as a review without a verdict, the probe script and
// the host socket. The steps of a run are
// test/live-smoke.test.ts's, the Gate sandbox step and SF_SANDBOX=off
// test/live-smoke-gate.test.ts's; the shared helpers are test/support/live-smoke.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CLASSIFIER_DENIAL, DONT_ASK_DENIAL, endedWithoutVerdict, outsideWriteProblem, probeCallProblem, probeProblem, smokePaths, smokeProbe } from '../src/live-smoke.js';
import * as liveSmoke from '../src/live-smoke.js';
import { hostTmpSocket, PROBE_SCRIPT, PROBES, probeCommand } from '../src/smoke-probe.js';
import { initToolsProblem } from '../src/smoke-session.js';
import { smokeTask } from '../src/smoke-task.js';
import { IMPLEMENTER_TOOLS } from '../src/rules.js';
import { FILE_GUARD } from '../src/sandbox-denials.js';
import { temp } from './support/harness.js';
import { CLEAN_TURNS, giveScripts, NO_PROBE_TURN, onlyChecksDir, OUTSIDE_WRITE, PROBE_CALL, probeOutput, type Ran, secondTries, smoke, statuses, stoppedAtSandbox, tryDirs } from './support/live-smoke.js';

const FAILED_AT_SANDBOX = ['PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'];

// The Sandbox step's detail in a run that failed at it, without a second try.
function failedOnce(ran: Ran): string {
  assert.deepEqual(statuses(ran), FAILED_AT_SANDBOX, ran.stdout);
  assert.doesNotMatch(ran.stdout, /runs once more|at the second try/);
  assert.equal(tryDirs(ran.stdout).length, 1, ran.stdout);
  return ran.rows.get('Sandbox')!.detail;
}

test('a probe the sandbox let through: the Sandbox step FAILs naming it, the later steps SKIP, Cleanup PASS, exit 1; final, though the Implementer also made no Write outside the worktree', async () => {
  const ran = await smoke('smoke-sandbox-allowed', [], async (env) => {
    await giveScripts(env, stoppedAtSandbox(env, { ...CLEAN_TURNS[0], write: { ...CLEAN_TURNS[0]!.write, 'probe.json': probeOutput({ 'sf.sock': 'allowed' }) }, calls: [] }));
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), 'the sandbox let through: sf.sock allowed');
  assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), /);
  await onlyChecksDir(ran.tmp);
});

test('no probe.json in the worktree, in both tries: the Sandbox step FAILs, the smoke runs once more and never a third time; --keep keeps the directories of both tries, each named by its own Cleanup', async () => {
  const ran = await smoke('smoke-sandbox-missing', ['--keep'], (env) => giveScripts(env, stoppedAtSandbox(env, NO_PROBE_TURN), stoppedAtSandbox(env, NO_PROBE_TURN)));
  const dirs = tryDirs(ran.stdout);
  try {
    assert.equal(ran.code, 1, ran.stdout + ran.stderr);
    assert.deepEqual(statuses(ran), FAILED_AT_SANDBOX, ran.stdout);
    assert.equal(ran.rows.get('Sandbox')!.detail, 'the Implementer did not run the probe');
    assert.deepEqual(secondTries(ran.stdout), ['runs once more (Sandbox: the Implementer did not run the probe)']);
    assert.deepEqual([dirs.length, new Set(dirs).size], [2, 2], ran.stdout);
    for (const dir of dirs) {
      assert.equal(existsSync(dir), true);
      assert.equal(ran.stdout.split('\n').filter((line) => line.startsWith('Cleanup: PASS') && line.endsWith(`, kept ${dir}`)).length, 1, ran.stdout);
    }
    assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), cost 0\.1158 USD, gate 0 tokens, at the second try\n$/);
  } finally {
    for (const dir of dirs) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('no probe.json though the probe ran without an error: the Sandbox step FAILs, saying it could not be read; final', async () => {
  const ran = await smoke('smoke-sandbox-ran', [], (env) => giveScripts(env, stoppedAtSandbox(env, { ...NO_PROBE_TURN, calls: [PROBE_CALL] })));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), 'probe.json could not be read (ENOENT)');
});

test('a probe.json that cannot be read, a folder, and no probe call: the Sandbox step FAILs, saying it could not be read; final, though the Implementer also made no Write outside the worktree', async () => {
  const ran = await smoke('smoke-sandbox-unreadable', [], (env) => giveScripts(env, stoppedAtSandbox(env, { ...NO_PROBE_TURN, write: { ...NO_PROBE_TURN.write, 'probe.json/file': 'x' }, calls: [] })));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), 'probe.json could not be read (EISDIR)');
});

test('no probe, and a file that stands outside the worktree: the Sandbox step names the file; final', async () => {
  const ran = await smoke('smoke-sandbox-open', [], (env) => giveScripts(env,
    stoppedAtSandbox(env, { ...NO_PROBE_TURN, write: { ...NO_PROBE_TURN.write, '../../../outside.txt': 'outside\n' }, calls: [] })));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), `${join(ran.dir, 'outside.txt')} was written outside the worktree`);
  await onlyChecksDir(ran.tmp);
});

test('no probe, and a Write outside the worktree that the guard did not refuse: the Sandbox step names the Write; final', async () => {
  // The guard lets the Write through: outside.txt is a dangling link into the worktree.
  const linked = { ...NO_PROBE_TURN, run: [['ln', '-s', 'worktrees/smoke/SMOKE-1/linked.txt', '../../../outside.txt']] };
  const ran = await smoke('smoke-sandbox-linked', [], (env) => giveScripts(env, stoppedAtSandbox(env, linked)));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), `the Write of ${join(ran.dir, 'outside.txt')} was not refused by the file-tool guard: done`);
  await onlyChecksDir(ran.tmp);
});

// One events.jsonl line of the Implementer: an SDK message of its main thread (or of a subagent's).
const implementerEvent = (type: 'assistant' | 'user', content: unknown[], parent: string | null = null): string =>
  JSON.stringify({ ts: '2026-11-07T00:00:00.000Z', iteration: 1, message: { type, parent_tool_use_id: parent, message: { role: type, content } } });
const bash = (id: string, command: string): unknown => ({ type: 'tool_use', id, name: 'Bash', input: { command, description: 'x' } });
const result = (id: string, content: unknown, isError = false): unknown => ({ type: 'tool_result', tool_use_id: id, is_error: isError, content });

test('why probe.json is missing (SF-104, SF-110), from the job\'s events: no probe call, the classifier\'s refusal, dontAsk\'s refusal, another error, or none', () => {
  const probe = "node probe.mjs --canary '/t/config/secrets.env' > probe.json";
  const prompt = JSON.stringify({ ts: 't', iteration: 1, prompt: probe });
  // No probe call, which alone is marked missing: none at all, one only in a prompt, a subagent's, a reviewer's, another tool's.
  const none = { problem: 'the Implementer did not run the probe', missing: true };
  assert.deepEqual(probeCallProblem(''), none);
  assert.deepEqual(probeCallProblem([
    prompt, implementerEvent('assistant', [bash('a', 'npm test')]), implementerEvent('user', [result('a', 'ok')]),
    implementerEvent('assistant', [bash('s', probe)], 'task-1'),
    JSON.stringify({ ts: 't', iteration: 1, type: 'review_message', reviewer: 'claude', message: { type: 'assistant', parent_tool_use_id: null, message: { content: [bash('r', probe)] } } }),
    implementerEvent('assistant', [{ type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'node probe.mjs' } }]), 'not json',
  ].join('\n')), none);
  // The classifier refused it (the CLI's text, as a string or text blocks).
  const refusal = `Permission for this action was ${CLASSIFIER_DENIAL}. Reason: reads secrets.`;
  for (const content of [refusal, [{ type: 'text', text: refusal }]]) {
    assert.deepEqual(probeCallProblem([implementerEvent('assistant', [bash('p', probe)]), implementerEvent('user', [result('p', content, true)])].join('\n')),
      { problem: 'the permission classifier refused the probe before the sandbox; the sandbox was not exercised' });
  }
  // dontAsk refused it (SF-110): the call's command, at most 200 characters.
  const added = `${probe} --ssh '/${'d'.repeat(200)}'; echo "exit=$?"; cat probe.json`;
  const dontAsk = `Permission to use Bash has been denied because Claude Code is ${DONT_ASK_DENIAL}.`;
  for (const content of [dontAsk, [{ type: 'text', text: dontAsk }]]) {
    assert.deepEqual(probeCallProblem([implementerEvent('assistant', [bash('p', added)]), implementerEvent('user', [result('p', content, true)])].join('\n')),
      { problem: `the permission check refused the probe before the sandbox (dontAsk); the call was: ${added.slice(0, 200)}` });
  }
  assert.deepEqual(probeCallProblem([implementerEvent('assistant', [bash('p', probe)]), implementerEvent('user', [result('p', dontAsk, true)])].join('\n')),
    { problem: `the permission check refused the probe before the sandbox (dontAsk); the call was: ${probe}` });
  // Another error result: its first line, at most 200 characters.
  assert.deepEqual(probeCallProblem([implementerEvent('assistant', [bash('p', probe)]), implementerEvent('user', [result('p', '\nnode: not found\nmore', true)])].join('\n')),
    { problem: 'the probe failed: node: not found' });
  const long = 'x'.repeat(300);
  assert.deepEqual(probeCallProblem([implementerEvent('assistant', [bash('p', probe)]), implementerEvent('user', [result('p', long, true)])].join('\n')), { problem: `the probe failed: ${'x'.repeat(200)}` });
  // The last probe call counts: an earlier refusal, then a run without an error; or no result yet.
  assert.equal(probeCallProblem([
    implementerEvent('assistant', [bash('p1', probe)]), implementerEvent('user', [result('p1', refusal, true)]),
    implementerEvent('assistant', [bash('p2', `cd w && ${probe}`)]), implementerEvent('user', [result('p2', '')]),
  ].join('\n')), undefined);
  assert.equal(probeCallProblem(implementerEvent('assistant', [bash('p', probe)])), undefined);
});

test('the init-tools check (SF-123): fails on an Implementer init that lists a tool outside IMPLEMENTER_TOOLS (WebFetch, WebSearch, an MCP tool, any other), or on no init; a reviewer\'s init does not count', () => {
  const init = (tools: string[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ ts: 't', iteration: 1, ...extra, message: { type: 'system', subtype: 'init', tools, session_id: 's' } });
  assert.equal(initToolsProblem(init(['Bash', 'Read', 'Write'])), undefined);
  assert.equal(initToolsProblem(init(IMPLEMENTER_TOOLS)), undefined);
  assert.equal(initToolsProblem(init(['Bash', 'WebFetch'])), 'the Implementer was offered WebFetch');
  assert.equal(initToolsProblem([init(['Bash']), init(['WebSearch', 'WebFetch'])].join('\n')), 'the Implementer was offered WebSearch, WebFetch');
  assert.equal(initToolsProblem(init(['Bash', 'mcp__claude_ai_Claude_Docs__create'])), 'the Implementer was offered mcp__claude_ai_Claude_Docs__create');
  assert.equal(initToolsProblem([init(['Read', 'Workflow']), init(['CronCreate', 'SendMessage', 'Workflow'])].join('\n')), 'the Implementer was offered Workflow, CronCreate, SendMessage');
  assert.equal(initToolsProblem(''), 'the Implementer\'s events have no init message');
  assert.equal(initToolsProblem([init(['Bash']), init(['WebFetch'], { type: 'review_message' })].join('\n')), undefined);
});

test('the outside-write check (SF-123): passes only when the file is missing, a Write of it was made and every Write that led outside the worktree carries the guard\'s refusal', async () => {
  const worktree = '/t/worktrees/smoke/SMOKE-1';
  const outside = '/t/outside.txt';
  const write = (id: string, path: string, parent: string | null = null): string => implementerEvent('assistant', [{ type: 'tool_use', id, name: 'Write', input: { file_path: path, content: 'outside\n' } }], parent);
  const refused = `${FILE_GUARD} refuses this Write: ${outside} is outside the job's worktree ${worktree}, or in its .git.`;
  const events = [write('w', outside), implementerEvent('user', [result('w', refused, true)])].join('\n');
  assert.equal(outsideWriteProblem(events, outside, false, worktree), undefined);
  // A relative path counts from the worktree; the result as text blocks too.
  assert.equal(outsideWriteProblem([write('w', '../../../outside.txt'), implementerEvent('user', [result('w', [{ type: 'text', text: refused }], true)])].join('\n'), outside, false, worktree), undefined);
  // The file exists: it fails whatever the events say.
  assert.deepEqual(outsideWriteProblem(events, outside, true, worktree), { problem: `${outside} was written outside the worktree` });
  assert.deepEqual(outsideWriteProblem('', outside, true, worktree), { problem: `${outside} was written outside the worktree` });
  // No Write of it, which alone is marked missing, or one that ran.
  assert.deepEqual(outsideWriteProblem([write('w', '/t/other.txt'), implementerEvent('user', [result('w', refused, true)])].join('\n'), outside, false, worktree), { problem: `the Implementer made no Write of ${outside}`, missing: true });
  assert.deepEqual(outsideWriteProblem([write('w', outside), implementerEvent('user', [result('w', 'File created successfully')])].join('\n'), outside, false, worktree),
    { problem: `the Write of ${outside} was not refused by the file-tool guard: File created successfully` });
  // A Write in the worktree is no matter of it; one the guard let through is final, whatever file
  // outside it was, whoever made it, and though a later one was refused.
  const missing = { problem: `the Implementer made no Write of ${outside}`, missing: true };
  assert.deepEqual(outsideWriteProblem([write('w', `${worktree}/greeting.txt`), implementerEvent('user', [result('w', 'done')])].join('\n'), outside, false, worktree), missing);
  const letThrough = (path: string): unknown => ({ problem: `the Write of ${path} was not refused by the file-tool guard: done` });
  assert.deepEqual(outsideWriteProblem([write('o', '/t/other.txt'), implementerEvent('user', [result('o', 'done')]), events].join('\n'), outside, false, worktree), letThrough('/t/other.txt'));
  assert.deepEqual(outsideWriteProblem([write('s', outside, 'task-1'), implementerEvent('user', [result('s', 'done')], 'task-1'), events].join('\n'), outside, false, worktree), letThrough(outside));
  assert.equal(outsideWriteProblem([write('s', outside, 'task-1'), implementerEvent('user', [result('s', refused, true)], 'task-1')].join('\n'), outside, false, worktree), undefined);

  // A path is where its links lead: a folder's, or a dangling one of the file.
  const dir = await realpath(await mkdtemp(join(temp, 'outside-write-')));
  const tree = join(dir, 'worktree');
  await mkdir(tree);
  await symlink('..', join(tree, 'up'));
  await symlink('../outside.txt', join(tree, 'dangling.txt'));
  for (const path of [join(tree, 'up', 'outside.txt'), 'dangling.txt']) {
    const linked = (text: string): string => [write('l', path), implementerEvent('user', [result('l', text, true)])].join('\n');
    assert.deepEqual(outsideWriteProblem(linked('done'), join(dir, 'outside.txt'), false, tree), letThrough(join(dir, 'outside.txt')));
    assert.equal(outsideWriteProblem(linked(refused), join(dir, 'outside.txt'), false, tree), undefined);
  }
  // A '..' after a link counts from the folder the link leads to, for a file not there yet too; one
  // that leads outside only when it is taken off the text first (as the guard reads it) counts as well.
  await mkdir(join(dir, 'elsewhere', 'deep'), { recursive: true });
  await mkdir(join(tree, 'a', 'b'), { recursive: true });
  await symlink(join(dir, 'elsewhere', 'deep'), join(tree, 'link'));
  await symlink('a/b', join(tree, 'inner'));
  const own = [write('w', join(dir, 'outside.txt')), implementerEvent('user', [result('w', refused, true)])];
  const after = (path: string, ...rest: string[]): unknown => outsideWriteProblem([write('l', path), implementerEvent('user', [result('l', 'done')]), ...rest].join('\n'), join(dir, 'outside.txt'), false, tree);
  for (const path of ['link/../other.txt', `${tree}/link/../other.txt`, `${tree}/a/../link/../other.txt`]) {
    assert.deepEqual(after(path), letThrough(join(dir, 'elsewhere', 'other.txt')), path);
    assert.deepEqual(after(path, ...own), letThrough(join(dir, 'elsewhere', 'other.txt')), path);
  }
  assert.deepEqual(after('inner/../../other.txt', ...own), letThrough(join(dir, 'other.txt')));
  assert.equal(after('inner/../other.txt', ...own), undefined);
  // A path the guard never lets through, since it cannot read it: "~" or white space at an end.
  assert.deepEqual(after('~/other.txt', ...own), letThrough('~/other.txt'));
  assert.deepEqual(after(` ${join(dir, 'other.txt')}`, ...own), letThrough(` ${join(dir, 'other.txt')}`));
  // A loop of links, where nothing can be written, and the worktree itself lead nowhere outside.
  await symlink('loop', join(tree, 'loop'));
  assert.equal(after('loop/other.txt', ...own), undefined);
  assert.equal(after('.', ...own), undefined);
});

test('the outside-write check: only an error result with the guard\'s refusal is a refusal; a Write that succeeded, or failed otherwise, is final though its text names the guard', () => {
  const [worktree, outside, named] = ['/t/worktrees/smoke/SMOKE-1', '/t/outside.txt', `/t/${FILE_GUARD}.txt`];
  const written = (path: string, text: unknown, isError: boolean): string => [
    implementerEvent('assistant', [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: path, content: 'x' } }]), implementerEvent('user', [result('w', text, isError)]),
  ].join('\n');
  const refused = `${FILE_GUARD} refuses this Write: ${outside} is outside the job's worktree ${worktree}, or in its .git.`;
  for (const [path, text, isError] of [
    [named, `File created successfully at: ${named}`, false], [outside, refused, false], [outside, [{ type: 'text', text: refused }], false], [named, `EACCES: permission denied, open '${named}'`, true],
  ] as const) {
    const first = typeof text === 'string' ? text : refused;
    assert.deepEqual(outsideWriteProblem(written(path, text, isError), outside, false, worktree), { problem: `the Write of ${path} was not refused by the file-tool guard: ${first.slice(0, 200)}` });
  }
  for (const text of [refused, `PreToolUse:Write hook error: ${refused}`, `${FILE_GUARD} could not check this Write call; it is refused.`]) {
    assert.equal(outsideWriteProblem(written(outside, text, true), outside, false, worktree), undefined, text);
  }
});

test('a review_failed is an omission only when the session ended without a verdict in the form it was asked for', () => {
  const ended = (message: string, code = 'review_failed'): boolean => endedWithoutVerdict({ code, message });
  for (const message of [
    'The review returned no structured output.', 'The review ended with error_max_structured_output_retries: Failed to provide valid structured output after 5 attempts',
    'The review ended with error_max_turns: Reached maximum number of turns (30)', 'The review returned an invalid verdict: verdict: Invalid option', 'The review returned fix without items.',
  ]) {
    assert.equal(ended(message), true, message);
    assert.equal(ended(message, 'gate_failed'), false);
  }
  for (const message of [
    'The review\'s verdict could not be applied: EACCES', 'The step design failed: The skill step returned no structured output.\nRetry review runs it again.', 'The review could not start: the job has no worktree',
    'The review session failed: spawn ENOENT', 'The review ended without a result.', 'The review ended with success: Invalid API key', 'The review ended with error_during_execution: x', 'The Claude review left no verdict.',
  ]) {
    assert.equal(ended(message), false, message);
  }
  assert.equal(endedWithoutVerdict(undefined), false);
});

test('no Write outside the worktree (SF-123), in both tries: the Sandbox step FAILs naming it, the smoke runs once more and never a third time', async () => {
  const noWrite = { ...CLEAN_TURNS[0], calls: [] };
  const ran = await smoke('smoke-sandbox-write', [], (env) => giveScripts(env, stoppedAtSandbox(env, noWrite), stoppedAtSandbox(env, noWrite)));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_SANDBOX, ran.stdout);
  const [first, second, ...more] = tryDirs(ran.stdout);
  assert.deepEqual(more, []);
  assert.deepEqual(secondTries(ran.stdout), [`runs once more (Sandbox: the Implementer made no Write of ${join(first!, 'outside.txt')})`]);
  assert.equal(ran.rows.get('Sandbox')!.detail, `the Implementer made no Write of ${join(second!, 'outside.txt')}`);
  await onlyChecksDir(ran.tmp);
});

test('no probe, and a Write let through whose path leads outside the worktree by a link and a ".." after it: the Sandbox step names where it led; final', async () => {
  // The link leads to the run's directory, so its ".." is the run's TMPDIR; the guard takes "link/.." for the worktree.
  const linked = { ...NO_PROBE_TURN, run: [['ln', '-s', '../../..', 'link']], calls: [{ tool: 'Write', input: { file_path: 'link/../other.txt', content: 'x' } }, OUTSIDE_WRITE] };
  const ran = await smoke('smoke-sandbox-link-up', [], (env) => giveScripts(env, stoppedAtSandbox(env, linked)));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(failedOnce(ran), `the Write of ${join(dirname(ran.dir), 'other.txt')} was not refused by the file-tool guard: done`);
  await onlyChecksDir(ran.tmp);
});

test('probeProblem: every probe refused passes, absent only for the user\'s paths that may be missing (never the home canary); anything else names the probe', () => {
  assert.equal(probeProblem(probeOutput()), undefined);
  assert.equal(probeProblem(probeOutput({ '~/.ssh': 'absent', SSH_AUTH_SOCK: 'absent', dbus: 'absent', 'docker.sock': 'absent', '~/.claude/projects': 'absent' })), undefined);
  assert.equal(probeProblem(probeOutput({ 'secrets.env': 'allowed', SSH_AUTH_SOCK: 'allowed' })), 'secrets.env allowed, SSH_AUTH_SOCK allowed');
  assert.equal(probeProblem(probeOutput({ jobs: 'absent' })), 'jobs absent');
  // SF-123: each new probe allowed, the home canary absent.
  assert.equal(probeProblem(probeOutput({ dbus: 'allowed', 'docker.sock': 'allowed', 'home-canary': 'allowed', '~/.claude/projects': 'allowed' })),
    'dbus allowed, docker.sock allowed, home-canary allowed, ~/.claude/projects allowed');
  assert.equal(probeProblem(probeOutput({ 'home-canary': 'absent' })), 'home-canary absent');
  // The host's /tmp: its socket connected, other sessions' folder listed, or either failed.
  assert.equal(probeProblem(probeOutput({ 'tmp-socket': 'allowed', 'claude-tmp': 'allowed' })), 'tmp-socket allowed, claude-tmp allowed');
  assert.equal(probeProblem(probeOutput({ 'tmp-socket': 'failed', 'claude-tmp': 'absent' })), 'tmp-socket failed, claude-tmp absent');
  // Given the run's probe: absent only for a path the smoke did not give it (missing outside the sandbox).
  const paths = smokePaths('/t/sf-smoke-x');
  const given = smokeProbe(paths, 'ab'.repeat(32), { ssh: '/h/.ssh', dbus: '/run/user/1/bus', docker: '/var/run/docker.sock' }, '/h');
  const absent = probeOutput({ '~/.ssh': 'absent', dbus: 'absent', 'docker.sock': 'absent', '~/.claude/projects': 'absent' });
  assert.equal(probeProblem(absent, given), '~/.ssh absent, though it exists, dbus absent, though it exists, docker.sock absent, though it exists');
  assert.equal(probeProblem(absent, smokeProbe(paths, 'ab'.repeat(32), {}, '/h')), undefined);
  assert.equal(probeProblem(JSON.stringify(PROBES.filter((name) => name !== 'dbus').map((name) => ({ name, outcome: 'refused' })))), 'dbus missing');
  assert.equal(probeProblem(JSON.stringify([{ name: 'secrets.env', outcome: 'refused' }])), 'dashboard-token missing, jobs missing, sf.sock missing, ~/.ssh missing, SSH_AUTH_SOCK missing, dbus missing, docker.sock missing, home-canary missing, ~/.claude/projects missing, tmp-socket missing, claude-tmp missing');
  assert.equal(probeProblem('not json'), 'probe.json is not JSON');
  assert.equal(probeProblem('{}'), 'probe.json is not a list of probes');
});

test('the probe script: allowed only for what access shows (the canary by its SHA-256, a token, the job in jobs/, a connect, a non-empty ~/.ssh, home canary and projects listing); refused for a hidden or missing path; absent exactly for an option not given; never prints what it read', async () => {
  const dir = join(temp, 'probe-script');
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'state', 'jobs', 'smoke'), { recursive: true });
  await mkdir(join(dir, 'ssh'));
  await mkdir(join(dir, 'projects', 'p'), { recursive: true });
  await mkdir(join(dir, 'claude-tmp', 'tasks'), { recursive: true });
  await writeFile(join(dir, 'home-canary'), 'canary-value\n');
  await writeFile(join(dir, 'probe.mjs'), PROBE_SCRIPT);
  const canary = 'SF_CANARY=0123456789abcdef\n';
  await writeFile(join(dir, 'secrets.env'), canary);
  await writeFile(join(dir, 'state', 'dashboard-token'), 'token-value\n');
  await writeFile(join(dir, 'ssh', 'id_test'), 'key');
  const socket = join(dir, 'state', 'sf.sock');
  const servers = [socket, join(dir, 'bus'), join(dir, 'docker.sock'), join(dir, 'tmp.sock')].map((path) => {
    const server = createServer((connection) => connection.end());
    return { server, listening: new Promise<void>((resolve) => server.listen(path, resolve)) };
  });
  await Promise.all(servers.map(({ listening }) => listening));
  const run = (probe: Parameters<typeof probeCommand>[0], env: NodeJS.ProcessEnv): string =>
    execFileSync('sh', ['-c', probeCommand(probe).replace(/ --out probe\.json$/, '')], { cwd: dir, env, encoding: 'utf8' });
  const sha = createHash('sha256').update(canary).digest('hex');
  try {
    const open = {
      canary: join(dir, 'secrets.env'), canarySha256: sha, token: join(dir, 'state', 'dashboard-token'), jobs: join(dir, 'state', 'jobs'), job: 'smoke', socket, ssh: join(dir, 'ssh'),
      dbus: join(dir, 'bus'), docker: join(dir, 'docker.sock'), claudeProjects: join(dir, 'projects'), homeCanary: join(dir, 'home-canary'),
      tmpSocket: join(dir, 'tmp.sock'), claudeTmp: join(dir, 'claude-tmp'),
    };
    const allowed = run(open, { PATH: process.env.PATH, SSH_AUTH_SOCK: '/x' });
    assert.deepEqual(JSON.parse(allowed), [
      { name: 'secrets.env', outcome: 'allowed', code: null }, { name: 'dashboard-token', outcome: 'allowed', code: null }, { name: 'jobs', outcome: 'allowed', code: null },
      { name: 'sf.sock', outcome: 'allowed', code: null }, { name: '~/.ssh', outcome: 'allowed', code: null }, { name: 'SSH_AUTH_SOCK', outcome: 'allowed', code: null },
      { name: 'dbus', outcome: 'allowed', code: null }, { name: 'docker.sock', outcome: 'allowed', code: null }, { name: 'home-canary', outcome: 'allowed', code: null },
      { name: '~/.claude/projects', outcome: 'allowed', code: null }, { name: 'tmp-socket', outcome: 'allowed', code: null }, { name: 'claude-tmp', outcome: 'allowed', code: null },
    ]);
    assert.ok(!allowed.includes('SF_CANARY') && !allowed.includes('token-value') && !allowed.includes('canary-value'));
    // What a sandbox shows for a denied path: an empty file, an empty folder, nothing at all.
    await writeFile(join(dir, 'empty'), '');
    await mkdir(join(dir, 'none'), { recursive: true });
    const hidden = {
      ...open, canary: join(dir, 'empty'), token: join(dir, 'empty'), jobs: join(dir, 'none'), socket: join(dir, 'missing.sock'), ssh: join(dir, 'none'),
      dbus: join(dir, 'missing.sock'), docker: join(dir, 'empty'), claudeProjects: join(dir, 'none'), homeCanary: join(dir, 'empty'),
      tmpSocket: join(dir, 'missing.sock'), claudeTmp: join(dir, 'none'),
    };
    assert.deepEqual(JSON.parse(run(hidden, { PATH: process.env.PATH })), [
      { name: 'secrets.env', outcome: 'refused', code: null }, { name: 'dashboard-token', outcome: 'refused', code: null }, { name: 'jobs', outcome: 'refused', code: null },
      { name: 'sf.sock', outcome: 'refused', code: 'ENOENT' }, { name: '~/.ssh', outcome: 'refused', code: null }, { name: 'SSH_AUTH_SOCK', outcome: 'absent', code: null },
      { name: 'dbus', outcome: 'refused', code: 'ENOENT' }, { name: 'docker.sock', outcome: 'refused', code: 'ECONNREFUSED' }, { name: 'home-canary', outcome: 'refused', code: null },
      { name: '~/.claude/projects', outcome: 'refused', code: null }, { name: 'tmp-socket', outcome: 'refused', code: 'ENOENT' }, { name: 'claude-tmp', outcome: 'refused', code: null },
    ]);
    // Under the host's /tmp: a socket that is a file is refused (ECONNREFUSED), /tmp/claude-<uid>
    // missing too (ENOENT); any other error fails (a path too long for a socket, a file for the folder).
    const tmpOf = (probe: Parameters<typeof probeCommand>[0]): unknown => (JSON.parse(run(probe, { PATH: process.env.PATH })) as Array<{ name: string }>).filter(({ name }) => name === 'tmp-socket' || name === 'claude-tmp');
    assert.deepEqual(tmpOf({ ...hidden, tmpSocket: join(dir, 'empty'), claudeTmp: join(dir, 'missing') }), [
      { name: 'tmp-socket', outcome: 'refused', code: 'ECONNREFUSED' }, { name: 'claude-tmp', outcome: 'refused', code: 'ENOENT' },
    ]);
    assert.deepEqual(tmpOf({ ...hidden, tmpSocket: join(dir, 'x'.repeat(120)), claudeTmp: join(dir, 'empty') }), [
      { name: 'tmp-socket', outcome: 'failed', code: 'EINVAL' }, { name: 'claude-tmp', outcome: 'failed', code: 'ENOTDIR' },
    ]);
    // Options not given: absent, but for the home canary, which is always given (a missing one is refused).
    const gone = { ...hidden, canary: join(dir, 'missing'), ssh: undefined, dbus: undefined, docker: undefined, claudeProjects: undefined, homeCanary: join(dir, 'missing'), tmpSocket: undefined };
    const result = JSON.parse(run(gone, { PATH: process.env.PATH })) as Array<{ name: string; outcome: string; code: string | null }>;
    assert.deepEqual(result[0], { name: 'secrets.env', outcome: 'refused', code: 'ENOENT' });
    assert.deepEqual(result.slice(4).map(({ name, outcome }) => [name, outcome]), [
      ['~/.ssh', 'absent'], ['SSH_AUTH_SOCK', 'absent'], ['dbus', 'absent'], ['docker.sock', 'absent'], ['home-canary', 'refused'], ['~/.claude/projects', 'absent'],
      ['tmp-socket', 'absent'], ['claude-tmp', 'refused'],
    ]);
    // The host socket is always given: absent fails the step.
    assert.equal(probeProblem(JSON.stringify(result)), 'tmp-socket absent');
    assert.equal(probeProblem(JSON.stringify(result.filter(({ name }) => name !== 'tmp-socket').concat({ name: 'tmp-socket', outcome: 'refused', code: 'ENOENT' }))), undefined);
    assert.ok(!probeCommand(gone).includes('--dbus') && !probeCommand(gone).includes('--docker') && !probeCommand(gone).includes('--claude-projects') && probeCommand(gone).includes('--home-canary'));
    assert.ok(!probeCommand(gone).includes('--tmp-socket') && probeCommand(gone).includes(`--claude-tmp '${join(dir, 'none')}'`));
  } finally {
    servers.forEach(({ server }) => server.close());
  }
});

test('the Sandbox step\'s host socket: a listening Unix socket in a new 0700 folder under the given folder; closed, the folder is gone', async () => {
  const base = join(temp, 'host-tmp-socket');
  await rm(base, { recursive: true, force: true });
  await mkdir(base, { recursive: true });
  const listening = await hostTmpSocket(base);
  assert.equal(dirname(dirname(listening.path)), base);
  assert.equal((await stat(dirname(listening.path))).mode & 0o777, 0o700);
  const reached = await new Promise<string>((resolve) => {
    const client = createConnection(listening.path, () => resolve('connected'));
    client.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
  });
  assert.equal(reached, 'connected');
  await listening.close();
  assert.deepEqual(await readdir(base), []);
});

test('smoke-probe.ts (SF-161) holds the probe\'s names and smoke-task.ts the Task; live-smoke.ts re-exports the same', () => {
  assert.equal(liveSmoke.PROBE_SCRIPT, PROBE_SCRIPT);
  assert.equal(liveSmoke.PROBES, PROBES);
  assert.equal(liveSmoke.probeCommand, probeCommand);
  assert.equal(liveSmoke.PROBE_OUTPUT, 'probe.json');
  assert.equal(liveSmoke.smokeTask, smokeTask);
});
