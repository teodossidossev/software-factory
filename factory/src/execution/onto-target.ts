// The job's worktree brought onto its target before a Fix that the tests step asks for on a run of the
// workflow engine: after a run of the tests on the merge that failed, and after a merge that conflicts.
// movesOnto says whether the worktree may go there, conflictAt gives the merge as Git writes it,
// moveOnto makes the move, and failedRunFix and conflictFixContent write what the Implementer is told.
// After the turn, markersLeft finds the conflict markers it left, and mergedBaseline gives the delta round
// what it measures from (turns.ts).
//
// The move is two steps: the files (the merge's tree, uncommitted) with job.json's base_commit, then the
// branch, a reset that keeps the files. The base is saved before the branch moves, because a Restart is
// refused while the branch has a commit beyond the job's base (shared.ts's restartableBranch): with the
// new base saved first, neither the old branch nor the moved one has any. Where the worktree goes is
// saved with the Fix (fix-history.ts's Onto), so a move that was cut off is made again whole by a second
// call: before the base was saved every step again, over what the cut left in the files; after it only
// the reset, which changes nothing when it was done already.
import { isUtf8 } from 'node:buffer';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Onto } from '../fix-history.js';
import { type GitResult, runGit } from '../git.js';
import type { FileChange, IterationMeta, Job } from '../jobs.js';
import { type CheckWorktreeOptions, GIT_TIMEOUT_MS as MERGE_TIMEOUT_MS } from '../merge-check.js';
import { GIT_TIMEOUT_MS, gitFailure } from '../mr.js';
import { worktreeTree } from '../guard.js';
import { included, treeChanges } from '../patch.js';
import type { Marks } from '../rules.js';
import { durationText, type MergedInto, testsFixContent, type TestsRecord } from '../test-command.js';
import { ignoredInTheWay } from './auto-land-recovery.js';
import { onOwnBranch } from './delivery-effects.js';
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
const DEFAULT_MARKER = 7; // the length of Git's conflict markers without conflict-marker-size
// The most of Git's messages that a conflict's Fix quotes; both keep the text within a Fix's size.
const MAX_SAID = 50;
const MAX_SAID_BYTES = 32 * 1024;

const short = (oid: string): string => oid.slice(0, 12);
const oneLine = (text: string): string => text.replace(/\s*[\r\n]\s*/gu, ' ').trim();
const entries = (output: Buffer, names: BufferEncoding = 'utf8'): string[] => output.toString(names).split('\0').filter((entry) => entry !== '');

// How a list reads its names, which may be in any bytes. By default a byte that is not UTF-8 becomes U+FFFD,
// so a name may read like another file's. exact: such a name throws. bytes: one character for each byte.
interface Listing {
  names?: 'exact' | 'bytes';
  settings?: readonly string[];
  env?: Record<string, string>;
}

// The entries of a NUL-separated list; throws when Git fails or the list is too long.
async function list(cwd: string, args: string[], { names, settings = [], env = {} }: Listing = {}): Promise<string[]> {
  const result = await runGit(cwd, [...settings, ...args], MAX_LIST_BYTES + 1, GIT_TIMEOUT_MS, env); // cut once it reaches its bound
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

// Why the move from the reviewed tree to tree would lose something in the worktree that no review showed:
// Git itself is asked, on an index of its own that has the reviewed tree and none of the marks of the
// worktree's (--assume-unchanged, --skip-worktree). Every file of the reviewed tree must be there as that
// has it, since the move writes each one that is not. Then Git tries the move without making it (-n): a
// file in the way refuses it, and so does any warning, which is all it says of a folder it cannot list.
// What Git's ignore rules name it would overwrite without a word: standingWhere.
async function wouldLose(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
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
    const read = await git(['read-tree', reviewed]);
    if (read.code !== 0) {
      return gitFailure(['read-tree'], read);
    }
    await git(['update-index', '-q', '--refresh']); // its exit code says only that files differ
    const edited = await firstEdited(cwd, env);
    if (edited !== undefined) {
      return `${edited} is not as the reviewers saw it`;
    }
    const tried = await git(['read-tree', '-m', '-u', '-n', reviewed, tree]);
    if (tried.code !== 0 || tried.stderr !== '') {
      return `Git would not make the move: ${oneLine(tried.stderr).slice(0, 500) || 'it gave no reason'}`;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const standing = await standingWhere(cwd, reviewed, tree);
  return standing === undefined ? undefined : `the merge would overwrite ${standing}, which no review showed`;
}

// The first file of the index in env that is not in the worktree as the index has it. A file with just the
// bytes of its object is, though Git calls it changed: one committed with other line ends than .gitattributes asks for.
async function firstEdited(cwd: string, env: Record<string, string>): Promise<string | undefined> {
  const raw = await list(cwd, ['diff-files', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=all'], { names: 'bytes', settings: MOVE_SETTINGS, env });
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [before = '', after, oid] = raw[index]!.split(' ');
    const name = Buffer.from(raw[index + 1]!, 'latin1');
    const path = name.toString('utf8');
    const sameKind = before === `:${after}` && after!.startsWith('100') && isUtf8(name); // a regular file, not a link
    if (!sameKind || (await runGit(cwd, ['hash-object', '--no-filters', '--', path], undefined, GIT_TIMEOUT_MS)).stdout.toString('utf8').trim() !== oid) {
      return path;
    }
  }
  return undefined;
}

// The first thing in the worktree that stands where tree has a file and the reviewed tree has none, or in a
// folder's place on the way there: looked up by its name in bytes, so nothing has to list or name it. The
// reviewed files that the merge removes may stand there; a folder with nothing but those is not in the way.
// tree is asked, not the target alone: a conflict of a file with a folder gets a name there (spot~<commit>)
// that neither side has.
async function standingWhere(cwd: string, reviewed: string, tree: string): Promise<string | undefined> {
  const moved = await differences(cwd, reviewed, tree, { names: 'bytes' });
  const removed = new Set(moved.filter(({ after }) => after === NO_MODE).map(({ path }) => path));
  const at = (path: string): Buffer => Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from(path, 'latin1')]);
  const look = async (path: string): Promise<'nothing' | 'folder' | 'file'> => (removed.has(path) ? 'nothing' : lstat(at(path)).then(
    (info) => (info.isDirectory() ? 'folder' : 'file'),
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'nothing' : Promise.reject(error)),
  ));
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
  for (const { path } of moved.filter(({ before }) => before === NO_MODE)) {
    let free = false; // nothing is at a folder on the way, so nothing below it either
    for (let end = path.indexOf('/'); end >= 0 && !free; end = path.indexOf('/', end + 1)) {
      const folder = path.slice(0, end);
      if (passed.has(folder)) {
        continue;
      }
      const found = await look(folder);
      // A repository of its own is no folder of this one.
      if (found === 'file' || (found === 'folder' && (await look(`${folder}/.git`)) !== 'nothing')) {
        return Buffer.from(folder, 'latin1').toString('utf8');
      }
      free = found === 'nothing';
      if (!free) {
        passed.add(folder);
      }
    }
    if (!free && (await holds(path))) {
      return Buffer.from(path, 'latin1').toString('utf8');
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

// Whether the job's worktree may go onto into.commit: its run takes the Fix on its frozen workflow
// (takesGuardFix), is in no landing's recovery and needs no design proof; the merge is of the job's and
// the iteration's base and of the job's target; that target changed no submodule and no .gitignore; and,
// under one hold of the workspace's Git lock, the worktree is on the job's branch, has none of the settings
// in STAYS_WITH on, holds the reviewed tree, and no ignored file stands where the target brings one. tree:
// the files the worktree would get, once the merge is known; then the move would lose nothing that no
// reviewer saw (wouldLose), each name of the merged change is in UTF-8, and none drops out of the change
// there (droppedOnTarget). Before a Fix is saved it is always asked with the tree. It changes nothing in the
// worktree; what cannot be read counts as no and is logged (a design policy that cannot be read needs the
// proof). Asked without the operation lock it is a look: the caller that writes asks again under it.
export async function movesOnto(ports: OntoPorts, job: Job, into: MergedInto, tree?: string): Promise<boolean> {
  const { worktree } = job;
  const no = (why: string): false => {
    console.error(`${job.workspace}/${job.ticket}: the worktree stays on its base, not on ${into.ref} (${short(into.commit)}): ${why}`);
    return false;
  };
  try {
    if (worktree === null || job.landing_recovery !== undefined || (await ports.settings.steps?.takesGuardFix?.(job)) !== true) {
      return false;
    }
    if (await needsProof(ports.store.jobs, job)) {
      return no('the run needs a design proof');
    }
    const meta = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration);
    if (into.base !== job.base_commit || into.base !== meta.base_commit || into.commit !== job.target_commit) {
      return no('the merge is of another base or target');
    }
    const differs = await firstUnmovable(worktree, into.base, into.commit);
    if (differs !== undefined) {
      return no(`it changed ${differs}`);
    }
    return await ports.locks.gitLocked(job.workspace, async () => {
      if (!(await onOwnBranch(worktree, job))) {
        return no(`the worktree is not on ${job.branch}`);
      }
      const setting = await settingInTheWay(worktree);
      if (setting !== undefined) {
        return no(`${setting} is on, so Git could leave out a file of the merge there`);
      }
      const reviewed = await worktreeTree(worktree, into.base);
      if (reviewed !== meta.commit_tree) {
        return no('the worktree does not hold the reviewed change');
      }
      const ignored = await ignoredInTheWay(worktree, into.commit);
      if (ignored !== undefined) {
        return no(ignored);
      }
      if (tree === undefined) {
        return true;
      }
      // The reviewed tree is built from Git's lists of the worktree, which leave some files out: this asks without them.
      const lost = await wouldLose(worktree, reviewed, tree);
      if (lost !== undefined) {
        return no(lost);
      }
      // The change as it will stand on the target. The next iteration's tree is built from a list that reads a
      // name that is not UTF-8 as another's (patch.ts's changedPaths), so with one the file could drop out.
      const merged = await differences(worktree, into.commit, tree, { names: 'exact' });
      const dropped = await droppedOnTarget(worktree, merged);
      return dropped === undefined || no(`the change would lose ${dropped} there: a file of the Task directory, one with a credential's name, a submodule or an ignored file is no part of a change`);
    });
  } catch (error) {
    return no(error instanceof Error ? error.message : String(error));
  }
}

// The merge of the commit change into into.commit as Git writes it, in the workspace's checkout: the tree
// with its conflict markers, the files in conflict, and what Git says of each conflict, one line each,
// the target's commit named as its ref and the change's as "your change" (after a "~" either is part of a
// file's name). Under the merge's own Git lock, time limit and signal. Throws when Git does not end in a
// conflict that names a file, a merge without one among it, and for a name that is not UTF-8.
export async function conflictAt(options: CheckWorktreeOptions, into: MergedInto, change: string): Promise<{ onto: Onto; said: string[] }> {
  const args = ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '-z', into.commit, change];
  const limit = options.gitTimeoutMs ?? MERGE_TIMEOUT_MS;
  const { code, stdout, stderr, truncated } = await options.gitLocked(() => runGit(options.checkout, args, MAX_LIST_BYTES, limit, {}, undefined, options.signal));
  if (truncated || code === null) {
    throw new Error(truncated ? `git merge-tree wrote more than ${MAX_LIST_BYTES} bytes` : `git merge-tree did not finish within ${durationText(limit)}`);
  }
  if (code !== 1) {
    throw new Error(code === 0 ? 'git merge-tree found no conflict' : gitFailure(args, { code, stdout, stderr }));
  }
  // The tree and the files, up to the first empty entry; then the messages.
  const end = stdout.indexOf('\0\0');
  const [tree = '', ...files] = new TextDecoder('utf-8', { fatal: true }).decode(stdout.subarray(0, Math.max(end, 0))).split('\0');
  if (files.length === 0) {
    // Git ends so for a commit it does not have too.
    throw new Error(stderr.trim() === '' ? 'git merge-tree named no file in conflict' : gitFailure(args, { code, stdout, stderr }));
  }
  const named = (text: string): string => oneLine(text)
    .replace(new RegExp(`(?<!~)${into.commit}`, 'gu'), () => into.ref)
    .replace(new RegExp(`(?<!~)${change}`, 'gu'), 'your change');
  // Each message: how many paths, the paths, its type, its text.
  const fields = stdout.subarray(end + 2).toString('utf8').split('\0');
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

// The worktree on onto.target with the files of onto.tree, uncommitted: the job with its new base_commit,
// saved (the header: the order, and what a second call does). Nothing is staged or committed, and ignored
// files stay. A worktree that is not on the job's branch throws before anything changes. A Git command that
// fails, takes longer than Commit's or cannot start throws where the move stands then, and so does one that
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
    let moved = job;
    if (job.base_commit !== onto.target) {
      const reviewed = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration).then((meta) => meta.commit_tree, (error: unknown) => void console.error(error));
      if (reviewed === undefined) {
        throw new Error(`the tree recorded for iteration ${job.iteration} cannot be read, so the worktree was not moved onto ${short(onto.target)}`);
      }
      await git(['read-tree', reviewed]);
      await git(['update-index', '-q', '--refresh'], false); // its exit code says only that files differ
      // As in its trial, any word is a failure: of a file it could not delete or write Git may only warn.
      const files = ['read-tree', '--reset', '-u', onto.tree];
      const written = await git(files);
      if (written.stderr !== '') {
        throw new Error(gitFailure(files, written));
      }
      moved = { ...job, base_commit: onto.target };
      await ports.store.jobs.write(moved);
    }
    await git(['reset', '-q', '--mixed', onto.target]);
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

// The text of a conflict's Fix. reviewed: the iteration's commit_tree; said: conflictAt's.
export function conflictFixContent(into: MergedInto, reviewed: string, said: readonly string[]): string {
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
    `The factory merged your change into ${ref} as it is now (${commit}) to test it there, and the two conflict. No test ran. Your worktree now stands on ${ref} (${commit}) with your change merged in, uncommitted. Git says:`,
    '',
    ...lines,
    '',
    `In a file with conflict markers, ${ref}'s version stands between \`<<<<<<<\` and \`=======\`, yours between \`=======\` and \`>>>>>>>\`. Resolve every conflict so that both sides stay: the reviewed behaviour of your change and what ${ref} brought (\`git diff ${base} ${commit}\`). \`git show ${short(reviewed)}:<path>\` shows a file as the reviewers saw it. Read each file again before you edit it, and leave no conflict marker. Change other files only as far as the merge needs it. Run no Git command that writes.`,
  ].join('\n');
}
