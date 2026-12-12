// The skill sources' registry: <config dir>/skill-sources.json, a revisioned list of pinned
// sources, each an HTTPS origin, a full commit, the content digest of its skills and the skills'
// directories in the repository by skill ID. Read as an owned regular file of mode 0600 in a real
// owned settings folder, never through a link at or above it; written whole and atomically under <config dir>/skill-sources.lock. The JSON
// Schema of the file (workflows/skill-sources-v1.schema.json, written by npm run workflow-schema)
// is generated from the runtime schema here. The errors every skill-source module throws are here
// too: a limit names its kind and bytes, everything else is a plain failure.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { writeFileAtomicWith } from './atomic.js';
import { withLock } from './pid-lock.js';
import { configDir } from './registry.js';
import { ID_PATTERN } from './workflow-schema.js';

const SCHEMA_ID = 'urn:software-factory:skill-sources:v1';
export const REGISTRY_FILE = 'skill-sources.json';
const LOCK_FILE = 'skill-sources.lock';
export const MIRRORS_DIR = 'skill-repositories';

// The inclusive byte limits: one blob, one skill's tree listing, one patch, one bundle (the raw
// bytes of every destination file).
export const LIMITS = { blob: 1_048_576, 'tree listing': 1_048_576, patch: 1_048_576, bundle: 16_777_216 } as const;
export type LimitKind = keyof typeof LIMITS;

// Past one of LIMITS: its message is the CLI's diagnostic after the `sf: skill-sources: ` prefix.
export class SkillSourceLimitError extends Error {
  constructor(readonly kind: LimitKind) {
    super(`${kind} exceeds ${LIMITS[kind]} bytes.`);
    this.name = 'SkillSourceLimitError';
  }
}

// Any other failure; its message is for tests and logs, never shown by the CLI.
export class SkillSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillSourceError';
  }
}

export function fail(message: string): never {
  throw new SkillSourceError(message);
}

// A path inside a repository, relative and slash-separated: no empty, `.`, `..` or `.git` (any
// case) component, no backslash and no control character; `.` alone is the repository's root.
const CONTROL = '\\u0000-\\u001f\\u007f-\\u009f';
const COMPONENT = `(?!(?:\\.{1,2}|\\.[Gg][Ii][Tt])(?:/|$))[^/\\\\${CONTROL}]+`;
export const PATH_PATTERN = new RegExp(`^(?:\\.|${COMPONENT}(?:/${COMPONENT})*)$`);
// An HTTPS origin with a host, without userinfo, query or fragment. The host is a dotted-decimal
// IPv4 address, a bracketed IPv6 address or a name of letters, digits, `_` and `-` labels whose last
// label is not a number (a URL parser would read it as an IPv4 address); the port is at most 65535.
// The pattern is the whole rule, so the published JSON Schema refuses exactly what the runtime does.
const DEC_OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4 = `${DEC_OCTET}(?:\\.${DEC_OCTET}){3}`;
const H16 = '[0-9A-Fa-f]{1,4}';
const LS32 = `(?:${H16}:${H16}|${IPV4})`;
const IPV6 = [
  `(?:${H16}:){6}${LS32}`, `::(?:${H16}:){5}${LS32}`, `(?:${H16})?::(?:${H16}:){4}${LS32}`,
  `(?:(?:${H16}:){0,1}${H16})?::(?:${H16}:){3}${LS32}`, `(?:(?:${H16}:){0,2}${H16})?::(?:${H16}:){2}${LS32}`,
  `(?:(?:${H16}:){0,3}${H16})?::${H16}:${LS32}`, `(?:(?:${H16}:){0,4}${H16})?::${LS32}`,
  `(?:(?:${H16}:){0,5}${H16})?::${H16}`, `(?:(?:${H16}:){0,6}${H16})?::`,
].join('|');
const LABEL = '[A-Za-z0-9_-]+';
const NAME = `(?:${LABEL}\\.)*(?!(?:[0-9]+|0[Xx][0-9A-Fa-f]*)\\.?(?:[:/]|$))${LABEL}`;
const HOST = `(?:(?:${NAME}|${IPV4})\\.?|\\[(?:${IPV6})\\])`;
const PORT = '(?::(?:0*(?:[0-9]{1,4}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)?';
const ORIGIN_PATTERN = new RegExp(`^https://${HOST}${PORT}(?:/[^?#\\s${CONTROL}]*)?$`);
export const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const id = z.string().regex(ID_PATTERN);
const origin = z.string().regex(ORIGIN_PATTERN);
const skills = z.record(id, z.string().regex(PATH_PATTERN)).refine((map) => Object.keys(map).length > 0, 'must name at least one skill');

const pinFields = {
  id,
  origin,
  commit: z.string().regex(COMMIT_PATTERN),
  content_sha256: z.string().regex(SHA256_PATTERN),
  skills,
};
export const pinSchema = z.strictObject(pinFields);
export type SkillSourcePin = z.output<typeof pinSchema>;
// A pin as materializeSkillSource takes it: a frozen pin may omit its origin.
export type BundlePin = Pick<SkillSourcePin, 'id' | 'commit' | 'content_sha256' | 'skills'>;

// Source IDs, and independently skill IDs, are unique across the whole list.
function uniqueIds(sources: readonly { id: string; skills: Record<string, string> }[], context: z.RefinementCtx): void {
  const sourceIds = new Set<string>();
  const skillIds = new Set<string>();
  sources.forEach((source, index) => {
    if (sourceIds.has(source.id)) {
      context.addIssue({ code: 'custom', message: 'duplicate source ID', path: [index, 'id'] });
    }
    sourceIds.add(source.id);
    for (const skill of Object.keys(source.skills)) {
      if (skillIds.has(skill)) {
        context.addIssue({ code: 'custom', message: 'duplicate skill ID', path: [index, 'skills', skill] });
      }
      skillIds.add(skill);
    }
  });
}

export const registrySchema = z.strictObject({
  schema_version: z.literal(1),
  revision: z.int().positive(),
  sources: z.array(pinSchema).superRefine(uniqueIds),
});
export type SkillSourceRegistry = z.output<typeof registrySchema>;

// What `register` reads: version 1, at least one source, no content digests (computed here).
export const registrationSchema = z.strictObject({
  schema_version: z.literal(1),
  sources: z.array(z.strictObject({ id, origin, commit: pinFields.commit, skills })).min(1).superRefine(uniqueIds),
});
export type Registration = z.output<typeof registrationSchema>;

// The JSON Schema (Draft 2020-12) of skill-sources.json. The skills map's refinement (at least
// one skill) has no JSON Schema form of its own, so it is written in as minProperties.
export function skillSourceJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(registrySchema, {
    target: 'draft-2020-12',
    io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema === skills) {
        jsonSchema.minProperties = 1;
      }
    },
  });
  return { $schema, $id: SCHEMA_ID, ...rest };
}

// The folders the modules read and write: the settings folder and the state folder.
export interface SkillSourceRoots {
  configRoot: string;
  stateRoot: string;
}

export const mirrorPath = (configRoot: string, source: string): string => join(configRoot, MIRRORS_DIR, source);

// The whole file at path, opened without following a link and refused unless it is a regular
// file this user owns with exactly mode. ENOENT is passed on as is.
export const readOwnedFile = (path: string, mode: number): Promise<Buffer> => readFileNoFollow(path, { mode });

// The whole file at path, opened without following a link and refused unless it is a regular
// file, whoever owns it (a file the user names, a lock file another tool writes).
export const readRegularFile = (path: string): Promise<Buffer> => readFileNoFollow(path, {});

async function readFileNoFollow(path: string, owned: { mode?: number }): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      fail('not a regular file');
    }
    if (owned.mode !== undefined && (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== owned.mode)) {
      fail('not owned, or the wrong file mode');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// Whether anything is at path (a link included); errors other than ENOENT are passed on.
export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

// Refused unless path is a real directory this user owns, opened without following a link (a link
// or a file there is a failure; ENOENT is passed on as is). With mode, its mode must be exactly
// that: set to it when fix is true, else refused.
export async function checkOwnedDir(path: string, mode?: number, fix = false): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) =>
    (error.code === 'ELOOP' || error.code === 'ENOTDIR' ? fail('not an owned directory: a link or a file') : Promise.reject(error)));
  try {
    const info = await handle.stat();
    if (!info.isDirectory() || info.uid !== process.getuid?.()) {
      fail('not an owned directory');
    }
    if (mode !== undefined && (info.mode & 0o7777) !== mode) {
      if (!fix) {
        fail('an owned directory of the wrong mode');
      }
      await handle.chmod(mode);
    }
  } finally {
    await handle.close();
  }
}

// Refused when a folder above path (from / down to its parent) is a link or not a directory, so
// nothing is read or made through a link above a root; stops at the first missing folder.
async function refuseLinksAbove(path: string): Promise<void> {
  let folder: string = sep;
  for (const part of dirname(resolve(path)).split(sep).filter(Boolean)) {
    folder = join(folder, part);
    const info = await lstat(folder).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (info === undefined) {
      return;
    }
    if (!info.isDirectory()) {
      fail('a link or a file above the folder');
    }
  }
}

// A settings or state root: no link at or above it, and itself a real directory this user owns
// (ENOENT passed on as is). With made, a missing root is created with mode 0700, only after the
// folders above it are checked, so nothing is made through a link.
export async function checkRoot(root: string, made = false): Promise<void> {
  if (made) {
    await refuseLinksAbove(root);
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  await refuseLinksAbove(root);
  await checkOwnedDir(root);
}

// A real directory this user owns at path (never a link); created with mode 0700 when missing.
// With mode, set to exactly that mode.
export async function ownedDir(path: string, mode?: number): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)));
  await checkOwnedDir(path, mode, true);
}

// root/parts..., root and each part a real owned directory (never a link), created as needed;
// returns the last. No folder above root may be a link either (checkRoot).
export const ownedDirs = (root: string, ...parts: string[]): Promise<string> => dirsUnder(root, parts);

// As ownedDirs, with each part (not root) set to mode 0700.
export const privateDirs = (root: string, ...parts: string[]): Promise<string> => dirsUnder(root, parts, 0o700);

async function dirsUnder(root: string, parts: readonly string[], mode?: number): Promise<string> {
  await checkRoot(root, true);
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    await ownedDir(path, mode);
  }
  return path;
}

// Parses JSON text with schema, any failure a SkillSourceError.
export function parseJson<T>(bytes: Buffer, schema: z.ZodType<T>): T {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { // not UTF-8 JSON: refused as invalid
    return fail('not JSON');
  }
  const parsed = schema.safeParse(data);
  return parsed.success ? parsed.data : fail('schema mismatch');
}

// The registry; undefined when there is no file (or no settings folder). The settings folder
// must be a real owned directory, with no link at or above it.
export async function loadSkillSourceRegistry(configRoot: string = configDir()): Promise<SkillSourceRegistry | undefined> {
  let bytes: Buffer;
  try {
    await checkRoot(configRoot);
    bytes = await readOwnedFile(join(configRoot, REGISTRY_FILE), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return parseJson(bytes, registrySchema);
}

// Writes the registry whole: a temp file set to mode 0600 before it is renamed over the file.
export async function writeSkillSourceRegistry(configRoot: string, registry: SkillSourceRegistry): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(registrySchema.parse(registry), null, 2)}\n`);
  await writeFileAtomicWith(join(configRoot, REGISTRY_FILE), async (handle: FileHandle) => {
    await handle.chmod(0o600);
    await handle.writeFile(bytes);
  }, 0o600);
}

// Runs work holding the registry's lock, so its read and its write are one step.
export async function withRegistryLock<T>(configRoot: string, work: () => Promise<T>): Promise<T> {
  await checkRoot(configRoot, true);
  return withLock(join(configRoot, LOCK_FILE), work);
}

// The canonical form of a pin, for comparing two: fields in schema order, skills sorted by ID.
export function canonicalPin(pin: SkillSourcePin): string {
  const sortedSkills = Object.fromEntries(Object.entries(pin.skills).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
  return JSON.stringify([pin.id, pin.origin, pin.commit, pin.content_sha256, sortedSkills]);
}
