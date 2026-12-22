// What a workflow agent step may see and write (ADR 0006, "Guards and protected paths"): the
// protected path policy of one guarded launch, and the bubblewrap mounts that carry it out on top of
// a wrapper that already made the system read-only.
//
// Protected sources stay read-only to every agent: the installed workflow templates (../../workflows/
// beside the compiled src/workflow.ts), the worktree's factory/workflows/, the workspace's overlay
// (<config dir>/workflows/<workspace>.yaml), the job's workflow.snapshot.json (read back verified
// through readWorkflowSnapshot: a job without one does not dispatch), the selected skills (the
// Implementer's, the job's roles', the reviewers', SF_REVIEW_SKILL and the last review's copy,
// JobStore.lastReviewSkillDir). Hidden: the settings folder (auth.env with it), the state folder, the
// provider homes (~/.claude, ~/.codex, CLAUDE_CONFIG_DIR, CODEX_HOME) and the real paths their links
// lead to (their aliases). The inputs a step needs from a hidden folder (its skills) are restored
// read-only after the hiding, each pinned by the real path it had when the policy was built. A
// pin-bearing launch (src/execution/workflow-skill-launch.ts) hides the host's skill roots
// (~/.agents/skills, skillsSource().dir), the bundles and its copies' folder with their aliases too,
// masks the skill discovery folders of the worktree and the scratch read-only after the writable
// binds, and restores only its own copies, read-only at their mount; it restores no recorded skill.
//
// The worktree: writable for the roles that change it (WRITE_ROLES: the Implementer, the MR text,
// the rebase), read-only for the review, the gate, Simplify and the last review. Inside a writable
// worktree every protected folder is bound read-only again; a write grant (the job's frozen
// workflow_write_grant, of the approved Task's ## Files, taskWriteFiles) makes one existing regular
// file of a single link inside such a folder writable: the folder that directly holds it opens, so a
// temporary file beside it can be renamed over it (as Edit and Write save), and every other entry the
// folder has at the launch is bound read-only over itself (grantMounts). A new file there is the
// change's own, left to the review; the next launch binds it read-only too. The approval is checked
// when the claim freezes the grant (src/execution/start.ts).
//
// protectedPaths refuses (GuardRefusal, sandbox_unavailable with the reason mount_unsafe) a missing
// required source, a source replaced by a symbolic link or by another kind of file, and an unsafe
// overlap: a worktree or scratch folder that holds a hidden root (the home, the state, the settings,
// a provider home), or a scratch folder and a worktree that hold each other.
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

// The installed workflow templates, as src/workflow.ts finds them.
export const INSTALLED_WORKFLOWS = fileURLToPath(new URL('../../workflows/', import.meta.url));
// The worktree's own templates (the factory's repository).
export const WORKTREE_WORKFLOWS = join('factory', 'workflows');

// A refusal of the guarded launch before anything started: sandbox_unavailable with its reason.
export class GuardRefusal extends FactoryError {
  constructor(readonly reason: SandboxRefusalReason, message: string) {
    super(SANDBOX_UNAVAILABLE, message);
  }
}

// The job's frozen write grant (job.json's workflow_write_grant): the approved Task text's sha256 and
// the files its ## Files section creates or modifies (src/task-file.ts's taskWriteFiles).
export interface WorkflowWriteGrant {
  task_sha256: string;
  paths: string[];
}

// The grant a claim freezes (src/execution/start.ts's #claim): only a workflow claim of the exact Task
// text the user approved (approvedAt of its sha256, the ticket's History) gets one; a classic claim, a
// permitted unapproved one and one whose approval is of another text get none.
export async function claimWriteGrant(engine: string | undefined, content: string, approvedAt: (sha256: string) => Promise<string | undefined>): Promise<WorkflowWriteGrant | undefined> {
  const sha256 = taskSha256(content);
  return engine === 'workflow' && (await approvedAt(sha256)) !== undefined ? { task_sha256: sha256, paths: taskWriteFiles(content) } : undefined;
}

// What a policy is built from: the job's workspace, worktree and folder, the state and settings
// folders, the home and the environment (CLAUDE_CONFIG_DIR, CODEX_HOME), the step's role, the inputs
// it needs restored read-only (source: a skill folder or file, target: where the agent sees it), the
// protected skill sources it must not change (the selected skills, SF_REVIEW_SKILL, the last review's
// copy), the job's frozen grant, the session's write denials (src/sandbox-denials.ts's denyWrite) and
// the scratch folder.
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
  // A pin-bearing launch's part (src/execution/workflow-skill-launch.ts): the host's skill roots,
  // bundles and copies hidden with their aliases, the discovery folders masked, the copies' mount.
  skillPolicy?: PinnedPolicy | undefined;
}

// A built policy: the worktree and whether it is writable, the folders hidden (aliases included),
// the protected folders and files inside the worktree bound read-only again, the worktree's .git,
// agent configuration (WATCHED_PATHS) and write denials read-only again in a writable worktree, the
// inputs restored (each source pinned by its real path), the granted files and the scratch folder.
export interface ProtectedPathPolicy {
  worktree: string;
  writable: boolean;
  hidden: string[];
  protectedInWorktree: string[];
  readOnlyAgain: string[];
  restore: Array<{ source: string; target: string }>;
  grants: string[];
  scratch: string;
  // A pin-bearing launch's discovery folders, masked read-only and empty after the writable binds.
  masks?: string[];
}

const unsafe = (message: string): GuardRefusal => new GuardRefusal('mount_unsafe', message);

// The path and the real path it leads to, each once (an alias of a link).
function withAliases(path: string): string[] {
  const resolved = resolve(path);
  return [...new Set([resolved, mountPoint(resolved)])];
}

// A path's lstat, or undefined when it does not exist.
async function lstatOrMissing(path: string): Promise<import('node:fs').Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return undefined;
    }
    throw unsafe(`A protected path could not be read (${error.code ?? 'error'}).`);
  });
}

// Whether an absolute path is reached through no symbolic link at any component below root.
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

// The hidden roots: the settings folder, the state folder and the provider homes, with their aliases.
export function hiddenRoots(input: Pick<ProtectedPathInput, 'configDir' | 'stateDir' | 'home' | 'env'>): string[] {
  // The host's global config where Claude Code reads it (claudeUserSettings: under CLAUDE_CONFIG_DIR when set).
  const homes = [join(input.home, '.claude'), join(input.home, '.codex'), join(input.home, '.claude.json'), claudeUserSettings(input.env, input.home)[1], input.env.CLAUDE_CONFIG_DIR, input.env.CODEX_HOME]
    .filter((path): path is string => typeof path === 'string' && path !== '' && isAbsolute(path));
  return [...new Set([input.configDir, input.stateDir, ...homes].flatMap(withAliases))];
}

// The policy of one launch (the file's header); GuardRefusal when a source or an overlap is unsafe.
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
  // The protected sources inside the worktree: its templates and every selected skill that lives
  // there; each must be reached without a link and be a folder or a regular file. A skill named through
  // an alias outside the worktree counts by its real folder too: the worktree's path of that folder.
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
  // The inputs restored read-only, pinned: each source's real path now (a later relink of a trusted
  // alias, such as the state's skills link, changes nothing of this launch).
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
  // As the classic Implementer's wrapper: the worktree's .git and agent configuration, and every write
  // denial inside it, each that exists, read-only again in a writable worktree.
  const again = [...WATCHED_PATHS.map((name) => join(worktree, name)), ...(input.denyWrite ?? []).filter((path) => within(resolve(path), worktree)), ...(input.skillPolicy?.readOnly ?? [])];
  const readOnlyAgain = writable ? [...new Set(again.filter((path) => exists(path)).map(mountPoint))].filter((path) => within(path, mountPoint(worktree))) : [];
  return { worktree, writable, hidden, protectedInWorktree, readOnlyAgain, restore, grants, scratch, ...(input.skillPolicy !== undefined ? { masks: [...input.skillPolicy.masks] } : {}) };
}

// The files a grant makes writable: of the job's frozen grant (the approval of its Task text is
// checked when the claim freezes it), each path that lies inside a protected folder of the worktree
// and is an existing regular file of a single link reached without a link. Any other listed path is
// the worktree's own (a plain file of a writable worktree) or not granted (a missing or replaced file).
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

// The mounts of a policy, appended to a wrapper whose root is read-only, a later mount winning:
//   1. every hidden root hidden (hiding: a tmpfs over a folder, /dev/null over a file);
//   2. the worktree bound again, read-write or read-only by role, and the hidden roots inside it
//      hidden again (fixUp);
//   3. the protected folders and files of the worktree read-only, shallowest first, then .git, the
//      agent configuration and the write denials of a writable worktree (readOnlyAgain);
//   4. the folder of each granted file read-write, its other entries read-only again (grantMounts);
//   5. the scratch folder read-write, then a pin-bearing launch's discovery folders masked: an
//      empty tmpfs remounted read-only over a folder, /dev/null over a file;
//   6. the restored inputs read-only at their targets, last (a target in the scratch, such as the
//      skills of a scratch configuration folder, wins over it; a pin-bearing launch's copies at
//      their mount in the wrapper's /tmp).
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

// The mounts of a policy's grants: each folder that directly holds a granted file read-write, then
// every other entry it has now read-only over itself, a subfolder whole. The granted file is no mount
// point, which a rename could not replace. Shallowest first, so a granted file's folder inside another
// one opens after that one closed it. A granted file that is, or lies inside, a path of readOnlyAgain
// (.git, the agent configuration, a write denial) stays read-only and opens nothing, and so does one
// that is no longer what grantedFiles accepted (stillGranted). No mount can hold a symbolic link in
// its place (bwrap mounts over what it leads to), so a folder with one stays read-only and its granted
// files are bound read-write in place: written, but not replaced. A name that is not valid UTF-8
// cannot be given to bwrap as it is, so its entry could not be bound: the launch refuses.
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

// Whether a granted file, by its path below the worktree's real path, is still a regular file of a
// single link reached without a symbolic link.
function stillGranted(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.nlink === 1 && realpathSync(path) === path;
}

// Whether a path exists now (a missing hidden root needs no mount).
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch { // missing: nothing to hide
    return false;
  }
}

// Whether a host file a launch binds read-only into its scratch is safe to bind: reached through no
// symbolic link, a regular file of a single link. Missing: false; anything else unsafe throws.
export function bindableFile(path: string): boolean {
  let stat: import('node:fs').Stats;
  try {
    stat = lstatSync(path);
  } catch { // missing: not bound
    return false;
  }
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== resolve(path) || !statSync(dirname(path)).isDirectory()) {
    throw new GuardRefusal('mount_unsafe', 'A provider file is not a regular file of a single link reached without a symbolic link.');
  }
  return true;
}
