// Builds a workflow from a template or one of the workspace's own, shared settings, a workspace
// overlay and Task overrides. In this file a base is either of the first two.
// Check each layer before the next can hide its errors. Track field origins for diagnostics.
// Settings and Task skill lists are checked more strictly than template lists
// (ADR 0006, Who wrote a list decides).
import { join } from 'node:path';
import { Document, isMap, isScalar } from 'yaml';
import type { z } from 'zod';
import { FactoryError } from './errors.js';
import { ONLY_RUN_FILES, OWN_FILE_PATH, OWN_FILES_LIST } from './own-files.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import { checkDecisionBindings } from './workflow-decision-policy.js';
import { type ByPerson, checkWorkflow, dropUnusedLists, hookProblems, modelProblems, ownStep, ownStepProblems, type Path, planningSkillProblems, type Problem, runOnProblems, skillProblems } from './workflow-graph.js';
import { expandOwn, ownFlowProblems, ownInputProblems, ownRouteProblems } from './workflow-own.js';
import { type Container, insertPlace, isContainer, type Json, messageFieldProblem, messageProblems, OTHER_PLAN_FIELD, ownWorded, planStepProblems, sharedInsertProblems, valueAt } from './workflow-places.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, approvalMode, effectiveWorkflowSchema, goesToFix, type Group, isGroup, legacyEffectiveWorkflowSchema, type Node, overlaySchema, ownWorkflowSchema, PATCH_FIELDS, PLAN_REVISION_POLICY_FIELDS,
  PLAN_REVISION_STAGE, PLANNER_SESSION_POLICY_FIELDS, PLANNER_SESSION_STAGE, planningSource, PREVIEW_TARGET_ONLY, previewTargets, REQUEST_POLICY_FIELDS, REQUEST_STAGE, type Step, TASK_CHECK_STAGE, type Template, TEMPLATE_ONLY_FIELDS,
  templateSchema,
} from './workflow-schema.js';
import {
  CLASSIC, type Diagnostic, diagnostic, fieldPath, type Origin, parseOwnWorkflow, parseSource, readOverlay, readOwnWorkflow, readTemplate, settingsLabel, SHARED_BASE, SHARED_FILE, type Source, WorkflowError,
} from './workflow-source.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export { type Diagnostic, formatDiagnostic, WorkflowError } from './workflow-source.js';

const SHARED_LABEL = settingsLabel(SHARED_FILE);

export type EffectiveWorkflow = Template;

// Only sources that take part get a layer. A Task gets one only if it overrides a field.
export type Layer = 'template' | 'shared' | 'overlay' | 'task';
// Mutate the layer in place. The result is checked again using the input sources for diagnostics.
export type LayerHook = (workflow: Template, layer: Layer) => void;
// cite locates the field in its source file, with line and column when available.
export type CheckedLayer = { layer: Layer; label: string; workflow: Template; setIn?: (path: Path) => string | undefined; cite: (path: Path, message: string) => Diagnostic };

export type LoadedWorkflow = {
  workflow: EffectiveWorkflow;
  // Source labels used in diagnostics. template is the label of the base.
  template: string;
  // The base is one of the workspace's own workflows.
  own?: true;
  // Only for a supplied own file that is asked for alone: the settings extend it, and their changes
  // are left out here.
  extended?: true;
  shared?: string;
  overlay?: string;
  task?: string;
  // Limit fields set by the workspace overlay or its own workflow, even if they repeat a template
  // value.
  overlayLimits?: readonly string[];
  // The last source to set a path. Mixed containers keep their own source. What the workspace's own
  // workflow leaves out has its label too.
  // Undefined for absent fields and schema defaults.
  setIn?: (path: Path) => string | undefined;
  // Rebuilds each present layer from the same source reads. Throws WorkflowError if a hook
  // makes the layer invalid.
  layers: (hook?: LayerHook) => CheckedLayer[];
};
export type BuiltWorkflow = LoadedWorkflow & Required<Pick<LoadedWorkflow, 'setIn'>>;

type Provenance = { origin: Origin; fields: Map<string, Origin> };

const isMapping = (value: unknown): value is { [key: string]: Json } => isContainer(value) && !Array.isArray(value);

type Issue = z.core.$ZodIssue;

function miss(issues: readonly Issue[], value: unknown): number {
  let count = 0;
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys' && issue.path.length === 0) {
      count += issue.keys.length;
    } else if (issue.path.length === 0 && (issue.code === 'invalid_type' || issue.code === 'invalid_value')) {
      count += 1;
    } else if (issue.path.length === 1 && issue.code === 'invalid_value') {
      count += 1;
    } else if (issue.code === 'invalid_type' && issue.path.length === 1 && isContainer(value) && !Object.hasOwn(value, issue.path[0] as PropertyKey)) {
      count += 1;
    }
  }
  return count;
}

const bare = (pattern: unknown): string => String(pattern).replace(/^\/|\/$/g, '');

// Build diagnostics without echoing input values.
function issueProblems(issues: readonly Issue[], root: unknown, prefix: Path): Problem[] {
  const problems: Problem[] = [];
  for (const issue of issues) {
    const path: Path = [...prefix, ...(issue.path as (string | number)[])];
    if (issue.message === OWN_FILES_LIST || issue.message === OWN_FILE_PATH) {
      problems.push({ path, message: issue.message });
      continue;
    }
    switch (issue.code) {
      case 'unrecognized_keys':
        problems.push(...issue.keys.map((key) => ({ path: [...path, key], message: 'Unknown field.' })));
        break;
      case 'invalid_union': {
        if (issue.errors.length === 0) {
          problems.push({ path, message: 'Matches more than one form.' });
          break;
        }
        const value = valueAt(root, path);
        // Report errors for the form the input most resembles, so unrelated forms stay out.
        const options = issue.errors.map((option, index) => ({ option, index, miss: miss(option, value) }));
        options.sort((a, b) => a.miss - b.miss || a.option.length - b.option.length || a.index - b.index);
        problems.push(...issueProblems(options[0]!.option, root, path));
        break;
      }
      case 'invalid_key': {
        const pattern = issue.issues.find((inner) => inner.code === 'invalid_format' && 'pattern' in inner);
        problems.push({ path, message: pattern === undefined ? 'Invalid name.' : `Names must match ${bare((pattern as { pattern: string }).pattern)}.` });
        break;
      }
      case 'invalid_type': {
        const parent = valueAt(root, path.slice(0, -1));
        const missing = path.length > 0 && isContainer(parent) && !Array.isArray(parent) && !Object.hasOwn(parent, path.at(-1)!);
        problems.push({ path, message: missing ? 'Required field is missing.' : `Expected ${issue.expected}.` });
        break;
      }
      case 'invalid_value':
        problems.push({ path, message: `Expected ${issue.values.map((value) => JSON.stringify(value)).join(' or ')}.` });
        break;
      case 'invalid_format':
        problems.push({ path, message: 'pattern' in issue && issue.pattern !== undefined ? `Must match ${bare(issue.pattern)}.` : 'Invalid format.' });
        break;
      case 'too_small':
        problems.push({ path, message: issue.origin === 'string' ? 'Must not be empty.' : `Must be ${issue.inclusive === true ? 'at least' : 'greater than'} ${String(issue.minimum)}.` });
        break;
      case 'too_big':
        problems.push({ path, message: `Must be ${issue.inclusive === true ? 'at most' : 'less than'} ${String(issue.maximum)}${issue.origin === 'string' ? ' characters' : ''}.` });
        break;
      default:
        problems.push({ path, message: issue.message });
    }
  }
  return problems;
}

function adopt(value: unknown, origin: Origin, provenance: WeakMap<object, Provenance>): Json {
  if (!isContainer(value)) {
    return value as Json;
  }
  const copy: Container = Array.isArray(value)
    ? value.map((item, index) => adopt(item, { source: origin.source, path: [...origin.path, index] }, provenance))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, adopt(item, { source: origin.source, path: [...origin.path, key] }, provenance)]));
  provenance.set(copy, { origin, fields: new Map() });
  return copy;
}

function originOf(root: Json, path: Path, provenance: WeakMap<object, Provenance>): Origin {
  let origin = provenance.get(root as object)!.origin;
  let value: unknown = root;
  for (const key of path) {
    const field = isContainer(value) && typeof key === 'string' ? provenance.get(value)?.fields.get(key) : undefined;
    const child = valueAt(value, [key]);
    // A Task's override has no place inside its value.
    origin = (isContainer(child) ? provenance.get(child)?.origin : undefined) ?? field ?? (origin.source.doc === undefined ? origin : { source: origin.source, path: [...origin.path, key] });
    value = child;
  }
  return origin;
}

function bindingsOn(root: Json, path: Path): Path[] {
  return path.flatMap((_key, index) => {
    const node = valueAt(root, path.slice(0, index + 1));
    return isMapping(node) && typeof node.action === 'string' && typeof node.executor === 'string' ? [['bindings', 'actions', node.action], ['bindings', 'executors', node.executor]] : [];
  });
}

// When several fields could explain an error, prefer the latest patch that sets one.
// Shared settings passed their own layer. If a later patch breaks them, cite its step
// binding if possible, otherwise cite the patch itself.
// A fault that the workspace's own workflow makes in a field it leaves out names the binding it writes.
// The executor that a step leaves out comes from its action.
function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, patches: readonly Source[], registered: ReadonlySet<string> | undefined, own: Source['own']): Template {
  const wrote = ({ path }: Origin): boolean => valueAt(own?.written, path) !== undefined;
  const bindingsOf = ({ path, alternatives = [] }: Problem): Path[] => [
    ...alternatives.filter(([section]) => section === 'bindings'),
    ...(path.at(-1) === 'executor' ? [['bindings', 'actions', String(valueAt(root, [...path.slice(0, -1), 'action'])), 'executor']] : []),
  ];
  const cite = (problems: Problem[]): WorkflowError => new WorkflowError(problems.map((problem) => {
    const paths = [problem.path, ...(problem.alternatives ?? [])];
    const from = (all: Path[], source: Source): Origin | undefined => all.map((path) => originOf(root, path, provenance)).find((origin) => origin.source === source);
    const stated = originOf(root, problem.path, provenance);
    const bound = stated.source.own === undefined || wrote(stated) ? undefined : bindingsOf(problem).map((path) => originOf(root, path, provenance)).find(wrote);
    const cited = patches.map((source) => from(paths, source)).find((origin) => origin !== undefined) ?? bound ?? stated;
    const latest = patches[0];
    if (cited.source.label !== SHARED_LABEL || latest === undefined || latest === cited.source) {
      return diagnostic(cited, problem.message);
    }
    return diagnostic(from(paths.flatMap((path) => bindingsOn(root, path)), latest) ?? { source: latest, path: latest.doc === undefined ? ['overrides'] : [] }, problem.message);
  }));
  // A person wrote the flow of an own workflow too. Its planning lists are the classic template's.
  const byPerson: ByPerson = (path) => {
    const { source } = originOf(root, path, provenance);
    return patches.includes(source) || (source.own !== undefined && path[0] === 'flow');
  };
  const workflow = checkTemplate(root, cite, registered, false, (checked) => [...modelProblems(checked), ...skillProblems(checked, byPerson), ...runOnProblems(checked)], byPerson, own?.classic);
  dropUnusedLists(workflow, byPerson);
  return workflow;
}

// Loaded layers check whether launches can use the configured model, skills and run_on.
// A snapshot skips those launch checks. A pinless snapshot also uses relaxed step skill rules.
// Pass the classic template for a workspace's own workflow, which has rules of its own.
function checkTemplate(value: unknown, cite: (problems: Problem[]) => WorkflowError, registered?: ReadonlySet<string>, legacy = false, launches: (workflow: Template) => Problem[] = () => [], byPerson?: ByPerson, classic?: Template): Template {
  const parsed = (legacy ? legacyEffectiveWorkflowSchema : effectiveWorkflowSchema).safeParse(value);
  if (!parsed.success) {
    throw cite(issueProblems(parsed.error.issues, value, []));
  }
  const foreign = classic === undefined ? [] : ownFlowProblems(parsed.data, classic);
  if (foreign.length > 0) {
    throw cite(foreign);
  }
  const problems = [...checkWorkflow(parsed.data, registered, !legacy, byPerson, classic !== undefined), ...(classic === undefined ? [] : ownRouteProblems(parsed.data)), ...planningSkillProblems(parsed.data, registered, byPerson), ...hookProblems(parsed.data), ...ownStepProblems(parsed.data), ...messageProblems(parsed.data), ...planStepProblems(parsed.data), ...checkDecisionBindings(parsed.data), ...launches(parsed.data)];
  if (problems.length > 0) {
    throw cite(problems);
  }
  return parsed.data;
}

// Checks a frozen workflow without rereading settings or templates.
// WorkflowError diagnostics use paths in the snapshot under the label workflow.
export function validateEffectiveWorkflow(value: unknown, legacy = false): EffectiveWorkflow {
  return checkTemplate(value, (problems) => new WorkflowError(problems.map((problem) => ({ file: 'workflow', path: fieldPath(problem.path), message: problem.message }))), undefined, legacy);
}

function stepsById(flow: Group): Map<string, Step> {
  const steps = new Map<string, Step>();
  const visit = (node: Node): void => {
    if (isGroup(node)) {
      node.children.forEach(visit);
    } else if (!steps.has(node.id)) {
      steps.set(node.id, node);
    }
  };
  visit(flow);
  return steps;
}

// Merge in place. Check preview eligibility against the original template before applying patches.
function merge(root: Template, overlay: Source, provenance: WeakMap<object, Provenance>, template: Template): void {
  const value = overlaySchema.parse(overlay.value);
  const record = (target: object, field: string, item: unknown, path: Path): void => {
    const origin = { source: overlay, path };
    (target as Record<string, Json>)[field] = adopt(item, origin, provenance);
    provenance.get(target)!.fields.set(field, origin);
  };
  // Job nodes take precedence over shared planning inserts with the same ID.
  const planned = new Map((root.planning?.steps ?? []).map((step) => [step.id, step]));
  const [declared, present] = [stepsById(template.flow), new Map([...planned, ...stepsById(root.flow)])];
  const onInserts = Object.entries(value.steps ?? {}).filter(([id, patch]) => patch.preview !== undefined && present.has(id) && !declared.has(id)).map(([id]) => id);
  const misplaced = [...previewTargets(template, value.steps ?? {}), ...onInserts];
  const problems: Diagnostic[] = misplaced.map((id) => diagnostic({ source: overlay, path: ['steps', id, 'preview'] }, planned.has(id) ? OTHER_PLAN_FIELD : PREVIEW_TARGET_ONLY));
  for (const [field, limit] of Object.entries(value.limits ?? {})) {
    record(root.limits, field, limit, ['limits', field]);
  }
  for (const [field, word] of Object.entries(value.reviews ?? {})) {
    if (root.reviews === undefined) {
      record(root, 'reviews', {}, ['reviews']);
    }
    record(root.reviews!, field, word, ['reviews', field]);
  }
  for (const map of ['executors', 'actions', 'commands', 'decisions', 'hooks'] as const) {
    const entries = value.bindings?.[map];
    if (entries === undefined) {
      continue;
    }
    if (root.bindings[map] === undefined) {
      record(root.bindings, map, {}, ['bindings', map]);
    }
    for (const [name, entry] of Object.entries(entries)) {
      record(root.bindings[map]!, name, entry, ['bindings', map, name]);
    }
  }
  const rulesBytes = value.planning?.rules_max_bytes;
  if (rulesBytes !== undefined) {
    const at: Path = ['planning', 'rules_max_bytes'];
    if (root.planning === undefined) {
      problems.push(diagnostic({ source: overlay, path: at }, 'The template has no planning section.'));
    } else {
      record(root.planning, 'rules_max_bytes', rulesBytes, at);
    }
  }
  // Patch each checker setting separately so a workspace can inherit the others.
  const policy = value.planning?.task_check;
  if (policy !== undefined) {
    const stage = root.planning?.stages.find((item) => item.id === TASK_CHECK_STAGE);
    if (stage === undefined) {
      problems.push(diagnostic({ source: overlay, path: ['planning', TASK_CHECK_STAGE] }, 'The template has no task_check planning stage.'));
    } else {
      const at = (...field: string[]): Path => ['planning', TASK_CHECK_STAGE, ...field];
      for (const field of ['enabled', 'executor'] as const) {
        if (policy[field] !== undefined) {
          record(stage, field, policy[field], at(field));
        }
      }
      for (const name of ['claude', 'codex'] as const) {
        const fields = policy[name];
        if (fields === undefined) {
          continue;
        }
        if (stage[name] === undefined) {
          record(stage, name, {}, at(name));
        }
        for (const [key, item] of Object.entries(fields)) {
          record(stage[name]!, key, item, at(name, key));
        }
      }
    }
  }
  const stagePatches: Array<[string, Record<string, unknown> | undefined, readonly string[]]> = [
    [PLAN_REVISION_STAGE, value.planning?.plan_revision, PLAN_REVISION_POLICY_FIELDS], [APPROVAL_STAGE, value.planning?.approval, APPROVAL_POLICY_FIELDS],
    [REQUEST_STAGE, value.planning?.request, REQUEST_POLICY_FIELDS], [PLANNER_SESSION_STAGE, value.planning?.planner_session, PLANNER_SESSION_POLICY_FIELDS],
  ];
  for (const [id, patch, fields] of stagePatches) {
    const stage = patch === undefined ? undefined : root.planning?.stages.find((item) => item.id === id);
    if (patch !== undefined && stage === undefined) {
      problems.push(diagnostic({ source: overlay, path: ['planning', id] }, `The template has no ${id} planning stage.`));
    }
    for (const field of stage === undefined ? [] : fields.filter((name) => patch![name] !== undefined)) {
      record(stage!, field, patch![field], ['planning', id, field]);
    }
  }
  const steps = new Map<string, Step>();
  const anchors = new Map<string, { step: Step; siblings: Node[] }>();
  const groups = new Set<string>();
  const visit = (group: Group): void => {
    for (const child of group.children) {
      if (isGroup(child)) {
        groups.add(child.id);
        visit(child);
      } else {
        steps.set(child.id, child);
        if (group.kind === 'sequential') {
          anchors.set(child.id, { step: child, siblings: group.children });
        }
      }
    }
  };
  groups.add(root.flow.id);
  visit(root.flow);
  for (const [id, patch] of Object.entries(value.steps ?? {})) {
    const step = steps.get(id) ?? (groups.has(id) ? undefined : planned.get(id));
    if (step === undefined) {
      problems.push(diagnostic({ source: overlay, path: ['steps', id] }, groups.has(id) ? 'Only steps can be patched, not groups.' : 'Unknown template step.'));
      continue;
    }
    for (const field of [...PATCH_FIELDS, 'preview'] as const) {
      if (Object.hasOwn(patch, field)) {
        record(step, field, patch[field], ['steps', id, field]);
      }
    }
  }
  // Keep inserts at each anchor in file order, with each insert followed by its own inserts.
  const following = new Map<Step, Step[]>();
  const touched = new Set<Node[]>();
  (value.insert_after ?? []).forEach((insert, index) => {
    const anchor = anchors.get(insert.after);
    const place = insertPlace(root, insert, anchor !== undefined || steps.has(insert.after) || groups.has(insert.after));
    if (typeof place === 'object' || (place === 'job' && anchor === undefined)) {
      const message = steps.has(insert.after) ? 'Inserts go after a step of a sequential group.' : groups.has(insert.after) ? 'Inserts go after a step, not a group.' : 'Unknown step.';
      const refused = typeof place === 'object' ? place : { path: ['after'], message };
      problems.push(diagnostic({ source: overlay, path: ['insert_after', index, ...refused.path] }, refused.message));
      return;
    }
    if (place !== 'job' && insert.step.files !== undefined) {
      const path: Path = ['insert_after', index, 'step', 'files'];
      const message = place === 'planning' ? OTHER_PLAN_FIELD : messageFieldProblem({ path, message: ONLY_RUN_FILES }, path).message;
      problems.push(diagnostic({ source: overlay, path }, message));
      return;
    }
    const step = adopt(insert.step, { source: overlay, path: ['insert_after', index, 'step'] }, provenance) as unknown as Step;
    if (anchor === undefined) {
      const section = place === 'planning' ? root.planning! : root.landing!;
      if (section.steps === undefined) {
        record(section, 'steps', [], ['insert_after']);
      }
      section.steps!.push(step);
      return;
    }
    following.set(anchor.step, [...(following.get(anchor.step) ?? []), step]);
    if (!anchors.has(step.id)) {
      anchors.set(step.id, { step, siblings: anchor.siblings });
    }
    touched.add(anchor.siblings);
  });
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  const expand = (step: Step): Node[] => (following.get(step) ?? []).flatMap((inserted) => [inserted, ...expand(inserted)]);
  for (const siblings of touched) {
    siblings.splice(0, siblings.length, ...siblings.flatMap((child) => (isGroup(child) ? [child] : [child, ...expand(child)])));
  }
}

function applyTask(root: Template, task: TaskSource, provenance: WeakMap<object, Provenance>): void {
  const steps = new Map<string, Step>();
  const groups = new Set<string>();
  const visit = (node: Node): void => {
    if (isGroup(node)) {
      groups.add(node.id);
      node.children.forEach(visit);
    } else if (!steps.has(node.id)) {
      steps.set(node.id, node);
    }
  };
  visit(root.flow);
  const problems: Diagnostic[] = [];
  for (const override of task.overrides) {
    const origin: Origin = { source: task, path: [`overrides entry ${override.entry}`] };
    const step = steps.get(override.step);
    if (step === undefined) {
      problems.push(diagnostic(origin, groups.has(override.step) ? 'Only steps can be overridden, not groups.' : 'Unknown step.'));
    } else if (override.field === 'enabled' && step.optional !== true) {
      problems.push(diagnostic(origin, 'Only an optional step can be turned on or off.'));
    } else {
      (step as Record<string, unknown>)[override.field] = override.value;
      provenance.get(step)!.fields.set(override.field, origin);
    }
  }
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
}

// Append the transition from the workspace step's findings to Fix after the template transitions.
// Cite generated fields at the workspace step (ADR 0006, Where its findings lead).
function connect(root: Template, provenance: WeakMap<object, Provenance>): void {
  const own = ownStep(root);
  if (own === undefined || !goesToFix(own.step)) {
    return;
  }
  const origin = originOf(root as unknown as Json, own.path, provenance);
  if (root.transitions === undefined) {
    root.transitions = [];
    provenance.set(root.transitions, { origin, fields: new Map() });
  }
  const transition = adopt({ id: `${own.step.id}-fix`, from: { node: own.step.id, status: 'findings' }, to: 'fix' }, origin, provenance) as object;
  root.transitions.push(transition as NonNullable<Template['transitions']>[number]);
}

const templateOnly = (who: string) => (problem: Problem): Problem => {
  const field = problem.path.join('.');
  return TEMPLATE_ONLY_FIELDS.includes(field) ? { path: problem.path, message: `Template-only: ${who} cannot set ${field}.` } : problem;
};

// Explicitly refused fields replace schema errors at the same path or below it.
function checkInput<T>(source: Source, schema: z.ZodType<T>, word: (problem: Problem) => Problem = (problem) => problem, refused: readonly Problem[] = [], shared?: unknown): T {
  const parsed = schema.safeParse(source.value);
  if (!parsed.success || refused.length > 0) {
    const inRefused = ({ path }: Problem): boolean => refused.some((field) => field.path.every((key, index) => path[index] === key));
    const problems = [...refused, ...issueProblems(parsed.error?.issues ?? [], source.value, []).filter((problem) => !inRefused(problem)).map((problem) => ownWorded(word(problem), source.value, shared))];
    const diagnostics = problems.map((problem) => diagnostic({ source, path: problem.path }, problem.message));
    throw new WorkflowError(diagnostics.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0)));
  }
  return parsed.data;
}

type Overlay = z.output<typeof overlaySchema>;

const checkOverlay = (source: Source, shared: Source | undefined): Overlay => checkInput(source, overlaySchema, templateOnly('a workspace overlay'), [], shared?.value);

// The shared file leaves calibrated_budget, preview, run_on and post-merge messages to workspaces
// (ADR 0006, What each workspace turns on itself and Who gives it).
// Omit the action name from the run_on message so the page keeps shared action names private.
function checkShared(source: Source, template?: Template): Overlay {
  const keysOf = (path: Path): string[] => {
    const value = valueAt(source.value, path);
    return isMapping(value) ? Object.keys(value) : [];
  };
  const own: Path[] = [
    ...keysOf(['steps']).map((id) => ['steps', id, 'preview']), ['limits', 'calibrated_budget'],
    ...keysOf(['bindings', 'actions']).map((name) => ['bindings', 'actions', name, 'settings', 'run_on']),
  ].filter((path) => {
    const parent = valueAt(source.value, path.slice(0, -1));
    return isMapping(parent) && Object.hasOwn(parent, path.at(-1)!);
  });
  const value = checkInput(source, overlaySchema, templateOnly('the shared settings file'), own.map((path) => ({ path, message: `Set per workspace: the shared settings file cannot set ${path.at(-1) === 'run_on' ? 'run_on' : path.join('.')}.` })));
  if (value.extends === SHARED_BASE) {
    throw new WorkflowError([diagnostic({ source, path: ['extends'] }, 'The shared settings file must extend a template.')]);
  }
  const outside = template === undefined ? [] : sharedInsertProblems(template, value.insert_after ?? [], value.bindings?.actions);
  if (outside.length > 0) {
    throw new WorkflowError(outside.map(({ path, message }) => diagnostic({ source, path }, message)));
  }
  return value;
}

// Task overrides are cited by their one-based entry numbers, without YAML coordinates.
type TaskSource = Source & { overrides: readonly TaskOverride[] };
type Overlays = { shared?: Source | undefined; overlay?: Source | undefined };
type Sources = Overlays & { template: Source; task: TaskSource | undefined; registered?: ReadonlySet<string> | undefined };
const LAYERS: readonly Layer[] = ['template', 'shared', 'overlay', 'task'];

function compose(sources: Sources, layer: Layer, hook?: LayerHook): Pick<BuiltWorkflow, 'workflow' | 'setIn'> & Pick<CheckedLayer, 'cite'> {
  const provenance = new WeakMap<object, Provenance>();
  const root = adopt(sources.template.value, { source: sources.template, path: [] }, provenance);
  const upTo = <S extends Source>(source: S | undefined, own: Layer): S | undefined => (LAYERS.indexOf(own) <= LAYERS.indexOf(layer) ? source : undefined);
  const [shared, overlay, task] = [upTo(sources.shared, 'shared'), upTo(sources.overlay, 'overlay'), upTo(sources.task, 'task')];
  for (const source of [shared, overlay]) {
    if (source !== undefined) {
      merge(root as unknown as Template, source, provenance, sources.template.value as Template);
    }
  }
  if (task !== undefined) {
    applyTask(root as unknown as Template, task, provenance);
  }
  connect(root as unknown as Template, provenance);
  const patches = [task, overlay, shared].filter((source): source is Source => source !== undefined);
  // Check the original YAML so defaults have no source. Task overrides are recorded separately.
  const setIn = (path: Path): string | undefined => {
    const { source, path: field } = originOf(root, path, provenance);
    return valueAt(root, path) === undefined || (source !== task && valueAt(source.value, field) === undefined) ? undefined : source.label;
  };
  const cite = (path: Path, message: string): Diagnostic => diagnostic(originOf(root, path, provenance), message);
  const effective = (): Template => checkEffective(root, provenance, patches, sources.registered, sources.template.own);
  const workflow = effective();
  if (hook === undefined) {
    return { workflow, setIn, cite };
  }
  hook(root as unknown as Template, layer);
  return { workflow: effective(), setIn, cite };
}

function templateSource(id: string, text: string): Source {
  const template = parseSource(`${id}.yaml`, text);
  if (checkInput(template, templateSchema).id !== id) {
    throw new WorkflowError([diagnostic({ source: template, path: ['id'] }, 'The template\'s id must match its file name.')]);
  }
  return template;
}

function build(template: Source, { shared, overlay }: Overlays, task: TaskWorkflow | undefined, workspace: string | undefined, registered?: ReadonlySet<string>): BuiltWorkflow {
  const templateId = (template.value as Template).id;
  const taskSource = task === undefined || task.overrides.length === 0 ? undefined : { label: task.label, doc: undefined, lines: undefined, value: undefined, overrides: task.overrides };
  const sources: Sources = { template, shared, overlay, task: taskSource, registered };
  let last = compose(sources, 'template');
  const common = shared === undefined ? undefined : checkShared(shared, last.workflow);
  const own = overlay === undefined ? undefined : checkOverlay(overlay, shared);
  if (overlay !== undefined && own!.extends !== (shared === undefined ? templateId : SHARED_BASE)) {
    throw new WorkflowError([diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')]);
  }
  if (shared !== undefined && common!.extends !== templateId) {
    throw new WorkflowError([diagnostic({ source: shared, path: ['extends'] }, 'Unknown template.')]);
  }
  // Plan approval stays advisory in the factory workspace (ADR 0006, Overlay).
  const approving = own?.planning?.approval?.mode === undefined ? { source: shared, mode: common?.planning?.approval?.mode } : { source: overlay, mode: own.planning.approval.mode };
  if (workspace === FACTORY_WORKSPACE && approving.source !== undefined && approving.mode === 'required') {
    throw new WorkflowError([diagnostic({ source: approving.source, path: ['planning', APPROVAL_STAGE, 'mode'] }, FACTORY_APPROVAL_ADVISORY)]);
  }
  const layers = LAYERS.flatMap((layer) => (sources[layer] === undefined ? [] : [{ layer, label: sources[layer].label }]));
  for (const { layer } of layers.slice(1)) {
    last = compose(sources, layer);
  }
  const limited = [valueAt(template.own?.written, ['limits']), own?.limits].flatMap((limits) => Object.keys(limits ?? {}));
  return {
    workflow: last.workflow, setIn: last.setIn, template: template.label, ...(template.own !== undefined ? { own: true as const } : {}), ...(shared !== undefined ? { shared: shared.label } : {}), ...(overlay !== undefined ? { overlay: overlay.label } : {}), ...(taskSource !== undefined ? { task: taskSource.label } : {}),
    ...(limited.length > 0 ? { overlayLimits: limited } : {}),
    layers: (hook) => layers.map(({ layer, label }) => ({ layer, label, ...compose(sources, layer, hook) })),
  };
}

// Pass SHARED_FILE as the workspace to validate text as shared settings.
export function buildWorkflow(templateId: string, templateText: string, overlay?: { workspace: string; text: string }, task?: TaskWorkflow): BuiltWorkflow {
  const source = overlay === undefined ? undefined : parseSource(settingsLabel(overlay.workspace), overlay.text);
  const template = templateSource(templateId, templateText);
  return overlay?.workspace === SHARED_FILE ? build(template, { shared: source }, task, undefined) : build(template, { overlay: source }, task, overlay?.workspace);
}

export type SkillMembers = () => Promise<ReadonlySet<string>>;

const namesSkills = (value: unknown): boolean => (Array.isArray(value) ? value.some(namesSkills)
  : isContainer(value) && Object.entries(value).some(([key, item]) => (key === 'skills' && Array.isArray(item) && item.length > 0) || namesSkills(item)));

export const FACTORY_APPROVAL_ADVISORY = `The ${FACTORY_WORKSPACE} workspace keeps plan approval advisory.`;

export function workflowOverlayPath(configRoot: string, workspace: string): string {
  return join(configRoot, 'workflows', `${workspace}.yaml`);
}

// Use registry for a lazy read, or pass rounds from the workspace entry.
// When rounds is undefined, the entry supplies no cap.
export type CapCheck = 'registry' | { rounds: number | undefined };

export const CAP_MISSING ='Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
export const CAP_REGISTRY_INVALID = 'Workspace registry is unreadable or invalid.';

// Explicit enablement in settings needs a registry cap if neither settings file sets rounds.
// Report a missing cap at plan_revision.rounds in the file that enabled revision.
async function checkRevisionCap({ shared, overlay }: Overlays, workspace: string, configRoot: string, caps: CapCheck): Promise<void> {
  const revisions = [overlay, shared].flatMap((source) => (source === undefined ? [] : [{ source, ...overlaySchema.parse(source.value).planning?.plan_revision }]));
  const deciding = revisions.find(({ enabled }) => enabled !== undefined);
  if (deciding?.enabled !== true || revisions.some((revision) => revision.rounds !== undefined)) {
    return;
  }
  const refuse = (message: string): WorkflowError => new WorkflowError([diagnostic({ source: deciding.source, path: ['planning', PLAN_REVISION_STAGE, 'rounds'] }, message)]);
  let rounds: number | undefined;
  if (caps === 'registry') {
    try {
      const { workspaces } = await loadRegistry(configRoot);
      rounds = Object.hasOwn(workspaces, workspace) ? workspaces[workspace]!.plan_revision?.rounds : undefined;
    } catch (error) {
      throw error instanceof FactoryError && error.code === 'registry_invalid' ? refuse(CAP_REGISTRY_INVALID) : error;
    }
  } else {
    rounds = caps.rounds;
  }
  if (rounds === undefined) {
    throw refuse(CAP_MISSING);
  }
}

async function readShared(configRoot: string, supplied?: string): Promise<Source | undefined> {
  const text = supplied ?? await readOverlay(configRoot, SHARED_FILE);
  return text === undefined ? undefined : parseSource(SHARED_LABEL, text);
}

async function findTemplate(id: string): Promise<Source | undefined> {
  const text = await readTemplate(id);
  return text === undefined ? undefined : templateSource(id, text);
}

async function classicTemplate(): Promise<Source> {
  const classic = await findTemplate(CLASSIC);
  if (classic === undefined) {
    throw new WorkflowError([{ file: `${CLASSIC}.yaml`, path: '(root)', message: 'The classic template is missing.' }]);
  }
  return classic;
}

// The text of one own workflow of the workspace, in place of the file of that ID or of none. With
// alone, a file that the settings extend comes without their changes, as extended says.
export type SuppliedOwn = { id: string; text: string; alone?: boolean };
// text and shared replace the workspace's and the shared settings file.
export type SuppliedSources = { text?: string; shared?: string; own?: SuppliedOwn };

// The workspace's own workflows come first, so a template that a later factory brings never
// replaces one. Omit workspace to look among the templates alone.
async function findBase(id: string, workspace: string | undefined, configRoot: string, supplied?: SuppliedOwn): Promise<Source | undefined> {
  const source = workspace === undefined ? undefined : supplied?.id === id ? parseOwnWorkflow(workspace, id, supplied.text) : await readOwnWorkflow(configRoot, workspace, id);
  if (source === undefined) {
    return findTemplate(id);
  }
  const written = checkInput(source, ownWorkflowSchema, undefined, ownInputProblems(source, id));
  const classic = (await classicTemplate()).value as Template;
  const { workflow, problems } = expandOwn(written, classic);
  if (problems.length > 0) {
    throw new WorkflowError(problems.map(({ path, message }) => diagnostic({ source, path }, message)));
  }
  return { ...source, value: workflow, own: { written: source.value, classic } };
}

// An own workflow has no planning and landing. Where the settings extend one, theirs change those
// of the classic template.
function staged(source: Source): Source {
  const { planning, landing } = source.own?.classic ?? {};
  return source.own === undefined ? source : { ...source, value: { ...(source.value as Template), planning, landing } };
}

// Omit workspace to use shared settings alone and skip workspace-specific checks.
// An overlay that extends a base bypasses shared settings, even if their text is supplied.
// Without a settings base, the settings' workflow is classic.yaml.
// The settings change the base they extend and no other. They are checked whichever workflow the
// Task names, because planning, plan approval and landing messages always come from them.
// A Task without workflow, or with that same base, gets it with the settings' changes. Any other
// base stands alone under the Task's overrides.
// Supplied text replaces the corresponding file. Pass caps to check the revision cap.
// Pass members to check skills. It runs once for nonempty skill lists that a person wrote.
export async function loadWorkflow(workspace: string | undefined, configRoot: string = configDir(), task?: TaskWorkflow, supplied?: SuppliedSources, caps?: CapCheck, members?: SkillMembers): Promise<BuiltWorkflow> {
  if (workspace !== undefined && !WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('bad_request', 'The workspace name is not valid.');
  }
  const text = workspace === undefined ? undefined : supplied?.text ?? await readOverlay(configRoot, workspace);
  const overlay = text === undefined ? undefined : parseSource(settingsLabel(workspace!), text);
  const shared = overlay === undefined || valueAt(overlay.value, ['extends']) === SHARED_BASE ? await readShared(configRoot, supplied?.shared) : undefined;
  const base = overlay === undefined ? undefined : checkOverlay(overlay, shared).extends;
  if (base === SHARED_BASE && shared === undefined) {
    throw new WorkflowError([diagnostic({ source: overlay!, path: ['extends'] }, `The shared settings file ${SHARED_LABEL} does not exist.`)]);
  }
  const extending = shared ?? overlay;
  const extended = shared !== undefined ? checkShared(shared).extends : base;
  const found = extended === undefined ? await classicTemplate() : await findBase(extended, shared === undefined ? workspace : undefined, configRoot, supplied?.own);
  if (found === undefined) {
    throw new WorkflowError([diagnostic({ source: extending!, path: ['extends'] }, 'Unknown template.')]);
  }
  const home = staged(found);
  let read: Promise<ReadonlySet<string>> | undefined;
  const registeredFor = async (...written: unknown[]): Promise<ReadonlySet<string> | undefined> => (members !== undefined && written.some(namesSkills) ? (read ??= members()) : undefined);
  const settings: unknown[] = [home.own?.written, shared?.value, overlay?.value];
  const overrides = task?.overrides ?? [];
  const taskLists = overrides.map(({ field, value }) => ({ [field]: value }));
  if (supplied?.own?.alone === true && found.own !== undefined && extended === supplied.own.id) {
    return { ...build(found, {}, task, workspace, await registeredFor(found.own.written, ...taskLists)), extended: true };
  }
  const inForce = build(home, { shared, overlay }, undefined, workspace, await registeredFor(...settings));
  if (caps !== undefined && workspace !== undefined) {
    await checkRevisionCap({ shared, overlay }, workspace, configRoot, caps);
  }
  const chosen = task?.workflow === undefined ? home : await findBase(task.workflow, workspace, configRoot, supplied?.own);
  if (chosen === undefined) {
    throw new WorkflowError([{ file: task!.label, path: 'workflow', message: 'No workflow of this workspace and no template has this name.' }]);
  }
  // One label is one file: an own workflow and a template of one name are two.
  if (chosen.label !== home.label) {
    return build(chosen, {}, task, workspace, await registeredFor(chosen.own?.written, ...taskLists));
  }
  return overrides.length === 0 ? inForce : build(home, { shared, overlay }, task, workspace, await registeredFor(...settings, ...taskLists));
}

// Put planning before flow and landing after it. Show effective approval and plan source defaults.
export function workflowYaml(workflow: Template): string {
  const effective = (stage: NonNullable<Template['planning']>['stages'][number]): typeof stage => (stage.id === APPROVAL_STAGE ? { ...stage, mode: approvalMode(workflow) }
    : stage.id === REQUEST_STAGE ? { ...stage, planning_source: planningSource(workflow) } : stage);
  const planning = workflow.planning === undefined ? undefined : { ...workflow.planning, stages: workflow.planning.stages.map(effective) };
  const doc = new Document(planning === undefined ? workflow : { ...workflow, planning }, { sortMapEntries: true });
  const root = doc.contents;
  if (isMap(root)) {
    const at = (key: string): number => root.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === key);
    for (const [key, offset] of [['planning', 0], ['landing', 1]] as const) {
      const [pair] = at(key) < 0 ? [] : root.items.splice(at(key), 1);
      root.items.splice(at('flow') + offset, 0, ...(pair === undefined ? [] : [pair]));
    }
  }
  return doc.toString({ indent: 2, lineWidth: 0 });
}
