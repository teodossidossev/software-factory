// sf workflow skill-sources: register sources from a file, materialize a source's active pin, plan
// a bump and apply an approved one (src/skill-source-store.ts, src/skill-source-bump.ts). A wrong
// argument is a usage error (exit 2). An operational failure is one stderr line, exit 1: a limit's
// own diagnostic, else the command's failure line, never a supplied value, a credential, a patch's
// text or Git's error. Registration checks each pinned skill against the installed skills (the
// `skills` tool's folder and its lock file, src/skills.ts): a skill either lists is required in
// both, with the lock entry's origin, SKILL.md path and commit (when it has one) the pin's and the
// same regular files, bytes and owner executable bits as the pinned tree; a skill neither lists
// rests on the verified Git content alone.
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { UsageError } from './commands.js';
import { stateDir } from './config.js';
import { configDir } from './registry.js';
import { applySkillSourceBump, planSkillSourceBump } from './skill-source-bump.js';
import {
  COMMIT_PATTERN, fail, loadSkillSourceRegistry, parseJson, readRegularFile, registrationSchema, SHA256_PATTERN, SkillSourceLimitError, type SkillSourcePin,
  type SkillSourceRoots, withRegistryLock, writeSkillSourceRegistry,
} from './skill-source-registry.js';
import { contentDigest, materializeSkillSource, openMirror, readSkillFiles, type SkillFile, verifyCommit, verifyOrigin } from './skill-source-store.js';
import { skillsSource } from './skills.js';
import { TICKET_PATTERN } from './task-file.js';
import { ID_PATTERN } from './workflow-schema.js';
import type { WorkflowIo } from './workflow-cli.js';

const FAILURES = {
  register: 'Registration failed.',
  materialize: 'Materialization failed.',
  'plan-bump': 'Bump planning failed.',
  'apply-bump': 'Bump approval failed.',
} as const;
type Sub = keyof typeof FAILURES;

const usage = (): never => {
  throw new UsageError('invalid workflow skill-sources arguments.');
};

// The command's exit code: 0 done, 1 failed. Throws UsageError on wrong arguments.
export async function skillSourcesCommand(args: readonly string[], io: WorkflowIo): Promise<number> {
  const [sub, ...rest] = args;
  const run = parse(sub, rest);
  const roots: SkillSourceRoots = { configRoot: io.configRoot ?? configDir(), stateRoot: stateDir() };
  try {
    const output = await run(roots);
    if (output !== undefined) {
      io.stdout(`${JSON.stringify(output)}\n`);
    }
    return 0;
  } catch (error) {
    io.stderr(`sf: skill-sources: ${error instanceof SkillSourceLimitError ? error.message : FAILURES[sub as Sub]}`);
    return 1;
  }
}

// The subcommand's work for its arguments, checked here; usage() when they are wrong.
function parse(sub: string | undefined, rest: readonly string[]): (roots: SkillSourceRoots) => Promise<unknown> {
  if (sub === 'register' && rest.length === 1 && rest[0] !== '') {
    return async (roots) => {
      await registerSkillSources(rest[0]!, roots);
      return undefined;
    };
  }
  if (sub === 'materialize' && rest.length === 1 && ID_PATTERN.test(rest[0]!)) {
    return async (roots) => {
      const registry = (await loadSkillSourceRegistry(roots.configRoot)) ?? fail('no registry');
      const pin = registry.sources.find((source) => source.id === rest[0]) ?? fail('the source is not registered');
      return materializeSkillSource(pin, roots);
    };
  }
  if (sub === 'plan-bump' && rest.length === 3 && TICKET_PATTERN.test(rest[0]!) && ID_PATTERN.test(rest[1]!) && COMMIT_PATTERN.test(rest[2]!)) {
    return (roots) => planSkillSourceBump(rest[0]!, rest[1]!, rest[2]!, roots);
  }
  if (sub === 'apply-bump' && rest.length === 3 && TICKET_PATTERN.test(rest[0]!) && rest[1] === '--approve' && SHA256_PATTERN.test(rest[2]!)) {
    return async (roots) => {
      await applySkillSourceBump(rest[0]!, rest[2]!, roots);
      return undefined;
    };
  }
  return usage();
}

// Registers the file's sources at their verified content digests; returns the registry's new
// revision (1 for the first). A source ID already registered refuses the whole file.
export async function registerSkillSources(file: string, roots: SkillSourceRoots, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const registration = parseJson(await readRegularFile(file), registrationSchema);
  return withRegistryLock(roots.configRoot, async () => {
    const current = await loadSkillSourceRegistry(roots.configRoot);
    const knownSources = new Set(current?.sources.map((pin) => pin.id));
    const knownSkills = new Set(current?.sources.flatMap((pin) => Object.keys(pin.skills)));
    if (registration.sources.some((source) => knownSources.has(source.id) || Object.keys(source.skills).some((skill) => knownSkills.has(skill)))) {
      fail('a source or skill is already registered');
    }
    const inventory = await readInventory(env);
    const pins: SkillSourcePin[] = [];
    for (const source of registration.sources) {
      const mirror = await openMirror(roots.configRoot, source.id);
      await verifyOrigin(mirror, source.origin);
      await verifyCommit(mirror, source.commit);
      const files = await readSkillFiles(mirror, source.commit, source.skills);
      const pin: SkillSourcePin = { id: source.id, origin: source.origin, commit: source.commit, content_sha256: contentDigest(files), skills: source.skills };
      await checkInventory(pin, files, inventory);
      pins.push(pin);
    }
    const revision = (current?.revision ?? 0) + 1;
    await writeSkillSourceRegistry(roots.configRoot, { schema_version: 1, revision, sources: [...(current?.sources ?? []), ...pins] });
    return revision;
  });
}

// The installed skills: the folder (absent: undefined) and the lock file's skills (absent: undefined).
interface Inventory {
  dir: string | undefined;
  lock: Record<string, LockEntry> | undefined;
}

const absent = (error: unknown): undefined => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    return undefined;
  }
  throw error;
};

async function readInventory(env: NodeJS.ProcessEnv): Promise<Inventory> {
  const source = skillsSource(env);
  const info = await lstat(source.dir).catch(absent);
  if (info !== undefined && !info.isDirectory()) {
    fail('the skills folder is not a directory');
  }
  const bytes = await readRegularFile(source.lock).catch(absent);
  let lock: Record<string, LockEntry> | undefined;
  if (bytes !== undefined) {
    // An object whose own skills is an object of well-formed entries, every one of them checked
    // before any skill may rest on Git alone.
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { // not UTF-8 JSON: a malformed lock file
      return fail('the lock file is not JSON');
    }
    const skills = isObject(data) && Object.hasOwn(data, 'skills') ? data.skills : undefined;
    lock = isObject(skills) && Object.values(skills).every(isLockEntry) ? (skills as Record<string, LockEntry>) : fail('a malformed lock file');
  }
  return { dir: info === undefined ? undefined : source.dir, lock };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A lock entry as registration reads it: its origin and SKILL.md path, and its commit when it has one.
interface LockEntry {
  sourceUrl: string;
  skillPath: string;
  commit?: string;
}

function isLockEntry(entry: unknown): entry is LockEntry {
  return isObject(entry) && typeof entry.sourceUrl === 'string' && typeof entry.skillPath === 'string' && (!Object.hasOwn(entry, 'commit') || typeof entry.commit === 'string');
}

// Each pinned skill an inventory lists matches it in both.
async function checkInventory(pin: SkillSourcePin, files: readonly SkillFile[], inventory: Inventory): Promise<void> {
  for (const [skill, dir] of Object.entries(pin.skills)) {
    const folder = inventory.dir === undefined ? undefined : join(inventory.dir, skill);
    const installed = folder === undefined ? undefined : await lstat(folder).catch(absent);
    const listed = inventory.lock !== undefined && Object.hasOwn(inventory.lock, skill);
    if (installed === undefined && !listed) {
      continue;
    }
    if (installed === undefined || !installed.isDirectory() || !listed) {
      fail('a skill is installed only in part');
    }
    const entry = inventory.lock![skill]!;
    if (entry.sourceUrl !== pin.origin || entry.skillPath !== (dir === '.' ? 'SKILL.md' : `${dir}/SKILL.md`) || (Object.hasOwn(entry, 'commit') && entry.commit !== pin.commit)) {
      fail('the installed skill\'s provenance differs');
    }
    const pinned = new Map(files.filter((file) => file.skill === skill).map((file) => [file.path, file]));
    const present = await installedFiles(folder!);
    if (present.size !== pinned.size) {
      fail('the installed skill\'s files differ');
    }
    for (const [path, file] of present) {
      const expected = pinned.get(path);
      if (expected === undefined || !expected.bytes.equals(file.bytes) || (expected.mode === '100755') !== file.executable) {
        fail('the installed skill\'s files differ');
      }
    }
  }
}

// The regular files under folder by relative path; a link or a special file refuses it.
async function installedFiles(folder: string, prefix = '', found = new Map<string, { bytes: Buffer; executable: boolean }>()): Promise<Map<string, { bytes: Buffer; executable: boolean }>> {
  for (const name of await readdir(folder)) {
    const path = join(folder, name);
    const info = await lstat(path);
    if (info.isDirectory()) {
      await installedFiles(path, `${prefix}${name}/`, found);
      continue;
    }
    if (!info.isFile()) {
      fail('a link or special file in an installed skill');
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.ino !== info.ino) {
        fail('an installed file changed');
      }
      found.set(`${prefix}${name}`, { bytes: await handle.readFile(), executable: (opened.mode & 0o100) !== 0 });
    } finally {
      await handle.close();
    }
  }
  return found;
}
