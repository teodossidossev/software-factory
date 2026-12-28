// Builds a workflow from its files: a template or a complete definition of the workspace, the shared
// settings, the differences of an own file, the workspace overlay, the differences of an own file that
// starts from the workspace's default, and Task overrides. In this file a base is what the overlay
// changes.
// Check each layer before the next can hide its errors. Track field origins for diagnostics.
// Settings and Task skill lists are checked more strictly than template lists
// (ADR 0006, Who wrote a list decides).
import { join } from 'node:path';
import { Document, isMap, isScalar } from 'yaml';
import { FactoryError } from './errors.js';
import { ONLY_RUN_FILES } from './own-files.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import { checkDecisionBindings } from './workflow-decision-policy.js';
import { type ByPerson, checkWorkflow, dropUnusedLists, hookProblems, modelProblems, ownStepProblems, type Path, planningSkillProblems, type Problem, runOnProblems, skillProblems } from './workflow-graph.js';
import { checkDifferences, checkInput, checkOverlay, checkShared, isMapping, issueProblems, SET_IN_SETTINGS, stagesWith } from './workflow-input.js';
import { completeOwnFlow, expandOwn, expandStep, missingBindings, ownInputProblems, ownRouteProblems } from './workflow-own.js';
import { type Container, insertPlace, isContainer, type Json, messageFieldProblem, messageProblems, OTHER_PLAN_FIELD, planStepProblems, valueAt } from './workflow-places.js';
import { completeReaders, fixTransition, insertReaders, insertRefusals, kindProblems, kindsBefore, placeInserts, readersAfter } from './workflow-readers.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, approvalMode, effectiveWorkflowSchema, goesToFix, type Group, isGroup, legacyEffectiveWorkflowSchema, type Node, overlaySchema, ownWorkflowSchema, PATCH_FIELDS, PLAN_REVISION_POLICY_FIELDS,
  PLAN_REVISION_STAGE, PLANNER_SESSION_POLICY_FIELDS, PLANNER_SESSION_STAGE, planningSource, PREVIEW_TARGET_ONLY, previewTargets, REQUEST_POLICY_FIELDS, REQUEST_STAGE, type Step, TASK_CHECK_STAGE, type Template, templateSchema,
} from './workflow-schema.js';
import {
  CLASSIC, DEFAULT_BASE, type Diagnostic, diagnostic, differencesExtend, fieldPath, hasOwnWorkflow, isCompleteDefinition, type Origin, parseOwnWorkflow, parseSource, readOverlay, readOwnWorkflow, readTemplate, settingsLabel, SHARED_BASE, SHARED_FILE, type Source, WorkflowError,
} from './workflow-source.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export { type Diagnostic, formatDiagnostic, WorkflowError } from './workflow-source.js';

const SHARED_LABEL = settingsLabel(SHARED_FILE);

export type EffectiveWorkflow = Template;

// Only sources that take part get a layer. A Task gets one only if it overrides a field.
// A complete definition stands in the place of the template. own is the file that the settings change,
// over_default the one that changes the default with these settings.
export type Layer = 'template' | 'shared' | 'own' | 'overlay' | 'over_default' | 'task';
// Mutate the layer in place. The result is checked again using the input sources for diagnostics.
export type LayerHook = (workflow: Template, layer: Layer) => void;
// cite locates the field in its source file, with line and column when available.
export type CheckedLayer = { layer: Layer; label: string; workflow: Template; setIn?: (path: Path) => string | undefined; cite: (path: Path, message: string) => Diagnostic };

export type LoadedWorkflow = {
  // Its id is the installed template's, also under an own file of differences, because the engine
  // knows the template's routes, facts and review switches by it.
  workflow: EffectiveWorkflow;
  // The ID that a Task and the settings select this workflow by: the own file's, else the template's.
  id?: string;
  // Source labels used in diagnostics. template is the label of the own file, else of the template.
  template: string;
  // It is one of the workspace's own workflows.
  own?: true;
  // That own workflow is a complete definition, or it starts from a default that is one. Otherwise
  // its file holds differences from a template, the shared settings or the default.
  complete?: true;
  // Only for a supplied own file that is asked for alone: the settings extend it, and their changes
  // are left out here.
  extended?: true;
  // Only for a file that starts from the default: the own file that the settings extend. wrote says
  // whether that file set the value at a path, which its label does not tell where the factory filled
  // in what a complete definition leaves out.
  base?: { id: string; label: string; wrote: (path: Path) => boolean };
  shared?: string;
  overlay?: string;
  task?: string;
  // Limit fields set by the workspace overlay or its own workflows, even if they repeat a template
  // value.
  overlayLimits?: readonly string[];
  // The last source to set a path. Mixed containers keep their own source. What a complete
  // definition leaves out has its label too. So has the template's planning under an own file of
  // differences, whose readers tell the factory's lists from those of the settings by template.
  // Undefined for absent fields and schema defaults.
  setIn?: (path: Path) => string | undefined;
  // Rebuilds each present layer from the same source reads. Throws WorkflowError if a hook
  // makes the layer invalid.
  layers: (hook?: LayerHook) => CheckedLayer[];
};
export type BuiltWorkflow = LoadedWorkflow & Required<Pick<LoadedWorkflow, 'setIn' | 'id'>>;

type Provenance = { origin: Origin; fields: Map<string, Origin> };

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

// The bindings of the steps and the preview that a path leads through, and the executor of the action
// it stands in.
function bindingsOn(root: Json, path: Path): Path[] {
  const [section, map, name] = path;
  if (section === 'bindings' && map === 'actions' && name !== undefined) {
    const executor = valueAt(root, [section, map, name, 'executor']);
    return typeof executor === 'string' ? [['bindings', 'executors', executor]] : [];
  }
  return path.flatMap((_key, index) => {
    const node = valueAt(root, path.slice(0, index + 1));
    if (!isMapping(node)) {
      return [];
    }
    const { action, executor, command } = node;
    return [
      ...(typeof action === 'string' && typeof executor === 'string' ? [['bindings', 'actions', action], ['bindings', 'executors', executor]] : []),
      ...(typeof command === 'string' ? [['bindings', 'commands', command]] : []),
    ];
  });
}

// The fields of the step that a path leads into, first those that decide which others it takes.
function stepFieldsOn(root: Json, path: Path): Path[] {
  return path.flatMap((_key, index) => {
    const at = path.slice(0, index + 1);
    const node = valueAt(root, at);
    return isMapping(node) && typeof node.action === 'string' && typeof node.executor === 'string' ? [...new Set(['action', 'executor', ...Object.keys(node)])].map((field): Path => [...at, field]) : [];
  });
}

// When several fields could explain an error, prefer the latest patch that sets one.
// The lower files passed their own layer: the shared settings and an own file's differences, and under
// a file that starts from the default all files of the default. If a later patch breaks them, cite its
// step binding if possible, else what it changes on that step, otherwise the patch itself.
// A fault that the workspace's own workflow makes in a field it leaves out names the binding it writes.
// The executor that a step leaves out comes from its action. A fault of the place that an insert gives
// its step names that place in the insert's own file, also when a later patch brings the fault.
// changed says which steps before Implement a patch gives another kind.
function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, patches: readonly Source[], registered: ReadonlySet<string> | undefined, own: Source['own'], lower: ReadonlyArray<Source | undefined>, changed: readonly Diagnostic[]): Template {
  const wrote = ({ path }: Origin): boolean => valueAt(own?.written, path) !== undefined;
  const bindingsOf = ({ path, alternatives = [] }: Problem): Path[] => [
    ...alternatives.filter(([section]) => section === 'bindings'),
    ...(path.at(-1) === 'executor' ? [['bindings', 'actions', String(valueAt(root, [...path.slice(0, -1), 'action'])), 'executor']] : []),
  ];
  const cite = (problems: Problem[]): WorkflowError => new WorkflowError([...changed, ...problems.map((problem) => {
    const entry = problem.byInsert === true ? originOf(root, problem.path.slice(0, -1), provenance) : undefined;
    if (entry?.path[0] === 'insert_after') {
      return diagnostic({ source: entry.source, path: [...entry.path.slice(0, 2), 'after'] }, problem.message);
    }
    const paths = [problem.path, ...(problem.alternatives ?? [])];
    const from = (all: Path[], source: Source): Origin | undefined => all.map((path) => originOf(root, path, provenance)).find((origin) => origin.source === source);
    const stated = originOf(root, problem.path, provenance);
    const bound = stated.source.own === undefined || wrote(stated) ? undefined : bindingsOf(problem).map((path) => originOf(root, path, provenance)).find(wrote);
    const cited = patches.map((source) => from(paths, source)).find((origin) => origin !== undefined) ?? bound ?? stated;
    const latest = patches[0];
    if (!lower.includes(cited.source) || latest === undefined || latest === cited.source) {
      return diagnostic(cited, problem.message);
    }
    const nearby = [...paths.flatMap((path) => bindingsOn(root, path)), ...stepFieldsOn(root, problem.path)];
    return diagnostic(from(nearby, latest) ?? { source: latest, path: latest.doc === undefined ? ['overrides'] : [] }, problem.message);
  })]);
  // A person wrote the flow of an own workflow too. Its planning lists are the classic template's.
  const byPerson: ByPerson = (path) => {
    const { source } = originOf(root, path, provenance);
    return patches.includes(source) || (source.own !== undefined && path[0] === 'flow');
  };
  const workflow = checkTemplate(root, cite, registered, false, (checked) => [...modelProblems(checked), ...skillProblems(checked, byPerson), ...runOnProblems(checked)], byPerson, own?.classic);
  if (changed.length > 0) {
    throw new WorkflowError([...changed]);
  }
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
  const foreign = classic === undefined ? [] : completeOwnFlow(parsed.data, classic);
  if (foreign.length > 0) {
    throw cite(foreign);
  }
  completeReaders(parsed.data);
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
// The differences of an own file change the job alone, so they are refused outside it.
// Returns what gives a step before Implement another kind, to stand beside the faults of the result.
function merge(root: Template, overlay: Source, provenance: WeakMap<object, Provenance>, template: Template, jobAlone: boolean): Diagnostic[] {
  const value = overlaySchema.parse(overlay.value);
  const kinds = kindsBefore(root);
  // A binding can stand in a file below. All other paths here are of this file.
  const inFile = ({ path, message }: Problem): Diagnostic => diagnostic(path[0] === 'bindings' ? originOf(root as unknown as Json, path, provenance) : { source: overlay, path }, message);
  const record = (target: object, field: string, item: unknown, path: Path): void => {
    const origin = { source: overlay, path };
    (target as Record<string, Json>)[field] = adopt(item, origin, provenance);
    provenance.get(target)!.fields.set(field, origin);
  };
  // Job nodes take precedence over shared planning inserts with the same ID.
  const planned = new Map((root.planning?.steps ?? []).map((step) => [step.id, step]));
  const [declared, present] = [stepsById(template.flow), new Map([...(jobAlone ? [] : planned), ...stepsById(root.flow)])];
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
  // from is the place in the file for a binding that it does not write itself.
  const bind = (bindings: NonNullable<typeof value.bindings>, from?: Path): void => {
    for (const map of ['executors', 'actions', 'commands', 'decisions', 'hooks'] as const) {
      const entries = bindings[map];
      if (entries === undefined) {
        continue;
      }
      if (root.bindings[map] === undefined) {
        record(root.bindings, map, {}, from ?? ['bindings', map]);
      }
      for (const [name, entry] of Object.entries(entries)) {
        record(root.bindings[map]!, name, entry, from ?? ['bindings', map, name]);
      }
    }
  };
  bind(value.bindings ?? {});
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
    if (jobAlone && !steps.has(id)) {
      problems.push(diagnostic({ source: overlay, path: ['steps', id] }, SET_IN_SETTINGS.planning));
      continue;
    }
    for (const field of [...PATCH_FIELDS, 'preview'] as const) {
      if (Object.hasOwn(patch, field)) {
        record(step, field, patch[field], ['steps', id, field]);
      }
    }
  }
  (value.insert_before ?? []).forEach(({ step: { action } }, index) => bind(missingBindings(root.bindings, action), ['insert_before', index, 'step']));
  // The text of a command before Implement stands under the name of its step, which no file lists.
  const named = Object.fromEntries(Object.entries(root.bindings.commands ?? {}).filter(([name]) => originOf(root as unknown as Json, ['bindings', 'commands', name], provenance).path[0] !== 'insert_before'));
  const written: Problem[] = [];
  problems.push(...[...insertReaders(root, value.insert_before ?? [], (step, at) => {
    const commands = {};
    const expanded = expandStep(step, at, { actions: root.bindings.actions ?? {}, commands, named, problems: written });
    bind(step.shell === undefined ? {} : { commands }, at);
    return adopt(expanded, { source: overlay, path: at }, provenance) as unknown as Step;
  }), ...written].map(inFile));
  const behindReader = (refusal: ReturnType<typeof insertRefusals>, insert: Parameters<typeof refusal>[0], index: number): Diagnostic[] => {
    const message = refusal(insert);
    return message === undefined ? [] : [diagnostic({ source: overlay, path: ['insert_after', index, 'after'] }, message)];
  };
  const refusal = insertRefusals(root);
  const following = new Map<Step, Step[]>();
  const inserted = new Set<number>();
  const touched = new Set<Node[]>();
  (value.insert_after ?? []).forEach((insert, index) => {
    const behind = behindReader(refusal, insert, index);
    if (behind.length > 0) {
      problems.push(...behind);
      return;
    }
    const anchor = anchors.get(insert.after);
    const inJob = anchor !== undefined || steps.has(insert.after) || groups.has(insert.after);
    const outside = jobAlone && !inJob ? stagesWith(root, insert.after) : undefined;
    if (outside !== undefined) {
      problems.push(diagnostic({ source: overlay, path: ['insert_after', index, 'after'] }, SET_IN_SETTINGS[outside]));
      return;
    }
    const place = insertPlace(root, insert, inJob);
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
    inserted.add(index);
    following.set(anchor.step, [...(following.get(anchor.step) ?? []), step]);
    if (!anchors.has(step.id)) {
      anchors.set(step.id, { step, siblings: anchor.siblings });
    }
    touched.add(anchor.siblings);
  });
  const changed = kindProblems(root, kinds).map(inFile);
  if (problems.length > 0) {
    throw new WorkflowError([...problems, ...changed]);
  }
  const arranged = placeInserts(root, following);
  for (const siblings of touched) {
    siblings.splice(0, siblings.length, ...arranged(siblings));
  }
  // An insert into the job can be in one of the rows itself, and another one can name it.
  const made = insertRefusals(root);
  const refused = (value.insert_after ?? []).flatMap((insert, index) => (inserted.has(index) ? behindReader(made, insert, index) : []));
  if (refused.length > 0) {
    throw new WorkflowError([...refused, ...changed]);
  }
  return changed;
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

// Append the transition from the findings of each reader after Implement that takes one to Fix after the
// template transitions. Cite generated fields at the reader (ADR 0006, Where its findings lead).
function connect(root: Template, provenance: WeakMap<object, Provenance>): void {
  for (const { step, path } of readersAfter(root).readers.filter((reader) => goesToFix(reader.step))) {
    const origin = originOf(root as unknown as Json, path, provenance);
    if (root.transitions === undefined) {
      root.transitions = [];
      provenance.set(root.transitions, { origin, fields: new Map() });
    }
    root.transitions.push(adopt(fixTransition(step), origin, provenance) as unknown as NonNullable<Template['transitions']>[number]);
  }
}

// The files that make one workflow, under the workspace's settings and the Task. template is an
// installed one or a complete definition of the workspace. own holds the differences of an own file
// over the template or over the shared settings, over_default those of one that starts from the
// default, over the workspace's settings. id is the ID of the last of the two. under is the own file
// that those settings extend, of either kind.
type Base = { template: Source; shared?: Source | undefined; own?: Source | undefined; over_default?: Source; id?: string; under?: { id: string; source: Source } };
// The workspace's default: its settings, and what they change.
type Home = { base: Base; overlay: Source | undefined };
// Task overrides are cited by their one-based entry numbers, without YAML coordinates.
type TaskSource = Source & { overrides: readonly TaskOverride[] };
type Sources = Base & { overlay: Source | undefined; task: TaskSource | undefined; registered: ReadonlySet<string> | undefined };
const LAYERS: readonly Layer[] = ['template', 'shared', 'own', 'overlay', 'over_default', 'task'];
// The own file of differences that a selection of this workflow means.
const differencesOf = (base: Base): Source | undefined => base.over_default ?? base.own;
// The one file that a selection of this workflow means.
const labelOf = (base: Base): string => (differencesOf(base) ?? base.template).label;
const isOwn = (base: Base): boolean => differencesOf(base) !== undefined || base.template.own !== undefined;

type Composed = Pick<BuiltWorkflow, 'workflow' | 'setIn'> & Pick<CheckedLayer, 'cite'> & { wrote: (source: Source, path: Path) => boolean };
function compose(sources: Sources, layer: Layer, hook?: LayerHook): Composed {
  const provenance = new WeakMap<object, Provenance>();
  const root = adopt(sources.template.value, { source: sources.template, path: [] }, provenance);
  const upTo = <S extends Source>(source: S | undefined, of: Layer): S | undefined => (LAYERS.indexOf(of) <= LAYERS.indexOf(layer) ? source : undefined);
  const [shared, own, overlay, over, task] = [upTo(sources.shared, 'shared'), upTo(sources.own, 'own'), upTo(sources.overlay, 'overlay'), upTo(sources.over_default, 'over_default'), upTo(sources.task, 'task')];
  const changed = [shared, own, overlay, over].flatMap((source) => (
    source === undefined ? [] : merge(root as unknown as Template, source, provenance, sources.template.value as Template, source === own || source === over)));
  if (task !== undefined) {
    applyTask(root as unknown as Template, task, provenance);
  }
  connect(root as unknown as Template, provenance);
  const patches = [task, over, overlay, own, shared].filter((source): source is Source => source !== undefined);
  // Check the original YAML so defaults have no source. Task overrides are recorded separately.
  const setIn = (path: Path): string | undefined => {
    const { source, path: field } = originOf(root, path, provenance);
    return valueAt(root, path) === undefined || (source !== task && valueAt(source.value, field) === undefined) ? undefined
      : source === sources.template && path[0] === 'planning' ? labelOf(sources) : source.label;
  };
  const wrote = (source: Source, path: Path): boolean => {
    const origin = originOf(root, path, provenance);
    return origin.source === source && valueAt(source.own?.written ?? source.value, origin.path) !== undefined;
  };
  const cite = (path: Path, message: string): Diagnostic => diagnostic(originOf(root, path, provenance), message);
  const lower = over === undefined ? [shared, own] : [sources.template, shared, own, overlay, over];
  const effective = (): Template => checkEffective(root, provenance, patches, sources.registered, sources.template.own, lower, changed);
  const workflow = effective();
  if (hook === undefined) {
    return { workflow, setIn, cite, wrote };
  }
  hook(root as unknown as Template, layer);
  return { workflow: effective(), setIn, cite, wrote };
}

function templateSource(id: string, text: string): Source {
  const template = parseSource(`${id}.yaml`, text);
  if (checkInput(template, templateSchema).id !== id) {
    throw new WorkflowError([diagnostic({ source: template, path: ['id'] }, 'The template\'s id must match its file name.')]);
  }
  return template;
}

// Pass the workspace when its planning comes from this workflow.
function build(base: Base, overlay: Source | undefined, task: TaskWorkflow | undefined, workspace?: string, registered?: ReadonlySet<string>): BuiltWorkflow {
  const { template, shared } = base;
  const templateId = (template.value as Template).id;
  const taskSource = task === undefined || task.overrides.length === 0 ? undefined : { label: task.label, doc: undefined, lines: undefined, value: undefined, overrides: task.overrides };
  const sources: Sources = { ...base, overlay, task: taskSource, registered };
  let last = compose(sources, 'template');
  const common = shared === undefined ? undefined : checkShared(shared, last.workflow);
  const settings = overlay === undefined ? undefined : checkOverlay(overlay, shared);
  // An own file of differences is found by the settings' extends, so it is what they extend.
  if (overlay !== undefined && base.own === undefined && settings!.extends !== (shared === undefined ? templateId : SHARED_BASE)) {
    throw new WorkflowError([diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')]);
  }
  if (shared !== undefined && common!.extends !== templateId) {
    throw new WorkflowError([diagnostic({ source: shared, path: ['extends'] }, 'Unknown template.')]);
  }
  // Plan approval stays advisory in the factory workspace (ADR 0006, Overlay).
  const approving = settings?.planning?.approval?.mode === undefined ? { source: shared, mode: common?.planning?.approval?.mode } : { source: overlay, mode: settings.planning.approval.mode };
  if (workspace === FACTORY_WORKSPACE && approving.source !== undefined && approving.mode === 'required') {
    throw new WorkflowError([diagnostic({ source: approving.source, path: ['planning', APPROVAL_STAGE, 'mode'] }, FACTORY_APPROVAL_ADVISORY)]);
  }
  const layers = LAYERS.flatMap((layer) => (sources[layer] === undefined ? [] : [{ layer, label: sources[layer].label }]));
  for (const { layer } of layers.slice(1)) {
    last = compose(sources, layer);
  }
  const { under } = base;
  const { wrote } = last;
  const limited = [valueAt(template.own?.written, ['limits']), valueAt(base.own?.value, ['limits']), settings?.limits, valueAt(base.over_default?.value, ['limits'])].flatMap((limits) => Object.keys(limits ?? {}));
  return {
    workflow: last.workflow, setIn: last.setIn, id: base.id ?? templateId, template: labelOf(base), ...(isOwn(base) ? { own: true as const } : {}), ...(template.own !== undefined ? { complete: true as const } : {}), ...(shared !== undefined ? { shared: shared.label } : {}), ...(overlay !== undefined ? { overlay: overlay.label } : {}), ...(taskSource !== undefined ? { task: taskSource.label } : {}),
    ...(limited.length > 0 ? { overlayLimits: limited } : {}), ...(under === undefined ? {} : { base: { id: under.id, label: under.source.label, wrote: (path) => wrote(under.source, path) } }),
    layers: (hook) => layers.map(({ layer, label }) => ({ layer, label, ...compose(sources, layer, hook) })),
  };
}

// Pass SHARED_FILE as the workspace to validate text as shared settings. over is an own file that starts
// from the default which the other texts make. The workflow is then the one of a Task that names it.
export function buildWorkflow(templateId: string, templateText: string, overlay?: { workspace: string; text: string }, task?: TaskWorkflow, over?: { workspace: string; id: string; text: string }): BuiltWorkflow {
  const source = overlay === undefined ? undefined : parseSource(settingsLabel(overlay.workspace), overlay.text);
  const template = templateSource(templateId, templateText);
  const home: Home = overlay?.workspace === SHARED_FILE ? { base: { template, shared: source }, overlay: undefined } : { base: { template }, overlay: source };
  if (over === undefined) {
    return build(home.base, home.overlay, task, home.overlay === undefined ? undefined : overlay!.workspace);
  }
  return jobAlone(build(overDefault(parseOwnWorkflow(over.workspace, over.id, over.text), over.id, home), home.overlay, task));
}

// Planning and landing come from the workspace's default alone. An own file of differences is
// checked over those of its base, and another workflow of the workspace leaves them out.
function jobAlone(built: BuiltWorkflow): BuiltWorkflow {
  const job = ({ planning: _planning, landing: _landing, ...workflow }: Template): Template => workflow;
  return { ...built, workflow: job(built.workflow), layers: (hook) => built.layers(hook).map((layer) => ({ ...layer, workflow: job(layer.workflow) })) };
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
async function checkRevisionCap(shared: Source | undefined, overlay: Source | undefined, workspace: string, configRoot: string, caps: CapCheck): Promise<void> {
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

const NO_SHARED = `The shared settings file ${SHARED_LABEL} does not exist.`;
const ONLY_INSTALLED = 'Extend an installed template, shared or default.';
const NOT_THE_DEFAULT = 'This file starts from the workspace\'s default, so it cannot be the default. Extend an installed template or shared.';
const NAMES_DEFAULT = 'Leave this line out to run the workspace\'s default.';

// An own file of differences over the default, with the settings that the default has. The settings
// right under it give the words for a step that they place.
function overDefault(source: Source, id: string, { base, overlay }: Home): Base {
  checkDifferences(source, overlay ?? base.shared);
  const under = isOwn(base) ? { under: { id: base.id ?? (base.template.value as Template).id, source: differencesOf(base) ?? base.template } } : {};
  return { ...base, ...under, over_default: source, id };
}

async function overShared(shared: Source): Promise<Base> {
  const template = await findTemplate(checkShared(shared).extends);
  if (template === undefined) {
    throw new WorkflowError([diagnostic({ source: shared, path: ['extends'] }, 'Unknown template.')]);
  }
  return { template, shared };
}

// The base of an own file that holds only differences. An own file is no base for another one, also
// where a template has its name. home is the workspace's default, left out while that is looked for: a
// file that starts from it cannot be it.
async function overBase(source: Source, id: string, workspace: string, configRoot: string, supplied: SuppliedSources | undefined, home: Home | undefined): Promise<Base> {
  const refuse = (message: string): WorkflowError => new WorkflowError([diagnostic({ source, path: ['extends'] }, message)]);
  if (differencesExtend(source.value) === DEFAULT_BASE) {
    if (home === undefined) {
      throw refuse(NOT_THE_DEFAULT);
    }
    return overDefault(source, id, home);
  }
  const shared = differencesExtend(source.value) === SHARED_BASE ? await readShared(configRoot, supplied?.shared) : undefined;
  const { extends: base } = checkDifferences(source, shared);
  if (base === SHARED_BASE) {
    if (shared === undefined) {
      throw refuse(NO_SHARED);
    }
    return { ...await overShared(shared), own: source, id };
  }
  if (base === id || base === supplied?.own?.id || await hasOwnWorkflow(configRoot, workspace, base)) {
    throw refuse(ONLY_INSTALLED);
  }
  const template = await findTemplate(base);
  if (template === undefined) {
    throw refuse('Unknown template.');
  }
  return { template, own: source, id };
}

// The workspace's own workflows come first, so a template that a later factory brings never
// replaces one. Omit workspace to look among the templates alone, and home to look for the default.
async function findBase(id: string, workspace: string | undefined, configRoot: string, supplied: SuppliedSources | undefined, home?: Home): Promise<Base | undefined> {
  const source = workspace === undefined ? undefined : supplied?.own?.id === id ? parseOwnWorkflow(workspace, id, supplied.own.text) : await readOwnWorkflow(configRoot, workspace, id);
  if (workspace === undefined || source === undefined) {
    const template = await findTemplate(id);
    return template === undefined ? undefined : { template };
  }
  if (!isCompleteDefinition(source.value)) {
    return overBase(source, id, workspace, configRoot, supplied, home);
  }
  const written = checkInput(source, ownWorkflowSchema, undefined, ownInputProblems(source, id));
  const classic = (await classicTemplate()).value as Template;
  const { workflow, problems } = expandOwn(written, classic);
  if (problems.length > 0) {
    throw new WorkflowError(problems.map(({ path, message }) => diagnostic({ source, path }, message)));
  }
  return { template: { ...source, value: workflow, own: { written: source.value, classic } } };
}

// A complete definition has no planning and landing. Where the settings extend one, theirs change
// those of the classic template.
function staged(source: Source): Source {
  const { planning, landing } = source.own?.classic ?? {};
  return source.own === undefined ? source : { ...source, value: { ...(source.value as Template), planning, landing } };
}

// Omit workspace to use shared settings alone and skip workspace-specific checks.
// An overlay that extends a template or a complete definition bypasses shared settings, even if their
// text is supplied. An own file of differences reads them where it extends them itself.
// Without a settings base, the settings' workflow is classic.yaml.
// The settings change the base they extend and no other. They are checked whichever workflow the
// Task names, because planning, plan approval and landing messages always come from them.
// A Task without workflow, or with that same base, gets it with the settings' changes. So does a Task
// that names an own file over the default, with that file's differences over them, from the files
// that this call has read. Any other base stands alone under the Task's overrides.
// Supplied text replaces the corresponding file. Pass caps to check the revision cap of the settings
// for a Task that names no workflow or an own file of differences.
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
    throw new WorkflowError([diagnostic({ source: overlay!, path: ['extends'] }, NO_SHARED)]);
  }
  const found = shared !== undefined ? await overShared(shared) : base === undefined ? { template: await classicTemplate() } : await findBase(base, workspace, configRoot, supplied);
  if (found === undefined) {
    throw new WorkflowError([diagnostic({ source: overlay!, path: ['extends'] }, 'Unknown template.')]);
  }
  const home: Base = { ...found, template: staged(found.template) };
  let read: Promise<ReadonlySet<string>> | undefined;
  const registeredFor = async (...written: unknown[]): Promise<ReadonlySet<string> | undefined> => (members !== undefined && written.some(namesSkills) ? (read ??= members()) : undefined);
  const writtenIn = ({ template, shared: under, own, over_default: over }: Base): unknown[] => [template.own?.written, under?.value, own?.value, over?.value];
  const overrides = task?.overrides ?? [];
  const taskLists = overrides.map(({ field, value }) => ({ [field]: value }));
  if (supplied?.own?.alone === true && isOwn(found) && base === supplied.own.id) {
    return { ...jobAlone(build(found, undefined, task, undefined, await registeredFor(...writtenIn(found), ...taskLists))), extended: true };
  }
  const inForce = build(home, overlay, undefined, workspace, await registeredFor(...writtenIn(home), overlay?.value));
  const checkCap = async (): Promise<void> => (caps === undefined || workspace === undefined ? undefined : checkRevisionCap(home.shared, overlay, workspace, configRoot, caps));
  if (task?.workflow === undefined) {
    await checkCap();
  }
  const chosen = task?.workflow === undefined ? home : await findBase(task.workflow, workspace, configRoot, supplied, { base: home, overlay });
  if (chosen === undefined) {
    throw new WorkflowError([{ file: task!.label, path: 'workflow', message: task!.workflow === DEFAULT_BASE ? NAMES_DEFAULT : 'No workflow of this workspace and no template has this name.' }]);
  }
  if (task?.workflow !== undefined && differencesOf(chosen) !== undefined) {
    await checkCap();
  }
  if (chosen.over_default !== undefined) {
    return jobAlone(build(chosen, overlay, task, undefined, await registeredFor(...writtenIn(chosen), overlay?.value, ...taskLists)));
  }
  // One label is one file: an own workflow and a template of one name are two.
  if (labelOf(chosen) !== labelOf(home)) {
    const built = build(chosen, undefined, task, undefined, await registeredFor(...writtenIn(chosen), ...taskLists));
    return chosen.own === undefined ? built : jobAlone(built);
  }
  return overrides.length === 0 ? inForce : build(home, overlay, task, workspace, await registeredFor(...writtenIn(home), overlay?.value, ...taskLists));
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
