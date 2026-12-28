// Project planning and landing for the Workflow page. Declared policy fields go in YAML.
// Effective policy values carry their source.
import {
  modelOrNull, plainOrNull, type WorkflowCheckSettings, type WorkflowViewCheckPolicy, type WorkflowViewFileOf, type WorkflowViewLanding, type WorkflowViewPlanning, type WorkflowViewPlanningStage,
  type WorkflowViewPolicyValue, type WorkflowViewRevisionPolicy, type WorkflowViewSettingsFile,
} from './dashboard-workflow.js';
import { finishedText } from './landing-message-parts.js';
import { sourcedRevisionPolicy } from './plan-revision-settings.js';
import type { SkillList } from './planning-skills.js';
import type { WorkspaceEntry } from './registry.js';
import type { EffectiveWorkflow } from './workflow.js';
import type { Path } from './workflow-graph.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, DEFAULT_APPROVAL_MODE, DEFAULT_PLANNING_SOURCE, type EffectivePlanningStage, MERGE_STAGE, PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch,
  PLANNER_SESSION_POLICY_FIELDS, PLANNER_SESSION_STAGE, type Planning, type PlanningStage, REQUEST_POLICY_FIELDS, REQUEST_STAGE, TASK_CHECK_POLICY_FIELDS, TASK_CHECK_STAGE,
} from './workflow-schema.js';

type Definition = Record<string, unknown>;
type StatedIn = (...field: string[]) => WorkflowViewSettingsFile;

// An omitted rule-file budget inherits SF_RULES_MAX_BYTES.
function policyOf(stage: EffectivePlanningStage, settings: WorkflowCheckSettings, statedIn: StatedIn, budget: { bytes: number; from: WorkflowViewSettingsFile } | undefined): WorkflowViewCheckPolicy {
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

type StageSkills = WorkflowViewPlanningStage['skills'];
type SkillsRow = StageSkills[number];

// ChatGPT reads the shared or template list. Add its row only if the names or order differ.
// In the shared view, null shows the same list for both planners, even for an unsaved draft.
function stageSkillsOf(stage: EffectivePlanningStage, chatGpt: SkillList | undefined | null, fileOf: (...field: string[]) => WorkflowViewSettingsFile | null): StageSkills {
  const row = (agent: SkillsRow['agent'], list: readonly string[] | undefined, file: WorkflowViewSettingsFile | null): SkillsRow => (
    { agent, skills: [...(list ?? [])], ...(list === undefined ? { skills_from: null, skills_in: null } : { skills_from: 'step', skills_in: file }) });
  if (stage.id === TASK_CHECK_STAGE) {
    return (['claude', 'codex'] as const).map((agent) => row(agent, stage[agent]?.skills, fileOf(agent, 'skills')));
  }
  if (stage.id === PLAN_REVISION_STAGE) {
    return [row('codex', stage.skills, fileOf('skills'))];
  }
  if (stage.id !== PLANNER_SESSION_STAGE) {
    return [];
  }
  const copy = row('claude', stage.skills, fileOf('skills'));
  return chatGpt === null || JSON.stringify(copy.skills) === JSON.stringify(chatGpt?.names ?? []) ? [copy] : [copy, row('chatgpt', chatGpt?.names, chatGpt?.file == null ? null : 'shared')];
}

export function declaredPlanner(planning: Planning | undefined): Definition | undefined {
  const skills = planning?.stages.find((item) => item.id === PLANNER_SESSION_STAGE)?.skills;
  return skills === undefined ? undefined : { skills: [...skills] };
}

export function declaredRevision(planning: Planning | undefined): Definition | undefined {
  const stage = planning?.stages.find((item) => item.id === PLAN_REVISION_STAGE);
  const fields: Array<[string, unknown]> = [['enabled', stage?.enabled], ['executor', stage?.executor], ['model', modelOrNull(stage?.model)], ['effort', plainOrNull(stage?.effort)], ['rounds', stage?.rounds],
    ['targeted', stage?.targeted], ['skills', stage?.skills === undefined ? undefined : [...stage.skills]]];
  const declared = fields.filter(([, value]) => value !== undefined);
  return declared.length === 0 ? undefined : Object.fromEntries(declared);
}

// In the shared view, a null revision policy value is left to each workspace.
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

type OwnFields = Pick<WorkflowViewPlanningStage, 'loop' | 'policy' | 'overlay_paths' | 'revision_policy' | 'approval_mode' | 'planning_source' | 'skills'>;
const stageOf = (
  stage: PlanningStage, own: OwnFields = { loop: null, policy: null, overlay_paths: [], revision_policy: null, approval_mode: null, planning_source: null, skills: [] },
): WorkflowViewPlanningStage => ({
  id: stage.id, label: stage.label, executors: stage.executors.map(({ kind, handler }) => ({ kind, handler })),
  user: stage.executors.some((executor) => executor.kind === 'human'), within: stage.within ?? null, optional: stage.optional ?? false,
  when: stage.when, does: stage.does, facts: (stage.facts ?? []).map(({ label, value }) => ({ label, value })),
  settings: (stage.settings ?? []).map(({ name, readers }) => ({ name, readers: [...readers] })),
  records: (stage.records ?? []).map(({ name, writers }) => ({ name, writers: [...writers] })),
  ...own,
});

// Keep the revision round limit visible even when revision is off.
export function planningOf(
  planning: Planning, entry: WorkspaceEntry | undefined, settings: WorkflowCheckSettings, fileOf: WorkflowViewFileOf<WorkflowViewSettingsFile>, chatGpt?: SkillList,
): WorkflowViewPlanning {
  const statingFile = (...path: Path): WorkflowViewSettingsFile => (fileOf(['planning', ...path]) === 'shared' ? 'shared' : 'overlay');
  const statedAt = (index: number): StatedIn => (...field) => statingFile('stages', index, ...field);
  const bytes = planning.rules_max_bytes;
  const budget = bytes === undefined ? undefined : { bytes, from: statingFile('rules_max_bytes') };
  const revisionAt = planning.stages.findIndex((stage) => stage.id === PLAN_REVISION_STAGE);
  const revision = revisionAt < 0 ? undefined : revisionPolicyOf(planning.stages[revisionAt]!, entry, settings, statedAt(revisionAt));
  // In the shared view, a plan_revision.rounds loop with a revision stage stays on
  // unless explicitly disabled. Each workspace decides its own round limit when it is null.
  const loopOf = (loop: NonNullable<EffectivePlanningStage['loop']>): NonNullable<WorkflowViewPlanningStage['loop']> => {
    const rounds = loop.cap === 'plan_revision.rounds' ? revision?.rounds.value ?? entry?.plan_revision?.rounds ?? null : null;
    const enabled = loop.cap !== 'plan_revision.rounds' || revision === undefined ? rounds !== null : entry === undefined ? revision.enabled.value !== false : revision.enabled.value === true && rounds !== null;
    return { to: loop.to, cap: loop.cap, rounds, enabled };
  };
  const choice = (index: number, field: 'mode' | 'planning_source', otherwise: string): WorkflowViewPolicyValue => {
    const value = planning.stages[index]![field];
    return { value: value ?? otherwise, from: value !== undefined ? statedAt(index)(field) : 'default', setting: null };
  };
  return {
    note: planning.note,
    stages: planning.stages.map((stage, index) => stageOf(stage, {
      loop: stage.loop === undefined ? null : loopOf(stage.loop),
      policy: stage.id === TASK_CHECK_STAGE ? policyOf(stage, settings, statedAt(index), budget) : null,
      overlay_paths: Object.hasOwn(OVERLAY_PATHS, stage.id) ? [...OVERLAY_PATHS[stage.id]!] : [],
      revision_policy: stage.id === PLAN_REVISION_STAGE ? revision! : null,
      approval_mode: stage.id === APPROVAL_STAGE ? choice(index, 'mode', DEFAULT_APPROVAL_MODE) : null,
      planning_source: stage.id === REQUEST_STAGE ? choice(index, 'planning_source', DEFAULT_PLANNING_SOURCE) : null,
      skills: stageSkillsOf(stage, entry === undefined ? null : chatGpt, (...field) => fileOf(['planning', 'stages', index, ...field])),
    })),
  };
}

const SAMPLE = { ticket: 'APP-12', title: 'Greet the whole world', link: 'https://git.example/app/12' };

// Send the address setting name only. The sample substitutes ticket, title and link.
export function landingOf(landing: EffectiveWorkflow['landing'], entry: WorkspaceEntry | undefined, fileOf: WorkflowViewFileOf<WorkflowViewSettingsFile>): WorkflowViewLanding | undefined {
  if (landing === undefined) {
    return undefined;
  }
  const merges = entry === undefined || entry.auto_land === true;
  return {
    note: landing.note,
    stages: landing.stages.map((stage) => stageOf(merges || stage.id !== MERGE_STAGE ? stage : { ...stage, executors: stage.executors.filter(({ kind }) => kind !== 'builtin') })),
    // messageProblems requires strings for to and text before projection.
    messages: (landing.steps ?? []).map(({ id, to, text }, index) => ({
      id, to: to as string, text: text as string, sample: finishedText(text as string, SAMPLE), added_in: fileOf(['landing', 'steps', index]) ?? 'overlay',
    })),
  };
}
