// The board's HTTP contract (SF-046), in process against fake actions and setup: the start of a
// job from a ticket (POST api/tickets/<ws>/<ticket>/start, Execution.start), the Task text (GET
// api/tickets/<ws>/<ticket>/task, ?archived=1) and the facts each job row carries for its card,
// with the v3 card's now, tool_calls and stop (SF-077).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_ACTION_BODY_BYTES, NOW_TAIL_BYTES, ToolCallCounter } from '../src/dashboard.js';
import { jobDetail, jobsPayload, withoutSimplify } from '../src/dashboard-payloads.js';
import type { Job } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { FactoryError } from '../src/errors.js';
import { lastWords, ownStepSummary, type OwnStepsView, projectOwnSteps, readOwnSteps } from '../src/own-steps-view.js';
import { recordLaunchedResult } from '../src/review-result-store.js';
import { type OwnResultDetails, type ReviewResult, skillResult } from '../src/review-results.js';
import { followJobs } from '../src/runner.js';
import { jobActions, NO_FACTS } from '../src/stops.js';
import { act, CSP, fakeActions, fakeSetup, fetchRaw, openStream, type Reply, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { loadPage } from './support/fake-dom.js';
import { taskSha256 } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { Node, Predicate, Step, Template } from '../src/workflow-schema.js';
import { readVerifiedSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { temp } from './support/harness.js';

const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: JSON.parse(reply.body).error.code });

const TASK = '---\nticket: T-5\ntitle: Five <b>bold</b>\nbase: main\n---\n\n# T-5: Five\n\n<script>alert(1)</script>\n';

test('board start: POST only, the action checks, Execution.start once with the names, its result and its refusals as they come; the pages refresh', async () => {
  const fake = fakeActions({ branch: 'T-5-five', state: 'working', check_after_minutes: 15, worktree: '/wt/T-5' });
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5', 'Five', false)]);
  await withDashboard('dash-board-start', fake, async (dashboard) => {
    const base = dashboard.url;
    const port = Number(base.port);
    const origin = `http://127.0.0.1:${port}`;
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
      const reply = await fetchRaw(new URL('api/tickets/app/T-5/start', base), { method, headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
      assert.equal(reply.headers['content-security-policy'], CSP);
    }
    // Bad names: an empty 404, before the body is read.
    for (const path of ['api/tickets/App/T-5/start', 'api/tickets/-app/T-5/start', 'api/tickets/app/.T-5/start', 'api/tickets/app/T-5%2Fx/start', 'api/tickets/app/T-5/start/x']) {
      const reply = await act(base, path, {});
      assert.equal(reply.status, path.endsWith('/x') ? 405 : 404, path);
      assert.equal(reply.body, '', path);
    }
    // The token.
    const token = base.pathname.split('/')[2]!;
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    for (const path of [`/d/${wrong}/api/tickets/app/T-5/start`, '/api/tickets/app/T-5/start']) {
      const reply = await fetchRaw(`${origin}${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    // Origin, content type, body bounds, JSON and shape.
    const path = 'api/tickets/app/T-5/start';
    assert.deepEqual(error(await act(base, path, {}, { headers: { origin: `http://localhost:${port}` } })), { status: 403, code: 'invalid_origin' });
    assert.deepEqual(error(await act(base, path, {}, { headers: { 'content-type': 'text/plain' } })), { status: 415, code: 'unsupported_media_type' });
    assert.deepEqual(error(await act(base, path, undefined, { body: '{' })), { status: 400, code: 'invalid_json' });
    assert.deepEqual(error(await act(base, path, undefined, { body: 'x'.repeat(MAX_ACTION_BODY_BYTES + 1) })), { status: 413, code: 'body_too_large' });
    for (const text of ['{"base":"main"}', '[]', 'null', '{"force":true}']) {
      assert.deepEqual(error(await act(base, path, undefined, { body: text })), { status: 400, code: 'invalid_body' }, text);
    }
    assert.deepEqual(fake.calls, []);

    // Accepted: one call with the names, the result unchanged; every page gets the jobs again.
    const stream = await openStream(new URL('api/stream', base));
    await stream.next('jobs');
    await stream.next('tickets');
    const reply = await act(base, path, {});
    assert.equal(reply.status, 200, reply.body);
    assert.deepEqual(JSON.parse(reply.body), { ok: true, result: { branch: 'T-5-five', state: 'working', check_after_minutes: 15, worktree: '/wt/T-5' } });
    assert.deepEqual(fake.calls, [['start', 'app', 'T-5']]);
    await stream.next('jobs');
    await stream.next('workspaces');
    await stream.next('tickets');
    assert.deepEqual(setup.calls, []);

    // Refused: the Execution's codes and messages as they come, each once.
    const refusals: Array<[string, number]> = [
      ['task_draft', 409], ['job_exists', 409], ['branch_exists', 409], ['checkout_dirty', 409],
      ['task_not_found', 404], ['workspace_not_found', 404], ['invalid_content', 400], ['start_failed', 500],
    ];
    for (const [code, status] of refusals) {
      fake.calls.length = 0;
      fake.answer = new FactoryError(code, `The ${code} message.`);
      const refused = await act(base, path, {});
      assert.equal(refused.status, status, code);
      assert.deepEqual(JSON.parse(refused.body), { ok: false, error: { code, message: `The ${code} message.` } });
      assert.deepEqual(fake.calls, [['start', 'app', 'T-5']], code);
    }
    // Anything else is internal_error, the cause not exposed.
    fake.answer = new Error('secret detail');
    const failed = await act(base, path, {});
    assert.deepEqual(JSON.parse(failed.body), { ok: false, error: { code: 'internal_error', message: 'The request failed inside the factory.' } });
    stream.close();
  }, setup);
});

test('board task: GET reads the Task file as text/markdown through the reader, the archive with ?archived=1; 404 for bad names and missing files', async () => {
  const fake = fakeActions();
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5', 'Five', false)]);
  setup.texts.set('app/T-5', TASK);
  setup.texts.set('app/archive/T-4', '---\nticket: T-4\ntitle: Four\nbase: main\n---\n\nArchived.\n');
  await withDashboard('dash-board-task', fake, async (dashboard) => {
    const base = dashboard.url;
    const origin = `http://127.0.0.1:${base.port}`;
    const reply = await fetchRaw(new URL('api/tickets/app/T-5/task', base));
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.equal(reply.headers['content-security-policy'], CSP);
    assert.equal(reply.headers['x-content-type-options'], 'nosniff');
    // The bytes as the reader returned them: nothing parsed, nothing escaped server side.
    assert.equal(reply.body, TASK);
    const archived = await fetchRaw(new URL('api/tickets/app/T-4/task?archived=1', base));
    assert.deepEqual([archived.status, archived.body], [200, '---\nticket: T-4\ntitle: Four\nbase: main\n---\n\nArchived.\n']);
    assert.deepEqual(setup.reads, ['app/T-5', 'app/archive/T-4']);

    // A missing file (active or archived) is an empty 404; the archive is only read with archived=1.
    for (const path of ['api/tickets/app/T-4/task', 'api/tickets/app/T-5/task?archived=1', 'api/tickets/web/T-5/task']) {
      const missing = await fetchRaw(new URL(path, base));
      assert.deepEqual([missing.status, missing.body], [404, ''], path);
    }
    // Bad names, another archived value, extra segments: 404 without a read.
    setup.reads.length = 0;
    for (const path of ['api/tickets/App/T-5/task', 'api/tickets/-app/T-5/task', 'api/tickets/app/.T-5/task', 'api/tickets/app/T-5%2F..%2Fx/task', 'api/tickets/app/T-5/task/x',
      'api/tickets/app/T-5/task?archived=true', 'api/tickets/app/T-5/task?archived=0', 'api/tickets/app/T-5/task?archived=1&archived=1', 'api/tickets/app/T-5/text', 'api/tickets/app/T-5']) {
      const bad = await fetchRaw(new URL(path, base));
      assert.deepEqual([bad.status, bad.body], [404, ''], path);
    }
    assert.deepEqual(setup.reads, []);
    // A file the reader refuses answers the refusal.
    setup.taskText = async () => {
      throw new FactoryError('invalid_content', 'the front matter must contain "ticket: T-5".');
    };
    const invalid = await fetchRaw(new URL('api/tickets/app/T-5/task', base));
    assert.deepEqual(error(invalid), { status: 400, code: 'invalid_content' });
    // GET reads; POST is the planned ticket page's Save (SF-081, dashboard-setup.test.ts); nothing else.
    for (const method of ['PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
      const other = await fetchRaw(new URL('api/tickets/app/T-5/task', base), { method, headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      assert.deepEqual([other.status, other.headers.allow, other.body], [405, 'GET, POST', ''], method);
    }
    // The token.
    const token = base.pathname.split('/')[2]!;
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    for (const path of [`/d/${wrong}/api/tickets/app/T-5/task`, '/api/tickets/app/T-5/task']) {
      const denied = await fetchRaw(`${origin}${path}`);
      assert.deepEqual([denied.status, denied.body], [404, ''], path);
    }
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(setup.calls, []);
  }, setup);
});

test('board jobs: every row carries the title of its Task file, the estimated cost and the last iteration\'s reviews', async () => {
  const setup = fakeSetup([workspaceRow('app')]);
  setup.texts.set('app/T-1', '---\nticket: T-1\ntitle: One thing\nbase: main\n---\n');
  await withDashboard('dash-board-jobs', fakeActions(), async (dashboard, store) => {
    const rows = async (): Promise<Record<string, any>> => {
      const list = JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>;
      return Object.fromEntries(list.map((row) => [row.ticket, row]));
    };
    let jobs = await rows();
    // T-1: one iteration of $0.50, no review yet; T-0: no Task file, no iteration.
    assert.deepEqual([jobs['T-1'].title, jobs['T-1'].cost_usd, jobs['T-1'].review, jobs['T-1'].review_ended_at, jobs['T-1'].gate], ['One thing', 0.5, null, null, null]);
    assert.deepEqual([jobs['T-0'].title, jobs['T-0'].cost_usd, jobs['T-0'].review, jobs['T-0'].gate], [null, null, null, null]);
    // A clean Claude review: its cost joins the sum and its end is when the gate began.
    await store.jobs.writeReview('app', 'T-1', 1, {
      reviewer: 'claude', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], cost_usd: 0.25,
      started_at: '2026-11-01T10:05:01.000Z', ended_at: '2026-11-01T10:06:00.000Z',
    });
    jobs = await rows();
    assert.deepEqual([jobs['T-1'].cost_usd, jobs['T-1'].review, jobs['T-1'].review_ended_at, jobs['T-1'].gate], [0.75, 'clean', '2026-11-01T10:06:00.000Z', null]);
    await store.jobs.writeGate('app', 'T-1', 1, { reviewer: 'codex', error: 'timed out', tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-11-01T10:06:00.000Z', ended_at: '2026-11-01T10:07:00.000Z' });
    assert.equal((await rows())['T-1'].gate, 'failed');
  }, setup);
});

test('board jobs (SF-067): a paused job carries what the pause interrupted and whether its Task file changed; Pause, Resume and Restart reach the Execution', async () => {
  const setup = fakeSetup([workspaceRow('app')]);
  const text = '---\nticket: T-1\ntitle: One thing\nbase: main\n---\n';
  setup.texts.set('app/T-1', text);
  const fake = fakeActions({ state: 'paused' });
  await withDashboard('dash-board-paused', fake, async (dashboard, store) => {
    const row = async (): Promise<Record<string, any>> =>
      (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).find((job) => job.ticket === 'T-1')!;
    assert.deepEqual([(await row()).paused, (await row()).task_changed], [null, null]);
    const paused = { from: 'awaiting_review' as const, step: 'review' as const, at: '2026-11-01T10:06:00.000Z' };
    await store.jobs.write({ ...store.job, state: 'paused', paused, task_sha256: taskSha256(text) });
    assert.deepEqual([(await row()).paused, (await row()).task_changed], [paused, false]);
    setup.texts.set('app/T-1', `${text}\nMore.\n`);
    assert.equal((await row()).task_changed, true);
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body);
    assert.deepEqual([detail.job.paused, detail.job.task_changed], [paused, true]);

    for (const [action, body] of [['pause', {}], ['resume', {}], ['resume', { message: 'Go.' }], ['restart', {}], ['restart', { keep_files: true }]] as const) {
      assert.equal((await act(dashboard.url, `api/jobs/app/T-1/${action}`, body)).status, 200, action);
    }
    for (const [action, body] of [['pause', { x: 1 }], ['resume', { message: 1 }], ['restart', { keep_files: 'yes' }]] as const) {
      assert.equal((await act(dashboard.url, `api/jobs/app/T-1/${action}`, body)).status, 400, action);
    }
    assert.deepEqual(fake.calls, [
      ['pause', 'app', 'T-1'], ['resumePaused', 'app', 'T-1', ''], ['resumePaused', 'app', 'T-1', 'Go.'], ['restart', 'app', 'T-1', false], ['restart', 'app', 'T-1', true],
    ]);
    fake.answer = new FactoryError('restart_refused', 'The restart was refused: the branch T-1-demo was pushed (origin/T-1-demo). Nothing was changed.');
    const refused = await act(dashboard.url, 'api/jobs/app/T-1/restart', {});
    assert.deepEqual([refused.status, JSON.parse(refused.body).error.code], [409, 'restart_refused']);
  }, setup);
});

test('board jobs: a ready job\'s row and detail name the review and the merge request by the page\'s words; nothing else of its actions differs from what the rules give', async () => {
  await withDashboard('dash-board-labels', fakeActions(), async (dashboard, store) => {
    const ready: Job = { ...store.job, state: 'ready_for_human_review', prepared_commit: 'a'.repeat(40) };
    await store.jobs.write(ready);
    const read = async (path: string): Promise<any> => JSON.parse((await fetchRaw(new URL(path, dashboard.url))).body);
    const row = (await read('api/jobs')).jobs.find((job: { ticket: string }) => job.ticket === 'T-1');
    const plain = withoutSimplify(jobActions(ready, { ...NO_FACTS, mrHost: row.mr_host, handsOver: true }, new Date()));
    assert.deepEqual(plain.actions.filter(({ action }) => action === 'review-mr' || action === 'mr-create').map(({ label }) => label), ['Review the MR and push', 'Create merge request'], 'the rules have other words');
    const named: Record<string, string> = { 'review-mr': 'Review the merge request', 'mr-create': 'Open merge request' };
    for (const shown of [row, (await read('api/jobs/app/T-1')).job]) {
      assert.deepEqual(shown.actions, plain.actions.map((action) => ({ ...action, label: named[action.action] ?? action.label })));
      assert.deepEqual(shown.availability, plain.availability);
    }
  });
});

// An SDK assistant message of the Implementer, as the session logs it.
const said = (ts: string, ...content: Array<Record<string, unknown>>) => ({ ts, iteration: 1, message: { type: 'assistant', message: { content } } });
const tool = (name: string, input: Record<string, unknown>) => ({ type: 'tool_use', name, input });
const text = (body: string) => ({ type: 'text', text: body });

test('board jobs (SF-077): now is the Implementer\'s last step from the tail of the log, the reviewer of the last iteration or the MR writer; null otherwise', async () => {
  await withDashboard('dash-board-now', fakeActions(), async (dashboard, store) => {
    const rows = async (): Promise<Record<string, any>> =>
      Object.fromEntries((JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).map((row) => [row.ticket, row]));
    // awaiting_review without a Claude verdict: Claude's review; once its verdict is stored, clean
    // or fix, the Codex check of the joint round.
    assert.deepEqual((await rows())['T-1'].now, { who: 'Claude\'s review', what: 'reviewing round 1', ts: '2026-11-01T10:05:00.000Z' });
    assert.equal((await rows())['T-0'].now, null);
    await store.jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', error: 'It failed.' });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Claude\'s review', what: 'reviewing round 1', ts: '2026-11-01T10:05:00.000Z' });
    await store.jobs.writeReview('app', 'T-1', 1, {
      reviewer: 'claude', verdict: 'fix', summary: 'Broken.', items: [{ path: 'a.ts', problem: 'Broken.', expected: 'Fixed.', severity: 'major' }], accepted_sensitive: [], cost_usd: 0.25,
      started_at: '2026-11-01T10:05:01.000Z', ended_at: '2026-11-01T10:05:30.000Z',
    });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Codex check', what: 'reviewing round 1', ts: '2026-11-01T10:05:30.000Z' });
    await store.jobs.writeReview('app', 'T-1', 1, {
      reviewer: 'claude', verdict: 'clean', summary: 'Fine.', items: [], accepted_sensitive: [], cost_usd: 0.25,
      started_at: '2026-11-01T10:05:01.000Z', ended_at: '2026-11-01T10:06:00.000Z',
    });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Codex check', what: 'reviewing round 1', ts: '2026-11-01T10:06:00.000Z' });
    // Without Claude's review the Codex check reads the change alone.
    await store.jobs.write({ ...store.job, claude_review: false });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Codex check', what: 'reviewing round 1', ts: '2026-11-01T10:05:00.000Z' });
    await store.jobs.write({ ...store.job, state: 'preparing_mr' });
    assert.deepEqual((await rows())['T-1'].now, { who: 'MR writer', what: 'writing the MR text', ts: '2026-11-01T10:05:00.000Z' });

    // Working: what the last tool call does, or the first line of the last text; the reviewers'
    // messages are not the Implementer's.
    await store.jobs.write({ ...store.job, state: 'working' });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Implementer', what: 'Running npm test', ts: '2026-11-01T10:00:03.000Z' });
    await store.jobs.appendEvent('app', 'T-1', said('2026-11-01T10:10:00.000Z', text('Reading the store'), tool('Read', { file_path: 'factory/src/jobs.ts' })));
    await store.jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:11:00.000Z', iteration: 1, type: 'review_message', reviewer: 'claude', message: said('x', tool('Grep', { pattern: 'x' })).message });
    assert.deepEqual((await rows())['T-1'].now, { who: 'Implementer', what: 'Reading factory/src/jobs.ts', ts: '2026-11-01T10:10:00.000Z' });
    await store.jobs.appendEvent('app', 'T-1', said('2026-11-01T10:12:00.000Z', text('  All tests pass.\nNext: the docs.')));
    assert.deepEqual((await rows())['T-1'].now, { who: 'Implementer', what: 'All tests pass.', ts: '2026-11-01T10:12:00.000Z' });
    await store.jobs.appendEvent('app', 'T-1', said('2026-11-01T10:12:30.000Z', text(`${'y'.repeat(201)}\nNext: the docs.`)));
    assert.deepEqual((await rows())['T-1'].now, { who: 'Implementer', what: `${'y'.repeat(199)}…`, ts: '2026-11-01T10:12:30.000Z' });

    // Only the tail is read: a step further back than NOW_TAIL_BYTES is not found, though its tool
    // call still counts.
    const filler = JSON.stringify({ ts: '2026-11-01T10:13:00.000Z', iteration: 1, message: { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(1000) }] } } });
    await appendFile(store.jobs.eventsPath('app', 'T-1'), `${filler}\n`.repeat(Math.ceil(NOW_TAIL_BYTES / filler.length) + 1));
    const row = (await rows())['T-1'];
    assert.deepEqual([row.now, row.tool_calls], [null, 2]);
  });
});

test('board jobs: now says in words what the Implementer\'s last tool call does, with paths of the worktree relative to it and never the whole input', async () => {
  await withDashboard('dash-board-now-words', fakeActions(), async (dashboard, store) => {
    const words = async (name: string, input: unknown): Promise<string> => {
      await store.jobs.appendEvent('app', 'T-1', said('2026-11-01T10:10:00.000Z', { type: 'tool_use', name, input }));
      return (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).find((row) => row.ticket === 'T-1')!.now.what;
    };
    const check = async (cases: Array<[name: string, input: unknown, what: string]>): Promise<void> => {
      for (const [name, input, what] of cases) {
        assert.equal(await words(name, input), what, `${name} ${JSON.stringify(input)}`);
      }
    };
    await store.jobs.write({ ...store.job, state: 'working', worktree: '/work/T-1' });
    await check([
      ['Bash', { command: 'npm run typecheck 2>&1 | tail -5', description: 'Check the types' }, 'Check the types'],
      ['Bash', { command: 'npm test', description: 'Check the types\n  and the   tests' }, 'Check the types and the tests'],
      ['Bash', { command: 'npm  test', timeout: 5000 }, 'Running npm test'],
      ['Bash', { command: '\n  \n  cd factory\nnpm test\n', description: ' \n' }, 'Running cd factory'],
      ['Bash', { command: 'npm test', description: 7 }, 'Running npm test'],
      ['Read', { file_path: '/work/T-1/src/a.ts', offset: 10 }, 'Reading src/a.ts'],
      ['Read', { file_path: 'src/a.ts' }, 'Reading src/a.ts'],
      ['Edit', { file_path: '/work/T-1/src/a.ts', old_string: 'secret', new_string: 'other' }, 'Editing src/a.ts'],
      ['Write', { file_path: '/work/T-1/..notes/b.ts', content: 'secret' }, 'Editing ..notes/b.ts'],
      ['NotebookEdit', { notebook_path: '/work/T-1/plots.ipynb', new_source: 'secret' }, 'Editing plots.ipynb'],
      // Outside the worktree, also in a folder whose name begins like it.
      ['Read', { file_path: '/work/T-10/src/a.ts' }, 'Reading /work/T-10/src/a.ts'],
      ['Read', { file_path: '/work/T-1/../T-2/a.ts' }, 'Reading /work/T-1/../T-2/a.ts'],
      ['Grep', { pattern: 'interface\\{\\} {"a": 1}', path: 'src' }, 'Searching for interface\\{\\} {"a": 1}'],
      ['Glob', { pattern: 'src/**/*.{ts,tsx}' }, 'Looking for files: src/**/*.{ts,tsx}'],
      ['Skill', { skill: 'tdd', args: 'secret' }, 'Using Skill'],
    ]);
    // A field that is missing, blank or no string leaves the name of the tool.
    for (const [name, field] of [['Bash', 'command'], ['Read', 'file_path'], ['Edit', 'file_path'], ['Write', 'file_path'], ['NotebookEdit', 'notebook_path'], ['Grep', 'pattern'], ['Glob', 'pattern']] as const) {
      await check([{ other: 'secret' }, { [field]: ' \n ' }, { [field]: ['secret'] }].map((input) => [name, input, `Using ${name}`]));
    }
    await check([['Read', null, 'Using Read']]);
    // Too long: with the verb and the ellipsis 200 characters. At 200 nothing is cut.
    await check([
      ['Bash', { command: 'x'.repeat(192) }, `Running ${'x'.repeat(192)}`],
      ['Bash', { command: 'x'.repeat(193) }, `Running ${'x'.repeat(191)}…`],
      ['Bash', { description: 'x'.repeat(201) }, `${'x'.repeat(199)}…`],
      ['Read', { file_path: `/work/T-1/${'x'.repeat(300)}` }, `Reading ${'x'.repeat(191)}…`],
      ['Glob', { pattern: 'x'.repeat(300) }, `Looking for files: ${'x'.repeat(180)}…`],
      ['x'.repeat(300), {}, `Using ${'x'.repeat(193)}…`],
    ]);
    await store.jobs.write({ ...store.job, state: 'working', worktree: null });
    await check([['Read', { file_path: '/work/T-1/src/a.ts' }, 'Reading /work/T-1/src/a.ts']]);
  });
});

test('board jobs: a job in MR preparation names its running step from the preparation\'s events, its label on the row and the detail, and Cypress progress', async () => {
  await withDashboard('dash-board-preparation', fakeActions(), async (dashboard, store) => {
    const { jobs } = store;
    const row = async (): Promise<Record<string, any>> =>
      (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).find((entry) => entry.ticket === 'T-1')!;
    const detail = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body);
    const minutes = (from: number, count: number): string => new Date(from + count * 60_000).toISOString();
    // The preparation entered 30 minutes ago; the times count from there.
    const start = Date.now() - 30 * 60_000;
    const add = (record: Record<string, unknown>, iteration = 1): Promise<void> => jobs.appendEvent('app', 'T-1', { iteration, ...record } as never);
    const preparing = { ...store.job, state: 'preparing_mr' as const, updated_at: minutes(start, 0) };
    await jobs.write(preparing);
    await add({ ts: minutes(start, 0), state: { from: 'awaiting_review', to: 'preparing_mr' } });
    const now = async (): Promise<unknown> => {
      const found = await row();
      return [found.now.who, found.now.what, found.now.ts, found.preparation_label, found.cypress_progress];
    };
    // Nothing run yet: the MR writer, since the job's change.
    assert.deepEqual(await now(), ['MR writer', 'writing the MR text', minutes(start, 0), 'Writing the MR text', undefined]);
    assert.equal((await detail()).job.preparation_label, 'Writing the MR text');

    // The tests: waiting for the lane, then started, until their end (tests, or a reuse).
    await add({ ts: minutes(start, 1), type: 'tests_waiting', run: 'r1', holder: 'app/T-2 tests of iteration 1 (pid 7) since now' });
    assert.deepEqual(await now(), ['Factory', 'running the tests', minutes(start, 1), 'Running the tests', undefined]);
    await add({ ts: minutes(start, 2), type: 'tests_started', run: 'r1', command: 'npm test' });
    assert.deepEqual(await now(), ['Factory', 'running the tests', minutes(start, 2), 'Running the tests', undefined]);
    await add({ ts: minutes(start, 3), type: 'tests', run: 'r1', command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, duration_ms: 60_000, tail: '' });
    assert.deepEqual((await now() as unknown[]).slice(0, 2), ['MR writer', 'writing the MR text']);
    await add({ ts: minutes(start, 3), type: 'tests_started', run: 'r2', command: 'npm test' });
    assert.equal((await row()).now.what, 'running the tests');
    await add({ ts: minutes(start, 3), type: 'tests_reused', run: 'r2', command: 'npm test', tree: 'a'.repeat(40), reused: {} });
    assert.equal((await row()).now.what, 'writing the MR text');

    // The e2e lock: held by a job of the factory, or by something else, until the run's start.
    await add({ ts: minutes(start, 4), type: 'e2e_waiting', run: 'e1', holder: 'web/SF-438 iteration 2 (pid 9) since 2026-11-01T10:00:00.000Z' });
    assert.deepEqual(await now(), ['Factory', 'waiting for SF-438\'s end-to-end run', minutes(start, 4), 'Waiting for SF-438\'s end-to-end run', undefined]);
    for (const holder of ['flock by hand (pid 9)', 'Web/SF-438 iteration 2', 'web/.SF-438 x', 'web/SF-438/x y', '', ' web/SF-438 leading space']) {
      await add({ ts: minutes(start, 4), type: 'e2e_waiting', run: `e-${holder}`, holder });
      assert.equal((await row()).now.what, 'waiting for another end-to-end run', holder);
      await add({ ts: minutes(start, 4), type: 'e2e', run: `e-${holder}`, outcome: 'unavailable' });
    }
    assert.equal((await row()).now.what, 'waiting for SF-438\'s end-to-end run');

    // The run started: the end-to-end tests, with Cypress progress once a spec header came.
    await add({ ts: minutes(start, 5), type: 'e2e_started', run: 'e1', command: 'npm run e2e', ports: [], timeout_ms: 75 * 60_000 });
    assert.deepEqual(await now(), ['Factory', 'running the end-to-end tests', minutes(start, 5), 'Running the end-to-end tests', undefined]);
    assert.equal((await detail()).steps_facts.cypress_progress, undefined);
    // Through spec 3 the counts alone, on the board and the strip.
    await add({ ts: minutes(start, 6), type: 'e2e_progress', run: 'e1', n: 3, m: 81, spec: 'c.cy.ts' });
    assert.equal((await row()).cypress_progress, 'Cypress: 3 of 81 specs');
    assert.equal((await detail()).steps_facts.cypress_progress, 'Cypress: 3 of 81 specs');
    // Spec 34 of 81, 23 minutes after the start: 23 min / 33 specs × 48 specs = 33.5, so about 34
    // minutes left; the strip adds the whole minutes so far (25: the run started 25 minutes ago) and the limit.
    await add({ ts: minutes(start, 28), type: 'e2e_progress', run: 'e1', n: 34, m: 81, spec: 'forms/a.cy.ts' });
    assert.equal((await row()).cypress_progress, 'Cypress: 34 of 81 specs, about 34 min left');
    assert.equal((await detail()).steps_facts.cypress_progress, 'Cypress: 34 of 81 specs, 25 min so far, about 34 min left (limit 75 min)');
    assert.equal((await detail()).job.preparation_label, 'Running the end-to-end tests');
    // Progress that does not hold, of another run or of another iteration says nothing.
    await add({ ts: minutes(start, 29), type: 'e2e_progress', run: 'e1', n: 82, m: 81, spec: 'x' });
    await add({ ts: minutes(start, 29), type: 'e2e_progress', run: 'old', n: 80, m: 81, spec: 'x' });
    await add({ ts: minutes(start, 29), type: 'e2e_progress', run: 'e1', n: 80, m: 81, spec: 'x' }, 0);
    assert.equal((await row()).cypress_progress, 'Cypress: 34 of 81 specs, about 34 min left');

    // The run ended: progress after its end is ignored, and a rerun starts without progress, its
    // limit in seconds or milliseconds when not whole minutes, none when its start has none.
    await add({ ts: minutes(start, 29), type: 'e2e', run: 'e1', outcome: 'failed' });
    await add({ ts: minutes(start, 29), type: 'e2e_progress', run: 'e1', n: 35, m: 81, spec: 'late.cy.ts' });
    assert.deepEqual(await now(), ['MR writer', 'writing the MR text', minutes(start, 0), 'Writing the MR text', undefined]);
    assert.equal((await detail()).steps_facts.cypress_progress, undefined);
    for (const [run, limit, words] of [['e2', 90_000, ' (limit 90 s)'], ['e3', 1500, ' (limit 1500 ms)'], ['e4', undefined, '']] as const) {
      await add({ ts: minutes(start, 4), type: 'e2e_started', run, command: 'npm run e2e', ports: [], ...(limit !== undefined ? { timeout_ms: limit } : {}) });
      assert.equal((await row()).cypress_progress, undefined);
      await add({ ts: minutes(start, 8), type: 'e2e_progress', run, n: 5, m: 9, spec: 'e.cy.ts' });
      // 4 minutes for 4 specs, 5 left: 5 minutes.
      assert.equal((await row()).cypress_progress, 'Cypress: 5 of 9 specs, about 5 min left');
      assert.equal((await detail()).steps_facts.cypress_progress, `Cypress: 5 of 9 specs, 26 min so far, about 5 min left${words}`);
      await add({ ts: minutes(start, 9), type: 'e2e', run, outcome: 'passed' });
    }

    // With mr_conflict_turn set, the board's row and the job's page show the run and its progress as without it.
    await add({ ts: minutes(start, 10), type: 'e2e_started', run: 'e5', command: 'npm run e2e', ports: [] });
    await add({ ts: minutes(start, 11), type: 'e2e_progress', run: 'e5', n: 2, m: 9, spec: 'b.cy.ts' });
    for (const mr_conflict_turn of [false, true]) {
      await jobs.write({ ...preparing, mr_conflict_turn });
      const label = `mr_conflict_turn ${mr_conflict_turn}`;
      assert.deepEqual(await now(), ['Factory', 'running the end-to-end tests', minutes(start, 10), 'Running the end-to-end tests', 'Cypress: 2 of 9 specs'], label);
      const page = await detail();
      assert.deepEqual([page.job.preparation_label, page.steps_facts.cypress_progress], ['Running the end-to-end tests', 'Cypress: 2 of 9 specs'], label);
    }

    // A stale preparation: the newest state change is not this iteration's entry into preparing_mr
    // (the job.json moved on before its line, or the line is another iteration's), so the MR writer.
    await jobs.write({ ...preparing, iteration: 2 });
    assert.deepEqual(await now(), ['MR writer', 'writing the MR text', minutes(start, 0), 'Writing the MR text', undefined]);
    await jobs.write(preparing);
    await add({ ts: minutes(start, 11), state: { from: 'preparing_mr', to: 'needs_human' } });
    assert.equal((await row()).now.what, 'writing the MR text');
    // A cut last line is not the newest state change; a new entry counts from itself on.
    await add({ ts: minutes(start, 12), state: { from: 'needs_human', to: 'preparing_mr' } });
    await add({ ts: minutes(start, 13), type: 'e2e_started', run: 'e6', command: 'npm run e2e', ports: [] });
    await appendFile(jobs.eventsPath('app', 'T-1'), JSON.stringify({ ts: minutes(start, 14), iteration: 1, state: { from: 'preparing_mr', to: 'ready_for_human_review' } }));
    assert.deepEqual([(await row()).now.what, (await row()).now.ts], ['running the end-to-end tests', minutes(start, 13)]);
    assert.equal((await detail()).job.preparation_label, 'Running the end-to-end tests');

    // Another state: no label, no progress.
    await jobs.write({ ...preparing, state: 'ready_for_human_review' });
    const ready = await row();
    assert.deepEqual([ready.preparation_label, ready.cypress_progress, ready.now], [undefined, undefined, null]);
    const shown = await detail();
    assert.deepEqual([shown.job.preparation_label, shown.steps_facts.cypress_progress], [undefined, undefined]);
  });
});

test('board jobs: the preparation is read backwards past long logs and blocks; a log without the entry shows the MR writer', async () => {
  await withDashboard('dash-board-preparation-long', fakeActions(), async (dashboard, store) => {
    const { jobs } = store;
    const row = async (): Promise<Record<string, any>> =>
      (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).find((entry) => entry.ticket === 'T-1')!;
    await jobs.write({ ...store.job, state: 'preparing_mr' });
    assert.equal((await row()).now.what, 'writing the MR text');
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:06:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } });
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:07:00.000Z', iteration: 1, type: 'e2e_started', run: 'e1', command: 'npm run e2e', ports: [] });
    // Over 300 KiB of other lines after the start, a multi-byte character across a block boundary.
    const filler = JSON.stringify({ ts: '2026-11-01T10:08:00.000Z', iteration: 1, message: { type: 'user', message: { content: [{ type: 'tool_result', content: 'ж'.repeat(3000) }] } } });
    await appendFile(jobs.eventsPath('app', 'T-1'), `${filler}\n`.repeat(50));
    assert.deepEqual([(await row()).now.who, (await row()).now.what], ['Factory', 'running the end-to-end tests']);
  });
});

test('board jobs (SF-077): tool_calls counts the Implementer\'s tool uses, reading only what was added since; a replaced log is counted again', async () => {
  const path = join(temp, 'tool-calls.jsonl');
  const line = (ts: string, ...content: Array<Record<string, unknown>>) => `${JSON.stringify(said(ts, ...content))}\n`;
  const first = line('t1', tool('Read', { file_path: 'a' }), text('x'), tool('Bash', { command: 'ls' })) +
    `${JSON.stringify({ ts: 't2', iteration: 1, type: 'gate_event', reviewer: 'codex', event: { type: 'tool_use' } })}\n`;
  await writeFile(path, first);
  const counter = new ToolCallCounter();
  assert.equal(await counter.count(path), 2);
  assert.equal(counter.bytesRead, Buffer.byteLength(first));
  // Nothing new: nothing is read. A line written in two parts is counted once it is whole.
  assert.equal(await counter.count(path), 2);
  assert.equal(counter.bytesRead, Buffer.byteLength(first));
  const next = line('t3', tool('Edit', { file_path: 'b' }));
  await appendFile(path, next.slice(0, 20));
  assert.equal(await counter.count(path), 2);
  await appendFile(path, next.slice(20));
  assert.equal(await counter.count(path), 3);
  // Incremental: the bytes already read are not read again (blanking the first line in place
  // changes nothing), and the log is read once in all.
  const handle = await open(path, 'r+');
  await handle.write(' '.repeat(Buffer.byteLength(first) - 1), 0);
  await handle.close();
  await appendFile(path, line('t4', tool('Write', { file_path: 'c' })));
  assert.equal(await counter.count(path), 4);
  const total = (await open(path, 'r').then(async (file) => {
    const { size } = await file.stat();
    await file.close();
    return size;
  }));
  assert.equal(counter.bytesRead, total);
  // Concurrent counts of one log do not count twice.
  await appendFile(path, line('t5', tool('Read', { file_path: 'd' })));
  assert.deepEqual(await Promise.all([counter.count(path), counter.count(path)]), [5, 5]);
  // A restart replaces the log: it is counted from its start; a missing log has none.
  await writeFile(`${path}.new`, line('t6', tool('Read', { file_path: 'e' })));
  await rename(`${path}.new`, path);
  assert.equal(await counter.count(path), 1);
  assert.equal(await counter.count(join(temp, 'no-such-log.jsonl')), 0);
});

test('board jobs (SF-077): stop lists what a needs_human job waits on, by code; null for a job that is not stopped', async () => {
  const entry = (id: string, status: LedgerEntry['status']): LedgerEntry => ({
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: `Problem ${id}.`, expected: 'Better.', status,
    response: status === 'escalated' ? 'Which one?' : '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
  });
  const item = { path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' as const };
  await withDashboard('dash-board-stop', fakeActions(), async (dashboard, store) => {
    const stop = async (): Promise<unknown> =>
      (JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs as Array<Record<string, any>>).find((row) => row.ticket === 'T-1')!.stop;
    const halt = (code: string) => store.jobs.write({ ...store.job, state: 'needs_human', error: { code, message: `The ${code} message.` } });
    assert.equal(await stop(), null);
    // To settle: the escalated entries and the contests a reviewer disputed (not R5, undisputed).
    const disputed = { ...entry('R2', 'contested'), dispute: { reviewer: 'codex', iteration: 1, reason: 'Still wrong.' } };
    await store.jobs.writeLedger('app', 'T-1', [entry('R1', 'escalated'), disputed, entry('R3', 'open'), entry('R4', 'fixed'), entry('R5', 'contested')]);
    await halt('escalated');
    assert.deepEqual(((await stop()) as { items: LedgerEntry[] }).items.map((row) => row.id), ['R1', 'R2']);
    await halt('review_disputed');
    assert.deepEqual(((await stop()) as { items: LedgerEntry[] }).items.map((row) => row.id), ['R1', 'R2']);
    await halt('review_churn');
    assert.deepEqual(await stop(), { items: [entry('R3', 'open')], saves_lines: null });

    const suggestion = (path: string, lines: number) => ({ path, what: 'Drop it.', why: 'Not needed.', saves_lines: lines, ledger_ids: ['R4'] });
    await store.jobs.writeSimplify('app', 'T-1', 1, {
      reviewer: 'claude', summary: 'Two.', suggestions: [suggestion('a.ts', 12), suggestion('b.ts', 3)], dropped: [], cost_usd: 0.1, model: null,
      started_at: '2026-11-01T10:06:00.000Z', ended_at: '2026-11-01T10:07:00.000Z',
    });
    await halt('simplify_offered');
    assert.deepEqual(await stop(), { items: [suggestion('a.ts', 12), suggestion('b.ts', 3)], saves_lines: 15 });

    // The gate's items: of the last iteration the gate reviewed.
    await store.jobs.writeGate('app', 'T-1', 1, {
      reviewer: 'codex', verdict: 'fix', summary: 'Not quite.', items: [item], accepted_sensitive: [], tokens: { input: 1, cached_input: 0, output: 1 },
      started_at: '2026-11-01T10:06:00.000Z', ended_at: '2026-11-01T10:07:00.000Z',
    });
    for (const code of ['gate_rounds', 'gate_budget']) {
      await halt(code);
      assert.deepEqual(await stop(), { items: [item], saves_lines: null }, code);
    }
    await store.jobs.write({ ...store.job, state: 'needs_human', iteration: 2, error: { code: 'gate_budget', message: 'Used up.' } });
    assert.deepEqual(await stop(), { items: [item], saves_lines: null });
    for (const code of ['serve_restarted', 'mr_conflict', 'review_failed']) {
      await halt(code);
      assert.deepEqual(await stop(), { items: [], saves_lines: null }, code);
    }
  });
});

// ---------- The steps of a workflow without an Implementer (ADR 0006) ----------

const skill = (id: string, extra: Partial<Step> = {}): Step => ({ id, executor: 'claude', action: 'skill', skills: ['read'], findings: 'comments', ...extra });
const command = (id: string, extra: Partial<Step> = {}): Step => ({ id, executor: 'command', action: 'run', command: 'check', lock: null, ports: [], ...extra });
const off = (id: string): Step => skill(id, { optional: true, enabled: false });
const ownWorkflow = (children: Node[], transitions: Template['transitions'] = []): Template => ({
  schema_version: 1, id: 'greetings', limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false },
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, command: { kind: 'command', handler: 'command' } },
    actions: { skill: { executor: 'claude', handler: 'skill' }, run: { executor: 'command', handler: 'run' } }, commands: { check: { shell: 'true' } },
  },
  flow: { id: 'root', kind: 'sequential', children }, transitions,
});
const OWN_STEPS = ['theme', 'like_it', 'shorten', 'score', 'draw', 'record'];
const OWN_WORKFLOW = ownWorkflow([
  skill('theme'), off('disabled'), command('like_it'), skill('shorten', { when: { result: 'like_it', status: 'fail' } }), command('score'), skill('draw'),
  { id: 'quiet', kind: 'sequential', children: [off('hidden')] },
  { id: 'ending', kind: 'sequential', children: [off('silent'), skill('record', { when: { not: { result: 'draw', status: 'pass' } } })] },
], [
  { id: 'again', from: { node: 'like_it', status: 'fail' }, to: 'theme', cap: 3 },
  { id: 'skip_draw', from: { node: 'score', status: 'fail' }, to: 'ending' },
  { id: 'to_disabled', from: { node: 'theme', status: 'fail' }, to: 'disabled' },
  { id: 'to_quiet', from: { node: 'shorten', status: 'pass' }, to: 'quiet' },
  { id: 'sometimes', from: { node: 'draw', status: 'fail' }, to: 'theme', when: { result: 'like_it', status: 'pass' }, cap: 1 },
  { id: 'capped', from: { node: 'record', status: 'fail' }, to: 'draw', cap: { setting: 'SF_MAX_ITERATIONS' } },
  { id: 'echo', from: { node: 'record', status: 'pass' }, to: 'theme', cap: 2 },
]);
const OWN_TS = '2026-11-01T10:00:00.000Z';
const ownAttempt = (n: number): string => `20261101T100000000Z-${String(n).padStart(8, '0')}`;
type OwnVisit = [step: string, end: 'pass' | 'fail' | 'interrupted' | 'active'];
// The checkpoint after these visits. Its step in place has the last of them, or no attempt yet.
function ownCheckpoint(at: string, visits: OwnVisit[], digest = '', ticket = 'T-2'): WorkflowCheckpointV1 {
  const attempts: WorkflowCheckpointV1['attempts'] = {};
  const results: WorkflowCheckpointV1['results'] = {};
  visits.forEach(([stepId, end], index) => {
    const attempt = ownAttempt(index + 1);
    const ended = end === 'pass' || end === 'fail';
    attempts[attempt] = { stepId, startedAt: OWN_TS, usageKeys: [], disposition: ended ? 'completed' : end, artifacts: [] };
    if (ended) {
      results[stepId] = { stepId, attempt, status: end, findings: [] };
    }
  });
  return {
    schema_version: 1, workspace: 'app', ticket, created_at: OWN_TS, snapshot_digest: digest, position: { stepId: at, attempt: visits.at(-1)?.[0] === at ? ownAttempt(visits.length) : null }, attempts, results,
    counters: { iterations: 0, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
    decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
  };
}
const ownView = (at: string, visits: OwnVisit[], state: Job['state'] = 'running_step', code?: string, saved?: ReadonlyMap<string, ReviewResult>): OwnStepsView | undefined =>
  projectOwnSteps(OWN_WORKFLOW, ownCheckpoint(at, visits), { state, ...(code === undefined ? {} : { error: { code, message: '' } }) }, saved);
// Each step's state and visits in one line.
const ownStates = (view: OwnStepsView | undefined): string[] | undefined => view?.steps.map(({ id, state, visits }) => `${id} ${state} ${visits}`);
const LOOPED: OwnVisit[] = [['theme', 'pass'], ['like_it', 'fail'], ['theme', 'pass']];

test('own steps: the list follows the visits through a loop, a jump forward, a step back and an interruption to the end', () => {
  assert.deepEqual(ownView('like_it', [...LOOPED, ['like_it', 'active']])!.steps.map(({ id }) => id), OWN_STEPS);
  assert.deepEqual(ownStates(ownView('like_it', [...LOOPED, ['like_it', 'active']])), ['theme passed 2', 'like_it running 2', 'shorten waiting 0', 'score waiting 0', 'draw waiting 0', 'record waiting 0']);
  // The first way forward leaves the step out that its condition closed, and an edge the ones it jumps over.
  const ahead: OwnVisit[] = [...LOOPED, ['like_it', 'pass'], ['score', 'fail']];
  assert.deepEqual(ownStates(ownView('record', [...ahead, ['record', 'active']])), ['theme passed 2', 'like_it passed 2', 'shorten left_out 0', 'score failed 1', 'draw left_out 0', 'record running 1']);
  // Back at a step before them they wait again, and what has a result keeps it.
  assert.deepEqual(ownStates(ownView('theme', [...ahead, ['theme', 'active']])), ['theme running 3', 'like_it passed 2', 'shorten waiting 0', 'score failed 1', 'draw waiting 0', 'record waiting 0']);
  // An interrupted visit of the step in place is the same visit when it runs again. One that the workflow left does not count.
  assert.deepEqual(['interrupted', 'active'].map((end) => ownStates(ownView('theme', [['theme', 'interrupted'], ['theme', end as 'active']]))![0]), ['theme running 1', 'theme running 1']);
  assert.deepEqual(ownStates(ownView('like_it', [['theme', 'interrupted'], ['theme', 'pass'], ['like_it', 'active']]))!.slice(0, 2), ['theme passed 1', 'like_it running 1']);
  assert.deepEqual(ownStates(ownView('draw', [['theme', 'pass'], ['like_it', 'fail'], ['shorten', 'interrupted'], ['draw', 'active']]))![2], 'shorten left_out 0');
  // A step is in place, and its visit counts, before its attempt begins.
  assert.deepEqual(ownStates(ownView('theme', LOOPED.slice(0, 2))), ownStates(ownView('theme', [...LOOPED.slice(0, 2), ['theme', 'active']])));
  assert.equal(ownStates(ownView('theme', LOOPED.slice(0, 2)))![0], 'theme running 2');
  const over = ownView('record', [...ahead, ['record', 'pass']], 'completed')!;
  assert.deepEqual([over.current, ownStates(over)], [null, ['theme passed 2', 'like_it passed 2', 'shorten left_out 0', 'score failed 1', 'draw left_out 0', 'record passed 1']]);
  // Paused after the workflow's last decision: the last step stays in place until Resume completes the job.
  const paused = ownView('record', [...ahead, ['record', 'pass']], 'paused')!;
  assert.deepEqual([paused.current, ownStates(paused)![5]], [5, 'record running 1']);
});

test('own steps: a job without a step in place, without an enabled step or with a step of the factory has no list; a completed workflow that ran nothing left every step out', () => {
  for (const state of ['running_step', 'paused', 'needs_human'] as const) {
    assert.equal(ownView('root', [], state), undefined, state);
  }
  assert.deepEqual([ownView('root', [], 'completed')!.current, ownStates(ownView('root', [], 'completed'))], [null, OWN_STEPS.map((id) => `${id} left_out 0`)]);
  for (const state of ['running_step', 'completed'] as const) {
    assert.equal(projectOwnSteps(ownWorkflow([off('theme'), off('score')]), ownCheckpoint('root', []), { state }), undefined, state);
  }
  const mixed: Template = {
    ...OWN_WORKFLOW, bindings: { ...OWN_WORKFLOW.bindings, actions: { ...OWN_WORKFLOW.bindings.actions, implement: { executor: 'claude', handler: 'implement' } } },
    flow: { ...OWN_WORKFLOW.flow, children: [...OWN_WORKFLOW.flow.children, { id: 'implement', action: 'implement', executor: 'claude' }] },
  };
  assert.equal(projectOwnSteps(mixed, ownCheckpoint('theme', [['theme', 'active']]), { state: 'running_step' }), undefined);
});

test('own steps: the step in place at a stop is failed, asks, has its result or stays running, by the stop and by its visit', () => {
  const before: OwnVisit[] = [['theme', 'pass'], ['like_it', 'pass']];
  const cases: Array<[code: string, visits: OwnVisit[], state: string]> = [
    ['own_step_failed', [...before, ['score', 'interrupted']], 'failed'], ['own_command_failed', [...before, ['score', 'interrupted']], 'failed'],
    ['own_step_failed', [...before, ['score', 'fail']], 'failed'], ['own_command_failed', [...before, ['score', 'fail']], 'failed'],
    // The stop says that the step failed, and it has the last word.
    ['own_step_failed', [...before, ['score', 'pass']], 'failed'],
    ['own_command_unknown', [...before, ['score', 'active']], 'asks'], ['workflow_question', [...before, ['score', 'active']], 'asks'],
    ['sandbox_unavailable', [...before, ['score', 'interrupted']], 'running'], ['workflow_auth_refresh_required', before, 'running'],
    ['workflow_auth_refresh_required', [...before, ['score', 'active']], 'running'],
    ['workflow_edge_cap', [...before, ['score', 'fail']], 'failed'], ['workflow_state_invalid', [...before, ['score', 'pass']], 'passed'],
  ];
  for (const [code, visits, state] of cases) {
    assert.equal(ownStates(ownView('score', visits, 'needs_human', code))![3], `score ${state} 1`, `${code} ${visits.at(-1)![1]}`);
  }
  // Without a stop it runs, whatever its visit says, and it shows nothing of the visit before.
  const code3 = new Map([['score', { status: 'fail', findings: [], own: { exit_code: 3 } } as unknown as ReviewResult]]);
  const again: OwnVisit[] = [...before, ['score', 'fail'], ['theme', 'pass'], ['like_it', 'pass'], ['score', 'active']];
  for (const state of ['running_step', 'paused', 'waiting_limit', 'aborted'] as const) {
    assert.deepEqual(ownView('score', again, state, undefined, code3)!.steps[3], { id: 'score', kind: 'command', state: 'running', visits: 2, edges: [{ to: 'record', back: false, status: 'fail' }] }, state);
  }
  assert.equal(ownView('score', again, 'needs_human', 'sandbox_unavailable', code3)!.steps[3]!.exit_code, undefined);
  // The end of its own visit has its details, also at the stop.
  assert.equal(ownView('score', [...before, ['score', 'fail']], 'needs_human', 'own_command_failed', code3)!.steps[3]!.exit_code, 3);
});

test('own steps: a step at its used-up edge asks and is marked, also in the short form; after an answer it shows its own failure while that visit is its latest one', () => {
  const visits: OwnVisit[] = [['theme', 'pass'], ['like_it', 'fail'], ['theme', 'pass'], ['like_it', 'fail']];
  const failure = { status: 'fail', findings: [], own: { exit_code: 3 } } as unknown as ReviewResult;
  const saved = new Map([['like_it', failure]]);
  // The step after the last visit, whose cap a person has answered or not.
  const shown = (at: string, ended: OwnVisit[], state: Job['state'], answer?: 'yes' | 'no', code?: string) => {
    const checkpoint = ownCheckpoint(at, ended);
    if (answer !== undefined) {
      checkpoint.attempts[ownAttempt(visits.length)]!.cap_answer = { answer, text: 'Good enough.' };
    }
    const view = projectOwnSteps(OWN_WORKFLOW, checkpoint, { state, ...(code === undefined ? {} : { error: { code, message: '' } }) }, saved)!;
    const { edges: _edges, ...step } = view.steps[1]!;
    return { step, place: ownStepSummary(view), first: view.steps[0]!.state };
  };
  const like = { id: 'like_it', kind: 'command', visits: 2 };
  const asks = shown('like_it', visits, 'needs_human', undefined, 'workflow_edge_question');
  assert.deepEqual([asks.step, asks.place], [{ ...like, state: 'asks', capped: true }, { ...like, state: 'asks', capped: true, number: 2, total: 6 }]);
  const failed = { ...like, state: 'failed', exit_code: 3 };
  for (const answer of ['yes', 'no'] as const) {
    // The answer is saved and its route not taken yet. The job can also be paused there.
    for (const state of ['running_step', 'paused'] as const) {
      const said = shown('like_it', visits, state, answer);
      assert.deepEqual([said.step, said.place], [failed, { ...like, state: 'failed', number: 2, total: 6 }], `${answer} ${state}`);
    }
  }
  // Yes leads on and No leads back: the failure stays until the step runs again.
  assert.deepEqual(shown('score', [...visits, ['score', 'active']], 'running_step', 'yes').step, failed);
  const back = shown('theme', [...visits, ['theme', 'active']], 'running_step', 'no');
  assert.deepEqual([back.step, back.first], [failed, 'running']);
  assert.deepEqual(shown('score', [...visits, ['score', 'pass']], 'completed', 'yes').step, failed);
  // After a No on an edge to the step itself, and before that visit has an attempt, it shows the new visit.
  for (const ended of [visits, [...visits, ['like_it', 'active'] as OwnVisit]]) {
    const checkpoint = ownCheckpoint('like_it', ended);
    checkpoint.attempts[ownAttempt(visits.length)]!.cap_answer = { answer: 'no', text: '' };
    checkpoint.position.attempt = ended === visits ? null : checkpoint.position.attempt;
    const { edges: _edges, ...step } = projectOwnSteps(OWN_WORKFLOW, checkpoint, { state: 'running_step' }, saved)!.steps[1]!;
    assert.deepEqual(step, { ...like, visits: 3, state: 'running' });
  }
  // A job that is already parked at the old stop shows the failure, without the mark.
  assert.deepEqual(shown('like_it', visits, 'needs_human', undefined, 'workflow_edge_cap').step, failed);
});

test('own steps: the details of a result: an exit code, an answer, and the changes that a skill asks for', () => {
  const finding = { severity: 'major', path: null, line: null, text: 'Say hello.', source: 'theme' } as const;
  const saved = new Map([
    ['theme', { status: 'findings', findings: [finding], own: {} } as unknown as ReviewResult], ['like_it', { status: 'fail', findings: [], own: { answer: 'no' } } as unknown as ReviewResult],
    ['score', { status: 'pass', findings: [], own: { exit_code: 0 } } as unknown as ReviewResult],
  ]);
  const checkpoint = ownCheckpoint('draw', [['theme', 'fail'], ['like_it', 'fail'], ['score', 'pass'], ['draw', 'active']]);
  checkpoint.results.theme = { ...checkpoint.results.theme!, status: 'findings', findings: [finding] };
  const details = (view: OwnStepsView): unknown[] => view.steps.slice(0, 4).map(({ state, answer, exit_code: code, changes }) => [state, answer, code, changes]);
  assert.deepEqual(details(projectOwnSteps(OWN_WORKFLOW, checkpoint, { state: 'running_step' }, saved)!), [['failed', undefined, undefined, true], ['failed', 'no', undefined, undefined], ['left_out', undefined, undefined, undefined], ['passed', undefined, 0, undefined]]);
  // A judgement asks for changes too, though its comments are advice and its status is a fail.
  const judged = new Map([['theme', { status: 'fail', findings: [{ ...finding, severity: 'advice' }], own: { error: 'It asks for 1 change.', changes_requested: 1 } } as unknown as ReviewResult]]);
  const failed = new Map([['theme', { status: 'fail', findings: [], own: { error: 'It gave no answer.' } } as unknown as ReviewResult]]);
  const theme = (results: ReadonlyMap<string, ReviewResult>): unknown => details(ownView('draw', [['theme', 'fail'], ['like_it', 'pass'], ['draw', 'active']], 'running_step', undefined, results)!)[0];
  assert.deepEqual([theme(judged), theme(failed)], [['failed', undefined, undefined, true], ['failed', undefined, undefined, undefined]]);
  // From the checkpoint alone the states are the same.
  assert.deepEqual(details(projectOwnSteps(OWN_WORKFLOW, checkpoint, { state: 'running_step' })!).map((step) => (step as unknown[])[0]), ['failed', 'failed', 'left_out', 'passed']);
});

test('own steps: a condition on one pass or fail, and the edges that lead somewhere', () => {
  const settled = (settings: Record<string, number>) => projectOwnSteps(OWN_WORKFLOW, { ...ownCheckpoint('theme', []), context: { edgeCapSettings: settings } }, { state: 'running_step' })!.steps;
  assert.deepEqual(settled({ SF_MAX_ITERATIONS: 2 }).map(({ id, condition, edges }) => [id, condition, edges]), [
    ['theme', undefined, []], // to a disabled step, with an enabled one after it
    ['like_it', undefined, [{ to: 'theme', back: true, status: 'fail', cap: 3 }]],
    ['shorten', { id: 'like_it', status: 'fail' }, []], // to a group of disabled steps
    ['score', undefined, [{ to: 'record', back: false, status: 'fail' }]], // to a group whose first step is disabled
    ['draw', undefined, []], // with a condition of its own
    ['record', { id: 'draw', status: 'fail' }, [{ to: 'draw', back: true, status: 'fail', cap: 2 }]], // and one back on a pass
  ]);
  assert.deepEqual(settled({})[5]!.edges, [{ to: 'draw', back: true, status: 'fail' }]);
  const pass: Predicate = { result: 'theme', status: 'pass' };
  const conditionOf = (when: Predicate) => projectOwnSteps(ownWorkflow([skill('theme'), skill('draw', { when })]), ownCheckpoint('theme', []), { state: 'running_step' })!.steps[1]!.condition;
  assert.deepEqual([pass, { not: { result: 'theme', status: 'fail' } } as Predicate].map(conditionOf), [{ id: 'theme', status: 'pass' }, { id: 'theme', status: 'pass' }]);
  const wordless: Predicate[] = [{ not: { not: pass } }, { all: [pass] }, { any: [pass] }, { not: { all: [pass] } }, { result: 'theme', status: 'findings' }, { fact: 'code_changed', equals: true }];
  assert.deepEqual(wordless.map(conditionOf), wordless.map(() => undefined));
});

// What a visit said: a skill its summary, a command its output with an exit code, a person an answer.
type Said = Pick<OwnResultDetails, 'summary' | 'exit_code' | 'answer'>;
// A saved job of a workflow of own steps at record, its command score bound to a saved result with exit code 0.
async function savedOwnJob(name: string) {
  const { jobs, job } = await fixture(name);
  const own: Job = { ...job, ticket: 'T-2', engine: 'workflow', iteration: 0, state: 'running_step', created_at: OWN_TS };
  await jobs.write(own);
  const dir = jobs.dir(own.workspace, own.ticket);
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: OWN_WORKFLOW.id, workflow: OWN_WORKFLOW, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const checkpoint = ownCheckpoint('record', [['theme', 'pass'], ['like_it', 'pass'], ['score', 'pass'], ['draw', 'fail'], ['record', 'active']], digest);
  let sessions = 41;
  // Save what the nth visit said and bind the visit to it, as the engine does. Returns the result's file.
  const bind = async (to: WorkflowCheckpointV1, n: number, said: Said): Promise<string> => {
    sessions += 1;
    const [visit, session] = [ownAttempt(n), ownAttempt(sessions)];
    const { stepId } = to.attempts[visit]!;
    const failed = to.results[stepId]!.attempt === visit && to.results[stepId]!.status === 'fail';
    const published = await recordLaunchedResult(jobs, own, 0, session, (_scrub, attempt) => ({
      ...skillResult(0, stepId, { status: failed ? 'fail' : 'pass', reason: null, findings: [] }, { model: null, model_version: null, effort: null, seconds: 1, cost_usd: 0, tokens: null, role: 'advisory' }, attempt),
      own: { workflow_attempt: visit, started_at: OWN_TS, ended_at: OWN_TS, left_out: 0, routable: said.exit_code !== null, error: failed ? 'It failed.' : null, ...said },
    }));
    const file = join(dir, published!.path);
    Object.assign(to.attempts[visit]!, {
      own_launch: { session, iteration: 0 }, adapterAttempt: session,
      resultRef: { path: published!.path, attempt: session, iteration: 0, step: 'skill', sha256: createHash('sha256').update(await readFile(file)).digest('hex') },
    });
    return file;
  };
  const result = await bind(checkpoint, 3, { summary: 'Success', exit_code: 0 });
  const save = (next: unknown): Promise<void> => writeFile(join(dir, CHECKPOINT_FILE), typeof next === 'string' ? next : JSON.stringify(next));
  await save(checkpoint);
  const [setup, actions] = [fakeSetup(), fakeActions()];
  const row = async (ticket = own.ticket) => (await jobsPayload(jobs, setup, actions, new ToolCallCounter())).jobs.find((found) => found.ticket === ticket)!;
  const detail = (of: Job = own) => jobDetail(jobs, of, true, actions, setup);
  return { jobs, job, own, dir, digest, checkpoint, result, bind, save, row, detail };
}

test('own steps: a job\'s row has its step in place and the detail all steps with the details of their bound results; a job of another kind has neither', async () => {
  const { jobs, job, own, row, detail, result } = await savedOwnJob('own-steps-payload');
  const place = { id: 'record', kind: 'skill', state: 'running', visits: 1, number: 6, total: 6 };
  assert.deepEqual((await row()).own_step, place);
  const shown = await detail();
  assert.deepEqual([shown.job.own_step, shown.own_steps?.current], [place, 5]);
  assert.deepEqual(shown.own_steps!.steps.map(({ id, state, visits, exit_code: code }) => [id, state, visits, code]), [
    ['theme', 'passed', 1, undefined], ['like_it', 'passed', 1, undefined], ['shorten', 'left_out', 0, undefined], ['score', 'passed', 1, 0], ['draw', 'failed', 1, undefined], ['record', 'running', 1, undefined],
  ]);
  const other = await detail(job);
  assert.deepEqual([Object.hasOwn(await row(job.ticket), 'own_step'), Object.hasOwn(other, 'own_steps'), Object.hasOwn(other.job, 'own_step')], [false, false, false]);
  // The row reads them only in a state that can have a step in place; the detail also after the end.
  const at = (state: Job['state'], full = false) => readOwnSteps(jobs, { ...own, state }, full);
  for (const state of ['running_step', 'needs_human', 'paused', 'waiting_limit', 'aborted'] as const) {
    assert.equal((await at(state))?.view?.current, 5, state);
  }
  for (const state of ['starting', 'working', 'failed'] as const) {
    assert.equal(await at(state), undefined, state);
    assert.deepEqual((await at(state, true))?.own_workflow, { result: null }, state);
  }
  assert.deepEqual([(await at('completed'))?.view?.current, (await at('completed'))?.own_workflow], [null, { result: 'Success' }]);
  const completed = await detail({ ...own, state: 'completed' });
  assert.deepEqual([completed.own_steps!.current, Object.hasOwn(completed.job, 'own_step')], [null, false]);
  // A result that cannot be read takes its own details with it, and nothing else.
  for (const spoil of [() => writeFile(result, '{'), () => rm(result)]) {
    await spoil();
    assert.deepEqual((await detail()).own_steps!.steps[3], { id: 'score', kind: 'command', state: 'passed', visits: 1, edges: [{ to: 'record', back: false, status: 'fail' }] });
  }
});

test('own steps: the card of a used-up edge stays in Answer with its whole question while a coordinator is connected in a workspace that lands by itself, where an ordinary stop is the coordinator\'s', async () => {
  const { jobs, own, digest, bind, save, row } = await savedOwnJob('own-steps-capped');
  const checkpoint = ownCheckpoint('like_it', [['theme', 'pass'], ['like_it', 'fail'], ['theme', 'pass'], ['like_it', 'fail']], digest);
  await bind(checkpoint, 4, { summary: 'Too loud.', exit_code: 3 });
  await save(checkpoint);
  const question = 'The step like_it sent the work back to theme 1 time, the most this workflow allows. Is its result good enough to go on?';
  const stop = async (code: string, message: string) => {
    await jobs.write({ ...own, state: 'needs_human', updated_at: new Date().toISOString(), error: { code, message } });
    return row();
  };
  const cardOf = async (shown: Awaited<ReturnType<typeof row>>) => {
    const coordinator = { status: { text: 'Landing T-1', at: new Date().toISOString() }, questions: [], link: null, status_requested_at: null };
    const page = await loadPage(new URL('../../static/', import.meta.url), (path) => (path === 'api/jobs' ? { jobs: [shown], landings: [] } : path === 'api/coordinator' ? coordinator : undefined));
    page.location.hash = '#board';
    page.document.dispatch('DOMContentLoaded');
    await page.flush();
    const stream = page.streams.at(-1)!;
    for (const [event, data] of [['open', undefined], ['coordinator', {}], ['jobs', { jobs: [shown], landings: [] }], ['workspaces', { workspaces: [{ ...workspaceRow('app'), auto_land: true }] }], ['tickets', { tickets: [], archived: [], queue: null, chains: [], job_lands_after: [] }]] as const) {
      stream.emit(event, data);
    }
    await page.flush();
    const found = (column: 'you' | 'working') => page.$(`list-${column}`).querySelectorAll('.card').filter((card) => card.dataset.key === 'app/T-2');
    const [mine, theirs] = [found('you'), found('working')];
    const card = mine[0] ?? theirs[0]!;
    const group = page.$('list-you').querySelectorAll('.grplabel').map((node) => node.textContent);
    return { mine: mine.length, theirs: theirs.length, group, said: ['.say', '.facts'].map((part) => card.querySelector(part)?.textContent), buttons: card.querySelectorAll('.btn').map((node) => node.textContent), count: page.$('count-you').textContent };
  };
  const asked = await stop('workflow_edge_question', question);
  assert.deepEqual([asked.home_user_only, asked.own_step], [true, { id: 'like_it', kind: 'command', state: 'asks', visits: 2, capped: true, number: 2, total: 6 }]);
  const { said: [words, facts], ...card } = await cardOf(asked);
  assert.deepEqual([card, words, facts?.startsWith('step 2 of 6')], [{ mine: 1, theirs: 0, group: ['Answer1'], buttons: ['Answer'], count: '1' }, question, true]);
  const parked = await stop('workflow_edge_cap', 'Workflow edge again reached limit 1.');
  const other = await cardOf(parked);
  assert.deepEqual([other.mine, other.theirs, other.group, other.count], [0, 1, [], '0']);
});

test('own steps: an old run, a job past its first change and a checkpoint that is missing, unreadable or of another workflow leave the row and the detail as they are without steps', async () => {
  const { jobs, own, dir, checkpoint, save, row, detail } = await savedOwnJob('own-steps-absent');
  const { engine: _engine, ...old } = own;
  for (const other of [old, { ...own, iteration: 1 }]) {
    assert.equal(await readOwnSteps(jobs, other, true), undefined);
  }
  const absent = async (what: string): Promise<void> => {
    const shown = await detail();
    assert.deepEqual([Object.hasOwn(await row(), 'own_step'), Object.hasOwn(shown.job, 'own_step'), Object.hasOwn(shown, 'own_steps'), shown.job.state], [false, false, false, 'running_step'], what);
    // The verified workflow alone says that its steps are own ones, and nothing says what they said.
    assert.deepEqual([shown.job.own_workflow, (await detail({ ...own, state: 'completed' })).job.own_workflow, await readOwnSteps(jobs, { ...own, state: 'completed' })], [{ result: null }, { result: null }, { own_workflow: { result: null } }], what);
  };
  await save({ ...checkpoint, snapshot_digest: 'f'.repeat(64) });
  await absent('of another workflow');
  await save('{');
  await absent('unreadable');
  await rm(join(dir, CHECKPOINT_FILE));
  await absent('missing');
  // Without its saved workflow, nothing marks the job.
  await rm(join(dir, SNAPSHOT_FILE));
  await jobs.write({ ...own, state: 'completed' });
  assert.deepEqual([Object.hasOwn((await detail({ ...own, state: 'completed' })).job, 'own_workflow'), Object.hasOwn(await row(), 'own_workflow')], [false, false]);
});

test('own workflow: a completed job carries the last words of its steps in the row and the detail, from the bound results in the order of the visits', async () => {
  const { jobs, own, digest, bind, save, row, detail } = await savedOwnJob('own-workflow-result');
  const completed: Job = { ...own, state: 'completed', completion_note: 'Nothing to change.' };
  await jobs.write(completed);
  const output = ['one', 'two', 'three', '', 'five', 'six  ', '', ' '].join('\n');
  const long = `First line.\n\n${'A greeting. '.repeat(160)}`;
  // Each visit with what it said, or without a saved result.
  const cases: Array<[what: string, visits: Array<[...OwnVisit, Said?]>, result: string | null]> = [
    ['a skill last, with its whole summary', [['theme', 'pass', { summary: 'A theme.' }], ['score', 'pass', { summary: output, exit_code: 0 }], ['record', 'pass', { summary: long }]], long],
    ['a command last, with its last lines', [['theme', 'pass', { summary: 'A theme.' }], ['score', 'pass', { summary: output, exit_code: 0 }]], 'three\n\nfive\nsix  '],
    ['a short output', [['score', 'pass', { summary: 'done\n', exit_code: 0 }]], 'done'],
    ['a failed command that an edge leads on from', [['theme', 'pass', { summary: 'A theme.' }], ['score', 'fail', { summary: output, exit_code: 3 }], ['record', 'pass', { summary: ' \n' }]], 'three\n\nfive\nsix  '],
    ['a later answer', [['theme', 'pass', { summary: 'A theme.' }], ['record', 'pass', { summary: 'Take the second one.', answer: 'yes' }]], 'A theme.'],
    ['a later No', [['theme', 'pass', { summary: 'A theme.' }], ['like_it', 'fail', { summary: 'Another one.', answer: 'no' }]], 'A theme.'],
    ['a step that ran again and said nothing', [['draw', 'pass', { summary: 'The first drawing.' }], ['theme', 'pass', { summary: 'A theme.' }], ['draw', 'pass', { summary: '' }]], 'A theme.'],
    ['a step that ran again', [['draw', 'pass', { summary: 'The first drawing.' }], ['theme', 'pass', { summary: 'A theme.' }], ['draw', 'pass', { summary: 'The second drawing.' }]], 'The second drawing.'],
    ['a missing bound result', [['theme', 'pass', { summary: 'A theme.' }], ['record', 'pass']], 'A theme.'],
    // Nothing follows such an end, so the visit has no bound answer.
    ['a command that ended without an exit code', [['theme', 'pass', { summary: 'A theme.' }], ['score', 'fail', { summary: output, exit_code: null }]], 'A theme.'],
    ['blank texts alone', [['theme', 'pass', { summary: ' \n\t' }], ['score', 'pass', { summary: '\n\n', exit_code: 0 }]], null],
    ['no visit', [], null],
  ];
  for (const [what, visits, result] of cases) {
    const checkpoint = ownCheckpoint(visits.at(-1)?.[0] ?? 'root', visits.map(([step, end]): OwnVisit => [step, end]), digest);
    for (const [index, [, , said]] of visits.entries()) {
      if (said !== undefined) {
        await bind(checkpoint, index + 1, said);
      }
    }
    await save(checkpoint);
    const shown = await detail(completed);
    assert.deepEqual([shown.job.own_workflow, (await row()).own_workflow], [{ result }, { result }], what);
    assert.equal(shown.job.completion_note, 'Nothing to change.');
  }
  // Another text under the bound name is not the result of the visit.
  const checkpoint = ownCheckpoint('record', [['theme', 'pass'], ['record', 'pass']], digest);
  await bind(checkpoint, 1, { summary: 'A theme.' });
  const changed = await bind(checkpoint, 2, { summary: 'Recorded.' });
  await save(checkpoint);
  await writeFile(changed, (await readFile(changed, 'utf8')).replace('Recorded.', 'Forged.'));
  assert.deepEqual([(await detail(completed)).job.own_workflow, (await row()).own_workflow], [{ result: 'A theme.' }, { result: 'A theme.' }]);
  // The words of a command are known by its exit code, also by a missing one.
  const said = (own: Said): ReviewResult => ({ own }) as unknown as ReviewResult;
  assert.equal(lastWords(new Map([['theme', said({ summary: 'A theme.' })], ['score', said({ summary: output, exit_code: null })]])), 'three\n\nfive\nsix  ');
});

test('own workflow: before the end the detail has the mark without a result and the row has none; a workflow with an Implementer has none at iteration 0', async () => {
  const { jobs, own, dir, row, detail } = await savedOwnJob('own-workflow-mark');
  const states: Array<Partial<Job>> = [{ state: 'starting' }, { state: 'running_step' }, { state: 'paused' }, { state: 'waiting_limit' }, { state: 'needs_human', error: { code: 'own_step_failed', message: 'It failed.' } }, { state: 'aborted' }];
  for (const at of states) {
    await jobs.write({ ...own, ...at });
    assert.deepEqual([(await detail({ ...own, ...at })).job.own_workflow, Object.hasOwn(await row(), 'own_workflow')], [{ result: null }, false], at.state);
  }
  // The own step of such a workflow stands right after its Implementer.
  const plain = ownWorkflow([{ id: 'implement', action: 'implement', executor: 'claude' }, skill('theme')]);
  const mixed: Template = { ...plain, bindings: { ...plain.bindings, actions: { ...plain.bindings.actions, implement: { executor: 'claude', handler: 'implement' } } } };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: mixed.id, workflow: mixed, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await rm(join(dir, SNAPSHOT_FILE));
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(ownCheckpoint('theme', [['implement', 'pass'], ['theme', 'active']], digest)));
  assert.equal((await readVerifiedSnapshot(dir, 'workflow'))?.digest, digest);
  for (const state of ['running_step', 'completed'] as const) {
    await jobs.write({ ...own, state });
    const shown = await detail({ ...own, state });
    assert.deepEqual([Object.hasOwn(shown.job, 'own_workflow'), Object.hasOwn(shown, 'own_steps'), Object.hasOwn(await row(), 'own_workflow'), Object.hasOwn(await row(), 'own_step')], [false, false, false, false], state);
  }
});

test('own workflow: the detail alone names the latest saved visit of each step in the order of the visits, with a mark on those with words; the row and the short read have neither', async () => {
  const { jobs, own, digest, bind, save, row, detail } = await savedOwnJob('own-workflow-visits');
  const completed: Job = { ...own, state: 'completed' };
  await jobs.write(completed);
  // draw ran twice, record said nothing, and a person's answer came last.
  const visits: Array<[...OwnVisit, Said?]> = [
    ['theme', 'pass', { summary: 'A theme.' }], ['draw', 'pass', { summary: 'The first drawing.' }], ['score', 'fail', { summary: 'one\n', exit_code: 3 }],
    ['draw', 'pass', { summary: 'The second drawing.' }], ['record', 'pass', { summary: ' ' }], ['shorten', 'pass'], ['like_it', 'pass', { summary: 'Take it.', answer: 'yes' }],
  ];
  const checkpoint = ownCheckpoint('like_it', visits.map(([step, end]): OwnVisit => [step, end]), digest);
  for (const [index, [, , said]] of visits.entries()) {
    if (said !== undefined) {
      await bind(checkpoint, index + 1, said);
    }
  }
  await save(checkpoint);
  const shown = await detail(completed);
  const session = (n: number): string => checkpoint.attempts[ownAttempt(n)]!.adapterAttempt!;
  assert.deepEqual([shown.own_steps!.alone, shown.own_steps!.current, shown.own_steps!.steps.length], [true, null, 6]);
  assert.deepEqual(shown.own_steps!.visits, [
    { step: 'theme', iteration: 0, attempt: session(1), said: true }, { step: 'score', iteration: 0, attempt: session(3), said: true }, { step: 'draw', iteration: 0, attempt: session(4), said: true },
    { step: 'record', iteration: 0, attempt: session(5), said: false }, { step: 'like_it', iteration: 0, attempt: session(7), said: false },
  ]);
  assert.deepEqual(shown.job.own_workflow, { result: 'The second drawing.' });
  // The same detail has the saved result of each of them.
  const results = shown.review_results as Array<{ step_id?: string; attempt: string }>;
  assert.deepEqual(shown.own_steps!.visits!.filter(({ step, attempt }) => !results.some((result) => result.step_id === step && result.attempt === attempt)), []);
  const short = (await readOwnSteps(jobs, completed))!.view!;
  assert.deepEqual([Object.hasOwn(short, 'alone'), Object.hasOwn(short, 'visits'), Object.hasOwn(await row(), 'own_steps')], [false, false, false]);
});

test('own workflow: a verified workflow without an Implementer has its mark also where no list can be shown; readers before Implement and a checkpoint that is missing or of another workflow have none', async () => {
  const { jobs, own, dir, digest, save, row, detail } = await savedOwnJob('own-workflow-alone');
  const nothing = { steps: [], current: null, alone: true, visits: [] };
  const snapshot = async (workflow: Template): Promise<string> => {
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
    const saved = workflowSnapshotDigest(payload);
    await rm(join(dir, SNAPSHOT_FILE));
    await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest: saved, payload })));
    return saved;
  };
  // At the root, before the first step.
  await save(ownCheckpoint('root', [], digest));
  for (const at of [{ state: 'running_step' }, { state: 'paused' }, { state: 'needs_human', error: { code: 'sandbox_unavailable', message: 'x' } }] as Array<Partial<Job>>) {
    const job = { ...own, ...at };
    await jobs.write(job);
    const shown = await detail(job);
    assert.deepEqual([shown.own_steps, shown.job.own_workflow, Object.hasOwn(shown.job, 'own_step'), Object.hasOwn(await row(), 'own_step')], [nothing, { result: null }, false, false], at.state);
    assert.deepEqual(await readOwnSteps(jobs, job), { own_workflow: { result: null } }, at.state);
  }
  // Every step is off.
  const empty = await snapshot(ownWorkflow([off('theme'), off('score')]));
  await save(ownCheckpoint('root', [], empty));
  for (const state of ['running_step', 'completed'] as const) {
    assert.deepEqual((await detail({ ...own, state })).own_steps, nothing, state);
  }
  await save(ownCheckpoint('root', [], digest));
  assert.equal(Object.hasOwn(await detail(own), 'own_steps'), false);
  await rm(join(dir, CHECKPOINT_FILE));
  assert.deepEqual([Object.hasOwn(await detail(own), 'own_steps'), (await detail(own)).job.own_workflow], [false, { result: null }]);
  // A reader before Implement has the job: its list and its mark are what they are without an own workflow.
  const plain = ownWorkflow([skill('theme'), { id: 'implement', action: 'implement', executor: 'claude' }]);
  const before = await snapshot({ ...plain, bindings: { ...plain.bindings, actions: { ...plain.bindings.actions, implement: { executor: 'claude', handler: 'implement' } } } });
  await save(ownCheckpoint('theme', [['theme', 'active']], before));
  const read = await detail(own);
  assert.deepEqual([read.job.own_workflow, read.own_steps], [{ result: null }, { steps: [{ id: 'theme', kind: 'skill', state: 'running', visits: 1, edges: [] }], current: 0 }]);
});

test('own steps: the follower tells the pages of the next step after a write of the checkpoint alone, once, and of nothing when the list is the same', async () => {
  const { jobs, own, digest, checkpoint, save, row } = await savedOwnJob('own-steps-follower');
  const [news, listened]: [string[], string[]] = [[], []];
  const follower = followJobs(jobs, ({ ticket }) => listened.push(ticket), 30, { watch: false, onCheckpoint: (_workspace, ticket) => news.push(ticket) });
  try {
    await delay(300);
    await save(checkpoint);
    await delay(300);
    assert.deepEqual(news, []);
    await save(ownCheckpoint('theme', [['theme', 'pass'], ['record', 'fail'], ['theme', 'active']], digest));
    for (let scan = 0; scan < 100 && news.length === 0; scan += 1) {
      await delay(50);
    }
    await delay(150);
    assert.deepEqual([news, listened], [[own.ticket], []]);
    assert.deepEqual((await row()).own_step, { id: 'theme', kind: 'skill', state: 'running', visits: 2, number: 1, total: 6 });
  } finally {
    follower.close();
  }
});
