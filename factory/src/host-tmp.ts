// Claude Code mounts the host root read-only, exposing shared temp files and sockets.
// Deny the temporary roots and allow only paths the session keeps. A more specific
// denyRead can override allowRead. The file-tool guard checks real paths too.
// Set CLAUDE_CODE_TMPDIR so Claude Code uses the session's private folder.
import { rmSync } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { within } from './test-command.js';

export interface ClaudeTmp {
  denyRead: string[];
  allowRead: string[];
  allowWrite: string[];
}

export const TMP_REFUSAL = "the host's temporary folder is outside this job";

// Keep the prefix short so socket paths inside the session folder fit the Unix path limit.
export const SESSION_TMP_PREFIX = 'sf-claude-';
const SESSION_TMP_NAME = /^sf-claude-(\d+)-/;

const realOrUndefined = (path: string): Promise<string | undefined> => realpath(path).catch(() => undefined);

// Include the real paths so rules cover alternate spellings of the roots.
export async function tmpRoots(tmp = tmpdir(), systemRoot = '/'): Promise<string[]> {
  const system = join(systemRoot, 'tmp');
  const roots = new Set<string>();
  for (const root of [system, ...(within(resolve(tmp), system) ? [] : [resolve(tmp)])]) {
    const real = await realOrUndefined(root);
    if (real !== undefined) {
      roots.add(root).add(real);
    }
  }
  return [...roots];
}

export const inTmpRoot = (path: string, roots: readonly string[]): boolean => roots.some((root) => within(path, root));

export interface TmpKept {
  path: string | undefined;
  write: boolean;
}

// Check both path spellings. Skip a read-only parent of a writable path because
// Claude Code mounts allowRead after allowWrite and would cover the writable mount.
export async function claudeTmpRule(roots: readonly string[], keep: readonly TmpKept[]): Promise<ClaudeTmp> {
  const spelled: { spellings: string[]; write: boolean }[] = [];
  for (const { path, write } of keep) {
    const real = path === undefined ? undefined : await realOrUndefined(path);
    if (path !== undefined && real !== undefined) {
      spelled.push({ spellings: [...new Set([resolve(path), real])], write });
    }
  }
  const written = spelled.filter(({ write }) => write).flatMap(({ spellings }) => spellings);
  const allowRead = new Set<string>();
  const allowWrite = new Set<string>();
  for (const { spellings, write } of spelled) {
    if (!write && spellings.some((spelling) => written.some((path) => within(path, spelling)))) {
      continue;
    }
    for (const spelling of spellings.filter((each) => inTmpRoot(each, roots))) {
      allowRead.add(spelling);
      if (write) {
        allowWrite.add(spelling);
      }
    }
  }
  return { denyRead: [...roots], allowRead: [...allowRead], allowWrite: [...allowWrite] };
}

export interface TmpScope {
  worktree?: string | undefined;
  sessionTmp?: string | undefined;
  checkFolder?: string | undefined;
  checkout: string;
  tmp: string;
  systemRoot: string;
}

// Resolve the common Git directory without running Git. Unreadable metadata yields undefined.
async function gitDirOf(checkout: string): Promise<string | undefined> {
  const dotGit = join(checkout, '.git');
  const info = await stat(dotGit).catch(() => undefined);
  if (info?.isDirectory() === true) {
    return dotGit;
  }
  if (info?.isFile() !== true) {
    return undefined;
  }
  const line = (await readFile(dotGit, 'utf8').catch(() => '')).split(/\r?\n/).find((text) => text.startsWith('gitdir:'));
  const target = line?.slice('gitdir:'.length).trim();
  if (target === undefined || target === '') {
    return undefined;
  }
  const gitDir = resolve(checkout, target);
  const common = await readFile(join(gitDir, 'commondir'), 'utf8').then(
    (text) => text.trim(),
    (error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined),
  );
  if (common === undefined) {
    return undefined;
  }
  return common === '' ? gitDir : resolve(gitDir, common);
}

// A worktree needs write access to the common Git directory for config.lock, objects and refs.
// Keep the state directory out of the allowlists to avoid exposing files for other jobs.
export async function claudeTmpOf(scope: TmpScope): Promise<ClaudeTmp> {
  return claudeTmpRule(await tmpRoots(scope.tmp, scope.systemRoot), [
    { path: scope.worktree, write: true }, { path: scope.sessionTmp, write: true }, { path: scope.checkFolder, write: true },
    { path: scope.worktree === undefined ? undefined : await gitDirOf(scope.checkout), write: true },
    { path: scope.checkout, write: false },
  ]);
}

// The exit hook handles unclosed sessions. The sweep handles processes killed before cleanup.
const liveFolders = new Set<string>();
let exitHooked = false;

// EPERM also means the PID is in use.
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Sweep only real directories owned by this user whose creator PID has exited. Never throws.
export async function sweepSessionTmps(tmp = tmpdir()): Promise<void> {
  for (const name of await readdir(tmp).catch(() => [] as string[])) {
    const pid = SESSION_TMP_NAME.exec(name)?.[1];
    if (pid === undefined || running(Number(pid))) {
      continue;
    }
    const info = await lstat(join(tmp, name)).catch(() => undefined);
    if (info?.isDirectory() === true && info.uid === process.getuid?.()) {
      await rm(join(tmp, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// Sweep ended sessions before allocating a private folder. Return its real path.
export async function makeSessionTmp(tmp = tmpdir()): Promise<string> {
  await sweepSessionTmps(tmp);
  const dir = await realpath(await mkdtemp(join(tmp, `${SESSION_TMP_PREFIX}${process.pid}-`)));
  liveFolders.add(dir);
  if (!exitHooked) {
    exitHooked = true;
    process.once('exit', () => {
      for (const folder of liveFolders) {
        rmSync(folder, { recursive: true, force: true });
      }
    });
  }
  return dir;
}

// Only ENOENT means the folder is missing. Other lookup failures propagate.
export async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    throw error;
  }
}

// Forget a missing folder without removing a path another process may have reused.
export function forgetSessionTmp(dir: string): void {
  liveFolders.delete(dir);
}

// Log removal errors and resolve so callers can finish cleanup.
export async function removeSessionTmp(dir: string | undefined): Promise<void> {
  if (dir === undefined) {
    return;
  }
  liveFolders.delete(dir);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => console.error(`The session's temporary folder ${dir} could not be removed: ${error instanceof Error ? error.message : String(error)}`));
}

// Deny candidate socket locations because the sandbox cannot allow sockets by path.
// The caller checks which paths exist.
export async function socketLocations(env: NodeJS.ProcessEnv, root: string): Promise<string[]> {
  const uid = process.getuid?.() ?? 'user';
  const at = (...parts: string[]): string => join(root, ...parts);
  const paths = [
    at('run', 'user', String(uid)), at('run', 'dbus'), at('var', 'run', 'dbus'), at('run', 'docker.sock'), at('var', 'run', 'docker.sock'),
    at('run', 'containerd'), at('run', 'podman'), at('run', 'tailscale'), at('var', 'run', 'tailscale'), at('run', 'screen'),
    at('tmp', '.X11-unix'), at('tmp', `tmux-${uid}`),
    ...(await readdir(at('tmp')).catch(() => [] as string[])).filter((name) => name.startsWith('ssh-')).map((name) => at('tmp', name)),
  ];
  if (env.XDG_RUNTIME_DIR !== undefined && isAbsolute(env.XDG_RUNTIME_DIR)) {
    paths.push(env.XDG_RUNTIME_DIR);
  }
  return paths;
}
