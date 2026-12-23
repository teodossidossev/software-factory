// The files a workspace's workflow is built from (src/workflow.ts): the repository's templates
// (factory/workflows/<id>.yaml), and in the settings folder's workflows folder the workspace's own
// file (<workspace>.yaml) and the settings all workspaces share (SHARED_FILE). Here they are read,
// parsed as YAML and pointed into: a diagnostic names a file, the one-based line and column of a
// field in it and the field's path. No diagnostic quotes a supplied value or an excerpt of a file.
//
// The YAML read is narrow: one YAML 1.2 document of the core schema, string keys and
// JSON-compatible values only (finite numbers); duplicate keys, aliases, merge keys (<<) and tags
// beyond the core ones are refused. A file of the settings folder is opened without following a
// symbolic link, and must be a regular file in a workflows folder that is not a symbolic link
// either; the shared file must also have no other hard link. Only a file (or its folder) that does
// not exist counts as absent.
import { constants, existsSync } from 'node:fs';
import { type FileHandle, lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Document, isAlias, isMap, isScalar, isSeq, LineCounter, type Node as YamlNode, parseDocument } from 'yaml';
import type { Path } from './workflow-graph.js';

// The repository's templates, beside the compiled sources' package.
const TEMPLATES = fileURLToPath(new URL('../../workflows/', import.meta.url));
const CORE_TAGS: ReadonlySet<string> = new Set(['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((name) => `tag:yaml.org,2002:${name}`));

// The shared settings file's name in the workflows folder (no workspace can have it:
// WORKSPACE_NAME_PATTERN takes no underscore), and the word a workspace file extends it by, which is
// never a template's ID.
export const SHARED_FILE = '_shared';
export const SHARED_BASE = 'shared';
// A settings file's label in diagnostics, by its name in the workflows folder.
export const settingsLabel = (name: string): string => `workflows/${name}.yaml`;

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

// A file read for a workflow: its label in diagnostics, its YAML document and line counter, and
// its value.
export type Source = { label: string; doc: Document | undefined; lines: LineCounter | undefined; value: unknown };
export type Origin = { source: Source; path: Path };

export const fieldPath = (path: Path): string => (path.length === 0 ? '(root)' : path.join('.'));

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

export function diagnostic(origin: Origin, message: string): Diagnostic {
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
export function parseSource(label: string, text: string): Source {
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

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'unknown error';

// The repository's template <id>.yaml; undefined when it does not exist, as for the reserved word
// SHARED_BASE whatever the folder holds.
export async function readTemplate(id: string): Promise<string | undefined> {
  if (id === SHARED_BASE) {
    return undefined;
  }
  try {
    return await readFile(join(TEMPLATES, `${id}.yaml`), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw new WorkflowError([{ file: `${id}.yaml`, path: '(root)', message: `The template could not be read (${errorCode(error)}).` }]);
  }
}

// The text of <name>.yaml in the settings folder's workflows folder, or undefined when the folder
// or the file does not exist. The folder is opened without following a link and the file is opened
// through that handle (/proc/self/fd), itself without following a link and without blocking on a
// FIFO: a folder or a file swapped for a link between the two opens is never followed. Without
// /proc the file is opened by its path, the same way, and only that swap of the folder goes
// unguarded. SHARED_FILE is refused with more than one hard link; a workspace's own file is not.
export async function readOverlay(root: string, name: string): Promise<string | undefined> {
  const fail = (message: string): WorkflowError => new WorkflowError([{ file: settingsLabel(name), path: '(root)', message }]);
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
      file = await open(`${base}/${name}.yaml`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return undefined;
      }
      throw fail(code === 'ELOOP' ? 'The workflow file is a symbolic link.' : `The workflow file could not be read (${code}).`);
    }
    try {
      const stats = await file.stat();
      if (!stats.isFile()) {
        throw fail('The workflow file is not a regular file.');
      }
      if (name === SHARED_FILE && stats.nlink > 1) {
        throw fail('The workflow file has more than one link.');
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
