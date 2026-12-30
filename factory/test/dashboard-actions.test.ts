// The Dashboard's actions (approve, abort, say, review, archive, the start of a ticket, and the run
// queue's changes of SF-071): the HTTP contract in process against
// startDashboard with a fake DashboardActions (methods per route, token, Origin, content type,
// body bounds, strict JSON, error mapping, a pending and a disconnected approve), then end to
// end through `sf serve`, where the same POSTs reach the real Execution and the fake Implementer.
// The job and queue routes are those of POST_ROUTES (SF-139, src/dashboard-routes.ts): the tests
// iterate over the table, each route with a body it takes and the call it makes.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { mock, test } from 'node:test';
import { socketCommand } from '../src/commands.js';
import { DASHBOARD_SCRIPTS, MAX_ACTION_BODY_BYTES, startDashboard } from '../src/dashboard.js';
import { CONFIRM_ACTIONS, MAX_MR_BODY_BYTES, openWhileUpdating, POST_ROUTES, type PostRoute, type RouteName } from '../src/dashboard-routes.js';
import { FactoryError } from '../src/errors.js';
import { checkDecisionAuthority } from '../src/execution/workflow-confirmation.js';
import { JobStore } from '../src/jobs.js';
import type { DashboardQueue } from '../src/dashboard.js';
import { factoryPrompt } from '../src/prompts.js';
import type { QueueView } from '../src/queue.js';
import { act, CSP, fakeActions, fakeSetup, fetchRaw, openStream, type Reply, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { seconds, withPassedTests } from './support/handoff.js';
import { call, fakeLog, git, newEnv, newRepo, putTask, script, serve, stop, turnsStarted, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: JSON.parse(reply.body).error.code });

const result = (reply: Reply): Record<string, any> => {
  assert.equal(reply.status, 200, reply.body);
  const data = JSON.parse(reply.body);
  assert.equal(data.ok, true);
  return data.result;
};

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Each route of POST_ROUTES (SF-139) as the dashboard answered it before the table: a body it
// takes, the one fake call it makes (fakeActions' or fakeQueue's), what the pages get again, the
// socket command it mirrors and whether it needs the ticket on the remote port.
const ROUTES: Record<RouteName, { body: unknown; call: unknown[]; refresh?: PostRoute['refresh']; command?: string; confirm?: true }> = {
  // The push carries the run and the full commit the page showed (a workflow job pushes only with them).
  approve: { body: { as_is: true, run: '2026-11-01T10:00:00.000Z', commit: 'a'.repeat(40) }, call: ['approve', 'app', 'T-1', { run: '2026-11-01T10:00:00.000Z', commit: 'a'.repeat(40) }], command: 'approve', confirm: true },
  abort: { body: { discard: true }, call: ['abort', 'app', 'T-1', true], command: 'abort' },
  say: { body: { message: 'hi' }, call: ['say', 'app', 'T-1', 'hi'], command: 'say' },
  // SF-309-3: the last review's comments, on the dashboard only.
  'last-review-send': { body: { iteration: 3, ids: ['C1', 'C3'], shown_ids: ['C1', 'C2', 'C3'] }, call: ['sendLastReview', 'app', 'T-1', 3, ['C1', 'C3'], ['C1', 'C2', 'C3']], refresh: 'job' },
  'last-review-dismiss': { body: { iteration: 2, ids: ['C2'] }, call: ['dismissLastReview', 'app', 'T-1', 2, ['C2']], refresh: 'job' },
  // A decision batch's answer, with the dashboard's own batch authority.
  decide: { body: { batch_id: 'a'.repeat(64), answer: 'yes' }, call: ['confirmDecisionBatch', 'app', 'T-1', 'a'.repeat(64), 'yes', { kind: 'dashboard_batch' }], refresh: 'job', command: 'decide' },
  review: { body: {}, call: ['retryReview', 'app', 'T-1'], command: 'review' },
  retry: { body: {}, call: ['retryMr', 'app', 'T-1'], command: 'retry', confirm: true },
  answer: { body: { answer: 'no', text: 'It fell.', at: '2026-11-01T10:00:00.000Z' }, call: ['answerStep', 'app', 'T-1', 'no', 'It fell.', '2026-11-01T10:00:00.000Z'], command: 'answer' },
  accept: { body: {}, call: ['acceptGate', 'app', 'T-1'], command: 'accept' },
  settle: { body: { id: 'R1', decision: 'fix', note: 'n' }, call: ['settle', 'app', 'T-1', 'R1', 'fix', 'n'], command: 'settle' },
  archive: { body: {}, call: ['archiveFinished', 'app', 'T-1'], refresh: 'jobs' },
  'mr-create': { body: { run: '2026-11-01T10:00:00.000Z', commit: 'b'.repeat(64) }, call: ['createMergeRequest', 'app', 'T-1', { run: '2026-11-01T10:00:00.000Z', commit: 'b'.repeat(64) }], command: 'mr-create', confirm: true },
  'mr-merge': { body: {}, call: ['mergeMergeRequest', 'app', 'T-1'], command: 'mr-merge', confirm: true },
  'mr-status': { body: {}, call: ['mergeRequestStatus', 'app', 'T-1'], refresh: 'job', command: 'mr-status' },
  pause: { body: {}, call: ['pause', 'app', 'T-1'], command: 'pause' },
  resume: { body: { message: 'go' }, call: ['resumePaused', 'app', 'T-1', 'go'], command: 'resume' },
  restart: { body: { keep_files: true }, call: ['restart', 'app', 'T-1', true], refresh: 'jobs', command: 'restart' },
  handover: { body: {}, call: ['handover', 'app', 'T-1'], command: 'handover' },
  takeback: { body: {}, call: ['takeback', 'app', 'T-1'], command: 'takeback' },
  'handed-done': { body: {}, call: ['handedDone', 'app', 'T-1'], command: 'handed-done' },
  'merged-archive': { body: {}, call: ['markMerged', 'app', 'T-1'], refresh: 'jobs', command: 'handed-done' },
  'mr-save': { body: { title: 't', body: 'b', branch: 'T-1-x' }, call: ['saveMr', 'app', 'T-1', { title: 't', body: 'b', branch: 'T-1-x' }], refresh: 'job' },
  'mr-reset': { body: {}, call: ['resetMr', 'app', 'T-1'], refresh: 'job' },
  // SF-397: Confirm screenshots, by the SHA-256 of the current visual result; it lets the automatic landing merge.
  'screenshots-confirm': { body: { sha256: 'c'.repeat(64) }, call: ['confirmScreenshots', 'app', 'T-1', 'c'.repeat(64), 'dashboard'], refresh: 'job', command: 'screenshots-confirm', confirm: true },
  'queue-add': { body: { workspace: 'app', ticket: 'T-5', at: 2, first: true }, call: ['add', 'app', 'T-5', 2, true], refresh: 'setup', command: 'queue-add' },
  'queue-remove': { body: { workspace: 'app', ticket: 'T-5' }, call: ['remove', 'app', 'T-5'], refresh: 'setup', command: 'queue-remove' },
  'queue-move': { body: { workspace: 'app', ticket: 'T-5', to: 1 }, call: ['move', 'app', 'T-5', 1], refresh: 'setup', command: 'queue-move' },
  'queue-limit': { body: { max_running: 4 }, call: ['limit', 4], refresh: 'setup', command: 'queue-limit' },
  'queue-hold': { body: { reason: 'r' }, call: ['hold', 'r'], refresh: 'setup', command: 'queue-hold' },
  'queue-release': { body: {}, call: ['release'], refresh: 'setup', command: 'queue-release' },
  'queue-rule': { body: { rule: 'hold' }, call: ['rule', 'hold'], refresh: 'setup', command: 'queue-on-limit' },
  'queue-force': { body: { workspace: 'app', ticket: 'T-5' }, call: ['force', 'app', 'T-5'], refresh: 'setup', command: 'queue-force' },
};
const ROUTE_NAMES = Object.keys(POST_ROUTES) as RouteName[];
const JOB_ROUTES = ROUTE_NAMES.filter((name) => POST_ROUTES[name].kind === 'job');
// A route's path: api/jobs/app/T-1/<name> or api/queue/<action>.
const routePath = (name: RouteName): string => (POST_ROUTES[name].kind === 'job' ? `api/jobs/app/T-1/${name}` : `api/queue/${name.slice('queue-'.length)}`);

test('POST_ROUTES (SF-139): every route as before: its kind, what the pages get again, its body bound, its socket command (an entry of commands.ts), the update gate (pause and mr-status open) and the confirm routes', () => {
  assert.deepEqual(ROUTE_NAMES, Object.keys(ROUTES));
  assert.deepEqual(JOB_ROUTES, [
    'approve', 'abort', 'say', 'last-review-send', 'last-review-dismiss', 'decide', 'review', 'retry', 'answer', 'accept', 'settle', 'archive', 'mr-create', 'mr-merge', 'mr-status', 'pause', 'resume', 'restart', 'handover', 'takeback', 'handed-done',
    'merged-archive', 'mr-save', 'mr-reset', 'screenshots-confirm',
  ]);
  for (const name of ROUTE_NAMES) {
    const route = POST_ROUTES[name];
    const expected = ROUTES[name];
    assert.equal(route.kind, name.startsWith('queue-') ? 'queue' : 'job', name);
    assert.deepEqual([route.refresh, route.command, route.confirm], [expected.refresh, expected.command, expected.confirm], name);
    assert.equal(route.bodyLimit, name === 'mr-save' || name === 'mr-reset' ? MAX_MR_BODY_BYTES : undefined, name);
    if (route.command !== undefined) {
      assert.notEqual(socketCommand(route.command), undefined, `${name}: ${route.command}`);
    }
  }
  assert.deepEqual(ROUTE_NAMES.filter((name) => openWhileUpdating(POST_ROUTES[name])), ['mr-status', 'pause']);
  // The confirm routes (SF-443): only those that can write to the Git host, and Confirm screenshots, which lets the automatic landing merge (SF-397).
  assert.deepEqual(CONFIRM_ACTIONS, ['approve', 'retry', 'mr-create', 'mr-merge', 'screenshots-confirm']);
});

test('dashboard actions (SF-139): every route of POST_ROUTES answers as before: POST only, its body strictly, its one call with the arguments, the result passed through', async () => {
  const fake = fakeActions();
  const queue = fakeQueue({
    max_running: 2, running: 0, held: false, hold_reason: null, on_limit: 'resume-then-queue', limit_hold: null, errors: [], entries: [], next: null,
  });
  await withDashboard('dash-act-table', fake, async (dashboard) => {
    const base = dashboard.url;
    for (const name of ROUTE_NAMES) {
      const path = routePath(name);
      for (const method of ['GET', 'PUT']) {
        const reply = await act(base, path, {}, { method });
        assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], `${method} ${name}`);
      }
      const bad = await act(base, path, { ...(ROUTES[name].body as object), extra: 1 });
      assert.deepEqual(error(bad), { status: 400, code: 'invalid_body' }, name);
      assert.equal(JSON.parse(bad.body).error.message, `${name} expects ${POST_ROUTES[name].shape}; no other keys, no null.`);
      assert.deepEqual([fake.calls, queue.calls], [[], []], name);
      fake.answer = { from: name };
      queue.answer = { from: name };
      assert.deepEqual(result(await act(base, path, ROUTES[name].body)), { from: name }, name);
      assert.deepEqual(POST_ROUTES[name].kind === 'job' ? [fake.calls, queue.calls] : [queue.calls, fake.calls], [[ROUTES[name].call], []], name);
      fake.calls.length = 0;
      queue.calls.length = 0;
    }
  }, undefined, { queue });
});

test('dashboard actions (SF-309-3): last-review-send and last-review-dismiss refuse a body of another shape (iteration a whole number from 1, ids at most 30 strings) without a call; no ids reaches the action, which refuses it', async () => {
  const fake = fakeActions();
  await withDashboard('dash-act-last-review', fake, async (dashboard) => {
    const base = dashboard.url;
    const bad = [
      {}, { iteration: 1 }, { ids: ['C1'] }, { iteration: 0, ids: ['C1'] }, { iteration: 1.5, ids: ['C1'] }, { iteration: '1', ids: ['C1'] },
      { iteration: 1, ids: 'C1' }, { iteration: 1, ids: [1] }, { iteration: 1, ids: [null] }, { iteration: null, ids: [] },
      { iteration: 1, ids: Array.from({ length: 31 }, (_, index) => `C${index + 1}`) },
    ];
    for (const name of ['last-review-send', 'last-review-dismiss'] as const) {
      // Send names every comment the page showed (shown_ids, required); Dismiss takes no such key.
      const send = name === 'last-review-send';
      const shaped = (body: object): object => (send ? { shown_ids: ['C1'], ...body } : body);
      const wrong = send
        ? [{ iteration: 1, ids: ['C1'] }, { iteration: 1, ids: ['C1'], shown_ids: 'C1' }, { iteration: 1, ids: ['C1'], shown_ids: [1] }, { iteration: 1, ids: ['C1'], shown_ids: null },
          { iteration: 1, ids: ['C1'], shown_ids: Array.from({ length: 31 }, (_, index) => `C${index + 1}`) }]
        : [{ iteration: 1, ids: ['C1'], shown_ids: ['C1'] }];
      for (const body of [...bad.map(shaped), ...wrong]) {
        const reply = await act(base, `api/jobs/app/T-1/${name}`, body);
        assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, `${name} ${JSON.stringify(body)}`);
        assert.equal(JSON.parse(reply.body).error.message, `${name} expects {"iteration": number, "ids": string[]${send ? ', "shown_ids": string[]' : ''}}; no other keys, no null.`);
      }
      // No ids is a body of the shape: the Execution refuses it (invalid_content); a stale set of
      // shown comments is its review_changed (409).
      fake.answer = new FactoryError('invalid_content', 'Choose at least one comment.');
      assert.deepEqual(error(await act(base, `api/jobs/app/T-1/${name}`, shaped({ iteration: 1, ids: [] }))), { status: 400, code: 'invalid_content' }, name);
    }
    fake.answer = new FactoryError('review_changed', 'The last review of app/T-1 at iteration 1 shows other comments than the page did: reload the page.');
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/last-review-send', { iteration: 1, ids: ['C1'], shown_ids: ['C1'] })), { status: 409, code: 'review_changed' });
    assert.deepEqual(fake.calls, [['sendLastReview', 'app', 'T-1', 1, [], ['C1']], ['dismissLastReview', 'app', 'T-1', 1, []], ['sendLastReview', 'app', 'T-1', 1, ['C1'], ['C1']]]);
  });
});

test('dashboard decide: a strict {batch_id, answer} (64 lowercase hex, literal yes or no), the dashboard\'s own batch authority (never the local CLI\'s), closed while sf update works, a retired selector 409 even for a job that is gone', async () => {
  const fake = fakeActions({ batch_id: 'a'.repeat(64), answer: 'no', answered_at: '2026-12-15T10:00:00.000Z' });
  await withDashboard('dash-act-decide', fake, async (dashboard) => {
    const base = dashboard.url;
    const id = 'a'.repeat(64);
    for (const body of [{}, { batch_id: id }, { answer: 'yes' }, { batch_id: id.toUpperCase(), answer: 'yes' }, { batch_id: id.slice(1), answer: 'yes' }, { batch_id: `${id}0`, answer: 'yes' },
      { batch_id: id, answer: 'Yes' }, { batch_id: id, answer: 'y' }, { batch_id: id, answer: true }, { batch_id: null, answer: 'no' }, { batch_id: id, answer: 'no', selector: 'x' }]) {
      const reply = await act(base, 'api/jobs/app/T-1/decide', body);
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
      assert.equal(JSON.parse(reply.body).error.message, 'decide expects {"batch_id": string, "answer": "yes" | "no"}; no other keys, no null.');
    }
    const calls = fake.calls as unknown[][];
    assert.equal(calls.length, 0);
    assert.deepEqual(result(await act(base, 'api/jobs/app/T-1/decide', { batch_id: id, answer: 'no' })), { batch_id: id, answer: 'no', answered_at: '2026-12-15T10:00:00.000Z' });
    // The authority it carried is the dashboard's batch kind: enough for a batch, never for an individual resolution.
    const authority = calls[0]![5];
    checkDecisionAuthority(authority, ['local_cli', 'dashboard_batch']);
    assert.throws(() => checkDecisionAuthority(authority, ['local_cli']), (failure: unknown) => failure instanceof FactoryError && failure.code === 'decision_authority_required');
    assert.throws(() => checkDecisionAuthority({ kind: 'dashboard_batch' }, ['dashboard_batch']), (failure: unknown) => failure instanceof FactoryError && failure.code === 'decision_authority_required');
    // A selector the job's run no longer holds (a Reset's job is gone: no existence 404 first).
    fake.answer = new FactoryError('decision_batch_stale', 'The proposals changed since they were shown: show them again and answer anew.');
    assert.deepEqual(error(await act(base, 'api/jobs/app/GONE-1/decide', { batch_id: id, answer: 'yes' })), { status: 409, code: 'decision_batch_stale' });
    assert.deepEqual(calls.at(-1)?.slice(0, 5), ['confirmDecisionBatch', 'app', 'GONE-1', id, 'yes']);
    // Closed while sf update drains or builds (its command, sf decide, is no read).
    assert.equal(openWhileUpdating(POST_ROUTES.decide), false);
  });
});

test('dashboard actions (SF-139): a name not in POST_ROUTES is no action: a GET is an empty 404, a POST 405 (Allow: GET) as before, nothing is dispatched', async () => {
  const fake = fakeActions();
  const queue = fakeQueue({
    max_running: 2, running: 0, held: false, hold_reason: null, on_limit: 'resume-then-queue', limit_hold: null, errors: [], entries: [], next: null,
  });
  await withDashboard('dash-act-unknown', fake, async (dashboard) => {
    const base = dashboard.url;
    const paths = [
      ...['other', 'start', 'reset', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'queue-add', 'queue-on-limit', 'Approve'].map((name) => `api/jobs/app/T-1/${name}`),
      ...['clear', 'list', 'on-limit', 'approve', 'constructor', '__proto__', 'queue-add'].map((name) => `api/queue/${name}`),
    ];
    for (const path of paths) {
      assert.deepEqual([(await fetchRaw(new URL(path, base))).status], [404], `GET ${path}`);
      const posted = await act(base, path, {});
      assert.deepEqual([posted.status, posted.headers.allow, posted.body], [405, 'GET', ''], `POST ${path}`);
    }
    assert.deepEqual([fake.calls, queue.calls], [[], []]);
  }, undefined, { queue });
});

test('dashboard actions: POST only on the action routes, GET only elsewhere, 404 for bad names and jobs; nothing is dispatched', async () => {
  const fake = fakeActions();
  await withDashboard('dash-act-routes', fake, async (dashboard) => {
    const base = dashboard.url;
    for (const action of JOB_ROUTES) {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
        const reply = await act(base, `api/jobs/app/T-1/${action}`, {}, { method });
        assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], `${method} ${action}`);
        assert.equal(reply.headers['content-security-policy'], CSP);
      }
    }
    for (const path of ['', ...DASHBOARD_SCRIPTS, 'api/jobs', 'api/jobs/app/T-1', 'api/jobs/app/T-1/mr', 'api/jobs/app/T-1/iterations/1/report', 'api/stream', 'api/jobs/app/T-1/approve/x', 'api/jobs/app/T-1/other']) {
      const reply = await act(base, path, {});
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'GET', ''], path);
    }
    for (const path of ['api/jobs/App/T-1/approve', 'api/jobs/-app/T-1/say', 'api/jobs/app/.T-1/approve', 'api/jobs/app/T-9/approve', 'api/jobs/app/T-1%2Fx/approve']) {
      const reply = await act(base, path, { message: 'x' });
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    assert.deepEqual(fake.calls, []);
    // The query string is ignored; the path names the job.
    assert.equal((await act(base, 'api/jobs/app/T-1/say?x=1&job=app/T-9', { message: 'x' })).status, 200);
    assert.deepEqual(fake.calls, [['say', 'app', 'T-1', 'x']]);
    fake.calls.length = 0;
    const token = base.pathname.split('/')[2]!;
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    const origin = `http://127.0.0.1:${base.port}`;
    for (const path of [`/d/${wrong}/api/jobs/app/T-1/approve`, `/d/${token}api/jobs/app/T-1/approve`, `/x/${token}/api/jobs/app/T-1/approve`]) {
      const reply = await fetchRaw(`${origin}${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    assert.deepEqual(fake.calls, []);
  });
});

test('dashboard actions: the exact Origin, application/json, a bounded UTF-8 JSON body of the right shape; nothing else is dispatched', async () => {
  const fake = fakeActions();
  await withDashboard('dash-act-input', fake, async (dashboard) => {
    const base = dashboard.url;
    const port = Number(base.port);
    const path = 'api/jobs/app/T-1/say';
    const body = { message: 'hi' };
    const headers = (origin: string | undefined, type: string | undefined): Record<string, string> =>
      ({ ...(origin !== undefined ? { origin } : {}), ...(type !== undefined ? { 'content-type': type } : {}) });
    const raw = (options: Parameters<typeof fetchRaw>[1]): Promise<Reply> => fetchRaw(new URL(path, base), { method: 'POST', body: JSON.stringify(body), ...options });

    // Origin: the page's exact origin, port included.
    for (const origin of [undefined, '', `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`, 'http://127.0.0.1', `http://[::1]:${port}`, `https://127.0.0.1:${port}`, `http://127.0.0.1:${port}/`, `HTTP://127.0.0.1:${port}`]) {
      const reply = await raw({ headers: headers(origin, 'application/json') });
      assert.deepEqual(error(reply), { status: 403, code: 'invalid_origin' }, String(origin));
      assert.equal(reply.headers['cache-control'], 'no-store');
    }
    // "null" and foreign origins fall to the SDK's validator first; the answer is a 403 either way.
    assert.equal((await raw({ headers: headers('null', 'application/json') })).status, 403);
    assert.equal((await raw({ headers: headers('http://attacker.example', 'application/json') })).status, 403);
    assert.equal((await raw({ headers: headers('http://127.0.0.1:8787', 'application/json') })).status, 403);
    assert.equal((await raw({ host: `localhost:${port}`, headers: headers(`http://localhost:${port}`, 'application/json') })).status, 403);

    // Content type.
    const origin = `http://127.0.0.1:${port}`;
    for (const type of [undefined, '', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/json; charset=utf-16', 'application/jsonx', 'application/json; boundary=x']) {
      assert.deepEqual(error(await raw({ headers: headers(origin, type) })), { status: 415, code: 'unsupported_media_type' }, String(type));
    }
    assert.deepEqual(fake.calls, []);
    for (const type of ['application/json', 'application/json; charset=utf-8', 'application/json;charset=UTF-8', 'Application/JSON; charset="utf-8"']) {
      assert.equal((await raw({ headers: headers(origin, type) })).status, 200, type);
    }
    assert.equal(fake.calls.length, 4);
    fake.calls.length = 0;

    // Body shape, per action.
    const bad: Array<[string, string]> = [
      ['say', '[]'], ['say', 'null'], ['say', '"hi"'], ['say', '1'], ['say', '{}'], ['say', '{"message":1}'], ['say', '{"message":null}'],
      ['say', '{"message":["x"]}'], ['say', '{"message":"x","extra":1}'], ['say', '{"message":"x","discard":true}'],
      ['abort', '{"discard":"yes"}'], ['abort', '{"discard":null}'], ['abort', '{"discard":1}'], ['abort', '{"discard":true,"force":true}'], ['abort', '[]'],
      ['approve', '{"x":1}'], ['approve', '[]'], ['approve', 'null'], ['approve', '{"discard":true}'], ['approve', '{"__proto__":{}}'],
      ['answer', '{}'], ['answer', '{"at":"x"}'], ['answer', '{"answer":"yes"}'], ['answer', '{"answer":"maybe","at":"x"}'], ['answer', '{"answer":"yes","at":1}'], ['answer', '{"answer":"yes","at":"x","text":1}'], ['answer', '{"answer":"yes","at":"x","text":null}'],
      // A push's approval: a full commit OID (never a prefix) and a run.
      ['approve', `{"run":"r","commit":"${'a'.repeat(12)}"}`], ['approve', '{"run":1,"commit":"x"}'], ['mr-create', `{"run":"","commit":"${'a'.repeat(40)}"}`], ['mr-create', `{"commit":"${'A'.repeat(40)}"}`],
    ];
    for (const [action, text] of bad) {
      const reply = await act(base, `api/jobs/app/T-1/${action}`, undefined, { body: text });
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, `${action} ${text}`);
    }
    for (const text of ['', '{', '{"message":"x"', '{"message": "x"} x', "{'message':'x'}"]) {
      assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/say', undefined, { body: text })), { status: 400, code: 'invalid_json' }, JSON.stringify(text));
    }
    // Malformed UTF-8 (a lone continuation byte inside the string) is refused, not replaced.
    const broken = Buffer.concat([Buffer.from('{"message":"a'), Buffer.from([0x80]), Buffer.from('b"}')]);
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/say', undefined, { body: broken })), { status: 400, code: 'invalid_json' });
    assert.deepEqual(fake.calls, []);

    // Bounds: exactly the limit passes; one byte more is 413, by Content-Length and while streaming.
    const fill = (bytes: number): string => `{"message":"${'a'.repeat(bytes - '{"message":""}'.length)}"}`;
    const exact = fill(MAX_ACTION_BODY_BYTES);
    assert.equal(Buffer.byteLength(exact), MAX_ACTION_BODY_BYTES);
    assert.equal((await act(base, 'api/jobs/app/T-1/say', undefined, { body: exact })).status, 200);
    assert.equal((fake.calls[0]![3] as string).length, MAX_ACTION_BODY_BYTES - '{"message":""}'.length);
    fake.calls.length = 0;
    const over = fill(MAX_ACTION_BODY_BYTES + 1);
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/say', undefined, { body: over })), { status: 413, code: 'body_too_large' });
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/say', undefined, { body: over, chunk: 4096 })), { status: 413, code: 'body_too_large' });
    assert.equal((await act(base, 'api/jobs/app/T-1/say', undefined, { body: fill(4 * 1024 * 1024), chunk: 65536 })).status, 413);
    assert.equal((await act(base, 'api/jobs/app/T-1/say', undefined, { body: exact, chunk: 1000 })).status, 200);
    assert.equal(fake.calls.length, 1);
    fake.calls.length = 0;

    // An interrupted body: no call, no answer, and the next request works.
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(`POST /d/${base.pathname.split('/')[2]}/${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"message":"par`);
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 150);
      });
      socket.once('error', reject);
    });
    await sleep(150);
    assert.deepEqual(fake.calls, []);
    assert.equal((await act(base, path, body)).status, 200);
    assert.deepEqual(fake.calls, [['say', 'app', 'T-1', 'hi']]);
  });
});

test('dashboard actions: exact arguments, results passed through unchanged, FactoryError codes mapped, failures sanitized', async () => {
  const fake = fakeActions();
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await withDashboard('dash-act-dispatch', fake, async (dashboard) => {
      const base = dashboard.url;
      const outcome = { state: 'pushed', branch: 'T-1-demo', title: 'feat(T-1): Demo', link: 'https://example.invalid/compare/main...T-1-demo' };
      fake.answer = outcome;
      const approved = await act(base, 'api/jobs/app/T-1/approve', {});
      assert.equal(approved.status, 200);
      assert.equal(approved.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(approved.headers['content-security-policy'], CSP);
      assert.deepEqual(JSON.parse(approved.body), { ok: true, result: outcome });

      fake.answer = { state: 'aborted', branch: 'T-1-demo', discarded: false, error: { code: 'discard_failed', message: 'git branch -D failed.' } };
      for (const [body, discard] of [[{}, false], [{ discard: false }, false], [{ discard: true }, true]] as const) {
        const reply = await act(base, 'api/jobs/app/T-1/abort', body);
        assert.equal(reply.status, 200);
        // An abort that ended the job but failed to discard is a completed call: 200, the error inside.
        assert.deepEqual(JSON.parse(reply.body), { ok: true, result: fake.answer });
        assert.deepEqual(fake.calls.at(-1), ['abort', 'app', 'T-1', discard]);
      }

      fake.answer = { state: 'working', queued: true };
      const message = '  Keep  "quotes", \'apostrophes\' and\nnew\r\nlines — ünïcödé 🚀 \t ';
      const said = await act(base, 'api/jobs/app/T-1/say', { message });
      assert.deepEqual(JSON.parse(said.body), { ok: true, result: { state: 'working', queued: true } });
      assert.deepEqual(fake.calls.at(-1), ['say', 'app', 'T-1', message]);
      assert.equal(fake.calls.length, 5);

      const mapping: Array<[string, number]> = [
        ['invalid_state', 409], ['turn_running', 409], ['rebase_in_progress', 409], ['job_not_found', 404], ['workspace_not_found', 404], ['invalid_content', 400], ['fetch_failed', 500], ['base_not_found', 500],
      ];
      for (const [code, status] of mapping) {
        fake.answer = new FactoryError(code, `The ${code} message.`);
        const reply = await act(base, 'api/jobs/app/T-1/say', { message: 'x' });
        assert.equal(reply.status, status, code);
        assert.deepEqual(JSON.parse(reply.body), { ok: false, error: { code, message: `The ${code} message.` } });
      }
      assert.equal(errors.mock.callCount(), 0);
      fake.answer = new Error('boom at /home/user/secret');
      const failed = await act(base, 'api/jobs/app/T-1/approve', {});
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { ok: false, error: { code: 'internal_error', message: 'The request failed inside the factory.' } });
      assert.equal(errors.mock.callCount(), 1);
      assert.equal(fake.calls.length, 5 + mapping.length + 1);
    });
  } finally {
    errors.mock.restore();
  }
});

test('dashboard actions: a pending approve leaves reads, the stream and abort responsive; a disconnected approve settles once, without a second call', async () => {
  const fake = fakeActions();
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await withDashboard('dash-act-pending', fake, async (dashboard) => {
      const base = dashboard.url;
      let settle: ((outcome: unknown) => void) | undefined;
      let pending = 0;
      fake.approve = (workspace, ticket) => {
        fake.calls.push(['approve', workspace, ticket]);
        if (pending > 0) {
          return Promise.reject(new FactoryError('invalid_state', 'the job is preparing_mr.'));
        }
        pending += 1;
        return new Promise((resolve) => {
          settle = (outcome) => {
            pending -= 1;
            resolve(outcome as never);
          };
        });
      };
      const origin = `http://127.0.0.1:${base.port}`;
      const first = request(new URL('api/jobs/app/T-1/approve', base), { method: 'POST', headers: { origin, 'content-type': 'application/json', 'content-length': '2' } });
      first.on('error', () => undefined);
      first.end('{}');
      await until(() => fake.calls.length === 1);

      // While it waits: reads, the stream, a refused second approve and abort all answer.
      assert.equal((await fetchRaw(new URL('api/jobs', base))).status, 200);
      const stream = await openStream(new URL('api/stream?job=app/T-1', base));
      assert.equal((await stream.next('jobs')).jobs.length, 2);
      assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/approve', {})), { status: 409, code: 'invalid_state' });
      fake.answer = { state: 'aborted', branch: 'T-1-demo', discarded: false };
      assert.equal((await act(base, 'api/jobs/app/T-1/abort', {})).status, 200);
      assert.equal(fake.calls.length, 3);

      // The page goes away: the call goes on and settles without a second attempt or an error.
      first.destroy();
      await sleep(100);
      settle!({ state: 'pushed', branch: 'T-1-demo', title: 'feat(T-1): Demo' });
      await sleep(100);
      assert.equal(pending, 0);
      assert.equal(fake.calls.filter((entry) => entry[0] === 'approve').length, 2);
      assert.equal(errors.mock.callCount(), 0);
      assert.equal((await fetchRaw(new URL('api/jobs/app/T-1', base))).status, 200);

      // A pending approve answered normally, with the outcome as it is.
      const done = act(base, 'api/jobs/app/T-1/approve', {});
      await until(() => pending === 1);
      settle!({ state: 'needs_human', branch: 'T-1-demo', error: { code: 'mr_dirty', message: 'dirty' } });
      assert.deepEqual(JSON.parse((await done).body), { ok: true, result: { state: 'needs_human', branch: 'T-1-demo', error: { code: 'mr_dirty', message: 'dirty' } } });
      stream.close();
    });
  } finally {
    errors.mock.restore();
  }
});

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'Changes files.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change',
    'Readers need it.', '## Special things to note', '- None.', '## Change outline', '- files', '## Testing', 'npm test: passed',
    '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

// The body of the page's Approve: the job's run and the commit it shows.
const approvalOf = (job: { created_at: string; prepared_commit: string | null }): { run: string; commit: string } => ({ run: job.created_at, commit: job.prepared_commit! });

test('dashboard actions end to end: say resumes needs_human, approve is refused until Clean prepared the branch and without the commit it approves, the push from the page, terminal refusals', async () => {
  const env = await newEnv('dash-needs', { SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'dash-needs-repo', true);
  await putTask(env, repo, 'N-1', 'Needs human');
  await script(env, [
    { write: { 'a.txt': 'a\n' }, text: 'iteration 1' },
    { text: 'fixed' },
    { write: { 'a.txt': 'aa\n' }, text: 'resumed' },
    { startupFailure: 'sandbox: bubblewrap is not installed' },
    { write: { 'a.txt': 'aaa\n' }, text: 'went on' },
    { write: { '.software-factory/N-1.mr.md': mrText('feat(N-1): Add a') }, text: 'prepared' },
  ]);
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    await call(served, 'start', { workspace: 'app', ticket: 'N-1' });
    await waitFor(served, 'N-1', 'awaiting_review', 1);
    // SF_MAX_ITERATIONS=1: one Fix section, then iteration_limit.
    await call(served, 'request_fix', { workspace: 'app', ticket: 'N-1', content: 'first' });
    await waitFor(served, 'N-1', 'awaiting_review', 2);
    await call(served, 'request_fix', { workspace: 'app', ticket: 'N-1', content: 'more' });
    assert.equal((await waitFor(served, 'N-1', 'needs_human', 2)).error.code, 'iteration_limit');

    // needs_human without a prepared branch: approve is refused, say resumes the session.
    const early = await act(base, 'api/jobs/app/N-1/approve', {});
    assert.equal(early.status, 409);
    assert.match(JSON.parse(early.body).error.message, /^approve needs ready_for_human_review \(the branch prepared at Clean\); the job is needs_human\.$/);
    assert.deepEqual(result(await act(base, 'api/jobs/app/N-1/say', { message: 'go on\nplease' })), { state: 'working', queued: false });
    await waitFor(served, 'N-1', 'awaiting_review', 3);
    for (const message of ['', '   \n\t ', 'a\u0000b']) {
      assert.deepEqual(error(await act(base, 'api/jobs/app/N-1/say', { message })), { status: 400, code: 'invalid_content' }, JSON.stringify(message));
    }
    assert.deepEqual(error(await act(base, 'api/jobs/app/N-1/approve', {})), { status: 409, code: 'invalid_state' });

    // Clean: the MR turn fails to start (needs_human with the turn's code); a message goes on through a review, whose Clean prepares the branch.
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'N-1' });
    const failed = await waitFor(served, 'N-1', 'needs_human');
    assert.deepEqual(failed.error, { code: 'sandbox_unavailable', message: 'sandbox: bubblewrap is not installed' });
    assert.deepEqual(error(await act(base, 'api/jobs/app/N-1/approve', {})), { status: 409, code: 'invalid_state' });
    assert.equal((await new JobStore(env.state).read('app', 'N-1'))!.mr_attempts, 1);
    assert.deepEqual(result(await act(base, 'api/jobs/app/N-1/say', { message: 'Go on.' })), { state: 'working', queued: false });
    await waitFor(served, 'N-1', 'awaiting_review', 4);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'N-1' });
    await waitFor(served, 'N-1', 'ready_for_human_review', 4);
    const ready = JSON.parse((await fetchRaw(new URL('api/jobs/app/N-1', base))).body);
    // The worktree stays until the push (SF-073).
    assert.equal(ready.job.worktree, join(env.state, 'worktrees', 'app', 'N-1'));
    assert.match(ready.job.prepared_commit, /^[0-9a-f]{40}$/);
    // The push from the page, only of the commit it names; no link, because the origin is a local path.
    assert.equal(error(await act(base, 'api/jobs/app/N-1/approve', {})).code, 'push_approval_required');
    const pushed = result(await act(base, 'api/jobs/app/N-1/approve', approvalOf(ready.job)));
    assert.deepEqual(pushed, { state: 'pushed', branch: 'N-1-needs-human', title: 'feat(N-1): Add a' });
    assert.equal(seconds((await fetchRaw(new URL('api/jobs/app/N-1/mr', base))).body), withPassedTests(mrText('feat(N-1): Add a')));

    // pushed is terminal for every action.
    for (const [action, body] of [['approve', {}], ['abort', {}], ['abort', { discard: true }], ['say', { message: 'x' }]] as const) {
      assert.deepEqual(error(await act(base, `api/jobs/app/N-1/${action}`, body)), { status: 409, code: 'invalid_state' }, action);
    }
    const log = await fakeLog(env);
    assert.equal(log.length, 6);
    // The message whole, then the findings the limit held back, then the job's rules (with a test command).
    const held = "The factory held back Fix 2 at the Fix round limit. Fix these findings unless the message above says otherwise, and answer each in the Report's `## Fix 2 items` table, as for a Fix section:\n"
      + '- [R1, major] `README.md`: first Expected: As asked.\n- [R2, major] `README.md`: more Expected: As asked.';
    assert.equal(log[2]!.prompt, factoryPrompt(`go on\nplease\n\n${held}`, 'N-1', 3, undefined, (await new JobStore(env.state).read('app', 'N-1'))!.base_commit, true));
  } finally {
    await stop(served);
  }
});

test('dashboard actions end to end: say goes into the turn that runs, a hand-edited tip needs as_is, abort ends a preparation, discard and its refusals', async () => {
  const env = await newEnv('dash-pending');
  const repo = await newRepo(env, 'dash-pending-repo', true);
  for (const ticket of ['C-1', 'C-2', 'C-3', 'C-4']) {
    await putTask(env, repo, ticket, `Job ${ticket}`);
  }
  const message = 'Please  keep "quotes",\nnew lines — ünïcödé 🚀 ';
  await script(env, [
    // C-1: the say arrives while this turn runs, which ends only once it has it.
    { write: { 'a.txt': 'a\n' }, text: 'iteration 1', messagesBeforeResult: 1 },
    // Clean: the MR text; the factory commits.
    { write: { '.software-factory/C-1.mr.md': mrText('feat(C-1): Add a') }, text: 'prepared' },
    // C-2: a preparation that abort ends.
    { write: { 'c.txt': 'c\n' } },
    { delayMs: 6000, text: 'slow preparation' },
    // C-3 and C-4: discard.
    { write: { 'd.txt': 'd\n' } },
    { write: { 'e.txt': 'e\n' } },
  ]);
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    const jobs = new JobStore(env.state);
    const worktree = (ticket: string): string => join(env.state, 'worktrees', 'app', ticket);
    await call(served, 'start', { workspace: 'app', ticket: 'C-1' });
    await turnsStarted(env, 1);
    assert.deepEqual(result(await act(base, 'api/jobs/app/C-1/say', { message })), { state: 'working', queued: false });
    await waitFor(served, 'C-1', 'awaiting_review', 1);

    // Clean: the stream shows preparing_mr, then ready; approve and say are refused meanwhile.
    const stream = await openStream(new URL('api/stream?job=app/C-1', base));
    await stream.next('jobs');
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'C-1' });
    assert.equal((await stream.next('jobs', (data) => data.jobs[0].state === 'preparing_mr')).jobs.length, 1);
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-1/approve', {})), { status: 409, code: 'invalid_state' });
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-1/say', { message: 'x' })), { status: 409, code: 'invalid_state' });
    assert.equal((await stream.next('jobs', (data) => data.jobs[0].state === 'ready_for_human_review')).jobs[0].ticket, 'C-1');
    stream.close();
    const approval = approvalOf((await jobs.read('app', 'C-1'))!);
    const prepared = approval.commit;
    assert.equal(git(repo, 'rev-parse', 'C-1-job-c-1').trim(), prepared);
    // The tip is edited by hand: refused, then pushed as it is.
    const tree = git(repo, 'rev-parse', 'C-1-job-c-1^{tree}').trim();
    const edited = git(repo, 'commit-tree', tree, '-p', prepared, '-m', 'feat(C-1): Add a').trim();
    git(repo, 'update-ref', 'refs/heads/C-1-job-c-1', edited);
    const changed = await act(base, 'api/jobs/app/C-1/approve', approval);
    assert.deepEqual(error(changed), { status: 409, code: 'branch_changed' });
    assert.match(JSON.parse(changed.body).error.message, /Approve with --as-is/);
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-1/approve', { as_is: false, ...approval })), { status: 409, code: 'branch_changed' });
    assert.equal(error(await act(base, 'api/jobs/app/C-1/approve', { as_is: true, ...approval })).code, 'push_approval_required');
    assert.deepEqual(result(await act(base, 'api/jobs/app/C-1/approve', { as_is: true, run: approval.run, commit: edited })), { state: 'pushed', branch: 'C-1-job-c-1', title: 'feat(C-1): Add a' });
    const pushed = (await jobs.read('app', 'C-1'))!;
    assert.deepEqual([pushed.state, pushed.mr_attempts, pushed.iteration, pushed.prepared_commit], ['pushed', 1, 1, edited]);
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-1/abort', {})), { status: 409, code: 'invalid_state' });
    // The message went into the first turn, whole and once; the MR text's turn came next.
    let log = await fakeLog(env);
    assert.deepEqual(log.map((line) => (line as { told?: string }).told ?? 'a turn'), ['a turn', message, 'a turn']);

    // C-2: abort while the MR preparation runs ends the job; the worktree stays.
    await call(served, 'start', { workspace: 'app', ticket: 'C-2' });
    await waitFor(served, 'C-2', 'awaiting_review', 1);
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'C-2' });
    await waitFor(served, 'C-2', 'preparing_mr');
    assert.deepEqual(result(await act(base, 'api/jobs/app/C-2/abort', {})), { state: 'aborted', branch: 'C-2-job-c-2', discarded: false, worktree: worktree('C-2') });
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-2/abort', {})), { status: 409, code: 'invalid_state' });
    assert.equal(git(worktree('C-2'), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'C-2-job-c-2');
    assert.equal(await readFile(join(worktree('C-2'), 'c.txt'), 'utf8'), 'c\n');
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');

    // C-3: discard is refused during a rebase in the worktree, then removes the worktree and the branch.
    await call(served, 'start', { workspace: 'app', ticket: 'C-3' });
    await waitFor(served, 'C-3', 'awaiting_review', 1);
    const gitDir = resolve(worktree('C-3'), git(worktree('C-3'), 'rev-parse', '--git-dir').trim());
    await mkdir(join(gitDir, 'rebase-merge'));
    assert.deepEqual(error(await act(base, 'api/jobs/app/C-3/abort', { discard: true })), { status: 409, code: 'rebase_in_progress' });
    assert.equal((await call(served, 'check', { workspace: 'app', ticket: 'C-3' })).state, 'awaiting_review');
    await rm(join(gitDir, 'rebase-merge'), { recursive: true });
    assert.deepEqual(result(await act(base, 'api/jobs/app/C-3/abort', { discard: true })), { state: 'aborted', branch: 'C-3-job-c-3', discarded: true, worktree: null });
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
    assert.equal(git(repo, 'branch', '--list', 'C-3-job-c-3'), '');
    await assert.rejects(stat(worktree('C-3')), { code: 'ENOENT' });

    // C-4: the branch was renamed by hand, so the discard's last step fails: aborted, discard_failed.
    await call(served, 'start', { workspace: 'app', ticket: 'C-4' });
    await waitFor(served, 'C-4', 'awaiting_review', 1);
    git(repo, 'branch', '-m', 'C-4-job-c-4', 'C-4-renamed');
    const partial = result(await act(base, 'api/jobs/app/C-4/abort', { discard: true }));
    assert.deepEqual([partial.state, partial.branch, partial.discarded, partial.error.code], ['aborted', 'C-4-job-c-4', false, 'discard_failed']);
    assert.match(partial.error.message, /^git branch -D C-4-job-c-4 failed:/);
    assert.equal((await jobs.read('app', 'C-4'))!.error?.code, 'discard_failed');
    // Six (five turns and the message), not seven: the aborted preparation of C-2 was ended before its delayed turn logged.
    log = await fakeLog(env);
    assert.equal(log.length, 6);
  } finally {
    await stop(served);
  }
});

test('dashboard ticket start (SF-040): POST only, the action checks, Execution.start once per request, its refusals mapped; test-event and nudge are gone', async () => {
  const fake = fakeActions({ branch: 'T-5-demo', state: 'starting', check_after_minutes: 15, worktree: '/w/app/T-5' });
  await withDashboard('dash-act-start', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-5/start';
    for (const method of ['GET', 'HEAD', 'PUT']) {
      const reply = await act(base, path, {}, { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
    }
    assert.deepEqual(error(await act(base, path, { now: true })), { status: 400, code: 'invalid_body' });
    assert.deepEqual(error(await act(base, path, undefined, { body: 'null' })), { status: 400, code: 'invalid_body' });
    assert.equal((await act(base, path, {}, { headers: { origin: 'http://evil.example' } })).status, 403);
    for (const other of ['api/tickets/App/T-5/start', 'api/tickets/app/.T-5/start', 'api/tickets/app/T-5/start/x']) {
      assert.notEqual((await act(base, other, {})).status, 200, other);
    }
    assert.deepEqual(fake.calls, []);

    // No job is needed: the ticket's job does not exist yet.
    assert.deepEqual(result(await act(base, path, {})), { branch: 'T-5-demo', state: 'starting', check_after_minutes: 15, worktree: '/w/app/T-5' });
    assert.deepEqual(fake.calls, [['start', 'app', 'T-5']]);
    fake.answer = new FactoryError('task_draft', 'The Task file is still the skeleton.');
    assert.deepEqual(error(await act(base, path, {})), { status: 409, code: 'task_draft' });
    fake.answer = new FactoryError('job_exists', 'The job for app/T-5 is working.');
    assert.deepEqual(error(await act(base, path, {})), { status: 409, code: 'job_exists' });
    // Without the plan approval its workspace requires: a conflict, its code and message kept; Restart, with or without the kept files, alike.
    const approval = 'app requires plan approval: the saved revision of .software-factory/T-5.md is not approved. Review it, then run: sf plan approve app T-5 --sha256 ' + 'a'.repeat(64);
    fake.answer = new FactoryError('plan_approval_required', approval);
    for (const [route, body] of [[path, {}], ['api/jobs/app/T-1/restart', { keep_files: true }], ['api/jobs/app/T-1/restart', {}]] as const) {
      const reply = await act(base, route, body);
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [409, { ok: false, error: { code: 'plan_approval_required', message: approval } }], route);
    }
    assert.deepEqual(fake.calls.slice(3), [['start', 'app', 'T-5'], ['restart', 'app', 'T-1', true], ['restart', 'app', 'T-1', false]]);
    fake.calls.splice(3);
    assert.equal(fake.calls.length, 3);

    // The reviewer routes of the MCP Events era answer like any unknown path.
    for (const gone of ['api/jobs/app/T-1/test-event', 'api/jobs/app/T-1/nudge']) {
      const reply = await act(base, gone, {});
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'GET', ''], gone);
    }
    assert.equal(fake.calls.length, 3);
  });
});

// A run queue that records each change and answers with answer (thrown when it is an Error); the
// passes asked for are counted apart (scheduled).
function fakeQueue(view: QueueView): DashboardQueue & { calls: unknown[][]; answer: unknown; scheduled: number } {
  const fake = {
    calls: [] as unknown[][],
    answer: undefined as unknown,
    scheduled: 0,
    schedule: async (): Promise<void> => void (fake.scheduled += 1),
    view: async () => view,
    change: async (name: string, ...args: unknown[]): Promise<any> => {
      fake.calls.push([name, ...args]);
      if (fake.answer instanceof Error) {
        throw fake.answer;
      }
      return fake.answer ?? { done: name };
    },
    add: (workspace: string, ticket: string, at?: number, first?: true) => fake.change('add', workspace, ticket, at, ...(first === undefined ? [] : [first])),
    remove: (workspace: string, ticket: string) => fake.change('remove', workspace, ticket),
    move: (workspace: string, ticket: string, to: number) => fake.change('move', workspace, ticket, to),
    limit: (max: number) => fake.change('limit', max),
    hold: (reason?: string) => fake.change('hold', reason),
    release: () => fake.change('release'),
    rule: (rule: string) => fake.change('rule', rule),
    force: (workspace: string, ticket: string) => fake.change('force', workspace, ticket),
    withTicket: <T>(_workspace: string, _ticket: string, work: () => Promise<T>): Promise<T> => work(),
  };
  return fake;
}

test('dashboard queue (SF-071, SF-072, SF-086): the eight POST routes with strict bodies, one queue call each, its refusals mapped, the pages refreshed; the tickets payload carries the queue and the plan reason; none without a queue', async () => {
  const view: QueueView = {
    max_running: 2, running: 1, held: true, hold_reason: 'usage limit', on_limit: 'resume-then-queue', limit_hold: null, errors: [{ workspace: 'web', ticket: 'W-1', code: 'branch_exists', message: 'The branch exists.', at: '2026-11-05T10:00:00.000Z' }],
    entries: [
      {
        workspace: 'app', ticket: 'T-5', position: 1, queued_at: '2026-11-05T09:00:00.000Z', waits_for: [], force: false, plan_reason: 'plan not ready: 1 blocker, 0 major',
        retry: { code: 'fetch_failed', at: '2026-11-05T09:10:00.000Z', retries: 2 },
      },
      { workspace: 'app', ticket: 'T-6', position: 2, queued_at: '2026-11-05T09:01:00.000Z', waits_for: [], force: true, plan_reason: null, retry: null },
      // Forced, and held again for the approval its workspace requires.
      { workspace: 'app', ticket: 'T-7', position: 3, queued_at: '2026-11-05T09:02:00.000Z', waits_for: [], force: true, plan_reason: 'plan approval required', retry: null },
    ], next: { workspace: 'app', ticket: 'T-6' },
  };
  const queue = fakeQueue(view);
  const setup = fakeSetup([workspaceRow('app'), workspaceRow('web')], [
    ticketRow('app', 'T-5', 'Five', false), ticketRow('app', 'T-6', 'Six', false), ticketRow('app', 'T-7', 'Seven', false), ticketRow('web', 'W-1', 'Web', false, 'failed'),
  ]);
  await withDashboard('dash-act-queue', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    // The tickets payload: the queue's state, each row's position and failed start. SF-423: a hold
    // whose reason is neither the usage limit reset's nor an automatic landing's is the user's.
    const payload = JSON.parse((await fetchRaw(new URL('api/tickets', base))).body);
    // SF-427: queued_total, the count of the global queue's entries.
    assert.deepEqual(payload.queue, { max_running: 2, running: 1, queued_total: 3, held: true, hold_reason: 'usage limit', next: { workspace: 'app', ticket: 'T-6' }, on_limit: 'resume-then-queue', limit_hold: null, manual_hold: true });
    // SF-427: each queued row's enqueue time, null out of the queue.
    assert.deepEqual(payload.tickets.map((row: Record<string, unknown>) => row.queue_queued_at), ['2026-11-05T09:00:00.000Z', '2026-11-05T09:01:00.000Z', '2026-11-05T09:02:00.000Z', null]);
    assert.deepEqual(payload.tickets.map((row: Record<string, unknown>) => [row.ticket, row.queue_position, row.queue_error, row.queue_reason, row.queue_force]), [
      ['T-5', 1, null, 'plan not ready: 1 blocker, 0 major', false], ['T-6', 2, null, null, true], ['T-7', 3, null, 'plan approval required', true],
      ['W-1', null, { code: 'branch_exists', message: 'The branch exists.' }, null, false],
    ]);
    // SF-236: the next try of a start that could not fetch.
    assert.deepEqual(payload.tickets.map((row: Record<string, unknown>) => row.queue_retry), [{ code: 'fetch_failed', at: '2026-11-05T09:10:00.000Z', retries: 2 }, null, null, null]);
    // POST only; an unknown action is no route.
    for (const method of ['GET', 'PUT']) {
      const reply = await act(base, 'api/queue/add', {}, { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
    }
    assert.equal((await act(base, 'api/queue/clear', {})).status, 405);
    assert.equal((await act(base, 'api/queue/add/x', {})).status, 405);
    assert.equal((await act(base, 'api/queue/add', { workspace: 'app', ticket: 'T-5' }, { headers: { origin: 'http://evil.example' } })).status, 403);
    // Strict bodies.
    const bad: Array<[string, unknown]> = [
      ['add', {}], ['add', { workspace: 'app', ticket: 'T-5', at: 0 }], ['add', { workspace: 'app', ticket: 'T-5', at: 1.5 }], ['add', { workspace: 'app', ticket: 'T-5', first: false }], ['add', { workspace: 'app', ticket: 'T-5', extra: 1 }],
      ['remove', { workspace: 'app' }], ['move', { workspace: 'app', ticket: 'T-5' }], ['move', { workspace: 'app', ticket: 'T-5', to: '2' }],
      ['limit', {}], ['limit', { max_running: '3' }], ['hold', { reason: null }], ['hold', { reason: 1 }], ['release', { now: true }],
      ['force', { workspace: 'app' }], ['force', { workspace: 'app', ticket: 'T-5', force: true }],
    ];
    for (const [action, body] of bad) {
      assert.deepEqual(error(await act(base, `api/queue/${action}`, body)), { status: 400, code: 'invalid_body' }, `${action} ${JSON.stringify(body)}`);
    }
    assert.deepEqual(queue.calls, []);
    // One call each, the result as it comes; every page gets the tickets again.
    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    const good: Array<[string, unknown]> = [
      ['add', { workspace: 'app', ticket: 'T-6' }], ['add', { workspace: 'app', ticket: 'T-6', at: 2 }], ['remove', { workspace: 'app', ticket: 'T-5' }],
      ['move', { workspace: 'app', ticket: 'T-6', to: 1 }], ['limit', { max_running: 5 }], ['hold', {}], ['hold', { reason: 'later' }], ['release', {}],
      ['force', { workspace: 'app', ticket: 'T-5' }],
    ];
    for (const [action, body] of good) {
      assert.deepEqual(result(await act(base, `api/queue/${action}`, body)), { done: action });
      await stream.next('workspaces');
      await stream.next('tickets');
    }
    assert.deepEqual(queue.calls, [
      ['add', 'app', 'T-6', undefined], ['add', 'app', 'T-6', 2], ['remove', 'app', 'T-5'], ['move', 'app', 'T-6', 1], ['limit', 5], ['hold', undefined], ['hold', 'later'], ['release'],
      ['force', 'app', 'T-5'],
    ]);
    stream.close();
    // The queue's refusals.
    const refusals: Array<[string, number]> = [
      ['already_queued', 409], ['not_queued', 409], ['invalid_limit', 400], ['invalid_position', 400], ['task_not_found', 404], ['task_draft', 409], ['job_exists', 409],
    ];
    for (const [code, status] of refusals) {
      queue.answer = new FactoryError(code, `The ${code} message.`);
      const refused = await act(base, 'api/queue/limit', { max_running: 30 });
      assert.deepEqual([refused.status, JSON.parse(refused.body)], [status, { ok: false, error: { code, message: `The ${code} message.` } }], code);
    }
    // Start anyway without the plan approval the workspace requires: a conflict, its code kept.
    queue.answer = new FactoryError('plan_approval_required', 'app requires plan approval: T-5 is not approved.');
    const force = await act(base, 'api/queue/force', { workspace: 'app', ticket: 'T-5' });
    assert.deepEqual([force.status, JSON.parse(force.body)], [409, { ok: false, error: { code: 'plan_approval_required', message: 'app requires plan approval: T-5 is not approved.' } }]);
    assert.equal(queue.scheduled, 0);
  }, setup, { queue });
  // Without a run queue the routes are not there.
  await withDashboard('dash-act-no-queue', fakeActions(), async (dashboard) => {
    assert.deepEqual([(await act(dashboard.url, 'api/queue/add', { workspace: 'app', ticket: 'T-5' })).status], [404]);
  });
});

test('dashboard review: POST only, the action checks, Execution.retryReview once per request, its refusals mapped', async () => {
  const fake = fakeActions({ state: 'awaiting_review', iteration: 2 });
  await withDashboard('dash-act-review', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/review';
    for (const method of ['GET', 'PUT']) {
      const reply = await act(base, path, {}, { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
    }
    assert.deepEqual(error(await act(base, path, {}, { headers: { origin: '' } })), { status: 403, code: 'invalid_origin' });
    for (const body of ['{"iteration":1}', '[]', 'null']) {
      assert.deepEqual(error(await act(base, path, undefined, { body })), { status: 400, code: 'invalid_body' }, body);
    }
    assert.deepEqual([(await act(base, 'api/jobs/app/T-9/review', {})).status], [404]);
    assert.deepEqual(fake.calls, []);

    assert.deepEqual(result(await act(base, path, {})), { state: 'awaiting_review', iteration: 2 });
    assert.deepEqual(fake.calls, [['retryReview', 'app', 'T-1']]);
    for (const [code, status] of [['invalid_state', 409], ['review_off', 409], ['worktree_missing', 409]] as const) {
      fake.answer = new FactoryError(code, `The ${code} message.`);
      assert.deepEqual(error(await act(base, path, {})), { status, code }, code);
    }
    assert.equal(fake.calls.length, 4);
  });
});

test('dashboard retry (SF-087): POST only, the action checks, Execution.retryMr once per request, 200 with its result, 409 on its refusals', async () => {
  const fake = fakeActions({ state: 'preparing_mr', iteration: 1, branch: 'T-1-demo' });
  await withDashboard('dash-act-retry', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/retry';
    for (const method of ['GET', 'PUT']) {
      const reply = await act(base, path, {}, { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
    }
    assert.deepEqual(error(await act(base, path, {}, { headers: { origin: '' } })), { status: 403, code: 'invalid_origin' });
    for (const body of ['{"sensitive":[]}', '[]', 'null']) {
      assert.deepEqual(error(await act(base, path, undefined, { body })), { status: 400, code: 'invalid_body' }, body);
    }
    assert.deepEqual([(await act(base, 'api/jobs/app/T-9/retry', {})).status], [404]);
    assert.deepEqual(fake.calls, []);

    const reply = await act(base, path, {});
    assert.equal(reply.status, 200);
    assert.deepEqual(result(reply), { state: 'preparing_mr', iteration: 1, branch: 'T-1-demo' });
    assert.deepEqual(fake.calls, [['retryMr', 'app', 'T-1']]);
    fake.answer = new FactoryError('invalid_state', 'The MR preparation published a change that no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).');
    assert.deepEqual(error(await act(base, path, {})), { status: 409, code: 'invalid_state' });
    assert.equal(fake.calls.length, 2);
  });
});

test('dashboard confirm (SF-126, SF-443): on the remote port the confirm routes of POST_ROUTES (approve, retry, mr-create, mr-merge and screenshots-confirm) need "confirm" equal to the ticket, else 409 confirm_required and nothing runs; locally they run without it; Archive and Merged — archive take an omitted or any string "confirm" on both ports; the other job routes need none', async () => {
  const remoteOrigin = 'https://pc.tail1234.ts.net';
  const store = await fixture('dash-act-confirm');
  const fake = fakeActions();
  const dashboard = await startDashboard(0, store.state, store.jobs, fake, undefined, { remoteOrigins: [remoteOrigin], remoteLogins: ['alice@github'], remotePort: 0 });
  try {
    const token = dashboard.url.pathname.split('/')[2]!;
    const remote = new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`);
    const headers = { origin: remoteOrigin, 'tailscale-user-login': 'alice@github' };
    const remoteAct = (action: string, body: unknown): Promise<Reply> => act(remote, `api/jobs/app/T-1/${action}`, body, { host: 'pc.tail1234.ts.net', headers });
    const methods: Record<string, string> = { approve: 'approve', retry: 'retryMr', 'mr-create': 'createMergeRequest', 'mr-merge': 'mergeMergeRequest' };
    const confirmRoutes = JOB_ROUTES.filter((name) => POST_ROUTES[name].confirm === true);
    assert.deepEqual(confirmRoutes, [...Object.keys(methods), 'screenshots-confirm']);
    for (const action of Object.keys(methods)) {
      const method = methods[action]!;
      // Without confirm, with another ticket, another case or a non-string: refused before anything runs.
      for (const body of [{}, { confirm: 'T-0' }, { confirm: 't-1' }, { confirm: '' }, { confirm: 'app/T-1' }]) {
        const reply = await remoteAct(action, body);
        assert.deepEqual(error(reply), { status: 409, code: 'confirm_required' }, `${action} ${JSON.stringify(body)}`);
        assert.equal(JSON.parse(reply.body).error.message, `From another device, ${action} needs "confirm": the job's ticket (T-1).`);
      }
      assert.deepEqual(error(await remoteAct(action, { confirm: 1 })), { status: 400, code: 'invalid_body' }, action);
      assert.deepEqual(fake.calls, [], action);
      // With the ticket: it runs, once.
      assert.equal((await remoteAct(action, { confirm: 'T-1' })).status, 200, action);
      assert.deepEqual(fake.calls, [[method, 'app', 'T-1']], action);
      fake.calls.length = 0;
      // Locally: no confirm needed, and one sent is ignored.
      for (const body of [{}, { confirm: 'T-0' }]) {
        assert.equal((await act(dashboard.url, `api/jobs/app/T-1/${action}`, body)).status, 200, `${action} local ${JSON.stringify(body)}`);
      }
      assert.deepEqual(fake.calls, [[method, 'app', 'T-1'], [method, 'app', 'T-1']], action);
      fake.calls.length = 0;
    }
    // approve keeps as_is beside confirm.
    assert.equal((await remoteAct('approve', { as_is: true, confirm: 'T-1' })).status, 200);
    // SF-397: Confirm screenshots lets the automatic landing merge: on the remote port its sha256 goes with the ticket, else
    // confirm_required and nothing runs; locally it runs without it (one sent is ignored).
    const sha256 = 'c'.repeat(64);
    const confirmCall = ['confirmScreenshots', 'app', 'T-1', sha256, 'dashboard'];
    fake.calls.length = 0;
    for (const body of [{ sha256 }, { sha256, confirm: 'T-0' }, { sha256, confirm: 't-1' }]) {
      const reply = await remoteAct('screenshots-confirm', body);
      assert.deepEqual(error(reply), { status: 409, code: 'confirm_required' }, JSON.stringify(body));
      assert.equal(JSON.parse(reply.body).error.message, 'From another device, screenshots-confirm needs "confirm": the job\'s ticket (T-1).');
    }
    assert.deepEqual(fake.calls, []);
    assert.equal((await remoteAct('screenshots-confirm', { sha256, confirm: 'T-1' })).status, 200);
    for (const body of [{ sha256 }, { sha256, confirm: 'T-0' }]) {
      assert.equal((await act(dashboard.url, 'api/jobs/app/T-1/screenshots-confirm', body)).status, 200, JSON.stringify(body));
    }
    assert.deepEqual(fake.calls, [confirmCall, confirmCall, confirmCall]);
    fake.calls.length = 0;
    // SF-443: Archive and Merged — archive write nothing to the Git host: on either port they take
    // no confirm or any string (an older page sends the ticket), one call each; another type or an
    // extra key is invalid_body and nothing runs.
    const localAct = (action: string, body: unknown): Promise<Reply> => act(dashboard.url, `api/jobs/app/T-1/${action}`, body);
    const archives: Record<string, string> = { archive: 'archiveFinished', 'merged-archive': 'markMerged' };
    for (const [action, method] of Object.entries(archives)) {
      for (const [port, send] of [['remote', remoteAct], ['local', localAct]] as const) {
        for (const body of [{}, { confirm: 'T-1' }, { confirm: 'T-0' }, { confirm: '' }]) {
          fake.calls.length = 0;
          const reply = await send(action, body);
          assert.equal(reply.status, 200, `${action} ${port} ${JSON.stringify(body)}`);
          assert.deepEqual(fake.calls, [[method, 'app', 'T-1']], `${action} ${port} ${JSON.stringify(body)}`);
        }
        fake.calls.length = 0;
        for (const body of [{ confirm: 1 }, { confirm: 'T-1', extra: 1 }]) {
          assert.deepEqual(error(await send(action, body)), { status: 400, code: 'invalid_body' }, `${action} ${port} ${JSON.stringify(body)}`);
        }
        assert.deepEqual(fake.calls, [], `${action} ${port}`);
      }
    }
    // The other job routes need no confirm on the remote port (none of them pushes or merges).
    for (const action of JOB_ROUTES.filter((name) => POST_ROUTES[name].confirm !== true)) {
      fake.calls.length = 0;
      assert.equal((await remoteAct(action, ROUTES[action].body)).status, 200, action);
      assert.deepEqual(fake.calls, [ROUTES[action].call], action);
    }
    assert.deepEqual(error(await remoteAct('mr-status', { confirm: 'T-1' })), { status: 400, code: 'invalid_body' });
    // An answer without words, on either port.
    fake.calls.length = 0;
    for (const send of [remoteAct, localAct]) {
      assert.equal((await send('answer', { answer: 'yes', at: '2026-11-01T10:00:00.000Z' })).status, 200);
    }
    assert.deepEqual(fake.calls, Array(2).fill(['answerStep', 'app', 'T-1', 'yes', '', '2026-11-01T10:00:00.000Z']));
  } finally {
    await dashboard.close();
  }
});

test('dashboard Confirm screenshots (SF-397): the body is {"sha256": string, "confirm"?: string} strictly, the call carries the sha256 and the dashboard as actor, and screenshots_unconfirmable answers 409 with its message', async () => {
  const fake = fakeActions({ sha256: 'c'.repeat(64), at: '2026-12-15T10:00:00.000Z', actor: 'dashboard' });
  await withDashboard('dash-act-screenshots', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/screenshots-confirm';
    for (const body of [{}, { sha256: 1 }, { sha256: null }, { sha256: ['c'] }, { sha256: 'c'.repeat(64), confirm: 1 }, { sha256: 'c'.repeat(64), extra: true }]) {
      const reply = await act(base, path, body);
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
      assert.equal(JSON.parse(reply.body).error.message, 'screenshots-confirm expects {"sha256": string, "confirm"?: string}; no other keys, no null.');
    }
    assert.deepEqual(fake.calls, []);
    // Any string reaches the Execution, which checks it (an uppercase one included).
    assert.deepEqual(result(await act(base, path, { sha256: 'C'.repeat(64) })), { sha256: 'c'.repeat(64), at: '2026-12-15T10:00:00.000Z', actor: 'dashboard' });
    assert.deepEqual(fake.calls, [['confirmScreenshots', 'app', 'T-1', 'C'.repeat(64), 'dashboard']]);
    fake.calls.length = 0;
    const message = `These are not the job's current screenshots: the current ones are ${'d'.repeat(64)}.`;
    fake.answer = new FactoryError('screenshots_unconfirmable', message);
    const refused = await act(base, path, { sha256: 'c'.repeat(64) });
    assert.deepEqual([refused.status, JSON.parse(refused.body)], [409, { ok: false, error: { code: 'screenshots_unconfirmable', message } }]);
    assert.deepEqual(fake.calls, [['confirmScreenshots', 'app', 'T-1', 'c'.repeat(64), 'dashboard']]);
  });
});

test('dashboard accept (SF-047): POST only, the action checks, Execution.acceptGate once per request, its refusals mapped', async () => {
  const fake = fakeActions({ state: 'preparing_mr', iteration: 3, branch: 'T-1-demo' });
  await withDashboard('dash-act-accept', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/accept';
    for (const method of ['GET', 'PUT']) {
      const reply = await act(base, path, {}, { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], method);
    }
    assert.deepEqual(error(await act(base, path, {}, { headers: { origin: '' } })), { status: 403, code: 'invalid_origin' });
    for (const body of ['{"items":[]}', '[]', 'null']) {
      assert.deepEqual(error(await act(base, path, undefined, { body })), { status: 400, code: 'invalid_body' }, body);
    }
    assert.deepEqual([(await act(base, 'api/jobs/app/T-9/accept', {})).status], [404]);
    assert.deepEqual(fake.calls, []);

    assert.deepEqual(result(await act(base, path, {})), { state: 'preparing_mr', iteration: 3, branch: 'T-1-demo' });
    assert.deepEqual(fake.calls, [['acceptGate', 'app', 'T-1']]);
    for (const [code, status] of [['invalid_state', 409], ['sensitive_unacknowledged', 409], ['worktree_missing', 409], ['turn_running', 409]] as const) {
      fake.answer = new FactoryError(code, `The ${code} message.`);
      assert.deepEqual(error(await act(base, path, {})), { status, code }, code);
    }
    assert.equal(fake.calls.length, 5);
  });
});

test('dashboard settle (SF-052): POST {id, decision, note?} only, strictly parsed; Execution.settle once per request, its refusals mapped', async () => {
  const fake = fakeActions({ state: 'awaiting_review', id: 'R1', status: 'accepted_risk', waiting: [] });
  await withDashboard('dash-act-settle', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/settle';
    assert.deepEqual([(await act(base, path, {}, { method: 'GET' })).status], [405]);
    for (const body of ['{}', '{"id":"R1"}', '{"id":"R1","decision":"maybe"}', '{"id":"R1","decision":"fix","note":3}', '{"id":"R1","decision":"fix","extra":1}', 'null']) {
      assert.deepEqual(error(await act(base, path, undefined, { body })), { status: 400, code: 'invalid_body' }, body);
    }
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(result(await act(base, path, { id: 'R1', decision: 'accept' })), { state: 'awaiting_review', id: 'R1', status: 'accepted_risk', waiting: [] });
    assert.deepEqual(result(await act(base, path, { id: 'R2', decision: 'fix', note: 'Handle null.' })), { state: 'awaiting_review', id: 'R1', status: 'accepted_risk', waiting: [] });
    assert.deepEqual(fake.calls, [['settle', 'app', 'T-1', 'R1', 'accept', ''], ['settle', 'app', 'T-1', 'R2', 'fix', 'Handle null.']]);
    fake.answer = new FactoryError('invalid_state', 'R1 is fixed; only an escalated or contested entry is settled.');
    assert.deepEqual(error(await act(base, path, { id: 'R1', decision: 'accept' })), { status: 409, code: 'invalid_state' });
  });
});

test('dashboard settle: the stop card\'s batch {offer_id, selected_ids, note?} beside the legacy form; a mix of the two or a wrong type is invalid_body; the batch\'s reply and refusals pass through', async () => {
  const fake = fakeActions({ state: 'working' });
  await withDashboard('dash-act-settle-batch', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/settle';
    const shape = '{"id": string, "decision": "accept" | "fix", "note"?: string} | {"offer_id": string, "selected_ids": string[], "note"?: string}';
    for (const body of [{ offer_id: 'o' }, { selected_ids: [] }, { offer_id: 1, selected_ids: [] }, { offer_id: 'o', selected_ids: 'R1' }, { offer_id: 'o', selected_ids: [1] },
      { offer_id: 'o', selected_ids: [], note: null }, { offer_id: 'o', selected_ids: [], id: 'R1' }, { offer_id: 'o', selected_ids: [], decision: 'fix' }]) {
      const reply = await act(base, path, body);
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
      assert.equal(JSON.parse(reply.body).error.message, `settle expects ${shape}; no other keys, no null.`);
    }
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(result(await act(base, path, { offer_id: 'o1', selected_ids: ['R1', 'Fab12'], note: 'Keep the lock.' })), { state: 'working' });
    assert.deepEqual(result(await act(base, path, { offer_id: 'o2', selected_ids: [] })), { state: 'working' });
    assert.deepEqual(fake.calls, [['settleBatch', 'app', 'T-1', { offer_id: 'o1', selected_ids: ['R1', 'Fab12'], note: 'Keep the lock.' }], ['settleBatch', 'app', 'T-1', { offer_id: 'o2', selected_ids: [] }]]);
    // A stale offer and an id it does not offer: the Execution's refusals, as they come.
    fake.answer = new FactoryError('invalid_state', 'The stop changed since the page showed it: reload it and choose again.');
    assert.deepEqual(error(await act(base, path, { offer_id: 'old', selected_ids: ['R1'] })), { status: 409, code: 'invalid_state' });
    fake.answer = new FactoryError('invalid_content', 'R9 is not a finding the stop offers.');
    assert.deepEqual(error(await act(base, path, { offer_id: 'o1', selected_ids: ['R9'] })), { status: 400, code: 'invalid_content' });
  });
});

test('dashboard simplify: no action any more (sf simplify only): a POST and a GET are an empty 404, nothing is dispatched', async () => {
  const fake = fakeActions({ state: 'needs_human', iteration: 3 });
  await withDashboard('dash-act-simplify', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/jobs/app/T-1/simplify';
    assert.equal(Object.hasOwn(POST_ROUTES, 'simplify'), false);
    const read = await fetchRaw(new URL(path, base));
    assert.deepEqual([read.status, read.body], [404, '']);
    for (const body of ['{}', '{"all":true}', 'null']) {
      const posted = await act(base, path, undefined, { body });
      assert.deepEqual([posted.status, posted.headers.allow, posted.body], [404, undefined, ''], body);
    }
    // Another name that is no route keeps the read paths' answer.
    assert.equal((await act(base, 'api/jobs/app/T-1/simplified', {})).status, 405);
    assert.deepEqual(fake.calls, []);
  });
});

test('dashboard planner suggestion (SF-427): suggestion-send and suggestion-dismiss are no routes any more: a POST and a GET are an empty 404, nothing is dispatched', async () => {
  const fake = fakeActions({ state: 'needs_human', iteration: 3 });
  await withDashboard('dash-act-suggestion', fake, async (dashboard) => {
    const base = dashboard.url;
    for (const name of ['suggestion-send', 'suggestion-dismiss']) {
      const path = `api/jobs/app/T-1/${name}`;
      assert.equal(Object.hasOwn(POST_ROUTES, name), false, name);
      const read = await fetchRaw(new URL(path, base));
      assert.deepEqual([read.status, read.body], [404, ''], `GET ${name}`);
      for (const body of ['{}', `{"sha256":"${'a'.repeat(64)}"}`]) {
        const posted = await act(base, path, undefined, { body });
        assert.deepEqual([posted.status, posted.headers.allow, posted.body], [404, undefined, ''], `${name} ${body}`);
      }
    }
    assert.deepEqual(fake.calls, []);
  });
});

test('dashboard quickfix (SF-738): no action any more (sf quickfix only): on the local and on the remote port a GET and a POST are an empty 404 for a ready and a handed-over job, nothing is dispatched and the job\'s files stay as they are', async () => {
  const remoteOrigin = 'https://pc.tail1234.ts.net';
  const store = await fixture('dash-act-quickfix');
  const fake = fakeActions({ state: 'working', queued: false });
  const dashboard = await startDashboard(0, store.state, store.jobs, fake, undefined, { remoteOrigins: [remoteOrigin], remoteLogins: ['alice@github'], remotePort: 0 });
  try {
    assert.equal(Object.hasOwn(POST_ROUTES, 'quickfix'), false);
    const token = dashboard.url.pathname.split('/')[2]!;
    const remote = { host: 'pc.tail1234.ts.net', headers: { origin: remoteOrigin, 'tailscale-user-login': 'alice@github' } };
    const ports = [['local', dashboard.url, {}], ['remote', new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`), remote]] as const;
    const path = 'api/jobs/app/T-1/quickfix';
    const files = (): Promise<string[]> => Promise.all(['job.json', 'events.jsonl'].map((name) => readFile(join(store.jobs.dir('app', 'T-1'), name), 'utf8')));
    for (const state of ['ready_for_human_review', 'handed_over'] as const) {
      await store.jobs.write({ ...store.job, state, prepared_commit: 'a'.repeat(40) });
      const before = await files();
      for (const [port, base, options] of ports) {
        for (const method of ['GET', 'POST']) {
          for (const body of [{ message: 'm' }, {}]) {
            const reply = await act(base, path, body, { ...options, method });
            assert.deepEqual([reply.status, reply.headers.allow, reply.body], [404, undefined, ''], `${port} ${method} ${state} ${JSON.stringify(body)}`);
          }
        }
      }
      assert.deepEqual(fake.calls, [], state);
      assert.deepEqual(await files(), before, state);
    }
    // The same request reaches an action that is still there, on both ports.
    for (const [port, base, options] of ports) {
      assert.equal((await act(base, 'api/jobs/app/T-1/say', { message: 'm' }, options)).status, 200, port);
      assert.deepEqual(fake.calls.splice(0), [['say', 'app', 'T-1', 'm']], port);
    }
  } finally {
    await dashboard.close();
  }
});

test('dashboard hand-over (SF-073): handover, takeback and handed-done POST {} only, one Execution call each, the new codes answered 409; a handed-over job\'s detail starts the push check', async () => {
  const fake = fakeActions({ state: 'handed_over', branch: 'T-1-demo' });
  await withDashboard('dash-act-handover', fake, async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    for (const [action, method] of [['handover', 'handover'], ['takeback', 'takeback'], ['handed-done', 'handedDone']] as const) {
      const path = `api/jobs/app/T-1/${action}`;
      assert.equal((await act(base, path, {}, { method: 'GET' })).status, 405);
      assert.deepEqual(error(await act(base, path, undefined, { body: '{"x":1}' })), { status: 400, code: 'invalid_body' }, action);
      fake.calls.length = 0;
      fake.answer = { state: 'handed_over', branch: 'T-1-demo' };
      assert.deepEqual(result(await act(base, path, {})), { state: 'handed_over', branch: 'T-1-demo' });
      assert.deepEqual(fake.calls, [[method, 'app', 'T-1']]);
    }
    for (const code of ['checkout_dirty', 'checkout_busy', 'handover_refused', 'handover_mismatch', 'checkout_changing', 'checkout_moved', 'takeback_changed', 'takeback_switch_failed', 'branch_in_checkout', 'not_pushed', 'handed_over', 'handover_interrupted', 'ask_interrupted']) {
      fake.answer = new FactoryError(code, `refused: ${code}`);
      assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/takeback', {})), { status: 409, code }, code);
    }
    // The detail of a job that is not handed over asks nothing; a handed-over one starts the check
    // (at most once a minute, the Execution decides) and answers without waiting for it.
    fake.calls.length = 0;
    await fetchRaw(new URL('api/jobs/app/T-1', base));
    assert.deepEqual(fake.calls, []);
    const commit = 'a'.repeat(40);
    await jobs.write({
      ...job, state: 'handed_over', prepared_commit: commit, base_commit: 'b'.repeat(40),
      handover: { branch: 'T-1-demo', saved: commit, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-01T10:06:00.000Z', checked_at: null, step: null },
    });
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.deepEqual([detail.job.state, detail.job.handover.branch, detail.job.handoff_skipped], ['handed_over', 'T-1-demo', null]);
    assert.deepEqual(fake.calls, [['checkHandedOver', 'app', 'T-1', 60_000]]);
  });
});
