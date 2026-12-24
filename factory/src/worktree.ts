// The worktree of a job: created from the workspace's checkout at start, recreated from the branch
// after Clean when a reviewer asks for another fix, and removed at Clean, at the end of the job and
// by reset, set aside reversibly by Restart until its new claim is recorded, and moved aside for good
// when Ask for changes makes it again. The Task check reads a detached one at the base. Every Git call
// runs through runGit; nothing here knows about jobs or sessions.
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
  } catch { // stat fails: the path does not exist
    return false;
  }
}

// The worktree paths Git knows for the checkout, absolute.
export async function registeredWorktrees(checkout: string): Promise<string[]> {
  const result = await runGit(checkout, ['worktree', 'list', '--porcelain']);
  if (result.code !== 0) {
    return [];
  }
  return result.stdout.toString('utf8').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

// `git worktree add` at path: with a new branch from ref (create), or of the existing branch.
// A leftover directory or a registration at the path is worktree_exists.
export async function addWorktree(checkout: string, path: string, branch: string, options: { create: true; ref: string } | { create: false }): Promise<void> {
  if ((await exists(path)) || (await registeredWorktrees(checkout)).includes(path)) {
    throw new FactoryError('worktree_exists', `A worktree directory or registration already exists for ${branch}; sf reset the ticket removes it.`);
  }
  const args = options.create ? ['worktree', 'add', '--no-track', '-b', branch, path, options.ref] : ['worktree', 'add', path, branch];
  const result = await runGit(checkout, args);
  if (result.code !== 0) {
    throw new FactoryError('start_failed', `git worktree add failed: ${result.stderr.trim().slice(0, 500)}`);
  }
  await updateSubmodules(path);
}

// `git worktree add --detach` at path of commit, submodules included (the Task check).
export async function addDetachedWorktree(checkout: string, path: string, commit: string): Promise<void> {
  const result = await runGit(checkout, ['worktree', 'add', '--detach', path, commit]);
  if (result.code !== 0) {
    throw new FactoryError('start_failed', `git worktree add failed: ${result.stderr.trim().slice(0, 500)}`);
  }
  await updateSubmodules(path);
}

async function updateSubmodules(path: string): Promise<void> {
  if (await exists(join(path, '.gitmodules'))) {
    const submodules = await runGit(path, ['submodule', 'update', '--init', '--recursive'], 1024 * 1024, SUBMODULE_TIMEOUT_MS);
    if (submodules.code !== 0) {
      throw new FactoryError('start_failed', submodules.code === null ? 'git submodule update did not finish within 120 s.' : `git submodule update failed: ${submodules.stderr.trim().slice(0, 500)}`);
    }
  }
}

// Removes the worktree (its files too, --force) and prunes stale registrations; a missing
// worktree is not an error. Returns a failure message, or undefined.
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

// Moves what stands at the worktree's path aside whole, ignored files and those of submodules too, to
// <path>.left-<time> beside it, then prunes stale registrations: its own is one then, unless it is
// locked. None of its files is deleted; what Git keeps for the registration (its index, its submodules'
// repositories) goes with it. Returns the new path, or undefined when nothing stood there; a failure
// throws, naming the new path once it is moved.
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

// Removes the worktree at path and its registration only, never another's (no checkout-wide prune):
// the directory with `git worktree remove --force`, or, when the directory is gone, its own stale
// registration's admin folder, unless that registration is locked (as `git worktree prune` leaves a
// locked one). Returns a failure message, or undefined.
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

// Deletes the job's branch in the checkout.
export async function deleteBranch(checkout: string, branch: string): Promise<string | undefined> {
  const result = await runGit(checkout, ['branch', '-D', branch]);
  return result.code === 0 ? undefined : `git branch -D ${branch} failed: ${result.stderr.trim().slice(0, 500)}`;
}

const ancestryArgs = (ancestor: string, commit: string): string[] => ['merge-base', '--is-ancestor', ancestor, commit];

// Whether ancestor is an ancestor of commit (or the same commit); false when Git cannot say, too.
export async function isAncestor(cwd: string, ancestor: string, commit: string): Promise<boolean> {
  return (await runGit(cwd, ancestryArgs(ancestor, commit))).code === 0;
}

// Without these options, a fetch can do more than move the branch (FETCH_HEAD, tags, pruning, submodules, maintenance, the
// commit-graph).
const ONLY_THE_BRANCH = ['--no-write-fetch-head', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-commit-graph'];

// Moves the branch forward to commit, when the commit contains the branch's tip and is not that tip. A branch
// that is missing, stands there already, or has a commit that commit does not contain, stays as it is: undefined, as
// after the move. Git's words when Git cannot read the tip or compare the two, or refuses the move. The move is a
// fetch from the repository itself, which is fast-forward only and replaces only the tip it checked, so a commit made
// on the branch meanwhile stays; and Git refuses it while any worktree uses the branch (checked out, in a rebase or a
// bisect). --show-forced-updates: with fetch.showForcedUpdates off, Git would skip the fast-forward check.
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
  // Git's own "no" is exit code 1 without a word; with a commit it could not read, it can be 1 too.
  if (compared.code === 1 && compared.stderr.trim() === '') {
    return undefined;
  }
  if (compared.code !== 0) {
    return gitError(args, compared).message;
  }
  const moved = await runGit(cwd, ['fetch', '--show-forced-updates', ...ONLY_THE_BRANCH, '.', `${commit}:refs/heads/${branch}`]);
  return moved.code === 0 ? undefined : moved.stderr.trim() || `git fetch could not move ${branch}`;
}

// ------------------------------------------------------------------ Restart's reversible retirement

// A Restart's old worktree and branch set aside under reserved names, so the new run can take the
// original path and branch while the old ones can still be put back (restoreRetiredWorktree) until
// the new claim is recorded, and are dropped after it (discardRetiredWorktree). Every field is what
// retireWorktree found or planned before it changed anything.
export interface RetiredWorktree {
  checkout: string;
  // The original worktree path, and its reserved sibling .retired-<ticket>-<nonce> while held (null: no directory was held).
  path: string;
  held: string | null;
  // The reason the registration was locked with while held (it names the hold), null without a held directory.
  reason: string | null;
  // The registration's HEAD as found: a symbolic ref, detached, or null without a registration.
  head: { ref: string } | 'detached' | null;
  // The original branch moved aside (null: none was), its backup name and the tip it had.
  branch: string | null;
  backup: string;
  tip: string | null;
  // Whether the original branch had settings (a branch.<name>.* section in the checkout's config), which move with it.
  settings: boolean;
  // The absent ref the held HEAD pointed at, retargeted to the unused backup name (no ref created); null when not retargeted.
  retarget: string | null;
  // A stale registration of a missing directory: its admin directory and the private hold it was moved to.
  admin: { from: string; hold: string } | null;
}

// A Restart retirement that failed or could not be put back (restart_failed). restored: nothing was
// changed, or every change was undone; false leaves recovery locations named in the message.
// failure: the refusal or the failing operation alone, without what the message says of the old run's state.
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

// Every registration of the checkout (`git worktree list --porcelain -z`), the main checkout first.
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

// The path and the same path through its real parent folder: Git may record either.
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

// The tip of the branch name, null only when Git confirms there is no such branch; throws when Git cannot say.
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

type Head = { ref: string } | 'detached';

// The HEAD of the worktree at dir: the ref it is attached to, or detached; throws when Git cannot say.
async function headOf(dir: string): Promise<Head> {
  const args = ['symbolic-ref', '-q', 'HEAD'];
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

// The unique real admin directory under the common dir's worktrees/ whose gitdir file names path's .git.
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

// Each check's finding, or the check's own failure to inspect (named by what).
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

// Whether the checkout's Git config holds a branch.<name>.* section; throws when Git cannot say.
async function configUnder(checkout: string, name: string): Promise<boolean> {
  const args = ['config', '--get-regexp', `^branch\\.${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`];
  const result = await runGit(checkout, args);
  if (result.code === 0 || result.code === 1) {
    return result.code === 0;
  }
  throw gitError(args, result);
}

// The recovery locations of the hold that exist now (the held worktree, the backup branch or its
// settings left under its name, the held stale registration), and any that could not be inspected.
function surviving(retired: RetiredWorktree): Promise<string[]> {
  const { checkout, held, branch, backup, admin } = retired;
  return findings([
    ['the hold', async () => (held !== null && (await lstatOrNull(held)) !== null ? `the old worktree is held at ${held}` : undefined)],
    [`the backup branch ${backup}`, async () => {
      const tip = branch === null ? null : await tipOf(checkout, backup);
      if (tip !== null) {
        return `the old branch ${branch} is kept as ${backup} (${tip})`;
      }
      // A move back cut off after the ref moved leaves the branch's settings under the backup name.
      return branch !== null && (await configUnder(checkout, backup)) ? `the old branch ${branch}'s settings are kept under branch.${backup} in the checkout's Git config` : undefined;
    }],
    ['the held stale registration', async () => (admin !== null && (await lstatOrNull(admin.hold)) !== null ? `the old stale registration is held at ${admin.hold}` : undefined)],
  ]);
}

// What of the old run is not back as retirement found it, beside the hold's own locations
// (surviving): the worktree's directory, its registration (and its lock), HEAD, the branch's tip and
// settings, the stale registration, and the absent ref a retargeted HEAD was on (still absent), each
// with the step that finishes it.
async function notBack(retired: RetiredWorktree): Promise<string[]> {
  const { checkout, path, held, branch, tip, admin } = retired;
  const checks: Array<[string, () => Promise<string | undefined>]> = [];
  if (held !== null) {
    // A worktree still in its hold is not back, whatever is at the path; surviving names the hold, its registration and HEAD go with it.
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
      // A move back cut off part way can leave the branch's settings under neither name.
      return retired.settings && !(await configUnder(checkout, branch)) ? `the old branch ${branch}'s settings are not back under branch.${branch} in the checkout's Git config` : undefined;
    }]);
  }
  if (admin !== null) {
    checks.push(['the old stale registration', async () => ((await lstatOrNull(admin.from)) === null ? `the old stale registration ${basename(admin.from)} is not back` : undefined)]);
  }
  const absent = absentRef(retired);
  if (absent !== null) {
    checks.push([`the branch ${absent}`, async () => {
      const now = await tipOf(checkout, absent);
      return now === null ? undefined : `the branch ${absent} exists (${now}), though it was absent when the old worktree's HEAD was set aside`;
    }]);
  }
  return findings(checks);
}

// The branch name of the absent ref a retargeted held HEAD was on, null when HEAD was not retargeted.
function absentRef(retired: RetiredWorktree): string | null {
  return retired.retarget === null ? null : retired.retarget.replace(/^refs\/heads\//, '');
}

// The recovery locations of the hold that exist now, as a sentence for an error message.
export async function holdLocations(retired: RetiredWorktree): Promise<string> {
  const found = await surviving(retired);
  return found.length === 0 ? 'No recovery location of the old run is left.' : `Recovery: ${found.join('; ')}.`;
}

const refusal = (why: string): RetirementError => new RetirementError(`The restart was refused: ${why}. Nothing was changed.`, true, `The restart was refused: ${why}.`);

// Work that changes nothing: any failure but a refusal becomes one (an inspection that failed).
const untouched = <T>(work: () => Promise<T>): Promise<T> => work().catch((error: unknown) => Promise.reject(error instanceof RetirementError ? error : refusal(`inspecting the old worktree failed: ${message(error)}`)));

// The old worktree's registration and directory, refused when another checkout uses branch (null:
// not checked), the registration is locked, or the path is not a directory or not a registered one.
async function inspectOldWorktree(checkout: string, path: string, branch: string | null): Promise<{ own: Registration | undefined; info: Stats | null }> {
  const list = await registrations(checkout);
  const own = await registrationAt(list, path);
  if (branch !== null && list.some((entry) => entry !== own && entry.branch === `refs/heads/${branch}`)) {
    throw refusal(`the branch ${branch} is checked out in another checkout; switch that checkout off it first`);
  }
  if (own !== undefined && own.locked !== null) {
    throw refusal(`the old worktree's registration is locked${own.locked === '' ? '' : ` (${own.locked})`}; unlock it first`);
  }
  const info = await lstatOrNull(path);
  if (info !== null && !info.isDirectory()) {
    throw refusal('the old worktree path is not a directory');
  }
  if (info !== null && own === undefined) {
    throw refusal('the old worktree directory exists but Git does not know it as a worktree; move it away first');
  }
  return { own, info };
}

// retireWorktree's checks of the old worktree's directory and registration alone, before a Restart
// stages its kept files (under the workspace's Git lock): the same refusals, nothing changed.
export async function checkRetirable(checkout: string, path: string): Promise<void> {
  await untouched(() => inspectOldWorktree(checkout, path, null));
}

// Sets the old worktree and its branch aside for a Restart (under the workspace's Git lock): the
// registration locked with a reason naming the hold, the directory renamed to a reserved sibling and
// the registration repaired to it (index, tracked, untracked, ignored files and submodule metadata go
// with it), the branch renamed to sf-retired/<workspace>/<ticket>-<nonce> (its config, reflog and
// the attached HEAD with it), or a HEAD on an absent ref retargeted to that unused name. A missing
// directory's stale registration is moved out of worktrees/ into a private hold. branch: the old
// branch to move, null when it is absent; name: the old job's branch name, which no other checkout
// may be on, its ref present or not (default: branch). Refused before any change (restored: true)
// when another checkout is on that name, the directory exists unregistered or is not a directory, the
// registration is locked, a branch passed as present has no tip, a name passed without a branch (as
// absent) has one, or any of this cannot be inspected;
// a failure part way is undone from the state found then.
export async function retireWorktree(checkout: string, path: string, branch: string | null, workspace: string, ticket: string, name: string | null = branch): Promise<RetiredWorktree> {
  const nonce = randomBytes(4).toString('hex');
  const { retired, own, retarget } = await untouched(async () => {
    const { own, info } = await inspectOldWorktree(checkout, path, name);
    const held = info === null ? null : join(dirname(path), `.retired-${ticket}-${nonce}`);
    const backup = `sf-retired/${workspace}/${ticket}-${nonce}`;
    const tip = branch === null ? null : await tipOf(checkout, branch);
    if (branch !== null && tip === null) {
      throw refusal(`the branch ${branch} could not be found`);
    }
    // A branch passed as absent is confirmed absent: one left in place would block the new run's branch.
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
    // A held HEAD on a ref that does not exist is retargeted to the unused backup name; decided before any change.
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

// Puts a retirement back (under the workspace's Git lock): the branch moved back or the held HEAD
// retargeted to its original ref, the directory renamed back, its registration repaired and the lock
// retirement took released; a held stale registration moved back. Works from the state it finds, so
// it also undoes a retirement cut off part way. Nothing occupied (the original path, also one taken
// while the restore runs (moveBack), a registration of
// it, the original branch, a branch created since on the absent ref a retargeted HEAD was on) is
// overwritten or attached to, and a backup branch that no longer has the recorded tip is
// not moved back. A step that fails does not stop the others; the result is then checked against
// what retirement recorded (directory, registration and its lock, HEAD, branch tip and settings,
// stale registration, an absent ref still absent): anything not back, or a step that failed with its effect missing, is restart_failed
// (RetirementError, restored false) naming what is not back and the recovery locations left.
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
    // Only a worktree that left its hold is repaired: whatever else is at the path is not Git's to touch.
    await step('repairing the original registration', async () => ((await lstatOrNull(held)) !== null || (await lstatOrNull(path)) === null ? undefined : git(checkout, ['worktree', 'repair', path])));
    await step('unlocking the original registration', async () => {
      const own = await registrationAt(await registrations(checkout), path);
      return own !== undefined && own.locked === retired.reason ? git(checkout, ['worktree', 'unlock', path]) : undefined;
    });
  }
  if (admin !== null) {
    await step('moving the stale registration back', async () => ((await lstatOrNull(admin.hold)) === null ? undefined : rename(admin.hold, admin.from)));
  }
  // The state decides, not the commands' exit codes: a step that did its change and still failed counts as done.
  const missing = await notBack(retired);
  const left = await surviving(retired);
  if (missing.length > 0 || left.length > 0) {
    const doing = failures.length > 0 ? failures.join('; while ') : 'checking the result';
    throw new RetirementError(`Restoring the old worktree and branch failed while ${doing}${missing.length > 0 ? `: ${missing.join('; ')}` : ''}.${left.length > 0 ? ` Recovery: ${left.join('; ')}.` : ''}`, false);
  }
}

// Renames held to path without replacing anything that appeared there: path is claimed first by a
// mkdir, which fails on anything at it, so the rename only replaces that empty placeholder. After a
// failed rename the placeholder is removed while still empty; something put into it stays.
async function moveBack(held: string, path: string): Promise<void> {
  await mkdir(path).catch((error: NodeJS.ErrnoException) => Promise.reject(error.code === 'EEXIST' ? new Error('the old worktree\'s path is taken; what is there was left as it is') : error));
  await rename(held, path).catch(async (error: unknown) => {
    const left = await rmdir(path).then(() => '', (failure: unknown) => `; the placeholder at ${path} was left (${message(failure)})`);
    throw new Error(`${message(error)}${left}`);
  });
}

// What restoring would overwrite: the original path or its registration (taken by anything but the
// retirement's own still-locked registration), the original branch, the stale registration's folder,
// and a branch now on the absent ref a retargeted HEAD goes back to.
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
  // The absent ref a retargeted HEAD goes back to: one created since would be attached to the old worktree.
  const absent = absentRef(retired);
  if (absent !== null && (await tipOf(checkout, absent)) !== null) {
    taken.push(`the branch ${absent} is taken, though the old worktree's HEAD was on it while it was absent`);
  }
  return taken;
}

// Drops a retirement once the new claim is recorded (under the workspace's Git lock): the held
// worktree removed (only while its registration carries the exact lock reason retirement gave it),
// then the backup branch deleted (only while it has the tip retirement recorded) and a held stale
// registration removed. Throws naming what is left.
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
