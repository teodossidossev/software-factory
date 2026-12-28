// Defines the JSON result for one attempt. Reviewer results precede round and ledger filtering.
// The round decides which reviewer findings the job acts on.
// Keep raw output and prompts out of the result. Command output belongs in evidence files.
import { createHash, randomBytes } from 'node:crypto';
import { type CommentKind, lastReviewComments, type LastReviewOutput } from './last-review.js';
import { type OwnFile, readOwnManifest } from './own-files.js';
import { location, outside, PATH_LINE, safeLine, safePath, safeReason, safeText, type Scrub } from './result-text.js';
import type { ReviewItem } from './review.js';
import type { Suggestion } from './simplify.js';
import type { CheckFinding, CheckRecord, CheckVerdict } from './task-check.js';
import type { CommandSource } from './test-command.js';
import { readVisual, VISUAL_STEP, visualEvidenceNamed, type VisualFacts } from './visual-result.js';
import { ID_PATTERN } from './workflow-schema.js';

export { location, safeLine, safePath, safeReason, safeText, type Scrub };

export const RESULT_SCHEMA_VERSION = 1;
export const RESULT_STEPS = ['claude_review', 'codex_gate', 'last_review', 'design_review', 'simplify', 'task_check', 'tests', 'merge_check', 'e2e', 'implementer', 'dashboard_screenshots', 'visual', 'skill'] as const;
export type ResultStep = (typeof RESULT_STEPS)[number];
export const DELIVERY_STEPS = ['mr_text', 'commit', 'handover', 'push'] as const;
export type DeliveryStep = (typeof DELIVERY_STEPS)[number];
export const COMMAND_STEPS = ['tests', 'merge_check', 'e2e', 'dashboard_screenshots', 'visual'] as const;
export type CommandStep = (typeof COMMAND_STEPS)[number];
// E2E size limits apply before and after redaction and to the attempt's total evidence.
export const OMISSION_REASONS = ['redaction unavailable', 'output withheld', 'write failed', 'unsafe path', 'too large', 'invalid'] as const;
export type OmissionReason = (typeof OMISSION_REASONS)[number];
export const RESULT_STATUSES = ['pass', 'findings', 'fail', 'needs_human'] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];
export const RESULT_SEVERITIES = ['blocker', 'major', 'nit', 'advice'] as const;
export type ResultSeverity = (typeof RESULT_SEVERITIES)[number];
// The primary Task check can run on Claude or Codex. The supplemental check runs on Codex.
export const RESULT_ROLES = ['only', 'joint', 'primary', 'supplemental', 'advisory'] as const;
export type ResultRole = (typeof RESULT_ROLES)[number];
// These reasons describe failures of the attempt itself, regardless of its output.
export const REVIEW_FAILURE_REASONS = ['cancelled', 'commit failed', 'cleanup failed'] as const;
export type ReviewFailureReason = (typeof REVIEW_FAILURE_REASONS)[number];

export interface ResultFinding {
  severity: ResultSeverity;
  // Null means the location was missing or unsafe to keep.
  path: string | null;
  line: number | null;
  text: string;
  // A gate finding can carry the ID of an entry it reopens from the ledger it read.
  source: string; ledger_id?: string;
}

export interface ResultTokens {
  input: number;
  cached_input: number;
  output: number;
}

// Null means unknown or inapplicable. Model is the requested name.
// Model version records a different reported name, such as the Claude init message's model.
// Treat a Task check result without an executor as Claude.
export interface ResultMetrics {
  seconds: number | null;
  cost_usd: number | null;
  tokens: ResultTokens | null;
  model: string | null;
  model_version: string | null;
  effort: string | null;
  role: ResultRole;
  executor?: CheckExecutor;
  codex?: ResultMetrics;
}

export const CHECK_EXECUTORS = ['claude', 'codex'] as const;
export type CheckExecutor = (typeof CHECK_EXECUTORS)[number];

// The e2e comparison uses the frozen delivery target.
export const EVIDENCE_KINDS = ['log', 'summary', 'screenshot', 'comparison'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export const OMISSION_KINDS = ['log', 'summary', 'screenshot', 'exclusions', 'artifacts'] as const;
export type OmissionKind = (typeof OMISSION_KINDS)[number];

// Evidence paths are relative to the job directory.
export interface ResultEvidence {
  kind: EvidenceKind;
  path: string;
  note: string;
  producer: string;
  created_at: string;
}

export interface ResultOmission {
  kind: OmissionKind;
  reason: OmissionReason;
}

// What a workspace's own step leaves for the visit that launched it: a session's answer, a command's
// end or a person's Yes or No.
export interface OwnResultDetails {
  // The visit's attempt ID in the workflow checkpoint.
  workflow_attempt: string;
  started_at: string;
  ended_at: string;
  // Both texts are redacted. A null error means the session answered, the command
  // ended with code 0 and left the files that its step names, or the person said Yes.
  summary: string;
  error: string | null;
  // Comments past the limit that the result does not hold.
  left_out: number;
  // Only on a command. Null when it ended without an exit code.
  exit_code?: number | null;
  // Only where the step names files, in its order: on a command that passed, and on a session that
  // passed or judged.
  files?: OwnFile[];
  // Only where a person answered.
  answer?: 'yes' | 'no';
  // Only on a session that judged the work and asks for this many changes. The step then failed
  // with an error, and the kept comments are advice.
  changes_requested?: number;
  // False when the session was cancelled, superseded or held, so its answer is not to be followed,
  // and when a command ended without an exit code.
  routable: boolean;
}

export interface ReviewResult {
  schema_version: typeof RESULT_SCHEMA_VERSION;
  step: ResultStep;
  // Skill results require the workflow step ID. Other results omit it.
  step_id?: string;
  // Only on a skill result whose ID was chosen before the launch.
  own?: OwnResultDetails;
  // IDs sort by UTC start time to the millisecond. The suffix distinguishes attempts.
  attempt: string;
  // Null for Task checks, which belong to the ticket. Zero is the tree before the first change,
  // which only a skill step reads.
  iteration: number | null;
  status: ResultStatus;
  // Command reasons are scrubbed. Review failure reasons are fixed strings.
  reason: string | null;
  // The reason from the command record, kept as context for the attempt's own reason.
  classic_reason: string | null;
  // The original pass's iteration when reusing a result on the same tree.
  reused_from: number | null;
  findings: ResultFinding[];
  omissions: ResultOmission[];
  evidence: ResultEvidence[];
  // Redacted known failures skipped by the e2e runner (exclusions.json).
  exclusions?: string[];
  command_proof?: CommandProof;
  // Redacted spec names from a fresh e2e run with a failed command proof.
  failed_tests?: string[];
  // Verification uses these labels to check for a complete capture.
  dashboard_expected_labels?: string[];
  visual?: VisualFacts;
  metrics: ResultMetrics;
}

export const DELIVERY_REASONS = [
  'invalid draft', 'guard refused', 'provider failed', 'human stop',
  'commit empty', 'rebase failed', 'commit failed', 'unreviewed change', 'rebase conflict',
  'handover undone', 'handover failed', 'handover refused',
  'push failed', 'push refused',
] as const;
export type DeliveryReason = (typeof DELIVERY_REASONS)[number];
export const DELIVERY_OUTCOMES: Readonly<Record<DeliveryStep, Readonly<{ fail: readonly DeliveryReason[]; needs_human: readonly DeliveryReason[] }>>> = {
  mr_text: { fail: ['invalid draft', 'guard refused', 'provider failed'], needs_human: ['guard refused', 'human stop'] },
  commit: { fail: ['commit empty', 'rebase failed', 'commit failed', 'unreviewed change'], needs_human: ['unreviewed change', 'rebase conflict'] },
  handover: { fail: ['handover undone', 'handover failed'], needs_human: ['handover refused'] },
  push: { fail: ['push failed'], needs_human: ['push refused'] },
};
// A repair records this detail when it undoes a hand-over interrupted by a restart.
export const HANDOVER_UNDONE = 'handover undone';

export interface DeliveryResult extends Omit<ReviewResult, 'step' | 'step_id' | 'own' | 'iteration' | 'exclusions' | 'command_proof'> {
  step: DeliveryStep;
  iteration: number;
  details?: typeof HANDOVER_UNDONE; // Only on a successful hand-over repair.
}

export interface DeliveryOutcome {
  status: ResultStatus;
  reason: DeliveryReason | null;
  details?: typeof HANDOVER_UNDONE;
}

// Accept changes the command record but preserves the proof of the original outcome.
export const PROOF_OUTCOMES = ['passed', 'failed', 'unavailable'] as const;
export type ProofOutcome = (typeof PROOF_OUTCOMES)[number];

// Hash the exact UTF-8 command without storing it. Times are UTC in execution order.
// The tree is captured before execution (the merge tree for a run on a merge).
// A reused proof names the original passing attempt.
export interface CommandProof {
  command_sha256: string;
  started_at: string;
  ended_at: string;
  outcome: ProofOutcome;
  tree?: string;
  source?: CommandSource;
}

// On disk, attempt IDs use yyyymmddThhmmssmmmZ followed by a hyphen and eight hex digits.
export const ATTEMPT_ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export const GIT_OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO_UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

export const commandSha256 = (command: string): string => createHash('sha256').update(command, 'utf8').digest('hex');

// Store whole seconds as milliseconds since the epoch. Round-trip the date to reject February 30.
function utcInstant(value: unknown): { seconds: number; fraction: string } | undefined {
  const match = typeof value === 'string' ? ISO_UTC.exec(value) : null;
  if (match === null) {
    return undefined;
  }
  const seconds = Date.parse(`${match[1]!}Z`);
  return Number.isFinite(seconds) && new Date(seconds).toISOString().slice(0, 19) === match[1] ? { seconds, fraction: match[2] ?? '' } : undefined;
}

export const isIsoUtc = (value: unknown): value is string => utcInstant(value) !== undefined;

// Compare all fractional digits because Date.parse loses precision after milliseconds.
export function utcInOrder(a: unknown, b: unknown): boolean {
  const [first, second] = [utcInstant(a), utcInstant(b)];
  if (first === undefined || second === undefined || first.seconds !== second.seconds) {
    return first !== undefined && second !== undefined && first.seconds < second.seconds;
  }
  const width = Math.max(first.fraction.length, second.fraction.length);
  return first.fraction.padEnd(width, '0') <= second.fraction.padEnd(width, '0');
}

export function readSource(value: unknown): CommandSource | undefined {
  if (!isObject(value) || typeof value.iteration !== 'number' || !Number.isSafeInteger(value.iteration) || value.iteration < 1 || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  return { iteration: value.iteration, attempt: value.attempt };
}

export function readProof(value: unknown): CommandProof | undefined {
  if (!isObject(value) || typeof value.command_sha256 !== 'string' || !SHA256_HEX.test(value.command_sha256) || !isIsoUtc(value.started_at) || !isIsoUtc(value.ended_at)
    || !utcInOrder(value.started_at, value.ended_at) || !(PROOF_OUTCOMES as readonly unknown[]).includes(value.outcome)) {
    return undefined;
  }
  if (value.tree !== undefined && (typeof value.tree !== 'string' || !GIT_OBJECT.test(value.tree))) {
    return undefined;
  }
  const source = value.source === undefined ? undefined : readSource(value.source);
  if (value.source !== undefined && source === undefined) {
    return undefined;
  }
  return {
    command_sha256: value.command_sha256, started_at: value.started_at, ended_at: value.ended_at, outcome: value.outcome as ProofOutcome,
    ...(value.tree !== undefined ? { tree: value.tree as string } : {}), ...(source !== undefined ? { source } : {}),
  };
}

const provesCommand = (step: ResultStep | DeliveryStep): boolean => step === 'tests' || step === 'e2e';

// Use the current time when startedAt cannot give a fixed-width UTC timestamp.
export function attemptId(startedAt: string, suffix: string = randomBytes(4).toString('hex')): string {
  const parsed = Date.parse(startedAt);
  let iso = new Date(Number.isFinite(parsed) ? parsed : Date.now()).toISOString();
  if (!/^\d{4}-/.test(iso)) {
    iso = new Date().toISOString();
  }
  return `${iso.replace(/[-:.]/g, '')}-${suffix}`;
}

const reviewSeverity = (severity: unknown): ResultSeverity => (severity === 'blocker' || severity === 'major' || severity === 'nit' ? severity : 'major');

function safeName(value: unknown, scrub: Scrub): string | null {
  return typeof value === 'string' && value.trim() !== '' ? safeText(value, scrub) : null;
}

export interface Measured {
  startedAt: string;
  endedAt: string;
  costUsd?: number | null | undefined;
  tokens?: ResultTokens | null | undefined;
  model?: string | null | undefined;
  reported?: string | null | undefined;
  effort?: string | null | undefined;
  role: ResultRole;
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// How many changes a judgement asks for, in a saved result and in its event.
export const isChangeCount = (value: unknown): value is number => count(value) && value > 0;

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

type Beyond = Pick<ReviewResult, 'step_id' | 'own' | 'reason' | 'classic_reason' | 'reused_from' | 'omissions' | 'evidence' | 'exclusions' | 'command_proof' | 'failed_tests' | 'dashboard_expected_labels' | 'visual'>;
const NONE_BEYOND: Beyond = { reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [] };

const namesFailures = (step: ResultStep | DeliveryStep, proof: CommandProof | undefined): boolean => step === 'e2e' && proof?.outcome === 'failed';

function result(step: ResultStep, iteration: number | null, status: ResultStatus, findings: ResultFinding[], metrics: ResultMetrics, attempt: string, beyond: Beyond = NONE_BEYOND): ReviewResult {
  const { step_id: stepId, own, reason, classic_reason, reused_from, omissions, evidence, exclusions, command_proof: proof, failed_tests: failed, dashboard_expected_labels: labels, visual } = beyond;
  return {
    schema_version: RESULT_SCHEMA_VERSION, step, ...(step === 'skill' && stepId !== undefined ? { step_id: stepId } : {}), ...(step === 'skill' && own !== undefined ? { own } : {}), attempt, iteration, status, reason, classic_reason, reused_from, findings, omissions: [...omissions], evidence: [...evidence],
    ...(step === 'e2e' && exclusions !== undefined ? { exclusions: [...exclusions] } : {}),
    ...(provesCommand(step) && proof !== undefined ? { command_proof: { ...proof, ...(proof.source !== undefined ? { source: { ...proof.source } } : {}) } } : {}),
    ...(namesFailures(step, proof) && failed !== undefined ? { failed_tests: [...failed] } : {}),
    ...(step === DASHBOARD_STEP && labels !== undefined ? { dashboard_expected_labels: [...labels] } : {}), ...(step === VISUAL_STEP && visual !== undefined ? { visual } : {}), metrics,
  };
}

export function visualResult(iteration: number, status: 'pass' | 'needs_human', reason: string | null, visual: VisualFacts, files: Pick<ReviewResult, 'evidence' | 'omissions'>, times: { startedAt: string; endedAt: string }, attempt: string): ReviewResult {
  return result(VISUAL_STEP, iteration, status, [], metricsOf({ ...times, role: 'only' }, { freeText: (text) => text }), attempt, { ...NONE_BEYOND, reason, omissions: files.omissions, evidence: files.evidence, visual });
}

export function skillResult(iteration: number, stepId: string, outcome: Pick<ReviewResult, 'status' | 'reason' | 'findings'>, metrics: ResultMetrics, attempt: string): ReviewResult {
  return result('skill', iteration, outcome.status, outcome.findings, metrics, attempt, { ...NONE_BEYOND, reason: outcome.reason, step_id: stepId });
}

// Pass the raw reasons. commandResult scrubs them.
export interface CommandOutcome {
  status: ResultStatus;
  reason: string | null;
  classicReason: string | null;
  reusedFrom: number | null;
}

// Drop invalid proof so the result can still be read. Pass exclusions already redacted.
// Without a scrubber, reasons are null and failed spec names are omitted.
// Missing evidence leaves the command's status intact.
export function commandResult(step: CommandStep, iteration: number, outcome: CommandOutcome, files: Pick<ReviewResult, 'evidence' | 'omissions' | 'exclusions'>, times: { startedAt: string; endedAt: string }, scrub: Scrub | undefined, attempt: string, proof?: CommandProof, failedTests?: readonly string[]): ReviewResult {
  const scrubbed = (text: string | null): string | null => (text === null || scrub === undefined ? null : safeReason(text, scrub));
  const metrics = metricsOf({ ...times, role: 'only' }, { freeText: (text) => text });
  const proved = proof === undefined ? undefined : readProof(proof);
  const fresh = outcome.reusedFrom === null && proved?.source === undefined;
  const names = failedTests === undefined || scrub === undefined || !fresh || !namesFailures(step, proved) ? []
    : failedTests.filter((name) => name.trim() !== '').map((name) => safeReason(name, scrub)).filter((name) => name.trim() !== '');
  return result(step, iteration, outcome.status, [], metrics, attempt, {
    reason: scrubbed(outcome.reason), classic_reason: scrubbed(outcome.classicReason), reused_from: outcome.reusedFrom, omissions: files.omissions, evidence: files.evidence,
    ...(files.exclusions !== undefined ? { exclusions: files.exclusions } : {}), ...(proved !== undefined ? { command_proof: proved } : {}),
    ...(names.length > 0 ? { failed_tests: names } : {}),
  });
}

export function dashboardScreenshotsResult(iteration: number, evidence: readonly ResultEvidence[], times: { startedAt: string; endedAt: string }, attempt: string, expectedLabels?: readonly string[]): ReviewResult {
  const metrics = metricsOf({ ...times, role: 'only' }, { freeText: (text) => text });
  return result(DASHBOARD_STEP, iteration, 'pass', [], metrics, attempt, { ...NONE_BEYOND, evidence: [...evidence], ...(expectedLabels !== undefined ? { dashboard_expected_labels: [...expectedLabels] } : {}) });
}

// Each page has two unique labels in order, light then dark.
export function pairedDashboardLabels(labels: unknown): labels is string[] {
  if (!Array.isArray(labels) || labels.length === 0 || labels.length % 2 !== 0 || new Set(labels).size !== labels.length) {
    return false;
  }
  return labels.every((label, index) => typeof label === 'string' && DASHBOARD_NOTE.test(label)
    && label.endsWith(index % 2 === 0 ? ' [light]' : ' [dark]') && (index % 2 === 0 || label.slice(0, -' [dark]'.length) === (labels[index - 1] as string).slice(0, -' [light]'.length)));
}

export function itemFinding(item: ReviewItem, source: string, scrub: Scrub): ResultFinding {
  return { severity: reviewSeverity(item.severity), ...location(String(item.path ?? ''), scrub), text: safeText(`${item.problem ?? ''} Expected: ${item.expected ?? ''}`, scrub), source };
}

export function verdictResult(step: 'claude_review' | 'codex_gate', iteration: number, output: { items: ReviewItem[] } | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  if (output === undefined) {
    return result(step, iteration, 'fail', [], metrics, attempt);
  }
  const findings = output.items.map((item) => itemFinding(item, source, scrub));
  return result(step, iteration, findings.some((item) => item.severity === 'blocker' || item.severity === 'major') ? 'findings' : 'pass', findings, metrics, attempt);
}

// Redact before cutting comment text. Cutting first could leave part of a secret visible.
// Check the original path. lastReviewComments strips leading slashes and could hide a host path.
export function commentFindings(output: LastReviewOutput, source: string, scrub: Scrub, severityOf: (kind: CommentKind) => ResultSeverity): ResultFinding[] {
  const redacted = { ...output, comments: output.comments.map((comment) => ({ ...comment, text: safeText(comment.text, scrub) })) };
  return lastReviewComments(redacted).comments.map((comment, index) => {
    const path = safePath(String(output.comments[index]!.path ?? ''), scrub);
    return { severity: severityOf(comment.kind), path, line: path === null ? null : safeLine(comment.line), text: `[${comment.kind}] ${comment.text}`, source };
  });
}

export function lastReviewResult(iteration: number, output: LastReviewOutput | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: Extract<ReviewFailureReason, 'cancelled'>): ReviewResult {
  if (output === undefined || reason !== undefined) {
    return result('last_review', iteration, 'fail', [], metrics, attempt, { ...NONE_BEYOND, reason: reason ?? null });
  }
  return result('last_review', iteration, 'pass', commentFindings(output, source, scrub, () => 'advice'), metrics, attempt);
}

export function simplifyResult(iteration: number, offered: readonly Suggestion[] | undefined, source: string, metrics: ResultMetrics, scrub: Scrub, attempt: string): ReviewResult {
  if (offered === undefined) {
    return result('simplify', iteration, 'fail', [], metrics, attempt);
  }
  const findings = offered.map((suggestion): ResultFinding => ({
    severity: 'advice', ...location(String(suggestion.path ?? ''), scrub), text: safeText(`${suggestion.what ?? ''} Why: ${suggestion.why ?? ''}`, scrub), source,
  }));
  return result('simplify', iteration, findings.length > 0 ? 'needs_human' : 'pass', findings, metrics, attempt);
}

// Put locations like Task headings in the finding text. Withhold unsafe file locations there too.
function checkFinding(item: CheckFinding, source: string, scrub: Scrub): ResultFinding {
  const where = String(item.where ?? '');
  const split = PATH_LINE.exec(where);
  const at = split === null ? { path: null, line: null } : location(where, scrub);
  const withheld = split === null ? outside(where) : safePath(split[1]!, scrub) === null;
  const lead = at.line !== null || withheld ? '' : `${where}: `;
  const text = safeText(`[${item.kind}] ${lead}${item.problem ?? ''} Expected: ${item.expected ?? ''}`, scrub);
  return { severity: reviewSeverity(item.severity), path: at.line === null ? null : at.path, line: at.line, text, source };
}

// Pass the effective verdict from recordVerdict, which accounts for the supplemental check.
export function taskCheckResult(record: CheckRecord, verdict: CheckVerdict | 'failed', metrics: ResultMetrics, scrub: Scrub, attempt: string, reason?: ReviewFailureReason): ReviewResult {
  if (reason !== undefined) {
    return result('task_check', null, 'fail', [], metrics, attempt, { ...NONE_BEYOND, reason });
  }
  const status: ResultStatus = verdict === 'ready' ? 'pass' : verdict === 'not_ready' ? 'findings' : 'fail';
  const findings = [
    ...(record.output?.findings ?? []).map((item) => checkFinding(item, record.executor === 'codex' ? 'codex' : 'claude', scrub)),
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
  if (value.executor !== undefined && (nested || !(CHECK_EXECUTORS as readonly unknown[]).includes(value.executor))) {
    return undefined;
  }
  return {
    seconds: value.seconds, cost_usd: value.cost_usd, tokens: tokens === null ? null : { input: tokens.input as number, cached_input: tokens.cached_input as number, output: tokens.output as number },
    model: value.model, model_version: value.model_version, effort: value.effort, role: value.role as ResultRole, ...(value.executor === undefined ? {} : { executor: value.executor as CheckExecutor }), ...(codex === undefined ? {} : { codex }),
  };
}

function readFinding(value: unknown): ResultFinding | undefined {
  if (!isObject(value) || !(RESULT_SEVERITIES as readonly unknown[]).includes(value.severity) || !nullableString(value.path) || typeof value.text !== 'string' || typeof value.source !== 'string') {
    return undefined;
  }
  if ((value.line !== null && safeLine(value.line) === null) || (value.ledger_id !== undefined && typeof value.ledger_id !== 'string')) {
    return undefined;
  }
  return { severity: value.severity as ResultSeverity, path: value.path, line: value.line as number | null, text: value.text, source: value.source, ...(value.ledger_id === undefined ? {} : { ledger_id: value.ledger_id }) };
}

export const evidenceFolder = (step: ResultStep | DeliveryStep, attempt: string): string => `evidence/${step}/${attempt}/`;
// A plain file name keeps evidence within the attempt directory.
const EVIDENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;

export const SUMMARY_EVIDENCE = 'summary.txt';
export const COMPARISON_EVIDENCE = 'baseline-comparison.txt';
// Positions in the runner's manifest start at one.
export const screenshotEvidence = (position: number): string => `failed-${position}.png`;
const SCREENSHOT_EVIDENCE = /^failed-[1-9][0-9]*\.png$/u;

export const DASHBOARD_STEP = 'dashboard_screenshots';
// Positions in the expected labels start at one.
export const dashboardEvidence = (position: number): string => `dashboard-${position}.png`;
const DASHBOARD_EVIDENCE = /^dashboard-[1-9][0-9]*\.png$/u;
export const DASHBOARD_NOTE = /^#\S+ \[(?:light|dark)\]$/u;

function evidenceNamed(kind: unknown, name: string, step: ResultStep | DeliveryStep): kind is EvidenceKind {
  if (step === VISUAL_STEP) {
    return visualEvidenceNamed(kind, name);
  }
  if (step === DASHBOARD_STEP) {
    return kind === 'screenshot' && DASHBOARD_EVIDENCE.test(name);
  }
  if (kind === 'log') {
    return EVIDENCE_NAME.test(name);
  }
  return step === 'e2e' && ((kind === 'summary' && name === SUMMARY_EVIDENCE) || (kind === 'screenshot' && SCREENSHOT_EVIDENCE.test(name)) || (kind === 'comparison' && name === COMPARISON_EVIDENCE));
}

function readEvidence(value: unknown, step: ResultStep | DeliveryStep, attempt: string): ResultEvidence | undefined {
  const folder = evidenceFolder(step, attempt);
  if (!isObject(value) || typeof value.path !== 'string' || !value.path.startsWith(folder) || !evidenceNamed(value.kind, value.path.slice(folder.length), step)
    || typeof value.note !== 'string' || typeof value.producer !== 'string' || typeof value.created_at !== 'string' || !Number.isFinite(Date.parse(value.created_at))) {
    return undefined;
  }
  if (step === DASHBOARD_STEP && (value.producer !== DASHBOARD_STEP || !DASHBOARD_NOTE.test(value.note))) {
    return undefined;
  }
  return { kind: value.kind as EvidenceKind, path: value.path, note: value.note, producer: value.producer, created_at: value.created_at };
}

function readOmission(value: unknown): ResultOmission | undefined {
  return isObject(value) && (OMISSION_KINDS as readonly unknown[]).includes(value.kind) && (OMISSION_REASONS as readonly unknown[]).includes(value.reason)
    ? { kind: value.kind as OmissionKind, reason: value.reason as OmissionReason }
    : undefined;
}

// A shell and the sandbox report a signal, 1 to 64, as 128 and its number.
export const bySignal = (code: number | null): boolean => code !== null && code > 128 && code <= 192;

// A command's exit code and a person's answer agree with the error beside them, but a command can end
// with 0 and still fail over the files that its step names. Only what the workflow may follow has
// files: the pass of a command or a session, or a judgement. Nothing follows an end without a code. A
// code that reports a signal proves nothing, so its writer saves none. Only a session asks for
// changes, so their count stands with neither a code nor an answer.
function readOwnDetails(value: unknown): OwnResultDetails | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { workflow_attempt: visit, started_at: startedAt, ended_at: endedAt, summary, error, left_out: leftOut, routable, exit_code: exitCode, answer, changes_requested: changes } = value;
  const files = readOwnManifest(value.files);
  if (typeof visit !== 'string' || !ATTEMPT_ID.test(visit) || !isIsoUtc(startedAt) || !isIsoUtc(endedAt) || !utcInOrder(startedAt, endedAt)
    || typeof summary !== 'string' || !nullableString(error) || !count(leftOut) || typeof routable !== 'boolean' || !(exitCode === undefined || exitCode === null || count(exitCode)) || !(answer === undefined || answer === 'yes' || answer === 'no')
    || (exitCode !== undefined && (answer !== undefined || (exitCode !== 0 && error === null) || (exitCode === null) === routable || bySignal(exitCode)))
    || (value.files !== undefined && (files === undefined || answer !== undefined || !routable || !(exitCode === undefined || exitCode === 0) || (error !== null && changes === undefined)))
    || (answer !== undefined && (answer === 'yes') !== (error === null))
    || !(changes === undefined || (isChangeCount(changes) && error !== null && exitCode === undefined && answer === undefined))) {
    return undefined;
  }
  return { workflow_attempt: visit, started_at: startedAt, ended_at: endedAt, summary, error, left_out: leftOut, routable, ...(files === undefined ? {} : { files }), ...(exitCode === undefined ? {} : { exit_code: exitCode }), ...(answer === undefined ? {} : { answer }), ...(changes === undefined ? {} : { changes_requested: changes }) };
}

// Default absent reason fields and reused_from to null, and omissions to an empty list.
// Ignore optional fields for other steps, except step_id and own, which are invalid outside skill results.
function readBeyond(value: Record<string, unknown>, step: ResultStep | DeliveryStep, attempt: string): Beyond | undefined {
  const stepId = value.step_id;
  if (step === 'skill' ? typeof stepId !== 'string' || !ID_PATTERN.test(stepId) : stepId !== undefined) {
    return undefined;
  }
  const details = step === 'skill' && value.own !== undefined ? readOwnDetails(value.own) : undefined;
  if (value.own !== undefined && details === undefined) {
    return undefined;
  }
  const { reason = null, classic_reason: classic = null, reused_from: reused = null, omissions = [], evidence, exclusions, command_proof: rawProof, failed_tests: rawFailed, dashboard_expected_labels: rawLabels } = value;
  const labels = step === DASHBOARD_STEP ? rawLabels : undefined;
  if (labels !== undefined && !pairedDashboardLabels(labels)) {
    return undefined;
  }
  const proof = rawProof === undefined || !provesCommand(step) ? undefined : readProof(rawProof);
  if (proof === undefined && rawProof !== undefined && provesCommand(step)) {
    return undefined;
  }
  if (!nullableString(reason) || !nullableString(classic) || !(reused === null || safeLine(reused) !== null) || !Array.isArray(omissions) || !Array.isArray(evidence)) {
    return undefined;
  }
  if (evidence.length > 0 && !(COMMAND_STEPS as readonly string[]).includes(step)) {
    return undefined;
  }
  const own = step === 'e2e' ? exclusions : undefined;
  if (own !== undefined && !(Array.isArray(own) && own.every((entry) => typeof entry === 'string'))) {
    return undefined;
  }
  const failed = namesFailures(step, proof) ? rawFailed : undefined;
  if (failed !== undefined && !(Array.isArray(failed) && failed.every((entry) => typeof entry === 'string'))) {
    return undefined;
  }
  const kept = omissions.map(readOmission);
  const files = evidence.map((entry) => readEvidence(entry, step, attempt));
  if (kept.some((entry) => entry === undefined) || files.some((entry) => entry === undefined)) {
    return undefined;
  }
  const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;
  if (step === DASHBOARD_STEP && !(unique(files.map((entry) => entry!.note)) && unique(files.map((entry) => entry!.path)))) {
    return undefined;
  }
  return {
    ...(stepId !== undefined ? { step_id: stepId as string } : {}), ...(details !== undefined ? { own: details } : {}), reason, classic_reason: classic, reused_from: reused as number | null, omissions: kept as ResultOmission[], evidence: files as ResultEvidence[],
    ...(own !== undefined ? { exclusions: own as string[] } : {}), ...(proof !== undefined ? { command_proof: proof } : {}),
    ...(failed !== undefined ? { failed_tests: failed as string[] } : {}), ...(labels !== undefined ? { dashboard_expected_labels: labels } : {}),
  };
}

// Read a ReviewResult by default. Pass an allowlist to read only the named delivery steps.
// Invalid results return undefined.
export function parseResult(value: unknown): ReviewResult | undefined;
export function parseResult(value: unknown, delivery: readonly DeliveryStep[]): DeliveryResult | undefined;
export function parseResult(value: unknown, delivery?: readonly DeliveryStep[]): ReviewResult | DeliveryResult | undefined {
  if (delivery !== undefined) {
    return parseDelivery(value, delivery);
  }
  if (!isObject(value) || value.schema_version !== RESULT_SCHEMA_VERSION || !(RESULT_STEPS as readonly unknown[]).includes(value.step) || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  const iteration = value.iteration;
  const counted = iteration === null || safeLine(iteration) !== null || (iteration === 0 && value.step === 'skill');
  if (!(RESULT_STATUSES as readonly unknown[]).includes(value.status) || !counted || !Array.isArray(value.findings)) {
    return undefined;
  }
  const findings = value.findings.map(readFinding);
  const metrics = readMetrics(value.metrics, false);
  const beyond = readBeyond(value, value.step as ResultStep, value.attempt);
  const visual = value.step === VISUAL_STEP && beyond !== undefined ? readVisual(value.visual, { ...beyond, attempt: value.attempt, status: value.status as ResultStatus, findings: value.findings }) : undefined;
  if (findings.some((finding) => finding === undefined) || metrics === undefined || beyond === undefined || (value.step === VISUAL_STEP && visual === undefined)) {
    return undefined;
  }
  // A command or an answer passes exactly when it has no error. Only a command that was cut off has
  // a reason, and it left no code.
  const { own, reason } = beyond;
  if ((own?.exit_code !== undefined || own?.answer !== undefined)
    && (value.status !== (own.error === null ? 'pass' : 'fail') || !(reason === null || (reason === 'cancelled' && own.exit_code === null)))) {
    return undefined;
  }
  if (own?.changes_requested !== undefined && (value.status !== 'fail' || !(findings as ResultFinding[]).every(({ severity }) => severity === 'advice'))) {
    return undefined;
  }
  // A session that was cut off, or that sends its findings to a Fix, keeps no files.
  if (own?.files !== undefined && (reason !== null || value.status !== (own.changes_requested === undefined ? 'pass' : 'fail'))) {
    return undefined;
  }
  return result(value.step as ResultStep, iteration as number | null, value.status as ResultStatus, findings as ResultFinding[], metrics, value.attempt, { ...beyond, visual });
}

function delivered(step: DeliveryStep, iteration: number, outcome: DeliveryOutcome, metrics: ResultMetrics, attempt: string): DeliveryResult {
  return {
    schema_version: RESULT_SCHEMA_VERSION, step, attempt, iteration, status: outcome.status, reason: outcome.reason, classic_reason: null, reused_from: null,
    findings: [], omissions: [], evidence: [], metrics, ...(outcome.details !== undefined ? { details: outcome.details } : {}),
  };
}

export function deliveryResult(step: DeliveryStep, iteration: number, outcome: DeliveryOutcome, times: { startedAt: string; endedAt: string }, attempt: string): DeliveryResult {
  return delivered(step, iteration, outcome, metricsOf({ ...times, role: 'only' }, { freeText: (text) => text }), attempt);
}

function parseDelivery(value: unknown, allowed: readonly DeliveryStep[]): DeliveryResult | undefined {
  if (!isObject(value) || value.schema_version !== RESULT_SCHEMA_VERSION || !(DELIVERY_STEPS as readonly unknown[]).includes(value.step) || !allowed.includes(value.step as DeliveryStep)
    || typeof value.attempt !== 'string' || !ATTEMPT_ID.test(value.attempt)) {
    return undefined;
  }
  const step = value.step as DeliveryStep;
  const { iteration, status, details } = value;
  if (!(RESULT_STATUSES as readonly unknown[]).includes(status) || safeLine(iteration) === null || !Array.isArray(value.findings) || value.findings.length > 0) {
    return undefined;
  }
  const metrics = readMetrics(value.metrics, false);
  const beyond = readBeyond(value, step, value.attempt);
  if (metrics === undefined || metrics.cost_usd !== null || metrics.tokens !== null || metrics.model !== null || metrics.model_version !== null || metrics.effort !== null
    || metrics.role !== 'only' || metrics.codex !== undefined) {
    return undefined;
  }
  if (beyond === undefined || beyond.omissions.length > 0 || beyond.evidence.length > 0 || beyond.classic_reason !== null || beyond.reused_from !== null) {
    return undefined;
  }
  const reasons: readonly unknown[] | undefined = status === 'fail' || status === 'needs_human' ? DELIVERY_OUTCOMES[step][status] : undefined;
  if (status === 'pass' ? beyond.reason !== null : reasons === undefined || !reasons.includes(beyond.reason)) {
    return undefined;
  }
  if (details !== undefined && !(details === HANDOVER_UNDONE && step === 'handover' && status === 'pass')) {
    return undefined;
  }
  const outcome = { status: status as ResultStatus, reason: beyond.reason as DeliveryReason | null, ...(details !== undefined ? { details: HANDOVER_UNDONE } : {}) } satisfies DeliveryOutcome;
  return delivered(step, iteration as number, outcome, metrics, value.attempt);
}
