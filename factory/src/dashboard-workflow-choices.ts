// Build choices for the Workflow form and show which workspaces inherit shared settings.
// Use opaque marks when the page cannot show model names.
import { createHmac, randomBytes } from 'node:crypto';
import type { Config } from './config.js';
import {
  modelOrNull, NOT_SHOWN, type WorkflowViewCheckPolicy, type WorkflowViewFrom, type WorkflowViewNode, type WorkflowViewPlanning, type WorkflowViewPolicyValue, type WorkflowViewRevisionPolicy, type WorkflowViewSetting,
  type WorkflowViewStep,
} from './dashboard-workflow.js';
import { MAX_REVISION_ROUNDS, WORKSPACE_NAME_PATTERN } from './registry.js';
import { type ActionBinding, EFFORT_LADDERS, type ExecutorBinding, MODEL_LAUNCHES, type ModelSettings, planningExecutor, resolveWorkflowModel, stepExecutor, takesModel } from './workflow-agent.js';
import type { WorkflowValue } from './workflow-edit.js';
import { isCodex, ownSequence, type Path, place } from './workflow-graph.js';
import { FIX_OR_COMMENTS, OWN_STEP_HANDLER, PLAN_REVISION_STAGE, TASK_CHECK_EXECUTORS, TASK_CHECK_STAGE, type Template } from './workflow-schema.js';
import { differencesExtend, isCompleteDefinition, parseSource, readOverlay, readOwnWorkflow, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';

export type WorkflowViewAgent = 'claude' | 'codex';
// The value without the edited file. With workspaces.json as the source, null leaves the choice
// to each workspace. Null can also mean the agent or policy default applies, or no rounds are set.
export type WorkflowViewBelow = { value: WorkflowValue | null; from: WorkflowViewFrom | 'workspaces.json' | 'task_check'; setting: string | null };
// own is true for explicit nulls too. A null step value falls back to the value below that file, which
// counts the differences of the workspace's own file.
// Marks identify model names the page cannot show.
export type WorkflowViewChoice = { agent?: WorkflowViewAgent; values?: WorkflowValue[]; own: boolean; below: WorkflowViewBelow; mark?: string; below_mark?: string };
// reads is null when inheritance is unknown. own lists fields set in the overlay or in the own file
// that it extends, including nulls.
export type WorkflowViewReach = { workspace: string; reads: boolean | null; own: string[] };
// own_step reflects the review switch alone: the steps of a workflow without an Implementer run with
// the reviews off too. own_step_places lists candidate insertion points.
// reach is present only for the shared settings view.
export type WorkflowViewForm = {
  models: Record<WorkflowViewAgent, string[]>; efforts: Record<WorkflowViewAgent, string[]>;
  own_step: 'runs' | 'reviews_off'; own_step_places: string[]; reach?: WorkflowViewReach[];
};

type Values = { nodes: readonly WorkflowViewNode[]; planning: WorkflowViewPlanning | null; workflow: Template };

const FIELDS = ['model', 'effort'] as const;
// The order sets the order of the form buttons.
const VALUES = {
  enabled: [true, false], executor: TASK_CHECK_EXECUTORS, rounds: Array.from({ length: MAX_REVISION_ROUNDS }, (_, index) => index + 1), findings: FIX_OR_COMMENTS,
} as const satisfies Record<string, readonly WorkflowValue[]>;
const agentOf = (handler: unknown): WorkflowViewAgent | undefined => (handler === 'claude' || handler === 'codex' ? handler : undefined);
const stepsIn = (nodes: readonly WorkflowViewNode[]): WorkflowViewStep[] => nodes.filter((node) => node.type === 'step');
const allSteps = ({ planning, nodes }: Pick<Values, 'nodes'> & Partial<Values>): WorkflowViewStep[] => [...planning?.steps ?? [], ...stepsIn(nodes)];

// With planning on, the step stands beside the plan check, where every step reads by skills.
export function launchOf({ bindings }: Template, step: { executor: string; action: string }, planning = false): { executor: ExecutorBinding | undefined; action: ActionBinding | undefined; modelled: boolean } {
  const executor = planning ? planningExecutor(bindings, step) : stepExecutor(bindings, step);
  const action = Object.hasOwn(bindings.actions ?? {}, step.action) ? bindings.actions![step.action] : undefined;
  return { executor, action, modelled: (planning && isCodex(executor)) || takesModel(executor, action) };
}

// Null means there is no factory setting for the field.
export type WorkflowViewLaunchSettings = { model: string | null; effort: string | null };

export const CODEX_LAUNCH_SETTINGS: WorkflowViewLaunchSettings = { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' };
// Keep effort defaults aligned with resolveAgent and the model defaults with settingOf.
const factorySettings = ({ handler }: ActionBinding): WorkflowViewLaunchSettings => (
  ['implement', 'fix', 'mr_text'].includes(handler) ? { model: 'SF_MODEL', effort: null }
    : handler === 'codex_gate' ? CODEX_LAUNCH_SETTINGS : { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT' }
);
// Pass setting names as values so resolveWorkflowModel returns the name it reads.
const MODEL_NAMES: ModelSettings = { model: 'SF_MODEL', reviewModel: 'SF_REVIEW_MODEL', codexModel: 'SF_CODEX_MODEL' };

export function launchSettingsOf(action: ActionBinding): WorkflowViewLaunchSettings {
  const settings = factorySettings(action);
  return Object.hasOwn(MODEL_LAUNCHES, action.handler) ? { ...settings, model: resolveWorkflowModel({ model: null }, action, MODEL_NAMES) ?? null } : settings;
}

// A Claude step beside the plan check falls back to the shown check's Claude settings, a Codex step to
// the factory's Codex settings.
function stepBelow(
  step: WorkflowViewStep, under: WorkflowViewStep | undefined, field: (typeof FIELDS)[number], setting: (name: string) => WorkflowViewSetting | undefined, check: WorkflowViewCheckPolicy['claude'] | undefined,
): WorkflowViewBelow {
  if (under?.[`${field}_from`] === 'step') {
    return { value: under[field], from: under[`${field}_in`] ?? 'default', setting: null };
  }
  if (step.parent === TASK_CHECK_STAGE && step.executor_handler === 'claude') {
    return { value: check?.[field].value ?? null, from: 'task_check', setting: null };
  }
  const name = step.launch_settings?.[field] ?? null;
  if (name === null) {
    return { value: null, from: 'default', setting: null };
  }
  const row = setting(name);
  return { value: row === undefined || row.value === null ? null : String(row.value), from: row?.source === 'environment' ? 'setting' : 'default', setting: name };
}

function revisionBelow({ value, source }: WorkflowViewRevisionPolicy['model'], setting: string): WorkflowViewPolicyValue {
  return source === 'shared' ? { value, from: 'shared', setting: null } : { value, from: source === setting ? 'setting' : 'default', setting };
}

// The step below has the value of the workspace's own file, which has no name among the sources.
function switchBelow({ enabled_setting: setting }: WorkflowViewStep, under: WorkflowViewStep | undefined): WorkflowViewBelow {
  const file = under?.enabled_in ?? null;
  return file !== null || setting === null ? { value: under?.enabled ?? true, from: file ?? 'default', setting: null }
    : { value: under?.enabled ?? setting.value === 'on',from: setting.source === 'environment' ? 'setting' : 'default', setting: setting.name };
}

const findingsBelow = (under: WorkflowViewStep | undefined): WorkflowViewBelow => ({ value: under?.findings ?? FIX_OR_COMMENTS[0], from: under?.findings_in ?? 'default', setting: null });

// A null executor means the plan check uses its default rule.
const checksBelow = ({ enabled, executor }: WorkflowViewCheckPolicy): Record<'enabled' | 'executor', WorkflowViewBelow> => ({
  enabled: { value: enabled.value === 'on', from: enabled.from, setting: null }, executor: { value: executor.value === 'default' ? null : executor.value, from: executor.from, setting: null },
});

const registryBelow = ({ value, source }: WorkflowViewRevisionPolicy['enabled' | 'rounds']): WorkflowViewBelow => (
  { value, from: source === 'shared' || source === 'workspaces.json' ? source : 'default', setting: null }
);

type Json = { [key: string]: unknown };

function pathIn(workflow: Template, at: string): Path | undefined {
  const [kind, id, ...field] = at.split('.');
  if (kind === 'steps') {
    const step = place(workflow.flow).find(({ node }) => !('children' in node) && node.id === id);
    const reads = workflow.planning?.steps?.findIndex((item) => item.id === id) ?? -1;
    return step !== undefined ? [...step.path, ...field] : reads < 0 ? undefined : ['planning', 'steps', reads, ...field];
  }
  const index = workflow.planning?.stages.findIndex((stage) => stage.id === id) ?? -1;
  return index < 0 ? undefined : ['planning', 'stages', index, ...field];
}

// The form compares hidden model names by mark. The private key prevents guessing names from marks.
// Reload after a restart to compare marks made with the same key.
const MARK_KEY = randomBytes(32);
const markOf = (name: string | undefined): string | undefined => (name === undefined || modelOrNull(name) !== NOT_SHOWN ? undefined : createHmac('sha256', MARK_KEY).update(name).digest('base64url'));

function modelIn(workflow: Template, at: string, action: ActionBinding | undefined, config: ModelSettings): string | undefined {
  const model = pathIn(workflow, at)?.reduce<unknown>((value, key) => (value as Json | undefined)?.[key], workflow) as string | null | undefined;
  return resolveWorkflowModel({ model }, action, config);
}
const PLANNING_ACTIONS: Readonly<Record<WorkflowViewAgent, ActionBinding>> = {
  claude: { executor: 'claude', handler: 'planning', settings: { model: 'SF_REVIEW_MODEL' } }, codex: { executor: 'codex', handler: 'planning', settings: { model: 'SF_CODEX_MODEL' } },
};

// Use the unfiltered model names in config to make marks for values the page cannot show.
export function choicesOf(
  shown: Values, under: Values, own: (path: Path) => boolean, setting: (name: string) => WorkflowViewSetting | undefined, config: ModelSettings,
): Record<string, WorkflowViewChoice> {
  const steps = new Map(allSteps(under).map((step) => [step.id, step]));
  const check = shown.planning?.stages.find(({ id }) => id === TASK_CHECK_STAGE)?.policy?.claude;
  const ownAlone = ownSequence(shown.workflow);
  const rows: Array<{ at: string; of: Pick<WorkflowViewChoice, 'agent' | 'values'>; below: WorkflowViewBelow; action?: ActionBinding | undefined }> = [];
  const chosen = (stage: string, field: keyof typeof VALUES, below: WorkflowViewBelow): void => void rows.push({ at: `${stage}.${field}`, of: { values: [...VALUES[field]] }, below });
  for (const step of allSteps(shown)) {
    const agent = step.executor_kind === 'agent' ? agentOf(step.executor_handler) : undefined;
    if (agent !== undefined) {
      const planning = step.parent === TASK_CHECK_STAGE;
      const { action, modelled } = launchOf(shown.workflow, step, planning);
      // Codex takes nothing of the action that a step with skills runs.
      const reads = agent === 'codex' && (planning || action?.handler === OWN_STEP_HANDLER);
      const launched = reads ? PLANNING_ACTIONS.codex : planning ? undefined : action;
      rows.push(...FIELDS.filter((field) => field === 'effort' || modelled).map((field) => ({
        at: `steps.${step.id}.${field}`, of: { agent }, below: stepBelow(step, steps.get(step.id), field, setting, check), action: launched,
      })));
    }
    if (step.optional) {
      chosen(`steps.${step.id}`, 'enabled', switchBelow(step, steps.get(step.id)));
    }
    // Without the factory's steps nothing can go to a fix, and the workflow's file writes the value.
    if (step.findings !== null && (step.parent === TASK_CHECK_STAGE || !ownAlone)) {
      chosen(`steps.${step.id}`, 'findings', findingsBelow(steps.get(step.id)));
    }
  }
  const stages = new Map((under.planning?.stages ?? []).map((stage) => [stage.id, stage]));
  for (const { id } of shown.planning?.stages ?? []) {
    const { policy = null, revision_policy: revision = null } = stages.get(id) ?? {};
    if (id === TASK_CHECK_STAGE && policy !== null) {
      const { enabled, executor } = checksBelow(policy);
      chosen(`planning.${id}`, 'enabled', enabled);
      chosen(`planning.${id}`, 'executor', executor);
      rows.push(...(['claude', 'codex'] as const).flatMap((agent) => FIELDS.map((field) => ({
        at: `planning.${id}.${agent}.${field}`, of: { agent }, below: policy[agent][field], action: PLANNING_ACTIONS[agent],
      }))));
    }
    if (id === PLAN_REVISION_STAGE && revision !== null) {
      chosen(`planning.${id}`, 'enabled', registryBelow(revision.enabled));
      chosen(`planning.${id}`, 'rounds', registryBelow(revision.rounds));
      rows.push(...([['model', 'SF_CODEX_MODEL'], ['effort', 'SF_CODEX_EFFORT']] as const).map(([field, name]) => ({
        at: `planning.${id}.${field}`, of: { agent: 'codex' as const }, below: revisionBelow(revision[field], name), action: PLANNING_ACTIONS.codex,
      })));
    }
  }
  return Object.fromEntries(rows.map(({ at, of, below, action }): [string, WorkflowViewChoice] => {
    const path = pathIn(shown.workflow, at);
    const inherited = path?.[1] === 'steps' && of.agent === 'claude' ? modelIn(shown.workflow, `planning.${TASK_CHECK_STAGE}.claude.model`, PLANNING_ACTIONS.claude, config) : undefined;
    const [mark, belowMark] = at.endsWith('.model') ? [shown, under].map(({ workflow }) => markOf(modelIn(workflow, at, action, config) ?? inherited)) : [];
    return [at, { ...of, own: path !== undefined && own(path), below, ...(mark === undefined ? {} : { mark }), ...(belowMark === undefined ? {} : { below_mark: belowMark }) }];
  }));
}

const mapping = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});

const readsBy = (base: unknown): boolean | null => (base === SHARED_BASE ? true : typeof base === 'string' && base !== '' ? false : null);

// A missing overlay or extends: shared reads shared settings. So does an overlay that extends an own
// file of differences with extends: shared. own is that file, which stands under the overlay. Any
// other nonempty extends string counts as independent, even when the workflow would reject it.
// Read or YAML errors in either file and missing, empty or non-string extends give unknown inheritance.
// A fault of the own file takes nothing from what the overlay says.
type SettingsFile = { root: Json; own?: Json; reads: boolean | null };
async function settingsFile(configRoot: string, file: string): Promise<SettingsFile> {
  let root: Json = {};
  try {
    const text = await readOverlay(configRoot, file);
    if (text === undefined) {
      return { root, reads: true };
    }
    root = mapping(parseSource(settingsLabel(file), text).value);
    const base = readsBy(root.extends);
    const named = base === false && file !== SHARED_FILE ? await readOwnWorkflow(configRoot, file, String(root.extends)) : undefined;
    if (named === undefined || isCompleteDefinition(named.value)) {
      return { root, reads: base };
    }
    return { root, own: mapping(named.value), reads: readsBy(differencesExtend(named.value)) };
  } catch { // Unreadable or invalid YAML. Report unknown inheritance.
    return { root, reads: null };
  }
}

export const workspaceNames = (workspaces: object): string[] => Object.keys(workspaces).filter((name) => WORKSPACE_NAME_PATTERN.test(name)).sort();

export const readsShared = async (configRoot: string, workspace: string): Promise<boolean | null> => (await settingsFile(configRoot, workspace)).reads;

const insertedIn = (root: Json): Json[] => (Array.isArray(root.insert_after) ? root.insert_after : []).map((entry) => mapping(mapping(entry).step));

function statesValue(root: Json, at: string): boolean {
  const keys = at.split('.');
  const field = keys.at(-1)!;
  return Object.hasOwn(keys.slice(0, -1).reduce<Json>((value, key) => mapping(value[key]), root), field)
    || (keys[0] === 'steps' && insertedIn(root).some((step) => step.id === keys[1] && Object.hasOwn(step, field)));
}

// A field counts as the workspace's own when its overlay or the own file under it sets the field.
// When supplying files, keep them in the same order as workspaces.
// Shared draft choices are checked against the saved workspace overlays.
export async function reachOf(
  { choices = {} }: { choices?: Record<string, WorkflowViewChoice> }, workspaces: readonly string[], configRoot: string, files?: readonly SettingsFile[],
): Promise<WorkflowViewReach[]> {
  return Promise.all(workspaces.map(async (name, index) => {
    const { root, own = {}, reads } = files?.[index] ?? await settingsFile(configRoot, name);
    return { workspace: name, reads, own: Object.keys(choices).filter((at) => statesValue(root, at) || statesValue(own, at)) };
  }));
}

function namesIn({ root }: SettingsFile, steps: readonly WorkflowViewStep[]): Array<[WorkflowViewAgent | undefined, unknown]> {
  const bound = mapping(mapping(root.bindings).executors);
  const agent = (executor: unknown): WorkflowViewAgent | undefined => (typeof executor !== 'string' ? undefined
    : agentOf(Object.hasOwn(bound, executor) ? mapping(bound[executor]).handler : steps.find((step) => step.executor === executor)?.executor_handler));
  const patched = Object.entries(mapping(root.steps)).map(([id, patch]) => {
    const own = mapping(patch);
    return { executor: steps.find((step) => step.id === id)?.executor, ...own };
  });
  const { task_check: check, plan_revision: revision } = mapping(root.planning);
  return [
    ...[...insertedIn(root), ...patched].map((step): [WorkflowViewAgent | undefined, unknown] => [agent(step.executor), (step as Json).model]),
    ['claude', mapping(mapping(check).claude).model], ['codex', mapping(mapping(check).codex).model], ['codex', mapping(revision).model],
  ];
}

function placesOf(nodes: readonly WorkflowViewNode[]): string[] {
  const root = nodes.find((node) => node.parent === null);
  return root?.type !== 'group' || root.kind !== 'sequential' ? [] : stepsIn(nodes).filter((step) => step.parent === root.id && step.action_handler === 'implement').map((step) => step.id);
}

export async function formOf(
  workspace: string, view: Pick<Values, 'nodes'> & Partial<Pick<Values, 'planning'>> & { choices?: Record<string, WorkflowViewChoice> }, workspaces: readonly string[], configRoot: string,
  config: ModelSettings & Partial<Pick<Config, 'review'>>,
): Promise<WorkflowViewForm> {
  const steps = allSteps(view);
  const [common, ...files] = await Promise.all([SHARED_FILE, ...workspaces].map((file) => settingsFile(configRoot, file)));
  const reach = workspace !== SHARED_FILE ? undefined : await reachOf(view, workspaces, configRoot, files);
  const named: Array<[WorkflowViewAgent | undefined, unknown]> = [['claude', config.model], ['claude', config.reviewModel], ['codex', config.codexModel], ...[common!, ...files].flatMap((file) => namesIn(file, steps))];
  const models = (agent: WorkflowViewAgent): string[] => [...new Set(named.flatMap(([of, name]) => (of === agent && typeof name === 'string' && modelOrNull(name) !== NOT_SHOWN ? [name] : [])))].sort();
  return {
    models: { claude: models('claude'), codex: models('codex') }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] },
    own_step: config.review === false ? 'reviews_off' : 'runs', own_step_places: placesOf(view.nodes), ...(reach === undefined ? {} : { reach }),
  };
}
