// Admits and enters a Guard Fix for text that must stay private, for a merge conflict, or for what the
// workspace's checks found before the reviews.
// Save the Fix before entering it. The decision ID is tied to the iteration so pickup can finish
// the entry after a cut. The event log tells pickup whether the Fix reached a session.
import { readFile } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, now, oldRun } from '../jobs.js';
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
import { withFixDue } from './workflow-landing-recovery.js';
import { settleActive } from './workflow-sessions.js';

type Entry = Recovery & { checkpoint: WorkflowCheckpointV1; to: string };

// Choose the Fix step with fix_due set and delivery results cleared, as they will be on entry.
export function guardFixStep(workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, job: Job): string | undefined {
  return entryStep(workflow, withFixDue(workflow, checkpoint), job.iteration >= 1);
}

const invalid = (): FactoryError => new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
const isInvalid = (error: unknown): boolean => error instanceof FactoryError && error.code === RECOVERY_INVALID;

// other_run means an old run or a different run of the ticket, and no_step a frozen workflow with no
// eligible entry step. Invalid recovery data throws workflow_recovery_invalid.
async function entryOf(ports: WorkflowPorts, job: Job): Promise<Entry | 'other_run' | 'no_step'> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  if (current.created_at !== job.created_at || oldRun(current)) {
    return 'other_run';
  }
  const { checkpoint, ...recovery } = await validateRecovery(ports, current);
  if (checkpoint === undefined) {
    throw invalid();
  }
  const to = guardFixStep(recovery.snapshot.payload.workflow, checkpoint, current);
  return to === undefined ? 'no_step' : { ...recovery, checkpoint, to };
}

// Undefined means another run. A workflow with no step for the Fix is refused as invalid data is.
async function admitted(ports: WorkflowPorts, job: Job): Promise<Entry | undefined> {
  const entry = await entryOf(ports, job);
  if (entry === 'no_step') {
    throw invalid();
  }
  return entry === 'other_run' ? undefined : entry;
}

export type FixAdmission = 'step' | 'no_step' | 'invalid';

// For a Fix that the reviews can raise in its place: whether a step takes it, none can, or the saved
// workflow data is missing or invalid. An old run or a different run of the ticket has no step for it either.
// Hold the operation lock from this answer to the saved Fix.
export async function fixAdmission(ports: WorkflowPorts, job: Job): Promise<FixAdmission> {
  try {
    return typeof (await entryOf(ports, job)) === 'string' ? 'no_step' : 'step';
  } catch (error) {
    if (isInvalid(error)) {
      return 'invalid';
    }
    throw error;
  }
}

// This read-only check can run without the operation lock. Hold it when admitting a Fix to save.
export async function takesGuardFix(ports: WorkflowPorts, job: Job): Promise<boolean> {
  return (await admitted(ports, job)) !== undefined;
}

// Hold the operation lock. Return the decision ID for publication with the change to working.
// Charge finished sessions before closing the cursor so their usage survives re-entry.
export async function enterGuardFix(ports: WorkflowPorts, job: Job): Promise<string | undefined> {
  // Apply an in-flight command first so the Fix starts from its destination.
  await ports.locks.applyInFlight?.(job);
  const entry = await admitted(ports, job);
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
        const due = withFixDue(workflow, next); // Equal counts suffice because results only shrink.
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

// Hold the operation lock. The job publishes the unreviewed change before entering the round.
// Pickup can finish the entry after a cut. False means a stop was published.
export async function enterReview(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => (isInvalid(error) ? undefined : Promise.reject(error)));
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
type Logged = 'merged' | { prompt: unknown; tells: boolean } | { answered: unknown } | { session: unknown };

// Match the saved Fix command or block. A prompt containing only the user's message cannot count.
function tellsFix({ prompt, by, said }: LoggedEvent, ticket: string, n: number): boolean {
  if (typeof prompt !== 'string' || (by === 'user' && said === undefined)) {
    return false;
  }
  const command = implementCommand(ticket, [], n);
  const lines = prompt.split('\n');
  return lines[0] === command || lines[0] === implementCommand(ticket, ['implement'], n) || lines.some((line) => line.startsWith(`<fix_section n="${n}" chars="`));
}

// Start at the first attempt in the cursor step's latest uninterrupted sequence.
// This keeps earlier steps' prompts out of replay. A log read error propagates.
// Undefined means the cursor step has no attempt in that sequence.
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
    } catch { // An invalid line proves nothing about the turn.
      return [];
    }
  });
}

// Outside landing recovery, any prompt for the new iteration after the last logged merge counts.
// In landing recovery, the conflict turn can leave prompts even if its merge event is missing.
// Require a prompt carrying the Fix and a provider reply for that attempt. A cut can leave
// a prompt in the log before the provider starts. A log read error propagates.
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

// The session init can update job.json before the turn ends and the checkpoint records it.
// Use the log to recognize that session. An unreadable log proves no session.
export async function ranInSession(jobs: Pick<JobStore, 'eventsPath'>, job: Job, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  return job.session_id !== null
    && ((await loggedInStep(jobs, job, checkpoint).catch(() => undefined)) ?? []).some((logged) => typeof logged === 'object' && 'session' in logged && logged.session === job.session_id);
}

// Build the new session's prompt as if the Fix were omitted from the Task file so it gets the
// full saved text. Keep the actual Task file visibility in job.json.
export const toldWhole = (job: Job): Job => ({ ...job, session_id: null, last_applied_fix: { n: job.iteration, visibility: 'omitted' } });
