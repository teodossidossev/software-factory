// A workspace's effective workflow, built from up to three files (src/workflow-source.ts reads
// them): a repository template (factory/workflows/<id>.yaml), and as overlays of it in the settings
// folder the settings all workspaces share (workflows/_shared.yaml) and the workspace's own file
// (workflows/<workspace>.yaml). Which take part (loadWorkflow): without a file of its own the
// workspace inherits the shared one; a file that says extends: shared is merged over the shared one,
// which must exist; a file that extends a template is merged over that template alone, whatever the
// shared file holds; without either the workspace runs the classic template.
//
// Every file and the merged document of each layer are checked: the schema
// (src/workflow-schema.ts), then the references and the graph (src/workflow-graph.ts), and a literal
// model only on an agent step whose launch takes one. Every failure is a diagnostic naming the file
// that defines the field at fault, its one-based line and column, and the field's path in that file:
// an overlay's field (a patched step field, a binding entry, an inserted step) cites the overlay,
// everything else the template. No diagnostic quotes a supplied value or an excerpt of a file. A list of
// skills is a person's when a settings file or the Task wrote it, and refused for a skill that is not
// installed or a step that takes none; the template's own is not (src/workflow-graph.ts's ByPerson).
//
// The shared file is an overlay with less to set: limits.calibrated_budget and steps.<id>.preview are
// each workspace's own to turn on, a message after the merge is each workspace's own to send, and it
// extends a template. The workspace's file is merged over it
// by the same rules, the steps the shared file inserted counting as the template's (but for the
// preview, the template's handover step's alone).
//
// The merge: a binding entry of the overlay (an executor, an action, a command, a decision or a hook)
// adds a name or replaces the template's entry whole; a
// patch under steps replaces the named fields of a template step whole (null sets a nullable field
// to null), and its preview only on the template's builtin handover step, as the template declares
// it before the overlay changes anything; each insert_after entry puts a step after a step of a sequential group, a template
// step or an earlier insert, inserts after the same anchor in declaration order, each followed at
// once by the inserts anchored on it, but a message after: merge goes to the template's landing, in the
// file's order (insertPlace); planning.rules_max_bytes sets the budget of rule files on the
// template's planning; planning.task_check sets the plan check's policy on the
// template's task_check planning stage, field by field (a provider's model, effort and skills each,
// and Claude's max_turns),
// planning.plan_revision the plan revision's patch on its plan_revision stage, field by field,
// planning.approval the plan approval's mode on its approval stage (required is refused for the
// factory's own workspace, FACTORY_WORKSPACE, whose approval stays advisory), planning.request
// the plan source on its request stage and planning.planner_session the planner's skills on its
// planner_session stage; limits replaces the template's limits it names; reviews, which no template
// has, is set field by field, and an empty section says nothing. After every
// layer's changes each workspace's own step whose findings lead to a Fix gets its transition (connect).
//
// A Task's overrides (src/task-workflow.ts) patch the result as the last layer: each sets one field
// of a step of the effective flow, an inserted one too, and is cited by its one-based entry. Every
// layer (the template, then with the shared file, the workspace's and the Task's) is checked whole,
// so a patch is refused at the layer that breaks the workflow, also when a later one would mend it.
import { join } from 'node:path';
import { Document, isMap, isScalar } from 'yaml';
import type { z } from 'zod';
import { FactoryError } from './errors.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import { checkDecisionBindings } from './workflow-decision-policy.js';
import { type ByPerson, checkWorkflow, dropUnusedLists, hookProblems, insertPlace, messageFieldProblem, messageProblems, modelProblems, ownStep, ownStepProblems, type Path, planningSkillProblems, type Problem, runOnProblem, runOnProblems, sharedInsertProblems, skillProblems } from './workflow-graph.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, approvalMode, effectiveWorkflowSchema, goesToFix, type Group, isGroup, legacyEffectiveWorkflowSchema, MESSAGE_HANDLER, type Node, overlaySchema, PATCH_FIELDS, PLAN_REVISION_POLICY_FIELDS,
  PLAN_REVISION_STAGE, PLANNER_SESSION_POLICY_FIELDS, PLANNER_SESSION_STAGE, planningSource, PREVIEW_TARGET_ONLY, previewTargets, REQUEST_POLICY_FIELDS, REQUEST_STAGE, type Step, TASK_CHECK_STAGE, type Template, TEMPLATE_ONLY_FIELDS,
  templateSchema,
} from './workflow-schema.js';
import {
  type Diagnostic, diagnostic, fieldPath, type Origin, parseSource, readOverlay, readTemplate, settingsLabel, SHARED_BASE, SHARED_FILE, type Source, WorkflowError,
} from './workflow-source.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export { type Diagnostic, formatDiagnostic, WorkflowError } from './workflow-source.js';

const CLASSIC = 'classic';
const SHARED_LABEL = settingsLabel(SHARED_FILE);

// The validated merged template: its transitions in their order, then those of a workspace's own steps
// (connect; an overlay or a Task's overrides change none of the template's; the limits only an
// overlay's), its parallel groups' join filled in. The evaluator's input
// (src/workflow-evaluator.ts).
export type EffectiveWorkflow = Template;

// The layers of an effective workflow, in order: the template alone, the shared settings file merged
// over it, the workspace's overlay merged over that, the Task's overrides applied last; a layer is
// there only when its patch is (the Task's with at least one override).
export type Layer = 'template' | 'shared' | 'overlay' | 'task';
// A caller's change to one layer's checked document, made in place; the document is then checked
// again, and a problem cited where its field is defined (a field the hook set, at its step).
export type LayerHook = (workflow: Template, layer: Layer) => void;
// setIn: as on LoadedWorkflow, of this layer's workflow. cite: a problem at a path of this layer's
// workflow as a diagnostic, with the file, line and column where the value at that path was set.
export type CheckedLayer = { layer: Layer; label: string; workflow: Template; setIn?: (path: Path) => string | undefined; cite: (path: Path, message: string) => Diagnostic };

export type LoadedWorkflow = {
  // The effective workflow.
  workflow: EffectiveWorkflow;
  // The template's file name, the shared settings file's path in the settings folder when it takes
  // part, the path there of the overlay (the workspace's own file) when there is one, and the Task
  // file's label when its overrides make a layer.
  template: string;
  shared?: string;
  overlay?: string;
  task?: string;
  // The limits the overlay sets, by field, whatever their value (the template's own number too), when it sets any.
  overlayLimits?: readonly string[];
  // The label (as above) of the file that set the value at a path of the effective workflow: the
  // last one that did, a mapping or list's own when parts of it come from several. undefined where
  // no file sets a value (an omitted field, a default filled in). Always there on a workflow this
  // module built (BuiltWorkflow).
  setIn?: (path: Path) => string | undefined;
  // Each layer's effective workflow, built afresh from the sources read once, with the hook's
  // change checked; a WorkflowError carries the diagnostics.
  layers: (hook?: LayerHook) => CheckedLayer[];
};
export type BuiltWorkflow = LoadedWorkflow & Required<Pick<LoadedWorkflow, 'setIn'>>;

// Where an effective container came from, with the fields an overlay set on it.
type Provenance = { origin: Origin; fields: Map<string, Origin> };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Container = Json[] | { [key: string]: Json };

const isContainer = (value: unknown): value is Container => typeof value === 'object' && value !== null;
const isMapping = (value: unknown): value is { [key: string]: Json } => isContainer(value) && !Array.isArray(value);

// The value at a path, or undefined.
function valueAt(value: unknown, path: Path): unknown {
  let current = value;
  for (const key of path) {
    current = isContainer(current) && Object.hasOwn(current, key) ? (current as Record<string | number, unknown>)[key] : undefined;
  }
  return current;
}

type Issue = z.core.$ZodIssue;

// How far an option of a union missed the value: its unknown and missing fields, a field with
// another literal (a group's kind) and a wrong form of the value itself count; the option missing
// least is the one the value meant.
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

// A regular expression's source as zod reports it, without its slashes.
const bare = (pattern: unknown): string => String(pattern).replace(/^\/|\/$/g, '');

// The schema's issues as problems at paths of the checked value (prefix: the path of the value the
// issues are relative to), without the supplied values.
function issueProblems(issues: readonly Issue[], root: unknown, prefix: Path): Problem[] {
  const problems: Problem[] = [];
  for (const issue of issues) {
    const path: Path = [...prefix, ...(issue.path as (string | number)[])];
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
        problems.push({ path, message: `Must be ${issue.inclusive === true ? 'at most' : 'less than'} ${String(issue.maximum)}.` });
        break;
      default:
        problems.push({ path, message: issue.message });
    }
  }
  return problems;
}

// The value deep-copied into fresh containers, each recorded with its origin in provenance.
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

// The origin of an effective path: the container or field that defines it, followed down into its
// source for the rest of the path.
function originOf(root: Json, path: Path, provenance: WeakMap<object, Provenance>): Origin {
  let origin = provenance.get(root as object)!.origin;
  let value: unknown = root;
  for (const key of path) {
    const field = isContainer(value) && typeof key === 'string' ? provenance.get(value)?.fields.get(key) : undefined;
    const child = valueAt(value, [key]);
    origin = (isContainer(child) ? provenance.get(child)?.origin : undefined) ?? field ?? { source: origin.source, path: [...origin.path, key] };
    value = child;
  }
  return origin;
}

// The bindings of the steps a path of the effective document leads through: each step's action and
// executor entries.
function bindingsOn(root: Json, path: Path): Path[] {
  return path.flatMap((_key, index) => {
    const node = valueAt(root, path.slice(0, index + 1));
    return isMapping(node) && typeof node.action === 'string' && typeof node.executor === 'string' ? [['bindings', 'actions', node.action], ['bindings', 'executors', node.executor]] : [];
  });
}

// The effective document checked by the template schema and the graph; the parsed workflow, or
// the diagnostics, each cited where its field is defined (a problem with alternatives cites the
// first path the latest patch defines, the Task's overrides before the overlay before the shared
// file, if any). The shared file's own layer has passed when a later one is checked, so a problem
// found then at a field of the shared file was brought by the later patch: it is cited there, at the
// binding of the step it changed, else at the patch as a whole.
// registered: the installed skills' names the skills of every list that one of the patches wrote must be
// among, a step's and a planning stage's; the template's own lists are held to less (ByPerson).
function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, patches: readonly Source[], registered?: ReadonlySet<string>): Template {
  const cite = (problems: Problem[]): WorkflowError => new WorkflowError(problems.map((problem) => {
    const paths = [problem.path, ...(problem.alternatives ?? [])];
    const from = (all: Path[], source: Source): Origin | undefined => all.map((path) => originOf(root, path, provenance)).find((origin) => origin.source === source);
    const cited = patches.map((source) => from(paths, source)).find((origin) => origin !== undefined) ?? originOf(root, problem.path, provenance);
    const latest = patches[0];
    if (cited.source.label !== SHARED_LABEL || latest === undefined || latest === cited.source) {
      return diagnostic(cited, problem.message);
    }
    return diagnostic(from(paths.flatMap((path) => bindingsOn(root, path)), latest) ?? { source: latest, path: latest.doc === undefined ? ['overrides'] : [] }, problem.message);
  }));
  const byPerson: ByPerson = (path) => patches.includes(originOf(root, path, provenance).source);
  const workflow = checkTemplate(root, cite, registered, false, (checked) => [...modelProblems(checked), ...skillProblems(checked, byPerson), ...runOnProblems(checked)], byPerson);
  dropUnusedLists(workflow, byPerson);
  return workflow;
}

// A value checked as an effective workflow: the effective schema (the template's, the plan check's
// policy allowed on the task_check planning stage), then the references and the graph (a literal
// model only on an agent step, a person's skills only on a Claude or Codex one, each installed when registered
// is given, the planning stages' too: planningSkillProblems; byPerson: which lists are a person's, all without it), the steps' hooks (hookProblems: registered, on no human step and no builtin commit,
// handover or push), a workspace's own step (ownStepProblems), its messages after the merge (messageProblems) and the decision bindings against the registry (src/workflow-decision-policy.ts);
// cite turns the problems into the error thrown. The one validator of checkEffective and validateEffectiveWorkflow.
// legacy: a pinless snapshot's workflow, its skills under the rules it was written with (legacyEffectiveWorkflowSchema).
// launches: the models, the skills and the run_on no launch can apply (modelProblems, skillProblems, runOnProblems), of a loaded layer only: a snapshot's launch uses its setting.
function checkTemplate(value: unknown, cite: (problems: Problem[]) => WorkflowError, registered?: ReadonlySet<string>, legacy = false, launches: (workflow: Template) => Problem[] = () => [], byPerson?: ByPerson): Template {
  const parsed = (legacy ? legacyEffectiveWorkflowSchema : effectiveWorkflowSchema).safeParse(value);
  if (!parsed.success) {
    throw cite(issueProblems(parsed.error.issues, value, []));
  }
  const problems = [...checkWorkflow(parsed.data, registered, !legacy, byPerson), ...planningSkillProblems(parsed.data, registered, byPerson), ...hookProblems(parsed.data), ...ownStepProblems(parsed.data), ...messageProblems(parsed.data), ...checkDecisionBindings(parsed.data), ...launches(parsed.data)];
  if (problems.length > 0) {
    throw cite(problems);
  }
  return parsed.data;
}

// An effective workflow read back as a value (a job's frozen snapshot): the loader's checks of
// each layer (the template schema, then the references and the graph, a literal model only on an
// agent step, and the decision bindings) without reading the workspace's settings, an overlay or a template file. A
// WorkflowError carries the diagnostics, each at the field's path in the value (file: workflow),
// never a supplied value. legacy: a pinless snapshot's, without the skill selection's rules (checkTemplate).
export function validateEffectiveWorkflow(value: unknown, legacy = false): EffectiveWorkflow {
  return checkTemplate(value, (problems) => new WorkflowError(problems.map((problem) => ({ file: 'workflow', path: fieldPath(problem.path), message: problem.message }))), undefined, legacy);
}

// The steps of a flow by ID, the first of an ID that repeats.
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

// The overlay merged into root (the template's adopted copy, the shared file already merged for a
// workspace's file over it), in place: its limits, its reviews, its bindings, its step patches and its inserts.
// template: the template alone, which decides where a preview may go. Diagnostics for patches and
// inserts that name no fitting step.
function merge(root: Template, overlay: Source, provenance: WeakMap<object, Provenance>, template: Template): void {
  const value = overlaySchema.parse(overlay.value);
  const record = (target: object, field: string, item: unknown, path: Path): void => {
    const origin = { source: overlay, path };
    (target as Record<string, Json>)[field] = adopt(item, origin, provenance);
    provenance.get(target)!.fields.set(field, origin);
  };
  // A step the shared file inserted takes no preview either.
  const [declared, present] = [stepsById(template.flow), stepsById(root.flow)];
  const onInserts = Object.entries(value.steps ?? {}).filter(([id, patch]) => patch.preview !== undefined && present.has(id) && !declared.has(id)).map(([id]) => id);
  const misplaced = [...previewTargets(template, value.steps ?? {}), ...onInserts];
  const problems: Diagnostic[] = misplaced.map((id) => diagnostic({ source: overlay, path: ['steps', id, 'preview'] }, PREVIEW_TARGET_ONLY));
  for (const [field, limit] of Object.entries(value.limits ?? {})) { // the limits supplied alone, an explicit false or 0 too, each cited at its overlay field
    record(root.limits, field, limit, ['limits', field]);
  }
  for (const [field, word] of Object.entries(value.reviews ?? {})) { // an empty section makes none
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
  // The budget of rule files onto the template's planning, which no stage of it has.
  const rulesBytes = value.planning?.rules_max_bytes;
  if (rulesBytes !== undefined) {
    const at: Path = ['planning', 'rules_max_bytes'];
    if (root.planning === undefined) {
      problems.push(diagnostic({ source: overlay, path: at }, 'The template has no planning section.'));
    } else {
      record(root.planning, 'rules_max_bytes', rulesBytes, at);
    }
  }
  // The plan check's policy onto the template's task_check stage, by stage ID: enabled and executor
  // each, a provider's model, effort and skills and Claude's max_turns each on its own (an omitted one
  // stays the template's, which may declare the skills alone), each cited at its overlay field; no such stage is
  // refused at planning.task_check.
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
        for (const [key, item] of Object.entries(fields)) { // the schema's fields of this provider alone
          record(stage[name]!, key, item, at(name, key));
        }
      }
    }
  }
  // The plan revision's patch onto the template's plan_revision stage, the plan approval's mode onto
  // its approval stage, the plan source onto its request stage and the planner's skills onto its
  // planner_session stage, by stage ID, field by field, each cited at its overlay field; no such stage
  // is refused at planning.<stage>.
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
  // The template's steps by ID, and those of sequential groups with their group's children.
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
    const step = steps.get(id);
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
  // Each anchor's inserts in declaration order; then each sequential group's children rebuilt with
  // every step followed by its inserts, each of them by its own.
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
    const step = adopt(insert.step, { source: overlay, path: ['insert_after', index, 'step'] }, provenance) as unknown as Step;
    if (anchor === undefined) { // a message after the merge (insertPlace)
      if (root.landing!.steps === undefined) {
        record(root.landing!, 'steps', [], ['insert_after']);
      }
      root.landing!.steps!.push(step);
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

// The Task's overrides applied to root (the effective document after the overlay), in place, each
// field cited at its entry. An entry naming no step and enabled on a step that is not optional are
// refused here; the rest (declared executors, the action's executor, the model's form and its
// agent, the effort ladder of the resolved executor, resumes) is the checks of the effective
// document.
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

// The transition of a workspace's own step whose findings go to a Fix in the end, added to root after the
// template's, in place: <id>-fix from the step's findings to the step fix. Each field counts as set where
// the step is defined; an ID the template has already is the graph's to refuse.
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

// An overlay's problem at a template-only field (TEMPLATE_ONLY_FIELDS, by path), worded as such
// rather than as an unknown field; who: the overlay.
const templateOnly = (who: string) => (problem: Problem): Problem => {
  const field = problem.path.join('.');
  return TEMPLATE_ONLY_FIELDS.includes(field) ? { path: problem.path, message: `Template-only: ${who} cannot set ${field}.` } : problem;
};

// The schema's problem in the words of what it is about: an action's run_on (no text, or an empty one:
// runOnProblem), or a field of a message under insert_after (messageFieldProblem; an action that no settings file
// binds counts by its name, which is its handler's in classic.yaml); any other as it is. root: the value checked; shared: the shared file's under it.
function ownWorded(problem: Problem, root: unknown, shared: unknown): Problem {
  const [bindings, actions, name, settings, field] = problem.path;
  const action = bindings === 'insert_after' && name === 'step' && settings !== undefined ? valueAt(root, [...problem.path.slice(0, 3), 'action']) : undefined;
  if (typeof action === 'string' && ([root, shared].map((file) => valueAt(file, ['bindings', 'actions', action, 'handler'])).find((handler) => handler !== undefined) ?? action) === MESSAGE_HANDLER) {
    return messageFieldProblem(problem, problem.path.slice(0, 4));
  }
  return problem.path.length === 5 && bindings === 'bindings' && actions === 'actions' && settings === 'settings' && field === 'run_on'
    ? runOnProblem(name!, valueAt(root, ['bindings', 'actions', name!, 'handler']), valueAt(root, problem.path)) ?? problem : problem;
}

// A source's value checked by a schema; the parsed value or the diagnostics in that file, in the
// file's order, each problem worded by word first (an overlay's: templateOnly), then by ownWorded. refused: fields the file may not set, whatever their value, each reported once in its
// own words. shared: the shared file's value under a workspace's own.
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

// The workspace's own file checked: an overlay's shape. shared: the shared file that it is merged over.
const checkOverlay = (source: Source, shared: Source | undefined): Overlay => checkInput(source, overlaySchema, templateOnly('a workspace overlay'), [], shared?.value);

// The shared settings file checked: an overlay's shape without the fields each workspace turns on
// itself (the budget fuse's switch, a step's preview and an action's run_on), extending a template.
// The message on run_on names no action: the page shows it, and never repeats a key of this file.
// template: given, the file's inserts are checked against it (sharedInsertProblems).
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

// The Task's overrides as a source of the effective document: no file of its own to point into,
// its fields cited at their entries.
type TaskSource = Source & { overrides: readonly TaskOverride[] };
// The settings folder's files that take part: the shared one, the workspace's own over it.
type Overlays = { shared?: Source | undefined; overlay?: Source | undefined };
// registered: the installed skills' names the skills of a file or the Task must be among (loadWorkflow's members).
type Sources = Overlays & { template: Source; task: TaskSource | undefined; registered?: ReadonlySet<string> | undefined };
const LAYERS: readonly Layer[] = ['template', 'shared', 'overlay', 'task'];

// One layer's effective document and where its values come from, built afresh: the template, then up
// to the layer the shared file and the workspace's merged and the Task's overrides applied, the own
// steps' transitions added, checked; with a hook, the hook's change to that document checked again.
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
  // A file's value is checked against the file as written: a default its schema fills in (a preview's
  // readiness_path) is in the merged document alone. The Task's source holds no value to look in.
  const setIn = (path: Path): string | undefined => {
    const { source, path: field } = originOf(root, path, provenance);
    return valueAt(root, path) === undefined || (source !== task && valueAt(source.value, field) === undefined) ? undefined : source.label;
  };
  const cite = (path: Path, message: string): Diagnostic => diagnostic(originOf(root, path, provenance), message);
  const workflow = checkEffective(root, provenance, patches, sources.registered);
  if (hook === undefined) {
    return { workflow, setIn, cite };
  }
  hook(root as unknown as Template, layer);
  return { workflow: checkEffective(root, provenance, patches, sources.registered), setIn, cite };
}

// The effective workflow from the template's text (its file <templateId>.yaml), the settings
// folder's files and the Task's overrides: the template checked whole first, then each file's shape,
// each layer checked in turn.
function build(templateId: string, templateText: string, { shared, overlay }: Overlays, task: TaskWorkflow | undefined, workspace: string | undefined, registered?: ReadonlySet<string>): BuiltWorkflow {
  const template = parseSource(`${templateId}.yaml`, templateText);
  if (checkInput(template, templateSchema).id !== templateId) {
    throw new WorkflowError([diagnostic({ source: template, path: ['id'] }, 'The template\'s id must match its file name.')]);
  }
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
  // The factory's own workspace keeps the plan approval advisory: required as its effective mode is
  // refused, saved or supplied, at the file that set it.
  const approving = own?.planning?.approval?.mode === undefined ? { source: shared, mode: common?.planning?.approval?.mode } : { source: overlay, mode: own.planning.approval.mode };
  if (workspace === FACTORY_WORKSPACE && approving.source !== undefined && approving.mode === 'required') {
    throw new WorkflowError([diagnostic({ source: approving.source, path: ['planning', APPROVAL_STAGE, 'mode'] }, FACTORY_APPROVAL_ADVISORY)]);
  }
  const layers = LAYERS.flatMap((layer) => (sources[layer] === undefined ? [] : [{ layer, label: sources[layer].label }]));
  for (const { layer } of layers.slice(1)) {
    last = compose(sources, layer);
  }
  return {
    workflow: last.workflow, setIn: last.setIn, template: template.label, ...(shared !== undefined ? { shared: shared.label } : {}), ...(overlay !== undefined ? { overlay: overlay.label } : {}), ...(taskSource !== undefined ? { task: taskSource.label } : {}),
    ...(own?.limits !== undefined ? { overlayLimits: Object.keys(own.limits) } : {}),
    layers: (hook) => layers.map(({ layer, label }) => ({ layer, label, ...compose(sources, layer, hook) })),
  };
}

// The effective workflow from texts: a template (its file <templateId>.yaml), an optional settings
// file (a workspace's overlay, or with SHARED_FILE as its workspace the shared settings file alone)
// and the Task's overrides; a WorkflowError carries the diagnostics.
export function buildWorkflow(templateId: string, templateText: string, overlay?: { workspace: string; text: string }, task?: TaskWorkflow): BuiltWorkflow {
  const source = overlay === undefined ? undefined : parseSource(settingsLabel(overlay.workspace), overlay.text);
  return overlay?.workspace === SHARED_FILE ? build(templateId, templateText, { shared: source }, task, undefined) : build(templateId, templateText, { overlay: source }, task, overlay?.workspace);
}

// The installed skills' names a membership check reads (src/skills.ts's skillMembers).
export type SkillMembers = () => Promise<ReadonlySet<string>>;

// Whether a file's value names a skill: a nonempty skills list at any depth.
const namesSkills = (value: unknown): boolean => (Array.isArray(value) ? value.some(namesSkills)
  : isContainer(value) && Object.entries(value).some(([key, item]) => (key === 'skills' && Array.isArray(item) && item.length > 0) || namesSkills(item)));

// The refusal of required plan approval in the factory's own workspace.
export const FACTORY_APPROVAL_ADVISORY = `The ${FACTORY_WORKSPACE} workspace keeps plan approval advisory.`;

// The workspace's overlay file in the settings folder: <configRoot>/workflows/<workspace>.yaml.
export function workflowOverlayPath(configRoot: string, workspace: string): string {
  return join(configRoot, 'workflows', `${workspace}.yaml`);
}

// How loadWorkflow checks the plan revision's cap (checkRevisionCap): 'registry' reads the
// workspace's own entry in workspaces.json, only when the cap is needed; { rounds } is that entry's
// plan_revision.rounds as the caller read it (undefined: none).
export type CapCheck = 'registry' | { rounds: number | undefined };

// checkRevisionCap's refusals: no cap known, and a registry that cannot be read.
export const CAP_MISSING ='Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.';
export const CAP_REGISTRY_INVALID = 'Workspace registry is unreadable or invalid.';

// The plan revision turned on explicitly (enabled: true as merged from the settings folder's files)
// without rounds in any of them needs the workspace's plan_revision.rounds in workspaces.json as its
// cap; without it, or with a registry that cannot be read, the last file that turned the revision on
// is refused at planning.plan_revision.rounds (the position of plan_revision, as the field is
// omitted). Anything else needs nothing: rounds alone, an inherited enablement (the entry's
// plan_revision brings its rounds) or a disablement.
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

// The refusal of a Task's workflow that names another template than the settings folder's files
// resolve to (label: the Task file's; shared: whether the shared settings file names the template).
export const otherTemplate = (label: string, shared: boolean): WorkflowError => new WorkflowError([{ file: label, path: 'workflow', message: `The workflow must be the template the ${shared ? 'shared settings' : 'workspace'} file extends.` }]);

// The shared settings file, parsed, or the text supplied in its place; undefined when it does not exist.
async function readShared(configRoot: string, supplied?: string): Promise<Source | undefined> {
  const text = supplied ?? await readOverlay(configRoot, SHARED_FILE);
  return text === undefined ? undefined : parseSource(SHARED_LABEL, text);
}

// The workspace's effective workflow, checked, with the Task's workflow and overrides when given:
// the shared settings file takes part when the workspace has no file of its own or its file extends
// it, and is not even read when the workspace's file extends a template. The template is the one
// these files resolve to, which a Task's workflow must name too, else the Task's, else
// classic. workspace undefined (the Workflow page's "All workspaces", and ChatGPT's planning, which knows
// no workspace): the shared settings file alone over its template, no workspace's own file and no rule
// of one workspace (the cap, an approval that must stay advisory). supplied: a text to check instead of
// a file's (the dashboard's editor), read as the file would be, whatever the settings folder holds at
// its path: text, the overlay's; shared, the shared settings file's, where it takes part. caps: the plan
// revision's cap checked too (checkRevisionCap); without it the checks are structural only (a job's
// snapshot, the engine's routing). members: the installed skills' names (a claim's, Save's and sf
// workflow validate's opt-in), read once and only when a settings file or the Task names a skill, each
// layer's lists by them checked against the names before the next layer replaces them. A WorkflowError carries the diagnostics.
export async function loadWorkflow(workspace: string | undefined, configRoot: string = configDir(), task?: TaskWorkflow, supplied?: { text?: string; shared?: string }, caps?: CapCheck, members?: SkillMembers): Promise<BuiltWorkflow> {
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
  const selected = task?.workflow;
  const extending = shared ?? overlay; // the file that names the template
  const extended = shared !== undefined ? checkShared(shared).extends : base;
  const templateId = extended ?? selected ?? CLASSIC;
  const templateText = await readTemplate(templateId);
  // A shared file that names no template is the fault to mend first, whatever the Task names.
  if (selected !== undefined && selected !== templateId && (shared === undefined || templateText !== undefined)) {
    throw otherTemplate(task!.label, shared !== undefined);
  }
  if (templateText === undefined) {
    throw new WorkflowError([extending !== undefined
      ? diagnostic({ source: extending, path: ['extends'] }, 'Unknown template.')
      : selected !== undefined ? { file: task!.label, path: 'workflow', message: 'Unknown template.' } : { file: `${CLASSIC}.yaml`, path: '(root)', message: 'The classic template is missing.' }]);
  }
  const named = [shared?.value, overlay?.value].some(namesSkills) || (task?.overrides ?? []).some(({ field, value }) => field === 'skills' && (value as string[]).length > 0);
  const loaded = build(templateId, templateText, { shared, overlay }, task, workspace, members !== undefined && named ? await members() : undefined);
  if (caps !== undefined && workspace !== undefined) {
    await checkRevisionCap({ shared, overlay }, workspace, configRoot, caps);
  }
  return loaded;
}

// The workflow as YAML: two-space indents, no line wrapping, mapping keys sorted, except that
// planning, the stages before the job, comes right before flow and landing, those after it, right after. The approval stage states its
// effective mode (approvalMode) and the request stage its plan source (planningSource), defaults included.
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
