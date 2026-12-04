// The files sf restart --keep-files keeps: saved from the old worktree into a directory of their
// own under the state directory, then copied into the new worktree. Both copies go only along real
// folders: a path with a parent that is a link or not a folder, on either side, is skipped (a
// worktree may track a link to a folder outside it), and the destination leaf is never followed.
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, readlink, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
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

// The log line that names a kept directory that stays because a file was skipped (log: who, for the line).
export function logKeptStays(dir: string, log: string): void {
  console.error(`warning: ${log}: the files kept from the previous job stay in ${dir}.`);
}
