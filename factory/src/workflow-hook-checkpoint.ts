// Record workflow hook receipts and stage scrubbed results for replay (ADR 0006, Hooks).
// Receipts never contain hook streams. The first recorded failure stops the run.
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

export const HOOK_FAILURE_REASONS = [
  'invalid_script_id', 'script_missing', 'script_invalid', 'script_changed', 'guard_refused', 'exit_nonzero', 'timeout', 'input_overflow', 'output_overflow', 'invalid_output', 'invalid_evidence',
] as const;
export type HookFailureReason = (typeof HOOK_FAILURE_REASONS)[number];

export const HOOK_FAILED = 'hook_failed' as const;
export const HOOK_FAILED_MESSAGE = 'A workflow hook failed.';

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

// After hooks read the saved, scrubbed original. Its evidence comes from the bound result.
// A null ref means the attempt has no bound result.
export interface HookStagedResult {
  original: WorkflowResult;
  ref: BoundResultRef | null;
}

export const receiptKey = (attempt: string, trigger: HookTrigger, event: HookEvent, hookId: string): string => `${attempt}/${trigger}/${event ?? '-'}/${hookId}`;

// A hook_failed request binds the digest of the saved receipt.
export const receiptSha256 = (receipt: HookReceiptV1): string => canonicalSha256(receipt);

const time = z.iso.datetime().refine((text) => Number.isFinite(Date.parse(text)));
const findingSchema = z.strictObject({ severity: z.enum(RESULT_SEVERITIES), path: z.string().nullable(), line: z.int().min(1).nullable(), text: z.string(), source: z.string() });
export const resultEvidenceSchema = z.strictObject({ kind: z.enum(EVIDENCE_KINDS), path: z.string().min(1), note: z.string(), producer: z.string(), created_at: z.string() });
const additionsSchema = z.strictObject({ findings: z.array(findingSchema), evidence: z.array(resultEvidenceSchema) });
export const hookReceiptSchema = z.strictObject({
  schema_version: z.literal(1), key: z.string().min(1), attempt: z.string().regex(ATTEMPT_ID), step_id: z.string().min(1), trigger: z.enum(HOOK_TRIGGERS), event: z.literal('started').nullable(),
  hook_id: z.string().regex(HOOK_ID_PATTERN), started_at: time, ended_at: time, outcome: z.enum(['ok', 'failed']), reason: z.enum(HOOK_FAILURE_REASONS).nullable(), additions: additionsSchema.nullable(),
});

export function receiptCoherent(receipt: HookReceiptV1): boolean {
  const failed = receipt.outcome === 'failed';
  return receipt.key === receiptKey(receipt.attempt, receipt.trigger, receipt.event, receipt.hook_id) && (receipt.event === 'started') === (receipt.trigger === 'during')
    && failed === (receipt.reason !== null) && failed === (receipt.additions === null) && (receipt.trigger === 'after' || (receipt.additions?.evidence.length ?? 0) === 0)
    && (receipt.additions?.findings ?? []).every((finding) => finding.source === receipt.hook_id);
}

// Withhold the line number when the path cannot be shown.
export function scrubFinding(finding: ResultFinding, scrub: Scrub): ResultFinding {
  const path = finding.path === null ? null : safePath(finding.path, scrub);
  return { severity: finding.severity, path, line: path === null ? null : safeLine(finding.line), text: safeText(finding.text, scrub), source: safeText(finding.source, scrub) };
}

// Redact findings. Preserve evidence entries as supplied.
export const scrubResult = (result: WorkflowResult, scrub: Scrub): WorkflowResult => ({
  stepId: result.stepId, attempt: result.attempt, status: result.status, findings: result.findings.map((finding) => scrubFinding(finding, scrub)),
  ...(result.evidence !== undefined ? { evidence: result.evidence.map((entry) => ({ ...entry })) } : {}),
});

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');

// A hook can record only for the cursor's attempt or one reached through its current joins.
// The attempt must be active.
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

// Reject stale, duplicate or invalid receipts with checkpoint_conflict.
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

export const receiptOf = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>, key: string): HookReceiptV1 | undefined => (checkpoint.hook_receipts ?? []).find((each) => each.key === key);

// The first recorded failure is the durable stop.
export const hookStopOf = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>): HookReceiptV1 | undefined => (checkpoint.hook_receipts ?? []).find((each) => each.outcome === 'failed');

// Successful receipts retain their checkpoint order.
export const attemptReceipts = (checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts'>, attempt: string): HookReceiptV1[] => (checkpoint.hook_receipts ?? []).filter((each) => each.attempt === attempt && each.outcome === 'ok');

const TRIGGER_ORDER: Readonly<Record<HookTrigger, number>> = { before: 0, during: 1, after: 2 };

// Order additions by trigger, keeping receipt order within each trigger.
// A hook's blocker or major finding changes a pass to findings.
// Supply only successful receipts from the original result's attempt.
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

// Stage before running after hooks so they read the saved, scrubbed result.
// Return false if the scrubbed result and reference already match. Conflicting data is refused.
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

// A hook_failed request needs a matching failed receipt. This check passes for other causes.
export function hookReceiptProved(checkpoint: Pick<WorkflowCheckpointV1, 'hook_receipts' | 'created_at' | 'snapshot_digest'> | undefined, request: WorkflowDecisionRequestV1): boolean {
  const { cause } = request;
  if (cause.kind !== 'infrastructure' || cause.code !== HOOK_FAILED) {
    return true;
  }
  const receipt = checkpoint === undefined ? undefined : receiptOf(checkpoint, cause.receipt_key);
  return receipt !== undefined && receipt.outcome === 'failed' && receiptSha256(receipt) === cause.receipt_sha256 && receipt.attempt === request.origin.attempt
    && receipt.step_id === request.origin.step_id && checkpoint!.created_at === request.created_at && checkpoint!.snapshot_digest === request.snapshot_digest;
}

// A missing or mismatched hook_failed receipt invalidates the checkpoint on write and pickup.
export function hooksCoherent(checkpoint: WorkflowCheckpointV1): boolean {
  const keys = new Set<string>();
  return (checkpoint.hook_receipts ?? []).every((receipt) => {
    const fresh = !keys.has(receipt.key);
    keys.add(receipt.key);
    return fresh && receiptCoherent(receipt) && checkpoint.attempts[receipt.attempt]?.stepId === receipt.step_id;
  }) && Object.entries(checkpoint.hook_results ?? {}).every(([attempt, staged]) => checkpoint.attempts[attempt]?.stepId === staged.original.stepId && staged.original.attempt.length > 0)
    && Object.values(checkpoint.decision_requests ?? {}).every((entry) => hookReceiptProved(checkpoint, entry.request));
}
