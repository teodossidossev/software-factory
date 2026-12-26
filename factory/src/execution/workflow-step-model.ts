// Resolve launches and review settings from the frozen run identified by job.json.
// Reread job.json to avoid using a stale caller copy after a restart.
// An unreadable run is logged and falls back to factory settings.
import type { ReviewEffort } from '../config.js';
import { type ActionBinding, type ExecutorBinding, type ModelLaunch, resolveWorkflowEffort, resolveWorkflowModel, takesModel } from '../workflow-agent.js';
import type { ReviewRules } from '../gate-level.js';
import { type Job, oldRun } from '../jobs.js';
import { type MrForm, mrFormOf } from '../mr-form.js';
import type { JobLimit, ReviewLimits } from '../round.js';
import type { ToolStallOptions } from '../tool-stall.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { activeAttempts, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { SKIPPED } from '../workflow-conditions.js';
import { place } from '../workflow-graph.js';
import { declaredLimit, factoryLimit, type Group, isGroup, type LimitName, type LimitValue, type Step } from '../workflow-schema.js';
import { readVerifiedSnapshot, stateError } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { JobStorePort, SettingsPort } from './ports.js';
import { failedAttempts } from './workflow-agent-session.js';

export interface StepModelPorts {
  store: Pick<JobStorePort, 'jobs'>;
  settings: Pick<SettingsPort, 'config'>;
}

// An undefined model uses the provider's default.
export interface StepModel {
  model: string | undefined;
  literal: boolean;
}

// Omit effort when the selected step gives none. Only Claude launches use maxTurns.
export interface LaunchSelection extends StepModel { effort?: ReviewEffort; maxTurns: number }

// toolStall is how many milliseconds a command can wait without a process. Absent disables it.
export interface TurnSelection extends StepModel { effort?: ReviewEffort; maxTurns: number; frozenCap: boolean; turnLimitContinues: number; toolStall?: Pick<ToolStallOptions, 'afterMs'> }

const TURN_HANDLERS: readonly string[] = ['implement', 'fix', 'mr_text'] satisfies ModelLaunch[];

export interface FrozenStep { step: Step; action: ActionBinding | undefined; handler: string | undefined; parent: Group | undefined }

// resolved names the limits frozen at claim. A run may have no checkpoint yet.
export interface FrozenRun { workflow: EffectiveWorkflow; steps: FrozenStep[]; resolved: readonly LimitName[]; checkpoint: WorkflowCheckpointV1 | undefined }

function settingOf(ports: StepModelPorts, handler: ModelLaunch): StepModel {
  const { config } = ports.settings;
  return { model: handler === 'codex_gate' ? config.codexModel : TURN_HANDLERS.includes(handler) ? config.model : config.reviewModel, literal: false };
}

// Undefined for an old or replaced run or when its snapshot or checkpoint cannot be read.
// unreadable replaces the default log line.
export async function frozenRun(ports: StepModelPorts, given: Job, unreadable?: (error: unknown) => void): Promise<FrozenRun | undefined> {
  const { workspace, ticket } = given;
  try {
    const job = await ports.store.jobs.read(workspace, ticket);
    if (job === undefined || job.created_at !== given.created_at || oldRun(job)) {
      return undefined;
    }
    const dir = ports.store.jobs.dir(workspace, ticket);
    const snapshot = await readVerifiedSnapshot(dir, 'workflow');
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    if (snapshot === undefined) {
      return undefined;
    }
    // The store verifies against a separate snapshot read. Compare digests before using both.
    if (checkpoint !== undefined && checkpoint.snapshot_digest !== snapshot.digest) {
      throw stateError('checkpoint', 'mismatch');
    }
    const { workflow } = snapshot.payload;
    const actions = workflow.bindings.actions ?? {};
    const steps = place(workflow.flow).flatMap(({ node, ancestors }): FrozenStep[] => {
      if (isGroup(node)) {
        return [];
      }
      const action = Object.hasOwn(actions, node.action) ? actions[node.action] : undefined;
      return [{ step: node, action, handler: action?.handler, parent: ancestors.at(-2) as Group | undefined }];
    });
    return { workflow, steps, resolved: snapshot.payload.resolved_limits ?? [], checkpoint };
  } catch (error) {
    if (unreadable !== undefined) {
      unreadable(error);
    } else {
      console.error(`${workspace}/${ticket}: the workflow run cannot be read; the launch uses the factory's model and turn limit settings:`, error);
    }
    return undefined;
  }
}

function executorOf(run: FrozenRun, { executor }: Step): ExecutorBinding | undefined {
  const { executors = {} } = run.workflow.bindings;
  return Object.hasOwn(executors, executor) ? executors[executor] : undefined;
}

// A launch cannot tell parallel siblings of the same handler apart. Null and absent are equal.
const differs = (run: FrozenRun, { step, handler, parent }: FrozenStep, field: 'model' | 'effort'): boolean => (
  parent?.kind === 'parallel' && run.steps.some((other) => other.parent === parent && other.handler === handler && (other.step[field] ?? null) !== (step[field] ?? null))
);

// Use the factory model if the launch rejects a literal or parallel siblings disagree on the model.
// The workflow loader rejects these configurations for new claims.
const modelTaken = (run: FrozenRun, at: FrozenStep): boolean => (
  (typeof at.step.model !== 'string' || takesModel(executorOf(run, at.step), at.action)) && !differs(run, at, 'model')
);

function modelOf(ports: StepModelPorts, run: FrozenRun | undefined, at: FrozenStep | undefined, launch: ModelLaunch): StepModel {
  return run === undefined || at === undefined || !modelTaken(run, at) ? settingOf(ports, launch)
    : { model: resolveWorkflowModel(at.step, at.action, ports.settings.config), literal: typeof at.step.model === 'string' };
}

// Effort comes only from the frozen step. Escalation uses the count of failed attempts.
function effortOf(run: FrozenRun | undefined, at: FrozenStep | undefined): ReviewEffort | undefined {
  if (run === undefined || at === undefined || !modelTaken(run, at) || differs(run, at, 'effort')) {
    return undefined;
  }
  const executor = executorOf(run, at.step);
  if (executor === undefined) {
    return undefined;
  }
  const failed = run.checkpoint === undefined ? 0 : failedAttempts(run.checkpoint, at.step.id);
  // The workflow loader checks effort against the executor's allowed values.
  return resolveWorkflowEffort(at.step, executor, undefined, failed) as ReviewEffort | undefined;
}

export interface FrozenLimits { workflow: Pick<EffectiveWorkflow, 'limits'>; resolved_limits?: readonly LimitName[] | undefined }

// Undefined unless the claim froze this limit. A template value alone does not freeze it.
export function frozenLimit<N extends LimitName>({ workflow, resolved_limits: resolved = [] }: FrozenLimits, name: N): LimitValue<N> | undefined {
  return resolved.includes(name) ? declaredLimit(name, workflow.limits) : undefined;
}

function limitOf<N extends LimitName>(ports: StepModelPorts, run: FrozenRun | undefined, name: N): JobLimit<N> {
  const frozen = run === undefined ? undefined : frozenLimit({ workflow: run.workflow, resolved_limits: run.resolved }, name);
  return { value: frozen ?? factoryLimit(name, ports.settings.config), frozen: frozen !== undefined };
}

// Read the run once so all review limits come from the same snapshot.
export async function reviewLimits(ports: StepModelPorts, job: Job): Promise<ReviewLimits> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the review's limits are the factory's settings:`, error));
  return {
    stalled_review_rounds: limitOf(ports, run, 'stalled_review_rounds'), stalled_gate_rounds: limitOf(ports, run, 'stalled_gate_rounds'), gate_token_budget: limitOf(ports, run, 'gate_token_budget'),
  };
}

export async function quickFixLimits(ports: StepModelPorts, job: Job): Promise<{ maxLines: number; maxFiles: number }> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the quick fix's limits are the factory's settings:`, error));
  return { maxLines: limitOf(ports, run, 'quick_fix_max_lines').value, maxFiles: limitOf(ports, run, 'quick_fix_max_files').value };
}

// An explicit empty path list overrides the factory setting.
export async function reviewRules(ports: StepModelPorts, job: Job): Promise<ReviewRules> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the review's rules are the factory's settings:`, error));
  const { config } = ports.settings;
  const reviews = run?.workflow.reviews ?? {};
  const stated = (['gate_level', 'gate_full_paths'] as const).filter((field) => reviews[field] !== undefined);
  return {
    setting: reviews.gate_level ?? config.gateLevel, fullPaths: reviews.gate_full_paths ?? config.gateFullPaths, sensitivePaths: reviews.sensitive_paths ?? config.sensitivePaths,
    ...(stated.length > 0 ? { stated } : {}),
  };
}

export const stepOf = (run: FrozenRun, stepId: string): FrozenStep | undefined => run.steps.find((each) => each.step.id === stepId);

// Prefer an active matching attempt, including a parallel child, over the cursor alone.
function standing(run: FrozenRun, handlers: readonly string[]): FrozenStep | undefined {
  const { checkpoint } = run;
  if (checkpoint === undefined) {
    return undefined;
  }
  const running = [...activeAttempts(checkpoint)].map((id) => checkpoint.attempts[id]).filter((record) => record?.disposition === 'active').map((record) => record!.stepId);
  return [...running, checkpoint.position.stepId].map((id) => stepOf(run, id)).find((each) => each?.handler !== undefined && handlers.includes(each.handler));
}

// Simplify can launch while the cursor is still on Clean.
function afterClean(run: FrozenRun): FrozenStep | undefined {
  const clean = run.steps.findIndex((each) => each.step.id === run.checkpoint?.position.stepId && each.handler === 'clean');
  return clean < 0 ? undefined : run.steps.slice(clean + 1).find((each) => each.handler === 'simplify' && each.step.enabled !== false);
}

// A parallel child settled as skipped never ran.
function lastRan(run: FrozenRun, handlers: readonly string[]): FrozenStep | undefined {
  const { attempts = {}, joins = {} } = run.checkpoint ?? {};
  const skipped = new Set(Object.values(joins).flatMap((join) => join.completions.flatMap((done) => [done.result, ...done.descendantResults]))
    .filter((result) => result.status === SKIPPED).map((result) => result.attempt));
  const last = Object.entries(attempts).filter(([id, record]) => !skipped.has(id) && handlers.includes(stepOf(run, record.stepId)?.handler ?? ''))
    .sort(([, a], [, b]) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
  return last === undefined ? undefined : stepOf(run, last[1].stepId);
}

// Once the cursor passes MR text, prefer the last MR text attempt over the first enabled step.
export async function mrForm(ports: StepModelPorts, job: Job): Promise<MrForm> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the merge request uses the factory's form:`, error));
  const at = run === undefined ? undefined : standing(run, ['mr_text']) ?? lastRan(run, ['mr_text']) ?? run.steps.find((each) => each.handler === 'mr_text' && each.step.enabled !== false);
  return mrFormOf(at?.step ?? {});
}

// Undefined means a step leaves enabled unset. An empty list leaves the choice to settings.
async function enabledWords(ports: StepModelPorts, job: Job): Promise<(handler: string) => Array<boolean | undefined>> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the step runs as the settings say:`, error));
  return (handler) => (run?.steps ?? []).filter((each) => each.handler === handler).map(({ step }) => step.enabled);
}

const allOff = (words: ReadonlyArray<boolean | undefined>): boolean => words.length > 0 && words.every((word) => word === false);

// Keep the gate eligible when it is the only reviewer. An unset enabled flag counts as Claude on.
export async function stepOff(ports: StepModelPorts, job: Job, handler: 'codex_gate' | 'handover'): Promise<boolean> {
  const words = await enabledWords(ports, job);
  return allOff(words(handler)) && (handler !== 'codex_gate' || words('claude_review').some((word) => word !== false));
}

export async function simplifyOn(ports: StepModelPorts, job: Job): Promise<boolean> {
  const own = (await enabledWords(ports, job))('simplify');
  return own.includes(true) || (ports.settings.config.simplify && !allOff(own));
}

export async function launchModel(ports: StepModelPorts, job: Job, handler: ModelLaunch): Promise<LaunchSelection> {
  const run = await frozenRun(ports, job);
  const at = run === undefined ? undefined : standing(run, [handler]) ?? (handler === 'simplify' ? afterClean(run) : undefined);
  const effort = effortOf(run, at);
  return { ...modelOf(ports, run, at, handler), ...(effort !== undefined ? { effort } : {}), maxTurns: limitOf(ports, run, 'review_max_turns').value };
}

// If no Implementer step is current, use the last one's model and effort when available.
export async function turnModel(ports: StepModelPorts, job: Job): Promise<TurnSelection> {
  const run = await frozenRun(ports, job);
  const at = run === undefined ? undefined : standing(run, TURN_HANDLERS) ?? lastRan(run, TURN_HANDLERS) ?? run.steps.find((each) => each.handler === 'implement');
  const cap = limitOf(ports, run, 'implementer_max_turns');
  const effort = effortOf(run, at);
  const stallMinutes = limitOf(ports, run, 'tool_stall_minutes').value;
  return {
    ...modelOf(ports, run, at, 'implement'), ...(effort !== undefined ? { effort } : {}), maxTurns: cap.value, frozenCap: cap.frozen, turnLimitContinues: limitOf(ports, run, 'implementer_turn_limit_continues').value,
    ...(stallMinutes > 0 ? { toolStall: { afterMs: stallMinutes * 60_000 } } : {}),
  };
}
