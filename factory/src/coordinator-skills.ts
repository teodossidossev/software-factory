// The coordinator's skills: the Claude Code session the user runs in the checkout of the workspace
// SF_COORDINATOR_WORKSPACE (software-factory by default). Its choice is Claude Code's own per-project
// switch, the skillOverrides key of <checkout>/.claude/settings.local.json ({ <skill>: "on" | "off" |
// "name-only" | "user-invocable-only" }; absent is on), which Claude Code's /skills menu writes. The
// factory only shows it: the file is read on every view, never stored and never written.
// The file is reached only through one handle on .claude, opened without following a link and
// checked to be the checkout's own .claude (Linux's /proc/self/fd/<fd>), so a .claude swapped for a link
// meanwhile cannot send the read anywhere else.
// Not read: a file that is not a JSON object or whose skillOverrides is not one, or that the system will
// not let it read (coordinator_settings_unreadable), and a .claude or settings file that is a symlink or
// not a folder / file, or a .claude that is not the checkout's (coordinator_settings_unsafe). Messages
// name the file relative to the checkout.
import { constants } from 'node:fs';
import { type FileHandle, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { configDir, resolveWorkspace } from './registry.js';

// A skill's override, as Claude Code writes it; "on" also stands for an absent one.
export const OVERRIDES = ['on', 'off', 'name-only', 'user-invocable-only'] as const;
export type SkillOverride = (typeof OVERRIDES)[number];

// The coordinator's column as the dashboard gets it: the workspace and each installed skill's
// state; or why there is none.
export type CoordinatorColumn = { workspace: string; skills: Record<string, SkillOverride> } | { error: { code: string; message: string } };
// The same with the checkout and its settings file (absolute paths, for the local CLI only).
export type CoordinatorSkills = Extract<CoordinatorColumn, { error: unknown }> | (Exclude<CoordinatorColumn, { error: unknown }> & { checkout: string; settings: string });

// The column's name in sf skills.
export const COORDINATOR = 'coordinator';

// The view without the absolute paths, for the dashboard: a checkout's path never reaches a client.
export const coordinatorForClients = (view: CoordinatorSkills): CoordinatorColumn => ('error' in view ? view : { workspace: view.workspace, skills: view.skills });

const DEFAULT_WORKSPACE = 'software-factory';
const FOLDER = '.claude';
const FILE = 'settings.local.json';

// The coordinator's workspace: SF_COORDINATOR_WORKSPACE, else software-factory.
export const coordinatorWorkspace = (env: NodeJS.ProcessEnv = process.env): string => env.SF_COORDINATOR_WORKSPACE || DEFAULT_WORKSPACE;

// The coordinator's checkout: workspace_not_found becomes no_coordinator_workspace; the
// registry's other refusals (workspace_invalid, registry_invalid) pass through.
async function coordinatorCheckout(env: NodeJS.ProcessEnv): Promise<{ workspace: string; checkout: string }> {
  const workspace = coordinatorWorkspace(env);
  try {
    return { workspace, checkout: (await resolveWorkspace(workspace, configDir(env))).readCheckout };
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'workspace_not_found') {
      throw new FactoryError('no_coordinator_workspace', `No coordinator workspace (SF_COORDINATOR_WORKSPACE): "${workspace.slice(0, 100)}" is not registered.`);
    }
    throw error;
  }
}

// A file system failure on the settings file as a refusal that names it (name: relative to the
// checkout) and the error's code, never its path: a link where none may be (ELOOP, as O_NOFOLLOW
// reports one) or a .claude that is not a folder (ENOTDIR) is unsafe, any other failure unreadable.
// Anything else is returned as it is.
function refusalOf(error: unknown, name: string): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (error instanceof FactoryError || typeof code !== 'string') {
    return error;
  }
  if (code === 'ELOOP' || code === 'ENOTDIR') {
    return new FactoryError('coordinator_settings_unsafe', `${name} is not read: ${code === 'ELOOP' ? 'a symlink is on its path' : '.claude is not a folder'} (${code}).`);
  }
  return new FactoryError('coordinator_settings_unreadable', `${name} could not be read (${code}).`);
}

// A JSON.parse message without the excerpt of the file Node quotes in some ("..." is not valid JSON).
const parseError = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/, ".*" is not valid JSON$/s, ' (not valid JSON)');

// Whether a parsed JSON value is an object (not null, not an array).
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// Opens <checkout>/.claude without following a link (missing: undefined), and refuses it unless its
// handle resolves to the checkout's own .claude.
async function openFolder(checkout: string, name: string): Promise<FileHandle | undefined> {
  const dir = join(checkout, FOLDER);
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (handle !== undefined && (await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined)) !== dir) {
    await handle.close();
    throw new FactoryError('coordinator_settings_unsafe', `${name} is not read: .claude is not the checkout's own.`);
  }
  return handle;
}

// The skillOverrides of the settings file in the open folder (its handle's path, which names the folder
// opened whatever is at <checkout>/.claude later); undefined when the file or the key is missing. The
// file is opened without following a link, and without waiting: a pipe's open would wait for a writer.
async function readOverrides(folder: string, name: string): Promise<Record<string, unknown> | undefined> {
  const handle = await open(join(folder, FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (handle === undefined) {
    return undefined;
  }
  let text: string;
  try {
    if (!(await handle.stat()).isFile()) {
      throw new FactoryError('coordinator_settings_unsafe', `${name} is not read: it is not a file.`);
    }
    text = await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
  const unreadable = (why: string): FactoryError => new FactoryError('coordinator_settings_unreadable', `${name} is not read: ${why}.`);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw unreadable(`it is not JSON (${parseError(error)})`);
  }
  if (!isObject(data)) {
    throw unreadable('it is not a JSON object');
  }
  const overrides = Object.hasOwn(data, 'skillOverrides') ? data.skillOverrides : undefined;
  if (overrides !== undefined && !isObject(overrides)) {
    throw unreadable('its skillOverrides is not an object');
  }
  return overrides;
}

// A skill's state in overrides: its value when it is one of OVERRIDES, else on.
function stateOf(overrides: Record<string, unknown> | undefined, skill: string): SkillOverride {
  const value = overrides !== undefined && Object.hasOwn(overrides, skill) ? overrides[skill] : undefined;
  return (OVERRIDES as readonly unknown[]).includes(value) ? value as SkillOverride : 'on';
}

// The skillOverrides of a checkout, its .claude open meanwhile and closed after; a file system failure on
// the way is a refusal (refusalOf).
async function overridesOf(checkout: string, name: string): Promise<Record<string, unknown> | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await openFolder(checkout, name);
    return handle === undefined ? undefined : await readOverrides(`/proc/self/fd/${handle.fd}`, name);
  } catch (error) {
    throw refusalOf(error, name);
  } finally {
    await handle?.close();
  }
}

// The column's view for the installed skills; a refusal is its error, never thrown.
export async function coordinatorSkills(installed: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<CoordinatorSkills> {
  try {
    const { workspace, checkout } = await coordinatorCheckout(env);
    const overrides = await overridesOf(checkout, `the ${workspace} checkout's ${FOLDER}/${FILE}`);
    return { workspace, checkout, settings: join(checkout, FOLDER, FILE), skills: Object.fromEntries(installed.map((skill) => [skill, stateOf(overrides, skill)])) };
  } catch (error) {
    if (error instanceof FactoryError) {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}
