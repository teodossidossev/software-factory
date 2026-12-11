// What the user's Accept over a ledger stop (review_churn, review_disputed) settles for the rest of
// the job: the ledger's open entries and disputed contests, and the blocker and major items of the
// iteration's gate that no entry covers, each as an accepted risk (accepted_risk), so a reviewer
// that raises it again, by its id or in the same words, is dropped (src/ledger.ts, applyVerdict).
// Pure: the Execution reads and writes the ledger under the job lock (src/execution/reviews.ts).
import { GATE_REVIEWER } from './gate.js';
import { entryItem, type LedgerEntry, type LedgerStop, nextNumber, sameText } from './ledger.js';
import type { ReviewItem } from './review.js';

export interface AcceptInput {
  ledger: readonly LedgerEntry[];
  code: LedgerStop;
  // The job's iteration: the one the stop and the Accept are about.
  iteration: number;
  // The items of the iteration's gate the ledger did not drop (withoutDropped); none without a
  // gate verdict.
  gateItems: readonly ReviewItem[];
  // The time of the Accept.
  at: string;
}

export interface AcceptedFindings {
  ledger: LedgerEntry[];
  // The gate override's unapplied items: the entries this Accept settled and the fixes the user
  // decided, with their ids, in ledger order; then the gate's nits, without an id.
  unapplied: Array<ReviewItem & { id?: string }>;
}

// The settlement note of the entries an Accept over a ledger stop settled.
export const acceptNote = (code: string, iteration: number): string => `Accepted over ${code} in iteration ${iteration}.`;

// Whether the Accept over the stop code in that iteration settled the entry.
export function acceptedBy(entry: LedgerEntry, code: string, iteration: number): boolean {
  return entry.status === 'accepted_risk' && entry.settled?.decision === 'accept' && entry.settled.note === acceptNote(code, iteration);
}

// The ledger after the Accept, and what its override lists. The open entries and the disputed
// contests become accepted risks (their response and evidence kept); a fix the user decided
// (user_fix) and every other settled entry stay as they are. Every gate nit stays in the override
// without an id and gets no entry, whatever its reopens names. A blocker or major gate item is
// covered by the entry its reopens names when that is an accepted risk (this Accept's, or an
// earlier one's: dropped) or a fix the user decided, and by an accepted risk that says the same
// (sameText, whatever its reopens names); one left gets a new accepted entry, its id after the
// ledger's highest. Run again for the same stop and iteration (an Accept retried after a failed MR
// preflight), it changes nothing more and gives the same override, with the same ids.
export function acceptFindings(input: AcceptInput): AcceptedFindings {
  const { code, iteration, at } = input;
  const settled = { decision: 'accept' as const, note: acceptNote(code, iteration), at };
  const ledger = input.ledger.map((entry): LedgerEntry => (entry.status === 'open' || (entry.status === 'contested' && entry.dispute !== null)
    ? { ...entry, status: 'accepted_risk', dispute: null, settled }
    : { ...entry }));
  // The ids a gate item's cause may name: those the ledger had when the gate ran.
  const known = new Set(input.ledger.map((entry) => entry.id));
  const inOverride = (entry: LedgerEntry): boolean => acceptedBy(entry, code, iteration) || entry.status === 'user_fix';
  const covered = (item: ReviewItem): boolean => {
    const reopens = item.reopens?.trim() ?? '';
    const named = reopens === '' ? undefined : ledger.find((entry) => entry.id === reopens);
    return named?.status === 'accepted_risk' || named?.status === 'user_fix' || ledger.some((entry) => entry.status === 'accepted_risk' && sameText(entry, item));
  };
  const nits: ReviewItem[] = [];
  let number = nextNumber(ledger);
  for (const item of input.gateItems) {
    if (item.severity === 'nit') {
      nits.push(item);
      continue;
    }
    if (covered(item)) {
      continue;
    }
    const cause = item.caused_by?.trim() ?? '';
    ledger.push({
      id: `R${number}`, iteration, reviewer: GATE_REVIEWER, severity: item.severity, path: item.path, problem: item.problem, expected: item.expected ?? '',
      status: 'accepted_risk', response: '', evidence: '', reopened: 0, asked: iteration, caused_by: known.has(cause) ? cause : '', dispute: null, settled,
    });
    number += 1;
  }
  return { ledger, unapplied: [...ledger.filter(inOverride).map((entry) => ({ id: entry.id, ...entryItem(entry) })), ...nits] };
}
