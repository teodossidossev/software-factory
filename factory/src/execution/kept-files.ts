// Stages files for sf restart --keep-files and merges them into the new worktree if needed.
// A failed save blocks restart. Check parent directories on both sides so a tracked link
// cannot redirect a copy outside the worktree.
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, type FileHandle, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import { FactoryError } from '../errors.js';
import { type GitResult, runGit } from '../git.js';
import { MAX_PATCH_BYTES } from '../patch.js';
import { isPlaceholder } from '../placeholders.js';
import { isForbidden } from '../repo-files.js';
import { TASK_DIR } from '../task-file.js';

// Paths are relative to the worktree.
export interface Kept {
  dir: string;
  paths: string[];
}

const COPY_CHUNK_BYTES = 64 * 1024;
const MAX_NAMED = 20;
// At this length runGit may have dropped warnings.
const MAX_WARNINGS = 4096;
const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const SUBMODULE_MODE = '160000';

interface Unsaved {
  path: string;
  why: string;
}

interface ToSave {
  paths: string[];
  failed: Unsaved[];
}

type Copied = { kind: 'copied' } | { kind: 'gone' } | { kind: 'skipped'; why: string };

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Use the system description when available to omit Node's host path from the reason.
function pathFreeReason(error: unknown): string {
  const { errno } = (error ?? {}) as NodeJS.ErrnoException;
  const known = errno === undefined ? undefined : getSystemErrorMap().get(errno);
  return known === undefined ? reason(error) : `${known[0]}: ${known[1]}`;
}

// A symlink or non-directory parent means gone on the source side and skipped on the destination.
async function realParents(root: string, segments: readonly string[], create: boolean): Promise<Copied | undefined> {
  for (let depth = 1; depth < segments.length; depth += 1) {
    const folder = join(root, ...segments.slice(0, depth));
    let info = await lstat(folder).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (info === undefined && !create) {
      return { kind: 'gone' };
    }
    if (info === undefined) {
      await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)));
      info = await lstat(folder);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return create ? { kind: 'skipped', why: `${segments.slice(0, depth).join('/')} is a link or not a folder` } : { kind: 'gone' };
    }
  }
  return undefined;
}

async function copyBytes(input: FileHandle, output: FileHandle): Promise<void> {
  const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
  for (;;) {
    const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      return;
    }
    for (let written = 0; written < bytesRead;) {
      const { bytesWritten } = await output.write(buffer, written, bytesRead - written, null);
      if (bytesWritten <= 0) {
        throw new Error('a write took no bytes');
      }
      written += bytesWritten;
    }
  }
}

// Replace the destination leaf without following it. Preserve symlinks as links and copy regular
// files with their permission bits. Opens and filesystem operations can throw.
export async function copyEntry(fromRoot: string, toRoot: string, path: string): Promise<Copied> {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { kind: 'skipped', why: 'not a plain relative path' };
  }
  const from = join(fromRoot, ...segments);
  const to = join(toRoot, ...segments);
  const refused = (await realParents(fromRoot, segments, false)) ?? (await realParents(toRoot, segments, true));
  if (refused !== undefined) {
    return refused;
  }
  let info;
  try {
    info = await lstat(from);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'gone' };
    }
    return { kind: 'skipped', why: `it could not be looked up: ${pathFreeReason(error)}` };
  }
  if (!info.isFile() && !info.isSymbolicLink()) {
    return { kind: 'skipped', why: 'not a regular file or a link' };
  }
  await rm(to, { force: true });
  if (info.isSymbolicLink()) {
    // Keep the raw link target, which may contain non-UTF-8 bytes.
    await symlink(await readlink(from, { encoding: 'buffer' }), to);
    return { kind: 'copied' };
  }
  const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await input.stat();
    if (!opened.isFile()) {
      return { kind: 'skipped', why: 'not a regular file' };
    }
    const output = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try {
        await copyBytes(input, output);
        await output.chmod(opened.mode & 0o777);
      } finally {
        await output.close();
      }
    } catch (error) {
      // Remove the partial copy on an I/O failure.
      await rm(to, { force: true });
      return { kind: 'skipped', why: `it could not be copied: ${pathFreeReason(error)}` };
    }
  } finally {
    await input.close();
  }
  return { kind: 'copied' };
}

// Treat a file replaced by a folder as deleted. Git lists ordinary contents separately but
// can omit the contents of a nested repository, so refuse that replacement.
async function becameFolder(worktree: string, baseCommit: string, path: string): Promise<boolean> {
  const folder = join(worktree, path);
  if (!(await lstat(folder).then((info) => info.isDirectory(), () => false))) {
    return false;
  }
  if (!(await lstat(join(folder, '.git')).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT'))) {
    return false;
  }
  const deleted = await runGit(worktree, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=D', baseCommit, '--', path]);
  return deleted.code === 0 && deleted.stdout.toString('utf8').split('\0').includes(path);
}

async function saveEntry(worktree: string, baseCommit: string, dir: string, path: string): Promise<Copied> {
  const copied = await copyEntry(worktree, dir, path).catch((error: unknown): Copied => ({ kind: 'skipped', why: pathFreeReason(error) }));
  return copied.kind === 'skipped' && (await becameFolder(worktree, baseCommit, path)) ? { kind: 'gone' } : copied;
}

// Use raw path bytes so a name that is not UTF-8 cannot be mistaken for another file.
type Found = 'gone' | 'unknown' | 'folder' | 'other';
async function lookUp(worktree: string, name: Buffer): Promise<Found> {
  const root = Buffer.from(`${worktree}/`);
  for (let end = name.indexOf('/'); ; end = name.indexOf('/', end + 1)) {
    const at = Buffer.concat([root, end < 0 ? name : name.subarray(0, end)]);
    const info = await lstat(at).catch((error: NodeJS.ErrnoException) => error);
    if (info instanceof Error) {
      return info.code === 'ENOENT' ? 'gone' : 'unknown';
    }
    if (end < 0) {
      return info.isDirectory() ? 'folder' : 'other';
    }
    if (!info.isDirectory()) {
      return 'gone';
    }
  }
}

// Ignore the last fragment of a cut NUL-delimited list.
function rawNames(list: Buffer): Buffer[] {
  const names: Buffer[] = [];
  let start = 0;
  for (let end = list.indexOf(0); end >= 0; end = list.indexOf(0, start)) {
    names.push(list.subarray(start, end));
    start = end + 1;
  }
  return names;
}

// Git can warn about a directory it skipped and exit successfully. Keep the warning even when
// its path cannot be parsed. Ignore the Task directory, which the save excludes.
function unopened(warnings: string): Unsaved[] {
  const start = "could not open directory '";
  const folders = warnings.split(/^warning: /m).filter((warning) => warning.startsWith(start)).map((warning) => warning.slice(start.length))
    .filter((rest) => !rest.startsWith(`${TASK_DIR}/`))
    .map((rest) => {
      const [, path, why] = /^([^]*\/)': ([^']+)$/.exec(rest.trimEnd()) ?? [];
      return { path: path ?? rest.trimEnd(), why: `it could not be listed${why === undefined ? '' : `: ${why}`}` };
    });
  return warnings.length < MAX_WARNINGS ? folders : [...folders, { path: 'the list of the new files', why: 'Git gave more warnings than are read' }];
}

// Count an indexed file replaced by an ordinary directory as gone. Git lists its contents.
async function lookUpFile(worktree: string, name: Buffer): Promise<Found> {
  const found = await lookUp(worktree, name);
  return found === 'folder' && (await lookUp(worktree, Buffer.concat([name, Buffer.from('/.git')]))) === 'gone' ? 'gone' : found;
}

interface IndexEntry {
  name: Buffer;
  info: string;
  submodule: boolean;
  hidden: boolean;
}

// Each NUL-delimited entry has a tag, mode, object and stage, then a tab and the raw path.
// Lowercase tags mark assume-unchanged entries. S marks skip-worktree.
function specialEntries(list: Buffer): IndexEntry[] {
  return rawNames(list).flatMap((line) => {
    const tab = line.indexOf('\t');
    const text = line.subarray(0, tab).toString('latin1');
    const entry = { name: line.subarray(tab + 1), info: text.slice(2), submodule: text.startsWith(SUBMODULE_MODE, 2), hidden: /^[a-zS]/.test(text) };
    return entry.submodule || entry.hidden ? [entry] : [];
  });
}

// Return truncated listings to the caller so it can report an incomplete save. Use consistent
// index and untracked-file settings regardless of the user's Git config.
async function gitList(worktree: string, args: string[], { maxBytes = MAX_PATCH_BYTES, env = {}, input }: { maxBytes?: number; env?: Record<string, string>; input?: string } = {}): Promise<GitResult> {
  // Suppress line-ending warnings so they cannot crowd out directory warnings.
  // Disable ignoreCase so an untracked name differing only in case still appears.
  const settings = ['core.safecrlf=false', 'core.ignoreStat=false', 'core.ignoreCase=false', 'diff.autoRefreshIndex=true', 'status.showUntrackedFiles=normal'];
  const result = await runGit(worktree, [...settings.flatMap((setting) => ['-c', setting]), ...args], maxBytes, undefined, { LC_ALL: 'C', ...env }, input);
  if (result.code !== 0 && !result.truncated) {
    throw new Error(`git ${args[0]} failed (${String(result.code)}): ${result.stderr.trim()}`);
  }
  return result;
}

// Compare assume-unchanged and skip-worktree files with a separate index. If that fails,
// count every candidate as changed so it gets saved or reported.
async function hiddenChanges(worktree: string, hidden: readonly IndexEntry[], tmpRoot: string): Promise<Buffer[]> {
  const changed: Buffer[] = [];
  const compared: IndexEntry[] = [];
  for (const entry of hidden) {
    const found = await (entry.submodule ? lookUp : lookUpFile)(worktree, entry.name);
    if (found === 'unknown' || (found === 'folder' && !entry.submodule)) {
      changed.push(entry.name);
    } else if (found !== 'gone') {
      compared.push(entry);
    }
  }
  if (compared.length === 0) {
    return changed;
  }
  let dir: string | undefined;
  try {
    // Git runs in the worktree, so give it an absolute index path.
    dir = await mkdtemp(join(resolve(tmpRoot), 'index-'));
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    // Quote raw bytes in octal so any filename survives update-index input.
    const quoted = (name: Buffer): string => `"${Array.from(name, (byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')}"`;
    // Disable split indexes so Git writes nothing to the real repository's index directory.
    const whole = ['-c', 'core.splitIndex=false'];
    await gitList(worktree, [...whole, 'update-index', '--index-info'], { env, input: compared.map(({ name, info }) => `${info}\t${quoted(name)}\n`).join('') });
    const differing = await gitList(worktree, [...whole, 'diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none'], { env, maxBytes: MAX_INDEX_BYTES });
    if (differing.truncated) {
      throw new Error('their list is too long to be read whole');
    }
    return [...changed, ...rawNames(differing.stdout)];
  } catch (error) {
    console.error(`warning: the files marked in the index of ${worktree} could not be compared, so all of them count as changed: ${reason(error)}`);
    return [...changed, ...compared.map(({ name }) => name)];
  } finally {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// Inspect a submodule against its own HEAD to catch files the parent Git diff cannot see.
// An empty failure path refers to the submodule itself.
async function submoduleFiles(worktree: string, name: Buffer, tmpRoot: string): Promise<ToSave> {
  const all = (why: string): ToSave => ({ paths: [], failed: [{ path: '', why }] });
  const found = await lookUp(worktree, name);
  // An empty folder is an uninitialized submodule. The parent diff handles replacement files.
  const entries = found === 'gone' || found === 'other' ? [] : await readdir(Buffer.concat([Buffer.from(`${worktree}/`), name])).catch(() => undefined);
  if (entries?.length === 0) {
    return { paths: [], failed: [] };
  }
  if (entries === undefined) {
    return all('the folder of a submodule that could not be listed');
  }
  if (!entries.includes('.git')) {
    return all('files in the folder of a submodule that is not set up');
  }
  if (!isUtf8(name)) {
    return all('files in the folder of a submodule whose name is not valid UTF-8');
  }
  const folder = join(worktree, name.toString('utf8'));
  try {
    // Require an empty prefix so Git cannot fall back to the enclosing repository.
    const top = await runGit(folder, ['rev-parse', '--is-inside-work-tree', '--show-prefix', 'HEAD']);
    const commit = top.code === 0 ? /^true\n\n([0-9a-f]+)\n$/.exec(top.stdout.toString('utf8'))?.[1] : undefined;
    if (commit !== undefined) {
      return await pathsToSave(folder, commit, tmpRoot);
    }
  } catch (error) {
    console.error(`warning: the submodule ${name.toString('utf8')} could not be listed: ${reason(error)}`);
  }
  return all('files in the folder of a submodule that Git cannot read');
}

// Pass an existing tmpRoot for temporary indexes. Report incomplete listings and paths the save
// cannot safely copy, including changes inside submodules.
async function pathsToSave(worktree: string, baseCommit: string, tmpRoot: string): Promise<ToSave> {
  // Use a byte-preserving key for each name.
  const key = (name: Buffer): string => name.toString('latin1');
  const index = await gitList(worktree, ['ls-files', '-v', '--stage', '-z'], { maxBytes: MAX_INDEX_BYTES });
  const special = specialEntries(index.stdout);
  const submodules: Array<{ name: Buffer; files: ToSave }> = [];
  for (const { name } of special.filter(({ submodule }) => submodule)) {
    submodules.push({ name, files: await submoduleFiles(worktree, name, tmpRoot) });
  }
  // Exclude unreadable submodules so one cannot break the whole diff. A glob stands in for
  // a non-UTF-8 name that cannot be passed as a literal, and may match other paths.
  const refused = submodules.filter(({ files }) => files.failed.length > 0).map(({ name }) => name);
  const without = refused.map((name) => (isUtf8(name) ? `:(exclude,literal)${name.toString('utf8')}` : `:(exclude,glob)${key(name).replace(/[^\w/-]/g, '?')}`));
  const tracked = await gitList(worktree, ['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', baseCommit, '--', ...without]);
  // Check the index too. The worktree diff can miss staged, intent-to-add or unmerged paths.
  const staged = await gitList(worktree, ['diff', '--cached', '--ita-visible-in-index', '--name-only', '-z', '--no-renames', '--diff-filter=AU', baseCommit]);
  const others = await gitList(worktree, ['ls-files', '--others', '--exclude-standard', '-z']);
  const paths: string[] = [];
  const failed: Unsaved[] = [];
  const names = new Map<string, { name: Buffer; untracked: boolean }>();
  const add = (name: Buffer, untracked = false): void => {
    if (!names.has(key(name))) {
      names.set(key(name), { name, untracked });
    }
  };
  rawNames(tracked.stdout).forEach((name) => add(name));
  rawNames(others.stdout).forEach((name) => add(name, true));
  for (const name of rawNames(staged.stdout)) {
    if ((await lookUpFile(worktree, name)) !== 'gone') {
      add(name);
    }
  }
  const hidden = special.filter((entry) => entry.hidden && !refused.some((name) => name.equals(entry.name)));
  (await hiddenChanges(worktree, hidden, tmpRoot)).forEach((name) => add(name));
  for (const { name, untracked } of names.values()) {
    const path = name.toString('utf8');
    if (path.startsWith(`${TASK_DIR}/`)) {
      continue;
    }
    if (path.endsWith('/')) {
      failed.push({ path, why: 'a Git repository of its own' });
      continue;
    }
    // Report changed submodules even when their names look like credential files.
    if (isForbidden(path) && !submodules.some((each) => each.name.equals(name))) {
      continue;
    }
    // Check raw names before opening a file by its decoded path.
    if (!isUtf8(name)) {
      if ((await lookUp(worktree, name)) !== 'gone') {
        failed.push({ path, why: 'its name is not valid UTF-8' });
      }
      continue;
    }
    // Try saving when placeholder detection fails so a failed copy can report its own reason.
    if (!untracked || !(await isPlaceholder(worktree, path).catch(() => false))) {
      paths.push(path);
    }
  }
  // A changed submodule is already handled as a path that cannot be copied.
  for (const { name, files } of submodules.filter((each) => !names.has(key(each.name)))) {
    const inside = [...files.paths.map((path) => ({ path, why: 'a changed file in a submodule' })), ...files.failed];
    failed.push(...inside.map(({ path, why }) => ({ path: `${name.toString('utf8')}/${path}`, why })));
  }
  failed.push(...unopened(others.stderr));
  if ([tracked, staged, others, index].some((result) => result.truncated)) {
    failed.push({ path: 'the list of the changed files', why: 'it is too long to be read whole' });
  }
  return { paths, failed };
}

// The caller owns cleanup of the staging directory, even if a failed save refuses restart.
export async function saveKept(worktree: string, baseCommit: string, dir: string, log: string): Promise<Kept> {
  const found = await pathsToSave(worktree, baseCommit, dir);
  const paths: string[] = [];
  const failed: Unsaved[] = [];
  for (const path of found.paths) {
    const saved = await saveEntry(worktree, baseCommit, dir, path);
    if (saved.kind === 'copied') {
      paths.push(path);
    } else if (saved.kind === 'skipped') {
      failed.push({ path, why: saved.why });
    }
  }
  // Omit the directory warning if a failed file inside it already explains the refusal.
  failed.push(...found.failed.filter((folder) => !folder.path.endsWith('/') || !failed.some(({ path }) => path.startsWith(folder.path))));
  if (failed.length > 0) {
    for (const { path, why } of failed) {
      console.error(`warning: ${log}: the kept file ${path} was not saved: ${why}.`);
    }
    const more = failed.length - MAX_NAMED;
    const files = `${failed.slice(0, MAX_NAMED).map(({ path, why }) => `${path} (${why})`).join(', ')}${more > 0 ? `, and ${more} other ${more === 1 ? 'file' : 'files'}` : ''}`;
    throw new FactoryError('restart_refused', `The old worktree's files could not all be kept, so nothing was restarted: ${files}. Repair that and restart again, or restart without keeping the files.`);
  }
  return { dir, paths };
}

// A true skipped flag tells the caller to keep the staging directory. Pass stays when a file
// already failed to carry over.
export async function copyKept(kept: Kept, worktree: string, log: string, stays = false): Promise<{ copied: string[]; skipped: boolean }> {
  const copied: string[] = [];
  let skipped = stays;
  for (const path of kept.paths) {
    try {
      const result = await copyEntry(kept.dir, worktree, path);
      if (result.kind === 'copied') {
        copied.push(path);
      } else {
        skipped = true;
        console.error(`warning: ${log}: the kept file ${path} was not copied into the worktree: ${result.kind === 'skipped' ? result.why : 'it is gone'}.`);
      }
    } catch (error) {
      skipped = true;
      console.error(`warning: ${log}: the kept file ${path} was not copied into the worktree: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (skipped) {
    logKeptStays(kept.dir, log);
  }
  return { copied, skipped };
}

export interface KeptGroups {
  merged: string[];
  conflicted: string[];
  notCarried: string[];
}

// Written paths retain their order from Kept.paths.
export interface Carried extends KeptGroups {
  copied: string[];
  written: string[];
  skipped: boolean;
}

// Cap each version at the size git merge-file accepts.
const MAX_VERSION_BYTES = 1023 * 1024 * 1024;
// Git checks for NUL bytes within this prefix.
const BINARY_PROBE_BYTES = 8000;
// git merge-file reports the conflict count up to 127.
const MAX_CONFLICTS_CODE = 127;
const ATTR_SOURCE_GIT = '2.41';
const USAGE_CODE = 129;
// Share a read budget across files because Git's content filters can hang on each one.
const GIT_TIMEOUT_MS = 30_000;
const READS_FACTOR = 2;
// Pass a signal so runGit can stop the filters as well as Git on timeout.
const GROUP_SIGNAL = new AbortController().signal;

interface Limits {
  commandMs: number;
  readsLeftMs: number;
}

interface TreeEntry {
  mode: string;
  object: string;
}

const LINK_MODE = '120000';
const isRegular = (entry: TreeEntry): boolean => entry.mode === '100644' || entry.mode === '100755';
const isBinary = (content: Buffer): boolean => content.subarray(0, BINARY_PROBE_BYTES).includes(0);

async function treeEntry(repo: string, commit: string, path: string, limits: Limits): Promise<TreeEntry | undefined> {
  const listed = await runGit(repo, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path], undefined, limits.commandMs, {}, undefined, GROUP_SIGNAL);
  if (listed.code !== 0) {
    throw new Error(`Git could not look it up at the commit ${commit}`);
  }
  for (const line of listed.stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(line);
    if (match !== null && match[3] === path) {
      return { mode: match[1]!, object: match[2]! };
    }
  }
  return undefined;
}

// Apply attributes from the requested commit so the bytes match what a checkout would write.
async function contentAt(repo: string, commit: string, path: string, entry: TreeEntry, limits: Limits): Promise<Buffer> {
  const late = `Git did not read its version at the commit ${commit} in time`;
  if (limits.readsLeftMs <= 0) {
    throw new Error(late);
  }
  // Use the option so older Git rejects the request. Older Git silently ignores GIT_ATTR_SOURCE
  // and can apply the wrong attributes.
  const args = entry.mode === LINK_MODE ? ['cat-file', 'blob', entry.object] : [`--attr-source=${commit}`, 'cat-file', '--filters', `--path=${path}`, entry.object];
  const startedAt = performance.now();
  const shown = await runGit(repo, args, MAX_VERSION_BYTES, Math.min(limits.commandMs, limits.readsLeftMs), {}, undefined, GROUP_SIGNAL);
  limits.readsLeftMs -= performance.now() - startedAt;
  if (shown.code === USAGE_CODE) {
    throw new Error(`the base changed it too, and comparing or merging it needs Git ${ATTR_SOURCE_GIT} or later`);
  }
  if (shown.code === null && !shown.truncated) {
    throw new Error(late);
  }
  if (shown.code !== 0 || shown.truncated) {
    throw new Error(`Git could not read its version at the commit ${commit}`);
  }
  return shown.stdout;
}

// Copy the merge result beside the destination, then rename it over the original. A failed
// write leaves the original intact, and rename replaces a link without following it.
async function mergeIntoWorktree(worktree: string, tmpRoot: string, path: string, versions: { ancestor: Buffer; current: Buffer; kept: Buffer }, mode: number, limits: Limits): Promise<boolean> {
  await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  // Use an absolute path because merge-file runs from the temporary inputs directory.
  const dir = await mkdtemp(join(resolve(tmpRoot), 'merge-'));
  try {
    const folder = dirname(path);
    const beside = `${folder === '.' ? '' : `${folder}/`}.merged-${randomUUID()}`;
    const inputs = join(dir, 'inputs');
    const results = join(dir, 'results');
    const result = join(results, beside);
    await mkdir(inputs);
    await mkdir(dirname(result), { recursive: true });
    await writeFile(join(inputs, 'ancestor'), versions.ancestor);
    await writeFile(join(inputs, 'kept'), versions.kept);
    await writeFile(result, versions.current);
    const merge = await runGit(inputs, [
      '-c', 'merge.conflictStyle=merge', 'merge-file', '-q', '-L', 'base', '-L', 'earlier base', '-L', 'earlier job', result, join(inputs, 'ancestor'), join(inputs, 'kept'),
    ], undefined, limits.commandMs, {}, undefined, GROUP_SIGNAL);
    if (merge.code === null || merge.code > MAX_CONFLICTS_CODE) {
      throw new Error('git merge-file failed');
    }
    await chmod(result, mode);
    // If the copy was refused, its parent may be a symlink. Clean up only after a successful copy.
    const copied = await copyEntry(results, worktree, beside);
    if (copied.kind !== 'copied') {
      throw new Error(copied.kind === 'skipped' ? copied.why : 'its merged version is gone');
    }
    try {
      await rename(join(worktree, beside), join(worktree, path));
    } catch (error) {
      if ((await realParents(worktree, beside.split('/'), false)) === undefined) {
        await rm(join(worktree, beside), { force: true });
      }
      throw error;
    }
    return merge.code > 0;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error: unknown) => console.error(`warning: the merge folder ${dir} could not be removed: ${reason(error)}`));
  }
}

type Fate = { kind: 'copy' | 'same' | 'merged' | 'conflicted' } | { kind: 'notCarried'; why: string };

async function fateOf(kept: Kept, worktree: string, from: string, to: string, tmpRoot: string, path: string, limits: Limits): Promise<Fate> {
  const [before, start] = await Promise.all([treeEntry(worktree, from, path, limits), treeEntry(worktree, to, path, limits)]);
  if (before?.mode === start?.mode && before?.object === start?.object) {
    return { kind: 'copy' };
  }
  if (start === undefined) {
    return { kind: 'notCarried', why: 'the base removed it' };
  }
  if (!isRegular(start) && start.mode !== LINK_MODE) {
    return { kind: 'notCarried', why: 'the base has a folder or a submodule in its place' };
  }
  const file = join(kept.dir, path);
  const info = await lstat(file);
  const isLink = info.isSymbolicLink();
  const content = isLink ? await readlink(file, { encoding: 'buffer' }) : await readFile(file);
  const current = await contentAt(worktree, to, path, start, limits);
  // Git uses the owner's executable bit.
  const executable = (info.mode & 0o100) !== 0;
  if (isLink === (start.mode === LINK_MODE) && (isLink || executable === (start.mode === '100755')) && content.equals(current)) {
    return { kind: 'same' };
  }
  if (before === undefined) {
    return { kind: 'notCarried', why: 'the base added a different file at this path' };
  }
  if (isLink || !isRegular(start) || !isRegular(before)) {
    return { kind: 'notCarried', why: 'the base changed it too, and only regular files can be merged' };
  }
  const binary: Fate = { kind: 'notCarried', why: 'the base changed it too, and a binary file cannot be merged' };
  if (isBinary(current) || isBinary(content)) {
    return binary;
  }
  const ancestor = await contentAt(worktree, from, path, before, limits);
  if (isBinary(ancestor)) {
    return binary;
  }
  // Preserve the kept mode unless only the base changed executability. Give execute permission
  // to readers when applying the base's executable bit.
  const keptMode = info.mode & 0o777;
  const baseMode = start.mode === '100755' ? keptMode | ((keptMode & 0o444) >> 2) : keptMode & ~0o111;
  const mode = executable === (before.mode === '100755') ? baseMode : keptMode;
  return { kind: (await mergeIntoWorktree(worktree, tmpRoot, path, { ancestor, current, kept: content }, mode, limits)) ? 'conflicted' : 'merged' };
}

// `from` is the earlier job's base commit. `to` is the new worktree's starting commit.
// Comparison and merge failures keep the saved file in staging and let restart proceed.
export async function carryKept(
  kept: Kept, worktree: string, { from, to, tmpRoot, gitTimeoutMs = GIT_TIMEOUT_MS }: { from: string; to: string; tmpRoot: string; gitTimeoutMs?: number }, log: string,
): Promise<Carried> {
  const groups: KeptGroups = { merged: [], conflicted: [], notCarried: [] };
  const limits: Limits = { commandMs: gitTimeoutMs, readsLeftMs: READS_FACTOR * gitTimeoutMs };
  const unchanged: string[] = [];
  for (const path of from === to ? [] : kept.paths) {
    const fate = await fateOf(kept, worktree, from, to, tmpRoot, path, limits).catch((error: unknown): Fate => ({ kind: 'notCarried', why: reason(error) }));
    if (fate.kind === 'copy') {
      unchanged.push(path);
    } else if (fate.kind === 'notCarried') {
      groups.notCarried.push(path);
      console.error(`warning: ${log}: the kept file ${path} was not carried over: ${fate.why}.`);
    } else if (fate.kind !== 'same') {
      groups[fate.kind].push(path);
    }
  }
  // Copy last so the staging location is logged once for any skipped file.
  const { copied, skipped } = await copyKept({ ...kept, paths: from === to ? kept.paths : unchanged }, worktree, log, groups.notCarried.length > 0);
  const wrote = new Set([...copied, ...groups.merged, ...groups.conflicted]);
  return { ...groups, copied, written: kept.paths.filter((path) => wrote.has(path)), skipped };
}

function logKeptStays(dir: string, log: string): void {
  console.error(`warning: ${log}: the files kept from the previous job stay in ${dir}.`);
}
