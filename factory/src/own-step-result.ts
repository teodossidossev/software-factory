// An own step uses the last review's answer format for its result and Stream event.
import type { EventRecord } from './job-events.js';
import { type LastReviewOutput, lastReviewComments } from './last-review.js';
import { type OwnFileName, readOwnFileNames } from './own-files.js';
import type { StructuredOutcome } from './review.js';
import { readOwnStepResult, type ResultAttemptRef } from './review-result-store.js';
import { commentFindings, isChangeCount, type ResultFinding, type ResultMetrics, type ReviewFailureReason, type ReviewResult, safeText, type Scrub, skillResult } from './review-results.js';

// What the command of an own step left. A null exit code means it ended without one, so what it
// did is not known. The lines are the redacted end of its output.
export interface OwnCommandEnd { exitCode: number | null; lines: string }

// What a person answered at a step. The text is redacted.
export interface OwnAnswer { yes: boolean; text: string }

export type OwnStepOutcome = StructuredOutcome<LastReviewOutput> & { timedOut?: boolean } & ({ command?: OwnCommandEnd; answer?: undefined } | { command?: undefined; answer?: OwnAnswer });

// A command's last lines and a person's words come ready, also after a failure.
export const leftText = (outcome: OwnStepOutcome, scrub: Scrub): string => outcome.command?.lines ?? outcome.answer?.text ?? (outcome.ok ? safeText(outcome.output.summary, scrub) : '');
// The field that the saved result and the event have only for a command or an answer.
export const endField = ({ command, answer }: OwnStepOutcome): { exit_code?: number | null; answer?: 'yes' | 'no' } => ({
  ...(command === undefined ? {} : { exit_code: command.exitCode }), ...(answer === undefined ? {} : { answer: answer.yes ? 'yes' : 'no' }),
});

// Only change comments with fix enabled can send the job to Fix. Other comments are advice.
export function ownStepResult(iteration: number, stepId: string, output: LastReviewOutput | undefined, fix: boolean, metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: Extract<ReviewFailureReason, 'cancelled'>): ReviewResult {
  if (output === undefined || reason !== undefined) {
    return skillResult(iteration, stepId, { status: 'fail', reason: reason ?? null, findings: [] }, metrics, attempt);
  }
  const findings = commentFindings(output, stepId, scrub, (kind) => (fix && kind === 'change' ? 'major' : 'advice'));
  return skillResult(iteration, stepId, { status: findings.some((finding) => finding.severity === 'major') ? 'findings' : 'pass', reason: null, findings }, metrics, attempt);
}

type OwnStepEvent = Extract<EventRecord, { type: 'own_step' }>;

// If ref is absent, the event has no published result to show in the Stream.
export function ownStepEvent(stepId: string, outcome: OwnStepOutcome, fix: boolean, ref: ResultAttemptRef | undefined, scrub: Scrub): Pick<OwnStepEvent, 'type' | 'step' | 'attempt' | 'summary' | 'comments' | 'to_fix' | 'exit_code' | 'answer' | 'error' | 'timed_out'> {
  const base = { type: 'own_step' as const, step: stepId, attempt: ref?.id ?? null, ...endField(outcome) };
  if (!outcome.ok) {
    // A command's error says that it reached its time limit.
    return { ...base, summary: leftText(outcome, scrub), comments: 0, to_fix: 0, error: safeText(outcome.message, scrub), ...(outcome.timedOut === true && outcome.command === undefined ? { timed_out: true as const } : {}) };
  }
  const { summary, comments } = lastReviewComments({ ...outcome.output, summary: leftText(outcome, scrub) });
  return { ...base, summary, comments: comments.length, to_fix: fix ? comments.filter((comment) => comment.kind === 'change').length : 0 };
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
  // Only on a command that left files, in the order in which its step names them.
  files?: OwnFileName[];
  // Only with files: the session that left them, by which the pages ask for one.
  attempt?: string;
  // Only where a person answered.
  answer?: 'yes' | 'no';
  error: string | null;
  findings: ResultFinding[];
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

// The comments are those of the result that the event names, and only while both say the same about a
// judgement: the same count, or none.
export async function ownStepShown(record: Record<string, unknown>, iteration: number, results: () => Promise<readonly ReviewResult[]>): Promise<OwnStepShown> {
  const error = typeof record.error === 'string' ? record.error : null;
  const changes = isChangeCount(record.changes_requested) ? record.changes_requested : undefined;
  const named = typeof record.attempt === 'string' && (error === null || changes !== undefined)
    ? (await results()).find((result) => result.step === 'skill' && result.step_id === record.step && result.iteration === iteration
      && result.attempt === record.attempt && result.own?.changes_requested === changes) : undefined;
  const files = typeof record.attempt === 'string' && error === null && record.exit_code === 0 ? readOwnFileNames(record.files) : [];
  return {
    step: text(record.step), summary: text(record.summary), comments: count(record.comments), to_fix: count(record.to_fix), ...(files.length === 0 ? {} : { files, attempt: String(record.attempt) }),
    ...(changes === undefined ? {} : { changes_requested: changes }),
    ...(record.exit_code === undefined ? {} : { exit_code: typeof record.exit_code === 'number' ? record.exit_code : null }),
    ...(record.answer === 'yes' || record.answer === 'no' ? { answer: record.answer } : {}), error, findings: named?.findings ?? [],
  };
}

// Keep these words in sync with ownJudgementWords in web/review-results.ts.
export const judgementWords = (changes: number): string => `asks for ${changes} ${changes === 1 ? 'change' : 'changes'}`;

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

// Keep the prefix in sync with OWN_STEP_STOP in web/stop-words.ts.
export const ownStepFailed = (stepId: string, error: string): string =>
  `The step ${stepId} failed: ${error.replace(/\s+/gu, ' ').trim()}\nRetry review runs it again. A message goes to the Implementer, and the reviews follow without the step.`;
