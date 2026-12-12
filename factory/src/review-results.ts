// The unified result of one completed attempt of a review step: the Claude review, the Codex gate,
// the last review, the simplification pass and the Task check, each mapped from what the attempt
// itself ended with (its own items, before any round or ledger filtering) to one shape: a status, its
// findings by severity and location, and its measurements. Results are written beside the classic
// files (src/review-result-store.ts) and read only by the dashboard; nothing here decides anything
// for a job. Only the fields below are kept: no error message, no output body, no prompt, no Patch.
// A finding keeps the reviewer's text as the classic file keeps it, with the reviewers' output
// redaction (src/redact.ts); a location that is not safe to keep (a path on the host among them) is
// null, and a Task check does not write it into the finding's text either. The command steps (the
// workspace's tests, the merge check, the e2e command) have no findings but an outcome reason, with
// host paths withheld (safeReason), and their output log as evidence (src/result-evidence.ts), a
// file the result names but never holds; an e2e attempt also its runner's summary and failed-spec
// screenshots as evidence and its exclusions (src/e2e-artifacts.ts). An Implementer turn's or
// question's result has the same shape with an extension of its own (src/implementer-results.ts).
import { randomBytes } from 'node:crypto';
import { lastReviewComments, type LastReviewOutput } from './last-review.js';
import type { ReviewItem } from './review.js';
import type { Suggestion } from './simplify.js';
import type { CheckFinding, CheckRecord, CheckVerdict } from './task-check.js';

export const RESULT_SCHEMA_VERSION = 1;
// implementer: an Implementer turn or its question stop (src/implementer-results.ts), in the job's directory.
export const RESULT_STEPS = ['claude_review', 'codex_gate', 'last_review', 'simplify', 'task_check', 'tests', 'merge_check', 'e2e', 'implementer'] as const;
export type ResultStep = (typeof RESULT_STEPS)[number];
// The steps that run a command (the workspace's test command, the merge check's, the e2e command):
// their results carry no findings, but an outcome reason and the command's output as evidence.
export const COMMAND_STEPS = ['tests', 'merge_check', 'e2e'] as const;
export type CommandStep = (typeof COMMAND_STEPS)[number];
// Why a file of an attempt is not attached, each a fixed text: the redaction could not be built,
// the text shows a home dotfile or an environment dump (Redactor.withholds), the file could not be
// written (for artifacts: the e2e run's artifact folder could not be set up), and, for the e2e
// runner's reports (src/e2e-artifacts.ts), a traversal, an absolute path, a link or a non-regular
// file (unsafe path), a file over its bound before or after redaction or past the attempt's total
// (too large), or a report that breaks its contract (invalid).
export const OMISSION_REASONS = ['redaction unavailable', 'output withheld', 'write failed', 'unsafe path', 'too large', 'invalid'] as const;
export type OmissionReason = (typeof OMISSION_REASONS)[number];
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
// Why a Task check or a last review failed as an attempt, whatever its output: cancelled after its
// session was launched, its classic record could not be committed (a Task check), or its checkout
// could not be removed (a Task check).
export const REVIEW_FAILURE_REASONS = ['cancelled', 'commit failed', 'cleanup failed'] as const;
export type ReviewFailureReason = (typeof REVIEW_FAILURE_REASONS)[number];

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

// The kinds of evidence: a command's output log; the e2e runner's summary and a failed spec's
// screenshot (src/e2e-artifacts.ts).
export const EVIDENCE_KINDS = ['log', 'summary', 'screenshot'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
// The kinds of an omission: the evidence kinds, the e2e runner's exclusions, and its artifact
// folder as a whole.
export const OMISSION_KINDS = [...EVIDENCE_KINDS, 'exclusions', 'artifacts'] as const;
export type OmissionKind = (typeof OMISSION_KINDS)[number];

// A file of the running system an attempt kept, at a path relative to the job's directory: its
// output log (evidence/<step>/<attempt>/output.log), or an e2e attempt's summary (summary.txt) or
// screenshot of a failed spec (failed-<N>.png); what it holds (a screenshot's: its spec's label),
// the step that made it and when.
export interface ResultEvidence {
  kind: EvidenceKind;
  path: string;
  note: string;
  producer: string;
  created_at: string;
}

// A file an attempt did not keep, and why (OMISSION_REASONS).
export interface ResultOmission {
  kind: OmissionKind;
  reason: OmissionReason;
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
  // A command step's: why it did not pass (a timeout, a failure, why it could not run), and the
  // classic record's own reason, kept as context; each scrubbed (safeReason). A Task check's or a
  // last review's failure of the attempt itself (REVIEW_FAILURE_REASONS: cancelled once launched,
  // its record not committed, its checkout not cleaned up), a fixed text; classic_reason stays null.
  // null for a pass and for every other review outcome.
  reason: string | null;
  classic_reason: string | null;
  // A pass taken over from an earlier run on the same tree: that run's iteration; else null.
  reused_from: number | null;
  findings: ResultFinding[];
  omissions: ResultOmission[];
  evidence: ResultEvidence[];
  // An e2e attempt's known failures its run skipped (the runner's exclusions.json), redacted; absent
  // when the run reported none (and on every other step).
  exclusions?: string[];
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

// The characters a path in a reason is made of: letters, digits and / ~ . \ _ + @ % -. Any other
// character (quotes, brackets, punctuation, = : ; , | # > & and the like) ends one, so the parts of a
// token between them are each checked as a path; and what leads a token before its first letter,
// digit or path sign is not part of a drive path either.
const PATH_BREAK = /[^\p{L}\p{N}/~.\\_+@%-]+/u;
const LEAD = /^[^\p{L}\p{N}/~.\\]+/u;

// A command step's reason as kept: each whitespace-separated token that leads out of the repository
// (absolute, under ~, a drive or a .. part: as it stands, without what leads it, or any part of it
// between the characters no path holds) as [path withheld], then the output redaction (keys,
// secrets, environment values as [redacted]). The paths go first: a redacted value at a path's start
// ([redacted]/rest) would hide the rest from it.
export function safeReason(text: string, scrub: Scrub): string {
  return scrub.freeText(text.split(/(\s+)/u).map((token) => {
    const withheld = token.trim() !== '' && (outside(token) || outside(token.replace(LEAD, '')) || token.split(PATH_BREAK).some((part) => part !== '' && outside(part)));
    return withheld ? '[path withheld]' : token;
  }).join(''));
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

// What a result holds beyond its findings: a command step's outcome reasons, reuse, omissions and
// evidence, and an e2e attempt's exclusions; none for a review step.
type Beyond = Pick<ReviewResult, 'reason' | 'classic_reason' | 'reused_from' | 'omissions' | 'evidence' | 'exclusions'>;
const NONE_BEYOND: Beyond = { reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [] };

// A result; exclusions only on an e2e attempt, and only when given.
function result(step: ResultStep, iteration: number | null, status: ResultStatus, findings: ResultFinding[], metrics: ResultMetrics, attempt: string, beyond: Beyond = NONE_BEYOND): ReviewResult {
  const { reason, classic_reason, reused_from, omissions, evidence, exclusions } = beyond;
  return {
    schema_version: RESULT_SCHEMA_VERSION, step, attempt, iteration, status, reason, classic_reason, reused_from, findings, omissions: [...omissions], evidence: [...evidence],
    ...(step === 'e2e' && exclusions !== undefined ? { exclusions: [...exclusions] } : {}), metrics,
  };
}

// How a command step's attempt ended, as its mapping decides: its status, the outcome's reason, the
// classic record's own reason and the iteration of the run a reuse took over (each raw: commandResult
// scrubs the reasons).
export interface CommandOutcome {
  status: ResultStatus;
  reason: string | null;
  classicReason: string | null;
  reusedFrom: number | null;
}

// A command step's attempt: no findings; its reasons scrubbed (safeReason; both null without a
// redaction), its files as kept (evidence) or why not (omissions), an e2e attempt's exclusions as
// given (already redacted), and its seconds from its own start and end, every other measurement
// null. The files never change its status.
export function commandResult(step: CommandStep, iteration: number, outcome: CommandOutcome, files: Pick<ReviewResult, 'evidence' | 'omissions' | 'exclusions'>, times: { startedAt: string; endedAt: string }, scrub: Scrub | undefined, attempt: string): ReviewResult {
  const scrubbed = (text: string | null): string | null => (text === null || scrub === undefined ? null : safeReason(text, scrub));
  // No name or setting is measured: the scrub is never asked.
  const metrics = metricsOf({ ...times, role: 'only' }, { freeText: (text) => text });
  return result(step, iteration, outcome.status, [], metrics, attempt, {
    reason: scrubbed(outcome.reason), classic_reason: scrubbed(outcome.classicReason), reused_from: outcome.reusedFrom, omissions: files.omissions, evidence: files.evidence,
    ...(files.exclusions !== undefined ? { exclusions: files.exclusions } : {}),
  });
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
// the reviewer's as given ("./src/b.ts" stays so), or null when safePath withholds it. With reason
// (a session cancelled once launched), fail with no findings and that reason, whatever its output.
export function lastReviewResult(iteration: number, output: LastReviewOutput | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: Extract<ReviewFailureReason, 'cancelled'>): ReviewResult {
  if (output === undefined || reason !== undefined) {
    return result('last_review', iteration, 'fail', [], metrics, attempt, { ...NONE_BEYOND, reason: reason ?? null });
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
// checker; metrics.codex holds the Codex part's measurements when it ran. With reason (the attempt
// itself failed: REVIEW_FAILURE_REASONS), fail with no findings and that reason, whatever the verdict.
export function taskCheckResult(record: CheckRecord, verdict: CheckVerdict | 'failed', metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: ReviewFailureReason): ReviewResult {
  if (reason !== undefined) {
    return result('task_check', null, 'fail', [], metrics, attempt, { ...NONE_BEYOND, reason });
  }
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

// The folder of an attempt's evidence, relative to the job's directory: evidence/<step>/<attempt>/.
export const evidenceFolder = (step: ResultStep, attempt: string): string => `evidence/${step}/${attempt}/`;
// The name of an evidence file in its folder: one plain name, no dot first, no folder.
const EVIDENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;

// The names an e2e attempt's own files have in its folder: the summary, and a screenshot by its
// 1-based position in the runner's manifest.
export const SUMMARY_EVIDENCE = 'summary.txt';
export const screenshotEvidence = (position: number): string => `failed-${position}.png`;
const SCREENSHOT_EVIDENCE = /^failed-[1-9][0-9]*\.png$/u;

// Whether a file named name in an attempt's folder may be evidence of kind for step: a log of any
// command step under any plain name; a summary or a screenshot of an e2e attempt only, under its
// own name.
function evidenceNamed(kind: unknown, name: string, step: ResultStep): kind is EvidenceKind {
  if (kind === 'log') {
    return EVIDENCE_NAME.test(name);
  }
  return step === 'e2e' && ((kind === 'summary' && name === SUMMARY_EVIDENCE) || (kind === 'screenshot' && SCREENSHOT_EVIDENCE.test(name)));
}

// An evidence entry as read back: a file directly in the attempt's own folder, named as its kind is.
function readEvidence(value: unknown, step: ResultStep, attempt: string): ResultEvidence | undefined {
  const folder = evidenceFolder(step, attempt);
  if (!isObject(value) || typeof value.path !== 'string' || !value.path.startsWith(folder) || !evidenceNamed(value.kind, value.path.slice(folder.length), step)
    || typeof value.note !== 'string' || typeof value.producer !== 'string' || typeof value.created_at !== 'string' || !Number.isFinite(Date.parse(value.created_at))) {
    return undefined;
  }
  return { kind: value.kind as EvidenceKind, path: value.path, note: value.note, producer: value.producer, created_at: value.created_at };
}

// An omission as read back: one of the kinds, with one of the fixed reasons.
function readOmission(value: unknown): ResultOmission | undefined {
  return isObject(value) && (OMISSION_KINDS as readonly unknown[]).includes(value.kind) && (OMISSION_REASONS as readonly unknown[]).includes(value.reason)
    ? { kind: value.kind as OmissionKind, reason: value.reason as OmissionReason }
    : undefined;
}

// The fields a result written before the command steps lacks: absent reads as null or []. An e2e
// attempt's exclusions are an array of strings when present; absent (older results, runs without
// them) stays absent, and on any other step they are left out.
function readBeyond(value: Record<string, unknown>, step: ResultStep, attempt: string): Beyond | undefined {
  const { reason = null, classic_reason: classic = null, reused_from: reused = null, omissions = [], evidence, exclusions } = value;
  if (!nullableString(reason) || !nullableString(classic) || !(reused === null || safeLine(reused) !== null) || !Array.isArray(omissions) || !Array.isArray(evidence)) {
    return undefined;
  }
  // A review step keeps no evidence.
  if (evidence.length > 0 && !(COMMAND_STEPS as readonly string[]).includes(step)) {
    return undefined;
  }
  const own = step === 'e2e' ? exclusions : undefined;
  if (own !== undefined && !(Array.isArray(own) && own.every((entry) => typeof entry === 'string'))) {
    return undefined;
  }
  const kept = omissions.map(readOmission);
  const files = evidence.map((entry) => readEvidence(entry, step, attempt));
  if (kept.some((entry) => entry === undefined) || files.some((entry) => entry === undefined)) {
    return undefined;
  }
  return {
    reason, classic_reason: classic, reused_from: reused as number | null, omissions: kept as ResultOmission[], evidence: files as ResultEvidence[],
    ...(own !== undefined ? { exclusions: own as string[] } : {}),
  };
}

// A result as read back: the fields of schema version 1 only, each of its type (reason,
// classic_reason, reused_from and omissions may be missing, from before the command steps; an e2e
// attempt's exclusions are optional, and left out on any other step); undefined for anything else
// (another version, a missing or mistyped field, an evidence file outside the attempt's own folder
// or not named as its kind is, evidence of a review step), which the reader leaves out.
export function parseResult(value: unknown): ReviewResult | undefined {
  if (!isObject(value) || value.schema_version !== RESULT_SCHEMA_VERSION || !(RESULT_STEPS as readonly unknown[]).includes(value.step) || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  const iteration = value.iteration;
  if (!(RESULT_STATUSES as readonly unknown[]).includes(value.status) || !(iteration === null || safeLine(iteration) !== null) || !Array.isArray(value.findings)) {
    return undefined;
  }
  const findings = value.findings.map(readFinding);
  const metrics = readMetrics(value.metrics, false);
  const beyond = readBeyond(value, value.step as ResultStep, value.attempt);
  if (findings.some((finding) => finding === undefined) || metrics === undefined || beyond === undefined) {
    return undefined;
  }
  return result(value.step as ResultStep, iteration as number | null, value.status as ResultStatus, findings as ResultFinding[], metrics, value.attempt, beyond);
}
