// Apply the effective workflow's plan check policy on each launch.
// Manual checks ignore enabled. Skill names are checked at launch so a missing
// skill does not close the automatic check gate.
import type { Config, CodexEffort, ReviewEffort } from './config.js';
import { FactoryError } from './errors.js';
import { type PlanStep, planStepsOf } from './plan-steps.js';
import { type SkillList, skillListOf } from './planning-skills.js';
import type { CheckOptions } from './task-check.js';
import type { CodexCheckSettings } from './task-check-codex.js';
import { type BuiltWorkflow, type EffectiveWorkflow, formatDiagnostic, loadWorkflow, WorkflowError } from './workflow.js';
import { PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch, TASK_CHECK_STAGE, type TaskCheckExecutor } from './workflow-schema.js';

export type { TaskCheckExecutor } from './workflow-schema.js';

export type CheckSettings = Omit<CheckOptions, 'signal' | 'onMessage'>;

export function checkSettings(config: Config, configDir: string): CheckSettings {
  return {
    claudePath: config.claudePath, sandbox: config.sandbox, model: config.reviewModel, effort: config.reviewEffort, maxTurns: config.taskCheckMaxTurns, rulesMaxBytes: config.rulesMaxBytes,
    stateDir: config.stateDir, configDir, worktreeRoot: config.worktreeRoot, followUp: config.taskCheckFollowUp === true,
    ...(config.taskCheckCodex === 'auto' ? { codex: codexSettings(config) } : {}), codexDefaults: codexSettings(config),
  };
}

export function codexSettings(config: Pick<Config, 'gate' | 'codexModel' | 'codexEffort' | 'gateTimeoutMs' | 'gateMaxTokens'>): CodexCheckSettings {
  return { gate: config.gate, model: config.codexModel, effort: config.codexEffort, timeoutMs: config.gateTimeoutMs, maxTokens: config.gateMaxTokens };
}

export interface TaskCheckPolicy {
  enabled: boolean;
  executor: TaskCheckExecutor | undefined;
  claude: { model?: string; effort?: ReviewEffort; max_turns?: number; skills?: SkillList };
  codex: { model?: string; effort?: CodexEffort; skills?: SkillList };
  rulesMaxBytes?: number;
  revisionPatch?: PlanRevisionPatch;
  revisionSkills?: SkillList;
  // The workspace's reviews.sensitive_paths. An empty list counts as set.
  sensitivePaths?: string[];
  steps?: PlanStep[];
}

export const DEFAULT_TASK_CHECK_POLICY: TaskCheckPolicy = { enabled: true, executor: undefined, claude: {}, codex: {} };

function revisionPatchOf(workflow: EffectiveWorkflow): PlanRevisionPatch | undefined {
  const stage = workflow.planning?.stages.find((item) => item.id === PLAN_REVISION_STAGE);
  const declared = PLAN_REVISION_POLICY_FIELDS.filter((field) => field !== 'skills' && stage?.[field] !== undefined).map((field) => [field, stage![field]]);
  return declared.length === 0 ? undefined : Object.fromEntries(declared) as PlanRevisionPatch;
}

// Keep the source of each skill list so errors can name the settings file.
export function policyOf(loaded: Pick<BuiltWorkflow, 'workflow' | 'setIn' | 'template'>): TaskCheckPolicy {
  const { workflow } = loaded;
  const stage = workflow.planning?.stages.find((item) => item.id === TASK_CHECK_STAGE);
  const rulesMaxBytes = workflow.planning?.rules_max_bytes;
  const sensitivePaths = workflow.reviews?.sensitive_paths;
  const [revisionPatch, revisionSkills, steps] = [revisionPatchOf(workflow), skillListOf(loaded, PLAN_REVISION_STAGE), planStepsOf(loaded)];
  const outsideStage = {
    ...(rulesMaxBytes !== undefined ? { rulesMaxBytes } : {}), ...(revisionPatch !== undefined ? { revisionPatch } : {}), ...(revisionSkills !== undefined ? { revisionSkills } : {}),
    ...(sensitivePaths !== undefined ? { sensitivePaths } : {}), ...(steps.length > 0 ? { steps } : {}),
  };
  if (stage === undefined) {
    return { ...DEFAULT_TASK_CHECK_POLICY, ...outsideStage };
  }
  const provider = <E extends string>(name: 'claude' | 'codex', fields: { model?: string | undefined; effort?: E | undefined } | undefined): { model?: string; effort?: E; skills?: SkillList } => {
    const skills = skillListOf(loaded, TASK_CHECK_STAGE, name);
    return { ...(fields?.model !== undefined ? { model: fields.model } : {}), ...(fields?.effort !== undefined ? { effort: fields.effort } : {}), ...(skills !== undefined ? { skills } : {}) };
  };
  const maxTurns = stage.claude?.max_turns;
  return {
    enabled: stage.enabled ?? true, executor: stage.executor, claude: { ...provider('claude', stage.claude), ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}) }, codex: provider('codex', stage.codex),
    ...outsideStage,
  };
}

// Read without Task overrides. If settings explicitly enable revisions but give
// no cap, require one in workspaces.json.
export async function resolveTaskCheckPolicy(workspace: string, configRoot: string): Promise<TaskCheckPolicy> {
  return policyOf(await loadWorkflow(workspace, configRoot, undefined, undefined, 'registry'));
}

export type CheckGate =
  | { kind: 'on'; policy: TaskCheckPolicy }
  | { kind: 'off'; policy: TaskCheckPolicy; reason: string }
  | { kind: 'invalid'; reason: string };

export const CHECKS_OFF_REASON ='The workspace turned its automatic plan checks off (planning.task_check.enabled: false in its workflow).';

// Safe to show and store. Workflow diagnostics name fields without exposing supplied values.
export function policyProblem(workspace: string, error: unknown): string {
  const head = `The plan check settings of ${workspace} cannot be read`;
  if (error instanceof WorkflowError) {
    const first = error.diagnostics[0];
    return first === undefined ? `${head}.` : `${head}: ${formatDiagnostic(first)}${error.diagnostics.length > 1 ? ` (and ${error.diagnostics.length - 1} more)` : ''}`;
  }
  return error instanceof FactoryError ? `${head}: ${error.message}` : `${head}; see sf workflow validate ${workspace}.`;
}

// Start, Restart and sf rules read the budget without checking the revision cap
// or installed skill names.
export async function rulesBudget(workspace: string, configRoot: string, setting: number): Promise<{ maxBytes: number; file?: string }> {
  let loaded: BuiltWorkflow;
  try {
    loaded = await loadWorkflow(workspace, configRoot);
  } catch (error) {
    throw new FactoryError('rules_failed', policyProblem(workspace, error));
  }
  const file = loaded.setIn(['planning', 'rules_max_bytes']);
  return { maxBytes: loaded.workflow.planning?.rules_max_bytes ?? setting, ...(file !== undefined ? { file } : {}) };
}

export const POLICY_INVALID = 'task_check_policy_invalid';

// Never throws. A failed policy read returns an invalid gate with a safe diagnostic.
export async function taskCheckGate(workspace: string, read: (workspace: string) => Promise<TaskCheckPolicy>): Promise<CheckGate> {
  let policy: TaskCheckPolicy;
  try {
    policy = await read(workspace);
  } catch (error) {
    return { kind: 'invalid', reason: policyProblem(workspace, error) };
  }
  return policy.enabled ? { kind: 'on', policy } : { kind: 'off', policy, reason: CHECKS_OFF_REASON };
}

export const gateReader = (configRoot: string): ((workspace: string) => Promise<CheckGate>) =>
  (workspace) => taskCheckGate(workspace, (name) => resolveTaskCheckPolicy(name, configRoot));

export async function manualCheckSettings(config: Config, configRoot: string, workspace: string): Promise<CheckSettings> {
  let policy: TaskCheckPolicy;
  try {
    policy = await resolveTaskCheckPolicy(workspace, configRoot);
  } catch (error) {
    throw new FactoryError(POLICY_INVALID, policyProblem(workspace, error));
  }
  return withPolicy(checkSettings(config, configRoot), policy);
}

export const checkerWords = (settings: Pick<CheckSettings, 'executor'>): string =>
  (settings.executor === 'codex' ? 'a read-only Codex run reads' : settings.executor === 'both' ? 'a read-only Claude session and Codex read' : 'a read-only Claude session reads');

// Unset provider fields inherit their configured values individually.
// Choosing codex or both uses the gate's Codex settings even when SF_TASK_CHECK_CODEX is off.
export function withPolicy(settings: CheckSettings, policy: TaskCheckPolicy): CheckSettings {
  const overlay = { ...(policy.codex.model !== undefined ? { model: true as const } : {}), ...(policy.codex.effort !== undefined ? { effort: true as const } : {}) };
  const codexOf = (base: CodexCheckSettings | undefined): CodexCheckSettings | undefined => (base === undefined ? undefined : {
    ...base, model: policy.codex.model ?? base.model, effort: policy.codex.effort ?? base.effort, ...(Object.keys(overlay).length > 0 ? { overlay } : {}),
    ...(policy.codex.skills !== undefined ? { skills: policy.codex.skills } : {}),
  });
  const { codex: _auto, executor: _executor, ...rest } = settings;
  const codex = policy.executor === undefined ? codexOf(settings.codex) : policy.executor === 'claude' ? undefined : codexOf(settings.codexDefaults ?? settings.codex);
  return {
    ...rest, model: policy.claude.model ?? settings.model, effort: policy.claude.effort ?? settings.effort,
    maxTurns: policy.claude.max_turns ?? settings.maxTurns, rulesMaxBytes: policy.rulesMaxBytes ?? settings.rulesMaxBytes, ...(policy.claude.skills !== undefined ? { skills: policy.claude.skills } : {}),
    ...(policy.executor !== undefined ? { executor: policy.executor } : {}), ...(codex !== undefined ? { codex } : {}), ...(policy.steps !== undefined ? { steps: policy.steps } : {}),
  };
}
