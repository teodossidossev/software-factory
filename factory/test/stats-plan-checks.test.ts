// The readers of a plan in "Reviews and checks" of Stats (src/stats-plan-checks.ts), read through the
// whole of Stats from saved check records in Europe/Sofia with a fixed now (2026-11-07 14:00 local, the
// period 2026-11-01 to 2026-11-07): whose a finding is after the parts of a check were joined, when it is
// fixed, goes on or is left, what only one reader saw, each reader's own amounts and days, the parts of a
// row by the size of the checked text and by week, and broken records. The records are joined
// with their own steps as the plan check does it (joinPlanSteps).
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { type GateTokens, type Job, JobStore } from '../src/jobs.js';
import { joinPlanSteps, type PlanStepRecord } from '../src/plan-steps.js';
import type { ReviewCheckRow } from '../src/stats-checks.js';
import { Stats, type StatsPayload, type StatsQuery } from '../src/stats.js';
import type { CodexCheck } from '../src/task-check-codex.js';
import { type CheckFinding, type CheckOutput, type CheckRecord, CheckStore, checkVerdict } from '../src/task-check.js';
import { newEnv } from './support/harness.js';

process.env.TZ = 'Europe/Sofia';
const NOW = new Date('2026-11-07T12:00:00.000Z');
const WEEK: StatsQuery = { days: 7, workspace: null };
// A time of a local day (Sofia is UTC+2 in November), and the time that is seconds before one.
const on = (day: string, time = '12:00'): string => new Date(`2026-${day}T${time}:00+02:00`).toISOString();
const before = (ts: string, seconds: number): string => new Date(Date.parse(ts) - seconds * 1000).toISOString();
const codexUsed = (total: number): GateTokens => ({ input: total - 100, cached_input: 50, output: 100 });
const sha = (version: number): string => version.toString(16).repeat(64).slice(0, 64);

const at = (where: string, problem = 'P.', severity: CheckFinding['severity'] = 'major', kind: CheckFinding['kind'] = 'missing'): CheckFinding => ({ kind, severity, where, problem, expected: 'E.' });
const outputOf = (findings: CheckFinding[] | null): CheckOutput | null => (findings === null ? null : { paraphrase: 'P.', findings, files: [], verdict: checkVerdict(findings) });
type Previous = ReadonlyArray<'resolved' | 'open'>;
const answers = (previous: Previous | undefined) => (previous === undefined ? {} : { previous: previous.map((status, index) => ({ id: `F${index + 1}`, status, note: 'N.' })) });

// What one reader said: its own findings, null for a failure, and its answers to F1, F2 and so on.
interface Part {
  found: CheckFinding[] | null;
  previous?: Previous;
  tokens?: number;
  ended?: string;
  seconds?: number;
}
interface Step extends Part {
  id?: string;
  kind?: 'fix' | 'comments';
  vendor?: 'claude' | 'codex';
  usd?: number | null;
}
// main belongs to vendor. codex is the reading beside a check of Claude. of is the version that a
// follow-up answers. usd is the plan check's own, before its steps are added. size is the word in the
// checked text, which is not saved without it.
interface Check extends Part {
  size?: string;
  version: number;
  vendor?: 'claude' | 'codex';
  codex?: Part;
  steps?: Step[];
  usd?: number | null;
  of?: number;
  ticket?: string;
  workspace?: string;
}

const failure = (found: unknown[] | null) => (found === null ? 'exit 2' : null);

function stepRecord({ id = 'blast_radius', kind = 'fix', vendor = 'claude', found, previous, usd = 0, tokens, ended, seconds = 60 }: Step, end: string): PlanStepRecord {
  const until = ended ?? end;
  return {
    ...(vendor === 'codex' ? { executor: 'codex' as const, tokens: tokens === undefined ? null : codexUsed(tokens) } : {}), id, findings: kind, output: found === null ? null : { summary: 'S.', findings: found }, ...answers(previous),
    error: failure(found), model: 'm', effort: null, skills: ['x'], cost_usd: vendor === 'codex' ? 0 : usd, started_at: before(until, seconds), ended_at: until,
  };
}

function recordOf({ version, vendor = 'claude', found, previous, codex, steps = [], usd = 0, tokens, ended = on('11-05'), seconds = 60, of, ticket = 'T-1', workspace = 'app' }: Check): CheckRecord {
  const beside = codex === undefined ? {} : { codex: {
    executor: 'codex', reason: 'both', status: codex.found === null ? 'failed' : 'checked', output: outputOf(codex.found), error: failure(codex.found), model: 'm', tokens: codex.tokens === undefined ? codexUsed(100) : codexUsed(codex.tokens),
    started_at: before(codex.ended ?? ended, codex.seconds ?? 60), ended_at: codex.ended ?? ended,
  } as CodexCheck };
  const record: CheckRecord = {
    workspace, ticket, sha256: sha(version), commit: null, status: found === null ? 'failed' : 'checked', output: outputOf(found), error: failure(found), executor: vendor, model: 'm', cost_usd: vendor === 'codex' ? 0 : usd,
    ...(vendor === 'codex' && tokens !== undefined ? { codex_tokens: codexUsed(tokens) } : {}), started_at: before(ended, seconds), ended_at: ended, ...beside, ...answers(previous), ...(of === undefined ? {} : { mode: 'follow_up' as const, follow_up_of: sha(of) }),
  };
  return joinPlanSteps({ record }, steps.map((step) => ({ record: stepRecord(step, ended) }))).record;
}

interface Saved {
  payload: StatsPayload;
  row: (id: ReviewCheckRow['id']) => ReviewCheckRow | undefined;
}
const job = (created: string, extra: Partial<Job> = {}): Job => ({
  workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'working',
  iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: created, updated_at: created, mr: null, ...extra,
} as Job);

// What Stats says of saved checks, each its own version of a plan. Without an end of its own a check
// ends on the day after the one before it, the first on 1 November. Every read has its own state.
let envs = 0;
async function read(checks: ReadonlyArray<Check | CheckRecord>, { jobs = [], query = WEEK }: { jobs?: Job[]; query?: StatsQuery } = {}): Promise<Saved> {
  envs += 1;
  const env = await newEnv(`stats-plan-checks-${envs}`);
  const store = new CheckStore(env.state);
  for (const [index, check] of checks.entries()) {
    if ('sha256' in check) {
      await store.write(check);
    } else {
      await store.write(recordOf({ ended: on(`11-0${index + 1}`), ...check }), check.size === undefined ? undefined : `---\nticket: T-1\nsize: ${check.size}\n---\n\n# T\n`);
    }
  }
  const jobStore = new JobStore(env.state);
  for (const one of jobs) {
    await jobStore.write(one);
  }
  const payload = await new Stats(env.state, jobStore, { now: () => NOW }).compute(query);
  return { payload, row: (id) => payload.reviews_and_checks.find((one) => one.id === id) };
}

const CLAUDE = 'claude_plan_check';
const CODEX = 'codex_plan_check';
const STEP = 'plan_step:blast_radius:claude';
const STEP_BY_CODEX = 'plan_step:blast_radius:codex';
type Numbers = Omit<ReviewCheckRow, 'id' | 'by_size' | 'by_week'>;
// The rows without their parts.
const ownNumbers = (rows: readonly ReviewCheckRow[]) => rows.map(({ by_size: _sizes, by_week: _weeks, ...row }) => row);
type Ends = Partial<Pick<ReviewCheckRow, 'fixed' | 'inferred' | 'dropped' | 'open'>>;
const endsOf = (row: Numbers | undefined) => (row === undefined ? null : { serious: row.serious, fixed: row.fixed, inferred: row.inferred, dropped: row.dropped, open: row.open });
const ends = (serious: number, known: Ends = {}) => ({ serious, fixed: 0, inferred: 0, dropped: 0, open: 0, ...known });
const runsOf = (row: ReviewCheckRow | undefined): [number, number] | null => (row === undefined ? null : [row.runs, row.failed]);
const only = (low: number, high = low) => ({ low, high });

// What becomes of the findings of a ticket over its checks, by the row of each reader.
interface EndCase {
  name: string;
  checks: Array<Omit<Check, 'version'>>;
  rows: Partial<Record<ReviewCheckRow['id'], ReturnType<typeof ends>>>;
}
const A = at('a.ts');
const NEXT = { of: 1 };
const END_CASES: EndCase[] = [
  { name: 'the next answer says resolved', checks: [{ found: [A] }, { found: [], previous: ['resolved'], ...NEXT }], rows: { [CLAUDE]: ends(1, { fixed: 1 }) } },
  { name: 'the next check has no answer to it and raises nothing there', checks: [{ found: [A] }, { found: [at('b.ts')] }], rows: { [CLAUDE]: ends(2, { fixed: 1, inferred: 1, open: 1 }) } },
  { name: 'the next check was read by Codex, which raises nothing there', checks: [{ found: [A] }, { vendor: 'codex', found: [] }], rows: { [CLAUDE]: ends(1, { fixed: 1, inferred: 1 }), [CODEX]: ends(0) } },
  { name: 'the next check was read by Codex, which raises something there', checks: [{ found: [A] }, { vendor: 'codex', found: [at('A.ts:7')] }], rows: { [CLAUDE]: ends(1, { open: 1 }), [CODEX]: ends(1, { open: 1 }) } },
  { name: 'it comes back at another line', checks: [{ found: [at('src/a.ts:12-14, 20')] }, { found: [at('SRC/a.ts :9', 'Other words.')] }], rows: { [CLAUDE]: ends(1, { open: 1 }) } },
  { name: 'it comes back at two files without their lines', checks: [{ found: [at('a.ts:12, b.ts:3–5')] }, { found: [at('a.ts, b.ts')] }], rows: { [CLAUDE]: ends(1, { open: 1 }) } },
  { name: 'the number behind a colon and a blank is no line', checks: [{ found: [at('Decisions: 5')] }, { found: [at('Decisions: 8')] }], rows: { [CLAUDE]: ends(2, { fixed: 1, inferred: 1, open: 1 }) } },
  { name: 'it comes back as a nit alone', checks: [{ found: [A] }, { found: [at('a.ts', 'P.', 'nit')] }], rows: { [CLAUDE]: ends(1, { fixed: 1, inferred: 1 }) } },
  { name: 'it comes back at another place', checks: [{ found: [A] }, { found: [at('src/a.ts')] }], rows: { [CLAUDE]: ends(2, { fixed: 1, inferred: 1, open: 1 }) } },
  { name: 'the next answer says open and raises nothing there', checks: [{ found: [A] }, { found: [], previous: ['open'], ...NEXT }], rows: { [CLAUDE]: ends(1, { open: 1 }) } },
  { name: 'the next answer says resolved and raises another there', checks: [{ found: [A] }, { found: [at('a.ts', 'New.')], previous: ['resolved'], ...NEXT }], rows: { [CLAUDE]: ends(2, { fixed: 1, open: 1 }) } },
  {
    name: 'the next answer says resolved while a step raises its first one there', checks: [{ found: [A], steps: [{ found: [] }] }, { found: [], previous: ['resolved'], ...NEXT, steps: [{ found: [A] }] }],
    rows: { [CLAUDE]: ends(1, { fixed: 1 }), [STEP]: ends(1, { open: 1 }) },
  },
  { name: 'two at one place, one resolved and one open', checks: [{ found: [A, at('a.ts:3', 'Q.')] }, { found: [], previous: ['resolved', 'open'], ...NEXT }], rows: { [CLAUDE]: ends(2, { open: 2 }) } },
  { name: 'two at one place, one resolved and the other without an answer', checks: [{ found: [A, at('a.ts:3', 'Q.')] }, { found: [], previous: ['resolved'], ...NEXT }], rows: { [CLAUDE]: ends(2, { fixed: 2 }) } },
  {
    name: 'a check without any answer stands between two others', checks: [{ found: [A] }, { found: null, codex: { found: null }, steps: [{ found: null }] }, { found: [at('a.ts', 'Again.')] }],
    rows: { [CLAUDE]: ends(1, { open: 1 }), [CODEX]: ends(0), [STEP]: ends(0) },
  },
  { name: 'only a step answers in the next check and raises nothing there', checks: [{ found: [A] }, { found: null, steps: [{ found: [] }] }], rows: { [CLAUDE]: ends(1, { fixed: 1, inferred: 1 }), [STEP]: ends(0) } },
  { name: 'only a step answers in the next check and raises something there', checks: [{ found: [A] }, { found: null, steps: [{ found: [A] }] }], rows: { [CLAUDE]: ends(1, { open: 1 }), [STEP]: ends(1, { open: 1 }) } },
  { name: 'the step resolves its own finding, not that of the plan check at the same place', checks: [
    { found: [A], steps: [{ found: [at('a.ts', 'Q.')] }] }, { found: [], previous: ['open'], ...NEXT, steps: [{ found: [], previous: ['resolved'] }] },
  ], rows: { [CLAUDE]: ends(1, { open: 1 }), [STEP]: ends(1, { fixed: 1 }) } },
  // F2 of the first check is the factory's, so F3 is the finding in b.ts.
  { name: 'the answers count what the factory added to the check before', checks: [{ found: [A, at('scope:'), at('b.ts')] }, { found: [], previous: ['open', 'open', 'resolved'], ...NEXT }], rows: { [CLAUDE]: ends(2, { fixed: 1, open: 1 }) } },
  { name: 'the version that the answers belong to is gone', checks: [{ found: [A] }, { found: [], previous: ['resolved'], of: 9 }], rows: { [CLAUDE]: ends(1, { fixed: 1, inferred: 1 }) } },
  { name: 'a finding that was fixed comes back as a new one', checks: [{ found: [A] }, { found: [] }, { found: [A] }], rows: { [CLAUDE]: ends(2, { fixed: 1, inferred: 1, open: 1 }) } },
  { name: 'what the factory adds counts for no reader', checks: [{ found: [at('scope:'), at('slice norm')], codex: { found: [at('scope:')] } }], rows: { [CLAUDE]: ends(0), [CODEX]: ends(0) } },
];
for (const { name, checks, rows } of END_CASES) {
  test(`stats plan checks: ends of findings: ${name}`, async () => {
    const { payload } = await read(checks.map((check, index) => ({ version: index + 1, ...check })));
    assert.deepEqual(Object.fromEntries(payload.reviews_and_checks.map((row) => [row.id, endsOf(row)])), rows);
  });
}

test('stats plan checks: the answers to a version that was checked again after the follow-up say nothing', async () => {
  const { row } = await read([
    { version: 2, found: [A], ended: on('11-01') }, { version: 3, found: [], previous: ['resolved'], of: 1, ended: on('11-02') }, { version: 1, found: [at('b.ts')], ended: on('11-03') },
  ]);
  assert.deepEqual(endsOf(row(CLAUDE)), ends(2, { fixed: 1, inferred: 1, open: 1 }));
});

test('stats plan checks: a finding that is still open is left once a job of its ticket was created after the last check, an archived job too', async () => {
  const checks: Check[] = [{ version: 1, found: [A], ended: on('11-01') }, { version: 2, found: [], previous: ['open'], of: 1, ended: on('11-03') }];
  const end = async (...jobs: Job[]) => endsOf((await read(checks, { jobs })).row(CLAUDE));
  const [left, open] = [ends(1, { dropped: 1 }), ends(1, { open: 1 })];
  assert.deepEqual(await end(job(on('11-04'))), left);
  assert.deepEqual(await end(job(on('11-02'))), open);
  assert.deepEqual(await end(job(on('11-03'))), open);
  assert.deepEqual(await end(job(on('11-04'), { ticket: 'T-2' }), job(on('11-04'), { workspace: 'web' })), open);
  // The last check of the ticket counts, also one in which nobody answered.
  assert.deepEqual(endsOf((await read([...checks, { version: 3, found: null, ended: on('11-05') }], { jobs: [job(on('11-04'))] })).row(CLAUDE)), open);
  const env = await newEnv('stats-plan-checks-archived');
  const store = new JobStore(env.state);
  await store.write(job(on('11-04'), { state: 'aborted' }));
  await store.archive('app', 'T-1');
  await new CheckStore(env.state).write(recordOf(checks[0]!));
  await new CheckStore(env.state).write(recordOf(checks[1]!));
  assert.deepEqual((await new Stats(env.state, store, { now: () => NOW }).compute(WEEK)).reviews_and_checks.map(endsOf), [left]);
});

test('stats plan checks: Claude and the Codex reading beside it have a row each, with its own run, finding, amounts and day', async () => {
  const both: Check = { version: 1, found: [A], ended: on('11-05'), seconds: 120, usd: 0.5, codex: { found: [at('b.ts')], tokens: 2000, ended: on('11-05', '12:03'), seconds: 300 } };
  const { payload, row } = await read([both]);
  const shared = { runs: 1, failed: 0, ...ends(1, { open: 1 }), unknown: 0, only: only(1), at_least: [] };
  assert.deepEqual([ownNumbers(payload.reviews_and_checks), payload.plan_checks_compared, payload.rounds_compared], [[{ id: CLAUDE, ...shared, usd: 0.5, tokens: null, seconds: 120 }, { id: CODEX, ...shared, usd: null, tokens: 2000, seconds: 300 }], 1, 0]);
  assert.deepEqual([row(STEP), row('codex_gate')], [undefined, undefined]);

  for (const [failed, answered, check] of [[CLAUDE, CODEX, { ...both, found: null }], [CODEX, CLAUDE, { ...both, codex: { ...both.codex!, found: null } }]] as const) {
    const one = await read([check]);
    assert.deepEqual([runsOf(one.row(failed)), one.row(failed)!.serious, one.row(failed)!.only], [[1, 1], 0, null]);
    assert.deepEqual([runsOf(one.row(answered)), one.row(answered)!.serious, one.row(answered)!.only, one.payload.plan_checks_compared], [[1, 0], 1, null, 0]);
  }
});

test('stats plan checks: a joined check counts the findings of a step for the step alone, with findings: fix and with comments', async () => {
  const blocker = at('a.ts', 'The callers break.', 'blocker');
  for (const [kind, saved] of [['fix', ['P.', 'Blast radius: The callers break.']], ['comments', ['P.']]] as const) {
    const record = recordOf({ version: 1, found: [at('b.ts')], steps: [{ kind, found: [blocker] }] });
    assert.deepEqual(record.output!.findings.map(({ problem }) => problem), saved);
    const { row, payload } = await read([record]);
    assert.deepEqual([row(CLAUDE)!.serious, row(STEP)!.serious, row(CLAUDE)!.only, row(STEP)!.only, payload.plan_checks_compared], [1, 1, only(1), only(1), 1], kind);
  }
  // A blocker of the step alone.
  const { row } = await read([{ version: 1, found: [], steps: [{ found: [blocker] }] }]);
  assert.deepEqual([row(STEP)!.only, row(CLAUDE)!.serious, row(CLAUDE)!.only], [only(1), 0, only(0)]);
});

// What only one saw when a step and the plan check each raise one finding, given by their where or whole.
const ONLY_CASES: Array<{ name: string; step: string | CheckFinding; plan: string | CheckFinding; both: { low: number; high: number } }> = [
  { name: 'a Decision and a range with it', step: 'Decision 6; factory/src/a.ts:12', plan: 'Decisions 5–7', both: only(0, 1) },
  { name: 'a Decision and a list with it', step: 'Decision 8', plan: 'Decisions 5, 6 and 8', both: only(0, 1) },
  { name: 'a Decision between the numbers of a list', step: 'Decision 7', plan: 'Decisions 5, 6 and 8', both: only(1) },
  { name: 'two Decisions', step: 'Decision 6', plan: 'Decision 8', both: only(1) },
  { name: 'the number of a Decision and a line', step: 'Decision 12', plan: 'a.ts:12', both: only(1) },
  { name: 'one section', step: 'Tests and acceptance', plan: 'Tests and acceptance, the third point', both: only(0, 1) },
  { name: 'a section and a Decision in it', step: 'Decisions', plan: 'Decisions, Decision 3', both: only(1) },
  { name: 'the longer of two headings', step: 'Decisions taken without asking', plan: 'Decisions', both: only(1) },
  { name: 'the first of two headings', step: 'Goal, against Files', plan: 'Files', both: only(1) },
  { name: 'a file in another folder', step: 'factory/src/a.ts:12', plan: '`a.ts` (the reader)', both: only(0, 1) },
  { name: 'a file without an extension', step: 'factory/bin/sf', plan: 'bin/sf:3', both: only(0, 1) },
  { name: 'two files of one folder', step: 'src/a.ts', plan: 'src/b.ts', both: only(1) },
  { name: 'an ordinal behind a Decision', step: 'Decision 6, 2nd sentence', plan: 'Decision 2', both: only(1) },
  { name: 'a lower number after a dash', step: 'Decision 6 - 2 files', plan: 'Decision 4', both: only(1) },
  { name: 'a path whose last part is a number', step: 'docs/adr/0006', plan: 'docs/adr/0006 (Part 2)', both: only(0, 1) },
  { name: 'a file with a dash and one with a line in brackets behind it', step: 'a.ts—the reader', plan: 'src/a.ts(12)', both: only(0, 1) },
  { name: 'an abbreviation in two sections', step: 'Goal, e.g. the title', plan: 'Files, e.g. the title', both: only(1) },
  { name: 'the same other text', step: 'The front matter', plan: 'the  front matter', both: only(0, 1) },
  { name: 'two other texts', step: 'the front matter', plan: 'the title', both: only(1) },
  { name: 'the same words at the same place', step: at('Decision 6', 'P.'), plan: at('Decision 6', 'P.'), both: only(0) },
  { name: 'the same words but for blanks, capital letters and the kind', step: at('a.ts:12', 'No test for failure'), plan: at('a.ts:12', 'NO  TEST   for failure', 'major', 'unclear'), both: only(0) },
  { name: 'other words at the same place', step: at('a.ts:12', 'No test for failure'), plan: at('a.ts:12', 'Wrong failure message', 'major', 'unclear'), both: only(0, 1) },
];
for (const { name, step, plan, both } of ONLY_CASES) {
  test(`stats plan checks: what only one reader saw: ${name}`, async () => {
    const whole = (finding: string | CheckFinding, problem: string): CheckFinding => (typeof finding === 'string' ? at(finding, problem) : finding);
    const { row } = await read([{ version: 1, found: [whole(plan, 'Of the plan check.')], steps: [{ found: [whole(step, 'Of the step.')] }] }]);
    assert.deepEqual([row(STEP)!.only, row(CLAUDE)!.only], [both, both]);
  });
}

test('stats plan checks: a nit in the same words was seen by both, and another nit at the place changes nothing', async () => {
  for (const [problem, range] of [['P.', only(0)], ['Q.', only(1)]] as const) {
    assert.deepEqual((await read([{ version: 1, found: [A], steps: [{ found: [at('a.ts', problem, 'nit')] }] }])).row(CLAUDE)!.only, range);
  }
});

test('stats plan checks: a follow-up that raises again what both had raised adds nothing to what only one saw', async () => {
  const raised = { found: [at('a.ts', 'Of the plan check.')], steps: [{ found: [at('b.ts', 'Of the step.')] }] };
  const first = await read([{ version: 1, ...raised }]);
  const again = await read([{ version: 1, ...raised }, { version: 2, ...raised }]);
  assert.deepEqual([first.row(CLAUDE)!.only, first.row(STEP)!.only], [only(1), only(1)]);
  assert.deepEqual([again.row(CLAUDE)!.only, again.row(STEP)!.only, again.row(CLAUDE)!.serious, again.payload.plan_checks_compared], [only(1), only(1), 1, 2]);
});

test('stats plan checks: a failed step with findings: fix fails the record of a ready plan check and counts as failed in both rows; beside a serious finding only the step failed', async () => {
  const ready = recordOf({ version: 1, found: [], steps: [{ found: null }] });
  assert.equal(ready.status, 'failed');
  const failed = await read([ready]);
  assert.deepEqual([runsOf(failed.row(CLAUDE)), runsOf(failed.row(STEP))], [[1, 1], [1, 1]]);
  const held = await read([{ version: 1, found: [A], steps: [{ found: null }] }]);
  assert.deepEqual([runsOf(held.row(CLAUDE)), runsOf(held.row(STEP)), held.row(CLAUDE)!.serious], [[1, 0], [1, 1], 1]);
});

test('stats plan checks: the dollars of the plan check are those of the record without its steps; one unknown cost of a step leaves both unknown; Codex has tokens', async () => {
  const usd = async (step: Step, check: Partial<Check> = {}): Promise<unknown[]> => {
    const record = recordOf({ version: 1, found: [], usd: 2, steps: [step], ...check });
    const { row } = await read([record]);
    const [plan, own] = [row(check.vendor === 'codex' ? CODEX : CLAUDE)!, row(step.vendor === 'codex' ? STEP_BY_CODEX : STEP)!];
    return [record.cost_usd, [plan.usd, plan.tokens, plan.at_least], [own.usd, own.tokens, own.at_least]];
  };
  assert.deepEqual(await usd({ found: [], usd: 1 }), [3, [2, null, []], [1, null, []]]);
  assert.deepEqual(await usd({ found: [], usd: null }), [null, [null, null, ['usd']], [null, null, ['usd']]]);
  assert.deepEqual(await usd({ found: [], usd: 0.5 }, { vendor: 'codex', tokens: 2000 }), [0.5, [null, 2000, []], [0.5, null, []]]);
  assert.deepEqual(await usd({ found: [], vendor: 'codex', tokens: 7000 }), [2, [2, null, []], [null, 7000, []]]);
  assert.deepEqual(await usd({ found: null, vendor: 'codex' }, { found: [A] }), [2, [2, null, []], [null, null, ['tokens']]]);
});

test('stats plan checks: a step that Claude and then Codex read is one reader with two rows, and its tokens stand nowhere else', async () => {
  const { row, payload } = await read([
    { version: 1, found: [], usd: 1, steps: [{ found: [A], usd: 0.25 }] }, { version: 2, found: [], usd: 1, of: 1, steps: [{ vendor: 'codex', found: [], previous: ['resolved'], tokens: 7777 }] },
  ]);
  assert.deepEqual([endsOf(row(STEP)), row(STEP)!.usd, row(STEP)!.tokens], [ends(1, { fixed: 1 }), 0.25, null]);
  assert.deepEqual([endsOf(row(STEP_BY_CODEX)), row(STEP_BY_CODEX)!.usd, row(STEP_BY_CODEX)!.tokens], [ends(0), null, 7777]);
  assert.equal(JSON.stringify({ ...payload, reviews_and_checks: ownNumbers(payload.reviews_and_checks) }).split('7777').length, 2);
  assert.deepEqual([payload.totals.codex_tokens, payload.totals.cost_usd], [{ input: 0, cached_input: 0, output: 0 }, 2.25]);
});

test('stats plan checks: a check whose readers end on both sides of midnight counts on the later day, each reader on its own', async () => {
  const [evening, night] = [on('10-31', '23:58'), on('11-01', '00:02')];
  const claudeFirst = await read([{ version: 1, found: [A], ended: evening, codex: { found: [at('b.ts')], ended: night } }]);
  assert.deepEqual([claudeFirst.payload.plan_checks_compared, claudeFirst.row(CLAUDE), claudeFirst.row(CODEX)!.only, claudeFirst.row(CODEX)!.runs], [1, undefined, only(1), 1]);
  const codexFirst = await read([{ version: 1, found: [A], ended: night, codex: { found: [at('b.ts')], ended: evening } }]);
  assert.deepEqual([codexFirst.payload.plan_checks_compared, codexFirst.row(CODEX), codexFirst.row(CLAUDE)!.only], [1, undefined, only(1)]);
});

test('stats plan checks: an old record without an executor and without steps is a run of the Claude plan check that nothing is compared with', async () => {
  const { executor: _executor, ...old } = recordOf({ version: 1, found: [A] });
  const { payload } = await read([old]);
  assert.deepEqual([ownNumbers(payload.reviews_and_checks), payload.plan_checks_compared], [[{ id: CLAUDE, runs: 1, failed: 0, ...ends(1, { open: 1 }), unknown: 0, only: null, usd: 0, tokens: null, seconds: 60, at_least: [] }], 0]);
});

test('stats plan checks: the plan checks stand before the steps, those by their names, Claude before Codex', async () => {
  const steps: Step[] = [{ id: 'names', found: [] }, { id: 'blast_radius', vendor: 'codex', found: [] }, { id: 'Zero', found: [] }, { id: 'ascii-only', found: [] }];
  const { payload } = await read([{ version: 1, vendor: 'codex', found: [], steps }, { version: 2, found: [], steps: [{ found: [] }] }]);
  assert.deepEqual(payload.reviews_and_checks.map(({ id }) => id), [CLAUDE, CODEX, 'plan_step:ascii-only:claude', STEP, STEP_BY_CODEX, 'plan_step:names:claude', 'plan_step:Zero:claude']);
});

test('stats plan checks: a chosen workspace counts its own checks, and a ticket of the same name in another workspace is another one', async () => {
  const checks: Check[] = [{ version: 1, found: [A] }, { version: 2, found: [], workspace: 'web' }];
  assert.deepEqual(endsOf((await read(checks)).row(CLAUDE)), ends(1, { open: 1 }));
  assert.deepEqual(endsOf((await read(checks, { query: { weeks: 6, workspace: 'web' } })).row(CLAUDE)), ends(0));
});

// Sunday evening and Monday morning, 1 and 2 November, and the Mondays of their weeks.
const [SUNDAY, MONDAY] = [on('11-01', '23:30'), on('11-02', '00:30')];
const [OLDER, NEWER] = ['2026-10-26', '2026-11-02'];
// The counts that add up over the sizes and over the weeks of a row. "Not compared" adds nothing.
const countsOf = ({ runs, failed, serious, fixed, inferred, dropped, open, unknown, only: range }: Numbers): number[] => [runs, failed, serious, fixed, inferred, dropped, open, unknown, range?.low ?? 0, range?.high ?? 0];
const added = (parts: readonly Numbers[]): number[] => parts.map(countsOf).reduce((sums, counts) => sums.map((sum, index) => sum + counts[index]!));

test('stats plan checks: by size: a run has the size of its own text, and a finding that of the text in which its reader raised it first', async () => {
  const { row } = await read([
    { version: 1, size: 'complex', found: [A], usd: 1, steps: [{ found: [at('b.ts')], usd: 2 }] },
    { version: 2, size: 'medium', found: [], usd: 4, previous: ['resolved'], of: 1, steps: [{ found: [at('b.ts', 'Still so.')], usd: 8 }] },
  ]);
  const sizes = (id: ReviewCheckRow['id']) => row(id)!.by_size.map((part) => [part.size, part.runs, part.usd, endsOf(part)]);
  assert.deepEqual(sizes(CLAUDE), [['medium', 1, 4, ends(0)], ['complex', 1, 1, ends(1, { fixed: 1 })]]);
  assert.deepEqual(sizes(STEP), [['medium', 1, 8, ends(0)], ['complex', 1, 2, ends(1, { open: 1 })]]);
});

test('stats plan checks: by size: a text with another word and a record without a text have no size recorded', async () => {
  const { row, payload } = await read([{ version: 1, size: 'large', found: [A] }, { version: 2, found: [at('b.ts')] }, { version: 3, size: 'small', found: [] }]);
  assert.deepEqual(row(CLAUDE)!.by_size.map(({ size, runs, serious }) => [size, runs, serious]), [['small', 1, 0], [null, 2, 2]]);
  assert.equal(payload.notes.unreadable, 0);
});

test('stats plan checks: by week: a run on Sunday at 23:30 and one on Monday at 00:30 stand in two weeks with their own amounts, and what the first raised and the second resolved is fixed in the first', async () => {
  const { row } = await read([{ version: 1, found: [A], usd: 1, seconds: 30, ended: SUNDAY }, { version: 2, found: [], usd: 2, seconds: 90, previous: ['resolved'], of: 1, ended: MONDAY }]);
  assert.deepEqual(row(CLAUDE)!.by_week.map((part) => [part.week, part.runs, part.usd, part.seconds, endsOf(part)]), [[NEWER, 1, 2, 90, ends(0)], [OLDER, 1, 1, 30, ends(1, { fixed: 1 })]]);
});

test('stats plan checks: a week and a size in which one reader alone read each plan are not compared, and those in which two did have a number or a range', async () => {
  const beside = { found: [at('c.ts')] };
  const { row } = await read([
    { version: 1, size: 'small', found: [A], ended: SUNDAY }, { version: 2, size: 'medium', found: [at('b.ts'), at('c.ts:4', 'Other words.')], codex: beside, ended: MONDAY },
  ]);
  const onlyIn = (parts: readonly Numbers[]) => parts.map((part) => part.only);
  assert.deepEqual([row(CLAUDE)!.only, onlyIn(row(CLAUDE)!.by_week), onlyIn(row(CLAUDE)!.by_size)], [only(1, 2), [only(1, 2), null], [null, only(1, 2)]]);
  assert.deepEqual([row(CODEX)!.only, onlyIn(row(CODEX)!.by_week), onlyIn(row(CODEX)!.by_size)], [only(0, 1), [only(0, 1)], [only(0, 1)]]);
  // Two readers in which neither found anything were compared too.
  const clean = await read([{ version: 1, found: [], codex: { found: [] } }]);
  assert.deepEqual(onlyIn([...clean.row(CLAUDE)!.by_week, ...clean.row(CLAUDE)!.by_size]), [only(0), only(0)]);
});

test('stats plan checks: the runs, the findings, their ends and both numbers of what only one saw add up to the row over its sizes and over its weeks', async () => {
  const { payload, row } = await read([
    { version: 1, size: 'small', found: [A, at('b.ts')], codex: { found: [at('b.ts', 'Other words.')] }, steps: [{ found: null }], ended: on('11-01', '10:00') },
    { version: 2, size: 'complex', found: [at('b.ts'), at('d.ts')], previous: ['resolved', 'open'], of: 1, codex: { found: null }, steps: [{ found: [at('e.ts')] }], ended: SUNDAY },
    { version: 3, found: null, codex: { found: [at('f.ts')] }, steps: [{ found: [] }], ended: MONDAY },
    { version: 4, size: 'medium', found: [A], codex: { found: [] }, steps: [{ found: [A] }], ticket: 'T-2', ended: on('11-04') },
  ], { jobs: [job(on('11-05'), { ticket: 'T-2' })] });
  assert.deepEqual([CLAUDE, CODEX, STEP].map((id) => countsOf(row(id as ReviewCheckRow['id'])!)), [
    [4, 1, 4, 3, 2, 1, 0, 0, 2, 3], [4, 1, 2, 1, 1, 0, 1, 0, 1, 2], [4, 1, 2, 1, 1, 1, 0, 0, 1, 1],
  ]);
  for (const one of payload.reviews_and_checks) {
    assert.deepEqual([one.by_size.map(({ size }) => size), one.by_week.map(({ week }) => week)], [['small', 'medium', 'complex', null], [NEWER, OLDER]]);
    assert.deepEqual([added(one.by_size), added(one.by_week)], [countsOf(one), countsOf(one)], one.id);
  }
});

test('stats plan checks: broken parts of a record are left out or count as unknown, and no text of a finding is in the payload', async () => {
  const env = await newEnv('stats-plan-checks-broken');
  const store = new CheckStore(env.state);
  const good = recordOf({ version: 1, found: [at('SECRET-WHERE', 'SECRET-PROBLEM')] });
  await store.write(good);
  const write = async (version: number, extra: Record<string, unknown>): Promise<void> => {
    const record = { ...recordOf({ version, found: [], ticket: `B-${version}` }), ...extra };
    await store.write(record as CheckRecord);
    await writeFile(store.path('app', record.ticket, sha(version)), JSON.stringify(record));
  };
  await write(2, { output: { findings: 'none' }, own_steps: 'none', previous: 'none', codex: [] });
  await write(3, { output: { findings: [null, 7, { severity: 'major' }, { severity: 'huge', where: 4 }] }, own_steps: [null, { id: 7 }, { id: 'odd', output: { findings: null }, started_at: 5, ended_at: 'never', cost_usd: 'x' }], previous: [null, { id: 4, status: 'resolved' }, { id: 'F99', status: 'open' }] });
  await write(4, { ended_at: 'no time' });
  const payload = await new Stats(env.state, new JobStore(env.state), { now: () => NOW }).compute(WEEK);
  const row = payload.reviews_and_checks.find(({ id }) => id === CLAUDE)!;
  assert.deepEqual([payload.reviews_and_checks.length, row.runs, row.failed, row.serious], [1, 3, 1, 2]);
  assert.equal(JSON.stringify(payload).includes('SECRET'), false);
});
