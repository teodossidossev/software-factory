// Build bubblewrap arguments for workspace commands and previews.
// Mount order matters because rebinding a parent can expose a hidden child.
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export interface HiddenMount {
  path: string;
  directory: boolean;
}

// Signal readiness after the mounts and close fd 3 before giving control to the command.
export const START_SCRIPT = 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"';

// A read-only mount and a network namespace do not block access to pathname Unix sockets.
// Hide /run so commands cannot reach host services such as D-Bus or Docker. /var/run aliases it.
export const RUNTIME_DIRS: readonly string[] = ['/run'];

// Takes absolute, resolved paths and includes the directory itself.
export function within(path: string, dir: string): boolean {
  const inside = relative(dir, path);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

// A hidden ancestor usually covers its children. Keep denied children inside the worktree
// when it will be rebound over that ancestor, or the bind would expose them.
// Pass the worktree's resolved path as cwd. Skip it and any path that cannot be resolved.
export async function hiddenMounts(paths: readonly string[], cwd: string): Promise<HiddenMount[]> {
  const found: HiddenMount[] = [];
  for (const path of paths) {
    const real = await realpath(path).catch(() => undefined);
    const info = real === undefined ? undefined : await stat(real).catch(() => undefined);
    if (real !== undefined && info !== undefined && !found.some((entry) => entry.path === real) && real !== cwd) {
      found.push({ path: real, directory: info.isDirectory() });
    }
  }
  found.sort((a, b) => a.path.length - b.path.length);
  const kept: HiddenMount[] = [];
  for (const entry of found) {
    if (!kept.some((outer) => outer.directory && within(entry.path, outer.path) && !(within(cwd, outer.path) && within(entry.path, cwd)))) {
      kept.push(entry);
    }
  }
  return kept;
}

export interface SandboxArgsOptions {
  command: string;
  cwd: string;
  hidden: readonly HiddenMount[];
  rebinds?: readonly string[] | undefined;
  // Extra mounts run after denials, so they must preserve any hidden children.
  mounts?: readonly string[] | undefined;
  // The wrapper must run the shell command appended to its arguments.
  wrapper?: readonly string[] | undefined;
  readOnly?: boolean | undefined;
}

// Mount a private tmpfs at /tmp so even a killed runner leaves no scratch there.
// Hide ancestors before binding the worktree. Remounting them read-only leaves nested binds intact.
// Hide denied children after the worktree and read-only rebinds so those binds cannot expose them.
export function bwrapArgs(options: SandboxArgsOptions): string[] {
  const args = ['--die-with-parent', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc'];
  const byDepth = (a: HiddenMount, b: HiddenMount): number => a.path.split(sep).length - b.path.split(sep).length;
  const holders = options.hidden.filter((entry) => entry.directory && entry.path !== options.cwd && within(options.cwd, entry.path)).sort(byDepth);
  args.push('--tmpfs', '/tmp', ...holders.flatMap((entry) => ['--tmpfs', entry.path]));
  args.push(options.readOnly === true ? '--ro-bind' : '--bind', options.cwd, options.cwd, '--ro-bind-try', join(options.cwd, '.git'), join(options.cwd, '.git'));
  args.push(...holders.flatMap((entry) => ['--remount-ro', entry.path]));
  const rebinds = [...(options.rebinds ?? [])].sort((a, b) => a.split(sep).length - b.split(sep).length);
  args.push(...rebinds.flatMap((path) => ['--ro-bind', path, path]));
  for (const entry of options.hidden.filter((each) => !holders.includes(each)).sort(byDepth)) {
    args.push(...(entry.directory ? ['--tmpfs', entry.path, '--remount-ro', entry.path] : ['--ro-bind', '/dev/null', entry.path]));
  }
  args.push(...(options.mounts ?? []), '--chdir', options.cwd);
  return [...args, '--', ...(options.wrapper ?? []), '/bin/sh', '-c', START_SCRIPT, 'sh', options.command];
}
