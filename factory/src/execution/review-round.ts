// Prepare review inputs and capture the same inputs used to decide the round.
// Read and validate reviewer results before citing them. Log evidence gaps so routing can proceed.
// Each capture is a mode-0600 file in the iteration directory.
// Save scrubbed findings. Omit prompts, patches, provider messages, notes and session handles.
import type { Config } from '../config.js';
import { type DecisionNote, gapLine, iterationPath } from '../decision-records.js';
import { changedLines } from '../gate-level.js';
import { type GateRecord, type Job, type JobStore, now, type ReviewRecord } from '../jobs.js';
import { entryItem, isFactoryProblem, type LedgerEntry, verdictTarget } from '../ledger.js';
import { Redactor } from '../redact.js';
import type { DeltaReads } from '../review-delta.js';
import { ownIterationDir, publishFresh, readReviewerResult, type ReviewerStep } from '../review-result-store.js';
import { itemFinding, type ResultFinding, type Scrub } from '../review-results.js';
import type { ReviewItem } from '../review.js';
import { type GateBudget, gateBudget, type GatePlace, type ReviewerEnd, type ReviewLimits, type RoundInput, type RoundOutcome, type SessionEnd } from '../round.js';
import { factoryTokens } from '../secrets.js';
import type { ReviewRoundInputV1, RoundChildV1, RoundClassicV1, RoundDropped, RoundEligibility, RoundLedgerEntryV1, RoundPolicyV1 } from '../workflow-review-input.js';
import { reviewLimits, type StepModelPorts } from './workflow-step-model.js';

export type ResolvedLimit = NonNullable<RoundPolicyV1['provider_limit']>;

export interface RoundDeps {
  readonly jobs: JobStore;
  readonly config: Config;
  withinDelta<R extends ReviewRecord | GateRecord>(job: Job, record: R | undefined): Promise<[R | undefined, ReviewItem[]]>;
  deltaReads(job: Job): DeltaReads;
  unaccepted(job: Job, accepted: string[]): Promise<ReviewItem[]>;
  log?: (line: string) => void;
}

export interface PreparedRound {
  input: RoundInput;
  stored: ReviewRecord | undefined;
  storedGate: GateRecord | undefined;
  outside: { claude: ReviewItem[]; gate: ReviewItem[] };
  ends: { claude?: SessionEnd; gate?: SessionEnd };
  budget: GateBudget;
}

// Freeze the limits at round start. A truncated Patch can undercount changed lines.
// An unreadable meta.json leaves the budget at one block unless the job is important.
export async function roundBudget(ports: StepModelPorts, job: Job): Promise<GateBudget> {
  let lines: number | undefined;
  try {
    const meta = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration);
    const sum = Array.isArray(meta.files) ? changedLines(meta.files) : undefined;
    lines = sum !== undefined && Number.isFinite(sum) ? sum : undefined;
  } catch (error) {
    console.error(error);
  }
  const limits = await reviewLimits(ports, job);
  const { tokens_per_block: tokens, changed_lines_per_block: block } = limits.gate_token_budget.value;
  return { budget: job.important === true ? Infinity : gateBudget(tokens, lines, block), lines, limits };
}

// Call under the lock so the records stay current through the decision.
export async function prepareRound(deps: RoundDeps, job: Job, place: GatePlace, ends: { claude?: SessionEnd; gate?: SessionEnd }, budget: GateBudget): Promise<PreparedRound> {
  const { workspace, ticket, iteration } = job;
  const stored = place !== 'only' ? await deps.jobs.readReview(workspace, ticket, iteration) : undefined;
  const storedGate = place === 'only' || place === 'joint' ? await deps.jobs.readGate(workspace, ticket, iteration) : undefined;
  const [review, outside] = await deps.withinDelta(job, stored);
  const [gate, gateOutside] = await deps.withinDelta(job, storedGate);
  const extra = async (record: ReviewRecord | GateRecord | undefined): Promise<ReviewItem[]> => (record !== undefined && 'verdict' in record ? deps.unaccepted(job, record.accepted_sensitive) : []);
  const input: RoundInput = {
    ...(await jobInput(deps, job, place, budget)), ruleChecks: await deps.deltaReads(job).meta(iteration).then((meta) => meta?.rule_checks, (error: unknown) => void console.error(error)),
    claude: place !== 'only' ? { record: review, extra: await extra(review), ...ends.claude } : undefined,
    gate: place === 'only' || place === 'joint' ? { record: gate, extra: await extra(gate), ...ends.gate } : undefined,
  };
  return { input, stored, storedGate, outside: { claude: outside, gate: gateOutside }, ends, budget };
}

async function jobInput(deps: RoundDeps, job: Job, place: GatePlace, budget: GateBudget): Promise<RoundInput> {
  return {
    place, ledger: await deps.jobs.readLedger(job.workspace, job.ticket), iteration: job.iteration,
    gateFixes: job.gate_fixes, least: job.least_open, gateStalled: job.gate_stalled ?? 0, gateTokens: job.gate_tokens - (job.gate_budget_from ?? 0),
    maxRounds: job.important === true ? Infinity : budget.limits?.stalled_gate_rounds.value ?? deps.config.gateMaxRounds, maxTokens: budget.budget, lines: budget.lines, limits: budget.limits,
  };
}

// Call under the lock. Keep the attempt reference when saving dropped items.
export async function writeDropped(jobs: JobStore, job: Job, round: PreparedRound, outcome: RoundOutcome): Promise<void> {
  const { workspace, ticket, iteration } = job;
  const { stored, storedGate } = round;
  const dropped = { claude: [...round.outside.claude, ...(outcome.dropped.claude ?? [])], gate: [...round.outside.gate, ...(outcome.dropped.gate ?? [])] };
  if (stored !== undefined && 'verdict' in stored && dropped.claude.length > 0) {
    await jobs.writeReview(workspace, ticket, iteration, { ...stored, dropped: dropped.claude });
  }
  if (storedGate !== undefined && 'verdict' in storedGate && dropped.gate.length > 0) {
    await jobs.writeGate(workspace, ticket, iteration, { ...storedGate, dropped: dropped.gate });
  }
}

const SOURCES: Readonly<Record<ReviewerStep, string>> = { claude_review: 'claude', codex_gate: 'codex' };
const FACTORY_SOURCE = 'factory';

const notEligible = (eligibility: RoundEligibility): RoundChildV1 => ({ eligibility, origin: null, result_attempt: null, status: null, gap: null, findings: [], dropped: [] });

interface ChildSource {
  eligibility: RoundEligibility;
  end: SessionEnd | undefined;
  stored: ReviewRecord | GateRecord | undefined;
  read: ReviewerEnd<ReviewRecord | GateRecord> | undefined;
  outside: ReviewItem[];
}

// Keep each reviewer's findings before merging the two verdicts.
function project(step: ReviewerStep, source: ChildSource, ledger: readonly LedgerEntry[], scrub: Scrub): Pick<RoundChildV1, 'findings' | 'dropped'> {
  const findings: ResultFinding[] = [];
  const dropped: RoundDropped[] = source.outside.map((item) => ({ finding: itemFinding(item, SOURCES[step], scrub), reason: 'delta' }));
  const record = source.read?.record;
  if (record === undefined || !('verdict' in record)) {
    return { findings, dropped };
  }
  const items: Array<[ReviewItem, boolean]> = [...record.items.map((item): [ReviewItem, boolean] => [item, false]), ...source.read!.extra.map((item): [ReviewItem, boolean] => [item, true])];
  for (const [item, factory] of items) {
    const finding = itemFinding(item, factory ? FACTORY_SOURCE : SOURCES[step], scrub);
    if (verdictTarget(ledger, item, factory)?.status === 'accepted_risk') {
      dropped.push({ finding, reason: 'accepted_risk' });
    } else {
      findings.push(finding);
    }
  }
  return { findings, dropped };
}

async function captureChild(jobs: JobStore, job: Job, step: ReviewerStep, source: ChildSource, ledger: readonly LedgerEntry[], scrub: Scrub, log: (line: string) => void): Promise<{ child: RoundChildV1; path?: string }> {
  if (source.eligibility !== 'eligible') {
    return { child: notEligible(source.eligibility) };
  }
  const origin = source.end !== undefined ? 'fresh' : source.stored !== undefined ? 'stored' : null;
  // A fresh run without a result is a gap. The saved verdict may name an older attempt.
  const ref = source.end !== undefined ? source.end.result_attempt : source.stored?.result_attempt;
  const read = ref === undefined || ref === null ? undefined : await readReviewerResult(jobs, job, step, job.iteration, ref);
  const projected = project(step, source, ledger, scrub);
  if (read === undefined) {
    log(gapLine(job.workspace, job.ticket, 'result'));
    return { child: { eligibility: 'eligible', origin, result_attempt: null, status: null, gap: ref === undefined || ref === null ? 'missing_attempt' : 'unreadable_attempt', ...projected } };
  }
  const path = ref!.path;
  return { child: { eligibility: 'eligible', origin, result_attempt: { id: read.attempt, path }, status: read.status, gap: null, ...projected }, path };
}

const ledgerEntry = (entry: LedgerEntry, scrub: Scrub): RoundLedgerEntryV1 => ({
  id: entry.id, finding: itemFinding(entryItem(entry), isFactoryProblem(entry.problem) ? FACTORY_SOURCE : entry.reviewer, scrub), status: entry.status, reopened: entry.reopened, asked: entry.asked,
  caused_by: entry.caused_by, settlement: entry.settled === null ? null : { decision: entry.settled.decision, at: entry.settled.at }, fixed_by_clean: entry.fixed_by_clean ?? null,
});

interface Capture {
  gateHeld: boolean;
  classic: RoundClassicV1;
  proposed: LedgerEntry[] | undefined;
  providerLimit: ResolvedLimit | null;
}

function gateEligibility(place: GatePlace, config: Config, held: boolean): RoundEligibility {
  if (held || place === 'budget') {
    return 'budget_held';
  }
  return place === 'only' || place === 'joint' ? 'eligible' : config.gate.on ? 'skipped' : 'disabled';
}

// Return job-relative paths for the decision row, even if only reviewer attempts were saved.
async function capture(deps: RoundDeps, job: Job, round: PreparedRound, what: Capture): Promise<string[]> {
  const log = deps.log ?? ((line: string): void => console.error(line));
  const { input } = round;
  const capturedAt = now();
  let scrub: Scrub;
  try {
    scrub = new Redactor({ cwd: job.worktree ?? '', secrets: await factoryTokens(deps.config) });
  } catch { // Redaction failed. Log the gap and skip capture.
    log(gapLine(job.workspace, job.ticket, 'result'));
    return [];
  }
  const sources: Record<ReviewerStep, ChildSource> = {
    claude_review: { eligibility: input.place === 'only' ? 'disabled' : 'eligible', end: round.ends.claude, stored: round.stored, read: input.claude, outside: round.outside.claude },
    codex_gate: { eligibility: gateEligibility(input.place, deps.config, what.gateHeld), end: round.ends.gate, stored: round.storedGate, read: input.gate, outside: round.outside.gate },
  };
  const claude = await captureChild(deps.jobs, job, 'claude_review', sources.claude_review, input.ledger, scrub, log);
  const gate = await captureChild(deps.jobs, job, 'codex_gate', sources.codex_gate, input.ledger, scrub, log);
  const attempts = [claude.path, gate.path].filter((path): path is string => path !== undefined);
  const important = job.important === true;
  const { limits } = round.budget;
  const frozen = limits === undefined ? [] : (Object.keys(limits) as Array<keyof ReviewLimits>).filter((name) => limits[name].frozen);
  const payload = (id: string): ReviewRoundInputV1 => ({
    schema_version: 1, job_created_at: job.created_at, iteration: input.iteration, captured_at: capturedAt, group_attempt: id, place: input.place,
    children: { claude_review: claude.child, codex_gate: gate.child },
    policy: {
      gate_fixes: input.gateFixes, gate_stalled: input.gateStalled, stalled_fixes: job.stalled_fixes ?? 0, gate_budget_from: job.gate_budget_from ?? 0, least_open: input.least ?? null,
      gate_tokens: input.gateTokens, changed_lines: round.budget.lines ?? null, gate_max_tokens: limits?.gate_token_budget.value.tokens_per_block ?? deps.config.gateMaxTokens,
      gate_max_rounds: important ? null : limits?.stalled_gate_rounds.value ?? deps.config.gateMaxRounds,
      max_iterations: important ? null : limits?.stalled_review_rounds.value ?? deps.config.maxIterations, provider_limit: what.providerLimit,
      ...(frozen.length > 0 ? { frozen_limits: frozen } : {}),
    },
    ledger: { before: input.ledger.map((entry) => ledgerEntry(entry, scrub)), proposed: what.proposed === undefined ? null : what.proposed.map((entry) => ledgerEntry(entry, scrub)) },
    classic: what.classic,
  });
  try {
    const dir = await ownIterationDir(deps.jobs, job, input.iteration);
    const written = await publishFresh(dir, capturedAt, (id) => `review-round-${id}.json`, payload);
    return [iterationPath(input.iteration, `review-round-${written.id}.json`), ...attempts];
  } catch { // Capture failed. Keep the verified attempt paths.
    log(gapLine(job.workspace, job.ticket, 'result'));
    return attempts;
  }
}

const classicOf = (outcome: RoundOutcome): RoundClassicV1 => ({ kind: outcome.kind, code: outcome.kind === 'stop' ? outcome.code : null, step: outcome.kind === 'park' ? outcome.step : null });

// Call under the lock with the outcome of round.input and any resolved usage limit.
export function recordReviewRound(deps: RoundDeps, job: Job, round: PreparedRound, outcome: RoundOutcome, limit: ResolvedLimit | null = null): Promise<string[]> {
  return capture(deps, job, round, { gateHeld: false, classic: classicOf(outcome), proposed: outcome.kind === 'park' ? undefined : outcome.ledger, providerLimit: limit });
}

// Call under the lock after a reviewer hits the launch budget. Capture any reviewer that ran.
export function recordRefusedRound(deps: RoundDeps, job: Job, round: PreparedRound, code: string): Promise<string[]> {
  return capture(deps, job, round, { gateHeld: false, classic: { kind: 'stop', code, step: null }, proposed: undefined, providerLimit: null });
}

// Capture a gate budget stop before launch, when the gate has no attempt.
export async function recordBudgetHold(deps: RoundDeps, job: Job, budget: GateBudget): Promise<DecisionNote> {
  let input: RoundInput;
  try {
    input = await jobInput(deps, job, 'only', budget);
  } catch { // The ledger is unreadable. Skip capture and let the budget stop proceed.
    (deps.log ?? ((line: string): void => console.error(line)))(gapLine(job.workspace, job.ticket, 'result'));
    return {};
  }
  const round: PreparedRound = { input, stored: undefined, storedGate: undefined, outside: { claude: [], gate: [] }, ends: {}, budget };
  return { results: await capture(deps, job, round, { gateHeld: true, classic: { kind: 'stop', code: 'gate_budget', step: null }, proposed: undefined, providerLimit: null }) };
}
