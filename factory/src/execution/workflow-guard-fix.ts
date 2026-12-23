// The Guard Fix of a workflow run (the Fix of text that must not be published, which MR preparation's
// worktree scan selects: MrPart.prepareMr) on the run's frozen workflow, and what a replay finds of an
// interrupted turn in the log: a Fix that was never sent, or the session the turn ran in.
//
// The admission (takesGuardFix), before anything of the Fix is written: the run is on the workflow
// engine, not pinned to classic and with no pin pending (a command no edge takes: its handler pins the
// run through pinGuardFix); its recovery data is valid, and its frozen workflow has the Implementer step
// a message at a stop would enter (entryStep), on the facts and results the entry leaves (withFixDue).
//
// The entry (enterGuardFix), once the Fix is saved (TurnsPart.fix), from wherever the cursor stands: at
// Clean after a clean round, or in the MR preparation that the edge of an Accept or a Skip began, inside
// that command's journal. In order: what the cursor has running is closed (settleActive, then
// closeCursor); the checkpoint gets fix_due and loses the delivery's current results (withFixDue); one
// decision back to the step (rule entry, no counter, no edge) is staged and applied under
// guard-fix:<iteration>; the step's attempt begins. The job's change to working publishes the decision
// (WorkflowSteps.enterGuardFix marks it). Each part is inert once done, so the saved Fix that goes on
// after a cut finishes the entry.
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { closeCursor, entryStep } from './workflow-command.js';
import { usageKeysOf } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { onWorkflow, withFixDue } from './workflow-landing-recovery.js';
import { settleActive } from './workflow-sessions.js';

type Entry = Recovery & { checkpoint: WorkflowCheckpointV1; to: string };

// The step a Guard Fix of the job enters from where the checkpoint stands (the header's admission);
// undefined when the frozen workflow has none.
export function guardFixStep(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, job: Job): string | undefined {
  return entryStep(workflow, withFixDue(workflow, checkpoint), job.iteration >= 1);
}

// The run's recovery data and the step its Guard Fix enters (the header's admission); undefined for a run
// that is not the workflow engine's to go on with. Throws workflow_recovery_invalid for recovery data that
// is not valid, or a frozen workflow without such a step.
async function admitted(ports: WorkflowPorts, job: Job, pinPending: boolean): Promise<Entry | undefined> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  if (current.created_at !== job.created_at || current.workflow_superseded !== undefined || pinPending || !onWorkflow(ports, current)) {
    return undefined;
  }
  const { checkpoint, ...recovery } = await validateRecovery(ports, current);
  if (checkpoint?.superseded !== undefined) {
    return undefined; // pinned, its mirror on job.json cut off
  }
  const to = checkpoint === undefined ? undefined : guardFixStep(recovery.snapshot.payload.workflow, checkpoint, current);
  if (checkpoint === undefined || to === undefined) {
    throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
  }
  return { ...recovery, checkpoint, to };
}

// Whether the job's Guard Fix goes on its frozen workflow (the header's admission). Nothing is written.
// Only in the runner, under the operation lock.
export async function takesGuardFix(ports: WorkflowPorts, job: Job, pinPending: boolean): Promise<boolean> {
  return (await admitted(ports, job, pinPending)) !== undefined;
}

// The entry of the saved Guard Fix of the job's iteration (the header), or what of it a cut left undone:
// its decision's ID, for the change to working that publishes it; undefined, nothing of the entry done,
// for a run that takesGuardFix leaves out. Only in the runner, under the operation lock.
export async function enterGuardFix(ports: WorkflowPorts, job: Job, pinPending: boolean): Promise<string | undefined> {
  // A command's decision not applied yet goes first: the cursor stands where it leads.
  await ports.locks.applyInFlight?.(job);
  const entry = await admitted(ports, job, pinPending);
  if (entry === undefined) {
    return undefined;
  }
  const { store, checkpoint, to } = entry;
  const { workflow } = entry.snapshot.payload;
  const id = `guard-fix:${job.iteration}`;
  if (!checkpoint.decisions.applied.includes(id)) {
    if (checkpoint.decisions.pending?.id !== id) {
      await settleActive(ports.store.jobs, job, store, workflow);
      await closeCursor(store);
      const entering = await store.amend((next) => {
        const due = withFixDue(workflow, next); // it only leaves results out: as many left, none was
        if (next.context.facts.fix_due === true && Object.keys(due.results).length === Object.keys(next.results).length) {
          return false;
        }
        Object.assign(next, due);
        return true;
      });
      const decision: WorkflowDecision = { source: positionOf(entering), findings: [], iterationDelta: 0, kind: 'back', to, rule: { kind: 'entry' } };
      await store.stageDecision(id, decision);
    }
    await store.applyDecision(id);
  }
  const applied = (await store.load())!;
  if (applied.position.attempt === null) {
    await store.beginAttempt(positionOf(applied), now(), usageKeysOf(workflow, applied.position.stepId));
  }
  return id;
}

type LoggedEvent = { ts?: unknown; iteration?: unknown; prompt?: unknown; message?: { type?: unknown; subtype?: unknown; session_id?: unknown } };

// Whether the log holds an event of the job's next iteration that matches since the cursor's step began;
// undefined when that step has no attempt. The step began with the first of the checkpoint's latest
// attempts that are all its own (a replay begins another each time); what is before it is an
// earlier step's, as MR preparation's. A line that does not parse proves nothing. Throws when the log cannot be read.
async function loggedInStep(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1, matches: (event: LoggedEvent) => boolean): Promise<boolean | undefined> {
  const attempts = Object.entries(checkpoint.attempts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, record]) => record);
  const began = attempts[attempts.findLastIndex((record) => record.stepId !== checkpoint.position.stepId) + 1];
  if (began === undefined) {
    return undefined;
  }
  const lines = (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8')).split('\n').filter((line) => line !== '');
  return lines.some((line) => {
    try {
      const event = JSON.parse(line) as LoggedEvent;
      return event.iteration === job.iteration + 1 && Date.parse(String(event.ts)) >= Date.parse(began.startedAt) && matches(event);
    } catch { // a line cut off
      return false;
    }
  });
}

// Whether the Fix the job's last change to working applied was never sent, the cursor at its step: no
// prompt of the iteration it opened since that step began, so no provider knows the Fix. A turn starts its
// provider only once its prompt's line is written, and a Fix told again is only told twice. Throws when
// the log cannot be read.
export async function neverSent(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  return job.last_applied_fix?.n === job.iteration && (await loggedInStep(jobs, job, checkpoint, (event) => typeof event.prompt === 'string')) === false;
}

// Whether the interrupted turn of the cursor's step ran in the job's session: the log has that session's
// init since the step began. A turn that starts a new session saves it on job.json at its init, while the
// checkpoint records it only once the turn ends. A log that cannot be read proves no session.
export async function ranInSession(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  return job.session_id !== null
    && (await loggedInStep(jobs, job, checkpoint, ({ message }) => message?.type === 'system' && message.subtype === 'init' && message.session_id === job.session_id).catch(() => false)) === true;
}

// The job as a new session that works on the Fix its iteration applied is told it (the replay's: a Fix
// never sent, or one whose session cannot be resumed): no session to resume, and the Fix as left out of
// the Task file, so the prompt carries its whole saved text (pendingFixBlock). job.json keeps how the
// Task file really shows it.
export const toldWhole = (job: Job): Job => ({ ...job, session_id: null, last_applied_fix: { n: job.iteration, visibility: 'omitted' } });
