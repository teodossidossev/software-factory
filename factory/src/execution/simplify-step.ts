// Launch one simplification session and redact its output. Return factory hold messages unchanged.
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

export interface SimplifyDeps {
  settings: SettingsPort;
  store: JobStorePort;
  sessions: LivePort;
  redactor: (job: Job) => Promise<Redactor>;
  pathDenials: (job: Job, worktree: string, sessionTmp: string) => Promise<PathDenials>;
  imageRefs: (job: Job, task: string) => ImageRef[];
  launch?: ((job: Job) => Promise<AgentLauncherOption>) | undefined;
}

export interface SimplifyEnd {
  outcome: StructuredOutcome<SimplifyOutput>;
  limit: UsageLimit | undefined;
  stop: string | undefined; // The sandbox refusal code, if launch was refused for weaker settings.
  settings: ClaudeSettings;
}

// Return launch errors as a failed outcome. Redaction, model selection and afterSession can throw.
export async function runSimplifyAttempt(deps: SimplifyDeps, job: Job, running: RunningReview): Promise<SimplifyEnd> {
  let outcome: StructuredOutcome<SimplifyOutput>;
  let stop: string | undefined;
  const redactor = await deps.redactor(job);
  const { model, effort: own, maxTurns } = await launchModel(deps, job, 'simplify');
  let effort: ClaudeSettings['reviewEffort'];
  try {
    if (job.worktree === null) {
      throw new Error('the job has no worktree');
    }
    const worktree = job.worktree;
    const input = { ...await simplifyInput(deps.store.jobs, job), userMessages: await messagesUpTo(deps.store.jobs, job) };
    const { config } = deps.settings;
    // A missing copy of a recorded skill fails the pass.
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
  // Read the provider's limit before redaction. A factory hold has no provider limit.
  const held = !outcome.ok && outcome.hold !== undefined;
  const limit = outcome.ok || held ? undefined : usageLimit(outcome.message, new Date(), 'claude');
  if (!outcome.ok && stop === undefined && !held) {
    outcome = { ...outcome, message: redactor.failure(outcome.message) };
  }
  if (outcome.ok) {
    outcome = { ...outcome, output: redactor.output(outcome.output) };
  }
  await deps.sessions.afterSession(job);
  return { outcome, limit, stop, settings: { reviewModel: model, reviewEffort: effort } };
}
