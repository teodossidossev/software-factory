// The findings a stop offers the user to settle in one batch, and the batch itself.
// - stopFindings: on a stop whose findings the user settles (src/stops.ts: the five rows of a batch
//   Fix, and review_churn, whose settlement is only recorded), the iteration's verdict items (the
//   Claude review's and the gate's, without the items the ledger dropped) with the ledger's open,
//   escalated and contested entries, each finding once: an item that names a known entry (reopens),
//   else one that says the same as an entry (sameText), is that entry's; one that matches an entry
//   settled otherwise (fixed, left, an accepted risk, a fix the user decided) is left out. Duplicates
//   (offered entries and items alike) are one finding at the highest severity with every reviewer,
//   but on the churn stop, settled one entry at a time, each entry sf settle takes stays its own. A
//   finding's id is its entry's, else a hash of its path and problem as sameText reads them. stop_id
//   names the stop (the job, its iteration, the code and the time it stopped); offer_id names what
//   the page offers (the stop, the findings, the Accept's count, the earlier fixes, whether Accept
//   applies and whether a Fix is saved), so a batch settles only the offer the user saw.
// - acceptUnapplied: what an Accept over the stop goes without (sf accept's gate override), and
//   over a ledger stop the ledger it writes; the stop card shows its count. overrideUnapplied reads
//   and writes the ledger around it for sf accept.
// - settleBatch: the batch in the runner, under the job's lock: the offer derived again and
//   matched, the ticked findings the user's fixes (one Fix), the others accepted risks.
// Pure but for overrideUnapplied, findingFacts and settleBatch, whose reads and writes go through
// the job store and the Execution's turns they are given.
import { createHash } from 'node:crypto';
import { acceptFindings } from './accepted-findings.js';
import { FactoryError } from './errors.js';
import { hasStagedFix } from './fix-history.js';
import { GATE_REVIEWER } from './gate.js';
import type { GateOverride, GateRecord, Job, JobState, JobStore, ReviewRecord } from './jobs.js';
import { entryItem, type FixItem, type LedgerEntry, type LedgerStop, nextNumber, sameText, SEVERITY_RANK, userFixItems } from './ledger.js';
import { fixContent, oneLine, REVIEWER, type ReviewItem, type Severity } from './review.js';
import { canonicalStop, fixCodes, type JobFacts, jobActions, settleCodes, type StopCode, withoutDropped } from './stops.js';
import { recordBatchSettles } from './user-actions.js';

export interface StopFinding {
  id: string;
  severity: Severity;
  reviewers: string[];
  path: string;
  problem: string;
  expected: string;
  // An escalated entry's question (the Implementer's response).
  question: string | null;
  // A disputed contest's dispute, as the ledger holds it.
  dispute: { reviewer: string; iteration: number; reason: string } | null;
  // Ticked when the card opens: blockers and majors.
  initially_ticked: boolean;
}

export interface StopFindings {
  stop_id: string;
  offer_id: string;
  // How many findings an Accept over the stop leaves unapplied (acceptUnapplied).
  accept_unapplied: number;
  // A batch without a tick still has the user's earlier fixes to apply (escalated: Accept
  // remaining and apply earlier fixes).
  earlier_fixes: boolean;
  // A Fix is saved at the stop and not applied yet (src/fix-history.ts hasStagedFix: a batch whose
  // runner ended between the Fix's file and its turn): any batch of the offer, ticked or not, applies
  // it as saved (settleBatch), so the card offers that without a tick.
  saved_fix: boolean;
  findings: StopFinding[];
}

// What the projection reads besides the job: the ledger, the iteration's Claude review and gate,
// why Accept is off ('' when it applies: the job's availability.accept) and whether a Fix is saved
// and not applied (hasStagedFix).
export interface FindingFacts {
  ledger: readonly LedgerEntry[];
  review: ReviewRecord | undefined;
  gate: GateRecord | undefined;
  accept: string;
  saved_fix: boolean;
}

// A batch: the offer the page showed, the findings ticked (fixed) and the note for them.
export interface StopBatch {
  offer_id: string;
  selected_ids: string[];
  note?: string;
}

// The stops that show their findings: the batch Fix rows, and the churn stop (settled one entry at a time, recorded only).
const SHOWN: readonly StopCode[] = [...fixCodes(), ...settleCodes({ resumes: false })];
const FIX_CODES: readonly StopCode[] = fixCodes();
const LEDGER_STOPS: readonly string[] = ['review_churn', 'review_disputed'] satisfies LedgerStop[];
const OFFERED: readonly string[] = ['open', 'escalated', 'contested'];
// The note of the findings a batch accepted.
export const BATCH_ACCEPT_NOTE = 'Accepted by stop selection.';
// The longest note of a batch, in characters.
export const MAX_BATCH_NOTE = 2000;

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
// The id of a finding no ledger entry holds: its path and problem as sameText compares them.
const textId = (item: { path: string; problem: string }): string => `F${digest([oneLine(item.path), oneLine(item.problem).toLowerCase()]).slice(0, 12)}`;

// The canonical code of the job's stop when it shows its findings; undefined otherwise.
function shownStop(job: Job, now: Date): StopCode | undefined {
  const code = job.state === 'needs_human' ? canonicalStop(job.error?.code, job.error?.message, now) : undefined;
  return code !== undefined && SHOWN.includes(code) ? code : undefined;
}

// The gate's part of an override: its items, or its error; none without a gate.
const gateUnapplied = (gate: GateRecord | undefined): GateOverride['unapplied'] => (gate === undefined ? [] : 'verdict' in gate ? gate.items : gate.error);

// What an Accept over the stop code goes without, as sf accept's gate override lists it: over a
// ledger stop (review_churn, review_disputed) acceptFindings' unapplied with the ledger it writes;
// at the Fix round limit the ledger's open entries; an escalation nothing; any other stop the gate's
// items as written, or its error. count: how many (a gate's error is one).
export function acceptUnapplied(input: { code: string; ledger: readonly LedgerEntry[]; gate: GateRecord | undefined; iteration: number; at: string }): { unapplied: GateOverride['unapplied']; ledger?: LedgerEntry[]; count: number } {
  const counted = (unapplied: GateOverride['unapplied'], ledger?: LedgerEntry[]) => ({ unapplied, ...(ledger === undefined ? {} : { ledger }), count: typeof unapplied === 'string' ? 1 : unapplied.length });
  const { code, ledger, gate, iteration, at } = input;
  if (code === 'iteration_limit') {
    return counted(ledger.filter((entry) => entry.status === 'open').map((entry) => ({ id: entry.id, ...entryItem(entry) })));
  }
  if (LEDGER_STOPS.includes(code)) {
    const accepted = acceptFindings({ ledger, code: code as LedgerStop, iteration, gateItems: gate !== undefined && 'verdict' in gate ? withoutDropped(gate).items : [], at });
    return counted(accepted.unapplied, accepted.ledger);
  }
  return counted(code === 'escalated' ? [] : gateUnapplied(gate));
}

// What sf accept's gate override lists for the job's stop code (acceptUnapplied): the ledger read
// only where the count needs it (the Fix round limit, a ledger stop), and over a ledger stop the
// ledger with the findings the Accept settles as accepted risks written.
export async function overrideUnapplied(jobs: Pick<JobStore, 'readLedger' | 'writeLedger'>, job: Job, gate: GateRecord | undefined, code: string, at: string): Promise<GateOverride['unapplied']> {
  const ledger = code === 'iteration_limit' || LEDGER_STOPS.includes(code) ? await jobs.readLedger(job.workspace, job.ticket) : [];
  const accepted = acceptUnapplied({ code, ledger, gate, iteration: job.iteration, at });
  if (accepted.ledger !== undefined) {
    await jobs.writeLedger(job.workspace, job.ticket, accepted.ledger);
  }
  return accepted.unapplied;
}

// The iteration's verdict items, the ledger's drops aside, with who raised each: Claude's, then the gate's.
function verdictItems(review: ReviewRecord | undefined, gate: GateRecord | undefined): Array<{ item: ReviewItem; reviewer: string }> {
  const of = (record: ReviewRecord | GateRecord | undefined, reviewer: string) => (record !== undefined && 'verdict' in record ? withoutDropped(record).items.map((item) => ({ item, reviewer })) : []);
  return [...of(review, REVIEWER), ...of(gate, GATE_REVIEWER)];
}

const offeredEntry = (entry: LedgerEntry): boolean => OFFERED.includes(entry.status);
// An entry sf settle takes (src/stops.ts settleEntries): the churn card's Accept risk and Must fix.
const settledAlone = (entry: LedgerEntry): boolean => entry.status === 'escalated' || entry.status === 'contested';

// The findings of the stop, each once, in ledger order and then in the verdicts' order. Offered
// entries that say the same (sameText) are one finding, the first one's id; on the churn stop
// (perEntry), whose card settles one entry at a time (settle_ids), each entry sf settle takes keeps
// a finding of its own and the others that say the same join the first of those, under its id, so
// every one keeps its Accept risk and Must fix. An item that names or says the same as an offered
// entry is that entry's finding (an offered entry before a settled one).
function findingsOf(ledger: readonly LedgerEntry[], review: ReviewRecord | undefined, gate: GateRecord | undefined, perEntry: boolean): StopFinding[] {
  const found = new Map<string, StopFinding>();
  // Each offered entry's finding id.
  const alias = new Map<string, string>();
  const add = (id: string, item: { severity: Severity; path: string; problem: string; expected: string }, reviewer: string, extra: Pick<StopFinding, 'question' | 'dispute'>): void => {
    const known = found.get(id);
    found.set(id, known === undefined
      ? { id, severity: item.severity, reviewers: [reviewer], path: item.path, problem: item.problem, expected: item.expected ?? '', ...extra, initially_ticked: false }
      : {
        ...known, severity: SEVERITY_RANK[item.severity] > SEVERITY_RANK[known.severity] ? item.severity : known.severity,
        reviewers: known.reviewers.includes(reviewer) ? known.reviewers : [...known.reviewers, reviewer],
        question: known.question ?? extra.question, dispute: known.dispute ?? extra.dispute,
      });
  };
  const offered = ledger.filter(offeredEntry);
  const alone = (entry: LedgerEntry): boolean => perEntry && settledAlone(entry);
  for (const entry of offered) {
    if (alias.has(entry.id)) {
      continue;
    }
    const same = offered.filter((other) => !alias.has(other.id) && sameText(other, entry));
    const lead = same.find(alone) ?? entry;
    for (const each of [lead, ...same.filter((other) => other !== lead && !alone(other))]) {
      alias.set(each.id, lead.id);
      add(lead.id, each, each.reviewer, { question: each.status === 'escalated' ? each.response : null, dispute: each.dispute === null ? null : { ...each.dispute } });
    }
  }
  for (const { item, reviewer } of verdictItems(review, gate)) {
    const named = item.reopens?.trim() ?? '';
    const entry = (named === '' ? undefined : ledger.find((candidate) => candidate.id === named))
      ?? ledger.find((candidate) => alias.has(candidate.id) && sameText(candidate, item)) ?? ledger.find((candidate) => sameText(candidate, item));
    if (entry !== undefined && !alias.has(entry.id)) {
      // An entry settled otherwise: the user or the Implementer decided it.
      continue;
    }
    add(entry === undefined ? textId(item) : alias.get(entry.id)!, item, reviewer, { question: null, dispute: null });
  }
  return [...found.values()].map((each) => ({ ...each, initially_ticked: each.severity !== 'nit' }));
}

// The stop's findings and offer; null unless the job waits at a stop that shows them.
export function stopFindings(job: Job, facts: FindingFacts, now: Date): StopFindings | null {
  const code = shownStop(job, now);
  if (code === undefined) {
    return null;
  }
  const findings = findingsOf(facts.ledger, facts.review, facts.gate, code === 'review_churn');
  // The time it stopped: the job's updated_at on entering needs_human (src/explain.ts stopId).
  const stopId = digest([job.created_at, job.iteration, code, job.updated_at]);
  const acceptCount = acceptUnapplied({ code, ledger: facts.ledger, gate: facts.gate, iteration: job.iteration, at: job.updated_at }).count;
  const settledAll = buildStopFix({ ledger: facts.ledger, findings, stop_id: stopId, offer_id: '', selected: new Set(), note: '', at: job.updated_at, iteration: job.iteration });
  const earlierFixes = userFixItems(settledAll.ledger, job.iteration).items.length > 0;
  return {
    stop_id: stopId, offer_id: digest([stopId, findings, acceptCount, earlierFixes, facts.accept, facts.saved_fix]), accept_unapplied: acceptCount, earlier_fixes: earlierFixes,
    saved_fix: facts.saved_fix, findings,
  };
}

// The ledger after a batch: each offered finding's entry (one the ledger holds, else a new one after
// its highest id, raised in the job's iteration by its first reviewer) without a dispute, settled at
// at with the batch's stop and offer: a ticked one is the user's fix (user_fix, the note, asked in
// this iteration's Fix), any other an accepted risk. The offered entries findingsOf made one
// finding with it (sameText) are settled alike. Entries the offer does not hold keep their
// settlement. items: the ticked ones' entries, in the offer's order, as the Fix lists them.
export function buildStopFix(input: {
  ledger: readonly LedgerEntry[]; findings: readonly StopFinding[]; stop_id: string; offer_id: string; selected: ReadonlySet<string>; note: string; at: string; iteration: number;
}): { ledger: LedgerEntry[]; items: FixItem[] } {
  const { iteration, at, note, selected } = input;
  const ledger = input.ledger.map((entry) => ({ ...entry }));
  const batch = { stop_id: input.stop_id, offer_id: input.offer_id };
  const items: FixItem[] = [];
  const ids = new Set(input.findings.map((finding) => finding.id));
  let number = nextNumber(ledger);
  for (const finding of input.findings) {
    let index = ledger.findIndex((entry) => entry.id === finding.id);
    if (index < 0) {
      index = ledger.push({
        id: `R${number}`, iteration, reviewer: finding.reviewers[0] ?? REVIEWER, severity: finding.severity, path: finding.path, problem: finding.problem, expected: finding.expected,
        status: 'open', response: '', evidence: '', reopened: 0, asked: iteration, caused_by: '', dispute: null, settled: null,
      }) - 1;
      number += 1;
    }
    // The finding's entry, then the offered entries findingsOf made one finding with it.
    const twins = ledger.flatMap((entry, position) => (position !== index && !ids.has(entry.id) && offeredEntry(entry) && sameText(entry, finding) ? [position] : []));
    const fixed = selected.has(finding.id);
    for (const each of [index, ...twins]) {
      const entry = ledger[each]!;
      const settled: LedgerEntry = fixed
        ? { ...entry, severity: finding.severity, status: 'user_fix', dispute: null, asked: iteration, settled: { decision: 'fix', note, at, batch } }
        : { ...entry, severity: finding.severity, status: 'accepted_risk', dispute: null, settled: { decision: 'accept', note: BATCH_ACCEPT_NOTE, at, batch } };
      ledger[each] = settled;
      if (fixed) {
        items.push({ id: settled.id, item: entryItem(settled), userNote: note });
      }
    }
  }
  return { ledger, items };
}

// The batch's own checks, in sf serve and in the runner: needs_human at a stop whose findings the
// user settles in one batch (invalid_state); an offer id, the ids as distinct strings and a note of
// at most MAX_BATCH_NOTE characters without NUL (invalid_content).
export function checkBatch(job: Job, batch: StopBatch, now: Date): void {
  const code = job.state === 'needs_human' ? canonicalStop(job.error?.code, job.error?.message, now) : undefined;
  if (code === undefined || !FIX_CODES.includes(code)) {
    throw new FactoryError('invalid_state', `A batch of a stop's findings needs needs_human at ${FIX_CODES.join(', ')}; the job is ${job.state}${job.error?.code === undefined ? '' : ` (${job.error.code})`}.`);
  }
  const ids: unknown = batch.selected_ids;
  if (typeof batch.offer_id !== 'string' || batch.offer_id === '' || !Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
    throw new FactoryError('invalid_content', 'A batch needs offer_id and selected_ids, a list of finding ids.');
  }
  if (new Set(ids).size !== ids.length) {
    throw new FactoryError('invalid_content', 'A finding is ticked twice.');
  }
  const note = batch.note ?? '';
  if (typeof note !== 'string' || note.includes('\0') || note.length > MAX_BATCH_NOTE) {
    throw new FactoryError('invalid_content', `note must be text of at most ${MAX_BATCH_NOTE} characters.`);
  }
}

// What settleBatch reads and changes, under the job's lock: the job's files, the job now, the engine
// of its run (whether Accept applies depends on it) and the Execution's turns: a Fix saved and not
// applied goes on as saved (resumeFix: whether there was one), the user's Fix from the stop (fix),
// an escalation's go-on (goOn).
export interface BatchDeps {
  jobs: Pick<JobStore, 'readLedger' | 'writeLedger' | 'readReview' | 'readGate' | 'readLegacyFixIndex' | 'readFix' | 'appendEvent' | 'dir' | 'eventsPath'>;
  job(): Promise<Job>;
  engine(job: Job): JobFacts['engine'];
  turns: {
    resumeFix?(job: Job): Promise<boolean>;
    fix(job: Job, content: string, options: { ledger: LedgerEntry[]; fromStop: true; byUser: true }, note: { by: { command: 'settle'; actor: 'user' } }): Promise<unknown>;
    goOn(job: Job, ledger: LedgerEntry[]): Promise<JobState>;
  };
}

// The facts of the job's stop now: its ledger, its iteration's review and gate, why Accept is off
// as the job's actions say (src/stops.ts jobActions), and whether a Fix is saved and not applied
// (hasStagedFix, which reads only the legacy Fix index and the iteration's Fix).
export async function findingFacts(jobs: BatchDeps['jobs'], job: Job, engine: JobFacts['engine'], now: Date): Promise<FindingFacts> {
  const { workspace, ticket, iteration } = job;
  const ledger = await jobs.readLedger(workspace, ticket);
  const review = iteration > 0 ? await jobs.readReview(workspace, ticket, iteration) : undefined;
  const gate = iteration > 0 ? await jobs.readGate(workspace, ticket, iteration) : undefined;
  const accept = jobActions(job, { ledger, review, gate, engine }, now).availability.accept;
  return { ledger, review, gate, accept, saved_fix: await hasStagedFix(jobs as JobStore, job) };
}

// The batch in the runner, under the job's lock: the offer derived again from the job and its
// facts now; refused when it is not the page's (invalid_state: the stop, its findings, the
// Accept's count or availability changed), for an id it does not offer, and for no tick outside an
// escalation (invalid_content). A Fix saved and not applied goes on as saved. Otherwise the ticked
// findings become the user's fixes and the others accepted risks (buildStopFix), and the job goes
// on: with a tick, one Fix of exactly them (the user's, so no limit refuses it, and the limits'
// counts stay); without one, the ledger written, then the escalation's go-on (the earlier fixes,
// or the review again). One Settle per batch, recorded from the written ledger once it is written
// (in the Fix and the go-on: src/user-actions.ts recordBatchSettles), and here first, for a batch
// whose runner ended before its Settle was recorded.
export async function settleBatch(deps: BatchDeps, batch: StopBatch, now: Date): Promise<{ state: JobState }> {
  const job = await deps.job();
  const { workspace, ticket } = job;
  checkBatch(job, batch, now);
  const facts = await findingFacts(deps.jobs, job, deps.engine(job), now);
  await recordBatchSettles(deps.jobs, workspace, ticket, job.iteration, facts.ledger);
  const offer = stopFindings(job, facts, now);
  if (offer === null || offer.offer_id !== batch.offer_id) {
    throw new FactoryError('invalid_state', 'The stop changed since the page showed it: reload it and choose again.');
  }
  const offered = new Set(offer.findings.map((finding) => finding.id));
  const unknown = batch.selected_ids.find((id) => !offered.has(id));
  if (unknown !== undefined) {
    throw new FactoryError('invalid_content', `${unknown} is not a finding the stop offers.`);
  }
  if ((await deps.turns.resumeFix?.(job)) === true) {
    return { state: (await deps.job()).state };
  }
  const code = canonicalStop(job.error?.code, job.error?.message, now);
  if (batch.selected_ids.length === 0 && code !== 'escalated') {
    throw new FactoryError('invalid_content', 'Tick at least one finding to fix, or accept the risk.');
  }
  const at = now.toISOString();
  const built = buildStopFix({
    ledger: facts.ledger, findings: offer.findings, stop_id: offer.stop_id, offer_id: offer.offer_id, selected: new Set(batch.selected_ids), note: batch.note ?? '', at, iteration: job.iteration,
  });
  if (built.items.length === 0) {
    await deps.jobs.writeLedger(workspace, ticket, built.ledger);
    return { state: await deps.turns.goOn(job, built.ledger) };
  }
  const ids = built.items.map((item) => item.id).join(', ');
  const content = fixContent(`The user settled the stop (${job.error?.code}): ${ids} to fix.`, built.items, 'the user');
  await deps.turns.fix(job, content, { ledger: built.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
  return { state: (await deps.job()).state };
}
