// The evidence of the review round a settlement stands on: its capture, its saved verdicts and its stop's decision row,
// read back and compared (roundProof), whether a round prepared again reads the same reviewers' records (roundRecords),
// and the same round checked again before its outcome is applied (keptLedger, admittedNow).
import { DECISIONS_FILE, type DecisionRow, iterationPath } from '../decision-records.js';
import { readOwnFile } from '../decision-settings.js';
import { FACTORY_PROBLEMS, type LedgerEntry, ruleItems, verdictTarget } from '../ledger.js';
import { acceptedBefore, eachRecord, type ReviewItem, unacceptedItems } from '../review.js';
import { itemFinding, type ResultFinding, type Scrub } from '../review-results.js';
import type { ReviewerStep } from '../review-result-store.js';
import { shareItems } from '../round.js';
import { REVIEW_ROUND_CHILDREN, type ReviewRoundInputV1, type RoundChildV1 } from '../workflow-review-input.js';
import type { PreparedRound } from './review-round.js';
import { latestRound } from './workflow-dispatch-adapters.js';
import { attemptProved } from './workflow-continuations.js';
import type { Job, JobStore } from '../jobs.js';
import { canonical } from '../workflow-snapshot.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { digestOf } from './continuation-journal.js';
import type { ContinuationRecord } from '../workflow-checkpoint-schema.js';
import { readInput } from '../continuation-inputs.js';
import { jobUserMessages } from '../job-stream.js';
import { filesOfTree } from '../patch.js';
import { type DeltaReads, dropOutside, judgedChange } from '../review-delta.js';
import { DISPUTED } from './workflow-dispute-settlement.js';
import { sha256 } from './continuation-effects.js';

// The evidence a dispute's settlement stands on (src/execution/workflow-dispute-settlement.ts): the
// capture of the round that stopped, with its cited reviewer results.
export type Captured = NonNullable<Awaited<ReturnType<typeof latestRound>>>;
export type Proof = { captured: Captured } | { reason: string };
type SavedVerdict = { result_attempt?: { id?: unknown }; dropped?: ReviewItem[]; items?: ReviewItem[]; accepted_sensitive?: string[] };

// A finding as two records of it are compared: who raised it aside.
const plain = ({ source: _source, ...finding }: ResultFinding): string => canonical(finding);

// A reviewer's record as the job store writes it.
const written = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`;
const isItem = (item: ReviewItem | null): boolean => [item?.path, item?.problem, item?.expected, item?.reopens ?? ''].every((text) => typeof text === 'string'); // one it can read back

// The files and digests the decision row of the iteration's last review stop recorded (none: a row
// that was never written); unreadable when the rows cannot be read, or one that does not parse could
// be that row.
async function stopRow(jobs: JobStore, job: Job): Promise<ReadonlyMap<string, string> | 'unreadable'> {
  let text: string | undefined;
  try {
    text = await readOwnFile(join(jobs.dir(job.workspace, job.ticket), DECISIONS_FILE));
  } catch (error) {
    console.error(error);
    return 'unreadable';
  }
  for (const line of (text ?? '').split('\n').filter((each) => each !== '').reverse()) {
    let row: DecisionRow;
    try {
      row = JSON.parse(line) as DecisionRow;
    } catch { // the row looked for may be this one
      return 'unreadable';
    }
    if (row.iteration === job.iteration && row.from === 'awaiting_review' && row.to === 'needs_human') {
      return new Map((row.results ?? []).map(({ path, sha256: digest }) => [path, digest]));
    }
  }
  return new Map();
}

// The items a reviewer's record marks dropped since the stop recorded it, when the round was judged
// again; undefined unless each is an item and the record without them is the stop's (its digest).
function droppedSince(text: string, record: SavedVerdict, digest: string, child: RoundChildV1, scrub: Scrub): ReviewItem[] | undefined {
  const { dropped, ...rest } = record;
  if (sha256(text) === digest || !Array.isArray(dropped) || !dropped.every(isItem)) {
    return sha256(text) === digest ? [] : undefined;
  }
  const known = child.dropped.map(({ finding }) => plain(finding));
  const before = dropped.filter((item) => known.includes(plain(itemFinding(item, '', scrub))));
  return [rest, { ...record, dropped: before }].some((each) => sha256(written(each)) === digest) ? dropped.filter((item) => !before.includes(item)) : undefined;
}

// A reviewer's record (name) proved by the stop's digest, and its droppedSince.
interface ProvedVerdict { step: ReviewerStep; name: string; child: RoundChildV1; record: SavedVerdict; since: ReviewItem[] }

// The first record with an item dropped since the stop that no settlement explains: one that names an
// accepted risk of the ledger, itself or, one of the Claude review's, by its copy merged with the gate's
// items (shareItems, on what the delta left of both): the gate's twin may name the entry for it.
function unexplained(verdicts: readonly ProvedVerdict[], ledger: LedgerEntry[], scrub: Scrub): ProvedVerdict | undefined {
  const judged = (step: ReviewerStep): ReviewItem[] => verdicts.filter((each) => each.step === step).flatMap(({ child, record }) =>
    (record.items ?? []).filter((item) => !child.dropped.some(({ finding, reason }) => reason === 'delta' && plain(finding) === plain(itemFinding(item, '', scrub)))));
  const accepted = (item: ReviewItem, factory = false): boolean => verdictTarget(ledger, item, factory)?.status === 'accepted_risk';
  const merged = [...shareItems(judged('claude_review'), judged('codex_gate'), ledger).original].filter(([copy]) => accepted(copy)).map(([, item]) => canonical(item));
  return verdicts.find(({ step, since }) => !since.every((item) => accepted(item) || accepted(item, true) || (step === 'claude_review' && merged.includes(canonical(item)))));
}
const notStopped = ({ step, name }: Pick<ProvedVerdict, 'step' | 'name'>): Proof => ({ reason: `the ${step} verdict (${name}) is not the one of the stopped round` });

// Two captures of one round: the gate's place and each reviewer's part and result the same.
const sameRound = (a: ReviewRoundInputV1, b: ReviewRoundInputV1): boolean => {
  const form = ({ place, children }: ReviewRoundInputV1): string => canonical([place, ...REVIEW_ROUND_CHILDREN.map((step) => [children[step].eligibility, children[step].result_attempt, children[step].status])]);
  return form(a) === form(b);
};

// The evidence of a stopped round (attempt), as its stop recorded it: its capture, and the review.json
// and gate.json of each reviewer result the capture cites, all by the digests in the stop's decision
// row (none recorded: no proof, since a result keeps neither what an item reopens or was caused by nor
// the accepted paths); each of those results the one bound to the round's child, read back; the round
// prepared again reading the findings it holds (inputsKept).
export async function roundProof(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, attempt: string, scrub: Scrub): Promise<Proof> {
  const row = await stopRow(jobs, job);
  if (row === 'unreadable') {
    return { reason: 'the record of the stop (decisions.jsonl) cannot be read' };
  }
  const named = [...row.keys()].map((path) => basename(path)).find((name) => name.startsWith('review-round-'));
  if (named === undefined) {
    return { reason: 'the record of the stop (decisions.jsonl) names no saved review round' };
  }
  const latest = await latestRound(jobs, job);
  const captured = await latestRound(jobs, job, named);
  if (captured === undefined || latest === undefined || captured.round.classic.code !== DISPUTED || row.get(captured.path) !== captured.sha256 || !sameRound(captured.round, latest.round)) {
    return { reason: 'the saved review round is missing, changed or not the one that stopped' };
  }
  const children = checkpoint.joins?.[attempt]?.childAttempts ?? {};
  const ledger = await jobs.readLedger(job.workspace, job.ticket);
  const verdicts: ProvedVerdict[] = [];
  for (const [step, name] of [['claude_review', 'review.json'], ['codex_gate', 'gate.json']] as const) {
    const path = captured.citedPaths[step];
    const child = captured.round.children[step];
    const bound = checkpoint.attempts[children[step] ?? '']?.resultRef;
    if (path === undefined && bound === undefined) {
      continue; // no part of the round: a record of it is never used (roundRecords)
    }
    if (path === undefined || bound?.path !== path) {
      return { reason: `the ${step} result is not the one bound to the stopped round` };
    }
    const digest = row.get(iterationPath(job.iteration, name));
    if (digest === undefined) {
      return { reason: `the record of the stop holds no digest of the ${step} verdict (${name})` };
    }
    const text = await readOwnFile(join(jobs.iterationDir(job.workspace, job.ticket, job.iteration), name)).catch(() => undefined);
    let record: SavedVerdict | null | undefined;
    try {
      record = text === undefined ? undefined : JSON.parse(text) as SavedVerdict | null;
    } catch { // a record cut off is no proof, nor is null below
      record = undefined;
    }
    const since = !record || record.result_attempt?.id !== child.result_attempt?.id ? undefined : droppedSince(text!, record, digest, child, scrub);
    if (since === undefined) {
      return notStopped({ step, name });
    }
    verdicts.push({ step, name, child, record: record!, since });
  }
  const changed = unexplained(verdicts, ledger, scrub);
  if (changed !== undefined || !(await inputsKept(jobs, job, verdicts, ledger, scrub))) {
    return changed !== undefined ? notStopped(changed) : { reason: 'the iteration\'s meta.json no longer gives the findings of the stopped round' };
  }
  return (await attemptProved(jobs.dir(job.workspace, job.ticket), { ...checkpoint, position: { ...checkpoint.position, attempt } })) ? { captured } : { reason: 'a bound reviewer result changed or is missing' };
}

// Whether a round prepared again reads exactly the reviewers' records its capture proved: every
// eligible reviewer's, and no other (a record of a reviewer that took no part, left by another run or
// for a gate turned on since).
export const roundRecords = ({ round: { children }, citedPaths }: Captured, prepared: PreparedRound): boolean =>
  ([['claude_review', prepared.stored], ['codex_gate', prepared.storedGate]] as const).every(([step, stored]) => (children[step].eligibility === 'eligible' && citedPaths[step] !== undefined) === (stored !== undefined));

// Whether a round prepared again would read of each proved verdict what its capture holds of it, from
// the iteration's meta.json as it is now (its judged files, its delta, its rule checks), as
// ReviewsPart's unaccepted and withinDelta read it: the factory's own findings (marked paths, rule
// checks), which no reviewer's record keeps, none missing but those of a risk accepted since and none
// that the round did not have; and the same items of the reviewer left out as outside the delta.
async function inputsKept(jobs: JobStore, job: Job, verdicts: ReadonlyArray<{ child: RoundChildV1; record: SavedVerdict }>, ledger: readonly LedgerEntry[], scrub: Scrub): Promise<boolean> {
  const { workspace, ticket, iteration } = job;
  const meta = (n: number): ReturnType<JobStore['readMeta']> => jobs.readMeta(workspace, ticket, n);
  const files = (await judgedChange(iteration, meta)) ?? [];
  const checks = await meta(iteration).then((read) => read.rule_checks, () => undefined);
  const before = await acceptedBefore(iteration, (n) => eachRecord(() => jobs.readReview(workspace, ticket, n), () => jobs.readGate(workspace, ticket, n)));
  const byUser = ledger.filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem)).map((entry) => entry.path);
  // What dropOutside reads of these: it compares no trees and records nothing.
  const reads = { meta, messages: () => jobUserMessages(jobs, workspace, ticket), filesOf: (tree: string, paths: string[]) => filesOfTree(job.worktree ?? '', tree, paths) } as Partial<DeltaReads> as DeltaReads;
  const texts = (items: ReviewItem[]): string[] => items.map((item) => plain(itemFinding(item, '', scrub)));
  for (const { child, record: { items = [], accepted_sensitive: accepted = [] } } of verdicts) {
    const given = (user: string[], risks: readonly LedgerEntry[]): string[] =>
      texts([...unacceptedItems(files, [...accepted, ...user, ...(job.quick_fix?.accepted ?? [])], before), ...ruleItems(checks, files.map(({ path }) => path), risks)]);
    const own = child.findings.filter(({ source }) => source === 'factory').map(plain);
    const known = [...own, ...child.dropped.map(({ finding }) => plain(finding))];
    const all = given([], []);
    const outside = child.dropped.filter(({ reason }) => reason === 'delta').map(({ finding }) => plain(finding));
    if (!own.every((finding) => all.includes(finding)) || !given(byUser, ledger).every((finding) => known.includes(finding))
      || canonical(texts((await dropOutside(job, items, reads)).dropped)) !== canonical(outside)) {
      return false;
    }
  }
  return true;
}

// What a settlement's handoff stands on beside the reviewers' records, saved with it: the tree the
// reviewers read, and a digest of the stopped round's capture and of what the factory's own findings
// are made from (the iteration's meta.json: its tree, files with their marks, delta and rule checks).
export interface Admitted { tree: string; evidence_sha256: string }

// The job's ledger against its settlement's saved ones (its ledger effects' inputs), with the settled
// ledger and what it was admitted on: a file that is missing, or back at what an effect's write came
// from, is written again from the last effect's saved input. kept: it is that ledger, or a later
// recorded effect's; false for any other (now: its digest, null when it cannot be read), left as
// it is. LEDGER_CHANGED: why nothing goes on over one.
export async function keptLedger(jobs: JobStore, job: Job, record: ContinuationRecord): Promise<{ settled: LedgerEntry[]; admitted: Admitted | undefined; kept: boolean; now: string | null }> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const effects = record.intent!.effects.filter((effect) => effect.kind === 'ledger');
  const saved = await Promise.all(effects.map((effect) => readInput<{ prior_sha256: string; ledger: LedgerEntry[]; unapplied?: Admitted[] }>(dir, 'ledger', effect.input_sha256!)));
  const { ledger: settled, unapplied, prior_sha256: prior } = saved[0]!;
  const last = Math.max(0, effects.findLastIndex((effect) => effect.done));
  const digests = saved.map((each) => digestOf(each.ledger));
  const missing = !existsSync(join(dir, 'ledger.json'));
  const current = missing ? null : await jobs.readLedger(job.workspace, job.ticket).then(digestOf, (error: unknown) => (console.error(error), null));
  const kept = current !== null && digests.slice(last).includes(current);
  const lost = !kept && (missing || (current !== null && [prior, ...digests.slice(0, last)].includes(current)));
  await (lost ? jobs.writeLedger(job.workspace, job.ticket, saved[last]!.ledger) : undefined);
  return { settled, admitted: unapplied?.[0], kept: kept || lost, now: lost ? digests[last]! : current };
}
export const LEDGER_CHANGED = 'the ledger is neither the settled one nor one it was written from';

// Whether a gate's record of the iteration is of its last saved round: one another run left, or one
// written beside a round without the gate, is not.
export async function judgedByGate(jobs: JobStore, job: Job, gate: { result_attempt?: { path: string } } | undefined): Promise<boolean> {
  return gate?.result_attempt !== undefined && (await latestRound(jobs, job))?.citedPaths.codex_gate === gate.result_attempt.path;
}

// Those of the iteration as its records and its capture are now; undefined without a recorded tree.
export async function admittedNow(jobs: JobStore, job: Job, captured: Captured): Promise<Admitted | undefined> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (meta?.commit_tree === undefined || meta.base_commit !== job.base_commit) {
    return undefined;
  }
  const { commit_tree: tree, base_commit, changed_files, files, delta, rule_checks } = meta;
  return { tree, evidence_sha256: sha256(canonical(JSON.parse(JSON.stringify([captured.path, captured.sha256, tree, base_commit, changed_files, files ?? null, delta ?? null, rule_checks ?? null])))) };
}
