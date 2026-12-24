// The files sf restart --keep-files keeps: saved from the old worktree into a directory of their
// own under the state directory, then copied into the new worktree, or merged there when the base
// changed them since the earlier job's base commit. A file that cannot be saved refuses the restart.
// Every read and write goes only along real folders: a path with a parent that is a link or not a
// folder is gone from the side it is read from and skipped on the side it is written to (a worktree
// may track a link to a folder outside it), and the destination leaf is never followed.
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, type FileHandle, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { FactoryError } from '../errors.js';
import { type GitResult, runGit } from '../git.js';
import { MAX_PATCH_BYTES } from '../patch.js';
import { isPlaceholder } from '../placeholders.js';
import { isForbidden } from '../repo-files.js';
import { TASK_DIR } from '../task-file.js';

// The files sf restart --keep-files keeps: their paths relative to the worktree, saved
// under dir until the new worktree exists.
export interface Kept {
  dir: string;
  paths: string[];
}

const COPY_CHUNK_BYTES = 64 * 1024;
// The most files a refused save names.
const MAX_NAMED = 20;
// Git's warnings are read whole below this length (runGit, src/git.ts); from it on the rest may be missing.
const MAX_WARNINGS = 4096;
// The most bytes read of the list of every tracked file, and the mode a submodule has in it.
const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const SUBMODULE_MODE = '160000';

// Something in the old worktree that could not be saved, with the reason.
interface Unsaved {
  path: string;
  why: string;
}

// What there is to save: the paths to try, and what no such path can keep.
interface ToSave {
  paths: string[];
  failed: Unsaved[];
}

// What copyEntry did: copied; gone (nothing to copy: a deleted file); skipped, with the reason.
type Copied = { kind: 'copied' } | { kind: 'gone' } | { kind: 'skipped'; why: string };

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// A failure's reason for a message the user sees: a system error's code and description without the
// host's path that Node's own text holds.
function pathFreeReason(error: unknown): string {
  const { errno } = (error ?? {}) as NodeJS.ErrnoException;
  const known = errno === undefined ? undefined : getSystemErrorMap().get(errno);
  return known === undefined ? reason(error) : `${known[0]}: ${known[1]}`;
}

// The parent folders of path under root, each a real folder. On the side written to (create) a
// missing one is made, and a link or anything but a folder skips the path; on the side read from
// either is the path's absence (gone).
async function realParents(root: string, segments: readonly string[], create: boolean): Promise<Copied | undefined> {
  for (let depth = 1; depth < segments.length; depth += 1) {
    const folder = join(root, ...segments.slice(0, depth));
    let info = await lstat(folder).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (info === undefined && !create) {
      return { kind: 'gone' };
    }
    if (info === undefined) {
      await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)));
      info = await lstat(folder);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return create ? { kind: 'skipped', why: `${segments.slice(0, depth).join('/')} is a link or not a folder` } : { kind: 'gone' };
    }
  }
  return undefined;
}

// Copies every byte of input into output, from their current offsets: a write that takes only part
// of a chunk is repeated for the rest, and one that takes nothing fails.
async function copyBytes(input: FileHandle, output: FileHandle): Promise<void> {
  const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
  for (;;) {
    const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      return;
    }
    for (let written = 0; written < bytesRead;) {
      const { bytesWritten } = await output.write(buffer, written, bytesRead - written, null);
      if (bytesWritten <= 0) {
        throw new Error('a write took no bytes');
      }
      written += bytesWritten;
    }
  }
}

// Copies one regular file (with its mode) or symbolic link at path from the fromRoot tree to the
// toRoot tree, making its missing folders. Only along real folders (realParents, both sides); the
// source is opened without following a link, and the destination leaf is removed first, then
// created exclusively (never followed). A path that is missing (a deleted file, or one whose folder
// on the source side is a link or not a folder now) is gone; anything but a regular file or a link,
// one that cannot be looked up, a path that leaves its root, or a file whose bytes cannot all be
// copied (removed again), is skipped.
export async function copyEntry(fromRoot: string, toRoot: string, path: string): Promise<Copied> {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { kind: 'skipped', why: 'not a plain relative path' };
  }
  const from = join(fromRoot, ...segments);
  const to = join(toRoot, ...segments);
  const refused = (await realParents(fromRoot, segments, false)) ?? (await realParents(toRoot, segments, true));
  if (refused !== undefined) {
    return refused;
  }
  let info;
  try {
    info = await lstat(from);
  } catch (error) {
    // Only a missing file is a deletion; any other failure to look it up (EACCES) skips it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'gone' };
    }
    return { kind: 'skipped', why: `it could not be looked up: ${pathFreeReason(error)}` };
  }
  if (!info.isFile() && !info.isSymbolicLink()) {
    return { kind: 'skipped', why: 'not a regular file or a link' };
  }
  await rm(to, { force: true });
  if (info.isSymbolicLink()) {
    // Its bytes: a target that is not UTF-8 stays as it is.
    await symlink(await readlink(from, { encoding: 'buffer' }), to);
    return { kind: 'copied' };
  }
  const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await input.stat();
    if (!opened.isFile()) {
      return { kind: 'skipped', why: 'not a regular file' };
    }
    const output = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await copyBytes(input, output);
        await output.chmod(opened.mode & 0o777);
      } finally {
        await output.close();
      }
    } catch (error) {
      // A read, write or close that failed (a full disk): no part of the file stays, and the path is skipped.
      await rm(to, { force: true });
      return { kind: 'skipped', why: `it could not be copied: ${pathFreeReason(error)}` };
    }
  } finally {
    await input.close();
  }
  return { kind: 'copied' };
}

// Whether the file at path became a folder of ordinary files: Git lists the file as deleted, and the
// folder's files as paths of their own. Not so for a submodule or another repository there, whose
// files Git does not list, nor when it cannot be told.
async function becameFolder(worktree: string, baseCommit: string, path: string): Promise<boolean> {
  const folder = join(worktree, path);
  if (!(await lstat(folder).then((info) => info.isDirectory(), () => false))) {
    return false;
  }
  if (!(await lstat(join(folder, '.git')).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT'))) {
    return false;
  }
  const deleted = await runGit(worktree, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', baseCommit, '--', path]);
  return deleted.code === 0 && deleted.stdout.toString('utf8').split('\0').includes(path);
}

// Saves the file at path under dir (copyEntry). Any failure skips it; a file that became a folder is gone.
async function saveEntry(worktree: string, baseCommit: string, dir: string, path: string): Promise<Copied> {
  const copied = await copyEntry(worktree, dir, path).catch((error: unknown): Copied => ({ kind: 'skipped', why: pathFreeReason(error) }));
  return copied.kind === 'skipped' && (await becameFolder(worktree, baseCommit, path)) ? { kind: 'gone' } : copied;
}

// What is at name, the bytes of a path, in the worktree, looked up only along real folders: gone when
// it is missing or a folder on the way is a link or not a folder now (as for copyEntry), and unknown
// when it cannot be looked up.
type Found = 'gone' | 'unknown' | 'folder' | 'other';
async function lookUp(worktree: string, name: Buffer): Promise<Found> {
  const root = Buffer.from(`${worktree}/`);
  for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
    const at = Buffer.concat([root, end < 0 ? name : name.subarray(0, end)]);
    const info = await lstat(at).catch((error: NodeJS.ErrnoException) => error);
    if (info instanceof Error) {
      return info.code === 'ENOENT' ? 'gone' : 'unknown';
    }
    if (end < 0) {
      return info.isDirectory() ? 'folder' : 'other';
    }
    if (!info.isDirectory()) {
      return 'gone';
    }
  }
}

// The whole names in a -z list of Git's, as bytes: the end of a list that was cut is no name.
function rawNames(list: Buffer): Buffer[] {
  const names: Buffer[] = [];
  let start = 0;
  for (let end = list.indexOf(0); end >= 0; end = list.indexOf(0, start)) {
    names.push(list.subarray(start, end));
    start = end + 1;
  }
  return names;
}

// The folders Git's warnings (LC_ALL=C) say it could not open: it leaves out what is in them and does
// not fail. A folder's name may hold any text, a line break or a warning's own too: every warning that
// begins like one counts, whether the rest of it can be read or not. Only the Task's own folder does
// not, which its first characters tell.
function unopened(warnings: string): Unsaved[] {
  const start = "could not open directory '";
  const folders = warnings.split(/^warning: /m).filter((warning) => warning.startsWith(start)).map((warning) => warning.slice(start.length))
    .filter((rest) => !rest.startsWith(`${TASK_DIR}/`))
    .map((rest) => {
      const [, path, why] = /^([^]*\/)': ([^']+)$/.exec(rest.trimEnd()) ?? [];
      return { path: path ?? rest.trimEnd(), why: `it could not be listed${why === undefined ? '' : `: ${why}`}` };
    });
  return warnings.length < MAX_WARNINGS ? folders : [...folders, { path: 'the list of the new files', why: 'Git gave more warnings than are read' }];
}

// As lookUp, for a file of the index. One that is a folder now is gone too: Git lists the folder's files
// as new ones, but not those of a repository there, nor the folder itself then: only that is a folder here.
async function lookUpFile(worktree: string, name: Buffer): Promise<Found> {
  const found = await lookUp(worktree, name);
  return found === 'folder' && (await lookUp(worktree, Buffer.concat([name, Buffer.from('/.git')]))) === 'gone' ? 'gone' : found;
}

// An entry of the index that needs more than Git's own comparison: a submodule, or one that Git is told
// not to look at (hidden: --assume-unchanged, --skip-worktree). info: "<mode> <object> <stage>".
interface IndexEntry {
  name: Buffer;
  info: string;
  submodule: boolean;
  hidden: boolean;
}

// Those entries in the list of git ls-files -v --stage -z ("<tag> <info>\t<path>"): the tag is a small
// letter for --assume-unchanged, and S for --skip-worktree.
function specialEntries(list: Buffer): IndexEntry[] {
  return rawNames(list).flatMap((line) => {
    const tab = line.indexOf('\t');
    const text = line.subarray(0, tab).toString('latin1');
    const entry = { name: line.subarray(tab + 1), info: text.slice(2), submodule: text.startsWith(SUBMODULE_MODE, 2), hidden: /^[a-zS]/.test(text) };
    return entry.submodule || entry.hidden ? [entry] : [];
  });
}

// Runs one Git command that lists the worktree's files, or prepares such a list; throws when it fails, not
// when its output was cut (truncated). Whatever the settings of the user or the repository say, it lists a
// new file, also one whose name differs from a tracked one only in case, marks none in the index as
// unchanged, and lists none that has nothing but another time.
async function gitList(worktree: string, args: string[], { maxBytes = MAX_PATCH_BYTES, env = {}, input }: { maxBytes?: number; env?: Record<string, string>; input?: string } = {}): Promise<GitResult> {
  // Without the warnings about line endings, which would crowd out the ones unopened looks for.
  const settings = ['core.safecrlf=false', 'core.ignoreStat=false', 'core.ignoreCase=false', 'diff.autoRefreshIndex=true', 'status.showUntrackedFiles=normal'];
  const result = await runGit(worktree, [...settings.flatMap((setting) => ['-c', setting]), ...args], maxBytes, undefined, { LC_ALL: 'C', ...env }, input);
  if (result.code !== 0 && !result.truncated) {
    throw new Error(`git ${args[0]} failed (${String(result.code)}): ${result.stderr.trim()}`);
  }
  return result;
}

// The names of the hidden entries, without those that are gone, whose files are not what the index has or
// cannot be looked up: Git compares them by an index of their own, without the marks, in a folder under
// tmpRoot that is removed. When that fails (a full disk), all that are there: a save keeps or names each.
async function hiddenChanges(worktree: string, hidden: readonly IndexEntry[], tmpRoot: string): Promise<Buffer[]> {
  const changed: Buffer[] = [];
  const compared: IndexEntry[] = [];
  for (const entry of hidden) {
    const found = await (entry.submodule ? lookUp : lookUpFile)(worktree, entry.name);
    if (found === 'unknown' || (found === 'folder' && !entry.submodule)) {
      changed.push(entry.name);
    } else if (found !== 'gone') {
      compared.push(entry);
    }
  }
  if (compared.length === 0) {
    return changed;
  }
  let dir: string | undefined;
  try {
    // Absolute, as Git runs in the worktree: the state directory may be a relative path.
    dir = await mkdtemp(join(resolve(tmpRoot), 'index-'));
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    // Each name in Git's quoted form, every byte of it in octal: it may hold any.
    const quoted = (name: Buffer): string => `"${Array.from(name, (byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')}"`;
    // Not split, by either command: a part of it would go into the repository's own folder.
    const whole = ['-c', 'core.splitIndex=false'];
    await gitList(worktree, [...whole, 'update-index', '--index-info'], { env, input: compared.map(({ name, info }) => `${info}\t${quoted(name)}\n`).join('') });
    const differing = await gitList(worktree, [...whole, 'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none'], { env, maxBytes: MAX_INDEX_BYTES });
    if (differing.truncated) {
      throw new Error('their list is too long to be read whole');
    }
    return [...changed, ...rawNames(differing.stdout)];
  } catch (error) {
    console.error(`warning: the files marked in the index of ${worktree} could not be compared, so all of them count as changed: ${reason(error)}`);
    return [...changed, ...compared.map(({ name }) => name)];
  } finally {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// What a save would lose in the folder of the submodule at name, by paths relative to that folder ('' for
// itself). Git's list of the worktree tells of a submodule only what Git finds by its .git, and nothing
// when that is unusable: so the folder has to be the top of a repository's files, and is listed as the
// worktree is, against its own commit.
async function submoduleFiles(worktree: string, name: Buffer, tmpRoot: string): Promise<ToSave> {
  const all = (why: string): ToSave => ({ paths: [], failed: [{ path: '', why }] });
  const found = await lookUp(worktree, name);
  // Nothing is there, or a file or a link, which Git reports; or an empty folder: not set up, as in a new worktree.
  const entries = found === 'gone' || found === 'other' ? [] : await readdir(Buffer.concat([Buffer.from(`${worktree}/`), name])).catch(() => undefined);
  if (entries?.length === 0) {
    return { paths: [], failed: [] };
  }
  if (entries === undefined) {
    return all('the folder of a submodule that could not be listed');
  }
  if (!entries.includes('.git')) {
    return all('files in the folder of a submodule that is not set up');
  }
  if (!isUtf8(name)) {
    return all('files in the folder of a submodule whose name is not valid UTF-8');
  }
  const folder = join(worktree, name.toString('utf8'));
  try {
    // An empty prefix: not a folder of the repository around it, which Git takes when this one's is unusable.
    const top = await runGit(folder, ['rev-parse', '--is-inside-work-tree', '--show-prefix', 'HEAD']);
    const commit = top.code === 0 ? /^true\n\n([0-9a-f]+)\n$/.exec(top.stdout.toString('utf8'))?.[1] : undefined;
    if (commit !== undefined) {
      return await pathsToSave(folder, commit, tmpRoot);
    }
  } catch (error) { // Git cannot start in the folder, or fails on its index or commit: as unusable as its .git
    console.error(`warning: the submodule ${name.toString('utf8')} could not be listed: ${reason(error)}`);
  }
  return all('files in the folder of a submodule that Git cannot read');
}

// The paths a save tries, as the Patch has them (src/patch.ts, changedPaths): the changed tracked files
// and the new ones, without the ignored and the credential-like ones, the Task's own folder and the
// sandbox's placeholders; a change that the index hides from Git counts too (hiddenChanges). And what is
// in the worktree but cannot be kept by such a path, each with its reason: a name that is not UTF-8
// (told by its bytes, as another file may have the name it is read as), a repository of its own that Git
// does not track (it lists the folder alone), files in a submodule that Git does not report
// (submoduleFiles), a folder Git could not open, and the end of a list that is too long. A submodule
// counts as changed for a new file in it too, whatever the Git settings say. tmpRoot: an existing folder
// for temporary files.
async function pathsToSave(worktree: string, baseCommit: string, tmpRoot: string): Promise<ToSave> {
  // A name as text, for a key or a pattern: its bytes, one character each.
  const key = (name: Buffer): string => name.toString('latin1');
  const index = await gitList(worktree, ['ls-files', '-v', '--stage', '-z'], { maxBytes: MAX_INDEX_BYTES });
  const special = specialEntries(index.stdout);
  const submodules: Array<{ name: Buffer; files: ToSave }> = [];
  for (const { name } of special.filter(({ submodule }) => submodule)) {
    submodules.push({ name, files: await submoduleFiles(worktree, name, tmpRoot) });
  }
  // The submodules that refuse the save already are left out of Git's comparison: one that Git cannot read
  // can fail it as a whole. No argument holds a name that is not UTF-8: the pattern for one may match others too.
  const refused = submodules.filter(({ files }) => files.failed.length > 0).map(({ name }) => name);
  const without = refused.map((name) => (isUtf8(name) ? `:(exclude,literal)${name.toString('utf8')}` : `:(exclude,glob)${key(name).replace(/[^\w/-]/g, '?')}`));
  const tracked = await gitList(worktree, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', baseCommit, '--', ...without]);
  // The diff above leaves out a new file of the index that cannot be looked up, without a word: a staged
  // one, one only announced (git add -N) and one in a merge conflict.
  const staged = await gitList(worktree, ['diff', '--cached', '--ita-visible-in-index', '--name-only', '-z', '--no-renames', '--diff-filter=AU', baseCommit]);
  const others = await gitList(worktree, ['ls-files', '--others', '--exclude-standard', '-z']);
  const paths: string[] = [];
  const failed: Unsaved[] = [];
  const names = new Map<string, { name: Buffer; untracked: boolean }>();
  const add = (name: Buffer, untracked = false): void => {
    if (!names.has(key(name))) {
      names.set(key(name), { name, untracked });
    }
  };
  rawNames(tracked.stdout).forEach((name) => add(name));
  rawNames(others.stdout).forEach((name) => add(name, true));
  for (const name of rawNames(staged.stdout)) {
    if ((await lookUpFile(worktree, name)) !== 'gone') {
      add(name);
    }
  }
  const hidden = special.filter((entry) => entry.hidden && !refused.some((name) => name.equals(entry.name)));
  (await hiddenChanges(worktree, hidden, tmpRoot)).forEach((name) => add(name));
  for (const { name, untracked } of names.values()) {
    const path = name.toString('utf8');
    if (path.startsWith(`${TASK_DIR}/`)) {
      continue;
    }
    if (path.endsWith('/')) {
      failed.push({ path, why: 'a Git repository of its own' });
      continue;
    }
    // A submodule is no credential file, whatever its name.
    if (isForbidden(path) && !submodules.some((each) => each.name.equals(name))) {
      continue;
    }
    // Before anything is looked up by path: that may be another file's name.
    if (!isUtf8(name)) {
      if ((await lookUp(worktree, name)) !== 'gone') {
        failed.push({ path, why: 'its name is not valid UTF-8' });
      }
      continue;
    }
    // A placeholder check that fails tells nothing: saving the file then fails too, with the reason.
    if (!untracked || !(await isPlaceholder(worktree, path).catch(() => false))) {
      paths.push(path);
    }
  }
  // One that is itself among the changed paths is refused as that.
  for (const { name, files } of submodules.filter((each) => !names.has(key(each.name)))) {
    const inside = [...files.paths.map((path) => ({ path, why: 'a changed file in a submodule' })), ...files.failed];
    failed.push(...inside.map(({ path, why }) => ({ path: `${name.toString('utf8')}/${path}`, why })));
  }
  failed.push(...unopened(others.stderr));
  if ([tracked, staged, others, index].some((result) => result.truncated)) {
    failed.push({ path: 'the list of the changed files', why: 'it is too long to be read whole' });
  }
  return { paths, failed };
}

// Saves the worktree's changed and new files against baseCommit (pathsToSave) under dir: the Kept.
// Every file is tried; when one could not be saved, each is logged (log: who saves, for the line) and
// restart_refused names them, at most MAX_NAMED, with their reasons. What was saved under dir is the
// caller's to remove.
export async function saveKept(worktree: string, baseCommit: string, dir: string, log: string): Promise<Kept> {
  const found = await pathsToSave(worktree, baseCommit, dir);
  const paths: string[] = [];
  const failed: Unsaved[] = [];
  for (const path of found.paths) {
    const saved = await saveEntry(worktree, baseCommit, dir, path);
    if (saved.kind === 'copied') {
      paths.push(path);
    } else if (saved.kind === 'skipped') {
      failed.push({ path, why: saved.why });
    }
  }
  // A folder with a file named already says nothing new.
  failed.push(...found.failed.filter((folder) => !folder.path.endsWith('/') || !failed.some(({ path }) => path.startsWith(folder.path))));
  if (failed.length > 0) {
    for (const { path, why } of failed) {
      console.error(`warning: ${log}: the kept file ${path} was not saved: ${why}.`);
    }
    const more = failed.length - MAX_NAMED;
    const files = `${failed.slice(0, MAX_NAMED).map(({ path, why }) => `${path} (${why})`).join(', ')}${more > 0 ? `, and ${more} other ${more === 1 ? 'file' : 'files'}` : ''}`;
    throw new FactoryError('restart_refused', `The old worktree's files could not all be kept, so nothing was restarted: ${files}. Repair that and restart again, or restart without keeping the files.`);
  }
  return { dir, paths };
}

// Copies the kept files into the new worktree; returns the paths copied and whether the kept
// directory is to stay: for a file of the caller's (stays), or for one skipped here. One that is
// skipped or cannot be copied is logged (log: who copies, for the line); when the directory is to
// stay, the last line names it.
export async function copyKept(kept: Kept, worktree: string, log: string, stays = false): Promise<{ copied: string[]; skipped: boolean }> {
  const copied: string[] = [];
  let skipped = stays;
  for (const path of kept.paths) {
    try {
      const result = await copyEntry(kept.dir, worktree, path);
      if (result.kind === 'copied') {
        copied.push(path);
      } else {
        skipped = true;
        console.error(`warning: ${log}: the kept file ${path} was not copied into the worktree: ${result.kind === 'skipped' ? result.why : 'it is gone'}.`);
      }
    } catch (error) {
      skipped = true;
      console.error(`warning: ${log}: the kept file ${path} was not copied into the worktree: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (skipped) {
    logKeptStays(kept.dir, log);
  }
  return { copied, skipped };
}

// What a restart did with the kept files the base changed since the earlier job's base commit, by
// path: merged without a conflict, merged with Git's conflict markers left, and not carried over.
export interface KeptGroups {
  merged: string[];
  conflicted: string[];
  notCarried: string[];
}

// What carryKept did: the groups, the files copied as they were, written (copied, merged and
// conflicted, in the kept order), and whether the kept directory is to stay.
export interface Carried extends KeptGroups {
  copied: string[];
  written: string[];
  skipped: boolean;
}

// The most bytes of one version read from the repository: the most git merge-file takes.
const MAX_VERSION_BYTES = 1023 * 1024 * 1024;
// Git's own test of a binary file: a NUL byte in the first bytes.
const BINARY_PROBE_BYTES = 8000;
// git merge-file exits with the number of conflicts, at most this; anything above is an error.
const MAX_CONFLICTS_CODE = 127;
// The first Git with --attr-source, and the exit code of one that does not know an option.
const ATTR_SOURCE_GIT = '2.41';
const USAGE_CODE = 129;
// How long one Git command of carryKept may take, and how many times that all its reads of file
// versions together: those run the user's filters, which may hang on every file.
const GIT_TIMEOUT_MS = 30_000;
const READS_FACTOR = 2;
// Never aborted: with a signal, runGit's timeout stops the filters Git started too, not Git alone.
const GROUP_SIGNAL = new AbortController().signal;

// The time carryKept's Git commands have: each one, and what is left for the reads of versions.
interface Limits {
  commandMs: number;
  readsLeftMs: number;
}

// A path in a commit's tree: Git's mode and object.
interface TreeEntry {
  mode: string;
  object: string;
}

const LINK_MODE = '120000';
const isRegular = (entry: TreeEntry): boolean => entry.mode === '100644' || entry.mode === '100755';
const isBinary = (content: Buffer): boolean => content.subarray(0, BINARY_PROBE_BYTES).includes(0);

// The entry of path in commit's tree; undefined when the tree does not list it (under a folder the
// commit tracks as a link too). Throws when Git cannot read the tree in time.
async function treeEntry(repo: string, commit: string, path: string, limits: Limits): Promise<TreeEntry | undefined> {
  const listed = await runGit(repo, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path], undefined, limits.commandMs, {}, undefined, GROUP_SIGNAL);
  if (listed.code !== 0) {
    throw new Error(`Git could not look it up at the commit ${commit}`);
  }
  for (const line of listed.stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(line);
    if (match !== null && match[3] === path) {
      return { mode: match[1]!, object: match[2]! };
    }
  }
  return undefined;
}

// The content of entry (a regular file or a link) as a checkout of commit writes it: a regular
// file's with that commit's attributes applied (line endings, filters), so that it compares with a
// file of a worktree. Takes its time from limits. Throws when Git cannot read it whole in time.
async function contentAt(repo: string, commit: string, path: string, entry: TreeEntry, limits: Limits): Promise<Buffer> {
  const late = `Git did not read its version at the commit ${commit} in time`;
  if (limits.readsLeftMs <= 0) {
    throw new Error(late);
  }
  // The option, never the GIT_ATTR_SOURCE variable: a Git that knows neither refuses the option, but
  // ignores the variable and applies the worktree's attributes instead.
  const args = entry.mode === LINK_MODE ? ['cat-file', 'blob', entry.object] : [`--attr-source=${commit}`, 'cat-file', '--filters', `--path=${path}`, entry.object];
  const startedAt = performance.now();
  const shown = await runGit(repo, args, MAX_VERSION_BYTES, Math.min(limits.commandMs, limits.readsLeftMs), {}, undefined, GROUP_SIGNAL);
  limits.readsLeftMs -= performance.now() - startedAt;
  if (shown.code === USAGE_CODE) {
    throw new Error(`the base changed it too, and comparing or merging it needs Git ${ATTR_SOURCE_GIT} or later`);
  }
  if (shown.code === null && !shown.truncated) {
    throw new Error(late);
  }
  if (shown.code !== 0 || shown.truncated) {
    throw new Error(`Git could not read its version at the commit ${commit}`);
  }
  return shown.stdout;
}

// Merges the kept file into the worktree's version of path (three regular text files), with the
// version at the earlier base as the ancestor; returns whether conflict markers were left. The merge
// runs on copies in a folder of its own under tmpRoot. The result goes beside the file it replaces
// first, by copyEntry's path rules, and then takes its name (a rename never follows a link), so a
// write that fails leaves the worktree's version whole. Throws when nothing was merged.
async function mergeIntoWorktree(worktree: string, tmpRoot: string, path: string, versions: { ancestor: Buffer; current: Buffer; kept: Buffer }, mode: number, limits: Limits): Promise<boolean> {
  await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  // Absolute, as Git runs in a folder of it: the state directory may be a relative path.
  const dir = await mkdtemp(join(resolve(tmpRoot), 'merge-'));
  try {
    const folder = dirname(path);
    const beside = `${folder === '.' ? '' : `${folder}/`}.merged-${randomUUID()}`;
    const inputs = join(dir, 'inputs');
    const results = join(dir, 'results');
    const result = join(results, beside);
    await mkdir(inputs);
    await mkdir(dirname(result), { recursive: true });
    await writeFile(join(inputs, 'ancestor'), versions.ancestor);
    await writeFile(join(inputs, 'kept'), versions.kept);
    await writeFile(result, versions.current);
    const merge = await runGit(inputs, [
      '-c', 'merge.conflictStyle=merge', 'merge-file', '-q', '-L', 'base', '-L', 'earlier base', '-L', 'earlier job', result, join(inputs, 'ancestor'), join(inputs, 'kept'),
    ], undefined, limits.commandMs, {}, undefined, GROUP_SIGNAL);
    if (merge.code === null || merge.code > MAX_CONFLICTS_CODE) {
      throw new Error('git merge-file failed');
    }
    await chmod(result, mode);
    // A copy that was refused or failed leaves nothing to remove, and its folder may be a link.
    const copied = await copyEntry(results, worktree, beside);
    if (copied.kind !== 'copied') {
      throw new Error(copied.kind === 'skipped' ? copied.why : 'its merged version is gone');
    }
    try {
      await rename(join(worktree, beside), join(worktree, path));
    } catch (error) {
      if ((await realParents(worktree, beside.split('/'), false)) === undefined) {
        await rm(join(worktree, beside), { force: true });
      }
      throw error;
    }
    return merge.code > 0;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) => console.error(`warning: the merge folder ${dir} could not be removed: ${reason(error)}`));
  }
}

// What becomes of one kept file: the base did not change it (copy), it is what the worktree
// starts with (same), it was merged, or it is not carried over.
type Fate = { kind: 'copy' | 'same' | 'merged' | 'conflicted' } | { kind: 'notCarried'; why: string };

// Decides the fate of the kept file at path from its version at the earlier job's base commit
// (from), its version at the worktree's start commit (to) and the kept one, and merges it when both
// sides changed it. Throws when a version cannot be read or the merge fails.
async function fateOf(kept: Kept, worktree: string, from: string, to: string, tmpRoot: string, path: string, limits: Limits): Promise<Fate> {
  const [before, start] = await Promise.all([treeEntry(worktree, from, path, limits), treeEntry(worktree, to, path, limits)]);
  if (before?.mode === start?.mode && before?.object === start?.object) {
    return { kind: 'copy' };
  }
  if (start === undefined) {
    return { kind: 'notCarried', why: 'the base removed it' };
  }
  if (!isRegular(start) && start.mode !== LINK_MODE) {
    return { kind: 'notCarried', why: 'the base has a folder or a submodule in its place' };
  }
  const file = join(kept.dir, path);
  const info = await lstat(file);
  const isLink = info.isSymbolicLink();
  const content = isLink ? await readlink(file, { encoding: 'buffer' }) : await readFile(file);
  const current = await contentAt(worktree, to, path, start, limits);
  // Git's executable bit is the owner's.
  const executable = (info.mode & 0o100) !== 0;
  if (isLink === (start.mode === LINK_MODE) && (isLink || executable === (start.mode === '100755')) && content.equals(current)) {
    return { kind: 'same' };
  }
  if (before === undefined) {
    return { kind: 'notCarried', why: 'the base added a different file at this path' };
  }
  if (isLink || !isRegular(start) || !isRegular(before)) {
    return { kind: 'notCarried', why: 'the base changed it too, and only regular files can be merged' };
  }
  const binary: Fate = { kind: 'notCarried', why: 'the base changed it too, and a binary file cannot be merged' };
  if (isBinary(current) || isBinary(content)) {
    return binary;
  }
  const ancestor = await contentAt(worktree, from, path, before, limits);
  if (isBinary(ancestor)) {
    return binary;
  }
  // The mode of the side that changed it: the kept file's own, or, when only the base changed the
  // executable bit, the kept file's with the base's bit (executable for whoever may read it).
  const keptMode = info.mode & 0o777;
  const baseMode = start.mode === '100755' ? keptMode | ((keptMode & 0o444) >> 2) : keptMode & ~0o111;
  const mode = executable === (before.mode === '100755') ? baseMode : keptMode;
  return { kind: (await mergeIntoWorktree(worktree, tmpRoot, path, { ancestor, current, kept: content }, mode, limits)) ? 'conflicted' : 'merged' };
}

// Carries the kept files into the new worktree, which starts at the commit to; from: the earlier
// job's base commit. A file the base did not change between them is copied (copyKept); one it changed
// is merged with the base's change, left when it is the same, or not carried over: the worktree then
// keeps its own version and the path and the reason are logged (log: who carries, for the line).
// Nothing here stops the restart: a version Git cannot read, a merge that fails or a Git command
// that hangs is not carried over. tmpRoot: where the merges' temporary folders go; gitTimeoutMs: how
// long one Git command may take.
export async function carryKept(
  kept: Kept, worktree: string, { from, to, tmpRoot, gitTimeoutMs = GIT_TIMEOUT_MS }: { from: string; to: string; tmpRoot: string; gitTimeoutMs?: number }, log: string,
): Promise<Carried> {
  const groups: KeptGroups = { merged: [], conflicted: [], notCarried: [] };
  const limits: Limits = { commandMs: gitTimeoutMs, readsLeftMs: READS_FACTOR * gitTimeoutMs };
  const unchanged: string[] = [];
  for (const path of from === to ? [] : kept.paths) {
    const fate = await fateOf(kept, worktree, from, to, tmpRoot, path, limits).catch((error: unknown): Fate => ({ kind: 'notCarried', why: reason(error) }));
    if (fate.kind === 'copy') {
      unchanged.push(path);
    } else if (fate.kind === 'notCarried') {
      groups.notCarried.push(path);
      console.error(`warning: ${log}: the kept file ${path} was not carried over: ${fate.why}.`);
    } else if (fate.kind !== 'same') {
      groups[fate.kind].push(path);
    }
  }
  // Last, as it names the kept directory once for every file skipped, here or there.
  const { copied, skipped } = await copyKept({ ...kept, paths: from === to ? kept.paths : unchanged }, worktree, log, groups.notCarried.length > 0);
  const wrote = new Set([...copied, ...groups.merged, ...groups.conflicted]);
  return { ...groups, copied, written: kept.paths.filter((path) => wrote.has(path)), skipped };
}

// The log line that names a kept directory that stays because a file was skipped (log: who, for the line).
function logKeptStays(dir: string, log: string): void {
  console.error(`warning: ${log}: the files kept from the previous job stay in ${dir}.`);
}
