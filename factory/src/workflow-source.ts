// Read workflow templates and settings as YAML restricted to JSON-compatible data.
// Read and parse errors report locations where available and omit source values and excerpts.
import { constants, existsSync } from 'node:fs';
import { type FileHandle, lstat, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Document, isAlias, isMap, isScalar, isSeq, LineCounter, type Node as YamlNode, parseDocument } from 'yaml';
import type { Path } from './workflow-graph.js';

const TEMPLATES = fileURLToPath(new URL('../../workflows/', import.meta.url));
const CORE_TAGS: ReadonlySet<string> = new Set(['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((name) => `tag:yaml.org,2002:${name}`));

// The underscore keeps the shared filename outside the workspace name pattern.
export const SHARED_FILE = '_shared';
export const SHARED_BASE = 'shared';
export const settingsLabel = (name: string): string => `workflows/${name}.yaml`;

export type Diagnostic = { file: string; line?: number; column?: number; path: string; message: string };

export class WorkflowError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    const lines = new Set<string>();
    const distinct = diagnostics.filter((diagnostic) => !lines.has(formatDiagnostic(diagnostic)) && lines.add(formatDiagnostic(diagnostic)));
    super([...lines].join('\n'));
    this.name = 'WorkflowError';
    this.diagnostics = distinct;
  }
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
  const at = diagnostic.line !== undefined && diagnostic.column !== undefined ? `:${diagnostic.line}:${diagnostic.column}` : '';
  return `${diagnostic.file}${at}: ${diagnostic.path}: ${diagnostic.message}`;
}

export type Source = { label: string; doc: Document | undefined; lines: LineCounter | undefined; value: unknown };
export type Origin = { source: Source; path: Path };

export const fieldPath = (path: Path): string => (path.length === 0 ? '(root)' : path.join('.'));

// Report one-based coordinates for the deepest location available when a field is missing.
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

// A rejected key may have no usable path, so cite its offset.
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

export function parseSource(label: string, text: string): Source {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true, merge: false, version: '1.2', schema: 'core', strict: true });
  const source: Source = { label, doc, lines, value: undefined };
  const at = (offset: number | undefined, path: Path, message: string): Diagnostic => {
    const where = offset === undefined ? undefined : lines.linePos(offset);
    return { file: label, ...(where !== undefined ? { line: where.line, column: where.col } : {}), path: fieldPath(path), message };
  };
  // Let unsafeNodes report unresolved tags at the offending field.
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

// Undefined means no template. `shared` in `extends` refers to shared settings, so skip that ID.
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

// Only ENOENT counts as absent. Open relative to the folder handle so a replacement folder
// cannot redirect the file read. Where /proc/self/fd is absent, use the path with that race.
// Reject extra hard links on _shared.yaml. The file open rejects symlinks and avoids FIFO blocks.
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
    // Linux can return ENOTDIR for a symlink. Use lstat only to choose the error text.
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
