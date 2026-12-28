// A job whose own steps read the Task and the code before Implement: what its start keeps for the first
// prompt, and how the job goes from the last of those steps to the Implementer. See ADR 0006, The first
// turn.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { type JobAttachment, type ResolvedImage, writeImages } from '../attachments.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import type { Job } from '../jobs.js';
import { ownStepUnstarted } from '../own-step-result.js';
import type { Workspace } from '../registry.js';
import { TASK_DIR, taskSha256 } from '../task-file.js';
import { checkpointRedactor } from '../workflow-checkpoint.js';
import { ownSequence } from '../workflow-graph.js';
import { runningReaders } from '../workflow-readers.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { Carried } from './kept-files.js';
import { carriedFiles } from './prompts.js';
import { ownTaskDir } from './shared.js';
import type { Resend } from './workflow-dispatch-pickup.js';
import { stopRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';

// Whether the job begins at one of the workspace's own steps and not at the Implementer.
export const startsReading = (workflow: EffectiveWorkflow): boolean => ownSequence(workflow) || runningReaders(workflow).length > 0;

const CARRIED_COPY = 'carried-files.md';

// The first prompt is made at the hand-over, when nothing else tells which files the restart carried
// over. A workflow of own steps alone makes no such prompt.
export async function keepCarriedFiles(jobDir: string, workflow: EffectiveWorkflow, ticket: string, carried: Carried | undefined): Promise<void> {
  const text = carried === undefined || runningReaders(workflow).length === 0 ? '' : carriedFiles(ticket, carried.written, carried);
  if (text === '') {
    return;
  }
  await writeFileAtomic(join(jobDir, CARRIED_COPY), Buffer.from(text, 'utf8')).catch((error: unknown) => {
    throw new FactoryError('start_failed', `The list of the carried files could not be saved (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  });
}

// Undefined where no regular file stands. Open without following a link and without blocking, so a pipe
// at this path cannot hold up the reader. Any other failure throws.
async function savedBytes(path: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined;
    }
    throw error;
  }
  try {
    return (await handle.stat()).isFile() ? await handle.readFile() : undefined;
  } finally {
    await handle.close();
  }
}

// An unreadable copy counts as none, like the checklist, so the turn can proceed.
export async function readCarriedFiles(jobDir: string): Promise<string> {
  return savedBytes(join(jobDir, CARRIED_COPY)).then((bytes) => bytes?.toString('utf8') ?? '', () => '');
}

// What the hand-over needs of the other parts. resend is the way of a first turn that was cut.
export interface HandOver {
  syncTask(workspace: Workspace, job: Job, text: string): Promise<Job>;
  resend: Resend;
  stopping(): boolean;
}

// A saved copy that is gone or has other bytes. Only a person can put it right.
class CopyLost extends Error {}

async function savedPicture(folder: string, saved: JobAttachment): Promise<ResolvedImage> {
  const data = await savedBytes(join(folder, saved.name));
  if (data === undefined || createHash('sha256').update(data).digest('hex') !== saved.sha256) {
    throw new CopyLost(`The saved picture ${saved.name} is missing or was changed.`);
  }
  return { ...saved, alt: '', data };
}

// Put the Task and the pictures that the readers read into the worktree. Read all of them first, so a
// copy that is lost leaves the worktree as it is.
async function putCopies({ store: { jobs }, settings }: WorkflowPorts, job: Job, { syncTask }: HandOver): Promise<Job> {
  const { workspace, ticket, worktree, attachments = [] } = job;
  if (worktree === null || settings.resolve === undefined) {
    throw new Error('the job has no worktree');
  }
  const task = await jobs.readReviewTask(workspace, ticket);
  if (task === undefined || taskSha256(task) !== job.task_sha256) {
    throw new CopyLost('The saved Task is missing or was changed.');
  }
  const folder = jobs.attachmentsDir(workspace, ticket);
  const pictures = await Promise.all(attachments.map((saved) => savedPicture(folder, saved)));
  const target = join(await ownTaskDir(worktree), ticket);
  if (pictures.length > 0) {
    await writeImages(target, pictures);
  } else {
    // A try before a Pause can have left the pictures of a Task that has none any more. A folder that
    // the repository has itself stays.
    const { code, stdout } = await runGit(worktree, ['ls-files', '--', join(TASK_DIR, ticket)]);
    if (code !== 0) {
      throw new Error('Git could not list the pictures');
    }
    await (stdout.length === 0 ? rm(target, { recursive: true, force: true }) : undefined);
  }
  return syncTask(await settings.resolve(workspace), job, task);
}

// The text of a failed file operation holds a path, so its code stands for it.
async function reasonOf({ settings }: WorkflowPorts, { worktree }: Job, error: unknown): Promise<string> {
  const code = (error as NodeJS.ErrnoException).code;
  return !(error instanceof FactoryError) && typeof code === 'string' ? code
    : (await checkpointRedactor({ worktree: worktree ?? '', stateDir: settings.config.stateDir })).text(error instanceof Error ? error.message : String(error)).slice(0, 700);
}

async function copyStop(ports: WorkflowPorts, job: Job, stepId: string, error: unknown): Promise<{ code: string; message: string }> {
  return { code: 'own_step_failed', message: error instanceof CopyLost ? ownStepUnstarted(stepId, error.message)
    : `The Task could not be handed to the Implementer (${await reasonOf(ports, job, error)}). Run sf retry to try again.` };
}

// Hold the operation lock, with the attempt at Implement begun. Until the job is working, a cut or a
// stop leaves it at that attempt, and the next try does all of this again. From then on it is an
// ordinary first turn, which the pickup sends again. mark names the decision that led to Implement in
// the write that makes the job working, so a job without its checkpoint does not begin anew.
export async function handOver(ports: WorkflowPorts, job: Job, stepId: string, given: HandOver, mark: () => void): Promise<void> {
  if (given.stopping()) {
    return; // The next pickup hands the job over.
  }
  const core = ports.store;
  let ready: Job;
  try {
    ready = await putCopies(ports, job, given);
  } catch (error) {
    console.error(error);
    await core.transition(job, 'needs_human', 'stop_step', await copyStop(ports, job, stepId, error));
    return;
  }
  if (given.stopping()) {
    return;
  }
  mark();
  try {
    await given.resend(await core.transition(ready, 'working', 'launch'), async () => undefined, 'fresh');
  } catch (error) {
    if ((await core.jobs.read(job.workspace, job.ticket))?.state !== 'working') {
      throw error; // The job is still at its step, so it stops like any step that could not finish.
    }
    if (given.stopping()) {
      return; // No turn starts any more. The next pickup sends the first prompt.
    }
    console.error(error);
    await stopRecovery(ports, job, error instanceof FactoryError ? { code: error.code, message: error.message }
      : { code: 'workflow_recovery_failed', message: `The first prompt could not be sent: ${await reasonOf(ports, job, error)}` });
  }
}
