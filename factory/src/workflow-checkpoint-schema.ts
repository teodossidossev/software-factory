// The checkpoint of a job's frozen workflow (ADR 0006): workflow.checkpoint.json in the job's
// folder, beside workflow.snapshot.json (src/workflow-snapshot.ts), so a job resumes where it was
// after an interruption or a takeover (src/workflow-recovery.ts). Its types, its validation and
// the derivation of an effect's key; src/workflow-checkpoint.ts reads and writes it.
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
import { ATTEMPT_ID, RESULT_SEVERITIES, RESULT_STATUSES } from './review-results.js';
import type { LimitProvider } from './usage-limit.js';
import type { WorkflowContext, WorkflowDecision, WorkflowPosition, WorkflowResult } from './workflow-evaluator.js';
import { CAP_SETTINGS } from './workflow-schema.js';
import { canonicalSha256, isRecord, SHA256, stateError } from './workflow-snapshot.js';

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

export interface AttemptRecord {
  stepId: string;
  startedAt: string;
  usageKeys: UsageKey[];
  disposition: 'active' | 'interrupted' | 'completed';
  // Files the attempt kept, relative to the job's folder.
  artifacts: string[];
}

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
}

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
const result = z.strictObject({ stepId: id, attempt: z.string(), status: z.enum(RESULT_STATUSES), findings: z.array(finding) });
const source = z.strictObject({ stepId: id, attempt: z.string().nullable(), iterations: count, edgeUses });
const providerLimit = z.strictObject({ provider, resets_at: time, policy: z.enum(['auto', 'manual']) });
const edgeRef = { edgeId: id, edgeIndex: count };
const stopReason = z.union([
  z.strictObject({ code: z.enum(['result_mismatch', 'result_needs_human', 'unhandled_result', 'manual_reset']) }),
  z.strictObject({ code: z.literal('human_step'), edgeId: id.optional(), edgeIndex: count.optional() }),
  z.strictObject({ code: z.enum(['edge_cap', 'iteration_cap']), cap: z.int().min(1), ...edgeRef }),
  z.strictObject({ code: z.literal('unresolved_edge_cap'), ...edgeRef }),
  z.strictObject({ code: z.enum(['cost_cap', 'usage_incomplete']), usage: z.enum(['claude_usd', 'codex_tokens']) }),
]);
const rule = z.union([z.strictObject({ kind: z.enum(['entry', 'sequential', 'complete', 'provider_reset']) }), z.strictObject({ kind: z.literal('edge'), ...edgeRef })]);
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
const attemptRecord = z.strictObject({
  stepId: id, startedAt: time, usageKeys: z.array(provider), disposition: z.enum(['active', 'interrupted', 'completed']), artifacts: z.array(z.string()),
});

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
// is of an attempt of its source step.
function coherent(checkpoint: WorkflowCheckpointV1): boolean {
  const { position, attempts, results, decisions, effects, sessions } = checkpoint;
  const cursor = position.attempt === null ? undefined : attempts[position.attempt];
  const active = Object.entries(attempts).filter(([, record]) => record.disposition === 'active');
  const ofStep = (attempt: string, stepId: string): boolean => Object.hasOwn(attempts, attempt) && attempts[attempt]!.stepId === stepId;
  const settled = (record: EffectRecord): boolean => effectSettled(record, attempts[record.intent.attempt]!.disposition);
  return (position.attempt === null || (cursor !== undefined && cursor.stepId === position.stepId))
    && active.every(([attempt]) => attempt === position.attempt)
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

// A decision as the checkpoint keeps it; malformed otherwise.
export function parseDecision(value: unknown): WorkflowDecision {
  const parsed = decisionSchema.safeParse(value);
  if (!parsed.success) {
    throw stateError('checkpoint', 'malformed');
  }
  return parsed.data as WorkflowDecision;
}
