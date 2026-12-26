// Accepting a ledger stop settles findings for the rest of the job. Later reviews drop findings
// that reopen an accepted ID or match its path and problem text.
import { GATE_REVIEWER } from './gate.js';
import { entryItem, type LedgerEntry, type LedgerStop, nextNumber, sameText } from './ledger.js';
import type { ReviewItem } from './review.js';

export interface AcceptInput {
  ledger: readonly LedgerEntry[];
  code: LedgerStop;
  iteration: number;
  // Pass the gate findings that survived ledger filtering, or an empty list without a verdict.
  gateItems: readonly ReviewItem[];
  at: string;
}

export interface AcceptedFindings {
  ledger: LedgerEntry[];
  // The override gives this Accept's risks and user-directed fixes their ledger IDs.
  // Gate nits have no ledger ID.
  unapplied: Array<ReviewItem & { id?: string }>;
}

export const acceptNote = (code: string, iteration: number): string => `Accepted over ${code} in iteration ${iteration}.`;

export function acceptedBy(entry: LedgerEntry, code: string, iteration: number): boolean {
  return entry.status === 'accepted_risk' && entry.settled?.decision === 'accept' && entry.settled.note === acceptNote(code, iteration);
}

// Retrying the same Accept with the same gate items keeps the override and its finding IDs.
export function acceptFindings(input: AcceptInput): AcceptedFindings {
  const { code, iteration, at } = input;
  const settled = { decision: 'accept' as const, note: acceptNote(code, iteration), at };
  const ledger = input.ledger.map((entry): LedgerEntry => (entry.status === 'open' || (entry.status === 'contested' && entry.dispute !== null)
    ? { ...entry, status: 'accepted_risk', dispute: null, settled }
    : { ...entry }));
  // Check caused_by against the input ledger so a gate finding cannot cite a newly assigned ID.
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
