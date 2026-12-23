// The Workflow page's read (GET api/workflows): a registered workspace's effective workflow as
// loadWorkflow builds it (the template, with the workspace's overlay merged when there is one, the
// classic template without), projected to the fields the page shows. The projection is an
// allowlist: each field is copied by name, so a command's shell body, its credential mapping, a
// local path and the source text never reach the answer, as JSON or as the YAML the page's YAML
// pane numbers; the free-text fields shown go as they are only when they cannot be a path: a step's
// lock and effort and an action's setting fields and references when they are plain names
// (PLAIN_NAME), its literal model when it has a model ID's shape (MODEL_ID). The settings a
// workflow's planning stages, actions and caps reference are resolved by name through an allowlist
// (settingOf): each with its value as sf serve's Config parsed it or the workspace's registry entry
// holds it, and where it comes from (environment or default, Config.sources; workspaces.json); a
// path goes only as "set" or "not set", and a name off the allowlist not at all. A workflow the loader
// refuses is a fixed diagnostic: the file's label in the settings folder or the template's name, the first
// problem's line and column and how many problems there are, never a message, a field path or an
// excerpt of the input (an unknown field's path would quote its key). The template's planning goes
// as the template has it (an overlay cannot set it): each stage's settings by name with the
// repository code that reads them and what it records with the code that writes it, for the
// stage's detail, and a loop's cap with the workspace's value of it, never another setting's value.
//
// The flow goes out flat: every node in depth-first child order (the flow's own group first), each
// with its parent's ID, and a condition as words, so the page's types (web/types.d.ts) stay
// finite for their check against these.
import { isMap, isSeq, LineCounter, parseDocument, stringify, type YAMLMap } from 'yaml';
import { type Config, DEFAULT_E2E_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, loadConfig, type SourcedSetting } from './config.js';
import { DEFAULT_QUEUE_MIN_DISK_GB, DEFAULT_QUEUE_MIN_MEMORY_GB, defaultQueueMaxLoad } from './machine-resources.js';
import { sourcedRevisionPolicy } from './plan-revision-settings.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { type LoadedWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { isBackward, isCommandTransition, place } from './workflow-graph.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, type Cap, type CapSetting, DEFAULT_APPROVAL_MODE, DEFAULT_PLANNING_SOURCE, type EffectivePlanningStage, type FLOORS, isGroup, type Limits, type Node, PATCH_FIELDS,
  PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch, type Planning, type Predicate, REQUEST_POLICY_FIELDS, REQUEST_STAGE, type Status, type Step, TASK_CHECK_POLICY_FIELDS,
  TASK_CHECK_STAGE, type Template,
} from './workflow-schema.js';

// A group: its kind, a parallel group's join rule (null for a sequential one) and the group it is
// in (null for the flow's own).
export type WorkflowViewGroup = { type: 'group'; id: string; kind: 'sequential' | 'parallel'; join: 'all_pass' | null; parent: string | null };

// Where a step's model or effort comes from: the step's own literal (step); the step leaves it to
// its action's bound setting, which the action declares (setting: the setting's name and value are
// not sent); the step declares null and the action binds no such setting, so the executor's default
// (default); neither the step nor the action declares it (undeclared).
export type WorkflowViewSource = 'step' | 'setting' | 'default' | 'undeclared';

// A step as the page shows it. model and effort: the step's literal, or null, with where each comes
// from (WorkflowViewSource); an effort or a lock that is not a plain name (PLAIN_NAME: a path, say)
// and a model without a model ID's shape (MODEL_ID) are NOT_SHOWN instead; executor_kind: the executor binding's kind; when: the condition in words
// (conditionText); escalate as the step declares it; optional and enabled with their defaults
// (false, true). origin: template for a step of the template, inserted for one an overlay's
// insert_after added; template_when: the template's condition of the step in words (null for an
// inserted step or one the template runs always), so a changed condition shows; overlay_paths: what
// a workspace overlay may set on the step (overlayPaths); executor_handler and action_handler: the
// effective bindings' handlers (null when not bound); action_settings: the action's settings, each
// field with the setting it reads by name (through plainOrNull), its value in the selection's settings.
export type WorkflowViewStep = {
  type: 'step';
  id: string;
  parent: string;
  origin: 'template' | 'inserted';
  overlay_paths: string[];
  template_when: string | null;
  executor: string;
  executor_kind: 'agent' | 'command' | 'builtin' | 'human' | null;
  executor_handler: string | null;
  action: string;
  action_handler: string | null;
  action_settings: Array<{ field: string; setting: string }>;
  model: string | null;
  model_from: WorkflowViewSource;
  effort: string | null;
  effort_from: WorkflowViewSource;
  when: string | null;
  session: 'fresh' | { resume: string } | null;
  escalate: boolean | null;
  skills: string[];
  principles: string[];
  timeout_ms: number | null;
  budget: { cost_usd: number | null; codex_tokens: number | null } | null;
  optional: boolean;
  enabled: boolean;
  floor: (typeof FLOORS)[number] | null;
  command: string | null;
  lock: string | null;
  ports: number[];
};
export type WorkflowViewNode = WorkflowViewGroup | WorkflowViewStep;

// An explicit transition: direction is backward when its destination's entry is not after its
// source's exit (isBackward), self when it goes from a node onto itself; when: in words; cap as
// declared, resolved_cap its number (a setting's as sf serve's Config resolves it, as the
// workflow engine's edgeCapSettings does; null without a cap). answer and stop: the user's answer
// and the stop it answers at, each from the one fact of its kind the when requires true (answerOf);
// command: whether it is a command edge (isCommandTransition), with or without a known answer.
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

// A setting a workflow references, as it holds for the workspace (settingOf): its name, its value
// (null when it is unset and its reader decides, or not known) and where it comes from: environment
// (sf serve's environment, its environment file included, sets it), default (the factory's default),
// workspaces.json (the workspace's registry entry), or null when not known.
export type WorkflowViewSetting = { name: string; value: string | number | boolean | null; source: 'environment' | 'default' | 'workspaces.json' | null };

export type WorkflowViewLimits = {
  iterations: number | null;
  cost_usd: number | null;
  codex_tokens: number | null;
  stalled_review_rounds: number | null;
  stalled_gate_rounds: number | null;
  implementer_max_turns: number | null;
  implementer_turn_limit_continues: number | null;
  review_max_turns: number | null;
  gate_token_budget: { tokens_per_block: number; changed_lines_per_block: number } | null;
};

// A planning stage as the Planning band shows it (the template's planning, src/workflow-schema.ts):
// its executors' kinds and handlers, user (one of them is human: the user's own stage), the stage
// it runs within (null for a top-level one), and its loop with the cap's setting resolved for the
// workspace (rounds: the workspace's value, null when the workspace does not set it, kept when the
// workspace turns the loop off; enabled: whether the loop runs in the workspace, the plan revision's
// enablement for its loop).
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
  // The plan check's policy for the workspace (the task_check stage only, null elsewhere).
  policy: WorkflowViewCheckPolicy | null;
  // What a workspace overlay may set on the plan check, plan revision or plan approval stage.
  overlay_paths: string[];
  // The plan revision's policy for the workspace (the plan_revision stage only, null elsewhere).
  revision_policy: WorkflowViewRevisionPolicy | null;
  // The plan approval's mode for the workspace, advisory or required, from the overlay or the default
  // (the approval stage only, null elsewhere; setting always null).
  approval_mode: WorkflowViewPolicyValue | null;
  // The plan source for the workspace, planner or jira, from the overlay or the default (the request
  // stage only, null elsewhere; setting always null).
  planning_source: WorkflowViewPolicyValue | null;
};

// One value of the plan revision's policy and where it comes from (src/plan-revision-settings.ts's
// sources): the workspace overlay, workspaces.json, SF_CODEX_MODEL or SF_CODEX_EFFORT set in the
// environment, or the default.
export type WorkflowViewRevisionSource = 'overlay' | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';
// The plan revision's policy: whether it runs, who revises, the rounds (null: none known), Codex's
// model and effort (null: Codex's own config decides; a model through modelOrNull, an effort through
// plainOrNull) and force_majors.
export type WorkflowViewRevisionPolicy = {
  enabled: { value: boolean; source: WorkflowViewRevisionSource };
  executor: { value: 'codex'; source: WorkflowViewRevisionSource };
  rounds: { value: number | null; source: WorkflowViewRevisionSource };
  model: { value: string | null; source: WorkflowViewRevisionSource };
  effort: { value: string | null; source: WorkflowViewRevisionSource };
  force_majors: { value: boolean; source: WorkflowViewRevisionSource };
};
export type WorkflowViewPlanning = { note: string; stages: WorkflowViewPlanningStage[] };

// One value of the plan check's policy as it holds for the workspace, and where it comes from:
// overlay (the workspace's overlay states it), setting (inherited from the setting named, set in the
// environment) or default (inherited from the factory's default, the setting named when there is one).
// value: what holds; null when it is left to the executor's own default (Claude Code's model,
// Codex's config.toml or its profile).
export type WorkflowViewPolicyValue = { value: string | null; from: 'overlay' | 'setting' | 'default'; setting: string | null };
// The plan check's policy: whether the workspace's automatic checks run (enabled) and the machine's
// switch (automatic, SF_TASK_CHECK_AUTO); who checks (executor: claude, codex, both, or default for
// the default rule, with codex_beside, SF_TASK_CHECK_CODEX, which that rule reads); each provider's
// model and effort.
export type WorkflowViewCheckPolicy = {
  enabled: WorkflowViewPolicyValue;
  automatic: WorkflowViewPolicyValue;
  executor: WorkflowViewPolicyValue;
  codex_beside: WorkflowViewPolicyValue | null;
  claude: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue };
  codex: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue };
};

// The settings the plan check inherits, as sf serve loaded them (workflowCheckSettings): each value
// with whether the environment sets it.
export type WorkflowCheckSettings = {
  automatic: { value: boolean; set: boolean };
  codexBeside: { value: 'auto' | 'off'; set: boolean };
  reviewModel: string | undefined;
  reviewEffort: { value: string; set: boolean };
  codexModel: string | undefined;
  codexEffort: string | undefined;
};

// The parts of sf serve's Config the projection reads: the settings' values and their sources.
export type WorkflowViewConfig = Pick<Config,
  | 'model' | 'maxTurns' | 'turnLimitContinues' | 'fixSession' | 'maxIterations' | 'reviewModel' | 'reviewEffort' | 'reviewMaxTurns' | 'codexModel' | 'codexEffort'
  | 'gateTimeoutMs' | 'gateMaxTokens' | 'gateMaxRounds' | 'testTimeoutMs' | 'testLane' | 'e2eTimeoutMs' | 'handoff' | 'taskCheckAuto' | 'taskCheckMaxTurns'
  | 'taskCheckCodex' | 'maxJobs' | 'queueMaxLoad' | 'queueMinMemoryGb' | 'queueMinDiskGb' | 'sources'>;

// The plan check's inherited settings of sf serve's Config, with Config.sources telling a value the
// environment sets from a default one (without sources, each counts as a default).
export function workflowCheckSettings(config: Pick<Config, 'taskCheckAuto' | 'taskCheckCodex' | 'reviewModel' | 'reviewEffort' | 'codexModel' | 'codexEffort' | 'sources'>): WorkflowCheckSettings {
  const set = (name: SourcedSetting): boolean => config.sources?.[name] === 'environment';
  return {
    automatic: { value: config.taskCheckAuto, set: set('SF_TASK_CHECK_AUTO') }, codexBeside: { value: config.taskCheckCodex ?? 'off', set: set('SF_TASK_CHECK_CODEX') },
    reviewModel: config.reviewModel, reviewEffort: { value: config.reviewEffort ?? 'high', set: set('SF_REVIEW_EFFORT') }, codexModel: config.codexModel, codexEffort: config.codexEffort,
  };
}

// file: the first problem's file, when it is the overlay's label (workflows/<workspace>.yaml) or a
// template's (<id>.yaml), else null (a failure that is not the loader's included); line and
// column: the first problem's, when known.
export type WorkflowViewDiagnostic = { message: string; file: string | null; line: number | null; column: number | null; problems: number };

// nodes: the flow, flat (above); lines: each step's one-based first and last line in yaml;
// planning: the template's stages before the job, null when it describes none; settings: each
// setting the planning, the actions and the caps reference that the allowlist resolves, once, in the
// order of their first reference.
export type WorkflowViewSelection =
  | {
    workspace: string; state: 'ok'; template_id: string; schema_version: 1; overlay: boolean;
    planning: WorkflowViewPlanning | null;
    nodes: WorkflowViewNode[]; transitions: WorkflowViewTransition[]; limits: WorkflowViewLimits;
    settings: WorkflowViewSetting[];
    yaml: string; lines: Record<string, { start: number; end: number }>;
  }
  | { workspace: string; state: 'invalid'; diagnostic: WorkflowViewDiagnostic };

// can_edit_overlay: the editor's routes (src/dashboard-workflow-editor.ts) answer on this listener.
// codex_defaults: what Codex's config.toml gives, each value with its profile (null: the top level,
// or no value); src/dashboard-reads.ts adds it to a valid selection.
export type WorkflowViewPayload = {
  workspaces: string[]; selection: WorkflowViewSelection | null; can_edit_overlay: boolean;
  codex_defaults?: { model: { value: string | null; profile: string | null }; effort: { value: string | null; profile: string | null } };
};

const INVALID = 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.';
const UNLOADED = 'The workflow could not be loaded.';
const TEMPLATE_LABEL = /^[a-z][a-z0-9_-]*\.yaml$/;
// A free-text value shown as it is only when it is a plain name: no separator of a path, no
// leading dot or tilde, no space. Anything else (a local path included) is NOT_SHOWN.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const NOT_SHOWN = '<may be a path: not shown>';

// A model ID as the schema's MODEL_PATTERN allows it, narrowed to what cannot be a path: plain
// names (letters, digits, ".", "_", "-", ":") with at most one "/" between two of them (a
// provider's "org/model"), and no drive letter ("C:") in front; beyond that pattern, a setting's
// model may end in one suffix in square brackets ("[1m]"). A deeper or drive-led one is NOT_SHOWN.
const MODEL_ID = /^(?![A-Za-z]:)[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)?(?:\[[A-Za-z0-9._-]+\])?$/;

const shown = (pattern: RegExp) => (value: string | null | undefined): string | null | undefined =>
  (typeof value === 'string' && !pattern.test(value) ? NOT_SHOWN : value);
export const plainOrNull = shown(PLAIN_NAME);
export const modelOrNull = shown(MODEL_ID);

// Where the step's model or effort comes from (WorkflowViewSource).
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

// A condition in words: a fact's value, a result's status (with its blocking severity), and the
// combinations in brackets.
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

// A condition copied field by field, for the YAML.
function predicateCopy(value: Predicate): Predicate {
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

const sessionCopy = (value: NonNullable<Step['session']>): 'fresh' | { resume: string } => (value === 'fresh' ? 'fresh' : { resume: value.resume });
const budgetCopy = (value: NonNullable<Step['budget']>): { cost_usd: number | null; codex_tokens: number | null } => ({ cost_usd: value.cost_usd ?? null, codex_tokens: value.codex_tokens ?? null });

// What a workspace overlay may set on a step: an inserted step is its insert_after entry's step
// whole; a template step's patch fields (PATCH_FIELDS, as steps.<id>.<field>) its executor's kind
// takes (src/workflow-graph.ts): an agent's, a human's and a builtin's the same ones, a command's
// command, lock and ports as well, enabled only on an optional step. On a step that is no agent's,
// model and effort take only null, session only fresh and escalate only false (src/workflow.ts takes
// a literal model only on an agent step).
const NOT_AGENT_ONLY: Readonly<Partial<Record<(typeof PATCH_FIELDS)[number], string>>> = { model: 'null', effort: 'null', session: 'fresh', escalate: 'false' };
function overlayPaths(step: Step, kind: WorkflowViewStep['executor_kind'], origin: WorkflowViewStep['origin']): string[] {
  if (origin === 'inserted') {
    return ['insert_after[].step'];
  }
  // A step's hooks are not listed here: the page does not draw them yet.
  return PATCH_FIELDS.filter((field) => field !== 'hooks' && (field === 'enabled' ? step.optional === true : field === 'command' || field === 'lock' || field === 'ports' ? kind === 'command' : true))
    .map((field) => {
      const only = kind === 'agent' || kind === null ? undefined : NOT_AGENT_ONLY[field];
      return `steps.${step.id}.${field}${only === undefined ? '' : ` (${only} only)`}`;
    });
}

// The template's steps by ID (the first of an ID), each with its condition.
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

// The workflow projected and the template's own steps (undefined when the loaded workflow has no
// template layer: every step then counts as the template's, with its own condition).
type Projected = { workflow: Template; template: ReadonlyMap<string, Step> | undefined };

function stepView(value: Step, parent: string, { workflow, template }: Projected): WorkflowViewStep {
  const executor = Object.hasOwn(workflow.bindings.executors ?? {}, value.executor) ? workflow.bindings.executors![value.executor] : undefined;
  const action = Object.hasOwn(workflow.bindings.actions ?? {}, value.action) ? workflow.bindings.actions![value.action] : undefined;
  const kind = executor?.kind ?? null;
  const origin = template === undefined || template.has(value.id) ? 'template' : 'inserted';
  const templateStep = template === undefined ? value : template.get(value.id);
  return {
    type: 'step', id: value.id, parent, origin, overlay_paths: overlayPaths(value, kind, origin),
    template_when: templateStep?.when === undefined ? null : conditionText(templateStep.when),
    executor: value.executor, executor_kind: kind, executor_handler: executor?.handler ?? null, action: value.action, action_handler: action?.handler ?? null,
    action_settings: Object.entries(action?.settings ?? {}).map(([field, setting]) => ({ field: plainOrNull(field)!, setting: plainOrNull(setting)! })),
    model: modelOrNull(value.model) ?? null, model_from: sourceOf(value, 'model', workflow), effort: plainOrNull(value.effort) ?? null, effort_from: sourceOf(value, 'effort', workflow), when: value.when === undefined ? null : conditionText(value.when),
    session: value.session === undefined ? null : sessionCopy(value.session), escalate: value.escalate ?? null,
    skills: [...(value.skills ?? [])], principles: [...(value.principles ?? [])], timeout_ms: value.timeout_ms ?? null,
    budget: value.budget === undefined ? null : budgetCopy(value.budget),
    optional: value.optional ?? false, enabled: value.enabled ?? true, floor: value.floor ?? null, command: value.command ?? null, lock: plainOrNull(value.lock) ?? null,
    ports: [...(value.ports ?? [])],
  };
}

// The flow's nodes in depth-first child order, each after its group.
function nodesOf(node: Node, parent: string | null, projected: Projected, into: WorkflowViewNode[] = []): WorkflowViewNode[] {
  if (!isGroup(node)) {
    into.push(stepView(node, parent ?? '', projected));
    return into;
  }
  into.push({ type: 'group', id: node.id, kind: node.kind, join: node.kind === 'parallel' ? node.join : null, parent });
  for (const child of node.children) {
    nodesOf(child, node.id, projected, into);
  }
  return into;
}

// An edge's cap as the view shows it: null for none and for a command edge's explicit cap: null.
const capCopy = (value: Cap | null | undefined): WorkflowViewTransition['cap'] => (value === undefined || value === null ? null : typeof value === 'number' ? value : { setting: value.setting });

// A cap's number: its own, or its setting's as sf serve's Config resolves it (the workflow engine's
// edgeCapSettings, src/execution/workflow-dispatch-recovery.ts); null without a cap (a command edge's cap: null included).
function resolvedCap(value: Cap | null | undefined, config: WorkflowViewConfig): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'number') {
    return value;
  }
  return value.setting === 'SF_MAX_ITERATIONS' ? config.maxIterations : config.gateMaxRounds;
}

// The facts a condition requires true: a fact's own when it equals true, every one an all's parts
// require, those each part of an any requires; none from a result or a not.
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

// The user's answers by their command fact, and the stops an answer is recognized at.
const ANSWERS: Readonly<Record<string, NonNullable<WorkflowViewTransition['answer']>>> = { command_accept: 'accept', command_say: 'say', command_retry: 'retry', command_simplify: 'simplify' };
const STOP_CODES: ReadonlySet<string> = new Set(['escalated', 'gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'simplify_offered',
  'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable', 'mr_conflict']);

// A transition's answer and stop, each the one recognized fact of its kind its when requires true
// (null without one, or with two different ones).
function answerOf(when: Predicate | undefined): Pick<WorkflowViewTransition, 'answer' | 'stop'> {
  const facts = new Set(when === undefined ? [] : requiredFacts(when));
  const answers = [...facts].filter((fact) => Object.hasOwn(ANSWERS, fact));
  const stops = [...facts].filter((fact) => STOP_CODES.has(fact));
  return { answer: answers.length === 1 ? ANSWERS[answers[0]!]! : null, stop: stops.length === 1 ? stops[0]! : null };
}

function transitionsOf(workflow: Template, config: WorkflowViewConfig): WorkflowViewTransition[] {
  const placed = new Map(place(workflow.flow).map((entry) => [entry.node.id, entry]));
  return (workflow.transitions ?? []).map((edge): WorkflowViewTransition => {
    const from = placed.get(edge.from.node);
    const to = placed.get(edge.to);
    const direction = edge.from.node === edge.to ? 'self' : from !== undefined && to !== undefined && isBackward(from, to) ? 'backward' : 'forward';
    return {
      id: edge.id, from: edge.from.node, status: edge.from.status, to: edge.to, when: edge.when === undefined ? null : conditionText(edge.when), cap: capCopy(edge.cap),
      resolved_cap: resolvedCap(edge.cap, config), direction, ...answerOf(edge.when), command: isCommandTransition(edge),
    };
  });
}

type SettingValue = WorkflowViewSetting['value'];
type Resolved = Omit<WorkflowViewSetting, 'name'>;

// A Config-backed setting's value as sf serve's Config parsed it (a model through modelOrNull, an
// effort through plainOrNull; null: unset, its reader's default decides), by its environment name;
// PRESENCE: a path, whose value is only whether it is set.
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
  SF_PLANNING_DIR: PRESENCE,
  SF_MAX_JOBS: (config) => config.maxJobs,
  SF_QUEUE_MAX_LOAD: (config) => config.queueMaxLoad ?? defaultQueueMaxLoad(),
  SF_QUEUE_MIN_MEMORY_GB: (config) => config.queueMinMemoryGb ?? DEFAULT_QUEUE_MIN_MEMORY_GB,
  SF_QUEUE_MIN_DISK_GB: (config) => config.queueMinDiskGb ?? DEFAULT_QUEUE_MIN_DISK_GB,
  SF_DASHBOARD_CHROME: PRESENCE,
};

// A registry-backed setting, by its key in the workspace's entry: the entry's value (workspaces.json)
// or the default; a path only as set or not set. plan_revision's are not known without the policy
// (the revision is off in the workspace); handoff without its own falls back to SF_HANDOFF.
const own = <T extends string | number | boolean>(value: T | undefined, fallback: SettingValue): Resolved => (value === undefined ? { value: fallback, source: 'default' } : { value, source: 'workspaces.json' });
const REGISTRY_VALUES: Readonly<Record<string, (entry: WorkspaceEntry, config: WorkflowViewConfig) => Resolved>> = {
  'plan_revision.rounds': (entry) => (entry.plan_revision === undefined ? { value: null, source: null } : { value: entry.plan_revision.rounds, source: 'workspaces.json' }),
  'plan_revision.force_majors': (entry) => (entry.plan_revision === undefined ? { value: null, source: null } : own(entry.plan_revision.force_majors, false)),
  auto_queue: (entry) => own(entry.auto_queue, false),
  auto_planner: (entry) => own(entry.auto_planner, false),
  issue_import: (entry) => (entry.issue_import === undefined ? { value: 'off', source: 'default' } : { value: entry.issue_import.on ? 'on' : 'off', source: 'workspaces.json' }),
  test_merged: (entry) => own(entry.test_merged, false),
  e2e_ports: (entry) => (entry.e2e_ports === undefined ? { value: null, source: 'default' } : { value: entry.e2e_ports.join(', '), source: 'workspaces.json' }),
  last_review_skill: (entry) => (entry.last_review_skill === undefined ? { value: 'not set', source: 'default' } : { value: 'set', source: 'workspaces.json' }),
  handoff: (entry, config) => (entry.handoff === undefined ? { value: config.handoff, source: config.sources?.SF_HANDOFF ?? null } : { value: entry.handoff, source: 'workspaces.json' }),
};

// A referenced setting as it holds for the workspace, or undefined when the allowlist does not
// resolve its name (it then goes nowhere).
function settingOf(name: string, entry: WorkspaceEntry, config: WorkflowViewConfig): WorkflowViewSetting | undefined {
  if (Object.hasOwn(CONFIG_VALUES, name)) {
    const source = config.sources?.[name as SourcedSetting] ?? null;
    const read = CONFIG_VALUES[name as SourcedSetting];
    return { name, value: read === PRESENCE ? (source === null ? null : source === 'environment' ? 'set' : 'not set') : read(config), source };
  }
  return Object.hasOwn(REGISTRY_VALUES, name) ? { name, ...REGISTRY_VALUES[name]!(entry, config) } : undefined;
}

// The settings the planning's stages, the actions' bindings and the caps reference, each once, in
// the order of their first reference; only those settingOf resolves.
function settingsOf(workflow: Template, entry: WorkspaceEntry, config: WorkflowViewConfig): WorkflowViewSetting[] {
  const names = [
    ...(workflow.planning?.stages ?? []).flatMap((stage) => (stage.settings ?? []).map((setting) => setting.name)),
    ...Object.values(workflow.bindings.actions ?? {}).flatMap((action) => Object.values(action.settings ?? {})),
    ...(workflow.transitions ?? []).flatMap((edge) => (edge.cap !== undefined && edge.cap !== null && typeof edge.cap !== 'number' ? [edge.cap.setting] : [])),
  ];
  return [...new Set(names)].map((name) => settingOf(name, entry, config)).filter((row): row is WorkflowViewSetting => row !== undefined);
}

function limitsOf(value: Limits): WorkflowViewLimits {
  return {
    iterations: value.iterations, cost_usd: value.cost_usd, codex_tokens: value.codex_tokens,
    stalled_review_rounds: value.stalled_review_rounds ?? null, stalled_gate_rounds: value.stalled_gate_rounds ?? null,
    implementer_max_turns: value.implementer_max_turns ?? null, implementer_turn_limit_continues: value.implementer_turn_limit_continues ?? null,
    review_max_turns: value.review_max_turns ?? null,
    gate_token_budget: value.gate_token_budget === undefined ? null : { tokens_per_block: value.gate_token_budget.tokens_per_block, changed_lines_per_block: value.gate_token_budget.changed_lines_per_block },
  };
}

type Definition = Record<string, unknown>;

// A step's fields in the definition's order, each only when the step declares it, copied by name.
function stepDefinition(value: Step): Definition {
  const fields: Array<[string, unknown]> = [
    ['id', value.id], ['executor', value.executor], ['action', value.action], ['model', modelOrNull(value.model)], ['effort', plainOrNull(value.effort)],
    ['when', value.when === undefined ? undefined : predicateCopy(value.when)], ['session', value.session === undefined ? undefined : sessionCopy(value.session)],
    ['escalate', value.escalate], ['skills', value.skills === undefined ? undefined : [...value.skills]], ['principles', value.principles === undefined ? undefined : [...value.principles]],
    ['timeout_ms', value.timeout_ms],
    ['budget', value.budget === undefined ? undefined : Object.fromEntries(Object.entries(budgetCopy(value.budget)).filter(([, amount]) => amount !== null))],
    ['optional', value.optional], ['enabled', value.enabled], ['floor', value.floor], ['command', value.command], ['lock', plainOrNull(value.lock)],
    ['ports', value.ports === undefined ? undefined : [...value.ports]],
  ];
  return Object.fromEntries(fields.filter(([, field]) => field !== undefined));
}

function nodeDefinition(value: Node): Definition {
  if (!isGroup(value)) {
    return stepDefinition(value);
  }
  return { id: value.id, kind: value.kind, ...(value.kind === 'parallel' ? { join: value.join } : {}), children: value.children.map(nodeDefinition) };
}

// The Definition pane's document: the limits, the plan check's declared policy, the plan
// revision's declared patch, the plan approval's declared mode and the plan source (declaredPolicy, declaredRevision,
// as planning.task_check, planning.plan_revision, planning.approval and planning.request, when the overlay sets them), the flow (stepDefinition), the transitions, and
// the bindings as their names, kinds and handlers (no action settings, no command bodies or credentials).
function definition(workflow: Template, edges: WorkflowViewTransition[], shownLimits: WorkflowViewLimits): Definition {
  const { executors = {}, actions = {}, commands = {} } = workflow.bindings;
  const approvalMode = workflow.planning?.stages.find((stage) => stage.id === APPROVAL_STAGE)?.mode;
  const source = workflow.planning?.stages.find((stage) => stage.id === REQUEST_STAGE)?.planning_source;
  const declared = Object.entries({
    [TASK_CHECK_STAGE]: declaredPolicy(workflow.planning), [PLAN_REVISION_STAGE]: declaredRevision(workflow.planning), [APPROVAL_STAGE]: approvalMode === undefined ? undefined : { mode: approvalMode },
    [REQUEST_STAGE]: source === undefined ? undefined : { planning_source: source },
  }).filter(([, value]) => value !== undefined);
  return {
    schema_version: workflow.schema_version,
    id: workflow.id,
    limits: Object.fromEntries(Object.entries(shownLimits).filter(([key, value]) => value !== null || key === 'iterations' || key === 'cost_usd' || key === 'codex_tokens')),
    ...(declared.length > 0 ? { planning: Object.fromEntries(declared) } : {}),
    flow: nodeDefinition(workflow.flow),
    transitions: (workflow.transitions ?? []).map((edge, index) => ({
      id: edge.id, from: { node: edge.from.node, status: edge.from.status }, to: edge.to,
      ...(edge.when !== undefined ? { when: predicateCopy(edge.when) } : {}), ...(edge.cap !== undefined ? { cap: edges[index]!.cap } : {}),
    })),
    bindings: {
      executors: Object.fromEntries(Object.entries(executors).map(([name, entry]) => [name, { kind: entry.kind, handler: entry.handler }])),
      actions: Object.fromEntries(Object.entries(actions).map(([name, entry]) => [name, { executor: entry.executor, handler: entry.handler }])),
      commands: Object.keys(commands),
    },
  };
}

// Each step's first and last line in the YAML text, found by walking the flow of the text read back.
function stepLines(text: string): Record<string, { start: number; end: number }> {
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter });
  const lines: Record<string, { start: number; end: number }> = {};
  const lastLine = (start: number, end: number): number => {
    let at = end;
    while (at > start && /\s/.test(text[at - 1]!)) {
      at -= 1;
    }
    return counter.linePos(Math.max(start, at - 1)).line;
  };
  const visit = (map: YAMLMap): void => {
    const children = map.get('children');
    if (isSeq(children)) {
      for (const item of children.items) {
        if (isMap(item)) {
          visit(item);
        }
      }
      return;
    }
    const id = map.get('id');
    const range = map.range;
    if (typeof id === 'string' && range !== null && range !== undefined) {
      lines[id] = { start: counter.linePos(range[0]).line, end: lastLine(range[0], range[1]) };
    }
  };
  const flow = isMap(doc.contents) ? doc.contents.get('flow') : undefined;
  if (isMap(flow)) {
    visit(flow);
  }
  return lines;
}

function diagnosticOf(error: unknown, workspace: string): WorkflowViewDiagnostic {
  if (!(error instanceof WorkflowError)) {
    return { message: UNLOADED, file: null, line: null, column: null, problems: 1 };
  }
  const first = error.diagnostics[0];
  const file = first === undefined ? null : first.file === `workflows/${workspace}.yaml` || TEMPLATE_LABEL.test(first.file) ? first.file : null;
  return { message: INVALID, file, line: first?.line ?? null, column: first?.column ?? null, problems: Math.max(1, error.diagnostics.length) };
}

export type WorkflowViewProjection = Extract<WorkflowViewSelection, { state: 'ok' }>;

// The plan check's policy of the task_check stage for the workspace: each field the overlay states
// (from overlay; a model through modelOrNull, an effort through plainOrNull), else inherited from its
// setting when the environment sets it, or its default.
function policyOf(stage: EffectivePlanningStage, settings: WorkflowCheckSettings): WorkflowViewCheckPolicy {
  const overlay = (value: string): WorkflowViewPolicyValue => ({ value, from: 'overlay', setting: null });
  const inherited = (setting: string, value: string | null | undefined, set: boolean): WorkflowViewPolicyValue => ({ value: value ?? null, from: set ? 'setting' : 'default', setting });
  const switchOf = (setting: string, value: { value: string; set: boolean }): WorkflowViewPolicyValue => inherited(setting, value.value, value.set);
  const model = (stated: string | undefined, setting: string, value: string | undefined): WorkflowViewPolicyValue =>
    (stated !== undefined ? overlay(modelOrNull(stated)!) : inherited(setting, modelOrNull(value), value !== undefined));
  const effort = (stated: string | undefined, setting: string, value: string | undefined, set: boolean): WorkflowViewPolicyValue =>
    (stated !== undefined ? overlay(plainOrNull(stated)!) : inherited(setting, plainOrNull(value), set));
  return {
    enabled: stage.enabled !== undefined ? overlay(stage.enabled ? 'on' : 'off') : { value: 'on', from: 'default', setting: null },
    automatic: switchOf('SF_TASK_CHECK_AUTO', { value: settings.automatic.value ? 'on' : 'off', set: settings.automatic.set }),
    executor: stage.executor !== undefined ? overlay(stage.executor) : { value: 'default', from: 'default', setting: null },
    codex_beside: stage.executor !== undefined ? null : switchOf('SF_TASK_CHECK_CODEX', settings.codexBeside),
    claude: {
      model: model(stage.claude?.model, 'SF_REVIEW_MODEL', settings.reviewModel),
      effort: effort(stage.claude?.effort, 'SF_REVIEW_EFFORT', settings.reviewEffort.value, settings.reviewEffort.set),
    },
    codex: {
      model: model(stage.codex?.model, 'SF_CODEX_MODEL', settings.codexModel),
      effort: effort(stage.codex?.effort, 'SF_CODEX_EFFORT', settings.codexEffort, settings.codexEffort !== undefined),
    },
  };
}

// The policy fields the task_check stage declares (the overlay merged them), as the Definition pane
// shows them under planning.task_check: a model through modelOrNull, an effort through plainOrNull;
// undefined when it declares none.
function declaredPolicy(planning: Planning | undefined): Definition | undefined {
  const stage = planning?.stages.find((item) => item.id === TASK_CHECK_STAGE);
  if (stage === undefined) {
    return undefined;
  }
  const provider = (fields: { model?: string; effort?: string } | undefined): Definition | undefined => (fields === undefined ? undefined : {
    ...(fields.model !== undefined ? { model: modelOrNull(fields.model) } : {}), ...(fields.effort !== undefined ? { effort: plainOrNull(fields.effort) } : {}),
  });
  const fields: Array<[string, unknown]> = [['enabled', stage.enabled], ['executor', stage.executor], ['claude', provider(stage.claude)], ['codex', provider(stage.codex)]];
  const declared = fields.filter(([, value]) => value !== undefined);
  return declared.length === 0 ? undefined : Object.fromEntries(declared);
}

// The plan check's policy fields a workspace overlay may set (planning.task_check), each provider's
// model and effort apart.
const TASK_CHECK_PATHS: readonly string[] = TASK_CHECK_POLICY_FIELDS.flatMap((field) => (field === 'claude' || field === 'codex' ? [`${field}.model`, `${field}.effort`] : [field]))
  .map((field) => `planning.${TASK_CHECK_STAGE}.${field}`);
const PLAN_REVISION_PATHS = PLAN_REVISION_POLICY_FIELDS.map((field) => `planning.${PLAN_REVISION_STAGE}.${field}`);
const APPROVAL_PATHS = APPROVAL_POLICY_FIELDS.map((field) => `planning.${APPROVAL_STAGE}.${field}`);
const REQUEST_PATHS = REQUEST_POLICY_FIELDS.map((field) => `planning.${REQUEST_STAGE}.${field}`);
const OVERLAY_PATHS: Readonly<Record<string, readonly string[]>> = {
  [TASK_CHECK_STAGE]: TASK_CHECK_PATHS, [PLAN_REVISION_STAGE]: PLAN_REVISION_PATHS, [APPROVAL_STAGE]: APPROVAL_PATHS, [REQUEST_STAGE]: REQUEST_PATHS,
};

// The plan revision's patch the plan_revision stage declares (the overlay merged it), as the
// Definition pane shows it under planning.plan_revision: a model through modelOrNull, an effort
// through plainOrNull; undefined when it declares none.
function declaredRevision(planning: Planning | undefined): Definition | undefined {
  const stage = planning?.stages.find((item) => item.id === PLAN_REVISION_STAGE);
  const fields: Array<[string, unknown]> = [['enabled', stage?.enabled], ['executor', stage?.executor], ['model', modelOrNull(stage?.model)], ['effort', plainOrNull(stage?.effort)], ['rounds', stage?.rounds]];
  const declared = fields.filter(([, value]) => value !== undefined);
  return declared.length === 0 ? undefined : Object.fromEntries(declared);
}

// The plan revision's policy of the plan_revision stage for the workspace (sourcedRevisionPolicy:
// the overlay's patch over the entry's plan_revision, model and effort over sf serve's settings;
// without them, the default), a model through modelOrNull and an effort through plainOrNull.
function revisionPolicyOf(stage: EffectivePlanningStage, entry: WorkspaceEntry, settings: WorkflowCheckSettings): WorkflowViewRevisionPolicy {
  const registered = entry.plan_revision;
  const patch = Object.fromEntries(PLAN_REVISION_POLICY_FIELDS.filter((field) => stage[field] !== undefined).map((field) => [field, stage[field]])) as PlanRevisionPatch;
  const policy = sourcedRevisionPolicy(patch, registered === undefined ? undefined : { rounds: registered.rounds, ...(registered.force_majors !== undefined ? { forceMajors: registered.force_majors } : {}) }, {
    model: settings.codexModel, effort: settings.codexEffort,
  });
  return { ...policy, model: { ...policy.model, value: modelOrNull(policy.model.value) ?? null }, effort: { ...policy.effort, value: plainOrNull(policy.effort.value) ?? null } };
}

// The template's planning copied field by field, each loop's cap resolved for the workspace:
// plan_revision.rounds is the only cap known, the plan revision's rounds (the overlay's, else the
// registry entry's), kept when the revision is off, its loop enabled as the revision is; any other
// cap, or no value, gives null and a loop that is off. The task_check stage carries the plan check's
// policy for the workspace (policyOf), the plan_revision stage the revision's (revisionPolicyOf), the
// approval stage the plan approval's mode and the request stage the plan source (each the overlay's,
// else the default), each with its overlay paths.
// The planning is described only: nothing here runs it.
function planningOf(planning: Planning, entry: WorkspaceEntry, settings: WorkflowCheckSettings): WorkflowViewPlanning {
  const revisionStage = planning.stages.find((stage) => stage.id === PLAN_REVISION_STAGE);
  const revision = revisionStage === undefined ? undefined : revisionPolicyOf(revisionStage, entry, settings);
  const loopOf = (loop: NonNullable<EffectivePlanningStage['loop']>): NonNullable<WorkflowViewPlanningStage['loop']> => {
    const rounds = loop.cap === 'plan_revision.rounds' ? revision?.rounds.value ?? entry.plan_revision?.rounds ?? null : null;
    const enabled = loop.cap === 'plan_revision.rounds' && revision !== undefined ? revision.enabled.value && rounds !== null : rounds !== null;
    return { to: loop.to, cap: loop.cap, rounds, enabled };
  };
  return {
    note: planning.note,
    stages: planning.stages.map((stage) => ({
      id: stage.id, label: stage.label, executors: stage.executors.map(({ kind, handler }) => ({ kind, handler })),
      user: stage.executors.some((executor) => executor.kind === 'human'), within: stage.within ?? null, optional: stage.optional ?? false,
      when: stage.when, does: stage.does, facts: (stage.facts ?? []).map(({ label, value }) => ({ label, value })),
      settings: (stage.settings ?? []).map(({ name, readers }) => ({ name, readers: [...readers] })),
      records: (stage.records ?? []).map(({ name, writers }) => ({ name, writers: [...writers] })),
      loop: stage.loop === undefined ? null : loopOf(stage.loop),
      policy: stage.id === TASK_CHECK_STAGE ? policyOf(stage, settings) : null,
      overlay_paths: Object.hasOwn(OVERLAY_PATHS, stage.id) ? [...OVERLAY_PATHS[stage.id]!] : [],
      revision_policy: stage.id === PLAN_REVISION_STAGE ? revision! : null,
      approval_mode: stage.id === APPROVAL_STAGE ? { value: stage.mode ?? DEFAULT_APPROVAL_MODE, from: stage.mode !== undefined ? 'overlay' : 'default', setting: null } : null,
      planning_source: stage.id === REQUEST_STAGE ? { value: stage.planning_source ?? DEFAULT_PLANNING_SOURCE, from: stage.planning_source !== undefined ? 'overlay' : 'default', setting: null } : null,
    })),
  };
}

// A loaded workflow's projection, as the page shows it: the effective workflow (loaded.workflow)
// copied by the allowlist above, each step's origin and template condition from the template layer
// (loaded.layers()), with the template's planning, its caps resolved from the workspace's registry
// entry and the plan check's policy with the values it inherits from sf serve's Config
// (workflowCheckSettings), the settings referenced with their values and sources (settingsOf) and
// each transition's cap resolved. The Workflow page's read and the editor's Preview and Save
// (src/workflow-overlay.ts) answer the same projection.
export function projectWorkflowView(workspace: string, loaded: LoadedWorkflow, entry: WorkspaceEntry, config: WorkflowViewConfig): WorkflowViewProjection {
  const { workflow } = loaded;
  const templateLayer = loaded.layers().find((layer) => layer.layer === 'template');
  const edges = transitionsOf(workflow, config);
  const shownLimits = limitsOf(workflow.limits);
  const yaml = stringify(definition(workflow, edges, shownLimits), { indent: 2, lineWidth: 0 });
  const projected: Projected = { workflow, template: templateLayer === undefined ? undefined : stepsOf(templateLayer.workflow.flow) };
  return {
    workspace, state: 'ok', template_id: workflow.id, schema_version: workflow.schema_version, overlay: loaded.overlay !== undefined,
    planning: workflow.planning === undefined ? null : planningOf(workflow.planning, entry, workflowCheckSettings(config)),
    nodes: nodesOf(workflow.flow, null, projected), transitions: edges, limits: shownLimits, settings: settingsOf(workflow, entry, config), yaml, lines: stepLines(yaml),
  };
}

async function selection(workspace: string, configRoot: string, entry: WorkspaceEntry, config: WorkflowViewConfig): Promise<WorkflowViewSelection> {
  let loaded: LoadedWorkflow;
  try {
    loaded = await loadWorkflow(workspace, configRoot, undefined, undefined, { rounds: entry.plan_revision?.rounds });
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      // The answer names no cause; the log only the error's kind, never its message.
      console.error(`warning: the workflow of ${workspace} could not be loaded (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : 'unknown error')}).`);
    }
    return { workspace, state: 'invalid', diagnostic: diagnosticOf(error, workspace) };
  }
  return projectWorkflowView(workspace, loaded, entry, config);
}

// The workspace the page shows when none is named: this one when it is registered, else the first.
export const PREFERRED_WORKSPACE = 'software-factory';

// The registered workspaces, sorted, and the selection: the named workspace, else
// PREFERRED_WORKSPACE when registered, else the first; none for an empty registry. undefined for a
// name that is not a workspace's or not registered (the route's empty 404). The registry's own
// failure is loadRegistry's FactoryError. canEdit: the payload's can_edit_overlay, true only where
// the editor's routes answer (the editor configured), whatever the selection. config: sf
// serve's, for the settings' values and sources; without it, loadConfig() of the environment.
export async function readWorkflowView(workspace?: string, configRoot: string = configDir(), canEdit = false, config?: WorkflowViewConfig): Promise<WorkflowViewPayload | undefined> {
  if (workspace !== undefined && !WORKSPACE_NAME_PATTERN.test(workspace)) {
    return undefined;
  }
  const registry = await loadRegistry(configRoot);
  const names = Object.keys(registry.workspaces).filter((name) => WORKSPACE_NAME_PATTERN.test(name)).sort();
  if (workspace !== undefined && !names.includes(workspace)) {
    return undefined;
  }
  const chosen = workspace ?? (names.includes(PREFERRED_WORKSPACE) ? PREFERRED_WORKSPACE : names[0]);
  return { workspaces: names, selection: chosen === undefined ? null : await selection(chosen, configRoot, registry.workspaces[chosen]!, config ?? loadConfig()), can_edit_overlay: canEdit };
}
