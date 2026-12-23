// A workspace's effective workflow: its overlay (workflows/<workspace>.yaml in the settings
// folder) merged over the template it extends (factory/workflows/<id>.yaml), or the classic
// template alone when the workspace has no overlay. Both files and the merged document are
// checked: the schema (src/workflow-schema.ts), then the references and the graph
// (src/workflow-graph.ts), and a literal model only on an agent step whose launch takes one. Every failure is a diagnostic naming the file that defines the field at
// fault, its one-based line and column, and the field's path in that file: an overlay's field (a
// patched step field, a binding entry, an inserted step) cites the overlay, everything else the
// template. No diagnostic quotes a supplied value or an excerpt of a file.
//
// The YAML read is narrow: one YAML 1.2 document of the core schema, string keys and
// JSON-compatible values only (finite numbers); duplicate keys, aliases, merge keys (<<) and tags
// beyond the core ones are refused. The overlay is opened without following a symbolic link, and
// must be a regular file in a workflows folder that is not a symbolic link either; when the folder
// or the file does not exist the workspace runs the classic template.
//
// The merge: a binding entry of the overlay (an executor, an action, a command, a decision or a hook)
// adds a name or replaces the template's entry whole; a
// patch under steps replaces the named fields of a template step whole (null sets a nullable field
// to null), and its preview only on the template's builtin handover step, as the template declares
// it before the overlay changes anything; each insert_after entry puts a step after a step of a sequential group, a template
// step or an earlier insert, inserts after the same anchor in declaration order, each followed at
// once by the inserts anchored on it; planning.task_check sets the plan check's policy on the
// template's task_check planning stage, field by field (a provider's model and effort each),
// planning.plan_revision the plan revision's patch on its plan_revision stage, field by field,
// planning.approval the plan approval's mode on its approval stage (required is refused for the
// factory's own workspace, FACTORY_WORKSPACE, whose approval stays advisory) and planning.request
// the plan source on its request stage; limits replaces the template's limits it names.
//
// A Task's overrides (src/task-workflow.ts) patch the result as a third layer: each sets one field
// of a step of the effective flow, an inserted one too, and is cited by its one-based entry. Every
// layer (template, template and overlay, then the Task's) is checked whole, so a patch is refused at
// the layer that breaks the workflow.
import { constants, existsSync } from 'node:fs';
import { type FileHandle, lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Document, isAlias, isMap, isScalar, isSeq, LineCounter, type Node as YamlNode, parseDocument } from 'yaml';
import type { z } from 'zod';
import { FactoryError } from './errors.js';
import { configDir, loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';
import type { TaskOverride, TaskWorkflow } from './task-workflow.js';
import { checkDecisionBindings } from './workflow-decision-policy.js';
import { checkWorkflow, hookProblems, modelProblems, type Path, type Problem } from './workflow-graph.js';
import {
  APPROVAL_POLICY_FIELDS, APPROVAL_STAGE, approvalMode, effectiveWorkflowSchema, type Group, isGroup, legacyEffectiveWorkflowSchema, type Node, overlaySchema, PATCH_FIELDS, PLAN_REVISION_POLICY_FIELDS,
  PLAN_REVISION_STAGE, planningSource, PREVIEW_TARGET_ONLY, previewTargets, REQUEST_POLICY_FIELDS, REQUEST_STAGE, type Step, TASK_CHECK_STAGE, type Template, TEMPLATE_ONLY_FIELDS,
  templateSchema,
} from './workflow-schema.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

const CLASSIC = 'classic';
// The repository's templates, beside the compiled sources' package.
const TEMPLATES = fileURLToPath(new URL('../../workflows/', import.meta.url));
const CORE_TAGS: ReadonlySet<string> = new Set(['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((name) => `tag:yaml.org,2002:${name}`));

export type Diagnostic = { file: string; line?: number; column?: number; path: string; message: string };

export class WorkflowError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  // diagnostics: each line once, in their order.
  constructor(diagnostics: Diagnostic[]) {
    const lines = new Set<string>();
    const distinct = diagnostics.filter((diagnostic) => !lines.has(formatDiagnostic(diagnostic)) && lines.add(formatDiagnostic(diagnostic)));
    super([...lines].join('\n'));
    this.name = 'WorkflowError';
    this.diagnostics = distinct;
  }
}

// <file>:<line>:<column>: <field.path>: <message>, without the coordinates when they are unknown.
export function formatDiagnostic(diagnostic: Diagnostic): string {
  const at = diagnostic.line !== undefined && diagnostic.column !== undefined ? `:${diagnostic.line}:${diagnostic.column}` : '';
  return `${diagnostic.file}${at}: ${diagnostic.path}: ${diagnostic.message}`;
}

// The validated merged template: its transitions in their order (an overlay or a Task's overrides
// change none; the limits only an overlay's), its parallel groups' join filled in. The evaluator's input
// (src/workflow-evaluator.ts).
export type EffectiveWorkflow = Template;

// The layers of an effective workflow, in order: the template alone, the workspace's overlay merged
// over it, the Task's overrides applied over that; a layer is there only when its patch is (the
// Task's with at least one override).
export type Layer = 'template' | 'overlay' | 'task';
// A caller's change to one layer's checked document, made in place; the document is then checked
// again, and a problem cited where its field is defined (a field the hook set, at its step).
export type LayerHook = (workflow: Template, layer: Layer) => void;
export type CheckedLayer = { layer: Layer; label: string; workflow: Template };

export type LoadedWorkflow = {
  // The effective workflow.
  workflow: EffectiveWorkflow;
  // The template's file name, the overlay's path in the settings folder when there is one, and the
  // Task file's label when its overrides make a layer.
  template: string;
  overlay?: string;
  task?: string;
  // The limits the overlay sets, by field, whatever their value (the template's own number too), when it sets any.
  overlayLimits?: readonly string[];
  // Each layer's effective workflow, built afresh from the sources read once, with the hook's
  // change checked; a WorkflowError carries the diagnostics.
  layers: (hook?: LayerHook) => CheckedLayer[];
};

// A file read for a workflow: its label in diagnostics, its YAML document and line counter, and
// its value.
type Source = { label: string; doc: Document | undefined; lines: LineCounter | undefined; value: unknown };
type Origin = { source: Source; path: Path };
// Where an effective container came from, with the fields an overlay set on it.
type Provenance = { origin: Origin; fields: Map<string, Origin> };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Container = Json[] | { [key: string]: Json };

const isContainer = (value: unknown): value is Container => typeof value === 'object' && value !== null;
const fieldPath = (path: Path): string => (path.length === 0 ? '(root)' : path.join('.'));

// The one-based position of a path's field in a source: the key of a mapping's field, an item of a
// sequence, or the deepest existing node on the way when the field is missing; none without a
// document.
function position(source: Source, path: Path): { line?: number; column?: number } {
  let node: unknown = source.doc?.contents;
  let offset: number | undefined = (node as YamlNode | null | undefined)?.range?.[0];
  for (const key of path) {
    if (isMap(node)) {
      const pair = node.items.find((item) => isScalar(item.key) && item.key.value === key);
      if (pair === undefined) {
        break;
      }
      offset = (pair.key as YamlNode).range?.[0] ?? offset;
      node = pair.value;
    } else if (isSeq(node) && typeof key === 'number' && node.items[key] !== undefined) {
      node = node.items[key];
      offset = (node as YamlNode).range?.[0] ?? offset;
    } else {
      break;
    }
  }
  if (offset === undefined || source.lines === undefined) {
    return {};
  }
  const { line, col } = source.lines.linePos(offset);
  return { line, column: col };
}

function diagnostic(origin: Origin, message: string): Diagnostic {
  return { file: origin.source.label, ...position(origin.source, origin.path), path: fieldPath(origin.path), message };
}

// The refusals of the YAML read beyond the parser's own errors: aliases, merge keys, tags beyond
// the core ones, keys that are not strings, numbers that are not finite. A refused value is found
// at its path (cited at its field, as every diagnostic); a refused key at its own offset.
type Unsafe = { path: Path; offset?: number; message: string };

function unsafeNodes(node: unknown, path: Path, found: Unsafe[]): void {
  const key = (message: string, of: unknown): void => {
    const offset = (of as YamlNode | null)?.range?.[0];
    found.push({ path, ...(offset !== undefined ? { offset } : {}), message });
  };
  if (isAlias(node)) {
    found.push({ path, message: 'Aliases are not allowed.' });
    return;
  }
  const tag = (node as YamlNode | null)?.tag;
  if (tag !== undefined && !CORE_TAGS.has(tag)) {
    found.push({ path, message: 'Custom tags are not allowed.' });
    return;
  }
  if (isScalar(node)) {
    if (typeof node.value === 'number' && !Number.isFinite(node.value)) {
      found.push({ path, message: 'Numbers must be finite.' });
    } else if (node.value !== null && !['string', 'number', 'boolean'].includes(typeof node.value)) {
      found.push({ path, message: 'Values must be JSON-compatible.' });
    }
  } else if (isMap(node)) {
    for (const pair of node.items) {
      if (isAlias(pair.key)) {
        key('Aliases are not allowed.', pair.key);
      } else if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || (pair.key.tag !== undefined && !CORE_TAGS.has(pair.key.tag))) {
        key('Keys must be strings.', pair.key ?? node);
      } else if (pair.key.value === '<<') {
        found.push({ path: [...path, '<<'], message: 'Merge keys are not allowed.' });
      } else {
        unsafeNodes(pair.value, [...path, pair.key.value], found);
      }
    }
  } else if (isSeq(node)) {
    node.items.forEach((item, index) => unsafeNodes(item, [...path, index], found));
  }
}

const YAML_MESSAGES: Record<string, string> = {
  DUPLICATE_KEY: 'Duplicate key.',
  MULTIPLE_DOCS: 'Only one YAML document is allowed.',
};

// The file's text read as one safe YAML document, or its diagnostics.
function parseSource(label: string, text: string): Source {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true, merge: false, version: '1.2', schema: 'core', strict: true });
  const source: Source = { label, doc, lines, value: undefined };
  const at = (offset: number | undefined, path: Path, message: string): Diagnostic => {
    const where = offset === undefined ? undefined : lines.linePos(offset);
    return { file: label, ...(where !== undefined ? { line: where.line, column: where.col } : {}), path: fieldPath(path), message };
  };
  // An unresolved tag's warning is left to unsafeNodes, which names the field.
  const problems = [...doc.errors, ...doc.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')]
    .map((error) => at(error.pos[0], [], YAML_MESSAGES[error.code] ?? `Invalid YAML (${error.code}).`));
  if (doc.directives?.yaml.version !== '1.2') {
    problems.push(at(undefined, [], 'Only YAML 1.2 is accepted.'));
  }
  if (problems.length === 0) {
    const found: Unsafe[] = [];
    unsafeNodes(doc.contents, [], found);
    problems.push(...found.map((item) => (item.offset === undefined ? diagnostic({ source, path: item.path }, item.message) : at(item.offset, item.path, item.message))));
  }
  if (problems.length > 0) {
    throw new WorkflowError(problems);
  }
  source.value = doc.toJS({ maxAliasCount: 0 }) as unknown;
  return source;
}

// The value at a path, or undefined.
function valueAt(value: unknown, path: Path): unknown {
  let current = value;
  for (const key of path) {
    current = isContainer(current) ? (current as Record<string | number, unknown>)[key] : undefined;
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

// The effective document checked by the template schema and the graph; the parsed workflow, or
// the diagnostics, each cited where its field is defined (a problem with alternatives cites the
// first path the latest patch defines, the Task's overrides before the overlay, if any).
// registered: the registered skill IDs every step's skills must be among (checkWorkflow's).
function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, patches: readonly Source[], registered?: ReadonlySet<string>): Template {
  const cite = (problems: Problem[]): WorkflowError => new WorkflowError(problems.map((problem) => {
    const paths = [problem.path, ...(problem.alternatives ?? [])];
    const origins = paths.map((path) => originOf(root, path, provenance));
    const patched = patches.map((source) => origins.find((origin) => origin.source === source)).find((origin) => origin !== undefined);
    return diagnostic(patched ?? origins[0]!, problem.message);
  }));
  return checkTemplate(root, cite, registered, false, modelProblems);
}

// A value checked as an effective workflow: the effective schema (the template's, the plan check's
// policy allowed on the task_check planning stage), then the references and the graph (a literal
// model only on an agent step, skills only on a Claude or Codex one, each registered when registered
// is given), the steps' hooks (hookProblems: registered, on no human step and no builtin commit,
// handover or push) and the decision bindings against the registry (src/workflow-decision-policy.ts);
// cite turns the problems into the error thrown. The one validator of checkEffective and validateEffectiveWorkflow.
// legacy: a pinless snapshot's workflow, its skills under the rules it was written with (legacyEffectiveWorkflowSchema).
// launches: the models no launch can apply (modelProblems), of a loaded layer only: a snapshot's launch uses its setting.
function checkTemplate(value: unknown, cite: (problems: Problem[]) => WorkflowError, registered?: ReadonlySet<string>, legacy = false, launches: (workflow: Template) => Problem[] = () => []): Template {
  const parsed = (legacy ? legacyEffectiveWorkflowSchema : effectiveWorkflowSchema).safeParse(value);
  if (!parsed.success) {
    throw cite(issueProblems(parsed.error.issues, value, []));
  }
  const problems = [...checkWorkflow(parsed.data, registered, !legacy), ...hookProblems(parsed.data), ...checkDecisionBindings(parsed.data), ...launches(parsed.data)];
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

// The overlay merged into root (the template's adopted copy), in place: its limits, its
// bindings, its step patches and its inserts. Diagnostics for patches and inserts that name no fitting step.
function merge(root: Template, overlay: Source, provenance: WeakMap<object, Provenance>): void {
  const value = overlaySchema.parse(overlay.value);
  const record = (target: object, field: string, item: unknown, path: Path): void => {
    const origin = { source: overlay, path };
    (target as Record<string, Json>)[field] = adopt(item, origin, provenance);
    provenance.get(target)!.fields.set(field, origin);
  };
  const problems: Diagnostic[] = previewTargets(root, value.steps ?? {}).map((id) => diagnostic({ source: overlay, path: ['steps', id, 'preview'] }, PREVIEW_TARGET_ONLY));
  for (const [field, limit] of Object.entries(value.limits ?? {})) { // the limits supplied alone, an explicit false or 0 too, each cited at its overlay field
    record(root.limits, field, limit, ['limits', field]);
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
  // The plan check's policy onto the template's task_check stage, by stage ID: enabled and executor
  // each, a provider's model and effort each on its own (an omitted one stays the template's, which
  // declares none), each cited at its overlay field; no such stage is refused at planning.task_check.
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
        for (const key of ['model', 'effort'] as const) {
          if (fields[key] !== undefined) {
            record(stage[name]!, key, fields[key], at(name, key));
          }
        }
      }
    }
  }
  // The plan revision's patch onto the template's plan_revision stage, the plan approval's mode onto
  // its approval stage and the plan source onto its request stage, by stage ID, field by field, each
  // cited at its overlay field; no such stage is refused at planning.plan_revision, .approval or .request.
  const stagePatches: Array<[string, Record<string, unknown> | undefined, readonly string[]]> = [
    [PLAN_REVISION_STAGE, value.planning?.plan_revision, PLAN_REVISION_POLICY_FIELDS], [APPROVAL_STAGE, value.planning?.approval, APPROVAL_POLICY_FIELDS],
    [REQUEST_STAGE, value.planning?.request, REQUEST_POLICY_FIELDS],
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
    if (anchor === undefined) {
      const message = steps.has(insert.after) ? 'Inserts go after a step of a sequential group.' : groups.has(insert.after) ? 'Inserts go after a step, not a group.' : 'Unknown step.';
      problems.push(diagnostic({ source: overlay, path: ['insert_after', index, 'after'] }, message));
      return;
    }
    const step = adopt(insert.step, { source: overlay, path: ['insert_after', index, 'step'] }, provenance) as unknown as Step;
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

// An overlay's problem at a template-only field (TEMPLATE_ONLY_FIELDS, by path), worded as such
// rather than as an unknown field.
function templateOnly(problem: Problem): Problem {
  const field = problem.path.join('.');
  return TEMPLATE_ONLY_FIELDS.includes(field) ? { path: problem.path, message: `Template-only: a workspace overlay cannot set ${field}.` } : problem;
}

// A source's value checked by a schema; the parsed value or the diagnostics in that file, in the
// file's order, each problem worded by word first (an overlay's: templateOnly).
function checkInput<T>(source: Source, schema: z.ZodType<T>, word: (problem: Problem) => Problem = (problem) => problem): T {
  const parsed = schema.safeParse(source.value);
  if (!parsed.success) {
    const diagnostics = issueProblems(parsed.error.issues, source.value, []).map(word).map((problem) => diagnostic({ source, path: problem.path }, problem.message));
    throw new WorkflowError(diagnostics.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0)));
  }
  return parsed.data;
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'unknown error';

// The repository's template <id>.yaml; undefined when it does not exist.
async function readTemplate(id: string): Promise<string | undefined> {
  try {
    return await readFile(join(TEMPLATES, `${id}.yaml`), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw new WorkflowError([{ file: `${id}.yaml`, path: '(root)', message: `The template could not be read (${errorCode(error)}).` }]);
  }
}

// The overlay's text, or undefined when the workflows folder or the file does not exist. The
// folder is opened without following a link and the file is opened through that handle
// (/proc/self/fd), itself without following a link and without blocking on a FIFO: a folder or a
// file swapped for a link between the two opens is never followed. Without /proc the file is
// opened by its path, the same way, and only that swap of the folder goes unguarded.
async function readOverlay(root: string, label: string, workspace: string): Promise<string | undefined> {
  const fail = (message: string): WorkflowError => new WorkflowError([{ file: label, path: '(root)', message }]);
  let folder: FileHandle;
  try {
    folder = await open(join(root, 'workflows'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return undefined;
    }
    // Linux answers ENOTDIR for a link as for a file; lstat only words the refusal.
    const link = code === 'ELOOP' || (code === 'ENOTDIR' && (await lstat(join(root, 'workflows')).then((stats) => stats.isSymbolicLink(), () => false)));
    throw fail(link ? 'The workflows folder is a symbolic link.' : code === 'ENOTDIR' ? 'The workflows folder is not a folder.' : `The workflows folder could not be read (${code}).`);
  }
  try {
    const pinned = `/proc/self/fd/${folder.fd}`;
    const base = existsSync(pinned) ? pinned : join(root, 'workflows');
    let file: FileHandle;
    try {
      file = await open(`${base}/${workspace}.yaml`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return undefined;
      }
      throw fail(code === 'ELOOP' ? 'The workflow file is a symbolic link.' : `The workflow file could not be read (${code}).`);
    }
    try {
      if (!(await file.stat()).isFile()) {
        throw fail('The workflow file is not a regular file.');
      }
      return await file.readFile('utf8');
    } catch (error) {
      throw error instanceof WorkflowError ? error : fail(`The workflow file could not be read (${errorCode(error)}).`);
    } finally {
      await file.close();
    }
  } finally {
    await folder.close();
  }
}

// The Task's overrides as a source of the effective document: no file of its own to point into,
// its fields cited at their entries.
type TaskSource = Source & { overrides: readonly TaskOverride[] };
// registered: the registered skill IDs each layer's skills must be among (loadWorkflow's members).
type Sources = { template: Source; overlay: Source | undefined; task: TaskSource | undefined; registered?: ReadonlySet<string> | undefined };

// One layer's effective document, built afresh: the template, then the overlay merged (from the
// overlay layer on), then the Task's overrides (on the task layer), checked; with a hook, the hook's
// change to that document checked again.
function compose(sources: Sources, layer: Layer, hook?: LayerHook): Template {
  const provenance = new WeakMap<object, Provenance>();
  const root = adopt(sources.template.value, { source: sources.template, path: [] }, provenance);
  const overlay = layer === 'template' ? undefined : sources.overlay;
  const task = layer === 'task' ? sources.task : undefined;
  if (overlay !== undefined) {
    merge(root as unknown as Template, overlay, provenance);
  }
  if (task !== undefined) {
    applyTask(root as unknown as Template, task, provenance);
  }
  const patches = [task, overlay].filter((source): source is Source => source !== undefined);
  const workflow = checkEffective(root, provenance, patches, sources.registered);
  if (hook === undefined) {
    return workflow;
  }
  hook(root as unknown as Template, layer);
  return checkEffective(root, provenance, patches, sources.registered);
}

// The effective workflow from the template's text (its file <templateId>.yaml), an overlay's source
// and the Task's overrides: the template checked whole first, then the overlay's shape, each layer
// checked in turn.
function build(templateId: string, templateText: string, overlay: Source | undefined, task: TaskWorkflow | undefined, workspace: string | undefined, registered?: ReadonlySet<string>): LoadedWorkflow {
  const template = parseSource(`${templateId}.yaml`, templateText);
  if (checkInput(template, templateSchema).id !== templateId) {
    throw new WorkflowError([diagnostic({ source: template, path: ['id'] }, 'The template\'s id must match its file name.')]);
  }
  const taskSource = task === undefined || task.overrides.length === 0 ? undefined : { label: task.label, doc: undefined, lines: undefined, value: undefined, overrides: task.overrides };
  const sources: Sources = { template, overlay, task: taskSource, registered };
  let workflow = compose(sources, 'template');
  if (overlay !== undefined && checkInput(overlay, overlaySchema, templateOnly).extends !== templateId) {
    throw new WorkflowError([diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')]);
  }
  const { limits, planning } = overlay === undefined ? {} : overlaySchema.parse(overlay.value);
  // The factory's own workspace keeps the plan approval advisory: required is refused, saved or supplied.
  if (overlay !== undefined && workspace === FACTORY_WORKSPACE && planning?.approval?.mode === 'required') {
    throw new WorkflowError([diagnostic({ source: overlay, path: ['planning', APPROVAL_STAGE, 'mode'] }, FACTORY_APPROVAL_ADVISORY)]);
  }
  const layers: { layer: Layer; label: string }[] = [
    { layer: 'template', label: template.label },
    ...(overlay !== undefined ? [{ layer: 'overlay' as const, label: overlay.label }] : []),
    ...(taskSource !== undefined ? [{ layer: 'task' as const, label: taskSource.label }] : []),
  ];
  for (const { layer } of layers.slice(1)) {
    workflow = compose(sources, layer);
  }
  return {
    workflow, template: template.label, ...(overlay !== undefined ? { overlay: overlay.label } : {}), ...(taskSource !== undefined ? { task: taskSource.label } : {}),
    ...(limits !== undefined ? { overlayLimits: Object.keys(limits) } : {}),
    layers: (hook) => layers.map(({ layer, label }) => ({ layer, label, workflow: compose(sources, layer, hook) })),
  };
}

// The effective workflow from texts: a template (its file <templateId>.yaml), an optional
// workspace overlay and the Task's overrides; a WorkflowError carries the diagnostics.
export function buildWorkflow(templateId: string, templateText: string, overlay?: { workspace: string; text: string }, task?: TaskWorkflow): LoadedWorkflow {
  return build(templateId, templateText, overlay === undefined ? undefined : parseSource(`workflows/${overlay.workspace}.yaml`, overlay.text), task, overlay?.workspace);
}

// The registered skill IDs a membership check reads (src/workflow-skills.ts's skillRegistryView); a
// registry that cannot be read is a WorkflowError of its own.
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

// The overlay's plan revision turned on explicitly (enabled: true) without its rounds needs the
// workspace's plan_revision.rounds in workspaces.json as its cap; without it, or with a registry that
// cannot be read, the overlay is refused at planning.plan_revision.rounds (the position of
// plan_revision, as the field is omitted). Any other overlay needs nothing: rounds alone, an
// inherited enablement (the entry's plan_revision brings its rounds) or a disablement.
async function checkRevisionCap(overlay: Source | undefined, workspace: string, configRoot: string, caps: CapCheck): Promise<void> {
  const revision = overlay === undefined ? undefined : overlaySchema.parse(overlay.value).planning?.plan_revision;
  if (overlay === undefined || revision?.enabled !== true || revision.rounds !== undefined) {
    return;
  }
  const refuse = (message: string): WorkflowError => new WorkflowError([diagnostic({ source: overlay, path: ['planning', PLAN_REVISION_STAGE, 'rounds'] }, message)]);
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

// The workspace's effective workflow, checked, with the Task's workflow and overrides when given:
// the template is the overlay's, which a Task's workflow must name too, else the Task's, else
// classic. supplied: the overlay's text to check instead of the file's (the dashboard's editor), read
// as the file would be, whatever the settings folder holds at the overlay's path. caps: the plan
// revision's cap checked too (checkRevisionCap); without it the checks are structural only (a job's
// snapshot, the engine's routing). members: the registered skill IDs (a workflow claim's and sf
// workflow validate's opt-in), read once and only when a layer names a skill, each layer's skills
// checked against them before the next layer replaces them. A WorkflowError carries the diagnostics.
export async function loadWorkflow(workspace: string, configRoot: string = configDir(), task?: TaskWorkflow, supplied?: { text: string }, caps?: CapCheck, members?: SkillMembers): Promise<LoadedWorkflow> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('bad_request', 'The workspace name is not valid.');
  }
  const label = `workflows/${workspace}.yaml`;
  const text = supplied !== undefined ? supplied.text : await readOverlay(configRoot, label, workspace);
  const overlay = text === undefined ? undefined : parseSource(label, text);
  const selected = task?.workflow;
  const extended = overlay === undefined ? undefined : checkInput(overlay, overlaySchema, templateOnly).extends;
  if (selected !== undefined && extended !== undefined && selected !== extended) {
    throw new WorkflowError([{ file: task!.label, path: 'workflow', message: 'The workflow must be the template the workspace file extends.' }]);
  }
  const templateId = extended ?? selected ?? CLASSIC;
  const templateText = await readTemplate(templateId);
  if (templateText === undefined) {
    throw new WorkflowError([overlay !== undefined
      ? diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')
      : selected !== undefined ? { file: task!.label, path: 'workflow', message: 'Unknown template.' } : { file: `${CLASSIC}.yaml`, path: '(root)', message: 'The classic template is missing.' }]);
  }
  const named = [parseSource(`${templateId}.yaml`, templateText).value, overlay?.value].some(namesSkills) || (task?.overrides ?? []).some(({ field, value }) => field === 'skills' && (value as string[]).length > 0);
  const loaded = build(templateId, templateText, overlay, task, workspace, members !== undefined && named ? await members() : undefined);
  if (caps !== undefined) {
    await checkRevisionCap(overlay, workspace, configRoot, caps);
  }
  return loaded;
}

// The workflow as YAML: two-space indents, no line wrapping, mapping keys sorted, except that
// planning, the stages before the job, comes right before flow. The approval stage states its
// effective mode (approvalMode) and the request stage its plan source (planningSource), defaults included.
export function workflowYaml(workflow: Template): string {
  const effective = (stage: NonNullable<Template['planning']>['stages'][number]): typeof stage => (stage.id === APPROVAL_STAGE ? { ...stage, mode: approvalMode(workflow) }
    : stage.id === REQUEST_STAGE ? { ...stage, planning_source: planningSource(workflow) } : stage);
  const planning = workflow.planning === undefined ? undefined : { ...workflow.planning, stages: workflow.planning.stages.map(effective) };
  const doc = new Document(planning === undefined ? workflow : { ...workflow, planning }, { sortMapEntries: true });
  const root = doc.contents;
  if (isMap(root)) {
    const keyOf = (pair: (typeof root.items)[number]): unknown => (isScalar(pair.key) ? pair.key.value : pair.key);
    const planning = root.items.findIndex((pair) => keyOf(pair) === 'planning');
    if (planning >= 0) {
      const [pair] = root.items.splice(planning, 1);
      const flow = root.items.findIndex((item) => keyOf(item) === 'flow');
      root.items.splice(flow < 0 ? root.items.length : flow, 0, pair!);
    }
  }
  return doc.toString({ indent: 2, lineWidth: 0 });
}
