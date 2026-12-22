// The files sf restart --keep-files keeps: saved from the old worktree into a directory of their
// own under the state directory, then copied into the new worktree, or merged there when the base
// changed them since the earlier job's base commit. Every write goes only along real
// folders: a path with a parent that is a link or not a folder, on either side, is skipped (a
// worktree may track a link to a folder outside it), and the destination leaf is never followed.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, type FileHandle, lstat, mkdir, mkdtemp, open, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { runGit } from '../git.js';
import { changedPaths } from '../patch.js';

// The files sf restart --keep-files keeps: their paths relative to the worktree, saved
// under dir until the new worktree exists; skipped: whether saving them skipped one (then dir
// stays after the copy too, named in the log).
export interface Kept {
  dir: string;
  paths: string[];
  skipped: boolean;
}

const COPY_CHUNK_BYTES = 64 * 1024;

// What copyEntry did: copied; gone (nothing to copy: a deleted file); skipped, with the reason.
type Copied = { kind: 'copied' } | { kind: 'gone' } | { kind: 'skipped'; why: string };

// The parent folders of path under root, each a real folder: a missing one is made (create) or is
// the path's absence (gone); a link or anything but a folder skips the path.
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
      return { kind: 'skipped', why: `${segments.slice(0, depth).join('/')} is a link or not a folder` };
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
// created exclusively (never followed). A path that is missing (a deleted file) is gone; anything
// but a regular file or a link, one that cannot be looked up, a path that leaves its root, or a
// file whose bytes cannot all be copied (removed again), is skipped.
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
    return { kind: 'skipped', why: `it could not be looked up: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!info.isFile() && !info.isSymbolicLink()) {
    return { kind: 'skipped', why: 'not a regular file or a link' };
  }
  await rm(to, { force: true });
  if (info.isSymbolicLink()) {
    await symlink(await readlink(from), to);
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
      return { kind: 'skipped', why: `it could not be copied: ${error instanceof Error ? error.message : String(error)}` };
    }
  } finally {
    await input.close();
  }
  return { kind: 'copied' };
}

// Saves the worktree's changed and new files against baseCommit (the Patch's paths: ignored and
// credential-like files left out) under dir: the Kept. A skipped one, or one that could not be
// looked up, is logged (log: who skipped it, for the line), not kept, and marks the Kept skipped.
export async function saveKept(worktree: string, baseCommit: string, dir: string, log: string): Promise<Kept> {
  const { tracked, untracked } = await changedPaths(worktree, baseCommit);
  const paths: string[] = [];
  let skipped = false;
  for (const path of [...tracked, ...untracked]) {
    // A folder on the way that cannot be looked up or made throws: skipped like the rest.
    const copied = await copyEntry(worktree, dir, path).catch((error: unknown): Copied => ({ kind: 'skipped', why: error instanceof Error ? error.message : String(error) }));
    if (copied.kind === 'copied') {
      paths.push(path);
    } else if (copied.kind === 'skipped') {
      skipped = true;
      console.error(`warning: ${log}: the kept file ${path} was not saved: ${copied.why}.`);
    }
  }
  return { dir, paths, skipped };
}

// Copies the kept files into the new worktree; returns the paths copied and whether any was
// skipped, here or when they were saved (kept.skipped). One that is skipped or cannot be copied is
// logged (log: who copies, for the line); when any was, the kept directory is to stay, and the
// last line names it.
export async function copyKept(kept: Kept, worktree: string, log: string): Promise<{ copied: string[]; skipped: boolean }> {
  const copied: string[] = [];
  let skipped = kept.skipped;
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
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
  const { copied, skipped } = await copyKept({ ...kept, paths: from === to ? kept.paths : unchanged, skipped: kept.skipped || groups.notCarried.length > 0 }, worktree, log);
  const wrote = new Set([...copied, ...groups.merged, ...groups.conflicted]);
  return { ...groups, copied, written: kept.paths.filter((path) => wrote.has(path)), skipped };
}

// The log line that names a kept directory that stays because a file was skipped (log: who, for the line).
export function logKeptStays(dir: string, log: string): void {
  console.error(`warning: ${log}: the files kept from the previous job stay in ${dir}.`);
}
