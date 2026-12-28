// The archived runs of a ticket: which folder holds a run, and what the steps of its workflow left, for
// the page of its results. The folder's name is a place alone. Whose run it is, its job.json says, and
// the checkpoint, the results and the files are checked against that job as on the Board.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { archivedRunDir } from './dashboard-delivery.js';
import { verifiedCheckpoint, verifiedSnapshot } from './dashboard-step-files.js';
import { FactoryError } from './errors.js';
import { boundResult } from './execution/earlier-results.js';
import { stepHandler } from './execution/workflow-dispatch-adapters.js';
import { ownEndFits } from './execution/workflow-gate-reads.js';
import { readJobFile } from './fix-history.js';
import { type Job, jobSchema, type JobStore } from './jobs.js';
import { fileNames, type OwnFileName } from './own-files.js';
import type { OwnResultDetails, ReviewResult } from './review-results.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { ownSequence, place, type Placed } from './workflow-graph.js';
import { isGroup, type Step } from './workflow-schema.js';
import type { VerifiedSnapshot } from './workflow-snapshot.js';

export interface ArchivedRun {
  // The folder's name, and where it is.
  name: string;
  dir: string;
  job: Job;
}

export interface ArchivedResult extends Pick<ReviewResult, 'attempt' | 'status' | 'findings'>, Pick<OwnResultDetails, 'summary' | 'error' | 'left_out' | 'answer' | 'exit_code' | 'changes_requested'> {
  iteration: number;
  files?: OwnFileName[];
}

// left_out: the workflow went past the step without it. unavailable: the step's last visit has no
// result that can be proved, whatever an earlier one left.
export type ArchivedStep =
  | { step: string; state: 'saved'; result: ArchivedResult }
  | { step: string; state: 'left_out' | 'not_run' | 'unavailable'; result: null };

export interface ArchivedResultsView {
  kind: 'results';
  workspace: string;
  ticket: string;
  created_at: string;
  // The enabled steps in the order of the saved workflow. Null when what it saved cannot be verified.
  steps: ArchivedStep[] | null;
}

// Undefined for a folder that is no plain one, and for a job.json that is linked, malformed or gone.
// Its kind is looked up before it is opened, because opening a pipe would wait for a writer.
async function archivedJob(dir: string): Promise<Job | undefined> {
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir, 'job.json'))).isFile()) {
      return undefined;
    }
    return jobSchema.safeParse(JSON.parse((await readJobFile(dir, 'job.json')) ?? 'null')).data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof FactoryError || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

// The one archive whose job.json names the workspace, the ticket and this creation time. Two that do
// prove nothing about each other, so neither is taken. A folder that cannot be read only counts when no
// other one is the run: then nobody knows, and the read fails.
export async function archivedRun(jobs: JobStore, workspace: string, ticket: string, run: string): Promise<ArchivedRun | undefined> {
  const names = await readdir(join(jobs.root, workspace)).catch((error: NodeJS.ErrnoException): string[] => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  const found: ArchivedRun[] = [];
  const failures: unknown[] = [];
  for (const name of names.filter((each) => archivedRunDir(each, ticket)).sort()) {
    const dir = jobs.dir(workspace, name);
    try {
      const job = await archivedJob(dir);
      if (job?.workspace === workspace && job.ticket === ticket && job.created_at === run) {
        found.push({ name, dir, job });
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (found.length === 0 && failures.length > 0) {
    throw failures[0];
  }
  return found.length === 1 ? found[0] : undefined;
}

type StepAt = Placed & { node: Step };

// What the last visit of each step left. A visit takes its place in the checkpoint when it begins, so
// the last one there is the latest.
async function stepsOf(jobs: JobStore, { dir, job }: ArchivedRun, { payload: { workflow } }: VerifiedSnapshot, { position, attempts, decisions }: WorkflowCheckpointV1): Promise<ArchivedStep[]> {
  const placed = place(workflow.flow);
  const last = decisions.last?.decision;
  const completed = job.state === 'completed' || (last?.kind === 'advance' && last.to === null);
  // Until its first step is chosen, a workflow stands at its root, which is before every step.
  const here = placed.find(({ node }) => node.id === position.stepId)?.entry ?? 0;

  const stepOf = async ({ node, entry }: StepAt): Promise<ArchivedStep> => {
    const step = node.id;
    const [visit, attempt] = Object.entries(attempts).findLast(([, { stepId }]) => stepId === step) ?? [];
    // The workflow has chosen the step, and this visit has not begun.
    const due = !completed && position.stepId === step && position.attempt === null;
    if (visit === undefined || attempt === undefined) {
      return { step, state: completed || entry < here ? 'left_out' : 'not_run', result: null };
    }
    const result = due || attempt.disposition === 'interrupted' ? undefined : await boundResult(jobs, job, visit, attempt, dir);
    if (result === undefined || !ownEndFits(stepHandler(workflow, step), node, result.own)) {
      return { step, state: 'unavailable', result: null };
    }
    const { summary = '', error = null, left_out: leftOut = 0, answer, exit_code: code, changes_requested: changes, files } = result.own ?? {};
    return {
      step, state: 'saved',
      result: {
        attempt: result.attempt, iteration: attempt.own_launch?.iteration ?? job.iteration, status: result.status, summary, error, findings: result.findings, left_out: leftOut,
        ...(answer === undefined ? {} : { answer }), ...(code === undefined ? {} : { exit_code: code }), ...(changes === undefined ? {} : { changes_requested: changes }),
        ...(files === undefined ? {} : { files: fileNames(files) }),
      },
    };
  };

  const steps: ArchivedStep[] = [];
  for (const at of placed) {
    if (!isGroup(at.node) && at.node.enabled !== false) {
      steps.push(await stepOf({ ...at, node: at.node }));
    }
  }
  return steps;
}

// Undefined for a run whose page shows its merge request. The saved workflow says that a run had own
// steps alone. Without it a completed run still counts as one, because it ended without a delivery. Of
// an unfinished one nothing says so.
export async function archivedResults(jobs: JobStore, run: ArchivedRun): Promise<ArchivedResultsView | undefined> {
  const { dir, job } = run;
  if (job.mr !== null || job.prepared_commit !== null) {
    return undefined;
  }
  let snapshot: VerifiedSnapshot | undefined;
  try {
    snapshot = await verifiedSnapshot(jobs, job, dir);
  } catch { // The saved workflow cannot be read or is invalid: the run counts as one without it.
    snapshot = undefined;
  }
  if (snapshot === undefined ? job.state !== 'completed' : !ownSequence(snapshot.payload.workflow)) {
    return undefined;
  }
  let checkpoint: WorkflowCheckpointV1 | undefined;
  try {
    checkpoint = snapshot === undefined ? undefined : await verifiedCheckpoint(jobs, job, snapshot, dir);
  } catch { // The checkpoint cannot be read, is invalid or has another version: no visit is known.
    checkpoint = undefined;
  }
  return {
    kind: 'results', workspace: job.workspace, ticket: job.ticket, created_at: job.created_at,
    steps: snapshot === undefined || checkpoint === undefined ? null : await stepsOf(jobs, run, snapshot, checkpoint),
  };
}
