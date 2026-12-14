// The start screen's HTTP contract (SF-025, SF-028, SF-040): api/workspaces and api/tickets on GET
// and POST, api/workspaces/<name>/remove and api/tickets/<ws>/<ticket>/start on POST (the board's
// Task route is in dashboard-board.test.ts), with the action checks of SF-018, against fake setup
// and actions in process; the stream's workspaces and tickets events; then end to end through
// `sf serve`: a workspace added from the page, a ticket draft, the Task file written by the
// planner over MCP, and the User's start from the page. A ticket's images (SF-064): the upload, the
// type by the magic bytes, the limits, the names and the removal through the real Setup, the image
// served with its type, the guard, the payload's attachments and the first message that names them.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_ATTACHMENT_BYTES } from '../src/attachments.js';
import type { ChainRow } from '../src/chains.js';
import { type DashboardPlanner, MAX_ACTION_BODY_BYTES, MAX_TASK_BODY_BYTES, startDashboard } from '../src/dashboard.js';
import { FactoryError } from '../src/errors.js';
import { CHATGPT_PREFILL_URL, conversationUrl, ticketConversation } from '../src/conversation.js';
import { JobStore, type TaskPoints } from '../src/jobs.js';
import type { PlannerSession } from '../src/planner-session.js';
import { loadRegistry, resolveWorkspace, saveRegistry, workspaceColor } from '../src/registry.js';
import { draftContent, type JobDependencies, Setup } from '../src/setup.js';
import { CheckStore, currentCheckSha256, TaskChecks } from '../src/task-check.js';
import { proposalId } from '../src/task-check-output.js';
import { MAX_TASK_BYTES, parseFrontMatter, taskPoints, taskSha256 } from '../src/task-file.js';
import { TicketHistory } from '../src/ticket-history.js';
import { inspectWorkspaceEngine } from '../src/workspace-engine.js';
import { act, CSP, fakeActions, fakeSetup, fetchRaw, openStream, type Reply, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { call, newEnv, newRepo, runCli, script, serve, stop, temp, waitFor } from './support/harness.js';

const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: JSON.parse(reply.body).error.code });

const result = (reply: Reply): Record<string, any> => {
  assert.equal(reply.status, 200, reply.body);
  const data = JSON.parse(reply.body);
  assert.equal(data.ok, true);
  return data.result;
};

test('dashboard setup: the reads, the method rules per path and the token; nothing is dispatched', async () => {
  const fake = fakeActions();
  const setup = fakeSetup([workspaceRow('app', '/srv/app', 1), workspaceRow('web')], [ticketRow('app', 'T-5'), ticketRow('web', 'W-1', 'Web thing', false, 'pushed')]);
  await withDashboard('dash-setup-reads', fake, async (dashboard) => {
    const base = dashboard.url;
    const workspaces = await fetchRaw(new URL('api/workspaces', base));
    assert.equal(workspaces.status, 200);
    assert.equal(workspaces.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(workspaces.headers['content-security-policy'], CSP);
    // SF-103: the hand-over default and the morning digest's settings at the top level; each row its app, description, derived description and switches.
    assert.deepEqual(JSON.parse(workspaces.body), {
      workspaces: [{ name: 'app', path: '/srv/app', liveJobs: 1, problem: null, handoff: null, color: 'teal', app: 'app', description: null, derived_description: null, digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null }, { name: 'web', path: '/srv/web', liveJobs: 0, problem: null, handoff: null, color: 'purple', app: 'web', description: null, derived_description: null, digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null }],
      handoff_default: 'checkout', digest: { times: ['08:00'], weekdays_only: true, language: 'English' },
    });

    const tickets = await fetchRaw(new URL('api/tickets', base));
    assert.equal(tickets.status, 200);
    const rows = JSON.parse(tickets.body).tickets;
    assert.deepEqual(Object.keys(rows[0]).sort(), ['attachments', 'base', 'conversation', 'draft', 'job', 'lands_after', 'owner', 'planner_waiting_since', 'planning_chat', 'queue_error', 'queue_force', 'queue_position', 'queue_queued_at', 'queue_reason', 'queue_retry', 'request', 'ticket', 'title', 'workspace']);
    // SF-071: without a run queue, no ticket is queued and the payload's queue is null.
    assert.deepEqual([rows[0].queue_position, rows[0].queue_error, rows[0].queue_queued_at, JSON.parse(tickets.body).queue], [null, null, null, null]);
    assert.deepEqual([rows[1].draft, rows[1].job], [false, 'pushed']);
    // SF-084: each ticket's lands_after as the setup lists it, and the live jobs' as job_lands_after.
    assert.deepEqual(rows[0].lands_after, []);
    assert.deepEqual(JSON.parse(tickets.body).job_lands_after, []);
    const waits: JobDependencies[] = [{ workspace: 'app', ticket: 'T-9', lands_after: [{ workspace: 'web', ticket: 'W-1', state: 'running' }] }];
    setup.rows.jobDependencies = waits;
    const listed = setup.rows.tickets;
    setup.rows.tickets = [{ ...listed[0]!, lands_after: [{ workspace: 'app', ticket: 'T-9', state: 'missing' }] }, ...listed.slice(1)];
    const again = JSON.parse((await fetchRaw(new URL('api/tickets', base))).body);
    assert.deepEqual([again.tickets[0].lands_after, again.job_lands_after], [[{ workspace: 'app', ticket: 'T-9', state: 'missing' }], waits]);
    setup.rows.tickets = listed;
    setup.rows.jobDependencies = [];
    // SF-262: the chains of parts as the setup lists them, on api/tickets and the stream's tickets event; [] with none.
    assert.deepEqual(JSON.parse(tickets.body).chains, []);
    const chains: ChainRow[] = [{ workspace: 'app', ticket: 'APP-12', count: 4, parts: [{ ticket: 'T-1', n: 1, base: 'main', state: 'merged' }, { ticket: 'T-2', n: 2, base: 'main', state: 'on_part' }] }];
    setup.rows.chains = chains;
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).chains, chains);
    const chainStream = await openStream(new URL('api/stream', base));
    assert.deepEqual((await chainStream.next('tickets')).chains, chains);
    chainStream.close();
    setup.rows.chains = [];
    // The conversation: the message names the connector, guide, the draft, write_task with the
    // Review brief, and the hand-back to the User, who starts on the dashboard; ChatGPT only plans.
    const message = rows[0].conversation.message as string;
    assert.equal(message, ticketConversation('app', 'T-5'));
    // SF-191: the Context owner grills the user in rounds and writes only after the user confirms.
    for (const part of [
      'Software Factory connector', 'Call guide', 'ticket T-5 in workspace app', 'read_file and search', 'write_task (workspace "app", ticket "T-5")', '## Review brief', 'I start the job on the dashboard', 'You only plan',
      'grill me on it in rounds: number your questions, give your recommended answer to each, look facts up yourself, and write the Task file only after I confirm we agree',
    ]) {
      assert.ok(message.includes(part), part);
    }
    for (const gone of ['subscribe', 'software_factory.job', 'request_fix', 'mark_clean', 'call start', 'check', 'ask me what is unclear', 'discuss the solution']) {
      assert.ok(!message.includes(gone), gone);
    }
    assert.equal(rows[0].conversation.url, `${CHATGPT_PREFILL_URL}${encodeURIComponent(message)}`);
    assert.equal(rows[0].conversation.url, conversationUrl(message));
    assert.equal(decodeURIComponent(rows[0].conversation.url.slice(CHATGPT_PREFILL_URL.length)), message);
    // Claude Code plans: its own message, and no ChatGPT link.
    setup.rows.tickets = [{ ...listed[0]!, owner: 'claude_code' }, ...listed.slice(1)];
    const claude = JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).tickets[0];
    assert.deepEqual([claude.owner, claude.conversation], ['claude_code', { message: ticketConversation('app', 'T-5', undefined, [], 'claude_code'), url: null }]);
    setup.rows.tickets = listed;

    // Method rules: the two list-or-act paths answer GET and POST, 405 "GET, POST" otherwise; remove
    // and the ticket's start are POST only; the reads stay GET only.
    const origin = `http://127.0.0.1:${base.port}`;
    const headers = { origin, 'content-type': 'application/json' };
    for (const path of ['api/workspaces', 'api/tickets']) {
      for (const method of ['HEAD', 'OPTIONS', 'PUT', 'DELETE', 'PATCH']) {
        const reply = await fetchRaw(new URL(path, base), { method, headers, body: '{}' });
        assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'GET, POST', ''], `${method} ${path}`);
      }
    }
    // The start is the ticket's (SF-040), not a job's: a POST on the job path is an unknown path.
    const noJobStart = await act(base, 'api/jobs/app/T-5/start', {});
    assert.deepEqual([noJobStart.status, noJobStart.headers.allow], [405, 'GET']);
    for (const path of ['api/workspaces/app/remove', 'api/tickets/app/T-5/start']) {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
        const reply = await fetchRaw(new URL(path, base), { method, headers, body: '{}' });
        assert.deepEqual([reply.status, reply.headers.allow, reply.body], [405, 'POST', ''], `${method} ${path}`);
      }
    }
    for (const path of ['api/workspaces/app', 'api/workspaces/app/remove/x', 'api/tickets/x']) {
      const got = await fetchRaw(new URL(path, base));
      assert.deepEqual([got.status, got.body], [404, ''], `GET ${path}`);
      const posted = await act(base, path, {});
      assert.deepEqual([posted.status, posted.headers.allow, posted.body], [405, 'GET', ''], `POST ${path}`);
    }
    // The method rule is the route's; a bad name on a remove route is 404 on POST.
    for (const path of ['api/workspaces/App/remove', 'api/workspaces/-app/remove', 'api/workspaces/a%2Fb/remove']) {
      const got = await fetchRaw(new URL(path, base));
      assert.deepEqual([got.status, got.headers.allow, got.body], [405, 'POST', ''], `GET ${path}`);
      const posted = await act(base, path, {});
      assert.deepEqual([posted.status, posted.body], [404, ''], `POST ${path}`);
    }
    const token = base.pathname.split('/')[2]!;
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    for (const path of [`/d/${wrong}/api/workspaces`, `/d/${wrong}/api/tickets`, '/api/workspaces', `/d/${wrong}/api/tickets/app/T-5/start`]) {
      const reply = await fetchRaw(`${origin}${path}`, { method: 'POST', headers, body: '{}' });
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    assert.deepEqual(setup.calls, []);
    assert.deepEqual(fake.calls, []);
  }, setup);
});

test('dashboard setup: the first message per Context owner: ChatGPT\'s as it was; Claude Code\'s names the MCP server and offers a throwaway prototype before the last sentence', () => {
  const chatgpt = ticketConversation('app', 'T-5', ' Do it. ', ['1.png']);
  assert.equal(chatgpt, ticketConversation('app', 'T-5', ' Do it. ', ['1.png'], 'chatgpt'));
  assert.equal(chatgpt,
    'Use the Software Factory connector. Call guide. This conversation is for ticket T-5 in workspace app.\n\n' +
    'Here is what I want, in my words:\n\nDo it.\n\n' +
    'Investigate it: read the repository with read_file and search, and grill me on it in rounds: number your questions, give your recommended answer to each, look facts up yourself, and write the Task file only after I confirm we agree. ' +
    'Write it with write_task (workspace "app", ticket "T-5"), replacing the skeleton .software-factory/T-5.md, with a ## Review brief for the reviewers, and show me the plan. ' +
    'Then tell me the Task file is ready; I start the job on the dashboard. ' +
    'The ticket has images: 1.png. Read each with read_attachment (workspace "app", ticket "T-5", name). In the Task file, refer to the images the Task needs as ![what it shows](T-5/<name>). ' +
    'You only plan: you do not start, review or approve jobs.');
  const prototype = 'If a design question is best settled by seeing it, you may build a throwaway prototype (the prototype skill) outside the factory\'s worktrees; ' +
    'the Implementer cannot read it, so write what I chose into the Task file (structure, names, states). ';
  const claude = ticketConversation('app', 'T-5', ' Do it. ', ['1.png'], 'claude_code');
  assert.ok(claude.startsWith('Use the software-factory MCP server. Call guide. This conversation is for ticket T-5 in workspace app.\n\n'));
  assert.equal(claude, chatgpt.replace('Use the Software Factory connector.', 'Use the software-factory MCP server.').replace('You only plan:', `${prototype}You only plan:`));
  assert.ok(ticketConversation('app', 'T-5', undefined, [], 'claude_code').endsWith(`dashboard. ${prototype}You only plan: you do not start, review or approve jobs.`));
  assert.ok(!ticketConversation('app', 'T-5').includes('prototype'));
});

test('dashboard setup: the action checks apply to the setup POSTs; exact arguments, results and error mapping; the pages refresh', async () => {
  const fake = fakeActions({ branch: 'T-5-ticket-t-5', state: 'working', check_after_minutes: 15 });
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  await withDashboard('dash-setup-posts', fake, async (dashboard) => {
    const base = dashboard.url;
    const port = Number(base.port);
    // Origin, content type, body bounds and JSON: as for the job actions.
    for (const path of ['api/workspaces', 'api/tickets', 'api/workspaces/app/remove', 'api/tickets/app/T-5/start', 'api/tickets/app/T-5/owner']) {
      assert.deepEqual(error(await act(base, path, {}, { headers: { origin: `http://localhost:${port}` } })), { status: 403, code: 'invalid_origin' }, path);
      assert.deepEqual(error(await act(base, path, {}, { headers: { origin: '' } })), { status: 403, code: 'invalid_origin' }, path);
      assert.deepEqual(error(await act(base, path, {}, { headers: { 'content-type': 'text/plain' } })), { status: 415, code: 'unsupported_media_type' }, path);
      assert.deepEqual(error(await act(base, path, undefined, { body: '{' })), { status: 400, code: 'invalid_json' }, path);
      assert.deepEqual(error(await act(base, path, undefined, { body: 'x'.repeat(MAX_ACTION_BODY_BYTES + 1) })), { status: 413, code: 'body_too_large' }, path);
    }
    const bad: Array<[string, string]> = [
      ['api/workspaces', '{}'], ['api/workspaces', '{"name":"app"}'], ['api/workspaces', '{"name":"app","path":1}'], ['api/workspaces', '{"name":"app","path":"/x","work":"/y"}'], ['api/workspaces', '{"name":"app","path":"/x","handoff":"on"}'], ['api/workspaces', '{"name":"app","path":"/x","handoff":null}'], ['api/workspaces', '[]'], ['api/workspaces', 'null'],
      ['api/tickets', '{}'], ['api/tickets', '{"workspace":"app","ticket":"T-1","title":"t"}'], ['api/tickets', '{"workspace":"app","ticket":"T-1","title":"t","request":null}'], ['api/tickets', '{"workspace":"app","ticket":"T-1","title":"t","request":"r","base":"main"}'],
      ['api/workspaces/app/remove', '{"force":true}'], ['api/workspaces/app/remove', '[]'],
      ['api/tickets/app/T-5/start', '{"now":true}'], ['api/tickets/app/T-5/start', '[]'], ['api/tickets/app/T-5/start', 'null'],
      // The Context owner: one of the two names, in New ticket and in the ticket page's switch.
      ['api/tickets', '{"workspace":"app","ticket":"T-1","title":"t","request":"r","owner":"claude"}'], ['api/tickets', '{"workspace":"app","ticket":"T-1","title":"t","request":"r","owner":null}'],
      ['api/tickets/app/T-5/owner', '{}'], ['api/tickets/app/T-5/owner', '{"owner":"claude"}'], ['api/tickets/app/T-5/owner', '{"owner":null}'], ['api/tickets/app/T-5/owner', '{"owner":"chatgpt","now":true}'], ['api/tickets/app/T-5/owner', '[]'],
    ];
    for (const [path, text] of bad) {
      const reply = await act(base, path, undefined, { body: text });
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, `${path} ${text}`);
    }
    assert.deepEqual(setup.calls, []);
    assert.deepEqual(fake.calls, []);

    // Exact arguments and results; every change refreshes the open pages' workspaces and tickets.
    const stream = await openStream(new URL('api/stream', base));
    assert.deepEqual((await stream.next('workspaces')).workspaces.map((row: { name: string }) => row.name), ['app']);
    assert.equal((await stream.next('tickets')).tickets[0].ticket, 'T-5');
    assert.deepEqual(result(await act(base, 'api/workspaces', { name: 'web', path: '/srv/web' })), { name: 'web', path: '/srv/web', liveJobs: 0, problem: null, handoff: null, color: 'purple', app: 'web', description: null, derived_description: null, digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
    assert.deepEqual(setup.calls.at(-1), ['addWorkspace', 'web', '/srv/web']);
    await stream.next('workspaces');
    await stream.next('tickets');
    // The workspace's own hand-over setting (SF-083).
    assert.deepEqual(result(await act(base, 'api/workspaces', { name: 'web', path: '/srv/web', handoff: 'off' })), { name: 'web', path: '/srv/web', liveJobs: 0, problem: null, handoff: 'off', color: 'purple', app: 'web', description: null, derived_description: null, digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
    assert.deepEqual(setup.calls.at(-1), ['addWorkspace', 'web', '/srv/web', { handoff: 'off' }]);
    await stream.next('workspaces');
    await stream.next('tickets');
    // The workspace's colour on the board (SF-084): one of the palette; anything else is a 400.
    assert.deepEqual(result(await act(base, 'api/workspaces', { name: 'web', path: '/srv/web', color: 'olive' })), { name: 'web', path: '/srv/web', liveJobs: 0, problem: null, handoff: null, color: 'olive', app: 'web', description: null, derived_description: null, digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
    assert.deepEqual(setup.calls.at(-1), ['addWorkspace', 'web', '/srv/web', { color: 'olive' }]);
    const pink = await act(base, 'api/workspaces', { name: 'web', path: '/srv/web', color: 'pink' });
    assert.equal(pink.status, 400);
    assert.match(JSON.parse(pink.body).error.message, /"color"\?: "blue" \| "teal" \| "green" \| "olive" \| "orange" \| "red" \| "purple" \| "grey"/);
    assert.deepEqual(setup.calls.at(-1), ['addWorkspace', 'web', '/srv/web', { color: 'olive' }]);
    // The morning digest's fields (SF-103): description, app and digest, all optional.
    const digestFields = { description: 'The web front end.', app: 'shop', digest: { track: true, my_work: true } };
    assert.equal(result(await act(base, 'api/workspaces', { name: 'web', path: '/srv/web', ...digestFields })).name, 'web');
    assert.deepEqual(setup.calls.at(-1), ['addWorkspace', 'web', '/srv/web', digestFields]);
    for (const extra of [{ digest: { track: true } }, { app: 1 }, { digest: null }]) {
      assert.deepEqual(error(await act(base, 'api/workspaces', { name: 'web', path: '/srv/web', ...extra })), { status: 400, code: 'invalid_body' }, JSON.stringify(extra));
    }
    await stream.next('workspaces');
    await stream.next('tickets');
    setup.rows.workspaces = [...setup.rows.workspaces, workspaceRow('web')];
    await stream.next('workspaces');
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, 'api/workspaces/web/remove', {})), { removed: 'web' });
    assert.deepEqual(setup.calls.at(-1), ['removeWorkspace', 'web']);
    await stream.next('workspaces');
    const request = 'Please  keep "quotes",\nnew lines — ünïcödé 🚀 ';
    assert.deepEqual(result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-6', title: 'Six', request })), { workspace: 'app', ticket: 'T-6', path: '.software-factory/T-6.md', base: 'main' });
    assert.deepEqual(setup.calls.at(-1), ['createTicket', { workspace: 'app', ticket: 'T-6', title: 'Six', request }]);
    await stream.next('tickets');
    // New ticket's Context owner reaches the setup as chosen.
    assert.equal(result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-8', title: 'Eight', request, owner: 'claude_code' })).ticket, 'T-8');
    assert.deepEqual(setup.calls.at(-1), ['createTicket', { workspace: 'app', ticket: 'T-8', title: 'Eight', request, owner: 'claude_code' }]);
    await stream.next('tickets');
    // The ticket page's switch: the setup's call, the ticket's row with its new conversation, and every page refreshes.
    const switched = result(await act(base, 'api/tickets/app/T-5/owner', { owner: 'claude_code' }));
    assert.deepEqual(setup.calls.at(-1), ['setTicketOwner', 'app', 'T-5', 'claude_code']);
    assert.deepEqual([switched.ticket, switched.owner, switched.conversation], ['T-5', 'claude_code', { message: ticketConversation('app', 'T-5', undefined, [], 'claude_code'), url: null }]);
    await stream.next('tickets');
    const back = result(await act(base, 'api/tickets/app/T-5/owner', { owner: 'chatgpt' }));
    assert.deepEqual([back.owner, back.conversation.url], ['chatgpt', conversationUrl(ticketConversation('app', 'T-5'))]);
    await stream.next('tickets');
    // POST only; a bad name is an empty 404 before any call.
    const getOwner = await fetchRaw(new URL('api/tickets/app/T-5/owner', base));
    assert.deepEqual([getOwner.status, getOwner.headers.allow], [405, 'POST']);
    const calls = setup.calls.length;
    for (const path of ['api/tickets/App/T-5/owner', 'api/tickets/app/..%2FT-5/owner']) {
      assert.deepEqual([(await act(base, path, { owner: 'chatgpt' })).status, setup.calls.length], [404, calls], path);
    }
    assert.deepEqual(fake.calls, []);

    // Error mapping: the guards of the setup with their codes and messages.
    const mapping: Array<[string, string, number]> = [
      ['api/workspaces', 'workspace_exists', 409], ['api/workspaces', 'workspace_invalid', 400], ['api/workspaces', 'invalid_name', 400],
      ['api/workspaces/app/remove', 'workspace_busy', 409], ['api/workspaces/app/remove', 'workspace_not_found', 404],
      ['api/tickets', 'ticket_exists', 409], ['api/tickets', 'invalid_content', 400], ['api/tickets', 'job_active', 409],
      ['api/tickets/app/T-5/owner', 'job_active', 409], ['api/tickets/app/T-5/owner', 'task_not_found', 404],
    ];
    for (const [path, code, status] of mapping) {
      const failure = new FactoryError(code, `The ${code} message.`);
      fake.answer = failure;
      setup.answer = failure;
      const body = path === 'api/workspaces' ? { name: 'x', path: '/x' } : path === 'api/tickets' ? { workspace: 'app', ticket: 'T-7', title: 't', request: 'r' } : path.endsWith('/owner') ? { owner: 'chatgpt' } : {};
      const reply = await act(base, path, body);
      assert.equal(reply.status, status, `${path} ${code}`);
      assert.deepEqual(JSON.parse(reply.body), { ok: false, error: { code, message: `The ${code} message.` } });
    }
    stream.close();
  }, setup);
});

test('dashboard setup (SF-208): POST api/tickets/<ws>/<ticket>/chat saves and removes the planning chat link through the setup, refuses bad bodies and maps the setup\'s refusals; every page gets the tickets and the jobs', async () => {
  const fake = fakeActions();
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  await withDashboard('dash-setup-chat', fake, async (dashboard) => {
    const base = dashboard.url;
    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    for (const body of ['{}', '{"url":1}', '{"url":"https://chatgpt.com/c/x","now":true}', '[]', 'null']) {
      assert.deepEqual(error(await act(base, 'api/tickets/app/T-5/chat', undefined, { body })), { status: 400, code: 'invalid_body' }, body);
    }
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-5/chat', { url: 'https://chatgpt.com/c/one' })), { workspace: 'app', ticket: 'T-5', planning_chat: 'https://chatgpt.com/c/one' });
    assert.deepEqual(setup.calls.at(-1), ['setPlanningChat', 'app', 'T-5', 'https://chatgpt.com/c/one']);
    await stream.next('jobs');
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-5/chat', { url: null })), { workspace: 'app', ticket: 'T-5', planning_chat: null });
    assert.deepEqual(setup.calls.at(-1), ['setPlanningChat', 'app', 'T-5', null]);
    // POST only; a bad name is an empty 404 before any call.
    const get = await fetchRaw(new URL('api/tickets/app/T-5/chat', base));
    assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
    const calls = setup.calls.length;
    for (const path of ['api/tickets/App/T-5/chat', 'api/tickets/app/..%2FT-5/chat']) {
      assert.deepEqual([(await act(base, path, { url: null })).status, setup.calls.length], [404, calls], path);
    }
    for (const [code, status] of [['invalid_chat_link', 400], ['task_not_found', 404], ['invalid_ticket', 400]] as const) {
      setup.answer = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, 'api/tickets/app/T-5/chat', { url: 'https://evil.example/' });
      assert.equal(reply.status, status, code);
      assert.deepEqual(JSON.parse(reply.body), { ok: false, error: { code, message: `The ${code} message.` } });
    }
    assert.deepEqual(fake.calls, []);
    stream.close();
  }, setup);
});

const PLAN = '---\nticket: T-2\ntitle: Planned\nbase: feature/x\nscope: [src/**, test/a.test.ts, package.json]\nmay_touch: [package.json, .github/**]\nlands_after: [T-1, T-3, T-4, T-5, T-6, web/W-1]\n---\n\n# T-2: Planned\n\nDo it.\n';

test('dashboard ticket page (SF-081): the page payload of a skeleton and of a written plan, each dependency state, 404s and the method rules', async () => {
  const fake = fakeActions();
  const deps = [
    { workspace: 'app', ticket: 'T-1', state: 'merged' }, { workspace: 'app', ticket: 'T-3', state: 'pushed' }, { workspace: 'app', ticket: 'T-4', state: 'running' },
    { workspace: 'app', ticket: 'T-5', state: 'planned' }, { workspace: 'app', ticket: 'T-6', state: 'missing' }, { workspace: 'web', ticket: 'W-1', state: 'planned' },
  ] as const;
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-1', 'Skeleton'), { ...ticketRow('app', 'T-2', 'Planned', false), base: 'feature/x', lands_after: [...deps] }]);
  setup.texts.set('app/T-1', draftContent('T-1', 'Skeleton', 'main'));
  setup.texts.set('app/T-2', PLAN);
  await withDashboard('dash-ticket-page', fake, async (dashboard) => {
    const base = dashboard.url;
    const skeleton = JSON.parse((await fetchRaw(new URL('api/tickets/app/T-1/page', base))).body);
    assert.deepEqual(Object.keys(skeleton), ['ticket', 'task', 'check_automatic', 'plan', 'check', 'check_rounds', 'check_usd', 'check_usd_complete', 'check_round_list', 'history', 'plan_approved_at', 'queue', 'planner_session', 'prototypes']);
    assert.equal(skeleton.plan_approved_at, null);
    assert.deepEqual([skeleton.ticket.ticket, skeleton.ticket.draft, skeleton.ticket.conversation.message], ['T-1', true, ticketConversation('app', 'T-1')]);
    // SF-427: the file's modification time; without the automatic checks, check_automatic is false.
    assert.deepEqual(skeleton.task, { text: draftContent('T-1', 'Skeleton', 'main'), sha256: taskSha256(draftContent('T-1', 'Skeleton', 'main')), mtime: setup.mtime, jira_source: null });
    assert.equal(skeleton.check_automatic, false);
    // SF-427: size, kind and points (null without the key).
    assert.deepEqual(skeleton.plan, { starts_from: 'main', files: [], scoped: false, waits_for: [], size: 'medium', kind: 'change', points: null });
    // Without the Task checks there is no check; the queue is SF-071's; nothing recorded, the
    // fixture's job of T-1 read from the state directory. Without the dashboard's planner there is
    // no planner session, and without its prototypes folder no prototypes.
    assert.deepEqual([skeleton.check, skeleton.queue, skeleton.planner_session, skeleton.prototypes], [null, null, null, []]);
    assert.deepEqual(skeleton.history.map((entry: { kind: string; text: string }) => [entry.kind, entry.text]), [
      ['started', 'Started as a job (now: awaiting_review)'], ['note', 'Older steps were not recorded; they are known only from checks and jobs.'],
    ]);

    const planned = await fetchRaw(new URL('api/tickets/app/T-2/page', base));
    assert.equal(planned.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(planned.headers['content-security-policy'], CSP);
    const page = JSON.parse(planned.body);
    assert.deepEqual(page.plan, {
      starts_from: 'feature/x',
      files: [
        { path: 'src/**', sensitive: false }, { path: 'test/a.test.ts', sensitive: false }, { path: 'package.json', sensitive: true }, { path: '.github/**', sensitive: true },
      ],
      scoped: true,
      // SF-084's states, one per dependency; another workspace's ticket with its workspace.
      waits_for: [
        { ticket: 'T-1', state: 'merged', merged: true }, { ticket: 'T-3', state: 'pushed', merged: false }, { ticket: 'T-4', state: 'running', merged: false },
        { ticket: 'T-5', state: 'planned', merged: false }, { ticket: 'T-6', state: 'missing', merged: false }, { ticket: 'web/W-1', state: 'planned', merged: false },
      ],
      size: 'medium', kind: 'change', points: null,
    });

    // Not in the tickets list (a live job's ticket, an unknown one), bad names, a query, more
    // segments: an empty 404; POST is not a route of the page.
    const origin = `http://127.0.0.1:${base.port}`;
    for (const path of ['api/tickets/app/T-9/page', 'api/tickets/web/T-2/page', 'api/tickets/App/T-2/page', 'api/tickets/app/..%2FT-2/page', 'api/tickets/app/T-2/page?x=1', 'api/tickets/app/T-2/page/x']) {
      const missing = await fetchRaw(new URL(path, base));
      assert.deepEqual([missing.status, missing.body], [404, ''], path);
    }
    const posted = await fetchRaw(new URL('api/tickets/app/T-2/page', base), { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual([posted.status, posted.headers.allow], [405, 'GET']);
    // Without the dashboard's planner every planner path is an empty 404.
    for (const reply of [await fetchRaw(new URL('api/tickets/app/T-1/planner', base)), await act(base, 'api/tickets/app/T-1/planner', {}), await act(base, 'api/tickets/app/T-1/planner/stop', {}), await act(base, 'api/tickets/app/T-1/planner/discuss', {})]) {
      assert.deepEqual([reply.status, reply.body], [404, '']);
    }
    // A Task file the reader refuses answers the refusal.
    setup.texts.set('app/T-2', 'no front matter');
    setup.taskFile = async () => {
      throw new FactoryError('invalid_content', 'content must start with a front-matter block.');
    };
    assert.deepEqual(error(await fetchRaw(new URL('api/tickets/app/T-2/page', base))), { status: 400, code: 'invalid_content' });
    assert.deepEqual(setup.calls, []);
    assert.deepEqual(fake.calls, []);
  }, setup);
});

test('dashboard ticket planner: GET reads the ticket\'s planner session, POST starts it, POST .../planner/stop ends it, through the planner the dashboard is given; bodies, methods, names, the tickets list and the refusals; every page gets the tickets again', async () => {
  const store = await fixture('dash-planner');
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  setup.texts.set('app/T-5', draftContent('T-5', 'Five', 'main'));
  const calls: Array<[string, string, string]> = [];
  // The starts and stops: each tickets event reads the session too (its planner_waiting_since).
  const acts = (): Array<[string, string, string]> => calls.filter(([kind]) => kind !== 'session');
  const sessions = new Map<string, PlannerSession>();
  let refusal: FactoryError | undefined;
  const planner: DashboardPlanner = {
    async start(workspace, ticket) {
      calls.push(['start', workspace, ticket]);
      if (refusal !== undefined) {
        throw refusal;
      }
      const kept = sessions.get(`${workspace}/${ticket}`);
      if (kept !== undefined) {
        return { started: false, session: kept };
      }
      const session: PlannerSession = { workspace, ticket, name: `Planner ${workspace} ${ticket}`, id: 'id-1', pid: 4242, started_at: '2026-11-16T12:03:00.000Z' };
      sessions.set(`${workspace}/${ticket}`, session);
      return { started: true, session };
    },
    async session(workspace, ticket) {
      calls.push(['session', workspace, ticket]);
      return sessions.get(`${workspace}/${ticket}`);
    },
    async stop(workspace, ticket) {
      calls.push(['stop', workspace, ticket]);
      if (refusal !== undefined) {
        throw refusal;
      }
      const kept = sessions.get(`${workspace}/${ticket}`);
      sessions.delete(`${workspace}/${ticket}`);
      return kept;
    },
  };
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup, { planner });
  try {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-5/planner';
    const read = async (): Promise<Reply> => fetchRaw(new URL(path, base));
    const view = { name: 'Planner app T-5', started_at: '2026-11-16T12:03:00.000Z', link: null, result_of: null };
    // DP-1: none runs.
    const none = await read();
    assert.deepEqual([none.status, none.headers['content-type'], JSON.parse(none.body)], [200, 'application/json; charset=utf-8', { session: null, prototypes: [] }]);
    assert.deepEqual(calls, [['session', 'app', 'T-5']]);
    calls.length = 0;

    // DP-6: the transport checks, the bodies, the methods and the names, before any call.
    for (const post of [path, `${path}/stop`]) {
      assert.deepEqual(error(await act(base, post, {}, { headers: { origin: 'http://localhost' } })), { status: 403, code: 'invalid_origin' }, post);
      assert.deepEqual(error(await act(base, post, {}, { headers: { 'content-type': 'text/plain' } })), { status: 415, code: 'unsupported_media_type' }, post);
      const route = post.endsWith('/stop') ? 'ticket-planner-stop' : 'ticket-planner';
      for (const text of ['{"now":true}', '[]', 'null']) {
        const reply = await act(base, post, undefined, { body: text });
        assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, { code: 'invalid_body', message: `${route} expects {}; no other keys, no null.` }], `${post} ${text}`);
      }
    }
    for (const [method, target, allow] of [['PUT', path, 'GET, POST'], ['DELETE', path, 'GET, POST'], ['GET', `${path}/stop`, 'POST'], ['PUT', `${path}/stop`, 'POST']] as const) {
      const reply = await fetchRaw(new URL(target, base), { method });
      assert.deepEqual([reply.status, reply.headers.allow], [405, allow], `${method} ${target}`);
    }
    for (const name of ['api/tickets/App/T-5/planner', 'api/tickets/app/..%2FT-5/planner']) {
      for (const reply of [await fetchRaw(new URL(name, base)), await act(base, name, {}), await act(base, `${name}/stop`, {})]) {
        assert.deepEqual([reply.status, reply.body], [404, ''], name);
      }
    }
    const queried = await fetchRaw(new URL(`${path}?x=1`, base));
    assert.deepEqual([queried.status, queried.body], [404, '']);
    // DP-4: a start of a ticket the tickets list does not hold.
    const unlisted = await act(base, 'api/tickets/app/T-9/planner', {});
    assert.deepEqual([unlisted.status, unlisted.body], [404, '']);
    assert.deepEqual(calls, []);

    // DP-2: the start, then again with the session running; DP-1 and DP-7 while it runs.
    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, path, {})), { started: true, session: view });
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, path, {})), { started: false, session: view });
    await stream.next('tickets');
    assert.deepEqual(acts(), [['start', 'app', 'T-5'], ['start', 'app', 'T-5']]);
    assert.deepEqual(JSON.parse((await read()).body), { session: view, prototypes: [] });
    sessions.get('app/T-5')!.link = 'https://claude.ai/code/session_01Ab';
    const linked = { ...view, link: 'https://claude.ai/code/session_01Ab' };
    assert.deepEqual(JSON.parse((await read()).body), { session: linked, prototypes: [] });
    const page = JSON.parse((await fetchRaw(new URL('api/tickets/app/T-5/page', base))).body);
    assert.deepEqual(Object.keys(page).slice(-2), ['planner_session', 'prototypes']);
    assert.deepEqual(page.prototypes, []);
    assert.deepEqual(page.planner_session, linked);

    // DP-5: the refusals with their statuses.
    for (const [code, status] of [['planner_starting', 409], ['planning_copy_missing', 409], ['planning_copy_unsafe', 409], ['planning_copy_untrusted', 409], ['workspace_not_found', 404], ['planner_start_failed', 500]] as const) {
      refusal = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, path, {});
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [status, { ok: false, error: { code, message: `The ${code} message.` } }], code);
    }
    refusal = new FactoryError('planner_starting', 'The planner_starting message.');
    const busy = await act(base, `${path}/stop`, {});
    assert.deepEqual([busy.status, JSON.parse(busy.body)], [409, { ok: false, error: { code: 'planner_starting', message: 'The planner_starting message.' } }]);
    refusal = undefined;

    // DP-3: the stop, then again with none running; a ticket the tickets list does not hold too.
    calls.length = 0;
    assert.deepEqual(result(await act(base, `${path}/stop`, {})), { stopped: linked });
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, `${path}/stop`, {})), { stopped: null });
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-9/planner/stop', {})), { stopped: null });
    await stream.next('tickets');
    assert.deepEqual(acts(), [['stop', 'app', 'T-5'], ['stop', 'app', 'T-5'], ['stop', 'app', 'T-9']]);
    assert.deepEqual(JSON.parse((await read()).body), { session: null, prototypes: [] });
    assert.equal(JSON.parse((await fetchRaw(new URL('api/tickets/app/T-5/page', base))).body).planner_session, null);
    stream.close();
  } finally {
    await dashboard.close();
  }
});

test('dashboard ticket planner on a job\'s result: POST .../planner/discuss starts the session on the job\'s iteration only while the job waits for the user; a ticket without a job, names, bodies, methods and the refusals; the job payload\'s planner owner', async () => {
  const store = await fixture('dash-planner-discuss');
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  const calls: Array<[string, string, string, { iteration: number } | undefined]> = [];
  const sessions = new Map<string, PlannerSession>();
  let refusal: FactoryError | undefined;
  const planner: DashboardPlanner = {
    async start(workspace, ticket, result) {
      calls.push(['start', workspace, ticket, result]);
      if (refusal !== undefined) {
        throw refusal;
      }
      const kept = sessions.get(`${workspace}/${ticket}`);
      if (kept !== undefined) {
        return { started: false, session: kept };
      }
      const session: PlannerSession = { workspace, ticket, name: `Planner ${workspace} ${ticket}`, id: 'id-1', pid: 4242, started_at: '2026-11-16T12:03:00.000Z', result_of: result?.iteration };
      sessions.set(`${workspace}/${ticket}`, session);
      return { started: true, session };
    },
    session: async (workspace, ticket) => sessions.get(`${workspace}/${ticket}`),
    stop: async () => undefined,
  };
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup, { planner });
  try {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-1/planner/discuss';
    // RD-2: the methods, the names, a ticket without a job (before the body), the bodies.
    for (const method of ['GET', 'PUT']) {
      const reply = await fetchRaw(new URL(path, base), { method });
      assert.deepEqual([reply.status, reply.headers.allow], [405, 'POST'], method);
    }
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/planner', base), { method: 'PUT' })).headers.allow, 'GET, POST');
    for (const name of ['api/tickets/App/T-1/planner/discuss', 'api/tickets/app/..%2FT-1/planner/discuss', 'api/tickets/app/T-9/planner/discuss']) {
      for (const body of [{}, { now: true }]) {
        const reply = await act(base, name, body);
        assert.deepEqual([reply.status, reply.body], [404, ''], name);
      }
    }
    for (const text of ['{"now":true}', '[]', 'null']) {
      const reply = await act(base, path, undefined, { body: text });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, { code: 'invalid_body', message: 'ticket-planner-discuss expects {}; no other keys, no null.' }], text);
    }
    // A job that does not wait for the user: awaiting_review, and failed.
    const notWaiting = await act(base, path, {});
    assert.deepEqual([notWaiting.status, JSON.parse(notWaiting.body).error], [409, {
      code: 'invalid_state', message: 'The job is awaiting_review; Discuss the result needs a job that waits for the user (needs_human, ready_for_human_review or handed_over) or a pushed job that waits for its merge.',
    }]);
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-0/planner/discuss', {})), { status: 409, code: 'invalid_state' });
    assert.deepEqual(calls, []);

    // A waiting job: the start on its iteration, then the session that runs.
    const job = (await store.jobs.read('app', 'T-1'))!;
    await store.jobs.write({ ...job, state: 'needs_human', iteration: 1 });
    const view = { name: 'Planner app T-1', started_at: '2026-11-16T12:03:00.000Z', link: null, result_of: 1 };
    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    assert.deepEqual(result(await act(base, path, {})), { started: true, session: view });
    await stream.next('tickets');
    await store.jobs.write({ ...job, state: 'ready_for_human_review', iteration: 2 });
    assert.deepEqual(result(await act(base, path, {})), { started: false, session: view });
    await stream.next('tickets');
    assert.deepEqual(calls, [['start', 'app', 'T-1', { iteration: 1 }], ['start', 'app', 'T-1', { iteration: 2 }]]);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets/app/T-1/planner', base))).body), { session: view, prototypes: [] });
    stream.close();

    // The planner's refusals map as start's.
    for (const [code, status] of [['planner_starting', 409], ['planning_copy_missing', 409], ['planning_copy_unsafe', 409], ['planning_copy_untrusted', 409], ['workspace_not_found', 404], ['planner_start_failed', 500]] as const) {
      refusal = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, path, {});
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [status, { ok: false, error: { code, message: `The ${code} message.` } }], code);
    }
    refusal = undefined;

    // The job gone between the check and the call: job_not_found.
    const read = store.jobs.read.bind(store.jobs);
    let reads = 0;
    store.jobs.read = async (workspace, ticket) => ((reads += 1) === 1 ? read(workspace, ticket) : undefined);
    const vanished = await act(base, path, {});
    store.jobs.read = read;
    assert.deepEqual([vanished.status, JSON.parse(vanished.body).error], [404, { code: 'job_not_found', message: 'There is no job for app/T-1.' }]);

    // RD-3: the job payload's planner block says who plans the ticket.
    const ownerOf = async (): Promise<unknown> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).job.planner.owner;
    assert.equal(await ownerOf(), 'chatgpt');
    setup.rows.tickets.push({ ...ticketRow('app', 'T-1'), owner: 'claude_code' });
    assert.equal(await ownerOf(), 'claude_code');
  } finally {
    await dashboard.close();
  }
});

test('dashboard ticket prototypes: with the prototypes folder, the page payload and the planner GET list the ticket\'s prototypes newest first, as the payload\'s last key', async () => {
  const store = await fixture('dash-prototypes-list');
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  setup.texts.set('app/T-5', draftContent('T-5', 'Five', 'main'));
  const planner: DashboardPlanner = {
    start: async () => Promise.reject(new Error('not started here')),
    session: async () => undefined,
    stop: async () => undefined,
  };
  const root = join(store.state, 'planning', 'prototypes');
  const dir = join(root, 'app', 'T-5');
  await mkdir(dir, { recursive: true });
  const older = new Date('2026-11-18T09:00:00.000Z');
  const newer = new Date('2026-11-18T10:00:00.000Z');
  for (const [name, time] of [['export-states.html', older], ['layout.html', newer]] as const) {
    await writeFile(join(dir, name), `<p>${name}</p>`);
    await utimes(join(dir, name), time, time);
  }
  const listed = [{ name: 'layout.html', modified: newer.toISOString() }, { name: 'export-states.html', modified: older.toISOString() }];
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup, { planner, prototypes: root });
  try {
    const base = dashboard.url;
    const page = JSON.parse((await fetchRaw(new URL('api/tickets/app/T-5/page', base))).body);
    assert.deepEqual(Object.keys(page).slice(-2), ['planner_session', 'prototypes']);
    assert.deepEqual(page.prototypes, listed);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets/app/T-5/planner', base))).body), { session: null, prototypes: listed });
  } finally {
    await dashboard.close();
  }
});

test('dashboard ticket page (SF-081): Save posts the content and the sha256 read; the body checks, a body over 128 KB taken, the error mapping and the refresh', async () => {
  const fake = fakeActions();
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-2', 'Planned', false)]);
  setup.texts.set('app/T-2', PLAN);
  await withDashboard('dash-ticket-save', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-2/task';
    const sha256 = taskSha256(PLAN);
    assert.deepEqual(error(await act(base, path, { content: PLAN, sha256 }, { headers: { origin: 'http://localhost' } })), { status: 403, code: 'invalid_origin' });
    assert.deepEqual(error(await act(base, path, { content: PLAN, sha256 }, { headers: { 'content-type': 'text/plain' } })), { status: 415, code: 'unsupported_media_type' });
    assert.deepEqual(error(await act(base, path, undefined, { body: '{' })), { status: 400, code: 'invalid_json' });
    for (const text of ['{}', `{"content":"x"}`, `{"sha256":"x"}`, `{"content":null,"sha256":"x"}`, `{"content":"x","sha256":"y","force":true}`, '[]', 'null']) {
      const reply = await act(base, path, undefined, { body: text });
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, text);
      assert.match(JSON.parse(reply.body).error.message, /\{"content": string, "sha256": string\}/);
    }
    assert.deepEqual(error(await act(base, path, undefined, { body: 'x'.repeat(MAX_TASK_BODY_BYTES + 1) })), { status: 413, code: 'body_too_large' });
    assert.match(JSON.parse((await act(base, path, undefined, { body: 'x'.repeat(MAX_TASK_BODY_BYTES + 1) })).body).error.message, new RegExp(`at most ${MAX_TASK_BODY_BYTES} bytes`));
    for (const name of ['App', '-app']) {
      const reply = await act(base, `api/tickets/${name}/T-2/task`, { content: PLAN, sha256 });
      assert.deepEqual([reply.status, reply.body], [404, '']);
    }
    assert.deepEqual(setup.calls, []);

    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    // A Task file bigger than the job actions' 128 KB bound, within the Task file's own.
    const big = `${PLAN}${'x'.repeat(MAX_ACTION_BODY_BYTES + 1024)}\n`;
    assert.ok(Buffer.byteLength(big) < MAX_TASK_BYTES);
    assert.deepEqual(result(await act(base, path, { content: big, sha256 })), { path: '.software-factory/T-2.md', status: 'replaced', bytes: Buffer.byteLength(big), sha256: taskSha256(big) });
    assert.deepEqual(setup.calls, [['saveTask', 'app', 'T-2', big, sha256]]);
    // The new version (and the stale check) reaches every page.
    await stream.next('tickets');
    stream.close();

    for (const [code, status] of [['task_changed', 409], ['job_active', 409], ['invalid_content', 400], ['task_not_found', 404]] as const) {
      setup.answer = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, path, { content: PLAN, sha256 });
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [status, { ok: false, error: { code, message: `The ${code} message.` } }], code);
    }
    assert.deepEqual(fake.calls, []);
  }, setup);
});

test('dashboard ticket page (SF-081) through the real Setup: the history and the check of the page, Save over the version read, a stale sha256, an invalid file and a running job refused', async () => {
  const env = await newEnv('dash-ticket-real');
  const repo = await newRepo(env, 'dash-ticket-real-repo', true);
  await mkdir(env.state, { recursive: true });
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  let lock: Promise<unknown> = Promise.resolve();
  const setup = new Setup({
    configDir: env.config, jobs, history,
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work({ retireFinished: async () => assert.fail('nothing is retired here') }));
      lock = next;
      return next;
    },
  });
  const checks = new TaskChecks({ claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: env.state, configDir: env.config, worktreeRoot: join(env.state, 'worktrees'), resolve: (name) => resolveWorkspace(name, env.config) });
  const dashboard = await startDashboard(0, env.state, jobs, fakeActions(), setup, { checks });
  try {
    const base = dashboard.url;
    const pageOf = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/tickets/app/T-1/page', base))).body);
    await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r' });
    const skeleton = await pageOf();
    assert.deepEqual(skeleton.history.map((entry: { text: string }) => entry.text), ['Created by you']);
    assert.deepEqual([skeleton.check.check, skeleton.check.stale, skeleton.check.running], [null, false, false]);

    // Save over the version read: written, recorded, the page shows the new version.
    const plan = PLAN.replaceAll('T-2', 'T-1');
    assert.equal(result(await act(base, 'api/tickets/app/T-1/task', { content: plan, sha256: skeleton.task.sha256 })).sha256, taskSha256(plan));
    assert.equal(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), plan);
    const saved = await pageOf();
    assert.deepEqual({ ...saved.task, mtime: typeof saved.task.mtime }, { text: plan, sha256: taskSha256(plan), mtime: 'string', jira_source: null });
    assert.ok(!Number.isNaN(Date.parse(saved.task.mtime)));
    assert.deepEqual(saved.history.map((entry: { text: string }) => entry.text), ['Edited by you', 'Created by you']);
    // A checked plan: the check of this version; a save makes it stale.
    assert.deepEqual(saved.check_round_list, []);
    await new CheckStore(env.state).write({
      workspace: 'app', ticket: 'T-1', sha256: taskSha256(plan), commit: null, status: 'checked', error: null, model: 'm', cost_usd: 0.48,
      started_at: '2099-01-01T00:00:00.000Z', ended_at: '2099-01-01T00:01:00.000Z', output: { paraphrase: 'p', verdict: 'ready', files: [], findings: [] },
      mode: 'follow_up', follow_up_of: skeleton.task.sha256,
    });
    // An earlier round of the skeleton, recorded without a mode: full; Claude ready but its Codex part
    // not ready, so not ready. A failed one, cost unknown.
    await new CheckStore(env.state).write({
      workspace: 'app', ticket: 'T-1', sha256: skeleton.task.sha256, commit: null, status: 'checked', error: null, model: 'm', cost_usd: 0.5,
      started_at: '2098-12-31T00:00:00.000Z', ended_at: '2098-12-31T00:01:00.000Z', output: { paraphrase: 'p', verdict: 'ready', files: [], findings: [] },
      codex: {
        reason: 'r', status: 'checked', output: { paraphrase: 'p', verdict: 'not_ready', files: [], findings: [] }, error: null, model: null,
        tokens: { input: 0, cached_input: 0, output: 0 }, started_at: '2098-12-31T00:00:00.000Z', ended_at: '2098-12-31T00:01:00.000Z',
      },
    });
    await new CheckStore(env.state).write({
      workspace: 'app', ticket: 'T-1', sha256: 'f'.repeat(64), commit: null, status: 'failed', error: 'x', model: 'm', cost_usd: null,
      started_at: '2098-12-30T00:00:00.000Z', ended_at: '2098-12-30T00:01:00.000Z', output: null, mode: 'full',
    });
    const checked = await pageOf();
    assert.deepEqual([checked.check.check.output.verdict, checked.check.stale], ['ready', false]);
    // An older record (no executor, no effort): Claude's, of unknown effort.
    assert.equal(checked.history[0].text, 'Checked: ready · by Claude m, effort unknown · $0.48');
    // The rounds, newest first, each with its mode, verdict and cost.
    assert.equal(checked.check_rounds, 3);
    assert.deepEqual(checked.check_round_list, [
      { ended_at: '2099-01-01T00:01:00.000Z', mode: 'follow_up', verdict: 'ready', cost_usd: 0.48 },
      { ended_at: '2098-12-31T00:01:00.000Z', mode: 'full', verdict: 'not_ready', cost_usd: 0.5 },
      { ended_at: '2098-12-30T00:01:00.000Z', mode: 'full', verdict: 'failed', cost_usd: null },
    ]);

    // A stale sha256 (the skeleton's): refused, nothing written. An invalid file. A running job.
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/task', { content: `${plan}More.\n`, sha256: skeleton.task.sha256 })), { status: 409, code: 'task_changed' });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/task', { content: 'no front matter', sha256: taskSha256(plan) })), { status: 400, code: 'invalid_content' });
    const edited = `${plan}More.\n`;
    assert.equal(result(await act(base, 'api/tickets/app/T-1/task', { content: edited, sha256: taskSha256(plan) })).sha256, taskSha256(edited));
    assert.equal((await pageOf()).check.stale, true);
    await jobs.write({
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      state: 'working', iteration: 0, session_id: null, mr: null, created_at: '2026-11-05T10:00:00.000Z', updated_at: '2026-11-05T10:00:00.000Z',
    });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/task', { content: `${edited}Again.\n`, sha256: taskSha256(edited) })), { status: 409, code: 'job_active' });
    assert.equal(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), edited);
    // A ticket with a live job is not in the tickets list: no page.
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/page', base))).status, 404);
  } finally {
    await dashboard.close();
  }
});

test('dashboard Approve plan: POST .../plan-approve with a strict {sha256}, the token and the origin; the answer, the refusals mapped and the pages refreshed', async () => {
  const fake = fakeActions();
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-2', 'Planned', false)]);
  setup.texts.set('app/T-2', PLAN);
  await withDashboard('dash-plan-approve', fake, async (dashboard) => {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-2/plan-approve';
    const sha256 = taskSha256(PLAN);
    assert.deepEqual([(await fetchRaw(new URL(path, base))).status], [405]);
    assert.deepEqual(error(await act(base, path, { sha256 }, { headers: { origin: 'http://localhost' } })), { status: 403, code: 'invalid_origin' });
    assert.deepEqual(error(await act(base, path, { sha256 }, { headers: { 'content-type': 'text/plain' } })), { status: 415, code: 'unsupported_media_type' });
    // Without the token, or with a wrong one: nothing.
    const token = base.pathname.split('/')[2]!;
    const origin = `http://${base.hostname}:${base.port}`;
    for (const url of [`${origin}/${path}`, `${origin}/d/${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}/${path}`]) {
      const reply = await fetchRaw(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ sha256 }) });
      assert.deepEqual([reply.status, reply.body], [404, ''], url);
    }
    const proposal = 'b'.repeat(64);
    for (const text of [
      '{}', '{"sha256":null}', `{"sha256":"${sha256.toUpperCase()}"}`, `{"sha256":"${sha256.slice(1)}"}`, `{"sha256":"${sha256}0"}`, `{"sha256":"${sha256}","force":true}`, `["${sha256}"]`, 'null',
      // SF-379: the proposal id is a full lowercase sha256 too, never null, and only with the sha256.
      `{"sha256":"${sha256}","proposal_id":null}`, `{"sha256":"${sha256}","proposal_id":"${proposal.toUpperCase()}"}`, `{"sha256":"${sha256}","proposal_id":"${proposal.slice(1)}"}`,
      `{"proposal_id":"${proposal}"}`, `{"sha256":"${sha256}","proposal_id":5}`,
    ]) {
      const reply = await act(base, path, undefined, { body: text });
      assert.deepEqual(error(reply), { status: 400, code: 'invalid_body' }, text);
      assert.match(JSON.parse(reply.body).error.message, /plan-approve expects \{"sha256": <64 lowercase hexadecimal digits>, "proposal_id"\?: <64 lowercase hexadecimal digits>\}/);
    }
    assert.deepEqual((await act(base, 'api/tickets/App/T-2/plan-approve', { sha256 })).status, 404);
    assert.deepEqual(setup.calls, []);

    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    const approved = result(await act(base, path, { sha256 }));
    assert.deepEqual([approved.sha256, approved.recorded, typeof approved.approved_at], [sha256, true, 'string']);
    assert.deepEqual(setup.calls, [['approvePlan', 'app', 'T-2', sha256]]);
    // The History reaches every page.
    await stream.next('tickets');
    // With points (SF-379): the proposal id forwarded; the pages refreshed alike.
    result(await act(base, path, { sha256, proposal_id: proposal }));
    assert.deepEqual(setup.calls.at(-1), ['approvePlan', 'app', 'T-2', sha256, proposal]);
    await stream.next('tickets');
    stream.close();
    setup.answer = new FactoryError('plan_approval_receipt_failed', 'Points were saved.');
    assert.deepEqual(error(await act(base, path, { sha256, proposal_id: proposal })), { status: 500, code: 'plan_approval_receipt_failed' });
    setup.answer = undefined;
    for (const [code, status] of [['task_changed', 409], ['job_active', 409], ['task_draft', 409], ['task_not_found', 404], ['invalid_content', 400]] as const) {
      setup.answer = new FactoryError(code, `The ${code} message.`);
      const reply = await act(base, path, { sha256 });
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [status, { ok: false, error: { code, message: `The ${code} message.` } }], code);
    }
    assert.deepEqual(fake.calls, []);
  }, setup);
});

test('dashboard Approve plan through the real Setup: the revision shown once, its time on the page and in the History; stale, draft, missing, archived and live refused; CLI and page at once record one', async () => {
  const env = await newEnv('dash-plan-real');
  const repo = await newRepo(env, 'dash-plan-real-repo', true);
  await mkdir(env.state, { recursive: true });
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  let lock: Promise<unknown> = Promise.resolve();
  const setup = new Setup({
    configDir: env.config, jobs, history,
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work({ retireFinished: async () => assert.fail('nothing is retired here') }));
      lock = next;
      return next;
    },
  });
  const dashboard = await startDashboard(0, env.state, jobs, fakeActions(), setup);
  try {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-1/plan-approve';
    const pageOf = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/tickets/app/T-1/page', base))).body);
    const approvals = async (): Promise<string[]> => (await history.read('app', 'T-1')).filter((event) => event.kind === 'plan_approved').map((event) => event.sha256);
    await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r' });
    const skeletonText = await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8');
    // The skeleton: no plan to approve.
    const skeleton = await pageOf();
    assert.equal(skeleton.plan_approved_at, null);
    assert.deepEqual(error(await act(base, path, { sha256: skeleton.task.sha256 })), { status: 409, code: 'task_draft' });
    const plan = PLAN.replaceAll('T-2', 'T-1');
    result(await act(base, 'api/tickets/app/T-1/task', { content: plan, sha256: skeleton.task.sha256 }));
    const sha256 = taskSha256(plan);
    // The skeleton's sha256 is stale now: task_changed, nothing recorded.
    assert.deepEqual(error(await act(base, path, { sha256: skeleton.task.sha256 })), { status: 409, code: 'task_changed' });
    assert.deepEqual(await approvals(), []);
    // The page and the CLI's call at once, and the page twice: one receipt, one time.
    const [cli, page, again] = await Promise.all([setup.approvePlan('app', 'T-1'), act(base, path, { sha256 }).then(result), act(base, path, { sha256 }).then(result)]);
    assert.deepEqual([cli, page, again].map((answer) => answer.recorded).sort(), [false, false, true]);
    assert.equal(new Set([cli.approved_at, page.approved_at, again.approved_at]).size, 1);
    assert.deepEqual(await approvals(), [sha256]);
    const shown = await pageOf();
    assert.equal(shown.plan_approved_at, cli.approved_at);
    assert.deepEqual(shown.history.slice(0, 2).map((entry: { text: string }) => entry.text), [`Plan approved by you (${sha256.slice(0, 12)})`, 'Edited by you']);
    // An approved revision that is stale now is still refused; the new revision is not approved yet.
    const edited = `${plan}More.\n`;
    await writeFile(join(repo, '.software-factory', 'T-1.md'), edited);
    assert.deepEqual(error(await act(base, path, { sha256 })), { status: 409, code: 'task_changed' });
    assert.equal((await pageOf()).plan_approved_at, null);
    // A reviewed revision replaced by a skeleton: task_changed (the page's Reload), not task_draft.
    await writeFile(join(repo, '.software-factory', 'T-1.md'), skeletonText);
    assert.deepEqual(error(await act(base, path, { sha256: taskSha256(edited) })), { status: 409, code: 'task_changed' });
    assert.deepEqual(error(await act(base, path, { sha256: taskSha256(skeletonText) })), { status: 409, code: 'task_draft' });
    await writeFile(join(repo, '.software-factory', 'T-1.md'), edited);
    assert.equal(result(await act(base, path, { sha256: taskSha256(edited) })).recorded, true);
    assert.deepEqual(await approvals(), [sha256, taskSha256(edited)]);
    // A live job, a paused one too: job_active, before the revision is read.
    for (const state of ['working', 'paused'] as const) {
      await jobs.write({
        workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0,
        state, iteration: 0, session_id: null, mr: null, created_at: '2026-11-05T10:00:00.000Z', updated_at: '2026-11-05T10:00:00.000Z',
        ...(state === 'paused' ? { paused: { from: 'working', step: 'turn', at: '2026-11-05T10:00:00.000Z' } } : {}),
      });
      assert.deepEqual(error(await act(base, path, { sha256: taskSha256(edited) })), { status: 409, code: 'job_active' }, state);
    }
    await rm(jobs.dir('app', 'T-1'), { recursive: true });
    // Archived: the active file is gone; a missing ticket alike.
    await setup.archiveTicket('app', 'T-1');
    assert.deepEqual(error(await act(base, path, { sha256: taskSha256(edited) })), { status: 404, code: 'task_not_found' });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-404/plan-approve', { sha256 })), { status: 404, code: 'task_not_found' });
    assert.deepEqual(await approvals(), [sha256, taskSha256(edited)]);
  } finally {
    await dashboard.close();
  }
});

// SF-379: a ready check of T-1's Task text as it is in repo now (its images and builds_on chain as
// now), stored as a check stores one, proposing points (null: split advice) at the given end; its id.
async function proposeAt(state: string, repo: string, points: TaskPoints | null, reason = 'Two modules and their tests.', at = new Date().toISOString()): Promise<string | null> {
  const task = await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8');
  const sha256 = await currentCheckSha256({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-1', task);
  const id = points === null ? null : proposalId(sha256, at, points, reason);
  await new CheckStore(state).write({
    workspace: 'app', ticket: 'T-1', sha256, commit: null, status: 'checked', output: { paraphrase: 'Ready.', findings: [], files: [], verdict: 'ready' }, error: null, model: null, cost_usd: null,
    started_at: at, ended_at: at, points_proposal: { points, split: points === null, reason, sha256: taskSha256(task), proposal_id: id },
  });
  return id;
}

test('dashboard Approve plan and N points (SF-379) through the real Setup: points written before the closing --- (CRLF, at EOF), edited then approved; stale text, images, chain and estimates, explicit points, paused jobs, a failed save and a lost receipt; Setup and page at once (the real CLI: commands.test.ts)', async () => {
  const env = await newEnv('dash-plan-points');
  const repo = await newRepo(env, 'dash-plan-points-repo', true);
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({
    schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
    history: [{ mode: 'workflow', revision: 1, at: '2026-12-12T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T09:00:00.000Z', 'C-2@2026-12-12T09:00:00.000Z'] }],
  }));
  const jobs = new JobStore(env.state);
  // A history whose plan_approved append can be made to fail (the receipt).
  let failReceipt = false;
  class FlakyHistory extends TicketHistory {
    override async appendLine(...args: Parameters<TicketHistory['appendLine']>): ReturnType<TicketHistory['appendLine']> {
      if (failReceipt && args[2].kind === 'plan_approved') {
        throw new Error('the disk is full');
      }
      return super.appendLine(...args);
    }
  }
  const history = new FlakyHistory(env.state);
  let lock: Promise<unknown> = Promise.resolve();
  const setup = new Setup({
    configDir: env.config, jobs, history,
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work({ retireFinished: async () => assert.fail('nothing is retired here') }));
      lock = next;
      return next;
    },
  });
  const dashboard = await startDashboard(0, env.state, jobs, fakeActions(), setup);
  const file = join(repo, '.software-factory', 'T-1.md');
  const plan = (front = '', body = 'Do it.'): string => `---\nticket: T-1\ntitle: One\nbase: main\n${front}---\n\n# T-1: One\n\n${body}\n`;
  const events = async (): Promise<string[][]> => (await history.read('app', 'T-1')).map((event) => [event.kind, event.sha256]);
  try {
    const base = dashboard.url;
    const path = 'api/tickets/app/T-1/plan-approve';
    const approve = async (text: string, proposal: string | null): Promise<Reply> => act(base, path, proposal === null ? { sha256: taskSha256(text) } : { sha256: taskSha256(text), proposal_id: proposal });
    await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r' });
    // Refused with task_changed, the Task file as it was and nothing new in the History.
    const refused = async (text: string, proposal: string | null, why: string, expected: { status: number; code: string } = { status: 409, code: 'task_changed' }): Promise<void> => {
      const before = await events();
      assert.deepEqual(error(await approve(text, proposal)), expected, why);
      assert.equal(await readFile(file, 'utf8'), text, why);
      assert.deepEqual(await events(), before, why);
    };

    // An explicit points key, an empty one too, suppresses the proposal; plan only still approves.
    for (const front of ['points: 3\n', 'points:\n']) {
      await writeFile(file, plan(front));
      await refused(plan(front), await proposeAt(env.state, repo, 5), front);
    }
    assert.equal(result(await approve(plan('points:\n'), null)).recorded, true);

    // A proposal of another text: the raw sha256 is stale.
    await writeFile(file, plan());
    const ofFirst = await proposeAt(env.state, repo, 5);
    await writeFile(file, plan('', 'Do it twice.'));
    await refused(plan('', 'Do it twice.'), ofFirst, 'stale text');
    // A replaced estimate of the same text: the old id is stale, the new one counts.
    const replaced = await proposeAt(env.state, repo, 8, 'Three modules.', '2026-12-01T10:00:00.000Z');
    const replacing = await proposeAt(env.state, repo, 8, 'Three modules.', '2026-12-01T10:05:00.000Z');
    assert.notEqual(replaced, replacing);
    await refused(plan('', 'Do it twice.'), replaced, 'replaced estimate');
    // Split advice has no id: nothing to approve with points.
    assert.equal(await proposeAt(env.state, repo, null, 'Too big for one job.'), null);
    await refused(plan('', 'Do it twice.'), 'd'.repeat(64), 'split advice');

    // A paused job, as a live one: job_active before anything is read.
    await writeFile(file, plan());
    const paused = await proposeAt(env.state, repo, 5);
    await jobs.write({
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      state: 'paused', iteration: 0, session_id: null, mr: null, created_at: '2026-11-05T10:00:00.000Z', updated_at: '2026-11-05T10:00:00.000Z', paused: { from: 'working', step: 'turn', at: '2026-11-05T10:00:00.000Z' },
    });
    await refused(plan(), paused, 'paused job', { status: 409, code: 'job_active' });
    await rm(jobs.dir('app', 'T-1'), { recursive: true });

    // A changed image the Task refers to: the check sha256 is another one now.
    const png = (tail: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);
    await setup.addAttachment('app', 'T-1', png('one'), '1.png');
    await writeFile(file, plan('', 'See ![the page](T-1/1.png).'));
    const ofImage = await proposeAt(env.state, repo, 5);
    await writeFile(join(repo, '.software-factory', 'T-1', '1.png'), png('two'));
    await refused(plan('', 'See ![the page](T-1/1.png).'), ofImage, 'stale image');
    // A changed Task it builds on: the chain lines changed.
    await writeFile(join(repo, '.software-factory', 'T-0.md'), '---\nticket: T-0\ntitle: Zero\nbase: main\n---\n\n# T-0: Zero\n\nFirst.\n');
    await writeFile(file, plan('builds_on: T-0\n'));
    const ofChain = await proposeAt(env.state, repo, 5);
    await writeFile(join(repo, '.software-factory', 'T-0.md'), '---\nticket: T-0\ntitle: Zero\nbase: main\n---\n\n# T-0: Zero\n\nFirst, changed.\n');
    await refused(plan('builds_on: T-0\n'), ofChain, 'stale chain');

    // A save that fails (an image the Task refers to is missing): nothing approved, nothing written.
    await writeFile(file, plan('', 'See ![gone](T-1/9.png).'));
    await refused(plan('', 'See ![gone](T-1/9.png).'), await proposeAt(env.state, repo, 5), 'failed save', { status: 400, code: 'attachment_missing' });

    // CRLF: a direct Setup call and the page's at once over the same proposal; one writes and approves.
    const crlf = plan().replaceAll('\n', '\r\n');
    await writeFile(file, crlf);
    const five = (await proposeAt(env.state, repo, 5))!;
    const [cli, page] = await Promise.all([setup.approvePlan('app', 'T-1', taskSha256(crlf), five).catch((refusal: FactoryError) => refusal), approve(crlf, five)]);
    const outcomes = [cli instanceof FactoryError ? cli.code : 'approved', page.status === 200 ? 'approved' : error(page).code];
    assert.deepEqual([...outcomes].sort(), ['approved', 'task_changed'], outcomes.join(', '));
    const winner = cli instanceof FactoryError ? result(page) : cli;
    const written = await readFile(file, 'utf8');
    assert.equal(written, crlf.replace('base: main\r\n---\r\n', 'base: main\r\npoints: 5\r\n---\r\n'));
    assert.equal(taskPoints(parseFrontMatter(written)!), 5);
    assert.deepEqual([winner.sha256, winner.recorded], [taskSha256(written), true]);
    assert.deepEqual((await events()).slice(-2), [['edited', taskSha256(written)], ['plan_approved', taskSha256(written)]]);
    // The check of the old text no longer counts for the new one: no proposal, the old sha256 stale.
    assert.equal(await new CheckStore(env.state).read('app', 'T-1', await currentCheckSha256({ name: 'app', readCheckout: repo, workCheckout: repo }, 'T-1', written)), undefined);
    await refused(written, five, 'after approval');
    assert.deepEqual(error(await approve(crlf, null)), { status: 409, code: 'task_changed' });
    // A current plan-only repeat keeps the first time.
    assert.deepEqual(result(await approve(written, null)), { sha256: taskSha256(written), approved_at: winner.approved_at, recorded: false });

    // The closing --- at the end of the file: the points line before it, ending as the line before.
    const eof = '---\nticket: T-1\ntitle: One\nbase: main\n---';
    await writeFile(file, eof);
    assert.equal(result(await approve(eof, await proposeAt(env.state, repo, 5))).recorded, true);
    assert.equal(await readFile(file, 'utf8'), '---\nticket: T-1\ntitle: One\nbase: main\npoints: 5\n---');

    // A lost receipt: the points are saved, plan_approval_receipt_failed (500) with its message; an
    // old-revision retry is stale, a fresh plan-only approval of the saved revision records it.
    await writeFile(file, plan('', 'Once more.'));
    const lost = await proposeAt(env.state, repo, 5);
    failReceipt = true;
    const receipt = await approve(plan('', 'Once more.'), lost);
    failReceipt = false;
    assert.deepEqual([receipt.status, JSON.parse(receipt.body).error], [500, {
      code: 'plan_approval_receipt_failed', message: 'Points were saved. The plan approval could not be recorded. Read the saved revision and approve the plan again.',
    }]);
    const saved = await readFile(file, 'utf8');
    assert.equal(saved, plan('points: 5\n', 'Once more.'));
    assert.deepEqual((await events()).at(-1), ['edited', taskSha256(saved)]);
    assert.deepEqual(error(await approve(plan('', 'Once more.'), lost)), { status: 409, code: 'task_changed' });
    assert.equal(result(await approve(saved, null)).recorded, true);
    assert.deepEqual((await events()).at(-1), ['plan_approved', taskSha256(saved)]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard images (SF-064) through the real Setup: upload by bytes, the type, size, count and name rules, the image served, removal, the guard, the payload and the first message', async () => {
  const env = await newEnv('dash-images');
  const repo = await newRepo(env, 'dash-images-repo', true);
  await mkdir(env.state, { recursive: true });
  const jobs = new JobStore(env.state);
  let lock: Promise<unknown> = Promise.resolve();
  const setup = new Setup({
    configDir: env.config, jobs,
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work({ retireFinished: async () => assert.fail('nothing is retired here') }));
      lock = next;
      return next;
    },
  });
  const dashboard = await startDashboard(0, env.state, jobs, fakeActions(), setup);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png')]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  try {
    const base = dashboard.url;
    const origin = `http://127.0.0.1:${base.port}`;
    const upload = (path: string, body: Buffer, headers: Record<string, string> = {}): Promise<Reply> =>
      fetchRaw(new URL(path, base), { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream', ...headers }, body });
    const dir = join(repo, '.software-factory', 'T-1');
    // No Task file: task_not_found (404).
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG)), { status: 404, code: 'task_not_found' });
    await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'See the screenshot.' });

    // Uploads: without a name the next number, with one as given; the answer {name, bytes, type}.
    assert.deepEqual(result(await upload('api/tickets/app/T-1/attachments', PNG)), { name: '1.png', bytes: PNG.length, type: 'image/png' });
    assert.deepEqual(result(await upload('api/tickets/app/T-1/attachments?name=2.jpg', JPEG)), { name: '2.jpg', bytes: JPEG.length, type: 'image/jpeg' });
    assert.deepEqual(await readFile(join(dir, '1.png')), PNG);
    // A non-image renamed .png, a name with another extension, names that leave the folder.
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments?name=fake.png', Buffer.from('not an image'))), { status: 400, code: 'attachment_type' });
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments?name=x.jpg', PNG)), { status: 400, code: 'invalid_name' });
    for (const name of ['../T-1.md', '..%2FT-1.png', 'a/b.png', '%2Fetc%2Fx.png', '.x.png']) {
      assert.deepEqual(error(await upload(`api/tickets/app/T-1/attachments?name=${name}`, PNG)), { status: 400, code: 'invalid_name' }, name);
    }
    // At most 5 MB: the body's bound answers attachment_too_large (413), declared or streamed.
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', big)), { status: 413, code: 'attachment_too_large' });
    assert.deepEqual(error(await fetchRaw(new URL('api/tickets/app/T-1/attachments', base), { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream' }, body: big, chunk: 1024 * 1024 })), { status: 413, code: 'attachment_too_large' });
    // The transport checks: Origin, the content type (not JSON), the method, the query, the names in the path.
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG, { origin: 'http://127.0.0.1:1' })), { status: 403, code: 'invalid_origin' });
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG, { 'content-type': 'application/json' })), { status: 415, code: 'unsupported_media_type' });
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG, { 'content-type': 'image/png' })), { status: 415, code: 'unsupported_media_type' });
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/attachments', base))).status, 405);
    assert.equal((await upload('api/tickets/app/T-1/attachments?name=a.png&name=b.png', PNG)).status, 404);
    assert.equal((await upload('api/tickets/app/T-1/attachments?other=1', PNG)).status, 404);
    assert.equal((await upload('api/tickets/App/T-1/attachments', PNG)).status, 404);
    assert.deepEqual(error(await upload('api/tickets/app/archive/attachments', PNG)), { status: 400, code: 'invalid_ticket' });
    assert.deepEqual((await readdir(dir)).sort(), ['1.png', '2.jpg']);

    // Served with the type its bytes tell and nosniff; a missing one, a bad name.
    const served = await fetchRaw(new URL('api/tickets/app/T-1/attachments/2.jpg', base));
    assert.deepEqual([served.status, served.headers['content-type'], served.headers['x-content-type-options'], served.raw], [200, 'image/jpeg', 'nosniff', JPEG]);
    assert.equal(served.headers['content-security-policy'], CSP);
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/attachments/9.png', base))).status, 404);
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/attachments/1.png?x=1', base))).status, 404);
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-9/attachments/1.png', base))).status, 404);
    assert.deepEqual(error(await fetchRaw(new URL('api/tickets/app/T-1/attachments/1.txt', base))), { status: 400, code: 'invalid_name' });
    await writeFile(join(dir, '5.png'), 'renamed text');
    assert.deepEqual(error(await fetchRaw(new URL('api/tickets/app/T-1/attachments/5.png', base))), { status: 400, code: 'attachment_type' });

    // The payload lists the images (the renamed text file is none) and the first message names them.
    const row = JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).tickets[0];
    assert.deepEqual(row.attachments, [{ name: '1.png', bytes: PNG.length, type: 'image/png' }, { name: '2.jpg', bytes: JPEG.length, type: 'image/jpeg' }]);
    assert.equal(row.conversation.message, ticketConversation('app', 'T-1', 'See the screenshot.', ['1.png', '2.jpg']));
    assert.ok(row.conversation.message.includes('The ticket has images: 1.png, 2.jpg. Read each with read_attachment (workspace "app", ticket "T-1", name). In the Task file, refer to the images the Task needs as ![what it shows](T-1/<name>). You only plan'));

    // At most 10 per ticket: attachment_limit (409).
    for (let index = 0; index < 8; index += 1) {
      result(await upload('api/tickets/app/T-1/attachments', PNG));
    }
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG)), { status: 409, code: 'attachment_limit' });

    // Remove: POST with {}; a missing one is attachment_missing; the body is checked.
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-1/attachments/1.png/remove', {})), { name: '1.png' });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/attachments/1.png/remove', {})), { status: 400, code: 'attachment_missing' });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/attachments/2.jpg/remove', { name: 'x' })), { status: 400, code: 'invalid_body' });
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/attachments/..png/remove', {})), { status: 400, code: 'invalid_name' });
    assert.equal((await fetchRaw(new URL('api/tickets/app/T-1/attachments/2.jpg/remove', base))).status, 405);
    // The gap is not reused: after 5.png (the renamed text) the uploads were 6.png to 13.png.
    assert.equal(result(await upload('api/tickets/app/T-1/attachments', PNG)).name, '14.png');

    // The guard: a running job refuses both, a paused one does not.
    const jobOf = (state: 'working' | 'paused') => ({
      workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      state, iteration: 0, session_id: null, mr: null, created_at: '2026-11-05T10:00:00.000Z', updated_at: '2026-11-05T10:00:00.000Z',
    });
    await jobs.write(jobOf('working'));
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/attachments/2.jpg/remove', {})), { status: 409, code: 'job_active' });
    assert.deepEqual(error(await upload('api/tickets/app/T-1/attachments', PNG)), { status: 409, code: 'job_active' });
    await jobs.write(jobOf('paused'));
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-1/attachments/2.jpg/remove', {})), { name: '2.jpg' });
  } finally {
    await dashboard.close();
  }
});

test('dashboard images (SF-064): the upload reaches the setup with its bytes and name, and the pages refresh', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-1')]);
  await withDashboard('dash-images-fake', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const stream = await openStream(new URL('api/stream', base));
    try {
      await stream.next('tickets');
      const origin = `http://127.0.0.1:${base.port}`;
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const reply = await fetchRaw(new URL('api/tickets/app/T-1/attachments?name=1.png', base), { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream' }, body: bytes });
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(setup.calls.at(-1), ['addAttachment', 'app', 'T-1', bytes.toString('hex'), '1.png']);
      await stream.next('tickets');
      await fetchRaw(new URL('api/tickets/app/T-1/attachments', base), { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream' }, body: bytes });
      assert.deepEqual(setup.calls.at(-1), ['addAttachment', 'app', 'T-1', bytes.toString('hex'), null]);
      assert.equal((await act(base, 'api/tickets/app/T-1/attachments/1.png/remove', {})).status, 200);
      assert.deepEqual(setup.calls.at(-1), ['removeAttachment', 'app', 'T-1', '1.png']);
    } finally {
      stream.close();
    }
  }, setup);
});

test('dashboard setup end to end: a workspace from the page, a ticket draft, the Task file over MCP, the User starts the job from the page', async () => {
  const env = await newEnv('dash-setup-e2e');
  // The registry starts empty: the page registers the checkout.
  const repo = await newRepo(env, 'dash-setup-repo', true);
  await runCli(env, ['workspace', 'remove', 'app']);
  await script(env, [{ write: { 'README.md': 'hello world\n' }, text: '# Report: T-1, iteration 1\n\n## Done\nChanged.' }]);
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workspaces', base))).body), { workspaces: [], handoff_default: 'off', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } });
    const stream = await openStream(new URL('api/stream', base));
    assert.deepEqual((await stream.next('workspaces')).workspaces, []);
    assert.deepEqual((await stream.next('tickets')).tickets, []);

    // Add: the CLI's rules and texts, then the registry the CLI reads.
    const missing = await act(base, 'api/workspaces', { name: 'app', path: join(temp, 'nowhere') });
    assert.deepEqual(JSON.parse(missing.body), { ok: false, error: { code: 'workspace_invalid', message: 'The path does not exist.' } });
    const row = { name: 'app', path: repo, liveJobs: 0, problem: null, handoff: 'off', color: 'teal', app: 'app', description: null, derived_description: 'hello', digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null };
    assert.deepEqual(result(await act(base, 'api/workspaces', { name: 'app', path: repo, handoff: 'off' })), row);
    assert.deepEqual((await stream.next('workspaces')).workspaces, [row]);
    assert.deepEqual((await loadRegistry(env.config)).workspaces, { app: { read_checkout: repo, handoff: 'off' } });
    const listed = await runCli(env, ['workspace', 'list']);
    assert.match(listed.stdout, new RegExp(`^app\\n  checkout: ${repo}\\n  hand-over: off \\(this workspace\\)$`, 'm'));
    assert.deepEqual(error(await act(base, 'api/workspaces', { name: 'app', path: repo })), { status: 409, code: 'workspace_exists' });

    // The digest's times: a partial body changes only its keys; a bad list is refused and changes
    // nothing; the workspaces event carries the new settings.
    assert.deepEqual(result(await act(base, 'api/digest-settings', { times: ['12:00', '08:30'] })), { times: ['08:30', '12:00'], weekdays_only: true, language: 'English' });
    assert.deepEqual((await stream.next('workspaces', (data) => data.digest.times.length === 2)).digest, { times: ['08:30', '12:00'], weekdays_only: true, language: 'English' });
    assert.deepEqual(result(await act(base, 'api/digest-settings', { weekdays_only: false })), { times: ['08:30', '12:00'], weekdays_only: false, language: 'English' });
    for (const times of [[], ['01:00', '02:00', '03:00', '04:00', '05:00'], ['08:00', '08:00'], ['24:00']]) {
      assert.deepEqual(error(await act(base, 'api/digest-settings', { times })), { status: 400, code: 'invalid_digest_settings' }, JSON.stringify(times));
    }
    assert.deepEqual((await loadRegistry(env.config)).digest, { times: ['08:30', '12:00'], weekdays_only: false });

    // A ticket skeleton: the exact file without the user's words; the words are in the
    // conversation's first message; a second ticket is refused.
    const words = 'Say hello world in the README.';
    const created = result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-1', title: 'Change README', request: words }));
    assert.deepEqual(created, { workspace: 'app', ticket: 'T-1', path: '.software-factory/T-1.md', base: 'main', planning_source: 'planner' });
    assert.equal(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), draftContent('T-1', 'Change README', 'main'));
    assert.doesNotMatch(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), /hello world/);
    const tickets = (await stream.next('tickets', (data) => data.tickets.length === 1)).tickets;
    assert.deepEqual([tickets[0].ticket, tickets[0].draft, tickets[0].request, tickets[0].job], ['T-1', true, words, null]);
    assert.equal(tickets[0].conversation.url, conversationUrl(ticketConversation('app', 'T-1', words)));
    assert.match(tickets[0].conversation.message, /Here is what I want, in my words:\n\nSay hello world in the README\./);
    const taken = await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-1', title: 'Again', request: 'x' });
    assert.deepEqual(JSON.parse(taken.body), { ok: false, error: { code: 'ticket_exists', message: 'T-1 exists: choose another key.' } });
    assert.deepEqual(error(taken), { status: 409, code: 'ticket_exists' });
    // The workspaces suggest the key after T-1.
    assert.equal(JSON.parse((await fetchRaw(new URL('api/workspaces', base))).body).workspaces[0].suggested_key, 'T-2');
    // A blank request is accepted: an empty file of words, and a first message without them.
    assert.equal(result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-2', title: 'Blank', request: '' })).ticket, 'T-2');
    assert.equal(await readFile(join(env.state, 'requests', 'app', 'T-2.md'), 'utf8'), '');
    const blank = (await stream.next('tickets', (data) => data.tickets.length === 2)).tickets.find((each: { ticket: string }) => each.ticket === 'T-2');
    assert.equal(blank.request, '');
    assert.doesNotMatch(blank.conversation.message, /Here is what I want/);
    assert.deepEqual(error(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-3', title: 'Bad', request: 'a\0b' })), { status: 400, code: 'invalid_content' });
    assert.deepEqual(result(await act(base, 'api/tickets/app/T-2/delete', {})).deleted.length > 0, true);
    await stream.next('tickets', (data) => data.tickets.length === 1);

    // The User cannot start the skeleton; the planner writes the Task file over MCP (no token),
    // then the User starts it from the page. The ticket leaves the list, the workspace counts a
    // live job, and the checkout cannot be removed meanwhile.
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/start', {})), { status: 409, code: 'task_draft' });
    assert.equal(await new JobStore(env.state).read('app', 'T-1'), undefined);
    await call(served, 'write_task', { workspace: 'app', ticket: 'T-1', content: '---\nticket: T-1\ntitle: Change README\nbase: main\n---\n\n# T-1: Change README\n\nSay hello world in the README.\n' });
    const written = JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).tickets[0];
    assert.deepEqual([written.ticket, written.draft], ['T-1', false]);
    const started = result(await act(base, 'api/tickets/app/T-1/start', {}));
    assert.deepEqual([started.branch, started.state, started.check_after_minutes], ['T-1-change-readme', 'working', 15]);
    assert.equal((await stream.next('tickets', (data) => data.tickets.length === 0)).tickets.length, 0);
    assert.equal((await stream.next('workspaces', (data) => data.workspaces[0]?.liveJobs === 1)).workspaces[0].name, 'app');
    assert.deepEqual(error(await act(base, 'api/workspaces/app/remove', {})), { status: 409, code: 'workspace_busy' });
    // A second start of the live job is refused.
    assert.deepEqual(error(await act(base, 'api/tickets/app/T-1/start', {})), { status: 409, code: 'job_exists' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    const job = (await new JobStore(env.state).read('app', 'T-1'))!;
    assert.deepEqual([job.branch, job.base, job.iteration], ['T-1-change-readme', 'main', 1]);
    // Ended: the ticket is listed again with its last job, and the workspace can be removed.
    assert.equal((await runCli(env, ['abort', 'app', 'T-1'])).code, 0);
    const back = (await stream.next('tickets', (data) => data.tickets.length === 1)).tickets[0];
    assert.deepEqual([back.ticket, back.draft, back.job], ['T-1', false, 'aborted']);
    assert.deepEqual(result(await act(base, 'api/workspaces/app/remove', {})), { removed: 'app' });
    assert.deepEqual((await loadRegistry(env.config)).workspaces, {});
    stream.close();
  } finally {
    await stop(served);
  }
});

test('dashboard setup end to end: sf workspace auto-planner switches it, and the create of a Claude Code ticket says so; the server starts nothing', async () => {
  const env = await newEnv('dash-auto-planner');
  const repo = await newRepo(env, 'dash-auto-planner-repo', true);
  const entry = async (): Promise<unknown> => (await loadRegistry(env.config)).workspaces.app;
  const listed = async (): Promise<string> => (await runCli(env, ['workspace', 'list'])).stdout;
  const plain = { read_checkout: repo, work_checkout: repo };

  // The CLI: no value, a bad one and a third argument are usage errors (2); an unknown workspace is 1.
  const none = await runCli(env, ['workspace', 'auto-planner', 'app']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /workspace auto-planner needs <name> on\|off\./);
  const wrong = await runCli(env, ['workspace', 'auto-planner', 'app', 'yes']);
  assert.equal(wrong.code, 2);
  assert.match(wrong.stderr, /auto-planner must be on or off, got "yes"\./);
  const extra = await runCli(env, ['workspace', 'auto-planner', 'app', 'on', 'extra']);
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /unexpected argument "extra"\./);
  const missing = await runCli(env, ['workspace', 'auto-planner', 'absent', 'on']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /workspace "absent" is not registered\./);
  assert.deepEqual(await entry(), plain);
  assert.doesNotMatch(await listed(), /auto-planner:/);

  // on: the key, the line, and the list shows it last for app.
  const on = await runCli(env, ['workspace', 'auto-planner', 'app', 'on']);
  assert.equal(on.code, 0, on.stderr);
  assert.equal(on.stdout, 'Workspace "app" starts the Claude Code planner of each ticket created on the dashboard by itself.\n');
  assert.deepEqual(await entry(), { ...plain, auto_planner: true });
  assert.match(await listed(), /^app\n(?: {2}.*\n){3} {2}auto-planner: on$/m);

  const served = await serve(env);
  try {
    const base = served.dashboard!;
    // The create answers the setting as it read it, for either owner (the page decides by the
    // owner); the server starts no planner.
    const claude = result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-1', title: 'One', request: 'Plan it.', owner: 'claude_code' }));
    assert.deepEqual(claude, { workspace: 'app', ticket: 'T-1', path: '.software-factory/T-1.md', base: 'main', planning_source: 'planner', auto_planner: true });
    const session = await fetchRaw(new URL('api/tickets/app/T-1/planner', base));
    assert.deepEqual([session.status, JSON.parse(session.body)], [200, { session: null, prototypes: [] }]);
    const chatgpt = result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-2', title: 'Two', request: 'Plan it.', owner: 'chatgpt' }));
    assert.deepEqual(chatgpt, { workspace: 'app', ticket: 'T-2', path: '.software-factory/T-2.md', base: 'main', planning_source: 'planner', auto_planner: true });

    // off: the key and the line go; the next create, with no restart, answers without it.
    const off = await runCli(env, ['workspace', 'auto-planner', 'app', 'off']);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(off.stdout, 'Workspace "app" starts no planner by itself.\n');
    assert.deepEqual(await entry(), plain);
    assert.doesNotMatch(await listed(), /auto-planner:/);
    const after = result(await act(base, 'api/tickets', { workspace: 'app', ticket: 'T-3', title: 'Three', request: 'Plan it.', owner: 'claude_code' }));
    assert.deepEqual(after, { workspace: 'app', ticket: 'T-3', path: '.software-factory/T-3.md', base: 'main', planning_source: 'planner' });
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets/app/T-3/planner', base))).body), { session: null, prototypes: [] });
  } finally {
    await stop(served);
  }
});

test('dashboard engine: GET api/workspaces/<ws>/engine inspects with repeated canary tickets, each run\'s outcomes and the digest; POST switches with a strict body under the Origin check, the yes, the exact references and the preview\'s digest; a changed run 409; refusals by their codes; the rollback at once, a repeat changes nothing; without the operation lock no POST', async () => {
  const config = join(temp, 'dash-engine-config');
  await mkdir(join(config, 'software-factory'), { recursive: true });
  await mkdir(join(config, 'app'), { recursive: true });
  await writeFile(join(config, 'workspaces.json'), JSON.stringify({ workspaces: { 'software-factory': { read_checkout: join(config, 'software-factory') }, app: { read_checkout: join(config, 'app') } } }));
  const previous = process.env.SF_CONFIG_DIR;
  process.env.SF_CONFIG_DIR = config;
  const locked: string[] = [];
  const fake = { ...fakeActions(), exclusive: async <T>(work: (scope: never) => Promise<T>): Promise<T> => {
    locked.push('exclusive');
    return work(undefined as never);
  } };
  try {
    await withDashboard('dash-engine', fake, async (dashboard, store) => {
      const base = dashboard.url;
      const at = '2026-12-12T10:00:00.000Z';
      const refs: string[] = [];
      for (const [workspace, ticket] of [['software-factory', 'C-1'], ['software-factory', 'C-2'], ['app', 'A-1'], ['app', 'A-2']] as const) {
        await store.jobs.write({ ...store.job, workspace, ticket, state: 'ready_for_human_review', engine: 'workflow', canary_revision: 0, created_at: at, updated_at: at });
        refs.push(`${ticket}@${at}`);
      }
      const engineRead = async (workspace: string, query: string) => JSON.parse((await fetchRaw(new URL(`api/workspaces/${workspace}/engine?${query}`, base))).body);
      const read = await engineRead('software-factory', 'canary=C-1&canary=C-2');
      assert.deepEqual([read.workspace, read.mode, read.revision, read.first_activation], ['software-factory', 'classic', 0, null]);
      assert.deepEqual(read.canaries.map((item: { reference: string; eligible: boolean; outcomes: unknown[] }) => [item.reference, item.eligible, item.outcomes]), [[refs[0], true, []], [refs[1], true, []]]);
      // The digest of the preview: the inspection's own; none for a single ticket.
      assert.match(read.inspection_sha256, /^[0-9a-f]{64}$/);
      assert.equal(read.inspection_sha256, (await inspectWorkspaceEngine('software-factory', ['C-1', 'C-2'], { root: store.state, configRoot: config })).inspection_sha256);
      assert.equal((await engineRead('software-factory', 'canary=C-1')).inspection_sha256, null);
      assert.equal((await fetchRaw(new URL('api/workspaces/software-factory/engine?other=1', base))).status, 404);
      assert.equal((await fetchRaw(new URL('api/workspaces/web/engine', base))).status, 404);
      assert.equal((await fetchRaw(new URL('api/workspaces/software-factory/engine', base), { method: 'PUT' })).status, 405);
      const path = 'api/workspaces/software-factory/engine';
      assert.deepEqual(error(await act(base, path, { mode: 'classic' }, { headers: { origin: '' } })), { status: 403, code: 'invalid_origin' });
      const digest: string = read.inspection_sha256;
      const any = 'f'.repeat(64);
      for (const body of [{ mode: 'workflow', canaries: refs.slice(0, 2), inspection_sha256: digest }, { mode: 'workflow', yes: false, canaries: refs.slice(0, 2), inspection_sha256: digest },
        { mode: 'workflow', yes: true, inspection_sha256: digest }, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: digest, confirm: 'x' },
        { mode: 'classic', yes: true }, { mode: 'other' }, {}, null,
        // The digest: required on a switch to workflow, 64 lowercase hexadecimal digits; never on the rollback.
        { mode: 'workflow', yes: true, canaries: refs.slice(0, 2) }, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: digest.toUpperCase() },
        { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: digest.slice(1) }, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: `${digest}0` },
        { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: `${digest}\n` }, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: `${digest}\r\n` },
        { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: '' }, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: null },
        { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: 7 }, { mode: 'classic', inspection_sha256: digest }]) {
        assert.deepEqual(error(await act(base, path, body)), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
      }
      assert.deepEqual(locked, []);
      assert.deepEqual(error(await act(base, 'api/workspaces/app/engine', { mode: 'workflow', yes: true, canaries: refs.slice(2), inspection_sha256: any })), { status: 409, code: 'factory_first_required' });
      assert.deepEqual(error(await act(base, path, { mode: 'workflow', yes: true, canaries: [refs[0], 'C-2@2026-12-12T09:00:00.000Z'], inspection_sha256: any })), { status: 409, code: 'canary_not_eligible' });
      assert.deepEqual(error(await act(base, path, { mode: 'workflow', yes: true, canaries: [refs[0]], inspection_sha256: any })), { status: 400, code: 'canary_count' });
      // A run that changed since the preview (same reference, a prepared commit now): 409, nothing written.
      const c2 = (await store.jobs.read('software-factory', 'C-2'))!;
      await store.jobs.write({ ...c2, prepared_commit: 'b'.repeat(40) });
      assert.deepEqual(error(await act(base, path, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: digest })), { status: 409, code: 'canary_inspection_changed' });
      await assert.rejects(readFile(join(store.state, 'workspace-engines', 'software-factory.json')));
      const fresh: string = (await engineRead('software-factory', 'canary=C-1&canary=C-2')).inspection_sha256;
      assert.notEqual(fresh, digest);
      assert.deepEqual(result(await act(base, path, { mode: 'workflow', yes: true, canaries: refs.slice(0, 2), inspection_sha256: fresh })), { workspace: 'software-factory', mode: 'workflow', revision: 1, changed: true });
      const appDigest: string = (await engineRead('app', 'canary=A-2&canary=A-1')).inspection_sha256;
      assert.deepEqual(result(await act(base, 'api/workspaces/app/engine', { mode: 'workflow', yes: true, canaries: refs.slice(2), inspection_sha256: appDigest })), { workspace: 'app', mode: 'workflow', revision: 1, changed: true });
      const settings = JSON.parse(await readFile(join(store.state, 'workspace-engines', 'software-factory.json'), 'utf8'));
      assert.deepEqual([settings.history[0].via, settings.history[0].actor, settings.history[0].canaries], ['dashboard', 'user', refs.slice(0, 2)]);
      assert.deepEqual(result(await act(base, path, { mode: 'classic' })), { workspace: 'software-factory', mode: 'classic', revision: 2, changed: true });
      assert.deepEqual(result(await act(base, path, { mode: 'classic' })), { workspace: 'software-factory', mode: 'classic', revision: 2, changed: false });
      assert.ok(locked.length >= 5);
    });
    // Actions without the operation lock (exclusive): the switch is not offered.
    await withDashboard('dash-engine-unlocked', fakeActions(), async (dashboard) => {
      assert.equal((await act(dashboard.url, 'api/workspaces/software-factory/engine', { mode: 'classic' })).status, 404);
    });
  } finally {
    if (previous === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = previous;
    }
  }
});

test('dashboard (SF-429): workspace-edit takes an optional boolean auto_land: the eligible workspace enables it with handoff off and clears it, a body without it keeps it; ineligible, another handoff, a forged Add and a remote enable are refused with the registry unchanged; a remote clear works', async () => {
  const REMOTE = 'https://pc.tail1234.ts.net';
  const env = await newEnv('dash-auto-land');
  const repo = await newRepo(env, 'dash-auto-land-repo', false);
  await mkdir(env.state, { recursive: true });
  const jobs = new JobStore(env.state);
  let lock: Promise<unknown> = Promise.resolve();
  const setup = new Setup({
    configDir: env.config, jobs,
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work({ retireFinished: async () => assert.fail('nothing is retired here') }));
      lock = next;
      return next;
    },
  });
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo }, app: { read_checkout: repo } } }, env.config);
  const file = join(env.config, 'workspaces.json');
  const entry = async (name: string): Promise<unknown> => (await loadRegistry(env.config)).workspaces[name];
  const dashboard = await startDashboard(0, env.state, jobs, fakeActions(), setup, { remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0 });
  const token = dashboard.url.pathname.split('/')[2]!;
  const remote = (path: string, body: unknown): Promise<Reply> => act(new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`), path, body, { host: 'pc.tail1234.ts.net', headers: { origin: REMOTE, 'tailscale-user-login': 'alice@github' } });
  try {
    const base = dashboard.url;
    const path = 'api/workspaces/software-factory/edit';
    const edit = { path: repo, description: '', app: '', handoff: 'off', color: 'auto', digest: { track: false, my_work: false } };
    // The payload marks the eligible row.
    const rows = JSON.parse((await fetchRaw(new URL('api/workspaces', base))).body).workspaces;
    assert.deepEqual(rows.map((row: Record<string, unknown>) => [row.name, row.auto_land_eligible]), [['app', undefined], ['software-factory', true]]);

    // Not a boolean, and a forged Add: invalid_body, nothing written.
    const before = await readFile(file, 'utf8');
    for (const auto_land of ['true', 1, null]) {
      assert.deepEqual(error(await act(base, path, { ...edit, auto_land })), { status: 400, code: 'invalid_body' }, JSON.stringify(auto_land));
    }
    assert.deepEqual(error(await act(base, 'api/workspaces', { name: 'other', path: repo, auto_land: true })), { status: 400, code: 'invalid_body' });
    // Ineligible, or true with checkout or default: workspace_invalid, nothing written.
    assert.deepEqual(error(await act(base, 'api/workspaces/app/edit', { ...edit, auto_land: true })), { status: 400, code: 'workspace_invalid' });
    for (const handoff of ['checkout', 'default']) {
      assert.deepEqual(error(await act(base, path, { ...edit, handoff, auto_land: true })), { status: 400, code: 'workspace_invalid' }, handoff);
    }
    // From another device: enabling is 403 auto_land_local_only before any edit.
    const far = await remote(path, { ...edit, auto_land: true });
    assert.deepEqual([error(far), JSON.parse(far.body).error.message], [{ status: 403, code: 'auto_land_local_only' }, 'Landing on its own can only be switched on from this machine\'s dashboard, not from another device.']);
    assert.equal(await readFile(file, 'utf8'), before);

    // Enable on this machine, keep it with a body that has no flag, clear it from another device.
    assert.equal(result(await act(base, path, { ...edit, auto_land: true })).auto_land, true);
    assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true });
    assert.equal(result(await act(base, path, { ...edit, description: 'The factory.' })).auto_land, true);
    assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true, description: 'The factory.' });
    const enabled = await readFile(file, 'utf8');
    assert.deepEqual(error(await remote(path, { ...edit, auto_land: true })), { status: 403, code: 'auto_land_local_only' });
    assert.equal(await readFile(file, 'utf8'), enabled);
    const cleared = await remote(path, { ...edit, handoff: 'checkout', auto_land: false });
    assert.equal(cleared.status, 200, cleared.body);
    assert.equal('auto_land' in result(cleared), false);
    assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'checkout' });
    // A remote edit without the flag works as before.
    assert.equal((await remote(path, { ...edit, handoff: 'default' })).status, 200);
    assert.deepEqual(await entry('software-factory'), { read_checkout: repo });

    // A body of some fields (the Morning digest's App and switches) keeps the others as stored; an
    // empty one or a null field is refused.
    await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo, color: workspaceColor('software-factory'), handoff: 'checkout', label: 'exp' }, app: { read_checkout: repo } } }, env.config);
    const partial = await act(base, path, { app: 'shop', digest: { track: true, my_work: false } });
    assert.equal(partial.status, 200, partial.body);
    assert.deepEqual(await entry('software-factory'), { read_checkout: repo, color: workspaceColor('software-factory'), handoff: 'checkout', label: 'exp', app: 'shop', digest: { track: true, my_work: false } });
    const kept = await readFile(file, 'utf8');
    for (const body of [{}, { app: null }, { path: null }]) {
      assert.deepEqual(error(await act(base, path, body)), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
    }
    assert.equal(await readFile(file, 'utf8'), kept);
  } finally {
    await dashboard.close();
  }
});

test('dashboard ticket page (SF-427): check_automatic is the workspace\'s AutoChecks answer (false when it fails); the plan carries size, kind and points, invalid points as null', async () => {
  const setup = fakeSetup([workspaceRow('app'), workspaceRow('web')], [ticketRow('app', 'T-1', 'Sized', false), ticketRow('web', 'W-1', 'Odd', false)]);
  setup.texts.set('app/T-1', '---\nticket: T-1\ntitle: Sized\nbase: main\nsize: complex\nkind: cleanup\npoints: 8\n---\n\n# T-1\n');
  setup.texts.set('web/W-1', '---\nticket: W-1\ntitle: Odd\nbase: main\nsize: huge\nkind: other\npoints: 7\n---\n\n# W-1\n');
  const asked: string[] = [];
  const autoChecks = {
    automatic: async (workspace: string): Promise<boolean> => {
      asked.push(workspace);
      if (workspace === 'web') {
        throw new Error('the registry cannot be read');
      }
      return true;
    },
  };
  const store = await fixture('dash-ticket-auto');
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup, { autoChecks });
  const errors = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => void logged.push(args[0]);
  try {
    const sized = JSON.parse((await fetchRaw(new URL('api/tickets/app/T-1/page', dashboard.url))).body);
    assert.deepEqual([sized.check_automatic, sized.plan.size, sized.plan.kind, sized.plan.points], [true, 'complex', 'cleanup', 8]);
    const odd = JSON.parse((await fetchRaw(new URL('api/tickets/web/W-1/page', dashboard.url))).body);
    assert.deepEqual([odd.check_automatic, odd.plan.size, odd.plan.kind, odd.plan.points], [false, 'medium', 'change', null]);
    assert.deepEqual(asked, ['app', 'web']);
    assert.equal((logged[0] as Error).message, 'the registry cannot be read');
  } finally {
    console.error = errors;
    await dashboard.close();
  }
});
