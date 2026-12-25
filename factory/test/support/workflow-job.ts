// The recovery data of a job of the workflow engine, for tests that write their job's record by hand:
// its frozen workflow (workflow.snapshot.json) and, at a given step, its checkpoint
// (workflow.checkpoint.json), written as its runner writes them.
import assert from 'node:assert/strict';
import type { Config } from '../../src/config.js';
import { usageKeysOf } from '../../src/execution/workflow-dispatch-adapters.js';
import { checkpointStore, type WorkflowPorts } from '../../src/execution/workflow-dispatch-recovery.js';
import type { Job, JobStore } from '../../src/jobs.js';
import { tryLock } from '../../src/pid-lock.js';
import { lockPath } from '../../src/runner.js';
import { positionOf } from '../../src/workflow-checkpoint.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../../src/workflow-snapshot.js';
import { buildWorkflow } from '../../src/workflow.js';

// A template as the snapshot payload a claim freezes.
export function snapshotOf(template: { id: string } & Record<string, unknown>, commandFingerprints: WorkflowSnapshotV1['command_fingerprints'] = {}): WorkflowSnapshotV1 {
  return { schema_version: 1, template_id: template.id, workflow: buildWorkflow(template.id, JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: commandFingerprints };
}

// The step of TESTS_WORKFLOW that runs the tests, its last one: a pass ends the workflow, a failed
// command goes back to its Fix.
export const RUN_TESTS = 'run_tests';
export const TESTS_WORKFLOW = snapshotOf({
  schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, command: { kind: 'command', handler: 'command' } },
    actions: { fix: { executor: 'claude', handler: 'fix' }, tests: { executor: 'command', handler: 'tests' } }, commands: { tests: { setting: 'test_command' } },
  },
  flow: { id: 'root', kind: 'sequential', children: [{ id: 'fix', executor: 'claude', action: 'fix' }, { id: RUN_TESTS, executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }] },
  transitions: [{ id: 'tests_fix', from: { node: RUN_TESTS, status: 'fail' }, to: 'fix', cap: 2 }],
}, { tests: null });

// A seeded checkpoint: begin starts the attempt of its step, release lets the job's runner.pid go.
// A test that runs the step begins it before the launch and holds the lock until the run has settled.
export interface SeededWorkflow {
  begin: () => Promise<void>;
  release: () => Promise<void>;
}

// Writes payload as the verified snapshot of job, one of the workflow engine. With stepId, takes the
// job's runner.pid too and initializes the checkpoint at that step, no attempt begun; the caller then
// releases the lock, which a setup that fails releases itself.
export async function seedWorkflow(jobs: JobStore, config: Config, job: Job, payload: WorkflowSnapshotV1, stepId: string): Promise<SeededWorkflow>;
export async function seedWorkflow(jobs: JobStore, config: Config, job: Job, payload: WorkflowSnapshotV1, stepId?: string): Promise<SeededWorkflow | undefined>;
export async function seedWorkflow(jobs: JobStore, config: Config, job: Job, payload: WorkflowSnapshotV1, stepId?: string): Promise<SeededWorkflow | undefined> {
  assert.equal(job.engine, 'workflow', 'a job of the workflow engine');
  const jobDir = jobs.dir(job.workspace, job.ticket);
  await writeWorkflowSnapshot(jobDir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  if (stepId === undefined) {
    return undefined;
  }
  const taken = await tryLock(lockPath(jobDir));
  assert.ok('held' in taken, 'the runner lock of the job is free');
  const { held } = taken;
  try {
    // checkpointStore reads these two ports only.
    const store = await checkpointStore({ store: { jobs }, settings: { config } } as unknown as WorkflowPorts, job);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const seeded = await store.initialize({ stepId, attempt: null, iterations: job.iteration, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    return {
      begin: async () => void (await store.beginAttempt(positionOf(seeded), new Date().toISOString(), usageKeysOf(payload.workflow, stepId))),
      release: () => held.release(),
    };
  } catch (error) {
    await held.release();
    throw error;
  }
}
