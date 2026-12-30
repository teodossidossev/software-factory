// The unified review results on the job page: the server's job detail (src/dashboard-payloads.ts)
// carries them, none for a legacy job without sidecars and only the valid ones beside a malformed
// file; and the page's Review results section (web/review-results.ts, under node:vm against the fake
// page of test/support/fake-dom.ts) groups them by step, the Task check as ticket-level, each
// attempt with its iteration, status, findings by severity and measurements, folded by default and
// hidden for a job without any; an e2e attempt's summary, screenshots (served as image/png),
// exclusions and omissions, and their refusals; the paired screenshots (SF-397) after the last
// review, each case's Base, Change and Diff and the failed cases, a capture without pairs, their PNGs
// served as image/png, the live refresh on their events and the current result's confirmation; an
// e2e attempt's comparison with its frozen target as "Baseline comparison", its redacted text
// served, a foreign one refused. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, link, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { startDashboard } from '../src/dashboard.js';
import { jobDetail, jobsPayload, NOW_TAIL_BYTES, ToolCallCounter } from '../src/dashboard-payloads.js';
import { freezeApprovedAcceptance } from '../src/ready-to-test.js';
import { taskSha256 } from '../src/task-file.js';
import { fixtureReply } from '../src/dashboard-fixtures.js';
import type { EventRecord, Job, JobStore } from '../src/jobs.js';
import { Redactor } from '../src/redact.js';
import { type E2eArtifacts, MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from '../src/e2e-artifacts.js';
import { comparisonText, type E2eBaselineComparison } from '../src/e2e-baseline-report.js';
import { OutputTail, recordCommandResult, saveDashboardScreenshots } from '../src/result-evidence.js';
import { commandClassic, recordCheckResult, writeResult, writeResultAt } from '../src/review-result-store.js';
import { type CommandOutcome, commandResult, metricsOf, type ResultEvidence, type ReviewResult, verdictResult, visualResult } from '../src/review-results.js';
import type { VisualCase } from '../src/visual-result.js';
import { recordOwnStep } from '../src/execution/review-result-hooks.js';
import { lineEntries, streamContext } from '../src/job-stream.js';
import { fileNames } from '../src/own-files.js';
import { ownStepEvent, type OwnStepOutcome } from '../src/own-step-result.js';
import { buildWorkflow, validateEffectiveWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1, workflowSnapshotDigest, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { type CommandJob, commandJob, type CommandVisit, fakeActions, fakeSetup, fetchRaw, openStream, type Reply, served, servedDetail, wav } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { type FakeElement, type FetchRequest, loadPage, type Page } from './support/fake-dom.js';

const STATIC_DIR = new URL('../../static/', import.meta.url);
process.env.TZ = 'Europe/Sofia';

const scrub = new Redactor({ cwd: '/wt' });
const START = '2026-12-11T10:15:00.123Z';
const END = '2026-12-11T10:16:30.623Z';

test('the job detail: a legacy job without sidecars has none and still loads; a malformed sidecar beside a valid one leaves only the valid one', async () => {
  await withDashboard('dash-results', fakeActions(), async (dashboard, { jobs, job }) => {
    const legacy = await jobDetail(jobs, job, true, fakeActions(), fakeSetup());
    assert.equal('review_results' in legacy, false);
    const reply = await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url));
    assert.equal(reply.status, 200);
    assert.equal('review_results' in JSON.parse(reply.body), false);

    const dir = jobs.iterationDir('app', 'T-1', 1);
    const written = await writeResult(join(dir, 'review.json'), START, (attempt) => verdictResult('claude_review', 1, { items: [{ path: 'README.md:1', problem: 'P.', expected: 'E.', severity: 'major' }] }, 'claude', metricsOf({ startedAt: START, endedAt: END, role: 'only' }, scrub), scrub, attempt));
    await writeFile(join(dir, 'review.result-20261211T101500000Z-ffffffff.json'), '{"schema_version": 1, "step": "claude_review"');
    await writeFile(join(dir, 'gate.result-20261211T101500001Z-fffffffe.json'), JSON.stringify({ schema_version: 9, step: 'codex_gate' }));
    const detail = await jobDetail(jobs, job, true, fakeActions(), fakeSetup());
    assert.deepEqual((detail.review_results ?? []).map((result) => [result.step, result.iteration, result.status, written.endsWith(`review.result-${result.attempt}.json`)]), [['claude_review', 1, 'findings', true]]);
    // The rest of the detail is there as before.
    assert.deepEqual([detail.iterations.length, detail.job.ticket, detail.last_review], [1, 'T-1', null]);
    const again = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body);
    assert.equal(again.review_results.length, 1);
  });
  // A job before its first iteration, with nothing on disk but job.json.
  const { jobs, job } = await fixture('dash-results-empty');
  await mkdir(join(jobs.root, '..', 'checks'), { recursive: true });
  assert.equal((await jobDetail(jobs, { ...job, ticket: 'T-0', iteration: 0 }, true, fakeActions(), fakeSetup())).review_results, undefined);
});

test('the live updates: a Task check of the job\'s ticket that ended (refreshSetup with the ticket) sends the open job page its detail with the new result; a page of another job gets none', async () => {
  await withDashboard('dash-results-live', fakeActions(), async (dashboard, { jobs }) => {
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal('review_results' in (await followed.next('job')), false);
    const board = await openStream(new URL('api/stream', dashboard.url));
    await board.opened();
    const boardFrom = board.events.length;
    const checks = join(jobs.root, '..', 'checks', 'app', 'T-1');
    await mkdir(checks, { recursive: true });
    const record = { workspace: 'app', ticket: 'T-1', sha256: 'a'.repeat(64), commit: null, status: 'checked' as const, output: { paraphrase: 'P.', findings: [], files: [], verdict: 'ready' as const }, error: null, model: null, cost_usd: null, started_at: START, ended_at: END };
    await recordCheckResult(join(jobs.root, '..'), join(checks, `${'a'.repeat(16)}.json`), record, 'ready');
    dashboard.refreshSetup(['app', 'T-1']);
    // The next job event after the first: the detail sent by the refresh.
    const sent = await followed.next('job');
    assert.deepEqual((sent.review_results as Array<{ step: string; status: string }>).map((result) => [result.step, result.status]), [['task_check', 'pass']]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(board.events.slice(boardFrom).map((item) => item.event).filter((event) => event !== 'event' && event !== 'entries').sort(), ['tickets', 'workspaces']);
    followed.close();
    board.close();
  });
});

// A tests attempt of app/T-1 on iteration (its sidecar beside tests-<iteration>.json) whose command
// printed output; the result as read back.
async function testsAttempt(jobs: JobStore, iteration: number, output: string, startedAt = START): Promise<ReviewResult> {
  const tail = new OutputTail();
  tail.push(Buffer.from(output));
  const stateDir = join(jobs.root, '..');
  const passed: CommandOutcome = { status: 'pass', reason: null, classicReason: null, reusedFrom: null };
  await recordCommandResult({ workspace: 'app', ticket: 'T-1', stateDir, cwd: '/wt' }, { step: 'tests', jobDir: jobs.dir('app', 'T-1'), iteration, startedAt, output: tail },
    (s, id, files) => commandResult('tests', iteration, passed, files, { startedAt, endedAt: END }, s, id));
  const found = (await readdir(jobs.dir('app', 'T-1'))).filter((name) => name.startsWith(`tests-${iteration}.result-`)).sort().at(-1)!;
  return JSON.parse(await readFile(join(jobs.dir('app', 'T-1'), found), 'utf8')) as ReviewResult;
}

const evidenceUrl = (base: URL, result: ReviewResult, path = result.evidence[0]!.path, ticket = 'T-1'): URL =>
  new URL(`api/jobs/app/${ticket}/evidence?attempt=${encodeURIComponent(result.attempt)}&path=${encodeURIComponent(path)}`, base);

test('the evidence GET: a listed log of the job\'s attempt is one click away as text/plain; unauthenticated, unlisted, stale, linked, another job\'s and malformed requests are an empty 404', async () => {
  await withDashboard('dash-evidence', fakeActions(), async (dashboard, { jobs }) => {
    const result = await testsAttempt(jobs, 1, 'all 12 passed\n');
    const ok = await fetchRaw(evidenceUrl(dashboard.url, result));
    assert.deepEqual([ok.status, ok.headers['content-type'], ok.headers['x-content-type-options'], ok.body], [200, 'text/plain; charset=utf-8', 'nosniff', 'all 12 passed\n']);
    const refusedWith = async (url: URL | string): Promise<void> => {
      const reply = await fetchRaw(url);
      assert.deepEqual([reply.status, reply.body], [404, ''], String(url));
    };
    // Without the token's path (and its cookie): not served.
    await refusedWith(new URL(`/api/jobs/app/T-1/evidence?attempt=${result.attempt}&path=${encodeURIComponent(result.evidence[0]!.path)}`, dashboard.url));
    const folder = join(jobs.dir('app', 'T-1'), 'evidence', 'tests', result.attempt);
    await writeFile(join(folder, 'other.log'), 'not listed\n');
    await refusedWith(evidenceUrl(dashboard.url, result, `evidence/tests/${result.attempt}/other.log`));
    await refusedWith(evidenceUrl(dashboard.url, result, `evidence/tests/${result.attempt}/../${result.attempt}/output.log`));
    await refusedWith(evidenceUrl(dashboard.url, result, '../../T-0/job.json'));
    await refusedWith(new URL(`${evidenceUrl(dashboard.url, result).href}&path=x`));
    await refusedWith(new URL(`${evidenceUrl(dashboard.url, result).href}&extra=1`));
    await refusedWith(new URL('api/jobs/app/T-1/evidence', dashboard.url));
    await refusedWith(evidenceUrl(dashboard.url, { ...result, attempt: '20261211T101500123Z-00000000' }));
    // Another job's route does not reach this job's attempt.
    await refusedWith(evidenceUrl(dashboard.url, result, result.evidence[0]!.path, 'T-0'));
    // Stale: an attempt of an iteration past the job's (1).
    const ahead = await testsAttempt(jobs, 2, 'from a later iteration\n', END);
    await refusedWith(evidenceUrl(dashboard.url, ahead));
    // A link in place of the listed log.
    const outside = join(jobs.root, '..', 'outside.log');
    await writeFile(outside, 'outside the job\n');
    await rm(join(folder, 'output.log'));
    await symlink(outside, join(folder, 'output.log'));
    await refusedWith(evidenceUrl(dashboard.url, result));
  });
});

test('the evidence GET with run (the ready-to-test links): the same bytes for the job\'s run; the legacy URL without it still served; another run, a repeated run or key, an extra key and an unsafe path are an empty 404', async () => {
  await withDashboard('dash-evidence-run', fakeActions(), async (dashboard, { jobs, job }) => {
    const result = await testsAttempt(jobs, 1, 'all 3 passed\n');
    const withRun = (url: URL, run: string = job.created_at): URL => new URL(`${url.href}&run=${encodeURIComponent(run)}`);
    const ok = await fetchRaw(withRun(evidenceUrl(dashboard.url, result)));
    assert.deepEqual([ok.status, ok.headers['content-type'], ok.body], [200, 'text/plain; charset=utf-8', 'all 3 passed\n']);
    // The run first, the key order does not matter.
    const first = await fetchRaw(new URL(`api/jobs/app/T-1/evidence?run=${encodeURIComponent(job.created_at)}&attempt=${encodeURIComponent(result.attempt)}&path=${encodeURIComponent(result.evidence[0]!.path)}`, dashboard.url));
    assert.deepEqual([first.status, first.body], [200, 'all 3 passed\n']);
    assert.deepEqual(await fetchRaw(evidenceUrl(dashboard.url, result)).then((reply) => [reply.status, reply.body]), [200, 'all 3 passed\n']);
    const refusedWith = async (url: URL): Promise<void> => {
      const reply = await fetchRaw(url);
      assert.deepEqual([reply.status, reply.body], [404, ''], String(url));
    };
    await refusedWith(withRun(evidenceUrl(dashboard.url, result), '2026-11-01T10:00:00.001Z'));
    await refusedWith(withRun(evidenceUrl(dashboard.url, result), ''));
    await refusedWith(withRun(withRun(evidenceUrl(dashboard.url, result))));
    await refusedWith(new URL(`${withRun(evidenceUrl(dashboard.url, result)).href}&extra=1`));
    await refusedWith(new URL(`${withRun(evidenceUrl(dashboard.url, result)).href}&attempt=${result.attempt}`));
    await refusedWith(withRun(evidenceUrl(dashboard.url, result, `evidence/tests/${result.attempt}/../${result.attempt}/output.log`)));
    await refusedWith(withRun(evidenceUrl(dashboard.url, result, '../../T-0/job.json')));
    await refusedWith(new URL(`api/jobs/app/T-1/evidence?run=${encodeURIComponent(job.created_at)}`, dashboard.url));
  });
});

// A PNG of size bytes: the signature, then pixels of fill.
const png = (size: number, fill = 0x33): Buffer => Buffer.concat([PNG_SIGNATURE, Buffer.alloc(size - PNG_SIGNATURE.length, fill)]);

// An e2e attempt of app/T-1 on iteration 1 whose runner left a summary, a screenshot and exclusions
// (report); the result as read back.
async function e2eAttempt(jobs: JobStore, report: E2eArtifacts, startedAt = START): Promise<ReviewResult> {
  const tail = new OutputTail();
  tail.push(Buffer.from('e2e output\n'));
  const failed: CommandOutcome = { status: 'fail', reason: 'exit 1', classicReason: null, reusedFrom: null };
  await recordCommandResult({ workspace: 'app', ticket: 'T-1', stateDir: join(jobs.root, '..'), cwd: '/wt' }, { step: 'e2e', jobDir: jobs.dir('app', 'T-1'), iteration: 1, startedAt, output: tail, artifacts: report },
    (s, id, files) => commandResult('e2e', 1, failed, files, { startedAt, endedAt: END }, s, id));
  const found = (await readdir(jobs.dir('app', 'T-1'))).filter((name) => name.startsWith('e2e-1.result-')).sort().at(-1)!;
  return JSON.parse(await readFile(join(jobs.dir('app', 'T-1'), found), 'utf8')) as ReviewResult;
}

test('the evidence GET of an e2e attempt: its summary as text/plain and its screenshot as image/png, byte for byte; another job\'s route, a stale or linked file, a PNG past 2 MiB and a request without the token are an empty 404', async () => {
  await withDashboard('dash-e2e-evidence', fakeActions(), async (dashboard, { jobs }) => {
    const pixels = png(1024, 0x80);
    const result = await e2eAttempt(jobs, { summary: '3 passing, 1 failing\n', screenshots: [{ index: 2, spec: 'login.cy.ts', png: pixels }], exclusions: ['known.cy.ts'], omissions: [] });
    const [, summary, shot] = result.evidence;
    assert.deepEqual([summary!.kind, shot!.kind, shot!.path.endsWith('/failed-2.png')], ['summary', 'screenshot', true]);
    const text = await fetchRaw(evidenceUrl(dashboard.url, result, summary!.path));
    assert.deepEqual([text.status, text.headers['content-type'], text.body], [200, 'text/plain; charset=utf-8', '3 passing, 1 failing\n']);
    const image = await fetchRaw(evidenceUrl(dashboard.url, result, shot!.path));
    assert.deepEqual([image.status, image.headers['content-type'], image.headers['x-content-type-options'], image.headers['content-disposition']], [200, 'image/png', 'nosniff', undefined]);
    assert.deepEqual(image.raw, pixels);
    const log = await fetchRaw(evidenceUrl(dashboard.url, result));
    assert.deepEqual([log.status, log.headers['content-type'], log.body], [200, 'text/plain; charset=utf-8', 'e2e output\n']);
    const refusedWith = async (url: URL | string): Promise<void> => {
      const reply = await fetchRaw(url);
      assert.deepEqual([reply.status, reply.body], [404, ''], String(url));
    };
    await refusedWith(new URL(`/api/jobs/app/T-1/evidence?attempt=${result.attempt}&path=${encodeURIComponent(shot!.path)}`, dashboard.url));
    await refusedWith(evidenceUrl(dashboard.url, result, shot!.path, 'T-0'));
    await refusedWith(evidenceUrl(dashboard.url, result, shot!.path.replace('failed-2.png', 'failed-1.png')));
    // A file the runner left but the result does not list.
    const folder = join(jobs.dir('app', 'T-1'), 'evidence', 'e2e', result.attempt);
    await writeFile(join(folder, 'video.mp4'), 'v');
    await refusedWith(evidenceUrl(dashboard.url, result, `evidence/e2e/${result.attempt}/video.mp4`));
    // Past the PNG bound, then a link in its place.
    await writeFile(join(folder, 'failed-2.png'), png(MAX_SCREENSHOT_BYTES + 1));
    await refusedWith(evidenceUrl(dashboard.url, result, shot!.path));
    await writeFile(join(folder, 'failed-2.png'), png(MAX_SCREENSHOT_BYTES));
    assert.equal((await fetchRaw(evidenceUrl(dashboard.url, result, shot!.path))).raw.length, MAX_SCREENSHOT_BYTES);
    await rm(join(folder, 'failed-2.png'));
    await symlink(join(folder, 'summary.txt'), join(folder, 'failed-2.png'));
    await refusedWith(evidenceUrl(dashboard.url, result, shot!.path));
  });
});

test('the live updates: an e2e event of the followed job (its result written before it) sends the open job page its detail with the summary, screenshot and exclusions', async () => {
  await withDashboard('dash-results-e2e-live', fakeActions(), async (dashboard, { jobs }) => {
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal('review_results' in (await followed.next('job')), false);
    const result = await e2eAttempt(jobs, { summary: 's\n', screenshots: [{ index: 1, spec: 'a.cy.ts', png: png(64) }], exclusions: ['k.cy.ts'], omissions: [{ kind: 'screenshot', reason: 'invalid' }] });
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'e2e', run: START, command: 'npm run e2e', outcome: 'failed', exit_code: 1, timed_out: false, duration_ms: 90_500, failed_tests: 1, tail: 'e2e output\n' });
    const sent = await followed.next('job');
    assert.deepEqual((sent.review_results as ReviewResult[]).map((each) => [each.step, each.attempt, each.status, each.evidence.map((entry) => entry.kind), each.exclusions, each.omissions]), [
      ['e2e', result.attempt, 'fail', ['log', 'summary', 'screenshot'], ['k.cy.ts'], [{ kind: 'screenshot', reason: 'invalid' }]],
    ]);
    followed.close();
  });
});

test('the live updates: a tests event of the followed job (its result written before it) sends the open job page its detail with the new attempt', async () => {
  await withDashboard('dash-results-tests-live', fakeActions(), async (dashboard, { jobs }) => {
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal('review_results' in (await followed.next('job')), false);
    const result = await testsAttempt(jobs, 1, 'ok\n');
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'tests', run: START, command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, duration_ms: 90_500, tail: 'ok\n' });
    const sent = await followed.next('job');
    assert.deepEqual((sent.review_results as ReviewResult[]).map((each) => [each.step, each.attempt, each.status, each.evidence.length]), [['tests', result.attempt, 'pass', 1]]);
    followed.close();
  });
});

// A job waiting for the user, as the server sends it.
function job() {
  return served({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', state: 'needs_human', iteration: 2, mr_attempts: 0,
    updated_at: '2026-11-01T10:05:00.000Z', created_at: '2026-11-01T10:00:00.000Z', error: { code: 'iteration_limit', message: 'Three Fix sections.' },
    prepared_commit: null, worktree: '/wt/T-1', fixes: 1, gate_fixes: 0, gate_tokens: 0, files: 0, undeclared: 0, deleted: 0, title: 'Demo',
  });
}

const metrics = (extra: Record<string, unknown> = {}) => ({ seconds: 90.5, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only', ...extra });
const finding = (severity: string, path: string | null, line: number | null, text: string, source = 'claude') => ({ severity, path, line, text, source });
const result = (step: string, attempt: string, iteration: number | null, status: string, findings: unknown[], extra: Record<string, unknown> = {}) =>
  ({ schema_version: 1, step, attempt, iteration, status, reason: null, classic_reason: null, reused_from: null, findings, omissions: [], evidence: [], metrics: metrics(extra) });

const RESULTS = [
  result('task_check', '20261210T090000000Z-00000001', null, 'findings', [finding('major', null, null, '[missing] Goal: A gap. Expected: Name it.'), finding('blocker', 'src/a.ts', 12, '[contradiction] It differs.', 'codex')],
    { role: 'primary', cost_usd: 0.42, model: 'opus', model_version: 'claude-opus-x', codex: metrics({ role: 'supplemental', tokens: { input: 10, cached_input: 4, output: 2 }, model: 'gpt-x', effort: 'high' }) }),
  result('claude_review', '20261211T101500123Z-00000002', 1, 'fail', [], { cost_usd: null }),
  result('codex_gate', '20261211T101500200Z-00000003', 1, 'pass', [finding('nit', 'README.md', null, 'A word.', 'codex')], { role: 'joint', tokens: { input: 1200, cached_input: 800, output: 90 }, model: 'gpt-x', effort: 'high' }),
  result('claude_review', '20261211T102000000Z-00000004', 2, 'findings', [finding('nit', 'src/b.ts', 3, 'Rename.'), finding('blocker', 'src/c.ts', 40, 'Guard **null**.')],
    { role: 'joint', cost_usd: 0.05, model: 'opus', model_version: 'claude-opus-x', effort: 'high' }),
];

// latest: the last visit of each step that left files.
function detail(results?: unknown[], latest?: Record<string, string>, lastReview: object | null = null) {
  const base = {
    job: job(), iterations: [], mr: false, gate: true, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }], last_review: lastReview,
    ...(latest === undefined ? {} : { step_files: { latest } }),
  };
  return servedDetail(results === undefined ? base : { ...base, review_results: results });
}

// The job page of the detail shown; remote: the page is on the remote port (api/jobs says so).
async function openJob(shown: ReturnType<typeof detail> & { visual_confirmation?: unknown; visual_judgement?: unknown; confirm_actions?: string[] }, remote = false): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [shown.job], ...(remote ? { remote } : {}) };
    }
    return path === 'api/jobs/app/T-1' ? shown : undefined;
  });
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [shown.job], ...(remote ? { remote } : {}) });
  stream.emit('job', shown);
  await page.flush();
  return page;
}

async function emit(page: Page, data: unknown): Promise<void> {
  page.streams.at(-1)!.emit('job', data);
  await page.flush();
}

const section = (page: Page): FakeElement => page.$('review-results');

test('Stream shows design verdicts and rationales: the ready fixture job\'s Design review attempt, its status and both principles\' rationales with their cited path, in the section its screenshots to confirm open', async () => {
  const reply = fixtureReply('/api/jobs/fixture/SF-1', new URLSearchParams());
  assert.ok(reply?.kind === 'json');
  const ready = JSON.parse(JSON.stringify(reply.body)) as { review_results: ReviewResult[]; visual_confirmation: unknown };
  const design = ready.review_results.find((each) => each.step === 'design_review')!;
  assert.deepEqual(design.findings.map((each) => [each.severity, each.text.split(' ')[0]]), [['major', '[redesign_from_first_principles]'], ['advice', '[build_the_lever]']]);
  const page = await openJob({ ...detail(ready.review_results.map((each) => ({ ...each, iteration: 2 }))), visual_confirmation: ready.visual_confirmation });
  assert.equal((section(page) as unknown as { open: boolean }).open, true);
  const block = (page.$('review-results-body').children as FakeElement[]).find((each) => each.dataset.step === 'design_review')!;
  assert.equal(block.querySelector('.bh')!.textContent, 'Design review1 run');
  assert.deepEqual(block.querySelectorAll('.verdict').map((each) => each.textContent), ['findings']);
  const rationales = block.querySelectorAll('.problem li.finding').map((each) => each.textContent);
  assert.equal(rationales.length, 2);
  for (const [index, { path, text }] of design.findings.entries()) {
    assert.ok(rationales[index]!.includes(text) && rationales[index]!.includes(path!), rationales[index]);
  }
});

test('the Review results section: folded by default, the steps in the pipeline\'s order, each attempt with its iteration, status, counts by severity, findings and measurements; the ticket\'s Task check is left out', async () => {
  const page = await openJob(detail(RESULTS));
  const panel = section(page);
  assert.deepEqual([panel.tagName, panel.hidden, panel.hasAttribute('open'), panel.className], ['DETAILS', false, false, 'lastreview']);
  // The Task check of the ticket is the progress strip's Plan step, not a result of the job.
  assert.equal(page.$('review-results-title').textContent, 'Reviews (3)');
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['claude_review', 'Claude\'s review2 runs'], ['codex_gate', 'Codex check1 run'],
  ]);
  const attempts = (block: FakeElement) => (block.querySelector('ul.findings')!.children as FakeElement[]).map((item) => [
    item.dataset.attempt, item.querySelector('.verdict')!.className, item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent,
    (item.children as FakeElement[])[2]!.textContent, item.querySelectorAll('.expected').map((line) => line.textContent),
  ]);
  assert.deepEqual(attempts(blocks[0]!), [
    ['20261211T101500123Z-00000002', 'verdict stop', 'failed', 'round 1', 'no findings', ['1 min 31 s · default model · only']],
    ['20261211T102000000Z-00000004', 'verdict fix', 'findings', 'round 2', '1 blocker · 1 nit', ['1 min 31 s · $0.05 (est.) · opus → claude-opus-x · effort high · joint']],
  ]);
  assert.deepEqual(attempts(blocks[1]!), [['20261211T101500200Z-00000003', 'verdict clean', 'pass', 'round 1', '1 nit', ['1 min 31 s · 1,200 in, 800 cached, 90 out tokens · gpt-x · effort high · joint']]]);
  // The findings of an attempt by severity, blocker first: a file of the change opens in Changes at
  // its line.
  const findings = (block: FakeElement, index: number) => ((block.querySelector('ul.findings')!.children as FakeElement[])[index]!.querySelector('.problem ul.findings')!.children as FakeElement[]).map((item) => [
    item.querySelector('.sev')!.className, item.querySelector('.sev')!.textContent, item.querySelector('.pathlink')?.dataset.cfile ?? null, item.querySelector('.pathlink')?.dataset.cline ?? null,
    (item.children as FakeElement[])[1]!.textContent, item.querySelector('.problem')!.textContent,
  ]);
  assert.deepEqual(findings(blocks[0]!, 1), [
    ['sev sev-blocker', 'blocker', 'src/c.ts', '40', 'src/c.ts', 'Guard null. (claude)'],
    ['sev sev-nit', 'nit', 'src/b.ts', '3', 'src/b.ts', 'Rename. (claude)'],
  ]);
  assert.equal((blocks[0]!.querySelector('ul.findings')!.children as FakeElement[])[0]!.querySelector('.problem'), null);
  // A review that ran again in its round: two runs of round 1.
  const [again] = RESULTS.filter((result) => result.step === 'claude_review' && result.iteration === 1);
  await emit(page, detail([again, { ...again, attempt: '20261211T101900000Z-00000009' }]));
  const [twice, ...none] = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual([none.length, twice!.querySelector('.bh')!.textContent, twice!.querySelectorAll('.fid').map((each) => each.textContent)], [0, 'Claude\'s review2 runs', ['round 1', 'round 1']]);
  // A job whose only result is the Task check has no section at all.
  await emit(page, detail([RESULTS[0]]));
  assert.equal(section(page).hidden, true);
});

test('a workspace\'s own steps (SF-528): a group per step before the Claude review, headed by the step in words, with every attempt of a step that ran twice', async () => {
  const own = (stepId: string, attempt: string, iteration: number, findings: unknown[]) =>
    ({ ...result('skill', attempt, iteration, findings.length > 0 ? 'findings' : 'pass', findings, { role: 'advisory' }), step_id: stepId });
  const page = await openJob(detail([
    ...RESULTS.slice(1, 3),
    own('human_review', '20261211T101600000Z-00000021', 1, [finding('major', 'src/a.ts', 3, '[change] Say why.', 'human_review'), finding('advice', null, null, '[question] Why?', 'human_review')]),
    { ...own('copy_check', '20261211T101700000Z-00000022', 1, []), own: { exit_code: 0, files: [{ path: 'route.txt', bytes: 2048 }, { path: 'art/cover.png', bytes: 140 * 1024 }] } },
    own('human_review', '20261211T102100000Z-00000023', 2, []),
  ], { copy_check: '20261211T101700000Z-00000022' }));
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['skill', 'Human review2 runs'], ['skill', 'Copy check1 run'], ['claude_review', 'Claude\'s review1 run'], ['codex_gate', 'Codex check1 run'],
  ]);
  assert.deepEqual(blocks[1]!.querySelectorAll('.step-file').map((row) => row.textContent), ['route.txt (2 KB)', 'art/cover.png (140 KB)']);
  const attempts = blocks[0]!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual(attempts.map((item) => [item.dataset.attempt, item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent]), [
    ['20261211T101600000Z-00000021', 'findings', 'round 1'], ['20261211T102100000Z-00000023', 'pass', 'round 2'],
  ]);
  assert.deepEqual(attempts[0]!.querySelectorAll('.problem li.finding').map((item) => [item.querySelector('.kind')?.textContent, item.querySelector('.sev'), item.querySelector('.problem')!.textContent]), [
    ['Change', null, 'Say why.'], ['Question', null, 'Why?'],
  ]);
  // The heading names the step in words; its id is not written anywhere in the group.
  assert.ok(!blocks[0]!.textContent.includes('human_review'));
  assert.equal(page.$('review-results-title').textContent, 'Reviews (5)');
});

test('a workflow step\'s result from before the first change says so in the place of its iteration, and its comment\'s path opens nothing; the same step\'s result after a change keeps both', async () => {
  const own = (attempt: string, iteration: number) => ({ ...result('skill', attempt, iteration, 'pass', [finding('advice', 'src/a.ts', 3, '[question] Why?', 'read')], { role: 'advisory' }), step_id: 'read' });
  const page = await openJob(detail([own('20261211T101600000Z-00000021', 0), own('20261211T101700000Z-00000022', 1)]));
  const attempts = page.$('review-results-body').querySelectorAll('[data-attempt]');
  assert.deepEqual(attempts.map((attempt) => [attempt.querySelector('.fid')!.textContent, attempt.querySelector('.path')?.textContent, attempt.querySelector('.pathlink')?.textContent]), [
    ['before the first change', 'src/a.ts:3', undefined], ['round 1', undefined, 'src/a.ts'],
  ]);
});

test('the rows of a command\'s files keep every space of a name, in Review results and in the Stream', async () => {
  const files = [{ path: 'a b.txt', bytes: 1 }, { path: 'a  b.txt', bytes: 2 }];
  const attempt = '20261211T101600000Z-00000021';
  const page = await openJob(detail([{ ...result('skill', attempt, 0, 'pass', [], { role: 'advisory' }), step_id: 'launch', own: { exit_code: 0, error: null, files } }], { launch: attempt }));
  page.streams.at(-1)!.emit('entries', { line: 1, entries: [{ k: '0', t: 'own_step', step: 'launch', it: 0, who: 'factory', ts: START, summary: 'done', comments: 0, to_fix: 0, findings: [], exit_code: 0, error: null, files, attempt }] });
  await page.flush();
  for (const id of ['review-results-body', 'stream']) {
    assert.deepEqual(page.$(id).querySelectorAll('.step-file-path').map((path) => path.textContent), ['a b.txt (1 B)', 'a  b.txt (2 B)'], id);
  }
  assert.match(await readFile(new URL('app.css', STATIC_DIR), 'utf8'), /^\.step-file-path \{[^}]*white-space: pre-wrap; overflow-wrap: anywhere;/mu);
});

test('a judgement asks for its changes in Review results and in the Stream, in place of a failure and its words, and keeps its comments, also without a summary', async () => {
  const attempt = '20261211T101600000Z-00000021';
  const findings = [finding('advice', 'README.md', 1, '[change] Name the audience.', 'check_tone'), finding('advice', null, null, '[change] Say it once.', 'check_tone')];
  for (const [changes, words] of [[1, 'asks for 1 change'], [2, 'asks for 2 changes']] as const) {
    const saved = { ...result('skill', attempt, 0, 'fail', findings, { role: 'advisory' }), step_id: 'check_tone', own: { changes_requested: changes, error: 'Revise the copy.' } };
    const page = await openJob(detail([saved]));
    page.streams.at(-1)!.emit('entries', { line: 1, entries: [
      { k: '0', t: 'own_step', step: 'check_tone', it: 0, who: 'claude', ts: START, summary: '', comments: 2, to_fix: 0, changes_requested: changes, error: 'Revise the copy.', findings },
    ] });
    await page.flush();
    const shown = page.$('review-results-body').querySelector('[data-attempt]')!;
    const entry = page.document.querySelector('[data-own-step="check_tone"]')!;
    assert.deepEqual([shown.querySelector('.verdict')!.textContent, entry.querySelector('.bh .muted')!.textContent], [words, words]);
    for (const view of [shown, entry]) {
      assert.match(view.textContent, /Name the audience\..*Say it once\./s, words);
      assert.doesNotMatch(view.textContent, /Revise the copy|failed/, words);
    }
    // In a workflow without an Implementer the entry names no iteration, and the judgement stays.
    const head = (): string => page.document.querySelector('[data-own-step="check_tone"] .bh')!.textContent;
    assert.equal(head(), `Check tone · before the first change ${words}`);
    const plain = detail([saved]);
    page.streams.at(-1)!.emit('job', { ...plain, job: { ...plain.job, own_workflow: { result: null } } });
    await page.flush();
    assert.equal(head(), `Check tone ${words}`);
  }
});

test('a step that Codex read: the Stream names Codex and the sum of its tokens, on a pass, a judgement and a failure, and Review results all three numbers; without tokens neither names any; the gate stays the Codex check', async () => {
  const attempt = '20261211T101600000Z-00000021';
  const tokens = { input: 1050, cached_input: 640, output: 150 };
  const saved = (status: string, told: object | null, end: object = {}) => ({
    ...result('skill', attempt, 0, status, [], { role: 'advisory', executor: 'codex', cost_usd: null, tokens: told, model: 'gpt-5.6-codex', effort: 'high' }), step_id: 'compare', own: { error: null, routable: true, ...end },
  });
  const entry = { k: '0', t: 'own_step', step: 'compare', it: 0, who: 'codex', executor: 'codex', ts: START, summary: 'Both greet.', comments: 0, to_fix: 0, error: null, findings: [], attempt };
  const show = async (row: unknown, shown: Record<string, unknown>) => {
    const page = await openJob(detail([row]));
    page.streams.at(-1)!.emit('entries', { line: 2, entries: [shown, { k: '1', ts: END, it: 1, who: 'codex', t: 'verdict', verdict: 'clean', effective: 'clean', summary: 'Fine.', items: [] }] });
    await page.flush();
    // The card of the stop stands after the rounds.
    const senders = page.$('stream').querySelectorAll('.round .who').map((node) => node.textContent);
    return { page, senders, facts: page.$('review-results-body').querySelector('[data-attempt] .expected')!.textContent, stream: page.$('stream').textContent };
  };
  for (const [status, end, words] of [
    ['pass', {}, 'no comments'], ['fail', { changes_requested: 2, error: 'It asks for 2 changes.' }, 'asks for 2 changes'], ['fail', { error: 'Codex ended.' }, 'failed: Codex ended.'],
  ] as const) {
    const told = await show(saved(status, tokens, end), { ...entry, ...end, tokens });
    assert.deepEqual(told.senders.map((sender) => sender.trim()), ['Codex', 'Codex check'], words);
    assert.equal(told.page.document.querySelector('[data-own-step="compare"] .bh .muted')!.textContent, `${words} · 1,200 tokens`);
    assert.match(told.facts, /^Codex: .*1,050 in, 640 cached, 150 out tokens · gpt-5\.6-codex · effort high/, words);
    const untold = await show(saved(status, null, end), { ...entry, ...end });
    assert.deepEqual(untold.senders.map((sender) => sender.trim()), ['Codex', 'Codex check'], words);
    assert.equal(untold.page.document.querySelector('[data-own-step="compare"] .bh .muted')!.textContent, words);
    assert.match(untold.facts, /^Codex: /, words);
    assert.doesNotMatch(untold.facts + untold.stream, /tokens/, words);
  }
  // A failure without a summary is one line. Of tokens that are told in part the others are 0.
  const only = { input: 700, cached_input: 0, output: 0 };
  const line = await show(saved('fail', only, { error: 'Codex ended.' }), { ...entry, summary: '', error: 'Codex ended.', tokens: only });
  assert.match(line.stream, /Compare failed: Codex ended\. · 700 tokens/);
  assert.match(line.facts, /700 in, 0 cached, 0 out tokens/);
  // Claude's reading keeps its words, and names no reader in Review results.
  const claude = await show({ ...saved('pass', tokens), metrics: { ...saved('pass', tokens).metrics, executor: undefined } }, { ...entry, who: 'claude', executor: undefined });
  assert.doesNotMatch(claude.facts, /^Codex/);
  assert.equal(claude.senders.map((sender) => sender.trim())[1], 'Codex check');
  assert.notEqual(claude.senders[0]!.trim(), 'Codex');
});

// A job at read_feedback, the first of two steps of its own workflow, after check_tone sent it back.
async function steppingJob(name: string): Promise<{ jobs: JobStore; job: Job; checkpoint: string }> {
  const { jobs, job } = await fixture(name);
  const stepping: Job = { ...job, engine: 'workflow', state: 'running_step', iteration: 0, created_at: START };
  await jobs.write(stepping);
  const skill = (id: string) => ({ id, executor: 'claude', action: 'skill', skills: ['feedback'], findings: 'comments' });
  const { workflow } = buildWorkflow('reading', JSON.stringify({
    schema_version: 1, id: 'reading', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [skill('read_feedback'), skill('check_tone')] },
  }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  const dir = jobs.dir(job.workspace, job.ticket);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const checkpoint = join(dir, CHECKPOINT_FILE);
  await writeFile(checkpoint, JSON.stringify({
    schema_version: 1, workspace: job.workspace, ticket: job.ticket, created_at: START, snapshot_digest: digest, position: { stepId: 'read_feedback', attempt: null }, attempts: {}, results: {},
    counters: { iterations: 0, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
    decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
  }));
  return { jobs, job: stepping, checkpoint };
}

test('the Board payload names a judgement only while a step runs, and only the newest end of a step in this iteration that was not ignored', async () => {
  const { jobs, job, checkpoint } = await steppingJob('dash-judgement');
  const now = async () => {
    const row = (await jobsPayload(jobs, fakeSetup(), fakeActions(), new ToolCallCounter())).jobs.find(({ ticket }) => ticket === job.ticket)!;
    return row.now;
  };
  const ended = (extra: Record<string, unknown> = {}) => ({ type: 'own_step' as const, ts: END, iteration: 0, step: 'check_tone', attempt: '20261211T101600000Z-00000021', summary: '', comments: 1, to_fix: 0, ...extra });
  const append = (extra?: Record<string, unknown>): Promise<void> => jobs.appendEvent(job.workspace, job.ticket, ended(extra));
  const judgement = { who: 'check_tone', what: 'asks for 2 changes', ts: END };
  assert.equal(await now(), null);
  await append({ changes_requested: 2, error: 'It asks for 2 changes.' });
  assert.deepEqual(await now(), judgement);
  // An ignored end, and one of another iteration, take nothing away and add nothing.
  await append({ changes_requested: 1, ignored: true });
  await append({ ignored: true });
  await append({ changes_requested: 3, iteration: 1 });
  assert.deepEqual(await now(), judgement);
  // The step that runs logs more than the part of the log that is read first.
  await jobs.appendEvent(job.workspace, job.ticket, { ts: END, iteration: 0, type: 'review_message', message: { type: 'assistant', text: 'x'.repeat(NOW_TAIL_BYTES) } } as unknown as EventRecord);
  assert.deepEqual(await now(), judgement);
  // The job stands still or has ended.
  for (const state of ['paused', 'waiting_limit', 'needs_human', 'aborted', 'completed'] as const) {
    await jobs.write({ ...job, state });
    assert.equal(await now(), null, state);
  }
  // The judgement is from an earlier iteration.
  await jobs.write({ ...job, iteration: 2 });
  assert.equal(await now(), null);
  await jobs.write(job);
  assert.deepEqual(await now(), judgement);
  // A row whose step in place cannot be read names none.
  const saved = await readFile(checkpoint, 'utf8');
  await writeFile(checkpoint, '{');
  assert.equal(await now(), null);
  await writeFile(checkpoint, saved);
  // A later step passed.
  await append({ step: 'read_feedback' });
  assert.equal(await now(), null);
  // A count that is no positive whole number is no judgement.
  await append({ changes_requested: 0 });
  assert.equal(await now(), null);
});

test('a workflow step without a session says how its command ended, why it failed after exit code 0, or the answer, and names no model, no cost and no count of comments', async () => {
  const own = (attempt: string, status: string, end: object) => ({ ...result('skill', attempt, 0, status, [], { role: 'advisory', seconds: 5, cost_usd: 0 }), step_id: 'launch', own: end });
  const page = await openJob(detail([
    own('20261211T101600000Z-00000021', 'pass', { exit_code: 0, error: null }), own('20261211T101700000Z-00000022', 'fail', { exit_code: 3, error: 'It ended with exit code 3.' }),
    own('20261211T101800000Z-00000023', 'fail', { exit_code: null, error: 'It ended without an exit code.' }),
    own('20261211T101900000Z-00000024', 'pass', { answer: 'yes', error: null }), own('20261211T102000000Z-00000025', 'fail', { answer: 'no', error: 'The answer is No.' }),
    own('20261211T102100000Z-00000026', 'fail', { exit_code: 0, error: 'It did not write route.txt.' }),
  ]));
  assert.deepEqual(page.$('review-results-body').querySelectorAll('[data-attempt]').map((attempt) => [attempt.querySelector('.verdict')!.textContent, attempt.querySelector('.muted')!.textContent, attempt.querySelector('.expected')?.textContent]), [
    ['pass', 'exit code 0 · 5 s', undefined], ['failed', 'exit code 3 · 5 s', undefined], ['failed', 'no exit code · 5 s', undefined], ['pass', 'the answer is Yes · 5 s', undefined], ['failed', 'the answer is No · 5 s', undefined],
    ['failed', 'exit code 0 · It did not write route.txt. · 5 s', undefined],
  ]);
});

test('a last-review finding at "./src/b.ts" is shown as stored, and its link opens Changes at "src/b.ts" and its line', async () => {
  const page = await openJob(detail([result('last_review', '20261211T103000000Z-00000005', 2, 'pass', [finding('advice', './src/b.ts', 7, '[change] Rename.', 'last_review')], { role: 'advisory' })]));
  const link = section(page).querySelector('.pathlink')!;
  assert.deepEqual([link.dataset.cfile, link.dataset.cit, link.dataset.cline, link.textContent], ['src/b.ts', '2', '7', './src/b.ts']);
});

test('a saved comment of a step or of the last review shows its kind once as a tag, without the mark and the severity; one without a mark and the findings of the other steps stay as they are', async () => {
  const texts = [finding('major', 'src/b.ts', 7, '[follow_up] Rename.'), finding('advice', null, null, '[other] No kind.'), finding('nit', null, null, 'Plain [change] text.'), finding('advice', null, null, '[question] Why [question]?')];
  const own = { ...result('skill', '20261211T102900000Z-00000004', 2, 'pass', texts, { role: 'advisory' }), step_id: 'read' };
  const page = await openJob(detail([own, result('last_review', '20261211T103000000Z-00000005', 2, 'pass', texts, { role: 'advisory' }), result('claude_review', '20261211T103100000Z-00000006', 2, 'findings', texts)]));
  const drawnIn = (step: string): Array<Array<string | undefined>> => section(page).querySelector(`[data-step="${step}"]`)!.querySelectorAll('.problem li.finding')
    .map((item) => [item.querySelector('.kind')?.textContent, item.querySelector('.sev')?.textContent, item.querySelector('.problem')!.textContent]);
  // By severity, as before.
  assert.deepEqual(drawnIn('skill'), [['Follow-up', undefined, 'Rename.'], [undefined, 'nit', 'Plain [change] text.'], [undefined, 'advice', '[other] No kind.'], ['Question', undefined, 'Why [question]?']]);
  assert.deepEqual(drawnIn('last_review'), drawnIn('skill').map(([kind, severity, text]) => [kind, severity, `${text} (claude)`]));
  assert.deepEqual(drawnIn('claude_review'), [[undefined, 'major', '[follow_up] Rename. (claude)'], [undefined, 'nit', 'Plain [change] text. (claude)'], [undefined, 'advice', '[other] No kind. (claude)'], [undefined, 'advice', '[question] Why [question]? (claude)']]);
});

test('the Review results section is hidden for a legacy detail without results and for a job with none; a detail event that changes nothing leaves it as drawn', async () => {
  const page = await openJob(detail());
  assert.equal(section(page).hidden, true);
  assert.deepEqual(page.$('review-results-body').children, []);
  await emit(page, detail(RESULTS.slice(1, 2)));
  assert.equal(section(page).hidden, false);
  const drawn = page.$('review-results-body').children[0];
  await emit(page, detail(RESULTS.slice(1, 2)));
  assert.equal(page.$('review-results-body').children[0], drawn);
  await emit(page, detail([]));
  assert.deepEqual([section(page).hidden, page.$('review-results-body').children.length], [true, 0]);
});

test('the command steps\' groups after the review steps: each attempt with its iteration, status, duration, reason, omitted log with why, and its kept log one click away', async () => {
  const log = (attempt: string, step: string) => ({ kind: 'log', path: `evidence/${step}/${attempt}/output.log`, note: "the command's combined stdout and stderr, redacted", producer: step, created_at: END });
  const tests = '20261211T110000000Z-00000011';
  const e2e = '20261211T111000000Z-00000012';
  const merge = '20261211T112000000Z-00000013';
  const page = await openJob(detail([
    RESULTS[1],
    { ...result('tests', tests, 2, 'fail', []), reason: 'exit 1', classic_reason: null, evidence: [log(tests, 'tests')] },
    { ...result('tests', '20261211T110500000Z-00000014', 2, 'pass', []), reused_from: 1 },
    { ...result('e2e', e2e, 2, 'fail', []), reason: 'timed out after 30 min', classic_reason: '127.0.0.1:3000 stopped answering during the run', omissions: [{ kind: 'log', reason: 'output withheld' }] },
    { ...result('merge_check', merge, 2, 'needs_human', [], { seconds: null }), reason: 'the sandbox could not be built: no registry', omissions: [{ kind: 'log', reason: 'redaction unavailable' }] },
  ]));
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => block.dataset.step), ['claude_review', 'tests', 'e2e', 'merge_check']);
  const rows = (block: FakeElement) => (block.querySelector('ul.findings')!.children as FakeElement[]).map((item) => [
    item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent, (item.children as FakeElement[])[2]!.textContent,
    item.querySelector('.problem')?.textContent ?? null, item.querySelectorAll('.expected').map((line) => line.textContent),
  ]);
  assert.deepEqual(rows(blocks[1]!), [
    ['failed', 'round 2', '1 min 31 s', 'exit 1', ["output.log (the command's combined stdout and stderr, redacted)"]],
    ['pass', 'round 2', '1 min 31 s · reused the pass of round 1', null, []],
  ]);
  assert.deepEqual(rows(blocks[2]!), [['failed', 'round 2', '1 min 31 s', 'timed out after 30 min', ['Reason in the record: 127.0.0.1:3000 stopped answering during the run', 'No log: output withheld']]]);
  assert.deepEqual(rows(blocks[3]!), [['needs you', 'round 2', 'duration unknown', 'the sandbox could not be built: no registry', ['No log: redaction unavailable']]]);
  const link = blocks[1]!.querySelector('a')!;
  assert.deepEqual([link.href, link.target, link.rel, link.textContent], [
    `api/jobs/app/T-1/evidence?attempt=${tests}&path=${encodeURIComponent(`evidence/tests/${tests}/output.log`)}`, '_blank', 'noopener noreferrer', 'output.log',
  ]);
  assert.equal(page.$('review-results-title').textContent, 'Reviews (5)');
});

test('an e2e attempt shows its Summary link, each failed spec\'s screenshot one click away under its label, its excluded known failures and each omission with why; a pass without exclusions shows none', async () => {
  const failing = '20261211T111000000Z-00000021';
  const passing = '20261211T112000000Z-00000022';
  const file = (attempt: string, kind: string, name: string, note: string) => ({ kind, path: `evidence/e2e/${attempt}/${name}`, note, producer: 'e2e', created_at: END });
  const page = await openJob(detail([
    {
      ...result('e2e', failing, 2, 'fail', []), reason: 'exit 1',
      evidence: [file(failing, 'log', 'output.log', 'the output'), file(failing, 'summary', 'summary.txt', 'e2e run summary'), file(failing, 'screenshot', 'failed-1.png', 'login.cy.ts › shows an error')],
      omissions: [{ kind: 'screenshot', reason: 'unsafe path' }, { kind: 'summary', reason: 'too large' }, { kind: 'artifacts', reason: 'write failed' }, { kind: 'exclusions', reason: 'output withheld' }],
    },
    { ...result('e2e', passing, 3, 'pass', []), evidence: [file(passing, 'summary', 'summary.txt', 'e2e run summary')], exclusions: ['flaky.cy.ts › waits', 'known.cy.ts'] },
    { ...result('e2e', '20261211T113000000Z-00000023', 3, 'pass', []), exclusions: [] },
  ]));
  const [block] = page.$('review-results-body').children as FakeElement[];
  assert.equal(block!.dataset.step, 'e2e');
  const [failed, passed, empty] = block!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual(failed!.querySelectorAll('.expected').map((line) => line.textContent), [
    'No screenshot: unsafe path', 'No summary: too large', 'No artifacts: write failed', 'No exclusions: output withheld',
    'output.log (the output)', 'Summary', 'Failed: login.cy.ts › shows an error',
  ]);
  const links = failed!.querySelectorAll('a');
  const href = (path: string): string => `api/jobs/app/T-1/evidence?attempt=${failing}&path=${encodeURIComponent(path)}`;
  assert.deepEqual(links.map((link) => [link.textContent, link.href, link.target, link.rel]), [
    ['output.log', href(`evidence/e2e/${failing}/output.log`), '_blank', 'noopener noreferrer'],
    ['Summary', href(`evidence/e2e/${failing}/summary.txt`), '_blank', 'noopener noreferrer'],
    ['login.cy.ts › shows an error', href(`evidence/e2e/${failing}/failed-1.png`), '_blank', 'noopener noreferrer'],
  ]);
  assert.equal(failed!.querySelector('ul.exclusions'), null);
  const exclusions = passed!.querySelector('ul.exclusions')!;
  assert.deepEqual((exclusions.children as FakeElement[]).map((item) => item.textContent), ['flaky.cy.ts › waits', 'known.cy.ts']);
  assert.deepEqual(passed!.querySelectorAll('.expected').map((line) => line.textContent), ['Summary', 'Excluded known failures:flaky.cy.ts › waitsknown.cy.ts']);
  assert.deepEqual(empty!.querySelectorAll('.expected').map((line) => line.textContent), ['Excluded known failures: none']);
  // A screenshot whose label is empty or blank still has a visible link: its file's name.
  const blank = '20261211T114000000Z-00000025';
  const unlabelled = await openJob(detail([{ ...result('e2e', blank, 2, 'fail', []), evidence: [file(blank, 'screenshot', 'failed-1.png', ''), file(blank, 'screenshot', 'failed-2.png', ' \n ')] }]));
  const shots = (unlabelled.$('review-results-body').children[0] as FakeElement).querySelectorAll('a');
  assert.deepEqual(shots.map((link) => [link.textContent, link.href]), [
    ['failed-1.png', `api/jobs/app/T-1/evidence?attempt=${blank}&path=${encodeURIComponent(`evidence/e2e/${blank}/failed-1.png`)}`],
    ['failed-2.png', `api/jobs/app/T-1/evidence?attempt=${blank}&path=${encodeURIComponent(`evidence/e2e/${blank}/failed-2.png`)}`],
  ]);
  // The tests step's attempts show no exclusions line.
  const tests = await openJob(detail([result('tests', '20261211T110000000Z-00000024', 2, 'pass', [])]));
  assert.deepEqual((tests.$('review-results-body').children[0] as FakeElement).querySelectorAll('.expected').map((line) => line.textContent), []);
});

// A dashboard capture of app/T-1 on iteration 1: two pages in both themes, each PNG its own bytes.
const SHOT_LABELS = ['#board [light]', '#board [dark]', '#goals [light]', '#goals [dark]'];
const shotsAttempt = (jobs: JobStore, startedAt = START): Promise<ReviewResult> =>
  saveDashboardScreenshots(jobs.dir('app', 'T-1'), 1, startedAt, SHOT_LABELS, SHOT_LABELS.map((label, index) => ({ label, png: png(256 + index, 0x40 + index) })));

test('the live updates: a dashboard_screenshots event of the followed job (its result published before it) sends the open job page its detail with the screenshots', async () => {
  await withDashboard('dash-results-shots-live', fakeActions(), async (dashboard, { jobs }) => {
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal('review_results' in (await followed.next('job')), false);
    const shots = await shotsAttempt(jobs);
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'dashboard_screenshots', attempt: shots.attempt, shots: shots.evidence.length });
    const sent = await followed.next('job');
    assert.deepEqual((sent.review_results as ReviewResult[]).map((each) => [each.step, each.attempt, each.status, each.evidence.map((entry) => entry.note)]), [['dashboard_screenshots', shots.attempt, 'pass', SHOT_LABELS]]);
    followed.close();
  });
});

test('the evidence GET of a dashboard capture: each screenshot it lists as image/png, byte for byte, also when its result has no recorded labels, and Review results links them; a file of its folder it does not list, another position, another job\'s route and a linked file are an empty 404', async () => {
  await withDashboard('dash-shots-evidence', fakeActions(), async (dashboard, { jobs }) => {
    const shots = await shotsAttempt(jobs);
    const eachServed = async (what: string): Promise<void> => {
      for (const [index, entry] of shots.evidence.entries()) {
        const image = await fetchRaw(evidenceUrl(dashboard.url, shots, entry.path));
        assert.deepEqual([image.status, image.headers['content-type']], [200, 'image/png'], `${what}: ${entry.note}`);
        assert.deepEqual(image.raw, png(256 + index, 0x40 + index), `${what}: ${entry.note}`);
      }
    };
    await eachServed('with labels');
    const file = join(jobs.dir('app', 'T-1'), `dashboard-screenshots-1.result-${shots.attempt}.json`);
    const { dashboard_expected_labels: recorded, ...rest } = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(recorded, SHOT_LABELS);
    await writeFile(file, JSON.stringify(rest));
    await eachServed('without labels');
    // The detail of that job as its page gets it: Review results has a link to each screenshot.
    const { review_results: sent } = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body) as { review_results: ReviewResult[] };
    assert.deepEqual(sent.map((each) => [each.attempt, each.dashboard_expected_labels]), [[shots.attempt, undefined]]);
    const page = await openJob(detail(sent));
    assert.deepEqual((page.$('review-results-body').children[0] as FakeElement).querySelectorAll('a').map((link) => [link.textContent, new URL(link.href, dashboard.url).href]),
      shots.evidence.map((entry) => [entry.note, evidenceUrl(dashboard.url, shots, entry.path).href]));
    const refusedWith = async (url: URL): Promise<void> => {
      const reply = await fetchRaw(url);
      assert.deepEqual([reply.status, reply.body], [404, ''], String(url));
    };
    const folder = join(jobs.dir('app', 'T-1'), 'evidence', 'dashboard_screenshots', shots.attempt);
    await writeFile(join(folder, 'dashboard-5.png'), png(64));
    await refusedWith(evidenceUrl(dashboard.url, shots, `evidence/dashboard_screenshots/${shots.attempt}/dashboard-5.png`));
    await writeFile(join(folder, 'notes.txt'), 'not listed');
    await refusedWith(evidenceUrl(dashboard.url, shots, `evidence/dashboard_screenshots/${shots.attempt}/notes.txt`));
    await refusedWith(evidenceUrl(dashboard.url, shots, shots.evidence[0]!.path, 'T-0'));
    await refusedWith(evidenceUrl(dashboard.url, shots, shots.evidence[0]!.path.replace('dashboard_screenshots', 'e2e')));
    await rm(join(folder, 'dashboard-2.png'));
    await symlink(join(folder, 'dashboard-1.png'), join(folder, 'dashboard-2.png'));
    await refusedWith(evidenceUrl(dashboard.url, shots, shots.evidence[1]!.path));
  });
});

test('the Dashboard screenshots group: after the command steps\' checks, each attempt with its iteration and duration, one link per page and theme, each opening its screenshot through the evidence GET', async () => {
  const attempt = '20261211T115000000Z-00000031';
  const file = (n: number, note: string) => ({ kind: 'screenshot', path: `evidence/dashboard_screenshots/${attempt}/dashboard-${n}.png`, note, producer: 'dashboard_screenshots', created_at: END });
  const page = await openJob(detail([
    result('tests', '20261211T110000000Z-00000030', 2, 'pass', []),
    { ...result('dashboard_screenshots', attempt, 2, 'pass', []), evidence: [file(1, '#board [light]'), file(2, '#board [dark]'), file(3, '#fixture/SF-1/mr [light]'), file(4, '#fixture/SF-1/mr [dark]')] },
  ]));
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [['tests', 'Workspace tests1 run'], ['dashboard_screenshots', 'Dashboard screenshots1 run']]);
  const [shot] = blocks[1]!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual(shot!.querySelectorAll('.expected').map((line) => line.textContent), ['#board [light]', '#board [dark]', '#fixture/SF-1/mr [light]', '#fixture/SF-1/mr [dark]']);
  const href = (n: number): string => `api/jobs/app/T-1/evidence?attempt=${attempt}&path=${encodeURIComponent(`evidence/dashboard_screenshots/${attempt}/dashboard-${n}.png`)}`;
  assert.deepEqual(shot!.querySelectorAll('a').map((link) => [link.textContent, link.href, link.target]), [
    ['#board [light]', href(1), '_blank'], ['#board [dark]', href(2), '_blank'], ['#fixture/SF-1/mr [light]', href(3), '_blank'], ['#fixture/SF-1/mr [dark]', href(4), '_blank'],
  ]);
  assert.equal(shot!.textContent.includes('Failed'), false);
});

// ---------- Paired screenshots (SF-397) ----------

// A case's PNG path in a visual attempt's folder.
const visualPath = (attempt: string, role: string, index: number): string => `evidence/visual/${attempt}/${role}-${index}.png`;
const visualFile = (attempt: string, role: string, index: number): ResultEvidence => ({ kind: 'screenshot', path: visualPath(attempt, role, index), note: role, producer: 'visual', created_at: END });

// The PNGs of a visual attempt of app/T-1, each its own bytes: case 1 differs (base, change, diff),
// case 2 failed on the change with its failure PNG.
const VISUAL_PNGS: ReadonlyArray<readonly [string, number, Buffer]> = [['base', 1, png(300, 0x11)], ['change', 1, png(301, 0x22)], ['diff', 1, png(302, 0x33)], ['failure', 2, png(200, 0x44)]];

// A visual attempt of app/T-1 on iteration 1, published as the visual step publishes it: its PNGs in
// evidence/visual/<attempt>/, then its result beside visual-1.json (writeResultAt).
async function visualAttempt(jobs: JobStore, attempt: string): Promise<ReviewResult> {
  const jobDir = jobs.dir('app', 'T-1');
  await mkdir(join(jobDir, 'evidence', 'visual', attempt), { recursive: true });
  for (const [role, index, bytes] of VISUAL_PNGS) {
    await writeFile(join(jobDir, visualPath(attempt, role, index)), bytes);
  }
  const cases: VisualCase[] = [
    { index: 1, id: 'board', label: 'Board', status: 'different', side: null, reason: null, files: { base: visualPath(attempt, 'base', 1), change: visualPath(attempt, 'change', 1), diff: visualPath(attempt, 'diff', 1) } },
    { index: 2, id: 'goals', label: 'Goals', status: 'failed', side: 'change', reason: 'capture_failed', files: { failure: visualPath(attempt, 'failure', 2) } },
  ];
  const result = visualResult(1, 'needs_human', 'Visual capture is incomplete.', { target_commit: 'a'.repeat(40), change_tree: 'b'.repeat(40), profile_sha256: 'c'.repeat(64), cases },
    { evidence: VISUAL_PNGS.map(([role, index]) => visualFile(attempt, role, index)), omissions: [] }, { startedAt: START, endedAt: END }, attempt);
  await writeResultAt(commandClassic(jobDir, 'visual', 1), result);
  return result;
}

test('the live updates: a visual capture, its unsaved evidence and its confirmation each send the open job page its detail; the capture\'s result carries its cases', async () => {
  await withDashboard('dash-results-visual-live', fakeActions(), async (dashboard, { jobs }) => {
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal('review_results' in (await followed.next('job')), false);
    const visual = await visualAttempt(jobs, '20261211T120000000Z-00000041');
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'visual_capture', attempt: visual.attempt, status: 'needs_human', cases: 2, different: 1 });
    const sent = await followed.next('job');
    assert.deepEqual((sent.review_results as ReviewResult[]).map((each) => [each.step, each.attempt, each.status, each.visual?.cases?.map((entry) => [entry.label, entry.status])]), [
      ['visual', visual.attempt, 'needs_human', [['Board', 'different'], ['Goals', 'failed']]],
    ]);
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'visual_unsaved', attempt: '20261211T120500000Z-00000042' });
    assert.equal(((await followed.next('job')).review_results as ReviewResult[]).length, 1);
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'visual_confirmed', sha256: 'd'.repeat(64), actor: 'dashboard', at: END });
    assert.equal(((await followed.next('job')).review_results as ReviewResult[]).length, 1);
    followed.close();
  });
});

test('the evidence GET of a visual attempt: each PNG it lists as image/png, byte for byte; a file of its folder it does not list, another job\'s route, another step\'s folder, a linked file and a request without the token are an empty 404', async () => {
  await withDashboard('dash-visual-evidence', fakeActions(), async (dashboard, { jobs }) => {
    const visual = await visualAttempt(jobs, '20261211T120000000Z-00000043');
    for (const [role, index, bytes] of VISUAL_PNGS) {
      const image = await fetchRaw(evidenceUrl(dashboard.url, visual, visualPath(visual.attempt, role, index)));
      assert.deepEqual([image.status, image.headers['content-type'], image.headers['x-content-type-options']], [200, 'image/png', 'nosniff'], role);
      assert.deepEqual(image.raw, bytes, role);
    }
    const refusedWith = async (url: URL): Promise<void> => {
      const reply = await fetchRaw(url);
      assert.deepEqual([reply.status, reply.body], [404, ''], String(url));
    };
    const folder = join(jobs.dir('app', 'T-1'), 'evidence', 'visual', visual.attempt);
    await writeFile(join(folder, 'base-2.png'), png(64));
    await refusedWith(evidenceUrl(dashboard.url, visual, visualPath(visual.attempt, 'base', 2)));
    await writeFile(join(folder, 'page.html'), '<p>private</p>');
    await refusedWith(evidenceUrl(dashboard.url, visual, `evidence/visual/${visual.attempt}/page.html`));
    await refusedWith(evidenceUrl(dashboard.url, visual, visual.evidence[0]!.path, 'T-0'));
    await refusedWith(evidenceUrl(dashboard.url, visual, visual.evidence[0]!.path.replace('evidence/visual/', 'evidence/e2e/')));
    await refusedWith(new URL(`/api/jobs/app/T-1/evidence?attempt=${visual.attempt}&path=${encodeURIComponent(visual.evidence[0]!.path)}`, dashboard.url));
    await rm(join(folder, 'change-1.png'));
    await symlink(join(folder, 'base-1.png'), join(folder, 'change-1.png'));
    await refusedWith(evidenceUrl(dashboard.url, visual, visualPath(visual.attempt, 'change', 1)));
  });
});

// A visual result row as the detail carries it, on the job's iteration 2 unless given.
function visualRow(attempt: string, status: string, reason: string | null, cases: unknown[] | null, evidence: unknown[], iteration = 2) {
  return { ...result('visual', attempt, iteration, status, []), reason, evidence, visual: { target_commit: 'a'.repeat(40), change_tree: 'b'.repeat(40), profile_sha256: 'c'.repeat(64), cases } };
}
// A case of a row: its PNGs those of its roles, at their canonical paths.
function visualCase(attempt: string, index: number, label: string, status: string, roles: string[], failure: { side: string; reason: string } | null = null) {
  return { index, id: `case-${index}`, label, status, side: failure?.side ?? null, reason: failure?.reason ?? null, files: Object.fromEntries(roles.map((role) => [role, visualPath(attempt, role, index)])) };
}
// The texts and link words of a visual attempt's case lines.
const caseLines = (item: FakeElement) => item.querySelectorAll('.expected').filter((line) => line.dataset.case !== undefined)
  .map((line) => [line.dataset.case, line.textContent, line.querySelectorAll('a').map((link) => link.textContent)]);

const VISUAL = '20261211T120000000Z-00000051';
const VISUAL_ROW = visualRow(VISUAL, 'needs_human', 'Visual capture is incomplete.', [
  visualCase(VISUAL, 1, 'Board', 'different', ['base', 'change', 'diff']),
  visualCase(VISUAL, 2, 'Goals', 'failed', ['failure'], { side: 'change', reason: 'capture_failed' }),
  visualCase(VISUAL, 3, 'Job page', 'equal', ['base', 'change']),
], [visualFile(VISUAL, 'base', 1), visualFile(VISUAL, 'change', 1), visualFile(VISUAL, 'diff', 1), visualFile(VISUAL, 'failure', 2), visualFile(VISUAL, 'base', 3), visualFile(VISUAL, 'change', 3)]);

test('Paired screenshots: right after the last review, each case with pairs by its label (its id on hover) with Base, Change and Diff one click away, then the failed cases with their failure PNG', async () => {
  const page = await openJob(detail([
    result('tests', '20261211T110000000Z-00000050', 2, 'pass', []), VISUAL_ROW,
    result('last_review', '20261211T103000000Z-00000052', 2, 'pass', [], { role: 'advisory' }),
  ]));
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['last_review', 'Last review1 run'], ['visual', 'Paired screenshots1 run'], ['tests', 'Workspace tests1 run'],
  ]);
  const [item] = blocks[1]!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual([item!.querySelector('.verdict')!.textContent, item!.querySelector('.fid')!.textContent, item!.querySelector('.problem')!.textContent], ['needs you', 'round 2', 'Visual capture is incomplete.']);
  assert.deepEqual(caseLines(item!), [
    ['1', 'Board: differs · Base · Change · Diff', ['Base', 'Change', 'Diff']],
    ['3', 'Job page: the same on both sides · Base · Change', ['Base', 'Change']],
    ['2', 'Goals: failed on the change (its capture failed) · Failure', ['Failure']],
  ]);
  assert.equal(item!.textContent.includes('Failed cases:'), true);
  // The case's id is behind its label's hover only; each PNG opens through the evidence GET.
  // The fake page keeps a title as the plain property the page set.
  const titleOf = (node: FakeElement): unknown => (node as unknown as { title?: unknown }).title;
  const board = item!.querySelectorAll('.expected').find((line) => line.dataset.case === '1')!;
  assert.equal(titleOf((board.children as FakeElement[])[0]!), 'case-1');
  assert.equal(item!.textContent.includes('case-1'), false);
  const href = (role: string, index: number): string => `api/jobs/app/T-1/evidence?attempt=${VISUAL}&path=${encodeURIComponent(visualPath(VISUAL, role, index))}`;
  assert.deepEqual(item!.querySelectorAll('a').map((link) => [link.href, link.target, titleOf(link)]), [
    [href('base', 1), '_blank', 'base'], [href('change', 1), '_blank', 'change'], [href('diff', 1), '_blank', 'diff'],
    [href('base', 3), '_blank', 'base'], [href('change', 3), '_blank', 'change'], [href('failure', 2), '_blank', 'failure'],
  ]);
});

test('Paired screenshots without pairs: the reason, or that none were captured, and what to do; a failure-only capture lists its failed cases; a case file the result does not list is named, never linked', async () => {
  const lines = (item: FakeElement) => [item.querySelector('.problem')!.textContent, item.querySelectorAll('.expected').map((line) => line.textContent)];
  const timedOut = await openJob(detail([visualRow('20261211T120000000Z-00000053', 'needs_human', 'Visual capture timed out.', null, [])]));
  assert.deepEqual(lines((timedOut.$('review-results-body').querySelector('ul.findings')!.children as FakeElement[])[0]!), ['Visual capture timed out.', ['Restart after correcting the capture setup.']]);
  const none = await openJob(detail([visualRow('20261211T120000000Z-00000054', 'needs_human', null, null, [])]));
  assert.deepEqual(lines((none.$('review-results-body').querySelector('ul.findings')!.children as FakeElement[])[0]!), ['No pairs were captured.', ['Restart after correcting the capture setup.']]);
  const only = '20261211T120000000Z-00000055';
  const failures = await openJob(detail([visualRow(only, 'needs_human', 'Visual capture is incomplete.', [
    visualCase(only, 1, 'Board', 'failed', ['failure'], { side: 'both', reason: 'setup_failed' }), visualCase(only, 2, '  ', 'failed', [], { side: 'base', reason: 'dimension_mismatch' }),
  ], [visualFile(only, 'failure', 1)])]));
  const item = (failures.$('review-results-body').querySelector('ul.findings')!.children as FakeElement[])[0]!;
  assert.deepEqual(lines(item), ['Visual capture is incomplete.', [
    'Restart after correcting the capture setup.', 'Failed cases:', 'Board: failed on both sides (its setup failed) · Failure', 'Case 2: failed on the target (the screenshots are not the same size)',
  ]]);
  // A stale reference: the case names a PNG the result's evidence does not list.
  const stale = '20261211T120000000Z-00000056';
  const page = await openJob(detail([visualRow(stale, 'pass', null, [visualCase(stale, 1, 'Board', 'equal', ['base', 'change'])], [visualFile(stale, 'base', 1)])]));
  const shown = (page.$('review-results-body').querySelector('ul.findings')!.children as FakeElement[])[0]!;
  assert.deepEqual(caseLines(shown), [['1', 'Board: the same on both sides · Base · Change (not listed)', ['Base']]]);
  assert.equal(page.$('review-results').hasAttribute('open'), false);
});

test('Paired screenshots\' confirmation: Confirm screenshots on the current result with differences only, opening the section once; its click posts the result\'s SHA-256; then Confirmed with its time', async () => {
  const sha256 = 'e'.repeat(64);
  const older = visualRow('20261211T115000000Z-00000057', 'pass', null, [visualCase('20261211T115000000Z-00000057', 1, 'Board', 'different', ['base', 'change', 'diff'])],
    [visualFile('20261211T115000000Z-00000057', 'base', 1), visualFile('20261211T115000000Z-00000057', 'change', 1), visualFile('20261211T115000000Z-00000057', 'diff', 1)]);
  const open = { ...detail([older, VISUAL_ROW]), visual_confirmation: { sha256, confirmed: null } };
  const page = await openJob(open);
  const panel = section(page);
  assert.deepEqual([panel.hasAttribute('open'), page.$('review-results-title').textContent], [true, 'Reviews (2) · screenshots to confirm']);
  const confirmations = () => page.$('review-results-body').querySelectorAll('.expected').filter((line) => line.dataset.confirmation !== undefined);
  assert.deepEqual(confirmations().map((line) => [line.dataset.confirmation, line.closest('li')?.dataset.attempt ?? null]), [['open', VISUAL]]);
  const go = confirmations()[0]!.querySelector('button')!;
  assert.equal(go.textContent, 'Confirm screenshots');
  // The user folds it: a redraw (a new attempt of another step) keeps the fold for the same result.
  panel.open = false;
  await emit(page, { ...detail([older, VISUAL_ROW, result('tests', '20261211T121000000Z-00000059', 2, 'pass', [])]), visual_confirmation: { sha256, confirmed: null } });
  assert.deepEqual([section(page).hasAttribute('open'), page.$('review-results-title').textContent], [false, 'Reviews (3) · screenshots to confirm']);
  confirmations()[0]!.querySelector('button')!.click();
  await page.flush();
  const posted = page.requests.filter((request) => request.method === 'POST');
  assert.deepEqual(posted.map((request) => [request.path, JSON.parse(request.body ?? '{}')]), [['api/jobs/app/T-1/screenshots-confirm', { sha256 }]]);
  const pending = confirmations()[0]!.querySelector('button')!;
  assert.deepEqual([pending.disabled, pending.textContent], [true, 'Confirming the screenshots…']);
  posted[0]!.respond(200, { ok: true, result: { sha256, actor: 'dashboard', at: END } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, CONFIRMED);
  // The detail with the confirmation: Confirmed with its local time and who confirmed, no button.
  await emit(page, { ...open, visual_confirmation: { sha256, confirmed: { at: END, actor: 'dashboard' } } });
  assert.deepEqual(confirmations().map((line) => [line.dataset.confirmation, line.textContent, line.querySelector('button')]), [['confirmed', 'Confirmed 2026-12-11 12:16:30 (on the ticket page)', null]]);
  assert.equal(page.$('review-results-title').textContent, 'Reviews (2)');
  await emit(page, { ...open, visual_confirmation: { sha256, confirmed: { at: END, actor: 'cli' } } });
  assert.equal(confirmations()[0]!.textContent, 'Confirmed 2026-12-11 12:16:30 (from sf)');
});

test('Reviews with screenshots to confirm opens beside a closed Rounds, each with its own count, and both stay as the reader left them on a redraw', async () => {
  const causes = {
    rounds: [{ number: 1, cause: 'first', note: null, usd: 1, complete: true }, { number: 2, cause: 'message', note: null, usd: 1, complete: true }], before: null, outside: null,
    stops: [{ code: 'review_churn', message: null, at: '2026-12-11T10:00:00.000Z', until: '2026-12-11T10:12:00.000Z' }],
  };
  const shown = (files: number) => {
    const base = detail([...RESULTS.slice(1), VISUAL_ROW]);
    return { ...base, job: { ...base.job, files }, visual_confirmation: { sha256: 'e'.repeat(64), confirmed: null }, round_causes: causes };
  };
  const page = await openJob(shown(1));
  const rounds = page.$('round-causes') as FakeElement & { open: boolean };
  const state = (): unknown[] => [section(page).hasAttribute('open'), page.$('review-results-title').textContent, rounds.hasAttribute('open'), page.$('round-causes-title').textContent];
  const [reviews, counted] = ['Reviews (4) · screenshots to confirm', 'Rounds (2), 1 stop · 1 from your message · waited 12 min'];
  assert.deepEqual(state(), [true, reviews, false, counted]);
  section(page).open = false;
  rounds.open = true;
  await emit(page, shown(2));
  assert.deepEqual(state(), [false, reviews, true, counted]);
});

test('Paired screenshots\' confirmation is left out without one in the detail, on a result of an earlier iteration and on a capture without differences', async () => {
  const sha256 = 'f'.repeat(64);
  const confirmations = (page: Page) => page.$('review-results-body').querySelectorAll('.expected').filter((line) => line.dataset.confirmation !== undefined);
  assert.deepEqual(confirmations(await openJob({ ...detail([VISUAL_ROW]), visual_confirmation: null })), []);
  assert.deepEqual(confirmations(await openJob(detail([VISUAL_ROW]))), []);
  const earlier = { ...VISUAL_ROW, iteration: 1 };
  assert.deepEqual(confirmations(await openJob({ ...detail([earlier]), visual_confirmation: { sha256, confirmed: null } })), []);
  const equal = visualRow('20261211T120000000Z-00000058', 'pass', null, [visualCase('20261211T120000000Z-00000058', 1, 'Board', 'equal', ['base', 'change'])],
    [visualFile('20261211T120000000Z-00000058', 'base', 1), visualFile('20261211T120000000Z-00000058', 'change', 1)]);
  const page = await openJob({ ...detail([equal]), visual_confirmation: { sha256, confirmed: null } });
  assert.deepEqual([confirmations(page), section(page).hasAttribute('open')], [[], false]);
});

const CONFIRMED = 'Screenshots confirmed: automatic landing may merge this ticket once nothing else holds it.';
const confirmButton = (page: Page): FakeElement => page.$('review-results-body').querySelectorAll('button').find((node) => node.textContent === 'Confirm screenshots' || node.textContent === 'Confirming the screenshots…')!;
const LAST_REVIEW = {
  iteration: 2, summary: 'One thing.', comments: [{ id: 'C1', path: 'src/a.ts', line: 3, text: 'Rename it', kind: 'change' }], sent: 0, dismissed: 0, error: null, timed_out: false, ended_at: '2026-11-01T10:06:00.000Z',
};
const DISMISSED = 'Dismissed 1 comment of the last review.';

// An earlier action of the job that ended well: the comment of LAST_REVIEW is dismissed.
async function dismissLastReview(page: Page): Promise<void> {
  page.$('last-review').querySelector('[data-lr="dismiss-all"]')!.click();
  await page.flush();
  page.requests.filter((request) => request.method === 'POST').at(-1)!.respond(200, { ok: true, result: { dismissed: 1 } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, DISMISSED);
}

test('Confirm screenshots from another device asks for the ticket first (it lets automatic landing merge the job), then posts the SHA-256 with the ticket; Cancel posts nothing, leaves the words of the action before and gives the button back; the accepted confirmation says so', async () => {
  const sha256 = 'a'.repeat(64);
  const page = await openJob({ ...detail([VISUAL_ROW], undefined, LAST_REVIEW), visual_confirmation: { sha256, confirmed: null }, confirm_actions: ['screenshots-confirm'] }, true);
  const button = () => confirmButton(page);
  const confirmations = () => page.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/screenshots-confirm'));
  const type = (value: string): void => {
    const input = page.$('remote-confirm-input');
    input.value = value;
    input.dispatch('input');
  };
  await dismissLastReview(page);
  button().click();
  await page.flush();
  assert.deepEqual([page.$('remote-confirm').hidden, page.$('remote-confirm-title').textContent, page.$('remote-confirm-text').textContent],
    [false, 'Type T-1 to continue', 'Confirm screenshots from another device: it lets automatic landing merge this ticket.']);
  page.$('remote-confirm-cancel').click();
  await page.flush();
  assert.deepEqual([confirmations().length, button().textContent, button().disabled], [0, 'Confirm screenshots', false]);
  assert.equal(page.$('action-status').textContent, DISMISSED);
  button().click();
  await page.flush();
  type('T-10');
  assert.equal(page.$('remote-confirm-ok').disabled, true);
  type('T-1');
  page.$('remote-confirm-ok').click();
  await page.flush();
  assert.deepEqual(confirmations().map((request) => [request.path, JSON.parse(request.body ?? '{}')]), [['api/jobs/app/T-1/screenshots-confirm', { sha256, confirm: 'T-1' }]]);
  assert.equal(page.$('action-status').textContent, 'Confirming the screenshots…');
  confirmations()[0]!.respond(200, { ok: true, result: { sha256, actor: 'dashboard', at: END } });
  await page.flush();
  assert.deepEqual([page.$('action-status').textContent, page.$('action-status').className, page.$('toast-text').textContent], [CONFIRMED, 'status ok', 'Screenshots confirmed']);
});

test('Confirm screenshots refused by the server: its code and message stand in place of the words of the action before, never the confirmation\'s, and the button can be pressed again', async () => {
  const sha256 = 'b'.repeat(64);
  const page = await openJob({ ...detail([VISUAL_ROW], undefined, LAST_REVIEW), visual_confirmation: { sha256, confirmed: null } });
  await dismissLastReview(page);
  confirmButton(page).click();
  await page.flush();
  page.requests.filter((request) => request.method === 'POST').at(-1)!.respond(409, { ok: false, error: { code: 'screenshots_unconfirmable', message: 'The job is finished.' } });
  await page.flush();
  assert.deepEqual([page.$('action-status').textContent, page.$('action-status').className], ['screenshots_unconfirmable: The job is finished.', 'status error']);
  assert.deepEqual([confirmButton(page).textContent, confirmButton(page).disabled], ['Confirm screenshots', false]);
});

// ---------- The comparison with the frozen target ----------

// A failed e2e attempt of app/T-1 on iteration 1 compared with its frozen target; the result as read back.
async function comparedAttempt(jobs: JobStore, comparison: E2eBaselineComparison): Promise<ReviewResult> {
  const failed: CommandOutcome = { status: 'fail', reason: 'exit 1', classicReason: null, reusedFrom: null };
  const startedAt = '2026-12-11T10:20:00.000Z';
  await recordCommandResult({ workspace: 'app', ticket: 'T-1', stateDir: join(jobs.root, '..'), cwd: '/wt' }, { step: 'e2e', jobDir: jobs.dir('app', 'T-1'), iteration: 1, startedAt, output: undefined, comparison },
    (s, id, files) => commandResult('e2e', 1, failed, files, { startedAt, endedAt: END }, s, id), { redactor: async () => scrub });
  const found = (await readdir(jobs.dir('app', 'T-1'))).filter((name) => name.startsWith('e2e-1.result-')).sort().at(-1)!;
  return JSON.parse(await readFile(join(jobs.dir('app', 'T-1'), found), 'utf8')) as ReviewResult;
}

test('the evidence GET of an e2e comparison: its authorized text as text/plain, labels redacted; a foreign, unlisted, renamed or linked comparison file is an empty 404', async () => {
  await withDashboard('dash-e2e-comparison', fakeActions(), async (dashboard, { jobs }) => {
    const comparison: E2eBaselineComparison = {
      disposition: 'fixable', target_commit: 'e'.repeat(40), started_at: START, ended_at: END, reason: '1 of the 2 failed specs passed at the target',
      pairs: [{ id: 'login.cy.ts', target: 'passed' }, { id: `${process.env.HOME ?? '/home/someone'}/.ssh/id_rsa spec`, target: 'failed' }],
    };
    const result = await comparedAttempt(jobs, comparison);
    const file = result.evidence.find((each) => each.kind === 'comparison')!;
    assert.equal(file.path, `evidence/e2e/${result.attempt}/baseline-comparison.txt`);
    const reply = await fetchRaw(evidenceUrl(dashboard.url, result, file.path));
    assert.deepEqual([reply.status, reply.headers['content-type'], reply.body], [200, 'text/plain; charset=utf-8', comparisonText(comparison, scrub)]);
    assert.match(reply.body, /- failed, then passed: login\.cy\.ts\n- failed, then failed: spec 2\n/u);
    assert.doesNotMatch(reply.body, /\.ssh/u);
    const refusedWith = async (url: URL): Promise<void> => {
      const answer = await fetchRaw(url);
      assert.deepEqual([answer.status, answer.body], [404, ''], String(url));
    };
    // Another job's route, and the same name in a tests attempt's folder the tests result does not list.
    await refusedWith(evidenceUrl(dashboard.url, result, file.path, 'T-0'));
    const tests = await writeResult(join(jobs.dir('app', 'T-1'), 'tests-1.json'), START, (attempt) =>
      commandResult('tests', 1, { status: 'fail', reason: 'exit 1', classicReason: null, reusedFrom: null }, { evidence: [], omissions: [] }, { startedAt: START, endedAt: END }, scrub, attempt));
    const testsResult = JSON.parse(await readFile(tests, 'utf8')) as ReviewResult;
    await mkdir(join(jobs.dir('app', 'T-1'), 'evidence', 'tests', testsResult.attempt), { recursive: true });
    await writeFile(join(jobs.dir('app', 'T-1'), 'evidence', 'tests', testsResult.attempt, 'baseline-comparison.txt'), 'forged');
    await refusedWith(evidenceUrl(dashboard.url, testsResult, `evidence/tests/${testsResult.attempt}/baseline-comparison.txt`));
    // A file beside it the result does not list, then a link in its place.
    const folder = join(jobs.dir('app', 'T-1'), 'evidence', 'e2e', result.attempt);
    await writeFile(join(folder, 'other-comparison.txt'), 'forged');
    await refusedWith(evidenceUrl(dashboard.url, result, `evidence/e2e/${result.attempt}/other-comparison.txt`));
    await rm(join(folder, 'baseline-comparison.txt'));
    await symlink(join(folder, 'other-comparison.txt'), join(folder, 'baseline-comparison.txt'));
    await refusedWith(evidenceUrl(dashboard.url, result, file.path));
  });
});

test('an e2e attempt compared with its frozen target shows its comparison as "Baseline comparison", one click away', async () => {
  const compared = '20261211T115000000Z-00000026';
  const file = (kind: string, name: string, note: string) => ({ kind, path: `evidence/e2e/${compared}/${name}`, note, producer: 'e2e', created_at: END });
  const page = await openJob(detail([{
    ...result('e2e', compared, 2, 'fail', []), reason: 'exit 1',
    evidence: [file('log', 'output.log', 'the output'), file('comparison', 'baseline-comparison.txt', 'comparison with the frozen delivery target')],
  }]));
  const [block] = page.$('review-results-body').children as FakeElement[];
  const [attempt] = block!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual(attempt!.querySelectorAll('.expected').map((line) => line.textContent), ['output.log (the output)', 'Baseline comparison']);
  const link = attempt!.querySelectorAll('a').at(-1)!;
  assert.deepEqual([link.textContent, link.href, link.target, link.rel], [
    'Baseline comparison', `api/jobs/app/T-1/evidence?attempt=${compared}&path=${encodeURIComponent(`evidence/e2e/${compared}/baseline-comparison.txt`)}`, '_blank', 'noopener noreferrer',
  ]);
});

// ---------- The advisory screenshot verdicts (SF-398) ----------

test('the live updates: Codex\'s verdicts on the current capture send the open job page its detail without a state change, with visual_judgement by case id', async () => {
  await withDashboard('dash-results-visual-judgement', fakeActions(), async (dashboard, { jobs, job }) => {
    // The run's approval frozen at the claim: an approved Task with no [visual] criterion, so only unexpected verdicts show.
    const task = '# T-1: Demo\n\n## Acceptance\n\n- The tests pass.\n';
    await freezeApprovedAcceptance(jobs.dir('app', 'T-1'), { read: async () => [{ ts: job.created_at, kind: 'plan_approved', by: 'you', sha256: taskSha256(task) }] }, job, task);
    const followed = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    await followed.next('job');
    const visual = await visualAttempt(jobs, '20261211T120000000Z-00000061');
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'visual_capture', attempt: visual.attempt, status: 'needs_human', cases: 2, different: 1 });
    const captured = await followed.next('job');
    assert.equal(captured.visual_judgement, null);
    const sha256 = (captured.visual_confirmation as { sha256: string }).sha256;
    const verdicts = [{ id: 'board', kind: 'unexpected' as const, reason: 'The header moved.' }];
    await jobs.appendEvent('app', 'T-1', { ts: END, iteration: 1, type: 'visual_judgement', version: 1, created_at: job.created_at, attempt: visual.attempt, sha256, verdicts });
    const judged = await followed.next('job');
    assert.deepEqual(judged.visual_judgement, { sha256, verdicts: { board: { kind: 'unexpected', reason: 'The header moved.' } } });
    assert.equal((judged.job as { state: string }).state, 'awaiting_review');
    followed.close();
  });
});

// Each case line of the shown visual attempts with its advisory verdict: the attempt, the case, the verdict's kind and text (null: none shown).
const verdictLines = (page: Page) => page.$('review-results-body').querySelectorAll('.expected').filter((line) => line.dataset.case !== undefined).map((line) => {
  const advice = line.querySelectorAll('div').find((node) => node.dataset.verdict !== undefined);
  return [line.closest('li')?.dataset.attempt ?? null, line.dataset.case, advice?.dataset.verdict ?? null, advice?.textContent ?? null];
});

test('Paired screenshots\' verdicts: No verdict on each current differing case until the advice comes, then Expected with its criterion or Unexpected with its reason; they stay once Confirmed; a newer capture shows No verdict and asks its own confirmation', async () => {
  const sha256 = 'e'.repeat(64);
  const open = { ...detail([VISUAL_ROW]), visual_confirmation: { sha256, confirmed: null } };
  const page = await openJob({ ...open, visual_judgement: null });
  // Only the differing case of the current result: the failed and the equal case keep their lines as they were.
  assert.deepEqual(verdictLines(page), [[VISUAL, '1', 'none', 'No verdict'], [VISUAL, '3', null, null], [VISUAL, '2', null, null]]);
  await emit(page, { ...open, visual_judgement: { sha256, verdicts: { 'case-1': { kind: 'expected', criterion: 'V2', text: '[visual] The board shows the lamps.' } } } });
  assert.deepEqual(verdictLines(page)[0], [VISUAL, '1', 'expected', 'Expected V2: [visual] The board shows the lamps.']);
  await emit(page, { ...open, visual_judgement: { sha256, verdicts: { 'case-1': { kind: 'unexpected', reason: 'The header moved.' } } } });
  const judged = { ...open, visual_judgement: { sha256, verdicts: { 'case-1': { kind: 'unexpected', reason: 'The header moved.' } } } };
  assert.deepEqual(verdictLines(page)[0], [VISUAL, '1', 'unexpected', 'Unexpected The header moved.']);
  // Advice of another SHA-256 than the current result's is none.
  await emit(page, { ...open, visual_judgement: { sha256: 'f'.repeat(64), verdicts: { 'case-1': { kind: 'unexpected', reason: 'Stale.' } } } });
  assert.deepEqual(verdictLines(page)[0], [VISUAL, '1', 'none', 'No verdict']);
  await emit(page, judged);
  // Confirm posts the capture's SHA-256; once Confirmed, the verdict stays.
  page.$('review-results-body').querySelectorAll('button').find((node) => node.textContent === 'Confirm screenshots')!.click();
  await page.flush();
  assert.deepEqual(page.requests.filter((request) => request.method === 'POST').map((request) => [request.path, JSON.parse(request.body ?? '{}')]), [['api/jobs/app/T-1/screenshots-confirm', { sha256 }]]);
  await emit(page, { ...judged, visual_confirmation: { sha256, confirmed: { at: END, actor: 'dashboard' } } });
  assert.deepEqual(verdictLines(page)[0], [VISUAL, '1', 'unexpected', 'Unexpected The header moved.']);
  // A newer capture of the iteration: its differing case shows No verdict and asks its own confirmation; the older one shows none.
  const newer = '20261211T130000000Z-00000062';
  const newerRow = visualRow(newer, 'pass', null, [visualCase(newer, 1, 'Board', 'different', ['base', 'change', 'diff'])], [visualFile(newer, 'base', 1), visualFile(newer, 'change', 1), visualFile(newer, 'diff', 1)]);
  const next = 'a'.repeat(64);
  await emit(page, { ...detail([VISUAL_ROW, newerRow]), visual_confirmation: { sha256: next, confirmed: null }, visual_judgement: judged.visual_judgement });
  const lines = verdictLines(page);
  assert.deepEqual(lines.filter((line) => line[2] !== null), [[newer, '1', 'none', 'No verdict']]);
  assert.deepEqual(page.$('review-results-body').querySelectorAll('.expected').filter((line) => line.dataset.confirmation !== undefined).map((line) => [line.dataset.confirmation, line.closest('li')?.dataset.attempt]), [['open', newer]]);
});

// ---------- The files that commands left (src/dashboard-step-files.ts, web/step-files.ts) ----------

const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox";
const CHART = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(300, 0x33)]);
const NOTES = '# Three ways to greet\n';
const stepFileUrl = (base: URL, { session, iteration }: Pick<CommandVisit, 'session' | 'iteration'>, path: string, view = 'info', more: Record<string, string> = {}, ticket = 'T-1'): URL =>
  new URL(`api/jobs/app/${ticket}/step-file?${new URLSearchParams({ run: '2026-11-01T10:00:00.000Z', attempt: session, iteration: String(iteration), path, view, ...more })}`, base);

// The dashboard over T-1, a job of the commands draw, which names a chart and notes, and tell, which
// names nothing.
async function withCommands(name: string, work: (base: URL, commands: CommandJob, jobs: JobStore) => Promise<void>, files: readonly string[] = ['art/chart.png', 'notes.md']): Promise<void> {
  await withDashboard(name, fakeActions(), async (dashboard, { jobs, job: saved }) => work(dashboard.url, await commandJob(jobs, saved, { draw: files, tell: null }), jobs));
}

const statusOf = async (url: URL): Promise<number> => {
  const reply = await fetchRaw(url);
  assert.ok(reply.status === 200 || reply.body === '', `${reply.status} has no body`);
  return reply.status;
};
const latestOf = async (base: URL): Promise<unknown> => (JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body) as { step_files?: { latest: unknown } }).step_files?.latest;

test('the step-file GET: each visit has its own bytes under the same name, from the live gap before the binding on; the detail names the last visit alone, and a newer failure, an interruption or no result leaves no older files there', async () => {
  await withCommands('dash-step-files', async (base, commands, jobs) => {
    const body = async (visit: CommandVisit): Promise<string> => (await fetchRaw(stepFileUrl(base, visit, 'notes.md', 'download'))).body;
    assert.deepEqual(await latestOf(base), {});
    const files = (notes: string): Record<string, string | Buffer> => ({ 'art/chart.png': CHART, 'notes.md': notes });
    const first = await commands.visit('draw', 'completed', files('one'));
    assert.deepEqual(await latestOf(base), { draw: first.session });
    const told = await commands.visit('tell', 'completed', {});
    assert.deepEqual([await latestOf(base), await statusOf(stepFileUrl(base, told, 'notes.md'))], [{ draw: first.session }, 404]);

    // The command ended and its result is saved, but the checkpoint is not bound to it yet.
    const second = await commands.visit('draw', 'ended', files('two'), 1);
    assert.deepEqual([await body(first), await body(second), await latestOf(base)], ['one', 'two', {}]);
    const third = await commands.visit('draw', 'bound', files('three'), 1);
    assert.deepEqual([await body(third), await latestOf(base)], ['three', { draw: third.session }]);
    commands.checkpoint.attempts[third.visit]!.disposition = 'completed';
    await commands.save();
    assert.deepEqual([await body(third), await latestOf(base)], ['three', { draw: third.session }]);
    // The live updates send the same detail as the read.
    const stream = await openStream(new URL('api/stream?job=app/T-1', base));
    try {
      assert.deepEqual((await stream.next('job') as { step_files: unknown }).step_files, { latest: { draw: third.session } });
    } finally {
      stream.close();
    }

    const failed = await commands.visit('draw', 'completed');
    assert.deepEqual([await latestOf(base), await statusOf(stepFileUrl(base, failed, 'notes.md')), await body(third)], [{}, 404, 'three']);
    // A command that runs has nothing, also when it left the folder of its files without a result.
    const orphan = await commands.visit('draw', 'running');
    const folder = join(jobs.iterationDir('app', 'T-1', 0), `own-files-${orphan.session}`);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'notes.md'), 'four');
    assert.deepEqual([await latestOf(base), await statusOf(stepFileUrl(base, orphan, 'notes.md'))], [{}, 404]);
    // An interrupted visit is refused, although its session has a saved answer. So it is once it is bound.
    commands.checkpoint.attempts[orphan.visit]!.disposition = 'interrupted';
    const cut = await commands.visit('draw', 'interrupted', files('five'));
    assert.equal(await statusOf(stepFileUrl(base, cut, 'notes.md')), 404);
    const bound = await commands.visit('draw', 'bound', files('six'));
    commands.checkpoint.attempts[bound.visit]!.disposition = 'interrupted';
    await commands.save();
    assert.deepEqual([await latestOf(base), await statusOf(stepFileUrl(base, bound, 'notes.md'))], [{}, 404]);
    // A visit that ended has only what it is bound to.
    const ended = await commands.visit('draw', 'ended', files('seven'));
    assert.equal(await body(ended), 'seven');
    commands.checkpoint.attempts[ended.visit]!.disposition = 'completed';
    await commands.save();
    assert.deepEqual([await latestOf(base), await statusOf(stepFileUrl(base, ended, 'notes.md'))], [{}, 404]);
  });
});

test('the step-file GET refuses an invalid binding, although the visit\'s own answer can be read, a result that does not fit the frozen command, and one that is gone; without a verified workflow the detail has no step_files', async () => {
  await withCommands('dash-step-files-binding', async (base, commands, jobs) => {
    const files = { 'art/chart.png': CHART, 'notes.md': NOTES };
    const visit = await commands.visit('draw', 'bound', files);
    const url = stepFileUrl(base, visit, 'notes.md');
    const record = commands.checkpoint.attempts[visit.visit]!;
    const ref = record.resultRef!;
    assert.deepEqual([await statusOf(url), await latestOf(base)], [200, { draw: visit.session }]);
    const refused = async (why: string): Promise<void> => assert.deepEqual([await statusOf(url), await latestOf(base)], [404, {}], why);
    record.resultRef = { ...ref, sha256: '0'.repeat(64) };
    await commands.save();
    await refused('another digest');
    record.resultRef = ref;
    record.judged = true;
    await commands.save();
    await refused('bound as a judgement');
    delete record.judged;
    await commands.save();
    assert.equal(await statusOf(url), 200);

    // The result names one file less than the command declares.
    const path = join(commands.dir, ref.path);
    const saved = await readFile(path, 'utf8');
    const text = JSON.parse(saved) as ReviewResult;
    const less = JSON.stringify({ ...text, own: { ...text.own!, files: text.own!.files!.slice(1) } });
    await writeFile(path, less);
    record.resultRef = { ...ref, sha256: createHash('sha256').update(less).digest('hex') };
    await commands.save();
    await refused('one file less');
    record.resultRef = ref;
    await commands.save();
    await rm(path);
    await refused('no result');
    await writeFile(path, saved);
    assert.equal(await statusOf(url), 200);

    const checkpoint = join(commands.dir, CHECKPOINT_FILE);
    await writeFile(checkpoint, '{');
    await refused('no valid checkpoint');
    await commands.save();
    const snapshot = join(commands.dir, SNAPSHOT_FILE);
    const kept = await readFile(snapshot, 'utf8');
    await rm(snapshot);
    assert.deepEqual([await statusOf(url), await latestOf(base)], [404, undefined]);
    await writeFile(snapshot, kept);
    assert.equal(await statusOf(url), 200);
    await jobs.write({ ...commands.job, engine: 'classic' });
    assert.deepEqual([await statusOf(url), await latestOf(base)], [404, undefined]);
  });
  // A workflow whose commands leave no files.
  await withDashboard('dash-step-files-none', fakeActions(), async (dashboard, { jobs, job: saved }) => {
    await (await commandJob(jobs, saved, { tell: null })).visit('tell', 'completed', {});
    assert.equal(await latestOf(dashboard.url), undefined);
  });
});

// The same job with steps that Claude reads in the place of the commands: draw judges unless findings
// says otherwise, and names the files. visit adds one as the engine leaves it after a judging session,
// with its event: bound and completed, or waiting for its binding. An answer that was cut off keeps no files.
async function withSkills(name: string, work: (base: URL, commands: CommandJob, visit: (judges: boolean, bound: boolean, more?: { cutOff?: true }) => Promise<CommandVisit>, stream: () => Promise<Array<Record<string, unknown>>>) => Promise<void>, findings: 'fail' | 'comments' = 'fail'): Promise<void> {
  const declared = ['art/chart.png', 'notes.md'];
  await withDashboard(name, fakeActions(), async (dashboard, { jobs, job: saved }) => {
    const commands = await commandJob(jobs, saved, { draw: declared, tell: null });
    const { workflow } = buildWorkflow('reading', JSON.stringify({
      schema_version: 1, id: 'reading', limits: { iterations: null, cost_usd: null, codex_tokens: null },
      bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { study: { executor: 'claude', handler: 'skill' } } },
      flow: { id: 'root', kind: 'sequential', children: [{ id: 'draw', executor: 'claude', action: 'study', skills: ['tdd'], findings }, { id: 'tell', executor: 'claude', action: 'study', skills: ['tdd'] }] },
    }));
    const frozen = validateEffectiveWorkflow({ ...workflow, flow: { ...workflow.flow, children: workflow.flow.children.map((step) => (step.id === 'draw' ? { ...step, files: declared } : step)) } });
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: frozen.id, workflow: frozen, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
    const digest = workflowSnapshotDigest(payload);
    await writeWorkflowSnapshot(commands.dir, Buffer.from(JSON.stringify({ digest, payload })));
    commands.checkpoint.snapshot_digest = digest;
    const visit = async (judges: boolean, bound: boolean, { cutOff }: { cutOff?: true } = {}): Promise<CommandVisit> => {
      const made = await commands.visit('draw', 'running');
      const { startedAt } = commands.checkpoint.attempts[made.visit]!;
      const outcome: OwnStepOutcome = {
        ok: true, output: { summary: 'Drawn.', comments: judges ? [{ path: 'README.md', line: 1, text: 'Use fewer colours.', kind: 'change' }] : [] }, costUsd: 0.02, usage: null, model: 'opus', startedAt, endedAt: startedAt,
      };
      const collected = [CHART, Buffer.from(NOTES)].map((data, index) => ({ path: declared[index]!, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), data }));
      const ref = await recordOwnStep(jobs, commands.job, 0, 'draw', outcome, 'fail', { reviewModel: undefined, reviewEffort: 'high' }, cutOff === true, { visit: made.visit, session: made.session, routable: cutOff !== true, declared, collected });
      assert.ok(ref !== undefined);
      await jobs.appendEvent('app', 'T-1', {
        ts: startedAt, iteration: 0, ...ownStepEvent('draw', outcome, cutOff === true ? 'comments' : 'fail', ref, new Redactor({ cwd: '/wt' })), ...(cutOff === true ? { ignored: true as const } : { files: fileNames(collected) }),
      });
      if (bound) {
        const sha256 = createHash('sha256').update(await readFile(join(commands.dir, ref.path))).digest('hex');
        Object.assign(commands.checkpoint.attempts[made.visit]!, {
          disposition: 'completed', adapterAttempt: made.session, resultRef: { attempt: made.session, path: ref.path, step: 'skill', iteration: 0, sha256 }, ...(judges ? { judged: true } : {}),
        });
        commands.checkpoint.results.draw = { stepId: 'draw', attempt: made.visit, status: judges ? 'fail' : 'pass', findings: [] };
      }
      await commands.save();
      return made;
    };
    const stream = async (): Promise<Array<Record<string, unknown>>> => {
      const context = streamContext(jobs, 'app', 'T-1');
      const lines = (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('"own_step"'));
      return (await Promise.all(lines.map((line, index) => lineEntries(line, index, context)))).flat() as unknown as Array<Record<string, unknown>>;
    };
    await work(dashboard.url, commands, visit, stream);
  });
}

for (const judges of [false, true]) {
  test(`the files of a step with skills that ${judges ? 'asks for changes' : 'passes'}: the Stream names them and the step-file GET opens them, before and after the binding; a visit that was cut off and a manifest at odds with the workflow open nothing`, async () => {
    await withSkills(`dash-step-files-skill-${judges}`, async (base, commands, visit, stream) => {
      const names = [{ path: 'art/chart.png', bytes: CHART.length }, { path: 'notes.md', bytes: NOTES.length }];
      for (const bound of [false, true]) {
        const made = await visit(judges, bound);
        const url = (path: string, view: string): URL => stepFileUrl(base, made, path, view);
        const info = await fetchRaw(url('art/chart.png', 'info'));
        assert.deepEqual([info.status, (JSON.parse(info.body) as { kind: string }).kind], [200, 'picture'], String(bound));
        assert.equal((await fetchRaw(url('notes.md', 'download'))).body, NOTES);
        assert.deepEqual(await latestOf(base), bound ? { draw: made.session } : {}, 'the detail names what is bound');
        const entry = (await stream()).at(-1)!;
        assert.deepEqual([entry.t, entry.who, entry.files, entry.attempt, entry.changes_requested], ['own_step', 'claude', names, made.session, judges ? 1 : undefined]);
        // The page draws a row for each of them under the visit.
        const page = await openJob(detail([], { draw: made.session }));
        page.streams.at(-1)!.emit('entries', { line: 1, entries: [entry] });
        await page.flush();
        assert.deepEqual(page.document.querySelector('[data-own-step="draw"]')!.querySelectorAll('.step-file-path').map((path) => path.textContent), ['art/chart.png (308 B)', 'notes.md (22 B)']);
      }

      // The manifest names one file less than the step declares, before the binding and after it.
      for (const bound of [false, true]) {
        const odd = await visit(judges, bound);
        assert.equal(await statusOf(stepFileUrl(base, odd, 'notes.md')), 200);
        const path = join(commands.dir, 'iterations', '000', `skill.result-${odd.session}.json`);
        const saved = JSON.parse(await readFile(path, 'utf8')) as ReviewResult;
        const less = JSON.stringify({ ...saved, own: { ...saved.own!, files: saved.own!.files!.slice(1) } });
        await writeFile(path, less);
        const record = commands.checkpoint.attempts[odd.visit]!;
        if (record.resultRef !== undefined) {
          record.resultRef = { ...record.resultRef, sha256: createHash('sha256').update(less).digest('hex') };
          await commands.save();
        }
        assert.deepEqual([await statusOf(stepFileUrl(base, odd, 'notes.md')), await latestOf(base)], [404, {}], String(bound));
      }

      const cut = await visit(judges, false, { cutOff: true });
      assert.deepEqual([await statusOf(stepFileUrl(base, cut, 'notes.md')), await latestOf(base)], [404, {}]);
      assert.equal((await stream()).at(-1)!.files, undefined);
      // An interrupted visit is refused, although its session has a saved answer with its files.
      const interrupted = await visit(judges, true);
      commands.checkpoint.attempts[interrupted.visit]!.disposition = 'interrupted';
      await commands.save();
      assert.deepEqual([await statusOf(stepFileUrl(base, interrupted, 'notes.md')), await latestOf(base)], [404, {}]);
    });
  });
}

test('the step-file GET opens the files of a pass of a step that only comments, and none of a judgement there, before and after the binding', async () => {
  await withSkills('dash-step-files-comments', async (base, _commands, visit) => {
    for (const bound of [false, true]) {
      const passed = await visit(false, bound);
      assert.deepEqual([await statusOf(stepFileUrl(base, passed, 'notes.md')), await latestOf(base)], [200, bound ? { draw: passed.session } : {}]);
      const judged = await visit(true, bound);
      assert.deepEqual([await statusOf(stepFileUrl(base, judged, 'notes.md')), await latestOf(base)], [404, {}], String(bound));
    }
  }, 'comments');
});

test('the step-file GET refuses a session and iteration that two visits claim, for a bound result and for a saved answer before its binding; the same session in another iteration is another visit', async () => {
  for (const state of ['completed', 'ended'] as const) {
    await withCommands(`dash-step-files-twice-${state}`, async (base, commands) => {
      const visit = await commands.visit('draw', state, { 'art/chart.png': CHART, 'notes.md': NOTES });
      const url = stepFileUrl(base, visit, 'notes.md');
      assert.equal(await statusOf(url), 200);
      const { attempts } = commands.checkpoint;
      for (const stepId of ['draw', 'tell']) {
        const claim = (iteration: number): void => {
          attempts['20261211T101559000Z-00000059'] = { stepId, startedAt: '2026-12-11T10:15:59.000Z', usageKeys: [], disposition: 'completed', artifacts: [], own_launch: { session: visit.session, iteration } };
        };
        claim(visit.iteration);
        await commands.save();
        assert.equal(await statusOf(url), 404, `${state}, also claimed by ${stepId}`);
        claim(visit.iteration + 1);
        await commands.save();
        assert.equal(await statusOf(url), 200, `${state}, another iteration of ${stepId}`);
      }
    });
  }
});

test('the step-file GET takes each of its five parameters once and names one run, visit and listed file: anything else, another run of the ticket and a request without the token are an empty 404; a listed file that is linked, grew, went or was edited is 410', async () => {
  await withCommands('dash-step-files-address', async (base, commands, jobs) => {
    const visit = await commands.visit('draw', 'completed', { 'art/chart.png': CHART, 'notes.md': NOTES });
    const url = (more: Record<string, string> = {}, path = 'notes.md'): URL => stepFileUrl(base, visit, path, 'preview', more);
    assert.equal(await statusOf(url()), 200);
    const without = (key: string): URL => {
      const cut = url();
      cut.searchParams.delete(key);
      return cut;
    };
    const twice = (key: string): URL => new URL(`${url().href}&${key}=${encodeURIComponent(url().searchParams.get(key)!)}`);
    for (const bad of [
      ...['run', 'attempt', 'iteration', 'path', 'view'].flatMap((key) => [without(key), twice(key), url({ [key]: '' })]), url({ extra: '1' }),
      url({ run: '2026-11-01T10:00:00.001Z' }), url({ run: '2026-11-01T10:00:00Z' }), url({ iteration: '1' }), url({ iteration: '00' }), url({ iteration: '-0' }), url({ iteration: '0.0' }), url({ attempt: visit.visit }), url({ attempt: '20261211T101501500Z-ffffffff' }),
      url({ view: 'raw' }), url({}, 'art'), url({}, 'art/notes.md'), url({}, './notes.md'), url({}, 'art/../notes.md'), url({}, '/notes.md'), url({}, 'NOTES.md'), url({}, '../job.json'),
      stepFileUrl(base, visit, 'notes.md', 'preview', {}, 'T-0'), stepFileUrl(base, visit, 'notes.md', 'preview', {}, 'T-9'), new URL(`/api/jobs/app/T-1/step-file${url().search}`, base),
    ]) {
      assert.equal(await statusOf(bad), 404, bad.href);
    }

    const folder = join(jobs.iterationDir('app', 'T-1', 0), `own-files-${visit.session}`);
    await writeFile(join(folder, 'other.md'), 'not listed');
    assert.equal(await statusOf(url({}, 'other.md')), 404);
    const kept = join(folder, 'notes.md');
    const outside = join(jobs.root, '..', 'outside.md');
    await writeFile(outside, NOTES);
    const gone = async (why: string): Promise<void> => {
      for (const view of ['info', 'preview', 'download']) {
        assert.equal(await statusOf(url({ view })), 410, `${why}: ${view}`);
      }
    };
    await writeFile(kept, NOTES.toUpperCase());
    await gone('edited to the same size');
    await writeFile(kept, `${NOTES}x`);
    await gone('more than its saved size');
    await rm(kept);
    await gone('missing');
    await symlink(outside, kept);
    await gone('a link');
    await rm(kept);
    await link(outside, kept);
    await gone('a second name of another file');
    await rm(kept);
    await writeFile(kept, NOTES);
    assert.equal(await statusOf(url()), 200);
    const art = join(folder, 'art');
    await rename(art, join(folder, 'moved'));
    await symlink(join(folder, 'moved'), art);
    assert.equal(await statusOf(url({}, 'art/chart.png')), 410, 'through a linked folder');

    // The run goes to the archive with its files, and another one takes the ticket and has none of them.
    await jobs.archive('app', 'T-1');
    assert.equal(await statusOf(url()), 200);
    await jobs.write({ ...commands.job, created_at: '2026-12-12T10:00:00.000Z' });
    assert.deepEqual([await statusOf(url()), await statusOf(url({ run: '2026-12-12T10:00:00.000Z' }))], [200, 404]);
    for (const bad of [url({ run: '2026-11-01T10:00:00Z' }), url({ extra: '1' }), new URL(`${url().href}&run=${encodeURIComponent('2026-11-01T10:00:00.000Z')}`), url({ view: 'raw' }), url({}, 'other.md'), url({ iteration: '1' })]) {
      assert.equal(await statusOf(bad), 404, bad.href);
    }
  });
});

// ---------- The results of an archived run (src/dashboard-archives.ts) ----------

const FIRST_RUN = '2026-11-01T10:00:00.000Z';
const SECOND_RUN = '2026-11-02T10:00:00.000Z';
const THIRD_RUN = '2026-11-03T10:00:00.000Z';
const DRAWN = ['art/chart.png', 'notes.md'];

interface OwnEnd {
  // What a session or a command that passed said, with its comments. One that starts with "Change" asks for a change.
  summary?: string;
  comments?: string[];
  // Only on a failure.
  message?: string;
  command?: OwnStepOutcome['command'];
  answer?: OwnStepOutcome['answer'];
}
interface OwnRun extends CommandJob {
  // Adds a visit of a step with the end that a session, a command or a person gave it, its result, its
  // files and its event written as the engine writes them. unbound leaves it waiting for its binding.
  end(step: string, end: OwnEnd, files?: Readonly<Record<string, string | Buffer>>, unbound?: true): Promise<CommandVisit>;
  // Ends the job in this state and moves it to the archive, in a folder of this stamp.
  archive(state: Job['state'], stamp: string, more?: Partial<Job>): Promise<string>;
}

const says = (summary: string, ...comments: string[]): OwnEnd => ({ summary, comments });

// A job whose saved workflow has a step of each kind: theme reads and may ask for changes, like_it asks
// a person, and on a No its edge leads past extra to draw, a command that leaves files. quiet runs only
// after a failed draw, off is disabled, and tell is the last one.
async function ownRun(jobs: JobStore, from: Job, created: string): Promise<OwnRun> {
  const made = await commandJob(jobs, { ...from, created_at: created }, { draw: DRAWN });
  const command = { executor: 'sh', action: 'run', command: 'go', lock: null, ports: [] };
  const { workflow } = buildWorkflow('studio', JSON.stringify({
    schema_version: 1, id: 'studio', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { sh: { kind: 'command', handler: 'command' }, claude: { kind: 'agent', handler: 'claude' }, me: { kind: 'builtin', handler: 'builtin' } },
      actions: { run: { executor: 'sh', handler: 'run' }, study: { executor: 'claude', handler: 'skill' }, ask: { executor: 'me', handler: 'question' } }, commands: { go: { shell: 'true' } },
    },
    flow: {
      id: 'root', kind: 'sequential',
      children: [
        { id: 'theme', executor: 'claude', action: 'study', skills: ['tdd'], findings: 'fail' }, { id: 'like_it', executor: 'me', action: 'ask', text: 'Do you like it?' },
        { id: 'extra', ...command }, { id: 'draw', ...command }, { id: 'quiet', ...command, when: { result: 'draw', status: 'fail' } }, { id: 'off', ...command, optional: true, enabled: false }, { id: 'tell', ...command },
      ],
    },
    transitions: [{ id: 'again', from: { node: 'theme', status: 'fail' }, to: 'theme', cap: 3 }, { id: 'past', from: { node: 'like_it', status: 'fail' }, to: 'draw' }, { id: 'redo', from: { node: 'tell', status: 'fail' }, to: 'draw', cap: 3 }],
  }));
  const declared: Readonly<Record<string, readonly string[]>> = { theme: ['notes.md'], draw: DRAWN };
  const frozen = validateEffectiveWorkflow({
    ...workflow, flow: { ...workflow.flow, children: workflow.flow.children.map((step) => ({ ...step, ...(declared[step.id] === undefined ? {} : { files: declared[step.id] }) })) },
  });
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: frozen.id, workflow: frozen, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(made.dir, Buffer.from(JSON.stringify({ digest, payload })));
  made.checkpoint.snapshot_digest = digest;
  made.checkpoint.position = { stepId: 'theme', attempt: null };
  await made.save();
  return {
    ...made,
    async end(step, { summary = '', comments = [], message, command: ended, answer }, files, unbound) {
      const visit = await made.visit(step, 'running');
      const record = made.checkpoint.attempts[visit.visit]!;
      const collected = Object.entries(files ?? {}).map(([path, text]) => {
        const data = Buffer.from(text);
        return { path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), data };
      });
      const outcome = {
        costUsd: 0, usage: null, model: null, startedAt: record.startedAt, endedAt: record.startedAt, ...(ended === undefined ? {} : { command: ended }), ...(answer === undefined ? {} : { answer }),
        ...(message === undefined ? { ok: true, output: { summary, comments: comments.map((text) => ({ path: 'README.md', line: 1, text, kind: text.startsWith('Change') ? 'change' : 'follow_up' })) } } : { ok: false, message }),
      } as OwnStepOutcome;
      const names = declared[step];
      const ref = await recordOwnStep(jobs, made.job, 0, step, outcome, step === 'theme' ? 'fail' : 'comments', { reviewModel: undefined }, false, {
        visit: visit.visit, session: visit.session, routable: true, ...(names === undefined ? {} : { declared: names }), ...(collected.length === 0 ? {} : { collected }),
      });
      assert.ok(ref !== undefined);
      await jobs.appendEvent('app', 'T-1', {
        ts: record.startedAt, iteration: 0, ...ownStepEvent(step, outcome, step === 'theme' ? 'fail' : 'comments', ref, new Redactor({ cwd: '/wt' })), ...(collected.length === 0 ? {} : { files: fileNames(collected) }),
      });
      const judged = outcome.ok && comments.some((text) => step === 'theme' && text.startsWith('Change'));
      if (unbound === undefined) {
        const sha256 = createHash('sha256').update(await readFile(join(made.dir, ref.path))).digest('hex');
        Object.assign(record, { disposition: 'completed', adapterAttempt: visit.session, resultRef: { attempt: visit.session, path: ref.path, step: 'skill', iteration: 0, sha256 }, ...(judged ? { judged: true } : {}) });
        made.checkpoint.results[step] = { stepId: step, attempt: visit.visit, status: judged || !outcome.ok ? 'fail' : 'pass', findings: [] };
        await made.save();
      }
      return visit;
    },
    async archive(state, stamp, more = {}) {
      await jobs.write({ ...made.job, state, ...more });
      const dir = join(jobs.root, 'app', `T-1.${stamp}`);
      await rename(made.dir, dir);
      return dir;
    },
  };
}

interface ArchiveReply { kind?: string; steps?: Array<{ step: string; state: string; result: Record<string, unknown> | null }> | null; branch?: string }
const archiveUrl = (base: URL, run: string): URL => new URL(`api/jobs/app/T-1/archived-mr?run=${encodeURIComponent(run)}`, base);
async function archiveOf(base: URL, run: string): Promise<ArchiveReply | number> {
  const reply = await fetchRaw(archiveUrl(base, run));
  assert.ok(reply.status === 200 || reply.body === '', `${reply.status} has no body`);
  return reply.status === 200 ? JSON.parse(reply.body) as ArchiveReply : reply.status;
}
const statesOf = (reply: ArchiveReply | number): unknown => (typeof reply === 'number' ? reply : reply.steps?.map(({ step, state }) => `${step} ${state}`) ?? reply.steps);
const resultAt = (reply: ArchiveReply | number, step: string): Record<string, unknown> | null | undefined => (typeof reply === 'number' ? undefined : reply.steps?.find((each) => each.step === step)?.result);
const fileOfRun = (base: URL, run: string, visit: CommandVisit, path = 'notes.md', view = 'download'): URL => stepFileUrl(base, visit, path, view, { run });

const drawFiles = (notes: string): Record<string, string | Buffer> => ({ 'art/chart.png': CHART, 'notes.md': notes });
const command = (exitCode: number, lines: string): OwnEnd => (exitCode === 0
  ? { command: { exitCode, lines } } : { message: `It ended with exit code ${exitCode}.`, command: { exitCode, lines } });

// A run that went through every kind of end: a judgement, a second visit of the same step, a No that
// leads past a step, a command that left files, one that its condition skipped and one that failed.
async function wholeRun(jobs: JobStore, from: Job, created: string, words: string): Promise<{ run: OwnRun; visits: Record<string, CommandVisit> }> {
  const run = await ownRun(jobs, from, created);
  const judged = await run.end('theme', says(`${words} one`, 'Change the title.'), { 'notes.md': `${words} judged` });
  const theme = await run.end('theme', says(`${words} two`, 'Change the title.', 'Change the end.', 'A nice start.'), { 'notes.md': `${words} theme` });
  const liked = await run.end('like_it', { message: 'The answer is No.', answer: { yes: false, text: 'Too loud.' } });
  const draw = await run.end('draw', command(0, `${words} drawn`), drawFiles(`${words} drawn`));
  const tell = await run.end('tell', command(3, `${words} told`));
  return { run, visits: { judged, theme, liked, draw, tell } };
}

test('the page of an archived run: two archives of one ticket and a newer run on the Board each give their own steps and files; a repeated step has its last visit, a skipped one and one that an edge passed are left out, a judgement keeps its files, an answer and an exit code are named', async () => {
  await withDashboard('dash-archive-results', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const first = await wholeRun(jobs, job, FIRST_RUN, 'First');
    await first.run.archive('completed', '20261101T120000Z');
    const second = await wholeRun(jobs, job, SECOND_RUN, 'Second');
    const dir = await second.run.archive('completed', '20261102T120000Z');
    const live = await wholeRun(jobs, job, THIRD_RUN, 'Third');
    for (const [run, words, { visits }] of [[FIRST_RUN, 'First', first], [SECOND_RUN, 'Second', second]] as const) {
      const reply = await archiveOf(base, run);
      assert.deepEqual(reply, {
        kind: 'results', workspace: 'app', ticket: 'T-1', created_at: run,
        steps: [
          { step: 'theme', state: 'saved', result: {
            attempt: visits.theme!.session, iteration: 0, status: 'fail', summary: `${words} two`, error: 'It asks for 2 changes.', left_out: 0, changes_requested: 2, files: [{ path: 'notes.md', bytes: `${words} theme`.length }],
            findings: ['[change] Change the title.', '[change] Change the end.', '[follow_up] A nice start.'].map((text) => ({ severity: 'advice', path: 'README.md', line: 1, text, source: 'theme' })),
          } },
          { step: 'like_it', state: 'saved', result: { attempt: visits.liked!.session, iteration: 0, status: 'fail', summary: 'Too loud.', error: 'The answer is No.', findings: [], left_out: 0, answer: 'no' } },
          { step: 'extra', state: 'left_out', result: null },
          { step: 'draw', state: 'saved', result: { attempt: visits.draw!.session, iteration: 0, status: 'pass', summary: `${words} drawn`, error: null, findings: [], left_out: 0, exit_code: 0, files: [{ path: 'art/chart.png', bytes: CHART.length }, { path: 'notes.md', bytes: `${words} drawn`.length }] } },
          { step: 'quiet', state: 'left_out', result: null },
          { step: 'tell', state: 'saved', result: { attempt: visits.tell!.session, iteration: 0, status: 'fail', summary: `${words} told`, error: 'It ended with exit code 3.', findings: [], left_out: 0, exit_code: 3 } },
        ],
      });
      // The sessions have the same names in all three runs, and each address has the bytes of its own run.
      for (const [visit, text] of [[visits.judged, 'judged'], [visits.theme, 'theme'], [visits.draw, 'drawn']] as const) {
        assert.equal((await fetchRaw(fileOfRun(base, run, visit!))).body, `${words} ${text}`);
      }
      assert.equal((await fetchRaw(fileOfRun(base, run, visits.draw!, 'art/chart.png', 'preview'))).raw.equals(CHART), true);
      assert.deepEqual(JSON.parse((await fetchRaw(fileOfRun(base, run, visits.draw!, 'art/chart.png', 'info'))).body), { kind: 'picture', type: 'image/png' });
    }
    assert.deepEqual([await archiveOf(base, THIRD_RUN), (await fetchRaw(fileOfRun(base, THIRD_RUN, live.visits.draw!))).body], [404, 'Third drawn']);
    assert.deepEqual([await archiveOf(base, '2026-11-01T10:00:00.001Z'), await statusOf(fileOfRun(base, '2026-11-01T10:00:00.001Z', first.visits.draw!))], [404, 404]);

    // A malformed job on the Board keeps no archived run from its page and its files, and proves no run:
    // neither its own nor one that nobody has.
    const record = join(live.run.dir, 'job.json');
    const { state: _state, ...incomplete } = JSON.parse(await readFile(record, 'utf8')) as Job;
    const nobodys = fileOfRun(base, '2026-11-01T10:00:00.001Z', first.visits.draw!);
    for (const text of ['{', JSON.stringify(incomplete)]) {
      await writeFile(record, text);
      assert.deepEqual([(await fetchRaw(fileOfRun(base, FIRST_RUN, first.visits.draw!))).body, typeof await archiveOf(base, FIRST_RUN)], ['First drawn', 'object']);
      assert.deepEqual([await statusOf(nobodys), await statusOf(fileOfRun(base, THIRD_RUN, live.visits.draw!))], [404, 404], text.slice(0, 40));
    }
    // A read that failed says nothing about the run, so it is no 404.
    await rm(record);
    await mkdir(record);
    assert.deepEqual([(await fetchRaw(fileOfRun(base, FIRST_RUN, first.visits.draw!))).body, (await fetchRaw(nobodys)).status], ['First drawn', 500]);

    // The events, the workspace's workflow and the worktree are not read: the second run's worktree never was there.
    const before = await archiveOf(base, SECOND_RUN);
    await rm(join(dir, 'events.jsonl'));
    assert.deepEqual([await archiveOf(base, SECOND_RUN), (await fetchRaw(fileOfRun(base, SECOND_RUN, second.visits.draw!))).body], [before, 'Second drawn']);
  });
});

test('the page of an archived run: two folders that claim the same run, and one that is linked, malformed, a pipe or gone, are an empty 404 for the page and for its files', async () => {
  await withDashboard('dash-archive-folders', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const { run, visits } = await wholeRun(jobs, job, FIRST_RUN, 'First');
    const dir = await run.archive('completed', '20261101T120000Z');
    const at = async (): Promise<unknown[]> => [typeof await archiveOf(base, FIRST_RUN) === 'number' ? await archiveOf(base, FIRST_RUN) : 200, await statusOf(fileOfRun(base, FIRST_RUN, visits.draw!))];
    assert.deepEqual(await at(), [200, 200]);

    const twin = join(jobs.root, 'app', 'T-1.20261101T130000Z');
    await cp(dir, twin, { recursive: true });
    assert.deepEqual(await at(), [404, 404]);
    // A folder that names another run, or none that can be read, claims nothing.
    const record = await readFile(join(dir, 'job.json'), 'utf8');
    await writeFile(join(twin, 'job.json'), JSON.stringify({ ...JSON.parse(record) as Job, created_at: SECOND_RUN }));
    assert.deepEqual(await at(), [200, 200]);
    await writeFile(join(twin, 'job.json'), '{');
    assert.deepEqual(await at(), [200, 200]);
    await rm(twin, { recursive: true });

    for (const changed of [{ workspace: 'other' }, { ticket: 'T-2' }, { created_at: '2026-11-01T10:00:00Z' }, { state: 'gone' }]) {
      await writeFile(join(dir, 'job.json'), JSON.stringify({ ...JSON.parse(record) as Job, ...changed }));
      assert.deepEqual(await at(), [404, 404], JSON.stringify(changed));
    }
    const outside = join(jobs.root, '..', 'outside.json');
    await writeFile(outside, record);
    await rm(join(dir, 'job.json'));
    assert.deepEqual(await at(), [404, 404], 'no job.json');
    await symlink(outside, join(dir, 'job.json'));
    assert.deepEqual(await at(), [404, 404], 'a linked job.json');
    await rm(join(dir, 'job.json'));
    execFileSync('mkfifo', [join(dir, 'job.json')]);
    assert.deepEqual(await at(), [404, 404], 'a pipe');
    await rm(join(dir, 'job.json'));
    await writeFile(join(dir, 'job.json'), record);
    assert.deepEqual(await at(), [200, 200]);

    const moved = join(jobs.root, '..', 'moved');
    await rename(dir, moved);
    assert.deepEqual(await at(), [404, 404], 'gone');
    await symlink(moved, dir);
    assert.deepEqual(await at(), [404, 404], 'a linked folder');
    await rm(dir);
    await rename(moved, join(jobs.root, 'app', 'T-1.old'));
    assert.deepEqual(await at(), [404, 404], 'a folder with another name');
  });
});

test('the page of an archived run that did not finish: a step it went past is left out and one it never reached did not run; the step that it went back to, and one whose answer was not bound, are unavailable, with no older result and no file', async () => {
  await withDashboard('dash-archive-unfinished', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    // Cut before its first step was chosen.
    const none = await ownRun(jobs, job, FIRST_RUN);
    none.checkpoint.position = { stepId: 'root', attempt: null };
    await none.save();
    await none.archive('aborted', '20261101T110000Z');
    const all = ['theme', 'like_it', 'extra', 'draw', 'quiet', 'tell'];
    assert.deepEqual(statesOf(await archiveOf(base, FIRST_RUN)), all.map((step) => `${step} not_run`));

    // The question sent the run past extra, and draw has not begun.
    const passed = await ownRun(jobs, job, SECOND_RUN);
    await passed.end('theme', says('Read.'), { 'notes.md': NOTES });
    await passed.end('like_it', { message: 'The answer is No.', answer: { yes: false, text: '' } });
    passed.checkpoint.position = { stepId: 'draw', attempt: null };
    await passed.save();
    await passed.archive('aborted', '20261102T110000Z');
    assert.deepEqual(statesOf(await archiveOf(base, SECOND_RUN)), ['theme saved', 'like_it saved', 'extra left_out', 'draw not_run', 'quiet not_run', 'tell not_run']);

    // tell failed and its edge led back to draw, whose next visit has not begun.
    const { run, visits } = await wholeRun(jobs, job, THIRD_RUN, 'Third');
    run.checkpoint.position = { stepId: 'draw', attempt: null };
    await run.save();
    await run.archive('aborted', '20261103T110000Z');
    const back = await archiveOf(base, THIRD_RUN);
    assert.deepEqual([statesOf(back), resultAt(back, 'draw')], [['theme saved', 'like_it saved', 'extra left_out', 'draw unavailable', 'quiet not_run', 'tell saved'], null]);
    assert.equal(JSON.stringify(back).includes('Third drawn'), false);
    assert.equal(visits.draw!.step, 'draw');

    // draw ended and its answer is saved, but the checkpoint does not bind it: the Board reads its file.
    const fourth = '2026-11-04T10:00:00.000Z';
    const waiting = await ownRun(jobs, job, fourth);
    await waiting.end('draw', command(0, 'Old'), drawFiles('old'));
    const marked = await waiting.end('draw', command(0, 'New'), drawFiles('new'), true);
    const url = fileOfRun(base, fourth, marked);
    assert.equal((await fetchRaw(url)).body, 'new');
    await waiting.archive('aborted', '20261104T110000Z');
    const unbound = await archiveOf(base, fourth);
    assert.deepEqual([(statesOf(unbound) as string[])[3], resultAt(unbound, 'draw'), await statusOf(url)], ['draw unavailable', null, 404]);

    // An interrupted visit is unavailable too, although it has a result that its attempt is bound to.
    const fifth = '2026-11-05T10:00:00.000Z';
    const cut = await ownRun(jobs, job, fifth);
    const visit = await cut.end('draw', command(0, 'Cut'), drawFiles('cut'));
    cut.checkpoint.attempts[visit.visit]!.disposition = 'interrupted';
    await cut.save();
    await cut.archive('aborted', '20261105T110000Z');
    assert.deepEqual([(statesOf(await archiveOf(base, fifth)) as string[])[3], await statusOf(fileOfRun(base, fifth, visit))], ['draw unavailable', 404]);
  });
});

test('the page of an archived run whose records are damaged: the results are null when a completed run\'s workflow or checkpoint cannot be verified, an unfinished one without its workflow keeps the merge request view, and one lost result leaves the other steps', async () => {
  await withDashboard('dash-archive-damaged', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const { run, visits } = await wholeRun(jobs, job, FIRST_RUN, 'First');
    const dir = await run.archive('completed', '20261101T120000Z');
    const url = fileOfRun(base, FIRST_RUN, visits.draw!);
    const results = async (): Promise<unknown[]> => {
      const reply = await archiveOf(base, FIRST_RUN);
      return typeof reply === 'number' ? [reply] : [reply.kind, reply.steps === null ? null : statesOf(reply), await statusOf(url)];
    };
    const whole = await results();
    assert.deepEqual([whole[0], whole[2]], ['results', 200]);

    // A run with a commit or a merge request keeps the merge request view, without a kind.
    const record = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8')) as Job;
    const withJob = async (changed: Partial<Job>, check: () => Promise<void>): Promise<void> => {
      await writeFile(join(dir, 'job.json'), JSON.stringify({ ...record, ...changed }));
      await check();
      await writeFile(join(dir, 'job.json'), JSON.stringify(record));
    };
    const mergeRequest = async (): Promise<void> => {
      const reply = await archiveOf(base, FIRST_RUN) as ArchiveReply;
      assert.deepEqual(['kind' in reply, 'steps' in reply, reply.branch], [false, false, 'T-1-demo']);
    };
    await withJob({ prepared_commit: 'a'.repeat(40) }, mergeRequest);
    await withJob({ mr: { host: 'github', number: 4, url: 'https://github.com/o/r/pull/4', state: 'open' } }, mergeRequest);

    const snapshot = join(dir, SNAPSHOT_FILE);
    const checkpoint = join(dir, CHECKPOINT_FILE);
    const damaged = async (path: string, text: string | null, check: () => Promise<void>): Promise<void> => {
      const kept = await readFile(path, 'utf8');
      await (text === null ? rm(path) : writeFile(path, text));
      await check();
      await writeFile(path, kept);
      assert.deepEqual(await results(), whole);
    };
    const saved = JSON.parse(await readFile(checkpoint, 'utf8')) as Record<string, unknown>;
    for (const text of ['{', null]) {
      await damaged(snapshot, text, async () => {
        assert.deepEqual(await results(), ['results', null, 404]);
        await withJob({ state: 'aborted' }, async () => {
          await mergeRequest();
          assert.equal(await statusOf(url), 404);
        });
      });
    }
    // Another version is not migrated, and another run's or workflow's checkpoint is not this run's.
    for (const text of ['{', null, JSON.stringify({ ...saved, schema_version: 0 }), JSON.stringify({ ...saved, created_at: SECOND_RUN }), JSON.stringify({ ...saved, ticket: 'T-1.20261101T120000Z' }), JSON.stringify({ ...saved, snapshot_digest: '0'.repeat(64) })]) {
      await damaged(checkpoint, text, async () => {
        assert.deepEqual(await results(), ['results', null, 404], String(text).slice(0, 40));
        await withJob({ state: 'aborted' }, async () => assert.deepEqual(await results(), ['results', null, 404]));
      });
    }

    // The latest result of theme is gone or was changed. The one of its visit before is there and stays out.
    for (const change of [null, (text: string) => text.replace('First two', 'First 222')]) {
      const path = join(dir, run.checkpoint.attempts[visits.theme!.visit]!.resultRef!.path);
      await damaged(path, change === null ? null : change(await readFile(path, 'utf8')), async () => {
        const reply = await archiveOf(base, FIRST_RUN);
        assert.deepEqual(statesOf(reply), ['theme unavailable', ...(whole[1] as string[]).slice(1)]);
        assert.equal(JSON.stringify(reply).includes('First one'), false);
        assert.deepEqual([await statusOf(fileOfRun(base, FIRST_RUN, visits.theme!)), await statusOf(url)], [404, 200]);
      });
    }

    // The file itself: the page names it, and its bytes are gone, linked or not the ones that were saved.
    const file = join(dir, 'iterations', '000', `own-files-${visits.draw!.session}`, 'notes.md');
    const outside = join(jobs.root, '..', 'outside.md');
    await writeFile(outside, 'First drawn');
    const states = whole[1];
    await damaged(file, null, async () => assert.deepEqual(await results(), ['results', states, 410]));
    await damaged(file, 'FIRST DRAWN', async () => assert.deepEqual(await results(), ['results', states, 410]));
    await damaged(file, null, async () => {
      await symlink(outside, file);
      assert.deepEqual(await results(), ['results', states, 410]);
      await rm(file);
    });
  });
});

test('the page of an archived run and its files answer on both listeners, and nothing without the token or from an unlisted login', async () => {
  const store = await fixture('dash-archive-listeners');
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { remoteOrigins: ['https://pc.tail1234.ts.net'], remoteLogins: ['alice@github'], remotePort: 0 });
  try {
    const { run, visits } = await wholeRun(store.jobs, store.job, FIRST_RUN, 'First');
    const dir = await run.archive('completed', '20261101T120000Z');
    const near = dashboard.url;
    const far = new URL(near.pathname, `http://127.0.0.1:${dashboard.remotePort}`);
    const host = 'pc.tail1234.ts.net';
    const alice = { 'tailscale-user-login': 'alice@github' };
    const both = (base: URL): URL[] => [archiveUrl(base, FIRST_RUN), fileOfRun(base, FIRST_RUN, visits.draw!)];
    const bodies: string[][] = [];
    for (const [base, options] of [[near, {}], [far, { host, headers: alice }]] as const) {
      const replies = await Promise.all(both(base).map((url) => fetchRaw(url, options)));
      assert.deepEqual(replies.map(({ status }) => status), [200, 200], base.href);
      bodies.push(replies.map(({ body }) => body));
      const noToken = both(base).map((url) => new URL(`${url.pathname.replace(near.pathname, '/')}${url.search}`, base));
      assert.deepEqual((await Promise.all(noToken.map((url) => fetchRaw(url, options)))).map(({ status, body }) => [status, body]), [[404, ''], [404, '']]);
    }
    assert.deepEqual(bodies[0], bodies[1]);
    for (const headers of [{}, { 'tailscale-user-login': 'mallory@github' }] as Array<Record<string, string>>) {
      const refused = await Promise.all(both(far).map((url) => fetchRaw(url, { host, headers })));
      assert.deepEqual(refused.map(({ status, body }) => [status, body.includes('First')]), [[403, false], [403, false]]);
    }
    await writeFile(join(dir, 'iterations', '000', `own-files-${visits.draw!.session}`, 'notes.md'), 'FIRST DRAWN');
    assert.deepEqual([await statusOf(both(near)[1]!), (await fetchRaw(both(far)[1]!, { host, headers: alice })).status], [410, 410]);
  } finally {
    await dashboard.close();
  }
});

// A frame of MPEG 1 Layer III, 128 kbit/s at 44.1 kHz: 417 bytes.
const FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);
const ID3 = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x01\x00', 'latin1'), Buffer.alloc(128)]);
const VORBIS = Buffer.from(`01${Buffer.from('vorbis').toString('hex')}00000000${'02'}44ac0000${'00'.repeat(12)}b801`, 'hex');
const OPUS = Buffer.from(`${Buffer.from('OpusHead').toString('hex')}0102380180bb0000000000`, 'hex');
const oggPage = (packet: Buffer, flags = 2): Buffer => {
  const head = Buffer.alloc(28);
  head.write('OggS', 0, 'latin1');
  head[5] = flags;
  head[26] = 1;
  head[27] = packet.length;
  return Buffer.concat([head, packet]);
};
const withByte = (data: Buffer, at: number, value: number): Buffer => {
  const changed = Buffer.from(data);
  changed[at] = value;
  return changed;
};

test('the step-file info and preview: the kind and the fixed type come from the bytes, not from the name; what is not known has Download alone and no preview', async () => {
  const png = CHART;
  const invalidLater = Buffer.concat([Buffer.alloc(17 * 1024, 'a'), Buffer.from([0xff])]);
  const extensible = Buffer.concat([wav(1).subarray(0, 12), Buffer.from('LIST\x03\x00\x00\x00abc\x00fmt \x28\x00\x00\x00\xfe\xff\x01\x00\x40\x1f\x00\x00\x40\x1f\x00\x00\x01\x00\x08\x00\x16\x00\x08\x00\x04\x00\x00\x00', 'latin1'),
    Buffer.from('0100000000001000800000aa00389b71', 'hex'), Buffer.from('data\x01\x00\x00\x00\x80', 'latin1')]);
  const cases: Array<[name: string, data: Buffer | string, kind: string, type: string]> = [
    ['chart.html', png, 'picture', 'image/png'], ['photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'picture', 'image/jpeg'], ['move.txt', 'GIF89a', 'picture', 'image/gif'], ['small', 'RIFF\x04\x00\x00\x00WEBP', 'picture', 'image/webp'],
    ['largest.png', Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length)]), 'picture', 'image/png'],
    ['larger.png', Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024 - png.length + 1)]), 'download', 'application/octet-stream'],
    ['tone.wav', wav(1), 'sound', 'audio/wav'], ['odd.wav', extensible, 'sound', 'audio/wav'],
    ['float.wav', withByte(wav(1), 20, 3), 'download', 'application/octet-stream'], ['headless.wav', wav(1).subarray(0, 40), 'download', 'application/octet-stream'], ['unnamed.wav', withByte(wav(1), 12, 0x46), 'download', 'application/octet-stream'],
    ['song.mp3', Buffer.concat([FRAME, FRAME]), 'sound', 'audio/mpeg'], ['tagged.mp3', Buffer.concat([ID3, FRAME, FRAME]), 'sound', 'audio/mpeg'],
    ['tag.mp3', ID3, 'download', 'application/octet-stream'], ['one.mp3', FRAME, 'download', 'application/octet-stream'], ['cut.mp3', Buffer.concat([FRAME, FRAME.subarray(0, 416)]), 'download', 'application/octet-stream'],
    ['bitrate.mp3', Buffer.concat([FRAME, withByte(FRAME, 2, 0xf0)]), 'download', 'application/octet-stream'], ['layer.mp3', Buffer.concat([withByte(FRAME, 1, 0xfd), withByte(FRAME, 1, 0xfd)]), 'download', 'application/octet-stream'],
    ['voice.ogg', oggPage(VORBIS), 'sound', 'audio/ogg'], ['call', oggPage(OPUS), 'sound', 'audio/ogg'],
    ['film.ogg', oggPage(Buffer.concat([Buffer.from('\x80theora', 'latin1'), Buffer.alloc(30)])), 'download', 'application/octet-stream'], ['later.ogg', oggPage(VORBIS, 0), 'download', 'application/octet-stream'],
  ];
  const more: typeof cases = [
    ['notes.MD', NOTES, 'text', 'text/plain; charset=utf-8'], ['a.txt', 'да', 'text', 'text/plain; charset=utf-8'], ['b.csv', 'a,b\n', 'text', 'text/plain; charset=utf-8'], ['c.json', '{}', 'text', 'text/plain; charset=utf-8'],
    ['page.html', '<script>alert(1)</script>', 'text', 'text/plain; charset=utf-8'], ['drawing.SVG', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'text', 'text/plain; charset=utf-8'], ['empty.txt', '', 'text', 'text/plain; charset=utf-8'],
    ['page.htm', '<p>', 'download', 'application/octet-stream'], ['txt', 'text', 'download', 'application/octet-stream'], ['latin.txt', Buffer.from([0x41, 0xe9]), 'download', 'application/octet-stream'], ['later.txt', invalidLater, 'download', 'application/octet-stream'],
  ];
  for (const [at, list] of [cases, more].entries()) {
    // A step names 20 files at most.
    for (let start = 0; start < list.length; start += 20) {
      const some = list.slice(start, start + 20);
      await withCommands(`dash-step-files-kinds-${at}-${start}`, async (base, commands) => {
        const visit = await commands.visit('draw', 'completed', Object.fromEntries(some.map(([name, data]) => [name, typeof data === 'string' ? Buffer.from(data, name === 'small' ? 'latin1' : 'utf8') : data])));
        for (const [name, data, kind, type] of some) {
          const info = await fetchRaw(stepFileUrl(base, visit, name));
          assert.deepEqual([info.status, info.headers['content-type'], JSON.parse(info.body)], [200, 'application/json; charset=utf-8', { kind, type }], name);
          const shown = await fetchRaw(stepFileUrl(base, visit, name, 'preview'));
          assert.deepEqual([shown.status, shown.headers['content-type'], shown.raw.equals(Buffer.from(data as string))], kind === 'download' ? [404, undefined, false] : [200, type, true], name);
          for (const reply of [info, shown]) {
            assert.deepEqual([reply.headers['x-content-type-options'], reply.headers['cache-control'], reply.headers['content-security-policy']], ['nosniff', 'no-store', FILE_CSP], name);
          }
        }
      }, some.map(([name]) => name));
    }
  }
});

test('the step-file text preview ends after at most 16 KiB before a character that does not fit whole, and only then says so; a download has the whole file under its own name, which no quote or letter of it can break', async () => {
  const limit = 16 * 1024;
  const [whole, cut] = [`${'a'.repeat(limit - 2)}д`, `${'a'.repeat(limit - 1)}д and more`];
  const names = ['whole.txt', 'cut.txt', 'a "b" \'c\' 100%; x=y.txt', 'поздрав 🎵.txt'];
  await withCommands('dash-step-files-text', async (base, commands) => {
    const visit = await commands.visit('draw', 'completed', Object.fromEntries(names.map((name, index) => [name, index === 0 ? whole : cut])));
    const shown = async (name: string): Promise<unknown[]> => {
      const reply = await fetchRaw(stepFileUrl(base, visit, name, 'preview'));
      return [reply.body, reply.headers['x-sf-truncated'], reply.headers['content-length']];
    };
    assert.deepEqual(await shown('whole.txt'), [whole, undefined, String(limit)]);
    assert.deepEqual(await shown('cut.txt'), ['a'.repeat(limit - 1), '1', String(limit - 1)]);
    const headers = [];
    for (const name of names) {
      const reply = await fetchRaw(stepFileUrl(base, visit, name, 'download'));
      assert.deepEqual([reply.status, reply.headers['content-type'], reply.headers['x-content-type-options'], reply.headers['cache-control'], reply.headers['content-security-policy'], reply.headers['x-sf-truncated'], reply.body],
        [200, 'application/octet-stream', 'nosniff', 'no-store', FILE_CSP, undefined, name === 'whole.txt' ? whole : cut], name);
      headers.push(reply.headers['content-disposition']);
    }
    assert.deepEqual(headers, [
      'attachment; filename="whole.txt"; filename*=UTF-8\'\'whole.txt', 'attachment; filename="cut.txt"; filename*=UTF-8\'\'cut.txt',
      'attachment; filename="a _b_ \'c\' 100_; x=y.txt"; filename*=UTF-8\'\'a%20%22b%22%20%27c%27%20100%25%3B%20x%3Dy.txt',
      'attachment; filename="_______ _.txt"; filename*=UTF-8\'\'%D0%BF%D0%BE%D0%B7%D0%B4%D1%80%D0%B0%D0%B2%20%F0%9F%8E%B5.txt',
    ]);
  }, names);
});

test('with gzip allowed: the text preview of a step\'s file goes out compressed, with the length of what it sends and its mark of a cut; a picture, a sound, a part of it and a download stay plain with their lengths', async () => {
  const gzip = { 'accept-encoding': 'gzip' };
  const text = 'Три начина да поздравиш. '.repeat(1000);
  const [picture, sound] = [Buffer.concat([CHART, Buffer.alloc(3000)]), wav(1)];
  await withCommands('dash-step-files-gzip', async (base, commands) => {
    const visit = await commands.visit('draw', 'completed', { 'long.txt': text, 'short.txt': text.slice(0, 600), 'chart.png': picture, 'tone.wav': sound });
    const both = async (path: string, view: string) => {
      const url = stepFileUrl(base, visit, path, view);
      return [await fetchRaw(url), await fetchRaw(url, { headers: gzip })] as const;
    };
    const rest = ({ headers: { date: _date, 'content-encoding': _coding, 'content-length': _length, ...others } }: Reply) => others;
    for (const [name, cut] of [['long.txt', '1'], ['short.txt', undefined]] as const) {
      const [plain, packed] = await both(name, 'preview');
      assert.deepEqual([plain, packed].map(({ status, headers }) => [status, headers['content-encoding'], headers.vary, headers['x-sf-truncated'], headers['content-security-policy']]),
        [[200, undefined, 'Accept-Encoding', cut, FILE_CSP], [200, 'gzip', 'Accept-Encoding', cut, FILE_CSP]], name);
      assert.deepEqual([plain, packed].map(({ headers, raw }) => headers['content-length'] === String(raw.length)), [true, true], name);
      assert.ok(plain.raw.length >= 1024 && packed.raw.length < plain.raw.length && gunzipSync(packed.raw).equals(plain.raw), name);
      assert.deepEqual(rest(packed), rest(plain), name);
    }
    for (const [name, view, bytes] of [['chart.png', 'preview', picture], ['tone.wav', 'preview', sound], ['long.txt', 'download', Buffer.from(text)], ['chart.png', 'download', picture]] as const) {
      const [plain, asked] = await both(name, view);
      assert.deepEqual([asked.status, asked.headers['content-encoding'], asked.headers.vary, asked.headers['content-length'], asked.raw.equals(bytes)], [200, undefined, undefined, String(bytes.length), true], `${name} ${view}`);
      assert.deepEqual(rest(asked), rest(plain), `${name} ${view}`);
    }
    const part = await fetchRaw(stepFileUrl(base, visit, 'tone.wav', 'preview'), { headers: { ...gzip, range: 'bytes=100-1999' } });
    assert.deepEqual([part.status, part.headers['content-encoding'], part.headers.vary, part.headers['content-length'], part.headers['content-range'], part.raw.equals(sound.subarray(100, 2000))],
      [206, undefined, undefined, '1900', `bytes 100-1999/${sound.length}`, true]);
    const ranged = await fetchRaw(stepFileUrl(base, visit, 'long.txt', 'preview'), { headers: { ...gzip, range: 'bytes=0-9' } });
    assert.deepEqual([ranged.status, ranged.headers['content-encoding'], ranged.headers['content-length'], ranged.body], [200, undefined, String(ranged.raw.length), (await both('long.txt', 'preview'))[0].body]);
  }, ['long.txt', 'short.txt', 'chart.png', 'tone.wav']);
});

test('with gzip allowed: a text of the evidence goes out compressed and a screenshot plain', async () => {
  await withDashboard('dash-evidence-gzip', fakeActions(), async (dashboard, { jobs }) => {
    const [summary, pixels] = ['3 passing, 1 failing\n'.repeat(100), png(4096, 0x80)];
    const result = await e2eAttempt(jobs, { summary, screenshots: [{ index: 1, spec: 'login.cy.ts', png: pixels }], exclusions: [], omissions: [] });
    const [, text, shot] = result.evidence;
    const asked = (path: string) => fetchRaw(evidenceUrl(dashboard.url, result, path), { headers: { 'accept-encoding': 'gzip' } });
    const [words, screen] = [await asked(text!.path), await asked(shot!.path)];
    assert.deepEqual([words.status, words.headers['content-type'], words.headers['content-encoding'], words.headers.vary], [200, 'text/plain; charset=utf-8', 'gzip', 'Accept-Encoding']);
    assert.equal(gunzipSync(words.raw).toString(), summary);
    assert.deepEqual([screen.status, screen.headers['content-type'], screen.headers['content-encoding'], screen.headers.vary, screen.raw.equals(pixels)], [200, 'image/png', undefined, undefined, true]);
  });
});

test('a sound\'s preview gives one part of its bytes on a Range, and the whole for a header that is malformed, names several parts or another unit, or comes with If-Range; no other view knows ranges', async () => {
  // Every part has bytes of its own.
  const sound = wav(400);
  for (let at = 44; at < sound.length; at += 1) {
    sound[at] = (at * 7 + (at >> 8)) & 0xff;
  }
  const size = sound.length;
  assert.ok(size > 3 * 1024 * 1024);
  await withCommands('dash-step-files-ranges', async (base, commands) => {
    const visit = await commands.visit('draw', 'completed', { 'tone.wav': sound, 'notes.md': NOTES });
    const asked = async (headers: Record<string, string>, path = 'tone.wav', view = 'preview') => fetchRaw(stepFileUrl(base, visit, path, view), { headers });
    for (const [range, start, end] of [
      ['bytes=0-0', 0, 0], ['bytes=1000000-1999999', 1_000_000, 1_999_999], [`bytes=${size - 5}-`, size - 5, size - 1], ['bytes=0-', 0, size - 1], [`bytes=100-${size + 99}`, 100, size - 1], ['bytes=-7', size - 7, size - 1], [`bytes=-${size + 1}`, 0, size - 1],
    ] as const) {
      const reply = await asked({ range });
      assert.deepEqual([reply.status, reply.headers['content-type'], reply.headers['accept-ranges'], reply.headers['content-range'], reply.headers['content-length'], reply.raw.equals(sound.subarray(start, end + 1))],
        [206, 'audio/wav', 'bytes', `bytes ${start}-${end}/${size}`, String(end - start + 1), true], range);
    }
    for (const range of [`bytes=${size}-`, `bytes=${size}-${size + 5}`, 'bytes=-0']) {
      const reply = await asked({ range });
      assert.deepEqual([reply.status, reply.headers['content-range'], reply.headers['accept-ranges'], reply.raw.length], [416, `bytes */${size}`, 'bytes', 0], range);
    }
    for (const headers of [{}, { range: 'bytes=5-4' }, { range: 'bytes=-' }, { range: 'bytes=a-b' }, { range: 'bytes 0-5' }, { range: 'bytes=0-1,4-5' }, { range: 'items=0-5' }, { range: 'bytes=0-5', 'if-range': '"tag"' }] as Array<Record<string, string>>) {
      const reply = await asked(headers);
      assert.deepEqual([reply.status, reply.headers['accept-ranges'], reply.headers['content-range'], reply.headers['content-length'], reply.raw.equals(sound)], [200, 'bytes', undefined, String(size), true], JSON.stringify(headers));
    }
    for (const [path, view, length] of [['tone.wav', 'download', size], ['notes.md', 'preview', NOTES.length], ['notes.md', 'download', NOTES.length]] as const) {
      const reply = await asked({ range: 'bytes=0-0' }, path, view);
      assert.deepEqual([reply.status, reply.headers['accept-ranges'], reply.headers['content-range'], reply.raw.length], [200, undefined, undefined, length], `${path} ${view}`);
    }
    assert.deepEqual(JSON.parse((await asked({ range: 'bytes=0-0' }, 'tone.wav', 'info')).body), { kind: 'sound', type: 'audio/wav' });
    // A part is cut from verified bytes alone.
    await writeFile(join(commands.dir, 'iterations', '000', `own-files-${visit.session}`, 'tone.wav'), withByte(sound, size - 1, sound[size - 1]! ^ 1));
    assert.equal((await asked({ range: 'bytes=0-0' })).status, 410);
  }, ['tone.wav', 'notes.md']);
});

// The rows of the files on the page, over a page whose reads of a file the test answers itself.

const RUN = '2026-12-11T10:00:00.000Z';
const NEXT_RUN = '2026-12-11T12:00:00.000Z';
// Two visits of the first run, and one of the next.
const [FIRST, SECOND, NEXT] = ['20261211T101600000Z-00000021', '20261211T111600000Z-00000022', '20261211T121600000Z-00000023'] as const;
type Named = ReadonlyArray<{ path: string; bytes: number }>;
const [COVER, TONE, WORDS] = [{ path: 'art/cover.png', bytes: 140 * 1024 }, { path: 'tone.wav', bytes: 2048 }, { path: 'notes.txt', bytes: 12 }] as const;
const PICTURE = { kind: 'picture', type: 'image/png' };
const TONES = { kind: 'sound', type: 'audio/wav' };
const TEXT = { kind: 'text', type: 'text/plain; charset=utf-8' };

const drawn = (attempt: string, files: Named) => ({ ...result('skill', attempt, 0, 'pass', [], { role: 'advisory' }), step_id: 'draw', own: { exit_code: 0, error: null, files } });
const drawnEntry = (k: string, attempt: string, files: Named) =>
  ({ k, t: 'own_step', step: 'draw', it: 0, who: 'factory', ts: START, summary: 'Drawn.', comments: 0, to_fix: 0, findings: [], exit_code: 0, error: null, files, attempt });
const wordsEntry = (k: string) => ({ k, t: 'text', it: 0, who: 'claude', ts: START, text: `Words ${k}.` });
type FilesDetail = ReturnType<typeof filesDetail>;
// The detail of a run whose step draw left files on its last visit. Without a visit it has no result.
function filesDetail(run: string, visit: string | null, files: Named, more: { ticket?: string; state?: string; mr?: boolean } = {}) {
  const { mr = false, ...fields } = more;
  const shown = detail(visit === null ? undefined : [drawn(visit, files)], visit === null ? undefined : { draw: visit });
  return { ...shown, mr, job: { ...shown.job, created_at: run, ...fields } };
}

interface FilesPage {
  page: Page;
  // What the server has: the Board's jobs and each ticket's detail. The next read gets it.
  shown: Map<string, FilesDetail>;
  // The tickets whose read of the detail the test answers itself.
  held: Set<string>;
  saved: FakeElement[];
  entries(...list: unknown[]): Promise<void>;
  board(...details: FilesDetail[]): Promise<void>;
  go(hash: string): Promise<void>;
  // The reads of the files so far, of one view and of one path.
  reads(view: string, path?: string): FetchRequest[];
  row(list: 'stream' | 'review-results-body', path: string): FakeElement;
  both(path: string): [FakeElement, FakeElement];
}

async function openFiles(...details: FilesDetail[]): Promise<FilesPage> {
  const shown = new Map(details.map((one) => [one.job.ticket, one]));
  const held = new Set<string>();
  const page = await loadPage(STATIC_DIR, (path) => {
    const [ticket, rest] = /^api\/jobs\/app\/([^/]+)(?:\/(.*))?$/u.exec(path)?.slice(1) ?? [];
    if (path === 'api/jobs') {
      return { jobs: [...shown.values()].map((one) => one.job) };
    }
    return ticket === undefined || held.has(ticket) ? undefined : rest === undefined ? shown.get(ticket) : rest.startsWith('stream?') ? { entries: [], next: 0 } : undefined;
  });
  const saved: FakeElement[] = [];
  const create = page.document.createElement.bind(page.document);
  page.document.createElement = (tag) => {
    const node = create(tag);
    node.addEventListener('click', () => {
      if (node.download !== '') {
        saved.push(node);
      }
    });
    return node;
  };
  page.location.hash = `#app/${details[0]!.job.ticket}`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  page.streams.at(-1)!.emit('open');
  const files: FilesPage = {
    page, shown, held, saved,
    async entries(...list) {
      page.streams.at(-1)!.emit('entries', { line: list.length, entries: list });
      await page.flush();
    },
    async board(...rows) {
      page.streams.at(-1)!.emit('jobs', { jobs: rows.map((one) => one.job) });
      await page.flush();
    },
    async go(hash) {
      page.location.hash = hash;
      page.window.dispatch('hashchange');
      await page.flush();
    },
    reads: (view, path) => page.requests.filter((request) => {
      const query = new URL(request.path, 'http://page/').searchParams;
      return request.path.includes('/step-file?') && query.get('view') === view && (path === undefined || query.get('path') === path);
    }),
    row: (list, path) => page.$(list).querySelectorAll('.step-file').find((row) => row.dataset.file === path)!,
    both: (path) => [files.row('stream', path), files.row('review-results-body', path)],
  };
  await files.board(...details);
  await emit(page, details[0]);
  return files;
}

const words = (row: FakeElement): string => row.querySelector('.step-file-note')?.textContent ?? '';
const control = (row: FakeElement, name: string): FakeElement | undefined => [...row.querySelectorAll('button'), ...row.querySelectorAll('a'), ...row.querySelectorAll('audio')].find((node) => node.getAttribute('aria-label') === name);
const controls = (row: FakeElement): Array<string | null> => row.querySelectorAll('[aria-label]').map((node) => node.getAttribute('aria-label'));
const player = (row: FakeElement): FakeElement => row.querySelector('audio')!;
async function answer({ page }: FilesPage, request: FetchRequest, status: number, body: unknown, headers?: Record<string, string>): Promise<void> {
  request.respond(status, body, headers);
  await page.flush();
}

test('a file\'s row: name and size alone until its first read answers; then the picture in its link, the player, the closed text, or Download alone; a file that is gone says so; the fifth read waits', async () => {
  const many = [COVER, TONE, WORDS, { path: 'a b/data&1.bin', bytes: 3 * 1024 * 1024 }, { path: 'lost.txt', bytes: 5 }];
  const files = await openFiles(filesDetail(RUN, FIRST, many));
  const row = (path: string): FakeElement => files.row('review-results-body', path);
  assert.deepEqual(files.page.$('review-results-body').querySelectorAll('.step-file').map((one) => one.textContent), ['art/cover.png (140 KB)', 'tone.wav (2 KB)', 'notes.txt (12 B)', 'a b/data&1.bin (3.0 MB)', 'lost.txt (5 B)']);
  assert.deepEqual(files.reads('info').map((request) => new URL(request.path, 'http://page/').searchParams.get('path')), many.slice(0, 4).map(({ path }) => path));
  const { pathname, searchParams } = new URL(files.reads('info')[3]!.path, 'http://page/');
  assert.deepEqual([pathname, Object.fromEntries(searchParams)], ['/api/jobs/app/T-1/step-file', { run: RUN, attempt: FIRST, iteration: '0', path: 'a b/data&1.bin', view: 'info' }]);

  await answer(files, files.reads('info')[0]!, 200, PICTURE);
  assert.equal(files.reads('info').length, 5, 'the fifth goes when one of the four is answered');
  await answer(files, files.reads('info')[1]!, 200, TONES);
  await answer(files, files.reads('info')[2]!, 200, TEXT);
  await answer(files, files.reads('info')[3]!, 200, { kind: 'download', type: 'application/octet-stream' });
  await answer(files, files.reads('info')[4]!, 404, '');
  assert.deepEqual(many.map(({ path }) => controls(row(path))), [
    ['Download cover.png', 'Open cover.png'], ['Download tone.wav', 'Listen to tone.wav'], ['Download notes.txt', 'Read text of notes.txt'], ['Download data&1.bin'], [],
  ]);
  assert.equal(row('lost.txt').textContent, 'lost.txt (5 B)File is unavailable.');
  // The picture stands in a link to the whole one, in a new tab.
  const link = control(row(COVER.path), 'Open cover.png')!;
  const image = link.querySelector('img')!;
  assert.deepEqual([link.tagName, link.target, link.rel, image.src, new URL(link.href, 'http://page/').searchParams.get('view'), image.dataset.loaded], ['A', '_blank', 'noopener noreferrer', link.href, 'preview', undefined]);
  image.dispatch('load');
  assert.equal(image.dataset.loaded, '');
  const sound = player(row(TONE.path));
  assert.deepEqual([sound.controls, sound.preload, new URL(sound.src, 'http://page/').searchParams.get('view')], [true, 'none', 'preview']);
  // The text is closed: nothing read it.
  assert.deepEqual([control(row(WORDS.path), 'Read text of notes.txt')!.textContent, files.reads('preview').length], ['Read text', 0]);
});

test('Read text shows the text as it is, with "More text was left out." only when the answer\'s header says so; a failed read keeps the button', async () => {
  for (const [headers, more] of [[{ 'x-sf-truncated': '1' }, ['More text was left out.']], [{}, []]] as const) {
    const files = await openFiles(filesDetail(RUN, FIRST, [WORDS]));
    const row = files.row('review-results-body', WORDS.path);
    await answer(files, files.reads('info')[0]!, 200, TEXT);
    const open = control(row, 'Read text of notes.txt')!;
    open.click();
    open.click();
    assert.equal(files.reads('preview').length, 1, 'one read at a time');
    await answer(files, files.reads('preview')[0]!, 500, '');
    assert.deepEqual([words(row), controls(row)], ['Could not read the file.', ['Download notes.txt', 'Read text of notes.txt']]);
    open.focus();
    open.click();
    await answer(files, files.reads('preview')[1]!, 200, '<b>Hello</b> & more', headers);
    const text = row.querySelector('pre')!;
    assert.deepEqual([text.textContent, text.children.length, text.getAttribute('aria-label'), words(row), row.querySelectorAll('.muted').map((node) => node.textContent)], ['<b>Hello</b> & more', 1, 'Text of notes.txt', '', more]);
    assert.equal(files.page.document.activeElement, text, 'the focus of the button goes to the text');
  }
});

test('Review results show the files of the last visit alone: with the same results a new binding brings them, and a newer visit takes them away with their player', async () => {
  const results = [drawn(FIRST, [TONE]), drawn(SECOND, [TONE])];
  const at = (latest: Record<string, string>): FilesDetail => ({ ...filesDetail(RUN, null, []), review_results: results, step_files: { latest } }) as unknown as FilesDetail;
  const files = await openFiles(at({}));
  const where = (): Array<string | undefined> => files.page.$('review-results-body').querySelectorAll('.step-file').map((row) => row.closest('[data-attempt]')?.dataset.attempt);
  assert.deepEqual(where(), []);
  await emit(files.page, at({ draw: SECOND }));
  assert.deepEqual(where(), [SECOND]);
  await answer(files, files.reads('info')[0]!, 200, TONES);
  const sound = player(files.row('review-results-body', TONE.path));
  sound.paused = false;
  await emit(files.page, at({}));
  assert.deepEqual([where(), sound.paused], [[], true]);
});

test('a step with skills shows its files in Review results on its last visit alone, also one that asks for changes, between its facts and its comments, and a file can be downloaded', async () => {
  const visit = (attempt: string, files: Named | undefined, own: object = {}) => ({
    ...result('skill', attempt, 0, 'changes_requested' in own ? 'fail' : 'pass', [finding('advice', 'README.md', 1, '[change] Name the audience.', 'draw')], { role: 'advisory', model: 'opus', seconds: 5, cost_usd: 0.05 }),
    step_id: 'draw', own: { error: null, ...own, ...(files === undefined ? {} : { files }) },
  });
  for (const [own, verdict] of [[{}, 'pass'], [{ changes_requested: 1, error: 'It asks for 1 change.' }, 'asks for 1 change']] as const) {
    const shown = { ...filesDetail(RUN, null, []), review_results: [visit(FIRST, [WORDS]), visit(SECOND, [WORDS], own)], step_files: { latest: { draw: SECOND } } } as unknown as FilesDetail;
    const files = await openFiles(shown);
    const [earlier, last] = files.page.$('review-results-body').querySelectorAll('[data-attempt]') as [FakeElement, FakeElement];
    assert.deepEqual([earlier, last].map((attempt) => [attempt.dataset.attempt, attempt.querySelector('.verdict')!.textContent, attempt.querySelectorAll('.step-file').length]), [[FIRST, 'pass', 0], [SECOND, verdict, 1]]);
    assert.match(earlier.textContent, /Name the audience\./);
    const [facts, rows, comments] = (last.children as FakeElement[]).slice(-3);
    assert.match(facts!.textContent, /opus/);
    assert.equal(rows!.querySelector('.step-file-path')!.textContent, 'notes.txt (12 B)');
    assert.match(comments!.textContent, /Name the audience\./);

    const row = files.row('review-results-body', WORDS.path);
    await answer(files, files.reads('info')[0]!, 200, TEXT);
    assert.deepEqual(controls(row), ['Download notes.txt', 'Read text of notes.txt']);
    control(row, 'Download notes.txt')!.click();
    assert.equal(new URL(files.reads('download')[0]!.path, 'http://page/').searchParams.get('attempt'), SECOND);
    await answer(files, files.reads('download')[0]!, 200, new Blob(['Hello, reader']));
    assert.deepEqual(files.saved.map((link) => link.download), ['notes.txt']);
  }
});

test('both lists share the first read of a file, a waiting read whose row is gone never starts, and an error of the player or of the picture asks past the kept answer', async () => {
  const many: Named = ['1', '2', '3', '4', '5'].map((name) => ({ path: `${name}.txt`, bytes: 1 }));
  const files = await openFiles(filesDetail(RUN, FIRST, many));
  assert.equal(files.reads('info').length, 4);
  // The newer visit leaves other files. The fifth of the first visit waits and has no row any more.
  await emit(files.page, filesDetail(RUN, SECOND, [COVER, TONE]));
  await files.entries(drawnEntry('0', SECOND, [COVER, TONE]));
  for (const request of files.reads('info').slice(0, 4)) {
    await answer(files, request, 200, TEXT);
  }
  assert.deepEqual([files.reads('info', '5.txt').length, files.reads('info', COVER.path).length, files.reads('info', TONE.path).length], [0, 1, 1]);
  await answer(files, files.reads('info', COVER.path)[0]!, 200, PICTURE);
  await answer(files, files.reads('info', TONE.path)[0]!, 200, TONES);
  for (const list of ['stream', 'review-results-body'] as const) {
    assert.deepEqual([controls(files.row(list, COVER.path)), controls(files.row(list, TONE.path))], [['Download cover.png', 'Open cover.png'], ['Download tone.wav', 'Listen to tone.wav']], list);
  }

  // The file is there: this browser cannot show it. The other list's row stays.
  const [sound, other] = files.both(TONE.path);
  player(sound).dispatch('error');
  await files.page.flush();
  assert.equal(files.reads('info', TONE.path).length, 2);
  await answer(files, files.reads('info', TONE.path)[1]!, 200, TONES);
  assert.deepEqual([sound.querySelector('.step-file-view')!.textContent, controls(sound), controls(other)], ['This browser cannot play it.', ['Download tone.wav'], ['Download tone.wav', 'Listen to tone.wav']]);
  // The check failed: the player stays, and may be tried again.
  player(other).dispatch('error');
  await files.page.flush();
  await answer(files, files.reads('info', TONE.path)[2]!, 500, '');
  assert.deepEqual([words(other), controls(other), player(other).loads, words(sound)], ['Could not read the file.', ['Download tone.wav', 'Listen to tone.wav'], 1, '']);
  const [cover, twin] = files.both(COVER.path);
  cover.querySelector('img')!.dispatch('error');
  await files.page.flush();
  await answer(files, files.reads('info', COVER.path)[1]!, 200, PICTURE);
  assert.deepEqual([cover.querySelector('.step-file-view')!.textContent, controls(cover)], ['This picture cannot be shown.', ['Download cover.png']]);
  // The file is gone: both rows say so.
  twin.querySelector('img')!.dispatch('error');
  await files.page.flush();
  await answer(files, files.reads('info', COVER.path)[2]!, 410, '');
  assert.deepEqual([cover, twin].map((row) => [words(row), controls(row)]), [['File is unavailable.', []], ['File is unavailable.', []]]);
});

test('a new entry of the Stream and a new result redraw the lists around the same rows: a sound plays on, opened text stays open, the focus stays, and a running download ends as it began', async () => {
  const files = await openFiles(filesDetail(RUN, FIRST, [TONE, WORDS]));
  await files.entries(drawnEntry('0', FIRST, [TONE, WORDS]));
  await answer(files, files.reads('info')[0]!, 200, TONES);
  await answer(files, files.reads('info')[1]!, 200, TEXT);
  const [tones, texts] = [files.both(TONE.path), files.both(WORDS.path)];
  const players = tones.map(player);
  for (const [index, row] of texts.entries()) {
    control(row, 'Read text of notes.txt')!.click();
    await answer(files, files.reads('preview')[index]!, 200, 'Hello');
    players[index]!.paused = false;
  }
  const download = control(tones[0], 'Download tone.wav')!;
  download.focus();
  download.click();
  download.click();
  assert.equal(files.reads('download').length, 1);

  await files.entries(wordsEntry('1'));
  const before = files.page.$('review-results-body').children[0];
  const next = filesDetail(RUN, FIRST, [TONE, WORDS]);
  await emit(files.page, { ...next, review_results: [...RESULTS.slice(1, 2), ...(next as unknown as { review_results: unknown[] }).review_results] });
  assert.notEqual(files.page.$('review-results-body').children[0], before, 'the results were drawn again');
  assert.deepEqual([files.both(TONE.path), files.both(WORDS.path)].map((pair, index) => pair.map((row, list) => row === [tones, texts][index]![list])), [[true, true], [true, true]]);
  assert.deepEqual([tones.map(player).map((sound, index) => sound === players[index] && !sound.paused && sound.loads === 0), texts.map((row) => row.querySelector('pre')?.textContent)], [[true, true], ['Hello', 'Hello']]);
  assert.equal(files.page.document.activeElement, download);
  await answer(files, files.reads('download')[0]!, 200, new Blob(['RIFF'], { type: 'application/octet-stream' }));
  assert.deepEqual(files.saved.map((link) => [link.download, link.href, files.page.objectUrls.has(link.href)]), [['tone.wav', 'blob:fake/1', true]]);
  assert.deepEqual([files.page.revokedUrls, files.page.tick(10_000), files.page.revokedUrls], [files.page.revokedUrls, 1, ['blob:fake/1']]);
});

test('the Result, the opened steps and Review results each have controls of their own for one file: text opened in one place opens nowhere else, and all keep what is open over a redraw', async () => {
  const saved = drawn(FIRST, [TONE, WORDS]);
  const finished = (extra: object = {}): FilesDetail => {
    const base = filesDetail(RUN, FIRST, [TONE, WORDS], { state: 'completed' });
    return {
      ...base, job: { ...base.job, iteration: 0, own_workflow: { result: 'Drawn.' }, ...extra }, review_results: [saved],
      own_steps: { steps: [{ id: 'draw', kind: 'command', state: 'passed', visits: 1, edges: [] }], current: null, alone: true, visits: [{ step: 'draw', iteration: 0, attempt: FIRST, said: true }] },
    } as unknown as FilesDetail;
  };
  const files = await openFiles(finished());
  const { page } = files;
  await files.entries(drawnEntry('0', FIRST, [TONE, WORDS]));
  await answer(files, files.reads('info')[0]!, 200, TONES);
  await answer(files, files.reads('info')[1]!, 200, TEXT);
  // Review results stand in the Stream here, so the entry's own row is the one in the entry.
  const places = (path: string): FakeElement[] => [page.$('last-review'), page.$('stream').querySelector('li.e'), page.$('review-results-body')]
    .map((place) => place!.querySelectorAll('.step-file').find((one) => one.dataset.file === path)!);
  // Review results stand folded with the steps, in front of their entries once these are open.
  const group = (): FakeElement => page.$('stream').querySelector('li.round')!;
  assert.deepEqual([group().classList.contains('open'), page.$('review-results').classList.contains('folded')], [false, true]);
  group().querySelector('.rhead')!.click();
  assert.deepEqual([page.$('review-results').classList.contains('folded'), page.$('review-results').parentNode === group(), page.$('review-results').hidden], [false, true, false]);

  const [tones, texts] = [places(TONE.path), places(WORDS.path)];
  assert.deepEqual([new Set(tones).size, new Set(texts).size, texts.map(controls)], [3, 3, Array.from({ length: 3 }, () => ['Download notes.txt', 'Read text of notes.txt'])]);
  control(texts[0]!, 'Read text of notes.txt')!.click();
  await answer(files, files.reads('preview')[0]!, 200, 'Hello');
  player(tones[2]!).paused = false;
  const open = (): Array<string | undefined> => places(WORDS.path).map((one) => one.querySelector('pre')?.textContent);
  assert.deepEqual(open(), ['Hello', undefined, undefined]);
  // A new entry and a new detail draw all three places again.
  const card = page.$('last-review').children[0];
  await files.entries(wordsEntry('1'));
  await emit(page, finished({ completion_note: 'It stays.' }));
  assert.notEqual(page.$('last-review').children[0], card, 'the Result was drawn again');
  assert.deepEqual([open(), places(TONE.path).map((one, index) => one === tones[index]), places(WORDS.path).map((one, index) => one === texts[index]), player(tones[2]!).paused], [
    ['Hello', undefined, undefined], [true, true, true], [true, true, true], false,
  ]);
  control(places(WORDS.path)[1]!, 'Read text of notes.txt')!.click();
  await answer(files, files.reads('preview')[1]!, 200, 'Hello again');
  assert.deepEqual(open(), ['Hello', 'Hello again', undefined]);
});

test('a download that finds the file gone changes the rows of both lists, also after a redraw, and saves nothing; after another failure only the row that asked says so and keeps its controls', async () => {
  const files = await openFiles(filesDetail(RUN, FIRST, [TONE]));
  await files.entries(drawnEntry('0', FIRST, [TONE]));
  await answer(files, files.reads('info')[0]!, 200, TONES);
  const [here, there] = files.both(TONE.path);
  const download = async (row: FakeElement, status: number): Promise<void> => {
    control(row, 'Download tone.wav')!.click();
    await answer(files, files.reads('download').at(-1)!, status, '');
  };
  await download(here, 500);
  assert.deepEqual([here, there].map((row) => [words(row), controls(row)]), [
    ['Could not read the file.', ['Download tone.wav', 'Listen to tone.wav']], ['', ['Download tone.wav', 'Listen to tone.wav']],
  ]);
  const sound = player(there);
  sound.paused = false;
  await download(here, 410);
  const gone = [['File is unavailable.', []], ['File is unavailable.', []]];
  assert.deepEqual([[here, there].map((row) => [words(row), controls(row)]), sound.paused], [gone, true]);
  await files.entries(wordsEntry('1'));
  await emit(files.page, filesDetail(RUN, FIRST, [TONE, WORDS]));
  assert.deepEqual(files.both(TONE.path).map((row) => [words(row), controls(row)]), gone);
  assert.deepEqual([files.reads('info', TONE.path).length, files.saved.length], [1, 0]);
});

test('a first read that fails leaves Download and "Try again" in both lists, and one click brings both to life', async () => {
  const files = await openFiles(filesDetail(RUN, FIRST, [COVER]));
  await files.entries(drawnEntry('0', FIRST, [COVER]));
  await answer(files, files.reads('info')[0]!, 500, '');
  const failed = ['Could not read the file.', ['Download cover.png', 'Try again to read cover.png']];
  assert.deepEqual(files.both(COVER.path).map((row) => [words(row), controls(row)]), [failed, failed]);
  // A redraw asks nothing by itself.
  await files.entries(wordsEntry('1'));
  assert.equal(files.reads('info').length, 1);
  control(files.both(COVER.path)[1], 'Try again to read cover.png')!.click();
  await files.page.flush();
  assert.equal(files.reads('info').length, 2);
  await answer(files, files.reads('info')[1]!, 200, PICTURE);
  assert.deepEqual(files.both(COVER.path).map((row) => [words(row), controls(row)]), [['', ['Download cover.png', 'Open cover.png']], ['', ['Download cover.png', 'Open cover.png']]]);
});

// The page of a run whose sound plays in both lists, with a download and the first read of the notes
// still out.
async function playing(more: Parameters<typeof filesDetail>[3] = {}, ...others: FilesDetail[]): Promise<{ files: FilesPage; sounds: FakeElement[]; late(): Promise<void> }> {
  const files = await openFiles(filesDetail(RUN, FIRST, [TONE, WORDS], more), ...others);
  await files.entries(drawnEntry('0', FIRST, [TONE, WORDS]));
  await answer(files, files.reads('info', TONE.path)[0]!, 200, TONES);
  const sounds = files.both(TONE.path).map(player);
  sounds.forEach((sound) => {
    sound.paused = false;
  });
  control(files.row('stream', TONE.path), 'Download tone.wav')!.click();
  const [download, info] = [files.reads('download')[0]!, files.reads('info', WORDS.path)[0]!];
  return {
    files, sounds,
    async late() {
      await answer(files, download, 200, new Blob(['RIFF']));
      await answer(files, info, 200, TEXT);
      assert.equal(files.saved.length, 0, 'a late download is not saved');
    },
  };
}
const stopped = (sounds: FakeElement[]): boolean => sounds.every((sound) => sound.paused && sound.getAttribute('src') === null);

test('with another job opened from this one, and after the page was left and opened again, no sound plays and no reply of the page before counts', async () => {
  const other = filesDetail(RUN, FIRST, [TONE, WORDS], { ticket: 'T-2' });
  const { files, sounds, late } = await playing({}, other);
  await files.go('#app/T-2');
  assert.equal(stopped(sounds), true);
  await emit(files.page, other);
  const asked = files.reads('info', WORDS.path).filter((request) => request.path.includes('/T-2/'));
  assert.equal(asked.length, 1, 'the same visit and path of another job are another file');
  await late();
  assert.deepEqual(controls(files.row('review-results-body', WORDS.path)), []);
  await answer(files, asked[0]!, 200, TEXT);
  assert.deepEqual(controls(files.row('review-results-body', WORDS.path)), ['Download notes.txt', 'Read text of notes.txt']);

  const again = await playing();
  await again.files.go('#board');
  assert.equal(stopped(again.sounds), true);
  await again.files.go('#app/T-1');
  await emit(again.files.page, again.files.shown.get('T-1'));
  assert.equal(again.files.reads('info', TONE.path).length, 2, 'the kept answers went with the page');
  await again.late();
  assert.deepEqual([TONE, WORDS].map(({ path }) => controls(again.files.row('review-results-body', path))), [[], []]);
});

test('another job, a new run and the Board cancel the first reads that still run, so no more than four run at a time', async () => {
  const many: Named = ['1', '2', '3', '4', '5'].map((name) => ({ path: `${name}.txt`, bytes: 1 }));
  const other = filesDetail(RUN, FIRST, many, { ticket: 'T-2' });
  const files = await openFiles(filesDetail(RUN, FIRST, many), other);
  const running = (): Array<string | null> => files.reads('info').filter(({ signal }) => signal?.aborted !== true).map((request) => {
    const { pathname, searchParams } = new URL(request.path, 'http://page/');
    return `${pathname.split('/')[4]} ${searchParams.get('run')} ${searchParams.get('path')}`;
  });
  const four = (ticket: string, run: string): string[] => many.slice(0, 4).map(({ path }) => `${ticket} ${run} ${path}`);
  assert.deepEqual(running(), four('T-1', RUN));
  await emit(files.page, filesDetail(RUN, FIRST, many));
  assert.deepEqual(running(), four('T-1', RUN), 'a new detail of the same run cancels nothing');
  await emit(files.page, filesDetail(NEXT_RUN, NEXT, many));
  assert.deepEqual(running(), four('T-1', NEXT_RUN));
  await files.go('#app/T-2');
  await emit(files.page, other);
  assert.deepEqual(running(), four('T-2', RUN));
  await files.go('#board');
  assert.deepEqual([running(), files.reads('info').length], [[], 12]);
});

test('a new run of the ticket with the same steps and no new entry: its detail stops the sounds, the row left in the Stream says "File is unavailable.", and no reply of the run before counts', async () => {
  for (const first of ['board', 'detail'] as const) {
    const { files, sounds, late } = await playing();
    const next = filesDetail(NEXT_RUN, NEXT, [TONE, WORDS]);
    files.shown.set('T-1', next);
    if (first === 'board') {
      // The rows stay until the detail of the run comes, and a detail of the run before does not.
      await files.board(next);
      await emit(files.page, filesDetail(RUN, SECOND, [TONE]));
      assert.deepEqual([sounds.every((sound) => !sound.paused), files.both(WORDS.path).every((row) => row !== undefined)], [true, true], first);
    }
    await emit(files.page, next);
    assert.equal(stopped(sounds), true, first);
    const standing = files.row('stream', TONE.path);
    assert.deepEqual([words(standing), controls(standing)], ['File is unavailable.', []], first);
    await late();
    assert.deepEqual(controls(files.row('review-results-body', WORDS.path)), [], first);
    const infos = files.reads('info').filter((request) => new URL(request.path, 'http://page/').searchParams.get('run') === NEXT_RUN);
    assert.deepEqual(infos.map((request) => new URL(request.path, 'http://page/').searchParams.get('attempt')), [NEXT, NEXT], first);
    await answer(files, infos[0]!, 200, TONES);
    await answer(files, infos[1]!, 200, TEXT);
    const sound = player(files.row('review-results-body', TONE.path));
    sound.paused = false;
    // A late detail of the run before brings nothing back.
    await emit(files.page, filesDetail(RUN, FIRST, [TONE, WORDS]));
    assert.deepEqual([player(files.row('review-results-body', TONE.path)) === sound, sound.paused, controls(files.row('review-results-body', WORDS.path))], [true, false, ['Download notes.txt', 'Read text of notes.txt']], first);
  }
});

test('a late read of the job after a saved MR text, from the run before, changes no row and stops no player', async () => {
  const ready = { state: 'ready_for_human_review', mr: true };
  const files = await openFiles(filesDetail(RUN, FIRST, [TONE], ready));
  const { page } = files;
  await files.entries(drawnEntry('0', FIRST, [TONE]));
  await files.go('#app/T-1/mr');
  const text = { title: 'feat(T-1): Change it', body: '## What' };
  const pattern = { source: '^x$', flags: 'u' };
  await answer(files, page.requests.find((request) => request.path === 'api/jobs/app/T-1/mr-view')!, 200, {
    ...text, factory: text, edited: false, edited_at: null, factory_new_at: null, branch: 'T-1-demo', base: 'main', branch_editable: true, branch_reason: null, base_editable: true, base_reason: null,
    problems: [], pushed: false, pushed_at: null, editable: true, readonly_reason: null, target: { host: 'github', repository: 'acme/app' }, commit: text, commit_differs: false, push_commit: 'a'.repeat(40), notes: '',
    rules: { title: { ...pattern, shown: 'x' }, commit_types: ['feat'], max_header_chars: 100, required_headings: [], exact_headings: false, manual_claim: pattern },
  });
  page.$('mrBody').focus();
  page.$('mrBody').value = '## What\nMore.';
  page.$('mrBody').dispatch('input');
  // The read of the job that follows the save stays out while a new run of the ticket comes.
  files.held.add('T-1');
  const reads = (): FetchRequest[] => page.requests.filter((request) => request.method === 'GET' && request.path === 'api/jobs/app/T-1');
  const before = reads().length;
  page.$('mrSaveRow').querySelectorAll('button').find((node) => node.textContent.startsWith('Save'))!.click();
  await page.flush();
  await answer(files, page.requests.find((request) => request.path === 'api/jobs/app/T-1/mr-save')!, 200, { ok: true, result: { state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: true, prepared_commit: 'b'.repeat(40) } });
  assert.equal(reads().length, before + 1);

  const next = filesDetail(NEXT_RUN, NEXT, [TONE], ready);
  await files.board(next);
  await emit(page, next);
  await files.entries(drawnEntry('1', NEXT, [TONE]));
  await answer(files, files.reads('info').at(-1)!, 200, TONES);
  const rows = page.$('job').querySelectorAll('.step-file');
  const sounds = page.$('job').querySelectorAll('audio');
  assert.deepEqual([rows.length, sounds.length], [3, 2]);
  sounds.forEach((sound) => {
    sound.paused = false;
  });
  const shown = rows.map((row) => row.textContent);
  await answer(files, reads().at(-1)!, 200, filesDetail(RUN, FIRST, [TONE], ready));
  await files.board(next);
  assert.deepEqual(page.$('job').querySelectorAll('.step-file').map((row, index) => row === rows[index] && row.textContent === shown[index]), [true, true, true]);
  assert.deepEqual(sounds.map((sound) => [sound.paused, sound.loads]), [[false, 0], [false, 0]]);
  // The live updates go on with the run that is there.
  await emit(page, next);
  assert.deepEqual(sounds.map((sound) => sound.paused), [false, false]);
});
