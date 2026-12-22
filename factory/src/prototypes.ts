// The planners' prototypes: <planning dir>/prototypes/<workspace>/<ticket>/<name>.html, one
// self-contained HTML file for each question a Claude Code planner settles with the user before it
// cuts a ticket (the planning-tasks skill, step 3). <planning dir> is planningDir's (src/config.ts),
// beside the planning copies. sf planner setup makes the prototypes folder and the workspace's
// (0700, never through a link) and gives the workspace's planning copy Write and Edit there alone
// (src/planning-copy.ts); the planner's Write tool makes a ticket's folder and its files. The
// dashboard shows a ticket's prototype read-only, in a sandboxed frame of a page of its own, and
// lists a ticket's prototypes (src/dashboard-reads.ts). A Task's design claim pins one by name and
// SHA-256: its claim reads and verifies the source, publishes the bytes in the job's folder, and each
// Implement or Fix launch reads that copy again (the section at the end).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_PATTERN } from './task-file.js';

export const PROTOTYPES_DIR = 'prototypes';

// A prototype's file name: lower-case letters, digits and "-", starting with a letter or a digit,
// then .html; at most 64 characters.
export const PROTOTYPE_FILE = /^[a-z0-9][a-z0-9-]{0,58}\.html$/;
// The largest prototype the dashboard serves or lists.
export const MAX_PROTOTYPE_BYTES = 4 * 1024 * 1024;
// The most prototypes a ticket's list holds, the newest.
export const MAX_PROTOTYPES = 50;

// A ticket's prototype as its payloads list it: the file's name and when it last changed (ISO).
export interface PrototypeEntry {
  name: string;
  modified: string;
}

// The policy of the factory's page that shows one prototype: no script of its own, one frame, from
// the dashboard's origin only, so the frame's navigations stay there.
export const PROTOTYPE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'";
// The prototype's own policy: a sandbox with scripts only (an opaque origin, without the dashboard's
// cookie, storage or API) that loads nothing and runs only in a frame of the dashboard's origin.
export const PROTOTYPE_FRAME_CSP = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; webrtc 'block'";

// The factory's page for one prototype: its title, and the file in a sandboxed frame that fills the
// screen, from the frame's root address (through the dashboard's cookie, never the token). The names
// are checked ones (jobKey, PROTOTYPE_FILE): none holds a character to escape.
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
// The codes of a path that is missing, a link, or not what its open asks for.
const ABSENT = ['ENOENT', 'ENOTDIR', 'ELOOP'];

// Every folder on the way to a prototype is opened without following a link, and what is in it is
// reached only through that handle (Linux's /proc/self/fd/<fd>): a folder swapped for a link
// meanwhile sends no read anywhere else.
const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Runs work with the folder at path open, given its handle's path; undefined when the folder is
// missing, a link or no folder. Any other failure is thrown.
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

// A ticket's folder, open through the root's and the workspace's handles (undefined as inFolder's).
function inTicket<T>(root: string, workspace: string, ticket: string, work: (dir: string | undefined) => Promise<T>): Promise<T> {
  // The folder name, opened in parent's handle, or undefined when parent is.
  const inChild = (parent: string | undefined, name: string, next: (dir: string | undefined) => Promise<T>): Promise<T> =>
    parent === undefined ? next(undefined) : inFolder(join(parent, name), next);
  return inFolder(root, (rootDir) => inChild(rootDir, workspace, (workspaceDir) => inChild(workspaceDir, ticket, work)));
}

const validNames = (workspace: string, ticket: string): boolean => WORKSPACE_NAME_PATTERN.test(workspace) && TICKET_PATTERN.test(ticket);

// A prototype's bytes, read through each folder's handle (the root, the workspace's, the ticket's),
// none followed through a link, the file opened without following one or waiting on a pipe;
// undefined when a name fails its pattern (WORKSPACE_NAME_PATTERN, TICKET_PATTERN, PROTOTYPE_FILE),
// a folder or the file is missing or a link, the file is no regular file or holds more than
// MAX_PROTOTYPE_BYTES. Any other failure is thrown.
export async function readPrototype(root: string, workspace: string, ticket: string, name: string): Promise<Buffer | undefined> {
  if (!validNames(workspace, ticket) || !PROTOTYPE_FILE.test(name)) {
    return undefined;
  }
  return inTicket(root, workspace, ticket, async (dir) => (dir === undefined ? undefined : fileBytes(join(dir, name))));
}

// The file's bytes, opened without following a link or waiting on a pipe; undefined when it is
// missing, a link, no regular file or more than MAX_PROTOTYPE_BYTES. Any other failure is thrown.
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
    // One byte more than the bound tells a file that grew since its size was read.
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

// A ticket's prototypes: each regular file of its folder with a PROTOTYPE_FILE name and at most
// MAX_PROTOTYPE_BYTES, newest first (then by name), at most MAX_PROTOTYPES. Never throws: names that
// fail their patterns, or a folder that is missing, a link or unreadable, give [].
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
        // A file gone or unreadable since the listing is left out.
        const stats = await lstat(join(dir, entry.name)).catch(() => undefined);
        if (stats !== undefined && stats.isFile() && stats.size <= MAX_PROTOTYPE_BYTES) {
          found.push({ name: entry.name, mtime: stats.mtime, mtimeMs: stats.mtimeMs });
        }
      }
      found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return found.slice(0, MAX_PROTOTYPES).map(({ name, mtime }) => ({ name, modified: mtime.toISOString() }));
    });
  } catch { // unreadable: no prototypes listed
    return [];
  }
}

// <planning dir>/prototypes.
export const prototypesRoot = (planningDir: string): string => join(planningDir, PROTOTYPES_DIR);

// ---------- A design claim's prototype (src/workflow-principles.ts) ----------

// Why a pinned prototype read failed: the folder or file could not be checked, a part is missing,
// a link, of the wrong type or hard-linked, over MAX_PROTOTYPE_BYTES, or not the declared digest.
export type PinnedProblem = 'unchecked' | 'missing' | 'linked' | 'large' | 'mismatch';
export class PinnedPrototypeError extends Error {
  constructor(readonly problem: PinnedProblem) {
    super(`The prototype read failed (${problem}).`);
  }
}

// The claim's refusals of its source (invalid_content), by problem.
const CLAIM_MESSAGES: Record<PinnedProblem, string> = {
  unchecked: 'The planning folder or source for prototype could not be checked.',
  missing: 'The declared prototype was not found.',
  linked: 'prototype must be a single-link regular file reached through real directories.',
  large: 'prototype exceeds 4 MiB.',
  mismatch: 'prototype does not match the declared SHA-256.',
};

// The folder at path, opened without following a link, through which work reads; the open's
// failure as a problem (missing, linked) for below, unchecked for the root itself.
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

// The bytes of root/<folders...>/<name>: every folder below root a real one opened through its
// parent's handle, the file a regular one of one link opened without following a link or waiting
// on a pipe, at most MAX_PROTOTYPE_BYTES as read, whose SHA-256 is sha256. A PinnedPrototypeError
// otherwise.
async function readPinned(root: string, folders: readonly string[], name: string, sha256: string): Promise<Buffer> {
  const below = (dir: string, rest: readonly string[]): Promise<Buffer> => (rest.length === 0 ? pinnedFile(join(dir, name), sha256) : inPinned(join(dir, rest[0]!), false, (next) => below(next, rest.slice(1))));
  return inPinned(root, true, (dir) => below(dir, folders));
}

// The file of readPinned at path (in its folder's handle), checked and hashed as it says.
async function pinnedFile(path: string, sha256: string): Promise<Buffer> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ELOOP') {
      throw new PinnedPrototypeError(code === 'ENOENT' ? 'missing' : 'linked');
    }
    // An entry that cannot be opened for reading (a socket's ENXIO, say): of the wrong type when it is no regular file of one link.
    const found = await lstat(path).catch(() => undefined);
    throw new PinnedPrototypeError(found !== undefined && (!found.isFile() || found.nlink !== 1) ? 'linked' : 'unchecked');
  }
  try {
    const stats = await handle.stat().catch(() => Promise.reject(new PinnedPrototypeError('unchecked')));
    if (!stats.isFile() || stats.nlink !== 1) {
      throw new PinnedPrototypeError('linked');
    }
    // One byte more than the bound tells a file larger than it, whatever its size said.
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

// A design claim's prototype source: prototypes/<workspace>/<ticket>/<name> beneath the planning
// folder (planningDir, resolved here, then opened without following a link), read as readPinned
// does; invalid_content with the problem's message otherwise.
export async function readClaimPrototype(planningDir: () => string, workspace: string, ticket: string, name: string, sha256: string): Promise<Buffer> {
  try {
    if (!validNames(workspace, ticket) || !PROTOTYPE_FILE.test(name)) {
      throw new PinnedPrototypeError('unchecked');
    }
    let root: string;
    try {
      root = await realpath(planningDir());
    } catch { // not configured or not resolvable: the source cannot be checked
      throw new PinnedPrototypeError('unchecked');
    }
    return await readPinned(root, [PROTOTYPES_DIR, workspace, ticket], name, sha256);
  } catch (error) {
    throw new FactoryError('invalid_content', CLAIM_MESSAGES[error instanceof PinnedPrototypeError ? error.problem : 'unchecked']);
  }
}

// The job's copy of its prototype: <jobDir>/prototype/<name>.
export const JOB_PROTOTYPE_DIR = 'prototype';

// Publishes a claim's verified prototype bytes as <jobDir>/prototype/<name>: the folders made with
// mode 0700 when missing; the prototype folder must be a real one of this user, made 0700 through its
// own handle when it was left broader; the file written whole to a temporary file (0600) and renamed
// over it. Throws when the folder is not, or cannot be made, private.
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

// The job's copy read back for a launch (readPinned beneath the job's folder, opened without
// following a link); a PinnedPrototypeError when it is not the pinned file.
export function readJobPrototype(jobDir: string, name: string, sha256: string): Promise<Buffer> {
  return PROTOTYPE_FILE.test(name) ? readPinned(jobDir, [JOB_PROTOTYPE_DIR], name, sha256) : Promise.reject(new PinnedPrototypeError('unchecked'));
}

// A launch's private copy of the job's prototype: the job's copy read again as its claim pinned it
// (readJobPrototype), its verified bytes written (0600, never over an entry) into a folder of its own
// (0700, mkdtemp) in the state's tmp folder, which must be a real folder of this user (no link), and
// removed with the launch. Its real path is what the launch's wrapper binds, once it found it outside
// every writable bind (src/execution/workflow-agent-launch.ts's privateCopy). null when the job's copy
// is not the pinned file or the copy cannot be made.
export interface LaunchCopy {
  name: string;
  path: string; // the copy's real path
  dir: string; // the real path of its own folder
  dispose(): Promise<void>;
}
export async function launchPrototype(jobDir: string, stateDir: string, name: string, sha256: string): Promise<LaunchCopy | null> {
  let dir: string | undefined;
  try {
    const bytes = await readJobPrototype(jobDir, name, sha256);
    const parent = join(stateDir, 'tmp');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const found = await lstat(parent);
    if (!found.isDirectory() || (process.getuid !== undefined && found.uid !== process.getuid())) {
      throw new PinnedPrototypeError('unchecked'); // the state's tmp folder is not a real folder of this user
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

// The code of a prototypes folder whose path cannot be checked (lstat or realpath failed).
export const PROTOTYPES_UNCHECKED = 'prototypes_folder_unchecked';

// The refusal of shown, a path relative to the planning folder, that error kept from being checked.
const unchecked = (shown: string, error: unknown): FactoryError =>
  new FactoryError(PROTOTYPES_UNCHECKED, `${shown} in the planning folder cannot be checked (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}): fix its permissions and run sf planner setup again.`);

// Checks <planning dir>/prototypes, then its folder of workspace, without writing anything: each
// one that exists must be a folder, not a link (lstat, never followed), else planning_copy_unsafe;
// a path lstat fails on other than by its absence, or the workspace's folder realpath fails on, is
// prototypes_folder_unchecked. The missing ones, in that order (the workspace's is missing when the
// first is).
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

// Makes <planning dir>/prototypes, then its folder of workspace, each with mode 0700 when missing,
// after checkPrototypes. Nothing in them changes. The workspace folder's real path (a failure is
// prototypes_folder_unchecked).
export async function preparePrototypes(planningDir: string, workspace: string): Promise<string> {
  for (const path of await checkPrototypes(planningDir, workspace)) {
    await mkdir(path, { mode: 0o700 });
  }
  const shown = `${PROTOTYPES_DIR}/${workspace}`;
  return realpath(join(planningDir, shown)).catch((error: unknown) => Promise.reject(unchecked(shown, error)));
}
