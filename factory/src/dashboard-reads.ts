// The dashboard's reads: the GET route table (the page's files, the JSON payloads, the Board's
// search of landings, a job's
// detail, Stream, MR text, Merge request screen (an archived run's too), Changes and iteration files, a command step's
// evidence file, the Stats page, the Goals page, the Workflow page, the
// digests, the daily worklog, the health checks, the coordinator's state, a workspace's vision page, a ticket's
// prototypes, the planned ticket page, a ticket's planner session, a Task file, a
// ticket's images, a workspace's merge requests) and the Task check's GET. Nothing here changes
// anything but the record of a planner session that ended, which its read removes
// (src/planner-session.ts plannerSession); every answer is written through the context.
import { lstat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { archivedDelivery, archivedRunDir, type DeliveryView } from './dashboard-delivery.js';
import { listLandings } from './execution/auto-land.js';
import { readJobFile } from './fix-history.js';
import { mrNotes } from './mr-notes.js';
import { isIsoUtc } from './review-results.js';
import { type CoordinatorQuestion, type CoordinatorState, readCoordinator } from './coordinator.js';
import { type DashboardContext, iterationParam, jobKey, matchPath, noQuery, plannerSessionView } from './dashboard-context.js';
import { landingsOf } from './dashboard-landings.js';
import { jobDetail, planOf, ticketEntry, ticketsPayload, withPreview, workspacesPayload } from './dashboard-payloads.js';
import { modelOrNull, plainOrNull, readWorkflowView, type WorkflowViewPayload } from './dashboard-workflow.js';
import { workflowOverlayRead } from './dashboard-workflow-editor.js';
import { FactoryError } from './errors.js';
import { type CodexSettingSource, codexRunSettings } from './gate.js';
import { sendJson, statusOf } from './http.js';
import { ENGINE_STATUS, inspectWorkspaceEngine } from './workspace-engine.js';
import { lineEntries, type StreamEntry, streamContext } from './job-stream.js';
import type { Job, JobStore } from './jobs.js';
import { evidenceBytes } from './result-evidence.js';
import { jobCommandResult } from './review-result-store.js';
import { listPrototypes, PROTOTYPE_FRAME_CSP, PROTOTYPE_PAGE_CSP, type PrototypeEntry, prototypePage, readPrototype } from './prototypes.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { skillsForClients, skillsView, skillText } from './skills.js';
import { STATS_DAYS, type StatsDays } from './stats.js';
import { type CheckMode, type CheckRecord, type CheckVerdict, recordMode, recordVerdict } from './task-check.js';
import { jiraSourceOf } from './jira-plan.js';
import { readVisionPage, VISION_PAGE_CSP } from './vision.js';
import { followLines } from './watch.js';
import { SHARED_FILE } from './workflow-source.js';

// The events.jsonl lines of one page of the job's Stream.
export const STREAM_PAGE_LINES = 2000;
// How often the job's detail asks origin for the user's push of a handed-over branch.
const PUSH_CHECK_INTERVAL_MS = 60_000;

// One GET as a route's handler sees it: params are the path's segments that the pattern's "*" stand for.
interface GetRequest {
  req: IncomingMessage;
  res: ServerResponse;
  query: URLSearchParams;
  remote: boolean;
  params: string[];
}

interface GetRoute {
  pattern: string;
  when?: (query: URLSearchParams) => boolean;
  handler: (get: GetRequest) => Promise<void> | void;
}

// One plan-check round of the ticket page: when it ended, how the Claude check ran (a record
// without mode counts as full), what it counts as (recordVerdict) and its estimated cost (null
// when unknown).
export interface CheckRound {
  ended_at: string;
  mode: CheckMode;
  verdict: CheckVerdict | 'failed';
  cost_usd: number | null;
}

// The ticket's check records as rounds, newest first.
export function checkRoundList(records: readonly CheckRecord[]): CheckRound[] {
  return records.map((record): CheckRound => ({
    ended_at: record.ended_at,
    mode: recordMode(record.mode),
    verdict: recordVerdict(record),
    cost_usd: record.cost_usd,
  })).sort((a, b) => b.ended_at.localeCompare(a.ended_at));
}

// The coordinator's state as GET api/coordinator answers it: the open questions as {id, text, at}
// only, without the ticket they are about, and no receipts of answered ones.
export type CoordinatorCard = Omit<CoordinatorState, 'questions' | 'answered_questions'> & { questions: Array<Pick<CoordinatorQuestion, 'id' | 'text' | 'at'>> };
function coordinatorCard({ answered_questions: _receipts, questions, ...state }: CoordinatorState): CoordinatorCard {
  return { ...state, questions: questions.map(({ id, text, at }) => ({ id, text, at })) };
}

// GET api/jobs/<ws>/<ticket>/archived-mr?run=<created_at>: an archived run's Merge request screen:
// the run (its created_at), its branch and target, the factory's notes (src/mr-notes.ts, on the
// archived records), its MR text (null when the run kept none), its merge request and how it landed
// (src/dashboard-delivery.ts archivedDelivery).
export interface ArchivedMrView {
  workspace: string;
  ticket: string;
  created_at: string;
  branch: string;
  base: string;
  notes: string;
  text: string | null;
  mr: Job['mr'];
  delivery: DeliveryView;
}

// The archived run of the ticket created at run: the job directory JobStore.listAll finds archived
// under the workspace, named <ticket>.<YYYYMMDDTHHMMSSZ>, a plain directory whose job.json (read as
// readJobFile reads, no link on the way) is that run's job; its files read the same way, and the
// landing record whose archive_dir is that directory and whose key is the run's. Nothing of the
// registry or of a newer run of the ticket is read. undefined without such a run.
export async function archivedMrView(jobs: JobStore, stateDir: string, workspace: string, ticket: string, run: string): Promise<ArchivedMrView | undefined> {
  const found = (await jobs.listAll()).find((dir) => dir.workspace === workspace && dir.archived && archivedRunDir(dir.name, ticket)
    && dir.job?.workspace === workspace && dir.job.ticket === ticket && dir.job.created_at === run);
  if (found?.job === undefined) {
    return undefined;
  }
  const dir = jobs.dir(workspace, found.name);
  const info = await lstat(dir).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) {
    return undefined;
  }
  let own: unknown;
  let text: string | undefined;
  let events: string | undefined;
  try {
    own = JSON.parse((await readJobFile(dir, 'job.json')) ?? 'null');
    text = await readJobFile(dir, 'mr.md');
    events = await readJobFile(dir, 'events.jsonl');
  } catch (error) {
    if (error instanceof FactoryError || error instanceof SyntaxError) { // a link or a non-regular file on the way, or a job.json that is no JSON: no such run
      return undefined;
    }
    throw error;
  }
  if (typeof own !== 'object' || own === null || (own as Record<string, unknown>).created_at !== run || (own as Record<string, unknown>).ticket !== ticket) {
    return undefined;
  }
  // The archived run as the job store reads its directory: by the directory's name.
  const archived: Job = { ...found.job, ticket: found.name };
  const record = (await listLandings(stateDir)).records.find(({ record: { key, archive_dir } }) => key.workspace === workspace && key.ticket === ticket && key.created_at === run
    && archive_dir !== null && archive_dir.split('/').at(-1) === found.name)?.record;
  return {
    workspace, ticket, created_at: run, branch: found.job.branch, base: found.job.base, notes: await mrNotes(jobs, archived), text: text ?? null, mr: found.job.mr,
    delivery: await archivedDelivery(jobs, archived, { events: events ?? '', record, mrText: text !== undefined }),
  };
}

// GET api/coordinator: the coordinator's state as the dashboard reads it (coordinatorCard). Home
// tells from its status and status_requested_at whether the coordinator is connected.
export async function coordinatorView(stateDir: string): Promise<CoordinatorCard> {
  return coordinatorCard(await readCoordinator(stateDir));
}

// route: a GET through the route table, an empty 404 when no route matches; checkView: GET
// api/tickets/<ws>/<ticket>/check.
export function readHandlers(ctx: DashboardContext) {
  const { jobs, actions, setup, checks, autoChecks, queue, digests, worklog, health, planner, prototypes, workflowEditor, preview, gateOn, files, changes, history, stats, goals, empty, body, refuseRead, jobsOf } = ctx;
  const overlayRead = workflowEditor === undefined ? undefined : workflowOverlayRead(workflowEditor);

  // The GET routes, matched in order against the path: a pattern's segments must equal the path's,
  // "*" stands for any one segment and hands it to the handler; when, if given, must hold too. A
  // path no route matches is an empty 404.
  const getRoutes: GetRoute[] = [
    ...[...files].map(([pattern, file]): GetRoute => ({ pattern, handler: ({ res }) => body(res, file.type, file.body) })),
    { pattern: 'api/jobs', handler: async ({ res, remote }) => sendJson(res, 200, await jobsOf(remote)) },
    { pattern: 'api/landings', handler: ({ res, query }) => landingsSearch(res, query) },
    { pattern: 'api/workspaces', handler: async ({ res }) => sendJson(res, 200, await workspacesPayload(setup, ctx.stateDir)) },
    { pattern: 'api/tickets', handler: async ({ res }) => sendJson(res, 200, await ticketsPayload(setup, checks, queue, planner)) },
    // api/stream is the change feed's (src/dashboard-changes.ts openStream); startDashboard's handle sends it there.
    { pattern: 'api/stats', handler: ({ res, query }) => statsView(res, query) },
    { pattern: 'api/goals', handler: ({ res, query }) => goalsView(res, query) },
    // The Workflow page: the registered workspaces and one's effective workflow (src/dashboard-workflow.ts).
    { pattern: 'api/workflows', handler: ({ res, query }) => workflowsView(res, query) },
    // The editor's read of a workspace's overlay (src/dashboard-workflow-editor.ts), on both
    // listeners, with the editor configured and no query (startDashboard's handle answers the rest
    // with an empty 404 before it gets here).
    { pattern: 'api/workspaces/*/workflow-overlay', when: (query) => overlayRead !== undefined && noQuery(query), handler: ({ res, params: [workspace] }) => overlayRead!(res, workspace!) },
    // The health checks' last result.
    { pattern: 'api/health', when: (query) => health !== undefined && noQuery(query), handler: ({ res }) => sendJson(res, 200, health!.list()) },
    // The coordinator's state (src/coordinator.ts), which sf coordinator writes; POST api/coordinator/request writes its status_requested_at.
    { pattern: 'api/coordinator', when: noQuery, handler: async ({ res }) => sendJson(res, 200, await coordinatorView(ctx.stateDir)) },
    // A workspace's vision page (src/vision.ts), which only sf vision writes: user content, under
    // its own policy (an opaque origin that loads nothing); the security headers set before stay.
    { pattern: 'vision/*', when: noQuery, handler: ({ res, params: [workspace] }) => visionRead(res, workspace!) },
    // A ticket's prototype (src/prototypes.ts), which the planner wrote: the factory's page that shows
    // it in a sandboxed frame, and the file itself, only to that frame (Sec-Fetch-Dest iframe), each
    // under its own policy; the security headers set before stay.
    { pattern: 'prototypes/*/*/*', when: (query) => prototypes !== undefined && noQuery(query), handler: ({ res, params }) => prototypePageRead(res, params) },
    { pattern: 'prototype-frames/*/*/*', when: (query) => prototypes !== undefined && noQuery(query), handler: ({ req, res, params }) => prototypeFrameRead(req, res, params) },
    // The installed skills, the agent roles' choice and the coordinator's (sf skills; without the
    // coordinator checkout's path), and one skill's SKILL.md, read from the skills' source folder (a
    // name that is not an installed skill's is refused).
    { pattern: 'api/skills', when: noQuery, handler: async ({ res }) => sendJson(res, 200, skillsForClients(await skillsView(ctx.stateDir))) },
    { pattern: 'api/skills/*', when: noQuery, handler: ({ res, params: [name] }) => hostRead(res, skillText(name!)) },
    // The morning digest: the list, newest first, and one stored record.
    { pattern: 'api/digests', when: (query) => digests !== undefined && noQuery(query), handler: async ({ res }) => sendJson(res, 200, await digests!.list()) },
    { pattern: 'api/digests/*', when: (query) => digests !== undefined && noQuery(query), handler: ({ res, params: [id] }) => digestRecord(res, id!) },
    // The daily worklog (src/worklog.ts): the settings, the open days, the history and the run
    // going; one day with each row's action and start (a missing day is 404 day_not_found with its message).
    { pattern: 'api/worklog', when: (query) => worklog !== undefined && noQuery(query), handler: ({ res }) => hostRead(res, worklog!.list()) },
    { pattern: 'api/worklog/*', when: (query) => worklog !== undefined && noQuery(query), handler: ({ res, params: [date] }) => worklogDay(res, date!) },
    { pattern: 'api/tickets/*/*/page', handler: ({ res, params, query }) => ticketPage(res, params, query) },
    { pattern: 'api/tickets/*/*/task', handler: ({ res, params, query }) => taskText(res, params, query) },
    { pattern: 'api/tickets/*/*/planner', when: (query) => planner !== undefined && noQuery(query), handler: ({ res, params }) => plannerRead(res, params) },
    { pattern: 'api/tickets/*/*/attachments/*', handler: ({ res, params, query }) => attachmentFile(res, params, query) },
    { pattern: 'api/jobs/*/*', handler: jobRead(jobView) },
    { pattern: 'api/jobs/*/*/stream', handler: jobRead(streamView) },
    // An archived run's Merge request screen, by the run's created_at.
    { pattern: 'api/jobs/*/*/archived-mr', handler: archivedMrRead },
    { pattern: 'api/jobs/*/*/mr', handler: jobRead(mrText) },
    // The Merge request screen.
    { pattern: 'api/jobs/*/*/mr-view', when: noQuery, handler: jobRead(mrView) },
    { pattern: 'api/jobs/*/*/changes', handler: jobRead(({ res, query }, job) => sendFound(res, changesOf(job, query))) },
    { pattern: 'api/jobs/*/*/file', handler: jobRead(({ res, query }, job) => sendFound(res, fileOf(job, query))) },
    { pattern: 'api/jobs/*/*/iterations/*/report', handler: jobRead((get, job) => iterationFile(get, job, 'report')) },
    { pattern: 'api/jobs/*/*/iterations/*/patch', handler: jobRead((get, job) => iterationFile(get, job, 'patch')) },
    { pattern: 'api/jobs/*/*/evidence', handler: jobRead(evidenceRead) },
    // A workspace's engine, mode and revision, and the runs of the repeated canary=<ticket> as canaries
    // (src/workspace-engine.ts), read-only; POST switches it (src/dashboard-posts.ts).
    { pattern: 'api/workspaces/*/engine', when: (query) => [...query.keys()].every((key) => key === 'canary'), handler: ({ res, params: [workspace], query }) => engineRead(res, workspace!, query.getAll('canary')) },
  ];

  async function visionRead(res: ServerResponse, workspace: string): Promise<void> {
    const page = await readVisionPage(ctx.stateDir, workspace);
    if (page === undefined) {
      empty(res, 404);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': VISION_PAGE_CSP }).end(page);
  }

  async function prototypePageRead(res: ServerResponse, [workspace, ticket, name]: string[]): Promise<void> {
    if (jobKey(workspace, ticket) === undefined || (await readPrototype(prototypes!, workspace!, ticket!, name!)) === undefined) {
      empty(res, 404);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PROTOTYPE_PAGE_CSP }).end(prototypePage(workspace!, ticket!, name!));
  }

  async function prototypeFrameRead(req: IncomingMessage, res: ServerResponse, [workspace, ticket, name]: string[]): Promise<void> {
    const bytes = req.headers['sec-fetch-dest'] !== 'iframe' || jobKey(workspace, ticket) === undefined ? undefined : await readPrototype(prototypes!, workspace!, ticket!, name!);
    if (bytes === undefined) {
      empty(res, 404);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PROTOTYPE_FRAME_CSP }).end(bytes);
  }

  // GET api/workspaces/<ws>/engine: the inspection, or the refusal with its code (ENGINE_STATUS's status).
  async function engineRead(res: ServerResponse, workspace: string, canaries: string[]): Promise<void> {
    try {
      sendJson(res, 200, await inspectWorkspaceEngine(workspace, canaries, { root: ctx.stateDir }));
    } catch (error) {
      if (error instanceof FactoryError && Object.hasOwn(ENGINE_STATUS, error.code)) {
        sendJson(res, ENGINE_STATUS[error.code]!, { ok: false, error: { code: error.code, message: error.message } });
        return;
      }
      refuseRead(res, error);
    }
  }

  async function hostRead(res: ServerResponse, found: Promise<unknown>): Promise<void> {
    try {
      await sendFound(res, found);
    } catch (error) {
      refuseRead(res, error);
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string[], query: URLSearchParams, remote: boolean): Promise<void> {
    for (const { pattern, when, handler } of getRoutes) {
      const params = matchPath(pattern, path);
      if (params !== undefined && (when === undefined || when(query))) {
        await handler({ req, res, query, remote, params });
        return;
      }
    }
    empty(res, 404);
  }

  // A job route's handler: the job of the path's first two segments, or an empty 404.
  function jobRead(handler: (get: GetRequest, job: Job, key: [string, string]) => Promise<void>): GetRoute['handler'] {
    return async (get) => {
      const key = jobKey(get.params[0], get.params[1]);
      const job = key === undefined ? undefined : await jobs.read(...key);
      if (key === undefined || job === undefined) {
        empty(get.res, 404);
        return;
      }
      await handler(get, job, key);
    };
  }

  // JSON of what was found, or an empty 404.
  async function sendFound(res: ServerResponse, found: Promise<unknown>): Promise<void> {
    const data = await found;
    if (data === undefined) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, data);
  }

  // GET api/digests/<id>: one stored digest, or an empty 404.
  async function digestRecord(res: ServerResponse, id: string): Promise<void> {
    await sendFound(res, digests!.read(id));
  }

  // GET api/worklog/<date>: the day, or the refusal with its code and message, day_not_found's 404 too.
  async function worklogDay(res: ServerResponse, date: string): Promise<void> {
    try {
      sendJson(res, 200, await worklog!.show(date));
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
      sendJson(res, statusOf(error.code), { ok: false, error: { code: error.code, message: error.message } });
    }
  }

  // GET api/jobs/<ws>/<ticket>: the job's detail, with its managed preview as the request's port
  // sees it (withPreview). A handed-over job: origin is asked for the user's push, without waiting
  // and at most once a minute; a push found reaches the page through the job's events.
  async function jobView({ res, remote }: GetRequest, job: Job): Promise<void> {
    if (job.state === 'handed_over') {
      void actions.checkHandedOver(job.workspace, job.ticket, PUSH_CHECK_INTERVAL_MS).catch((error: unknown) => console.error(error));
    }
    sendJson(res, 200, withPreview(await jobDetail(jobs, job, gateOn, actions, setup), preview?.statusFor(job), remote));
  }

  // GET api/jobs/<ws>/<ticket>/archived-mr?run=<created_at> (archivedMrView): a valid job key and
  // exactly one query key, run, an ISO UTC time; anything else, or no such archived run, an empty 404.
  async function archivedMrRead({ res, query, params }: GetRequest): Promise<void> {
    const key = jobKey(params[0], params[1]);
    const keys = [...query.keys()];
    const run = query.get('run');
    const view = key === undefined || keys.length !== 1 || keys[0] !== 'run' || !isIsoUtc(run) ? undefined : await archivedMrView(jobs, ctx.stateDir, ...key, run);
    if (view === undefined) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, view);
  }

  // GET api/jobs/<ws>/<ticket>/stream?from=<line>: a page of the job's Stream (streamPage).
  async function streamView({ res, query }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    const from = query.get('from') ?? '0';
    if (!/^\d{1,9}$/.test(from)) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, await streamPage(...key, Number(from)));
  }

  // GET api/jobs/<ws>/<ticket>/mr: the MR text as Markdown, or an empty 404 without one.
  async function mrText({ res }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    const text = await jobs.readMrText(...key);
    if (text === undefined) {
      empty(res, 404);
      return;
    }
    body(res, 'text/markdown; charset=utf-8', text);
  }

  // GET api/jobs/<ws>/<ticket>/mr-view: the Merge request screen's payload; an empty 404 without
  // MR text.
  async function mrView({ res }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    let view;
    try {
      view = await actions.mergeRequestView(...key);
    } catch (error) {
      refuseRead(res, error);
      return;
    }
    if (view === undefined) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, view);
  }

  // GET api/jobs/<ws>/<ticket>/iterations/<N>/report|patch: a published iteration's Report or Patch.
  async function iterationFile({ res, params }: GetRequest, job: Job, which: 'report' | 'patch'): Promise<void> {
    const number = iterationParam(params[2]);
    if (number === undefined || number > job.iteration) {
      empty(res, 404);
      return;
    }
    const iteration = await jobs.readIteration(job.workspace, job.ticket, number);
    if (which === 'report') {
      body(res, 'text/markdown; charset=utf-8', iteration.report);
    } else {
      body(res, 'text/x-diff; charset=utf-8', iteration.patch);
    }
  }

  // GET api/jobs/<ws>/<ticket>/evidence?attempt=<id>&path=<path>: one evidence file of a command
  // step's attempt, read fresh: a screenshot as image/png, every other file as text/plain; only a
  // file that attempt's result (of an iteration up to the job's) lists, a regular file within its
  // kind's bound (evidenceLimit) in the attempt's own folder of the job's directory, no link on the
  // way (evidenceBytes). One run=<the job's created_at> may come too (the ready-to-test hand-over's
  // links name the job they were drawn for). Anything else, another key, a repeated one or another
  // run, is an empty 404.
  async function evidenceRead({ res, query }: GetRequest, job: Job): Promise<void> {
    const keys = [...query.keys()];
    const attempt = query.get('attempt');
    const path = query.get('path');
    const runs = query.getAll('run');
    const known = new Set(keys).size === keys.length && keys.every((key) => key === 'attempt' || key === 'path' || key === 'run');
    const runOk = runs.length === 0 || (runs.length === 1 && runs[0] === job.created_at);
    const result = attempt === null || path === null || !known || !runOk ? undefined : await jobCommandResult(jobs, job, attempt, path);
    const bytes = result === undefined ? undefined : await evidenceBytes(jobs.dir(job.workspace, job.ticket), result, path!);
    if (bytes === undefined) {
      empty(res, 404);
      return;
    }
    // The kind evidenceBytes bounded the file by: the result's first entry at path.
    const kind = result!.evidence.find((entry) => entry.path === path)!.kind;
    body(res, kind === 'screenshot' ? 'image/png' : 'text/plain; charset=utf-8', bytes);
  }

  // GET api/stats?days=7|30|90[&workspace=<name>]: the Stats page's payload. Any other
  // key or value or a repeated key is an empty 404.
  async function statsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const days = STATS_DAYS.find((value) => String(value) === query.get('days'));
    const workspace = query.get('workspace');
    if (days === undefined || new Set(keys).size !== keys.length || keys.some((key) => key !== 'days' && key !== 'workspace')
      || (workspace !== null && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, await stats.compute({ days: days satisfies StatsDays, workspace }));
  }

  // GET api/landings?ws=<name>&q=<text>: the Board's search of earlier landings and archived Task
  // files (src/dashboard-landings.ts Landings.search); an empty or missing ws is every workspace.
  // Another key, a repeated one or a ws that is no workspace name is refused (invalid_request).
  async function landingsSearch(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const ws = query.get('ws') ?? '';
    if (new Set(keys).size !== keys.length || keys.some((key) => key !== 'ws' && key !== 'q') || (ws !== '' && !WORKSPACE_NAME_PATTERN.test(ws))) {
      sendJson(res, 400, { ok: false, error: { code: 'invalid_request', message: 'api/landings takes at most one ws (a workspace name) and one q.' } });
      return;
    }
    sendJson(res, 200, await landingsOf(jobs).search(setup, ws === '' ? null : ws, query.get('q') ?? ''));
  }

  // GET api/goals[?workspace=<name>]: the Goals page's payload. Any other key or value or a
  // repeated key is an empty 404.
  async function goalsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const workspace = query.get('workspace');
    if (keys.some((key) => key !== 'workspace') || keys.length > 1 || (workspace !== null && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, await goals.compute({ workspace }));
  }

  // The payload with codex_defaults when its selection is valid: the model and the effort a Codex run
  // of this server takes from config.toml when nothing else sets them (codexRunSettings), and the
  // profile each comes from. Each passes the filter of the page's other names; nothing else of that
  // file goes out.
  async function withCodexDefaults(read: Promise<WorkflowViewPayload | undefined>): Promise<WorkflowViewPayload | undefined> {
    const payload = await read;
    if (payload?.selection?.state !== 'ok') {
      return payload;
    }
    const codex = await codexRunSettings({});
    const profile = (source: CodexSettingSource): string | null => (source.startsWith('config:') ? plainOrNull(source.slice('config:'.length)) ?? null : null);
    return {
      ...payload,
      codex_defaults: {
        model: { value: modelOrNull(codex.model) ?? null, profile: profile(codex.model_source) },
        effort: { value: plainOrNull(codex.reasoning_effort) ?? null, profile: profile(codex.reasoning_effort_source) },
      },
    };
  }

  // GET api/workflows[?workspace=<name>]: the Workflow page's payload (readWorkflowView), from the
  // editor's settings folder when the editor is configured, with sf serve's Config (the editor's:
  // the values the plan check inherits, as Preview and Save project them); can_edit_overlay true only
  // then, on both listeners alike; Codex's own settings beside it (withCodexDefaults). Any other key,
  // a repeated key, a bad name or a workspace not registered is an empty 404. The name SHARED_FILE
  // asks for the settings all workspaces share.
  async function workflowsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const workspace = query.get('workspace');
    if (keys.some((key) => key !== 'workspace') || keys.length > 1 || (workspace !== null && workspace !== SHARED_FILE && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    await hostRead(res, withCodexDefaults(readWorkflowView(workspace ?? undefined, workflowEditor?.configRoot, workflowEditor !== undefined, workflowEditor?.config)));
  }

  // GET api/jobs/<ws>/<ticket>/changes: the base and the published iterations; with
  // ?from=base|<N>&to=<N> the files of that view (the base of to against to, or to - 1 against to).
  // Any other query or pair is undefined (an empty 404).
  async function changesOf(job: Job, query: URLSearchParams): Promise<unknown> {
    const keys = [...query.keys()];
    if (keys.length === 0) {
      return changes.index(job);
    }
    const from = query.get('from');
    const to = iterationParam(query.get('to'));
    if (keys.length !== 2 || from === null || to === undefined || (from !== 'base' && iterationParam(from) === undefined)) {
      return undefined;
    }
    return changes.files(job, from === 'base' ? 'base' : Number(from), to);
  }

  // GET api/jobs/<ws>/<ticket>/file?at=base|<N>&path=<path> (&of=<N> with at=base, the
  // last iteration when left out): one side of one file of a view's list.
  async function fileOf(job: Job, query: URLSearchParams): Promise<unknown> {
    const at = query.get('at');
    const path = query.get('path');
    const of = query.get('of');
    const allowed = new Set(['at', 'path', ...(at === 'base' ? ['of'] : [])]);
    const keys = [...query.keys()];
    if (at === null || path === null || keys.some((name) => !allowed.has(name)) || new Set(keys).size !== keys.length) {
      return undefined;
    }
    if (at === 'base') {
      const n = of === null ? job.iteration : iterationParam(of);
      return n === undefined ? undefined : changes.file(job, 'base', n, path);
    }
    const n = iterationParam(at);
    return n === undefined ? undefined : changes.file(job, n, n, path);
  }

  // GET api/jobs/<ws>/<ticket>/stream?from=<line>: the entries of at most STREAM_PAGE_LINES
  // lines of events.jsonl from the 0-based from, in line order; next is the first line not read, end
  // whether the file has no more lines. The job's files are read once for the page.
  async function streamPage(workspace: string, ticket: string, from: number): Promise<{ entries: StreamEntry[]; next: number; end: boolean }> {
    const lines: Array<[string, number]> = [];
    let end = true;
    const stop = new AbortController();
    try {
      await followLines(jobs.eventsPath(workspace, ticket), false, (raw, line) => {
        if (line >= from + STREAM_PAGE_LINES) {
          end = false;
          stop.abort();
        } else if (line >= from) {
          lines.push([raw, line]);
        }
      }, stop.signal);
    } catch (error) {
      // A job without events.jsonl has no entries yet.
      if (!(error instanceof FactoryError)) {
        throw error;
      }
      return { entries: [], next: 0, end: true };
    }
    const ctx = streamContext(jobs, workspace, ticket);
    const entries: StreamEntry[] = [];
    for (const [raw, line] of lines) {
      entries.push(...(await lineEntries(raw, line, ctx)));
    }
    return { entries, next: from + lines.length, end };
  }

  // GET api/tickets/<ws>/<ticket>/page: the planned ticket page in one payload: the tickets
  // row with its conversation, the Task file with its sha256 (the version a Save starts from) and
  // mtime, the plan in plain words, the last check (null without the Task checks), whether the
  // workspace's automatic checks run (check_automatic), the plan-check rounds of
  // every version (check_rounds, failed ones included; check_usd, the sum of the known costs;
  // check_usd_complete, false when a cost is unknown; check_round_list, checkRoundList's rounds,
  // newest first; all-time), the history, newest first,
  // queue, always null, the planner session's view (null when none runs or without the planner)
  // and the ticket's prototypes (listPrototypes', [] without the prototypes folder). A ticket that
  // is not in the tickets list is an empty 404.
  async function ticketPage(res: ServerResponse, [workspace, ticket]: string[], query: URLSearchParams): Promise<void> {
    const key = jobKey(workspace, ticket);
    const row = key === undefined || [...query.keys()].length > 0 ? undefined : (await setup.tickets()).find((entry) => entry.workspace === key[0] && entry.ticket === key[1]);
    if (key === undefined || row === undefined) {
      empty(res, 404);
      return;
    }
    let file;
    try {
      file = await setup.taskFile(...key);
    } catch (error) {
      refuseRead(res, error);
      return;
    }
    let check = null;
    let records: CheckRecord[] = [];
    if (checks !== undefined) {
      try {
        check = await checks.view(...key, undefined, { steps: true });
        records = await checks.store.records(...key);
      } catch (error) {
        console.error(error);
      }
    }
    let plannerSession = null;
    if (planner !== undefined) {
      try {
        plannerSession = plannerSessionView(await planner.session(...key));
      } catch (error) {
        console.error(error);
      }
    }
    let checkAutomatic = false;
    if (autoChecks !== undefined) {
      try {
        checkAutomatic = await autoChecks.automatic(key[0]);
      } catch (error) {
        console.error(error);
      }
    }
    sendJson(res, 200, {
      ticket: await ticketEntry(row, checks),
      // jira_source: the Jira plan's saved source (src/jira-plan.ts), null for a planner Task;
      // mtime: when the file was last written (ISO 8601).
      task: { text: file.text, sha256: file.sha256, mtime: file.mtime, jira_source: jiraSourceOf(file.text) },
      // Whether the workspace's automatic Task checks run (AutoChecks.automatic); false without them.
      check_automatic: checkAutomatic,
      plan: planOf(file.text, row),
      check,
      check_rounds: records.length,
      check_usd: records.reduce((total, record) => total + (record.cost_usd ?? 0), 0),
      check_usd_complete: records.every((record) => record.cost_usd !== null),
      check_round_list: checkRoundList(records),
      history: await history.timeline(...key, { sha256: file.sha256, mtime: file.mtime }),
      // The time the revision shown (task.sha256) was approved; null when it was not.
      plan_approved_at: (await history.approvedAt(...key, file.sha256)) ?? null,
      queue: null,
      planner_session: plannerSession,
      prototypes: await prototypesOf(key),
    });
  }

  // A ticket's prototypes as its payloads list them: [] without the prototypes folder.
  async function prototypesOf([workspace, ticket]: [string, string]): Promise<PrototypeEntry[]> {
    return prototypes === undefined ? [] : listPrototypes(prototypes, workspace, ticket);
  }

  // The ticket's planner session as it runs now, and the ticket's prototypes: {session: its view,
  // or null, prototypes: listPrototypes'} ([] without the prototypes folder), the session read
  // through DashboardPlanner.session, which removes the record of one that ended; names that are
  // not a workspace's and a ticket's are an empty 404.
  async function plannerRead(res: ServerResponse, [workspace, ticket]: string[]): Promise<void> {
    const key = jobKey(workspace, ticket);
    if (key === undefined) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, {
      session: plannerSessionView(await planner!.session(...key)),
      prototypes: await prototypesOf(key),
    });
  }

  // GET api/tickets/<ws>/<ticket>/task[?archived=1]: the Task file through the Task file reader,
  // as text/markdown. A missing ticket, workspace or file is an empty 404, as for the other reads;
  // a file the reader refuses (not a Task file, not a regular file) answers its refusal.
  async function taskText(res: ServerResponse, [workspace, ticket]: string[], query: URLSearchParams): Promise<void> {
    const key = jobKey(workspace, ticket);
    const archived = query.get('archived');
    if (key === undefined || (archived !== null && archived !== '1') || query.getAll('archived').length > 1) {
      empty(res, 404);
      return;
    }
    let text: string;
    try {
      text = await setup.taskText(...key, archived === '1');
    } catch (error) {
      refuseRead(res, error);
      return;
    }
    body(res, 'text/markdown; charset=utf-8', text);
  }

  // GET api/tickets/<ws>/<ticket>/attachments/<name>: one image of the ticket with the
  // type told by its bytes and nosniff. A missing ticket, workspace, Task file or image is an empty
  // 404; anything the attachments module refuses answers its refusal.
  async function attachmentFile(res: ServerResponse, [workspace, ticket, name]: string[], query: URLSearchParams): Promise<void> {
    const key = jobKey(workspace, ticket);
    if (key === undefined || [...query.keys()].length > 0) {
      empty(res, 404);
      return;
    }
    let image;
    try {
      image = await setup.readAttachment(...key, name!);
    } catch (error) {
      if (error instanceof FactoryError && error.code === 'attachment_missing') {
        empty(res, 404);
        return;
      }
      refuseRead(res, error);
      return;
    }
    res.writeHead(200, { 'content-type': image.type, 'x-content-type-options': 'nosniff' }).end(image.data);
  }

  // GET api/tickets/<ws>/<ticket>/check: the ticket's last check as JSON, with whether it
  // is stale (the Task file changed since) and running, and with step_lines, as the ticket page's; check
  // null when there is none. A missing workspace or Task file is an empty 404.
  async function checkView(res: ServerResponse, key: [string, string]): Promise<void> {
    if (checks === undefined) {
      empty(res, 404);
      return;
    }
    let view;
    try {
      view = await checks.view(...key, undefined, { steps: true });
    } catch (error) {
      if (error instanceof FactoryError && statusOf(error.code) === 404) {
        empty(res, 404);
        return;
      }
      throw error;
    }
    if (view.current_sha256 === null && view.check === null) {
      empty(res, 404);
      return;
    }
    sendJson(res, 200, view);
  }

  return { route, checkView };
}
