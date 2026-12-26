// Validate the state directory and read its dashboard and MCP tokens.
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';

export const DASHBOARD_TOKEN_FILE = 'dashboard-token';
export const MCP_TOKEN_FILE = 'mcp-token';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const MAX_TOKEN_BYTES = 1024;

export const STATE_DIR_UNSAFE = 'state_dir_unsafe';

const unsafeStateDir = (dir: string, why: string, fix: string): FactoryError =>
  new FactoryError(STATE_DIR_UNSAFE, `The state directory ${dir} ${why} (${STATE_DIR_UNSAFE}); ${fix}`);

const present = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

// Call before using the state directory.
// Reject .. because resolve and the kernel can handle it differently after a symlink.
// Without a UID, skip parent checks. Permission tightening still applies.
export async function prepareStateDir(given: string, uid: number | undefined = process.getuid?.(), owners?: FolderOwners): Promise<void> {
  if (given.split('/').includes('..')) {
    throw unsafeStateDir(given, 'has a .. in its path', 'point SF_STATE_DIR at a path without .. names.');
  }
  // Strip trailing slashes so lstat checks the final symlink itself.
  const dir = resolve(given);
  const known = uid === undefined ? undefined : (owners ?? (await folderOwners()));
  const check = async (): Promise<boolean> => (uid === undefined || known === undefined ? (await present(dir)) !== undefined : checkFolders(dir, uid, known));
  // A dangling final link counts as present so mkdir never follows it.
  if (!(await check())) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Recheck the parents after mkdir in case an unsafe directory appeared during creation.
    await check();
  }
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw unsafeStateDir(dir, 'is a link or not a directory', 'point SF_STATE_DIR at a directory of your own, or remove the link and start sf serve again.');
  }
  if (uid !== undefined && info.uid !== uid) {
    throw unsafeStateDir(dir, 'belongs to another user', 'point SF_STATE_DIR at a directory of your own (the default ~/.local/state/software-factory is).');
  }
  if ((info.mode & 0o077) !== 0) {
    await chmod(dir, 0o700);
  }
  await narrowTokenFile(join(dir, DASHBOARD_TOKEN_FILE), uid);
}

// Use the kernel's symlink traversal limit.
const MAX_LINKS = 40;

// Check each parent before looking inside it, even if it is unsearchable. Check links
// above dir too because their owners can retarget them. Pass a resolved absolute dir.
async function checkFolders(dir: string, uid: number, owners: FolderOwners): Promise<boolean> {
  const names = dir.split('/').filter((name) => name !== '');
  let folder = '/';
  for (let links = 0; names.length > 0;) {
    const here = await lstat(folder);
    if (!trustedFolder(folder, here.uid, uid, owners)) {
      throw unsafeStateDir(dir, `is under ${folder}, which belongs to neither you nor root`, 'point SF_STATE_DIR at a directory under folders of your own or root\'s (in a user namespace that does not map root, root\'s folders cannot be told from another account\'s: start sf serve outside it).');
    }
    if (othersMayRename(folder, here.mode, here.gid, owners)) {
      throw unsafeStateDir(dir, `is under ${folder}, where another account may rename what it holds (mode ${(here.mode & 0o7777).toString(8)})`, `remove the group and other write bits of ${folder} (chmod go-w), set its sticky bit (chmod +t), or point SF_STATE_DIR at a directory under folders only you or root may write.`);
    }
    const name = names.shift() as string;
    if (name === '.' || name === '..') {
      // These segments can only come from a symlink target.
      folder = name === '..' ? dirname(folder) : folder;
      continue;
    }
    const next = join(folder, name);
    const info = await present(next);
    if (info === undefined) {
      return false;
    }
    if (names.length === 0) {
      return true;
    }
    if (!info.isSymbolicLink()) {
      folder = next;
      continue;
    }
    if (!trustedFolder(next, info.uid, uid, owners)) {
      throw unsafeStateDir(dir, `is under the link ${next}, which belongs to neither you nor root`, 'point SF_STATE_DIR at a directory under links and folders of your own or root\'s.');
    }
    links += 1;
    if (links > MAX_LINKS) {
      throw unsafeStateDir(dir, `is under more than ${MAX_LINKS} links`, 'point SF_STATE_DIR at a directory under real folders.');
    }
    const target = await readlink(next);
    names.unshift(...target.split('/').filter((part) => part !== ''));
    folder = isAbsolute(target) ? '/' : folder;
  }
  return true;
}

export interface FolderOwners {
  // Root's UID as mapped into this namespace.
  root: number | undefined;
  // The overflow UID if it represents unmapped owners.
  unmapped: number | undefined;
  // Real home path. Skip write checks here and above.
  home?: string | undefined;
  // Private group whose write bits are safe.
  group?: number | undefined;
}

// uid_map rows give inside UID, outside UID and count. Return undefined for unmapped root.
// Without a map, assume root is UID 0.
export function rootUid(uidMap: string | undefined): number | undefined {
  if (uidMap === undefined) {
    return 0;
  }
  for (const line of uidMap.split('\n')) {
    const [inside, outside, count] = line.trim().split(/\s+/).map(Number);
    if (outside === 0 && inside !== undefined && Number.isInteger(inside) && count !== undefined && count > 0) {
      return inside;
    }
  }
  return undefined;
}

// Treat the kernel's overflow UID as unmapped only if the uid_map has no inside range
// covering it. Without both inputs the overflow UID cannot identify unmapped owners.
export function unmappedUid(uidMap: string | undefined, overflow: string | undefined): number | undefined {
  const uid = overflow !== undefined && /^\d+$/.test(overflow.trim()) ? Number(overflow.trim()) : undefined;
  if (uidMap === undefined || uid === undefined) {
    return undefined;
  }
  for (const line of uidMap.split('\n')) {
    const [inside, , count] = line.trim().split(/\s+/).map(Number);
    if (inside !== undefined && count !== undefined && Number.isInteger(inside) && uid >= inside && uid - inside < count) {
      return undefined;
    }
  }
  return uid;
}

export async function folderOwners(): Promise<FolderOwners> {
  const uidMap = await readFile('/proc/self/uid_map', 'utf8').catch(() => undefined);
  const overflow = await readFile('/proc/sys/kernel/overflowuid', 'utf8').catch(() => undefined);
  const home = await realpath(homedir()).catch(() => undefined);
  const passwd = await readFile('/etc/passwd', 'utf8').catch(() => undefined);
  const groups = await readFile('/etc/group', 'utf8').catch(() => undefined);
  return { root: rootUid(uidMap), unmapped: unmappedUid(uidMap, overflow), home, group: privateGroup(process.getuid?.(), process.getgid?.(), passwd, groups) };
}

// An empty ID field must never parse as zero.
const idField = (field: string | undefined): number | undefined => (field !== undefined && /^\d+$/.test(field) ? Number(field) : undefined);

// Verify the group in both passwd and group before treating its write access as private.
export function privateGroup(uid: number | undefined, gid: number | undefined, passwd: string | undefined, groups: string | undefined): number | undefined {
  if (uid === undefined || gid === undefined || passwd === undefined || groups === undefined) {
    return undefined;
  }
  const accounts = passwd.split('\n').map((line) => line.split(':')).filter((fields) => fields.length >= 4);
  const name = accounts.find((fields) => idField(fields[2]) === uid)?.[0];
  if (name === undefined || accounts.some((fields) => idField(fields[2]) !== uid && idField(fields[3]) === gid)) {
    return undefined;
  }
  const entries = groups.split('\n').map((line) => line.split(':')).filter((fields) => fields.length >= 4 && idField(fields[2]) === gid);
  const own = (fields: string[]): boolean => (fields[3] ?? '').split(',').every((member) => member.trim() === '' || member.trim() === name);
  return entries.length > 0 && entries.every(own) ? gid : undefined;
}

// A shared writable parent can let another user replace a checked path. With the sticky bit,
// only root or the directory or entry owner can rename an entry. Skip write checks at / and
// at or above home, where write access already lets someone replace the user's programs.
export function othersMayRename(folder: string, mode: number, gid: number, { home, group }: FolderOwners): boolean {
  if ((mode & 0o1000) !== 0 || folder === '/' || (home !== undefined && (home === folder || home.startsWith(`${folder}/`)))) {
    return false;
  }
  return (mode & 0o002) !== 0 || ((mode & 0o020) !== 0 && gid !== group);
}

// An unmapped UID can represent several accounts. Accept it only at /, whose owner
// already controls the programs the factory runs.
export function trustedFolder(folder: string, owner: number, uid: number, { root, unmapped }: FolderOwners): boolean {
  return owner === uid || owner === root || (folder === '/' && unmapped !== undefined && owner === unmapped);
}

// Keep the dashboard token when tightening its mode so bookmarks keep working.
// Remove a directory in its place because the new token cannot be renamed over it.
async function narrowTokenFile(path: string, uid: number | undefined): Promise<void> {
  if ((await present(path))?.isDirectory() === true) {
    await rm(path, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      throw unsafeStateDir(dirname(path), `holds a folder ${basename(path)} that sf serve cannot remove (${error.code ?? 'unknown error'})`, `remove ${path} and start sf serve again.`);
    });
    return;
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { // Missing, linked or unopenable token. Leave it for the regular token lookup.
    return;
  }
  try {
    const info = await handle.stat();
    if (info.isFile() && (uid === undefined || info.uid === uid) && (info.mode & 0o077) !== 0) {
      await handle.chmod(0o600);
    }
  } finally {
    await handle.close();
  }
}

// A missing file returns undefined. Open without following links or blocking on a FIFO,
// then check the opened handle. A token file holds one 64-digit lowercase hex value.
// Keep the file's contents out of invalid-token errors.
export async function readTokenFile(stateDir: string, file: string, invalid: () => FactoryError, { private: privateOnly = true } = {}): Promise<string | undefined> {
  const path = join(stateDir, file);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return undefined;
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      throw invalid();
    }
    if ((await lstat(path).catch(() => undefined))?.isFile() === false) {
      throw invalid();
    }
    throw error;
  }
  let text: string;
  try {
    const info = await handle.stat();
    const uid = process.getuid?.();
    if (!info.isFile() || (uid !== undefined && info.uid !== uid) || (privateOnly && (info.mode & 0o077) !== 0)) {
      throw invalid();
    }
    const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_TOKEN_BYTES) {
      throw invalid();
    }
    text = buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
  const token = text.trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw invalid();
  }
  return token;
}

// Read for redaction even if a token file's permissions are too broad. Skip failed reads.
export async function factoryTokens(paths: { stateDir: string }): Promise<string[]> {
  const tokens: string[] = [];
  for (const file of [DASHBOARD_TOKEN_FILE, MCP_TOKEN_FILE]) {
    const token = await readTokenFile(paths.stateDir, file, () => new FactoryError('invalid_token', `${file} does not hold a token.`), { private: false }).catch(() => undefined);
    if (token !== undefined) {
      tokens.push(token);
    }
  }
  return tokens;
}
