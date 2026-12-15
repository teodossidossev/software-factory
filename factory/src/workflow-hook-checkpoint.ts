// What a workflow job's hooks leave in its checkpoint (ADR 0006, hooks; the runtime:
// src/execution/workflow-hooks.ts): the receipts of its hook runs, the original result an attempt's
// after hooks read, and the result routing takes once the hooks added to it. Also the scrubbing of a
// result as the checkpoint keeps it (scrubFinding, scrubResult).
//
// A receipt (HookReceiptV1) is keyed by the attempt, the trigger (before, during, after), the event
// (started, during alone; else null) and the hook's ID, in the order the hooks ran; it keeps the
// UTC start and end and either what the hook added (findings, each with the hook's ID as its source;
// an after hook's evidence citations) or the fixed reason it failed (HOOK_FAILURE_REASONS), never
// its streams. A receipt of an attempt that may no longer run (stale) or one whose key is there
// already (a duplicate) is refused (checkpoint_conflict). The first failed receipt of a run is its
// durable stop: nothing routes on that run again (hookStopOf).
//
// The effective result (effectiveResult): the original's findings, then each receipt's additions in
// trigger order, its evidence the original's, then each after hook's citations; a pass that gains a
// blocker or major finding becomes findings.
import { z } from 'zod';
import { FactoryError } from './errors.js';
import { ATTEMPT_ID, EVIDENCE_KINDS, RESULT_SEVERITIES, type ResultEvidence, type ResultFinding, safeLine, safePath, safeText, type Scrub } from './review-results.js';
import type { BoundResultRef, WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import type { WorkflowDecisionRequestV1 } from './workflow-decision-records.js';
import type { WorkflowResult } from './workflow-evaluator.js';
import { BLOCKING_SEVERITIES, HOOK_ID_PATTERN } from './workflow-schema.js';
import { canonicalSha256 } from './workflow-snapshot.js';

export const HOOK_TRIGGERS = ['before', 'during', 'after'] as const;
export type HookTrigger = (typeof HOOK_TRIGGERS)[number];
export type HookEvent = 'started' | null;

// Why a hook failed: its script's ID, a missing or unusable script (not a regular file of one link
// in the settings' own hooks folder), bytes that are not the registered ones, the guard's refusal,
// a nonzero exit, its limit, an input or output over its bound, output that is not the protocol's
// object, and evidence it cites that is not the attempt's own.
export const HOOK_FAILURE_REASONS = [
  'invalid_script_id', 'script_missing', 'script_invalid', 'script_changed', 'guard_refused', 'exit_nonzero', 'timeout', 'input_overflow', 'output_overflow', 'invalid_output', 'invalid_evidence',
] as const;
export type HookFailureReason = (typeof HOOK_FAILURE_REASONS)[number];

// The stop of a failed hook, its row's words in src/stops.ts and web/stop-words.ts.
export const HOOK_FAILED = 'hook_failed' as const;
export const HOOK_FAILED_MESSAGE = 'A workflow hook failed.';

// What a hook added: its findings and an after hook's evidence citations.
export interface HookAdditions {
  findings: ResultFinding[];
  evidence: ResultEvidence[];
}

export interface HookReceiptV1 {
  schema_version: 1;
  key: string;
  attempt: string;
  step_id: string;
  trigger: HookTrigger;
  event: HookEvent;
  hook_id: string;
  started_at: string;
  ended_at: string;
  outcome: 'ok' | 'failed';
  reason: HookFailureReason | null;
  additions: HookAdditions | null;
}

// The original result an attempt's after hooks read, as kept (scrubbed, its evidence the bound
// result's own), and the bound result it came from (none for a step that publishes none).
export interface HookStagedResult {
  original: WorkflowResult;
  ref: BoundResultRef | null;
}

// A receipt's key: the attempt, the trigger, the event (none: -) and the hook's ID.
export const receiptKey = (attempt: string, trigger: HookTrigger, event: HookEvent, hookId: string): string => `${attempt}/${trigger}/${event ?? '-'}/${hookId}`;

// A receipt's canonical SHA-256 (a hook_failed request binds it).
export const receiptSha256 = (receipt: HookReceiptV1): string => canonicalSha256(receipt);

const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const findingSchema = z.strictObject({ severity: z.enum(RESULT_SEVERITIES), path: z.string().nullable(), line: z.int().min(1).nullable(), text: z.string(), source: z.string() });
export const resultEvidenceSchema = z.strictObject({ kind: z.enum(EVIDENCE_KINDS), path: z.string().min(1), note: z.string(), producer: z.string(), created_at: z.string() });
const additionsSchema = z.strictObject({ findings: z.array(findingSchema), evidence: z.array(resultEvidenceSchema) });
export const hookReceiptSchema = z.strictObject({
  schema_version: z.literal(1), key: z.string().min(1), attempt: z.string().regex(ATTEMPT_ID), step_id: z.string().min(1), trigger: z.enum(HOOK_TRIGGERS), event: z.literal('started').nullable(),
  hook_id: z.string().regex(HOOK_ID_PATTERN), started_at: time, ended_at: time, outcome: z.enum(['ok', 'failed']), reason: z.enum(HOOK_FAILURE_REASONS).nullable(), additions: additionsSchema.nullable(),
});

// Whether a receipt holds together: its key derived, the event only during's, a failure with its
// reason and no additions, a success with additions and no reason, evidence only an after hook's.
export function receiptCoherent(receipt: HookReceiptV1): boolean {
  const failed = receipt.outcome === 'failed';
  return receipt.key === receiptKey(receipt.attempt, receipt.trigger, receipt.event, receipt.hook_id) && (receipt.event === 'started') === (receipt.trigger === 'during')
    && failed === (receipt.reason !== null) && failed === (receipt.additions === null) && (receipt.trigger === 'after' || (receipt.additions?.evidence.length ?? 0) === 0)
    && (receipt.additions?.findings ?? []).every((finding) => finding.source === receipt.hook_id);
}

// A finding as kept: its text and source redacted, a path that is not safe withheld with its line.
export function scrubFinding(finding: ResultFinding, scrub: Scrub): ResultFinding {
  const path = finding.path === null ? null : safePath(finding.path, scrub);
  return { severity: finding.severity, path, line: path === null ? null : safeLine(finding.line), text: safeText(finding.text, scrub), source: safeText(finding.source, scrub) };
}

// A result as kept: its findings scrubbed, its evidence (when it has any) as it is.
export const scrubResult = (result: WorkflowResult, scrub: Scrub): WorkflowResult => ({
  stepId: result.stepId, attempt: result.attempt, status: result.status, findings: result.findings.map((finding) => scrubFinding(finding, scrub)),
  ...(result.evidence !== undefined ? { evidence: result.evidence.map((entry) => ({ ...entry })) } : {}),
});

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

// The attempts a hook may still record for: active, the cursor's or a current child of its join.
function runnable(checkpoint: WorkflowCheckpointV1, attempt: string): boolean {
  const allowed = new Set<string>(checkpoint.position.attempt === null ? [] : [checkpoint.position.attempt]);
  for (let grown = true; grown;) {
    grown = false;
    for (const [group, join] of Object.entries(checkpoint.joins ?? {})) {
      for (const child of allowed.has(group) ? Object.values(join.childAttempts) : []) {
        grown ||= !allowed.has(child) && Boolean(allowed.add(child));
      }
    }
  }
  return allowed.has(attempt) && checkpoint.attempts[attempt]?.disposition === 'active';
}

// A receipt appended to the checkpoint copy (the file's header): its findings scrubbed; a stale or
// duplicate one, or one that does not hold together, is checkpoint_conflict.
export function addReceipt(next: WorkflowCheckpointV1, receipt: HookReceiptV1, scrub: Scrub): void {
  const kept: HookReceiptV1 = {
    ...receipt,
    additions: receipt.additions === null ? null : { findings: receipt.additions.findings.map((finding) => scrubFinding(finding, scrub)), evidence: receipt.additions.evidence.map((entry) => ({ ...entry })) },
  };
  const receipts = next.hook_receipts ?? [];
  if (!hookReceiptSchema.safeParse(kept).success || !receiptCoherent(kept) || receipts.some((each) => each.key === kept.key) || !runnable(next, kept.attempt)
    || next.attempts[kept.attempt]!.stepId !== kept.step_id) {
    throw conflict();
  }
  next.hook_receipts = [...receipts, kept];
}

// The receipt of a key, when the checkpoint holds it.
export const receiptOf = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>, key: string): HookReceiptV1 | undefined => (checkpoint.hook_receipts ?? []).find((each) => each.key === key);

// The run's durable hook stop: its first failed receipt; undefined when none failed.
export const hookStopOf = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>): HookReceiptV1 | undefined => (checkpoint.hook_receipts ?? []).find((each) => each.outcome === 'failed');

// The ok receipts of an attempt, in the order they were recorded (trigger order).
export const attemptReceipts = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>, attempt: string): HookReceiptV1[] => (checkpoint.hook_receipts ?? []).filter((each) => each.attempt === attempt && each.outcome === 'ok');

const TRIGGER_ORDER: Readonly<Record<HookTrigger, number>> = { before: 0, during: 1, after: 2 };

// The effective result (the file's header) of an original and its attempt's ok receipts.
export function effectiveResult(original: WorkflowResult, receipts: readonly HookReceiptV1[]): WorkflowResult {
  const ordered = [...receipts].sort((a, b) => TRIGGER_ORDER[a.trigger] - TRIGGER_ORDER[b.trigger]);
  const findings = [...original.findings, ...ordered.flatMap((receipt) => receipt.additions?.findings ?? [])];
  const cited = ordered.flatMap((receipt) => receipt.additions?.evidence ?? []);
  const blocking = ordered.some((receipt) => (receipt.additions?.findings ?? []).some((finding) => (BLOCKING_SEVERITIES as readonly string[]).includes(finding.severity)));
  if (ordered.every((receipt) => (receipt.additions?.findings.length ?? 0) === 0 && (receipt.additions?.evidence.length ?? 0) === 0)) {
    return original;
  }
  return {
    ...original, status: original.status === 'pass' && blocking ? 'findings' : original.status, findings,
    ...(original.evidence !== undefined || cited.length > 0 ? { evidence: [...(original.evidence ?? []), ...cited] } : {}),
  };
}

// The original kept for an attempt's after hooks, by the store's amend (inert when the same is kept).
export function stageResult(next: WorkflowCheckpointV1, attempt: string, staged: HookStagedResult, scrub: Scrub): boolean {
  if (!runnable(next, attempt)) {
    throw conflict();
  }
  const kept: HookStagedResult = { original: scrubResult(staged.original, scrub), ref: staged.ref === null ? null : { ...staged.ref } };
  const before = next.hook_results?.[attempt];
  if (before !== undefined) {
    if (canonicalSha256(before) === canonicalSha256(kept)) {
      return false;
    }
    throw conflict();
  }
  next.hook_results = { ...next.hook_results, [attempt]: kept };
  return true;
}

// Whether a hook_failed request is proved by its receipt: the receipt its key names, failed, whose
// canonical SHA-256 is the one bound, of the request's step and attempt, on the request's run and
// snapshot. A request of any other cause: true.
export function hookReceiptProved(checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts' | 'created_at' | 'snapshot_digest'> | undefined, request: WorkflowDecisionRequestV1): boolean {
  const { cause } = request;
  if (cause.kind !== 'infrastructure' || cause.code !== HOOK_FAILED) {
    return true;
  }
  const receipt = checkpoint === undefined ? undefined : receiptOf(checkpoint, cause.receipt_key);
  return receipt !== undefined && receipt.outcome === 'failed' && receiptSha256(receipt) === cause.receipt_sha256 && receipt.attempt === request.origin.attempt
    && receipt.step_id === request.origin.step_id && checkpoint!.created_at === request.created_at && checkpoint!.snapshot_digest === request.snapshot_digest;
}

// Whether the hook records of a checkpoint hold together: each receipt of an attempt of the run and
// of that attempt's step, coherent, keys distinct; each staged original of an attempt of the run;
// each hook_failed request proved by its receipt (hookReceiptProved), so one that is not is refused
// where it is staged, and a checkpoint that holds one fails its checks at pickup (invalid recovery data).
export function hooksCoherent(checkpoint: WorkflowCheckpointV1): boolean {
  const keys = new Set<string>();
  return (checkpoint.hook_receipts ?? []).every((receipt) => {
    const fresh = !keys.has(receipt.key);
    keys.add(receipt.key);
    return fresh && receiptCoherent(receipt) && checkpoint.attempts[receipt.attempt]?.stepId === receipt.step_id;
  }) && Object.entries(checkpoint.hook_results ?? {}).every(([attempt, staged]) => checkpoint.attempts[attempt]?.stepId === staged.original.stepId && staged.original.attempt.length > 0)
    && Object.values(checkpoint.decision_requests ?? {}).every((entry) => hookReceiptProved(checkpoint, entry.request));
}
