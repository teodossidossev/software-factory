// Unit tests of src/stop-findings.ts: the findings a stop card offers (the iteration's verdict items
// without the dropped ones, with the ledger's open, escalated and contested entries; settled matches
// left out; duplicates coalesced with every reviewer at the highest severity; stable ids), the
// stop's and the offer's identity, what an Accept leaves unapplied (sf accept's own lists), the
// ledger after a batch, the batch's checks and its runner path (stale and invalid batches, one Fix of
// exactly the ticked findings, an escalation's go-on, a saved Fix, one Settle event), and the Goals
// page's one Settle per batch.
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptFindings } from '../src/accepted-findings.js';
import { FactoryError } from '../src/errors.js';
import { userActionsOf } from '../src/goals.js';
import { GoalsRecords } from '../src/goals-records.js';
import { type GateRecord, type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import type { ReviewItem } from '../src/review.js';
import { acceptUnapplied, BATCH_ACCEPT_NOTE, type BatchDeps, buildStopFix, checkBatch, findingFacts, type FindingFacts, settleBatch, type StopFindings, stopFindings } from '../src/stop-findings.js';
import { settleEntries } from '../src/stops.js';
import { recordBatchSettles, USER_ACTION_GAP_FILE } from '../src/user-actions.js';

const T0 = '2026-12-14T09:00:00.000Z';
const NOW = new Date('2026-12-14T10:00:00.000Z');

function jobOf(code: string, extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket: 'S-1', branch: 'S-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: '/wt/S-1',
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 2, gate_fixes: 1, gate_tokens: 0, state: 'needs_human', iteration: 3, session_id: null, mr: null,
    created_at: T0, updated_at: '2026-12-14T09:30:00.000Z', error: { code, message: `The ${code} stop.` }, ...extra,
  };
}

function entry(id: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 2, reviewer: 'codex', severity: 'major', path: 'src/hold.ts', problem: `Problem of ${id}.`, expected: `Expected of ${id}.`, status,
    response: '', evidence: '', reopened: 0, asked: 2, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

const item = (problem: string, extra: Partial<ReviewItem> = {}): ReviewItem => ({ severity: 'major', path: 'src/hold.ts', problem, expected: `Fix: ${problem}`, ...extra });
const review = (items: ReviewItem[], dropped: ReviewItem[] = []): ReviewRecord => ({
  reviewer: 'claude', verdict: 'fix', summary: 's', items, accepted_sensitive: [], dropped, cost_usd: null, started_at: T0, ended_at: T0,
});
const gate = (items: ReviewItem[], dropped: ReviewItem[] = []): GateRecord => ({
  reviewer: 'codex', verdict: 'fix', summary: 's', items, accepted_sensitive: [], dropped, tokens: { input: 1, cached_input: 0, output: 1 }, started_at: T0, ended_at: T0,
});

// A ledger and an iteration of every kind of match: R1 open (Claude says the same, spaced and cased
// otherwise), R2 escalated with its question, R3 a disputed contest, R4 fixed (an item names it),
// R5 an accepted risk (an item says the same); a new major both reviewers raise (the gate as a
// blocker), a new nit, and a dropped item.
const LEDGER = [
  entry('R1', 'open'), entry('R2', 'escalated', { reviewer: 'claude', response: 'Which lock?' }),
  entry('R3', 'contested', { response: 'Done.', evidence: 'src/hold.ts:3', dispute: { reviewer: 'codex', iteration: 3, reason: 'Still racy.' } }),
  entry('R4', 'fixed'), entry('R5', 'accepted_risk', { settled: { decision: 'accept', note: 'Known.', at: T0 } }),
];
const NEW = 'A queued job starts in the gap.';
const FACTS: FindingFacts = {
  ledger: LEDGER,
  review: review([item('  problem OF r1. '), item('Back again.', { reopens: 'R4' }), item(NEW), item('Problem of R5.'), item('Gone.')], [item('Gone.')]),
  gate: gate([item(NEW.toUpperCase(), { severity: 'blocker' }), item('Name the test.', { severity: 'nit', path: 'test/hold.test.ts' })]),
  accept: '',
  saved_fix: false,
};

test('the offer: the ledger\'s open, escalated and contested entries, then the new verdict items, each once; dropped and settled matches left out; coalesced at the highest severity with every reviewer; question and dispute copied; blockers and majors ticked', () => {
  const offer = stopFindings(jobOf('gate_rounds'), FACTS, NOW)!;
  const rows = offer.findings.map((finding) => [finding.id.startsWith('F') ? 'F' : finding.id, finding.severity, finding.reviewers, finding.problem, finding.question, finding.dispute?.reason ?? null, finding.initially_ticked]);
  assert.deepEqual(rows, [
    ['R1', 'major', ['codex', 'claude'], 'Problem of R1.', null, null, true],
    ['R2', 'major', ['claude'], 'Problem of R2.', 'Which lock?', null, true],
    ['R3', 'major', ['codex'], 'Problem of R3.', null, 'Still racy.', true],
    ['F', 'blocker', ['claude', 'codex'], NEW, null, null, true],
    ['F', 'nit', ['codex'], 'Name the test.', null, null, false],
  ]);
  // A finding no entry holds: an id of its path and problem as sameText reads them, whatever the case and spacing.
  const ids = offer.findings.filter((finding) => finding.id.startsWith('F')).map((finding) => finding.id);
  assert.ok(ids.every((id) => /^F[0-9a-f]{12}$/.test(id)) && ids[0] !== ids[1], ids.join());
  const respaced = { ...FACTS, review: review([item(`  ${NEW.toLowerCase()} `)]), gate: undefined };
  assert.equal(stopFindings(jobOf('gate_rounds'), respaced, NOW)!.findings.find((finding) => finding.id.startsWith('F'))!.id, ids[0]);
  assert.deepEqual(offer.findings[2]!.dispute, { reviewer: 'codex', iteration: 3, reason: 'Still racy.' });
  // On all six stops, churn included; none on any other stop or state.
  for (const code of ['escalated', 'gate_rounds', 'gate_budget', 'review_disputed', 'iteration_limit', 'review_churn']) {
    assert.notEqual(stopFindings(jobOf(code), FACTS, NOW), null, code);
  }
  for (const job of [jobOf('gate_failed'), jobOf('tests_failed'), jobOf('mr_failed'), jobOf('gate_rounds', { state: 'working' })]) {
    assert.equal(stopFindings(job, FACTS, NOW), null, `${job.state} ${job.error?.code}`);
  }
});

test('the identities: the same stop and facts give the same stop_id and offer_id; a new stop (its time, iteration or code) changes both; a changed finding, Accept\'s count or availability changes the offer only', () => {
  const base = stopFindings(jobOf('gate_rounds'), FACTS, NOW)!;
  assert.deepEqual(stopFindings(jobOf('gate_rounds'), FACTS, new Date('2026-12-15T00:00:00.000Z')), base);
  for (const other of [jobOf('gate_rounds', { updated_at: '2026-12-14T09:31:00.000Z' }), jobOf('gate_rounds', { iteration: 4 }), jobOf('gate_budget'), jobOf('gate_rounds', { created_at: '2026-12-14T08:00:00.000Z' })]) {
    const changed = stopFindings(other, FACTS, NOW)!;
    assert.ok(changed.stop_id !== base.stop_id && changed.offer_id !== base.offer_id, JSON.stringify(other.error));
  }
  for (const facts of [{ ...FACTS, ledger: [...LEDGER, entry('R6', 'open')] }, { ...FACTS, accept: 'off for a reason.' }, { ...FACTS, gate: gate([item(NEW)]) }]) {
    const changed = stopFindings(jobOf('gate_rounds'), facts, NOW)!;
    assert.ok(changed.stop_id === base.stop_id && changed.offer_id !== base.offer_id);
  }
  assert.match(base.stop_id, /^[0-9a-f]{24}$/);
});

test('acceptUnapplied: what sf accept lists, counted: the gate\'s items as written or its error as one; at the Fix round limit the open entries; over a ledger stop acceptFindings\' list and ledger; none at an escalation or without a gate', () => {
  const args = (code: string, extra: Partial<Parameters<typeof acceptUnapplied>[0]> = {}) => ({ code, ledger: LEDGER, gate: FACTS.gate, iteration: 3, at: T0, ...extra });
  for (const code of ['gate_rounds', 'gate_budget', 'gate_failed']) {
    const counted = acceptUnapplied(args(code));
    assert.deepEqual([counted.unapplied, counted.count, counted.ledger], [(FACTS.gate as { items: ReviewItem[] }).items, 2, undefined], code);
    const failed = acceptUnapplied(args(code, { gate: { reviewer: 'codex', error: 'Codex wrote nothing.', tokens: { input: 0, cached_input: 0, output: 0 }, started_at: T0, ended_at: T0 } }));
    assert.deepEqual([failed.unapplied, failed.count], ['Codex wrote nothing.', 1], code);
    assert.deepEqual([acceptUnapplied(args(code, { gate: undefined })).count, acceptUnapplied(args(code, { gate: undefined })).unapplied], [0, []], code);
  }
  const limit = acceptUnapplied(args('iteration_limit'));
  assert.deepEqual([limit.count, (limit.unapplied as Array<{ id?: string }>).map((one) => one.id), limit.ledger], [1, ['R1'], undefined]);
  for (const code of ['review_churn', 'review_disputed'] as const) {
    const native = acceptFindings({ ledger: LEDGER, code, iteration: 3, gateItems: (FACTS.gate as { items: ReviewItem[] }).items, at: T0 });
    const counted = acceptUnapplied(args(code));
    assert.deepEqual([counted.unapplied, counted.ledger, counted.count], [native.unapplied, native.ledger, native.unapplied.length], code);
  }
  assert.deepEqual([acceptUnapplied(args('escalated')).count, acceptUnapplied(args('escalated')).unapplied], [0, []]);
  // The offer carries the count whatever is ticked.
  assert.equal(stopFindings(jobOf('gate_rounds'), FACTS, NOW)!.accept_unapplied, 2);
  assert.equal(stopFindings(jobOf('review_churn'), FACTS, NOW)!.accept_unapplied, acceptFindings({ ledger: LEDGER, code: 'review_churn', iteration: 3, gateItems: (FACTS.gate as { items: ReviewItem[] }).items, at: T0 }).unapplied.length);
});

test('buildStopFix: the ticked findings the user\'s fixes (user_fix, the note, asked now), the others accepted risks, all without a dispute and marked with the batch; new findings numbered after the ledger\'s highest; other entries as they were; the Fix lists exactly the ticked, nits too', () => {
  const offer = stopFindings(jobOf('gate_rounds'), FACTS, NOW)!;
  const [, , r3, fresh, nit] = offer.findings;
  const built = buildStopFix({ ledger: LEDGER, findings: offer.findings, stop_id: offer.stop_id, offer_id: offer.offer_id, selected: new Set([r3!.id, nit!.id]), note: 'Use the queue lock.', at: T0, iteration: 3 });
  const batch = { stop_id: offer.stop_id, offer_id: offer.offer_id };
  const byId = new Map(built.ledger.map((one) => [one.id, one]));
  assert.deepEqual(built.ledger.map((one) => [one.id, one.status]), [['R1', 'accepted_risk'], ['R2', 'accepted_risk'], ['R3', 'user_fix'], ['R4', 'fixed'], ['R5', 'accepted_risk'], ['R6', 'accepted_risk'], ['R7', 'user_fix']]);
  assert.deepEqual(byId.get('R3'), { ...LEDGER[2]!, status: 'user_fix', dispute: null, asked: 3, settled: { decision: 'fix', note: 'Use the queue lock.', at: T0, batch } });
  assert.deepEqual(byId.get('R1')!.settled, { decision: 'accept', note: BATCH_ACCEPT_NOTE, at: T0, batch });
  // The new ones: the iteration's, by their first reviewer, at their coalesced severity.
  assert.deepEqual([byId.get('R6')!.reviewer, byId.get('R6')!.severity, byId.get('R6')!.problem, byId.get('R6')!.iteration], ['claude', 'blocker', fresh!.problem, 3]);
  assert.deepEqual([byId.get('R7')!.reviewer, byId.get('R7')!.severity, byId.get('R7')!.asked], ['codex', 'nit', 3]);
  // Entries the offer does not hold keep their settlement.
  assert.deepEqual([byId.get('R4'), byId.get('R5')], [LEDGER[3], LEDGER[4]]);
  assert.deepEqual(built.items.map((one) => [one.id, one.item.severity, one.userNote]), [['R3', 'major', 'Use the queue lock.'], ['R7', 'nit', 'Use the queue lock.']]);
});

test('checkBatch: needs_human at one of the five Fix stops (invalid_state elsewhere, churn too); ids distinct strings, an offer id, a note without NUL of at most 2000 characters (invalid_content)', () => {
  const code = (work: () => void): string | undefined => {
    try {
      work();
      return undefined;
    } catch (error) {
      assert.ok(error instanceof FactoryError);
      return error.code;
    }
  };
  for (const stop of ['escalated', 'gate_rounds', 'gate_budget', 'review_disputed', 'iteration_limit']) {
    assert.equal(code(() => checkBatch(jobOf(stop), { offer_id: 'o', selected_ids: ['R1'], note: 'x'.repeat(2000) }, NOW)), undefined, stop);
  }
  for (const job of [jobOf('review_churn'), jobOf('gate_failed'), jobOf('gate_rounds', { state: 'working' })]) {
    assert.equal(code(() => checkBatch(job, { offer_id: 'o', selected_ids: [] }, NOW)), 'invalid_state');
  }
  for (const batch of [{ offer_id: 'o', selected_ids: ['R1', 'R1'] }, { offer_id: 'o', selected_ids: [], note: 'a\0b' }, { offer_id: 'o', selected_ids: [], note: 'x'.repeat(2001) },
    { offer_id: '', selected_ids: [] }, { offer_id: 'o', selected_ids: [7 as unknown as string] }]) {
    assert.equal(code(() => checkBatch(jobOf('gate_rounds'), batch, NOW)), 'invalid_content', JSON.stringify(batch).slice(0, 60));
  }
});

// The runner's side with the job and its ledger in memory and its log in a file: every call
// recorded. The Fix and the go-on record a batch's Settle once the ledger is written, as
// TurnsPart.fix and goOn do (recordBatchSettles).
async function world(job: Job, facts: FindingFacts, staged = false) {
  const dir = await mkdtemp(join(tmpdir(), 'sf-stop-findings-'));
  const state = { job, ledger: [...facts.ledger] as LedgerEntry[], events: [] as unknown[], calls: [] as unknown[][] };
  const jobs = {
    readLedger: async () => state.ledger,
    writeLedger: async (_w: string, _t: string, ledger: LedgerEntry[]) => {
      state.calls.push(['writeLedger', ledger.map((one) => [one.id, one.status])]);
      state.ledger = ledger;
    },
    readReview: async () => facts.review,
    readGate: async () => facts.gate,
    // A Fix saved at the job's iteration (src/fix-history.ts savedFixAt) when staged.
    readLegacyFixIndex: async () => (staged ? { entries: [] } : undefined),
    readFix: async () => (staged ? '## Fix\n' : undefined),
    appendEvent: async (_w: string, _t: string, record: unknown) => {
      state.events.push(record);
      await appendFile(join(dir, 'events.jsonl'), `${JSON.stringify(record)}\n`);
    },
    dir: () => dir,
    eventsPath: () => join(dir, 'events.jsonl'),
  } as unknown as BatchDeps['jobs'];
  const deps: BatchDeps = {
    jobs,
    job: async () => state.job,
    engine: () => 'classic',
    turns: {
      resumeFix: async () => {
        state.calls.push(['resumeFix']);
        return staged;
      },
      fix: async (_job, content, options, note) => {
        state.calls.push(['fix', content, options.ledger.map((one) => [one.id, one.status]), options.fromStop, options.byUser, note]);
        state.ledger = options.ledger;
        await recordBatchSettles(jobs, 'app', 'S-1', state.job.iteration, options.ledger);
        state.job = { ...state.job, state: 'working' };
        return {};
      },
      goOn: async (_job, ledger) => {
        state.calls.push(['goOn', ledger.map((one) => [one.id, one.status])]);
        await recordBatchSettles(jobs, 'app', 'S-1', state.job.iteration, ledger);
        return 'awaiting_review';
      },
    },
  };
  return { state, deps, dir };
}

const refused = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError);
    return error.code;
  }
  return 'none';
};

// The offer the page shows: derived from what the runner reads, Accept's availability as the job's actions say.
const offerOf = async (deps: BatchDeps, job: Job): Promise<StopFindings> => stopFindings(job, await findingFacts(deps.jobs, job, 'classic', NOW), NOW)!;

test('settleBatch: a stale offer is invalid_state, an id it does not offer or no tick outside an escalation invalid_content, each before anything is written; a tick makes one Fix of exactly it, the user\'s from the stop, and one Settle event', async () => {
  const job = jobOf('gate_rounds');
  const { state, deps } = await world(job, FACTS);
  const offer = await offerOf(deps, job);
  assert.equal(await refused(settleBatch(deps, { offer_id: 'stale', selected_ids: [] }, NOW)), 'invalid_state');
  assert.equal(await refused(settleBatch(deps, { offer_id: offer.offer_id, selected_ids: ['R9'] }, NOW)), 'invalid_content');
  assert.equal(await refused(settleBatch(deps, { offer_id: offer.offer_id, selected_ids: [] }, NOW)), 'invalid_content');
  assert.deepEqual([state.events, state.calls.filter((call) => call[0] !== 'resumeFix')], [[], []]);
  const nit = offer.findings.at(-1)!;
  assert.deepEqual(await settleBatch(deps, { offer_id: offer.offer_id, selected_ids: [nit.id], note: 'Rename it.' }, NOW), { state: 'working' });
  const fix = state.calls.find((call) => call[0] === 'fix')!;
  assert.equal(fix[1], 'Review by the user: The user settled the stop (gate_rounds): R7 to fix.\n\n1. [R7, nit] `test/hold.test.ts`: Name the test. Expected: Fix: Name the test. The user decided: fix. Rename it.');
  assert.deepEqual(fix.slice(2), [[['R1', 'accepted_risk'], ['R2', 'accepted_risk'], ['R3', 'accepted_risk'], ['R4', 'fixed'], ['R5', 'accepted_risk'], ['R6', 'accepted_risk'], ['R7', 'user_fix']], true, true, { by: { command: 'settle', actor: 'user' } }]);
  assert.deepEqual(state.events, [{ ts: NOW.toISOString(), iteration: 3, type: 'user_action', action: 'settle', offer_id: offer.offer_id }]);
  // No ledger write of its own beside the Fix's (staged with it), no go-on.
  assert.deepEqual(state.calls.filter((call) => call[0] === 'writeLedger' || call[0] === 'goOn'), []);
});

test('settleBatch: no tick on an escalation writes the ledger, records one Settle, then goes on; a refreshed offer after it (nothing left to settle) finishes the go-on without a second Settle; a saved Fix goes on as saved', async () => {
  const facts: FindingFacts = { ledger: [entry('R1', 'escalated', { response: 'Which lock?' }), entry('R2', 'user_fix', { asked: 1, settled: { decision: 'fix', note: '', at: T0 } })], review: undefined, gate: undefined, accept: '', saved_fix: false };
  const job = jobOf('escalated');
  const { state, deps } = await world(job, facts);
  const fullFacts = await findingFacts(deps.jobs, job, 'classic', NOW);
  const offer = await offerOf(deps, job);
  // The earlier fix the user decided still waits: the go-on applies it.
  assert.equal(offer.earlier_fixes, true);
  assert.deepEqual(await settleBatch(deps, { offer_id: offer.offer_id, selected_ids: [] }, NOW), { state: 'awaiting_review' });
  assert.deepEqual(state.calls.filter((call) => call[0] !== 'resumeFix'), [['writeLedger', [['R1', 'accepted_risk'], ['R2', 'user_fix']]], ['goOn', [['R1', 'accepted_risk'], ['R2', 'user_fix']]]]);
  assert.equal(state.events.length, 1);
  // The go-on did not happen (sf serve stopped after the ledger): the refreshed offer has nothing to settle.
  const again = stopFindings(job, { ...fullFacts, ledger: state.ledger }, NOW)!;
  assert.deepEqual(again.findings, []);
  assert.deepEqual(await settleBatch(deps, { offer_id: again.offer_id, selected_ids: [] }, NOW), { state: 'awaiting_review' });
  assert.deepEqual([state.events.length, state.calls.filter((call) => call[0] === 'goOn').length], [1, 2]);
  // Without an earlier fix: Accept all and review again.
  assert.equal(stopFindings(job, { ...fullFacts, ledger: [facts.ledger[0]!] }, NOW)!.earlier_fixes, false);
  // A Fix saved at the iteration and not applied: the offer says so (another offer), and its batch
  // goes on as saved, nothing else written; the offer without it is stale.
  const saved = await world(job, facts, true);
  const savedOffer = await offerOf(saved.deps, job);
  assert.deepEqual([offer.saved_fix, savedOffer.saved_fix], [false, true]);
  assert.notEqual(savedOffer.offer_id, offer.offer_id);
  assert.equal(await refused(settleBatch(saved.deps, { offer_id: offer.offer_id, selected_ids: ['R1'] }, NOW)), 'invalid_state');
  assert.deepEqual(await settleBatch(saved.deps, { offer_id: savedOffer.offer_id, selected_ids: ['R1'] }, NOW), { state: 'needs_human' });
  assert.deepEqual([saved.state.calls, saved.state.events], [[['resumeFix']], []]);
});

test('a saved Fix at a limit: the refreshed offer with nothing left to tick still takes a batch without a tick, which goes on as saved', async () => {
  for (const code of ['gate_rounds', 'gate_budget', 'iteration_limit']) {
    const facts: FindingFacts = { ledger: [entry('R1', 'user_fix', { asked: 3, settled: { decision: 'fix', note: '', at: T0 } })], review: undefined, gate: undefined, accept: '', saved_fix: false };
    const job = jobOf(code);
    const saved = await world(job, facts, true);
    const offer = await offerOf(saved.deps, job);
    assert.deepEqual([offer.findings, offer.saved_fix], [[], true], code);
    assert.deepEqual(await settleBatch(saved.deps, { offer_id: offer.offer_id, selected_ids: [] }, NOW), { state: 'needs_human' }, code);
    assert.deepEqual([saved.state.calls, saved.state.events], [[['resumeFix']], []], code);
  }
});

test('settleBatch: the runner ended after the batch\'s ledger was written and before its Settle: the refreshed offer records it once, and the go-on and a later Fix never again', async () => {
  const facts: FindingFacts = { ledger: [entry('R1', 'escalated', { response: 'Which lock?' })], review: undefined, gate: undefined, accept: '', saved_fix: false };
  const job = jobOf('escalated');
  const { state, deps } = await world(job, facts);
  const offer = await offerOf(deps, job);
  // What the batch wrote before the runner ended: its ledger, no event.
  const written = buildStopFix({ ledger: facts.ledger, findings: offer.findings, stop_id: offer.stop_id, offer_id: offer.offer_id, selected: new Set(), note: '', at: T0, iteration: 3 });
  state.ledger = written.ledger;
  const again = await offerOf(deps, job);
  assert.deepEqual(await settleBatch(deps, { offer_id: again.offer_id, selected_ids: [] }, NOW), { state: 'awaiting_review' });
  // At the batch's own time, with its offer; the go-on finds it recorded.
  assert.deepEqual(state.events, [{ ts: T0, iteration: 3, type: 'user_action', action: 'settle', offer_id: offer.offer_id }]);
  await recordBatchSettles(deps.jobs, 'app', 'S-1', 4, state.ledger);
  assert.equal(state.events.length, 1);
});

test('recordBatchSettles: one Settle per batch the ledger holds, the first entry\'s time; none for a batch the log holds or a ledger without one; a log it cannot read records nothing and marks the gap', async () => {
  const { state, deps, dir } = await world(jobOf('gate_rounds'), FACTS);
  const mark = (offer: string, at: string) => ({ decision: 'accept' as const, note: BATCH_ACCEPT_NOTE, at, batch: { stop_id: 's', offer_id: offer } });
  const ledger = [entry('R1', 'accepted_risk', { settled: mark('o1', T0) }), entry('R2', 'accepted_risk', { settled: mark('o1', T0) }), entry('R3', 'user_fix', { settled: mark('o2', NOW.toISOString()) }), entry('R4', 'open')];
  await recordBatchSettles(deps.jobs, 'app', 'S-1', 3, [entry('R4', 'open')]);
  await deps.jobs.appendEvent('app', 'S-1', { ts: T0, iteration: 2, type: 'user_action', action: 'settle', offer_id: 'o1' });
  await recordBatchSettles(deps.jobs, 'app', 'S-1', 3, ledger);
  await recordBatchSettles(deps.jobs, 'app', 'S-1', 3, ledger);
  assert.deepEqual(state.events.slice(1), [{ ts: NOW.toISOString(), iteration: 3, type: 'user_action', action: 'settle', offer_id: 'o2' }]);
  const unreadable = { ...deps.jobs, eventsPath: () => dir };
  const error = console.error;
  console.error = () => undefined;
  try {
    await recordBatchSettles(unreadable, 'app', 'S-1', 3, [entry('R5', 'accepted_risk', { settled: mark('o3', T0) })]);
  } finally {
    console.error = error;
  }
  assert.equal(state.events.length, 2);
  assert.deepEqual((await readFile(join(dir, USER_ACTION_GAP_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)), [{ ts: T0, action: 'settle' }]);
});

test('duplicates in the ledger: two offered entries that say the same are one finding (the first one\'s id, the highest severity, both reviewers, the question kept); an item saying it too joins it; the batch settles both entries alike, a tick lists both in the Fix', async () => {
  const twin = entry('R2', 'escalated', { reviewer: 'claude', severity: 'blocker', problem: '  problem OF R1. ', response: 'Which lock?' });
  const facts: FindingFacts = { ledger: [entry('R1', 'open'), twin, entry('R3', 'open', { problem: 'Other.' })], review: review([item('Problem of R1.')]), gate: undefined, accept: '', saved_fix: false };
  const offer = stopFindings(jobOf('gate_rounds'), facts, NOW)!;
  assert.deepEqual(offer.findings.map((one) => [one.id, one.severity, one.reviewers, one.question]), [['R1', 'blocker', ['codex', 'claude'], 'Which lock?'], ['R3', 'major', ['codex'], null]]);
  for (const ticked of [true, false]) {
    const built = buildStopFix({ ledger: facts.ledger, findings: offer.findings, stop_id: offer.stop_id, offer_id: offer.offer_id, selected: new Set(ticked ? ['R1'] : ['R3']), note: 'n', at: T0, iteration: 3 });
    const status = ticked ? 'user_fix' : 'accepted_risk';
    assert.deepEqual(built.ledger.map((one) => [one.id, one.status, one.severity]), [['R1', status, 'blocker'], ['R2', status, 'blocker'], ['R3', ticked ? 'accepted_risk' : 'user_fix', 'major']]);
    assert.deepEqual(built.items.map((one) => one.id), ticked ? ['R1', 'R2'] : ['R3']);
    // Nothing of the finding is offered again.
    assert.deepEqual(stopFindings(jobOf('gate_rounds'), { ...facts, ledger: built.ledger }, NOW)!.findings, []);
  }
});

test('duplicates on the churn stop: an open entry joins the contested one that says the same, under its id, and each entry sf settle takes keeps its own finding, so every one has its Accept risk and Must fix; a batch stop makes them one', () => {
  const same = { problem: 'Problem of R1.' };
  const ledger = [
    entry('R1', 'open'), entry('R2', 'contested', { ...same, reviewer: 'claude', severity: 'blocker', dispute: { reviewer: 'codex', iteration: 3, reason: 'Still racy.' } }),
    entry('R3', 'escalated', { ...same, response: 'Which lock?' }), entry('R4', 'contested', { problem: 'Other.' }),
  ];
  const facts: FindingFacts = { ledger, review: review([item('Problem of R1.')]), gate: undefined, accept: '', saved_fix: false };
  const churn = jobOf('review_churn');
  const offer = stopFindings(churn, facts, NOW)!;
  assert.deepEqual(offer.findings.map((one) => [one.id, one.severity, one.reviewers, one.question, one.dispute?.reason ?? null]), [
    ['R2', 'blocker', ['claude', 'codex'], null, 'Still racy.'], ['R3', 'major', ['codex'], 'Which lock?', null], ['R4', 'major', ['codex'], null, null],
  ]);
  const settleIds = settleEntries(churn, ledger, NOW).map((one) => one.id);
  assert.deepEqual(offer.findings.map((one) => settleIds.includes(one.id)), [true, true, true]);
  assert.deepEqual(settleIds.filter((id) => !offer.findings.some((one) => one.id === id)), []);
  // A batch stop settles them all at once: one finding.
  assert.deepEqual(stopFindings(jobOf('review_disputed'), facts, NOW)!.findings.map((one) => [one.id, one.severity]), [['R1', 'blocker'], ['R4', 'major']]);
});

test('Goals: a batch\'s entries and its one event are one Settle, never counted again as legacy settlements; without the event the batch is one legacy Settle; an entry settled alone counts as before', async () => {
  const jobs = new JobStore(await mkdtemp(join(tmpdir(), 'sf-stop-findings-')));
  const job = jobOf('gate_rounds');
  await jobs.write(job);
  const at = NOW.toISOString();
  const batch = { stop_id: 's1', offer_id: 'o1' };
  await jobs.writeLedger('app', 'S-1', [
    entry('R1', 'user_fix', { settled: { decision: 'fix', note: 'n', at, batch } }), entry('R2', 'accepted_risk', { settled: { decision: 'accept', note: BATCH_ACCEPT_NOTE, at, batch } }),
    entry('R3', 'accepted_risk', { settled: { decision: 'accept', note: 'Alone.', at: T0 } }),
  ]);
  const actions = async () => userActionsOf(await new GoalsRecords(jobs).job({ workspace: 'app', name: 'S-1', archived: false, job }));
  assert.deepEqual(await actions(), { say: 0, settle: 2, legacy: 2 });
  await jobs.appendEvent('app', 'S-1', { ts: at, iteration: 3, type: 'user_action', action: 'settle', offer_id: 'o1' });
  await jobs.appendEvent('app', 'S-1', { ts: T0, iteration: 3, type: 'user_action', action: 'settle', id: 'R3', decision: 'accept' });
  assert.deepEqual(await actions(), { say: 0, settle: 2, legacy: 0 });
});
