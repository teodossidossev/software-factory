// The Task check's output (src/task-check.ts): the schemas its sessions answer in, the verdict a
// stored record counts as, and the points a check proposes for an unpointed Task (ADR 0006, Part 2).
// In a workspace whose engine is workflow (src/workspace-engine.ts), the Claude check of a Task
// without a `points:` key estimates it (one of TASK_POINTS, or split advice above MAX_TASK_POINTS);
// a Task whose front matter records the ticket's Jira estimate (readJiraEstimate) is not estimated,
// and above MAX_TASK_POINTS the factory itself advises a split. The proposal is kept on the check's
// record (CheckRecord.points_proposal) and counts only while that record is the current Task file's
// check and the Task is still eligible (proposalFor). Codex never estimates.
import { createHash } from 'node:crypto';
import * as z from 'zod/v4';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import type { Redactor } from './redact.js';
import { SEVERITIES, SEVERITY_DEFINITIONS } from './review.js';
import type { CheckRecord } from './task-check.js';
import { jiraTaskPoints, MAX_TASK_POINTS, parseFrontMatter, readJiraEstimate, taskSha256 } from './task-file.js';
import { readWorkspaceEngine } from './workspace-engine.js';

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
// paraphrase is the first property: the checker writes it before anything else.
export const checkOutput = z.strictObject({
  paraphrase: z.string().min(1).describe('What the Task proposes, in your own words, written before anything else: 3-8 sentences.'),
  findings: z.array(checkFinding),
  files: z.array(checkFile).describe('Every file you expect the change to create, modify or delete, tests and docs included.'),
  verdict: z.enum(['ready', 'not_ready']).describe('ready when no finding is a blocker or major; not_ready otherwise.'),
});
export type CheckFinding = z.output<typeof checkFinding>;
export type CheckOutput = z.output<typeof checkOutput>;
export type CheckVerdict = CheckOutput['verdict'];
// A schema as sent as outputFormat: draft-07 without $schema (as the review's).
function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { target: 'draft-7' });
  return rest;
}
export const CHECK_SCHEMA: Record<string, unknown> = jsonSchema(checkOutput);

// A follow-up check's output (see runTaskCheck): checkOutput plus, after the paraphrase, its answer
// on each previous finding (previous), and on each finding the previous finding it restates.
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

// What a stored check counts as: failed when the Claude check failed (never ready); not_ready when
// its Codex part gave an output that is not ready; else the Claude check's verdict. A failed Codex
// part holds nothing.
export const recordVerdict = (record: CheckRecord): CheckVerdict | 'failed' =>
  record.status === 'failed' || record.output === null ? 'failed' : record.codex?.output?.verdict === 'not_ready' ? 'not_ready' : record.output.verdict;

// The most characters of a proposal's reason, as the checker writes it and as it is kept.
export const MAX_POINTS_REASON = 240;
// The reason of an estimate: one line (no CR, LF, U+2028 or U+2029), not blank. Built from a
// string: the compiler writes the line separators of a regular expression literal raw.
const ONE_LINE = new RegExp('^[^\\r\\n\\u2028\\u2029]*\\S[^\\r\\n\\u2028\\u2029]*$');
const pointsReason = z.string().min(1).max(MAX_POINTS_REASON).regex(ONE_LINE)
  .describe(`Why, in one line of at most ${MAX_POINTS_REASON} characters.`);
// The checker's estimate: one of TASK_POINTS, or split advice for work above MAX_TASK_POINTS.
export const pointsEstimate = z.union([
  z.strictObject({ points: z.literal(TASK_POINTS), split: z.literal(false), reason: pointsReason }),
  z.strictObject({ points: z.null(), split: z.literal(true), reason: pointsReason }),
]);
export type PointsEstimate = z.output<typeof pointsEstimate>;
// An output of an estimating check: points_estimate, null when the checker gives none; left out
// (an older checker) it is none as well.
export type Estimated<T> = T & { points_estimate?: PointsEstimate | null };

// The estimating checks' schemas: the JSON schema requires points_estimate (nullable); the parser
// also takes an output without it.
const estimateKey = z.union([...pointsEstimate.options, z.null()]).describe('Your estimate of the Task in story points, or null when you cannot estimate it.');
const estimating = <S extends z.ZodRawShape>(shape: S) => ({
  output: z.strictObject({ ...shape, points_estimate: estimateKey.optional() }),
  schema: jsonSchema(z.strictObject({ ...shape, points_estimate: estimateKey })),
});
const ESTIMATE_CHECK = estimating(checkOutput.shape);
const ESTIMATE_FOLLOW_UP = estimating(followUpOutput.shape);
export const ESTIMATE_CHECK_SCHEMA = ESTIMATE_CHECK.schema;
export const ESTIMATE_FOLLOW_UP_SCHEMA = ESTIMATE_FOLLOW_UP.schema;

// The schema and parser of a Claude check: full or follow-up, estimating or not.
export function checkSchemas(followUp: boolean, estimate: boolean): { schema: Record<string, unknown>; output: z.ZodType<Estimated<CheckOutput> | Estimated<FollowUpOutput>> } {
  if (estimate) {
    return followUp ? ESTIMATE_FOLLOW_UP : ESTIMATE_CHECK;
  }
  return followUp ? { schema: FOLLOW_UP_SCHEMA, output: followUpOutput } : { schema: CHECK_SCHEMA, output: checkOutput };
}

// What an estimating Claude check's prompt ends with.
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

// Who proposes the points of a Task: the Claude check (claude), the factory from the Task's Jira
// estimate above MAX_TASK_POINTS (jira_split), or nobody (none): a classic workspace, a Task without
// a front matter, with a points key (an empty or invalid one included) or with a Jira estimate within
// the scale.
export type ProposalSource = 'claude' | 'jira_split' | 'none';

export async function proposalSource(workspace: string, stateRoot: string, task: string, ticket: string): Promise<ProposalSource> {
  if ((await readWorkspaceEngine(workspace, stateRoot)) !== 'workflow' || parseFrontMatter(task)?.has('points') !== false) {
    return 'none';
  }
  const jira = readJiraEstimate(task, ticket);
  return jira === undefined ? 'claude' : jiraTaskPoints(jira) === undefined ? 'jira_split' : 'none';
}

// A proposal as a record keeps it: the points (null for split advice), the redacted reason,
// sha256: taskSha256 of the checked Task text (what sf plan approve --sha256 takes), and proposal_id
// (proposalId) of a numeric one, null for split advice.
export interface PointsProposal {
  points: TaskPoints | null;
  split: boolean;
  reason: string;
  sha256: string;
  proposal_id: string | null;
}

export const JIRA_SPLIT_REASON = `Jira estimate exceeds ${MAX_TASK_POINTS} points.`;

// The id of a numeric proposal: the lowercase sha256 of the JSON of the record's check sha256, its
// end, the points and the reason kept.
export const proposalId = (checkSha256: string, endedAt: string, points: TaskPoints, reason: string): string =>
  createHash('sha256').update(JSON.stringify([checkSha256, endedAt, points, reason]), 'utf8').digest('hex');

// The proposal of a successful check of task (its record's check sha256 and end): the factory's
// split advice for jira_split; the checker's estimate for claude, its reason redacted and cut to
// MAX_POINTS_REASON (none when it gave none); none otherwise.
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

// The proposal of record that counts for task now. The caller reads record as the current Task
// file's committed check (CheckStore.read); here it must be a successful one, its proposal of exactly
// this text, the Task still eligible (source) and the proposal one source gives (a numeric one with
// its id).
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

// The lines sf check-task prints of a proposal: the estimate with the Task's sha256 and the
// proposal's id (sf plan approve --sha256 and --proposal), or the split advice; with the reason.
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

// task_check's answer (src/server.ts); its sha256 is the check sha256 of the current Task file.
export const TASK_CHECK_RESULT = z.object({
  verdict: z.enum(['none', 'ready', 'not_ready', 'failed']),
  sha256: z.string(),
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

// task_check's answer of the current Task file's check (TaskChecks.current): none without a record.
export function taskCheckResult(current: { sha256: string; record: CheckRecord | undefined; points_proposal?: PointsProposal }, running: boolean, pending: boolean): z.output<typeof TASK_CHECK_RESULT> {
  const { sha256, record } = current;
  const proposal = current.points_proposal === undefined ? {} : { points_proposal: current.points_proposal };
  if (record === undefined) {
    return { verdict: 'none', sha256, paraphrase: null, findings: [], files: [], error: null, model: null, checked_at: null, running, pending, codex: null, ...proposal };
  }
  return {
    verdict: recordVerdict(record), sha256, paraphrase: record.output?.paraphrase ?? null, findings: record.output?.findings ?? [], files: record.output?.files ?? [],
    error: record.error, model: record.model, checked_at: record.ended_at, running, pending,
    codex: record.codex === undefined ? null : { verdict: record.codex.output?.verdict ?? 'failed', reason: record.codex.reason, findings: record.codex.output?.findings ?? [], error: record.codex.error, model: record.codex.model },
    ...proposal,
  };
}
