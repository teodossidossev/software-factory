// The memory policy of a job's runner (src/runner-memory.ts): at its start the runner raises its own
// OOM score adjustment to 1000 with one write (a failed write is one log line and the start goes on),
// and reads the heap cap of its own workspace (job_node_heap_mb), which the commands of the job's
// agents get as NODE_OPTIONS: through the Claude Code sessions' settings' env and the Codex runs'
// environment; without it neither has NODE_OPTIONS, whatever the parent's environment holds. The
// SDK starts Claude Code itself as before, without NODE_OPTIONS. The startup cases write a temporary file, never the real /proc;
// end to end, the real sf serve and runner with the fake agents.
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateEnvironment } from '../src/gate.js';
import { saveRegistry } from '../src/registry.js';
import { jobNodeOptions, startRunnerMemory } from '../src/runner-memory.js';
import { JOB_SESSION_SETTINGS, jobSessionSettings, sessionEnvironment } from '../src/session.js';
import { CLAUDE_CLEAN, GATE_CLEAN, gateEnv, mrText } from './support/gate.js';
import { bwrapLog, call, codexScript, newEnv, newRepo, putTask, reviewScript, script, serve, stop, temp, waitFor } from './support/harness.js';

const PARENT = { PATH: '/bin', HOME: '/h', NODE_OPTIONS: '--max-old-space-size=99999 --inspect' };

// A directory with an empty stand-in for /proc/self/oom_score_adj and a registry of the given entries.
async function setup(name: string, workspaces: Record<string, Record<string, unknown>>): Promise<{ dir: string; oom: string; config: string }> {
  const dir = join(temp, name);
  const config = join(dir, 'config');
  await mkdir(config, { recursive: true });
  const oom = join(dir, 'oom_score_adj');
  await writeFile(oom, '');
  await saveRegistry({ workspaces: Object.fromEntries(Object.entries(workspaces).map(([key, entry]) => [key, { read_checkout: '/srv/app', ...entry }])) }, config);
  return { dir, oom, config };
}

test('startup: one write of 1000 to the OOM score file and nothing logged; the heap cap of the runner\'s own workspace, never another\'s, in both agent environments in place of the parent\'s NODE_OPTIONS', async () => {
  const { oom, config } = await setup('startup', { app: { job_node_heap_mb: 2048 }, other: { job_node_heap_mb: 512 }, plain: {} });
  const lines: string[] = [];
  await startRunnerMemory('app', { oomScoreAdjPath: oom, configDir: config, log: (line) => lines.push(line) });
  assert.equal(await readFile(oom, 'utf8'), '1000');
  assert.equal(lines.length, 0);
  assert.equal(jobNodeOptions(), '--max-old-space-size=2048');
  assert.deepEqual(sessionEnvironment(PARENT), { PATH: '/bin', HOME: '/h', NODE_OPTIONS: '--max-old-space-size=2048' });
  assert.deepEqual(gateEnvironment(PARENT), { PATH: '/bin', HOME: '/h', NODE_OPTIONS: '--max-old-space-size=2048' });
  // The SDK starts Claude Code without NODE_OPTIONS: the session's settings carry it to its commands.
  assert.deepEqual(jobSessionSettings(sessionEnvironment(PARENT)), { disableAllHooks: true, env: { NODE_OPTIONS: '--max-old-space-size=2048' } });

  await writeFile(oom, '');
  await startRunnerMemory('other', { oomScoreAdjPath: oom, configDir: config, log: (line) => lines.push(line) });
  assert.equal(await readFile(oom, 'utf8'), '1000');
  assert.equal(jobNodeOptions(), '--max-old-space-size=512');

  // Without the key the parent's NODE_OPTIONS stays out, as before.
  await startRunnerMemory('plain', { oomScoreAdjPath: oom, configDir: config, log: (line) => lines.push(line) });
  assert.equal(jobNodeOptions(), undefined);
  assert.deepEqual(sessionEnvironment(PARENT), { PATH: '/bin', HOME: '/h' });
  assert.deepEqual(gateEnvironment(PARENT), { PATH: '/bin', HOME: '/h' });
  assert.deepEqual(jobSessionSettings(sessionEnvironment(PARENT)), JOB_SESSION_SETTINGS);
  assert.deepEqual([...lines], []);
});

test('startup: a failed write (no such file, a directory, a read-only file) is one line naming its code, and the start goes on to read the heap cap', async () => {
  const { dir, config } = await setup('failed-write', { app: { job_node_heap_mb: 1024 } });
  const readOnly = join(dir, 'read-only');
  await writeFile(readOnly, '');
  await chmod(readOnly, 0o444);
  const cases: Array<[string, RegExp]> = [[join(dir, 'missing', 'oom_score_adj'), /\(ENOENT\)/], [dir, /\(EISDIR\)/]];
  if (process.getuid?.() !== 0) {
    cases.push([readOnly, /\(EACCES\)/]);
  }
  for (const [path, code] of cases) {
    const lines: string[] = [];
    await startRunnerMemory('app', { oomScoreAdjPath: path, configDir: config, log: (line) => lines.push(line) });
    assert.equal(lines.length, 1, path);
    assert.match(lines[0]!, /^the OOM score could not be raised to 1000 \(E[A-Z]+\); the job goes on$/);
    assert.match(lines[0]!, code);
    assert.equal(jobNodeOptions(), '--max-old-space-size=1024', path);
  }
  // Never created by the start.
  await assert.rejects(readFile(join(dir, 'missing', 'oom_score_adj')), { code: 'ENOENT' });
  assert.equal(await readFile(readOnly, 'utf8'), '');
});

test('startup: no cap for a workspace not registered (an inherited property name included), a missing registry, or one that cannot be read; only the last is logged, with its message, and the start goes on', async () => {
  const { dir, oom, config } = await setup('no-cap', { app: { job_node_heap_mb: 1024 } });
  const lines: string[] = [];
  const log = (line: string): void => void lines.push(line);
  for (const name of ['nope', 'constructor', 'toString']) {
    await startRunnerMemory('app', { oomScoreAdjPath: oom, configDir: config, log });
    await startRunnerMemory(name, { oomScoreAdjPath: oom, configDir: config, log });
    assert.equal(jobNodeOptions(), undefined, name);
  }
  await startRunnerMemory('app', { oomScoreAdjPath: oom, configDir: join(dir, 'no-config'), log });
  assert.equal(jobNodeOptions(), undefined);
  assert.equal(lines.length, 0);

  // A registry that cannot be read: a cap from an earlier start does not stay.
  await startRunnerMemory('app', { oomScoreAdjPath: oom, configDir: config, log });
  await writeFile(join(config, 'workspaces.json'), JSON.stringify({ workspaces: { app: { read_checkout: '/srv/app', job_node_heap_mb: 0 } } }));
  await startRunnerMemory('app', { oomScoreAdjPath: oom, configDir: config, log });
  assert.equal(jobNodeOptions(), undefined);
  assert.deepEqual(lines, ['the Node heap cap of the job\'s agents is not set: workspaces.json is invalid: workspaces.app.job_node_heap_mb: Too small: expected number to be >0.']);
  assert.equal(await readFile(oom, 'utf8'), '1000'.repeat(9));
});

// Whether this process may write its own OOM score adjustment: its current value written again,
// which changes nothing.
async function ownScoreWritable(own: string): Promise<boolean> {
  try {
    await writeFile('/proc/self/oom_score_adj', own, { flag: 'r+' });
    return true;
  } catch {
    return false;
  }
}

interface Memory {
  // The NODE_OPTIONS in the agent process's own environment, as it was started.
  nodeOptions: string | null;
  oomScoreAdj: string | null;
}

// What each run of a fake agent logged of its memory settings: its own environment's NODE_OPTIONS
// and OOM score, and for Claude Code the NODE_OPTIONS of its settings' env (the --settings flag,
// null without), which it passes on top of its own environment to every command it runs. Codex
// has no settings: its commands get its own environment.
async function memoryLog(home: string, file: string): Promise<Array<Memory & { settings?: string | null }>> {
  return (await readFile(join(home, file), 'utf8')).trim().split('\n').map((line) => {
    const { argv, memory } = JSON.parse(line) as { argv: string[]; memory: Memory };
    if (file === 'fake-codex.log') {
      return memory;
    }
    const at = argv.indexOf('--settings');
    const settings = at >= 0 ? JSON.parse(argv[at + 1]!) as { env?: Record<string, string> } : {};
    return { ...memory, settings: settings.env?.NODE_OPTIONS ?? null };
  });
}

// A job through the real sf serve and runner: the Implementer's turn and MR preparation, the Claude
// review and the Codex gate (in the fake bwrap, or launched directly with the sandbox off). The
// commands of every agent run get nodeOptions: each Claude Code session in its settings' env, the
// gate in its own environment. The SDK starts each Claude Code process unchanged, with no
// NODE_OPTIONS of its own. Every agent run has the runner's OOM score unless the runner logged that
// it could not raise it; sf serve keeps the test's own score. The parent's NODE_OPTIONS never
// reaches an agent.
async function launched(name: string, heapMb: number | undefined, sandbox: 'on' | 'off', nodeOptions: string | null): Promise<void> {
  const env = await newEnv(name, gateEnv({ NODE_OPTIONS: '--max-old-space-size=7777', ...(sandbox === 'off' ? { SF_SANDBOX: 'off' } : {}) }));
  const repo = await newRepo(env, `${name}-repo`, false);
  if (heapMb !== undefined) {
    await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, job_node_heap_mb: heapMb } } }, env.config);
  }
  await putTask(env, repo, 'M-1', 'Cap the heap');
  await script(env, [
    { write: { 'README.md': 'capped\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/M-1.mr.md': mrText('feat(M-1): Cap the heap') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLAUDE_CLEAN }]);
  await codexScript(env, [{ output: GATE_CLEAN }]);
  const own = (await readFile('/proc/self/oom_score_adj', 'utf8')).trim();
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'M-1' });
    await waitFor(served, 'M-1', 'ready_for_human_review', 1);
    assert.equal((await readFile(`/proc/${served.child.pid}/oom_score_adj`, 'utf8')).trim(), own);
  } finally {
    await stop(served);
  }
  const runnerLog = await readFile(join(env.state, 'jobs', 'app', 'M-1', 'runner.log'), 'utf8');
  const raised = !runnerLog.includes('the OOM score could not be raised');
  // Where this process may write its own score (the same value again), the runner raised its own.
  if (await ownScoreWritable(own)) {
    assert.ok(raised, runnerLog);
  }
  // The gate and both Implementer turns went through bwrap with the sandbox on, and were launched
  // directly with it off.
  const [gateRuns, allRuns] = [(await bwrapLog(env)).length, (await bwrapLog(env, { implementer: true })).length];
  assert.equal(gateRuns > 0, sandbox === 'on');
  assert.equal(allRuns - gateRuns, sandbox === 'on' ? 2 : 0);
  const runs = { implementer: await memoryLog(env.home, 'fake-claude.log'), review: await memoryLog(env.home, 'fake-review.log'), gate: await memoryLog(env.home, 'fake-codex.log') };
  assert.deepEqual([runs.implementer.length, runs.review.length, runs.gate.length], [2, 1, 1]);
  for (const [agent, memories] of Object.entries(runs)) {
    for (const memory of memories) {
      if (agent === 'gate') {
        assert.equal(memory.nodeOptions, nodeOptions, `${name} ${agent}: its environment`);
      } else {
        assert.equal(memory.settings, nodeOptions, `${name} ${agent}: its settings' env`);
        assert.equal(memory.nodeOptions, null, `${name} ${agent}: the Claude Code process itself`);
      }
      if (raised) {
        assert.equal(memory.oomScoreAdj, '1000', `${name} ${agent}`);
      }
    }
  }
}

test('end to end, the sandbox on: with job_node_heap_mb the commands of the Implementer and the gate in bwrap, and of the Claude review, get its NODE_OPTIONS, and every agent the runner\'s OOM score', async () => {
  await launched('memory-capped', 3072, 'on', '--max-old-space-size=3072');
});

test('end to end, the sandbox off: with job_node_heap_mb the commands of the Implementer and the gate launched directly get its NODE_OPTIONS too', async () => {
  await launched('memory-capped-direct', 1536, 'off', '--max-old-space-size=1536');
});

test('end to end, without job_node_heap_mb: no agent or its commands get NODE_OPTIONS, though sf serve and the runner have the parent\'s, in bwrap or directly', async () => {
  await launched('memory-plain', undefined, 'on', null);
  await launched('memory-plain-direct', undefined, 'off', null);
});
