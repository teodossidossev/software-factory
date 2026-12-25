// What a reviewer's attempt of an iteration reads (ReviewsPart's Claude review and Codex gate): the
// iteration's material, the factory's copy of the Task file, and the skills its job recorded; and the
// user's messages (messagesUpTo), which the other sessions that read an iteration get by the same rule.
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

// What the input is read with: the job store, the settings, and the review part's may_touch of the
// Task file (undefined: unreadable) and its reads of a delta round.
export interface ReviewInputDeps {
  jobs: JobStore;
  settings: Pick<SettingsPort, 'config' | 'handbook' | 'resolve' | 'engine'>;
  mayTouch: (job: Job) => Promise<string[] | undefined>;
  deltaReads: (job: Job) => DeltaReads;
}

// The Task file of the job's reviews (readReviewTask): the factory's copy, never the worktree's. A
// job with no copy of it fails the round.
async function reviewTask(jobs: JobStore, job: Job): Promise<string> {
  const task = await jobs.readReviewTask(job.workspace, job.ticket);
  if (task === undefined) {
    throw new Error(`the job has no copy of ${TASK_DIR}/${job.ticket}.md`);
  }
  return task;
}

// The user's messages a session that reads the job's iteration gets, a reviewer's, the last review, an
// own step or the simplification pass: every one sent up to and including that iteration, oldest first.
// None for a job without an events file; one whose events cannot be read throws.
export async function messagesUpTo(jobs: JobStore, { workspace, ticket, iteration }: Job): Promise<UserMessage[]> {
  return (await jobUserMessages(jobs, workspace, ticket)).filter((message) => message.iteration <= iteration);
}

// The material of a review of the job's last iteration in its worktree, the factory's copy of the Task
// file, and the skills of role by its list the job's start recorded; testCommand: the workspace has a
// test command as the registry holds it now (one that cannot be resolved has none).
export async function reviewAttemptInput(deps: ReviewInputDeps, job: Job, worktree: string, role: 'claude_review' | 'codex_gate'): Promise<ReviewInput & { recorded: RecordedSkills }> {
  const { jobs, settings } = deps;
  const { config } = settings;
  const { workspace: name, ticket, iteration } = job;
  const [{ report, patch }, meta] = await Promise.all([jobs.readIteration(name, ticket, iteration), jobs.readMeta(name, ticket, iteration)]);
  // A delta round's material; none when its delta can no longer be rebuilt (then recorded as skipped: a whole round).
  const deltaOf = async (): Promise<Pick<ReviewInput, 'delta'>> => {
    const delta = await deltaMaterial(meta, patch, { mayTouch: await deps.mayTouch(job), ...(await reviewRules({ store: { jobs }, settings }, job)) }, deps.deltaReads(job));
    return delta === undefined ? {} : { delta };
  };
  return {
    ticket, iteration, report, patch, patchTruncated: meta.patch_truncated, files: meta.files, handbook: settings.handbook,
    task: await reviewTask(jobs, job), ledger: await jobs.readLedger(name, ticket),
    rules: await readJobRules(jobs.dir(name, ticket)), testCommand: (await settings.resolve(name).catch(() => undefined))?.testCommand !== undefined,
    // The workspace's decision documents as they are in the job's worktree.
    decision_docs: await workspaceDecisionDocs(name, worktree),
    userMessages: await messagesUpTo(jobs, job),
    // The Task check's open notes as the Implementer got them at the job's launch.
    checkNotes: await readCheckNotes(jobs.dir(name, ticket)),
    ...(await deltaOf()),
    // A pin-bearing job's reviewers: no recorded skill, role block or SF_REVIEW_SKILL.
    ...((await pinBearing(jobs.dir(name, ticket)))
      ? await reviewerSkills({ folder: '', roles: { claude_review: [], codex_gate: [] } }, role, undefined)
      : await reviewerSkills(await jobSkills(config.stateDir, jobs.eventsPath(name, ticket)), role, config.reviewSkill, config.reviewSkillSet)),
  };
}
