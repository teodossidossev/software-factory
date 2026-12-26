// Move a prepared job to the user's checkout as local changes, and recover interrupted moves.
// Hold the workspace's Git lock for changes. Save the job commit or checkout snapshot before
// switching branches so recovery has a copy.
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { type GitResult, runGit } from './git.js';
import type { Handover } from './jobs.js';
import { rebaseInProgress, worktreesOn } from './mr.js';
import { reviewBase } from './review-base.js';
import { TASK_DIR } from './task-file.js';
import { addWorktree, forwardBranch, isAncestor, registeredWorktrees, removeWorktree, setAside } from './worktree.js';
export { isAncestor };

export const savedRef = (ticket: string): string => `refs/factory/${ticket}`;
export const askRef = (ticket: string): string => `refs/factory/${ticket}-ask`;

// Keep Markdown headings when committing from the terminal.
const CLEANUP = 'scissors';
// Pick a character that starts no message line so the IDE keeps every line, including headings.
const COMMENT_CHARS = [';', '%', '|', '@'] as const;
// Batch path arguments to stay within the command-line limit.
const BATCH = 200;
const LS_REMOTE_TIMEOUT_MS = 20_000;

const short = (commit: string): string => commit.slice(0, 12);

// runGit disables hooks because a job can change them and hand-over runs outside the sandbox.
function git(cwd: string, args: string[], maxBytes = 1024 * 1024, timeoutMs?: number, env: Record<string, string> = {}): Promise<GitResult> {
  return runGit(cwd, args, maxBytes, timeoutMs, env);
}

function gitFailure(code: string, what: string, result: GitResult): FactoryError {
  return new FactoryError(code, `${what} failed: ${result.stderr.trim().slice(0, 500) || `exit ${String(result.code)}`}`);
}

async function gitOut(cwd: string, args: string[], code = 'handover_failed', env: Record<string, string> = {}): Promise<string> {
  const result = await git(cwd, args, 1024 * 1024, undefined, env);
  if (result.code !== 0) {
    throw gitFailure(code, `git ${args[0] === '--literal-pathspecs' ? args[1] : args[0]}`, result);
  }
  return result.stdout.toString('utf8').trim();
}

function nulList(result: GitResult): string[] {
  return result.stdout.toString('utf8').split('\0').filter((entry) => entry !== '');
}

async function nulOut(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string[]> {
  const result = await git(cwd, args, 64 * 1024 * 1024, undefined, env);
  if (result.code !== 0 || result.truncated) {
    throw gitFailure('handover_failed', `git ${args[0]}`, result);
  }
  return nulList(result);
}

// Treat path arguments literally so Git cannot expand them.
async function forPaths(cwd: string, args: string[], paths: string[], env: Record<string, string> = {}): Promise<void> {
  for (let start = 0; start < paths.length; start += BATCH) {
    await gitOut(cwd, ['--literal-pathspecs', ...args, '--', ...paths.slice(start, start + BATCH)], 'handover_failed', env);
  }
}

// Disable rename detection so the old and new paths are separate.
function changedBetween(cwd: string, from: string, to: string, filter?: string): Promise<string[]> {
  return nulOut(cwd, ['diff', '--name-only', '-z', '--no-renames', ...(filter === undefined ? [] : [`--diff-filter=${filter}`]), from, to]);
}

function untrackedFiles(cwd: string): Promise<string[]> {
  return nulOut(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).then((paths) => paths.filter((path) => !path.endsWith('/')));
}

const inTaskDir = (path: string): boolean => path === TASK_DIR || path.startsWith(`${TASK_DIR}/`);

async function gitPath(checkout: string, name: string): Promise<string> {
  return resolve(checkout, await gitOut(checkout, ['rev-parse', '--git-path', name]));
}

export function commitMessagePath(checkout: string, ticket: string): Promise<string> {
  return gitPath(checkout, `factory/${ticket}.commit-msg`);
}

// In strict mode, exit 1 with no output means an absent revision or detached HEAD.
async function lineOrNone(cwd: string, args: string[], strict: boolean): Promise<string | undefined> {
  const result = await git(cwd, args);
  const line = result.stdout.toString('utf8').trim();
  const none = result.code === 1 && line === '' && result.stderr.trim() === '';
  if (strict && !none && (result.code !== 0 || line === '')) {
    throw gitFailure('handover_failed', `git ${args[0]}`, result);
  }
  return result.code === 0 && line !== '' ? line : undefined;
}

const currentRef = (checkout: string, strict = false): Promise<string | undefined> => lineOrNone(checkout, ['symbolic-ref', '-q', 'HEAD'], strict);

const revParse = (cwd: string, rev: string, strict = false): Promise<string | undefined> => lineOrNone(cwd, ['rev-parse', '--verify', '--quiet', rev], strict);

// Includes dangling symbolic links.
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch { // missing or unreadable: treat the path as absent
    return false;
  }
}

async function operationInProgress(checkout: string): Promise<string | undefined> {
  for (const [name, what] of [['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert']] as const) {
    if (await pathExists(await gitPath(checkout, name))) {
      return what;
    }
  }
  return undefined;
}

async function checkNotBusy(checkout: string, ticket: string): Promise<void> {
  const busy = await operationInProgress(checkout);
  if (busy !== undefined) {
    throw new FactoryError('checkout_busy', `${ticket}: ${busy} is in progress in your checkout; finish or abort it first.`);
  }
}

// Check ignored files and parent components too. A symlink in a parent blocks the path.
async function inTheWay(checkout: string, paths: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join('/');
      let info;
      try {
        info = await lstat(join(checkout, prefix));
      } catch { // missing or unreadable prefix: stop checking this path
        break;
      }
      if (depth === parts.length || !info.isDirectory()) {
        found.push(prefix);
        break;
      }
    }
  }
  return [...new Set(found)];
}

const someOf = (paths: string[]): string => paths.slice(0, 20).join(', ') + (paths.length > 20 ? `, and ${paths.length - 20} more` : '');

const wayMessage = (paths: string[]): string => `These files in your checkout are in the way: ${someOf(paths)}.`;

async function localConfig(checkout: string, key: string): Promise<string | null> {
  const result = await git(checkout, ['config', '--local', '--get', key]);
  return result.code === 0 ? result.stdout.toString('utf8').replace(/\n$/, '') : null;
}

export function commentCharFor(message: string): string | undefined {
  const lines = message.split('\n');
  return COMMENT_CHARS.find((char) => !lines.some((line) => line.startsWith(char)));
}

// Restore only settings that retain the factory's value, so user changes survive.
export async function restoreConfig(checkout: string, ticket: string, handover: Pick<Handover, 'template' | 'cleanup' | 'comment_char'>): Promise<void> {
  const template = await commitMessagePath(checkout, ticket);
  const settings: [string, string, string | null][] = [['commit.template', template, handover.template], ['commit.cleanup', CLEANUP, handover.cleanup]];
  if (handover.comment_char !== undefined) {
    settings.push(['core.commentChar', handover.comment_char.set, handover.comment_char.previous]);
  }
  for (const [key, factory, remembered] of settings) {
    if ((await localConfig(checkout, key)) !== factory) {
      continue;
    }
    await gitOut(checkout, remembered === null ? ['config', '--local', '--unset', key] : ['config', '--local', key, remembered]);
  }
}

// Use discard only after saving the checkout. Leave submodule worktrees alone.
function switchArgs(previous: Handover['previous'], discard = false): string[] {
  const force = discard ? ['--discard-changes', '--no-recurse-submodules'] : [];
  return 'branch' in previous ? ['switch', '-q', ...force, previous.branch] : ['switch', '-q', ...force, '--detach', previous.commit];
}

async function liveWorktree(checkout: string, path: string | null): Promise<boolean> {
  return path !== null && (await pathExists(path)) && (await registeredWorktrees(checkout)).includes(path);
}

// A detached worktree may need its branch reattached before a turn.
// Leave missing worktrees and rebases for the caller to handle.
export async function checkBranchFree(checkout: string, worktree: string | null, branch: string, ticket: string): Promise<void> {
  if (!(await branchFree(checkout, worktree, branch, ticket))) {
    await switchBack(worktree!, branch, ticket);
  }
}

// False means a detached worktree needs reattaching. A conflicting checkout throws.
export async function branchFree(checkout: string, worktree: string | null, branch: string, ticket: string): Promise<boolean> {
  const refuse = (why: string): FactoryError => new FactoryError('branch_in_checkout', `${ticket}: ${why}; the Implementer does not work on the job until the branch is back in its worktree. Switch your checkout to another branch (your changes on ${branch} are yours to commit or move), then try again.`);
  if ((await currentRef(checkout)) === `refs/heads/${branch}`) {
    throw refuse(`the branch ${branch} is checked out in your checkout`);
  }
  if (worktree === null || !(await liveWorktree(checkout, worktree))) {
    return true;
  }
  const ref = await currentRef(worktree);
  if (ref !== undefined && ref !== `refs/heads/${branch}`) {
    throw refuse(`the job's worktree is on ${ref.replace(/^refs\/heads\//, '')}, not on ${branch}`);
  }
  return ref !== undefined || (await rebaseInProgress(worktree));
}

// If the detached worktree is at the saved commit, try to fast-forward its branch there
// before switching so Git cannot replace the job's files with the files at the base.
async function switchBack(worktree: string, branch: string, ticket: string): Promise<void> {
  const at = await revParse(worktree, 'HEAD', true);
  const cutOff = at !== undefined && at === (await revParse(worktree, savedRef(ticket), true));
  const refused = (cutOff ? await forwardBranch(worktree, branch, at) : undefined)
    ?? await git(worktree, ['switch', '-q', branch]).then(({ code, stderr }) => (code === 0 ? undefined : stderr.trim()));
  if (refused !== undefined) {
    throw new FactoryError('branch_in_checkout', `${ticket}: the job's worktree could not be put back on ${branch} (${refused.slice(0, 300)}); the Implementer does not work on the job until it is. Fix it in the worktree (sf status shows its path), then try again.`);
  }
}

export async function attachWorktree(checkout: string, path: string, branch: string): Promise<void> {
  if (await liveWorktree(checkout, path)) {
    await gitOut(path, ['switch', '-q', branch]);
    return;
  }
  await removeWorktree(checkout, path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await addWorktree(checkout, path, branch, { create: false });
}

export interface HandOverInput {
  checkout: string;
  // Null when there is no job worktree.
  worktree: string | null;
  ticket: string;
  branch: string;
  // The job's prepared_commit and base_commit.
  saved: string;
  base: string;
  // Expected branch tip. A run with design proof must use its prepared commit.
  tip: string;
  message: string;
  at: string;
  // Persist step handing_over before changing either checkout. Recovery needs the previous
  // branch, untracked paths and settings recorded here to restore the checkout.
  record: (handover: Handover) => Promise<void>;
}

export interface HandedOver {
  handover: Handover;
  // Keep the detached worktree's path when removal fails.
  removeFailure?: string;
}

// A failed checkout switch or verification triggers an undo. A failed undo leaves the saved ref
// for recovery and reports handover_interrupted.
export async function handOver(input: HandOverInput): Promise<HandedOver> {
  const { checkout, ticket, branch, saved, base, tip } = input;
  if ((await gitOut(checkout, ['status', '--porcelain', '--untracked-files=no'])) !== '') {
    throw new FactoryError('checkout_dirty', `${ticket}: ready, but your checkout has changes; hand it over when you are ready`);
  }
  await checkNotBusy(checkout, ticket);
  if ((await currentRef(checkout)) === `refs/heads/${branch}`) {
    throw new FactoryError('handover_refused', `Your checkout is on ${branch} already; switch to another branch, then hand it over.`);
  }
  // Git switch can overwrite ignored files where the job adds a path.
  const blocked = await inTheWay(checkout, await changedBetween(checkout, 'HEAD', saved, 'A'));
  if (blocked.length > 0) {
    throw new FactoryError('handover_refused', wayMessage(blocked));
  }
  // Save the prepared commit before moving the branch.
  await gitOut(checkout, ['update-ref', savedRef(ticket), saved]);
  const ref = await currentRef(checkout);
  const previous: Handover['previous'] = ref !== undefined && ref.startsWith('refs/heads/')
    ? { branch: ref.slice('refs/heads/'.length) }
    : { commit: await gitOut(checkout, ['rev-parse', 'HEAD']) };
  const commentChar = commentCharFor(input.message);
  const handover: Handover = {
    branch, saved, base, previous, untracked: await untrackedFiles(checkout),
    template: await localConfig(checkout, 'commit.template'), cleanup: await localConfig(checkout, 'commit.cleanup'),
    ...(commentChar === undefined ? {} : { comment_char: { previous: await localConfig(checkout, 'core.commentChar'), set: commentChar } }),
    at: input.at, checked_at: null, step: 'handing_over',
  };
  await input.record(handover);
  const worktree = (await liveWorktree(checkout, input.worktree)) ? input.worktree : null;
  if (worktree !== null) {
    await gitOut(worktree, ['switch', '-q', '--detach']);
  }
  const reattach = async (): Promise<void> => {
    if (worktree !== null) {
      await gitOut(worktree, ['switch', '-q', branch]);
    }
  };
  // Switch by commit ID so a concurrent branch update cannot change the files we check out.
  const holder = (await worktreesOn(checkout, branch))[0];
  const switched = holder === undefined ? await git(checkout, ['switch', '-q', '--detach', tip]) : undefined;
  if (switched?.code !== 0) {
    await undo(ticket, branch, reattach, async () => undefined);
    throw new FactoryError('handover_refused', switched === undefined ? `${branch} is checked out in ${holder}.` : switched.stderr.trim().slice(0, 1000) || `git switch ${branch} failed.`);
  }
  // Require the expected old tip in both updates to preserve concurrent commits.
  const own = `refs/heads/${branch}`;
  let moved = false;
  const back = async (): Promise<void> => {
    if (moved) {
      await gitOut(checkout, ['update-ref', '-m', 'hand-over undone', own, tip, base]);
      await gitOut(checkout, ['reset', '-q', tip, '--', '.']);
    }
    await gitOut(checkout, switchArgs(previous));
  };
  try {
    const based = await git(checkout, ['update-ref', '-m', 'hand-over', own, base, tip]);
    if (based.code !== 0) {
      throw new FactoryError('handover_refused', `${ticket}: ${branch} does not hold ${short(tip)}, the commit to hand over, any more (${based.stderr.trim().slice(0, 300)}); its commit was left there.`);
    }
    moved = true;
    await gitOut(checkout, ['symbolic-ref', '-m', `checkout: moving from ${'branch' in previous ? previous.branch : previous.commit} to ${branch}`, 'HEAD', own]);
    // Reset the index to the base so the prepared files stay as local changes.
    await gitOut(checkout, ['reset', '-q', base, '--', '.']);
    // Stage new files in full. An intent-to-add entry makes git stash fail.
    await forPaths(checkout, ['add'], await changedBetween(checkout, base, saved, 'A'));
    if ((await revParse(checkout, 'HEAD')) !== base) {
      throw new FactoryError('handover_mismatch', `${ticket}: ${branch} changed during the hand-over.`);
    }
    const same = await git(checkout, ['diff', '--quiet', saved]);
    if (same.code !== 0) {
      const files = (await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', saved])).slice(0, 20);
      throw new FactoryError('handover_mismatch', `${ticket}: after the hand-over your checkout did not hold the job's commit ${short(saved)} (${files.join(', ')}); it was put back.`);
    }
    const messagePath = await commitMessagePath(checkout, ticket);
    await mkdir(dirname(messagePath), { recursive: true });
    await writeFile(messagePath, input.message);
    await gitOut(checkout, ['config', '--local', 'commit.template', messagePath]);
    await gitOut(checkout, ['config', '--local', 'commit.cleanup', CLEANUP]);
    if (handover.comment_char !== undefined) {
      await gitOut(checkout, ['config', '--local', 'core.commentChar', handover.comment_char.set]);
    }
  } catch (error) {
    await undo(ticket, branch, reattach, async () => {
      await back();
      await restoreConfig(checkout, ticket, handover);
    });
    throw error;
  }
  const removeFailure = worktree === null ? undefined : await removeWorktree(checkout, worktree);
  return { handover: { ...handover, step: null }, ...(removeFailure !== undefined ? { removeFailure } : {}) };
}

// Restore the checkout first so its branch is free before reattaching the worktree.
async function undo(ticket: string, branch: string, reattach: () => Promise<void>, checkoutBack: () => Promise<void>): Promise<void> {
  try {
    await checkoutBack();
    await reattach();
  } catch (error) {
    throw new FactoryError('handover_interrupted', `${ticket}: the hand-over failed and could not be undone (${(error as Error).message.slice(0, 300)}). The branch ${branch} may still be checked out in your checkout; the job's commit is saved as ${savedRef(ticket)}; the job's worktree may be detached.`);
  }
}

// Undo from the previous checkout, the job branch, or detached HEAD at the saved commit.
// Before switching back, require the saved tree and the branch at its base or saved commit.
// Return false if the switch could overwrite unsaved paths or the update or switch fails.
export async function undoHandover(checkout: string, worktree: string, ticket: string, handover: Handover): Promise<boolean> {
  const ref = await currentRef(checkout);
  const { saved, base } = handover;
  if (ref === `refs/heads/${handover.branch}` || (ref === undefined && (await revParse(checkout, 'HEAD')) === saved)) {
    const tree = await snapshotTree(checkout, ticket, handover.untracked);
    const tip = await revParse(checkout, `refs/heads/${handover.branch}`);
    if (tip === undefined || ![saved, base].includes(tip) || tree !== (await gitOut(checkout, ['rev-parse', `${saved}^{tree}`])) || (await blockedSwitchBack(checkout, tree, handover)).length > 0) {
      return false;
    }
    if ((await git(checkout, ['update-ref', '-m', 'hand-over undone', `refs/heads/${handover.branch}`, saved, tip])).code !== 0) {
      return false;
    }
    await gitOut(checkout, ['reset', '-q', saved, '--', '.']);
    if ((await git(checkout, switchArgs(handover.previous))).code !== 0) {
      return false;
    }
  } else {
    const onPrevious = 'branch' in handover.previous
      ? ref === `refs/heads/${handover.previous.branch}`
      : ref === undefined && (await revParse(checkout, 'HEAD')) === handover.previous.commit;
    if (!onPrevious || (await forwardBranch(checkout, handover.branch, saved)) !== undefined) {
      return false;
    }
  }
  await restoreConfig(checkout, ticket, handover);
  await attachWorktree(checkout, worktree, handover.branch);
  return true;
}

async function withIndex<T>(checkout: string, ticket: string, work: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
  const index = await gitPath(checkout, `factory/${ticket}.snapshot-index`);
  await mkdir(dirname(index), { recursive: true });
  await rm(index, { force: true });
  return work({ GIT_INDEX_FILE: index }).finally(() => rm(index, { force: true }));
}

// Snapshot working-tree contents, including ignored files tracked by the real index.
// Exclude untracked Task files. In Ask for changes, include previously excluded files that are
// tracked, because switching back can remove them.
function snapshotTree(checkout: string, ticket: string, exclude: string[], ask = false): Promise<string> {
  return withIndex(checkout, ticket, async (env) => {
    const own = new Set(await nulOut(checkout, ['ls-files', '-z']));
    await gitOut(checkout, ['read-tree', 'HEAD'], 'handover_failed', env);
    await gitOut(checkout, ['add', '-A'], 'handover_failed', env);
    const staged = new Set(await nulOut(checkout, ['ls-files', '-z'], env));
    const missing: string[] = [];
    for (const path of own) {
      if (!staged.has(path) && (await pathExists(join(checkout, path)))) {
        missing.push(path);
      }
    }
    await forPaths(checkout, ['add', '-f'], missing, env);
    const left = [...new Set([...exclude.filter((path) => !ask || !own.has(path)), ...(await untrackedFiles(checkout)).filter(inTaskDir)])];
    await forPaths(checkout, ['rm', '--cached', '-q', '--ignore-unmatch'], left, env);
    return gitOut(checkout, ['write-tree'], 'handover_failed', env);
  });
}

// A switch can replace every file in a directory with a file. Git leaves a submodule directory.
async function filesAt(checkout: string, path: string, submodule: boolean): Promise<string[]> {
  const inside = !(await lstat(join(checkout, path))).isDirectory() ? undefined
    : submodule ? [] : await readdir(join(checkout, path), { withFileTypes: true, recursive: true }).catch(() => undefined);
  return inside?.filter((entry) => !entry.isDirectory()).map((entry) => relative(checkout, join(entry.parentPath, entry.name))) ?? [path];
}

// Find files the switch back would overwrite that the snapshot does not contain.
async function blockedSwitchBack(checkout: string, tree: string, { previous }: Handover, strict = false): Promise<string[]> {
  const target = 'branch' in previous ? `refs/heads/${previous.branch}` : previous.commit;
  if ((await revParse(checkout, `${target}^{commit}`, strict)) === undefined) {
    return [];
  }
  const written = await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=dirty', '--diff-filter=a', target]);
  const submodules = new Set((await nulOut(checkout, ['ls-tree', '-r', '-z', target])).filter((entry) => entry.startsWith('160000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1)));
  const saved = new Set(await nulOut(checkout, ['ls-tree', '-r', '--name-only', '-z', tree]));
  const files = await Promise.all((await inTheWay(checkout, written)).map((path) => filesAt(checkout, path, submodules.has(path))));
  return files.flat().filter((file) => !saved.has(file));
}

async function checkSwitchBack(checkout: string, tree: string, handover: Handover, strict = false): Promise<void> {
  const blocked = await blockedSwitchBack(checkout, tree, handover, strict);
  if (blocked.length > 0) {
    throw new FactoryError('handover_refused', `${wayMessage(blocked)} The switch back would overwrite them; move them first.`);
  }
}

export interface AskInput {
  checkout: string;
  worktree: string;
  ticket: string;
  handover: Handover;
  target: string;
  // Persist step asking with the snapshot before switching back.
  record: (handover: Handover) => Promise<void>;
}

export interface Asked {
  snapshot: string;
  // Untracked files kept because they are missing from the snapshot or differ from it.
  kept: string[];
  // Use this as the job's base_commit.
  base: string;
}

// Save the snapshot and check for concurrent edits before recording step asking.
// If the check fails, the ask ref remains available.
export async function askForChanges(input: AskInput): Promise<Asked> {
  const { checkout, ticket, handover, target } = input;
  if ((await currentRef(checkout)) !== `refs/heads/${handover.branch}`) {
    throw new FactoryError('checkout_moved', `Your checkout is not on ${handover.branch}; switch back to it, or use Take it back.`);
  }
  await checkNotBusy(checkout, ticket);
  const tip = await gitOut(checkout, ['rev-parse', 'HEAD']);
  const tree = await snapshotTree(checkout, ticket, handover.untracked, true);
  await checkSwitchBack(checkout, tree, handover);
  const snapshot = await saveAsk(checkout, ticket, tree, tip, false);
  if ((await snapshotTree(checkout, ticket, handover.untracked, true)) !== tree) {
    throw new FactoryError('checkout_changing', 'A file in your checkout changed during Ask for changes; try again.');
  }
  const asking: Handover = { ...handover, step: 'asking', snapshot };
  await input.record(asking);
  return finishAsk(checkout, input.worktree, ticket, asking, target);
}

// Mark the snapshot before switching back so recovery uses it and preserves later edits.
const GIVEN_BACK = ', given back';

async function saveAsk(checkout: string, ticket: string, tree: string, tip: string, given: boolean): Promise<string> {
  const snapshot = await gitOut(checkout, ['commit-tree', tree, '-p', tip, '-m', `${ticket}: your checkout at Ask for changes${given ? GIVEN_BACK : ''}`]);
  await gitOut(checkout, ['update-ref', askRef(ticket), snapshot]);
  return snapshot;
}

// Count only paths present in the tree. A missing path has no file to preserve.
async function unsavedIn(cwd: string, tree: string, [a, b]: [string, string]): Promise<string[]> {
  const beyond = (commit: string): Promise<string[]> => changedBetween(cwd, `${commit}^{tree}`, tree, 'd');
  const other = new Set(await beyond(b));
  return (await beyond(a)).filter((path) => other.has(path));
}

// Allow the base or a branch tip already in the snapshot's history.
// If on the branch, protect files that differ from both HEAD and the snapshot.
async function checkNothingLater(checkout: string, ticket: string, handover: Handover, snapshot: string, onBranch: boolean): Promise<void> {
  const { branch, base } = handover;
  const head = await revParse(checkout, `refs/heads/${branch}`, true);
  if (head !== undefined && head !== base && !(await isAncestor(checkout, head, snapshot))) {
    const tip = await gitOut(checkout, ['rev-parse', `${snapshot}^`]);
    throw new FactoryError('handover_refused', `${branch} has the commit ${short(head)}, made after your checkout was saved. ${onBranch ? `Keep it on a branch of your own (git branch <name>), then git reset --keep ${short(tip)}` : `Switch your checkout to ${branch} to go on`}.`);
  }
  if (!onBranch) {
    return;
  }
  await checkNotBusy(checkout, ticket);
  const tree = await snapshotTree(checkout, ticket, handover.untracked, true);
  const later = await unsavedIn(checkout, tree, [snapshot, 'HEAD']);
  if (later.length > 0) {
    throw new FactoryError('handover_refused', `Your checkout is on ${branch} and has changes made after it was saved. Stash them (git stash -u) or commit them on a branch of your own: ${someOf(later)}.`);
  }
  await checkSwitchBack(checkout, tree, handover, true);
}

// Refuse to switch a checkout that moved onto the job's branch during recovery.
// Only clean up untracked paths found both before and after the switch.
async function giveBack(checkout: string, ticket: string, handover: Handover, snapshot: string, onBranch: boolean): Promise<string[]> {
  const own = new Set(handover.untracked);
  const before = new Set((await untrackedFiles(checkout)).filter((path) => !own.has(path) && !inTaskDir(path)));
  if (onBranch) {
    await checkNothingLater(checkout, ticket, handover, snapshot, true);
  }
  if ((await currentRef(checkout, true)) === `refs/heads/${handover.branch}`) {
    if (!onBranch) {
      throw new FactoryError('handover_failed', `${ticket}: your checkout was switched to ${handover.branch} during Ask for changes.`);
    }
    const switched = await git(checkout, switchArgs(handover.previous, true));
    if (switched.code !== 0) {
      throw new FactoryError('handover_failed', `${ticket}: the switch back failed (${switched.stderr.trim().slice(0, 500)}); your checkout is saved as ${askRef(ticket)}.`);
    }
  }
  // Compare each file with the snapshot just before removal so edits during the switch survive.
  return withIndex(checkout, ticket, async (env) => {
    await gitOut(checkout, ['read-tree', snapshot], 'handover_failed', env);
    const saved = new Set(await nulOut(checkout, ['ls-files', '-z'], env));
    const kept: string[] = [];
    for (const path of (await untrackedFiles(checkout)).filter((each) => before.has(each))) {
      // An empty Git diff alone also matches files absent from the snapshot.
      if (saved.has(path) && (await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', '--', path], { ...env, GIT_LITERAL_PATHSPECS: '1' })).length === 0) {
        await rm(join(checkout, path), { force: true });
      } else {
        kept.push(path);
      }
    }
    return kept;
  });
}

// Reset to reviewBase so upstream commits from a user rebase stay out of the patch.
// A retry may find the branch reset to the base. Only replace the recorded base or a tip
// already in the saved history so unrelated commits survive.
// If the worktree needs rebuilding and has no unsaved changes, move it aside whole.
async function worktreeAtSnapshot(checkout: string, worktree: string, ticket: string, handover: Handover, snapshot: string, tip: string, target: string): Promise<string> {
  const listed = await nulOut(checkout, ['worktree', 'list', '--porcelain', '-z']);
  const unread = (error: Error): never => { throw new FactoryError('handover_failed', `${ticket}: the job's worktree ${worktree} cannot be read: ${error.message}`); };
  const live = (await pathExists(worktree)) && (listed.includes(`worktree ${worktree}`) || listed.includes(`worktree ${await realpath(worktree).catch(unread)}`));
  const base = await reviewBase(checkout, { recorded: handover.base, tip, target });
  const ref = `refs/heads/${handover.branch}`;
  const tree = live ? await snapshotTree(worktree, ticket, []) : undefined;
  if (tree === undefined || tree !== (await revParse(checkout, `${snapshot}^{tree}`, true)) || (await currentRef(worktree, true)) !== ref) {
    const unsaved = tree === undefined ? [] : await unsavedIn(checkout, tree, [snapshot, handover.saved]);
    if (unsaved.length > 0) {
      throw new FactoryError('handover_failed', `${ticket}: the job's worktree ${worktree} has changes that are saved nowhere. Move these files out of it: ${someOf(unsaved)}.`);
    }
    const aside = await setAside(checkout, worktree).catch((error: Error): never => { console.error(error.message); throw new FactoryError('handover_failed', `${ticket}: the job's worktree ${worktree} could not be moved aside: ${error.message}`); });
    if (aside !== undefined) {
      console.error(`${ticket}: the job's worktree is made again; what stood there was moved to ${aside}, which the factory does not delete.`);
    }
    const at = await revParse(checkout, ref, true);
    if (at !== snapshot) {
      const known = at !== undefined && (at === handover.base || (await isAncestor(checkout, at, tip)));
      await gitOut(checkout, ['update-ref', ref, snapshot, known ? at : tip]);
    }
    await mkdir(dirname(worktree), { recursive: true, mode: 0o700 });
    await addWorktree(checkout, worktree, handover.branch, { create: false });
  }
  await gitOut(worktree, ['reset', '-q', '--mixed', base]);
  return base;
}

// Prefer the ask ref because a crash may leave it ahead of the job record.
// While on the job's branch, refresh the snapshot until GIVEN_BACK marks it ready for the switch.
// After that, protect later edits and keep the marked snapshot.
export async function finishAsk(checkout: string, worktree: string, ticket: string, handover: Handover, target: string): Promise<Asked> {
  let snapshot = (await revParse(checkout, askRef(ticket), true)) ?? handover.snapshot;
  if (snapshot === undefined) {
    throw new FactoryError('handover_failed', `${ticket}: the snapshot of Ask for changes is missing.`);
  }
  let tip = await gitOut(checkout, ['rev-parse', `${snapshot}^`]);
  const given = (await subjectOf(checkout, snapshot)).endsWith(GIVEN_BACK);
  const onBranch = (await currentRef(checkout, true)) === `refs/heads/${handover.branch}`;
  if (!onBranch) {
    await checkNothingLater(checkout, ticket, handover, snapshot, false);
  } else if (!given) {
    await checkNotBusy(checkout, ticket);
    const head = await gitOut(checkout, ['rev-parse', 'HEAD']);
    const tree = await snapshotTree(checkout, ticket, handover.untracked, true);
    if (head !== tip || tree !== (await gitOut(checkout, ['rev-parse', `${snapshot}^{tree}`]))) {
      tip = head;
      snapshot = await saveAsk(checkout, ticket, tree, tip, false);
    }
    await checkSwitchBack(checkout, tree, handover, true);
  }
  if (!given) {
    snapshot = await saveAsk(checkout, ticket, `${snapshot}^{tree}`, tip, true);
  }
  const kept = await giveBack(checkout, ticket, handover, snapshot, onBranch);
  const base = await worktreeAtSnapshot(checkout, worktree, ticket, handover, snapshot, tip, target);
  await restoreConfig(checkout, ticket, handover);
  return { snapshot, kept, base };
}

// Take it back only when the branch is at the base and the snapshot matches the saved commit.
// If the switch fails, reset to the base and stage the added files again.
export async function takeBack(checkout: string, worktree: string, ticket: string, handover: Handover): Promise<void> {
  const { branch, base, saved } = handover;
  const changed = (what: string): FactoryError => new FactoryError('takeback_changed', `Your checkout changed since the hand-over: ${what}. Use Ask for changes to send your edits to the job, or undo them.`);
  if ((await currentRef(checkout)) !== `refs/heads/${branch}`) {
    throw changed(`it is not on ${branch}`);
  }
  const tip = await revParse(checkout, `refs/heads/${branch}`);
  if (tip !== base) {
    throw changed(`${branch} is at ${short(tip ?? '')}, not at the base ${short(base)}`);
  }
  await checkNotBusy(checkout, ticket);
  const tree = await snapshotTree(checkout, ticket, handover.untracked);
  await checkSwitchBack(checkout, tree, handover);
  const files = await changedBetween(checkout, `${saved}^{tree}`, tree);
  if (files.length > 0) {
    throw changed(someOf(files));
  }
  // Reset the index to the saved commit so Git sees a clean tree when switching back.
  await gitOut(checkout, ['reset', '-q', '--mixed', saved]);
  const switched = await git(checkout, switchArgs(handover.previous));
  if (switched.code !== 0) {
    await gitOut(checkout, ['reset', '-q', '--mixed', base]);
    await forPaths(checkout, ['add'], await changedBetween(checkout, base, saved, 'A'));
    throw new FactoryError('takeback_switch_failed', `Your checkout could not switch back (${switched.stderr.trim().slice(0, 500)}); it is on ${branch} as before.`);
  }
  await restoreConfig(checkout, ticket, handover);
  await attachWorktree(checkout, worktree, branch);
}

// A mixed reset after push leaves only changes beyond the pushed commit in Local Changes.
// Return undefined when the checkout or branch tip has moved.
export async function settleAfterPush(checkout: string, handover: Handover): Promise<number | undefined> {
  const { branch, base, saved } = handover;
  if ((await currentRef(checkout)) !== `refs/heads/${branch}` || (await revParse(checkout, `refs/heads/${branch}`)) !== base) {
    return undefined;
  }
  await gitOut(checkout, ['reset', '-q', '--mixed', saved]);
  return uncommittedCount(checkout, handover);
}

export async function uncommittedCount(checkout: string, handover: Handover): Promise<number> {
  const own = new Set(handover.untracked);
  const tracked = await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', 'HEAD']);
  const untracked = (await untrackedFiles(checkout)).filter((path) => !own.has(path) && !inTaskDir(path));
  return new Set([...tracked, ...untracked]).size;
}

export function subjectOf(cwd: string, commit: string): Promise<string> {
  return gitOut(cwd, ['log', '-1', '--format=%s', commit]);
}

// 'pushed' requires a commit known locally that descends from the base.
export type RemoteBranch =
  | { kind: 'missing' }
  | { kind: 'at_base' }
  | { kind: 'pushed'; commit: string; same_tree: boolean } // Matches the saved job's tree.
  | { kind: 'unknown'; commit: string }
  | { kind: 'unrelated'; commit: string };

export async function remoteBranch(checkout: string, ticket: string, handover: Handover, branch = handover.branch): Promise<RemoteBranch> {
  const ref = `refs/heads/${branch}`;
  const result = await git(checkout, ['ls-remote', 'origin', ref], 64 * 1024, LS_REMOTE_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new FactoryError('push_check_failed', result.code === null ? `origin did not answer within ${LS_REMOTE_TIMEOUT_MS / 1000} s.` : `git ls-remote origin failed: ${result.stderr.trim().slice(0, 300)}`);
  }
  const line = result.stdout.toString('utf8').split('\n').find((entry) => entry.endsWith(`\t${ref}`));
  const commit = line?.split('\t')[0];
  if (commit === undefined || !/^[0-9a-f]{40,64}$/.test(commit)) {
    return { kind: 'missing' };
  }
  if (commit === handover.base) {
    return { kind: 'at_base' };
  }
  if ((await git(checkout, ['cat-file', '-e', `${commit}^{commit}`])).code !== 0) {
    return { kind: 'unknown', commit };
  }
  if (!(await isAncestor(checkout, handover.base, commit))) {
    return { kind: 'unrelated', commit };
  }
  const same = await git(checkout, ['diff', '--quiet', savedRef(ticket), commit]);
  return { kind: 'pushed', commit, same_tree: same.code === 0 };
}
