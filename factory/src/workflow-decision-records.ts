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
// the request, the head the user saw (prior_head), the action and its payload, the actor (only the
// trusted user), the UTC time, the redacted reason and the resolution it superseded; its ID is the
// canonicalSha256 of those fields. One answer wins per head: an answer naming a head that is no
// longer the head is a conflict and changes nothing. An exact repeat (same head, action, payload and
// reason) returns the recorded resolution as its receipt. A correction before consumption replaces
// the head; after consumption it is kept as history only, the head and the continuation unchanged.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readOwnEvidence } from './decision-settings.js';
import { FactoryError } from './errors.js';
import type { LedgerEntry } from './ledger.js';
import { checkPayload, DECISION_CATEGORIES, type DecisionCategory, type DecisionPayload, type Offer, SETTLE_CHOICES, type SettleItem } from './workflow-decision-policy.js';
import { DECISION_MODES } from './workflow-schema.js';
import { canonical, canonicalSha256, SHA256 } from './workflow-snapshot.js';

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
// conflicting or unavailable, an execution error.
export const INFRASTRUCTURE_CODES = ['tests_unavailable', 'e2e_unavailable', 'effect_conflicting', 'effect_unavailable', 'execution_error'] as const;

// Why a request was made, by category: a cap's frozen limit and the count or usage that reached
// it, with the exact findings an Accept waives; the simplification pass's attempt, its saved
// suggestions (their count and the canonicalSha256 of the list) and the findings a Skip waives; the
// ledger IDs under dispute; the infrastructure stop.
export type DecisionCause =
  | { kind: 'cap'; code: (typeof CAP_CODES)[number]; limit: number; used: number; waived_ids: string[] }
  | { kind: 'simplify'; attempt: string; suggestions: number; suggestions_sha256: string; waived_ids: string[] }
  | { kind: 'dispute'; code: (typeof DISPUTE_CODES)[number]; ledger_ids: string[] }
  | { kind: 'infrastructure'; code: (typeof INFRASTRUCTURE_CODES)[number] };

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

export interface DecisionRequestEntry {
  request: WorkflowDecisionRequestV1;
  head: string | null;
  consumed: string | null;
  resolutions: WorkflowDecisionResolutionV1[];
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
  z.strictObject({ kind: z.literal('cap'), code: z.enum(CAP_CODES), limit: z.number().min(0), used: z.number().min(0), waived_ids: ids }),
  z.strictObject({ kind: z.literal('simplify'), attempt: id, suggestions: count, suggestions_sha256: sha256, waived_ids: ids }),
  z.strictObject({ kind: z.literal('dispute'), code: z.enum(DISPUTE_CODES), ledger_ids: ids.min(1) }),
  z.strictObject({ kind: z.literal('infrastructure'), code: z.enum(INFRASTRUCTURE_CODES) }),
]);
const payloadSpecSchema = z.union([
  z.strictObject({ type: z.literal('null') }),
  z.strictObject({ type: z.literal('array'), required_ids: ids.min(1), choices: z.array(z.enum(SETTLE_CHOICES)).min(1) }),
]);
const offerSchema = z.strictObject({ action: id, handler: id, payload: payloadSpecSchema });
const originSchema = z.strictObject({ step_id: id, attempt: attemptOrNull, iterations: count });
export const requestSchema = z.strictObject({
  schema_version: z.literal(1), id: sha256, workspace: id, ticket: id, created_at: time, snapshot_digest: sha256,
  category: z.enum(DECISION_CATEGORIES), binding: id, mode: z.enum(DECISION_MODES),
  origin: originSchema, cause: causeSchema, offers: z.array(offerSchema).min(1), evidence: z.array(z.strictObject({ path: id, sha256 })), requested_at: time, stop_code: id, stop_message: z.string().optional(),
});
const payloadSchema = z.union([z.null(), z.array(z.strictObject({ id, choice: z.enum(SETTLE_CHOICES) })).min(1)]);
export const resolutionSchema = z.strictObject({
  id: sha256, request_id: sha256, prior_head: sha256.nullable(), action: id, payload: payloadSchema, actor: z.literal('user'), at: time, reason: z.string(), superseded: sha256.nullable(),
});
export const entrySchema = z.strictObject({ request: requestSchema, head: sha256.nullable(), consumed: sha256.nullable(), resolutions: z.array(resolutionSchema), continued: z.boolean() });

// A request's ID (the file's header).
export function requestId(request: Pick<WorkflowDecisionRequestV1, 'workspace' | 'ticket' | 'created_at' | 'snapshot_digest' | 'origin' | 'cause'>): string {
  return canonicalSha256([request.workspace, request.ticket, request.created_at, request.snapshot_digest, request.origin, request.cause]);
}

// A resolution's ID: the canonicalSha256 of every field but the ID.
export function resolutionId(resolution: Omit<WorkflowDecisionResolutionV1, 'id'>): string {
  const { request_id, prior_head, action, payload, actor, at, reason, superseded } = resolution;
  return canonicalSha256({ request_id, prior_head, action, payload, actor, at, reason, superseded });
}

// A path relative to the job's folder that stays in it (src/workflow-checkpoint-schema.ts's
// safeArtifactPath's rule, repeated to keep the schemas apart).
const insideJob = (path: string): boolean => path !== '' && !path.startsWith('~') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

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

// The user's answer recorded in the entry (the file's header): the resolution and whether it is a
// receipt of one recorded already. decision_authority_required for any actor but the trusted user;
// decision_request_unknown, decision_action_unknown and decision_payload_invalid for an answer that
// does not fit the request; decision_head_conflict when the head moved.
export function resolveRequest(requests: DecisionRequests, input: ResolutionInput): { resolution: WorkflowDecisionResolutionV1; receipt: boolean } {
  if (input.actor !== 'user') {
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
  const repeat = entry.resolutions.find((each) => each.prior_head === input.priorHead && each.action === input.action && canonical(each.payload) === canonical(checked.payload) && each.reason === input.reason);
  if (repeat !== undefined) {
    return { resolution: repeat, receipt: true };
  }
  if (input.priorHead !== entry.head) {
    throw new FactoryError('decision_head_conflict', 'The decision request was answered meanwhile; list it again and answer its current head.');
  }
  const historyOnly = entry.consumed !== null;
  const fields: Omit<WorkflowDecisionResolutionV1, 'id'> = {
    request_id: input.requestId, prior_head: input.priorHead, action: input.action, payload: checked.payload, actor: 'user', at: input.at, reason: input.reason,
    superseded: historyOnly ? null : entry.head,
  };
  const resolution = resolutionSchema.parse({ id: resolutionId(fields), ...fields }) as WorkflowDecisionResolutionV1;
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

// The pending requests: those no resolution was consumed for, in the order they were staged.
export const pendingRequests = (requests: DecisionRequests | undefined): DecisionRequestEntry[] => Object.values(requests ?? {}).filter((entry) => entry.consumed === null);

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
