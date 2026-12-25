// The exact inputs of a review round as the classic execution captured them
// (execution/review-round.ts: iterations/NNN/review-round-<group_attempt>.json), and their reading as
// the workflow's review_round group (factory/workflows/classic.yaml: a parallel group, join
// all_pass, children claude_review then codex_gate) for the parallel join of src/workflow-parallel.ts.
// Pure: the classic routing applies the round's verdict; this only says what the group's join would
// be given, for a comparison made elsewhere.
//
// A child the round did not plan (disabled by the configuration, or skipped by the iteration's gate
// level) is left out of the plan. A child held by the gate budget, or one whose attempt the round
// could not name or read (a gap), or whose given sidecar is not that attempt's, withholds the join's
// inputs: there is no settled result for it. Each planned child's result is its attempt's, with the
// findings the round kept (the reviewer's items and the factory's own, without those its delta
// round or an accepted risk dropped) and its effective status: a failed attempt stays fail;
// otherwise blocker or major findings give findings, and a clean or nit-only verdict pass.
import type { Decision, LedgerStatus } from './ledger.js';
import type { ResultAttemptRef, ReviewerStep } from './review-result-store.js';
import type { ResultFinding, ResultMetrics, ResultStatus, ReviewResult } from './review-results.js';
import type { GatePlace, ReviewLimits, RoundOutcome } from './round.js';
import type { LimitProvider } from './usage-limit.js';
import type { WorkflowResult } from './workflow-evaluator.js';
import type { ChildAttempts, ParallelCompletion, ParallelPlan } from './workflow-parallel.js';

// The classic template's review round: its group's ID and its children in declaration order.
export const REVIEW_ROUND_GROUP = 'review_round';
export const REVIEW_ROUND_CHILDREN: readonly ReviewerStep[] = ['claude_review', 'codex_gate'];

// Whether a child took part in the round: eligible (it ran, or its stored verdict counts), disabled
// (the Claude review off for the job, or the gate off in the configuration), skipped (the gate not
// run at the iteration's gate level) or budget_held (the gate held by the gate budget before launch).
export type RoundEligibility = 'eligible' | 'disabled' | 'skipped' | 'budget_held';

// A finding the round dropped, and why: outside its delta round's delta, or reopening an accepted risk.
export interface RoundDropped {
  finding: ResultFinding;
  reason: 'delta' | 'accepted_risk';
}

// A child of the round. origin: fresh (it ran in this round) or stored (a verdict of an earlier run
// on the iteration counts); null when not eligible. result_attempt and status: its attempt's
// reference and stored ReviewResult.status, only once that attempt was read back and validated;
// gap: why not, for an eligible child (missing_attempt: none named; unreadable_attempt: the named
// one could not be read or validated).
export interface RoundChildV1 {
  eligibility: RoundEligibility;
  origin: 'fresh' | 'stored' | null;
  result_attempt: ResultAttemptRef | null;
  status: ResultStatus | null;
  gap: 'missing_attempt' | 'unreadable_attempt' | null;
  findings: ResultFinding[];
  dropped: RoundDropped[];
}

// A ledger entry as the round reads it: no Implementer's note, evidence or settlement note.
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

// The limits the round was judged under, the numbers applied in it: the job's own when its workflow
// claim froze them, else the settings. gate_tokens: the job's gate tokens since gate_budget_from;
// changed_lines: those the gate budget was built from (null: unknown); gate_max_tokens: the tokens of
// one block, for every job, from which gateBudget (src/round.ts) derives the ordinary ceiling with
// changed_lines; the block's size is that of the snapshot's gate_token_budget when frozen_limits
// names it, else GATE_BUDGET_LINES (src/workflow-schema.ts); gate_max_rounds and max_iterations: the
// limits of the gate's and the job's rounds without progress, both null for an important job, whose
// token ceiling is then unlimited too. provider_limit: the resolved limit of a park, else null.
// frozen_limits: those of the three limits whose number the round took from the claim; absent when all
// came from the settings (a run that could not be read as the round started among them).
export interface RoundPolicyV1 {
  gate_fixes: number;
  gate_stalled: number;
  stalled_fixes: number;
  gate_budget_from: number;
  least_open: number | null;
  gate_tokens: number;
  changed_lines: number | null;
  gate_max_tokens: number;
  gate_max_rounds: number | null;
  max_iterations: number | null;
  provider_limit: { provider: LimitProvider; resets_at: string } | null;
  frozen_limits?: Array<keyof ReviewLimits>;
}

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

// Whether a capture's policy, read back unvalidated, proves that its round took this limit from the
// claim (frozen_limits), and holds what a stop at the limit is counted by: gate_stalled for
// stalled_gate_rounds; gate_tokens, changed_lines and gate_max_rounds for gate_token_budget, the last
// two a count or null; none for stalled_review_rounds, whose count is the job's own.
export function provesLimit(policy: unknown, name: keyof ReviewLimits): boolean {
  const read = (policy ?? {}) as { [Key in keyof RoundPolicyV1]?: unknown };
  if (!Array.isArray(read.frozen_limits) || !read.frozen_limits.includes(name)) {
    return false;
  }
  return name === 'stalled_gate_rounds' ? isCount(read.gate_stalled)
    : name === 'stalled_review_rounds' || (isCount(read.gate_tokens) && [read.changed_lines, read.gate_max_rounds].every((value) => value === null || isCount(value)));
}

// What the classic routing decided (RoundOutcome's kind), with a stop's code and a park's step.
export interface RoundClassicV1 {
  kind: RoundOutcome['kind'];
  code: string | null;
  step: 'review' | 'gate' | null;
}

// One review round's capture, as iterations/NNN/review-round-<group_attempt>.json holds it: the job
// and iteration it judged, when, the gate's place, each reviewer, the limits, the ledger and the
// classic decision.
export interface ReviewRoundInputV1 {
  schema_version: 1;
  job_created_at: string;
  iteration: number;
  // UTC ISO time of the capture.
  captured_at: string;
  // The id of the capture (attemptId of captured_at), the one its file name carries.
  group_attempt: string;
  place: GatePlace;
  children: Record<ReviewerStep, RoundChildV1>;
  policy: RoundPolicyV1;
  // The ledger as the round found it, and as its outcome would leave it (null when it leaves none).
  ledger: { before: RoundLedgerEntryV1[]; proposed: RoundLedgerEntryV1[] | null };
  classic: RoundClassicV1;
}

// The measurements of the sidecars read, by step and then attempt: what the attempts used, apart
// from the classic gate tokens, so one attempt is counted once.
export type ReviewMeasurements = Readonly<Record<string, Readonly<Record<string, ResultMetrics>>>>;

// The parallel join's inputs, or why they are withheld (a gap, or a gate held by its budget, of childId).
export type ReviewParallelInput =
  | { kind: 'join'; plan: ParallelPlan; childAttempts: ChildAttempts; completions: ParallelCompletion[]; measurements: ReviewMeasurements }
  | { kind: 'withheld'; reason: 'gap' | 'budget_held'; childId: ReviewerStep; measurements: ReviewMeasurements };

const blocking = (finding: ResultFinding): boolean => finding.severity === 'blocker' || finding.severity === 'major';

// A child's effective status: a failed attempt stays fail; else blocker or major findings, or pass.
function effectiveStatus(status: ResultStatus, findings: readonly ResultFinding[]): ResultStatus {
  return status === 'fail' ? 'fail' : findings.some(blocking) ? 'findings' : 'pass';
}

// The round's review_round group as the parallel join takes it (the file's header); attempts: the
// sidecars read, keyed by child ID. A sidecar counts when it is the attempt the round names: the
// same step, iteration, attempt id and status.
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
