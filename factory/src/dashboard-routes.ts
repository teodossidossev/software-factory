// Dashboard POST routes for job and queue actions. A route inherits its socket command's
// permission to run while sf update drains or builds.
import * as z from 'zod/v4';
import { socketCommand } from './commands.js';
import type { DashboardActions, DashboardQueue } from './dashboard.js';
import type { DecisionAuthority } from './execution/workflow-confirmation.js';
import { SHA256 } from './plan-approval.js';
import { BATCH_ANSWERS } from './workflow-decision-records.js';
import { MAX_COMMENTS } from './last-review.js';
import { DECISIONS } from './ledger.js';
import { MAX_MR_TEXT_BYTES } from './mr.js';

// Allow six bytes per byte of MR text for JSON escaping, plus the other fields.
export const MAX_MR_BODY_BYTES = 6 * MAX_MR_TEXT_BYTES + 1024;

export type JobKey = readonly [workspace: string, ticket: string];

interface RouteBase<S extends z.ZodType> {
  // Shown in the invalid_body error.
  shape: string;
  body: S;
  // On the remote port, the body's confirm field must equal the job's ticket.
  confirm?: true;
  // Refresh pages when state events alone do not carry the change.
  refresh?: 'job' | 'jobs' | 'setup';
  // Bytes before JSON decoding. Defaults to MAX_ACTION_BODY_BYTES.
  bodyLimit?: number;
  // Dashboard-only routes are closed during updates.
  command?: string;
}

  // Skip the job lookup for decide so a retired batch ID gets decision_batch_stale.
export interface JobRoute<S extends z.ZodType = z.ZodType> extends RouteBase<S> {
  kind: 'job';
  call(actions: DashboardActions, queue: DashboardQueue | undefined, key: JobKey, body: z.infer<S>, authority?: DecisionAuthority): Promise<unknown>;
}

export interface QueueRoute<S extends z.ZodType = z.ZodType> extends RouteBase<S> {
  kind: 'queue';
  call(actions: DashboardActions, queue: DashboardQueue, key: undefined, body: z.infer<S>): Promise<unknown>;
}

export type PostRoute = JobRoute | QueueRoute;

const job = <S extends z.ZodType>(route: Omit<JobRoute<S>, 'kind'>): JobRoute<S> => ({ kind: 'job', ...route });
const queue = <S extends z.ZodType>(route: Omit<QueueRoute<S>, 'kind'>): QueueRoute<S> => ({ kind: 'queue', ...route, refresh: 'setup' });
const EMPTY = { shape: '{}', body: z.strictObject({}) };
const LAST_REVIEW_SHAPE = '{"iteration": number, "ids": string[]}';
const LAST_REVIEW_BODY = z.strictObject({ iteration: z.number().int().min(1), ids: z.array(z.string()).max(MAX_COMMENTS) });
// Send dismisses unchosen comments among shown_ids.
const LAST_REVIEW_SEND_BODY = z.strictObject({ iteration: z.number().int().min(1), ids: z.array(z.string()).max(MAX_COMMENTS), shown_ids: z.array(z.string()).max(MAX_COMMENTS) });
const SETTLE_BODY = z.union([
  z.strictObject({ id: z.string(), decision: z.enum(DECISIONS), note: z.string().optional() }),
  z.strictObject({ offer_id: z.string(), selected_ids: z.array(z.string()), note: z.string().optional() }),
]);
// Archive and Merged — archive accept and ignore confirm on both ports.
const CONFIRM = { confirm: z.string().optional() };
// The run is its exact created_at. The commit is a full object ID.
const APPROVED = { run: z.string().min(1).optional(), commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u).optional() };
const approvedOf = (body: { run?: string | undefined; commit?: string | undefined }): { run: string; commit: string } | undefined =>
  (body.run !== undefined && body.commit !== undefined ? { run: body.run, commit: body.commit } : undefined);

export const POST_ROUTES = {
  // Approve and Create MR bind the push to the run and full commit the page showed.
  approve: job({
    shape: '{"as_is"?: boolean, "run"?: string, "commit"?: string, "confirm"?: string}', body: z.strictObject({ as_is: z.boolean().optional(), ...APPROVED, ...CONFIRM }), confirm: true, command: 'approve',
    call: (actions, _queue, [w, t], body) => actions.approve(w, t, body.as_is === true, approvedOf(body)),
  }),
  abort: job({
    shape: '{"discard"?: boolean}', body: z.strictObject({ discard: z.boolean().optional() }), command: 'abort',
    call: (actions, _queue, [w, t], body) => actions.abort(w, t, body.discard === true),
  }),
  say: job({
    shape: '{"message": string}', body: z.strictObject({ message: z.string() }), command: 'say',
    call: (actions, _queue, [w, t], body) => actions.say(w, t, body.message),
  }),
  // A new Quick fix needs the commit it will measure the change against.
  quickfix: job({
    shape: '{"message": string}', body: z.strictObject({ message: z.string() }), command: 'quickfix',
    call: (actions, _queue, [w, t], body) => actions.quickFix(w, t, body.message),
  }),
  // Send turns the selected comments into the user's message.
  'last-review-send': job({
    shape: '{"iteration": number, "ids": string[], "shown_ids": string[]}', body: LAST_REVIEW_SEND_BODY, refresh: 'job',
    call: (actions, _queue, [w, t], body) => actions.sendLastReview(w, t, body.iteration, body.ids, body.shown_ids),
  }),
  'last-review-dismiss': job({
    shape: LAST_REVIEW_SHAPE, body: LAST_REVIEW_BODY, refresh: 'job',
    call: (actions, _queue, [w, t], body) => actions.dismissLastReview(w, t, body.iteration, body.ids),
  }),
  decide: job({
    shape: '{"batch_id": string, "answer": "yes" | "no"}', body: z.strictObject({ batch_id: z.string().regex(SHA256), answer: z.enum(BATCH_ANSWERS) }), command: 'decide', refresh: 'job',
    call: (actions, _queue, [w, t], body, authority) => actions.confirmDecisionBatch(w, t, body.batch_id, body.answer, authority),
  }),
  review: job({ ...EMPTY, command: 'review', call: (actions, _queue, [w, t]) => actions.retryReview(w, t) }),
  // A failed push needs fresh commit approval through Push again.
  retry: job({
    shape: '{"confirm"?: string}', body: z.strictObject(CONFIRM), confirm: true, command: 'retry',
    call: (actions, _queue, [w, t]) => actions.retryMr(w, t),
  }),
  // The time is the one of the stop that the page showed.
  answer: job({
    shape: '{"answer": "yes" | "no", "text"?: string, "at": string}', body: z.strictObject({ answer: z.enum(BATCH_ANSWERS), text: z.string().optional(), at: z.string() }), command: 'answer',
    call: (actions, _queue, [w, t], body) => actions.answerStep(w, t, body.answer, body.text ?? '', body.at),
  }),
  accept: job({ ...EMPTY, command: 'accept', call: (actions, _queue, [w, t]) => actions.acceptGate(w, t) }),
  // A batch must match the current stop offer. Fix can also reopen an accepted arbiter risk.
  settle: job({
    shape: '{"id": string, "decision": "accept" | "fix", "note"?: string} | {"offer_id": string, "selected_ids": string[], "note"?: string}',
    body: SETTLE_BODY, command: 'settle',
    call: (actions, _queue, [w, t], body) => ('offer_id' in body ? actions.settle(w, t, { offer_id: body.offer_id, selected_ids: body.selected_ids, ...(body.note === undefined ? {} : { note: body.note }) })
      : actions.settle(w, t, body.id, body.decision, body.note ?? '')),
  }),
  // Archive moves the active Task file with the finished job and leaves the branch intact.
  archive: job({
    shape: '{"confirm"?: string}', body: z.strictObject(CONFIRM), refresh: 'jobs',
    call: (actions, _queue, [w, t]) => actions.archiveFinished(w, t),
  }),
  'mr-create': job({
    shape: '{"run"?: string, "commit"?: string, "confirm"?: string}', body: z.strictObject({ ...APPROVED, ...CONFIRM }), confirm: true, command: 'mr-create',
    call: (actions, _queue, [w, t], body) => actions.createMergeRequest(w, t, approvedOf(body)),
  }),
  'mr-merge': job({
    shape: '{"confirm"?: string}', body: z.strictObject(CONFIRM), confirm: true, command: 'mr-merge',
    call: (actions, _queue, [w, t]) => actions.mergeMergeRequest(w, t),
  }),
  'mr-status': job({ ...EMPTY, refresh: 'job', command: 'mr-status', call: (actions, _queue, [w, t]) => actions.mergeRequestStatus(w, t) }),
  // MR preparation can pause at a step that can be replayed.
  pause: job({ ...EMPTY, command: 'pause', call: (actions, _queue, [w, t]) => actions.pause(w, t) }),
  // Resume also accepts waiting_limit. Only a paused turn accepts a message.
  resume: job({
    shape: '{"message"?: string}', body: z.strictObject({ message: z.string().optional() }), command: 'resume',
    call: (actions, _queue, [w, t], body) => actions.resumePaused(w, t, body.message ?? ''),
  }),
  restart: job({
    shape: '{"keep_files"?: boolean}', body: z.strictObject({ keep_files: z.boolean().optional() }), refresh: 'jobs', command: 'restart',
    call: (actions, _queue, [w, t], body) => actions.restart(w, t, body.keep_files === true),
  }),
  handover: job({ ...EMPTY, command: 'handover', call: (actions, _queue, [w, t]) => actions.handover(w, t) }),
  takeback: job({ ...EMPTY, command: 'takeback', call: (actions, _queue, [w, t]) => actions.takeback(w, t) }),
  'handed-done': job({ ...EMPTY, command: 'handed-done', call: (actions, _queue, [w, t]) => actions.handedDone(w, t) }),
  // The user's merge report is enough to archive without checking origin.
  'merged-archive': job({
    shape: '{"confirm"?: string}', body: z.strictObject(CONFIRM), refresh: 'jobs', command: 'handed-done',
    call: (actions, _queue, [w, t]) => actions.markMerged(w, t),
  }),
  'mr-save': job({
    shape: '{"title": string, "body": string, "branch"?: string, "base"?: string}',
    body: z.strictObject({ title: z.string(), body: z.string(), branch: z.string().optional(), base: z.string().optional() }),
    refresh: 'job', bodyLimit: MAX_MR_BODY_BYTES,
    call: (actions, _queue, [w, t], body) => actions.saveMr(w, t, body),
  }),
  'mr-reset': job({ ...EMPTY, refresh: 'job', bodyLimit: MAX_MR_BODY_BYTES, call: (actions, _queue, [w, t]) => actions.resetMr(w, t) }),
  // Confirmation applies to the exact screenshot comparison the page showed.
  // It can unblock automatic landing, so remote requests must confirm the ticket.
  'screenshots-confirm': job({
    shape: '{"sha256": string, "confirm"?: string}', body: z.strictObject({ sha256: z.string(), ...CONFIRM }), confirm: true, refresh: 'job', command: 'screenshots-confirm',
    call: (actions, _queue, [w, t], body) => actions.confirmScreenshots(w, t, body.sha256, 'dashboard'),
  }),

  // Queue positions start at 1. The queue checks the allowed limit.
  'queue-add': queue({
    shape: '{"workspace": string, "ticket": string, "at"?: integer >= 1, "first"?: true}',
    body: z.strictObject({ workspace: z.string(), ticket: z.string(), at: z.number().int().min(1).optional(), first: z.literal(true).optional() }), command: 'queue-add',
    call: (_actions, q, _key, body) => q.add(body.workspace, body.ticket, body.at, body.first),
  }),
  'queue-remove': queue({
    shape: '{"workspace": string, "ticket": string}', body: z.strictObject({ workspace: z.string(), ticket: z.string() }), command: 'queue-remove',
    call: (_actions, q, _key, body) => q.remove(body.workspace, body.ticket),
  }),
  'queue-move': queue({
    shape: '{"workspace": string, "ticket": string, "to": integer >= 1}',
    body: z.strictObject({ workspace: z.string(), ticket: z.string(), to: z.number().int().min(1) }), command: 'queue-move',
    call: (_actions, q, _key, body) => q.move(body.workspace, body.ticket, body.to),
  }),
  'queue-limit': queue({
    shape: '{"max_running": number}', body: z.strictObject({ max_running: z.number() }), command: 'queue-limit',
    call: (_actions, q, _key, body) => q.limit(body.max_running),
  }),
  'queue-hold': queue({
    shape: '{"reason"?: string}', body: z.strictObject({ reason: z.string().optional() }), command: 'queue-hold',
    call: (_actions, q, _key, body) => q.hold(body.reason),
  }),
  'queue-release': queue({ ...EMPTY, command: 'queue-release', call: (_actions, q) => q.release() }),
  // The queue checks which rules it can apply when a usage limit resets.
  'queue-rule': queue({
    shape: '{"rule": string}', body: z.strictObject({ rule: z.string() }), command: 'queue-on-limit',
    call: (_actions, q, _key, body) => q.rule(body.rule),
  }),
  // Start anyway bypasses the plan check. The Task file must meet any plan approval requirement.
  'queue-force': queue({
    shape: '{"workspace": string, "ticket": string}', body: z.strictObject({ workspace: z.string(), ticket: z.string() }), command: 'queue-force',
    call: (_actions, q, _key, body) => q.force(body.workspace, body.ticket),
  }),
};

export type RouteName = keyof typeof POST_ROUTES;
export type DashboardAction = { [N in RouteName]: (typeof POST_ROUTES)[N]['kind'] extends 'job' ? N : never }[RouteName];

export function postRoute(name: string, kind: 'job'): JobRoute | undefined;
export function postRoute(name: string, kind: 'queue'): QueueRoute | undefined;
export function postRoute(name: string, kind: PostRoute['kind']): PostRoute | undefined {
  if (!Object.hasOwn(POST_ROUTES, name)) {
    return undefined;
  }
  const route: PostRoute = POST_ROUTES[name as RouteName];
  return route.kind === kind ? route : undefined;
}

export function openWhileUpdating(route: PostRoute): boolean {
  return route.command !== undefined && socketCommand(route.command)?.openWhileUpdating === true;
}

export const CONFIRM_ACTIONS: readonly RouteName[] = (Object.keys(POST_ROUTES) as RouteName[]).filter((name) => POST_ROUTES[name].confirm === true);

// Return an empty 404 for these job actions before checking the method.
export const RETIRED_JOB_ACTIONS: readonly string[] = ['simplify', 'suggestion-send', 'suggestion-dismiss'];
