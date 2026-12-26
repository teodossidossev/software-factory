// Skill usage for sf skills and Settings. Read the same saved workflows as the Workflow page
// so the views agree on which lists are active.
// Settings that name a skill by file path do not count as installed skill selections.
import { isAbsolute } from 'node:path';
import { loadConfig } from './config.js';
import { COORDINATOR, type CoordinatorColumn, coordinatorForClients, type CoordinatorSkills, coordinatorSkills } from './coordinator-skills.js';
import { selection, type WorkflowViewCheckPolicy, type WorkflowViewConfig, type WorkflowViewNode, type WorkflowViewPlanningStage, type WorkflowViewProjection } from './dashboard-workflow.js';
import { workspaceNames } from './dashboard-workflow-choices.js';
import { configDir, loadRegistry } from './registry.js';
import { type InstalledSkill, installedSkills } from './skills.js';
import { TASK_CHECK_STAGE } from './workflow-schema.js';

// Planning stages use plan:<id> and a label. Job steps and steps that read the plan use their IDs.
// The agent distinguishes plan check lists and stages with separate lists per agent.
export interface SkillPlace {
  step: string;
  label: string | null;
  agent: 'claude' | 'codex' | 'chatgpt' | null;
}

// The all flag requires at least two workspaces and a match in every registered workspace.
// An unreadable workflow still counts toward the number of registered workspaces.
export interface SkillUse {
  places: SkillPlace[];
  workspaces: string[];
  all: boolean;
}

export interface SkillsView {
  skills: Array<InstalledSkill & { used_by: SkillUse[] }>;
  missing: Array<{ name: string; used_by: SkillUse[] }>;
  unread: string[];
  coordinator: CoordinatorSkills;
}

// Match the Workflow page's wpPolicyAgents rule.
function checkersOf({ executor, codex_beside: beside }: WorkflowViewCheckPolicy): ReadonlyArray<SkillPlace['agent']> {
  if (executor.value === 'claude' || executor.value === 'codex') {
    return [executor.value];
  }
  return executor.value === 'both' || beside?.value !== 'off' ? ['claude', 'codex'] : ['claude'];
}

// Match revisionStance using the projected policy values.
const revisionActs = (check: WorkflowViewCheckPolicy | undefined, { revision_policy: revision }: WorkflowViewPlanningStage): boolean =>
  check?.automatic.value === 'on' && check.enabled.value === 'on' && revision?.enabled.value === true && revision.rounds.value !== null;

type Listed = { place: SkillPlace; skills: readonly string[] };

// Count plan check skills with automatic checks off because a user can request a check.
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

const stepList = (node: WorkflowViewNode): Listed[] => (node.type === 'step' && node.enabled ? [{ place: { step: node.id, label: null, agent: null }, skills: node.skills }] : []);

// Follow the Workflow page's ordering for skill locations.
function placesOf({ planning, nodes }: WorkflowViewProjection): Listed[] {
  const stages = planning?.stages ?? [];
  const check = stages.find(({ policy }) => policy !== null)?.policy ?? undefined;
  const listsOf = (stage: WorkflowViewPlanningStage): Listed[] => [...stageLists(stage, check), ...(planning?.steps ?? []).filter(({ parent }) => parent === stage.id).flatMap(stepList)];
  return [
    ...stages.filter(({ within }) => within === null).flatMap((stage) => [stage, ...stages.filter(({ within }) => within === stage.id)]).flatMap(listsOf),
    ...nodes.flatMap(stepList),
  ];
}

// Group places used in the same workspaces and keep their first-seen order.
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

// Hide local paths and file URLs from dashboard clients.
const sourceForClients = (source: string | null): string | null => (source !== null && (isAbsolute(source) || /^file:/i.test(source)) ? null : source);

export const skillsForClients = (view: SkillsView): Omit<SkillsView, 'coordinator'> & { coordinator: CoordinatorColumn } => ({
  ...view, skills: view.skills.map((skill) => ({ ...skill, source: sourceForClients(skill.source) })), coordinator: coordinatorForClients(view.coordinator),
});

function writtenPlace({ step, agent }: SkillPlace): string {
  if (!step.startsWith('plan:')) {
    return step;
  }
  const stage = step.slice('plan:'.length);
  return `planning.${stage}${agent === 'chatgpt' ? ' for ChatGPT' : stage === TASK_CHECK_STAGE ? `.${agent}` : ''}`;
}

const writtenUses = (uses: readonly SkillUse[]): string => uses.map(({ places, workspaces, all }) => `${places.map(writtenPlace).join(', ')} (${all ? 'all workspaces' : workspaces.join(', ')})`).join('; ');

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
