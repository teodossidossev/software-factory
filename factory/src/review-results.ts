// The unified result of one completed attempt of a review step: the Claude review, the Codex gate,
// the last review, the simplification pass and the Task check, each mapped from what the attempt
// itself ended with (its own items, before any round or ledger filtering) to one shape: a status, its
// findings by severity and location, and its measurements. Results are written beside the classic
// files (src/review-result-store.ts) and read only by the dashboard; nothing here decides anything
// for a job. Only the fields below are kept: no error message, no output body, no prompt, no Patch.
// A finding keeps the reviewer's text as the classic file keeps it, with the reviewers' output
// redaction (src/redact.ts); a location that is not safe to keep (a path on the host among them) is
// null, and a Task check does not write it into the finding's text either.
import { randomBytes } from 'node:crypto';
import { lastReviewComments, type LastReviewOutput } from './last-review.js';
import type { ReviewItem } from './review.js';
import type { Suggestion } from './simplify.js';
import type { CheckFinding, CheckRecord, CheckVerdict } from './task-check.js';

export const RESULT_SCHEMA_VERSION = 1;
export const RESULT_STEPS = ['claude_review', 'codex_gate', 'last_review', 'simplify', 'task_check'] as const;
export type ResultStep = (typeof RESULT_STEPS)[number];
export const RESULT_STATUSES = ['pass', 'findings', 'fail', 'needs_human'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];
// The fixed severity order: blocker first, advice last.
export const RESULT_SEVERITIES = ['blocker', 'major', 'nit', 'advice'] as const;
export type ResultSeverity = (typeof RESULT_SEVERITIES)[number];
// The reviewer's role in its step: the only reviewer of the round or one of a joint round's two
// (the Claude review, the gate), the Task check's primary (Claude) and supplemental (Codex) checker,
// or advisory (the last review and the simplification pass, which decide nothing).
export const RESULT_ROLES = ['only', 'joint', 'primary', 'supplemental', 'advisory'] as const;
export type ResultRole = (typeof RESULT_ROLES)[number];

export interface ResultFinding {
  severity: ResultSeverity;
  // The file as the reviewer named it (relative), and its line; null when not given or withheld.
  path: string | null;
  line: number | null;
  text: string;
  // The reviewer that gave it: claude, codex, last_review or simplify.
  source: string;
}

export interface ResultTokens {
  input: number;
  cached_input: number;
  output: number;
}

// The measurements of an attempt; null where unknown or not applicable. model: the model the
// factory's settings asked for (SF_REVIEW_MODEL, or Codex's model as the run's settings read it);
// model_version: the exact model the run itself reported (the Claude session's init message), null
// when it reported none or the same name as model. cost_usd for Claude, tokens for Codex. codex: the
// Task check's supplemental Codex part, when it ran.
export interface ResultMetrics {
  seconds: number | null;
  cost_usd: number | null;
  tokens: ResultTokens | null;
  model: string | null;
  model_version: string | null;
  effort: string | null;
  role: ResultRole;
  codex?: ResultMetrics;
}

export interface ReviewResult {
  schema_version: typeof RESULT_SCHEMA_VERSION;
  step: ResultStep;
  // The attempt's id: its start time (UTC, to the millisecond) and a random suffix, so the ids of a
  // step sort by start time and two attempts never share one.
  attempt: string;
  // The job's iteration the attempt read; null for a Task check, which belongs to the ticket.
  iteration: number | null;
  status: ResultStatus;
  findings: ResultFinding[];
  evidence: [];
  metrics: ResultMetrics;
}

// The form of an attempt id: yyyymmddThhmmssmmmZ-<8 hex>.
export const ATTEMPT_ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;

// The id of an attempt that started at startedAt (an ISO time; now when it cannot be read as one).
export function attemptId(startedAt: string, suffix: string = randomBytes(4).toString('hex')): string {
  const parsed = Date.parse(startedAt);
  let iso = new Date(Number.isFinite(parsed) ? parsed : Date.now()).toISOString();
  if (!/^\d{4}-/.test(iso)) { // a year past 9999 or before 0: no fixed-width id; the time of writing instead
    iso = new Date().toISOString();
  }
  return `${iso.replace(/[-:.]/g, '')}-${suffix}`;
}

// What a mapping needs of the redaction: the reviewers' output redaction of one free text
// (Redactor.freeText).
export interface Scrub {
  freeText(text: string): string;
}

// A finding's text as kept: the reviewer's own words exactly as the classic file keeps them (quoted
// code, paths and every character included), with only the output redaction applied (keys, secrets,
// environment values as [redacted]).
export function safeText(text: string, scrub: Scrub): string {
  return scrub.freeText(text);
}

// A reported location as kept: a path relative to the repository, as given; null when it is empty,
// absolute, under the home (~), climbs out (a .. part), holds a control character or a line break,
// or loses anything to the redaction.
export function safePath(path: string, scrub: Scrub): string | null {
  if (path.trim() === '' || outside(path) || /[\u0000-\u001f\u007f]/.test(path) || scrub.freeText(path) !== path) {
    return null;
  }
  return path;
}

// A path that leads out of the repository: absolute (a drive too), under the home (~), or with a ..
// part.
function outside(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.split(/[\\/]/).includes('..');
}

// A line as kept: a whole number from 1 up to the largest safe integer; null otherwise.
export const safeLine = (line: unknown): number | null =>
  typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 ? line : null;

// A path:line, unambiguous: one colon, a path before it without a colon, a whole number after it.
const PATH_LINE = /^([^:\n]+):([1-9][0-9]*)$/;

// A reported location read as a path and a line: an unambiguous path:line is split; anything else
// is the path as given, with no line. Both pass safePath and safeLine; a withheld path takes its
// line with it.
export function location(raw: string, scrub: Scrub): { path: string | null; line: number | null } {
  const split = PATH_LINE.exec(raw);
  const line = split === null ? null : safeLine(Number(split[2]));
  if (split !== null && line !== null) {
    const path = safePath(split[1]!, scrub);
    return { path, line: path === null ? null : line };
  }
  return { path: safePath(raw, scrub), line: null };
}

// A reviewer's severity as kept: blocker, major or nit; a missing or unknown one (an item of a
// record written before severities) is major.
const reviewSeverity = (severity: unknown): ResultSeverity => (severity === 'blocker' || severity === 'major' || severity === 'nit' ? severity : 'major');

// A string setting or report as kept: redacted, null when missing or empty.
function safeName(value: unknown, scrub: Scrub): string | null {
  return typeof value === 'string' && value.trim() !== '' ? safeText(value, scrub) : null;
}

// What an attempt measured, as its site observed it.
export interface Measured {
  startedAt: string;
  endedAt: string;
  costUsd?: number | null | undefined;
  tokens?: ResultTokens | null | undefined;
  // The settings' model and effort, and the model the run reported.
  model?: string | null | undefined;
  reported?: string | null | undefined;
  effort?: string | null | undefined;
  role: ResultRole;
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The metrics of an attempt: its seconds from its own start and end (null when either cannot be
// read or the end is before the start), its cost and tokens when they are proper counts, and its
// model, reported model (only when it differs from the settings' model), effort and role.
export function metricsOf(measured: Measured, scrub: Scrub): ResultMetrics {
  const start = Date.parse(measured.startedAt);
  const end = Date.parse(measured.endedAt);
  const tokens = measured.tokens;
  const model = safeName(measured.model, scrub);
  const reported = safeName(measured.reported, scrub);
  return {
    seconds: Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null,
    cost_usd: typeof measured.costUsd === 'number' && Number.isFinite(measured.costUsd) && measured.costUsd >= 0 ? measured.costUsd : null,
    tokens: tokens !== null && tokens !== undefined && count(tokens.input) && count(tokens.cached_input) && count(tokens.output)
      ? { input: tokens.input, cached_input: tokens.cached_input, output: tokens.output }
      : null,
    model,
    model_version: reported !== null && reported !== model ? reported : null,
    effort: safeName(measured.effort, scrub),
    role: measured.role,
  };
}

function result(step: ResultStep, iteration: number | null, status: ResultStatus, findings: ResultFinding[], metrics: ResultMetrics, attempt: string): ReviewResult {
  return { schema_version: RESULT_SCHEMA_VERSION, step, attempt, iteration, status, findings, evidence: [], metrics };
}

// One item of a Claude review or gate verdict: its severity (major when missing), its path (an
// unambiguous path:line split), and its problem with what is expected.
export function itemFinding(item: ReviewItem, source: string, scrub: Scrub): ResultFinding {
  return { severity: reviewSeverity(item.severity), ...location(String(item.path ?? ''), scrub), text: safeText(`${item.problem ?? ''} Expected: ${item.expected ?? ''}`, scrub), source };
}

// A Claude review's or the gate's attempt: fail without a verdict (an error, a timeout, a usage
// limit); else findings when one of its own items is a blocker or major, pass with only nits or none.
export function verdictResult(step: 'claude_review' | 'codex_gate', iteration: number, output: { items: ReviewItem[] } | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  if (output === undefined) {
    return result(step, iteration, 'fail', [], metrics, attempt);
  }
  const findings = output.items.map((item) => itemFinding(item, source, scrub));
  return result(step, iteration, findings.some((item) => item.severity === 'blocker' || item.severity === 'major') ? 'findings' : 'pass', findings, metrics, attempt);
}

// A last review's session: pass with every comment as advice, whatever its kind; fail without an
// output (an error, a timeout). The comments are those the classic last-review.json keeps
// (lastReviewComments: the first MAX_COMMENTS, each text cut at MAX_COMMENT_CHARS). Each path is
// the reviewer's as given ("./src/b.ts" stays so), or null when safePath withholds it.
export function lastReviewResult(iteration: number, output: LastReviewOutput | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  if (output === undefined) {
    return result('last_review', iteration, 'fail', [], metrics, attempt);
  }
  const findings = lastReviewComments(output).comments.map((comment, index): ResultFinding => {
    const path = safePath(String(output.comments[index]!.path ?? ''), scrub);
    return { severity: 'advice', path, line: path === null ? null : safeLine(comment.line), text: safeText(`[${comment.kind}] ${comment.text}`, scrub), source };
  });
  return result('last_review', iteration, 'pass', findings, metrics, attempt);
}

// A simplification pass: needs_human when the ledger guard left suggestions to offer (each one
// advice, at its location: an unambiguous path:line split, else its whole file), pass when it left
// none, fail without an output (an error, an interruption).
export function simplifyResult(iteration: number, offered: readonly Suggestion[] | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  if (offered === undefined) {
    return result('simplify', iteration, 'fail', [], metrics, attempt);
  }
  const findings = offered.map((suggestion): ResultFinding => ({
    severity: 'advice', ...location(String(suggestion.path ?? ''), scrub), text: safeText(`${suggestion.what ?? ''} Why: ${suggestion.why ?? ''}`, scrub), source,
  }));
  return result('simplify', iteration, findings.length > 0 ? 'needs_human' : 'pass', findings, metrics, attempt);
}

// A Task check finding: its location when its where is an unambiguous path:line that location()
// keeps; else its where (a Task section, or a kept path whose line is not a whole number in range)
// leads its text. A where that is a withheld file location (a path:line whose path safePath
// withholds, or a path leading out of the repository) is neither kept nor written into the text.
function checkFinding(item: CheckFinding, source: string, scrub: Scrub): ResultFinding {
  const where = String(item.where ?? '');
  const split = PATH_LINE.exec(where);
  const at = split === null ? { path: null, line: null } : location(where, scrub);
  const withheld = split === null ? outside(where) : safePath(split[1]!, scrub) === null;
  const lead = at.line !== null || withheld ? '' : `${where}: `;
  const text = safeText(`[${item.kind}] ${lead}${item.problem ?? ''} Expected: ${item.expected ?? ''}`, scrub);
  return { severity: reviewSeverity(item.severity), path: at.line === null ? null : at.path, line: at.line, text, source };
}

// A stored Task check by its effective verdict (recordVerdict of src/task-check.ts): ready is pass,
// not_ready findings (a supplemental Codex not_ready included), failed fail (the primary check
// failed; a failed Codex part leaves the primary verdict). The findings of both parts, each with its
// checker; metrics.codex holds the Codex part's measurements when it ran.
export function taskCheckResult(record: CheckRecord, verdict: CheckVerdict | 'failed', metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  const status: ResultStatus = verdict === 'ready' ? 'pass' : verdict === 'not_ready' ? 'findings' : 'fail';
  const findings = [
    ...(record.output?.findings ?? []).map((item) => checkFinding(item, 'claude', scrub)),
    ...(record.codex?.output?.findings ?? []).map((item) => checkFinding(item, 'codex', scrub)),
  ];
  return result('task_check', null, status, findings, metrics, attempt);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const nullableNumber = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value));

function readMetrics(value: unknown, nested: boolean): ResultMetrics | undefined {
  if (!isObject(value) || !nullableNumber(value.seconds) || !nullableNumber(value.cost_usd) || !nullableString(value.model) || !nullableString(value.model_version)
    || !nullableString(value.effort) || !(RESULT_ROLES as readonly unknown[]).includes(value.role)) {
    return undefined;
  }
  const tokens = value.tokens;
  if (tokens !== null && (!isObject(tokens) || !count(tokens.input) || !count(tokens.cached_input) || !count(tokens.output))) {
    return undefined;
  }
  const codex = value.codex === undefined || nested ? undefined : readMetrics(value.codex, true);
  if (value.codex !== undefined && codex === undefined) {
    return undefined;
  }
  return {
    seconds: value.seconds, cost_usd: value.cost_usd, tokens: tokens === null ? null : { input: tokens.input as number, cached_input: tokens.cached_input as number, output: tokens.output as number },
    model: value.model, model_version: value.model_version, effort: value.effort, role: value.role as ResultRole, ...(codex === undefined ? {} : { codex }),
  };
}

function readFinding(value: unknown): ResultFinding | undefined {
  if (!isObject(value) || !(RESULT_SEVERITIES as readonly unknown[]).includes(value.severity) || !nullableString(value.path) || typeof value.text !== 'string' || typeof value.source !== 'string') {
    return undefined;
  }
  if (value.line !== null && safeLine(value.line) === null) {
    return undefined;
  }
  return { severity: value.severity as ResultSeverity, path: value.path, line: value.line as number | null, text: value.text, source: value.source };
}

// A result as read back: the fields of schema version 1 only, each of its type; undefined for
// anything else (another version, a missing or mistyped field), which the reader leaves out.
export function parseResult(value: unknown): ReviewResult | undefined {
  if (!isObject(value) || value.schema_version !== RESULT_SCHEMA_VERSION || !(RESULT_STEPS as readonly unknown[]).includes(value.step) || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  const iteration = value.iteration;
  if (!(RESULT_STATUSES as readonly unknown[]).includes(value.status) || !(iteration === null || safeLine(iteration) !== null) || !Array.isArray(value.findings) || !Array.isArray(value.evidence) || value.evidence.length > 0) {
    return undefined;
  }
  const findings = value.findings.map(readFinding);
  const metrics = readMetrics(value.metrics, false);
  if (findings.some((finding) => finding === undefined) || metrics === undefined) {
    return undefined;
  }
  return result(value.step as ResultStep, iteration as number | null, value.status as ResultStatus, findings as ResultFinding[], metrics, value.attempt);
}
