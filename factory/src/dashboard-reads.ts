// Dashboard GET routes. Reading a planner session can clear its ended record.
// Reading a handed-over job can record a push check and advance the job.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { archivedResults, type ArchivedRun, archivedRun } from './dashboard-archives.js';
import { archivedDelivery, type DeliveryView } from './dashboard-delivery.js';
import { listLandings } from './execution/auto-land.js';
import { readJobFile } from './fix-history.js';
import { mrNotes } from './mr-notes.js';
import { isIsoUtc } from './review-results.js';
import { type CoordinatorQuestion, type CoordinatorState, readCoordinator } from './coordinator.js';
import { type DashboardContext, iterationParam, jobKey, matchPath, noQuery, plannerSessionView } from './dashboard-context.js';
import { landingsOf } from './dashboard-landings.js';
import { type MessageView, readMessageViews } from './dashboard-messages.js';
import { jobDetail, planOf, ticketEntry, ticketsPayload, withPreview, workspacesPayload } from './dashboard-payloads.js';
import { workflowFileProblem } from './dashboard-own-workflow-editor.js';
import { stepFileRead } from './dashboard-step-files.js';
import { modelOrNull, plainOrNull, readWorkflowFile, readWorkflowView, type WorkflowFileAnswer, type WorkflowViewPayload } from './dashboard-workflow.js';
import { exportedWorkflow, workflowList } from './dashboard-workflow-catalog.js';
import { workflowOverlayRead } from './dashboard-workflow-editor.js';
import { FactoryError } from './errors.js';
import { kindsForClients } from './findings-kinds.js';
import { type CodexSettingSource, codexRunSettings } from './gate.js';
import { statusOf } from './http.js';
import { lineEntries, type StreamEntry, streamContext } from './job-stream.js';
import type { Job, JobStore } from './jobs.js';
import { evidenceBytes } from './result-evidence.js';
import { jobCommandResult } from './review-result-store.js';
import { listPrototypes, PROTOTYPE_FRAME_CSP, PROTOTYPE_PAGE_CSP, type PrototypeEntry, prototypePage, readPrototype } from './prototypes.js';
import { explainSettings, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';
import { skillsForClients, skillsView } from './skill-uses.js';
import { skillText } from './skills.js';
import { STATS_DAYS, STATS_MAX_JOBS, STATS_WEEKS } from './stats.js';
import { type CheckMode, type CheckRecord, type CheckVerdict, recordMode, recordVerdict } from './task-check.js';
import { jiraSourceOf } from './jira-plan.js';
import { readVisionPage, VISION_PAGE_CSP } from './vision.js';
import { followLines } from './watch.js';
import { shownProposals, type WatcherAnswer } from './watcher-proposals.js';
import { watcherView } from './watcher-records.js';
import { SHARED_FILE } from './workflow-source.js';

export const STREAM_PAGE_LINES = 2000;
const PUSH_CHECK_INTERVAL_MS = 60_000;

// Each "*" in the route pattern gives one entry in params.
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

// Check records without a mode count as full rounds. An unknown cost is null.
export interface CheckRound {
  ended_at: string;
  mode: CheckMode;
  verdict: CheckVerdict | 'failed';
  cost_usd: number | null;
}

export function checkRoundList(records: readonly CheckRecord[]): CheckRound[] {
  return records.map((record): CheckRound => ({
    ended_at: record.ended_at,
    mode: recordMode(record.mode),
    verdict: recordVerdict(record),
    cost_usd: record.cost_usd,
  })).sort((a, b) => b.ended_at.localeCompare(a.ended_at));
}

export type CoordinatorCard = Omit<CoordinatorState, 'questions' | 'answered_questions'> & { questions: Array<Pick<CoordinatorQuestion, 'id' | 'text' | 'at'>> };
function coordinatorCard({ answered_questions: _receipts, questions, ...state }: CoordinatorState): CoordinatorCard {
  return { ...state, questions: questions.map(({ id, text, at }) => ({ id, text, at })) };
}

// Messages are 'broken' if their record is invalid or unreadable, and omitted if none match.
export interface ArchivedMrView {
  workspace: string;
  ticket: string;
  created_at: string;
  branch: string;
  base: string;
  notes: string;
  text: string | null; // Null if the run saved no MR text.
  mr: Job['mr'];
  delivery: DeliveryView;
  messages?: MessageView[] | 'broken';
}

export async function archivedMrView(jobs: JobStore, stateDir: string, workspace: string, ticket: string, run: string): Promise<ArchivedMrView | undefined> {
  const found = await archivedRun(jobs, workspace, ticket, run);
  return found === undefined ? undefined : mergeRequestOf(jobs, stateDir, found);
}

// Match the landing by archive name and run.
async function mergeRequestOf(jobs: JobStore, stateDir: string, { name, dir, job }: ArchivedRun): Promise<ArchivedMrView | undefined> {
  const { workspace, ticket, created_at: run } = job;
  let text: string | undefined;
  let events: string | undefined;
  try {
    text = await readJobFile(dir, 'mr.md');
    events = await readJobFile(dir, 'events.jsonl');
  } catch (error) {
    // Treat a linked or non-regular file of the archive as a missing run.
    if (error instanceof FactoryError) {
      return undefined;
    }
    throw error;
  }
  // Use the archive directory name so mrNotes reads this run's files.
  const archived: Job = { ...job, ticket: name };
  const record = (await listLandings(stateDir)).records.find(({ record: { key, archive_dir } }) => key.workspace === workspace && key.ticket === ticket && key.created_at === run
    && archive_dir !== null && archive_dir.split('/').at(-1) === name)?.record;
  const messages = await readMessageViews(dir, run);
  return {
    workspace, ticket, created_at: run, branch: job.branch, base: job.base, notes: await mrNotes(jobs, archived), text: text ?? null, mr: job.mr,
    delivery: await archivedDelivery(jobs, archived, { events: events ?? '', record, mrText: text !== undefined }), ...(messages === undefined ? {} : { messages }),
  };
}

export async function coordinatorView(stateDir: string): Promise<CoordinatorCard> {
  return coordinatorCard(await readCoordinator(stateDir));
}

export function readHandlers(ctx: DashboardContext) {
  const { jobs, actions, setup, checks, autoChecks, queue, digests, worklog, health, planner, prototypes, workflowEditor, preview, gateOn, files, changes, history, stats, goals, empty, sendBody, sendJson, refuseRead, jobsOf } = ctx;
  const overlayRead = workflowEditor === undefined ? undefined : workflowOverlayRead(workflowEditor, sendJson);

  const getRoutes: GetRoute[] = [
    ...[...files].map(([pattern, file]): GetRoute => ({ pattern, handler: ({ res }) => sendBody(res, 200, { 'content-type': file.type }, file.asset) })),
    { pattern: 'api/jobs', handler: async ({ res, remote }) => sendJson(res, 200, await jobsOf(remote)) },
    { pattern: 'api/landings', handler: ({ res, query }) => landingsSearch(res, query) },
    { pattern: 'api/workspaces', handler: async ({ res }) => sendJson(res, 200, await workspacesPayload(setup, ctx.stateDir)) },
    { pattern: 'api/tickets', handler: async ({ res }) => sendJson(res, 200, await ticketsPayload(setup, checks, queue, planner)) },
    { pattern: 'api/stats', handler: ({ res, query }) => statsView(res, query) },
    { pattern: 'api/watcher', handler: ({ res, query }) => watcherRead(res, query) },
    { pattern: 'api/goals', handler: ({ res, query }) => goalsView(res, query) },
    { pattern: 'api/workflows', handler: ({ res, query }) => workflowsView(res, query) },
    { pattern: 'api/workflow', handler: ({ res, query }) => workflowFileRead(res, query) },
    { pattern: 'api/workflow-list', when: noQuery, handler: ({ res }) => hostRead(res, workflowList(workflowEditor?.configRoot)) },
    { pattern: 'api/workflow-export', handler: ({ res, query }) => workflowExport(res, query) },
    { pattern: 'api/workspaces/*/workflow-overlay', when: (query) => overlayRead !== undefined && noQuery(query), handler: ({ res, params: [workspace] }) => overlayRead!(res, workspace!) },
    { pattern: 'api/health', when: (query) => health !== undefined && noQuery(query), handler: ({ res }) => sendJson(res, 200, health!.list()) },
    { pattern: 'api/coordinator', when: noQuery, handler: async ({ res }) => sendJson(res, 200, await coordinatorView(ctx.stateDir)) },
    // Only sf vision writes this HTML. It runs at an opaque origin.
    // The policy permits inline code and data images.
    { pattern: 'vision/*', when: noQuery, handler: ({ res, params: [workspace] }) => visionRead(res, workspace!) },
    // Serve prototype HTML only to requests with Sec-Fetch-Dest: iframe. The wrapper sandboxes it.
    { pattern: 'prototypes/*/*/*', when: (query) => prototypes !== undefined && noQuery(query), handler: ({ res, params }) => prototypePageRead(res, params) },
    { pattern: 'prototype-frames/*/*/*', when: (query) => prototypes !== undefined && noQuery(query), handler: ({ req, res, params }) => prototypeFrameRead(req, res, params) },
    // Strip local skill source paths and the coordinator checkout path from the list.
    { pattern: 'api/skills', when: noQuery, handler: ({ res }) => hostRead(res, skillsView(workflowEditor?.configRoot, workflowEditor?.config).then(skillsForClients)) },
    { pattern: 'api/skills/*', when: noQuery, handler: ({ res, params: [name] }) => hostRead(res, skillText(name!)) },
    { pattern: 'api/checks', when: noQuery, handler: ({ res }) => hostRead(res, kindsForClients(ctx.stateDir, workflowEditor?.configRoot)) },
    { pattern: 'api/digests', when: (query) => digests !== undefined && noQuery(query), handler: async ({ res }) => sendJson(res, 200, await digests!.list()) },
    { pattern: 'api/digests/*', when: (query) => digests !== undefined && noQuery(query), handler: ({ res, params: [id] }) => digestRecord(res, id!) },
    { pattern: 'api/worklog', when: (query) => worklog !== undefined && noQuery(query), handler: ({ res }) => hostRead(res, worklog!.list()) },
    { pattern: 'api/worklog/*', when: (query) => worklog !== undefined && noQuery(query), handler: ({ res, params: [date] }) => worklogDay(res, date!) },
    { pattern: 'api/tickets/*/*/page', handler: ({ res, params, query }) => ticketPage(res, params, query) },
    { pattern: 'api/tickets/*/*/task', handler: ({ res, params, query }) => taskText(res, params, query) },
    { pattern: 'api/tickets/*/*/planner', when: (query) => planner !== undefined && noQuery(query), handler: ({ res, params }) => plannerRead(res, params) },
    { pattern: 'api/tickets/*/*/attachments/*', handler: ({ res, params, query }) => attachmentFile(res, params, query) },
    { pattern: 'api/jobs/*/*', handler: jobRead(jobView) },
    { pattern: 'api/jobs/*/*/stream', handler: jobRead(streamView) },
    { pattern: 'api/jobs/*/*/archived-mr', handler: archivedMrRead },
    { pattern: 'api/jobs/*/*/mr', handler: jobRead(mrText) },
    { pattern: 'api/jobs/*/*/mr-view', when: noQuery, handler: jobRead(mrView) },
    { pattern: 'api/jobs/*/*/changes', handler: jobRead(({ res, query }, job) => sendFound(res, changesOf(job, query))) },
    { pattern: 'api/jobs/*/*/file', handler: jobRead(({ res, query }, job) => sendFound(res, fileOf(job, query))) },
    { pattern: 'api/jobs/*/*/iterations/*/report', handler: jobRead((get, job) => iterationFile(get, job, 'report')) },
    { pattern: 'api/jobs/*/*/iterations/*/patch', handler: jobRead((get, job) => iterationFile(get, job, 'patch')) },
    { pattern: 'api/jobs/*/*/evidence', handler: jobRead(evidenceRead) },
    { pattern: 'api/jobs/*/*/step-file', handler: stepFileOf },
  ];

  async function visionRead(res: ServerResponse, workspace: string): Promise<void> {
    const page = await readVisionPage(ctx.stateDir, workspace);
    if (page === undefined) {
      empty(res, 404);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': VISION_PAGE_CSP }, page);
  }

  async function prototypePageRead(res: ServerResponse, [workspace, ticket, name]: string[]): Promise<void> {
    if (jobKey(workspace, ticket) === undefined || (await readPrototype(prototypes!, workspace!, ticket!, name!)) === undefined) {
      empty(res, 404);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PROTOTYPE_PAGE_CSP }, prototypePage(workspace!, ticket!, name!));
  }

  async function prototypeFrameRead(req: IncomingMessage, res: ServerResponse, [workspace, ticket, name]: string[]): Promise<void> {
    const bytes = req.headers['sec-fetch-dest'] !== 'iframe' || jobKey(workspace, ticket) === undefined ? undefined : await readPrototype(prototypes!, workspace!, ticket!, name!);
    if (bytes === undefined) {
      empty(res, 404);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PROTOTYPE_FRAME_CSP }, bytes);
  }

  async function hostRead(res: ServerResponse, found: Promise<unknown>): Promise<void> {
    try {
      await sendFound(res, found);
    } catch (error) {
      await refuseRead(res, error);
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

  async function sendFound(res: ServerResponse, found: Promise<unknown>): Promise<void> {
    const data = await found;
    if (data === undefined) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, data);
  }

  async function digestRecord(res: ServerResponse, id: string): Promise<void> {
    await sendFound(res, digests!.read(id));
  }

  // Send the worklog's error message even for a missing day.
  async function worklogDay(res: ServerResponse, date: string): Promise<void> {
    try {
      await sendJson(res, 200, await worklog!.show(date));
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        throw error;
      }
      await sendJson(res, statusOf(error.code), { ok: false, error: { code: error.code, message: error.message } });
    }
  }

  // Check for the user's push in the background so the job view can answer immediately.
  async function jobView({ res, remote }: GetRequest, job: Job): Promise<void> {
    if (job.state === 'handed_over') {
      void actions.checkHandedOver(job.workspace, job.ticket, PUSH_CHECK_INTERVAL_MS).catch((error: unknown) => console.error(error));
    }
    await sendJson(res, 200, withPreview(await jobDetail(jobs, job, gateOn, actions, setup), preview?.statusFor(job), remote));
  }

  async function archivedMrRead({ res, query, params }: GetRequest): Promise<void> {
    const key = jobKey(params[0], params[1]);
    const keys = [...query.keys()];
    const run = query.get('run');
    const found = key === undefined || keys.length !== 1 || keys[0] !== 'run' || !isIsoUtc(run) ? undefined : await archivedRun(jobs, ...key, run);
    const view = found === undefined ? undefined : (await archivedResults(jobs, found)) ?? await mergeRequestOf(jobs, ctx.stateDir, found);
    if (view === undefined) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, view);
  }

  // The job on the Board when it is the run that the query names, else that run's archive. A job on the
  // Board that cannot be read keeps no archived run from its files. Without an archive, a malformed one
  // proves no run, and a read that failed says nothing about it and fails here too.
  async function stepFileOf(get: GetRequest): Promise<void> {
    const key = jobKey(get.params[0], get.params[1]);
    const run = get.query.get('run');
    if (key === undefined || run === null) {
      empty(get.res, 404);
      return;
    }
    let job: Job | undefined;
    let failure: { error: unknown } | undefined;
    try {
      job = await jobs.read(...key);
    } catch (error) {
      failure = { error };
    }
    if (job?.created_at === run) {
      await stepFileRead(jobs, get, job, { sendBody, sendJson });
      return;
    }
    const found = await archivedRun(jobs, ...key, run);
    if (found === undefined && failure !== undefined && !(failure.error instanceof FactoryError)) {
      throw failure.error;
    }
    if (found === undefined) {
      empty(get.res, 404);
      return;
    }
    await stepFileRead(jobs, get, found.job, { sendBody, sendJson }, found.dir);
  }

  async function streamView({ res, query }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    const from = query.get('from') ?? '0';
    if (!/^\d{1,9}$/.test(from)) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, await streamPage(...key, Number(from)));
  }

  async function mrText({ res }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    const text = await jobs.readMrText(...key);
    if (text === undefined) {
      empty(res, 404);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'text/markdown; charset=utf-8' }, text);
  }

  async function mrView({ res }: GetRequest, _job: Job, key: [string, string]): Promise<void> {
    let view;
    try {
      view = await actions.mergeRequestView(...key);
    } catch (error) {
      await refuseRead(res, error);
      return;
    }
    if (view === undefined) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, view);
  }

  async function iterationFile({ res, params }: GetRequest, job: Job, which: 'report' | 'patch'): Promise<void> {
    const number = iterationParam(params[2]);
    if (number === undefined || number > job.iteration) {
      empty(res, 404);
      return;
    }
    const iteration = await jobs.readIteration(job.workspace, job.ticket, number);
    if (which === 'report') {
      await sendBody(res, 200, { 'content-type': 'text/markdown; charset=utf-8' }, iteration.report);
    } else {
      await sendBody(res, 200, { 'content-type': 'text/x-diff; charset=utf-8' }, iteration.patch);
    }
  }

  // Use evidenceBytes to enforce the attempt's file list and byte limits.
  // It rejects linked evidence paths so a listed file cannot expose host files.
  // A run in the link guards against serving evidence from a replacement job.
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
    // Use the same entry as evidenceBytes so the type matches the size limit.
    const kind = result!.evidence.find((entry) => entry.path === path)!.kind;
    await sendBody(res, 200, { 'content-type': kind === 'screenshot' ? 'image/png' : 'text/plain; charset=utf-8' }, bytes);
  }

  async function statsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const days = STATS_DAYS.find((value) => String(value) === query.get('days'));
    const weeks = STATS_WEEKS.find((value) => String(value) === query.get('weeks'));
    const period = days !== undefined && !keys.includes('weeks') ? { days } : weeks !== undefined && !keys.includes('days') ? { weeks } : undefined;
    const workspace = query.get('workspace');
    if (period === undefined || new Set(keys).size !== keys.length || keys.some((key) => key !== 'days' && key !== 'weeks' && key !== 'workspace')
      || (workspace !== null && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, await stats.compute({ ...period, workspace }));
  }

  // The explanations of expensive and stopped jobs, and the proposals made from them, have an address of
  // their own, because the answer of api/stats holds no text of messages or reviews. The proposals are the
  // same for all weeks and workspaces.
  async function watcherRead(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const weeks = STATS_WEEKS.find((value) => String(value) === query.get('weeks'));
    const workspace = query.get('workspace');
    if (weeks === undefined || new Set(keys).size !== keys.length || keys.some((key) => key !== 'weeks' && key !== 'workspace') || (workspace !== null && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    const answer = async (): Promise<WatcherAnswer> => {
      const { on } = explainSettings(await loadRegistry(workflowEditor?.configRoot));
      return { ...(await watcherView(jobs, { weeks, workspace, on, maxJobs: STATS_MAX_JOBS })), proposals: await shownProposals(ctx.stateDir, jobs) };
    };
    await hostRead(res, answer());
  }

  async function landingsSearch(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const ws = query.get('ws') ?? '';
    if (new Set(keys).size !== keys.length || keys.some((key) => key !== 'ws' && key !== 'q') || (ws !== '' && !WORKSPACE_NAME_PATTERN.test(ws))) {
      await sendJson(res, 400, { ok: false, error: { code: 'invalid_request', message: 'api/landings takes at most one ws (a workspace name) and one q.' } });
      return;
    }
    await sendJson(res, 200, await landingsOf(jobs).search(setup, ws === '' ? null : ws, query.get('q') ?? ''));
  }

  async function goalsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const workspace = query.get('workspace');
    if (keys.some((key) => key !== 'workspace') || keys.length > 1 || (workspace !== null && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, await goals.compute({ workspace }));
  }

  // Expose only the Codex defaults and their profile names, through the page's name filters.
  // The answer that names the default alone shows no workflow and passes as it is.
  async function withCodexDefaults(read: Promise<WorkflowViewPayload | WorkflowFileAnswer | undefined>): Promise<WorkflowViewPayload | WorkflowFileAnswer | undefined> {
    const payload = await read;
    if (payload === undefined || 'default' in payload || payload.selection?.state !== 'ok') {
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

  // Read with the editor's config so inherited plan-check values agree with Preview and Save.
  // SHARED_FILE selects the shared settings alone.
  async function workflowsView(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const keys = [...query.keys()];
    const workspace = query.get('workspace');
    if (keys.some((key) => key !== 'workspace') || keys.length > 1 || (workspace !== null && workspace !== SHARED_FILE && !WORKSPACE_NAME_PATTERN.test(workspace))) {
      empty(res, 404);
      return;
    }
    await hostRead(res, withCodexDefaults(readWorkflowView(workspace ?? undefined, workflowEditor?.configRoot, workflowEditor !== undefined, workflowEditor?.config, jobs)));
  }

  // The workspace and the ID of a request that names both once and nothing else.
  function workflowQuery(query: URLSearchParams): [workspace: string, id: string] | undefined {
    const [workspace, id] = [query.get('workspace'), query.get('id')];
    return [...query.keys()].length !== 2 || workspace === null || id === null ? undefined : [workspace, id];
  }

  async function workflowFileRead(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const asked = workflowQuery(query);
    await hostRead(res, asked === undefined ? Promise.resolve(undefined) : withCodexDefaults(readWorkflowFile(...asked, workflowEditor?.configRoot, workflowEditor?.config, workflowEditor && workflowFileProblem)));
  }

  // Send an own workflow file as it is stored. Its ID follows the pattern of a workflow ID, so it can
  // stand in the header.
  async function workflowExport(res: ServerResponse, query: URLSearchParams): Promise<void> {
    const asked = workflowQuery(query);
    if (asked === undefined) {
      empty(res, 404);
      return;
    }
    const [workspace, id] = asked;
    let bytes: Buffer | undefined;
    try {
      bytes = await exportedWorkflow(workspace, id, workflowEditor?.configRoot);
    } catch (error) {
      await refuseRead(res, error);
      return;
    }
    if (bytes === undefined) {
      empty(res, 404);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'application/yaml', 'content-disposition': `attachment; filename="${id}.yaml"`, 'x-content-type-options': 'nosniff' }, bytes);
  }

  // Compare the iteration named by to against its base or the immediately preceding iteration.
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

  // Changes.file serves only paths shown by a Changes view.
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

  // The cursor counts complete lines in events.jsonl from zero, even when a line yields no entry.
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
      // followLines reports a missing events file as a job error. The stream is empty then.
      if (!(error instanceof FactoryError)) {
        throw error;
      }
      return { entries: [], next: 0, end: true };
    }
    // Share one context per page so entries reuse the same reads of job files.
    const ctx = streamContext(jobs, workspace, ticket);
    const entries: StreamEntry[] = [];
    for (const [raw, line] of lines) {
      entries.push(...(await lineEntries(raw, line, ctx)));
    }
    return { entries, next: from + lines.length, end };
  }

  // The Task SHA-256 is the version a Save starts from. Check totals include all revisions.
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
      await refuseRead(res, error);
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
    await sendJson(res, 200, {
      ticket: await ticketEntry(row, checks),
      task: { text: file.text, sha256: file.sha256, mtime: file.mtime, jira_source: jiraSourceOf(file.text) },
      check_automatic: checkAutomatic,
      plan: planOf(file.text, row),
      check,
      check_rounds: records.length,
      check_usd: records.reduce((total, record) => total + (record.cost_usd ?? 0), 0),
      check_usd_complete: records.every((record) => record.cost_usd !== null),
      check_round_list: checkRoundList(records),
      history: await history.timeline(...key, { sha256: file.sha256, mtime: file.mtime }),
      plan_approved_at: (await history.approvedAt(...key, file.sha256)) ?? null,
      queue: null,
      planner_session: plannerSession,
      prototypes: await prototypesOf(key),
    });
  }

  async function prototypesOf([workspace, ticket]: [string, string]): Promise<PrototypeEntry[]> {
    return prototypes === undefined ? [] : listPrototypes(prototypes, workspace, ticket);
  }

  async function plannerRead(res: ServerResponse, [workspace, ticket]: string[]): Promise<void> {
    const key = jobKey(workspace, ticket);
    if (key === undefined) {
      empty(res, 404);
      return;
    }
    await sendJson(res, 200, {
      session: plannerSessionView(await planner!.session(...key)),
      prototypes: await prototypesOf(key),
    });
  }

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
      await refuseRead(res, error);
      return;
    }
    await sendBody(res, 200, { 'content-type': 'text/markdown; charset=utf-8' }, text);
  }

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
      await refuseRead(res, error);
      return;
    }
    res.writeHead(200, { 'content-type': image.type, 'x-content-type-options': 'nosniff' }).end(image.data);
  }

  // A saved check can outlive the Task file. Return it even when the current digest is null.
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
    await sendJson(res, 200, view);
  }

  return { route, checkView };
}
