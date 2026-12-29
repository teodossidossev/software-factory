// What the Codex gate and the Claude review ran, found and used, and what only one of them saw, from
// the records that jobs keep.
// ADR 0006 says what a run and a serious finding are, when a finding is fixed and which are compared.
// The answer has counts and amounts only, never the text or the path of a finding.
import { type CostEntry, costOf } from './job-cost.js';
import type { JobStore } from './jobs.js';
import { isFactoryProblem, isSimplification, type LedgerEntry, sameText } from './ledger.js';
import { iterationResults, type StemmedResults } from './review-result-store.js';
import { REVIEW_FAILURE_REASONS, type ReviewResult } from './review-results.js';
import { oneLine, type ReviewItem } from './review.js';
import { shareItems } from './round.js';

// In the order of the rows.
export const REVIEW_CHECKS = ['codex_gate', 'claude_review'] as const;
export type ReviewCheck = (typeof REVIEW_CHECKS)[number];
export type CheckAmount = 'usd' | 'tokens' | 'seconds';

export interface ReviewCheckRow {
  id: ReviewCheck;
  // Attempts that ended with a verdict or failed, and those of them that failed.
  runs: number;
  failed: number;
  // Findings rated blocker or major. fixed, dropped, open and unknown add up to it.
  serious: number;
  fixed: number;
  // The fixed ones that no answer of the Implementer proves.
  inferred: number;
  dropped: number;
  open: number;
  unknown: number;
  // The serious findings of compared rounds that only this review saw. low has those in files where the
  // other found nothing serious, high also those that it may have described in other words.
  only: { low: number; high: number };
  // Null when nothing of it is known. The Codex gate has no dollars and the Claude review no tokens.
  usd: number | null;
  tokens: number | null;
  seconds: number | null;
  // The amounts that an attempt of the period lacks. An attempt file that cannot be read has no day and
  // adds none.
  at_least: CheckAmount[];
}

type FindingEnd = 'fixed' | 'inferred' | 'dropped' | 'open' | 'unknown';

interface CheckAttempt {
  check: ReviewCheck;
  at: string;
  // Null for an attempt that is no run. What it used still counts.
  run: 'verdict' | 'failed' | null;
  // Null for the Codex gate, which has no dollars. The sum of a row comes from the job's costs, and
  // this only says whether a part of it is missing.
  usd: number | null;
  // Input plus output of the Codex gate. Input includes cached input.
  tokens: number | null;
  seconds: number | null;
}

interface CheckFinding {
  check: ReviewCheck;
  // The end of the round's record in which the reviewer first rated it serious.
  at: string | null;
  end: FindingEnd;
  // Whether only this reviewer saw it: surely, or perhaps, because the other raised something serious
  // in a file of it. Null when both saw it or its round is not compared.
  only: 'surely' | 'perhaps' | null;
}

export interface JobReviewChecks {
  attempts: CheckAttempt[];
  findings: CheckFinding[];
  // The end of the later verdict of each round in which both reviews gave one with a readable end. Only
  // these rounds are compared.
  compared: string[];
}

// One entry of a round record's items. A nit raises nothing, but a ledger entry can be its own.
interface RoundItem extends ReviewItem {
  check: ReviewCheck;
  round: number;
  at: string | null;
  serious: boolean;
  reopens: string;
}

const STEMS: Readonly<Record<ReviewCheck, string>> = { codex_gate: 'gate', claude_review: 'review' };
// An attempt ID begins with the UTC start, yyyymmddThhmmssmmmZ.
const ATTEMPT_START = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z.*$/;
// How the response begins in ledgers without fixed_by_clean.
const SETTLED_BY_CLEAN = 'Settled by the clean';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const isoOf = (ms: number): string | null => (Number.isNaN(new Date(ms).getTime()) ? null : new Date(ms).toISOString());

// Zero tokens mean that Codex reported none.
function usedTokens(tokens: unknown): number | null {
  return isObject(tokens) && isCount(tokens.input) && isCount(tokens.output) && tokens.input + tokens.output > 0 ? tokens.input + tokens.output : null;
}

function runOf({ status, reason }: Pick<ReviewResult, 'status' | 'reason'>): CheckAttempt['run'] {
  if (status === 'pass' || status === 'findings') {
    return 'verdict';
  }
  return status === 'fail' && !(REVIEW_FAILURE_REASONS as readonly unknown[]).includes(reason) ? 'failed' : null;
}

// An attempt without a known end belongs to no period and is left out.
function fromFile(check: ReviewCheck, result: ReviewResult): CheckAttempt[] {
  const { cost_usd: usd, tokens, seconds } = result.metrics;
  const at = seconds === null ? null : isoOf(Date.parse(result.attempt.replace(ATTEMPT_START, '$1-$2-$3T$4:$5:$6.$7Z')) + seconds * 1000);
  return at === null ? [] : [{ check, at, run: runOf(result), usd: costOf(usd), tokens: usedTokens(tokens), seconds }];
}

// The store parses a record without checking its fields.
const hasVerdict = (record: Record<string, unknown>): boolean => record.verdict === 'clean' || record.verdict === 'fix';

// A failed review leaves a record with an error and no verdict. Any other record without a known
// verdict is broken and no attempt.
function fromRecord(check: ReviewCheck, record: unknown): CheckAttempt[] {
  if (!isObject(record) || !(hasVerdict(record) || (!('verdict' in record) && 'error' in record))) {
    return [];
  }
  const end = Date.parse(textOf(record.ended_at));
  const at = isoOf(end);
  const seconds = (end - Date.parse(textOf(record.started_at))) / 1000;
  return at === null ? [] : [{
    check, at, run: hasVerdict(record) ? 'verdict' : 'failed', usd: costOf(record.cost_usd), tokens: usedTokens(record.tokens), seconds: isCount(seconds) ? seconds : null,
  }];
}

// The round's record stands in only when the folder was listed and has no attempt file of the review,
// not even one that cannot be read.
function attemptsOf(check: ReviewCheck, files: StemmedResults, record: unknown): CheckAttempt[] {
  const own = ({ stem }: { stem: string }): boolean => stem === STEMS[check];
  const results = files.results.filter(own);
  if (results.length > 0 || files.failed.some(own) || files.unlisted) {
    return results.flatMap(({ result }) => fromFile(check, result));
  }
  return fromRecord(check, record);
}

// Undefined without a verdict and its items: such a record does not say what the reviewer raised.
function verdictOf(check: ReviewCheck, round: number, record: unknown): { at: string | null; items: RoundItem[] } | undefined {
  if (!isObject(record) || !hasVerdict(record) || !Array.isArray(record.items)) {
    return undefined;
  }
  const at = isoOf(Date.parse(textOf(record.ended_at)));
  const items = record.items.filter(isObject).map((item): RoundItem => {
    const severity = item.severity === 'blocker' || item.severity === 'major' ? item.severity : 'nit';
    return {
      check, round, at, serious: severity !== 'nit', severity, path: textOf(item.path), problem: textOf(item.problem), expected: textOf(item.expected), reopens: textOf(item.reopens).trim(),
    };
  });
  return { at, items };
}

const samePath = (a: { path: string }, b: { path: string }): boolean => sameText({ path: a.path, problem: '' }, { path: b.path, problem: '' });
const numberOf = (entry: LedgerEntry): number => Number(entry.id.slice(1));
const newest = (entries: readonly LedgerEntry[]): LedgerEntry | undefined => [...entries].sort((a, b) => b.iteration - a.iteration || numberOf(b) - numberOf(a))[0];

// The ledger entry of each item that has one. A reopening replaces the words of its entry, so the last
// step joins the one serious item and the one entry that a round leaves at a path. The ledger has one
// entry for what both reviewers raised in the same words, so one item of each with the same words is
// one item there. Two items of one reviewer never are.
function entriesOf(items: readonly RoundItem[], ledger: readonly LedgerEntry[]): Map<RoundItem, LedgerEntry> {
  const usable = ledger.filter((entry) => !isFactoryProblem(entry.problem) && !isSimplification(entry));
  const found = new Map<RoundItem, LedgerEntry>();
  for (const item of items) {
    const entry = usable.find(({ id }) => id === item.reopens) ?? newest(usable.filter((each) => each.iteration <= item.round && sameText(each, item)));
    if (entry !== undefined) {
      found.set(item, entry);
    }
  }
  const left = items.filter((item) => item.serious && !found.has(item));
  const joined = left.flatMap((item): Array<[RoundItem, LedgerEntry]> => {
    const here = left.filter((other) => other.round === item.round && samePath(other, item));
    const isOne = here.every((other) => sameText(other, item)) && new Set(here.map(({ check }) => check)).size === here.length;
    const taken = new Set(items.filter((other) => other.round === item.round).map((other) => found.get(other)));
    const free = usable.filter((entry) => entry.iteration === item.round && samePath(entry, item) && !taken.has(entry));
    return isOne && free.length === 1 ? [[item, free[0]!]] : [];
  });
  return new Map([...found, ...joined]);
}

// Without a ledger only the items themselves tell which of them are one finding.
function alike(items: readonly RoundItem[]): RoundItem[][] {
  let groups: RoundItem[][] = [];
  for (const item of items) {
    const same = groups.filter((group) => group.some((other) => other.check === item.check && ((item.reopens !== '' && other.reopens === item.reopens) || sameText(other, item))));
    groups = [...groups.filter((group) => !same.includes(group)), [...same.flat(), item]];
  }
  return groups;
}

// raised is the last round in which a reviewer rated the finding serious, read are the rounds with a
// verdict whose items are known.
function endOf(entry: LedgerEntry, raised: number, read: readonly number[], ended: boolean): FindingEnd {
  switch (entry.status) {
    case 'fixed':
      return entry.fixed_by_clean !== undefined || entry.response.startsWith(SETTLED_BY_CLEAN) ? 'inferred' : 'fixed';
    case 'contested':
    case 'accepted_risk':
    case 'left':
      return 'dropped';
    case 'escalated':
      return ended ? 'dropped' : 'open';
    case 'open':
    case 'user_fix':
      return read.some((round) => round > raised) ? 'inferred' : ended ? 'dropped' : 'open';
  }
}

// The file of an item: its path without the line, range or column that can stand behind the name.
const fileOf = ({ path }: RoundItem): string => oneLine(path).replace(/:[0-9]+(?:-[0-9]+|:[0-9]+)?$/, '');

// own are the items of a finding in the round in which its reviewer first rated it serious, a nit too, and
// others all items of the other reviewer there. isOne says whether two items have one ledger entry. What a
// joint round takes as one item is one too, also without a ledger.
function onlyOf(own: readonly RoundItem[], others: readonly RoundItem[], isOne: (a: RoundItem, b: RoundItem) => boolean, ledger: readonly LedgerEntry[]): CheckFinding['only'] {
  const isShared = (item: RoundItem, other: RoundItem): boolean => {
    const [claude, gate] = item.check === 'claude_review' ? [item, other] : [other, item];
    return isOne(item, other) || shareItems([claude], [gate], [...ledger]).shared.size > 0;
  };
  if (own.some((item) => others.some((other) => isShared(item, other)))) {
    return null;
  }
  const files = new Set(others.filter(({ serious }) => serious).map(fileOf));
  return own.some((item) => files.has(fileOf(item))) ? 'perhaps' : 'surely';
}

function findingsOf(items: readonly RoundItem[], ledger: readonly LedgerEntry[] | undefined, read: readonly number[], compared: ReadonlySet<number>, ended: boolean): CheckFinding[] {
  const serious = items.filter((item) => item.serious);
  const entries = ledger === undefined ? new Map<RoundItem, LedgerEntry>() : entriesOf(items, ledger);
  const isOne = (a: RoundItem, b: RoundItem): boolean => entries.has(a) && entries.get(a) === entries.get(b);
  const finding = (group: readonly RoundItem[], end: FindingEnd): CheckFinding => {
    const first = group.reduce((a, b) => (b.round < a.round ? b : a));
    const here = items.filter(({ round }) => round === first.round);
    const own = here.filter((item) => item.check === first.check && (group.includes(item) || isOne(item, first)));
    const others = here.filter(({ check }) => check !== first.check);
    return { check: first.check, at: first.at, end, only: compared.has(first.round) ? onlyOf(own, others, isOne, ledger ?? []) : null };
  };
  if (ledger === undefined) {
    return alike(serious).map((group) => finding(group, 'unknown'));
  }
  const alone = serious.filter((item) => !entries.has(item)).map((item) => finding([item], 'unknown'));
  return [...alone, ...[...new Set(entries.values())].flatMap((entry) => {
    const raised = serious.filter((item) => entries.get(item) === entry);
    const end = endOf(entry, Math.max(...raised.map((item) => item.round)), read, ended);
    return REVIEW_CHECKS.map((check) => raised.filter((item) => item.check === check)).filter((group) => group.length > 0).map((group) => finding(group, end));
  })];
}

// name is the job directory, also of an archived job. An undefined ledger could not be read. A record
// or an attempt file that cannot be read is a gap in the numbers and fails nothing.
export async function readReviewChecks(jobs: JobStore, workspace: string, name: string, job: { iteration: number; ended: boolean }, ledger: readonly LedgerEntry[] | undefined): Promise<JobReviewChecks> {
  const attempts: CheckAttempt[] = [];
  const items: RoundItem[] = [];
  const read: number[] = [];
  const compared = new Map<number, string>();
  for (let round = 1; round <= job.iteration; round += 1) {
    const files = await iterationResults(jobs, workspace, name, round);
    const records: Record<ReviewCheck, unknown> = {
      codex_gate: await jobs.readGate(workspace, name, round).catch(() => undefined),
      claude_review: await jobs.readReview(workspace, name, round).catch(() => undefined),
    };
    const ends: string[] = [];
    for (const check of REVIEW_CHECKS) {
      attempts.push(...attemptsOf(check, files, records[check]));
      const verdict = verdictOf(check, round, records[check]);
      if (verdict !== undefined) {
        read.push(round);
        items.push(...verdict.items);
        ends.push(...(verdict.at === null ? [] : [verdict.at]));
      }
    }
    if (ends.length === REVIEW_CHECKS.length) {
      compared.set(round, ends.sort().at(-1)!);
    }
  }
  return { attempts, findings: findingsOf(items, ledger, read, new Set(compared.keys()), job.ended), compared: [...compared.values()] };
}

const known = (values: ReadonlyArray<number | null>): number | null => values.reduce((sum, value) => (value === null ? sum : (sum ?? 0) + value), null);

// A review has a row when the period has an attempt or a finding of it. costs are the job's costs as the
// rest of Stats counts them, so the dollars agree. They leave out an attempt of no time and an unknown
// cost, so the attempts say whether the dollars lack a part.
export function reviewCheckRows(jobs: ReadonlyArray<{ checks: JobReviewChecks; costs: readonly CostEntry[] }>, inPeriod: (at: string | null) => boolean): ReviewCheckRow[] {
  return REVIEW_CHECKS.flatMap((id) => {
    const of = ({ check, at }: { check: ReviewCheck; at: string | null }): boolean => check === id && inPeriod(at);
    const attempts = jobs.flatMap(({ checks }) => checks.attempts.filter(of));
    const findings = jobs.flatMap(({ checks }) => checks.findings.filter(of));
    if (attempts.length + findings.length === 0) {
      return [];
    }
    const amounts: Record<CheckAmount, Array<number | null>> = {
      usd: id === 'claude_review' ? jobs.flatMap(({ costs }) => costs.filter(({ role, at }) => role === id && inPeriod(at)).map(({ usd }) => usd)) : [],
      tokens: id === 'codex_gate' ? attempts.map(({ tokens }) => tokens) : [],
      seconds: attempts.map(({ seconds }) => seconds),
    };
    const lacksUsd = id === 'claude_review' && attempts.some(({ usd }) => usd === null);
    const ends = (...wanted: FindingEnd[]): number => findings.filter(({ end }) => wanted.includes(end)).length;
    const low = findings.filter(({ only }) => only === 'surely').length;
    return [{
      id, runs: attempts.filter(({ run }) => run !== null).length, failed: attempts.filter(({ run }) => run === 'failed').length,
      serious: findings.length, fixed: ends('fixed', 'inferred'), inferred: ends('inferred'), dropped: ends('dropped'), open: ends('open'), unknown: ends('unknown'),
      only: { low, high: low + findings.filter(({ only }) => only === 'perhaps').length },
      usd: known(amounts.usd), tokens: known(amounts.tokens), seconds: known(amounts.seconds),
      at_least: (['usd', 'tokens', 'seconds'] as const).filter((amount) => amounts[amount].includes(null) || (amount === 'usd' && lacksUsd)),
    }];
  });
}
