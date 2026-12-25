// The planning part of the Workflow page's answer (src/dashboard-workflow.ts projectWorkflowView,
// which has its types): the template's planning stages with, for the workspace, the plan check's
// policy, the plan revision's, the plan approval's mode and the plan source, each value with where it
// comes from, and each agent's skills (stageSkillsOf); and the values the settings files declare, as the page's YAML shows them. A value a
// settings file states names that file: the shared settings file (shared) when LoadedWorkflow.setIn
// says it set the stage's field, else the workspace's own (overlay).
import {
  modelOrNull, plainOrNull, type WorkflowCheckSettings, type WorkflowViewCheckPolicy, type WorkflowViewFile, type WorkflowViewPlanning, type WorkflowViewPlanningStage, type WorkflowViewPolicyValue,
  type WorkflowViewRevisionPolicy,
} from './dashboard-workflow.js';
import { sourcedRevisionPolicy } from './plan-revision-settings.js';
import type { WorkspaceEntry } from './registry.js';
import type { RoleSkills } from './skill-roles.js';
import type { Path } from './workflow-graph.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, DEFAULT_APPROVAL_MODE, DEFAULT_PLANNING_SOURCE, type EffectivePlanningStage, PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch,
  PLANNER_SESSION_POLICY_FIELDS, PLANNER_SESSION_STAGE, type Planning, REQUEST_POLICY_FIELDS, REQUEST_STAGE, TASK_CHECK_POLICY_FIELDS, TASK_CHECK_STAGE,
} from './workflow-schema.js';

type Definition = Record<string, unknown>;
// The settings file that set a field a stage states, by the field's path in the stage.
type StatedIn = (...field: string[]) => WorkflowViewFile;

// The plan check's policy of the task_check stage for the workspace: each field a settings file states
// (from that file; a model through modelOrNull, an effort through plainOrNull), else inherited from its
// setting when the environment sets it, or its default. budget: the budget of rule files that the
// planning states, with its file; undefined when it states none.
function policyOf(stage: EffectivePlanningStage, settings: WorkflowCheckSettings, statedIn: StatedIn, budget: { bytes: number; from: WorkflowViewFile } | undefined): WorkflowViewCheckPolicy {
  const stated = (value: string, ...field: string[]): WorkflowViewPolicyValue => ({ value, from: statedIn(...field), setting: null });
  const inherited = (setting: string, value: string | null | undefined, set: boolean): WorkflowViewPolicyValue => ({ value: value ?? null, from: set ? 'setting' : 'default', setting });
  const switchOf = (setting: string, value: { value: string; set: boolean }): WorkflowViewPolicyValue => inherited(setting, value.value, value.set);
  const model = (provider: 'claude' | 'codex', setting: string, value: string | undefined): WorkflowViewPolicyValue => {
    const own = stage[provider]?.model;
    return own !== undefined ? stated(modelOrNull(own)!, provider, 'model') : inherited(setting, modelOrNull(value), value !== undefined);
  };
  const effort = (provider: 'claude' | 'codex', setting: string, value: string | undefined, set: boolean): WorkflowViewPolicyValue => {
    const own = stage[provider]?.effort;
    return own !== undefined ? stated(plainOrNull(own)!, provider, 'effort') : inherited(setting, plainOrNull(value), set);
  };
  const turns = stage.claude?.max_turns;
  return {
    enabled: stage.enabled !== undefined ? stated(stage.enabled ? 'on' : 'off', 'enabled') : { value: 'on', from: 'default', setting: null },
    automatic: switchOf('SF_TASK_CHECK_AUTO', { value: settings.automatic.value ? 'on' : 'off', set: settings.automatic.set }),
    executor: stage.executor !== undefined ? stated(stage.executor, 'executor') : { value: 'default', from: 'default', setting: null },
    codex_beside: stage.executor !== undefined ? null : switchOf('SF_TASK_CHECK_CODEX', settings.codexBeside),
    claude: {
      model: model('claude', 'SF_REVIEW_MODEL', settings.reviewModel),
      effort: effort('claude', 'SF_REVIEW_EFFORT', settings.reviewEffort.value, settings.reviewEffort.set),
      max_turns: turns !== undefined ? stated(String(turns), 'claude', 'max_turns') : inherited('SF_TASK_CHECK_MAX_TURNS', String(settings.maxTurns.value), settings.maxTurns.set),
    },
    codex: {
      model: model('codex', 'SF_CODEX_MODEL', settings.codexModel),
      effort: effort('codex', 'SF_CODEX_EFFORT', settings.codexEffort, settings.codexEffort !== undefined),
    },
    rules_max_bytes: budget !== undefined ? { value: String(budget.bytes), from: budget.from, setting: null } : inherited('SF_RULES_MAX_BYTES', String(settings.rulesMaxBytes.value), settings.rulesMaxBytes.set),
  };
}

// The policy fields the task_check stage declares (the settings files merged them), as the Definition
// pane shows them under planning.task_check: a model through modelOrNull, an effort through
// plainOrNull; undefined when it declares none.
export function declaredPolicy(planning: Planning | undefined): Definition | undefined {
  const stage = planning?.stages.find((item) => item.id === TASK_CHECK_STAGE);
  if (stage === undefined) {
    return undefined;
  }
  const provider = (fields: EffectivePlanningStage['claude']): Definition | undefined => (fields === undefined ? undefined : {
    ...(fields.model !== undefined ? { model: modelOrNull(fields.model) } : {}), ...(fields.effort !== undefined ? { effort: plainOrNull(fields.effort) } : {}),
    ...(fields.max_turns !== undefined ? { max_turns: fields.max_turns } : {}), ...(fields.skills !== undefined ? { skills: [...fields.skills] } : {}),
  });
  const fields: Array<[string, unknown]> = [['enabled', stage.enabled], ['executor', stage.executor], ['claude', provider(stage.claude)], ['codex', provider(stage.codex)]];
  const declared = fields.filter(([, value]) => value !== undefined);
  return declared.length === 0 ? undefined : Object.fromEntries(declared);
}

// The plan check's policy fields a workspace overlay may set (planning.task_check), each provider's
// model, effort and skills and Claude's turns apart, and the budget of rule files, which stands on the
// planning itself.
const TASK_CHECK_PATHS: readonly string[] = [
  ...TASK_CHECK_POLICY_FIELDS.flatMap((field) => (field === 'claude' ? ['claude.model', 'claude.effort', 'claude.max_turns', 'claude.skills'] : field === 'codex' ? ['codex.model', 'codex.effort', 'codex.skills'] : [field]))
    .map((field) => `planning.${TASK_CHECK_STAGE}.${field}`),
  'planning.rules_max_bytes',
];
const PLAN_REVISION_PATHS = PLAN_REVISION_POLICY_FIELDS.map((field) => `planning.${PLAN_REVISION_STAGE}.${field}`);
const APPROVAL_PATHS = APPROVAL_POLICY_FIELDS.map((field) => `planning.${APPROVAL_STAGE}.${field}`);
const REQUEST_PATHS = REQUEST_POLICY_FIELDS.map((field) => `planning.${REQUEST_STAGE}.${field}`);
const PLANNER_SESSION_PATHS = PLANNER_SESSION_POLICY_FIELDS.map((field) => `planning.${PLANNER_SESSION_STAGE}.${field}`);
const OVERLAY_PATHS: Readonly<Record<string, readonly string[]>> = {
  [TASK_CHECK_STAGE]: TASK_CHECK_PATHS, [PLAN_REVISION_STAGE]: PLAN_REVISION_PATHS, [APPROVAL_STAGE]: APPROVAL_PATHS, [REQUEST_STAGE]: REQUEST_PATHS, [PLANNER_SESSION_STAGE]: PLANNER_SESSION_PATHS,
};

// The planner stage's setting that the answer leaves out: the stage's skills say what it holds.
const PLANNER_SKILLS_SETTING = 'planner skills (skill-roles.json)';

type StageSkills = WorkflowViewPlanningStage['skills'];
type SkillsRow = StageSkills[number];

// The skills of a stage's agents: a settings file's list, else the role's (task_check, planner), and
// the plan revision's nothing without a list. The planner's are the planning copy's; ChatGPT has an entry
// of its own only where its names or their order differ from those: it has the shared settings file's
// list (sharedSkills), else the role's, since it reads no workspace's file. fileOf: the settings file
// that set a field of the stage.
function stageSkillsOf(stage: EffectivePlanningStage, roles: RoleSkills, sharedSkills: readonly string[] | undefined, fileOf: (...field: string[]) => WorkflowViewFile | null): StageSkills {
  const row = (agent: SkillsRow['agent'], list: readonly string[] | undefined, role: readonly string[] | undefined, file: WorkflowViewFile | null): SkillsRow => (
    list !== undefined ? { agent, skills: [...list], skills_from: 'step', skills_in: file } : { agent, skills: [...(role ?? [])], skills_from: role === undefined ? null : 'role', skills_in: null });
  if (stage.id === TASK_CHECK_STAGE) {
    return (['claude', 'codex'] as const).map((agent) => row(agent, stage[agent]?.skills, roles.task_check, fileOf(agent, 'skills')));
  }
  if (stage.id === PLAN_REVISION_STAGE) {
    return [row('codex', stage.skills, undefined, fileOf('skills'))];
  }
  if (stage.id !== PLANNER_SESSION_STAGE) {
    return [];
  }
  const [copy, chatgpt] = [row('claude', stage.skills, roles.planner, fileOf('skills')), row('chatgpt', sharedSkills, roles.planner, 'shared')];
  return JSON.stringify(copy.skills) === JSON.stringify(chatgpt.skills) ? [copy] : [copy, chatgpt];
}

// The planner's skills the planner_session stage declares, as the Definition pane shows them under
// planning.planner_session; undefined when it declares none.
export function declaredPlanner(planning: Planning | undefined): Definition | undefined {
  const skills = planning?.stages.find((item) => item.id === PLANNER_SESSION_STAGE)?.skills;
  return skills === undefined ? undefined : { skills: [...skills] };
}

// The plan revision's patch the plan_revision stage declares (the settings files merged it), as the
// Definition pane shows it under planning.plan_revision: a model through modelOrNull, an effort
// through plainOrNull; undefined when it declares none.
export function declaredRevision(planning: Planning | undefined): Definition | undefined {
  const stage = planning?.stages.find((item) => item.id === PLAN_REVISION_STAGE);
  const fields: Array<[string, unknown]> = [['enabled', stage?.enabled], ['executor', stage?.executor], ['model', modelOrNull(stage?.model)], ['effort', plainOrNull(stage?.effort)], ['rounds', stage?.rounds],
    ['skills', stage?.skills === undefined ? undefined : [...stage.skills]]];
  const declared = fields.filter(([, value]) => value !== undefined);
  return declared.length === 0 ? undefined : Object.fromEntries(declared);
}

// The plan revision's policy of the plan_revision stage for the workspace (sourcedRevisionPolicy:
// the settings files' patch over the entry's plan_revision, model and effort over sf serve's settings;
// without them, the default), a model through modelOrNull and an effort through plainOrNull. Without an
// entry (the shared settings file alone) what an entry decides is each workspace's own: null, from
// workspaces.json.
function revisionPolicyOf(stage: EffectivePlanningStage, entry: WorkspaceEntry | undefined, settings: WorkflowCheckSettings, statedIn: StatedIn): WorkflowViewRevisionPolicy {
  const registered = entry?.plan_revision;
  const eachOwn = { value: null, source: 'workspaces.json' } as const;
  const stated = PLAN_REVISION_POLICY_FIELDS.filter((field) => stage[field] !== undefined);
  const patch = Object.fromEntries(stated.map((field) => [field, stage[field]])) as PlanRevisionPatch;
  const policy = sourcedRevisionPolicy(patch, registered === undefined ? undefined : { rounds: registered.rounds, ...(registered.force_majors !== undefined ? { forceMajors: registered.force_majors } : {}) }, {
    model: settings.codexModel, effort: settings.codexEffort,
  }, stated.filter((field) => statedIn(field) === 'shared'));
  return {
    ...policy, model: { ...policy.model, value: modelOrNull(policy.model.value) ?? null }, effort: { ...policy.effort, value: plainOrNull(policy.effort.value) ?? null },
    ...(entry !== undefined ? {} : { ...(stage.enabled === undefined ? { enabled: eachOwn } : {}), ...(stage.rounds === undefined ? { rounds: eachOwn } : {}), force_majors: eachOwn }),
  };
}

// The template's planning copied field by field, each loop's cap resolved for the workspace:
// plan_revision.rounds is the only cap known, the plan revision's rounds (a settings file's, else the
// registry entry's), kept when the revision is off, its loop enabled as the revision is; any other
// cap, or no value, gives null and a loop that is off. The task_check stage carries the plan check's
// policy for the workspace (policyOf), the plan_revision stage the revision's (revisionPolicyOf), the
// approval stage the plan approval's mode and the request stage the plan source (each a settings
// file's, else the default), each with its overlay paths, and each stage its agents' skills (stageSkillsOf,
// from roles and the shared settings file's list for the planner). fileOf: the settings file that set
// the value at a path of the effective workflow. Without an entry (the shared settings file alone) the
// revision's loop is off only where that file turns the revision off, and its rounds are null (each
// workspace's own) where that file sets none. ChatGPT's list is then the planner's of the planning given,
// so that of an unsaved draft too. The planning is described only: nothing here runs it.
export function planningOf(
  planning: Planning, entry: WorkspaceEntry | undefined, settings: WorkflowCheckSettings, fileOf: (path: Path) => WorkflowViewFile | null, roles: RoleSkills, sharedSkills?: readonly string[],
): WorkflowViewPlanning {
  const statingFile = (...path: Path): WorkflowViewFile => (fileOf(['planning', ...path]) === 'shared' ? 'shared' : 'overlay');
  const statedAt = (index: number): StatedIn => (...field) => statingFile('stages', index, ...field);
  const bytes = planning.rules_max_bytes;
  const budget = bytes === undefined ? undefined : { bytes, from: statingFile('rules_max_bytes') };
  const revisionAt = planning.stages.findIndex((stage) => stage.id === PLAN_REVISION_STAGE);
  const revision = revisionAt < 0 ? undefined : revisionPolicyOf(planning.stages[revisionAt]!, entry, settings, statedAt(revisionAt));
  const loopOf = (loop: NonNullable<EffectivePlanningStage['loop']>): NonNullable<WorkflowViewPlanningStage['loop']> => {
    const rounds = loop.cap === 'plan_revision.rounds' ? revision?.rounds.value ?? entry?.plan_revision?.rounds ?? null : null;
    const enabled = loop.cap !== 'plan_revision.rounds' || revision === undefined ? rounds !== null : entry === undefined ? revision.enabled.value !== false : revision.enabled.value === true && rounds !== null;
    return { to: loop.to, cap: loop.cap, rounds, enabled };
  };
  // A stage's one policy value: the settings files', else the default.
  const choice = (index: number, field: 'mode' | 'planning_source', otherwise: string): WorkflowViewPolicyValue => {
    const value = planning.stages[index]![field];
    return { value: value ?? otherwise, from: value !== undefined ? statedAt(index)(field) : 'default', setting: null };
  };
  return {
    note: planning.note,
    stages: planning.stages.map((stage, index) => ({
      id: stage.id, label: stage.label, executors: stage.executors.map(({ kind, handler }) => ({ kind, handler })),
      user: stage.executors.some((executor) => executor.kind === 'human'), within: stage.within ?? null, optional: stage.optional ?? false,
      when: stage.when, does: stage.does, facts: (stage.facts ?? []).map(({ label, value }) => ({ label, value })),
      settings: (stage.settings ?? []).filter(({ name }) => name !== PLANNER_SKILLS_SETTING).map(({ name, readers }) => ({ name, readers: [...readers] })),
      records: (stage.records ?? []).map(({ name, writers }) => ({ name, writers: [...writers] })),
      loop: stage.loop === undefined ? null : loopOf(stage.loop),
      policy: stage.id === TASK_CHECK_STAGE ? policyOf(stage, settings, statedAt(index), budget) : null,
      overlay_paths: Object.hasOwn(OVERLAY_PATHS, stage.id) ? [...OVERLAY_PATHS[stage.id]!] : [],
      revision_policy: stage.id === PLAN_REVISION_STAGE ? revision! : null,
      approval_mode: stage.id === APPROVAL_STAGE ? choice(index, 'mode', DEFAULT_APPROVAL_MODE) : null,
      planning_source: stage.id === REQUEST_STAGE ? choice(index, 'planning_source', DEFAULT_PLANNING_SOURCE) : null,
      skills: stageSkillsOf(stage, roles, entry === undefined ? stage.skills : sharedSkills, (...field) => fileOf(['planning', 'stages', index, ...field])),
    })),
  };
}
