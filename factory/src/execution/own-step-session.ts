// The session of a step with skills. Before the first change it gets checked copies of the files that
// the steps before it left and, where the step names files, a folder of its own to write them in.
// Both stand in a private folder that lives as long as the launch. See ADR 0006, "Steps that write".
// ownSession is the same for every reader: it stages the folder, refuses lost inputs and collects the
// files. What only one reader needs stands behind Reader.
import { imageRefs } from '../attachments.js';
import { FactoryError } from '../errors.js';
import { makeSessionTmp, removeSessionTmp } from '../host-tmp.js';
import { type Job, now } from '../jobs.js';
import { LAST_REVIEW_TIMEOUT_MS, type LastReviewInput, type LastReviewOutput, ownStepPrompt, runLastReview, skillsMethod } from '../last-review.js';
import { type CollectedOwnFile, collectOwnFiles, OwnFileInputError, stageOwnFiles } from '../own-files.js';
import { type OwnStepOutcome, ownStepUnstarted } from '../own-step-result.js';
import type { Redactor } from '../redact.js';
import { pathDenials, USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { jobSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import { type UsageLimit, usageLimit } from '../usage-limit.js';
import { goesToFix, OWN_STEP_HANDLER, type Step } from '../workflow-schema.js';
import { earlierFileSources, json, type StepLeft, stepResultsText } from './earlier-results.js';
import { minutes, type OwnStepEnd } from './own-command.js';
import type { SettingsPort } from './ports.js';
import { messagesUpTo } from './review-attempt-input.js';
import { denialScope, reviewRedactor } from './review-denials.js';
import type { ClaudeSettings } from './review-result-hooks.js';
import { type AgentLaunch, agentLaunchFor, refusalHold, SANDBOX_UNAVAILABLE, type StagedFolder } from './workflow-agent-launch.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { launchModel } from './workflow-step-model.js';

type SessionPorts = WorkflowPorts & { settings: SettingsPort };

// left is what the steps before this one left, and undefined after the first change, where a step gets
// no files.
export interface OwnSessionInput { ports: SessionPorts; job: Job; step: Step; signal: AbortSignal; left: readonly StepLeft[] | undefined }

// What a reader's session came to. limit is the usage limit that ended it. What the session said is
// redacted. The factory's own refusals keep their words, so that the user sees what to fix.
interface ReaderEnd { outcome: OwnStepOutcome; limit?: UsageLimit | undefined }

// A reader launches one session. The launch stands before the folder is staged, so that a folder which
// cannot be made refuses in the name of that launch.
interface Reader {
  settings: ClaudeSettings;
  launch: AgentLaunch | undefined;
  run(staged: StagedFolder | undefined): Promise<ReaderEnd>;
}

const failedAtStart = (error: unknown): Extract<OwnStepOutcome, { ok: false }> => {
  const at = now();
  return { ok: false, message: `The session could not start: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000), model: null, startedAt: at, endedAt: at };
};

// Keep change requests first so the comment cap drops advice and questions before them.
const changesFirst = (output: LastReviewOutput): LastReviewOutput =>
  ({ ...output, comments: [...output.comments.filter((comment) => comment.kind === 'change'), ...output.comments.filter((comment) => comment.kind !== 'change')] });

// The earlier results are looked at before the files, and the first fault is the one that is told.
async function stage(jobDir: string, left: readonly StepLeft[], paths: readonly string[]): Promise<StagedFolder> {
  const sources = earlierFileSources(left);
  const folder = await makeSessionTmp();
  try {
    const { extraEnv: { SF_FILES: files, SF_OUT: out } } = await stageOwnFiles(folder, jobDir, sources, paths);
    return { folder, files: files!, out };
  } catch (error) {
    await removeSessionTmp(folder);
    throw error;
  }
}

export async function ownSession(input: OwnSessionInput): Promise<OwnStepEnd> {
  const { ports, job, step, signal, left } = input;
  const redactor = await reviewRedactor(ports.settings, job);
  const paths = step.files ?? [];
  const reader = await claudeReader(input, redactor);
  let staged: StagedFolder | undefined;
  const ended = (outcome: OwnStepOutcome, more: Partial<OwnStepEnd> = {}): OwnStepEnd =>
    ({ outcome, ran: outcome.ok || outcome.hold?.code !== SANDBOX_UNAVAILABLE, limit: undefined, settings: reader.settings, redactor, ...more });
  try {
    try {
      staged = left === undefined ? undefined : await stage(ports.store.jobs.dir(job.workspace, job.ticket), left, paths);
    } catch (error) {
      if (error instanceof OwnFileInputError) {
        const message = redactor.text(ownStepUnstarted(step.id, error.message));
        return ended({ ...failedAtStart(error), message }, { ran: false, refused: { code: 'own_step_failed', message } });
      }
      console.error(error);
      // Without a launch the reader starts nothing and says why.
      if (reader.launch !== undefined) {
        const hold = refusalHold(reader.launch, 'scratch_unsafe');
        return ended({ ...failedAtStart(error), message: hold.message, hold });
      }
    }
    const { outcome, limit } = await reader.run(staged);
    // The provider has closed, so the files are what the session left. An abort keeps none.
    if (!outcome.ok || staged === undefined || paths.length === 0 || signal.aborted) {
      return ended(outcome, { limit });
    }
    const collected: { files: readonly CollectedOwnFile[] } | { error: string } = await collectOwnFiles(staged.folder, paths);
    if ('files' in collected) {
      return ended(outcome, { collected: collected.files });
    }
    const { usage, model, startedAt, endedAt } = outcome;
    return ended({ ok: false, message: redactor.text(collected.error), model, startedAt, endedAt, ...(usage === undefined ? {} : { usage }) });
  } finally {
    await removeSessionTmp(staged?.folder);
  }
}

async function claudeReader({ ports, job, step, signal, left }: OwnSessionInput, redactor: Redactor): Promise<Reader> {
  const { store, settings } = ports;
  const { config } = settings;
  const { workspace, ticket, iteration, worktree } = job;
  const early = left !== undefined;
  const timeoutMs = step.timeout_ms ?? LAST_REVIEW_TIMEOUT_MS;
  const { model, maxTurns } = await launchModel(ports, job, OWN_STEP_HANDLER);
  const effort = (await settings.steps?.override(job, OWN_STEP_HANDLER))?.effort ?? config.reviewEffort;
  let launch: AgentLaunch | undefined;
  let unready: unknown;
  try {
    launch = (await agentLaunchFor(ports, job, 'last_review')).agentLaunch;
  } catch (error) {
    unready = error;
  }
  const session = async (staged: StagedFolder | undefined): Promise<OwnStepOutcome & { timedOut?: boolean }> => {
    if (unready !== undefined) {
      throw unready;
    }
    if (worktree === null || launch === undefined) {
      throw new Error('the job has no worktree');
    }
    const task = await store.jobs.readReviewTask(workspace, ticket);
    if (task === undefined) {
      throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
    }
    const skills = await jobSkills(config.stateDir, store.jobs.eventsPath(workspace, ticket));
    const change = async (): Promise<Pick<LastReviewInput, 'patch' | 'patchTruncated' | 'userMessages'>> => {
      const [{ patch }, meta, userMessages] = await Promise.all([store.jobs.readIteration(workspace, ticket, iteration), store.jobs.readMeta(workspace, ticket, iteration), messagesUpTo(store.jobs, job)]);
      return { patch, patchTruncated: meta.patch_truncated, userMessages };
    };
    const read = early ? { patch: Buffer.alloc(0), patchTruncated: false } : await change();
    const method = await skillsMethod(skills.folder, (Object.hasOwn(skills.steps, step.id) ? skills.steps[step.id] : step.skills) ?? []);
    const fix = !early && goesToFix(step);
    const folders = staged === undefined ? {} : { inputs: staged.files, ...(staged.out === undefined ? {} : { outputs: { folder: staged.out, paths: json(step.files) } }) };
    const outcome = await runLastReview(ownStepPrompt({ ticket, iteration, task, ...read, method, step: step.id, fix, judge: step.findings === 'fail', earlier: left && stepResultsText(left), ...folders }), {
      ...(early ? { images: imageRefs(ticket, store.jobs.attachmentsDir(workspace, ticket), job.attachments ?? [], task) } : {}),
      cwd: worktree, claudePath: config.claudePath, sandbox: config.sandbox, model, effort, maxTurns, signal,
      pathDenials: async (sessionTmp) => pathDenials({ ...(await denialScope(settings, job, worktree)), sessionTmp, staged }), agentLaunch: { ...launch, staged },
    }, { timeoutMs, noun: 'own step' });
    return outcome.ok && fix ? { ...outcome, output: changesFirst(outcome.output) } : outcome;
  };
  return {
    settings: { reviewModel: model, reviewEffort: effort }, launch,
    run: async (staged) => {
      let outcome: OwnStepOutcome;
      let refused = false;
      try {
        outcome = await session(staged);
      } catch (error) {
        refused = error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX;
        outcome = failedAtStart(error);
      }
      if (outcome.ok) {
        return { outcome: { ...outcome, output: redactor.output(outcome.output) } };
      }
      if (outcome.hold !== undefined) {
        return { outcome };
      }
      // Parse the usage limit before redaction. Keep the factory's sandbox refusal intact
      // so the user can see the file and setting to fix.
      const limit = outcome.timedOut === true ? undefined : usageLimit(outcome.message, new Date(), 'claude');
      const message = outcome.timedOut === true ? `It reached its time limit of ${minutes(timeoutMs)}.` : refused ? outcome.message : redactor.failure(outcome.message);
      return { outcome: { ...outcome, message }, limit };
    },
  };
}
