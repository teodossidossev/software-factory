// Clean up Claude Code sandbox mount points. Placeholder files are empty with mode 0444.
// They can be root dotfiles or direct entries in .claude/.
// The sandbox creates these files for masked paths that were absent.
import { lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const CLAUDE_DIR = '.claude';
const CC_WRITES = '.cc-writes';
const PLACEHOLDER_MODE = 0o444;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function placeholderName(path: string): boolean {
  const parts = path.split('/');
  if (parts.length === 1) {
    return parts[0]!.startsWith('.') && parts[0] !== '.' && parts[0] !== '..';
  }
  return parts.length === 2 && parts[0] === CLAUDE_DIR && parts[1] !== '' && parts[1] !== '.' && parts[1] !== '..';
}

async function placeholderFile(absolute: string): Promise<boolean> {
  try {
    const stats = await lstat(absolute);
    return stats.isFile() && stats.size === 0 && (stats.mode & 0o7777) === PLACEHOLDER_MODE;
  } catch (error) {
    if (missing(error)) {
      return false;
    }
    throw error;
  }
}

// Use a slash-separated path relative to cwd.
export async function isPlaceholder(cwd: string, path: string): Promise<boolean> {
  return placeholderName(path) && placeholderFile(join(cwd, path));
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error;
  }
}

async function remove(absolute: string, removeIt: (path: string) => Promise<void>): Promise<boolean> {
  try {
    await removeIt(absolute);
    return true;
  } catch (error) {
    if (missing(error)) {
      return false;
    }
    throw error;
  }
}

async function removeEmptyDir(absolute: string): Promise<boolean> {
  try {
    const stats = await lstat(absolute);
    if (!stats.isDirectory() || (await readdir(absolute)).length > 0) {
      return false;
    }
  } catch (error) {
    if (missing(error)) {
      return false;
    }
    throw error;
  }
  return remove(absolute, rmdir);
}

// Remove .claude/.cc-writes first so an empty .claude/ can also be removed.
export async function removeSandboxPlaceholders(cwd: string): Promise<string[]> {
  const removed: string[] = [];
  const candidates = [
    ...(await names(cwd)).filter((name) => name.startsWith('.')),
    ...(await claudeNames(cwd)).map((name) => `${CLAUDE_DIR}/${name}`),
  ];
  for (const path of candidates) {
    if ((await isPlaceholder(cwd, path)) && (await remove(join(cwd, path), unlink))) {
      removed.push(path);
    }
  }
  for (const dir of [`${CLAUDE_DIR}/${CC_WRITES}`, CLAUDE_DIR]) {
    if (await removeEmptyDir(join(cwd, dir))) {
      removed.push(dir);
    }
  }
  return removed.sort();
}

// Check .claude/ itself before listing it so cleanup skips a symlink.
async function claudeNames(cwd: string): Promise<string[]> {
  try {
    if (!(await lstat(join(cwd, CLAUDE_DIR))).isDirectory()) {
      return [];
    }
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error;
  }
  return names(join(cwd, CLAUDE_DIR));
}
