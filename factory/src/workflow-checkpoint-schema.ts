// workflow.checkpoint.json records progress against the job's frozen snapshot (ADR 0006).
// Keep credentials, prompts, transcripts and absolute paths out of this file.
// The store scrubs findings and clears the line when it withholds a path.
// Record Git effect intent before the write and the receipt after it. If the receipt is
// missing after a crash, probe the repository before repeating a potentially completed write.
import { z } from 'zod';
import { MAX_SUMMARY_CHARS } from './last-review.js';
import type { DeliveryResultRef } from './review-result-store.js';
import { BASELINE_DISPOSITIONS, type E2eBaselineDisposition } from './e2e-baseline-report.js';
import { ATTEMPT_ID, attemptId as newAttemptId, DELIVERY_STEPS, type DeliveryStep, RESULT_SEVERITIES, RESULT_STATUSES, RESULT_STEPS, type ResultStep } from './review-results.js';
import type { CommandSource } from './test-command.js';
import type { LimitProvider } from './usage-limit.js';
import type { WorkflowContext, WorkflowDecision, WorkflowPosition, WorkflowResult } from './workflow-evaluator.js';
import {
  type ArbitrationRecordV1, arbitrationNoticeSchema, arbitrationRecordSchema, batchCoherent, batchSchema, type DecisionRequests, entryCoherent, entrySchema, type WorkflowArbitrationNoticeV1,
  type WorkflowDecisionBatchV1,
} from './workflow-decision-records.js';
import type { ChildAttempts, ParallelCompletion, ParallelPlan } from './workflow-parallel.js';
import { COMMAND_KINDS, place } from './workflow-graph.js';
import { CAP_SETTINGS, isGroup } from './workflow-schema.js';
import { FactoryError } from './errors.js';
import { canonical, canonicalSha256, isRecord, SHA256, stateError, type VerifiedSnapshot } from './workflow-snapshot.js';
import { type ContinuationIntent, intentSchema as journalSchema } from './workflow-continuation-journal.js';
import { type HookReceiptV1, hookReceiptSchema, hooksCoherent, type HookStagedResult, resultEvidenceSchema } from './workflow-hook-checkpoint.js';
import { budgetEventId, type BudgetWarning, budgetWarningSchema, USAGE_OF } from './workflow-budget.js';

export const CHECKPOINT_FILE = 'workflow.checkpoint.json';

// Claude usage is SDK USD. Codex counts input plus output tokens.
export type UsageKey = LimitProvider;
// A missing or null reading of an expected provider leaves its total incomplete.
export type Usage = Partial<Record<UsageKey, number | null>>;

export interface SessionReference {
  provider: LimitProvider;
  sourceStepId: string;
  // Opaque handle issued by the provider.
  reference: string;
}

// The result path is relative to the job folder. The digest covers the exact bytes
// read when the adapter result was bound.
export type BoundResultRef = DeliveryResultRef & { step: ResultStep | DeliveryStep; iteration: number; sha256: string };

// Accept targets the adapter's attempt ID, which can belong to a joined child.
export interface AcceptRecord {
  at: string;
  code: string;
  targetAttempt: string;
}

// The last session launched for a visit of a workspace's own step. Its ID is chosen before the
// launch, and its result stands in the folder of the iteration it read (zero before the first change).
export interface OwnLaunch {
  session: string;
  iteration: number;
}

// The text is redacted. It is empty when the person wrote no words.
export interface CapAnswer {
  answer: 'yes' | 'no';
  text: string;
}

export interface AttemptRecord {
  stepId: string;
  startedAt: string;
  usageKeys: UsageKey[];
  disposition: 'active' | 'interrupted' | 'completed';
  // Paths are relative to the job folder.
  artifacts: string[];
  adapterAttempt?: string;
  resultRef?: BoundResultRef;
  // The bound result of the marked launch is a judgement, which asks for changes.
  judged?: true;
  // The original passing run of a reused check.
  sourceRef?: CommandSource;
  accept?: AcceptRecord;
  // When the launch passed budget admission.
  // With admitted_turn, this is the Implementer turn's start.
  admitted_at?: string;
  // The Implementer turn ID stamped at dequeue.
  admitted_turn?: string;
  // Written with the admission of an own step's session. Only that session can answer for this visit.
  own_launch?: OwnLaunch;
  // A person's answer when this visit's failure edge had used its cap. Written with the route that it
  // chose. The visit's own result stays the failure.
  cap_answer?: CapAnswer;
  // IDs of sessions already charged to usage.
  settled_sessions?: string[];
  // Compared against the frozen delivery target.
  e2eBaseline?: E2eBaselineRecord;
  // Keep these three fields so old rebase conflict checkpoints load.
  // conflict_record holds the digest of the rollback record.
  conflict_record?: { sha256: string };
  // iteration comes from the Implementer turn. iterations is the checkpoint's workflow counter.
  turn_stamp?: TurnStamp;
  // Proof that the sandbox refused the turn before the provider started.
  turn_refusal?: TurnRefusal;
  // Record before launch to bind the review to this tree.
  design_tree?: string;
  // Written at completion if frozen policy requires review.
  design_proof?: DesignProofV1;
}

// Null tree or result means that input could not be bound. Only unavailable allows either.
// Bind the original publication. The outcome accounts for after hooks and must pass for delivery.
export interface DesignProofV1 {
  version: 1;
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  iteration: number;
  step: string;
  attempt: string;
  tree: string | null;
  result: BoundResultRef | null;
  outcome: 'pass' | 'findings' | 'unavailable';
}

// On old runs, classic marks a result whose attempt is outside the checkpoint.
export interface DeliveredCommit {
  result: BoundResultRef;
  oid: string;
  classic?: true;
}

export interface TurnRefusal {
  path: string;
  sha256: string;
  turn: string;
  attempt: string;
  snapshot_digest: string;
  iterations: number;
}

export interface TurnStamp {
  role: 'rebase';
  turn: string;
  at: string;
  iteration: number;
  iterations: number;
}

// The evidence path is relative to the job folder. If the file could not be kept
// or read back, both path and digest are null and the comparison proves nothing.
export interface E2eBaselineRecord {
  disposition: E2eBaselineDisposition;
  target_commit: string;
  path: string | null;
  sha256: string | null;
}

export interface JoinRecord {
  plan: ParallelPlan;
  childAttempts: ChildAttempts;
  completions: ParallelCompletion[];
}

// Saved pin reasons kept so old runs can be read.
export const SUPERSEDED = ['quick_fix', 'move', 'delivery', 'command'] as const;
export type Superseded = (typeof SUPERSEDED)[number];

export interface DecisionEntry {
  id: string;
  decision: WorkflowDecision;
}

export interface EffectIntent {
  key: string;
  stepId: string;
  attempt: string;
  targetRef: string;
  // For a push, the commit being pushed.
  inputCommit: string;
  // For a commit, binds the reviewed tree, target commit and message digest.
  inputDigest: string;
  kind: 'commit' | 'push';
  // Digest of the remote's credential-free identity. Null for a commit.
  remoteBinding: string | null;
}

export type EffectReceipt = EffectIntent & { commit: string };

export type EffectProof = { kind: 'present'; receipt: EffectReceipt } | { kind: 'absent' | 'conflicting' | 'unavailable' };

export interface EffectRecord {
  intent: EffectIntent;
  receipt?: EffectReceipt;
  proof?: EffectProof;
}

export interface WorkflowCheckpointV1 {
  schema_version: 1;
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  position: Pick<WorkflowPosition, 'stepId' | 'attempt'>;
  counters: Pick<WorkflowPosition, 'iterations' | 'edgeUses'>;
  context: Pick<WorkflowContext, 'facts' | 'edgeCapSettings' | 'providerLimit'>;
  usage: WorkflowContext['usage'];
  results: Record<string, WorkflowResult>;
  // Keep allocation order so session writes can identify the latest attempt.
  attempts: Record<string, AttemptRecord>;
  decisions: { pending: DecisionEntry | null; last: DecisionEntry | null; applied: string[] };
  // One record per attempt, in order.
  effects: Record<string, EffectRecord[]>;
  // Keep the latest handle per provider and step. Earlier attempts cannot replace it.
  sessions: Partial<Record<LimitProvider, Record<string, { attempt: string; reference: string }>>>;
  joins?: Record<string, JoinRecord>;
  // Saved pin also recorded in job.json for old runs.
  superseded?: Superseded;
  // Absent means no requests.
  decision_requests?: DecisionRequests;
  // Keys are decision:<resolution ID> or command:<kind>:<attempt>. Absent means none.
  continuations?: Record<string, ContinuationRecord>;
  // Absent means no arbitration attempts.
  arbitrations?: Record<string, ArbitrationRecordV1>;
  // Absent means no notices.
  arbitration_notices?: Record<string, WorkflowArbitrationNoticeV1>;
  // Absent means no frozen batches.
  decision_batches?: Record<string, WorkflowDecisionBatchV1>;
  // Receipts are in execution order.
  hook_receipts?: HookReceiptV1[];
  // After hooks read the saved original result.
  hook_results?: Record<string, HookStagedResult>;
  // Committed with the totals that first reached the threshold.
  budget_warning?: BudgetWarning;
  // May be recorded before the attempt binds its result or completes.
  delivered_commit?: DeliveredCommit;
  // Restart uses this undelivered tip to distinguish factory commits from the user's.
  branch_tip?: string;
}

export const CONTINUATION_ACTIONS = ['accept', 'skip', 'simplify', 'retry', 'settle_findings', 'rerun_review', 'stop', 'say', 'select_comments', 'dismiss_comments'] as const;
export type ContinuationAction = (typeof CONTINUATION_ACTIONS)[number];
export const CONTINUATION_ROUTES = ['workflow', 'classic', 'stop'] as const;

// Stage the decision with the continuation. A null destination means no attempt yet.
// A null continued_at means unfinished. Say binds the queued request by its byte digest.
// Absent intent means the continuation has no journal.
export type ContinuationRecord = {
  action: ContinuationAction;
  original_stop: { code: string; message: string };
  continued_at: string | null;
  input?: { request_id: string; sha256: string };
  intent?: ContinuationIntent;
} &({ route: 'workflow'; decision: WorkflowDecision; destination_attempt: string | null } | { route: 'classic' | 'stop' });

export const CONTINUATION_KEY = new RegExp(`^(?:decision:[0-9a-f]{64}|command:(?:${COMMAND_KINDS.join('|')}):${ATTEMPT_ID.source.slice(1, -1)})$`);

export const PROVIDERS = ['claude', 'codex'] as const satisfies readonly LimitProvider[];

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const id = z.string().min(1);
// Matches the job record's UTC timestamps with a trailing Z.
const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const count = z.int().min(0);
const attemptId = z.string().regex(ATTEMPT_ID);
const provider = z.enum(PROVIDERS);
const edgeUses = z.record(z.string().regex(/^(?:0|[1-9][0-9]*)$/), count);
const finding = z.strictObject({ severity: z.enum(RESULT_SEVERITIES), path: z.string().nullable(), line: z.int().min(1).nullable(), text: z.string(), source: z.string() });
// Skipped means the step never ran.
const result = z.strictObject({ stepId: id, attempt: z.string(), status: z.enum([...RESULT_STATUSES, 'skipped']), findings: z.array(finding), evidence: z.array(resultEvidenceSchema).optional() });
const source = z.strictObject({ stepId: id, attempt: z.string().nullable(), iterations: count, edgeUses });
const providerLimit = z.strictObject({ provider, resets_at: time, policy: z.enum(['auto', 'manual']) });
const edgeRef = { edgeId: id, edgeIndex: count };
const stopReason = z.union([
  z.strictObject({ code: z.enum(['result_mismatch', 'result_needs_human', 'unhandled_result', 'manual_reset']) }),
  z.strictObject({ code: z.literal('human_step'), edgeId: id.optional(), edgeIndex: count.optional() }),
  z.strictObject({ code: z.enum(['edge_cap', 'iteration_cap']), cap: z.int().min(1), ...edgeRef }),
  z.strictObject({ code: z.literal('unresolved_edge_cap'), ...edgeRef }),
  z.strictObject({ code: z.enum(['cost_cap', 'usage_incomplete']), usage: z.enum(['claude_usd', 'codex_tokens']) }),
  z.strictObject({
    code: z.literal('cost_cap'), usage: z.enum(['claude_usd', 'codex_tokens']), provider, measured_total: z.number().min(0), effective_cap: z.number().positive(), source: z.enum(['absolute', 'calibrated']),
  }).refine((reason) => USAGE_OF[reason.provider] === reason.usage && reason.measured_total >= reason.effective_cap),
  z.strictObject({ code: z.enum(['e2e_baseline_reproduced', 'e2e_baseline_no_fix', 'e2e_baseline_inconclusive']) }),
]);
const rule = z.union([z.strictObject({ kind: z.enum(['entry', 'sequential', 'complete', 'provider_reset', 'commit_conflict_review']) }), z.strictObject({ kind: z.literal('edge'), ...edgeRef })]);
const decisionBase = { source, findings: z.array(finding), iterationDelta: z.union([z.literal(0), z.literal(1)]), incrementEdgeIndex: count.optional() };
const decisionSchema = z.union([
  z.strictObject({ ...decisionBase, kind: z.literal('advance'), to: id.nullable(), rule }),
  z.strictObject({ ...decisionBase, kind: z.enum(['back', 'retry']), to: id, rule }),
  z.strictObject({ ...decisionBase, kind: z.literal('wait'), providerLimit }),
  z.strictObject({ ...decisionBase, kind: z.literal('needs_human'), at: id, reason: stopReason }),
]);
const decisionEntry = z.strictObject({ id, decision: decisionSchema });
const intentFields = {
  key: z.string().regex(SHA256), stepId: id, attempt: attemptId, targetRef: z.string().regex(/^refs\/\S+$/), inputCommit: z.string().regex(COMMIT),
  inputDigest: z.string().regex(SHA256), kind: z.enum(['commit', 'push']), remoteBinding: z.string().regex(SHA256).nullable(),
};
const intentSchema = z.strictObject(intentFields).refine((intent) => (intent.kind === 'commit') === (intent.remoteBinding === null));
const receiptSchema = z.strictObject({ ...intentFields, commit: z.string().regex(COMMIT) })
  .refine((receipt) => (receipt.kind === 'commit') === (receipt.remoteBinding === null) && (receipt.kind === 'commit' || receipt.commit === receipt.inputCommit));
const proofSchema = z.union([z.strictObject({ kind: z.literal('present'), receipt: receiptSchema }), z.strictObject({ kind: z.enum(['absent', 'conflicting', 'unavailable']) })]);
const effectRecord = z.strictObject({ intent: intentSchema, receipt: receiptSchema.optional(), proof: proofSchema.optional() });
const totals = z.strictObject({ total: z.number().min(0), complete: z.boolean() });
const iteration = z.int().min(1);
const sha256 = z.string().regex(SHA256);
const commandSource = z.strictObject({ iteration, attempt: attemptId });
// Only a skill step can have read the tree before the first change.
const resultRefSchema = z.strictObject({ attempt: attemptId, path: z.string().min(1), step: z.enum([...RESULT_STEPS, ...DELIVERY_STEPS]), iteration: count, sha256 })
  .refine((ref) => ref.iteration > 0 || ref.step === 'skill');
const designProofSchema = z.strictObject({
  version: z.literal(1), workspace: id, ticket: id, created_at: time, snapshot_digest: sha256, iteration, step: id, attempt: attemptId, tree: z.string().regex(COMMIT).nullable(),
  result: resultRefSchema.nullable(), outcome: z.enum(['pass', 'findings', 'unavailable']),
});
const attemptRecord = z.strictObject({
  stepId: id, startedAt: time, usageKeys: z.array(provider), disposition: z.enum(['active', 'interrupted', 'completed']), artifacts: z.array(z.string()),
  adapterAttempt: attemptId.optional(), resultRef: resultRefSchema.optional(), judged: z.literal(true).optional(), sourceRef: commandSource.optional(),
  accept: z.strictObject({ at: time, code: id, targetAttempt: attemptId }).optional(),
  admitted_at: time.optional(), admitted_turn: attemptId.optional(), own_launch: z.strictObject({ session: attemptId, iteration: count }).optional(), settled_sessions: z.array(attemptId).optional(),
  // The limit is read at the check, because last-review.ts and this module can load each other.
  cap_answer: z.strictObject({ answer: z.enum(['yes', 'no']), text: z.string().refine((text) => text.length <= MAX_SUMMARY_CHARS) }).optional(),
  e2eBaseline: z.strictObject({ disposition: z.enum(BASELINE_DISPOSITIONS), target_commit: z.string().regex(COMMIT), path: z.string().min(1).nullable(), sha256: sha256.nullable() }).optional(),
  conflict_record: z.strictObject({ sha256 }).optional(),
  turn_stamp: z.strictObject({ role: z.literal('rebase'), turn: attemptId, at: time, iteration, iterations: count }).optional(),
  turn_refusal: z.strictObject({ path: z.string().regex(/^agent-refusals\/[0-9a-f]{32}\.json$/), sha256, turn: attemptId, attempt: attemptId, snapshot_digest: sha256, iterations: count }).optional(),
  design_tree: z.string().regex(COMMIT).optional(), design_proof: designProofSchema.optional(),
});
const joinRecord = z.strictObject({
  plan: z.strictObject({ groupId: id, groupAttempt: attemptId, childIds: z.array(id) }),
  childAttempts: z.record(id, attemptId),
  completions: z.array(z.strictObject({ groupAttempt: attemptId, result, descendantResults: z.array(result) })),
});

const continuationFields = {
  action: z.enum(CONTINUATION_ACTIONS), original_stop: z.strictObject({ code: z.string(), message: z.string() }), continued_at: time.nullable(),
  input: z.strictObject({ request_id: z.string(), sha256 }).optional(), intent: journalSchema.optional(),
};
const continuationSchema = z.union([
  z.strictObject({ ...continuationFields, route: z.literal('workflow'), decision: decisionSchema, destination_attempt: attemptId.nullable() }),
  z.strictObject({ ...continuationFields, route: z.enum(['classic', 'stop']) }),
]);

const checkpointSchema = z.strictObject({
  schema_version: z.literal(1),
  workspace: id,
  ticket: id,
  created_at: time,
  snapshot_digest: z.string().regex(SHA256),
  position: z.strictObject({ stepId: id, attempt: attemptId.nullable() }),
  counters: z.strictObject({ iterations: count, edgeUses }),
  context: z.strictObject({ facts: z.record(id, z.boolean()), edgeCapSettings: z.partialRecord(z.enum(CAP_SETTINGS), z.number()), providerLimit: providerLimit.optional() }),
  usage: z.strictObject({ claude_usd: totals, codex_tokens: totals }),
  results: z.record(id, result),
  attempts: z.record(attemptId, attemptRecord),
  decisions: z.strictObject({ pending: decisionEntry.nullable(), last: decisionEntry.nullable(), applied: z.array(id) }),
  effects: z.record(z.string().regex(SHA256), z.array(effectRecord).min(1)),
  sessions: z.partialRecord(provider, z.record(id, z.strictObject({ attempt: attemptId, reference: id }))),
  joins: z.record(attemptId, joinRecord).optional(),
  superseded: z.enum(SUPERSEDED).optional(),
  decision_requests: z.record(z.string().regex(SHA256), entrySchema).optional(),
  continuations: z.record(z.string().regex(CONTINUATION_KEY), continuationSchema).optional(),
  arbitrations: z.record(z.string().regex(SHA256), arbitrationRecordSchema).optional(),
  arbitration_notices: z.record(z.string().regex(SHA256), arbitrationNoticeSchema).optional(),
  decision_batches: z.record(z.string().regex(SHA256), batchSchema).optional(),
  hook_receipts: z.array(hookReceiptSchema).optional(),
  hook_results: z.record(attemptId, z.strictObject({ original: result, ref: resultRefSchema.nullable() })).optional(),
  budget_warning: budgetWarningSchema.optional(),
  delivered_commit: z.strictObject({ result: resultRefSchema, oid: z.string().regex(COMMIT), classic: z.literal(true).optional() }).optional(),
  branch_tip: z.string().regex(COMMIT).optional(),
});

// The same Git effect keeps its key across replacement attempts.
export function effectKey(intent: Omit<EffectIntent, 'key' | 'attempt'>): string {
  const { stepId, targetRef, inputCommit, inputDigest, kind, remoteBinding } = intent;
  return canonicalSha256({ stepId, targetRef, inputCommit, inputDigest, kind, remoteBinding });
}

export function receiptMatches(intent: EffectIntent, receipt: EffectReceipt): boolean {
  const fields = ['key', 'stepId', 'attempt', 'targetRef', 'inputCommit', 'inputDigest', 'kind', 'remoteBinding'] as const;
  return fields.every((field) => intent[field] === receipt[field]) && receiptSchema.safeParse(receipt).success;
}

export function safeArtifactPath(path: string): boolean {
  return path !== '' && !path.startsWith('~') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// A completed attempt needs a receipt or proof of absence. An interrupted attempt
// needs proof of absence. A conflicting or unavailable proof blocks settlement until resolved.
export function effectSettled({ receipt, proof }: EffectRecord, disposition: AttemptRecord['disposition']): boolean {
  const absent = proof?.kind === 'absent';
  if (receipt !== undefined && proof !== undefined && proof.kind !== 'present') {
    return false;
  }
  return disposition === 'active' || absent || (disposition === 'completed' && receipt !== undefined);
}

function coherent(checkpoint: WorkflowCheckpointV1): boolean {
  return Object.entries(checkpoint.decision_requests ?? {}).every(([key, entry]) => entryCoherent(key, entry, checkpoint)) && coherentRun(checkpoint)
    && Object.entries(checkpoint.decision_batches ?? {}).every(([key, batch]) => batchCoherent(key, batch, checkpoint))
    && Object.entries(checkpoint.continuations ?? {}).every(([key, record]) => continuationCoherent(checkpoint, key, record)) && arbitrationCoherent(checkpoint) && hooksCoherent(checkpoint)
    && (checkpoint.budget_warning === undefined || checkpoint.budget_warning.event_id === budgetEventId(checkpoint.workspace, checkpoint.ticket, checkpoint.created_at, 'budget_warning'))
    && Object.entries(checkpoint.attempts).every(([attempt, record]) => record.design_proof === undefined || designProofCoherent(checkpoint, attempt, record, record.design_proof))
    && deliveredCoherent(checkpoint);
}

// Design proof requires the attempt's own publication. Returns undefined for a missing,
// reused or foreign result.
export const ownReview = ({ resultRef: ref, sourceRef }: AttemptRecord, attempt: string, of: number): BoundResultRef | undefined =>
  (sourceRef === undefined && ref?.step === 'design_review' && ref.attempt === attempt && ref.iteration === of ? ref : undefined);

function designProofCoherent(checkpoint: WorkflowCheckpointV1, attempt: string, record: AttemptRecord, proof: DesignProofV1): boolean {
  const { result: ref } = proof;
  return record.disposition === 'completed' && proof.attempt === attempt && proof.step === record.stepId
    && proof.workspace === checkpoint.workspace && proof.ticket === checkpoint.ticket && proof.created_at === checkpoint.created_at && proof.snapshot_digest === checkpoint.snapshot_digest
    && canonical(ref) === canonical(ownReview(record, attempt, proof.iteration) ?? null)
    && proof.tree === (record.design_tree ?? null) && (proof.outcome === 'unavailable' || (proof.tree !== null && ref !== null));
}

// Bind the commit before publishing its result so a pass always names a recorded commit.
// A crash can leave the binding alone. Delivery also requires the passing result.
function deliveredCoherent({ delivered_commit: delivered, attempts, superseded }: WorkflowCheckpointV1): boolean {
  if (delivered === undefined) {
    return true;
  }
  const own = Object.hasOwn(attempts, delivered.result.attempt) ? attempts[delivered.result.attempt]! : undefined;
  return delivered.result.step === 'commit' && (delivered.classic === true ? own === undefined && superseded !== undefined
    : own !== undefined && (own.resultRef === undefined || canonical(own.resultRef) === canonical(delivered.result)));
}

function arbitrationCoherent(checkpoint: WorkflowCheckpointV1): boolean {
  const requests = checkpoint.decision_requests ?? {};
  const byArbiter = (requestId: string, resolution: string): boolean => Object.hasOwn(requests, requestId) && requests[requestId]!.resolutions.some((each) => each.id === resolution && each.actor === 'arbiter');
  return Object.entries(checkpoint.arbitrations ?? {}).every(([key, record]) => record.request_id === key && Object.hasOwn(requests, key)
    && record.attempts.every((attempt, index) => attempt.n === index + 1 && attempt.receipt.request_id === key && attempt.receipt.created_at === checkpoint.created_at
      && attempt.receipt.snapshot_digest === checkpoint.snapshot_digest && (attempt.resolution === null || byArbiter(key, attempt.resolution))))
    && Object.entries(checkpoint.arbitration_notices ?? {}).every(([key, notice]) => notice.resolution_id === key && byArbiter(notice.request_id, key));
}

function continuationCoherent(checkpoint: WorkflowCheckpointV1, key: string, record: ContinuationRecord): boolean {
  const [kind, ...rest] = key.split(':');
  const named = rest.at(-1)!;
  const answered = kind === 'decision'
    ? Object.values(checkpoint.decision_requests ?? {}).some((entry) => entry.consumed === named)
    : Object.hasOwn(checkpoint.attempts, named);
  const { decisions, attempts } = checkpoint;
  const routed = record.route !== 'workflow' || ((decisions.pending?.id === key || decisions.applied.includes(key))
    && (record.destination_attempt === null || (record.decision.kind !== 'needs_human' && record.decision.kind !== 'wait' && attempts[record.destination_attempt]?.stepId === record.decision.to)));
  const said = (record.intent?.effects ?? []).every((entry) => entry.kind !== 'say' || (entry.selector === record.input?.request_id && entry.input_sha256 === record.input.sha256));
  return answered && routed && said && (record.action === 'say') === (record.input !== undefined) && (record.action === 'stop') === (record.route === 'stop');
}

function coherentRun(checkpoint: WorkflowCheckpointV1): boolean {
  const { position, attempts, results, decisions, effects, sessions } = checkpoint;
  const cursor = position.attempt === null ? undefined : attempts[position.attempt];
  const active = Object.entries(attempts).filter(([, record]) => record.disposition === 'active');
  const ofStep = (attempt: string, stepId: string): boolean => Object.hasOwn(attempts, attempt) && attempts[attempt]!.stepId === stepId;
  const settled = (record: EffectRecord): boolean => effectSettled(record, attempts[record.intent.attempt]!.disposition);
  const runnable = activeAttempts(checkpoint);
  return (position.attempt === null || (cursor !== undefined && cursor.stepId === position.stepId))
    && active.every(([attempt]) => runnable.has(attempt))
    && Object.entries(attempts).every(([attempt, record]) => boundCoherently(record) && (record.accept === undefined || acceptTargets(checkpoint, attempt).has(record.accept.targetAttempt)))
    && Object.entries(checkpoint.joins ?? {}).every(([groupAttempt, join]) => joinCoherent(groupAttempt, join, ofStep))
    && Object.values(attempts).every((record) => record.artifacts.every(safeArtifactPath) && new Set(record.usageKeys).size === record.usageKeys.length)
    && Object.entries(results).every(([stepId, item]) => item.stepId === stepId)
    && new Set(decisions.applied).size === decisions.applied.length
    && (decisions.pending === null || !decisions.applied.includes(decisions.pending.id))
    && Object.entries(effects).every(([key, records]) => records.every((record) => {
      const { intent, receipt, proof } = record;
      return intent.key === key && effectKey(intent) === key && ofStep(intent.attempt, intent.stepId) && settled(record)
        && (receipt === undefined || receiptMatches(intent, receipt)) && (proof?.kind !== 'present' || receiptMatches(intent, proof.receipt));
    }))
    && Object.values(sessions).every((bySource) => Object.entries(bySource ?? {}).every(([stepId, entry]) => ofStep(entry.attempt, stepId)));
}

// A join can run its current children only while its group attempt can run.
export function activeAttempts(checkpoint: Pick<WorkflowCheckpointV1, 'position' | 'joins'>): Set<string> {
  const allowed = new Set<string>(checkpoint.position.attempt === null ? [] : [checkpoint.position.attempt]);
  const joins = checkpoint.joins ?? {};
  for (let grown = true; grown;) {
    grown = false;
    for (const [groupAttempt, join] of Object.entries(joins)) {
      if (!allowed.has(groupAttempt)) {
        continue;
      }
      for (const child of Object.values(join.childAttempts)) {
        if (!allowed.has(child)) {
          allowed.add(child);
          grown = true;
        }
      }
    }
  }
  return allowed;
}

// A group Accept can target the adapter attempt of a child whose completion was joined.
export function acceptTargets(checkpoint: Pick<WorkflowCheckpointV1, 'attempts' | 'joins'>, attempt: string): Set<string> {
  const record = Object.hasOwn(checkpoint.attempts, attempt) ? checkpoint.attempts[attempt] : undefined;
  const targets = new Set<string>(record?.adapterAttempt === undefined ? [] : [record.adapterAttempt]);
  const join = checkpoint.joins !== undefined && Object.hasOwn(checkpoint.joins, attempt) ? checkpoint.joins[attempt] : undefined;
  for (const completion of join?.completions ?? []) {
    const child = Object.hasOwn(checkpoint.attempts, completion.result.attempt) ? checkpoint.attempts[completion.result.attempt] : undefined;
    if (child?.adapterAttempt !== undefined) {
      targets.add(child.adapterAttempt);
    }
  }
  return targets;
}

function boundCoherently(record: AttemptRecord): boolean {
  const { adapterAttempt, resultRef, own_launch: launch, judged } = record;
  if (record.cap_answer !== undefined && record.disposition !== 'completed') {
    return false;
  }
  if (judged === true && (resultRef === undefined || launch === undefined)) {
    return false;
  }
  if (resultRef === undefined) {
    return true;
  }
  const marked = launch === undefined || (resultRef.step === 'skill' && resultRef.attempt === launch.session && resultRef.iteration === launch.iteration);
  return adapterAttempt !== undefined && resultRef.attempt === adapterAttempt && resultRef.path.length > 0 && marked;
}

// The store checks descendant results against the child's subtree in the frozen snapshot.
function joinCoherent(groupAttempt: string, join: JoinRecord, ofStep: (attempt: string, stepId: string) => boolean): boolean {
  const { plan, childAttempts, completions } = join;
  const keys = Object.keys(childAttempts);
  const seen = new Set<string>();
  return plan.groupAttempt === groupAttempt && ofStep(groupAttempt, plan.groupId)
    && new Set(plan.childIds).size === plan.childIds.length && !plan.childIds.includes(plan.groupId)
    && keys.length === plan.childIds.length && plan.childIds.every((childId) => Object.hasOwn(childAttempts, childId) && ofStep(childAttempts[childId]!, childId))
    && completions.every((completion) => {
      const { stepId, attempt } = completion.result;
      const key = `${stepId}\u0000${attempt}`;
      const fresh = !seen.has(key);
      seen.add(key);
      return fresh && completion.groupAttempt === groupAttempt && plan.childIds.includes(stepId) && childAttempts[stepId] === attempt && ofStep(attempt, stepId)
        && completion.descendantResults.every((descendant) => descendant.stepId !== stepId && ofStep(descendant.attempt, descendant.stepId));
    });
}

// Another numeric version is unsupported. Shape or consistency failures are malformed.
export function parseCheckpoint(value: unknown): WorkflowCheckpointV1 {
  if (isRecord(value) && typeof value.schema_version === 'number' && value.schema_version !== 1) {
    throw stateError('checkpoint', 'unsupported');
  }
  const parsed = checkpointSchema.safeParse(value);
  if (!parsed.success || !coherent(parsed.data as WorkflowCheckpointV1)) {
    throw stateError('checkpoint', 'malformed');
  }
  return parsed.data as WorkflowCheckpointV1;
}

// Drop before the decision is applied. Abandon only after a handler fails at the original stop
// and before any work on the destination attempt.
// Abandon interrupts the active destination and its direct children and restores the cursor.
// Remove the staged Accept so a failed continuation gives no credit.
// A journal allows only a drop. A recorded intent for any effect except Say bars it.
// Inert means absent. Conflict includes an already carried-out continuation.
export function withdrawContinuation(checkpoint: WorkflowCheckpointV1, key: string, abandon: boolean): 'inert' | 'changed' | 'conflict' {
  const record = checkpoint.continuations?.[key];
  if (record === undefined) {
    return 'inert';
  }
  const applied = checkpoint.decisions.applied.includes(key);
  const journaled = record.intent !== undefined && (abandon || record.intent.effects.some((effect) => effect.kind !== 'say'));
  if (record.continued_at !== null || applied !== abandon || (abandon && record.route !== 'workflow') || journaled) {
    return 'conflict';
  }
  const source = record.route === 'workflow' ? record.decision.source : undefined;
  if (abandon && source !== undefined) {
    const destination = checkpoint.position.attempt;
    for (const attempt of destination === null ? [] : [destination, ...Object.values(checkpoint.joins?.[destination]?.childAttempts ?? {})]) {
      if (checkpoint.attempts[attempt]?.disposition === 'active') {
        checkpoint.attempts[attempt]!.disposition = 'interrupted';
      }
    }
    checkpoint.position = { stepId: source.stepId, attempt: source.attempt };
    checkpoint.decisions.applied = checkpoint.decisions.applied.filter((id) => id !== key);
  }
  checkpoint.decisions.pending = checkpoint.decisions.pending?.id === key ? null : checkpoint.decisions.pending;
  const staged = source?.attempt === null || source === undefined ? undefined : checkpoint.attempts[source.attempt];
  if (record.action === 'accept' && staged?.accept?.code === record.original_stop.code) {
    delete staged.accept;
  }
  checkpoint.continuations = Object.fromEntries(Object.entries(checkpoint.continuations ?? {}).filter(([each]) => each !== key));
  return 'changed';
}

export function freshAttempt(checkpoint: Pick<WorkflowCheckpointV1, 'attempts'>, startedAt: string): string {
  let id = newAttemptId(startedAt);
  while (Object.hasOwn(checkpoint.attempts, id)) {
    id = newAttemptId(startedAt);
  }
  return id;
}

export function nodeIds(snapshot: VerifiedSnapshot): Set<string> {
  return new Set(place(snapshot.payload.workflow.flow).map((placed) => placed.node.id));
}

export function joinFits(snapshot: VerifiedSnapshot, join: Pick<JoinRecord, 'plan' | 'completions'>): boolean {
  const placed = place(snapshot.payload.workflow.flow);
  const byId = new Map(placed.map((each) => [each.node.id, each]));
  const inSubtree = (id: string, ancestor: string): boolean => {
    const node = byId.get(id);
    const root = byId.get(ancestor);
    return node !== undefined && root !== undefined && node !== root && node.entry >= root.entry && node.exit <= root.exit;
  };
  return planFits(snapshot, join.plan)
    && join.completions.every((completion) => completion.descendantResults.every((descendant) => inSubtree(descendant.stepId, completion.result.stepId)));
}

// A join may plan a subset of direct children in declaration order.
export function planFits(snapshot: VerifiedSnapshot, plan: ParallelPlan): boolean {
  const node = place(snapshot.payload.workflow.flow).find((placed) => placed.node.id === plan.groupId)?.node;
  if (node === undefined || !isGroup(node) || node.kind !== 'parallel') {
    return false;
  }
  const order = node.children.map((child) => child.id);
  let previous = -1;
  for (const childId of plan.childIds) {
    const index = order.indexOf(childId);
    if (index <= previous) {
      return false;
    }
    previous = index;
  }
  return true;
}

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

// Repeating the same Accept returns false. A different Accept throws checkpoint_conflict.
export function applyAccept(checkpoint: WorkflowCheckpointV1, accept: AcceptRecord): boolean {
  const attempt = checkpoint.position.attempt;
  const record = attempt === null ? undefined : checkpoint.attempts[attempt];
  if (attempt === null || record === undefined || record.disposition !== 'completed' || !acceptTargets(checkpoint, attempt).has(accept.targetAttempt)) {
    throw conflict();
  }
  if (record.accept !== undefined) {
    if (canonical(record.accept) === canonical(accept)) {
      return false;
    }
    throw conflict();
  }
  record.accept = { at: accept.at, code: accept.code, targetAttempt: accept.targetAttempt };
  return true;
}

export function activeJoin(checkpoint: WorkflowCheckpointV1, groupAttempt: string): JoinRecord {
  const join = checkpoint.joins !== undefined && Object.hasOwn(checkpoint.joins, groupAttempt) ? checkpoint.joins[groupAttempt] : undefined;
  if (join === undefined || checkpoint.attempts[groupAttempt]?.disposition !== 'active' || !activeAttempts(checkpoint).has(groupAttempt)) {
    throw conflict();
  }
  return join;
}

export function existing(checkpoint: WorkflowCheckpointV1 | undefined): WorkflowCheckpointV1 {
  if (checkpoint === undefined) {
    throw conflict();
  }
  return checkpoint;
}

export function activeAttempt(checkpoint: WorkflowCheckpointV1, attempt: string): AttemptRecord {
  const record = checkpoint.position.attempt === attempt ? checkpoint.attempts[attempt] : undefined;
  if (record === undefined || record.disposition !== 'active') {
    throw conflict();
  }
  return record;
}

// Keep E2E comparisons on the E2E attempt. A group keeps the joined result.
// Reject a comparison on a group before changing its record.
export function markCompleted(checkpoint: WorkflowCheckpointV1, record: AttemptRecord, attempt: string, artifacts: readonly string[], baseline: E2eBaselineRecord | undefined, proof?: DesignProofV1): void {
  if (baseline !== undefined && checkpoint.joins?.[attempt] !== undefined) {
    throw stateError('checkpoint', 'malformed');
  }
  record.disposition = 'completed';
  record.artifacts = [...new Set([...record.artifacts, ...artifacts])];
  if (baseline !== undefined) {
    record.e2eBaseline = { ...baseline };
  }
  if (proof !== undefined) {
    record.design_proof = { ...proof };
  }
}

export function requireSettled(checkpoint: WorkflowCheckpointV1, attempt: string, disposition: 'interrupted' | 'completed'): void {
  if (Object.values(checkpoint.effects).some((records) => records.some((record) => record.intent.attempt === attempt && !effectSettled(record, disposition)))) {
    throw conflict();
  }
}

export function effectRecordOf(checkpoint: WorkflowCheckpointV1, key: string, attempt: string): EffectRecord {
  const record = (Object.hasOwn(checkpoint.effects, key) ? checkpoint.effects[key]! : []).find((item) => item.intent.attempt === attempt);
  if (record === undefined) {
    throw conflict();
  }
  return record;
}

export function parseDecision(value: unknown): WorkflowDecision {
  const parsed = decisionSchema.safeParse(value);
  if (!parsed.success) {
    throw stateError('checkpoint', 'malformed');
  }
  return parsed.data as WorkflowDecision;
}
