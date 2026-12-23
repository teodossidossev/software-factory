// The checkpoint of a job's frozen workflow (ADR 0006): workflow.checkpoint.json in the job's
// folder, beside workflow.snapshot.json (src/workflow-snapshot.ts), so a job resumes where it was
// after an interruption or a takeover (src/workflow-recovery.ts). Its types, its validation, the
// derivation of an effect's key and the checks of a join or plan against the snapshot (nodeIds,
// joinFits, planFits, freshAttempt); src/workflow-checkpoint.ts reads and writes it.
//
// The evaluator's types are reused (src/workflow-evaluator.ts): the position is WorkflowPosition
// split into the cursor (position: stepId, attempt) and the counters (iterations, edgeUses); the
// context keeps WorkflowContext's facts, edgeCapSettings and providerLimit, with its usage and
// results beside it; decisions are WorkflowDecision.
//
// Nothing in it is a credential, a prompt, a transcript or an absolute path: findings are kept as
// review-results.ts keeps them (safeText, safePath, a withheld path's line cleared), an artifact is
// a path relative to the job's folder, a session reference is the provider's opaque handle.
//
// An effect is a Git write a delivery step makes: a commit or a push. Its intent is recorded
// before it runs, its receipt once it ran, and a proof is what a probe of the repository found
// when the outcome was not recorded. The key names the effect whatever the attempt: the canonical
// SHA-256 (src/workflow-snapshot.ts's canonicalSha256) of the intent's fields but key and attempt.
import { z } from 'zod';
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

// A provider whose usage an attempt is expected to report: Claude in SDK USD, Codex in input plus
// output tokens.
export type UsageKey = LimitProvider;
// An attempt's readings by provider; a missing or null reading of an expected provider leaves its
// total incomplete.
export type Usage = Partial<Record<UsageKey, number | null>>;

// A session an attempt left: its provider, the step whose attempt left it and the opaque handle.
export interface SessionReference {
  provider: LimitProvider;
  sourceStepId: string;
  reference: string;
}

// The unified result an attempt's adapter published, bound by its canonical path relative to the
// job's folder (src/review-result-store.ts's helpers), its step and iteration, and the lowercase
// SHA-256 of the sidecar's bytes as read when it was bound.
export type BoundResultRef = DeliveryResultRef & { step: ResultStep | DeliveryStep; iteration: number; sha256: string };

// The user's Accept over a proved failure: when, the stop's code it answered, and the attempt of
// the unified result it accepts (the attempt's own adapterAttempt, or a joined child's).
export interface AcceptRecord {
  at: string;
  code: string;
  targetAttempt: string;
}

export interface AttemptRecord {
  stepId: string;
  startedAt: string;
  usageKeys: UsageKey[];
  disposition: 'active' | 'interrupted' | 'completed';
  // Files the attempt kept, relative to the job's folder.
  artifacts: string[];
  // The unified result's attempt id the adapter published (resultRef names the same).
  adapterAttempt?: string;
  resultRef?: BoundResultRef;
  // A reused check: the original passing run, by its iteration and attempt.
  sourceRef?: CommandSource;
  accept?: AcceptRecord;
  // When a stock launch of the attempt passed the final budget admission (src/execution/workflow-stock-launch.ts).
  admitted_at?: string;
  // A fused run's Implementer turn stamped at its dequeue (src/execution/implementer-adapter.ts's
  // stampImplementerTurn): its id; admitted_at then holds the turn's start.
  admitted_turn?: string;
  // The sessions of the attempt already charged to the totals, by their records' ids (src/execution/workflow-sessions.ts).
  settled_sessions?: string[];
  // A failed e2e attempt's comparison with the job's frozen delivery target (src/workflow-e2e-baseline.ts).
  e2eBaseline?: E2eBaselineRecord;
  // The Commit's rollback record (commit-conflict.json) bound to the attempt before it was written
  // (src/execution/workflow-commit-conflict.ts): the SHA-256 of its bytes, so a changed record proves nothing.
  conflict_record?: { sha256: string };
  // The Commit's rebase conflict turn, stamped at its dequeue (src/turn-admission.ts): its role, the
  // turn's id and start, the iteration its Implementer record carries (the source iteration's
  // successor) and the workflow iteration (the checkpoint's counter) it ran at.
  turn_stamp?: TurnStamp;
  // That turn's sandbox refusal from before its provider started, bound before the attempt settled
  // (src/execution/workflow-commit-conflict.ts): the refusal record's job-relative path and SHA-256, and
  // what it was bound to: the stamped turn, the Commit attempt, the snapshot and the workflow iteration.
  turn_refusal?: TurnRefusal;
  // The tree a Design review judges, recorded before its reviewer runs: the only one its proof may pass.
  design_tree?: string;
  // A completed Design review's proof, written with its completion (only where the run's frozen
  // policy has a principle to judge).
  design_proof?: DesignProofV1;
}

// What a completed Design review proves: its run, snapshot, iteration, step and checkpoint attempt,
// the tree recorded for it to judge (null: none), the attempt's own publication bound to it (null: none, an unavailable proof) and the
// outcome of the effective result (after the step's hooks). Only pass lets a delivery go on
// (src/execution/workflow-design-proof.ts).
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

// The delivered commit of a run whose delivery needs a design proof: its full OID beside the exact
// passing commit result it was made by, an attempt of the run. classic: made by the classic fallback
// of a run pinned to it, whose attempt the checkpoint does not hold.
export interface DeliveredCommit {
  result: BoundResultRef;
  oid: string;
  classic?: true;
}

// The sandbox refusal bound to a Commit's conflict turn (AttemptRecord.turn_refusal).
export interface TurnRefusal {
  path: string;
  sha256: string;
  turn: string;
  attempt: string;
  snapshot_digest: string;
  iterations: number;
}

// The stamp of a Commit's rebase conflict turn (AttemptRecord.turn_stamp).
export interface TurnStamp {
  role: 'rebase';
  turn: string;
  at: string;
  iteration: number;
  iterations: number;
}

// The comparison a completed e2e attempt carries: its verdict, the target commit it ran at, and its
// evidence file as bound: the path relative to the job's folder and the SHA-256 of its bytes (both
// null when the file could not be kept or read back, which proves nothing).
export interface E2eBaselineRecord {
  disposition: E2eBaselineDisposition;
  target_commit: string;
  path: string | null;
  sha256: string | null;
}

// A parallel group's attempt as it runs: its plan, each planned child's current attempt, and the
// completions so far (src/workflow-parallel.ts), keyed by the group's attempt.
export interface JoinRecord {
  plan: ParallelPlan;
  childAttempts: ChildAttempts;
  completions: ParallelCompletion[];
}

// Why a run left the workflow for the classic engine, for good: a quick fix, the move of a part, the
// classic recovery of an interrupted delivery step, or a command the workflow does not declare
// handled by its classic handler.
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
  // A fully qualified ref (refs/...).
  targetRef: string;
  // The full commit the effect starts from (a push: the commit pushed).
  inputCommit: string;
  // The SHA-256 of the remaining immutable inputs (a commit's: the reviewed tree, the target
  // commit and its message's digest).
  inputDigest: string;
  kind: 'commit' | 'push';
  // A push's: the SHA-256 of the remote's credential-free identity; null for a commit.
  remoteBinding: string | null;
}

// The effect as it ran: its full output commit (a push: inputCommit).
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
  // The digest of the snapshot it was made against.
  snapshot_digest: string;
  position: Pick<WorkflowPosition, 'stepId' | 'attempt'>;
  counters: Pick<WorkflowPosition, 'iterations' | 'edgeUses'>;
  context: Pick<WorkflowContext, 'facts' | 'edgeCapSettings' | 'providerLimit'>;
  usage: WorkflowContext['usage'];
  results: Record<string, WorkflowResult>;
  // In the order they were allocated (an attempt ID is never an array index).
  attempts: Record<string, AttemptRecord>;
  decisions: { pending: DecisionEntry | null; last: DecisionEntry | null; applied: string[] };
  // Each effect's records in order, one per attempt that intended it.
  effects: Record<string, EffectRecord[]>;
  // By provider, then by the step whose attempt left the session: the last one reported,
  // each by the step's latest attempt at the time (src/workflow-checkpoint.ts's recordSession).
  sessions: Partial<Record<LimitProvider, Record<string, { attempt: string; reference: string }>>>;
  // The parallel groups' attempts, by group attempt.
  joins?: Record<string, JoinRecord>;
  // Set once the run went to the classic engine (a quick fix, a move); job.json mirrors it.
  superseded?: Superseded;
  // The decision requests of the run and their resolutions, by request ID
  // (src/workflow-decision-records.ts); absent reads as none.
  decision_requests?: DecisionRequests;
  // What carries out a user's answer or command, by decision:<resolution ID> or
  // command:<kind>:<attempt> (ContinuationRecord); absent reads as none.
  continuations?: Record<string, ContinuationRecord>;
  // The arbiter's attempts at a request, by request ID (src/workflow-arbiter.ts); absent reads as none.
  arbitrations?: Record<string, ArbitrationRecordV1>;
  // The notice of each resolution the arbiter made, by resolution ID; absent reads as none.
  arbitration_notices?: Record<string, WorkflowArbitrationNoticeV1>;
  // The run's frozen decision batches, by batch ID (src/workflow-decision-records.ts); absent (a
  // checkpoint written before batches) reads as none.
  decision_batches?: Record<string, WorkflowDecisionBatchV1>;
  // The receipts of the run's hook runs, in the order they ran, and the original result each
  // attempt's after hooks read, by attempt (src/workflow-hook-checkpoint.ts); absent reads as none.
  hook_receipts?: HookReceiptV1[];
  hook_results?: Record<string, HookStagedResult>;
  // The run's budget warning, committed with the first settlement that reached a frozen warning
  // (src/workflow-checkpoint-budget.ts); absent: none reached.
  budget_warning?: BudgetWarning;
  // The latest passing commit of a delivery that needs a design proof; absent reads as none.
  delivered_commit?: DeliveredCommit;
  // The commit the factory last left on the branch of such a run without delivering it (a rebase that
  // stopped, a resolved conflict, a move that changed the tree): its own, not the user's, at a Restart.
  branch_tip?: string;
}

// The actions a continuation carries out, and where it goes: the workflow's decision (its classic
// handler run as the decision's adapter), the classic handler pinned, or the stop (Core's Abort).
// select_comments and dismiss_comments: the last review's triage, settled with its consumption.
export const CONTINUATION_ACTIONS = ['accept', 'skip', 'simplify', 'retry', 'settle_findings', 'rerun_review', 'stop', 'say', 'select_comments', 'dismiss_comments'] as const;
export type ContinuationAction = (typeof CONTINUATION_ACTIONS)[number];
export const CONTINUATION_ROUTES = ['workflow', 'classic', 'stop'] as const;

// A continuation: its action, the stop it answers as that was published (code and message), when it
// was carried out (null until then), its route; a workflow route's decision (staged in the same
// write) and the destination's attempt once begun (null before); a Say's queued request (its ID and
// the SHA-256 of its bytes), the message the continuation delivers; its journal (intent: the job's
// iteration at its first staging and its effects, src/workflow-continuation-journal.ts), absent on
// one staged before the journal.
export type ContinuationRecord = {
  action: ContinuationAction;
  original_stop: { code: string; message: string };
  continued_at: string | null;
  input?: { request_id: string; sha256: string };
  intent?: ContinuationIntent;
} &({ route: 'workflow'; decision: WorkflowDecision; destination_attempt: string | null } | { route: 'classic' | 'stop' });

// A continuation's key: decision:<resolution ID> or command:<kind>:<attempt>.
export const CONTINUATION_KEY = new RegExp(`^(?:decision:[0-9a-f]{64}|command:(?:${COMMAND_KINDS.join('|')}):${ATTEMPT_ID.source.slice(1, -1)})$`);

// The providers whose usage and sessions a checkpoint keeps, in that order.
export const PROVIDERS = ['claude', 'codex'] as const satisfies readonly LimitProvider[];

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const id = z.string().min(1);
// A UTC timestamp as jobs.ts keeps its own: ISO 8601 ending in Z, no local time or other offset.
const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const count = z.int().min(0);
const attemptId = z.string().regex(ATTEMPT_ID);
const provider = z.enum(PROVIDERS);
const edgeUses = z.record(z.string().regex(/^(?:0|[1-9][0-9]*)$/), count);
const finding = z.strictObject({ severity: z.enum(RESULT_SEVERITIES), path: z.string().nullable(), line: z.int().min(1).nullable(), text: z.string(), source: z.string() });
// A result's status, or skipped: the step never ran (src/workflow-conditions.ts's SKIPPED).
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
  // An enriched cost stop (src/workflow-budget.ts): its usage the provider's, its total at or over the cap.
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
// A commit names no remote, a push names one; a push's output is the commit it pushed.
const intentSchema = z.strictObject(intentFields).refine((intent) => (intent.kind === 'commit') === (intent.remoteBinding === null));
const receiptSchema = z.strictObject({ ...intentFields, commit: z.string().regex(COMMIT) })
  .refine((receipt) => (receipt.kind === 'commit') === (receipt.remoteBinding === null) && (receipt.kind === 'commit' || receipt.commit === receipt.inputCommit));
const proofSchema = z.union([z.strictObject({ kind: z.literal('present'), receipt: receiptSchema }), z.strictObject({ kind: z.enum(['absent', 'conflicting', 'unavailable']) })]);
const effectRecord = z.strictObject({ intent: intentSchema, receipt: receiptSchema.optional(), proof: proofSchema.optional() });
const totals = z.strictObject({ total: z.number().min(0), complete: z.boolean() });
const iteration = z.int().min(1);
const sha256 = z.string().regex(SHA256);
const commandSource = z.strictObject({ iteration, attempt: attemptId });
const resultRefSchema = z.strictObject({ attempt: attemptId, path: z.string().min(1), step: z.enum([...RESULT_STEPS, ...DELIVERY_STEPS]), iteration, sha256 });
const designProofSchema = z.strictObject({
  version: z.literal(1), workspace: id, ticket: id, created_at: time, snapshot_digest: sha256, iteration, step: id, attempt: attemptId, tree: z.string().regex(COMMIT).nullable(),
  result: resultRefSchema.nullable(), outcome: z.enum(['pass', 'findings', 'unavailable']),
});
const attemptRecord = z.strictObject({
  stepId: id, startedAt: time, usageKeys: z.array(provider), disposition: z.enum(['active', 'interrupted', 'completed']), artifacts: z.array(z.string()),
  adapterAttempt: attemptId.optional(), resultRef: resultRefSchema.optional(), sourceRef: commandSource.optional(),
  accept: z.strictObject({ at: time, code: id, targetAttempt: attemptId }).optional(),
  admitted_at: time.optional(), admitted_turn: attemptId.optional(), settled_sessions: z.array(attemptId).optional(),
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

// The key of an effect: the canonical SHA-256 of its intent's fields but key and attempt.
export function effectKey(intent: Omit<EffectIntent, 'key' | 'attempt'>): string {
  const { stepId, targetRef, inputCommit, inputDigest, kind, remoteBinding } = intent;
  return canonicalSha256({ stepId, targetRef, inputCommit, inputDigest, kind, remoteBinding });
}

// Whether a receipt is the outcome of exactly this intent, of the same attempt.
export function receiptMatches(intent: EffectIntent, receipt: EffectReceipt): boolean {
  const fields = ['key', 'stepId', 'attempt', 'targetRef', 'inputCommit', 'inputDigest', 'kind', 'remoteBinding'] as const;
  return fields.every((field) => intent[field] === receipt[field]) && receiptSchema.safeParse(receipt).success;
}

// A path relative to the job's folder that stays in it: non-empty /-separated parts, none empty,
// . or .., no backslash, no leading ~, no control character.
export function safeArtifactPath(path: string): boolean {
  return path !== '' && !path.startsWith('~') && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// Whether an effect is settled as its attempt's disposition requires. A receipt stands beside no
// proof but the present one it came with: a recorded absence is final, and a conflicting or
// unavailable stop is settled only by an explicit resolution. An active attempt's effect may
// still be open; a completed attempt's ran (a receipt) or is proven absent; an interrupted
// attempt's is proven absent (it ended without it).
export function effectSettled({ receipt, proof }: EffectRecord, disposition: AttemptRecord['disposition']): boolean {
  const absent = proof?.kind === 'absent';
  if (receipt !== undefined && proof !== undefined && proof.kind !== 'present') {
    return false;
  }
  return disposition === 'active' || absent || (disposition === 'completed' && receipt !== undefined);
}

// The rules the shape alone does not hold: the cursor's attempt is an attempt of its step and the
// only active one; each result is keyed by its step; decision IDs are distinct and the staged one
// is not applied; artifacts stay in the job's folder; an effect's records carry its key, each
// derived from its intent, a receipt or present proof matching its intent, each of an attempt of
// the intent's step and settled as that attempt's disposition requires (effectSettled); a session
// is of an attempt of its source step; each decision request holds together and binds this run and
// snapshot (src/workflow-decision-records.ts's entryCoherent), and so does each decision batch (batchCoherent).
function coherent(checkpoint: WorkflowCheckpointV1): boolean {
  return Object.entries(checkpoint.decision_requests ?? {}).every(([key, entry]) => entryCoherent(key, entry, checkpoint)) && coherentRun(checkpoint)
    && Object.entries(checkpoint.decision_batches ?? {}).every(([key, batch]) => batchCoherent(key, batch, checkpoint))
    && Object.entries(checkpoint.continuations ?? {}).every(([key, record]) => continuationCoherent(checkpoint, key, record)) && arbitrationCoherent(checkpoint) && hooksCoherent(checkpoint)
    && (checkpoint.budget_warning === undefined || checkpoint.budget_warning.event_id === budgetEventId(checkpoint.workspace, checkpoint.ticket, checkpoint.created_at, 'budget_warning'))
    && Object.entries(checkpoint.attempts).every(([attempt, record]) => record.design_proof === undefined || designProofCoherent(checkpoint, attempt, record, record.design_proof))
    && deliveredCoherent(checkpoint);
}

// The publication an attempt is bound to, when it is the attempt's own Design review of the iteration;
// undefined for none, for another step's, attempt's or iteration's, and for one the attempt says it
// reused (sourceRef: no hook reads it), which no proof may rest on.
export const ownReview = ({ resultRef: ref, sourceRef }: AttemptRecord, attempt: string, of: number): BoundResultRef | undefined =>
  (sourceRef === undefined && ref?.step === 'design_review' && ref.attempt === attempt && ref.iteration === of ? ref : undefined);

// A design proof holds together: on its own completed attempt of this run and snapshot, naming the
// attempt's step and exactly its own bound publication (ownReview; null: none, or a foreign one) and
// the tree recorded before its reviewer ran (null: none was). A pass or findings needs both; an
// unavailable one may lack either.
function designProofCoherent(checkpoint: WorkflowCheckpointV1, attempt: string, record: AttemptRecord, proof: DesignProofV1): boolean {
  const { result: ref } = proof;
  return record.disposition === 'completed' && proof.attempt === attempt && proof.step === record.stepId
    && proof.workspace === checkpoint.workspace && proof.ticket === checkpoint.ticket && proof.created_at === checkpoint.created_at && proof.snapshot_digest === checkpoint.snapshot_digest
    && canonical(ref) === canonical(ownReview(record, attempt, proof.iteration) ?? null)
    && proof.tree === (record.design_tree ?? null) && (proof.outcome === 'unavailable' || (proof.tree !== null && ref !== null));
}

// The delivered commit names a commit's result of an attempt of the run, bound to exactly it once it
// is bound; one of no attempt of the run is the classic fallback's, on a run pinned to it. Whether
// that attempt completed and passed is the delivery's own check (src/execution/workflow-design-proof.ts):
// the commit is recorded before its attempt completes, and an attempt cut off there is interrupted.
function deliveredCoherent({ delivered_commit: delivered, attempts, superseded }: WorkflowCheckpointV1): boolean {
  if (delivered === undefined) {
    return true;
  }
  const own = Object.hasOwn(attempts, delivered.result.attempt) ? attempts[delivered.result.attempt]! : undefined;
  return delivered.result.step === 'commit' && (delivered.classic === true ? own === undefined && superseded !== undefined
    : own !== undefined && (own.resultRef === undefined || canonical(own.resultRef) === canonical(delivered.result)));
}

// The arbiter's records hold together: each arbitration is of a request of the run, under its ID,
// its attempts numbered from 1 and bound to that request and the run, a resolution it names one the
// arbiter recorded on that request; each notice is of a resolution the arbiter recorded, under its ID.
function arbitrationCoherent(checkpoint: WorkflowCheckpointV1): boolean {
  const requests = checkpoint.decision_requests ?? {};
  const byArbiter = (requestId: string, resolution: string): boolean => Object.hasOwn(requests, requestId) && requests[requestId]!.resolutions.some((each) => each.id === resolution && each.actor === 'arbiter');
  return Object.entries(checkpoint.arbitrations ?? {}).every(([key, record]) => record.request_id === key && Object.hasOwn(requests, key)
    && record.attempts.every((attempt, index) => attempt.n === index + 1 && attempt.receipt.request_id === key && attempt.receipt.created_at === checkpoint.created_at
      && attempt.receipt.snapshot_digest === checkpoint.snapshot_digest && (attempt.resolution === null || byArbiter(key, attempt.resolution))))
    && Object.entries(checkpoint.arbitration_notices ?? {}).every(([key, notice]) => notice.resolution_id === key && byArbiter(notice.request_id, key));
}

// A continuation holds together: a Say's alone carries its request, and a stop's alone goes the stop
// route; a decision's answers a consumed resolution of the run, a command's names an attempt of the
// run; a workflow route's decision is staged or applied under its key, and its destination (once
// begun) an attempt of the step the decision moves to; a journal's Say effect is its own request's,
// with that request's SHA-256.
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

// The attempts that may be active: the cursor's, and each current child attempt of a join whose
// group attempt may be active (a nested group's children within its active branch too).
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

// The unified results an Accept on this attempt may target: its own adapter's, and for a group's
// attempt the adapter attempts of its joined children (the child attempts its completions name).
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

// An attempt's bound fields agree: the result reference names the adapter's attempt (a reference
// needs one), and an Accept targets an attempt id.
function boundCoherently(record: AttemptRecord): boolean {
  const { adapterAttempt, resultRef } = record;
  return resultRef === undefined || (adapterAttempt !== undefined && resultRef.attempt === adapterAttempt && resultRef.path.length > 0);
}

// A join's record holds together: keyed by its plan's group attempt, an attempt of the group; its
// plan's children distinct and each given one current attempt, an attempt of that child; each
// completion of this group attempt, of a planned child at its current attempt, once per child
// attempt, its descendants' results each of an attempt of their own step (that each lies in the
// child's subtree is the store's check against the snapshot).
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

// A checkpoint read back: an object whose schema_version is a number other than 1 is
// unsupported; anything that is not exactly version 1's shape, or breaks its rules, is
// malformed.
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

// A continuation withdrawn on a checkpoint copy, with the Accept it staged on its source attempt (a
// check Accept's, so a withdrawn one leaves no credit): drop, while its decision is only staged (the
// staging cleared); abandon, once its decision was applied but its handler failed with the job still
// at the stop it answers: the destination's attempt and its active children interrupted (nothing ran
// on them), the cursor back at the source attempt, the decision no longer applied, so the next command
// is evaluated where the stop is. inert: no such continuation; conflict: carried out, or not in the
// state the withdrawal needs. A journaled continuation (intent) is withdrawn only by a drop before any
// effect but its Say's was recorded: the refusal of its handler before its first change.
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

// A fresh attempt id of the start, one the checkpoint has not allocated.
export function freshAttempt(checkpoint: Pick<WorkflowCheckpointV1, 'attempts'>, startedAt: string): string {
  let id = newAttemptId(startedAt);
  while (Object.hasOwn(checkpoint.attempts, id)) {
    id = newAttemptId(startedAt);
  }
  return id;
}

// Every node ID of the snapshot's workflow.
export function nodeIds(snapshot: VerifiedSnapshot): Set<string> {
  return new Set(place(snapshot.payload.workflow.flow).map((placed) => placed.node.id));
}

// Whether a join is its group's in the snapshot: a parallel group whose direct children the plan
// names, each once, in declaration order, and each completion's descendant results of proper
// descendants of its child.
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

// Whether a plan is its group's in the snapshot: a parallel group whose direct children the plan
// names, each once, in declaration order.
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

// The rules WorkflowCheckpointStore's changes check on the checkpoint read (src/workflow-checkpoint.ts).
const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

// The Accept set on the cursor's completed attempt (recordAccept's rules): true when set, false when
// the same one is there already; checkpoint_conflict for another target or another Accept.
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

// The join of a group attempt that may run (activeAttempts); checkpoint_conflict otherwise.
export function activeJoin(checkpoint: WorkflowCheckpointV1, groupAttempt: string): JoinRecord {
  const join = checkpoint.joins !== undefined && Object.hasOwn(checkpoint.joins, groupAttempt) ? checkpoint.joins[groupAttempt] : undefined;
  if (join === undefined || checkpoint.attempts[groupAttempt]?.disposition !== 'active' || !activeAttempts(checkpoint).has(groupAttempt)) {
    throw conflict();
  }
  return join;
}

// The checkpoint a change other than initialize needs; checkpoint_conflict without one.
export function existing(checkpoint: WorkflowCheckpointV1 | undefined): WorkflowCheckpointV1 {
  if (checkpoint === undefined) {
    throw conflict();
  }
  return checkpoint;
}

// The cursor's attempt when it is this one and active; checkpoint_conflict otherwise.
export function activeAttempt(checkpoint: WorkflowCheckpointV1, attempt: string): AttemptRecord {
  const record = checkpoint.position.attempt === attempt ? checkpoint.attempts[attempt] : undefined;
  if (record === undefined || record.disposition !== 'active') {
    throw conflict();
  }
  return record;
}

// A completed attempt's record on the checkpoint's copy: completed, the artifacts it kept added once,
// a Design review's proof kept with it, and a completion's E2E comparison kept (a copy) only on an e2e child's or a standalone e2e step's
// attempt, never a parallel group's, which keeps its joined result alone (checkpoint malformed, before
// anything changes).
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

// Refuses (checkpoint_conflict) ending the attempt this way while an effect it intended is not
// settled as that disposition requires (effectSettled).
export function requireSettled(checkpoint: WorkflowCheckpointV1, attempt: string, disposition: 'interrupted' | 'completed'): void {
  if (Object.values(checkpoint.effects).some((records) => records.some((record) => record.intent.attempt === attempt && !effectSettled(record, disposition)))) {
    throw conflict();
  }
}

// The record of an effect's intent by an attempt; checkpoint_conflict when there is none.
export function effectRecordOf(checkpoint: WorkflowCheckpointV1, key: string, attempt: string): EffectRecord {
  const record = (Object.hasOwn(checkpoint.effects, key) ? checkpoint.effects[key]! : []).find((item) => item.intent.attempt === attempt);
  if (record === undefined) {
    throw conflict();
  }
  return record;
}

// A decision as the checkpoint keeps it; malformed otherwise.
export function parseDecision(value: unknown): WorkflowDecision {
  const parsed = decisionSchema.safeParse(value);
  if (!parsed.success) {
    throw stateError('checkpoint', 'malformed');
  }
  return parsed.data as WorkflowDecision;
}
