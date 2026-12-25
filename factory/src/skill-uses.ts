// Where the installed skills are used: what sf skills and Settings → Skills (GET api/skills) show. Each
// registered workspace's lists come from the Workflow page's own read (selection in
// src/dashboard-workflow.ts), so the two pages say the same: the saved files, never a draft, and of them
// the lists in force (placesOf). last_review_skill, SF_PLAN_SKILL and SF_REVIEW_SKILL are not counted:
// they hold a path, not an installed skill's name. A workspace whose workflow cannot be loaded is named
// (unread) and the others still count; a registry that cannot be read is loadRegistry's FactoryError.
import { isAbsolute } from 'node:path';
import { loadConfig } from './config.js';
import { COORDINATOR, type CoordinatorColumn, coordinatorForClients, type CoordinatorSkills, coordinatorSkills } from './coordinator-skills.js';
import { selection, type WorkflowViewCheckPolicy, type WorkflowViewConfig, type WorkflowViewNode, type WorkflowViewPlanningStage, type WorkflowViewProjection } from './dashboard-workflow.js';
import { workspaceNames } from './dashboard-workflow-choices.js';
import { configDir, loadRegistry } from './registry.js';
import { type InstalledSkill, installedSkills } from './skills.js';
import { TASK_CHECK_STAGE } from './workflow-schema.js';

// A step that uses a skill. step: its key on the Workflow page, plan:<id> for a place of the planning,
// else the step's ID; label: a planning stage's label, null at a job's step and at one that reads the
// plan, whose names the page knows.
// agent: whose list it is, always at the plan check, at the planner session only where ChatGPT's list
// differs from the planning copy's (claude), else null.
export interface SkillPlace {
  step: string;
  label: string | null;
  agent: 'claude' | 'codex' | 'chatgpt' | null;
}

// The places that the same workspaces have, and those workspaces by name; all: they are every registered
// one, and there is more than one.
export interface SkillUse {
  places: SkillPlace[];
  workspaces: string[];
  all: boolean;
}

// skills: the installed ones; missing: those in a list in force that are not installed; unread: the
// workspaces whose workflow cannot be loaded; coordinator: src/coordinator-skills.ts, read each time.
export interface SkillsView {
  skills: Array<InstalledSkill & { used_by: SkillUse[] }>;
  missing: Array<{ name: string; used_by: SkillUse[] }>;
  unread: string[];
  coordinator: CoordinatorSkills;
}

// Who checks a plan by its policy, in the order in which the page names them: the rule of the page's
// wpPolicyAgents (web/workflow-planning.ts).
function checkersOf({ executor, codex_beside: beside }: WorkflowViewCheckPolicy): ReadonlyArray<SkillPlace['agent']> {
  if (executor.value === 'claude' || executor.value === 'codex') {
    return [executor.value];
  }
  return executor.value === 'both' || beside?.value !== 'off' ? ['claude', 'codex'] : ['claude'];
}

// Whether a plan revision runs: the acts of revisionStance (src/plan-revision-settings.ts), from the
// projection's values. The automatic checks are on, on this machine and in the workspace, and the
// revision is on and has rounds.
const revisionActs = (check: WorkflowViewCheckPolicy | undefined, { revision_policy: revision }: WorkflowViewPlanningStage): boolean =>
  check?.automatic.value === 'on' && check.enabled.value === 'on' && revision?.enabled.value === true && revision.rounds.value !== null;

type Listed = { place: SkillPlace; skills: readonly string[] };

// The lists in force of a planning stage. The plan check's count while the automatic checks are off
// too, because a person can ask for one.
function stageLists(stage: WorkflowViewPlanningStage, check: WorkflowViewCheckPolicy | undefined): Listed[] {
  const at = (agent: SkillPlace['agent'], skills: readonly string[]): Listed => ({ place: { step: `plan:${stage.id}`, label: stage.label, agent }, skills });
  if (stage.policy !== null) {
    const checkers = checkersOf(stage.policy);
    return stage.skills.filter(({ agent }) => checkers.includes(agent)).map(({ agent, skills }) => at(agent, skills));
  }
  if (stage.revision_policy !== null && !revisionActs(check, stage)) {
    return [];
  }
  return stage.skills.map(({ agent, skills }) => at(stage.skills.length > 1 ? agent : null, skills));
}

// A step's list, but none of one that is off.
const stepList = (node: WorkflowViewNode): Listed[] => (node.type === 'step' && node.enabled ? [{ place: { step: node.id, label: null, agent: null }, skills: node.skills }] : []);

// A workspace's lists in force, in the order in which the Workflow page draws their steps: the planning,
// each stage with the steps that read the plan beside it and its sub-stages under it, then the job's
// steps.
function placesOf({ planning, nodes }: WorkflowViewProjection): Listed[] {
  const stages = planning?.stages ?? [];
  const check = stages.find(({ policy }) => policy !== null)?.policy ?? undefined;
  const listsOf = (stage: WorkflowViewPlanningStage): Listed[] => [...stageLists(stage, check), ...(planning?.steps ?? []).filter(({ parent }) => parent === stage.id).flatMap(stepList)];
  return [
    ...stages.filter(({ within }) => within === null).flatMap((stage) => [stage, ...stages.filter(({ within }) => within === stage.id)]).flatMap(listsOf),
    ...nodes.flatMap(stepList),
  ];
}

// The uses of each skill by its name, from the workspaces' lists in the order of their names: the
// places with the same workspaces in one entry, places and entries in the order in which a place first
// came up. registered: how many workspaces there are, the unread ones too.
function usesOf(read: readonly WorkflowViewProjection[], registered: number): Map<string, SkillUse[]> {
  const found = new Map<string, Map<string, { place: SkillPlace; workspaces: Set<string> }>>();
  for (const view of read) {
    for (const { place, skills } of placesOf(view)) {
      for (const skill of skills) {
        const places = found.get(skill) ?? new Map<string, { place: SkillPlace; workspaces: Set<string> }>();
        found.set(skill, places);
        const key = JSON.stringify(place);
        places.set(key, places.get(key) ?? { place, workspaces: new Set() });
        places.get(key)!.workspaces.add(view.workspace);
      }
    }
  }
  return new Map([...found].map(([skill, places]) => {
    const uses = new Map<string, SkillUse>();
    for (const { place, workspaces } of places.values()) {
      const key = [...workspaces].join(' ');
      const use = uses.get(key) ?? { places: [], workspaces: [...workspaces], all: registered > 1 && workspaces.size === registered };
      use.places.push(place);
      uses.set(key, use);
    }
    return [skill, [...uses.values()]];
  }));
}

// The view, with the settings of the Workflow page's read: configRoot and config are the editor's;
// without them the settings folder and loadConfig() of the environment.
export async function skillsView(configRoot: string = configDir(), config?: WorkflowViewConfig): Promise<SkillsView> {
  const { workspaces } = await loadRegistry(configRoot);
  const names = workspaceNames(workspaces);
  const settings = names.length === 0 ? undefined : config ?? loadConfig();
  const views = await Promise.all(names.map((name) => selection(name, configRoot, workspaces[name]!, settings!)));
  const uses = usesOf(views.filter((view): view is WorkflowViewProjection => view.state === 'ok'), names.length);
  const skills = (await installedSkills()).map((skill) => ({ ...skill, used_by: uses.get(skill.name) ?? [] }));
  const installed = new Set(skills.map(({ name }) => name));
  return {
    skills,
    missing: [...uses].filter(([name]) => !installed.has(name)).map(([name, used_by]) => ({ name, used_by })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    unread: views.filter(({ state }) => state === 'invalid').map(({ workspace }) => workspace),
    coordinator: await coordinatorSkills([...installed]),
  };
}

// A skill's source for the dashboard: a repository as it is, null for a skill installed from a folder of
// this machine, whose lock file entry holds the folder's absolute path (or a file: URL with it).
const sourceForClients = (source: string | null): string | null => (source !== null && (isAbsolute(source) || /^file:/i.test(source)) ? null : source);

// The view for the dashboard, without absolute paths: those of the skills' sources and the coordinator's.
export const skillsForClients = (view: SkillsView): Omit<SkillsView, 'coordinator'> & { coordinator: CoordinatorColumn } => ({
  ...view, skills: view.skills.map((skill) => ({ ...skill, source: sourceForClients(skill.source) })), coordinator: coordinatorForClients(view.coordinator),
});

// A place as a person writes it: a job's step and one that reads the plan by its ID, a place of the planning by its key in the
// settings file.
function writtenPlace({ step, agent }: SkillPlace): string {
  if (!step.startsWith('plan:')) {
    return step;
  }
  const stage = step.slice('plan:'.length);
  return `planning.${stage}${agent === 'chatgpt' ? ' for ChatGPT' : stage === TASK_CHECK_STAGE ? `.${agent}` : ''}`;
}

const writtenUses = (uses: readonly SkillUse[]): string => uses.map(({ places, workspaces, all }) => `${places.map(writtenPlace).join(', ')} (${all ? 'all workspaces' : workspaces.join(', ')})`).join('; ');

// sf skills: one row per installed skill (its name, source, the date it was updated, the coordinator's
// state: on, - or the override, its description), a line for each skill in use, each missing skill and
// each workspace that cannot be read, the coordinator's settings file (or why it has no column), and
// where a list is changed.
export function skillsLines(view: SkillsView): string[] {
  const coordinator = 'error' in view.coordinator ? undefined : view.coordinator;
  const state = (name: string): string[] => {
    const value = coordinator?.skills[name] ?? 'on';
    return coordinator === undefined ? [] : [value === 'on' ? 'on' : value === 'off' ? '-' : value];
  };
  const rows = [
    ['skill', 'source', 'updated', ...(coordinator === undefined ? [] : [COORDINATOR]), 'description'],
    ...view.skills.map((skill) => [skill.name, skill.source ?? '-', skill.updated?.slice(0, 10) ?? '-', ...state(skill.name), skill.description ?? '']),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return [
    ...(view.skills.length === 0 ? ['No skills installed (npx skills add installs one).'] : rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd())),
    ...view.skills.filter(({ used_by: uses }) => uses.length > 0).map(({ name, used_by: uses }) => `used: ${name}: ${writtenUses(uses)}`),
    ...view.missing.map(({ name, used_by: uses }) => `missing: ${name}: ${writtenUses(uses)}; not installed, so it is passed over`),
    ...view.unread.map((name) => `unread: ${name}: its workflow cannot be read (sf workflow validate ${name} says why)`),
    'error' in view.coordinator
      ? `coordinator: ${view.coordinator.error.message}`
      : `coordinator: Claude Code's skillOverrides in ${view.coordinator.settings}; it applies to the next Claude Code session there (or after /skills).`,
    'A step\'s skills are changed in the workflow files: workflows/<workspace>.yaml, or workflows/_shared.yaml for all workspaces.',
  ];
}
