// The factory's own secrets in the state directory: the state directory itself, the dashboard
// token's and the MCP token's files, how a token file is read, and both tokens at once for the
// Redactor of a reviewer's run.
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';

export const DASHBOARD_TOKEN_FILE = 'dashboard-token';
// The MCP token: the secret every request to the endpoint carries, kept in the state
// directory (mode 0600) across starts, in the dashboard token's format; a value of its own.
export const MCP_TOKEN_FILE = 'mcp-token';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
// The most a token file may hold: one token, its line end and some white space.
const MAX_TOKEN_BYTES = 1024;

export const STATE_DIR_UNSAFE = 'state_dir_unsafe';

const unsafeStateDir = (dir: string, why: string, fix: string): FactoryError =>
  new FactoryError(STATE_DIR_UNSAFE, `The state directory ${dir} ${why} (${STATE_DIR_UNSAFE}); ${fix}`);

const present = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

// At sf serve's start, before anything reads or writes the state directory (SF_STATE_DIR or
// XDG_STATE_HOME may point under /tmp, where another account can make it first). Every folder above
// its real path must belong to uid or root (trustedFolder), and so must every link on the way to it;
// and no other account may rename what such a folder holds (othersMayRename), since the rest of sf
// serve goes on using the path, and a folder or the state directory swapped there after the check
// would be that account's. The home folder and the folders above it are checked for their owner
// only: a home folder others may write must not stop the default state directory. All this is
// checked from / down before anything is looked up or made inside a folder (checkFolders). A missing one is then made with mode 0700,
// its missing parents too, and checked again. It must be a real directory (not a link) of uid;
// anything else throws state_dir_unsafe, naming the path and the folder. A wider mode is narrowed
// to 0700, and a dashboard-token that is uid's own regular file with group or other bits to 0600
// (kept, so a bookmark keeps working); a folder named dashboard-token is removed, so the dashboard
// can write its new token (narrowTokenFile). The checks and the changes go to one path, dir resolved: a
// trailing slash, which would follow a linked state directory, is dropped (the link is refused, so
// dir as given names the same directory), and a `..`, which the kernel takes after a link but
// resolve before it, is refused. uid: the factory's user (the tests' seam); undefined checks
// no owner and no write bits. owners: who the folders above may belong to besides uid, and whose
// write bits count (folderOwners; the tests' seam too).
export async function prepareStateDir(given: string, uid: number | undefined = process.getuid?.(), owners?: FolderOwners): Promise<void> {
  if (given.split('/').includes('..')) {
    throw unsafeStateDir(given, 'has a .. in its path', 'point SF_STATE_DIR at a path without .. names.');
  }
  const dir = resolve(given);
  const known = uid === undefined ? undefined : (owners ?? (await folderOwners()));
  const check = async (): Promise<boolean> => (uid === undefined || known === undefined ? (await present(dir)) !== undefined : checkFolders(dir, uid, known));
  // Made only when nothing is there: a dangling link is refused below, never followed to make its target.
  if (!(await check())) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Again on what was made: a folder swapped in above it meanwhile is refused.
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

// The most links checkFolders follows above the state directory (the kernel's own limit).
const MAX_LINKS = 40;

// Walks dir's path from / one name at a time, following every link above dir (never dir itself),
// and checks each folder it reaches, a real path, before it looks inside it: one that is not
// trustedFolder, or that othersMayRename, throws state_dir_unsafe naming it, even when this user
// cannot search it. So every folder above dir's real path is checked, from the top. A link on the
// way must be trustedFolder too: its owner could point it elsewhere later. dir: an absolute path
// without `.` or `..` names (resolved). Returns whether dir exists.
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
      // Only from a link's target; the parent of a real path is real, and checked already.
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

// Who a folder above the state directory may belong to besides the user. root: the uid root's
// folders read as here (rootUid), undefined when this user namespace does not map root.
// unmapped: the uid every unmapped account's folders read as in this user namespace
// (unmappedUid), undefined where none reads so. home: the real path of the user's home folder,
// whose write bits, and those of the folders above it, are not checked; missing: every folder's
// are. group: the user's private group (privateGroup), whose write bits do not count; missing: no
// group's write bits count as the user's own.
export interface FolderOwners {
  root: number | undefined;
  unmapped: number | undefined;
  home?: string | undefined;
  group?: number | undefined;
}

// The uid root (uid 0 of the parent namespace) reads as in this user namespace, from its uid_map
// (lines "inside outside count"): the inside uid of the range whose outside starts at 0; undefined
// when no range maps root (a rootless namespace that maps its 0 to an ordinary user, or a sandbox
// that maps only the user). No uid_map to read (no namespaces, another system): 0.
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

// The uid an unmapped account's files read as in this user namespace: the kernel's overflow uid
// (overflow, the text of /proc/sys/kernel/overflowuid), but only when no range of the uid_map maps
// that uid inside; where one does (no user namespace: "0 0 4294967295"), it is a real account's
// (nobody's), and undefined. No uid_map or no overflow uid to read: undefined.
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

// This process's FolderOwners.
export async function folderOwners(): Promise<FolderOwners> {
  const uidMap = await readFile('/proc/self/uid_map', 'utf8').catch(() => undefined); // no /proc (another system): no namespace to read, root is 0
  const overflow = await readFile('/proc/sys/kernel/overflowuid', 'utf8').catch(() => undefined); // unreadable: no owner counts as unmapped, which only refuses more
  const home = await realpath(homedir()).catch(() => undefined); // no home folder to resolve: every folder's write bits are checked, which only refuses more
  const passwd = await readFile('/etc/passwd', 'utf8').catch(() => undefined); // unreadable: no private group, which only refuses more
  const groups = await readFile('/etc/group', 'utf8').catch(() => undefined); // the same
  return { root: rootUid(uidMap), unmapped: unmappedUid(uidMap, overflow), home, group: privateGroup(process.getuid?.(), process.getgid?.(), passwd, groups) };
}

// A field of /etc/passwd or /etc/group as a number; undefined when it is not one (an empty field
// must not read as 0, root's).
const idField = (field: string | undefined): number | undefined => (field !== undefined && /^\d+$/.test(field) ? Number(field) : undefined);

// The user's primary group gid when it is the user's private group: no other account of passwd has
// it as its primary group, and group lists it with no member but the user (users made with a group
// of their own, where a umask of 002 makes their folders group-writable). Anything else (another
// account in it, the group or the user not listed, a file not read): undefined.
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

// Whether another account may rename or remove what a folder above the state directory holds, and
// so swap the checked state directory, or a folder on its way, for one of its own after the check:
// the folder (mode, gid: its lstat) can be written by others, or by a group that is not the user's
// private one, and has no sticky bit (with it, only an entry's owner, the folder's or root may
// rename the entry, and those on the way are the user's or root's). Never for /, the home folder
// or a folder above it: whoever may rename there can replace the user's whole home (its shell's
// start files, ~/.local/bin, the factory's settings) and controls the factory already.
export function othersMayRename(folder: string, mode: number, gid: number, { home, group }: FolderOwners): boolean {
  if ((mode & 0o1000) !== 0 || folder === '/' || (home !== undefined && (home === folder || home.startsWith(`${folder}/`)))) {
    return false;
  }
  return (mode & 0o002) !== 0 || ((mode & 0o020) !== 0 && gid !== group);
}

// Whether a folder above the state directory, of owner, may stay there: uid's or root's. An owner
// this user namespace cannot name (unmapped: root's folders read so where root is not mapped, and
// so does any other unmapped account's) cannot be told apart from another account and is refused,
// the home folder and the folders above it included, except for / alone: it holds every program
// the factory runs (node, git, the factory itself), so whoever owns it controls the factory
// already, and a state directory under it adds nothing.
export function trustedFolder(folder: string, owner: number, uid: number, { root, unmapped }: FolderOwners): boolean {
  return owner === uid || owner === root || (folder === '/' && unmapped !== undefined && owner === unmapped);
}

// A token file that is uid's own regular file with group or other bits: set to 0600 on the handle
// opened without following a link. A folder in its place is removed with what it holds (rm does not
// follow a link inside it), since the dashboard's new token cannot be renamed over a folder; one
// this user cannot remove throws state_dir_unsafe, naming it. A missing file, a link or anything
// else is left as it is (the token read refuses it, and the dashboard's new token is renamed over it).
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
  } catch { // missing, a link or not this user's to open: nothing to narrow, the token read refuses it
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

// A token file of the state directory: its token, or undefined when the file is missing. The file
// is opened without following a link and without blocking, and checked on that handle: a regular
// file of this user and, private (the default), with no group or other bits. Anything else (a link,
// a FIFO, a socket or a device, whether it opens or not), or a file that does not hold one token,
// is invalid (the error never holds the file's content).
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
    // A link (ELOOP) or a file this user cannot open (EACCES, EPERM).
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      throw invalid();
    }
    // A socket (ENXIO), a device without its driver (ENXIO, ENODEV) or anything else that is
    // there but not a regular file; any other failure (a regular file, or a lookup that failed) is
    // thrown as it is.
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

// The dashboard token and the MCP token of the state directory, in that order; a token file that
// is missing, unreadable or holds no token adds none. Read without following a link, as a regular
// file of this user, but with any mode: a value read here is only redacted, so a token whose file
// has wider bits is still redacted.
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
