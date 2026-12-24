// What a workspace's own step leaves behind: a Claude session that reads the job's change by a skill
// and changes nothing. Its answer has the last review's form (LastReviewOutput): a summary and
// comments of the kinds change, question and follow-up. From it come the step's unified result (kind
// skill, src/review-results.ts, with the step's id), its own_step event, what the Stream shows of that
// event (src/job-stream.ts), and the message of the stop when the step fails. Pure but for the read of
// the results it is given; the writer is recordOwnStep (src/execution/review-result-hooks.ts).
import type { EventRecord } from './job-events.js';
import { type LastReviewOutput, lastReviewComments } from './last-review.js';
import type { StructuredOutcome } from './review.js';
import type { ResultAttemptRef } from './review-result-store.js';
import { commentFindings, type ResultFinding, type ResultMetrics, type ReviewFailureReason, type ReviewResult, safeText, type Scrub, skillResult } from './review-results.js';

// How an own step's session ended; timedOut: its time limit ended it.
export type OwnStepOutcome = StructuredOutcome<LastReviewOutput> & { timedOut?: boolean };

// The result of a session of the own step stepId: every comment lastReviewComments keeps, the step's
// id as its source. fix: the step's changes go to a Fix, so each comment of the kind change is a major
// finding and the status is findings when there is one; every other comment is advice, and without a
// major one the status is pass. Fail with no findings without an output (an error, a timeout), and
// with reason (a session cancelled once launched) whatever its output.
export function ownStepResult(iteration: number, stepId: string, output: LastReviewOutput | undefined, fix: boolean, metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: Extract<ReviewFailureReason, 'cancelled'>): ReviewResult {
  if (output === undefined || reason !== undefined) {
    return skillResult(iteration, stepId, { status: 'fail', reason: reason ?? null, findings: [] }, metrics, attempt);
  }
  const findings = commentFindings(output, stepId, scrub, (kind) => (fix && kind === 'change' ? 'major' : 'advice'));
  return skillResult(iteration, stepId, { status: findings.some((finding) => finding.severity === 'major') ? 'findings' : 'pass', reason: null, findings }, metrics, attempt);
}

type OwnStepEvent = Extract<EventRecord, { type: 'own_step' }>;

// The own_step event's fields of a session that ended (the caller adds its time and iteration,
// left_out when comments were left out, and ignored when the job had moved on): ref, the result recordOwnStep published (undefined: a gap); the
// comments kept and, with fix, how many of them ask for a change; the summary, redacted and cut as
// lastReviewComments cuts it, or the redacted error.
export function ownStepEvent(stepId: string, outcome: OwnStepOutcome, fix: boolean, ref: ResultAttemptRef | undefined, scrub: Scrub): Pick<OwnStepEvent, 'type' | 'step' | 'attempt' | 'summary' | 'comments' | 'to_fix' | 'error' | 'timed_out'> {
  const base = { type: 'own_step' as const, step: stepId, attempt: ref?.id ?? null };
  if (!outcome.ok) {
    return { ...base, summary: '', comments: 0, to_fix: 0, error: safeText(outcome.message, scrub), ...(outcome.timedOut === true ? { timed_out: true as const } : {}) };
  }
  const { summary, comments } = lastReviewComments({ ...outcome.output, summary: safeText(outcome.output.summary, scrub) });
  return { ...base, summary, comments: comments.length, to_fix: fix ? comments.filter((comment) => comment.kind === 'change').length : 0 };
}

// What the Stream shows of an own_step event: the step's id, its summary and counts, or its error;
// findings: the comments of the result the event names, [] when that result is not there.
export interface OwnStepShown {
  step: string;
  summary: string;
  comments: number;
  to_fix: number;
  error: string | null;
  findings: ResultFinding[];
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

// The event's record as the Stream shows it. results: the results of the iteration it read, asked for
// only when it names one; the one it names has its attempt, its step's id and that iteration.
export async function ownStepShown(record: Record<string, unknown>, iteration: number, results: () => Promise<readonly ReviewResult[]>): Promise<OwnStepShown> {
  const error = typeof record.error === 'string' ? record.error : null;
  const named = typeof record.attempt === 'string' && error === null
    ? (await results()).find((result) => result.step === 'skill' && result.step_id === record.step && result.iteration === iteration && result.attempt === record.attempt) : undefined;
  return { step: text(record.step), summary: text(record.summary), comments: count(record.comments), to_fix: count(record.to_fix), error, findings: named?.findings ?? [] };
}

// The message of the stop (review_failed) of a job whose own step stepId failed: why, on one line, and
// what to do. The page tells the stop by the first words (web/stop-words.ts's OWN_STEP_STOP).
export const ownStepFailed = (stepId: string, error: string): string =>
  `The step ${stepId} failed: ${error.replace(/\s+/gu, ' ').trim()}\nRetry review runs it again. A message goes to the Implementer, and the reviews follow without the step.`;
