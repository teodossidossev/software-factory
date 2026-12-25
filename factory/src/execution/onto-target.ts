// The job's worktree brought onto its target before a Fix of a run on the workflow engine. The tests step
// asks for it after a run of the tests on the merge that failed and after a merge that conflicts, Commit
// after its rebase stopped on a conflict. movesOnto (the tests step) and whyItStays (Commit) say whether the
// worktree may go there, conflictAt gives the merge as Git writes it, moveOnto makes the move, and
// failedRunFix and conflictFixContent write what the Implementer is told. After the turn, markersLeft finds
// the conflict markers it left, and mergedBaseline gives the delta round what it measures from (turns.ts).
// mergeTreeAt makes the merge that conflictAt reads, and a clean one for the tests step's run of a part.
//
// At Commit the reviewed change is a commit by then, in a stopped rebase: backToBase aborts that and puts the
// change back on its base, uncommitted, before anything else is asked. abortLeftRebase aborts the rebase that
// a cut left there, for a message (user-turns.ts).
//
// The move is two steps: the files (the merge's tree, uncommitted) with job.json's base_commit, then the
// branch, a reset that keeps the files. The base is saved before the branch moves, because a Restart is
// refused while the branch has a commit beyond the job's base (shared.ts's restartableBranch): with the
// new base saved first, neither the old branch nor the moved one has any. Where the worktree goes is
// saved with the Fix (fix-history.ts's Onto), so a move that was cut off is made again whole by a second
// call: before the base was saved every step again, over what the cut left in the files; after it only
// the branch and the index, which changes nothing when it was done already. A stop may lie between the two
// calls, so each looks first at what a person did to the branch and the files since (moveOnto).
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

// The title of a conflict's Fix: ## Fix N: Conflict.
export const CONFLICT_TITLE = 'Conflict';

export interface OntoPorts {
  store: JobStorePort;
  settings: Pick<SettingsPort, 'steps'>;
  locks: Pick<LockPort, 'gitLocked'>;
}

// The bound of a list of paths, and of the merge's output: one that is longer counts as not read.
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const SUBMODULE_MODE = '160000';
const NO_MODE = '000000';
const UNKNOWN_OPTION = 129; // Git's exit code for an option it does not know
const DEFAULT_MARKER = 7; // the length of Git's conflict markers without conflict-marker-size
// The most of Git's messages that a conflict's Fix quotes; both keep the text within a Fix's size.
const MAX_SAID = 50;
const MAX_SAID_BYTES = 32 * 1024;

const short = (oid: string): string => oid.slice(0, 12);
const oneLine = (text: string): string => text.replace(/\s*[\r\n]\s*/gu, ' ').trim();
const entries = (output: Buffer, names: BufferEncoding = 'utf8'): string[] => output.toString(names).split('\0').filter((entry) => entry !== '');

// The output of a Git command that must succeed, within Commit's time limit.
async function gitText(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  return result.stdout.toString('utf8').trim();
}

// The commit a branch holds, within the same limit; undefined when Git finds none. Any other failure throws.
async function commitOf(cwd: string, branch: string): Promise<string | undefined> {
  const args = ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`];
  const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
  if (result.code !== 0 && result.code !== 1) {
    throw new Error(gitFailure(args, result));
  }
  return result.code === 0 ? result.stdout.toString('utf8').trim() : undefined;
}

// How a list reads its names, which may be in any bytes. By default a byte that is not UTF-8 becomes U+FFFD,
// so a name may read like another file's. exact: such a name throws. bytes: one character for each byte.
interface Listing {
  names?: 'exact' | 'bytes';
  settings?: readonly string[];
  env?: Record<string, string>;
  signal?: AbortSignal;
}

// The entries of a NUL-separated list; throws when Git fails or the list is too long.
async function list(cwd: string, args: string[], { names, settings = [], env = {}, signal }: Listing = {}): Promise<string[]> {
  const result = await runGit(cwd, [...settings, ...args], MAX_LIST_BYTES + 1, GIT_TIMEOUT_MS, env, undefined, signal); // cut once it reaches its bound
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

// A path that differs between two commits or trees, with its mode in each (NO_MODE: it is not there).
interface Difference {
  path: string;
  before: string;
  after: string;
}

// Every path that differs between two commits or trees, submodules too.
async function differences(cwd: string, from: string, to: string, listing?: Listing): Promise<Difference[]> {
  const raw = await list(cwd, ['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', from, to], listing);
  return Array.from({ length: Math.floor(raw.length / 2) }, (_, index) => {
    const [before = '', after = ''] = raw[index * 2]!.slice(1).split(' '); // after its ":"
    return { path: raw[index * 2 + 1]!, before, after };
  });
}

// The first submodule or .gitignore that differs between two commits: the worktree keeps the submodules
// it was made with, and other ignore rules would take a new file out of the change or an ignored one in.
async function firstUnmovable(cwd: string, from: string, to: string): Promise<string | undefined> {
  return (await differences(cwd, from, to))
    .find(({ path, before, after }) => before === SUBMODULE_MODE || after === SUBMODULE_MODE || path.split('/').at(-1) === '.gitignore')?.path;
}

// The settings of the trial of the move (wouldLose) and of the move itself (moveOnto), the same for both, so
// what the trial says holds for the move. With them Git looks at every file under its own name and marks
// none as unchanged, whatever the user or the repository has set (runGit keeps core.fsmonitor off); an index
// is written whole, with no part in the repository's folder; a submodule's files are its own.
const MOVE_SETTINGS = ['core.ignoreCase=false', 'core.ignoreStat=false', 'core.sparseCheckout=false', 'core.untrackedCache=false', 'core.splitIndex=false', 'submodule.recurse=false']
  .flatMap((setting) => ['-c', setting]);

// The settings under which the next iteration's change could leave out a file of the merge, whatever the move
// itself does: Git takes no edit of a file outside a sparse checkout's selection into an index, and with
// core.ignoreCase it takes two names that differ only in case for one. With either on the worktree stays.
const STAYS_WITH = ['core.sparseCheckout', 'core.ignoreCase'];

// The first of STAYS_WITH that is on for the worktree; throws when Git cannot tell.
async function settingInTheWay(cwd: string): Promise<string | undefined> {
  for (const setting of STAYS_WITH) {
    const args = ['config', '--type=bool', '--get', setting];
    const result = await runGit(cwd, args, undefined, GIT_TIMEOUT_MS);
    if (result.code !== 0 && result.code !== 1) { // 1: not set
      throw new Error(gitFailure(args, result));
    }
    if (result.stdout.toString('utf8').trim() === 'true') {
      return setting;
    }
  }
  return undefined;
}

// The two reasons that name a file, its name in bytes.
const readable = (path: string): string => Buffer.from(path, 'latin1').toString('utf8');
const unseen = (path: string): string => `${readable(path)} is not as the reviewers saw it`;
const overwrites = (path: string | undefined): string | undefined => (path === undefined ? undefined : `the merge would overwrite ${readable(path)}, which no review showed`);

// Work on an index of its own that has tree and none of the marks of the worktree's (--assume-unchanged,
// --skip-worktree), with the settings of the move; git: a command on it, which throws when it did not finish.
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
    await git(['update-index', '-q', '--refresh']); // its exit code says only that files differ
    return await work(git, env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Why the move from the reviewed tree to tree would lose something in the worktree that no review showed:
// Git itself is asked, on an index that has the reviewed tree (onIndexOf). Every file of the reviewed tree
// must be there as that has it, since the move writes each one that is not. Then Git tries the move without
// making it (-n): a file in the way refuses it, and so does any warning, which is all it says of a folder it
// cannot list. What Git's ignore rules name it would overwrite without a word: standingWhere.
async function wouldLose(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
  const why = await onIndexOf(cwd, reviewed, async (git, env) => {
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

// A file that Git calls changed between an index and the worktree: its name in bytes, its mode in both
// (after is NO_MODE when it is missing in the worktree) and its object in the index.
interface Edited {
  path: string;
  before: string;
  after: string;
  oid: string;
}

// The files that Git calls changed between the index in env and the worktree.
async function editedIn(cwd: string, env: Record<string, string>): Promise<Edited[]> {
  const raw = await list(cwd, ['diff-files', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=all'], { names: 'bytes', settings: MOVE_SETTINGS, env });
  return Array.from({ length: Math.floor(raw.length / 2) }, (_, index) => {
    const [before = '', after = '', oid = ''] = raw[index * 2]!.slice(1).split(' '); // after its ":"
    return { path: raw[index * 2 + 1]!, before, after, oid };
  });
}

// Whether a file that Git calls changed has just the bytes of its object all the same, as one committed with
// other line ends than .gitattributes asks for.
async function sameBytes(cwd: string, { path, before, after, oid }: Edited): Promise<boolean> {
  const sameKind = before === after && after.startsWith('100') && isUtf8(Buffer.from(path, 'latin1')); // a regular file, not a link
  return sameKind && (await runGit(cwd, ['hash-object', '--no-filters', '--', readable(path)], undefined, GIT_TIMEOUT_MS)).stdout.toString('utf8').trim() === oid;
}

// The attributes (line ends, filters) of a tree in place of the worktree's, whose .gitattributes a cut may have
// left in either version. A Git before 2.41 does not know this and keeps to the worktree's.
const attributesOf = (tree: string): Record<string, string> => ({ GIT_ATTR_SOURCE: tree });

// Whether the file is as Git writes its object of tree to a worktree, or the beginning of that: Git was cut off
// in it. Whole it may still read as changed, where the line ends of the object are mixed.
async function asWritten(cwd: string, tree: string, { path, before, after, oid }: Edited): Promise<boolean> {
  if (!after.startsWith('100') || !isUtf8(Buffer.from(path, 'latin1'))) {
    return false;
  }
  const whole = await runGit(cwd, ['cat-file', '--filters', `--path=${readable(path)}`, oid], MAX_LIST_BYTES, GIT_TIMEOUT_MS, attributesOf(tree));
  const written = await readFile(join(cwd, readable(path)));
  return whole.code === 0 && !whole.truncated && whole.stdout.subarray(0, written.length).equals(written) && (written.length < whole.stdout.length || before === after);
}

// Why a move from the reviewed tree to tree, which may have been cut off in the files before, would lose
// something: as wouldLose, but a path that differs between the two may also be as a cut leaves it, which is as
// tree has it, missing, or cut short. One that a person deleted or cut short is not told from that, whether a
// move had begun or not: the move brings it back as tree has it.
async function wouldLoseAgain(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
  const editedFrom = (from: string): Promise<Edited[]> => onIndexOf(cwd, from, async (_git, env) => {
    // Once more with the attributes of from: what is unchanged by either counts as unchanged.
    await runGit(cwd, [...MOVE_SETTINGS, 'update-index', '-q', '--refresh'], undefined, GIT_TIMEOUT_MS, { ...env, ...attributesOf(from) });
    return editedIn(cwd, env);
  });
  const moved = new Map((await differences(cwd, reviewed, tree, { names: 'bytes' })).map((one) => [one.path, one]));
  const fromTree = new Map((await editedFrom(tree)).map((file) => [file.path, file]));
  const missing = (path: string): boolean => fromTree.get(path)?.after === NO_MODE;
  // Of a path that tree has: whether the move wrote it, whole or not.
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
  // Git calls a file missing too when a folder stands in its place, or something else on the way to it.
  const paths = [...moved.keys()];
  return overwrites(await standingWhere(cwd, paths.filter(missing), new Set(paths.filter((path) => !missing(path)))));
}

// The first thing in the worktree, its name in bytes, that stands at one of paths, where the merge brings a
// file, or in a folder's place on the way there: looked up by its name in bytes, so nothing has to list or name
// it. A file or a link at a path of own may stand there (a reviewed file that the merge removes); a folder in its
// place is looked through like every other one, and one that is empty or has nothing but those files is not in
// the way. paths are of the merge's tree, not of the target alone: a conflict of a file with a folder gets a name
// there (spot~<commit>) that neither side has.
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
  const passed = new Set<string>(); // the folders on the way to an earlier file
  for (const path of paths) {
    let free = false; // nothing is at a folder on the way, so nothing below it either
    for (let end = path.indexOf('/'); end >= 0 && !free; end = path.indexOf('/', end + 1)) {
      const folder = path.slice(0, end);
      if (passed.has(folder)) {
        continue;
      }
      const found = await look(folder);
      // A repository of its own is no folder of this one.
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

// A path of the merged change (what differs between the target and the merge's tree) that the next
// iteration's change would leave out without a word, asked of the rule that builds a change (patch.ts's
// included) and of what its lists leave out besides: a submodule (mr.ts's commitPaths), and a file that the
// target does not track and the ignore rules name (tracked on the base and removed by the target, or a name
// that Git made for a conflict). A sandbox placeholder, which they skip too, is never written by Git.
async function droppedOnTarget(cwd: string, merged: Difference[]): Promise<string | undefined> {
  const dropped = merged.find(({ path, after }) => !included(path) || after === SUBMODULE_MODE)?.path;
  const added = merged.filter(({ before }) => before === NO_MODE);
  if (dropped !== undefined || added.length === 0) {
    return dropped;
  }
  const args = ['check-ignore', '--no-index', '-z', '--stdin'];
  const result = await runGit(cwd, args, MAX_LIST_BYTES, GIT_TIMEOUT_MS, {}, added.map(({ path }) => `${path}\0`).join(''));
  if (result.code !== 0 && result.code !== 1) { // 1: none is ignored
    throw new Error(gitFailure(args, result));
  }
  return entries(result.stdout)[0];
}

// Whether the job's worktree may go onto into.commit, as the tests step asks: its run takes the Fix on its
// frozen workflow (takesGuardFix) and is in no landing's recovery, and nothing speaks against it
// (whyItStays; before a Fix is saved it is always asked with the tree). A reason, and what cannot be read,
// counts as no and is logged. Asked without the operation lock it is a look: the caller that writes asks
// again under it.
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

// Why the job's worktree may not go onto into.commit; undefined: it may. Reads only; an error passes through.
// It may when the merge is of the job's and the iteration's base and of the job's target; that target changed
// no submodule and no .gitignore; and, under one hold of the workspace's Git lock, the worktree is on the
// job's branch, has none of the settings in STAYS_WITH on, holds the reviewed tree, and no ignored file stands
// where the target brings one. tree: the files the worktree would get, once the merge is known; then the move
// would lose nothing that no reviewer saw (wouldLose), each name of the merged change is in UTF-8, and none
// drops out of the change there (droppedOnTarget).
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
    // The reviewed tree is built from Git's lists of the worktree, which leave some files out: this asks without them.
    const lost = await wouldLose(worktree, reviewed, tree);
    if (lost !== undefined) {
      return lost;
    }
    // The change as it will stand on the target. The next iteration's tree is built from a list that reads a
    // name that is not UTF-8 as another's (patch.ts's changedPaths), so with one the file could drop out.
    const merged = await differences(worktree, into.commit, tree, { names: 'exact' });
    const dropped = await droppedOnTarget(worktree, merged);
    return dropped === undefined ? undefined : `the change would lose ${dropped} there: a file of the Task directory, one with a credential's name, a submodule or an ignored file is no part of a change`;
  });
}

// The reviewed change back on its base, uncommitted, after Commit's rebase stopped: the commit that held it.
// The rebase is aborted, then the branch goes from that commit to the job's base and the index with it; the
// files stay. Only the factory's own commit is taken off the branch: it has the reviewed tree and the base as
// its one parent, and in a run that needs a design proof its exact OID is recorded (own-commits). Any other
// stays, and this throws. All in one hold of the workspace's Git lock; only under the operation lock.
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
    await git(['update-ref', '-m', 'reset: the reviewed change back on its base', branch, base, commit]); // refused when the branch moved meanwhile
    await git(['reset', '-q', '--mixed']);
    return commit;
  });
}

// What Git keeps of the rebase in progress in the worktree under name, for either way it rebases; '' for nothing.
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

// Whether the rebase in progress runs the factory's own command after each commit, as only the rebase of a run
// that needs a design proof does (delivery-effects.ts's ownCommits). No rebase of a person's has it.
const runsOwnExec = async (worktree: string): Promise<boolean> =>
  new RegExp(`^(exec|x) .*${REBASE_ACTION} `, 'mu').test(`${await rebaseState(worktree, 'done')}\n${await rebaseState(worktree, 'git-rebase-todo')}`);

// The rebase in progress aborted, with the branch left at the commit it holds; whether there was one. Git's own
// abort puts the branch back where the rebase began, over a commit that a person put on it since; abortRebase
// keeps such a commit only for a rebase with the factory's exec. For any other the worktree goes back onto the
// branch here. A branch without a commit is made again where the rebase began, which Git refuses while there is
// one: this throws then, with nothing changed. The entries of this in HEAD's reflog are the factory's, so one
// that is cut off is made again. Git's own abort is left the one thing only it does: the changes it put aside
// before the rebase (rebase.autoStash) back into the worktree, while the branch is where the rebase began.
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
    await gitText(worktree, ['update-ref', ...said, branch, began, '']);
    held = began;
  }
  if (held === began && (await rebaseState(worktree, 'autostash')) !== '') {
    return abortRebase(worktree);
  }
  await gitText(worktree, ['update-ref', '--no-deref', ...said, 'HEAD', held]); // on no branch, so the reset moves none
  await gitText(worktree, ['reset', '-q', '--hard']);
  await gitText(worktree, ['symbolic-ref', ...said, 'HEAD', branch]);
  await gitText(worktree, ['rebase', '--quit']);
  return true;
}

// The entry that abortRebase writes in HEAD's reflog when it aborts a rebase with the factory's exec; Git's
// own abort says more in its entry.
const OWN_ABORT = 'rebase (abort)';

// Aborts a rebase in progress when it is the factory's own; whether it did. Only under the workspace's Git lock.
// Its own is one whose newest entry in HEAD's reflog is the factory's: a person who began the rebase, or went
// on with it, has another entry last. An abort by abortRebase of a rebase with the factory's exec that was cut
// off has that abort's entry last (it moves HEAD before it ends the rebase): it is done again whole, or the
// message's turn would go on in the rebase.
export async function abortLeftRebase(worktree: string): Promise<boolean> {
  if (!(await rebaseInProgress(worktree))) {
    return false;
  }
  const newest = await gitText(worktree, ['log', '-g', '-1', '--no-show-signature', '--format=%gs', 'HEAD']);
  return (newest.startsWith(REBASE_ACTION) || (newest === OWN_ABORT && (await runsOwnExec(worktree)))) && (await abortOnBranch(worktree));
}

// What the merges below use of a run's options: its checkout, Git lock, time limit and signal.
type MergeOptions = Pick<CheckWorktreeOptions, 'checkout' | 'gitLocked' | 'gitTimeoutMs' | 'signal'>;

// A merge as `git merge-tree -z` gives it: its tree, or a conflict's output, as Git wrote it: listed, the tree
// with the markers and at least one file in conflict, and messages, what Git says of each conflict.
export type MergedTree = { clean: true; tree: string } | { clean: false; listed: Buffer; messages: Buffer };

// The merge of the commit change into into.commit, in the workspace's checkout and without a worktree: no
// branch, index or file changes. mergeBase: the base that Git measures both from in place of the one it
// finds, for a change that sits on commits of another ticket (its rebase is --onto); it needs Git 2.40. Under
// the merge's own Git lock, time limit and signal. Throws when Git ends in neither a clean merge nor a
// conflict that names a file.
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
  // The tree and the files, up to the first empty entry; then the messages.
  const end = stdout.indexOf('\0\0');
  const listed = stdout.subarray(0, Math.max(end, 0));
  if (!listed.includes('\0')) {
    // Git ends so for a commit it does not have too.
    throw new Error(stderr.trim() === '' ? 'git merge-tree named no file in conflict' : gitFailure(args, { code, stdout, stderr }));
  }
  return { clean: false, listed, messages: stdout.subarray(end + 2) };
}

// The conflict of that merge (mergeTreeAt, with its parameters) as Git writes it: the tree with its conflict
// markers, the files in conflict, and what Git says of each conflict, one line each, the target's commit
// named as its ref and the change's as "your change" (after a "~" either is part of a file's name). Throws
// for a merge without a conflict too, and for a name that is not UTF-8.
export async function conflictAt(options: MergeOptions, into: MergedInto, change: string, mergeBase?: string): Promise<{ onto: Onto; said: string[] }> {
  const merged = await mergeTreeAt(options, into, change, mergeBase);
  if (merged.clean) {
    throw new Error('git merge-tree found no conflict');
  }
  const [tree = '', ...files] = new TextDecoder('utf-8', { fatal: true }).decode(merged.listed).split('\0');
  const named = (text: string): string => oneLine(text)
    .replace(new RegExp(`(?<!~)${into.commit}`, 'gu'), () => into.ref)
    .replace(new RegExp(`(?<!~)${change}`, 'gu'), 'your change');
  // Each message: how many paths, the paths, its type, its text.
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

// The first path by which a merge's tree has other submodules than into.commit: a submodule, or the .gitmodules
// that says where each is fetched from. A new worktree at such a tree would fetch, with the user's own access,
// from a remote that the change names, and register it in the repository's shared configuration.
export async function submodulesChanged({ checkout, signal }: Pick<MergeOptions, 'checkout' | 'signal'>, into: MergedInto, tree: string): Promise<string | undefined> {
  return (await differences(checkout, into.commit, tree, { signal }))
    .find(({ path, before, after }) => path === '.gitmodules' || before === SUBMODULE_MODE || after === SUBMODULE_MODE)?.path;
}

// The reviewed files in whose place the merge has a folder that a cut-off move made already. Git would warn
// that it cannot delete such a file, so the move made again takes each out of the index first.
async function foldersNow(cwd: string, reviewed: string, tree: string): Promise<string[]> {
  const removed = (await differences(cwd, reviewed, tree)).filter(({ after }) => after === NO_MODE).map(({ path }) => path);
  const isFolder = await Promise.all(removed.map((path) => lstat(join(cwd, path)).then((info) => info.isDirectory(), () => false)));
  return removed.filter((_path, index) => isFolder[index]);
}

// Whether the branch of a run that needs a design proof holds a commit that the factory left there, by its exact
// OID, as Commit asks before it starts (delivery-effects.ts's ownStart). A checkpoint that cannot be read throws.
async function leftByFactory({ store: { jobs } }: OntoPorts, job: Job, commit: string): Promise<boolean> {
  const dir = jobs.dir(job.workspace, job.ticket);
  const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
  return [checkpoint?.delivered_commit?.oid, checkpoint?.branch_tip, ...(await recordedCommits(dir))].includes(commit);
}

// Whether the commit was made before the Fix of the job's iteration was saved, for a run that needs no design
// proof: the factory has no record of its commits there. The branch may still hold an earlier one, whose change
// is in the worktree, and Commit too starts from the base whatever the branch holds. False when the time of the
// Fix cannot be read; a commit of the second in which it was saved counts as later.
async function madeBeforeFix({ store: { jobs } }: OntoPorts, job: Job, worktree: string, commit: string): Promise<boolean> {
  const saved = await stat(join(jobs.dir(job.workspace, job.ticket), fixPath({ kind: 'iteration', n: job.iteration }))).then((info) => info.mtimeMs, () => undefined);
  const made = Number(await gitText(worktree, ['log', '-1', '--no-show-signature', '--format=%ct', commit, '--']));
  return saved !== undefined && made < Math.floor(saved / 1000);
}

// The stop of a move that would lose what a person changed since the Fix was saved: a Retry goes on with the Fix.
const keepsTheirs = ({ workspace, ticket }: Job, { target }: Onto, why: string, how: string): FactoryError =>
  new FactoryError('mr_failed', scrubText(`The worktree was not moved onto ${short(target)}, because ${why.replace(/\.$/u, '')}. Nothing of it was changed. ${how} Then run sf retry ${workspace} ${ticket}.`));

// The worktree on onto.target with the files of onto.tree, uncommitted: the job with its new base_commit,
// saved (the header: the order, and what a second call does). Nothing is staged or committed, and ignored
// files stay. A worktree that is not on the job's branch throws before anything changes. So does one that a
// person changed since the Fix was saved (a stop may lie between): the branch holds another commit than the
// iteration's base, the target or an earlier one of the factory's (leftByFactory, madeBeforeFix), or a file that
// the move writes is neither as reviewed nor as a cut in a move leaves it (wouldLoseAgain, on every call: the
// index does not say whether a move began). What is only staged is not kept, as at every Commit. A Git command
// that fails, takes longer than Commit's or cannot start throws where the move stands then, and so does one that
// writes the files with a warning; a second call finishes it. Only under the operation lock.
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
      await git(['update-index', '-q', '--refresh'], false); // its exit code says only that files differ
      for (const path of await foldersNow(worktree, reviewed, onto.tree)) {
        await git(['update-index', '--force-remove', '--', path]);
      }
      // As in its trial, any word is a failure: of a file it could not delete or write Git may only warn.
      const files = ['read-tree', '--reset', '-u', onto.tree];
      const written = await git(files);
      if (written.stderr !== '') {
        throw new Error(gitFailure(files, written));
      }
      moved = { ...job, base_commit: onto.target };
      await ports.store.jobs.write(moved);
    }
    if (held !== onto.target) {
      await git(['update-ref', '-m', `reset: moving to ${onto.target}`, branch, onto.target, held]); // refused when the branch moved meanwhile
    }
    await git(['reset', '-q', '--mixed']);
    return moved;
  });
}

// The text of a failed run's Fix and, when its worktree moves first, where to: the merge the run was on,
// its commit and tree as the record has them. Otherwise the text of a worktree that stays, and no onto.
export async function failedRunFix(ports: OntoPorts, job: Job, record: TestsRecord): Promise<{ content: string; onto?: Onto }> {
  const { merged_into: into, tree } = record;
  if (into === undefined || tree === undefined || !(await movesOnto(ports, job, into, tree))) {
    return { content: testsFixContent(record) };
  }
  return { content: testsFixContent(record, true), onto: { target: into.commit, tree } };
}

// The clean iteration's meta.json as the round after a move without a conflict measures its delta from it
// (patch.ts's iterationDelta): the merge's tree on the target. Its file list also gets the merged change's
// files there: a file that the target renamed has the job's edit under a name the reviewed change never had,
// and a Fix that takes the edit back leaves that name in no other list. Throws when Git cannot list them.
export async function mergedBaseline(cwd: string, clean: IterationMeta, { target, tree }: Onto, marks: (path: string) => Marks): Promise<IterationMeta> {
  const merged = await treeChanges(cwd, target, tree, await list(cwd, ['diff', '--name-only', '-z', '--no-renames', target, tree]));
  const known = new Set(clean.files?.map((file) => file.path));
  const files = merged.filter((file) => !known.has(file.path)).map(({ path, status, added, removed }): FileChange => ({ path, status, ...marks(path), additions: added, deletions: removed }));
  return { ...clean, commit_tree: tree, base_commit: target, ...(clean.files === undefined ? {} : { files: [...clean.files, ...files] }) };
}

// The files of a conflict that still hold a marker line in tree, what the turn's end would publish: Git's
// own objects are read, never the worktree's files, so a link or a special file that the turn left there is
// not opened. A file's markers have the length that Git wrote into onto.tree, right before the target's id
// (conflict-marker-size in .gitattributes sets it); a merge driver of the user's may name its sides
// otherwise, and then Git's default length counts. A file without a marker there has none to leave.
export async function markersLeft(cwd: string, onto: Onto, tree: string): Promise<string[]> {
  const grep = async (of: string, path: string, options: string[], patterns: string[]): Promise<string[]> => {
    const args = ['grep', '-a', '-h', '-E', '--no-color', '--no-line-number', '--no-column', ...options, ...patterns.flatMap((pattern) => ['-e', pattern]), of, '--', `:(literal)${path}`];
    const result = await runGit(cwd, args, MAX_LIST_BYTES, GIT_TIMEOUT_MS, { LC_ALL: 'C' });
    if (result.truncated || (result.code !== 0 && result.code !== 1)) { // 1: no line matches
      throw new Error(gitFailure(args.slice(0, 1), result));
    }
    return result.stdout.toString('latin1').split('\n').filter((line) => line !== '');
  };
  const left: string[] = [];
  for (const path of onto.files ?? []) {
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

// What a conflict's Fix says first: how the factory met the conflict in the tests step, and at Commit.
const metInTests = ({ ref, commit }: MergedInto): string => `The factory merged your change into ${ref} as it is now (${short(commit)}) to test it there, and the two conflict. No test ran.`;
export const metAtCommit = ({ ref, commit }: MergedInto): string => `The factory was about to commit your change onto ${ref} (${short(commit)}), and the two conflict. Nothing was committed.`;

// The text of a conflict's Fix. reviewed: the iteration's commit_tree; said: conflictAt's; met: its first sentences.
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
