// Builds the Workflow page's view for reads and edits, and the read of one workflow of the list.
// Copy fields by name to keep shell bodies, credential mappings and raw diagnostics off the page.
// readWorkflowFile alone sends the saved text whole: the bytes that Export gives for an own file, and
// the text of a template.
// Omit diagnostic field paths because an unknown field's key comes from the workflow input.
// Show allowlisted path settings by presence only. Filter model and effort strings by shape.
// The flat node list keeps the page's type check finite.
import { stringify } from 'yaml';
import { type Config, DEFAULT_E2E_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, loadConfig, type SourcedSetting } from './config.js';
import { lastMessagesOf, type MessageHistoryItem } from './dashboard-messages.js';
import { choicesOf, CODEX_LAUNCH_SETTINGS, formOf, launchOf, launchSettingsOf, placesOf, type WorkflowViewChoice, type WorkflowViewForm, type WorkflowViewLaunchSettings, type WorkflowViewPlace, type WorkflowViewReach, workspaceNames } from './dashboard-workflow-choices.js';
import { jobLimitsOf, limitsOf, resolvedCap, type WorkflowViewJobLimits, type WorkflowViewLimits } from './dashboard-workflow-limits.js';
import { landingOf, planningOf } from './dashboard-workflow-planning.js';
import { jobReviewsOf, type WorkflowViewJobReviews } from './dashboard-workflow-reviews.js';
import { definition, stepLines } from './dashboard-workflow-yaml.js';
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import { messageAddress } from './landing-message-parts.js';
import { DEFAULT_QUEUE_MIN_DISK_GB, DEFAULT_QUEUE_MIN_MEMORY_GB, defaultQueueMaxLoad } from './machine-resources.js';
import { shownChatGptList, type SkillList } from './planning-skills.js';
import { Redactor } from './redact.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { type Layer, type LoadedWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { isBackward, isCodex, isCommandTransition, type Path, place, takesSkills } from './workflow-graph.js';
import {
  type Cap, type CapSetting, factoryLimit, type FLOORS, isGroup, type Node, OWN_QUESTION_HANDLER, type OWN_STEP_FINDINGS, OWN_STEP_HANDLER, PATCH_FIELDS, type Predicate, type Status, type Step, TASK_CHECK_STAGE, type Template,
} from './workflow-schema.js';
import { skillMembers } from './skills.js';
import { classifiedWorkflows, type TicketWorkflowChoice, ticketWorkflows } from './ticket-workflows.js';
import type { InsertList } from './workflow-edit.js';
import { digest } from './workflow-overlay.js';
import { questionLine } from './workflow-own.js';
import { asksByFailure, type Reader, readersAfter, readersBefore } from './workflow-readers.js';
import { CLASSIC, isOwnFile, isOwnId, ownFileLabel, readOwnFile, readTemplate, settingsLabel, SHARED_FILE } from './workflow-source.js';
import { screenshotsApply } from './workspace-engine.js';

export type WorkflowViewGroup = { type: 'group'; id: string; kind: 'sequential' | 'parallel'; join: 'all_pass' | null; parent: string | null };

// A job step's null model or effort uses the executor's default if the action binds no setting.
// A planning step inherits the plan check's Claude settings for null or omitted values.
export type WorkflowViewSource = 'step' | 'setting' | 'default' | 'undeclared' | 'task_check';

export type WorkflowViewSettingsFile = 'shared' | 'overlay';
// The page of an own file of differences has two more: own is that file, base the own file that the
// workspace's settings under it extend.
export type WorkflowViewFile = WorkflowViewSettingsFile | 'own' | 'base';
// Where a value comes from: a file, a setting of the environment or the factory.
export type WorkflowViewFrom = WorkflowViewFile | 'setting' | 'default';
export type WorkflowViewFileOf<File = WorkflowViewFile> = (path: Path) => File | null;

export type WorkflowViewStep = {
  type: 'step';
  id: string;
  parent: string;
  origin: 'template' | 'inserted';
  added_in: WorkflowViewSettingsFile | null;
  overlay_paths: string[];
  template_when: string | null;
  executor: string;
  executor_kind: 'agent' | 'command' | 'builtin' | 'human' | null;
  executor_handler: string | null;
  action: string;
  action_handler: string | null;
  // What a question asks, redacted.
  question: string | null;
  action_settings: Array<{ field: string; setting: string }>;
  launch_settings: WorkflowViewLaunchSettings | null;
  model: string | null;
  model_from: WorkflowViewSource;
  model_in: WorkflowViewFile | null;
  effort: string | null;
  effort_from: WorkflowViewSource;
  effort_in: WorkflowViewFile | null;
  when: string | null;
  session: 'fresh' | { resume: string } | null;
  escalate: boolean | null;
  skills: string[];
  skills_from: 'step' | null;
  skills_in: WorkflowViewFile | null;
  principles: string[];
  timeout_ms: number | null;
  budget: { cost_usd: number | null; codex_tokens: number | null } | null;
  optional: boolean;
  enabled: boolean;
  enabled_in: WorkflowViewFile | null;
  enabled_setting: WorkflowViewSetting | null;
  findings: (typeof OWN_STEP_FINDINGS)[number] | null;
  findings_in: WorkflowViewFile | null;
  floor: (typeof FLOORS)[number] | null;
  command: string | null;
  lock: string | null;
  ports: number[];
  // Only on a step of the workspace's own that stands before Implement, also one that is off.
  before_implement?: true;
};
export type WorkflowViewNode = WorkflowViewGroup | WorkflowViewStep;

// Apart from self edges, a transition is backward if its destination starts at or before
// its source ends.
// The resolved cap is the value the next job gets.
export type WorkflowViewTransition = {
  id: string;
  from: string;
  status: Status;
  to: string;
  when: string | null;
  cap: number | { setting: CapSetting } | null;
  resolved_cap: number | null;
  direction: 'forward' | 'backward' | 'self';
  answer: 'accept' | 'say' | 'retry' | 'simplify' | null;
  stop: string | null;
  command: boolean;
};

// For the shared view, a null value from workspaces.json means each workspace decides.
export type WorkflowViewSetting = { name: string; value: string | number | boolean | null; source: 'environment' | 'default' | 'workspaces.json' | null };

// A disabled plan revision loop can keep its round limit for display.
export type WorkflowViewPlanningStage = {
  id: string;
  label: string;
  executors: Array<{ kind: 'agent' | 'command' | 'builtin' | 'human'; handler: string }>;
  user: boolean;
  within: string | null;
  optional: boolean;
  when: string;
  does: string;
  facts: Array<{ label: string; value: string }>;
  settings: Array<{ name: string; readers: string[] }>;
  records: Array<{ name: string; writers: string[] }>;
  loop: { to: string; cap: string; rounds: number | null; enabled: boolean } | null;
  // Set only on task_check.
  policy: WorkflowViewCheckPolicy | null;
  overlay_paths: string[];
  // Set only on plan_revision.
  revision_policy: WorkflowViewRevisionPolicy | null;
  // Set only on approval. Its setting is always null.
  approval_mode: WorkflowViewPolicyValue | null;
  // Set only on request. Its setting is always null.
  planning_source: WorkflowViewPolicyValue | null;
  // The planner lists ChatGPT only when its skills differ from Claude's.
  skills: Array<{ agent: 'claude' | 'codex' | 'chatgpt'; skills_in: WorkflowViewSettingsFile | null } & Pick<WorkflowViewStep, 'skills' | 'skills_from'>>;
};

export type WorkflowViewRevisionSource = WorkflowViewSettingsFile | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';
// A null model or effort leaves the choice to Codex.
// A null value from workspaces.json means each workspace decides.
export type WorkflowViewRevisionPolicy = {
  enabled: { value: boolean | null; source: WorkflowViewRevisionSource };
  executor: { value: 'codex'; source: WorkflowViewRevisionSource };
  rounds: { value: number | null; source: WorkflowViewRevisionSource };
  model: { value: string | null; source: WorkflowViewRevisionSource };
  effort: { value: string | null; source: WorkflowViewRevisionSource };
  force_majors: { value: boolean | null; source: WorkflowViewRevisionSource };
};
// The planning steps include disabled ones, all under task_check.
export type WorkflowViewPlanning = { note: string; stages: WorkflowViewPlanningStage[]; steps?: WorkflowViewStep[] };

// A message's to field names the environment file variable that holds its address.
export type WorkflowViewLanding = { note: string; stages: WorkflowViewPlanningStage[]; messages: Array<{ id: string; to: string; text: string; sample: string; added_in: WorkflowViewSettingsFile }> };

// A null model or effort leaves the choice to the executor.
export type WorkflowViewPolicyValue = { value: string | null; from: WorkflowViewSettingsFile | 'setting' | 'default'; setting: string | null };
// Numeric policy values are strings.
export type WorkflowViewCheckPolicy = {
  enabled: WorkflowViewPolicyValue;
  automatic: WorkflowViewPolicyValue;
  executor: WorkflowViewPolicyValue;
  codex_beside: WorkflowViewPolicyValue | null;
  claude: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue; max_turns: WorkflowViewPolicyValue };
  codex: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue };
  rules_max_bytes: WorkflowViewPolicyValue;
};

export type WorkflowCheckSettings = {
  automatic: { value: boolean; set: boolean };
  codexBeside: { value: 'auto' | 'off'; set: boolean };
  reviewModel: string | undefined;
  reviewEffort: { value: string; set: boolean };
  codexModel: string | undefined;
  codexEffort: string | undefined;
  maxTurns: { value: number; set: boolean };
  rulesMaxBytes: { value: number; set: boolean };
};

export type WorkflowViewConfig = Pick<Config,
  | 'model' | 'maxTurns' | 'turnLimitContinues' | 'fixSession' | 'maxIterations' | 'reviewModel' | 'reviewEffort' | 'reviewMaxTurns' | 'codexModel' | 'codexEffort'
  | 'gateTimeoutMs' | 'gateMaxTokens' | 'gateMaxRounds' | 'testTimeoutMs' | 'testLane' | 'e2eTimeoutMs' | 'handoff' | 'taskCheckAuto' | 'taskCheckMaxTurns'
  | 'taskCheckCodex' | 'rulesMaxBytes' | 'maxJobs' | 'queueMaxLoad' | 'queueMinMemoryGb' | 'queueMinDiskGb' | 'toolStallMin' | 'sources'>
  & Partial<Pick<Config, 'review' | 'simplify' | 'quickFixMaxLines' | 'quickFixMaxFiles' | 'claudeReview' | 'gateLevel' | 'gateFullPaths' | 'sensitivePaths' | 'gate'>>;

// Without Config.sources, no setting is marked as coming from the environment.
export function workflowCheckSettings(config: Pick<Config, 'taskCheckAuto' | 'taskCheckCodex' | 'reviewModel' | 'reviewEffort' | 'codexModel' | 'codexEffort' | 'taskCheckMaxTurns' | 'rulesMaxBytes' | 'sources'>): WorkflowCheckSettings {
  const set = (name: SourcedSetting): boolean => config.sources?.[name] === 'environment';
  return {
    automatic: { value: config.taskCheckAuto, set: set('SF_TASK_CHECK_AUTO') }, codexBeside: { value: config.taskCheckCodex ?? 'off', set: set('SF_TASK_CHECK_CODEX') },
    reviewModel: config.reviewModel, reviewEffort: { value: config.reviewEffort ?? 'high', set: set('SF_REVIEW_EFFORT') }, codexModel: config.codexModel, codexEffort: config.codexEffort,
    maxTurns: { value: config.taskCheckMaxTurns, set: set('SF_TASK_CHECK_MAX_TURNS') }, rulesMaxBytes: { value: config.rulesMaxBytes, set: set('SF_RULES_MAX_BYTES') },
  };
}

export type WorkflowViewDiagnostic = { message: string; file: string | null; line: number | null; column: number | null; problems: number };

// YAML line ranges are one-based and inclusive.
// Check and Save return the workspaces affected by a shared draft in selection.reach.
// The page's GET returns the reach of saved shared settings in form.reach.
// own_step_places lists the places where the settings can take a step more. The page of one workflow,
// which changes nothing, has none.
// own_file is the label of the workspace's own workflow when its settings extend one.
// Only the page of one workflow has the next two: differences when its file holds only differences, and
// base_id, the ID of the own file that the settings under it extend.
export type WorkflowViewSelection =
  | {
    workspace: string; state: 'ok'; template_id: string; schema_version: 1; overlay: boolean; shared: boolean; own_file?: string; differences?: true; base_id?: string; description?: string;
    planning: WorkflowViewPlanning | null; landing?: WorkflowViewLanding;
    nodes: WorkflowViewNode[]; own_step_places?: WorkflowViewPlace[]; transitions: WorkflowViewTransition[]; limits: WorkflowViewLimits; job_limits: WorkflowViewJobLimits;
    job_reviews: WorkflowViewJobReviews; settings: WorkflowViewSetting[];
    yaml: string; lines: Record<string, { start: number; end: number }>;
    choices?: Record<string, WorkflowViewChoice>;
    reach?: WorkflowViewReach[];
  }
  | { workspace: string; state: 'invalid'; diagnostic: WorkflowViewDiagnostic };

// Addresses show whether a name has a usable HTTPS address.
// An empty message history means no attempts. An absent history can mean the read failed.
// A null Codex profile can mean a top-level setting or an unset value.
export type WorkflowViewPayload = {
  workspaces: string[]; selection: WorkflowViewSelection | null; can_edit_overlay: boolean; form?: WorkflowViewForm; addresses?: Record<string, boolean>; last_messages?: Record<string, MessageHistoryItem[]>;
  ticket_workflows?: TicketWorkflowChoice[] | null;
  codex_defaults?: { model: { value: string | null; profile: string | null }; effort: { value: string | null; profile: string | null } };
};

const INVALID = 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.';
const SHARED_INVALID = 'The shared settings do not pass their checks. Run sf workflow validate with a workspace that reads them for the details.';
const UNLOADED = 'The workflow could not be loaded.';
const TEMPLATE_LABEL = /^[a-z][a-z0-9_-]*\.yaml$/;
// Use plain names for free text to hide values with path separators.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const NOT_SHOWN = '<may be a path: not shown>';

// Allow provider/model IDs while screening out drive prefixes and deeper paths.
const MODEL_ID = /^(?![A-Za-z]:)[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)?(?:\[[A-Za-z0-9._-]+\])?$/;

const shown = (pattern: RegExp) => (value: string | null | undefined): string | null | undefined =>
  (typeof value === 'string' && !pattern.test(value) ? NOT_SHOWN : value);
export const plainOrNull = shown(PLAIN_NAME);
export const modelOrNull = shown(MODEL_ID);

function sourceOf(step: Step, field: 'model' | 'effort', workflow: Template): WorkflowViewSource {
  if (typeof step[field] === 'string') {
    return 'step';
  }
  const settings = workflow.bindings.actions?.[step.action]?.settings;
  if (settings !== undefined && Object.hasOwn(settings, field)) {
    return 'setting';
  }
  return step[field] === null ? 'default' : 'undeclared';
}

export function conditionText(predicate: Predicate): string {
  if ('fact' in predicate) {
    return `${predicate.fact} = ${String(predicate.equals)}`;
  }
  if ('result' in predicate) {
    return `${predicate.result} is ${predicate.status}${predicate.blocking_severity === undefined ? '' : ` (blocking ${predicate.blocking_severity})`}`;
  }
  if ('all' in predicate) {
    return predicate.all.length === 0 ? 'always' : `(${predicate.all.map(conditionText).join(' and ')})`;
  }
  if ('any' in predicate) {
    return predicate.any.length === 0 ? 'never' : `(${predicate.any.map(conditionText).join(' or ')})`;
  }
  const inner = conditionText(predicate.not);
  return inner.startsWith('(') ? `not ${inner}` : `not (${inner})`;
}

export function predicateCopy(value: Predicate): Predicate {
  if ('fact' in value) {
    return { fact: value.fact, equals: value.equals };
  }
  if ('result' in value) {
    return { result: value.result, status: value.status, ...(value.blocking_severity !== undefined ? { blocking_severity: value.blocking_severity } : {}) };
  }
  if ('all' in value) {
    return { all: value.all.map(predicateCopy) };
  }
  if ('any' in value) {
    return { any: value.any.map(predicateCopy) };
  }
  return { not: predicateCopy(value.not) };
}

export const sessionCopy = (value: NonNullable<Step['session']>): 'fresh' | { resume: string } => (value === 'fresh' ? 'fresh' : { resume: value.resume });
export const budgetCopy = (value: NonNullable<Step['budget']>): { cost_usd: number | null; codex_tokens: number | null } => ({ cost_usd: value.cost_usd ?? null, codex_tokens: value.codex_tokens ?? null });

type PatchField = (typeof PATCH_FIELDS)[number];
const NOT_AGENT_ONLY: Readonly<Partial<Record<PatchField, string>>> = { model: 'null', effort: 'null', session: 'fresh', escalate: 'false' };
const asks = (step: Step, handler: string | undefined): step is Step & { text: string } => handler === OWN_QUESTION_HANDLER && typeof step.text === 'string';

// The fields that a file can change on a step of its base that reads before Implement.
const READER_FIELDS = ['executor', 'action', 'model', 'effort', 'timeout_ms', 'skills', 'findings'] as const satisfies readonly PatchField[];

// early: the step reads before Implement. list: the list whose entry inserts it.
function overlayPaths(step: Step, kind: WorkflowViewStep['executor_kind'], origin: WorkflowViewStep['origin'], modelled: boolean, handler: string | undefined, early: boolean, list: InsertList): string[] {
  if (asks(step, handler)) {
    return [`steps.${step.id}.when`, ...(step.optional === true ? [`steps.${step.id}.enabled`] : [])];
  }
  if (origin === 'inserted') {
    return [`${list}[].step`];
  }
  if (early) {
    return [...READER_FIELDS, ...(step.optional === true ? ['enabled'] : [])].map((field) => `steps.${step.id}.${field}`);
  }
  // The page omits hooks. Only steps whose action uses the skill handler accept findings.
  return PATCH_FIELDS.filter((field) => field !== 'hooks' && field !== 'findings' && ((field !== 'title' && field !== 'template') || handler === 'mr_text') && (field === 'enabled' ? step.optional === true : field === 'command' || field === 'lock' || field === 'ports' ? kind === 'command' : true))
    .map((field) => {
      const only = kind === null || (kind === 'agent' && (field !== 'model' || modelled)) ? undefined : NOT_AGENT_ONLY[field];
      return `steps.${step.id}.${field}${only === undefined ? '' : ` (${only} only)`}`;
    });
}

function stepsOf(node: Node, into = new Map<string, Step>()): Map<string, Step> {
  if (!isGroup(node)) {
    if (!into.has(node.id)) {
      into.set(node.id, node);
    }
    return into;
  }
  for (const child of node.children) {
    stepsOf(child, into);
  }
  return into;
}

// Without a template layer, treat every step as part of the template. fileOf gives the file of a step's
// value, settingsFile that of a step itself and of the planning, which name the settings files alone.
// listOf gives the list of the file that an inserted step comes from.
type Projected = { workflow: Template; template: ReadonlyMap<string, Step> | undefined; fileOf: WorkflowViewFileOf; settingsFile: WorkflowViewFileOf<WorkflowViewSettingsFile>; listOf: (path: Path) => InsertList; simplify: WorkflowViewSetting };

// The commands and the questions among the steps beside Implement, each with the list of its side. The
// page changes and removes a reader alone, so for these it has no file, no choices and that one place,
// also for one of the template.
function byHand(workflow: Template): ReadonlyMap<Step, InsertList> {
  const placed = (row: readonly Reader[], list: InsertList) => row.filter(asksByFailure).map(({ step }): [Step, InsertList] => [step, list]);
  return new Map([...placed(readersBefore(workflow), 'insert_before'), ...placed(readersAfter(workflow).readers, 'insert_after')]);
}

// Every planning step reads by its skills, also one of Codex without a binding.
const skillsOf = (value: Step, path: Path, { workflow, fileOf }: Projected): Pick<WorkflowViewStep, 'skills' | 'skills_from' | 'skills_in'> => (
  value.skills === undefined || (path[0] !== 'planning' && !takesSkills(workflow, value)) ? { skills: [], skills_from: null, skills_in: null } : { skills: [...value.skills], skills_from: 'step', skills_in: fileOf([...path, 'skills']) });

function stepView(value: Step, path: Path, parent: string, projected: Projected): WorkflowViewStep {
  const { workflow, template, fileOf, settingsFile } = projected;
  const ownIn = (field: 'model' | 'effort'): WorkflowViewFile | null => (typeof value[field] === 'string' ? fileOf([...path, field]) : null);
  const { executor, action, modelled } = launchOf(workflow, value, path[0] === 'planning');
  const kind = executor?.kind ?? null;
  const origin = template === undefined || template.has(value.id) ? 'template' : 'inserted';
  const templateStep = template === undefined ? value : template.get(value.id);
  // A last review's skill list overrides the workspace's last_review_skill.
  const listedReview = action?.handler === 'last_review' && value.skills !== undefined;
  const setting = action?.handler === 'simplify' ? projected.simplify : null;
  const reads = action?.handler === OWN_STEP_HANDLER;
  // Codex takes its own settings and none of the action's binding, which may be Claude's.
  const codexReads = reads && isCodex(executor);
  const early = readersBefore(workflow).some(({ step }) => step === value);
  const typed = byHand(workflow).get(value);
  return {
    type: 'step', id: value.id, parent, origin, added_in: typed !== undefined ? null : settingsFile(path),
    overlay_paths: typed !== undefined ? [`${typed}[].step`] : overlayPaths(value, kind, origin, modelled, action?.handler, early, projected.listOf(path)),
    template_when: templateStep?.when === undefined ? null : conditionText(templateStep.when),
    executor: value.executor, executor_kind: kind, executor_handler: executor?.handler ?? null, action: value.action, action_handler: action?.handler ?? null,
    question: asks(value, action?.handler) ? questionLine(value.text,new Redactor({ cwd: '' })) : null,
    action_settings: codexReads ? [] : Object.entries(action?.settings ?? {}).filter(([field]) => !(listedReview && field === 'skill')).map(([field, setting]) => ({ field: plainOrNull(field)!, setting: plainOrNull(setting)! })),
    launch_settings: kind !== 'agent' || action === undefined ? null : codexReads ? CODEX_LAUNCH_SETTINGS : launchSettingsOf(action),
    model: modelOrNull(value.model) ?? null, model_from: sourceOf(value, 'model', workflow), model_in: ownIn('model'),
    effort: plainOrNull(value.effort) ?? null, effort_from: sourceOf(value, 'effort', workflow), effort_in: ownIn('effort'), when: value.when === undefined ? null : conditionText(value.when),
    session: value.session === undefined ? null : sessionCopy(value.session), escalate: value.escalate ?? null,
    ...skillsOf(value, path, projected), principles: [...(value.principles ?? [])], timeout_ms: value.timeout_ms ?? null,
    budget: value.budget === undefined ? null : budgetCopy(value.budget),
    optional: value.optional ?? false, enabled: value.enabled ?? (setting === null || setting.value === 'on'), enabled_in: fileOf([...path, 'enabled']), enabled_setting: setting,
    findings: reads ? value.findings ?? 'fix' : null, findings_in: reads ? fileOf([...path, 'findings']) : null,
    floor: value.floor ?? null, command: value.command ?? null, lock: plainOrNull(value.lock) ?? null, ports: [...(value.ports ?? [])],
    ...(early ? { before_implement: true } : {}),
  };
}

// A Claude step inherits null or omitted model and effort values from the plan check's Claude, a Codex
// step from the factory's Codex settings. Both bypass the action's launch settings.
function planningWithSteps(planning: WorkflowViewPlanning, projected: Projected): WorkflowViewPlanning {
  const claude = planning.stages.find(({ id }) => id === TASK_CHECK_STAGE)?.policy?.claude;
  const steps = (projected.workflow.planning?.steps ?? []).map((value, index): WorkflowViewStep => {
    const view: WorkflowViewStep = { ...stepView(value, ['planning', 'steps', index], TASK_CHECK_STAGE, projected), action_settings: [], launch_settings: null };
    if (view.executor_handler === 'codex') {
      return { ...view, launch_settings: CODEX_LAUNCH_SETTINGS };
    }
    return {
      ...view,
      ...(typeof value.model === 'string' ? {} : { model: claude?.model.value ?? null, model_from: 'task_check' }),
      ...(typeof value.effort === 'string' ? {} : { effort: claude?.effort.value ?? null, effort_from: 'task_check' }),
    };
  });
  return steps.length === 0 ? planning : { ...planning, steps };
}

function nodesOf(node: Node, path: Path, parent: string | null, projected: Projected, into: WorkflowViewNode[] = []): WorkflowViewNode[] {
  if (!isGroup(node)) {
    into.push(stepView(node, path, parent ?? '', projected));
    return into;
  }
  into.push({ type: 'group', id: node.id, kind: node.kind, join: node.kind === 'parallel' ? node.join : null, parent });
  node.children.forEach((child, index) => nodesOf(child, [...path, 'children', index], node.id, projected, into));
  return into;
}

// The view uses null for both an omitted cap and an explicit null cap.
const capCopy = (value: Cap | null | undefined): WorkflowViewTransition['cap'] => (value === undefined || value === null ? null : typeof value === 'number' ? value : { setting: value.setting });

// A fact counts under any only if every branch requires it.
function requiredFacts(predicate: Predicate): string[] {
  if ('fact' in predicate) {
    return predicate.equals === true ? [predicate.fact] : [];
  }
  if ('all' in predicate) {
    return predicate.all.flatMap(requiredFacts);
  }
  if (!('any' in predicate) || predicate.any.length === 0) {
    return [];
  }
  const [first, ...rest] = predicate.any.map(requiredFacts);
  return first!.filter((fact) => rest.every((part) => part.includes(fact)));
}

const ANSWERS: Readonly<Record<string, NonNullable<WorkflowViewTransition['answer']>>> = { command_accept: 'accept', command_say: 'say', command_retry: 'retry', command_simplify: 'simplify' };
const STOP_CODES: ReadonlySet<string> = new Set(['escalated', 'gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'simplify_offered',
  'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable', 'mr_conflict']);

// An answer or stop is shown only when the condition requires exactly one of its kind.
function answerOf(when: Predicate | undefined): Pick<WorkflowViewTransition, 'answer' | 'stop'> {
  const facts = new Set(when === undefined ? [] : requiredFacts(when));
  const answers = [...facts].filter((fact) => Object.hasOwn(ANSWERS, fact));
  const stops = [...facts].filter((fact) => STOP_CODES.has(fact));
  return { answer: answers.length === 1 ? ANSWERS[answers[0]!]! : null, stop: stops.length === 1 ? stops[0]! : null };
}

function transitionsOf(workflow: Template, limits: WorkflowViewJobLimits): WorkflowViewTransition[] {
  const placed = new Map(place(workflow.flow).map((entry) => [entry.node.id, entry]));
  return (workflow.transitions ?? []).map((edge): WorkflowViewTransition => {
    const from = placed.get(edge.from.node);
    const to = placed.get(edge.to);
    const direction = edge.from.node === edge.to ? 'self' : from !== undefined && to !== undefined && isBackward(from, to) ? 'backward' : 'forward';
    return {
      id: edge.id, from: edge.from.node, status: edge.from.status, to: edge.to, when: edge.when === undefined ? null : conditionText(edge.when), cap: capCopy(edge.cap),
      resolved_cap: resolvedCap(edge.cap, limits), direction, ...answerOf(edge.when), command: isCommandTransition(edge),
    };
  });
}

type SettingValue = WorkflowViewSetting['value'];
type Resolved = Omit<WorkflowViewSetting, 'name'>;

// PRESENCE hides paths and review settings by showing only whether they are set.
// The effective review policy is in job_reviews.
const PRESENCE = Symbol('presence');
const CONFIG_VALUES: Readonly<Record<SourcedSetting, ((config: WorkflowViewConfig) => SettingValue) | typeof PRESENCE>> = {
  SF_MODEL: (config) => modelOrNull(config.model) ?? null,
  SF_MAX_TURNS: (config) => config.maxTurns,
  SF_TURN_LIMIT_CONTINUES: (config) => config.turnLimitContinues,
  SF_FIX_SESSION: (config) => config.fixSession ?? 'resume',
  SF_MAX_ITERATIONS: (config) => config.maxIterations,
  SF_REVIEW_MODEL: (config) => modelOrNull(config.reviewModel) ?? null,
  SF_REVIEW_EFFORT: (config) => plainOrNull(config.reviewEffort ?? 'high') ?? null,
  SF_REVIEW_MAX_TURNS: (config) => config.reviewMaxTurns,
  SF_CODEX_MODEL: (config) => modelOrNull(config.codexModel) ?? null,
  SF_CODEX_EFFORT: (config) => plainOrNull(config.codexEffort) ?? null,
  SF_GATE_TIMEOUT_MS: (config) => config.gateTimeoutMs,
  SF_GATE_MAX_TOKENS: (config) => config.gateMaxTokens,
  SF_GATE_MAX_ROUNDS: (config) => config.gateMaxRounds,
  SF_TEST_TIMEOUT_MS: (config) => config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
  SF_TEST_LANE: (config) => (config.testLane === false ? 'off' : 'on'),
  SF_E2E_TIMEOUT_MS: (config) => config.e2eTimeoutMs ?? DEFAULT_E2E_TIMEOUT_MS,
  SF_HANDOFF: (config) => config.handoff,
  SF_TASK_CHECK_AUTO: (config) => (config.taskCheckAuto ? 'on' : 'off'),
  SF_TASK_CHECK_MAX_TURNS: (config) => config.taskCheckMaxTurns,
  SF_TASK_CHECK_CODEX: (config) => config.taskCheckCodex ?? 'off',
  SF_RULES_MAX_BYTES: (config) => config.rulesMaxBytes,
  SF_PLANNING_DIR: PRESENCE,
  SF_MAX_JOBS: (config) => config.maxJobs,
  SF_QUEUE_MAX_LOAD: (config) => config.queueMaxLoad ?? defaultQueueMaxLoad(),
  SF_QUEUE_MIN_MEMORY_GB: (config) => config.queueMinMemoryGb ?? DEFAULT_QUEUE_MIN_MEMORY_GB,
  SF_QUEUE_MIN_DISK_GB: (config) => config.queueMinDiskGb ?? DEFAULT_QUEUE_MIN_DISK_GB,
  SF_DASHBOARD_CHROME: PRESENCE,
  SF_SIMPLIFY: (config) => (config.simplify === true ? 'on' : 'off'),
  SF_QUICK_FIX_MAX_LINES: (config) => factoryLimit('quick_fix_max_lines', config),
  SF_QUICK_FIX_MAX_FILES: (config) => factoryLimit('quick_fix_max_files', config),
  SF_TOOL_STALL_MIN: (config) => factoryLimit('tool_stall_minutes', config),
  SF_CLAUDE_REVIEW: PRESENCE, SF_GATE_LEVEL: PRESENCE, SF_GATE_FULL_PATHS: PRESENCE, SF_SENSITIVE_PATHS: PRESENCE,
};

const own = <T extends string | number | boolean>(value: T | undefined, fallback: SettingValue): Resolved => (value === undefined ? { value: fallback, source: 'default' } : { value, source: 'workspaces.json' });
const presence = (value: string | undefined): Resolved => (value === undefined ? { value: 'not set', source: 'default' } : { value: 'set', source: 'workspaces.json' });
const REGISTRY_VALUES: Readonly<Record<string, (entry: WorkspaceEntry, config: WorkflowViewConfig) => Resolved>> = {
  'plan_revision.rounds': (entry) => (entry.plan_revision === undefined ? { value: null, source: null } : { value: entry.plan_revision.rounds, source: 'workspaces.json' }),
  'plan_revision.force_majors': (entry) => (entry.plan_revision === undefined ? { value: null, source: null } : own(entry.plan_revision.force_majors, false)),
  auto_queue: (entry) => own(entry.auto_queue, false),
  auto_land: (entry) => own(entry.auto_land, false),
  test_command: (entry) => presence(entry.test_command),
  auto_planner: (entry) => own(entry.auto_planner, false),
  issue_import: (entry) => (entry.issue_import === undefined ? { value: 'off', source: 'default' } : { value: entry.issue_import.on ? 'on' : 'off', source: 'workspaces.json' }),
  test_merged: (entry) => own(entry.test_merged, false),
  e2e_ports: (entry) => (entry.e2e_ports === undefined ? { value: null, source: 'default' } : { value: entry.e2e_ports.join(', '), source: 'workspaces.json' }),
  last_review_skill: (entry) => presence(entry.last_review_skill),
  handoff: (entry, config) => (entry.handoff === undefined ? { value: config.handoff, source: config.sources?.SF_HANDOFF ?? null } : { value: entry.handoff, source: 'workspaces.json' }),
};

function settingOf(name: string, entry: WorkspaceEntry | undefined, config: WorkflowViewConfig): WorkflowViewSetting | undefined {
  if (Object.hasOwn(CONFIG_VALUES, name)) {
    const source = config.sources?.[name as SourcedSetting] ?? null;
    const read = CONFIG_VALUES[name as SourcedSetting];
    return { name, value: read === PRESENCE ? (source === null ? null : source === 'environment' ? 'set' : 'not set') : read(config), source };
  }
  return !Object.hasOwn(REGISTRY_VALUES, name) ? undefined : { name, ...(entry === undefined ? { value: null, source: 'workspaces.json' } : REGISTRY_VALUES[name]!(entry, config)) };
}

function settingsOf(workflow: Template, nodes: readonly WorkflowViewNode[], entry: WorkspaceEntry | undefined, config: WorkflowViewConfig): WorkflowViewSetting[] {
  const names = [
    ...[...workflow.planning?.stages ?? [], ...workflow.landing?.stages ?? []].flatMap((stage) => (stage.settings ?? []).map((setting) => setting.name)),
    ...Object.values(workflow.bindings.actions ?? {}).flatMap((action) => Object.values(action.settings ?? {})),
    ...(workflow.transitions ?? []).flatMap((edge) => (edge.cap !== undefined && edge.cap !== null && typeof edge.cap !== 'number' ? [edge.cap.setting] : [])),
    ...nodes.flatMap((node) => (node.type === 'step' && node.launch_settings !== null ? [node.launch_settings.model, node.launch_settings.effort] : [])).filter((name) => name !== null),
  ];
  return [...new Set(names)].map((name) => settingOf(name, entry, config)).filter((row): row is WorkflowViewSetting => row !== undefined);
}

function diagnosticOf(error: unknown, workspace: string): WorkflowViewDiagnostic {
  if (!(error instanceof WorkflowError)) {
    return { message: UNLOADED, file: null, line: null, column: null, problems: 1 };
  }
  const first = error.diagnostics[0];
  const shown = (label: string): boolean => [settingsLabel(workspace), settingsLabel(SHARED_FILE)].includes(label) || isOwnFile(label, workspace) || TEMPLATE_LABEL.test(label);
  const file = first !== undefined && shown(first.file) ? first.file : null;
  return { message: workspace === SHARED_FILE ? SHARED_INVALID : INVALID, file, line: first?.line ?? null, column: first?.column ?? null, problems: Math.max(1, error.diagnostics.length) };
}

export type WorkflowViewProjection = Extract<WorkflowViewSelection, { state: 'ok' }>;

const settingsFileOf = (loaded: LoadedWorkflow, setIn = loaded.setIn): WorkflowViewFileOf<WorkflowViewSettingsFile> => (path) => {
  const label = setIn?.(path);
  return label === undefined ? null : label === loaded.shared ? 'shared' : label === loaded.overlay ? 'overlay' : null;
};

// The files of the page of an own file of differences.
function pageFileOf(loaded: LoadedWorkflow): WorkflowViewFileOf {
  const { template: own, base } = loaded;
  const settingsFile = settingsFileOf(loaded);
  return (path) => {
    const label = loaded.setIn?.(path);
    return label === own ? 'own' : base !== undefined && label === base.label ? (base.wrote(path) ? 'base' : null) : settingsFile(path);
  };
}
// complete is true too for a file that starts from a default that is a complete definition.
const holdsDifferences = ({ own, complete, base }: LoadedWorkflow): boolean => own === true && (complete !== true || base !== undefined);

// Filter capture nodes after projection so the remaining nodes keep their settings paths.
// YAML and settings can use the pruned workflow directly.
const CAPTURE = 'dashboard_screenshots';
const isCapture = (node: WorkflowViewNode): boolean => node.type === 'step' && node.action_handler === CAPTURE;
function withoutCapture(workflow: Template): Template {
  const kept = (node: Node): boolean => isGroup(node) || launchOf(workflow, node).action?.handler !== CAPTURE;
  const pruned = <T extends Node>(node: T): T => (isGroup(node) ? { ...node, children: node.children.filter(kept).map(pruned) } : node);
  const actions = Object.fromEntries(Object.entries(workflow.bindings.actions ?? {}).filter(([, action]) => action.handler !== CAPTURE));
  return { ...workflow, flow: pruned(workflow.flow), bindings: { ...workflow.bindings, actions } };
}

const changedIn = (workspace: string): { changed: WorkflowViewSettingsFile; below: readonly Layer[] } => (workspace === SHARED_FILE ? { changed: 'shared', below: ['template'] } : { changed: 'overlay', below: ['template', 'shared', 'own'] });

// Pass no registry entry for the shared view. For workspace views, pass ChatGPT's planner skills
// from the shared view, falling back to classic.yaml if the shared view fails to load.
// fileOf is only for the page of one workflow.
export function projectWorkflowView(
  workspace: string, loaded: LoadedWorkflow, entry: WorkspaceEntry | undefined, config: WorkflowViewConfig, chatGpt?: SkillList, fileOf?: WorkflowViewFileOf,
): WorkflowViewProjection {
  const { workflow } = loaded;
  const settingsFile = settingsFileOf(loaded);
  const valueFile = fileOf ?? settingsFile;
  const captures = screenshotsApply({ name: workspace, ...(entry?.product === undefined ? {} : { product: entry.product }) });
  const drawn = captures ? workflow : withoutCapture(workflow);
  const { changed, below } = changedIn(workspace);
  const layers = loaded.layers();
  const templateLayer = layers.find((layer) => layer.layer === 'template');
  const jobLimits = jobLimitsOf(loaded, config, valueFile);
  const edges = transitionsOf(workflow, jobLimits);
  const shownLimits = limitsOf(workflow.limits);
  const yaml = stringify(definition(drawn, edges, shownLimits), { indent: 2, lineWidth: 0 });
  // A diagnostic at an inserted step names the place of its entry.
  const listOf = (path: Path): InsertList => (layers.at(-1)?.cite(path, '').path.startsWith('insert_before.') === true ? 'insert_before' : 'insert_after');
  const projected: Projected = { workflow, template: templateLayer === undefined ? undefined : stepsOf(templateLayer.workflow.flow), fileOf: valueFile, settingsFile, listOf, simplify: settingOf('SF_SIMPLIFY', entry, config)! };
  const valuesOf = (of: Projected): Pick<WorkflowViewProjection, 'nodes' | 'planning'> => ({
    planning: of.workflow.planning === undefined ? null : planningWithSteps(planningOf(of.workflow.planning, entry, workflowCheckSettings(config), of.settingsFile, chatGpt), of),
    nodes: nodesOf(of.workflow.flow, ['flow'], null, of).filter((node) => captures || !isCapture(node)),
  });
  const values = valuesOf(projected);
  const under = layers.findLast(({ layer }) => below.includes(layer));
  const underFile = settingsFileOf(loaded, under?.setIn);
  const typed = new Set([...byHand(workflow).keys()].map(({ id }) => id));
  const choices = under === undefined ? undefined : choicesOf(
    { ...values, nodes: values.nodes.filter(({ id }) => !typed.has(id)), workflow }, { ...valuesOf({ ...projected, workflow: under.workflow, fileOf: underFile, settingsFile: underFile }), workflow: under.workflow },
    (path) => settingsFile(path) === changed, (name) => settingOf(name, entry, config), config,
  );
  const landing = landingOf(workflow.landing, entry, settingsFile);
  return {
    workspace, state: 'ok', template_id: workflow.id, schema_version: workflow.schema_version, overlay: loaded.overlay !== undefined, shared: loaded.shared !== undefined, ...(loaded.own === true ? { own_file: loaded.template } : {}), ...(workflow.description === undefined ? {} : { description: workflow.description }),
    ...values, own_step_places: placesOf(workflow, config.review !== false), ...(landing === undefined ? {} : { landing }), transitions: edges, limits: shownLimits, job_limits: jobLimits, job_reviews: jobReviewsOf(loaded, config, valueFile), settings: settingsOf(drawn, [...values.nodes, ...values.planning?.steps ?? []], entry, config), yaml, lines: stepLines(yaml), ...(choices === undefined ? {} : { choices }),
  };
}

export async function selection(workspace: string, configRoot: string, entry: WorkspaceEntry | undefined, config: WorkflowViewConfig): Promise<WorkflowViewSelection> {
  let loaded: LoadedWorkflow;
  try {
    loaded = await loadWorkflow(entry && workspace, configRoot, undefined, undefined, entry && { rounds: entry.plan_revision?.rounds }, () => skillMembers());
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      // Log only the error kind because the message can contain the workflow input.
      console.error(`warning: the workflow of ${workspace} could not be loaded (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : 'unknown error')}).`);
    }
    return { workspace, state: 'invalid', diagnostic: diagnosticOf(error, workspace) };
  }
  return projectWorkflowView(workspace, loaded, entry, config, entry && await shownChatGptList(configRoot));
}

// Omit history on read failure so the page can distinguish it from zero attempts.
async function messageFacts(view: WorkflowViewSelection, jobs: JobStore | undefined): Promise<Pick<WorkflowViewPayload, 'addresses' | 'last_messages'>> {
  const messages = view.state === 'ok' ? view.landing?.messages ?? [] : [];
  if (messages.length === 0) {
    return {};
  }
  const names = [...new Set(messages.map(({ to }) => to))];
  const addresses = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await messageAddress(name) !== undefined] as const)));
  const last = jobs === undefined ? undefined : await lastMessagesOf(jobs, view.workspace, messages.map(({ id }) => id)).catch((error: unknown) => {
    console.error(`warning: the archived jobs of ${view.workspace} could not be listed for the last messages (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    return undefined;
  });
  return { addresses, ...(last === undefined ? {} : { last_messages: last }) };
}

export const PREFERRED_WORKSPACE = 'software-factory';

export async function readWorkflowView(workspace?: string, configRoot: string = configDir(), canEdit = false, config?: WorkflowViewConfig, jobs?: JobStore): Promise<WorkflowViewPayload | undefined> {
  const all = workspace === SHARED_FILE;
  if (workspace !== undefined && !all && !WORKSPACE_NAME_PATTERN.test(workspace)) {
    return undefined;
  }
  const registry = await loadRegistry(configRoot);
  const names = workspaceNames(registry.workspaces);
  if (workspace !== undefined && !(all ? names.length > 0 : names.includes(workspace))) {
    return undefined;
  }
  const chosen = workspace ?? (names.includes(PREFERRED_WORKSPACE) ? PREFERRED_WORKSPACE : names[0]);
  if (chosen === undefined) {
    return { workspaces: names, selection: null, can_edit_overlay: canEdit };
  }
  const settings = config ?? loadConfig();
  const [view, offered] = await Promise.all([
    selection(chosen, configRoot, all ? undefined : registry.workspaces[chosen]!, settings),
    all ? undefined : ticketWorkflows(chosen, configRoot).catch(() => null), // Its folder could not be listed.
  ]);
  return { workspaces: names, selection: view, can_edit_overlay: canEdit, ...(offered === undefined ? {} : { ticket_workflows: offered }), ...(view.state === 'ok' ? { form: await formOf(chosen, view, names, configRoot, settings) } : {}), ...await messageFacts(view, jobs) };
}

// file: the label that a diagnostic of this file has. saved_text: null when the file cannot be read.
// Only an own file has the last two, both null when it cannot be read. saved_sha256: the digest of the
// bytes that saved_text comes from. edit_problem: why the file cannot be saved from here.
export type WorkflowFilePayload = WorkflowViewPayload & { id: string; description: string; file: string; saved_text: string | null; saved_sha256?: string | null; edit_problem?: string | null };
// The settings page shows the workspace's default. An own file has what the editor needs of it.
export type WorkflowFileDefault = { default: true; file: string; description: string } & OwnText;
export type WorkflowFileAnswer = { default: true } | WorkflowFileDefault | WorkflowFilePayload;

type OwnText = Required<Pick<WorkflowFilePayload, 'saved_text' | 'saved_sha256' | 'edit_problem'>>;
// Why a save would refuse the ID or the text, or null. dashboard-own-workflow-editor.ts asks it.
export type WorkflowFileProblem = (workspace: string, id: string, bytes: Buffer, configRoot: string) => Promise<string | null>;
const NO_EDITOR = 'This dashboard cannot save workflow files.';
const UNREAD: OwnText = { saved_text: null, saved_sha256: null, edit_problem: null };

const fileChanged = (): FactoryError => new FactoryError('workflow_changed', 'The workflow changed while it was read. Try again.');

// The workflow alone: the planning, the messages after the merge and the places for a step more belong
// to the workspace's settings.
export function projectWorkflowFile(workspace: string, loaded: LoadedWorkflow, entry: WorkspaceEntry, config: WorkflowViewConfig): WorkflowViewSelection {
  const differs = holdsDifferences(loaded);
  const { landing: _landing, own_step_places: _places, ...view } = projectWorkflowView(workspace, loaded, entry, config, undefined, differs ? pageFileOf(loaded) : undefined);
  return { ...view, planning: null, ...(differs ? { differences: true as const } : {}), ...(loaded.base === undefined ? {} : { base_id: loaded.base.id }) };
}

// problem: the reason that the list gives.
export const refusedWorkflowFile = (workspace: string, error: unknown, problem: string): WorkflowViewSelection =>
  ({ workspace, state: 'invalid', diagnostic: { ...diagnosticOf(error, workspace), message: problem } });

// One workflow of the workspace's list. Undefined means that the list has none with this ID. It
// rejects when the folder of the workspace's own workflows cannot be listed, unless the ID is that of
// the default, and when the file changed between the list and this load or, usable in the list, cannot
// be read after it. The read takes no lock. problemOf is left out where the server cannot save.
export async function readWorkflowFile(workspace: string, id: string, configRoot: string = configDir(), config?: WorkflowViewConfig, problemOf?: WorkflowFileProblem): Promise<WorkflowFileAnswer | undefined> {
  if (id !== CLASSIC && !isOwnId(id)) {
    return undefined;
  }
  const { workspaces } = await loadRegistry(configRoot);
  const names = workspaceNames(workspaces);
  if (!names.includes(workspace)) {
    return undefined;
  }
  const installed = (): ReturnType<typeof skillMembers> => skillMembers();
  const home = await loadWorkflow(workspace, configRoot, undefined, undefined, undefined, installed).catch(() => undefined); // Settings that do not load have no default, as in the list.
  const failed = (error: unknown): { error: unknown } => ({ error });
  // The bytes are read once, so that the text and its digest are of the same ones.
  const readOwn = async (): Promise<OwnText | { error: unknown }> => {
    const file = await readOwnFile(configRoot, workspace, id).catch(failed);
    if (file === undefined) {
      throw fileChanged();
    }
    return 'error' in file ? file : {
      saved_text: file.bytes.toString('utf8'), saved_sha256: digest(file.bytes),
      edit_problem: problemOf === undefined ? NO_EDITOR : await problemOf(workspace, id, file.bytes, configRoot),
    };
  };
  const ownDefault = async (description: string): Promise<WorkflowFileDefault> => {
    const saved = await readOwn();
    return { default: true, file: ownFileLabel(workspace, id), description, ...('error' in saved ? UNREAD : saved) };
  };
  if (home?.id === id) {
    if (home.own !== true) {
      return { default: true };
    }
    const rows = await classifiedWorkflows(workspace, configRoot).catch(() => []); // The folder cannot be listed; the default answers all the same.
    return await ownDefault(rows.find(({ choice }) => choice.default && choice.id === id)?.choice.description ?? home.workflow.description ?? '');
  }
  const row = (await classifiedWorkflows(workspace, configRoot)).find(({ choice, source }) => choice.id === id && source !== 'invalid-name');
  if (row === undefined) {
    return undefined;
  }
  const { choice, source } = row;
  const own = source === 'own';
  if (choice.default) {
    return own ? await ownDefault(choice.description) : { default: true };
  }
  const saved = await (own ? readOwn() : readTemplate(id).then((template) => ({ saved_text: template ?? null }), failed));
  const text = 'error' in saved ? null : saved.saved_text;
  // A file that could not be read is not loaded: the loader would open it again, and its steps could
  // then stand without their text.
  const loaded = 'error' in saved ? saved
    : await loadWorkflow(workspace, configRoot, { label: 'Workflows', workflow: id, overrides: [] }, own && text !== null ? { own: { id, text } } : undefined, undefined, installed).catch(failed);
  // A load that says otherwise than the row read another state of the files.
  if ('error' in loaded ? choice.problem === null : choice.problem !== null || (loaded.own === true) !== own) {
    throw fileChanged();
  }
  const view = 'error' in loaded ? refusedWorkflowFile(workspace, loaded.error, choice.problem!) : projectWorkflowFile(workspace, loaded, workspaces[workspace]!, config ?? loadConfig());
  return { workspaces: names, selection: view, can_edit_overlay: false, id, description: choice.description, file: own ? ownFileLabel(workspace, id) : `${id}.yaml`, saved_text: text, ...(own ? 'error' in saved ? UNREAD : saved : {}) };
}
