// The steps of a workspace that read the plan with the plan check (insert_after: after: task_check,
// planning.steps of the effective workflow; src/workflow-places.ts holds their rules). Whenever the plan
// check runs (src/task-check.ts), each step that is on reads the same Task file by its own skills, in a
// Claude session of its own beside the check's: the same checkout, tools, denials, guards and turns, the
// check's model and effort where the step names none, and a time limit (preparePlanSteps, readPlan).
// What a step finds goes one of two ways (joinPlanSteps):
// - findings: fix (the default): its findings join the end of the check's own list, each with the step's
//   name in front, and the verdict is taken again from the whole list. A step that failed fails a check
//   that is ready otherwise, so the start waits for it.
// - findings: comments: they stand in the record's own_steps alone and hold nothing.
// The record keeps every step that ran in own_steps, its findings without a name in front, whatever came
// of the check. ownFindings gives the check's own list back, for a follow-up check; planStepLines says for
// each step whether it has read the plan as it is now (the ticket's page), and printedSteps what the steps
// of one check found (sf check-task).
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import * as z from 'zod/v4';
import type { ClaudeAttemptUsage } from './claude-usage.js';
import type { ReviewEffort } from './config.js';
import { listSkills, missingSkill, type SkillList } from './planning-skills.js';
import { Redactor, replaceSecret } from './redact.js';
import { oneLine, type ReviewOptions, runStructuredSession, SEVERITIES, SEVERITY_DEFINITIONS, type StructuredSession } from './review.js';
import { factoryTokens } from './secrets.js';
import type { CheckRecord, CheckRun } from './task-check.js';
import { type CheckFinding, checkFinding, checkVerdict, FINDING_KIND_DEFINITIONS, FINDING_KINDS, jsonSchema, recordVerdict } from './task-check-output.js';
import { goesToFix } from './workflow-schema.js';
import type { BuiltWorkflow } from './workflow.js';

// A session is ended past this time where the step sets no timeout_ms.
export const PLAN_STEP_TIMEOUT_MS = 10 * 60_000;
// The findings kept of one answer, the most severe, and the length its summary is cut at.
export const MAX_STEP_FINDINGS = 30;
export const MAX_STEP_SUMMARY_CHARS = 400;
// The longest a timer can wait: Node ends one set for longer at once.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// A step that is on, as the settings files give it now. What it does not say it has from the check.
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

// A step that ran, as the check's record keeps it: its answer, or why it gave none; the model its
// session reported, else the one it was started with; the skills of its list; and its USD (0 without a
// session, null when unknown).
export interface PlanStepRecord {
  id: string;
  findings: 'fix' | 'comments';
  output: PlanStepAnswer | null;
  error: string | null;
  model: string | null;
  effort: string | null;
  skills: string[];
  cost_usd: number | null;
  started_at: string;
  ended_at: string;
}

// The name of a step in words, from its ID, as the dashboard's pages write it: plan_security is "Plan security".
export function stepName(id: string): string {
  const words = id.replace(/[_-]+/g, ' ').trim();
  return words === '' ? id : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

// The steps of a loaded workflow that are on, in their order; each list of skills with the settings file
// that set it.
export function planStepsOf({ workflow, setIn }: Pick<BuiltWorkflow, 'workflow' | 'setIn'>): PlanStep[] {
  return (workflow.planning?.steps ?? []).flatMap((step, index) => (step.enabled === false ? [] : [{
    id: step.id, findings: goesToFix(step) ? 'fix' as const : 'comments' as const,
    ...(step.model == null ? {} : { model: step.model }), ...(step.effort == null ? {} : { effort: step.effort as ReviewEffort }), ...(step.timeout_ms == null ? {} : { timeoutMs: step.timeout_ms }),
    skills: { names: step.skills ?? [], file: setIn(['planning', 'steps', index, 'skills']) ?? null, field: `the step ${step.id}` },
  }]));
}

// What a step's prompt says in place of the check's opening and of its lines from the paraphrase to the
// verdict (checkPrompt, src/prompts.ts).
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

// A step with its skills read: their <skill> blocks, or why it cannot be asked (error).
export type PreparedPlanStep = { step: PlanStep; blocks: string; error?: undefined } | { step: PlanStep; error: string };

// The steps' skills, read now from the installed ones. error: a skill of one of them is not installed,
// and no session of the check may start. A skill that is installed and cannot be sent fails its step alone.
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

// What the check gives each step: its settings (the model, the effort, the turns, the executable, the
// sandbox, the images and the path denials of its own Claude session), the rules and hooks that guard that
// session, the prompt of a step and the state directory, whose tokens are redacted.
export interface PlanReading {
  session: Omit<ReviewOptions, 'onMessage'>;
  guard: () => Promise<Pick<StructuredSession<unknown>, 'deny' | 'hooks'>>;
  prompt: (reading: StepReading, blocks: string) => string;
  ticket: string;
  stateDir: string;
}

// A step's end: its record and what its session measured (absent: none was launched).
export interface PlanStepRun {
  record: PlanStepRecord;
  usage?: ClaudeAttemptUsage | null;
}

const limitWords = (ms: number): string => {
  const [count, unit] = ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [ms / 1000, 'second'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
};

// The text's first characters up to max, never splitting a surrogate pair; a cut text ends in "…".
function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 2);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 2 : max - 1)}…`;
}

// A redacted answer as the factory keeps it: a contradiction is a blocker, and of more than
// MAX_STEP_FINDINGS the most severe stay, in the answer's order.
function settled({ summary, findings }: PlanStepAnswer): PlanStepAnswer {
  const all = findings.map((item): CheckFinding => (item.kind === 'contradiction' ? { ...item, severity: 'blocker' } : item));
  const kept = new Set([...all].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)).slice(0, MAX_STEP_FINDINGS));
  return { summary: cut(summary, MAX_STEP_SUMMARY_CHARS), findings: all.filter((item) => kept.has(item)) };
}

// The fewest characters of a token at the end of a failure's text that count as its start.
const MIN_TOKEN_START = 8;

// A failure's text without the factory's tokens, which Redactor.failure does not know: each whole one,
// and the start of one where the session's cut of a long message went through it.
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

// One step's session. Never throws: whatever keeps it from an answer is the step's error, redacted.
async function readByStep(prepared: PreparedPlanStep, { session, guard, prompt, ticket, stateDir }: PlanReading): Promise<PlanStepRun> {
  const { step } = prepared;
  const model = step.model ?? session.model;
  const effort = step.effort ?? session.effort;
  const startedAt = new Date().toISOString();
  const end = (fields: Pick<PlanStepRecord, 'output' | 'error'>, of: { model?: string | null; cost?: number | null } = {}): PlanStepRecord => ({
    id: step.id, findings: step.findings, ...fields, model: of.model ?? model ?? null, effort: effort ?? null, skills: [...step.skills.names], cost_usd: of.cost === undefined ? 0 : of.cost,
    started_at: startedAt, ended_at: new Date().toISOString(),
  });
  if (prepared.error !== undefined) {
    return { record: end({ output: null, error: prepared.error }) };
  }
  // factoryTokens never rejects: a token file that cannot be read adds none.
  const tokens = await factoryTokens({ stateDir });
  const redactor = new Redactor({ cwd: session.cwd, secrets: tokens });
  // The tokens go first: they hold nothing that failure() withholds a message for.
  const failure = (message: string): string => redactor.failure(withoutTokens(message, tokens));
  try {
    const guarded = await guard();
    const timeoutMs = step.timeoutMs ?? PLAN_STEP_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMEOUT_MS));
    const outcome = await runStructuredSession(prompt(stepReading(ticket, step), prepared.blocks), {
      ...session, model, effort, signal: AbortSignal.any([session.signal, timeout]),
      // Every message passes the redactor, so a failure after a withheld read is withheld too.
      onMessage: async (message: SDKMessage) => void redactor.reviewMessage(message),
    }, { ...guarded, schema: ANSWER_SCHEMA, output: answer, noun: 'step', outputNoun: 'answer' });
    const measured = outcome.usage === undefined ? {} : { usage: outcome.usage };
    if (outcome.ok) {
      return { ...measured, record: end({ output: settled(redactor.output(outcome.output)), error: null }, { model: outcome.model, cost: outcome.costUsd }) };
    }
    const error = timeout.aborted && !session.signal.aborted ? `It reached its time limit of ${limitWords(timeoutMs)}.` : failure(outcome.message);
    return { ...measured, record: end({ output: null, error }, { model: outcome.model, cost: outcome.usage === undefined ? 0 : outcome.usage?.costUsd ?? null }) };
  } catch (error) {
    // Only what comes before the session throws: the guard and the path denials.
    return { record: end({ output: null, error: failure(`The step could not build its path denials: ${error instanceof Error ? error.message : String(error)}`).slice(0, 1000) }) };
  }
}

// Every step's session at once; the runs in the steps' order once the last has ended. Never throws.
export const readPlan = (steps: readonly PreparedPlanStep[], reading: PlanReading): Promise<PlanStepRun[]> => Promise.all(steps.map((step) => readByStep(step, reading)));

// A sum with an unknown part is unknown.
const sum = (values: ReadonlyArray<number | null>): number | null => values.reduce<number | null>((total, value) => (total === null || value === null ? null : total + value), 0);

// What the Claude sessions of a check measured together, the check's own (undefined: it has none) and the
// steps'; undefined when none was launched, null when nothing of it is known.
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
// An error as a sentence that another one can follow.
const sentence = (text: string): string => (/[.!?…]$/u.test(text.trimEnd()) ? text.trimEnd() : `${text.trimEnd()}.`);

// The check's own run with its steps' (none: the run as it is): own_steps, the cost and the usage of all
// of them, and what the steps with findings: fix make of the output and the verdict. A check that failed
// itself keeps its error, and one that is not ready, by whomever, stays so; else the first such step that
// failed fails the check.
export function joinPlanSteps(run: Omit<CheckRun, 'task'>, steps: readonly PlanStepRun[]): Omit<CheckRun, 'task'> {
  if (steps.length === 0) {
    return run;
  }
  const own = steps.map((step) => step.record);
  const record: CheckRecord = { ...run.record, cost_usd: sum([run.record.cost_usd, ...own.map((step) => step.cost_usd)]), own_steps: own };
  // A check of Codex alone has no Claude usage: that a session of a step was launched is said by launched.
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

// The check's own findings of a record: its list without its last ones, those of the steps with findings: fix.
export function ownFindings(record: Pick<CheckRecord, 'output' | 'own_steps'>): CheckFinding[] {
  const all = record.output?.findings ?? [];
  const joined = (record.own_steps ?? []).reduce((count, step) => count + (step.findings === 'fix' ? step.output?.findings.length ?? 0 : 0), 0);
  return all.slice(0, Math.max(0, all.length - joined));
}

// A line on one step: failed when it did not finish reading the plan. run: what the session of the
// record that the line speaks of took, each part null when it is not known; absent when there was no
// session, or the step has not read the plan.
export interface PlanStepLine {
  text: string;
  failed: boolean;
  run?: { model: string | null; cost_usd: number | null; ms: number | null };
}

// The run of a step's line: none for a cost of 0, which is how a record says that no session ran.
function runOf({ model, cost_usd, started_at, ended_at }: PlanStepRecord): Pick<PlanStepLine, 'run'> {
  if (cost_usd === 0) {
    return {};
  }
  // NaN, which is not at least 0 either, when one of the times cannot be read.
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

// The lines of a plan's steps: one for each step in the record of the plan as it is now (undefined: it has
// none), then one for each step that is on in the settings files (steps) and not in that record.
export function planStepLines(record: Pick<CheckRecord, 'own_steps'> | undefined, steps: ReadonlyArray<Pick<PlanStep, 'id'>> = []): PlanStepLine[] {
  const ran = record?.own_steps ?? [];
  return [
    ...ran.map(lineOf),
    ...steps.filter((step) => !ran.some(({ id }) => id === step.id))
      .map((step) => ({ text: `${stepName(step.id)} has not read this plan. It reads only with the plan check: Check again runs both.`, failed: false })),
  ];
}

// What sf check-task prints of the steps that ran: the line of each, then its findings that are not in
// the check's list (a step's with findings: comments, and every step's when the check failed).
export function printedSteps(record: Pick<CheckRecord, 'own_steps' | 'output'>): string[] {
  const lines = (record.own_steps ?? []).flatMap((step) => [
    lineOf(step).text,
    ...(step.findings === 'fix' && record.output !== null ? [] : step.output?.findings ?? []).map((item) => `  - [${item.severity}] [${item.kind}] ${item.where}: ${item.problem} Expected: ${item.expected}`),
  ]);
  return lines.length === 0 ? [] : ['', ...lines];
}
