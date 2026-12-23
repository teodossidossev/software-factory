// End-to-end tests of `sf smoke` (SF-090), split from test/live-smoke.test.ts (SF-152: one file ran
// near run-tests' per-file limit): a halt that waits for a stubborn process group, the signals,
// ProcessGroups and trackRunnerLock, the usage errors, the child environment and the redaction of its
// settings; the halts on the time budget are test/live-smoke-budget.test.ts's. The shared helpers
// are test/support/live-smoke.ts's.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { readClassicProof } from '../src/classic-proof.js';
import { childEnv, PASSED_SETTINGS, positiveDecimal, probeCommand, ProcessGroups, runSmoke, smokePaths, smokeProbe, terminate, trackRunnerLock } from '../src/live-smoke.js';
import { Redactor } from '../src/redact.js';
import { tunnelProfile } from '../src/tunnel.js';
import { codexScript, type Env, FAKE, fakeCodex, newEnv, processEnv, reviewScript, script, temp } from './support/harness.js';
import {
  ALL_PASS, ALL_SKIP, CHECK_READY, CLAUDE_CLEAN, CLEAN_TURNS, cleanScripts, HALT_BUDGET_MIN, onlyChecksDir, parseRun, processesOf, smoke, smokeTmp, statuses, untouched,
} from './support/live-smoke.js';

test('a halt waits for the running child sf command\'s whole group, SIGKILL included, before the step ends and the job would be aborted', async () => {
  const ran = await smoke('smoke-stubborn', ['--timeout-min', HALT_BUDGET_MIN], async (env) => {
    // Claude Code that leaves a process ignoring SIGTERM in the group of sf check-task: only the
    // SIGKILL after 15 s ends it.
    const wrapper = join(env.home, 'stubborn-claude');
    await writeFile(wrapper, `#!/bin/sh\nsh -c 'trap "" TERM; while :; do sleep 1; done' &\nexec '${process.execPath}' '${FAKE}' "$@"\n`);
    await chmod(wrapper, 0o755);
    await reviewScript(env, [{ output: CHECK_READY, delayMs: 60_000 }]);
  }, {}, undefined, (env) => ({ SF_CLAUDE: join(env.home, 'stubborn-claude') }));
  try {
    assert.equal(ran.code, 1, ran.stdout + ran.stderr);
    assert.deepEqual(statuses(ran), ['PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
    assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
    assert.equal(ran.rows.get('Task check')!.detail, 'time budget');
    // The group was stopped, SIGKILL after 15 s included, before the step's row: the step took the
    // budget's rest plus the escalation.
    assert.match(ran.stdout, /\nstopped sf check-task and its process group\nclassic\/Task check: FAIL \((\d+\.\d) s\) time budget\n/);
    const seconds = Number(/\nclassic\/Task check: FAIL \((\d+\.\d) s\)/.exec(ran.stdout)![1]);
    assert.ok(seconds >= 15, `the step ended after ${seconds} s, before the SIGKILL`);
    assert.deepEqual(await processesOf(ran.env.home), []);
    await onlyChecksDir(ran.tmp);
  } finally {
    // Never leave the stubborn loop behind, even when an assertion failed.
    for (const line of await processesOf(ran.env.home)) {
      process.kill(Number(line.split(':')[0]), 'SIGKILL');
    }
  }
});

test('SIGTERM during the run: the step running FAILs with "interrupted (SIGTERM)", the job aborted, sf serve stopped, the directory removed, the workflow leg skipped, exit 1; the user\'s tunnel never touched', async () => {
  let sent = false;
  const profileOf = (env: Env): string => join(env.home, '.config', 'tunnel-client', 'software-factory.yaml');
  const ran = await smoke('smoke-signal', [], async (env) => {
    await script(env, [{ ...CLEAN_TURNS[0], delayMs: 60_000 }]);
    await reviewScript(env, [{ output: CHECK_READY }]);
    // The user's tunnel: its profile under HOME, and a tunnel client that logs every call.
    await mkdir(join(env.home, '.config', 'tunnel-client'), { recursive: true });
    await writeFile(profileOf(env), 'config_version: 1\n');
    await mkdir(join(env.home, 'tunnel-bin'));
    await writeFile(join(env.home, 'tunnel-bin', 'tunnel-client'), `#!/bin/sh\necho "$@" >> '${join(env.home, 'tunnel-calls')}'\n`);
    await chmod(join(env.home, 'tunnel-bin', 'tunnel-client'), 0o755);
  }, {}, (text, child) => {
    if (!sent && /^classic\/Start: PASS/m.test(text)) {
      sent = true;
      child.kill('SIGTERM');
    }
  }, (env) => ({ SF_TUNNEL: 'auto', PATH: `${join(env.home, 'tunnel-bin')}${delimiter}${processEnv(env).PATH}` }));
  assert.equal(existsSync(join(ran.env.home, 'tunnel-calls')), false, 'the smoke ran the tunnel client');
  assert.equal(await readFile(profileOf(ran.env), 'utf8'), 'config_version: 1\n');
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
  assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
  assert.match(ran.stdout, /\nsmoke: FAIL \(classic: 1 of 12 steps; workflow: skipped\), /);
  assert.equal(ran.rows.get('Implementer turn')!.detail, 'interrupted (SIGTERM)');
  assert.match(ran.stdout, /\njob aborted \(sf abort smoke SMOKE-1\)\n/);
  assert.equal(ran.rows.get('Cleanup')!.detail, 'job reset, sf serve stopped, directory removed');
  assert.deepEqual(await processesOf(ran.env.home), []);
  await onlyChecksDir(ran.tmp);
  await untouched(ran);
});

test('a signal in Cleanup: the active job is aborted before its reset, Cleanup goes on to its end, the workflow leg skipped, exit 1', async () => {
  let sent = false;
  const ran = await smoke('smoke-cleanup-signal', ['--keep'], async (env) => {
    await script(env, CLEAN_TURNS);
    // The review fails: the job waits in needs_human, active, when Cleanup starts.
    await reviewScript(env, [{ output: CHECK_READY }, { noOutput: true }, { noOutput: true }]);
  }, {}, (text, child) => {
    // The last step's row is printed just before Cleanup starts, in the same tick.
    if (!sent && /^classic\/Dashboard: SKIP/m.test(text)) {
      sent = true;
      child.kill('SIGTERM');
    }
  });
  try {
    assert.equal(ran.code, 1, ran.stdout + ran.stderr);
    assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
    assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
    assert.match(ran.rows.get('Claude review')!.detail, /review_failed/);
    // The signal came after the steps: the job aborted in Cleanup, then reset.
    assert.match(ran.stdout, /^classic\/Dashboard: SKIP[^\n]*\njob aborted \(sf abort smoke SMOKE-1\)\nclassic\/Cleanup: PASS/m);
    assert.match(ran.rows.get('Cleanup')!.detail, /^job reset, sf serve stopped, kept /);
    const archived = (await readdir(join(ran.dir, 'state', 'jobs', 'smoke'))).filter((name) => name.startsWith('SMOKE-1.'));
    const job = JSON.parse(await readFile(join(ran.dir, 'state', 'jobs', 'smoke', archived[0]!, 'job.json'), 'utf8')) as { state: string };
    assert.equal(job.state, 'aborted');
    assert.deepEqual(await processesOf(ran.env.home), []);
  } finally {
    await rm(ran.dir, { recursive: true, force: true });
  }
});

test('the first signal while Cleanup\'s sf reset runs: the job was aborted before the reset (sf serve runs a reset it was asked for to its end), exit 1', async () => {
  let sent = false;
  const ran = await smoke('smoke-reset-signal', ['--keep'], async (env) => {
    await script(env, CLEAN_TURNS);
    // The review fails: the job waits in needs_human, active, when Cleanup starts.
    await reviewScript(env, [{ output: CHECK_READY }, { noOutput: true }, { noOutput: true }]);
  }, {}, (text, child) => {
    // Cleanup prints the abort's line and starts its sf reset in the same tick (live-smoke.ts,
    // cleanup), and stdout to a pipe is written at once: the smoke's signal handler, which runs in a
    // later tick, finds the reset already started as its running child sf command. The test waits
    // for that line, an event, instead of scanning /proc for the short-lived sf reset.
    if (!sent && /^classic\/Dashboard: SKIP[^\n]*\njob aborted \(sf abort smoke SMOKE-1\)\n/m.test(text)) {
      sent = true;
      child.kill('SIGTERM');
    }
  });
  try {
    assert.equal(sent, true, `Cleanup's abort line was never seen:\n${ran.stdout}`);
    assert.equal(ran.code, 1, ran.stdout + ran.stderr);
    assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], ran.stdout);
    assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, ran.stdout);
    assert.match(ran.stdout, /^classic\/Dashboard: SKIP[^\n]*\njob aborted \(sf abort smoke SMOKE-1\)\nclassic\/Cleanup: PASS/m);
    assert.match(ran.rows.get('Cleanup')!.detail, /^job reset, sf serve stopped, kept /);
    const archived = (await readdir(join(ran.dir, 'state', 'jobs', 'smoke'))).filter((name) => name.startsWith('SMOKE-1.'));
    assert.equal(archived.length, 1);
    const job = JSON.parse(await readFile(join(ran.dir, 'state', 'jobs', 'smoke', archived[0]!, 'job.json'), 'utf8')) as { state: string };
    assert.equal(job.state, 'aborted');
    assert.deepEqual(await processesOf(ran.env.home), []);
  } finally {
    await rm(ran.dir, { recursive: true, force: true });
  }
});

// A detached sleeper (its own process group), for the ProcessGroups tests.
function sleeper(command = 'sleep 30'): ChildProcess {
  return spawn('sh', ['-c', command], { detached: true, stdio: 'ignore' });
}

const exited = (child: ChildProcess): Promise<void> => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())));
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('ProcessGroups: a group never seen, or one whose id now names other processes (a reused pid), is never signalled', async () => {
  const unrelated = sleeper();
  const reused = sleeper();
  try {
    const groups = new ProcessGroups();
    await groups.end(unrelated.pid!, 100);
    // The id is tracked, but what it names now is not the process seen (another start time).
    groups.track(reused.pid!, '1');
    assert.equal(groups.owned(reused.pid!), false);
    assert.deepEqual(groups.ids(), []);
    await groups.end(reused.pid!, 100);
    assert.equal(isAlive(unrelated.pid!), true);
    assert.equal(isAlive(reused.pid!), true);
  } finally {
    unrelated.kill('SIGKILL');
    reused.kill('SIGKILL');
  }
});

test('ProcessGroups: a group that ended is forgotten, so its id is never signalled again; one left with orphans is ended whole', async () => {
  const groups = new ProcessGroups();
  const short = sleeper('true');
  groups.track(short.pid!);
  await exited(short);
  groups.observe();
  assert.deepEqual(groups.ids(), []);

  // The leader starts a grandchild and is killed alone: the orphan keeps the group, which is still the run's.
  const leader = sleeper('sleep 30 & wait');
  groups.track(leader.pid!);
  await new Promise((resolve) => setTimeout(resolve, 200));
  groups.observe();
  const orphanGroup = leader.pid!;
  leader.kill('SIGKILL');
  await exited(leader);
  assert.equal(groups.owned(orphanGroup), true);
  assert.doesNotThrow(() => process.kill(-orphanGroup, 0));
  await groups.end(orphanGroup, 100);
  assert.equal(groups.owned(orphanGroup), false);
  assert.throws(() => process.kill(-orphanGroup, 0), { code: 'ESRCH' });

  // terminate: a live child and its group end together.
  const child = sleeper('sleep 30 & wait');
  groups.track(child.pid!);
  await terminate(child, groups, 100);
  assert.throws(() => process.kill(-child.pid!, 0), { code: 'ESRCH' });
});

// The start time of a live process (field 22 of /proc/<pid>/stat), as src/pid-lock.ts writes it.
async function startOf(pid: number): Promise<string> {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
}

test('trackRunnerLock: a runner is tracked by the identity its lock holds; a pid reused since then (another start time) is never taken for it nor signalled', async () => {
  const lockDir = join(temp, 'runner-locks');
  await mkdir(lockDir, { recursive: true });
  const reused = sleeper();
  const runner = sleeper();
  try {
    const groups = new ProcessGroups();
    // The lock names the runner that held this pid before; the pid is another process's now.
    const stale = join(lockDir, 'stale.pid');
    await writeFile(stale, `${reused.pid!} 1\n`);
    await trackRunnerLock(groups, stale);
    assert.equal(groups.owned(reused.pid!), false);
    await groups.end(reused.pid!, 100);
    assert.equal(isAlive(reused.pid!), true);

    // A lock without a start time, or with no pid, tracks nothing.
    const bare = join(lockDir, 'bare.pid');
    await writeFile(bare, `${reused.pid!}\n`);
    await trackRunnerLock(groups, bare);
    await writeFile(bare, 'nonsense\n');
    await trackRunnerLock(groups, bare);
    await trackRunnerLock(groups, join(lockDir, 'missing.pid'));
    assert.deepEqual(groups.ids(), []);

    // The lock of the live runner: its group is the run's and ends.
    const live = join(lockDir, 'live.pid');
    await writeFile(live, `${runner.pid!} ${await startOf(runner.pid!)}\n`);
    await trackRunnerLock(groups, live);
    assert.equal(groups.owned(runner.pid!), true);
    await groups.end(runner.pid!, 100);
    assert.throws(() => process.kill(-runner.pid!, 0), { code: 'ESRCH' });
    assert.equal(isAlive(reused.pid!), true);
  } finally {
    reused.kill('SIGKILL');
    runner.kill('SIGKILL');
  }
});

// runSmoke in this process, with the children's environment as sf smoke would give it (the fake
// bwrap first on PATH, SF-125, as the harness gives every sf process) and its own proof directory:
// its exit code, its output and that directory.
async function inProcess(env: Env, tmp: string, budgetUsd: number): Promise<{ code: number; output: string; proofRoot: string }> {
  const proofRoot = join(tmp, 'user-state');
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SF_CLAUDE: process.env.SF_CLAUDE, SF_CODEX: process.env.SF_CODEX, SF_GATE: process.env.SF_GATE, PATH: process.env.PATH };
  Object.assign(process.env, { HOME: env.home, TMPDIR: tmp, SF_CLAUDE: FAKE, SF_CODEX: fakeCodex, SF_GATE: 'codex', PATH: processEnv(env).PATH });
  const lines: string[] = [];
  try {
    // The monitor never polls (an hour): only the checks around the steps can see an overrun.
    const code = await runSmoke({ keep: false, timeoutMin: 20, budgetUsd, monitorMs: 3_600_000 }, (line) => lines.push(line), proofRoot);
    return { code, output: lines.join('\n'), proofRoot };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test('a budget exceeded after the monitor\'s last poll still fails the run: the check before the next step catches it; the workflow leg never starts', async () => {
  const env = await newEnv('smoke-unpolled');
  const tmp = await smokeTmp();
  // The review ends (and its cost lands) only after the Claude review step has started: the steps
  // before it (Gate sandbox, SF-125) take time of their own.
  await script(env, CLEAN_TURNS);
  await reviewScript(env, [{ output: CHECK_READY }, { output: CLAUDE_CLEAN, delayMs: 3000 }]);
  await codexScript(env, [{}]);
  // The Task check (0.0456) and iteration 1 (0.0123) stay within 0.08 USD; the review's 0.0456 goes over it.
  const { code, output, proofRoot } = await inProcess(env, tmp, 0.08);
  assert.equal(code, 1, output);
  const ran = parseRun(output);
  assert.deepEqual(statuses(ran), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'PASS'], output);
  assert.deepEqual(statuses(ran, 'workflow'), ALL_SKIP, output);
  assert.match(output, /^classic\/Codex gate: FAIL \(0\.0 s\) cost budget$/m);
  assert.match(output, /^job aborted \(sf abort smoke SMOKE-1\)$/m);
  assert.match(output, /^smoke: FAIL \(classic: 1 of 12 steps; workflow: skipped\), cost 0\.1035 USD/m);
  assert.equal(existsSync(proofRoot), false, 'no classic proof for a halted classic leg');
  await rm(proofRoot, { recursive: true, force: true });
  await onlyChecksDir(tmp);
});

test('one cost budget over both legs: the classic leg passes within it and is recorded; the workflow leg\'s spending on top goes over it, the check before its next step halts it, its Cleanup runs', async () => {
  const env = await newEnv('smoke-shared-budget');
  const tmp = await smokeTmp();
  await cleanScripts(env);
  // The classic leg spends 0.1035 USD (check, iteration, review), the workflow leg's Task check
  // 0.0456 more (0.1491, within 0.15), its iteration 1 0.0123 more: over 0.15 before its Sandbox step.
  const { code, output, proofRoot } = await inProcess(env, tmp, 0.15);
  assert.equal(code, 1, output);
  const ran = parseRun(output);
  assert.deepEqual(statuses(ran), ALL_PASS, output);
  assert.deepEqual(statuses(ran, 'workflow'), ['PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'], output);
  assert.match(output, /^workflow\/Sandbox: FAIL \(0\.0 s\) cost budget$/m);
  assert.match(output, /^classic: cost 0\.1035 USD, gate 1100 tokens$/m);
  assert.match(output, /^smoke: FAIL \(classic: PASS; workflow: 1 of 12 steps\), cost 0\.\d{4} USD/m);
  // The classic proof went to the proof directory, never into a leg's throwaway state.
  const read = await readClassicProof(proofRoot);
  assert.ok(read.kind === 'proof' && read.proof.source === 'smoke', JSON.stringify(read));
  await rm(proofRoot, { recursive: true, force: true });
  await onlyChecksDir(tmp);
});

test('a signal while the temporary directory is being made: the run still ends through Cleanup, the directory removed, exit 1', async () => {
  const tmp = await smokeTmp();
  // Never a real Claude Code or Codex, and a short time budget, should the signal not stop the run.
  const saved = { TMPDIR: process.env.TMPDIR, SF_CLAUDE: process.env.SF_CLAUDE, SF_GATE: process.env.SF_GATE };
  Object.assign(process.env, { TMPDIR: tmp, SF_CLAUDE: '/bin/false', SF_GATE: 'off' });
  const lines: string[] = [];
  let code: number;
  const before = process.listeners('SIGTERM');
  try {
    // runSmoke runs up to its first await (making the directory) before this line goes on: the
    // signal comes in that window, through the handler it installed.
    const running = runSmoke({ keep: false, timeoutMin: 0.05, budgetUsd: 2 }, (line) => lines.push(line), join(tmp, 'user-state'));
    const added = process.listeners('SIGTERM').filter((listener) => !before.includes(listener));
    assert.equal(added.length, 1, 'no SIGTERM handler before the directory is made');
    (added[0] as (signal: NodeJS.Signals) => void)('SIGTERM');
    code = await running;
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
  const output = lines.join('\n');
  assert.equal(code, 1, output);
  assert.match(lines[0]!, /^classic: \/.*\/sf-smoke-[^/]+$/);
  assert.match(output, /^classic\/Setup: FAIL \(0\.0 s\) interrupted \(SIGTERM\)$/m);
  assert.match(output, /^classic\/Cleanup: PASS \(\d+\.\d s\) no job to reset, directory removed$/m);
  assert.deepEqual(statuses(parseRun(output), 'workflow'), ALL_SKIP, output);
  assert.match(output, /^smoke: FAIL \(classic: 1 of 12 steps; workflow: skipped\)/m);
  await onlyChecksDir(tmp);
  // Its handlers are gone with the run.
  assert.deepEqual(process.listeners('SIGTERM'), before);
});

test('usage errors exit 2: an unknown option, a positional argument, a budget that is not a positive number', async () => {
  for (const args of [['--fast'], ['now'], ['--timeout-min', '0'], ['--timeout-min', 'ten'], ['--budget-usd', '-1'], ['--budget-usd=1e3'], ['--timeout-min']]) {
    const ran = await smoke(`smoke-usage-${args.join('').replace(/\W/g, '')}`, args, async () => undefined);
    assert.equal(ran.code, 2, `${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    assert.match(ran.stderr, /^sf: /);
    // Nothing was made.
    assert.deepEqual(await readdir(ran.tmp), []);
  }
  assert.deepEqual(['12', '0.05', '.5', '3.'].map(positiveDecimal), [12, 0.05, 0.5, 3]);
  assert.deepEqual(['0', '0.0', '-1', '1e3', '', 'x', '1.2.3'].map(positiveDecimal), [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test('the child environment: the user\'s SF_* settings dropped but the factory\'s executables, gate and sandbox; the smoke\'s directories, ports, models and limits on top, SF_CLAUDE_REVIEW=always among them (SF-131)', () => {
  const paths = smokePaths('/tmp/sf-smoke-x');
  const env = childEnv({
    PATH: '/bin', HOME: '/home/u', OPENAI_API_KEY: 'k',
    SF_CLAUDE: '/c', SF_CODEX: '/x', SF_GATE: 'codex', SF_SANDBOX: 'off', SF_SANDBOX_DOMAINS: 'a.org', SF_GATE_TIMEOUT_MS: '5',
    SF_STATE_DIR: '/mine', SF_CONFIG_DIR: '/mine/c', SF_NTFY_URL: 'u', SF_NTFY_TOKEN: 't', SF_GITHUB_TOKEN: 'g', SF_GITLAB_TOKEN: 'l', SF_GITLAB_URL: 'h',
    SF_TEST_HOOKS: 'on', SF_SENSITIVE_PATHS: 'x', SF_HANDBOOK: '/h', SF_MAX_JOBS: '9', SF_TASK_CHECK_AUTO: 'off', SF_SMOKE_CODEX_MODEL: 'gpt-mini',
  }, paths);
  assert.deepEqual(env, {
    PATH: '/bin', HOME: '/home/u', OPENAI_API_KEY: 'k',
    SF_CLAUDE: '/c', SF_CODEX: '/x', SF_GATE: 'codex', SF_SANDBOX: 'off', SF_SANDBOX_DOMAINS: 'a.org', SF_GATE_TIMEOUT_MS: '5',
    SF_STATE_DIR: '/tmp/sf-smoke-x/state', SF_CONFIG_DIR: '/tmp/sf-smoke-x/config', SF_WORKTREE_ROOT: '/tmp/sf-smoke-x/worktrees',
    SF_TUNNEL: 'off', TUNNEL_CLIENT_PROFILE_DIR: '/tmp/sf-smoke-x/config/tunnel-client',
    SF_PORT: '0', SF_DASHBOARD_PORT: '0', SF_HANDOFF: 'off', SF_SIMPLIFY: 'off', SF_DESKTOP_NOTIFY: 'off', SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'always', SF_DASHBOARD: 'on',
    SF_ENV_FILE: '/tmp/sf-smoke-x/empty.env', SF_MODEL: 'haiku', SF_REVIEW_MODEL: 'haiku', SF_CODEX_MODEL: 'gpt-mini',
    SF_MAX_TURNS: '40', SF_REVIEW_MAX_TURNS: '30', SF_TASK_CHECK_MAX_TURNS: '30', SF_MAX_ITERATIONS: '2', SF_GATE_MAX_ROUNDS: '1', SF_GATE_MAX_TOKENS: '400000',
  });
  assert.deepEqual([...PASSED_SETTINGS].sort(), ['SF_CLAUDE', 'SF_CODEX', 'SF_GATE', 'SF_GATE_TIMEOUT_MS', 'SF_SANDBOX', 'SF_SANDBOX_DOMAINS']);
  // SF_SMOKE_MODEL picks the Claude model; without SF_SMOKE_CODEX_MODEL Codex keeps its default.
  const own = childEnv({ SF_SMOKE_MODEL: 'sonnet', SF_CODEX_MODEL: 'big' }, paths);
  assert.deepEqual([own.SF_MODEL, own.SF_REVIEW_MODEL, own.SF_CODEX_MODEL], ['sonnet', 'sonnet', undefined]);
  // SF-104: with the run's probe, SF_SMOKE_PROBE_ALLOW is its command; without one (or the user's
  // own value) it is absent.
  assert.equal('SF_SMOKE_PROBE_ALLOW' in childEnv({ SF_SMOKE_PROBE_ALLOW: 'rm -rf ~' }, paths), false);
  const probe = smokeProbe(paths, 'ab'.repeat(32), undefined);
  assert.deepEqual(childEnv({ SF_SMOKE_PROBE_ALLOW: 'rm -rf ~' }, paths, probe), { ...childEnv({}, paths), SF_SMOKE_PROBE_ALLOW: probeCommand(probe) });
});

test('the child environment leaves the user\'s tunnel alone: HOME kept, the tunnel off and its profile folder the leg\'s own, with and without the probe', () => {
  const paths = smokePaths('/tmp/sf-smoke-x');
  const user = { HOME: '/home/u', SF_TUNNEL: 'auto', TUNNEL_CLIENT_PROFILE_DIR: '/home/u/.config/tunnel-client-work' };
  for (const probe of [undefined, smokeProbe(paths, 'ab'.repeat(32))]) {
    const env = childEnv(user, paths, probe);
    assert.deepEqual([env.HOME, env.SF_TUNNEL, env.TUNNEL_CLIENT_PROFILE_DIR], ['/home/u', 'off', '/tmp/sf-smoke-x/config/tunnel-client']);
    assert.equal(tunnelProfile(env), '/tmp/sf-smoke-x/config/tunnel-client/software-factory.yaml');
    // The user's own folder goes along for the agents' denials, absolute.
    assert.equal(env.SF_SMOKE_TUNNEL_DIR, '/home/u/.config/tunnel-client-work');
    assert.equal(childEnv({ ...user, TUNNEL_CLIENT_PROFILE_DIR: 'profiles' }, paths, probe).SF_SMOKE_TUNNEL_DIR, resolve('profiles'));
    // Without one the user's is the default folder, which is denied as such.
    assert.equal('SF_SMOKE_TUNNEL_DIR' in childEnv({ HOME: '/home/u', SF_SMOKE_TUNNEL_DIR: '/x' }, paths, probe), false);
  }
});

test('SF_SMOKE_MODEL and SF_SMOKE_CODEX_MODEL are public settings: their model names are never redacted from prose', () => {
  const redactor = new Redactor({ cwd: '/work', env: { SF_SMOKE_MODEL: 'haiku', SF_SMOKE_CODEX_MODEL: 'gpt-mini', OTHER: 'secret-value' }, home: '/home/u' });
  assert.equal(redactor.text('haiku and gpt-mini, not secret-value'), 'haiku and gpt-mini, not [redacted:OTHER]');
});
