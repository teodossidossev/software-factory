// The agents' skills: the user's installed ones (the `skills` tool's ~/.agents/skills, or
// SF_SKILLS_DIR), copied verbatim into a snapshot under the state directory, never edited. Which
// skills an agent of a job uses is the list of its step in the job's workflow (steps.<id>.skills), and
// none without a list; the snapshot holds the skills of the lists of the job that started last. The
// Implementer's wrapper binds its step's skills' folders read-only at <config dir>/skills; the reviewers
// get theirs in their prompts (code-review as their method, the others as <skill> blocks, skillBlocks),
// and so do the simplification pass and the last review (src/last-review.ts's skillsMethod). The skills
// of the planning, before a job, are read from the installed ones (src/planning-skills.ts).
//
// The snapshot, <state dir>/skills, is a link to one folder of <state dir>/skills.d/, each folder a
// full set: every listed skill's folder and versions.json ({ <name>: <skillFolderHash> }). A sync
// (once at each job's start) compares the
// lock file's hashes with versions.json (each skill's source folder looked up, and walked only for a
// skill the lock file gives no hash, whose files' hash stands in: filesHash): equal, nothing is copied;
// else a new folder is built (the changed skills from the source, the others from the current snapshot)
// and the link swapped to it by a rename, so a session never sees a half copy. Two syncs at once each
// build their own folder; the last swap wins.
// A skill absent from the source or the lock file keeps its copy (none when it never had one).
// A job is pinned to its snapshot and its lists: its skills event records the folder the link
// named at its start and the list of each step that has one in the
// job's workflow (stepLists), which its launches use
// (jobSkills); each turn's wrapper binds that folder's skills of the turn's step (turnStep), and the
// cleanup keeps the folders the jobs not yet archived recorded.
// Nothing here writes into the skills' source, ~/.claude or a workspace's checkout, with one
// exception: the coordinator's column (src/coordinator-skills.ts) changes the skillOverrides key of
// the coordinator checkout's .claude/settings.local.json, Claude Code's own per-project switch.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, cp, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  COORDINATOR, type CoordinatorColumn, coordinatorForClients, coordinatorSkills, type CoordinatorSkills, setCoordinatorSkills, switchCoordinatorSkill,
} from './coordinator-skills.js';
import { FactoryError } from './errors.js';
import { type Job, JobStore } from './jobs.js';
import { listOf, ROLES, type RoleSkills, rolesOf, SKILL_NAME } from './skill-roles.js';
import { type Group, isGroup, OWN_STEP_HANDLER, SKILL_STEPS, type Step, type Template } from './workflow-schema.js';

const VERSIONS = 'versions.json';
const FOLDERS = 'skills.d';
// A folder of skills.d that is not current and no live job recorded is removed once this long
// past being replaced: a job with no recorded folder, or one just archived, may still bind it.
const KEEP_OLD_MS = 7 * 24 * 3600 * 1000;
// A folder as a job's skills event records it, relative to the state directory: skills.d/<id>.
const RECORDED = /^skills\.d\/[\w-]+$/;
// The folder of a job that found no copy at its start (jobSkills): never made, since a sync's folders
// are named by their time, so every skill is missing in it.
const NO_COPIES = `${FOLDERS}/none`;
// A job's skills event starts within this many bytes of its events.jsonl: its start writes it among the first lines (eventsHead).
const EVENTS_HEAD = 64 * 1024;
// The most of the <skill> blocks one prompt takes, all together (skillBlocks).
export const MAX_SKILL_BLOCKS_BYTES = 64 * 1024;
// The most of a skill's SKILL.md GET api/skills/<name> answers (skillText).
export const MAX_SKILL_TEXT_BYTES = 256 * 1024;

// The lists a workflow gives the steps whose launches use skills, by step ID: those of SKILL_STEPS and
// a workspace's own step, whose ID is any.
type SkillStep = (typeof SKILL_STEPS)[number];
const isSkillStep = (id: string): id is SkillStep => (SKILL_STEPS as readonly string[]).includes(id);
export type StepSkills = Record<string, string[]>;

// Those lists from a parsed value (anything), each as listOf reads one.
export function stepsOf(value: unknown): StepSkills {
  const lists = typeof value === 'object' && value !== null ? value : {};
  return Object.fromEntries(Object.entries(lists).flatMap(([step, given]) => {
    const list = listOf(given);
    return list === undefined ? [] : [[step, list]];
  }));
}

// The lists a workflow gives the steps, an empty one included. The last review's list also
// decides whether there is one, on the classic engine too, which never reads a step's enabled: a list
// at last_review with enabled: false is an empty one here.
export function stepLists({ flow, bindings: { actions = {} } }: Pick<Template, 'flow' | 'bindings'>): StepSkills {
  const steps = (group: Group): Step[] => group.children.flatMap((child) => (isGroup(child) ? steps(child) : [child]));
  const own = (step: Step): boolean => Object.hasOwn(actions, step.action) && actions[step.action]!.handler === OWN_STEP_HANDLER;
  const listed = (step: Step): string[] | undefined => (step.id === 'last_review' && step.enabled === false && step.skills !== undefined ? [] : step.skills);
  return stepsOf(Object.fromEntries(steps(flow).filter((step) => isSkillStep(step.id) || own(step)).map((step) => [step.id, listed(step)])));
}

export interface SkillsSync {
  // The hash of each skill the snapshot holds.
  versions: Record<string, string>;
  // The listed skills absent from the source or the lock file (all when either is missing).
  missing: string[];
  // Those of missing that are installed (the lock file names them and their SKILL.md is there) but whose
  // files could not be read or copied; only when there is one.
  unreadable?: string[];
  // The folder its link named once the sync was done (the one it built, or
  // the current one it compared against; none without a snapshot), which a later sync
  // cannot change, since that one builds a folder of its own and only swaps the link.
  folder: string | undefined;
}

// A sync that failed after it read the current snapshot: its cause, and
// that snapshot as it was (versions, folder), which a job then records.
export class SyncFailed extends Error {
  constructor(message: string, readonly snapshot: Omit<SkillsSync, 'missing' | 'unreadable'>) {
    super(message);
    this.name = 'SyncFailed';
  }
}

// The source: the skills folder (SF_SKILLS_DIR, else ~/.agents/skills) and the lock file next to it.
export function skillsSource(env: NodeJS.ProcessEnv = process.env): { dir: string; lock: string } {
  const dir = env.SF_SKILLS_DIR || join(env.HOME || homedir(), '.agents', 'skills');
  return { dir, lock: join(dirname(dir), '.skill-lock.json') };
}

// The snapshot's link; a skill's file in it.
export const skillsSnapshot = (stateDir: string): string => join(stateDir, 'skills');
export const snapshotSkillFile = (stateDir: string, skill: string): string => join(skillsSnapshot(stateDir), skill, 'SKILL.md');

// The lock file's entries by skill name; undefined when the file is missing or not a lock file.
async function lockEntries(env: NodeJS.ProcessEnv): Promise<Record<string, Record<string, unknown>> | undefined> {
  try {
    const skills = (JSON.parse(await readFile(skillsSource(env).lock, 'utf8')) as { skills?: unknown }).skills ?? {};
    return typeof skills === 'object' && skills !== null && !Array.isArray(skills) ? skills as Record<string, Record<string, unknown>> : undefined;
  } catch { // no lock file, or a file that is not JSON
    return undefined;
  }
}

// The hash of a skill's files, their paths and contents, links followed as its copy follows them;
// undefined when they cannot be read (a pipe, whose read would wait, among them) or a folder links to
// one it is in.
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

// The hash of each of names the lock file lists: its own, else (a skill installed from a local folder
// has none there) its files' (filesHash; undefined when they cannot be read); undefined when the file or
// the source folder is missing or the file is not a lock file. A Map, since a skill may have a name that
// every object inherits (constructor).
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

// The current snapshot: the folder its link names, read once so the copies taken from it match its
// versions even when another sync swaps the link meanwhile, and its versions; none before the first sync
// and when that folder is gone.
async function currentSnapshot(stateDir: string): Promise<{ folder: string | undefined; versions: Record<string, string> }> {
  const target = await readlink(skillsSnapshot(stateDir)).catch(() => undefined);
  const folder = target === undefined ? undefined : resolve(stateDir, target);
  if (folder === undefined || !(await isFolder(folder))) {
    return { folder: undefined, versions: {} };
  }
  try {
    return { folder, versions: JSON.parse(await readFile(join(folder, VERSIONS), 'utf8')) as Record<string, string> };
  } catch { // an unreadable versions.json: nothing is kept, every skill is copied from the source
    return { folder, versions: {} };
  }
}

// One copy of a skill's folder, links followed; false when the folder is not there.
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

// A failure's cause, as one line.
const cause = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isFolder = async (path: string): Promise<boolean> => (await stat(path).catch(() => undefined))?.isDirectory() === true;

// Brings the snapshot up to the source for every skill a list of steps holds, as the header says; what
// it then holds and what is missing, with the folder that holds those skills (SkillsSync). Any other
// skill is left out: a snapshot that holds one is replaced by a new folder without it. A failure past
// the reads is a SyncFailed carrying the current snapshot.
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

// syncSkills' comparison and, when something changed or a skill was dropped, its new folder and the swap.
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
  // A lock-listed skill whose folder is gone from the source, or has no SKILL.md (not an installed one:
  // installedSkills), is missing, whatever its hash, and keeps its copy; only a present one with a new
  // hash is a change, so a gone one causes no rebuild. A present one without a hash is unreadable.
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
  // A skill the snapshot holds that no list names now: a new folder without it, though nothing else changed.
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
  // The snapshot is updated: a cleanup that fails is one line on stderr, not a failed sync.
  await removeOld(stateDir, current.folder).catch((error: unknown) => console.error(`warning: the old skills folders could not be removed: ${cause(error)}`));
  return result(folder);
}

// After a swap: the folder replaced is marked as of now (its age counts from when it stopped being
// current, not from when it was built), then every folder of skills.d but the one the link names now
// and those a job not yet archived recorded (pinnedFolders) is removed once older than KEEP_OLD_MS.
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

// The folders the jobs not yet archived recorded at their start: their wrappers bind them.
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

// The first EVENTS_HEAD bytes of an events.jsonl and the rest of the line they end in, however long:
// a skills event has no limit (the steps' lists and their skills' versions).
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

// What a job's skills event recorded: the folder (skills.d/<id>; none for a job started before the
// event recorded it, or with no snapshot then), the roles' lists (an earlier factory's event alone has
// them), the steps' (none where the event has no steps) and the skills not installed at the start that had
// no earlier copy either (absent: missing, not unreadable; one that kept its copy has a version), and whether any skill had a version
// (copies); nothing without the event or without events.jsonl.
async function recorded(events: string): Promise<{ folder?: string; roles?: RoleSkills; steps?: StepSkills; absent?: string[]; copies?: boolean }> {
  let head: string;
  try {
    head = await eventsHead(events);
  } catch { // no events.jsonl, or one that cannot be read: nothing recorded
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
    } catch { // an empty line, or a last one not written whole: not the skills event
    }
  }
  return {};
}

// A job's skills (events: its events.jsonl): the folder its skills event recorded at its start, so a
// later sync never changes the skills of a job under way (the link when that folder is gone). An event
// with steps and no roles, this factory's, that recorded no folder and no skill's version had no copy to
// use: its job then has NO_COPIES, never the link, which a later job's sync makes or swaps; any other
// event without a folder has the link.
// And the lists it recorded, that of each step of SKILL_STEPS under its own ID. A
// step without one has no skill: every role's list is then empty. Only an event with roles, an earlier
// factory's, gives such a step its role's, and one with neither the role's default (the skills the job
// ran with then). A reviewer's role and step have one name: its step's list, when it has one, is the
// one here. steps: for the launches that take each skill whole and fail without its copy (skillsMethod),
// every step's list alone, a workspace's own step's too, whose ID may be a role's. A skill that was not
// installed at the start and has no copy (absent) is passed over there. One that was installed but could
// not be read (the event's unreadable) stays in every list, a person's and the template's, and its launch
// fails. So does a skill whose copy is gone later, and every skill of a job whose sync failed, which says
// nothing of what is installed, and of an earlier factory's event.
export interface JobSkills {
  folder: string;
  roles: RoleSkills & Partial<Record<SkillStep, string[]>>;
  steps: StepSkills;
}

const withoutSkills = (): RoleSkills => Object.fromEntries(ROLES.map((role) => [role, []])) as unknown as RoleSkills;

export async function jobSkills(stateDir: string, events: string): Promise<JobSkills> {
  const { folder, roles, steps, absent = [], copies = false } = await recorded(events);
  const byRole = roles ?? (steps === undefined ? rolesOf(undefined) : withoutSkills());
  const passed = roles === undefined ? absent : [];
  const own = folder ?? (steps !== undefined && roles === undefined && !copies ? NO_COPIES : undefined);
  return {
    folder: own !== undefined && (own === NO_COPIES || (await isFolder(join(stateDir, own)))) ? join(stateDir, own) : skillsSnapshot(stateDir),
    roles: { ...byRole, ...Object.fromEntries(Object.entries(steps ?? {}).filter(([step]) => isSkillStep(step))) },
    steps: Object.fromEntries(Object.entries(steps ?? {}).map(([step, names]) => [step, names.filter((name) => !passed.includes(name))])),
  };
}

// What a job's last review follows: the list its skills event recorded (events: its events.jsonl), else
// the workspace's last_review_skill as the registry holds it now (key). Undefined: the job has no last
// review, which an empty list says too, whatever the key. A list whose every skill was passed over
// (jobSkills) is no empty one: there is a last review, with skills empty.
export type LastReviewSkills = { folder: string; skills: string[] } | { key: string };
export async function lastReviewSkills(stateDir: string, events: string, key: string | undefined): Promise<LastReviewSkills | undefined> {
  const { folder, roles: { last_review: listed }, steps: { last_review: skills = [] } } = await jobSkills(stateDir, events);
  if (listed === undefined) {
    return key === undefined ? undefined : { key };
  }
  return listed.length === 0 ? undefined : { folder, skills };
}

// Whether a workflow run's last review has a skill to follow: lastReviewSkills' answer (follows), or
// the pinned skills of a job an earlier factory claimed (jobDir: the job's folder).
export const lastReviewHasSkill = async (follows: LastReviewSkills | undefined, jobDir: string): Promise<boolean> =>
  follows !== undefined || (await import('./workflow-skills.js')).pinBearing(jobDir);

// The Implementer's step a turn of a job belongs to: MR text for the turn that writes it, Implement
// until the first Fix is applied, then Fix. A message's and a merge conflict's turns go on with the
// step that wrote last, as the workflow's routes for a message do (owns_implement, owns_fix).
export type TurnStep = Extract<SkillStep, 'implement' | 'fix' | 'mr_text'>;
export const turnStep = (job: Pick<Job, 'last_applied_fix'>, mrText = false): TurnStep => (mrText ? 'mr_text' : job.last_applied_fix === undefined ? 'implement' : 'fix');

// The Implementer's skills in one of its steps: the step's list, else its role's (jobSkills).
export const turnSkills = ({ roles }: Pick<JobSkills, 'roles'>, step: TurnStep): string[] => roles[step] ?? roles.implementer;

// The folders of the Implementer's skills a job's (events) wrapper binds, of its pinned folder and the
// recorded list of the turn's step (jobSkills).
export async function implementerSkills(stateDir: string, events: string, step: TurnStep = 'implement'): Promise<string[]> {
  const skills = await jobSkills(stateDir, events);
  return turnSkills(skills, step).map((name) => join(skills.folder, name));
}

// What a job's start syncs and where its warning goes: steps (the lists of the job's steps), env (the
// source), job (its workspace/ticket, at the start of the line) and log (the job's runner.log, appended
// to); stderr always.
export interface SyncLog {
  env?: NodeJS.ProcessEnv;
  steps: StepSkills;
  job?: string;
  log?: string;
}

// One warning line: on stderr, and at the end of the job's runner.log when there is one (a log
// that cannot be written loses the line there, never the job).
async function warn(text: string, { job, log }: SyncLog): Promise<void> {
  const line = `warning: ${job === undefined ? '' : `${job}: `}${text}`;
  console.error(line);
  if (log !== undefined) {
    await appendFile(log, `${line}\n`, { mode: 0o600 }).catch(() => undefined);
  }
}

// A sync and its warning: one line for the skills missing in the source, or one for a sync that
// failed (rethrown). env defaults to the process's.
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

// The skills event of a job: the versions it used, the missing skills when there are any and those of them
// that are installed but could not be read (unreadable, SkillsSync's; not there without one), the folder
// its Implementer's wrappers bind (skills.d/<id>, the link's target then; none without a snapshot) and the lists the job's workflow gives its steps (steps, also when it gives none). The
// reviewers read their skills from that folder, at each review. roles: each role's list then, which an
// earlier factory recorded, with steps only when the workflow gave some.
// error: why the sync failed (its cause); versions are then the snapshot's as it was, and missing is never given
// (a skill is missing only when the source or the lock file was seen without it).
export type SkillsEvent = { type: 'skills'; versions: Record<string, string>; missing?: string[]; unreadable?: string[]; folder?: string; error?: string; roles?: RoleSkills; steps?: StepSkills };

// A job's start: syncs the snapshot and records what the job uses, its one skills event: its steps'
// lists and exactly what the sync returned (SkillsSync: the folder that holds their skills and its
// versions), never the link read again, so another job's start meanwhile (it builds its
// own folder and swaps the link) cannot pair this job's lists with a folder lacking their skills.
// Skills missing in the source, or a sync that failed (the state directory unwritable), also get one
// warning line naming the job, on stderr (sf serve's log) and in the job's runner.log. A failed sync
// records the snapshot as it was (SyncFailed's) and the failure; the job goes on.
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

// The job page's line of a skills event: the versions, the missing skills, a failed sync, then each
// role's list when an earlier factory recorded them and the list of each step of SKILL_STEPS; a list
// recorded under any other ID, as a workspace's own step's is, is not in the line.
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

// The front matter's description of a SKILL.md (one line, quotes taken off); null without one.
function descriptionOf(text: string): string | null {
  const line = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]?.split(/\r?\n/).find((entry) => entry.startsWith('description:'));
  const value = line?.slice('description:'.length).trim().replace(/^(["'])(.*)\1$/, '$2') ?? '';
  return value === '' ? null : value;
}

// An installed skill: one the lock file lists whose folder in the source has a SKILL.md, with the
// lock file's source and updatedAt and the description of its SKILL.md.
export interface InstalledSkill {
  name: string;
  source: string | null;
  updated: string | null;
  description: string | null;
}

// The text of a file, a link followed; undefined for one that cannot be read and for anything but a
// file. Opened without waiting: a pipe's open would wait for a writer.
async function fileText(path: string): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? await handle!.readFile('utf8') : undefined;
  } catch { // a read that failed: no text
    return undefined;
  } finally {
    await handle?.close();
  }
}

// The installed skills by name, read from the source and its lock file only; none without either.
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

// The names a workflow's skills lists may hold (src/workflow.ts's SkillMembers): the installed skills'.
export const skillMembers = async (env: NodeJS.ProcessEnv = process.env): Promise<ReadonlySet<string>> => new Set((await installedSkills(env)).map((skill) => skill.name));

// sf skills and GET api/skills: the installed skills and the coordinator's column
// (src/coordinator-skills.ts, read from its file each time).
export interface SkillsView {
  skills: InstalledSkill[];
  coordinator: CoordinatorSkills;
}

// This view and the two switches below take the state directory first, as their callers pass it; none of
// them reads it, since the choice they show and change is not kept there.
export async function skillsView(_stateDir: string, env: NodeJS.ProcessEnv = process.env): Promise<SkillsView> {
  const skills = await installedSkills(env);
  return { skills, coordinator: await coordinatorSkills(skills.map((skill) => skill.name), env) };
}

// The view for the dashboard: the coordinator's column without its absolute paths.
export const skillsForClients = (view: SkillsView): Omit<SkillsView, 'coordinator'> & { coordinator: CoordinatorColumn } => ({ ...view, coordinator: coordinatorForClients(view.coordinator) });

// The refusal of any role but the coordinator's, unknown_role: an agent's skills are not switched here.
function checkCoordinator(role: string): void {
  if (role !== COORDINATOR) {
    throw new FactoryError('unknown_role', `Only ${COORDINATOR} is switched here: an agent's skills are chosen in the workflow files (workflows/<workspace>.yaml, or workflows/_shared.yaml for all workspaces).`);
  }
}

// PUT api/skills/roles/coordinator: the coordinator's skills that are on, written to its settings file
// (setCoordinatorSkills).
export async function setRoleSkills(stateDir: string, role: string, skills: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<SkillsView> {
  checkCoordinator(role);
  await setCoordinatorSkills(skills, (await installedSkills(env)).map((skill) => skill.name), env);
  return skillsView(stateDir, env);
}

// sf skills set coordinator <skill> on|off: that skill's override alone (switchCoordinatorSkill).
export async function switchSkill(stateDir: string, role: string, skill: string, on: boolean, env: NodeJS.ProcessEnv = process.env): Promise<SkillsView> {
  checkCoordinator(role);
  await switchCoordinatorSkill(skill, on, (await installedSkills(env)).map((installed) => installed.name), env);
  return skillsView(stateDir, env);
}

// sf skills: one row per installed skill (its name, source, the date it was updated, the coordinator's
// state: on, - or the override, its description), then the coordinator's settings file (or
// why it has no column).
export function skillsLines(view: SkillsView): string[] {
  const coordinator = 'error' in view.coordinator ? undefined : view.coordinator;
  const state = (name: string): string[] => {
    const value = coordinator?.skills[name] ?? 'on';
    return coordinator === undefined ? [] : [value === 'on' ? 'on' : value === 'off' ? '-' : value];
  };
  const rows = [
    ['skill', 'source', 'updated', ...(coordinator === undefined ? [] : [COORDINATOR]), 'description'],
    ...view.skills.map((skill) => [skill.name, skill.source ?? '-', skill.updated?.slice(0, 10) ?? '-', ...state(skill.name), skill.description ?? '']),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return [
    ...(view.skills.length === 0 ? ['No skills installed (npx skills add installs one).'] : rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd())),
    'error' in view.coordinator
      ? `coordinator: ${view.coordinator.error.message}`
      : `coordinator: Claude Code's skillOverrides in ${view.coordinator.settings}; it applies to the next Claude Code session there (or after /skills).`,
  ];
}

// GET api/skills/<name>: an installed skill's SKILL.md from its source folder, at most
// MAX_SKILL_TEXT_BYTES (cut at a character's start, truncated then true). A name not of SKILL_NAME's
// form (a path: / or ..) or not an installed skill's is refused before anything is read.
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

// The planning method of the skill files (skillPath, else SF_PLAN_SKILL's; none for an empty one and
// without either): their bodies without the
// front matter, joined in order (undefined without any), and the files missing (left out; planWarning).
export async function planSkills(skillPath: string | readonly string[] = process.env.SF_PLAN_SKILL ?? ''): Promise<{ planSkill: string | undefined; planMissing: string[] }> {
  const paths = typeof skillPath === 'string' ? [skillPath].filter((file) => file !== '') : skillPath;
  const read = await Promise.all(paths.map((file) => readFile(file, 'utf8').catch((error: unknown) => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Promise.reject(error)))));
  const bodies = read.flatMap((skill) => (skill === undefined ? [] : [skill.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()]));
  return { planSkill: bodies.length > 0 ? bodies.join('\n\n') : undefined, planMissing: paths.filter((_, index) => read[index] === undefined) };
}

// sf serve's line on the planning method: the skill files missing; none when every file is there. No
// skill at all is a choice.
export function planWarning({ planSkill, planMissing = [] }: { planSkill: string | undefined; planMissing?: string[] }): string | undefined {
  const alone = planSkill === undefined ? 'the instructions are the Quick start alone' : 'the method is the other skills';
  return planMissing.length > 0 ? `warning: no planning skill at ${planMissing.join(', ')}; ${alone}` : undefined;
}

// The line in front of a prompt's <skill> blocks.
export const SKILL_BLOCKS_LINE = 'The skills below (<skill> blocks) are chosen for this work: follow each where it fits what you are asked to do here; where one and the rules above differ, the rules win.';

// The line after a prompt's method that names the skill files left out of it; none when none was.
export const omittedLines = (omitted: readonly string[]): string[] =>
  (omitted.length > 0 ? [`(Left out of the method, over ${MAX_SKILL_BLOCKS_BYTES / 1024} KiB or not text: ${omitted.join(', ')}.)`] : []);

// The <skill name="..."> blocks of a prompt: each of names' SKILL.md in folder (a snapshot), whole,
// in order, at most maxBytes in all; a skill that would pass the limit, or has no SKILL.md there, is
// left out and the later ones are still tried. included and omitted name them.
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

// What a record says of its session's <skill> blocks: the names sent and those left out; neither when
// there is no skill to send that way.
export interface SkillNames {
  skills?: string[];
  skills_omitted?: string[];
}

// The <skill> blocks of chosen (skillBlocks) in folder (a job's snapshot folder, or the installed skills'), and their names for a record.
export async function skillBlocksOf(folder: string, chosen: readonly string[]): Promise<{ text: string; names: SkillNames }> {
  const blocks = await skillBlocks(folder, chosen);
  return { text: blocks.text, names: chosen.length > 0 ? { skills: blocks.included, skills_omitted: blocks.omitted } : {} };
}
