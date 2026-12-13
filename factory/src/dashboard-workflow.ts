// The Workflow page's read (GET api/workflows): a registered workspace's effective workflow as
// loadWorkflow builds it (the template, with the workspace's overlay merged when there is one, the
// classic template without), projected to the fields the page shows. The projection is an
// allowlist: each field is copied by name, so a command's shell body, its credential mapping, an
// action's settings, the settings' values, a local path and the source text never reach the
// answer, as JSON or as the YAML the Definition pane numbers; the free-text fields shown go as
// they are only when they cannot be a path: a step's lock and effort when they are plain names
// (PLAIN_NAME), its literal model when it has a model ID's shape (MODEL_ID). A workflow the loader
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
import type { Config } from './config.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN, type WorkspaceEntry } from './registry.js';
import { type LoadedWorkflow, loadWorkflow, WorkflowError } from './workflow.js';
import { isBackward, place } from './workflow-graph.js';
import {
  type Cap, type CapSetting, type EffectivePlanningStage, type FLOORS, isGroup, type Limits, type Node, PLAN_REVISION_POLICY_FIELDS, PLAN_REVISION_STAGE, type PlanRevisionPatch, type Planning, type Predicate,
  type Status, type Step, TASK_CHECK_STAGE, type Template,
} from './workflow-schema.js';
import { sourcedRevisionPolicy } from './plan-revision-settings.js';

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
// (false, true).
export type WorkflowViewStep = {
  type: 'step';
  id: string;
  parent: string;
  executor: string;
  executor_kind: 'agent' | 'command' | 'builtin' | 'human' | null;
  action: string;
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
// source's exit (isBackward), self when it goes from a node onto itself; when: in words.
export type WorkflowViewTransition = {
  id: string;
  from: string;
  status: Status;
  to: string;
  when: string | null;
  cap: number | { setting: CapSetting } | null;
  direction: 'forward' | 'backward' | 'self';
};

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
  // The plan revision's policy for the workspace (the plan_revision stage only, null elsewhere).
  revision_policy: WorkflowViewRevisionPolicy | null;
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
// value: what holds; null from default when it is left to the executor's own default (Claude Code's
// model, Codex's config.toml or its profile), null from setting when it is not known (no settings
// given to the projection).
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

// The plan check's inherited settings of sf serve's Config, with env (the environment it was loaded
// from) telling a set value from a default one.
export function workflowCheckSettings(config: Pick<Config, 'taskCheckAuto' | 'taskCheckCodex' | 'reviewModel' | 'reviewEffort' | 'codexModel' | 'codexEffort'>, env: NodeJS.ProcessEnv = process.env): WorkflowCheckSettings {
  const set = (name: string): boolean => (env[name] ?? '') !== '';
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
// planning: the template's stages before the job, null when it describes none.
export type WorkflowViewSelection =
  | {
    workspace: string; state: 'ok'; template_id: string; schema_version: 1; overlay: boolean;
    planning: WorkflowViewPlanning | null;
    nodes: WorkflowViewNode[]; transitions: WorkflowViewTransition[]; limits: WorkflowViewLimits;
    yaml: string; lines: Record<string, { start: number; end: number }>;
  }
  | { workspace: string; state: 'invalid'; diagnostic: WorkflowViewDiagnostic };

// can_edit_overlay: the editor's routes (src/dashboard-workflow-editor.ts) answer on this listener.
export type WorkflowViewPayload = { workspaces: string[]; selection: WorkflowViewSelection | null; can_edit_overlay: boolean };

const INVALID = 'The workflow does not pass its checks. Run sf workflow validate with the workspace for the details.';
const UNLOADED = 'The workflow could not be loaded.';
const TEMPLATE_LABEL = /^[a-z][a-z0-9_-]*\.yaml$/;
// A free-text value shown as it is only when it is a plain name: no separator of a path, no
// leading dot or tilde, no space. Anything else (a local path included) is NOT_SHOWN.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const NOT_SHOWN = '<may be a path: not shown>';

// A model ID as the schema's MODEL_PATTERN allows it, narrowed to what cannot be a path: plain
// names (letters, digits, ".", "_", "-", ":") with at most one "/" between two of them (a
// provider's "org/model"), and no drive letter ("C:") in front. A deeper or drive-led one is NOT_SHOWN.
const MODEL_ID = /^(?![A-Za-z]:)[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)?$/;

const shown = (pattern: RegExp) => (value: string | null | undefined): string | null | undefined =>
  (typeof value === 'string' && !pattern.test(value) ? NOT_SHOWN : value);
const plainOrNull = shown(PLAIN_NAME);
const modelOrNull = shown(MODEL_ID);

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

function stepView(value: Step, parent: string, workflow: Template): WorkflowViewStep {
  return {
    type: 'step', id: value.id, parent, executor: value.executor, executor_kind: workflow.bindings.executors?.[value.executor]?.kind ?? null, action: value.action,
    model: modelOrNull(value.model) ?? null, model_from: sourceOf(value, 'model', workflow), effort: plainOrNull(value.effort) ?? null, effort_from: sourceOf(value, 'effort', workflow), when: value.when === undefined ? null : conditionText(value.when),
    session: value.session === undefined ? null : sessionCopy(value.session), escalate: value.escalate ?? null,
    skills: [...(value.skills ?? [])], principles: [...(value.principles ?? [])], timeout_ms: value.timeout_ms ?? null,
    budget: value.budget === undefined ? null : budgetCopy(value.budget),
    optional: value.optional ?? false, enabled: value.enabled ?? true, floor: value.floor ?? null, command: value.command ?? null, lock: plainOrNull(value.lock) ?? null,
    ports: [...(value.ports ?? [])],
  };
}

// The flow's nodes in depth-first child order, each after its group.
function nodesOf(node: Node, parent: string | null, workflow: Template, into: WorkflowViewNode[] = []): WorkflowViewNode[] {
  if (!isGroup(node)) {
    into.push(stepView(node, parent ?? '', workflow));
    return into;
  }
  into.push({ type: 'group', id: node.id, kind: node.kind, join: node.kind === 'parallel' ? node.join : null, parent });
  for (const child of node.children) {
    nodesOf(child, node.id, workflow, into);
  }
  return into;
}

const capCopy = (value: Cap | undefined): WorkflowViewTransition['cap'] => (value === undefined ? null : typeof value === 'number' ? value : { setting: value.setting });

function transitionsOf(workflow: Template): WorkflowViewTransition[] {
  const placed = new Map(place(workflow.flow).map((entry) => [entry.node.id, entry]));
  return (workflow.transitions ?? []).map((edge): WorkflowViewTransition => {
    const from = placed.get(edge.from.node);
    const to = placed.get(edge.to);
    const direction = edge.from.node === edge.to ? 'self' : from !== undefined && to !== undefined && isBackward(from, to) ? 'backward' : 'forward';
    return { id: edge.id, from: edge.from.node, status: edge.from.status, to: edge.to, when: edge.when === undefined ? null : conditionText(edge.when), cap: capCopy(edge.cap), direction };
  });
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

// The Definition pane's document: the limits, the plan check's declared policy and the plan
// revision's declared patch (declaredPolicy, declaredRevision, as planning.task_check and
// planning.plan_revision, when the overlay sets them), the flow (stepDefinition), the transitions, and
// the bindings as their names, kinds and handlers (no action settings, no command bodies or credentials).
function definition(workflow: Template, edges: WorkflowViewTransition[], shownLimits: WorkflowViewLimits): Definition {
  const { executors = {}, actions = {}, commands = {} } = workflow.bindings;
  const declared = Object.entries({ [TASK_CHECK_STAGE]: declaredPolicy(workflow.planning), [PLAN_REVISION_STAGE]: declaredRevision(workflow.planning) }).filter(([, value]) => value !== undefined);
  return {
    schema_version: workflow.schema_version,
    id: workflow.id,
    limits: Object.fromEntries(Object.entries(shownLimits).filter(([key, value]) => value !== null || key === 'iterations' || key === 'cost_usd' || key === 'codex_tokens')),
    ...(declared.length > 0 ? { planning: Object.fromEntries(declared) } : {}),
    flow: nodeDefinition(workflow.flow),
    transitions: (workflow.transitions ?? []).map((edge, index) => ({
      id: edge.id, from: { node: edge.from.node, status: edge.from.status }, to: edge.to,
      ...(edge.when !== undefined ? { when: predicateCopy(edge.when) } : {}), ...(edges[index]!.cap !== null ? { cap: edges[index]!.cap } : {}),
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
// setting (settings; without them, a value not known) or its default.
function policyOf(stage: EffectivePlanningStage, settings: WorkflowCheckSettings | undefined): WorkflowViewCheckPolicy {
  const overlay = (value: string): WorkflowViewPolicyValue => ({ value, from: 'overlay', setting: null });
  // Without settings, an inherited value is not known: from its setting, value null.
  const inherited = (setting: string, value: string | null | undefined, set: boolean): WorkflowViewPolicyValue =>
    (settings === undefined ? { value: null, from: 'setting', setting } : { value: value ?? null, from: set ? 'setting' : 'default', setting });
  const switchOf = (setting: string, value: { value: string; set: boolean } | undefined): WorkflowViewPolicyValue => inherited(setting, value?.value, value?.set === true);
  const model = (stated: string | undefined, setting: string, value: string | undefined): WorkflowViewPolicyValue =>
    (stated !== undefined ? overlay(modelOrNull(stated)!) : inherited(setting, modelOrNull(value), value !== undefined));
  const effort = (stated: string | undefined, setting: string, value: string | undefined, set: boolean): WorkflowViewPolicyValue =>
    (stated !== undefined ? overlay(plainOrNull(stated)!) : inherited(setting, plainOrNull(value), set));
  return {
    enabled: stage.enabled !== undefined ? overlay(stage.enabled ? 'on' : 'off') : { value: 'on', from: 'default', setting: null },
    automatic: switchOf('SF_TASK_CHECK_AUTO', settings === undefined ? undefined : { value: settings.automatic.value ? 'on' : 'off', set: settings.automatic.set }),
    executor: stage.executor !== undefined ? overlay(stage.executor) : { value: 'default', from: 'default', setting: null },
    codex_beside: stage.executor !== undefined ? null : switchOf('SF_TASK_CHECK_CODEX', settings?.codexBeside),
    claude: {
      model: model(stage.claude?.model, 'SF_REVIEW_MODEL', settings?.reviewModel),
      effort: effort(stage.claude?.effort, 'SF_REVIEW_EFFORT', settings?.reviewEffort.value, settings?.reviewEffort.set === true),
    },
    codex: {
      model: model(stage.codex?.model, 'SF_CODEX_MODEL', settings?.codexModel),
      effort: effort(stage.codex?.effort, 'SF_CODEX_EFFORT', settings?.codexEffort, settings?.codexEffort !== undefined),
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
function revisionPolicyOf(stage: EffectivePlanningStage, entry: WorkspaceEntry | undefined, settings: WorkflowCheckSettings | undefined): WorkflowViewRevisionPolicy {
  const registered = entry?.plan_revision;
  const patch = Object.fromEntries(PLAN_REVISION_POLICY_FIELDS.filter((field) => stage[field] !== undefined).map((field) => [field, stage[field]])) as PlanRevisionPatch;
  const policy = sourcedRevisionPolicy(patch, registered === undefined ? undefined : { rounds: registered.rounds, ...(registered.force_majors !== undefined ? { forceMajors: registered.force_majors } : {}) }, {
    model: settings?.codexModel, effort: settings?.codexEffort,
  });
  return { ...policy, model: { ...policy.model, value: modelOrNull(policy.model.value) ?? null }, effort: { ...policy.effort, value: plainOrNull(policy.effort.value) ?? null } };
}

// The template's planning copied field by field, each loop's cap resolved for the workspace:
// plan_revision.rounds is the only cap known, the plan revision's rounds (the overlay's, else the
// registry entry's), kept when the revision is off, its loop enabled as the revision is; any other
// cap, or no value, gives null and a loop that is off. The task_check stage carries the plan check's
// policy for the workspace (policyOf), the plan_revision stage the revision's (revisionPolicyOf).
// The planning is described only: nothing here runs it.
function planningOf(planning: Planning, entry: WorkspaceEntry | undefined, settings: WorkflowCheckSettings | undefined): WorkflowViewPlanning {
  const revisionStage = planning.stages.find((stage) => stage.id === PLAN_REVISION_STAGE);
  const revision = revisionStage === undefined ? undefined : revisionPolicyOf(revisionStage, entry, settings);
  const loopOf = (loop: NonNullable<EffectivePlanningStage['loop']>): NonNullable<WorkflowViewPlanningStage['loop']> => {
    const rounds = loop.cap === 'plan_revision.rounds' ? revision?.rounds.value ?? entry?.plan_revision?.rounds ?? null : null;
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
      revision_policy: stage.id === PLAN_REVISION_STAGE ? revision! : null,
    })),
  };
}

// A loaded workflow's projection, as the page shows it: the effective workflow (loaded.workflow)
// copied by the allowlist above, with the template's planning, its caps resolved from the
// workspace's registry entry (entry; without it every cap is null) and the plan check's policy with
// the values it inherits from sf serve's settings (settings; without them, not known). The Workflow
// page's read and the editor's Preview and Save (src/workflow-overlay.ts) answer the same projection.
export function projectWorkflowView(workspace: string, loaded: LoadedWorkflow, entry?: WorkspaceEntry, settings?: WorkflowCheckSettings): WorkflowViewProjection {
  const { workflow } = loaded;
  const edges = transitionsOf(workflow);
  const shownLimits = limitsOf(workflow.limits);
  const yaml = stringify(definition(workflow, edges, shownLimits), { indent: 2, lineWidth: 0 });
  return {
    workspace, state: 'ok', template_id: workflow.id, schema_version: workflow.schema_version, overlay: loaded.overlay !== undefined,
    planning: workflow.planning === undefined ? null : planningOf(workflow.planning, entry, settings),
    nodes: nodesOf(workflow.flow, null, workflow), transitions: edges, limits: shownLimits, yaml, lines: stepLines(yaml),
  };
}

async function selection(workspace: string, configRoot: string, entry: WorkspaceEntry, settings: WorkflowCheckSettings | undefined): Promise<WorkflowViewSelection> {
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
  return projectWorkflowView(workspace, loaded, entry, settings);
}

// The registered workspaces, sorted, and the selection: the named workspace, else the first; none
// for an empty registry. undefined for a name that is not a workspace's or not registered (the
// route's empty 404). The registry's own failure is loadRegistry's FactoryError. canEdit: the
// payload's can_edit_overlay, true only where the editor's routes answer (the configured local
// listener), whatever the selection. config: sf serve's, for the values the plan check inherits
// (workflowCheckSettings); without it they are not known.
export async function readWorkflowView(workspace?: string, configRoot: string = configDir(), canEdit = false, config?: Parameters<typeof workflowCheckSettings>[0]): Promise<WorkflowViewPayload | undefined> {
  if (workspace !== undefined && !WORKSPACE_NAME_PATTERN.test(workspace)) {
    return undefined;
  }
  const registry = await loadRegistry(configRoot);
  const names = Object.keys(registry.workspaces).filter((name) => WORKSPACE_NAME_PATTERN.test(name)).sort();
  if (workspace !== undefined && !names.includes(workspace)) {
    return undefined;
  }
  const chosen = workspace ?? names[0];
  const settings = config === undefined ? undefined : workflowCheckSettings(config);
  return { workspaces: names, selection: chosen === undefined ? null : await selection(chosen, configRoot, registry.workspaces[chosen]!, settings), can_edit_overlay: canEdit };
}
