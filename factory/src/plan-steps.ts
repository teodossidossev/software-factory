// Run a workflow's planning steps beside the plan check in the same checkout.
// Only steps with findings: fix can change the verdict. The record keeps every step's answer.
import { isDeepStrictEqual } from 'node:util';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod/v4';
import type { ClaudeAttemptUsage } from './claude-usage.js';
import type { ReviewEffort } from './config.js';
import { listSkills, missingSkill, type SkillList } from './planning-skills.js';
import type { FollowUpContext } from './prompts.js';
import { Redactor, replaceSecret } from './redact.js';
import { oneLine, type ReviewOptions, runStructuredSession, SEVERITIES, SEVERITY_DEFINITIONS, type StructuredSession } from './review.js';
import { factoryTokens } from './secrets.js';
import type { CheckRecord, CheckRun, FollowUpPlan } from './task-check.js';
import { type CheckFinding, checkFinding, checkVerdict, FINDING_KIND_DEFINITIONS, FINDING_KINDS, followUpOutput, jsonSchema, openPrevious, type PreviousAnswer, recordVerdict } from './task-check-output.js';
import { goesToFix } from './workflow-schema.js';
import type { BuiltWorkflow } from './workflow.js';

export const PLAN_STEP_TIMEOUT_MS = 10 * 60_000;
export const MAX_STEP_FINDINGS = 30;
export const MAX_STEP_SUMMARY_CHARS = 400;
// Node runs timers above this limit almost immediately.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Unset model and effort use the plan check's settings.
export interface PlanStep {
  id: string;
  findings: 'fix' | 'comments';
  model?: string;
  effort?: ReviewEffort;
  timeoutMs?: number;
  skills: SkillList;
}

const answer = z.strictObject({
  summary: z.string().describe('One or two sentences: what you looked at in the plan and in the repository.'),
  findings: z.array(checkFinding),
});
export type PlanStepAnswer = z.output<typeof answer>;
const ANSWER_SCHEMA = jsonSchema(answer);
const followUpAnswer = z.strictObject({ ...answer.shape, previous: followUpOutput.shape.previous, findings: followUpOutput.shape.findings });
type FollowUpStepAnswer = z.output<typeof followUpAnswer>;
const FOLLOW_UP_ANSWER_SCHEMA = jsonSchema(followUpAnswer);

export interface PlanStepRecord {
  id: string;
  findings: 'fix' | 'comments';
  output: PlanStepAnswer | null;
  previous?: PreviousAnswer[];
  error: string | null;
  model: string | null;
  effort: string | null;
  skills: string[];
  cost_usd: number | null; // Zero if unlaunched, null if unknown.
  started_at: string;
  ended_at: string;
}

export function stepName(id: string): string {
  const words = id.replace(/[_-]+/g, ' ').trim();
  return words === '' ? id : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export function planStepsOf({ workflow, setIn }: Pick<BuiltWorkflow, 'workflow' | 'setIn'>): PlanStep[] {
  return (workflow.planning?.steps ?? []).flatMap((step, index) => (step.enabled === false ? [] : [{
    id: step.id, findings: goesToFix(step) ? 'fix' as const : 'comments' as const,
    ...(step.model == null ? {} : { model: step.model }), ...(step.effort == null ? {} : { effort: step.effort as ReviewEffort }), ...(step.timeout_ms == null ? {} : { timeoutMs: step.timeout_ms }),
    skills: { names: step.skills ?? [], file: setIn(['planning', 'steps', index, 'skills']) ?? null, field: `the step ${step.id}` },
  }]));
}

// Replace the plan check prompt's opening and answer instructions.
export interface StepReading {
  opening: string;
  lines: string[];
}

export function stepReading(ticket: string, step: Pick<PlanStep, 'id' | 'findings'>): StepReading {
  return {
    opening: `The step ${stepName(step.id)} (${step.id}) reads the Task file of ticket ${ticket}, before an Implementer builds it. You read; you change nothing.`,
    lines: [
      '- Read the Task file the way the skills below say: each <skill> block is one skill of this step. Use a skill that speaks of a finished change, a diff or a Patch on what this plan would bring about.',
      '- Give every finding a kind, a severity, where (the Task section, or path:line), the problem and what the Task should say instead. Kinds:',
      ...FINDING_KINDS.map((kind) => `  - \`${kind}\`: ${FINDING_KIND_DEFINITIONS[kind]}.`),
      '- Severities:',
      ...SEVERITIES.map((severity) => `  - \`${severity}\`: ${SEVERITY_DEFINITIONS[severity]}.`),
      step.findings === 'fix'
        ? '- Your findings join those of the plan check: a `blocker` or a `major` holds the start until the Task file is changed; a `nit` holds nothing.'
        : '- Every finding is a comment for the user, whatever its severity: none holds the start, and none goes to the Implementer.',
      `- At most ${MAX_STEP_FINDINGS} findings are kept, the most severe. No finding is a good answer when nothing stands out.`,
      '- summary: one or two sentences saying what you looked at.',
    ],
  };
}

export type PreparedPlanStep = { step: PlanStep; blocks: string; error?: undefined } | { step: PlanStep; error: string };

// A skill that is not installed blocks the whole check.
// A skill that cannot be sent fails only its own step.
export async function preparePlanSteps(steps: readonly PlanStep[]): Promise<PreparedPlanStep[] | { error: string }> {
  const missing = await missingSkill(steps.map((step) => step.skills));
  if (missing !== undefined) {
    return { error: missing };
  }
  return Promise.all(steps.map(async (step): Promise<PreparedPlanStep> => {
    const read = await listSkills(step.skills);
    if ('error' in read) {
      return { step, error: read.error };
    }
    const [omitted] = read.names.skills_omitted ?? [];
    return omitted === undefined ? { step, blocks: read.text }
      : { step, error: `The skill "${omitted}" could not be sent: it has no readable SKILL.md, or the skills of this step are too long together.` };
  }));
}

export interface PlanReading {
  session: Omit<ReviewOptions, 'onMessage'>;
  guard: () => Promise<Pick<StructuredSession<unknown>, 'deny' | 'hooks'>>;
  prompt: (reading: StepReading, blocks: string, followUp?: FollowUpContext) => string;
  followUp?: Pick<FollowUpPlan, 'of' | 'diff'>;
  ticket: string;
  stateDir: string;
}

export interface PlanStepRun {
  record: PlanStepRecord;
  usage?: ClaudeAttemptUsage | null; // Absent if no session launched.
}

const limitWords = (ms: number): string => {
  const [count, unit] = ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [ms / 1000, 'second'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
};

// Keep the ellipsis within the limit and preserve surrogate pairs at the cut.
function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 2);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 2 : max - 1)}…`;
}

// Earlier findings that stay open come after the answer's own. Rank all by severity for the cut and
// keep them in that order.
function settled(output: PlanStepAnswer | FollowUpStepAnswer, previous: readonly CheckFinding[] = []): PlanStepAnswer {
  const all = [...output.findings, ...openPrevious(output, previous)].map(({ kind, severity, where, problem, expected }): CheckFinding => ({ kind, severity: kind === 'contradiction' ? 'blocker' : severity, where, problem, expected }));
  const kept = new Set([...all].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, MAX_STEP_FINDINGS));
  return { summary: cut(output.summary, MAX_STEP_SUMMARY_CHARS), findings: all.filter((item) => kept.has(item)) };
}

const MIN_TOKEN_START = 8;

// Redact factory tokens, including prefixes of at least eight characters left by truncation.
function withoutTokens(text: string, tokens: readonly string[]): string {
  return tokens.reduce((left, token) => {
    const whole = replaceSecret(left, token, '[redacted]');
    let start = token.length - 1;
    while (start >= MIN_TOKEN_START && !whole.endsWith(token.slice(0, start))) {
      start -= 1;
    }
    return start < MIN_TOKEN_START ? whole : `${whole.slice(0, -start)}[redacted]`;
  }, text);
}

// Return session failures in the step record, with sensitive text redacted.
async function readByStep(prepared: PreparedPlanStep, { session, guard, prompt, ticket, stateDir, followUp }: PlanReading): Promise<PlanStepRun> {
  const { step } = prepared;
  const model = step.model ?? session.model;
  const effort = step.effort ?? session.effort;
  const startedAt = new Date().toISOString();
  const end = (fields: Pick<PlanStepRecord, 'output' | 'error' | 'previous'>, of: { model?: string | null; cost?: number | null } = {}): PlanStepRecord => ({
    id: step.id, findings: step.findings, ...fields, model: of.model ?? model ?? null, effort: effort ?? null, skills: [...step.skills.names], cost_usd: of.cost === undefined ? 0 : of.cost,
    started_at: startedAt, ended_at: new Date().toISOString(),
  });
  if (prepared.error !== undefined) {
    return { record: end({ output: null, error: prepared.error }) };
  }
  const tokens = await factoryTokens({ stateDir });
  const redactor = new Redactor({ cwd: session.cwd, secrets: tokens });
  // Redactor.failure does not know the factory tokens. Strip them before testing the message.
  const failure = (message: string): string => redactor.failure(withoutTokens(message, tokens));
  try {
    // Other skills look for other things, so the step then reads the whole plan.
    const prior = followUp?.of.own_steps?.find(({ id, skills }) => id === step.id && isDeepStrictEqual(skills, step.skills.names))?.output;
    const context = followUp !== undefined && prior != null ? { findings: prior.findings, diff: followUp.diff } : undefined;
    const form = context === undefined ? { schema: ANSWER_SCHEMA, output: answer } : { schema: FOLLOW_UP_ANSWER_SCHEMA, output: followUpAnswer };
    const guarded = await guard();
    const timeoutMs = step.timeoutMs ?? PLAN_STEP_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMEOUT_MS));
    const outcome = await runStructuredSession<PlanStepAnswer | FollowUpStepAnswer>(prompt(stepReading(ticket, step), prepared.blocks, context), {
      ...session, model, effort, signal: AbortSignal.any([session.signal, timeout]),
      // Let the redactor track withheld reads so a later failure cannot reveal them.
      onMessage: async (message: SDKMessage) => void redactor.reviewMessage(message),
    }, { ...guarded, ...form, noun: 'step', outputNoun: 'answer' });
    const measured = outcome.usage === undefined ? {} : { usage: outcome.usage };
    if (outcome.ok) {
      const output = redactor.output(outcome.output);
      const previous = 'previous' in output ? { previous: output.previous } : {};
      return { ...measured, record: end({ output: settled(output, context?.findings), ...previous, error: null }, { model: outcome.model, cost: outcome.costUsd }) };
    }
    const error = timeout.aborted && !session.signal.aborted ? `It reached its time limit of ${limitWords(timeoutMs)}.` : failure(outcome.message);
    return { ...measured, record: end({ output: null, error }, { model: outcome.model, cost: outcome.usage === undefined ? 0 : outcome.usage?.costUsd ?? null }) };
  } catch (error) {
    return { record: end({ output: null, error: failure(`The step could not build its path denials: ${error instanceof Error ? error.message : String(error)}`).slice(0, 1000) }) };
  }
}

// Run the steps concurrently and return them in workflow order.
// Step failures stay in their records, so one failure cannot reject the whole batch.
export const readPlan = (steps: readonly PreparedPlanStep[], reading: PlanReading): Promise<PlanStepRun[]> => Promise.all(steps.map((step) => readByStep(step, reading)));

const sum = (values: ReadonlyArray<number | null>): number | null => values.reduce<number | null>((total, value) => (total === null || value === null ? null : total + value), 0);

// Undefined means no session launched. Null means both total tokens and total cost are unknown.
function usageOf(parts: ReadonlyArray<ClaudeAttemptUsage | null | undefined>): ClaudeAttemptUsage | null | undefined {
  const launched = parts.filter((part) => part !== undefined);
  if (launched.length === 0) {
    return undefined;
  }
  const costUsd = sum(launched.map((part) => part?.costUsd ?? null));
  const [input, cached, output] = (['input', 'cached_input', 'output'] as const).map((key) => sum(launched.map((part) => part?.tokens?.[key] ?? null)));
  const tokens = input == null || cached == null || output == null ? null : { input, cached_input: cached, output };
  return tokens === null && costUsd === null ? null : { tokens, costUsd };
}

const named = (step: PlanStepRecord): CheckFinding[] => (step.output?.findings ?? []).map((item) => ({ ...item, problem: `${stepName(step.id)}: ${item.problem}` }));
const sentence = (text: string): string => (/[.!?…]$/u.test(text.trimEnd()) ? text.trimEnd() : `${text.trimEnd()}.`);

// Keep a failed or not_ready verdict ahead of any failure from a fix step.
// A failed fix step can turn an otherwise ready check into a failure.
export function joinPlanSteps(run: Omit<CheckRun, 'task'>, steps: readonly PlanStepRun[]): Omit<CheckRun, 'task'> {
  if (steps.length === 0) {
    return run;
  }
  const own = steps.map((step) => step.record);
  const record: CheckRecord = { ...run.record, cost_usd: sum([run.record.cost_usd, ...own.map((step) => step.cost_usd)]), own_steps: own };
  // Leave Claude usage out of Codex check records even when their Claude steps launched.
  const usage = record.executor === 'codex' ? undefined : usageOf([run.usage, ...steps.map((step) => step.usage)]);
  const joined = { ...run, ...(usage === undefined ? {} : { usage }), ...(steps.some((step) => step.usage !== undefined) ? { launched: true as const } : {}) };
  if (record.status === 'failed' || record.output === null) {
    return { ...joined, record };
  }
  const fix = own.filter((step) => step.findings === 'fix');
  const findings = [...record.output.findings, ...fix.flatMap(named)];
  const read: CheckRecord = { ...record, output: { ...record.output, findings, verdict: checkVerdict(findings) } };
  const failed = fix.find((step) => step.output === null);
  if (failed === undefined || recordVerdict(read) === 'not_ready') {
    return { ...joined, record: read };
  }
  // A failed check proposes no points.
  const { points_proposal: _dropped, ...rest } = record;
  return { ...joined, record: { ...rest, status: 'failed', output: null, error: `${stepName(failed.id)} failed: ${sentence(failed.error ?? 'unknown error')} The plan check itself found the plan ready.` } };
}

// Strip appended fix findings before a follow-up check inherits the primary findings.
export function ownFindings(record: Pick<CheckRecord, 'output' | 'own_steps'>): CheckFinding[] {
  const all = record.output?.findings ?? [];
  const joined = (record.own_steps ?? []).reduce((count, step) => count + (step.findings === 'fix' ? step.output?.findings.length ?? 0 : 0), 0);
  return all.slice(0, Math.max(0, all.length - joined));
}

export interface PlanStepLine {
  text: string;
  failed: boolean;
  run?: { model: string | null; cost_usd: number | null; ms: number | null };
}

// The view omits run details when recorded cost is zero.
function runOf({ model, cost_usd, started_at, ended_at }: PlanStepRecord): Pick<PlanStepLine, 'run'> {
  if (cost_usd === 0) {
    return {};
  }
  const ms = Date.parse(ended_at) - Date.parse(started_at);
  return { run: { model, cost_usd, ms: ms >= 0 ? ms : null } };
}

function lineOf(step: PlanStepRecord): PlanStepLine {
  const name = stepName(step.id);
  if (step.output === null) {
    return { text: `${name} did not finish reading this plan: ${oneLine(step.error ?? 'unknown error')}`, failed: true, ...runOf(step) };
  }
  const { summary, findings } = step.output;
  const counted = (count: number, one: string, many = `${one}s`): string[] => (count === 0 ? [] : [`${count} ${count === 1 ? one : many}`]);
  const nits = findings.filter((item) => item.severity === 'nit').length;
  const counts = step.findings === 'comments' ? counted(findings.length, 'comment') : [...counted(findings.length - nits, 'to fix', 'to fix'), ...counted(nits, 'note')];
  const read = counts.length === 0 ? `${name} read this plan and found nothing.` : `${name} read this plan: ${counts.join(', ')}.`;
  return { text: `${read} ${oneLine(summary)}`.trimEnd(), failed: false, ...runOf(step) };
}

export function planStepLines(record: Pick<CheckRecord, 'own_steps'> | undefined, steps: ReadonlyArray<Pick<PlanStep, 'id'>> = []): PlanStepLine[] {
  const ran = record?.own_steps ?? [];
  return [
    ...ran.map(lineOf),
    ...steps.filter((step) => !ran.some(({ id }) => id === step.id))
      .map((step) => ({ text: `${stepName(step.id)} has not read this plan. It reads only with the plan check: Check again runs both.`, failed: false })),
  ];
}

export function printedSteps(record: Pick<CheckRecord, 'own_steps' | 'output'>): string[] {
  const lines = (record.own_steps ?? []).flatMap((step) => [
    lineOf(step).text,
    ...(step.findings === 'fix' && record.output !== null ? [] : step.output?.findings ?? []).map((item) => `  - [${item.severity}] [${item.kind}] ${item.where}: ${item.problem} Expected: ${item.expected}`),
  ]);
  return lines.length === 0 ? [] : ['', ...lines];
}
