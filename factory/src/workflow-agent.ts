// Resolve an agent step's session, effort and model from the frozen workflow and launch settings.
// Resume failures report a reason without exposing the session reference.
import type { CodexEffort, Config, ReviewEffort } from './config.js';
import type { TaskFixSession } from './task-file.js';
import type { EffectiveWorkflow } from './workflow.js';
import { OWN_STEP_HANDLER, type Step } from './workflow-schema.js';

type Bindings = EffectiveWorkflow['bindings'];
export type ExecutorBinding = NonNullable<Bindings['executors']>[string];
export type ActionBinding = NonNullable<Bindings['actions']>[string];

// A null reference means the attempt left no session to resume.
export interface SessionReference {
  sourceStepId: string;
  executorId: string;
  reference: string | null;
  available: boolean;
}

export type FreshReason = 'resume_reference_missing' | 'resume_reference_unavailable';

export type WorkflowSession = { kind: 'resume'; reference: string } | { kind: 'fresh' } | { kind: 'fresh'; reason: FreshReason };

const CLAUDE_LADDER: readonly ReviewEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_LADDER: readonly CodexEffort[] = ['low', 'medium', 'high', 'xhigh'];
export const EFFORT_LADDERS: Readonly<Record<string, readonly string[]>> = { claude: CLAUDE_LADDER, codex: CODEX_LADDER };

// A model override applies only when the launch uses the agent handler listed here. takesModel adds
// the other reader of a step with skills.
export const MODEL_LAUNCHES = {
  implement: 'claude', fix: 'claude', mr_text: 'claude', claude_review: 'claude', codex_gate: 'codex', simplify: 'claude', last_review: 'claude', skill: 'claude',
} as const;
export type ModelLaunch = keyof typeof MODEL_LAUNCHES;

const MODEL_SETTINGS = { SF_MODEL: 'model', SF_REVIEW_MODEL: 'reviewModel', SF_CODEX_MODEL: 'codexModel' } as const;
export type ModelSettings = Pick<Config, (typeof MODEL_SETTINGS)[keyof typeof MODEL_SETTINGS]>;

export const isCodex = (executor: ExecutorBinding | undefined): boolean => executor?.kind === 'agent' && executor.handler === 'codex';

// Claude or Codex can read a step with skills.
export const takesModel = (executor: ExecutorBinding | undefined, action: ActionBinding | undefined): boolean => (
  executor?.kind === 'agent' && action !== undefined && Object.hasOwn(MODEL_LAUNCHES, action.handler)
    && (MODEL_LAUNCHES[action.handler as ModelLaunch] === executor.handler || (action.handler === OWN_STEP_HANDLER && isCodex(executor)))
);

// Who reads in a step with skills, in a job or beside the plan check. The name codex needs no binding
// there; a binding of that name decides like any other.
export function planningExecutor({ executors = {} }: Bindings, { executor }: Pick<Step, 'executor'>): ExecutorBinding | undefined {
  return Object.hasOwn(executors, executor) ? executors[executor] : executor === 'codex' ? { kind: 'agent', handler: 'codex' } : undefined;
}

const actionOf = ({ actions = {} }: Bindings, { action }: Pick<Step, 'action'>): ActionBinding | undefined => (Object.hasOwn(actions, action) ? actions[action] : undefined);

// Who runs a step of a job. Only a step with skills can have its reader without a binding.
export function stepExecutor(bindings: Bindings, step: Pick<Step, 'executor' | 'action'>): ExecutorBinding | undefined {
  const { executors = {} } = bindings;
  return actionOf(bindings, step)?.handler === OWN_STEP_HANDLER ? planningExecutor(bindings, step) : Object.hasOwn(executors, step.executor) ? executors[step.executor] : undefined;
}

// Whether Codex reads this step with skills, whichever executor its action is bound to.
export const codexReads = (bindings: Bindings, step: Pick<Step, 'executor' | 'action'>): boolean =>
  actionOf(bindings, step)?.handler === OWN_STEP_HANDLER && isCodex(planningExecutor(bindings, step));

// Undefined leaves model selection to the provider.
export function resolveWorkflowModel(step: Pick<Step, 'model'>, action: ActionBinding | undefined, settings: ModelSettings): string | undefined {
  if (step.model !== undefined && step.model !== null) {
    return step.model;
  }
  const bound = action?.settings !== undefined && Object.hasOwn(action.settings, 'model') ? action.settings.model! : '';
  return Object.hasOwn(MODEL_SETTINGS, bound) ? settings[MODEL_SETTINGS[bound as keyof typeof MODEL_SETTINGS]] : undefined;
}

const resumes = (step: Step, action: ActionBinding, id: string, handler: string): boolean => (
  step.id === id && action.handler === handler && typeof step.session === 'object' && step.session.resume === 'implement'
);

// This Fix step uses the job's frozen fix_session setting.
const isClassicFix = (step: Step, action: ActionBinding): boolean => resumes(step, action, 'fix', 'fix') && action.settings?.session === 'SF_FIX_SESSION';

// Pass references oldest first. If the latest match is missing or unavailable, start fresh
// even if an older match is usable. Fix with SF_FIX_SESSION and MR text share the latest
// Implement or Fix reference when configured to resume Implement.
export function resolveWorkflowSession(
  step: Step,
  executor: ExecutorBinding,
  action: ActionBinding,
  fix_session: TaskFixSession | undefined,
  references: readonly SessionReference[],
): WorkflowSession | undefined {
  if (executor.kind !== 'agent') {
    return undefined;
  }
  const session = step.session;
  if (session === undefined || session === 'fresh') {
    return { kind: 'fresh' };
  }
  const classicFix = isClassicFix(step, action);
  if (classicFix && fix_session === 'fresh') {
    return { kind: 'fresh' };
  }
  const sources = new Set(classicFix || resumes(step, action, 'mr_text', 'mr_text') ? ['implement', 'fix'] : [session.resume]);
  const latest = references.findLast((entry) => entry.executorId === step.executor && sources.has(entry.sourceStepId));
  if (latest === undefined || latest.reference === null) {
    return { kind: 'fresh', reason: 'resume_reference_missing' };
  }
  if (!latest.available) {
    return { kind: 'fresh', reason: 'resume_reference_unavailable' };
  }
  return { kind: 'resume', reference: latest.reference };
}

// Count completed attempts of this step only if its latest result is fail or findings.
// Escalation raises the base effort by at most one rung, regardless of the count.
export function resolveWorkflowEffort(step: Step, executor: ExecutorBinding, resolvedEffort: string | undefined, completedPriorAttempts: number): string | undefined {
  if (executor.kind !== 'agent') {
    return undefined;
  }
  if (!Number.isSafeInteger(completedPriorAttempts) || completedPriorAttempts < 0) {
    throw new Error('The completed prior attempts must be a non-negative integer.');
  }
  const base = step.effort ?? resolvedEffort;
  const ladder = Object.hasOwn(EFFORT_LADDERS, executor.handler) ? EFFORT_LADDERS[executor.handler]! : undefined;
  const rung = base === undefined || ladder === undefined ? -1 : ladder.indexOf(base);
  if (step.escalate !== true || completedPriorAttempts === 0 || rung < 0) {
    return base;
  }
  return ladder![Math.min(rung + 1, ladder!.length - 1)];
}
