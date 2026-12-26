// Workflow agent path policy for a read-only wrapper (ADR 0006, Guards and protected paths).
// Verify the workflow snapshot on the host. Hide it with the rest of the state and settings.
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FactoryError } from './errors.js';
import { type AgentRole, type SandboxRefusalReason, WRITE_ROLES } from './execution/workflow-agent-launch.js';
import { claudeUserSettings, fixUp, hiding, mountPoint } from './sandbox-denials.js';
import { SANDBOX_UNAVAILABLE } from './session-wrapper.js';
import { taskSha256, taskWriteFiles } from './task-file.js';
import { WATCHED_PATHS, within } from './test-command.js';
import { readWorkflowSnapshot } from './workflow-snapshot.js';
import type { PinnedPolicy } from './execution/workflow-skill-launch.js';

export const INSTALLED_WORKFLOWS = fileURLToPath(new URL('../../workflows/', import.meta.url));
export const WORKTREE_WORKFLOWS = join('factory', 'workflows');

export class GuardRefusal extends FactoryError {
  constructor(readonly reason: SandboxRefusalReason, message: string) {
    super(SANDBOX_UNAVAILABLE, message);
  }
}

// The job freezes the approved Task's digest and the Create and Modify paths in ## Files.
export interface WorkflowWriteGrant {
  task_sha256: string;
  paths: string[];
}

// Only the exact approved Task text gets a grant. Lookup errors propagate.
export async function claimWriteGrant(content: string, approvedAt: (sha256: string) => Promise<string | undefined>): Promise<WorkflowWriteGrant | undefined> {
  const sha256 = taskSha256(content);
  return (await approvedAt(sha256)) !== undefined ? { task_sha256: sha256, paths: taskWriteFiles(content) } : undefined;
}

export interface ProtectedPathInput {
  workspace: string;
  worktree: string;
  jobDir: string;
  stateDir: string;
  configDir: string;
  home: string;
  env: NodeJS.ProcessEnv;
  role: AgentRole;
  restore: ReadonlyArray<{ source: string; target: string }>;
  skillSources: readonly string[];
  grant?: WorkflowWriteGrant | undefined;
  denyWrite?: readonly string[] | undefined;
  scratch: string;
  // Pinned launches hide host skill roots and bundles. Only the launch's own skill copies return.
  skillPolicy?: PinnedPolicy | undefined;
}

export interface ProtectedPathPolicy {
  worktree: string;
  writable: boolean;
  hidden: string[];
  protectedInWorktree: string[];
  readOnlyAgain: string[];
  restore: Array<{ source: string; target: string }>;
  grants: string[];
  scratch: string;
  // Empty read-only skill discovery folders mounted after writable binds.
  masks?: string[];
}

const unsafe = (message: string): GuardRefusal => new GuardRefusal('mount_unsafe', message);

function withAliases(path: string): string[] {
  const resolved = resolve(path);
  return [...new Set([resolved, mountPoint(resolved)])];
}

// Treat a missing path or non-directory parent as absent. Other errors refuse the launch.
async function lstatOrMissing(path: string): Promise<import('node:fs').Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return undefined;
    }
    throw unsafe(`A protected path could not be read (${error.code ?? 'error'}).`);
  });
}

// A missing component ends the check. Only components below root are checked for links.
async function linkFree(path: string, root: string): Promise<boolean> {
  let at: string = root;
  for (const part of relative(root, path).split(sep).filter((each) => each !== '')) {
    at = join(at, part);
    const stat = await lstatOrMissing(at);
    if (stat === undefined) {
      return true;
    }
    if (stat.isSymbolicLink()) {
      return false;
    }
  }
  return true;
}

// Include real paths so hiding a symlink spelling cannot leave its target visible.
export function hiddenRoots(input: Pick<ProtectedPathInput, 'configDir' | 'stateDir' | 'home' | 'env'>): string[] {
  const homes = [join(input.home, '.claude'), join(input.home, '.codex'), join(input.home, '.claude.json'), claudeUserSettings(input.env, input.home)[1], input.env.CLAUDE_CONFIG_DIR, input.env.CODEX_HOME]
    .filter((path): path is string => typeof path === 'string' && path !== '' && isAbsolute(path));
  return [...new Set([input.configDir, input.stateDir, ...homes].flatMap(withAliases))];
}

// Refuse unsafe sources or overlaps with GuardRefusal. Absent optional paths need no mount.
export async function protectedPaths(input: ProtectedPathInput): Promise<ProtectedPathPolicy> {
  const worktree = resolve(input.worktree);
  const scratch = resolve(input.scratch);
  if ((await readWorkflowSnapshot(input.jobDir).catch(() => undefined)) === undefined) {
    throw unsafe('The job has no verified workflow snapshot.');
  }
  const installed = await lstatOrMissing(INSTALLED_WORKFLOWS.replace(/\/+$/, ''));
  if (installed === undefined || !installed.isDirectory()) {
    throw unsafe('The installed workflow templates are missing or replaced.');
  }
  const hidden = [...new Set([...hiddenRoots(input), ...(input.skillPolicy?.hide ?? []).flatMap(withAliases)])];
  for (const root of [input.home, ...hidden]) {
    const point = resolve(root);
    if (within(point, worktree) || within(point, scratch)) {
      throw unsafe('The worktree or the scratch folder holds a hidden folder.');
    }
  }
  if (within(scratch, worktree) || within(worktree, scratch)) {
    throw unsafe('The worktree and the scratch folder overlap.');
  }
  // Protect a selected skill's real location in the worktree even if an outside alias names it.
  const realWorktree = await realpath(worktree).catch(() => worktree);
  const reals = await Promise.all(input.skillSources.map((path) => realpath(path).catch(() => undefined)));
  const resolvedSkills = reals.flatMap((real) => (real !== undefined && within(real, realWorktree) ? [join(worktree, relative(realWorktree, real))] : []));
  const inWorktree = [join(worktree, WORKTREE_WORKFLOWS), ...input.skillSources.map((path) => resolve(path)).filter((path) => within(path, worktree)), ...resolvedSkills];
  const protectedInWorktree: string[] = [];
  for (const path of [...new Set(inWorktree)]) {
    const stat = await lstatOrMissing(path);
    if (stat === undefined) {
      continue;
    }
    if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()) || !(await linkFree(path, worktree))) {
      throw unsafe('A protected file of the worktree is replaced by a link or another kind of file.');
    }
    protectedInWorktree.push(path);
  }
  const overlay = join(input.configDir, 'workflows', `${input.workspace}.yaml`);
  const overlayStat = await lstatOrMissing(overlay);
  if (overlayStat !== undefined && (overlayStat.isSymbolicLink() || !overlayStat.isFile())) {
    throw unsafe('The workspace\'s workflow overlay is replaced by a link or another kind of file.');
  }
  // Resolve restored sources before mounting so changing an alias cannot swap the input.
  const restore: Array<{ source: string; target: string }> = [];
  for (const entry of [...input.restore, ...(input.skillPolicy?.mounts ?? [])]) {
    const real = await realpath(entry.source).catch(() => undefined);
    const stat = real === undefined ? undefined : await lstatOrMissing(real);
    if (real === undefined || stat === undefined || !(stat.isDirectory() || stat.isFile())) {
      throw unsafe('A required input of the step is missing.');
    }
    restore.push({ source: real, target: resolve(entry.target) });
  }
  const writable = WRITE_ROLES.includes(input.role);
  const grants = writable ? await grantedFiles(input, worktree, protectedInWorktree) : [];
  const again = [...WATCHED_PATHS.map((name) => join(worktree, name)), ...(input.denyWrite ?? []).filter((path) => within(resolve(path), worktree)), ...(input.skillPolicy?.readOnly ?? [])];
  const readOnlyAgain = writable ? [...new Set(again.filter((path) => exists(path)).map(mountPoint))].filter((path) => within(path, mountPoint(worktree))) : [];
  return { worktree, writable, hidden, protectedInWorktree, readOnlyAgain, restore, grants, scratch, ...(input.skillPolicy !== undefined ? { masks: [...input.skillPolicy.masks] } : {}) };
}

// Grants cover only existing single-link files reached without symlinks inside protected folders.
async function grantedFiles(input: ProtectedPathInput, worktree: string, protectedInWorktree: readonly string[]): Promise<string[]> {
  const grant = input.grant;
  if (grant === undefined) {
    return [];
  }
  const granted: string[] = [];
  for (const path of grant.paths) {
    const absolute = resolve(worktree, path);
    if (!within(absolute, worktree) || !protectedInWorktree.some((dir) => dir !== absolute && within(absolute, dir))) {
      continue;
    }
    const stat = await lstatOrMissing(absolute);
    if (stat !== undefined && stat.isFile() && stat.nlink === 1 && (await linkFree(absolute, worktree))) {
      granted.push(absolute);
    }
  }
  return granted;
}

// Later mounts win. Hide denied paths again so the worktree bind cannot expose them.
// Mask skill discovery paths after writable binds and restore read-only inputs last so
// the scratch bind cannot cover them.
export function protectedMounts(policy: ProtectedPathPolicy): string[] {
  const hidden = [...new Set(policy.hidden.map(mountPoint))].filter((path) => path !== '/' && exists(path));
  const args = hidden.flatMap((path) => hiding(path));
  const worktree = mountPoint(policy.worktree);
  const binds = new Map([[worktree, [policy.writable ? '--bind' : '--ro-bind', worktree, worktree]]]);
  args.push(...binds.get(worktree)!, ...fixUp(hidden, binds));
  const shallowFirst = [...policy.protectedInWorktree].sort((a, b) => a.split(sep).length - b.split(sep).length);
  args.push(...[...shallowFirst, ...policy.readOnlyAgain].flatMap((path) => ['--ro-bind', path, path]));
  args.push(...grantMounts(policy));
  args.push('--bind', policy.scratch, policy.scratch);
  args.push(...(policy.masks ?? []).flatMap((path) => hiding(path).flatMap((arg) => (arg === '--tmpfs' ? [arg, path, '--remount-ro'] : [arg]))));
  args.push(...policy.restore.flatMap((entry) => ['--ro-bind', entry.source, entry.target]));
  return args;
}

// Open a granted file's parent so editors can replace it by rename. Bind existing siblings
// read-only, and open nested parents after outer ones. A later launch protects new siblings too.
// Recheck grants before mounting. Write denials take precedence.
// If a sibling is a symlink, keep the parent read-only because bwrap follows the link.
// Bind the granted files writable in place, which prevents replacement by rename.
// Otherwise refuse names that cannot round-trip through UTF-8 because bwrap needs exact paths.
function grantMounts(policy: ProtectedPathPolicy): string[] {
  const read = <T>(from: () => T): T => {
    try {
      return from();
    } catch (error) {
      throw unsafe(`A granted file or its folder could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).`);
    }
  };
  const worktree = mountPoint(policy.worktree);
  const granted = new Set(policy.grants.map((path) => join(worktree, relative(policy.worktree, path)))
    .filter((path) => !policy.readOnlyAgain.some((denied) => within(path, denied)) && read(() => stillGranted(path))));
  const folders = [...new Set([...granted].map((path) => dirname(path)))].sort((a, b) => a.split(sep).length - b.split(sep).length);
  return folders.flatMap((folder) => {
    const entries = read(() => readdirSync(folder, { withFileTypes: true, encoding: 'buffer' }));
    if (entries.some((entry) => entry.isSymbolicLink())) {
      return [...granted].filter((path) => dirname(path) === folder).flatMap((path) => ['--bind', path, path]);
    }
    const siblings = entries.map((entry) => {
      const name = entry.name.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(entry.name)) {
        throw unsafe('The folder of a granted file holds a name that is not valid UTF-8.');
      }
      return join(folder, name);
    }).filter((path) => !granted.has(path));
    return ['--bind', folder, folder, ...siblings.flatMap((path) => ['--ro-bind', path, path])];
  });
}

function stillGranted(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.nlink === 1 && realpathSync(path) === path;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch { // If lstat fails, there is no confirmed path to mount.
    return false;
  }
}

// Return false if lstat fails. Reject provider files that are nonregular, reached through a
// symlink, or have multiple hard links.
export function bindableFile(path: string): boolean {
  let stat: import('node:fs').Stats;
  try {
    stat = lstatSync(path);
  } catch { // If lstat fails, skip the provider file.
    return false;
  }
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== resolve(path) || !statSync(dirname(path)).isDirectory()) {
    throw new GuardRefusal('mount_unsafe', 'A provider file is not a regular file of a single link reached without a symbolic link.');
  }
  return true;
}
