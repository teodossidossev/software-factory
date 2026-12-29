// The checks of a merged workflow, the record of the file that set each of its fields, and the place in
// those files that a fault names. Also checks a frozen workflow, whose files are not read again.
import { checkDecisionBindings } from './workflow-decision-policy.js';
import { type ByPerson, checkWorkflow, dropUnusedLists, hookProblems, modelProblems, ownStepProblems, type Path, planningSkillProblems, type Problem, runOnProblems, skillProblems } from './workflow-graph.js';
import { isMapping, issueProblems } from './workflow-input.js';
import { completeOwnFlow, ownRouteProblems } from './workflow-own.js';
import { type Container, isContainer, type Json, messageProblems, planStepProblems, valueAt } from './workflow-places.js';
import { completeReaders, rowLengthProblems } from './workflow-readers.js';
import { effectiveWorkflowSchema, legacyEffectiveWorkflowSchema, type Template } from './workflow-schema.js';
import { type Diagnostic, diagnostic, fieldPath, type Origin, type Source, WorkflowError } from './workflow-source.js';
import type { EffectiveWorkflow } from './workflow.js';

export type Provenance = { origin: Origin; fields: Map<string, Origin> };

export function adopt(value: unknown, origin: Origin, provenance: WeakMap<object, Provenance>): Json {
  if (!isContainer(value)) {
    return value as Json;
  }
  const copy: Container = Array.isArray(value)
    ? value.map((item, index) => adopt(item, { source: origin.source, path: [...origin.path, index] }, provenance))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, adopt(item, { source: origin.source, path: [...origin.path, key] }, provenance)]));
  provenance.set(copy, { origin, fields: new Map() });
  return copy;
}

export function originOf(root: Json, path: Path, provenance: WeakMap<object, Provenance>): Origin {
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
// changed says which steps beside Implement a patch gives another kind.
export function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, patches: readonly Source[], registered: ReadonlySet<string> | undefined, own: Source['own'], lower: ReadonlyArray<Source | undefined>, changed: readonly Diagnostic[]): Template {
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
  const workflow = checkTemplate(root, cite, registered, false, (checked) => [...modelProblems(checked), ...skillProblems(checked, byPerson), ...runOnProblems(checked), ...rowLengthProblems(checked)], byPerson, own?.classic);
  if (changed.length > 0) {
    throw new WorkflowError([...changed]);
  }
  dropUnusedLists(workflow, byPerson);
  return workflow;
}

// Loaded layers check whether launches can use the configured model, skills and run_on, and whether one
// Fix can name every step of the row after Implement.
// A snapshot skips those checks. A pinless snapshot also uses relaxed step skill rules.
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
