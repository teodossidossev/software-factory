// "Reviews and checks" of Stats (src/stats-checks.ts), read through the whole of Stats from job
// directories in Europe/Sofia with a fixed now (2026-11-07 14:00 local, the period 2026-11-01 to
// 2026-11-07): which attempts are runs, which findings are one and what became of them, what only one
// of the two reviews saw, the amounts with their unknown parts, the days that count, the workspace and
// both forms of the query, and the parts of a row by the size of the Task and by week.
import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { type LedgerEntry, RULE_PROBLEM_PREFIX, SIMPLIFIER } from '../src/ledger.js';
import type { ReviewItem } from '../src/review.js';
import { writeResultAt } from '../src/review-result-store.js';
import { attemptId, type ResultStatus, type ReviewResult } from '../src/review-results.js';
import type { ReviewCheckRow } from '../src/stats-checks.js';
import { Stats, type StatsPayload, type StatsQuery } from '../src/stats.js';
import { newEnv } from './support/harness.js';

process.env.TZ = 'Europe/Sofia';
const NOW = new Date('2026-11-07T12:00:00.000Z');
const WEEK: StatsQuery = { days: 7, workspace: null };
// A time of a local day (Sofia is UTC+2 in November), and the time that is seconds before one.
const on = (day: string, time = '12:00'): string => new Date(`2026-${day}T${time}:00+02:00`).toISOString();
const before = (ts: string, seconds: number): string => new Date(Date.parse(ts) - seconds * 1000).toISOString();

type Severity = LedgerEntry['severity'];
const item = (path: string, problem: string, severity: Severity = 'major', reopens = ''): ReviewItem => ({ path, problem, expected: 'Better.', severity, reopens, caused_by: '' }) as ReviewItem;
function entry(id: string, iteration: number, status: LedgerEntry['status'], path = 'a.ts', problem = 'A.', extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return { id, iteration, reviewer: 'claude', severity: 'major', path, problem, expected: 'Better.', status, response: '', evidence: '', reopened: 0, asked: iteration, caused_by: '', dispute: null, settled: null, ...extra };
}

// What a round left: the items of each review that gave a verdict, and the day on which both ended, or
// the end of each.
interface Round {
  claude?: ReviewItem[];
  codex?: ReviewItem[];
  day?: string;
  claudeEnd?: string;
  codexEnd?: string;
  usd?: number | null;
}

const verdictOf = (items: readonly ReviewItem[]): 'fix' | 'clean' => (items.some((one) => one.severity !== 'nit') ? 'fix' : 'clean');

// A job whose rounds have the reviews' own records and no attempt files. Each review took a minute.
async function makeJob(jobs: JobStore, ticket: string, rounds: readonly Round[], ledger: readonly LedgerEntry[] = [], extra: Partial<Job> = {}): Promise<void> {
  const workspace = extra.workspace ?? 'app';
  await jobs.write({
    workspace, ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'working',
    iteration: rounds.length, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: on('11-02'), updated_at: on('11-06'), mr: null, ...extra,
  } as Job);
  for (const [index, { claude, codex, day = '11-05', claudeEnd = on(day), codexEnd = on(day), usd = 0 }] of rounds.entries()) {
    const ended = on(day);
    await jobs.writeIteration(workspace, ticket, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: index + 1, started_at: ended, ended_at: ended, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 0, cost_usd_total: null, duration_ms: null },
    });
    const record = (items: ReviewItem[], end: string) => ({ verdict: verdictOf(items), summary: 'SECRET-SUMMARY', items, accepted_sensitive: [], started_at: before(end, 60), ended_at: end });
    if (claude !== undefined) {
      await jobs.writeReview(workspace, ticket, index + 1, { reviewer: 'claude', ...record(claude, claudeEnd), cost_usd: usd });
    }
    if (codex !== undefined) {
      await jobs.writeGate(workspace, ticket, index + 1, { reviewer: 'codex', ...record(codex, codexEnd), tokens: { input: 100, cached_input: 40, output: 10 } });
    }
  }
  await jobs.writeLedger(workspace, ticket, [...ledger]);
}

interface Attempt {
  ended: string;
  seconds: number | null;
  status?: ResultStatus;
  reason?: string;
  usd?: number | null;
  tokens?: ReviewResult['metrics']['tokens'];
}

// The attempt file of a review, under the name and in the form in which the factory publishes it.
async function attemptFile(jobs: JobStore, ticket: string, round: number, step: 'claude_review' | 'codex_gate', { ended, seconds, status = 'pass', reason, usd = null, tokens = null }: Attempt): Promise<string> {
  const classic = join(jobs.iterationDir('app', ticket, round), step === 'claude_review' ? 'review.json' : 'gate.json');
  return writeResultAt(classic, {
    schema_version: 1, step, attempt: attemptId(before(ended, seconds ?? 0)), iteration: round, status, reason: reason ?? null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { seconds, cost_usd: usd, tokens, model: 'm', model_version: null, effort: 'high', role: 'joint' },
  });
}

const compute = (state: string, jobs: JobStore, query: StatsQuery = WEEK): Promise<StatsPayload> => new Stats(state, jobs, { now: () => NOW }).compute(query);
const rowOf = (payload: StatsPayload, id: ReviewCheckRow['id']): ReviewCheckRow | undefined => payload.reviews_and_checks.find((row) => row.id === id);
type Numbers = Omit<ReviewCheckRow, 'id' | 'by_size' | 'by_week'>;
// The rows without their parts.
const ownNumbers = (rows: readonly ReviewCheckRow[]) => rows.map(({ by_size: _sizes, by_week: _weeks, ...row }) => row);
type Ends = Partial<Pick<ReviewCheckRow, 'fixed' | 'inferred' | 'dropped' | 'open' | 'unknown'>>;
const endsOf = (row: Numbers | undefined) => row === undefined ? null : { serious: row.serious, fixed: row.fixed, inferred: row.inferred, dropped: row.dropped, open: row.open, unknown: row.unknown };
const ends = (serious: number, known: Ends = {}) => ({ serious, fixed: 0, inferred: 0, dropped: 0, open: 0, unknown: 0, ...known });

// The ends of the findings of one job, in the row of Claude and in that of Codex.
interface EndCase {
  name: string;
  rounds: Round[];
  ledger: LedgerEntry[];
  state?: Job['state'];
  claude?: ReturnType<typeof ends>;
  codex?: ReturnType<typeof ends>;
}
const A = item('a.ts', 'A.');
const CLEAN_NOTE = { response: 'Settled by the clean Codex verdict of iteration 2.' };
const CASES: readonly EndCase[] = [
  { name: 'the Implementer answers fixed and round 2 is clean', rounds: [{ codex: [A] }, { codex: [] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'A.', { reviewer: 'codex', response: 'Done.' })], codex: ends(1, { fixed: 1 }) },
  { name: 'a clean verdict closed the entry', rounds: [{ codex: [A] }, { codex: [] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'A.', { fixed_by_clean: 2, ...CLEAN_NOTE })], codex: ends(1, { fixed: 1, inferred: 1 }) },
  { name: 'a clean verdict closed the entry of an older ledger, which says it in the response', rounds: [{ codex: [A] }, { codex: [] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'A.', CLEAN_NOTE)], codex: ends(1, { fixed: 1, inferred: 1 }) },
  { name: 'an open entry that a later verdict of Codex alone does not raise', rounds: [{ claude: [A] }, { codex: [] }], ledger: [entry('R1', 1, 'open')], claude: ends(1, { fixed: 1, inferred: 1 }), codex: ends(0) },
  { name: 'a user_fix entry that a later verdict of Codex alone does not raise', rounds: [{ claude: [A] }, { codex: [] }], ledger: [entry('R1', 1, 'user_fix')], claude: ends(1, { fixed: 1, inferred: 1 }), codex: ends(0) },
  { name: 'reopened by its reviewer and contested', rounds: [{ claude: [A] }, { claude: [item('a.ts', 'A.', 'major', 'R1')] }], ledger: [entry('R1', 1, 'contested')], claude: ends(1, { dropped: 1 }) },
  { name: 'an accepted risk', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'accepted_risk')], claude: ends(1, { dropped: 1 }) },
  { name: 'a left entry', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'left')], claude: ends(1, { dropped: 1 }) },
  { name: 'reopened in other words, which replaced those of its entry', rounds: [{ claude: [A] }, { claude: [item('a.ts', 'Still so.', 'major', 'R1')] }], ledger: [entry('R1', 1, 'open', 'a.ts', 'Still so.', { reopened: 1 })], claude: ends(1, { open: 1 }) },
  {
    name: 'reopened in other words beside a nit with an entry of its own at that path', rounds: [{ claude: [A, item('a.ts', 'N.', 'nit')] }, { claude: [item('a.ts', 'Still so.', 'major', 'R1')] }],
    ledger: [entry('R1', 1, 'open', 'a.ts', 'Still so.', { reopened: 1 }), entry('R2', 1, 'left', 'a.ts', 'N.', { severity: 'nit' })], claude: ends(1, { open: 1 }),
  },
  { name: 'raised by both reviewers in one round', rounds: [{ claude: [A], codex: [item(' a.ts', 'a.')] }], ledger: [entry('R1', 1, 'fixed')], claude: ends(1, { fixed: 1 }), codex: ends(1, { fixed: 1 }) },
  {
    name: 'raised by both reviewers in one round and reopened by one of them in other words', rounds: [{ claude: [A], codex: [A] }, { claude: [item('a.ts', 'Still so.', 'major', 'R1')] }],
    ledger: [entry('R1', 1, 'open', 'a.ts', 'Still so.', { reopened: 1 })], claude: ends(1, { open: 1 }), codex: ends(1, { open: 1 }),
  },
  {
    name: 'two fixed ones, one of them by an answer and one by a clean verdict', rounds: [{ claude: [A, item('b.ts', 'B.')] }, { claude: [] }],
    ledger: [entry('R1', 1, 'fixed'), entry('R2', 1, 'fixed', 'b.ts', 'B.', { fixed_by_clean: 2, ...CLEAN_NOTE })], claude: ends(2, { fixed: 2, inferred: 1 }),
  },
  { name: 'raised by Claude and reopened by Codex', rounds: [{ claude: [A] }, { codex: [item('a.ts', 'Still so.', 'blocker', 'R1')] }], ledger: [entry('R1', 1, 'open', 'a.ts', 'Still so.')], claude: ends(1, { open: 1 }), codex: ends(1, { open: 1 }) },
  { name: 'two entries of its own round have its words: the highest number counts', rounds: [{ claude: [] }, { claude: [A] }], ledger: [entry('R9', 2, 'contested'), entry('R10', 2, 'fixed')], claude: ends(1, { fixed: 1 }) },
  { name: 'only entries of earlier rounds have its words: the newest counts', rounds: [{ codex: [] }, { codex: [] }, { claude: [A] }], ledger: [entry('R1', 1, 'fixed'), entry('R2', 2, 'contested')], claude: ends(1, { dropped: 1 }), codex: ends(0) },
  { name: 'open in a working job', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'open')], claude: ends(1, { open: 1 }) },
  { name: 'open in a pushed job without a later round', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'open')], state: 'pushed', claude: ends(1, { dropped: 1 }) },
  { name: 'escalated in a working job, whatever a later verdict says', rounds: [{ claude: [A] }, { claude: [] }], ledger: [entry('R1', 1, 'escalated')], claude: ends(1, { open: 1 }) },
  { name: 'escalated in an aborted job, whatever a later verdict says', rounds: [{ claude: [A] }, { claude: [] }], ledger: [entry('R1', 1, 'escalated')], state: 'aborted', claude: ends(1, { dropped: 1 }) },
  { name: 'not raised in round 2, reopened in round 3, where the job ends', rounds: [{ claude: [A] }, { claude: [] }, { claude: [item('a.ts', 'A.', 'major', 'R1')] }], ledger: [entry('R1', 1, 'open')], state: 'aborted', claude: ends(1, { dropped: 1 }) },
  { name: 'a nit alone', rounds: [{ claude: [item('a.ts', 'A.', 'nit')] }], ledger: [entry('R1', 1, 'left', 'a.ts', 'A.', { severity: 'nit' })], claude: ends(0) },
  { name: 'a major that is only a nit in round 2 is not raised again there', rounds: [{ claude: [A] }, { claude: [item('a.ts', 'A.', 'nit', 'R1')] }], ledger: [entry('R1', 1, 'open')], claude: ends(1, { fixed: 1, inferred: 1 }) },
  { name: 'no entry in the ledger', rounds: [{ claude: [A] }], ledger: [], state: 'pushed', claude: ends(1, { unknown: 1 }) },
  { name: 'two items and one entry are left at a path', rounds: [{ claude: [A, item('a.ts', 'B.')] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'Other words.')], claude: ends(2, { unknown: 2 }) },
  { name: 'two items of one reviewer with the same words and one entry are left at a path', rounds: [{ claude: [A, A] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'Other words.')], claude: ends(2, { unknown: 2 }) },
  {
    name: 'two items of one reviewer and one of the other with the same words and one entry are left at a path', rounds: [{ claude: [A, A], codex: [A] }],
    ledger: [entry('R1', 1, 'fixed', 'a.ts', 'Other words.')], claude: ends(2, { unknown: 2 }), codex: ends(1, { unknown: 1 }),
  },
  { name: 'one item and two entries are left at a path', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', 'Other words.'), entry('R2', 1, 'fixed', 'a.ts', 'More words.')], claude: ends(1, { unknown: 1 }) },
  { name: 'the entry left at its path is of another round', rounds: [{ claude: [A] }, { claude: [] }], ledger: [entry('R1', 2, 'fixed', 'a.ts', 'Other words.')], claude: ends(1, { unknown: 1 }) },
  { name: 'the entry of a broken rule at its path', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'fixed', 'a.ts', `${RULE_PROBLEM_PREFIX}no-todo.`)], claude: ends(1, { unknown: 1 }) },
  { name: 'the entry of a simplification at its path', rounds: [{ claude: [A] }], ledger: [entry('R1', 1, 'accepted_risk', 'a.ts', 'Simpler.', { reviewer: SIMPLIFIER })], claude: ends(1, { unknown: 1 }) },
];
for (const [index, { name, rounds, ledger, state = 'working', claude, codex }] of CASES.entries()) {
  test(`stats checks: what became of a finding: ${name}`, async () => {
    const env = await newEnv(`stats-checks-end-${index}`);
    const jobs = new JobStore(env.state);
    await makeJob(jobs, 'E-1', rounds, ledger, { state });
    const payload = await compute(env.state, jobs);
    assert.deepEqual([endsOf(rowOf(payload, 'claude_review')), endsOf(rowOf(payload, 'codex_gate'))], [claude ?? null, codex ?? null]);
    assert.doesNotMatch(JSON.stringify(payload), /SECRET-SUMMARY|a\.ts|Still so/);
  });
}

test('stats checks: an archived run has ended, also when it was archived while it waited for the user', async () => {
  const env = await newEnv('stats-checks-archived');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'E-1', [{ claude: [A] }], [entry('R1', 1, 'open')], { state: 'needs_human' });
  assert.deepEqual(endsOf(rowOf(await compute(env.state, jobs), 'claude_review')), ends(1, { open: 1 }));
  await jobs.archive('app', 'E-1');
  assert.deepEqual(endsOf(rowOf(await compute(env.state, jobs), 'claude_review')), ends(1, { dropped: 1 }));
});

test('stats checks: an attempt of round 2 without the round\'s record is a run and proves no fix', async () => {
  const env = await newEnv('stats-checks-no-record');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'E-1', [{ claude: [A] }, {}], [entry('R1', 1, 'open')]);
  await attemptFile(jobs, 'E-1', 2, 'codex_gate', { ended: on('11-06'), seconds: 60, status: 'findings', tokens: { input: 90, cached_input: 0, output: 10 } });
  const payload = await compute(env.state, jobs);
  assert.deepEqual([rowOf(payload, 'codex_gate')!.runs, rowOf(payload, 'codex_gate')!.failed, endsOf(rowOf(payload, 'claude_review'))], [1, 0, ends(1, { open: 1 })]);
});

test('stats checks: a finding belongs to the day on which its reviewer first rated it serious: a nit before counts nothing, and one raised before the period is not new in it', async () => {
  const env = await newEnv('stats-checks-days');
  const jobs = new JobStore(env.state);
  // A nit before the period, a major in it.
  await makeJob(jobs, 'D-1', [{ claude: [item('a.ts', 'A.', 'nit')], day: '10-20' }, { claude: [item('a.ts', 'A.', 'major', 'R1')] }], [entry('R1', 1, 'open')], { workspace: 'later' });
  // A major before the period, reopened in it.
  await makeJob(jobs, 'D-2', [{ claude: [A], day: '10-20' }, { claude: [item('a.ts', 'A.', 'major', 'R1')] }], [entry('R1', 1, 'open')], { workspace: 'earlier' });
  // All of it one day before the period.
  await makeJob(jobs, 'D-3', [{ claude: [A], day: '10-31' }], [entry('R1', 1, 'open')], { workspace: 'outside' });
  const of = async (workspace: string): Promise<unknown> => {
    const row = rowOf(await compute(env.state, jobs, { days: 7, workspace }), 'claude_review');
    return row === undefined ? null : [row.runs, row.serious];
  };
  assert.deepEqual([await of('later'), await of('earlier'), await of('outside')], [[1, 1], [1, 0], null]);
});

test('stats checks: an unreadable ledger leaves every end unknown and joins what reopens one entry or has the same words', async () => {
  const env = await newEnv('stats-checks-ledger');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'L-1', [
    { claude: [A], codex: [A] },
    { claude: [item('a.ts', ' a. ', 'major', 'R7'), item('a.ts', 'B.')] },
    { claude: [item('a.ts', 'In other words.', 'major', 'R7')] },
  ], [], { state: 'pushed' });
  await writeFile(join(jobs.dir('app', 'L-1'), 'ledger.json'), '{ broken');
  const payload = await compute(env.state, jobs);
  assert.deepEqual([endsOf(rowOf(payload, 'claude_review')), endsOf(rowOf(payload, 'codex_gate'))], [ends(2, { unknown: 2 }), ends(1, { unknown: 1 })]);
  assert.equal(payload.notes.unreadable, 1);
});

// What only one of the two reviews saw: [low, high] of each, and the number of the compared rounds.
interface OnlyCase {
  name: string;
  rounds: Round[];
  // Null for one that cannot be read.
  ledger: LedgerEntry[] | null;
  codex: Only;
  claude: Only;
  compared?: number;
}
// The range of a row, 'not compared' for a row without one, and null without the row.
type Only = [number, number] | 'not compared' | null;
const inB = item('b.ts', 'B.');
// A finding of a.ts that is reopened in other words, and what its entry then says.
const again = (problem: string, id = 'R1'): ReviewItem => item('a.ts', problem, 'major', id);
const reworded = (problem: string, reopened: number): LedgerEntry => entry('R1', 1, 'open', 'a.ts', problem, { reopened });
const ONLY_CASES: readonly OnlyCase[] = [
  { name: 'Codex raises a major and Claude nothing', rounds: [{ codex: [A], claude: [] }], ledger: [entry('R1', 1, 'open')], codex: [1, 1], claude: [0, 0] },
  { name: 'different majors in one file', rounds: [{ codex: [A], claude: [item('a.ts', 'C.')] }], ledger: [entry('R1', 1, 'open'), entry('R2', 1, 'open', 'a.ts', 'C.')], codex: [0, 1], claude: [0, 1] },
  { name: 'different majors in one file, at a line and at a range', rounds: [{ codex: [item('a.ts:10', 'A.')], claude: [item('a.ts:12-20', 'C.')] }], ledger: [], codex: [0, 1], claude: [0, 1] },
  { name: 'different majors in one file, one without a line and one at a line and a column', rounds: [{ codex: [A], claude: [item(' a.ts:10:5', 'C.')] }], ledger: [], codex: [0, 1], claude: [0, 1] },
  { name: 'only the place at the end of a path is left out', rounds: [{ codex: [item('a:1.ts', 'A.')], claude: [item('a:2.ts', 'C.')] }], ledger: [], codex: [1, 1], claude: [1, 1] },
  ...[[0, 1], [1, 0]].map((order): OnlyCase => ({
    name: `a finding with items in a.ts and b.ts beside another major in b.ts, the item of ${order[0] === 0 ? 'a.ts' : 'b.ts'} first`,
    rounds: [{ codex: order.map((index) => [item('a.ts', 'A.', 'major', 'R1'), item('b.ts', 'A.', 'major', 'R1')][index]!), claude: [inB] }],
    ledger: [entry('R1', 0, 'open'), entry('R2', 1, 'open', 'b.ts', 'B.')], codex: [0, 1], claude: [0, 1],
  })),
  { name: 'one of the two items of a finding is raised by Claude too', rounds: [{ codex: [A, item('b.ts', 'B.', 'major', 'R1')], claude: [inB] }], ledger: [entry('R1', 0, 'open')], codex: [0, 0], claude: [0, 0] },
  { name: 'a finding has a nit in the file of another major', rounds: [{ codex: [A, item('b.ts', 'N.', 'nit', 'R1')], claude: [inB] }], ledger: [entry('R1', 0, 'open'), entry('R2', 1, 'open', 'b.ts', 'B.')], codex: [0, 1], claude: [1, 1] },
  { name: 'both raise the same path and problem', rounds: [{ codex: [A], claude: [A] }], ledger: [entry('R1', 1, 'open')], codex: [0, 0], claude: [0, 0] },
  { name: 'both raise the same path and problem and the ledger cannot be read', rounds: [{ codex: [A], claude: [A] }], ledger: null, codex: [0, 0], claude: [0, 0] },
  { name: 'both reopen one entry in other words and the ledger cannot be read', rounds: [{ codex: [item('a.ts', 'A.', 'major', 'R7')], claude: [item('b.ts', 'B.', 'major', 'R7')] }], ledger: null, codex: [0, 0], claude: [0, 0] },
  { name: 'one entry matches the words of both, which differ in a capital letter', rounds: [{ codex: [item('a.ts', 'a.')], claude: [A] }], ledger: [entry('R1', 1, 'open')], codex: [0, 0], claude: [0, 0] },
  { name: 'the words of both differ in a capital letter and the ledger has no entry', rounds: [{ codex: [item('a.ts', 'a.')], claude: [A] }], ledger: [], codex: [0, 1], claude: [0, 1] },
  { name: 'the words of both differ in a capital letter and the only entry has others', rounds: [{ codex: [item('a.ts', 'a.')], claude: [A] }], ledger: [entry('R1', 1, 'open', 'b.ts', 'A.')], codex: [0, 1], claude: [0, 1] },
  {
    name: 'each reopens an entry of the other, in words that differ in a capital letter',
    rounds: [{ claude: [item('a.ts', 'X.')], codex: [item('a.ts', 'Y.')], day: '10-20' }, { claude: [again('A.', 'R2')], codex: [again('a.')] }],
    ledger: [reworded('a.', 1), { ...reworded('A.', 1), id: 'R2', reviewer: 'codex' }], codex: [0, 1], claude: [0, 1],
  },
  {
    name: 'a nit of Claude names an entry that keeps other words, and Codex has those of the nit with another capital letter',
    rounds: [{ claude: [item('a.ts', 'X.')], day: '10-20' }, { claude: [item('a.ts', 'A.', 'nit', 'R1')], codex: [item('a.ts', 'a.')] }],
    ledger: [entry('R1', 1, 'fixed', 'a.ts', 'X.'), entry('R2', 2, 'open', 'a.ts', 'a.', { reviewer: 'codex' })], codex: [1, 1], claude: [0, 0],
  },
  {
    name: 'Claude names an entry that is still open and keeps its words, and Codex has those of Claude with another capital letter',
    rounds: [{ claude: [item('a.ts', 'X.')], day: '10-20' }, { claude: [again('A.')], codex: [item('a.ts', 'a.')] }],
    ledger: [entry('R1', 1, 'open', 'a.ts', 'X.'), entry('R2', 2, 'open', 'a.ts', 'a.', { reviewer: 'codex' })], codex: [0, 1], claude: [0, 0],
  },
  {
    name: 'Claude reopens an entry at another line, which keeps its path, and Codex has the words with another capital letter',
    rounds: [{ claude: [item('a.ts:10', 'X.')], day: '10-20' }, { claude: [item('a.ts:14', 'A.', 'major', 'R1')], codex: [item('a.ts:14', 'a.')] }],
    ledger: [entry('R1', 1, 'open', 'a.ts:10', 'A.', { reopened: 1 }), entry('R2', 2, 'open', 'a.ts:14', 'a.', { reviewer: 'codex' })], codex: [0, 1], claude: [0, 0],
  },
  { name: 'the same words twice from Claude and once from Codex, without an entry', rounds: [{ codex: [A], claude: [A, A] }], ledger: [], codex: [0, 0], claude: [0, 0] },
  { name: 'Claude raises it in round 1 and only Codex in round 2', rounds: [{ codex: [], claude: [A] }, { codex: [item('a.ts', 'A.', 'major', 'R1')], claude: [] }], ledger: [entry('R1', 1, 'open')], codex: [1, 1], claude: [1, 1], compared: 2 },
  { name: 'Codex raises it in rounds 1 and 2 and Claude never', rounds: [{ codex: [A], claude: [] }, { codex: [item('a.ts', 'A.', 'major', 'R1')], claude: [] }], ledger: [entry('R1', 1, 'open')], codex: [1, 1], claude: [0, 0], compared: 2 },
  { name: 'Codex raises it before the two are compared and again in a compared round', rounds: [{ codex: [A] }, { codex: [item('a.ts', 'A.', 'major', 'R1')], claude: [] }], ledger: [entry('R1', 1, 'open')], codex: [0, 0], claude: [0, 0] },
  { name: 'Claude has the same words as a nit', rounds: [{ codex: [A], claude: [item('a.ts', 'A.', 'nit')] }], ledger: [entry('R1', 1, 'open')], codex: [0, 0], claude: [0, 0] },
  { name: 'Claude has another nit in the file', rounds: [{ codex: [A], claude: [item('a.ts', 'N.', 'nit')] }], ledger: [entry('R1', 1, 'open'), entry('R2', 1, 'left', 'a.ts', 'N.', { severity: 'nit' })], codex: [1, 1], claude: [0, 0] },
  { name: 'only Codex gave a verdict', rounds: [{ codex: [A] }], ledger: [entry('R1', 1, 'open')], codex: 'not compared', claude: null, compared: 0 },
  {
    name: 'two findings in a.ts and one in b.ts beside another major in a.ts', rounds: [{ codex: [A, item('a.ts', 'C.'), inB], claude: [item('a.ts', 'D.')] }],
    ledger: [entry('R1', 1, 'open'), entry('R2', 1, 'open', 'a.ts', 'C.'), entry('R3', 1, 'open', 'b.ts', 'B.'), entry('R4', 1, 'open', 'a.ts', 'D.')], codex: [1, 3], claude: [0, 1],
  },
  { name: 'Codex raises words that a reopening replaced earlier', rounds: [{ claude: [A] }, { claude: [again('B.')] }, { claude: [again('C.')], codex: [A] }], ledger: [reworded('C.', 2)], codex: [0, 1], claude: [0, 0] },
  {
    name: 'one of two reopenings replaced nothing, and the item of Codex with the words of the first has an entry of its own', rounds: [{ claude: [A] }, { claude: [again('B.')] }, { claude: [again('C.')], codex: [item('a.ts', 'B.')] }],
    ledger: [reworded('C.', 1), entry('R2', 3, 'open', 'a.ts', 'B.', { reviewer: 'codex' })], codex: [0, 1], claude: [0, 0],
  },
  {
    name: 'one of two reopenings replaced nothing, and the item of Codex with the words of the first names another entry', rounds: [{ claude: [A, item('a.ts', 'C.')] }, { claude: [again('B.')] }, { claude: [again('X.')], codex: [again('B.', 'R2')] }],
    ledger: [reworded('X.', 1), { ...reworded('B.', 1), id: 'R2' }], codex: [0, 1], claude: [0, 0],
  },
  {
    name: 'a nit that names the entry between two reopenings replaces nothing, and Codex raises words that were replaced earlier',
    rounds: [{ claude: [A] }, { claude: [again('B.')] }, { claude: [item('a.ts', 'N.', 'nit', 'R1')] }, { claude: [again('C.')], codex: [A] }], ledger: [reworded('C.', 2)], codex: [0, 1], claude: [0, 0],
  },
];
const onlyOf = (payload: StatsPayload, id: ReviewCheckRow['id']): Only => {
  const row = rowOf(payload, id);
  return row === undefined ? null : row.only === null ? 'not compared' : [row.only.low, row.only.high];
};
for (const [index, { name, rounds, ledger, codex, claude, compared = 1 }] of ONLY_CASES.entries()) {
  test(`stats checks: what only one review saw: ${name}`, async () => {
    const env = await newEnv(`stats-checks-only-${index}`);
    const jobs = new JobStore(env.state);
    await makeJob(jobs, 'O-1', rounds, ledger ?? []);
    if (ledger === null) {
      await writeFile(join(jobs.dir('app', 'O-1'), 'ledger.json'), '{ broken');
    }
    const payload = await compute(env.state, jobs);
    assert.deepEqual([onlyOf(payload, 'codex_gate'), onlyOf(payload, 'claude_review'), payload.rounds_compared], [codex, claude, compared]);
  });
}

test('stats checks: a round in which the record of one verdict has no readable end is not compared, and the rest of both rows stays', async () => {
  const env = await newEnv('stats-checks-only-no-end');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'O-1', [{ codex: [A], claude: [inB], usd: 2 }], [entry('R1', 1, 'open'), entry('R2', 1, 'open', 'b.ts', 'B.')]);
  // The attempt files keep both runs and amounts, whatever the records say of their end.
  await attemptFile(jobs, 'O-1', 1, 'codex_gate', { ended: on('11-05'), seconds: 60, status: 'findings', tokens: { input: 100, cached_input: 40, output: 10 } });
  await attemptFile(jobs, 'O-1', 1, 'claude_review', { ended: on('11-05'), seconds: 60, status: 'findings', usd: 2 });
  const whole = await compute(env.state, jobs);
  assert.deepEqual([onlyOf(whole, 'codex_gate'), onlyOf(whole, 'claude_review'), whole.rounds_compared], [[1, 1], [1, 1], 1]);
  const record = (await jobs.readReview('app', 'O-1', 1))!;
  await jobs.writeReview('app', 'O-1', 1, { ...record, ended_at: 'no time' } as typeof record);
  const { reviews_and_checks: rows, rounds_compared: compared } = await compute(env.state, jobs);
  // Without its day the finding of Claude is in no period.
  assert.deepEqual([ownNumbers(rows), compared], [ownNumbers(whole.reviews_and_checks).map((row) => ({ ...row, only: null, ...(row.id === 'claude_review' ? { serious: 0, open: 0 } : {}) })), 0]);
});

test('stats checks: a compared round counts on the day of its later verdict, and a finding on its own', async () => {
  const env = await newEnv('stats-checks-only-midnight');
  const jobs = new JobStore(env.state);
  const [evening, night] = [on('10-31', '23:58'), on('11-01', '00:02')];
  for (const [workspace, codexEnd, claudeEnd] of [['before', evening, night], ['after', night, evening]] as const) {
    await makeJob(jobs, 'O-1', [{ codex: [A], claude: [] }], [entry('R1', 1, 'open')], { workspace });
    await jobs.writeGate(workspace, 'O-1', 1, { ...(await jobs.readGate(workspace, 'O-1', 1))!, started_at: before(codexEnd, 60), ended_at: codexEnd });
    await jobs.writeReview(workspace, 'O-1', 1, { ...(await jobs.readReview(workspace, 'O-1', 1))!, started_at: before(claudeEnd, 60), ended_at: claudeEnd });
  }
  const of = async (workspace: string | null): Promise<unknown[]> => {
    const payload = await compute(env.state, jobs, { days: 7, workspace });
    return [payload.rounds_compared, rowOf(payload, 'codex_gate')?.serious ?? 0, onlyOf(payload, 'codex_gate') ?? [0, 0]];
  };
  assert.deepEqual([await of('before'), await of('after'), await of(null)], [[1, 0, [0, 0]], [1, 1, [1, 1]], [2, 1, [1, 1]]]);
});

test('stats checks: an item of an accepted risk stands in items and in dropped of the record and counts once', async () => {
  const env = await newEnv('stats-checks-dropped');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'P-1', [{ claude: [A] }], [entry('R1', 1, 'accepted_risk')]);
  const record = (await jobs.readReview('app', 'P-1', 1))!;
  await jobs.writeReview('app', 'P-1', 1, { ...record, dropped: [A] } as typeof record);
  assert.deepEqual(endsOf(rowOf(await compute(env.state, jobs), 'claude_review')), ends(1, { dropped: 1 }));
});

const amounts = (row: Numbers | undefined) => row === undefined ? null : [row.runs, row.failed, row.usd, row.tokens, row.seconds, row.at_least];

test('stats checks: a failed Claude review without a cost makes the dollars a lower bound, as in the role of Stats; attempts of one round are all runs', async () => {
  const env = await newEnv('stats-checks-dollars');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [], usd: 2 }]);
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05', '10:00'), seconds: 30, status: 'fail' });
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05'), seconds: 90, usd: 2 });
  const payload = await compute(env.state, jobs);
  assert.deepEqual(amounts(rowOf(payload, 'claude_review')), [2, 1, 2, null, 120, ['usd']]);
  const role = payload.roles.find((one) => one.role === 'claude_review')!;
  assert.deepEqual([role.cost_usd, role.complete], [2, false]);
});

test('stats checks: a failed Claude review of no time and an unknown cost makes the dollars a lower bound, although the role of Stats leaves it out', async () => {
  const env = await newEnv('stats-checks-no-time');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [A], usd: 2 }], [entry('R1', 1, 'fixed')]);
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05', '10:00'), seconds: 0, status: 'fail' });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'claude_review')), [1, 1, null, null, 0, ['usd']]);
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05'), seconds: 60, status: 'findings', usd: 2 });
  const payload = await compute(env.state, jobs);
  const row = rowOf(payload, 'claude_review')!;
  assert.deepEqual([amounts(row), row.fixed], [[2, 1, 2, null, 60, ['usd']], 1]);
  const role = payload.roles.find((one) => one.role === 'claude_review')!;
  assert.deepEqual([role.cost_usd, role.complete], [2, true]);
});

test('stats checks: a record whose verdict is neither clean nor fix is no run, raises nothing and proves no fix; a failed gate stays a failed run', async () => {
  const env = await newEnv('stats-checks-verdict');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'V-1', [{ claude: [A] }, { claude: [], codex: [] }], [entry('R1', 1, 'open')]);
  const [review, gate] = [(await jobs.readReview('app', 'V-1', 2))!, (await jobs.readGate('app', 'V-1', 2))!];
  for (const verdict of [null, 'maybe', undefined]) {
    await jobs.writeReview('app', 'V-1', 2, { ...review, verdict, items: [item('b.ts', 'B.')] } as unknown as typeof review);
    await jobs.writeGate('app', 'V-1', 2, { ...gate, verdict } as unknown as typeof gate);
    const payload = await compute(env.state, jobs);
    const row = rowOf(payload, 'claude_review')!;
    assert.deepEqual([row.runs, endsOf(row), rowOf(payload, 'codex_gate')], [1, ends(1, { open: 1 }), undefined], String(verdict));
  }
  await jobs.writeGate('app', 'V-1', 2, { reviewer: 'codex', error: 'exit 2', tokens: { input: 7, cached_input: 0, output: 1 }, started_at: before(on('11-05'), 5), ended_at: on('11-05') });
  const failed = await compute(env.state, jobs);
  assert.deepEqual([amounts(rowOf(failed, 'codex_gate')), endsOf(rowOf(failed, 'claude_review'))], [[1, 1, null, 8, 5, []], ends(1, { open: 1 })]);
});

test('stats checks: Codex: a failed and a cancelled attempt count with what they used, the cancelled one is no run; the period\'s gate tokens stay those of the record', async () => {
  const env = await newEnv('stats-checks-tokens');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ codex: [] }]);
  const gateFile = (time: string, seconds: number, extra: Partial<Attempt>): Promise<string> => attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('11-05', time), seconds, ...extra });
  await gateFile('10:00', 20, { status: 'fail', tokens: { input: 150, cached_input: 80, output: 50 } });
  await gateFile('11:00', 10, { status: 'fail', reason: 'cancelled', tokens: { input: 90, cached_input: 0, output: 10 } });
  await gateFile('12:00', 30, { tokens: { input: 600, cached_input: 100, output: 100 } });
  const payload = await compute(env.state, jobs);
  assert.deepEqual(amounts(rowOf(payload, 'codex_gate')), [2, 1, null, 1000, 60, []]);
  assert.deepEqual(payload.totals.codex_tokens, { input: 100, cached_input: 40, output: 10 });
});

test('stats checks: tokens that are all zero are not known, alone and beside known ones', async () => {
  const env = await newEnv('stats-checks-zero');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{}]);
  await attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('11-05', '10:00'), seconds: 20, status: 'fail', tokens: { input: 0, cached_input: 0, output: 0 } });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'codex_gate')), [1, 1, null, null, 20, ['tokens']]);
  await attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('11-05'), seconds: 20, tokens: { input: 5, cached_input: 0, output: 1 } });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'codex_gate')), [2, 1, null, 6, 40, ['tokens']]);
});

test('stats checks: a round without an attempt file has one run from its own record: a verdict, also after the write of the attempt file failed, and a failed gate', async () => {
  const env = await newEnv('stats-checks-record');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [], codex: [], usd: 1.5 }]);
  const old = await compute(env.state, jobs);
  assert.deepEqual([amounts(rowOf(old, 'codex_gate')), amounts(rowOf(old, 'claude_review'))], [[1, 0, null, 110, 60, []], [1, 0, 1.5, null, 60, []]]);
  await jobs.writeGate('app', 'C-1', 1, { reviewer: 'codex', error: 'exit 2', tokens: { input: 7, cached_input: 0, output: 1 }, started_at: before(on('11-05'), 5), ended_at: on('11-05') });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'codex_gate')), [1, 1, null, 8, 5, []]);
});

test('stats checks: an attempt whose result could not be saved is no run; its cost and time count', async () => {
  const env = await newEnv('stats-checks-unsaved');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{}]);
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05', '10:00'), seconds: 60, status: 'fail', reason: 'commit failed', usd: 0.5 });
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05', '11:00'), seconds: 30, status: 'fail', reason: 'cleanup failed', usd: 0.25 });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'claude_review')), [0, 0, 0.75, null, 90, []]);
});

test('stats checks: a cancelled Claude attempt alone gives a row with no run and its cost; without any attempt or finding neither review has a row', async () => {
  const env = await newEnv('stats-checks-cancelled');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{}]);
  assert.deepEqual((await compute(env.state, jobs)).reviews_and_checks, []);
  await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05'), seconds: 60, status: 'fail', reason: 'cancelled', usd: 0.4 });
  const { reviews_and_checks: rows } = await compute(env.state, jobs);
  const alone = { runs: 0, failed: 0, ...ends(0), only: null, usd: 0.4, tokens: null, seconds: 60, at_least: [] };
  assert.deepEqual(rows, [{ id: 'claude_review', ...alone, by_size: [{ size: null, ...alone }], by_week: [{ week: '2026-11-02', ...alone }] }]);
});

test('stats checks: an attempt file that cannot be read keeps the round\'s record from being a run, while the record\'s findings count; the next readable attempt counts alone', async () => {
  const env = await newEnv('stats-checks-unreadable');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [A], usd: 7 }, {}], [entry('R1', 1, 'open')]);
  const path = await attemptFile(jobs, 'C-1', 1, 'claude_review', { ended: on('11-05'), seconds: 60, usd: 7 });
  await writeFile(path, '{ broken');
  const alone = await compute(env.state, jobs);
  assert.deepEqual([amounts(rowOf(alone, 'claude_review')), endsOf(rowOf(alone, 'claude_review'))], [[0, 0, null, null, null, []], ends(1, { open: 1 })]);
  assert.equal(alone.notes.unreadable, 0);
  await attemptFile(jobs, 'C-1', 2, 'claude_review', { ended: on('11-06'), seconds: 600, usd: 2 });
  const beside = rowOf(await compute(env.state, jobs), 'claude_review')!;
  assert.deepEqual([amounts(beside), beside.serious], [[1, 0, 2, null, 600, []], 1]);
});

test('stats checks: a round whose folder cannot be listed has no run, because an attempt file could stand there', { skip: process.getuid?.() === 0 ? 'root lists every folder' : false }, async () => {
  const env = await newEnv('stats-checks-unlisted');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ codex: [item('a.ts', 'A.')] }], [entry('R1', 1, 'open')]);
  const dir = jobs.iterationDir('app', 'C-1', 1);
  await chmod(dir, 0o300);
  try {
    const row = rowOf(await compute(env.state, jobs), 'codex_gate');
    assert.deepEqual([amounts(row), endsOf(row)], [[0, 0, null, null, null, []], ends(1, { open: 1 })]);
  } finally {
    await chmod(dir, 0o700);
  }
});

test('stats checks: a clean Claude record in a folder that cannot be listed gives no row, and the role of Stats keeps its dollars', { skip: process.getuid?.() === 0 ? 'root lists every folder' : false }, async () => {
  const env = await newEnv('stats-checks-unlisted-clean');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [], usd: 2 }]);
  const dir = jobs.iterationDir('app', 'C-1', 1);
  await chmod(dir, 0o300);
  try {
    const payload = await compute(env.state, jobs);
    assert.deepEqual([payload.reviews_and_checks, payload.roles.find((one) => one.role === 'claude_review')!.cost_usd], [[], 2]);
  } finally {
    await chmod(dir, 0o700);
  }
});

test('stats checks: an attempt without a known end is in no period, and an attempt counts on the local day on which it ended', async () => {
  const env = await newEnv('stats-checks-ended');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{}]);
  await attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('11-05'), seconds: null, tokens: { input: 5, cached_input: 0, output: 1 } });
  // Started on the last day before the period and ended a minute after midnight, then one that ended a minute before it.
  await attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('11-01', '00:01'), seconds: 120, tokens: { input: 10, cached_input: 0, output: 1 } });
  await attemptFile(jobs, 'C-1', 1, 'codex_gate', { ended: on('10-31', '23:59'), seconds: 120, tokens: { input: 1000, cached_input: 0, output: 1 } });
  assert.deepEqual(amounts(rowOf(await compute(env.state, jobs), 'codex_gate')), [1, 0, null, 11, 120, []]);
});

test('stats checks: a workspace alone has its own counts and amounts, and all workspaces have the sum, in both forms of the query', async () => {
  const env = await newEnv('stats-checks-workspaces');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'W-1', [{ claude: [A], codex: [], usd: 1 }], [entry('R1', 1, 'fixed')]);
  await makeJob(jobs, 'W-1', [{ claude: [A, item('b.ts', 'B.')], usd: 2 }], [entry('R1', 1, 'contested'), entry('R2', 1, 'open', 'b.ts', 'B.')], { workspace: 'web' });
  for (const period of [{ days: 7 }, { weeks: 6 }] as const) {
    const [app, web, all] = await Promise.all(['app', 'web', null].map((workspace) => compute(env.state, jobs, { ...period, workspace })));
    assert.deepEqual([app, web, all].map((payload) => {
      const row = rowOf(payload!, 'claude_review')!;
      return [row.runs, row.usd, endsOf(row), rowOf(payload!, 'codex_gate')?.tokens ?? null];
    }), [[1, 1, ends(1, { fixed: 1 }), 110], [1, 2, ends(2, { dropped: 1, open: 1 }), null], [2, 3, ends(3, { fixed: 1, dropped: 1, open: 1 }), 110]]);
  }
});

// The job's copy of its Task. size: the word behind the key, undefined without the key.
const writeSize = (jobs: JobStore, ticket: string, size: string | undefined): Promise<void> => (
  jobs.writeTaskCopy('app', ticket, Buffer.from(`---\nticket: ${ticket}\n${size === undefined ? '' : `size: ${size}\n`}---\n\n# T\n`)));
// Sunday evening and Monday morning, 1 and 2 November, and the Mondays of their weeks.
const [SUNDAY, MONDAY] = [on('11-01', '23:30'), on('11-02', '00:30')];
const [OLDER, NEWER] = ['2026-10-26', '2026-11-02'];
const range = (row: Numbers | undefined): Only => (row === undefined ? null : row.only === null ? 'not compared' : [row.only.low, row.only.high]);
// The counts that add up over the sizes and over the weeks of a row. "Not compared" adds nothing.
const countsOf = ({ runs, failed, serious, fixed, inferred, dropped, open, unknown, only }: Numbers): number[] => [runs, failed, serious, fixed, inferred, dropped, open, unknown, only?.low ?? 0, only?.high ?? 0];
const added = (parts: readonly Numbers[]): number[] => parts.map(countsOf).reduce((sums, counts) => sums.map((sum, index) => sum + counts[index]!));

test('stats checks: by size: the word of the job\'s copy of its Task counts; no word and another one are no size recorded and never medium', async () => {
  const env = await newEnv('stats-checks-sizes');
  const jobs = new JobStore(env.state);
  for (const [ticket, size] of [['S-1', 'small'], ['S-2', undefined], ['S-3', 'large']] as const) {
    await makeJob(jobs, ticket, [{ claude: [A], usd: 1 }], [entry('R1', 1, 'open')]);
    await writeSize(jobs, ticket, size);
  }
  const sizes = async (): Promise<unknown[]> => rowOf(await compute(env.state, jobs), 'claude_review')!.by_size.map(({ size, runs, serious, usd }) => [size, runs, serious, usd]);
  assert.deepEqual(await sizes(), [['small', 1, 1, 1], [null, 2, 2, 2]]);
  // A job without the copy has none, and the sizes stand in their order, whatever the order of the jobs.
  for (const [ticket, size] of [['S-4', undefined], ['S-5', 'complex'], ['S-6', 'medium']] as const) {
    await makeJob(jobs, ticket, [{ claude: [], usd: 1 }]);
    await (size === undefined ? undefined : writeSize(jobs, ticket, size));
  }
  assert.deepEqual(await sizes(), [['small', 1, 1, 1], ['medium', 1, 0, 1], ['complex', 1, 0, 1], [null, 3, 2, 3]]);
});

test('stats checks: by size: a job has the size of its copy at the time of the read for all its rounds and their findings, also after it changed between two rounds', async () => {
  const env = await newEnv('stats-checks-size-changed');
  const jobs = new JobStore(env.state);
  let clock = NOW.getTime();
  const stats = new Stats(env.state, jobs, { now: () => new Date(clock) });
  const sizes = async (): Promise<unknown[]> => {
    clock += 60_000;
    return rowOf(await stats.compute(WEEK), 'claude_review')!.by_size.map(({ size, runs, serious }) => [size, runs, serious]);
  };
  await makeJob(jobs, 'S-1', [{ claude: [A] }], [entry('R1', 1, 'fixed')]);
  await writeSize(jobs, 'S-1', 'complex');
  assert.deepEqual(await sizes(), [['complex', 1, 1]]);
  await makeJob(jobs, 'S-1', [{ claude: [A] }, { claude: [inB] }], [entry('R1', 1, 'fixed'), entry('R2', 2, 'open', 'b.ts', 'B.')]);
  await writeSize(jobs, 'S-1', 'medium');
  assert.deepEqual(await sizes(), [['medium', 2, 2]]);
  // Only the copy changes.
  await writeSize(jobs, 'S-1', 'small');
  assert.deepEqual(await sizes(), [['small', 2, 2]]);
});

test('stats checks: by week: a run on Sunday at 23:30 and one on Monday at 00:30 stand in two weeks, the newest first, each with its own amounts', async () => {
  const env = await newEnv('stats-checks-weeks');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'W-1', [{ claude: [], claudeEnd: SUNDAY, usd: 1 }, { claude: [], claudeEnd: MONDAY, usd: 2 }]);
  await attemptFile(jobs, 'W-1', 1, 'codex_gate', { ended: SUNDAY, seconds: 30, tokens: { input: 5, cached_input: 0, output: 1 } });
  await attemptFile(jobs, 'W-1', 2, 'codex_gate', { ended: MONDAY, seconds: 90, status: 'fail' });
  for (const query of [WEEK, { weeks: 6, workspace: null }] as const) {
    const payload = await compute(env.state, jobs, query);
    const weeks = (id: ReviewCheckRow['id']) => rowOf(payload, id)!.by_week.map(({ week, ...part }) => [week, ...amounts(part)!]);
    assert.deepEqual(weeks('claude_review'), [[NEWER, 1, 0, 2, null, 60, []], [OLDER, 1, 0, 1, null, 60, []]]);
    assert.deepEqual(weeks('codex_gate'), [[NEWER, 1, 1, null, null, 90, ['tokens']], [OLDER, 1, 0, null, 6, 30, []]]);
  }
});

test('stats checks: by week: a finding raised in one week and fixed in the next stands as fixed in the first', async () => {
  const env = await newEnv('stats-checks-week-fixed');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'W-1', [{ claude: [A], claudeEnd: SUNDAY }, { claude: [again('Still so.')], claudeEnd: MONDAY }, { claude: [], day: '11-03' }], [{ ...reworded('Still so.', 1), status: 'fixed' }]);
  assert.deepEqual(rowOf(await compute(env.state, jobs), 'claude_review')!.by_week.map(({ week, runs, ...part }) => [week, runs, endsOf({ runs, ...part })]), [[NEWER, 2, ends(0)], [OLDER, 1, ends(1, { fixed: 1 })]]);
});

test('stats checks: by week: what only Codex saw shows in the week of its finding, also when Claude read that round in the next week; a week in which nothing was compared and nothing counts says so', async () => {
  const env = await newEnv('stats-checks-week-only');
  const jobs = new JobStore(env.state);
  const ledger = [entry('R1', 1, 'fixed', 'a.ts', 'A.', { reviewer: 'codex' })];
  // One job alone in a workspace of its own, by a row and its weeks.
  const only = async (workspace: string, id: ReviewCheckRow['id']): Promise<unknown[]> => {
    const row = rowOf(await compute(env.state, jobs, { days: 7, workspace }), id)!;
    return [range(row), row.by_week.map((part) => [part.week, range(part)])];
  };
  await makeJob(jobs, 'W-1', [{ codex: [A], codexEnd: SUNDAY, claude: [], claudeEnd: MONDAY }, { codex: [], codexEnd: MONDAY }], ledger, { workspace: 'surely' });
  assert.deepEqual(await only('surely', 'codex_gate'), [[1, 1], [[NEWER, [0, 0]], [OLDER, [1, 1]]]]);
  assert.deepEqual(await only('surely', 'claude_review'), [[0, 0], [[NEWER, [0, 0]]]]);
  // Another major of Claude at the place, so that only the higher number is above 0.
  await makeJob(jobs, 'W-1', [{ codex: [A], codexEnd: SUNDAY, claude: [item('a.ts', 'C.')], claudeEnd: MONDAY }, { codex: [], codexEnd: MONDAY }], [...ledger, entry('R2', 1, 'open', 'a.ts', 'C.')], { workspace: 'perhaps' });
  assert.deepEqual(await only('perhaps', 'codex_gate'), [[0, 1], [[NEWER, [0, 0]], [OLDER, [0, 1]]]]);
  // Codex alone in the older week, both in the newer one.
  await makeJob(jobs, 'W-1', [{ codex: [A], codexEnd: SUNDAY }, { codex: [], claude: [], day: '11-03' }], ledger, { workspace: 'alone' });
  assert.deepEqual(await only('alone', 'codex_gate'), [[0, 0], [[NEWER, [0, 0]], [OLDER, 'not compared']]]);
  // The round counts after the period, so the row has nothing to compare, and its week says the same
  // although its finding was seen by Codex alone.
  await makeJob(jobs, 'W-1', [{ codex: [A], codexEnd: SUNDAY, claude: [], claudeEnd: on('11-08', '00:30') }], ledger, { workspace: 'later' });
  assert.deepEqual(await only('later', 'codex_gate'), ['not compared', [[OLDER, 'not compared']]]);
});

test('stats checks: by size: a size of which no round was compared says so beside one with a number', async () => {
  const env = await newEnv('stats-checks-size-only');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'S-1', [{ codex: [A], claude: [] }], [entry('R1', 1, 'open')]);
  await makeJob(jobs, 'S-2', [{ codex: [A] }], [entry('R1', 1, 'open')]);
  await writeSize(jobs, 'S-1', 'small');
  await writeSize(jobs, 'S-2', 'complex');
  assert.deepEqual(rowOf(await compute(env.state, jobs), 'codex_gate')!.by_size.map((part) => [part.size, range(part)]), [['small', [1, 1]], ['complex', 'not compared']]);
});

test('stats checks: a cost of the Claude review in a week and at a size without an attempt and a finding stands in the row of the check alone', async () => {
  const env = await newEnv('stats-checks-part-cost');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'C-1', [{ claude: [], usd: 7, claudeEnd: SUNDAY }]);
  await writeSize(jobs, 'C-1', 'complex');
  // A record whose verdict is neither clean nor fix is no attempt. Its cost counts.
  await jobs.writeReview('app', 'C-1', 1, { ...(await jobs.readReview('app', 'C-1', 1))!, verdict: 'maybe' } as never);
  await makeJob(jobs, 'C-2', [{ claude: [], usd: 2 }]);
  await writeSize(jobs, 'C-2', 'small');
  const row = rowOf(await compute(env.state, jobs), 'claude_review')!;
  assert.deepEqual([row.usd, row.by_size.map(({ size, usd }) => [size, usd]), row.by_week.map(({ week, usd }) => [week, usd])], [9, [['small', 2]], [[NEWER, 2]]]);
});

test('stats checks: the runs, the findings, their ends and both numbers of what only one saw add up to the row over its sizes and over its weeks', async () => {
  const env = await newEnv('stats-checks-parts-sum');
  const jobs = new JobStore(env.state);
  const inC = item('c.ts', 'C.');
  await makeJob(jobs, 'P-1', [{ codex: [A, inB], codexEnd: SUNDAY, claude: [item('a.ts', 'X.')], claudeEnd: MONDAY }, { codex: [inC], claude: [inC], day: '11-03' }], [
    entry('R1', 1, 'fixed'), entry('R2', 1, 'contested', 'b.ts', 'B.'), entry('R3', 1, 'fixed', 'a.ts', 'X.', { fixed_by_clean: 2 }), entry('R4', 2, 'open', 'c.ts', 'C.'),
  ]);
  await writeSize(jobs, 'P-1', 'small');
  await makeJob(jobs, 'P-2', [{ codex: [A, inB], claude: [], day: '11-01' }, { codex: [], claude: [inC] }], [entry('R1', 1, 'fixed'), entry('R4', 2, 'escalated', 'c.ts', 'C.')]);
  await writeSize(jobs, 'P-2', 'medium');
  await makeJob(jobs, 'P-3', [{ codex: [A], day: '11-01' }], [entry('R1', 1, 'open')], { state: 'pushed' });
  await attemptFile(jobs, 'P-3', 1, 'codex_gate', { ended: on('11-04'), seconds: 5, status: 'fail' });
  await attemptFile(jobs, 'P-3', 1, 'claude_review', { ended: on('11-01'), seconds: 5, status: 'fail', usd: 1 });
  const payload = await compute(env.state, jobs);
  assert.deepEqual([countsOf(rowOf(payload, 'codex_gate')!), countsOf(rowOf(payload, 'claude_review')!)], [[5, 1, 6, 2, 0, 2, 1, 1, 3, 4], [5, 1, 3, 1, 1, 0, 2, 0, 1, 2]]);
  for (const row of payload.reviews_and_checks) {
    assert.deepEqual([row.by_size.map(({ size }) => size), row.by_week.map(({ week }) => week)], [['small', 'medium', null], [NEWER, OLDER]]);
    assert.deepEqual([added(row.by_size), added(row.by_week)], [countsOf(row), countsOf(row)], row.id);
  }
});
