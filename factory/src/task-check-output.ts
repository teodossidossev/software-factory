// Task check schemas, verdicts and points proposals. Only the primary checker
// estimates points. See ADR 0006, Part 2.
import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import type { Redactor } from './redact.js';
import { SEVERITIES, SEVERITY_DEFINITIONS, type Severity } from './review.js';
import { matchesGlob, scopeOf } from './rules.js';
import { sliceFindings } from './slices.js';
import type { CheckRecord } from './task-check.js';
import { jiraTaskPoints, MAX_TASK_POINTS, mayTouch, parseFrontMatter, readJiraEstimate, taskScope, taskSha256 } from './task-file.js';

export const FINDING_KINDS = ['decision', 'contradiction', 'missing', 'overreach', 'unclear'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export const FINDING_KIND_DEFINITIONS: Record<FindingKind, string> = {
  decision: 'a choice the Implementer would have to make',
  contradiction: 'a claim about the code that the code contradicts, with the path:line that contradicts it (always a blocker)',
  missing: 'a file, test or acceptance criterion the goal needs and the Task does not name',
  overreach: 'a part the stated goal does not need',
  unclear: 'a passage the Implementer could read in more than one way',
};
export const FILE_ACTIONS = ['create', 'modify', 'delete'] as const;

export const checkFinding = z.strictObject({
  kind: z.enum(FINDING_KINDS).describe(FINDING_KINDS.map((kind) => `${kind}: ${FINDING_KIND_DEFINITIONS[kind]}`).join('; ')),
  severity: z.enum(SEVERITIES).describe(SEVERITIES.map((severity) => `${severity}: ${SEVERITY_DEFINITIONS[severity]}`).join('; ')),
  where: z.string().describe('The Task section, or the path:line in the repository (always for a contradiction).'),
  problem: z.string().describe('What is wrong with the Task.'),
  expected: z.string().describe('What the Task should say instead.'),
});
export const checkFile = z.strictObject({
  path: z.string().describe('Repository-relative path.'),
  action: z.enum(FILE_ACTIONS),
});
// Keep paraphrase first in the schema to prompt for it before findings.
export const checkOutput = z.strictObject({
  paraphrase: z.string().min(1).describe('What the Task proposes, in your own words, written before anything else: 3-8 sentences.'),
  findings: z.array(checkFinding),
  files: z.array(checkFile).describe('Every file you expect the change to create, modify or delete, tests and docs included.'),
  verdict: z.enum(['ready', 'not_ready']).describe('ready when no finding is a blocker or major; not_ready otherwise.'),
});
export type CheckFinding = z.output<typeof checkFinding>;
export type CheckOutput = z.output<typeof checkOutput>;
export type CheckVerdict = CheckOutput['verdict'];
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-7' });
  return rest;
}
export const CHECK_SCHEMA: Record<string, unknown> = jsonSchema(checkOutput);

export const PREVIOUS_STATUSES = ['resolved', 'open'] as const;
export const previousAnswer = z.strictObject({
  id: z.string().describe('The previous finding\'s id: F1, F2, ...'),
  status: z.enum(PREVIOUS_STATUSES).describe('resolved: the current Task file resolves it, verified against the repository; open: it does not, or you cannot verify that it does.'),
  note: z.string().describe('Why: what in the current Task file resolves it, or what is still wrong.'),
});
export const followUpFinding = z.strictObject({
  ...checkFinding.shape,
  previous_id: z.string().nullable().describe('The F<n> of the previous finding this one restates, or null for a new finding.'),
});
export const followUpOutput = z.strictObject({
  paraphrase: checkOutput.shape.paraphrase,
  previous: z.array(previousAnswer).describe('One answer for each previous finding (F1, F2, ...).'),
  findings: z.array(followUpFinding),
  files: checkOutput.shape.files,
  verdict: checkOutput.shape.verdict,
});
export type PreviousAnswer = z.output<typeof previousAnswer>;
export type FollowUpOutput = z.output<typeof followUpOutput>;
export const FOLLOW_UP_SCHEMA: Record<string, unknown> = jsonSchema(followUpOutput);

// Compute the verdict from findings so the checker's verdict cannot override it.
export function checkVerdict(findings: readonly CheckFinding[]): CheckVerdict {
  return findings.some((item) => item.severity !== 'nit') ? 'not_ready' : 'ready';
}

const previousId = (index: number): string => `F${index + 1}`;
const sameId = (given: string | null | undefined, id: string): boolean => given?.trim().toUpperCase() === id;

// A finding that cites an earlier finding's ID replaces it. Otherwise a missing
// answer or any answer marked open keeps the earlier finding.
export function openPrevious(output: Pick<CheckOutput, 'findings'> | Pick<FollowUpOutput, 'findings' | 'previous'>, previous: readonly CheckFinding[]): CheckFinding[] {
  const answers = 'previous' in output ? output.previous : [];
  return previous.filter((_item, index) => {
    const id = previousId(index);
    const mine = answers.filter((answer) => sameId(answer.id, id));
    const resolved = mine.length > 0 && mine.every((answer) => answer.status === 'resolved');
    const restated = output.findings.some((item: CheckFinding & { previous_id?: string | null }) => sameId(item.previous_id, id));
    return !resolved && !restated;
  });
}

// When the Task declares scope, an expected change outside scope and may_touch
// would trigger a scope fix during implementation.
// Skip a duplicate if an existing finding of that kind names the path.
export function scopeFindings(task: string, files: CheckOutput['files'], given: readonly CheckFinding[] = []): CheckFinding[] {
  const fields = parseFrontMatter(task);
  const scope = fields === undefined ? undefined : taskScope(fields);
  if (fields === undefined || scope === undefined) {
    return [];
  }
  const touch = mayTouch(fields);
  const named = (kind: FindingKind, path: string): boolean => given.some((item) => item.kind === kind && (item.where.includes(path) || item.problem.includes(path)));
  const result: CheckFinding[] = [];
  for (const file of files) {
    if (scopeOf(file.path, scope, touch) === 'out' && !named('missing', file.path)) {
      result.push({
        kind: 'missing', severity: 'major', where: 'scope:',
        problem: `${file.path} (${file.action}) is a file the change needs, and scope: does not name it.`,
        expected: `Add ${file.path} to scope:, or say why it does not change.`,
      });
    }
  }
  for (const entry of scope) {
    if (!files.some((file) => file.path === entry || matchesGlob(file.path, entry)) && !named('overreach', entry)) {
      result.push({
        kind: 'overreach', severity: 'nit', where: 'scope:',
        problem: `scope: names ${entry}, and no change the goal needs falls under it.`,
        expected: `Remove ${entry} from scope:, or say what changes there.`,
      });
    }
  }
  return result;
}

// The factory promotes contradictions to blockers and recomputes the verdict.
// Keep open findings from the previous check unless a scope or slice finding matches them.
export function settleCheck(task: string, output: CheckOutput | FollowUpOutput, maxFiles?: number, previous: readonly CheckFinding[] = []): CheckOutput {
  const own = output.findings.map(({ kind, severity, where, problem, expected }): CheckFinding => ({ kind, severity: kind === 'contradiction' ? 'blocker' : severity, where, problem, expected }));
  const kept = openPrevious(output, previous);
  const factory = [...scopeFindings(task, output.files, [...own, ...kept]), ...sliceFindings(task, output.files, maxFiles)];
  const same = (a: CheckFinding, b: CheckFinding): boolean => a.kind === b.kind && a.where === b.where && a.problem === b.problem;
  const findings = [...own, ...kept.filter((item) => !factory.some((other) => same(item, other))), ...factory];
  return { paraphrase: output.paraphrase, findings, files: output.files, verdict: checkVerdict(findings) };
}

export function severityCounts(output: CheckOutput | null): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, nit: 0 };
  for (const item of output?.findings ?? []) {
    counts[item.severity] += 1;
  }
  return counts;
}

// When kind, location and problem match, count the primary check's severity.
export function recordCounts(record: CheckRecord): Record<Severity, number> {
  const counts = severityCounts(record.output);
  const primary = record.output?.findings ?? [];
  for (const item of record.codex?.output?.findings ?? []) {
    if (!primary.some((other) => other.kind === item.kind && other.where === item.where && other.problem === item.problem)) {
      counts[item.severity] += 1;
    }
  }
  return counts;
}

export function primaryLabel(record: CheckRecord): string {
  if (record.executor === 'codex') {
    const tokens = record.codex_tokens === undefined ? '' : `, ${record.codex_tokens.input + record.codex_tokens.output} tokens`;
    return `primary check by Codex, model ${record.model ?? 'unknown'}${tokens}`;
  }
  return `primary check by Claude, model ${record.model ?? 'default'}`;
}

// Limit added plus removed lines to this share of the previously checked text.
export const FOLLOW_UP_MAX_CHANGED = 0.4;

export function changedLineCount(diff: string): number {
  let count = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
    } else if (inHunk && (line.startsWith('+') || line.startsWith('-'))) {
      count += 1;
    }
  }
  return count;
}

export const lineCount = (text: string): number => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

// A failed supplemental check leaves the primary verdict in force.
export const recordVerdict = (record: CheckRecord): CheckVerdict | 'failed' =>
  record.status === 'failed' || record.output === null ? 'failed' : record.codex?.output?.verdict === 'not_ready' ? 'not_ready' : record.output.verdict;

export interface CheckSummary {
  state: 'none' | 'ready' | 'not_ready' | 'failed' | 'not_needed';
  check_reason: string | null;
  stale: boolean;
  running: boolean;
  blockers: number;
  majors: number;
  nits: number;
  ended_at: string | null;
  start_note: string | null;
}

// This note is advisory for manual Start.
export function startNote(summary: Pick<CheckSummary, 'state' | 'stale' | 'blockers' | 'majors'>): string | null {
  if (summary.state === 'not_needed') {
    return null;
  }
  if (summary.state === 'none') {
    return 'not checked';
  }
  if (summary.stale) {
    return 'stale';
  }
  if (summary.state === 'failed') {
    return 'check failed';
  }
  if (summary.state === 'not_ready') {
    return `not ready: ${summary.blockers} blocker, ${summary.majors} major`;
  }
  return null;
}

// An unknown current digest makes any stored check stale.
export function checkSummary(record: CheckRecord | undefined, currentSha: string | undefined, running = false): CheckSummary {
  const counts = record === undefined ? severityCounts(null) : recordCounts(record);
  const state = record === undefined ? 'none' : recordVerdict(record);
  const stale = record !== undefined && record.sha256 !== currentSha;
  const summary = { state, check_reason: null, stale, running, blockers: counts.blocker, majors: counts.major, nits: counts.nit, ended_at: record?.ended_at ?? null } as const;
  return { ...summary, start_note: startNote(summary) };
}

export const MAX_POINTS_REASON = 240;
// Use a string because the compiler emits Unicode line separators raw in regex literals.
const ONE_LINE = new RegExp('^[^\\r\\n\\u2028\\u2029]*\\S[^\\r\\n\\u2028\\u2029]*$');
const pointsReason = z.string().min(1).max(MAX_POINTS_REASON).regex(ONE_LINE)
  .describe(`Why, in one line of at most ${MAX_POINTS_REASON} characters.`);
export const pointsEstimate = z.union([
  z.strictObject({ points: z.literal(TASK_POINTS), split: z.literal(false), reason: pointsReason }),
  z.strictObject({ points: z.null(), split: z.literal(true), reason: pointsReason }),
]);
export type PointsEstimate = z.output<typeof pointsEstimate>;
// Null and absent both mean the checker gave no estimate.
export type Estimated<T> = T & { points_estimate?: PointsEstimate | null };

// Require a nullable estimate in the JSON schema. The parser accepts omission.
const estimateKey = z.union([...pointsEstimate.options, z.null()]).describe('Your estimate of the Task in story points, or null when you cannot estimate it.');
const estimating = <S extends z.ZodRawShape>(shape: S) => ({
  output: z.strictObject({ ...shape, points_estimate: estimateKey.optional() }),
  schema: jsonSchema(z.strictObject({ ...shape, points_estimate: estimateKey })),
});
const ESTIMATE_CHECK = estimating(checkOutput.shape);
const ESTIMATE_FOLLOW_UP = estimating(followUpOutput.shape);
export const ESTIMATE_CHECK_SCHEMA = ESTIMATE_CHECK.schema;
export const ESTIMATE_FOLLOW_UP_SCHEMA = ESTIMATE_FOLLOW_UP.schema;

export function checkSchemas(followUp: boolean, estimate: boolean): { schema: Record<string, unknown>; output: z.ZodType<Estimated<CheckOutput> | Estimated<FollowUpOutput>> } {
  if (estimate) {
    return followUp ? ESTIMATE_FOLLOW_UP : ESTIMATE_CHECK;
  }
  return followUp ? { schema: FOLLOW_UP_SCHEMA, output: followUpOutput } : { schema: CHECK_SCHEMA, output: checkOutput };
}

export const POINTS_INSTRUCTION = [
  '',
  '## Points estimate',
  '',
  `The Task's front matter has no \`points:\`. In points_estimate, estimate the work this Task asks for in story points: one of ${TASK_POINTS.join(', ')}, as `
    + '`{"points": N, "split": false, "reason": "..."}`. When the work is larger than '
    + `${MAX_TASK_POINTS} points, give \`{"points": null, "split": true, "reason": "..."}\` instead: the ticket should be split. `
    + `reason: one line of at most ${MAX_POINTS_REASON} characters saying why. Give null when you cannot estimate it. The estimate does not change your findings or the verdict.`,
  '',
].join('\n');

// The claude value means the primary checker, including Codex.
// Any points key prevents a proposal. A Jira estimate can only yield split advice.
export type ProposalSource = 'claude' | 'jira_split' | 'none';

export function proposalSource(task: string, ticket: string): ProposalSource {
  if (parseFrontMatter(task)?.has('points') !== false) {
    return 'none';
  }
  const jira = readJiraEstimate(task, ticket);
  return jira === undefined ? 'claude' : jiraTaskPoints(jira) === undefined ? 'jira_split' : 'none';
}

// sha256 hashes the Task text for approval. Split advice has no proposal_id.
export interface PointsProposal {
  points: TaskPoints | null;
  split: boolean;
  reason: string;
  sha256: string;
  proposal_id: string | null;
}

export const JIRA_SPLIT_REASON = `Jira estimate exceeds ${MAX_TASK_POINTS} points.`;

export const proposalId = (checkSha256: string, endedAt: string, points: TaskPoints, reason: string): string =>
  createHash('sha256').update(JSON.stringify([checkSha256, endedAt, points, reason]), 'utf8').digest('hex');

export function proposalOf(source: ProposalSource, estimate: PointsEstimate | null | undefined, task: string, record: Pick<CheckRecord, 'sha256' | 'ended_at'>, redactor: Redactor): PointsProposal | undefined {
  if (source === 'jira_split') {
    return { points: null, split: true, reason: JIRA_SPLIT_REASON, sha256: taskSha256(task), proposal_id: null };
  }
  if (source !== 'claude' || estimate === null || estimate === undefined) {
    return undefined;
  }
  const reason = redactor.freeText(estimate.reason).slice(0, MAX_POINTS_REASON);
  return { points: estimate.points, split: estimate.split, reason, sha256: taskSha256(task), proposal_id: estimate.points === null ? null : proposalId(record.sha256, record.ended_at, estimate.points, reason) };
}

// Pass the committed check for the current Task from CheckStore.read.
// Only a successful check of eligible text can supply a proposal.
export function proposalFor(record: CheckRecord | undefined, task: string, source: ProposalSource): PointsProposal | undefined {
  const proposal = record?.points_proposal;
  if (record === undefined || proposal === undefined || record.status !== 'checked' || record.output === null || proposal.sha256 !== taskSha256(task)) {
    return undefined;
  }
  if (source === 'jira_split') {
    return proposal.split && proposal.points === null && proposal.proposal_id === null && proposal.reason === JIRA_SPLIT_REASON ? proposal : undefined;
  }
  if (source !== 'claude') {
    return undefined;
  }
  if (proposal.points === null) {
    return proposal.split && proposal.proposal_id === null ? proposal : undefined;
  }
  const numeric = TASK_POINTS.includes(proposal.points) && !proposal.split && proposal.proposal_id === proposalId(record.sha256, record.ended_at, proposal.points, proposal.reason);
  return numeric ? proposal : undefined;
}

export function proposalLines(proposal: PointsProposal | undefined): string[] {
  if (proposal === undefined) {
    return [];
  }
  if (proposal.points === null) {
    return ['', `Points: split advised (above ${MAX_TASK_POINTS}): ${proposal.reason}`];
  }
  return ['', `Points proposed: ${proposal.points}: ${proposal.reason}`, `  sha256 ${proposal.sha256}`, `  proposal ${proposal.proposal_id ?? ''}`];
}

const pointsProposal = z.object({ points: z.literal(TASK_POINTS).nullable(), split: z.boolean(), reason: z.string(), sha256: z.string(), proposal_id: z.string().nullable() });

// The digest describes the current Task, including images and builds_on.
// A missing stored executor is reported as Claude.
export const TASK_CHECK_RESULT = z.object({
  verdict: z.enum(['none', 'ready', 'not_ready', 'failed']),
  sha256: z.string(),
  executor: z.enum(['claude', 'codex']).nullable(),
  paraphrase: z.string().nullable(),
  findings: z.array(checkFinding),
  files: z.array(checkFile),
  error: z.string().nullable(), codex: z.object({ verdict: z.enum(['ready', 'not_ready', 'failed']), reason: z.string(), findings: z.array(checkFinding), error: z.string().nullable(), model: z.string().nullable() }).nullable(),
  model: z.string().nullable(),
  checked_at: z.string().nullable(),
  running: z.boolean(),
  pending: z.boolean(),
  points_proposal: pointsProposal.optional(),
});

export function taskCheckResult(current: { sha256: string; record: CheckRecord | undefined; points_proposal?: PointsProposal }, running: boolean, pending: boolean): z.output<typeof TASK_CHECK_RESULT> {
  const { sha256, record } = current;
  const proposal = current.points_proposal === undefined ? {} : { points_proposal: current.points_proposal };
  if (record === undefined) {
    return { verdict: 'none', sha256, executor: null, paraphrase: null, findings: [], files: [], error: null, model: null, checked_at: null, running, pending, codex: null, ...proposal };
  }
  return {
    verdict: recordVerdict(record), sha256, executor: record.executor === 'codex' ? 'codex' : 'claude', paraphrase: record.output?.paraphrase ?? null, findings: record.output?.findings ?? [], files: record.output?.files ?? [],
    error: record.error, model: record.model, checked_at: record.ended_at, running, pending,
    codex: record.codex === undefined ? null : { verdict: record.codex.output?.verdict ?? 'failed', reason: record.codex.reason, findings: record.codex.output?.findings ?? [], error: record.codex.error, model: record.codex.model },
    ...proposal,
  };
}
