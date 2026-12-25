// The review round's inputs (src/round.ts's RoundInput) as the execution prepares them from the
// iteration's records, and their capture: under the lock, from the same RoundInput the classic
// roundOutcome reads, before the outcome is routed, the round's exact inputs are published as
// iterations/NNN/review-round-<group_attempt>.json (ReviewRoundInputV1 of
// src/workflow-review-input.ts), once, mode 0600, under an id minted for each try from the capture's
// time. Each eligible reviewer's attempt is named by its unified result (result_attempt) and read
// back before it is named. The capture holds the findings redacted as the results' are, and no
// prompt, Patch, provider message, settlement note or session handle. It never throws and never
// changes the classic outcome: a reviewer's attempt that is not named (missing_attempt) or cannot
// be read back (unreadable_attempt), and a capture that cannot be written, are logged as the
// decision records' result gap (gapLine), and the round goes on as it would.
//
// The round's limits and its gate budget are taken here too, once as it starts (roundBudget).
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

// A usage limit as a park resolved it (ControlPart.park): its reset parsed, or the fallback (LIMIT_RETRY_MS).
export type ResolvedLimit = NonNullable<RoundPolicyV1['provider_limit']>;

// What the round reads of the execution (execution/reviews.ts): the job store, the settings, a
// verdict record without the items its delta round drops (withinDelta of src/review-delta.ts), the
// delta round's reads, and the factory's own items for the marked paths a verdict does not accept
// and the rule checks' findings (ReviewsPart.unaccepted).
export interface RoundDeps {
  readonly jobs: JobStore;
  readonly config: Config;
  withinDelta<R extends ReviewRecord | GateRecord>(job: Job, record: R | undefined): Promise<[R | undefined, ReviewItem[]]>;
  deltaReads(job: Job): DeltaReads;
  unaccepted(job: Job, accepted: string[]): Promise<ReviewItem[]>;
  // Where the gaps are logged; console.error when absent.
  log?: (line: string) => void;
}

// A round ready for roundOutcome: its input, the records as stored (before the delta round's
// drops), the items the delta round dropped of each, and how each reviewer ended in this round.
export interface PreparedRound {
  input: RoundInput;
  stored: ReviewRecord | undefined;
  storedGate: GateRecord | undefined;
  outside: { claude: ReviewItem[]; gate: ReviewItem[] };
  ends: { claude?: SessionEnd; gate?: SessionEnd };
  budget: GateBudget;
}

// The job's gate budget (gateBudget) with the round's limits (reviewLimits), taken once as the round
// starts: the tokens of one block for every started block of changed lines of its change at the
// reviewed iteration (its meta.json files), for every job, with the Claude review or without. The lines
// are a lower bound when the Patch was truncated; a meta.json that cannot be read, or holds no file
// list, leaves them unknown and the budget one block's. An important job's budget is Infinity (its
// lines as for any job): the gate budget never stops it. It never throws.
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

// The round's input from the reviewers' records of the iteration and how each ended in this round
// (ends): the Claude review's but where the gate is the only reviewer, the gate's where it is the
// only one or joint; each verdict without the items its delta round drops, with the factory's
// items for it; the ledger, the rule checks and the job's gate counts. Only under the lock.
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

// The part of a round's input the job alone gives: the ledger, the iteration and the gate's counts
// and limits (the gate tokens since gate_budget_from; the round's limits, else the settings; no round
// limit for an important job).
async function jobInput(deps: RoundDeps, job: Job, place: GatePlace, budget: GateBudget): Promise<RoundInput> {
  return {
    place, ledger: await deps.jobs.readLedger(job.workspace, job.ticket), iteration: job.iteration,
    gateFixes: job.gate_fixes, least: job.least_open, gateStalled: job.gate_stalled ?? 0, gateTokens: job.gate_tokens - (job.gate_budget_from ?? 0),
    maxRounds: job.important === true ? Infinity : budget.limits?.stalled_gate_rounds.value ?? deps.config.gateMaxRounds, maxTokens: budget.budget, lines: budget.lines, limits: budget.limits,
  };
}

// Marks in each stored verdict the items the round dropped: those outside its delta round's delta,
// then those the outcome dropped (they reopened an accepted risk). The rewrite keeps the rest of the
// record, its result_attempt too. Only under the lock.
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

// What a reviewer brings to the capture: whether it took part, how it ended in this round (fresh)
// or its record as stored, and its verdict as the round reads it (after the delta round's drops,
// with the factory's items) with the items the delta round dropped.
interface ChildSource {
  eligibility: RoundEligibility;
  end: SessionEnd | undefined;
  stored: ReviewRecord | GateRecord | undefined;
  read: ReviewerEnd<ReviewRecord | GateRecord> | undefined;
  outside: ReviewItem[];
}

// A child's findings, from its verdict before the two verdicts are merged: each of the reviewer's
// items and the factory's (source factory) kept, unless the entry it reopens in the ledger as the
// round found it (verdictTarget) is an accepted risk; and those dropped, the delta round's first.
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

// A child of the capture, and the job-relative path of its attempt once read back and validated.
async function captureChild(jobs: JobStore, job: Job, step: ReviewerStep, source: ChildSource, ledger: readonly LedgerEntry[], scrub: Scrub, log: (line: string) => void): Promise<{ child: RoundChildV1; path?: string }> {
  if (source.eligibility !== 'eligible') {
    return { child: notEligible(source.eligibility) };
  }
  const origin = source.end !== undefined ? 'fresh' : source.stored !== undefined ? 'stored' : null;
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

// A ledger entry as the capture keeps it (RoundLedgerEntryV1).
const ledgerEntry = (entry: LedgerEntry, scrub: Scrub): RoundLedgerEntryV1 => ({
  id: entry.id, finding: itemFinding(entryItem(entry), isFactoryProblem(entry.problem) ? FACTORY_SOURCE : entry.reviewer, scrub), status: entry.status, reopened: entry.reopened, asked: entry.asked,
  caused_by: entry.caused_by, settlement: entry.settled === null ? null : { decision: entry.settled.decision, at: entry.settled.at }, fixed_by_clean: entry.fixed_by_clean ?? null,
});

// What a capture holds besides the reviewers: the gate's eligibility where the place alone does not
// say it, what the classic routing decided, the ledger it would leave and a park's resolved limit.
interface Capture {
  gateHeld: boolean;
  classic: RoundClassicV1;
  proposed: LedgerEntry[] | undefined;
  providerLimit: ResolvedLimit | null;
}

// The gate's eligibility at its place: the only reviewer or joint, held by its budget, or with
// place off disabled by the configuration (SF_GATE off) or else skipped by the gate level.
function gateEligibility(place: GatePlace, config: Config, held: boolean): RoundEligibility {
  if (held || place === 'budget') {
    return 'budget_held';
  }
  return place === 'only' || place === 'joint' ? 'eligible' : config.gate.on ? 'skipped' : 'disabled';
}

// Publishes the capture of a prepared round (the file's header). Returns the job-relative paths of
// the capture and of the attempts read back, for the decision row of the change it leads to.
async function capture(deps: RoundDeps, job: Job, round: PreparedRound, what: Capture): Promise<string[]> {
  const log = deps.log ?? ((line: string): void => console.error(line));
  const { input } = round;
  const capturedAt = now();
  let scrub: Scrub;
  try {
    scrub = new Redactor({ cwd: job.worktree ?? '', secrets: await factoryTokens(deps.config) });
  } catch { // no redaction, no capture: the gap is logged and the round goes on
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
  // The numbers applied in the round.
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
  } catch { // the capture only: the gap is logged, the classic outcome is untouched
    log(gapLine(job.workspace, job.ticket, 'result'));
    return attempts;
  }
}

// The classic decision of an outcome, as the capture keeps it.
const classicOf = (outcome: RoundOutcome): RoundClassicV1 => ({ kind: outcome.kind, code: outcome.kind === 'stop' ? outcome.code : null, step: outcome.kind === 'park' ? outcome.step : null });

// Captures a round whose outcome roundOutcome gave from round.input (the file's header); limit: a
// park's resolved usage limit. Returns the paths for the decision row. Only under the lock.
export function recordReviewRound(deps: RoundDeps, job: Job, round: PreparedRound, outcome: RoundOutcome, limit: ResolvedLimit | null = null): Promise<string[]> {
  return capture(deps, job, round, { gateHeld: false, classic: classicOf(outcome), proposed: outcome.kind === 'park' ? undefined : outcome.ledger, providerLimit: limit });
}

// Captures a round one of whose reviewers the budget fuse refused before it launched
// (src/execution/workflow-stock-launch.ts): the reviewer that ran captured from its end and its record,
// the refused one without an end, the round's classic decision the budget stop (code), the ledger as
// it is. Returns the paths for the decision row. Only under the lock.
export function recordRefusedRound(deps: RoundDeps, job: Job, round: PreparedRound, code: string): Promise<string[]> {
  return capture(deps, job, round, { gateHeld: false, classic: { kind: 'stop', code, step: null }, proposed: undefined, providerLimit: null });
}

// Captures the gate-only round the gate budget stops before its gate launches (gate_budget): the
// gate budget_held with no attempt, the ledger as it is. Returns the stop's decision-row note: the
// capture's path in its results (none when it could not be written).
export async function recordBudgetHold(deps: RoundDeps, job: Job, budget: GateBudget): Promise<DecisionNote> {
  let input: RoundInput;
  try {
    input = await jobInput(deps, job, 'only', budget);
  } catch { // the ledger could not be read: no capture, the gap is logged and the stop goes on
    (deps.log ?? ((line: string): void => console.error(line)))(gapLine(job.workspace, job.ticket, 'result'));
    return {};
  }
  const round: PreparedRound = { input, stored: undefined, storedGate: undefined, outside: { claude: [], gate: [] }, ends: {}, budget };
  return { results: await capture(deps, job, round, { gateHeld: true, classic: { kind: 'stop', code: 'gate_budget', step: null }, proposed: undefined, providerLimit: null }) };
}
