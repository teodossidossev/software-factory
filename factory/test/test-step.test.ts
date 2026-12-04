// The test step (src/execution/test-step.ts) on its own, with an in-memory job store and the
// other ports faked: a run that stops after its tree is known, before any command (its sandbox
// could not be built), is unavailable and its record still names the tree; on the worktree the
// tree is the iteration's commit_tree only while the job's base_commit is the meta's. The rest of
// the step, end to end through sf serve, is test/tests-flow.test.ts's.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import type { RunningReview } from '../src/execution/shared.js';
import { TestStep } from '../src/execution/test-step.js';
import type { IterationMeta, Job, JobStore } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import type { TestsRecord } from '../src/test-command.js';

const TREE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

// A run of 'exit 0' on the worktree of a job at jobBase, whose iteration's meta has TREE against
// metaBase, and whose sandbox cannot be built (a state directory under a file cannot be made: the
// path denials refuse, before any command). What it stopped with, wrote and appended, and the
// running reviews left.
async function unbuildable(jobBase: string, metaBase: string): Promise<{ error: { code: string; message: string } | undefined; written: TestsRecord[]; events: Array<Record<string, unknown>>; reviews: number }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-test-step-'));
  try {
    await writeFile(join(root, 'file'), '');
    const job = { workspace: 'app', ticket: 'T-1', iteration: 1, state: 'preparing_mr', created_at: '2026-12-04T00:00:00.000Z', worktree: root, base_commit: jobBase, target_commit: null, builds_on: null } as unknown as Job;
    const written: TestsRecord[] = [];
    const events: Array<Record<string, unknown>> = [];
    let stopped!: (error: { code: string; message: string } | undefined) => void;
    const transition = new Promise<{ code: string; message: string } | undefined>((resolve) => (stopped = resolve));
    const jobs = {
      read: async () => job,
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
    return { error: await transition, written, events, reviews: reviews.size };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a run whose sandbox cannot be built after its tree is known is unavailable, and its record names the tree: no tests_started, no run', async () => {
  const { error, written, events, reviews } = await unbuildable(BASE, BASE);
  assert.equal(error?.code, 'tests_unavailable');
  assert.equal(written.length, 1);
  const [record] = written;
  assert.deepEqual([record!.outcome, record!.tree, record!.command, record!.exit_code, Object.hasOwn(record!, 'reused'), Object.hasOwn(record!, 'merged_into')], ['unavailable', TREE, 'exit 0', null, false, false]);
  assert.match(record!.reason!, /^the sandbox could not be built: The factory folder \S+ \(the state directory or SF_WORKTREE_ROOT\) does not exist and could not be made/u);
  assert.deepEqual(events.map((event) => [event.type, event.outcome]), [['tests', 'unavailable']]);
  assert.equal(reviews, 0);
});

test('on the worktree of a job whose base_commit moved since the iteration (a move onto origin/<base>), the commit_tree is not its tree: the record names none', async () => {
  const { error, written } = await unbuildable('c'.repeat(40), BASE);
  assert.equal(error?.code, 'tests_unavailable');
  assert.equal(written.length, 1);
  assert.deepEqual([written[0]!.outcome, Object.hasOwn(written[0]!, 'tree')], ['unavailable', false]);
});
