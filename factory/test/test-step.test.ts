// The test step (src/execution/test-step.ts) on its own, with an in-memory job store and the
// other ports faked: a run that stops after its tree is known, before any command (its sandbox
// could not be built), is unavailable and its record still names the tree; on the worktree the
// tree is the iteration's commit_tree only while the job's base_commit is the meta's. Each such end
// writes the record twice: the classic record, then, once its result is published, the record
// with that result's id attached; a superseded run writes nothing. The rest of
// the step, end to end through sf serve, is test/tests-flow.test.ts's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import type { RunningReview } from '../src/execution/shared.js';
import { checkAcceptable, TestStep } from '../src/execution/test-step.js';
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
