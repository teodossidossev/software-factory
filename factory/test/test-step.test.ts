// The test step (src/execution/test-step.ts) on its own, with an in-memory job store and the
// other ports faked: a run that stops after its tree is known, before any command (its sandbox
// could not be built), is unavailable and its record still names the tree; on the worktree the
// tree is the iteration's commit_tree only while the job's base_commit is the meta's. Each such end
// writes the record twice: the classic record, then, once its result is published, the record
// with that result's id attached; a superseded run writes nothing. The rest of
// the step, end to end through sf serve, is test/tests-flow.test.ts's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import type { RunningReview } from '../src/execution/shared.js';
import { checkAcceptable, TestStep, type TestStepPorts } from '../src/execution/test-step.js';
import { checkpointStore, type WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { WORKFLOW_COMMAND_SANDBOX_STOP } from '../src/execution/workflow-guarded-decisions.js';
import { tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { buildWorkflow } from '../src/workflow.js';
import { checkCommandEvidence, readCommandCheck } from '../src/execution/workflow-command-adapters.js';
import { FactoryError } from '../src/errors.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import type { TestsRecord } from '../src/test-command.js';

const TREE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

// A run of 'exit 0' on the worktree of a job at jobBase, whose iteration's meta has TREE against
// metaBase, and whose sandbox cannot be built (a state directory under a file cannot be made: the
// path denials refuse, before any command). What it stopped with, wrote and appended, and the
// running reviews left.
// superseded: the job read at the run's end is another one (same ticket, created later): the run
// ends there, no record, no event, no result. results: the unified results written to the job's
// directory (jobs-state/jobs/app/T-1).
// inspect: run before the folder goes, with the real job store, the job and the records written.
async function unbuildable(jobBase: string, metaBase: string, superseded = false, inspect?: (store: JobStore, job: Job, written: TestsRecord[]) => Promise<void>): Promise<{ error: { code: string; message: string } | undefined; written: TestsRecord[]; events: Array<Record<string, unknown>>; reviews: number; results: ReviewResult[] }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-test-step-'));
  try {
    await writeFile(join(root, 'file'), '');
    const job = { workspace: 'app', ticket: 'T-1', iteration: 1, state: 'preparing_mr', created_at: '2026-12-04T00:00:00.000Z', worktree: root, base_commit: jobBase, target_commit: null, builds_on: null } as unknown as Job;
    const written: TestsRecord[] = [];
    const events: Array<Record<string, unknown>> = [];
    let stopped!: (error: { code: string; message: string } | undefined) => void;
    const transition = new Promise<{ code: string; message: string } | undefined>((resolve) => (stopped = resolve));
    const store = new JobStore(join(root, 'jobs-state'));
    await mkdir(store.dir('app', 'T-1'), { recursive: true });
    const jobs = {
      root: store.root,
      dir: (workspace: string, ticket: string) => store.dir(workspace, ticket),
      // The step reads the job only at the run's end.
      read: async () => {
        if (superseded) {
          stopped(undefined);
          return { ...job, created_at: '2026-12-05T00:00:00.000Z' };
        }
        return job;
      },
      readMeta: async () => ({ base_commit: metaBase, commit_tree: TREE }) as unknown as IterationMeta,
      readTests: async () => undefined,
      writeTests: async (_workspace: string, _ticket: string, _n: number, record: TestsRecord) => void written.push(record),
      appendEvent: async (_workspace: string, _ticket: string, event: Record<string, unknown>) => void events.push(event),
    } as unknown as JobStore;
    const reviews = new Map<string, RunningReview>();
    const step = new TestStep({
      store: { jobs, job: async () => job, transition: async (_job: Job, _to: string, _action: string, error?: { code: string; message: string }) => (stopped(error), job) },
      locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work(), lockProc: undefined },
      sessions: { live: new Map(), reviews, appendLive: async () => undefined, afterSession: async () => undefined },
      runner: { serveRunners: () => assert.fail('no runners'), runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }), runners: undefined },
      settings: { config: { stateDir: join(root, 'file', 'state'), worktreeRoot: join(root, 'worktrees') } as Config, handbook: '', resolve: async () => assert.fail('no registry'), maxRunning: undefined, archiveTicket: undefined },
      stop: { isStopping: () => false, setStopping: () => undefined },
      fix: async () => assert.fail('no Tests Fix'),
    });
    step.start(job, { name: 'app', workCheckout: root } as Workspace, 'exit 0', { attempts: 1, passed: () => assert.fail('not a pass') });
    const error = await transition;
    // Past the end: anything the run still wrote is on disk.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await inspect?.(store, job, written);
    return { error, written, events, reviews: reviews.size, results: await jobReviewResults(store, { workspace: 'app', ticket: 'T-1', iteration: 1 }) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// The two writes of a run's end: the classic record, then the same record with the published
// result attached (its id, no tree: no command ran, so none was captured; no source: no reuse).
function attached(written: TestsRecord[], results: ReviewResult[]): void {
  assert.equal(written.length, 2);
  const [classic, attachment] = written;
  assert.equal(Object.hasOwn(classic!, 'workflow_result'), false);
  assert.equal(results.length, 1);
  assert.deepEqual(attachment, { ...classic, workflow_result: { attempt: results[0]!.attempt } });
  assert.deepEqual(results[0]!.command_proof, {
    command_sha256: createHash('sha256').update('exit 0', 'utf8').digest('hex'), started_at: classic!.started_at, ended_at: classic!.ended_at, outcome: 'unavailable',
  });
}

test('a run whose sandbox cannot be built after its tree is known is unavailable, and its record names the tree: no tests_started, no run', async () => {
  const { error, written, events, reviews, results } = await unbuildable(BASE, BASE);
  assert.equal(error?.code, 'tests_unavailable');
  attached(written, results);
  const [record] = written;
  assert.deepEqual([record!.outcome, record!.tree, record!.command, record!.exit_code, Object.hasOwn(record!, 'reused'), Object.hasOwn(record!, 'merged_into')], ['unavailable', TREE, 'exit 0', null, false, false]);
  assert.match(record!.reason!, /^the sandbox could not be built: The factory folder \S+ \(the state directory or SF_WORKTREE_ROOT\) does not exist and could not be made/u);
  assert.deepEqual(events.map((event) => [event.type, event.outcome]), [['tests', 'unavailable']]);
  assert.equal(reviews, 0);
  // Its unified result: needs_human with the reason, the host path in it withheld; no command ran, no log.
  assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status, result.evidence, result.omissions]), [['tests', 1, 'needs_human', [], []]]);
  assert.match(results[0]!.reason!, /^the sandbox could not be built: The factory folder \[path withheld\] \(the state directory or SF_WORKTREE_ROOT\) does not exist/u);
});

test('a run whose job was replaced by the time it ended (superseded) leaves no record, no event and no unified result', async () => {
  const { error, written, events, results } = await unbuildable(BASE, BASE, true);
  assert.deepEqual([error, written, events, results], [undefined, [], [], []]);
});

test('an Accept needs a failed run; the classic engine accepts an unavailable one, the workflow engine refuses it (invalid_state), a reclassified e2e timeout too', () => {
  const failed = { command: 'npm test', started_at: '2026-12-04T00:00:00.000Z', ended_at: '2026-12-04T00:01:00.000Z', outcome: 'failed' } as TestsRecord;
  const unavailable = { ...failed, outcome: 'unavailable', reason: 'the backend is down' } as TestsRecord;
  const refused = (record: TestsRecord | undefined, kind: 'tests' | 'e2e', workflow: boolean, message: RegExp): void => assert.throws(
    () => checkAcceptable(record, kind, 3, workflow),
    (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && message.test(error.message),
  );
  for (const workflow of [false, true]) {
    assert.doesNotThrow(() => checkAcceptable(failed, 'tests', 3, workflow));
    assert.doesNotThrow(() => checkAcceptable(failed, 'e2e', 3, workflow));
    refused(undefined, 'tests', workflow, /^sf accept needs a failed run of the test command on the last iteration \(3\); it has none\.$/u);
    refused({ ...failed, outcome: 'passed' }, 'e2e', workflow, /e2e command .* its run says passed\.$/u);
    refused({ ...failed, outcome: 'accepted_failing', accepted_from: 'failed' } as TestsRecord, 'tests', workflow, /its run says accepted_failing\.$/u);
  }
  assert.doesNotThrow(() => checkAcceptable(unavailable, 'tests', 3, false));
  assert.doesNotThrow(() => checkAcceptable({ ...unavailable, timed_out: true }, 'e2e', 3, false));
  refused(unavailable, 'tests', true, /^The test command could not run on iteration 3; an Accept counts only over a failed run\. Run it again with sf retry\.$/u);
  refused({ ...unavailable, timed_out: true }, 'e2e', true, /^The e2e command could not run on iteration 3 \(its timeout was found to be the environment's\); an Accept counts only over a failed run/u);
});

test('the unavailable run\'s proof: its own command and tree read it as unavailable, never floor-eligible; another command or tree is a proof gap; an Accept over it earns no credit and cites no evidence', async () => {
  const checks: unknown[] = [];
  await unbuildable(BASE, BASE, false, async (store, job, written) => {
    const attachment = written[1]!;
    await store.writeTests('app', 'T-1', 1, attachment);
    const attempt = (attachment.workflow_result as { attempt: string }).attempt;
    const real = { ...job, base_commit: BASE } as Job;
    const own = await readCommandCheck(store, real, 'tests', TREE, 'exit 0', 'completion', attempt);
    checks.push([own.disposition, own.result?.status, typeof own.reason, own.floorEligible]);
    checks.push((await readCommandCheck(store, real, 'tests', TREE, 'exit 1', 'completion', attempt)).reason);
    checks.push((await readCommandCheck(store, real, 'tests', 'd'.repeat(40), 'exit 0', 'completion', attempt)).reason);
    checks.push((await readCommandCheck(store, real, 'tests', TREE, 'exit 0', 'completion', '20261204T000000000Z-00000000')).reason);
    await store.writeTests('app', 'T-1', 1, { ...attachment, outcome: 'accepted_failing', accepted_at: '2026-12-04T01:00:00.000Z', accepted_from: 'unavailable' });
    const accepted = await readCommandCheck(store, real, 'tests', TREE, 'exit 0', 'completion', attempt);
    checks.push([accepted.disposition, accepted.result?.status, accepted.floorEligible]);
    checks.push(await checkCommandEvidence(store, real, [accepted]));
  });
  assert.deepEqual(checks, [
    ['unavailable', 'needs_human', 'string', false],
    'proof_gap', 'proof_gap', 'proof_gap',
    ['accepted_unavailable', 'needs_human', false],
    { status: 'needs_human', reason: 'no_readable_evidence', missing: [0] },
  ]);
});

test('on the worktree of a job whose base_commit moved since the iteration (a move onto origin/<base>), the commit_tree is not its tree: the record names none', async () => {
  const { error, written, results } = await unbuildable('c'.repeat(40), BASE);
  assert.equal(error?.code, 'tests_unavailable');
  attached(written, results);
  assert.deepEqual([written[0]!.outcome, Object.hasOwn(written[0]!, 'tree')], ['unavailable', false]);
});

// A workflow job's guarded test run on Core's job store: its frozen tests step (its snapshot and its
// checkpoint at the step), a fake bwrap on PATH that marks its start and runs the command, and the
// command made from the state directory. unbuildable: the worktree root sits under a file, so the path
// denials cannot be built (before the launch); lane: the run takes the test lane. How the step ended
// (its stop, or the pass), the records written, whether the command started, whether the lane file is
// a folder at the end, and the guarded refusal records the job's folder holds.
async function guardedRun(command: (stateDir: string) => string, options: { unbuildable?: boolean; lane?: boolean } = {}): Promise<{ stop: { code: string; message: string } | undefined; passed: boolean; written: TestsRecord[]; started: boolean; laneFolder: boolean; refusals: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-test-step-guarded-'));
  const { PATH: path, HOME: home } = process.env;
  try {
    await writeFile(join(root, 'file'), '');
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
    const config = {
      stateDir, worktreeRoot: options.unbuildable === true ? join(root, 'file', 'worktrees') : join(stateDir, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true,
      gate: { on: true }, maxIterations: 3, gateMaxRounds: 5, testLane: options.lane === true, testTimeoutMs: 60_000,
    } as Config;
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
      bindings: { executors: { command: { kind: 'command', handler: 'command' } }, actions: { tests: { executor: 'command', handler: 'tests' } }, commands: { tests: { setting: 'test_command' } } },
      flow: { id: 'root', kind: 'sequential', children: [{ id: 'run_tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }] },
    };
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: { tests: null } };
    await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
    const settings = { config, handbook: '', resolve: async () => workspace, maxRunning: undefined, archiveTicket: undefined };
    const taken = await tryLock(lockPath(jobDir));
    assert.ok('held' in taken);
    try {
      await (await checkpointStore({ store: core, locks: core, settings } as unknown as WorkflowPorts, job)).initialize({ stepId: 'run_tests', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    } finally {
      await taken.held.release();
    }
    const written: TestsRecord[] = [];
    let ended!: (end: { stop?: { code: string; message: string }; passed?: boolean }) => void;
    const end = new Promise<{ stop?: { code: string; message: string }; passed?: boolean }>((resolve) => (ended = resolve));
    const jobs = new Proxy(core.jobs, {
      get: (target, key) => (key === 'writeTests'
        ? async (...args: Parameters<JobStore['writeTests']>) => (written.push(args[3]), target.writeTests(...args))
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
    const step = new TestStep({
      store: store as unknown as TestStepPorts['store'], locks: core,
      sessions: { live: new Map(), reviews: new Map(), appendLive: async () => undefined, afterSession: async () => undefined },
      runner: { serveRunners: () => assert.fail('no runners'), runnerJob: () => ({ workspace: 'app', ticket: 'T-1' }), runners: undefined },
      settings, stop: { isStopping: () => false, setStopping: () => undefined },
      fix: async () => assert.fail('no Tests Fix'),
    } as unknown as TestStepPorts);
    step.start(job, workspace, command(stateDir), { attempts: 1, passed: () => ended({ passed: true }) });
    const outcome = await end;
    const lane = await stat(join(stateDir, 'test-lane.lock')).catch(() => undefined);
    const refusals = await readdir(join(jobDir, 'guarded-refusals')).catch(() => [] as string[]);
    return { stop: outcome.stop, passed: outcome.passed === true, written, started: existsSync(marker), laneFolder: lane?.isDirectory() === true, refusals };
  } finally {
    process.env.PATH = path;
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

test('a guarded run whose path denials cannot be built (before its launch) stops at its sanitized prelaunch refusal: sandbox_unavailable, nothing started, no diagnostics', async () => {
  const { stop, passed, written, started } = await guardedRun(() => 'exit 0', { unbuildable: true });
  assert.deepEqual([stop, passed, started], [{ code: 'sandbox_unavailable', message: WORKFLOW_COMMAND_SANDBOX_STOP }, false, false]);
  // The record and, once its result is published, the record with that result attached: both the typed stop.
  assert.equal(written.length, 2);
  assert.ok(written.every((record) => record.outcome === 'unavailable' && record.reason === 'sandbox_unavailable' && record.stop_code === 'sandbox_unavailable' && record.output === ''));
  assert.ok(!JSON.stringify(written).includes('could not be built'), 'none of the failure\'s diagnostics');
});

test('a guarded run whose lane cannot be released after the command completed keeps its result (the pass), logged, and is never staged as a refusal (proof that nothing started)', async () => {
  // The command completes after turning its lane file into a folder: the lane's release cannot empty its
  // holder line then, and (its log made to throw here) rejects, after the run.
  const lane = (stateDir: string): string => join(stateDir, 'test-lane.lock');
  const logged: string[] = [];
  const log = console.error;
  console.error = (...args: unknown[]): void => {
    const line = args.map(String).join(' ');
    logged.push(line);
    if (line.includes('holder line')) {
      throw new Error('the lane could not be released');
    }
  };
  let ran: Awaited<ReturnType<typeof guardedRun>>;
  try {
    ran = await guardedRun((stateDir) => `rm -f '${lane(stateDir)}' && mkdir '${lane(stateDir)}'`, { lane: true });
  } finally {
    console.error = log;
    // The lane's helper (flock's cat, this process's child) outlives the failed release: ended here.
    for (const pid of (await readdir('/proc').catch(() => [] as string[])).filter((name) => /^\d+$/u.test(name))) {
      const fields = /^\d+ \((.*)\) \S+ (\d+)/u.exec(await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''));
      if (fields?.[1] === 'cat' && Number(fields[2]) === process.pid) {
        process.kill(Number(pid));
      }
    }
  }
  const { stop, passed, written, started, laneFolder, refusals } = ran;
  assert.deepEqual([started, laneFolder], [true, true], 'the command ran, and the release then failed');
  assert.ok(logged.some((line) => line.includes('the test lane could not be released after the run of iteration 1; its result stands: the lane could not be released')), 'the release failure logged');
  // The completed run's result stands: the pass, no typed stop, and no refusal staged as proof that nothing started.
  assert.deepEqual([stop, passed], [undefined, true]);
  assert.ok(written.length > 0 && written.every((record) => record.outcome === 'passed' && record.stop_code === undefined));
  assert.deepEqual(refusals, [], 'no refusal staged');
});
