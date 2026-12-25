// One attempt of the simplification pass (src/simplify.ts): its session with its step's model and effort
// and the job's review turn cap on the workflow engine, else SF_REVIEW_MODEL, SF_REVIEW_EFFORT and
// SF_REVIEW_MAX_TURNS (execution/workflow-step-model.ts: the pass runs before its step begins), the skills
// of the step's own list in the job's workflow (none without one: the pass has no role), and the review's
// sandbox, its messages in events.jsonl redacted as the review's, and its end as ReviewsPart applies it
// under the lock: the outcome (a failure message redacted, the suggestions redacted), the plan's usage
// limit read before redaction, the code of a pass refused before it started (user_settings_weaken_sandbox), and the settings its result records. A
// guarded workflow launch's hold (src/execution/agent-holds.ts) is carried on the outcome as it came:
// its message is the factory's own, never the session's.
import type { ImageRef } from '../attachments.js';
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { skillsMethod } from '../last-review.js';
import { SIMPLIFIER } from '../ledger.js';
import type { Redactor } from '../redact.js';
import type { StructuredOutcome } from '../review.js';
import { type PathDenials, USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { runSimplify, type SimplifyOutput, simplifyPrompt } from '../simplify.js';
import { jobSkills } from '../skills.js';
import { type UsageLimit, usageLimit } from '../usage-limit.js';
import type { JobStorePort, LivePort, SettingsPort } from './ports.js';
import type { RunningReview } from './shared.js';
import { simplifyInput } from './workflow-dispatch-adapters.js';
import type { AgentLauncherOption } from './workflow-agent-launch.js';
import { messagesUpTo } from './review-attempt-input.js';
import type { ClaudeSettings } from './review-result-hooks.js';
import { launchModel } from './workflow-step-model.js';

// What the attempt reads: the settings, the job store and the live sessions, and of the review part
// the session's redactor, its path denials and the Task's images, and the guarded launch of a
// workflow job's step (undefined: the classic sandbox).
export interface SimplifyDeps {
  settings: SettingsPort;
  store: JobStorePort;
  sessions: LivePort;
  redactor: (job: Job) => Promise<Redactor>;
  pathDenials: (job: Job, worktree: string, sessionTmp: string) => Promise<PathDenials>;
  imageRefs: (job: Job, task: string) => ImageRef[];
  launch?: ((job: Job) => Promise<AgentLauncherOption>) | undefined;
}

// How the attempt ended (the file's header).
export interface SimplifyEnd {
  outcome: StructuredOutcome<SimplifyOutput>;
  limit: UsageLimit | undefined;
  stop: string | undefined;
  settings: ClaudeSettings;
}

// Runs the pass once and returns its end; never throws but what afterSession throws.
export async function runSimplifyAttempt(deps: SimplifyDeps, job: Job, running: RunningReview): Promise<SimplifyEnd> {
  let outcome: StructuredOutcome<SimplifyOutput>;
  let stop: string | undefined;
  const redactor = await deps.redactor(job);
  const { model, effort: own, maxTurns } = await launchModel(deps, job, 'simplify');
  let effort: ClaudeSettings['reviewEffort']; // the session's; none for a pass that failed before it was given one
  try {
    if (job.worktree === null) {
      throw new Error('the job has no worktree');
    }
    const worktree = job.worktree;
    // The pass's material (execution/workflow-dispatch-adapters.ts) and the user's messages, as the reviewers get them.
    const input = { ...await simplifyInput(deps.store.jobs, job), userMessages: await messagesUpTo(deps.store.jobs, job) };
    const { config } = deps.settings;
    // The skills of the list the job recorded for the step, from its copies; one it has no copy of fails the pass.
    const { folder, steps: { simplify: skills = [] } } = await jobSkills(config.stateDir, deps.store.jobs.eventsPath(job.workspace, job.ticket));
    const method = skills.length > 0 ? { method: await skillsMethod(folder, skills) } : {};
    effort = own ?? config.reviewEffort;
    outcome = await runSimplify(simplifyPrompt({ ...input, ...method }), {
      cwd: worktree, claudePath: config.claudePath, sandbox: config.sandbox, model, effort,
      pathDenials: (sessionTmp) => deps.pathDenials(job, worktree, sessionTmp),
      maxTurns, signal: running.controller.signal, images: deps.imageRefs(job, input.task),
      onMessage: (message) => deps.sessions.appendLive(job, 'review_message', redactor.reviewMessage(message), SIMPLIFIER),
      ...(deps.launch === undefined ? {} : await deps.launch(job)),
    });
  } catch (error) {
    const at = now();
    stop = error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX ? error.code : undefined;
    outcome = { ok: false, message: `The simplification pass could not start: ${(error as Error).message}`.slice(0, 1000), model: null, startedAt: at, endedAt: at };
  }
  // A usage limit of the plan, read before redaction; none for a hold.
  const held = !outcome.ok && outcome.hold !== undefined;
  const limit = outcome.ok || held ? undefined : usageLimit(outcome.message, new Date(), 'claude');
  if (!outcome.ok && stop === undefined && !held) {
    outcome = { ...outcome, message: redactor.failure(outcome.message) };
  }
  // The suggestions redacted before simplify.json, the events and the Simplify Fix.
  if (outcome.ok) {
    outcome = { ...outcome, output: redactor.output(outcome.output) };
  }
  await deps.sessions.afterSession(job);
  return { outcome, limit, stop, settings: { reviewModel: model, reviewEffort: effort } };
}
