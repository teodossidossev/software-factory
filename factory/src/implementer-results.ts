// The Implementer's attempt results: one immutable file per turn taken from the session's queue and
// per question stop, implementer.result-<attempt>.json in the job's directory (the unified result of
// src/review-results.ts, step implementer, with an implementer extension), the projection of a
// record onto the sequential evaluator's input (src/workflow-evaluator.ts), and the receipt of the
// turn running (implementer.active.json), from which a turn whose runner ended without settling it
// is recorded as interrupted. Nothing here decides for a job: the classic routing drives every job,
// and a record that cannot be written leaves it as it is. A record holds no prompt or question
// text, no tool input, no raw error and no session id.
import { createHash } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { claudeUsage } from './claude-usage.js';
import type { ResultRef } from './decision-records.js';
import { readOwnBytes, readResultBytes } from './decision-settings.js';
import type { OnLimitRule } from './queue-store.js';
import { resultGapLine, writeResultAt } from './review-result-store.js';
import { ATTEMPT_ID, metricsOf, parseResult, RESULT_SCHEMA_VERSION, type ResultMetrics, type ResultStatus, type ReviewResult, type Scrub } from './review-results.js';
import type { FinishedTurn, TurnEnd } from './session.js';
import type { ProviderLimit, WorkflowResult } from './workflow-evaluator.js';

// The classic stem the records go beside, in the job's directory (no file of its own).
export const IMPLEMENTER_STEM = 'implementer.json';
// The receipt of the turn running, in the job's directory.
export const ACTIVE_RECEIPT = 'implementer.active.json';
// A record's name, relative to the job's directory.
const RESULT_FILE = /^implementer\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/;
const SHA256 = /^[0-9a-f]{64}$/;

// What a turn did: implementing, writing the MR text, or resolving a delivery rebase; a question stop is its own kind.
export const TURN_KINDS = ['implementation', 'mr_text', 'rebase'] as const;
export type TurnKind = (typeof TURN_KINDS)[number];
export type ImplementerKind = TurnKind | 'question';
export type ImplementerOutcome = 'done' | 'turn_limit' | 'stall' | 'usage_limit' | 'execution_error' | 'interrupted' | 'question';
export type ImplementerDisposition = 'completed' | 'stopped' | 'continued' | 'resent' | 'parked' | 'interrupted';

// The rows a record may hold: its outcome, status and disposition together.
export const IMPLEMENTER_ROWS: ReadonlyArray<readonly [ImplementerOutcome, ResultStatus, ImplementerDisposition]> = [
  ['done', 'pass', 'completed'],
  ['turn_limit', 'needs_human', 'stopped'],
  ['turn_limit', 'fail', 'continued'],
  ['stall', 'fail', 'resent'],
  ['stall', 'needs_human', 'stopped'],
  ['usage_limit', 'fail', 'parked'],
  ['execution_error', 'fail', 'stopped'],
  ['interrupted', 'needs_human', 'interrupted'],
  ['question', 'needs_human', 'stopped'],
];

export interface ImplementerExtension {
  kind: ImplementerKind;
  outcome: ImplementerOutcome;
  disposition: ImplementerDisposition;
  // A usage limit's provider and absolute reset (ISO UTC); null for every other outcome.
  provider_limit: { provider: 'claude'; resets_at: string } | null;
  // A question's: the record of the turn whose Report asked (null when that iteration has none) and
  // the stop's time (ISO UTC); null for a turn.
  source_result: ResultRef | null;
  stopped_at: string | null;
}

export type ImplementerResult = Omit<ReviewResult, 'step' | 'iteration' | 'exclusions'> & { step: 'implementer'; iteration: number; implementer: ImplementerExtension };

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
// A time as ISO UTC to the millisecond, exactly as Date writes it.
export const isoUtc = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const RESULT_KEYS = ['schema_version', 'step', 'attempt', 'iteration', 'status', 'reason', 'classic_reason', 'reused_from', 'findings', 'omissions', 'evidence', 'metrics', 'implementer'] as const;
const METRIC_KEYS = ['seconds', 'cost_usd', 'tokens', 'model', 'model_version', 'effort', 'role'] as const;
const EXTENSION_KEYS = ['kind', 'outcome', 'disposition', 'provider_limit', 'source_result', 'stopped_at'] as const;

// The metrics of a question: nothing measured.
const NO_METRICS: ResultMetrics = { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' };

// A turn's outcome, status and disposition by how it ended; a failure the settlement read as a usage
// limit (limited) parks.
export function turnRow(end: TurnEnd, limited: boolean): readonly [ImplementerOutcome, ResultStatus, ImplementerDisposition] {
  switch (end.kind) {
    case 'done':
      return IMPLEMENTER_ROWS[0]!;
    case 'turn_limit':
      return end.continued ? IMPLEMENTER_ROWS[2]! : IMPLEMENTER_ROWS[1]!;
    case 'stall':
      return end.resent ? IMPLEMENTER_ROWS[3]! : IMPLEMENTER_ROWS[4]!;
    case 'failed':
      return limited ? IMPLEMENTER_ROWS[5]! : IMPLEMENTER_ROWS[6]!;
    case 'interrupted':
      return IMPLEMENTER_ROWS[7]!;
  }
}

function record(attempt: string, iteration: number, status: ResultStatus, metrics: ResultMetrics, implementer: ImplementerExtension): ImplementerResult {
  return {
    schema_version: RESULT_SCHEMA_VERSION, step: 'implementer', attempt, iteration, status, reason: null, classic_reason: null, reused_from: null,
    findings: [], omissions: [], evidence: [], metrics, implementer,
  };
}

// What a turn's record needs beside the finished turn: its iteration and kind (both as at its
// dequeue), the time it settled, the settings' model (SF_MODEL), and the usage limit's absolute reset
// when the settlement read one.
export interface TurnContext {
  iteration: number;
  kind: TurnKind;
  endedAt: string;
  model: string | undefined;
  limit?: { resets_at: string } | undefined;
}

// The measurements of a finished turn: dequeue to settlement, the session's USD growth, the SDK's
// tokens (cache writes in input, cache reads in cached_input), the settings' model and the init's.
export function turnMetrics(turn: FinishedTurn, context: Pick<TurnContext, 'endedAt' | 'model'>, scrub: Scrub): ResultMetrics {
  return metricsOf({
    startedAt: turn.startedAt, endedAt: context.endedAt, costUsd: turn.costUsd, tokens: turn.result === undefined ? null : claudeUsage(turn.result).tokens,
    model: context.model ?? null, reported: turn.model ?? null, effort: null, role: 'only',
  }, scrub);
}

// The record of a finished turn.
export function turnResult(turn: FinishedTurn, context: TurnContext, scrub: Scrub): ImplementerResult {
  const limited = turn.end.kind === 'failed' && context.limit !== undefined;
  const [outcome, status, disposition] = turnRow(turn.end, limited);
  return record(turn.attempt, context.iteration, status, turnMetrics(turn, context, scrub), {
    kind: context.kind, outcome, disposition, provider_limit: limited ? { provider: 'claude', resets_at: context.limit!.resets_at } : null, source_result: null, stopped_at: null,
  });
}

// The record of a turn recovered as interrupted from its receipt: nothing of it was measured.
export function interruptedResult(receipt: ActiveReceipt): ImplementerResult {
  return record(receipt.attempt, receipt.iteration, 'needs_human', NO_METRICS, {
    kind: receipt.kind, outcome: 'interrupted', disposition: 'interrupted', provider_limit: null, source_result: null, stopped_at: null,
  });
}

// The record of a question stop: the stop's iteration and time, its attempt (attemptId of that
// time), and the record of the turn whose Report asked, when its iteration saved one.
export function questionResult(attempt: string, iteration: number, stoppedAt: string, source: ResultRef | null): ImplementerResult {
  return record(attempt, iteration, 'needs_human', NO_METRICS, {
    kind: 'question', outcome: 'question', disposition: 'stopped', provider_limit: null, source_result: source === null ? null : { path: source.path, sha256: source.sha256 }, stopped_at: stoppedAt,
  });
}

// A reference as a record may name it: exactly a path and a sha256, the path a record's own name.
export function resultRefOf(value: unknown): ResultRef | undefined {
  return isObject(value) && sameKeys(value, ['path', 'sha256']) && typeof value.path === 'string' && RESULT_FILE.test(value.path) && typeof value.sha256 === 'string' && SHA256.test(value.sha256)
    ? { path: value.path, sha256: value.sha256 }
    : undefined;
}

// The implementer extension as read back, against the record's status and metrics; undefined when it
// breaks the contract.
function readExtension(value: unknown, status: ResultStatus, metrics: Record<string, unknown>, attempt: string): ImplementerExtension | undefined {
  if (!isObject(value) || !sameKeys(value, EXTENSION_KEYS)) {
    return undefined;
  }
  const { kind, outcome, disposition, provider_limit: limit, source_result: source, stopped_at: stoppedAt } = value;
  if (!IMPLEMENTER_ROWS.some(([o, s, d]) => o === outcome && s === status && d === disposition)) {
    return undefined;
  }
  const question = kind === 'question';
  if (question !== (outcome === 'question') || !(question || (TURN_KINDS as readonly unknown[]).includes(kind))) {
    return undefined;
  }
  const limited = outcome === 'usage_limit';
  if (limited ? !(isObject(limit) && sameKeys(limit, ['provider', 'resets_at']) && limit.provider === 'claude' && isoUtc(limit.resets_at)) : limit !== null) {
    return undefined;
  }
  if (question) {
    const unmeasured = METRIC_KEYS.every((key) => key === 'role' || metrics[key] === null);
    if (!isoUtc(stoppedAt) || !attempt.startsWith(stoppedAt.replace(/[-:.]/g, '')) || !(source === null || resultRefOf(source) !== undefined) || !unmeasured) {
      return undefined;
    }
  } else if (source !== null || stoppedAt !== null) {
    return undefined;
  }
  return {
    kind: kind as ImplementerKind, outcome: outcome as ImplementerOutcome, disposition: disposition as ImplementerDisposition,
    provider_limit: limited ? { provider: 'claude', resets_at: (limit as { resets_at: string }).resets_at } : null,
    source_result: source === null ? null : resultRefOf(source)!, stopped_at: question ? (stoppedAt as string) : null,
  };
}

const nonnegative = (value: unknown): boolean => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);

// The raw metrics as metricsOf makes them for the Implementer: seconds and USD null or nonnegative,
// tokens null or exactly input, cached_input and output, no effort, and a model_version only
// beside another model.
function ownMetrics(metrics: Record<string, unknown>): boolean {
  const { seconds, cost_usd: cost, tokens, model, model_version: version, effort } = metrics;
  const counted = tokens === null || (isObject(tokens) && sameKeys(tokens, ['input', 'cached_input', 'output']));
  return nonnegative(seconds) && nonnegative(cost) && counted && effort === null && (version === null || (typeof version === 'string' && version !== model));
}

// A record as read back: the v1 result keys but exclusions, exactly, as parseResult reads them,
// step implementer with a positive iteration, no reason, reuse, finding, evidence or omission,
// metrics without codex in the role only (ownMetrics), and the extension's table and fields; else undefined.
export function parseImplementerResult(value: unknown): ImplementerResult | undefined {
  if (!isObject(value) || !sameKeys(value, RESULT_KEYS) || !isObject(value.metrics) || !sameKeys(value.metrics, METRIC_KEYS) || !ownMetrics(value.metrics)) {
    return undefined;
  }
  const parsed = parseResult(value);
  if (parsed === undefined || parsed.step !== 'implementer' || !positive(parsed.iteration) || parsed.reason !== null || parsed.classic_reason !== null || parsed.reused_from !== null
    || parsed.findings.length > 0 || parsed.evidence.length > 0 || parsed.omissions.length > 0 || parsed.metrics.role !== 'only') {
    return undefined;
  }
  const implementer = readExtension(value.implementer, parsed.status, value.metrics, parsed.attempt);
  if (implementer === undefined) {
    return undefined;
  }
  const { exclusions: _none, ...rest } = parsed;
  return { ...rest, step: 'implementer', iteration: parsed.iteration, implementer };
}

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// The job's directory when it is one of its own (not a link, a directory); throws otherwise.
async function ownJobDir(jobDir: string): Promise<void> {
  const found = await lstat(jobDir);
  if (found.isSymbolicLink() || !found.isDirectory()) {
    throw new Error('not a directory of its own');
  }
}

// Writes a record once, never over another (writeResultAt beside the job's implementer.json), and
// returns its reference: the job-relative path and the sha256 of the bytes written. Throws on failure.
export async function recordImplementerResult(jobDir: string, result: ImplementerResult): Promise<ResultRef> {
  // Only a record the reader takes back is written.
  if (parseImplementerResult(JSON.parse(JSON.stringify(result))) === undefined) {
    throw new Error('not a valid Implementer record');
  }
  await ownJobDir(jobDir);
  const written = await writeResultAt(join(jobDir, IMPLEMENTER_STEM), result);
  const path = `implementer.result-${result.attempt}.json`;
  if (written !== join(jobDir, path)) {
    throw new Error('the record was written under another name');
  }
  const bytes = await readOwnBytes(written);
  if (bytes === undefined) {
    throw new Error('the record is gone');
  }
  return { path, sha256: digest(bytes) };
}

// The record a reference names: exactly a record's name in the job's directory, a regular file
// (readResultBytes: of a single link too with evidence) whose bytes have its sha256, that parses as a record of the
// attempt its name holds; undefined for anything else (missing, linked, changed or malformed). With
// evidence: the record with its bytes and their SHA-256.
export async function readImplementerResult(jobDir: string, ref: ResultRef): Promise<ImplementerResult | undefined>;
export async function readImplementerResult(jobDir: string, ref: ResultRef, options: { evidence: true }): Promise<{ result: ImplementerResult; bytes: Buffer; sha256: string } | undefined>;
export async function readImplementerResult(jobDir: string, ref: ResultRef, options?: { evidence: true }): Promise<ImplementerResult | { result: ImplementerResult; bytes: Buffer; sha256: string } | undefined> {
  const match = typeof ref?.path === 'string' ? RESULT_FILE.exec(ref.path) : null;
  if (match === null || !ATTEMPT_ID.test(match[1]!) || typeof ref.sha256 !== 'string' || !SHA256.test(ref.sha256)) {
    return undefined;
  }
  try {
    await ownJobDir(jobDir);
    const read = await readResultBytes(join(jobDir, ref.path), options?.evidence === true);
    if (read === undefined || read.sha256 !== ref.sha256) {
      return undefined;
    }
    const parsed = parseImplementerResult(JSON.parse(read.bytes.toString('utf8')));
    if (parsed === undefined || parsed.attempt !== match[1]) {
      return undefined;
    }
    return options?.evidence === true ? { result: parsed, bytes: read.bytes, sha256: read.sha256 } : parsed;
  } catch { // unreadable, linked, not a regular file or not JSON: no record
    return undefined;
  }
}

// The record of an attempt, by its ID: the file named after it in the job's directory, a regular file
// that parses as that attempt's record; undefined for anything else (missing, linked or malformed).
export async function readAttemptResult(jobDir: string, attempt: string): Promise<ImplementerResult | undefined> {
  if (!ATTEMPT_ID.test(attempt)) {
    return undefined;
  }
  try {
    await ownJobDir(jobDir);
    const bytes = await readOwnBytes(join(jobDir, `implementer.result-${attempt}.json`));
    const parsed = bytes === undefined ? undefined : parseImplementerResult(JSON.parse(bytes.toString('utf8')));
    return parsed?.attempt === attempt ? parsed : undefined;
  } catch { // unreadable, linked, not a regular file or not JSON: no record
    return undefined;
  }
}

// Whether a turn's logged message is the provider's on its prompt: any but Claude Code's report that
// it could not start.
export const providerMessage = (message: unknown): boolean => message !== undefined && (message as { startup_failure_reason?: unknown } | null)?.startup_failure_reason === undefined;

// The evaluator's policy at a provider reset, from queue.json's on_limit: wait is manual, both
// resume rules auto.
export const evaluatorPolicy = (rule: OnLimitRule): ProviderLimit['policy'] => (rule === 'wait' ? 'manual' : 'auto');

// What the evaluator takes of a record: its kind and disposition, and, for a question and an
// implementation turn that completed, stopped or parked, the result for stepId (with its provider
// limit and the caller's policy for a usage limit). A delivery turn, a continuation, a resend and
// an interruption give no result: an interrupted turn runs again as a new attempt, charging nothing.
export function implementerWorkflowInput(result: ImplementerResult, stepId: string, policy: ProviderLimit['policy']): {
  kind: ImplementerKind;
  disposition: ImplementerDisposition;
  result?: WorkflowResult;
  providerLimit?: ProviderLimit;
} {
  const { kind, disposition, provider_limit: limit } = result.implementer;
  const projected = kind === 'question' || (kind === 'implementation' && (disposition === 'completed' || disposition === 'stopped' || disposition === 'parked'));
  if (!projected) {
    return { kind, disposition };
  }
  return {
    kind, disposition, result: { stepId, attempt: result.attempt, status: result.status, findings: [...result.findings] },
    ...(limit === null ? {} : { providerLimit: { provider: limit.provider, resets_at: limit.resets_at, policy } }),
  };
}

// The receipt of the turn running: the job's created_at, the turn's start, iteration, attempt and kind.
export interface ActiveReceipt {
  created_at: string;
  started_at: string;
  iteration: number;
  attempt: string;
  kind: TurnKind;
}

const RECEIPT_KEYS = ['created_at', 'started_at', 'iteration', 'attempt', 'kind'] as const;

export function parseReceipt(value: unknown): ActiveReceipt | undefined {
  if (!isObject(value) || !sameKeys(value, RECEIPT_KEYS) || typeof value.created_at !== 'string' || !isoUtc(value.started_at) || !positive(value.iteration)
    || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt) || !(TURN_KINDS as readonly unknown[]).includes(value.kind)) {
    return undefined;
  }
  return { created_at: value.created_at, started_at: value.started_at, iteration: value.iteration, attempt: value.attempt, kind: value.kind as TurnKind };
}

// The receipt in the job's directory; undefined when there is none, null when it cannot be read as one.
export async function readReceipt(jobDir: string): Promise<ActiveReceipt | null | undefined> {
  try {
    await ownJobDir(jobDir);
    const bytes = await readOwnBytes(join(jobDir, ACTIVE_RECEIPT));
    return bytes === undefined ? undefined : (parseReceipt(JSON.parse(bytes.toString('utf8'))) ?? null);
  } catch { // linked, not a regular file or not JSON: not a receipt
    return null;
  }
}

// Writes the receipt atomically, mode 0600. Throws on failure.
export async function writeReceipt(jobDir: string, receipt: ActiveReceipt): Promise<void> {
  await ownJobDir(jobDir);
  await writeFileAtomic(join(jobDir, ACTIVE_RECEIPT), Buffer.from(`${JSON.stringify(receipt)}\n`), 0o600);
}

// Removes the receipt when it is the one of attempt for the job created at createdAt; another
// (a later turn's, another job's) stays. Throws on failure.
export async function clearReceipt(jobDir: string, createdAt: string, attempt: string): Promise<void> {
  const receipt = await readReceipt(jobDir);
  if (receipt !== undefined && receipt !== null && receipt.created_at === createdAt && receipt.attempt === attempt) {
    await rm(join(jobDir, ACTIVE_RECEIPT), { force: true });
  }
}

// After the runner of the job (created at createdAt) ended: a receipt left by a turn it never
// settled is recorded as interrupted, unless a valid record of that attempt exists already (it
// wins), and then removed. A receipt of another job, or one that cannot be read, stays. Never
// throws: a gap is logged as one line. Returns what it did.
export async function recoverInterrupted(jobDir: string, site: { workspace: string; ticket: string }, createdAt: string, log: (line: string) => void = (line) => console.error(line)): Promise<'none' | 'recorded' | 'kept' | 'gap'> {
  try {
    const receipt = await readReceipt(jobDir);
    if (receipt === undefined) {
      return 'none';
    }
    if (receipt === null || receipt.created_at !== createdAt) {
      return receipt === null ? (log(resultGapLine(site, 'implementer')), 'gap') : 'none';
    }
    const valid = (await readAttemptResult(jobDir, receipt.attempt)) !== undefined;
    if (!valid) {
      await recordImplementerResult(jobDir, interruptedResult(receipt));
    }
    await clearReceipt(jobDir, createdAt, receipt.attempt);
    return valid ? 'kept' : 'recorded';
  } catch { // the record only: the classic outcome is untouched
    log(resultGapLine(site, 'implementer'));
    return 'gap';
  }
}
