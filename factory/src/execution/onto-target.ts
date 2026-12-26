// Move the reviewed worktree onto the target before a Fix for a failed merge test
// or a conflict. See ADR 0006, A conflict or a failed test on the merge is mended on the target.
// The saved Fix lets the move resume after a crash. Save base_commit before moving
// the branch so Restart does not mistake the new target for an extra commit.
import { isUtf8 } from 'node:buffer';
import { lstat, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FactoryError } from '../errors.js';
import { fixPath, type Onto } from '../fix-history.js';
import { type GitResult, runGit } from '../git.js';
import type { FileChange, IterationMeta, Job } from '../jobs.js';
import { type CheckWorktreeOptions, GIT_TIMEOUT_MS as MERGE_TIMEOUT_MS } from '../merge-check.js';
import { abortRebase, GIT_TIMEOUT_MS, gitFailure, REBASE_ACTION, rebaseInProgress } from '../mr.js';
import { worktreeTree } from '../guard.js';
import { included, treeChanges } from '../patch.js';
import type { Marks } from '../rules.js';
import { durationText, type MergedInto, testsFixContent, type TestsRecord } from '../test-command.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { scrubText } from './auto-land.js';
import { ignoredInTheWay } from './auto-land-recovery.js';
import { onOwnBranch, recordedCommits } from './delivery-effects.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { needsProof } from './workflow-design-proof.js';

export const CONFLICT_TITLE = 'Conflict';

export interface OntoPorts {
  store: JobStorePort;
  settings: Pick<SettingsPort, 'steps'>;
  locks: Pick<LockPort, 'gitLocked'>;
}

// An overlong Git listing or merge output is unusable.
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const SUBMODULE_MODE = '160000';
const NO_MODE = '000000';
const UNKNOWN_OPTION = 129; // Git's exit code for an unknown option.
const DEFAULT_MARKER = 7; // Git's default conflict-marker length.
// Cap the quoted Git output so the Fix fits.
const MAX_SAID = 50;
const MAX_SAID_BYTES = 32 * 1024;

const short = (oid: string): string => oid.slice(0, 12);
const oneLine = (text: string): string => text.replace(/\s*[\r\n]\s*/gu, ' ').trim();
const entries = (output: Buffer, names: BufferEncoding = 'utf8'): string[] => output.toString(names).split('\0').filter((entry) => entry !== '');

async function gitText(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  return result.stdout.toString('utf8').trim();
}

// Undefined if Git cannot resolve the ref to a commit. Other Git failures throw.
async function commitOf(cwd: string, branch: string): Promise<string | undefined> {
  const args = ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`];
  const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(gitFailure(args, result));
  }
  return result.code === 0 ? result.stdout.toString('utf8').trim() : undefined;
}

// UTF-8 replacement can make distinct names look the same.
// exact rejects invalid UTF-8. bytes preserves each byte in one character.
interface Listing {
  names?: 'exact' | 'bytes';
  settings?: readonly string[];
  env?: Record<string, string>;
  signal?: AbortSignal;
}

async function list(cwd: string, args: string[], { names, settings = [], env = {}, signal }: Listing = {}): Promise<string[]> {
  const result = await runGit(cwd, [...settings, ...args], MAX_LIST_BYTES + 1, GIT_TIMEOUT_MS, env, undefined, signal);
  if (result.truncated) {
    throw new Error(`git ${args[0]} listed more than ${MAX_LIST_BYTES} bytes`);
  }
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  if (names === 'exact' && !isUtf8(result.stdout)) {
    throw new Error(`git ${args[0]} listed a name that is not UTF-8`);
  }
  return entries(result.stdout, names === 'bytes' ? 'latin1' : 'utf8');
}

interface Difference {
  path: string;
  before: string;
  after: string;
}

async function differences(cwd: string, from: string, to: string, listing?: Listing): Promise<Difference[]> {
  const raw = await list(cwd, ['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', from, to], listing);
  return Array.from({ length: Math.floor(raw.length / 2) }, (_, index) => {
    const [before = '', after = ''] = raw[index * 2]!.slice(1).split(' ');
    return { path: raw[index * 2 + 1]!, before, after };
  });
}

// A move keeps existing submodules. Changed ignore rules could hide or expose files.
async function firstUnmovable(cwd: string, from: string, to: string): Promise<string | undefined> {
  return (await differences(cwd, from, to))
    .find(({ path, before, after }) => before === SUBMODULE_MODE || after === SUBMODULE_MODE || path.split('/').at(-1) === '.gitignore')?.path;
}

// Use the same settings to inspect and move files. Disable stat and sparse shortcuts
// that can hide files. Keep the temporary index self-contained and leave submodules alone.
const MOVE_SETTINGS = ['core.ignoreCase=false', 'core.ignoreStat=false', 'core.sparseCheckout=false', 'core.untrackedCache=false', 'core.splitIndex=false', 'submodule.recurse=false']
  .flatMap((setting) => ['-c', setting]);

// The next iteration uses the checkout's settings. Sparse checkout or case folding
// could hide a file even if the move itself succeeds.
const STAYS_WITH = ['core.sparseCheckout', 'core.ignoreCase'];

async function settingInTheWay(cwd: string): Promise<string | undefined> {
  for (const setting of STAYS_WITH) {
    const args = ['config', '--type=bool', '--get', setting];
    const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
    if (result.code !== 0 && result.code !== 1) { // Git returns 1 for an unset key.
      throw new Error(gitFailure(args, result));
    }
    if (result.stdout.toString('utf8').trim() === 'true') {
      return setting;
    }
  }
  return undefined;
}

const readable = (path: string): string => Buffer.from(path, 'latin1').toString('utf8');
const unseen = (path: string): string => `${readable(path)} is not as the reviewers saw it`;
const overwrites = (path: string | undefined): string | undefined => (path === undefined ? undefined : `the merge would overwrite ${readable(path)}, which no review showed`);

// Use a fresh index so assume-unchanged and skip-worktree cannot hide edits.
async function onIndexOf<T>(cwd: string, tree: string, work: (git: (args: string[]) => Promise<GitResult>, env: Record<string, string>) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-onto-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index'), LC_ALL: 'C' };
    const git = async (args: string[]): Promise<GitResult> => {
      const result = await runGit(cwd, [...MOVE_SETTINGS, ...args], undefined, GIT_TIMEOUT_MS, env);
      if (result.code === null) {
        throw new Error(gitFailure(args, result));
      }
      return result;
    };
    const read = await git(['read-tree', tree]);
    if (read.code !== 0) {
      throw new Error(gitFailure(['read-tree'], read));
    }
    await git(['update-index', '-q', '--refresh']); // Differences can give a nonzero exit.
    return await work(git, env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Use a dry run to catch paths in the way. Git may only warn about an unreadable
// directory and may silently overwrite ignored files, which need a separate check.
async function wouldLose(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
  const why = await onIndexOf(cwd, reviewed, async (git, env) => {
    // The move can rewrite any reviewed file, even one the merge would leave unchanged.
    for (const file of await editedIn(cwd, env)) {
      if (!(await sameBytes(cwd, file))) {
        return unseen(file.path);
      }
    }
    const tried = await git(['read-tree', '-m', '-u', '-n', reviewed, tree]);
    return tried.code !== 0 || tried.stderr !== '' ? `Git would not make the move: ${oneLine(tried.stderr).slice(0, 500) || 'it gave no reason'}` : undefined;
  });
  if (why !== undefined) {
    return why;
  }
  const moved = await differences(cwd, reviewed, tree, { names: 'bytes' });
  const paths = (of: Difference[]): string[] => of.map(({ path }) => path);
  return overwrites(await standingWhere(cwd, paths(moved.filter(({ before }) => before === NO_MODE)), new Set(paths(moved.filter(({ after }) => after === NO_MODE)))));
}

interface Edited {
  path: string;
  before: string;
  after: string;
  oid: string;
}

async function editedIn(cwd: string, env: Record<string, string>): Promise<Edited[]> {
  const raw = await list(cwd, ['diff-files', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=all'], { names: 'bytes', settings: MOVE_SETTINGS, env });
  return Array.from({ length: Math.floor(raw.length / 2) }, (_, index) => {
    const [before = '', after = '', oid = ''] = raw[index * 2]!.slice(1).split(' ');
    return { path: raw[index * 2 + 1]!, before, after, oid };
  });
}

// Ignore a filter-induced difference if the regular file's bytes match the blob.
async function sameBytes(cwd: string, { path, before, after, oid }: Edited): Promise<boolean> {
  const sameKind = before === after && after.startsWith('100') && isUtf8(Buffer.from(path, 'latin1'));
  return sameKind && (await runGit(cwd, ['hash-object', '--no-filters', '--', readable(path)], undefined, GIT_TIMEOUT_MS)).stdout.toString('utf8').trim() === oid;
}

// A cut can leave either version of .gitattributes. Read attributes from the tree
// on Git 2.41 or later.
const attributesOf = (tree: string): Record<string, string> => ({ GIT_ATTR_SOURCE: tree });

// An interrupted write can leave just a prefix of the filtered blob.
async function asWritten(cwd: string, tree: string, { path, before, after, oid }: Edited): Promise<boolean> {
  if (!after.startsWith('100') || !isUtf8(Buffer.from(path, 'latin1'))) {
    return false;
  }
  const whole = await runGit(cwd, ['cat-file', '--filters', `--path=${readable(path)}`, oid], MAX_LIST_BYTES, GIT_TIMEOUT_MS, attributesOf(tree));
  const written = await readFile(join(cwd, readable(path)));
  return whole.code === 0 && !whole.truncated && whole.stdout.subarray(0, written.length).equals(written) && (written.length < whole.stdout.length || before === after);
}

// For paths the merge changes, a retry accepts missing files or prefixes of the new files.
// It can overwrite a user's deletion or truncation that looks like an interrupted write.
async function wouldLoseAgain(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
  const editedFrom = (from: string): Promise<Edited[]> => onIndexOf(cwd, from, async (_git, env) => {
    // Refresh with the tree's attributes too, because either .gitattributes version can be on disk.
    await runGit(cwd, [...MOVE_SETTINGS, 'update-index', '-q', '--refresh'], undefined, GIT_TIMEOUT_MS, { ...env, ...attributesOf(from) });
    return editedIn(cwd, env);
  });
  const moved = new Map((await differences(cwd, reviewed, tree, { names: 'bytes' })).map((one) => [one.path, one]));
  const fromTree = new Map((await editedFrom(tree)).map((file) => [file.path, file]));
  const missing = (path: string): boolean => fromTree.get(path)?.after === NO_MODE;
  const written = async (path: string): Promise<boolean> => {
    const file = fromTree.get(path);
    return file === undefined || (await sameBytes(cwd, file)) || (await asWritten(cwd, tree, file));
  };
  for (const file of await editedFrom(reviewed)) {
    const to = moved.get(file.path);
    const leftByCut = to !== undefined && (file.after === NO_MODE || (to.after !== NO_MODE && (await written(file.path))));
    if (!leftByCut && !(await sameBytes(cwd, file))) {
      return unseen(file.path);
    }
  }
  for (const { path } of [...moved.values()].filter(({ before }) => before === NO_MODE)) {
    if (!missing(path) && !(await written(path))) {
      return overwrites(path);
    }
  }
  // Git also reports a file as missing when a directory or another path blocks it.
  const paths = [...moved.keys()];
  return overwrites(await standingWhere(cwd, paths.filter(missing), new Set(paths.filter((path) => !missing(path)))));
}

// Look up raw path bytes, including names Git creates for file and directory conflicts.
// An empty directory or one holding only reviewed files due for removal can be replaced.
async function standingWhere(cwd: string, paths: string[], own: Set<string>): Promise<string | undefined> {
  const at = (path: string): Buffer => Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from(path, 'latin1')]);
  const look = async (path: string): Promise<'nothing' | 'folder' | 'file'> => lstat(at(path)).then(
    (info) => (info.isDirectory() ? 'folder' : own.has(path) ? 'nothing' : 'file'),
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'nothing' : Promise.reject(error)),
  );
  const holds = async (path: string): Promise<boolean> => {
    const found = await look(path);
    if (found !== 'folder') {
      return found === 'file';
    }
    for (const name of await readdir(at(path), { encoding: 'buffer' })) {
      if (await holds(`${path}/${name.toString('latin1')}`)) {
        return true;
      }
    }
    return false;
  };
  const passed = new Set<string>();
  for (const path of paths) {
    let free = false;
    for (let end = path.indexOf('/'); end >= 0 && !free; end = path.indexOf('/', end + 1)) {
      const folder = path.slice(0, end);
      if (passed.has(folder)) {
        continue;
      }
      const found = await look(folder);
      // Do not enter a nested repository.
      if (found === 'file' || (found === 'folder' && (await look(`${folder}/.git`)) !== 'nothing')) {
        return folder;
      }
      free = found === 'nothing';
      if (!free) {
        passed.add(folder);
      }
    }
    if (!free && (await holds(path))) {
      return path;
    }
  }
  return undefined;
}

// A file added by the merge can match an ignore rule even if it was tracked on the old base.
async function droppedOnTarget(cwd: string, merged: Difference[]): Promise<string | undefined> {
  const dropped = merged.find(({ path, after }) => !included(path) || after === SUBMODULE_MODE)?.path;
  const added = merged.filter(({ before }) => before === NO_MODE);
  if (dropped !== undefined || added.length === 0) {
    return dropped;
  }
  const args = ['check-ignore', '--no-index', '-z', '--stdin'];
  const result = await runGit(cwd, args, MAX_LIST_BYTES, GIT_TIMEOUT_MS, {}, added.map(({ path }) => `${path}\0`).join(''));
  if (result.code !== 0 && result.code !== 1) { // Git returns 1 if none is ignored.
    throw new Error(gitFailure(args, result));
  }
  return entries(result.stdout)[0];
}

// An unlocked check is advisory. Recheck under the operation lock before saving a move.
// If the worktree check throws, log the reason and return false so the move is skipped.
export async function movesOnto(ports: OntoPorts, job: Job, into: MergedInto, tree?: string): Promise<boolean> {
  let why: string | undefined;
  try {
    if (job.worktree === null || job.landing_recovery !== undefined || (await ports.settings.steps?.takesGuardFix?.(job)) !== true) {
      return false;
    }
    why = await whyItStays(ports, job, into, tree);
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  if (why !== undefined) {
    console.error(`${job.workspace}/${job.ticket}: the worktree stays on its base, not on ${into.ref} (${short(into.commit)}): ${why}`);
  }
  return why === undefined;
}

// Pass the merged tree when available to check for paths the target alone cannot show,
// such as a file Git renames to represent a conflict.
export async function whyItStays(ports: OntoPorts, job: Job, into: MergedInto, tree?: string): Promise<string | undefined> {
  const { worktree } = job;
  if (worktree === null) {
    return 'the job has no worktree';
  }
  const meta = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration);
  if (into.base !== job.base_commit || into.base !== meta.base_commit || into.commit !== job.target_commit) {
    return 'the merge is of another base or target';
  }
  const differs = await firstUnmovable(worktree, into.base, into.commit);
  if (differs !== undefined) {
    return `it changed ${differs}`;
  }
  return ports.locks.gitLocked(job.workspace, async () => {
    if (!(await onOwnBranch(worktree, job))) {
      return `the worktree is not on ${job.branch}`;
    }
    const setting = await settingInTheWay(worktree);
    if (setting !== undefined) {
      return `${setting} is on, so Git could leave out a file of the merge there`;
    }
    const reviewed = await worktreeTree(worktree, into.base);
    if (reviewed !== meta.commit_tree) {
      return 'the worktree does not hold the reviewed change';
    }
    const ignored = await ignoredInTheWay(worktree, into.commit);
    if (ignored !== undefined || tree === undefined) {
      return ignored;
    }
    // A matching reviewed tree can hide files that the commit path list excludes.
    const lost = await wouldLose(worktree, reviewed, tree);
    if (lost !== undefined) {
      return lost;
    }
    // Reject non-UTF-8 names before changedPaths can misread them.
    const merged = await differences(worktree, into.commit, tree, { names: 'exact' });
    const dropped = await droppedOnTarget(worktree, merged);
    return dropped === undefined ? undefined : `the change would lose ${dropped} there: a file of the Task directory, one with a credential's name, a submodule or an ignored file is no part of a change`;
  });
}

// Call under the operation lock. Only remove the reviewed single-parent commit.
// When design proof is required, the exact commit must also be in own-commits.
export async function backToBase(ports: OntoPorts, job: Job): Promise<string> {
  const { worktree, base_commit: base } = job;
  if (worktree === null || base === null) {
    throw new Error('the job has no worktree or no base, so the change was not put back on its base');
  }
  const { jobs } = ports.store;
  const { commit_tree: reviewed } = await jobs.readMeta(job.workspace, job.ticket, job.iteration);
  const proved = await needsProof(jobs, job);
  const branch = `refs/heads/${job.branch}`;
  return ports.locks.gitLocked(job.workspace, async () => {
    const git = (args: string[]): Promise<string> => gitText(worktree, args);
    await abortOnBranch(worktree);
    if (!(await onOwnBranch(worktree, job))) {
      throw new Error(`the worktree is not on ${job.branch}, so the change was not put back on its base`);
    }
    const [commit = '', tree, parents] = (await git(['log', '-1', '--no-show-signature', '--format=%H%n%T%n%P', branch, '--'])).split('\n');
    if (tree !== reviewed || parents !== base || (proved && !(await recordedCommits(jobs.dir(job.workspace, job.ticket))).includes(commit))) {
      throw new Error(`${job.branch} holds ${short(commit)}, which is not the factory's commit of iteration ${job.iteration}, so it was left there`);
    }
    await git(['update-ref', '-m', 'reset: the reviewed change back on its base', branch, base, commit]);
    await git(['reset', '-q', '--mixed']);
    return commit;
  });
}

// Read both rebase layouts. An absent state file gives an empty string.
async function rebaseState(worktree: string, name: string): Promise<string> {
  for (const folder of ['rebase-merge', 'rebase-apply']) {
    const path = resolve(worktree, await gitText(worktree, ['rev-parse', '--git-path', `${folder}/${name}`]));
    const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (text !== undefined) {
      return text.trim();
    }
  }
  return '';
}

const runsOwnExec = async (worktree: string): Promise<boolean> =>
  new RegExp(`^(exec|x) .*${REBASE_ACTION} `, 'mu').test(`${await rebaseState(worktree, 'done')}\n${await rebaseState(worktree, 'git-rebase-todo')}`);

// Git's normal abort can discard a commit added during the rebase. Detach HEAD before
// resetting, or use abortRebase for a factory exec. Use normal abort to reapply an
// autostash only when the branch still points to the original tip.
async function abortOnBranch(worktree: string): Promise<boolean> {
  if (!(await rebaseInProgress(worktree))) {
    return false;
  }
  if (await runsOwnExec(worktree)) {
    return abortRebase(worktree);
  }
  const [branch, began] = [await rebaseState(worktree, 'head-name'), await rebaseState(worktree, 'orig-head')];
  const said = ['-m', `${REBASE_ACTION} (abort)`];
  let held = await commitOf(worktree, branch);
  if (held === undefined) {
    // Require the branch to be absent so a concurrent recreation keeps its commit.
    await gitText(worktree, ['update-ref', ...said, branch, began, '']);
    held = began;
  }
  if (held === began && (await rebaseState(worktree, 'autostash')) !== '') {
    return abortRebase(worktree);
  }
  await gitText(worktree, ['update-ref', '--no-deref', ...said, 'HEAD', held]);
  await gitText(worktree, ['reset', '-q', '--hard']);
  await gitText(worktree, ['symbolic-ref', ...said, 'HEAD', branch]);
  await gitText(worktree, ['rebase', '--quit']);
  return true;
}

const OWN_ABORT = 'rebase (abort)';

// Call under the workspace's Git lock. Use the latest HEAD reflog entry to establish
// ownership. An interrupted abort of a rebase with the factory's exec needs another
// abort before the worktree can take a message.
export async function abortLeftRebase(worktree: string): Promise<boolean> {
  if (!(await rebaseInProgress(worktree))) {
    return false;
  }
  const newest = await gitText(worktree, ['log', '-g', '-1', '--no-show-signature', '--format=%gs', 'HEAD']);
  return (newest.startsWith(REBASE_ACTION) || (newest === OWN_ABORT && (await runsOwnExec(worktree)))) && (await abortOnBranch(worktree));
}

type MergeOptions = Pick<CheckWorktreeOptions, 'checkout' | 'gitLocked' | 'gitTimeoutMs' | 'signal'>;

export type MergedTree = { clean: true; tree: string } | { clean: false; listed: Buffer; messages: Buffer };

// Use mergeBase for a change that builds on another ticket, as with rebase --onto.
// It requires Git 2.40 or later. This merge writes Git objects without a worktree.
export async function mergeTreeAt(options: MergeOptions, into: MergedInto, change: string, mergeBase?: string): Promise<MergedTree> {
  const args = ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', ...(mergeBase === undefined ? [] : [`--merge-base=${mergeBase}`]), '--name-only', '-z', into.commit, change];
  const limit = options.gitTimeoutMs ?? MERGE_TIMEOUT_MS;
  const { code, stdout, stderr, truncated } = await options.gitLocked(() => runGit(options.checkout, args, MAX_LIST_BYTES, limit, {}, undefined, options.signal));
  if (truncated || code === null) {
    throw new Error(truncated ? `git merge-tree wrote more than ${MAX_LIST_BYTES} bytes` : `git merge-tree did not finish within ${durationText(limit)}`);
  }
  if (code === UNKNOWN_OPTION && mergeBase !== undefined) {
    throw new Error(`git merge-tree --merge-base needs Git 2.40 or later: ${stderr.trim().split('\n')[0]}`);
  }
  if (code === 0) {
    const [tree = ''] = entries(stdout);
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(tree)) {
      throw new Error('git merge-tree named no tree');
    }
    return { clean: true, tree };
  }
  if (code !== 1) {
    throw new Error(gitFailure(args, { code, stdout, stderr }));
  }
  // Git separates the tree and file list from the messages with an empty entry.
  const end = stdout.indexOf('\0\0');
  const listed = stdout.subarray(0, Math.max(end, 0));
  if (!listed.includes('\0')) {
    // Exit 1 can also mean a missing commit.
    throw new Error(stderr.trim() === '' ? 'git merge-tree named no file in conflict' : gitFailure(args, { code, stdout, stderr }));
  }
  return { clean: false, listed, messages: stdout.subarray(end + 2) };
}

// Keep the commit ID when it is part of a path Git made for the conflict.
// Reject non-UTF-8 names so they can be looked up without loss.
export async function conflictAt(options: MergeOptions, into: MergedInto, change: string, mergeBase?: string): Promise<{ onto: Onto; said: string[] }> {
  const merged = await mergeTreeAt(options, into, change, mergeBase);
  if (merged.clean) {
    throw new Error('git merge-tree found no conflict');
  }
  const [tree = '', ...files] = new TextDecoder('utf-8', { fatal: true }).decode(merged.listed).split('\0');
  const named = (text: string): string => oneLine(text)
    .replace(new RegExp(`(?<!~)${into.commit}`, 'gu'), () => into.ref)
    .replace(new RegExp(`(?<!~)${change}`, 'gu'), 'your change');
  // Git gives the path count, the paths, the type and the message.
  const fields = merged.messages.toString('utf8').split('\0');
  const said: string[] = [];
  for (let index = 0; index + 2 < fields.length;) {
    const type = index + 1 + Number(fields[index]);
    if (!Number.isSafeInteger(type) || fields[type + 1] === undefined) {
      throw new Error('git merge-tree wrote messages of an unknown form');
    }
    if (fields[type]!.startsWith('CONFLICT')) {
      said.push(named(fields[type + 1]!));
    }
    index = type + 2;
  }
  return { onto: { target: into.commit, tree, files }, said };
}

// Check .gitmodules too. A new worktree could fetch from a remote named by the change
// with the user's credentials and save it in shared Git config.
export async function submodulesChanged({ checkout, signal }: Pick<MergeOptions, 'checkout' | 'signal'>, into: MergedInto, tree: string): Promise<string | undefined> {
  return (await differences(checkout, into.commit, tree, { signal }))
    .find(({ path, before, after }) => path === '.gitmodules' || before === SUBMODULE_MODE || after === SUBMODULE_MODE)?.path;
}

// Remove these index entries first. Git may warn if asked to delete a file whose
// place an interrupted move already turned into a directory.
async function foldersNow(cwd: string, reviewed: string, tree: string): Promise<string[]> {
  const removed = (await differences(cwd, reviewed, tree)).filter(({ after }) => after === NO_MODE).map(({ path }) => path);
  const isFolder = await Promise.all(removed.map((path) => lstat(join(cwd, path)).then((info) => info.isDirectory(), () => false)));
  return removed.filter((_path, index) => isFolder[index]);
}

async function leftByFactory({ store: { jobs } }: OntoPorts, job: Job, commit: string): Promise<boolean> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
  return [checkpoint?.delivered_commit?.oid, checkpoint?.branch_tip, ...(await recordedCommits(dir))].includes(commit);
}

// Without design proof, the saved Fix's mtime is a cutoff for branch changes.
// Commits from the same second or a missing Fix fail the check.
async function madeBeforeFix({ store: { jobs } }: OntoPorts, job: Job, worktree: string, commit: string): Promise<boolean> {
  const saved = await stat(join(jobs.dir(job.workspace, job.ticket), fixPath({ kind: 'iteration', n: job.iteration }))).then((info) => info.mtimeMs, () => undefined);
  const made = Number(await gitText(worktree, ['log', '-1', '--no-show-signature', '--format=%ct', commit, '--']));
  return saved !== undefined && made < Math.floor(saved / 1000);
}

const keepsTheirs = ({ workspace, ticket }: Job, { target }: Onto, why: string, how: string): FactoryError =>
  new FactoryError('mr_failed', scrubText(`The worktree was not moved onto ${short(target)}, because ${why.replace(/\.$/u, '')}. Nothing of it was changed. ${how} Then run sf retry ${workspace} ${ticket}.`));

// Call under the operation lock. Recheck the branch on retry in case the user moved it.
// Once base_commit is saved, retry only the branch and index updates. A mixed reset
// keeps worktree files but discards staged changes.
export async function moveOnto(ports: OntoPorts, job: Job, onto: Onto): Promise<Job> {
  const { worktree } = job;
  if (worktree === null) {
    throw new Error('the job has no worktree to move onto the target');
  }
  const git = async (args: string[], counts = true): Promise<GitResult> => {
    const result: GitResult = await runGit(worktree, [...MOVE_SETTINGS, ...args], undefined, GIT_TIMEOUT_MS, { LC_ALL: 'C' });
    if (result.code === null || (counts && result.code !== 0)) {
      throw new Error(gitFailure(args, result));
    }
    return result;
  };
  return ports.locks.gitLocked(job.workspace, async () => {
    if (!(await onOwnBranch(worktree, job))) {
      throw new Error(`the worktree is not on ${job.branch}, so it was not moved onto ${short(onto.target)}`);
    }
    const branch = `refs/heads/${job.branch}`;
    const held = await commitOf(worktree, branch);
    const meta = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch((error: unknown) => void console.error(error));
    const back = `"git reset ${short(job.base_commit ?? onto.target)}" in the worktree, which leaves the files`;
    if (held === undefined) {
      throw keepsTheirs(job, onto, `the branch ${job.branch} is gone`, `Make it again with ${back}.`);
    }
    if (![onto.target, job.base_commit, meta?.base_commit].includes(held)) {
      const proved = await needsProof(ports.store.jobs, job);
      if (!(proved ? await leftByFactory(ports, job, held) : await madeBeforeFix(ports, job, worktree, held))) {
        throw keepsTheirs(job, onto, `${job.branch} holds ${short(held)}, a commit ${proved ? 'that the factory did not make' : 'made since the Fix was saved'}`, `Keep it on a branch of its own and take ${job.branch} back with ${back}.`);
      }
    }
    let moved = job;
    if (job.base_commit !== onto.target) {
      const reviewed = meta?.commit_tree;
      if (reviewed === undefined) {
        throw new Error(`the tree recorded for iteration ${job.iteration} cannot be read, so the worktree was not moved onto ${short(onto.target)}`);
      }
      const lost = await wouldLoseAgain(worktree, reviewed, onto.tree);
      if (lost !== undefined) {
        throw keepsTheirs(job, onto, lost, `Keep your change elsewhere: move a new file away, and take a reviewed one back with "git restore --source=${short(reviewed)} -- <file>" in the worktree.`);
      }
      await git(['read-tree', reviewed]);
      await git(['update-index', '-q', '--refresh'], false); // Differences can give a nonzero exit.
      for (const path of await foldersNow(worktree, reviewed, onto.tree)) {
        await git(['update-index', '--force-remove', '--', path]);
      }
      // Git may only warn if it cannot write or delete a file.
      const files = ['read-tree', '--reset', '-u', onto.tree];
      const written = await git(files);
      if (written.stderr !== '') {
        throw new Error(gitFailure(files, written));
      }
      moved = { ...job, base_commit: onto.target };
      await ports.store.jobs.write(moved);
    }
    if (held !== onto.target) {
      // Require the tip we checked so a concurrent branch update keeps its commit.
      await git(['update-ref', '-m', `reset: moving to ${onto.target}`, branch, onto.target, held]);
    }
    await git(['reset', '-q', '--mixed']);
    return moved;
  });
}

export async function failedRunFix(ports: OntoPorts, job: Job, record: TestsRecord): Promise<{ content: string; onto?: Onto }> {
  const { merged_into: into, tree } = record;
  if (into === undefined || tree === undefined || !(await movesOnto(ports, job, into, tree))) {
    return { content: testsFixContent(record) };
  }
  return { content: testsFixContent(record, true), onto: { target: into.commit, tree } };
}

// Measure the delta from the merge tree. Add paths the target renamed so the
// review can see a Fix that removes the edit under its new name.
export async function mergedBaseline(cwd: string, clean: IterationMeta, { target, tree }: Onto, marks: (path: string) => Marks): Promise<IterationMeta> {
  const merged = await treeChanges(cwd, target, tree, await list(cwd, ['diff', '--name-only', '-z', '--no-renames', target, tree]));
  const known = new Set(clean.files?.map((file) => file.path));
  const files = merged.filter((file) => !known.has(file.path)).map(({ path, status, added, removed }): FileChange => ({ path, status, ...marks(path), additions: added, deletions: removed }));
  return { ...clean, commit_tree: tree, base_commit: target, ...(clean.files === undefined ? {} : { files: [...clean.files, ...files] }) };
}

// Read Git objects so a symlink or special file in the worktree is never opened.
// Infer marker length from the target label. Try Git's default length for other labels.
export async function markersLeft(cwd: string, onto: Onto, tree: string): Promise<string[]> {
  const grep = async (of: string, path: string, options: string[], patterns: string[]): Promise<string[]> => {
    const args = ['grep', '-a', '-h', '-E', '--no-color', '--no-line-number', '--no-column', ...options, ...patterns.flatMap((pattern) => ['-e', pattern]), of, '--', `:(literal)${path}`];
    const result = await runGit(cwd, args, MAX_LIST_BYTES, GIT_TIMEOUT_MS, { LC_ALL: 'C' });
    if (result.truncated || (result.code !== 0 && result.code !== 1)) { // 1 means no match.
      throw new Error(gitFailure(args.slice(0, 1), result));
    }
    return result.stdout.toString('latin1').split('\n').filter((line) => line !== '');
  };
  const left: string[] = [];
  for (const path of onto.files ?? []) {
    // Only check for marker lengths that appeared in the original merge tree.
    const written = await grep(onto.tree, path, ['-o'], [`^<+ ${onto.target}`]);
    const named = written.length > 0 ? written : await grep(onto.tree, path, ['-o'], [`^${'<'.repeat(DEFAULT_MARKER)} `]);
    const patterns = [...new Set(named.map((line) => line.indexOf(' ')))]
      .flatMap((size) => [`^${'<'.repeat(size)} `, `^${'='.repeat(size)}\r?$`, `^${'>'.repeat(size)} `]);
    if (patterns.length > 0 && (await grep(tree, path, ['-o'], patterns)).length > 0) {
      left.push(path);
    }
  }
  return left;
}

const metInTests = ({ ref, commit }: MergedInto): string => `The factory merged your change into ${ref} as it is now (${short(commit)}) to test it there, and the two conflict. No test ran.`;
export const metAtCommit = ({ ref, commit }: MergedInto): string => `The factory was about to commit your change onto ${ref} (${short(commit)}), and the two conflict. Nothing was committed.`;

export function conflictFixContent(into: MergedInto, reviewed: string, said: readonly string[], met: string = metInTests(into)): string {
  const { ref } = into;
  const [base, commit] = [short(into.base), short(into.commit)];
  const lines: string[] = [];
  let bytes = 0;
  for (const line of said.slice(0, MAX_SAID)) {
    bytes += Buffer.byteLength(line, 'utf8');
    if (bytes > MAX_SAID_BYTES) {
      break;
    }
    lines.push(`- ${line}`);
  }
  if (said.length > lines.length) {
    lines.push(`- and ${said.length - lines.length} more`);
  }
  return [
    `${met} Your worktree now stands on ${ref} (${commit}) with your change merged in, uncommitted. Git says:`,
    '',
    ...lines,
    '',
    `In a file with conflict markers, ${ref}'s version stands between \`<<<<<<<\` and \`=======\`, yours between \`=======\` and \`>>>>>>>\`. Resolve every conflict so that both sides stay: the reviewed behaviour of your change and what ${ref} brought (\`git diff ${base} ${commit}\`). \`git show ${short(reviewed)}:<path>\` shows a file as the reviewers saw it. Read each file again before you edit it, and leave no conflict marker. Change other files only as far as the merge needs it. Run no Git command that writes.`,
  ].join('\n');
}
