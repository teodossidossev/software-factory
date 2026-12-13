// The unified review results on the job page: the server's job detail (src/dashboard-payloads.ts)
// carries them, none for a legacy job without sidecars and only the valid ones beside a malformed
// file; and the page's Review results section (web/review-results.ts, under node:vm against the fake
// page of test/support/fake-dom.ts) groups them by step, the Task check as ticket-level, each
// attempt with its iteration, status, findings by severity and measurements, folded by default and
// hidden for a job without any; an e2e attempt's summary, screenshots (served as image/png),
// exclusions and omissions, and their refusals. Script checks, not browser acceptance.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { jobDetail } from '../src/dashboard-payloads.js';
import type { JobStore } from '../src/jobs.js';
import { Redactor } from '../src/redact.js';
import { type E2eArtifacts, MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from '../src/e2e-artifacts.js';
import { OutputTail, recordCommandResult, saveDashboardScreenshots } from '../src/result-evidence.js';
import { recordCheckResult, writeResult } from '../src/review-result-store.js';
import { type CommandOutcome, commandResult, metricsOf, type ReviewResult, verdictResult } from '../src/review-results.js';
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
    await board.next('tickets');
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
    assert.deepEqual(board.events.slice(boardFrom).map((item) => item.event).filter((event) => event !== 'event' && event !== 'entries'), ['workspaces', 'tickets']);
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

async function openJob(shown: ReturnType<typeof detail>): Promise<Page> {
  const page = await loadPage(STATIC_DIR, (path) => {
    if (path === 'api/jobs') {
      return { jobs: [shown.job] };
    }
    return path === 'api/jobs/app/T-1' ? shown : undefined;
  });
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [shown.job] });
  stream.emit('job', shown);
  await page.flush();
  return page;
}

async function emit(page: Page, data: unknown): Promise<void> {
  page.streams.at(-1)!.emit('job', data);
  await page.flush();
}

const section = (page: Page): FakeElement => page.$('review-results');

test('the Review results section: folded by default, the steps in the pipeline\'s order, each attempt with its iteration, status, counts by severity, findings and measurements', async () => {
  const page = await openJob(detail(RESULTS));
  const panel = section(page);
  assert.deepEqual([panel.tagName, panel.hidden, panel.hasAttribute('open'), panel.className], ['DETAILS', false, false, 'lastreview']);
  assert.equal(page.$('review-results-title').textContent, 'Review results (4 attempts)');
  const blocks = page.$('review-results-body').children as FakeElement[];
  assert.deepEqual(blocks.map((block) => [block.dataset.step, block.querySelector('.bh')!.textContent]), [
    ['task_check', 'Task check (ticket-level)1 attempt'], ['claude_review', 'Claude review2 attempts'], ['codex_gate', 'Codex gate1 attempt'],
  ]);
  const attempts = (block: FakeElement) => (block.querySelector('ul.findings')!.children as FakeElement[]).map((item) => [
    item.dataset.attempt, item.querySelector('.verdict')!.className, item.querySelector('.verdict')!.textContent, item.querySelector('.fid')!.textContent,
    (item.children as FakeElement[])[2]!.textContent, item.querySelectorAll('.expected').map((line) => line.textContent),
  ]);
  assert.deepEqual(attempts(blocks[0]!), [[
    '20261210T090000000Z-00000001', 'verdict fix', 'findings', 'ticket-level', '1 blocker · 1 major',
    ['Claude: 1 min 31 s · $0.42 (est.) · opus → claude-opus-x · primary', 'Codex: 1 min 31 s · 10 in, 4 cached, 2 out tokens · gpt-x · effort high · supplemental'],
  ]]);
  assert.deepEqual(attempts(blocks[1]!), [
    ['20261211T101500123Z-00000002', 'verdict stop', 'failed', 'iteration 1', 'no findings', ['1 min 31 s · default model · only']],
    ['20261211T102000000Z-00000004', 'verdict fix', 'findings', 'iteration 2', '1 blocker · 1 nit', ['1 min 31 s · $0.05 (est.) · opus → claude-opus-x · effort high · joint']],
  ]);
  assert.deepEqual(attempts(blocks[2]!), [['20261211T101500200Z-00000003', 'verdict clean', 'pass', 'iteration 1', '1 nit', ['1 min 31 s · 1,200 in, 800 cached, 90 out tokens · gpt-x · effort high · joint']]]);
  // The findings of an attempt by severity, blocker first: a file of the change opens in Changes at
  // its line; the Task check's are of the repository, as text; one without a location says so.
  const findings = (block: FakeElement, index: number) => ((block.querySelector('ul.findings')!.children as FakeElement[])[index]!.querySelector('.problem ul.findings')!.children as FakeElement[]).map((item) => [
    item.querySelector('.sev')!.className, item.querySelector('.sev')!.textContent, item.querySelector('.pathlink')?.dataset.cfile ?? null, item.querySelector('.pathlink')?.dataset.cline ?? null,
    (item.children as FakeElement[])[1]!.textContent, item.querySelector('.problem')!.textContent,
  ]);
  assert.deepEqual(findings(blocks[1]!, 1), [
    ['sev sev-blocker', 'blocker', 'src/c.ts', '40', 'src/c.ts', 'Guard null. (claude)'],
    ['sev sev-nit', 'nit', 'src/b.ts', '3', 'src/b.ts', 'Rename. (claude)'],
  ]);
  assert.deepEqual(findings(blocks[0]!, 0), [
    ['sev sev-blocker', 'blocker', null, null, 'src/a.ts:12', '[contradiction] It differs. (codex)'],
    ['sev sev-major', 'major', null, null, '—', '[missing] Goal: A gap. Expected: Name it. (claude)'],
  ]);
  assert.equal((blocks[1]!.querySelector('ul.findings')!.children as FakeElement[])[0]!.querySelector('.problem'), null);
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
  assert.deepEqual(rows(blocks[2]!), [['failed', 'iteration 2', '1 min 31 s', 'timed out after 30 min', ['Classic reason: 127.0.0.1:3000 stopped answering during the run', 'No log: output withheld']]]);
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
