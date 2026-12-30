// Serves the dashboard over loopback HTTP, with a separate listener for Tailscale.
// Requests need a token URL or the cookie issued by a token visit after listener checks.
// The listener determines whether a request is remote.
import { createHmac, randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { writeFileAtomic } from './atomic.js';
import { Changes } from './changes.js';
import { changeFeed } from './dashboard-changes.js';
import { type DashboardContext, hasCookie, jobKey, matchPath, type Post, type Stream, type TicketKey, targetOf } from './dashboard-context.js';
import { ToolCallCounter } from './dashboard-payloads.js';
import { postHandlers } from './dashboard-posts.js';
import { RETIRED_JOB_ACTIONS } from './dashboard-routes.js';
import { readHandlers } from './dashboard-reads.js';
import { type Compress, prepareDashboardAsset, type SendBody, sendDashboardBody, sendDashboardJson, type SendJson } from './dashboard-response.js';
import { workflowFilePost } from './dashboard-own-workflow-editor.js';
import { type WorkflowEditor, workflowOverlayPost } from './dashboard-workflow-editor.js';
import { FactoryError } from './errors.js';
import type { Digests } from './digest-run.js';
import type { Worklog } from './worklog.js';
import type { Execution } from './execution.js';
import type { HealthMonitor } from './health.js';
import type { ImportedIssue } from './issue-import.js';
import type { RunQueue } from './queue.js';
import { listen, LOOPBACK_HOST, sameSecret, statusOf } from './http.js';
import type { Job, JobState, JobStore } from './jobs.js';
import type { PlannerSession, ResultStart } from './planner-session.js';
import { DIGEST_DEFAULTS } from './registry.js';
import { DASHBOARD_TOKEN_FILE as TOKEN_FILE, readTokenFile } from './secrets.js';
import type { Setup } from './setup.js';
import type { TaskChecks } from './task-check.js';
import type { AutoChecks } from './task-check-auto.js';
import type { ManagedPreview } from './managed-preview.js';
import { TicketHistory } from './ticket-history.js';
import { Goals } from './goals.js';
import { Stats } from './stats.js';

export { DASHBOARD_TOKEN_FILE as TOKEN_FILE } from './secrets.js';
export { jobDetail, jobsPayload, NOW_TAIL_BYTES, planOf, ticketEntry, ticketsPayload, ToolCallCounter, workspacesPayload } from './dashboard-payloads.js';
export { MAX_STREAMS } from './dashboard-changes.js';
export { MAX_ACTION_BODY_BYTES, MAX_TASK_BODY_BYTES } from './dashboard-posts.js';
export { STREAM_PAGE_LINES } from './dashboard-reads.js';
export { plannerSessionView } from './dashboard-context.js';

export const DEFAULT_DASHBOARD_PORT = 8788;
// Default target port for Tailscale Serve.
export const DEFAULT_DASHBOARD_REMOTE_PORT = 8789;
const LOOPBACK_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
// The compiled module lives two directories below the package root.
const PACKAGE_DIR = new URL('../../', import.meta.url);
const STATIC_DIR = new URL('static/', PACKAGE_DIR);
const WEB_SOURCE_DIR = new URL('web/', PACKAGE_DIR);
const WEB_BUILD_DIR = new URL('dist/web/', PACKAGE_DIR);
// Support browsers that rely on X-Frame-Options to block framing.
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};
// Keep dashboard.html's deferred scripts in this order. A script can use earlier globals
// during loading.
export const DASHBOARD_SCRIPTS = ['core.js', 'job-screens.js', 'test-entries.js', 'landing-messages.js', 'job-delivery.js', 'push-approval.js', 'job-rounds.js', 'job-own-steps.js', 'workflow-confirmation.js', 'round-causes.js', 'watcher.js', 'job-page.js', 'composer.js', 'job-stop.js', 'job-drafts.js', 'last-review.js', 'step-files.js', 'review-results.js', 'archived-results.js', 'stop-words.js', 'header.js', 'zen.js', 'board.js', 'board-cards.js', 'routing.js', 'coordinator.js', 'ticket-page.js', 'ticket-images.js', 'planner.js', 'planning-source.js', 'reports.js', 'stats-page.js', 'goals.js', 'workflow-stops.js', 'workflow-planning.js', 'workflow-landing.js', 'workflow-settings.js', 'workflow-details.js', 'workflow-view.js', 'workflow-editor.js', 'workflow-form.js', 'workflow-yaml.js', 'workflow-step.js', 'workflow-compare.js', 'workflows.js', 'workflow-default.js', 'workflow-file.js', 'workflow-file-editor.js', 'workflow-file-start.js', 'worklog.js', 'worklog-day.js', 'digest-brief.js', 'digest-cards.js', 'setup.js', 'skills.js', 'checks.js', 'settings.js', 'health.js', 'main.js'] as const;
export type DashboardScript = (typeof DASHBOARD_SCRIPTS)[number];
export function dashboardScriptFiles(): Array<{ file: DashboardScript; url: URL; source: URL }> {
  return DASHBOARD_SCRIPTS.map((file) => ({ file, url: new URL(file, WEB_BUILD_DIR), source: new URL(file.replace(/\.js$/, '.ts'), WEB_SOURCE_DIR) }));
}
const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  'app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  'favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml; charset=utf-8' },
};
const WORKLOG_GUIDE = 'docs/guide/worklog.md';

export type DashboardActions = Pick<Execution, 'start' | 'approve' | 'abort' | 'say' | 'retryReview' | 'retryMr' | 'answerStep' | 'acceptGate' | 'settle' | 'archiveFinished'
  | 'createMergeRequest' | 'mergeMergeRequest' | 'mergeRequestStatus' | 'mergeRequestHost' | 'pause' | 'resumePaused' | 'restart'
  | 'handover' | 'takeback' | 'handedDone' | 'markMerged' | 'checkHandedOver' | 'mergeRequestView' | 'saveMr' | 'resetMr'
  | 'sendLastReview' | 'dismissLastReview' | 'confirmScreenshots' | 'confirmDecisionBatch'>;

export type DashboardSetup = Pick<Setup, 'workspaces' | 'addWorkspace' | 'editWorkspace' | 'workspaceSettings' | 'handoffOf' | 'saveDigestSettings' | 'removeWorkspace' | 'tickets' | 'jobDependencies' | 'chains' | 'createTicket' | 'archiveTicket' | 'restoreTicket' | 'deleteArchivedTicket' | 'setTicketOwner' | 'archivedTickets' | 'searchArchivedTickets' | 'taskText' | 'taskTitle'
  | 'taskFile' | 'saveTask' | 'addAttachment' | 'removeAttachment' | 'readAttachment' | 'setPlanningChat' | 'planningOf' | 'approvePlan' | 'refreshPlan'
  | 'deliveryWorkspace' | 'dependencyStates'>;

export type DashboardDigests = Pick<Digests, 'list' | 'read' | 'start'>;
export type DashboardWorklog = Pick<Worklog, 'list' | 'show' | 'start' | 'rows' | 'approve' | 'dismiss' | 'saveSettings'>;
export type DashboardHealth = Pick<HealthMonitor, 'list'>;
// Bind the session's environment and folders before passing it in.
export interface DashboardPlanner {
  start(workspace: string, ticket: string, result?: ResultStart): Promise<{ started: boolean; session: PlannerSession }>;
  session(workspace: string, ticket: string): Promise<PlannerSession | undefined>;
  stop(workspace: string, ticket: string): Promise<PlannerSession | undefined>;
}

export type DashboardChecks = Pick<TaskChecks, 'start' | 'view' | 'summary' | 'store'>;
export type DashboardAutoChecks = Pick<AutoChecks, 'automatic'>;

export type DashboardQueue = Pick<RunQueue, 'view' | 'add' | 'remove' | 'move' | 'limit' | 'hold' | 'release' | 'rule' | 'force' | 'withTicket' | 'schedule'>;

export type DashboardPreview = Pick<ManagedPreview, 'statusFor'>;

export interface DashboardIssues {
  import(workspace: string, ticket: string): Promise<ImportedIssue>;
}

const unavailable = async (): Promise<never> => {
  throw new FactoryError('setup_unavailable', 'The start screen is not available.');
};
const NO_SETUP: DashboardSetup = {
  workspaces: async () => [],
  workspaceSettings: async () => ({ handoff_default: 'checkout', digest: { times: [...DIGEST_DEFAULTS.times], weekdays_only: DIGEST_DEFAULTS.weekdays_only, language: DIGEST_DEFAULTS.language } }),
  handoffOf: async () => 'checkout',
  tickets: async () => [],
  jobDependencies: async () => [],
  chains: async () => [],
  archivedTickets: async () => [],
  searchArchivedTickets: async () => [],
  taskTitle: async () => null,
  taskText: unavailable,
  taskFile: unavailable,
  saveTask: unavailable,
  approvePlan: unavailable,
  refreshPlan: unavailable,
  archiveTicket: unavailable,
  restoreTicket: unavailable,
  deleteArchivedTicket: unavailable,
  setTicketOwner: unavailable,
  setPlanningChat: unavailable,
  planningOf: async () => ({ owner: 'chatgpt', planning_chat: null }),
  addWorkspace: unavailable,
  removeWorkspace: unavailable,
  editWorkspace: unavailable,
  saveDigestSettings: unavailable,
  createTicket: unavailable,
  addAttachment: unavailable,
  removeAttachment: unavailable,
  readAttachment: unavailable,
  deliveryWorkspace: unavailable,
  dependencyStates: async () => [],
};

export interface RunningDashboard {
  url: URL;
  remoteUrls: URL[];
  remotePort: number | undefined;
  // Never throws. Updates in one turn of the event loop are batched.
  onStateChange(job: Job, from: JobState | null): void;
  // Pass a ticket to refresh its job detail too.
  refreshSetup(ticket?: TicketKey): void;
  // Refreshes the job details and lists after a file change. Never throws.
  refreshJob(workspace: string, ticket: string): void;
  // Refreshes job cards after a log change. Never throws.
  refreshJobs(): void;
  healthChanged(): void;
  coordinatorChanged(): void;
  close(): Promise<void>;
}

export function dashboardUrl(port: number, token: string): URL {
  return new URL(`http://${LOOPBACK_HOST}:${port}/d/${token}/`);
}

const TAILSCALE_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/;

export function dashboardRemoteOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins: string[] = [];
  for (const entry of (env.SF_DASHBOARD_REMOTE_ORIGINS ?? '').split(',').map((part) => part.trim()).filter((part) => part !== '')) {
    const url = URL.parse(entry);
    const lower = entry.toLowerCase();
    if (url === null || url.protocol !== 'https:' || url.port !== '' || (lower !== url.origin && lower !== `${url.origin}/`) || !TAILSCALE_HOSTNAME.test(url.hostname)) {
      throw new FactoryError(
        'invalid_config',
        `SF_DASHBOARD_REMOTE_ORIGINS: "${entry}" is not an https://<machine>.<tailnet>.ts.net origin (https only, a Tailscale name, no port or path); the dashboard is only opened through Tailscale.`,
      );
    }
    if (!origins.includes(url.origin)) {
      origins.push(url.origin);
    }
  }
  return origins;
}

export function remoteDashboardUrls(origins: readonly string[], token: string): URL[] {
  return origins.map((origin) => new URL(`/d/${token}/`, origin));
}

// Require named Tailscale users to restrict actions such as push and merge on the tailnet.
export function dashboardRemoteLogins(origins: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const logins: string[] = [];
  for (const entry of (env.SF_DASHBOARD_REMOTE_LOGINS ?? '').split(',').map((part) => part.trim().toLowerCase()).filter((part) => part !== '')) {
    if (!logins.includes(entry)) {
      logins.push(entry);
    }
  }
  if (origins.length > 0 && logins.length === 0) {
    throw new FactoryError(
      'invalid_config',
      'SF_DASHBOARD_REMOTE_LOGINS is required with SF_DASHBOARD_REMOTE_ORIGINS: the comma-separated Tailscale logins (as tailscale status shows them) that may use the dashboard from another device.',
    );
  }
  return logins;
}

// Port 0 lets the OS allocate a different free port to each listener.
export function checkDashboardPorts(port: number, remotePort: number): void {
  if (port === remotePort && port !== 0) {
    throw new FactoryError('invalid_config', `SF_DASHBOARD_REMOTE_PORT must differ from SF_DASHBOARD_PORT (both are ${port}).`);
  }
}

export function newToken(): string {
  return randomBytes(32).toString('hex');
}

export function readToken(stateDir: string): Promise<string | undefined> {
  return readTokenFile(stateDir, TOKEN_FILE, () => new FactoryError('invalid_token', `${TOKEN_FILE} does not hold a dashboard token.`));
}

// Remove the token when disabled so the CLI won't print a URL for a dead listener.
export async function removeToken(stateDir: string): Promise<void> {
  await rm(join(stateDir, TOKEN_FILE), { force: true });
}

function hostnameOf(host: string | undefined): string | undefined {
  const url = host === undefined ? null : URL.parse(`http://${host}`);
  return url !== null && url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '' && url.password === '' ? url.hostname : undefined;
}

function printableLogin(login: string): string {
  return login.replace(/[^\x21-\x7e]/g, '?').slice(0, 128);
}

// Pass normalized origins and lowercase logins from the dashboard config parsers.
export async function startDashboard(
  port: number, stateDir: string, jobs: JobStore, actions: DashboardActions, setup: DashboardSetup = NO_SETUP,
  { gate: gateOn = true, checks, autoChecks, queue, onWorkspacesChanged, digests, health, planner, prototypes, issues, worklog, workflowEditor, preview, compress = promisify(gzip), remoteOrigins = [], remoteLogins = [], remotePort = DEFAULT_DASHBOARD_REMOTE_PORT }: {
    gate?: boolean; checks?: DashboardChecks; autoChecks?: DashboardAutoChecks; queue?: DashboardQueue; onWorkspacesChanged?: () => void; digests?: DashboardDigests; health?: DashboardHealth; planner?: DashboardPlanner;
    prototypes?: string; issues?: DashboardIssues; worklog?: DashboardWorklog; workflowEditor?: WorkflowEditor; preview?: DashboardPreview;
    // Compresses the page's files at the start and every other answer of this dashboard that allows it.
    compress?: Compress;
    remoteOrigins?: readonly string[]; remoteLogins?: readonly string[]; remotePort?: number;
  } = {},
): Promise<RunningDashboard> {
  const remoteOn = remoteOrigins.length > 0;
  if (remoteOn) {
    dashboardRemoteLogins(remoteOrigins, { SF_DASHBOARD_REMOTE_LOGINS: remoteLogins.join(',') });
    checkDashboardPorts(port, remotePort);
  }
  const loaded: Array<{ path: string; body: Buffer; type: string }> = [];
  for (const [path, { file, type }] of Object.entries(STATIC_FILES)) {
    loaded.push({ path, body: await readFile(new URL(file, STATIC_DIR)), type });
  }
  for (const { file, url } of dashboardScriptFiles()) {
    loaded.push({ path: file, body: await readFile(url), type: 'text/javascript; charset=utf-8' });
  }
  // An install can omit the worklog guide without preventing dashboard startup.
  await readFile(new URL(`../${WORKLOG_GUIDE}`, PACKAGE_DIR)).then(
    (guide) => loaded.push({ path: WORKLOG_GUIDE, body: guide, type: 'text/plain; charset=utf-8' }),
    (error: NodeJS.ErrnoException) => console.error(`warning: the dashboard serves no ${WORKLOG_GUIDE} (${error.code ?? 'unreadable'}).`),
  );
  const files = new Map(await Promise.all(loaded.map(async ({ path, body, type }) => [path, { asset: await prepareDashboardAsset(body, compress), type }] as const)));
  // Reuse the token across restarts so bookmarks keep working.
  let tokenText = await readToken(stateDir).catch(() => undefined);
  if (tokenText === undefined) {
    tokenText = newToken();
    await writeFileAtomic(join(stateDir, TOKEN_FILE), Buffer.from(`${tokenText}\n`));
  }
  // Derive cookies from the token so they survive restarts and expire when it rotates.
  // Use the local port in the cookie name because browsers share cookies across ports.
  const cookieOf = (side: 'local' | 'remote'): string => createHmac('sha256', tokenText).update(`dashboard-cookie:${side}`).digest('hex');
  const cookies = {
    local: { name: '', value: cookieOf('local'), attributes: 'HttpOnly; SameSite=Strict; Path=/' },
    remote: { name: '__Host-sf_dashboard', value: cookieOf('remote'), attributes: 'HttpOnly; Secure; SameSite=Strict; Path=/' },
  };

  const streams = new Set<Stream>();
  const toolCalls = new ToolCallCounter();
  const changes = new Changes(jobs);
  const history = new TicketHistory(stateDir);
  const stats = new Stats(stateDir, jobs);
  const goals = new Goals(stateDir, jobs);
  // Trust the Tailscale identity header only on the remote listener.
  const { hostHeaderValidation, localhostOriginValidation } = await import('@modelcontextprotocol/node');
  const validateHost = hostHeaderValidation([...LOOPBACK_NAMES]);
  const validateOrigin = localhostOriginValidation();
  // A proxy can rewrite Host to loopback. Accept that only with an allowed Origin.
  // A refused login is logged without its path, which could contain the dashboard token.
  const remoteHosts = new Set(remoteOrigins.map((remote) => new URL(remote).hostname));
  const remoteAllowed = (req: IncomingMessage): boolean => {
    const sentLogin = req.headers['tailscale-user-login'];
    const login = typeof sentLogin === 'string' && sentLogin.trim() !== '' ? sentLogin.trim() : undefined;
    if (login === undefined || !remoteLogins.includes(login.toLowerCase())) {
      console.error(`dashboard: refused a request on the remote port from login ${login === undefined ? 'none' : printableLogin(login)} (not in SF_DASHBOARD_REMOTE_LOGINS)`);
      return false;
    }
    const host = hostnameOf(req.headers.host);
    const sent = req.headers.origin;
    if (sent === undefined) {
      return (req.method === 'GET' || req.method === 'HEAD') && host !== undefined && remoteHosts.has(host);
    }
    return remoteOrigins.includes(sent) && host !== undefined && (remoteHosts.has(host) || LOOPBACK_NAMES.has(host));
  };
  const send = (stream: Stream, event: string, data: unknown): void => {
    if (!stream.abort.signal.aborted) {
      stream.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };
  const empty = (res: ServerResponse, status: number, headers: Record<string, string> = {}): void => {
    res.writeHead(status, headers).end();
  };
  const sendBody: SendBody = (res, status, headers, body) => sendDashboardBody(res, status, headers, body, compress);
  const sendJson: SendJson = (res, status, value, headers) => sendDashboardJson(res, status, value, headers, compress);
  async function refuseRead(res: ServerResponse, error: unknown): Promise<void> {
    if (!(error instanceof FactoryError)) {
      throw error;
    }
    const status = statusOf(error.code);
    if (status === 404) {
      empty(res, 404);
    } else {
      await sendJson(res, status, { ok: false, error: { code: error.code, message: error.message } });
    }
  }

  const jobsOf = async (remote: boolean) => ({ ...(await feed.jobsNow()), remote });

  const ctx: DashboardContext = {
    stateDir, gateOn, remoteOrigins, onWorkspacesChanged, jobs, actions, setup, checks, autoChecks, queue, digests, health, planner, issues, worklog, prototypes, workflowEditor, preview, cookies, files, streams,
    toolCalls, changes, history, stats, goals, send, empty, sendBody, sendJson, refuseRead, jobsOf, origin: '',
  };
  const feed = changeFeed(ctx);
  const reads = readHandlers(ctx);
  const posts = postHandlers(ctx, feed);

  const handle = (req: IncomingMessage, res: ServerResponse, remote: boolean): void => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      res.setHeader(name, value);
    }
    if (remote ? !remoteAllowed(req) : !validateHost(req, res) || !validateOrigin(req, res)) {
      if (remote) {
        empty(res, 403);
      }
      return;
    }
    const target = URL.parse(req.url ?? '/', 'http://localhost');
    if (target === null) {
      empty(res, 404);
      return;
    }
    const segments = target.pathname.split('/').slice(1);
    const [first, given, ...rest] = segments;
    const cookie = remote ? cookies.remote : cookies.local;
    let path: string[];
    // The slash must follow the token segment, as in /d/<token>/api/jobs.
    // Only GET or HEAD at /d/<token>/ issues the cookie.
    if (first === 'd' && given !== undefined && rest.length > 0 && sameSecret(given, tokenText)) {
      path = rest;
      if (path.length === 1 && path[0] === '' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.setHeader('set-cookie', `${cookie.name}=${cookie.value}; ${cookie.attributes}`);
      }
    } else if (hasCookie(req.headers.cookie, cookie.name, cookie.value)) {
      path = segments;
    } else {
      empty(res, 404);
      return;
    }
    const failed = (error: unknown): void => {
      console.error(error);
      if (res.destroyed) {
        return;
      }
      if (!res.headersSent) {
        empty(res, 500);
      } else {
        res.end();
      }
    };
    const what = targetOf(path);
    if (what.kind === 'workflow-overlay' || what.kind === 'workflow-file') {
      if (workflowEditor === undefined || (req.url ?? '').includes('?')) {
        empty(res, 404);
        return;
      }
      const methods = what.kind === 'workflow-file' || what.way !== 'save' ? ['POST'] : ['GET', 'POST'];
      if (!methods.includes(req.method ?? '')) {
        empty(res, 405, { allow: methods.join(', ') });
        return;
      }
      if (what.kind === 'workflow-file') {
        posts.handlePost(req, res, workflowFilePost(workflowEditor, what.name ?? '', what.way), remote).catch(failed);
        return;
      }
      (req.method === 'GET' ? reads.route(req, res, path, target.searchParams, remote) : posts.handlePost(req, res, workflowOverlayPost(workflowEditor, what.name ?? '', what.way), remote)).catch(failed);
      return;
    }
    if (what.kind === 'action' || what.kind === 'workspace-remove' || what.kind === 'ticket-action' || what.kind === 'ticket-owner' || what.kind === 'ticket-chat' || what.kind === 'workspace-edit' || what.kind === 'digest-settings' || what.kind === 'digest-run' || what.kind === 'coordinator-request' || what.kind === 'watcher-answer' || what.kind === 'ticket-import' || what.kind === 'worklog') {
      if (req.method !== 'POST') {
        empty(res, 405, { allow: 'POST' });
        return;
      }
      let post: Post | undefined;
      if (what.kind === 'action') {
        const key = jobKey(what.workspace, what.ticket);
        post = key === undefined ? undefined : posts.routePost(what.name, what.route, key);
      } else {
        post = posts.setupPost(what);
      }
      if (post === undefined) {
        empty(res, 404);
        return;
      }
      posts.handlePost(req, res, post, remote).catch(failed);
      return;
    }
    if (what.kind === 'ticket-check') {
      const key = jobKey(what.workspace, what.ticket);
      if (req.method !== 'GET' && req.method !== 'POST') {
        empty(res, 405, { allow: 'GET, POST' });
        return;
      }
      const post = key === undefined || req.method === 'GET' ? undefined : posts.checkPost(key);
      if (key === undefined || (req.method === 'POST' && post === undefined)) {
        empty(res, 404);
        return;
      }
      (post !== undefined ? posts.handlePost(req, res, post, remote) : reads.checkView(res, key)).catch(failed);
      return;
    }
    if (what.kind === 'ticket-task') {
      const key = jobKey(what.workspace, what.ticket);
      if (req.method !== 'GET' && req.method !== 'POST') {
        empty(res, 405, { allow: 'GET, POST' });
        return;
      }
      if (req.method === 'POST') {
        if (key === undefined) {
          empty(res, 404);
          return;
        }
        posts.handlePost(req, res, posts.taskPost(key), remote).catch(failed);
        return;
      }
      reads.route(req, res, path, target.searchParams, remote).catch(failed);
      return;
    }
    if (what.kind === 'ticket-planner') {
      const readable = what.action === 'start';
      if (req.method !== 'POST' && (!readable || req.method !== 'GET')) {
        empty(res, 405, { allow: readable ? 'GET, POST' : 'POST' });
        return;
      }
      if (req.method === 'GET') {
        reads.route(req, res, path, target.searchParams, remote).catch(failed);
        return;
      }
      const key = jobKey(what.workspace, what.ticket);
      const post = key === undefined ? undefined : posts.plannerPost(key, what.action);
      if (post === undefined) {
        empty(res, 404);
        return;
      }
      posts.handlePost(req, res, post, remote).catch(failed);
      return;
    }
    if (what.kind === 'ticket-attachment-add' || what.kind === 'ticket-attachment-remove') {
      if (req.method !== 'POST') {
        empty(res, 405, { allow: 'POST' });
        return;
      }
      const key = jobKey(what.workspace, what.ticket);
      const query = target.searchParams;
      let post: Post | undefined;
      if (key !== undefined && what.kind === 'ticket-attachment-add' && [...query.keys()].every((name) => name === 'name') && query.getAll('name').length <= 1) {
        post = posts.attachmentAddPost(key, query.get('name') ?? undefined);
      } else if (key !== undefined && what.kind === 'ticket-attachment-remove' && what.name !== undefined && [...query.keys()].length === 0) {
        post = posts.attachmentRemovePost(key, what.name);
      }
      if (post === undefined) {
        empty(res, 404);
        return;
      }
      posts.handlePost(req, res, post, remote).catch(failed);
      return;
    }
    if (what.kind === 'queue') {
      if (req.method !== 'POST') {
        empty(res, 405, { allow: 'POST' });
        return;
      }
      const post = posts.routePost(what.name, what.route);
      if (post === undefined) {
        empty(res, 404);
        return;
      }
      posts.handlePost(req, res, post, remote).catch(failed);
      return;
    }
    if (what.kind === 'both' && req.method === 'POST') {
      posts.handlePost(req, res, posts.setupPost(what)!, remote).catch(failed);
      return;
    }
    // Reject malformed overlay and workflow file paths before the generic method check.
    if (path[0] === 'api' && path[1] === 'workspaces' && (path[3] === 'workflow-overlay' || path[3] === 'workflow-file')) {
      empty(res, 404);
      return;
    }
    // Retired actions return 404 before the generic method check.
    if (path[0] === 'api' && path[1] === 'jobs' && path.length === 5 && RETIRED_JOB_ACTIONS.includes(path[4] ?? '')) {
      empty(res, 404);
      return;
    }
    if (req.method !== 'GET') {
      empty(res, 405, { allow: what.kind === 'both' ? 'GET, POST' : 'GET' });
      return;
    }
    const read = matchPath('api/stream', path) !== undefined ? feed.openStream(req, res, target.searchParams, remote) : reads.route(req, res, path, target.searchParams, remote);
    read.catch(failed);
  };

  // Cut open connections so event streams cannot hold shutdown open.
  const closeServer = (server: Server): Promise<void> => new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
  const httpServer = createServer((req, res) => handle(req, res, false));
  const address = await listen(httpServer, port, 'SF_DASHBOARD_PORT');
  cookies.local.name = `sf_dashboard_${address.port}`;
  const remoteServer = remoteOn ? createServer((req, res) => handle(req, res, true)) : undefined;
  let remoteAddress: AddressInfo | undefined;
  if (remoteServer !== undefined) {
    try {
      remoteAddress = await listen(remoteServer, remotePort, 'SF_DASHBOARD_REMOTE_PORT');
    } catch (error) {
      await closeServer(httpServer);
      throw error;
    }
  }
  ctx.origin = `http://${LOOPBACK_HOST}:${address.port}`;

  return {
    url: dashboardUrl(address.port, tokenText),
    remoteUrls: remoteDashboardUrls(remoteOrigins, tokenText),
    remotePort: remoteAddress?.port,
    onStateChange(job) {
      const key: TicketKey = [job.workspace, job.ticket];
      feed.changed({ jobs: true, job: key, workspaces: true, tickets: [key] });
    },
    refreshSetup(ticket) {
      feed.changed({ workspaces: true, tickets: 'all', ...(ticket === undefined ? {} : { job: ticket }) });
    },
    refreshJob(workspace, ticket) {
      feed.jobChanged([workspace, ticket]).catch((error: unknown) => console.error(error));
    },
    refreshJobs() {
      feed.changed({ jobs: true });
    },
    healthChanged() {
      if (health === undefined) {
        return;
      }
      const list = health.list();
      for (const stream of streams) {
        send(stream, 'health', list);
      }
    },
    coordinatorChanged() {
      feed.changed({ coordinator: true });
    },
    async close() {
      for (const stream of streams) {
        stream.abort.abort();
        stream.res.end();
      }
      // Clear the streams so queued updates skip the closed pages.
      streams.clear();
      await Promise.all([httpServer, ...(remoteServer !== undefined ? [remoteServer] : [])].map(closeServer));
    },
  };
}
