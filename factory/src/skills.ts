// Snapshot installed skills for job steps. Publish a complete copy by swapping the skills link.
// Record the folder and step lists at job start so jobs can use the same snapshot at each turn.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, cp, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { type Job, JobStore } from './jobs.js';
import { listOf, ROLES, type RoleSkills, rolesOf, SKILL_NAME } from './skill-roles.js';
import { type Group, isGroup, OWN_STEP_HANDLER, SKILL_STEPS, type Step, type Template } from './workflow-schema.js';

const VERSIONS = 'versions.json';
const FOLDERS = 'skills.d';
// Give unpinned folders a grace period for jobs with no saved folder or just archived.
const KEEP_OLD_MS = 7 * 24 * 3600 * 1000;
const RECORDED = /^skills\.d\/[\w-]+$/;
// Use a folder that sync never creates when a job has no copy to bind.
const NO_COPIES = `${FOLDERS}/none`;
// The skills event is written near the start of events.jsonl.
const EVENTS_HEAD = 64 * 1024;
export const MAX_SKILL_BLOCKS_BYTES = 64 * 1024;
export const MAX_SKILL_TEXT_BYTES = 256 * 1024;

type SkillStep = (typeof SKILL_STEPS)[number];
const isSkillStep = (id: string): id is SkillStep => (SKILL_STEPS as readonly string[]).includes(id);
export type StepSkills = Record<string, string[]>;

export function stepsOf(value: unknown): StepSkills {
  const lists = typeof value === 'object' && value !== null ? value : {};
  return Object.fromEntries(Object.entries(lists).flatMap(([step, given]) => {
    const list = listOf(given);
    return list === undefined ? [] : [[step, list]];
  }));
}

// An explicitly disabled last review with a skill list records an empty list.
export function stepLists({ flow, bindings: { actions = {} } }: Pick<Template, 'flow' | 'bindings'>): StepSkills {
  const steps = (group: Group): Step[] => group.children.flatMap((child) => (isGroup(child) ? steps(child) : [child]));
  const own = (step: Step): boolean => Object.hasOwn(actions, step.action) && actions[step.action]!.handler === OWN_STEP_HANDLER;
  const listed = (step: Step): string[] | undefined => (step.id === 'last_review' && step.enabled === false && step.skills !== undefined ? [] : step.skills);
  return stepsOf(Object.fromEntries(steps(flow).filter((step) => isSkillStep(step.id) || own(step)).map((step) => [step.id, listed(step)])));
}

export interface SkillsSync {
  versions: Record<string, string>;
  // Requested skills missing from the source or lock, or marked unreadable.
  missing: string[];
  // Installed skills whose files could not be read or copied.
  unreadable?: string[];
  // The folder this sync used or built. A later sync can move the link to a different folder.
  folder: string | undefined;
}

export class SyncFailed extends Error {
  constructor(message: string, readonly snapshot: Omit<SkillsSync, 'missing' | 'unreadable'>) {
    super(message);
    this.name = 'SyncFailed';
  }
}

export function skillsSource(env: NodeJS.ProcessEnv = process.env): { dir: string; lock: string } {
  const dir = env.SF_SKILLS_DIR || join(env.HOME || homedir(), '.agents', 'skills');
  return { dir, lock: join(dirname(dir), '.skill-lock.json') };
}

export const skillsSnapshot = (stateDir: string): string => join(stateDir, 'skills');
export const snapshotSkillFile = (stateDir: string, skill: string): string => join(skillsSnapshot(stateDir), skill, 'SKILL.md');

async function lockEntries(env: NodeJS.ProcessEnv): Promise<Record<string, Record<string, unknown>> | undefined> {
  try {
    const skills = (JSON.parse(await readFile(skillsSource(env).lock, 'utf8')) as { skills?: unknown }).skills ?? {};
    return typeof skills === 'object' && skills !== null && !Array.isArray(skills) ? skills as Record<string, Record<string, unknown>> : undefined;
  } catch { // A missing, unreadable or invalid JSON lock supplies no entries.
    return undefined;
  }
}

// Follow links as the copy does. Reject cycles and special files such as pipes.
async function filesHash(dir: string): Promise<string | undefined> {
  const hash = createHash('sha256');
  const visit = async (path: string, above: readonly string[]): Promise<void> => {
    const found = await stat(path);
    if (found.isDirectory()) {
      const folder = await realpath(path);
      if (above.includes(folder)) {
        throw new Error('A folder links to one it is in.');
      }
      for (const name of (await readdir(path)).sort()) {
        await visit(join(path, name), [...above, folder]);
      }
      return;
    }
    if (!found.isFile()) {
      throw new Error('Not a file.');
    }
    const bytes = await readFile(path);
    hash.update(`${relative(dir, path)}\0${bytes.length}\0`).update(bytes);
  };
  return visit(dir, []).then(() => hash.digest('hex'), () => undefined);
}

// Hash the skill folder if the lock has no hash. Keep the name with an undefined value on failure.
async function sourceHashes(env: NodeJS.ProcessEnv, names: readonly string[]): Promise<Map<string, string | undefined> | undefined> {
  const skills = await lockEntries(env);
  if (skills === undefined || !(await isFolder(skillsSource(env).dir))) {
    return undefined;
  }
  const hashes = new Map<string, string | undefined>();
  for (const name of names.filter((listed) => Object.hasOwn(skills, listed))) {
    const own = skills[name]?.skillFolderHash;
    hashes.set(name, typeof own === 'string' && own !== '' ? own : await filesHash(join(skillsSource(env).dir, name)));
  }
  return hashes;
}

// Read the link once so the versions and files come from the same folder during concurrent syncs.
async function currentSnapshot(stateDir: string): Promise<{ folder: string | undefined; versions: Record<string, string> }> {
  const target = await readlink(skillsSnapshot(stateDir)).catch(() => undefined);
  const folder = target === undefined ? undefined : resolve(stateDir, target);
  if (folder === undefined || !(await isFolder(folder))) {
    return { folder: undefined, versions: {} };
  }
  try {
    return { folder, versions: JSON.parse(await readFile(join(folder, VERSIONS), 'utf8')) as Record<string, string> };
  } catch { // If versions.json cannot be read, trust no saved versions.
    return { folder, versions: {} };
  }
}

// A copy that hits ENOENT can leave partial files. Remove them before trying the saved copy.
async function copySkill(from: string, to: string): Promise<boolean> {
  try {
    await cp(from, to, { recursive: true, dereference: true, errorOnExist: true, force: false });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await rm(to, { recursive: true, force: true });
      return false;
    }
    throw error;
  }
}

const cause = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isFolder = async (path: string): Promise<boolean> => (await stat(path).catch(() => undefined))?.isDirectory() === true;

export async function syncSkills(stateDir: string, env: NodeJS.ProcessEnv, steps: StepSkills): Promise<SkillsSync> {
  const names = [...new Set(Object.values(steps).flat())];
  const hashes = (await sourceHashes(env, names)) ?? new Map<string, string | undefined>();
  const current = await currentSnapshot(stateDir);
  try {
    return await rebuild(stateDir, env, names, hashes, current);
  } catch (error) {
    throw new SyncFailed(cause(error), { versions: current.versions, folder: current.folder });
  }
}

async function rebuild(
  stateDir: string, env: NodeJS.ProcessEnv, names: string[], hashes: ReadonlyMap<string, string | undefined>, current: { folder: string | undefined; versions: Record<string, string> },
): Promise<SkillsSync> {
  const source = skillsSource(env).dir;
  const kept = (name: string): boolean => typeof current.versions[name] === 'string';
  const versions: Record<string, string> = Object.fromEntries(names.filter(kept).map((name) => [name, current.versions[name]!]));
  const missing = new Set<string>(names.filter((name) => hashes.get(name) === undefined));
  const unreadable = new Set<string>();
  const changed: string[] = [];
  const present = async (name: string): Promise<boolean> => (await stat(join(source, name, 'SKILL.md')).catch(() => undefined))?.isFile() === true;
  // Retain the saved copy when the source lacks SKILL.md, even if the lock has a different hash.
  for (const name of names.filter((skill) => hashes.has(skill))) {
    if (!(await present(name))) {
      missing.add(name);
    } else if (hashes.get(name) === undefined) {
      unreadable.add(name);
    } else if (hashes.get(name) !== current.versions[name]) {
      changed.push(name);
    }
  }
  const result = (folder: string | undefined): SkillsSync => ({
    versions, missing: names.filter((name) => missing.has(name)), ...(unreadable.size > 0 ? { unreadable: names.filter((name) => unreadable.has(name)) } : {}), folder,
  });
  const dropped = Object.keys(current.versions).filter((name) => !names.includes(name));
  if (changed.length === 0 && dropped.length === 0) {
    return result(current.folder);
  }
  const id = `${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const folder = join(stateDir, FOLDERS, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of names) {
    if (changed.includes(name) && (await copySkill(join(source, name), join(folder, name)))) {
      versions[name] = hashes.get(name)!;
      continue;
    }
    if (changed.includes(name)) {
      missing.add(name);
      if (await present(name)) {
        unreadable.add(name);
      }
    }
    if (kept(name) && (current.folder === undefined || !(await copySkill(join(current.folder, name), join(folder, name))))) {
      delete versions[name];
    }
  }
  await writeFile(join(folder, VERSIONS), `${JSON.stringify(versions, null, 2)}\n`);
  const link = join(stateDir, `.skills-${id}`);
  await symlink(join(FOLDERS, id), link);
  await rename(link, skillsSnapshot(stateDir)).catch(async (error: unknown) => {
    await unlink(link).catch(() => undefined);
    throw error;
  });
  // Log cleanup failures because the link swap has already succeeded.
  await removeOld(stateDir, current.folder).catch((error: unknown) => console.error(`warning: the old skills folders could not be removed: ${cause(error)}`));
  return result(folder);
}

// Start the cleanup grace period when a snapshot is replaced.
async function removeOld(stateDir: string, replaced: string | undefined): Promise<void> {
  if (replaced !== undefined) {
    await utimes(replaced, new Date(), new Date()).catch(() => undefined);
  }
  const current = (await readlink(skillsSnapshot(stateDir)).catch(() => '')).split('/').at(-1);
  const pinned = await pinnedFolders(stateDir);
  for (const name of await readdir(join(stateDir, FOLDERS))) {
    const path = join(stateDir, FOLDERS, name);
    if (name !== current && !pinned.has(`${FOLDERS}/${name}`) && Date.now() - (await stat(path).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > KEEP_OLD_MS) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

// Keep folders pinned by any unarchived job, including finished jobs.
async function pinnedFolders(stateDir: string): Promise<Set<string>> {
  const jobs = new JobStore(stateDir);
  const pinned = new Set<string>();
  for (const dir of (await jobs.listAll()).filter((entry) => !entry.archived)) {
    const { folder } = await recorded(jobs.eventsPath(dir.workspace, dir.name));
    if (folder !== undefined) {
      pinned.add(folder);
    }
  }
  return pinned;
}

// Read past the first chunk through the next newline so a large skills event stays intact.
async function eventsHead(events: string): Promise<string> {
  const handle = await open(events, 'r');
  try {
    const chunks: Buffer[] = [];
    for (let at = 0; ;) {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(EVENTS_HEAD), 0, EVENTS_HEAD, at);
      const chunk = buffer.subarray(0, bytesRead);
      const end = at < EVENTS_HEAD ? -1 : chunk.indexOf('\n');
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      at += bytesRead;
      if (bytesRead === 0 || end >= 0) {
        return Buffer.concat(chunks).toString('utf8');
      }
    }
  } finally {
    await handle.close();
  }
}

// Reserve absent for skills missing from the source or lock at job start that had no saved copy.
async function recorded(events: string): Promise<{ folder?: string; roles?: RoleSkills; steps?: StepSkills; absent?: string[]; copies?: boolean }> {
  let head: string;
  try {
    head = await eventsHead(events);
  } catch { // A missing or unreadable event log supplies no skill record.
    return {};
  }
  for (const line of head.split('\n')) {
    try {
      const record = JSON.parse(line) as { type?: unknown; versions?: unknown; missing?: unknown; unreadable?: unknown; folder?: unknown; roles?: unknown; steps?: unknown };
      if (record.type === 'skills') {
        const versions = typeof record.versions === 'object' && record.versions !== null ? record.versions : {};
        const unreadable = listOf(record.unreadable) ?? [];
        return {
          absent: (listOf(record.missing) ?? []).filter((name) => !Object.hasOwn(versions, name) && !unreadable.includes(name)), copies: Object.keys(versions).length > 0,
          ...(typeof record.folder === 'string' && RECORDED.test(record.folder) ? { folder: record.folder } : {}),
          ...(typeof record.roles === 'object' && record.roles !== null ? { roles: rolesOf({ roles: record.roles }) } : {}),
          ...(typeof record.steps === 'object' && record.steps !== null ? { steps: stepsOf(record.steps) } : {}),
        };
      }
    } catch { // Skip malformed records, including a partial last line.
    }
  }
  return {};
}

export interface JobSkills {
  folder: string;
  roles: RoleSkills & Partial<Record<SkillStep, string[]>>;
  steps: StepSkills;
}

const withoutSkills = (): RoleSkills => Object.fromEntries(ROLES.map((role) => [role, []])) as unknown as RoleSkills;

export async function jobSkills(stateDir: string, events: string): Promise<JobSkills> {
  const { folder, roles, steps, absent = [], copies = false } = await recorded(events);
  // With only step lists in the event, any unlisted role gets an empty list.
  const byRole = roles ?? (steps === undefined ? rolesOf(undefined) : withoutSkills());
  // Skip absent skills in step lists. Keep unreadable ones so a failed read is visible at launch.
  const passed = roles === undefined ? absent : [];
  // Keep a job that started without copies from picking up a later job's snapshot.
  const own = folder ?? (steps !== undefined && roles === undefined && !copies ? NO_COPIES : undefined);
  return {
    // Use the current link if a recorded folder is gone.
    folder: own !== undefined && (own === NO_COPIES || (await isFolder(join(stateDir, own)))) ? join(stateDir, own) : skillsSnapshot(stateDir),
    roles: { ...byRole, ...Object.fromEntries(Object.entries(steps ?? {}).filter(([step]) => isSkillStep(step))) },
    steps: Object.fromEntries(Object.entries(steps ?? {}).map(([step, names]) => [step, names.filter((name) => !passed.includes(name))])),
  };
}

// An empty recorded list disables last review even with a registry key.
// A nonempty list whose skills were all skipped leaves the review enabled.
export type LastReviewSkills = { folder: string; skills: string[] } | { key: string };
export async function lastReviewSkills(stateDir: string, events: string, key: string | undefined): Promise<LastReviewSkills | undefined> {
  const { folder, roles: { last_review: listed }, steps: { last_review: skills = [] } } = await jobSkills(stateDir, events);
  if (listed === undefined) {
    return key === undefined ? undefined : { key };
  }
  return listed.length === 0 ? undefined : { folder, skills };
}

// A verified snapshot with a skill_pins field passes this check even when that map is empty.
export const lastReviewHasSkill = async (follows: LastReviewSkills | undefined, jobDir: string): Promise<boolean> =>
  follows !== undefined || (await import('./workflow-skills.js')).pinBearing(jobDir);

export type TurnStep = Extract<SkillStep, 'implement' | 'fix' | 'mr_text'>;
export const turnStep = (job: Pick<Job, 'last_applied_fix'>, mrText = false): TurnStep => (mrText ? 'mr_text' : job.last_applied_fix === undefined ? 'implement' : 'fix');

export const turnSkills = ({ roles }: Pick<JobSkills, 'roles'>, step: TurnStep): string[] => roles[step] ?? roles.implementer;

export async function implementerSkills(stateDir: string, events: string, step: TurnStep = 'implement'): Promise<string[]> {
  const skills = await jobSkills(stateDir, events);
  return turnSkills(skills, step).map((name) => join(skills.folder, name));
}

export interface SyncLog {
  env?: NodeJS.ProcessEnv;
  steps: StepSkills;
  job?: string;
  log?: string;
}

// A failed write to runner.log must never stop the job. The warning is already on stderr.
async function warn(text: string, { job, log }: SyncLog): Promise<void> {
  const line = `warning: ${job === undefined ? '' : `${job}: `}${text}`;
  console.error(line);
  if (log !== undefined) {
    await appendFile(log, `${line}\n`, { mode: 0o600 }).catch(() => undefined);
  }
}

async function syncAndWarn(stateDir: string, options: SyncLog): Promise<SkillsSync> {
  const env = options.env ?? process.env;
  try {
    const result = await syncSkills(stateDir, env, options.steps);
    if (result.missing.length > 0) {
      await warn(`skills missing in ${skillsSource(env).dir} or its lock file: ${result.missing.join(', ')}; the snapshot keeps the copies it has`, options);
    }
    return result;
  } catch (error) {
    await warn(`the skills could not be synced: ${cause(error)}`, options);
    throw error;
  }
}

// With error, versions describe the snapshot before the failed sync and missing is absent.
// A failed sync cannot establish which skills are missing.
export type SkillsEvent = { type: 'skills'; versions: Record<string, string>; missing?: string[]; unreadable?: string[]; folder?: string; error?: string; roles?: RoleSkills; steps?: StepSkills };

// Record the folder returned by the sync. Rereading the link can pick up another job's folder.
// A SyncFailed carries the fallback snapshot and allows the job to proceed.
export async function recordSkills(stateDir: string, append: (record: SkillsEvent) => Promise<void>, options: SyncLog): Promise<void> {
  let used: Omit<SkillsSync, 'missing'> & { missing?: string[] };
  let error: string | undefined;
  try {
    used = await syncAndWarn(stateDir, options);
  } catch (failure) {
    if (!(failure instanceof SyncFailed)) {
      throw failure;
    }
    ({ snapshot: used, message: error } = failure);
  }
  const folder = used.folder === undefined ? undefined : relative(stateDir, used.folder);
  const missing = used.missing ?? [];
  await append({
    type: 'skills', versions: used.versions, ...(missing.length > 0 ? { missing } : {}), ...(used.unreadable !== undefined ? { unreadable: used.unreadable } : {}),
    ...(folder !== undefined && RECORDED.test(folder) ? { folder } : {}), ...(error !== undefined ? { error } : {}), steps: options.steps,
  });
}

export function skillsText(record: Omit<SkillsEvent, 'type'>): string {
  const used = Object.entries(record.versions).map(([name, hash]) => `${name} ${hash.slice(0, 7)}`);
  const missing = (record.missing ?? []).map((name) => `${name} (${Object.hasOwn(record.versions, name) ? 'kept the copy' : 'not available'})`);
  const failed = record.error === undefined ? '' : `; the sync failed (${record.error}), the snapshot as it was`;
  const lists = (names: readonly string[], of: Partial<Record<string, string[]>>): string => names.map((name) => `${name} ${of[name]!.join(', ') || 'none'}`).join('; ');
  const roles = record.roles === undefined ? '' : `; by role: ${lists(ROLES, record.roles)}`;
  const own = SKILL_STEPS.filter((step) => record.steps?.[step] !== undefined);
  const steps = own.length === 0 ? '' : `; the workflow's own, by step: ${lists(own, record.steps!)}`;
  return `Skills: ${used.length > 0 ? used.join(', ') : 'none'}${missing.length > 0 ? `; missing in the source: ${missing.join(', ')}` : ''}${failed}${roles}${steps}.`;
}

function descriptionOf(text: string): string | null {
  const line = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]?.split(/\r?\n/).find((entry) => entry.startsWith('description:'));
  const value = line?.slice('description:'.length).trim().replace(/^(["'])(.*)\1$/, '$2') ?? '';
  return value === '' ? null : value;
}

export interface InstalledSkill {
  name: string;
  source: string | null;
  updated: string | null;
  description: string | null;
}

// Open without blocking so a pipe cannot hold the read waiting for a writer.
async function fileText(path: string): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? await handle!.readFile('utf8') : undefined;
  } catch { // A failed file read supplies no text.
    return undefined;
  } finally {
    await handle?.close();
  }
}

// A skill counts as installed when the lock lists it and its SKILL.md is readable.
export async function installedSkills(env: NodeJS.ProcessEnv = process.env): Promise<InstalledSkill[]> {
  const entries = (await lockEntries(env)) ?? {};
  const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
  const skills: InstalledSkill[] = [];
  for (const name of Object.keys(entries).filter((entry) => SKILL_NAME.test(entry)).sort()) {
    const file = await fileText(join(skillsSource(env).dir, name, 'SKILL.md'));
    if (file !== undefined) {
      skills.push({ name, source: text(entries[name]?.source), updated: text(entries[name]?.updatedAt), description: descriptionOf(file) });
    }
  }
  return skills;
}

export const skillMembers = async (env: NodeJS.ProcessEnv = process.env): Promise<ReadonlySet<string>> => new Set((await installedSkills(env)).map((skill) => skill.name));

// Read one extra byte to detect truncation, then back up to a UTF-8 boundary.
export async function skillText(name: string, env: NodeJS.ProcessEnv = process.env): Promise<{ name: string; text: string; truncated: boolean }> {
  if (!SKILL_NAME.test(name) || !(await installedSkills(env)).some((skill) => skill.name === name)) {
    throw new FactoryError('skill_not_installed', `"${name.slice(0, 100)}" is not an installed skill.`);
  }
  const handle = await open(join(skillsSource(env).dir, name, 'SKILL.md'), 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_SKILL_TEXT_BYTES + 1), 0, MAX_SKILL_TEXT_BYTES + 1, 0);
    let end = Math.min(bytesRead, MAX_SKILL_TEXT_BYTES);
    while (end < bytesRead && end > 0 && (buffer[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    return { name, text: buffer.subarray(0, end).toString('utf8'), truncated: bytesRead > MAX_SKILL_TEXT_BYTES };
  } finally {
    await handle.close();
  }
}

// Skip missing files. Other read errors propagate.
export async function planSkills(skillPath: string | readonly string[] = process.env.SF_PLAN_SKILL ?? ''): Promise<{ planSkill: string | undefined; planMissing: string[] }> {
  const paths = typeof skillPath === 'string' ? [skillPath].filter((file) => file !== '') : skillPath;
  const read = await Promise.all(paths.map((file) => readFile(file, 'utf8').catch((error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Promise.reject(error)))));
  const bodies = read.flatMap((skill) => (skill === undefined ? [] : [skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()]));
  return { planSkill: bodies.length > 0 ? bodies.join('\n\n') : undefined, planMissing: paths.filter((_, index) => read[index] === undefined) };
}

export function planWarning({ planSkill, planMissing = [] }: { planSkill: string | undefined; planMissing?: string[] }): string | undefined {
  const alone = planSkill === undefined ? 'the instructions are the Quick start alone' : 'the method is the other skills';
  return planMissing.length > 0 ? `warning: no planning skill at ${planMissing.join(', ')}; ${alone}` : undefined;
}

export const SKILL_BLOCKS_LINE = 'The skills below (<skill> blocks) are chosen for this work: follow each where it fits what you are asked to do here; where one and the rules above differ, the rules win.';

export const omittedLines = (omitted: readonly string[]): string[] =>
  (omitted.length > 0 ? [`(Left out of the method, over ${MAX_SKILL_BLOCKS_BYTES / 1024} KiB or not text: ${omitted.join(', ')}.)`] : []);

// Skip a block that would exceed the budget and try the later skills.
export async function skillBlocks(folder: string, names: readonly string[], maxBytes = MAX_SKILL_BLOCKS_BYTES): Promise<{ text: string; included: string[]; omitted: string[] }> {
  const blocks: string[] = [];
  const included: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const name of names) {
    const file = SKILL_NAME.test(name) ? await readFile(join(folder, name, 'SKILL.md'), 'utf8').catch(() => undefined) : undefined;
    const block = file === undefined ? undefined : `<skill name="${name}">\n${file.trim()}\n</skill>`;
    const bytes = block === undefined ? 0 : Buffer.byteLength(block) + 1;
    if (block === undefined || used + bytes > maxBytes) {
      omitted.push(name);
      continue;
    }
    blocks.push(block);
    included.push(name);
    used += bytes;
  }
  return { text: blocks.join('\n'), included, omitted };
}

// Omit both lists when no skills were requested. A request can have zero included skills.
export interface SkillNames {
  skills?: string[];
  skills_omitted?: string[];
}

export async function skillBlocksOf(folder: string, chosen: readonly string[]): Promise<{ text: string; names: SkillNames }> {
  const blocks = await skillBlocks(folder, chosen);
  return { text: blocks.text, names: chosen.length > 0 ? { skills: blocks.included, skills_omitted: blocks.omitted } : {} };
}
