// Builds reviewer prompts from the job's saved iteration and review inputs.
import { workspaceDecisionDocs } from '../decisions.js';
import { jobUserMessages, type UserMessage } from '../job-stream.js';
import type { Job, JobStore } from '../jobs.js';
import { type DeltaReads, deltaMaterial } from '../review-delta.js';
import { type RecordedSkills, reviewerSkills, type ReviewInput } from '../review.js';
import { readJobRules } from '../rules-docs.js';
import { jobSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import { pinBearing } from '../workflow-skills.js';
import { readCheckNotes } from './check-notes.js';
import type { SettingsPort } from './ports.js';
import { reviewRules } from './workflow-step-model.js';

export interface ReviewInputDeps {
  jobs: JobStore;
  settings: Pick<SettingsPort, 'config' | 'handbook' | 'resolve'>;
  // Undefined when the Task could not be read.
  mayTouch: (job: Job) => Promise<string[] | undefined>;
  deltaReads: (job: Job) => DeltaReads;
}

// Read the factory's Task copy because the Implementer can edit the worktree copy.
async function reviewTask(jobs: JobStore, job: Job): Promise<string> {
  const task = await jobs.readReviewTask(job.workspace, job.ticket);
  if (task === undefined) {
    throw new Error(`the job has no copy of ${TASK_DIR}/${job.ticket}.md`);
  }
  return task;
}

// Messages are oldest first. A missing events file gives an empty list. Other read errors throw.
export async function messagesUpTo(jobs: JobStore, { workspace, ticket, iteration }: Job): Promise<UserMessage[]> {
  return (await jobUserMessages(jobs, workspace, ticket)).filter((message) => message.iteration <= iteration);
}

// An unresolved workspace counts as having no test command.
export async function reviewAttemptInput(deps: ReviewInputDeps, job: Job, worktree: string, role: 'claude_review' | 'codex_gate'): Promise<ReviewInput & { recorded: RecordedSkills }> {
  const { jobs, settings } = deps;
  const { config } = settings;
  const { workspace: name, ticket, iteration } = job;
  const [{ report, patch }, meta] = await Promise.all([jobs.readIteration(name, ticket, iteration), jobs.readMeta(name, ticket, iteration)]);
  // If the delta cannot be rebuilt, record the skip before reviewing the whole change.
  // A failed write stops the review so the verdict cannot be filtered by the stale delta.
  const deltaOf = async (): Promise<Pick<ReviewInput, 'delta'>> => {
    const delta = await deltaMaterial(meta, patch, { mayTouch: await deps.mayTouch(job), ...(await reviewRules({ store: { jobs }, settings }, job)) }, deps.deltaReads(job));
    return delta === undefined ? {} : { delta };
  };
  return {
    ticket, iteration, report, patch, patchTruncated: meta.patch_truncated, files: meta.files, handbook: settings.handbook,
    task: await reviewTask(jobs, job), ledger: await jobs.readLedger(name, ticket),
    rules: await readJobRules(jobs.dir(name, ticket)), testCommand: (await settings.resolve(name).catch(() => undefined))?.testCommand !== undefined,
    decision_docs: await workspaceDecisionDocs(name, worktree),
    userMessages: await messagesUpTo(jobs, job),
    // Use the open Task check notes saved at launch.
    checkNotes: await readCheckNotes(jobs.dir(name, ticket)),
    ...(await deltaOf()),
    // With skill pins, the guarded launch supplies skills. Skip role skills and SF_REVIEW_SKILL.
    // Otherwise use the role's skill list from job start when available.
    ...((await pinBearing(jobs.dir(name, ticket)))
      ? await reviewerSkills({ folder: '', roles: { claude_review: [], codex_gate: [] } }, role, undefined)
      : await reviewerSkills(await jobSkills(config.stateDir, jobs.eventsPath(name, ticket)), role, config.reviewSkill, config.reviewSkillSet)),
  };
}
