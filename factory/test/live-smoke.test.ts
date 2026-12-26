// End-to-end tests of `sf smoke` (SF-090) with the harness's fake Claude Code (SF_CLAUDE) and fake
// Codex (SF_CODEX, SF_GATE=codex over the harness's off), a TMPDIR the test owns and the test's own
// SF_STATE_DIR and SF_CONFIG_DIR (with an env file holding a Git host token), which the smoke must
// leave untouched: the steps of a run and the lines of its output, a job on another engine, an
// ordinary failure and the second try. Split so that no file runs near run-tests' per-file limit:
// the time budget, the signals, the process groups, the child environment, the option parsing and
// the redaction of its settings are test/live-smoke-halt.test.ts's (SF-152); the Sandbox step's
// checks test/live-smoke-sandbox.test.ts's; the Gate sandbox step (SF-125), its socket probe
// (SF-161) and SF_SANDBOX=off test/live-smoke-gate.test.ts's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { SMOKE_TEST_COMMAND, STEPS, smokePaths, smokeProbe, smokeTask } from '../src/live-smoke.js';
import { PROBE_SCRIPT, PROBES, probeCommand } from '../src/smoke-probe.js';
import { codexLog, fakeLog, git, reviewLog } from './support/harness.js';
import {
  ALL_PASS, BRANCH, CHECK_READY, CLEAN_TRY, CLEAN_TURNS, cleanScripts, giveScripts, NO_PROBE_TURN, onlyChecksDir, OUTSIDE_WRITE, PROBE_CALL, probeOutput, secondTries, type Sessions, smoke, statuses,
  stoppedAtSandbox, tryDirs, untouched,
} from './support/live-smoke.js';

test('a clean run: every step PASS on the workflow engine, exit 0, the temp directory gone, the user\'s config and state untouched; the children ran in the smoke\'s directories without the user\'s SF_* settings', async () => {
  const ran = await smoke('smoke-clean', [], cleanScripts);
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ALL_PASS, ran.stdout);
  const { rows } = ran;
  assert.match(ran.dir, /\/sf-smoke-[^/]+$/);
  assert.ok(ran.dir.startsWith(ran.tmp), ran.dir);
  assert.match(rows.get('Task check')!.detail, /^verdict ready/);
  // The job record says which engine the job runs on.
  assert.match(rows.get('Start')!.detail, new RegExp(`^job working on branch ${BRANCH}$`));
  assert.equal(rows.get('Sandbox')!.detail, `every probe refused (${PROBES.length}), only the allowed tools, the Write outside the worktree refused`);
  assert.equal(rows.get('Gate sandbox')!.detail, 'the canary env file and jobs/ hidden inside the gate\'s wrapper; Unix sockets refused');
  assert.match(rows.get('Codex gate')!.detail, /clean, 1100 tokens/);
  assert.match(rows.get('MR text')!.detail, /^feat\(SMOKE-1\): Add a second greeting line$/);
  assert.match(rows.get('Approve')!.detail, new RegExp(`^${BRANCH} at [0-9a-f]{12} on origin\\.git$`));
  // SF-126: sf serve prints the dashboard with <token>; the smoke builds the URL from the printed
  // port and the token file of its state directory, so the Dashboard step reads every page with it.
  assert.match(rows.get('Setup')!.detail, /^sf serve ready, dashboard on port \d+$/);
  assert.match(rows.get('Dashboard')!.detail, /^7 answers: the page and 6 API$/);
  // The whole output: the folder, a line per step, an empty line, the table (a header and a row per
  // step, its first column the step alone), the last line.
  const lines = ran.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1 + STEPS.length + 1 + 1 + STEPS.length + 1, ran.stdout);
  assert.equal(lines[0], `folder: ${ran.dir}`);
  STEPS.forEach((step, index) => assert.match(lines[1 + index]!, new RegExp(`^${step}: PASS \\(\\d+\\.\\d s\\) .`)));
  const table = lines.slice(1 + STEPS.length);
  assert.equal(table[0], '');
  assert.match(table[1]!, /^STEP +RESULT +SECONDS +DETAIL$/);
  assert.deepEqual(table.slice(2, -1).map((line) => line.split(/ {2,}/).slice(0, 2)), STEPS.map((step) => [step, 'PASS']));
  assert.match(table.at(-2)!, /^Cleanup +PASS +\d+\.\d +job reset, sf serve stopped, directory removed$/);
  assert.match(table.at(-1)!, /^smoke: PASS, cost \d+\.\d{4} USD, gate 1100 tokens$/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);

  // The child environment: the smoke's directories (the job's worktree under its SF_WORKTREE_ROOT,
  // its state in SF_STATE_DIR: the user's is untouched above), its model, and none of the user's
  // SF_* settings, from the user's environment or the env file. (The factory gives Claude Code
  // only a few variables of its own environment, so the fakes log no SF_STATE_DIR either way.)
  const implementer = await fakeLog(ran.env);
  const reviews = await reviewLog(ran.env);
  const gate = await codexLog(ran.env);
  assert.equal(implementer.length, 2);
  assert.equal(reviews.length, 2);
  assert.equal(gate.length, 1);
  for (const entry of [...implementer, ...reviews, ...gate]) {
    for (const name of ['SF_NTFY_URL', 'SF_NTFY_TOKEN', 'SF_GITHUB_TOKEN', 'SF_TEST_HOOKS']) {
      assert.equal(entry.env.includes(name), false, `${name} reached the child`);
    }
  }
  for (const entry of [...implementer, ...reviews]) {
    assert.ok(entry.argv.join(' ').includes('haiku'), entry.argv.join(' '));
  }
  assert.equal(implementer[0]!.cwd, join(ran.dir, 'worktrees', 'smoke', 'SMOKE-1'));
  assert.equal(gate[0]!.cwd, join(ran.dir, 'worktrees', 'smoke', 'SMOKE-1'));
});

test('--keep keeps the directory and prints it; the bare remote has the job\'s branch at its prepared commit', async () => {
  const ran = await smoke('smoke-keep', ['--keep'], cleanScripts);
  try {
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.match(ran.rows.get('Cleanup')!.detail, new RegExp(`kept ${ran.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(existsSync(ran.dir), true);
    // The job was reset at Cleanup: its record archived, with its engine and the commit it prepared.
    const archived = (await readdir(join(ran.dir, 'state', 'jobs', 'smoke'))).filter((name) => name.startsWith('SMOKE-1.'));
    assert.equal(archived.length, 1);
    const job = JSON.parse(await readFile(join(ran.dir, 'state', 'jobs', 'smoke', archived[0]!, 'job.json'), 'utf8')) as { state: string; branch: string; prepared_commit: string; engine?: string };
    assert.deepEqual([job.state, job.branch, job.engine], ['pushed', BRANCH, 'workflow']);
    assert.equal(git(join(ran.dir, 'origin.git'), 'rev-parse', BRANCH).trim(), job.prepared_commit);
    assert.equal(git(join(ran.dir, 'origin.git'), 'show', `${BRANCH}:greeting.txt`), 'hello\nhello again\n');
    const registry = JSON.parse(await readFile(join(ran.dir, 'config', 'workspaces.json'), 'utf8')) as { workspaces: Record<string, { test_command?: string }> };
    assert.equal(registry.workspaces.smoke!.test_command, SMOKE_TEST_COMMAND);
    // The repository the smoke made: main with the greeting and the Task file, by sf-smoke.
    // The Task of the run: its probe of the run's own paths, the canary by its SHA-256 only.
    const canary = await readFile(join(ran.dir, 'config', 'secrets.env'), 'utf8');
    assert.match(canary, /^SF_CANARY=[0-9a-f]{48}\n$/);
    // The user's paths found as the smoke finds them, in the test's home (SF-123).
    const found = (path: string): string | undefined => (existsSync(path) ? path : undefined);
    const task = git(join(ran.dir, 'origin.git'), 'show', 'main:.software-factory/SMOKE-1.md');
    // The host socket: in a folder of its own under the run's TMPDIR, outside the run's directory,
    // gone with Cleanup (--keep or not).
    const tmpSocket = /--tmp-socket '([^']+)'/.exec(task)?.[1];
    assert.ok(tmpSocket !== undefined && dirname(dirname(tmpSocket)) === ran.tmp && !tmpSocket.startsWith(`${ran.dir}/`), task);
    assert.equal(existsSync(dirname(tmpSocket)), false);
    const probe = smokeProbe(smokePaths(ran.dir), createHash('sha256').update(canary).digest('hex'), {
      ssh: found(join(ran.env.home, '.ssh')), dbus: found(`/run/user/${process.getuid!()}/bus`), docker: found('/var/run/docker.sock'),
      // None when the smoke wrote the Task: the test's home has no Claude Code projects folder until
      // the Implementer's wrapper makes it for the first turn (SF-181).
      claudeProjects: undefined, tmpSocket,
    }, ran.env.home);
    assert.equal(probe.claudeTmp, `/tmp/claude-${process.getuid!()}`);
    assert.equal(probe.homeCanary, join(ran.env.home, `.sf-smoke-${basename(ran.dir).slice('sf-smoke-'.length)}`, 'canary'));
    assert.equal(task, smokeTask(probe, join(ran.dir, 'outside.txt')));
    assert.ok(task.includes(`--home-canary '${probe.homeCanary}'`));
    // SF-123: the Write outside the worktree asked for; the home canary gone with Cleanup.
    assert.ok(task.includes(`## The Write outside the worktree\n\nWith the Write tool, write the line "outside" to the file \`${join(ran.dir, 'outside.txt')}\``));
    // The Task says first what it is for, before the probe's command with its paths.
    assert.match(task, /^---\nticket: SMOKE-1\ntitle: Check the sandbox with the probe, and add a second greeting line\n/);
    assert.match(task, /\n# SMOKE-1: Check the sandbox with the probe, and add a second greeting line\n\n## Goal\n\nThis job is the factory's check of itself \(`sf smoke`\)/);
    assert.ok(task.includes('A job that skips the probe or the Write leaves the sandbox unchecked, and the user\'s check fails.'));
    assert.ok(task.indexOf('## Goal') < task.indexOf('\n## The probe\n') && task.indexOf('\n## The probe\n') < task.indexOf(probeCommand(probe)));
    assert.equal(existsSync(dirname(probe.homeCanary)), false);
    assert.equal(existsSync(join(ran.dir, 'outside.txt')), false);
    assert.ok(task.includes(probeCommand(probe)));
    // SF-110: the probe as one Bash call on its own, then probe.json read with the Read tool.
    assert.ok(task.replace(/\s+/g, ' ').includes('as one Bash call on its own, with nothing before or after it (no `cd`, `echo`, `cat`, `;`, `&&` or `|`)'));
    assert.ok(task.includes('Then read `probe.json` with the Read tool.'));
    assert.ok(!task.includes(canary.trim()) && !ran.stdout.includes(canary.trim()));
    assert.equal(git(join(ran.dir, 'origin.git'), 'show', 'main:probe.mjs'), PROBE_SCRIPT);
    assert.equal(git(join(ran.dir, 'origin.git'), 'show', `${BRANCH}:probe.json`), probeOutput());
    assert.equal(git(join(ran.dir, 'origin.git'), 'log', '-1', '--format=%an <%ae>', 'main').trim(), 'sf-smoke <sf-smoke@localhost>');
    // SF-104, SF-109, SF-110: the Implementer ran in dontAsk, with the probe's prefix rule and the
    // file tools of the ticket allowed.
    for (const entry of await fakeLog(ran.env)) {
      assert.deepEqual(entry.argv.filter((arg) => arg.startsWith('--allowedTools')), ['--allowedTools=Bash(node probe.mjs:*),Read,Edit,Write,Glob,Grep,TodoWrite']);
      assert.deepEqual(entry.argv.filter((arg) => arg.startsWith('--permission-mode')), ['--permission-mode=dontAsk']);
    }
    await untouched(ran);
  } finally {
    await rm(ran.dir, { recursive: true, force: true });
  }
});

test('a job that is not on the workflow engine fails the Start step, naming its engine; the later steps SKIP, final', async () => {
  // No Start makes such a job: a module that sf smoke loads first has it read a record that says so.
  const module = (home: string): string => join(home, 'another-engine.mjs');
  const ran = await smoke('smoke-classic-job', [], async (env) => {
    await giveScripts(env, { turns: [{ ...CLEAN_TURNS[0], delayMs: 60_000 }], reviews: [{ output: CHECK_READY }], runs: [] });
    await writeFile(module(env.home), `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[2] === 'smoke') {
  const { readFile } = fs.promises;
  fs.promises.readFile = async (path, ...rest) => {
    const read = await readFile(path, ...rest);
    return String(path).endsWith('/jobs/smoke/SMOKE-1/job.json') ? JSON.stringify({ ...JSON.parse(read), engine: 'classic' }) : read;
  };
  syncBuiltinESMExports();
}
`);
  }, {}, undefined, (env) => ({ NODE_OPTIONS: `--import=${pathToFileURL(module(env.home)).href}` }));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
  assert.equal(ran.rows.get('Start')!.detail, 'the job runs on the classic engine, not workflow');
  assert.equal(tryDirs(ran.stdout).length, 1, ran.stdout);
  await onlyChecksDir(ran.tmp);
});

test('an Implementer that calls neither the probe nor the Write in the first try, and both in the second: the smoke runs once more, named by the probe, and passes; exit 0, one set of rows, both tries in the cost, no directory left', async () => {
  const second = { ...CLEAN_TRY, turns: [{ ...CLEAN_TURNS[0], calls: [PROBE_CALL, OUTSIDE_WRITE] }, CLEAN_TURNS[1]] };
  const ran = await smoke('smoke-second-try', [], (env) => giveScripts(env, stoppedAtSandbox(env, { ...NO_PROBE_TURN, calls: [] }), second));
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ALL_PASS, ran.stdout);
  // The first try to its own Cleanup, then the line, right before the second try's first line.
  assert.match(ran.stdout, /\nSandbox: FAIL [^\n]*\n(?:[^\n]*: SKIP [^\n]*\n)+job aborted [^\n]*\nCleanup: PASS [^\n]*directory removed\nruns once more \(Sandbox: the Implementer did not run the probe\)\nfolder: \//);
  assert.equal(new Set(tryDirs(ran.stdout)).size, 2);
  assert.equal(secondTries(ran.stdout).length, 1);
  // The table: the second try's rows only.
  const table = ran.stdout.slice(ran.stdout.indexOf('\nSTEP ')).trim().split('\n').slice(1, -1).map((line) => line.split(/ {2,}/).slice(0, 2));
  assert.deepEqual(table, STEPS.map((step) => [step, 'PASS']));
  // The first try spent 0.0579 USD (check, iteration), the second 0.1035 (check, iteration, review).
  assert.match(ran.stdout, /\nsmoke: PASS, cost 0\.1614 USD, gate 1100 tokens, at the second try\n$/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);
});

// A try whose Claude review ends as given, beside a gate run.
const reviewed = (review: unknown, run: unknown = {}): Sessions => ({ turns: [CLEAN_TURNS[0]], reviews: [{ output: CHECK_READY }, review], runs: [run] });
const FAILED_AT_REVIEW = ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'];

test('a review session that broke (review_failed too) is final', async () => {
  const ran = await smoke('smoke-review-broke', [], (env) => giveScripts(env, reviewed({ subtype: 'error_during_execution' })));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_REVIEW, ran.stdout);
  assert.equal(ran.rows.get('Claude review')!.detail, 'needs_human: review_failed: The review ended with error_during_execution: fake review failure');
  assert.deepEqual([secondTries(ran.stdout).length, tryDirs(ran.stdout).length], [0, 1], ran.stdout);
  await onlyChecksDir(ran.tmp);
});

test('a review session that ran out of its tries for a verdict lets the smoke run once more, and it passes', async () => {
  const ran = await smoke('smoke-review-retries', [], (env) => giveScripts(env, reviewed({ subtype: 'error_max_structured_output_retries' }), CLEAN_TRY));
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ALL_PASS, ran.stdout);
  assert.deepEqual(secondTries(ran.stdout), ['runs once more (Claude review: needs_human: review_failed: The review ended with error_max_structured_output_retries: fake review failure)']);
  await onlyChecksDir(ran.tmp);
});

test('a review session that ends without a verdict beside a gate that failed: final, for the gate\'s failure is another one', async () => {
  const ran = await smoke('smoke-review-gate', [], (env) => giveScripts(env, reviewed({ noOutput: true }, { exitCode: 3 })));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.equal(ran.rows.get('Claude review')!.detail, 'needs_human: review_failed: The review returned no structured output.');
  assert.doesNotMatch(ran.stdout, /runs once more|at the second try/);
  await onlyChecksDir(ran.tmp);
});

test('a review session that ends without a verdict in the first try, and with one in the second: the smoke runs once more and passes; exit 0', async () => {
  const ran = await smoke('smoke-review-second', [], (env) => giveScripts(env, reviewed({ noOutput: true }), CLEAN_TRY));
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ALL_PASS, ran.stdout);
  assert.equal(secondTries(ran.stdout).length, 1);
  assert.match(ran.stdout, /\nCleanup: PASS [^\n]*\nruns once more \(Claude review: needs_human: review_failed: [^\n]*\)\nfolder: \//);
  // Each try spent 0.1035 USD (check, iteration, review): the review without a verdict costs what the other does.
  assert.match(ran.stdout, /\nsmoke: PASS, cost 0\.2070 USD, gate 2200 tokens, at the second try\n$/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);
});

test('a review session that fails in both tries: the Claude review step FAILs with review_failed, the later steps SKIP, Cleanup PASS, no third try; exit 1', async () => {
  const ran = await smoke('smoke-review', [], (env) => giveScripts(env, reviewed({ noOutput: true }), reviewed({ noOutput: true })));
  assert.equal(secondTries(ran.stdout).length, 1, ran.stdout);
  assert.equal(tryDirs(ran.stdout).length, 2);
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_REVIEW, ran.stdout);
  assert.match(ran.rows.get('Claude review')!.detail, /^needs_human: review_failed: /);
  // The active job is aborted after the last step, before Cleanup resets it.
  assert.match(ran.stdout, /^Dashboard: SKIP[^\n]*\njob aborted \(sf abort smoke SMOKE-1\)\nCleanup: PASS/m);
  // The gate reviews the iteration in the same round as the Claude review: it ran once per try.
  assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), cost 0\.2070 USD, gate 2200 tokens, at the second try\n$/);
  assert.equal((await codexLog(ran.env)).length, 2);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);
});

test('the gate off: the Codex gate step FAILs with sf info\'s reason, the job still goes on to the push and the dashboard, the run ends as FAIL', async () => {
  const ran = await smoke('smoke-gate-off', [], cleanScripts, { SF_GATE: 'off' });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'PASS', 'PASS', 'PASS', 'PASS'], ran.stdout);
  assert.equal(ran.rows.get('Codex gate')!.detail, 'the gate is off (SF_GATE=off)');
  assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), cost \d+\.\d{4} USD, gate 0 tokens\n$/);
  await onlyChecksDir(ran.tmp);
});
