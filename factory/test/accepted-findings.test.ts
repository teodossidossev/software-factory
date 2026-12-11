// Unit tests of an Accept over a ledger stop (src/accepted-findings.ts): what it settles as accepted
// risks, what it leaves as it is, the ids of the gate's items, a retry after a failed MR preflight,
// and how the settled entries read afterwards (the notes, the reviewers' settled findings, the next
// verdict).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptedBy, acceptFindings, acceptNote } from '../src/accepted-findings.js';
import { applyVerdict, type LedgerEntry, notFixed, notFixedLine, settledLines } from '../src/ledger.js';
import type { ReviewItem } from '../src/review.js';

const AT = '2026-12-11T10:00:00.000Z';
const LATER = '2026-12-11T11:00:00.000Z';

function entry(id: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: `Problem of ${id}.`, expected: 'Better.', status,
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

const item = (path: string, problem: string, severity: ReviewItem['severity'] = 'major', extra: Partial<ReviewItem> = {}): ReviewItem => ({ path, problem, expected: 'Fine.', severity, reopens: '', caused_by: '', ...extra });

const olderAccept = { decision: 'accept' as const, note: 'Known.', at: '2026-12-01T00:00:00.000Z' };
const LEDGER: LedgerEntry[] = [
  entry('R1', 'fixed', { response: 'Done.' }),
  entry('R2', 'open'),
  entry('R3', 'contested', { response: 'Already there.', evidence: 'a.ts:7', dispute: { reviewer: 'codex', iteration: 3, reason: 'Still wrong.' } }),
  entry('R4', 'user_fix', { settled: { decision: 'fix', note: 'Do it.', at: AT } }),
  entry('R5', 'accepted_risk', { settled: olderAccept }),
  entry('R6', 'contested', { response: 'Fine as is.', evidence: 'a.ts:2' }),
  entry('R7', 'open', { severity: 'nit' }),
  entry('R8', 'left', { severity: 'nit', response: 'Style.' }),
];

test('an Accept over review_disputed settles the open entries and the disputed contest as accepted risks, keeping their response and evidence; a fix the user decided and the other settled entries stay', () => {
  const { ledger } = acceptFindings({ ledger: LEDGER, code: 'review_disputed', iteration: 3, gateItems: [], at: AT });
  const settled = { decision: 'accept', note: 'Accepted over review_disputed in iteration 3.', at: AT };
  assert.deepEqual(ledger, [
    LEDGER[0], { ...LEDGER[1], status: 'accepted_risk', settled }, { ...LEDGER[2], status: 'accepted_risk', dispute: null, settled },
    LEDGER[3], LEDGER[4], LEDGER[5], { ...LEDGER[6], status: 'accepted_risk', settled }, LEDGER[7],
  ]);
  assert.deepEqual(ledger.filter((found) => acceptedBy(found, 'review_disputed', 3)).map((found) => found.id), ['R2', 'R3', 'R7']);
  assert.equal(acceptNote('review_churn', 12), 'Accepted over review_churn in iteration 12.');
  // The input is not changed.
  assert.equal(LEDGER[1]!.status, 'open');
});

test('an Accept over review_churn gives a blocker or major gate item no entry covers a new accepted entry: the gate, the iteration, its severity, its cause only when the ledger has it; nits stay in the override without an id', () => {
  const gateItems = [
    // Caused by the fix of R1: the new entry names R1 as its cause, its own id is new.
    item('b.ts', 'The fix broke b.', 'blocker', { caused_by: 'R1', expected: 'b works.' }),
    // A cause the ledger does not have is not kept.
    item('c.ts', 'C is slow.', 'major', { caused_by: 'R99' }),
    // Covered: it reopens an entry this Accept settles, the earlier accepted risk, a fix the user decided.
    item('a.ts', 'R2 again.', 'major', { reopens: 'R2' }),
    item('a.ts', 'R5 again.', 'blocker', { reopens: 'R5' }),
    item('a.ts', 'R4 again.', 'major', { reopens: 'R4' }),
    // Covered: the same words as an entry this Accept settles, or as the earlier accepted risk.
    item(' a.ts ', 'problem OF r2.', 'major'),
    item('a.ts', 'Problem of R5.', 'major'),
    // The same words as a new entry above: one entry for both.
    item('b.ts', 'The fix  broke B.', 'major'),
    // It reopens a fix: a new entry, not the fix's id.
    item('a.ts', 'R1 is back.', 'major', { reopens: 'R1' }),
    item('d.ts', 'Wording.', 'nit'),
    item('a.ts', 'R2 wording.', 'nit', { reopens: 'R2' }),
  ];
  const { ledger, unapplied } = acceptFindings({ ledger: LEDGER, code: 'review_churn', iteration: 4, gateItems, at: AT });
  const settled = { decision: 'accept', note: 'Accepted over review_churn in iteration 4.', at: AT };
  const added = { iteration: 4, reviewer: 'codex', status: 'accepted_risk', response: '', evidence: '', reopened: 0, asked: 4, dispute: null, settled };
  assert.deepEqual(ledger.slice(LEDGER.length), [
    { id: 'R9', severity: 'blocker', path: 'b.ts', problem: 'The fix broke b.', expected: 'b works.', caused_by: 'R1', ...added },
    { id: 'R10', severity: 'major', path: 'c.ts', problem: 'C is slow.', expected: 'Fine.', caused_by: '', ...added },
    { id: 'R11', severity: 'major', path: 'a.ts', problem: 'R1 is back.', expected: 'Fine.', caused_by: '', ...added },
  ]);
  // The ledger's entries settle as over review_disputed: the open ones and the disputed contest.
  assert.deepEqual(ledger.slice(0, LEDGER.length).map((found) => found.status), ['fixed', 'accepted_risk', 'accepted_risk', 'user_fix', 'accepted_risk', 'contested', 'accepted_risk', 'left']);
  // The override: the entries this Accept settled and the fix the user decided, with ids, in ledger
  // order; then every gate nit, the one naming R2 (settled by this Accept) too, as given: without an
  // id and with no entry.
  assert.deepEqual(unapplied.map((found) => found.id ?? found.problem), ['R2', 'R3', 'R4', 'R7', 'R9', 'R10', 'R11', 'Wording.', 'R2 wording.']);
  assert.deepEqual(unapplied.slice(-2), gateItems.slice(9));
  assert.equal(ledger.some((found) => found.problem === 'Wording.' || found.problem === 'R2 wording.'), false);
});

test('an Accept retried after a failed MR preflight changes nothing more: the same ledger, the same override with the same ids, no entry twice', () => {
  const gateItems = [item('b.ts', 'The fix broke b.', 'major', { caused_by: 'R1' }), item('a.ts', 'R2 again.', 'major', { reopens: 'R2' }), item('a.ts', 'R1 is back.', 'major', { reopens: 'R1' }), item('d.ts', 'Wording.', 'nit'), item('a.ts', 'R2 wording.', 'nit', { reopens: 'R2' })];
  const first = acceptFindings({ ledger: LEDGER, code: 'review_churn', iteration: 4, gateItems, at: AT });
  const again = acceptFindings({ ledger: first.ledger, code: 'review_churn', iteration: 4, gateItems, at: LATER });
  assert.deepEqual(again, first);
  // The nits stay on the retry too, the one naming R2 (now accepted) as well.
  assert.deepEqual(first.unapplied.map((found) => found.id ?? found.problem), ['R2', 'R3', 'R4', 'R7', 'R9', 'R10', 'Wording.', 'R2 wording.']);
  // Another stop or iteration does not count this Accept's entries as its own.
  const other = acceptFindings({ ledger: first.ledger, code: 'review_disputed', iteration: 4, gateItems: [], at: LATER });
  assert.deepEqual(other.unapplied.map((found) => found.id), ['R4']);
  assert.deepEqual(other.ledger, first.ledger);
});

test('an Accept over a ledger without findings and without a gate settles nothing: the override is empty', () => {
  assert.deepEqual(acceptFindings({ ledger: [], code: 'review_churn', iteration: 0, gateItems: [], at: AT }), { ledger: [], unapplied: [] });
  const settledOnly = [entry('R1', 'fixed'), entry('R2', 'accepted_risk', { settled: olderAccept })];
  assert.deepEqual(acceptFindings({ ledger: settledOnly, code: 'review_disputed', iteration: 2, gateItems: [item('a.ts', 'Problem of R2.')], at: AT }), { ledger: settledOnly, unapplied: [] });
});

test('the accepted entries afterwards: the notes list each once with the settlement note (a contest with its response and evidence), the reviewers see them settled, and a repeat by id or in the same words is dropped', () => {
  const { ledger } = acceptFindings({ ledger: LEDGER, code: 'review_disputed', iteration: 3, gateItems: [item('b.ts', 'The fix broke b.', 'major', { caused_by: 'R1' })], at: AT });
  const lines = notFixed(ledger).map(notFixedLine);
  assert.deepEqual(lines, [
    '- R2 [major, accepted risk] `a.ts`: Problem of R2. — Accepted over review_disputed in iteration 3.',
    '- R3 [major, accepted risk] `a.ts`: Problem of R3. — Accepted over review_disputed in iteration 3. Already there. Evidence: a.ts:7.',
    '- R5 [major, accepted risk] `a.ts`: Problem of R5. — Known.',
    '- R6 [major, contested] `a.ts`: Problem of R6. — Fine as is. Evidence: a.ts:2.',
    '- R7 [nit, accepted risk] `a.ts`: Problem of R7. — Accepted over review_disputed in iteration 3.',
    '- R8 [nit, left] `a.ts`: Problem of R8. — Style.',
    '- R9 [major, accepted risk] `b.ts`: The fix broke b. — Accepted over review_disputed in iteration 3.',
  ]);
  assert.ok(settledLines(ledger).includes('- R9 · accepted_risk · major · `b.ts`: The fix broke b. The user decided: accept the risk (Accepted over review_disputed in iteration 3.)'));
  // The next round: a reworded repeat naming R9, the same words without an id, a reopened accepted
  // contest: dropped, no stop; only the fix the user decided (R4) is still asked for.
  const repeats = [item('b.ts', 'B still breaks after the fix.', 'blocker', { reopens: 'R9' }), item('b.ts', 'The fix broke b.', 'major', { caused_by: 'R1' }), item('a.ts', 'Still no.', 'major', { reopens: 'R3' })];
  const next = applyVerdict({ ledger, items: repeats, extra: [], reviewer: 'codex', iteration: 4, decides: true });
  assert.deepEqual(next.dropped, repeats);
  assert.deepEqual(next.kind === 'fix' ? next.items.map((fixItem) => [fixItem.id, fixItem.userNote]) : next.kind, [['R4', 'Do it.']]);
  // Without the user's fix the round is clean.
  assert.equal(applyVerdict({ ledger: ledger.filter((found) => found.id !== 'R4'), items: repeats, extra: [], reviewer: 'codex', iteration: 4, decides: true }).kind, 'clean');
});
