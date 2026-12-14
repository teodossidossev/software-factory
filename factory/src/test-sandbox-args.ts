// The bubblewrap (bwrap) arguments of a sandboxed command run: the test command's
// (src/test-command.ts), the e2e runner's through it, and the managed preview's
// (src/preview-launch.ts). This module builds arguments only: it starts nothing.
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

// A hidden path as the sandbox mounts it: an empty read-only directory, or /dev/null for a file.
export interface HiddenMount {
  path: string;
  directory: boolean;
}

// The sandbox's shell: tells the runner on fd 3 that the sandbox started, closes fd 3, then runs
// the command ($1) in a shell of its own.
export const START_SCRIPT = 'printf started >&3; exec 3>&-; exec /bin/sh -c "$1"';

// The runtime directories hidden in every run, whatever the path denials say: their Unix sockets
// (the user's D-Bus and systemd manager, the SSH and keyring agents, Docker) would reach past the
// sandbox, since a read-only mount does not refuse a connect() and the network namespace covers
// only abstract sockets. /var/run is a link to /run.
export const RUNTIME_DIRS: readonly string[] = ['/run'];

// Whether path is inside dir or dir itself (both absolute, resolved).
export function within(path: string, dir: string): boolean {
  const inside = relative(dir, path);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

// The hidden paths as the sandbox mounts them: each by its real path, once, none that is the
// worktree, without the paths inside a hidden directory (the empty directory over it already hides
// them) but those in the worktree when that directory holds it (the worktree is bound back over it,
// so its .env files are hidden again); directories marked. A path that is gone is left out.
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

// What bwrapArgs builds a run from: the command, its working directory (the worktree, or the
// preview's checkout), the hidden paths (hiddenMounts), rebinds: paths inside the working directory
// bound read-only again before the hidden paths (the preview's protected folders: a hidden path
// inside one stays hidden), mounts added after the hidden paths, the wrapper argv before the start
// script, and readOnly: the working directory bound read-only (the preview's checkout) instead of
// writable.
export interface SandboxArgsOptions {
  command: string;
  cwd: string;
  hidden: readonly HiddenMount[];
  rebinds?: readonly string[] | undefined;
  mounts?: readonly string[] | undefined;
  wrapper?: readonly string[] | undefined;
  readOnly?: boolean | undefined;
}

// The bwrap arguments of a run: the root read-only, a fresh /dev and /proc, a fresh tmpfs at /tmp
// (the run's private /tmp, in the sandbox's memory: it ends with the sandbox, however the runner
// ends); an empty tmpfs on each hidden folder that holds the worktree (the state directory, the
// worktree root), shallowest first; the worktree writable (read-only with readOnly) but its .git (a
// file in a worktree, a folder in a checkout; none in a plain folder); those folders made read-only
// (--remount-ro leaves the worktree's mounts inside them as they are); the rebinds, shallowest
// first, each read-only over itself; then the runtime directories
// and the other hidden paths over them all, shallowest first (a denied path inside the worktree stays
// hidden); then the given mounts, then the wrapper, if any, with the start script and the command.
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
