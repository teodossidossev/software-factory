// Run the shell command of a workspace's own step in the command sandbox. The job's tree is
// read-only, and the command has no network and no credentials. Its exit code and the files that the
// step names are its answer. Without an exit code nobody knows what it did, so the factory never runs it again by itself.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import { LAST_REVIEW_TIMEOUT_MS, MAX_SUMMARY_CHARS } from '../last-review.js';
import { type CollectedOwnFile, collectOwnFiles, OwnFileInputError, stageOwnFiles } from '../own-files.js';
import type { OwnStepOutcome } from '../own-step-result.js';
import { type Redactor, WITHHELD } from '../redact.js';
import { logText, OutputTail } from '../result-evidence.js';
import { bySignal } from '../review-results.js';
import { oneLine } from '../review.js';
import { pathDenials } from '../sandbox-denials.js';
import { lastLines, type TestRun } from '../test-command.js';
import type { UsageLimit } from '../usage-limit.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { OWN_COMMAND_HANDLER, type Step } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { sandboxStopMessage } from './agent-holds.js';
import { earlierFileSources, STEP_RESULTS_ENV, type StepLeft, stepResultsText } from './earlier-results.js';
import type { SettingsPort } from './ports.js';
import { denialScope, reviewRedactor } from './review-denials.js';
import type { ClaudeSettings } from './review-result-hooks.js';
import { SANDBOX_UNAVAILABLE } from './workflow-agent-launch.js';
import { commandGuardFor, type CommandRefusalReason } from './workflow-command-launch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';

export const OWN_COMMAND_FAILED = 'own_command_failed';
// The command ended without an exit code, so what it did is not known.
export const OWN_COMMAND_UNKNOWN = 'own_command_unknown';

// How a step ended. ran is false when its sandbox did not start, so nothing of it took place.
// refused is the stop of a command then, unless a Pause came first. changed means that a file which
// the sandbox protects changed meanwhile, so a person has to look first. collected holds the files
// of a command that wrote all that its step names.
export interface OwnStepEnd {
  outcome: OwnStepOutcome;
  ran: boolean;
  collected?: readonly CollectedOwnFile[];
  refused?: { code: string; message: string };
  changed?: boolean;
  limit: UsageLimit | undefined;
  settings: ClaudeSettings;
  redactor: Redactor;
}

const SHOWN_LINES = 40;
const MESSAGE_BYTES = 500;
const CUT_OFF = 'Its command was cut off while it ran.';

// A step without a time limit, or with the limit null, has ten minutes.
export const commandLimit = (step: Pick<Step, 'timeout_ms'>): number => step.timeout_ms ?? LAST_REVIEW_TIMEOUT_MS;

export const minutes = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`);

export function commandFailed(stepId: string, why: string, lines: string): { code: string; message: string } {
  const said = oneLine(lastLines(lines, SHOWN_LINES, MESSAGE_BYTES));
  return { code: OWN_COMMAND_FAILED, message: `The step ${stepId} failed. ${oneLine(why)}${said === '' ? '' : ` Its last lines: “${said}”.`} Run sf retry to run its command again.` };
}

// Pause can arrive just after a command ended. The step was cut off then, so its code says nothing.
export const cutOff = (outcome: OwnStepOutcome): OwnStepOutcome => (typeof outcome.command?.exitCode !== 'number' ? outcome : {
  ok: false, message: CUT_OFF, command: { exitCode: null, lines: outcome.command.lines }, model: null, startedAt: outcome.startedAt, endedAt: outcome.endedAt,
});

export const commandUnknown = (stepId: string, why = CUT_OFF, ran = true): { code: string; message: string } => ({
  code: OWN_COMMAND_UNKNOWN,
  message: `The step ${stepId} has no result. ${oneLine(why)} ${ran ? 'What its command did is not known. Check that first, because sf retry runs it again.' : 'Check that first, because sf retry runs its command.'}`,
});

const commandUnstarted = (stepId: string, why: string, redactor: Redactor): { code: string; message: string } => ({
  code: OWN_COMMAND_FAILED, message: redactor.text(`The step ${stepId} did not start. ${why} Run sf retry to look again, or sf restart to begin with the first step.`),
});

export const atCommandStop =({ error }: Pick<Job, 'error'>): boolean => error?.code === OWN_COMMAND_FAILED || error?.code === OWN_COMMAND_UNKNOWN;

// Names the stop of a command by its code, its visit and its launch, so a Retry can say which it is for.
export const commandStop = ({ error }: Pick<Job, 'error'>, { position: { attempt }, attempts }: Pick<WorkflowCheckpointV1, 'position' | 'attempts'>): string =>
  [error?.code, attempt, attempts[attempt ?? '']?.own_launch?.session].join(' ');

// The factory retries a stop of its own by itself, and that must not run a command again: such a
// Retry only follows or publishes what is saved. After the two stops of a command the user asks.
// A Retry can wait while an earlier one brings a new stop, which its sender has not seen.
export function mayRunAgain(job: Pick<Job, 'error'>, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, askedAt: string | undefined): boolean {
  if (stepHandler(workflow, checkpoint.position.stepId) !== OWN_COMMAND_HANDLER) {
    return true;
  }
  if (!atCommandStop(job)) {
    return false;
  }
  if (askedAt !== commandStop(job, checkpoint)) {
    throw new FactoryError('invalid_state', 'The job has stopped anew since this Retry was asked for, so its command did not run again. Read the stop, then ask again.');
  }
  return true;
}

// The factory asks for its own Retry at another stop. The stop of a command can come before that
// request does, and it waits for a person.
export const factoryRetryRefused = (): FactoryError =>
  new FactoryError('invalid_state', 'The factory does not run a command again by itself. The job has stopped at a command since, and only a person asks for that Retry.');

// Call under the runner lock before a command starts. A job that names a decision has entered its
// workflow, so it does not enter it again when its checkpoint is lost, which could repeat a command.
export async function nameEntry({ store }: Pick<WorkflowPorts, 'store'>, { workspace, ticket }: Job, { decisions: { last } }: WorkflowCheckpointV1): Promise<void> {
  const job = await store.job(workspace, ticket);
  if (job.workflow_decision === undefined) {
    await store.jobs.write({ ...job, workflow_decision: last?.id ?? 'start' });
  }
}

// The words of a session's stop, for the reasons that the command sandbox names its own way.
function refusedStop(reason: CommandRefusalReason | undefined): { code: string; message: string } {
  const shown = reason === 'unsupported_host' || reason === 'bwrap_missing' || reason === 'scratch_unsafe' ? reason
    : reason === 'startup_failed' || reason === 'deadline_before_start' ? 'startup_failed' : 'mount_unsafe';
  return { code: SANDBOX_UNAVAILABLE, message: sandboxStopMessage(shown) };
}

type Failed = Pick<Extract<OwnStepOutcome, { ok: false }>, 'message' | 'command' | 'timedOut'>;

export async function runOwnCommand(ports: WorkflowPorts & { settings: SettingsPort }, job: Job, step: Step, shell: string, signal: AbortSignal, left: readonly StepLeft[] = []): Promise<OwnStepEnd> {
  const { settings } = ports;
  const redactor = await reviewRedactor(settings, job);
  const guard = await commandGuardFor(ports, job, OWN_COMMAND_HANDLER);
  if (guard === undefined || job.worktree === null) {
    throw new Error('The job has no worktree.');
  }
  const timeoutMs = commandLimit(step);
  const startedAt = now();
  let ran = false;
  const ended = (outcome: OwnStepOutcome): OwnStepEnd => ({ outcome, ran, limit: undefined, settings: { reviewModel: undefined }, redactor });
  const failed = (failure: Failed): OwnStepEnd => ended({ ok: false, ...failure, model: null, startedAt, endedAt: now() });
  // Keeps the end of the output as for the evidence of a test run: nothing shows of a line or a
  // private key that began before it.
  const tail = new OutputTail();
  const run: TestRun = { command: shell, cwd: job.worktree, hidden: [], timeoutMs, signal, extraEnv: { [STEP_RESULTS_ENV]: stepResultsText(left) }, onOutput: (chunk) => tail.push(chunk), onFd3: () => void (ran = true) };
  const denials = await denialScope(settings, job, job.worktree).then(pathDenials).catch((error: unknown) => void console.error(error));
  const paths = step.files ?? [];
  let outputs: Awaited<ReturnType<typeof collectOwnFiles>> | undefined;
  const scratch = {
    stage: async (folder: string) => stageOwnFiles(folder, ports.store.jobs.dir(job.workspace, job.ticket), earlierFileSources(left), paths),
    succeeded: async (folder: string) => {
      if (paths.length > 0) outputs = await collectOwnFiles(folder, paths);
    },
  };
  let result;
  try {
    result = denials === undefined ? await guard.refuse(run) : await guard.run({ ...run, hidden: denials.sandbox.denyRead }, true, scratch);
  } catch (error) {
    if (!(error instanceof OwnFileInputError)) throw error;
    const refused = commandUnstarted(step.id, error.message, redactor);
    return { ...failed({ message: refused.message }), refused };
  }
  const lines = lastLines(logText(tail, redactor)?.text ?? WITHHELD, SHOWN_LINES, MAX_SUMMARY_CHARS);
  if (result.aborted) {
    return { ...failed({ message: CUT_OFF, command: { exitCode: null, lines } }), changed: result.changed !== undefined };
  }
  const { stop_code: stop, exit_code: exitCode, timed_out: timedOut } = result.record;
  if (stop === 'sandbox_unavailable') {
    const refused = refusedStop(guard.refusal?.reason);
    return { ...failed({ message: refused.message }), refused };
  }
  // An exit code beside such a change proves nothing.
  if (stop === 'sandbox_integrity_changed') {
    return { ...failed({ message: `A file that the sandbox protects changed ${ran ? 'while its command ran' : 'before its command started'}.`, command: { exitCode: null, lines } }), changed: true };
  }
  const command = { exitCode: bySignal(exitCode) ? null : exitCode, lines };
  if (exitCode === 0) {
    if (outputs !== undefined && 'error' in outputs) {
      return failed({ message: redactor.text(outputs.error), command });
    }
    return { ...ended({ ok: true, output: { summary: lines, comments: [] }, command, costUsd: null, model: null, startedAt, endedAt: now() }), collected: outputs?.files };
  }
  if (timedOut) {
    return failed({ message: `It reached its time limit of ${minutes(timeoutMs)}.`, command, timedOut });
  }
  return failed({ message: exitCode === null ? 'It ended without an exit code.' : `It ended with exit code ${exitCode}${bySignal(exitCode) ? ', as a killed command does' : ''}.`, command });
}
