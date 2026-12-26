// Verify the evidence behind a stopped review round before applying a settlement.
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

export type Captured = NonNullable<Awaited<ReturnType<typeof latestRound>>>;
export type Proof = { captured: Captured } | { reason: string };
type SavedVerdict = { result_attempt?: { id?: unknown }; dropped?: ReviewItem[]; items?: ReviewItem[]; accepted_sensitive?: string[] };

const plain = ({ source: _source, ...finding }: ResultFinding): string => canonical(finding);

// Match the job store's JSON format for digest comparison.
const written = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`;
const isItem = (item: ReviewItem | null): boolean => [item?.path, item?.problem, item?.expected, item?.reopens ?? ''].every((text) => typeof text === 'string');

// A malformed row may be the stop. An empty map means no evidence was recorded for it.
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
    } catch { // This malformed row may be the stop.
      return 'unreadable';
    }
    if (row.iteration === job.iteration && row.from === 'awaiting_review' && row.to === 'needs_human') {
      return new Map((row.results ?? []).map(({ path, sha256: digest }) => [path, digest]));
    }
  }
  return new Map();
}

// A later decision can add drops. Recover the stopped record using the capture and verify
// its digest before trusting those changes.
function droppedSince(text: string, record: SavedVerdict, digest: string, child: RoundChildV1, scrub: Scrub): ReviewItem[] | undefined {
  const { dropped, ...rest } = record;
  if (sha256(text) === digest || !Array.isArray(dropped) || !dropped.every(isItem)) {
    return sha256(text) === digest ? [] : undefined;
  }
  const known = child.dropped.map(({ finding }) => plain(finding));
  const before = dropped.filter((item) => known.includes(plain(itemFinding(item, '', scrub))));
  return [rest, { ...record, dropped: before }].some((each) => sha256(written(each)) === digest) ? dropped.filter((item) => !before.includes(item)) : undefined;
}

interface ProvedVerdict { step: ReviewerStep; name: string; child: RoundChildV1; record: SavedVerdict; since: ReviewItem[] }

// A gate item merged with a Claude item can identify the accepted risk for both.
function unexplained(verdicts: readonly ProvedVerdict[], ledger: LedgerEntry[], scrub: Scrub): ProvedVerdict | undefined {
  const judged = (step: ReviewerStep): ReviewItem[] => verdicts.filter((each) => each.step === step).flatMap(({ child, record }) =>
    (record.items ?? []).filter((item) => !child.dropped.some(({ finding, reason }) => reason === 'delta' && plain(finding) === plain(itemFinding(item, '', scrub)))));
  const accepted = (item: ReviewItem, factory = false): boolean => verdictTarget(ledger, item, factory)?.status === 'accepted_risk';
  const merged = [...shareItems(judged('claude_review'), judged('codex_gate'), ledger).original].filter(([copy]) => accepted(copy)).map(([, item]) => canonical(item));
  return verdicts.find(({ step, since }) => !since.every((item) => accepted(item) || accepted(item, true) || (step === 'claude_review' && merged.includes(canonical(item)))));
}
const notStopped = ({ step, name }: Pick<ProvedVerdict, 'step' | 'name'>): Proof => ({ reason: `the ${step} verdict (${name}) is not the one of the stopped round` });

const sameRound = (a: ReviewRoundInputV1, b: ReviewRoundInputV1): boolean => {
  const form = ({ place, children }: ReviewRoundInputV1): string => canonical([place, ...REVIEW_ROUND_CHILDREN.map((step) => [children[step].eligibility, children[step].result_attempt, children[step].status])]);
  return form(a) === form(b);
};

// Require the stop row's verdict digests. Unified findings alone cannot prove which paths
// the reviewers accepted or which entries they intended to reopen.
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
      continue; // No attempt to prove. roundRecords enforces absence on replay.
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
    } catch { // Malformed JSON cannot prove the verdict.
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

// Reject stray verdicts from reviewers the capture did not cite, such as a gate enabled later.
export const roundRecords = ({ round: { children }, citedPaths }: Captured, prepared: PreparedRound): boolean =>
  ([['claude_review', prepared.stored], ['codex_gate', prepared.storedGate]] as const).every(([step, stored]) => (children[step].eligibility === 'eligible' && citedPaths[step] !== undefined) === (stored !== undefined));

// Rebuild factory findings from current metadata because verdict records omit them.
// Allow findings waived by settlement, and require the same delta drops.
async function inputsKept(jobs: JobStore, job: Job, verdicts: ReadonlyArray<{ child: RoundChildV1; record: SavedVerdict }>, ledger: readonly LedgerEntry[], scrub: Scrub): Promise<boolean> {
  const { workspace, ticket, iteration } = job;
  const meta = (n: number): ReturnType<JobStore['readMeta']> => jobs.readMeta(workspace, ticket, n);
  const files = (await judgedChange(iteration, meta)) ?? [];
  const checks = await meta(iteration).then((read) => read.rule_checks, () => undefined);
  const before = await acceptedBefore(iteration, (n) => eachRecord(() => jobs.readReview(workspace, ticket, n), () => jobs.readGate(workspace, ticket, n)));
  const byUser = ledger.filter((entry) => entry.status === 'accepted_risk' && FACTORY_PROBLEMS.includes(entry.problem)).map((entry) => entry.path);
  // dropOutside only reads meta, messages and filesOf.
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

// The digest binds the capture to the metadata used to rebuild factory findings on replay.
export interface Admitted { tree: string; evidence_sha256: string }

// If the ledger is missing or matches an older saved state, restore the latest completed write
// or the first planned write. Keep later saved states. Unknown or unreadable content blocks replay.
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

export async function judgedByGate(jobs: JobStore, job: Job, gate: { result_attempt?: { path: string } } | undefined): Promise<boolean> {
  return gate?.result_attempt !== undefined && (await latestRound(jobs, job))?.citedPaths.codex_gate === gate.result_attempt.path;
}

// A settlement needs a recorded tree on the job's current base.
export async function admittedNow(jobs: JobStore, job: Job, captured: Captured): Promise<Admitted | undefined> {
  const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (meta?.commit_tree === undefined || meta.base_commit !== job.base_commit) {
    return undefined;
  }
  const { commit_tree: tree, base_commit, changed_files, files, delta, rule_checks } = meta;
  return { tree, evidence_sha256: sha256(canonical(JSON.parse(JSON.stringify([captured.path, captured.sha256, tree, base_commit, changed_files, files ?? null, delta ?? null, rule_checks ?? null])))) };
}
