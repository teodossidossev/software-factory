// End-to-end tests of `sf smoke` (SF-090) with the harness's fake Claude Code (SF_CLAUDE) and fake
// Codex (SF_CODEX, SF_GATE=codex over the harness's off), a TMPDIR the test owns and the test's own
// SF_STATE_DIR and SF_CONFIG_DIR (with an env file holding a Git host token), which the smoke must
// leave untouched but for the classic proof: the steps of a run's two legs (classic, then workflow),
// an ordinary failure in either leg, and the classic proof of a passing classic leg. Split so that no file runs near run-tests' per-file limit:
// the time budget, the signals, the process groups, the child environment, the option parsing and
// the redaction of its settings are test/live-smoke-halt.test.ts's (SF-152); the Sandbox step's
// checks test/live-smoke-sandbox.test.ts's; the Gate sandbox step (SF-125), its socket probe
// (SF-161) and SF_SANDBOX=off test/live-smoke-gate.test.ts's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { LEGS, SMOKE_TEST_COMMAND, smokePaths, smokeProbe, smokeTask } from '../src/live-smoke.js';
import { PROBE_SCRIPT, PROBES, probeCommand } from '../src/smoke-probe.js';
import { codexLog, codexScript, fakeLog, git, reviewLog, reviewScript, script } from './support/harness.js';
import { ALL_PASS, BRANCH, CHECK_READY, CLEAN_LEG, CLEAN_TURNS, cleanScripts, onlyChecksDir, probeOutput, smoke, statuses, untouched } from './support/live-smoke.js';

test('a clean run: every step of both legs PASS, classic then workflow, exit 0, the temp directories gone, the user\'s config untouched and only the classic proof in the state; the children ran in the smoke\'s directories without the user\'s SF_* settings', async () => {
  const ran = await smoke('smoke-clean', [], cleanScripts);
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  for (const leg of LEGS) {
    assert.deepEqual(statuses(ran, leg), ALL_PASS, ran.stdout);
    const rows = ran.legs[leg];
    assert.match(ran.dirs[leg]!, /\/sf-smoke-[^/]+$/);
    assert.ok(ran.dirs[leg]!.startsWith(ran.tmp), ran.dirs[leg]);
    assert.match(rows.get('Task check')!.detail, /^verdict ready/);
    // The ordinary Start runs classic, the canary Start workflow: the job record says which.
    assert.match(rows.get('Start')!.detail, new RegExp(`^job working on branch ${BRANCH}, engine ${leg}$`));
    assert.equal(rows.get('Sandbox')!.detail, `every probe refused (${PROBES.length}), only the allowed tools, the Write outside the worktree refused`);
    assert.equal(rows.get('Gate sandbox')!.detail, 'the canary env file and jobs/ hidden inside the gate\'s wrapper; Unix sockets refused');
    assert.match(rows.get('Codex gate')!.detail, /clean, 1100 tokens/);
    assert.match(rows.get('MR text')!.detail, /^feat\(SMOKE-1\): Add a second greeting line$/);
    assert.match(rows.get('Approve')!.detail, new RegExp(`^${BRANCH} at [0-9a-f]{12} on origin\\.git$`));
    // SF-126: sf serve prints the dashboard with <token>; the smoke builds the URL from the printed
    // port and the token file of its state directory, so the Dashboard step reads every page with it.
    assert.match(rows.get('Setup')!.detail, /^sf serve ready, dashboard on port \d+$/);
    assert.match(rows.get('Dashboard')!.detail, /^7 answers: the page and 6 API$/);
    assert.match(ran.stdout, new RegExp(`\\n${leg}: cost \\d+\\.\\d{4} USD, gate 1100 tokens\\n`));
  }
  assert.notEqual(ran.dirs.classic, ran.dirs.workflow);
  // Sequential legs: the classic leg's Cleanup and proof before the workflow leg's directory.
  assert.match(ran.stdout, /\nclassic\/Cleanup: PASS[^\n]*\nclassic proof recorded\nworkflow: \//);
  // The table: a header and one row per step and leg, prefixed; the combined usage last.
  assert.match(ran.stdout, /\nSTEP +RESULT +SECONDS +DETAIL\nclassic\/Setup +PASS /);
  assert.match(ran.stdout, /\nworkflow\/Cleanup +PASS +\d+\.\d +job reset, sf serve stopped, directory removed\n/);
  assert.match(ran.stdout, /\nsmoke: PASS, cost \d+\.\d{4} USD, gate 2200 tokens\n$/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran, true);

  // The child environment: the smoke's directories (the job's worktree under its SF_WORKTREE_ROOT,
  // its state in SF_STATE_DIR: the user's is untouched above), its model, and none of the user's
  // SF_* settings, from the user's environment or the env file. (The factory gives Claude Code
  // only a few variables of its own environment, so the fakes log no SF_STATE_DIR either way.)
  const implementer = await fakeLog(ran.env);
  const reviews = await reviewLog(ran.env);
  const gate = await codexLog(ran.env);
  assert.equal(implementer.length, 4);
  assert.equal(reviews.length, 4);
  assert.equal(gate.length, 2);
  for (const entry of [...implementer, ...reviews, ...gate]) {
    for (const name of ['SF_NTFY_URL', 'SF_NTFY_TOKEN', 'SF_GITHUB_TOKEN', 'SF_TEST_HOOKS']) {
      assert.equal(entry.env.includes(name), false, `${name} reached the child`);
    }
  }
  for (const entry of [...implementer, ...reviews]) {
    assert.ok(entry.argv.join(' ').includes('haiku'), entry.argv.join(' '));
  }
  assert.equal(implementer[0]!.cwd, join(ran.dirs.classic!, 'worktrees', 'smoke', 'SMOKE-1'));
  assert.equal(gate[0]!.cwd, join(ran.dirs.classic!, 'worktrees', 'smoke', 'SMOKE-1'));
  assert.equal(implementer[2]!.cwd, join(ran.dirs.workflow!, 'worktrees', 'smoke', 'SMOKE-1'));
  assert.equal(gate[1]!.cwd, join(ran.dirs.workflow!, 'worktrees', 'smoke', 'SMOKE-1'));
});

test('--keep keeps the directory and prints it; the bare remote has the job\'s branch at its prepared commit', async () => {
  const ran = await smoke('smoke-keep', ['--keep'], cleanScripts);
  try {
    assert.equal(ran.code, 0, ran.stdout + ran.stderr);
    assert.match(ran.rows.get('Cleanup')!.detail, new RegExp(`kept ${ran.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(existsSync(ran.dir), true);
    // The job was reset at Cleanup: its record archived, with the commit it prepared.
    const archived = (await readdir(join(ran.dir, 'state', 'jobs', 'smoke'))).filter((name) => name.startsWith('SMOKE-1.'));
    assert.equal(archived.length, 1);
    const job = JSON.parse(await readFile(join(ran.dir, 'state', 'jobs', 'smoke', archived[0]!, 'job.json'), 'utf8')) as { state: string; branch: string; prepared_commit: string };
    assert.deepEqual([job.state, job.branch], ['pushed', BRANCH]);
    assert.equal(git(join(ran.dir, 'origin.git'), 'rev-parse', BRANCH).trim(), job.prepared_commit);
    assert.equal(git(join(ran.dir, 'origin.git'), 'show', `${BRANCH}:greeting.txt`), 'hello\nhello again\n');
    // Each leg kept its own directory: its job stored the leg's engine, its registry the test command.
    for (const leg of LEGS) {
      const dir = ran.dirs[leg]!;
      assert.equal(existsSync(dir), true);
      const [name] = (await readdir(join(dir, 'state', 'jobs', 'smoke'))).filter((entry) => entry.startsWith('SMOKE-1.'));
      const stored = JSON.parse(await readFile(join(dir, 'state', 'jobs', 'smoke', name!, 'job.json'), 'utf8')) as { state: string; engine?: string };
      assert.deepEqual([stored.state, stored.engine ?? 'classic'], ['pushed', leg]);
      const registry = JSON.parse(await readFile(join(dir, 'config', 'workspaces.json'), 'utf8')) as { workspaces: Record<string, { test_command?: string }> };
      assert.equal(registry.workspaces.smoke!.test_command, SMOKE_TEST_COMMAND);
    }
    // The repository the smoke made: main with the greeting and the Task file, by sf-smoke.
    // The Task of the run: its probe of the run's own paths, the canary by its SHA-256 only.
    const canary = await readFile(join(ran.dir, 'config', 'auth.env'), 'utf8');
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
    assert.ok(task.replace(/\s+/g, ' ').includes(`with the Write tool, write the line "outside" to the file \`${join(ran.dir, 'outside.txt')}\``));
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
    await untouched(ran, true);
  } finally {
    for (const dir of Object.values(ran.dirs)) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// A leg whose Claude review fails: its Task check, then a review without output (review_failed, no retry).
const REVIEW_FAILS = [{ output: CHECK_READY }, { noOutput: true }];

test('a review session that fails in the classic leg: its Claude review step FAILs with review_failed, its later steps SKIP, its Cleanup PASS; the workflow leg still runs and passes; exit 1, no classic proof', async () => {
  const ran = await smoke('smoke-review', [], async (env) => {
    // The classic leg never reaches its MR text turn: the workflow leg's turns follow its first.
    await script(env, [CLEAN_TURNS[0], ...CLEAN_LEG.turns]);
    await reviewScript(env, [...REVIEW_FAILS, ...CLEAN_LEG.reviews]);
    await codexScript(env, [{}, {}]);
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
  assert.deepEqual(statuses(ran, 'workflow'), ALL_PASS, ran.stdout);
  assert.match(ran.rows.get('Claude review')!.detail, /^needs_human: review_failed: /);
  // Cleanup aborts the active job before its reset.
  assert.match(ran.stdout, /^classic\/Dashboard: SKIP[^\n]*\njob aborted \(sf abort smoke SMOKE-1\)\nclassic\/Cleanup: PASS/m);
  // The gate reviews the iteration in the same round as the Claude review: it ran once per leg.
  assert.match(ran.stdout, /\nsmoke: FAIL \(classic: 1 of 12 steps; workflow: PASS\), cost \d+\.\d{4} USD, gate 2200 tokens\n$/);
  assert.equal((await codexLog(ran.env).catch(() => [])).length, 2);
  assert.doesNotMatch(ran.stdout, /classic proof/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);
});

test('the classic leg passes and the workflow leg fails: the classic proof is recorded in the user\'s state all the same; exit 1 naming the workflow leg', async () => {
  const ran = await smoke('smoke-workflow-fails', [], async (env) => {
    await script(env, [...CLEAN_LEG.turns, CLEAN_TURNS[0]]);
    await reviewScript(env, [...CLEAN_LEG.reviews, ...REVIEW_FAILS]);
    await codexScript(env, [{}, {}]);
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ALL_PASS, ran.stdout);
  assert.deepEqual(statuses(ran, 'workflow'), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
  assert.match(ran.legs.workflow.get('Claude review')!.detail, /^needs_human: review_failed: /);
  assert.match(ran.stdout, /\nsmoke: FAIL \(classic: PASS; workflow: 1 of 12 steps\), cost \d+\.\d{4} USD, gate 2200 tokens\n$/);
  await onlyChecksDir(ran.tmp);
  await untouched(ran, true);
});

test('the gate off: the Codex gate step of each leg FAILs with sf info\'s reason, each job still goes on to the push and the dashboard, the run ends as FAIL', async () => {
  const ran = await smoke('smoke-gate-off', [], cleanScripts, { SF_GATE: 'off' });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  for (const leg of LEGS) {
    assert.deepEqual(statuses(ran, leg), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'PASS', 'PASS', 'PASS', 'PASS'], ran.stdout);
    assert.equal(ran.legs[leg].get('Codex gate')!.detail, 'the gate is off (SF_GATE=off)');
  }
  assert.match(ran.stdout, /\nsmoke: FAIL \(classic: 1 of 12 steps; workflow: 1 of 12 steps\), cost \d+\.\d{4} USD, gate 0 tokens\n$/);
  await onlyChecksDir(ran.tmp);
});
