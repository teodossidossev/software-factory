// Read workflow templates, settings and workspaces' own workflows as YAML restricted to JSON-compatible data.
// Read and parse errors report locations where available and omit source values and excerpts.
import { constants, existsSync, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Document, isAlias, isMap, isScalar, isSeq, LineCounter, type Node as YamlNode, parseDocument } from 'yaml';
import type { Path } from './workflow-graph.js';
import { ID_PATTERN, type Template } from './workflow-schema.js';

const TEMPLATES = fileURLToPath(new URL('../../workflows/', import.meta.url));
const CORE_TAGS: ReadonlySet<string> = new Set(['str', 'int', 'float', 'bool', 'null', 'map', 'seq'].map((name) => `tag:yaml.org,2002:${name}`));

// The underscore keeps the shared filename outside the workspace name pattern.
export const SHARED_FILE = '_shared';
export const SHARED_BASE = 'shared';
// In an own file of differences: what a Task that names no workflow gets in this workspace.
export const DEFAULT_BASE = 'default';
export const CLASSIC = 'classic';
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

// Only a workspace's own file that is a complete definition has own: what its file says, and the
// classic template that fills in what the file leaves out. Its value is then the whole workflow.
export type Source = { label: string; doc: Document | undefined; lines: LineCounter | undefined; value: unknown; own?: { written: unknown; classic: Template } };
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

const invalidYaml = (code: string): string => `Invalid YAML (${code}).`;
const fixSyntax = (): string => 'Fix the YAML syntax. Put quotes around text that contains punctuation.';

export function parseSource(label: string, text: string, unreadable: (code: string) => string = invalidYaml): Source {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true, merge: false, version: '1.2', schema: 'core', strict: true });
  const source: Source = { label, doc, lines, value: undefined };
  const at = (offset: number | undefined, path: Path, message: string): Diagnostic => {
    const where = offset === undefined ? undefined : lines.linePos(offset);
    return { file: label, ...(where !== undefined ? { line: where.line, column: where.col } : {}), path: fieldPath(path), message };
  };
  // Let unsafeNodes report unresolved tags at the offending field.
  const problems = [...doc.errors, ...doc.warnings.filter((warning) => warning.code !== 'TAG_RESOLVE_FAILED')]
    .map((error) => at(error.pos[0], [], YAML_MESSAGES[error.code] ?? unreadable(error.code)));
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

// Undefined means no template. `shared` and `default` in `extends` refer to no template, so skip those IDs.
export async function readTemplate(id: string): Promise<string | undefined> {
  if (id === SHARED_BASE || id === DEFAULT_BASE) {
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

// Whether an installed template has this name. Its text is not read, and an entry of any kind counts.
export async function hasTemplate(id: string, folder: string = TEMPLATES): Promise<boolean> {
  try {
    await lstat(join(folder, `${id}.yaml`));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

const unread = (label: string, message: string): WorkflowError => new WorkflowError([{ file: label, path: '(root)', message }]);

// link: a symbolic link. kind: no folder, or no regular file, where one is asked for. links: a file
// with more than one hard link.
export type UnsafeReason = 'link' | 'kind' | 'links';

// An entry that is there and must not be used. Any other failure of a read keeps its own error.
export class UnsafeEntry extends Error {
  readonly reason: UnsafeReason;

  constructor(reason: UnsafeReason) {
    super(`unsafe entry: ${reason}`);
    this.name = 'UnsafeEntry';
    this.reason = reason;
  }
}

// Open a folder without following a link. Undefined means only that nothing has this name.
export async function openFolder(path: string): Promise<FileHandle | undefined> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return undefined;
    }
    if (code !== 'ELOOP' && code !== 'ENOTDIR') {
      throw error;
    }
    // Linux can return ENOTDIR for a symlink. Use lstat only to choose the reason.
    const link = code === 'ELOOP' || (await lstat(path).then((stats) => stats.isSymbolicLink(), () => false));
    throw new UnsafeEntry(link ? 'link' : 'kind');
  }
}

// A path through the open folder leads to it also after another folder took its name.
export const pinnedFolder = (folder: FileHandle): string => `/proc/self/fd/${folder.fd}`;

// Only ENOENT counts as absent. The callback opens relative to the folder handle so a replacement
// folder cannot redirect the read. Where /proc/self/fd is absent, use the path with that race.
async function inFolder<T>(path: string, name: string, label: string, read: (base: string) => Promise<T>): Promise<T | undefined> {
  const folder = await openFolder(path).catch((error: unknown) => {
    throw unread(label, !(error instanceof UnsafeEntry) ? `The ${name} could not be read (${errorCode(error)}).` : error.reason === 'link' ? `The ${name} is a symbolic link.` : `The ${name} is not a folder.`);
  });
  if (folder === undefined) {
    return undefined;
  }
  try {
    const pinned = pinnedFolder(folder);
    return await read(existsSync(pinned) ? pinned : path);
  } finally {
    await folder.close();
  }
}

function refuseUnsafe(stats: Stats, oneLink: boolean): void {
  if (!stats.isFile()) {
    throw new UnsafeEntry(stats.isSymbolicLink() ? 'link' : 'kind');
  }
  if (oneLink && stats.nlink > 1) {
    throw new UnsafeEntry('links');
  }
}

// The stats are those of the open file, which passed the checks.
type ReadFile<T> = (file: FileHandle, stats: Stats) => Promise<T>;

// Only ENOENT counts as absent. The open rejects symlinks and avoids FIFO blocks.
async function withRegular<T>(path: string, oneLink: boolean, read: ReadFile<T>): Promise<T | undefined> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return undefined;
    }
    throw code === 'ELOOP' ? new UnsafeEntry('link') : error;
  }
  try {
    const stats = await file.stat();
    refuseUnsafe(stats, oneLink);
    return await read(file, stats);
  } finally {
    await file.close();
  }
}

const FILE_WORDS: Readonly<Record<UnsafeReason, string>> = {
  link: 'The workflow file is a symbolic link.', kind: 'The workflow file is not a regular file.', links: 'The workflow file has more than one link.',
};

const asText: ReadFile<string> = (file) => file.readFile('utf8');
const asBytes: ReadFile<Buffer> = (file) => file.readFile();

const readRegular = <T>(path: string, label: string, oneLink: boolean, read: ReadFile<T>): Promise<T | undefined> => withRegular(path, oneLink, read).catch((error: unknown) => {
  throw unread(label, error instanceof UnsafeEntry ? FILE_WORDS[error.reason] : `The workflow file could not be read (${errorCode(error)}).`);
});

// Refuse an entry that is unsafe to edit without opening it, so that a missing right to read it does
// not matter. The result is the size of the file. Undefined means only that there is none.
export async function lookForEdit(path: string): Promise<number | undefined> {
  try {
    const stats = await lstat(path);
    refuseUnsafe(stats, true);
    return stats.size;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

// The raw bytes of a file that an editor replaces. Undefined means only that there is none.
export async function readForEdit(path: string, maxBytes: number): Promise<Buffer | 'too_large' | undefined> {
  try {
    return await withRegular(path, true, async (file) => {
      // Read one byte past the limit, also in case the file grows during the read.
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        length += bytesRead;
        if (bytesRead === 0 || length === buffer.length) {
          break;
        }
      }
      return length > maxBytes ? 'too_large' : buffer.subarray(0, length);
    });
  } catch (error) {
    // Opening a socket can give ENXIO.
    throw errorCode(error) === 'ENXIO' ? new UnsafeEntry('kind') : error;
  }
}

// Reject extra hard links on _shared.yaml. A workspace's own settings file may have them.
function overlay<T>(root: string, name: string, read: ReadFile<T>): Promise<T | undefined> {
  const label = settingsLabel(name);
  return inFolder(join(root, 'workflows'), 'workflows folder', label, (base) => readRegular(join(base, `${name}.yaml`), label, name === SHARED_FILE, read));
}

export const readOverlay = (root: string, name: string): Promise<string | undefined> => overlay(root, name, asText);
// The bytes of the file that readOverlay reads, under the same rules.
export const readOverlayBytes = (root: string, name: string): Promise<Buffer | undefined> => overlay(root, name, asBytes);

// Settings files, own files and the factory mean the classic template, the shared settings and the
// workspace's default by these names.
const TAKEN: readonly string[] = [CLASSIC, SHARED_BASE, DEFAULT_BASE];
export const OWN_NAME = `Begin the name with a small letter and use small letters, digits, _ and -. The names ${TAKEN.slice(0, -1).join(', ')} and ${TAKEN.at(-1)} are taken.`;
export const isOwnId = (id: string): boolean => ID_PATTERN.test(id) && !TAKEN.includes(id);

const ownFolderLabel = (workspace: string): string => `workflows/${workspace}`;
export const ownFileLabel = (workspace: string, id: string): string => `${ownFolderLabel(workspace)}/${id}.yaml`;
export const isOwnFile = (label: string, workspace: string): boolean => label.startsWith(`${ownFolderLabel(workspace)}/`);

const inOwnFolder = <T>(root: string, workspace: string, label: string, read: (base: string) => Promise<T>): Promise<T | undefined> =>
  inFolder(join(root, 'workflows'), 'workflows folder', label, (base) => inFolder(join(base, workspace), 'folder of the workspace\'s own workflows', label, read));

export const parseOwnWorkflow = (workspace: string, id: string, text: string): Source => parseSource(ownFileLabel(workspace, id), text, fixSyntax);

// An own file with id or flow is a complete definition. Any other holds only differences.
export const isCompleteDefinition = (value: unknown): boolean => typeof value === 'object' && value !== null && (Object.hasOwn(value, 'id') || Object.hasOwn(value, 'flow'));
// What a file of differences extends, unchecked. Undefined for a complete definition too.
export const differencesExtend = (value: unknown): unknown => (typeof value !== 'object' || value === null || isCompleteDefinition(value) || !Object.hasOwn(value, 'extends') ? undefined : (value as { extends: unknown }).extends);

// The same for the bytes of an own file. Undefined also when they are no YAML that the loader takes.
export function fileExtends(label: string, bytes: Buffer): unknown {
  try {
    return differencesExtend(parseSource(label, bytes.toString('utf8')).value);
  } catch { // no YAML that the loader takes: the file extends nothing, and the loader reports the fault
    return undefined;
  }
}

// Undefined means that there is no such file, so a template can have the name. Nothing is read under
// a taken name.
async function ownFile<T>(root: string, workspace: string, id: string, read: ReadFile<T>): Promise<T | undefined> {
  const label = ownFileLabel(workspace, id);
  return isOwnId(id) ? inOwnFolder(root, workspace, label, (base) => readRegular(join(base, `${id}.yaml`), label, true, read)) : undefined;
}

// Whether the workspace has an own file of this name. It is neither followed nor read, and an entry
// of any kind counts. Only ENOENT counts as absent.
export async function hasOwnWorkflow(root: string, workspace: string, id: string): Promise<boolean> {
  const label = ownFileLabel(workspace, id);
  return isOwnId(id) && await inOwnFolder(root, workspace, label, (base) => hasTemplate(id, base).catch((error: unknown) => {
    throw unread(label, `The workflow file could not be read (${errorCode(error)}).`);
  })) === true;
}

// Read one of the workspace's own workflows.
export async function readOwnWorkflow(root: string, workspace: string, id: string): Promise<Source | undefined> {
  const text = await ownFile(root, workspace, id, asText);
  return text === undefined ? undefined : parseOwnWorkflow(workspace, id, text);
}

// The bytes of the file that readOwnWorkflow reads, under the same rules.
export const readOwnWorkflowBytes =(root: string, workspace: string, id: string): Promise<Buffer | undefined> => ownFile(root, workspace, id, asBytes);

export interface OwnFile { bytes: Buffer; changed: Date }

// The bytes of one own workflow as its file holds them, also when they are no workflow, and when they
// changed. Both come from the one file that passed the checks. Undefined means that there is none.
export const readOwnFile = (root: string, workspace: string, id: string): Promise<OwnFile | undefined> =>
  ownFile(root, workspace, id, async (file, stats) => ({ bytes: await file.readFile(), changed: stats.mtime }));

// List the workspace's own workflows in the order of their IDs. Every entry that ends in .yaml
// counts, whatever its kind, so the read of each reports one that is not a file.
export async function listOwnWorkflows(root: string, workspace: string): Promise<{ ids: string[]; misnamed: Diagnostic[] }> {
  const label = ownFolderLabel(workspace);
  const entries = await inOwnFolder(root, workspace, label, (base) => readdir(base).catch((error: unknown) => {
    throw unread(label, `The folder of the workspace's own workflows could not be read (${errorCode(error)}).`);
  })) ?? [];
  const ids = entries.filter((entry) => entry.endsWith('.yaml')).map((entry) => entry.slice(0, -'.yaml'.length)).sort();
  // A file name can hold a line break or a terminal code.
  const printed = (id: string): string => id.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
  return { ids: ids.filter(isOwnId), misnamed: ids.filter((id) => !isOwnId(id)).map((id) => ({ file: ownFileLabel(workspace, printed(id)), path: '(root)', message: OWN_NAME })) };
}
