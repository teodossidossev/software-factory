// A workflow job's decision requests and the user's resolutions of them (ADR 0006, decision modes),
// kept in the checkpoint (src/workflow-checkpoint-schema.ts's optional decision_requests, keyed by
// request ID): their types and schemas, their IDs, the check of their evidence, and the changes the
// checkpoint store makes to them (src/workflow-checkpoint.ts runs each in one serialized, atomic
// replacement).
//
// A request binds the run (workspace, ticket, created_at), the snapshot's digest, its category and
// binding, its origin (the step and its attempt; a stop before an attempt began, the prelaunch
// position: attempt null), its typed cause, the offers of version 1 and its evidence: files relative
// to the job's folder with the SHA-256 of their bytes (none for a prelaunch origin), and the code of
// the native stop it replaces as that was published (stop_code, outside the ID). Its ID is the
// full canonicalSha256 of [workspace, ticket, created_at, snapshot digest, origin, cause]. Nothing in
// it is a stream, a prompt or a credential.
//
// An entry holds the request, its head (the resolution that answers it now; null before any),
// consumed (the resolution its continuation was staged under; null before), the resolutions in the
// order they were recorded, and continued (the continuation was published). A resolution records
// the request, the head the answer saw (prior_head), the action and its payload, the actor, the UTC
// time, the redacted reason and the resolution it superseded; its ID is the canonicalSha256 of those
// fields. Version 1's records are untagged and the user's alone; every new record is version 2
// (schema_version 2, its ID's fields carrying that marker), its actor the user or the arbiter (the
// runner's arbitration, src/execution/workflow-arbiter.ts, after it rechecked its authority). One
// answer wins per head: an answer naming a head that is no longer the head is a conflict and changes
// nothing. An exact repeat (same actor, head, action, payload and reason) returns the recorded
// resolution as its receipt. A correction before consumption replaces
// the head; after consumption it is kept as history only, the head and the continuation unchanged.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readOwnEvidence } from './decision-settings.js';
import { FactoryError } from './errors.js';
import type { LedgerEntry } from './ledger.js';
import { checkPayload, DECISION_CATEGORIES, type DecisionCategory, type DecisionPayload, type Offer, SETTLE_CHOICES, type SettleItem } from './workflow-decision-policy.js';
import { DECISION_MODES } from './workflow-schema.js';
import { canonical, canonicalSha256, SHA256, stateError } from './workflow-snapshot.js';

// The longest reason a resolution takes as the user gives it (before redaction), in UTF-16 code
// units.
export const MAX_REASON = 2000;

// The cap stops a cap_reached request answers: the evaluator's caps and the four review stops.
export const CAP_CODES = ['edge_cap', 'iteration_cap', 'cost_cap', 'review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
export const REVIEW_CAP_CODES = ['review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
// The disputes a reviewer_dispute request answers (review_churn is a cap: cap_reached alone).
export const DISPUTE_CODES = ['escalated', 'review_disputed'] as const;
// The ledger statuses a request names as unsettled: what a dispute settles and a review-stop Accept
// waives.
export const UNSETTLED_STATUSES = ['open', 'contested', 'escalated'] as const;
export const isUnsettled = (entry: Pick<LedgerEntry, 'status'>): boolean => (UNSETTLED_STATUSES as readonly string[]).includes(entry.status);
// The infrastructure stops: a configured check that could not run, an effect whose outcome is
// conflicting or unavailable, an execution error, a workflow agent's sandbox that refused to start
// (with its reason, SANDBOX_REFUSAL_REASONS).
export const INFRASTRUCTURE_CODES = ['tests_unavailable', 'e2e_unavailable', 'effect_conflicting', 'effect_unavailable', 'execution_error', 'sandbox_unavailable'] as const;
// Why a guarded workflow agent launch refused before its provider started (src/execution/workflow-agent-launch.ts).
export const SANDBOX_REFUSAL_REASONS = ['sandbox_disabled', 'unsupported_host', 'bwrap_missing', 'seccomp_missing', 'scratch_unsafe', 'mount_unsafe', 'startup_failed'] as const;
// The guarded prelaunch refusals of a workflow command step and a builtin, with their phase (always
// prelaunch: a refusal after the command's startup or the builtin's entry is never arbitrated) and
// reason (src/execution/workflow-command-launch.ts, workflow-builtin-guards.ts), proved by their own
// record (src/execution/workflow-guarded-decisions.ts).
export const GUARDED_CAUSE_CODES = ['command_sandbox_unavailable', 'builtin_unavailable'] as const;
export const COMMAND_REFUSAL_REASONS = [
  'credentials_pending', 'lock_unsupported', 'ports_unsupported', 'unsupported_host', 'bwrap_missing', 'watched_path_unsafe', 'scratch_unsafe', 'mount_unsafe',
  'preparation_failed', 'startup_failed', 'deadline_before_start',
] as const;
export const BUILTIN_REFUSAL_REASONS = ['alias_unregistered', 'capability_missing', 'input_invalid', 'recovery_unverified'] as const;
export type GuardedRefusalReason = (typeof COMMAND_REFUSAL_REASONS)[number] | (typeof BUILTIN_REFUSAL_REASONS)[number];

// Why a request was made, by category: a cap's frozen limit and the count or usage that reached
// it, with the exact findings an Accept waives; the simplification pass's attempt, its saved
// suggestions (their count and the canonicalSha256 of the list) and the findings a Skip waives; the
// ledger IDs under dispute; the infrastructure stop; the last review's comments: the checkpoint
// attempt its result is bound to (review_attempt) and that result's job-relative path and SHA-256.
export type DecisionCause =
  | { kind: 'last_review_comments'; review_attempt: string; path: string; sha256: string }
  | { kind: 'cap'; code: (typeof CAP_CODES)[number]; limit: number; used: number; waived_ids: string[] }
  | { kind: 'simplify'; attempt: string; suggestions: number; suggestions_sha256: string; waived_ids: string[] }
  | { kind: 'dispute'; code: (typeof DISPUTE_CODES)[number]; ledger_ids: string[] }
  | { kind: 'infrastructure'; code: Exclude<(typeof INFRASTRUCTURE_CODES)[number], 'sandbox_unavailable'> }
  | { kind: 'infrastructure'; code: 'sandbox_unavailable'; reason: (typeof SANDBOX_REFUSAL_REASONS)[number] }
  | { kind: 'infrastructure'; code: (typeof GUARDED_CAUSE_CODES)[number]; phase: 'prelaunch'; reason: GuardedRefusalReason }
  | { kind: 'infrastructure'; code: typeof HOOK_CAUSE_CODE; receipt_key: string; receipt_sha256: string }
  | FollowUpCause;

// A follow-up of an applied reviewer dispute the user corrected after its consumption: the
// correction (its resolution ID), the consumed continuation's journal key (decision:<resolution ID>)
// and the canonicalSha256 of the correction's action and payload. Its request offers the rerun alone.
export interface FollowUpCause {
  kind: 'follow_up';
  correction: string;
  effect: string;
  inputs_sha256: string;
}

// A failed workflow hook (src/workflow-hook-checkpoint.ts): the request binds its receipt by key and
// canonical SHA-256 (Stop alone; its stop row offers Restart and Abort).
export const HOOK_CAUSE_CODE = 'hook_failed';

// Where the request was made: the step and its attempt, or the prelaunch position (attempt null).
export interface DecisionOrigin {
  step_id: string;
  attempt: string | null;
  iterations: number;
}

export interface DecisionEvidence {
  path: string;
  sha256: string;
}

export interface WorkflowDecisionRequestV1 {
  schema_version: 1;
  id: string;
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  category: DecisionCategory;
  binding: string;
  mode: (typeof DECISION_MODES)[number];
  origin: DecisionOrigin;
  cause: DecisionCause;
  offers: Offer[];
  evidence: DecisionEvidence[];
  requested_at: string;
  // The code of the native stop the request replaces, as it was published (the decision_requested
  // event's stop_code, restored with it when a cut left the event out).
  stop_code: string;
  // The native stop's message as it would have been published (redacted when kept; outside the ID):
  // what a continuation puts the job back at. Absent on a request made before it was kept.
  stop_message?: string;
}

export interface WorkflowDecisionResolutionV1 {
  id: string;
  request_id: string;
  prior_head: string | null;
  action: string;
  payload: DecisionPayload;
  actor: 'user';
  at: string;
  reason: string;
  superseded: string | null;
}

// Who resolves a request: the trusted user, or the arbiter under the workflow's delegation.
export const RESOLUTION_ACTORS = ['user', 'arbiter'] as const;
export type ResolutionActor = (typeof RESOLUTION_ACTORS)[number];

export interface WorkflowDecisionResolutionV2 extends Omit<WorkflowDecisionResolutionV1, 'actor'> {
  schema_version: 2;
  actor: ResolutionActor;
}

export type WorkflowDecisionResolution = WorkflowDecisionResolutionV1 | WorkflowDecisionResolutionV2;

export interface DecisionRequestEntry {
  request: WorkflowDecisionRequestV1;
  head: string | null;
  consumed: string | null;
  resolutions: WorkflowDecisionResolution[];
  continued: boolean;
}

export type DecisionRequests = Record<string, DecisionRequestEntry>;

const id = z.string().min(1);
const attemptOrNull = z.string().min(1).nullable();
const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const sha256 = z.string().regex(SHA256);
const count = z.int().min(0);
const ids = z.array(id);
const causeSchema = z.union([
  z.strictObject({ kind: z.literal('last_review_comments'), review_attempt: id, path: id, sha256 }),
  z.strictObject({ kind: z.literal('cap'), code: z.enum(CAP_CODES), limit: z.number().min(0), used: z.number().min(0), waived_ids: ids }),
  z.strictObject({ kind: z.literal('simplify'), attempt: id, suggestions: count, suggestions_sha256: sha256, waived_ids: ids }),
  z.strictObject({ kind: z.literal('dispute'), code: z.enum(DISPUTE_CODES), ledger_ids: ids.min(1) }),
  z.strictObject({ kind: z.literal('infrastructure'), code: z.enum(INFRASTRUCTURE_CODES).exclude(['sandbox_unavailable']) }),
  z.strictObject({ kind: z.literal('infrastructure'), code: z.literal('sandbox_unavailable'), reason: z.enum(SANDBOX_REFUSAL_REASONS) }),
  z.strictObject({ kind: z.literal('infrastructure'), code: z.enum(GUARDED_CAUSE_CODES), phase: z.literal('prelaunch'), reason: z.enum([...COMMAND_REFUSAL_REASONS, ...BUILTIN_REFUSAL_REASONS]) }),
  z.strictObject({ kind: z.literal('infrastructure'), code: z.literal(HOOK_CAUSE_CODE), receipt_key: z.string().min(1), receipt_sha256: sha256 }),
  z.strictObject({ kind: z.literal('follow_up'), correction: sha256, effect: z.string().regex(/^decision:[0-9a-f]{64}$/), inputs_sha256: sha256 }),
]);
const payloadSpecSchema = z.union([
  z.strictObject({ type: z.literal('null') }),
  z.strictObject({ type: z.literal('array'), required_ids: ids.min(1), choices: z.array(z.enum(SETTLE_CHOICES)).min(1) }),
  z.strictObject({ type: z.literal('string_array'), known_ids: ids.min(1) }),
]);
const offerSchema = z.strictObject({ action: id, handler: id, payload: payloadSpecSchema });
const originSchema = z.strictObject({ step_id: id, attempt: attemptOrNull, iterations: count });
export const requestSchema = z.strictObject({
  schema_version: z.literal(1), id: sha256, workspace: id, ticket: id, created_at: time, snapshot_digest: sha256,
  category: z.enum(DECISION_CATEGORIES), binding: id, mode: z.enum(DECISION_MODES),
  origin: originSchema, cause: causeSchema, offers: z.array(offerSchema).min(1), evidence: z.array(z.strictObject({ path: id, sha256 })), requested_at: time, stop_code: id, stop_message: z.string().optional(),
});
const payloadSchema = z.union([z.null(), z.array(z.strictObject({ id, choice: z.enum(SETTLE_CHOICES) })).min(1), ids.min(1)]);
const resolutionFields = { id: sha256, request_id: sha256, prior_head: sha256.nullable(), action: id, payload: payloadSchema, at: time, reason: z.string(), superseded: sha256.nullable() };
export const resolutionSchemaV1 = z.strictObject({ ...resolutionFields, actor: z.literal('user') });
export const resolutionSchemaV2 = z.strictObject({ schema_version: z.literal(2), ...resolutionFields, actor: z.enum(RESOLUTION_ACTORS) });
export const resolutionSchema = z.union([resolutionSchemaV2, resolutionSchemaV1]);
export const entrySchema = z.strictObject({ request: requestSchema, head: sha256.nullable(), consumed: sha256.nullable(), resolutions: z.array(resolutionSchema), continued: z.boolean() });

// A request's ID (the file's header).
export function requestId(request: Pick<WorkflowDecisionRequestV1, 'workspace' | 'ticket' | 'created_at' | 'snapshot_digest' | 'origin' | 'cause'>): string {
  return canonicalSha256([request.workspace, request.ticket, request.created_at, request.snapshot_digest, request.origin, request.cause]);
}

// A resolution's ID: the canonicalSha256 of every field but the ID; a version 2 record's fields
// carry its schema_version, so no version 1 digest names one.
export function resolutionId(resolution: Omit<WorkflowDecisionResolutionV1, 'id'> | Omit<WorkflowDecisionResolutionV2, 'id'>): string {
  const { request_id, prior_head, action, payload, actor, at, reason, superseded } = resolution;
  const fields = { request_id, prior_head, action, payload, actor, at, reason, superseded };
  return canonicalSha256('schema_version' in resolution ? { schema_version: resolution.schema_version, ...fields } : fields);
}

// A path relative to the job's folder that stays in it (src/workflow-checkpoint-schema.ts's
// safeArtifactPath's rule, repeated to keep the schemas apart).
export const insideJob = (path: string): boolean => path !== '' && !path.startsWith('~') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

// Whether an entry holds together against its key and the checkpoint's run: the request's ID is
// derived from it and is the key; it binds the checkpoint's run and snapshot; its evidence stays in
// the job's folder (none required at a prelaunch origin); each resolution is of this request, its ID
// derived, the first with no prior head, each later one naming a head recorded before it; the head
// and the consumed resolution are recorded ones, consumed the head; continued only once consumed.
export function entryCoherent(key: string, entry: DecisionRequestEntry, run: { workspace: string; ticket: string; created_at: string; snapshot_digest: string }): boolean {
  const { request, head, consumed, resolutions, continued } = entry;
  const recorded = new Set<string>();
  const chained = resolutions.every((resolution, index) => {
    const fits = resolution.request_id === key && resolutionId(resolution) === resolution.id && !recorded.has(resolution.id)
      && (index === 0 ? resolution.prior_head === null && resolution.superseded === null : resolution.prior_head !== null && recorded.has(resolution.prior_head))
      && (resolution.superseded === null || recorded.has(resolution.superseded));
    recorded.add(resolution.id);
    return fits;
  });
  return request.id === key && requestId(request) === key && request.workspace === run.workspace && request.ticket === run.ticket && request.created_at === run.created_at
    && request.snapshot_digest === run.snapshot_digest && request.evidence.every((item) => insideJob(item.path)) && chained
    && (head === null ? resolutions.length === 0 : recorded.has(head)) && (consumed === null || consumed === head) && (!continued || consumed !== null)
    && new Set(request.offers.map((offer) => offer.action)).size === request.offers.length;
}

const requestConflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');
// An answer on a head that is no longer the request's (resolveRequest's, and the runner's check of a
// settlement a cut left applied: src/execution/workflow-decision-continue.ts's appliedHead).
export const headConflict = (): FactoryError => new FactoryError('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.');

// The request staged in the checkpoint's requests (its ID derived again): true when added, false when
// the same request is there already (a stop published again, whatever its requested_at; the first
// one stays); checkpoint_conflict for another request under the ID.
export function stageRequest(requests: DecisionRequests, request: WorkflowDecisionRequestV1): boolean {
  const kept = requestSchema.parse(request) as WorkflowDecisionRequestV1;
  if (kept.id !== requestId(kept)) {
    throw new FactoryError('checkpoint_malformed', 'The checkpoint is malformed.');
  }
  const existing = Object.hasOwn(requests, kept.id) ? requests[kept.id] : undefined;
  if (existing !== undefined) {
    if (canonical({ ...existing.request, requested_at: kept.requested_at }) === canonical(kept)) {
      return false;
    }
    throw requestConflict();
  }
  requests[kept.id] = { request: kept, head: null, consumed: null, resolutions: [], continued: false };
  return true;
}

// What the user answers: the request, the head they saw (null: none yet), the action, its payload,
// the actor, the time and the reason (already redacted).
export interface ResolutionInput {
  requestId: string;
  priorHead: string | null;
  action: string;
  payload: unknown;
  actor: string;
  at: string;
  reason: string;
}

// An answer recorded in the entry (the file's header): the resolution and whether it is a receipt of
// one recorded already (the same actor's). decision_authority_required for any actor but the user and
// the arbiter (the callers decide who may act as which); decision_request_unknown,
// decision_action_unknown and decision_payload_invalid for an answer that does not fit the request;
// decision_head_conflict when the head moved.
export function resolveRequest(requests: DecisionRequests, input: ResolutionInput): { resolution: WorkflowDecisionResolution; receipt: boolean } {
  const actor = (RESOLUTION_ACTORS as readonly string[]).includes(input.actor) ? input.actor as ResolutionActor : undefined;
  if (actor === undefined) {
    throw new FactoryError('decision_authority_required', 'Only the user resolves a decision request.');
  }
  const entry = Object.hasOwn(requests, input.requestId) ? requests[input.requestId]! : undefined;
  if (entry === undefined) {
    throw new FactoryError('decision_request_unknown', 'No such decision request.');
  }
  const offer = entry.request.offers.find((candidate) => candidate.action === input.action);
  if (offer === undefined) {
    throw new FactoryError('decision_action_unknown', 'The request does not offer this action.');
  }
  const checked = checkPayload(offer.payload, input.payload);
  if (!checked.ok) {
    throw new FactoryError('decision_payload_invalid', checked.reason);
  }
  const repeat = entry.resolutions.find((each) => each.actor === actor && each.prior_head === input.priorHead && each.action === input.action && canonical(each.payload) === canonical(checked.payload) && each.reason === input.reason);
  if (repeat !== undefined) {
    return { resolution: repeat, receipt: true };
  }
  if (input.priorHead !== entry.head) {
    throw headConflict();
  }
  const historyOnly = entry.consumed !== null;
  const fields: Omit<WorkflowDecisionResolutionV2, 'id'> = {
    schema_version: 2, request_id: input.requestId, prior_head: input.priorHead, action: input.action, payload: checked.payload, actor, at: input.at, reason: input.reason,
    superseded: historyOnly ? null : entry.head,
  };
  const resolution = resolutionSchemaV2.parse({ ...fields, id: resolutionId(fields) }) as WorkflowDecisionResolutionV2;
  entry.resolutions.push(resolution);
  if (!historyOnly) {
    entry.head = resolution.id;
  }
  return { resolution, receipt: false };
}

// The entry's head resolution consumed: true when consumed now, false when it was already (the
// same resolution). checkpoint_conflict when the resolution is not the head, or another one was
// consumed.
export function consumeResolution(requests: DecisionRequests, requestIdValue: string, resolution: string): boolean {
  const entry = Object.hasOwn(requests, requestIdValue) ? requests[requestIdValue]! : undefined;
  if (entry?.consumed === resolution) {
    return false;
  }
  if (entry === undefined || entry.consumed !== null || entry.head !== resolution) {
    throw requestConflict();
  }
  entry.consumed = resolution;
  return true;
}

// Sibling answers applied in place beside a consumed one (src/execution/workflow-decision-continue.ts):
// each head consumed (consumeResolution's rules) and carried out, with no continuation of its own.
export function consumeInPlace(requests: DecisionRequests, members: readonly { request: string; resolution: string }[]): void {
  for (const member of members) {
    consumeResolution(requests, member.request, member.resolution);
    requests[member.request]!.continued = true;
  }
}

// The ledger with each listed entry settled (accept_risk: accepted_risk, the ledger's accept;
// must_fix: user_fix, its fix) with the note and the resolution's time, and the IDs it changed. An
// entry already settled with exactly that choice, note and time is this settlement replayed (a runner
// that ended after the ledger was written); any other entry not unsettled refuses with its reason.
export function settleItems(ledger: LedgerEntry[], items: readonly SettleItem[], note: string, at: string): { ledger: LedgerEntry[]; changed: string[] } | string {
  const decisionOf = (item: SettleItem): 'accept' | 'fix' => (item.choice === 'must_fix' ? 'fix' : 'accept');
  const changed: string[] = [];
  for (const item of items) {
    const entry = ledger.find((candidate) => candidate.id === item.id);
    const replayed = entry?.settled?.decision === decisionOf(item) && entry.settled.note === note && entry.settled.at === at;
    if (entry === undefined || (!replayed && !isUnsettled(entry))) {
      return `${item.id} is no longer unsettled.`;
    }
    if (!replayed) {
      changed.push(item.id);
    }
  }
  const choices = new Map(items.filter((item) => changed.includes(item.id)).map((item) => [item.id, decisionOf(item)]));
  return {
    changed,
    ledger: ledger.map((entry) => {
      const decision = choices.get(entry.id);
      return decision === undefined ? entry : { ...entry, status: decision === 'accept' ? 'accepted_risk' as const : 'user_fix' as const, dispute: null, settled: { decision, note, at } };
    }),
  };
}

// Whether a follow-up request still binds its applied dispute: the correction it was offered for is
// that dispute's latest answer, with the same action and payload, its consumed continuation the effect
// it names. Any other request: true.
export function followUpHolds(requests: DecisionRequests | undefined, request: WorkflowDecisionRequestV1): boolean {
  const { cause } = request;
  if (cause.kind !== 'follow_up') {
    return true;
  }
  const original = Object.values(requests ?? {}).find((entry) => entry.consumed !== null && `decision:${entry.consumed}` === cause.effect);
  const latest = original?.resolutions.at(-1);
  return original?.continued === true && latest?.id === cause.correction && canonicalSha256({ action: latest.action, payload: latest.payload }) === cause.inputs_sha256;
}

// Whether a request waits for an answer: no resolution consumed for it, and a follow-up still bound
// (followUpHolds; one a later correction of its dispute retired is answered by nobody: no hold).
export const isPending = (entry: DecisionRequestEntry, requests: DecisionRequests | undefined): boolean => entry.consumed === null && followUpHolds(requests, entry.request);

// The pending requests (isPending), in the order they were staged.
export const pendingRequests = (requests: DecisionRequests | undefined): DecisionRequestEntry[] => Object.values(requests ?? {}).filter((entry) => isPending(entry, requests));

// A request staged in the checkpoint copy's requests (stageRequest's rules, on a copy of the map), its
// stop message scrubbed: checkpoint_mismatch for a request of another run or snapshot.
export function stageIn(next: BatchState, request: WorkflowDecisionRequestV1, scrub: (text: string) => string): boolean {
  if (request.workspace !== next.workspace || request.ticket !== next.ticket || request.created_at !== next.created_at || request.snapshot_digest !== next.snapshot_digest) {
    throw stateError('checkpoint', 'mismatch');
  }
  next.decision_requests = { ...next.decision_requests };
  return stageRequest(next.decision_requests, request.stop_message === undefined ? request : { ...request, stop_message: scrub(request.stop_message) });
}

// An answer recorded in the checkpoint copy's requests (resolveRequest's rules, on a copy of the map).
export function resolveIn(next: { decision_requests?: DecisionRequests }, input: ResolutionInput): { resolution: WorkflowDecisionResolution; receipt: boolean } {
  next.decision_requests = { ...next.decision_requests };
  return resolveRequest(next.decision_requests, input);
}

// The resolution an answer exactly repeats (resolveRequest's receipt), found on a copy; undefined for
// any other answer.
export function receiptOf(requests: DecisionRequests | undefined, input: ResolutionInput): WorkflowDecisionResolution | undefined {
  try {
    const answer = resolveRequest(structuredClone(requests ?? {}), input);
    return answer.receipt ? answer.resolution : undefined;
  } catch { // an answer that is no receipt (refused, or new): none; the caller refuses it
    return undefined;
  }
}

// A decision batch (ADR 0006, decision modes, batches): the proposals of one run frozen together for
// the user's one Yes or No. urgent: a cap_reached or infrastructure_error request's proposal, alone;
// ordinary: the run's one batch of the other categories' proposals, in request-ID order. manual: an
// incompatible set, frozen to spend the run's ordinary opportunity, every member left to manual
// resolution (never answered). Each member binds the request, the head it proposes for, the exact
// proposal (action, payload, the arbiter's reason), the request's evidence and the proposing attempt
// (its number and vendor). The ID is the canonicalSha256 of the run, the snapshot, the kind, manual
// and the members. The receipt is the user's answer and its UTC time, written once: Yes with every
// member's user resolution in the same replacement; No alone (the members stay manual requests).
export const BATCH_KINDS = ['urgent', 'ordinary'] as const;
export const BATCH_ANSWERS = ['yes', 'no'] as const;
export type BatchAnswer = (typeof BATCH_ANSWERS)[number];
// The categories whose proposals go alone, before any ordinary batch.
export const URGENT_CATEGORIES: readonly DecisionCategory[] = ['cap_reached', 'infrastructure_error'];

export interface DecisionBatchMember {
  request_id: string;
  head: string | null;
  action: string;
  payload: DecisionPayload;
  reason: string;
  evidence: DecisionEvidence[];
  attempt: number;
  vendor: ArbiterVendor;
}

export interface WorkflowDecisionBatchV1 {
  schema_version: 1;
  id: string;
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  kind: (typeof BATCH_KINDS)[number];
  manual: boolean;
  members: DecisionBatchMember[];
  frozen_at: string;
  receipt: { answer: BatchAnswer; answered_at: string } | null;
}

const batchMemberSchema = z.strictObject({
  request_id: sha256, head: sha256.nullable(), action: id, payload: payloadSchema, reason: z.string(), evidence: z.array(z.strictObject({ path: id, sha256 })), attempt: z.int().min(1), vendor: z.enum(['claude', 'codex']),
});
export const batchSchema = z.strictObject({
  schema_version: z.literal(1), id: sha256, workspace: id, ticket: id, created_at: time, snapshot_digest: sha256, kind: z.enum(BATCH_KINDS), manual: z.boolean(),
  members: z.array(batchMemberSchema).min(1), frozen_at: time, receipt: z.strictObject({ answer: z.enum(BATCH_ANSWERS), answered_at: time }).nullable(),
});

// A batch's ID (the header above).
export const batchId = (batch: Omit<WorkflowDecisionBatchV1, 'id' | 'frozen_at' | 'receipt' | 'schema_version'>): string =>
  canonicalSha256(['decision_batch', batch.workspace, batch.ticket, batch.created_at, batch.snapshot_digest, batch.kind, batch.manual, batch.members]);

// What the batch transformations read and change of a checkpoint.
export interface BatchState {
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  decision_requests?: DecisionRequests;
  decision_batches?: Record<string, WorkflowDecisionBatchV1>;
}

// Whether a batch holds together against its key and the checkpoint: its ID derived and the key, of
// this run and snapshot, its members in strict request-ID order, each a request of the run; an
// urgent one has a single member.
export function batchCoherent(key: string, batch: WorkflowDecisionBatchV1, state: BatchState): boolean {
  const requests = state.decision_requests ?? {};
  return batch.id === key && batchId(batch) === key && batch.workspace === state.workspace && batch.ticket === state.ticket && batch.created_at === state.created_at
    && batch.snapshot_digest === state.snapshot_digest && (batch.kind === 'ordinary' || batch.members.length === 1)
    && batch.members.every((member, index) => Object.hasOwn(requests, member.request_id) && (index === 0 || batch.members[index - 1]!.request_id < member.request_id));
}

// The selectors a run no longer answers, or a conflicting answer: decision_batch_stale.
export const batchStale = (): FactoryError => new FactoryError('decision_batch_stale', 'The proposals changed since they were shown: show them again and answer anew.');

// A batch frozen in the checkpoint copy: true when added, false when the same batch is there (its
// time aside); checkpoint_conflict for another under its ID, a second ordinary batch of the run, or
// a second urgent batch of one request; checkpoint_malformed for one that does not hold together.
export function freezeBatch(next: BatchState, batch: WorkflowDecisionBatchV1): boolean {
  const kept = batchSchema.parse(batch) as WorkflowDecisionBatchV1;
  if (!batchCoherent(kept.id, kept, next) || kept.receipt !== null) {
    throw new FactoryError('checkpoint_malformed', 'The checkpoint is malformed.');
  }
  const batches = next.decision_batches ?? {};
  const existing = Object.hasOwn(batches, kept.id) ? batches[kept.id]! : undefined;
  if (existing !== undefined) {
    if (canonical({ ...existing, frozen_at: kept.frozen_at, receipt: null }) === canonical(kept)) {
      return false;
    }
    throw requestConflict();
  }
  const taken = Object.values(batches).some((each) => each.kind === kept.kind && (kept.kind === 'ordinary' || each.members[0]!.request_id === kept.members[0]!.request_id));
  if (taken) {
    throw requestConflict();
  }
  next.decision_batches = { ...batches, [kept.id]: kept };
  return true;
}

// The user's answer to a batch in the checkpoint copy (the header above): its receipt, and whether it
// is an exact repeat of the recorded one (nothing to write then). decision_batch_stale for a batch
// this run does not hold, a manual one, another answer than the recorded one, or a member whose
// request is gone, consumed or answered meanwhile (its head moved); a Yes whose member resolveRequest
// refuses is stale too. Yes records every member's user resolution (the reason the arbiter's,
// scrubbed by the caller, named as confirmed in this batch) before the receipt; nothing is consumed.
export function answerBatch(next: BatchState, id: string, answer: BatchAnswer, at: string, scrub: (text: string) => string): { batch: WorkflowDecisionBatchV1; repeat: boolean } {
  const batches = next.decision_batches ?? {};
  const found = Object.hasOwn(batches, id) ? structuredClone(batches[id]!) : undefined;
  if (found === undefined || found.manual || (found.receipt !== null && found.receipt.answer !== answer)) {
    throw batchStale();
  }
  if (found.receipt !== null) {
    return { batch: found, repeat: true };
  }
  const requests = next.decision_requests ?? {};
  if (!found.members.every((member) => Object.hasOwn(requests, member.request_id) && requests[member.request_id]!.consumed === null && requests[member.request_id]!.head === member.head)) {
    throw batchStale();
  }
  for (const member of answer === 'yes' ? found.members : []) {
    try {
      resolveIn(next, { requestId: member.request_id, priorHead: member.head, action: member.action, payload: member.payload, actor: 'user', at, reason: scrub(`Confirmed in decision batch ${found.id}: ${member.reason}`) });
    } catch (error) {
      throw error instanceof FactoryError ? batchStale() : error;
    }
  }
  found.receipt = { answer, answered_at: at };
  next.decision_batches = { ...batches, [found.id]: found };
  return { batch: found, repeat: false };
}

// The user resolution a Yes recorded for a member: the head's, when it is the confirmed answer.
export function confirmedResolution(batch: WorkflowDecisionBatchV1, member: DecisionBatchMember, requests: DecisionRequests | undefined): WorkflowDecisionResolution | undefined {
  const entry = requests?.[member.request_id];
  const resolution = entry?.resolutions.find((each) => each.actor === 'user' && each.prior_head === member.head && each.action === member.action && each.reason.includes(batch.id));
  // A resolution keeps its payload as the offer takes it (resolveRequest: an array in the offer's order); the member, as proposed.
  const offer = entry?.request.offers.find((each) => each.action === member.action);
  const checked = offer === undefined ? undefined : checkPayload(offer.payload, member.payload);
  return batch.receipt?.answer === 'yes' && resolution !== undefined && checked?.ok === true && canonical(resolution.payload) === canonical(checked.payload) ? resolution : undefined;
}

// Whether a continuation key is a confirmed Yes's member's (decision:<its confirmed resolution>) whose
// request is not carried out yet: the batch's replay applies it (src/execution/workflow-confirmation.ts's
// replayConfirmed), never the pickup of open continuations, which would drop it before it is applied.
export const confirmedMemberKey = (checkpoint: { decision_batches?: Record<string, WorkflowDecisionBatchV1>; decision_requests?: DecisionRequests }, key: string): boolean =>
  Object.values(checkpoint.decision_batches ?? {}).some((batch) => batch.members.some((member) => {
    const resolution = confirmedResolution(batch, member, checkpoint.decision_requests);
    return resolution !== undefined && key === `decision:${resolution.id}` && checkpoint.decision_requests?.[member.request_id]?.continued === false;
  }));

// Whether each evidence file still has its recorded bytes: under the job's folder, through
// directories of its own (no symbolic link), a regular file of a single link opened without following
// one, whose SHA-256 is the recorded one. Never throws.
export async function evidenceIntact(jobDir: string, evidence: readonly DecisionEvidence[]): Promise<boolean> {
  for (const item of evidence) {
    if (!insideJob(item.path) || !(await intact(jobDir, item))) {
      return false;
    }
  }
  return true;
}

async function intact(jobDir: string, item: DecisionEvidence): Promise<boolean> {
  try {
    let dir = jobDir;
    for (const part of ['', ...item.path.split('/').slice(0, -1)]) {
      dir = part === '' ? dir : join(dir, part);
      const found = await lstat(dir);
      if (found.isSymbolicLink() || !found.isDirectory()) {
        return false;
      }
    }
    return (await readOwnEvidence(join(jobDir, item.path)))?.sha256 === item.sha256;
  } catch { // missing, linked or unreadable: the evidence changed, so the request no longer holds
    return false;
  }
}

// The arbiter's records, kept in the checkpoint beside the requests (the rules that fill them:
// src/workflow-arbiter.ts). What a waived finding is about, as the arbiter assesses it.
export const CONCERNS = ['review', 'floor', 'tests', 'build', 'security', 'data_loss', 'push', 'unknown'] as const;
// A reason of the arbiter (its reply's and each assessment's), at most, in UTF-16 code units.
export const MAX_ARBITER_REASON = 1000;
// Attempts per request, interruptions, timeouts and refusals included.
export const MAX_ARBITRATION_ATTEMPTS = 2;
export const ARBITER_VENDORS = ['claude', 'codex'] as const;
export type ArbiterVendor = (typeof ARBITER_VENDORS)[number];

// One assessment of a waived finding, as the arbiter's reply gives it.
export interface WaiverAssessment {
  id: string;
  narrowing: boolean;
  reason: string;
  concern: (typeof CONCERNS)[number];
}

// The arbiter's reply: one exact offered action with its payload, or a decline; its reason; one
// assessment per waived finding (none when nothing is waived).
export interface ArbiterReply {
  decision: 'resolve' | 'decline';
  action: string | null;
  payload: DecisionPayload;
  reason: string;
  assessments: WaiverAssessment[];
}

// The outcome of one attempt: running while the provider works; candidate (a reply the rules took,
// saved, to be published as the arbiter's resolution: resolved once it is, in the same write), proposed
// (a proposal the user confirms), declined, held (the rules refused the reply, or the facts changed
// before it was published), invalid (no valid reply), refused (the launch refused:
// sandbox_unavailable, arbiter_vendor_unavailable), timeout, interrupted (cancelled, or the runner
// ended), stale (the head, run or evidence changed meanwhile, or the user answered).
export const ATTEMPT_OUTCOMES = ['running', 'candidate', 'resolved', 'proposed', 'declined', 'held', 'invalid', 'refused', 'timeout', 'interrupted', 'stale'] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

// What an attempt cost: Claude's USD or Codex's input plus output tokens; null when unknown.
export type ArbiterUsage = { claude_usd: number } | { codex_tokens: number } | null;

// An attempt's receipt: the run, request, snapshot, head and vendor it was launched for.
export interface ArbitrationReceipt {
  created_at: string;
  request_id: string;
  snapshot_digest: string;
  head: string | null;
  vendor: ArbiterVendor;
}

export interface ArbitrationAttemptV1 {
  n: number;
  version: number;
  receipt: ArbitrationReceipt;
  model: string | null;
  effort: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: AttemptOutcome;
  // The validated reply (its reasons redacted), kept to be published once; null without one.
  candidate: ArbiterReply | null;
  // Why it ended so (redacted, at most MAX_ARBITER_REASON characters).
  reason: string;
  usage: ArbiterUsage;
  // The resolution the candidate became (resolved), else null.
  resolution: string | null;
}

export interface ArbitrationRecordV1 {
  schema_version: 1;
  request_id: string;
  attempts: ArbitrationAttemptV1[];
}

// The channels of a notice and their status: pending until sent, failed, sent, or off (the
// workspace's notify setting is off).
export const NOTICE_CHANNELS = ['desktop', 'ntfy'] as const;
export type NoticeChannel = (typeof NOTICE_CHANNELS)[number];
export const CHANNEL_STATUSES = ['pending', 'sent', 'failed', 'off'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

// The arbiter's notice of a resolution, committed with it: what it decided and waived, the job's
// iteration it was made in, and the status of its event (appended once the waived findings are in
// the ledger and the event in the log) and its notification's channels.
export interface WorkflowArbitrationNoticeV1 {
  schema_version: 1;
  resolution_id: string;
  request_id: string;
  workspace: string;
  ticket: string;
  category: string;
  action: string;
  waived_ids: string[];
  reason: string;
  at: string;
  iteration: number;
  // Each waived ID's ledger entry, once the ledger records it (a gate item's new or settled entry: what
  // sf settle names); absent before.
  ledger_ids?: Record<string, string>;
  event: 'pending' | 'appended';
  channels: Record<NoticeChannel, ChannelStatus>;
}

const settleItemSchema = z.strictObject({ id, choice: z.enum(SETTLE_CHOICES) });
// Each assessment gives its own reason (the waived finding's risk record carries it): never blank.
const assessmentSchema = z.strictObject({ id, narrowing: z.boolean(), reason: z.string().max(MAX_ARBITER_REASON).refine((reason) => reason.trim() !== '', 'Each assessment gives a reason.'), concern: z.enum(CONCERNS) });
export const arbiterReplyShape = z.strictObject({
  // payload: null, a settlement, or a nonempty selection of comment IDs (select_comments).
  decision: z.enum(['resolve', 'decline']), action: id.nullable(), payload: z.union([z.array(settleItemSchema), ids.min(1)]).nullable(), reason: z.string().max(MAX_ARBITER_REASON), assessments: z.array(assessmentSchema),
});
const usageSchema = z.union([z.strictObject({ claude_usd: z.number().min(0) }), z.strictObject({ codex_tokens: z.int().min(0) }), z.null()]);
export const arbitrationRecordSchema = z.strictObject({
  schema_version: z.literal(1), request_id: sha256,
  attempts: z.array(z.strictObject({
    n: z.int().min(1).max(MAX_ARBITRATION_ATTEMPTS), version: z.int().min(1),
    receipt: z.strictObject({ created_at: time, request_id: sha256, snapshot_digest: sha256, head: sha256.nullable(), vendor: z.enum(ARBITER_VENDORS) }),
    model: z.string().nullable(), effort: z.string().nullable(), started_at: time, ended_at: time.nullable(), outcome: z.enum(ATTEMPT_OUTCOMES),
    candidate: arbiterReplyShape.nullable(), reason: z.string().max(MAX_ARBITER_REASON), usage: usageSchema, resolution: sha256.nullable(),
  })).max(MAX_ARBITRATION_ATTEMPTS),
});
export const arbitrationNoticeSchema = z.strictObject({
  schema_version: z.literal(1), resolution_id: sha256, request_id: sha256, workspace: id, ticket: id, category: z.enum(DECISION_CATEGORIES), action: id,
  waived_ids: ids, reason: z.string().max(MAX_ARBITER_REASON), at: time, iteration: count, ledger_ids: z.record(id, z.string().regex(/^R[1-9]\d{0,5}$/)).optional(), event: z.enum(['pending', 'appended']),
  channels: z.strictObject({ desktop: z.enum(CHANNEL_STATUSES), ntfy: z.enum(CHANNEL_STATUSES) }),
});
