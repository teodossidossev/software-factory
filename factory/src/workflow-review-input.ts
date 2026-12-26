// Read the inputs for a review join from a round capture and its cited attempts.
// This projection supplies the findings the round kept without applying its recorded outcome.
import type { Decision, LedgerStatus } from './ledger.js';
import type { ResultAttemptRef, ReviewerStep } from './review-result-store.js';
import type { ResultFinding, ResultMetrics, ResultStatus, ReviewResult } from './review-results.js';
import type { GatePlace, ReviewLimits, RoundOutcome } from './round.js';
import type { LimitProvider } from './usage-limit.js';
import type { WorkflowResult } from './workflow-evaluator.js';
import type { ChildAttempts, ParallelCompletion, ParallelPlan } from './workflow-parallel.js';

// The review_round group in classic.yaml, with its children in declaration order.
export const REVIEW_ROUND_GROUP = 'review_round';
export const REVIEW_ROUND_CHILDREN: readonly ReviewerStep[] = ['claude_review', 'codex_gate'];

// Eligible includes a reused verdict. Skipped means the iteration's gate level omitted the gate.
// Budget held means the gate budget stopped it before launch.
export type RoundEligibility = 'eligible' | 'disabled' | 'skipped' | 'budget_held';

export interface RoundDropped {
  finding: ResultFinding;
  reason: 'delta' | 'accepted_risk';
}

// Stored origin means a verdict from the same iteration was reused. Attempt and status are
// filled only after the referenced result is verified.
export interface RoundChildV1 {
  eligibility: RoundEligibility;
  origin: 'fresh' | 'stored' | null; // Null if neither source is known.
  result_attempt: ResultAttemptRef | null;
  status: ResultStatus | null;
  // missing_attempt means no reference. unreadable_attempt means the cited result did not verify.
  gap: 'missing_attempt' | 'unreadable_attempt' | null;
  findings: ResultFinding[];
  dropped: RoundDropped[];
}

// Omit the Implementer's notes, evidence and settlement notes from the capture.
export interface RoundLedgerEntryV1 {
  id: string;
  finding: ResultFinding;
  status: LedgerStatus;
  reopened: number;
  asked: number;
  caused_by: string;
  settlement: { decision: Decision; at: string } | null;
  fixed_by_clean: number | null;
}

// The round records the limits it applied. An important job has no round or gate token ceiling.
// gate_max_tokens is tokens per block. The block size is frozen with gate_token_budget when
// listed in frozen_limits and otherwise comes from GATE_BUDGET_LINES.
export interface RoundPolicyV1 {
  gate_fixes: number;
  gate_stalled: number;
  stalled_fixes: number;
  gate_budget_from: number;
  least_open: number | null;
  gate_tokens: number; // Tokens since gate_budget_from.
  changed_lines: number | null; // Null means unknown.
  gate_max_tokens: number;
  gate_max_rounds: number | null;
  max_iterations: number | null;
  // Null if the round recorded no provider limit for a park.
  provider_limit: { provider: LimitProvider; resets_at: string } | null;
  frozen_limits?: Array<keyof ReviewLimits>; // Absent if all limits came from settings.
}

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

// Check that the round used the frozen limit and saved the counts needed to check the stop.
// The count for stalled_review_rounds comes from the job record.
export function provesLimit(policy: unknown, name: keyof ReviewLimits): boolean {
  const read = (policy ?? {}) as { [Key in keyof RoundPolicyV1]?: unknown };
  if (!Array.isArray(read.frozen_limits) || !read.frozen_limits.includes(name)) {
    return false;
  }
  return name === 'stalled_gate_rounds' ? isCount(read.gate_stalled)
    : name === 'stalled_review_rounds' || (isCount(read.gate_tokens) && [read.changed_lines, read.gate_max_rounds].every((value) => value === null || isCount(value)));
}

// The recorded round outcome. The JSON field name is classic.
export interface RoundClassicV1 {
  kind: RoundOutcome['kind'];
  code: string | null;
  step: 'review' | 'gate' | null;
}

// Stored at iterations/NNN/review-round-<group_attempt>.json.
export interface ReviewRoundInputV1 {
  schema_version: 1;
  job_created_at: string;
  iteration: number;
  captured_at: string; // ISO timestamp in UTC.
  group_attempt: string;
  place: GatePlace;
  children: Record<ReviewerStep, RoundChildV1>;
  policy: RoundPolicyV1;
  // Null proposed means the outcome supplies no ledger update.
  ledger: { before: RoundLedgerEntryV1[]; proposed: RoundLedgerEntryV1[] | null };
  classic: RoundClassicV1;
}

// Keep sidecar metrics by step and attempt so a reused attempt counts once.
export type ReviewMeasurements = Readonly<Record<string, Readonly<Record<string, ResultMetrics>>>>;

export type ReviewParallelInput =
  | { kind: 'join'; plan: ParallelPlan; childAttempts: ChildAttempts; completions: ParallelCompletion[]; measurements: ReviewMeasurements }
  | { kind: 'withheld'; reason: 'gap' | 'budget_held'; childId: ReviewerStep; measurements: ReviewMeasurements };

const blocking = (finding: ResultFinding): boolean => finding.severity === 'blocker' || finding.severity === 'major';

function effectiveStatus(status: ResultStatus, findings: readonly ResultFinding[]): ResultStatus {
  return status === 'fail' ? 'fail' : findings.some(blocking) ? 'findings' : 'pass';
}

// Require the cited sidecar for each eligible child. A failed reviewer attempt stays failed
// regardless of its kept findings. A gap or budget hold withholds the join but preserves metrics.
export function reviewParallelInput(round: ReviewRoundInputV1, attempts: Readonly<Partial<Record<string, ReviewResult>>>): ReviewParallelInput {
  const measurements: Record<string, Record<string, ResultMetrics>> = {};
  const childIds: string[] = [];
  const childAttempts: Record<string, string> = {};
  const completions: ParallelCompletion[] = [];
  let withheld: { reason: 'gap' | 'budget_held'; childId: ReviewerStep } | undefined;
  for (const childId of REVIEW_ROUND_CHILDREN) {
    const child = round.children[childId];
    if (child.eligibility === 'disabled' || child.eligibility === 'skipped') {
      continue;
    }
    if (child.eligibility === 'budget_held') {
      withheld ??= { reason: 'budget_held', childId };
      continue;
    }
    const sidecar = Object.hasOwn(attempts, childId) ? attempts[childId] : undefined;
    const ref = child.result_attempt;
    if (child.gap !== null || ref === null || child.status === null || sidecar === undefined
      || sidecar.step !== childId || sidecar.iteration !== round.iteration || sidecar.attempt !== ref.id || sidecar.status !== child.status) {
      withheld ??= { reason: 'gap', childId };
      continue;
    }
    (measurements[childId] ??= {})[sidecar.attempt] = structuredClone(sidecar.metrics);
    childIds.push(childId);
    childAttempts[childId] = ref.id;
    const result: WorkflowResult = { stepId: childId, attempt: ref.id, status: effectiveStatus(child.status, child.findings), findings: child.findings.map((finding) => ({ ...finding })) };
    completions.push({ groupAttempt: round.group_attempt, result, descendantResults: [] });
  }
  if (withheld !== undefined) {
    return { kind: 'withheld', ...withheld, measurements };
  }
  return { kind: 'join', plan: { groupId: REVIEW_ROUND_GROUP, groupAttempt: round.group_attempt, childIds }, childAttempts, completions, measurements };
}
