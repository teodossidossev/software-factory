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
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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
import { buildWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { type WorkflowSnapshotV1, workflowSnapshotDigest, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { fakeActions, fakeSetup, fetchRaw, openStream, served, servedDetail } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { type FakeElement, loadPage, type Page } from './support/fake-dom.js';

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

function detail(results?: unknown[]) {
  const base = { job: job(), iterations: [], mr: false, gate: true, history: [{ ts: '2026-11-01T10:00:00.000Z', from: null, to: 'starting' }], last_review: null };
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
  assert.equal(block.querySelector('.bh')!.textContent, 'Design review1 attempt');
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
  assert.equal(page.$('review-results-title').textContent, 'Review results (3 attempts)');
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['claude_review', 'Claude review2 attempts'], ['codex_gate', 'Codex gate1 attempt'],
  ]);
  const attempts = (block: FakeElement) => (block.querySelector('ul.findings')!.children as FakeElement[]).map((item) => [
    item.dataset.attempt, item.querySelector('.verdict')!.className, item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent,
    (item.children as FakeElement[])[2]!.textContent, item.querySelectorAll('.expected').map((line) => line.textContent),
  ]);
  assert.deepEqual(attempts(blocks[0]!), [
    ['20261211T101500123Z-00000002', 'verdict stop', 'failed', 'iteration 1', 'no findings', ['1 min 31 s · default model · only']],
    ['20261211T102000000Z-00000004', 'verdict fix', 'findings', 'iteration 2', '1 blocker · 1 nit', ['1 min 31 s · $0.05 (est.) · opus → claude-opus-x · effort high · joint']],
  ]);
  assert.deepEqual(attempts(blocks[1]!), [['20261211T101500200Z-00000003', 'verdict clean', 'pass', 'iteration 1', '1 nit', ['1 min 31 s · 1,200 in, 800 cached, 90 out tokens · gpt-x · effort high · joint']]]);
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
  ]));
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['skill', 'Human review2 attempts'], ['skill', 'Copy check1 attempt'], ['claude_review', 'Claude review1 attempt'], ['codex_gate', 'Codex gate1 attempt'],
  ]);
  assert.equal(blocks[1]!.querySelector('.expected')!.textContent, 'Files: route.txt (2 KB), art/cover.png (140 KB)');
  const attempts = blocks[0]!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual(attempts.map((item) => [item.dataset.attempt, item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent]), [
    ['20261211T101600000Z-00000021', 'findings', 'iteration 1'], ['20261211T102100000Z-00000023', 'pass', 'iteration 2'],
  ]);
  assert.deepEqual(attempts[0]!.querySelectorAll('.problem li.finding').map((item) => item.querySelector('.problem')!.textContent), ['[change] Say why.', '[question] Why?']);
  // The heading names the step in words; its id is not written anywhere in the group.
  assert.ok(!blocks[0]!.textContent.includes('human_review'));
  assert.equal(page.$('review-results-title').textContent, 'Review results (5 attempts)');
});

test('a workflow step\'s result from before the first change says so in the place of its iteration, and its comment\'s path opens nothing; the same step\'s result after a change keeps both', async () => {
  const own = (attempt: string, iteration: number) => ({ ...result('skill', attempt, iteration, 'pass', [finding('advice', 'src/a.ts', 3, '[question] Why?', 'read')], { role: 'advisory' }), step_id: 'read' });
  const page = await openJob(detail([own('20261211T101600000Z-00000021', 0), own('20261211T101700000Z-00000022', 1)]));
  const attempts = page.$('review-results-body').querySelectorAll('[data-attempt]');
  assert.deepEqual(attempts.map((attempt) => [attempt.querySelector('.fid')!.textContent, attempt.querySelector('.path')?.textContent, attempt.querySelector('.pathlink')?.textContent]), [
    ['before the first change', 'src/a.ts:3', undefined], ['iteration 1', undefined, 'src/a.ts'],
  ]);
});

test('the line of a command\'s files keeps every space of a name, in Review results and in the Stream', async () => {
  const files = [{ path: 'a b.txt', bytes: 1 }, { path: 'a  b.txt', bytes: 2 }];
  const page = await openJob(detail([{ ...result('skill', '20261211T101600000Z-00000021', 0, 'pass', [], { role: 'advisory' }), step_id: 'launch', own: { exit_code: 0, error: null, files } }]));
  page.streams.at(-1)!.emit('entries', { line: 1, entries: [{ k: '0', t: 'own_step', step: 'launch', it: 0, who: 'factory', ts: START, summary: 'done', comments: 0, to_fix: 0, findings: [], exit_code: 0, error: null, files }] });
  await page.flush();
  for (const id of ['review-results-body', 'stream']) {
    const line = page.$(id).querySelector('.expected')!;
    assert.deepEqual([line.textContent, line.style.getPropertyValue('white-space'), line.style.getPropertyValue('overflow-wrap')], ['Files: a b.txt (1 B), a  b.txt (2 B)', 'pre-wrap', 'anywhere'], id);
  }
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
    ['failed', 'iteration 2', '1 min 31 s', 'exit 1', ["output.log (the command's combined stdout and stderr, redacted)"]],
    ['pass', 'iteration 2', '1 min 31 s · reused the pass of iteration 1', null, []],
  ]);
  assert.deepEqual(rows(blocks[2]!), [['failed', 'iteration 2', '1 min 31 s', 'timed out after 30 min', ['Reason in the record: 127.0.0.1:3000 stopped answering during the run', 'No log: output withheld']]]);
  assert.deepEqual(rows(blocks[3]!), [['needs you', 'iteration 2', 'duration unknown', 'the sandbox could not be built: no registry', ['No log: redaction unavailable']]]);
  const link = blocks[1]!.querySelector('a')!;
  assert.deepEqual([link.href, link.target, link.rel, link.textContent], [
    `api/jobs/app/T-1/evidence?attempt=${tests}&path=${encodeURIComponent(`evidence/tests/${tests}/output.log`)}`, '_blank', 'noopener noreferrer', 'output.log',
  ]);
  assert.equal(page.$('review-results-title').textContent, 'Review results (5 attempts)');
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

test('the evidence GET of a dashboard capture: each screenshot it lists as image/png, byte for byte; a file of its folder it does not list, another position, another job\'s route and a linked file are an empty 404', async () => {
  await withDashboard('dash-shots-evidence', fakeActions(), async (dashboard, { jobs }) => {
    const shots = await shotsAttempt(jobs);
    for (const [index, entry] of shots.evidence.entries()) {
      const image = await fetchRaw(evidenceUrl(dashboard.url, shots, entry.path));
      assert.deepEqual([image.status, image.headers['content-type']], [200, 'image/png'], entry.note);
      assert.deepEqual(image.raw, png(256 + index, 0x40 + index), entry.note);
    }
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
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [['tests', 'Workspace tests1 attempt'], ['dashboard_screenshots', 'Dashboard screenshots1 attempt']]);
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
    ['last_review', 'Last review1 attempt'], ['visual', 'Paired screenshots1 attempt'], ['tests', 'Workspace tests1 attempt'],
  ]);
  const [item] = blocks[1]!.querySelector('ul.findings')!.children as FakeElement[];
  assert.deepEqual([item!.querySelector('.verdict')!.textContent, item!.querySelector('.fid')!.textContent, item!.querySelector('.problem')!.textContent], ['needs you', 'iteration 2', 'Visual capture is incomplete.']);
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
  assert.deepEqual([panel.hasAttribute('open'), page.$('review-results-title').textContent], [true, 'Review results (2 attempts) · screenshots to confirm']);
  const confirmations = () => page.$('review-results-body').querySelectorAll('.expected').filter((line) => line.dataset.confirmation !== undefined);
  assert.deepEqual(confirmations().map((line) => [line.dataset.confirmation, line.closest('li')?.dataset.attempt ?? null]), [['open', VISUAL]]);
  const go = confirmations()[0]!.querySelector('button')!;
  assert.equal(go.textContent, 'Confirm screenshots');
  // The user folds it: a redraw (a new attempt of another step) keeps the fold for the same result.
  panel.open = false;
  await emit(page, { ...detail([older, VISUAL_ROW, result('tests', '20261211T121000000Z-00000059', 2, 'pass', [])]), visual_confirmation: { sha256, confirmed: null } });
  assert.deepEqual([section(page).hasAttribute('open'), page.$('review-results-title').textContent], [false, 'Review results (3 attempts) · screenshots to confirm']);
  confirmations()[0]!.querySelector('button')!.click();
  await page.flush();
  const posted = page.requests.filter((request) => request.method === 'POST');
  assert.deepEqual(posted.map((request) => [request.path, JSON.parse(request.body ?? '{}')]), [['api/jobs/app/T-1/screenshots-confirm', { sha256 }]]);
  const pending = confirmations()[0]!.querySelector('button')!;
  assert.deepEqual([pending.disabled, pending.textContent], [true, 'Confirming the screenshots…']);
  posted[0]!.respond(200, { ok: true, result: { sha256, actor: 'dashboard', at: END } });
  await page.flush();
  assert.equal(page.$('action-status').textContent.includes('Screenshots confirmed'), true);
  // The detail with the confirmation: Confirmed with its local time and who confirmed, no button.
  await emit(page, { ...open, visual_confirmation: { sha256, confirmed: { at: END, actor: 'dashboard' } } });
  assert.deepEqual(confirmations().map((line) => [line.dataset.confirmation, line.textContent, line.querySelector('button')]), [['confirmed', 'Confirmed 2026-12-11 12:16:30 (on the job page)', null]]);
  assert.equal(page.$('review-results-title').textContent, 'Review results (2 attempts)');
  await emit(page, { ...open, visual_confirmation: { sha256, confirmed: { at: END, actor: 'cli' } } });
  assert.equal(confirmations()[0]!.textContent, 'Confirmed 2026-12-11 12:16:30 (from sf)');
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

test('Confirm screenshots from another device asks for the ticket first (it lets automatic landing merge the job), then posts the SHA-256 with the ticket; Cancel posts nothing and gives the button back', async () => {
  const sha256 = 'a'.repeat(64);
  const page = await openJob({ ...detail([VISUAL_ROW]), visual_confirmation: { sha256, confirmed: null }, confirm_actions: ['screenshots-confirm'] }, true);
  const button = () => page.$('review-results-body').querySelectorAll('button').find((node) => node.textContent === 'Confirm screenshots' || node.textContent === 'Confirming the screenshots…')!;
  const type = (value: string): void => {
    const input = page.$('remote-confirm-input');
    input.value = value;
    input.dispatch('input');
  };
  button().click();
  await page.flush();
  assert.deepEqual([page.$('remote-confirm').hidden, page.$('remote-confirm-title').textContent, page.$('remote-confirm-text').textContent],
    [false, 'Type T-1 to continue', 'Confirm screenshots from another device: it lets automatic landing merge this job.']);
  page.$('remote-confirm-cancel').click();
  await page.flush();
  assert.deepEqual([page.requests.filter((request) => request.method === 'POST').length, button().textContent, button().disabled], [0, 'Confirm screenshots', false]);
  button().click();
  await page.flush();
  type('T-10');
  assert.equal(page.$('remote-confirm-ok').disabled, true);
  type('T-1');
  page.$('remote-confirm-ok').click();
  await page.flush();
  assert.deepEqual(page.requests.filter((request) => request.method === 'POST').map((request) => [request.path, JSON.parse(request.body ?? '{}')]), [['api/jobs/app/T-1/screenshots-confirm', { sha256, confirm: 'T-1' }]]);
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
