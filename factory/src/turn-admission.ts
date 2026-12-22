// The admission of a workflow run's rebase conflict turn at Commit, and the refusals at the holds that
// turn can end in (src/execution/workflow-commit-conflict.ts).
//
// Dequeue admission (admitConflictTurn, the session's admit hook of the turn sent with sendAdmitted):
// before its prompt is delivered or its provider launched, the job's rollback record must match the
// run, the job's source iteration and frozen target, and the checkpoint's cursor at Commit, whose
// attempt is active with its bound conflict detection and Claude expected (src/execution/
// workflow-commit-conflict.ts's liveConflict), and the turn is stamped on that
// attempt in one change of the checkpoint (turn_stamp: role rebase, the turn's id and start, the
// iteration its Implementer record carries and the workflow iteration it runs at), on a fused or an
// unfused snapshot alike. Only that turn's
// verified record is then charged to Commit (src/execution/workflow-sessions.ts). Anything else (no
// record, another run or attempt, another turn stamped already, a checkpoint that cannot be written)
// refuses the turn with workflow_recovery_invalid: it reaches the conflict's end as that failure.
//
// Refusals (refuseConflictHold): at a conflict hold (src/stops.ts's conflictHold: the turn's sandbox
// refusal, its failed sign-in, or a recovery stop that keeps the record) Go on, Say and Retry are
// refused with invalid_state before anything is queued or any command falls back to classic, in sf
// serve and again in the runner, so a command queued before the hold neither pins the run nor starts work.
import { FactoryError } from './errors.js';
import type { Job } from './jobs.js';
import type { StartedTurn } from './session.js';
import { CONFLICT_HOLD_REFUSAL, conflictHold } from './stops.js';
import { liveConflict, readConflictRecord } from './execution/workflow-commit-conflict.js';
import { RECOVERY_INVALID, type WorkflowPorts } from './execution/workflow-dispatch-recovery.js';

// Refuses Go on, Say and Retry at a conflict hold (the file's header).
export function refuseConflictHold(job: Pick<Job, 'state' | 'error'> | undefined): void {
  if (job !== undefined && conflictHold(job)) {
    throw new FactoryError('invalid_state', CONFLICT_HOLD_REFUSAL);
  }
}

const refused = (why: string): FactoryError => new FactoryError(RECOVERY_INVALID, `The rebase conflict turn at Commit was not admitted: ${why}.`);

// The dequeue admission of the conflict turn (the file's header); the same turn again changes nothing.
export async function admitConflictTurn(ports: WorkflowPorts, job: Job, started: StartedTurn): Promise<void> {
  const read = await readConflictRecord(ports.store.jobs.dir(job.workspace, job.ticket));
  if (read.kind !== 'valid') throw refused('its rollback record is missing or does not verify');
  const { record } = read;
  // The record against the job and the checkpoint: the run, snapshot, Commit attempt, source iteration, frozen target, bound detection and expected usage.
  const at = await liveConflict(ports, job, read, false).catch((error: unknown) => {
    throw error instanceof FactoryError ? refused('the record does not match the job at its Commit attempt') : error;
  });
  const stamp = { role: 'rebase' as const, turn: started.attempt, at: started.startedAt, iteration: record.source_iteration + 1, iterations: at.checkpoint.counters.iterations };
  try {
    await at.store.amend((next) => {
      const current = next.attempts[record.commit_attempt];
      if (next.position.attempt !== record.commit_attempt || current?.disposition !== 'active' || next.counters.iterations !== stamp.iterations) throw refused('the Commit attempt changed');
      // The same turn again with the same stamp changes nothing; any other stamp refuses.
      const had = current.turn_stamp;
      if (had !== undefined && had.role === stamp.role && had.turn === stamp.turn && had.at === stamp.at && had.iteration === stamp.iteration && had.iterations === stamp.iterations) return false;
      if (had !== undefined) throw refused('another turn is stamped on the Commit attempt');
      current.turn_stamp = stamp;
      return true;
    });
  } catch (error) {
    throw error instanceof FactoryError && error.code === RECOVERY_INVALID ? error : refused(`its stamp could not be written (${(error as Error).message})`);
  }
}
