// Decides a review round from its inputs without writing records or running reviewers.
// A joint round merges matching findings before applying either verdict to the ledger.
import { GATE_REVIEWER } from './gate.js';
import type { GateRecord, ReviewRecord } from './jobs.js';
import { applyVerdict, type Applied, factoryKey, type FixItem, isFactoryProblem, type LedgerEntry, roundProgress, type RoundProgress, ruleKept, SEVERITY_RANK as RANK, verdictTarget } from './ledger.js';
import { decide, fixContent, jointFixContent, oneLine, REVIEWER, type ReviewItem, type Severity } from './review.js';
import type { ResultAttemptRef } from './review-result-store.js';
import type { RuleChecks } from './rule-checks.js';
import type { UsageLimit } from './usage-limit.js';
import { GATE_BUDGET_LINES, type LimitName, type LimitValue } from './workflow-schema.js';

// When the token budget holds the gate, stop at gate_budget if applying Claude's verdict is clean.
export type GatePlace = 'only' | 'joint' | 'budget' | 'off';

// At the token budget, reuse a stored gate verdict if the gate is eligible to run.
export function gatePlace(input: { claudeReview: boolean; levelRuns: boolean; stored: boolean; tokens: number; maxTokens: number }): GatePlace {
  if (!input.claudeReview) {
    return 'only';
  }
  if (!input.levelRuns) {
    return 'off';
  }
  return input.stored || input.tokens < input.maxTokens ? 'joint' : 'budget';
}

// A stored failure does not count as a verdict.
export function roundRuns(place: GatePlace, stored: { claude: boolean; gate: boolean }): { claude: boolean; gate: boolean } {
  return { claude: place !== 'only' && !stored.claude, gate: (place === 'only' || place === 'joint') && !stored.gate };
}

// A limit named in the workflow snapshot's resolved_limits is frozen.
export interface JobLimit<N extends LimitName> {
  value: LimitValue<N>;
  frozen: boolean;
}

export type ReviewLimits = { [N in 'stalled_review_rounds' | 'stalled_gate_rounds' | 'gate_token_budget']: JobLimit<N> };

// Use the same budget and limits to start the gate, apply its verdict, and save the round.
// Omitted limits mean use the factory settings.
export interface GateBudget {
  budget: number;
  lines: number | undefined;
  limits?: ReviewLimits | undefined;
}

export function gateBudget(maxTokens: number, lines: number | undefined, block: number = GATE_BUDGET_LINES): number {
  return maxTokens * Math.max(1, Math.ceil((lines ?? 0) / block));
}

function linesText(lines: number | undefined): string {
  return lines === undefined ? 'an unknown number of lines' : `${lines} ${lines === 1 ? 'line' : 'lines'}`;
}

const frozenBudgetText = (tokens: number, did: string, budget: number, lines: number | undefined, { tokens_per_block: perBlock, changed_lines_per_block: block }: LimitValue<'gate_token_budget'>): string =>
  `The gate's tokens counted for this job (${tokens}) ${did} its budget of ${budget} tokens under the workflow's gate_token_budget (${perBlock} tokens for every started ${block} changed lines). The change has ${linesText(lines)}.`;

export function budgetMessage(tokens: number, budget: number, lines: number | undefined, limit?: JobLimit<'gate_token_budget'>): string {
  if (limit?.frozen === true) {
    return `${frozenBudgetText(tokens, 'reached', budget, lines, limit.value)} The user decides how to go on.`;
  }
  return `The gate's tokens counted for this job (${tokens}) reached its budget of ${budget}: SF_GATE_MAX_TOKENS for every started ${GATE_BUDGET_LINES} changed lines (the change has ${linesText(lines)}). The user decides how to go on.`;
}

export function overBudgetMessage(tokens: number, budget: number, lines: number | undefined, verdict: string, limit?: JobLimit<'gate_token_budget'>): string {
  if (limit?.frozen === true) {
    return `${frozenBudgetText(tokens, 'went over', budget, lines, limit.value)} The gate's verdict (${verdict}) was not applied.`;
  }
  return `The gate's tokens counted for this job (${tokens}) went over its budget of ${budget}: SF_GATE_MAX_TOKENS for every started ${GATE_BUDGET_LINES} changed lines (the change has ${linesText(lines)}); the gate's verdict (${verdict}) was not applied.`;
}

export function gateRoundsMessage(stalled: number, max: number, round: RoundProgress, claude: string, codex: string, frozen = false): string {
  const limit = frozen ? `the workflow's limit of ${max} stalled gate rounds (stalled_gate_rounds). The` : `the limit of SF_GATE_MAX_ROUNDS (${max}); the`;
  const message = `The gate's fix rounds without progress since its first fix reached ${stalled}, ${limit} fix was not applied. Open blocker or major findings: ${round.open} (${round.raised} raised by the last review, ${round.reopened} of them reopened; ${round.open - round.raised} carried from earlier rounds). Claude: ${oneLine(claude)} Codex: ${oneLine(codex)}`;
  return message.slice(0, 2000);
}

// A session that hit a usage limit can have a result without a verdict record.
export interface SessionEnd {
  limit?: UsageLimit;
  code?: string;
  result_attempt?: ResultAttemptRef;
}

export interface ReviewerEnd<R> extends SessionEnd {
  record: R | undefined;
  extra: ReviewItem[]; // Factory findings for unaccepted paths and rule violations.
}

export interface RoundInput {
  place: GatePlace;
  ledger: LedgerEntry[];
  iteration: number;
  claude?: ReviewerEnd<ReviewRecord>;
  gate?: ReviewerEnd<GateRecord>;
  gateFixes: number;
  least: number | undefined;
  gateStalled: number;
  gateTokens: number; // Tokens counted against this budget.
  maxRounds: number; // Stalled gate Fix limit.
  maxTokens: number;
  lines: number | undefined;
  limits?: ReviewLimits | undefined;
  // Without rule checks, leave existing rule findings open.
  ruleChecks?: RuleChecks;
}

// A stop's ledger, when supplied, is saved. Dropped items match accepted risks.
export type RoundOutcome = { dropped: { claude?: ReviewItem[]; gate?: ReviewItem[] } } & (
  | { kind: 'park'; step: 'review' | 'gate'; limit: UsageLimit }
  | { kind: 'stop'; code: string; message: string; ledger?: LedgerEntry[] }
  | { kind: 'fix'; content: string; ledger: LedgerEntry[]; gateFix: boolean; progress: RoundProgress }
  | { kind: 'clean'; ledger: LedgerEntry[]; accepted: string[] }
);

type Stop = { code: string; message: string };
type Verdicted<R> = Extract<R, { verdict: 'clean' | 'fix' }>;
function verdictIn<R extends ReviewRecord | GateRecord>(record: R | undefined): record is Verdicted<R> {
  return record !== undefined && 'verdict' in record;
}

const higher = (a: Severity, b: Severity): Severity => (RANK[b] > RANK[a] ? b : a);
const CLAUDE = 'Claude';
const CODEX = 'Codex';
const BOTH = `${CLAUDE} and ${CODEX}`;
const NAMES: Record<string, string> = { [REVIEWER]: CLAUDE, [GATE_REVIEWER]: CODEX, user: 'the user' };

// Claude's usage limit parks first. A gate usage limit parks unless Claude's review failed.
// A failed Claude review stops the round unless the gate can apply a Fix from its own findings.
// Claude's own findings can still support a Fix when the gate fails or would stop the round.
export function roundOutcome(input: RoundInput): RoundOutcome {
  const { claude, gate } = input;
  const none = { dropped: {} };
  if (claude !== undefined) {
    if (claude.limit !== undefined) {
      return { kind: 'park', step: 'review', limit: claude.limit, ...none };
    }
    if (!verdictIn(claude.record)) {
      return besideFailedReview(input) ?? { kind: 'stop', code: claude.code ?? 'review_failed', message: claude.record?.error ?? 'The Claude review left no verdict.', ...none };
    }
  }
  let gateStop: Stop | undefined;
  if (gate !== undefined) {
    if (gate.limit !== undefined) {
      return { kind: 'park', step: 'gate', limit: gate.limit, ...none };
    }
    if (!verdictIn(gate.record)) {
      gateStop = { code: gate.code ?? 'gate_failed', message: gate.record?.error ?? 'The gate left no verdict.' };
    } else if (input.gateTokens > input.maxTokens) {
      gateStop = { code: 'gate_budget', message: overBudgetMessage(input.gateTokens, input.maxTokens, input.lines, gate.record.verdict, input.limits?.gate_token_budget) };
    }
  }
  if (claude === undefined) {
    return gateStop !== undefined ? { kind: 'stop', ...gateStop, ...none } : gateAlone(input, gate!.record as Verdicted<GateRecord>, gate!.extra);
  }
  const review = claude.record as Verdicted<ReviewRecord>;
  if (gate === undefined || gateStop !== undefined) {
    return claudeAlone(input, review, claude.extra, gateStop);
  }
  return joint(input, review, claude.extra, gate.record as Verdicted<GateRecord>, gate.extra);
}

// Save Fix findings before parking. The completed child will not settle again after the reset.
// Omit findings that reopen accepted risks. Empty lists can mean only earlier findings need work.
// Return items even if applying that verdict alone would stop at the ledger.
export function standingFix(input: RoundInput, side: 'claude' | 'gate'): { items: ReviewItem[]; extra: ReviewItem[] } | undefined {
  const end: ReviewerEnd<ReviewRecord | GateRecord> | undefined = input[side];
  if (end === undefined || !verdictIn(end.record) || decide(end.record, end.extra).verdict !== 'fix') {
    return undefined;
  }
  const { ledger, iteration } = input;
  const applied = applyVerdict({ ledger, items: end.record.items, extra: end.extra, reviewer: side === 'gate' ? GATE_REVIEWER : REVIEWER, iteration, decides: false, keep: ruleKept(input.ruleChecks, ledger) });
  const stands = (factory: boolean) => (item: ReviewItem): boolean => verdictTarget(ledger, item, factory)?.status !== 'accepted_risk';
  return applied.kind === 'clean' ? undefined : { items: end.record.items.filter(stands(false)), extra: end.extra.filter(stands(true)) };
}

// After a failed Claude review, leave earlier reviewer findings open by passing decides: false.
function gateAlone(input: RoundInput, gate: Verdicted<GateRecord>, extra: ReviewItem[], decides = true): RoundOutcome {
  const applied = applyVerdict({ ledger: input.ledger, items: gate.items, extra, reviewer: GATE_REVIEWER, iteration: input.iteration, decides, keep: ruleKept(input.ruleChecks, input.ledger) });
  const dropped = { gate: applied.dropped };
  return applied.kind === 'stop'
    ? { kind: 'stop', code: applied.code, message: applied.message, ledger: applied.ledger, dropped }
    : applied.kind === 'fix'
      ? { kind: 'fix', content: fixContent(gate.summary, applied.items, CODEX), ledger: applied.ledger, gateFix: true, progress: roundProgress(input.ledger, applied.ledger, input.least), dropped }
      : { kind: 'clean', ledger: applied.ledger, accepted: gate.accepted_sensitive, dropped };
}

// An open ledger alone cannot supply the gate Fix that overrides a failed Claude review.
// A gate usage limit, budget, ledger stop, or stalled-round limit leaves Claude's failure in force.
function besideFailedReview(input: RoundInput): RoundOutcome | undefined {
  const { gate } = input;
  if (gate === undefined || gate.limit !== undefined || !verdictIn(gate.record) || input.gateTokens > input.maxTokens || decide(gate.record, gate.extra).verdict !== 'fix') {
    return undefined;
  }
  const outcome = gateAlone(input, gate.record, gate.extra, false);
  return outcome.kind === 'fix' && !atGateLimit(input, outcome.progress) ? outcome : undefined;
}

// The first gate Fix never counts toward the stalled round limit.
const atGateLimit = (input: RoundInput, { progress }: RoundProgress): boolean => !progress && input.gateFixes > 0 && input.gateStalled + 1 >= input.maxRounds;

function claudeAlone(input: RoundInput, review: Verdicted<ReviewRecord>, extra: ReviewItem[], gateStop: Stop | undefined): RoundOutcome {
  const applied = applyVerdict({ ledger: input.ledger, items: review.items, extra, reviewer: REVIEWER, iteration: input.iteration, decides: input.place === 'off', keep: ruleKept(input.ruleChecks, input.ledger) });
  const dropped = { claude: applied.dropped };
  // A gate failure or overrun requires current Claude or factory findings to proceed with a Fix.
  if (applied.kind === 'fix' && (gateStop === undefined || decide(review, extra).verdict === 'fix')) {
    return { kind: 'fix', content: fixContent(review.summary, applied.items), ledger: applied.ledger, gateFix: false, progress: roundProgress(input.ledger, applied.ledger, input.least), dropped };
  }
  if (gateStop !== undefined) {
    return { kind: 'stop', ...gateStop, dropped };
  }
  if (applied.kind === 'stop') {
    return { kind: 'stop', code: applied.code, message: applied.message, ledger: applied.ledger, dropped };
  }
  if (input.place === 'budget') {
    return { kind: 'stop', code: 'gate_budget', message: budgetMessage(input.gateTokens, input.maxTokens, input.lines, input.limits?.gate_token_budget), ledger: applied.ledger, dropped };
  }
  return { kind: 'clean', ledger: applied.ledger, accepted: review.accepted_sensitive, dropped };
}

// Keep this key in sync with nit deduplication in uniqueNits.
const textKey = (item: { path: string; problem: string }): string => `${oneLine(item.path)}\n${oneLine(item.problem)}`;
const reopened = (item: ReviewItem): string => item.reopens?.trim() ?? '';

// A gate item can match the ledger entry Claude reopens even if the two findings differ.
function sameItem(claude: ReviewItem, gate: ReviewItem, ledger: LedgerEntry[]): boolean {
  if (textKey(claude) === textKey(gate)) {
    return true;
  }
  const id = reopened(claude);
  if (id === '') {
    return false;
  }
  const entry = ledger.find((candidate) => candidate.id === id);
  return reopened(gate) === id || (entry !== undefined && textKey(entry) === textKey(gate));
}

// Copy Claude's items so merging does not change the stored verdict.
// Keep the originals for recording drops. Remember shared items the gate rated major or blocker.
export function shareItems(claude: ReviewItem[], gate: ReviewItem[], ledger: LedgerEntry[]): {
  claude: ReviewItem[]; gate: ReviewItem[]; shared: Set<ReviewItem>; gateBlocking: Set<ReviewItem>; original: Map<ReviewItem, ReviewItem>;
} {
  const copies = claude.map((item) => ({ ...item }));
  const original = new Map<ReviewItem, ReviewItem>(copies.map((copy, index) => [copy, claude[index]!]));
  const shared = new Set<ReviewItem>();
  const gateBlocking = new Set<ReviewItem>();
  const rest: ReviewItem[] = [];
  for (const item of gate) {
    const twin = copies.find((copy) => sameItem(copy, item, ledger));
    if (twin === undefined) {
      rest.push(item);
      continue;
    }
    twin.severity = higher(twin.severity, item.severity);
    // Carry the gate's reopen ID onto the shared item so the ledger sees it once.
    if (reopened(twin) === '' && reopened(item) !== '') {
      twin.reopens = item.reopens;
    }
    shared.add(twin);
    if (item.severity !== 'nit') {
      gateBlocking.add(twin);
    }
  }
  return { claude: copies, gate: rest, shared, gateBlocking, original };
}

// A clean verdict can close earlier reviewer findings only when both verdicts count as clean.
// Apply Claude first. If that pass stops the round, the gate adds nothing to the ledger.
function joint(input: RoundInput, review: Verdicted<ReviewRecord>, claudeExtra: ReviewItem[], gate: Verdicted<GateRecord>, gateExtra: ReviewItem[]): RoundOutcome {
  const { ledger, iteration } = input;
  const claudeFix = decide(review, claudeExtra).verdict === 'fix';
  const decides = !claudeFix && decide(gate, gateExtra).verdict === 'clean';
  const items = shareItems(review.items, gate.items, ledger);
  const claudeKeys = new Set(claudeExtra.map(factoryKey));
  const gateKeys = new Set(gateExtra.map(factoryKey));
  // Keep the other reviewer's factory findings so one reviewer cannot close them on its own.
  const ruleKeys = [...ruleKept(input.ruleChecks, ledger)];
  const keepClaude = new Set([...claudeKeys, ...ruleKeys]);
  const keepGate = new Set([...gateKeys, ...ruleKeys]);
  const first = applyVerdict({ ledger, items: items.claude, extra: claudeExtra, reviewer: REVIEWER, iteration, decides, keep: keepGate });
  const dropped: RoundOutcome['dropped'] = { claude: first.dropped.map((item) => items.original.get(item) ?? item) };
  if (first.kind === 'stop') {
    return { kind: 'stop', code: first.code, message: first.message, ledger: first.ledger, dropped };
  }
  const second = applyVerdict({ ledger: first.ledger, items: items.gate, extra: gateExtra, reviewer: GATE_REVIEWER, iteration, decides, keep: keepClaude });
  dropped.gate = second.dropped;
  // If the gate would stop the round, rebuild the Fix from Claude's verdict, the accompanying
  // factory findings and the original ledger.
  const alone = (): RoundOutcome | undefined => {
    const own = claudeFix ? applyVerdict({ ledger, items: review.items, extra: claudeExtra, reviewer: REVIEWER, iteration, decides: false, keep: keepGate }) : undefined;
    return own?.kind === 'fix'
      ? { kind: 'fix', content: fixContent(review.summary, own.items), ledger: own.ledger, gateFix: false, progress: roundProgress(ledger, own.ledger, input.least), dropped: { claude: own.dropped, gate: second.dropped } }
      : undefined;
  };
  if (second.kind === 'stop') {
    // Recompute from the original ledger so a discarded Fix leaves no IDs or requests.
    const stop = first.kind === 'fix' ? applyVerdict({ ledger, items: items.gate, extra: gateExtra, reviewer: GATE_REVIEWER, iteration, decides, keep: keepClaude }) : second;
    return alone() ?? (stop.kind === 'stop'
      ? { kind: 'stop', code: stop.code, message: stop.message, ledger: stop.ledger, dropped }
      : { kind: 'stop', code: second.code, message: second.message, dropped });
  }
  if (first.kind !== 'fix' && second.kind !== 'fix') {
    return { kind: 'clean', ledger: second.ledger, accepted: [...new Set([...review.accepted_sensitive, ...gate.accepted_sensitive])], dropped };
  }
  // A shared blocker or major from the gate still counts toward its Fix limit if it survives.
  const gateFix = second.kind === 'fix' || [...items.gateBlocking].some((item) => !first.dropped.includes(item));
  const raisedBy = (fixItem: FixItem, name: string, inputs: ReviewItem[]): string[] => {
    if (items.shared.has(fixItem.item)) {
      return [CLAUDE, CODEX];
    }
    if (isFactoryProblem(fixItem.item.problem)) {
      const key = factoryKey(fixItem.item);
      return [...(claudeKeys.has(key) ? [CLAUDE] : []), ...(gateKeys.has(key) ? [CODEX] : [])];
    }
    return inputs.includes(fixItem.item) ? [name] : [];
  };
  const merged = mergeFixItems([[first, CLAUDE, items.claude], [second, CODEX, items.gate]], raisedBy, second.ledger);
  // Judge progress from the merged ledger so both stalled-round limits use the same findings.
  const progress = roundProgress(ledger, merged.ledger, input.least);
  if (gateFix && atGateLimit(input, progress)) {
    const message = gateRoundsMessage(input.gateStalled + 1, input.maxRounds, progress, review.summary, gate.summary, input.limits?.stalled_gate_rounds.frozen);
    return alone() ?? { kind: 'stop', code: 'gate_rounds', message, dropped };
  }
  return { kind: 'fix', content: jointFixContent(review.summary, gate.summary, merged.items), ledger: merged.ledger, gateFix, progress, dropped };
}

// Merge findings by ledger ID and attribute carried entries to their recorded reviewer.
function mergeFixItems(
  passes: Array<[Applied, string, ReviewItem[]]>, raisedBy: (fixItem: FixItem, name: string, inputs: ReviewItem[]) => string[], ledger: LedgerEntry[],
): { items: FixItem[]; ledger: LedgerEntry[] } {
  const byId = new Map<string, { fixItem: FixItem; raised: Set<string> }>();
  for (const [applied, name, inputs] of passes) {
    for (const fixItem of applied.kind === 'fix' ? applied.items : []) {
      const found = byId.get(fixItem.id);
      const raised = raisedBy(fixItem, name, inputs);
      if (found === undefined) {
        byId.set(fixItem.id, { fixItem, raised: new Set(raised) });
        continue;
      }
      raised.forEach((who) => found.raised.add(who));
      const severity = higher(found.fixItem.item.severity, fixItem.item.severity);
      found.fixItem = { ...found.fixItem, item: { ...found.fixItem.item, severity } };
    }
  }
  const severities = new Map([...byId].map(([id, { fixItem }]) => [id, fixItem.item.severity]));
  const items = [...byId.values()].map(({ fixItem, raised }) => {
    const entry = ledger.find((candidate) => candidate.id === fixItem.id);
    const by = raised.size > 0 ? (raised.size > 1 ? BOTH : [...raised][0]!) : (NAMES[entry?.reviewer ?? ''] ?? entry?.reviewer);
    return by === undefined ? fixItem : { ...fixItem, by };
  });
  const merged = ledger.map((entry) => {
    const severity = severities.get(entry.id);
    return severity !== undefined && RANK[severity] > RANK[entry.severity] ? { ...entry, severity } : entry;
  });
  return { items, ledger: merged };
}
