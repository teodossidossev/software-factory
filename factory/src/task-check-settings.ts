// The Task check's settings: the loaded Config's (checkSettings, codexSettings) and the
// workspace's plan check policy, which its effective workflow carries on the task_check planning
// stage (a workspace overlay's planning.task_check, src/workflow.ts), read afresh for every check on
// either engine (resolveTaskCheckPolicy).
// - enabled (default true): whether the automatic checks run for the workspace; a manual check runs
//   whatever it says. taskCheckGate turns the policy into what the automatic checks, the run queue
//   and the plan revision go by: on, off (the workspace turned them off) or invalid (the workflow
//   cannot be read: nothing automatic runs, a manual check is refused, an unchecked plan is failed).
// - executor: omitted, Claude checks and Codex checks beside it only with SF_TASK_CHECK_CODEX=auto and
//   when codexCheckDue says so (the Task's author); claude, codex or both: that choice, whatever the
//   switch and the author, Claude leading both.
// - claude and codex: each provider's model and effort; each omitted field inherits its setting on its
//   own (SF_REVIEW_MODEL, SF_REVIEW_EFFORT, SF_CODEX_MODEL, SF_CODEX_EFFORT); and its skills, the list
//   with the file that set it or the template's (without one: no skill). Whether the listed skills are
//   installed is asked at each run, not here: a wrong name must not turn the automatic checks off.
//   Claude's turns too (max_turns, else SF_TASK_CHECK_MAX_TURNS).
// - rulesMaxBytes: the budget of rule files, planning.rules_max_bytes, else SF_RULES_MAX_BYTES. A Start
//   and sf rules go by the same number, read by rulesBudget.
// - steps: the workspace's steps that read the plan beside the check (planning.steps), those that are on.
// The plan revision runs with the gate's Codex settings (codexSettings) under its own patch
// (revisionPatch, src/plan-revision-settings.ts) and its own skills (revisionSkills), whatever the plan
// check's policy says.
import type { Config, CodexEffort, ReviewEffort } from './config.js';
import { FactoryError } from './errors.js';
import { type PlanStep, planStepsOf } from './plan-steps.js';
import { type SkillList, skillListOf } from './planning-skills.js';
import type { CheckOptions } from './task-check.js';
import type { CodexCheckSettings } from './task-check-codex.js';
import { type BuiltWorkflow, type EffectiveWorkflow, formatDiagnostic, loadWorkflow, WorkflowError } from './workflow.js';
import { PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch, TASK_CHECK_STAGE, type TaskCheckExecutor } from './workflow-schema.js';

export type { TaskCheckExecutor } from './workflow-schema.js';

// The settings of a check before a policy applies (checkSettings, TaskChecks' options).
export type CheckSettings = Omit<CheckOptions, 'signal' | 'onMessage'>;

// The check settings of a loaded Config: the review's executable, sandbox, model and effort, the check's
// turn limit and the directories off limits; with SF_TASK_CHECK_CODEX=auto, the Codex check's from
// the gate's; codexDefaults, the gate's whatever that setting (what a workspace that selects Codex
// runs with); followUp: SF_TASK_CHECK_FOLLOW_UP (TaskChecks uses it for its automatic checks only).
export function checkSettings(config: Config, configDir: string): CheckSettings {
  return {
    claudePath: config.claudePath, sandbox: config.sandbox, model: config.reviewModel, effort: config.reviewEffort, maxTurns: config.taskCheckMaxTurns, rulesMaxBytes: config.rulesMaxBytes,
    stateDir: config.stateDir, configDir, worktreeRoot: config.worktreeRoot, followUp: config.taskCheckFollowUp === true,
    ...(config.taskCheckCodex === 'auto' ? { codex: codexSettings(config) } : {}), codexDefaults: codexSettings(config),
  };
}

// The gate's Codex settings (executable, SF_CODEX_MODEL, SF_CODEX_EFFORT, SF_GATE_TIMEOUT_MS, SF_GATE_MAX_TOKENS):
// the Codex check's with SF_TASK_CHECK_CODEX=auto or a workspace that selects Codex, the plan
// revision's whatever either says.
export function codexSettings(config: Pick<Config, 'gate' | 'codexModel' | 'codexEffort' | 'gateTimeoutMs' | 'gateMaxTokens'>): CodexCheckSettings {
  return { gate: config.gate, model: config.codexModel, effort: config.codexEffort, timeoutMs: config.gateTimeoutMs, maxTokens: config.gateMaxTokens };
}

// A workspace's plan check policy as its effective workflow states it; an omitted field is undefined
// (enabled: true).
// revisionPatch: the plan revision's patch the same workflow declares on its plan_revision stage
// (src/plan-revision-settings.ts reads it); absent when it declares none; revisionSkills: that stage's
// list of skills. Each list is absent where neither a settings file nor the template sets one.
export interface TaskCheckPolicy {
  enabled: boolean;
  executor: TaskCheckExecutor | undefined;
  claude: { model?: string; effort?: ReviewEffort; max_turns?: number; skills?: SkillList };
  codex: { model?: string; effort?: CodexEffort; skills?: SkillList };
  rulesMaxBytes?: number;
  revisionPatch?: PlanRevisionPatch;
  revisionSkills?: SkillList;
  // The steps that read the plan beside the check, those that are on; absent without one.
  steps?: PlanStep[];
}

// The policy of a workflow without a task_check stage, or a stage that states none.
export const DEFAULT_TASK_CHECK_POLICY: TaskCheckPolicy = { enabled: true, executor: undefined, claude: {}, codex: {} };

// The plan revision's patch an effective workflow's plan_revision stage declares, but for its skills
// (revisionSkills); undefined for none.
function revisionPatchOf(workflow: EffectiveWorkflow): PlanRevisionPatch | undefined {
  const stage = workflow.planning?.stages.find((item) => item.id === PLAN_REVISION_STAGE);
  const declared = PLAN_REVISION_POLICY_FIELDS.filter((field) => field !== 'skills' && stage?.[field] !== undefined).map((field) => [field, stage![field]]);
  return declared.length === 0 ? undefined : Object.fromEntries(declared) as PlanRevisionPatch;
}

// The policy the task_check planning stage of a loaded workflow carries, with the planning's budget of
// rule files, its revision's patch, the lists of skills, each with the settings file that set it
// (skillListOf, which knows the template's own by the workflow's template), and the steps beside the check.
export function policyOf(loaded: Pick<BuiltWorkflow, 'workflow' | 'setIn' | 'template'>): TaskCheckPolicy {
  const { workflow } = loaded;
  const stage = workflow.planning?.stages.find((item) => item.id === TASK_CHECK_STAGE);
  const rulesMaxBytes = workflow.planning?.rules_max_bytes;
  const [revisionPatch, revisionSkills, steps] = [revisionPatchOf(workflow), skillListOf(loaded, PLAN_REVISION_STAGE), planStepsOf(loaded)];
  const outsideStage = {
    ...(rulesMaxBytes !== undefined ? { rulesMaxBytes } : {}), ...(revisionPatch !== undefined ? { revisionPatch } : {}), ...(revisionSkills !== undefined ? { revisionSkills } : {}),
    ...(steps.length > 0 ? { steps } : {}),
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

// The workspace's plan check policy, from its effective workflow as loadWorkflow reads it now (its
// overlay in configRoot over the template, no Task's overrides), the plan revision's cap checked
// against the workspace's workspaces.json entry (loadWorkflow's 'registry'). Throws what loadWorkflow
// throws: a WorkflowError with its diagnostics (a missing cap or an unreadable registry included), a
// FactoryError for a name that is not valid.
export async function resolveTaskCheckPolicy(workspace: string, configRoot: string): Promise<TaskCheckPolicy> {
  return policyOf(await loadWorkflow(workspace, configRoot, undefined, undefined, 'registry'));
}

// What a workspace's policy means for its automatic checks, the run queue and the plan revision: on,
// off (enabled: false, with the reason shown) or invalid (the workflow cannot be read: the reason,
// a safe diagnostic).
export type CheckGate =
  | { kind: 'on'; policy: TaskCheckPolicy }
  | { kind: 'off'; policy: TaskCheckPolicy; reason: string }
  | { kind: 'invalid'; reason: string };

// Why a workspace whose policy turned the checks off gets no automatic check (write_task's check_reason).
export const CHECKS_OFF_REASON ='The workspace turned its automatic plan checks off (planning.task_check.enabled: false in its workflow).';

// Why a policy cannot be read, safe to show and store: the workflow's first diagnostic (a file
// label, a position, a field path and a fixed message, never a supplied value), a FactoryError's own
// message, or a fixed line for anything else.
export function policyProblem(workspace: string, error: unknown): string {
  const head = `The plan check settings of ${workspace} cannot be read`;
  if (error instanceof WorkflowError) {
    const first = error.diagnostics[0];
    return first === undefined ? `${head}.` : `${head}: ${formatDiagnostic(first)}${error.diagnostics.length > 1 ? ` (and ${error.diagnostics.length - 1} more)` : ''}`;
  }
  return error instanceof FactoryError ? `${head}: ${error.message}` : `${head}; see sf workflow validate ${workspace}.`;
}

// The budget of rule files of a workspace, read afresh for a Start, a Restart and sf rules: the number
// planning.rules_max_bytes with the file that states it (workflows/<workspace>.yaml or
// workflows/_shared.yaml), else the setting (SF_RULES_MAX_BYTES) without a file. The files are read
// without the plan revision's cap and the installed skills: neither has a say here. Files that cannot be
// read or fail their checks are rules_failed, with a safe diagnostic (policyProblem).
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

// The refusal of a check whose workspace's policy cannot be read.
export const POLICY_INVALID = 'task_check_policy_invalid';

// The gate of a workspace, read afresh. Never throws.
export async function taskCheckGate(workspace: string, read: (workspace: string) => Promise<TaskCheckPolicy>): Promise<CheckGate> {
  let policy: TaskCheckPolicy;
  try {
    policy = await read(workspace);
  } catch (error) {
    return { kind: 'invalid', reason: policyProblem(workspace, error) };
  }
  return policy.enabled ? { kind: 'on', policy } : { kind: 'off', policy, reason: CHECKS_OFF_REASON };
}

// The gate reader of a settings folder (sf serve, sf health, sf check-task).
export const gateReader = (configRoot: string): ((workspace: string) => Promise<CheckGate>) =>
  (workspace) => taskCheckGate(workspace, (name) => resolveTaskCheckPolicy(name, configRoot));

// The settings of a manual check of the workspace now (sf check-task): the Config's with its policy,
// read afresh, applied (withPolicy), whether its automatic checks are on or off. A policy that cannot
// be read refuses the check: task_check_policy_invalid, with a safe diagnostic (policyProblem).
export async function manualCheckSettings(config: Config, configRoot: string, workspace: string): Promise<CheckSettings> {
  let policy: TaskCheckPolicy;
  try {
    policy = await resolveTaskCheckPolicy(workspace, configRoot);
  } catch (error) {
    throw new FactoryError(POLICY_INVALID, policyProblem(workspace, error));
  }
  return withPolicy(checkSettings(config, configRoot), policy);
}

// Who reads the Task in a check of these settings, in words (sf check-task's first line).
export const checkerWords = (settings: Pick<CheckSettings, 'executor'>): string =>
  (settings.executor === 'codex' ? 'a read-only Codex run reads' : settings.executor === 'both' ? 'a read-only Claude session and Codex read' : 'a read-only Claude session reads');

// A check's settings with the policy applied: its executor, Claude's model, effort and turns, Codex's
// model and effort and the budget of rule files, each the policy's when it states one, else the setting's (overlay: the Codex
// fields the policy supplied, cited as the overlay's), and each one's list of skills when the policy
// has one; and its steps, which take Claude's model and effort from here. With the executor omitted, Codex checks
// beside Claude only with settings.codex (SF_TASK_CHECK_CODEX=auto); an explicit codex or both runs
// with codexDefaults (else codex), whatever that switch; claude runs no Codex.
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
