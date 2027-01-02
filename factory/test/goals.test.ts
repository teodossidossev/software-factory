// The Goals page's numbers (src/goals.ts, src/goals-records.ts) over temporary state directories in
// Europe/Sofia with a fixed now (Thursday 2026-11-12, the week of Monday 2026-11-09): the Tasks by
// the week of their first landing (a Sunday-night and a Monday-morning landing), the per-point
// ratios with their points, coverage, partial sums, unknown measurements and unpointed Tasks, the
// first write and first ready, archived runs of a Task through its landing with the landing job's
// frozen points, duplicate landing marks, the facts of a job after the landing left out, the classic
// records beside their attempt sidecars (an undated or unreadable classic record and an unreadable
// sidecar kept as unknown), results and checks directories that cannot be listed, all-zero and missing usage, Claude tokens per turn and attempt, the Task checks of the
// ticket through its landing, the Task checks' and last reviews' attempts with their sidecars' tokens
// and USD (a classic copy's USD for a unique match, none for an ambiguous one, a measured zero), the user's actions (Say and Settle from user_action events, a legacy
// job's decisions and ledger settlements, a legacy job's counts partial and so a job's with an
// action not recorded or a malformed event-log line, Accepts once, quick fixes, and who sent them),
// confirmed merges without a landing time,
// unreadable records and the workspace filter; the last week up to the same local time, also across a
// change of the clock; the findings of human MR reviews and the linked bugs
// per week (first-run attribution and ties, workspace isolation, roots once per merge request,
// every missing or invalid record, malformed link files, the window's ends, late links, maturity,
// the scan limit); the facts an archived job keeps on disk (src/goals-facts.ts) over new starts: when
// they are used, when the job is read again and when nothing is saved; and the user_action events
// themselves: their helper (its gap file) and the runner's Say, Resume with a message and Settle.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { acceptsOf, claudeTokensOf, Goals, type GoalsPayload, type GoalsTicket, mondayOf, userActionsOf } from '../src/goals.js';
import { GOALS_FACTS_FILE } from '../src/goals-facts.js';
import { type EventRecord, type GateTokens, type Job, JobStore } from '../src/jobs.js';
import { firstLanding, readLandings } from '../src/landings.js';
import { FINDINGS_FILE, type FindingsRecord, writeFindings } from '../src/mr-findings.js';
import type { LedgerEntry } from '../src/ledger.js';
import type { ReviewResult, ResultStep } from '../src/review-results.js';
import { writeResult } from '../src/review-result-store.js';
import { EVENT_SUMS_FILE } from '../src/stats-event-cache.js';
import { Stats, STATS_CACHE_MS, STATS_MAX_EVENTS_BYTES } from '../src/stats.js';
import { TicketHistory } from '../src/ticket-history.js';
import { recordSay, recordSettle, USER_ACTION_GAP_FILE, userActionGapLine, userActionUnmarkedLine } from '../src/user-actions.js';
import { call, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, turnsStarted, waitFor, wholeFlow } from './support/harness.js';
import { LONG } from './support/pause.js';

wholeFlow();

process.env.TZ = 'Europe/Sofia';
const NOW = new Date('2026-11-12T10:00:00.000Z');
// A time of a local day (Sofia is UTC+2 in November).
const on = (day: string, time = '12:00'): string => new Date(`${day}T${time}:00+02:00`).toISOString();
const NO_TOKENS: GateTokens = { input: 0, cached_input: 0, output: 0 };

function job(workspace: string, ticket: string, extra: Partial<Job> = {}): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: on('2026-11-02', '09:00'), updated_at: on('2026-11-06'), mr: null, ...extra,
  } as Job;
}

// A job directory of its own name (an archived one: <ticket>.<stamp>) with one iteration per cost.
async function makeJob(jobs: JobStore, workspace: string, name: string, record: Job, costs: Array<number | null> = []): Promise<void> {
  const dir = join(jobs.root, workspace, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'job.json'), JSON.stringify({ ...record, iteration: costs.length }));
  for (const [index, cost] of costs.entries()) {
    await jobs.writeIteration(workspace, name, {
      report: 'Report.', patch: Buffer.from(''),
      meta: { iteration: index + 1, started_at: record.created_at, ended_at: record.created_at, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: cost, cost_usd_total: null, duration_ms: null },
    });
  }
}

const event = (jobs: JobStore, workspace: string, name: string, ts: string, record: Record<string, unknown>, iteration = 1): Promise<void> =>
  jobs.appendEvent(workspace, name, { ts, iteration, ...record } as EventRecord);
const state = (to: string): Record<string, unknown> => ({ state: { from: 'awaiting_review', to } });
const merged = { type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://x/7', mr_state: 'merged' };
const onTarget = { type: 'merged_on_target', commit: null, target: 'main', how: 'base' };
const result = (input: number, output: number): Record<string, unknown> => ({ message: { type: 'result', usage: { input_tokens: input, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: output } } });

async function history(state: string, workspace: string, ticket: string, rows: Array<[string, string]>): Promise<void> {
  const path = new TicketHistory(state).path(workspace, ticket);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, rows.map(([kind, ts]) => JSON.stringify({ ts, kind, by: 'you', sha256: 'a'.repeat(64) })).join('\n') + '\n');
}

// An attempt sidecar beside classic, started at startedAt.
function sidecar(classic: string, step: ResultStep, iteration: number | null, startedAt: string, metrics: { cost?: number | null; tokens?: GateTokens | null; codex?: GateTokens | null }): Promise<string> {
  const base = { seconds: null, model: null, model_version: null, effort: null };
  return writeResult(classic, startedAt, (attempt): ReviewResult => ({
    schema_version: 1, step, attempt, iteration, status: 'pass', reason: null, classic_reason: null, reused_from: null, findings: [], omissions: [], evidence: [],
    metrics: { ...base, cost_usd: metrics.cost ?? null, tokens: metrics.tokens ?? null, role: 'only', ...(metrics.codex === undefined ? {} : { codex: { ...base, cost_usd: null, tokens: metrics.codex, role: 'supplemental' } }) },
  }));
}

function entry(id: string, reviewer: string, settled: LedgerEntry['settled']): LedgerEntry {
  return { id, iteration: 1, reviewer, severity: 'major', path: 'a.ts', problem: 'P.', expected: 'E.', status: settled === null ? 'open' : 'accepted_risk', response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled };
}

const ticketOf = (payload: GoalsPayload, key: string): GoalsTicket => payload.weeks.flatMap((week) => week.tickets).find((ticket) => `${ticket.workspace}/${ticket.ticket}` === key)!;

test('mondayOf: a Sunday night belongs to its week, the next Monday just after midnight to the next; local time', () => {
  assert.equal(mondayOf(on('2026-11-08', '23:30')), '2026-11-02');
  assert.equal(mondayOf(on('2026-11-09', '00:10')), '2026-11-09');
  // 22:30 UTC on Sunday is already Monday in Sofia.
  assert.equal(mondayOf('2026-11-08T22:30:00.000Z'), '2026-11-09');
});

test('local_date: the local day of generated_at, just before and just after midnight; an answer is kept ten seconds, also across midnight', async () => {
  const env = await newEnv('goals-local-date');
  let clock = Date.parse(on('2026-11-08', '23:59')) + 55_000;
  const goals = new Goals(env.state, new JobStore(env.state), { now: () => new Date(clock) });
  const read = async (): Promise<[string, string, string]> => {
    const payload = await goals.compute({ workspace: null });
    return [payload.generated_at, payload.local_date, payload.overview.weeks[0]!.week];
  };
  const sunday = ['2026-11-08T21:59:55.000Z', '2026-11-08', '2026-11-02'];
  assert.deepEqual(await read(), sunday);
  // 00:00:04 on Monday: still the answer of Sunday.
  clock += STATS_CACHE_MS - 1000;
  assert.deepEqual(await read(), sunday);
  clock += 1000;
  assert.deepEqual(await read(), ['2026-11-08T22:00:05.000Z', '2026-11-09', '2026-11-09']);
});

test('weeks: Tasks by the week of their first landing, per-point ratios over the Tasks with both, coverage, unpointed and unknown; undated merges; the workspace filter', async () => {
  const env = await newEnv('goals-weeks');
  const jobs = new JobStore(env.state);
  // A-1: two points, written Monday 09:00, ready Tuesday 09:00, landed Sunday night.
  await history(env.state, 'app', 'A-1', [['created', on('2026-11-01', '08:00')], ['written', on('2026-11-02', '09:00')], ['edited', on('2026-11-02', '10:00')]]);
  await makeJob(jobs, 'app', 'A-1', job('app', 'A-1', { points: 2, created_at: on('2026-11-02', '11:00') }), [1.5, 0.5]);
  await event(jobs, 'app', 'A-1', on('2026-11-02', '12:00'), result(1000, 100));
  await event(jobs, 'app', 'A-1', on('2026-11-02', '18:00'), result(2000, 200), 2);
  await event(jobs, 'app', 'A-1', on('2026-11-03', '09:00'), state('ready_for_human_review'));
  await event(jobs, 'app', 'A-1', on('2026-11-04', '09:00'), state('handed_over'));
  await event(jobs, 'app', 'A-1', on('2026-11-08', '23:30'), onTarget);
  // A-2: three points, landed Monday just after midnight, never ready; no event log for its tokens.
  await history(env.state, 'app', 'A-2', [['written', on('2026-11-08', '12:00')]]);
  await makeJob(jobs, 'app', 'A-2', job('app', 'A-2', { points: 3, created_at: on('2026-11-08', '13:00') }), [3]);
  await event(jobs, 'app', 'A-2', on('2026-11-09', '00:10'), merged);
  // A-3: no points.
  await history(env.state, 'app', 'A-3', [['written', on('2026-11-04', '09:00')]]);
  await makeJob(jobs, 'app', 'A-3', job('app', 'A-3', { created_at: on('2026-11-04', '10:00') }), [4]);
  await event(jobs, 'app', 'A-3', on('2026-11-05', '10:00'), onTarget);
  // A-4: merged by job.json only; A-5: a landing mark without a time (a malformed line, one scan
  // omission); A-6: aborted, never landed.
  await makeJob(jobs, 'app', 'A-4', job('app', 'A-4', { mr: { host: 'github', number: 4, url: 'https://x/4', state: 'merged' } }), [1]);
  await makeJob(jobs, 'app', 'A-5', job('app', 'A-5'), [1]);
  await event(jobs, 'app', 'A-5', 'not a time', onTarget);
  await makeJob(jobs, 'app', 'A-6', job('app', 'A-6', { state: 'aborted' }), [1]);
  // A-7: a working job is not read, whatever its log says.
  await makeJob(jobs, 'app', 'A-7', job('app', 'A-7', { state: 'working', points: 1 }), [1]);
  await event(jobs, 'app', 'A-7', on('2026-11-10'), onTarget);
  // W-1 of another workspace, one point, landed Tuesday.
  await history(env.state, 'web', 'W-1', [['written', on('2026-11-09', '09:00')]]);
  await makeJob(jobs, 'web', 'W-1', job('web', 'W-1', { points: 1, created_at: on('2026-11-09', '10:00') }), [2]);
  await event(jobs, 'web', 'W-1', on('2026-11-10', '09:00'), merged);
  // A job.json that cannot be read: counted, the page still computes.
  await mkdir(join(jobs.root, 'app', 'BAD'), { recursive: true });
  await writeFile(join(jobs.root, 'app', 'BAD', 'job.json'), '{ nope');
  // A-3's Task checks directory is a symbolic link (to one with a record and its sidecar): nothing
  // read through it, counted once, its usage unknown.
  const elsewhere = join(env.state, 'elsewhere');
  await mkdir(elsewhere, { recursive: true });
  await writeFile(join(elsewhere, `${'e'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: on('2026-11-04'), cost_usd: 7 }));
  await sidecar(join(elsewhere, `${'e'.repeat(16)}.json`), 'task_check', null, on('2026-11-04'), { cost: 7 });
  await mkdir(join(env.state, 'checks', 'app'), { recursive: true });
  await symlink(elsewhere, join(env.state, 'checks', 'app', 'A-3'));

  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const all = await goals.compute({ workspace: null });
  assert.deepEqual(all.workspaces, ['app', 'web']);
  assert.deepEqual(all.weeks.map((week) => [week.week, week.tickets.map((ticket) => ticket.ticket)]), [['2026-11-09', ['A-2', 'W-1']], ['2026-11-02', ['A-3', 'A-1']]]);
  assert.deepEqual(all.coverage, { completed: 4, pointed: 3, undated: [{ workspace: 'app', ticket: 'A-4' }, { workspace: 'app', ticket: 'A-5' }] });
  // BAD's job.json, A-3's checks directory and A-5's undated landing mark.
  assert.equal(all.notes.unreadable, 3);
  // The checks it hides stand as one attempt of unknown cost and Codex tokens.
  assert.deepEqual([ticketOf(all, 'app/A-3').claude_usd, ticketOf(all, 'app/A-3').codex_tokens], [{ value: 4, known: 1, unknown: 1 }, { value: null, known: 0, unknown: 1 }]);

  const a1 = ticketOf(all, 'app/A-1');
  assert.deepEqual([a1.points, a1.first_write, a1.first_start, a1.first_ready, a1.landed_at, a1.landing], [2, on('2026-11-02', '09:00'), on('2026-11-02', '11:00'), on('2026-11-03', '09:00'), on('2026-11-08', '23:30'), 'merged_on_target']);
  assert.deepEqual([a1.to_merge_s, a1.to_ready_s], [6 * 86400 + 14.5 * 3600, 86400]);
  assert.deepEqual(a1.claude_usd, { value: 2, known: 2, unknown: 0 });
  // One result for each of its two Implementer iterations: complete.
  assert.deepEqual(a1.claude_tokens, { value: 1000 + 10 + 5 + 100 + 2000 + 10 + 5 + 200, known: 2, unknown: 0 });
  const a2 = ticketOf(all, 'app/A-2');
  assert.deepEqual([a2.landing, a2.first_ready, a2.to_ready_s, a2.claude_tokens], ['merge_request', null, null, { value: null, known: 0, unknown: 1 }]);

  const [late, early] = all.weeks;
  // The week of 2026-11-02: A-1 (2 points) and A-3 (none).
  assert.deepEqual([early!.completed, early!.pointed, early!.points], [2, 1, 2]);
  assert.deepEqual(early!.claude_usd, { sum: 2, points: 2, tasks: 1, per_point: 1, covered: 0.5, partial: 0, unknown: 1, unpointed: 1 });
  assert.deepEqual(early!.to_merge, { sum: a1.to_merge_s, points: 2, tasks: 1, per_point: a1.to_merge_s! / 2, covered: 0.5, partial: 0, unknown: 0, unpointed: 1, estimated: 0 });  // The week of 2026-11-09: A-2 (3 points, $3) and W-1 (1 point, $2): $5 over 4 points; neither was ready.
  assert.deepEqual(late!.claude_usd, { sum: 5, points: 4, tasks: 2, per_point: 1.25, covered: 1, partial: 0, unknown: 0, unpointed: 0 });
  assert.deepEqual([late!.to_ready.tasks, late!.to_ready.unknown, late!.to_ready.per_point], [0, 2, null]);
  assert.deepEqual([late!.codex_tokens.tasks, late!.codex_tokens.per_point], [0, null]);

  // One workspace: every series and its coverage are of its Tasks only.
  const app = await goals.compute({ workspace: 'app' });
  assert.deepEqual([app.workspace, app.weeks.map((week) => week.week)], ['app', ['2026-11-09', '2026-11-02']]);
  assert.deepEqual(app.weeks[0]!.tickets.map((ticket) => ticket.ticket), ['A-2']);
  assert.deepEqual([app.weeks[0]!.claude_usd.per_point, app.weeks[0]!.claude_usd.points, app.weeks[0]!.claude_usd.covered], [1, 3, 1]);
  assert.deepEqual(app.coverage.completed, 3);
  const web = await goals.compute({ workspace: 'web' });
  assert.deepEqual([web.weeks.map((week) => week.week), web.coverage, web.notes.unreadable], [['2026-11-09'], { completed: 1, pointed: 1, undated: [] }, 0]);
  // No identifiers beyond workspace and ticket: no titles, branches or paths.
  assert.ok(!JSON.stringify(all).includes('A-1-x') && !JSON.stringify(all).includes(env.state));
});

test('the first write: the earliest recorded write before the first Start (a write by file included), else the earliest valid stored Task check start, estimated (never a sidecar\'s); neither, unknown; the estimated counts per interval and unpointed', async () => {
  const env = await newEnv('goals-first-write');
  const jobs = new JobStore(env.state);
  const ready = on('2026-11-09', '12:00');
  const landed = on('2026-11-10', '09:00');
  const landedJob = async (ticket: string, extra: Partial<Job>): Promise<void> => {
    await makeJob(jobs, 'app', ticket, job('app', ticket, { created_at: on('2026-11-09', '09:00'), ...extra }), [1]);
    await event(jobs, 'app', ticket, ready, state('ready_for_human_review'));
    await event(jobs, 'app', ticket, landed, onTarget);
  };
  const rows = async (ticket: string, lines: Array<{ ts: string; kind: string; by: string }>): Promise<void> => {
    const path = new TicketHistory(env.state).path('app', ticket);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, lines.map((line) => JSON.stringify({ ...line, sha256: 'b'.repeat(64) })).join('\n') + '\n');
  };
  const check = async (ticket: string, stem: string, startedAt: unknown): Promise<string> => {
    const dir = join(env.state, 'checks', 'app', ticket);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${stem.repeat(16)}.json`);
    await writeFile(path, JSON.stringify({ workspace: 'app', ticket, status: 'checked', started_at: startedAt, ended_at: startedAt, cost_usd: 1 }));
    return path;
  };
  // F-1, one point: a write by file at 08:00 before its Start, and an earlier check: the write counts.
  await rows('F-1', [{ ts: on('2026-11-09', '07:30'), kind: 'fix_added', by: 'factory' }, { ts: on('2026-11-09', '08:00'), kind: 'written', by: 'file' }]);
  await check('F-1', 'a', on('2026-11-09', '06:00'));
  await landedJob('F-1', { points: 1 });
  // F-2, two points: only a Fix and a write after its Start; its checks: one without a valid
  // start, 07:00 and 06:00 (read in that order), and an attempt sidecar of 04:00 with no stored record.
  await rows('F-2', [{ ts: on('2026-11-09', '10:00'), kind: 'fix_added', by: 'factory' }, { ts: on('2026-11-09', '11:00'), kind: 'written', by: 'context_owner' }]);
  await check('F-2', 'a', 'not a time');
  await check('F-2', 'b', on('2026-11-09', '07:00'));
  await check('F-2', 'd', on('2026-11-09', '06:00'));
  await sidecar(join(env.state, 'checks', 'app', 'F-2', `${'c'.repeat(16)}.json`), 'task_check', null, on('2026-11-09', '04:00'), { cost: 1 });
  await landedJob('F-2', { points: 2 });
  // F-3, one point: no history, no check: both intervals unknown.
  await landedJob('F-3', { points: 1 });
  // F-4, no points: no history, a check after its first ready: to ready runs backwards, to landing counts.
  await check('F-4', 'a', on('2026-11-09', '13:00'));
  await landedJob('F-4', {});
  // F-5, one point: only a sidecar, no stored record: unknown.
  await mkdir(join(env.state, 'checks', 'app', 'F-5'), { recursive: true });
  await sidecar(join(env.state, 'checks', 'app', 'F-5', `${'e'.repeat(16)}.json`), 'task_check', null, on('2026-11-09', '05:00'), { cost: 1 });
  await landedJob('F-5', { points: 1 });

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const row = (ticket: string): GoalsTicket => ticketOf(payload, `app/${ticket}`);
  assert.deepEqual([row('F-1').first_write, row('F-1').first_write_estimated, row('F-1').to_merge_s, row('F-1').to_ready_s], [on('2026-11-09', '08:00'), false, 25 * 3600, 4 * 3600]);
  assert.deepEqual([row('F-2').first_write, row('F-2').first_write_estimated, row('F-2').to_merge_s, row('F-2').to_ready_s], [on('2026-11-09', '06:00'), true, 27 * 3600, 6 * 3600]);
  assert.deepEqual([row('F-3').first_write, row('F-3').first_write_estimated, row('F-3').to_merge_s, row('F-3').to_ready_s], [null, false, null, null]);
  assert.deepEqual([row('F-4').first_write, row('F-4').first_write_estimated, row('F-4').to_merge_s, row('F-4').to_ready_s], [on('2026-11-09', '13:00'), true, 20 * 3600, null]);
  assert.deepEqual([row('F-5').first_write, row('F-5').first_write_estimated, row('F-5').to_merge_s], [null, false, null]);
  // The week: F-1 and F-2 measured with points, F-4 measured without, F-3 and F-5 unknown (and F-4's
  // backwards to ready); estimated counts F-2 and F-4 for to landing, F-2 alone for to ready.
  const [week] = payload.weeks;
  assert.deepEqual(week!.to_merge, { sum: 52 * 3600, points: 3, tasks: 2, per_point: 52 * 3600 / 3, covered: 0.4, partial: 0, unknown: 2, unpointed: 1, estimated: 2 });
  assert.deepEqual(week!.to_ready, { sum: 10 * 3600, points: 3, tasks: 2, per_point: 10 * 3600 / 3, covered: 0.4, partial: 0, unknown: 3, unpointed: 0, estimated: 1 });
});

test('overview: 12 local Mondays newest first, each first landing in the factory or the product group (a removed workspace and both registry flag values in product), empty Mondays, medians from the first Start over valid intervals only, the selection\'s actions and series, an older first pointed week; the workspace filter first', async () => {
  const env = await newEnv('goals-overview');
  const jobs = new JobStore(env.state);
  // The registry marks app a product and web not one: the groups never read it.
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'workspaces.json'), JSON.stringify({ app: { path: '/srv/app', product: true }, web: { path: '/srv/web', product: false } }));
  const landed = async (workspace: string, name: string, record: Partial<Job>, ready: string | null, landing: string, extra: Array<Record<string, unknown>> = []): Promise<void> => {
    const ticket = name.split('.')[0]!;
    await makeJob(jobs, workspace, name, job(workspace, ticket, { user_actions: true, ...record }), [1]);
    if (ready !== null) {
      await event(jobs, workspace, name, ready, state('ready_for_human_review'));
    }
    for (const record of extra) {
      await event(jobs, workspace, name, on('2026-11-09', '11:30'), record);
    }
    await event(jobs, workspace, name, landing, onTarget);
  };
  const say = { type: 'user_action', action: 'say' };
  // The factory's week of 2026-11-09: S-1 ready after 3 h and landed after 24 h, with two Says; S-2
  // without points never ready, landed after 10 h; S-3's ready before its Start (backwards), landed
  // after 1 h.
  await landed('software-factory', 'S-1', { points: 2, created_at: on('2026-11-09', '09:00') }, on('2026-11-09', '12:00'), on('2026-11-10', '09:00'), [say, say]);
  await landed('software-factory', 'S-2', { created_at: on('2026-11-09', '10:00') }, null, on('2026-11-09', '20:00'));
  await landed('software-factory', 'S-3', { points: 1, created_at: on('2026-11-09', '15:00') }, on('2026-11-09', '14:00'), on('2026-11-09', '16:00'));
  // The product workspaces' same week: app's A-1 (2 h, 48 h, a quick fix) and web's W-1 without
  // points (4 h, 12 h).
  await landed('app', 'A-1', { points: 3, created_at: on('2026-11-09', '09:00') }, on('2026-11-09', '11:00'), on('2026-11-11', '09:00'), [{ type: 'quick_fix', action: 'asked', from: 'ready_for_human_review' }]);
  await landed('web', 'W-1', { created_at: on('2026-11-10', '09:00') }, on('2026-11-10', '13:00'), on('2026-11-10', '21:00'));
  // old: a removed workspace, only an archived run of O-1, landed in the week of 2026-10-26 after 24 h.
  await landed('old', 'O-1.20261026T070000Z', { points: 1, created_at: on('2026-10-26', '09:00') }, null, on('2026-10-27', '09:00'));
  // app's A-0, one point, landed in July: before the overview's weeks, still its first pointed week.
  await landed('app', 'A-0', { points: 1, created_at: on('2026-07-01', '09:00') }, null, on('2026-07-01', '10:00'));

  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const all = await goals.compute({ workspace: null });
  const { overview } = all;
  assert.equal(overview.first_pointed_week, '2026-06-29');
  assert.deepEqual(overview.weeks.map((week) => week.week), [
    '2026-11-09', '2026-11-02', '2026-10-26', '2026-10-19', '2026-10-12', '2026-10-05', '2026-09-28', '2026-09-21', '2026-09-14', '2026-09-07', '2026-08-31', '2026-08-24',
  ]);
  const [current, empty, older] = overview.weeks;
  // Factory: landed medians of 24, 10 and 1 h; to ready S-1's 3 h alone (S-2 never ready, S-3 backwards).
  assert.deepEqual(current!.factory, { completed: 3, median_start_to_ready_h: 3, median_start_to_landed_h: 10 });
  // Product: app and web alike, the even median the mean of the middle two.
  assert.deepEqual(current!.product, { completed: 2, median_start_to_ready_h: 3, median_start_to_landed_h: 30 });
  // The selection's aggregates are the week's: three actions over five landed Tasks.
  const week = all.weeks.find((row) => row.week === '2026-11-09')!;
  assert.deepEqual(current!.actions, { say: 2, settle: 0, accept: 0, quick_fix: 1 });
  assert.deepEqual([current!.actions_per_task, current!.actions_partial], [3 / 5, 0]);
  assert.deepEqual([current!.claude_usd, current!.to_ready, current!.to_merge], [week.claude_usd, week.to_ready, week.to_merge]);
  // An empty Monday: nothing landed, no medians, no actions per Task, no series coverage.
  assert.deepEqual([empty!.factory, empty!.product], [{ completed: 0, median_start_to_ready_h: null, median_start_to_landed_h: null }, { completed: 0, median_start_to_ready_h: null, median_start_to_landed_h: null }]);
  assert.deepEqual([empty!.actions_per_task, empty!.actions, empty!.claude_usd.covered, empty!.to_merge.covered], [null, { say: 0, settle: 0, accept: 0, quick_fix: 0 }, null, null]);
  // The removed workspace's archived landing is a product one; never ready, its ready median null.
  assert.deepEqual(older!.product, { completed: 1, median_start_to_ready_h: null, median_start_to_landed_h: 24 });
  assert.equal(older!.factory.completed, 0);
  // Mondays before the first landing in the window and after the last are empty too.
  assert.ok(overview.weeks.slice(3).every((row) => row.factory.completed + row.product.completed === 0));

  // The workspace filter comes first: the factory alone, then web alone (no points anywhere), then
  // the removed workspace.
  const factory = await goals.compute({ workspace: 'software-factory' });
  assert.deepEqual([factory.overview.weeks[0]!.factory.completed, factory.overview.weeks.every((row) => row.product.completed === 0), factory.overview.first_pointed_week], [3, true, '2026-11-09']);
  assert.equal(factory.overview.weeks[0]!.actions_per_task, 2 / 3);
  const web = await goals.compute({ workspace: 'web' });
  assert.deepEqual([web.overview.weeks[0]!.product, web.overview.weeks.every((row) => row.factory.completed === 0), web.overview.first_pointed_week], [{ completed: 1, median_start_to_ready_h: 4, median_start_to_landed_h: 12 }, true, null]);
  const old = await goals.compute({ workspace: 'old' });
  assert.deepEqual([old.overview.weeks[2]!.product.completed, old.overview.weeks[0]!.product.completed, old.overview.first_pointed_week], [1, 0, '2026-10-26']);
  // Nothing landed in the selection: still 12 empty Mondays.
  const none = await goals.compute({ workspace: 'nobody' });
  assert.deepEqual([none.weeks, none.overview.weeks.length, none.overview.weeks[0]!.week, none.overview.first_pointed_week], [[], 12, '2026-11-09', null]);
});

test('last week by now: the four measures over the landings from last Monday through the same local time a week before, one at that moment included and one a millisecond later not, which the full week keeps; the workspace filter; nothing landed is zero and three nulls, a measured zero is zero', async () => {
  const env = await newEnv('goals-last-week-by-now');
  const jobs = new JobStore(env.state);
  const landed = async (workspace: string, ticket: string, points: NonNullable<Job['points']>, cost: number | null, start: string, landing: string, says = 0): Promise<void> => {
    await makeJob(jobs, workspace, ticket, job(workspace, ticket, { user_actions: true, points, created_at: start }), [cost]);
    for (let index = 0; index < says; index += 1) {
      await event(jobs, workspace, ticket, start, { type: 'user_action', action: 'say' });
    }
    await event(jobs, workspace, ticket, landing, onTarget);
  };
  // NOW is a Thursday at 12:00 local time, 10:00 UTC, so a week before is 2026-11-05T10:00Z.
  await landed('software-factory', 'S-1', 2, 1, '2026-11-05T07:59:59.999Z', '2026-11-05T09:59:59.999Z', 1);
  await landed('software-factory', 'S-2', 3, 2, '2026-11-05T06:00:00.000Z', '2026-11-05T10:00:00.000Z', 2);
  await landed('software-factory', 'S-3', 1, 50, '2026-11-05T00:00:00.000Z', '2026-11-05T10:00:00.001Z', 9);
  // The first and the last moment of the Monday's side: local midnight is in the week, a millisecond before is not.
  await landed('app', 'A-1', 5, null, on('2026-11-01', '20:00'), on('2026-11-02', '00:00'));
  // Its cost is a measured zero: $0 beside the tokens of its last review.
  await sidecar(join(jobs.iterationDir('app', 'A-1', 1), 'last-review.json'), 'last_review', 1, on('2026-11-01', '21:00'), { cost: 0, tokens: { input: 200, cached_input: 50, output: 20 } });
  await landed('app', 'A-0', 5, 70, on('2026-11-01', '20:00'), '2026-11-01T21:59:59.999Z', 4);
  // Points without a recorded cost.
  await landed('web', 'W-1', 8, null, on('2026-11-03', '09:00'), on('2026-11-03', '10:00'));

  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const all = (await goals.compute({ workspace: null })).overview;
  assert.deepEqual(all.last_week_by_now, { completed: 4, actions_per_task: 3 / 4, cost_per_point: 3 / 10, factory_median_start_to_landed_h: 3 });
  const full = all.weeks[1]!;
  assert.deepEqual([full.week, full.factory, full.product.completed, full.actions_per_task, full.claude_usd.per_point], ['2026-11-02', { completed: 3, median_start_to_ready_h: null, median_start_to_landed_h: 4 }, 2, 12 / 5, 53 / 11]);
  for (const [workspace, expected] of [
    ['software-factory', { completed: 2, actions_per_task: 3 / 2, cost_per_point: 3 / 5, factory_median_start_to_landed_h: 3 }],
    ['app', { completed: 1, actions_per_task: 0, cost_per_point: 0, factory_median_start_to_landed_h: null }],
    ['web', { completed: 1, actions_per_task: 0, cost_per_point: null, factory_median_start_to_landed_h: null }],
    ['nobody', { completed: 0, actions_per_task: null, cost_per_point: null, factory_median_start_to_landed_h: null }],
  ] as const) {
    assert.deepEqual((await goals.compute({ workspace })).overview.last_week_by_now, expected, workspace);
  }
});

test('last week by now, across a change of the clock in Europe/Sofia: the earlier instant of a repeated local time, also asked from either occurrence, and a time in the spring gap moved on by the hour of the gap', async () => {
  const cases: Array<[name: string, now: string, cutoff: string]> = [
    // 2026-10-25 has 03:30 twice, at 00:30 and at 01:30 UTC. A week later it is 03:30 once.
    ['a repeated cutoff', '2026-11-01T01:30:00.000Z', '2026-10-25T00:30:00.000Z'],
    ['asked at the first 03:30', '2026-10-25T00:30:00.000Z', '2026-10-18T00:30:00.000Z'],
    ['asked at the second 03:30', '2026-10-25T01:30:00.000Z', '2026-10-18T00:30:00.000Z'],
    // 2026-03-29 has no 03:30: the clock goes from 03:00 to 04:00 at 01:00 UTC.
    ['a cutoff in the gap', '2026-04-05T00:30:00.000Z', '2026-03-29T01:30:00.000Z'],
  ];
  for (const [index, [name, now, cutoff]] of cases.entries()) {
    const env = await newEnv(`goals-clock-${index}`);
    const jobs = new JobStore(env.state);
    const at = Date.parse(cutoff);
    for (const [ticket, landing] of [['T-1', at], ['T-2', at + 1], ['T-3', at + 3_600_000]] as const) {
      await makeJob(jobs, 'app', ticket, job('app', ticket, { points: 1, created_at: new Date(at - 3_600_000).toISOString() }), [1]);
      await event(jobs, 'app', ticket, new Date(landing).toISOString(), onTarget);
    }
    const { overview } = await new Goals(env.state, jobs, { now: () => new Date(now) }).compute({ workspace: null });
    assert.deepEqual([overview.last_week_by_now.completed, overview.weeks[1]!.product.completed], [1, 3], name);
  }
});

test('answers and approvals: a stop paired with the first linked Say of its own run, duplicates, malformed, missing and backwards pairs; tagged receipts through the landing, general ones left out; one approval per revision; unpointed counts and the denominators; the workspace filter', async () => {
  const env = await newEnv('goals-answers');
  const jobs = new JobStore(env.state);
  const stopEvent = (code = 'implementer_question'): Record<string, unknown> => ({ state: { from: 'preparing_mr', to: 'needs_human', error: { code, message: 'The Implementer changed nothing and asks: Which secret branch?' } } });
  const say = (stop?: unknown): Record<string, unknown> => ({ type: 'user_action', action: 'say', ...(stop === undefined ? {} : { question_stop: stop }) });
  // Q-1, two points: an archived run, then the run that landed on Thursday at noon.
  const archived = 'Q-1.20261102T090000Z';
  await makeJob(jobs, 'app', archived, job('app', 'Q-1', { state: 'aborted', points: 2, created_at: on('2026-11-02', '09:00') }), [1]);
  const S1 = on('2026-11-02', '10:00');
  await event(jobs, 'app', archived, S1, stopEvent());
  await event(jobs, 'app', archived, S1, stopEvent()); // the same stop recorded twice: one stop
  await event(jobs, 'app', archived, on('2026-11-02', '10:30'), say({ ts: S1, iteration: 1 })); // 30 minutes
  await event(jobs, 'app', archived, on('2026-11-02', '10:45'), say({ ts: S1, iteration: 1 })); // the same stop again: not counted
  await event(jobs, 'app', archived, on('2026-11-02', '11:00'), say()); // an ordinary Say
  await event(jobs, 'app', archived, on('2026-11-02', '11:05'), say({ ts: 'not a time', iteration: 1 })); // a link that links nothing
  await event(jobs, 'app', archived, on('2026-11-02', '11:10'), stopEvent('review_failed')); // another stop: no question
  await makeJob(jobs, 'app', 'Q-1', job('app', 'Q-1', { points: 2, created_at: on('2026-11-03', '09:00') }), [1, 1, 1]);
  const S2 = on('2026-11-03', '10:00');
  const S3 = on('2026-11-03', '12:00');
  const S4 = on('2026-11-06', '09:00');
  await event(jobs, 'app', 'Q-1', S2, stopEvent());
  await event(jobs, 'app', 'Q-1', on('2026-11-03', '10:20'), say({ ts: S2, iteration: 1 })); // 20 minutes
  await event(jobs, 'app', 'Q-1', on('2026-11-03', '10:25'), say({ ts: S2, iteration: 2 })); // another iteration: no stop of it here
  await event(jobs, 'app', 'Q-1', on('2026-11-03', '10:30'), say({ ts: S1, iteration: 1 })); // the archived run's stop: not this run's
  await event(jobs, 'app', 'Q-1', S3, stopEvent(), 2);
  await event(jobs, 'app', 'Q-1', on('2026-11-03', '11:50'), say({ ts: S3, iteration: 2 }), 2); // before its stop: backwards
  await event(jobs, 'app', 'Q-1', on('2026-11-05', '12:00'), merged);
  await event(jobs, 'app', 'Q-1', S4, stopEvent(), 3);
  await event(jobs, 'app', 'Q-1', on('2026-11-06', '09:30'), say({ ts: S4, iteration: 3 }), 3); // after the landing
  // Q-2, unpointed: one 10-minute answer.
  await makeJob(jobs, 'app', 'Q-2', job('app', 'Q-2', { created_at: on('2026-11-03', '09:00') }), [1]);
  const S5 = on('2026-11-04', '09:00');
  await event(jobs, 'app', 'Q-2', S5, stopEvent());
  await event(jobs, 'app', 'Q-2', on('2026-11-04', '09:10'), say({ ts: S5, iteration: 1 }));
  await event(jobs, 'app', 'Q-2', on('2026-11-04', '18:00'), onTarget);
  // W-1 of another workspace, one point: a 100-second answer.
  await makeJob(jobs, 'web', 'W-1', job('web', 'W-1', { points: 1, created_at: on('2026-11-03', '09:00') }), [1]);
  const S6 = on('2026-11-04', '10:00');
  await event(jobs, 'web', 'W-1', S6, stopEvent());
  await event(jobs, 'web', 'W-1', new Date(Date.parse(S6) + 100_000).toISOString(), say({ ts: S6, iteration: 1 }));
  await event(jobs, 'web', 'W-1', on('2026-11-04', '20:00'), merged);
  // The coordinator's receipts, and one open question whose text never reaches the page.
  const receipt = (id: string, workspace: string | null, ticket: string | null, asked: string | null, answered: string) => ({ id, workspace, ticket, asked_at: asked, answered_at: answered });
  await writeFile(join(env.state, 'coordinator.json'), JSON.stringify({
    version: 1, status: null, link: null, next_question: 9,
    questions: [{ id: 'q8', text: 'An open secret question?', at: on('2026-11-04'), workspace: 'app', ticket: 'Q-1' }],
    answered_questions: [
      receipt('q1', 'app', 'Q-1', on('2026-11-02', '08:00'), on('2026-11-02', '08:30')), // 30 minutes
      receipt('q1', 'app', 'Q-2', on('2026-11-02', '08:00'), on('2026-11-02', '09:00')), // a repeated id: dropped
      receipt('q2', 'app', 'Q-1', on('2026-11-04', '09:00'), on('2026-11-04', '08:00')), // backwards
      receipt('q3', 'app', 'Q-1', null, on('2026-11-04', '10:00')), // no ask time
      receipt('q4', 'app', 'Q-1', on('2026-11-05', '11:00'), on('2026-11-05', '13:00')), // answered after the landing
      receipt('q5', null, null, on('2026-11-02', '08:00'), on('2026-11-02', '08:10')), // general
      receipt('q6', 'web', 'Q-1', on('2026-11-02', '08:00'), on('2026-11-02', '08:10')), // another workspace's Q-1
      receipt('q7', 'app', 'Q-2', on('2026-11-04', '08:00'), on('2026-11-04', '08:20')), // 20 minutes, unpointed Task
      { id: 'q9', workspace: 'app' }, // malformed
    ],
  }));
  // Plan approvals: Q-1's revision a (twice), b, and c after the landing; Q-2's one.
  const approval = (sha: string, ts: string) => JSON.stringify({ ts, kind: 'plan_approved', by: 'you', sha256: sha.repeat(64) });
  const historyPath = new TicketHistory(env.state).path('app', 'Q-1');
  await mkdir(join(historyPath, '..'), { recursive: true });
  await writeFile(historyPath, [
    JSON.stringify({ ts: on('2026-11-01', '08:00'), kind: 'written', by: 'context_owner', sha256: 'a'.repeat(64) }),
    approval('a', on('2026-11-02', '07:00')), approval('a', on('2026-11-02', '08:00')), 'not a line', approval('b', on('2026-11-03', '08:00')), approval('c', on('2026-11-06', '08:00')), '',
  ].join('\n'));
  await history(env.state, 'app', 'Q-2', [['written', on('2026-11-01', '08:00')], ['plan_approved', on('2026-11-02', '09:00')]]);

  const goals = new Goals(env.state, jobs, { now: () => NOW });
  const all = await goals.compute({ workspace: null });
  const q1 = ticketOf(all, 'app/Q-1');
  assert.equal(q1.runs, 2);
  // Implementer: the archived run's pair, and of the landed run its pair and a backwards pair; a link
  // to a stop the run does not hold (the other iteration's, the archived run's) pairs with nothing:
  // 3 answers, 2 timed.
  assert.deepEqual(q1.question_responses, {
    implementer: { answered: 3, duration: { value: 1800 + 1200, known: 2, unknown: 1 } },
    coordinator: { answered: 3, duration: { value: 1800, known: 1, unknown: 2 } },
  });
  assert.deepEqual([q1.plan_approval_count, q1.plan_approval_times], [2, [on('2026-11-02', '07:00'), on('2026-11-03', '08:00')]]);
  const q2 = ticketOf(all, 'app/Q-2');
  assert.deepEqual([q2.points, q2.question_responses, q2.plan_approval_count], [null, {
    implementer: { answered: 1, duration: { value: 600, known: 1, unknown: 0 } }, coordinator: { answered: 1, duration: { value: 1200, known: 1, unknown: 0 } },
  }, 1]);
  const w1 = ticketOf(all, 'web/W-1');
  assert.deepEqual([w1.question_responses.implementer, w1.question_responses.coordinator, w1.plan_approval_count], [
    { answered: 1, duration: { value: 100, known: 1, unknown: 0 } }, { answered: 0, duration: { value: null, known: 0, unknown: 0 } }, 0,
  ]);
  const [current, week] = all.weeks;
  assert.deepEqual(week!.tickets.map((ticket) => ticket.ticket), ['Q-2', 'W-1', 'Q-1']);
  // Per point: the measured Tasks with points (Q-1's 3000 s over 2, W-1's 100 s over 1); the mean:
  // every measured answer, Q-2's too.
  assert.deepEqual(week!.question_responses.implementer, {
    answered: 5, mean_s: (3000 + 600 + 100) / 4,
    duration: { sum: 3100, points: 3, tasks: 2, per_point: 3100 / 3, covered: 2 / 3, partial: 1, unknown: 1, unpointed: 1 },
  });
  assert.deepEqual(week!.question_responses.coordinator, {
    answered: 4, mean_s: (1800 + 1200) / 2,
    duration: { sum: 1800, points: 2, tasks: 1, per_point: 900, covered: 1 / 3, partial: 1, unknown: 2, unpointed: 1 },
  });
  assert.equal(week!.plan_approval_count, 3);
  // A week without answers: unavailable means, no approvals.
  assert.deepEqual([current!.week, current!.question_responses.implementer, current!.question_responses.coordinator.mean_s, current!.plan_approval_count], [
    '2026-11-09', { answered: 0, mean_s: null, duration: { sum: 0, points: 0, tasks: 0, per_point: null, covered: null, partial: 0, unknown: 0, unpointed: 0 } }, null, 0,
  ]);
  // One workspace: its Tasks' answers only.
  const app = await goals.compute({ workspace: 'app' });
  assert.deepEqual([app.weeks[1]!.question_responses.implementer.answered, app.weeks[1]!.question_responses.implementer.mean_s, app.weeks[1]!.question_responses.coordinator.answered], [4,(3000 + 600) / 3, 4]);
  // Text-free: no question, answer or Task text.
  const text = JSON.stringify(all);
  assert.ok(!text.includes('secret') && !text.includes('Which'), 'no question text');
  // A coordinator file that cannot be parsed counts once and gives no receipts.
  await writeFile(join(env.state, 'coordinator.json'), '{ nope');
  const broken = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
  assert.deepEqual([broken.notes.unreadable, ticketOf(broken, 'app/Q-1').question_responses.coordinator.answered], [1, 0]);
});

test('a Task: its archived runs through the landing, the landing job\'s frozen points, the first of duplicate landing marks; sidecars before their classic copies, all-zero and missing usage unknown; its Task checks through the landing', async () => {
  const env = await newEnv('goals-runs');
  const jobs = new JobStore(env.state);
  await history(env.state, 'app', 'B-1', [['written', on('2026-11-01', '08:00')]]);
  // The first run: 8 points then, aborted, ready once.
  const first = 'B-1.20261101T080000Z';
  await makeJob(jobs, 'app', first, job('app', 'B-1', { state: 'aborted', points: 8, created_at: on('2026-11-01', '09:00') }), [1]);
  // An earlier review retry has its sidecar; the classic review record cannot be parsed and its
  // attempt has no sidecar: it cannot be matched to the retry, so it stays, of unknown cost and tokens.
  await sidecar(join(jobs.iterationDir('app', first, 1), 'review.json'), 'claude_review', 1, on('2026-11-01', '10:00'), { cost: 0.25 });
  await writeFile(join(jobs.iterationDir('app', first, 1), 'review.json'), '{ nope');
  await event(jobs, 'app', first, on('2026-11-01', '12:00'), state('ready_for_human_review'));
  // The run that landed: 5 points; merged by the factory, then found on the target.
  const landed = 'B-1.20261104T120000Z';
  const L1 = on('2026-11-04', '10:00');
  await makeJob(jobs, 'app', landed, job('app', 'B-1', { points: 5, created_at: on('2026-11-02', '09:00') }), [2]);
  await event(jobs, 'app', landed, on('2026-11-02', '10:00'), result(100, 10));
  await event(jobs, 'app', landed, on('2026-11-02', '10:05'), { type: 'review_message', reviewer: 'claude', ...result(50, 5) });
  await event(jobs, 'app', landed, on('2026-11-03', '09:00'), state('ready_for_human_review'));
  await event(jobs, 'app', landed, L1, merged);
  await event(jobs, 'app', landed, on('2026-11-04', '11:00'), onTarget);
  const dir = jobs.iterationDir('app', landed, 1);
  // The gate: a failed retry with no tokens (unknown), then the attempt the classic gate.json copies.
  const S0 = on('2026-11-02', '11:00');
  const S1 = on('2026-11-02', '11:30');
  const gateTokens = { input: 1000, cached_input: 400, output: 200 };
  await jobs.writeGate('app', landed, 1, { reviewer: 'codex', verdict: 'clean', summary: 'S.', items: [], accepted_sensitive: [], tokens: gateTokens, started_at: S1, ended_at: S1 });
  await sidecar(join(dir, 'gate.json'), 'codex_gate', 1, S0, { tokens: NO_TOKENS });
  await sidecar(join(dir, 'gate.json'), 'codex_gate', 1, S1, { tokens: gateTokens });
  // A gate sidecar that cannot be parsed: its attempt stays, of unknown tokens, and counts as unreadable.
  await writeFile(join(dir, 'gate.result-20261102T093500000Z-deadbeef.json'), '{ nope');
  // The review: a failed attempt (no cost, unknown; no result event: its tokens unknown), then the
  // attempt the classic review.json copies (its sidecar wins). The simplification: a sidecar with $0
  // (unknown). The last review: an attempt with its sidecar, then a failed one whose classic record
  // has no start and whose sidecar is missing: it cannot be matched, so it stays, unknown.
  const R1 = on('2026-11-02', '11:10');
  await sidecar(join(dir, 'review.json'), 'claude_review', 1, on('2026-11-02', '10:30'), { cost: null });
  await sidecar(join(dir, 'review.json'), 'claude_review', 1, R1, { cost: 0.5 });
  await jobs.writeReview('app', landed, 1, { reviewer: 'claude', verdict: 'clean', summary: 'S.', items: [], accepted_sensitive: [], cost_usd: 0.5, started_at: R1, ended_at: on('2026-11-02', '11:20') });
  await sidecar(join(dir, 'simplify.json'), 'simplify', 1, on('2026-11-02', '11:40'), { cost: 0 });
  await sidecar(join(dir, 'last-review.json'), 'last_review', 1, on('2026-11-03', '07:00'), { cost: 0.2 });
  await writeFile(join(dir, 'last-review.json'), JSON.stringify({ reviewer: 'claude', error: 'x', timed_out: false, skill: null }));
  // After the landing, in the landing job: none of it is this delivery's (an attempt, a result, an
  // Accept, a quick fix, a Settle).
  const after = on('2026-11-04', '10:30');
  await sidecar(join(dir, 'review.json'), 'claude_review', 1, after, { cost: 5 });
  await event(jobs, 'app', landed, after, { type: 'review_message', reviewer: 'claude', ...result(9000, 900) });
  await event(jobs, 'app', landed, after, result(9000, 900));
  await event(jobs, 'app', landed, after, { type: 'gate_overridden', code: 'gate_rounds', unapplied: 4 });
  await event(jobs, 'app', landed, after, { type: 'quick_fix', action: 'asked', from: 'handed_over' });
  await event(jobs, 'app', landed, after, { type: 'user_action', action: 'settle', id: 'R9', decision: 'accept' });
  // A run after the landing: not this Task's delivery.
  await makeJob(jobs, 'app', 'B-1', job('app', 'B-1', { points: 8, created_at: on('2026-11-05', '09:00') }), [7]);
  await event(jobs, 'app', 'B-1', on('2026-11-06', '09:00'), merged);
  // The ticket's Task checks: one before the landing with its sidecar (which wins), one after it; another ticket's.
  const checks = join(env.state, 'checks', 'app', 'B-1');
  await mkdir(checks, { recursive: true });
  const C1 = on('2026-10-31', '10:00');
  await writeFile(join(checks, `${'a'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: C1, ended_at: C1, cost_usd: 0.3, codex: { tokens: { input: 500, cached_input: 0, output: 100 } } }));
  const own = await sidecar(join(checks, `${'a'.repeat(16)}.json`), 'task_check', null, C1, { cost: 0.35, codex: { input: 600, cached_input: 0, output: 100 } });
  // A check sidecar that is a symbolic link (to a valid one): not read; its attempt stays, of
  // unknown cost and unknown Codex tokens (whether it had a Codex part cannot be known).
  await symlink(own, join(checks, `${'d'.repeat(16)}.result-20261031T090000000Z-cafebabe.json`));
  // A classic check record that cannot be parsed, with no sidecar: an attempt of unknown cost and
  // Codex tokens. Another that cannot be parsed beside its sidecar: the sidecar stays, and so does
  // the record, unknown, since nothing shows it copies that attempt.
  await writeFile(join(checks, `${'f'.repeat(16)}.json`), '{ nope');
  await writeFile(join(checks, `${'1'.repeat(16)}.json`), '[]');
  await sidecar(join(checks, `${'1'.repeat(16)}.json`), 'task_check', null, on('2026-10-31', '11:00'), { cost: 0.1, codex: { input: 10, cached_input: 0, output: 5 } });
  await writeFile(join(checks, `${'b'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: on('2026-11-05', '10:00'), cost_usd: 9 }));
  await mkdir(join(env.state, 'checks', 'app', 'B-2'), { recursive: true });
  await writeFile(join(env.state, 'checks', 'app', 'B-2', `${'c'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: C1, cost_usd: 4 }));

  let clock = NOW.getTime();
  const goals = new Goals(env.state, jobs, { now: () => new Date(clock) });
  const payload = await goals.compute({ workspace: null });
  const b1 = ticketOf(payload, 'app/B-1');
  assert.deepEqual([b1.runs, b1.points, b1.landed_at, b1.landing], [2, 5, L1, 'merge_request']);
  assert.deepEqual([b1.first_write, b1.first_start, b1.first_ready], [on('2026-11-01', '08:00'), on('2026-11-01', '09:00'), on('2026-11-01', '12:00')]);
  // USD: the two meta.json costs, the review's sidecar, the two check sidecars, the last review's
  // sidecar, the first run's review retry; unknown: the failed review, the simplification, the
  // undated last review, the linked check sidecar, the two unparsable check records and the first
  // run's unparsable review.
  assert.equal(b1.claude_usd.value!.toFixed(2), '4.40');
  assert.deepEqual([b1.claude_usd.known, b1.claude_usd.unknown], [7, 7]);
  // Codex: the gate attempt once (input plus output), the two checks' Codex parts from their
  // sidecars; unknown: the zero retry, the unparsable gate sidecar, the linked check sidecar and the
  // two unparsable check records.
  assert.deepEqual(b1.codex_tokens, { value: 1200 + 700 + 15, known: 3, unknown: 5 });
  // Claude tokens: the landed run's Implementer and one review result; unknown: the second review
  // attempt (no result of its own), the simplification, the first run's Implementer (no log) and
  // its two review attempts; the last review's sidecar without tokens and its undated classic
  // record; the check sidecar without tokens, the linked one, and the three attempts of the two
  // unparsable check records (one of them beside its sidecar).
  assert.deepEqual(b1.claude_tokens, { value: 125 + 70, known: 2, unknown: 12 });
  assert.deepEqual([b1.actions, b1.findings_at_accept], [{ say: 0, settle: 0, accept: 0, quick_fix: 0 }, 0]);
  const week = payload.weeks.find((one) => one.week === '2026-11-02')!;
  assert.deepEqual([week.claude_usd.partial, week.claude_tokens.partial, week.codex_tokens.partial], [1, 1, 1]);
  assert.equal(payload.weeks.flatMap((one) => one.tickets).length, 1);
  // The scan omissions: the unparsable gate sidecar, the linked check sidecar, the two unparsable
  // check records and the first run's unparsable review.
  assert.equal(payload.notes.unreadable, 5);

  // Kept facts: a computation once the payload is old reads no unchanged job directory again; a
  // changed one is read again.
  const reads = goals.records.jobReads;
  assert.equal(reads, 3);
  clock += 60_000;
  await goals.compute({ workspace: null });
  await goals.compute({ workspace: 'app' });
  assert.equal(goals.records.jobReads, reads);
  // A Say after the landing is read again but not counted; one before it is.
  await event(jobs, 'app', landed, on('2026-11-04', '12:00'), { type: 'user_action', action: 'say' });
  clock += 60_000;
  assert.equal(ticketOf(await goals.compute({ workspace: null }), 'app/B-1').actions.say, 0);
  assert.equal(goals.records.jobReads, reads + 1);
  await event(jobs, 'app', landed, on('2026-11-04', '09:00'), { type: 'user_action', action: 'say' });
  clock += 60_000;
  assert.equal(ticketOf(await goals.compute({ workspace: null }), 'app/B-1').actions.say, 1);
  assert.equal(goals.records.jobReads, reads + 2);
});

// A Goals of a new start over the same state. It checks the number of jobs that this start read.
const startOf = (state: string, jobs: JobStore) => async (reads: number, what?: string): Promise<GoalsPayload> => {
  const goals = new Goals(state, jobs, { now: () => NOW });
  const payload = await goals.compute({ workspace: null });
  assert.equal(goals.records.jobReads, reads, what);
  return payload;
};

test('saved facts: a new start reads no archived job again and gives the same answer; it reads one again whose saved file does not fit, and saves it anew; a job that has ended and is not archived has no file', async () => {
  const env = await newEnv('goals-saved');
  const jobs = new JobStore(env.state);
  const archived = 'F-1.20261105T100000Z';
  await makeJob(jobs, 'app', archived, job('app', 'F-1'), [2]);
  await makeJob(jobs, 'app', 'F-2', job('app', 'F-2'), [3]);
  for (const name of [archived, 'F-2']) {
    await event(jobs, 'app', name, on('2026-11-04', '10:00'), result(100, 20));
    await event(jobs, 'app', name, on('2026-11-04', '11:00'), landed(7));
  }
  const start = startOf(env.state, jobs);
  const first = await start(2);
  assert.deepEqual([ticketOf(first, 'app/F-1').claude_usd.value, ticketOf(first, 'app/F-1').claude_tokens.value], [2, 135]);
  assert.deepEqual(await start(1), first);
  assert.equal(existsSync(join(jobs.dir('app', 'F-2'), GOALS_FACTS_FILE)), false);

  const saved = join(jobs.dir('app', archived), GOALS_FACTS_FILE);
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  const good = await readFile(saved, 'utf8');
  const kept = JSON.parse(good) as { facts: object };
  const again = async (what: string): Promise<void> => {
    assert.deepEqual([await start(2, what), await readFile(saved, 'utf8'), await start(1, what)], [first, good, first], what);
  };
  for (const [what, text] of Object.entries({
    'not JSON': '{',
    'no object': 'null',
    'another version': JSON.stringify({ ...kept, version: 0 }),
    'another signature': JSON.stringify({ ...kept, signature: 'another' }),
    'changed facts': JSON.stringify({ ...kept, facts: { ...kept.facts, attempts: [] } }),
  })) {
    await writeFile(saved, text);
    await again(what);
  }
  await rm(saved);
  await again('missing');
  // A link to a file that would fit.
  await rename(saved, `${saved}.real`);
  await symlink(`${saved}.real`, saved);
  await again('a link');
  await rm(saved);
  execFileSync('mkfifo', [saved]);
  await again('a FIFO');
});

test('saved facts: a valid file of version 1, which has no senders, is read no more: the next start reads the log with its acted lines once and saves version 2', async () => {
  const env = await newEnv('goals-saved-v1');
  const jobs = new JobStore(env.state);
  const name = 'F-5.20261105T100000Z';
  await makeJob(jobs, 'app', name, job('app', 'F-5'), [2]);
  await event(jobs, 'app', name, on('2026-11-04', '10:00'), { type: 'user_action', action: 'say' });
  await event(jobs, 'app', name, on('2026-11-04', '10:00'), { type: 'acted', command: 'say', by: 'chat' });
  await event(jobs, 'app', name, on('2026-11-04', '11:00'), landed(7));
  const start = startOf(env.state, jobs);
  const first = await start(1);
  const saved = join(jobs.dir('app', name), GOALS_FACTS_FILE);
  const good = await readFile(saved, 'utf8');
  const { signature, facts } = JSON.parse(good) as { signature: string; facts: Record<string, unknown> };
  const { acted, ...old } = facts;
  assert.deepEqual(acted, [{ command: 'say', by: 'chat', ts: on('2026-11-04', '10:00') }]);
  await writeFile(saved, `${JSON.stringify({ version: 1, signature, sha256: createHash('sha256').update(JSON.stringify(old)).digest('hex'), facts: old })}\n`);

  const again = await start(1);
  assert.deepEqual([ticketOf(again, 'app/F-5').actions_user, ticketOf(again, 'app/F-5').actions_chat], [0, 1]);
  assert.deepEqual([again, await readFile(saved, 'utf8'), (JSON.parse(good) as { version: number }).version], [first, good, 2]);
  assert.deepEqual(await start(0), first);
});

test('saved facts: a new start reads an archived job again after a change of any file its facts come from, once; at every start while one of them is a link; and not after Stats saved its sums in the folder', async () => {
  const env = await newEnv('goals-saved-changes');
  const jobs = new JobStore(env.state);
  const name = 'F-1.20261105T100000Z';
  const dir = jobs.dir('app', name);
  await makeJob(jobs, 'app', name, job('app', 'F-1'), [2]);
  await event(jobs, 'app', name, on('2026-11-04', '11:00'), landed(7));
  const start = startOf(env.state, jobs);
  await start(1);
  const once = async <T>(read: (payload: GoalsPayload) => T): Promise<T> => {
    const value = read(await start(1));
    assert.deepEqual(read(await start(0)), value);
    return value;
  };
  const cost = (payload: GoalsPayload): number | null => ticketOf(payload, 'app/F-1').claude_usd.value;
  const says = (payload: GoalsPayload): number => ticketOf(payload, 'app/F-1').actions.say;
  const accepts = (payload: GoalsPayload): number => ticketOf(payload, 'app/F-1').actions.accept;
  const replace = async (path: string, text: string): Promise<void> => {
    await writeFile(`${path}.new`, text);
    await rename(`${path}.new`, path);
  };

  await event(jobs, 'app', name, on('2026-11-04', '10:30'), { type: 'user_action', action: 'say' });
  assert.equal(await once(says), 1);

  await new Stats(env.state, jobs, { now: () => NOW }).compute({ days: 7, workspace: null });
  assert.equal(existsSync(join(dir, EVENT_SUMS_FILE)), true);
  await start(0);

  const meta = join(jobs.iterationDir('app', name, 1), 'meta.json');
  await replace(meta, JSON.stringify({ ...(JSON.parse(await readFile(meta, 'utf8')) as object), cost_usd: 5 }));
  assert.equal(await once(cost), 5);

  // The test records: a new one, one replaced, and one replaced by another of the same size and time.
  const failing = JSON.stringify({ outcome: 'failed' });
  const accepted = JSON.stringify({ outcome: 'accepted_failing', accepted_at: on('2026-11-04', '10:40') });
  for (const kind of ['tests', 'e2e']) {
    const record = join(dir, `${kind}-1.json`);
    await writeFile(record, failing);
    assert.equal(await once(accepts), 0);
    await replace(record, accepted);
    // A time of whole seconds, which utimes gives to both records exactly.
    const time = new Date('2026-11-04T08:40:00.000Z');
    await utimes(record, time, time);
    const before = await stat(record);
    assert.equal(await once(accepts), 1);
    await writeFile(`${record}.new`, accepted.replace('accepted_failing', 'accepted_FAILING'));
    await utimes(`${record}.new`, time, time);
    await rename(`${record}.new`, record);
    const replaced = await stat(record);
    assert.deepEqual([replaced.mtimeMs, replaced.size], [before.mtimeMs, before.size]);
    assert.equal(await once(accepts), 0);
  }

  // A link in the place of a test record: what it leads to can change and the link not show it.
  const tests = join(dir, 'tests-1.json');
  const target = join(env.state, 'linked.json');
  await rm(tests);
  await writeFile(target, failing);
  await symlink(target, tests);
  assert.deepEqual([accepts(await start(1)), accepts(await start(1))], [0, 0]);
  await writeFile(target, accepted);
  assert.deepEqual([accepts(await start(1)), accepts(await start(1))], [1, 1]);
  await rm(tests);
  await writeFile(tests, accepted);
  assert.equal(await once(accepts), 1);

  // A dangling link in the place of the gap file. The file saved before it stays, and fits again.
  const gap = join(dir, USER_ACTION_GAP_FILE);
  await symlink('missing', gap);
  await start(1);
  await start(1);
  await rm(gap);
  const whole = await start(0);

  // A log that cannot be read for a while, with the same content, size and modification time.
  await chmod(jobs.eventsPath('app', name), 0o000);
  assert.deepEqual([(await start(1)).notes.unreadable, (await start(1)).notes.unreadable], [1, 1]);
  await chmod(jobs.eventsPath('app', name), 0o600);
  assert.deepEqual(await once((payload) => payload), whole);

  // The findings of a merge request's reviews arrive after the job was archived.
  const findings = (payload: GoalsPayload): unknown => {
    const { covered, pending } = payload.weeks.find(({ week }) => week === '2026-11-02')!.human_mr_findings;
    return { covered, pending };
  };
  await writeFindings(dir, snapshot(on('2026-11-02', '09:00'), on('2026-11-04', '11:00'), 7, 'pending'));
  assert.deepEqual(await once(findings), { covered: 0, pending: 1 });
  await writeFindings(dir, snapshot(on('2026-11-02', '09:00'), on('2026-11-04', '11:00'), 7, 'complete'));
  assert.deepEqual(await once(findings), { covered: 1, pending: 0 });

  // The facts name their workspace, so a folder that was moved is read again.
  await mkdir(join(jobs.root, 'other'));
  await rename(dir, jobs.dir('other', name));
  assert.equal(await once((payload) => ticketOf(payload, 'other/F-1').actions.say), 1);
});

test('saved facts: within one Goals a link in the place of a record is compared by its own times, so another link is read and the same one is not', async () => {
  const env = await newEnv('goals-saved-link');
  const jobs = new JobStore(env.state);
  const name = 'F-4.20261105T100000Z';
  await makeJob(jobs, 'app', name, job('app', 'F-4'), [2]);
  await event(jobs, 'app', name, on('2026-11-04', '11:00'), landed(7));
  const tests = join(jobs.dir('app', name), 'tests-1.json');
  for (const [file, outcome] of [['a.json', 'failed'], ['b.json', 'accepted_failing']] as const) {
    await writeFile(join(env.state, file), JSON.stringify({ outcome, accepted_at: on('2026-11-04', '10:40') }));
  }
  let clock = NOW.getTime();
  const goals = new Goals(env.state, jobs, { now: () => new Date(clock) });
  const next = async (): Promise<[number, number]> => {
    clock += STATS_CACHE_MS + 1;
    const accepts = ticketOf(await goals.compute({ workspace: null }), 'app/F-4').actions.accept;
    return [goals.records.jobReads, accepts];
  };
  await symlink(join(env.state, 'a.json'), tests);
  assert.deepEqual([await next(), await next()], [[1, 0], [1, 0]]);
  await rm(tests);
  await symlink(join(env.state, 'b.json'), tests);
  assert.deepEqual([await next(), await next()], [[2, 1], [2, 1]]);
});

test('saved facts: the count of damaged log lines is kept; nothing is saved when the log changes while it is read, and an archived job that could not be read whole or saved is read at every start with the same answer', async () => {
  const env = await newEnv('goals-saved-gap');
  const jobs = new JobStore(env.state);
  const name = 'F-3.20261105T100000Z';
  const dir = jobs.dir('app', name);
  const saved = join(dir, GOALS_FACTS_FILE);
  await makeJob(jobs, 'app', name, job('app', 'F-3'), [2]);
  await event(jobs, 'app', name, on('2026-11-04', '11:00'), landed(7));
  await appendFile(jobs.eventsPath('app', name), 'not JSON\n');
  const start = startOf(env.state, jobs);
  const first = await start(1);
  assert.equal(first.notes.unreadable, 1);
  assert.deepEqual(await start(0), first);

  // The log gets a line after it was read and before the reading ends.
  const say = (time: string): Promise<void> => event(jobs, 'app', name, on('2026-11-04', time), { type: 'user_action', action: 'say' });
  const older = await readFile(saved, 'utf8');
  await say('10:20');
  const appending = mock.method(jobs, 'readLedger', async (workspace: string, ticket: string) => {
    await say('10:30');
    return JobStore.prototype.readLedger.call(jobs, workspace, ticket);
  });
  await start(1);
  assert.equal(await readFile(saved, 'utf8'), older);
  await rm(saved);
  await start(1);
  assert.equal(existsSync(saved), false);
  appending.mock.restore();
  assert.equal(ticketOf(await start(1), 'app/F-3').actions.say, 3);
  const whole = await start(0);

  // A folder in the place of a file: it can be neither read nor replaced.
  for (const [file, unreadable] of [[GOALS_FACTS_FILE, 1], [FINDINGS_FILE, 1], ['ledger.json', 2]] as const) {
    await rm(saved, { recursive: true });
    await mkdir(join(dir, file));
    const again = await start(1, file);
    assert.equal(again.notes.unreadable, unreadable, file);
    assert.deepEqual(await start(1, file), again, file);
    await rm(join(dir, file), { recursive: true });
    assert.deepEqual([await start(1, file), await start(0, file)], [whole, whole], file);
  }
  // A damaged decision row is a gap, unlike a damaged log line.
  const decisions = join(dir, 'decisions.jsonl');
  await writeFile(decisions, '{ torn');
  const torn = await start(1);
  assert.equal(torn.notes.unreadable, 2);
  assert.deepEqual(await start(1), torn);
  await rm(decisions);
  // A log over the size limit is not read.
  await truncate(jobs.eventsPath('app', name), STATS_MAX_EVENTS_BYTES + 1);
  const skipped = await start(1);
  assert.equal(skipped.notes.events_skipped, 1);
  assert.deepEqual(await start(1), skipped);
});

test('host merge time: the first landing mark\'s valid time, else the landing job\'s merged merge request of the same host, number and URL; live and archived runs, both mark types; mismatched or insufficient identity, legacy and malformed fields unknown; the week still the observed landing\'s', async () => {
  const env = await newEnv('goals-host-time');
  const jobs = new JobStore(env.state);
  const gh = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ host: 'github', number, url: `https://x/${number}`, state: 'merged', ...extra });
  const requestMark = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'merge_request', action: 'merged', host: 'github', number, url: `https://x/${number}`, mr_state: 'merged', ...extra });
  const targetMark = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'merged_on_target', commit: null, target: 'main', how: 'host', mr: number, mr_host: 'github', mr_url: `https://x/${number}`, ...extra });
  const land = async (name: string, ticket: string, mr: Record<string, unknown> | null, marks: Array<[string, Record<string, unknown>]>): Promise<void> => {
    await makeJob(jobs, 'app', name, job('app', ticket, { mr: mr as Job['mr'] }), [1]);
    for (const [ts, mark] of marks) {
      await event(jobs, 'app', name, ts, mark);
    }
  };
  // H-1, live: the mark's own time, an offset kept verbatim. The host merged it Monday 01:30 in
  // Sofia, the factory saw it on Sunday 22:00: the Task's week is the observed one.
  await land('H-1', 'H-1', gh(7), [[on('2026-11-08', '22:00'), requestMark(7, { merged_at: '2026-11-08T23:30:00.000+00:00' })]]);
  // H-2, live: the mark without a time, job.json's merged merge request of the same identity has it.
  await land('H-2', 'H-2', gh(2, { merged_at: '2026-11-05T09:00:00-03:00' }), [[on('2026-11-05'), requestMark(2)]]);
  // H-3, archived: merged_on_target with its time.
  await land('H-3.20261106T120000Z', 'H-3', null, [[on('2026-11-06'), targetMark(3, { merged_at: '2026-11-06T09:59:59.123456789Z' })]]);
  // H-4, archived: merged_on_target without a time, job.json's record of the same identity has it.
  await land('H-4.20261106T120000Z', 'H-4', gh(4, { merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), targetMark(4)]]);
  // H-5: another number, H-6: another URL, H-7: another host than the mark names: unknown.
  await land('H-5', 'H-5', gh(8, { merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), requestMark(5)]]);
  await land('H-6', 'H-6', gh(6, { url: 'https://y/6', merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), targetMark(6)]]);
  await land('H-7', 'H-7', gh(7, { host: 'gitlab', merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), requestMark(7)]]);
  // H-8: a mark of the base, naming no merge request; H-9: one whose mr is not a number.
  await land('H-8', 'H-8', gh(8, { merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), onTarget]]);
  await land('H-9', 'H-9', gh(9, { merged_at: '2026-11-06T08:00:00Z' }), [[on('2026-11-06'), targetMark(9, { mr: '9' })]]);
  // H-10: legacy, no time anywhere; H-11: malformed times in the mark and in job.json (which still loads).
  await land('H-10', 'H-10', gh(10), [[on('2026-11-06'), requestMark(10)]]);
  await land('H-11', 'H-11', gh(11, { merged_at: '2026-11-06T08:00:00' }), [[on('2026-11-06'), requestMark(11, { merged_at: '2026-02-29T08:00:00Z' })]]);
  // H-12: duplicate marks, the first without a time: it decides, unknown; H-13: the first time of two.
  await land('H-12', 'H-12', gh(12), [[on('2026-11-06', '10:00'), requestMark(12)], [on('2026-11-06', '11:00'), targetMark(12, { merged_at: '2026-11-06T09:30:00Z' })]]);
  await land('H-13', 'H-13', gh(13), [[on('2026-11-06', '10:00'), requestMark(13, { merged_at: '2026-11-06T07:59:00Z' })], [on('2026-11-06', '11:00'), targetMark(13, { merged_at: '2026-11-06T09:30:00Z' })]]);
  // H-14: an archived run without a time, then the run that landed whose record has it.
  await land('H-14.20261101T120000Z', 'H-14', gh(14, { merged_at: '2026-11-01T08:00:00Z' }), []);
  await land('H-14', 'H-14', gh(15), [[on('2026-11-06'), requestMark(14)]]);

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const times = Object.fromEntries(payload.weeks.flatMap((week) => week.tickets).map((ticket) => [ticket.ticket, ticket.merged_at]));
  assert.deepEqual(times, {
    'H-1': '2026-11-08T23:30:00.000+00:00', 'H-2': '2026-11-05T09:00:00-03:00', 'H-3': '2026-11-06T09:59:59.123456789Z', 'H-4': '2026-11-06T08:00:00Z',
    'H-5': null, 'H-6': null, 'H-7': null, 'H-8': null, 'H-9': null, 'H-10': null, 'H-11': null, 'H-12': null, 'H-13': '2026-11-06T07:59:00Z', 'H-14': null,
  });
  const h1 = ticketOf(payload, 'app/H-1');
  assert.deepEqual([h1.landed_at, h1.landing, mondayOf(h1.landed_at), mondayOf(h1.merged_at!)], [on('2026-11-08', '22:00'), 'merge_request', '2026-11-02', '2026-11-09']);
  assert.ok(payload.weeks.find((week) => week.week === '2026-11-02')!.tickets.some((ticket) => ticket.ticket === 'H-1'));
  assert.equal(payload.weeks.find((week) => week.week === '2026-11-09')?.tickets.some((ticket) => ticket.ticket === 'H-1') ?? false, false);
  assert.equal(payload.notes.unreadable, 0);
});

test('Task check and last review usage: archived runs, same-stem retries, a unique classic copy filling an unknown USD, an ambiguous one adding nothing, sidecar-only and classic-only attempts, the cache counted once, a measured zero USD, the landing cutoff; a Task with no known usage', async () => {
  const env = await newEnv('goals-attempt-usage');
  const jobs = new JobStore(env.state);
  const L = on('2026-11-05', '10:00');
  const after = on('2026-11-05', '11:00');
  const tokens = (input: number, cached: number, output: number): GateTokens => ({ input, cached_input: cached, output });
  // An archived, aborted run of U-1: its last review's sidecar measured 1,000 cache reads inside its 1,500 input.
  const archived = 'U-1.20261102T080000Z';
  await makeJob(jobs, 'app', archived, job('app', 'U-1', { state: 'aborted', points: 3, created_at: on('2026-11-02', '08:00') }), [0.5]);
  await sidecar(join(jobs.iterationDir('app', archived, 1), 'last-review.json'), 'last_review', 1, on('2026-11-02', '09:00'), { cost: 0.4, tokens: tokens(1500, 1000, 100) });
  // The run that landed: one Implementer result; its last review failed once (measured), then the
  // retry, whose sidecar knows neither tokens nor USD and whose classic copy holds $0.30; after the
  // landing, one more attempt that is not this delivery's.
  await makeJob(jobs, 'app', 'U-1', job('app', 'U-1', { points: 3, created_at: on('2026-11-03', '08:00') }), [1]);
  await event(jobs, 'app', 'U-1', on('2026-11-03', '09:00'), result(1000, 100));
  await event(jobs, 'app', 'U-1', L, onTarget);
  const dir = jobs.iterationDir('app', 'U-1', 1);
  const T2 = on('2026-11-03', '11:00');
  await sidecar(join(dir, 'last-review.json'), 'last_review', 1, on('2026-11-03', '10:00'), { cost: 0.05, tokens: tokens(200, 50, 20) });
  await sidecar(join(dir, 'last-review.json'), 'last_review', 1, T2, { cost: null, tokens: null });
  await writeFile(join(dir, 'last-review.json'), JSON.stringify({ reviewer: 'claude', summary: 'S.', comments: [], skill: null, cost_usd: 0.3, started_at: T2, ended_at: T2 }));
  await sidecar(join(dir, 'last-review.json'), 'last_review', 1, after, { cost: 9, tokens: tokens(9000, 0, 900) });
  const checks = join(env.state, 'checks', 'app', 'U-1');
  await mkdir(checks, { recursive: true });
  const classicCheck = (stem: string, startedAt: string, cost: number | null): Promise<void> => writeFile(join(checks, `${stem.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: startedAt, ended_at: startedAt, cost_usd: cost }));
  const checkSidecar = (stem: string, startedAt: string, metrics: { cost?: number | null; tokens?: GateTokens | null }): Promise<string> => sidecar(join(checks, `${stem.repeat(16)}.json`), 'task_check', null, startedAt, metrics);
  // a: the classic copy ($0.20) of a sidecar that measured $0 beside its tokens: the sidecar's zero stands.
  const C1 = on('2026-11-03', '07:00');
  await classicCheck('a', C1, 0.2);
  await checkSidecar('a', C1, { cost: 0, tokens: tokens(3000, 2000, 300) });
  // b: two attempts of the same stem in the same millisecond and a classic copy ($0.90) of one of
  // them: which is not known, so it adds neither an attempt nor its USD.
  const C2 = on('2026-11-03', '07:10');
  await classicCheck('b', C2, 0.9);
  await checkSidecar('b', C2, { cost: 0.1, tokens: tokens(100, 0, 10) });
  await checkSidecar('b', C2, { cost: null, tokens: null });
  // c: a sidecar alone; d: a classic record alone ($0.25, tokens unknown); e: a classic record alone
  // with a legacy $0 (unknown); f: a sidecar with $0 and no tokens (unknown); 8: the same beside its
  // classic copy ($0.12), whose USD stands for it; 9: after the landing.
  await checkSidecar('c', on('2026-11-03', '07:20'), { cost: 0.15, tokens: tokens(400, 0, 40) });
  await classicCheck('d', on('2026-11-03', '07:30'), 0.25);
  await classicCheck('e', on('2026-11-03', '07:40'), 0);
  await checkSidecar('f', on('2026-11-03', '07:50'), { cost: 0, tokens: null });
  await classicCheck('8', on('2026-11-03', '07:55'), 0.12);
  await checkSidecar('8', on('2026-11-03', '07:55'), { cost: 0, tokens: null });
  await classicCheck('9', after, 5);
  await checkSidecar('9', after, { cost: 5, tokens: tokens(5000, 0, 500) });
  // U-2: three points, landed, nothing of its usage known: an Implementer without cost or result,
  // and a Task check with a legacy $0.
  await makeJob(jobs, 'app', 'U-2', job('app', 'U-2', { points: 3, created_at: on('2026-11-03', '08:00') }), [null]);
  await event(jobs, 'app', 'U-2', L, onTarget);
  await mkdir(join(env.state, 'checks', 'app', 'U-2'), { recursive: true });
  await writeFile(join(env.state, 'checks', 'app', 'U-2', `${'a'.repeat(16)}.json`), JSON.stringify({ status: 'checked', started_at: C1, ended_at: C1, cost_usd: 0 }));

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const u1 = ticketOf(payload, 'app/U-1');
  assert.equal(u1.runs, 2);
  // USD: the two meta.json costs, the archived last review, the measured first last review, the
  // retry's classic copy, check a's measured zero, b's measured attempt, c, d and 8's classic copy;
  // unknown: b's other attempt, e's legacy zero and f's zero without tokens.
  assert.deepEqual([u1.claude_usd.value!.toFixed(2), u1.claude_usd.known, u1.claude_usd.unknown], [(1 + 0.5 + 0.4 + 0.05 + 0.3 + 0 + 0.1 + 0.15 + 0.25 + 0.12).toFixed(2), 10, 3]);
  // Tokens: input (the cache reads and writes in it) plus output once: the Implementer's result,
  // the archived last review, the first last review, checks a, b's measured attempt and c; unknown:
  // the archived run's Implementer (no result), the retry, b's other attempt, d, e, f and 8.
  assert.deepEqual(u1.claude_tokens, { value: 1115 + 1600 + 220 + 3300 + 110 + 440, known: 6, unknown: 7 });
  const u2 = ticketOf(payload, 'app/U-2');
  assert.deepEqual([u2.claude_usd, u2.claude_tokens], [{ value: null, known: 0, unknown: 2 }, { value: null, known: 0, unknown: 2 }]);
  // The week: U-1 counted, partial; U-2 only in the unknown counts and the coverage.
  const week = payload.weeks.find((one) => one.week === '2026-11-02')!;
  assert.deepEqual(week.claude_tokens, { sum: 6785, points: 3, tasks: 1, per_point: 6785 / 3, covered: 0.5, partial: 1, unknown: 9, unpointed: 0 });
  assert.deepEqual([week.claude_usd.tasks, week.claude_usd.partial, week.claude_usd.unknown, week.claude_usd.covered], [1, 1, 5, 0.5]);
  assert.deepEqual(payload.coverage, { completed: 2, pointed: 2, undated: [] });
  assert.equal(payload.notes.unreadable, 0);
});

test('scan gaps: an iteration results directory that is a symbolic link and a Task checks path that is not a directory leave their usage unknown, counted once each', async () => {
  const env = await newEnv('goals-scan-gaps');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'D-1', job('app', 'D-1', { points: 2, created_at: on('2026-11-02', '09:00') }), [1]);
  await event(jobs, 'app', 'D-1', on('2026-11-04', '10:00'), onTarget);
  // The iteration holds a review retry's sidecar, then the attempt the classic review.json copies;
  // then it moves elsewhere and its place becomes a symbolic link to it. Its classic files still
  // read through the link, its sidecars are not listed: those not seen are unknown.
  const dir = jobs.iterationDir('app', 'D-1', 1);
  const R1 = on('2026-11-02', '11:00');
  await sidecar(join(dir, 'review.json'), 'claude_review', 1, on('2026-11-02', '10:00'), { cost: 0.3 });
  await sidecar(join(dir, 'review.json'), 'claude_review', 1, R1, { cost: 0.5 });
  await jobs.writeReview('app', 'D-1', 1, { reviewer: 'claude', verdict: 'clean', summary: 'S.', items: [], accepted_sensitive: [], cost_usd: 0.5, started_at: R1, ended_at: R1 });
  const moved = join(env.state, 'moved-iteration');
  await rename(dir, moved);
  await symlink(moved, dir);
  // Its Task checks path is a regular file.
  await mkdir(join(env.state, 'checks', 'app'), { recursive: true });
  await writeFile(join(env.state, 'checks', 'app', 'D-1'), 'not a directory');

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const d1 = ticketOf(payload, 'app/D-1');
  // USD: meta.json and the classic review; unknown: the review, simplification and last review
  // sidecars not listed, and the Task checks not listed.
  assert.deepEqual(d1.claude_usd, { value: 1.5, known: 2, unknown: 4 });
  // Codex: the gate sidecars not listed and the Task checks not listed.
  assert.deepEqual(d1.codex_tokens, { value: null, known: 0, unknown: 2 });
  assert.equal(payload.weeks.find((week) => week.week === '2026-11-02')!.claude_usd.partial, 1);
  assert.equal(payload.notes.unreadable, 2);
});

test('actions: Says and Settles from user_action events, a legacy job\'s decisions and ledger settlements as partial counts, settlements by an Accept or the Simplify left out; each Accept once with its findings; quick fixes asked', async () => {
  const env = await newEnv('goals-actions');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'C-1', job('app', 'C-1', { points: 1 }), [1, 1]);
  const T0 = on('2026-11-02', '10:00');
  const T1 = on('2026-11-02', '11:00');
  // A Say that moved the job to working (recorded at its state change's time, its decision row's
  // T1), then one in the same state.
  await event(jobs, 'app', 'C-1', T1, { state: { from: 'needs_human', to: 'working' } });
  await event(jobs, 'app', 'C-1', T1, { type: 'user_action', action: 'say' });
  await event(jobs, 'app', 'C-1', on('2026-11-02', '11:30'), { type: 'user_action', action: 'say' });
  // A Settle the ledger holds at its time, and the rest of the Accepts.
  const S1 = on('2026-11-02', '12:00');
  await event(jobs, 'app', 'C-1', S1, { type: 'user_action', action: 'settle', id: 'R1', decision: 'accept' });
  const G1 = on('2026-11-03', '10:00');
  await event(jobs, 'app', 'C-1', G1, { type: 'gate_overridden', code: 'gate_rounds', unapplied: 2 });
  await jobs.writeGateOverride('app', 'C-1', 1, { at: G1, code: 'gate_rounds', unapplied: [{ path: 'a', problem: 'p', expected: 'e', severity: 'major' }, { path: 'b', problem: 'p', expected: 'e', severity: 'nit' }] } as never);
  // An override whose event is missing: its file counts, with its findings.
  await jobs.writeGateOverride('app', 'C-1', 2, { at: on('2026-11-04', '10:00'), code: 'review_churn', unapplied: [{ path: 'a', problem: 'p', expected: 'e', severity: 'major' }, { path: 'b', problem: 'p', expected: 'e', severity: 'major' }, { path: 'c', problem: 'p', expected: 'e', severity: 'major' }] } as never);
  const A1 = on('2026-11-04', '11:00');
  await event(jobs, 'app', 'C-1', A1, { type: 'tests', run: 'r', command: 'npm test', outcome: 'accepted_failing', exit_code: 1, timed_out: false, duration_ms: 1, tail: '' }, 2);
  await writeFile(join(jobs.dir('app', 'C-1'), 'tests-2.json'), JSON.stringify({ outcome: 'accepted_failing', accepted_at: A1 }));
  await event(jobs, 'app', 'C-1', on('2026-11-04', '12:00'), { type: 'simplify_chosen', choice: 'skip', suggestions: 2 }, 2);
  await event(jobs, 'app', 'C-1', on('2026-11-04', '13:00'), { type: 'quick_fix', action: 'asked', from: 'ready_for_human_review' }, 2);
  await event(jobs, 'app', 'C-1', on('2026-11-04', '13:30'), { type: 'quick_fix', action: 'quick' }, 2);
  await event(jobs, 'app', 'C-1', on('2026-11-05', '10:00'), onTarget, 2);
  await writeFile(join(jobs.dir('app', 'C-1'), 'decisions.jsonl'), [
    { v: 1, id: 'd0', ts: T0, iteration: 1, from: 'needs_human', to: 'working', action: 'say', decided_by: 'command', command: 'say', actor: 'user', settings: 's' },
    { v: 1, id: 'd1', ts: T1, iteration: 1, from: 'needs_human', to: 'working', action: 'say', decided_by: 'command', command: 'say', actor: 'user', settings: 's' },
    { v: 1, id: 'd2', ts: T1, iteration: 1, from: 'needs_human', to: 'working', action: 'resume', decided_by: 'unknown', settings: 's' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n{ torn');
  await jobs.writeLedger('app', 'C-1', [
    entry('R1', 'claude', { decision: 'accept', note: 'Fine.', at: S1 }),
    entry('R2', 'codex', { decision: 'fix', note: '', at: on('2026-11-01', '10:00') }),
    entry('R3', 'codex', { decision: 'accept', note: 'Accepted over review_churn in iteration 2.', at: on('2026-11-04', '10:00') }),
    entry('R4', 'simplify', { decision: 'accept', note: 'Simplified.', at: on('2026-11-04', '12:00') }),
    entry('R5', 'claude', null),
  ]);
  // C-2: a job claimed with its actions recorded as user_action events: nothing partial.
  await makeJob(jobs, 'app', 'C-2', job('app', 'C-2', { user_actions: true }), [1]);
  await event(jobs, 'app', 'C-2', on('2026-11-03', '10:00'), { type: 'user_action', action: 'say' });
  await event(jobs, 'app', 'C-2', on('2026-11-05', '10:00'), onTarget);
  // C-4: a legacy Say's state change (no user_action of it), then, 30 seconds later, a recorded Say
  // in the same state: it is not that change's Say, so the legacy Say still counts.
  await makeJob(jobs, 'app', 'C-4', job('app', 'C-4'), [1]);
  await event(jobs, 'app', 'C-4', on('2026-11-03', '09:00'), { state: { from: 'needs_human', to: 'working' } });
  await event(jobs, 'app', 'C-4', new Date(Date.parse(on('2026-11-03', '09:00')) + 30_000).toISOString(), { type: 'user_action', action: 'say' });
  await event(jobs, 'app', 'C-4', on('2026-11-05', '10:00'), onTarget);
  await writeFile(join(jobs.dir('app', 'C-4'), 'decisions.jsonl'), `${JSON.stringify({ v: 1, id: 'd4', ts: on('2026-11-03', '09:00'), iteration: 1, from: 'needs_human', to: 'working', action: 'say', decided_by: 'command', command: 'say', actor: 'user', settings: 's' })}\n`);
  // C-5: a legacy job with a readable log and no surviving Say decision or settlement: its zero
  // counts are still partial (same-state actions were never recorded then).
  await makeJob(jobs, 'app', 'C-5', job('app', 'C-5'), [1]);
  await event(jobs, 'app', 'C-5', on('2026-11-05', '10:00'), onTarget);
  // C-6: claimed with its actions recorded, but one could not be (its gap file): partial.
  await makeJob(jobs, 'app', 'C-6', job('app', 'C-6', { user_actions: true }), [1]);
  await event(jobs, 'app', 'C-6', on('2026-11-03', '10:00'), { type: 'user_action', action: 'say' });
  await event(jobs, 'app', 'C-6', on('2026-11-05', '10:00'), onTarget);
  await writeFile(join(jobs.dir('app', 'C-6'), USER_ACTION_GAP_FILE), `${JSON.stringify({ ts: on('2026-11-03', '11:00'), action: 'say' })}\n`);
  // C-7: claimed with its actions recorded, in a log read whole with nine malformed lines: a torn
  // user_action, a Settle without its entry, a Say without a ts, a torn line glued to the next
  // record, a torn line, a line that looks like one record but is not JSON (its damaged mark may
  // have been a user_action's), a record without a mark or a ts, and two gate overrides whose
  // unapplied is no count. Its readable Say and both Accepts still count, its counts are partial and
  // each line is one scan omission; a blank line and a record holding an object whose first key is
  // ts are not malformed. The first override has no gate-override.json: its findings are unknown;
  // the second one's file recovers its 3.
  await makeJob(jobs, 'app', 'C-7', job('app', 'C-7', { user_actions: true }), [1, 1]);
  await event(jobs, 'app', 'C-7', on('2026-11-03', '10:00'), { type: 'user_action', action: 'say' });
  const C7 = on('2026-11-03', '11:00');
  const G7 = on('2026-11-03', '12:00');
  await appendFile(jobs.eventsPath('app', 'C-7'), [
    `{"ts":"${C7}","iteration":1,"type":"user_action","action":"sett`,
    JSON.stringify({ ts: C7, iteration: 1, type: 'user_action', action: 'settle' }),
    JSON.stringify({ iteration: 1, type: 'user_action', action: 'say' }),
    `{"ts":"${C7}","iteration":1,"type":"user_ac{"ts":"${C7}","iteration":1,"stdout":"x"}`,
    `{"ts":"${C7}","iteration":1,"type":"user_`,
    `{"ts":"${C7}","iteration":1,"type":}`,
    JSON.stringify({ iteration: 1, stdout: 'x' }),
    '',
    JSON.stringify({ ts: C7, iteration: 1, other: { ts: 'x' } }),
    JSON.stringify({ ts: C7, iteration: 1, type: 'gate_overridden', code: 'gate_rounds', unapplied: '2' }),
    JSON.stringify({ ts: G7, iteration: 2, type: 'gate_overridden', code: 'gate_rounds', unapplied: -1 }),
  ].join('\n') + '\n');
  await jobs.writeGateOverride('app', 'C-7', 2, { at: G7, code: 'gate_rounds', unapplied: [{ path: 'a', problem: 'p', expected: 'e', severity: 'major' }, { path: 'b', problem: 'p', expected: 'e', severity: 'major' }, { path: 'c', problem: 'p', expected: 'e', severity: 'nit' }] } as never);
  await event(jobs, 'app', 'C-7', on('2026-11-05', '10:00'), onTarget);
  // C-3: merged, with an event log that is not a file.
  await makeJob(jobs, 'app', 'C-3', job('app', 'C-3', { mr: { host: 'github', number: 3, url: 'https://x/3', state: 'merged' } }), [1]);
  await mkdir(jobs.eventsPath('app', 'C-3'));

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const c1 = ticketOf(payload, 'app/C-1');
  assert.deepEqual(c1.actions, { say: 3, settle: 2, accept: 4, quick_fix: 1 });
  assert.deepEqual([c1.findings_at_accept, c1.actions_partial], [5, true]);
  const c2 = ticketOf(payload, 'app/C-2');
  assert.deepEqual([c2.actions, c2.actions_partial], [{ say: 1, settle: 0, accept: 0, quick_fix: 0 }, false]);
  const c4 = ticketOf(payload, 'app/C-4');
  assert.deepEqual([c4.actions.say, c4.actions_partial], [2, true]);
  const c5 = ticketOf(payload, 'app/C-5');
  assert.deepEqual([c5.actions, c5.actions_partial], [{ say: 0, settle: 0, accept: 0, quick_fix: 0 }, true]);
  const c6 = ticketOf(payload, 'app/C-6');
  assert.deepEqual([c6.actions, c6.actions_partial], [{ say: 1, settle: 0, accept: 0, quick_fix: 0 }, true]);
  const c7 = ticketOf(payload, 'app/C-7');
  assert.deepEqual([c7.actions, c7.actions_partial, c7.findings_at_accept, c7.findings_unknown], [{ say: 1, settle: 0, accept: 2, quick_fix: 0 }, true, 3, 1]);
  assert.equal(c1.findings_unknown, 0);
  const week = payload.weeks.find((one) => one.week === '2026-11-02')!;
  assert.deepEqual([week.actions, week.actions_partial, week.findings_at_accept, week.findings_unknown], [{ say: 8, settle: 2, accept: 6, quick_fix: 1 }, 5, 8, 1]);
  // C-3 merged with an unreadable log: undated, and the log counts once as unreadable (the torn
  // decision row once more, C-7's nine malformed lines nine times).
  assert.deepEqual(payload.coverage.undated, [{ workspace: 'app', ticket: 'C-3' }]);
  assert.equal(payload.notes.unreadable, 11);
});

test('senders: of a run\'s messages, settled findings and Accepts as many are the user\'s and the coordinator\'s as its log has acted lines of them up to the landing, the user\'s first and never more than there are; the runs summed in a ticket, the tickets in both weeks, and no sum of the actions changed', async () => {
  const env = await newEnv('goals-senders');
  const jobs = new JobStore(env.state);
  const say = { type: 'user_action', action: 'say' };
  const settle = { type: 'user_action', action: 'settle', id: 'R1', decision: 'accept' };
  const accept = { type: 'gate_overridden', code: 'gate_rounds', unapplied: 1 };
  const skip = { type: 'simplify_chosen', choice: 'skip', suggestions: 1 };
  const quick = { type: 'quick_fix', action: 'asked', from: 'handed_over' };
  const acted = (command: string, by: string): Record<string, unknown> => ({ type: 'acted', command, by });
  // A run whose records come a minute apart; it ends on Tuesday at noon, with its landing when it has one.
  const run = async (name: string, records: Array<Record<string, unknown>>, lands = true): Promise<void> => {
    await makeJob(jobs, 'app', name, job('app', name.split('.')[0]!, { user_actions: true, created_at: on('2026-11-09', '09:00') }), [1]);
    for (const [index, record] of records.entries()) {
      await event(jobs, 'app', name, on('2026-11-09', `10:${String(index).padStart(2, '0')}`), record);
    }
    if (lands) {
      await event(jobs, 'app', name, on('2026-11-10', '12:00'), onTarget);
    }
  };
  await run('S-1', [say, acted('say', 'user'), say, acted('say', 'chat'), say]);
  // None of these counts: another command, a sender that nobody is, a record without a sender or a
  // command, one without a time, and one after the landing.
  await run('S-2', [say, say, acted('approve', 'user'), acted('say', 'somebody'), { type: 'acted', command: 'say' }, { type: 'acted', by: 'user' }]);
  await appendFile(jobs.eventsPath('app', 'S-2'), `${JSON.stringify({ iteration: 1, ...acted('say', 'user') })}\n`);
  await event(jobs, 'app', 'S-2', on('2026-11-10', '12:01'), acted('say', 'user'));
  await run('S-3', [say, acted('say', 'user'), acted('settle', 'user'), acted('accept', 'user')]);
  await run('S-4', [say, say, acted('say', 'chat'), acted('settle', 'chat'), acted('accept', 'chat'), acted('say', 'user')]);
  await run('S-5', [say, skip, acted('say', 'chat'), acted('say', 'chat')]);
  // Two runs: what is over in the archived one fills no place of the other.
  await run('S-6.20261109T090000Z', [settle, acted('settle', 'user'), acted('settle', 'user')], false);
  await run('S-6', [accept, { ...accept, unapplied: 2 }, acted('accept', 'chat')]);
  await run('S-7', [quick, acted('say', 'chat')]);

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  const row = (ticket: string): unknown[] => {
    const { actions, actions_user: user, actions_chat: chat } = ticketOf(payload, `app/${ticket}`);
    return [[actions.say, actions.settle, actions.accept, actions.quick_fix], user, chat];
  };
  assert.deepEqual(['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6', 'S-7'].map((ticket) => [ticket, ...row(ticket)]), [
    ['S-1', [3, 0, 0, 0], 1, 1], ['S-2', [2, 0, 0, 0], 0, 0], ['S-3', [1, 0, 0, 0], 1, 0], ['S-4', [2, 0, 0, 0], 1, 1], ['S-5', [1, 0, 1, 0], 0, 1],
    ['S-6', [0, 1, 2, 0], 1, 1], ['S-7', [0, 0, 0, 1], 0, 0],
  ]);
  const [week, current] = [payload.weeks[0]!, payload.overview.weeks[0]!];
  const numbers = { actions: { say: 9, settle: 1, accept: 3, quick_fix: 1 }, actions_user: 4, actions_chat: 4 };
  for (const one of [week, current]) {
    assert.deepEqual({ actions: one.actions, actions_user: one.actions_user, actions_chat: one.actions_chat }, numbers);
  }
  assert.equal(current.actions_per_task, 14 / 7);
  const empty = payload.overview.weeks[1]!;
  assert.deepEqual([empty.actions_user, empty.actions_chat, empty.actions_per_task], [0, 0, null]);
  // An acted line without a usable sender or command is no damage; the one without a time is.
  assert.deepEqual([payload.notes.unreadable, ticketOf(payload, 'app/S-1').actions_partial], [1, false]);
});

test('acceptsOf and userActionsOf: an Accept in the log and its file once; a Say matched by its state change, a Settle by its entry and time', () => {
  const mark = (kind: 'gate_override' | 'tests' | 'e2e' | 'simplify_skip', iteration: number, ts: string, findings: number | null = 0) => ({ kind, iteration, ts, findings });
  const accepts = acceptsOf({
    accept_events: [mark('gate_override', 1, on('2026-11-02'), 2), mark('e2e', 1, on('2026-11-02', '13:00'))],
    accept_files: [mark('gate_override', 1, on('2026-11-02'), 9), mark('gate_override', 2, on('2026-11-02'), 1), mark('tests', 1, on('2026-11-02', '13:00'))],
  });
  assert.deepEqual(accepts.map((one) => [one.kind, one.iteration, one.findings]), [['gate_override', 1, 2], ['e2e', 1, 0], ['gate_override', 2, 1], ['tests', 1, 0]]);
  // An event without a count takes its file's; with neither a count, or no file, it stays unknown.
  assert.deepEqual(acceptsOf({
    accept_events: [mark('gate_override', 1, on('2026-11-02'), null), mark('gate_override', 2, on('2026-11-02'), null), mark('gate_override', 3, on('2026-11-02'), null)],
    accept_files: [mark('gate_override', 1, on('2026-11-02'), 4), mark('gate_override', 2, on('2026-11-02'), null), mark('gate_override', 4, on('2026-11-02'), null)],
  }).map((one) => [one.iteration, one.findings]), [[1, 4], [2, null], [3, null], [4, null]]);
  const T = on('2026-11-02', '10:00');
  assert.deepEqual(userActionsOf({
    // A Say at its state change's time T (that change's decision row), and one a minute later in the same state.
    says: [T, on('2026-11-02', '10:01')],
    settles: [{ id: 'R1', ts: on('2026-11-02', '11:00') }],
    say_decisions: [T, on('2026-11-01')],
    ledger_settlements: [{ id: 'R1', at: on('2026-11-02', '11:00') }, { id: 'R1', at: on('2026-11-01') }, { id: 'R2', at: on('2026-11-02', '11:00') }],
  }), { say: 3, settle: 3, legacy: 3 });
});

test('claudeTokensOf: one measurement per Implementer turn and per review or simplification attempt; a zero result and a turn or attempt without one unknown', () => {
  const ts = on('2026-11-02');
  const attempt = (step: 'implementer' | 'claude_review' | 'simplify', iteration: number) => ({ step, source: 'sidecar' as const, iteration, started_at: ts, usd: 1 });
  assert.deepEqual(claudeTokensOf({
    // Three prompts (the first one in iteration 0, before anything was published), two results, one of them all zero.
    prompts: [ts, ts, ts],
    results: [
      { role: 'implementer', iteration: 0, ts, tokens: 100 }, { role: 'implementer', iteration: 1, ts, tokens: 0 },
      // Two review attempts of iteration 1 with one result; iteration 2's attempt has its own: one more result in 2 does not cover 1.
      { role: 'claude_review', iteration: 1, ts, tokens: 50 }, { role: 'claude_review', iteration: 2, ts, tokens: 60 }, { role: 'claude_review', iteration: 2, ts, tokens: 70 },
    ],
    attempts: [attempt('implementer', 1), attempt('claude_review', 1), attempt('claude_review', 1), attempt('claude_review', 2), attempt('simplify', 2)],
  }), [100, null, 50, 60, 70, null, null, null]);
});

test('a message told inside a turn owes no measurement of its own: one known for the turn; one told after its result, with the same attempt, a second with its own result; a turn without a result one unknown, prompts without an attempt one each', async () => {
  const env = await newEnv('goals-told');
  const jobs = new JobStore(env.state);
  const [first, second] = ['20261102T080000000Z-0000000a', '20261102T090000000Z-0000000b'];
  const prompt = (attempt?: string): Record<string, unknown> => ({ prompt: 'x', by: 'user', ...(attempt === undefined ? {} : { attempt }) });
  const cases: Array<[string, Array<Record<string, unknown>>, { value: number | null; known: number; unknown: number }]> = [
    ['W-1', [prompt(first), prompt(first), prompt(first), { ...result(100, 1), attempt: first }], { value: 116, known: 1, unknown: 0 }],
    ['W-2', [prompt(first), prompt(first), { ...result(100, 1), attempt: first }, prompt(first), { ...result(200, 2), attempt: first }], { value: 116 + 217, known: 2, unknown: 0 }],
    ['W-3', [prompt(first), prompt(first), prompt(second), prompt(second), { ...result(100, 1), attempt: second }], { value: 116, known: 1, unknown: 1 }],
    ['W-4', [prompt(), prompt(), result(100, 1)], { value: 116, known: 1, unknown: 1 }],
  ];
  for (const [name, records] of cases) {
    await makeJob(jobs, 'app', name, job('app', name));
    for (const record of records) {
      await event(jobs, 'app', name, on('2026-11-03'), record);
    }
    await event(jobs, 'app', name, on('2026-11-04'), merged);
  }
  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  assert.deepEqual(cases.map(([name]) => [name, ticketOf(payload, `app/${name}`).claude_tokens]), cases.map(([name, , expected]) => [name, expected]));
});

test('user_action: a Say now or at its state change\'s time and a Settle at its ledger time, without text; a failed append is one fixed line, marks the job\'s gap and never throws', async () => {
  const env = await newEnv('goals-user-action');
  const dirs = { ok: join(env.state, 'ok'), failing: join(env.state, 'failing'), linked: join(env.state, 'linked') };
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true });
  }
  const appended: EventRecord[] = [];
  const store = { dir: () => dirs.ok, appendEvent: async (_workspace: string, _ticket: string, record: EventRecord) => void appended.push(record) };
  await recordSay(store, 'app', 'T-1', 2);
  await recordSay(store, 'app', 'T-1', 2, on('2026-11-01'));
  const ledger = [entry('R1', 'claude', { decision: 'fix', note: 'secret words', at: on('2026-11-02') }), entry('R2', 'claude', null)];
  await recordSettle(store, 'app', 'T-1', 2, ledger, 'R1');
  await recordSettle(store, 'app', 'T-1', 2, ledger, 'R2');
  assert.equal(appended.length, 3);
  assert.deepEqual({ ...appended[0], ts: 'x' }, { ts: 'x', iteration: 2, type: 'user_action', action: 'say' });
  assert.deepEqual(appended[1], { ts: on('2026-11-01'), iteration: 2, type: 'user_action', action: 'say' });
  assert.deepEqual(appended[2], { ts: on('2026-11-02'), iteration: 2, type: 'user_action', action: 'settle', id: 'R1', decision: 'fix' });
  assert.ok(!JSON.stringify(appended).includes('secret'));
  await assert.rejects(readFile(join(dirs.ok, USER_ACTION_GAP_FILE)), { code: 'ENOENT' });
  // The gap file of a job whose appends fail: one text-free line per action. Another job's gap file
  // is a symbolic link: not written through, and a second fixed line says so.
  await symlink(join(dirs.ok, 'elsewhere'), join(dirs.linked, USER_ACTION_GAP_FILE));
  const lines: string[] = [];
  const logged = mock.method(console, 'error', (line: string) => void lines.push(line));
  try {
    const appendEvent = async (): Promise<void> => { throw new Error('disk full /srv/x'); };
    await recordSay({ dir: () => dirs.failing, appendEvent }, 'app', 'T-1', 1, on('2026-11-03'));
    await recordSettle({ dir: () => dirs.failing, appendEvent }, 'app', 'T-1', 1, ledger, 'R1');
    await recordSay({ dir: () => dirs.linked, appendEvent }, 'app', 'T-2', 1);
  } finally {
    logged.mock.restore();
  }
  assert.deepEqual(lines, [userActionGapLine('app', 'T-1', 'say'), userActionGapLine('app', 'T-1', 'settle'), userActionGapLine('app', 'T-2', 'say'), userActionUnmarkedLine('app', 'T-2', 'say')]);
  assert.equal(lines[0], 'user actions: app/T-1: say: the action could not be recorded; it went on all the same');
  const gap = (await readFile(join(dirs.failing, USER_ACTION_GAP_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(gap, [{ ts: on('2026-11-03'), action: 'say' }, { ts: on('2026-11-02'), action: 'settle' }]);
  await assert.rejects(readFile(join(dirs.ok, 'elsewhere')), { code: 'ENOENT' });
});

const userActions = async (env: { state: string }, ticket: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(new JobStore(env.state).eventsPath('app', ticket), 'utf8')).split('\n').filter((line) => line.includes('"user_action"')).map((line) => JSON.parse(line));

test('the runner records the user\'s Settle (at the ledger\'s time, with its id and decision) and a Say, never their text', async () => {
  const env = await newEnv('goals-settle', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'goals-settle-repo', false);
  await putTask(env, repo, 'U-1', 'Greet the reader');
  const fix = { verdict: 'fix', summary: 'Wrong.', items: [{ path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' }], accepted_sensitive: [] };
  const clean = { verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [] };
  const mr = ['feat(U-1): Greet the reader', '', '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', ''].join('\n');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '## Fix 1 items\n| R1 | escalated | English or German? |' },
    { write: { '.software-factory/U-1.mr.md': mr }, text: 'prepared' },
    { delayMs: LONG },
  ]);
  await reviewScript(env, [{ output: fix }, { output: clean }, { output: clean }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'U-1' });
    await waitFor(served, 'U-1', 'needs_human', 2);
    const settled = await runCli(env, ['settle', 'app', 'U-1', 'R1', 'accept', 'SECRET-NOTE']);
    assert.equal(settled.code, 0, settled.stderr);
    const ready = await waitFor(served, 'U-1', 'ready_for_human_review', 2);
    const at = (await new JobStore(env.state).readLedger('app', 'U-1'))[0]!.settled!.at;
    // The Settle is a command of the workflow: its event names the command's continuation and its own effect in it.
    const settles = await userActions(env, 'U-1');
    const { continuation, ...settle } = settles[0]!;
    assert.equal(settles.length, 1);
    assert.deepEqual(settle, { ts: at, iteration: 2, type: 'user_action', action: 'settle', id: 'R1', decision: 'accept', effect: 'event:user_action/settle/R1' });
    assert.match(String(continuation), /^command:settle:\d{8}T\d{9}Z-[0-9a-f]+$/);
    assert.equal(ready.iteration, 2);
    assert.equal((await runCli(env, ['say', 'app', 'U-1', 'SECRET-SAY', 'add', 'b'])).code, 0);
    await turnsStarted(env, 4);
    const actions = await userActions(env, 'U-1');
    assert.deepEqual(actions.map((record) => [record.action, record.iteration]), [['settle', 2], ['say', 2]]);
    assert.ok(!JSON.stringify(actions).includes('SECRET'));
    // The Say moved the job out of ready_for_human_review: it is recorded at that change's time, its decision row's.
    const rows = (await readFile(join(new JobStore(env.state).dir('app', 'U-1'), 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { action: string; ts: string });
    assert.deepEqual(rows.filter((row) => row.action === 'say').map((row) => row.ts), [actions[1]!.ts]);
  } finally {
    await stop(served);
  }
});

test('the runner records a Resume with a message as a Say, and none for a Resume without one', async () => {
  const env = await newEnv('goals-resume');
  const repo = await newRepo(env, 'goals-resume-repo', false);
  await putTask(env, repo, 'U-2', 'With a message');
  await putTask(env, repo, 'U-3', 'Without a message');
  await script(env, [{ delayMs: LONG }, { write: { 'a.txt': 'a\n' } }, { delayMs: LONG }, { write: { 'b.txt': 'b\n' } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'U-2' });
    await turnsStarted(env, 1);
    // Claimed with its Say and Settle recorded as user_action events.
    assert.equal((await new JobStore(env.state).read('app', 'U-2'))!.user_actions, true);
    assert.equal((await runCli(env, ['pause', 'app', 'U-2'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'U-2', 'SECRET', 'go', 'on'])).code, 0);
    await waitFor(served, 'U-2', 'awaiting_review', 1);
    const said = await userActions(env, 'U-2');
    assert.deepEqual(said.map((record) => [record.type, record.action, record.iteration]), [['user_action', 'say', 0]]);
    assert.ok(!JSON.stringify(said).includes('SECRET'));

    await call(served, 'start', { workspace: 'app', ticket: 'U-3' });
    await turnsStarted(env, 3);
    assert.equal((await runCli(env, ['pause', 'app', 'U-3'])).code, 0);
    assert.equal((await runCli(env, ['resume', 'app', 'U-3'])).code, 0);
    await waitFor(served, 'U-3', 'awaiting_review', 1);
    assert.deepEqual(await userActions(env, 'U-3'), []);
  } finally {
    await stop(served);
  }
});

// A landing mark of merge request number, with the host's merge time when given.
const landed = (number: number, mergedAt?: string): Record<string, unknown> => ({ ...merged, number, url: `https://github.com/acme/app/pull/${number}`, ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}) });
const mrKey = (number: number): string => `github:github.com/acme/app#${number}`;
// A findings record of a run (its created_at) and landing (its time).
const snapshot = (createdAt: string, landedAt: string, number: number, status: FindingsRecord['status'], roots: string[] = []): FindingsRecord => ({
  version: 1, created_at: createdAt, mr_key: mrKey(number), observed_at: landedAt, cutoff: landedAt, attempts: status === 'pending' ? 0 : 1, attempted_at: null, status,
  roots: roots.map((id) => ({ id, created_at: landedAt })),
});
// The bug links of a ticket, as sf bug link writes them (or any text).
async function bugLinks(state: string, workspace: string, ticket: string, content: unknown): Promise<void> {
  await mkdir(join(state, 'tickets', workspace, ticket), { recursive: true });
  await writeFile(join(state, 'tickets', workspace, ticket, 'bug-links.json'), typeof content === 'string' ? content : JSON.stringify(content));
}
const bug = (id: string, reportedAt: string, createdAt: string, landedAt: string): Record<string, unknown> => ({ bug_id: id, reported_at: reportedAt, selector: 'T', created_at: createdAt, landed_at: landedAt, mr_key: null });

test('Goals groups Tasks by their first recorded landing, including archived runs, whatever engine a run had: a Task counts once with the cost of every run until then, a later run stays out, and the answer names no engine', async () => {
  const env = await newEnv('goals-engines');
  const jobs = new JobStore(env.state);
  const engine = (record: Job, value: 'classic' | 'workflow'): Job => ({ ...record, engine: value }) as Job;
  // E-1: the first landing is in the archived classic record, Tuesday.
  await makeJob(jobs, 'app', 'E-1.20261103T120000Z', engine(job('app', 'E-1', { state: 'aborted', points: 2, created_at: on('2026-11-02', '09:00') }), 'classic'), [1]);
  await event(jobs, 'app', 'E-1.20261103T120000Z', on('2026-11-03'), merged);
  await makeJob(jobs, 'app', 'E-1', engine(job('app', 'E-1', { points: 2, created_at: on('2026-11-04', '09:00') }), 'workflow'), [5]);
  await event(jobs, 'app', 'E-1', on('2026-11-05'), onTarget);
  // E-2: the first landing is in the archived workflow record, Tuesday.
  await makeJob(jobs, 'app', 'E-2.20261103T120000Z', engine(job('app', 'E-2', { state: 'aborted', points: 1, created_at: on('2026-11-02', '10:00') }), 'workflow'), [2]);
  await event(jobs, 'app', 'E-2.20261103T120000Z', on('2026-11-03', '13:00'), merged);
  await makeJob(jobs, 'app', 'E-2', engine(job('app', 'E-2', { points: 1, created_at: on('2026-11-09', '09:00') }), 'classic'), [9]);
  await event(jobs, 'app', 'E-2', on('2026-11-10'), onTarget);
  // E-3: no engine field.
  await makeJob(jobs, 'app', 'E-3', job('app', 'E-3', { points: 3, created_at: on('2026-11-03', '09:00') }), [3]);
  await event(jobs, 'app', 'E-3', on('2026-11-04'), onTarget);
  // E-4: workflow, one point, the next week; E-5: workflow without points.
  await makeJob(jobs, 'app', 'E-4', engine(job('app', 'E-4', { points: 1, created_at: on('2026-11-09', '10:00') }), 'workflow'), [2]);
  await event(jobs, 'app', 'E-4', on('2026-11-10', '13:00'), onTarget);
  await makeJob(jobs, 'app', 'E-5', engine(job('app', 'E-5', { created_at: on('2026-11-03', '10:00') }), 'workflow'), [4]);
  await event(jobs, 'app', 'E-5', on('2026-11-04', '13:00'), onTarget);

  // E-6: a classic run that was aborted, then a workflow run that landed first; a third run came later.
  await makeJob(jobs, 'app', 'E-6.20261104T080000Z', engine(job('app', 'E-6', { state: 'aborted', points: 2, created_at: on('2026-11-03', '11:00') }), 'classic'), [4]);
  await makeJob(jobs, 'app', 'E-6.20261106T080000Z', engine(job('app', 'E-6', { points: 2, created_at: on('2026-11-04', '11:00') }), 'workflow'), [6]);
  await event(jobs, 'app', 'E-6.20261106T080000Z', on('2026-11-05', '14:00'), onTarget);
  await makeJob(jobs, 'app', 'E-6', engine(job('app', 'E-6', { points: 2, created_at: on('2026-11-06', '09:00') }), 'workflow'), [50]);
  await event(jobs, 'app', 'E-6', on('2026-11-10', '14:00'), onTarget);

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: null });
  assert.deepEqual(payload.weeks.map((week) => [week.week, week.tickets.map((ticket) => [ticket.ticket, ticket.runs, ticket.claude_usd.value])]), [
    ['2026-11-09', [['E-4', 1, 2]]], ['2026-11-02', [['E-1', 1, 1], ['E-2', 1, 2], ['E-3', 1, 3], ['E-5', 1, 4], ['E-6', 2, 10]]],
  ]);
  const [late, early] = payload.weeks;
  assert.deepEqual([early!.completed, early!.pointed, early!.points, late!.completed, payload.coverage.completed], [5, 4, 8, 1, 6]);
  assert.deepEqual(early!.claude_usd, { sum: 16, points: 8, tasks: 4, per_point: 2, covered: 0.8, partial: 0, unknown: 0, unpointed: 1 });
  assert.deepEqual(late!.claude_usd, { sum: 2, points: 1, tasks: 1, per_point: 2, covered: 1, partial: 0, unknown: 0, unpointed: 0 });
  assert.doesNotMatch(JSON.stringify(payload), /"engines?"/);
});

test('findings of human MR reviews and linked bugs per week: complete records covered with each merge request\'s root once, pending and every kind of gap; links in (merged_at, merged_at + 720 h], malformed files as gaps; mature, immature and unknown weeks; the first run\'s landing only; the workspace filter', async () => {
  const env = await newEnv('goals-delivery');
  const jobs = new JobStore(env.state);
  // One run of a Task: its directory, created_at, landing mark (at ts) and optional record.
  const land = async (workspace: string, name: string, createdAt: string, ts: string, mark: Record<string, unknown>, record?: FindingsRecord | string): Promise<void> => {
    const ticket = name.split('.')[0]!;
    await makeJob(jobs, workspace, name, job(workspace, ticket, { created_at: createdAt }));
    await event(jobs, workspace, name, ts, mark);
    if (typeof record === 'string') {
      await writeFile(join(jobs.root, workspace, name, FINDINGS_FILE), record);
    } else if (record !== undefined) {
      await writeFindings(join(jobs.root, workspace, name), record);
    }
  };
  const created = on('2026-10-05', '09:00');
  const at = on('2026-10-06', '10:00');
  const mergedAt = '2026-10-06T07:00:00Z';
  // The week of 2026-10-05: M-1 to M-3 covered (M-1 and M-2 of the same merge request, one root
  // shared), M-4 archived without a record, M-5 with a malformed one, M-6 with another run's, M-7
  // a gap, M-8 with one of the same run and time but another merge request's; every merge time
  // known and every window over: mature.
  await land('app', 'M-1.20261006T100000Z', created, at, landed(1, mergedAt), snapshot(created, at, 1, 'complete', ['diff-1', 'review-2']));
  await land('app', 'M-2.20261006T100000Z', created, at, landed(1, mergedAt), snapshot(created, at, 1, 'complete', ['review-2', 'conversation-3']));
  await land('app', 'M-3.20261006T100000Z', created, at, landed(2, mergedAt), snapshot(created, at, 2, 'complete', ['diff-1']));
  await land('app', 'M-4.20261006T100000Z', created, at, landed(3, mergedAt));
  await land('app', 'M-5.20261006T100000Z', created, at, landed(4, mergedAt), '{"version":1');
  await land('app', 'M-6.20261006T100000Z', created, at, landed(5, mergedAt), snapshot(on('2026-10-04'), at, 5, 'complete', ['diff-9']));
  await land('app', 'M-7.20261006T100000Z', created, at, landed(6, mergedAt), snapshot(created, at, 6, 'gap'));
  await land('app', 'M-8.20261006T100000Z', created, at, landed(8, mergedAt), snapshot(created, at, 9, 'complete', ['diff-88']));
  const window = Date.parse(mergedAt) + 720 * 3600 * 1000;
  await bugLinks(env.state, 'app', 'M-1', {
    version: 1, links: [
      bug('jira:1', mergedAt, created, at), bug('jira:2', '2026-10-06T07:00:00.001Z', created, at), bug('jira:3', new Date(window).toISOString(), created, at),
      bug('jira:4', new Date(window + 1).toISOString(), created, at), bug('jira:5', '2026-10-07T00:00:00Z', on('2026-10-01'), at),
    ],
  });
  // An entry linked late (written long after the report) counts by its report time.
  await bugLinks(env.state, 'app', 'M-2', { version: 1, links: [bug('github:7', '2026-10-20T00:00:00+02:00', created, at)] });

  // The week of 2026-10-12: F-1 first landed in its older run (its record counts, not the newer
  // run's); F-2's two runs landed at the same time (the newer run's record counts); U-1's merge
  // time is unknown: the week's maturity is unknown.
  await land('app', 'F-1.20261013T060000Z', on('2026-10-12', '09:00'), on('2026-10-13', '08:00'), landed(10, '2026-10-13T05:00:00Z'), snapshot(on('2026-10-12', '09:00'), on('2026-10-13', '08:00'), 10, 'complete', ['diff-1']));
  await land('app', 'F-1.20261015T060000Z', on('2026-10-14', '09:00'), on('2026-10-15', '08:00'), landed(11, '2026-10-15T05:00:00Z'), snapshot(on('2026-10-14', '09:00'), on('2026-10-15', '08:00'), 11, 'complete', ['diff-2', 'diff-3']));
  await land('app', 'F-2.20261013T070000Z', on('2026-10-12', '08:00'), on('2026-10-13', '09:00'), landed(12, '2026-10-13T05:00:00Z'), snapshot(on('2026-10-12', '08:00'), on('2026-10-13', '09:00'), 12, 'complete', ['diff-1']));
  await land('app', 'F-2.20261013T070001Z', on('2026-10-12', '09:30'), on('2026-10-13', '09:00'), landed(13, '2026-10-13T05:00:00Z'), snapshot(on('2026-10-12', '09:30'), on('2026-10-13', '09:00'), 13, 'complete', ['diff-4', 'diff-5']));
  await land('app', 'U-1.20261014T100000Z', on('2026-10-13'), on('2026-10-14'), onTarget);

  // The week of 2026-11-02: P-1 landed but not archived yet, no record: pending; P-2 pending; P-3
  // covered with no root, its links file malformed; a window still open: immature.
  await land('app', 'P-1', on('2026-11-02'), on('2026-11-03'), landed(20, '2026-11-03T08:00:00Z'));
  await land('app', 'P-2', on('2026-11-02'), on('2026-11-03'), landed(21), snapshot(on('2026-11-02'), on('2026-11-03'), 21, 'pending'));
  await land('app', 'P-3', on('2026-11-02'), on('2026-11-03'), landed(22, '2026-11-03T08:00:00Z'), snapshot(on('2026-11-02'), on('2026-11-03'), 22, 'complete'));
  await bugLinks(env.state, 'app', 'P-3', '{"version":1,"links":[{"bug_id":"BAD"}]}');

  // Another workspace's Task of the same name, its own record and links.
  await land('web', 'M-1.20261006T100000Z', created, at, landed(1, mergedAt), snapshot(created, at, 1, 'complete', ['diff-1', 'diff-8']));
  await bugLinks(env.state, 'web', 'M-1', { version: 1, links: [bug('jira:1', '2026-10-07T00:00:00Z', created, at)] });

  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
  const weekOf = (day: string): GoalsPayload['weeks'][number] => payload.weeks.find((entry) => entry.week === day)!;
  assert.deepEqual([weekOf('2026-10-05').human_mr_findings, weekOf('2026-10-05').recorded_linked_bugs], [
    { findings: 4, covered: 3, pending: 0, gaps: 5 }, { known: 3, merge_time_known: 8, link_gaps: 0, maturity: 'mature' },
  ]);
  assert.deepEqual([weekOf('2026-10-12').human_mr_findings, weekOf('2026-10-12').recorded_linked_bugs], [
    { findings: 3, covered: 2, pending: 0, gaps: 1 }, { known: 0, merge_time_known: 2, link_gaps: 0, maturity: 'unknown' },
  ]);
  assert.deepEqual([weekOf('2026-11-02').human_mr_findings, weekOf('2026-11-02').recorded_linked_bugs], [
    { findings: 0, covered: 1, pending: 2, gaps: 0 }, { known: 0, merge_time_known: 2, link_gaps: 1, maturity: 'immature' },
  ]);
  // A week without Tasks.
  assert.deepEqual([weekOf('2026-10-19').human_mr_findings, weekOf('2026-10-19').recorded_linked_bugs], [
    { findings: 0, covered: 0, pending: 0, gaps: 0 }, { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'unknown' },
  ]);
  const web = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'web' });
  assert.deepEqual([web.weeks.at(-1)!.human_mr_findings, web.weeks.at(-1)!.recorded_linked_bugs], [
    { findings: 2, covered: 1, pending: 0, gaps: 0 }, { known: 1, merge_time_known: 1, link_gaps: 0, maturity: 'mature' },
  ]);
  // Records and links add counts only: no root id, bug id or merge request in the payload.
  assert.doesNotMatch(JSON.stringify(payload), /diff-1|jira:|github:github\.com/);
});

test('a links file with an entry whose selector or key is malformed is a link gap, its entries no bugs; the same entry well formed counts', async () => {
  const env = await newEnv('goals-link-shapes');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'L-1', job('app', 'L-1', { created_at: on('2026-10-05') }));
  await event(jobs, 'app', 'L-1', on('2026-10-06'), landed(1, '2026-10-06T07:00:00Z'));
  const good = bug('jira:1', '2026-10-07T00:00:00Z', on('2026-10-05'), on('2026-10-06'));
  const linked = async (entry: Record<string, unknown>): Promise<GoalsPayload['weeks'][number]['recorded_linked_bugs']> => {
    await bugLinks(env.state, 'app', 'L-1', { version: 1, links: [good, entry] });
    const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
    return payload.weeks.find((week) => week.week === '2026-10-05')!.recorded_linked_bugs;
  };
  const second = { ...good, bug_id: 'jira:2' };
  assert.deepEqual(await linked({ ...second, selector: 'not a valid selector!' }), { known: 0, merge_time_known: 1, link_gaps: 1, maturity: 'mature' });
  assert.deepEqual(await linked({ ...second, mr_key: 'invalid' }), { known: 0, merge_time_known: 1, link_gaps: 1, maturity: 'mature' });
  assert.deepEqual(await linked({ ...second, selector: 'https://github.com/acme/app/pull/1', mr_key: null }), { known: 0, merge_time_known: 1, link_gaps: 1, maturity: 'mature' });
  assert.deepEqual(await linked({ ...second, mr_key: mrKey(1) }), { known: 2, merge_time_known: 1, link_gaps: 0, maturity: 'mature' });
});

test('a landing mark written with spaces in its JSON is a landing for Goals and for readLandings alike', async () => {
  const env = await newEnv('goals-spaced-landing');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'W-1', job('app', 'W-1', { created_at: on('2026-11-02') }));
  const mark = { ts: on('2026-11-03'), iteration: 1, ...landed(30, '2026-11-03T08:00:00Z') };
  await appendFile(jobs.eventsPath('app', 'W-1'), `${JSON.stringify(mark, null, 1).replace(/\n/g, '')}\n`);
  const read = await readLandings(jobs.eventsPath('app', 'W-1'));
  assert.deepEqual([read.status, read.landings.map((landing) => [landing.ts, landing.merged_at, landing.mr?.number])], ['read', [[on('2026-11-03'), '2026-11-03T08:00:00Z', 30]]]);
  const payload = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
  const week = payload.weeks.find((entry) => entry.week === '2026-11-02')!;
  assert.deepEqual([week.completed, week.human_mr_findings.pending, week.recorded_linked_bugs.merge_time_known], [1, 1, 1]);
});

test('readLandings: the marks of both types in the log\'s order, lines ended by \\r\\n or \\n, a last line without a newline too, an undated one told apart; a log of more than 4 MB gives the same as a short one; a link and a pipe are unreadable', { timeout: 60_000 }, async () => {
  const env = await newEnv('goals-landing-lines');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'W-2', job('app', 'W-2', { created_at: on('2026-11-02') }));
  const path = jobs.eventsPath('app', 'W-2');
  const marks = [
    '{"ts":"2026-11-03T00:00:00.000Z","type":"merge_request","mr_state":"merged","host":"github","number":1,"url":"https://x/1"}\r\n',
    '{"ts":"2026-11-04T00:00:00.000Z","type":"merged_on_target","mr_host":"github","mr":2,"mr_url":"https://x/2"}\n',
    // No marks: a merge request that is open, another event that names the type, and a torn line.
    '{"ts":"2026-11-05T00:00:00.000Z","type":"merge_request","mr_state":"open","host":"github","number":3,"url":"https://x/3"}\n',
    '{"ts":"2026-11-05T00:00:00.000Z","type":"text","text":"\\"type\\":\\"merge_request\\""}\n',
    '{"ts":"2026-11-05T00:00:00.000Z","type":"merge_request","mr_st\n',
    '{"ts":"not a time","type":"merged_on_target"}',
  ];
  await writeFile(path, marks.join(''));
  const read = await readLandings(path);
  assert.deepEqual(read, {
    status: 'read', undated: true, landings: [
      { ts: '2026-11-03T00:00:00.000Z', how: 'merge_request', merged_at: null, mr: { host: 'github', number: 1, url: 'https://x/1' } },
      { ts: '2026-11-04T00:00:00.000Z', how: 'merged_on_target', merged_at: null, mr: { host: 'github', number: 2, url: 'https://x/2' } },
    ],
  });
  // The same marks at the start, in the middle and at the end of a log of about 5 MB.
  const filler = '{"type":"text","text":"filler"}\n'.repeat(80_000);
  await writeFile(path, [marks[0], filler, ...marks.slice(1, 5), filler, marks[5]].join(''));
  assert.ok((await stat(path)).size > 4 * 1024 * 1024);
  assert.deepEqual(await readLandings(path), read);
  // A link to it and a pipe in its place are unreadable, and the pipe holds nothing up.
  await rename(path, `${path}.target`);
  await symlink(`${path}.target`, path);
  assert.deepEqual(await readLandings(path), { status: 'unreadable', landings: [], undated: false });
  await rm(path);
  execFileSync('mkfifo', [path]);
  assert.deepEqual(await readLandings(path), { status: 'unreadable', landings: [], undated: false });
});

test('firstLanding: the earliest mark by time; on a tie the newer run, then the first directory name, then the first mark of the log', () => {
  const mark = (ts: string, number: number) => ({ ts, how: 'merge_request' as const, merged_at: null, mr: { host: 'github' as const, number, url: `https://x/${number}` } });
  const runs = [
    { created_at: on('2026-11-01'), dir: 'T-1.b', landings: [mark(on('2026-11-03'), 1)] },
    { created_at: on('2026-11-02'), dir: 'T-1.c', landings: [mark(on('2026-11-03'), 2), mark(on('2026-11-03'), 3)] },
    { created_at: on('2026-11-02'), dir: 'T-1.a', landings: [mark(on('2026-11-04'), 4)] },
  ];
  assert.equal(firstLanding(runs)!.landing.mr!.number, 2);
  assert.equal(firstLanding([{ ...runs[1]!, dir: 'T-1.d' }, { ...runs[1]!, dir: 'T-1.c', landings: [mark(on('2026-11-03'), 5)] }])!.landing.mr!.number, 5);
  assert.equal(firstLanding([runs[2]!, { ...runs[0]!, landings: [mark(on('2026-11-02'), 6)] }])!.landing.mr!.number, 6);
  assert.equal(firstLanding([{ ...runs[0]!, landings: [] }]), undefined);
});

test('linked bugs never move to a later run: with the first run beyond the scan, the later run\'s landing counts only its own links; a later window end makes the week immature at generated_at', async () => {
  const env = await newEnv('goals-delivery-scan');
  const jobs = new JobStore(env.state);
  await makeJob(jobs, 'app', 'S-1.20261002T100000Z', job('app', 'S-1', { created_at: on('2026-10-01') }));
  await event(jobs, 'app', 'S-1.20261002T100000Z', on('2026-10-02'), landed(1, '2026-10-02T08:00:00Z'));
  await makeJob(jobs, 'app', 'S-1.20261104T100000Z', job('app', 'S-1', { created_at: on('2026-11-03') }));
  await event(jobs, 'app', 'S-1.20261104T100000Z', on('2026-11-04'), landed(2, '2026-11-04T08:00:00Z'));
  await bugLinks(env.state, 'app', 'S-1', {
    version: 1, links: [bug('jira:1', '2026-11-05T00:00:00Z', on('2026-10-01'), on('2026-10-02')), bug('jira:2', '2026-11-06T00:00:00Z', on('2026-11-03'), on('2026-11-04'))],
  });
  // Only the newest run is scanned: its landing is the Task's first in the scan.
  const scanned = await new Goals(env.state, jobs, { now: () => NOW, maxJobs: 1 }).compute({ workspace: null });
  assert.equal(scanned.notes.truncated, 1);
  const week = scanned.weeks.find((entry) => entry.week === '2026-11-02')!;
  assert.deepEqual(week.recorded_linked_bugs, { known: 1, merge_time_known: 1, link_gaps: 0, maturity: 'immature' });
  // Both scanned: the first run's landing, its own link; its window is over.
  const full = await new Goals(env.state, jobs, { now: () => new Date('2026-12-10T00:00:00Z') }).compute({ workspace: null });
  assert.deepEqual(full.weeks.find((entry) => entry.week === '2026-09-28')!.recorded_linked_bugs, { known: 0, merge_time_known: 1, link_gaps: 0, maturity: 'mature' });
});

test('the shared scan (src/budget-calibration-records.ts): at a fixed clock the weekly output, the overview, the coverage and the notes stay the same whatever a run\'s checkpoint holds; only the calibration reads it', async () => {
  const env = await newEnv('goals-scan-parity');
  const jobs = new JobStore(env.state);
  // Two landed runs a week apart, one still running (never scanned), one unreadable directory.
  await makeJob(jobs, 'app', 'P-1', job('app', 'P-1', { points: 3 }), [1.5]);
  await event(jobs, 'app', 'P-1', on('2026-11-04'), onTarget);
  await makeJob(jobs, 'app', 'P-2', job('app', 'P-2', { points: 3, created_at: on('2026-11-08', '09:00') }), [2]);
  await event(jobs, 'app', 'P-2', on('2026-11-10'), onTarget);
  await makeJob(jobs, 'app', 'P-3', job('app', 'P-3', { state: 'working' }), [1]);
  await mkdir(join(jobs.root, 'app', 'P-4'), { recursive: true });
  const compute = (): Promise<GoalsPayload> => new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
  const { generated_at: _at, budget_calibration: before, ...plain } = await compute();
  assert.deepEqual([plain.coverage.completed, plain.notes], [2, { truncated: 0, unreadable: 1, events_skipped: 0 }]);
  // A checkpoint that cannot be verified beside P-1: the calibration counts it, nothing else does.
  await writeFile(join(jobs.dir('app', 'P-1'), 'workflow.checkpoint.json'), '{}');
  const { generated_at: _again, budget_calibration: after, ...same } = await compute();
  assert.deepEqual(same, plain);
  assert.deepEqual([before!.coverage.unreadable, after!.coverage.unreadable], [1, 2]);
  // The scan limit truncates the newest-first runs the same way for both.
  const limited = await new Goals(env.state, jobs, { now: () => NOW, maxJobs: 1 }).compute({ workspace: 'app' });
  assert.deepEqual([limited.notes.truncated, limited.budget_calibration!.coverage.truncated, limited.coverage.completed], [2, 2, 1]);
});

test('a completed run is no delivery: one of a ticket that landed already, and one of a ticket that never landed, leave every number of the deliveries and of the calibration as it was', async () => {
  const env = await newEnv('goals-completed-run');
  const jobs = new JobStore(env.state);
  // P-1 landed in its archived run, P-2 a week later.
  await makeJob(jobs, 'app', 'P-1.20261105T100000Z', job('app', 'P-1', { points: 3 }), [1.5]);
  await event(jobs, 'app', 'P-1.20261105T100000Z', on('2026-11-04'), onTarget);
  await makeJob(jobs, 'app', 'P-2', job('app', 'P-2', { points: 2, created_at: on('2026-11-08', '09:00') }), [2]);
  await event(jobs, 'app', 'P-2', on('2026-11-10'), onTarget);
  const compute = async (): Promise<Omit<GoalsPayload, 'generated_at'>> => {
    const { generated_at: _at, ...payload } = await new Goals(env.state, jobs, { now: () => NOW }).compute({ workspace: 'app' });
    return payload;
  };
  const before = await compute();
  assert.deepEqual([before.coverage.completed, ticketOf(before as GoalsPayload, 'app/P-1').landed_at], [2, on('2026-11-04')]);
  for (const [ticket, points] of [['P-1', 3], ['P-9', 5]] as const) {
    await makeJob(jobs, 'app', ticket, job('app', ticket, { points, state: 'completed', created_at: on('2026-11-09', '09:00'), updated_at: on('2026-11-09') }), [40]);
    await event(jobs, 'app', ticket, on('2026-11-09'), { state: { from: 'running_step', to: 'completed' } });
  }
  assert.deepEqual(await compute(), before);
});
