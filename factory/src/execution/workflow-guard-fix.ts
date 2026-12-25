// The Guard Fix of a workflow run (the Fix of text that must not be published, which MR preparation's
// worktree scan selects: MrPart.prepareMr) on the run's frozen workflow, and what a replay finds of an
// interrupted turn in the log: a Fix that was never sent, or the session the turn ran in. The Fix of a
// merge's conflict (test-step.ts, onto-target.ts) takes the same admission and the same entry, under the
// same decision ID: an iteration has one saved Fix at most.
//
// The admission (takesGuardFix), before anything of the Fix is written: the run is on the workflow
// engine, not pinned to classic and with no pin pending (a command no edge takes: its handler pins the
// run through pinGuardFix); its recovery data is valid, and its frozen workflow has the Implementer step
// a message at a stop would enter (entryStep), on the facts and results the entry leaves (withFixDue).
//
// The entry (enterGuardFix), once the Fix is saved (TurnsPart.fix), from wherever the cursor stands: at
// Clean after a clean round, in the MR preparation that the edge of an Accept or a Skip began, inside
// that command's journal, or, for a conflict's Fix, at the checks of the MR preparation, whose tests step
// found it. In order: what the cursor has running is closed (settleActive, then closeCursor: a group's
// children before the group); the checkpoint gets fix_due and loses the delivery's current results (withFixDue); one
// decision back to the step (rule entry, no counter, no edge) is staged and applied under
// guard-fix:<iteration>; the step's attempt begins. The job's change to working publishes the decision
// (WorkflowSteps.enterGuardFix marks it). Each part is inert once done, so the saved Fix that goes on
// after a cut finishes the entry.
//
// And the other way out of the commit: a change that no reviewer saw, published there as the next
// iteration, goes back to the review round (enterReview, through the job's WorkflowSteps: stepsOf).
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { answered } from '../runner.js';
import { positionOf } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowDecision } from '../workflow-evaluator.js';
import { REVIEW_ROUND_GROUP } from '../workflow-review-input.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { implementCommand } from './prompts.js';
import { closeCursor, entryStep } from './workflow-command.js';
import { isDeliveryStep, usageKeysOf } from './workflow-dispatch-adapters.js';
import { RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE, type Recovery, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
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
// Only in the runner. It only reads, so it may be asked without the operation lock too, as a look (the
// tests step's, onto-target.ts's movesOnto); the answer the Fix is written on is asked under it.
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

const stepsOf = (ports: WorkflowPorts): WorkflowSteps => (ports.settings.steps instanceof WorkflowSteps ? ports.settings.steps : new WorkflowSteps(ports));

// A change that no reviewer has seen, published at Commit as the next iteration (MrPart's unreviewed change; the job is
// at awaiting_review already): the run goes from Commit's ended attempt back to the review round (no counter charged, no
// continuation). True: the round may start, also where nothing is to be entered (a classic or pinned run, or one that
// left the delivery already). False: a stop was published. A cut between the job's change and this entry leaves it to
// the runner's pickup (WorkflowRecovery.#replay). Only under the operation lock.
export async function enterReview(ports: WorkflowPorts, job: Job): Promise<boolean> {
  if (!onWorkflow(ports, job)) return true;
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (error instanceof FactoryError && error.code === RECOVERY_INVALID ? undefined : Promise.reject(error)));
  const checkpoint = recovery?.checkpoint;
  if (recovery === undefined || checkpoint === undefined) {
    await stopInvalidRecovery(ports, job);
    return false;
  }
  const { stepId, attempt } = checkpoint.position;
  if (attempt === null || !isDeliveryStep(recovery.snapshot.payload.workflow, stepId)) return true;
  const decision: WorkflowDecision = { source: positionOf(checkpoint), findings: [], iterationDelta: 0, kind: 'back', to: REVIEW_ROUND_GROUP, rule: { kind: 'entry' } };
  return (await stepsOf(ports).backToReview(job, `unreviewed-review:${attempt}`, decision)).go;
}

type LoggedEvent = { ts?: unknown; iteration?: unknown; type?: unknown; state?: unknown; prompt?: unknown; by?: unknown; said?: unknown; attempt?: unknown; message?: { type?: unknown; subtype?: unknown; session_id?: unknown } };
// What an event of the log says of the turn: a prompt of the job's next iteration (tells: it tells the Fix
// that opened it, tellsFix) and the provider's answer to one (each with its turn's attempt), the session a
// turn of it started (its init), the base merged into the branch.
type Logged = 'merged' | { prompt: unknown; tells: boolean } | { answered: unknown } | { session: unknown };

// Whether a logged prompt tells Fix n: its first line is the Fix's command (implementCommand), or it has
// the Fix's block (fixSectionBlock). A prompt of the user's own words alone tells none, whatever is in them.
function tellsFix({ prompt, by, said }: LoggedEvent, ticket: string, n: number): boolean {
  if (typeof prompt !== 'string' || (by === 'user' && said === undefined)) {
    return false;
  }
  const command = implementCommand(ticket, [], n);
  const lines = prompt.split('\n');
  return lines[0] === command || lines[0] === implementCommand(ticket, ['implement'], n) || lines.some((line) => line.startsWith(`<fix_section n="${n}" chars="`));
}

// What the log says of the cursor's step since it began, in its order; undefined when that step has no
// attempt. The step began with the first of the checkpoint's latest attempts that are all its own (a
// replay begins another each time); what is before it is an earlier step's, as MR preparation's. A line
// that does not parse proves nothing. Throws when the log cannot be read.
async function loggedInStep(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<Logged[] | undefined> {
  const attempts = Object.entries(checkpoint.attempts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, record]) => record);
  const began = attempts[attempts.findLastIndex((record) => record.stepId !== checkpoint.position.stepId) + 1];
  if (began === undefined) {
    return undefined;
  }
  const lines = (await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8')).split('\n').filter((line) => line !== '');
  return lines.flatMap((line): Logged[] => {
    try {
      const event = JSON.parse(line) as LoggedEvent;
      const { ts, iteration, type, state, prompt, attempt, message } = event;
      if (!(Date.parse(String(ts)) >= Date.parse(began.startedAt))) {
        return [];
      }
      if (type === 'base_preparation') {
        return state === 'done' ? ['merged'] : [];
      }
      const init = message?.type === 'system' && message.subtype === 'init';
      return iteration !== job.iteration + 1 ? [] : typeof prompt === 'string' ? [{ prompt: attempt, tells: tellsFix(event, job.ticket, job.iteration) }] : init ? [{ session: message.session_id }] : answered(message) ? [{ answered: attempt }] : [];
    } catch { // a line cut off
      return [];
    }
  });
}

// Whether the Fix the job last applied was never sent, the cursor at its step: no prompt of the iteration
// it opened since that step began, so no provider knows the Fix. In a landing's recovery the merge conflict
// turn comes first in the same step: the prompts before the merge it ended with are not the Fix's. That
// merge's event may be missing (one that cannot be written is only logged), and a message may come after it
// and before the Fix, so a prompt counts only when it tells the Fix itself (tellsFix). There a logged
// prompt alone proves nothing: its line is written before its provider starts, and a runner that died
// between the two leaves a session that knows the conflict and not the Fix. So it counts once the provider
// answered it (answered, a message of the prompt's own attempt). A Fix told again is only told twice.
// Throws when the log cannot be read.
export async function neverSent(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  const logged = job.last_applied_fix?.n === job.iteration ? await loggedInStep(jobs, job, checkpoint) : undefined;
  if (logged === undefined) {
    return false;
  }
  const since = logged.slice(logged.lastIndexOf('merged') + 1).filter((entry) => entry !== 'merged');
  const prompts = since.filter((entry) => 'prompt' in entry);
  const telling = prompts.filter(({ tells }) => tells).map(({ prompt }) => prompt);
  return job.landing_recovery === undefined ? prompts.length === 0
    : !since.some((entry) => 'answered' in entry && typeof entry.answered === 'string' && telling.includes(entry.answered));
}

// Whether the interrupted turn of the cursor's step ran in the job's session: the log has that session's
// init since the step began. A turn that starts a new session saves it on job.json at its init, while the
// checkpoint records it only once the turn ends. A log that cannot be read proves no session.
export async function ranInSession(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  return job.session_id !== null
    && ((await loggedInStep(jobs, job, checkpoint).catch(() => undefined)) ?? []).some((logged) => typeof logged === 'object' && 'session' in logged && logged.session === job.session_id);
}

// The job as a new session that works on the Fix its iteration applied is told it (the replay's: a Fix
// never sent, or one whose session cannot be resumed): no session to resume, and the Fix as left out of
// the Task file, so the prompt carries its whole saved text (pendingFixBlock). job.json keeps how the
// Task file really shows it.
export const toldWhole = (job: Job): Job => ({ ...job, session_id: null, last_applied_fix: { n: job.iteration, visibility: 'omitted' } });
