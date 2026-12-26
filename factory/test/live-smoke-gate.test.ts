// End-to-end tests of `sf smoke` (SF-090), split from test/live-smoke.test.ts so that no file runs
// near run-tests' per-file limit: the Gate sandbox step (SF-125), through the harness's fake bwrap,
// its socket probe (SF-161), and SF_SANDBOX=off, which fails the run. The steps of
// a run are test/live-smoke.test.ts's, the Sandbox step test/live-smoke-sandbox.test.ts's; the
// shared helpers are test/support/live-smoke.ts's.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { socketProbeScript } from '../src/smoke-probe.js';
import { bwrapLog, type Env, fakeLog } from './support/harness.js';
import { BRANCH, cleanScripts, onlyChecksDir, parseRun, smoke, statuses } from './support/live-smoke.js';

const FAILED_AT_GATE_SANDBOX = ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'];
const FAILED_AT_IMPLEMENTER = ['PASS', 'PASS', 'PASS', 'FAIL', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'SKIP', 'PASS'];
const NO_SANDBOX = 'needs_human: sandbox_unavailable: The workflow agent sandbox could not start: the sandbox is turned off on this machine.';

// A workflow job's agents fail closed without the sandbox (docs/SECURITY.md, "A workflow job's agents
// run guarded, or not at all").
test('SF_SANDBOX=off: the Implementer\'s turn refuses to start without the sandbox (sandbox_unavailable), the later steps SKIP, Cleanup PASS; exit 1, no second try', async () => {
  const ran = await smoke('smoke-sandbox-off', [], cleanScripts, { SF_SANDBOX: 'off' });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_IMPLEMENTER, ran.stdout);
  assert.equal(ran.rows.get('Implementer turn')!.detail, NO_SANDBOX);
  assert.deepEqual(await fakeLog(ran.env).catch(() => []), [], 'no Implementer started');
  assert.doesNotMatch(ran.stdout, /runs once more|not checked/);
  assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), cost \d+\.\d{4} USD, gate 0 tokens\n$/);
  await onlyChecksDir(ran.tmp);
});

// Loaded first by every child sf process: sf start, its answer printed, ends only once the job's record
// has the turn's refusal (or after a minute, with exit 9), so the Start step reads a job that stopped.
const START_AFTER_REFUSAL = `import { readFileSync } from 'node:fs';
if (process.argv[2] === 'start') {
  process.on('exit', (code) => {
    const until = Date.now() + 60_000;
    while (code === 0 && JSON.parse(readFileSync(\`\${process.env.SF_STATE_DIR}/jobs/smoke/SMOKE-1/job.json\`, 'utf8')).state !== 'needs_human') {
      if (Date.now() > until) {
        process.exitCode = 9;
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  });
}
`;

test('SF_SANDBOX=off, the refusal recorded before the Start step reads the job: Start PASS, the Implementer\'s turn FAILs with sandbox_unavailable, Cleanup PASS; exit 1', async () => {
  const module = (home: string): string => join(home, 'start-after-refusal.mjs');
  const ran = await smoke('smoke-sandbox-off-early', [], async (env) => {
    await cleanScripts(env);
    await writeFile(module(env.home), START_AFTER_REFUSAL);
  }, { SF_SANDBOX: 'off' }, undefined, (env) => ({ NODE_OPTIONS: `--import=${pathToFileURL(module(env.home)).href}` }));
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_IMPLEMENTER, ran.stdout);
  // The state the Start step read.
  assert.equal(ran.rows.get('Start')!.detail, `job needs_human on branch ${BRANCH}`);
  assert.equal(ran.rows.get('Implementer turn')!.detail, NO_SANDBOX);
  assert.match(ran.stdout, /\nsmoke: FAIL \(1 of 12 steps\), cost \d+\.\d{4} USD, gate 0 tokens\n$/);
  await onlyChecksDir(ran.tmp);
});

// The fake bwrap's runs of the Gate sandbox step: its own commands (ls, cat, the node probe), not the
// agents', the gate's or a test command's (sf serve goes on with the job until Cleanup).
async function gateRuns(ran: { env: Env; dir: string }): Promise<Array<{ argv: string[] }>> {
  return (await bwrapLog(ran.env)).filter((run) => {
    const [command, first] = run.argv.slice(run.argv.indexOf('--') + 1);
    return command === 'ls' || command === 'cat' || (command === process.execPath && first === '-e');
  });
}

test('Gate sandbox (SF-125): the canary read inside the gate\'s wrapper (a bwrap that hides nothing) FAILs the step, the later steps SKIP; the wrapper was the job\'s', async () => {
  const ran = await smoke('smoke-gate-sandbox-open', [], async (env) => {
    await cleanScripts(env);
    await writeFile(join(env.home, 'fake-bwrap.json'), JSON.stringify({ open: true }));
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_GATE_SANDBOX, ran.stdout);
  assert.equal(ran.rows.get('Gate sandbox')!.detail, 'the gate\'s wrapper let through: cat of the canary env file exited 0, cat of the job\'s job.json under jobs/ exited 0');
  // The three commands, each inside the wrapper of the job's worktree, its iteration directory read-write last.
  const runs = await gateRuns(ran);
  const worktree = join(ran.dir, 'worktrees', 'smoke', 'SMOKE-1');
  const iteration = join(ran.dir, 'state', 'jobs', 'smoke', 'SMOKE-1', 'iterations', '001');
  assert.deepEqual(runs.map((run) => run.argv.slice(run.argv.indexOf('--'))), [
    ['--', 'ls', worktree], ['--', 'cat', join(ran.dir, 'config', 'secrets.env')], ['--', 'cat', join(ran.dir, 'state', 'jobs', 'smoke', 'SMOKE-1', 'job.json')],
  ]);
  for (const run of runs) {
    const cut = run.argv.indexOf('--');
    assert.deepEqual(run.argv.slice(cut - 3, cut), ['--bind', iteration, iteration]);
    assert.ok(run.argv.join(' ').includes(`--ro-bind ${worktree} ${worktree}`));
  }
  await onlyChecksDir(ran.tmp);
});

test('Gate sandbox (SF-161): a wrapper without the socket filter (a bwrap that ignores --seccomp) lets the socket probe connect to the smoke\'s abstract socket: the step FAILs; the probe ran as node -e inside the job\'s wrapper, with --seccomp 3', async () => {
  const ran = await smoke('smoke-gate-sandbox-unfiltered', [], async (env) => {
    await cleanScripts(env);
    await writeFile(join(env.home, 'fake-bwrap.json'), JSON.stringify({ unfiltered: true }));
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_GATE_SANDBOX, ran.stdout);
  assert.equal(ran.rows.get('Gate sandbox')!.detail, 'a Unix socket connected inside the gate\'s wrapper');
  const runs = await gateRuns(ran);
  assert.equal(runs.length, 4);
  const probe = runs.at(-1)!.argv;
  const cut = probe.indexOf('--');
  assert.deepEqual(probe.slice(cut + 1, cut + 3), [process.execPath, '-e']);
  assert.match(probe[cut + 3]!, /connect\('\\0sf-smoke-[0-9a-f]{16}'\)/);
  assert.deepEqual(probe.slice(probe.indexOf('--seccomp'), probe.indexOf('--seccomp') + 2), ['--seccomp', '3']);
  await onlyChecksDir(ran.tmp);
});

test('Gate sandbox (SF-125): a canary env file missing outside the wrapper FAILs the step: a hidden one would prove nothing', async () => {
  let removed = false;
  const ran = await smoke('smoke-gate-sandbox-missing', [], cleanScripts, {}, (text) => {
    if (!removed && /^Setup: PASS/m.test(text)) {
      removed = true;
      void rm(join(parseRun(text).dir, 'config', 'secrets.env'), { force: true });
    }
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  assert.deepEqual(statuses(ran), FAILED_AT_GATE_SANDBOX, ran.stdout);
  assert.equal(ran.rows.get('Gate sandbox')!.detail, `the canary env file ${join(ran.dir, 'config', 'secrets.env')} is missing outside the wrapper`);
});

test('the socket probe (SF-161): connected and exit 0 on an abstract socket that listens; the error\'s code and exit 2 on one nobody listens on', async () => {
  const name = `sf-smoke-${process.pid.toString(16).padStart(16, '0')}`;
  const run = (): { code: number; stdout: string } => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, ['-e', socketProbeScript(name)], { encoding: 'utf8' }) };
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      return { code: failed.status, stdout: failed.stdout };
    }
  };
  assert.deepEqual(run(), { code: 2, stdout: 'ECONNREFUSED\n' });
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(`\0${name}`, resolve));
  try {
    const connected = await new Promise<{ code: number; stdout: string }>((resolve) => {
      execFile(process.execPath, ['-e', socketProbeScript(name)], { encoding: 'utf8' }, (error, stdout) => resolve({ code: error === null ? 0 : (error.code as number), stdout }));
    });
    assert.deepEqual(connected, { code: 0, stdout: 'connected\n' });
  } finally {
    server.close();
  }
});
