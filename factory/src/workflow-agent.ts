// The session and the effort of an agent step of an effective workflow (src/workflow.ts), from
// the step, its executor binding and what the caller knows. Pure; nothing in production calls it
// yet. Both answer undefined for a step whose executor is not an agent.
//
// Session: a step without a session, or with session fresh, starts fresh. A step that resumes
// another resumes the latest session reference the caller recorded for that step under the
// step's own executor binding; when there is none, or it is null, the step starts fresh
// (resume_reference_missing), and when that latest one is no longer available it starts fresh
// too (resume_reference_unavailable), an older usable reference notwithstanding. Two classic
// steps follow the classic engine: the Fix step (fix, action handler fix, resume implement, the
// action's session setting SF_FIX_SESSION) starts fresh when the job froze fix_session fresh at
// Start (config.ts's fixSessionDecision) and resumes otherwise; Fix resuming, and the MR text
// step (mr_text, action handler mr_text, resume implement), take the latest reference of
// implement or fix, the active Implementer session (a fresh Fix round ends the old session and
// its own becomes the active one). No reason or message carries a reference.
//
// Effort: the step's effort when set, else the resolved one. A step with escalate, after at least
// one completed failed attempt of its own (waits and interruptions do not count), runs one rung
// above that base on its handler's ladder, at most the top rung, however many failed. An unset
// effort, one off the ladder and every other handler's effort stay as they are.
import type { CodexEffort, ReviewEffort } from './config.js';
import type { TaskFixSession } from './task-file.js';
import type { EffectiveWorkflow } from './workflow.js';
import type { Step } from './workflow-schema.js';

type Bindings = EffectiveWorkflow['bindings'];
export type ExecutorBinding = NonNullable<Bindings['executors']>[string];
export type ActionBinding = NonNullable<Bindings['actions']>[string];

// A session the caller recorded: the step and the executor binding whose attempt left it, its
// opaque reference (null when the attempt left none) and whether it can still be resumed.
export interface SessionReference {
  sourceStepId: string;
  executorId: string;
  reference: string | null;
  available: boolean;
}

export type FreshReason = 'resume_reference_missing' | 'resume_reference_unavailable';

export type WorkflowSession = { kind: 'resume'; reference: string } | { kind: 'fresh' } | { kind: 'fresh'; reason: FreshReason };

// The effort ladders by agent handler, ascending: Claude's SF_REVIEW_EFFORT values, Codex's
// SF_CODEX_EFFORT values.
const CLAUDE_LADDER: readonly ReviewEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_LADDER: readonly CodexEffort[] = ['low', 'medium', 'high', 'xhigh'];
export const EFFORT_LADDERS: Readonly<Record<string, readonly string[]>> = { claude: CLAUDE_LADDER, codex: CODEX_LADDER };

const resumes = (step: Step, action: ActionBinding, id: string, handler: string): boolean => (
  step.id === id && action.handler === handler && typeof step.session === 'object' && step.session.resume === 'implement'
);

// The classic Fix step whose session the job's frozen fix_session decides.
const isClassicFix = (step: Step, action: ActionBinding): boolean => resumes(step, action, 'fix', 'fix') && action.settings?.session === 'SF_FIX_SESSION';

// The session the step's attempt runs in (the file's header). references: oldest first.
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

// The effort of the step's next attempt (the file's header). resolvedEffort: the effort its
// settings resolved to, if any; completedPriorAttempts: the step's completed failed attempts so
// far, a non-negative integer.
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
