// A workspace's effective workflow: its overlay (workflows/<workspace>.yaml in the settings
// folder) merged over the template it extends (factory/workflows/<id>.yaml), or the classic
// template alone when the workspace has no overlay. Both files and the merged document are
// checked: the schema (src/workflow-schema.ts), then the references and the graph
// (src/workflow-graph.ts). Every failure is a diagnostic naming the file that defines the field at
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
// The merge: a binding entry of the overlay adds a name or replaces the template's entry whole; a
// patch under steps replaces the named fields of a template step whole (null sets a nullable field
// to null); each insert_after entry puts a step after a step of a sequential group, a template
// step or an earlier insert, inserts after the same anchor in declaration order, each followed at
// once by the inserts anchored on it.
import { constants, existsSync } from 'node:fs';
import { type FileHandle, lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Document, isAlias, isMap, isScalar, isSeq, LineCounter, type Node as YamlNode, parseDocument, stringify } from 'yaml';
import type { z } from 'zod';
import { FactoryError } from './errors.js';
import { configDir, WORKSPACE_NAME_PATTERN } from './registry.js';
import { checkWorkflow, type Path, type Problem } from './workflow-graph.js';
import { type Group, isGroup, type Node, overlaySchema, PATCH_FIELDS, type Step, type Template, templateSchema } from './workflow-schema.js';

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

// The validated merged template: the template's limits and transitions in their order (an overlay
// changes neither), its parallel groups' join filled in. The evaluator's input
// (src/workflow-evaluator.ts).
export type EffectiveWorkflow = Template;

export type LoadedWorkflow = {
  // The effective workflow.
  workflow: EffectiveWorkflow;
  // The template's file name, and the overlay's path in the settings folder when there is one.
  template: string;
  overlay?: string;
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
// first path an overlay defines, if any).
function checkEffective(root: Json, provenance: WeakMap<object, Provenance>, overlay: Source | undefined): Template {
  const cite = (problems: Problem[]): WorkflowError => new WorkflowError(problems.map((problem) => {
    const paths = [problem.path, ...(problem.alternatives ?? [])];
    const origins = paths.map((path) => originOf(root, path, provenance));
    return diagnostic(origins.find((origin) => origin.source === overlay) ?? origins[0]!, problem.message);
  }));
  const parsed = templateSchema.safeParse(root);
  if (!parsed.success) {
    throw cite(issueProblems(parsed.error.issues, root, []));
  }
  const problems = checkWorkflow(parsed.data);
  if (problems.length > 0) {
    throw cite(problems);
  }
  return parsed.data;
}

// The overlay merged into root (the template's adopted copy), in place: its bindings, its step
// patches and its inserts. Diagnostics for patches and inserts that name no fitting step.
function merge(root: Template, overlay: Source, provenance: WeakMap<object, Provenance>): void {
  const value = overlaySchema.parse(overlay.value);
  const record = (target: object, field: string, item: unknown, path: Path): void => {
    const origin = { source: overlay, path };
    (target as Record<string, Json>)[field] = adopt(item, origin, provenance);
    provenance.get(target)!.fields.set(field, origin);
  };
  for (const map of ['executors', 'actions', 'commands'] as const) {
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
  const problems: Diagnostic[] = [];
  for (const [id, patch] of Object.entries(value.steps ?? {})) {
    const step = steps.get(id);
    if (step === undefined) {
      problems.push(diagnostic({ source: overlay, path: ['steps', id] }, groups.has(id) ? 'Only steps can be patched, not groups.' : 'Unknown template step.'));
      continue;
    }
    for (const field of PATCH_FIELDS) {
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

// A source's value checked by a schema; the parsed value or the diagnostics in that file, in the
// file's order.
function checkInput<T>(source: Source, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(source.value);
  if (!parsed.success) {
    const diagnostics = issueProblems(parsed.error.issues, source.value, []).map((problem) => diagnostic({ source, path: problem.path }, problem.message));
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

// The effective workflow from the template's text (its file <templateId>.yaml) and an overlay's
// source: the template checked whole first, then the overlay's shape, the merge and the result.
function build(templateId: string, templateText: string, overlay: Source | undefined): LoadedWorkflow {
  const template = parseSource(`${templateId}.yaml`, templateText);
  if (checkInput(template, templateSchema).id !== templateId) {
    throw new WorkflowError([diagnostic({ source: template, path: ['id'] }, 'The template\'s id must match its file name.')]);
  }
  const alone = new WeakMap<object, Provenance>();
  checkEffective(adopt(template.value, { source: template, path: [] }, alone), alone, undefined);
  if (overlay !== undefined && checkInput(overlay, overlaySchema).extends !== templateId) {
    throw new WorkflowError([diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')]);
  }
  const provenance = new WeakMap<object, Provenance>();
  const root = adopt(template.value, { source: template, path: [] }, provenance);
  if (overlay !== undefined) {
    merge(root as unknown as Template, overlay, provenance);
  }
  const workflow = checkEffective(root, provenance, overlay);
  return { workflow, template: template.label, ...(overlay !== undefined ? { overlay: overlay.label } : {}) };
}

// The effective workflow from texts: a template (its file <templateId>.yaml) and an optional
// workspace overlay; a WorkflowError carries the diagnostics.
export function buildWorkflow(templateId: string, templateText: string, overlay?: { workspace: string; text: string }): LoadedWorkflow {
  return build(templateId, templateText, overlay === undefined ? undefined : parseSource(`workflows/${overlay.workspace}.yaml`, overlay.text));
}

// The workspace's effective workflow, checked; a WorkflowError carries the diagnostics.
export async function loadWorkflow(workspace: string, configRoot: string = configDir()): Promise<LoadedWorkflow> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('bad_request', 'The workspace name is not valid.');
  }
  const label = `workflows/${workspace}.yaml`;
  const text = await readOverlay(configRoot, label, workspace);
  const overlay = text === undefined ? undefined : parseSource(label, text);
  const templateId = overlay === undefined ? CLASSIC : checkInput(overlay, overlaySchema).extends;
  const templateText = await readTemplate(templateId);
  if (templateText === undefined) {
    throw new WorkflowError([overlay === undefined
      ? { file: `${CLASSIC}.yaml`, path: '(root)', message: 'The classic template is missing.' }
      : diagnostic({ source: overlay, path: ['extends'] }, 'Unknown template.')]);
  }
  return build(templateId, templateText, overlay);
}

// The workflow as YAML: two-space indents, no line wrapping, mapping keys sorted.
export function workflowYaml(workflow: Template): string {
  return stringify(workflow, { indent: 2, lineWidth: 0, sortMapEntries: true });
}
