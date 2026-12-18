// The pins of a workflow job's run to the classic engine (src/execution/workflow-dispatch.ts's header):
// re-exported by src/execution/workflow-dispatch-recovery.ts, where their callers import them.
import { releaseAllAgentScratch } from '../agent-scratch.js';
import { FactoryError } from '../errors.js';
import type { Job } from '../jobs.js';
import { pendingDecisionMessage } from '../stops.js';
import type { Superseded } from '../workflow-checkpoint-schema.js';
import { pendingRequests } from '../workflow-decision-records.js';
import { journaledJobWrite } from './continuation-journal.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';
import { isDeliveryStep } from './workflow-dispatch-adapters.js';

// The run pinned to the classic engine after a quick fix's or a move's runner guards, before any
// change: the checkpoint's superseded recorded (when the job has a checkpoint), then job.json's
// mirror; the job as written. A run already pinned, or not on the workflow engine, is returned as it
// is; a run with a pending decision request is not pinned (invalid_state). In a continuation's journal
// (a classic route's native command, src/execution/continuation-journal.ts) the mirror is its job_write
// pin. Only in the runner, under the operation lock.
export async function pinClassic(ports: WorkflowPorts, job: Job, kind: Superseded): Promise<Job> {
  const select = ports.settings.engine ?? jobEngine;
  if (job.workflow_superseded !== undefined || runEngine(select, job) !== 'workflow') {
    return job;
  }
  const store = await checkpointStore(ports, job);
  const checkpoint = await store.load().catch(() => undefined);
  // A pending (unanswered) decision request blocks the pin: the run stays on the workflow, where
  // it is answered.
  if (pendingRequests(checkpoint?.decision_requests).length > 0) {
    throw new FactoryError('invalid_state', pendingDecisionMessage(job));
  }
  if (checkpoint !== undefined) {
    await store.supersede(kind);
  }
  const pinned: Job = { ...job, workflow_superseded: kind };
  await journaledJobWrite(ports.store.jobs, 'pin', pinned);
  // The superseded run's agent scratch released for good: a guarded continuation starts fresh (agent-scratch.ts).
  await releaseAllAgentScratch(ports.store.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => console.error(error));
  return pinned;
}

// sf serve's pin of a workflow job whose interrupted delivery step (a commit, a hand-over, a push)
// the classic recovery takes (mr_serve_restarted, the hand-over's repair), with no runner running
// it: under the job's runner lock, taken for the change (a runner that holds it owns the job, and its
// pickup pins it), the checkpoint's active delivery attempt marked interrupted, then superseded
// (delivery) and job.json's mirror; the job as written. A classic or pinned run is returned as it
// is. Only under the operation lock.
export async function pinDelivery(ports: WorkflowPorts, job: Job): Promise<Job> {
  if (job.workflow_superseded !== undefined || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return job;
  }
  const taken = await tryLock(lockPath(ports.store.jobs.dir(job.workspace, job.ticket)));
  if ('owner' in taken) {
    return job;
  }
  try {
    const store = await checkpointStore(ports, job);
    const checkpoint = await store.load().catch(() => undefined);
    const snapshot = checkpoint === undefined ? undefined : await store.snapshot();
    const attempt = checkpoint?.position.attempt ?? null;
    const record = attempt === null ? undefined : checkpoint!.attempts[attempt];
    if (checkpoint !== undefined && checkpoint.superseded === undefined && record?.disposition === 'active' && snapshot !== undefined && isDeliveryStep(snapshot.payload.workflow, record.stepId)) {
      await store.interruptAttempt(attempt!, {});
    }
    return await pinClassic(ports, job, 'delivery');
  } finally {
    await taken.held.release();
  }
}
