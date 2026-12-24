// The hand-over of a finished job to the workspace's checkout: the job's branch checked out
// there at its base B with the job's changes as Local Changes, the commit message prefilled; and the
// way back: Ask for changes (a snapshot of the checkout goes back into the job's worktree and the
// checkout gives the branch back), Take it back (only while the checkout is as the factory left it),
// the push check for the user's own push, and the repair of a step cut off. Only Git and the
// checkout's files; the Execution keeps the job record and calls these under the workspace's Git
// lock. Nothing here deletes or overwrites a file of the checkout that is not either unchanged since the factory
// wrote it or saved in a ref first; a refusal leaves it as it is. Ask for changes moves a worktree it makes again aside.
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

// The saved refs of a ticket: the job's commit, and the checkout at Ask for changes.
export const savedRef = (ticket: string): string => `refs/factory/${ticket}`;
export const askRef = (ticket: string): string => `refs/factory/${ticket}-ask`;

// The factory's value of commit.cleanup while a job is handed over: a commit made from the command
// line keeps the # headings of the MR text.
const CLEANUP = 'scissors';
// The characters the factory may make the checkout's core.commentChar while a job is handed over,
// in order of preference: an IDE that drops the lines starting with the comment character (# by
// default) keeps the # headings of the MR text then.
const COMMENT_CHARS = [';', '%', '|', '@'] as const;
// Paths per Git call, so a long list never exceeds the argument limit.
const BATCH = 200;
// How long origin may take to say where the branch is.
const LS_REMOTE_TIMEOUT_MS = 20_000;

// A commit as the 12 characters messages show.
const short = (commit: string): string => commit.slice(0, 12);

// Every Git call of the hand-over runs without the repository's hooks: a job's branch may change a
// versioned hooks directory, and these calls run outside the sandbox. runGit (git.ts) switches
// them off for every factory Git call.
function git(cwd: string, args: string[], maxBytes = 1024 * 1024, timeoutMs?: number, env: Record<string, string> = {}): Promise<GitResult> {
  return runGit(cwd, args, maxBytes, timeoutMs, env);
}

// A failed Git call as a FactoryError with Git's text.
function gitFailure(code: string, what: string, result: GitResult): FactoryError {
  return new FactoryError(code, `${what} failed: ${result.stderr.trim().slice(0, 500) || `exit ${String(result.code)}`}`);
}

// Runs Git and returns its trimmed stdout; a failure throws code with Git's text.
async function gitOut(cwd: string, args: string[], code = 'handover_failed', env: Record<string, string> = {}): Promise<string> {
  const result = await git(cwd, args, 1024 * 1024, undefined, env);
  if (result.code !== 0) {
    throw gitFailure(code, `git ${args[0] === '--literal-pathspecs' ? args[1] : args[0]}`, result);
  }
  return result.stdout.toString('utf8').trim();
}

// NUL-separated output as a list, without empty entries.
function nulList(result: GitResult): string[] {
  return result.stdout.toString('utf8').split('\0').filter((entry) => entry !== '');
}

// Runs Git and returns its NUL-separated output as a list; a failure or a cut output throws.
async function nulOut(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string[]> {
  const result = await git(cwd, args, 64 * 1024 * 1024, undefined, env);
  if (result.code !== 0 || result.truncated) {
    throw gitFailure('handover_failed', `git ${args[0]}`, result);
  }
  return nulList(result);
}

// Runs Git once per batch of paths, as literal paths (no glob).
async function forPaths(cwd: string, args: string[], paths: string[], env: Record<string, string> = {}): Promise<void> {
  for (let start = 0; start < paths.length; start += BATCH) {
    await gitOut(cwd, ['--literal-pathspecs', ...args, '--', ...paths.slice(start, start + BATCH)], 'handover_failed', env);
  }
}

// The paths that differ between two trees, without rename detection. filter: Git's --diff-filter (A: those only to has).
function changedBetween(cwd: string, from: string, to: string, filter?: string): Promise<string[]> {
  return nulOut(cwd, ['diff', '--name-only', '-z', '--no-renames', ...(filter === undefined ? [] : [`--diff-filter=${filter}`]), from, to]);
}

// The checkout's untracked files that are not ignored.
function untrackedFiles(cwd: string): Promise<string[]> {
  return nulOut(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).then((paths) => paths.filter((path) => !path.endsWith('/')));
}

// Whether a path is in the Task directory, which the hand-over never puts into a job or deletes.
const inTaskDir = (path: string): boolean => path === TASK_DIR || path.startsWith(`${TASK_DIR}/`);

// The absolute path of a file in the checkout's Git directory.
async function gitPath(checkout: string, name: string): Promise<string> {
  return resolve(checkout, await gitOut(checkout, ['rev-parse', '--git-path', name]));
}

// The prefilled commit message of the ticket's handed-over branch: .git/factory/<ticket>.commit-msg.
export function commitMessagePath(checkout: string, ticket: string): Promise<string> {
  return gitPath(checkout, `factory/${ticket}.commit-msg`);
}

// The line of a quiet Git read, or undefined without one. strict (finishAsk and its steps, switchBack): only Git's own
// "none" is undefined, exit code 1 without output; any other failure is no answer (handover_failed).
async function lineOrNone(cwd: string, args: string[], strict: boolean): Promise<string | undefined> {
  const result = await git(cwd, args);
  const line = result.stdout.toString('utf8').trim();
  const none = result.code === 1 && line === '' && result.stderr.trim() === '';
  if (strict && !none && (result.code !== 0 || line === '')) {
    throw gitFailure('handover_failed', `git ${args[0]}`, result);
  }
  return result.code === 0 && line !== '' ? line : undefined;
}

// The checkout's current branch (refs/heads/<name>), or undefined when HEAD is detached.
const currentRef = (checkout: string, strict = false): Promise<string | undefined> => lineOrNone(checkout, ['symbolic-ref', '-q', 'HEAD'], strict);

// The commit a revision names, or undefined.
const revParse = (cwd: string, rev: string, strict = false): Promise<string | undefined> => lineOrNone(cwd, ['rev-parse', '--verify', '--quiet', rev], strict);

// Whether anything (a symbolic link too) exists at path.
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch { // lstat fails: nothing exists there
    return false;
  }
}

// What a rebase, merge, cherry-pick or revert in progress in the checkout is, or undefined.
async function operationInProgress(checkout: string): Promise<string | undefined> {
  for (const [name, what] of [['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase'], ['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert']] as const) {
    if (await pathExists(await gitPath(checkout, name))) {
      return what;
    }
  }
  return undefined;
}

// checkout_busy while a rebase, merge, cherry-pick or revert is in progress in the checkout.
async function checkNotBusy(checkout: string, ticket: string): Promise<void> {
  const busy = await operationInProgress(checkout);
  if (busy !== undefined) {
    throw new FactoryError('checkout_busy', `${ticket}: ${busy} is in progress in your checkout; finish or abort it first.`);
  }
}

// The paths of the list at which anything exists in the checkout (ignored or not), or whose parent
// directory is a file or a symbolic link there.
async function inTheWay(checkout: string, paths: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join('/');
      let info;
      try {
        info = await lstat(join(checkout, prefix));
      } catch { // nothing at this prefix: nothing deeper is in the way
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

// The paths as a message names them (the first 20).
const someOf = (paths: string[]): string => paths.slice(0, 20).join(', ') + (paths.length > 20 ? `, and ${paths.length - 20} more` : '');

// The handover_refused message naming the paths in the way.
const wayMessage = (paths: string[]): string => `These files in your checkout are in the way: ${someOf(paths)}.`;

// The checkout's local value of a setting, or null when it is unset.
async function localConfig(checkout: string, key: string): Promise<string | null> {
  const result = await git(checkout, ['config', '--local', '--get', key]);
  return result.code === 0 ? result.stdout.toString('utf8').replace(/\n$/, '') : null;
}

// The comment character for a commit message: the first of COMMENT_CHARS that starts none of its
// lines (the title too), or undefined when each of them starts one.
export function commentCharFor(message: string): string | undefined {
  const lines = message.split('\n');
  return COMMENT_CHARS.find((char) => !lines.some((line) => line.startsWith(char)));
}

// Puts commit.template, commit.cleanup and, when the record has comment_char, core.commentChar back
// to what they were before the hand-over (unset when they were), but only while they still hold the
// factory's values: a value the user set since stays. A record without comment_char (no character
// was free, or an older factory's hand-over) leaves core.commentChar alone.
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

// The git switch arguments back to what the checkout was on before the hand-over; discard throws
// away the working tree's changes (only once they are saved in the snapshot), never those inside a submodule.
function switchArgs(previous: Handover['previous'], discard = false): string[] {
  const force = discard ? ['--discard-changes', '--no-recurse-submodules'] : [];
  return 'branch' in previous ? ['switch', '-q', ...force, previous.branch] : ['switch', '-q', ...force, '--detach', previous.commit];
}

// Whether path is a registered worktree of the checkout that exists.
async function liveWorktree(checkout: string, path: string | null): Promise<boolean> {
  return path !== null && (await pathExists(path)) && (await registeredWorktrees(checkout)).includes(path);
}

// Before an Implementer turn: the branch must not be checked out in the user's checkout, and the job's worktree must be on
// it: a detached one (a hand-over cut off, a worktree that could not be removed) is switched back to it, which Git refuses
// while another checkout has the branch. branch_in_checkout otherwise, handover_failed when Git cannot read the detached
// one's commit or the saved one. A missing worktree, or one in a rebase (MR preparation aborts it), is left to the caller.
export async function checkBranchFree(checkout: string, worktree: string | null, branch: string, ticket: string): Promise<void> {
  if (!(await branchFree(checkout, worktree, branch, ticket))) {
    await switchBack(worktree!, branch, ticket);
  }
}

// checkBranchFree's checks with no effect (Git only read): branch_in_checkout as it refuses; true
// when the branch is free, false when the detached worktree would be switched back to it first.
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

// A detached worktree switched back to the job's branch (checkBranchFree). One at the saved commit (a hand-over cut off)
// first takes the branch forward to it, so the switch does not put the base's files over the job's (forwardBranch).
async function switchBack(worktree: string, branch: string, ticket: string): Promise<void> {
  const at = await revParse(worktree, 'HEAD', true);
  const cutOff = at !== undefined && at === (await revParse(worktree, savedRef(ticket), true));
  const refused = (cutOff ? await forwardBranch(worktree, branch, at) : undefined)
    ?? await git(worktree, ['switch', '-q', branch]).then(({ code, stderr }) => (code === 0 ? undefined : stderr.trim()));
  if (refused !== undefined) {
    throw new FactoryError('branch_in_checkout', `${ticket}: the job's worktree could not be put back on ${branch} (${refused.slice(0, 300)}); the Implementer does not work on the job until it is. Fix it in the worktree (sf status shows its path), then try again.`);
  }
}

// The job's worktree on its branch again: the existing one switched back to the branch (its files
// stay), or a new one added at path.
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
  // The job's worktree, which holds the branch; null or gone when it holds nothing.
  worktree: string | null;
  ticket: string;
  branch: string;
  // S: the job's commit (prepared_commit); B: the target commit the job used (base_commit).
  saved: string;
  base: string;
  // The commit the branch was found at right before: S for a run that needs a design proof.
  tip: string;
  // The commit message prefilled in the checkout: the MR text's title and body.
  message: string;
  at: string;
  // Writes the record on the job, before the checkout changes (step handing_over).
  record: (handover: Handover) => Promise<void>;
}

export interface HandedOver {
  handover: Handover;
  // Set when the worktree could not be removed (the job keeps its path).
  removeFailure?: string;
}

// The hand-over (steps 1 to 11 below): refused before anything changes when the checkout has tracked changes
// (checkout_dirty), an operation in progress (checkout_busy) or a file where the job adds one (handover_refused); undone
// when Git refuses the switch or the branch does not hold tip any more (handover_refused), or the working tree is not the
// job's commit or the branch not at the base afterwards (handover_mismatch). A commit made on the branch meanwhile stays
// there. An undo that fails is handover_interrupted, with where things are.
export async function handOver(input: HandOverInput): Promise<HandedOver> {
  const { checkout, ticket, branch, saved, base, tip } = input;
  // 1. No tracked change, no operation in progress.
  if ((await gitOut(checkout, ['status', '--porcelain', '--untracked-files=no'])) !== '') {
    throw new FactoryError('checkout_dirty', `${ticket}: ready, but your checkout has changes; hand it over when you are ready`);
  }
  await checkNotBusy(checkout, ticket);
  if ((await currentRef(checkout)) === `refs/heads/${branch}`) {
    throw new FactoryError('handover_refused', `Your checkout is on ${branch} already; switch to another branch, then hand it over.`);
  }
  // 2. Nothing, ignored or not, where the job adds a file: git switch would overwrite an ignored one.
  const blocked = await inTheWay(checkout, await changedBetween(checkout, 'HEAD', saved, 'A'));
  if (blocked.length > 0) {
    throw new FactoryError('handover_refused', wayMessage(blocked));
  }
  // 3. The job's commit is saved before anything else.
  await gitOut(checkout, ['update-ref', savedRef(ticket), saved]);
  // 4. What the checkout was on, the user's own untracked files and the local settings the factory
  // replaces (with the comment character it sets, when one is free), recorded before any change.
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
  // 5. The worktree lets go of the branch; its files stay.
  const worktree = (await liveWorktree(checkout, input.worktree)) ? input.worktree : null;
  if (worktree !== null) {
    await gitOut(worktree, ['switch', '-q', '--detach']);
  }
  const reattach = async (): Promise<void> => {
    if (worktree !== null) {
      await gitOut(worktree, ['switch', '-q', branch]);
    }
  };
  // 6. The commit in the checkout, by its id, on no branch yet: whatever the branch holds by now.
  const holder = (await worktreesOn(checkout, branch))[0];
  const switched = holder === undefined ? await git(checkout, ['switch', '-q', '--detach', tip]) : undefined;
  if (switched?.code !== 0) {
    await undo(ticket, branch, reattach, async () => undefined);
    throw new FactoryError('handover_refused', switched === undefined ? `${branch} is checked out in ${holder}.` : switched.stderr.trim().slice(0, 1000) || `git switch ${branch} failed.`);
  }
  // The branch moves only from the commit it was verified at, and back only from the base: one it holds instead stays.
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
    // 7. The branch at the base and the checkout on it; the job's files stay and show as Local Changes.
    const based = await git(checkout, ['update-ref', '-m', 'hand-over', own, base, tip]);
    if (based.code !== 0) {
      throw new FactoryError('handover_refused', `${ticket}: ${branch} does not hold ${short(tip)}, the commit to hand over, any more (${based.stderr.trim().slice(0, 300)}); its commit was left there.`);
    }
    moved = true;
    await gitOut(checkout, ['symbolic-ref', '-m', `checkout: moving from ${'branch' in previous ? previous.branch : previous.commit} to ${branch}`, 'HEAD', own]);
    await gitOut(checkout, ['reset', '-q', base, '--', '.']);
    // 8. The files the job added are staged in full, so the IDE lists them as added and git stash
    // works (an intent-to-add entry makes git stash fail); changed and deleted files stay unstaged.
    await forPaths(checkout, ['add'], await changedBetween(checkout, base, saved, 'A'));
    // 9. The working tree is the job's commit, the branch still at the base.
    if ((await revParse(checkout, 'HEAD')) !== base) {
      throw new FactoryError('handover_mismatch', `${ticket}: ${branch} changed during the hand-over.`);
    }
    const same = await git(checkout, ['diff', '--quiet', saved]);
    if (same.code !== 0) {
      const files = (await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', saved])).slice(0, 20);
      throw new FactoryError('handover_mismatch', `${ticket}: after the hand-over your checkout did not hold the job's commit ${short(saved)} (${files.join(', ')}); it was put back.`);
    }
    // 10. The commit message, prefilled for the IDE and the command line; the comment character one
    // that starts none of its lines, so neither drops a # heading.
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
  // 11. The worktree goes; a failure leaves it (detached) for the next action that needs it gone.
  const removeFailure = worktree === null ? undefined : await removeWorktree(checkout, worktree);
  return { handover: { ...handover, step: null }, ...(removeFailure !== undefined ? { removeFailure } : {}) };
}

// Undoes a hand-over cut short: the checkout first, then the worktree; a failure is
// handover_interrupted, naming where the branch and the saved commit are.
async function undo(ticket: string, branch: string, reattach: () => Promise<void>, checkoutBack: () => Promise<void>): Promise<void> {
  try {
    await checkoutBack();
    await reattach();
  } catch (error) {
    throw new FactoryError('handover_interrupted', `${ticket}: the hand-over failed and could not be undone (${(error as Error).message.slice(0, 300)}). The branch ${branch} may still be checked out in your checkout; the job's commit is saved as ${savedRef(ticket)}; the job's worktree may be detached.`);
  }
}

// The repair of a hand-over that sf serve's restart cut off (recover(), step handing_over): undone
// when it is safe, that is the checkout on the branch or at S on no branch, holding exactly S, its added
// files staged or not, and the branch at B or S (the branch moved back to S only from B, the checkout
// switched back), or on what it was on before (a branch behind S goes forward to it, not safe when Git cannot do that);
// then the config restored and the worktree on the branch. False when not safe; a branch with another commit keeps it.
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

// Runs work with a temporary index of the ticket, empty at first and removed afterwards (env names it to Git).
async function withIndex<T>(checkout: string, ticket: string, work: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
  const index = await gitPath(checkout, `factory/${ticket}.snapshot-index`);
  await mkdir(dirname(index), { recursive: true });
  await rm(index, { force: true });
  return work({ GIT_INDEX_FILE: index }).finally(() => rm(index, { force: true }));
}

// A snapshot of the checkout as a tree, with a temporary index: HEAD, every change and every untracked file that is
// not ignored, and every file of the checkout's index (staged new files and intent-to-add ones of an older hand-over
// too) even when ignored, each as the working tree holds it; without exclude and without untracked files under the
// Task directory (another ticket's Task file written meanwhile never goes into the job). ask (Ask for changes, whose
// switch back deletes what Git tracks): a path of exclude that the user staged or committed since goes in too.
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

// The files a switch replaces at a path: itself, or every file inside a folder (itself when that cannot be read);
// none in a folder where the switch puts a submodule, which it leaves alone.
async function filesAt(checkout: string, path: string, submodule: boolean): Promise<string[]> {
  const inside = !(await lstat(join(checkout, path))).isDirectory() ? undefined
    : submodule ? [] : await readdir(join(checkout, path), { withFileTypes: true, recursive: true }).catch(() => undefined);
  return inside?.filter((entry) => !entry.isDirectory()).map((entry) => relative(checkout, join(entry.parentPath, entry.name))) ?? [path];
}

// The files the switch back to previous would overwrite without a copy: those at, in or above a path it writes
// that are not in tree, the snapshot of the checkout as it is now (snapshotTree leaves out ignored files, the
// user's own untracked ones from before the hand-over and the Task directory's).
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

// Refuses (handover_refused) a switch back that would overwrite files without a copy (blockedSwitchBack), and names them.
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
  // The branch the job's change goes onto (targetBranch of src/continues.ts).
  target: string;
  // Writes the record on the job (step asking, with the snapshot), after askForChanges' own checks and before the checkout changes.
  record: (handover: Handover) => Promise<void>;
}

export interface Asked {
  snapshot: string;
  // Files left in the checkout because they changed after the snapshot.
  kept: string[];
  // The commit the job's worktree was reset to: the job's base_commit from now on.
  base: string;
}

// Ask for changes, the Git steps (1 to 4): the checkout must be on the branch (checkout_moved), quiet (checkout_busy)
// and free to switch back (handover_refused); its state goes into refs/factory/<ticket>-ask (checkout_changing when a file
// changed meanwhile). Refused so, neither the job nor the checkout changed. Then the record, and the rest from the snapshot
// (finishAsk): the checkout gives the branch back (giveBack), and the job's worktree holds the snapshot (worktreeAtSnapshot).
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

// The end of the subject of a saved checkout that is about to give the branch back, or did.
const GIVEN_BACK = ', given back';

// A tree of the checkout saved on tip under the ticket's ask ref; the commit. given: marked GIVEN_BACK.
async function saveAsk(checkout: string, ticket: string, tree: string, tip: string, given: boolean): Promise<string> {
  const snapshot = await gitOut(checkout, ['commit-tree', tree, '-p', tip, '-m', `${ticket}: your checkout at Ask for changes${given ? GIVEN_BACK : ''}`]);
  await gitOut(checkout, ['update-ref', askRef(ticket), snapshot]);
  return snapshot;
}

// The files of a tree whose content neither of the two commits has at their path. One missing from the tree does not count.
async function unsavedIn(cwd: string, tree: string, [a, b]: [string, string]): Promise<string[]> {
  const beyond = (commit: string): Promise<string[]> => changedBetween(cwd, `${commit}^{tree}`, tree, 'd');
  const other = new Set(await beyond(b));
  return (await beyond(a)).filter((path) => other.has(path));
}

// Refuses (handover_refused) what was made after the snapshot and is not in it: a commit on the branch that is neither
// the base nor the snapshot nor under it; and, onBranch (the checkout is on it), a file that is neither its HEAD's nor
// the snapshot's, or one the switch back would overwrite. checkout_busy during a merge or the like.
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

// Step 3 of Ask for changes once the snapshot is marked: the checkout, on the branch (onBranch) and checked against the
// snapshot right before, back on previous; then the files untracked before and after the switch removed, each compared with
// the snapshot right before its own removal (one that is not as there stays and is returned). The user's own from before
// the hand-over, still untracked, and the Task directory's stay. A checkout on the branch only since finishAsk looked is not switched.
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
  return withIndex(checkout, ticket, async (env) => {
    await gitOut(checkout, ['read-tree', snapshot], 'handover_failed', env);
    const saved = new Set(await nulOut(checkout, ['ls-files', '-z'], env));
    const kept: string[] = [];
    for (const path of (await untrackedFiles(checkout)).filter((each) => before.has(each))) {
      // git diff names nothing for a path the snapshot does not have, too; one behind a link counts as changed (ls-files -m follows it).
      if (saved.has(path) && (await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', '--', path], { ...env, GIT_LITERAL_PATHSPECS: '1' })).length === 0) {
        await rm(join(checkout, path), { force: true });
      } else {
        kept.push(path);
      }
    }
    return kept;
  });
}

// Step 4: the branch moved to the snapshot, the job's worktree on it, and the worktree reset to the review base of tip
// (src/review-base.ts: B, or the newer merge-base of tip with the target on origin after the user rebased the branch), so
// the job's change and the user's edits and commits are uncommitted changes there, the upstream commits of a rebase not.
// The reset moves the branch to that base, so after a cut the branch may stand there: it moves from tip, B or any commit
// tip descends from (nothing on it is lost), never from another. A worktree there already stays when it is on the branch
// with the snapshot's files. Left as it is (handover_failed): one with a file that is neither the snapshot's nor the job's
// commit's, or that cannot be read. Any other is moved aside whole, the new path logged (by a failure after the move too),
// and made again. Whether Git lists it (its path or its real path) is asked first: no answer stops too. Returns that base.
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

// The rest of an Ask for changes once its record is written (step asking), in one go or after a cut: from the newest
// snapshot, which the ref names (an earlier try cut off here may have saved one the record does not know). Until it is
// marked, a checkout on the branch is the source: a change of its files or its tip goes into a new snapshot; one off the
// branch, which has a newer commit, is refused until it is back. Right before the switch back the snapshot is saved once
// more, marked GIVEN_BACK, and is the source from then on. What the user made since is refused, the ref unchanged (checkNothingLater).
export async function finishAsk(checkout: string, worktree: string, ticket: string, handover: Handover, target: string): Promise<Asked> {
  let snapshot = (await revParse(checkout, askRef(ticket), true)) ?? handover.snapshot;
  if (snapshot === undefined) {
    throw new FactoryError('handover_failed', `${ticket}: the snapshot of Ask for changes is missing.`);
  }
  let tip = await gitOut(checkout, ['rev-parse', `${snapshot}^`]); // the branch's, when the snapshot was taken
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

// Take it back: only while HEAD is the branch at B and the checkout's snapshot is the job's commit (takeback_changed
// otherwise, naming the files); the branch back on S, the checkout on previous, the config restored and the worktree on
// the branch. A switch back that fails is undone (takeback_switch_failed): the checkout and the branch are as before.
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

// After the factory pushed the saved commit of a branch the user did not commit on: the branch on S (the working tree
// untouched), only while the checkout is on the branch at B, so the IDE shows only the user's own edits. Returns the number
// of files the user changed beyond S (tracked changes and new untracked files), or undefined when the checkout was not touched.
export async function settleAfterPush(checkout: string, handover: Handover): Promise<number | undefined> {
  const { branch, base, saved } = handover;
  if ((await currentRef(checkout)) !== `refs/heads/${branch}` || (await revParse(checkout, `refs/heads/${branch}`)) !== base) {
    return undefined;
  }
  await gitOut(checkout, ['reset', '-q', '--mixed', saved]);
  return uncommittedCount(checkout, handover);
}

// The files the checkout changed beyond HEAD: tracked changes, and untracked files that are not
// ignored and not the user's own from before the hand-over (nor in the Task directory).
export async function uncommittedCount(checkout: string, handover: Handover): Promise<number> {
  const own = new Set(handover.untracked);
  const tracked = await nulOut(checkout, ['diff', '--name-only', '-z', '--no-renames', 'HEAD']);
  const untracked = (await untrackedFiles(checkout)).filter((path) => !own.has(path) && !inTaskDir(path));
  return new Set([...tracked, ...untracked]).size;
}

// The subject of a commit.
export function subjectOf(cwd: string, commit: string): Promise<string> {
  return gitOut(cwd, ['log', '-1', '--format=%s', commit]);
}

// Where the branch is on origin, for the user's own push: missing, still at B, or a commit R that
// counts as pushed (known locally and descending from B: pushed; same_tree whether its tree is the
// job's commit's), or one that does not (unknown locally, or not descending from B).
export type RemoteBranch =
  | { kind: 'missing' }
  | { kind: 'at_base' }
  | { kind: 'pushed'; commit: string; same_tree: boolean }
  | { kind: 'unknown'; commit: string }
  | { kind: 'unrelated'; commit: string };

// git ls-remote origin refs/heads/<branch> (20 s at most); a failure throws push_check_failed.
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
