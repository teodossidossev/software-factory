// The skill sources' content, read offline from each source's bare mirror
// (<config dir>/skill-repositories/<id>) and published as sealed bundles under the state folder:
// <state dir>/skill-sources/<id>/<commit>/<content_sha256>/<skill-id>/, its directories and
// executables mode 0555, its other files 0444. Git runs isolated from every configuration but the
// mirror's own (no system or global file, no replace objects, no lazy fetch, no protocol, no
// attributes file); a skill's tree is its NUL-delimited recursive listing and its raw blobs, each
// within LIMITS. The content digest is the SHA-256 of one JSON row per file, sorted:
// [skillId, path in the skill's directory, "100644" | "100755", SHA-256 of the blob].
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stateDir } from './config.js';
import { runGit } from './git.js';
import { configDir } from './registry.js';
import {
  type BundlePin, checkOwnedDir, checkRoot, COMMIT_PATTERN, exists, fail, type LimitKind, LIMITS, mirrorPath, MIRRORS_DIR, ownedDirs, PATH_PATTERN, pinSchema, SHA256_PATTERN, sha256, SkillSourceLimitError,
  type SkillSourceRoots,
} from './skill-source-registry.js';

const GIT_TIMEOUT_MS = 300_000;
// Git's environment beside git.ts's minimal one: nothing read from outside the mirror.
const GIT_ENV: Record<string, string> = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  LC_ALL: 'C',
};
const SMALL_OUTPUT = 64 * 1024;

export const defaultRoots = (): SkillSourceRoots => ({ configRoot: configDir(), stateRoot: stateDir() });

// A verified mirror: a real bare repository at its fixed path, and its object format's hex length.
export interface Mirror {
  path: string;
  hexLength: number;
}

// Git in the mirror; the result's stdout whole, at most maxBytes (truncated past it).
export function mirrorGit(mirror: string, args: string[], maxBytes = SMALL_OUTPUT): ReturnType<typeof runGit> {
  return runGit(mirror, ['-c', 'core.attributesFile=/dev/null', `--git-dir=${mirror}`, ...args], maxBytes, GIT_TIMEOUT_MS, GIT_ENV);
}

// Git's whole stdout within LIMITS[kind] (Git given one byte more, so going past it shows): past
// it, the limit's error; a failed run is failure.
export async function limitedGit(mirror: Mirror, args: string[], kind: LimitKind, failure: string): Promise<Buffer> {
  const result = await mirrorGit(mirror.path, args, LIMITS[kind] + 1);
  if (result.truncated || result.stdout.length > LIMITS[kind]) {
    throw new SkillSourceLimitError(kind);
  }
  return result.code === 0 ? result.stdout : fail(failure);
}

// Git's stdout as text when it exited 0 within SMALL_OUTPUT; a failure otherwise.
async function gitText(mirror: string, args: string[]): Promise<string> {
  const result = await mirrorGit(mirror, args);
  return result.code === 0 && !result.truncated ? result.stdout.toString('utf8') : fail('git failed');
}

// The source's mirror, refused unless the settings folder, skill-repositories and the mirror
// itself are real directories this user owns (never links, nor any folder above the settings
// folder) and Git reads it as a bare repository.
export async function openMirror(configRoot: string, source: string): Promise<Mirror> {
  await checkRoot(configRoot);
  for (const path of [join(configRoot, MIRRORS_DIR), mirrorPath(configRoot, source)]) {
    await checkOwnedDir(path);
  }
  const path = mirrorPath(configRoot, source);
  if ((await gitText(path, ['rev-parse', '--is-bare-repository'])) !== 'true\n') {
    fail('the mirror is not bare');
  }
  const format = await gitText(path, ['rev-parse', '--show-object-format']);
  const hexLength = format === 'sha1\n' ? 40 : format === 'sha256\n' ? 64 : fail('unknown object format');
  return { path, hexLength };
}

// The mirror's own configuration names exactly one origin, the pin's.
export async function verifyOrigin(mirror: Mirror, origin: string): Promise<void> {
  const urls = await gitText(mirror.path, ['config', '--local', '--no-includes', '--null', '--get-all', 'remote.origin.url']);
  if (urls !== `${origin}\0`) {
    fail('the mirror\'s origin differs');
  }
}

// commit is a full ID in the mirror's object format and names a commit object in it.
export async function verifyCommit(mirror: Mirror, commit: string): Promise<void> {
  if (!COMMIT_PATTERN.test(commit) || commit.length !== mirror.hexLength) {
    fail('the commit does not match the object format');
  }
  if ((await gitText(mirror.path, ['cat-file', '-t', commit])) !== 'commit\n') {
    fail('not a commit');
  }
}

// One file of a skill: its path in the skill's directory, its Git mode and its bytes.
export interface SkillFile {
  skill: string;
  path: string;
  mode: '100644' | '100755';
  bytes: Buffer;
}

// ignoreBOM keeps a leading U+FEFF in a Git path, so '﻿SKILL.md' never reads as SKILL.md.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The blob's raw bytes, within LIMITS.blob.
const readBlob = (mirror: Mirror, oid: string): Promise<Buffer> => limitedGit(mirror, ['cat-file', 'blob', oid], 'blob', 'missing blob');

// One skill's entries (path, mode, blob ID) from its tree's recursive listing, within
// LIMITS['tree listing']: regular files only, with safe UTF-8 paths, and a root SKILL.md.
async function listSkill(mirror: Mirror, commit: string, dir: string): Promise<{ path: string; mode: SkillFile['mode']; oid: string }[]> {
  const tree = dir === '.' ? `${commit}^{tree}` : `${commit}:${dir}`;
  const listing = await limitedGit(mirror, ['ls-tree', '-r', '-z', '--end-of-options', tree], 'tree listing', 'the skill\'s tree cannot be listed');
  const records = listing.length === 0 ? [] : splitNul(listing);
  const entries = records.map((record) => {
    const tab = record.indexOf(0x09);
    const header = tab < 0 ? undefined : /^(100644|100755) blob ([0-9a-f]+)$/.exec(record.subarray(0, tab).toString('latin1'));
    if (header === undefined || header === null || header[2]!.length !== mirror.hexLength) {
      return fail('not a regular file');
    }
    let path: string;
    try {
      path = UTF8.decode(record.subarray(tab + 1));
    } catch { // a name that is not UTF-8: refused
      return fail('a file name is not UTF-8');
    }
    if (path === '.' || !PATH_PATTERN.test(path)) {
      fail('unsafe path');
    }
    return { path, mode: header[1] as SkillFile['mode'], oid: header[2]! };
  });
  if (!entries.some((entry) => entry.path === 'SKILL.md')) {
    fail('no SKILL.md');
  }
  return entries;
}

// The NUL-terminated records of a listing; the last must be terminated too.
function splitNul(bytes: Buffer): Buffer[] {
  if (bytes.at(-1) !== 0) {
    fail('truncated listing');
  }
  const records: Buffer[] = [];
  let start = 0;
  for (let at = bytes.indexOf(0); at >= 0; at = bytes.indexOf(0, start)) {
    records.push(bytes.subarray(start, at));
    start = at + 1;
  }
  return records;
}

// Every file of the skills at commit, within LIMITS (the bundle counts each destination file).
export async function readSkillFiles(mirror: Mirror, commit: string, skills: Record<string, string>): Promise<SkillFile[]> {
  const blobs = new Map<string, Buffer>();
  const files: SkillFile[] = [];
  let total = 0;
  for (const [skill, dir] of Object.entries(skills)) {
    for (const entry of await listSkill(mirror, commit, dir)) {
      let bytes = blobs.get(entry.oid);
      if (bytes === undefined) {
        bytes = await readBlob(mirror, entry.oid);
        blobs.set(entry.oid, bytes);
      }
      total += bytes.length;
      if (total > LIMITS.bundle) {
        throw new SkillSourceLimitError('bundle');
      }
      files.push({ skill, path: entry.path, mode: entry.mode, bytes });
    }
  }
  return files;
}

// The content digest of the files.
export function contentDigest(files: readonly Pick<SkillFile, 'skill' | 'path' | 'mode' | 'bytes'>[]): string {
  const rows = files.map((file) => ({ skill: Buffer.from(file.skill), path: Buffer.from(file.path), row: `${JSON.stringify([file.skill, file.path, file.mode, sha256(file.bytes)])}\n` }));
  rows.sort((a, b) => Buffer.compare(a.skill, b.skill) || Buffer.compare(a.path, b.path));
  return sha256(rows.map((entry) => entry.row).join(''));
}

// The pins materializeSkillSource takes: a full pin, or one without its origin.
const bundlePinSchema = pinSchema.partial({ origin: true });

export interface Materialized {
  pin: BundlePin;
  directories: Record<string, string>;
}

const bundleDir = (stateRoot: string, pin: BundlePin): string => join(resolve(stateRoot), 'skill-sources', pin.id, pin.commit, pin.content_sha256);

// The pin's sealed bundle, published from the mirror when it is missing and verified when it is
// there (also when another process published it first); a corrupt bundle is refused and left as
// it is. files: the pin's files already read from the mirror, when the caller has them.
export async function materializeSkillSource(pin: BundlePin, roots: SkillSourceRoots = defaultRoots(), files?: readonly SkillFile[]): Promise<Materialized> {
  if (!bundlePinSchema.safeParse(pin).success) {
    fail('invalid pin');
  }
  const commitDir = await ownedDirs(resolve(roots.stateRoot), 'skill-sources', pin.id, pin.commit);
  const target = bundleDir(roots.stateRoot, pin);
  const directories = Object.fromEntries(Object.keys(pin.skills).map((skill) => [skill, join(target, skill)]));
  if (await exists(target)) {
    await verifyBundle(target, pin);
    return { pin, directories };
  }
  let content = files;
  if (content === undefined) {
    const mirror = await openMirror(roots.configRoot, pin.id);
    await verifyCommit(mirror, pin.commit);
    content = await readSkillFiles(mirror, pin.commit, pin.skills);
  }
  if (contentDigest(content) !== pin.content_sha256) {
    fail('the content digest differs');
  }
  const temp = join(commitDir, `.${pin.content_sha256}.${randomUUID()}.tmp`);
  try {
    await writeBundle(temp, content);
    try {
      await rename(temp, target);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      await verifyBundle(target, pin);
    }
  } finally {
    await removeTree(temp);
  }
  return { pin, directories };
}

// Writes the files under root (root/<skill>/<path>), then seals every directory and executable
// at 0555 and every other file at 0444, deepest first, root last.
async function writeBundle(root: string, files: readonly SkillFile[]): Promise<void> {
  await mkdir(root, { mode: 0o700 });
  const dirs = new Set<string>();
  for (const file of files) {
    const parts = [file.skill, ...file.path.split('/')];
    for (let depth = 1; depth < parts.length; depth += 1) {
      const dir = join(root, ...parts.slice(0, depth));
      if (!dirs.has(dir)) {
        await mkdir(dir, { mode: 0o700 });
        dirs.add(dir);
      }
    }
    const handle = await open(join(root, ...parts), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(file.bytes);
      await handle.sync();
      await handle.chmod(file.mode === '100755' ? 0o555 : 0o444);
    } finally {
      await handle.close();
    }
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    await chmod(dir, 0o555);
  }
  await chmod(root, 0o555);
}

// Removes a tree this module wrote, sealed or not; nothing when it is gone.
async function removeTree(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (info.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        await removeTree(join(path, entry.name));
      }
    }
  }
  await rm(path, { recursive: true, force: true });
}

// The bundle at root matches the pin: the root and each skill's tree real directories of mode
// 0555, holding only regular files of mode 0444 or 0555, no empty directory, no link and nothing
// else, owned by this user, and their digest is the pin's.
export async function verifyBundle(root: string, pin: BundlePin): Promise<void> {
  if (!SHA256_PATTERN.test(pin.content_sha256)) {
    fail('invalid digest');
  }
  const entries = await sealedDir(root);
  const expected = Object.keys(pin.skills).sort();
  if (JSON.stringify(entries.sort()) !== JSON.stringify(expected)) {
    fail('the bundle\'s skills differ');
  }
  const files: Pick<SkillFile, 'skill' | 'path' | 'mode' | 'bytes'>[] = [];
  const walk = async (skill: string, dir: string, prefix: string): Promise<void> => {
    const names = await sealedDir(dir);
    if (names.length === 0) {
      fail('an empty directory');
    }
    for (const name of names) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isDirectory()) {
        await walk(skill, path, `${prefix}${name}/`);
        continue;
      }
      const mode = info.mode & 0o7777;
      if (!info.isFile() || info.uid !== process.getuid?.() || (mode !== 0o444 && mode !== 0o555)) {
        fail('not a sealed regular file');
      }
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== info.ino) {
          fail('the file changed');
        }
        files.push({ skill, path: `${prefix}${name}`, mode: mode === 0o555 ? '100755' : '100644', bytes: await handle.readFile() });
      } finally {
        await handle.close();
      }
    }
  };
  for (const skill of expected) {
    await walk(skill, join(root, skill), '');
  }
  if (contentDigest(files) !== pin.content_sha256) {
    fail('the bundle\'s digest differs');
  }
}

// The names in a sealed directory: refused unless it is a real directory of mode 0555 this user owns.
async function sealedDir(path: string): Promise<string[]> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o555) {
    fail('not a sealed directory');
  }
  return readdir(path);
}
