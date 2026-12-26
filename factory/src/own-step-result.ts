// An own step uses the last review's answer format for its result and Stream event.
import type { EventRecord } from './job-events.js';
import { type LastReviewOutput, lastReviewComments } from './last-review.js';
import type { StructuredOutcome } from './review.js';
import type { ResultAttemptRef } from './review-result-store.js';
import { commentFindings, type ResultFinding, type ResultMetrics, type ReviewFailureReason, type ReviewResult, safeText, type Scrub, skillResult } from './review-results.js';

export type OwnStepOutcome = StructuredOutcome<LastReviewOutput> & { timedOut?: boolean };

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
export function ownStepEvent(stepId: string, outcome: OwnStepOutcome, fix: boolean, ref: ResultAttemptRef | undefined, scrub: Scrub): Pick<OwnStepEvent, 'type' | 'step' | 'attempt' | 'summary' | 'comments' | 'to_fix' | 'error' | 'timed_out'> {
  const base = { type: 'own_step' as const, step: stepId, attempt: ref?.id ?? null };
  if (!outcome.ok) {
    return { ...base, summary: '', comments: 0, to_fix: 0, error: safeText(outcome.message, scrub), ...(outcome.timedOut === true ? { timed_out: true as const } : {}) };
  }
  const { summary, comments } = lastReviewComments({ ...outcome.output, summary: safeText(outcome.output.summary, scrub) });
  return { ...base, summary, comments: comments.length, to_fix: fix ? comments.filter((comment) => comment.kind === 'change').length : 0 };
}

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

export async function ownStepShown(record: Record<string, unknown>, iteration: number, results: () => Promise<readonly ReviewResult[]>): Promise<OwnStepShown> {
  const error = typeof record.error === 'string' ? record.error : null;
  const named = typeof record.attempt === 'string' && error === null
    ? (await results()).find((result) => result.step === 'skill' && result.step_id === record.step && result.iteration === iteration && result.attempt === record.attempt) : undefined;
  return { step: text(record.step), summary: text(record.summary), comments: count(record.comments), to_fix: count(record.to_fix), error, findings: named?.findings ?? [] };
}

// Keep the prefix in sync with OWN_STEP_STOP in web/stop-words.ts.
export const ownStepFailed = (stepId: string, error: string): string =>
  `The step ${stepId} failed: ${error.replace(/\s+/gu, ' ').trim()}\nRetry review runs it again. A message goes to the Implementer, and the reviews follow without the step.`;
