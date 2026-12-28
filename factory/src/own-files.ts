// The files that a command or a step with skills leaves belong to its session. Only a saved result
// makes them available to later steps.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, type FileHandle, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const MAX_OWN_FILES = 20;
export const MAX_OWN_PATH = 200;
export const OWN_PATH_PATTERN = /^(?:(?!\.{1,2}(?:\/|$))[^/\\\x00-\x1f\x7f-\x9f]+)(?:\/(?!\.{1,2}(?:\/|$))[^/\\\x00-\x1f\x7f-\x9f]+)*$/u;
export const OWN_FILES_LIST = 'Write files as a list of 1 to 20 relative paths.';
export const OWN_FILE_PATH = 'Write a relative path of at most 200 bytes, with no empty, . or .. part, backslash or control character.';
export const ONLY_RUN_FILES = 'Only a step with the action run takes files.';
export const ONLY_OWN_WRITER_FILES = 'Only a step with the action run or skill takes files.';
const OWN_FLOW_FILES = 'files stands only in a workflow that has the workspace\'s own steps alone.';
const SESSION_FILE_PATH = 'A step with skills cannot write this file.';
export const ONLY_CLAUDE_FILES = 'Only a Claude step can write files.';
export const MAX_OWN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 5 * MAX_OWN_FILE_BYTES;
const TOO_MUCH = 'Its files are larger than 50 MB together.';

const FILE_ERRORS = {
  missing: ['It did not write ', '.'],
  plain: ['', ' is no plain file.'],
  large: ['', ' is larger than 10 MB.'],
} as const;

export function ownPath(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= MAX_OWN_PATH && OWN_PATH_PATTERN.test(value);
}

export function pathClash(paths: readonly string[], index: number): string | undefined {
  const name = paths[index]!;
  const previous = paths.slice(0, index);
  if (previous.includes(name)) return 'Write each file path only once.';
  if (previous.some((other) => name.startsWith(other + '/') || other.startsWith(name + '/'))) {
    return 'Write file paths where none is a folder of another.';
  }
  return undefined;
}

// The tools of a session are denied every .env file, and the file-tool guard refuses a path that ends
// in white space, so a step with skills could never leave such a file.
const sessionWrites = (path: string): boolean => !/^\.env(?:\.|$)/u.test(path.slice(path.lastIndexOf('/') + 1)) && path.trimEnd() === path;

// What refuses the files of a step with skills, each at the field files or at the entry in it.
export function sessionFileProblems(paths: readonly string[], ownFlow: boolean): Array<{ at: number[]; message: string }> {
  return ownFlow ? paths.flatMap((path, index) => (sessionWrites(path) ? [] : [{ at: [index], message: SESSION_FILE_PATH }])) : [{ at: [], message: OWN_FLOW_FILES }];
}

export interface OwnFileName { path: string; bytes: number }
export interface OwnFile extends OwnFileName { sha256: string }
export interface CollectedOwnFile extends OwnFile { data: Buffer }

export const fileNames = (files: readonly OwnFileName[]): OwnFileName[] => files.map(({ path, bytes }) => ({ path, bytes }));

export function readOwnFileNames(value: unknown): OwnFileName[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const { path, bytes } = (entry ?? {}) as Record<string, unknown>;
    return ownPath(path) && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? [{ path, bytes }] : [];
  });
}

export function matchesOwnFiles(expected: readonly string[], files: readonly OwnFile[] = []): boolean {
  return expected.length === files.length && expected.every((path, index) => files[index]?.path === path);
}

export function readOwnManifest(value: unknown): OwnFile[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_OWN_FILES) return undefined;
  const files: OwnFile[] = [];
  let total = 0;
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { path, bytes, sha256 } = entry as Record<string, unknown>;
    if (!ownPath(path) || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_OWN_FILE_BYTES
      || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) return undefined;
    files.push({ path, bytes, sha256 });
    total += bytes;
  }
  const paths = files.map(({ path }) => path);
  return total > MAX_TOTAL_BYTES || paths.some((_, index) => pathClash(paths, index) !== undefined) ? undefined : files;
}

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const folderName = (session: string): string => `own-files-${session}`;
// Linux O_PATH pins the entry without opening it for I/O, even if it is a pipe or device. A folder
// pinned so needs no permission to list it, only to enter it.
const O_PATH = 0o10000000;
const FOLDER = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
type FileRead = { data: Buffer } | { fault: 'missing' | 'plain' | 'large' | 'total' };
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function readPinnedFile(pin: FileHandle, limit: number, room: number): Promise<FileRead> {
  // Times in nanoseconds: in milliseconds two changes close together look the same.
  const found = await pin.stat({ bigint: true });
  if (!found.isFile() || found.nlink !== 1n) return { fault: 'plain' };
  if (found.size > limit) return { fault: 'large' };
  if (found.size > room) return { fault: 'total' };
  const handle = await open(`/proc/self/fd/${pin.fd}`, constants.O_RDONLY);
  try {
    const bound = Math.min(limit, room);
    const chunks: Buffer[] = [];
    let size = 0;
    let unreadable = false;
    try {
      while (size <= bound) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bound + 1 - size));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        size += bytesRead;
      }
    } catch { // A read failed. Check whether the file grew past a limit before reporting it.
      unreadable = true;
    }
    const closed = await handle.stat({ bigint: true });
    if (size > limit || closed.size > limit) return { fault: 'large' };
    if (size > room || closed.size > room) return { fault: 'total' };
    // The times alone can miss a change: a file system may count them in steps longer than the read.
    if (unreadable || closed.nlink !== 1n || BigInt(size) !== closed.size || found.size !== closed.size
      || found.mtimeNs !== closed.mtimeNs || found.ctimeNs !== closed.ctimeNs) return { fault: 'plain' };
    return { data: Buffer.concat(chunks, size) };
  } finally {
    await handle.close();
  }
}

// Pin each directory while opening its child so a renamed parent cannot redirect the read.
async function readFileBelow(root: string, parts: readonly string[], limit: number, room = limit): Promise<FileRead> {
  const [name, ...tail] = parts;
  if (name === undefined) return { fault: 'plain' };
  try {
    const dir = await open(root, FOLDER);
    try {
      const child = `/proc/self/fd/${dir.fd}/${name}`;
      if (tail.length > 0) return await readFileBelow(child, tail, limit, room);
      const pin = await open(child, O_PATH | constants.O_NOFOLLOW);
      try {
        return await readPinnedFile(pin, limit, room);
      } catch { // The path existed, but its file could not be read.
        return { fault: 'plain' };
      } finally {
        await pin.close();
      }
    } finally {
      await dir.close();
    }
  } catch (error) {
    return { fault: missing(error) ? 'missing' : 'plain' };
  }
}

export async function collectOwnFiles(scratch: string, paths: readonly string[]): Promise<{ files: CollectedOwnFile[] } | { error: string }> {
  let total = 0;
  const files: CollectedOwnFile[] = [];
  for (const path of paths) {
    const read = await readFileBelow(scratch, ['out', ...path.split('/')], MAX_OWN_FILE_BYTES, MAX_TOTAL_BYTES - total);
    if ('fault' in read) {
      if (read.fault === 'total') return { error: TOO_MUCH };
      const [before, after] = FILE_ERRORS[read.fault];
      return { error: `${before}${path}${after}` };
    }
    const { data } = read;
    total += data.length;
    files.push({ path, bytes: data.length, sha256: sha(data), data });
  }
  return { files };
}

async function copy(path: string, data: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, data, { flag: 'wx', mode: 0o600 });
}

export async function publishOwnFiles(iterationDir: string, session: string, files: readonly CollectedOwnFile[]): Promise<OwnFile[]> {
  const staging = await mkdtemp(join(iterationDir, '.own-files-'));
  try {
    for (const { path, data } of files) await copy(join(staging, path), data);
    await rename(staging, join(iterationDir, folderName(session)));
    return files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export interface OwnFileSource { step: string; folder: string; session: string; files: readonly OwnFile[] }

// A file as its step left it: the size and the hash are those of its manifest. Undefined means that it
// is missing, was changed or cannot be read.
export async function readKeptFile(jobDir: string, { folder, session }: Pick<OwnFileSource, 'folder' | 'session'>, { path, bytes, sha256 }: OwnFile): Promise<Buffer | undefined> {
  const read = await readFileBelow(jobDir, [...folder.split('/'), folderName(session), ...path.split('/')], bytes);
  return 'data' in read && read.data.length === bytes && sha(read.data) === sha256 ? read.data : undefined;
}

// What an earlier step left cannot be handed on, so the step that would read it does not start.
export class OwnFileInputError extends Error {}

// Mount private copies so the step reads the same bytes that passed verification.
export async function stageOwnFiles(scratch: string, jobDir: string, sources: readonly OwnFileSource[], paths: readonly string[]): Promise<{ mounts: string[]; extraEnv: Record<string, string> }> {
  const input = join(scratch, 'files');
  await mkdir(input, { mode: 0o700 });
  for (const source of sources) {
    for (const file of source.files) {
      const data = await readKeptFile(jobDir, source, file);
      if (data === undefined) {
        throw new OwnFileInputError(`The file ${file.path} that the step ${source.step} left is missing or was changed.`);
      }
      await copy(join(input, source.step, file.path), data);
    }
  }
  const mounts = ['--ro-bind', input, input];
  const extraEnv: Record<string, string> = { SF_FILES: input };
  if (paths.length > 0) {
    const out = join(scratch, 'out');
    for (const path of paths) await mkdir(dirname(join(out, path)), { recursive: true, mode: 0o700 });
    mounts.push('--bind', out, out);
    extraEnv.SF_OUT = out;
  }
  return { mounts, extraEnv };
}

// Give a folder and the folders in it back to their owner, so that they can be removed. Each is
// pinned before its mode changes, so a link in its place is neither followed nor changed. Names stay
// bytes: Linux allows names that are no UTF-8, and their text would lead to another folder.
export async function reopenFolders(path: string | Buffer): Promise<void> {
  const pin = await open(path, FOLDER);
  try {
    const pinned = `/proc/self/fd/${pin.fd}`;
    await chmod(pinned, 0o700);
    for (const entry of await readdir(pinned, { withFileTypes: true, encoding: 'buffer' })) {
      if (!entry.isDirectory()) continue;
      try {
        await reopenFolders(Buffer.concat([Buffer.from(`${pinned}/`), entry.name]));
      } catch { // it is gone or stays closed: the folders beside it are opened all the same, and the removal tells what is left
      }
    }
  } finally {
    await pin.close();
  }
}

const sizeOf = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export const ownFilesLine = (files: readonly OwnFileName[]): string => `Files: ${files.map(({ path, bytes }) => `${path} (${sizeOf(bytes)})`).join(', ')}`;
