// A review round's captured inputs (execution/review-round.ts) read by the workflow adapter
// (src/workflow-review-input.ts) into the parallel join of the classic template's review_round
// (src/workflow-parallel.ts): rounds prepared, decided by the classic roundOutcome and captured over
// a real job directory with the reviewers' attempts written as the execution writes them; then the
// adapter's inputs joined by evaluateParallel. All pass, one reviewer, missing and foreign attempts,
// raw findings that pass once a delta round or an accepted risk drops them, a raw pass that gains
// the factory's findings, a failed attempt, fixed and left reopenings, the user's Must fix and the
// redaction of what the capture keeps.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { gapLine } from '../src/decision-records.js';
import { prepareRound, recordBudgetHold, recordReviewRound, type RoundDeps } from '../src/execution/review-round.js';
import { type GateRecord, type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import type { DeltaReads } from '../src/review-delta.js';
import { readReviewerResult, recordPublishedResult, type ResultAttemptRef, type ReviewerStep } from '../src/review-result-store.js';
import { metricsOf, type ReviewResult, verdictResult } from '../src/review-results.js';
import { type ReviewItem, sensitiveItem } from '../src/review.js';
import { type GatePlace, roundOutcome, type SessionEnd } from '../src/round.js';
import { DASHBOARD_TOKEN_FILE } from '../src/secrets.js';
import { type EffectiveWorkflow, loadWorkflow } from '../src/workflow.js';
import type { WorkflowContext } from '../src/workflow-evaluator.js';
import { evaluateParallel, type ParallelJoined, type ParallelPosition, planParallel } from '../src/workflow-parallel.js';
import { REVIEW_ROUND_CHILDREN, REVIEW_ROUND_GROUP, reviewParallelInput, type ReviewParallelInput, type ReviewRoundInputV1 } from '../src/workflow-review-input.js';

const TOKEN = 'ab'.repeat(32);
const AT = '2026-12-01T10:00:00.000Z';
interface Verdict { verdict: 'clean' | 'fix'; summary: string; items: ReviewItem[]; accepted_sensitive: string[] }
const CLEAN: Verdict = { verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [] };
const major = (path: string, problem: string, extra: Partial<ReviewItem> = {}): ReviewItem => ({ path, problem, expected: 'Better.', severity: 'major', ...extra });
const fixOf = (...items: ReviewItem[]): Verdict => ({ ...CLEAN, verdict: 'fix', summary: 'Problems.', items });

function entry(id: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: `src/${id}.ts`, problem: `Problem ${id}.`, expected: 'Fixed.', status, response: `Response ${id}.`,
    evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

// A reviewer of a round: its verdict (or an error), whether it ran in this round (fresh) or its record
// is stored from an earlier run, and whether its record names its attempt (legacy: no).
interface Reviewer {
  output?: Verdict;
  error?: string;
  fresh?: boolean;
  legacy?: boolean;
}

interface Scenario {
  place: GatePlace;
  claude?: Reviewer;
  gate?: Reviewer;
  ledger?: LedgerEntry[];
  // The items each verdict's delta round drops, by path.
  outside?: string[];
  // The factory's items for a verdict.
  extra?: ReviewItem[];
  gateOn?: boolean;
  important?: boolean;
}

interface World {
  jobs: JobStore;
  job: Job;
  config: Config;
  lines: string[];
  deps: (scenario: Scenario) => RoundDeps;
}

async function world(name: string, iteration = 2): Promise<World> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `sf-review-input-${name}-`)));
  const state = join(root, 'state');
  const jobs = new JobStore(state);
  await mkdir(jobs.iterationDir('app', 'R-1', iteration), { recursive: true });
  await writeFile(join(state, DASHBOARD_TOKEN_FILE), `${TOKEN}\n`, { mode: 0o600 });
  const job = { workspace: 'app', ticket: 'R-1', iteration, created_at: AT, worktree: join(root, 'worktree'), gate_fixes: 1, gate_tokens: 700, gate_budget_from: 200, stalled_fixes: 1 } as Job;
  const config = { stateDir: state, gate: { on: true }, gateMaxTokens: 1000, gateMaxRounds: 5, maxIterations: 3 } as Config;
  const lines: string[] = [];
  const deps = (scenario: Scenario): RoundDeps => ({
    jobs, config: { ...config, gate: scenario.gateOn === false ? { on: false, reason: 'off' } : config.gate } as Config,
    withinDelta: async <R extends ReviewRecord | GateRecord>(_job: Job, record: R | undefined): Promise<[R | undefined, ReviewItem[]]> => {
      if (record === undefined || !('verdict' in record)) {
        return [record, []];
      }
      const outside = record.items.filter((item) => (scenario.outside ?? []).includes(String(item.path)));
      return [{ ...record, items: record.items.filter((item) => !outside.includes(item)) }, outside];
    },
    deltaReads: () => ({ meta: async () => ({}) }) as unknown as DeltaReads,
    unaccepted: async () => scenario.extra ?? [],
    log: (line) => lines.push(line),
  });
  return { jobs, job, config, lines, deps };
}

// Writes a reviewer's attempt and record as the execution does; the end of a fresh one.
async function reviewer(w: World, step: ReviewerStep, given: Reviewer): Promise<SessionEnd | undefined> {
  const { jobs, job } = w;
  const output = given.error === undefined ? given.output : undefined;
  const ref = await recordPublishedResult(jobs, job, step, job.iteration, AT, (scrub, attempt) => verdictResult(step, job.iteration, output, step === 'claude_review' ? 'claude' : 'codex', metricsOf({
    startedAt: AT, endedAt: AT, ...(step === 'codex_gate' ? { tokens: { input: 300, cached_input: 0, output: 200 } } : { costUsd: 0.5 }), role: 'joint',
  }, scrub), scrub, attempt), (line) => w.lines.push(line));
  assert.ok(ref !== undefined);
  const named = given.legacy === true ? {} : { result_attempt: ref };
  const times = { started_at: AT, ended_at: AT };
  if (step === 'claude_review') {
    await jobs.writeReview('app', 'R-1', job.iteration, output !== undefined ? { reviewer: 'claude', ...output, cost_usd: 0.5, ...times, ...named } : { reviewer: 'claude', error: given.error ?? 'failed', ...named });
  } else {
    const tokens = { input: 300, cached_input: 0, output: 200 };
    await jobs.writeGate('app', 'R-1', job.iteration, output !== undefined ? { reviewer: 'codex', ...output, tokens, ...times, ...named } : { reviewer: 'codex', error: given.error ?? 'failed', tokens, ...times, ...named });
  }
  return given.fresh === false ? undefined : { result_attempt: ref };
}

// Prepares, decides and captures the round of the scenario; the capture, its paths, the outcome and
// the sidecars the round names, read back.
async function captured(w: World, scenario: Scenario): Promise<{ round: ReviewRoundInputV1; paths: string[]; kind: string; sidecars: Record<string, ReviewResult> }> {
  const job = { ...w.job, ...(scenario.important === true ? { important: true as const } : {}) };
  await w.jobs.writeLedger('app', 'R-1', scenario.ledger ?? []);
  const ends: { claude?: SessionEnd; gate?: SessionEnd } = {};
  if (scenario.claude !== undefined) {
    ends.claude = await reviewer(w, 'claude_review', scenario.claude);
  }
  if (scenario.gate !== undefined) {
    ends.gate = await reviewer(w, 'codex_gate', scenario.gate);
  }
  const deps = w.deps(scenario);
  const budget = { budget: job.important === true ? Infinity : 1000, lines: 12 };
  const prepared = await prepareRound(deps, job, scenario.place, ends, budget);
  const outcome = roundOutcome(prepared.input);
  const paths = await recordReviewRound(deps, job, prepared, outcome);
  const round = JSON.parse(await readFile(join(w.jobs.dir('app', 'R-1'), paths[0]!), 'utf8')) as ReviewRoundInputV1;
  const sidecars: Record<string, ReviewResult> = {};
  for (const step of REVIEW_ROUND_CHILDREN) {
    const ref = round.children[step].result_attempt;
    const read = ref === null ? undefined : await readReviewerResult(w.jobs, job, step, job.iteration, ref);
    if (read !== undefined) {
      sidecars[step] = read;
    }
  }
  return { round, paths, kind: outcome.kind, sidecars };
}

let template: EffectiveWorkflow | undefined;
async function classic(): Promise<EffectiveWorkflow> {
  template ??= (await loadWorkflow('demo', await realpath(await mkdtemp(join(tmpdir(), 'sf-review-input-wf-'))))).workflow;
  return template;
}

const facts = (round: ReviewRoundInputV1): Record<string, boolean> => ({
  fix_due: true, review_enabled: true,
  claude_review_eligible: round.children.claude_review.eligibility === 'eligible', gate_eligible: round.children.codex_gate.eligibility === 'eligible',
});
const context = (round: ReviewRoundInputV1): WorkflowContext => ({
  facts: facts(round), results: {}, now: 0, edgeCapSettings: { SF_MAX_ITERATIONS: 3 },
  usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
});
const position = (round: ReviewRoundInputV1): ParallelPosition => ({ stepId: REVIEW_ROUND_GROUP, attempt: round.group_attempt, iterations: 0, edgeUses: {} });

// The adapter's inputs joined over the classic template; its plan is the template's own for the
// round's eligibility.
async function joined(round: ReviewRoundInputV1, input: ReviewParallelInput): Promise<ParallelJoined> {
  assert.equal(input.kind, 'join', JSON.stringify(input));
  const join = input as Extract<ReviewParallelInput, { kind: 'join' }>;
  const workflow = await classic();
  assert.deepEqual(join.plan, planParallel(workflow, position(round), context(round)));
  const outcome = evaluateParallel(workflow, position(round), join.plan, join.childAttempts, join.completions, context(round));
  assert.equal(outcome.kind, 'joined');
  return outcome as ParallelJoined;
}

test('all pass: a joint round of two clean verdicts (a nit kept) joins to pass and goes on past the review stop; the capture names both attempts and the job\'s limits', async () => {
  const w = await world('all-pass');
  const nit = { ...major('README.md:3', 'A word.'), severity: 'nit' as const };
  const { round, paths, kind, sidecars } = await captured(w, { place: 'joint', claude: { output: { ...CLEAN, items: [nit] } }, gate: { output: CLEAN } });
  assert.equal(kind, 'clean');
  assert.deepEqual([round.schema_version, round.job_created_at, round.iteration, round.place, round.classic], [1, AT, 2, 'joint', { kind: 'clean', code: null, step: null }]);
  assert.match(round.group_attempt, /^\d{8}T\d{9}Z-[0-9a-f]{8}$/);
  assert.equal(paths[0], `iterations/002/review-round-${round.group_attempt}.json`);
  assert.equal(Date.parse(round.captured_at) > 0 && round.captured_at.endsWith('Z'), true);
  for (const step of REVIEW_ROUND_CHILDREN) {
    const child = round.children[step];
    assert.deepEqual([child.eligibility, child.origin, child.gap, child.status], ['eligible', 'fresh', null, 'pass']);
    assert.equal(child.result_attempt!.path, `iterations/002/${step === 'claude_review' ? 'review' : 'gate'}.result-${child.result_attempt!.id}.json`);
    assert.ok(paths.includes(child.result_attempt!.path));
  }
  assert.deepEqual(round.children.claude_review.findings, [{ severity: 'nit', path: 'README.md', line: 3, text: 'A word. Expected: Better.', source: 'claude' }]);
  assert.deepEqual(round.policy, {
    gate_fixes: 1, gate_stalled: 0, stalled_fixes: 1, gate_budget_from: 200, least_open: null, gate_tokens: 500, changed_lines: 12,
    gate_max_tokens: 1000, gate_max_rounds: 5, max_iterations: 3, provider_limit: null,
  });
  const input = reviewParallelInput(round, sidecars);
  const join = await joined(round, input);
  assert.deepEqual([join.result.status, join.decision.kind, 'to' in join.decision ? join.decision.to : undefined], ['pass', 'advance', 'clean']);
  // The measurements by step and attempt, apart from the classic gate tokens.
  assert.deepEqual(input.measurements.codex_gate![round.children.codex_gate.result_attempt!.id]!.tokens, { input: 300, cached_input: 0, output: 200 });
  assert.equal(input.measurements.claude_review![round.children.claude_review.result_attempt!.id]!.cost_usd, 0.5);
  assert.deepEqual(w.lines, []);
});

test('one reviewer: the gate skipped by its level or disabled by the configuration plans Claude alone; the gate as the only reviewer plans it alone; an important job has no limits', async () => {
  const skipped = await world('skipped');
  const off = await captured(skipped, { place: 'off', claude: { output: fixOf(major('src/a.ts', 'Broken.')) } });
  assert.deepEqual([off.round.children.codex_gate.eligibility, off.round.children.codex_gate.origin, off.kind], ['skipped', null, 'fix']);
  const offJoin = await joined(off.round, reviewParallelInput(off.round, off.sidecars));
  assert.deepEqual([offJoin.result.status, offJoin.decision.kind, 'to' in offJoin.decision ? offJoin.decision.to : undefined], ['findings', 'back', 'fix']);

  const disabled = await world('disabled');
  const gateOff = await captured(disabled, { place: 'off', gateOn: false, claude: { output: CLEAN } });
  assert.equal(gateOff.round.children.codex_gate.eligibility, 'disabled');
  assert.deepEqual((await joined(gateOff.round, reviewParallelInput(gateOff.round, gateOff.sidecars))).result.status, 'pass');

  const only = await world('only');
  const alone = await captured(only, { place: 'only', gate: { output: CLEAN }, important: true });
  assert.deepEqual([alone.round.children.claude_review.eligibility, alone.round.children.codex_gate.status], ['disabled', 'pass']);
  // The configured setting is kept; the null round and iteration limits mark the unlimited ceiling.
  assert.deepEqual([alone.round.policy.gate_max_tokens, alone.round.policy.gate_max_rounds, alone.round.policy.max_iterations], [1000, null, null]);
  const aloneInput = reviewParallelInput(alone.round, alone.sidecars);
  assert.deepEqual(aloneInput.kind === 'join' && aloneInput.plan.childIds, ['codex_gate']);
  assert.equal((await joined(alone.round, aloneInput)).result.status, 'pass');
});

test('missing and foreign attempts withhold the join: a legacy stored verdict, a named attempt gone, a sidecar of another step, attempt or iteration; a gate held by its budget too', async () => {
  const w = await world('missing');
  const legacy = await captured(w, { place: 'joint', claude: { output: CLEAN, fresh: false, legacy: true }, gate: { output: CLEAN } });
  assert.deepEqual([legacy.round.children.claude_review.origin, legacy.round.children.claude_review.gap, legacy.round.children.claude_review.result_attempt, legacy.round.children.claude_review.status], ['stored', 'missing_attempt', null, null]);
  assert.deepEqual(reviewParallelInput(legacy.round, legacy.sidecars), { kind: 'withheld', reason: 'gap', childId: 'claude_review', measurements: { codex_gate: { [legacy.sidecars.codex_gate!.attempt]: legacy.sidecars.codex_gate!.metrics } } });
  // The classic outcome is untouched; the gap is logged as the decision records' result gap.
  assert.equal(legacy.kind, 'clean');
  assert.deepEqual(w.lines, [gapLine('app', 'R-1', 'result')]);

  // The attempt the record names is gone by the capture: unreadable_attempt.
  const gone = await world('gone');
  const goneDeps = gone.deps({ place: 'joint' });
  await gone.jobs.writeLedger('app', 'R-1', []);
  const claudeEnd = await reviewer(gone, 'claude_review', { output: CLEAN });
  const gateEnd = await reviewer(gone, 'codex_gate', { output: CLEAN });
  await rm(join(gone.jobs.dir('app', 'R-1'), claudeEnd!.result_attempt!.path));
  const prepared = await prepareRound(goneDeps, gone.job, 'joint', { claude: claudeEnd!, gate: gateEnd! }, { budget: 1000, lines: 1 });
  const paths = await recordReviewRound(goneDeps, gone.job, prepared, roundOutcome(prepared.input));
  const round = JSON.parse(await readFile(join(gone.jobs.dir('app', 'R-1'), paths[0]!), 'utf8')) as ReviewRoundInputV1;
  assert.deepEqual([round.children.claude_review.gap, round.children.claude_review.result_attempt], ['unreadable_attempt', null]);
  // Only the attempt read back is named for the decision row.
  assert.deepEqual(paths.slice(1), [gateEnd!.result_attempt!.path]);

  // Sidecars that are not the attempts the round names.
  const ok = await world('foreign');
  const both = await captured(ok, { place: 'joint', claude: { output: CLEAN }, gate: { output: CLEAN } });
  const claude = both.sidecars.claude_review!;
  const gate = both.sidecars.codex_gate!;
  for (const foreign of [{ ...claude, step: 'codex_gate' as const }, { ...claude, attempt: gate.attempt }, { ...claude, iteration: 1 }, { ...claude, status: 'findings' as const }]) {
    assert.deepEqual(reviewParallelInput(both.round, { claude_review: foreign, codex_gate: gate }).kind, 'withheld');
  }
  assert.deepEqual(reviewParallelInput(both.round, { codex_gate: gate }), { kind: 'withheld', reason: 'gap', childId: 'claude_review', measurements: { codex_gate: { [gate.attempt]: gate.metrics } } });
  // A sidecar given under the other child's key is no attempt of it.
  assert.equal(reviewParallelInput(both.round, { claude_review: gate, codex_gate: claude }).kind, 'withheld');

  // The joint round held by the gate budget, and the gate-only hold before launch.
  const held = await world('held');
  const budget = await captured(held, { place: 'budget', claude: { output: CLEAN } });
  assert.deepEqual([budget.kind, budget.round.classic.code, budget.round.children.codex_gate.eligibility, budget.round.children.codex_gate.result_attempt], ['stop', 'gate_budget', 'budget_held', null]);
  assert.deepEqual(reviewParallelInput(budget.round, budget.sidecars).kind === 'withheld' && reviewParallelInput(budget.round, budget.sidecars), { kind: 'withheld', reason: 'budget_held', childId: 'codex_gate', measurements: { claude_review: { [budget.sidecars.claude_review!.attempt]: budget.sidecars.claude_review!.metrics } } });
  const prelaunch = await world('prelaunch');
  await prelaunch.jobs.writeLedger('app', 'R-1', [entry('R1', 'open')]);
  const note = await recordBudgetHold(prelaunch.deps({ place: 'only' }), prelaunch.job, { budget: 500, lines: 3 });
  assert.equal(note.results!.length, 1);
  const hold = JSON.parse(await readFile(join(prelaunch.jobs.dir('app', 'R-1'), note.results![0]!), 'utf8')) as ReviewRoundInputV1;
  assert.deepEqual([hold.place, hold.children.claude_review.eligibility, hold.children.codex_gate.eligibility, hold.children.codex_gate.result_attempt, hold.classic], ['only', 'disabled', 'budget_held', null, { kind: 'stop', code: 'gate_budget', step: null }]);
  assert.deepEqual([hold.ledger.before.map((row) => row.id), hold.ledger.proposed], [['R1'], null]);
  assert.deepEqual(reviewParallelInput(hold, {}), { kind: 'withheld', reason: 'budget_held', childId: 'codex_gate', measurements: {} });
});

test('raw findings that become an effective pass: an item outside the delta round\'s delta, and one reopening an accepted risk by id or by its text', async () => {
  const w = await world('drops');
  const ledger = [entry('R4', 'accepted_risk', { settled: { decision: 'accept', note: 'Fine as is.', at: AT } }), entry('R5', 'accepted_risk')];
  const outside = major('src/outside.ts', 'Out of the delta.');
  const byId = major('src/other.ts', 'Raised again.', { reopens: 'R4' });
  const byText = major('src/R5.ts', 'problem r5.');
  const { round, kind, sidecars } = await captured(w, { place: 'joint', claude: { output: fixOf(outside) }, gate: { output: fixOf(byId, byText) }, ledger, outside: ['src/outside.ts'] });
  assert.equal(kind, 'clean');
  assert.deepEqual([sidecars.claude_review!.status, sidecars.codex_gate!.status], ['findings', 'findings']);
  assert.deepEqual(round.children.claude_review.findings, []);
  assert.deepEqual(round.children.claude_review.dropped, [{ finding: { severity: 'major', path: 'src/outside.ts', line: null, text: 'Out of the delta. Expected: Better.', source: 'claude' }, reason: 'delta' }]);
  assert.deepEqual(round.children.codex_gate.dropped.map((drop) => [drop.finding.path, drop.reason]), [['src/other.ts', 'accepted_risk'], ['src/R5.ts', 'accepted_risk']]);
  const join = await joined(round, reviewParallelInput(round, sidecars));
  assert.deepEqual([join.result.status, join.descendantResults.map((result) => result.status)], ['pass', ['pass', 'pass']]);
});

test('a raw pass gains the factory\'s findings: an undeclared sensitive path neither verdict accepts makes findings; one the user accepted as a risk is dropped', async () => {
  const w = await world('factory');
  const { round, kind, sidecars } = await captured(w, { place: 'joint', claude: { output: CLEAN }, gate: { output: CLEAN }, extra: [sensitiveItem('.env')] });
  assert.equal(kind, 'fix');
  assert.deepEqual([sidecars.claude_review!.status, sidecars.codex_gate!.status], ['pass', 'pass']);
  for (const step of REVIEW_ROUND_CHILDREN) {
    assert.deepEqual(round.children[step].findings.map((finding) => [finding.source, finding.path, finding.severity]), [['factory', '.env', 'major']]);
  }
  const join = await joined(round, reviewParallelInput(round, sidecars));
  assert.deepEqual([join.result.status, join.decision.kind], ['findings', 'back']);
  assert.deepEqual(join.result.findings.map((finding) => finding.source), ['factory']);

  const accepted = await world('factory-accepted');
  const risk = entry('R2', 'accepted_risk', { path: '.env', problem: sensitiveItem('.env').problem });
  const settled = await captured(accepted, { place: 'off', claude: { output: CLEAN }, extra: [sensitiveItem('.env')], ledger: [risk] });
  assert.deepEqual([settled.round.children.claude_review.findings, settled.round.children.claude_review.dropped.map((drop) => drop.reason)], [[], ['accepted_risk']]);
  assert.equal((await joined(settled.round, reviewParallelInput(settled.round, settled.sidecars))).result.status, 'pass');
});

test('a failed attempt keeps fail beside a Claude fix: the classic Fix section is Claude\'s, the join fails', async () => {
  const w = await world('fail');
  const { round, kind, sidecars } = await captured(w, { place: 'joint', claude: { output: fixOf(major('src/a.ts', 'Broken.')) }, gate: { error: 'Codex exited 1.' } });
  assert.equal(kind, 'fix');
  assert.deepEqual([round.children.codex_gate.status, round.children.codex_gate.findings, round.children.codex_gate.gap], ['fail', [], null]);
  const join = await joined(round, reviewParallelInput(round, sidecars));
  assert.deepEqual(join.descendantResults.map((result) => [result.stepId, result.status]), [['claude_review', 'findings'], ['codex_gate', 'fail']]);
  assert.equal(join.result.status, 'fail');
});

test('fixed and left reopenings stay findings; the ledger before and as proposed keep them, the user\'s Must fix and its settlement without the note', async () => {
  const w = await world('ledger');
  const ledger = [
    entry('R1', 'fixed'), entry('R2', 'left', { severity: 'nit' }),
    entry('R3', 'user_fix', { asked: 1, settled: { decision: 'fix', note: 'Must fix: my private reason.', at: AT } }),
    entry('R6', 'fixed', { fixed_by_clean: 1 }),
  ];
  const { round, kind, sidecars } = await captured(w, { place: 'joint', claude: { output: fixOf(major('src/x.ts', 'Back again.', { reopens: 'R1' })) }, gate: { output: fixOf(major('src/y.ts', 'Left one.', { reopens: 'R2' })) }, ledger });
  assert.equal(kind, 'fix');
  assert.deepEqual(round.children.claude_review.findings.map((finding) => finding.path), ['src/x.ts']);
  assert.deepEqual(round.children.codex_gate.findings.map((finding) => finding.path), ['src/y.ts']);
  assert.deepEqual(round.ledger.before.map((row) => [row.id, row.status, row.reopened, row.asked, row.settlement, row.fixed_by_clean]), [
    ['R1', 'fixed', 0, 1, null, null], ['R2', 'left', 0, 1, null, null], ['R3', 'user_fix', 0, 1, { decision: 'fix', at: AT }, null], ['R6', 'fixed', 0, 1, null, 1],
  ]);
  assert.deepEqual(round.ledger.proposed!.map((row) => [row.id, row.status, row.reopened, row.asked]), [['R1', 'open', 1, 2], ['R2', 'open', 1, 2], ['R3', 'user_fix', 0, 2], ['R6', 'fixed', 0, 1]]);
  assert.deepEqual(round.ledger.before[0]!.finding, { severity: 'major', path: 'src/R1.ts', line: null, text: 'Problem R1. Expected: Fixed.', source: 'claude' });
  assert.equal((await joined(round, reviewParallelInput(round, sidecars))).result.status, 'findings');

  // The user's Must fix alone: both reviewers clean join to pass, while the classic round is a fix.
  const must = await world('must-fix');
  const mustFix = await captured(must, { place: 'joint', claude: { output: CLEAN }, gate: { output: CLEAN }, ledger: [ledger[2]!] });
  assert.deepEqual([mustFix.kind, mustFix.round.classic.kind], ['fix', 'fix']);
  assert.deepEqual(mustFix.round.ledger.proposed!.map((row) => [row.id, row.status, row.asked]), [['R3', 'user_fix', 2]]);
  assert.equal((await joined(mustFix.round, reviewParallelInput(mustFix.round, mustFix.sidecars))).result.status, 'pass');
});

test('redaction: a token in a finding is kept as [redacted] in the capture; no settlement note, Implementer\'s response, summary or session handle is kept', async () => {
  const w = await world('redaction');
  const ledger = [entry('R1', 'user_fix', { settled: { decision: 'fix', note: 'Keep this note private.', at: AT }, response: 'An Implementer note.' })];
  const leaking = major('src/a.ts', `It prints ${TOKEN} in the log.`);
  const { round, paths } = await captured(w, { place: 'joint', claude: { output: { ...fixOf(leaking), summary: 'A secret summary.' } }, gate: { output: CLEAN }, ledger });
  const text = await readFile(join(w.jobs.dir('app', 'R-1'), paths[0]!), 'utf8');
  for (const kept of [TOKEN, 'Keep this note private.', 'An Implementer note.', 'A secret summary.', 'session']) {
    assert.ok(!text.includes(kept), kept);
  }
  assert.match(round.children.claude_review.findings[0]!.text, /\[redacted\]/);
  assert.deepEqual(Object.keys(round), ['schema_version', 'job_created_at', 'iteration', 'captured_at', 'group_attempt', 'place', 'children', 'policy', 'ledger', 'classic']);
  assert.deepEqual(Object.keys(round.ledger.before[0]!), ['id', 'finding', 'status', 'reopened', 'asked', 'caused_by', 'settlement', 'fixed_by_clean']);
});

test('a capture that cannot be written changes no outcome: a linked iterations directory writes no capture, reads no attempt and logs each gap', async () => {
  const w = await world('unwritable');
  await w.jobs.writeLedger('app', 'R-1', []);
  const end = await reviewer(w, 'claude_review', { output: CLEAN });
  const deps = w.deps({ place: 'off' });
  const prepared = await prepareRound(deps, w.job, 'off', { claude: end! }, { budget: 1000, lines: 1 });
  const outcome = roundOutcome(prepared.input);
  const iterations = join(w.jobs.dir('app', 'R-1'), 'iterations');
  await rename(iterations, `${iterations}.real`);
  await symlink(`${iterations}.real`, iterations);
  assert.deepEqual(await recordReviewRound(deps, w.job, prepared, outcome), []);
  assert.equal(outcome.kind, 'clean');
  assert.deepEqual(w.lines, [gapLine('app', 'R-1', 'result'), gapLine('app', 'R-1', 'result')]);
  assert.deepEqual((await readdir(join(`${iterations}.real`, '002'))).filter((name) => name.startsWith('review-round-')), []);
});

test('the capture and the attempts are read back only from the job\'s own directories at their canonical paths', async () => {
  const w = await world('paths');
  await w.jobs.writeLedger('app', 'R-1', []);
  const end = await reviewer(w, 'claude_review', { output: CLEAN });
  const ref = end!.result_attempt!;
  assert.ok((await readReviewerResult(w.jobs, w.job, 'claude_review', 2, ref)) !== undefined);
  const refused: ResultAttemptRef[] = [
    { id: ref.id, path: ref.path.replace('review.result', 'gate.result') }, { id: ref.id, path: `iterations/001/review.result-${ref.id}.json` },
    { id: 'not-an-id', path: ref.path }, { id: ref.id, path: `./${ref.path}` }, { id: `${ref.id.slice(0, -1)}${ref.id.endsWith('0') ? '1' : '0'}`, path: ref.path },
  ];
  for (const other of refused) {
    assert.equal(await readReviewerResult(w.jobs, w.job, 'claude_review', 2, other), undefined, JSON.stringify(other));
  }
  assert.equal(await readReviewerResult(w.jobs, w.job, 'codex_gate', 2, ref), undefined);
  assert.equal(await readReviewerResult(w.jobs, w.job, 'claude_review', 1, ref), undefined);
  // A link at any component, the file itself included, is refused; the real copy still reads.
  const jobDir = w.jobs.dir('app', 'R-1');
  const file = join(jobDir, ref.path);
  const layouts: Array<[string, string]> = [[file, `${file}.real`], [w.jobs.iterationDir('app', 'R-1', 2), `${w.jobs.iterationDir('app', 'R-1', 2)}.real`], [join(jobDir, 'iterations'), join(jobDir, 'iterations.real')], [jobDir, `${jobDir}.real`]];
  for (const [path, real] of layouts) {
    await rename(path, real);
    await symlink(real, path);
    assert.equal(await readReviewerResult(w.jobs, w.job, 'claude_review', 2, ref), undefined, path);
    await rm(path);
    await rename(real, path);
    assert.ok((await readReviewerResult(w.jobs, w.job, 'claude_review', 2, ref)) !== undefined);
  }
  // A directory in place of the file is no result either.
  await rename(file, `${file}.real`);
  await mkdir(file);
  assert.equal(await readReviewerResult(w.jobs, w.job, 'claude_review', 2, ref), undefined);
});
