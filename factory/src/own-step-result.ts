// An own step uses the last review's answer format for its result and Stream event.
import { FactoryError } from './errors.js';
import type { EventRecord } from './job-events.js';
import type { GateTokens, Job } from './jobs.js';
import { type LastReviewOutput, lastReviewComments } from './last-review.js';
import { type OwnFileName, readOwnFileNames } from './own-files.js';
import type { StructuredOutcome } from './review.js';
import { readOwnStepResult, type ResultAttemptRef } from './review-result-store.js';
import { commentFindings, isChangeCount, type ResultFinding, type ResultMetrics, type ReviewFailureReason, type ReviewResult, safeText, type Scrub, skillResult } from './review-results.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import type { Step } from './workflow-schema.js';

// What the command of an own step left. A null exit code means it ended without one, so what it
// did is not known. The lines are the redacted end of its output.
export interface OwnCommandEnd { exitCode: number | null; lines: string }

// What a person answered at a step. The text is redacted.
export interface OwnAnswer { yes: boolean; text: string }

// How Codex read a step. Null tokens are unknown. The model and the effort are those of its session, or
// null where nobody named them.
export interface CodexReading { tokens: GateTokens | null; model: string | null; effort: string | null }

// codex is there only when Codex is the step's reader, also when no session of it started. The usage
// of the outcome is Claude's and says nothing then.
export type OwnStepOutcome = StructuredOutcome<LastReviewOutput> & { timedOut?: boolean; codex?: CodexReading } & ({ command?: OwnCommandEnd; answer?: undefined } | { command?: undefined; answer?: OwnAnswer });

// A command's last lines and a person's words come ready, also after a failure.
export const leftText = (outcome: OwnStepOutcome, scrub: Scrub): string => outcome.command?.lines ?? outcome.answer?.text ?? (outcome.ok ? safeText(outcome.output.summary, scrub) : '');
// The field that the saved result and the event have only for a command or an answer.
export const endField = ({ command, answer }: OwnStepOutcome): { exit_code?: number | null; answer?: 'yes' | 'no' } => ({
  ...(command === undefined ? {} : { exit_code: command.exitCode }), ...(answer === undefined ? {} : { answer: answer.yes ? 'yes' : 'no' }),
});

export type OwnFindings = NonNullable<Step['findings']>;

// How many changes a judge asks for, also those beyond the comments that are kept. 0 is a pass.
export const changesRequested = (mode: OwnFindings, output: LastReviewOutput | undefined): number =>
  (mode === 'fail' ? output?.comments.filter(({ kind }) => kind === 'change').length ?? 0 : 0);
export const judgementError = (changes: number): string => `It ${judgementWords(changes)}.`;

// Only change comments with the mode fix can send the job to Fix. Other comments are advice, also
// those of a judge, whose changes fail the step.
export function ownStepResult(iteration: number, stepId: string, output: LastReviewOutput | undefined, mode: OwnFindings, metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: Extract<ReviewFailureReason, 'cancelled'>): ReviewResult {
  if (output === undefined || reason !== undefined) {
    return skillResult(iteration, stepId, { status: 'fail', reason: reason ?? null, findings: [] }, metrics, attempt);
  }
  const findings = commentFindings(output, stepId, scrub, (kind) => (mode === 'fix' && kind === 'change' ? 'major' : 'advice'));
  const status = changesRequested(mode, output) > 0 ? 'fail' : findings.some((finding) => finding.severity === 'major') ? 'findings' : 'pass';
  return skillResult(iteration, stepId, { status, reason: null, findings }, metrics, attempt);
}

type OwnStepEvent = Extract<EventRecord, { type: 'own_step' }>;

// What the event says of a reading by Codex. Unknown tokens are left out.
export const codexFields = (codex: Pick<CodexReading, 'tokens'> | undefined): Pick<OwnStepEvent, 'executor' | 'tokens'> =>
  (codex === undefined ? {} : { executor: 'codex', ...(codex.tokens === null ? {} : { tokens: codex.tokens }) });

// If ref is absent, the event has no published result to show in the Stream, and no judgement stands.
export function ownStepEvent(stepId: string, outcome: OwnStepOutcome, mode: OwnFindings, ref: ResultAttemptRef | undefined, scrub: Scrub): Pick<OwnStepEvent, 'type' | 'step' | 'attempt' | 'summary' | 'comments' | 'to_fix' | 'exit_code' | 'answer' | 'changes_requested' | 'error' | 'timed_out' | 'executor' | 'tokens'> {
  const base = { type: 'own_step' as const, step: stepId, attempt: ref?.id ?? null, ...endField(outcome), ...codexFields(outcome.codex) };
  if (!outcome.ok) {
    // A command's error says that it reached its time limit.
    return { ...base, summary: leftText(outcome, scrub), comments: 0, to_fix: 0, error: safeText(outcome.message, scrub), ...(outcome.timedOut === true && outcome.command === undefined ? { timed_out: true as const } : {}) };
  }
  const { summary, comments } = lastReviewComments({ ...outcome.output, summary: leftText(outcome, scrub) });
  const requested = ref === undefined ? 0 : changesRequested(mode, outcome.output);
  return {
    ...base, summary, comments: comments.length, to_fix: mode === 'fix' ? comments.filter((comment) => comment.kind === 'change').length : 0,
    ...(requested === 0 ? {} : { changes_requested: requested }),
  };
}

export interface OwnStepShown {
  step: string;
  summary: string;
  comments: number;
  to_fix: number;
  // Only on a judgement. The pages show it in place of the error.
  changes_requested?: number;
  // Only on a command. Null when it ended without an exit code.
  exit_code?: number | null;
  // Only on a command that left files, or on a session that passed or judged and did, in the order in
  // which the step names them.
  files?: OwnFileName[];
  // Only with files or with saved comments: the session that left them. The pages ask for a file by it,
  // and a link to the visit of a saved result finds the entry by it.
  attempt?: string;
  // Only where a person answered.
  answer?: 'yes' | 'no';
  // Only where Codex read. The tokens are left out when they are unknown.
  executor?: 'codex';
  tokens?: GateTokens;
  error: string | null;
  findings: ResultFinding[];
}

// The reader and the tokens that an event names. Tokens that are not three counts are unknown.
export function codexShown({ executor, tokens }: Record<string, unknown>): Pick<OwnStepShown, 'executor' | 'tokens'> {
  if (executor !== 'codex') {
    return {};
  }
  const { input, cached_input, output } = (tokens ?? {}) as Partial<Record<keyof GateTokens, unknown>>;
  const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  return { executor, ...(isCount(input) && isCount(cached_input) && isCount(output) && input + cached_input + output > 0 ? { tokens: { input, cached_input, output } } : {}) };
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

// The files that an own_step event shows, in the Stream and in sf watch: those of a session, also one
// that asks for changes, or of a command with exit code 0, when the event names an attempt and has no
// error.
export function ownEventFiles(record: Record<string, unknown>): OwnFileName[] {
  const session = record.exit_code === undefined && record.answer === undefined;
  return typeof record.attempt === 'string' && typeof record.error !== 'string' && (session || record.exit_code === 0) ? readOwnFileNames(record.files) : [];
}

// The comments are those of the result that the event names, and only while both say the same about a
// judgement: the same count, or none.
export async function ownStepShown(record: Record<string, unknown>, iteration: number, results: () => Promise<readonly ReviewResult[]>): Promise<OwnStepShown> {
  const error = typeof record.error === 'string' ? record.error : null;
  const changes = isChangeCount(record.changes_requested) ? record.changes_requested : undefined;
  const named = typeof record.attempt === 'string' && (error === null || changes !== undefined)
    ? (await results()).find((result) => result.step === 'skill' && result.step_id === record.step && result.iteration === iteration
      && result.attempt === record.attempt && result.own?.changes_requested === changes) : undefined;
  const files = ownEventFiles(record);
  const findings = named?.findings ?? [];
  return {
    step: text(record.step), summary: text(record.summary), comments: count(record.comments), to_fix: count(record.to_fix), ...(files.length === 0 ? {} : { files }),
    ...(files.length === 0 && findings.length === 0 ? {} : { attempt: String(record.attempt) }),
    ...(changes === undefined ? {} : { changes_requested: changes }),
    ...(record.exit_code === undefined ? {} : { exit_code: typeof record.exit_code === 'number' ? record.exit_code : null }),
    ...(record.answer === 'yes' || record.answer === 'no' ? { answer: record.answer } : {}), ...codexShown(record), error, findings,
  };
}

// Keep these words in sync with ownJudgementWords in web/review-results.ts.
export const judgementWords = (changes: number): string => `asks for ${changes} ${changes === 1 ? 'change' : 'changes'}`;

// The stop of a judgement that no edge leads on. A null count is one whose saved result and event are
// both gone. The comments stand in the result alone, so gone says that they cannot be read.
export const judgementStop = (stepId: string, changes: number | null, gone: boolean): string =>
  `The step ${stepId} ${changes === null ? 'asks for changes' : judgementWords(changes)}${gone ? ', but the comments cannot be read' : '. The comments are in Review results'}. Run sf retry to let it judge again.`;
export const isJudgementStop = (error: { code: string; message: string } | undefined): boolean =>
  error?.code === 'own_step_failed' && /^The step [a-z][a-z0-9_-]* asks for (?:[1-9]\d* )?changes?[.,]/u.test(error.message);

// The stop of a step with skills whose inputs could not be handed on, so its session never started.
// Only a person can say what became of them, so the factory makes no attempt of its own here.
export const ownStepUnstarted = (stepId: string, reason: string): string =>
  `The step ${stepId} did not start. ${reason} Run sf retry to look again, or sf restart to begin with the first step.`;
export const isUnstartedStop = (error: { code: string; message: string } | undefined): boolean =>
  error?.code === 'own_step_failed' && /^The step [a-z][a-z0-9_-]* did not start\. /u.test(error.message);

// Whether a job has stopped at a judgement, also where the stop has other words because its own could
// not be saved. The checkpoint tells it by the visit where the job stands, or else by the one whose
// decision stopped it.
export function atJudgement({ error }: Pick<Job, 'error'>, checkpoint: Pick<WorkflowCheckpointV1, 'position' | 'decisions' | 'attempts'> | undefined): boolean {
  const last = checkpoint?.decisions.last?.decision;
  const visit = checkpoint?.position.attempt ?? (last?.kind === 'needs_human' ? last.source.attempt : null);
  return isJudgementStop(error) || (error?.code === 'own_step_failed' && visit !== null && checkpoint?.attempts[visit]?.judged === true);
}

export const judgeRetryRefused = (): FactoryError =>
  new FactoryError('invalid_state', 'The factory does not let a step judge again by itself. The job has since stopped at a step that asks for changes, and only a person asks for that Retry.');

// The kept comments of the judgement that an event names, one line each. There are none when its
// saved result is gone or asks for another number of changes.
export async function judgementComments(jobDir: string, record: Record<string, unknown>): Promise<string[]> {
  const { step, iteration, attempt, changes_requested: changes } = record;
  if (typeof step !== 'string' || typeof iteration !== 'number' || typeof attempt !== 'string' || !isChangeCount(changes)) {
    return [];
  }
  const saved = await readOwnStepResult(jobDir, step, iteration, attempt);
  if (saved?.result.own?.changes_requested !== changes) {
    return [];
  }
  return saved.result.findings.map(({ path, line, text: said }) => {
    const comment = said.replace(/\s+/gu, ' ').trim();
    return path === null ? comment : `${path}${line === null ? '' : `:${line}`}: ${comment}`;
  });
}

// Keep both lines in sync with STEP_FAILED_END in web/stop-words.ts, and the beginning also with
// OWN_STEP_STOP there. In a row after Implement, asked says that a step before this one asked for a
// change, left that one behind it would run, and mixed that the row has a command or a question among
// its readers.
export const ownStepFailed = (stepId: string, error: string, { asked = false, left = false, mixed = false }: { asked?: boolean; left?: boolean; mixed?: boolean } = {}): string => {
  const others = mixed ? 'steps' : 'readers';
  return `The step ${stepId} failed: ${error.replace(/\s+/gu, ' ').trim()}\nRetry review runs it again. A message goes to the Implementer,${asked ? ` with what the ${others} before it asked for,` : ''} and the reviews follow without the step${left ? ` and the ${others} after it` : ''}.`;
};
