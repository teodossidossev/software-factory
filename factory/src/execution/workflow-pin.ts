// The pins of a workflow job's run to the classic engine (src/execution/workflow-dispatch.ts's header):
// re-exported by src/execution/workflow-dispatch-recovery.ts, where their callers import them.
import { AsyncLocalStorage } from 'node:async_hooks';
import { ownedImplementerSession, releaseAllAgentScratch } from '../agent-scratch.js';
import { FactoryError } from '../errors.js';
import type { Job, JobStore } from '../jobs.js';
import { pendingDecisionMessage } from '../stops.js';
import type { Superseded, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { pendingRequests } from '../workflow-decision-records.js';
import { journaledJobWrite, journalOf, savedEffect } from './continuation-journal.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { tryLock } from '../pid-lock.js';
import { lockPath } from '../runner.js';
import { isDeliveryStep } from './workflow-dispatch-adapters.js';

// The run pinned to the classic engine after a quick fix's or a move's runner guards, before any
// change: the checkpoint's superseded recorded (when the job has a checkpoint), then job.json's
// mirror; the job as written. A run already pinned, or not on the workflow engine, is returned as it
// is; a run with a pending decision request is not pinned (invalid_state). A checkpoint a cut left
// pinned already (its mirror not written yet) keeps its own kind, which the mirror then carries,
// without the refusal: the pin is recorded. In a continuation's journal (a classic route's native
// command, src/execution/continuation-journal.ts) the mirror is its job_write pin. Only in the runner,
// under the operation lock. verified: the checkpoint a caller that needs the durable pin loaded and
// checked itself (pinGuardFix); without it, one that cannot be read leaves the mirror alone to pin.
export async function pinClassic(ports: WorkflowPorts, job: Job, kind: Superseded, verified?: WorkflowCheckpointV1): Promise<Job> {
  const select = ports.settings.engine ?? jobEngine;
  if (job.workflow_superseded !== undefined || runEngine(select, job) !== 'workflow') {
    // The replay of a journal whose mirror was written and not yet marked (a cut right after it):
    // marked now, by its proof or its saved write.
    const journal = job.workflow_superseded === undefined ? undefined : journalOf(job);
    if (journal !== undefined && (await savedEffect(journal, 'job_write', 'pin'))?.entry.done === false) {
      await journaledJobWrite(ports.store.jobs, 'pin', job);
    }
    return job;
  }
  const store = await checkpointStore(ports, job);
  const checkpoint = verified ?? (await store.load().catch(() => undefined));
  // A pending (unanswered) decision request blocks the pin: the run stays on the workflow, where
  // it is answered.
  if (checkpoint?.superseded === undefined && pendingRequests(checkpoint?.decision_requests).length > 0) {
    throw new FactoryError('invalid_state', pendingDecisionMessage(job));
  }
  if (checkpoint !== undefined && checkpoint.superseded === undefined) {
    await store.supersede(kind);
  }
  const pinned: Job = { ...job, workflow_superseded: checkpoint?.superseded ?? kind };
  await journaledJobWrite(ports.store.jobs, 'pin', pinned);
  // The superseded run's agent scratch released for good: a guarded continuation starts fresh (agent-scratch.ts).
  await releaseAllAgentScratch(ports.store.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => console.error(error));
  return pinned;
}

// Whether the job's Implementer session is gone with the scratch its run's pin released (pinClassic):
// a workflow claim pinned to classic whose scratch no longer owns session_id. A Fix then starts a new
// session with the fresh round's prompt (TurnsPart.fix), in the runner that held the old one too. A
// session started after the pin has scratch of its own and is resumed as usual.
export async function sessionReleased(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  return job.engine === 'workflow' && job.workflow_superseded !== undefined && job.session_id !== null
    && (await ownedImplementerSession(jobs.dir(job.workspace, job.ticket), job).catch(() => undefined)) !== job.session_id;
}

// The job ("<workspace>/<ticket>") whose explicit pin is being written in this async context: a
// classic command fallback's pin still pending for it (Core.pinOnFirstChange) yields to it, so the
// write that records it is not taken for the fallback's first change.
const explicitPin = new AsyncLocalStorage<string>();

// Whether an explicit pin of the job is being written here (Core's pending pin yields to it).
export const pinningExplicitly = (workspace: string, ticket: string): boolean => explicitPin.getStore() === `${workspace}/${ticket}`;

// The Guard Fix MR preparation's worktree scan selected (MrPart.prepareMr), on a workflow run that does
// not take it on its frozen workflow (workflow-guard-fix.ts's takesGuardFix): the run of a command no edge
// takes, a Retry at the guard's own stop, whose handler is about to pin it. It is pinned to classic
// (delivery) before any of the Fix is written or its turn queued, so its turn, its review and the MR
// preparation after it go the classic way. The pin is pinClassic's on job.json as it is now (the
// checkpoint's superseded, then the mirror; in a continuation's journal its job_write pin), replayed after a cut without a second record; a pin already recorded for the run, by the
// checkpoint or the mirror, is kept; a classic command fallback's pending pin yields to it. A run not
// pinned yet needs its recovery data read and valid (workflow_recovery_invalid otherwise, nothing
// written): the Fix is never written over a checkpoint left unpinned. The given job with the pin, for the Guard Fix handler. Only in the runner, under the operation lock.
export async function pinGuardFix(ports: WorkflowPorts, job: Job): Promise<Job> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  if (current.created_at !== job.created_at) {
    return job;
  }
  let verified: WorkflowCheckpointV1 | undefined;
  if (current.workflow_superseded === undefined && runEngine(ports.settings.engine ?? jobEngine, current) === 'workflow') {
    ({ checkpoint: verified } = await validateRecovery(ports, current));
    if (verified === undefined) {
      throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
    }
  }
  const pinned = await explicitPin.run(`${job.workspace}/${job.ticket}`, () => pinClassic(ports, current, 'delivery', verified));
  return pinned.workflow_superseded === undefined ? job : { ...job, workflow_superseded: pinned.workflow_superseded };
}

// A workflow job's delivery step (a commit, a hand-over, a push) that was cut off with no runner running it:
// under the job's runner lock, taken for the change (a runner that holds it owns the job), the checkpoint's
// active delivery attempt marked interrupted, then what follows (the pin of a landing's); the job as that
// leaves it. sf serve's pickup marks it before the classic recovery (mr_serve_restarted, the hand-over's
// repair), and the run goes on from there. A classic or pinned run is returned as it is. Only under the operation lock.
export async function interruptDelivery(ports: WorkflowPorts, job: Job, then: () => Promise<Job> = () => Promise.resolve(job)): Promise<Job> {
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
    return await then();
  } finally {
    await taken.held.release();
  }
}

// The run of a landing's push that was cut off pinned to classic (delivery), its interrupted attempt marked first.
export const pinDelivery = (ports: WorkflowPorts, job: Job): Promise<Job> => interruptDelivery(ports, job, () => pinClassic(ports, job, 'delivery'));
