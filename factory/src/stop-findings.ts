// Project the findings a stop offers and apply a user's batch under the job lock.
// The offer ID binds the batch to the stop, its findings and the Accept availability shown.
import { createHash } from 'node:crypto';
import { acceptFindings } from './accepted-findings.js';
import { FactoryError } from './errors.js';
import { hasStagedFix } from './fix-history.js';
import { GATE_REVIEWER } from './gate.js';
import type { GateOverride, GateRecord, Job, JobState, JobStore, ReviewRecord } from './jobs.js';
import { entryItem, type FixItem, type LedgerEntry, type LedgerStop, nextNumber, sameText, SEVERITY_RANK, userFixItems } from './ledger.js';
import { fixContent, oneLine, REVIEWER, type ReviewItem, type Severity } from './review.js';
import { canonicalStop, fixCodes, jobActions, settleCodes, type StopCode, withoutDropped } from './stops.js';
import { recordBatchSettles } from './user-actions.js';

export interface StopFinding {
  id: string;
  severity: Severity;
  reviewers: string[];
  path: string;
  problem: string;
  expected: string;
  // The Implementer's response when the entry is escalated.
  question: string | null;
  dispute: { reviewer: string; iteration: number; reason: string } | null;
  initially_ticked: boolean;
}

export interface StopFindings {
  stop_id: string;
  offer_id: string;
  accept_unapplied: number;
  // True if earlier user fixes would remain pending after accepting every offered finding.
  earlier_fixes: boolean;
  // A saved, unapplied Fix takes precedence over any selection, including an empty one.
  // A runner can stop after saving the Fix but before applying it.
  saved_fix: boolean;
  findings: StopFinding[];
}

// An empty accept reason means Accept is available.
export interface FindingFacts {
  ledger: readonly LedgerEntry[];
  review: ReviewRecord | undefined;
  gate: GateRecord | undefined;
  accept: string;
  saved_fix: boolean;
}

export interface StopBatch {
  offer_id: string;
  selected_ids: string[];
  note?: string;
}

const SHOWN: readonly StopCode[] = [...fixCodes(), ...settleCodes({ resumes: false })];
const FIX_CODES: readonly StopCode[] = fixCodes();
const LEDGER_STOPS: readonly string[] = ['review_churn', 'review_disputed'] satisfies LedgerStop[];
const OFFERED: readonly string[] = ['open', 'escalated', 'contested'];
export const BATCH_ACCEPT_NOTE = 'Accepted by stop selection.';
export const MAX_BATCH_NOTE = 2000;

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
// Use the same spacing and case rules as sameText so duplicates share an ID.
const textId = (item: { path: string; problem: string }): string => `F${digest([oneLine(item.path), oneLine(item.problem).toLowerCase()]).slice(0, 12)}`;

function shownStop(job: Job, now: Date): StopCode | undefined {
  const code = job.state === 'needs_human' ? canonicalStop(job.error?.code, job.error?.message, now) : undefined;
  return code !== undefined && SHOWN.includes(code) ? code : undefined;
}

const gateUnapplied = (gate: GateRecord | undefined): GateOverride['unapplied'] => (gate === undefined ? [] : 'verdict' in gate ? gate.items : gate.error);

// A gate error counts as one unapplied finding. At the round limit, even open nits count.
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

// Persist accepted risks before returning the override for a ledger stop.
export async function overrideUnapplied(jobs: Pick<JobStore, 'readLedger' | 'writeLedger'>, job: Job, gate: GateRecord | undefined, code: string, at: string): Promise<GateOverride['unapplied']> {
  const ledger = code === 'iteration_limit' || LEDGER_STOPS.includes(code) ? await jobs.readLedger(job.workspace, job.ticket) : [];
  const accepted = acceptUnapplied({ code, ledger, gate, iteration: job.iteration, at });
  if (accepted.ledger !== undefined) {
    await jobs.writeLedger(job.workspace, job.ticket, accepted.ledger);
  }
  return accepted.unapplied;
}

function verdictItems(review: ReviewRecord | undefined, gate: GateRecord | undefined): Array<{ item: ReviewItem; reviewer: string }> {
  const of = (record: ReviewRecord | GateRecord | undefined, reviewer: string) => (record !== undefined && 'verdict' in record ? withoutDropped(record).items.map((item) => ({ item, reviewer })) : []);
  return [...of(review, REVIEWER), ...of(gate, GATE_REVIEWER)];
}

const offeredEntry = (entry: LedgerEntry): boolean => OFFERED.includes(entry.status);
// Match the entries sf settle takes, so each keeps its own controls on the churn card.
const settledAlone = (entry: LedgerEntry): boolean => entry.status === 'escalated' || entry.status === 'contested';

// Keep a separate finding for each churn entry that sf settle takes, even with identical text.
// Other duplicates join the first such entry if present. A known reopens ID wins over text.
// With text alone, prefer an offered entry over a settled one.
function findingsOf(ledger: readonly LedgerEntry[], review: ReviewRecord | undefined, gate: GateRecord | undefined, perEntry: boolean): StopFinding[] {
  const found = new Map<string, StopFinding>();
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
      // A match to a settled entry is not offered again.
      continue;
    }
    add(entry === undefined ? textId(item) : alias.get(entry.id)!, item, reviewer, { question: null, dispute: null });
  }
  return [...found.values()].map((each) => ({ ...each, initially_ticked: each.severity !== 'nit' }));
}

// Null means the job is not at a stop that offers findings.
export function stopFindings(job: Job, facts: FindingFacts, now: Date): StopFindings | null {
  const code = shownStop(job, now);
  if (code === undefined) {
    return null;
  }
  const findings = findingsOf(facts.ledger, facts.review, facts.gate, code === 'review_churn');
  const stopId = digest([job.created_at, job.iteration, code, job.updated_at]);
  const acceptCount = acceptUnapplied({ code, ledger: facts.ledger, gate: facts.gate, iteration: job.iteration, at: job.updated_at }).count;
  const settledAll = buildStopFix({ ledger: facts.ledger, findings, stop_id: stopId, offer_id: '', selected: new Set(), note: '', at: job.updated_at, iteration: job.iteration });
  const earlierFixes = userFixItems(settledAll.ledger, job.iteration).items.length > 0;
  return {
    stop_id: stopId, offer_id: digest([stopId, findings, acceptCount, earlierFixes, facts.accept, facts.saved_fix]), accept_unapplied: acceptCount, earlier_fixes: earlierFixes,
    saved_fix: facts.saved_fix, findings,
  };
}

// Settle duplicate ledger entries along with the finding that represents them.
// Leave entries outside the offer untouched.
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

export interface BatchDeps {
  jobs: Pick<JobStore, 'readLedger' | 'writeLedger' | 'readReview' | 'readGate' | 'readLegacyFixIndex' | 'readFix' | 'appendEvent' | 'dir' | 'eventsPath'>;
  job(): Promise<Job>;
  turns: {
    resumeFix?(job: Job): Promise<boolean>;
    fix(job: Job, content: string, options: { ledger: LedgerEntry[]; fromStop: true; byUser: true }, note: { by: { command: 'settle'; actor: 'user' } }): Promise<unknown>;
    goOn(job: Job, ledger: LedgerEntry[]): Promise<JobState>;
  };
}

export async function findingFacts(jobs: BatchDeps['jobs'], job: Job, now: Date): Promise<FindingFacts> {
  const { workspace, ticket, iteration } = job;
  const ledger = await jobs.readLedger(workspace, ticket);
  const review = iteration > 0 ? await jobs.readReview(workspace, ticket, iteration) : undefined;
  const gate = iteration > 0 ? await jobs.readGate(workspace, ticket, iteration) : undefined;
  const accept = jobActions(job, { ledger, review, gate }, now).availability.accept;
  return { ledger, review, gate, accept, saved_fix: await hasStagedFix(jobs as JobStore, job) };
}

// Hold the job lock. Recover missing Settle events from the written ledger before checking the
// offer. A saved Fix uses its staged inputs.
export async function settleBatch(deps: BatchDeps, batch: StopBatch, now: Date): Promise<{ state: JobState }> {
  const job = await deps.job();
  const { workspace, ticket } = job;
  checkBatch(job, batch, now);
  const facts = await findingFacts(deps.jobs, job, now);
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
  // A user-selected Fix bypasses the stalled-round check and leaves its counters alone.
  const ids = built.items.map((item) => item.id).join(', ');
  const content = fixContent(`The user settled the stop (${job.error?.code}): ${ids} to fix.`, built.items, 'the user');
  await deps.turns.fix(job, content, { ledger: built.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
  return { state: (await deps.job()).state };
}
