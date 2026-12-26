// Planners write self-contained HTML to <planning dir>/prototypes/<workspace>/<ticket>/<name>.html.
// The dashboard serves it in a sandbox. Design claims pin its bytes by SHA-256.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

export const PROTOTYPES_DIR = 'prototypes';

export const PROTOTYPE_FILE = /^[a-z0-9][a-z0-9-]{0,58}\.html$/;
export const MAX_PROTOTYPE_BYTES = 4 * 1024 * 1024;
export const MAX_PROTOTYPES = 50;

export interface PrototypeEntry {
  name: string;
  modified: string; // ISO timestamp.
}

export const PROTOTYPE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'";
// The sandbox gives prototype scripts an opaque origin, keeping dashboard cookies and storage
// out of reach. Images can use data URLs.
export const PROTOTYPE_FRAME_CSP = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; webrtc 'block'";

// Pass names that have passed jobKey and PROTOTYPE_FILE so they can be interpolated safely.
// The frame request uses the dashboard cookie. Keep the token out of the frame URL.
export function prototypePage(workspace: string, ticket: string, name: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${name} · ${ticket}</title>`,
    '<style>html,body{margin:0;height:100%;background:#fff}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>',
    '</head>',
    `<body><iframe src="/prototype-frames/${workspace}/${ticket}/${name}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${name}"></iframe></body>`,
    '</html>',
    '',
  ].join('\n');
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'error';
const ABSENT = ['ENOENT', 'ENOTDIR', 'ELOOP'];

// Open children through Linux's /proc/self/fd so a symlink swap cannot redirect a read.
const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Work receives undefined for a missing folder, a symlink or a non-directory.
async function inFolder<T>(path: string, work: (dir: string | undefined) => Promise<T>): Promise<T> {
  let handle: FileHandle;
  try {
    handle = await open(path, FOLDER_FLAGS);
  } catch (error) {
    if (ABSENT.includes(errorCode(error))) {
      return work(undefined);
    }
    throw error;
  }
  try {
    return await work(`/proc/self/fd/${handle.fd}`);
  } finally {
    await handle.close();
  }
}

function inTicket<T>(root: string, workspace: string, ticket: string, work: (dir: string | undefined) => Promise<T>): Promise<T> {
  const inChild = (parent: string | undefined, name: string, next: (dir: string | undefined) => Promise<T>): Promise<T> =>
    parent === undefined ? next(undefined) : inFolder(join(parent, name), next);
  return inFolder(root, (rootDir) => inChild(rootDir, workspace, (workspaceDir) => inChild(workspaceDir, ticket, work)));
}

const validNames = (workspace: string, ticket: string): boolean => WORKSPACE_NAME_PATTERN.test(workspace) && TICKET_PATTERN.test(ticket);

// Return undefined for invalid names, missing paths, symlinks and oversized files.
// Non-regular files also return undefined if opened. Unexpected open or read errors propagate.
export async function readPrototype(root: string, workspace: string, ticket: string, name: string): Promise<Buffer | undefined> {
  if (!validNames(workspace, ticket) || !PROTOTYPE_FILE.test(name)) {
    return undefined;
  }
  return inTicket(root, workspace, ticket, async (dir) => (dir === undefined ? undefined : fileBytes(join(dir, name))));
}

// Open without blocking so a FIFO cannot stall the read before the file type check.
async function fileBytes(path: string): Promise<Buffer | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (ABSENT.includes(errorCode(error))) {
      return undefined;
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_PROTOTYPE_BYTES) {
      return undefined;
    }
    // Read one extra byte to catch a file that grows past the limit after stat.
    const buffer = Buffer.alloc(MAX_PROTOTYPE_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) {
        break;
      }
    }
    return length > MAX_PROTOTYPE_BYTES ? undefined : buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

// Never throws. Invalid names or an inaccessible folder produce an empty list.
export async function listPrototypes(root: string, workspace: string, ticket: string): Promise<PrototypeEntry[]> {
  if (!validNames(workspace, ticket)) {
    return [];
  }
  try {
    return await inTicket(root, workspace, ticket, async (dir) => {
      if (dir === undefined) {
        return [];
      }
      const found: { name: string; mtime: Date; mtimeMs: number }[] = [];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !PROTOTYPE_FILE.test(entry.name)) {
          continue;
        }
        // Skip entries that disappear or become unreadable after readdir.
        const stats = await lstat(join(dir, entry.name)).catch(() => undefined);
        if (stats !== undefined && stats.isFile() && stats.size <= MAX_PROTOTYPE_BYTES) {
          found.push({ name: entry.name, mtime: stats.mtime, mtimeMs: stats.mtimeMs });
        }
      }
      found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return found.slice(0, MAX_PROTOTYPES).map(({ name, mtime }) => ({ name, modified: mtime.toISOString() }));
    });
  } catch { // Directory access failed. Return an empty list.
    return [];
  }
}

export const prototypesRoot = (planningDir: string): string => join(planningDir, PROTOTYPES_DIR);

// 'linked' includes wrong file types and files with more than one hard link.
export type PinnedProblem = 'unchecked' | 'missing' | 'linked' | 'large' | 'mismatch';
export class PinnedPrototypeError extends Error {
  constructor(readonly problem: PinnedProblem) {
    super(`The prototype read failed (${problem}).`);
  }
}

const CLAIM_MESSAGES: Record<PinnedProblem, string> = {
  unchecked: 'The planning folder or source for prototype could not be checked.',
  missing: 'The declared prototype was not found.',
  linked: 'prototype must be a single-link regular file reached through real directories.',
  large: 'prototype exceeds 4 MiB.',
  mismatch: 'prototype does not match the declared SHA-256.',
};

async function inPinned<T>(path: string, root: boolean, work: (dir: string) => Promise<T>): Promise<T> {
  let handle: FileHandle;
  try {
    handle = await open(path, FOLDER_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    throw new PinnedPrototypeError(root ? 'unchecked' : code === 'ENOENT' ? 'missing' : code === 'ELOOP' || code === 'ENOTDIR' ? 'linked' : 'unchecked');
  }
  try {
    return await work(`/proc/self/fd/${handle.fd}`);
  } finally {
    await handle.close();
  }
}

// A pin requires a single-link file. O_NONBLOCK keeps a FIFO from stalling the type check.
async function readPinned(root: string, folders: readonly string[], name: string, sha256: string): Promise<Buffer> {
  const below = (dir: string, rest: readonly string[]): Promise<Buffer> => (rest.length === 0 ? pinnedFile(join(dir, name), sha256) : inPinned(join(dir, rest[0]!), false, (next) => below(next, rest.slice(1))));
  return inPinned(root, true, (dir) => below(dir, folders));
}

async function pinnedFile(path: string, sha256: string): Promise<Buffer> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ELOOP') {
      throw new PinnedPrototypeError(code === 'ENOENT' ? 'missing' : 'linked');
    }
    // A socket may fail open with ENXIO. Check its type to distinguish it from an I/O failure.
    const found = await lstat(path).catch(() => undefined);
    throw new PinnedPrototypeError(found !== undefined && (!found.isFile() || found.nlink !== 1) ? 'linked' : 'unchecked');
  }
  try {
    const stats = await handle.stat().catch(() => Promise.reject(new PinnedPrototypeError('unchecked')));
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new PinnedPrototypeError('linked');
    }
    // Read one byte past the limit so the size check catches files that exceed it.
    const buffer = Buffer.alloc(MAX_PROTOTYPE_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null).catch(() => Promise.reject(new PinnedPrototypeError('unchecked')));
      length += bytesRead;
      if (bytesRead === 0 || length === buffer.length) {
        break;
      }
    }
    if (length > MAX_PROTOTYPE_BYTES) {
      throw new PinnedPrototypeError('large');
    }
    const bytes = buffer.subarray(0, length);
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new PinnedPrototypeError('mismatch');
    }
    return Buffer.from(bytes);
  } finally {
    await handle.close();
  }
}

// Resolve the planning directory first. Symlinks below it are refused as invalid_content.
export async function readClaimPrototype(planningDir: () => string, workspace: string, ticket: string, name: string, sha256: string): Promise<Buffer> {
  try {
    if (!validNames(workspace, ticket) || !PROTOTYPE_FILE.test(name)) {
      throw new PinnedPrototypeError('unchecked');
    }
    let root: string;
    try {
      root = await realpath(planningDir());
    } catch { // The planning directory is unset or unresolved. Refuse the claim.
      throw new PinnedPrototypeError('unchecked');
    }
    return await readPinned(root, [PROTOTYPES_DIR, workspace, ticket], name, sha256);
  } catch (error) {
    throw new FactoryError('invalid_content', CLAIM_MESSAGES[error instanceof PinnedPrototypeError ? error.problem : 'unchecked']);
  }
}

export const JOB_PROTOTYPE_DIR = 'prototype';

// Publish under <jobDir>/prototype/<name> after making the owned directory private.
export async function publishJobPrototype(jobDir: string, name: string, bytes: Buffer): Promise<void> {
  const dir = join(jobDir, JOB_PROTOTYPE_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const handle = await open(dir, FOLDER_FLAGS);
  try {
    const found = await handle.stat();
    if (!found.isDirectory() || (process.getuid !== undefined && found.uid !== process.getuid())) {
      throw new Error(`${dir} is not a folder of this user.`);
    }
    if ((found.mode & 0o7777) !== 0o700) {
      await handle.chmod(0o700);
    }
    if (((await handle.stat()).mode & 0o7777) !== 0o700) {
      throw new Error(`${dir} could not be made private.`);
    }
  } finally {
    await handle.close();
  }
  await writeFileAtomic(join(dir, name), bytes, 0o600);
}

export function readJobPrototype(jobDir: string, name: string, sha256: string): Promise<Buffer> {
  return PROTOTYPE_FILE.test(name) ? readPinned(jobDir, [JOB_PROTOTYPE_DIR], name, sha256) : Promise.reject(new PinnedPrototypeError('unchecked'));
}

export interface LaunchCopy {
  name: string;
  path: string; // Real path for the read-only bind.
  dir: string; // Real path of the private directory.
  dispose(): Promise<void>;
}
// Returns null if the pin cannot be verified or the private copy cannot be made.
// Verify the job's copy so edits to the planning prototype cannot change what the launch sees.
// The wrapper verifies that the copy is outside writable binds before mounting it.
export async function launchPrototype(jobDir: string, stateDir: string, name: string, sha256: string): Promise<LaunchCopy | null> {
  let dir: string | undefined;
  try {
    const bytes = await readJobPrototype(jobDir, name, sha256);
    const parent = join(stateDir, 'tmp');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const found = await lstat(parent);
    if (!found.isDirectory() || (process.getuid !== undefined && found.uid !== process.getuid())) {
      throw new PinnedPrototypeError('unchecked');
    }
    dir = await mkdtemp(join(parent, 'prototype-'));
    await writeFile(join(dir, name), bytes, { mode: 0o600, flag: 'wx' });
    const made = dir;
    const real = await realpath(made);
    return { name, path: join(real, name), dir: real, dispose: () => rm(made, { recursive: true, force: true }) };
  } catch (error) {
    if (!(error instanceof PinnedPrototypeError)) {
      console.error(error);
    }
    await (dir === undefined ? undefined : rm(dir, { recursive: true, force: true }).catch((failure: unknown) => console.error(failure)));
    return null;
  }
}

export const PROTOTYPES_UNCHECKED = 'prototypes_folder_unchecked';

const unchecked = (shown: string, error: unknown): FactoryError =>
  new FactoryError(PROTOTYPES_UNCHECKED, `${shown} in the planning folder cannot be checked (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}): fix its permissions and run sf planner setup again.`);

// Return missing directories in parent-first order. Existing entries must be real directories.
export async function checkPrototypes(planningDir: string, workspace: string): Promise<string[]> {
  const missing: string[] = [];
  const workspaceShown = `${PROTOTYPES_DIR}/${workspace}`;
  for (const shown of [PROTOTYPES_DIR, workspaceShown]) {
    const path = join(planningDir, shown);
    const found = missing.length > 0 ? undefined : await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(unchecked(shown, error))));
    if (found === undefined) {
      missing.push(path);
    } else if (!found.isDirectory()) {
      throw new FactoryError('planning_copy_unsafe', `${shown} in the planning folder is a link or not a folder: remove it and run sf planner setup again.`);
    }
  }
  if (missing.length === 0) {
    await realpath(join(planningDir, workspaceShown)).catch((error: unknown) => Promise.reject(unchecked(workspaceShown, error)));
  }
  return missing;
}

// Return the real path for the planner's write permissions.
export async function preparePrototypes(planningDir: string, workspace: string): Promise<string> {
  for (const path of await checkPrototypes(planningDir, workspace)) {
    await mkdir(path, { mode: 0o700 });
  }
  const shown = `${PROTOTYPES_DIR}/${workspace}`;
  return realpath(join(planningDir, shown)).catch((error: unknown) => Promise.reject(unchecked(shown, error)));
}
