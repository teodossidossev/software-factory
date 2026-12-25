// What the Workflow page's form needs beside the workflow it shows (src/dashboard-workflow.ts). In a
// projection, choices: each value of the form that the file the page changes can set (a workspace's own,
// or the shared settings file where that is shown alone), by its place in that
// file (src/workflow-edit.ts WORKFLOW_VALUE_PATTERN): a model or an effort with the agent that takes
// it, a value of VALUES with the allowed ones, each with whether that file states it and what holds
// without that file. In the page's read, form: the workspace's engine, the
// model names in use and each agent's effort levels, whether and where a step by which Claude reads the
// change can stand, and with the shared settings file which workspaces its values reach. Every name passes the page's filters
// (modelOrNull, plainOrNull); of a model's name they leave out, only a mark goes (markOf).
import { createHmac, randomBytes } from 'node:crypto';
import type { Config } from './config.js';
import {
  modelOrNull, NOT_SHOWN, type WorkflowViewCheckPolicy, type WorkflowViewNode, type WorkflowViewPlanning, type WorkflowViewPolicyValue, type WorkflowViewRevisionPolicy, type WorkflowViewSetting,
  type WorkflowViewStep,
} from './dashboard-workflow.js';
import { MAX_REVISION_ROUNDS, WORKSPACE_NAME_PATTERN } from './registry.js';
import { type ActionBinding, EFFORT_LADDERS, type ExecutorBinding, MODEL_LAUNCHES, type ModelSettings, resolveWorkflowModel, takesModel } from './workflow-agent.js';
import type { WorkflowValue } from './workflow-edit.js';
import { type Path, place } from './workflow-graph.js';
import { OWN_STEP_FINDINGS, PLAN_REVISION_STAGE, TASK_CHECK_EXECUTORS, TASK_CHECK_STAGE, type Template } from './workflow-schema.js';
import { parseSource, readOverlay, settingsLabel, SHARED_BASE, SHARED_FILE } from './workflow-source.js';
import { readWorkspaceEngine, type WorkspaceEngine } from './workspace-engine.js';

export type WorkflowViewAgent = 'claude' | 'codex';
// What holds without the changed file, of the kind that the file holds: the shared file's value (under a
// workspace's own), else the one of workspaces.json (null under the shared file: each workspace has its
// own), else the template's own (default, without a setting), else the one
// of the setting named, else none (null: the agent's own default decides, or the default rule, or no
// rounds are set).
export type WorkflowViewBelow = { value: WorkflowValue | null; from: WorkflowViewPolicyValue['from'] | 'workspaces.json'; setting: string | null };
// agent: the one that takes a model or an effort; values: any other value's allowed ones, in the order
// of the page's buttons; each entry has one of the two. own: whether the workspace's own file states
// the value, a null too (it takes a step's value away, so the setting's holds). mark and below_mark: for
// a model whose name is left out of the answer (NOT_SHOWN), the one that holds and below's, what tells
// it from another such name.
export type WorkflowViewChoice = { agent?: WorkflowViewAgent; values?: WorkflowValue[]; own: boolean; below: WorkflowViewBelow; mark?: string; below_mark?: string };
// One registered workspace's part in the values of the shared settings file: whether its own file lets
// that file take part (SettingsFile's reads), its engine, and the places of the choices shown that its own
// file states, a null too.
export type WorkflowViewReach = { workspace: string; reads: boolean | null; engine: 'classic' | 'workflow'; own: string[] };
// engine: which engine the workspace's next job runs on (of the shared settings file alone: sharedEngine);
// models: the names in use, sorted, under the agent that runs each; efforts: each agent's levels,
// ascending; own_step: whether a workspace's own step (OWN_STEP_HANDLER) runs, or not because the
// reviews are off (SF_REVIEW=off); own_step_places: the IDs of the steps right after which such a step
// can stand (ownStep in src/workflow-graph.ts), in the flow's order, whether one stands there or not;
// reach: with the shared settings file alone, every registered workspace in the list's order.
export type WorkflowViewForm = {
  engine: 'classic' | 'workflow'; models: Record<WorkflowViewAgent, string[]>; efforts: Record<WorkflowViewAgent, string[]>;
  own_step: 'runs' | 'reviews_off'; own_step_places: string[]; reach?: WorkflowViewReach[];
};

// The parts of a projection that hold the values: of the workflow shown, and of the layer under the
// file that is changed, each with its workflow.
type Values = { nodes: readonly WorkflowViewNode[]; planning: WorkflowViewPlanning | null; workflow: Template };

const FIELDS = ['model', 'effort'] as const;
// The allowed values of the fields that are chosen among a few, as the schema checks them, in the order
// of the page's buttons.
const VALUES = {
  enabled: [true, false], executor: TASK_CHECK_EXECUTORS, rounds: Array.from({ length: MAX_REVISION_ROUNDS }, (_, index) => index + 1), findings: OWN_STEP_FINDINGS,
} as const satisfies Record<string, readonly WorkflowValue[]>;
const agentOf = (handler: unknown): WorkflowViewAgent | undefined => (handler === 'claude' || handler === 'codex' ? handler : undefined);
const stepsIn = (nodes: readonly WorkflowViewNode[]): WorkflowViewStep[] => nodes.filter((node) => node.type === 'step');

// A step's bindings in the workflow (undefined when not bound) and whether its launch takes a model:
// what the projection says a file may set on it (overlay_paths) and what can be chosen here.
export function launchOf({ bindings }: Template, step: { executor: string; action: string }): { executor: ExecutorBinding | undefined; action: ActionBinding | undefined; modelled: boolean } {
  const executor = Object.hasOwn(bindings.executors ?? {}, step.executor) ? bindings.executors![step.executor] : undefined;
  const action = Object.hasOwn(bindings.actions ?? {}, step.action) ? bindings.actions![step.action] : undefined;
  return { executor, action, modelled: takesModel(executor, action) };
}

// The settings a launch takes its model and its effort from while no file states them (null: none,
// the agent's own default decides).
export type WorkflowViewLaunchSettings = { model: string | null; effort: string | null };

// Those of an action's launch without a step's values, whatever the action binds: an Implementer turn
// has no effort setting, the Codex gate has Codex's, every other session the review's
// (src/execution/workflow-step-model.ts settingOf, workflow-agent-session.ts resolveAgent).
const factorySettings = ({ handler }: ActionBinding): WorkflowViewLaunchSettings => (
  ['implement', 'fix', 'mr_text'].includes(handler) ? { model: 'SF_MODEL', effort: null }
    : handler === 'codex_gate' ? { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' } : { model: 'SF_REVIEW_MODEL', effort: 'SF_REVIEW_EFFORT' }
);
// The model settings by their own names, so that resolveWorkflowModel answers the name it reads.
const MODEL_NAMES: ModelSettings = { model: 'SF_MODEL', reviewModel: 'SF_REVIEW_MODEL', codexModel: 'SF_CODEX_MODEL' };

// The settings a step's launch takes on each engine: the factory's, but on the new one the model of a
// launch that takes a step's model is that of the model setting its action binds, or none.
export function launchSettingsOf(action: ActionBinding): Record<WorkspaceEngine, WorkflowViewLaunchSettings> {
  const classic = factorySettings(action);
  return { classic, workflow: Object.hasOwn(MODEL_LAUNCHES, action.handler) ? { ...classic, model: resolveWorkflowModel({ model: null }, action, MODEL_NAMES) ?? null } : classic };
}

// A step's value without the changed file: its own in the layer under it, else the setting's its
// launch takes on the new engine, else none. A setting's value that the environment does not give is
// the factory's own, as in the policies.
function stepBelow(step: WorkflowViewStep, under: WorkflowViewStep | undefined, field: (typeof FIELDS)[number], setting: (name: string) => WorkflowViewSetting | undefined): WorkflowViewPolicyValue {
  const literal = under?.[field] ?? null;
  if (literal !== null) {
    return { value: literal, from: under![`${field}_in`] ?? 'default', setting: null };
  }
  const name = step.launch_settings?.workflow[field] ?? null;
  if (name === null) {
    return { value: null, from: 'default', setting: null };
  }
  const row = setting(name);
  return { value: row === undefined || row.value === null ? null : String(row.value), from: row?.source === 'environment' ? 'setting' : 'default', setting: name };
}

// The plan revision's model or effort in the layer under the changed file, as a policy's value: the
// shared file's, else its setting's, else none.
function revisionBelow({ value, source }: WorkflowViewRevisionPolicy['model'], setting: string): WorkflowViewPolicyValue {
  return source === 'shared' ? { value, from: 'shared', setting: null } : { value, from: source === setting ? 'setting' : 'default', setting };
}

// A step's switch without the changed file: the word of a file under it, else at a Simplify step its
// setting's (a step that only the changed file adds too), else the template's, on without one.
function switchBelow({ enabled_setting: setting }: WorkflowViewStep, under: WorkflowViewStep | undefined): WorkflowViewBelow {
  const file = under?.enabled_in ?? null;
  return file !== null || setting === null ? { value: under?.enabled ?? true, from: file ?? 'default', setting: null }
    : { value: setting.value === 'on', from: setting.source === 'environment' ? 'setting' : 'default', setting: setting.name };
}

// What becomes of an own step's findings in that layer, the factory's own (fix) where no file under the
// changed one has the step.
const findingsBelow = (under: WorkflowViewStep | undefined): WorkflowViewBelow => ({ value: under?.findings ?? OWN_STEP_FINDINGS[0], from: under?.findings_in ?? 'default', setting: null });

// The plan check's switch and who checks in that layer; the default rule is no value of the file's.
const checksBelow = ({ enabled, executor }: WorkflowViewCheckPolicy): Record<'enabled' | 'executor', WorkflowViewBelow> => ({
  enabled: { value: enabled.value === 'on', from: enabled.from, setting: null }, executor: { value: executor.value === 'default' ? null : executor.value, from: executor.from, setting: null },
});

// The plan revision's switch or its rounds in that layer, each of the shared file, of workspaces.json
// or nobody's.
const registryBelow = ({ value, source }: WorkflowViewRevisionPolicy['enabled' | 'rounds']): WorkflowViewBelow => (
  { value, from: source === 'shared' || source === 'workspaces.json' ? source : 'default', setting: null }
);

type Json = { [key: string]: unknown };

// Where a workflow has the value of a place in the file; undefined without that step or stage.
function pathIn(workflow: Template, at: string): Path | undefined {
  const [kind, id, ...field] = at.split('.');
  if (kind === 'steps') {
    const step = place(workflow.flow).find(({ node }) => !('children' in node) && node.id === id);
    return step === undefined ? undefined : [...step.path, ...field];
  }
  const index = workflow.planning?.stages.findIndex((stage) => stage.id === id) ?? -1;
  return index < 0 ? undefined : ['planning', 'stages', index, ...field];
}

// What tells a model's name that the page does not show from another one, without saying it: a
// digest under a key that never leaves this process, so nobody can try names against it; undefined
// for a name that is shown, or none. A page open across a restart has marks of two keys and takes
// such a name for a changed one until it reads the workflow again.
const MARK_KEY = randomBytes(32);
const markOf = (name: string | undefined): string | undefined => (name === undefined || modelOrNull(name) !== NOT_SHOWN ? undefined : createHmac('sha256', MARK_KEY).update(name).digest('base64url'));

// The model that holds in a workflow at a place, by its whole name, as a launch resolves it: its own,
// else its setting's, which the action names.
function modelIn(workflow: Template, at: string, action: ActionBinding | undefined, config: ModelSettings): string | undefined {
  const model = pathIn(workflow, at)?.reduce<unknown>((value, key) => (value as Json | undefined)?.[key], workflow) as string | null | undefined;
  return resolveWorkflowModel({ model }, action, config);
}
// The planning's agents as such an action: the setting each takes its model from.
const PLANNING_ACTIONS: Readonly<Record<WorkflowViewAgent, ActionBinding>> = {
  claude: { executor: 'claude', handler: 'planning', settings: { model: 'SF_REVIEW_MODEL' } }, codex: { executor: 'codex', handler: 'planning', settings: { model: 'SF_CODEX_MODEL' } },
};

// The values a person can choose in the workflow shown, by their places, each with whether the
// changed file states it (own, by its path in the workflow) and what the layer under that file gives
// (under); a step has a switch only with optional: true. setting: a setting as it holds for the
// workspace; config: the settings' whole names, for the marks.
export function choicesOf(
  shown: Values, under: Values, own: (path: Path) => boolean, setting: (name: string) => WorkflowViewSetting | undefined, config: ModelSettings,
): Record<string, WorkflowViewChoice> {
  const steps = new Map(stepsIn(under.nodes).map((step) => [step.id, step]));
  // action: what names the setting that gives the model where no file does.
  const rows: Array<{ at: string; of: Pick<WorkflowViewChoice, 'agent' | 'values'>; below: WorkflowViewBelow; action?: ActionBinding | undefined }> = [];
  const chosen = (stage: string, field: keyof typeof VALUES, below: WorkflowViewBelow): void => void rows.push({ at: `${stage}.${field}`, of: { values: [...VALUES[field]] }, below });
  for (const step of stepsIn(shown.nodes)) {
    const agent = step.executor_kind === 'agent' ? agentOf(step.executor_handler) : undefined;
    if (agent !== undefined) {
      const { action, modelled } = launchOf(shown.workflow, step);
      // Its launch takes every effort.
      rows.push(...FIELDS.filter((field) => field === 'effort' || modelled).map((field) => ({ at: `steps.${step.id}.${field}`, of: { agent }, below: stepBelow(step, steps.get(step.id), field, setting), action })));
    }
    if (step.optional) {
      chosen(`steps.${step.id}`, 'enabled', switchBelow(step, steps.get(step.id)));
    }
    if (step.findings !== null) {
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
    const [mark, belowMark] = at.endsWith('.model') ? [shown, under].map(({ workflow }) => markOf(modelIn(workflow, at, action, config))) : [];
    return [at, { ...of, own: path !== undefined && own(path), below, ...(mark === undefined ? {} : { mark }), ...(belowMark === undefined ? {} : { below_mark: belowMark }) }];
  }));
}

const mapping = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {});

// A settings file as it is written, not checked as a workflow (empty: missing or broken), and whether it
// lets the shared settings file take part, as the loader goes by it: a missing one and one that extends
// it do, one that extends a template does not; null for one that cannot be read, is no YAML the loader
// takes or names nothing that it extends.
type SettingsFile = { root: Json; reads: boolean | null };
async function settingsFile(configRoot: string, file: string): Promise<SettingsFile> {
  try {
    const text = await readOverlay(configRoot, file);
    if (text === undefined) {
      return { root: {}, reads: true };
    }
    const root = mapping(parseSource(settingsLabel(file), text).value);
    return { root, reads: root.extends === SHARED_BASE ? true : typeof root.extends === 'string' && root.extends !== '' ? false : null };
  } catch { // a broken file: not known, and the page shows its problem where that workspace is chosen
    return { root: {}, reads: null };
  }
}

// The registered workspaces in the order of the page's list.
export const workspaceNames = (workspaces: object): string[] => Object.keys(workspaces).filter((name) => WORKSPACE_NAME_PATTERN.test(name)).sort();

// Whether a workspace takes the shared settings file (SettingsFile's reads).
export const readsShared = async (configRoot: string, workspace: string): Promise<boolean | null> => (await settingsFile(configRoot, workspace)).reads;

// The engine that the values of the shared settings file are for: the old one when some workspace reads
// that file and every one that does runs on it, else the new one.
function sharedEngine(workspaces: ReadonlyArray<{ reads: boolean | null; engine: WorkspaceEngine }>): WorkspaceEngine {
  const readers = workspaces.filter(({ reads }) => reads === true);
  return readers.length > 0 && readers.every(({ engine }) => engine === 'classic') ? 'classic' : 'workflow';
}

// The engine of a workspace, or of SHARED_FILE (sharedEngine), where no form goes out.
export async function engineOf(workspace: string, workspaces: readonly string[], configRoot: string, stateRoot: string): Promise<WorkspaceEngine> {
  return workspace !== SHARED_FILE ? readWorkspaceEngine(workspace, stateRoot)
    : sharedEngine(await Promise.all(workspaces.map(async (name) => ({ reads: await readsShared(configRoot, name), engine: await readWorkspaceEngine(name, stateRoot) }))));
}

// The steps that a settings file adds, as its entries of insert_after write them.
const insertedIn = (root: Json): Json[] => (Array.isArray(root.insert_after) ? root.insert_after : []).map((entry) => mapping(mapping(entry).step));

// Whether a settings file states the value at a place, a null too: a step's under steps, or in the entry
// of insert_after that adds the step.
function statesValue(root: Json, at: string): boolean {
  const keys = at.split('.');
  const field = keys.at(-1)!;
  return Object.hasOwn(keys.slice(0, -1).reduce<Json>((value, key) => mapping(value[key]), root), field)
    || (keys[0] === 'steps' && insertedIn(root).some((step) => step.id === keys[1] && Object.hasOwn(step, field)));
}

// Every registered workspace's part in the values of the shared settings shown (choices), by its file as
// it is now, whether those are saved or a draft's; files: those files, where they are read already.
export async function reachOf(
  { choices = {} }: { choices?: Record<string, WorkflowViewChoice> }, workspaces: readonly string[], configRoot: string, stateRoot: string, files?: readonly SettingsFile[],
): Promise<WorkflowViewReach[]> {
  return Promise.all(workspaces.map(async (name, index) => {
    const { root, reads } = files?.[index] ?? await settingsFile(configRoot, name);
    return { workspace: name, reads, engine: await readWorkspaceEngine(name, stateRoot), own: Object.keys(choices).filter((at) => statesValue(root, at)) };
  }));
}

// The model names a settings file gives, each with the agent that runs it: the step's executor as
// the file says it, else as in the workflow shown; none from a file that is missing or broken.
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

// The steps after which a workspace's own step can stand (WorkflowViewForm's own_step_places): those that
// implement and stand directly in the job's own sequence.
function placesOf(nodes: readonly WorkflowViewNode[]): string[] {
  const root = nodes.find((node) => node.parent === null);
  return root?.type !== 'group' || root.kind !== 'sequential' ? [] : stepsIn(nodes).filter((step) => step.parent === root.id && step.action_handler === 'implement').map((step) => step.id);
}

// The form's part of the page's read, for a workspace whose workflow is shown (view), or for SHARED_FILE,
// which also gets each workspace's part in the shared values (reach). workspaces: the registered ones,
// whose files' names are in use; stateRoot: where the engines are.
export async function formOf(
  workspace: string, view: { nodes: readonly WorkflowViewNode[]; choices?: Record<string, WorkflowViewChoice> }, workspaces: readonly string[], configRoot: string, stateRoot: string,
  config: ModelSettings & Partial<Pick<Config, 'review'>>,
): Promise<WorkflowViewForm> {
  const steps = stepsIn(view.nodes);
  const [common, ...files] = await Promise.all([SHARED_FILE, ...workspaces].map((file) => settingsFile(configRoot, file)));
  const reach = workspace !== SHARED_FILE ? undefined : await reachOf(view, workspaces, configRoot, stateRoot, files);
  const engine = reach === undefined ? await readWorkspaceEngine(workspace, stateRoot) : sharedEngine(reach);
  const named: Array<[WorkflowViewAgent | undefined, unknown]> = [['claude', config.model], ['claude', config.reviewModel], ['codex', config.codexModel], ...[common!, ...files].flatMap((file) => namesIn(file, steps))];
  const models = (agent: WorkflowViewAgent): string[] => [...new Set(named.flatMap(([of, name]) => (of === agent && typeof name === 'string' && modelOrNull(name) !== NOT_SHOWN ? [name] : [])))].sort();
  return {
    engine, models: { claude: models('claude'), codex: models('codex') }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] },
    own_step: config.review === false ? 'reviews_off' : 'runs', own_step_places: placesOf(view.nodes), ...(reach === undefined ? {} : { reach }),
  };
}
