// The e2e step (src/execution/e2e-step.ts) of a workflow job on its own: a guarded run on Core's job
// store, its frozen e2e step (its snapshot and its checkpoint at the step), a fake bwrap on PATH that
// marks its start and runs the command, and the host-wide e2e lock. Once the guarded command ran, a
// lock that cannot be released keeps the run's result: the release failure is logged, never turned
// into a stop of its own. The rest of the step, end to end through sf serve, is test/e2e-flow.test.ts's.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import type { E2eRecord } from '../src/e2e-command.js';
import { E2E_LOCK_FILE } from '../src/e2e-lock.js';
import { Core } from '../src/execution/core.js';
import { E2eStep } from '../src/execution/e2e-step.js';
import type { TestStepPorts } from '../src/execution/test-step.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import type { IterationMeta, Job, JobStore } from '../src/jobs.js';
import { tryLock } from '../src/pid-lock.js';
import type { Workspace } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';

// A guarded e2e run of command (made from the state directory) on a workflow job: how the step ended
// (its stop, or the pass), the records written, whether the command started, whether the e2e lock file
// is a folder at the end, and the guarded refusal records the job's folder holds.
async function guardedE2e(command: (stateDir: string) => string): Promise<{ stop: { code: string; message: string } | undefined; passed: boolean; written: E2eRecord[]; started: boolean; lockFolder: boolean; refusals: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-e2e-step-guarded-'));
  const { PATH: path, HOME: home } = process.env;
  try {
    // A home of its own: the path denials read the user's agent settings there.
    await mkdir(join(root, 'home'));
    process.env.HOME = join(root, 'home');
    const stateDir = join(root, 'state');
    const worktree = join(stateDir, 'worktrees', 'app', 'T-1');
    await mkdir(worktree, { recursive: true });
    const bin = join(root, 'bin');
    await mkdir(bin);
    const marker = join(root, 'started');
    await writeFile(join(bin, 'bwrap'), ['#!/bin/sh', `: > '${marker}'`, 'dir=', 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do', '  if [ "$1" = --chdir ]; then dir=$2; fi', '  shift', 'done', 'shift',
      'if [ -n "$dir" ]; then cd "$dir" || exit 1; fi', 'exec "$@"', ''].join('\n'));
    await chmod(join(bin, 'bwrap'), 0o755);
    process.env.PATH = `${bin}:${path ?? ''}`;
    const config = { stateDir, worktreeRoot: join(stateDir, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, e2eTimeoutMs: 60_000 } as Config;
    const workspace = { name: 'app', workCheckout: worktree } as Workspace;
    const core = new Core(config, async () => workspace, () => undefined, '', {});
    const job = {
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree,
      prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
      created_at: '2026-12-15T09:00:00.000Z', updated_at: '2026-12-15T09:00:00.000Z', mr: null, engine: 'workflow',
    } as unknown as Job;
    await core.jobs.write(job);
    const jobDir = core.jobs.dir('app', 'T-1');
    const template = {
      schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
      bindings: { executors: { command: { kind: 'command', handler: 'command' } }, actions: { e2e: { executor: 'command', handler: 'e2e' } }, commands: { e2e: { setting: 'e2e_command' } } },
      flow: { id: 'root', kind: 'sequential', children: [{ id: 'run_e2e', executor: 'command', action: 'e2e', command: 'e2e', lock: null, ports: [] }] },
    };
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { e2e: null } };
    await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
    const settings = { config, handbook: '', resolve: async () => workspace, maxRunning: undefined, archiveTicket: undefined };
    const taken = await tryLock(lockPath(jobDir));
    assert.ok('held' in taken);
    try {
      await (await checkpointStore({ store: core, locks: core, settings } as unknown as WorkflowPorts, job)).initialize({ stepId: 'run_e2e', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    } finally {
      await taken.held.release();
    }
    const written: E2eRecord[] = [];
    let ended!: (end: { stop?: { code: string; message: string }; passed?: boolean }) => void;
    const end = new Promise<{ stop?: { code: string; message: string }; passed?: boolean }>((resolve) => (ended = resolve));
    // The iteration's meta: its base commit, no changed path.
    const meta = { iteration: 1, base_commit: 'b'.repeat(40), changed_files: [] } as unknown as IterationMeta;
    const jobs = new Proxy(core.jobs, {
      get: (target, key) => (key === 'writeTests'
        ? async (...args: Parameters<JobStore['writeTests']>) => (written.push(args[3] as E2eRecord), target.writeTests(...args))
        : key === 'readMeta' ? async () => meta
          : typeof Reflect.get(target, key) === 'function' ? (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target) : Reflect.get(target, key)),
    });
    const store = {
      jobs, job: (w: string, t: string) => core.job(w, t),
      transition: async (current: Job, to: Job['state'], action: string, error?: { code: string; message: string }, ...rest: unknown[]) => {
        const next = await (core.transition as (...args: unknown[]) => Promise<Job>)(current, to, action, error, ...rest);
        ended({ ...(error !== undefined ? { stop: error } : {}) });
        return next;
      },
    };
    const step = new E2eStep({
      store: store as unknown as TestStepPorts['store'], locks: core,
      sessions: { live: new Map(), reviews: new Map(), appendLive: async () => undefined, afterSession: async () => undefined },
      runner: { serveRunners: () => assert.fail('no runners'), runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }), runners: undefined },
      settings, stop: { isStopping: () => false, setStopping: () => undefined },
      fix: async () => assert.fail('no E2E Fix'),
    } as unknown as TestStepPorts);
    step.start(job, workspace, { command: command(stateDir), ports: [] }, { attempts: 1, passed: () => ended({ passed: true }) });
    const outcome = await end;
    const lock = await stat(join(stateDir, E2E_LOCK_FILE)).catch(() => undefined);
    const refusals = await readdir(join(jobDir, 'guarded-refusals')).catch(() => [] as string[]);
    return { stop: outcome.stop, passed: outcome.passed === true, written, started: existsSync(marker), lockFolder: lock?.isDirectory() === true, refusals };
  } finally {
    process.env.PATH = path;
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

test('a guarded e2e run whose lock cannot be released after the command completed keeps its result (the pass), logged, and is never a stop or a refusal of its own', async () => {
  // The command completes after turning the e2e lock file into a folder: the lock's release cannot
  // empty its holder line then, and (its log made to throw here) rejects, after the run.
  const lock = (stateDir: string): string => join(stateDir, E2E_LOCK_FILE);
  const logged: string[] = [];
  const log = console.error;
  console.error = (...args: unknown[]): void => {
    const line = args.map(String).join(' ');
    logged.push(line);
    if (line.includes('holder line')) {
      throw new Error('the lock could not be released');
    }
  };
  let ran: Awaited<ReturnType<typeof guardedE2e>>;
  try {
    ran = await guardedE2e((stateDir) => `rm -f '${lock(stateDir)}' && mkdir '${lock(stateDir)}'`);
  } finally {
    console.error = log;
    // The lock's helper (flock's cat, this process's child) outlives the failed release: ended here.
    for (const pid of (await readdir('/proc').catch(() => [] as string[])).filter((name) => /^\d+$/u.test(name))) {
      const fields = /^\d+ \((.*)\) \S+ (\d+)/u.exec(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''));
      if (fields?.[1] === 'cat' && Number(fields[2]) === process.pid) {
        process.kill(Number(pid));
      }
    }
  }
  const { stop, passed, written, started, lockFolder, refusals } = ran;
  assert.deepEqual([started, lockFolder], [true, true], 'the command ran, and the release then failed');
  assert.ok(logged.some((line) => line.includes('the e2e lock could not be released after the run of iteration 1; its result stands')), 'the release failure logged');
  // The completed run's result stands: the pass, no typed stop, no refusal staged.
  assert.deepEqual([stop, passed], [undefined, true]);
  assert.ok(written.length > 0 && written.every((record) => record.outcome === 'passed' && record.stop_code === undefined));
  assert.deepEqual(refusals, [], 'no refusal staged');
});
