// The dashboard's shared context and helpers for requests, responses and change events.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Changes } from './changes.js';
import type { DashboardActions, DashboardAutoChecks, DashboardChecks, DashboardDigests, DashboardHealth, DashboardIssues, DashboardPlanner, DashboardPreview, DashboardQueue, DashboardSetup, DashboardWorklog } from './dashboard.js';
import type { jobsPayload, ToolCallCounter } from './dashboard-payloads.js';
import type { WorkflowEditor } from './dashboard-workflow-editor.js';
import type { DashboardAsset, SendBody, SendJson } from './dashboard-response.js';
import { type JobKey, type JobRoute, postRoute, type QueueRoute } from './dashboard-routes.js';
import { sameSecret } from './http.js';
import type { JobStore } from './jobs.js';
import type { PlannerSession } from './planner-session.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import type { Goals } from './goals.js';
import type { Stats } from './stats.js';
import { TICKET_PATTERN } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

export interface DashboardCookie {
  name: string;
  value: string;
  attributes: string;
}

export interface DashboardContext {
  readonly stateDir: string;
  readonly gateOn: boolean;
  readonly remoteOrigins: readonly string[];
  readonly onWorkspacesChanged: (() => void) | undefined;
  readonly jobs: JobStore;
  readonly actions: DashboardActions;
  readonly setup: DashboardSetup;
  readonly checks: DashboardChecks | undefined;
  readonly autoChecks: DashboardAutoChecks | undefined;
  readonly queue: DashboardQueue | undefined;
  readonly digests: DashboardDigests | undefined;
  readonly health: DashboardHealth | undefined;
  readonly planner: DashboardPlanner | undefined;
  readonly issues: DashboardIssues | undefined;
  readonly worklog: DashboardWorklog | undefined;
  readonly prototypes: string | undefined;
  readonly workflowEditor: WorkflowEditor | undefined;
  readonly preview: DashboardPreview | undefined;
  // The local cookie name is set after the listener has its port.
  readonly cookies: { local: DashboardCookie; remote: DashboardCookie };
  readonly files: ReadonlyMap<string, { asset: DashboardAsset; type: string }>;
  readonly streams: Set<Stream>;
  readonly toolCalls: ToolCallCounter;
  readonly changes: Changes;
  readonly history: TicketHistory;
  readonly stats: Stats;
  readonly goals: Goals;
  readonly send: (stream: Stream, event: string, data: unknown) => void;
  readonly empty: (res: ServerResponse, status: number, headers?: Record<string, string>) => void;
  // Both are bound to this dashboard's compressor. Await them so a failure reaches the request's handler.
  readonly sendBody: SendBody;
  readonly sendJson: SendJson;
  readonly refuseRead: (res: ServerResponse, error: unknown) => Promise<void>;
  readonly jobsOf: (remote: boolean) => Promise<Awaited<ReturnType<typeof jobsPayload>> & { remote: boolean }>;
  // Read at request time because the port is assigned after the context is built.
  origin: string;
}

export interface ChangeFeed {
  openStream(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, remote: boolean): Promise<void>;
  changed(change: Change): void;
  jobChanged(key: TicketKey): Promise<void>;
}

// Compare cookie values with sameSecret and scan the whole header so an early return
// cannot reveal the position of a match.
export function hasCookie(header: string | undefined, name: string, value: string): boolean {
  let found = false;
  for (const part of (header ?? '').split(';')) {
    const equals = part.indexOf('=');
    if (equals > 0 && part.slice(0, equals).trim() === name && sameSecret(part.slice(equals + 1).trim(), value)) {
      found = true;
    }
  }
  return found;
}

export function iterationParam(value: string | null | undefined): number | undefined {
  return typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) ? Number(value) : undefined;
}

export function jobKey(workspace: string | undefined, ticket: string | undefined): [string, string] | undefined {
  if (workspace === undefined || ticket === undefined || !WORKSPACE_NAME_PATTERN.test(workspace) || !TICKET_PATTERN.test(ticket)) {
    return undefined;
  }
  return [workspace, ticket];
}

// Keep the planner session ID off the page. The hook checks it so an old session cannot
// overwrite a new session's link.
// result_of is the iteration discussed, or null when the session was not started on a job result.
export function plannerSessionView(session: PlannerSession | undefined): { name: string; started_at: string; link: string | null; result_of: number | null } | null {
  return session === undefined ? null : { name: session.name, started_at: session.started_at, link: session.link ?? null, result_of: session.result_of ?? null };
}

// Classify paths so the dashboard can enforce the allowed HTTP methods.
export type Target =
  | { kind: 'action'; name: string; route: JobRoute; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'workspace-remove'; name: string | undefined }
  | { kind: 'workspace-edit'; name: string | undefined }
  // The overlay accepts GET and POST. Draft validation and the change of the default are POST only.
  | { kind: 'workflow-overlay'; name: string | undefined; way: WorkflowOverlayWay }
  // Check, Save, Delete and its Undo for one of the workspace's own workflows are POST only.
  | { kind: 'workflow-file'; name: string | undefined; way: WorkflowFileWay }
  | { kind: 'digest-settings' }
  | { kind: 'digest-run' }
  | { kind: 'ticket-action'; action: 'archive' | 'restore' | 'delete' | 'start' | 'plan-approve'; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'ticket-owner'; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'ticket-chat'; workspace: string | undefined; ticket: string | undefined }
  // GET reads the last check. POST starts one.
  | { kind: 'ticket-check'; workspace: string | undefined; ticket: string | undefined }
  // GET reads the Task file. POST saves it.
  | { kind: 'ticket-task'; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'ticket-attachment-add'; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'ticket-attachment-remove'; workspace: string | undefined; ticket: string | undefined; name: string | undefined }
  // GET lists. POST adds.
  | { kind: 'both'; route: 'workspace-add' | 'ticket-new' }
  | { kind: 'queue'; name: string; route: QueueRoute }
  // Only the base planner route accepts GET.
  | { kind: 'ticket-planner'; workspace: string | undefined; ticket: string | undefined; action: 'start' | 'stop' | 'discuss' }
  | { kind: 'ticket-import'; workspace: string | undefined; ticket: string | undefined }
  | { kind: 'coordinator-request' }
  | { kind: 'watcher-answer' }
  // The worklog service validates the date from the path.
  | { kind: 'worklog'; action: WorklogAction; date: string }
  | { kind: 'read' };

export type WorkflowOverlayWay = 'save' | 'validate' | 'default';
export type WorkflowFileWay = 'save' | 'validate' | 'delete' | 'restore';
export type WorklogAction = 'settings' | 'run' | 'rows' | 'approve' | 'dismiss';

export function targetOf(path: string[]): Target {
  const [api, kind, a, b, c] = path;
  if (api !== 'api') {
    return { kind: 'read' };
  }
  const action = kind === 'jobs' && path.length === 5 && c !== undefined ? postRoute(c, 'job') : undefined;
  if (action !== undefined && c !== undefined) {
    return { kind: 'action', name: c, route: action, workspace: a, ticket: b };
  }
  if (kind === 'workspaces' && path.length === 2) {
    return { kind: 'both', route: 'workspace-add' };
  }
  if (kind === 'workspaces' && path.length === 4 && b === 'remove' && c === undefined) {
    return { kind: 'workspace-remove', name: a };
  }
  if (kind === 'workspaces' && path.length === 4 && b === 'edit') {
    return { kind: 'workspace-edit', name: a };
  }
  const way = path.length === 4 ? 'save' : path.length === 5 && (c === 'validate' || c === 'default') ? c : undefined;
  if (kind === 'workspaces' && b === 'workflow-overlay' && way !== undefined) {
    return { kind: 'workflow-overlay', name: a, way };
  }
  const fileWay = path.length === 4 ? 'save' : path.length === 5 && (c === 'validate' || c === 'delete' || c === 'restore') ? c : undefined;
  if (kind === 'workspaces' && b === 'workflow-file' && fileWay !== undefined) {
    return { kind: 'workflow-file', name: a, way: fileWay };
  }
  if (kind === 'digest-settings' && path.length === 2) {
    return { kind: 'digest-settings' };
  }
  if (kind === 'digests' && path.length === 3 && a === 'run') {
    return { kind: 'digest-run' };
  }
  if (kind === 'tickets' && path.length === 2) {
    return { kind: 'both', route: 'ticket-new' };
  }
  if (kind === 'tickets' && path.length === 5 && (c === 'archive' || c === 'restore' || c === 'delete' || c === 'start' || c === 'plan-approve')) {
    return { kind: 'ticket-action', action: c, workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'owner') {
    return { kind: 'ticket-owner', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'chat') {
    return { kind: 'ticket-chat', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'import') {
    return { kind: 'ticket-import', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'check') {
    return { kind: 'ticket-check', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'task') {
    return { kind: 'ticket-task', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && c === 'planner' && path.length === 5) {
    return { kind: 'ticket-planner', workspace: a, ticket: b, action: 'start' };
  }
  if (kind === 'tickets' && c === 'planner' && path.length === 6 && (path[5] === 'stop' || path[5] === 'discuss')) {
    return { kind: 'ticket-planner', workspace: a, ticket: b, action: path[5] };
  }
  if (kind === 'tickets' && path.length === 5 && c === 'attachments') {
    return { kind: 'ticket-attachment-add', workspace: a, ticket: b };
  }
  if (kind === 'tickets' && path.length === 7 && c === 'attachments' && path[6] === 'remove') {
    return { kind: 'ticket-attachment-remove', workspace: a, ticket: b, name: path[5] };
  }
  if (kind === 'worklog' && path.length === 3 && (a === 'settings' || a === 'run')) {
    return { kind: 'worklog', action: a, date: '' };
  }
  if (kind === 'worklog' && path.length === 4 && a !== undefined && (b === 'rows' || b === 'approve' || b === 'dismiss')) {
    return { kind: 'worklog', action: b, date: a };
  }
  if (kind === 'coordinator' && path.length === 3 && a === 'request') {
    return { kind: 'coordinator-request' };
  }
  if (kind === 'watcher' && path.length === 3 && a === 'answers') {
    return { kind: 'watcher-answer' };
  }
  const change = kind === 'queue' && path.length === 3 ? postRoute(`queue-${a}`, 'queue') : undefined;
  if (change !== undefined) {
    return { kind: 'queue', name: `queue-${a}`, route: change };
  }
  return { kind: 'read' };
}

export function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) {
    return false;
  }
  const [type, ...params] = header.split(';').map((part) => part.trim().toLowerCase());
  return type === 'application/json' && params.every((param) => param === '' || /^charset="?utf-?8"?$/.test(param));
}

export function isOctetStream(header: string | undefined): boolean {
  return header !== undefined && header.trim().toLowerCase() === 'application/octet-stream';
}

// An interrupted body gets no response. Check Content-Length before reading the stream.
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer | 'too_large' | 'interrupted'> {
  return new Promise((resolve) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
      resolve('too_large');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (value: Buffer | 'too_large' | 'interrupted'): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        settle('too_large');
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => settle(Buffer.concat(chunks)));
    req.once('error', () => settle('interrupted'));
    req.once('close', () => settle('interrupted'));
  });
}

export type TicketKey = JobKey;

export interface Change {
  jobs?: true;
  workspaces?: true;
  tickets?: 'all' | TicketKey[];
  job?: TicketKey;
}

// Key by workspace and ticket to send each change once per flush.
export interface Marked {
  jobs: boolean;
  workspaces: boolean;
  tickets: 'all' | Map<string, TicketKey> | undefined;
  job: Map<string, TicketKey>;
}

const keyText = ([workspace, ticket]: TicketKey): string => `${workspace}/${ticket}`;

export function mergeChange(marked: Marked | undefined, change: Change): Marked {
  const into: Marked = marked ?? { jobs: false, workspaces: false, tickets: undefined, job: new Map() };
  into.jobs ||= change.jobs === true;
  into.workspaces ||= change.workspaces === true;
  if (change.tickets === 'all') {
    into.tickets = 'all';
  } else if (change.tickets !== undefined && into.tickets !== 'all') {
    into.tickets ??= new Map();
    for (const key of change.tickets) {
      into.tickets.set(keyText(key), key);
    }
  }
  if (change.job !== undefined) {
    into.job.set(keyText(change.job), change.job);
  }
  return into;
}

// Each * matches one path segment, returned in pattern order.
export function matchPath(pattern: string, path: string[]): string[] | undefined {
  const parts = pattern.split('/');
  if (parts.length !== path.length) {
    return undefined;
  }
  const params: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === '*') {
      params.push(path[index]!);
    } else if (part !== path[index]) {
      return undefined;
    }
  }
  return params;
}

export const noQuery = (query: URLSearchParams): boolean => [...query.keys()].length === 0;

export interface Stream {
  res: ServerResponse;
  job: [string, string] | undefined;
  abort: AbortController;
  remote: boolean;
}

export interface Post {
  route: string;
  // Body description shown in invalid_body.
  shape: string;
  // Allow the action while sf update drains or builds.
  openWhileUpdating?: boolean;
  // Check before reading the body. False gives an empty 404.
  exists?: () => Promise<boolean>;
  // Require this "confirm" value on the remote port.
  confirm?: string;
  // Name the requested value in the error. The default is "the job's ticket".
  confirmWhat?: string;
  call: (data: unknown, remote: boolean) => (() => Promise<unknown>) | undefined;
  invalidBodyMessage?: string;
  // Defaults to MAX_ACTION_BODY_BYTES.
  bodyLimit?: number;
  // Use application/octet-stream and pass a Buffer to call.
  bytes?: boolean;
  refreshSetup?: boolean;
  refreshJobs?: boolean;
  // Refresh the job detail and the jobs list.
  refreshJob?: JobKey;
  // Override statusOf for these refusal codes.
  statuses?: Readonly<Record<string, number>>;
}
