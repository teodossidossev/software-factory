// The test step (src/execution/test-step.ts) on its own, for a job of the workflow engine at its tests
// step, on Core's job store, locks and gate: a run whose sandbox cannot be built stops before its command
// starts (sandbox_unavailable, nothing of the diagnostic kept), and its record still names the tree it was
// to run on; on the worktree the tree is the iteration's commit_tree only while the job's base_commit is
// the meta's. Each such end writes the record twice: first alone, then, once its result is published, with
// that result's id attached; a superseded run writes nothing. The rest of the step, end to end
// through sf serve, is test/tests-flow.test.ts's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { Core } from '../src/execution/core.js';
import type { LockPort } from '../src/execution/ports.js';
import { checkAcceptable, TestStep } from '../src/execution/test-step.js';
import { WORKFLOW_COMMAND_SANDBOX_STOP } from '../src/execution/workflow-guarded-decisions.js';
import { checkCommandEvidence, readCommandCheck } from '../src/execution/workflow-command-adapters.js';
import { FactoryError } from '../src/errors.js';
import type { IterationMeta, Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { jobReviewResults } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import type { TestsRecord } from '../src/test-command.js';
import { RUN_TESTS, seedWorkflow, TESTS_WORKFLOW } from './support/workflow-job.js';

const TREE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

type Inspect = (store: JobStore, job: Job, written: TestsRecord[]) => Promise<void>;

// How a guarded run ended (guardedRun): its stop, or the pass; the records written; its typed events;
// the running reviews left; the unified results in the job's directory; whether the command started;
// whether the lane file is a folder at the end; and the guarded refusal records the job's folder holds.
interface Ran {
  stop: { code: string; message: string } | undefined;
  passed: boolean;
  written: TestsRecord[];
  events: Array<Record<string, unknown>>;
  reviews: number;
  results: ReviewResult[];
  started: boolean;
  laneFolder: boolean;
  refusals: string[];
}

// A run of 'exit 0' on the worktree of a job at jobBase, whose iteration's meta has TREE against
// metaBase, and whose sandbox cannot be built: it stops after its tree is known, before any command.
// superseded, inspect: guardedRun's.
const unbuildable = (jobBase: string, metaBase: string, superseded = false, inspect?: Inspect): Promise<Ran> =>
  guardedRun(() => 'exit 0', { unbuildable: true, jobBase, metaBase, superseded, ...(inspect !== undefined ? { inspect } : {}) });

// The two writes of a run's end: the record, then the same record with the published result attached
// (its id, no tree: no command ran, so none was captured; no source: no reuse).
function attached(written: TestsRecord[], results: ReviewResult[]): void {
  assert.equal(written.length, 2);
  const [initial, attachment] = written;
  assert.equal(Object.hasOwn(initial!, 'workflow_result'), false);
  assert.equal(results.length, 1);
  assert.deepEqual(attachment, { ...initial, workflow_result: { attempt: results[0]!.attempt } });
  assert.deepEqual(results[0]!.command_proof, {
    command_sha256: createHash('sha256').update('exit 0', 'utf8').digest('hex'), started_at: initial!.started_at, ended_at: initial!.ended_at, outcome: 'unavailable',
  });
}

test('a run whose sandbox cannot be built after its tree is known is unavailable, and its record names the tree: no tests_started, no run', async () => {
  const { stop, passed, written, events, reviews, results, started } = await unbuildable(BASE, BASE);
  assert.deepEqual([stop, passed], [{ code: 'sandbox_unavailable', message: WORKFLOW_COMMAND_SANDBOX_STOP }, false]);
  attached(written, results);
  const [record] = written;
  assert.deepEqual([record!.outcome, record!.tree, record!.command, record!.exit_code, Object.hasOwn(record!, 'reused'), Object.hasOwn(record!, 'merged_into')], ['unavailable', TREE, 'exit 0', null, false, false]);
  assert.deepEqual([record!.reason, record!.stop_code], ['sandbox_unavailable', 'sandbox_unavailable']);
  assert.deepEqual(events.map((event) => [event.type, event.outcome]), [['tests', 'unavailable']]);
  assert.deepEqual([reviews, started], [0, false]);
  // Its unified result: needs_human with the same reason; no command ran, no log.
  assert.deepEqual(results.map((result) => [result.step, result.iteration, result.status, result.reason, result.evidence, result.omissions]), [['tests', 1, 'needs_human', 'sandbox_unavailable', [], []]]);
  // Why the path denials could not be built (the worktree root cannot be made) is in none of them.
  assert.doesNotMatch(JSON.stringify([stop, written, events, results]), /could not be (?:built|made)|SF_WORKTREE_ROOT|worktrees/u);
});

test('a run whose job was replaced by the time it ended (superseded) leaves no record, no event and no unified result', async () => {
  const { stop, passed, written, events, results, started } = await unbuildable(BASE, BASE, true);
  assert.deepEqual([stop, passed, written, events, results, started], [undefined, false, [], [], [], false]);
});

test('an Accept needs a failed run: the workflow engine refuses an unavailable one (invalid_state), a reclassified e2e timeout too', () => {
  const failed = { command: 'npm test', started_at: '2026-12-04T00:00:00.000Z', ended_at: '2026-12-04T00:01:00.000Z', outcome: 'failed' } as TestsRecord;
  const unavailable = { ...failed, outcome: 'unavailable', reason: 'the backend is down' } as TestsRecord;
  const refused = (record: TestsRecord | undefined, kind: 'tests' | 'e2e', message: RegExp): void => assert.throws(
    () => checkAcceptable(record, kind, 3, true),
    (error: unknown) => error instanceof FactoryError && error.code === 'invalid_state' && message.test(error.message),
  );
  assert.doesNotThrow(() => checkAcceptable(failed, 'tests', 3, true));
  assert.doesNotThrow(() => checkAcceptable(failed, 'e2e', 3, true));
  refused(undefined, 'tests', /^sf accept needs a failed run of the test command on the last iteration \(3\); it has none\.$/u);
  refused({ ...failed, outcome: 'passed' }, 'e2e', /e2e command .* its run says passed\.$/u);
  refused({ ...failed, outcome: 'accepted_failing', accepted_from: 'failed' } as TestsRecord, 'tests', /its run says accepted_failing\.$/u);
  refused(unavailable, 'tests', /^The test command could not run on iteration 3; an Accept counts only over a failed run\. Run it again with sf retry\.$/u);
  refused({ ...unavailable, timed_out: true }, 'e2e', /^The e2e command could not run on iteration 3 \(its timeout was found to be the environment's\); an Accept counts only over a failed run/u);
});

test('the unavailable run\'s proof: its own command and tree read it as unavailable, never floor-eligible; another command or tree is a proof gap; an Accept over it earns no credit and cites no evidence', async () => {
  const checks: unknown[] = [];
  await unbuildable(BASE, BASE, false, async (store, job, written) => {
    // The record the step left in the store, read as it is.
    const attachment = written[1]!;
    const attempt = (attachment.workflow_result as { attempt: string }).attempt;
    const own = await readCommandCheck(store, job, 'tests', TREE, 'exit 0', 'completion', attempt);
    checks.push([own.disposition, own.result?.status, typeof own.reason, own.floorEligible]);
    checks.push((await readCommandCheck(store, job, 'tests', TREE, 'exit 1', 'completion', attempt)).reason);
    checks.push((await readCommandCheck(store, job, 'tests', 'd'.repeat(40), 'exit 0', 'completion', attempt)).reason);
    checks.push((await readCommandCheck(store, job, 'tests', TREE, 'exit 0', 'completion', '20261204T000000000Z-00000000')).reason);
    await store.writeTests('app', 'T-1', 1, { ...attachment, outcome: 'accepted_failing', accepted_at: '2026-12-04T01:00:00.000Z', accepted_from: 'unavailable' });
    const accepted = await readCommandCheck(store, job, 'tests', TREE, 'exit 0', 'completion', attempt);
    checks.push([accepted.disposition, accepted.result?.status, accepted.floorEligible]);
    checks.push(await checkCommandEvidence(store, job, [accepted]));
  });
  assert.deepEqual(checks, [
    ['unavailable', 'needs_human', 'string', false],
    'proof_gap', 'proof_gap', 'proof_gap',
    ['accepted_unavailable', 'needs_human', false],
    { status: 'needs_human', reason: 'no_readable_evidence', missing: [0] },
  ]);
});

test('on the worktree of a job whose base_commit moved since the iteration (a move onto origin/<base>), the commit_tree is not its tree: the record names none', async () => {
  const { stop, passed, written, results } = await unbuildable('c'.repeat(40), BASE);
  assert.deepEqual([stop?.code, passed], ['sandbox_unavailable', false]);
  attached(written, results);
  assert.deepEqual([written[0]!.outcome, Object.hasOwn(written[0]!, 'tree')], ['unavailable', false]);
});

// A workflow job's guarded test run on a Core of its own, as in its runner: its frozen tests step (its
// snapshot, and its checkpoint with the step's attempt begun under the runner's lock, held until the run
// has settled), a fake bwrap on PATH that marks its start and runs the command, and the command made from
// the state directory. unbuildable: the worktree root sits under a file, so the path denials cannot be
// built (before the launch); lane: the run takes the test lane; jobBase: the job's base_commit (none by
// default), metaBase: the base its iteration's meta has TREE against; superseded: as the run's end gets
// the operation lock, the job in the store is another one (same ticket, created later); inspect: run
// before the folder goes, with the job store, the job and the records written.
async function guardedRun(command: (stateDir: string) => string, options: { unbuildable?: boolean; lane?: boolean; jobBase?: string; metaBase?: string; superseded?: boolean; inspect?: Inspect } = {}): Promise<Ran> {
  const root = await mkdtemp(join(tmpdir(), 'sf-test-step-'));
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
    let stop: Ran['stop'];
    const core = new Core(config, async () => workspace, (stopped) => void (stop = stopped.error), '', { runner: { workspace: 'app', ticket: 'T-1' } });
    const job = {
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: options.jobBase ?? null, target_commit: null, worktree,
      prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
      created_at: '2026-12-15T09:00:00.000Z', updated_at: '2026-12-15T09:00:00.000Z', mr: null, engine: 'workflow',
    } as unknown as Job;
    await core.jobs.write(job);
    await core.jobs.writeIteration('app', 'T-1', { report: '', patch: Buffer.alloc(0), meta: { iteration: 1, base_commit: options.metaBase ?? BASE, commit_tree: TREE } as IterationMeta });
    const jobDir = core.jobs.dir('app', 'T-1');
    const written: TestsRecord[] = [];
    const write = core.jobs.writeTests.bind(core.jobs);
    core.jobs.writeTests = async (...args) => {
      written.push(args[3]);
      return write(...args);
    };
    let passed = false;
    // The run's end is the one turn of the operation lock it takes: once that is over, it has settled.
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const locks: LockPort = {
      locked: (work) => core.locked(async () => {
        if (options.superseded === true) {
          await core.jobs.write({ ...job, created_at: '2026-12-16T09:00:00.000Z' });
        }
        return work();
      }).finally(settle),
      gitLocked: (name, work) => core.gitLocked(name, work), lockProc: undefined,
    };
    const seeded = await seedWorkflow(core.jobs, config, job, TESTS_WORKFLOW, RUN_TESTS);
    try {
      await seeded.begin();
      const step = new TestStep({ store: core, locks, sessions: core, runner: core, settings: core, stop: core, fix: async () => assert.fail('no Tests Fix') });
      step.start(job, workspace, command(stateDir), { attempts: 1, passed: () => void (passed = true) });
      await settled;
    } finally {
      await seeded.release();
    }
    const lane = await stat(join(stateDir, 'test-lane.lock')).catch(() => undefined);
    const log = await readFile(core.jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '');
    const ran: Ran = {
      stop, passed, written, events: log.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type !== undefined),
      reviews: core.reviews.size, results: await jobReviewResults(core.jobs, { workspace: 'app', ticket: 'T-1', iteration: 1 }), started: existsSync(marker), laneFolder: lane?.isDirectory() === true,
      refusals: await readdir(join(jobDir, 'guarded-refusals')).catch(() => [] as string[]),
    };
    await options.inspect?.(core.jobs, job, written);
    return ran;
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
  let ran: Ran;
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
