// Manages Git worktrees and branches. Restart holds the old ones until the new claim is recorded.
import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';

const SUBMODULE_TIMEOUT_MS = 120_000;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch { // Treat a missing or unreadable path as absent.
    return false;
  }
}

// Returns absolute paths, or an empty list if Git exits unsuccessfully.
export async function registeredWorktrees(checkout: string): Promise<string[]> {
  const result = await runGit(checkout, ['worktree', 'list', '--porcelain']);
  if (result.code !== 0) {
    return [];
  }
  return result.stdout.toString('utf8').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

// The real path of a folder, also when it or folders above it are gone.
async function realFolder(path: string): Promise<string> {
  const real = await realpath(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (real !== null) {
    return real;
  }
  if ((await lstatOrNull(path)) !== null) {
    throw new Error(`${path} is a link that leads nowhere`);
  }
  return join(await realFolder(dirname(path)), basename(path));
}

// Whether anything stands at the path: a folder, a file, a link, or a registration, which Git keeps
// when the folder is gone. Throws when that cannot be told, so an error never reads as a free place.
async function standsAt(checkout: string, path: string): Promise<boolean> {
  const real = join(await realFolder(dirname(path)), basename(path));
  return (await lstatOrNull(path)) !== null || (await registrations(checkout)).some((entry) => entry.path === path || entry.path === real);
}

// With create, the parent folder is made and the submodules are left to the caller, which fetches
// them once the job is recorded as the owner. Without it, a job's own worktree comes back whole.
export async function addWorktree(checkout: string, path: string, branch: string, options: { create: true; ref: string } | { create: false }): Promise<void> {
  if (options.create) {
    const taken = await standsAt(checkout, path).catch((error: unknown) => {
      throw new FactoryError('start_failed', `What stands at ${path} could not be looked at: ${message(error)}`);
    });
    if (taken) {
      throw new FactoryError('worktree_exists', `A worktree directory or registration already exists for ${branch}. Look at its files, then take it away: with git worktree remove, or by hand when Git does not list it.`);
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  } else if ((await exists(path)) || (await registeredWorktrees(checkout)).includes(path)) {
    throw new FactoryError('worktree_exists', `A worktree directory or registration already exists for ${branch}; sf reset the ticket removes it.`);
  }
  const args = options.create ? ['worktree', 'add', '--no-track', '-b', branch, path, options.ref] : ['worktree', 'add', path, branch];
  const result = await runGit(checkout, args);
  if (result.code !== 0) {
    throw new FactoryError('start_failed', `git worktree add failed: ${result.stderr.trim().slice(0, 500)}`);
  }
  if (!options.create) {
    await updateSubmodules(path);
  }
}

export async function addDetachedWorktree(checkout: string, path: string, commit: string): Promise<void> {
  const result = await runGit(checkout, ['worktree', 'add', '--detach', path, commit]);
  if (result.code !== 0) {
    throw new FactoryError('start_failed', `git worktree add failed: ${result.stderr.trim().slice(0, 500)}`);
  }
  await updateSubmodules(path);
}

export async function updateSubmodules(path: string): Promise<void> {
  if (await exists(join(path, '.gitmodules'))) {
    const submodules = await runGit(path, ['submodule', 'update', '--init', '--recursive'], 1024 * 1024, SUBMODULE_TIMEOUT_MS);
    if (submodules.code !== 0) {
      throw new FactoryError('start_failed', submodules.code === null ? 'git submodule update did not finish within 120 s.' : `git submodule update failed: ${submodules.stderr.trim().slice(0, 500)}`);
    }
  }
}

// A missing worktree is fine. A failed removal returns a message. The prune exit code is ignored.
export async function removeWorktree(checkout: string, path: string): Promise<string | undefined> {
  if (await exists(path)) {
    const removed = await runGit(checkout, ['worktree', 'remove', '--force', path]);
    if (removed.code !== 0) {
      return `git worktree remove failed: ${removed.stderr.trim().slice(0, 500)}`;
    }
  }
  await runGit(checkout, ['worktree', 'prune']);
  return undefined;
}

// Move the whole path, including ignored files. Pruning can delete the index and submodule repos.
// A prune failure after the move names the saved path. If nothing was there, return undefined.
export async function setAside(checkout: string, path: string): Promise<string | undefined> {
  const aside = (await lstatOrNull(path)) === null ? undefined : `${path}.left-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (aside !== undefined) {
    await rename(path, aside);
  }
  await git(checkout, ['worktree', 'prune']).catch((error: unknown) => {
    throw new Error(`${message(error)}${aside === undefined ? '' : ` (its files are in ${aside})`}`);
  });
  return aside;
}

// Never prunes unrelated registrations. A missing directory's locked registration stays in place.
// Returns a failure message or undefined.
export async function removeOwnWorktree(checkout: string, path: string): Promise<string | undefined> {
  try {
    if ((await lstatOrNull(path)) !== null) {
      await git(checkout, ['worktree', 'remove', '--force', path]);
    } else {
      const own = await registrationAt(await registrations(checkout), path);
      if (own !== undefined && own.locked !== null) {
        return `The worktree's registration is locked${own.locked === '' ? '' : ` (${own.locked})`}, so it was left in place though its directory is gone; git worktree unlock ${path} releases it.`;
      }
      if (own !== undefined) {
        await rm(await adminDirOf(checkout, path), { recursive: true, force: true });
      }
    }
    return undefined;
  } catch (error) {
    return `The worktree could not be removed: ${message(error)}`;
  }
}

export async function deleteBranch(checkout: string, branch: string): Promise<string | undefined> {
  const result = await runGit(checkout, ['branch', '-D', branch]);
  return result.code === 0 ? undefined : `git branch -D ${branch} failed: ${result.stderr.trim().slice(0, 500)}`;
}

const ancestryArgs = (ancestor: string, commit: string): string[] => ['merge-base', '--is-ancestor', ancestor, commit];

// A nonzero Git exit counts as false.
export async function isAncestor(cwd: string, ancestor: string, commit: string): Promise<boolean> {
  return (await runGit(cwd, ancestryArgs(ancestor, commit))).code === 0;
}

// Limit the fetch to the branch ref to avoid changing other checkout state.
const ONLY_THE_BRANCH = ['--no-write-fetch-head', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-commit-graph'];

// Return undefined on success or if the initial check finds no branch, the same tip or divergence.
// Fetch rechecks the tip to protect intervening commits and refuses branches in use by a worktree.
// Keep --show-forced-updates. Git can skip the fast-forward check when the setting is off.
export async function forwardBranch(cwd: string, branch: string, commit: string): Promise<string | undefined> {
  let tip: string | null;
  try {
    tip = await tipOf(cwd, branch);
  } catch (error) {
    return message(error);
  }
  if (tip === null || tip === commit) {
    return undefined;
  }
  const args = ancestryArgs(tip, commit);
  const compared = await runGit(cwd, args);
  // Only a quiet exit 1 means no ancestry. An unreadable commit can also give exit 1.
  if (compared.code === 1 && compared.stderr.trim() === '') {
    return undefined;
  }
  if (compared.code !== 0) {
    return gitError(args, compared).message;
  }
  const moved = await runGit(cwd, ['fetch', '--show-forced-updates', ...ONLY_THE_BRANCH, '.', `${commit}:refs/heads/${branch}`]);
  return moved.code === 0 ? undefined : moved.stderr.trim() || `git fetch could not move ${branch}`;
}

// The hold frees the old names for Restart and lets the worktree and branch be restored.
export interface RetiredWorktree {
  checkout: string;
  path: string;
  held: string | null; // Null if no directory was held.
  // The lock reason identifies the hold.
  reason: string | null;
  // Null means there was no registration.
  head: { ref: string } | 'detached' | null;
  branch: string | null; // Null if the original branch ref was absent.
  backup: string;
  tip: string | null;
  // The branch had settings that must come back with its ref.
  settings: boolean;
  // Original absent ref if retirement attempted to move HEAD off it. Null otherwise.
  retarget: string | null;
  // Original and reserved paths for a missing worktree's Git registration.
  admin: { from: string; hold: string } | null;
}

// When restored is true, the old run is intact. When false, the message gives recovery details.
// The failure field gives the cause without the recovery details.
export class RetirementError extends FactoryError {
  readonly restored: boolean;
  readonly failure: string;

  constructor(message: string, restored: boolean, failure = message) {
    super('restart_failed', message);
    this.name = 'RetirementError';
    this.restored = restored;
    this.failure = failure;
  }
}

interface Registration {
  path: string;
  branch: string | null;
  detached: boolean;
  locked: string | null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const gitError = (args: string[], result: { code: number | null; stderr: string }): Error => new Error(`git ${args.join(' ')} failed: ${result.code === null ? 'it did not finish' : result.stderr.trim().slice(0, 500)}`);

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0 || result.truncated) {
    throw gitError(args, result);
  }
  return result.stdout.toString('utf8');
}

// Git lists the main checkout first.
async function registrations(checkout: string): Promise<Registration[]> {
  const fields = (await git(checkout, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
  const found: Registration[] = [];
  let current: Registration | undefined;
  for (const field of fields) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice('worktree '.length), branch: null, detached: false, locked: null };
      found.push(current);
    } else if (current !== undefined && field.startsWith('branch ')) {
      current.branch = field.slice('branch '.length);
    } else if (current !== undefined && field === 'detached') {
      current.detached = true;
    } else if (current !== undefined && (field === 'locked' || field.startsWith('locked '))) {
      current.locked = field.slice('locked'.length).replace(/^ /, '');
    }
  }
  return found;
}

// Git can record the path through its symlinked parent or the real parent.
async function spellings(path: string): Promise<string[]> {
  const parent = await realpath(dirname(path)).catch(() => dirname(path));
  return [...new Set([path, join(parent, basename(path))])];
}

async function registrationAt(list: Registration[], path: string): Promise<Registration | undefined> {
  const names = await spellings(path);
  return list.find((entry) => names.includes(entry.path));
}

const lstatOrNull = (path: string): Promise<Stats | null> => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') {
    return null;
  }
  throw error;
});

// Null means Git confirmed the branch is absent. Inspection errors throw.
async function tipOf(checkout: string, name: string): Promise<string | null> {
  const ref = `refs/heads/${name}`;
  for (const line of (await git(checkout, ['for-each-ref', '--format=%(refname)%00%(objectname)', ref])).split('\n')) {
    const [found, oid] = line.split('\0');
    if (found === ref && oid !== undefined) {
      return oid;
    }
  }
  return null;
}

// What Git keeps in a worktree's own folder while an operation is open there, also between two of
// its commits, when the status can be clean.
const AT_WORK = /^(?:rebase-.+|sequencer|BISECT_.+|(?:MERGE|CHERRY_PICK|REVERT)_HEAD)$/;

// A lock file can stand at any depth: the worktree's own refs and logs have theirs beside them.
// Links are not followed, and a folder that cannot be read throws.
async function hasLock(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.endsWith('.lock') || (entry.isDirectory() && (await hasLock(join(dir, entry.name))))) {
      return true;
    }
  }
  return false;
}

async function atWork(path: string): Promise<boolean> {
  const own = (await git(path, ['rev-parse', '--absolute-git-dir'])).trim();
  return (await readdir(own)).some((name) => AT_WORK.test(name)) || (await hasLock(own));
}

// The status is silent about these: a file that Git was told to overlook, and what a submodule holds.
async function untold(path: string): Promise<string | undefined> {
  const args = ['ls-files', '--stage', '-v', '-z'];
  const listed = await runGit(path, args, 64 * 1024 * 1024);
  if (listed.code !== 0 || listed.truncated) {
    throw gitError(args, listed);
  }
  const entries = listed.stdout.toString('utf8').split('\0').filter((entry) => entry !== '');
  if (entries.some((entry) => !entry.startsWith('H '))) {
    return 'Git was told to overlook changes in some of its files';
  }
  return entries.some((entry) => entry.startsWith('H 160000 ')) ? 'the worktree has a submodule, and Git does not report all of its files' : undefined;
}

export const completedStays = (path: string, branch: string, why: string, gone = false): string =>
  `${gone ? `The worktree ${path} is gone, and the branch ${branch} stays` : `The worktree ${path} and the branch ${branch} stay`}: ${why.replace(/\s+/gu, ' ').trim().replace(/\.$/u, '')}.`;

// Hold the workspace's Git lock. Remove the worktree and the branch of a job that made no change.
// Everything is looked at before anything goes, nothing is forced, and what cannot be told stays.
// Returns what stays and why, or undefined when nothing is left. What is gone already is no reason
// to stay, so a cut between the two removals can be finished later.
export async function cleanCompletedWorktree(checkout: string, path: string, branch: string, base: string | null): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  let gone = false;
  const stays = (why: string): string => completedStays(path, branch, why, gone);
  try {
    const list = await registrations(checkout);
    const own = await registrationAt(list, path);
    const info = await lstatOrNull(path);
    const tip = await tipOf(checkout, branch);
    gone = info === null && own === undefined;
    // Git leaves a symbolic ref to a missing branch and a ref that it cannot read out of its list, so
    // ask for the branch by name also when it has no tip there. An unreadable one throws.
    if ((await headOf(checkout, ref)) !== 'detached') return stays('the branch is a symbolic ref to another branch');
    if (tip !== null) {
      if (tip !== base) return stays('the branch is not at the commit that the job started from');
      if (await configUnder(checkout, branch)) return stays('the branch has settings of its own');
      if (list.some((entry) => entry !== own && entry.branch === ref)) return stays('the branch is checked out in another worktree');
    }
    if (!gone) {
      if (own === undefined) return stays('Git does not list a worktree there');
      if (info?.isDirectory() !== true) return stays('Git lists the worktree, but no folder stands in its place');
      if (own.locked !== null) return stays('the worktree is locked');
      if (tip === null) return stays('the branch is gone');
      if (own.branch !== ref) return stays('the worktree has another branch checked out');
      if (await atWork(path)) return stays('Git is at work in the worktree');
      const args = ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'];
      const status = await runGit(path, args);
      // A folder that Git cannot open gives only a warning.
      if (status.code !== 0 || status.stderr.trim() !== '') throw gitError(args, status);
      if (status.stdout.length > 0) return stays('the worktree has local files or changes');
      const silent = await untold(path);
      if (silent !== undefined) return stays(silent);
      await git(checkout, ['worktree', 'remove', path]);
      gone = true;
    }
    // Git deletes the branch only from the tip that was looked at.
    await (tip === null ? undefined : git(checkout, ['update-ref', '--no-deref', '-d', ref, tip]));
    return undefined;
  } catch (error) {
    return stays(message(error));
  }
}

type Head = { ref: string } | 'detached';

async function headOf(dir: string, name = 'HEAD'): Promise<Head> {
  const args = ['symbolic-ref', '-q', name];
  const result = await runGit(dir, args);
  if (result.code === 0 && !result.truncated) {
    return { ref: result.stdout.toString('utf8').trim() };
  }
  if (result.code === 1 && result.stderr.trim() === '') {
    return 'detached';
  }
  throw gitError(args, result);
}

const headName = (head: Head | null): string => (head === null ? 'none' : head === 'detached' ? 'detached' : head.ref);

// Require exactly one Git admin directory whose gitdir file points to this worktree's .git.
async function adminDirOf(checkout: string, path: string): Promise<string> {
  const common = (await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  const root = join(common, 'worktrees');
  const targets = (await spellings(path)).map((each) => join(each, '.git'));
  const matches: string[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = join(root, name);
    if (!(await lstatOrNull(dir))?.isDirectory()) {
      continue;
    }
    const gitdir = await readFile(join(dir, 'gitdir'), 'utf8').then((text) => text.trim(), () => undefined);
    if (gitdir !== undefined && targets.includes(isAbsolute(gitdir) ? gitdir : resolve(dir, gitdir))) {
      matches.push(dir);
    }
  }
  if (matches.length !== 1) {
    throw new Error(`the stale registration of the missing worktree could not be identified (${matches.length} admin directories name it)`);
  }
  return matches[0]!;
}

// A check that cannot inspect its target contributes a finding too.
async function findings(checks: Array<[what: string, check: () => Promise<string | undefined>]>): Promise<string[]> {
  const found: string[] = [];
  for (const [what, check] of checks) {
    const finding = await check().catch((error: unknown) => `${what} could not be inspected (${message(error)})`);
    if (finding !== undefined) {
      found.push(finding);
    }
  }
  return found;
}

async function configUnder(checkout: string, name: string): Promise<boolean> {
  const args = ['config', '--get-regexp', `^branch\\.${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`];
  const result = await runGit(checkout, args);
  if (result.code === 0 || result.code === 1) {
    return result.code === 0;
  }
  throw gitError(args, result);
}

function surviving(retired: RetiredWorktree): Promise<string[]> {
  const { checkout, held, branch, backup, admin } = retired;
  return findings([
    ['the hold', async () => (held !== null && (await lstatOrNull(held)) !== null ? `the old worktree is held at ${held}` : undefined)],
    [`the backup branch ${backup}`, async () => {
      const tip = branch === null ? null : await tipOf(checkout, backup);
      if (tip !== null) {
        return `the old branch ${branch} is kept as ${backup} (${tip})`;
      }
      // An interrupted branch move can leave settings under the backup name after moving the ref.
      return branch !== null && (await configUnder(checkout, backup)) ? `the old branch ${branch}'s settings are kept under branch.${backup} in the checkout's Git config` : undefined;
    }],
    ['the held stale registration', async () => (admin !== null && (await lstatOrNull(admin.hold)) !== null ? `the old stale registration is held at ${admin.hold}` : undefined)],
  ]);
}

async function notBack(retired: RetiredWorktree): Promise<string[]> {
  const { checkout, path, held, branch, tip, admin } = retired;
  const checks: Array<[string, () => Promise<string | undefined>]> = [];
  if (held !== null) {
    // A directory at the original path proves nothing while the held worktree exists.
    const stillHeld = async (): Promise<boolean> => (await lstatOrNull(held)) !== null;
    checks.push(['the old worktree', async () => (!(await stillHeld()) && (await lstatOrNull(path))?.isDirectory() === true ? undefined : `the old worktree is not back at ${path}`)]);
    checks.push(['the old worktree\'s registration', async () => {
      if (await stillHeld()) {
        return undefined;
      }
      const list = await registrations(checkout);
      const own = await registrationAt(list, path);
      if (own === undefined) {
        const stale = await registrationAt(list, held);
        return `the old worktree at ${path} is not registered with Git${stale === undefined ? '' : ` (its registration still names ${held}${stale.locked === retired.reason ? ' and is locked by the restart' : ''})`}; git worktree repair ${path} reconnects it`;
      }
      return own.locked === retired.reason ? `the old worktree's registration is still locked by the restart; git worktree unlock ${path} releases it` : undefined;
    }]);
    checks.push(['the old worktree\'s HEAD', async () => {
      if ((await stillHeld()) || (await lstatOrNull(path))?.isDirectory() !== true) {
        return undefined;
      }
      const head = await headOf(path);
      return headName(head) === headName(retired.head) ? undefined : `the old worktree's HEAD is ${headName(head)}, not ${headName(retired.head)}`;
    }]);
  }
  if (branch !== null) {
    checks.push([`the branch ${branch}`, async () => {
      const now = await tipOf(checkout, branch);
      if (now !== tip) {
        return now === null ? `the branch ${branch} is not back` : `the branch ${branch} points at ${now}, not at ${tip}`;
      }
      // An interrupted branch move can lose the settings even after restoring the ref.
      return retired.settings && !(await configUnder(checkout, branch)) ? `the old branch ${branch}'s settings are not back under branch.${branch} in the checkout's Git config` : undefined;
    }]);
  }
  if (admin !== null) {
    checks.push(['the old stale registration', async () => ((await lstatOrNull(admin.from)) === null ? `the old stale registration ${basename(admin.from)} is not back` : undefined)]);
  }
  const absent = absentRef(retired);
  if (absent !== null) {
    // A branch can appear after the initial name check. That makes restoration incomplete.
    checks.push([`the branch ${absent}`, async () => {
      const now = await tipOf(checkout, absent);
      return now === null ? undefined : `the branch ${absent} exists (${now}), though it was absent when the old worktree's HEAD was set aside`;
    }]);
  }
  return findings(checks);
}

function absentRef(retired: RetiredWorktree): string | null {
  return retired.retarget === null ? null : retired.retarget.replace(/^refs\/heads\//, '');
}

export async function holdLocations(retired: RetiredWorktree): Promise<string> {
  const found = await surviving(retired);
  return found.length === 0 ? 'No recovery location of the old run is left.' : `Recovery: ${found.join('; ')}.`;
}

const refusal = (why: string): RetirementError => new RetirementError(`The restart was refused: ${why}. Nothing was changed.`, true, `The restart was refused: ${why}.`);

// Use only for checks that change nothing. Unexpected errors report that the old run is intact.
const untouched = <T>(work: () => Promise<T>): Promise<T> => work().catch((error: unknown) => Promise.reject(error instanceof RetirementError ? error : refusal(`inspecting the old worktree failed: ${message(error)}`)));

// A job that made nothing has no old worktree: anything at the path refuses, and none is returned.
async function inspectOldWorktree(checkout: string, path: string, branch: string | null, made: boolean): Promise<{ own: Registration | undefined; info: Stats | null }> {
  if (!made && (await standsAt(checkout, path))) {
    throw refusal(`the worktree ${path} exists, but the job never created it; take it away first, with git worktree remove, or by hand when Git does not list it`);
  }
  const list = await registrations(checkout);
  const own = made ? await registrationAt(list, path) : undefined;
  if (branch !== null && list.some((entry) => entry !== own && entry.branch === `refs/heads/${branch}`)) {
    throw refusal(`the branch ${branch} is checked out in another checkout; switch that checkout off it first`);
  }
  if (own !== undefined && own.locked !== null) {
    throw refusal(`the old worktree's registration is locked${own.locked === '' ? '' : ` (${own.locked})`}; unlock it first`);
  }
  const info = made ? await lstatOrNull(path) : null;
  if (info !== null && !info.isDirectory()) {
    throw refusal('the old worktree path is not a directory');
  }
  if (info !== null && own === undefined) {
    throw refusal('the old worktree directory exists but Git does not know it as a worktree; move it away first');
  }
  return { own, info };
}

// Hold the workspace's Git lock. Check the directory and registration before staging kept files.
// Pass made false for a job that made no worktree: whatever stands at the path then refuses.
export async function checkRetirable(checkout: string, path: string, made = true): Promise<void> {
  await untouched(() => inspectOldWorktree(checkout, path, null, made));
}

// Hold the workspace's Git lock. Pass null for branch when its ref is absent.
// Pass the old branch name to catch another checkout using it even when the ref is absent.
// Pass made as to checkRetirable.
// Lock before moving so Git keeps the registration. A failure during retirement triggers restore.
export async function retireWorktree(checkout: string, path: string, branch: string | null, workspace: string, ticket: string, name: string | null = branch, made = true): Promise<RetiredWorktree> {
  const nonce = randomBytes(4).toString('hex');
  const { retired, own, retarget } = await untouched(async () => {
    const { own, info } = await inspectOldWorktree(checkout, path, name, made);
    const held = info === null ? null : join(dirname(path), `.retired-${ticket}-${nonce}`);
    const backup = `sf-retired/${workspace}/${ticket}-${nonce}`;
    const tip = branch === null ? null : await tipOf(checkout, branch);
    if (branch !== null && tip === null) {
      throw refusal(`the branch ${branch} could not be found`);
    }
    // A branch left at the old name could block the new claim.
    if (branch === null && name !== null && (await tipOf(checkout, name)) !== null) {
      throw refusal(`the branch ${name} exists, though the branch check found none; run the restart again`);
    }
    if (held !== null && (await lstatOrNull(held)) !== null) {
      throw refusal(`the reserved hold ${basename(held)} beside the old worktree is taken`);
    }
    if (tip !== null && (await tipOf(checkout, backup)) !== null) {
      throw refusal(`the reserved branch ${backup} is taken`);
    }
    const headRef = own?.branch ?? null;
    const retired: RetiredWorktree = {
      checkout, path, held, reason: held === null ? null : `sf restart: held at ${held}`, head: own === undefined ? null : headRef !== null ? { ref: headRef } : 'detached',
      branch, backup, tip, settings: branch !== null && (await configUnder(checkout, branch)), retarget: null, admin: null,
    };
    // HEAD can reserve a branch name even when its ref is absent. Plan to move HEAD off that ref.
    const absent = tip === null && held !== null && headRef !== null && (await tipOf(checkout, headRef.replace(/^refs\/heads\//, ''))) === null;
    return { retired, own, retarget: absent ? headRef : null };
  });
  const { held } = retired;
  let operation = '';
  try {
    if (held !== null) {
      operation = 'locking the old worktree';
      await git(checkout, ['worktree', 'lock', '--reason', retired.reason!, path]);
      operation = 'moving the old worktree aside';
      await rename(path, held);
      operation = 'repairing the held registration';
      await git(checkout, ['worktree', 'repair', held]);
    } else if (own !== undefined) {
      operation = 'holding the stale registration';
      const from = await adminDirOf(checkout, path);
      const hold = join(dirname(dirname(from)), 'sf-retired', `${ticket}-${nonce}`);
      await mkdir(dirname(hold), { recursive: true, mode: 0o700 });
      if ((await lstatOrNull(hold)) !== null) {
        throw new Error(`the reserved registration hold ${basename(hold)} is taken`);
      }
      retired.admin = { from, hold };
      await rename(from, hold);
    }
    if (retired.branch !== null) {
      operation = `moving the branch ${retired.branch} aside`;
      // Move the branch by name so Git carries its config, reflog and attached HEAD with it.
      await git(checkout, ['branch', '--move', retired.branch, retired.backup]);
    } else if (held !== null && retarget !== null) {
      operation = 'retargeting the held HEAD';
      retired.retarget = retarget;
      await git(held, ['symbolic-ref', 'HEAD', `refs/heads/${retired.backup}`]);
    }
  } catch (error) {
    const undo = await restoreRetiredWorktree(retired).then(() => undefined, (failure: unknown) => failure);
    const failure = `The restart failed while ${operation}: ${message(error)}.`;
    if (undo === undefined) {
      throw new RetirementError(`${failure} Everything was put back; the old worktree and branch are as they were.`, true, failure);
    }
    throw new RetirementError(`${failure} Putting it back failed too: ${message(undo)}`, false, failure);
  }
  return retired;
}

// Hold the workspace's Git lock. This can undo a partial retirement.
// Occupied names block restore. A backup with a changed tip stays put while other steps run.
// A failed step leaves the rest to run. The final state decides whether restoration succeeded.
export async function restoreRetiredWorktree(retired: RetiredWorktree): Promise<void> {
  const { checkout, path, held, branch, backup, tip, admin } = retired;
  const failed = async (doing: string, why: string | string[]): Promise<RetirementError> => new RetirementError(`Restoring the old worktree and branch failed while ${doing}: ${[why].flat().join('; ')}. ${await holdLocations(retired)}`, false);
  let occupied: string[];
  try {
    occupied = await takenNames(retired);
  } catch (error) {
    throw await failed('inspecting the hold', message(error));
  }
  if (occupied.length > 0) {
    throw await failed('checking that the original names are free', occupied);
  }
  const failures: string[] = [];
  const step = async (operation: string, work: () => Promise<unknown>): Promise<void> => {
    await work().catch((error: unknown) => failures.push(`${operation} (${message(error)})`));
  };
  if (branch !== null) {
    await step(`moving the branch ${branch} back`, async () => {
      const kept = await tipOf(checkout, backup);
      if (kept !== null && kept !== tip) {
        throw new Error(`${backup} points at ${kept}, not at ${tip}; it was left as it is`);
      }
      if (kept !== null) {
        await git(checkout, ['branch', '--move', backup, branch]);
      }
    });
  }
  if (retired.retarget !== null) {
    const original = retired.retarget;
    await step('retargeting the held HEAD back', async () => {
      const dir = held !== null && (await lstatOrNull(held)) !== null ? held : path;
      if ((await lstatOrNull(dir)) !== null && headName(await headOf(dir)) === `refs/heads/${backup}`) {
        await git(dir, ['symbolic-ref', 'HEAD', original]);
      }
    });
  }
  if (held !== null) {
    await step('moving the old worktree back', async () => ((await lstatOrNull(held)) === null ? undefined : moveBack(held, path)));
    // Skip repair while the hold exists. A different directory may be at the original path.
    await step('repairing the original registration', async () => ((await lstatOrNull(held)) !== null || (await lstatOrNull(path)) === null ? undefined : git(checkout, ['worktree', 'repair', path])));
    await step('unlocking the original registration', async () => {
      const own = await registrationAt(await registrations(checkout), path);
      return own !== undefined && own.locked === retired.reason ? git(checkout, ['worktree', 'unlock', path]) : undefined;
    });
  }
  if (admin !== null) {
    await step('moving the stale registration back', async () => ((await lstatOrNull(admin.hold)) === null ? undefined : rename(admin.hold, admin.from)));
  }
  // A command can report failure after making its change. Check what it left.
  const missing = await notBack(retired);
  const left = await surviving(retired);
  if (missing.length > 0 || left.length > 0) {
    const doing = failures.length > 0 ? failures.join('; while ') : 'checking the result';
    throw new RetirementError(`Restoring the old worktree and branch failed while ${doing}${missing.length > 0 ? `: ${missing.join('; ')}` : ''}.${left.length > 0 ? ` Recovery: ${left.join('; ')}.` : ''}`, false);
  }
}

// Reserve the old path with mkdir so rename cannot replace an empty directory someone just made.
// On rename failure, rmdir removes the placeholder only if it is empty.
async function moveBack(held: string, path: string): Promise<void> {
  await mkdir(path).catch((error: NodeJS.ErrnoException) => Promise.reject(error.code === 'EEXIST' ? new Error('the old worktree\'s path is taken; what is there was left as it is') : error));
  await rename(held, path).catch(async (error: unknown) => {
    const left = await rmdir(path).then(() => '', (failure: unknown) => `; the placeholder at ${path} was left (${message(failure)})`);
    throw new Error(`${message(error)}${left}`);
  });
}

async function takenNames(retired: RetiredWorktree): Promise<string[]> {
  const { checkout, path, held, branch, backup, reason, admin } = retired;
  const taken: string[] = [];
  const heldThere = held !== null && (await lstatOrNull(held)) !== null;
  const adminBack = admin !== null && (await lstatOrNull(admin.hold)) !== null;
  if ((heldThere || adminBack) && (await lstatOrNull(path)) !== null) {
    taken.push('the old worktree\'s path is taken');
  }
  const atPath = await registrationAt(await registrations(checkout), path);
  if ((heldThere || adminBack) && atPath !== undefined && (reason === null || atPath.locked !== reason)) {
    taken.push('another worktree is registered at the old worktree\'s path');
  }
  if (branch !== null && (await tipOf(checkout, backup)) !== null && (await tipOf(checkout, branch)) !== null) {
    taken.push(`the branch ${branch} is taken`);
  }
  if (adminBack && (await lstatOrNull(admin.from)) !== null) {
    taken.push(`the registration folder ${basename(admin.from)} is taken`);
  }
  // Restoring HEAD to this ref would attach the old worktree to a newly created branch.
  const absent = absentRef(retired);
  if (absent !== null && (await tipOf(checkout, absent)) !== null) {
    taken.push(`the branch ${absent} is taken, though the old worktree's HEAD was on it while it was absent`);
  }
  return taken;
}

// Discard under the workspace's Git lock after recording the new claim.
// The lock reason and recorded tip identify the worktree and branch safe to remove.
// A failure names what remains for recovery.
export async function discardRetiredWorktree(retired: RetiredWorktree): Promise<void> {
  const failures: string[] = [];
  if (retired.held !== null) {
    const own = await registrations(retired.checkout).then((list) => registrationAt(list, retired.held!), (error: unknown) => {
      failures.push(message(error));
      return null;
    });
    if (own === undefined || (own !== null && own.locked !== retired.reason)) {
      failures.push('the held worktree no longer carries the lock retirement gave it');
    } else if (own !== null) {
      await git(retired.checkout, ['worktree', 'remove', '--force', '--force', retired.held]).catch((error: unknown) => failures.push(message(error)));
    }
  }
  if (retired.branch !== null) {
    const kept = await tipOf(retired.checkout, retired.backup).catch((error: unknown) => {
      failures.push(message(error));
      return null;
    });
    if (kept !== null && kept !== retired.tip) {
      failures.push(`the backup ${retired.backup} points at ${kept}, not at ${retired.tip}; it was left as it is`);
    } else if (kept !== null) {
      await git(retired.checkout, ['branch', '-D', retired.backup]).catch((error: unknown) => failures.push(message(error)));
    }
  }
  if (retired.admin !== null) {
    await rm(retired.admin.hold, { recursive: true, force: true }).catch((error: unknown) => failures.push(message(error)));
  }
  if (failures.length > 0) {
    throw new FactoryError('restart_failed', `The old run's hold was not fully discarded: ${failures.join('; ')}. ${await holdLocations(retired).catch(() => '')}`.trimEnd());
  }
}
