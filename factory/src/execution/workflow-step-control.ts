// Tells whether a job stands at a workspace's own step before the first published change, and what
// it takes there. See ADR 0006, Before the first published change there is no Implementer.
import { access, constants, readdir } from 'node:fs/promises';
import { FactoryError } from '../errors.js';
import { type Job, type JobStore, oldRun } from '../jobs.js';
import type { RunnerRequest } from '../runner.js';
import { EARLY_RETRY_STOPS, OWN_STEP_STOPS } from '../stops.js';
import { checkpointRedactor, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { ownSequence } from '../workflow-graph.js';
import { OWN_STEP_HANDLER } from '../workflow-schema.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

export async function atEarlyOwnStep(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  if (job.state === 'running_step' || job.paused?.from === 'running_step') {
    return true;
  }
  if (job.state !== 'needs_human') {
    return false;
  }
  // Only such a step stops with these codes, so the answer needs no saved workflow.
  if (OWN_STEP_STOPS.includes(job.error?.code ?? '')) {
    return true;
  }
  if (job.iteration !== 0 || oldRun(job)) {
    return false;
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  try {
    const workflow = (await readVerifiedSnapshot(dir, 'workflow'))?.payload.workflow;
    if (workflow === undefined || ownSequence(workflow)) {
      // Where every step is an own one, the saved place adds nothing and may be unreadable.
      return workflow !== undefined;
    }
    // The first Implementer turn also stands in iteration 0, at a step with another handler.
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    return checkpoint !== undefined && stepHandler(workflow, checkpoint.position.stepId) === OWN_STEP_HANDLER;
  } catch { // unreadable, malformed or mismatched checkpoint or snapshot: the stop keeps its row, and a command meets its own checks
    return false;
  }
}

// The checkpoint is written before the first launch and never removed. A job of own steps without
// one has not entered its workflow, unless it names a saved decision: then the checkpoint is lost.
export function awaitsEntry(job: Job, workflow: EffectiveWorkflow): boolean {
  return job.workflow_decision === undefined && job.iteration === 0 && ownSequence(workflow)
    && (job.state === 'running_step' || job.state === 'needs_human' || job.paused?.from === 'running_step');
}

// After the decision that ends the workflow only the cleanup and the job's last state are left.
export async function workflowOver(jobs: Pick<JobStore, 'dir'>, job: Job): Promise<boolean> {
  if (job.paused?.from !== 'running_step') {
    return false;
  }
  const checkpoint = await new WorkflowCheckpointStore(jobs.dir(job.workspace, job.ticket), job, READ_ONLY_SCRUB).load();
  const last = checkpoint?.decisions.last?.decision;
  return last?.kind === 'advance' && last.to === null;
}

// Resume before the first change writes nothing into the worktree, so no write of its own would fail
// on a file in the worktree's place or on a closed folder. It asks this before it takes anything.
export async function checkStepWorktree(job: Job, worktree: string): Promise<void> {
  try {
    await readdir(worktree);
    await access(worktree, constants.X_OK);
  } catch { // not a folder, closed, or not readable for another reason: no step can read it
    throw new FactoryError('worktree_missing', `The worktree of ${job.workspace}/${job.ticket} is not a folder that can be read. Put it back, then resume the job, or restart the ticket if it has stopped.`);
  }
}

// The stop when the factory could not follow the workflow before the first change. What is saved
// stays, and Retry goes on from there. A refusal with a code of its own keeps its words.
export async function unfinishedStop(stateDir: string, job: Job, error: unknown): Promise<{ code: string; message: string }> {
  const said = (await checkpointRedactor({ worktree: job.worktree ?? '', stateDir })).text(error instanceof Error ? error.message : String(error));
  return error instanceof FactoryError ? { code: error.code, message: said.slice(0, 1000) } : { code: 'own_step_failed', message: `The workflow step could not finish: ${said}`.slice(0, 1000) };
}

export const STEP_CONTROLS = 'Use Pause, Resume, Retry or Abort while the workflow is at this step.';

// These need an Implementer or a change. The kinds not listed here keep their own checks.
const NEEDS_CHANGE: ReadonlySet<RunnerRequest['kind']> = new Set(['say', 'quick_fix', 'fix', 'clean', 'move', 'review', 'accept', 'settle', 'simplify']);

// Asked before every other check, when a request comes in and again when the runner takes it.
// True means Retry runs the step at the cursor. False leaves the request to its own checks.
export async function checkStepRequest(jobs: Pick<JobStore, 'dir'>, job: Job, { kind }: Pick<RunnerRequest, 'kind'>): Promise<boolean> {
  if ((kind !== 'retry' && !NEEDS_CHANGE.has(kind)) || !(await atEarlyOwnStep(jobs, job))) {
    return false;
  }
  if (kind !== 'retry') {
    throw new FactoryError('invalid_state', STEP_CONTROLS);
  }
  if (job.state !== 'needs_human' || !EARLY_RETRY_STOPS.some((code) => code === job.error?.code)) {
    throw new FactoryError('invalid_state', `Retry needs a workflow step that failed, or that the sign-in or the sandbox stopped; the job is ${job.state}${job.error !== undefined ? ` (${job.error.code})` : ''}.`);
  }
  return true;
}
