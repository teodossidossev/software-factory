// The dashboard's POST handlers. recordActed logs successful user commands it recognizes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as z from 'zod/v4';
import { recordActed } from './acted.js';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';
import { TICKET_OWNERS } from './conversation.js';
import { requestStatus } from './coordinator.js';
import type { DashboardSetup } from './dashboard.js';
import type { DashboardFeed } from './dashboard-changes.js';
import { type DashboardContext, isJsonContentType, isOctetStream, jobKey, plannerSessionView, type Post, readBody, type Target } from './dashboard-context.js';
import { discussable, ticketEntry } from './dashboard-payloads.js';
import { type JobKey, type JobRoute, openWhileUpdating, type PostRoute, type QueueRoute } from './dashboard-routes.js';
import { FactoryError } from './errors.js';
import { issueDecisionAuthority } from './execution/workflow-confirmation.js';
import { internalError, statusOf } from './http.js';
import { LAST_REVIEW_STATUS } from './last-review-choices.js';
import type { ResultStart } from './planner-session.js';
import { WAITING_STATES } from './planner.js';
import { HANDOFF_MODES, WORKSPACE_COLORS, WORKSPACE_NAME_PATTERN } from './registry.js';
import { SHA256 } from './plan-approval.js';
import { MAX_TASK_BYTES } from './task-file.js';
import { refuseWhileUpdating } from './update.js';
import { PROPOSAL_ID } from './watcher-answers.js';
import { answerProposal } from './watcher-proposals.js';
import { DISMISS_REASONS } from './worklog-store.js';
import { ENGINE_STATUS } from './workspace-engine.js';
import { ID_PATTERN, PLANNING_SOURCES } from './workflow-schema.js';

export const MAX_ACTION_BODY_BYTES = 128 * 1024;
export const MAX_WORKLOG_ROWS_BODY_BYTES = 256 * 1024;
// Allow for JSON escapes around a full Task. If the encoded body is too large, use write_task.
// The Task writer checks the decoded size separately.
export const MAX_TASK_BODY_BYTES = 2 * MAX_TASK_BYTES + 1024;

// The shape strings are used in invalid_body responses.
const BODIES = {
  'workspace-add': {
    shape: `{"name": string, "path": string, "handoff"?: "checkout" | "off", "color"?: ${WORKSPACE_COLORS.map((color) => `"${color}"`).join(' | ')}, "description"?: string, "app"?: string, "digest"?: {"track": boolean, "my_work": boolean}}`,
    schema: z.strictObject({
      name: z.string(), path: z.string(), handoff: z.enum(HANDOFF_MODES).optional(), color: z.enum(WORKSPACE_COLORS).optional(),
      description: z.string().optional(), app: z.string().optional(), digest: z.strictObject({ track: z.boolean(), my_work: z.boolean() }).optional(),
    }),
  },
  // Omitted fields keep their values. "" clears description, app and label.
  // "auto" clears color and false removes auto_land.
  // With auto_land on, handoff is forced to "off". Otherwise "default" clears it.
  'workspace-edit': {
    shape: `{"path"?: string, "description"?: string, "app"?: string, "handoff"?: "default" | "checkout" | "off", "color"?: "auto" | ${WORKSPACE_COLORS.map((color) => `"${color}"`).join(' | ')}, "label"?: string, "digest"?: {"track": boolean, "my_work": boolean}, "auto_land"?: boolean} with at least one key`,
    schema: z.strictObject({
      path: z.string().optional(), description: z.string().optional(), app: z.string().optional(), handoff: z.enum(['default', ...HANDOFF_MODES]).optional(),
      color: z.enum(['auto', ...WORKSPACE_COLORS]).optional(),
      label: z.string().optional(),
      digest: z.strictObject({ track: z.boolean(), my_work: z.boolean() }).optional(),
      auto_land: z.boolean().optional(),
    }).refine((body) => Object.keys(body).length > 0),
  },
  // Omitted keys keep their stored values.
  'digest-settings': {
    shape: '{"times"?: ["HH:MM", ...], "weekdays_only"?: boolean, "language"?: string} with at least one key',
    schema: z.strictObject({ times: z.array(z.string()).optional(), weekdays_only: z.boolean().optional(), language: z.string().optional() })
      .refine((body) => Object.keys(body).length > 0),
  },
  'digest-run': { shape: '{}', schema: z.strictObject({}) },
  'workspace-remove': { shape: '{}', schema: z.strictObject({}) },
  'ticket-archive': { shape: '{}', schema: z.strictObject({}) },
  'ticket-restore': { shape: '{}', schema: z.strictObject({}) },
  'ticket-delete': { shape: '{}', schema: z.strictObject({}) },
  'ticket-start': { shape: '{}', schema: z.strictObject({}) },
  // Use the hash of the saved revision shown and the proposal ID for an approval with points.
  'ticket-plan-approve': {
    shape: '{"sha256": <64 lowercase hexadecimal digits>, "proposal_id"?: <64 lowercase hexadecimal digits>}',
    schema: z.strictObject({ sha256: z.string().regex(SHA256), proposal_id: z.string().regex(SHA256).optional() }),
  },
  'ticket-check': { shape: '{}', schema: z.strictObject({}) },
  // Send the hash of the saved Task first loaded for editing to detect concurrent changes.
  'ticket-task': { shape: '{"content": string, "sha256": string}', schema: z.strictObject({ content: z.string(), sha256: z.string() }) },
  'ticket-attachment-add': { shape: 'the image\'s bytes', schema: z.instanceof(Buffer) },
  'ticket-attachment-remove': { shape: '{}', schema: z.strictObject({}) },
  // The owner defaults to chatgpt. Jira planning fetches the issue again and ignores
  // the submitted title, request and estimate. The created ticket answers the proposal with yes.
  'ticket-new': {
    shape: '{"workspace": string, "ticket": string, "title": string, "request": string, "owner"?: "chatgpt" | "claude_code", "jira_points"?: {"issue": string, "raw": number}, "planning_source"?: "planner" | "jira", "workflow"?: string, "outcome"?: string, "draft"?: true, "proposal"?: <16 lowercase hexadecimal digits>}',
    schema: z.strictObject({
      workspace: z.string(), ticket: z.string(), title: z.string(), request: z.string(), owner: z.enum(TICKET_OWNERS).optional(),
      jira_points: z.strictObject({ issue: z.string(), raw: z.number().positive().finite() }).optional(), planning_source: z.enum(PLANNING_SOURCES).optional(),
      workflow: z.string().regex(ID_PATTERN).optional(), outcome: z.string().optional(), draft: z.literal(true).optional(),
      proposal: z.string().regex(PROPOSAL_ID).optional(),
    }).refine((body) => body.workflow !== undefined || body.outcome === undefined)
      .refine((body) => body.outcome !== undefined || body.draft === undefined)
      .refine((body) => body.outcome === undefined || (body.owner === undefined && body.jira_points === undefined && body.planning_source === undefined)),
  },
  'ticket-owner': { shape: '{"owner": "chatgpt" | "claude_code"}', schema: z.strictObject({ owner: z.enum(TICKET_OWNERS) }) },
  // Null removes the planning chat link.
  'ticket-chat': { shape: '{"url": string | null}', schema: z.strictObject({ url: z.string().nullable() }) },
  'ticket-planner': { shape: '{}', schema: z.strictObject({}) },
  'ticket-planner-stop': { shape: '{}', schema: z.strictObject({}) },
  'ticket-planner-discuss': { shape: '{}', schema: z.strictObject({}) },
  // Pass the displayed Task hash when refreshing a Jira plan.
  'ticket-import': {
    shape: '{} | {"refresh": true, "sha256": <64 lowercase hexadecimal digits>}',
    schema: z.union([z.strictObject({}), z.strictObject({ refresh: z.literal(true), sha256: z.string().regex(SHA256) })]),
  },
  'coordinator-request': { shape: '{}', schema: z.strictObject({}) },
  'watcher-answer': {
    shape: '{"proposal": <16 lowercase hexadecimal digits>, "answer": "yes" | "no"}',
    schema: z.strictObject({ proposal: z.string().regex(PROPOSAL_ID), answer: z.enum(['yes', 'no']) }),
  },
  'worklog-settings': {
    shape: '{"on"?: boolean, "command"?: string, "day_minutes"?: number, "site"?: string, "hook"?: string, "jira_account_id"?: string} with at least one key',
    schema: z.strictObject({
      on: z.boolean().optional(), command: z.string().optional(), day_minutes: z.number().optional(), site: z.string().optional(), hook: z.string().optional(),
      jira_account_id: z.string().optional(),
    }).refine((body) => Object.keys(body).length > 0) },
  'worklog-run': {
    shape: '{"date"?: "YYYY-MM-DD"} | {"dates": ["YYYY-MM-DD", ...]} with at least one day and none twice',
    schema: z.union([z.strictObject({ date: z.string().optional() }), z.strictObject({ dates: z.array(z.string()).min(1).refine((dates) => new Set(dates).size === dates.length) })]),
  },
  // Let the worklog service validate row values so it can name the row and field.
  'worklog-rows': {
    shape: '{"rows": [{"id"?: string, "issue": string, "minutes": number, "comment": string, "kind": "task" | "meeting", "deleted"?: boolean, "from_left_out"?: number}, ...]}',
    schema: z.strictObject({ rows: z.array(z.strictObject(Object.fromEntries(['id', 'issue', 'minutes', 'comment', 'kind', 'deleted', 'from_left_out'].map((key) => [key, z.unknown().optional()])))) }),
  },
  'worklog-approve': { shape: '{"confirm"?: string}', schema: z.strictObject({ confirm: z.string().optional() }) },
  // With failed, the day is dismissed only while it is failed.
  'worklog-dismiss': { shape: `{"reason": ${DISMISS_REASONS.map((reason) => `"${reason}"`).join(' | ')}, "failed"?: true}`, schema: z.strictObject({ reason: z.enum(DISMISS_REASONS), failed: z.literal(true).optional() }) },
};
type SetupRoute = keyof typeof BODIES;
const setupBody = (route: SetupRoute): { route: SetupRoute; shape: string } => ({ route, shape: BODIES[route].shape });

export function postHandlers(ctx: DashboardContext, feed: Pick<DashboardFeed, 'changed' | 'jobChanged'>) {
  const { stateDir, remoteOrigins, onWorkspacesChanged, jobs, actions, setup, checks, queue, digests, planner, issues, worklog, empty, sendJson } = ctx;
  // This authority is for batch decisions only. Individual resolutions require other authority.
  const batchAuthority = issueDecisionAuthority('dashboard_batch');
  const workspacesChanged = <T>(result: T): T => {
    try {
      onWorkspacesChanged?.();
    } catch (error) {
      console.error(error);
    }
    return result;
  };

  // The POST waits for check setup. The onSettled hook reports completion separately.
  function checkPost(key: [string, string]): Post | undefined {
    if (checks === undefined) {
      return undefined;
    }
    const run = (): Promise<unknown> => checks.start(...key);
    return { ...setupBody('ticket-check'), call: (data) => (BODIES['ticket-check'].schema.safeParse(data).success ? run : undefined), refreshSetup: true };
  }

  // Let decide handle a missing job so a retired selector can return decision_batch_stale.
  function routePost(name: string, route: JobRoute, key: JobKey): Post;
  function routePost(name: string, route: QueueRoute): Post | undefined;
  function routePost(name: string, route: PostRoute, key?: JobKey): Post | undefined {
    let run: (body: unknown) => Promise<unknown>;
    const decide = name === 'decide';
    if (route.kind === 'job') {
      if (key === undefined) {
        return undefined;
      }
      const [workspace, ticket] = key;
      const call = (body: unknown): Promise<unknown> => route.call(actions, queue, key, body, decide ? batchAuthority : undefined);
      // Skip the acted event when archiving so it cannot land in the next run's log.
      run = name === 'merged-archive' ? call
        : (body) => recordActed(jobs, { workspace, ticket, command: route.command ?? name, by: 'user' }, () => call(body));
    } else {
      const runQueue = queue;
      if (runQueue === undefined) {
        return undefined;
      }
      run = (body) => route.call(actions, runQueue, undefined, body);
    }
    const { body, shape, bodyLimit, refresh } = route;
    return {
      route: name, shape, openWhileUpdating: openWhileUpdating(route), bodyLimit,
      exists: key === undefined || decide ? undefined : async () => (await jobs.read(...key)) !== undefined,
      confirm: route.confirm === true ? key?.[1] : undefined,
      refreshJob: refresh === 'job' ? key : undefined, refreshJobs: refresh === 'jobs', refreshSetup: refresh === 'setup',
      // Send and Dismiss use 409 for review_changed so the page can ask for a reload.
      statuses: LAST_REVIEW_STATUS,
      call: (data) => {
        const parsed = body.safeParse(data);
        return parsed.success ? () => run(parsed.data) : undefined;
      },
    };
  }

  // Hold the queue's ticket lock so a save cannot slip between its final plan check and start.
  function taskPost([workspace, ticket]: [string, string]): Post {
    return {
      ...setupBody('ticket-task'),
      bodyLimit: MAX_TASK_BODY_BYTES,
      call: (data) => {
        const parsed = BODIES['ticket-task'].schema.safeParse(data);
        if (!parsed.success) {
          return undefined;
        }
        const save = (): ReturnType<DashboardSetup['saveTask']> => setup.saveTask(workspace, ticket, parsed.data.content, parsed.data.sha256);
        return () => (queue === undefined ? save() : queue.withTicket(workspace, ticket, save));
      },
      refreshSetup: true,
    };
  }

  // Without a name, the attachment store assigns the next number.
  function attachmentAddPost([workspace, ticket]: [string, string], name: string | undefined): Post {
    return {
      ...setupBody('ticket-attachment-add'),
      bytes: true,
      bodyLimit: MAX_ATTACHMENT_BYTES,
      call: (data) => (data instanceof Buffer ? () => setup.addAttachment(workspace, ticket, data, name) : undefined),
      refreshSetup: true,
    };
  }

  function attachmentRemovePost([workspace, ticket]: [string, string], name: string): Post {
    return {
      ...setupBody('ticket-attachment-remove'),
      call: (data) => (BODIES['ticket-attachment-remove'].schema.safeParse(data).success ? () => setup.removeAttachment(workspace, ticket, name) : undefined),
      refreshSetup: true,
    };
  }

  // Read the job again for Discuss because it can change after the existence check.
  function plannerPost([workspace, ticket]: [string, string], action: 'start' | 'stop' | 'discuss'): Post | undefined {
    if (planner === undefined) {
      return undefined;
    }
    const route = action === 'start' ? 'ticket-planner' : `ticket-planner-${action}` as const;
    const start = async (result?: ResultStart) => {
      const { started, session } = await planner.start(workspace, ticket, result);
      return { started, session: plannerSessionView(session) };
    };
    const runs = {
      start: () => start(),
      stop: async () => ({ stopped: plannerSessionView(await planner.stop(workspace, ticket)) }),
      discuss: async () => {
        const job = await jobs.read(workspace, ticket);
        if (job === undefined) {
          throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
        }
        if (!(await discussable(jobs, job))) {
          if (job.state === 'pushed') {
            throw new FactoryError('job_merged', `${workspace}/${ticket} is merged; Discuss the result needs a job that waits for the user or for its merge.`);
          }
          const states = `${WAITING_STATES.slice(0, -1).join(', ')} or ${WAITING_STATES.at(-1)}`;
          throw new FactoryError('invalid_state', `The job is ${job.state}; Discuss the result needs a job that waits for the user (${states}) or a pushed job that waits for its merge.`);
        }
        return start({ iteration: job.iteration });
      },
    };
    const exists = {
      start: async () => (await setup.tickets()).some((entry) => entry.workspace === workspace && entry.ticket === ticket),
      stop: undefined,
      discuss: async () => (await jobs.read(workspace, ticket)) !== undefined,
    };
    const run = runs[action];
    return {
      ...setupBody(route),
      exists: exists[action],
      call: (data) => (BODIES[route].schema.safeParse(data).success ? run : undefined),
      refreshSetup: true,
      statuses: { job_merged: 409 },
    };
  }

  // A request from the remote port needs no confirmation because it only sets a timestamp.
  function coordinatorRequestPost(): Post {
    const run = async (): Promise<{ requested_at: string; opened: boolean }> => {
      const result = await requestStatus(stateDir);
      if (result.opened) {
        feed.changed({ coordinator: true });
      }
      return result;
    };
    return { ...setupBody('coordinator-request'), call: (data) => (BODIES['coordinator-request'].schema.safeParse(data).success ? run : undefined) };
  }

  function watcherAnswerPost(): Post {
    return {
      ...setupBody('watcher-answer'),
      statuses: { proposal_gone: 409, proposals_unreadable: 409 },
      call: (data) => {
        const parsed = BODIES['watcher-answer'].schema.safeParse(data);
        return parsed.success ? () => answerProposal(stateDir, parsed.data.proposal, parsed.data.answer) : undefined;
      },
    };
  }

  // The ticket stands also when the answer to its proposal cannot be saved. The result then says why.
  async function createTicket({ proposal, ...input }: z.output<typeof BODIES['ticket-new']['schema']>): Promise<unknown> {
    const created = await setup.createTicket(input);
    if (proposal === undefined) {
      return created;
    }
    try {
      await answerProposal(stateDir, proposal, 'yes', { workspace: created.workspace, ticket: created.ticket });
      return created;
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return { ...created, proposal_error: error instanceof FactoryError ? error.message : internalError().message };
    }
  }

  // The worklog service rejects command and hook changes from the remote port.
  function worklogPost({ action, date }: Extract<Target, { kind: 'worklog' }>): Post | undefined {
    const log = worklog;
    if (log === undefined) {
      return undefined;
    }
    const checked = <T>(schema: z.ZodType<T>, then: (body: T) => Promise<unknown>) => (data: unknown): (() => Promise<unknown>) | undefined =>
      ((parsed) => (parsed.success ? () => then(parsed.data) : undefined))(schema.safeParse(data));
    const calls = {
      settings: (data: unknown, remote: boolean) => checked(BODIES['worklog-settings'].schema, (body) => log.saveSettings(body, remote))(data),
      run: checked(BODIES['worklog-run'].schema, (body) => log.start('dates' in body ? body.dates : body.date)),
      rows: checked(BODIES['worklog-rows'].schema, (body) => log.rows(date, body.rows)),
      approve: checked(BODIES['worklog-approve'].schema, () => log.approve(date)),
      dismiss: checked(BODIES['worklog-dismiss'].schema, (body) => log.dismiss(date, body.reason, body.failed)),
    };
    return {
      ...setupBody(`worklog-${action}`), refreshSetup: true, call: calls[action],
      ...(action === 'approve' ? { confirm: date, confirmWhat: 'the day\'s date' } : action === 'rows' ? { bodyLimit: MAX_WORKLOG_ROWS_BODY_BYTES } : {}),
    };
  }

  function setupPost(target: Exclude<Target, { kind: 'read' | 'action' | 'ticket-check' | 'ticket-task' | 'queue' | 'ticket-attachment-add' | 'ticket-attachment-remove' | 'ticket-planner' | 'workflow-overlay' | 'workflow-file' }>): Post | undefined {
    if (target.kind === 'worklog') {
      return worklogPost(target);
    }
    if (target.kind === 'coordinator-request') {
      return coordinatorRequestPost();
    }
    if (target.kind === 'watcher-answer') {
      return watcherAnswerPost();
    }
    if (target.kind === 'workspace-edit') {
      const name = target.name;
      if (name === undefined || !WORKSPACE_NAME_PATTERN.test(name)) {
        return undefined;
      }
      // Enabling auto_land requires the local listener and handoff: "off" in the edit.
      return {
        ...setupBody('workspace-edit'),
        call: (data, remote) => {
          const parsed = BODIES['workspace-edit'].schema.safeParse(data);
          if (!parsed.success) {
            return undefined;
          }
          if (remote && parsed.data.auto_land === true) {
            return () => Promise.reject(new FactoryError('auto_land_local_only', 'Landing on its own can only be switched on from this machine\'s dashboard, not from another device.'));
          }
          return () => setup.editWorkspace(name, parsed.data).then(workspacesChanged);
        },
        statuses: { auto_land_local_only: 403 },
        refreshSetup: true,
      };
    }
    if (target.kind === 'digest-settings') {
      return {
        ...setupBody('digest-settings'),
        call: (data) => {
          const parsed = BODIES['digest-settings'].schema.safeParse(data);
          return parsed.success ? () => setup.saveDigestSettings(parsed.data) : undefined;
        },
        refreshSetup: true,
      };
    }
    if (target.kind === 'digest-run') {
      const run = digests;
      if (run === undefined) {
        return undefined;
      }
      return { ...setupBody('digest-run'), call: (data) => (BODIES['digest-run'].schema.safeParse(data).success ? async () => run.start('manual') : undefined) };
    }
    if (target.kind === 'ticket-action') {
      const key = jobKey(target.workspace, target.ticket);
      if (key === undefined) {
        return undefined;
      }
      const [workspace, ticket] = key;
      if (target.action === 'start') {
        const run = (): Promise<unknown> => recordActed(jobs, { workspace, ticket, command: 'start', by: 'user' }, () => actions.start(workspace, ticket));
        return { ...setupBody('ticket-start'), call: (data) => (BODIES['ticket-start'].schema.safeParse(data).success ? run : undefined), refreshJobs: true, statuses: ENGINE_STATUS };
      }
      if (target.action === 'plan-approve') {
        // Use the same queue lock as Task Save so approval cannot race with start.
        return {
          ...setupBody('ticket-plan-approve'),
          call: (data) => {
            const parsed = BODIES['ticket-plan-approve'].schema.safeParse(data);
            if (!parsed.success) {
              return undefined;
            }
            const approve = (): ReturnType<DashboardSetup['approvePlan']> => setup.approvePlan(workspace, ticket, parsed.data.sha256, parsed.data.proposal_id);
            // Schedule a queue pass after releasing the ticket lock, even for an existing approval.
            return () => (queue === undefined ? approve() : queue.withTicket(workspace, ticket, approve).then((receipt) => {
              void queue.schedule();
              return receipt;
            }));
          },
          refreshSetup: true,
        };
      }
      const route = `ticket-${target.action}` as const;
      const methods = { archive: setup.archiveTicket, restore: setup.restoreTicket, delete: setup.deleteArchivedTicket };
      const method = methods[target.action].bind(setup);
      return { ...setupBody(route), call: (data) => (BODIES[route].schema.safeParse(data).success ? () => method(workspace, ticket) : undefined), refreshSetup: true, refreshJobs: target.action !== 'restore' };
    }
    if (target.kind === 'ticket-import') {
      // Fill previews the issue without saving a Task. Refresh updates the saved Jira plan.
      // The preview has null jira_points when the issue has no usable estimate.
      const key = jobKey(target.workspace, target.ticket);
      const read = issues;
      if (key === undefined || read === undefined) {
        return undefined;
      }
      return {
        ...setupBody('ticket-import'),
        call: (data) => {
          const parsed = BODIES['ticket-import'].schema.safeParse(data);
          if (!parsed.success) {
            return undefined;
          }
          if (!('refresh' in parsed.data)) {
            return () => read.import(...key);
          }
          const { sha256 } = parsed.data;
          return async () => {
            const result = await setup.refreshPlan(...key, sha256);
            if (result.changed) {
              feed.changed({ workspaces: true, tickets: 'all' });
            }
            return result;
          };
        },
      };
    }
    if (target.kind === 'ticket-owner') {
      // Changing the planning owner requires a ticket without a live job.
      const key = jobKey(target.workspace, target.ticket);
      if (key === undefined) {
        return undefined;
      }
      return {
        ...setupBody('ticket-owner'),
        call: (data) => {
          const parsed = BODIES['ticket-owner'].schema.safeParse(data);
          return parsed.success ? async () => ticketEntry(await setup.setTicketOwner(...key, parsed.data.owner), checks) : undefined;
        },
        refreshSetup: true,
      };
    }
    if (target.kind === 'ticket-chat') {
      // Changing the planning chat link is allowed during a live job.
      const key = jobKey(target.workspace, target.ticket);
      if (key === undefined) {
        return undefined;
      }
      return {
        ...setupBody('ticket-chat'),
        call: (data) => {
          const parsed = BODIES['ticket-chat'].schema.safeParse(data);
          return parsed.success ? () => setup.setPlanningChat(...key, parsed.data.url) : undefined;
        },
        refreshSetup: true,
        refreshJobs: true,
      };
    }
    if (target.kind === 'workspace-remove') {
      const name = target.name;
      if (name === undefined || !WORKSPACE_NAME_PATTERN.test(name)) {
        return undefined;
      }
      return { ...setupBody('workspace-remove'), call: (data) => (BODIES['workspace-remove'].schema.safeParse(data).success ? () => setup.removeWorkspace(name).then(workspacesChanged) : undefined), refreshSetup: true };
    }
    if (target.route === 'workspace-add') {
      return {
        ...setupBody('workspace-add'),
        call: (data) => {
          const parsed = BODIES['workspace-add'].schema.safeParse(data);
          if (!parsed.success) {
            return undefined;
          }
          const { name, path, ...options } = parsed.data;
          return () => setup.addWorkspace(name, path, options).then(workspacesChanged);
        },
        refreshSetup: true,
      };
    }
    return {
      ...setupBody('ticket-new'),
      bodyLimit: MAX_TASK_BODY_BYTES,
      statuses: { ticket_workflow_changed: 409, ticket_goal_invalid: 400, ticket_outcome_invalid: 400 },
      call: (data) => {
        const parsed = BODIES['ticket-new'].schema.safeParse(data);
        return parsed.success ? () => createTicket(parsed.data) : undefined;
      },
      refreshSetup: true,
    };
  }

  // Once an action starts, finish it and send any configured refresh after a disconnect.
  async function handlePost(req: IncomingMessage, res: ServerResponse, post: Post, remote: boolean): Promise<void> {
    let gone = false;
    res.once('close', () => {
      gone = true;
    });
    const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}): Promise<void> => sendJson(res, status, { ok: false, error: { code, message } }, headers);
    // Require an allowed Origin even when a request has a valid session cookie.
    if (remote ? req.headers.origin === undefined || !remoteOrigins.includes(req.headers.origin) : req.headers.origin !== ctx.origin) {
      await fail(403, 'invalid_origin', `Actions need the Origin ${remote ? remoteOrigins.join(' or ') : ctx.origin}.`);
      return;
    }
    // Check the update marker before consuming the body.
    if (post.openWhileUpdating !== true) {
      try {
        refuseWhileUpdating(stateDir);
      } catch (error) {
        const refusal = error as FactoryError;
        await fail(statusOf(refusal.code, 409), refusal.code, refusal.message);
        return;
      }
    }
    if (post.bytes === true ? !isOctetStream(req.headers['content-type']) : !isJsonContentType(req.headers['content-type'])) {
      await fail(415, 'unsupported_media_type', post.bytes === true ? 'An image upload needs Content-Type: application/octet-stream.' : 'Actions need Content-Type: application/json.');
      return;
    }
    if (post.exists !== undefined && !(await post.exists())) {
      empty(res, 404);
      return;
    }
    const limit = post.bodyLimit ?? MAX_ACTION_BODY_BYTES;
    const raw = await readBody(req, limit);
    if (raw === 'interrupted') {
      return;
    }
    if (raw === 'too_large') {
      if (post.bytes === true) {
        await fail(413, 'attachment_too_large', `An image must be at most ${limit} bytes (5 MB).`, { connection: 'close' });
      } else {
        await fail(413, 'body_too_large', `The body must be at most ${limit} bytes.`, { connection: 'close' });
      }
      return;
    }
    let data: unknown = raw;
    if (post.bytes !== true) {
      try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
      } catch { // Answer malformed UTF-8 or JSON with invalid_json.
        await fail(400, 'invalid_json', 'The body must be UTF-8 JSON.');
        return;
      }
    }
    const run = post.call(data, remote);
    if (run === undefined) {
      await fail(400, 'invalid_body', post.invalidBodyMessage ?? `${post.route} expects ${post.shape}; no other keys, no null.`);
      return;
    }
    if (remote && post.confirm !== undefined && (data as { confirm?: unknown }).confirm !== post.confirm) {
      await fail(409, 'confirm_required', `From another device, ${post.route} needs "confirm": ${post.confirmWhat ?? 'the job\'s ticket'} (${post.confirm}).`);
      return;
    }
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      if (gone) {
        return;
      }
      if (error instanceof FactoryError) {
        await fail(post.statuses !== undefined && Object.hasOwn(post.statuses, error.code) ? post.statuses[error.code]! : statusOf(error.code), error.code, error.message);
        return;
      }
      console.error(error);
      const failure = internalError();
      await fail(500, failure.code, failure.message);
      return;
    }
    if (post.refreshJob !== undefined) {
      feed.jobChanged(post.refreshJob).catch((error: unknown) => console.error(error));
    } else if (post.refreshJobs === true) {
      feed.changed({ jobs: true, workspaces: true, tickets: 'all' });
    } else if (post.refreshSetup === true) {
      feed.changed({ workspaces: true, tickets: 'all' });
    }
    if (gone) {
      return;
    }
    await sendJson(res, 200, { ok: true, result });
  }

  return { checkPost, routePost, taskPost, attachmentAddPost, attachmentRemovePost, plannerPost, setupPost, handlePost };
}
