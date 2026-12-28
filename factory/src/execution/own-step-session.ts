// The session of a step with skills. Before the first change it gets checked copies of the files that
// the steps before it left and, where the step names files, a folder of its own to write them in.
// Both stand in a private folder that lives as long as the launch. See ADR 0006, "Steps that write".
// ownSession is the same for every reader: it stages the folder, refuses lost inputs and collects the
// files. What only one reader needs stands behind Reader.
import { type ImageRef, imageRefs } from '../attachments.js';
import { codexCheckSchema } from '../codex-reader.js';
import type { CodexEffort } from '../config.js';
import { FactoryError } from '../errors.js';
import { codexRunSettings, type CodexTask } from '../gate.js';
import { makeSessionTmp, removeSessionTmp } from '../host-tmp.js';
import { type GateTokens, type Job, now } from '../jobs.js';
import { LAST_REVIEW_SCHEMA, LAST_REVIEW_TIMEOUT_MS, type LastReviewInput, lastReviewOutput, type LastReviewOutput, ownStepPrompt, runLastReview, skillsMethod } from '../last-review.js';
import { type CollectedOwnFile, collectOwnFiles, OwnFileInputError, stageOwnFiles } from '../own-files.js';
import { type OwnStepOutcome, ownStepUnstarted } from '../own-step-result.js';
import type { Redactor } from '../redact.js';
import { issues } from '../review.js';
import { pathDenials, USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { jobSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import { type LimitProvider, type UsageLimit, usageLimit } from '../usage-limit.js';
import { goesToFix, OWN_STEP_HANDLER, type Step } from '../workflow-schema.js';
import { runGuardedCodex } from './agent-runs.js';
import { earlierFileSources, json, type StepLeft, stepResultsText } from './earlier-results.js';
import { minutes, type OwnStepEnd } from './own-command.js';
import type { SettingsPort } from './ports.js';
import { messagesUpTo } from './review-attempt-input.js';
import { denialScope, reviewRedactor } from './review-denials.js';
import type { ClaudeSettings } from './review-result-hooks.js';
import { type AgentLaunch, agentLaunchFor, OWN_STEP_ROLE, refusalHold, SANDBOX_UNAVAILABLE, type StagedFolder } from './workflow-agent-launch.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { launchModel } from './workflow-step-model.js';

type SessionPorts = WorkflowPorts & { settings: SettingsPort };

// visit is the visit that launches the session. codex says that Codex reads, and beforeImplement that the
// Implementer gets the answer with the first prompt: both come from the frozen workflow. left is what the
// steps before this one left. After the first change only its text counts.
export interface OwnSessionInput { ports: SessionPorts; job: Job; step: Step; visit: string; codex: boolean; beforeImplement: boolean; signal: AbortSignal; left: readonly StepLeft[] }

// Before the first change a step gets files and pictures, and has no patch to read.
const isEarly = ({ iteration }: Pick<Job, 'iteration'>): boolean => iteration === 0;

const timeLimit = (step: Pick<Step, 'timeout_ms'>): number => step.timeout_ms ?? LAST_REVIEW_TIMEOUT_MS;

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
  const reader = await (input.codex ? codexReader : claudeReader)(input, redactor);
  let staged: StagedFolder | undefined;
  const ended = (outcome: OwnStepOutcome, more: Partial<OwnStepEnd> = {}): OwnStepEnd =>
    ({ outcome, ran: outcome.ok || outcome.hold?.code !== SANDBOX_UNAVAILABLE, limit: undefined, settings: reader.settings, redactor, ...more });
  try {
    try {
      staged = !isEarly(job) ? undefined : await stage(ports.store.jobs.dir(job.workspace, job.ticket), left, paths);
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

// What either reader reads. The pictures are there only before the first change.
interface Reading { worktree: string; launch: AgentLaunch; prompt: string; images: ImageRef[]; fix: boolean }

async function readingOf({ ports, job, step, beforeImplement, left }: OwnSessionInput, launch: AgentLaunch | undefined, staged: StagedFolder | undefined): Promise<Reading> {
  const { store, settings: { config } } = ports;
  const { workspace, ticket, iteration, worktree } = job;
  const early = isEarly(job);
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
  return {
    worktree, launch: { ...launch, staged }, fix, images: early ? imageRefs(ticket, store.jobs.attachmentsDir(workspace, ticket), job.attachments ?? [], task) : [],
    prompt: ownStepPrompt({ ticket, iteration, task, ...read, method, step: step.id, fix, judge: step.findings === 'fail', beforeImplement, earlier: stepResultsText(left), ...folders }),
  };
}

// The launch, or why there is none. That fault stands for the session, which then cannot start.
async function launchOf({ ports, job, step, visit, codex }: OwnSessionInput): Promise<{ launch: AgentLaunch | undefined; unready?: unknown }> {
  try {
    return { launch: (await agentLaunchFor(ports, job, OWN_STEP_ROLE, { stepId: step.id, attempt: visit, vendor: codex ? 'codex' : 'claude' })).agentLaunch };
  } catch (error) {
    return { launch: undefined, unready: error };
  }
}

// unread holds what the outcome says of its reader when no session came to one.
function sessionRun(step: Step, redactor: Redactor, source: LimitProvider, session: (staged: StagedFolder | undefined) => Promise<OwnStepOutcome>, unread: Pick<OwnStepOutcome, 'codex'> = {}): Reader['run'] {
  return async (staged) => {
    let outcome: OwnStepOutcome;
    let refused = false;
    try {
      outcome = await session(staged);
    } catch (error) {
      refused = error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX;
      outcome = { ...failedAtStart(error), ...unread };
    }
    if (outcome.ok) {
      return { outcome: { ...outcome, output: redactor.output(outcome.output) } };
    }
    if (outcome.hold !== undefined) {
      return { outcome };
    }
    // Parse the usage limit before redaction. Keep the factory's sandbox refusal intact
    // so the user can see the file and setting to fix.
    const limit = outcome.timedOut === true ? undefined : usageLimit(outcome.message, new Date(), source);
    const message = outcome.timedOut === true ? `It reached its time limit of ${minutes(timeLimit(step))}.` : refused ? outcome.message : redactor.failure(outcome.message);
    return { outcome: { ...outcome, message }, limit };
  };
}

async function claudeReader(input: OwnSessionInput, redactor: Redactor): Promise<Reader> {
  const { ports, job, step, signal } = input;
  const { settings } = ports;
  const { config } = settings;
  const { model, maxTurns } = await launchModel(ports, job, OWN_STEP_HANDLER);
  const effort = (await settings.steps?.override(job, OWN_STEP_HANDLER))?.effort ?? config.reviewEffort;
  const { launch, unready } = await launchOf(input);
  const session = async (staged: StagedFolder | undefined): Promise<OwnStepOutcome> => {
    if (unready !== undefined) {
      throw unready;
    }
    const { worktree, launch: agentLaunch, prompt, images, fix } = await readingOf(input, launch, staged);
    const outcome = await runLastReview(prompt, {
      ...(isEarly(job) ? { images } : {}),
      cwd: worktree, claudePath: config.claudePath, sandbox: config.sandbox, model, effort, maxTurns, signal,
      pathDenials: async (sessionTmp) => pathDenials({ ...(await denialScope(settings, job, worktree)), sessionTmp, staged }), agentLaunch,
    }, { timeoutMs: timeLimit(step), noun: 'own step' });
    return outcome.ok && fix ? { ...outcome, output: changesFirst(outcome.output) } : outcome;
  };
  return { settings: { reviewModel: model, reviewEffort: effort }, launch, run: sessionRun(step, redactor, 'claude', session) };
}

// Keep this sentence in sync with the second line of ownStepPrompt, in both of its forms.
const CLAUDE_TOOLS = 'Your tools are Read, Grep and Glob; nothing else is available.';

// Replace only the second line, so that a Task or a skill that quotes the sentence stays as it is.
function codexPrompt(prompt: string, withFiles: boolean): string {
  const tools = `You work read-only and have no network: you may run read-only commands (\`rg\`, \`git log\`, \`git show\`, reading files) in this directory${withFiles ? ' and in the folder of the earlier files named below' : ''}. Read nothing else, and no credentials (\`.env*\` files, keys, \`~/.ssh\`, \`~/.config\`).`;
  return prompt.split('\n').map((line, index) => (index === 1 ? line.replace(CLAUDE_TOOLS, () => tools) : line)).join('\n');
}

const CODEX_TASK: CodexTask<LastReviewOutput> = {
  noun: 'own step', schema: codexCheckSchema(LAST_REVIEW_SCHEMA), schemaFile: 'own-step-schema.json', outputFile: 'own-step-output.json',
  parse: (json) => {
    const parsed = lastReviewOutput.safeParse(json);
    return parsed.success ? { ok: true, output: parsed.data } : { ok: false, message: `Codex returned an invalid answer: ${issues(parsed.error)}` };
  },
};
// Node timers fire almost at once above this delay.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// A model or an effort that the step leaves out is the factory's Codex setting as it is at this start.
// What only Codex's own config names is recorded and gives Codex no option.
async function codexReader(input: OwnSessionInput, redactor: Redactor): Promise<Reader> {
  const { ports, job, step, signal } = input;
  const { config, steps } = ports.settings;
  const { gate } = config;
  const model = step.model ?? config.codexModel;
  // resolveAgent holds the effort of a step that Codex reads to Codex's ladder.
  const effort = ((await steps?.override(job, OWN_STEP_HANDLER))?.effort as CodexEffort | undefined) ?? config.codexEffort;
  const { model: ranModel, reasoning_effort: ranEffort } = await codexRunSettings({ model, effort });
  const read = (tokens: GateTokens | null): Pick<OwnStepOutcome, 'codex'> => ({ codex: { tokens, model: ranModel, effort: ranEffort } });
  const { launch, unready } = await launchOf(input);
  const session = async (staged: StagedFolder | undefined): Promise<OwnStepOutcome> => {
    if (!gate.on) {
      throw new Error(`Codex is not available (${gate.reason}).`);
    }
    if (unready !== undefined) {
      throw unready;
    }
    const { worktree, launch: agentLaunch, prompt, images, fix } = await readingOf(input, launch, staged);
    // limit ends the session at the step's time limit, so its own timer gets the longest delay.
    const timeout = AbortSignal.timeout(Math.min(timeLimit(step), MAX_TIMEOUT_MS));
    // The guarded run puts the schema and the answer into its private scratch, not into dir.
    const outcome = await runGuardedCodex(codexPrompt(prompt, staged !== undefined), {
      codexPath: gate.codexPath, cwd: worktree, dir: worktree, model, effort, timeoutMs: MAX_TIMEOUT_MS, signal, limit: timeout, images: images.map(({ path }) => path),
      wrapper: undefined, bwrapPath: agentLaunch.bwrapPath, agentLaunch, toolsOffline: true,
    }, CODEX_TASK);
    const { tokens, startedAt, endedAt } = outcome;
    const receipt = { ...read(tokens.input + tokens.cached_input + tokens.output > 0 ? tokens : null), usage: null, model: null, startedAt, endedAt };
    if (outcome.ok) {
      return { ...receipt, ok: true, output: fix ? changesFirst(outcome.output) : outcome.output, costUsd: null };
    }
    if (outcome.code === USER_SETTINGS_WEAKEN_SANDBOX) {
      throw new FactoryError(outcome.code, outcome.message);
    }
    const { message, hold } = outcome;
    return { ...receipt, ok: false, message, timedOut: timeout.aborted && !signal.aborted, ...(hold === undefined ? {} : { hold }) };
  };
  return { settings: { reviewModel: undefined }, launch, run: sessionRun(step, redactor, 'codex', session, read(null)) };
}
