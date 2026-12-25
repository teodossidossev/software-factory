// A stored review round judged again on the ledger a dispute's settlement leaves
// (src/execution/workflow-dispute-settlement.ts), with nothing written: the round without what its
// accepted findings brought, its outcome by the round's own rules (roundOutcome), and what a Fix of it
// counts for and lists. And the one judgement of any round that asks for a Fix against the limit of the
// rounds without progress (judgeRound), with the counter of the workflow's edges it gives (stalledUses).
import type { Job } from '../jobs.js';
import { entryItem, isFactoryProblem, type LedgerEntry, type RoundProgress, roundProgress, verdictTarget } from '../ledger.js';
import { fixContent, type ReviewItem } from '../review.js';
import { itemFinding, type ResultFinding, type Scrub } from '../review-results.js';
import { type JobLimit, type RoundOutcome, roundOutcome } from '../round.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { WorkflowPosition } from '../workflow-evaluator.js';
import { attemptReceipts } from '../workflow-hook-checkpoint.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { PreparedRound } from './review-round.js';
import type { RoundFix } from './workflow-dispute-settlement.js';

// The limits of the gate and of the Fix rounds. The stop card's batch there is always the user's Fix,
// which reuses no review. Held here because SETTLEMENT_STOPS reads it as workflow-dispute-settlement.ts loads.
export const LIMIT_STOPS: readonly string[] = ['gate_rounds', 'gate_budget', 'iteration_limit'];

// A saved round as the settled ledger finds it: the factory's own items of a finding accepted since
// left out of what each reviewer brings, as a round prepared after the settlement would.
function settledRound(round: PreparedRound, ledger: LedgerEntry[]): PreparedRound {
  const kept = <R extends { extra: PreparedRound['outside']['claude'] }>(end: R | undefined): R | undefined => (end === undefined ? undefined : {
    ...end, extra: end.extra.filter((item) => verdictTarget(ledger, item, true)?.status !== 'accepted_risk'),
  });
  return { ...round, input: { ...round.input, ledger, claude: kept(round.input.claude), gate: kept(round.input.gate) } };
}

// The saved round judged again on the settled ledger by its own rules (roundOutcome). The blocker and
// major findings the hooks of the stopped round's (attempt) reviewers returned count with their
// reviewer's own (ADR 0006, Hooks: one turns a pass into findings); no reviewer's record holds them.
export function judgedAgain(saved: PreparedRound, checkpoint: WorkflowCheckpointV1, attempt: string, ledger: LedgerEntry[]): { round: PreparedRound; outcome: RoundOutcome } {
  const round = settledRound(saved, ledger);
  const children = checkpoint.joins?.[attempt]?.childAttempts ?? {};
  const hooked = <R extends NonNullable<PreparedRound['input']['claude'] | PreparedRound['input']['gate']>>(step: string, end: R | undefined): R | undefined => {
    const items = attemptReceipts(checkpoint, children[step] ?? '').flatMap(({ hook_id: hook, additions }) => (additions?.findings ?? []).flatMap(({ severity, path, line, text }): ReviewItem[] => (severity !== 'blocker' && severity !== 'major' ? [] : [
      { severity, path: path === null ? '.' : line === null ? path : `${path}:${line}`, problem: text, expected: `The workflow's hook ${hook} no longer returns it.` },
    ])));
    return end?.record === undefined || !('verdict' in end.record) || items.length === 0 ? end : { ...end, record: { ...end.record, items: [...end.record.items, ...items] } };
  };
  const outcome = roundOutcome({ ...round.input, claude: hooked('claude_review', round.input.claude), gate: hooked('codex_gate', round.input.gate) });
  return { round, outcome: outcome.kind === 'clean' ? openLeft(outcome, round) : outcome };
}

// A clean outcome whose ledger still holds an open blocker or major entry (a rule finding of an earlier
// Fix that the iteration's checks cannot tell is gone, ruleKept) is a Fix of those: a settlement goes
// to Clean with no such entry left.
function openLeft(outcome: Extract<RoundOutcome, { kind: 'clean' }>, { input }: PreparedRound): RoundOutcome {
  const open = outcome.ledger.filter(isOpen);
  const ledger = outcome.ledger.map((entry) => (isOpen(entry) ? { ...entry, asked: input.iteration } : entry));
  return open.length === 0 ? outcome : {
    kind: 'fix', content: fixContent('The settled round is clean, but these findings of an earlier Fix are still open.', open.map((entry) => ({ id: entry.id, item: entryItem(entry) })), 'the factory'),
    ledger, gateFix: false, progress: roundProgress(input.ledger, ledger, input.least), dropped: outcome.dropped,
  };
}
const isOpen = (entry: LedgerEntry): boolean => entry.status === 'open' && entry.severity !== 'nit';

// What a Fix of the round counts for: a gate fix in gate_fixes and, after the gate's first, in
// gate_stalled when its round made no progress.
export const fixCounts = (job: Job, { gateFix, progress }: Extract<RoundOutcome, { kind: 'fix' }>): RoundFix['counts'] => (!gateFix ? {} : {
  gate_fixes: job.gate_fixes + 1, ...(!progress.progress && job.gate_fixes > 0 ? { gate_stalled: (job.gate_stalled ?? 0) + 1 } : {}),
});

// How the stop at a limit the job's claim froze begins, and its command's error.
export const stalledRoundsText = (stalled: number, max: number): string => `${stalled} of the job's review rounds made no progress, reaching the workflow's limit of ${max} stalled review rounds (stalled_review_rounds).`;

// The stop at the Fix round limit: stalled the job's review rounds without progress, max the limit,
// round the judgement of the refused round (its open blocker and major findings, those it raised and
// reopened), iteration the one an Accept takes; frozen: the job's claim froze the limit
// (stalled_review_rounds), else it is SF_MAX_ITERATIONS.
export function iterationLimitMessage(stalled: number, max: number, round: RoundProgress, iteration: number, frozen = false): string {
  const reached = frozen ? `${stalledRoundsText(stalled, max)} Each left no fewer open blocker or major findings`
    : `${stalled} of the job's review rounds made no progress (SF_MAX_ITERATIONS is ${max}): each left no fewer open blocker and major findings`;
  return `${reached} than the fewest before, or reopened a fixed or left one. Open blocker or major findings: ${round.open} (${round.raised} raised by the last review, ${round.reopened} of them reopened; ${round.open - round.raised} carried from earlier rounds). The user decides how to go on: sf accept takes iteration ${iteration} as it is (the open findings go unapplied and are listed on the Merge request screen), sf say goes on: the count starts again, and the held-back findings go with the message.`;
}

// A round that asks for a Fix, judged against the limit of the rounds without progress: the job's count
// and low with this round in them, written with the Fix or with the stop; uses, the number for the
// counter of the workflow's edges (stalledUses): the count, but 0 for a round that made progress and in
// an important job, which that limit never stops; message, the stop's, only where the round reached the
// limit. Pure.
export interface RoundJudgement { counts: Required<Pick<Job, 'stalled_fixes' | 'least_open'>>; uses: number; message?: string }
export function judgeRound(job: Pick<Job, 'stalled_fixes' | 'important' | 'iteration'>, round: RoundProgress, { value: max, frozen }: JobLimit<'stalled_review_rounds'>): RoundJudgement {
  const stalled = (job.stalled_fixes ?? 0) + (round.progress ? 0 : 1);
  const uses = round.progress || job.important === true ? 0 : stalled;
  return { counts: { stalled_fixes: stalled, least_open: round.least }, uses, ...(uses > 0 && uses >= max ? { message: iterationLimitMessage(stalled, max, round, job.iteration, frozen) } : {}) };
}

// The edges' counters with the number of a judged round (uses) at every edge that leaves the round's step
// on findings under the cap SF_MAX_ITERATIONS: that cap counts the rounds without progress. Every other
// edge, one of the round with a number for its cap too, keeps the count of its uses.
export function stalledUses({ transitions = [] }: Pick<EffectiveWorkflow, 'transitions'>, round: string, edgeUses: WorkflowPosition['edgeUses'], uses: number): WorkflowPosition['edgeUses'] {
  const counted = transitions.flatMap(({ from, cap }, index) => (from.node === round && from.status === 'findings' && typeof cap === 'object' && cap?.setting === 'SF_MAX_ITERATIONS' ? [[index, uses]] : []));
  return { ...edgeUses, ...Object.fromEntries(counted) as WorkflowPosition['edgeUses'] };
}

// The findings of a round that asks for a Fix: the settled ledger's open blocker and major entries.
export function openFindings(ledger: LedgerEntry[], scrub: Scrub): ResultFinding[] {
  const open = ledger.filter(isOpen).map((entry) => itemFinding(entryItem(entry), isFactoryProblem(entry.problem) ? 'factory' : entry.reviewer, scrub));
  return open.length > 0 ? open : [{ severity: 'major', path: null, line: null, text: 'The review round asked for a Fix.', source: 'factory' }];
}
