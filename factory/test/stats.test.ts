// The Stats page's numbers (SF-117, src/stats.ts) over temporary state directories in Europe/Sofia
// with a fixed now (2026-11-07 14:00 local, the 7-day period 2026-11-01 to 2026-11-07): costs and
// tokens by role on their record's local day, the review stages with failures from the events,
// the plan check's revisions, the second opinion, the warnings with their texts and targets, now,
// time to ready, the workspace filter, the limits and the caches, the Claude review arms and the
// simplification counts (SF-132), no review text in the payload, and the saved event sums of
// archived jobs (SF-354).
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { jobsOf } from '../src/digest-jobs.js';
import { DigestStore } from '../src/digest-run.js';
import { recordGate, recordOwnStep } from '../src/execution/review-result-hooks.js';
import { type EventRecord, type GateRecord, type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import type { ReviewItem } from '../src/review.js';
import { EVENT_SUMS_FILE, type EventSums, writeEventSums } from '../src/stats-event-cache.js';
import { STATS_CACHE_MS, STATS_MAX_EVENTS_BYTES, Stats, type StatsPayload, type StatsQuery } from '../src/stats.js';
import { type CheckMode, CheckStore } from '../src/task-check.js';
import { newEnv } from './support/harness.js';

process.env.TZ = 'Europe/Sofia';
const NOW = new Date('2026-11-07T12:00:00.000Z');
// A time of a local day (Sofia is UTC+2 in November).
const on = (day: string, time = '12:00'): string => new Date(`${day}T${time}:00+02:00`).toISOString();
const NO_TOKENS = { input: 0, cached_input: 0, output: 0 };

function job(workspace: string, ticket: string, extra: Partial<Job> = {}): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'working', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: on('2026-11-05', '09:00'), updated_at: on('2026-11-06'), mr: null, ...extra,
  } as Job;
}

const item = (path: string, problem: string, severity: ReviewItem['severity'], extra: Partial<ReviewItem> = {}): ReviewItem =>
  ({ path, problem, expected: 'Better.', severity, reopens: '', caused_by: '', ...extra }) as ReviewItem;
const review = (items: ReviewItem[], ended: string, cost: number | null = 0, summary = 'Fine.'): ReviewRecord =>
  ({ reviewer: 'claude', verdict: items.some((one) => one.severity !== 'nit') ? 'fix' : 'clean', summary, items, accepted_sensitive: [], cost_usd: cost, started_at: ended, ended_at: ended });
const gate = (items: ReviewItem[], ended: string, tokens = NO_TOKENS): GateRecord =>
  ({ reviewer: 'codex', verdict: items.some((one) => one.severity !== 'nit') ? 'fix' : 'clean', summary: 'Gate.', items, accepted_sensitive: [], tokens, started_at: ended, ended_at: ended });
const gateFailed = (ended: string, tokens = NO_TOKENS): GateRecord => ({ reviewer: 'codex', error: 'exit 2', tokens, started_at: ended, ended_at: ended });

function entry(id: string, iteration: number, reviewer: string, path: string, problem: string, severity: LedgerEntry['severity'], status: LedgerEntry['status'], reopened = 0): LedgerEntry {
  return { id, iteration, reviewer, severity, path, problem, expected: 'Better.', status, response: '', evidence: '', reopened, asked: 1, caused_by: '', dispute: null, settled: null };
}

// A job directory with one iteration per cost (each meta.json ended at its time).
async function makeJob(jobs: JobStore, workspace: string, ticket: string, iterations: Array<{ ended: string; cost: number | null }>, extra: Partial<Job> = {}): Promise<void> {
  await jobs.write(job(workspace, ticket, { iteration: iterations.length, ...extra }));
  for (const [index, one] of iterations.entries()) {
    await jobs.writeIteration(workspace, ticket, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: index + 1, started_at: one.ended, ended_at: one.ended, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: one.cost, cost_usd_total: null, duration_ms: null },
    });
  }
}

const event = (jobs: JobStore, workspace: string, dir: string, record: Record<string, unknown>): Promise<void> =>
  jobs.appendEvent(workspace, dir, { iteration: 1, ...record } as EventRecord);
const result = (input: number, output: number): Record<string, unknown> => ({ type: 'result', usage: { input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: output } });

async function explanation(jobs: JobStore, workspace: string, dir: string, ended: string | null, cost: number | null, error: string | null = null): Promise<void> {
  const record = { stop: { at: ended ?? NOW.toISOString(), code: 'escalated' }, model: 'm', language: 'en', started_at: ended ?? NOW.toISOString(), ended_at: ended, cost_usd: cost, output: null, error };
  await writeFile(join(jobs.dir(workspace, dir), 'explanation.json'), JSON.stringify(record));
}

async function check(state: string, workspace: string, ticket: string, sha: string, status: 'checked' | 'failed', started: string, severities: string[], cost: number | null = 0, mode?: CheckMode): Promise<void> {
  await new CheckStore(state).write({
    workspace, ticket, sha256: sha.repeat(64).slice(0, 64), commit: null, status, error: status === 'failed' ? 'x' : null, model: 'm', cost_usd: cost, started_at: started, ended_at: started,
    ...(mode === undefined ? {} : { mode }),
    output: status === 'failed' ? null : { paraphrase: 'P.', findings: severities.map((severity) => ({ kind: 'missing', severity, where: 'x', problem: 'SECRET-CHECK', expected: 'y' })), files: [], verdict: 'ready' },
  } as never);
}

async function digest(state: string, started: string, cost: number | null, error: string | null = null): Promise<string> {
  const stampText = started.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const stored = await new DigestStore(state).write({
    trigger: 'scheduled', started_at: started, ended_at: started, period: { from: started, to: started }, daily_days: { yesterday: { from: started, to: started }, today: { from: started, to: started } },
    model: 'm', language: 'en', workspaces: [], daily_sources: [], output: null, cost_usd: cost, error, notes: [], counts: { landed: 0, live_branches: 0, impact: 0 }, in_progress: [],
  }, `${stampText}-scheduled`);
  return stored.id;
}

const stats = (state: string, jobs: JobStore, extra: { now?: () => Date; maxJobs?: number } = {}): Stats => new Stats(state, jobs, { now: () => NOW, ...extra });
const role = (payload: StatsPayload, name: string) => payload.roles.find((row) => row.role === name)!;
const stage = (payload: StatsPayload, name: string) => payload.stages.find((row) => row.stage === name)!;
const dayRow = (payload: StatsPayload, day: string) => payload.days_rows.find((row) => row.day === day)!;

test('costs and tokens by role on their record\'s local day, every day of the period a row, a null cost incomplete, an older record left out', async () => {
  const env = await newEnv('stats-costs');
  const jobs = new JobStore(env.state);
  // 22:30 UTC on 2026-11-04 is 00:30 on 2026-11-05 in Sofia.
  await makeJob(jobs, 'app', 'A-1', [{ ended: '2026-11-04T22:30:00.000Z', cost: 1.5 }, { ended: on('2026-11-06'), cost: null }]);
  await jobs.writeReview('app', 'A-1', 1, review([item('a', 'A.', 'major')], on('2026-11-05'), 0.5));
  await jobs.writeReview('app', 'A-1', 2, review([], on('2026-11-06'), 0.25));
  await jobs.writeGate('app', 'A-1', 2, gate([], on('2026-11-06'), { input: 1000, cached_input: 200, output: 100 }));
  await jobs.writeSimplify('app', 'A-1', 2, { reviewer: 'simplify', summary: 'S.', suggestions: [], dropped: [], cost_usd: 0.125, model: null, started_at: on('2026-11-06'), ended_at: on('2026-11-06') });
  await explanation(jobs, 'app', 'A-1', on('2026-11-06'), 0.75);
  // Before the period: left out.
  await makeJob(jobs, 'app', 'A-0', [{ ended: on('2026-10-20'), cost: 9 }], { state: 'pushed', created_at: on('2026-10-20'), updated_at: on('2026-10-21') });
  await check(env.state, 'app', 'T-1', 'a', 'checked', on('2026-11-04'), [], 0.375);
  await digest(env.state, on('2026-11-03', '08:00'), 0.0625);

  // Tokens from the events: the Implementer's result messages, Claude's and the simplification's review messages.
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-05'), message: { type: 'result', usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 5 } } });
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-05'), message: { type: 'assistant', usage: { input_tokens: 1000 } } });
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-05'), type: 'review_message', reviewer: 'claude', message: result(100, 10) });
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-06'), type: 'review_message', reviewer: 'simplify', message: result(7, 1) });
  // Not counted: "type":"result" inside a string, a result inside another kind of line, a malformed line, a line before the period.
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-05'), prompt: 'say {"type":"result","usage":{"input_tokens":5000}}' });
  await event(jobs, 'app', 'A-1', { ts: on('2026-11-05'), type: 'gate_event', reviewer: 'codex', event: result(5000, 5000) });
  await appendFile(jobs.eventsPath('app', 'A-1'), `{"ts":"${on('2026-11-05')}","iteration":1,"message":{"type":"result","usage":{"input_tokens":5000}\n`);
  await event(jobs, 'app', 'A-1', { ts: on('2026-10-20'), message: result(5000, 5000) });

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.equal(payload.days, 7);
  assert.deepEqual(payload.period, { from: '2026-11-01', to: '2026-11-07' });
  assert.deepEqual(payload.days_rows.map((row) => row.day), ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07']);
  assert.deepEqual(dayRow(payload, '2026-11-01'), { day: '2026-11-01', cost: { implementer: 0, claude_review: 0, simplify: 0, last_review: 0, task_check: 0, digest: 0, explanation: 0, watcher: 0 }, codex_tokens: NO_TOKENS, started: 0, finished: 0 });
  assert.deepEqual(dayRow(payload, '2026-11-05').cost, { implementer: 1.5, claude_review: 0.5, simplify: 0, last_review: 0, task_check: 0, digest: 0, explanation: 0, watcher: 0 });
  assert.deepEqual(dayRow(payload, '2026-11-06').cost, { implementer: 0, claude_review: 0.25, simplify: 0.125, last_review: 0, task_check: 0, digest: 0, explanation: 0.75, watcher: 0 });
  assert.deepEqual(dayRow(payload, '2026-11-06').codex_tokens, { input: 1000, cached_input: 200, output: 100 });
  assert.equal(dayRow(payload, '2026-11-04').cost.task_check, 0.375);
  assert.equal(dayRow(payload, '2026-11-03').cost.digest, 0.0625);
  assert.equal(dayRow(payload, '2026-11-05').started, 1);
  assert.equal(payload.totals.cost_usd, 1.5 + 0.5 + 0.25 + 0.125 + 0.75 + 0.375 + 0.0625);
  assert.deepEqual(payload.totals.codex_tokens, { input: 1000, cached_input: 200, output: 100 });

  assert.deepEqual(role(payload, 'implementer'), { role: 'implementer', cost_usd: 1.5, complete: false, tokens: { input: 60, output: 5 }, runs: 2 });
  assert.deepEqual(role(payload, 'claude_review'), { role: 'claude_review', cost_usd: 0.75, complete: true, tokens: { input: 100, output: 10 }, runs: 2 });
  assert.deepEqual(role(payload, 'simplify'), { role: 'simplify', cost_usd: 0.125, complete: true, tokens: { input: 7, output: 1 }, runs: 1 });
  assert.deepEqual(role(payload, 'codex_gate'), { role: 'codex_gate', cost_usd: null, complete: true, tokens: { input: 1000, cached_input: 200, output: 100 }, runs: 1 });
  assert.deepEqual(role(payload, 'task_check'), { role: 'task_check', cost_usd: 0.375, complete: true, tokens: null, runs: 1 });
  assert.deepEqual(role(payload, 'digest'), { role: 'digest', cost_usd: 0.0625, complete: true, tokens: null, runs: 1 });
  assert.deepEqual(role(payload, 'explanation'), { role: 'explanation', cost_usd: 0.75, complete: true, tokens: null, runs: 1 });
  assert.deepEqual(payload.roles.map((row) => row.role), ['implementer', 'claude_review', 'simplify', 'last_review', 'codex_gate', 'task_check', 'digest', 'explanation', 'watcher']);
  assert.deepEqual(role(payload, 'watcher'), { role: 'watcher', cost_usd: 0, complete: true, tokens: null, runs: 0 });
  assert.deepEqual(payload.by_workspace, [{
    workspace: 'app', cost: { implementer: 1.5, claude_review: 0.75, simplify: 0.125, last_review: 0, task_check: 0.375, explanation: 0.75, watcher: 0 }, total_usd: 3.5, codex_tokens: 1100, jobs_started: 1, median_time_to_ready_s: null,
  }]);
  assert.deepEqual(payload.workspaces, ['app']);
  // A-1 of all time: 1.5 + null + 0.5 + 0.25 + 0.125 + 0.75; A-0 is not in the period.
  assert.deepEqual(payload.jobs.map((row) => [row.ticket, row.cost_usd, row.cost_complete]), [['A-1', 3.125, false]]);
  assert.deepEqual(payload.notes, { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false });
  // A 30-day period reaches A-0's record.
  const month = await stats(env.state, jobs).compute({ days: 30, workspace: null });
  assert.equal(month.days_rows.length, 30);
  assert.equal(role(month, 'implementer').cost_usd, 10.5);
});

test('the watcher\'s attempts count each on its own day and in its workspace, also when the file comes after the job\'s numbers were counted once, or changes; the job\'s own cost stays, no failed one is a warning, and an unknown price makes the role "at least"', async () => {
  const env = await newEnv('stats-watcher');
  const jobs = new JobStore(env.state);
  // It ended before the period. Its reading falls into it.
  await makeJob(jobs, 'app', 'W-1', [{ ended: on('2026-10-20'), cost: 2 }], { state: 'pushed', created_at: on('2026-10-20'), updated_at: on('2026-10-20') });
  await makeJob(jobs, 'web', 'W-2', [{ ended: on('2026-11-05'), cost: 3 }], { state: 'pushed' });
  let clock = NOW.getTime();
  const page = stats(env.state, jobs, { now: () => new Date(clock) });
  const next = (): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return page.compute({ days: 7, workspace: null });
  };
  const watched = (payload: StatsPayload) => [role(payload, 'watcher'), dayRow(payload, '2026-11-05').cost.watcher, dayRow(payload, '2026-11-06').cost.watcher, payload.by_workspace.map((row) => [row.workspace, row.cost.watcher, row.total_usd]), payload.totals.cost_usd];
  const before = await next();
  assert.deepEqual(watched(before), [{ role: 'watcher', cost_usd: 0, complete: true, tokens: null, runs: 0 }, 0, 0, [['app', 0, 0], ['web', 0, 3]], 3]);
  const file = (workspace: string, dir: string, run: string, attempts: Array<[string, number | null]>): Promise<void> => writeFile(join(jobs.dir(workspace, dir), 'watcher.json'), JSON.stringify({
    run, round: 1, expensive: false, stopped: true, job: { usd: 2, complete: true }, model: 'm', read_at: attempts.at(-1)![0], cost: { usd: null, complete: false }, summary: null, claims: [], error: 'SECRET-REASON',
    attempts: attempts.map(([at, usd]) => ({ at, usd })),
  }));
  await file('app', 'W-1', on('2026-10-20'), [[on('2026-10-25'), 7], [on('2026-11-05'), 0.25], [on('2026-11-06'), 0.5]]);
  const after = await next();
  assert.deepEqual(watched(after), [{ role: 'watcher', cost_usd: 0.75, complete: true, tokens: null, runs: 2 }, 0.25, 0.5, [['app', 0.75, 0.75], ['web', 0, 3]], 3.75]);
  await file('app', 'W-1', on('2026-10-20'), [[on('2026-11-05'), 0.25], [on('2026-11-06'), 0.5], [on('2026-11-06', '13:00'), null]]);
  // A file of another run is none of this job's.
  await file('web', 'W-2', on('2026-11-01'), [[on('2026-11-06'), 9]]);
  const third = await next();
  assert.deepEqual(watched(third), [{ role: 'watcher', cost_usd: 0.75, complete: false, tokens: null, runs: 3 }, 0.25, 0.5, [['app', 0.75, 0.75], ['web', 0, 3]], 3.75]);
  for (const payload of [after, third]) {
    assert.deepEqual([payload.jobs, payload.warnings, payload.notes], [before.jobs, before.warnings, before.notes]);
    assert.equal(JSON.stringify(payload).includes('SECRET-REASON'), false);
  }
  await writeFile(join(jobs.dir('app', 'W-1'), 'watcher.json'), '{ broken');
  const broken = await next();
  assert.deepEqual([role(broken, 'watcher').runs, broken.notes.unreadable], [0, 1]);
});

test('the attempts to renew the watcher\'s proposals count under its role, each on its own day, in the total and in no workspace; with a workspace chosen they are left out, and a file that cannot be read is told with all of them alone', async () => {
  const env = await newEnv('stats-proposals');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'P-1', [{ ended: on('2026-11-05'), cost: 3 }], { state: 'pushed' });
  let clock = NOW.getTime();
  const page = stats(env.state, jobs, { now: () => new Date(clock) });
  const next = (workspace: string | null): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return page.compute({ days: 7, workspace });
  };
  const counted = (payload: StatsPayload) => [role(payload, 'watcher'), dayRow(payload, '2026-11-05').cost.watcher, dayRow(payload, '2026-11-06').cost.watcher, payload.by_workspace.map((row) => [row.workspace, row.cost.watcher, row.total_usd]), payload.totals.cost_usd, payload.notes.unreadable];
  const none = [{ role: 'watcher', cost_usd: 0, complete: true, tokens: null, runs: 0 }, 0, 0, [['app', 0, 3]], 3, 0];
  assert.deepEqual(counted(await next(null)), none);
  const file = join(env.state, 'watcher-proposals.json');
  await writeFile(file, JSON.stringify({
    tried_at: on('2026-11-06'), error: 'SECRET-REASON', renewed_at: null, model: null, jobs: null, cost: null, proposals: null,
    attempts: [{ at: on('2026-10-25'), usd: 7 }, { at: on('2026-11-05'), usd: 0.25 }, { at: on('2026-11-06'), usd: 0.5 }, { at: on('2026-11-06', '13:00'), usd: null }],
  }));
  const payload = await next(null);
  assert.deepEqual(counted(payload), [{ role: 'watcher', cost_usd: 0.75, complete: false, tokens: null, runs: 3 }, 0.25, 0.5, [['app', 0, 3]], 3.75, 0]);
  assert.equal(JSON.stringify(payload).includes('SECRET-REASON'), false);
  const chosen = await next('app');
  assert.deepEqual([...counted(chosen), chosen.notes.digest_excluded], [...none, true]);
  await writeFile(file, '{ broken');
  assert.deepEqual(counted(await next(null)), [...none.slice(0, 5), 1]);
  assert.deepEqual(counted(await next('app')), none);
});

test('review stages: findings by severity, fixed once per ledger entry, failures from the review_failed lines across retries, ignored ones left out; the plan check\'s revised; no review text in the payload', async () => {
  const env = await newEnv('stats-stages');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'B-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-06'), cost: 1 }]);
  // Iteration 1: the review failed, the retry removed its file and gave a verdict.
  await jobs.writeReview('app', 'B-1', 1, { reviewer: 'claude', error: 'SECRET-ERROR' });
  await event(jobs, 'app', 'B-1', { ts: on('2026-11-05', '10:00'), type: 'review_failed', reviewer: 'claude', error: 'SECRET-ERROR' });
  await jobs.removeReview('app', 'B-1', 1);
  await jobs.writeReview('app', 'B-1', 1, review([item('a', 'SECRET-PROBLEM', 'major', { expected: 'SECRET-EXPECTED' }), item('b', 'B.', 'nit')], on('2026-11-05', '11:00'), 0.5, 'SECRET-SUMMARY'));
  await event(jobs, 'app', 'B-1', { ts: on('2026-11-05', '11:00'), type: 'review', reviewer: 'claude', verdict: 'fix', items: 2 });
  await event(jobs, 'app', 'B-1', { ts: on('2026-11-05', '11:30'), type: 'review_failed', reviewer: 'claude', error: 'x', ignored: true });
  // Iteration 2: R1 raised again (counted once), a blocker without an entry (open).
  await jobs.writeReview('app', 'B-1', 2, review([item('a', 'Still.', 'major', { reopens: 'R1' }), item('c', 'C.', 'blocker')], on('2026-11-06'), 0.5));
  await jobs.writeLedger('app', 'B-1', [entry('R1', 1, 'claude', 'a', 'SECRET-PROBLEM', 'major', 'fixed'), entry('R2', 1, 'claude', 'b', 'B.', 'nit', 'left')]);

  // The gate failed three times across retries; each failed gate.json went with removeGate.
  await makeJob(jobs, 'app', 'G-1', [{ ended: on('2026-11-04'), cost: 1 }]);
  for (const day of ['2026-11-04', '2026-11-05', '2026-11-06']) {
    await jobs.writeGate('app', 'G-1', 1, gateFailed(on(day, '14:02'), { input: 10, cached_input: 0, output: 1 }));
    await event(jobs, 'app', 'G-1', { ts: on(day, '14:02'), type: 'review_failed', reviewer: 'codex', error: 'exit 2' });
    if (day !== '2026-11-06') {
      await jobs.removeGate('app', 'G-1', 1);
    }
  }

  // Plan checks: T-1's major was followed by a check of another version (revised); T-2's blocker was
  // not; T-3's check failed.
  await check(env.state, 'app', 'T-1', 'a', 'checked', on('2026-11-03'), ['major', 'nit'], 0.25);
  await check(env.state, 'app', 'T-1', 'b', 'checked', on('2026-11-04'), [], 0.25);
  await check(env.state, 'app', 'T-2', 'c', 'checked', on('2026-11-04'), ['blocker']);
  await check(env.state, 'app', 'T-3', 'd', 'failed', on('2026-11-05'), []);

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(stage(payload, 'claude_review'), {
    stage: 'claude_review', runs: 2, failed: 1, findings: { blocker: 1, major: 2, nit: 1 }, outcomes: { fixed: 1, contested: 0, accepted: 0, nit: 1, open: 1 }, revised: null, fixed: 1, tickets: null,
    cost_usd: 1, tokens: { input: 0, output: 0 },
  });
  // A failed gate.json still on disk adds its tokens; the removed ones do not.
  assert.deepEqual(stage(payload, 'codex_gate'), {
    stage: 'codex_gate', runs: 0, failed: 3, findings: { blocker: 0, major: 0, nit: 0 }, outcomes: { fixed: 0, contested: 0, accepted: 0, nit: 0, open: 0 }, revised: null, fixed: 0, tickets: null,
    cost_usd: null, tokens: { input: 10, cached_input: 0, output: 1 },
  });
  assert.deepEqual(stage(payload, 'task_check'), {
    stage: 'task_check', runs: 3, failed: 1, findings: { blocker: 1, major: 1, nit: 1 }, outcomes: null, revised: 1, fixed: 1, tickets: 3, cost_usd: 0.5, tokens: null,
  });
  const failing = payload.warnings.filter((warning) => warning.kind === 'stage_failing');
  assert.deepEqual(failing, [{
    kind: 'stage_failing', text: 'The Codex gate failed 3 times in a row, last on G-1 on 2026-11-06 at 14:02.', at: on('2026-11-06', '14:02'),
    target: { kind: 'job', workspace: 'app', ticket: 'G-1', archived: false },
  }]);
  const text = JSON.stringify(payload);
  for (const secret of ['SECRET-PROBLEM', 'SECRET-EXPECTED', 'SECRET-SUMMARY', 'SECRET-ERROR', 'SECRET-CHECK']) {
    assert.equal(text.includes(secret), false, secret);
  }

  // The newest gate run succeeded: no warning.
  await event(jobs, 'app', 'G-1', { ts: on('2026-11-06', '15:00'), type: 'review', reviewer: 'codex', verdict: 'clean', items: 0 });
  const after = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(after.warnings.filter((warning) => warning.kind === 'stage_failing'), []);
});

test('second opinion: a gate major after a clean Claude review is caught with its fixed entry; a clean gate is not; a failed gate is not counted; the next iteration\'s new Claude major counts, a fix-caused one not; cases newest first', async () => {
  const env = await newEnv('stats-opinion');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'S-1', [{ ended: on('2026-11-03'), cost: 1 }, { ended: on('2026-11-04'), cost: 1 }, { ended: on('2026-11-05'), cost: 1 }]);
  await jobs.writeReview('app', 'S-1', 1, review([item('n', 'Nit.', 'nit')], on('2026-11-03')));
  await jobs.writeGate('app', 'S-1', 1, gate([item('m', 'M.', 'major'), item('o', 'O.', 'nit')], on('2026-11-03', '13:00')));
  await jobs.writeReview('app', 'S-1', 2, review([], on('2026-11-04')));
  await jobs.writeGate('app', 'S-1', 2, gate([], on('2026-11-04', '13:00')));
  await jobs.writeReview('app', 'S-1', 3, review([item('p', 'New.', 'major', { caused_by: '' }), item('q', 'From the fix.', 'major', { caused_by: 'R1' })], on('2026-11-05')));
  await jobs.writeLedger('app', 'S-1', [entry('R1', 1, 'codex', 'm', 'M.', 'major', 'fixed')]);
  await makeJob(jobs, 'app', 'S-2', [{ ended: on('2026-11-05'), cost: 1 }]);
  await jobs.writeReview('app', 'S-2', 1, review([], on('2026-11-05')));
  await jobs.writeGate('app', 'S-2', 1, gateFailed(on('2026-11-05')));
  await makeJob(jobs, 'app', 'S-3', [{ ended: on('2026-11-06'), cost: 1 }]);
  await jobs.writeReview('app', 'S-3', 1, review([], on('2026-11-06')));
  await jobs.writeGate('app', 'S-3', 1, gate([item('x', 'X.', 'blocker'), item('y', 'Y.', 'major')], on('2026-11-06', '13:00')));

  const { second_opinion: opinion } = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(opinion.codex_after_claude, {
    iterations: 3, caught: 2, findings: 3, fixed: 1,
    cases: [
      { workspace: 'app', ticket: 'S-3', dir: 'S-3', archived: false, iteration: 1, findings: 2, fixed: 0 },
      { workspace: 'app', ticket: 'S-1', dir: 'S-1', archived: false, iteration: 1, findings: 1, fixed: 1 },
    ],
  });
  assert.deepEqual(opinion.claude_after_codex, {
    iterations: 1, caught: 1, findings: 1, fixed: 0,
    cases: [{ workspace: 'app', ticket: 'S-1', dir: 'S-1', archived: false, iteration: 3, findings: 1, fixed: 0 }],
  });
});

// count finished jobs of a workspace, each with iterations iterations of cost each and gateTokens.
async function references(jobs: JobStore, workspace: string, count: number, iterations: number, cost: number, gateTokens: number): Promise<void> {
  for (let n = 1; n <= count; n += 1) {
    await makeJob(jobs, workspace, `R-${n}`, Array.from({ length: iterations }, () => ({ ended: on('2026-10-20'), cost })), {
      state: 'pushed', created_at: on('2026-10-20'), updated_at: on('2026-10-2' + String(n % 10)), gate_tokens: gateTokens,
    });
  }
}

test('warnings: a job far above the usual cost, iterations and gate tokens with 5 reference jobs in one line, not with 4, not under $5 or 5 iterations; review churn by reopened and by a stop line; failing plan checks and digests; their texts, targets and order', async () => {
  const env = await newEnv('stats-warnings');
  const jobs = new JobStore(env.state);
  await references(jobs, 'ref', 5, 2, 1, 600_000);
  await makeJob(jobs, 'ref', 'X-1', Array.from({ length: 7 }, () => ({ ended: on('2026-11-06'), cost: 1 })), { gate_tokens: 2_100_000, updated_at: on('2026-11-06', '15:00') });
  await references(jobs, 'few', 4, 2, 1, 600_000);
  await makeJob(jobs, 'few', 'Y-1', Array.from({ length: 5 }, () => ({ ended: on('2026-11-06'), cost: 1 })), { gate_tokens: 2_100_000 });
  // Four times the usual, but under $5 and under 5 iterations.
  await references(jobs, 'cheap', 5, 1, 0.125, 0);
  await makeJob(jobs, 'cheap', 'Z-1', Array.from({ length: 4 }, () => ({ ended: on('2026-11-06'), cost: 0.25 })), { gate_tokens: 10 });

  // Review churn: R4 and R10 reopened 3 times (the lowest id wins), on an archived job; a churn stop line.
  await makeJob(jobs, 'churn', 'C-1', [], { state: 'aborted', updated_at: on('2026-11-05', '09:00') });
  await jobs.writeLedger('churn', 'C-1', [entry('R10', 1, 'claude', 'a', 'A.', 'major', 'fixed', 3), entry('R2', 1, 'claude', 'b', 'B.', 'major', 'fixed', 2), entry('R4', 1, 'codex', 'c', 'C.', 'major', 'fixed', 3)]);
  const archived = await jobs.archive('churn', 'C-1');
  await makeJob(jobs, 'churn', 'D-1', [], { state: 'needs_human', updated_at: on('2026-11-06', '14:02') });
  await event(jobs, 'churn', 'D-1', { ts: on('2026-11-04', '10:00'), state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'review_disputed', message: 'x' } } });
  await event(jobs, 'churn', 'D-1', { ts: on('2026-11-06', '14:02'), state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'review_churn', message: 'x' } } });

  // The plan check of P-1 and the digest failed three times in a row.
  for (const [sha, day] of [['1', '2026-11-04'], ['2', '2026-11-05'], ['3', '2026-11-06']] as const) {
    await check(env.state, 'plan', 'P-1', sha, 'failed', on(day, '10:00'), []);
  }
  let digestId = '';
  for (const day of ['2026-11-04', '2026-11-05', '2026-11-06']) {
    digestId = await digest(env.state, on(day, '08:00'), null, 'model failed');
  }

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const x1 = { kind: 'job', workspace: 'ref', ticket: 'X-1', archived: false };
  assert.deepEqual(payload.warnings, [
    {
      kind: 'job_unusual', text: 'X-1: cost $7.00 (usual $2.00); 2.1M Codex gate tokens (usual 600k); 7 iterations (usual 2) — compared with the last 5 finished jobs of ref.',
      at: on('2026-11-06', '15:00'), target: x1,
    },
    { kind: 'review_churn', text: 'D-1 stopped with review_churn on 2026-11-06 at 14:02.', at: on('2026-11-06', '14:02'), target: { kind: 'job', workspace: 'churn', ticket: 'D-1', archived: false } },
    { kind: 'stage_failing', text: 'The plan check failed 3 times in a row, last on P-1 on 2026-11-06 at 10:00.', at: on('2026-11-06', '10:00'), target: { kind: 'ticket', workspace: 'plan', ticket: 'P-1' } },
    { kind: 'stage_failing', text: 'The digest failed 3 times in a row, last the digest of 2026-11-06 at 08:00.', at: on('2026-11-06', '08:00'), target: { kind: 'digest', id: digestId } },
    { kind: 'review_churn', text: 'C-1: review churn, finding R4 was reopened 3 times.', at: on('2026-11-05', '09:00'), target: { kind: 'job', workspace: 'churn', ticket: 'C-1', archived: true } },
  ]);
  assert.ok(payload.jobs.some((row) => row.dir === archived && row.archived));
  // With a workspace chosen, the digests are left out.
  const ref = await stats(env.state, jobs).compute({ days: 7, workspace: 'ref' });
  assert.deepEqual(ref.warnings.map((warning) => warning.kind), ['job_unusual']);
  assert.equal(ref.notes.digest_excluded, true);
});

test('a completed run is a finished job, no reference for an unusual one and never unusual itself, and its cost counts; a result of iteration zero is in no review stage', async () => {
  const env = await newEnv('stats-completed');
  const jobs = new JobStore(env.state);
  // X-1 has its five references. Y-1 has four: with C-2 among them it would be unusual.
  for (const [workspace, count, ticket] of [['app', 5, 'X-1'], ['few', 4, 'Y-1']] as const) {
    await references(jobs, workspace, count, 2, 1, 0);
    await makeJob(jobs, workspace, ticket, Array.from({ length: 7 }, () => ({ ended: on('2026-11-06'), cost: 1 })), { updated_at: on('2026-11-06', '15:00') });
  }
  const before = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  await makeJob(jobs, 'app', 'C-1', [{ ended: on('2026-11-06'), cost: 48 }], { state: 'completed', updated_at: on('2026-11-06') });
  await makeJob(jobs, 'few', 'C-2', [], { state: 'completed', updated_at: on('2026-11-05') });
  const early = await recordOwnStep(jobs, (await jobs.read('app', 'C-1'))!, 0, 'read', {
    ok: true, output: { summary: 'S.', comments: [] }, costUsd: 2, usage: { costUsd: 2, tokens: null }, model: null, startedAt: on('2026-11-06', '11:00'), endedAt: on('2026-11-06'),
  }, 'comments', { reviewModel: 'm', reviewEffort: 'high' }, false, { visit: '20261106T090000000Z-11111111', session: '20261106T090000001Z-22222222', routable: true });
  assert.equal(early?.path, 'iterations/000/skill.result-20261106T090000001Z-22222222.json');
  const after = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual([after.warnings, after.stages], [before.warnings, before.stages]);
  assert.equal(Object.hasOwn(before.totals.jobs_finished, 'completed'), false);
  assert.deepEqual(after.totals.jobs_finished, { ...before.totals.jobs_finished, total: before.totals.jobs_finished.total + 2, completed: 2 });
  assert.deepEqual([dayRow(after, '2026-11-05').finished - dayRow(before, '2026-11-05').finished, dayRow(after, '2026-11-06').finished - dayRow(before, '2026-11-06').finished], [1, 1]);
  assert.deepEqual(after.warnings.map((warning) => [warning.kind, warning.text.slice(0, 4)]), [['job_unusual', 'X-1:']]);
  assert.equal(after.totals.cost_usd - before.totals.cost_usd, 50);
  assert.deepEqual(after.jobs.filter((row) => row.ticket.startsWith('C-')).map((row) => [row.state, row.completed_at]), [['completed', on('2026-11-06')], ['completed', on('2026-11-05')]]);
});

const completedMark = (ts: string): Record<string, unknown> => ({ ts, state: { from: 'running_step', to: 'completed' } });

test('completed runs: each run once on the day of its first mark, two of one ticket as two, a Sunday mark in the week before a Monday update; broken and unfinished records fall back to the last update; both query forms and the workspace', async () => {
  const env = await newEnv('stats-completed-runs');
  const jobs = new JobStore(env.state);
  // The first run ended on Sunday, a minute before the last write of its record on Monday.
  await makeJob(jobs, 'app', 'TW-1', [{ ended: on('2026-11-01'), cost: 2 }], { state: 'completed', created_at: on('2026-10-30', '09:00'), updated_at: on('2026-11-02', '00:00') });
  await event(jobs, 'app', 'TW-1', completedMark(on('2026-11-01', '23:59')));
  await event(jobs, 'app', 'TW-1', completedMark(on('2026-11-03')));
  await jobs.archive('app', 'TW-1');
  // The second run cost a recorded zero.
  await makeJob(jobs, 'app', 'TW-1', [{ ended: on('2026-11-04'), cost: 0 }], { state: 'completed', created_at: on('2026-11-04', '09:00'), updated_at: on('2026-11-04', '10:00') });
  await event(jobs, 'app', 'TW-1', completedMark(on('2026-11-04', '10:00')));
  // No record of this log is a mark, and the run has no cost at all.
  await makeJob(jobs, 'app', 'BR-1', [], { state: 'completed', created_at: on('2026-11-05', '09:00'), updated_at: on('2026-11-06', '11:00') });
  const log = jobs.eventsPath('app', 'BR-1');
  await event(jobs, 'app', 'BR-1', { ...completedMark(on('2026-11-02')), type: 'note' });
  await event(jobs, 'app', 'BR-1', { ...completedMark(on('2026-11-02')), iteration: '1' });
  await event(jobs, 'app', 'BR-1', completedMark('yesterday'));
  await appendFile(log, `{"ts":"${on('2026-11-02')}","iteration":1,"state":{"to":"completed"}\n`);
  await appendFile(log, JSON.stringify({ iteration: 1, ...completedMark(on('2026-11-05', '10:00')) }));
  // It ends before it starts, so its time does not count.
  await makeJob(jobs, 'app', 'RV-1', [{ ended: on('2026-11-05'), cost: 1 }], { state: 'completed', created_at: on('2026-11-06', '09:00'), updated_at: on('2026-11-06') });
  await event(jobs, 'app', 'RV-1', completedMark(on('2026-11-05')));
  // A first push stays the finish of a job that failed at its landing; an aborted job has its last update.
  await makeJob(jobs, 'app', 'PU-1', [], { state: 'failed', created_at: on('2026-10-30'), updated_at: on('2026-11-06') });
  await event(jobs, 'app', 'PU-1', { ts: on('2026-10-31'), state: { from: 'handed_over', to: 'pushed' } });
  await event(jobs, 'app', 'PU-1', { ts: on('2026-11-05'), state: { from: 'handed_over', to: 'pushed' } });
  await makeJob(jobs, 'app', 'AB-1', [], { state: 'aborted' });
  await makeJob(jobs, 'web', 'WB-1', [{ ended: on('2026-11-05'), cost: 4 }], { state: 'completed', updated_at: on('2026-11-05', '10:00') });

  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const days = await counter.compute({ days: 7, workspace: 'app' });
  assert.deepEqual(days.totals.jobs_finished, { total: 5, pushed: 0, aborted: 1, failed: 0, completed: 4 });
  assert.deepEqual(days.days_rows.map((row) => row.finished), [1, 0, 0, 1, 1, 2, 0]);
  assert.equal(Object.hasOwn(days, 'completed_runs'), false);
  const ends = (payload: StatsPayload): unknown => payload.jobs.filter((row) => row.state === 'completed').map((row) => [row.ticket, row.archived, row.completed_at]).sort();
  assert.deepEqual(ends(days), [
    ['BR-1', false, on('2026-11-06', '11:00')], ['RV-1', false, on('2026-11-05')], ['TW-1', false, on('2026-11-04', '10:00')], ['TW-1', true, on('2026-11-01', '23:59')],
  ]);
  assert.deepEqual(days.jobs.filter((row) => row.state !== 'completed' && Object.hasOwn(row, 'completed_at')), []);

  const six = await counter.compute({ weeks: 6, workspace: 'app' });
  assert.deepEqual(six.totals.jobs_finished, { total: 6, pushed: 1, aborted: 1, failed: 0, completed: 4 });
  assert.equal(dayRow(six, '2026-10-31').finished, 1);
  const weeks = (first: number, second: number): unknown => [
    { week: '2026-11-02', count: first }, { week: '2026-10-26', count: second }, ...['2026-10-19', '2026-10-12', '2026-10-05', '2026-09-28'].map((week) => ({ week, count: 0 })),
  ];
  // 26 hours is the middle of one hour, 26 hours and almost 63.
  assert.deepEqual(six.completed_runs, { weeks: weeks(3, 1), median_elapsed_s: 26 * 3600, cost_usd: 3, cost_complete: false });
  assert.deepEqual((await counter.compute({ weeks: 6, workspace: null })).completed_runs?.weeks, weeks(4, 1));
  assert.deepEqual((await counter.compute({ weeks: 6, workspace: 'web' })).completed_runs, { weeks: weeks(1, 0), median_elapsed_s: 3600, cost_usd: 4, cost_complete: true });

  // The last line of BR-1 is a mark once it has its newline.
  await appendFile(log, '\n');
  clock += STATS_CACHE_MS + 1;
  assert.equal((await counter.compute({ days: 7, workspace: 'app' })).jobs.find((row) => row.ticket === 'BR-1')!.completed_at, on('2026-11-05', '10:00'));
});

test('completed runs: a mark with whitespace between its JSON tokens is one, for Stats and the Digest alike: the run ends in the week of the mark, not of its last update', async () => {
  const env = await newEnv('stats-completed-whitespace');
  const jobs = new JobStore(env.state);
  const end = on('2026-10-29');
  const marks: Record<string, string> = {
    'WS-1': `{"ts": "${end}", "iteration": 1, "state": {"from": "running_step", "to": "completed"}}`,
    'WS-2': `{ "ts" : "${end}" , "iteration" : 1 , "state"\t: \t{ "to" : "completed" } }\r`,
  };
  for (const [ticket, mark] of Object.entries(marks)) {
    await makeJob(jobs, 'app', ticket, [], { state: 'completed', created_at: on('2026-10-29', '10:00'), updated_at: on('2026-11-05') });
    await writeFile(jobs.eventsPath('app', ticket), `${mark}\n`);
  }
  const { jobs: rows, completed_runs: runs, days_rows: days } = await stats(env.state, jobs).compute({ weeks: 6, workspace: 'app' });
  assert.deepEqual(runs?.weeks.slice(0, 2), [{ week: '2026-11-02', count: 0 }, { week: '2026-10-26', count: 2 }]);
  assert.deepEqual([runs?.median_elapsed_s, days.filter((row) => row.finished > 0).map((row) => [row.day, row.finished])], [7200, [['2026-10-29', 2]]]);
  const { done } = await jobsOf(jobs, ['app'], {
    yesterday: { from: on('2026-10-29', '00:00'), to: on('2026-10-30', '00:00') }, today: { from: on('2026-10-30', '00:00'), to: on('2026-10-30') },
  });
  assert.deepEqual(done.map((row) => [row.ticket, row.at]).sort(), [['WS-1', end], ['WS-2', end]]);
  assert.deepEqual(rows.map((row) => [row.ticket, row.completed_at]).sort(), done.map((row) => [row.ticket, row.at]).sort());
});

test('completed runs: only the finish and the start decide a row; the weekly numbers count a run that the 200 rows leave out; a measured zero is a whole cost, an unknown one none', async () => {
  const env = await newEnv('stats-completed-limit');
  const jobs = new JobStore(env.state);
  // Started before the seven days, completed before them and written again within them: no row.
  await makeJob(jobs, 'late', 'L-1', [{ ended: on('2026-10-30'), cost: null }], { state: 'completed', created_at: on('2026-10-30', '09:00'), updated_at: on('2026-11-02') });
  await event(jobs, 'late', 'L-1', completedMark(on('2026-10-31')));
  assert.deepEqual((await stats(env.state, jobs).compute({ days: 7, workspace: 'late' })).jobs, []);
  const late = await stats(env.state, jobs).compute({ weeks: 6, workspace: 'late' });
  assert.deepEqual([late.jobs.map((row) => row.ticket), late.completed_runs?.cost_usd, late.completed_runs?.cost_complete], [['L-1'], null, false]);

  for (let index = 0; index < 200; index += 1) {
    await makeJob(jobs, 'app', `D-${index}`, [{ ended: on('2026-11-05'), cost: 9 }], { state: 'pushed' });
  }
  assert.equal(Object.hasOwn(await stats(env.state, jobs).compute({ weeks: 6, workspace: 'app' }), 'completed_runs'), false);
  await makeJob(jobs, 'app', 'C-1', [{ ended: on('2026-11-05'), cost: 0 }], { state: 'completed', updated_at: on('2026-11-05', '10:00') });
  const { jobs: rows, totals, completed_runs: runs } = await stats(env.state, jobs).compute({ weeks: 6, workspace: 'app' });
  assert.deepEqual([rows.length, rows.some((row) => row.ticket === 'C-1'), totals.jobs_finished.completed], [200, false, 1]);
  assert.deepEqual([runs?.weeks[0], runs?.median_elapsed_s, runs?.cost_usd, runs?.cost_complete], [{ week: '2026-11-02', count: 1 }, 3600, 0, true]);
});

test('completed runs: a run whose settings fit an arm of all three comparisons leaves each of them as it was', async () => {
  const env = await newEnv('stats-completed-arms');
  const jobs = new JobStore(env.state);
  const settings = { claude_review: true, fix_session: 'fresh', findings_checklist: 'a'.repeat(64) } as const;
  const arms = async (): Promise<unknown> => {
    const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
    return [payload.arms, payload.arms_fix_session, payload.arms_findings_checklist];
  };
  const make = async (ticket: string, state: Job['state']): Promise<void> => {
    await makeJob(jobs, 'app', ticket, [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-05'), cost: 2 }], { ...settings, state });
    await jobs.writeGate('app', ticket, 1, gate([item('a', 'A.', 'blocker')], on('2026-11-05')));
  };
  await make('P-1', 'pushed');
  const before = await arms();
  await make('C-1', 'completed');
  assert.deepEqual(await arms(), before);
  // The same run counts in each of the three when it ended otherwise.
  await make('C-1', 'aborted');
  assert.deepEqual((await arms() as Array<Array<{ jobs: number }>>).map(([first]) => first!.jobs), [2, 2, 2]);
});

// A job still working, iterations of cost each, last updated at updated.
const unusual = (jobs: JobStore, workspace: string, ticket: string, iterations: number, cost: number, updated: string, gateTokens = 0): Promise<void> =>
  makeJob(jobs, workspace, ticket, Array.from({ length: iterations }, () => ({ ended: updated, cost })), { gate_tokens: gateTokens, updated_at: updated });

test('job_unusual: above three times the usual with the floors $5 and 5 iterations; one line per job, only its unusual measures', async () => {
  const env = await newEnv('stats-unusual');
  const jobs = new JobStore(env.state);
  // The usual: $2 and 1 iteration.
  await references(jobs, 'cost', 5, 1, 2, 0);
  await unusual(jobs, 'cost', 'J-1', 1, 5, on('2026-11-06', '10:00'));
  await unusual(jobs, 'cost', 'J-2', 1, 7, on('2026-11-06', '11:00'));
  // 3.5 times the usual $1.125 at $4: under the floor.
  await references(jobs, 'small', 5, 1, 1.125, 0);
  await unusual(jobs, 'small', 'J-3', 1, 4, on('2026-11-06', '12:00'));
  // Only the tokens: the usual is 600k and $1.
  await references(jobs, 'tokens', 5, 1, 1, 600_000);
  await unusual(jobs, 'tokens', 'T-1', 1, 1, on('2026-11-06', '13:00'), 2_100_000);
  // The usual 1 iteration at no cost: 5 iterations warn, 4 do not.
  await references(jobs, 'iter', 5, 1, 0, 0);
  await unusual(jobs, 'iter', 'I-5', 5, 0, on('2026-11-06', '14:00'));
  await unusual(jobs, 'iter', 'I-4', 4, 0, on('2026-11-06', '15:00'));

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const target = (workspace: string, ticket: string) => ({ kind: 'job', workspace, ticket, archived: false });
  assert.deepEqual(payload.warnings, [
    { kind: 'job_unusual', text: 'I-5: 5 iterations (usual 1) — compared with the last 5 finished jobs of iter.', at: on('2026-11-06', '14:00'), target: target('iter', 'I-5') },
    { kind: 'job_unusual', text: 'T-1: 2.1M Codex gate tokens (usual 600k) — compared with the last 5 finished jobs of tokens.', at: on('2026-11-06', '13:00'), target: target('tokens', 'T-1') },
    { kind: 'job_unusual', text: 'J-2: cost $7.00 (usual $2.00) — compared with the last 5 finished jobs of cost.', at: on('2026-11-06', '11:00'), target: target('cost', 'J-2') },
  ]);
});

test('job_unusual: a cost of which a part is not known is "at least" its known sum, a complete one at the same amount is not', async () => {
  const env = await newEnv('stats-unusual-incomplete');
  const jobs = new JobStore(env.state);
  await references(jobs, 'cost', 5, 1, 2, 0);
  await unusual(jobs, 'cost', 'J-1', 1, 7, on('2026-11-06', '11:00'));
  await makeJob(jobs, 'cost', 'J-2', [{ ended: on('2026-11-06', '10:00'), cost: 7 }, { ended: on('2026-11-06', '10:00'), cost: null }], { updated_at: on('2026-11-06', '10:00') });

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.warnings.map((warning) => warning.text), [
    'J-1: cost $7.00 (usual $2.00) — compared with the last 5 finished jobs of cost.',
    'J-2: cost at least $7.00 (usual $2.00) — compared with the last 5 finished jobs of cost.',
  ]);
});

test('job_unusual: a job is compared with the finished ones of its points and the warning says so; with too few of them, or without points, with every size and never with itself', async () => {
  const env = await newEnv('stats-unusual-points');
  const jobs = new JobStore(env.state);
  const make = (workspace: string, ticket: string, cost: number, updated: string, extra: Partial<Job>): Promise<void> => makeJob(jobs, workspace, ticket, [{ ended: updated, cost }], { updated_at: updated, ...extra });
  const finished = async (workspace: string, count: number, points: 1 | 3 | 5, cost: number): Promise<void> => {
    for (let n = 1; n <= count; n += 1) {
      await make(workspace, `P-${points}${n}`, cost, on('2026-10-20'), { state: 'pushed', points });
    }
  };
  await finished('app', 5, 1, 4);
  await finished('app', 10, 5, 30);
  await finished('app', 5, 3, 4);
  await make('app', 'A-1', 13, on('2026-11-06', '15:00'), { points: 1 });
  await make('app', 'A-3', 13, on('2026-11-06', '14:00'), { points: 3 });
  await make('app', 'A-5', 40, on('2026-11-06', '13:00'), { points: 5 });
  for (const [workspace, points] of [['few', { points: 1 }], ['bare', {}]] as const) {
    await finished(workspace, 4, 1, 4);
    await finished(workspace, 10, 5, 30);
    await make(workspace, 'B-1', 91, on('2026-11-06', '12:00'), { state: 'pushed', ...points });
  }
  const { warnings } = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(warnings.map(({ text }) => text).sort(), [
    'A-1: cost $13.00 (usual $4.00) — compared with the last 5 finished jobs of 1 point of app.',
    'A-3: cost $13.00 (usual $4.00) — compared with the last 5 finished jobs of 3 points of app.',
    'B-1: cost $91.00 (usual $30.00) — compared with the last 14 finished jobs of bare.',
    'B-1: cost $91.00 (usual $30.00) — compared with the last 14 finished jobs of few.',
  ]);
});

test('recent only: job and review-churn warnings for jobs updated on the last 7 local days, whatever the period, the stop line from those days too; newest first, ties by ticket; the charts still the period\'s', async () => {
  const env = await newEnv('stats-recent');
  const jobs = new JobStore(env.state);
  await references(jobs, 'ref', 5, 1, 1, 0);
  // 7 iterations at $1: above three times the usual $1 and 1 iteration. The first of the 7 local
  // days warns, the day before it and a job 8 days old do not.
  await unusual(jobs, 'ref', 'B-7', 7, 1, on('2026-11-01', '00:05'));
  await unusual(jobs, 'ref', 'B-8', 7, 1, on('2026-10-31', '23:55'));
  await unusual(jobs, 'ref', 'O-8', 7, 1, on('2026-10-30'));
  // Review churn: 8 days old none, 6 days old one (two at the same time, by ticket).
  for (const [ticket, updated] of [['C-8', on('2026-10-30')], ['E-2', on('2026-11-01', '12:00')], ['E-1', on('2026-11-01', '12:00')]] as const) {
    await makeJob(jobs, 'churn', ticket, [], { state: 'aborted', updated_at: updated });
    await jobs.writeLedger('churn', ticket, [entry('R1', 1, 'claude', 'a', 'A.', 'major', 'fixed', 3)]);
  }
  // A stop line: 20 days old on a job updated yesterday none; on a job 8 days old none.
  await makeJob(jobs, 'churn', 'S-1', [], { state: 'needs_human', updated_at: on('2026-11-06') });
  await event(jobs, 'churn', 'S-1', { ts: on('2026-10-18'), state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'review_churn', message: 'x' } } });
  await makeJob(jobs, 'churn', 'S-8', [], { state: 'needs_human', updated_at: on('2026-10-30') });
  await event(jobs, 'churn', 'S-8', { ts: on('2026-10-30'), state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'review_disputed', message: 'x' } } });

  const churn = (ticket: string) => ({
    kind: 'review_churn', text: `${ticket}: review churn, finding R1 was reopened 3 times.`, at: on('2026-11-01', '12:00'), target: { kind: 'job', workspace: 'churn', ticket, archived: false },
  });
  const expected = [churn('E-1'), churn('E-2'), {
    kind: 'job_unusual', text: 'B-7: cost $7.00 (usual $1.00); 7 iterations (usual 1) — compared with the last 5 finished jobs of ref.',
    at: on('2026-11-01', '00:05'), target: { kind: 'job', workspace: 'ref', ticket: 'B-7', archived: false },
  }];
  for (const days of [7, 30, 90] as const) {
    const payload = await stats(env.state, jobs).compute({ days, workspace: null });
    assert.deepEqual(payload.warnings, expected, `${days} days`);
  }
  // The 30-day period still counts the old jobs.
  const month = await stats(env.state, jobs).compute({ days: 30, workspace: null });
  assert.equal(dayRow(month, '2026-10-30').cost.implementer, 7);
  assert.ok(month.jobs.some((row) => row.ticket === 'O-8'));
});

test('cost_spike: a day above twice the median of the cost days before, with 7 such days, naming the job of the most cost; not with 6', async () => {
  const env = await newEnv('stats-spike');
  const jobs = new JobStore(env.state);
  const days = (count: number) => Array.from({ length: count }, (_, index) => ({ ended: on(`2026-10-${20 + index}`), cost: 2 }));
  for (const [workspace, count] of [['seven', 7], ['six', 6]] as const) {
    await makeJob(jobs, workspace, 'H-1', days(count), { state: 'pushed', created_at: on('2026-10-20'), updated_at: on('2026-10-28') });
    await makeJob(jobs, workspace, 'K-1', [{ ended: on('2026-11-06'), cost: 7 }]);
    await makeJob(jobs, workspace, 'K-2', [{ ended: on('2026-11-06'), cost: 3 }]);
  }
  const seven = await stats(env.state, jobs).compute({ days: 7, workspace: 'seven' });
  assert.deepEqual(seven.warnings, [{
    kind: 'cost_spike', text: '2026-11-06 cost $10.00, more than twice the usual $2.00 (median of the 30 days before); the most on K-1 ($7.00).',
    at: new Date(2026, 10, 6).toISOString(), target: { kind: 'job', workspace: 'seven', ticket: 'K-1', archived: false },
  }]);
  const six = await stats(env.state, jobs).compute({ days: 7, workspace: 'six' });
  assert.deepEqual(six.warnings, []);
});

test('weeks: whole local weeks from the oldest Monday through today, over the change of the clock and from Sunday into Monday; the answer has weeks and no days, one to days has no weeks', async () => {
  const env = await newEnv('stats-weeks');
  const jobs = new JobStore(env.state);
  // The first Monday of six weeks, still summer time, and the minute before it.
  await makeJob(jobs, 'app', 'M-1', [{ ended: '2026-09-27T21:00:00.000Z', cost: 1 }], { state: 'pushed', created_at: '2026-09-27T21:00:00.000Z', updated_at: '2026-09-27T21:00:00.000Z' });
  await makeJob(jobs, 'app', 'S-1', [{ ended: '2026-09-27T20:59:00.000Z', cost: 2 }], { state: 'pushed', created_at: '2026-09-27T20:59:00.000Z', updated_at: '2026-09-27T20:59:00.000Z' });
  const six = await stats(env.state, jobs).compute({ weeks: 6, workspace: null });
  assert.deepEqual([six.weeks, six.days, six.period], [6, null, { from: '2026-09-28', to: '2026-11-07' }]);
  assert.deepEqual([six.days_rows.length, six.days_rows[0]!.day, six.days_rows.at(-1)!.day], [41, '2026-09-28', '2026-11-07']);
  assert.deepEqual([six.jobs.map((row) => row.ticket), six.totals.cost_usd], [['M-1'], 1]);
  const twelve = await stats(env.state, jobs).compute({ weeks: 12, workspace: null });
  assert.deepEqual([twelve.weeks, twelve.days, twelve.period, twelve.days_rows.length], [12, null, { from: '2026-08-17', to: '2026-11-07' }, 83]);
  assert.deepEqual([twelve.jobs.map((row) => row.ticket), twelve.totals.cost_usd], [['S-1', 'M-1'], 3]);

  const days = await stats(env.state, jobs).compute({ days: 30, workspace: null });
  assert.deepEqual([Object.hasOwn(days, 'weeks'), days.days, days.period], [false, 30, { from: '2026-10-09', to: '2026-11-07' }]);
  assert.deepEqual(Object.keys(six).filter((key) => key !== 'weeks').sort(), Object.keys(days).sort());

  // One Stats keeps the answers of six and of twelve weeks apart, and an answer ten seconds.
  let clock = Date.parse(on('2026-11-08', '23:59')) + 55_000;
  const one = stats(env.state, jobs, { now: () => new Date(clock) });
  const read = async (weeks: 6 | 12): Promise<string> => {
    const { period } = await one.compute({ weeks, workspace: null });
    return `${period.from} ${period.to}`;
  };
  assert.deepEqual([await read(6), await read(12)], ['2026-09-28 2026-11-08', '2026-08-17 2026-11-08']);
  clock += STATS_CACHE_MS - 1000;
  assert.equal(await read(6), '2026-09-28 2026-11-08');
  clock += 1000;
  assert.deepEqual([await read(6), await read(12)], ['2026-10-05 2026-11-09', '2026-08-24 2026-11-09']);
});

test('weeks: a job and warnings that only twelve weeks reach; a job that has not ended is in both, whatever its age; the unusual jobs of the last 7 days in both; the days before the window still compare', async () => {
  const env = await newEnv('stats-weeks-rows');
  const jobs = new JobStore(env.state);
  // Seven days with a cost before the first Monday of twelve weeks, then a costly first Monday.
  const before = Array.from({ length: 7 }, (_, index) => ({ ended: on(`2026-08-${10 + index}`), cost: 2 }));
  await makeJob(jobs, 'spike', 'H-1', before, { state: 'pushed', created_at: on('2026-08-10'), updated_at: on('2026-08-16') });
  await makeJob(jobs, 'spike', 'K-1', [{ ended: on('2026-08-17'), cost: 10 }], { state: 'pushed', created_at: on('2026-08-17'), updated_at: on('2026-08-17') });
  await makeJob(jobs, 'spike', 'O-1', [], { state: 'paused', created_at: on('2026-01-05'), updated_at: on('2026-01-06') });
  // Three failed plan checks in a row, the last one in week seven.
  for (const [index, day] of ['2026-09-21', '2026-09-22', '2026-09-23'].entries()) {
    await check(env.state, 'spike', 'T-1', String(index), 'failed', on(day), []);
  }
  await references(jobs, 'ref', 5, 1, 1, 0);
  await unusual(jobs, 'ref', 'B-7', 7, 1, on('2026-11-01', '00:05'));
  await unusual(jobs, 'ref', 'B-8', 7, 1, on('2026-10-31', '23:55'));

  const read = async (weeks: 6 | 12, workspace: string) => {
    const payload = await stats(env.state, jobs).compute({ weeks, workspace });
    return { tickets: payload.jobs.map((row) => row.ticket).sort(), warnings: payload.warnings.map((warning) => `${warning.kind} ${warning.at}`) };
  };
  assert.deepEqual(await read(6, 'spike'), { tickets: ['O-1'], warnings: [] });
  assert.deepEqual(await read(12, 'spike'), {
    tickets: ['K-1', 'O-1'], warnings: [`stage_failing ${on('2026-09-23')}`, `cost_spike ${new Date(2026, 7, 17).toISOString()}`],
  });
  for (const weeks of [6, 12] as const) {
    assert.deepEqual((await read(weeks, 'ref')).warnings, [`job_unusual ${on('2026-11-01', '00:05')}`], `${weeks} weeks`);
  }
});

test('weeks: the window comes before the limit of 200 rows: dearer jobs outside it leave a cheaper one in the list, and of more than 200 inside it the 200 dearest stay', async () => {
  const env = await newEnv('stats-weeks-limit');
  const jobs = new JobStore(env.state);
  const old = on('2026-09-01');
  for (let index = 0; index < 205; index += 1) {
    await makeJob(jobs, 'app', `D-${index}`, [{ ended: old, cost: 9 }], { state: 'pushed', created_at: old, updated_at: old });
  }
  await makeJob(jobs, 'app', 'C-1', [{ ended: on('2026-11-05'), cost: 0.5 }], { state: 'pushed' });
  const six = await stats(env.state, jobs).compute({ weeks: 6, workspace: 'app' });
  assert.deepEqual(six.jobs.map((row) => row.ticket), ['C-1']);
  const twelve = await stats(env.state, jobs).compute({ weeks: 12, workspace: 'app' });
  assert.deepEqual([twelve.jobs.length, twelve.jobs.every((row) => row.cost_usd === 9), twelve.totals.jobs_started], [200, true, 206]);
});

test('now from the current job states and queue.json (a broken one gives null); time to ready from the first ready line; the workspace filter', async () => {
  const env = await newEnv('stats-now');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'N-1', [], { state: 'working' });
  await makeJob(jobs, 'app', 'N-2', [], { state: 'needs_human' });
  await makeJob(jobs, 'app', 'N-3', [], { state: 'ready_for_human_review', created_at: '2026-11-05T08:00:00.000Z' });
  await makeJob(jobs, 'app', 'N-4', [], { state: 'paused' });
  await makeJob(jobs, 'other', 'O-1', [], { state: 'handed_over', created_at: '2026-11-05T08:00:00.000Z' });
  await makeJob(jobs, 'other', 'O-2', [], { state: 'working' });
  await jobs.archive('other', 'O-2');
  for (const [workspace, ticket] of [['app', 'N-3'], ['other', 'O-1']]) {
    await event(jobs, workspace!, ticket!, { ts: '2026-11-05T08:01:00.000Z', state: { from: 'starting', to: 'working' } });
    await event(jobs, workspace!, ticket!, { ts: '2026-11-05T09:00:00.000Z', state: { from: 'awaiting_review', to: 'ready_for_human_review' } });
    await event(jobs, workspace!, ticket!, { ts: '2026-11-05T10:00:00.000Z', state: { from: 'ready_for_human_review', to: 'handed_over' } });
  }
  const queue = { version: 1, max_running: 3, held: false, hold_reason: null, on_limit: 'wait', errors: [], entries: [
    { workspace: 'app', ticket: 'Q-1', queued_at: NOW.toISOString() }, { workspace: 'other', ticket: 'Q-2', queued_at: NOW.toISOString() },
  ] };
  await writeFile(join(env.state, 'queue.json'), JSON.stringify(queue));

  const all = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  // O-2 is archived: not counted.
  assert.deepEqual(all.now, { running: 1, waiting_for_you: 3, paused: 1, queued: 2 });
  assert.equal(all.jobs.find((row) => row.ticket === 'N-3')!.time_to_ready_s, 3600);
  assert.equal(all.totals.median_time_to_ready_s, 3600);
  assert.deepEqual(all.workspaces, ['app', 'other']);
  assert.deepEqual(all.by_workspace.map((row) => [row.workspace, row.median_time_to_ready_s]), [['app', 3600], ['other', 3600]]);

  const app = await stats(env.state, jobs).compute({ days: 7, workspace: 'app' });
  assert.deepEqual(app.now, { running: 1, waiting_for_you: 2, paused: 1, queued: 1 });
  assert.deepEqual(app.jobs.map((row) => row.ticket).sort(), ['N-1', 'N-2', 'N-3', 'N-4']);
  assert.deepEqual(app.by_workspace.map((row) => row.workspace), ['app']);
  assert.equal(app.notes.digest_excluded, true);

  await writeFile(join(env.state, 'queue.json'), '{ broken');
  assert.equal((await stats(env.state, jobs).compute({ days: 7, workspace: null })).now.queued, null);
});

test('limits and caches: maxJobs, an unreadable job.json, no reread after STATS_CACHE_MS with nothing changed, one reread after a writeReview, an appended result line counted without rereading', async () => {
  const env = await newEnv('stats-cache');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'L-1', [{ ended: on('2026-11-05'), cost: 1 }], { created_at: on('2026-11-03') });
  await makeJob(jobs, 'app', 'L-2', [{ ended: on('2026-11-05'), cost: 1 }], { created_at: on('2026-11-04') });
  await makeJob(jobs, 'app', 'L-3', [{ ended: on('2026-11-05'), cost: 1 }], { created_at: on('2026-11-05') });
  await mkdir(jobs.dir('app', 'BAD'), { recursive: true });
  await writeFile(join(jobs.dir('app', 'BAD'), 'job.json'), '{ not json');
  // An explanation.json that does not parse counts too.
  await writeFile(join(jobs.dir('app', 'L-3'), 'explanation.json'), '{ broken');

  const limited = await stats(env.state, jobs, { maxJobs: 2 }).compute({ days: 7, workspace: null });
  assert.equal(limited.notes.truncated, 1);
  assert.equal(limited.notes.unreadable, 2);
  assert.deepEqual(limited.jobs.map((row) => row.ticket), ['L-3', 'L-2']);

  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const first = await counter.compute({ days: 7, workspace: null });
  assert.equal(counter.jobReads, 3);
  // Within STATS_CACHE_MS the same payload; concurrent requests share one.
  assert.equal(await counter.compute({ days: 7, workspace: null }), first);
  clock += STATS_CACHE_MS + 1;
  const [a, b] = await Promise.all([counter.compute({ days: 7, workspace: null }), counter.compute({ days: 7, workspace: null })]);
  assert.equal(a, b);
  assert.notEqual(a, first);
  assert.equal(counter.jobReads, 3);

  await jobs.writeReview('app', 'L-2', 1, review([], on('2026-11-06'), 0.5));
  clock += STATS_CACHE_MS + 1;
  const reviewed = await counter.compute({ days: 7, workspace: null });
  assert.equal(counter.jobReads, 4);
  assert.equal(role(reviewed, 'claude_review').cost_usd, 0.5);

  await event(jobs, 'app', 'L-1', { ts: on('2026-11-06'), message: result(40, 4) });
  clock += STATS_CACHE_MS + 1;
  assert.deepEqual(role(await counter.compute({ days: 7, workspace: null }), 'implementer').tokens, { input: 40, output: 4 });
  await event(jobs, 'app', 'L-1', { ts: on('2026-11-06'), message: result(2, 1) });
  clock += STATS_CACHE_MS + 1;
  assert.deepEqual(role(await counter.compute({ days: 7, workspace: null }), 'implementer').tokens, { input: 42, output: 5 });
  assert.equal(counter.jobReads, 4);
});

test('reviews and checks: the field stands in both forms of the query beside unchanged totals; an unchanged job is read once; a new attempt file and an answer in the ledger are each in the next read', async () => {
  const env = await newEnv('stats-reviews-and-checks');
  // Only the read of a job for its summary reads the ledger.
  let ledgers = 0;
  class Counted extends JobStore {
    override readLedger(workspace: string, ticket: string): Promise<LedgerEntry[]> {
      ledgers += 1;
      return super.readLedger(workspace, ticket);
    }
  }
  const jobs = new Counted(env.state);
  await makeJob(jobs, 'app', 'K-1', [{ ended: on('2026-11-05'), cost: 1 }]);
  await jobs.writeReview('app', 'K-1', 1, review([item('a', 'SECRET-PROBLEM', 'major')], on('2026-11-05'), 0.5));
  await jobs.writeGate('app', 'K-1', 1, gate([], on('2026-11-05'), { input: 1000, cached_input: 200, output: 100 }));
  await jobs.writeLedger('app', 'K-1', [entry('R1', 1, 'claude', 'a', 'SECRET-PROBLEM', 'major', 'open')]);

  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const read = async (query: StatsQuery = { weeks: 6, workspace: null }): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return counter.compute(query);
  };
  // The rows without their parts by size and by week.
  const rows = (payload: StatsPayload) => payload.reviews_and_checks.map(({ by_size: _sizes, by_week: _weeks, ...row }) => row);
  const none = { failed: 0, serious: 0, fixed: 0, inferred: 0, dropped: 0, open: 0, unknown: 0, only: { low: 0, high: 0 }, seconds: 0, at_least: [] };
  const codex = { id: 'codex_gate', ...none, runs: 1, usd: null, tokens: 1100 };
  const claude = { id: 'claude_review', ...none, runs: 1, serious: 1, open: 1, only: { low: 1, high: 1 }, usd: 0.5, tokens: null };
  for (const query of [{ weeks: 6 }, { days: 7 }] as const) {
    const payload = await read({ ...query, workspace: null });
    assert.deepEqual([rows(payload), payload.rounds_compared], [[codex, claude], 1]);
    assert.deepEqual([payload.totals.cost_usd, payload.totals.codex_tokens, stage(payload, 'claude_review').runs, stage(payload, 'claude_review').findings.major], [1.5, { input: 1000, cached_input: 200, output: 100 }, 1, 1]);
    assert.equal(JSON.stringify(payload).includes('SECRET-PROBLEM'), false);
  }
  assert.deepEqual([counter.jobReads, ledgers], [1, 1]);

  // A failed retry of the gate leaves an attempt file, which is then read in place of the record.
  const failed = { ok: false as const, message: 'exit 2', tokens: { input: 40, cached_input: 0, output: 10 }, startedAt: on('2026-11-06', '10:00'), endedAt: on('2026-11-06', '10:01') };
  await recordGate(jobs, (await jobs.read('app', 'K-1'))!, 1, failed, 'joint', { model: 'm', model_source: 'config', reasoning_effort: 'high', reasoning_effort_source: 'config' });
  assert.deepEqual(rows(await read()), [{ ...codex, failed: 1, tokens: 50, seconds: 60 }, claude]);
  await jobs.writeLedger('app', 'K-1', [entry('R1', 1, 'claude', 'a', 'SECRET-PROBLEM', 'major', 'fixed')]);
  const last = await read();
  assert.deepEqual(rows(last), [{ ...codex, failed: 1, tokens: 50, seconds: 60 }, { ...claude, fixed: 1, open: 0 }]);
  assert.deepEqual(last.totals.codex_tokens, { input: 1000, cached_input: 200, output: 100 });
  assert.deepEqual([counter.jobReads, ledgers], [3, 3]);
});

test('reviews and checks: an unchanged plan check record is not read again, and one whose size changed is read once; the tokens of its own step stand in the step\'s row and in no sum', async () => {
  const env = await newEnv('stats-check-reads');
  const store = new CheckStore(env.state);
  const ended = on('2026-11-05');
  const findings = [{ kind: 'missing', severity: 'major', where: 'a.ts', problem: 'SECRET-CHECK', expected: 'y' }];
  const step = { executor: 'codex', id: 'blast_radius', findings: 'comments', output: { summary: 'S.', findings: [] }, error: null, model: 'm', effort: null, skills: [], tokens: { input: 7000, cached_input: 3000, output: 700 }, cost_usd: 0, started_at: ended, ended_at: ended };
  const record = {
    workspace: 'app', ticket: 'T-1', sha256: 'a'.repeat(64), commit: null, status: 'checked', error: null, model: 'm', cost_usd: 0.5, started_at: ended, ended_at: ended,
    output: { paraphrase: 'P.', findings, files: [], verdict: 'not_ready' }, own_steps: [step],
  };
  await store.write(record as never);

  let clock = NOW.getTime();
  const counter = stats(env.state, new JobStore(env.state), { now: () => new Date(clock) });
  const read = async (): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return counter.compute({ days: 7, workspace: null });
  };
  const rows = (payload: StatsPayload) => payload.reviews_and_checks.map((row) => [row.id, row.serious, row.usd, row.tokens]);
  assert.equal(counter.checkReads, 0);
  const first = await read();
  assert.equal(counter.checkReads, 1);
  assert.deepEqual(rows(first), [['claude_plan_check', 1, 0.5, null], ['plan_step:blast_radius:codex', 0, null, 7700]]);
  const { reviews_and_checks: _rows, ...sums } = first;
  assert.equal(/7700|7000/.test(JSON.stringify(sums)), false);
  assert.deepEqual([first.totals.codex_tokens, first.totals.cost_usd, dayRow(first, '2026-11-05').codex_tokens, role(first, 'codex_gate').tokens, role(first, 'task_check').cost_usd, stage(first, 'task_check').tokens], [NO_TOKENS, 0.5, NO_TOKENS, NO_TOKENS, 0.5, null]);
  await read();
  assert.deepEqual([rows(await read()), counter.checkReads], [rows(first), 1]);

  await store.write({ ...record, output: { ...record.output, findings: [...findings, { ...findings[0], where: 'b.ts' }] } } as never);
  assert.deepEqual([rows(await read())[0], counter.checkReads], [['claude_plan_check', 2, 0.5, null], 2]);
  await read();
  assert.equal(counter.checkReads, 2);
});

test('reviews and checks: a review has the size of the job\'s copy of the Task and a plan check that of its own text, which is read once with its record; a record or a job without a readable text has no size recorded and changes nothing else', async () => {
  const env = await newEnv('stats-check-sizes');
  const jobs = new JobStore(env.state);
  const store = new CheckStore(env.state);
  const text = (size: string): string => `---\nticket: T-1\ntitle: SECRET-TEXT\nsize: ${size}\n---\n\n# T-1\n`;
  await makeJob(jobs, 'app', 'T-1', [{ ended: on('2026-11-05'), cost: 0 }]);
  await jobs.writeReview('app', 'T-1', 1, review([], on('2026-11-05')));
  await jobs.writeTaskCopy('app', 'T-1', Buffer.from(text('small')));
  const ended = on('2026-11-04');
  const record = (sha: string) => ({
    workspace: 'app', ticket: 'T-1', sha256: sha.repeat(64), commit: null, status: 'checked', error: null, model: 'm', cost_usd: 0.5, started_at: ended, ended_at: ended, output: { paraphrase: 'P.', findings: [], files: [], verdict: 'ready' },
  });
  await store.write(record('a') as never, text('complex'));
  await store.write(record('b') as never);

  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const read = async (reader: Stats = counter): Promise<{ sizes: unknown; unreadable: number }> => {
    clock += STATS_CACHE_MS + 1;
    const payload = await reader.compute({ days: 7, workspace: null });
    assert.equal(/SECRET-TEXT/.test(JSON.stringify(payload.reviews_and_checks)), false);
    return { sizes: Object.fromEntries(payload.reviews_and_checks.map(({ id, by_size }) => [id, by_size.map(({ size, runs }) => [size, runs])])), unreadable: payload.notes.unreadable };
  };
  const both = { claude_review: [['small', 1]], claude_plan_check: [['complex', 1], [null, 1]] };
  assert.deepEqual(await read(), { sizes: both, unreadable: 0 });

  // A text that goes later changes nothing until its record is read again.
  await rm(store.taskPath('app', 'T-1', 'a'.repeat(64)));
  assert.deepEqual([await read(), counter.checkReads], [{ sizes: both, unreadable: 0 }, 2]);
  // Neither a missing text nor one that cannot be read counts as an unreadable file.
  await mkdir(store.taskPath('app', 'T-1', 'b'.repeat(64)));
  await rm(join(jobs.dir('app', 'T-1'), 'task.md'));
  const fresh = stats(env.state, jobs, { now: () => new Date(clock) });
  assert.deepEqual(await read(fresh), { sizes: { claude_review: [[null, 1]], claude_plan_check: [[null, 2]] }, unreadable: 0 });
});

test('unreadable digest records: each one that does not parse counts once in notes.unreadable and adds nothing; none counted with a workspace chosen', async () => {
  const env = await newEnv('stats-digests-unreadable');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'U-1', [{ ended: on('2026-11-05'), cost: 1 }]);
  await digest(env.state, on('2026-11-05', '08:00'), 0.5);
  const store = new DigestStore(env.state);
  await writeFile(store.path('20261106T060000Z-scheduled'), '{ broken');
  await writeFile(store.path('20261104T060000Z-manual'), 'SECRET-DIGEST');
  // Not a digest record's name: not a digest, not counted.
  await writeFile(join(store.dir, 'notes.json'), '{ broken');

  const all = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.equal(all.notes.unreadable, 2);
  assert.deepEqual(role(all, 'digest'), { role: 'digest', cost_usd: 0.5, complete: true, tokens: null, runs: 1 });
  assert.equal(JSON.stringify(all).includes('SECRET-DIGEST'), false);
  const app = await stats(env.state, jobs).compute({ days: 7, workspace: 'app' });
  assert.equal(app.notes.unreadable, 0);
});

test('plan checks per job and per ticket (SF-130): each job row counts every record of its workspace and ticket, all-time, failed ones included, an unknown cost incomplete; the stage counts the distinct tickets of the period', async () => {
  const env = await newEnv('stats-plan-checks');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'P-1', [{ ended: on('2026-11-05'), cost: 1 }]);
  await makeJob(jobs, 'app', 'P-2', [{ ended: on('2026-11-05'), cost: 1 }]);
  await makeJob(jobs, 'app', 'P-3', [{ ended: on('2026-11-05'), cost: 1 }]);
  // P-1: one before the period (counted all-time), a failed one and a ready one.
  await check(env.state, 'app', 'P-1', 'a', 'checked', on('2026-10-01'), ['major'], 0.5);
  await check(env.state, 'app', 'P-1', 'b', 'failed', on('2026-11-04'), [], 0.25);
  await check(env.state, 'app', 'P-1', 'c', 'checked', on('2026-11-05'), [], 0.25);
  // P-2: one cost unknown.
  await check(env.state, 'app', 'P-2', 'd', 'checked', on('2026-11-05'), [], 0.5);
  await check(env.state, 'app', 'P-2', 'e', 'checked', on('2026-11-06'), [], null);
  // Another workspace's ticket of the same name is not P-1's.
  await check(env.state, 'web', 'P-1', 'f', 'checked', on('2026-11-06'), [], 4);

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const row = (ticket: string) => payload.jobs.find((one) => one.ticket === ticket)!;
  assert.deepEqual([row('P-1').plan_checks, row('P-1').plan_check_usd, row('P-1').plan_check_usd_complete], [3, 1, true]);
  assert.deepEqual([row('P-2').plan_checks, row('P-2').plan_check_usd, row('P-2').plan_check_usd_complete], [2, 0.5, false]);
  assert.deepEqual([row('P-3').plan_checks, row('P-3').plan_check_usd, row('P-3').plan_check_usd_complete], [0, 0, true]);
  // In the period: app/P-1 (two), app/P-2 (two) and web/P-1; the October one is not.
  assert.deepEqual([stage(payload, 'task_check').tickets, stage(payload, 'task_check').runs, stage(payload, 'task_check').failed], [3, 4, 1]);
  assert.deepEqual([stage(payload, 'claude_review').tickets, stage(payload, 'codex_gate').tickets], [null, null]);
});

test('plan check modes (SF-317-2): runs, failed and cost by mode, a record without mode counted as full; a ticket started in the period counts once, by its latest job, under the mode of its last check before that start (failed ones too, full without one), with the share over 2 iterations', async () => {
  const env = await newEnv('stats-check-modes');
  const jobs = new JobStore(env.state);
  // The jobs start on 2026-11-05 09:00. M-1: an old full check (no mode), then a follow-up; one after the start does not decide.
  await makeJob(jobs, 'app', 'M-1', Array.from({ length: 3 }, () => ({ ended: on('2026-11-06'), cost: 1 })));
  await check(env.state, 'app', 'M-1', 'a', 'checked', on('2026-11-03'), [], 0.5);
  await check(env.state, 'app', 'M-1', 'b', 'checked', on('2026-11-04'), [], 0.25, 'follow_up');
  await check(env.state, 'app', 'M-1', 'c', 'checked', on('2026-11-06'), [], 0.25, 'full');
  // M-2: a follow-up, then a record without mode: full.
  await makeJob(jobs, 'app', 'M-2', [{ ended: on('2026-11-06'), cost: 1 }]);
  await check(env.state, 'app', 'M-2', 'd', 'checked', on('2026-11-03'), [], 0.25, 'follow_up');
  await check(env.state, 'app', 'M-2', 'e', 'checked', on('2026-11-04'), [], 0.25);
  // M-3: a full one, then a failed follow-up (unknown cost): the failed follow-up is the last check.
  await makeJob(jobs, 'app', 'M-3', Array.from({ length: 4 }, () => ({ ended: on('2026-11-06'), cost: 1 })));
  await check(env.state, 'app', 'M-3', 'f', 'checked', on('2026-11-02'), [], 0.5, 'full');
  await check(env.state, 'app', 'M-3', '1', 'failed', on('2026-11-04'), [], null, 'follow_up');
  // M-4: never checked (another workspace's M-4 is not its ticket): full.
  await makeJob(jobs, 'app', 'M-4', Array.from({ length: 5 }, () => ({ ended: on('2026-11-06'), cost: 1 })));
  await check(env.state, 'web', 'M-4', '2', 'checked', on('2026-11-04'), [], 0.25, 'follow_up');
  // M-5: started before the period, after a follow-up before it: counted nowhere.
  await makeJob(jobs, 'app', 'M-5', Array.from({ length: 3 }, () => ({ ended: on('2026-10-21'), cost: 1 })), { created_at: on('2026-10-20') });
  await check(env.state, 'app', 'M-5', '3', 'checked', on('2026-10-19'), [], 0.25, 'follow_up');
  // M-6: two jobs in the period, counted once by the latest: a follow-up before the first job (5
  // iterations, archived), a record without mode before the second (1 iteration): full, not over 2.
  await check(env.state, 'app', 'M-6', '4', 'checked', on('2026-11-01'), [], 0.25, 'follow_up');
  await makeJob(jobs, 'app', 'M-6', Array.from({ length: 5 }, () => ({ ended: on('2026-11-02', '18:00'), cost: 1 })), { created_at: on('2026-11-02', '09:00') });
  await jobs.archive('app', 'M-6');
  await check(env.state, 'app', 'M-6', '5', 'checked', on('2026-11-03'), [], 0.25);
  await makeJob(jobs, 'app', 'M-6', [{ ended: on('2026-11-06'), cost: 1 }]);

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.task_check_modes, [
    { mode: 'full', runs: 5, failed: 0, cost_usd: 1.75, cost_complete: true, usd_per_run: 0.35, started: 3, over_two: 1, over_two_share: 1 / 3 },
    { mode: 'follow_up', runs: 4, failed: 1, cost_usd: 1, cost_complete: false, usd_per_run: 0.25, started: 2, over_two: 2, over_two_share: 1 },
  ]);
  // The modes split the stage.
  assert.deepEqual([stage(payload, 'task_check').runs, stage(payload, 'task_check').failed], [9, 1]);

  // A workspace chosen: only its checks and jobs.
  const web = await stats(env.state, jobs).compute({ days: 7, workspace: 'web' });
  assert.deepEqual(web.task_check_modes.map((row) => [row.mode, row.runs, row.cost_usd, row.started]), [['full', 0, 0, 0], ['follow_up', 1, 0.25, 0]]);

  // No checks: both rows, empty.
  const none = await newEnv('stats-check-modes-none');
  const empty = await stats(none.state, new JobStore(none.state)).compute({ days: 7, workspace: null });
  assert.deepEqual(empty.task_check_modes, [
    { mode: 'full', runs: 0, failed: 0, cost_usd: 0, cost_complete: true, usd_per_run: null, started: 0, over_two: 0, over_two_share: null },
    { mode: 'follow_up', runs: 0, failed: 0, cost_usd: 0, cost_complete: true, usd_per_run: null, started: 0, over_two: 0, over_two_share: null },
  ]);
});

test('arms (SF-132): the jobs started in the period by claude_review true and false, one without it in neither; delivered, aborted, cost as the job rows sum it, per delivered, median iterations, Codex findings', async () => {
  const env = await newEnv('stats-arms');
  const jobs = new JobStore(env.state);
  // On: pushed (2 iterations, a blocker, a major and a nit of the gate), aborted with an unknown cost, handed over (4 iterations).
  await makeJob(jobs, 'app', 'ON-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-05'), cost: 2 }], { claude_review: true, state: 'pushed' });
  await jobs.writeGate('app', 'ON-1', 1, gate([item('a', 'A.', 'blocker'), item('b', 'B.', 'major'), item('c', 'C.', 'nit')], on('2026-11-05')));
  await makeJob(jobs, 'app', 'ON-2', [{ ended: on('2026-11-05'), cost: null }], { claude_review: true, state: 'aborted' });
  await makeJob(jobs, 'app', 'ON-3', Array.from({ length: 4 }, () => ({ ended: on('2026-11-06'), cost: 0.5 })), { claude_review: true, state: 'handed_over' });
  // Off: still working, a major of the gate; one started before the period is in no arm.
  await makeJob(jobs, 'app', 'OFF-1', [{ ended: on('2026-11-06'), cost: 3 }], { claude_review: false });
  await jobs.writeGate('app', 'OFF-1', 1, gate([item('d', 'D.', 'major')], on('2026-11-06')));
  await makeJob(jobs, 'app', 'OFF-0', [{ ended: on('2026-11-02'), cost: 7 }], { claude_review: false, created_at: on('2026-10-20') });
  // Started before SF-131: no claude_review, in neither arm.
  await makeJob(jobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }], { state: 'pushed' });
  await jobs.writeGate('app', 'OLD-1', 1, gate([item('e', 'E.', 'blocker')], on('2026-11-05')));

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const row = (ticket: string) => payload.jobs.find((one) => one.ticket === ticket)!;
  assert.deepEqual(['ON-1', 'OFF-1', 'OLD-1'].map((ticket) => row(ticket).claude_review), [true, false, null]);
  assert.deepEqual(payload.arms, [
    { arm: 'on', jobs: 3, delivered: 2, aborted: 1, cost_usd: 5, cost_complete: false, usd_per_delivered: 2.5, median_iterations: 3, codex_findings: 2, codex_findings_per_job: 2 / 3 },
    { arm: 'off', jobs: 1, delivered: 0, aborted: 0, cost_usd: 3, cost_complete: true, usd_per_delivered: null, median_iterations: null, codex_findings: 1, codex_findings_per_job: 1 },
  ]);
  // The arm cost is the sum of its jobs' cost_usd.
  assert.equal(payload.arms[0]!.cost_usd, ['ON-1', 'ON-2', 'ON-3'].reduce((total, ticket) => total + row(ticket).cost_usd, 0));

  // No job of the experiment: both rows, empty.
  const none = await newEnv('stats-arms-none');
  const oldJobs = new JobStore(none.state);
  await makeJob(oldJobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }], { state: 'pushed' });
  const empty = await stats(none.state, oldJobs).compute({ days: 7, workspace: null });
  assert.deepEqual(empty.arms.map((arm) => [arm.arm, arm.jobs, arm.cost_usd, arm.cost_complete, arm.usd_per_delivered, arm.median_iterations, arm.codex_findings_per_job]), [
    ['on', 0, 0, true, null, null, null], ['off', 0, 0, true, null, null, null],
  ]);
});

test('arms_fix_session (SF-316-2): the jobs started in the period by fix_session fresh and resume, one without it in neither; fix_round_usd the meta.json costs of the iterations after the first over all of them, incomplete with an unknown one, mean iterations of all the arm\'s jobs', async () => {
  const env = await newEnv('stats-fix-session');
  const jobs = new JobStore(env.state);
  // Fresh: pushed with 3 iterations (fix rounds 0.5 and 0.25) and a gate blocker; aborted after its first iteration (no fix round).
  await makeJob(jobs, 'app', 'FR-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-05'), cost: 0.5 }, { ended: on('2026-11-05'), cost: 0.25 }], { fix_session: 'fresh', state: 'pushed' });
  await jobs.writeGate('app', 'FR-1', 1, gate([item('a', 'A.', 'blocker'), item('c', 'C.', 'nit')], on('2026-11-05')));
  await makeJob(jobs, 'app', 'FR-2', [{ ended: on('2026-11-05'), cost: 2 }], { fix_session: 'fresh', state: 'aborted' });
  // Resume: handed over with one fix round of 1.5; still working with a fix round of unknown cost (counted as a round, its cost not known: at least 1.5 / 2).
  await makeJob(jobs, 'app', 'RS-1', [{ ended: on('2026-11-06'), cost: 1 }, { ended: on('2026-11-06'), cost: 1.5 }], { fix_session: 'resume', state: 'handed_over' });
  await makeJob(jobs, 'app', 'RS-2', [{ ended: on('2026-11-06'), cost: 1 }, { ended: on('2026-11-06'), cost: null }], { fix_session: 'resume' });
  // Left out: started before the period; no fix_session (a job.json written before SF-316).
  await makeJob(jobs, 'app', 'RS-0', [{ ended: on('2026-11-02'), cost: 7 }, { ended: on('2026-11-02'), cost: 7 }], { fix_session: 'resume', created_at: on('2026-10-20') });
  await makeJob(jobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }, { ended: on('2026-11-05'), cost: 10 }], { claude_review: true, state: 'pushed' });
  await jobs.writeGate('app', 'OLD-1', 1, gate([item('e', 'E.', 'major')], on('2026-11-05')));

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.arms_fix_session, [
    {
      arm: 'fresh', jobs: 2, delivered: 1, aborted: 1, cost_usd: 3.75, cost_complete: true, usd_per_delivered: 3.75, median_iterations: 3,
      mean_iterations: 2, fix_round_usd: 0.375, fix_round_complete: true, codex_findings: 1, codex_findings_per_job: 0.5,
    },
    {
      arm: 'resume', jobs: 2, delivered: 1, aborted: 0, cost_usd: 3.5, cost_complete: false, usd_per_delivered: 3.5, median_iterations: 2,
      mean_iterations: 2, fix_round_usd: 0.75, fix_round_complete: false, codex_findings: 0, codex_findings_per_job: 0,
    },
  ]);
  // The existing arms are unchanged: OLD-1 is the only job with claude_review.
  assert.deepEqual(payload.arms.map((arm) => [arm.arm, arm.jobs]), [['on', 1], ['off', 0]]);

  // No job with fix_session in the period: both rows, empty.
  const none = await newEnv('stats-fix-session-none');
  const oldJobs = new JobStore(none.state);
  await makeJob(oldJobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }, { ended: on('2026-11-05'), cost: 10 }], { state: 'pushed' });
  const empty = await stats(none.state, oldJobs).compute({ days: 7, workspace: null });
  assert.deepEqual(empty.arms_fix_session.map((arm) => [arm.arm, arm.jobs, arm.cost_usd, arm.usd_per_delivered, arm.mean_iterations, arm.fix_round_usd, arm.fix_round_complete, arm.codex_findings_per_job]), [
    ['fresh', 0, 0, null, null, null, true, null], ['resume', 0, 0, null, null, null, true, null],
  ]);
});

test('arms_fix_session (SF-316-2): a fix round whose meta.json is malformed counts with an unknown cost', async () => {
  const env = await newEnv('stats-fix-session-malformed');
  const jobs = new JobStore(env.state);
  // Fix rounds: iteration 2 malformed (unknown), iteration 3 at 0.25.
  await makeJob(jobs, 'app', 'FM-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-05'), cost: 0.5 }, { ended: on('2026-11-05'), cost: 0.25 }], { fix_session: 'fresh', state: 'pushed' });
  await writeFile(join(jobs.iterationDir('app', 'FM-1', 2), 'meta.json'), '{"ended_at":');
  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const fresh = payload.arms_fix_session[0]!;
  assert.deepEqual([fresh.arm, fresh.jobs, fresh.fix_round_usd, fresh.fix_round_complete], ['fresh', 1, 0.125, false]);
});

test('arms_fix_session (SF-316-2): a running job\'s current iteration without a meta.json counts as a fix round with an unknown cost', async () => {
  const env = await newEnv('stats-fix-session-missing');
  const jobs = new JobStore(env.state);
  // Iterations 1 and 2 published (fix round 0.5); iteration 3 running, no meta.json yet.
  await makeJob(jobs, 'app', 'RM-1', [{ ended: on('2026-11-06'), cost: 1 }, { ended: on('2026-11-06'), cost: 0.5 }], { fix_session: 'resume', iteration: 3 });
  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const resume = payload.arms_fix_session[1]!;
  assert.deepEqual([resume.arm, resume.jobs, resume.mean_iterations, resume.fix_round_usd, resume.fix_round_complete], ['resume', 1, 3, 0.25, false]);
});

test('arms_findings_checklist (SF-318-3): the jobs started in the period with a findings_checklist sha (with) or null (without), one without the field in neither; Codex fix verdicts, mean iterations and the Implementer\'s cost per delivered ticket', async () => {
  const env = await newEnv('stats-findings-checklist');
  const jobs = new JobStore(env.state);
  const sha = 'a'.repeat(64);
  // With: pushed in 2 iterations (Implementer 1 and 0.5, a Claude review of 0.25 not the Implementer's), a fix gate then a clean one; aborted with an unknown Implementer cost.
  await makeJob(jobs, 'app', 'WI-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-05'), cost: 0.5 }], { findings_checklist: sha, state: 'pushed' });
  await jobs.writeReview('app', 'WI-1', 1, review([], on('2026-11-05'), 0.25));
  await jobs.writeGate('app', 'WI-1', 1, gate([item('a', 'A.', 'blocker'), item('c', 'C.', 'nit')], on('2026-11-05')));
  await jobs.writeGate('app', 'WI-1', 2, gate([], on('2026-11-05')));
  await makeJob(jobs, 'app', 'WI-2', [{ ended: on('2026-11-05'), cost: null }], { findings_checklist: sha, state: 'aborted' });
  // Without: handed over in 3 iterations after two fix gates; still working.
  await makeJob(jobs, 'app', 'WO-1', Array.from({ length: 3 }, () => ({ ended: on('2026-11-06'), cost: 1 })), { findings_checklist: null, state: 'handed_over' });
  await jobs.writeGate('app', 'WO-1', 1, gate([item('d', 'D.', 'major')], on('2026-11-06')));
  await jobs.writeGate('app', 'WO-1', 2, gate([item('e', 'E.', 'major')], on('2026-11-06')));
  await makeJob(jobs, 'app', 'WO-2', [{ ended: on('2026-11-06'), cost: 2 }], { findings_checklist: null });
  // Left out: started before the period; no findings_checklist (a job.json written before SF-318-2).
  await makeJob(jobs, 'app', 'WI-0', [{ ended: on('2026-11-02'), cost: 7 }], { findings_checklist: sha, state: 'pushed', created_at: on('2026-10-20') });
  await makeJob(jobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }], { state: 'pushed' });
  await jobs.writeGate('app', 'OLD-1', 1, gate([item('f', 'F.', 'blocker')], on('2026-11-05')));

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.arms_findings_checklist, [
    {
      arm: 'with', jobs: 2, delivered: 1, aborted: 1, cost_usd: 1.75, cost_complete: false, usd_per_delivered: 1.75, median_iterations: 2, codex_findings: 1, codex_findings_per_job: 0.5,
      codex_fix_verdicts: 1, codex_fix_verdicts_per_job: 0.5, mean_iterations: 1.5, implementer_usd: 1.5, implementer_complete: false, implementer_usd_per_delivered: 1.5,
    },
    {
      arm: 'without', jobs: 2, delivered: 1, aborted: 0, cost_usd: 5, cost_complete: true, usd_per_delivered: 5, median_iterations: 3, codex_findings: 2, codex_findings_per_job: 1,
      codex_fix_verdicts: 2, codex_fix_verdicts_per_job: 1, mean_iterations: 2, implementer_usd: 5, implementer_complete: true, implementer_usd_per_delivered: 5,
    },
  ]);
  // The other arm tables are unchanged: no job here has claude_review or fix_session.
  assert.deepEqual([...payload.arms, ...payload.arms_fix_session].map((arm) => arm.jobs), [0, 0, 0, 0]);

  // No job with findings_checklist in the period: both rows, empty.
  const none = await newEnv('stats-findings-checklist-none');
  const oldJobs = new JobStore(none.state);
  await makeJob(oldJobs, 'app', 'OLD-1', [{ ended: on('2026-11-05'), cost: 10 }], { state: 'pushed' });
  const empty = await stats(none.state, oldJobs).compute({ days: 7, workspace: null });
  assert.deepEqual(empty.arms_findings_checklist.map((arm) => [
    arm.arm, arm.jobs, arm.codex_fix_verdicts, arm.codex_fix_verdicts_per_job, arm.mean_iterations, arm.implementer_usd, arm.implementer_complete, arm.implementer_usd_per_delivered,
  ]), [
    ['with', 0, 0, null, null, 0, true, null], ['without', 0, 0, null, null, 0, true, null],
  ]);
});

test('arms_findings_checklist (SF-318-3): a running job\'s current iteration without a meta.json leaves the Implementer\'s cost a lower bound', async () => {
  const env = await newEnv('stats-findings-checklist-running');
  const jobs = new JobStore(env.state);
  // Iteration 1 published at 1; iteration 2 running, no meta.json yet.
  await makeJob(jobs, 'app', 'WR-1', [{ ended: on('2026-11-06'), cost: 1 }], { findings_checklist: null, iteration: 2, state: 'handed_over' });
  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  const without = payload.arms_findings_checklist[1]!;
  assert.deepEqual([without.arm, without.jobs, without.implementer_usd, without.implementer_complete, without.implementer_usd_per_delivered], ['without', 1, 1, false, 1]);
});

test('simplify (SF-132): offered counts the period\'s simplification records with a suggestion; taken and skipped the period\'s simplify_chosen lines', async () => {
  const env = await newEnv('stats-simplify');
  const jobs = new JobStore(env.state);
  const offer = (path: string) => ({ path, what: 'W.', why: 'Y.', saves_lines: 3, ledger_ids: [] });
  const record = (ended: string, suggestions: ReturnType<typeof offer>[], dropped: ReturnType<typeof offer>[] = []) =>
    ({ reviewer: 'simplify', summary: 'S.', suggestions, dropped, cost_usd: 0.1, model: null, started_at: ended, ended_at: ended });
  for (const ticket of ['S-1', 'S-2', 'S-3', 'S-4', 'S-5']) {
    await makeJob(jobs, 'app', ticket, [{ ended: on('2026-11-05'), cost: 1 }]);
  }
  // Offered: S-1 and S-2; not: no suggestion (only a dropped one), a failed pass, one before the period.
  await jobs.writeSimplify('app', 'S-1', 1, record(on('2026-11-05'), [offer('a'), offer('b')]));
  await jobs.writeSimplify('app', 'S-2', 1, record(on('2026-11-06'), [offer('c')]));
  await jobs.writeSimplify('app', 'S-3', 1, record(on('2026-11-06'), [], [offer('d')]));
  await jobs.writeSimplify('app', 'S-4', 1, { reviewer: 'simplify', error: 'exit 1', started_at: on('2026-11-06'), ended_at: on('2026-11-06') });
  await jobs.writeSimplify('app', 'S-5', 1, record(on('2026-10-20'), [offer('e')]));
  await event(jobs, 'app', 'S-1', { ts: on('2026-11-05'), type: 'simplify_chosen', choice: 'simplify', suggestions: 2 });
  await event(jobs, 'app', 'S-2', { ts: on('2026-11-06'), type: 'simplify_chosen', choice: 'skip', suggestions: 1 });
  await event(jobs, 'app', 'S-5', { ts: on('2026-10-20'), type: 'simplify_chosen', choice: 'skip', suggestions: 1 });

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.simplify, { offered: 2, taken: 1, skipped: 1 });
  const month = await stats(env.state, jobs).compute({ days: 30, workspace: null });
  assert.deepEqual(month.simplify, { offered: 3, taken: 1, skipped: 2 });
});

const SKILL = { path: 'skills/review', sha256: 'a'.repeat(64), files: 1 };
const lastReview = (ended: string, cost: number | null) =>
  ({ reviewer: 'last_review', summary: 'L.', comments: [], dropped: 0, skill: SKILL, cost_usd: cost, model: 'm', started_at: ended, ended_at: ended });
const lastReviewFailed = (ended: string) => ({ reviewer: 'last_review', error: 'exit 1', timed_out: false, skill: null, started_at: ended, ended_at: ended });

test('LR7-1 last review (SF-309-7): its own role row with the cost and runs of each successful last-review.json, tokens null whatever the events hold; the day, the workspace and the job hold its cost; never the Claude review\'s row or stage; a failed one adds no cost, a malformed one is unreadable', async () => {
  const env = await newEnv('stats-last-review');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'L-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-06'), cost: 0.5 }]);
  await jobs.writeReview('app', 'L-1', 1, review([], on('2026-11-05'), 0.25));
  await jobs.writeLastReview('app', 'L-1', 1, lastReviewFailed(on('2026-11-05', '13:00')));
  await jobs.writeLastReview('app', 'L-1', 2, lastReview(on('2026-11-06', '13:00'), 0.05));
  // A job without a last review: its row as before.
  await makeJob(jobs, 'app', 'L-2', [{ ended: on('2026-11-06'), cost: 2 }]);
  // A malformed record: no ended_at.
  await makeJob(jobs, 'app', 'L-3', [{ ended: on('2026-11-06'), cost: 3 }]);
  await writeFile(join(jobs.iterationDir('app', 'L-3', 1), 'last-review.json'), '{"reviewer":"last_review","cost_usd":7}');
  // Result messages of the last review on the events add no tokens to any row.
  await event(jobs, 'app', 'L-1', { ts: on('2026-11-06'), type: 'review_message', reviewer: 'last_review', message: result(100, 10) });

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(role(payload, 'last_review'), { role: 'last_review', cost_usd: 0.05, complete: true, tokens: null, runs: 1 });
  assert.deepEqual(role(payload, 'claude_review'), { role: 'claude_review', cost_usd: 0.25, complete: true, tokens: { input: 0, output: 0 }, runs: 1 });
  assert.equal(stage(payload, 'claude_review').cost_usd, 0.25);
  assert.equal(payload.stages.some((row) => (row.stage as string) === 'last_review'), false);
  assert.deepEqual(dayRow(payload, '2026-11-06').cost, { implementer: 5.5, claude_review: 0, simplify: 0, last_review: 0.05, task_check: 0, digest: 0, explanation: 0, watcher: 0 });
  assert.equal(dayRow(payload, '2026-11-05').cost.last_review, 0);
  assert.equal(payload.by_workspace[0]!.cost.last_review, 0.05);
  assert.equal(payload.by_workspace[0]!.total_usd, 1 + 0.5 + 0.25 + 0.05 + 2 + 3);
  assert.equal(payload.totals.cost_usd, 1 + 0.5 + 0.25 + 0.05 + 2 + 3);
  assert.deepEqual(payload.jobs.map((row) => [row.ticket, row.cost_usd, row.cost_complete]).sort(), [['L-1', 1 + 0.5 + 0.25 + 0.05, true], ['L-2', 2, true], ['L-3', 3, false]]);
  assert.equal(payload.notes.unreadable, 1);

  // An unknown cost: a run, the row incomplete.
  await jobs.writeLastReview('app', 'L-2', 1, lastReview(on('2026-11-06', '15:00'), null));
  const unknown = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(role(unknown, 'last_review'), { role: 'last_review', cost_usd: 0.05, complete: false, tokens: null, runs: 2 });
});

test('the sessions beside the rounds: an MR text\'s turn, an own step and a failed review count for their job, on the day each ended and in their roles; one without a cost or an end leaves the job incomplete, and a new turn alone is in the next computation', async () => {
  const env = await newEnv('stats-sessions');
  const jobs = new JobStore(env.state);
  const attempt = (started: string): string => `${started.replace(/[-:.]/g, '')}-0a1b2c3d`;
  // An attempt's result, one minute long unless its seconds are given.
  const attemptOf = (step: string, started: string, cost: number | null, extra: Record<string, unknown>, seconds: number | null = 60) => ({
    schema_version: 1, step, attempt: attempt(started), iteration: 1, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { seconds, cost_usd: cost, tokens: null, model: null, model_version: null, effort: null, role: 'only' }, ...extra,
  });
  const turn = (started: string, cost: number | null, seconds?: number | null): Promise<void> => writeFile(join(jobs.dir('app', 'X-1'), `implementer.result-${attempt(started)}.json`), JSON.stringify(attemptOf('implementer', started, cost, {
    implementer: { kind: 'mr_text', outcome: 'done', disposition: 'completed', provider_limit: null, source_result: null, stopped_at: null },
  }, seconds)));
  const step = (stem: string, name: string, started: string, cost: number | null, extra: Record<string, unknown>): Promise<void> =>
    writeFile(join(jobs.iterationDir('app', 'X-1', 1), `${stem}.result-${attempt(started)}.json`), JSON.stringify(attemptOf(name, started, cost, extra)));
  await makeJob(jobs, 'app', 'X-1', [{ ended: on('2026-11-03'), cost: 1 }], { findings_checklist: null, mr_attempts: 1, state: 'pushed' });
  await step('review', 'claude_review', on('2026-11-03', '13:00'), 0.5, { status: 'fail' });
  // Each ends on the next local day.
  await step('skill', 'skill', on('2026-11-03', '23:59'), 0.25, { step_id: 'my-step' });
  await turn(on('2026-11-04', '23:59'), 0.125);

  let clock = NOW.getTime();
  const page = stats(env.state, jobs, { now: () => new Date(clock) });
  const next = (): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return page.compute({ days: 7, workspace: null });
  };
  const costOf = (payload: StatsPayload) => payload.jobs.map((row) => [row.ticket, row.cost_usd, row.cost_complete]);
  const first = await next();
  assert.deepEqual(costOf(first), [['X-1', 1.875, true]]);
  const none = { implementer: 0, claude_review: 0, simplify: 0, last_review: 0, task_check: 0, digest: 0, explanation: 0, watcher: 0 };
  assert.deepEqual(['2026-11-03', '2026-11-04', '2026-11-05'].map((day) => dayRow(first, day).cost), [
    { ...none, implementer: 1, claude_review: 0.5 }, { ...none, last_review: 0.25 }, { ...none, implementer: 0.125 },
  ]);
  assert.deepEqual(['implementer', 'claude_review', 'last_review'].map((name) => [role(first, name).cost_usd, role(first, name).complete, role(first, name).runs]), [[1.125, true, 2], [0.5, true, 1], [0.25, true, 1]]);
  // The Implementer's cost has an entry more than the job has iterations, and is complete.
  assert.deepEqual([first.arms_findings_checklist[1]!.implementer_usd, first.arms_findings_checklist[1]!.implementer_complete], [1.125, true]);

  // A new turn of the Implementer alone, in a folder kept until now: nothing the summary's signature reads has changed.
  const settled = new Date(Date.now() - 60_000);
  await Promise.all([jobs.dir('app', 'X-1'), jobs.iterationDir('app', 'X-1', 1)].map((path) => utimes(path, settled, settled)));
  assert.deepEqual(costOf(await next()), [['X-1', 1.875, true]]);
  const reads = page.jobReads;
  await turn(on('2026-11-06', '10:00'), 2);
  const second = await next();
  assert.deepEqual(costOf(second), [['X-1', 3.875, true]]);
  assert.equal(dayRow(second, '2026-11-06').cost.implementer, 2);
  assert.equal(page.jobReads, reads);

  // An interrupted turn has neither a cost nor an end: the job is incomplete, its role is not.
  await turn(on('2026-11-06', '11:00'), null, null);
  const third = await next();
  assert.deepEqual(costOf(third), [['X-1', 3.875, false]]);
  assert.deepEqual([role(third, 'implementer').cost_usd, role(third, 'implementer').complete, role(third, 'implementer').runs], [3.125, true, 3]);
});

test('LR7-2 last review (SF-309-7): three failed last reviews in a row give the stage warning; a success after them clears it', async () => {
  const env = await newEnv('stats-last-review-failing');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'L-1', [{ ended: on('2026-11-05'), cost: 1 }, { ended: on('2026-11-06'), cost: 1 }, { ended: on('2026-11-06'), cost: 1 }]);
  await jobs.writeLastReview('app', 'L-1', 1, lastReviewFailed(on('2026-11-05', '14:00')));
  await jobs.writeLastReview('app', 'L-1', 2, lastReviewFailed(on('2026-11-06', '10:00')));
  await jobs.writeLastReview('app', 'L-1', 3, lastReviewFailed(on('2026-11-06', '14:02')));

  const payload = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(payload.warnings.filter((warning) => warning.kind === 'stage_failing'), [{
    kind: 'stage_failing', text: 'The last review failed 3 times in a row, last on L-1 on 2026-11-06 at 14:02.', at: on('2026-11-06', '14:02'),
    target: { kind: 'job', workspace: 'app', ticket: 'L-1', archived: false },
  }]);
  // Failed runs add no cost.
  assert.deepEqual(role(payload, 'last_review'), { role: 'last_review', cost_usd: 0, complete: true, tokens: null, runs: 0 });

  await makeJob(jobs, 'app', 'L-2', [{ ended: on('2026-11-06'), cost: 1 }]);
  await jobs.writeLastReview('app', 'L-2', 1, lastReview(on('2026-11-06', '15:00'), 0.05));
  const after = await stats(env.state, jobs).compute({ days: 7, workspace: null });
  assert.deepEqual(after.warnings.filter((warning) => warning.kind === 'stage_failing'), []);
});

// ---------- The saved event sums of archived jobs (SF-354) ----------

const WEEK = { days: 7, workspace: null } as const;

// The position of every FileHandle.read, counted on the handles' prototype as
// test/pause-restart.test.ts mocks their write; before is called ahead of each read.
async function readSpy(probePath: string, before: () => void = () => undefined): Promise<{ positions: number[]; restore: () => void }> {
  const probe = await open(probePath);
  const handles = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  const read = handles.read;
  const positions: number[] = [];
  const spy = mock.method(handles, 'read', function (this: unknown, ...args: unknown[]) {
    positions.push(args[3] as number);
    before();
    return read.apply(this, args);
  });
  return { positions, restore: () => spy.mock.restore() };
}

// A finished job, archived, whose log holds all five sums: tokens, reviewer runs, the first ready
// line, a ledger stop and a simplification choice; with partial, a last line without a newline
// (never counted). Its archived directory's name.
async function archivedJob(jobs: JobStore, ticket: string, partial: boolean, extra: Partial<Job> = {}): Promise<string> {
  await makeJob(jobs, 'app', ticket, [{ ended: on('2026-11-05'), cost: 1 }], { state: 'pushed', updated_at: on('2026-11-06'), ...extra });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '10:00'), message: result(100, 10) });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '10:00'), type: 'review_message', reviewer: 'claude', message: result(50, 5) });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '10:30'), type: 'review', reviewer: 'claude' });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '10:40'), type: 'review_failed', reviewer: 'codex' });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '11:00'), state: { from: 'awaiting_review', to: 'ready_for_human_review' } });
  await event(jobs, 'app', ticket, { ts: on('2026-11-05', '12:00'), state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'review_churn', message: 'Churn.' } } });
  await event(jobs, 'app', ticket, { ts: on('2026-11-06'), type: 'simplify_chosen', choice: 'skip' });
  if (partial) {
    await appendFile(jobs.eventsPath('app', ticket), JSON.stringify({ ts: on('2026-11-06'), iteration: 1, message: result(9000, 9000) }));
  }
  return jobs.archive('app', ticket);
}

// The saved record's log fields of a log as it is now.
async function logFields(path: string): Promise<{ ino: number; size: number; mtime_ms: number }> {
  const info = await stat(path);
  return { ino: info.ino, size: info.size, mtime_ms: info.mtimeMs };
}

test('archived event sums (SF-354): the first computation reads the log and saves its five sums (mode 0600, no partial last line); a fresh Stats reads no log byte and gives the same payload from the record', async () => {
  const env = await newEnv('stats-archived-hit');
  const jobs = new JobStore(env.state);
  const name = await archivedJob(jobs, 'C-1', true);
  const log = jobs.eventsPath('app', name);
  const saved = join(jobs.dir('app', name), EVENT_SUMS_FILE);
  const spy = await readSpy(log);
  try {
    const first = await stats(env.state, jobs).compute(WEEK);
    assert.deepEqual(spy.positions, [0]);
    assert.deepEqual(role(first, 'implementer').tokens, { input: 100, output: 10 });
    assert.equal(first.jobs.find((row) => row.ticket === 'C-1')!.time_to_ready_s, 7200);
    assert.equal((await stat(saved)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), {
      version: 3, zone: 'Europe/Sofia', log: await logFields(log),
      sums: {
        tokens: [['implementer\n2026-11-05', { input: 100, output: 10 }], ['claude_review\n2026-11-05', { input: 50, output: 5 }]],
        runs: [{ ts: on('2026-11-05', '10:30'), reviewer: 'claude', failed: false }, { ts: on('2026-11-05', '10:40'), reviewer: 'codex', failed: true }],
        ready: on('2026-11-05', '11:00'),
        pushed: null,
        completed: null,
        stops: [{ ts: on('2026-11-05', '12:00'), code: 'review_churn' }],
        chosen: [{ ts: on('2026-11-06'), choice: 'skip' }],
      },
    });

    // A restart: a fresh Stats on the same state.
    spy.positions.length = 0;
    const again = await stats(env.state, jobs).compute(WEEK);
    assert.deepEqual(spy.positions, []);
    assert.deepEqual(again, first);

    // The numbers come from the record: a record of other sums for the same log gives those.
    const other: EventSums = { tokens: new Map([['implementer\n2026-11-05', { input: 7, output: 1 }]]), runs: [], ready: null, stops: [], chosen: [] };
    await writeEventSums(log, await stat(log), other);
    const forged = await stats(env.state, jobs).compute(WEEK);
    assert.deepEqual(spy.positions, []);
    assert.deepEqual(role(forged, 'implementer').tokens, { input: 7, output: 1 });
    assert.equal(forged.jobs.find((row) => row.ticket === 'C-1')!.time_to_ready_s, null);
  } finally {
    spy.restore();
  }
});

test('archived event sums (SF-354): an append, a same-size rewrite with another mtime and a replacement with the same size and mtime are each read from byte zero, in one Stats too, and saved again', async () => {
  const env = await newEnv('stats-archived-changes');
  const jobs = new JobStore(env.state);
  const name = await archivedJob(jobs, 'C-2', false);
  const log = jobs.eventsPath('app', name);
  const saved = join(jobs.dir('app', name), EVENT_SUMS_FILE);
  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const next = async (): Promise<StatsPayload> => {
    clock += STATS_CACHE_MS + 1;
    return counter.compute(WEEK);
  };
  const savedLog = async (): Promise<unknown> => (JSON.parse(await readFile(saved, 'utf8')) as { log: unknown }).log;
  const spy = await readSpy(log);
  try {
    assert.deepEqual(role(await counter.compute(WEEK), 'implementer').tokens, { input: 100, output: 10 });
    assert.deepEqual(spy.positions, [0]);

    // Appended: another size.
    await event(jobs, 'app', name, { ts: on('2026-11-06'), message: result(1, 1) });
    spy.positions.length = 0;
    assert.deepEqual(role(await next(), 'implementer').tokens, { input: 101, output: 11 });
    assert.deepEqual(spy.positions, [0]);
    assert.deepEqual(await savedLog(), await logFields(log));

    // Rewritten in place with the same size: the same inode, another mtime.
    const before = await stat(log);
    const fixed = new Date('2026-11-06T08:00:00.000Z');
    await writeFile(log, (await readFile(log, 'utf8')).replace('"input_tokens":100', '"input_tokens":200'));
    await utimes(log, fixed, fixed);
    const rewritten = await stat(log);
    assert.deepEqual([rewritten.ino, rewritten.size], [before.ino, before.size]);
    assert.notEqual(rewritten.mtimeMs, before.mtimeMs);
    spy.positions.length = 0;
    assert.deepEqual(role(await next(), 'implementer').tokens, { input: 201, output: 11 });
    assert.deepEqual(spy.positions, [0]);
    assert.deepEqual(await savedLog(), await logFields(log));

    // Replaced by another file of the same size and mtime: only the inode differs.
    const replacement = `${log}.new`;
    await writeFile(replacement, (await readFile(log, 'utf8')).replace('"input_tokens":200', '"input_tokens":300'));
    await utimes(replacement, fixed, fixed);
    await rename(replacement, log);
    const replaced = await stat(log);
    assert.deepEqual([replaced.size, replaced.mtimeMs], [rewritten.size, rewritten.mtimeMs]);
    assert.notEqual(replaced.ino, rewritten.ino);
    spy.positions.length = 0;
    assert.deepEqual(role(await next(), 'implementer').tokens, { input: 301, output: 11 });
    assert.deepEqual(spy.positions, [0]);
    assert.deepEqual(await savedLog(), await logFields(log));

    // And a restart now uses the record.
    spy.positions.length = 0;
    assert.deepEqual(role(await stats(env.state, jobs).compute(WEEK), 'implementer').tokens, { input: 301, output: 11 });
    assert.deepEqual(spy.positions, []);
  } finally {
    spy.restore();
  }
});

test('archived event sums (SF-354): a record of another version or zone, bad JSON or bad nested data is a miss, read from the log and replaced; an unwritable record leaves the computed numbers and the notes as they are', async () => {
  const env = await newEnv('stats-archived-bad');
  const jobs = new JobStore(env.state);
  const name = await archivedJob(jobs, 'C-3', true);
  const log = jobs.eventsPath('app', name);
  const saved = join(jobs.dir('app', name), EVENT_SUMS_FILE);
  const first = await stats(env.state, jobs).compute(WEEK);
  const good = await readFile(saved, 'utf8');
  type Stored = { version: number; zone: string; log: Record<string, number>; sums: Record<string, unknown> };
  // The good record with tokens that a record taken would show.
  const record = (): Stored => {
    const parsed = JSON.parse(good) as Stored;
    parsed.sums.tokens = [['implementer\n2026-11-05', { input: 999, output: 999 }]];
    return parsed;
  };
  const withSums = (change: (sums: Record<string, unknown>) => void): string => {
    const parsed = record();
    change(parsed.sums);
    return JSON.stringify(parsed);
  };
  const addTokens = (pair: unknown[]): string => withSums((sums) => void (sums.tokens as unknown[]).push(pair));
  const bad: Record<string, string> = {
    'another version': JSON.stringify({ ...record(), version: 4 }),
    'the version before the first push was kept': JSON.stringify({ ...record(), version: 1 }),
    'the version before the completion was kept': JSON.stringify({ ...record(), version: 2 }),
    'no completion': withSums((sums) => void delete sums.completed),
    'a malformed completion': withSums((sums) => void (sums.completed = 'yesterday')),
    'a malformed first push': withSums((sums) => void (sums.pushed = 'yesterday')),
    'another zone': JSON.stringify({ ...record(), zone: 'UTC' }),
    'another inode': JSON.stringify({ ...record(), log: { ...record().log, ino: record().log.ino! + 1 } }),
    'bad JSON': '{ broken',
    'not an object': '[]',
    'no sums': JSON.stringify({ ...record(), sums: undefined }),
    'a fourth token role': addTokens(['last_review\n2026-11-05', { input: 1, output: 1 }]),
    'a bad day key': addTokens(['claude_review\n5 Nov', { input: 1, output: 1 }]),
    'a day key of month 99': addTokens(['implementer\n2026-99-99', { input: 1, output: 1 }]),
    'a day key of month 00': addTokens(['implementer\n2026-00-10', { input: 1, output: 1 }]),
    'a day key of 30 February': addTokens(['implementer\n2026-02-30', { input: 1, output: 1 }]),
    'a day key of day 00': addTokens(['implementer\n2026-11-00', { input: 1, output: 1 }]),
    'a key twice': addTokens(['implementer\n2026-11-05', { input: 1, output: 1 }]),
    'a count not a number': addTokens(['simplify\n2026-11-05', { input: '1', output: 1 }]),
    'a count null': addTokens(['simplify\n2026-11-05', { input: 1, output: null }]),
    'a token pair of three': addTokens(['simplify\n2026-11-05', { input: 1, output: 1 }, 1]),
    'a run time that does not parse': withSums((sums) => void (sums.runs = [{ ts: 'later', reviewer: 'claude', failed: false }])),
    'a run without failed': withSums((sums) => void (sums.runs = [{ ts: on('2026-11-05'), reviewer: 'claude' }])),
    'runs not a list': withSums((sums) => void (sums.runs = {})),
    'a ready time that does not parse': withSums((sums) => void (sums.ready = 'soon')),
    'a stop of another code': withSums((sums) => void (sums.stops = [{ ts: on('2026-11-05'), code: 'escalated' }])),
    'a choice not known': withSums((sums) => void (sums.chosen = [{ ts: on('2026-11-05'), choice: 'maybe' }])),
  };
  const spy = await readSpy(log);
  try {
    for (const [what, text] of Object.entries(bad)) {
      await writeFile(saved, text);
      spy.positions.length = 0;
      const payload = await stats(env.state, jobs).compute(WEEK);
      assert.deepEqual(spy.positions, [0], what);
      assert.deepEqual(payload, first, what);
      assert.equal(await readFile(saved, 'utf8'), good, what);
    }

    // A directory where the record goes: never read, never written; the numbers and notes stand, and each computation reads the log.
    await rm(saved);
    await mkdir(saved);
    for (let round = 0; round < 2; round += 1) {
      spy.positions.length = 0;
      assert.deepEqual(await stats(env.state, jobs).compute(WEEK), first);
      assert.deepEqual(spy.positions, [0]);
    }
    assert.ok((await stat(saved)).isDirectory());
    assert.deepEqual((await readdir(jobs.dir('app', name))).filter((file) => file.endsWith('.tmp')), []);
  } finally {
    spy.restore();
  }
});

test('archived event sums: the completion of an archived run is saved and read back; a version 2 record is rebuilt from the log; one that cannot be saved leaves the scanned time', async () => {
  const env = await newEnv('stats-archived-completed');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'C-4', [], { state: 'completed', updated_at: on('2026-11-06') });
  await event(jobs, 'app', 'C-4', completedMark(on('2026-11-05', '15:00')));
  const name = await jobs.archive('app', 'C-4');
  const log = jobs.eventsPath('app', name);
  const saved = join(jobs.dir('app', name), EVENT_SUMS_FILE);
  const spy = await readSpy(log);
  const read = async (): Promise<[unknown, number]> => {
    spy.positions.length = 0;
    const payload = await stats(env.state, jobs).compute(WEEK);
    return [payload.jobs[0]!.completed_at, spy.positions.length];
  };
  try {
    assert.deepEqual([await read(), await read()], [[on('2026-11-05', '15:00'), 1], [on('2026-11-05', '15:00'), 0]]);
    const good = await readFile(saved, 'utf8');
    const { sums: { completed: _none, ...sums }, ...record } = JSON.parse(good) as { sums: Record<string, unknown> };
    await writeFile(saved, JSON.stringify({ ...record, version: 2, sums }));
    assert.deepEqual([await read(), await readFile(saved, 'utf8')], [[on('2026-11-05', '15:00'), 1], good]);
    await rm(saved);
    await mkdir(saved);
    assert.deepEqual([await read(), await read()], [[on('2026-11-05', '15:00'), 1], [on('2026-11-05', '15:00'), 1]]);
  } finally {
    spy.restore();
  }
});

test('archived event sums (SF-354): no saved record for an old finished job outside the window, a missing log or one above the cap; a log that changes while it is read is not saved', async () => {
  const env = await newEnv('stats-archived-limits');
  const jobs = new JobStore(env.state);
  const forged: EventSums = { tokens: new Map([['implementer\n2026-11-05', { input: 777, output: 7 }]]), runs: [], ready: null, stops: [], chosen: [] };
  const forge = async (log: string): Promise<void> => {
    await writeEventSums(log, await stat(log), forged);
  };
  // Last updated before the period and its 30 days.
  const old = await archivedJob(jobs, 'O-1', false, { updated_at: on('2026-09-01'), created_at: on('2026-09-01') });
  await forge(jobs.eventsPath('app', old));
  // No events.jsonl: a record for the file it had.
  const missing = await archivedJob(jobs, 'O-2', false);
  await forge(jobs.eventsPath('app', missing));
  await rm(jobs.eventsPath('app', missing));
  // Above the cap (sparse).
  const large = await archivedJob(jobs, 'O-3', false);
  await truncate(jobs.eventsPath('app', large), STATS_MAX_EVENTS_BYTES + 1);
  await forge(jobs.eventsPath('app', large));
  const spy = await readSpy(jobs.eventsPath('app', large));
  try {
    const payload = await stats(env.state, jobs).compute(WEEK);
    assert.deepEqual(spy.positions, []);
    assert.deepEqual(role(payload, 'implementer').tokens, { input: 0, output: 0 });
    assert.deepEqual(payload.notes, { truncated: 0, unreadable: 0, events_skipped: 1, digest_excluded: false });
  } finally {
    spy.restore();
  }

  // A line appended while the log is read: the sums of what was read count, no record is saved; the next computation saves one.
  const env2 = await newEnv('stats-archived-moving');
  const jobs2 = new JobStore(env2.state);
  const moving = await archivedJob(jobs2, 'M-1', false);
  const log = jobs2.eventsPath('app', moving);
  const saved = join(jobs2.dir('app', moving), EVENT_SUMS_FILE);
  let appended = false;
  const appending = await readSpy(log, () => {
    if (!appended) {
      appended = true;
      appendFileSync(log, `${JSON.stringify({ ts: on('2026-11-06'), iteration: 1, message: result(1, 1) })}\n`);
    }
  });
  try {
    assert.deepEqual(role(await stats(env2.state, jobs2).compute(WEEK), 'implementer').tokens, { input: 100, output: 10 });
  } finally {
    appending.restore();
  }
  await assert.rejects(stat(saved), { code: 'ENOENT' });
  assert.deepEqual(role(await stats(env2.state, jobs2).compute(WEEK), 'implementer').tokens, { input: 101, output: 11 });
  assert.deepEqual((JSON.parse(await readFile(saved, 'utf8')) as { log: unknown }).log, await logFields(log));
});

test('archived event sums (SF-354): a current job, finished or not, keeps the incremental reads and gets no saved record', async () => {
  const env = await newEnv('stats-current-events');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'F-1', [], { state: 'pushed' });
  await makeJob(jobs, 'app', 'W-1', [], { state: 'working' });
  for (const ticket of ['F-1', 'W-1']) {
    await event(jobs, 'app', ticket, { ts: on('2026-11-05'), message: result(10, 1) });
  }
  let clock = NOW.getTime();
  const counter = stats(env.state, jobs, { now: () => new Date(clock) });
  const spy = await readSpy(jobs.eventsPath('app', 'F-1'));
  try {
    assert.deepEqual(role(await counter.compute(WEEK), 'implementer').tokens, { input: 20, output: 2 });
    assert.deepEqual(spy.positions, [0, 0]);
    const sizes = await Promise.all(['F-1', 'W-1'].map(async (ticket) => (await stat(jobs.eventsPath('app', ticket))).size));
    for (const ticket of ['F-1', 'W-1']) {
      await event(jobs, 'app', ticket, { ts: on('2026-11-06'), message: result(1, 1) });
    }
    spy.positions.length = 0;
    clock += STATS_CACHE_MS + 1;
    assert.deepEqual(role(await counter.compute(WEEK), 'implementer').tokens, { input: 22, output: 4 });
    assert.deepEqual(spy.positions, sizes);
  } finally {
    spy.restore();
  }
  for (const ticket of ['F-1', 'W-1']) {
    await assert.rejects(stat(join(jobs.dir('app', ticket), EVENT_SUMS_FILE)), { code: 'ENOENT' });
  }
});
