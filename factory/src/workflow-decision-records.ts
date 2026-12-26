// The run's checkpoint stores decision requests, resolutions and evidence references.
// Requests must never contain raw streams, prompts or credentials.
// See ADR 0006, Decision modes, batches and the arbiter.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readOwnEvidence } from './decision-settings.js';
import { FactoryError } from './errors.js';
import type { LedgerEntry } from './ledger.js';
import { checkPayload, DECISION_CATEGORIES, type DecisionCategory, type DecisionPayload, type Offer, SETTLE_CHOICES, type SettleItem } from './workflow-decision-policy.js';
import { DECISION_MODES } from './workflow-schema.js';
import { canonical, canonicalSha256, SHA256, stateError } from './workflow-snapshot.js';

// Limit for a user reason before redaction, in UTF-16 code units.
export const MAX_REASON = 2000;

export const CAP_CODES = ['edge_cap', 'iteration_cap', 'cost_cap', 'review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
export const REVIEW_CAP_CODES = ['review_churn', 'iteration_limit', 'gate_rounds', 'gate_budget'] as const;
export const DISPUTE_CODES = ['escalated', 'review_disputed'] as const;
// A dispute can settle these ledger statuses. A review-stop Accept can waive them.
export const UNSETTLED_STATUSES = ['open', 'contested', 'escalated'] as const;
export const isUnsettled = (entry: Pick<LedgerEntry, 'status'>): boolean => (UNSETTLED_STATUSES as readonly string[]).includes(entry.status);
export const INFRASTRUCTURE_CODES = ['tests_unavailable', 'e2e_unavailable', 'effect_conflicting', 'effect_unavailable', 'execution_error', 'sandbox_unavailable'] as const;
export const SANDBOX_REFUSAL_REASONS = ['sandbox_disabled', 'unsupported_host', 'bwrap_missing', 'seccomp_missing', 'scratch_unsafe', 'mount_unsafe', 'startup_failed'] as const;
// Guarded command and builtin refusals require a prelaunch proof record.
export const GUARDED_CAUSE_CODES = ['command_sandbox_unavailable', 'builtin_unavailable'] as const;
export const COMMAND_REFUSAL_REASONS = [
  'credentials_pending', 'lock_unsupported', 'ports_unsupported', 'unsupported_host', 'bwrap_missing', 'watched_path_unsafe', 'scratch_unsafe', 'mount_unsafe',
  'preparation_failed', 'startup_failed', 'deadline_before_start',
] as const;
export const BUILTIN_REFUSAL_REASONS = ['alias_unregistered', 'capability_missing', 'input_invalid', 'recovery_unverified'] as const;
export type GuardedRefusalReason = (typeof COMMAND_REFUSAL_REASONS)[number] | (typeof BUILTIN_REFUSAL_REASONS)[number];

// The simplification digest covers the saved list. A last-review cause binds the checkpoint
// attempt and the job-relative path and digest of its result.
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

// A correction ID, the consumed continuation's decision:<resolution ID> key, and the digest
// of the correction's action and payload. The only offer is rerun_review.
export interface FollowUpCause {
  kind: 'follow_up';
  correction: string;
  effect: string;
  inputs_sha256: string;
}

// A hook failure binds its receipt by key and digest. Its request offers Stop alone.
export const HOOK_CAUSE_CODE = 'hook_failed';

export interface DecisionOrigin {
  step_id: string;
  // Null means the step stopped before an attempt began.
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
  // Code of the original stop, reused if recovery has to publish decision_requested.
  stop_code: string;
  // Redacted before storage. Used to restore the native stop.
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
  // Null until the answer is taken for continuation.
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

export function requestId(request: Pick<WorkflowDecisionRequestV1, 'workspace' | 'ticket' | 'created_at' | 'snapshot_digest' | 'origin' | 'cause'>): string {
  return canonicalSha256([request.workspace, request.ticket, request.created_at, request.snapshot_digest, request.origin, request.cause]);
}

// Include the version marker for v2. Untagged v1 resolutions keep their original IDs.
export function resolutionId(resolution: Omit<WorkflowDecisionResolutionV1, 'id'> | Omit<WorkflowDecisionResolutionV2, 'id'>): string {
  const { request_id, prior_head, action, payload, actor, at, reason, superseded } = resolution;
  const fields = { request_id, prior_head, action, payload, actor, at, reason, superseded };
  return canonicalSha256('schema_version' in resolution ? { schema_version: resolution.schema_version, ...fields } : fields);
}

// Check the relative path syntax. evidenceIntact checks the filesystem too.
export const insideJob = (path: string): boolean => path !== '' && !path.startsWith('~') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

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
export const headConflict = (): FactoryError => new FactoryError('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.');

// Republishing the same request keeps the original requested_at.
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

// The caller must redact the reason first. A null priorHead means the request was unanswered.
export interface ResolutionInput {
  requestId: string;
  priorHead: string | null;
  action: string;
  payload: unknown;
  actor: string;
  at: string;
  reason: string;
}

// The caller authorizes the actor. Look up a repeat before checking the head so a retry can
// recover its receipt after the head moves. After consumption, corrections only add history.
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

// Mark sibling answers consumed and continued together. Any work left belongs to the lead answer.
export function consumeInPlace(requests: DecisionRequests, members: readonly { request: string; resolution: string }[]): void {
  for (const member of members) {
    consumeResolution(requests, member.request, member.resolution);
    requests[member.request]!.continued = true;
  }
}

// Match choice, note and time to recognize a replay after a crash between the ledger write
// and the checkpoint update.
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

// A later correction retires a follow-up for the earlier correction.
export function followUpHolds(requests: DecisionRequests | undefined, request: WorkflowDecisionRequestV1): boolean {
  const { cause } = request;
  if (cause.kind !== 'follow_up') {
    return true;
  }
  const original = Object.values(requests ?? {}).find((entry) => entry.consumed !== null && `decision:${entry.consumed}` === cause.effect);
  const latest = original?.resolutions.at(-1);
  return original?.continued === true && latest?.id === cause.correction && canonicalSha256({ action: latest.action, payload: latest.payload }) === cause.inputs_sha256;
}

export const isPending = (entry: DecisionRequestEntry, requests: DecisionRequests | undefined): boolean => entry.consumed === null && followUpHolds(requests, entry.request);

export const pendingRequests = (requests: DecisionRequests | undefined): DecisionRequestEntry[] => Object.values(requests ?? {}).filter((entry) => isPending(entry, requests));

export function stageIn(next: BatchState, request: WorkflowDecisionRequestV1, scrub: (text: string) => string): boolean {
  if (request.workspace !== next.workspace || request.ticket !== next.ticket || request.created_at !== next.created_at || request.snapshot_digest !== next.snapshot_digest) {
    throw stateError('checkpoint', 'mismatch');
  }
  next.decision_requests = { ...next.decision_requests };
  return stageRequest(next.decision_requests, request.stop_message === undefined ? request : { ...request, stop_message: scrub(request.stop_message) });
}

export function resolveIn(next: { decision_requests?: DecisionRequests }, input: ResolutionInput): { resolution: WorkflowDecisionResolution; receipt: boolean } {
  next.decision_requests = { ...next.decision_requests };
  return resolveRequest(next.decision_requests, input);
}

// Look up a receipt on a deep copy so a new answer cannot change the saved request.
// Never throws. A new or refused answer returns undefined.
export function receiptOf(requests: DecisionRequests | undefined, input: ResolutionInput): WorkflowDecisionResolution | undefined {
  try {
    const answer = resolveRequest(structuredClone(requests ?? {}), input);
    return answer.receipt ? answer.resolution : undefined;
  } catch { // an invalid answer or a head conflict cannot return a receipt
    return undefined;
  }
}

// Incompatible proposals are frozen as manual so the user can answer each request separately.
// A manual ordinary batch uses the run's one ordinary batch.
// Freeze and answer under the checkpoint store's atomic write.
export const BATCH_KINDS = ['urgent', 'ordinary'] as const;
export const BATCH_ANSWERS = ['yes', 'no'] as const;
export type BatchAnswer = (typeof BATCH_ANSWERS)[number];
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

export const batchId = (batch: Omit<WorkflowDecisionBatchV1, 'id' | 'frozen_at' | 'receipt' | 'schema_version'>): string =>
  canonicalSha256(['decision_batch', batch.workspace, batch.ticket, batch.created_at, batch.snapshot_digest, batch.kind, batch.manual, batch.members]);

export interface BatchState {
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  decision_requests?: DecisionRequests;
  decision_batches?: Record<string, WorkflowDecisionBatchV1>;
}

export function batchCoherent(key: string, batch: WorkflowDecisionBatchV1, state: BatchState): boolean {
  const requests = state.decision_requests ?? {};
  return batch.id === key && batchId(batch) === key && batch.workspace === state.workspace && batch.ticket === state.ticket && batch.created_at === state.created_at
    && batch.snapshot_digest === state.snapshot_digest && (batch.kind === 'ordinary' || batch.members.length === 1)
    && batch.members.every((member, index) => Object.hasOwn(requests, member.request_id) && (index === 0 || batch.members[index - 1]!.request_id < member.request_id));
}

export const batchStale = (): FactoryError => new FactoryError('decision_batch_stale', 'The proposals changed since they were shown: show them again and answer anew.');

// Allow one ordinary batch per run and one urgent batch per request.
// A repeat keeps the original freeze time and receipt.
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

// Commit Yes and all member resolutions together. No saves only the receipt.
// Consuming the resolutions is a separate step, so recovery can replay a recorded Yes.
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

// Find the recorded confirmation in the resolution history. Check the head separately.
export function confirmedResolution(batch: WorkflowDecisionBatchV1, member: DecisionBatchMember, requests: DecisionRequests | undefined): WorkflowDecisionResolution | undefined {
  const entry = requests?.[member.request_id];
  const resolution = entry?.resolutions.find((each) => each.actor === 'user' && each.prior_head === member.head && each.action === member.action && each.reason.includes(batch.id));
  // Put the proposed payload in the offer's order to match the saved resolution.
  const offer = entry?.request.offers.find((each) => each.action === member.action);
  const checked = offer === undefined ? undefined : checkPayload(offer.payload, member.payload);
  return batch.receipt?.answer === 'yes' && resolution !== undefined && checked?.ok === true && canonical(resolution.payload) === canonical(checked.payload) ? resolution : undefined;
}

// Identify a confirmed batch member whose request is still awaiting continuation.
// Generic pickup could drop its continuation before application if it has no journal.
export const confirmedMemberKey = (checkpoint: { decision_batches?: Record<string, WorkflowDecisionBatchV1>; decision_requests?: DecisionRequests }, key: string): boolean =>
  Object.values(checkpoint.decision_batches ?? {}).some((batch) => batch.members.some((member) => {
    const resolution = confirmedResolution(batch, member, checkpoint.decision_requests);
    return resolution !== undefined && key === `decision:${resolution.id}` && checkpoint.decision_requests?.[member.request_id]?.continued === false;
  }));

// Require real directories and a single-link regular file opened without following symlinks.
// Never throws. Missing, unsafe, unreadable or changed evidence returns false.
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
  } catch { // missing, linked or unreadable evidence cannot verify
    return false;
  }
}

export const CONCERNS = ['review', 'floor', 'tests', 'build', 'security', 'data_loss', 'push', 'unknown'] as const;
// Reason limit in UTF-16 code units.
export const MAX_ARBITER_REASON = 1000;
// Interruptions, timeouts and refusals count toward this per-request limit.
export const MAX_ARBITRATION_ATTEMPTS = 2;
export const ARBITER_VENDORS = ['claude', 'codex'] as const;
export type ArbiterVendor = (typeof ARBITER_VENDORS)[number];

export interface WaiverAssessment {
  id: string;
  narrowing: boolean;
  reason: string;
  concern: (typeof CONCERNS)[number];
}

export interface ArbiterReply {
  decision: 'resolve' | 'decline';
  action: string | null;
  payload: DecisionPayload;
  reason: string;
  assessments: WaiverAssessment[];
}

// A candidate awaits publication as an arbiter resolution. A proposal awaits user confirmation.
// Held means policy or a recheck blocked the reply.
// Stale means the request was answered or its basis for arbitration could not be verified.
export const ATTEMPT_OUTCOMES = ['running', 'candidate', 'resolved', 'proposed', 'declined', 'held', 'invalid', 'refused', 'timeout', 'interrupted', 'stale'] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

// Claude USD or Codex input plus output tokens. Null means unknown.
export type ArbiterUsage = { claude_usd: number } | { codex_tokens: number } | null;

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
  // Validated reply with redacted reasons.
  candidate: ArbiterReply | null;
  reason: string;
  usage: ArbiterUsage;
  resolution: string | null;
}

export interface ArbitrationRecordV1 {
  schema_version: 1;
  request_id: string;
  attempts: ArbitrationAttemptV1[];
}

export const NOTICE_CHANNELS = ['desktop', 'ntfy'] as const;
export type NoticeChannel = (typeof NOTICE_CHANNELS)[number];
// Off means the workspace disables notices or the channel was skipped.
export const CHANNEL_STATUSES = ['pending', 'sent', 'failed', 'off'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

// Save the notice with the resolution. Mark its event appended after recording waived risks
// in the ledger and appending the event to the log.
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
  // Maps waived IDs to ledger IDs used by sf settle.
  ledger_ids?: Record<string, string>;
  event: 'pending' | 'appended';
  channels: Record<NoticeChannel, ChannelStatus>;
}

const settleItemSchema = z.strictObject({ id, choice: z.enum(SETTLE_CHOICES) });
// The risk record uses this finding's own reason.
const assessmentSchema = z.strictObject({ id, narrowing: z.boolean(), reason: z.string().max(MAX_ARBITER_REASON).refine((reason) => reason.trim() !== '', 'Each assessment gives a reason.'), concern: z.enum(CONCERNS) });
export const arbiterReplyShape = z.strictObject({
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
