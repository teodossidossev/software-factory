// The Dashboard's reads: in-process against startDashboard (token, endpoints, the event stream,
// the job's Stream route and entries event (SF-082), the stream limit, disconnects; the test
// process must exit by itself afterwards) and end to end through `sf serve` with the fake
// Implementer (a real cycle, approve, SF_DASHBOARD=off, sf dashboard). The actions (approve,
// abort, say, review, archive) are in dashboard-actions.test.ts. The Changes routes (SF-079): the
// iterations, the file lists of a view and one side of a file, with their guards.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { appendFile, chmod, link, mkdir, readdir, readFile, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, mock, test } from 'node:test';
import {
  checkDashboardPorts, DASHBOARD_SCRIPTS, dashboardRemoteLogins, dashboardScriptFiles, dashboardRemoteOrigins, jobDetail, MAX_STREAMS, remoteDashboardUrls, removeToken,
  startDashboard, STREAM_PAGE_LINES, TOKEN_FILE,
} from '../src/dashboard.js';
import { POST_ROUTES, type RouteName } from '../src/dashboard-routes.js';
import { FactoryError } from '../src/errors.js';
import { explanationPath } from '../src/explain.js';
import { kindId, writeKinds } from '../src/findings-kinds.js';
import { answerQuestion, askQuestion, readCoordinator, setLink, setStatus } from '../src/coordinator.js';
import { coordinatorView } from '../src/dashboard-reads.js';
import { Landings, LANDINGS_READ_MS } from '../src/dashboard-landings.js';
import { landingId, type LandingRecord, type LandingStatus, listLandings, writeLanding } from '../src/execution/auto-land.js';
import { archivedDelivery, type DeliveryView, deliveryView } from '../src/dashboard-delivery.js';
import { projectOwnSteps, readOwnQuestion } from '../src/own-steps-view.js';
import { judgementStop } from '../src/own-step-result.js';
import { commandClassic, readCommandAttempt, recordLaunchedResult, writeResultAt } from '../src/review-result-store.js';
import { skillResult, visualResult } from '../src/review-results.js';
import { type VisualCase, visualFolder } from '../src/visual-result.js';
import type { ArchivedMrView } from '../src/dashboard-reads.js';
import { attachCommandResult, recordCommandRun } from '../src/execution/test-result-hooks.js';
import { commandProved } from '../src/execution/auto-land-evidence.js';
import type { Workspace } from '../src/registry.js';
import { OutputTail } from '../src/result-evidence.js';
import { NOT_SHOWN, projectWorkflowView, readWorkflowView, type WorkflowFilePayload, type WorkflowViewPayload } from '../src/dashboard-workflow.js';
import type { WorkflowListPayload } from '../src/dashboard-workflow-catalog.js';
import { markerPath } from '../src/update.js';
import { ACCEPTANCE_FILE, freezeApprovedAcceptance, READY_FILE } from '../src/ready-to-test.js';
import { taskSha256 } from '../src/task-file.js';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { localTime } from '../src/local-time.js';
import { buildPatch, fileChanges } from '../src/patch.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { currentCheckSha256 } from '../src/task-check.js';
import { skillsSource } from '../src/skills.js';
import { stepsFacts } from '../src/dashboard-strip.js';
import type { ReviewResult } from '../src/review-results.js';
import type { TestsRecord } from '../src/test-command.js';
import { putVision, VISION_PAGE_CSP } from '../src/vision.js';
import { PROTOTYPE_FRAME_CSP, PROTOTYPE_PAGE_CSP, prototypePage } from '../src/prototypes.js';
import { act, commandJob, CSP, fakeActions, fakeSetup, fetchRaw, openStream, type Stream, ticketRow, wav, workspaceRow } from './support/dashboard-client.js';
import type { DashboardDigests, DashboardPlanner } from '../src/dashboard.js';
import type { PlannerSession } from '../src/planner-session.js';
import { type Config, loadConfig } from '../src/config.js';
import { loadEnvFile } from '../src/env-file.js';
import type { HealthCheck } from '../src/health.js';
import { resolveAgent } from '../src/execution/workflow-agent-session.js';
import { resolveWorkflowModel } from '../src/workflow-agent.js';
import { place, STOCK_EDGES } from '../src/workflow-graph.js';
import { ticketWorkflows } from '../src/ticket-workflows.js';
import { buildWorkflow, loadWorkflow } from '../src/workflow.js';
import type { OverlayPreview } from '../src/workflow-overlay.js';
import type { Predicate, Step } from '../src/workflow-schema.js';
import { tryLock } from '../src/pid-lock.js';
import { proposalId, readAnswers } from '../src/watcher-answers.js';
import type { WatcherAnswer } from '../src/watcher-proposals.js';
import type { WatcherRecord, WatcherView } from '../src/watcher-records.js';
import { followJobs, lockPath } from '../src/runner.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { batchId, requestId } from '../src/workflow-decision-records.js';
import { prepareWorkflowSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { fixture, withDashboard } from './support/dashboard-state.js';
import { call, git, newEnv, newRepo, putTask, runCli, script, serve, stop, temp, waitFor, wholeFlow } from './support/harness.js';
import { request as httpRequest } from 'node:http';
import type { PreviewView } from '../src/managed-preview.js';

wholeFlow();

// The live log prints the local time of the sf process (SF-049); Sofia is UTC+2 in November.
process.env.TZ = 'Europe/Sofia';

// An empty Codex home for the whole file: no test reads the Codex settings of its machine.
const EMPTY_CODEX_HOME = fs.mkdtempSync(join(tmpdir(), 'sf-dashboard-codex-'));
process.env.CODEX_HOME = EMPTY_CODEX_HOME;
after(() => rm(EMPTY_CODEX_HOME, { recursive: true, force: true }));

// Listening TCP sockets of a process, from /proc (Linux); undefined where /proc is not available.
async function listeners(pid: number): Promise<number | undefined> {
  try {
    const inodes = new Set<string>();
    for (const fd of await readdir(`/proc/${pid}/fd`)) {
      const link = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      if (inode !== undefined) {
        inodes.add(inode);
      }
    }
    const rows = (await readFile('/proc/net/tcp', 'utf8')).trim().split('\n').slice(1).map((row) => row.trim().split(/\s+/));
    return rows.filter((row) => row[3] === '0A' && inodes.has(row[9]!)).length;
  } catch {
    return undefined;
  }
}

test('dashboard: token, static files with the security headers, 404 and 405 with empty bodies', async () => {
  await withDashboard('dash-token', fakeActions(), async (dashboard, { state, jobs }) => {
    const base = dashboard.url;
    const token = base.pathname.split('/')[2]!;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(await readFile(join(state, TOKEN_FILE), 'utf8'), `${token}\n`);
    assert.equal((await stat(join(state, TOKEN_FILE))).mode & 0o777, 0o600);

    // A later start reuses the token of the file; an unusable file is replaced.
    const again = await startDashboard(0, state, jobs, fakeActions());
    try {
      assert.equal(again.url.pathname, `/d/${token}/`);
    } finally {
      await again.close();
    }
    await writeFile(join(state, TOKEN_FILE), 'not a token\n');
    const replaced = await startDashboard(0, state, jobs, fakeActions());
    try {
      const fresh = replaced.url.pathname.split('/')[2]!;
      assert.match(fresh, /^[0-9a-f]{64}$/);
      assert.notEqual(fresh, token);
      assert.equal(await readFile(join(state, TOKEN_FILE), 'utf8'), `${fresh}\n`);
    } finally {
      await replaced.close();
    }
    await writeFile(join(state, TOKEN_FILE), `${token}\n`);

    const origin = `http://127.0.0.1:${base.port}`;
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    // SF-136: a file of static/ that is not in the list, or a name like a script's, is a 404 too;
    // SF-137: so is the old single script, now cut into the files of the list; SF-150: and the
    // page's old icon.
    // SF-432: the retired Merge requests page's two scripts, mr-row.js and review-page.js, too.
    const unlisted = ['dashboard.html', 'app.js', 'core', 'core.js.map', 'app.js/', 'static/app.js', 'mr-row.js', 'review-page.js'].map((name) => `/d/${token}/${name}`);
    for (const path of ['/', '/d/', '/d//', `/d/${token}`, `/d/${wrong}/`, `/d/${wrong}/api/jobs`, `/d/${token.slice(0, 10)}/`, `/x/${token}/`, `/d/${token}/nope`, `/d/${token}/api/nope`, ...unlisted]) {
      const reply = await fetchRaw(`${origin}${path}`);
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
      assert.equal(reply.headers['content-security-policy'], CSP, path);
      assert.equal(reply.headers['x-frame-options'], 'DENY', path);
    }
    // SF-137: the dashboard's scripts, in load order (SF-153: health.js before main.js; SF-160: the
    // top bar's header.js before board.js; SF-202: the Skills page's skills.js after setup.js; the
    // board's Coordinator card, coordinator.js, right after board.js; SF-209: the merge request
    // row, mr-row.js, right before review-page.js; SF-211: point mode, pins.js, right before main.js;
    // SF-226: the home and the two main views, home.js, right after routing.js; SF-285: the job page's
    // composer, composer.js, right after job-page.js; the ticket page's planner session, planner.js,
    // right after ticket-page.js; SF-267: the pins' selector, pin-selector.js, right after core.js;
    // SF-309-4: the job page's last review panel, last-review.js, right after composer.js; SF-326-3:
    // the words of the stops, stop-words.js, right before header.js; SF-333: the Worklog page,
    // worklog.js and its day editor worklog-day.js, right after reports.js; SF-359: the job page's
    // Review results section, review-results.js, right after last-review.js; SF-363: the Goals
    // page, goals.js, right after reports.js; SF-403: the Workflow page, workflow-graph.js and
    // workflow-view.js, right after goals.js; SF-404: the workflow editor, workflow-editor.js, right
    // after workflow-view.js; SF-411: the Workflow page's Planning band, workflow-planning.js, right
    // after workflow-graph.js; SF-416: the rail replaces the graph, workflow-graph.js gone, so
    // workflow-planning.js comes right after goals.js; SF-421: Zen's lamps, zen.js, right after
    // header.js, and the board's cards, board-cards.js, right after board.js; SF-423: the Coordinator
    // card goes, coordinator.js with it; SF-431: Point goes, pin-selector.js and pins.js with it;
    // SF-424: the job page's Stream by rounds, job-rounds.js, right after job-screens.js and before job-page.js;
    // SF-415: the plan source, planning-source.js, right after planner.js; SF-429: the Settings page,
    // settings.js, after skills.js and before health.js; SF-432: the Merge requests page goes,
    // mr-row.js and review-page.js with it; the push approval, push-approval.js, right after job-delivery.js; SF-440: the Digest's cards and
    // footer, digest-cards.js, right after digest-brief.js; SF-450: the Workflow page's routes and
    // stops, workflow-stops.js, between goals.js and workflow-planning.js; SF-388: the job page's
    // confirmation of workflow proposals, workflow-confirmation.js, right before job-page.js;
    // the Workflow page's part after the job, workflow-landing.js, right after workflow-planning.js;
    // its settings in words, workflow-settings.js, right before workflow-view.js, and
    // its form, workflow-form.js, right after workflow-editor.js, then the settings file's view,
    // workflow-yaml.js, a step of the user's own on it, workflow-step.js, and the comparison of the
    // workspaces, workflow-compare.js, then the list of the workflows that leads to it, workflows.js, one
    // workflow of it, workflow-file.js, the editor of an own one, workflow-file-editor.js, and what stands
    // before it for a new one, workflow-file-start.js; the Stream's test runs,
    // test-entries.js, right after job-screens.js; the words of the messages after the merge,
    // landing-messages.js, right before job-delivery.js; the row of a workflow's own steps,
    // job-own-steps.js, right after job-rounds.js; SF-654: the page of Stats, stats-page.js,
    // between reports.js, whose helpers it uses, and goals.js, the weekly part it shows; what the page
    // knows of the coordinator and its questions, coordinator.js, between routing.js and ticket-page.js;
    // the change of a workspace's default from its row, workflow-default.js, right after workflows.js;
    // the page Recurring findings and its row on Stats, checks.js, right after skills.js and before
    // settings.js, which starts its controls;
    // the job page's Rounds and waiting, round-causes.js, and the explanation in it, watcher.js, right
    // before job-page.js; the card of a stopped job, job-stop.js, right after composer.js, and that of a
    // question with drafts, job-drafts.js, right after it).
    assert.deepEqual([...DASHBOARD_SCRIPTS], ['core.js', 'job-screens.js', 'test-entries.js', 'landing-messages.js', 'job-delivery.js', 'push-approval.js', 'job-rounds.js', 'job-own-steps.js', 'workflow-confirmation.js', 'round-causes.js', 'watcher.js', 'job-page.js', 'composer.js', 'job-stop.js', 'job-drafts.js', 'last-review.js', 'step-files.js', 'review-results.js', 'archived-results.js', 'stop-words.js', 'header.js', 'zen.js', 'board.js', 'board-cards.js', 'routing.js', 'coordinator.js', 'ticket-page.js', 'ticket-images.js', 'planner.js', 'planning-source.js', 'reports.js', 'stats-page.js', 'goals.js', 'workflow-stops.js', 'workflow-planning.js', 'workflow-landing.js', 'workflow-settings.js', 'workflow-details.js', 'workflow-view.js', 'workflow-editor.js', 'workflow-form.js', 'workflow-yaml.js', 'workflow-step.js', 'workflow-compare.js', 'workflows.js', 'workflow-default.js', 'workflow-file.js', 'workflow-file-editor.js', 'workflow-file-start.js', 'worklog.js', 'worklog-day.js', 'digest-brief.js', 'digest-cards.js', 'setup.js', 'skills.js', 'checks.js', 'settings.js', 'health.js', 'main.js']);
    // SF-136: every script of DASHBOARD_SCRIPTS is served as JavaScript, each with its own text (its
    // header names it); SF-137: none is longer than 2,500 lines.
    for (const file of DASHBOARD_SCRIPTS) {
      const lines = (await fetchRaw(new URL(file, base))).body.trimEnd().split('\n').length;
      assert.ok(lines <= 2500, `${file}: ${lines} lines`);
    }
    const scripts = DASHBOARD_SCRIPTS.map((file) => [file, 'text/javascript', `// ${file}, `] as const);
    // The worklog's guide, which the Worklog settings section links, as plain text.
    const guide = ['docs/guide/worklog.md', 'text/plain', '# The worklog\n'] as const;
    for (const [path, type, marker] of [['', 'text/html', '<script src="core.js"'], ...scripts, ['app.css', 'text/css', 'prefers-color-scheme'], ['favicon.svg', 'image/svg+xml', '<svg'], guide] as const) {
      const reply = await fetchRaw(new URL(path, base));
      assert.equal(reply.status, 200, path);
      assert.equal(reply.headers['content-type'], `${type}; charset=utf-8`);
      assert.equal(reply.headers['content-security-policy'], CSP);
      assert.equal(reply.headers['x-frame-options'], 'DENY', path);
      assert.equal(reply.headers['cache-control'], 'no-store');
      assert.equal(reply.headers['x-content-type-options'], 'nosniff');
      assert.ok(reply.body.includes(marker), path);
    }
    // No inline scripts or styles in the page.
    const page = (await fetchRaw(base)).body;
    assert.doesNotMatch(page, /<script>|<style|style=/);
    // SF-136: its scripts are exactly DASHBOARD_SCRIPTS, in their order, each deferred.
    assert.deepEqual([...page.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag), DASHBOARD_SCRIPTS.map((file) => `<script src="${file}" defer>`));

    const post = await fetchRaw(new URL('api/jobs', base), { method: 'POST' });
    assert.deepEqual([post.status, post.body, post.headers.allow], [405, '', 'GET']);
    assert.equal((await fetchRaw(base, { host: `attacker.example:${base.port}` })).status, 403);
  });
});

// SF-146 to SF-150: every script is built from web/<name>.ts into dist/web/ and served from there;
// static/ keeps only the page's HTML and CSS. Each is served with the text of the
// file dashboardScriptFiles names, and each is a classic script: the compiler kept it free of import
// and export (a module would have gained an `export {}`). The names the scripts had in static/
// (app.js before SF-136 split it) that are not in the list are a 404.
const OLD_STATIC_SCRIPTS = ['app.js', 'core.js', 'job-screens.js', 'job-page.js', 'board.js', 'routing.js', 'ticket-page.js', 'reports.js', 'setup.js', 'main.js'];
test('dashboard: every script is served from the build output dist/web/, static/ holds only dashboard.html and app.css, and an old script name not in the list is a 404', async () => {
  const packageDir = new URL('../../', import.meta.url);
  const files = dashboardScriptFiles();
  assert.deepEqual(files.map(({ file }) => file), [...DASHBOARD_SCRIPTS]);
  for (const { file, url, source } of files) {
    assert.deepEqual([url.href, source.href], [new URL(`dist/web/${file}`, packageDir).href, new URL(`web/${file.replace(/\.js$/, '.ts')}`, packageDir).href], file);
  }
  assert.deepEqual((await readdir(new URL('static/', packageDir))).sort(), ['app.css', 'dashboard.html', 'favicon.svg']);
  await withDashboard('dash-built', fakeActions(), async (dashboard) => {
    for (const { file, url } of files) {
      const reply = await fetchRaw(new URL(file, dashboard.url));
      assert.equal(reply.status, 200, file);
      assert.equal(reply.body, await readFile(url, 'utf8'), file);
      assert.ok(reply.body.startsWith(`// ${file}, `), file);
      assert.match(reply.body, /^'use strict';$/m, file);
      assert.doesNotMatch(reply.body, /^\s*(import|export)\b/m, file);
      // No TypeScript left: the typed declarations are plain JavaScript.
      assert.doesNotMatch(reply.body, /^(interface|type) /m, file);
    }
    const unlisted = OLD_STATIC_SCRIPTS.filter((name) => !DASHBOARD_SCRIPTS.some((file) => file === name));
    assert.deepEqual(unlisted, ['app.js']);
    for (const path of [...unlisted, ...OLD_STATIC_SCRIPTS.map((name) => `static/${name}`)]) {
      const reply = await fetchRaw(new URL(path, dashboard.url));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    const core = (await fetchRaw(new URL('core.js', dashboard.url))).body;
    assert.match(core, /^const state = \{$/m);
    assert.match(core, /^function el\(tag, className, text\) \{$/m);
    const screens = (await fetchRaw(new URL('job-screens.js', dashboard.url))).body;
    assert.match(screens, /^function cxGet\(map, id, path, done\) \{$/m);
    assert.match(screens, /^const MR = new Map\(\);$/m);
    const jobPage = (await fetchRaw(new URL('job-page.js', dashboard.url))).body;
    assert.match(jobPage, /^async function run\(action, key, body\) \{$/m);
    const header = (await fetchRaw(new URL('header.js', dashboard.url))).body;
    assert.match(header, /^function renderHeader\(\) \{$/m);
    const stopWords = (await fetchRaw(new URL('stop-words.js', dashboard.url))).body;
    assert.match(stopWords, /^const STOPS = \{$/m);
    const boardScript = (await fetchRaw(new URL('board.js', dashboard.url))).body;
    assert.match(boardScript, /^function renderBoard\(\) \{$/m);
    const cardsScript = (await fetchRaw(new URL('board-cards.js', dashboard.url))).body;
    assert.match(cardsScript, /^function needsCard\(job, place\) \{$/m);
    const zenScript = (await fetchRaw(new URL('zen.js', dashboard.url))).body;
    assert.match(zenScript, /^'use strict';$/m);
    const routing = (await fetchRaw(new URL('routing.js', dashboard.url))).body;
    assert.match(routing, /^function go\(key, screen = 'stream', focus = undefined, confirm = undefined\) \{$/m);
    const setupScript = (await fetchRaw(new URL('setup.js', dashboard.url))).body;
    assert.match(setupScript, /^async function setupRequest\(what, path, body, statusId, describe\) \{$/m);
    const mainScript = (await fetchRaw(new URL('main.js', dashboard.url))).body;
    assert.match(mainScript, /^function openStream\(\) \{$/m);
  });
});

test('dashboard (SF-153): GET api/health is the checks\' last result; the stream sends them first on connect and again on healthChanged; 404 without health', async () => {
  const at = '2026-11-09T10:00:00.000Z';
  let checks: HealthCheck[] = [
    { id: 'mcp', label: 'MCP endpoint', status: 'ok', detail: 'answers', since: at },
    { id: 'tunnel', label: 'ChatGPT tunnel', status: 'off', detail: 'no tunnel profile', since: at },
  ];
  await withDashboard('dash-health', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const reply = await fetchRaw(new URL('api/health', base));
    assert.deepEqual([reply.status, reply.headers['content-type'], reply.headers['content-security-policy'], reply.headers['x-frame-options']], [200, 'application/json; charset=utf-8', CSP, 'DENY']);
    assert.deepEqual(JSON.parse(reply.body), checks);
    assert.equal((await fetchRaw(new URL('api/health?x=1', base))).status, 404);
    assert.equal((await act(base, 'api/health', {})).status, 405);
    const stream = await openStream(new URL('api/stream', base));
    try {
      assert.deepEqual(await stream.next('health'), checks);
      assert.equal(stream.events[0]!.event, 'health', 'the first event on connect');
      await stream.next('jobs');
      checks = [{ ...checks[0]!, status: 'down', detail: 'refused the token', since: '2026-11-09T10:00:30.000Z' }, checks[1]!];
      dashboard.healthChanged();
      assert.deepEqual(await stream.next('health', (data: HealthCheck[]) => data[0]?.status === 'down'), checks);
    } finally {
      stream.close();
    }
  }, undefined, { health: { list: () => checks } });
  await withDashboard('dash-no-health', fakeActions(), async (dashboard) => {
    assert.equal((await fetchRaw(new URL('api/health', dashboard.url))).status, 404);
    const stream = await openStream(new URL('api/stream', dashboard.url));
    try {
      await stream.next('tickets');
      dashboard.healthChanged();
      assert.ok(stream.events.every((event) => event.event !== 'health'));
    } finally {
      stream.close();
    }
  });
});

test('dashboard: GET api/coordinator answers the coordinator\'s file (empty without), never a count of landed jobs; no write route but POST api/coordinator/request; the stream sends coordinator on connect and on coordinatorChanged', async () => {
  await withDashboard('dash-coordinator', fakeActions(), async (dashboard, { state, jobs, job }) => {
    const base = dashboard.url;
    const read = async (): Promise<unknown> => {
      const reply = await fetchRaw(new URL('api/coordinator', base));
      assert.deepEqual([reply.status, reply.headers['content-type'], reply.headers['content-security-policy']], [200, 'application/json; charset=utf-8', CSP]);
      return JSON.parse(reply.body);
    };
    assert.deepEqual(await read(), { version: 1, status: null, questions: [], link: null, next_question: 1, status_requested_at: null });
    await setStatus(state, 'Planning SF-210', new Date('2026-11-13T09:00:00.000Z'));
    await askQuestion(state, 'Merge <b>SF-204</b> first?', new Date('2026-11-13T09:01:00.000Z'));
    await setLink(state, 'https://claude.ai/chat/abc');
    const filled = {
      version: 1, status: { text: 'Planning SF-210', at: '2026-11-13T09:00:00.000Z' },
      questions: [{ id: 'q1', text: 'Merge <b>SF-204</b> first?', at: '2026-11-13T09:01:00.000Z' }], link: 'https://claude.ai/chat/abc', next_question: 2,
      status_requested_at: null,
    };
    assert.deepEqual(await read(), filled);
    // A job merged a minute ago: the answer stays the state alone (the Board and Zen count the landings
    // from the jobs payload).
    const merged = new Date(Date.now() - 60_000).toISOString();
    await jobs.write({ ...job, ticket: 'T-2', branch: 'T-2', state: 'pushed', updated_at: merged, mr: { host: 'github', number: 2, url: 'https://example.invalid/pull/2', state: 'merged' } });
    await jobs.appendEvent('app', 'T-2', { ts: merged, iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number: 2, url: 'https://example.invalid/pull/2', mr_state: 'merged' });
    assert.deepEqual(await read(), filled);
    // No route but POST api/coordinator/request writes it (its test follows).
    for (const path of ['api/coordinator', 'api/coordinator/status', 'api/coordinator/ask', 'api/coordinator/link']) {
      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        const reply = await fetchRaw(new URL(path, base), { method, headers: { origin: `http://127.0.0.1:${base.port}`, 'content-type': 'application/json' }, body: '{"text":"x"}' });
        assert.ok([404, 405].includes(reply.status), `${method} ${path}: ${reply.status}`);
      }
    }
    assert.equal((await readCoordinator(state)).questions.length, 1);
    // A question about a ticket, and an answered one: the card holds the open questions as
    // {id, text, at} only, never their ticket, and no receipt.
    await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, join(state, 'config'));
    await askQuestion(state, 'Split SF-9?', new Date('2026-11-13T09:02:00.000Z'), { workspace: 'app', ticket: 'SF-9', configDir: join(state, 'config') });
    await askQuestion(state, 'Answered soon?', new Date('2026-11-13T09:03:00.000Z'), { workspace: 'app', ticket: 'SF-8', configDir: join(state, 'config') });
    await answerQuestion(state, 'q3', new Date('2026-11-13T09:04:00.000Z'));
    assert.equal((await readCoordinator(state)).answered_questions.length, 1);
    const card = { ...filled, questions: [...filled.questions, { id: 'q2', text: 'Split SF-9?', at: '2026-11-13T09:02:00.000Z' }], next_question: 4 };
    assert.deepEqual(await read(), card);
    // The view reads the state directory alone.
    assert.deepEqual(await coordinatorView(state), card);
    await answerQuestion(state, 'q2');
    assert.deepEqual([(await fetchRaw(new URL('api/coordinator?x=1', base))).status, (await fetchRaw(new URL('api/coordinator/x', base))).status], [404, 404]);
    const stream = await openStream(new URL('api/stream', base));
    try {
      assert.deepEqual(await stream.next('coordinator'), {}, 'on connect: the card reads its state');
      await stream.opened();
      const opening = stream.events.length;
      dashboard.coordinatorChanged();
      dashboard.coordinatorChanged();
      assert.deepEqual(await stream.next('coordinator'), {});
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(stream.events.slice(opening).map((event) => event.event), ['coordinator'], 'two changes in one tick: one event, and nothing else');
    } finally {
      stream.close();
    }
  });
});

test('dashboard: POST api/coordinator/request records a request once while it is open, tells the pages, and is checked as every action', async () => {
  await withDashboard('dash-coordinator-request', fakeActions(), async (dashboard, { state }) => {
    const base = dashboard.url;
    const stream = await openStream(new URL('api/stream', base));
    try {
      await stream.next('coordinator');
      await stream.opened();
      const opening = stream.events.length;
      const first = await act(base, 'api/coordinator/request', {});
      assert.equal(first.status, 200, first.body);
      const answer = JSON.parse(first.body) as { ok: true; result: { requested_at: string; opened: boolean } };
      assert.deepEqual([answer.ok, answer.result.opened, Number.isFinite(Date.parse(answer.result.requested_at))], [true, true, true]);
      assert.equal(JSON.parse((await fetchRaw(new URL('api/coordinator', base))).body).status_requested_at, answer.result.requested_at);
      assert.deepEqual(await stream.next('coordinator'), {});
      // Open: the same time, nothing written, no event.
      const written = await readFile(join(state, 'coordinator.json'), 'utf8');
      const second = await act(base, 'api/coordinator/request', {});
      assert.deepEqual([second.status, JSON.parse(second.body)], [200, { ok: true, result: { requested_at: answer.result.requested_at, opened: false } }]);
      assert.equal(await readFile(join(state, 'coordinator.json'), 'utf8'), written);
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(stream.events.slice(opening).map((event) => event.event), ['coordinator'], 'one event, for the request that opened');
    } finally {
      stream.close();
    }
    // The checks of every action: the body, the Origin, the method, the update.
    for (const body of ['{"x":1}', 'null', '[]', '"x"']) {
      const reply = await act(base, 'api/coordinator/request', undefined, { body });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error.code], [400, 'invalid_body'], body);
    }
    const wrongOrigin = await act(base, 'api/coordinator/request', {}, { headers: { origin: 'http://localhost:3000' } });
    assert.deepEqual([wrongOrigin.status, JSON.parse(wrongOrigin.body).error.code], [403, 'invalid_origin']);
    const get = await fetchRaw(new URL('api/coordinator/request', base));
    assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
    await writeFile(markerPath(state), '{}');
    const updating = await act(base, 'api/coordinator/request', {});
    assert.deepEqual([updating.status, JSON.parse(updating.body).error.code], [409, 'update_in_progress']);
  });
});

test('dashboard: GET vision/<workspace> serves the stored page under its own policy with the security headers; 404 without; no write; api/workspaces and the stream flag the workspace', async () => {
  const setup = fakeSetup([workspaceRow('bookshop'), workspaceRow('web')]);
  await withDashboard('dash-vision', fakeActions(), async (dashboard, { state }) => {
    const base = dashboard.url;
    const page = (path: string) => fetchRaw(new URL(path, base));
    const missing = await page('vision/bookshop');
    assert.deepEqual([missing.status, missing.body], [404, '']);
    const config = join(temp, 'dash-vision-config');
    const source = join(temp, 'dash-vision-source');
    await mkdir(config, { recursive: true });
    await mkdir(source, { recursive: true });
    await saveRegistry({ workspaces: { bookshop: { read_checkout: '/srv/bookshop' } } }, config);
    await writeFile(join(source, 'VISION.md'), '# Bookshop\n\nV1 (observed) The shop sells <b>books</b>.\n');
    await putVision({ stateDir: state, configDir: config }, 'bookshop', 'en', source);
    const reply = await page('vision/bookshop');
    assert.deepEqual(
      [reply.status, reply.headers['content-type'], reply.headers['content-security-policy'], reply.headers['cache-control'], reply.headers['x-content-type-options'], reply.headers['referrer-policy'], reply.headers['x-frame-options']],
      [200, 'text/html; charset=utf-8', VISION_PAGE_CSP, 'no-store', 'nosniff', 'no-referrer', 'DENY'],
    );
    // The vision page's own policy forbids frames too.
    assert.ok(VISION_PAGE_CSP.endsWith("; frame-ancestors 'none'"), VISION_PAGE_CSP);
    assert.equal(reply.body, await readFile(join(state, 'vision', 'bookshop', 'page.html'), 'utf8'));
    assert.ok(reply.body.startsWith('<!doctype html>'));
    assert.ok(!reply.body.includes(state) && !reply.body.includes(source));
    for (const path of ['vision/bookshop?x=1', 'vision/web', 'vision/Bad_Name', 'vision/bookshop/x', 'vision/']) {
      const other = await page(path);
      assert.deepEqual([other.status, other.body], [404, ''], path);
    }
    for (const method of ['POST', 'PUT'] as const) {
      const write = await act(base, 'vision/bookshop', {}, { method });
      assert.deepEqual([write.status, write.headers.allow], [405, 'GET'], method);
    }
    const flagged = (payload: { workspaces: Record<string, unknown>[] }) => payload.workspaces.map((row) => [row.name, row.vision]);
    assert.deepEqual(flagged(JSON.parse((await page('api/workspaces')).body)), [['bookshop', true], ['web', undefined]]);
    const rows = JSON.parse((await page('api/workspaces')).body).workspaces as Record<string, unknown>[];
    assert.equal('vision' in rows[1]!, false);
    const stream = await openStream(new URL('api/stream', base));
    try {
      assert.deepEqual(flagged(await stream.next('workspaces')), [['bookshop', true], ['web', undefined]]);
    } finally {
      stream.close();
    }
  }, setup);
});

test('dashboard (SF-103): the digest list and one digest, a manual run and digest_running; 404 without digests', async () => {
  const summary = { id: '20261106T060000Z-scheduled', trigger: 'scheduled' as const, period: { from: '2026-11-05T06:00:00.000Z', to: '2026-11-06T06:00:00.000Z' }, ended_at: '2026-11-06T06:02:00.000Z', counts: { landed: 3, live_branches: 2, impact: 1 }, cost_usd: 0.3, error: null };
  const record = { ...summary, started_at: '2026-11-06T06:00:00.000Z', workspaces: [] };
  let running = false;
  const starts: string[] = [];
  const digests = {
    list: async () => ({ running, digests: [summary] }),
    read: async (id: string) => (id === summary.id ? record : undefined),
    start: (trigger: 'scheduled' | 'manual') => {
      starts.push(trigger);
      if (running) {
        throw new FactoryError('digest_running', 'A digest (manual) is running; it is not started twice.');
      }
      running = true;
      return { started: true as const };
    },
  } as unknown as DashboardDigests;
  await withDashboard('dash-digests', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const list = await fetchRaw(new URL('api/digests', base));
    assert.deepEqual([list.status, list.headers['content-type'], list.headers['content-security-policy']], [200, 'application/json; charset=utf-8', CSP]);
    assert.deepEqual(JSON.parse(list.body), { running: false, digests: [summary] });
    assert.deepEqual(JSON.parse((await fetchRaw(new URL(`api/digests/${summary.id}`, base))).body), record);
    for (const path of ['api/digests/20261106T060000Z-manual', 'api/digests/../x', `api/digests/${summary.id}/more`, 'api/digests?x=1']) {
      assert.equal((await fetchRaw(new URL(path, base))).status, 404, path);
    }
    assert.equal((await act(base, 'api/digests', {})).status, 405);
    const get = await act(base, 'api/digests/run', {}, { method: 'GET' });
    assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
    assert.deepEqual(JSON.parse((await act(base, 'api/digests/run', undefined, { body: '{"now":true}' })).body).error.code, 'invalid_body');
    assert.equal((await act(base, 'api/digests/run', {}, { headers: { origin: `http://localhost:${base.port}` } })).status, 403);
    assert.deepEqual(starts, []);
    assert.deepEqual(JSON.parse((await act(base, 'api/digests/run', {})).body), { ok: true, result: { started: true } });
    assert.equal(JSON.parse((await fetchRaw(new URL('api/digests', base))).body).running, true);
    const busy = await act(base, 'api/digests/run', {});
    assert.deepEqual([busy.status, JSON.parse(busy.body).error.code], [409, 'digest_running']);
    assert.deepEqual(starts, ['manual', 'manual']);
  }, undefined, { digests });
  await withDashboard('dash-no-digests', fakeActions(), async (dashboard) => {
    assert.equal((await fetchRaw(new URL('api/digests', dashboard.url))).status, 404);
    assert.equal((await act(dashboard.url, 'api/digests/run', {})).status, 404);
  });
});

test('dashboard: GET api/skills, the installed skills with their uses, the missing ones, the workspaces not read and the coordinator\'s column; GET api/skills/<name>, a skill\'s SKILL.md, refused for a path or a name not installed; no PUT', async () => {
  // A temp registry without the coordinator workspace: never the machine's.
  await withCoordinatorEnv('dash-skills-config', () => withDashboard('dash-skills', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const view = JSON.parse((await fetchRaw(new URL('api/skills', base))).body) as { skills: Array<{ name: string; description: string | null }> };
    assert.deepEqual([Object.keys(view).sort(), Object.keys(view.skills[0]!).sort()], [['coordinator', 'missing', 'skills', 'unread'], ['description', 'name', 'source', 'updated', 'used_by']]);
    assert.deepEqual(view.skills.map((skill) => [skill.name, skill.description]), [['code-review', 'The fake code-review skill'], ['grilling', 'The fake grilling skill'], ['implement', 'The fake implement skill'], ['prototype', 'The fake prototype skill'], ['tdd', 'The fake tdd skill']]);
    const text = JSON.parse((await fetchRaw(new URL('api/skills/tdd', base))).body) as { text: string; truncated: boolean };
    assert.deepEqual(text, { name: 'tdd', text: '---\nname: tdd\ndescription: The fake tdd skill\n---\n\nTest-driven development: red, then green.\n', truncated: false });
    // A path (an encoded slash, ..), a name of another form or one not installed: refused, nothing read.
    for (const path of ['api/skills/a%2Fb', 'api/skills/..%2Fskills%2Ftdd', 'api/skills/%2E%2E%2Fagents', 'api/skills/Tdd', 'api/skills/none']) {
      const refused = await fetchRaw(new URL(path, base));
      assert.deepEqual([refused.status, JSON.parse(refused.body).error.code], [400, 'skill_not_installed'], path);
    }
    // A path the URL folds (..) reaches no skill route; a deeper one is none either.
    for (const path of ['api/skills/tdd/SKILL.md', 'api/skills/tdd?x=1']) {
      assert.equal((await fetchRaw(new URL(path, base))).status, 404, path);
    }
    // Nothing switches a skill: a PUT gets 405 as at every address without one, a GET there 404.
    for (const role of ['coordinator', 'implementer']) {
      const refused = await act(base, `api/skills/roles/${role}`, { skills: ['tdd'] }, { method: 'PUT' });
      const elsewhere = await act(base, 'api/no-such-address', {}, { method: 'PUT' });
      assert.deepEqual([refused.status, refused.headers.allow, elsewhere.status, elsewhere.headers.allow], [405, 'GET', 405, 'GET'], role);
      assert.equal((await fetchRaw(new URL(`api/skills/roles/${role}`, base))).status, 404, role);
    }
  }));
});

// The coordinator's column reads the registry of process.env's SF_CONFIG_DIR: a temp one for work,
// with the coordinator workspace "sf", both restored after.
async function withCoordinatorEnv(config: string, work: () => Promise<void>): Promise<void> {
  const saved = { config: process.env.SF_CONFIG_DIR, workspace: process.env.SF_COORDINATOR_WORKSPACE };
  process.env.SF_CONFIG_DIR = join(temp, config);
  process.env.SF_COORDINATOR_WORKSPACE = 'sf';
  try {
    await work();
  } finally {
    for (const [key, value] of [['SF_CONFIG_DIR', saved.config], ['SF_COORDINATOR_WORKSPACE', saved.workspace]] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('dashboard: GET api/skills has where each skill is used and the coordinator\'s column (or why not), never the checkout\'s path; a registry that cannot be read is its error, as at api/workflows', async () => {
  await withCoordinatorEnv('dash-coordinator-config', async () => {
    await withDashboard('dash-coordinator', fakeActions(), async (dashboard, store) => {
      const base = dashboard.url;
      const none = JSON.parse((await fetchRaw(new URL('api/skills', base))).body) as { coordinator: unknown };
      assert.deepEqual(none.coordinator, { error: { code: 'no_coordinator_workspace', message: 'No coordinator workspace (SF_COORDINATOR_WORKSPACE): "sf" is not registered.' } });

      const repo = join(temp, 'dash-coordinator-repo');
      await mkdir(join(repo, '.claude'), { recursive: true });
      git(repo, 'init', '-q');
      await saveRegistry({ workspaces: { sf: { read_checkout: repo } } }, process.env.SF_CONFIG_DIR);
      const settings = join(repo, '.claude', 'settings.local.json');
      await writeFile(settings, JSON.stringify({ permissions: { allow: [] }, skillOverrides: { grilling: 'name-only', 'plugin:x': 'off' } }));
      const read = await fetchRaw(new URL('api/skills', base));
      assert.deepEqual(JSON.parse(read.body).coordinator, { workspace: 'sf', skills: { 'code-review': 'on', grilling: 'name-only', implement: 'on', prototype: 'on', tdd: 'on' } });
      assert.ok(!read.body.includes(repo), 'no checkout path reaches the page');
      // The template's lists: its one workspace is named, never "all".
      const place = (step: string) => ({ step, label: null, agent: null });
      const uses = (JSON.parse(read.body) as { skills: Array<{ name: string; used_by: unknown }> }).skills;
      assert.deepEqual(uses.find(({ name }) => name === 'tdd')!.used_by, [{ places: ['implement', 'fix', 'mr_text'].map(place), workspaces: ['sf'], all: false }]);
      assert.deepEqual(uses.find(({ name }) => name === 'prototype')!.used_by, [{ places: [{ step: 'plan:planner_session', label: 'Planner session', agent: null }], workspaces: ['sf'], all: false }]);
      // A skill installed from a local folder: the route's answer has no source for it, never the folder's path.
      const { lock } = skillsSource();
      const locked = await readFile(lock, 'utf8');
      const entries = JSON.parse(locked) as { skills: Record<string, object> };
      await writeFile(lock, JSON.stringify({ ...entries, skills: { ...entries.skills, tdd: { ...entries.skills.tdd, source: '/home/me/local', sourceType: 'local' } } }));
      try {
        const local = await fetchRaw(new URL('api/skills', base));
        assert.equal((JSON.parse(local.body) as { skills: Array<{ name: string; source: string | null }> }).skills.find(({ name }) => name === 'tdd')!.source, null);
        assert.ok(!local.body.includes('/home/me'));
      } finally {
        await writeFile(lock, locked);
      }
      // A settings file that cannot be read: the column's error, the skills still there.
      await writeFile(settings, '{ nope');
      const unreadable = JSON.parse((await fetchRaw(new URL('api/skills', base))).body) as { coordinator: { error: { code: string } }; skills: unknown[] };
      assert.deepEqual([unreadable.coordinator.error.code, unreadable.skills.length], ['coordinator_settings_unreadable', 5]);
      // The registry broken: both pages' reads fail alike.
      await writeFile(join(process.env.SF_CONFIG_DIR!, 'workspaces.json'), '{ nope');
      const [skills, workflows] = await Promise.all(['api/skills', 'api/workflows'].map((path) => fetchRaw(new URL(path, base))));
      assert.deepEqual([skills!.status, JSON.parse(skills!.body)], [workflows!.status, JSON.parse(workflows!.body)]);
      assert.equal(JSON.parse(skills!.body).error.code, 'registry_invalid');
      assert.ok(!skills!.body.includes(process.env.SF_CONFIG_DIR!));

      // With the YAML editor: its settings folder and settings, as at api/workflows (Simplify on, which the environment has off).
      const configRoot = join(temp, 'dash-coordinator-editor');
      await mkdir(join(configRoot, 'workflows'), { recursive: true });
      await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, configRoot);
      await writeFile(join(configRoot, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  simplify: {skills: [prototype]}\n');
      const edited = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { workflowEditor: { config: { ...loadConfig({ HOME: temp, SF_STATE_DIR: store.state }), simplify: true }, configRoot } });
      try {
        const { skills: rows } = JSON.parse((await fetchRaw(new URL('api/skills', edited.url))).body) as { skills: Array<{ name: string; used_by: Array<{ places: Array<{ step: string }>; workspaces: string[] }> }> };
        assert.deepEqual(rows.find(({ name }) => name === 'prototype')!.used_by.map(({ places, workspaces }) => [places.map(({ step }) => step), workspaces]), [[['plan:planner_session', 'simplify'], ['app']]]);
      } finally {
        await edited.close();
      }
    });
  });
});

test('dashboard: GET api/checks, one entry for each registered workspace in the order of their names, with its kinds, with none, or with a file that cannot be read; never the places of the findings; an empty list without a workspace; a query is an empty 404; a registry that cannot be read is its error', async () => {
  await withCoordinatorEnv('dash-checks-config', () => withDashboard('dash-checks', fakeActions(), async (dashboard, { state }) => {
    const url = new URL('api/checks', dashboard.url);
    const read = async (): Promise<unknown> => {
      const reply = await fetchRaw(url);
      assert.equal(reply.status, 200);
      return JSON.parse(reply.body);
    };
    assert.deepEqual(await read(), []);

    // Registered in another order than the answer's.
    await saveRegistry({ workspaces: Object.fromEntries(['web', 'app', 'lib'].map((name) => [name, { read_checkout: temp }])) }, process.env.SF_CONFIG_DIR);
    const kind = (sentence: string, check: 'rule' | 'code', examples: Array<{ ticket: string; problem: string }>) => ({ id: kindId(sentence), sentence, check, findings: 5, tickets: 3, examples });
    const kinds = [
      kind('Test every new error path.', 'code', [{ ticket: 'A-9', problem: 'No test <b>fails</b> the read.' }, { ticket: 'A-7', problem: 'The write has no test.' }]),
      kind('Remove the output of a search for a fault.', 'rule', []),
    ];
    const places = [{ ticket: 'A-9', run: '2026-12-20T08:00:00.000Z', iteration: 2, finding: 'R4', path: 'src/private-place.ts' }];
    await mkdir(join(state, 'findings'), { recursive: true });
    await writeKinds(state, 'app', { date: '2026-12-29', list_sha256: 'a'.repeat(64), findings: 42, tickets: 17, kinds: kinds.map((each) => ({ ...each, places })) });
    // Valid JSON without the fields of a file of kinds.
    await writeFile(join(state, 'findings', 'web.json'), '{"schema_version":1}\n');
    const app = { workspace: 'app', state: 'kinds', date: '2026-12-29', findings: 42, tickets: 17, kinds };
    const lib = { workspace: 'lib', state: 'none', date: null, findings: null, tickets: null, kinds: [] };
    assert.deepEqual(await read(), [app, lib, { ...lib, workspace: 'web', state: 'unreadable' }]);
    assert.doesNotMatch((await fetchRaw(url)).body, /private-place|places|sha256|2026-12-20/);

    for (const query of ['?x=1', '?workspace=app']) {
      const refused = await fetchRaw(new URL(`api/checks${query}`, dashboard.url));
      assert.deepEqual([refused.status, refused.body], [404, ''], query);
    }
    await writeFile(join(process.env.SF_CONFIG_DIR!, 'workspaces.json'), '{ nope');
    const broken = await fetchRaw(url);
    assert.deepEqual([broken.status >= 400, JSON.parse(broken.body).error.code], [true, 'registry_invalid']);
  }));
});

test('dashboard (SF-117, SF-654): GET api/stats with days 7, 30 or 90, or weeks 6 or 12, and a workspace; both, a repeated key, any other query or a longer path is an empty 404; POST is 405', async () => {
  await withDashboard('dash-stats', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    await jobs.write({ ...job, workspace: 'web', ticket: 'W-1', branch: 'W-1-x', state: 'working' });
    const all = await fetchRaw(new URL('api/stats?days=30', base));
    assert.deepEqual([all.status, all.headers['content-type']], [200, 'application/json; charset=utf-8']);
    const payload = JSON.parse(all.body);
    assert.deepEqual([payload.days, payload.workspace, payload.workspaces], [30, null, ['app', 'web']]);
    // The server's clock is the real one: only the jobs that are not finished are in every period.
    const rows = (data: { jobs: Array<{ workspace: string; ticket: string }> }): string[] => data.jobs.map((row) => `${row.workspace}/${row.ticket}`);
    assert.ok(rows(payload).includes('app/T-1') && rows(payload).includes('web/W-1'));
    const app = JSON.parse((await fetchRaw(new URL('api/stats?days=7&workspace=app', base))).body);
    assert.deepEqual([app.days, app.workspace, app.days_rows.length], [7, 'app', 7]);
    assert.ok(rows(app).includes('app/T-1') && rows(app).every((row) => row.startsWith('app/')));
    assert.deepEqual(app.by_workspace.map((row: { workspace: string }) => row.workspace), ['app']);
    assert.equal(JSON.parse((await fetchRaw(new URL('api/stats?days=90', base))).body).days_rows.length, 90);
    assert.equal(Object.hasOwn(payload, 'weeks'), false);
    for (const weeks of [6, 12]) {
      const weekly = JSON.parse((await fetchRaw(new URL(`api/stats?weeks=${weeks}&workspace=app`, base))).body);
      assert.deepEqual([weekly.weeks, weekly.days, weekly.workspace], [weeks, null, 'app']);
      // From a Monday through today.
      assert.equal(new Date(`${weekly.period.from}T12:00:00`).getDay(), 1);
      assert.ok(weekly.days_rows.length > 7 * (weeks - 1) && weekly.days_rows.length <= 7 * weeks);
      assert.ok(rows(weekly).includes('app/T-1') && rows(weekly).every((row) => row.startsWith('app/')));
    }
    for (const path of ['api/stats', 'api/stats?days=14', 'api/stats?days=30&x=1', 'api/stats?days=30&days=7', 'api/stats?workspace=app', 'api/stats?days=30&workspace=../x', 'api/stats/x', 'api/stats/x?days=30',
      'api/stats?weeks=7', 'api/stats?weeks=', 'api/stats?weeks=06', 'api/stats?weeks=6&days=30', 'api/stats?days=30&weeks=', 'api/stats?weeks=6&days=', 'api/stats?weeks=6&weeks=12', 'api/stats?weeks=6&weeks=6',
      'api/stats?weeks=6&x=1', 'api/stats?weeks=6&workspace=../x', 'api/stats?weeks=6&workspace=app&workspace=web']) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    const post = await act(base, 'api/stats?days=30', {});
    assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
  });
});

test('dashboard (SF-363): GET api/goals with no query or one workspace, with the token only; any other key, a repeated key, a bad name or a longer path is an empty 404; POST is 405', async () => {
  await withDashboard('dash-goals', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    await jobs.write({ ...job, workspace: 'web', ticket: 'W-1', branch: 'W-1-x', state: 'pushed', points: 3, engine: 'workflow', created_at: new Date(Date.now() - 60_000).toISOString() });
    await jobs.appendEvent('web', 'W-1', { ts: new Date().toISOString(), iteration: 0, type: 'merged_on_target', commit: null, target: 'main' });
    const all = await fetchRaw(new URL('api/goals', base));
    assert.deepEqual([all.status, all.headers['content-type']], [200, 'application/json; charset=utf-8']);
    const payload = JSON.parse(all.body);
    // Neither the answer nor a Task of it names an engine, though the run's record does.
    assert.doesNotMatch(all.body, /"engines?":/);
    assert.deepEqual([payload.workspace, payload.workspaces, payload.coverage.completed], [null, ['app', 'web'], 1]);
    assert.equal(payload.local_date, localTime(payload.generated_at)!.slice(0, 10));
    assert.deepEqual(payload.weeks[0].tickets.map((row: { workspace: string; ticket: string }) => `${row.workspace}/${row.ticket}`), ['web/W-1']);
    // Every workspace: no budget calibration; one workspace: its own, with its runs only.
    assert.equal(payload.budget_calibration, null);
    const app = JSON.parse((await fetchRaw(new URL('api/goals?workspace=app', base))).body);
    assert.deepEqual([app.workspace, app.weeks, app.coverage.completed], ['app', [], 0]);
    assert.deepEqual([app.budget_calibration.workspace, app.budget_calibration.rows.length, app.budget_calibration.rows.every((row: { observed: number }) => row.observed === 0)], ['app', 12, true]);
    const web = JSON.parse((await fetchRaw(new URL('api/goals?workspace=web', base))).body).budget_calibration;
    const observed = web.rows.filter((row: { observed: number }) => row.observed > 0).map((row: { points: number; provider: string; observed: number; reason: string | null }) => [row.points, row.provider, row.observed, row.reason]);
    assert.deepEqual([web.workspace, web.minimum_samples, observed], ['web', 5, [[3, 'claude', 1, 'insufficient_samples'], [3, 'codex', 1, 'insufficient_samples']]]);
    assert.deepEqual(Object.keys(web.coverage), ['unpointed_runs', 'undated_landings', 'truncated', 'unreadable', 'events_skipped', 'scan_incomplete']);
    const bareWorkspace = await fetchRaw(new URL('/api/goals?workspace=web', base));
    assert.deepEqual([bareWorkspace.status, bareWorkspace.body], [404, '']);
    for (const path of ['api/goals?days=7', 'api/goals?workspace=app&workspace=web', 'api/goals?workspace=app&x=1', 'api/goals?workspace=../x', 'api/goals?workspace=', 'api/goals/x', 'api/goals/x?workspace=app']) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    // Without the token in the path nothing is answered.
    const bare = await fetchRaw(new URL('/api/goals', base));
    assert.deepEqual([bare.status, bare.body], [404, '']);
    const post = await act(base, 'api/goals', {});
    assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
  });
});

// The Workflow page's read uses the registry and the overlays of process.env's SF_CONFIG_DIR: a
// temp one for work, restored after.
async function withConfigDir(config: string, work: (dir: string) => Promise<void>): Promise<void> {
  const saved = process.env.SF_CONFIG_DIR;
  const dir = join(temp, config);
  await mkdir(dir, { recursive: true });
  process.env.SF_CONFIG_DIR = dir;
  try {
    await work(dir);
  } finally {
    if (saved === undefined) {
      delete process.env.SF_CONFIG_DIR;
    } else {
      process.env.SF_CONFIG_DIR = saved;
    }
  }
}

// The values a workflow holds that the page must never get: a shell body, a credential mapping, an
// action's settings, a comment of the source, and a value and a key an invalid overlay supplies.
const WORKFLOW_SECRETS = ['SENTINEL_LOCK', 'SENTINEL_MODEL', 'C:/','SENTINEL_SHELL', 'SENTINEL_CRED_VAR', 'SENTINEL_CRED_SOURCE', 'SENTINEL_SETTING', 'SENTINEL_COMMENT', 'SENTINEL_VALUE', 'sentinel_key', 'The classic flow as data', 'SF_MODEL', 'SF_REVIEW_EFFORT'];
const WEB_OVERLAY = [
  '# SENTINEL_COMMENT: a comment of the source',
  'schema_version: 1',
  'extends: classic',
  'bindings:',
  '  commands:',
  '    lint:',
  '      shell: echo SENTINEL_SHELL',
  '      credentials:',
  '        SENTINEL_CRED_VAR: {env: SENTINEL_CRED_SOURCE}',
  '  actions:',
  '    tidy: {executor: claude, handler: implement, settings: {model: SENTINEL_SETTING}}',
  '    plain: {executor: claude, handler: implement}',
  'steps:',
  '  e2e:',
  '    lock: /srv/SENTINEL_LOCK/e2e.lock',
  '  mr_text:',
  '    model: C:/private/SENTINEL_MODEL/model',
  '  fix:',
  '    model: anthropic/claude-opus-4.5',
  '  simplify:',
  '    enabled: false',
  '  last_review:',
  '    model: opus',
  '    when: {not: {fact: fix_due, equals: true}}',
  '  tests:',
  '    lock: e2e',
  '    ports: [9000]',
  'insert_after:',
  '  - after: commit',
  '    step: {id: lint, executor: command, action: tests, command: lint, lock: null, ports: []}',
  '  - after: lint',
  '    step: {id: note, executor: claude, action: plain, model: null}',
  '',
].join('\n');

test('dashboard (SF-403): GET api/workflows: the registered workspaces sorted and the first one\'s workflow, or the named one\'s; with the token or the cookie only; any other key, a repeated key, a bad or unregistered name or a longer path is an empty 404; POST is 405', async () => {
  await withConfigDir('dash-workflows-config', async (config) => {
    await saveRegistry({ workspaces: { web: { read_checkout: join(temp, 'web-repo') }, app: { read_checkout: join(temp, 'app-repo') }, bad: { read_checkout: join(temp, 'bad-repo') } } }, config);
    await mkdir(join(config, 'workflows'));
    await writeFile(join(config, 'workflows', 'web.yaml'), WEB_OVERLAY);
    await writeFile(join(config, 'workflows', 'bad.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    escalate: SENTINEL_VALUE\n    sentinel_key: 1\n');
    await withDashboard('dash-workflows', fakeActions(), async (dashboard) => {
      const base = dashboard.url;
      const first = await fetchRaw(new URL('api/workflows', base));
      assert.deepEqual([first.status, first.headers['content-type']], [200, 'application/json; charset=utf-8']);
      const classic = JSON.parse(first.body);
      // The classic fallback: app has no overlay.
      assert.deepEqual([classic.workspaces, classic.selection.workspace, classic.selection.state, classic.selection.template_id, classic.selection.schema_version, classic.selection.overlay], [['app', 'bad', 'web'], 'app', 'ok', 'classic', 1, false]);
      assert.deepEqual(classic.selection.nodes.map((node: { id: string; parent: string | null }) => `${node.parent ?? '-'}>${node.id}`), [
        '->job', 'job>implement', 'job>fix', 'job>review_round', 'review_round>claude_review', 'review_round>codex_gate', 'job>review_stop', 'job>clean', 'job>simplify', 'job>delivery',
        'delivery>mr_prep', 'mr_prep>tests', 'mr_prep>e2e', 'delivery>mr_text', 'delivery>last_review', 'delivery>evidence', 'delivery>design_review', 'job>last_review_triage', 'job>commit', 'job>handover',
      ]);
      assert.deepEqual(classic.selection.transitions.map((edge: { id: string; from: string; status: string; to: string; cap: unknown; direction: string }) => [edge.id, edge.from, edge.status, edge.to, edge.cap, edge.direction]), [
        ['review_fix', 'review_round', 'findings', 'fix', { setting: 'SF_MAX_ITERATIONS' }, 'backward'], ['simplify_failed', 'simplify', 'fail', 'delivery', null, 'forward'],
        ['tests_fix', 'tests', 'fail', 'fix', 2, 'backward'], ['e2e_fix', 'e2e', 'fail', 'fix', 2, 'backward'],
        // One triage Fix per job, capped at 1.
        ['last_review_triage_fix', 'last_review_triage', 'findings', 'fix', 1, 'backward'],
        // The command edges, uncapped: an Accept forward to MR preparation (onto it again from it), a Say
        // or the Simplify back to the Implementer step (onto it again at its own escalation).
        ...STOCK_EDGES.map((edge) => [edge.id, edge.from.node, edge.from.status, edge.to, null, edge.from.node === edge.to ? 'self' : edge.to === 'mr_prep' ? 'forward' : 'backward']),
      ]);
      // Uncapped: the command edges and simplify_failed.
      assert.deepEqual(classic.selection.transitions.filter((edge: { cap: unknown }) => edge.cap === null).length, STOCK_EDGES.length + 1);
      assert.deepEqual(classic.selection.transitions.find((edge: { id: string }) => edge.id === 'say_gate_rounds_fix').when, '(command_say = true and gate_rounds = true and owns_fix = true)');
      // Each transition's answer and stop from the facts its when requires true; command for every command edge.
      const answerOf = (id: string) => { const edge = classic.selection.transitions.find((entry: { id: string }) => entry.id === id); return [edge.answer, edge.stop, edge.command]; };
      assert.deepEqual(['review_fix', 'accept_review_churn', 'say_escalated_fix', 'retry_tests_unavailable', 'apply_simplify', 'skip_simplify', 'say_mr_conflict_implement', 'say_mr_conflict_fix'].map(answerOf), [
        [null, null, false], ['accept', 'review_churn', true], ['say', 'escalated', true], ['retry', 'tests_unavailable', true], ['simplify', 'simplify_offered', true], ['accept', 'simplify_offered', true],
        ['say', 'mr_conflict', true], ['say', 'mr_conflict', true],
      ]);
      assert.deepEqual(classic.selection.transitions.filter((edge: { command: boolean }) => edge.command).map((edge: { id: string }) => edge.id), STOCK_EDGES.map((edge) => edge.id));
      assert.deepEqual([classic.selection.limits.iterations, classic.selection.limits.stalled_gate_rounds, classic.selection.limits.gate_token_budget], [null, 5, { tokens_per_block: 5_000_000, changed_lines_per_block: 2000 }]);
      const joinOf = (id: string) => classic.selection.nodes.find((node: { id: string }) => node.id === id).join;
      assert.deepEqual([joinOf('job'), joinOf('review_round'), joinOf('delivery'), joinOf('mr_prep')], [null, 'all_pass', null, 'all_pass']);
      const fix = classic.selection.nodes.find((node: { id: string }) => node.id === 'fix');
      assert.deepEqual([fix.executor_kind, fix.model, fix.when, fix.session, fix.enabled], ['agent', null, 'fix_due = true', { resume: 'implement' }, true]);
      // Where model and effort come from: implement's action binds a model setting and no effort;
      // claude_review's binds both; a command step declares neither.
      const sources = (id: string) => { const node = classic.selection.nodes.find((entry: { id: string }) => entry.id === id); return [node.model_from, node.effort_from]; };
      assert.deepEqual([sources('implement'), sources('claude_review'), sources('tests')], [['setting', 'undeclared'], ['setting', 'setting'], ['undeclared', 'undeclared']]);
      // Every step's lines in the YAML start at its id and hold its fields.
      const yaml = classic.selection.yaml.split('\n');
      for (const node of classic.selection.nodes.filter((entry: { type: string }) => entry.type === 'step')) {
        const range = classic.selection.lines[node.id];
        assert.match(yaml[range.start - 1], new RegExp(`id: ${node.id}$`), node.id);
        assert.ok(range.end >= range.start + 2, node.id);
        assert.ok(yaml.slice(range.start - 1, range.end).some((line: string) => line.includes(`action: ${node.action}`)), node.id);
      }
      assert.deepEqual(yaml.slice(classic.selection.lines.tests.start - 1, classic.selection.lines.tests.end).map((line: string) => line.trim()), [
        '- id: tests', 'executor: command', 'action: tests', 'timeout_ms: null', 'floor: tests', 'command: tests', 'lock: null', 'ports: []',
      ]);

      // web: its overlay merged, the disabled optional step kept and marked, the inserted step and
      // the patched fields; nothing of the shell body, the credentials, the settings or the source.
      const webReply = await fetchRaw(new URL('api/workflows?workspace=web', base));
      const web = JSON.parse(webReply.body);
      assert.deepEqual([web.workspaces, web.selection.workspace, web.selection.overlay], [['app', 'bad', 'web'], 'web', true]);
      const step = (id: string) => web.selection.nodes.find((node: { id: string }) => node.id === id);
      assert.deepEqual([step('simplify').enabled, step('simplify').optional], [false, true]);
      assert.deepEqual([step('last_review').model, step('last_review').when], ['opus', 'not (fix_due = true)']);
      assert.deepEqual([step('tests').lock, step('tests').ports, step('tests').command], ['e2e', [9000], 'tests']);
      assert.deepEqual([step('lint').parent, step('lint').command, step('lint').executor_kind], ['job', 'lint', 'command']);
      assert.deepEqual(web.selection.nodes.map((node: { id: string }) => node.id).slice(-4), ['commit', 'lint', 'note', 'handover']);
      // A literal model is the step's; a declared null without the action's setting is the executor's default.
      assert.deepEqual([step('last_review').model_from, step('note').model, step('note').model_from, step('note').effort_from], ['step', null, 'default', 'undeclared']);
      const webYaml: string[] = web.selection.yaml.split('\n');
      // A lock that is a path reaches neither the JSON nor the YAML; a plain lock name does.
      assert.equal(step('e2e').lock, NOT_SHOWN);
      assert.ok(webYaml.slice(web.selection.lines.e2e.start - 1, web.selection.lines.e2e.end).some((line) => line.includes('lock:') && line.includes(NOT_SHOWN)));
      assert.ok(webYaml.slice(web.selection.lines.tests.start - 1, web.selection.lines.tests.end).some((line) => line.trim() === 'lock: e2e'));
      // A model that may be a path (a drive letter, more than one "/") neither; a model ID does.
      assert.deepEqual([step('mr_text').model, step('mr_text').model_from, step('fix').model, step('last_review').model], [NOT_SHOWN, 'step', 'anthropic/claude-opus-4.5', 'opus']);
      assert.ok(webYaml.slice(web.selection.lines.mr_text.start - 1, web.selection.lines.mr_text.end).some((line) => line.includes('model:') && line.includes(NOT_SHOWN)));
      assert.ok(webYaml.slice(web.selection.lines.fix.start - 1, web.selection.lines.fix.end).some((line) => line.trim() === 'model: anthropic/claude-opus-4.5'));
      assert.deepEqual(webYaml.slice(web.selection.lines.simplify.start - 1, web.selection.lines.simplify.end).map((line) => line.trim()).filter((line) => line.startsWith('enabled') || line.startsWith('optional')), ['optional: true', 'enabled: false']);
      assert.ok(webYaml.includes('  commands:') && webYaml.includes('    - lint'), 'the command bindings by name');
      // The template's planning names the settings its stages read, and the plan check's policy the
      // settings it inherits from, for a stage's detail (SF_REVIEW_EFFORT among them); SF-416: the
      // settings rows, each step's action settings, its launch's and Simplify's switch name the
      // settings they resolve, and so does what holds under each value a person can choose; no other part of the answer
      // names a setting.
      const planningSettings = (body: string): string[] => JSON.parse(body).selection.planning.stages.flatMap((stage: { settings: Array<{ name: string }> }) => stage.settings.map((setting) => setting.name));
      const policySettings = (body: string): unknown => JSON.parse(body).selection.planning.stages.find((stage: { id: string }) => stage.id === 'task_check').policy.claude.effort.setting;
      const withoutPlanningSettings = (body: string): string => {
        const value = JSON.parse(body);
        for (const stage of value.selection.planning.stages) {
          stage.settings = [];
          stage.policy = null;
        }
        value.selection.settings = [];
        for (const node of value.selection.nodes) {
          node.action_settings = [];
          node.launch_settings = null;
          node.enabled_setting = null;
        }
        for (const choice of Object.values<{ below: { setting: string | null } }>(value.selection.choices)) {
          choice.below.setting = null;
        }
        return JSON.stringify(value);
      };
      assert.deepEqual(web.selection.choices['steps.implement.model'], { agent: 'claude', own: false, below:{ value: null, from: 'default', setting: 'SF_MODEL' } });
      // web's names in use, without the one that may be a path.
      assert.deepEqual(web.form.models, { claude: ['anthropic/claude-opus-4.5', 'opus'], codex: [] });
      assert.ok(planningSettings(first.body).includes('SF_REVIEW_EFFORT') && planningSettings(webReply.body).includes('SF_REVIEW_EFFORT'));
      assert.deepEqual([policySettings(first.body), policySettings(webReply.body)], ['SF_REVIEW_EFFORT', 'SF_REVIEW_EFFORT']);
      for (const secret of [...WORKFLOW_SECRETS, temp, config]) {
        assert.ok(!withoutPlanningSettings(webReply.body).includes(secret), secret);
        assert.ok(!withoutPlanningSettings(first.body).includes(secret), secret);
        assert.ok(secret.startsWith('SF_') || (!webReply.body.includes(secret) && !first.body.includes(secret)), secret);
      }
      // The settings of the reviews are named in job_reviews alone.
      for (const { body } of [first, webReply]) {
        const { selection: { job_reviews: reviews, ...rest }, ...payload } = JSON.parse(body);
        const names = ['SF_CLAUDE_REVIEW', 'SF_GATE_LEVEL', 'SF_GATE_FULL_PATHS', 'SF_SENSITIVE_PATHS'];
        assert.deepEqual(Object.values<{ setting: string }>(reviews).map(({ setting }) => setting), names);
        for (const name of names) {
          assert.ok(!JSON.stringify({ ...payload, selection: rest }).includes(name), name);
        }
      }
      // Isolation: web's overlay never reaches app's workflow.
      assert.ok(!first.body.includes('"lint"') && !classic.selection.yaml.includes('lint'));

      // An invalid overlay: a fixed diagnostic, the picker's names still there.
      const badReply = await fetchRaw(new URL('api/workflows?workspace=bad', base));
      const bad = JSON.parse(badReply.body);
      assert.deepEqual(bad, {
        workspaces: ['app', 'bad', 'web'],
        selection: { workspace: 'bad', state: 'invalid', diagnostic: { message: 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.', file: 'workflows/bad.yaml', line: 5, column: 5, problems: 2 } },
        // Without the editor configured, it says no editing.
        can_edit_overlay: false,
        ticket_workflows: [{ id: 'classic', description: '', code: false, default: false, problem: 'This workflow could not be loaded. Run sf workflow validate for details.' }],
      });
      for (const secret of [...WORKFLOW_SECRETS, temp, 'Expected boolean', 'Unknown field', 'escalate']) {
        assert.ok(!badReply.body.includes(secret), secret);
      }

      // A change to an overlay is read again: app now extends classic with one patch.
      await writeFile(join(config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  handover:\n    enabled: false\n');
      const changed = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', base))).body);
      assert.deepEqual([changed.selection.overlay, changed.selection.nodes.at(-1).id, changed.selection.nodes.at(-1).enabled], [true, 'handover', false]);

      for (const path of ['api/workflows?x=1', 'api/workflows?workspace=app&workspace=web', 'api/workflows?workspace=app&x=1', 'api/workflows?workspace=../x', 'api/workflows?workspace=', 'api/workflows?workspace=App',
        'api/workflows?workspace=nope', 'api/workflows/x', 'api/workflows/app', 'api/workflows/x?workspace=app']) {
        const reply = await fetchRaw(new URL(path, base));
        assert.deepEqual([reply.status, reply.body], [404, ''], path);
      }
      // Without the token in the path nothing is answered; with the cookie of a token visit it is.
      const token = base.pathname.split('/')[2]!;
      const bare = await fetchRaw(new URL('/api/workflows', base));
      assert.deepEqual([bare.status, bare.body], [404, '']);
      const cookie = await fetchRaw(new URL('/api/workflows?workspace=web', base), { headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, 'local')}` } });
      assert.deepEqual([cookie.status, JSON.parse(cookie.body).selection.workspace], [200, 'web']);
      const wrongCookie = await fetchRaw(new URL('/api/workflows', base), { headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, 'remote')}` } });
      assert.deepEqual([wrongCookie.status, wrongCookie.body], [404, '']);
      const post = await act(base, 'api/workflows', {});
      assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
    });
  });
});

// Own workflow files: one with comments, line ends of Windows and no line end at its end, one that is no
// text at all, and what the factory refuses to read, also where a file stands behind it.
const NOTES_FILE = Buffer.from(['# What the notes are for: Überblick', 'schema_version: 1', 'id: notes', 'description: Reads the notes.', 'flow:', '  id: read', '  kind: sequential', '  children:', '    - {id: like_it, action: run, shell: "./ask.sh"} # last'].join('\r\n'));
const BROKEN_FILE = Buffer.from([0x66, 0x6c, 0x6f, 0x77, 0x3a, 0x20, 0x5b, 0xff, 0xfe, 0x0d, 0x0a]);
const FILE_DATE = new Date('2026-12-04T10:20:30.000Z');

async function workflowFolders(config: string): Promise<void> {
  const checkout = { read_checkout: join(temp, 'app-repo') };
  await saveRegistry({ workspaces: { web: checkout, shut: checkout, app: checkout, bare: checkout } }, config);
  const folder = (name: string): string => join(config, 'workflows', name);
  for (const name of ['app', 'web', 'elsewhere']) {
    await mkdir(folder(name), { recursive: true });
  }
  await writeFile(join(folder('app'), 'notes.yaml'), NOTES_FILE);
  await writeFile(join(folder('app'), 'broken.yaml'), BROKEN_FILE);
  await writeFile(join(folder('app'), 'Bad Name.yaml'), NOTES_FILE);
  await writeFile(join(folder('app'), 'classic.yaml'), NOTES_FILE);
  await writeFile(join(config, 'outside.yaml'), NOTES_FILE);
  await symlink(join(config, 'outside.yaml'), join(folder('app'), 'link.yaml'));
  await link(join(config, 'outside.yaml'), join(folder('app'), 'hard.yaml'));
  await mkdir(join(folder('app'), 'dir.yaml'));
  execFileSync('mkfifo', [join(folder('app'), 'pipe.yaml')]);
  for (const name of ['notes', 'broken']) {
    await utimes(join(folder('app'), `${name}.yaml`), FILE_DATE, FILE_DATE);
  }
  // app's own workflow is its default, with settings beside it.
  await writeFile(`${folder('app')}.yaml`, 'schema_version: 1\nextends: notes\n');
  // web's settings cannot be used, beside an own file that can be read.
  await writeFile(join(folder('web'), 'notes.yaml'), NOTES_FILE.toString('utf8').replace('Reads the notes.', 'Of web.'));
  await utimes(join(folder('web'), 'notes.yaml'), FILE_DATE, FILE_DATE);
  await writeFile(`${folder('web')}.yaml`, 'schema_version: 1\nextends: classic\nunknown_key: 1\n');
  // The folder of shut is a link, so it cannot be listed. bare has none.
  await symlink(folder('elsewhere'), folder('shut'));
}

test('dashboard: GET api/workflow-list: every registered workspace with the choices of New ticket, each with its source, the time of an own file and whether it can be downloaded; a folder that cannot be listed gives no rows; the answer of api/workflows stays', async () => {
  await withConfigDir('dash-workflow-list', async (config) => {
    await workflowFolders(config);
    await withDashboard('dash-workflow-list-state', fakeActions(), async (dashboard) => {
      const reply = await fetchRaw(new URL('api/workflow-list', dashboard.url));
      assert.deepEqual([reply.status, reply.headers['content-type']], [200, 'application/json; charset=utf-8']);
      const { workspaces } = JSON.parse(reply.body) as WorkflowListPayload;
      const rowsOf = (name: string) => workspaces.find(({ workspace }) => workspace === name)!.rows;
      const at = FILE_DATE.toISOString();
      assert.deepEqual(workspaces.map(({ workspace }) => workspace), ['app', 'bare', 'shut', 'web']);
      assert.deepEqual(rowsOf('app')!.map(({ id, default: usual, problem, source, changed_at: changed, exportable }) => [id, usual, problem !== null, source, changed, exportable]), [
        ['notes', true, false, 'own', at, true], ['classic', false, false, 'template', null, false], ['broken', false, true, 'own', at, true], ['dir', false, true, 'own', null, false],
        ['hard', false, true, 'own', null, false], ['link', false, true, 'own', null, false], ['pipe', false, true, 'own', null, false],
        ['Bad Name.yaml', false, true, 'invalid-name', null, false], ['classic.yaml', false, true, 'invalid-name', null, false],
      ]);
      assert.deepEqual(rowsOf('bare')!.map(({ id, default: usual, problem, source, exportable }) => [id, usual, problem, source, exportable]), [['classic', true, null, 'template', false]]);
      assert.equal(rowsOf('shut'), null);
      // Unusable settings: no default and no usable choice, but the own file keeps its source and its time.
      assert.deepEqual(rowsOf('web')!.map(({ id, default: usual, problem, source, changed_at: changed, exportable }) => [id, usual, problem !== null, source, changed, exportable]), [
        ['classic', false, true, 'template', null, false], ['notes', false, true, 'own', at, true],
      ]);
      // The choices are those of New ticket, whose answer has no field more.
      for (const name of ['app', 'bare', 'web']) {
        const choices = rowsOf(name)!.map(({ source: _source, changed_at: _changed, exportable: _exportable, follows_shared: follows, follows_default: starts, ...choice }) => {
          assert.deepEqual([follows, starts], [false, false], `${name} ${choice.id}: there are no shared settings, and no file starts from the default`);
          return choice;
        });
        assert.deepEqual(choices, await ticketWorkflows(name, config), name);
        assert.deepEqual(JSON.parse((await fetchRaw(new URL(`api/workflows?workspace=${name}`, dashboard.url))).body).ticket_workflows, choices, name);
      }
      for (const secret of [temp, config, 'outside', 'symbolic link', 'unknown_key']) {
        assert.ok(!reply.body.includes(secret), secret);
      }
      await saveRegistry({ workspaces: {} }, config);
      assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body), { workspaces: [] });
      // A registry that cannot be read is no empty one.
      await writeFile(join(config, 'workspaces.json'), '{');
      assert.notEqual((await fetchRaw(new URL('api/workflow-list', dashboard.url))).status, 200);
    });
  });
});

test('dashboard: GET api/workflow-export sends the exact bytes of an own workflow, also of a broken one and of the default; a template, an invalid name, a refused file and whatever is not there are an empty 404', async () => {
  await withConfigDir('dash-workflow-export', async (config) => {
    await workflowFolders(config);
    await withDashboard('dash-workflow-export-state', fakeActions(), async (dashboard) => {
      const get = (query: string) => fetchRaw(new URL(`api/workflow-export?${query}`, dashboard.url));
      const web = await readFile(join(config, 'workflows', 'web', 'notes.yaml'));
      for (const [workspace, id, bytes] of [['app', 'notes', NOTES_FILE], ['app', 'broken', BROKEN_FILE], ['web', 'notes', web]] as const) {
        for (const query of [`workspace=${workspace}&id=${id}`, `id=${id}&workspace=${workspace}`]) {
          const { status, headers, raw } = await get(query);
          assert.deepEqual([status, headers['content-type'], headers['content-disposition'], headers['x-content-type-options']], [200, 'application/yaml', `attachment; filename="${id}.yaml"`, 'nosniff'], query);
          assert.ok(raw.equals(bytes), query);
        }
      }
      for (const query of [
        'workspace=app&id=classic', 'workspace=bare&id=classic', 'workspace=app&id=shared', 'workspace=_shared&id=notes', 'workspace=app&id=_shared', 'workspace=app&id=app',
        'workspace=app&id=link', 'workspace=app&id=hard', 'workspace=app&id=dir', 'workspace=app&id=pipe', 'workspace=app&id=Bad+Name', 'workspace=app&id=Bad+Name.yaml', 'workspace=app&id=classic.yaml', 'workspace=app&id=notes.yaml',
        'workspace=app&id=nope', 'workspace=app&id=../web/notes', 'workspace=nope&id=notes', 'workspace=elsewhere&id=notes', 'workspace=constructor&id=notes', 'workspace=../workflows/app&id=notes', 'workspace=shut&id=notes',
        '', 'workspace=app', 'id=notes', 'workspace=&id=notes', 'workspace=app&id=', 'workspace=app&id=notes&x=1', 'workspace=app&x=notes',
        'workspace=app&workspace=app&id=notes', 'workspace=app&id=notes&id=notes', 'workspace=app&workspace=app', 'id=notes&id=notes',
      ]) {
        const reply = await get(query);
        assert.deepEqual([reply.status, reply.body], [404, ''], query);
      }
      for (const path of ['api/workflow-list?x=1', 'api/workflow-list?workspace=app', 'api/workflow-list/app', 'api/workflow-export/app/notes']) {
        const reply = await fetchRaw(new URL(path, dashboard.url));
        assert.deepEqual([reply.status, reply.body], [404, ''], path);
      }
    });
  });
});

// The own files that the page of a workflow adds to those of workflowFolders: a complete one with
// comments, one of differences, and one that names a missing skill on its line 9.
const QUIET_FILE = NOTES_FILE.toString('utf8').replace('id: notes', 'id: quiet');
const CAREFUL_FILE = '# Only what differs.\nschema_version: 1\nextends: classic\nsteps:\n  codex_gate: {effort: low}\n\n';
const SKILLED_FILE = 'schema_version: 1\nid: skilled\ndescription: Needs a skill.\nflow:\n  id: read\n  kind: sequential\n  children:\n    - {id: first, action: ask, text: "Go on?"}\n    - {id: second, action: skill, skills: [nobody-has-this-skill]} # missing\n';
const UNLOADED = 'This workflow could not be loaded. Run sf workflow validate for details.';
const NO_SKILL = 'This workflow names a skill that is not installed.';
const NO_EDITOR = 'This dashboard cannot save workflow files.';
const BY_HAND = 'A workflow with this name is changed by hand in the settings folder.';
const NOT_TEXT = 'It must be UTF-8 text without NUL characters, at most 65,536 bytes.';
const digestOf = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

async function pageFolders(config: string): Promise<void> {
  await workflowFolders(config);
  for (const [name, text] of [['quiet', QUIET_FILE], ['careful', CAREFUL_FILE], ['skilled', SKILLED_FILE]] as const) {
    await writeFile(join(config, 'workflows', 'app', `${name}.yaml`), text);
  }
}

test('dashboard: GET api/workflow: a workflow of the list with its steps, its description, its file and the saved text whole, also of a template; without the planning and what follows the merge; the default is named and nothing more', async () => {
  await withConfigDir('dash-workflow-file', async (config) => {
    await pageFolders(config);
    await withDashboard('dash-workflow-file-state', fakeActions(), async (dashboard) => {
      const get = (query: string) => fetchRaw(new URL(`api/workflow?${query}`, dashboard.url));
      const read = async (workspace: string, id: string): Promise<WorkflowFilePayload> => {
        const reply = await get(`workspace=${workspace}&id=${id}`);
        assert.deepEqual([reply.status, reply.headers['content-type']], [200, 'application/json; charset=utf-8'], reply.body);
        return JSON.parse(reply.body);
      };
      const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload;
      const listed = (id: string) => workspaces.find(({ workspace }) => workspace === 'app')!.rows!.find((row) => row.id === id)!;
      const classic = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
      for (const [id, file, text, first] of [
        ['quiet', 'workflows/app/quiet.yaml', QUIET_FILE, 'like_it'], ['careful', 'workflows/app/careful.yaml', CAREFUL_FILE, 'implement'], ['classic', 'classic.yaml', classic, 'implement'],
      ] as const) {
        const answer = await read('app', id);
        const [edit, digest] = id === 'classic' ? [[], []] : [['edit_problem'], ['saved_sha256']];
        assert.deepEqual(Object.keys(answer).sort(), ['can_edit_overlay', 'codex_defaults', 'description', ...edit, 'file', 'id', ...digest, 'saved_text', 'selection', 'workspaces'], id);
        assert.deepEqual([answer.saved_sha256, answer.edit_problem], id === 'classic' ? [undefined, undefined] : [digestOf(text), NO_EDITOR], id);
        assert.deepEqual([answer.workspaces, answer.can_edit_overlay, answer.id, answer.file, answer.description], [['app', 'bare', 'shut', 'web'], false, id, file, listed(id).description], id);
        assert.equal(answer.saved_text, text, id);
        const { selection } = answer;
        assert.ok(selection?.state === 'ok', id);
        assert.deepEqual([selection.workspace, selection.nodes.find((node) => node.type === 'step')!.id, selection.planning, Object.hasOwn(selection, 'landing')], ['app', first, null, false], id);
      }
      // The same bytes as Export gives.
      assert.equal((await fetchRaw(new URL('api/workflow-export?workspace=app&id=quiet', dashboard.url))).body, QUIET_FILE);
      // The settings that have this template show both.
      const settings = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=bare', dashboard.url))).body).selection;
      assert.ok(settings.planning.stages.length > 0 && settings.landing.stages.length > 0);

      // Either order of the two keys. The default: a template, one whose folder cannot be listed, and an own file.
      assert.equal(JSON.parse((await get('id=quiet&workspace=app')).body).id, 'quiet');
      for (const [workspace, id] of [['bare', 'classic'], ['shut', 'classic']] as const) {
        assert.deepEqual(await read(workspace, id), { default: true }, workspace);
      }
      assert.deepEqual(await read('app', 'notes'), {
        default: true, file: 'workflows/app/notes.yaml', description: listed('notes').description, saved_text: NOTES_FILE.toString('utf8'), saved_sha256: digestOf(NOTES_FILE), edit_problem: NO_EDITOR,
      });
    });
  });
});

test('dashboard: GET api/workflow of a workflow that cannot be used: the reason of the list with the place in the file, and the text also when it does not load; no text for a file that is not read; settings that do not load are named beside the own file', async () => {
  await withConfigDir('dash-workflow-refused', async (config) => {
    await pageFolders(config);
    await withDashboard('dash-workflow-refused-state', fakeActions(), async (dashboard) => {
      const classic = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
      const web = await readFile(join(config, 'workflows', 'web', 'notes.yaml'), 'utf8');
      const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload;
      for (const [workspace, id, message, file, at, saved] of [
        ['app', 'skilled', NO_SKILL, 'workflows/app/skilled.yaml', 9, SKILLED_FILE], ['app', 'broken', UNLOADED, 'workflows/app/broken.yaml', 2, BROKEN_FILE.toString('utf8')],
        ...['dir', 'hard', 'link', 'pipe'].map((name) => ['app', name, UNLOADED, `workflows/app/${name}.yaml`, null, null] as const),
        ['web', 'notes', UNLOADED, 'workflows/web.yaml', 3, web], ['web', 'classic', UNLOADED, 'workflows/web.yaml', 3, classic],
      ] as const) {
        const reply = await fetchRaw(new URL(`api/workflow?workspace=${workspace}&id=${id}`, dashboard.url));
        assert.equal(reply.status, 200, id);
        const answer = JSON.parse(reply.body) as WorkflowFilePayload;
        assert.ok(answer.selection?.state === 'invalid', id);
        const { diagnostic } = answer.selection;
        assert.deepEqual([diagnostic.message, diagnostic.file, diagnostic.line, answer.saved_text], [message, file, at, saved], `${workspace} ${id}`);
        assert.equal(diagnostic.message, workspaces.find((each) => each.workspace === workspace)!.rows!.find((row) => row.id === id)!.problem, id);
        assert.deepEqual([answer.id, answer.file, Object.hasOwn(answer, 'codex_defaults')], [id, id === 'classic' ? 'classic.yaml' : `workflows/${workspace}/${id}.yaml`, false], id);
        assert.ok(!reply.body.includes(temp) && !reply.body.includes('outside'), id);
        // A file that is not read has no digest and no problem. A template has neither field. The
        // digest is that of the bytes: those of the broken file are no UTF-8.
        const bytes = saved === null || id === 'classic' ? null : await readFile(join(config, file.includes(id) ? file : `workflows/${workspace}/${id}.yaml`));
        assert.deepEqual([answer.saved_sha256, answer.edit_problem], id === 'classic' ? [undefined, undefined] : bytes === null ? [null, null] : [digestOf(bytes), NO_EDITOR], id);
      }
    });
  });
});

test('dashboard: GET api/workflow of an own file has the digest of the bytes on disk and says why a save would refuse the file: an ID over 100 characters before a text that is no UTF-8, has a NUL or is too large; without the editor every readable file has the one problem', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-workflow-edit-problem');
  try {
    const folder = join(configRoot, 'workflows', 'app');
    await mkdir(folder);
    const long = 'w'.repeat(101);
    const marked = `${String.fromCharCode(0xfeff)}id: marked\r\nflow: [\r\n`;
    const files: Array<[id: string, bytes: Buffer, problem: string | null]> = [
      ['quiet', Buffer.from(QUIET_FILE), null],
      ['marked', Buffer.from(marked), null],
      ['latin', Buffer.from([0x23, 0x20, 0xe9, 0x0a]), NOT_TEXT],
      ['nul', Buffer.from('# a\0b\n'), NOT_TEXT],
      ['full', Buffer.from(`#${'x'.repeat(65_534)}\n`), null],
      ['large', Buffer.from(`#${'x'.repeat(65_535)}\n`), NOT_TEXT],
      ['w'.repeat(100), Buffer.from(QUIET_FILE), null],
      [long, Buffer.from([0xe9]), BY_HAND],
    ];
    for (const [id, bytes] of files) {
      await writeFile(join(folder, `${id}.yaml`), bytes);
    }
    const read = async (at: URL, id: string): Promise<WorkflowFilePayload> => JSON.parse((await fetchRaw(new URL(`api/workflow?workspace=app&id=${id}`, at))).body);
    for (const [id, bytes, problem] of files) {
      const answer = await read(dashboard.url, id);
      assert.deepEqual([answer.saved_text, answer.saved_sha256, answer.edit_problem], [bytes.toString('utf8'), digestOf(bytes), problem], id.slice(0, 10));
    }
    assert.equal((await read(dashboard.url, 'marked')).saved_text, marked);
    // The page can send the digest that it read; the ID of 101 characters is refused as a request.
    const save = (id: string, content: string, sha256: string) => act(dashboard.url, 'api/workspaces/app/workflow-file', { id, content, sha256 });
    const saved = await save('quiet', `${QUIET_FILE}# more\n`, digestOf(QUIET_FILE));
    assert.deepEqual([saved.status, JSON.parse(saved.body).result.sha256], [200, digestOf(`${QUIET_FILE}# more\n`)]);
    const refused = await save(long, QUIET_FILE, digestOf(Buffer.from([0xe9])));
    assert.deepEqual([refused.status, JSON.parse(refused.body).error.code], [400, 'invalid_body']);
    assert.ok((await readFile(join(folder, `${long}.yaml`))).equals(Buffer.from([0xe9])));

    await withConfigDir(relative(temp, configRoot), () => withDashboard('dash-workflow-edit-problem-state', fakeActions(), async (without) => {
      for (const [id, bytes] of files) {
        const answer = await read(without.url, id);
        assert.deepEqual([answer.saved_sha256, answer.edit_problem], [digestOf(id === 'quiet' ? `${QUIET_FILE}# more\n` : bytes), NO_EDITOR], id.slice(0, 10));
      }
    }));
  } finally {
    await dashboard.close();
  }
});

test('dashboard: GET api/workflow of a default that is a file of differences has its text, digest and description under the ID of the file; the template under it keeps its ordinary answer', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-workflow-own-default');
  try {
    await mkdir(join(configRoot, 'workflows', 'app'));
    await writeFile(join(configRoot, 'workflows', 'app', 'careful.yaml'), CAREFUL_FILE);
    await writeFile(join(configRoot, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: careful\n');
    const read = async (id: string) => JSON.parse((await fetchRaw(new URL(`api/workflow?workspace=app&id=${id}`, dashboard.url))).body);
    const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload;
    const row = workspaces.find(({ workspace }) => workspace === 'app')!.rows!.find(({ id }) => id === 'careful')!;
    assert.deepEqual([row.default, row.description !== ''], [true, true]);
    assert.deepEqual(await read('careful'), {
      default: true, file: 'workflows/app/careful.yaml', description: row.description, saved_text: CAREFUL_FILE, saved_sha256: digestOf(CAREFUL_FILE), edit_problem: null,
    });
    const classic = await read('classic');
    assert.deepEqual([classic.id, classic.file, classic.selection.state], ['classic', 'classic.yaml', 'ok']);
    assert.ok(!('default' in classic || 'saved_sha256' in classic || 'edit_problem' in classic));
  } finally {
    await dashboard.close();
  }
});

test('dashboard: GET api/workflow is an empty 404 for a query that is not both keys once, a workspace that is not registered, _shared and an ID that the list does not have or no workflow can have; a folder that cannot be listed fails', async () => {
  await withConfigDir('dash-workflow-unknown', async (config) => {
    await pageFolders(config);
    await withDashboard('dash-workflow-unknown-state', fakeActions(), async (dashboard) => {
      for (const query of [
        '', 'workspace=app', 'id=quiet', 'workspace=&id=quiet', 'workspace=app&id=', 'workspace=app&id=quiet&x=1', 'workspace=app&x=quiet', 'workspace=app&workspace=app&id=quiet', 'workspace=app&id=quiet&id=quiet', 'workspace=app&workspace=app',
        'workspace=nope&id=quiet', 'workspace=nope&id=classic', 'workspace=elsewhere&id=notes', 'workspace=constructor&id=notes', 'workspace=_shared&id=classic', 'workspace=_shared&id=notes', 'workspace=../workflows/app&id=quiet',
        'workspace=app&id=nope', 'workspace=app&id=shared', 'workspace=app&id=_shared', 'workspace=app&id=../web/notes', 'workspace=app&id=quiet.yaml', 'workspace=app&id=Bad+Name', 'workspace=app&id=Bad+Name.yaml', 'workspace=app&id=classic.yaml',
        'workspace=bare&id=notes',
      ]) {
        const reply = await fetchRaw(new URL(`api/workflow?${query}`, dashboard.url));
        assert.deepEqual([reply.status, reply.body], [404, ''], query);
      }
      assert.equal((await fetchRaw(new URL('api/workflow/app/quiet', dashboard.url))).status, 404);
      // Whether that workflow is there cannot be said.
      const shut = await fetchRaw(new URL('api/workflow?workspace=shut&id=notes', dashboard.url));
      assert.equal(shut.status, 500);
      assert.ok(!shut.body.includes(temp));
    });
  });
});

test('dashboard: GET api/workflow of a file that stops loading, starts to, goes or cannot be read after the list was read fails, and the next read shows the new state; one that the list refuses and that cannot be read then has no text', async () => {
  await withConfigDir('dash-workflow-changed', async (config) => {
    await pageFolders(config);
    const path = join(config, 'workflows', 'app', 'quiet.yaml');
    // Counts the opens of the file and changes it right before the one numbered at.
    let opens = 0;
    let at = 0;
    let change = async (): Promise<void> => undefined;
    const open = fs.promises.open;
    const mocked = mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      if (String(args[0]).endsWith('/quiet.yaml')) {
        opens += 1;
        if (opens === at) {
          await change();
        }
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      await withDashboard('dash-workflow-changed-state', fakeActions(), async (dashboard) => {
        const read = async () => {
          opens = 0;
          const reply = await fetchRaw(new URL('api/workflow?workspace=app&id=quiet', dashboard.url));
          return { status: reply.status, answer: reply.body === '' ? null : JSON.parse(reply.body) };
        };
        const missing = QUIET_FILE.replace('action: run, shell: "./ask.sh"', 'action: skill, skills: [nobody-has-this-skill]');
        for (const [before, after, state] of [[QUIET_FILE, 'flow: [', 'invalid'], [QUIET_FILE, missing, 'invalid'], ['flow: [', QUIET_FILE, 'ok'], [missing, QUIET_FILE, 'ok'], [QUIET_FILE, null, undefined]] as const) {
          await writeFile(path, before);
          at = 0;
          assert.equal((await read()).answer.saved_text, before);
          // The last open is the read after the list.
          at = opens;
          change = () => (after === null ? rm(path) : writeFile(path, after));
          const failed = await read();
          assert.deepEqual([failed.status, failed.answer], [500, { ok: false, error: { code: 'workflow_changed', message: 'The workflow changed while it was read. Try again.' } }]);
          at = 0;
          const again = await read();
          assert.deepEqual([again.status, again.answer?.selection.state, again.answer?.saved_text], state === undefined ? [404, undefined, undefined] : [200, state, after]);
        }
        // A file that changes and stays usable: the steps and the text are of one state.
        await writeFile(path, QUIET_FILE);
        await read();
        at = opens;
        change = () => writeFile(path, QUIET_FILE.replaceAll('like_it', 'other'));
        const { status, answer } = await read();
        assert.deepEqual([status, answer.selection.nodes.at(-1).id, answer.saved_text], [200, 'other', QUIET_FILE.replaceAll('like_it', 'other')]);
        // Only the read after the list fails: the file is not opened again, so no steps stand without their text.
        for (const text of [QUIET_FILE, missing]) {
          await writeFile(path, text);
          at = 0;
          await read();
          at = opens;
          change = () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
          const unread = await read();
          assert.equal(opens, at, 'the failed read is the last one');
          if (text === QUIET_FILE) {
            assert.deepEqual([unread.status, unread.answer.error.code], [500, 'workflow_changed']);
          } else {
            assert.deepEqual([unread.status, unread.answer.selection.state, unread.answer.selection.diagnostic, unread.answer.saved_text],
              [200, 'invalid', { message: NO_SKILL, file: 'workflows/app/quiet.yaml', line: null, column: null, problems: 1 }, null]);
          }
          at = 0;
          assert.equal((await read()).answer.saved_text, text);
        }
      });
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test('dashboard: GET api/workflow has the folder and the config of the settings\' editor, and the Codex defaults that the settings have', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-workflow-file-editor');
  const home = join(temp, 'dash-workflow-file-codex-home');
  await mkdir(home);
  process.env.CODEX_HOME = home;
  try {
    await writeFile(join(home, 'config.toml'), 'profile = "work"\nmodel = "gpt-6.3-astra"\n[profiles.work]\nmodel_reasoning_effort = "low"\n');
    await mkdir(join(configRoot, 'workflows', 'app'));
    await writeFile(join(configRoot, 'workflows', 'app', 'careful.yaml'), CAREFUL_FILE);
    const get = async (path: string) => JSON.parse((await fetchRaw(new URL(path, dashboard.url))).body);
    const file = await get('api/workflow?workspace=app&id=careful');
    const settings = await get('api/workflows?workspace=app');
    assert.deepEqual(file.codex_defaults, { model: { value: 'gpt-6.3-astra', profile: null }, effort: { value: 'low', profile: 'work' } });
    assert.deepEqual(file.codex_defaults, settings.codex_defaults);
    assert.deepEqual([file.can_edit_overlay, settings.can_edit_overlay], [false, true]);
    // The editor's config knows no source of its settings, as the one of the environment does.
    const row = (of: typeof file) => of.selection.settings.find(({ name }: { name: string }) => name === 'SF_MAX_ITERATIONS');
    assert.deepEqual(row(file), { name: 'SF_MAX_ITERATIONS', value: EDITOR_CONFIG.maxIterations, source: null });
    assert.deepEqual(row(file), row(settings));
    assert.deepEqual(await get('api/workflow?workspace=app&id=classic'), { default: true });
  } finally {
    process.env.CODEX_HOME = EMPTY_CODEX_HOME;
    await dashboard.close();
  }
});

test('dashboard: with a template and own files of one ID, the list and the download follow the file that the loader took: the template where shared settings extend that ID, also beside a readable own file, else the own one, also a broken one', async () => {
  const classic = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  const template = classic.replace(/^id: classic\ndescription: .*$/m, 'id: notes\ndescription: Of the template.');
  assert.notEqual(template, classic);
  // The factory brings only the classic template, so a second one is put into the read of its folder.
  const read = fs.promises.readFile;
  const mocked = mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof read>) => (String(args[0]).endsWith('/factory/workflows/notes.yaml') ? template : read(...args)));
  syncBuiltinESMExports();
  try {
    await withConfigDir('dash-workflow-source', async (config) => {
      const checkout = { read_checkout: join(temp, 'app-repo') };
      const own = { inherits: NOTES_FILE, 'inherits-broken': BROKEN_FILE, 'extends-own': NOTES_FILE, other: NOTES_FILE, 'other-broken': BROKEN_FILE };
      await saveRegistry({ workspaces: Object.fromEntries([...Object.keys(own), 'without'].map((name) => [name, checkout])) }, config);
      for (const [name, bytes] of Object.entries(own)) {
        await mkdir(join(config, 'workflows', name), { recursive: true });
        await writeFile(join(config, 'workflows', name, 'notes.yaml'), bytes);
      }
      // A workspace without settings, as inherits-broken, has the shared ones.
      for (const [name, base] of [['_shared', 'notes'], ['inherits', 'shared'], ['extends-own', 'notes'], ['other', 'classic'], ['other-broken', 'classic'], ['without', 'notes']]) {
        await writeFile(join(config, 'workflows', `${name}.yaml`), `schema_version: 1\nextends: ${base}\n`);
      }
      await withDashboard('dash-workflow-source-state', fakeActions(), async (dashboard) => {
        const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload;
        const expected: Record<string, unknown[]> = {
          'extends-own': [true, true, 'own', true, 'Reads the notes.'], inherits: [true, true, 'template', false, 'Of the template.'], 'inherits-broken': [true, true, 'template', false, 'Of the template.'],
          other: [false, true, 'own', true, 'Reads the notes.'], 'other-broken': [false, false, 'own', true, ''], without: [true, true, 'template', false, 'Of the template.'],
        };
        for (const { workspace, rows } of workspaces) {
          const [row, ...more] = rows!.filter(({ id }) => id === 'notes');
          const { default: usual, problem, source, exportable, changed_at: changed, description } = row!;
          assert.deepEqual([usual, problem === null, source, exportable, description], expected[workspace], workspace);
          assert.deepEqual([changed !== null, more.length], [exportable, 0], workspace);
          // The shared settings extend the template of this name and not the own file.
          assert.equal(row!.follows_shared, source === 'template', workspace);
          const reply = await fetchRaw(new URL(`api/workflow-export?workspace=${workspace}&id=notes`, dashboard.url));
          assert.equal(reply.status, exportable ? 200 : 404, workspace);
          assert.ok(reply.raw.equals(exportable ? own[workspace as keyof typeof own] : Buffer.alloc(0)), workspace);
        }
        assert.deepEqual(workspaces.map(({ workspace }) => workspace), Object.keys(expected));
      });
    });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('dashboard: api/workflow-list, api/workflow-export and api/workflow answer the token or the cookie of a visit with it only, take GET only, and read the folder that the settings\' editor has', async () => {
  const { configRoot, dashboard, token } = await editorDashboard('dash-workflow-list-editor');
  try {
    const base = dashboard.url;
    await mkdir(join(configRoot, 'workflows', 'app'));
    await writeFile(join(configRoot, 'workflows', 'app', 'notes.yaml'), NOTES_FILE);
    const cookie = (side: 'local' | 'remote') => ({ headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, side)}` } });
    for (const path of ['api/workflow-list', 'api/workflow-export?workspace=app&id=notes', 'api/workflow?workspace=app&id=notes']) {
      assert.equal((await fetchRaw(new URL(path, base))).status, 200, path);
      for (const options of [{}, cookie('remote')]) {
        const refused = await fetchRaw(new URL(`/${path}`, base), options);
        assert.deepEqual([refused.status, refused.body], [404, ''], path);
      }
      assert.equal((await fetchRaw(new URL(`/${path}`, base), cookie('local'))).status, 200, path);
      const post = await act(base, path, {});
      assert.deepEqual([post.status, post.headers.allow], [405, 'GET'], path);
    }
    const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', base))).body) as WorkflowListPayload;
    assert.deepEqual(workspaces.map(({ workspace, rows }) => [workspace, rows!.map(({ id }) => id)]), [['app', ['classic', 'notes']], ['bad', ['classic']], ['web', ['classic']]]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard (SF-416): readWorkflowView\'s default: software-factory when registered, else the first sorted, none for an empty registry; a named workspace as asked', async () => {
  await withConfigDir('dash-workflows-default', async (config) => {
    const view = (name?: string) => readWorkflowView(name, config, false, EDITOR_CONFIG);
    assert.deepEqual(await view(), { workspaces: [], selection: null, can_edit_overlay: false });
    await saveRegistry({ workspaces: { zeta: { read_checkout: join(temp, 'z') }, alpha: { read_checkout: join(temp, 'a') } } }, config);
    assert.deepEqual([(await view())!.workspaces, (await view())!.selection!.workspace], [['alpha', 'zeta'], 'alpha']);
    await saveRegistry({ workspaces: { zeta: { read_checkout: join(temp, 'z') }, 'software-factory': { read_checkout: join(temp, 's') }, alpha: { read_checkout: join(temp, 'a') } } }, config);
    assert.deepEqual([(await view())!.workspaces, (await view())!.selection!.workspace], [['alpha', 'software-factory', 'zeta'], 'software-factory']);
    assert.equal((await view('zeta'))!.selection!.workspace, 'zeta');
    assert.equal(await view('nope'), undefined);
  });
});

test('dashboard (SF-416): the settings a workflow references, with values and sources: environment for a nonempty value (the environment file\'s included), default for a missing or empty one, workspaces.json for the registry\'s; without the editor, loadConfig() of the environment; paths only as set or not set, nothing off the allowlist', async () => {
  await withConfigDir('dash-workflows-settings', async (config) => {
    const skill = join(temp, 'SENTINEL_SKILL_DIR');
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo'), plan_revision: { rounds: 3, force_majors: true }, test_merged: true, last_review_skill: skill } } }, config);
    await mkdir(join(config, 'workflows'), { recursive: true });
    // An inserted step whose action reads a setting by a path-like name and one off the allowlist.
    await writeFile(join(config, 'workflows', 'app.yaml'), [
      'schema_version: 1', 'extends: classic', 'bindings:', '  actions:', '    odd: {executor: claude, handler: implement, settings: {model: /srv/SENTINEL_REF, token: SF_GITHUB_TOKEN, paths: SF_GATE_FULL_PATHS, level: SF_GATE_LEVEL}}',
      'insert_after:', '  - after: clean', '    step: {id: note, executor: claude, action: odd}', '',
    ].join('\n'));
    const envFile = join(temp, 'dash-workflows-settings.env');
    await writeFile(envFile, 'SF_MAX_JOBS=5\nSF_REVIEW_EFFORT=\n');
    const env: NodeJS.ProcessEnv = {
      HOME: temp, SF_STATE_DIR: join(temp, 'dash-workflows-settings-state'), SF_MODEL: 'claude-opus-5-5', SF_MAX_ITERATIONS: '8', SF_TASK_CHECK_CODEX: '',
      SF_GATE_FULL_PATHS: '/srv/SENTINEL_FULL/**,src/**', SF_PLANNING_DIR: '/home/SENTINEL_PLANNING', SF_GITHUB_TOKEN: 'SENTINEL_TOKEN', SF_CODEX_MODEL: '/opt/SENTINEL_CODEX/model',
    };
    loadEnvFile(env, [envFile]);
    const payload = (await readWorkflowView('app', config, false, loadConfig(env)))!;
    assert.ok(payload.selection?.state === 'ok');
    const rows = Object.fromEntries(payload.selection.settings.map((row) => [row.name, [row.value, row.source]]));
    assert.deepEqual(rows.SF_MODEL, ['claude-opus-5-5', 'environment']);
    assert.deepEqual(rows.SF_MAX_JOBS, [5, 'environment'], 'the environment file\'s value');
    assert.deepEqual(rows.SF_REVIEW_EFFORT, ['high', 'default'], 'empty is the default');
    assert.deepEqual(rows.SF_TASK_CHECK_CODEX, ['off', 'default']);
    assert.deepEqual(rows.SF_MAX_TURNS, [150, 'default']);
    assert.deepEqual(rows.SF_GATE_MAX_ROUNDS, [5, 'default'], 'a cap\'s setting');
    assert.deepEqual(rows.SF_PLANNING_DIR, ['set', 'environment']);
    // A setting of the reviews that an action binds: only as set or not set, its value in job_reviews.
    assert.deepEqual([rows.SF_GATE_FULL_PATHS, rows.SF_GATE_LEVEL], [['set', 'environment'], ['not set', 'default']]);
    assert.deepEqual(payload.selection.job_reviews.gate_full_paths, { value: [NOT_SHOWN, 'src/**'], from: 'setting', setting: 'SF_GATE_FULL_PATHS' });
    assert.deepEqual(rows.SF_CODEX_MODEL, [NOT_SHOWN, 'environment']);
    assert.deepEqual([rows['plan_revision.rounds'], rows['plan_revision.force_majors'], rows.test_merged, rows.auto_queue], [[3, 'workspaces.json'], [true, 'workspaces.json'], [true, 'workspaces.json'], [false, 'default']]);
    assert.deepEqual(rows.last_review_skill, ['set', 'workspaces.json']);
    assert.equal(Object.hasOwn(rows, 'SF_GITHUB_TOKEN'), false, 'off the allowlist');
    // The resolved cap of review_fix follows SF_MAX_ITERATIONS.
    assert.equal(payload.selection.transitions[0]!.resolved_cap, 8);
    // The inserted step's references: a path-like one not shown, the other by its name only.
    const note = payload.selection.nodes.find((node) => node.id === 'note');
    assert.ok(note?.type === 'step');
    assert.deepEqual([note.origin, note.action_settings], ['inserted', [
      { field: 'model', setting: NOT_SHOWN }, { field: 'token', setting: 'SF_GITHUB_TOKEN' }, { field: 'paths', setting: 'SF_GATE_FULL_PATHS' }, { field: 'level', setting: 'SF_GATE_LEVEL' },
    ]]);
    // Redaction, in the JSON and its YAML alike.
    const text = JSON.stringify(payload);
    for (const secret of ['SENTINEL_PLANNING', 'SENTINEL_TOKEN', 'SENTINEL_CODEX', 'SENTINEL_REF', 'SENTINEL_FULL', 'SENTINEL_SKILL_DIR', temp]) {
      assert.ok(!text.includes(secret), secret);
    }
    // A Config without sources: every source not known.
    const bare = (await readWorkflowView('app', config, false, EDITOR_CONFIG))!;
    assert.ok(bare.selection?.state === 'ok');
    assert.deepEqual(bare.selection.settings.filter((row) => row.name.startsWith('SF_')).map((row) => row.source).filter((source) => source !== null), []);
    // Without the editor, the page's read resolves loadConfig() of sf serve's environment.
    const saved = process.env.SF_MAX_JOBS;
    process.env.SF_MAX_JOBS = '6';
    try {
      await withDashboard('dash-workflows-settings-state', fakeActions(), async (dashboard) => {
        const reply = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', dashboard.url))).body);
        assert.deepEqual(reply.selection.settings.find((row: { name: string }) => row.name === 'SF_MAX_JOBS'), { name: 'SF_MAX_JOBS', value: 6, source: 'environment' });
      });
    } finally {
      if (saved === undefined) {
        delete process.env.SF_MAX_JOBS;
      } else {
        process.env.SF_MAX_JOBS = saved;
      }
    }
  });
});

test('dashboard: a step of a workspace\'s own workflow shows what it asks, without a secret, and only the settings that the loader takes there', async () => {
  await withConfigDir('dash-workflows-own', async (config) => {
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') } } }, config);
    await mkdir(join(config, 'workflows', 'app'), { recursive: true });
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    await writeFile(join(config, 'workflows', 'app', 'route.yaml'), [
      'schema_version: 1', 'id: route', 'flow:', '  id: steps', '  kind: sequential', '  children:',
      '    - {id: look, action: skill, skills: [code-review], optional: true}', '    - {id: launch, action: run, shell: "true"}',
      `    - {id: tests, action: ask, text: "Do we fly\\nwith ${secret}?", optional: true}`, '    - {id: land, action: ask, text: "Is API_TOKEN=\\"abc123\\n  def456\\" right?"}', '',
    ].join('\n'));
    await writeFile(join(config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: route\n');
    const shown = async () => {
      const view = (await readWorkflowView('app', config, false, EDITOR_CONFIG))!.selection!;
      assert.ok(view.state === 'ok', JSON.stringify(view));
      assert.ok(![secret, 'abc123', 'def456'].some((part) => JSON.stringify(view).includes(part)));
      return Object.fromEntries(view.nodes.flatMap((node) => (node.type === 'step' ? [[node.id, node]] : [])));
    };
    const steps = await shown();
    assert.deepEqual([steps.tests!.question, steps.land!.question, steps.launch!.question, steps.look!.question], ['Do we fly with [redacted]?', 'Is API_TOKEN=[redacted] right?', null, null]);
    assert.deepEqual([steps.tests!.overlay_paths, steps.land!.overlay_paths], [['steps.tests.when', 'steps.tests.enabled'], ['steps.land.when']]);
    const fields = (id: string) => steps[id]!.overlay_paths.map((path) => path.split(' ')[0]!.split('.')[2]);
    assert.deepEqual(fields('launch'), ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'principles', 'budget', 'when', 'session', 'escalate', 'command', 'lock', 'ports']);
    assert.deepEqual(fields('look'), ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'principles', 'budget', 'when', 'session', 'escalate', 'enabled']);
    // A job that waits at the last one shows both of them as questions above its Stream.
    const at = { groupPath: [], stepId: 'land', attempt: null };
    const list = projectOwnSteps((await loadWorkflow('app', config)).workflow, { position: at, attempts: {}, results: {}, context: { edgeCapSettings: {} } }, { state: 'needs_human', error: { code: 'workflow_question', message: '' } });
    assert.deepEqual(list!.steps.map(({ id, kind }) => [id, kind]), [['look', 'skill'], ['launch', 'command'], ['tests', 'question'], ['land', 'question']]);
  });
});

test('dashboard: api/workflows carries codex_defaults with a valid selection: the model and effort of Codex\'s config.toml, each with its profile, null for a missing file or value, a path-like one hidden and nothing else of the file; none for an invalid or no selection', async () => {
  await withConfigDir('dash-workflows-codex', async (config) => {
    await withDashboard('dash-workflows-codex-state', fakeActions(), async (dashboard) => {
      const home = join(temp, 'dash-workflows-codex-home');
      await mkdir(home);
      process.env.CODEX_HOME = home;
      const read = async (workspace = 'app') => {
        const reply = await fetchRaw(new URL(`api/workflows?workspace=${workspace}`, dashboard.url));
        assert.equal(reply.status, 200);
        assert.ok(!reply.body.includes('SENTINEL'), 'nothing else of config.toml');
        return JSON.parse(reply.body);
      };
      // The field for a config.toml of these lines, read from the file as it is at that request.
      const defaults = async (...lines: string[]) => {
        await writeFile(join(home, 'config.toml'), `${lines.join('\n')}\n`);
        return (await read()).codex_defaults;
      };
      const field = (model: string | null, modelProfile: string | null, effort: string | null, effortProfile: string | null) => ({ model: { value: model, profile: modelProfile }, effort: { value: effort, profile: effortProfile } });
      try {
        // No workspace registered: no selection, no field.
        assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflows', dashboard.url))).body), { workspaces: [], selection: null, can_edit_overlay: false });
        await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') }, bad: { read_checkout: join(temp, 'bad-repo') } } }, config);
        await mkdir(join(config, 'workflows'));
        await writeFile(join(config, 'workflows', 'bad.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    escalate: 1\n');

        assert.deepEqual((await read()).codex_defaults, field(null, null, null, null), 'no config.toml');
        const top = ['model = "gpt-6.3-astra"', 'model_reasoning_effort = "high"', 'model_provider = "SENTINEL_PROVIDER"', 'notify = ["/srv/SENTINEL_NOTIFY"]'];
        const rest = ['[profiles.other]', 'model = "SENTINEL_OTHER"', '[mcp_servers.SENTINEL_SERVER]', 'command = "SENTINEL_COMMAND"', 'model = "SENTINEL_NESTED"'];
        assert.deepEqual(await defaults(...top, ...rest), field('gpt-6.3-astra', null, 'high', null));
        // The selected profile's values, and the top level's where the profile has none.
        assert.deepEqual(await defaults('profile = "work"', ...top, '[profiles.work]', 'model = "gpt-6.3-nova"', 'model_reasoning_effort = "xhigh"', 'approval_policy = "SENTINEL_POLICY"', ...rest), field('gpt-6.3-nova', 'work', 'xhigh', 'work'));
        assert.deepEqual(await defaults('profile = "work"', ...top, '[profiles.work]', 'model_reasoning_effort = "low"', ...rest), field('gpt-6.3-astra', null, 'low', 'work'));
        // A missing value, each on its own.
        assert.deepEqual(await defaults('model = "gpt-6.3-astra"'), field('gpt-6.3-astra', null, null, null));
        assert.deepEqual(await defaults('model_reasoning_effort = "medium"'), field(null, null, 'medium', null));
        // A suffix is part of a model's name; a value or a profile's name that may be a path is hidden.
        assert.deepEqual(await defaults('model = "gpt-6.3-astra[1m]"'), field('gpt-6.3-astra[1m]', null, null, null));
        assert.deepEqual(await defaults('model = "/srv/SENTINEL_MODEL"', 'model_reasoning_effort = "../SENTINEL_EFFORT"'), field(NOT_SHOWN, null, NOT_SHOWN, null));
        assert.deepEqual(await defaults('profile = "/srv/SENTINEL_PROFILE"', '[profiles."/srv/SENTINEL_PROFILE"]', 'model = "gpt-6.3-nova"'), field('gpt-6.3-nova', NOT_SHOWN, null, null));
        // The keys of a table whose header the reader cannot decode (a TOML escape JSON lacks) are no
        // other table's: not the top level's, with or without values of its own, nor the selected profile's.
        const escaped = ['[profiles."ot\\U00000068er"]', 'model = "SENTINEL_OTHER"', 'model_reasoning_effort = "SENTINEL_EFFORT"'];
        assert.deepEqual(await defaults(...escaped), field(null, null, null, null));
        assert.deepEqual(await defaults(...top, ...escaped), field('gpt-6.3-astra', null, 'high', null));
        assert.deepEqual(await defaults('profile = "work"', '[profiles.work]', 'model = "gpt-6.3-nova"', ...escaped), field('gpt-6.3-nova', 'work', null, null));
        assert.deepEqual(await defaults(...escaped, '[profiles.work]', 'model = "SENTINEL_WORK"', '[[profiles."\\e"]]', 'model = "SENTINEL_ARRAY"'), field(null, null, null, null));
        // Nor are the lines inside a multi-line array or inline table; the keys after it still count.
        assert.deepEqual(await defaults('extra = {', 'model = "SENTINEL_INLINE"', '}', 'list = [', '["SENTINEL_ITEM"]', ', """a"""", {', 'model_reasoning_effort = "SENTINEL_ITEM"', '}]', 'model = "gpt-6.3-astra"'), field('gpt-6.3-astra', null, null, null));
        // An invalid selection has no field.
        const bad = await read('bad');
        assert.deepEqual([bad.selection.state, Object.hasOwn(bad, 'codex_defaults')], ['invalid', false]);
      } finally {
        process.env.CODEX_HOME = EMPTY_CODEX_HOME;
      }
    });
  });
});

test('dashboard: a model\'s name is shown with one suffix in square brackets at its end; any other bracket, and a path with a suffix, stays hidden, in the JSON and the YAML', async () => {
  await withConfigDir('dash-workflows-names', async (config) => {
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') } } }, config);
    const model = async (name: string): Promise<unknown> => {
      const payload = await readWorkflowView('app', config, false, loadConfig({ HOME: temp, SF_MODEL: name }));
      assert.ok(payload?.selection?.state === 'ok');
      assert.ok(name === payload.selection.settings.find((row) => row.name === 'SF_MODEL')?.value || !JSON.stringify(payload).includes(name), name);
      return payload.selection.settings.find((row) => row.name === 'SF_MODEL')?.value;
    };
    for (const name of ['claude-opus-5-6[1m]', 'anthropic/claude-opus-4.5[1m]', 'opus[a.b_c-1]', 'claude-opus-5-6']) {
      assert.equal(await model(name), name);
    }
    for (const name of ['/srv/claude[1m]', 'C:/claude[1m]', 'a/b/c[1m]', 'claude[/srv/x]', 'claude[1m]x', 'claude[1m][2m]', 'claude[]', 'claude[1m', '[1m]', 'claude [1m]']) {
      assert.equal(await model(name), NOT_SHOWN, name);
    }
  });
});

test('dashboard: api/workflows answers the same whatever the engine file of the workspace says, for one workspace, for all and with an invalid file, and names no engine; each launch setting, limit and review is there once, with its source: the workspace\'s file, the shared one, the environment, the factory\'s own', async () => {
  await withConfigDir('dash-workflows-engine', async (config) => {
    const checkout = { read_checkout: join(temp, 'app-repo') };
    await saveRegistry({ workspaces: { app: checkout, bad: checkout, web: checkout } }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, text: string): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), text);
    await put('_shared', `${STARTER}steps: {codex_gate: {effort: high}}\nlimits: {review_max_turns: 90}\nreviews: {gate_level: full}\n`);
    await put('app', 'schema_version: 1\nextends: shared\nsteps: {implement: {model: own-model}}\nlimits: {implementer_max_turns: 300}\nreviews: {claude_review: always}\n');
    await put('bad', 'steps: [');
    const store = await fixture('dash-workflows-engine-state');
    const settings = loadConfig({ HOME: temp, SF_STATE_DIR: store.state, SF_MODEL: 'set-model', SF_MAX_ITERATIONS: '8', SF_GATE_FULL_PATHS: 'src/**' });
    const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { workflowEditor: { config: settings, configRoot: config } });
    try {
      const names = ['app', '_shared', 'bad'];
      const answers = () => Promise.all(names.map(async (name) => (await fetchRaw(new URL(`api/workflows?workspace=${name}`, dashboard.url))).body));
      const before = await answers();
      const engines = join(store.state, 'workspace-engines');
      await mkdir(engines, { mode: 0o700 });
      const switched = { mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] };
      for (const history of [[], [switched]]) {
        const mode = history.length === 0 ? 'classic' : 'workflow';
        for (const workspace of ['app', 'bad', 'web']) {
          await writeFile(join(engines, `${workspace}.json`), JSON.stringify({ schema_version: 1, workspace, mode, revision: history.length, history }), { mode: 0o600 });
        }
        assert.deepEqual(await answers(), before, mode);
      }
      for (const body of before) {
        assert.doesNotMatch(body, /"engine":|(?:old|classic) engine/i);
      }
      const [app, , bad] = before.map((body) => JSON.parse(body));
      // A folder that cannot be listed takes only the choices away.
      const folder = join(config, 'workflows', 'app');
      await writeFile(folder, 'not a folder');
      assert.deepEqual(JSON.parse((await answers())[0]!), { ...app, ticket_workflows: null });
      await rm(folder);
      assert.deepEqual(Object.keys(bad), ['workspaces', 'selection', 'can_edit_overlay', 'ticket_workflows']);
      assert.deepEqual(bad.ticket_workflows, [{ id: 'classic', description: '', code: false, default: false, problem: 'This workflow could not be loaded. Run sf workflow validate for details.' }]);
      const { nodes, settings: rows, job_limits: limits, job_reviews: reviews } = app.selection;
      const step = (id: string) => nodes.find((node: { id: string }) => node.id === id);
      const sourceOf = (name: string) => rows.find((row: { name: string }) => row.name === name)?.source;
      assert.deepEqual([step('implement').launch_settings, step('fix').launch_settings, step('claude_review').launch_settings, step('codex_gate').launch_settings, step('tests').launch_settings], [
        { model: 'SF_MODEL', effort: null }, { model: 'SF_MODEL', effort: null }, { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT' }, { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' }, null,
      ]);
      assert.deepEqual([step('implement').model_in, step('codex_gate').effort_in, step('fix').model_in, sourceOf('SF_MODEL'), sourceOf('SF_REVIEW_EFFORT')], ['overlay', 'shared', null, 'environment', 'default']);
      const picked = (of: Record<string, unknown>, ...fields: string[]) => Object.fromEntries(fields.map((field) => [field, of[field]]));
      assert.deepEqual(picked(limits, 'implementer_max_turns', 'review_max_turns', 'stalled_review_rounds', 'stalled_gate_rounds'), {
        implementer_max_turns: { value: 300, from: 'overlay', setting: 'SF_MAX_TURNS' }, review_max_turns: { value: 90, from: 'shared', setting: 'SF_REVIEW_MAX_TURNS' },
        stalled_review_rounds: { value: 8, from: 'setting', setting: 'SF_MAX_ITERATIONS' }, stalled_gate_rounds: { value: 5, from: 'default', setting: 'SF_GATE_MAX_ROUNDS' },
      });
      assert.deepEqual(reviews, {
        claude_review: { value: settings.gate.on ? 'always' : 'every', from: 'overlay', setting: 'SF_CLAUDE_REVIEW' }, gate_level: { value: 'full', from: 'shared', setting: 'SF_GATE_LEVEL' },
        gate_full_paths: { value: ['src/**'], from: 'setting', setting: 'SF_GATE_FULL_PATHS' }, sensitive_paths: { value: [], from: 'default', setting: 'SF_SENSITIVE_PATHS' },
      });
    } finally {
      await dashboard.close();
    }
  });
});

test('dashboard: the models of the steps before Implement are among the names that the form offers, each under the executor that the step names or, without one, under the one bound to its action in the workflow of its file; one whose file does not load is left out; a workspace\'s own value of such a step counts as its own', async () => {
  await withConfigDir('dash-workflows-readers', async (config) => {
    await saveRegistry({ workspaces: Object.fromEntries(['app', 'broken', 'bound', 'web'].map((name) => [name, { read_checkout: join(temp, `${name}-repo`) }])) }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, ...lines: string[]): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), ['schema_version: 1', ...lines, ''].join('\n'));
    const reads = (id: string, more: string): string => `  - {before: implement, step: {id: ${id}, action: skill, skills: [tdd], ${more}}}`;
    await put('_shared', 'extends: classic', 'insert_before:', reads('look', 'model: shared-look'));
    await put('app', 'extends: shared', 'steps: {look: {effort: low}}', 'insert_before:', reads('codex_look', 'executor: codex, model: gpt-look'));
    await put('bound', 'extends: classic', 'bindings: {actions: {skill: {executor: codex, handler: skill}}}', 'insert_before:', reads('look', 'model: gpt-bound'));
    // The entry names a step that no template has, so nothing says who runs the action of the other one.
    await put('broken', 'extends: classic', 'steps: {nowhere: {effort: low}}', 'insert_before:', reads('look', 'model: lost-look'), reads('named', 'executor: claude, model: named-look'));
    const settings = loadConfig({ HOME: temp, SF_STATE_DIR: join(temp, 'dash-workflows-readers-state') });
    for (const name of ['web', 'app', '_shared']) {
      assert.deepEqual((await readWorkflowView(name, config, true, settings))!.form?.models, { claude: ['named-look', 'shared-look'], codex: ['gpt-bound', 'gpt-look'] }, name);
    }
    const shared = (await readWorkflowView('_shared', config, true, settings))!;
    assert.deepEqual(shared.form?.reach?.map(({ workspace, own }) => [workspace, own.filter((at) => at.startsWith('steps.look.'))]), [
      ['app', ['steps.look.effort']], ['bound', ['steps.look.model']], ['broken', ['steps.look.model']], ['web', []],
    ]);
  });
});

test('dashboard: a model counts for the executor that its step names as the workflow of its own file binds it, whichever workspace is shown: an alias from the shared settings, the same one bound otherwise, and in a file that does not load a name that it or what it extends binds; an alias that nothing binds leaves its model out', async () => {
  await withConfigDir('dash-workflows-aliases', async (config) => {
    const names = ['aliased', 'broken', 'other', 'plain', 'unknown'];
    await saveRegistry({ workspaces: Object.fromEntries(names.map((name) => [name, { read_checkout: join(temp, `${name}-repo`) }])) }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, ...lines: string[]): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), ['schema_version: 1', ...lines, ''].join('\n'));
    const reads = (id: string, executor: string, model: string, place = 'before'): string => `  - {${place}: implement, step: {id: ${id}, executor: ${executor}, action: skill, skills: [tdd], model: ${model}}}`;
    const binds = (name: string, handler: string, more = ''): string => `bindings: {executors: {${name}: {kind: agent, handler: ${handler}}}${more}}`;
    await put('_shared', 'extends: classic', binds('thinker', 'codex'));
    await put('aliased', 'extends: shared', 'insert_before:', reads('look', 'thinker', 'gpt-inherited'), reads('second', 'claude', 'claude-plain'), 'insert_after:', reads('look_back', 'thinker', 'gpt-behind', 'after'));
    // The same alias for the other agent, to which the action is then bound.
    await put('other', 'extends: classic', binds('thinker', 'claude', ', actions: {skill: {executor: thinker, handler: skill}}'), 'insert_before:', reads('look', 'thinker', 'claude-other'));
    // Two files that do not load: one names a step that is nowhere, the other extends no workflow.
    await put('broken', 'extends: shared', binds('here', 'claude'), 'steps: {nowhere: {effort: low, model: lost-step}, codex_gate: {model: gpt-gate}}', 'insert_before:', reads('look', 'thinker', 'gpt-broken'), reads('second', 'here', 'claude-here'), reads('third', 'nobody', 'lost-alias'));
    await put('unknown', 'extends: gone', binds('here', 'codex'), 'insert_before:', reads('look', 'here', 'gpt-here'), reads('second', 'thinker', 'lost-base'));
    const settings = loadConfig({ HOME: temp, SF_STATE_DIR: join(temp, 'dash-workflows-aliases-state') });
    const same = async (names: string[]): Promise<void> => {
      for (const name of names) {
        const view = (await readWorkflowView(name, config, true, settings))!;
        assert.equal(view.selection?.state, 'ok', name);
        assert.deepEqual(view.form?.models, { claude: ['claude-here', 'claude-other', 'claude-plain'], codex: ['gpt-behind', 'gpt-broken', 'gpt-gate', 'gpt-here', 'gpt-inherited'] }, name);
      }
    };
    await same(['plain', 'other', 'aliased', '_shared']);
    // A fault in the shared file takes none of them from the workspace that has a workflow without it.
    await put('_shared', 'extends: classic', binds('thinker', 'codex'), 'steps: {nowhere: {effort: low}}');
    assert.equal((await readWorkflowView('aliased', config, true, settings))!.selection?.state, 'invalid');
    await same(['other']);
  });
});

test('dashboard: what the Workflow page\'s form offers: the efforts and the model names in use, each once under the agent that runs it, none of a broken file or of one that may be a path; choices: each model and effort a workspace can choose, with what holds without its own file, none without layers', async () => {
  await withConfigDir('dash-workflows-form', async (config) => {
    await saveRegistry({ workspaces: Object.fromEntries(['app', 'bad', 'web'].map((name) => [name, { read_checkout: join(temp, `${name}-repo`) }])) }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, ...lines: string[]): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), ['schema_version: 1', ...lines, ''].join('\n'));
    await put('_shared', 'extends: classic', 'steps:', '  fix: {model: shared-fix, effort: high}', '  codex_gate: {model: gpt-shared}', 'planning:', '  task_check: {codex: {model: gpt-check}}', '  plan_revision: {effort: high}');
    await put('app', 'extends: shared', 'steps:', '  fix: {model: app-fix}', '  mr_text: {model: C:/private/SENTINEL_MODEL}', 'planning:', '  task_check: {claude: {model: app-check}}', '  plan_revision: {model: gpt-revise}',
      'insert_after:', '  - after: clean', '    step: {id: polish, executor: claude, action: simplify, model: app-polish}');
    // Only read for its names: an executor of the entry's own counts first, a step nobody knows not at all.
    await put('web', 'extends: classic', 'steps:', '  codex_gate: {executor: claude, model: web-gate}', '  nowhere: {model: web-nowhere}', '  implement: {model: app-fix}', 'insert_after:', '  - {after: clean, step: {id: x, executor: codex, model: gpt-web}}');
    await put('bad', 'steps: {fix: {model: broken-name}');
    const stateRoot = join(temp, 'dash-workflows-form-state');
    const settings = loadConfig({ HOME: temp, SF_STATE_DIR: stateRoot, SF_MODEL: 'claude-opus-5-5', SF_REVIEW_MODEL: 'claude-sonnet-5-1', SF_CODEX_MODEL: 'gpt-factory' });
    const view = async (name = 'app') => (await readWorkflowView(name, config, true, settings))!;
    const efforts = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh'] };
    const models = { claude: ['app-check', 'app-fix', 'app-polish', 'claude-opus-5-5', 'claude-sonnet-5-1', 'shared-fix', 'web-gate'], codex: ['gpt-check', 'gpt-factory', 'gpt-revise', 'gpt-shared', 'gpt-web'] };
    const app = await view();
    assert.deepEqual(app.form, { models, efforts, own_step: 'runs' });
    // Whether a step of the user's own that reads the change runs, and the places where one more can stand:
    // with the reviews off the one before Implement alone.
    const placesIn = ({ selection }: WorkflowViewPayload): unknown => (selection?.state === 'ok' ? selection.own_step_places?.map(({ side, anchor, row }) => `${side} ${anchor} at ${row}`) : undefined);
    const off = (await readWorkflowView('app', config, true, loadConfig({ HOME: temp, SF_STATE_DIR: stateRoot, SF_REVIEW: 'off' })))!;
    assert.deepEqual([off.form?.own_step, placesIn(off)], ['reviews_off', ['before implement at implement']]);
    for (const read of [app, (await readWorkflowView('_shared', config, true, settings))!]) {
      assert.deepEqual([read.form?.own_step, placesIn(read)], ['runs', ['before implement at implement', 'after implement at implement']]);
    }
    const invalid = await view('bad');
    // An invalid file has no form.
    assert.deepEqual([invalid.selection!.state, Object.hasOwn(invalid, 'form')], ['invalid', false]);

    assert.ok(app.selection?.state === 'ok');
    const { choices } = app.selection;
    assert.deepEqual(Object.keys(choices!).filter((at) => at.startsWith('planning.')), [
      'planning.task_check.enabled', 'planning.task_check.executor',
      'planning.task_check.claude.model', 'planning.task_check.claude.effort', 'planning.task_check.codex.model', 'planning.task_check.codex.effort',
      'planning.plan_revision.enabled', 'planning.plan_revision.rounds', 'planning.plan_revision.model', 'planning.plan_revision.effort',
    ]);
    // Every step an agent runs, off or added too; Design review without a model; and Hand-over for its switch alone, no other step.
    assert.deepEqual([...new Set(Object.keys(choices!).filter((at) => at.startsWith('steps.')).map((at) => at.split('.')[1]))], ['implement', 'fix', 'claude_review', 'codex_gate', 'simplify', 'polish', 'mr_text', 'last_review', 'design_review', 'handover'].sort((a, b) => {
      const order = app.selection!.state === 'ok' ? app.selection!.nodes.map((node) => node.id) : [];
      return order.indexOf(a) - order.indexOf(b);
    }));
    assert.deepEqual([Object.hasOwn(choices!, 'steps.design_review.model'), Object.hasOwn(choices!, 'steps.design_review.effort')], [false, true]);
    const below = (value: string | null, from: string, setting: string | null, agent = 'claude') => ({ agent, own: false, below: { value, from, setting } });
    const own = (choice: ReturnType<typeof below>) => ({ ...choice, own: true });
    for (const [at, expected] of Object.entries({
      'steps.fix.model': own(below('shared-fix', 'shared', null)), 'steps.fix.effort': below('high', 'shared', null), 'steps.implement.model': below('claude-opus-5-5', 'setting', 'SF_MODEL'),
      'steps.implement.effort': below(null, 'default', null), 'steps.claude_review.effort': below('high', 'default', 'SF_REVIEW_EFFORT'), 'steps.codex_gate.effort': below(null, 'default', 'SF_CODEX_EFFORT', 'codex'),
      // Only app's file adds it: its action's setting.
      'steps.polish.model': own(below('claude-sonnet-5-1', 'setting', 'SF_REVIEW_MODEL')),
      'planning.task_check.claude.model': own(below('claude-sonnet-5-1', 'setting', 'SF_REVIEW_MODEL')),'planning.task_check.claude.effort': below('high', 'default', 'SF_REVIEW_EFFORT'),
      'planning.task_check.codex.model': below('gpt-check', 'shared', null, 'codex'), 'planning.plan_revision.model': own(below('gpt-factory', 'setting', 'SF_CODEX_MODEL', 'codex')),
      'planning.plan_revision.effort': below('high', 'shared', null, 'codex'),
    })) {
      assert.deepEqual(choices![at], expected, at);
    }
    // A name that is not shown has a mark, the one that holds and the one underneath each its own; no other value has one.
    const { mark, ...others } = choices!['steps.mr_text.model']!;
    assert.deepEqual([typeof mark, others], ['string', own(below('claude-opus-5-5', 'setting', 'SF_MODEL'))]);
    assert.deepEqual(Object.entries(choices!).filter(([, choice]) => choice.mark !== undefined || choice.below_mark !== undefined).map(([at]) => at), ['steps.mr_text.model']);
    const hidden = projectWorkflowView('app', buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8'), {
      workspace: 'app', text: 'schema_version: 1\nextends: classic\nsteps: {implement: {model: C:/private/SENTINEL_MODEL}, claude_review: {model: null}}\nplanning: {plan_revision: {model: a/b/c}}\n',
    }), { read_checkout: temp }, { ...settings, model: 'a/b/c', reviewModel: 'a/b/c', codexModel: 'a/b/d' }).choices!;
    assert.deepEqual(['steps.implement.model', 'steps.fix.model', 'steps.claude_review.model', 'planning.plan_revision.model', 'planning.task_check.claude.model', 'planning.task_check.codex.model'].map((at) => {
      const known = [mark, hidden['steps.fix.model']!.mark, hidden['steps.codex_gate.model']!.mark];
      return [known.indexOf(hidden[at]!.mark), known.indexOf(hidden[at]!.below_mark), hidden[at]!.own];
    }), [[0, 1, true], [1, 1, false], [1, 1, true], [1, 2, true], [1, 1, false], [2, 2, false]]);
    assert.ok(!JSON.stringify(app).includes('SENTINEL'));

    // The template's own value, over the setting's.
    const template = (await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8')).replace(/( +- id: implement\n +executor: claude\n +action: implement\n +model:) null\n/, '$1 from-template\n');
    const loaded = buildWorkflow('classic', template, { workspace: 'app', text: 'schema_version: 1\nextends: classic\nsteps: {implement: {model: own}}\n' });
    const project = (given: typeof loaded) => projectWorkflowView('app', given, { read_checkout: temp }, settings);
    assert.deepEqual(project(loaded).choices!['steps.implement.model'], own(below('from-template', 'default', null)));
    assert.equal(Object.hasOwn(project({ ...loaded, layers: () => [] }), 'choices'), false);
  });
});

test('dashboard: a template without a part after the job has none in the answer, nor its settings; with one, its settings follow the planning\'s in the order of its stages', async () => {
  const template = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  const answers = [template, template.replace(/^landing:\n(?:[ #].*\n)+/m, '')].map((text) => projectWorkflowView('app', buildWorkflow('classic', text), { read_checkout: temp }, loadConfig({ HOME: temp })));
  const [withPart, without] = answers;
  assert.deepEqual(answers.map((view) => Object.hasOwn(view, 'landing')), [true, false]);
  assert.deepEqual([withPart!.landing!.stages.map(({ id }) => id), withPart!.landing!.messages], [['merge_check', 'merge', 'archive'], []]);
  const names = ({ settings }: { settings: ReadonlyArray<{ name: string }> }): string[] => settings.map(({ name }) => name);
  const planned = new Set(withPart!.planning!.stages.flatMap((stage) => stage.settings.map(({ name }) => name)));
  const last = names(withPart!).findLastIndex((name) => planned.has(name));
  assert.deepEqual(names(withPart!).slice(last + 1, last + 5), ['test_command', 'SF_TEST_TIMEOUT_MS', 'SF_TEST_LANE', 'auto_land']);
  assert.deepEqual(['test_command', 'auto_land'].map((name) => names(without!).includes(name)), [false, false]);
  // All else is the same.
  const { landing: _landing, settings: _settings, yaml: _yaml, ...rest } = withPart!;
  const { settings: _others, yaml: _text, ...bare } = without!;
  assert.deepEqual(rest, bare);
});

test('dashboard: choices of the switches, of who checks and of the rounds: the allowed values in order, whether the own file states each, and what holds below from the shared file, workspaces.json, the template or nothing; a switch only with optional: true', async () => {
  await withConfigDir('dash-workflows-switches', async (config) => {
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo'), plan_revision: { rounds: 2 } }, bare: { read_checkout: join(temp, 'bare-repo') }, web: { read_checkout: join(temp, 'web-repo') } } }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, ...lines: string[]): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), ['schema_version: 1', ...lines, ''].join('\n'));
    await put('_shared', 'extends: classic', 'steps:', '  simplify: {enabled: false}', 'planning:', '  task_check: {enabled: false, executor: claude}', '  plan_revision: {enabled: true, rounds: 4}',
      'insert_after:', '  - after: clean', '    step: {id: common, executor: claude, action: simplify, optional: true, enabled: false}');
    await put('app', 'extends: classic', 'steps:', '  codex_gate: {enabled: true}', 'planning:', '  task_check: {enabled: false}', '  plan_revision: {rounds: 3}',
      'insert_after:', '  - after: clean', '    step: {id: tidy, executor: claude, action: simplify, optional: true, enabled: false}', '  - after: tidy', '    step: {id: fixed, executor: claude, action: simplify}');
    await put('web', 'extends: shared', 'steps:', '  simplify: {enabled: true}', 'planning:', '  task_check: {executor: both}');
    const choices = async (name: string) => {
      const payload = await readWorkflowView(name, config, true, loadConfig({ HOME: temp, SF_STATE_DIR: join(temp, 'dash-workflows-switches-state') }));
      assert.ok(payload?.selection?.state === 'ok');
      return payload.selection.choices!;
    };
    const [SWITCH, WHO, ROUNDS] = [[true, false], ['claude', 'codex', 'both'], [1, 2, 3, 4, 5]];
    const entry = (values: unknown[], value: unknown, from: string, own = false) => ({ values, own, below: { value, from, setting: null } });
    const expect = async (name: string, expected: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const given = await choices(name);
      for (const [at, choice] of Object.entries(expected)) {
        assert.deepEqual(given[at], choice, `${name}: ${at}`);
      }
      return given;
    };
    // Simplify and an added step with its action: off, as SF_SIMPLIFY is not set.
    const unset = (own = false) => ({ values: SWITCH, own, below: { value: false, from: 'default', setting: 'SF_SIMPLIFY' } });
    const app = await expect('app', {
      'steps.simplify.enabled': unset(), 'steps.codex_gate.enabled': entry(SWITCH, true, 'default', true), 'steps.handover.enabled': entry(SWITCH, true, 'default'), 'steps.tidy.enabled': unset(true),
      'planning.task_check.enabled': entry(SWITCH, true, 'default', true), 'planning.task_check.executor': entry(WHO, null, 'default'),
      'planning.plan_revision.enabled': entry(SWITCH, true, 'workspaces.json'), 'planning.plan_revision.rounds': entry(ROUNDS, 2, 'workspaces.json', true),
    });
    // Neither a step of the template nor an added one has a switch without the line optional: true.
    for (const id of ['implement', 'commit', 'fixed']) {
      assert.equal(Object.hasOwn(app, `steps.${id}.enabled`), false, id);
    }
    assert.equal(Object.hasOwn(app, 'steps.fixed.effort'), true);
    await expect('web', {
      'steps.simplify.enabled': entry(SWITCH, false, 'shared', true), 'steps.common.enabled': entry(SWITCH, false, 'shared'),
      'planning.task_check.enabled': entry(SWITCH, false, 'shared'), 'planning.task_check.executor': entry(WHO, 'claude', 'shared', true),
      'planning.plan_revision.enabled': entry(SWITCH, true, 'shared'), 'planning.plan_revision.rounds': entry(ROUNDS, 4, 'shared'),
    });
    await put('bare', 'extends: classic');
    await expect('bare', { 'planning.plan_revision.enabled': entry(SWITCH, false, 'default'), 'planning.plan_revision.rounds': entry(ROUNDS, null, 'default') });
  });
});

test('dashboard: whether Simplify and an added step with its action run and who decides: the workspace\'s file, the shared one, SF_SIMPLIFY in the environment or nobody, with that setting beside the file\'s word and at no other step; and what holds without the changed file', async () => {
  await withConfigDir('dash-workflows-simplify', async (config) => {
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') } } }, config);
    await mkdir(join(config, 'workflows'));
    const file = (name: string): string => join(config, 'workflows', `${name}.yaml`);
    // A settings file: Simplify and the step polish, which the file adds, each with its line (undefined: no word).
    const text = (base: string, enabled: boolean | undefined, adds: boolean): string => {
      const line = enabled === undefined ? '' : `enabled: ${enabled}`;
      return ['schema_version: 1', `extends: ${base}`, ...(line === '' ? [] : ['steps:', `  simplify: {${line}}`, ...(adds ? [] : [`  polish: {${line}}`])]),
        ...(adds ? ['insert_after:', '  - after: clean', `    step: {id: polish, executor: claude, action: simplify, optional: true${line === '' ? '' : `, ${line}`}}`] : []), ''].join('\n');
    };
    type Given = { shared?: string; own?: string; set?: string; workspace?: string };
    const read = async ({ shared, own, set, workspace = 'app' }: Given) => {
      for (const [name, content] of [['_shared', shared], ['app', own]] as const) {
        await (content === undefined ? rm(file(name), { force: true }) : writeFile(file(name), content));
      }
      const payload = await readWorkflowView(workspace, config, true, loadConfig({ HOME: temp, SF_STATE_DIR: join(temp, 'dash-workflows-simplify-state'), ...(set === undefined ? {} : { SF_SIMPLIFY: set }) }));
      assert.ok(payload?.selection?.state === 'ok');
      const { nodes, choices } = payload.selection;
      const steps = nodes.filter((node) => node.type === 'step');
      assert.ok(steps.every((step) => step.action_handler === 'simplify' || step.enabled_setting === null));
      return ['simplify', 'polish'].map((id) => {
        const { enabled, enabled_in, enabled_setting } = steps.find((step) => step.id === id)!;
        const { own: stated, below } = choices![`steps.${id}.enabled`]!;
        return { enabled, enabled_in, enabled_setting, own: stated, below };
      });
    };
    const both = async (given: Given, enabled: boolean, enabledIn: string | null, setting: [value: string, source: string], own: boolean, below: [value: boolean, from: string, setting: string | null]): Promise<void> => {
      const expected = { enabled, enabled_in: enabledIn, enabled_setting: { name: 'SF_SIMPLIFY', value: setting[0], source: setting[1] }, own, below: { value: below[0], from: below[1], setting: below[2] } };
      assert.deepEqual(await read(given), [expected, expected], JSON.stringify(given));
    };
    const UNSET: [string, string] = ['off', 'default'];
    for (const on of [true, false]) {
      const set = on ? 'off' : 'on';
      const against: [string, string] = [set, 'environment'];
      // The workspace's file, over the setting and over the shared file.
      await both({ own: text('classic', on, true), set }, on, 'overlay', against, true, [!on, 'setting', 'SF_SIMPLIFY']);
      await both({ own: text('classic', on, true) }, on, 'overlay', UNSET, true, [false, 'default', 'SF_SIMPLIFY']);
      await both({ shared: text('classic', !on, true), own: text('shared', on, false), set }, on, 'overlay', against, true, [!on, 'shared', null]);
      // The shared file says nothing: its step polish is under the own file, and the setting decides.
      await both({ shared: text('classic', undefined, true), own: text('shared', on, false), set }, on, 'overlay', against, true, [!on, 'setting', 'SF_SIMPLIFY']);
      // The shared file, for the workspace and where it is shown alone.
      await both({ shared: text('classic', on, true), set }, on, 'shared', against, false, [on, 'shared', null]);
      await both({ shared: text('classic', on, true), set, workspace: '_shared' }, on, 'shared', against, true, [!on, 'setting', 'SF_SIMPLIFY']);
      // No file: the setting, then nobody.
      await both({ own: text('classic', undefined, true), set: on ? 'on' : 'off' }, on, null, [on ? 'on' : 'off', 'environment'], false, [on, 'setting', 'SF_SIMPLIFY']);
    }
    await both({ own: text('classic', undefined, true) }, false, null, UNSET, false, [false, 'default', 'SF_SIMPLIFY']);
  });
  // A Config made by hand: off, its source not known.
  const { simplify: _simplify, sources: _sources, ...bare } = loadConfig({ HOME: temp });
  const loaded = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8'));
  const step = projectWorkflowView('app', loaded, { read_checkout: temp }, bare).nodes.find((node) => node.id === 'simplify');
  assert.ok(step?.type === 'step');
  assert.deepEqual([step.enabled, step.enabled_setting], [false, { name: 'SF_SIMPLIFY', value: 'off', source: null }]);
});

test('dashboard: the settings each step\'s launch takes where no file states its model or effort, with the bindings changed: the model setting the action binds, or none, and the effort a launch has without one, as the launches resolve them', async () => {
  const text = [
    'schema_version: 1', 'extends: classic', 'steps: {design_review: {enabled: true}}', 'bindings:', '  actions:',
    '    implement: {executor: claude, handler: implement}', '    mr_text: {executor: claude, handler: mr_text, settings: {model: SF_REVIEW_EFFORT}}',
    '    fix: {executor: claude, handler: fix, settings: {model: SF_REVIEW_MODEL, effort: SF_REVIEW_EFFORT}}',
    '    claude_review: {executor: claude, handler: claude_review, settings: {model: SF_REVIEW_EFFORT}}', '    codex_gate: {executor: codex, handler: codex_gate}',
    '    simplify: {executor: claude, handler: simplify, settings: {model: SF_MODEL, effort: SF_CODEX_EFFORT}}', '    design_review: {executor: claude, handler: design_review, settings: {model: SF_MODEL}}', '',
  ].join('\n');
  const loaded = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8'), { workspace: 'app', text });
  const settings = loadConfig({ HOME: temp, SF_MODEL: 'set-implementer', SF_REVIEW_MODEL: 'set-review', SF_REVIEW_EFFORT: 'medium', SF_CODEX_MODEL: 'set-codex', SF_CODEX_EFFORT: 'low' });
  const { nodes, choices, settings: rows } = projectWorkflowView('app', loaded, { read_checkout: temp }, settings);
  const agents = nodes.filter((node) => node.type === 'step').filter((step) => step.executor_kind === 'agent');
  assert.deepEqual(Object.fromEntries(agents.map(({ id, launch_settings: taken }) => [id, [taken!.model, taken!.effort]])), {
    implement: [null, null], mr_text: [null, null], fix: ['SF_REVIEW_MODEL', null], claude_review: [null, 'SF_REVIEW_EFFORT'], codex_gate: [null, 'SF_CODEX_EFFORT'],
    simplify: ['SF_MODEL', 'SF_REVIEW_EFFORT'], last_review: ['SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT'], design_review: ['SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT'],
  });
  assert.ok(nodes.every((node) => node.type !== 'step' || node.executor_kind === 'agent' || node.launch_settings === null));
  // The settings of the launches among the rows.
  assert.deepEqual(['SF_MODEL', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_CODEX_EFFORT'].map((name) => rows.find((row) => row.name === name)?.value), ['set-implementer', 'set-review', 'medium', 'low']);
  // What holds under each choice is what the launch resolves.
  const steps = new Map(place(loaded.workflow.flow).map(({ node }) => [node.id, node as Step]));
  for (const { id, action } of agents) {
    const launch = resolveAgent(settings, { session_id: null } as Job, loaded.workflow, { attempts: {}, results: {}, sessions: {} } as unknown as WorkflowCheckpointV1, id);
    assert.equal(choices![`steps.${id}.effort`]!.below.value, launch!.effort ?? null, `${id}, effort`);
    if (id !== 'design_review') {
      assert.equal(choices![`steps.${id}.model`]!.below.value, resolveWorkflowModel(steps.get(id)!, loaded.workflow.bindings.actions![action], settings) ?? null, `${id}, model`);
    }
  }
});

test('dashboard (SF-450): a transition\'s answer and stop: the one recognized fact of each kind its when requires true, all\'s parts joined and any\'s shared; a false fact, a not, a result, two of a kind or none: null; command for every command edge', async () => {
  await withConfigDir('dash-workflows-answers', async (config) => {
    const loaded = await loadWorkflow('app', config);
    const fact = (name: string, equals = true): Predicate => ({ fact: name, equals });
    const edge = (id: string, when?: Predicate) => ({ id, from: { node: 'review_round', status: 'needs_human' as const }, to: 'mr_prep', ...(when === undefined ? {} : { when }), cap: null });
    const transitions = [
      edge('any_shared', { any: [{ all: [fact('command_accept'), fact('gate_rounds')] }, { all: [fact('command_accept'), fact('gate_budget')] }] }),
      edge('false_facts', { all: [fact('command_accept', false), fact('command_say'), fact('review_churn', false)] }),
      edge('negated', { not: { all: [fact('command_say'), fact('escalated')] } }),
      edge('two_answers', { all: [fact('command_accept'), fact('command_retry'), fact('tests_failed')] }),
      edge('two_stops', { all: [fact('command_retry'), fact('tests_unavailable'), fact('e2e_unavailable')] }),
      edge('empty_any', { any: [] }),
      edge('other_command', { all: [fact('command_fix'), fact('gate_failed')] }),
      edge('nested', { all: [{ any: [fact('command_say')] }, { all: [fact('iteration_limit'), { result: 'tests', status: 'fail' }] }] }),
      edge('unknown_stop', { all: [fact('command_say'), fact('owns_fix'), fact('fix_due')] }),
      edge('no_when'),
    ];
    const view = projectWorkflowView('app', { ...loaded, workflow: { ...loaded.workflow, transitions } }, { read_checkout: temp }, loadConfig({ HOME: temp }));
    assert.deepEqual(view.transitions.map((item) => [item.id, item.answer, item.stop, item.command]), [
      ['any_shared', 'accept', null, true], ['false_facts', 'say', null, true], ['negated', null, null, true], ['two_answers', null, 'tests_failed', true],
      ['two_stops', 'retry', null, true], ['empty_any', null, null, false], ['other_command', null, 'gate_failed', true], ['nested', 'say', 'iteration_limit', true],
      ['unknown_stop', 'say', null, true], ['no_when', null, null, false],
    ]);
  });
});

test('dashboard (SF-403): GET api/workflows with an empty registry has no selection; a workflow folder that is a symbolic link is a fixed diagnostic without the path', async () => {
  await withConfigDir('dash-workflows-empty', async () => {
    await withDashboard('dash-workflows-empty-state', fakeActions(), async (dashboard) => {
      const reply = await fetchRaw(new URL('api/workflows', dashboard.url));
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [200, { workspaces: [], selection: null, can_edit_overlay: false }]);
      assert.deepEqual((await fetchRaw(new URL('api/workflows?workspace=app', dashboard.url))).status, 404);
    });
  });
  await withConfigDir('dash-workflows-link', async (config) => {
    await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'app-repo') } } }, config);
    const real = join(temp, 'dash-workflows-real');
    await mkdir(real, { recursive: true });
    await writeFile(join(real, 'app.yaml'), WEB_OVERLAY);
    await symlink(real, join(config, 'workflows'));
    await withDashboard('dash-workflows-link-state', fakeActions(), async (dashboard) => {
      const reply = await fetchRaw(new URL('api/workflows', dashboard.url));
      assert.deepEqual(JSON.parse(reply.body).selection, {
        workspace: 'app', state: 'invalid', diagnostic: { message: 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.', file: 'workflows/app.yaml', line: null, column: null, problems: 1 },
      });
      for (const secret of [...WORKFLOW_SECRETS, temp, 'symbolic link']) {
        assert.ok(!reply.body.includes(secret), secret);
      }
    });
  });
});

// SF-404: the workflow editor's routes, with the service's settings as sf serve passes them.
const EDITOR_CONFIG: Config = {
  stateDir: '', checkAfterStartMin: 15, checkAfterFixMin: 5, maxTurns: 10, turnLimitContinues: 1, maxIterations: 5, quickFixMaxLines: 30, quickFixMaxFiles: 2, claudePath: 'claude',
  sandbox: undefined, model: undefined, worktreeRoot: '', maxJobs: 3, sensitivePaths: [],
  review: true, reviewModel: undefined, reviewMaxTurns: 60, simplify: false, taskCheckMaxTurns: 30, taskCheckAuto: false, taskCheckParallel: 1, rulesMaxBytes: 49152,
  gate: { on: false, reason: 'SF_GATE=off' }, codexModel: undefined, gateMaxRounds: 3, gateMaxTokens: 5_000_000, gateTimeoutMs: 900_000, gateLevel: 'auto', gateFullPaths: [],
  forge: { githubToken: undefined, githubApi: 'https://api.github.com', gitlabToken: undefined, gitlabUrl: undefined }, handoff: 'off', smokeProbeAllow: undefined,
};
const STARTER = 'schema_version: 1\nextends: classic\n';

// A settings folder of its own (not process.env's) with app, web and bad registered, and a
// dashboard with the editor on it and a remote listener.
async function editorDashboard(name: string) {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  const configRoot = env.config;
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: repo }, bad: { read_checkout: repo } } }, configRoot);
  await mkdir(join(configRoot, 'workflows'));
  await writeFile(join(configRoot, 'workflows', 'bad.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    escalate: SENTINEL_VALUE\n');
  const store = await fixture(`${name}-state`);
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, {
    workflowEditor: { config: EDITOR_CONFIG, configRoot }, remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0,
  });
  const token = dashboard.url.pathname.split('/')[2]!;
  return { env, repo, configRoot, store, dashboard, token, remote: new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`) };
}

test('dashboard (SF-404, SF-508): the editor\'s routes answer on both listeners with the token or the listener\'s own cookie; unconfigured and queried requests are an empty 404 before any 405; api/workflows says can_edit_overlay on both, with every kind of selection', async () => {
  const { configRoot, dashboard, token, remote } = await editorDashboard('dash-editor-boundary');
  try {
    const base = dashboard.url;
    const far = { host: 'pc.tail1234.ts.net', headers: LOGIN };
    // api/workflows: true on both listeners, for a valid and a diagnostic selection, with the same
    // projection.
    const local = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', base))).body);
    const farView = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', remote), far)).body);
    assert.deepEqual([local.can_edit_overlay, farView.can_edit_overlay, local.selection.state], [true, true, 'ok']);
    assert.deepEqual(farView.selection, local.selection);
    const bad = JSON.parse((await fetchRaw(new URL('api/workflows?workspace=bad', base))).body);
    assert.deepEqual([bad.selection.state, bad.can_edit_overlay], ['invalid', true]);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflows?workspace=bad', remote), far)).body), bad);
    // The editor's settings folder is the one read: an empty registry there has no selection.
    const registry = await readFile(join(configRoot, 'workspaces.json'));
    await writeFile(join(configRoot, 'workspaces.json'), '{"workspaces": {}}\n');
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflows', base))).body), { workspaces: [], selection: null, can_edit_overlay: true });
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflows', remote), far)).body), { workspaces: [], selection: null, can_edit_overlay: true });
    await writeFile(join(configRoot, 'workspaces.json'), registry);

    // The read, with the token and with the local cookie; none without either or with the remote cookie.
    const read = await fetchRaw(new URL('api/workspaces/app/workflow-overlay', base));
    // Without a file, the starter and the check of it, what Preview answers for it.
    const startsWith = { content: null, sha256: null, starter: STARTER, check: JSON.parse((await act(base, 'api/workspaces/app/workflow-overlay/validate', { content: STARTER })).body).result };
    assert.deepEqual([startsWith.check.valid, startsWith.check.places], [true, ['schema_version', 'extends', 'extends']]);
    assert.deepEqual([read.status, read.headers['content-type'], read.headers['cache-control'], JSON.parse(read.body)], [200, 'application/json; charset=utf-8', 'no-store', startsWith]);
    const cookieRead = await fetchRaw(new URL('/api/workspaces/app/workflow-overlay', base), { headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, 'local')}` } });
    assert.deepEqual([cookieRead.status, JSON.parse(cookieRead.body)], [200, startsWith]);
    const cookiePost = await act(base, `/api/workspaces/app/workflow-overlay/validate`, { content: STARTER }, { headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, 'local')}` } });
    assert.equal(cookiePost.status, 200, cookiePost.body);
    for (const [path, options] of [
      ['/api/workspaces/app/workflow-overlay', {}],
      ['/api/workspaces/app/workflow-overlay', { headers: { cookie: `sf_dashboard_${base.port}=${cookieValue(token, 'remote')}` } }],
      ['/d/wrong/api/workspaces/app/workflow-overlay', {}],
    ] as const) {
      const reply = await fetchRaw(new URL(path, base), options);
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }

    // The remote listener's refusals are the local one's below: a query or a longer path, then the method's rule.
    const farHeaders = { ...LOGIN, origin: REMOTE, 'content-type': 'application/json' };
    for (const path of ['api/workspaces/app/workflow-overlay?x=1', 'api/workspaces/app/workflow-overlay?x', 'api/workspaces/app/workflow-overlay/validate?workspace=app', 'api/workspaces/app/workflow-overlay/x', 'api/workspaces/app/workflow-overlay/validate/x']) {
      const reply = await fetchRaw(new URL(path, remote), far);
      assert.deepEqual([reply.status, reply.body, reply.headers.allow, reply.headers['cache-control']], [404, '', undefined, 'no-store'], path);
    }
    for (const path of ['api/workspaces/app/workflow-overlay?x=1', 'api/workspaces/app/workflow-overlay/validate?workspace=app']) {
      for (const method of ['POST', 'PATCH']) {
        const reply = await fetchRaw(new URL(path, remote), { method, host: far.host, headers: farHeaders, body: '{"content":""}' });
        assert.deepEqual([reply.status, reply.body, reply.headers.allow], [404, '', undefined], `${method} ${path}`);
      }
    }
    for (const [path, methods, allow] of [
      ['api/workspaces/app/workflow-overlay', ['PUT', 'DELETE', 'PATCH', 'HEAD'], 'GET, POST'],
      ['api/workspaces/app/workflow-overlay/validate', ['GET', 'PUT', 'HEAD'], 'POST'],
    ] as const) {
      for (const method of methods) {
        const reply = await fetchRaw(new URL(path, remote), { method, host: far.host, headers: farHeaders });
        assert.deepEqual([reply.status, reply.body, reply.headers.allow, reply.headers['cache-control']], [405, '', allow, 'no-store'], `${method} ${path}`);
      }
    }
    // A query, of any key or none, is an empty 404 before the method's rule.
    for (const path of ['api/workspaces/app/workflow-overlay?x=1', 'api/workspaces/app/workflow-overlay?x', 'api/workspaces/app/workflow-overlay/validate?workspace=app']) {
      for (const method of ['GET', 'POST', 'PATCH']) {
        const reply = await fetchRaw(new URL(path, base), { method, headers: { origin: `http://127.0.0.1:${base.port}`, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{"content":""}' }) });
        assert.deepEqual([reply.status, reply.body], [404, ''], `${method} ${path}`);
      }
    }
    // Otherwise the method's rule: GET and POST on the overlay, POST only on validate.
    for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const reply = await fetchRaw(new URL('api/workspaces/app/workflow-overlay', base), { method });
      assert.deepEqual([reply.status, reply.headers.allow, reply.headers['cache-control']], [405, 'GET, POST', 'no-store'], method);
    }
    for (const method of ['GET', 'PUT', 'HEAD']) {
      const reply = await fetchRaw(new URL('api/workspaces/app/workflow-overlay/validate', base), { method });
      assert.deepEqual([reply.status, reply.headers.allow], [405, 'POST'], method);
    }
    // A longer or another path is no editor route.
    for (const path of ['api/workspaces/app/workflow-overlay/x', 'api/workspaces/app/workflow-overlay/validate/x']) {
      assert.deepEqual((await fetchRaw(new URL(path, base))).status, 404, path);
    }
    // Nor is it one for any other method, on both listeners: an empty 404, not the method's 405.
    for (const path of ['api/workspaces/app/workflow-overlay/x', 'api/workspaces/app/workflow-overlay/', 'api/workspaces/app/workflow-overlay/validate/x', 'api/workspaces/app/workflow-overlay/validate/']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
        for (const [url, options] of [[base, {}], [remote, { host: far.host, headers: { ...LOGIN, origin: REMOTE } }]] as const) {
          const reply = await act(url, path, { content: STARTER, sha256: null }, { method, ...options });
          assert.deepEqual([reply.status, reply.body, reply.headers.allow], [404, '', undefined], `${method} ${path} on ${url.port}`);
        }
      }
    }
    await assert.rejects(readFile(join(configRoot, 'workflows', 'app.yaml')), { code: 'ENOENT' });
  } finally {
    await dashboard.close();
  }
  // Without the editor: every method on both routes is an empty 404, and api/workflows says false.
  await withDashboard('dash-editor-off', fakeActions(), async (off) => {
    for (const path of ['api/workspaces/app/workflow-overlay', 'api/workspaces/app/workflow-overlay/validate']) {
      for (const method of ['GET', 'POST', 'PUT']) {
        const reply = await act(off.url, path, { content: STARTER, sha256: null }, { method });
        assert.deepEqual([reply.status, reply.body], [404, ''], `${method} ${path}`);
      }
    }
  });
  await withConfigDir('dash-editor-off-config', async () => {
    const off = await remoteDashboard('dash-editor-off-remote');
    try {
      const host = 'pc.tail1234.ts.net';
      for (const path of ['api/workspaces/app/workflow-overlay', 'api/workspaces/app/workflow-overlay/validate']) {
        for (const method of ['GET', 'POST', 'PUT']) {
          const reply = await act(off.remote, path, { content: STARTER, sha256: null }, { method, host, headers: { ...LOGIN, origin: REMOTE } });
          assert.deepEqual([reply.status, reply.body, reply.headers.allow], [404, '', undefined], `${method} ${path}`);
        }
      }
      for (const [url, options] of [[off.dashboard.url, {}], [off.remote, { host, headers: LOGIN }]] as const) {
        const view = await fetchRaw(new URL('api/workflows', url), options);
        assert.deepEqual([view.status, JSON.parse(view.body).can_edit_overlay], [200, false]);
      }
    } finally {
      await off.dashboard.close();
    }
  });
});

test('dashboard (SF-508): a listed login reads, checks and saves the overlay on the remote listener with the token or the remote cookie, without a second confirmation; a refused login, Origin, token, cookie, body or digest writes nothing and returns none of the file\'s text', async () => {
  const { configRoot, store, dashboard, token, remote } = await editorDashboard('dash-editor-remote');
  const errors = mock.method(console, 'error', () => undefined);
  try {
    const overlayFile = join(configRoot, 'workflows', 'app.yaml');
    const host = 'pc.tail1234.ts.net';
    const save = 'api/workspaces/app/workflow-overlay';
    const validate = `${save}/validate`;
    const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
    const cookie = `__Host-sf_dashboard=${cookieValue(token, 'remote')}`;
    const localCookie = `sf_dashboard_${dashboard.url.port}=${cookieValue(token, 'local')}`;
    const post = (path: string, body: unknown, headers: Record<string, string> = {}, raw?: string) =>
      act(remote, path, body, { host, headers: { ...LOGIN, origin: REMOTE, ...headers }, ...(raw === undefined ? {} : { body: raw }) });

    // By the token and by the remote cookie alike: the read, Preview and Save, as the local listener answers them.
    let current: string | null = null;
    // What the read answers for the file of now: its text, or the starter, with Preview's check of it.
    const readOf = async (content: string | null): Promise<unknown> => ({
      content, sha256: content === null ? null : digest(content), ...(content === null ? { starter: STARTER } : {}),
      check: JSON.parse((await act(dashboard.url, validate, { content: content ?? STARTER })).body).result,
    });
    for (const [prefix, headers, comment] of [['', {}, 'by token'], ['/', { cookie }, 'by cookie']] as const) {
      const read = await fetchRaw(new URL(`${prefix}${save}`, remote), { host, headers: { ...LOGIN, ...headers } });
      assert.deepEqual([read.status, JSON.parse(read.body)], [200, await readOf(current)], comment);
      const draft: string = `${STARTER}steps:\n  simplify: {enabled: false}\n# SENTINEL_TEXT ${comment}\n`;
      const preview = await post(`${prefix}${validate}`, { content: draft }, headers);
      const localPreview = await act(dashboard.url, validate, { content: draft });
      assert.deepEqual([preview.status, JSON.parse(preview.body)], [200, JSON.parse(localPreview.body)], comment);
      assert.equal(JSON.parse(preview.body).result.valid, true, comment);
      const refused = await post(`${prefix}${validate}`, { content: `${STARTER}steps:\n  implement:\n    escalate: SENTINEL_VALUE\n` }, headers);
      assert.deepEqual([refused.status, JSON.parse(refused.body)], [200, { ok: true, result: { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Expected boolean.', line: 5, column: 5 } } }], comment);
      assert.equal(await readFile(overlayFile, 'utf8').catch(() => null), current, 'Preview writes nothing');
      const saved = await post(`${prefix}${save}`, { content: draft, sha256: current === null ? null : digest(current) }, headers);
      assert.deepEqual([saved.status, JSON.parse(saved.body)], [200, { ok: true, result: { sha256: digest(draft), projection: JSON.parse(preview.body).result.projection } }], comment);
      assert.equal(await readFile(overlayFile, 'utf8'), draft, comment);
      current = draft;
    }
    assert.ok(current !== null);
    const kept: string = current;
    const farView = await fetchRaw(new URL('api/workflows?workspace=app', remote), { host, headers: LOGIN });
    assert.deepEqual(JSON.parse(farView.body), JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', dashboard.url))).body));
    const localRead = await fetchRaw(new URL(save, dashboard.url));
    assert.deepEqual(JSON.parse(localRead.body), await readOf(kept));

    const unchanged = async (body: string, what: string): Promise<void> => {
      assert.ok(!body.includes('SENTINEL') && !body.includes('schema_version'), what);
      assert.equal(await readFile(overlayFile, 'utf8'), kept, what);
    };
    const body = { content: STARTER, sha256: digest(kept) };
    const bodyOf = (path: string): unknown => (path.endsWith('/validate') ? { content: STARTER } : body);
    // The login comes first: an empty 403 with the token, with the remote cookie and with neither.
    for (const [login, name] of [[{}, 'no login'], [{ 'tailscale-user-login': 'mallory@github' }, 'unlisted login']] as const) {
      for (const [prefix, headers] of [['', {}], ['/', { cookie }], ['/', {}]] as const) {
        const read = await fetchRaw(new URL(`${prefix}${save}`, remote), { host, headers: { ...login, ...headers } });
        assert.deepEqual([read.status, read.body], [403, ''], name);
        await unchanged(read.body, name);
        for (const path of [save, validate]) {
          const reply = await act(remote, `${prefix}${path}`, bodyOf(path), { host, headers: { ...login, origin: REMOTE, ...headers } });
          assert.deepEqual([reply.status, reply.body], [403, ''], `${name} ${path}`);
          await unchanged(reply.body, `${name} ${path}`);
        }
      }
    }
    // A foreign (the local page's too) or missing Origin on a POST: an empty 403, before the token or the cookie.
    for (const path of [save, validate]) {
      for (const [prefix, headers] of [['', {}], ['/', { cookie }], ['/', {}]] as const) {
        for (const origin of ['https://evil.example', 'https://other.tail1234.ts.net', `http://127.0.0.1:${dashboard.url.port}`, `http://127.0.0.1:${dashboard.remotePort}`]) {
          const reply = await post(`${prefix}${path}`, bodyOf(path), { ...headers, origin });
          assert.deepEqual([reply.status, reply.body], [403, ''], `${origin} ${path}`);
          await unchanged(reply.body, `${origin} ${path}`);
        }
        const missing = await fetchRaw(new URL(`${prefix}${path}`, remote), { method: 'POST', host, headers: { ...LOGIN, ...headers, 'content-type': 'application/json' }, body: JSON.stringify(bodyOf(path)) });
        assert.deepEqual([missing.status, missing.body], [403, ''], `no Origin ${path}`);
        await unchanged(missing.body, `no Origin ${path}`);
      }
    }
    // A listed login without the token or the remote cookie, or with the local cookie, even under the remote one's name.
    for (const headers of [{}, { cookie: localCookie }, { cookie: `__Host-sf_dashboard=${cookieValue(token, 'local')}` }] as Array<Record<string, string>>) {
      const what = headers.cookie ?? 'no cookie';
      const read = await fetchRaw(new URL(`/${save}`, remote), { host, headers: { ...LOGIN, ...headers } });
      assert.deepEqual([read.status, read.body], [404, ''], what);
      for (const path of [save, validate]) {
        const reply = await post(`/${path}`, bodyOf(path), headers);
        assert.deepEqual([reply.status, reply.body], [404, ''], `${what} ${path}`);
        await unchanged(reply.body, `${what} ${path}`);
      }
    }
    // Then the checks of every action: the updating marker, JSON, the body's bound, strict fields; and the digest.
    await writeFile(markerPath(store.state), '{}');
    for (const path of [save, validate]) {
      const reply = await post(path, bodyOf(path));
      assert.deepEqual([reply.status, JSON.parse(reply.body).error.code], [409, 'update_in_progress'], path);
      await unchanged(reply.body, `updating ${path}`);
    }
    await rm(markerPath(store.state));
    const over = 'a'.repeat(394_240);
    for (const [path, value, headers, raw, status, code] of [
      [save, body, { 'content-type': 'text/plain' }, undefined, 415, 'unsupported_media_type'],
      [validate, { content: STARTER }, { 'content-type': 'text/plain' }, undefined, 415, 'unsupported_media_type'],
      [save, undefined, {}, '{"content":', 400, 'invalid_json'],
      [save, { ...body, confirm: 'app' }, {}, undefined, 400, 'invalid_body'],
      [validate, body, {}, undefined, 400, 'invalid_body'],
      [save, { ...body, content: over }, {}, undefined, 413, 'body_too_large'],
      [validate, { content: over }, {}, undefined, 413, 'body_too_large'],
      [save, { content: STARTER, sha256: digest(STARTER) }, {}, undefined, 409, 'overlay_changed'],
      [save, { content: STARTER, sha256: null }, {}, undefined, 409, 'overlay_changed'],
    ] as Array<[string, unknown, Record<string, string>, string | undefined, number, string]>) {
      const reply = await post(path, value, headers, raw);
      assert.deepEqual([reply.status, JSON.parse(reply.body).error.code], [status, code], `${code} ${path}`);
      await unchanged(reply.body, `${code} ${path}`);
    }
    // The remote cookie opens nothing on the local listener.
    for (const reply of [await fetchRaw(new URL(`/${save}`, dashboard.url), { headers: { cookie } }), await act(dashboard.url, `/${save}`, body, { headers: { cookie } })]) {
      assert.deepEqual([reply.status, reply.body], [404, '']);
      await unchanged(reply.body, 'the remote cookie on the local listener');
    }
    const logged = errors.mock.calls.map((entry) => entry.arguments.map(String).join(' ')).join('\n');
    assert.ok(logged.includes('from login mallory@github') && !logged.includes('SENTINEL') && !logged.includes(token) && !logged.includes(configRoot), logged);
  } finally {
    errors.mock.restore();
    await dashboard.close();
  }
});

test('dashboard (SF-404): the editor\'s Preview and Save: the guards of every action, strict bodies, both byte bounds, the envelopes, the first of two diagnostics with coordinates only in the draft, coordinate-free floor and Save refusals, one projection, no change event, no sentinel in any answer or log', async () => {
  const { configRoot, store, dashboard } = await editorDashboard('dash-editor-posts');
  const errors = mock.method(console, 'error', () => undefined);
  const overlayFile = join(configRoot, 'workflows', 'app.yaml');
  const replies: string[] = [];
  const sent = async (path: string, body: unknown, overrides: Parameters<typeof act>[3] = {}) => {
    const reply = await act(dashboard.url, path, body, overrides);
    replies.push(reply.body);
    return reply;
  };
  try {
    const base = dashboard.url;
    const validate = 'api/workspaces/app/workflow-overlay/validate';
    const save = 'api/workspaces/app/workflow-overlay';
    // The guards: the exact Origin, JSON, its media type, the updating marker.
    const wrongOrigin = await sent(validate, { content: STARTER }, { headers: { origin: 'http://localhost:3000' } });
    assert.deepEqual([wrongOrigin.status, JSON.parse(wrongOrigin.body).error.code], [403, 'invalid_origin']);
    const noOrigin = await fetchRaw(new URL(save, base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: STARTER, sha256: null }) });
    assert.deepEqual([noOrigin.status, JSON.parse(noOrigin.body).error.code], [403, 'invalid_origin']);
    const wrongType = await sent(save, { content: STARTER, sha256: null }, { headers: { 'content-type': 'text/plain' } });
    assert.deepEqual([wrongType.status, JSON.parse(wrongType.body).error.code], [415, 'unsupported_media_type']);
    const notJson = await sent(validate, undefined, { body: '{"content":' });
    assert.deepEqual([notJson.status, JSON.parse(notJson.body).error.code], [400, 'invalid_json']);
    await writeFile(markerPath(store.state), '{}');
    const updating = await sent(save, { content: STARTER, sha256: null });
    assert.deepEqual([updating.status, JSON.parse(updating.body).error.code], [409, 'update_in_progress']);
    await rm(markerPath(store.state));
    assert.equal(await stat(overlayFile).then(() => true, () => false), false, 'no guard lets a write through');

    // Strict bodies: validate takes {content} and, when a value is to be changed, change {at, value};
    // Save {content, sha256} with a lowercase digest or null; strings that do not encode to UTF-8 as
    // they are (a lone surrogate) are refused too.
    const changes = [
      'null', '{}', '[]', '"steps.fix.model"', '{"at":"steps.fix.model"}', '{"value":"x"}', '{"at":"steps.fix.model","value":["x"]}', '{"at":"steps.simplify.enabled","value":[false]}', '{"at":"planning.plan_revision.rounds","value":{"value":2}}',
      '{"at":"steps.fix.model","value":"\\ud800"}', '{"at":"steps.fix.model","value":"x","extra":1}',
      ...['steps.fix.optional', 'planning.plan_revision.executor', 'steps.fix', 'steps.Fix.model', 'steps.fix.model.x', 'planning.task_check.model', 'planning.plan_revision.codex.model', 'planning.task_check.other.model', 'limits.review_max_turns', '', ' steps.fix.model', 'steps.fix.model\\n']
        .map((at) => `{"at":"${at}","value":"x"}`),
    ].map((change) => `{"content":"x","change":${change}}`);
    // Or one step to add, by three IDs, or to remove, by its ID: at most one of the three.
    const [change, add] = ['"change":{"at":"steps.fix.model","value":"x"}', '"add":{"after":"implement","id":"tdd","skill":"tdd"}'];
    const steps = [
      ...['null', '[]', '"tdd"', '{}', '{"after":"implement","id":"tdd"}', '{"after":"implement","id":"tdd","skill":"tdd","extra":1}', '{"after":"implement","id":"tdd","skill":["tdd"]}',
        '{"after":"implement","id":"Tdd","skill":"tdd"}', '{"after":"implement","id":"tdd","skill":"../tdd"}', '{"after":"implement\\n","id":"tdd","skill":"tdd"}', '{"after":"","id":"tdd","skill":"tdd"}', '{"before":"implement","after":"implement","id":"tdd","skill":"tdd"}',
        '{"before":"implement","id":"tdd"}', '{"before":"implement","id":"tdd","skill":"tdd","extra":1}', '{"before":"fix","id":"tdd","skill":"tdd"}', '{"before":"","id":"tdd","skill":"tdd"}', '{"id":"tdd","skill":"tdd"}'].map((value) => `"add":${value}`),
      ...['null', '1', '["tdd"]', '""', '"Tdd"', '"steps.tdd"', '"tdd "'].map((value) => `"remove":${value}`),
      `${change},${add}`, `${change},"remove":"tdd"`, `${add},"remove":"tdd"`, `${change},${add},"remove":"tdd"`,
    ].map((keys) => `{"content":"x",${keys}}`);
    for (const body of ['{}', '{"content":1}', '{"content":null}', '{"content":"x","sha256":null}', '[]', 'null', '"x"', '{"content":"\\ud800"}', `{${change}}`, `{${add}}`, '{"remove":"tdd"}', ...changes, ...steps]) {
      const reply = await sent(validate, undefined, { body });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, {
        code: 'invalid_body', message: 'workflow-overlay-validate expects {"content": string} with at most one of "change": {"at": <the place of a value of the form>, "value": string | number | boolean | null}, "add": {"after": <step ID> or "before": "implement", "id": <step ID>, "skill": <skill name>} and "remove": <step ID>; no other keys, and the strings must be well-formed.',
      }], body);
    }
    for (const body of ['{"content":"x"}', '{"content":"x","sha256":"ABC"}', `{"content":"x","sha256":"${'A'.repeat(64)}"}`, `{"content":"x","sha256":"${'a'.repeat(63)}"}`, '{"content":null,"sha256":null}',
      '{"content":"x","sha256":null,"extra":1}', '{"content":"\\udfff","sha256":null}']) {
      const reply = await sent(save, undefined, { body });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, {
        code: 'invalid_body', message: 'workflow-overlay expects {"content": string, "sha256": <64 lowercase hexadecimal digits> | null}; no other keys, and the content\'s text must be well-formed.',
      }], body);
    }
    // A valid surrogate pair is a character like any other.
    const pair = await sent(validate, { content: `${STARTER}# 𝄞\n` });
    assert.equal(JSON.parse(pair.body).result.valid, true);

    // Both bounds: the raw body (body_too_large) and the source (overlay_too_large).
    const rawOver = await sent(save, undefined, { body: `{"content":"${'a'.repeat(394_240)}","sha256":null}` });
    assert.deepEqual([rawOver.status, JSON.parse(rawOver.body).error.code], [413, 'body_too_large']);
    // The largest raw body: the bound itself, every character a six-byte escape.
    const escaped = `{"content":"${'\\u0041'.repeat(65_536)}"}`;
    assert.ok(Buffer.byteLength(escaped) <= 394_240);
    assert.equal(JSON.parse((await sent(validate, undefined, { body: escaped })).body).result.valid, false);
    const sourceOver = `${STARTER}#${'a'.repeat(65_536 - STARTER.length)}`;
    for (const [path, body] of [[validate, { content: sourceOver }], [save, { content: sourceOver, sha256: null }]] as const) {
      const reply = await sent(path, body);
      assert.deepEqual([reply.status, JSON.parse(reply.body)], [413, { ok: false, error: { code: 'overlay_too_large', message: 'The workflow file must be at most 65536 bytes.' } }], path);
    }

    // Preview's envelope: valid with the projection; refused with the first of two problems and
    // its place in the draft; a floor refusal without coordinates.
    const valid = JSON.parse((await sent(validate, { content: `${STARTER}steps:\n  simplify: {enabled: false}\n# SENTINEL_COMMENT\n` })).body);
    assert.deepEqual([valid.ok, valid.result.valid, Object.keys(valid.result).sort()], [true, true, ['places', 'projection', 'valid']]);
    // Where each of its lines is: the last key at or above it.
    assert.deepEqual(valid.result.places, ['schema_version', 'extends', 'steps', 'steps.simplify', 'steps.simplify', 'steps.simplify']);
    const twoProblems = JSON.parse((await sent(validate, { content: `${STARTER}steps:\n  implement:\n    escalate: SENTINEL_VALUE\n    sentinel_key: 1\n` })).body);
    assert.deepEqual(twoProblems, { ok: true, result: { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Expected boolean.', line: 5, column: 5 } } });
    const floor = JSON.parse((await sent(validate, { content: `${STARTER}bindings:\n  commands:\n    own: {shell: echo SENTINEL_SHELL}\nsteps:\n  tests: {command: own}\n` })).body);
    assert.deepEqual(floor, { ok: true, result: { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Every route to a delivery step must run the workspace\'s check, and one does not: the step tests must run test_command of workspaces.json, not a command of a workflow file, and no condition may skip it.' } } });
    // With change: the changed text and its projection, nothing written; the check itself is Preview's.
    const commented = `${STARTER}steps:\n  fix:\n    effort: low # kept\n`;
    const changed = JSON.parse((await sent(validate, { content: commented, change: { at: 'steps.fix.effort', value: 'max' } })).body);
    const plain = JSON.parse((await sent(validate, { content: commented.replace('low', 'max') })).body);
    assert.deepEqual(changed, { ok: true, result: { ...plain.result, content: commented.replace('low', 'max') } });
    const back = JSON.parse((await sent(validate, { content: commented, change: { at: 'steps.fix.effort', value: null } })).body);
    assert.equal(back.result.content, `${STARTER}    # kept\n`);
    // With add: a step on either side of Implement, and the places of the draft that has it.
    for (const [side, list, row] of [['before', 'insert_before', 'implement'], ['after', 'insert_after', 'tdd']] as const) {
      const added = JSON.parse((await sent(validate, { content: commented, add: { [side]: 'implement', id: 'tdd', skill: 'tdd' } })).body);
      assert.equal(added.result.content, `${commented}${list}:\n  - ${side}: implement\n    step:\n      id: tdd\n      executor: claude\n      action: skill\n      skills: [tdd]\n      optional: true\n`, JSON.stringify(added));
      assert.deepEqual(added.result.projection.own_step_places, [{ side: 'before', anchor: 'implement', row: 'implement' }, { side: 'after', anchor: 'implement', row: side === 'after' ? row : 'implement' }]);
    }
    for (const [at, value, lines] of [
      ['steps.simplify.enabled', false, '  simplify:\n    enabled: false\n'], ['planning.task_check.enabled', false, 'planning:\n  task_check:\n    enabled: false\n'],
      ['planning.task_check.executor', 'claude', 'planning:\n  task_check:\n    executor: claude\n'], ['planning.plan_revision.rounds', 2, 'planning:\n  plan_revision:\n    rounds: 2\n'],
      ['planning.plan_revision.enabled', false, 'planning:\n  plan_revision:\n    enabled: false\n'],
    ] as const) {
      const answer = JSON.parse((await sent(validate, { content: commented, change: { at, value } })).body);
      // The lines' places are the changed text's.
      const unchanged = JSON.parse((await sent(validate, { content: `${commented}${lines}` })).body);
      assert.equal(answer.result.places.at(-2), at);
      assert.deepEqual(answer, { ok: true, result: { ...unchanged.result, content: `${commented}${lines}` } }, at);
      assert.equal(answer.result.projection.choices[at].own, true, at);
    }
    assert.equal(await stat(overlayFile).then(() => true, () => false), false, 'a check writes nothing');
    for (const [change, message] of [
      [{ at: 'steps.fix.effort', value: 'huge' }, undefined], [{ at: 'steps.design_review.model', value: 'opus' }, undefined], [{ at: 'steps.nowhere.model', value: 'opus' }, undefined],
      [{ at: 'planning.plan_revision.rounds', value: 6 }, 'Must be at most 5.'], [{ at: 'steps.implement.enabled', value: false }, 'Only an optional step can be disabled.'],
      [{ at: 'planning.task_check.enabled', value: 'false' }, undefined],
      [{ at: 'steps.fix.model', value: 1 }, 'A model\'s name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.'],
      [{ at: 'steps.fix.model', value: 'my model' }, 'A model\'s name starts with a letter or a digit, has only letters, digits and . _ : / -, and may end in one part in square brackets.'],
    ] as const) {
      const answer = JSON.parse((await sent(validate, { content: commented, change })).body);
      assert.deepEqual([answer.ok, answer.result.valid, answer.result.diagnostic.code, Object.hasOwn(answer.result, 'content')], [true, false, 'overlay_invalid', false], change.at);
      assert.ok(message === undefined || message === answer.result.diagnostic.message, answer.result.diagnostic.message);
    }
    // The changed text is held to the size of the file too.
    const full = `${STARTER}#${'a'.repeat(65_536 - STARTER.length - 2)}\n`;
    assert.equal(JSON.parse((await sent(validate, { content: full })).body).result.valid, true);
    const grown = await sent(validate, { content: full, change: { at: 'steps.fix.effort', value: 'max' } });
    assert.deepEqual([grown.status, JSON.parse(grown.body).error.code], [413, 'overlay_too_large']);
    const unknown = JSON.parse((await sent('api/workspaces/nope/workflow-overlay/validate', { content: STARTER })).body);
    assert.deepEqual(unknown, { ok: false, error: { code: 'workspace_invalid', message: 'The workspace is not a registered workspace.' } });
    for (const name of ['App', 'a%2Fb', 'constructor']) {
      const reply = await sent(`api/workspaces/${name}/workflow-overlay`, { content: STARTER, sha256: null });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error.code], [400, 'workspace_invalid'], name);
      assert.deepEqual((await fetchRaw(new URL(`api/workspaces/${name}/workflow-overlay`, base))).status, 400, name);
    }

    // Save: no change event; the answer's projection is Preview's and the Workflow page's.
    const stream = await openStream(new URL('api/stream', base));
    let savedBody: { ok: true; result: { sha256: string; projection: unknown } };
    try {
      await stream.opened();
      const opening = stream.events.length;
      const draft = `${STARTER}steps:\n  simplify: {enabled: false}\n# SENTINEL_COMMENT\n`;
      const saved = await sent(save, { content: draft, sha256: null });
      assert.equal(saved.status, 200, saved.body);
      savedBody = JSON.parse(saved.body);
      assert.deepEqual([savedBody.ok, Object.keys(savedBody.result).sort(), savedBody.result.sha256], [true, ['projection', 'sha256'], createHash('sha256').update(draft, 'utf8').digest('hex')]);
      assert.deepEqual(savedBody.result.projection, valid.result.projection);
      assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', base))).body).selection, savedBody.result.projection);
      assert.deepEqual(JSON.parse((await fetchRaw(new URL(save, base))).body), { content: draft, sha256: savedBody.result.sha256, check: valid.result });
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(stream.events.slice(opening).map((event) => event.event), [], 'Save tells no page');
    } finally {
      stream.close();
    }
    // A stale digest: the conflict's envelope, the file kept.
    const stale = await sent(save, { content: STARTER, sha256: null });
    assert.deepEqual([stale.status, JSON.parse(stale.body)], [409, { ok: false, error: { code: 'overlay_changed', message: 'The workflow file changed since it was read: Reload it.' } }]);
    // An invalid Save: the message without coordinates, the file kept.
    const invalid = await sent(save, { content: `${STARTER}steps:\n  implement:\n    escalate: SENTINEL_VALUE\n`, sha256: savedBody.result.sha256 });
    assert.deepEqual([invalid.status, JSON.parse(invalid.body)], [400, { ok: false, error: { code: 'overlay_invalid', message: 'Expected boolean.' } }]);
    assert.ok((await readFile(overlayFile, 'utf8')).includes('simplify'));
    // An unsafe file: the refusal's envelope on the read and on Save.
    await writeFile(join(configRoot, 'workflows', 'web.yaml'), Buffer.from([0xff, 0xfe]));
    const undecodable = await fetchRaw(new URL('api/workspaces/web/workflow-overlay', base));
    assert.deepEqual([undecodable.status, JSON.parse(undecodable.body)], [400, { ok: false, error: { code: 'overlay_invalid', message: 'The workflow file is not valid UTF-8.' } }]);
    replies.push(undecodable.body);
    await rm(join(configRoot, 'workflows', 'web.yaml'));
    await symlink(join(configRoot, 'workflows', 'app.yaml'), join(configRoot, 'workflows', 'web.yaml'));
    const linked = await fetchRaw(new URL('api/workspaces/web/workflow-overlay', base));
    replies.push(linked.body);
    assert.deepEqual([linked.status, JSON.parse(linked.body).error.code], [409, 'overlay_unsafe']);
    const linkedSave = await sent('api/workspaces/web/workflow-overlay', { content: STARTER, sha256: null });
    assert.deepEqual([linkedSave.status, JSON.parse(linkedSave.body).error.code], [409, 'overlay_unsafe']);

    // An unexpected failure: internal_error, one fixed log line, nothing of the exception.
    const rename = fs.promises.rename;
    fs.promises.rename = async () => {
      throw Object.assign(new Error(`SENTINEL_EXCEPTION at ${configRoot}`), { code: 'EIO' });
    };
    syncBuiltinESMExports();
    let failed;
    try {
      failed = await sent(save, { content: STARTER, sha256: savedBody.result.sha256 });
    } finally {
      fs.promises.rename = rename;
      syncBuiltinESMExports();
    }
    assert.deepEqual([failed.status, JSON.parse(failed.body)], [500, { ok: false, error: { code: 'internal_error', message: 'The request failed inside the factory.' } }]);
    const logged = errors.mock.calls.map((entry) => entry.arguments.map(String).join(' '));
    assert.deepEqual(logged, ['dashboard: the workflow editor\'s save failed inside the factory.']);
    for (const body of replies) {
      for (const secret of ['SENTINEL', configRoot, temp, 'sentinel_key', 'make check']) {
        assert.ok(!body.includes(secret), `${secret} in ${body.slice(0, 200)}`);
      }
    }
  } finally {
    errors.mock.restore();
    await dashboard.close();
  }
});

test('dashboard: api/workflows?workspace=_shared answers the shared settings alone over their template: whether that file states each value and what holds without it, every workspace\'s part, and what workspaces.json decides as each one\'s own; _other, and _shared without a workspace, are an empty 404', async () => {
  await withConfigDir('dash-shared-view', async (config) => {
    const stateRoot = join(temp, 'dash-shared-view-state');
    const checkout = { read_checkout: join(temp, 'app-repo') };
    await saveRegistry({ workspaces: { web: checkout, docs: { ...checkout, plan_revision: { rounds: 5, force_majors: true }, last_review_skill: join(temp, 'SENTINEL_SKILL'), test_merged: true, auto_queue: true }, app: checkout, blog: checkout, api: checkout, hollow: checkout } }, config);
    await mkdir(join(config, 'workflows'));
    const put = (name: string, text: string): Promise<void> => writeFile(join(config, 'workflows', `${name}.yaml`), text);
    await put('_shared', `${STARTER}planning:\n  task_check:\n    executor: codex\nsteps:\n  implement:\n    effort: medium\n  claude_review:\n    model: null\n`);
    await put('docs', 'schema_version: 1\nextends: shared\nplanning:\n  task_check: {executor: both, claude: {effort: low}}\nsteps:\n  implement: {effort: null, model: own, skills: []}\n');
    await put('blog', `${STARTER}steps:\n  implement: {effort: low}\n`);
    await put('api', 'steps: [');
    await put('hollow', 'schema_version: 1\n');
    const store = await fixture('dash-shared-view-jobs');
    const settings = loadConfig({ HOME: temp, SF_STATE_DIR: stateRoot, SF_REVIEW_EFFORT: 'high' });
    const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { workflowEditor: { config: settings, configRoot: config } });
    try {
      const get = async (name: string) => fetchRaw(new URL(`api/workflows?workspace=${name}`, dashboard.url));
      const view = async (name = '_shared') => JSON.parse((await get(name)).body) as NonNullable<Awaited<ReturnType<typeof readWorkflowView>>>;
      const answer = await view();
      const { selection, form } = answer;
      assert.ok(selection?.state === 'ok' && form !== undefined);
      assert.deepEqual([answer.workspaces, answer.can_edit_overlay, selection.workspace, selection.shared, selection.overlay], [['api', 'app', 'blog', 'docs', 'hollow', 'web'], true, '_shared', true, false]);
      const chosen = (at: string) => [selection.choices![at]!.own, selection.choices![at]!.below];
      assert.deepEqual(chosen('steps.implement.effort'), [true, { value: null, from: 'default', setting: null }]);
      assert.deepEqual(chosen('steps.claude_review.model'), [true, { value: null, from: 'default', setting: 'SF_REVIEW_MODEL' }], 'a null of the file is its own too');
      assert.deepEqual(chosen('steps.claude_review.effort'), [false, { value: 'high', from: 'setting', setting: 'SF_REVIEW_EFFORT' }]);
      assert.deepEqual(chosen('planning.task_check.executor'), [true, { value: null, from: 'default', setting: null }]);
      for (const at of ['planning.plan_revision.enabled', 'planning.plan_revision.rounds']) {
        assert.deepEqual(chosen(at), [false, { value: null, from: 'workspaces.json', setting: null }], at);
      }
      const implement = selection.nodes.find((node) => node.id === 'implement');
      assert.deepEqual(implement?.type === 'step' && [implement.effort, implement.effort_in], ['medium', 'shared']);
      // Nothing of the capture of the factory's own dashboard: what stands here holds for every workspace.
      assert.deepEqual(selection.nodes.filter((node) => node.parent === 'delivery').map((node) => node.id), ['mr_prep', 'mr_text', 'last_review', 'evidence', 'design_review']);
      assert.ok(!selection.yaml.includes('dashboard_screenshots') && !Object.hasOwn(selection.lines, 'dashboard_screenshots') && !selection.settings.some(({ name }) => name === 'SF_DASHBOARD_CHROME'));

      const none: string[] = [];
      assert.deepEqual(form.reach, [
        { workspace: 'api', reads: null, own: none }, { workspace: 'app', reads: true, own: none },
        { workspace: 'blog', reads: false, own: ['steps.implement.effort'] },
        { workspace: 'docs', reads: true, own: ['steps.implement.model', 'steps.implement.effort', 'planning.task_check.executor', 'planning.task_check.claude.effort'] },
        { workspace: 'hollow', reads: null, own: none }, { workspace: 'web', reads: true, own: none },
      ]);
      assert.equal((await view('app')).form!.reach, undefined, 'for the shared settings alone');

      // A shared file that does not read has no form.
      await put('_shared', 'steps: [');
      const invalid = await view();
      assert.equal(invalid.form, undefined);
      assert.deepEqual(invalid.selection, { workspace: '_shared', state: 'invalid', diagnostic: {
        message: 'The shared settings do not pass their checks. Run sf workflow validate with a workspace that reads them for the details.', file: 'workflows/_shared.yaml', line: 1, column: 9, problems: 1,
      } });

      // What workspaces.json decides, of which docs has nearly all.
      const own = { value: null, source: 'workspaces.json' };
      const stage = (of: typeof selection) => of.planning!.stages.find(({ id }) => id === 'plan_revision')!;
      for (const [text, enabled, rounds, loop] of [
        ['', own, own, [null, true]], ['    rounds: 2\n', own, { value: 2, source: 'shared' }, [2, true]], ['    enabled: true\n', { value: true, source: 'shared' }, own, [null, true]],
        ['    enabled: false\n', { value: false, source: 'shared' }, own, [null, false]],
      ] as const) {
        await put('_shared', `${STARTER}${text === '' ? '' : `planning:\n  plan_revision:\n${text}`}`);
        const { selection: now } = await view();
        assert.ok(now?.state === 'ok');
        const { revision_policy: policy, loop: { rounds: shown, enabled: runs } = { rounds: 0, enabled: false } } = stage(now) as { revision_policy: Record<string, unknown>; loop?: { rounds: number | null; enabled: boolean } };
        assert.deepEqual([policy.enabled, policy.rounds, policy.force_majors, [shown, runs]], [enabled, rounds, own, loop], text);
        const rows = Object.fromEntries(now.settings.map(({ name, value, source }) => [name, { value, source }]));
        for (const name of ['plan_revision.rounds', 'plan_revision.force_majors', 'auto_queue', 'auto_planner', 'issue_import', 'test_merged', 'e2e_ports', 'last_review_skill', 'handoff']) {
          assert.deepEqual(rows[name], own, name);
        }
        assert.ok(!JSON.stringify(now).includes('SENTINEL'));
      }
      for (const name of ['_other', '_shared.yaml', '_Shared', '__proto__']) {
        const reply = await get(name);
        assert.deepEqual([reply.status, reply.body], [404, ''], name);
      }
      await saveRegistry({ workspaces: {} }, config);
      const gone = await get('_shared');
      assert.deepEqual([gone.status, gone.body], [404, '']);
    } finally {
      await dashboard.close();
    }
  });
});

test('dashboard: a workspace that adds a step of the same name as the shared settings do states the values of its own entry of insert_after, a null too, in the page\'s read and for a draft; it still does not read them', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-shared-inserted');
  try {
    const step = (id: string, fields: string): string => `  - after: implement\n    step: {id: ${id}, executor: claude, action: simplify, ${fields}}\n`;
    const shared = (fields: string): string => `${STARTER}insert_after:\n${step('polish', fields)}`;
    const put = (name: string, text: string): Promise<void> => writeFile(join(configRoot, 'workflows', `${name}.yaml`), text);
    await put('_shared', shared('effort: high, optional: true'));
    // The matching entry stands second; bad adds another step alone, and web says nothing of the switch.
    await put('web', `${STARTER}insert_after:\n${step('tidy', 'effort: max')}${step('polish', 'effort: low, model: null')}steps:\n  implement: {effort: low}\n`);
    await put('bad', `${STARTER}insert_after:\n${step('tidy', 'effort: low, model: null')}`);
    const reach = [
      { workspace: 'app', reads: true, own: [] }, { workspace: 'bad', reads: false, own: [] },
      { workspace: 'web', reads: false, own: ['steps.implement.effort', 'steps.polish.effort', 'steps.polish.model'] },
    ];
    const sorted = (of: typeof reach) => of.map((entry) => ({ ...entry, own: [...entry.own].sort() }));
    const view = async (name: string) => JSON.parse((await fetchRaw(new URL(`api/workflows?workspace=${name}`, dashboard.url))).body);
    for (const name of ['web', 'bad']) {
      assert.equal((await view(name)).selection.state, 'ok', name);
    }
    const { selection, form } = await view('_shared');
    assert.deepEqual(['model', 'effort', 'enabled'].map((field) => selection.choices[`steps.polish.${field}`]?.own), [false, true, false]);
    assert.deepEqual(sorted(form.reach), reach);
    const checked = await act(dashboard.url, 'api/workspaces/_shared/workflow-overlay/validate', { content: shared('model: opus') });
    const { result } = JSON.parse(checked.body);
    assert.deepEqual([checked.status, result.valid, sorted(result.projection.reach)], [200, true, reach]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard: settings that extend an own file of differences: api/workflows gives the merged steps, the file at own_file and New ticket\'s choices; the form\'s inherited values are the file\'s, also a switch, and an override taken out brings them back', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-own-differences');
  try {
    const put = (name: string, text: string): Promise<void> => writeFile(join(configRoot, 'workflows', `${name}.yaml`), text);
    await mkdir(join(configRoot, 'workflows', 'app'));
    await put('_shared', `${STARTER}steps:\n  implement: {effort: medium}\n`);
    await put('app/careful', 'schema_version: 1\nextends: shared\nsteps:\n  implement: {model: own-model}\n  simplify: {enabled: true}\ninsert_after:\n  - after: clean\n    step: {id: polish, executor: claude, action: simplify, effort: low}\n');
    await put('app/quick', `${STARTER}steps:\n  implement: {effort: low}\n`);
    await put('app/wrong', 'schema_version: 1\nextends: careful\n');
    const over = 'schema_version: 1\nextends: careful\nsteps:\n  implement:\n    model: settings-model\n    effort: high\n  simplify:\n    enabled: false\n';
    await put('app', over);
    const view = async () => JSON.parse((await fetchRaw(new URL('api/workflows?workspace=app', dashboard.url))).body);
    type Shown = { nodes: Array<Record<string, unknown> & { id: string }>; choices: Record<string, { own: boolean; below: unknown }> };
    const step = (of: Shown, id: string) => of.nodes.find((node) => node.id === id)!;
    const { selection, ticket_workflows: choices } = await view();
    assert.deepEqual([selection.state, selection.template_id, selection.own_file, selection.shared, selection.overlay, selection.planning !== null], ['ok', 'classic', 'workflows/app/careful.yaml', true, true, true]);
    assert.deepEqual([step(selection, 'implement').model, step(selection, 'implement').effort, step(selection, 'simplify').enabled], ['settings-model', 'high', false]);
    assert.deepEqual([step(selection, 'polish').origin, step(selection, 'polish').effort], ['inserted', 'low']);
    const chosen = (at: string): unknown => [selection.choices[at].own, selection.choices[at].below];
    assert.deepEqual([chosen('steps.implement.model'), chosen('steps.implement.effort'), chosen('steps.simplify.enabled'), chosen('steps.polish.effort')], [
      [true, { value: 'own-model', from: 'default', setting: null }], [true, { value: 'medium', from: 'shared', setting: null }],
      [true, { value: true, from: 'default', setting: 'SF_SIMPLIFY' }], [false, { value: 'low', from: 'default', setting: null }],
    ]);
    const { description } = (await loadWorkflow(undefined, configRoot)).workflow;
    assert.ok(description !== undefined);
    assert.deepEqual(choices, [
      ...['careful', 'classic', 'quick'].map((id) => ({ id, description, code: true, default: id === 'careful', problem: null })),
      { id: 'wrong', description: '', code: false, default: false, problem: 'This workflow could not be loaded. Run sf workflow validate for details.' },
    ]);
    // The page Workflows lists the default as the own file that it is, and its download has that file.
    const { workspaces } = JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload;
    assert.deepEqual(workspaces.find(({ workspace }) => workspace === 'app')!.rows!.map(({ id, default: usual, source, exportable }) => [id, usual, source, exportable]), [
      ['careful', true, 'own', true], ['classic', false, 'template', false], ['quick', false, 'own', true], ['wrong', false, 'own', true],
    ]);
    const exported = await fetchRaw(new URL('api/workflow-export?workspace=app&id=careful', dashboard.url));
    assert.deepEqual([exported.status, exported.body], [200, await readFile(join(configRoot, 'workflows', 'app', 'careful.yaml'), 'utf8')]);

    // Each override taken out, and the text without both saved.
    const path = 'api/workspaces/app/workflow-overlay';
    let content = over;
    for (const [at, id, field, value] of [['steps.implement.model', 'implement', 'model', 'own-model'], ['steps.simplify.enabled', 'simplify', 'enabled', true]] as const) {
      const { result } = JSON.parse((await act(dashboard.url, `${path}/validate`, { content, change: { at, value: null } })).body);
      assert.deepEqual([result.valid, step(result.projection, id)[field], result.projection.choices[at].own], [true, value, false], at);
      content = result.content;
    }
    const saved = await act(dashboard.url, path, { content, sha256: createHash('sha256').update(over, 'utf8').digest('hex') });
    assert.equal(saved.status, 200, saved.body);
    const after = (await view()).selection;
    assert.deepEqual(JSON.parse(saved.body).result.projection, after);
    assert.deepEqual([step(after, 'implement').model, step(after, 'implement').effort, step(after, 'simplify').enabled], ['own-model', 'high', true]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard: a workspace that reads the shared settings through its own file stands so on their page and in a draft\'s reach; what that file or the settings over it set, a null too, is the workspace\'s own, and what both leave comes from the shared file', async () => {
  const { configRoot, dashboard } = await editorDashboard('dash-shared-through-own');
  try {
    const put = (name: string, text: string): Promise<void> => writeFile(join(configRoot, 'workflows', `${name}.yaml`), text);
    await mkdir(join(configRoot, 'workflows', 'app'));
    await mkdir(join(configRoot, 'workflows', 'web'));
    const shared = (effort: string): string => `${STARTER}steps:\n  implement: {model: shared-model, effort: ${effort}}\n  fix: {model: shared-model, effort: ${effort}}\n`;
    const careful = 'schema_version: 1\nextends: shared\nsteps:\n  implement: {effort: low}\n  fix: {model: null}\n';
    await put('_shared', shared('medium'));
    await put('app/careful', careful);
    await put('app', 'schema_version: 1\nextends: careful\nsteps:\n  claude_review: {effort: max}\n');
    await put('web/look', 'schema_version: 1\nid: look\nflow: {id: job, kind: sequential, children: [{id: first, action: skill, skills: [tdd]}]}\n');
    await put('web', 'schema_version: 1\nextends: look\n');
    const view = async (name: string) => JSON.parse((await fetchRaw(new URL(`api/workflows?workspace=${name}`, dashboard.url))).body);
    const own = ['steps.implement.effort', 'steps.fix.model', 'steps.claude_review.effort'];
    const reach = (reads: boolean | null, stated: string[]) => [{ workspace: 'app', reads, own: stated }, { workspace: 'bad', reads: false, own: [] }, { workspace: 'web', reads: false, own: [] }];
    assert.deepEqual((await view('_shared')).form.reach, reach(true, own));
    // The page says of each field what the workspace then runs with.
    const { nodes } = (await view('app')).selection;
    const shown = (id: string) => nodes.filter((node: { id: string }) => node.id === id).map((node: { model: string; effort: string }) => [node.model, node.effort])[0];
    assert.deepEqual([shown('implement'), shown('fix')], [['shared-model', 'low'], [null, 'medium']]);
    const preview = async () => JSON.parse((await act(dashboard.url, 'api/workspaces/_shared/workflow-overlay/validate', { content: shared('high') })).body).result;
    const checked = await preview();
    assert.deepEqual([checked.valid, checked.projection.reach], [true, reach(true, own)]);

    // The own file over the template, one that is a complete definition or not there, and one that nobody can read.
    await put('app/careful', careful.replace('shared', 'classic'));
    assert.deepEqual((await view('_shared')).form.reach, reach(false, own));
    await put('app/careful', 'schema_version: 1\nid: careful\n');
    assert.deepEqual((await view('_shared')).form.reach, reach(false, own.slice(2)));
    await rm(join(configRoot, 'workflows', 'app', 'careful.yaml'));
    assert.deepEqual((await view('_shared')).form.reach, reach(false, own.slice(2)));
    await put('app/careful', 'steps: [');
    assert.deepEqual((await preview()).projection.reach, reach(null, own.slice(2)));
  } finally {
    await dashboard.close();
  }
});

test('dashboard: the editor\'s three routes take _shared on both listeners,a change of one value included, with a workspace\'s bodies, answers and codes', async () => {
  const { configRoot, dashboard, remote } = await editorDashboard('dash-editor-shared');
  try {
    const path = 'api/workspaces/_shared/workflow-overlay';
    const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
    const far = { host: 'pc.tail1234.ts.net', headers: { ...LOGIN, origin: REMOTE } };
    let current: string | null = null;
    // A step that the draft lacks is not named.
    await writeFile(join(configRoot, 'workflows', 'web.yaml'), 'schema_version: 1\nextends: shared\nsteps:\n  implement: {effort: max}\n  sentinel_key: {effort: max}\n');
    const reach = [['app', true, []], ['bad', false, []], ['web', true, ['steps.implement.effort']]].map(([workspace, reads, own]) => ({ workspace, reads, own }));
    for (const [base, options, level] of [[dashboard.url, {}, 'low'], [remote, far, 'high']] as const) {
      const read = await fetchRaw(new URL(path, base), options);
      const asRead: OverlayPreview = JSON.parse((await act(base, `${path}/validate`, { content: current ?? STARTER }, options)).body).result;
      assert.equal(asRead.valid, true);
      assert.deepEqual([read.status, JSON.parse(read.body)], [200, { content: current, sha256: current === null ? null : digest(current), ...(current === null ? { starter: STARTER } : {}), check: asRead }]);
      const checked = await act(base, `${path}/validate`, { content: current ?? STARTER, change: { at: 'steps.implement.effort', value: level } }, options);
      const { ok, result } = JSON.parse(checked.body);
      const text = `${STARTER}steps:\n  implement:\n    effort: ${level}\n`;
      assert.deepEqual([checked.status, ok, result.valid, result.content, result.projection.workspace, result.projection.reach], [200, true, true, text, '_shared', reach]);
      const wrong = await act(base, `${path}/validate`, { content: `${STARTER}nope: 1\n` }, options);
      assert.deepEqual([wrong.status, JSON.parse(wrong.body).result], [200, { valid: false, diagnostic: { code: 'overlay_invalid', message: 'Unknown field.', line: 3, column: 1 } }]);
      const refused = await act(base, path, { content: `${STARTER}steps:\n  claude_review: {enabled: false}\n`, sha256: current === null ? null : digest(current) }, options);
      assert.deepEqual([refused.status, JSON.parse(refused.body).error], [400, { code: 'overlay_invalid', message: 'app would not pass its checks: No review is left: the Claude review is off here, and the Codex gate is off too (SF_GATE=off). The last review does not replace them.' }]);
      const saved = await act(base, path, { content: text, sha256: current === null ? null : digest(current) }, options);
      assert.deepEqual([saved.status, JSON.parse(saved.body)], [200, { ok: true, result: { sha256: digest(text), projection: result.projection } }]);
      const stale = await act(base, path, { content: STARTER, sha256: null }, options);
      assert.deepEqual([stale.status, JSON.parse(stale.body).error.code], [409, 'overlay_changed']);
      assert.equal(await readFile(join(configRoot, 'workflows', '_shared.yaml'), 'utf8'), text);
      current = text;
    }
    // The name of no workspace beside it: the refusal of one that is not registered.
    assert.deepEqual(JSON.parse((await act(dashboard.url, 'api/workspaces/_other/workflow-overlay', { content: STARTER, sha256: null })).body).error.code, 'workspace_invalid');
  } finally {
    await dashboard.close();
  }
});

test('dashboard (SF-129): api/jobs and the detail carry the stop\'s canonical row, the actions in order and every availability; the detail its settle_ids', async () => {
  await withDashboard('dash-stops', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const at = '2026-11-01T10:06:00.000Z';
    const entry = (id: string, status: string) => ({
      id, iteration: 1, reviewer: 'claude', severity: 'major' as const, path: 'README.md', problem: 'P.', expected: 'E.', status: status as 'open',
      response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
    });
    await jobs.write({ ...job, state: 'needs_human', updated_at: at, error: { code: 'review_churn', message: 'The fixes keep making findings.' } });
    await jobs.writeLedger('app', 'T-1', [entry('R1', 'open'), entry('R2', 'contested'), entry('R3', 'escalated'), entry('R4', 'fixed')]);
    await jobs.writeReview('app', 'T-1', 1, { reviewer: 'claude', verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [], cost_usd: 0.1, started_at: at, ended_at: at });
    const row = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs.find((candidate: Job) => candidate.ticket === 'T-1');
    assert.deepEqual([row.stop_code, row.stop_kind, row.stop_group], ['review_churn', 'decision', 'ledger']);
    // The board's Accept reads the real review too.
    assert.deepEqual(row.actions, [
      { action: 'accept', label: 'Accept and prepare MR', primary: true, danger: false }, { action: 'say', label: 'Send', primary: false, danger: false },
      { action: 'abort', label: 'Abort…', primary: false, danger: true },
    ]);
    assert.deepEqual([row.availability.accept, row.availability.settle, row.availability.say, row.availability.retry], ['', '', '', 'only after a transient MR preparation failure.']);
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.deepEqual([detail.job.stop_code, detail.job.actions, detail.job.availability], [row.stop_code, row.actions, row.availability]);
    assert.deepEqual(detail.settle_ids, ['R2', 'R3']);
    // Entries to settle make the stop the user's alone (the Board keeps it in Decide).
    assert.deepEqual([row.home_user_only, detail.job.home_user_only], [true, true]);

    // An alias resolves to its row; the failed job has no stop and Restart and Archive, no primary.
    await jobs.write({ ...job, state: 'needs_human', updated_at: at, error: { code: 'mr_rebase_failed', message: 'Git failed.' } });
    const again = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs;
    const stopped = again.find((candidate: Job) => candidate.ticket === 'T-1');
    assert.deepEqual([stopped.stop_code, stopped.stop_kind, stopped.stop_group, stopped.actions.map((shown: { action: string }) => shown.action)], ['mr_failed', 'error', null, ['retry', 'goon', 'abort']]);
    const failed = again.find((candidate: Job) => candidate.ticket === 'T-0');
    assert.deepEqual([failed.stop_code, failed.actions], [null, [
      { action: 'restart', label: 'Restart…', primary: false, danger: false }, { action: 'archive', label: 'Archive', primary: false, danger: false },
    ]]);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).settle_ids, []);
    assert.deepEqual([stopped.home_user_only, failed.home_user_only], [false, false]);
  });
});

test('dashboard (SF-423): home_user_only marks the stops only the user decides: a waiting decision, a question of the workflow, failed tests or e2e, the unmet quality floor, a step that asks for changes, ledger entries to settle; no other stop or state', async () => {
  await withDashboard('dash-home-user-only', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const at = '2026-11-01T10:06:00.000Z';
    const entry = (id: string, status: string) => ({
      id, iteration: 1, reviewer: 'claude', severity: 'major' as const, path: 'README.md', problem: 'P.', expected: 'E.', status: status as 'open',
      response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
    });
    const row = async (): Promise<Record<string, unknown>> => JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs.find((candidate: Job) => candidate.ticket === 'T-1');
    const cases: Array<[string, boolean]> = [
      ['decision_requested', true], ['workflow_question', true], ['workflow_edge_question', true], ['tests_failed', true], ['e2e_failed', true], ['workflow_floor_unmet', true],
      // A review cap with a Fix or Say path, an error and an unknown code follow the ordinary ownership.
      ['gate_rounds', false], ['iteration_limit', false], ['max_turns', false], ['mr_failed', false], ['tests_unavailable', false], ['odd_code', false],
    ];
    const engine = 'workflow';
    for (const [code, userOnly] of cases) {
      await jobs.write({ ...job, state: 'needs_human', updated_at: at, engine, error: { code, message: 'Stopped.' } });
      assert.equal((await row()).home_user_only, userOnly, code);
    }
    // A step that asks for changes: the user's. The same step after a failed session: not.
    for (const [message, userOnly] of [[judgementStop('read', 2, false), true], [judgementStop('read', null, true), true], ['The step read failed. It gave no answer. Run sf retry to run it again.', false]] as const) {
      await jobs.write({ ...job, state: 'needs_human', updated_at: at, engine, error: { code: 'own_step_failed', message } });
      assert.equal((await row()).home_user_only, userOnly, message);
    }
    // Ledger entries to settle on a row the user settles in: the user's; none to settle: not.
    await jobs.write({ ...job, state: 'needs_human', updated_at: at, engine, error: { code: 'review_disputed', message: 'Disputed.' } });
    await jobs.writeLedger('app', 'T-1', [entry('R1', 'open'), entry('R2', 'fixed')]);
    assert.equal((await row()).home_user_only, false);
    await jobs.writeLedger('app', 'T-1', [entry('R1', 'contested')]);
    assert.equal((await row()).home_user_only, true);
    // The same code outside a stop: never.
    await jobs.write({ ...job, state: 'aborted', updated_at: at, engine, error: { code: 'tests_failed', message: 'Stopped.' } });
    assert.equal((await row()).home_user_only, false);
  });
});

test('dashboard (SF-423): the workspaces payload carries auto_land only for the opted-in factory workspace, read from the registry at each call; the tickets payload\'s manual_hold is true only for the user\'s hold, limit_hold apart', async () => {
  const { Setup } = await import('../src/setup.js');
  const { LIMIT_RESET_HOLD_REASON } = await import('../src/queue.js');
  const { ticketsPayload, workspacesPayload } = await import('../src/dashboard-payloads.js');
  await withConfigDir('dash-auto-land-row', async (config) => {
    const state = join(temp, 'dash-auto-land-state');
    await mkdir(state, { recursive: true });
    const setup = new Setup({ configDir: config, jobs: new JobStore(join(state, 'jobs')), exclusive: (work) => work({} as never), handoffDefault: 'off' });
    const flags = async (): Promise<Array<[string, unknown]>> => (await workspacesPayload(setup, state)).workspaces.map((row) => [row.name, 'auto_land' in row ? row.auto_land : 'absent']);
    await saveRegistry({ workspaces: { 'software-factory': { read_checkout: join(temp, 's'), auto_land: true }, app: { read_checkout: join(temp, 'a') } } }, config);
    assert.deepEqual(await flags(), [['app', 'absent'], ['software-factory', true]]);
    await saveRegistry({ workspaces: { 'software-factory': { read_checkout: join(temp, 's') }, app: { read_checkout: join(temp, 'a') } } }, config);
    assert.deepEqual(await flags(), [['app', 'absent'], ['software-factory', 'absent']]);
    await saveRegistry({ workspaces: { 'software-factory': { read_checkout: join(temp, 's'), auto_land: false }, app: { read_checkout: join(temp, 'a') } } }, config);
    assert.deepEqual(await flags(), [['app', 'absent'], ['software-factory', 'absent']]);
  });
  const view = { max_running: 2, running: 0, on_limit: 'resume-then-queue' as const, entries: [], errors: [], next: null };
  const failed = 'auto_land: the update failed: smoke_failed: the smoke test of the updated install failed twice; nothing was rolled back.';
  const cases: Array<[boolean, string | null, boolean]> = [
    [false, null, false], [true, null, true], [true, 'Wait for the release', true], [true, LIMIT_RESET_HOLD_REASON, false],
    [true, failed, false], [true, 'auto_land:software-factory/SF-1 The update failed: smoke_failed', false], [true, 'auto_landing later', true],
  ];
  const limit = { parked: 2, resets_at: '2026-12-01T12:00:00.000Z' };
  for (const [held, reason, manual] of cases) {
    const queue = { view: async () => ({ ...view, held, hold_reason: reason, limit_hold: limit }) } as never;
    const payload = await ticketsPayload(fakeSetup(), undefined, queue);
    assert.deepEqual([payload.queue?.manual_hold, payload.queue?.limit_hold, payload.queue?.hold_reason], [manual, limit, reason], String(reason));
  }
});

test('dashboard: jobs, job detail, report, patch and mr endpoints; bad names are 404', async () => {
  await withDashboard('dash-api', fakeActions(), async (dashboard, { jobs }) => {
    const base = dashboard.url;
    const list = await fetchRaw(new URL('api/jobs', base));
    assert.equal(list.headers['content-type'], 'application/json; charset=utf-8');
    const { jobs: all } = JSON.parse(list.body);
    assert.deepEqual(all.map((job: Job) => [job.ticket, job.state]), [['T-0', 'failed'], ['T-1', 'awaiting_review']]);
    assert.deepEqual(Object.keys(all[1]).sort(), ['actions', 'availability', 'base', 'branch', 'claude_review', 'continues', 'cost_complete', 'cost_usd', 'created_at', 'deleted', 'error', 'files', 'fixes', 'gate', 'gate_fixes', 'gate_tokens', 'handoff_skipped', 'handover', 'home_user_only', 'iteration', 'landing', 'last_review', 'limit', 'merged', 'mr', 'mr_attempts', 'mr_conflict_turn', 'mr_host', 'now', 'paused', 'pending_review_comments', 'planner', 'prepared_commit', 'progress', 'review', 'review_ended_at', 'state', 'stop', 'stop_code', 'stop_group', 'stop_kind', 'task_changed', 'ticket', 'title', 'tool_calls', 'turn_limit', 'undeclared', 'updated_at', 'workspace', 'worktree']);
    // Every part of T-1's cost is known.
    assert.deepEqual([all[1].cost_usd, all[1].cost_complete], [0.5, true]);
    // No last review: none in either row (SF-309-3).
    assert.deepEqual(all.map((job: Record<string, unknown>) => job.last_review), [null, null]);
    assert.deepEqual(all.map((job: Record<string, unknown>) => [job.merged, job.pending_review_comments, job.landing]), [[false, 0, null], [false, 0, null]]);
    assert.deepEqual(all[0].error, { code: 'start_failed', message: 'Git failed.' });
    // The running job's progress (no worktree: no steps; the Claude review ahead), none for the failed one.
    assert.deepEqual({ ...all[1].progress, ready_from: typeof all[1].progress.ready_from, ready_to: typeof all[1].progress.ready_to }, { steps: [], phase: 'claude', fix_round: 0, ready_from: 'string', ready_to: 'string' });
    assert.equal(all[0].progress, null);

    // SF-208: the planner block; awaiting_review does not wait for the user.
    // SF-427: no planner suggestion in the block any more.
    assert.deepEqual(all[1].planner, { owner: 'chatgpt', chat: null, discuss: null });
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.equal(detail.job.branch, 'T-1-demo');
    assert.deepEqual(detail.job.planner, all[1].planner);
    assert.equal(detail.mr, false);
    assert.deepEqual(detail.iterations, [{
      number: 1, started_at: '2026-11-01T10:00:01.000Z', ended_at: '2026-11-01T10:05:00.000Z', cost_usd: 0.5,
      changed_files: 1, patch_truncated: false, denials: 1, files: null, review: null, gate: null, gate_override: null, simplify: null,
    }]);
    assert.deepEqual(detail.history.map((entry: { from: string | null; to: string }) => [entry.from, entry.to]), [[null, 'starting'], ['starting', 'working'], ['working', 'awaiting_review']]);
    assert.equal(detail.history[2].ts, '2026-11-01T10:05:00.000Z');

    const report = await fetchRaw(new URL('api/jobs/app/T-1/iterations/1/report', base));
    assert.deepEqual([report.status, report.headers['content-type'], report.body], [200, 'text/markdown; charset=utf-8', '# Report: T-1, iteration 1\n## Done\nThings.\n']);
    const patch = await fetchRaw(new URL('api/jobs/app/T-1/iterations/1/patch', base));
    assert.equal(patch.headers['content-type'], 'text/x-diff; charset=utf-8');
    assert.match(patch.body, /^\+hello world$/m);

    assert.deepEqual([(await fetchRaw(new URL('api/jobs/app/T-1/mr', base))).status], [404]);
    await jobs.writeMrText('app', 'T-1', 'feat(T-1): Demo\n\n## What\nIt.\n');
    const mr = await fetchRaw(new URL('api/jobs/app/T-1/mr', base));
    assert.deepEqual([mr.status, mr.headers['content-type'], mr.body], [200, 'text/markdown; charset=utf-8', 'feat(T-1): Demo\n\n## What\nIt.\n']);
    assert.equal(JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).mr, true);

    for (const path of [
      'api/jobs/App/T-1', 'api/jobs/app/..', 'api/jobs/app/%2e%2e', 'api/jobs/-app/T-1', 'api/jobs/app/.T-1', 'api/jobs/app/T-9',
      'api/jobs/app', 'api/jobs/app/T-1/', 'api/jobs/app/T-1/iterations/0/report', 'api/jobs/app/T-1/iterations/2/report',
      'api/jobs/app/T-1/iterations/01/report', 'api/jobs/app/T-1/iterations/1/other', 'api/jobs/app/T-1/iterations/1',
      'api/jobs/app/T-1/mr/x', 'api/stream?job=app/T-9', 'api/stream?job=app/../x', 'api/stream?job=APP/T-1', 'api/stream?job=app/T-1&from=-1',
    ]) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
  });
});

test('dashboard: of a quick fix\'s events the detail\'s history has the one that stayed small, with its round; a round whose cost is not known makes the row\'s cost incomplete', async () => {
  await withDashboard('dash-quick-fix', fakeActions(), async (dashboard, { jobs, job }) => {
    const quick = (iteration: number, at: string, fields: Record<string, unknown>): Promise<void> => jobs.appendEvent('app', 'T-1', { ts: `2026-11-01T1${at}:00.000Z`, iteration, type: 'quick_fix', ...fields } as EventRecord);
    await quick(1, '1:00', { action: 'asked', from: 'ready_for_human_review' });
    await quick(2, '1:05', { action: 'quick', files: 1, lines: 3 });
    await quick(2, '2:00', { action: 'asked', from: 'ready_for_human_review' });
    await quick(3, '2:05', { action: 'full', reasons: ['lines: 90 changed'] });
    await jobs.writeIteration('app', 'T-1', {
      report: '# Report: T-1, iteration 2\n## Done\nMore.\n', patch: Buffer.from(''),
      meta: { iteration: 2, started_at: '2026-11-01T11:00:00.000Z', ended_at: '2026-11-01T11:05:00.000Z', denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null },
    });
    await jobs.write({ ...job, iteration: 2, updated_at: '2026-11-01T11:05:00.000Z' });
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body);
    // After the three changes of state.
    assert.deepEqual(detail.history.slice(3), [{ ts: '2026-11-01T11:05:00.000Z', event: 'quick_fix', iteration: 2 }]);
    const row = JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body).jobs.find((candidate: Job) => candidate.ticket === 'T-1');
    assert.deepEqual([row.cost_usd, row.cost_complete], [0.5, false]);
  });
});

test('dashboard: GET api/tickets and the tickets event carry planner_waiting_since of a plan session; null for a session on a job\'s result, none or an unreadable one, and after the answer', async () => {
  const store = await fixture('dash-planner-waiting');
  const session = (ticket: string, extra: Partial<PlannerSession>): PlannerSession => ({ workspace: 'app', ticket, name: `Planner app ${ticket}`, id: 'id-1', pid: 4242, started_at: '2026-12-13T09:00:00.000Z', ...extra });
  const since = '2026-12-13T10:00:00.000Z';
  const sessions = new Map<string, PlannerSession>([['T-1', session('T-1', { waiting_since: since })], ['T-2', session('T-2', { waiting_since: since, result_of: 1 })], ['T-3', session('T-3', {})]]);
  const planner: DashboardPlanner = {
    start: async () => { throw new Error('not started here'); },
    session: async (_workspace, ticket) => {
      if (ticket === 'T-5') {
        throw new Error('unreadable');
      }
      return sessions.get(ticket);
    },
    stop: async () => undefined,
  };
  const rows = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5'].map((ticket) => ticketRow('app', ticket));
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), fakeSetup([workspaceRow('app')], rows), { planner });
  try {
    const waits = (payload: { tickets: Array<{ ticket: string; planner_waiting_since: string | null }> }): Array<[string, string | null]> =>
      payload.tickets.map((row) => [row.ticket, row.planner_waiting_since]);
    const expected: Array<[string, string | null]> = [['T-1', since], ['T-2', null], ['T-3', null], ['T-4', null], ['T-5', null]];
    assert.deepEqual(waits(JSON.parse((await fetchRaw(new URL('api/tickets', dashboard.url))).body)), expected);
    const stream = await openStream(new URL('api/stream', dashboard.url));
    try {
      assert.deepEqual(waits(await stream.next('tickets')), expected, 'on connect');
      // The user answered (the hook cleared the record) and sf serve was told (onPlannerChanged).
      sessions.set('T-1', session('T-1', {}));
      dashboard.refreshSetup(['app', 'T-1']);
      assert.deepEqual(waits(await stream.next('tickets')), [['T-1', null], ...expected.slice(1)]);
    } finally {
      stream.close();
    }
    assert.equal(JSON.parse((await fetchRaw(new URL('api/tickets', dashboard.url))).body).tickets[0].planner_waiting_since, null);
  } finally {
    await dashboard.close();
  }
});

test('dashboard: a job row\'s merged (the MR state or merged_on_target of a pushed job), pending_review_comments and landing (the owning record of the run and revision); Discuss the result offered and started on an unmerged pushed job, refused (job_merged) on a merged one', async () => {
  const store = await fixture('dash-pushed-row');
  const { jobs, job } = store;
  const calls: Array<{ iteration: number } | undefined> = [];
  const planner: DashboardPlanner = {
    async start(workspace, ticket, result) {
      calls.push(result);
      return { started: true, session: { workspace, ticket, name: `Planner ${workspace} ${ticket}`, id: 'id-1', pid: 4242, started_at: '2026-11-16T12:03:00.000Z', result_of: result?.iteration } };
    },
    session: async () => undefined,
    stop: async () => undefined,
  };
  const dashboard = await startDashboard(0, store.state, jobs, fakeActions(), fakeSetup([workspaceRow('app')], []), { planner });
  try {
    const base = dashboard.url;
    const rowOf = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs.find((row: Job) => row.ticket === 'T-1');
    const sha = 'a'.repeat(40);
    const mr = { host: 'github' as const, number: 7, url: 'https://github.com/o/r/pull/7', state: 'open' as const };
    // A pushed job whose MR is open: not merged; the planner discusses it; its unsent, undismissed comments counted.
    await jobs.write({ ...job, state: 'pushed', prepared_commit: sha, mr });
    await jobs.writeLastReview('app', 'T-1', 1, {
      reviewer: 'last_review', summary: 'Two.', dropped: 0, skill: { path: '/s', sha256: 'b'.repeat(64), files: 1 }, cost_usd: null, model: null, started_at: job.created_at, ended_at: job.updated_at,
      comments: [{ id: 'C1', path: 'a.ts', line: 1, text: 'One.', kind: 'change' }, { id: 'C2', path: 'a.ts', line: 2, text: 'Two.', kind: 'question' }],
    });
    await writeFile(join(jobs.iterationDir('app', 'T-1', 1), 'last-review-choices.json'), JSON.stringify({ sent: [], dismissed: [{ id: 'C2', at: job.updated_at }] }));
    let row = await rowOf();
    assert.deepEqual([row.merged, row.pending_review_comments, row.landing], [false, 1, null]);
    assert.notEqual(row.planner.discuss, null);
    assert.equal((await act(base, 'api/tickets/app/T-1/planner/discuss', {})).status, 200);
    assert.deepEqual(calls, [{ iteration: 1 }]);

    // landing: only an owning record whose key is the job's workspace, ticket, created_at, iteration and prepared commit.
    const key = { workspace: 'app', ticket: 'T-1', created_at: job.created_at, iteration: 1, sha };
    const record = (status: LandingStatus, change: Partial<typeof key> = {}): LandingRecord => ({
      key: { ...key, ...change }, status, ready_at: job.updated_at, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null,
      request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
    });
    const landingDir = join(store.state, 'auto-land');
    for (const stale of [record('pending', { created_at: '2026-10-01T10:00:00.000Z' }), record('pending', { iteration: 2 }), record('pending', { sha: 'c'.repeat(40) }), record('finished')]) {
      await writeLanding(store.state, landingId(stale.key), stale);
      assert.equal((await rowOf()).landing, null, JSON.stringify([stale.key, stale.status]));
      await rm(landingDir, { recursive: true });
    }
    const owning = record('updating');
    await writeLanding(store.state, landingId(owning.key), owning);
    assert.equal((await rowOf()).landing, 'updating');
    await rm(landingDir, { recursive: true });

    // merged_on_target in the log: merged, no discussion.
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T11:00:00.000Z', iteration: 1, type: 'merged_on_target', commit: sha, target: 'main' } as EventRecord);
    row = await rowOf();
    assert.deepEqual([row.merged, row.planner.discuss], [true, null]);
    const refused = await act(base, 'api/tickets/app/T-1/planner/discuss', {});
    assert.deepEqual([refused.status, JSON.parse(refused.body).error.code], [409, 'job_merged']);
    assert.deepEqual(calls, [{ iteration: 1 }]);

    // The MR answered merged: merged too, on another log; a merged MR on a job that is not pushed is not.
    await jobs.write({ ...job, ticket: 'T-2', branch: 'T-2-x', state: 'pushed', prepared_commit: sha, mr: { ...mr, state: 'merged' } });
    await jobs.write({ ...job, ticket: 'T-3', branch: 'T-3-x', state: 'ready_for_human_review', prepared_commit: sha, mr: { ...mr, state: 'merged' } });
    const rows = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs;
    assert.deepEqual(rows.filter((one: Job) => one.ticket !== 'T-0').map((one: Record<string, any>) => [one.ticket, one.merged]), [['T-1', true], ['T-2', true], ['T-3', false]]);
    const merged = await act(base, 'api/tickets/app/T-2/planner/discuss', {});
    assert.deepEqual([merged.status, JSON.parse(merged.body).error.code], [409, 'job_merged']);
    assert.deepEqual(calls, [{ iteration: 1 }]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard: the authenticated job detail carries ready_to_test: none while the job works; awaiting at ready; handed_over with package_unavailable for an absent, invalid or stale package (time, commit, run) and while Ask for changes runs; the package\'s gaps and evidence once it matches', async () => {
  await withDashboard('dash-ready', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const readyOf = async (): Promise<Record<string, unknown> | undefined> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).ready_to_test;
    assert.equal(await readyOf(), undefined);
    const commit = 'b'.repeat(40);
    const at = '2026-11-01T11:00:00.000Z';
    const dir = jobs.dir('app', 'T-1');
    await writeFile(join(dir, ACCEPTANCE_FILE), JSON.stringify({
      schema_version: 1, workspace: 'app', ticket: 'T-1', run: job.created_at, created_at: job.created_at, sha256: 'c'.repeat(64), approved_at: at, receipt: { ts: at, by: 'you', sha256: 'c'.repeat(64) }, criteria: ['It works.'], gap: null,
    }), { mode: 0o600 });
    await jobs.write({ ...job, state: 'ready_for_human_review', prepared_commit: commit });
    assert.deepEqual(await readyOf(), { status: 'awaiting', run: job.created_at, reason: null, tree: null, criteria: ['It works.'], gaps: [], evidence: [] });
    // Not served without the token.
    const bare = await fetchRaw(new URL('/api/jobs/app/T-1', base));
    assert.deepEqual([bare.status, bare.body], [404, '']);

    const handover = { branch: 'T-1-demo', saved: commit, base: 'd'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at, checked_at: null, step: null };
    await jobs.write({ ...job, state: 'handed_over', prepared_commit: commit, handover });
    const unavailable = { status: 'handed_over', run: job.created_at, reason: null, tree: null, criteria: ['It works.'], gaps: [{ code: 'package_unavailable', step: null }], evidence: [] };
    assert.deepEqual(await readyOf(), unavailable);
    const pkg = {
      schema_version: 1, workspace: 'app', ticket: 'T-1', run: job.created_at, created_at: at, iteration: 1, handover_at: at, commit, tree: 'e'.repeat(40), e2e_required: false, evidence: [],
      gaps: [{ code: 'command_unavailable', step: 'tests' }],
    };
    await writeFile(join(dir, READY_FILE), '{"schema_version": 1');
    assert.deepEqual(await readyOf(), unavailable);
    for (const stale of [{ handover_at: '2026-11-01T11:00:00.001Z' }, { commit: 'f'.repeat(40) }, { run: '2026-11-01T10:00:00.001Z' }]) {
      await writeFile(join(dir, READY_FILE), JSON.stringify({ ...pkg, ...stale }));
      assert.deepEqual(await readyOf(), unavailable, JSON.stringify(stale));
    }
    await writeFile(join(dir, READY_FILE), JSON.stringify(pkg));
    assert.deepEqual(await readyOf(), { ...unavailable, tree: 'e'.repeat(40), gaps: [{ code: 'command_unavailable', step: 'tests' }] });
    await jobs.write({ ...job, state: 'handed_over', prepared_commit: commit, handover: { ...handover, step: 'asking', snapshot: commit } });
    assert.deepEqual(await readyOf(), unavailable);
  });
});

test('dashboard (SF-140): every GET route of the table answers with its status, type and body; any other path is an empty 404', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')]);
  setup.texts.set('app/T-5', '---\nticket: T-5\ntitle: Five\nbase: main\n---\n\n# T-5: Five\n');
  setup.texts.set('app/archive/T-4', '# T-4\n');
  setup.images.set('app/T-5/1.png', { type: 'image/png', data: Buffer.from('png bytes') });
  const record = { id: 'd1', workspaces: [] };
  const digests = { list: async () => ({ running: false, digests: [] }), read: async (id: string) => (id === 'd1' ? record : undefined) } as unknown as DashboardDigests;
  const actions = fakeActions();
  actions.mrView = { text: 'feat(T-1): Demo' } as unknown as typeof actions.mrView;
  await withDashboard('dash-get-table', actions, async (dashboard, { jobs }) => {
    const base = dashboard.url;
    await jobs.writeMrText('app', 'T-1', 'feat(T-1): Demo\n');
    const JSON_TYPE = 'application/json; charset=utf-8';
    const MD = 'text/markdown; charset=utf-8';
    const answers: Array<[string, string, (body: string) => void]> = [
      ['', 'text/html; charset=utf-8', (body) => assert.match(body, /<html/i)],
      ['core.js', 'text/javascript; charset=utf-8', (body) => assert.ok(body.length > 0)],
      ['app.css', 'text/css; charset=utf-8', (body) => assert.ok(body.length > 0)],
      ['favicon.svg', 'image/svg+xml; charset=utf-8', (body) => assert.match(body, /<svg/)],
      ['api/jobs', JSON_TYPE, (body) => assert.deepEqual([JSON.parse(body).jobs.length, JSON.parse(body).remote], [2, false])],
      ['api/workspaces', JSON_TYPE, (body) => assert.equal(JSON.parse(body).workspaces[0].name, 'app')],
      ['api/tickets', JSON_TYPE, (body) => assert.deepEqual(JSON.parse(body).tickets.map((row: { ticket: string }) => row.ticket), ['T-5'])],
      ['api/stats?days=7', JSON_TYPE, (body) => assert.equal(typeof JSON.parse(body), 'object')],
      ['api/stats?weeks=6', JSON_TYPE, (body) => assert.equal(JSON.parse(body).weeks, 6)],
      ['api/goals', JSON_TYPE, (body) => assert.deepEqual(JSON.parse(body).weeks, [])],
      ['api/digests', JSON_TYPE, (body) => assert.deepEqual(JSON.parse(body), { running: false, digests: [] })],
      ['api/digests/d1', JSON_TYPE, (body) => assert.deepEqual(JSON.parse(body), record)],
      ['api/tickets/app/T-5/page', JSON_TYPE, (body) => assert.equal(JSON.parse(body).ticket.ticket, 'T-5')],
      ['api/tickets/app/T-5/task', MD, (body) => assert.match(body, /^---\nticket: T-5/)],
      ['api/tickets/app/T-4/task?archived=1', MD, (body) => assert.equal(body, '# T-4\n')],
      ['api/tickets/app/T-5/attachments/1.png', 'image/png', (body) => assert.equal(body, 'png bytes')],
      ['api/jobs/app/T-1', JSON_TYPE, (body) => assert.equal(JSON.parse(body).job.ticket, 'T-1')],
      ['api/jobs/app/T-1/stream?from=0', JSON_TYPE, (body) => assert.equal(JSON.parse(body).end, true)],
      ['api/jobs/app/T-1/mr', MD, (body) => assert.equal(body, 'feat(T-1): Demo\n')],
      ['api/jobs/app/T-1/mr-view', JSON_TYPE, (body) => assert.deepEqual(JSON.parse(body), { text: 'feat(T-1): Demo' })],
      ['api/jobs/app/T-1/changes', JSON_TYPE, (body) => assert.equal(typeof JSON.parse(body), 'object')],
      ['api/jobs/app/T-1/iterations/1/report', MD, (body) => assert.equal(body, '# Report: T-1, iteration 1\n## Done\nThings.\n')],
      ['api/jobs/app/T-1/iterations/1/patch', 'text/x-diff; charset=utf-8', (body) => assert.match(body, /^\+hello world$/m)],
    ];
    for (const [path, type, check] of answers) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.headers['content-type']], [200, type], path);
      check(reply.body);
    }
    const stream = await openStream(new URL('api/stream', base));
    assert.deepEqual([stream.status, stream.headers['content-type']], [200, 'text/event-stream; charset=utf-8']);
    stream.close();
    for (const path of [
      'nope', 'core.js/x', 'api', 'api/', 'api/nope', 'api/jobs/', 'api/stats', 'api/stats/x?days=7', 'api/digests/d2', 'api/digests/d1/x', 'api/digests?x=1',
      'api/tickets/app/T-5', 'api/tickets/app/T-5/other', 'api/tickets/app/T-5/page/x', 'api/tickets/app/T-5/attachments/2.png',
      'api/jobs/app/T-1/mr-view?x=1', 'api/jobs/app/T-1/file', 'api/jobs/app/T-1/iterations/1', 'api/jobs/app/T-1/iterations/2/patch', 'api/jobs/app/T-9/mr', 'api/jobs/app/T-1/other',
    ]) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
  }, setup, { digests });
});

test('dashboard (SF-106): the job\'s detail has the explanation only for its current stop; refreshJob sends the job\'s detail to the pages that show it', async () => {
  await withDashboard('dash-explain', fakeActions(), async (dashboard, { jobs, job }) => {
    const detailOf = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body);
    assert.equal((await detailOf()).explanation, null);
    const stopped: Job = { ...job, state: 'needs_human', updated_at: '2026-11-01T10:06:00.000Z', error: { code: 'escalated', message: 'The Implementer escalated R1.' } };
    await jobs.write(stopped);
    const record = {
      stop: { at: stopped.updated_at, code: 'escalated' }, model: 'sonnet', language: 'English', started_at: stopped.updated_at, ended_at: '2026-11-01T10:06:30.000Z', cost_usd: 0.01,
      output: { headline: 'Keep it or go back?', explanation: 'Plain words.', choices: [{ choice: 'Keep it', effect: 'It stays.', recommended: true }], recommendation: 'Keep it.' }, error: null,
    };
    await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify(record));
    assert.deepEqual((await detailOf()).explanation, record);
    // Another stop of the job (a newer updated_at, another code), or no stop: null.
    for (const other of [{ ...stopped, updated_at: '2026-11-01T10:07:00.000Z' }, { ...stopped, error: { code: 'review_churn', message: 'x' } }, { ...stopped, state: 'working' as const }]) {
      await jobs.write(other);
      assert.equal((await detailOf()).explanation, null, JSON.stringify(other.error));
    }
    // An unreadable file: null.
    await jobs.write(stopped);
    await writeFile(explanationPath(jobs, 'app', 'T-1'), 'not json');
    assert.equal((await detailOf()).explanation, null);

    // refreshJob: the open page of the job gets its detail again, with the explanation.
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    try {
      await stream.next('job');
      await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify(record));
      dashboard.refreshJob('app', 'T-1');
      assert.equal((await stream.next('jobs')).jobs.length, 2);
      assert.deepEqual((await stream.next('job')).explanation, record);
    } finally {
      stream.close();
    }
  });
});

// SF-424: the job page's progress strip reads the detail's steps_facts.
const STRIP_TEMPLATE = {
  schema_version: 1, id: 'strip', limits: { iterations: null, cost_usd: null, codex_tokens: null },
  bindings: {
    executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, command: { kind: 'command', handler: 'command' } },
    actions: {
      claude_review: { executor: 'claude', handler: 'claude_review' }, codex_gate: { executor: 'codex', handler: 'codex_gate' },
      tests: { executor: 'command', handler: 'tests' }, mr_text: { executor: 'claude', handler: 'mr_text' },
    },
    commands: { tests: { setting: 'test_command' } },
  },
  flow: {
    id: 'root', kind: 'sequential', children: [
      { id: 'review', executor: 'claude', action: 'claude_review' }, { id: 'gate', executor: 'codex', action: 'codex_gate', optional: true, enabled: false },
      { id: 'tests', executor: 'command', action: 'tests', command: 'tests', lock: null, ports: [] }, { id: 'mr', executor: 'claude', action: 'mr_text' },
    ],
  },
};

test('dashboard: the detail\'s steps_facts on GET and on the stream: the gate level, the steps enabled and running, the checks, the MR text prompt and the landing of this revision; unreadable data is logged and the detail still answers', async () => {
  const logged: string[] = [];
  const spy = mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  try {
    await withConfigDir('dash-strip-config', async (config) => {
      await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', test_command: 'npm test' } } }, config);
      await withDashboard('dash-strip', fakeActions(), async (dashboard, { jobs, job, state }) => {
        const facts = async (): Promise<Record<string, any>> => {
          const reply = await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url));
          assert.equal(reply.status, 200);
          return JSON.parse(reply.body).steps_facts;
        };
        const at = (minute: number): string => `2026-11-01T11:${String(minute).padStart(2, '0')}:00.000Z`;
        const event = (minute: number, record: Record<string, unknown>): Promise<void> => jobs.appendEvent('app', 'T-1', { ts: at(minute), iteration: 1, ...record } as EventRecord);
        // The frozen snapshot's steps (the gate's disabled, no e2e step) and the checkpoint's active
        // attempt; an unreadable snapshot or checkpoint is logged and leaves them empty.
        const flow: Job = { ...job, engine: 'workflow' };
        await jobs.write(flow);
        const dir = jobs.dir('app', 'T-1');
        await writeFile(join(dir, SNAPSHOT_FILE), '{"digest": ');
        let now = await facts();
        assert.deepEqual([now.enabled, now.active], [{ claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null }, []]);
        assert.ok(logged.some((line) => line.includes('the workflow snapshot')), logged.join('\n'));
        const freeze = async (template: string): Promise<void> => {
          const workflow = buildWorkflow('strip', template).workflow;
          const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: workflow.id, workflow, required_check_ids: ['tests'], floor_gaps: [], command_fingerprints: { tests: createHash('sha256').update('npm test').digest('hex') } };
          await rm(join(dir, SNAPSHOT_FILE));
          await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
        };
        await freeze(JSON.stringify(STRIP_TEMPLATE));
        now = await facts();
        assert.deepEqual([now.enabled, now.active], [{ claude_review: true, codex_gate: false, tests: true, e2e: false, mr_text: true }, []]);
        await writeFile(join(dir, CHECKPOINT_FILE), 'not json');
        now = await facts();
        // Which step runs is not known: every step is unknown, none running.
        assert.deepEqual([now.enabled, now.active], [{ claude_review: null, codex_gate: null, tests: null, e2e: null, mr_text: null }, []]);
        assert.ok(logged.some((line) => line.includes('the workflow checkpoint')), logged.join('\n'));
        // As the job's runner (it holds runner.pid): the cursor's attempt begun on the step.
        const begin = async (stepId: string, minute: number): Promise<void> => {
          await rm(join(dir, CHECKPOINT_FILE));
          const store = new WorkflowCheckpointStore(dir, flow, { freeText: (text: string) => text });
          const position = { stepId, attempt: null, iterations: 0, edgeUses: {} };
          const taken = await tryLock(lockPath(dir));
          assert.ok('held' in taken);
          try {
            await store.initialize(position, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
            await store.beginAttempt(position, at(minute), []);
          } finally {
            await taken.held.release();
          }
        };

        // Awaiting the Claude review, with the gate's step on and no e2e step.
        await freeze(JSON.stringify(STRIP_TEMPLATE).replace('"enabled":false', '"enabled":true'));
        await begin('review', 0);
        assert.deepEqual(await facts(), {
          gate_level: null, enabled: { claude_review: true, codex_gate: true, tests: true, e2e: false, mr_text: true }, active: ['claude_review'],
          checks: { tests: null, e2e: null }, mr_prompt: false, landing: { ownership: 'free', outcome: null },
        });
        // The gate level of the current iteration; an unreadable one is null and logged.
        await jobs.writeGateLevel('app', 'T-1', 1, { level: 'none', reasons: ['A small change.'], ran: false, files: 1, lines: 2, at: at(0) });
        assert.equal((await facts()).gate_level, 'none');
        await writeFile(join(jobs.iterationDir('app', 'T-1', 1), 'gate-level.json'), 'not json');
        // Unreadable: the level is null and whether the gate runs is not known (null), the others kept.
        let unread = await facts();
        assert.deepEqual([unread.gate_level, unread.enabled], [null, { claude_review: true, codex_gate: null, tests: true, e2e: false, mr_text: true }]);
        assert.ok(logged.some((line) => line.includes('app/T-1: the job page cannot read the gate level')), logged.join('\n'));
        await rm(join(jobs.iterationDir('app', 'T-1', 1), 'gate-level.json'));
        // A workspace without a test command: the tests stay required (docs/adr/0006's quality floor).
        await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app' } } }, config);
        unread = await facts();
        assert.deepEqual([unread.enabled.tests, unread.enabled.e2e], [true, false]);
        await saveRegistry({ workspaces: { app: { read_checkout: '/srv/app', test_command: 'npm test' } } }, config);

        // MR preparation: a started run is running only while it has no end; the MR text prompt
        // counts since the latest change to preparing_mr.
        const sha = 'a'.repeat(40);
        const preparing: Job = { ...flow, state: 'preparing_mr', prepared_commit: sha };
        await jobs.write(preparing);
        await event(1, { state: { from: 'awaiting_review', to: 'preparing_mr' } });
        await event(2, { type: 'tests_started', run: 'r1', command: 'npm test' });
        await event(3, { type: 'e2e_started', run: 'e1', command: 'npm run e2e', ports: [] });
        await begin('tests', 2);
        now = await facts();
        assert.deepEqual([now.checks, now.active, now.mr_prompt], [{ tests: 'running', e2e: 'running' }, ['tests'], false]);
        const run = { command: 'npm test', started_at: at(2), ended_at: at(4), duration_ms: 1000, exit_code: 0, timed_out: false, output: '', output_truncated: false };
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'passed' });
        await event(4, { type: 'tests', run: 'r1', command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, duration_ms: 1000, tail: '' });
        await event(5, { prompt: 'MR preparation for T-1 on branch T-1-demo. The user approved the reviewed change.', by: 'factory' });
        await begin('mr', 5);
        now = await facts();
        assert.deepEqual([now.checks, now.active, now.mr_prompt], [{ tests: 'passed', e2e: 'running' }, ['mr_text'], true]);
        // Out of MR preparation an open start is not running; an Accept counts only over a proved failure.
        await jobs.write({ ...preparing, state: 'ready_for_human_review' });
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'accepted_failing', exit_code: 1, accepted_at: at(6), accepted_from: 'failed' }, 'e2e');
        assert.deepEqual((await facts()).checks, { tests: 'passed', e2e: 'accepted_failing' });
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'accepted_failing', exit_code: null, reason: 'not found', accepted_at: at(6), accepted_from: 'unavailable' }, 'e2e');
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'failed', exit_code: 1 });
        assert.deepEqual((await facts()).checks, { tests: 'failed', e2e: 'unavailable' });
        // An Accept whose record does not prove the failed run it accepted earns no credit: one without
        // accepted_from (older records, even with a failing exit code), one over a failure without accepted_at.
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'accepted_failing', exit_code: 1, accepted_at: at(6) });
        await jobs.writeTests('app', 'T-1', 1, { ...run, outcome: 'accepted_failing', exit_code: 1, accepted_from: 'failed' }, 'e2e');
        assert.deepEqual((await facts()).checks, { tests: 'unavailable', e2e: 'unavailable' });
        // A new change to preparing_mr starts the MR text prompt over.
        await jobs.write(preparing);
        await event(7, { state: { from: 'needs_human', to: 'preparing_mr' } });
        assert.equal((await facts()).mr_prompt, false);

        // The landing of this very revision: a record of another created_at, iteration or commit, or a
        // finished one, leaves it free; its owning record owns it; an unreadable record leaves it unresolved, logged.
        const key = { workspace: 'app', ticket: 'T-1', created_at: job.created_at, iteration: 1, sha };
        const record = (status: LandingStatus, change: Partial<typeof key> = {}): LandingRecord => ({
          key: { ...key, ...change }, status, ready_at: job.updated_at, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null,
          request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
        });
        const landingDir = join(state, 'auto-land');
        for (const stale of [record('pending', { created_at: '2026-10-01T10:00:00.000Z' }), record('pending', { iteration: 2 }), record('pending', { sha: 'c'.repeat(40) }), record('finished')]) {
          await writeLanding(state, landingId(stale.key), stale);
          assert.deepEqual((await facts()).landing, { ownership: 'free', outcome: null }, JSON.stringify([stale.key, stale.status]));
          await rm(landingDir, { recursive: true });
        }
        const id = landingId(key);
        await writeLanding(state, id, record('updating'));
        assert.deepEqual((await facts()).landing, { ownership: 'owned', outcome: null });
        await writeFile(join(landingDir, `${'f'.repeat(64)}.json`), '{"broken":');
        assert.deepEqual((await facts()).landing, { ownership: 'unresolved', outcome: null });
        assert.ok(logged.some((line) => line.includes('whether the automatic landing owns it')), logged.join('\n'));
        await rm(landingDir, { recursive: true });
        // The outcome: the latest held, refused or updated event of this landing's id, a refusal without a record too.
        await event(8, { type: 'auto_land', action: 'refused', landing_id: id, detail: 'tests_unproved: no pass.' });
        await event(9, { type: 'auto_land', action: 'retry', landing_id: id, detail: 'once more' });
        await event(10, { type: 'auto_land', action: 'held', landing_id: landingId({ ...key, iteration: 2 }), detail: 'another revision' });
        assert.deepEqual((await facts()).landing, { ownership: 'free', outcome: 'refused' });
        await event(11, { type: 'auto_land', action: 'held', landing_id: id, detail: 'smoke_failed' });
        assert.deepEqual((await facts()).landing, { ownership: 'free', outcome: 'held' });

        // The stream: a started run sends the detail again.
        const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
        try {
          await stream.next('job');
          await event(12, { type: 'tests_started', run: 'r2', command: 'npm test' });
          assert.equal((await stream.next('job', (detail) => detail.steps_facts.checks.tests === 'running')).steps_facts.checks.tests, 'running');
          await event(13, { type: 'gate_level', level: 'full', ran: true, reasons: ['Big.'] });
          await stream.next('job');
          await event(14, { type: 'auto_land', action: 'updated', landing_id: id, detail: 'Updated.' });
          assert.equal((await stream.next('job', (detail) => detail.steps_facts.landing.outcome === 'updated')).steps_facts.landing.outcome, 'updated');
        } finally {
          stream.close();
        }
      });
    });
  } finally {
    spy.mock.restore();
  }
});

test('dashboard: a run\'s event in MR preparation reaches the board within two seconds with job.json unchanged, by fs.watch or the interval alone; split lines wait, unrelated lines do not count', async () => {
  await withDashboard('dash-preparation-follow', fakeActions(), async (dashboard, { jobs, job, state }) => {
    const preparing: Job = { ...job, state: 'preparing_mr' };
    await jobs.write(preparing);
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:06:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } });
    const jobFile = join(state, 'jobs', 'app', 'T-1', 'job.json');
    const bytes = await readFile(jobFile);
    const log = jobs.eventsPath('app', 'T-1');
    const line = (record: Record<string, unknown>): string => `${JSON.stringify({ ts: new Date().toISOString(), iteration: 1, ...record })}\n`;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    for (const watch of [true, false]) {
      const calls: string[] = [];
      // With fs.watch the interval alone would be too slow; without it, the interval delivers.
      const followed = followJobs(jobs, () => undefined, watch ? 60_000 : 300, {
        watch, onPreparationEvent: (workspace, ticket) => {
          calls.push(`${workspace}/${ticket}`);
          dashboard.refreshJobs();
        },
      });
      try {
        // The first look baselines the log at its size: what it held already says nothing.
        await pause(watch ? 300 : 700);
        assert.deepEqual(calls, []);
        const stream = await openStream(new URL('api/stream', dashboard.url));
        assert.equal((await stream.next('jobs')).jobs.find((row: Record<string, any>) => row.ticket === 'T-1').now.who, 'MR writer');
        const before = stream.events.filter((event) => event.event === 'jobs').length;
        // Unrelated lines, another iteration's run and half a line: no call, no jobs event.
        await appendFile(log, line({ message: { type: 'assistant', message: { content: [{ type: 'text', text: 'Writing.' }] } } }));
        await appendFile(log, line({ iteration: 0, type: 'e2e_started', run: 'old', command: 'e2e', ports: [] }));
        const waiting = line({ type: 'e2e_waiting', run: `w-${String(watch)}`, holder: 'web/SF-438 iteration 2 (pid 1) since now' });
        await appendFile(log, waiting.slice(0, 20));
        await pause(watch ? 400 : 800);
        assert.deepEqual(calls, []);
        assert.equal(stream.events.filter((event) => event.event === 'jobs').length, before);
        // The rest of the line: one call, and the board names the wait within two seconds.
        const sent = Date.now();
        await appendFile(log, waiting.slice(20));
        const jobsEvent = await stream.next('jobs', (data) => data.jobs.find((row: Record<string, any>) => row.ticket === 'T-1').now.what === 'waiting for SF-438\'s end-to-end run');
        assert.ok(Date.now() - sent < 2000, `${Date.now() - sent} ms`);
        assert.equal(jobsEvent.jobs.find((row: Record<string, any>) => row.ticket === 'T-1').preparation_label, 'Waiting for SF-438\'s end-to-end run');
        assert.deepEqual(calls, ['app/T-1']);
        // Several lines read by one look: one call.
        await appendFile(log, [
          line({ type: 'e2e_started', run: `w-${String(watch)}`, command: 'e2e', ports: [], timeout_ms: 60_000 }),
          line({ type: 'e2e_progress', run: `w-${String(watch)}`, n: 1, m: 4, spec: 'a.cy.ts' }),
        ].join(''));
        const progress = await stream.next('jobs', (data) => data.jobs.find((row: Record<string, any>) => row.ticket === 'T-1').cypress_progress === 'Cypress: 1 of 4 specs');
        assert.equal(progress.jobs.find((row: Record<string, any>) => row.ticket === 'T-1').now.what, 'running the end-to-end tests');
        await pause(watch ? 300 : 700);
        assert.deepEqual(calls, ['app/T-1', 'app/T-1']);
        await appendFile(log, line({ type: 'e2e', run: `w-${String(watch)}`, outcome: 'passed' }));
        await stream.next('jobs', (data) => data.jobs.find((row: Record<string, any>) => row.ticket === 'T-1').now.who === 'MR writer');
        stream.close();
        assert.deepEqual(await readFile(jobFile), bytes);
      } finally {
        followed.close();
      }
    }

    // A log replaced while followed is read again from its start; its cut line waits for its end. A
    // job that left MR preparation is not read, and starts afresh when it comes back.
    const calls: string[] = [];
    const followed = followJobs(jobs, () => undefined, 200, { watch: false, onPreparationEvent: (workspace, ticket) => calls.push(`${workspace}/${ticket}`) });
    try {
      await pause(500);
      const text = await readFile(log, 'utf8');
      await writeFile(`${log}.new`, `${text}${line({ type: 'tests_waiting', run: 't1', holder: 'x' })}${line({ type: 'tests_started', run: 't1', command: 't' }).slice(0, 10)}`);
      await fs.promises.rename(`${log}.new`, log);
      await pause(600);
      assert.deepEqual(calls, ['app/T-1']);
      await jobs.write({ ...preparing, state: 'needs_human' });
      await pause(500);
      await appendFile(log, line({ type: 'tests', run: 't1', outcome: 'passed' }));
      await pause(500);
      await jobs.write(preparing);
      await pause(500);
      assert.deepEqual(calls, ['app/T-1']);
      await appendFile(log, line({ type: 'tests_reused', run: 't2', command: 't', tree: 'a', reused: {} }));
      await pause(600);
      assert.deepEqual(calls, ['app/T-1', 'app/T-1']);
    } finally {
      followed.close();
    }
  });
});

test('dashboard: a followed job\'s detail comes again at a run\'s wait, its Cypress progress and its end, with the label and the strip\'s progress', async () => {
  await withDashboard('dash-preparation-detail', fakeActions(), async (dashboard, { jobs, job }) => {
    await jobs.write({ ...job, state: 'preparing_mr' });
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:06:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } });
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal((await stream.next('job')).job.preparation_label, 'Writing the MR text');
    const add = (record: Record<string, unknown>): Promise<void> => jobs.appendEvent('app', 'T-1', { ts: new Date().toISOString(), iteration: 1, ...record } as never);
    await add({ type: 'e2e_waiting', run: 'e1', holder: 'flock (pid 2)' });
    assert.equal((await stream.next('job')).job.preparation_label, 'Waiting for another end-to-end run');
    await add({ type: 'e2e_started', run: 'e1', command: 'e2e', ports: [], timeout_ms: 90_000 });
    assert.equal((await stream.next('job')).job.preparation_label, 'Running the end-to-end tests');
    await add({ type: 'e2e_progress', run: 'e1', n: 2, m: 3, spec: 'b.cy.ts' });
    assert.equal((await stream.next('job')).steps_facts.cypress_progress, 'Cypress: 2 of 3 specs');
    await add({ type: 'e2e', run: 'e1', outcome: 'passed' });
    const ended = await stream.next('job');
    assert.deepEqual([ended.job.preparation_label, ended.steps_facts.cypress_progress], ['Writing the MR text', undefined]);
    // The progress lines add nothing to the Stream.
    assert.equal(stream.events.filter((event) => event.event === 'entries' && JSON.stringify(event.data).includes('b.cy.ts')).length, 0);
    stream.close();
  });
});

test('dashboard: the stream sends jobs, the job and the events, follows the file, resumes, is limited and stops on disconnect', async () => {
  await withDashboard('dash-stream', fakeActions(), async (dashboard, { jobs, job }) => {
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.equal(stream.status, 200);
    assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.equal(stream.headers['content-security-policy'], CSP);
    const first = await stream.next('jobs');
    assert.equal(first.jobs.length, 2);
    assert.equal((await stream.next('job')).iterations.length, 1);
    // Every visible line from 0: states, the prompt, the assistant text and tool, the result.
    const state0 = await stream.next('event');
    assert.deepEqual(state0, { line: 0, ts: '2026-11-01T10:00:00.000Z', iteration: 0, type: 'state', text: '12:00:00 [0] state - -> starting' });
    await stream.next('event', (event) => event.line === 1);
    assert.equal((await stream.next('event')).type, 'prompt');
    const assistant = await stream.next('event');
    assert.deepEqual([assistant.line, assistant.type], [3, 'assistant']);
    assert.equal(assistant.text, '12:00:03 [0] assistant: Working on it\n12:00:03 [0] tool_use Bash {"command":"npm test"}');
    assert.equal((await stream.next('event')).text, '12:04:00 [0] result success, cost $0.5000, duration 2.0 s, 3 turns');
    assert.equal((await stream.next('event')).line, 5);

    // A line appended while connected arrives as the next event.
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-04T10:14:25.668Z', iteration: 1, prompt: 'hello from say' });
    assert.deepEqual(await stream.next('event'), { line: 6, ts: '2026-11-04T10:14:25.668Z', iteration: 1, type: 'prompt', text: '12:14:25 [1] > hello from say' });
    // A prompt sends the job's detail again (the progress strip's mr_prompt reads it).
    assert.equal((await stream.next('job')).steps_facts.mr_prompt, false);

    // A state change refreshes jobs and the selected job.
    const ready: Job = { ...job, state: 'ready_for_human_review', updated_at: '2026-11-01T10:07:00.000Z' };
    await jobs.write(ready);
    dashboard.onStateChange(ready, 'awaiting_review');
    const changed = await stream.next('jobs');
    assert.equal(changed.jobs.find((entry: Job) => entry.ticket === 'T-1').state, 'ready_for_human_review');
    assert.equal((await stream.next('job')).job.state, 'ready_for_human_review');

    // from resumes mid-file.
    const resumed = await openStream(new URL('api/stream?job=app/T-1&from=4', dashboard.url));
    assert.equal((await resumed.next('event')).line, 4);
    assert.equal((await resumed.next('event')).line, 5);
    // Without job: jobs only.
    const overview = await openStream(new URL('api/stream', dashboard.url));
    assert.equal((await overview.next('jobs')).jobs.length, 2);

    // MAX_STREAMS open; the next one is refused until one disconnects.
    const more = [];
    for (let index = 3; index < MAX_STREAMS; index += 1) {
      more.push(await openStream(new URL('api/stream?job=app/T-0', dashboard.url)));
    }
    assert.ok(more.every((item) => item.status === 200));
    const refused = await fetchRaw(new URL('api/stream?job=app/T-1', dashboard.url));
    assert.deepEqual([refused.status, refused.body], [503, '']);
    resumed.close();
    const deadline = Date.now() + 5_000;
    let again: Stream;
    for (;;) {
      again = await openStream(new URL('api/stream?job=app/T-1&from=6', dashboard.url));
      if (again.status === 200 || Date.now() > deadline) {
        break;
      }
      again.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(again.status, 200);
    assert.equal((await again.next('event')).line, 6);
    for (const item of [stream, overview, again, ...more]) {
      item.close();
    }
  });
});

function mrText(header: string): string {
  return [
    header, '', '## What', 'Changes the README.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change',
    'Readers need it.', '## Special things to note', '- None.', '## Change outline', '- README.md', '## Testing', 'npm test: passed',
    '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

test('dashboard end to end: a fake cycle, the stream across mark_clean (the branch prepared), mr at ready, approve pushes, sf dashboard', async () => {
  const env = await newEnv('dash-e2e');
  const repo = await newRepo(env, 'dash-repo', true);
  await putTask(env, repo, 'T-1', 'Change README');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, tool: true, text: '# Report: T-1, iteration 1\n\n## Done\nChanged.' },
    { write: { '.software-factory/T-1.mr.md': mrText('feat(T-1): Change the README') }, text: 'prepared' },
  ]);
  const missing = await runCli(env, ['dashboard']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /There is no dashboard token: sf serve has not started/);

  // SF-126: the remote settings are checked at the start: the logins are required, the ports differ.
  const remoteEnv = { SF_DASHBOARD_REMOTE_ORIGINS: 'https://pc.tail1234.ts.net', SF_DASHBOARD_REMOTE_PORT: '0' };
  for (const [extra, named] of [
    [remoteEnv, 'SF_DASHBOARD_REMOTE_LOGINS'], [{ ...remoteEnv, SF_DASHBOARD_REMOTE_LOGINS: ' , ' }, 'SF_DASHBOARD_REMOTE_LOGINS'],
    [{ ...remoteEnv, SF_DASHBOARD_REMOTE_LOGINS: 'alice@github', SF_DASHBOARD_PORT: '8790', SF_DASHBOARD_REMOTE_PORT: '8790' }, 'SF_DASHBOARD_REMOTE_PORT must differ'],
    [{ ...remoteEnv, SF_DASHBOARD_REMOTE_LOGINS: 'alice@github', SF_DASHBOARD_REMOTE_PORT: 'x' }, 'SF_DASHBOARD_REMOTE_PORT must be an integer'],
  ] as const) {
    const refusedStart = await runCli({ ...env, extra: { ...env.extra, ...extra } }, ['serve']);
    assert.equal(refusedStart.code, 1, refusedStart.stdout + refusedStart.stderr);
    assert.ok(refusedStart.stderr.includes(named), refusedStart.stderr);
  }

  env.extra = { ...env.extra, ...remoteEnv, SF_DASHBOARD_REMOTE_LOGINS: 'alice@github' };
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    assert.ok(base !== undefined);
    // SF-256: sf serve passes the planner: a ticket without a planner record reads as no session
    // (without the planner, the route would be an empty 404); the ticket has no prototypes yet.
    const plannerRead = await fetchRaw(new URL('api/tickets/app/T-9/planner', base));
    assert.deepEqual([plannerRead.status, JSON.parse(plannerRead.body)], [200, { session: null, prototypes: [] }]);
    // sf serve passes the prototypes folder of its planning folder (here <home>/planning): a file
    // the planner writes there is listed with the session and served to the factory's frame.
    const prototype = '<!doctype html><p>try it</p>\n';
    await mkdir(join(env.home, 'planning', 'prototypes', 'app', 'T-9'), { recursive: true });
    await writeFile(join(env.home, 'planning', 'prototypes', 'app', 'T-9', 'x.html'), prototype);
    const listed = JSON.parse((await fetchRaw(new URL('api/tickets/app/T-9/planner', base))).body);
    assert.deepEqual(listed.prototypes.map((entry: { name: string }) => entry.name), ['x.html']);
    const frame = await fetchRaw(new URL('prototype-frames/app/T-9/x.html', base), { headers: { 'sec-fetch-dest': 'iframe' } });
    assert.deepEqual([frame.status, frame.body], [200, prototype]);
    // The MCP endpoint, the dashboard and its remote listener (SF-126).
    const open = await listeners(served.child.pid!);
    assert.ok(open === undefined || open === 3, `listeners: ${open}`);
    const token = (await readFile(join(env.state, TOKEN_FILE), 'utf8')).trim();
    assert.equal(base.pathname, `/d/${token}/`);
    // SF-126: no token in the output; the URLs with <token>, and the remote listener's port.
    assert.ok(!served.output.includes(token), served.output);
    assert.match(served.output, new RegExp(`^software-factory dashboard http://127\\.0\\.0\\.1:${base.port}/d/<token>/ \\(sf dashboard prints the full URL\\)$`, 'm'));
    const remotePort = /^software-factory dashboard remote listener 127\.0\.0\.1:(\d+)$/m.exec(served.output)?.[1];
    assert.ok(remotePort !== undefined && remotePort !== base.port, served.output);
    assert.ok(served.output.includes('software-factory dashboard through Tailscale https://pc.tail1234.ts.net/d/<token>/\n'), served.output);
    const remoteRead = await fetchRaw(`http://127.0.0.1:${remotePort}/d/${token}/api/jobs`, { host: 'pc.tail1234.ts.net', headers: { 'tailscale-user-login': 'alice@github' } });
    assert.deepEqual([remoteRead.status, JSON.parse(remoteRead.body).remote], [200, true]);
    const printed = await runCli({ ...env, extra: { SF_DASHBOARD_PORT: '8799', SF_DASHBOARD_REMOTE_ORIGINS: 'https://pc.tail1234.ts.net' } }, ['dashboard']);
    assert.equal(printed.code, 0, printed.stderr);
    assert.equal(printed.stdout.split('\n')[0], `http://127.0.0.1:8799/d/${token}/`);
    assert.equal(printed.stdout.split('\n')[1], `Through Tailscale: https://pc.tail1234.ts.net/d/${token}/`);
    const invalid = await runCli({ ...env, extra: { SF_DASHBOARD_REMOTE_ORIGINS: 'http://pc.tail1234.ts.net' } }, ['dashboard']);
    assert.deepEqual([invalid.code, invalid.stdout], [1, '']);
    assert.match(invalid.stderr, /SF_DASHBOARD_REMOTE_ORIGINS/);
    assert.match(printed.stdout, /The token stays the same across sf serve starts/);
    // SF-126: sf status keeps printing the full URL (with the configured port), last; not with the dashboard off.
    const overview = await runCli({ ...env, extra: { ...env.extra, SF_DASHBOARD_PORT: '8799' } }, ['status']);
    assert.equal(overview.code, 0, overview.stderr);
    assert.match(overview.stdout, /^No jobs\.\n/);
    assert.ok(overview.stdout.endsWith(`\ndashboard: http://127.0.0.1:8799/d/${token}/\n`), overview.stdout);
    assert.equal((await runCli({ ...env, extra: { ...env.extra, SF_DASHBOARD: 'off' } }, ['status'])).stdout, 'No jobs.\n');
    assert.equal((await runCli({ ...env, extra: { SF_DASHBOARD: 'off' } }, ['dashboard'])).code, 1);
    // --rotate removes the file; the running sf serve keeps its token, the next start makes a new one.
    const rotated = await runCli(env, ['dashboard', '--rotate']);
    assert.equal(rotated.code, 0, rotated.stderr);
    assert.match(rotated.stdout, /Dashboard token removed; the next sf serve start/);
    await assert.rejects(stat(join(env.state, TOKEN_FILE)), { code: 'ENOENT' });
    assert.equal((await fetchRaw(new URL('api/jobs', base))).status, 200);
    await writeFile(join(env.state, TOKEN_FILE), `${token}\n`, { mode: 0o600 });

    await call(served, 'start', { workspace: 'app', ticket: 'T-1' });
    await waitFor(served, 'T-1', 'awaiting_review', 1);
    // SF-126: sf status <ws> <ticket> shows the full URL too: after the worktree, before the marked paths that end it.
    const one = await runCli({ ...env, extra: { ...env.extra, SF_DASHBOARD_PORT: '8799' } }, ['status', 'app', 'T-1']);
    assert.equal(one.code, 0, one.stderr);
    assert.match(one.stdout, /^WORKSPACE\s+TICKET\s+STATE/);
    assert.ok(one.stdout.includes(`\nworktree: ${join(env.state, 'worktrees', 'app', 'T-1')}\ndashboard: http://127.0.0.1:8799/d/${token}/\nsensitive: none\n`), one.stdout);
    assert.match(one.stdout, /\nsensitive: none\ndeleted: none\n$/);
    assert.doesNotMatch((await runCli({ ...env, extra: { ...env.extra, SF_DASHBOARD: 'off' } }, ['status', 'app', 'T-1'])).stdout, /dashboard:/);
    const { jobs: all } = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body);
    assert.deepEqual(all.map((job: Job) => [job.workspace, job.ticket, job.branch, job.state, job.iteration]), [['app', 'T-1', 'T-1-change-readme', 'awaiting_review', 1]]);
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.equal(detail.iterations.length, 1);
    assert.equal(detail.iterations[0].changed_files, 1);
    assert.deepEqual(detail.history.map((entry: { to: string }) => entry.to), ['starting', 'working', 'awaiting_review']);
    assert.match((await fetchRaw(new URL('api/jobs/app/T-1/iterations/1/report', base))).body, /^# Report: T-1, iteration 1/);
    assert.match((await fetchRaw(new URL('api/jobs/app/T-1/iterations/1/patch', base))).body, /^\+hello world$/m);
    assert.equal((await fetchRaw(new URL('api/jobs/app/T-1/mr', base))).status, 404);

    const stream = await openStream(new URL('api/stream?job=app/T-1', base));
    assert.equal((await stream.next('jobs')).jobs[0].state, 'awaiting_review');
    await stream.next('event', (event) => event.text.includes('tool_result: ok 1 tests passed'));
    await call(served, 'mark_clean', { workspace: 'app', ticket: 'T-1' });
    assert.equal((await stream.next('jobs', (data) => data.jobs[0].state === 'preparing_mr')).jobs.length, 1);
    assert.equal((await stream.next('jobs', (data) => data.jobs[0].state === 'ready_for_human_review')).jobs.length, 1);
    const readyDetail = await stream.next('job', (data) => data.job.state === 'ready_for_human_review');
    // The worktree stays until the push (SF-073).
    assert.deepEqual([readyDetail.job.worktree, readyDetail.mr, readyDetail.job.files], [join(env.state, 'worktrees', 'app', 'T-1'), true, 1]);
    // The state line comes through the follower; it may arrive before or after the jobs and job above.
    await stream.seen('event', (event) => event.type === 'state' && event.text.endsWith('preparing_mr -> ready_for_human_review'));
    stream.close();
    const mr = await fetchRaw(new URL('api/jobs/app/T-1/mr', base));
    // The turn's text with the factory's line of the passed test command, its seconds as measured.
    const passed = '\n### Checks\n- Tests: passed in # s.\n';
    assert.deepEqual([mr.status, mr.body.replace(/passed in \d+ s\./u, 'passed in # s.')], [200, mrText('feat(T-1): Change the README').replace('npm test: passed\n', `npm test: passed\n${passed}\n`)]);
    // The file list of the iteration comes with the detail.
    const withFiles = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.deepEqual(withFiles.iterations[0].files, [{ path: 'README.md', status: 'modified', sensitive: 'no', scope: 'none', additions: 1, deletions: 1 }]);

    // The approval names the commit that the push sends; without it, the refusal does.
    const prepared: string = readyDetail.job.prepared_commit;
    const unnamed = await runCli(env, ['approve', 'app', 'T-1']);
    assert.equal(unnamed.code, 1, unnamed.stdout);
    assert.ok(unnamed.stderr.includes(`(sf approve --commit ${prepared})`), unnamed.stderr);
    const approved = await runCli(env, ['approve', 'app', 'T-1', '--commit', prepared]);
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);
    assert.equal(JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).job.state, 'pushed');
  } finally {
    await stop(served);
  }

  // A token file of the user's own with wider bits (0644) keeps its token across the start, narrowed to 0600.
  const kept = (await readFile(join(env.state, TOKEN_FILE), 'utf8')).trim();
  await chmod(join(env.state, TOKEN_FILE), 0o644);
  // A relative SF_PLANNING_DIR: sf serve still starts, with one warning line, and lists no prototypes.
  const relative = await serve({ ...env, extra: { SF_PLANNING_DIR: 'planning' } });
  try {
    assert.equal(relative.dashboard!.pathname, `/d/${kept}/`);
    assert.equal((await stat(join(env.state, TOKEN_FILE))).mode & 0o777, 0o600);
    const warning = 'warning: SF_PLANNING_DIR must be an absolute path. The dashboard shows no prototypes.\n';
    assert.equal(relative.output.split(warning).length, 2, relative.output);
    const read = await fetchRaw(new URL('api/tickets/app/T-9/planner', relative.dashboard!));
    assert.deepEqual([read.status, JSON.parse(read.body)], [200, { session: null, prototypes: [] }]);
  } finally {
    await stop(relative);
  }

  // A folder in the token file's place: sf serve removes it and the dashboard makes a new token.
  await rm(join(env.state, TOKEN_FILE));
  await mkdir(join(env.state, TOKEN_FILE, 'sub'), { recursive: true });
  await writeFile(join(env.state, TOKEN_FILE, 'sub', 'file'), 'x');
  const fresh = await serve(env);
  try {
    const made = (await readFile(join(env.state, TOKEN_FILE), 'utf8')).trim();
    assert.match(made, /^[0-9a-f]{64}$/);
    assert.notEqual(made, kept);
    assert.equal(fresh.dashboard!.pathname, `/d/${made}/`);
    assert.equal((await stat(join(env.state, TOKEN_FILE))).mode & 0o777, 0o600);
    assert.equal((await fetchRaw(new URL('api/jobs', fresh.dashboard!))).status, 200);
  } finally {
    await stop(fresh);
  }

  // SF_DASHBOARD=off: no dashboard line, no listener, and the old token is removed.
  const offEnv = { ...env, extra: { SF_DASHBOARD: 'off' } };
  await writeFile(join(env.state, TOKEN_FILE), `${'a'.repeat(64)}\n`);
  const off = await serve(offEnv);
  try {
    assert.equal(off.dashboard, undefined);
    const open = await listeners(off.child.pid!);
    assert.ok(open === undefined || open === 1, `listeners: ${open}`);
    await assert.rejects(stat(join(env.state, TOKEN_FILE)), { code: 'ENOENT' });
  } finally {
    await stop(off);
  }
});

test('dashboard (SF-118): SF_DASHBOARD_REMOTE_ORIGINS accepts only https://<machine>.<tailnet>.ts.net origins, lower-cased and without duplicates', () => {
  assert.deepEqual(dashboardRemoteOrigins({}), []);
  assert.deepEqual(dashboardRemoteOrigins({ SF_DASHBOARD_REMOTE_ORIGINS: '' }), []);
  assert.deepEqual(dashboardRemoteOrigins({ SF_DASHBOARD_REMOTE_ORIGINS: ' , ' }), []);
  assert.deepEqual(dashboardRemoteOrigins({ SF_DASHBOARD_REMOTE_ORIGINS: 'https://pc.tail1234.ts.net' }), ['https://pc.tail1234.ts.net']);
  assert.deepEqual(
    dashboardRemoteOrigins({ SF_DASHBOARD_REMOTE_ORIGINS: ' https://PC.Tail1234.ts.net/ , https://phone-host.tail1234.ts.net,https://pc.tail1234.ts.net' }),
    ['https://pc.tail1234.ts.net', 'https://phone-host.tail1234.ts.net'],
  );
  const refused = [
    'http://pc.tail1234.ts.net', 'https://pc.example.com', 'https://ts.net', 'https://tail1234.ts.net', 'https://a.b.c.ts.net',
    'https://pc.tail1234.ts.net:443', 'https://pc.tail1234.ts.net:8443', 'https://pc.tail1234.ts.net/d/', 'https://pc.tail1234.ts.net?x=1',
    'https://pc.tail1234.ts.net#x', 'https://u:p@pc.tail1234.ts.net', 'pc.tail1234.ts.net', 'https://pc.tail1234.ts.net.example.com', 'https://100.64.0.1',
  ];
  for (const entry of refused) {
    for (const value of [entry, `https://pc.tail1234.ts.net, ${entry} ,https://phone.tail1234.ts.net`]) {
      assert.throws(() => dashboardRemoteOrigins({ SF_DASHBOARD_REMOTE_ORIGINS: value }), (error: unknown) => {
        assert.ok(error instanceof FactoryError, value);
        assert.equal(error.code, 'invalid_config', value);
        assert.ok(error.message.includes('SF_DASHBOARD_REMOTE_ORIGINS'), error.message);
        assert.ok(error.message.includes(`"${entry}"`), error.message);
        return true;
      }, value);
    }
  }
});

// The remote port's request (SF-126): a listed login and a listed Host by default.
const REMOTE = 'https://pc.tail1234.ts.net';
const LOGIN = { 'tailscale-user-login': 'alice@github' };
const cookieValue = (token: string, side: 'local' | 'remote'): string => createHmac('sha256', token).update(`dashboard-cookie:${side}`).digest('hex');

async function remoteDashboard(name: string, fake = fakeActions()) {
  const store = await fixture(name);
  const dashboard = await startDashboard(0, store.state, store.jobs, fake, undefined, { remoteOrigins: [REMOTE], remoteLogins: ['alice@github', 'bob@example.com'], remotePort: 0 });
  const token = dashboard.url.pathname.split('/')[2]!;
  assert.ok(dashboard.remotePort !== undefined && dashboard.remotePort !== 0 && dashboard.remotePort !== Number(dashboard.url.port));
  return { store, dashboard, token, remote: new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`) };
}

test('dashboard: a file that a command left is read on both listeners with the token or that listener\'s cookie, also a part of a sound; without either, with the other cookie, from another login or by a POST nothing of it is', async () => {
  const { store, dashboard, token, remote } = await remoteDashboard('dash-step-file-listeners');
  try {
    const sound = wav(1);
    const visit = await (await commandJob(store.jobs, store.job, { draw: ['tone.wav'] })).visit('draw', 'completed', { 'tone.wav': sound });
    const path = `api/jobs/app/T-1/step-file?${new URLSearchParams({ run: store.job.created_at, attempt: visit.session, iteration: '0', path: 'tone.wav', view: 'preview' })}`;
    const [near, host] = [dashboard.url, 'pc.tail1234.ts.net'];
    const cookies = { near: `sf_dashboard_${near.port}=${cookieValue(token, 'local')}`, far: `__Host-sf_dashboard=${cookieValue(token, 'remote')}` };
    for (const [url, options] of [
      [new URL(path, near), {}], [new URL(`/${path}`, near), { headers: { cookie: cookies.near } }],
      [new URL(path, remote), { host, headers: LOGIN }], [new URL(`/${path}`, remote), { host, headers: { ...LOGIN, cookie: cookies.far } }],
    ] as Array<[URL, { host?: string; headers?: Record<string, string> }]>) {
      const whole = await fetchRaw(url, options);
      assert.deepEqual([whole.status, whole.headers['content-type'], whole.raw.equals(sound)], [200, 'audio/wav', true], url.href);
      const part = await fetchRaw(url, { ...options, headers: { ...options.headers, range: 'bytes=0-3' } });
      assert.deepEqual([part.status, part.body], [206, 'RIFF'], url.href);
    }
    for (const [url, options, status] of [
      [new URL(`/${path}`, near), {}, 404], [new URL(`/${path}`, near), { headers: { cookie: cookies.far } }, 404],
      [new URL(`/${path}`, remote), { host, headers: LOGIN }, 404], [new URL(`/${path}`, remote), { host, headers: { ...LOGIN, cookie: cookies.near } }, 404],
      [new URL(path, remote), { host, headers: { 'tailscale-user-login': 'mallory@github' } }, 403], [new URL(path, remote), { host }, 403],
      [new URL(path, near), { method: 'POST' }, 405],
    ] as Array<[URL, { host?: string; method?: string; headers?: Record<string, string> }, number]>) {
      const reply = await fetchRaw(url, { ...options, headers: { ...options.headers, range: 'bytes=0-3' } });
      assert.deepEqual([reply.status, reply.raw.length], [status, 0], `${url.href} ${JSON.stringify(options)}`);
    }
  } finally {
    await dashboard.close();
  }
});

test('dashboard: a ticket\'s prototype is a page of the factory\'s under its own policy, and the file goes only to its frame, through either cookie; without the folder both are an empty 404', async () => {
  const store = await fixture('dash-prototypes');
  const root = join(store.state, 'planning', 'prototypes');
  await mkdir(join(root, 'app', 'APP-12'), { recursive: true });
  const file = '<!doctype html><script>document.body.textContent = "x";</script>\n';
  await writeFile(join(root, 'app', 'APP-12', 'x.html'), file);
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { prototypes: root, remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0 });
  try {
    const base = dashboard.url;
    const token = base.pathname.split('/')[2]!;

    // The page, under the token: its own policy; the other security headers stay.
    const page = await fetchRaw(new URL('prototypes/app/APP-12/x.html', base));
    assert.deepEqual(
      [page.status, page.headers['content-type'], page.headers['content-security-policy'], page.headers['cache-control'], page.headers['x-content-type-options'], page.headers['referrer-policy']],
      [200, 'text/html; charset=utf-8', PROTOTYPE_PAGE_CSP, 'no-store', 'nosniff', 'no-referrer'],
    );
    assert.equal(page.body, prototypePage('app', 'APP-12', 'x.html'));
    assert.ok(!page.body.includes(token), 'the frame\'s address never holds the token');
    for (const path of ['prototypes/app/APP-12/y.html', 'prototypes/app/APP-12/X.html', 'prototypes/App/APP-12/x.html', 'prototypes/app/APP-12/x.html?x=1', 'prototypes/app/APP-12', 'prototypes/app/APP-12/x.html/y']) {
      const other = await fetchRaw(new URL(path, base));
      assert.deepEqual([other.status, other.body], [404, ''], path);
    }
    const posted = await act(base, 'prototypes/app/APP-12/x.html', {});
    assert.deepEqual([posted.status, posted.headers.allow, posted.body], [405, 'GET', '']);

    // The file, at the root with the local cookie, only to a frame's request with no query.
    const local = `sf_dashboard_${base.port}=${cookieValue(token, 'local')}`;
    const frameAt = (path: string): string => `http://127.0.0.1:${base.port}/prototype-frames/${path}`;
    const frame = await fetchRaw(frameAt('app/APP-12/x.html'), { headers: { cookie: local, 'sec-fetch-dest': 'iframe' } });
    assert.deepEqual(
      [frame.status, frame.headers['content-type'], frame.headers['content-security-policy'], frame.headers['cache-control'], frame.headers['x-content-type-options'], frame.headers['referrer-policy'], frame.body],
      [200, 'text/html; charset=utf-8', PROTOTYPE_FRAME_CSP, 'no-store', 'nosniff', 'no-referrer', file],
    );
    for (const [path, headers] of [
      ['app/APP-12/x.html', { cookie: local }],
      ['app/APP-12/x.html', { cookie: local, 'sec-fetch-dest': 'document' }],
      ['app/APP-12/x.html?x=1', { cookie: local, 'sec-fetch-dest': 'iframe' }],
      ['app/APP-12/y.html', { cookie: local, 'sec-fetch-dest': 'iframe' }],
      ['app/APP-12/x.html', { 'sec-fetch-dest': 'iframe' }],
    ] as const) {
      const other = await fetchRaw(frameAt(path), { headers });
      assert.deepEqual([other.status, other.body], [404, ''], `${path} ${JSON.stringify(headers)}`);
    }

    // Through the remote listener, with a listed login and Host and the remote cookie: the same.
    const remote = `__Host-sf_dashboard=${cookieValue(token, 'remote')}`;
    const far = await fetchRaw(`http://127.0.0.1:${dashboard.remotePort}/prototype-frames/app/APP-12/x.html`, { host: 'pc.tail1234.ts.net', headers: { ...LOGIN, cookie: remote, 'sec-fetch-dest': 'iframe' } });
    assert.deepEqual([far.status, far.headers['content-security-policy'], far.body], [200, PROTOTYPE_FRAME_CSP, file]);
  } finally {
    await dashboard.close();
  }

  // Without the folder: both routes are an empty 404.
  const without = await startDashboard(0, store.state, store.jobs, fakeActions());
  try {
    const base = without.url;
    const token = base.pathname.split('/')[2]!;
    const page = await fetchRaw(new URL('prototypes/app/APP-12/x.html', base));
    assert.deepEqual([page.status, page.body], [404, '']);
    const local = `sf_dashboard_${base.port}=${cookieValue(token, 'local')}`;
    const frame = await fetchRaw(`http://127.0.0.1:${base.port}/prototype-frames/app/APP-12/x.html`, { headers: { cookie: local, 'sec-fetch-dest': 'iframe' } });
    assert.deepEqual([frame.status, frame.body], [404, '']);
    // The cookie itself works there.
    assert.equal((await fetchRaw(`http://127.0.0.1:${base.port}/api/jobs`, { headers: { cookie: local } })).status, 200);
  } finally {
    await without.close();
  }
});

test('dashboard (SF-126): the remote port serves listed logins only; its Host is a listed ts.net name, or loopback with a listed Origin; an Origin is a listed one, absent only on GET and HEAD', async () => {
  const hex = 'ab'.repeat(32);
  assert.deepEqual(remoteDashboardUrls([REMOTE], hex).map((url) => url.href), [`${REMOTE}/d/${hex}/`]);
  const fake = fakeActions();
  const { dashboard, token, remote } = await remoteDashboard('dash-remote', fake);
  const errors = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual(dashboard.remoteUrls.map((url) => url.href), [`${REMOTE}/d/${token}/`]);
    const loopbackHost = `127.0.0.1:${dashboard.remotePort}`;
    const page = new URL('api/jobs', remote);

    // The login: none, an unlisted one or several are an empty 403 and one line naming the login
    // (or "none"), never the path or the token; a listed one in another case passes.
    for (const [headers, named] of [
      [{}, 'none'], [{ 'tailscale-user-login': 'mallory@github' }, 'mallory@github'], [{ 'tailscale-user-login': 'alice@github, bob@example.com' }, 'alice@github,?bob@example.com'],
      [{ 'tailscale-user-name': 'Alice', 'tailscale-user-profile-pic': 'x' }, 'none'],
    ] as const) {
      errors.mock.resetCalls();
      const reply = await fetchRaw(page, { host: 'pc.tail1234.ts.net', headers });
      assert.deepEqual([reply.status, reply.body], [403, ''], named);
      assert.equal(errors.mock.callCount(), 1, named);
      const line = String(errors.mock.calls[0]!.arguments[0]);
      assert.equal(line, `dashboard: refused a request on the remote port from login ${named} (not in SF_DASHBOARD_REMOTE_LOGINS)`);
      assert.ok(!line.includes(token) && !line.includes('api/jobs'), line);
    }
    errors.mock.resetCalls();
    for (const login of ['Alice@GitHub', 'BOB@example.com']) {
      assert.equal((await fetchRaw(page, { host: 'pc.tail1234.ts.net', headers: { 'tailscale-user-login': login } })).status, 200, login);
    }

    // Accepted: the listed Host with or without the listed Origin, with :443; the loopback Host with the listed Origin.
    for (const url of [remote, page]) {
      for (const [host, headers] of [
        ['pc.tail1234.ts.net', {}], ['PC.tail1234.ts.net', { origin: REMOTE }], ['pc.tail1234.ts.net:443', {}], [loopbackHost, { origin: REMOTE }], ['localhost', { origin: REMOTE }],
      ] as const) {
        assert.equal((await fetchRaw(url, { host, headers: { ...LOGIN, ...headers } })).status, 200, `${url.pathname} ${host} ${JSON.stringify(headers)}`);
      }
    }
    // Refused, an empty 403: the loopback Host without the listed Origin, a loopback or other Origin,
    // an unlisted Host.
    for (const [host, origin] of [
      [loopbackHost, undefined], [loopbackHost, `http://${loopbackHost}`], ['pc.tail1234.ts.net', `http://${loopbackHost}`], ['pc.tail1234.ts.net', 'http://127.0.0.1'],
      ['other.tail1234.ts.net', REMOTE], ['other.tail1234.ts.net', undefined], ['pc.tail1234.ts.net', 'https://other.tail1234.ts.net'], ['pc.tail1234.ts.net', 'http://pc.tail1234.ts.net'],
      ['pc.tail1234.ts.net', 'https://pc.example.com'], ['pc.tail1234.ts.net', 'https://pc.tail1234.ts.net:8443'], ['pc.tail1234.ts.net', 'null'],
    ] as const) {
      const headers = { ...LOGIN, ...(origin !== undefined ? { origin } : {}) };
      const label = `${host} ${origin}`;
      const read = await fetchRaw(page, { host, headers });
      assert.deepEqual([read.status, read.body], [403, ''], label);
      assert.equal((await act(remote, 'api/jobs/app/T-1/approve', { confirm: 'T-1' }, { host, headers })).status, 403, label);
    }
    // An action needs the listed Origin: without one (absent passes only on GET and HEAD) it is an empty 403.
    const bare = await fetchRaw(new URL('api/jobs/app/T-1/approve', remote), {
      method: 'POST', host: 'pc.tail1234.ts.net', headers: { ...LOGIN, 'content-type': 'application/json' }, body: '{"confirm":"T-1"}',
    });
    assert.deepEqual([bare.status, bare.body], [403, '']);
    assert.deepEqual(fake.calls, []);
    // With the listed Origin, through either Host, it runs.
    for (const host of ['pc.tail1234.ts.net', loopbackHost]) {
      const approved = await act(remote, 'api/jobs/app/T-1/approve', { confirm: 'T-1' }, { host, headers: { ...LOGIN, origin: REMOTE } });
      assert.equal(approved.status, 200, `${host}: ${approved.body}`);
    }
    assert.deepEqual(fake.calls, [['approve', 'app', 'T-1'], ['approve', 'app', 'T-1']]);
    // The token (or the cookie) is still required.
    const wrong = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    for (const path of [`/d/${wrong}/api/jobs`, '/', '/api/jobs']) {
      const reply = await fetchRaw(`http://${loopbackHost}${path}`, { host: 'pc.tail1234.ts.net', headers: LOGIN });
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    // No line for an allowed login.
    assert.equal(errors.mock.callCount(), 0);
  } finally {
    errors.mock.restore();
    await dashboard.close();
  }
});

test('dashboard (SF-126): the remote cookie is __Host- and Secure; api/jobs says remote; the detail\'s confirm_actions on both ports (SF-139); the local port refuses the Tailscale Host and Origin and ignores Tailscale-User-*', async () => {
  const { dashboard, token, remote } = await remoteDashboard('dash-remote-cookie');
  try {
    const base = dashboard.url;
    const visit = await fetchRaw(remote, { host: 'pc.tail1234.ts.net', headers: LOGIN });
    assert.equal(visit.status, 200);
    assert.deepEqual(visit.headers['set-cookie'], [`__Host-sf_dashboard=${cookieValue(token, 'remote')}; HttpOnly; Secure; SameSite=Strict; Path=/`]);
    const cookie = `__Host-sf_dashboard=${cookieValue(token, 'remote')}`;
    const root = `http://127.0.0.1:${dashboard.remotePort}`;
    for (const path of ['/', '/api/jobs', '/core.js']) {
      assert.equal((await fetchRaw(`${root}${path}`, { host: 'pc.tail1234.ts.net', headers: { ...LOGIN, cookie } })).status, 200, path);
    }
    // Each side's cookie works on its own port only.
    const local = `sf_dashboard_${base.port}=${cookieValue(token, 'local')}`;
    assert.equal((await fetchRaw(`${root}/api/jobs`, { host: 'pc.tail1234.ts.net', headers: { ...LOGIN, cookie: local } })).status, 404);
    assert.equal((await fetchRaw(new URL('/api/jobs', base), { headers: { cookie } })).status, 404);
    assert.equal((await fetchRaw(new URL('/api/jobs', base), { headers: { cookie: local } })).status, 200);

    // remote: true on the remote port, false locally, in api/jobs and in the stream's jobs events.
    assert.equal(JSON.parse((await fetchRaw(new URL('api/jobs', remote), { host: 'pc.tail1234.ts.net', headers: LOGIN })).body).remote, true);
    assert.equal(JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).remote, false);
    const stream = await openStream(new URL('api/stream', base));
    assert.equal((await stream.next('jobs')).remote, false);
    stream.close();
    // SF-139: the job's detail names the actions that ask for the ticket from another device, the
    // confirm routes of POST_ROUTES, on both ports alike.
    const confirmActions = (Object.keys(POST_ROUTES) as RouteName[]).filter((name) => POST_ROUTES[name].confirm === true);
    // SF-443: the four that can write to the Git host; Archive and Merged — archive are not among them.
    // The screenshots' confirmation lets automatic landing merge the job: it asks too.
    const hostActions = ['approve', 'retry', 'mr-create', 'mr-merge', 'screenshots-confirm'];
    assert.deepEqual(confirmActions, hostActions);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', remote), { host: 'pc.tail1234.ts.net', headers: LOGIN })).body).confirm_actions, hostActions);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body).confirm_actions, hostActions);

    // The local port as before SF-118: the Tailscale Host and Origin are a 403; Tailscale-User-*
    // changes nothing (no login is needed, a listed one opens nothing more).
    assert.equal((await fetchRaw(new URL('api/jobs', base), { host: 'pc.tail1234.ts.net', headers: LOGIN })).status, 403);
    assert.equal((await fetchRaw(new URL('api/jobs', base), { headers: { ...LOGIN, origin: REMOTE } })).status, 403);
    assert.equal((await act(base, 'api/jobs/app/T-1/approve', {}, { headers: { ...LOGIN, origin: REMOTE } })).status, 403);
    const tagged = await fetchRaw(new URL('api/jobs', base), { headers: { 'tailscale-user-login': 'mallory@github' } });
    assert.deepEqual([tagged.status, JSON.parse(tagged.body).remote], [200, false]);
    const bare = await fetchRaw(new URL('api/jobs/app/T-1/approve', base), { method: 'POST', headers: { ...LOGIN, 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual([bare.status, JSON.parse(bare.body).error.message], [403, `Actions need the Origin http://127.0.0.1:${base.port}.`]);
  } finally {
    await dashboard.close();
  }

  // Without the option: no remote listener, no remote URL, the Tailscale Host and Origin refused.
  await withDashboard('dash-remote-off', fakeActions(), async (plain) => {
    assert.deepEqual([plain.remoteUrls, plain.remotePort], [[], undefined]);
    assert.equal((await fetchRaw(new URL('api/jobs', plain.url), { host: 'pc.tail1234.ts.net' })).status, 403);
  });
});

test('dashboard (SF-126): SF_DASHBOARD_REMOTE_LOGINS is required with remote origins, SF_DASHBOARD_REMOTE_PORT differs from SF_DASHBOARD_PORT unless both are 0; a busy remote port is port_in_use', async () => {
  assert.deepEqual(dashboardRemoteLogins([], {}), []);
  assert.deepEqual(dashboardRemoteLogins([REMOTE], { SF_DASHBOARD_REMOTE_LOGINS: ' Alice@GitHub , bob@example.com,alice@github,' }), ['alice@github', 'bob@example.com']);
  const invalid = (code: string, text: string) => (error: unknown): boolean => {
    assert.ok(error instanceof FactoryError);
    assert.equal(error.code, code);
    assert.ok(error.message.includes(text), error.message);
    return true;
  };
  for (const value of [undefined, '', ' , ']) {
    assert.throws(() => dashboardRemoteLogins([REMOTE], value === undefined ? {} : { SF_DASHBOARD_REMOTE_LOGINS: value }), invalid('invalid_config', 'SF_DASHBOARD_REMOTE_LOGINS'));
  }
  assert.throws(() => checkDashboardPorts(8790, 8790), invalid('invalid_config', 'SF_DASHBOARD_REMOTE_PORT'));
  checkDashboardPorts(0, 0);
  checkDashboardPorts(8788, 8789);

  const store = await fixture('dash-remote-config');
  await assert.rejects(startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { remoteOrigins: [REMOTE], remotePort: 0 }), invalid('invalid_config', 'SF_DASHBOARD_REMOTE_LOGINS'));
  await assert.rejects(startDashboard(8790, store.state, store.jobs, fakeActions(), undefined, { remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 8790 }), invalid('invalid_config', 'SF_DASHBOARD_REMOTE_PORT'));
  // The remote port taken: port_in_use naming SF_DASHBOARD_REMOTE_PORT; the local listener is closed again.
  const first = await startDashboard(0, store.state, store.jobs, fakeActions());
  try {
    await assert.rejects(
      startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: Number(first.url.port) }),
      invalid('port_in_use', `Port ${first.url.port} on 127.0.0.1 is already in use. Set SF_DASHBOARD_REMOTE_PORT to a free port.`),
    );
  } finally {
    await first.close();
  }
});

test('dashboard (SF-126): a token visit sets the local cookie; with it the page and the API work at the root; a wrong cookie, another port\'s or one of a rotated token is a 404', async () => {
  const store = await fixture('dash-cookie');
  const fake = fakeActions();
  let dashboard = await startDashboard(0, store.state, store.jobs, fake);
  const port = Number(dashboard.url.port);
  try {
    const base = dashboard.url;
    const token = base.pathname.split('/')[2]!;
    const visit = await fetchRaw(base);
    assert.equal(visit.status, 200);
    assert.match(visit.body, /<script src="core.js"/);
    assert.deepEqual(visit.headers['set-cookie'], [`sf_dashboard_${port}=${cookieValue(token, 'local')}; HttpOnly; SameSite=Strict; Path=/`]);
    // Only the page's visit sets it.
    assert.equal((await fetchRaw(new URL('api/jobs', base))).headers['set-cookie'], undefined);
    const cookie = `sf_dashboard_${port}=${cookieValue(token, 'local')}`;
    const root = `http://127.0.0.1:${port}`;
    for (const value of [cookie, `other=1; ${cookie}; more=2`]) {
      for (const path of ['/', '/api/jobs', '/core.js', '/api/jobs/app/T-1', '/api/tickets']) {
        const reply = await fetchRaw(`${root}${path}`, { headers: { cookie: value } });
        assert.equal(reply.status, 200, `${path} ${value}`);
        assert.equal(reply.headers['set-cookie'], undefined, path);
      }
    }
    // The actions with the cookie: the same checks (the exact Origin, the body).
    assert.equal((await act(new URL(`${root}/`), 'api/jobs/app/T-1/approve', {}, { headers: { cookie } })).status, 200);
    assert.deepEqual(fake.calls, [['approve', 'app', 'T-1']]);
    const noOrigin = await fetchRaw(`${root}/api/jobs/app/T-1/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual([noOrigin.status, JSON.parse(noOrigin.body).error.code], [403, 'invalid_origin']);
    assert.equal(fake.calls.length, 1);
    // Wrong: another value, another port's name, the remote name, no cookie.
    const flipped = cookieValue(token, 'local').replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    for (const value of [`sf_dashboard_${port}=${flipped}`, `sf_dashboard_${port + 1}=${cookieValue(token, 'local')}`, `__Host-sf_dashboard=${cookieValue(token, 'local')}`,
      `sf_dashboard_${port}=${cookieValue(token, 'remote')}`, `sf_dashboard_${port}=`, `sf_dashboard_${port}=${token}`, '']) {
      for (const path of ['/', '/api/jobs']) {
        const reply = await fetchRaw(`${root}${path}`, { headers: value === '' ? {} : { cookie: value } });
        assert.deepEqual([reply.status, reply.body], [404, ''], `${path} ${value}`);
      }
    }

    // A restart keeps the cookie; after sf dashboard --rotate (the file removed) the next start's
    // token makes it a 404, and the new token's visit sets another one.
    await dashboard.close();
    dashboard = await startDashboard(port, store.state, store.jobs, fake);
    assert.equal((await fetchRaw(`${root}/api/jobs`, { headers: { cookie } })).status, 200);
    await dashboard.close();
    await removeToken(store.state);
    dashboard = await startDashboard(port, store.state, store.jobs, fake);
    assert.deepEqual([(await fetchRaw(`${root}/api/jobs`, { headers: { cookie } })).status, (await fetchRaw(`${root}/`, { headers: { cookie } })).status], [404, 404]);
    const fresh = await fetchRaw(dashboard.url);
    const renewed = dashboard.url.pathname.split('/')[2]!;
    assert.notEqual(renewed, token);
    assert.deepEqual(fresh.headers['set-cookie'], [`sf_dashboard_${port}=${cookieValue(renewed, 'local')}; HttpOnly; SameSite=Strict; Path=/`]);
  } finally {
    await dashboard.close();
  }
});

// SF-431: Point is gone. Its window, its four scripts and its pins routes are paths like any other
// unknown one: an authenticated GET is an empty 404 and an authenticated HEAD or POST an empty 405
// that allows GET, with the token in the path or the cookie; /point without either is an empty 404
// on the local listener, as every path is.
const FORMER_POINT_PATHS = ['/point', '/pins.js', '/pin-selector.js', '/point.js', '/point-page.js', '/api/pins', '/api/pins/1', '/api/pins/1/remove'];
test('dashboard: the former Point window, scripts and pins routes are an empty 404 to an authenticated GET and an empty 405 (Allow: GET) to HEAD and POST; /point unauthenticated is an empty 404', async () => {
  const { dashboard, token } = await remoteDashboard('dash-point-gone');
  try {
    const port = Number(dashboard.url.port);
    const root = `http://127.0.0.1:${port}`;
    const cookie = `sf_dashboard_${port}=${cookieValue(token, 'local')}`;
    const body = JSON.stringify({ route: '', selector: '#x', text: 'x', rect: { x: 0, y: 0, w: 1, h: 1, vw: 1280, vh: 800 }, note: '' });
    for (const path of FORMER_POINT_PATHS) {
      for (const [how, url, headers] of [['token', `${root}/d/${token}${path}`, {}], ['cookie', `${root}${path}`, { cookie }]] as const) {
        const got = await fetchRaw(url, { headers });
        assert.deepEqual([got.status, got.body, got.headers.allow], [404, '', undefined], `GET ${path} (${how})`);
        assert.equal(got.headers['content-security-policy'], CSP, `GET ${path} (${how})`);
        const head = await fetchRaw(url, { method: 'HEAD', headers });
        assert.deepEqual([head.status, head.body, head.headers.allow], [405, '', 'GET'], `HEAD ${path} (${how})`);
        const post = await fetchRaw(url, { method: 'POST', headers: { ...headers, origin: root, 'content-type': 'application/json' }, body });
        assert.deepEqual([post.status, post.body, post.headers.allow], [405, '', 'GET'], `POST ${path} (${how})`);
      }
    }
    // Without the token or the cookie, /point is an empty 404 to GET and HEAD, a query or not, and
    // sets no cookie.
    for (const path of ['/point', '/point?x=1']) {
      for (const method of ['GET', 'HEAD'] as const) {
        const reply = await fetchRaw(`${root}${path}`, { method });
        assert.deepEqual([reply.status, reply.body, reply.headers['set-cookie']], [404, '', undefined], `${method} ${path}`);
      }
    }
    // The remote listener, with a login and the token, answers the same GET.
    const remoteRoot = `http://127.0.0.1:${dashboard.remotePort}`;
    for (const path of FORMER_POINT_PATHS) {
      const reply = await fetchRaw(`${remoteRoot}/d/${token}${path}`, { host: 'pc.tail1234.ts.net', headers: LOGIN });
      assert.deepEqual([reply.status, reply.body], [404, ''], `remote GET ${path}`);
    }
  } finally {
    await dashboard.close();
  }
});

// SF-431: with Point removed, pins.json is legacy data the factory never reads, creates, rewrites
// or deletes: a seeded file keeps its bytes (and its time) through a start and the former routes;
// without one, none appears.
test('dashboard: a pins.json from before keeps its exact bytes through a start and the former Point requests; without one, none is created', async () => {
  const legacy = '{"version":1,"next":3,"pins":[{"id":1,"route":"","selector":"#buy","text":"Place order","rect":{"x":1,"y":2,"w":3,"h":4,"vw":1280,"vh":800},"note":"left as it was","at":"2026-12-01T10:00:00.000Z","resolved":false}]}\n';
  for (const seeded of [true, false]) {
    const store = await fixture(seeded ? 'dash-pins-legacy' : 'dash-pins-absent');
    const file = join(store.state, 'pins.json');
    if (seeded) {
      await writeFile(file, legacy);
    }
    const before = seeded ? await stat(file) : undefined;
    const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions());
    try {
      const root = `http://127.0.0.1:${dashboard.url.port}`;
      const prefix = dashboard.url.pathname;
      const body = JSON.stringify({ route: '', selector: '#x', text: 'x', rect: { x: 0, y: 0, w: 1, h: 1, vw: 1280, vh: 800 }, note: '' });
      for (const path of FORMER_POINT_PATHS) {
        for (const method of ['GET', 'HEAD', 'POST'] as const) {
          await fetchRaw(`${root}${prefix}${path.slice(1)}`, method === 'POST' ? { method, headers: { origin: root, 'content-type': 'application/json' }, body } : { method });
          await fetchRaw(`${root}${path}`, { method });
        }
      }
      // The page itself and its reads, as a visit makes them.
      await fetchRaw(dashboard.url);
      await fetchRaw(new URL('api/jobs', dashboard.url));
    } finally {
      await dashboard.close();
    }
    if (seeded) {
      assert.equal(await readFile(file, 'utf8'), legacy);
      const after = await stat(file);
      assert.deepEqual([after.mtimeMs, after.ino], [before!.mtimeMs, before!.ino]);
    } else {
      await assert.rejects(stat(file), { code: 'ENOENT' });
    }
  }
  // No production source names the file.
  const sources = new URL('../../src/', import.meta.url);
  const naming = [];
  for (const name of await readdir(sources, { recursive: true })) {
    if (name.endsWith('.ts') && (await readFile(new URL(name, sources), 'utf8')).includes('pins.json')) {
      naming.push(name);
    }
  }
  assert.deepEqual(naming, []);
});

test('dashboard (SF-398): visual_judgement is null without a current capture, the matching batch by case id (expected ones with their frozen criterion) while its capture is current, null for a stale one or one the approval does not bear out', async () => {
  await withDashboard('dash-visual-judgement', fakeActions(), async (dashboard, { jobs, job }) => {
    const judgementOf = async (): Promise<unknown> => JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', dashboard.url))).body).visual_judgement;
    assert.equal(await judgementOf(), null);
    // A capture of the job's iteration with one equal and two differing cases.
    const put = async (attempt: string): Promise<string> => {
      const cases: VisualCase[] = (['equal', 'different', 'different'] as const).map((status, position) => ({
        index: position + 1, id: `case-${position + 1}`, label: `Case ${position + 1}`, status, side: null, reason: null,
        files: Object.fromEntries((status === 'equal' ? ['base', 'change'] : ['base', 'change', 'diff']).map((role) => [role, `${visualFolder(attempt)}${role}-${position + 1}.png`])),
      }));
      const evidence = cases.flatMap((entry) => Object.entries(entry.files).map(([role, path]) => ({ kind: 'screenshot' as const, path, note: role, producer: 'visual', created_at: job.created_at })));
      const result = visualResult(1, 'pass', null, { target_commit: null, change_tree: null, profile_sha256: null, cases }, { evidence, omissions: [] }, { startedAt: job.created_at, endedAt: job.created_at }, attempt);
      return createHash('sha256').update(await readFile(await writeResultAt(commandClassic(jobs.dir('app', 'T-1'), 'visual', 1), result))).digest('hex');
    };
    const first = '20261215T100000000Z-0000000a';
    const sha256 = await put(first);
    // Differences without advice: still null.
    assert.equal(await judgementOf(), null);
    const verdicts = [{ id: 'case-2', kind: 'expected' as const, criterion: 'V1' }, { id: 'case-3', kind: 'unexpected' as const, reason: 'The header moved.' }];
    const eventOf = (attempt: string, sha: string, given: unknown[] = verdicts) => ({ ts: job.created_at, iteration: 1, type: 'visual_judgement' as const, version: 1 as const, created_at: job.created_at, attempt, sha256: sha, verdicts: given as never });
    await jobs.appendEvent('app', 'T-1', eventOf(first, sha256));
    // A later event that does not validate (another run, a missing case) changes nothing.
    await jobs.appendEvent('app', 'T-1', { ...eventOf(first, sha256), created_at: '2026-11-02T10:00:00.000Z' });
    await jobs.appendEvent('app', 'T-1', eventOf(first, sha256, [verdicts[0]!]));
    // Without the run's approval snapshot the expected verdict names no criterion: no verdict at all.
    assert.equal(await judgementOf(), null);
    // The approval frozen at the claim: V1 shown with its frozen text.
    const task = '# T-1: Lamps\n\n## Acceptance\n\n- [visual] The board shows the lamps.\n- The tests pass.\n';
    await freezeApprovedAcceptance(jobs.dir('app', 'T-1'), { read: async () => [{ ts: job.created_at, kind: 'plan_approved', by: 'you', sha256: taskSha256(task) }] }, job, task);
    assert.deepEqual(await judgementOf(), {
      sha256, verdicts: { 'case-2': { kind: 'expected', criterion: 'V1', text: '[visual] The board shows the lamps.' }, 'case-3': { kind: 'unexpected', reason: 'The header moved.' } },
    });
    // Newer captures: an ineligible V-number, or a stored criterion text, is no verdict; the older advice is stale.
    for (const [attempt, expected] of [['20261215T110000000Z-0000000b', { id: 'case-2', kind: 'expected', criterion: 'V2' }], ['20261215T120000000Z-0000000c', { ...verdicts[0], text: 'Anything.' }]] as const) {
      const newer = await put(attempt);
      assert.equal(await judgementOf(), null, attempt);
      await jobs.appendEvent('app', 'T-1', eventOf(attempt, newer, [expected, verdicts[1]]));
      assert.equal(await judgementOf(), null, attempt);
    }
  });
});

test('dashboard (SF-040): no reviewer or subscription in the data; the subscriptions, test event and nudge routes are gone', async () => {
  await withDashboard('dash-no-reviewer', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1', base))).body);
    assert.deepEqual(Object.keys(detail).sort(), ['confirm_actions', 'delivery', 'explanation', 'gate', 'history', 'iterations', 'job', 'last_review', 'lead', 'ledger', 'mr', 'mr_title', 'round_causes', 'settle_ids', 'steps_facts', 'stop_findings', 'visual_confirmation', 'visual_judgement', 'workflow_confirmation']);
    assert.equal(detail.last_review, null);
    const { jobs: all } = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body);
    assert.ok(all.every((job: Record<string, unknown>) => !('reviewer' in job)));
    assert.deepEqual([(await fetchRaw(new URL('api/subscriptions', base))).status], [404]);
    const origin = `http://127.0.0.1:${base.port}`;
    for (const action of ['test-event', 'nudge']) {
      const reply = await fetchRaw(new URL(`api/jobs/app/T-1/${action}`, base), { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
      assert.deepEqual([reply.status, reply.body], [405, ''], action);
    }
    const stream = await openStream(new URL('api/stream?job=app/T-1', base));
    try {
      // The opening events, each kind as its build ends, and the job; no subscriptions among them.
      await stream.next('job');
      await stream.opened();
      assert.deepEqual(stream.events.map((item) => item.event).sort(), ['coordinator', 'job', 'jobs', 'tickets', 'workspaces']);
    } finally {
      stream.close();
    }
  });
});

test('dashboard: the answer of a job has what opened its rounds, their costs and its stops, from the log as it is now; a job without a round and a stop has no such field', async () => {
  await withDashboard('dash-round-causes', fakeActions(), async (dashboard, { jobs, job }) => {
    const causesOf = async (ticket: string): Promise<unknown> => JSON.parse((await fetchRaw(new URL(`api/jobs/app/${ticket}`, dashboard.url))).body).round_causes;
    const first = { number: 1, cause: 'first', note: null, usd: 0.5, complete: true };
    assert.deepEqual(await causesOf('T-1'), { rounds: [first], before: null, outside: null, stops: [] });
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T11:00:00.000Z', iteration: 1, state: { from: 'awaiting_review', to: 'needs_human', error: { code: 'escalated', message: 'A reviewer disputes it.' } } });
    await jobs.write({ ...job, state: 'needs_human', error: { code: 'escalated', message: 'A reviewer disputes it.' } });
    const stop = { code: 'escalated', message: 'A reviewer disputes it.', at: '2026-11-01T11:00:00.000Z' };
    assert.deepEqual(await causesOf('T-1'), { rounds: [first], before: null, outside: null, stops: [{ ...stop, until: null }] });
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T11:30:00.000Z', iteration: 1, state: { from: 'needs_human', to: 'working' } });
    await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T11:30:01.000Z', iteration: 2, prompt: 'Keep the old name.', by: 'user' });
    // The second round has no meta.json yet, so its cost is not known.
    await jobs.write({ ...job, state: 'awaiting_review', iteration: 2 });
    assert.deepEqual(await causesOf('T-1'), {
      rounds: [first, { number: 2, cause: 'review', note: 'answer', usd: null, complete: false }], before: null, outside: null, stops: [{ ...stop, until: '2026-11-01T11:30:00.000Z' }],
    });
    assert.equal(await causesOf('T-0'), undefined);
  });
});

// What the watcher saved for a run, with its attempts.
const watched = (run: string, readAt: string, extra: Partial<WatcherRecord> = {}): WatcherRecord => ({
  run, round: 1, expensive: false, stopped: true, job: { usd: 0.5, complete: true }, model: 'claude-sonnet-5-5', read_at: readAt, cost: { usd: 0.12, complete: true }, summary: 'It waited for an answer.',
  claims: [{ kind: 'missing_in_text', text: 'The name was left open.', quote: 'Which name?', guess: false, round: null, at: '2026-11-01T11:00:00.000Z', rounds: [], stops: [{ code: 'implementer_question', at: '2026-11-01T11:00:00.000Z', waited_ms: 60_000 }] }],
  error: null, attempts: [{ at: readAt, usd: 0.12 }], ...extra,
});
const saveWatched = (jobs: JobStore, ticket: string, record: WatcherRecord): Promise<void> => writeFile(join(jobs.dir('app', ticket), 'watcher.json'), JSON.stringify(record));

test('dashboard: the answer of a job has the explanation of its own run without the attempts; one of an earlier run, a file that is no reading and none leave the field out; an open page gets a new one', async () => {
  await withDashboard('dash-watcher-detail', fakeActions(), async (dashboard, { jobs, job }) => {
    const watcherOf = async (ticket = 'T-1'): Promise<unknown> => JSON.parse((await fetchRaw(new URL(`api/jobs/app/${ticket}`, dashboard.url))).body).watcher;
    assert.equal(await watcherOf(), undefined);
    const record = watched(job.created_at, '2026-11-02T10:00:00.000Z');
    const { attempts: _attempts, ...shown } = record;
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    try {
      await stream.next('job');
      await stream.opened();
      await saveWatched(jobs, 'T-1', record);
      dashboard.refreshJob('app', 'T-1');
      assert.deepEqual((await stream.next('job', (sent) => sent.watcher !== undefined)).watcher, shown);
    } finally {
      stream.close();
    }
    assert.deepEqual(await watcherOf(), shown);
    assert.equal(await watcherOf('T-0'), undefined);
    await saveWatched(jobs, 'T-1', { ...record, run: '2026-10-01T10:00:00.000Z' });
    assert.equal(await watcherOf(), undefined);
    await saveWatched(jobs, 'T-1', { ...record, read_at: '2026-02-30T10:00:00.000Z' });
    assert.equal(await watcherOf(), undefined);
  });
});

test('dashboard: GET api/watcher answers with the proposals whatever the weeks and the workspace: null before the first try, then those of the file without the attempts, each claim with what its run is now, and "unreadable" for a cut file beside the readings', async () => {
  await withCoordinatorEnv('dash-proposals-config', () => withDashboard('dash-proposals', fakeActions(), async (dashboard, { jobs, job }) => {
    const queries = ['weeks=6', 'weeks=12', 'weeks=6&workspace=web'];
    const read = async (query: string): Promise<WatcherAnswer> => JSON.parse((await fetchRaw(new URL(`api/watcher?${query}`, dashboard.url))).body) as WatcherAnswer;
    for (const query of queries) {
      assert.equal((await read(query)).proposals, null, query);
    }
    const claim = (ticket: string, run: string) => ({ workspace: 'app', ticket, title: 'The demo', run, kind: 'other', guess: false, text: 'A cause.', quote: 'A quote.', round: 2, at: '2026-11-01T11:00:00.000Z' });
    const proposal = {
      title: 'Change it', change: 'So that it goes on.', where: 'setting', workspace: null, place: 'the rules', usd: 3, complete: false, waited_ms: 60_000, last_seen: '2026-11-01T11:00:00.000Z',
      proof: [claim('T-1', job.created_at), claim('T-1', '2026-10-01T10:00:00.000Z')],
    };
    const file = { tried_at: '2026-11-03T10:00:00.000Z', error: 'It broke.', renewed_at: '2026-11-02T10:00:00.000Z', model: 'claude-sonnet-5-5', jobs: 2, cost: { usd: 0.32, complete: true }, proposals: [proposal] };
    const path = join(jobs.root, '..', 'watcher-proposals.json');
    await writeFile(path, JSON.stringify({ ...file, attempts: [{ at: '2026-11-03T10:01:00.000Z', usd: 0.2 }] }));
    const shown = { ...proposal, id: proposalId(proposal), proof: proposal.proof.map((one, index) => ({ ...one, standing: ['current', 'gone'][index] })) };
    for (const query of queries) {
      assert.deepEqual((await read(query)).proposals, { ...file, proposals: [{ ...shown, open: true }], answered: [] }, query);
    }
    const given = { answer: 'yes', at: '2026-11-03T11:00:00.000Z' };
    await writeFile(join(jobs.root, '..', 'watcher-answers.json'), JSON.stringify({ answers: [{ id: shown.id, ...given, ticket: { workspace: 'app', ticket: 'T-1' }, proposal }] }));
    assert.deepEqual((await read('weeks=6')).proposals, { ...file, proposals: [{ ...shown, open: false }], answered: [{ ...shown, ...given, ticket: { workspace: 'app', ticket: 'T-1', standing: 'current' } }] });
    await writeFile(path, JSON.stringify(file).slice(0, -20));
    const cut = await read('weeks=6');
    assert.deepEqual([cut.proposals, cut.on, cut.readings], ['unreadable', true, []]);
  }));
});

// The proposals of a state folder, by their titles, and what the file of the answers has of each.
const watcherProposal = (title: string) => ({
  title, change: 'So that it goes on.', where: 'ticket', workspace: 'app', place: null, usd: 3, complete: true, waited_ms: 0, last_seen: '2026-11-01T11:00:00.000Z',
  proof: [{ workspace: 'app', ticket: 'T-1', title: null, run: '2026-11-01T10:00:00.000Z', kind: 'other', guess: false, text: `Cause of ${title}.`, quote: 'A quote.', round: 2, at: null }],
});
async function saveProposals(state: string, ...titles: string[]): Promise<{ ids: string[]; answers(): Promise<unknown[]> }> {
  const proposals = titles.map(watcherProposal);
  await writeFile(join(state, 'watcher-proposals.json'), JSON.stringify({ tried_at: '2026-11-02T10:00:00.000Z', error: null, attempts: [], renewed_at: '2026-11-02T10:00:00.000Z', model: 'm', jobs: 1, cost: { usd: 1, complete: true }, proposals }));
  return {
    ids: proposals.map(proposalId),
    answers: async () => {
      const answers = await readAnswers(state);
      assert.ok(answers !== 'unreadable');
      return answers.map(({ answer, ticket, proposal }) => [proposal.title, answer, ticket === null ? null : `${ticket.workspace}/${ticket.ticket}`]);
    },
  };
}
const refusalOf = (reply: { status: number; body: string }): unknown[] => [reply.status, JSON.parse(reply.body).error?.code, JSON.parse(reply.body).error?.message];
const RENEWED = 'This proposal was renewed. Read the page again for the current ones.';

test('dashboard: POST api/watcher/answers saves an answer and gives the one in force; an unknown proposal and an unreadable file are 409, another body is 400, and it takes POST alone', async () => {
  const setup = fakeSetup([workspaceRow('app')]);
  await withDashboard('dash-watcher-answers', fakeActions(), async (dashboard, { state }) => {
    const base = dashboard.url;
    const { ids: [one, two], answers } = await saveProposals(state, 'One', 'Two');
    const reply = await act(base, 'api/watcher/answers', { proposal: one, answer: 'no' });
    assert.deepEqual([reply.status, JSON.parse(reply.body)], [200, { ok: true, result: { answer: 'no' } }]);
    assert.deepEqual([JSON.parse((await act(base, 'api/watcher/answers', { proposal: one, answer: 'yes' })).body).result, JSON.parse((await act(base, 'api/watcher/answers', { proposal: one, answer: 'no' })).body).result], [{ answer: 'yes' }, { answer: 'yes' }]);
    assert.deepEqual(await answers(), [['One', 'yes', null]]);
    assert.deepEqual(refusalOf(await act(base, 'api/watcher/answers', { proposal: '0'.repeat(16), answer: 'no' })), [409, 'proposal_gone', RENEWED]);
    for (const body of [
      {}, null, [], { proposal: two }, { answer: 'no' }, { proposal: two, answer: 'maybe' }, { proposal: two, answer: null }, { proposal: two, answer: 'no', ticket: 'T-1' }, { proposal: two!.toUpperCase().replace(/^./u, 'A'), answer: 'no' },
      { proposal: two!.slice(1), answer: 'no' }, { proposal: `${two}0`, answer: 'no' }, { proposal: `${two}\n`, answer: 'no' }, { proposal: 5, answer: 'no' },
    ]) {
      assert.deepEqual(refusalOf(await act(base, 'api/watcher/answers', body)), [400, 'invalid_body', 'watcher-answer expects {"proposal": <16 lowercase hexadecimal digits>, "answer": "yes" | "no"}; no other keys, no null.'], JSON.stringify(body));
    }
    const wrongOrigin = await act(base, 'api/watcher/answers', { proposal: two, answer: 'no' }, { headers: { origin: 'http://localhost:3000' } });
    assert.deepEqual([wrongOrigin.status, JSON.parse(wrongOrigin.body).error.code], [403, 'invalid_origin']);
    const read = await fetchRaw(new URL('api/watcher/answers', base));
    assert.deepEqual([read.status, read.headers.allow], [405, 'POST']);
    assert.deepEqual((await answers()).length, 1);
    await writeFile(join(state, 'watcher-answers.json'), '{');
    assert.deepEqual(refusalOf(await act(base, 'api/watcher/answers', { proposal: two, answer: 'no' })), [409, 'proposals_unreadable', 'The proposals could not be read.']);
    assert.equal(await readFile(join(state, 'watcher-answers.json'), 'utf8'), '{');
    assert.deepEqual(setup.calls, []);
  }, setup);
});

test('dashboard: the remote page answers a proposal as it makes its other changes', async () => {
  const { store, dashboard, remote } = await remoteDashboard('dash-watcher-answers-remote');
  try {
    const { ids: [one], answers } = await saveProposals(store.state, 'One');
    const host = 'pc.tail1234.ts.net';
    const denied = await act(remote, 'api/watcher/answers', { proposal: one, answer: 'no' }, { host, headers: { origin: REMOTE } });
    assert.deepEqual([denied.status, await answers()], [403, []]);
    const reply = await act(remote, 'api/watcher/answers', { proposal: one, answer: 'no' }, { host, headers: { ...LOGIN, origin: REMOTE } });
    assert.deepEqual([reply.status, await answers()], [200, [['One', 'no', null]]]);
  } finally {
    await dashboard.close();
  }
});

test('dashboard: POST api/tickets with a proposal makes the ticket as without it and answers the proposal with yes and the ticket that was made; when that cannot be saved the ticket stands and the result says why; a refused ticket answers nothing, and an ID of another form is 400 before a ticket is made', async () => {
  const setup = fakeSetup([workspaceRow('app'), workspaceRow('web')]);
  await withDashboard('dash-watcher-ticket', fakeActions(), async (dashboard, { state }) => {
    const base = dashboard.url;
    const { ids: [one, two], answers } = await saveProposals(state, 'One', 'Two');
    const input = { workspace: 'web', ticket: 'W-5', title: 'Another title', request: 'Words.' };
    const made = { workspace: 'web', ticket: 'W-5', path: '.software-factory/W-5.md', base: 'main' };
    const create = async (extra: Record<string, unknown>) => {
      const reply = await act(base, 'api/tickets', { ...input, ...extra });
      return [reply.status, JSON.parse(reply.body).result ?? JSON.parse(reply.body).error.code];
    };
    assert.deepEqual([await create({}), await answers()], [[200, made], []]);
    assert.deepEqual([await create({ proposal: one }), await answers()], [[200, made], [['One', 'yes', 'web/W-5']]]);
    // The ticket is made without the proposal. A second one from the same proposal stands, and the answer keeps the first.
    assert.deepEqual(setup.calls, [['createTicket', input], ['createTicket', input]]);
    assert.deepEqual([await create({ ticket: 'W-6', proposal: one }), await answers()], [[200, { ...made, ticket: 'W-6', path: '.software-factory/W-6.md' }], [['One', 'yes', 'web/W-5']]]);
    assert.deepEqual(await create({ proposal: '0'.repeat(16) }), [200, { ...made, proposal_error: RENEWED }]);

    const before = setup.calls.length;
    for (const proposal of [two!.slice(1), 'A'.repeat(16), `${two}\n`, null, 7]) {
      assert.deepEqual(await create({ proposal }), [400, 'invalid_body'], String(proposal));
    }
    assert.equal(setup.calls.length, before);
    setup.answer = new FactoryError('ticket_exists', 'W-5 exists.');
    assert.equal((await create({ proposal: two }))[1], 'ticket_exists');
    setup.answer = undefined;
    assert.equal((await answers()).length, 1);
    // The file of the answers cannot be written: the reason names nothing of this machine, and an answer alone fails.
    const error = mock.method(console, 'error', () => undefined);
    await chmod(state, 0o500);
    try {
      const [status, result] = await create({ proposal: two });
      const alone = await act(base, 'api/watcher/answers', { proposal: two, answer: 'no' });
      assert.deepEqual([status, alone.status, JSON.parse(alone.body).error.code, result], [200, 500, 'internal_error', { ...made, proposal_error: JSON.parse(alone.body).error.message }]);
      assert.doesNotMatch(alone.body, /EACCES|watcher-answers/u);
      assert.equal(error.mock.callCount(), 2);
    } finally {
      await chmod(state, 0o700);
      error.mock.restore();
    }
    assert.equal((await answers()).length, 1);
  }, setup);
});

test('dashboard: GET api/watcher with weeks 6 or 12 and a workspace answers the readings of the period, whether the explanations are on, and both sums; any other query or a longer path is an empty 404, POST is 405; a registry that cannot be read is its error', async () => {
  await withCoordinatorEnv('dash-watcher-config', () => withDashboard('dash-watcher', fakeActions(), async (dashboard, { jobs, job }) => {
    const base = dashboard.url;
    const read = async (query: string): Promise<WatcherView> => {
      const reply = await fetchRaw(new URL(`api/watcher?${query}`, base));
      assert.deepEqual([reply.status, reply.headers['content-type']], [200, 'application/json; charset=utf-8']);
      return JSON.parse(reply.body) as WatcherView;
    };
    const empty = await read('weeks=6');
    assert.deepEqual([empty.on, empty.readings, empty.cost.usd, empty.job.usd], [true, [], null, null]);
    // The server's clock is the real one: one was read a moment ago, the other eight weeks ago.
    const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
    await saveWatched(jobs, 'T-1', watched(job.created_at, ago(0)));
    await jobs.writeTaskCopy('app', 'T-1', Buffer.from('---\nticket: T-1\ntitle: The demo\nbase: main\n---\n\n# T-1\n'));
    await saveWatched(jobs, 'T-0', watched(job.created_at, ago(56), { summary: null, claims: [], error: 'no claim had a proof', cost: { usd: 0.3, complete: true } }));
    const six = await read('weeks=6');
    assert.deepEqual(six.readings.map((one) => [one.workspace, one.ticket, one.title, one.state, one.archived, one.run, one.summary]), [['app', 'T-1', 'The demo', 'awaiting_review', false, job.created_at, 'It waited for an answer.']]);
    assert.deepEqual([six.cost, six.job, six.readings.some((one) => 'attempts' in one)], [{ usd: 0.12, complete: true }, { usd: 0.5, complete: true }, false]);
    const stats = JSON.parse((await fetchRaw(new URL('api/stats?weeks=6', base))).body) as { period: unknown };
    assert.deepEqual(six.period, stats.period);
    assert.deepEqual((await read('weeks=12&workspace=app')).readings.map((one) => [one.ticket, one.title, one.error]), [['T-1', 'The demo', null], ['T-0', null, 'no claim had a proof']]);
    assert.deepEqual((await read('weeks=12&workspace=web')).readings, []);
    await saveRegistry({ workspaces: {}, explain: { on: false } }, process.env.SF_CONFIG_DIR);
    const off = await read('weeks=6');
    assert.deepEqual([off.on, off.readings.length], [false, 1]);
    for (const query of ['', '?weeks=7', '?weeks=', '?weeks=06', '?days=7', '?weeks=6&days=7', '?weeks=6&x=1', '?weeks=6&weeks=6', '?weeks=6&workspace=../x', '?weeks=6&workspace=', '?weeks=6&workspace=app&workspace=web', '?workspace=app', '/x?weeks=6']) {
      const reply = await fetchRaw(new URL(`api/watcher${query}`, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], query);
    }
    const post = await act(base, 'api/watcher?weeks=6', {});
    assert.deepEqual([post.status, post.headers.allow], [405, 'GET']);
    await writeFile(join(process.env.SF_CONFIG_DIR!, 'workspaces.json'), '{ nope');
    const broken = await fetchRaw(new URL('api/watcher?weeks=6', base));
    assert.deepEqual([broken.status >= 400, JSON.parse(broken.body).error.code], [true, 'registry_invalid']);
  }));
});

test('dashboard: the detail\'s workflow_confirmation is the current run\'s batches projected without a write, each reason scrubbed again (the job\'s worktree); null for a job without a checkpoint', async () => {
  const { jobs, job } = await fixture('dash-confirmation');
  const worktree = join(temp, 'dash-confirmation-worktree');
  const shown: Job = { ...job, worktree };
  const dir = jobs.dir('app', 'T-1');
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
  };
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow: buildWorkflow('mini', JSON.stringify(template)).workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const digest = workflowSnapshotDigest(payload);
  await writeWorkflowSnapshot(dir, Buffer.from(JSON.stringify({ digest, payload })));
  const held = await tryLock(lockPath(dir));
  assert.ok('held' in held);
  const reason = `Retry: ${worktree}/logs/tests.log shows the runner was gone.`;
  try {
    const store = new WorkflowCheckpointStore(dir, shown, { freeText: (text: string) => text });
    await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, now: 0, edgeCapSettings: {} });
    const fields = { workspace: 'app', ticket: 'T-1', created_at: job.created_at, snapshot_digest: digest, origin: { step_id: 'a', attempt: null, iterations: 0 }, cause: { kind: 'infrastructure' as const, code: 'tests_unavailable' as const } };
    const request = {
      schema_version: 1 as const, id: requestId(fields), ...fields, category: 'infrastructure_error' as const, binding: 'infra', mode: 'propose' as const,
      offers: [{ action: 'retry', handler: 'retry', payload: { type: 'null' as const } }], evidence: [], requested_at: job.created_at, stop_code: 'tests_unavailable',
    };
    await store.stageDecisionRequest(request);
    const members = [{ request_id: request.id, head: null, action: 'retry', payload: null, reason, evidence: [], attempt: 1, vendor: 'codex' as const }];
    const batch = { workspace: 'app', ticket: 'T-1', created_at: job.created_at, snapshot_digest: digest, kind: 'urgent' as const, manual: false, members };
    await store.stageDecisionBatch({ schema_version: 1, id: batchId(batch), ...batch, frozen_at: job.created_at, receipt: null });
  } finally {
    await held.held.release();
  }
  const bytes = await readFile(join(dir, CHECKPOINT_FILE));
  const detail = await jobDetail(jobs, shown, true, fakeActions(), fakeSetup());
  const [view] = detail.workflow_confirmation!.batches;
  assert.deepEqual([view!.selector.startsWith('app/T-1@'), view!.kind, view!.receipt, view!.proposals.length], [true, 'urgent', null, 1]);
  // Never proposed by the arbiter for this head: derived stale, the file untouched.
  assert.equal(view!.disposition, 'stale');
  // Relative to the worktree whatever the environment holds (a TMPDIR above it or none).
  assert.equal(view!.proposals[0]!.reason, 'Retry: logs/tests.log shows the runner was gone.');
  assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
  assert.equal((await jobDetail(jobs, { ...job, ticket: 'T-0', state: 'failed' }, true, fakeActions(), fakeSetup())).workflow_confirmation, null);
});

test('dashboard (SF-219): the detail\'s lead: the clock of a running job to now, and of a pushed job to its push, with the size and target of its Task copy and the norms', async () => {
  const { jobs, job } = await fixture('dash-lead');
  const norms = join(temp, 'dash-lead-norms');
  await mkdir(norms, { recursive: true });
  await writeFile(join(norms, 'norms.json'), JSON.stringify({ version: 1, lead_time_hours: { small: 1 } }));
  // T-1 (test/support/dashboard-state.ts) started on 2026-11-01 and is awaiting_review; its Task copy says small.
  await jobs.writeTaskCopy('app', 'T-1', Buffer.from('---\nticket: T-1\ntitle: t\nbase: main\nsize: small\n---\n'));
  const before = Date.now();
  const running = (await jobDetail(jobs, job, true, fakeActions(), fakeSetup(), norms)).lead;
  const open = Math.round((before - Date.parse('2026-11-01T10:00:00.000Z')) / 1000);
  assert.deepEqual([running.size, running.target_hours, running.started_at, running.ready_at, running.done_at, running.returns], ['small', 1, '2026-11-01T10:00:00.000Z', null, null, 0]);
  assert.ok(running.seconds.working >= open && running.seconds.working < open + 60, String(running.seconds.working));
  assert.deepEqual([running.seconds.total, running.seconds.waiting_for_user, running.over_target], [running.seconds.working, 0, true]);

  // A pushed job without a Task copy: medium, the default target; a state the clock does not know
  // breaks nothing.
  const pushed: Job = { ...job, ticket: 'T-2', state: 'pushed' };
  await jobs.write(pushed);
  const change = (ts: string, from: string | null, to: string): Promise<void> => jobs.appendEvent('app', 'T-2', { ts, iteration: 0, state: { from, to } } as EventRecord);
  await change('2026-11-02T08:00:00.000Z', null, 'starting');
  await change('2026-11-02T08:00:00.000Z', 'starting', 'working');
  await change('2026-11-02T09:00:00.000Z', 'working', 'ready_for_human_review');
  await change('2026-11-02T09:30:00.000Z', 'ready_for_human_review', 'working');
  await change('2026-11-02T10:00:00.000Z', 'working', 'mystery');
  await change('2026-11-02T10:10:00.000Z', 'mystery', 'handed_over');
  await change('2026-11-02T12:10:00.000Z', 'handed_over', 'pushed');
  const detail = await jobDetail(jobs, pushed, true, fakeActions(), fakeSetup(), norms);
  assert.deepEqual(detail.lead, {
    size: 'medium', target_hours: 4, started_at: '2026-11-02T08:00:00.000Z', ready_at: '2026-11-02T09:00:00.000Z', done_at: '2026-11-02T12:10:00.000Z',
    seconds: { working: 5400, waiting_for_user: 1800, in_user_hands: 7200, parked: 0, total: 14_400 }, returns: 1, over_target: false,
  });
  assert.equal(detail.history.length, 7);
});

// One events.jsonl line of a fixture: a record at a fixed time, in iteration 1.
const eventLine = (record: Record<string, unknown>): string => `${JSON.stringify({ ts: '2026-11-05T10:00:00.000Z', iteration: 1, ...record })}\n`;
const toolUse = (id: string): Record<string, unknown> => ({ message: { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } } });
const toolResult = (id: string): Record<string, unknown> => ({ message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } } });

test('dashboard (SF-082): the job stream route pages events.jsonl by from and next; a pair split across pages keeps its id; guards answer 404', async () => {
  await withDashboard('dash-job-stream', fakeActions(), async (dashboard, { jobs }) => {
    const base = dashboard.url;
    const page = async (query = ''): Promise<{ entries: Array<Record<string, any>>; next: number; end: boolean }> => {
      const reply = await fetchRaw(new URL(`api/jobs/app/T-1/stream${query}`, base));
      assert.equal(reply.status, 200, query);
      assert.equal(reply.headers['content-type'], 'application/json; charset=utf-8');
      return JSON.parse(reply.body);
    };
    // The fixture's 6 lines, in line order: states, the prompt, text and tool, the result, the publish.
    const first = await page();
    assert.deepEqual([first.next, first.end], [6, true]);
    assert.deepEqual(first.entries.map((entry) => [entry.k, entry.t, entry.who]), [
      ['0', 'state', 'factory'], ['1', 'state', 'factory'], ['2', 'prompt', 'factory'], ['3.0', 'text', 'implementer'], ['3.1', 'tool', 'implementer'],
      ['4', 'result', 'implementer'], ['5.0', 'state', 'factory'], ['5.1', 'changes', 'factory'],
    ]);
    assert.deepEqual(first.entries[7], { t: 'changes', who: 'factory', files: 1, paths: ['README.md'], k: '5.1', ts: '2026-11-01T10:05:00.000Z', it: 1 });
    assert.deepEqual(await page('?from=4'), { ...first, entries: first.entries.slice(5) });

    // More than 2000 lines: a tool_use as the last line of one page, its result the first of the next.
    const lines: string[] = [];
    for (let line = 6; line < STREAM_PAGE_LINES - 1; line += 1) {
      lines.push(eventLine({ type: 'placeholders_removed', paths: [`p${line}`] }));
    }
    lines.push(eventLine(toolUse('split')), eventLine(toolResult('split')));
    for (let line = STREAM_PAGE_LINES + 1; line < 2050; line += 1) {
      lines.push(eventLine({ type: 'placeholders_removed', paths: [`p${line}`] }));
    }
    await appendFile(jobs.eventsPath('app', 'T-1'), lines.join(''));
    const one = await page('?from=0');
    assert.deepEqual([one.next, one.end], [STREAM_PAGE_LINES, false]);
    const last = one.entries.at(-1)!;
    assert.deepEqual([last.k, last.t, last.id, last.line], [String(STREAM_PAGE_LINES - 1), 'tool', 'split', 'Bash npm test']);
    const two = await page(`?from=${one.next}`);
    assert.deepEqual([two.next, two.end, two.entries.length], [2050, true, 2050 - STREAM_PAGE_LINES]);
    assert.deepEqual([two.entries[0]!.k, two.entries[0]!.t, two.entries[0]!.id, two.entries[0]!.out], [String(STREAM_PAGE_LINES), 'tool_result', 'split', '1 line']);
    assert.deepEqual(await page('?from=2050'), { entries: [], next: 2050, end: true });
    assert.deepEqual(await page('?from=999999999'), { entries: [], next: 999999999, end: true });

    // A job without events.jsonl; then the guards: an unknown job, a bad from.
    const none = await fetchRaw(new URL('api/jobs/app/T-0/stream?from=3', base));
    assert.deepEqual([none.status, JSON.parse(none.body)], [200, { entries: [], next: 0, end: true }]);
    for (const path of [
      'api/jobs/app/T-9/stream', 'api/jobs/app/T-9/stream?from=x', 'api/jobs/APP/T-1/stream', 'api/jobs/app/T-1/stream?from=-1',
      'api/jobs/app/T-1/stream?from=1234567890', 'api/jobs/app/T-1/stream?from=', 'api/jobs/app/T-1/stream?from=1.5', 'api/jobs/app/T-1/stream/x',
    ]) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
  });
});

test('dashboard (SF-082): the live stream sends the entries of each line from from, in line order, beside the unchanged event', async () => {
  await withDashboard('dash-job-entries', fakeActions(), async (dashboard, { jobs }) => {
    const stream = await openStream(new URL('api/stream?job=app/T-1', dashboard.url));
    try {
      const page = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1/stream', dashboard.url))).body);
      // The live entries of the existing lines are the page's.
      const live: Array<Record<string, unknown>> = [];
      for (let line = 0; line < 6; line += 1) {
        const event = await stream.next('entries');
        assert.equal(event.line, line);
        live.push(...event.entries);
      }
      assert.deepEqual(live, page.entries);

      // A tool_use, the page read, then its result appended: the result arrives live with the same id.
      await jobs.appendEvent('app', 'T-1', { ts: '2026-11-05T10:00:00.000Z', iteration: 1, ...toolUse('tu-live') } as EventRecord);
      assert.deepEqual((await stream.next('entries')).entries.map((entry: Record<string, unknown>) => [entry.t, entry.id]), [['tool', 'tu-live']]);
      const read = JSON.parse((await fetchRaw(new URL('api/jobs/app/T-1/stream?from=6', dashboard.url))).body);
      assert.deepEqual([read.next, read.entries.map((entry: Record<string, unknown>) => entry.id)], [7, ['tu-live']]);
      await jobs.appendEvent('app', 'T-1', { ts: '2026-11-05T10:00:01.000Z', iteration: 1, ...toolResult('tu-live') } as EventRecord);
      const result = await stream.next('entries');
      assert.deepEqual([result.line, result.entries[0].t, result.entries[0].id], [7, 'tool_result', 'tu-live']);

      // A review line, whose entry reads review.json, appended just before a plain line: it arrives first.
      await jobs.writeReview('app', 'T-1', 1, {
        reviewer: 'claude', verdict: 'fix', summary: 'One thing.', items: [{ severity: 'major', path: 'README.md', problem: 'P.', expected: 'E.' }],
        accepted_sensitive: [], cost_usd: 0.1, started_at: '2026-11-05T10:00:02.000Z', ended_at: '2026-11-05T10:00:03.000Z',
      });
      await appendFile(jobs.eventsPath('app', 'T-1'), eventLine({ type: 'review', reviewer: 'claude', verdict: 'fix', items: 1 }) + eventLine({ prompt: 'plain' }));
      const verdict = await stream.next('entries');
      assert.equal(verdict.line, 8);
      assert.deepEqual([verdict.entries[0].t, verdict.entries[0].summary, verdict.entries[0].items.length], ['verdict', 'One thing.', 1]);
      const plain = await stream.next('entries');
      assert.deepEqual([plain.line, plain.entries[0].t, plain.entries[0].text], [9, 'user', 'plain']);
      // The old event message is unchanged.
      assert.deepEqual(await stream.seen('event', (event) => event.line === 9), { line: 9, ts: '2026-11-05T10:00:00.000Z', iteration: 1, type: 'prompt', text: '12:00:00 [1] > plain' });

      // A line with no entries sends no entries event; from skips the earlier lines.
      await appendFile(jobs.eventsPath('app', 'T-1'), `not json\n${eventLine({ prompt: 'after' })}`);
      assert.equal((await stream.next('entries')).line, 11);
      const resumed = await openStream(new URL('api/stream?job=app/T-1&from=9', dashboard.url));
      try {
        assert.deepEqual([(await resumed.next('entries')).line, (await resumed.next('entries')).line], [9, 11]);
      } finally {
        resumed.close();
      }

      // A failed build (an invalid ledger.json for the verdict's ids) is logged and its line
      // skipped; the next line still comes.
      await writeFile(join(jobs.dir('app', 'T-1'), 'ledger.json'), 'not json');
      const logged: unknown[] = [];
      const log = console.error;
      console.error = (...args: unknown[]) => logged.push(...args);
      try {
        await appendFile(jobs.eventsPath('app', 'T-1'), eventLine({ type: 'review', reviewer: 'claude', verdict: 'fix', items: 1 }) + eventLine({ prompt: 'next' }));
        assert.equal((await stream.next('entries')).line, 13);
      } finally {
        console.error = log;
      }
      assert.match(String(logged[0]), /ledger\.json of app\/T-1 is not valid JSON/);
      assert.ok(!stream.events.some((item) => item.event === 'entries' && item.data.line === 12));
    } finally {
      stream.close();
    }
  });
});

test('dashboard (SF-079): the changes route lists the iterations and the files of a view; the file route serves one side of a listed file; every other pair, path or query is an empty 404', async () => {
  // A workspace with a job of two iterations: a.txt changed in both, b.txt added in the second.
  const repo = join(temp, 'dash-changes-repo');
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  await writeFile(join(repo, 'keep.txt'), 'keep\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  process.env.SF_CONFIG_DIR = join(temp, 'dash-changes-config');
  await saveRegistry({ workspaces: { web: { read_checkout: repo } } }, process.env.SF_CONFIG_DIR);
  const work = join(temp, 'dash-changes-work');
  execFileSync('git', ['clone', '-q', repo, work]);
  const state = join(temp, 'dash-changes-state');
  await mkdir(state, { recursive: true });
  const jobs = new JobStore(state);
  const job: Job = {
    workspace: 'web', ticket: 'W-1', branch: 'W-1-demo', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: base, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 1, gate_fixes: 0, gate_tokens: 0, state: 'awaiting_review', iteration: 2, session_id: 's1', mr: null,
    created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:05:00.000Z',
  };
  await jobs.write(job);
  for (const [n, files] of [[1, { 'a.txt': 'two\n' }], [2, { 'a.txt': 'three\n', 'b.txt': 'b\n' }]] as const) {
    for (const [path, text] of Object.entries(files)) {
      await writeFile(join(work, path), text);
    }
    const built = await buildPatch(work, base);
    await jobs.writeIteration('web', 'W-1', {
      report: 'r\n', patch: built.patch,
      meta: {
        iteration: n, started_at: '2026-11-01T10:00:00.000Z', ended_at: `2026-11-01T10:0${n}:00.000Z`, denials: [], changed_files: built.files,
        files: await fileChanges(work, base, built.files, () => ({ sensitive: 'no', scope: 'none' })), patch_truncated: false, submodule_changed: [],
        cost_usd: null, cost_usd_total: null, duration_ms: null, base_commit: base,
      },
    });
  }
  const dashboard = await startDashboard(0, state, jobs, fakeActions());
  try {
    const read = async (path: string): Promise<{ status: number; body: string; type: string | undefined }> => {
      const reply = await fetchRaw(new URL(path, dashboard.url));
      return { status: reply.status, body: reply.body, type: reply.headers['content-type'] };
    };
    const ok = async (path: string): Promise<unknown> => {
      const reply = await read(path);
      assert.deepEqual([reply.status, reply.type], [200, 'application/json; charset=utf-8'], path);
      return JSON.parse(reply.body);
    };
    const file = (path: string, status: string, additions: number, deletions: number) => ({ path, status, additions, deletions, binary: false, unavailable: false });

    assert.deepEqual(await ok('api/jobs/web/W-1/changes'), {
      base: { ref: 'main', commit: base },
      iterations: [{ n: 1, ended_at: '2026-11-01T10:01:00.000Z', truncated: false, base_commit: base }, { n: 2, ended_at: '2026-11-01T10:02:00.000Z', truncated: false, base_commit: base }],
    });
    assert.deepEqual(await ok('api/jobs/web/W-1/changes?from=base&to=2'), { files: [file('a.txt', 'modified', 1, 1), file('b.txt', 'added', 1, 0)], more: false });
    assert.deepEqual(await ok('api/jobs/web/W-1/changes?to=1&from=base'), { files: [file('a.txt', 'modified', 1, 1)], more: false });
    assert.deepEqual(await ok('api/jobs/web/W-1/changes?from=1&to=2'), { files: [file('a.txt', 'modified', 1, 1), file('b.txt', 'added', 1, 0)], more: false });
    assert.deepEqual(await ok('api/jobs/web/W-1/file?at=base&path=a.txt'), { kind: 'text', text: 'one\n' });
    assert.deepEqual(await ok('api/jobs/web/W-1/file?at=base&of=1&path=a.txt'), { kind: 'text', text: 'one\n' });
    assert.deepEqual(await ok('api/jobs/web/W-1/file?at=1&path=a.txt'), { kind: 'text', text: 'two\n' });
    assert.deepEqual(await ok('api/jobs/web/W-1/file?at=2&path=a.txt'), { kind: 'text', text: 'three\n' });
    assert.deepEqual(await ok('api/jobs/web/W-1/file?at=base&path=b.txt'), { kind: 'absent' });
    // b.txt is in the list of iteration 2 against 1, a view that shows iteration 1.
    assert.deepEqual(await ok('api/jobs/web/W-1/file?path=b.txt&at=1'), { kind: 'absent' });

    for (const path of [
      // Pairs that are no view, an iteration not published, malformed numbers, a half pair, other parameters.
      'changes?from=1&to=1', 'changes?from=2&to=1', 'changes?from=0&to=1', 'changes?from=base&to=3', 'changes?from=base&to=0', 'changes?from=base&to=01',
      'changes?from=base', 'changes?to=2', 'changes?from=base&to=2&x=1', 'changes?from=base&from=base&to=2', 'changes?from=1&to=2&to=2', 'changes?x=1', 'changes/x',
      // Paths of no list, outside the tree or of the Task directory; iterations not published; of beside a number; missing parts.
      'file?at=base&path=keep.txt', 'file?at=1&path=keep.txt', 'file?at=base&of=1&path=b.txt', 'file?at=1&path=../a.txt', 'file?at=1&path=%2Fa.txt',
      'file?at=1&path=.software-factory/W-1.md', 'file?at=3&path=a.txt', 'file?at=0&path=a.txt', 'file?at=base&of=3&path=a.txt', 'file?at=base&of=x&path=a.txt',
      'file?at=1&of=1&path=a.txt', 'file?at=1', 'file?path=a.txt', 'file?at=1&path=a.txt&path=b.txt', 'file?at=1&path=a.txt&x=1', 'file/x',
    ]) {
      assert.deepEqual(await read(`api/jobs/web/W-1/${path}`), { status: 404, body: '', type: undefined }, path);
    }
    // A job that does not exist, a bad name.
    for (const path of ['api/jobs/web/W-9/changes', 'api/jobs/web/..%2FW-1/changes', 'api/jobs/nope/W-1/file?at=1&path=a.txt']) {
      assert.deepEqual((await read(path)).status, 404, path);
    }
    // Read-only: a POST is not allowed.
    const posted = await fetchRaw(new URL('api/jobs/web/W-1/changes', dashboard.url), { method: 'POST', headers: { origin: `http://127.0.0.1:${dashboard.url.port}` } });
    assert.notEqual(posted.status, 200);
  } finally {
    await dashboard.close();
  }
});

test('dashboard (SF-080): mr-view reads the Execution\'s view (an empty 404 without MR text); mr-save and mr-reset take strict bodies, call it once, map its refusals and send the job\'s detail to the pages that show it', async () => {
  const fake = fakeActions({ state: 'ready_for_human_review', branch: 'T-1-demo', base: 'main', edited: true, prepared_commit: 'b'.repeat(40) });
  await withDashboard('dash-mr-screen', fake, async (dashboard) => {
    const base = dashboard.url;
    const view = await fetchRaw(new URL('api/jobs/app/T-1/mr-view', base));
    assert.deepEqual([view.status, view.body], [404, '']);
    assert.deepEqual(fake.calls, [['mergeRequestView', 'app', 'T-1']]);
    fake.mrView = { title: 'feat(T-1): Demo', body: '## What\nIt.', edited: false, problems: [{ field: 'body', message: 'Missing heading: ## Why.' }] };
    const shown = await fetchRaw(new URL('api/jobs/app/T-1/mr-view', base));
    assert.deepEqual([shown.status, shown.headers['content-type'], JSON.parse(shown.body)], [200, 'application/json; charset=utf-8', fake.mrView]);
    fake.calls.length = 0;
    for (const path of ['api/jobs/app/T-9/mr-view', 'api/jobs/app/T-1/mr-view?x=1', 'api/jobs/app/T-1/mr-view/x']) {
      assert.deepEqual([(await fetchRaw(new URL(path, base))).status], [404], path);
    }
    assert.deepEqual(fake.calls, []);

    const stream = await openStream(new URL('api/stream?job=app/T-1', base));
    await stream.next('job');
    const input = { title: 'feat(T-1): Demo', body: '## What\nIt.' };
    const saved = await act(base, 'api/jobs/app/T-1/mr-save', input);
    assert.deepEqual([saved.status, JSON.parse(saved.body).result.edited], [200, true]);
    assert.deepEqual(fake.calls, [['saveMr', 'app', 'T-1', input]]);
    assert.equal((await stream.next('job')).job.ticket, 'T-1');
    const moved = { ...input, branch: 'T-1-other', base: 'release' };
    assert.equal((await act(base, 'api/jobs/app/T-1/mr-save', moved)).status, 200);
    // An MR text near its 64 KiB bound passes, past the other actions' body limit once escaped.
    const long = { title: 'feat(T-1): Demo', body: '"\n'.repeat(32 * 1024) };
    assert.ok(Buffer.byteLength(JSON.stringify(long)) > 128 * 1024);
    assert.equal((await act(base, 'api/jobs/app/T-1/mr-save', long)).status, 200);
    assert.equal((await act(base, 'api/jobs/app/T-1/mr-reset', {})).status, 200);
    assert.deepEqual(fake.calls.slice(1).map((call) => call[0] === 'saveMr' ? call[3] : call), [moved, long, ['resetMr', 'app', 'T-1']]);
    fake.calls.length = 0;

    for (const text of ['{}', '{"title":"x"}', '{"body":"x"}', '{"title":1,"body":""}', '{"title":"x","body":"y","extra":1}', '{"title":"x","body":"y","branch":null}', '{"title":"x","body":"y","base":2}', '[]', 'null']) {
      const reply = await act(base, 'api/jobs/app/T-1/mr-save', undefined, { body: text });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, { code: 'invalid_body', message: 'mr-save expects {"title": string, "body": string, "branch"?: string, "base"?: string}; no other keys, no null.' }], text);
    }
    assert.equal((await act(base, 'api/jobs/app/T-1/mr-reset', undefined, { body: '{"x":1}' })).status, 400);
    assert.deepEqual(fake.calls, []);

    for (const [code, status] of [['mr_text_invalid', 400], ['branch_locked', 409], ['base_unrelated', 409], ['branch_changed', 409], ['invalid_state', 409], ['runner_active', 409]] as const) {
      fake.answer = new FactoryError(code, `refused: ${code}`);
      for (const [path, body] of [['mr-save', input], ['mr-reset', {}]] as const) {
        const reply = await act(base, `api/jobs/app/T-1/${path}`, body);
        assert.deepEqual([reply.status, JSON.parse(reply.body).error], [status, { code, message: `refused: ${code}` }], `${path} ${code}`);
      }
    }
  });
});

test('dashboard api/queue/rule (SF-072): POST {"rule"} sets the rule at a usage limit reset; an unknown one is invalid_rule (400), a bad body invalid_body; the tickets payload shows it', async () => {
  const { QueueStore, RunQueue } = await import('../src/queue.js');
  const { fakeSetup } = await import('./support/dashboard-client.js');
  const dir = join(temp, 'dash-queue-rule-store');
  await mkdir(dir, { recursive: true });
  const store = new QueueStore(dir, 3);
  const jobs = new JobStore(dir);
  const noSetup = { dependencyStates: async () => [], lastJobBase: async () => undefined };
  const queue = new RunQueue(store, { start: async () => ({}) as never, fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, noSetup, jobs);
  await withDashboard('dash-queue-rule-live', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const tickets = async () => JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).queue;
    assert.equal((await tickets()).on_limit, 'resume-then-queue');
    assert.deepEqual((await tickets()).limit_hold, null);
    for (const body of [{}, { rule: 1 }, { rule: 'wait', extra: true }]) {
      const reply = await act(base, 'api/queue/rule', body);
      assert.deepEqual([reply.status, JSON.parse(reply.body).error.code], [400, 'invalid_body'], JSON.stringify(body));
    }
    const unknown = await act(base, 'api/queue/rule', { rule: 'never' });
    assert.deepEqual([unknown.status, JSON.parse(unknown.body).error.code], [400, 'invalid_rule']);
    const set = await act(base, 'api/queue/rule', { rule: 'wait' });
    assert.deepEqual([set.status, JSON.parse(set.body)], [200, { ok: true, result: { on_limit: 'wait' } }]);
    await queue.idle();
    assert.equal((await store.read()).on_limit, 'wait');
    assert.equal((await tickets()).on_limit, 'wait');
  }, fakeSetup(), { queue });
  queue.close();
});

test('dashboard (SF-065): attachment_invalid (a Start, Restart or Resume whose Task file refers to an image that cannot be used) is a 409 with its message', async () => {
  const fake = fakeActions({ branch: 'T-5-demo', state: 'starting', check_after_minutes: 15, worktree: '/w/app/T-5' });
  await withDashboard('dash-attachment-invalid', fake, async (dashboard) => {
    const message = 'The Task file refers to images that cannot be used: T-5/1.png: missing.';
    fake.answer = new FactoryError('attachment_invalid', message);
    const reply = await act(dashboard.url, 'api/tickets/app/T-5/start', {});
    assert.deepEqual([reply.status, JSON.parse(reply.body).error], [409, { code: 'attachment_invalid', message }]);
  });
});

// A landed run of a ticket: its job.json (state pushed) and one landing mark in its events.jsonl,
// dated with merged_at when given, or undated; task: its task.md copy; archive: the run moved to
// <ticket>.<stamp>. Answers the run's directory name.
async function landedRun(jobs: JobStore, base: Job, workspace: string, ticket: string, run: { created_at: string; merged_at?: string; undated?: true; mr?: Job['mr']; task?: string; archive?: true }): Promise<string> {
  await jobs.write({ ...base, workspace, ticket, branch: `${ticket}-x`, state: 'pushed', iteration: 1, prepared_commit: 'a'.repeat(40), created_at: run.created_at, updated_at: run.created_at, mr: run.mr ?? null });
  const mark = { type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', mr_state: 'merged', iteration: 1 };
  await jobs.appendEvent(workspace, ticket, (run.undated === true ? mark : { ts: run.merged_at ?? run.created_at, ...mark, ...(run.merged_at === undefined ? {} : { merged_at: run.merged_at }) }) as unknown as EventRecord);
  if (run.task !== undefined) {
    await jobs.writeTaskCopy(workspace, ticket, Buffer.from(run.task));
  }
  return run.archive === true ? jobs.archive(workspace, ticket) : ticket;
}

// A record of the automatic landing for one run and revision (landedRun's: iteration 1, sha a…a).
async function landingRecord(state: string, workspace: string, ticket: string, created_at: string, status: LandingStatus, revision: { iteration: number; sha: string } = { iteration: 1, sha: 'a'.repeat(40) }): Promise<void> {
  const key = { workspace, ticket, created_at, ...revision };
  await writeLanding(state, landingId(key), {
    key, status, ready_at: created_at, retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null,
    merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null,
  });
}

const mergeMark = (ts: string): EventRecord => ({ ts, type: 'merge_request', action: 'merged', host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', mr_state: 'merged', iteration: 1, merged_at: ts }) as unknown as EventRecord;

// A landing record of the run and revision (landingRecord's), with what differs.
function landingOfRun(job: Job, status: LandingStatus, extra: Partial<LandingRecord> = {}): LandingRecord {
  return {
    key: { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, sha: job.prepared_commit ?? 'a'.repeat(40) }, status, ready_at: job.created_at,
    retries: 0, check_deadline: null, update_deadline: null, update_started_at: null, request_id: null, merge_commit: null, archive_dir: null, mr: null, updater: null, steps: {}, result: null, ...extra,
  };
}

// The rail's steps as [label, state, detail].
const railOf = (view: DeliveryView): Array<[string, string, string | null]> => view.steps.map((step) => [step.label, step.state, step.detail]);
const UPDATE_DETAIL = 'Pull, build, restart and the smoke test.';

test('dashboard: the detail\'s delivery: manual with the current exclusion over a stale one, or a released landing\'s reason; nothing with auto_land off; automatic with an owning record, its rail through the MR text, the base (the latest event, its conflict files) and the update', async () => {
  const { state, jobs, job } = await fixture('dash-delivery');
  const workspace: Workspace = { name: 'app', readCheckout: state, workCheckout: state, autoLand: true };
  const setup = { deliveryWorkspace: async () => workspace, dependencyStates: async () => [] };
  const deliveryOf = async (one: Job, mrText = false): Promise<DeliveryView> => deliveryView(jobs, one, setup, {
    events: await readFile(jobs.eventsPath('app', one.ticket), 'utf8'), landings: await listLandings(state), mrText,
  });
  const manual = { auto_land: true, update_pending: false, merged_outside_factory: false, mode: 'manual', reason: null, test_passed_at: null, conflict_files: [], steps: [], evidence: { tests: 'not_required', e2e: 'not_required' } };
  // A stale exclusion of an earlier pass is not the reason: the current eligibility is.
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:06:00.000Z', iteration: 1, type: 'landing_exclusion', created_at: job.created_at, landing_id: null, detail: 'This branch was pushed from your IDE checkout.' });
  const ready = { ...job, state: 'ready_for_human_review' as const, prepared_commit: null };
  assert.deepEqual(await deliveryOf(ready), { ...manual, reason: 'The job has no valid prepared commit.' });
  // auto_land off: manual, no reason; a workspace that cannot be read counts as off.
  workspace.autoLand = false;
  assert.deepEqual(await deliveryOf(ready), { ...manual, auto_land: false });
  workspace.autoLand = true;
  const failing = { ...setup, deliveryWorkspace: async (): Promise<Workspace> => Promise.reject(new Error('no such workspace')) };
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual(await deliveryView(jobs, ready, failing, { events: '', landings: await listLandings(state), mrText: false }), { ...manual, auto_land: false });
  } finally {
    logged.mock.restore();
  }

  // A released landing of the revision (finished, no archive): its reason, while no eligibility answers.
  const sha = 'a'.repeat(40);
  const waiting = { ...job, state: 'awaiting_review' as const, prepared_commit: sha };
  const released = landingOfRun(waiting, 'finished', { result: { code: 'remote_moved', reason: 'origin\'s T-1-demo moved.' } });
  await writeLanding(state, landingId(released.key), released);
  assert.deepEqual(await deliveryOf(waiting), { ...manual, reason: 'origin\'s T-1-demo moved.' });
  // A dispatched recovery (finished with code recovery) is no released landing.
  await writeLanding(state, landingId(released.key), { ...released, result: { code: 'recovery', reason: 'The recovery was dispatched.' } });
  assert.deepEqual(await deliveryOf(waiting), manual);
  // The job that recovery works on (landing_recovery naming the landing): automatic while it runs, the user's once it stops.
  const recovery = { landing_id: landingId(released.key), pushed_sha: sha, base_sha: 'b'.repeat(40), fix_parent_sha: null, mr: { host: 'github' as const, number: 7, url: 'https://github.com/o/r/pull/7' } };
  assert.deepEqual([(await deliveryOf({ ...waiting, state: 'working', landing_recovery: recovery })).mode, (await deliveryOf({ ...waiting, state: 'needs_human', landing_recovery: recovery })).mode], ['automatic', 'manual']);
  await rm(join(state, 'auto-land'), { recursive: true });

  // An owning record of the revision: automatic, the rail from the job, its log and the record.
  const landing = { ...job, state: 'ready_for_human_review' as const, prepared_commit: sha };
  const owning = landingOfRun(landing, 'pending');
  await writeLanding(state, landingId(owning.key), owning);
  const later = (...rows: Array<[string, string, string | null]>): Array<[string, string, string | null]> => rows;
  let view = await deliveryOf(landing, true);
  assert.deepEqual([view.mode, view.reason, view.update_pending], ['automatic', null, false]);
  assert.deepEqual(railOf(view), later(
    ['No tests to run', 'done', 'No test command applies to this run.'], ['The merge request text is written', 'done', null], ['Rebase on main', 'done', null],
    ['Push the branch and open the merge request', 'current', null], ['Merge when the checks pass', 'waiting', null], ['Archive the job and its Task', 'waiting', null],
  ));
  // Without the MR text and with the base still to prepare (the rebase in its conflict turn), the text is the current step.
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:06:30.000Z', iteration: 1, type: 'base_preparation', method: 'rebase', state: 'failed', landing_id: null, conflict_files: [] });
  assert.deepEqual(railOf(await deliveryOf(landing)).slice(1, 3), later(['The merge request text is written', 'current', null], ['Rebase on main', 'waiting', 'main moved on while the job ran. The rebase stopped.']));
  // The rebase stopped at conflicts: the base step failed with them; conflict_files lists them.
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:07:00.000Z', iteration: 1, type: 'base_preparation', method: 'rebase', state: 'failed', landing_id: null, conflict_files: ['a.ts', 'b c.ts'] });
  view = await deliveryOf(landing, true);
  assert.deepEqual(view.conflict_files, ['a.ts', 'b c.ts']);
  assert.deepEqual(railOf(view)[2], ['Rebase on main', 'failed', 'main moved on while the job ran. The rebase stopped with conflicts in 2 files.']);
  // The latest base event sets the step: the recovery's merge done (resolving x.ts); then archived, where
  // the rail ends. The files once in conflict stay listed; another landing's are not this one's.
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:07:30.000Z', iteration: 1, type: 'base_preparation', method: 'merge', state: 'failed', landing_id: 'f'.repeat(64), conflict_files: ['other.ts'] });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:08:00.000Z', iteration: 1, type: 'base_preparation', method: 'merge', state: 'done', landing_id: landingId(owning.key), conflict_files: ['a.ts', 'x.ts'] });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:08:30.000Z', iteration: 1, type: 'base_preparation', method: 'merge', state: 'done', landing_id: landingId(owning.key), conflict_files: [] });
  // A later preparation of another landing sets neither the step nor the files.
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:08:45.000Z', iteration: 1, type: 'base_preparation', method: 'merge', state: 'failed', landing_id: 'e'.repeat(64), conflict_files: ['late.ts'] });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T10:40:00.000Z', iteration: 1, type: 'merge_checked', base_commit: null, outcome: 'passed', duration_ms: 1 });
  await jobs.appendEvent('app', 'T-1', mergeMark('2026-11-01T10:41:00.000Z'));
  const archived = { ...owning, status: 'planner_wait' as const, archive_dir: 'jobs/app/T-1.20261101T110000Z' };
  await writeLanding(state, landingId(owning.key), archived);
  view = await deliveryOf(landing, true);
  assert.deepEqual([view.mode, view.update_pending, view.conflict_files], ['automatic', false, ['a.ts', 'b c.ts', 'x.ts']]);
  const landed = later(
    ['Merge main into the branch', 'done', null], ['Push the branch and open the merge request', 'done', null], ['Merged after the checks passed', 'done', null],
    ['Archive the job and its Task', 'done', null],
  );
  assert.deepEqual(railOf(view).slice(2), landed);
  // A landing of before, whose own update began: the rail goes on with it.
  await writeLanding(state, landingId(owning.key), { ...archived, status: 'updating', update_started_at: '2026-11-01T11:00:00.000Z' });
  view = await deliveryOf(landing, true);
  assert.equal(view.update_pending, true);
  assert.deepEqual(railOf(view).slice(2), [...landed, ['Update the factory', 'current', 'Pull running, build waiting, restart waiting, smoke test waiting.']]);
});

const NO_RECORD = 'The factory has no record that it merged this itself.';
const PASSED_BEFORE = `${NO_RECORD} Its last check before that passed, on the change as it was then.`;
const FAILED_BEFORE = `${NO_RECORD} Its last check before that failed.`;
const NO_CHECK_BEFORE = `${NO_RECORD} Its records hold no check before that.`;
const november = (time: string): string => `2026-11-01T${time}:00.000Z`;
const checkedAt = (time: string, outcome: unknown = 'passed'): Record<string, unknown> => ({ ts: november(time), iteration: 1, type: 'merge_checked', base_commit: null, outcome, duration_ms: 1 });
const markAt = (time: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ts: november(time), iteration: 1, type: 'merged_on_target', commit: null, target: 'main', ...extra });
const foundAt = (time: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ts: november(time), iteration: 1, type: 'merge_request', action: 'updated', host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', mr_state: 'merged', ...extra });
// Reads the merge step of an archived landing whose log holds the given events, and whether the view
// says that somebody outside the factory merged. request: the job's merge request.
async function mergeSteps(name: string) {
  const { jobs, job } = await fixture(name);
  return async (events: Array<Record<string, unknown>>, request: Job['mr'] = null): Promise<[string, string, string | null, boolean]> => {
    const landed: Job = { ...job, state: 'pushed', prepared_commit: 'a'.repeat(40), mr: request };
    const view = await archivedDelivery(jobs, landed, {
      events: events.map((event) => `${JSON.stringify(event)}\n`).join(''), record: landingOfRun(landed, 'finished', { archive_dir: 'jobs/app/T-1.20261101T130000Z', result: { code: 'landed', reason: 'Merged and archived.' } }), mrText: true,
    });
    assert.equal(view.steps.length, 6);
    return [...railOf(view)[4]!, view.merged_outside_factory];
  };
}
const requestOf = (extra: Partial<NonNullable<Job['mr']>> = {}): NonNullable<Job['mr']> => ({ host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', state: 'merged', ...extra });

test('dashboard: the merge step of a job that the factory merged names a pass of the last check before it, and no check otherwise; a log without a merge says only that it is merged', async () => {
  const stepOf = await mergeSteps('dash-merge-step-factory');
  const merge = mergeMark(november('12:00')) as unknown as Record<string, unknown>;
  const passed = ['Merged after the checks passed', 'done', null, false];
  const plain = ['Merged by the factory', 'done', null, false];
  const cases: Array<[string, Array<Record<string, unknown>>, unknown[]]> = [
    ['a pass', [checkedAt('11:50'), merge], passed],
    ['a failure, then a pass', [checkedAt('11:40', 'failed'), checkedAt('11:50'), merge], passed],
    ['no check', [merge], plain],
    ['a pass, then a failure', [checkedAt('11:40'), checkedAt('11:50', 'failed'), merge], plain],
    ['a pass after the merge only', [merge, checkedAt('12:10')], plain],
    ['a pass, then a check without a usable outcome', [checkedAt('11:40'), checkedAt('11:50', null), merge], plain],
    ['what comes after the merge changes nothing', [checkedAt('11:50'), merge, checkedAt('12:10', 'failed'), markAt('12:20', { how: 'hand' })], passed],
    ['a mark of an earlier time does not take the merge from the factory', [markAt('11:00', { how: 'hand' }), checkedAt('11:50'), merge], passed],
    ['the log names no merge', [checkedAt('11:50'), foundAt('11:55', { mr_state: 'open' })], ['Merged', 'done', null, false]],
  ];
  for (const [name, events, expected] of cases) {
    assert.deepEqual(await stepOf(events, requestOf()), expected, name);
  }
});

test('dashboard: the merge step of a job merged outside the factory says where the log found the merge and what the last check before it gave', async () => {
  const stepOf = await mergeSteps('dash-merge-step-outside');
  const merged_at = november('12:00');
  // Where it was merged, from the event alone.
  const open = requestOf({ state: 'open' });
  const places: Array<[string, Record<string, unknown>, Job['mr'], string]> = [
    ['a request on GitHub', foundAt('12:10', { merged_at }), requestOf(), 'Merged on GitHub'],
    ['a request on GitLab', foundAt('12:10', { merged_at, host: 'gitlab' }), null, 'Merged on GitLab'],
    ['a mark of the host without a recorded request', markAt('12:10', { how: 'host', mr_host: 'gitlab', merged_at }), null, 'Merged on GitLab'],
    ['a mark of the host without its name', markAt('12:10', { how: 'host', merged_at }), requestOf(), 'Merged on the host'],
    ['by hand with an open request', markAt('12:10', { how: 'hand', merged_at }), open, 'Merged into main outside the factory'],
    ['in the base', markAt('12:10', { how: 'base', merged_at }), null, 'Merged into main outside the factory'],
    ['without how, on release', markAt('12:10', { target: 'release', merged_at }), null, 'Merged into release outside the factory'],
    ['marked by the user', markAt('12:10', { how: 'user', merged_at }), null, 'Marked as merged'],
  ];
  for (const [name, event, request, label] of places) {
    assert.deepEqual(await stepOf([checkedAt('11:50'), event], request), [label, 'done', PASSED_BEFORE, true], name);
  }
  // A merge whose time nobody knows: no check is named, also not one that ended before it was found.
  for (const extra of [{}, { merged_at: 'yesterday' }, { merged_at: '2026-02-30T12:00:00Z' }]) {
    assert.deepEqual(await stepOf([checkedAt('11:50'), foundAt('12:10', extra)], requestOf()), ['Merged on GitHub', 'done', NO_RECORD, true], JSON.stringify(extra));
  }
  // What the check gave. Only a log without an eligible check says that there is none.
  const outcomes: Array<[unknown, string]> = [
    ['passed', 'Its last check before that passed, on the change as it was then.'], ['failed', 'Its last check before that failed.'], ['conflict', 'Its last check before that found a conflict.'],
    ['timed_out', 'Its last check before that timed out.'], ['aborted', 'Its last check before that was stopped.'],
    ['skipped', 'The result of its last check before that is unknown.'], [null, 'The result of its last check before that is unknown.'], ['toString', 'The result of its last check before that is unknown.'],
  ];
  const found = foundAt('12:10', { merged_at });
  const detailOf = async (events: Array<Record<string, unknown>>, request: Job['mr'] = requestOf()): Promise<string | null> => (await stepOf(events, request))[2];
  for (const [outcome, sentence] of outcomes) {
    assert.equal(await detailOf([checkedAt('11:40'), checkedAt('11:50', outcome), found]), `${NO_RECORD} ${sentence}`, String(outcome));
  }
  assert.equal(await detailOf([found]), NO_CHECK_BEFORE);

  // A check counts when it had ended by the moment of the merge, whatever offset names it.
  assert.equal(await detailOf([checkedAt('12:05'), found, checkedAt('12:20', 'failed')]), NO_CHECK_BEFORE);
  assert.equal(await detailOf([checkedAt('11:50'), checkedAt('12:05', 'failed'), found, checkedAt('12:20', 'failed')]), PASSED_BEFORE);
  for (const same of ['2026-11-01T10:00:00-02:00', '2026-11-01T14:00:00+02:00']) {
    assert.equal(await detailOf([checkedAt('12:00'), foundAt('12:10', { merged_at: same })]), PASSED_BEFORE, same);
    assert.equal(await detailOf([checkedAt('12:01'), foundAt('12:10', { merged_at: same })]), NO_CHECK_BEFORE, same);
  }
  assert.equal(await detailOf([checkedAt('11:50'), { ...checkedAt('12:00', 'failed'), ts: 'noon' }, found]), PASSED_BEFORE);
  // The one that ended last, whatever its place in the log; of the same moment, the later entry.
  assert.equal(await detailOf([checkedAt('11:50', 'failed'), checkedAt('11:40'), found]), FAILED_BEFORE);
  assert.equal(await detailOf([checkedAt('11:50', 'failed'), checkedAt('11:50'), found]), PASSED_BEFORE);
});

test('dashboard: of several marks of a merge outside the factory the earliest names the place, and the time is the job\'s request\'s, else the earliest mark\'s that has one', async () => {
  const stepOf = await mergeSteps('dash-merge-step-marks');
  const label = 'Merged into release outside the factory';
  const checks = [checkedAt('11:20'), checkedAt('11:40', 'failed')];
  const hand = { how: 'hand', target: 'release' };
  const host = markAt('12:00', { how: 'host', mr_host: 'gitlab', merged_at: november('11:30') });
  const user = markAt('12:00', { how: 'user', merged_at: november('11:50') });
  for (const marks of [[markAt('12:00', hand), host, user], [host, user, markAt('11:55', hand)]]) {
    assert.deepEqual(await stepOf([...checks, ...marks]), [label, 'done', PASSED_BEFORE, true]);
    assert.deepEqual(await stepOf([...checks, ...marks], requestOf({ merged_at: november('11:45') })), [label, 'done', FAILED_BEFORE, true]);
  }
});

test('dashboard: a live landing says that it was merged outside the factory once it is merged; a view without steps never does', async () => {
  const { state, jobs, job } = await fixture('dash-merge-step-live');
  const workspace: Workspace = { name: 'app', readCheckout: state, workCheckout: state, autoLand: true };
  const landing: Job = { ...job, state: 'pushed', prepared_commit: 'a'.repeat(40), mr: requestOf({ state: 'open' }) };
  const owning = landingOfRun(landing, 'pending');
  await writeLanding(state, landingId(owning.key), owning);
  const viewOf = async (one: Job, events: Array<Record<string, unknown>>): Promise<DeliveryView> => deliveryView(jobs, one, { deliveryWorkspace: async () => workspace, dependencyStates: async () => [] }, {
    events: events.map((event) => `${JSON.stringify(event)}\n`).join(''), landings: await listLandings(state), mrText: true,
  });
  const open = await viewOf(landing, [checkedAt('11:50')]);
  assert.deepEqual([open.mode, railOf(open)[4], open.merged_outside_factory], ['automatic', ['Merge when the checks pass', 'current', null], false]);
  const found = [checkedAt('11:50'), foundAt('12:10', { merged_at: november('12:00') })];
  const merged = await viewOf({ ...landing, mr: requestOf() }, found);
  assert.deepEqual([merged.mode, railOf(merged)[4], merged.merged_outside_factory], ['automatic', ['Merged on GitHub', 'done', PASSED_BEFORE], true]);
  const byHand = await archivedDelivery(jobs, { ...landing, mr: requestOf() }, { events: found.map((event) => `${JSON.stringify(event)}\n`).join(''), record: undefined, mrText: true });
  assert.deepEqual([byHand.mode, byHand.steps, byHand.merged_outside_factory], ['manual', [], false]);
});

test('dashboard: the delivery\'s proof: tests and e2e not required without a command or a record, missing without a proved pass; a pass proved on the reviewed tree with its end, on a proved reuse the original pass\'s end', async () => {
  const { state, jobs, job } = await fixture('dash-delivery-proof');
  const TREE = 'e'.repeat(40);
  const START = '2026-11-01T10:10:00.000Z';
  const END = '2026-11-01T10:11:30.000Z';
  const LATER = '2026-11-01T11:00:00.000Z';
  const meta = (iteration: number) => ({
    iteration, started_at: START, ended_at: END, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null, commit_tree: TREE,
  });
  await jobs.writeIteration('app', 'T-8', { report: '# Report\n', patch: Buffer.from(''), meta: meta(1) });
  await jobs.writeIteration('app', 'T-8', { report: '# Report\n', patch: Buffer.from(''), meta: meta(2) });
  // No test command and no record: neither check is required. The command alone: missing.
  const workspace: Workspace = { name: 'app', readCheckout: state, workCheckout: state };
  const setup = { deliveryWorkspace: async () => workspace, dependencyStates: async () => [] };
  const first = { ...job, ticket: 'T-8', branch: 'T-8-x', state: 'ready_for_human_review' as const, iteration: 1 };
  const proofOf = async (one: Job) => {
    const view = await deliveryView(jobs, one, setup, { events: '', landings: { records: [], unreadable: [] }, mrText: true });
    return [view.evidence, view.test_passed_at];
  };
  assert.deepEqual(await proofOf(first), [{ tests: 'not_required', e2e: 'not_required' }, null]);
  workspace.testCommand = 'npm test';
  assert.deepEqual(await proofOf(first), [{ tests: 'missing', e2e: 'not_required' }, null]);
  // The pass of iteration 1 on its reviewed tree: passed at its end.
  const classic: TestsRecord = { command: 'npm test', started_at: START, ended_at: END, duration_ms: 90_000, exit_code: 0, timed_out: false, outcome: 'passed', output: 'ok\n', output_truncated: false, tree: TREE };
  await jobs.writeTests('app', 'T-8', 1, classic, 'tests');
  const output = (text: string): OutputTail => {
    const tail = new OutputTail();
    tail.push(Buffer.from(text, 'utf8'));
    return tail;
  };
  const run = { cwd: state, output: output('ok\n'), proof: { tree: TREE } };
  const original = await recordCommandRun(jobs, first, 'tests', run, classic);
  await attachCommandResult(jobs, first, 'tests', run, classic, original!);
  assert.deepEqual(await proofOf(first), [{ tests: 'passed', e2e: 'not_required' }, END]);
  // The test command changed since that pass on the same tree: the pass proves nothing now.
  workspace.testCommand = 'npm run test:all';
  assert.deepEqual(await proofOf(first), [{ tests: 'missing', e2e: 'not_required' }, null]);
  workspace.testCommand = 'npm test';
  // Iteration 2 reuses it (the same tree and command): the original pass's end, not the reuse's.
  const second = { ...first, iteration: 2 };
  const reuse: TestsRecord = { ...classic, started_at: LATER, ended_at: LATER, duration_ms: 0, output: '', reused: { iteration: 1, started_at: START, duration_ms: 90_000 } };
  await jobs.writeTests('app', 'T-8', 2, reuse, 'tests');
  const again = { cwd: state, output: output(''), proof: { tree: TREE, source: { iteration: 1, attempt: original! } } };
  const own = await recordCommandRun(jobs, second, 'tests', again, reuse);
  await attachCommandResult(jobs, second, 'tests', again, reuse, own!);
  assert.deepEqual(await proofOf(second), [{ tests: 'passed', e2e: 'not_required' }, END]);
  // The landing's own proof (the screen's fallback on the prepared commit) names the same original
  // pass's end from the unified results, with no classic record read for it.
  assert.deepEqual(await commandProved(jobs, { ...second, engine: 'workflow' }, 'tests', TREE, 'npm test', TREE), { accepted: false, ended_at: END });
  // An e2e record makes the e2e required: without its proof, missing.
  await jobs.writeTests('app', 'T-8', 2, { ...classic, command: 'npm run e2e', outcome: 'failed', exit_code: 1 }, 'e2e');
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual((await proofOf(second))[0], { tests: 'passed', e2e: 'missing' });
  } finally {
    logged.mock.restore();
  }

  // The automatic rail's tests step says what proves the tests: "Tests passed" for a proved pass only.
  const railTests = async (one: Job): Promise<[string, string, string | null] | undefined> => {
    const landed = { ...one, prepared_commit: 'a'.repeat(40) };
    const owning = landingOfRun(landed, 'pending');
    await writeLanding(state, landingId(owning.key), owning);
    const quiet = mock.method(console, 'error', () => undefined);
    try {
      const view = await deliveryView(jobs, landed, { ...setup, deliveryWorkspace: async () => ({ ...workspace, autoLand: true }) }, { events: '', landings: await listLandings(state), mrText: false });
      return railOf(view)[0];
    } finally {
      quiet.mock.restore();
      await rm(join(state, 'auto-land'), { recursive: true, force: true });
    }
  };
  assert.deepEqual(await railTests(second), ['Tests passed', 'done', null]);
  // A failure the user accepted: named as one, never a pass.
  await jobs.writeIteration('app', 'T-8', { report: '# Report\n', patch: Buffer.from(''), meta: meta(3) });
  const third = { ...first, iteration: 3 };
  const failing: TestsRecord = { ...classic, started_at: LATER, ended_at: LATER, outcome: 'failed', exit_code: 1, output: 'not ok\n' };
  await jobs.writeTests('app', 'T-8', 3, failing, 'tests');
  const failed = { cwd: state, output: output('not ok\n'), proof: { tree: TREE } };
  const attempt = await recordCommandRun(jobs, third, 'tests', failed, failing);
  await attachCommandResult(jobs, third, 'tests', failed, failing, attempt!);
  await jobs.writeTests('app', 'T-8', 3, { ...failing, outcome: 'accepted_failing', accepted_at: LATER, accepted_from: 'failed' }, 'tests');
  assert.deepEqual((await proofOf(third))[0], { tests: 'accepted_failure', e2e: 'not_required' });
  assert.deepEqual(await railTests(third), ['Tests failed, accepted by you', 'done', 'The tests failed on this change and you accepted the failure.']);
  // No proof yet (another command configured now): no pass claimed, though later steps are done.
  workspace.testCommand = 'npm run test:all';
  assert.deepEqual(await railTests(third), ['No proved test pass', 'current', 'No passing test run proves the change as it is now.']);
  // No test command and no record of a run: nothing to prove, said so.
  delete workspace.testCommand;
  const fourth = { ...first, ticket: 'T-9', branch: 'T-9-x' };
  assert.deepEqual(await railTests(fourth), ['No tests to run', 'done', 'No test command applies to this run.']);
});

test('dashboard: an archived run\'s proof reads its unified results too: a pass there without the classic record is a pass with its end; an unreadable record is missing proof; no trace of a run is nothing to prove', async () => {
  const { state, jobs, job } = await fixture('dash-delivery-archived-proof');
  const TREE = 'e'.repeat(40);
  const END = '2026-11-01T10:11:30.000Z';
  const archived = { ...job, ticket: 'T-10', branch: 'T-10-x', state: 'pushed' as const, iteration: 1 };
  await jobs.write(archived);
  await jobs.writeIteration('app', 'T-10', { report: '# Report\n', patch: Buffer.from(''), meta: {
    iteration: 1, started_at: END, ended_at: END, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: null, cost_usd_total: null, duration_ms: null, commit_tree: TREE,
  } });
  const proofOf = async () => {
    const view = await archivedDelivery(jobs, archived, { events: '', record: undefined, mrText: true });
    return [view.evidence, view.test_passed_at];
  };
  assert.deepEqual(await proofOf(), [{ tests: 'not_required', e2e: 'not_required' }, null]);
  // A run with its unified result and evidence; then its classic record gone: the unified result proves it.
  const classic: TestsRecord = { command: 'npm test', started_at: END, ended_at: END, duration_ms: 1, exit_code: 0, timed_out: false, outcome: 'passed', output: 'ok\n', output_truncated: false, tree: TREE };
  await jobs.writeTests('app', 'T-10', 1, classic, 'tests');
  const tail = new OutputTail();
  tail.push(Buffer.from('ok\n', 'utf8'));
  const run = { cwd: state, output: tail, proof: { tree: TREE } };
  const attempt = await recordCommandRun(jobs, archived, 'tests', run, classic);
  await attachCommandResult(jobs, archived, 'tests', run, classic, attempt!);
  assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
  const dir = jobs.dir('app', 'T-10');
  // The classic record kept, its cited evidence file gone: missing proof, then passed again once it is back.
  const cited = join(dir, (await readCommandAttempt(jobs, archived, 'tests', 1, attempt!))!.evidence[0]!.path);
  const bytes = await readFile(cited);
  await rm(cited);
  assert.deepEqual(await proofOf(), [{ tests: 'missing', e2e: 'not_required' }, null]);
  await writeFile(cited, bytes);
  assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
  await rm(join(dir, 'tests-1.json'));
  assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
  const missing = [{ tests: 'missing', e2e: 'not_required' }, null];
  const logged = mock.method(console, 'error', () => undefined);
  try {
    // The pass proves the delivered change only on the reviewed tree: no reviewed tree recorded, missing.
    const meta = (await jobs.readMeta('app', 'T-10', 1))!;
    const { commit_tree: _tree, ...untreed } = meta;
    await jobs.writeIteration('app', 'T-10', { report: '# Report\n', patch: Buffer.from(''), meta: untreed });
    assert.deepEqual(await proofOf(), missing);
    await jobs.writeIteration('app', 'T-10', { report: '# Report\n', patch: Buffer.from(''), meta });
    assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
    // A newer pass whose proof names no tree, or another tree: missing, whatever the older pass proved.
    for (const proofTree of [undefined, 'f'.repeat(40)]) {
      const record: TestsRecord = { ...classic, started_at: '2026-11-01T10:30:00.000Z', ended_at: '2026-11-01T10:30:00.000Z', ...(proofTree === undefined ? { tree: undefined } : { tree: proofTree }) };
      const newer = { cwd: state, output: tail, proof: proofTree === undefined ? {} : { tree: proofTree } };
      const id = await recordCommandRun(jobs, archived, 'tests', newer, record);
      await attachCommandResult(jobs, archived, 'tests', newer, record, id!);
      await rm(join(dir, 'tests-1.json'), { force: true });
      assert.deepEqual(await proofOf(), missing, String(proofTree));
      for (const name of (await readdir(dir)).filter((each) => each.startsWith('tests-1.result-') && each.includes(id!))) {
        await rm(join(dir, name));
      }
      assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END], String(proofTree));
    }
    // A reuse of that pass (same tree and command): the original pass's end.
    // Each reuse starts later than the one before (an attempt id begins with its start).
    const reuse = async (source: string, at: string): Promise<string> => {
      const record: TestsRecord = { ...classic, started_at: at, ended_at: at, output: '', reused: { iteration: 1, started_at: END, duration_ms: 1 } };
      const again = { cwd: state, output: new OutputTail(), proof: { tree: TREE, source: { iteration: 1, attempt: source } } };
      const id = await recordCommandRun(jobs, archived, 'tests', again, record);
      await attachCommandResult(jobs, archived, 'tests', again, record, id!);
      await rm(join(dir, 'tests-1.json'), { force: true });
      return id!;
    };
    const reused = await reuse(attempt!, '2026-11-01T11:00:00.000Z');
    assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
    // The original's evidence unreadable: the reuse proves nothing.
    const original = (await readCommandAttempt(jobs, archived, 'tests', 1, attempt!))!;
    const evidence = join(dir, original.evidence[0]!.path);
    const kept = await readFile(evidence);
    await rm(evidence);
    assert.deepEqual(await proofOf(), missing);
    await writeFile(evidence, kept);
    // A reuse whose source is missing proves nothing; an older pass never stands in for it.
    await reuse('20200101T000000000Z-00000000', '2026-11-01T12:00:00.000Z');
    assert.deepEqual(await proofOf(), missing);
    await rm(join(dir, (await readdir(dir)).find((name) => name.startsWith('tests-1.result-') && !name.includes(attempt!) && !name.includes(reused))!));
    assert.deepEqual(await proofOf(), [{ tests: 'passed', e2e: 'not_required' }, END]);
    // A result file that cannot be read: missing, whatever older results say; with no other trace, still required.
    await writeFile(join(dir, 'tests-1.result-29991231T235959999Z-deadbeef.json'), '{not json');
    assert.deepEqual(await proofOf(), missing);
    for (const name of (await readdir(dir)).filter((each) => each.startsWith('tests-1.result-') && !each.includes('deadbeef'))) {
      await rm(join(dir, name));
    }
    assert.deepEqual(await proofOf(), missing);
    await rm(join(dir, 'tests-1.result-29991231T235959999Z-deadbeef.json'));
    // A record that cannot be read is missing proof, never "no tests to run".
    await writeFile(join(dir, 'tests-1.json'), '{not json');
    assert.deepEqual(await proofOf(), missing);
  } finally {
    logged.mock.restore();
  }
});

test('dashboard: GET api/jobs/<ws>/<ticket>/archived-mr?run=<created_at> answers the archived run\'s text, notes, merge request and landing (manual without a record; the update pending, done or failed), whatever a newer run does; any other key, query or run is an empty 404', async () => {
  await withDashboard('dash-archived-mr', fakeActions(), async (dashboard, { state, jobs, job }) => {
    const base = dashboard.url;
    const run = '2026-11-02T10:00:00.000Z';
    const sha = 'a'.repeat(40);
    const mr = { host: 'github' as const, number: 9, url: 'https://github.com/o/r/pull/9', state: 'merged' as const, merge_commit: sha };
    const landed: Job = { ...job, ticket: 'T-7', branch: 'T-7-landed', state: 'pushed', prepared_commit: sha, mr, created_at: run, updated_at: run };
    await jobs.write(landed);
    await jobs.writeMrText('app', 'T-7', 'feat(T-7): Land it\n\n## What\nIt lands.\n');
    await jobs.appendEvent('app', 'T-7', { ts: run, iteration: 1, type: 'base_preparation', method: 'rebase', state: 'failed', landing_id: null, conflict_files: ['x.ts'] });
    const name = await jobs.archive('app', 'T-7');
    const read = async (query: string) => {
      const reply = await fetchRaw(new URL(`api/jobs/app/T-7/archived-mr${query}`, base));
      return { status: reply.status, body: reply.status === 200 ? JSON.parse(reply.body) as ArchivedMrView : reply.body };
    };
    const ask = `?run=${encodeURIComponent(run)}`;
    // Landed by hand (no record): manual, no rail.
    const byHand = await read(ask);
    assert.equal(byHand.status, 200);
    const view = byHand.body as ArchivedMrView;
    assert.deepEqual({ ...view, delivery: { ...view.delivery, evidence: null } }, {
      workspace: 'app', ticket: 'T-7', created_at: run, branch: 'T-7-landed', base: 'main', notes: '', text: 'feat(T-7): Land it\n\n## What\nIt lands.\n', mr,
      delivery: { auto_land: false, update_pending: false, merged_outside_factory: false, mode: 'manual', reason: null, test_passed_at: null, conflict_files: ['x.ts'], steps: [], evidence: null },
    });
    // The automatic landing of the run, matched by its archive_dir, of the version whose landings updated the factory: the update pending, then done, then failed.
    const record = landingOfRun(landed, 'updating', { archive_dir: `jobs/app/${name}`, mr: { host: 'github', number: 9, url: mr.url }, update_started_at: run });
    await writeLanding(state, landingId(record.key), record);
    let delivery = ((await read(ask)).body as ArchivedMrView).delivery;
    assert.deepEqual([delivery.mode, delivery.update_pending, railOf(delivery).at(-1), railOf(delivery).at(-2)],
      ['automatic', true, ['Update the factory', 'current', 'Pull running, build waiting, restart waiting, smoke test waiting.'], ['Archive the job and its Task', 'done', null]]);
    // The recorded steps (src/update.ts's names) as the update goes: pulled, built (npm ci, build, typecheck), restarting.
    const built = { 'git pull --ff-only origin main': 0, 'npm ci': 0, 'npm run build': 0, 'npm run typecheck': 0 };
    await writeLanding(state, landingId(record.key), { ...record, steps: built });
    delivery = ((await read(ask)).body as ArchivedMrView).delivery;
    assert.deepEqual(railOf(delivery).at(-1), ['Update the factory', 'current', 'Pull done, build done, restart running, smoke test waiting.']);
    await writeLanding(state, landingId(record.key), { ...record, status: 'finished', steps: { ...built, restart: 0, smoke: 0 }, result: { code: 'updated', reason: 'The install is updated, sf serve restarted and its smoke passed.' } });
    const updated = (await read(ask)).body as ArchivedMrView;
    assert.deepEqual([updated.delivery.update_pending, railOf(updated.delivery).at(-1)], [false, ['Factory updated', 'done', UPDATE_DETAIL]]);
    await writeLanding(state, landingId(record.key), { ...record, status: 'finished', result: { code: 'smoke_failed', reason: 'The smoke of the updated install failed.' } });
    assert.deepEqual(railOf(((await read(ask)).body as ArchivedMrView).delivery).at(-1),
      ['Update the factory', 'failed', 'The smoke of the updated install failed. Pull failed, build waiting, restart waiting, smoke test waiting.']);
    // Failures where a step says so: the smoke after a restart, and a typecheck that failed and was rolled back.
    await writeLanding(state, landingId(record.key), { ...record, status: 'finished', steps: { ...built, restart: 0, smoke: 1 }, result: { code: 'smoke_failed', reason: 'The smoke of the updated install failed.' } });
    assert.deepEqual(railOf(((await read(ask)).body as ArchivedMrView).delivery).at(-1),
      ['Update the factory', 'failed', 'The smoke of the updated install failed. Pull done, build done, restart done, smoke test failed.']);
    await writeLanding(state, landingId(record.key), {
      ...record, status: 'finished', steps: { ...built, 'npm run typecheck': 2, 'git reset --hard 0123456789ab': 0 }, result: { code: 'update_failed', reason: 'The build failed; the install is back at its start.' },
    });
    assert.deepEqual(railOf(((await read(ask)).body as ArchivedMrView).delivery).at(-1),
      ['Update the factory', 'failed', 'The build failed; the install is back at its start. Pull done, build failed, restart waiting, smoke test waiting, rolled back.']);
    // Finished as landed, with an update begun or without one: the rail ends with the archive.
    for (const update_started_at of [run, null]) {
      await writeLanding(state, landingId(record.key), { ...record, update_started_at, status: 'finished', result: { code: 'landed', reason: 'Merged and archived.' } });
      const done = ((await read(ask)).body as ArchivedMrView).delivery;
      assert.deepEqual([done.mode, done.update_pending, railOf(done).at(-1)], ['automatic', false, ['Archive the job and its Task', 'done', null]]);
    }
    // A record of another archive or run is not this run's.
    await writeLanding(state, landingId(record.key), { ...record, archive_dir: 'jobs/app/T-7.20260101T000000Z' });
    assert.equal(((await read(ask)).body as ArchivedMrView).delivery.mode, 'manual');
    await writeLanding(state, landingId(record.key), { ...record, status: 'finished', result: { code: 'updated', reason: 'Updated.' } });

    // The run's messages after the merge: none without a record or for another run's, "broken" for one that is no
    // JSON or has a next try later than a date can be, all else as before; else each with its time and text, and with no name of an address.
    const plain = await read(ask);
    const kept = join(jobs.dir('app', name), 'landing-messages.json');
    const messages = [
      { step: 'tell_team', to: 'SF_TEAM_SECRET', text: 'T-7 is merged', attempts: 1, attempted_at: '2026-11-02T12:20:00.000Z', status: 'sent', reason: null },
      { step: 'tell_boss', to: 'SF_BOSS_SECRET', text: 'Merged', attempts: 1, attempted_at: '2026-11-02T12:20:00.000Z', status: 'pending', reason: 'SF_BOSS_SECRET has no https address in secrets.env or machine.env.' },
    ];
    await writeFile(kept, JSON.stringify({ version: 1, created_at: '2026-11-01T10:00:00.000Z', messages }));
    assert.deepEqual([await read(ask), 'messages' in (plain.body as ArchivedMrView)], [plain, false]);
    for (const broken of ['{not json', JSON.stringify({ version: 1, created_at: run, messages: [{ ...messages[1], attempted_at: '+275760-09-13T00:00:00.000Z' }] })]) {
      await writeFile(kept, broken);
      assert.deepEqual(await read(ask), { status: 200, body: { ...(plain.body as ArchivedMrView), messages: 'broken' } });
    }
    await writeFile(kept, JSON.stringify({ version: 1, created_at: run, messages }));
    const told = await read(ask);
    assert.deepEqual(told, { status: 200, body: { ...(plain.body as ArchivedMrView), messages: [
      { step: 'tell_team', status: 'sent', attempts: 1, attempted_at: '2026-11-02T12:20:00.000Z', next_at: null, reason: null, text: 'T-7 is merged' },
      { step: 'tell_boss', status: 'pending', attempts: 1, attempted_at: '2026-11-02T12:20:00.000Z', next_at: '2026-11-02T12:25:00.000Z', reason: 'No https address is set in secrets.env or machine.env.', text: 'Merged' },
    ] } });
    assert.doesNotMatch(JSON.stringify(told), /SF_\w+_SECRET/);

    // A newer live run of the ticket changes nothing of the archived answer.
    const before = await read(ask);
    await jobs.write({ ...landed, created_at: '2026-11-03T10:00:00.000Z', updated_at: '2026-11-03T10:00:00.000Z', state: 'working', prepared_commit: null, mr: null });
    await jobs.writeMrText('app', 'T-7', 'feat(T-7): Newer\n');
    assert.deepEqual(await read(ask), before);
    // The live run is no archived run; a missing, repeated, invalid or extra query, another ticket or a bad key: an empty 404.
    for (const query of ['', '?run=2026-11-03T10%3A00%3A00.000Z', `${ask}&run=${encodeURIComponent(run)}`, `${ask}&x=1`, '?run=2026-11-02', '?run=x', `?when=${encodeURIComponent(run)}`, '?run=2026-11-02T10%3A00%3A00.001Z']) {
      assert.deepEqual(await read(query), { status: 404, body: '' }, query);
    }
    for (const path of [`api/jobs/app/T-9/archived-mr${ask}`, `api/jobs/app/${name}/archived-mr${ask}`, `api/jobs/app/T%201/archived-mr${ask}`, `api/jobs/app/T-7/archived-mr/x${ask}`]) {
      const reply = await fetchRaw(new URL(path, base));
      assert.deepEqual([reply.status, reply.body], [404, ''], path);
    }
    // Not served without the token.
    const bare = await fetchRaw(new URL(`/api/jobs/app/T-7/archived-mr${ask}`, base));
    assert.deepEqual([bare.status, bare.body], [404, '']);
  });
});

test('dashboard landings: one listing of the job directories per 60 s, shared by concurrent callers; an events.jsonl is read again only when its device, inode, size or modification time changed', async () => {
  const { jobs, job } = await fixture('dash-landings-cache');
  let clock = Date.parse('2026-12-13T12:00:00.000Z');
  const landings = new Landings(jobs, { now: () => clock });
  const setup = fakeSetup();
  const listAll = mock.method(jobs, 'listAll');
  await landedRun(jobs, job, 'app', 'L-1', { created_at: '2026-12-13T10:00:00.000Z', merged_at: '2026-12-13T11:00:00.000Z' });
  const path = jobs.eventsPath('app', 'L-1');
  const second = new Date('2026-12-13T11:00:05.000Z');
  await fs.promises.utimes(path, second, second);

  // Two concurrent callers share one listing.
  const [first, again] = await Promise.all([landings.recent(setup), landings.recent(setup)]);
  assert.equal(listAll.mock.callCount(), 1);
  assert.deepEqual(first, again);
  assert.deepEqual(first, [{ workspace: 'app', ticket: 'L-1', title: 'L-1', created_at: '2026-12-13T10:00:00.000Z', merged_at: '2026-12-13T11:00:00.000Z', landing: null, archived_run: false }]);

  // Within 60 s the listing is reused: a new landing is not seen yet; at 60 s it is listed again.
  await landedRun(jobs, job, 'app', 'L-2', { created_at: '2026-12-13T10:30:00.000Z', merged_at: '2026-12-13T11:30:00.000Z' });
  clock += LANDINGS_READ_MS - 1;
  assert.deepEqual((await landings.recent(setup)).map((row) => row.ticket), ['L-1']);
  assert.equal(listAll.mock.callCount(), 1);
  clock += 1;
  assert.deepEqual((await landings.recent(setup)).map((row) => row.ticket), ['L-2', 'L-1']);
  assert.equal(listAll.mock.callCount(), 2);

  // The same identity (rewritten in place with the same size and modification time) is not parsed again.
  const rewrite = async (mergedAt: string, mtime: Date): Promise<void> => {
    await writeFile(path, `${JSON.stringify(mergeMark(mergedAt))}\n`);
    await fs.promises.utimes(path, mtime, mtime);
  };
  const before = (await stat(path)).size;
  await rewrite('2026-12-13T11:40:00.000Z', second);
  assert.equal((await stat(path)).size, before);
  const mergedOf = async (): Promise<string | null | undefined> => {
    clock += LANDINGS_READ_MS;
    return (await landings.recent(setup)).find((row) => row.ticket === 'L-1')?.merged_at;
  };
  assert.equal(await mergedOf(), '2026-12-13T11:00:00.000Z');
  // A changed modification time: parsed again.
  const later = new Date('2026-12-13T11:00:06.000Z');
  await fs.promises.utimes(path, later, later);
  assert.equal(await mergedOf(), '2026-12-13T11:40:00.000Z');
  // A changed size alone: parsed again.
  await rewrite('2026-12-13T11:50:00.000Z', later);
  assert.equal(await mergedOf(), '2026-12-13T11:40:00.000Z');
  await appendFile(path, '\n');
  await fs.promises.utimes(path, later, later);
  assert.equal(await mergedOf(), '2026-12-13T11:50:00.000Z');

  // A link in place of a log: that directory is left out, with its error on the console; the others stay.
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await rm(path);
    await symlink(jobs.eventsPath('app', 'L-2'), path);
    assert.deepEqual((await mergedOf()), undefined);
    assert.deepEqual((await landings.recent(setup)).map((row) => row.ticket), ['L-2']);
    assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes('app/L-1')));
  } finally {
    errors.mock.restore();
  }
});

test('dashboard landings: one row per Task, the run merged last (the mark\'s merge time, else its merged MR\'s), dated over undated, then the newest run; titled by the Task file, the run\'s own task.md, else the ticket; landing: the owning record of that run', async () => {
  const { state, jobs, job } = await fixture('dash-landings-rows');
  const landings = new Landings(jobs, { now: () => Date.parse('2026-12-13T12:00:00.000Z') });
  const setup = fakeSetup();
  setup.texts.set('app/D-1', '---\ntitle: Active title\n---\n');
  const mr = (merged_at: string): Job['mr'] => ({ host: 'github', number: 7, url: 'https://github.com/o/r/pull/7', state: 'merged', merged_at });
  // D-1: the archived run merged later wins over the newer run.
  await landedRun(jobs, job, 'app', 'D-1', { created_at: '2026-12-13T05:00:00.000Z', merged_at: '2026-12-13T09:00:00.000Z', archive: true });
  await landedRun(jobs, job, 'app', 'D-1', { created_at: '2026-12-13T06:00:00.000Z', merged_at: '2026-12-13T08:00:00.000Z' });
  await landingRecord(state, 'app', 'D-1', '2026-12-13T05:00:00.000Z', 'archiving');
  await landingRecord(state, 'app', 'D-1', '2026-12-13T06:00:00.000Z', 'pending');
  // D-2: a dated mark without a merge time loses to an undated mark whose run's MR merged at 07:00.
  await landedRun(jobs, job, 'app', 'D-2', { created_at: '2026-12-13T01:00:00.000Z', task: '---\ntitle: Archived copy title\n---\n', archive: true });
  await landedRun(jobs, job, 'app', 'D-2', { created_at: '2026-12-13T00:30:00.000Z', undated: true, mr: mr('2026-12-13T07:00:00.000Z'), task: '---\ntitle: Current copy title\n---\n' });
  await landingRecord(state, 'app', 'D-2', '2026-12-13T00:30:00.000Z', 'finished');
  // D-5: a mark without merged_at takes the merge time of the MR it names (landingMergeTime). The
  // owning landings of the same run but another revision (a later iteration, another prepared
  // commit) are not its landing, in update or smoke either.
  await landedRun(jobs, job, 'app', 'D-5', { created_at: '2026-12-13T02:00:00.000Z', mr: mr('2026-12-13T10:00:00.000Z') });
  await landingRecord(state, 'app', 'D-5', '2026-12-13T02:00:00.000Z', 'updating', { iteration: 2, sha: 'a'.repeat(40) });
  await landingRecord(state, 'app', 'D-5', '2026-12-13T02:00:00.000Z', 'pending', { iteration: 1, sha: 'b'.repeat(40) });
  // D-3: two undated runs: the newest one.
  await landedRun(jobs, job, 'app', 'D-3', { created_at: '2026-12-10T00:00:00.000Z', undated: true, archive: true });
  await landedRun(jobs, job, 'app', 'D-3', { created_at: '2026-12-11T00:00:00.000Z', undated: true });
  // D-6 at the 72-hour edge is recent; D-4 a millisecond before it is not.
  await landedRun(jobs, job, 'app', 'D-6', { created_at: '2026-12-10T00:00:00.000Z', merged_at: '2026-12-10T12:00:00.000Z' });
  await landedRun(jobs, job, 'app', 'D-4', { created_at: '2026-12-09T00:00:00.000Z', merged_at: '2026-12-10T11:59:59.999Z' });

  assert.deepEqual(await landings.recent(setup), [
    { workspace: 'app', ticket: 'D-5', title: 'D-5', created_at: '2026-12-13T02:00:00.000Z', merged_at: '2026-12-13T10:00:00.000Z', landing: null, archived_run: false },
    // The archived run shown: archived_run, so the page opens its merge request by its created_at.
    { workspace: 'app', ticket: 'D-1', title: 'Active title', created_at: '2026-12-13T05:00:00.000Z', merged_at: '2026-12-13T09:00:00.000Z', landing: 'archiving', archived_run: true },
    { workspace: 'app', ticket: 'D-2', title: 'Current copy title', created_at: '2026-12-13T00:30:00.000Z', merged_at: '2026-12-13T07:00:00.000Z', landing: null, archived_run: false },
    { workspace: 'app', ticket: 'D-6', title: 'D-6', created_at: '2026-12-10T00:00:00.000Z', merged_at: '2026-12-10T12:00:00.000Z', landing: null, archived_run: false },
  ]);
  assert.deepEqual((await landings.search(setup, null, 'd-')).landings, [
    { workspace: 'app', ticket: 'D-4', title: 'D-4', created_at: '2026-12-09T00:00:00.000Z', merged_at: '2026-12-10T11:59:59.999Z', landing: null, archived_run: false },
    { workspace: 'app', ticket: 'D-3', title: 'D-3', created_at: '2026-12-11T00:00:00.000Z', merged_at: null, landing: null, archived_run: false },
  ]);
});

// The clock of the cases below, and times a number of hours before it.
const LANDINGS_NOW = Date.parse('2026-12-13T12:00:00.000Z');
const hoursAgo = (hours: number): string => new Date(LANDINGS_NOW - Math.round(hours * 60 * 60_000)).toISOString();

// A landed run (landedRun) whose log changed last at changed.
async function landedAt(jobs: JobStore, base: Job, ticket: string, run: Parameters<typeof landedRun>[4], changed: string): Promise<string> {
  const dir = await landedRun(jobs, base, 'app', ticket, run);
  await fs.promises.utimes(jobs.eventsPath('app', dir), new Date(changed), new Date(changed));
  return dir;
}

// Runs work with every open of an event log passed to seen first, which may hold it back.
async function withLogOpens<T>(seen: (path: string) => void | Promise<void>, work: () => Promise<T>): Promise<T> {
  const open = fs.promises.open;
  const mocked = mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (String(args[0]).endsWith('events.jsonl')) {
      await seen(String(args[0]));
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('dashboard landings: recent leaves out unread a log that changed over five minutes before its window, one that cannot be read too, without a word; search reads it and leaves an unreadable one out with its warning', async () => {
  const { jobs, job } = await fixture('dash-landings-left-out');
  await rm(jobs.dir('app', job.ticket), { recursive: true });
  const setup = fakeSetup();
  await landedAt(jobs, job, 'N-1', { created_at: hoursAgo(5), merged_at: hoursAgo(4) }, hoursAgo(4));
  // Merged at the window's edge by the host's clock, the log changed up to five minutes before it.
  await landedAt(jobs, job, 'N-2', { created_at: hoursAgo(80), merged_at: hoursAgo(72) }, hoursAgo(72 + 5 / 60));
  // Merged before the window; its log changed within it, a day later.
  await landedAt(jobs, job, 'N-3', { created_at: hoursAgo(90), merged_at: hoursAgo(80) }, hoursAgo(50));
  await landedAt(jobs, job, 'N-4', { created_at: hoursAgo(200), merged_at: hoursAgo(190) }, hoursAgo(190));
  // A folder in the place of an old log.
  await landedAt(jobs, job, 'N-5', { created_at: hoursAgo(200), merged_at: hoursAgo(190) }, hoursAgo(190));
  const folder = jobs.eventsPath('app', 'N-5');
  await rm(folder);
  await mkdir(folder);
  await fs.promises.utimes(folder, new Date(hoursAgo(190)), new Date(hoursAgo(190)));

  const landings = new Landings(jobs, { now: () => LANDINGS_NOW });
  const opened: string[] = [];
  const errors = mock.method(console, 'error', () => undefined);
  try {
    await withLogOpens((path) => void opened.push(path), async () => {
      assert.deepEqual((await landings.recent(setup)).map((row) => row.ticket), ['N-1', 'N-2']);
      assert.deepEqual(opened.sort(), ['N-1', 'N-2', 'N-3'].map((ticket) => jobs.eventsPath('app', ticket)));
      assert.deepEqual(errors.mock.calls.map((call) => call.arguments), []);
      // A search right after it reads the log left out, and no other again.
      assert.deepEqual((await landings.search(setup, null, 'n-')).landings.map((row) => [row.ticket, row.merged_at]), [['N-3', hoursAgo(80)], ['N-4', hoursAgo(190)]]);
      assert.deepEqual(opened.slice(3), [jobs.eventsPath('app', 'N-4')]);
      assert.deepEqual(errors.mock.calls.map((call) => String(call.arguments[0])), ['warning: the landings of app/N-5 could not be read: events.jsonl is not a regular file']);
    });
  } finally {
    errors.mock.restore();
  }
});

test('dashboard landings: a Task landed twice, once in the window, is in recent with the later landing and not in search, nor is its archived Task file', async () => {
  const { jobs, job } = await fixture('dash-landings-twice');
  const setup = fakeSetup([], [], [{ workspace: 'app', ticket: 'T-20', title: 'Twice' }, { workspace: 'app', ticket: 'T-21', title: 'Once' }, { workspace: 'app', ticket: 'T-22', title: 'Never' }]);
  await landedAt(jobs, job, 'T-20', { created_at: hoursAgo(300), merged_at: hoursAgo(290), archive: true }, hoursAgo(290));
  await landedAt(jobs, job, 'T-20', { created_at: hoursAgo(9), merged_at: hoursAgo(8) }, hoursAgo(8));
  await landedAt(jobs, job, 'T-21', { created_at: hoursAgo(300), merged_at: hoursAgo(280) }, hoursAgo(280));
  // Whichever is asked first.
  for (const first of ['recent', 'search'] as const) {
    const landings = new Landings(jobs, { now: () => LANDINGS_NOW });
    if (first === 'recent') {
      await landings.recent(setup);
    }
    const found = await landings.search(setup, null, 't-2');
    assert.deepEqual([found.landings.map((row) => row.ticket), found.archived.map((row) => row.ticket)], [['T-21'], ['T-22']], first);
    assert.deepEqual((await landings.recent(setup)).map((row) => [row.ticket, row.created_at, row.merged_at, row.archived_run]), [['T-20', hoursAgo(9), hoursAgo(8), false]], first);
  }
});

test('dashboard landings: a finished full listing serves recent for 60 s, one that still runs does not hold it up; what a log told is kept until the log changes, by a listing that leaves it out too', async () => {
  const { jobs, job } = await fixture('dash-landings-listings');
  const setup = fakeSetup();
  let clock = LANDINGS_NOW;
  const landings = new Landings(jobs, { now: () => clock });
  await landedAt(jobs, job, 'K-1', { created_at: hoursAgo(5), merged_at: hoursAgo(4) }, hoursAgo(4));
  await landedAt(jobs, job, 'K-2', { created_at: hoursAgo(200), merged_at: hoursAgo(190) }, hoursAgo(190));
  const listAll = mock.method(jobs, 'listAll');
  const opened: string[] = [];
  const old = jobs.eventsPath('app', 'K-2');
  let release = (): void => undefined;
  let held: Promise<void> | undefined = new Promise((resolve) => {
    release = resolve;
  });
  let reach = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const recent = async (): Promise<string[]> => (await landings.recent(setup)).map((row) => row.ticket);
  const search = async (): Promise<string[]> => (await landings.search(setup, null, 'k-')).landings.map((row) => row.ticket);
  await withLogOpens(async (path) => {
    opened.push(path);
    if (path === old && held !== undefined) {
      reach();
      await held;
    }
  }, async () => {
    // The search's full listing waits for the old log: recent answers from a listing of its own.
    let searched = false;
    const searching = search().finally(() => {
      searched = true;
    });
    await reached;
    assert.deepEqual(await recent(), ['K-1']);
    assert.deepEqual([searched, listAll.mock.callCount()], [false, 2]);
    release();
    held = undefined;
    assert.deepEqual(await searching, ['K-2']);

    // Both listings are over: 60 s later a search lists again, and recent right after it does not, nor
    // is any log opened again.
    clock += LANDINGS_READ_MS;
    opened.length = 0;
    assert.deepEqual(await search(), ['K-2']);
    assert.equal(listAll.mock.callCount(), 3);
    assert.deepEqual(await recent(), ['K-1']);
    clock += LANDINGS_READ_MS - 1;
    assert.deepEqual(await recent(), ['K-1']);
    assert.equal(listAll.mock.callCount(), 3);
    // Then recent lists itself, which serves no search; the log it left out is still known.
    clock += 1;
    assert.deepEqual(await recent(), ['K-1']);
    assert.equal(listAll.mock.callCount(), 4);
    assert.deepEqual(await search(), ['K-2']);
    assert.equal(listAll.mock.callCount(), 5);
    assert.deepEqual(opened, []);
    // A log that changed is read again.
    await appendFile(old, '\n');
    clock += LANDINGS_READ_MS;
    assert.deepEqual(await search(), ['K-2']);
    assert.deepEqual(opened, [old]);
  });
});

test('dashboard landings: of two listings that read a log at once, before and after it changed, what the later look told is kept, whichever ends last', async () => {
  const setup = fakeSetup();
  for (const [index, last] of ['the earlier', 'the earlier, which cannot read the log', 'the later'].entries()) {
    const { jobs, job } = await fixture(`dash-landings-overlap-${index}`);
    await rm(jobs.dir('app', job.ticket), { recursive: true });
    let clock = LANDINGS_NOW;
    const landings = new Landings(jobs, { now: () => clock });
    await landedAt(jobs, job, 'O-1', { created_at: hoursAgo(5), merged_at: hoursAgo(4) }, hoursAgo(4));
    const log = jobs.eventsPath('app', 'O-1');
    // The opens of the log in their order, each held until it is told to go on or to fail.
    const opens: Array<{ go: () => void; fail: (error: Error) => void }> = [];
    let holding = true;
    let arrived = (): void => undefined;
    // Begins a listing and waits until it opens the log; its promise in a list, so it is not awaited too.
    const begin = async <T>(listing: () => Promise<T>): Promise<Promise<T>[]> => {
      const open = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const listed = listing();
      await open;
      return [listed];
    };
    const errors = mock.method(console, 'error', () => undefined);
    try {
      await withLogOpens(() => new Promise<void>((go, fail) => {
        opens.push({ go, fail });
        arrived();
        if (!holding) {
          go();
        }
      }), async () => {
        const [earlier] = await begin(() => landings.search(setup, null, 'o-'));
        await writeFile(log, (await readFile(log, 'utf8')).replaceAll(hoursAgo(4), hoursAgo(3)));
        await fs.promises.utimes(log, new Date(hoursAgo(3)), new Date(hoursAgo(3)));
        const [later] = await begin(() => landings.recent(setup));
        assert.equal(opens.length, 2);
        if (last === 'the later') {
          opens[0]!.go();
          await earlier;
          opens[1]!.go();
          await later;
        } else {
          opens[1]!.go();
          await later;
          if (last === 'the earlier') {
            opens[0]!.go();
          } else {
            opens[0]!.fail(new Error('the log cannot be opened'));
          }
          await earlier;
        }
        // The next listing opens no log.
        holding = false;
        clock += LANDINGS_READ_MS;
        assert.deepEqual((await landings.recent(setup)).map((row) => [row.ticket, row.merged_at]), [['O-1', hoursAgo(3)]], last);
        assert.equal(opens.length, 2, `the log is read again when ${last} ends last`);
      });
    } finally {
      errors.mock.restore();
    }
  }
});

test('dashboard landings: api/jobs and the stream\'s jobs event carry the Tasks landed within 72 hours', async () => {
  const store = await fixture('dash-landings-jobs');
  const hour = 60 * 60_000;
  const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
  const created = at(3 * hour), merged = at(hour);
  await landedRun(store.jobs, store.job, 'app', 'R-1', { created_at: created, merged_at: merged });
  await landedRun(store.jobs, store.job, 'app', 'R-2', { created_at: at(80 * hour), merged_at: at(73 * hour) });
  const setup = fakeSetup();
  setup.texts.set('app/R-1', '---\ntitle: Recent one\n---\n');
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup);
  try {
    const expected = [{ workspace: 'app', ticket: 'R-1', title: 'Recent one', created_at: created, merged_at: merged, landing: null, archived_run: false }];
    const body = JSON.parse((await fetchRaw(new URL('api/jobs', dashboard.url))).body);
    assert.deepEqual(body.landings, expected);
    const stream = await openStream(new URL('api/stream', dashboard.url));
    try {
      assert.deepEqual((await stream.next('jobs')).landings, expected);
    } finally {
      stream.close();
    }
  } finally {
    await dashboard.close();
  }
});

test('dashboard api/landings: older and undated landings and archived Task files matching q by key or title, any case, in ws or every workspace; an empty q answers nothing; another key or a repeated one is invalid_request (400)', async () => {
  const store = await fixture('dash-landings-search');
  const day = 24 * 60 * 60_000;
  const at = (ago: number): string => new Date(Date.now() - ago).toISOString();
  const older = at(5 * day);
  await landedRun(store.jobs, store.job, 'app', 'O-1', { created_at: at(6 * day), merged_at: older });
  await landedRun(store.jobs, store.job, 'app', 'O-2', { created_at: at(7 * day), undated: true });
  await landedRun(store.jobs, store.job, 'web', 'O-3', { created_at: at(6 * day), merged_at: older });
  await landedRun(store.jobs, store.job, 'app', 'R-1', { created_at: at(day / 2), merged_at: at(day / 4) });
  const setup = fakeSetup([], [], [
    { workspace: 'app', ticket: 'A-9', title: 'CSV archive' }, { workspace: 'app', ticket: 'O-1', title: 'Older CSV export' },
    { workspace: 'app', ticket: 'R-1', title: 'csv recent' }, { workspace: 'web', ticket: 'W-1', title: 'csv web' }, { workspace: 'web', ticket: 'W-2', title: 'Other' },
  ]);
  setup.texts.set('app/O-1', '---\ntitle: Older CSV export\n---\n');
  setup.texts.set('app/O-2', '---\ntitle: csv import\n---\n');
  setup.texts.set('web/O-3', '---\ntitle: Other\n---\n');
  setup.texts.set('app/R-1', '---\ntitle: csv recent\n---\n');
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup);
  try {
    const search = async (query: string): Promise<{ status: number; body: { landings?: Array<{ ticket: string; merged_at: string | null }>; archived?: Array<{ ticket: string }>; error?: { code: string } } }> => {
      const reply = await fetchRaw(new URL(`api/landings${query}`, dashboard.url));
      return { status: reply.status, body: JSON.parse(reply.body) };
    };
    const tickets = async (query: string): Promise<[string[], string[]]> => {
      const { status, body } = await search(query);
      assert.equal(status, 200, query);
      return [body.landings!.map((row) => row.ticket), body.archived!.map((row) => row.ticket)];
    };
    // By title, any case: the dated landing before the undated one; the recent R-1 left out; the
    // archived files of landed Tasks (O-1, R-1) left out.
    assert.deepEqual(await tickets('?q=CSV'), [['O-1', 'O-2'], ['A-9', 'W-1']]);
    assert.deepEqual(await tickets('?ws=&q=csv'), [['O-1', 'O-2'], ['A-9', 'W-1']]);
    assert.deepEqual((await search('?q=CSV')).body.landings!.map((row) => row.merged_at), [older, null]);
    // One workspace.
    assert.deepEqual(await tickets('?ws=web&q=csv'), [[], ['W-1']]);
    // By the ticket and by "<ws>/<ticket>".
    assert.deepEqual(await tickets('?q=WEB/o-3'), [['O-3'], []]);
    assert.deepEqual(await tickets('?q=o-2'), [['O-2'], []]);
    assert.deepEqual(await tickets('?q=r-1'), [[], []]);
    // No q, or an empty one: nothing.
    for (const query of ['', '?q=', '?ws=app', '?ws=app&q=']) {
      assert.deepEqual(await search(query), { status: 200, body: { landings: [], archived: [] } }, query);
    }
    // A repeated parameter, another key or a bad workspace name: refused.
    for (const query of ['?q=a&q=b', '?ws=app&ws=web&q=a', '?q=a&x=1', '?ws=..&q=a']) {
      const { status, body } = await search(query);
      assert.deepEqual([status, body.error?.code], [400, 'invalid_request'], query);
    }
  } finally {
    await dashboard.close();
  }
});

test('dashboard api/landings: without an archive the search has no archived plans; an archive that cannot be read fails the whole search with 500 and an empty body, its landings too, and the next search after the repair has the plans', async () => {
  const store = await fixture('dash-landings-unreadable');
  const older = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
  await landedRun(store.jobs, store.job, 'app', 'O-1', { created_at: older, merged_at: older });
  const setup = fakeSetup([workspaceRow('app'), workspaceRow('web')]);
  setup.texts.set('app/O-1', '---\ntitle: Older CSV export\n---\n');
  const logged = mock.method(console, 'error', () => undefined);
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), setup);
  try {
    const search = (query: string): ReturnType<typeof fetchRaw> => fetchRaw(new URL(`api/landings${query}`, dashboard.url));
    const found = async (query: string): Promise<[string[], string[]]> => {
      const reply = await search(query);
      assert.equal(reply.status, 200, query);
      const { landings, archived } = JSON.parse(reply.body) as Record<'landings' | 'archived', Array<{ ticket: string }>>;
      return [landings.map((row) => row.ticket), archived.map((row) => row.ticket)];
    };
    // Without an archive.
    assert.deepEqual(await found('?q=csv'), [['O-1'], []]);
    setup.archiveFailure = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    for (const query of ['?ws=app&q=csv', '?q=csv']) {
      const reply = await search(query);
      assert.deepEqual([reply.status, reply.body], [500, ''], query);
    }
    // The live listing still answers.
    assert.equal((await fetchRaw(new URL('api/tickets', dashboard.url))).status, 200);
    setup.archiveFailure = null;
    setup.rows.archived = [{ workspace: 'app', ticket: 'A-1', title: 'CSV app' }, { workspace: 'web', ticket: 'W-1', title: 'csv web' }];
    assert.deepEqual([await found('?q=csv'), await found('?ws=web&q=csv')], [[['O-1'], ['A-1', 'W-1']], [[], ['W-1']]]);
  } finally {
    await dashboard.close();
    logged.mock.restore();
  }
});

test('dashboard: the strip credits a reused pass only when its source is proved: the same command and tree, a pass of its own (no reuse), the start it names; an unproved reuse earns none, unified or classic', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  try {
    const sha = createHash('sha256').update('npm test', 'utf8').digest('hex');
    const tree = 'e'.repeat(40);
    const at = (minute: number): string => `2026-11-01T11:${String(minute).padStart(2, '0')}:00.000Z`;
    const attempt = (minute: number): string => `20261101T11${String(minute).padStart(2, '0')}00000Z-0000000${minute % 10}`;
    // A unified tests result of the iteration: a pass (reused_from: the iteration it took over) with its proof.
    const result = (iteration: number, minute: number, extra: { reused_from?: number | null; status?: string; proof?: Record<string, unknown> } = {}) => ({
      schema_version: 1, step: 'tests', attempt: attempt(minute), iteration, status: extra.status ?? 'pass', reason: null, classic_reason: null, reused_from: extra.reused_from ?? null,
      findings: [], omissions: [], evidence: [], metrics: { seconds: 1, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' },
      command_proof: { command_sha256: sha, started_at: at(minute), ended_at: at(minute), outcome: 'passed', tree, ...extra.proof },
    }) as unknown as ReviewResult;
    // A classic record of the iteration.
    const record = (minute: number, extra: Partial<TestsRecord> = {}): TestsRecord => ({
      command: 'npm test', started_at: at(minute), ended_at: at(minute), duration_ms: 0, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, tree, ...extra,
    });
    const job = { workspace: 'app', ticket: 'T-1', iteration: 2, state: 'ready_for_human_review', created_at: at(0), updated_at: at(0), prepared_commit: null } as unknown as Job;
    // The classic records each case gives, by iteration (tests only); no gate level.
    let records = new Map<number, TestsRecord>();
    const jobs = {
      readGateLevel: async () => undefined,
      readTests: async (_workspace: string, _ticket: string, number: number, kind: string) => (kind === 'tests' ? records.get(number) : undefined),
      dir: () => '/nowhere',
    } as unknown as JobStore;
    const tests = async (results: ReviewResult[]): Promise<unknown> => (await stepsFacts(jobs, job, {
      gate: true, results, events: '', landings: { records: [], unreadable: [] }, progress: null, configRoot: '/nowhere',
    })).checks.tests;

    // Unified: the source result of iteration 1, then the reuse of iteration 2 naming it.
    const source = result(1, 1);
    const reuse = (proof: Record<string, unknown> = {}) => result(2, 5, { reused_from: 1, proof: { source: { iteration: 1, attempt: source.attempt }, ...proof } });
    assert.equal(await tests([result(2, 5)]), 'passed', 'a fresh pass');
    assert.equal(await tests([source, reuse()]), 'passed', 'a proved reuse');
    const unproved: Array<[string, ReviewResult[]]> = [
      ['no source named', [source, result(2, 5, { reused_from: 1 })]],
      ['the source of another iteration than reused_from', [source, result(2, 5, { reused_from: 1, proof: { source: { iteration: 2, attempt: source.attempt } } })]],
      ['the source missing', [reuse()]],
      ['another tree', [source, reuse({ tree: 'f'.repeat(40) })]],
      ['no tree', [source, reuse({ tree: undefined })]],
      ['another command', [result(1, 1, { proof: { command_sha256: 'a'.repeat(64) } }), reuse()]],
      ['a source that reused in turn', [result(1, 1, { reused_from: 1 }), reuse()]],
      ['a source that failed', [result(1, 1, { status: 'fail' }), reuse()]],
    ];
    for (const [name, results] of unproved) {
      assert.equal(await tests(results), 'unavailable', name);
    }

    // Classic: the original run of iteration 1, then the reuse of iteration 2 naming its start.
    const original = record(1);
    const reused = (extra: Partial<TestsRecord> = {}): TestsRecord => record(5, { reused: { iteration: 1, started_at: original.started_at, duration_ms: 0 }, ...extra });
    records = new Map([[2, record(5)]]);
    assert.equal(await tests([]), 'passed', 'a fresh classic pass');
    records = new Map([[1, original], [2, reused()]]);
    assert.equal(await tests([]), 'passed', 'a proved classic reuse');
    const unprovedRecords: Array<[string, Map<number, TestsRecord>]> = [
      ['the original missing', new Map([[2, reused()]])],
      ['another tree', new Map([[1, record(1, { tree: 'f'.repeat(40) })], [2, reused()]])],
      ['no tree on the reuse', new Map([[1, original], [2, reused({ tree: undefined })]])],
      ['another command', new Map([[1, record(1, { command: 'npm run test' })], [2, reused()]])],
      ['another start', new Map([[1, record(2)], [2, reused()]])],
      ['an original that reused in turn', new Map([[1, record(1, { reused: { iteration: 1, started_at: at(0), duration_ms: 0 } })], [2, reused()]])],
      ['an original that failed', new Map([[1, record(1, { outcome: 'failed', exit_code: 1 })], [2, reused()]])],
      ['a later iteration named', new Map([[1, original], [2, reused({ reused: { iteration: 3, started_at: original.started_at, duration_ms: 0 } })]])],
      ['an Accept carrying a reuse', new Map([[1, original], [2, reused({ outcome: 'accepted_failing', exit_code: 1, accepted_from: 'failed', accepted_at: at(6) })]])],
    ];
    for (const [name, map] of unprovedRecords) {
      records = map;
      assert.equal(await tests([]), 'unavailable', name);
    }
  } finally {
    logged.mock.restore();
  }
});

// ---------- The managed preview on the job's detail ----------

// A job page's event stream with request headers (the remote port's Host and login): the job
// events as they come.
function headedStream(url: URL, headers: Record<string, string>): Promise<{ jobs: () => Array<Record<string, unknown>>; next: (count: number) => Promise<Record<string, unknown>>; close: () => void }> {
  return new Promise((resolve, reject) => {
    const details: Array<Record<string, unknown>> = [];
    const req = httpRequest(url, { headers }, (res) => {
      assert.equal(res.statusCode, 200);
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (/^event: job$/m.test(block)) {
            details.push(JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as Record<string, unknown>);
          }
        }
      });
      res.on('error', () => undefined);
      resolve({
        jobs: () => details,
        async next(count) {
          const deadline = Date.now() + 10_000;
          while (details.length < count && Date.now() < deadline) {
            await new Promise((done) => setTimeout(done, 25));
          }
          assert.ok(details.length >= count, `only ${details.length} job events`);
          return details[count - 1]!;
        },
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('dashboard: the job\'s managed preview, local and remote at once: the local port gets its port and link, the remote one the status alone, on GET and on every stream event (initial, a detail event, refreshJob); another hand-over\'s view is dropped; without the token or a listed login nothing is read', async () => {
  const store = await fixture('dash-preview');
  const saved = 'c'.repeat(40);
  const handover = { branch: 'T-1-demo', saved, base: 'b'.repeat(40), previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-01T11:00:00.000Z', checked_at: null, step: null };
  const job = { ...(await store.jobs.read('app', 'T-1'))!, state: 'handed_over' as const, engine: 'workflow' as const, prepared_commit: saved, handover };
  await store.jobs.write(job);
  const identity = { created_at: job.created_at, at: handover.at, saved };
  let view: PreviewView = { ...identity, status: 'starting' };
  const asked: string[] = [];
  // As ManagedPreview.statusFor: the view only for its own hand-over.
  const preview = { statusFor: (current: Job) => (asked.push(current.handover?.at ?? 'none'), current.created_at === view.created_at && current.handover?.at === view.at ? view : undefined) };
  const dashboard = await startDashboard(0, store.state, store.jobs, fakeActions(), undefined, { remoteOrigins: [REMOTE], remoteLogins: ['alice@github'], remotePort: 0, preview });
  const token = dashboard.url.pathname.split('/')[2]!;
  const remote = new URL(`http://127.0.0.1:${dashboard.remotePort}/d/${token}/`);
  const remoteHeaders = { host: 'pc.tail1234.ts.net', 'tailscale-user-login': 'alice@github' };
  const readBoth = async (): Promise<[Record<string, unknown>, Record<string, unknown>]> => {
    const [local, far] = await Promise.all([fetchRaw(new URL('api/jobs/app/T-1', dashboard.url)), fetchRaw(new URL('api/jobs/app/T-1', remote), { headers: remoteHeaders })]);
    assert.deepEqual([local.status, far.status], [200, 200]);
    return [JSON.parse(local.body).preview, JSON.parse(far.body).preview];
  };
  const local = await headedStream(new URL('api/stream?job=app/T-1', dashboard.url), {});
  const far = await headedStream(new URL('api/stream?job=app/T-1', remote), remoteHeaders);
  try {
    // Starting: the same on both ports.
    assert.deepEqual(await readBoth(), [{ ...identity, status: 'starting' }, { ...identity, status: 'starting' }]);
    assert.deepEqual([(await local.next(1)).preview, (await far.next(1)).preview], [{ ...identity, status: 'starting' }, { ...identity, status: 'starting' }]);
    // Ready, published through refreshJob: the local port's link, the remote's status alone.
    const port = 4173;
    view = { ...identity, status: 'ready', port, url: `http://127.0.0.1:${port}/` };
    dashboard.refreshJob('app', 'T-1');
    assert.deepEqual([(await local.next(2)).preview, (await far.next(2)).preview], [view, { ...identity, status: 'ready' }]);
    assert.deepEqual(await readBoth(), [view, { ...identity, status: 'ready' }]);
    // A detail event of the job's log: each stream's detail projected for its port.
    await store.jobs.appendEvent('app', 'T-1', { ts: '2026-11-01T11:01:00.000Z', iteration: 1, type: 'auto_land', action: 'checked' } as unknown as EventRecord);
    assert.deepEqual([(await local.next(3)).preview, (await far.next(3)).preview], [view, { ...identity, status: 'ready' }]);
    // Unavailable: its reason on both.
    view = { ...identity, status: 'unavailable', reason: 'process_exited' };
    dashboard.refreshJob('app', 'T-1');
    assert.deepEqual([(await local.next(4)).preview, (await far.next(4)).preview], [view, view]);
    // Another hand-over in job.json: the view of the old one is not shown.
    await store.jobs.write({ ...job, handover: { ...handover, at: '2026-11-01T12:00:00.000Z' } });
    dashboard.refreshJob('app', 'T-1');
    assert.deepEqual([(await local.next(5)).preview, (await far.next(5)).preview], [undefined, undefined]);
    assert.deepEqual(await readBoth(), [undefined, undefined]);
    assert.ok(asked.includes('2026-11-01T12:00:00.000Z'));
    // Without the token, or from an unlisted login: refused, nothing of the job.
    const bare = await fetchRaw(`http://127.0.0.1:${dashboard.url.port}/api/jobs/app/T-1`);
    const stranger = await fetchRaw(new URL('api/jobs/app/T-1', remote), { headers: { ...remoteHeaders, 'tailscale-user-login': 'mallory@github' } });
    for (const refused of [bare, stranger]) {
      assert.notEqual(refused.status, 200);
      assert.doesNotMatch(refused.body, /preview|4173/);
    }
  } finally {
    local.close();
    far.close();
    await dashboard.close();
  }
});

// Making another workflow a workspace's default, over the route and the files of a settings folder:
// app has notes, a complete definition, and careful, differences from classic.
const BOM = '﻿';
const settingsOf = (base: string): string => `schema_version: 1\nextends: ${base}\n`;
const CHANGED = 'The workflow file changed since it was read: Reload it.';
type DefaultBody = { id?: string; extends?: string; sha256?: string | null };

async function defaultWorld(name: string) {
  const { env, repo, configRoot, store, dashboard, remote } = await editorDashboard(name);
  const path = (file: string): string => join(configRoot, 'workflows', `${file}.yaml`);
  await mkdir(join(configRoot, 'workflows', 'app'));
  await writeFile(path('app/notes'), NOTES_FILE);
  await writeFile(path('app/careful'), CAREFUL_FILE);
  const read = (file = 'app'): Promise<string | null> => readFile(path(file), 'utf8').catch((error: NodeJS.ErrnoException) => {
    assert.equal(error.code, 'ENOENT');
    return null;
  });
  const now = async (): Promise<string | null> => {
    const text = await read();
    return text === null ? null : digestOf(text);
  };
  const ask = (body: unknown, workspace = 'app') => act(dashboard.url, `api/workspaces/${workspace}/workflow-overlay/default`, body);
  const rows = async () => (JSON.parse((await fetchRaw(new URL('api/workflow-list', dashboard.url))).body) as WorkflowListPayload).workspaces.find(({ workspace }) => workspace === 'app')!.rows!;
  return {
    env, repo, configRoot, store, dashboard, remote, path, read, now, ask, rows,
    put: (file: string, text: string | Buffer) => writeFile(path(file), text),
    drop: (file: string) => rm(path(file), { force: true }),
    // Changes the default over the file as it is, and gives what the answer says. The file has to be
    // the one that the answer names.
    change: async (body: DefaultBody): Promise<{ id: string; sha256: string; previous_extends: string }> => {
      const reply = await ask({ sha256: await now(), ...body });
      assert.equal(reply.status, 200, reply.body);
      const { ok, result, ...more } = JSON.parse(reply.body);
      assert.deepEqual([ok, more, Object.keys(result), result.sha256], [true, {}, ['id', 'sha256', 'previous_extends'], await now()]);
      assert.equal((await rows()).find((row) => row.default)?.id, result.id);
      return result;
    },
    // A refusal, which leaves the file as it is.
    refuse: async (body: DefaultBody, status: number, code: string, message: string | RegExp, what = JSON.stringify(body)): Promise<void> => {
      const kept = await read();
      const reply = await ask({ sha256: await now(), ...body });
      const { ok, error } = JSON.parse(reply.body);
      assert.deepEqual([reply.status, ok, error.code], [status, false, code], `${what}: ${reply.body}`);
      if (typeof message === 'string') {
        assert.equal(error.message, message, what);
      } else {
        assert.match(error.message, message, what);
      }
      assert.ok(!reply.body.includes(configRoot) && !reply.body.includes('/proc/'), reply.body);
      assert.equal(await read(), kept, what);
    },
  };
}

test('dashboard: the default of a workspace changes over POST only, on both listeners, behind the session, Origin, update and JSON checks; the body is strict, shared is no workflow of a row, and the shared settings and an unregistered workspace have no default', async () => {
  const world = await defaultWorld('dash-default-boundary');
  const { dashboard, remote, store } = world;
  const path = 'api/workspaces/app/workflow-overlay/default';
  const farHeaders = { ...LOGIN, origin: REMOTE, 'content-type': 'application/json' };
  const host = 'pc.tail1234.ts.net';
  const body = { id: 'notes', sha256: null };
  try {
    for (const [base, options] of [[dashboard.url, {}], [remote, { host, headers: farHeaders }]] as const) {
      for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH']) {
        const reply = await fetchRaw(new URL(path, base), { method, ...options });
        assert.deepEqual([reply.status, reply.body, reply.headers.allow], [405, '', 'POST'], `${method} on ${base.port}`);
      }
      for (const other of [`${path}?x=1`, `${path}/x`, `${path}/`]) {
        const reply = await act(base, other, body, options);
        assert.deepEqual([reply.status, reply.body, reply.headers.allow], [404, '', undefined], other);
      }
      assert.equal((await act(base, `/${path}`, body, options)).status, 404, 'without the token');
    }
    assert.equal((await act(dashboard.url, path, body, { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await act(dashboard.url, path, body, { headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal(JSON.parse((await act(dashboard.url, path, undefined, { body: '{"id":' })).body).error.code, 'invalid_json');
    await writeFile(markerPath(store.state), '{}');
    assert.equal(JSON.parse((await world.ask(body)).body).error.code, 'update_in_progress');
    await rm(markerPath(store.state));

    const hex = 'a'.repeat(64);
    for (const bad of [
      null, [], 'notes', {}, { id: 'notes' }, { sha256: null }, { id: 'notes', extends: 'notes', sha256: null }, { ...body, force: true }, { ...body, confirm: 'app' },
      { id: 'shared', sha256: null }, { id: 'Bad Name', sha256: null }, { id: '', sha256: null }, { id: '../web', sha256: null }, { id: 'notes\n', sha256: null }, { id: 1, sha256: null }, { id: null, sha256: null },
      { extends: 'Bad Name', sha256: null }, { extends: '_shared', sha256: null }, { extends: null, sha256: null },
      { id: 'notes', sha256: '' }, { id: 'notes', sha256: hex.toUpperCase() }, { id: 'notes', sha256: hex.slice(1) }, { id: 'notes', sha256: `${hex}a` }, { id: 'notes', sha256: 1 },
    ]) {
      const reply = await world.ask(bad);
      const { error } = JSON.parse(reply.body);
      assert.deepEqual([reply.status, error.code, error.message.startsWith('workflow-overlay-default expects either {"id": ')], [400, 'invalid_body', true], JSON.stringify(bad));
    }
    for (const workspace of ['_shared', 'nope', 'constructor']) {
      const reply = await world.ask(body, workspace);
      assert.deepEqual([reply.status, JSON.parse(reply.body).error], [400, { code: 'workspace_invalid', message: 'The workspace is not a registered workspace.' }], workspace);
    }
    assert.deepEqual([await world.read(), await world.read('_shared')], [null, null]);
    // The far listener writes as the near one does, without a second confirmation.
    const far = await act(remote, path, body, { host, headers: farHeaders });
    assert.deepEqual([far.status, JSON.parse(far.body)], [200, { ok: true, result: { id: 'notes', sha256: digestOf(settingsOf('notes')), previous_extends: 'classic' } }]);
    assert.equal(await world.read(), settingsOf('notes'));
  } finally {
    await dashboard.close();
  }
  await withDashboard('dash-default-off', fakeActions(), async (off) => {
    for (const method of ['GET', 'POST']) {
      assert.equal((await act(off.url, path, body, { method })).status, 404, `${method} without the editor`);
    }
  });
});

test('dashboard: a changed default replaces the value of extends alone, and Undo brings the former value back in the same bytes around it; the answer names the workflow by its own ID, also of a file of differences', async () => {
  const world = await defaultWorld('dash-default-bytes');
  try {
    const settings = (value: string, mark = '', eol = '\n'): string => `${mark}${['# Ours.', 'schema_version: 1', `extends: ${value}  # the usual one`, '', 'limits:', '  technical_failure_retries: 2'].join(eol)}`;
    // The quotes belong to the value: a name that needs none is written without.
    for (const [before, after, restored = before] of [
      [settings('classic'), settings('notes')], [settings('classic', BOM, '\r\n'), settings('notes', BOM, '\r\n')],
      [settings('"classic"'), settings('notes'), settings('classic')], ['{extends: classic, schema_version: 1}', '{extends: notes, schema_version: 1}'],
    ]) {
      await world.put('app', before!);
      const saved = await world.change({ id: 'notes' });
      assert.deepEqual([saved.id, saved.previous_extends, await world.read()], ['notes', 'classic', after]);
      const back = await world.change({ extends: saved.previous_extends, sha256: saved.sha256 });
      assert.deepEqual([back.id, back.previous_extends, await world.read()], ['classic', 'notes', restored]);
    }
    // A file of differences and a complete definition: the ID of the file, not that of its template.
    await world.put('app', settingsOf('classic'));
    assert.equal((await world.change({ id: 'careful' })).id, 'careful');
    assert.deepEqual(await world.change({ id: 'notes' }), { id: 'notes', sha256: digestOf(settingsOf('notes')), previous_extends: 'careful' });
    // A name that YAML reads as another type is quoted.
    await world.put('app/null', CAREFUL_FILE);
    assert.equal((await world.change({ id: 'null' })).id, 'null');
    assert.match((await world.read())!, /^extends: (["'])null\1$/m);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: a default changed without a settings file makes a minimal one, and Undo leaves the former choice in it; the workflow that the shared settings extend is written as shared, whenever they came, and an explicit classic beside them comes back as it was', async () => {
  const world = await defaultWorld('dash-default-shared');
  const follows = async (): Promise<string[]> => (await world.rows()).filter((row) => row.follows_shared).map(({ id }) => id);
  try {
    // Without shared settings.
    assert.deepEqual(await follows(), []);
    let saved = await world.change({ id: 'notes' });
    assert.deepEqual([saved.previous_extends, await world.read()], ['classic', settingsOf('notes')]);
    await world.change({ extends: saved.previous_extends, sha256: saved.sha256 });
    assert.equal(await world.read(), settingsOf('classic'));
    await world.change({ id: 'notes' });
    await world.change({ id: 'classic' });
    assert.equal(await world.read(), settingsOf('classic'));

    // With them, from an absent file: by Undo and by the row.
    await world.put('_shared', `${settingsOf('classic')}limits:\n  technical_failure_retries: 2\n`);
    await world.drop('app');
    assert.deepEqual(await follows(), ['classic']);
    saved = await world.change({ id: 'notes' });
    assert.deepEqual([saved.previous_extends, await world.read()], ['shared', settingsOf('notes')]);
    const back = await world.change({ extends: 'shared', sha256: saved.sha256 });
    assert.deepEqual([back.id, await world.read()], ['classic', settingsOf('shared')]);
    await world.change({ id: 'notes' });
    assert.deepEqual([(await world.change({ id: 'classic' })).id, await world.read()], ['classic', settingsOf('shared')]);

    // An explicit classic beside them is no shared one, and Undo keeps the difference.
    await world.put('app', settingsOf('classic'));
    saved = await world.change({ id: 'careful' });
    assert.equal(saved.previous_extends, 'classic');
    await world.change({ extends: 'classic', sha256: saved.sha256 });
    assert.equal(await world.read(), settingsOf('classic'));

    // The list was read without them: the save sees them all the same.
    await world.drop('_shared');
    await world.put('app', settingsOf('notes'));
    assert.deepEqual(await follows(), []);
    await world.put('_shared', settingsOf('classic'));
    await world.change({ id: 'classic' });
    assert.equal(await world.read(), settingsOf('shared'));
    // An own workflow's row never says that it follows them.
    assert.deepEqual((await world.rows()).map((row) => [row.id, row.follows_shared]), [['classic', true], ['careful', false], ['notes', false]]);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: a default is not changed over settings that another form of extends or a fault keeps from it: each refusal names the file and its line and leaves the file', async () => {
  const world = await defaultWorld('dash-default-refused');
  try {
    const byHand = (line: number): string => `workflows/app.yaml:${line}: Change extends in this file by hand.`;
    for (const [text, line] of [
      ['schema_version: 1\nextends: |-\n  classic\n', 2], ['schema_version: 1\nextends: &base classic\n', 2], ['schema_version: 1\nextends: !!str classic\n', 2],
    ] as const) {
      await world.put('app', text);
      await world.refuse({ id: 'notes' }, 400, 'overlay_invalid', byHand(line), text);
      await world.refuse({ extends: 'notes' }, 400, 'overlay_invalid', byHand(line), text);
    }
    // No extends at all: the settings themselves do not pass.
    await world.put('app', 'schema_version: 1\n');
    await world.refuse({ id: 'notes' }, 400, 'overlay_invalid', 'workflows/app.yaml:1:1: Required field is missing.');
    // An override of a step that the new default does not have.
    await world.put('app', `${settingsOf('classic')}steps:\n  codex_gate: {effort: low}\n`);
    await world.refuse({ id: 'notes' }, 400, 'overlay_invalid', 'workflows/app.yaml:4:3: Unknown template step.');
    // A workflow that is not there, or whose own file has a fault.
    await world.put('app', settingsOf('classic'));
    await world.refuse({ id: 'nope' }, 400, 'overlay_invalid', /^workflows\/app\.yaml:2:\d+: Unknown template/);
    await world.put('app/faulty', NOTES_FILE.toString('utf8').replace('id: notes', 'id: faulty').replace('kind: sequential', 'kind: nothing'));
    await world.refuse({ id: 'faulty' }, 400, 'overlay_invalid', /^workflows\/app\/faulty\.yaml:7:\d+: /);

    // Bytes that no edit can keep, an entry that is no file of its own, and one that is too large.
    await world.put('app', Buffer.concat([Buffer.from(settingsOf('classic')), Buffer.from([0x23, 0xff])]));
    const bytes = await readFile(world.path('app'));
    const reply = await world.ask({ id: 'notes', sha256: digestOf(bytes) });
    assert.deepEqual([reply.status, JSON.parse(reply.body).error, (await readFile(world.path('app'))).equals(bytes)], [400, { code: 'overlay_invalid', message: 'The workflow file is not valid UTF-8.' }, true]);
    await world.put('app', `${settingsOf('classic')}#${'x'.repeat(65_536)}\n`);
    await world.refuse({ id: 'notes' }, 413, 'overlay_too_large', 'The workflow file must be at most 65536 bytes.');
    await world.drop('app');
    await world.put('elsewhere', settingsOf('classic'));
    await symlink(world.path('elsewhere'), world.path('app'));
    await world.refuse({ id: 'notes' }, 409, 'overlay_unsafe', /symbolic link/);
    assert.equal(await world.read('elsewhere'), settingsOf('classic'));
  } finally {
    await world.dashboard.close();
  }
});

const OVER_DEFAULT = `${settingsOf('default')}steps:\n  implement:\n    effort: low\n`;
const NOT_THE_DEFAULT = 'This file starts from the workspace\'s default, so it cannot be the default. Extend an installed template or shared.';

test('dashboard: a workflow that starts from the default is not made the default, neither from a row nor by Undo, nor by a save of the settings or a check of that file: each names its line and leaves the settings', async () => {
  const world = await defaultWorld('dash-default-circle');
  const circle = (id: string): string => `workflows/app/${id}.yaml:2:1: ${NOT_THE_DEFAULT}`;
  try {
    await world.put('app/quick', OVER_DEFAULT);
    for (const text of [null, settingsOf('classic'), settingsOf('notes')]) {
      await (text === null ? world.drop('app') : world.put('app', text));
      await world.refuse({ id: 'quick' }, 400, 'overlay_invalid', circle('quick'));
      await world.refuse({ extends: 'quick' }, 400, 'overlay_invalid', circle('quick'));
    }
    await world.refuse({ id: 'default' }, 400, 'overlay_invalid', /^workflows\/app\.yaml:2:\d+: Unknown template\.$/);
    // The former default starts from the default by the time of its Undo.
    await world.put('app', settingsOf('careful'));
    const saved = await world.change({ id: 'notes' });
    await world.put('app/careful', OVER_DEFAULT);
    await world.refuse({ extends: saved.previous_extends, sha256: saved.sha256 }, 400, 'overlay_invalid', circle('careful'));
    assert.equal(await world.read(), settingsOf('notes'));

    const save = await act(world.dashboard.url, 'api/workspaces/app/workflow-overlay', { content: settingsOf('quick'), sha256: digestOf(settingsOf('notes')) });
    assert.deepEqual([save.status, JSON.parse(save.body).error.code, JSON.parse(save.body).error.message.endsWith(NOT_THE_DEFAULT), await world.read()], [400, 'overlay_invalid', true, settingsOf('notes')]);
    // The text of the present default in the editor of its file.
    const check = await act(world.dashboard.url, 'api/workspaces/app/workflow-file/validate', { id: 'notes', content: OVER_DEFAULT });
    assert.deepEqual([check.status, JSON.parse(check.body).result], [200, { valid: false, diagnostic: { code: 'workflow_file_invalid', file: 'workflows/app/notes.yaml', line: 2, column: 1, message: NOT_THE_DEFAULT } }]);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: the list says of each row whether its file starts from the default, also of one that a change of the settings made unusable; New ticket has it unusable too until the settings are repaired; a file with the taken name default is a row with that reason in both', async () => {
  const world = await defaultWorld('dash-follows-default');
  const follows = async () => (await world.rows()).map((row) => [row.id, row.follows_default, row.problem !== null]);
  const offered = async (): Promise<Array<[string, string | null]>> => (await ticketWorkflows('app', world.configRoot)).map(({ id, problem }) => [id, problem]);
  try {
    const withStep = `${settingsOf('classic')}insert_after:\n  - after: implement\n    step: {id: reader, executor: claude, action: skill, skills: [tdd]}\n`;
    await world.put('app', withStep);
    await world.put('app/quick', `${settingsOf('default')}steps: {reader: {model: opus}}\n`);
    await world.put('app/over', settingsOf('shared'));
    await world.put('_shared', settingsOf('classic'));
    await world.put('app/broken', 'extends: default\nextends: [');
    await symlink(world.path('app/quick'), world.path('app/link'));
    const others = [['careful', false, false], ['link', false, true], ['notes', false, false], ['over', false, false]] as const;
    const listed = (unusable: boolean) => [['classic', false, false], ['broken', false, true], others[0], ...others.slice(1), ['quick', true, unusable]];
    assert.deepEqual(await follows(), listed(false));
    assert.equal((await offered()).find(([id]) => id === 'quick')![1], null);

    // The settings lose the step that the file changes. Their save asks nothing about it.
    const save = async (content: string) => {
      const reply = await act(world.dashboard.url, 'api/workspaces/app/workflow-overlay', { content, sha256: await world.now() });
      assert.equal(reply.status, 200, reply.body);
    };
    await save(settingsOf('classic'));
    assert.deepEqual(await follows(), listed(true));
    assert.match((await offered()).find(([id]) => id === 'quick')![1]!, /^This workflow could not be loaded\./);
    await save(withStep);
    assert.deepEqual(await follows(), listed(false));
    // Settings that do not load leave no usable row, and the file still says what it starts from.
    await world.put('app', settingsOf('nowhere'));
    assert.deepEqual((await follows()).filter(([, starts]) => starts), [['quick', true, true]]);

    await world.put('app', settingsOf('classic'));
    await world.put('app/default', settingsOf('default'));
    const reason = 'This workflow file has an invalid name.';
    const { source, problem, follows_default: starts, exportable } = (await world.rows()).find(({ id }) => id === 'default.yaml')!;
    assert.deepEqual([source, problem, starts, exportable], ['invalid-name', reason, false, false]);
    assert.deepEqual((await offered()).find(([id]) => id === 'default.yaml'), ['default.yaml', reason]);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: when the present default stops passing after the settings were read, a row and Undo are both refused with its first fault, though the file has the same bytes and the new default would pass', async () => {
  const world = await defaultWorld('dash-default-present');
  try {
    await world.put('app', settingsOf('careful'));
    await world.put('app/careful', CAREFUL_FILE.replace('effort: low', 'effort: nothing'));
    for (const body of [{ id: 'notes' }, { extends: 'notes' }]) {
      await world.refuse(body, 400, 'overlay_invalid', /^workflows\/app\/careful\.yaml:5:\d+: /);
    }
    await world.put('app/careful', CAREFUL_FILE);
    assert.equal((await world.change({ id: 'notes' })).id, 'notes');
    // The same for what a workspace without a file inherits.
    await world.drop('app');
    await world.put('_shared', `${settingsOf('classic')}steps:\n  nowhere: {effort: low}\n`);
    for (const body of [{ id: 'notes' }, { extends: 'notes' }]) {
      await world.refuse(body, 400, 'overlay_invalid', 'workflows/_shared.yaml:4:3: Unknown template step.');
    }
    assert.equal(await world.read(), null);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: with shared settings whose template cannot be told the list stays as usable, Classic is refused with that file and an own workflow can still be made the default', async () => {
  const world = await defaultWorld('dash-default-shared-broken');
  try {
    await world.put('app', settingsOf('careful'));
    const before = await world.rows();
    assert.deepEqual(before.map(({ id, problem }) => [id, problem]), [['careful', null], ['classic', null], ['notes', null]]);
    await world.put('elsewhere', settingsOf('classic'));
    const broken: ReadonlyArray<readonly [() => Promise<void>, RegExp]> = [
      [() => world.put('_shared', 'schema_version: 1\nextends: [classic\n'), /^workflows\/_shared\.yaml:\d+:\d+: /],
      [() => world.put('_shared', 'schema_version: 1\nextends: nowhere\n'), /^workflows\/_shared\.yaml:2:\d+: Unknown template\.$/],
      [() => world.put('_shared', 'schema_version: 1\n'), /^workflows\/_shared\.yaml(:\d+){0,2}: /],
      [() => symlink(world.path('elsewhere'), world.path('_shared')), /^workflows\/_shared\.yaml: .*symbolic link/],
    ];
    for (const [damage, message] of broken) {
      await world.drop('_shared');
      await damage();
      await world.put('app', settingsOf('careful'));
      assert.deepEqual(await world.rows(), before);
      await world.refuse({ id: 'classic' }, 400, 'overlay_invalid', message);
      assert.equal((await world.change({ id: 'notes' })).id, 'notes');
    }
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: of two changes over the same settings one is refused, and so are an Undo and a change over an absent file after another writer: the winner\'s bytes stay', async () => {
  const world = await defaultWorld('dash-default-writers');
  try {
    for (const start of [settingsOf('classic'), null]) {
      await (start === null ? world.drop('app') : world.put('app', start));
      const sha256 = start === null ? null : digestOf(start);
      const replies = await Promise.all([world.ask({ id: 'notes', sha256 }), world.ask({ id: 'careful', sha256 })]);
      assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
      const [won, lost] = replies.map(({ body }) => JSON.parse(body)).sort((a, b) => Number(b.ok) - Number(a.ok));
      assert.deepEqual([lost.error, await world.read()], [{ code: 'overlay_changed', message: CHANGED }, settingsOf(won.result.id)]);
    }
    // Undo after another writer.
    const saved = await world.change({ id: 'classic' });
    const theirs = `${settingsOf('classic')}# theirs\n`;
    await world.put('app', theirs);
    await world.refuse({ extends: saved.previous_extends, sha256: saved.sha256 }, 409, 'overlay_changed', CHANGED);
    // The file came after a client read none, and went after a client read one.
    await world.refuse({ id: 'notes', sha256: null }, 409, 'overlay_changed', CHANGED);
    await world.drop('app');
    await world.refuse({ id: 'notes', sha256: digestOf(theirs) }, 409, 'overlay_changed', CHANGED);
    assert.equal(await world.read(), null);
  } finally {
    await world.dashboard.close();
  }
});

test('dashboard: settings that another writer changes, makes or removes while the new ones are being checked are not replaced', async () => {
  const world = await defaultWorld('dash-default-race');
  // The new default is read by the check of the new settings only, which is after the first comparison.
  let during: (() => Promise<void>) | null = null;
  const open = fs.promises.open;
  const mocked = mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (during !== null && String(args[0]).endsWith('/notes.yaml')) {
      const work = during;
      during = null;
      await work();
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const theirs = `${settingsOf('classic')}# theirs\n`;
    for (const [start, work, left] of [
      [settingsOf('classic'), () => world.put('app', theirs), theirs], [null, () => world.put('app', theirs), theirs], [settingsOf('classic'), () => world.drop('app'), null],
      [settingsOf('classic'), () => world.put('app', `${theirs}#${'x'.repeat(65_536)}`), `${theirs}#${'x'.repeat(65_536)}`],
    ] as const) {
      await (start === null ? world.drop('app') : world.put('app', start));
      during = work;
      const reply = await world.ask({ id: 'notes', sha256: start === null ? null : digestOf(start) });
      assert.deepEqual([reply.status, JSON.parse(reply.body).error, during, await world.read()], [409, { code: 'overlay_changed', message: CHANGED }, null, left]);
    }
    // A link in its place is another writer's too, and is not followed.
    await world.put('app', settingsOf('classic'));
    await world.put('elsewhere', settingsOf('classic'));
    during = async () => {
      await world.drop('app');
      await symlink(world.path('elsewhere'), world.path('app'));
    };
    const reply = await world.ask({ id: 'notes', sha256: digestOf(settingsOf('classic')) });
    assert.deepEqual([reply.status, JSON.parse(reply.body).error.code, during, await readlink(world.path('app')), await world.read('elsewhere')], [409, 'overlay_changed', null, world.path('elsewhere'), settingsOf('classic')]);
    assert.deepEqual((await readdir(join(world.configRoot, 'workflows'))).filter((name) => name.startsWith('app')), ['app', 'app.yaml']);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await world.dashboard.close();
  }
});

// A question that offers drafts

type DraftFinding = readonly [text: string, path?: string, line?: number];
interface DraftVisit { step: string; end: 'pass' | 'fail' | 'active' | 'interrupted'; found?: readonly DraftFinding[]; answer?: 'yes' | 'no'; judged?: boolean }
const DRAFT_STEPS = ['{id: drafts, action: skill, skills: [tdd]}', '{id: look, action: skill, skills: [tdd]}', '{id: pick, action: ask, text: Which drafts?, choose: drafts}'];
const ownFlow = (steps: readonly string[], ...transitions: string[]): string =>
  `schema_version: 1\nid: audit\nflow:\n  id: root\n  kind: sequential\n  children:\n${steps.map((step) => `    - ${step}\n`).join('')}${transitions.length === 0 ? '' : `transitions:\n${transitions.map((edge) => `  - ${edge}\n`).join('')}`}`;
const besideImplement = (where: 'before' | 'after'): string =>
  `schema_version: 1\nextends: classic\ninsert_${where}:\n${DRAFT_STEPS.map((step) => `  - {${where}: implement, step: ${step}}\n`).join('')}`;
const ASKED = 'The step pick asks: Which drafts?';

// A job at its question pick, with the saved workflow of these settings and the visits as the engine saves them.
async function choosingWorld(name: string, workflow: string, iteration = 0) {
  const { state, jobs, job } = await fixture(name);
  const settings = join(state, 'settings');
  await mkdir(join(settings, 'workflows', 'app'), { recursive: true });
  await writeFile(join(settings, 'workflows', 'app', 'audit.yaml'), workflow);
  const task = '---\nticket: T-3\ntitle: Audit\nbase: main\nworkflow: audit\n---\n\n# T-3: Audit\n';
  const config = { ...loadConfig({ HOME: temp }), review: true, gate: { on: true, codexPath: '/bin/codex' } } as Config;
  const bytes = await prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, task, undefined, settings, { members: async () => new Set(['tdd']) });
  const { digest } = JSON.parse(bytes.toString('utf8')) as { digest: string };
  const asking: Job = { ...job, ticket: 'T-3', engine: 'workflow', iteration, state: 'needs_human', error: { code: 'workflow_question', message: ASKED } };
  await jobs.write(asking);
  for (let number = 1; number <= iteration; number += 1) {
    await jobs.writeIteration('app', 'T-3', { report: '# Report\n', patch: Buffer.from(''), meta: { ...(await jobs.readMeta('app', 'T-1', 1)), iteration: number } });
  }
  const dir = jobs.dir('app', 'T-3');
  await writeWorkflowSnapshot(dir, bytes);
  const id = (n: number): string => `20261101T100000000Z-${String(n).padStart(8, '0')}`;
  const ts = job.created_at;
  let sessions = 100;
  // Saves the checkpoint after these visits, with the question in place: at none of its visits, or at one that has
  // ended. Gives the session and the file of each saved result.
  const visit = async (visits: readonly DraftVisit[], { at = null, uses = {}, caps = {} }: { at?: number | null; uses?: Record<string, number>; caps?: Record<string, number> } = {}) => {
    const attempts: WorkflowCheckpointV1['attempts'] = {};
    const results: WorkflowCheckpointV1['results'] = {};
    const saved: Array<{ session: string; file: string }> = [];
    for (const [index, { step, end, found = [], answer, judged = false }] of visits.entries()) {
      sessions += 1;
      const [attempt, session] = [id(index + 1), id(sessions)];
      const ended = end === 'pass' || end === 'fail';
      attempts[attempt] = { stepId: step, startedAt: ts, usageKeys: [], disposition: ended ? 'completed' : end, artifacts: [] };
      if (!ended) {
        continue;
      }
      results[step] = { stepId: step, attempt, status: end, findings: [] };
      if (step === 'implement') {
        continue;
      }
      const findings = found.map(([text, path = null, line = null]) => ({ severity: 'advice' as const, text, path, line, source: step }));
      const published = await recordLaunchedResult(jobs, asking, iteration, session, (_scrub, launched) => ({
        ...skillResult(iteration, step, { status: end, reason: null, findings }, { model: null, model_version: null, effort: null, seconds: 1, cost_usd: 0, tokens: null, role: 'advisory' }, launched),
        own: {
          workflow_attempt: attempt, started_at: ts, ended_at: ts, summary: 'Read.', error: judged ? 'It asks for changes.' : null, left_out: 0, routable: true,
          ...(answer === undefined ? {} : { answer }), ...(judged ? { changes_requested: found.length } : {}),
        },
      }));
      const file = join(dir, published!.path);
      Object.assign(attempts[attempt]!, {
        own_launch: { session, iteration }, adapterAttempt: session, ...(judged ? { judged: true } : {}),
        resultRef: { path: published!.path, attempt: session, iteration, step: 'skill', sha256: createHash('sha256').update(await readFile(file)).digest('hex') },
      });
      saved[index] = { session, file };
    }
    const none = { total: 0, complete: true };
    const checkpoint: WorkflowCheckpointV1 = {
      schema_version: 1, workspace: 'app', ticket: 'T-3', created_at: ts, snapshot_digest: digest, position: { stepId: 'pick', attempt: at === null ? null : id(at + 1) }, attempts, results,
      counters: { iterations: iteration, edgeUses: uses }, context: { facts: {}, edgeCapSettings: caps }, usage: { claude_usd: none, codex_tokens: none },
      decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
    };
    await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
    return saved;
  };
  // The job as it is saved with this change, which the next call takes back.
  const detail = async (change: Partial<Job> = {}) => {
    const shown = { ...asking, ...change };
    await jobs.write(shown);
    return jobDetail(jobs, shown, true, fakeActions(), fakeSetup());
  };
  return { jobs, asking, visit, detail, question: async (change: Partial<Job> = {}) => (await detail(change)).question };
}
const FIRST: DraftVisit = { step: 'drafts', end: 'pass', found: [['[change] D1. An old draft · 1 point. Gone.', 'old.ts', 1]] };
const SECOND: DraftVisit = { step: 'drafts', end: 'pass', found: [
  ['[change] D2. Second · 2 points. Why.', 'b.ts', 7], ['[question] Is this used?', 'c.ts', 2], ['[change] D1. First · 1 point. Why.', 'a.ts'], ['A plain remark.'], ['[change] One without a place.'],
] };
const OFFERED = [
  { text: '[change] D2. Second · 2 points. Why.', path: 'b.ts', line: 7 }, { text: '[change] D1. First · 1 point. Why.', path: 'a.ts', line: null }, { text: '[change] One without a place.', path: null, line: null },
];
const LOOK: DraftVisit = { step: 'look', end: 'pass', found: [['[change] Not a draft.', 'look.ts', 1]] };

test('a question that offers drafts: the detail has the comments of the named step\'s last finished visit that ask for a change, in their order, before Implement, after it and without an Implementer', async () => {
  const implemented: DraftVisit[] = [{ step: 'implement', end: 'pass' }];
  for (const [where, workflow, iteration, before] of [['before', besideImplement('before'), 0, []], ['after', besideImplement('after'), 1, implemented], ['alone', ownFlow(DRAFT_STEPS), 0, []]] as const) {
    const world = await choosingWorld(`choose-${where}`, workflow, iteration);
    const saved = await world.visit([...before, FIRST, { step: 'drafts', end: 'interrupted' }, SECOND, LOOK]);
    const shown = await world.detail();
    const source = { step: 'drafts', attempt: saved.at(before.length + 2)!.session, drafts: OFFERED };
    assert.deepEqual(shown.question, { step: 'pick', answers: 0, source }, where);
    // After Implement the row of steps is the usual one, and no step of the job's own is in place.
    assert.deepEqual([Object.hasOwn(shown, 'own_steps'), Object.hasOwn(shown.job, 'own_step')], where === 'after' ? [false, false] : [true, true], where);
    // At any other stop, and in another state, nothing is offered.
    assert.deepEqual([await world.question({ error: { code: 'own_step_failed', message: ASKED } }), await world.question({ state: 'running_step' })], [undefined, undefined], where);
    // A result that cannot be read offers nothing, and no earlier visit in its place.
    await writeFile(saved.at(before.length + 2)!.file, '{');
    assert.deepEqual(await world.question(), { step: 'pick', answers: 0 }, where);
  }
});

test('a question that offers drafts: without a finished visit, without a comment that asks for a change and with a source that is off it is a plain one; a judge\'s comments count too', async () => {
  const world = await choosingWorld('choose-plain', ownFlow([DRAFT_STEPS[0]!.replace('}', ', optional: true, enabled: false}'), ...DRAFT_STEPS.slice(1)]));
  const plain = { step: 'pick', answers: 0 };
  for (const visits of [[LOOK], [{ step: 'drafts', end: 'interrupted' }, LOOK], [{ step: 'drafts', end: 'pass' }, LOOK], [FIRST, { step: 'drafts', end: 'pass', found: [['A remark.'], ['[question] Why?']] }]] as DraftVisit[][]) {
    await world.visit(visits);
    assert.deepEqual(await world.question(), plain, JSON.stringify(visits));
  }
  const judge = await choosingWorld('choose-judge', ownFlow([DRAFT_STEPS[0]!.replace('}', ', findings: fail}'), ...DRAFT_STEPS.slice(1)], '{id: on, from: {node: drafts, status: fail}, to: look}'));
  const saved = await judge.visit([{ ...SECOND, end: 'fail', judged: true }, LOOK]);
  assert.deepEqual((await judge.question())?.source, { step: 'drafts', attempt: saved[0]!.session, drafts: OFFERED });
  // A question without the field has no such data.
  const without = await choosingWorld('choose-without', ownFlow([...DRAFT_STEPS.slice(0, 2), '{id: pick, action: ask, text: Which drafts?}']));
  await without.visit([SECOND]);
  assert.equal(Object.hasOwn(await without.detail(), 'question'), false);
});

test('a question that offers drafts: its saved answers count its visits, and a stop that comes again is the same visit', async () => {
  const world = await choosingWorld('choose-visits', ownFlow(DRAFT_STEPS, '{id: again, from: {node: pick, status: fail}, to: drafts, cap: 3}'));
  const no: DraftVisit = { step: 'pick', end: 'fail', answer: 'no' };
  const answers = async (...change: Parameters<typeof world.question>) => {
    const { answers: count, source } = (await world.question(...change))!;
    return [count, source?.drafts.length];
  };
  await world.visit([FIRST, LOOK]);
  assert.deepEqual([await answers(), await answers({ updated_at: '2026-11-01T11:00:00.000Z', error: { code: 'workflow_question', message: `${ASKED}\nThe last answer could not be saved.` } })], [[0, 1], [0, 1]]);
  // An answer that was cut off before it was saved is no answer.
  await world.visit([FIRST, LOOK, { step: 'pick', end: 'interrupted' }]);
  assert.deepEqual(await answers(), [0, 1]);
  await world.visit([FIRST, LOOK, no, SECOND, LOOK]);
  assert.deepEqual(await answers(), [1, 3]);
  // After a No that leads nowhere the checkpoint still names the visit that ended: the next answer opens another.
  await world.visit([SECOND, LOOK, no], { at: 2 });
  assert.deepEqual(await answers(), [1, 3]);
});

test('a question that offers drafts: a detail that is read while the job leaves its stop has no question, so the old stop never gets the drafts or the answers of the next visit', async () => {
  const world = await choosingWorld('choose-moved', ownFlow(DRAFT_STEPS, '{id: again, from: {node: pick, status: fail}, to: drafts, cap: 3}'));
  const { jobs, asking } = world;
  const no: DraftVisit = { step: 'pick', end: 'fail', answer: 'no' };
  const later = '2026-11-01T11:00:00.000Z';
  const readMrText = jobs.readMrText.bind(jobs);
  // Another device answers after the detail has its job and before the question is read.
  const during = async (visits: readonly DraftVisit[], next: Partial<Job>) => {
    await world.visit([FIRST, LOOK]);
    await jobs.write(asking);
    let moved = false;
    jobs.readMrText = async (...args) => {
      if (!moved) {
        moved = true;
        await world.visit(visits);
        await jobs.write({ ...asking, ...next });
      }
      return readMrText(...args);
    };
    try {
      const shown = await jobDetail(jobs, asking, true, fakeActions(), fakeSetup());
      assert.deepEqual([moved, shown.job.updated_at], [true, asking.updated_at]);
      return shown;
    } finally {
      jobs.readMrText = readMrText;
    }
  };
  // The same question again in this run, a job that is still on its way there, and the same visit at a new stop.
  for (const [name, visits, next] of [
    ['next question', [FIRST, LOOK, no, SECOND, LOOK], { updated_at: later }], ['running', [FIRST, LOOK, no], { state: 'running_step', updated_at: later, error: undefined }],
    ['unsaved', [FIRST, LOOK], { updated_at: later, error: { code: 'workflow_question', message: `${ASKED}\nThe last answer could not be saved.` } }],
  ] as Array<[string, DraftVisit[], Partial<Job>]>) {
    assert.equal(Object.hasOwn(await during(visits, next), 'question'), false, name);
  }
  // The read that follows has the new stop with the drafts of its own visit.
  await world.visit([FIRST, LOOK, no, SECOND, LOOK]);
  const { answers, source } = (await world.question({ updated_at: later }))!;
  assert.deepEqual([answers, source?.drafts], [1, OFFERED]);
  // A job that is gone or cannot be read says nothing about the stop.
  await writeFile(join(jobs.dir('app', 'T-3'), 'job.json'), '{');
  assert.equal(await readOwnQuestion(jobs, { ...asking, updated_at: later }), undefined);
  await rm(join(jobs.dir('app', 'T-3'), 'job.json'));
  assert.equal(await readOwnQuestion(jobs, { ...asking, updated_at: later }), undefined);
});

test('a question that offers drafts: the way of a No is that of the workflow\'s own evaluator, with the limit that holds', async () => {
  const wayOf = async (name: string, steps: readonly string[], transitions: readonly string[], options: { uses?: Record<string, number>; caps?: Record<string, number> } = {}) => {
    const world = await choosingWorld(`choose-way-${name}`, ownFlow(steps, ...transitions));
    await world.visit([SECOND, LOOK], options);
    const { source, again } = (await world.question())!;
    assert.equal(source?.drafts.length, 3, name);
    return again;
  };
  const back = (id: string, to: string, more = ''): string => `{id: ${id}, from: {node: pick, status: fail}, to: ${to}, cap: 3${more}}`;
  assert.equal(await wayOf('none', DRAFT_STEPS, []), undefined);
  assert.deepEqual(await wayOf('back', DRAFT_STEPS, [back('again', 'drafts')]), { cap: 3, spent: false });
  assert.equal(await wayOf('elsewhere', DRAFT_STEPS, [back('again', 'look')]), undefined);
  // Several routes: the first whose condition holds.
  const [never, always] = [', when: {result: look, status: fail}', ', when: {result: look, status: pass}'];
  assert.deepEqual(await wayOf('first', DRAFT_STEPS, [back('one', 'look', never), back('two', 'drafts', always), back('three', 'look')]), { cap: 3, spent: false });
  assert.equal(await wayOf('other', DRAFT_STEPS, [back('one', 'look', always), back('two', 'drafts')]), undefined);
  // A group is entered at its first step that is on.
  const grouped = (first: string): string[] => [`{id: looks, kind: sequential, children: [${first}, ${DRAFT_STEPS[0]}]}`, ...DRAFT_STEPS.slice(1)];
  assert.deepEqual(await wayOf('group', grouped('{id: silent, action: skill, skills: [tdd], optional: true, enabled: false}'), [back('again', 'looks')]), { cap: 3, spent: false });
  assert.equal(await wayOf('group-other', grouped('{id: before, action: skill, skills: [tdd]}'), [back('again', 'looks')]), undefined);
  // A limit that a setting gives, as the job froze it.
  const bySetting = back('again', 'drafts').replace('cap: 3', 'cap: {setting: SF_MAX_ITERATIONS}');
  assert.deepEqual(await wayOf('setting', DRAFT_STEPS, [bySetting], { caps: { SF_MAX_ITERATIONS: 5 } }), { cap: 5, spent: false });
  // At the last use the workflow asks a question of its own.
  assert.deepEqual(await wayOf('last', DRAFT_STEPS, [back('again', 'drafts')], { uses: { 0: 2 } }), { cap: 3, spent: false });
  assert.deepEqual(await wayOf('spent', DRAFT_STEPS, [back('again', 'drafts')], { uses: { 0: 3 } }), { cap: 3, spent: true });
  assert.equal(await wayOf('spent-elsewhere', DRAFT_STEPS, [back('again', 'look')], { uses: { 0: 3 } }), undefined);
});

test('dashboard: the YAML view of the Workflow page has choose on a question', async () => {
  const text = 'schema_version: 1\nextends: classic\ninsert_before:\n  - {before: implement, step: {id: drafts, action: skill, skills: [tdd]}}\n  - {before: implement, step: {id: pick, action: ask, text: Which drafts?, choose: drafts}}\n';
  const loaded = buildWorkflow('classic', await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8'), { workspace: 'app', text });
  const { yaml } = projectWorkflowView('app', loaded, { read_checkout: temp }, loadConfig({ HOME: temp }));
  assert.match(yaml, /- id: pick(?:\n +\w+: .*)*\n +choose: drafts\n/);
});

test('dashboard: a changed default gives a waiting Task that names no workflow another check key, and Undo gives the old one back; the Task, a Task that names its workflow and the frozen workflow of a job stay', async () => {
  const world = await defaultWorld('dash-default-key');
  const { env, repo, store } = world;
  try {
    await putTask(env, repo, 'T-9', 'Waits for its turn');
    const file = join(repo, '.software-factory', 'T-9.md');
    const task = await readFile(file, 'utf8');
    const snapshot = join(store.jobs.dir('app', 'T-1'), SNAPSHOT_FILE);
    const { workflow } = await loadWorkflow('app', world.configRoot);
    const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'classic', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
    await writeWorkflowSnapshot(store.jobs.dir('app', 'T-1'), Buffer.from(JSON.stringify({ digest: workflowSnapshotDigest(payload), payload })));
    const untouched = async () => Promise.all([file, snapshot].map(async (path) => [(await readFile(path)).toString('base64'), (await stat(path)).mtimeMs]));
    const kept = await untouched();
    const keyOf = async (text: string): Promise<string> => currentCheckSha256(await resolveWorkspace('app', world.configRoot), 'T-9', text);
    const named = task.replace(/^---\n/, '---\nworkflow: careful\n');
    assert.notEqual(named, task);
    const before = [await keyOf(task), await keyOf(named)];
    const saved = await world.change({ id: 'notes' });
    const after = [await keyOf(task), await keyOf(named)];
    assert.deepEqual([after[0] === before[0], after[1] === before[1]], [false, true]);
    await world.change({ extends: saved.previous_extends, sha256: saved.sha256 });
    assert.equal(await keyOf(task), before[0]);
    assert.deepEqual(await untouched(), kept);
  } finally {
    await world.dashboard.close();
  }
});
