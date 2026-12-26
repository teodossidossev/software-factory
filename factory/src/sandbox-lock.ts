// Claude Code's sandbox can leave an empty, read-only config.lock in the common Git directory.
// Git needs that path free to change the checkout's config.
import { lstat, readdir, readFile, readlink, realpath, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runGit } from './git.js';

const CONFIG_LOCK = 'config.lock';

// A linked worktree shares its main checkout's Git config.
export async function checkoutGitDir(checkout: string): Promise<string> {
  const result = await runGit(checkout, ['rev-parse', '--git-common-dir']);
  const dir = result.stdout.toString('utf8').trim();
  if (result.code !== 0 || dir === '') {
    throw new Error(`git rev-parse --git-common-dir failed in ${checkout}: ${result.stderr.trim().slice(0, 300)}`);
  }
  return resolve(checkout, dir);
}

export interface LockScan {
  platform?: NodeJS.Platform;
  // Tests can supply their own /proc tree to isolate the scan.
  proc?: string;
  // Defaults to the factory's uid when available.
  uid?: number;
}

function gone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ESRCH';
}

// Ignore processes and descriptors that disappear. Keep the lock if /proc is unreadable or a
// descriptor link stays unreadable. If the fd directory stays unreadable, keep the lock for
// unknown owners or possible Git processes owned by the factory user or lock owner.
async function mayBeOpen(path: string, owners: ReadonlySet<number>, proc: string): Promise<boolean> {
  let pids: string[];
  try {
    pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name));
  } catch { // /proc is unreadable. Keep the lock.
    return true;
  }
  for (const pid of pids) {
    // Retry because a process can be briefly unreadable during exec or exit.
    const dir = join(proc, pid);
    let answer = await processHolds(path, owners, dir);
    for (let attempt = 0; answer !== 'yes' && answer !== 'no' && attempt < UNREADABLE_RETRIES; attempt += 1) {
      await sleep(UNREADABLE_PAUSE_MS);
      answer = await processHolds(path, owners, dir);
    }
    if (answer === 'yes' || answer === 'unreadable' || (answer === 'fd-unreadable' && (await mayBeGit(dir)))) {
      return true;
    }
  }
  return false;
}

const UNREADABLE_RETRIES = 5;
const UNREADABLE_PAUSE_MS = 50;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A process with hidden descriptors can still expose its name in comm.
// Counting all such processes would prevent cleanup on desktops that run them routinely.
async function mayBeGit(dir: string): Promise<boolean> {
  let comm: string;
  try {
    comm = (await readFile(join(dir, 'comm'), 'utf8')).replace(/\n$/, '');
  } catch { // comm is unreadable. Assume the process may be Git.
    return true;
  }
  return comm === 'git' || comm.startsWith('git-');
}

// Only a failed fd directory listing allows us to decide by owner and comm.
async function processHolds(path: string, owners: ReadonlySet<number>, dir: string): Promise<'yes' | 'no' | 'fd-unreadable' | 'unreadable'> {
  let fds: string[];
  try {
    fds = await readdir(join(dir, 'fd'));
  } catch (error) {
    if (gone(error)) {
      return 'no';
    }
    const owner = await stat(dir).then((info): number | 'gone' | 'unknown' => info.uid, (statError: unknown) => (gone(statError) ? 'gone' : 'unknown'));
    if (owner === 'gone') {
      return 'no';
    }
    if (owner === 'unknown') {
      return 'unreadable';
    }
    return owners.has(owner) ? 'fd-unreadable' : 'no';
  }
  for (const fd of fds) {
    let target: string;
    try {
      target = await readlink(join(dir, 'fd', fd));
    } catch (error) {
      if (gone(error)) {
        continue;
      }
      return 'unreadable';
    }
    if (target === path) {
      return 'yes';
    }
  }
  return 'no';
}

// Require Linux's open-file check before treating an empty, read-only lock as stale.
export async function staleSandboxLock(gitDir: string, scan: LockScan = {}): Promise<boolean> {
  if ((scan.platform ?? process.platform) !== 'linux') {
    return false;
  }
  const path = join(gitDir, CONFIG_LOCK);
  let info;
  try {
    info = await lstat(path);
  } catch { // The lock cannot be inspected. Leave it alone.
    return false;
  }
  if (!info.isFile() || info.size !== 0 || (info.mode & 0o222) !== 0) {
    return false;
  }
  const real = await realpath(path).catch(() => undefined);
  const owners = new Set([scan.uid ?? process.getuid?.() ?? info.uid, info.uid]);
  return real !== undefined && !(await mayBeOpen(real, owners, scan.proc ?? '/proc'));
}

// Before calling, check that no running job of the workspace may be using the lock.
export async function removeStaleSandboxLock(gitDir: string, scan: LockScan = {}): Promise<string | undefined> {
  if (!(await staleSandboxLock(gitDir, scan))) {
    return undefined;
  }
  const path = join(gitDir, CONFIG_LOCK);
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return path;
}
