// Reads skillOverrides in the coordinator checkout's .claude/settings.local.json.
// Claude Code's /skills menu writes this file. Unset or unrecognized values mean on.
import { constants } from 'node:fs';
import { type FileHandle, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { configDir, resolveWorkspace } from './registry.js';

export const OVERRIDES = ['on', 'off', 'name-only', 'user-invocable-only'] as const;
export type SkillOverride = (typeof OVERRIDES)[number];

export type CoordinatorColumn = { workspace: string; skills: Record<string, SkillOverride> } | { error: { code: string; message: string } };
// Absolute paths are for local CLI output only.
export type CoordinatorSkills = Extract<CoordinatorColumn, { error: unknown }> | (Exclude<CoordinatorColumn, { error: unknown }> & { checkout: string; settings: string });

export const COORDINATOR = 'coordinator';

// Drop the checkout and settings paths before sending the view to the dashboard.
export const coordinatorForClients = (view: CoordinatorSkills): CoordinatorColumn => ('error' in view ? view : { workspace: view.workspace, skills: view.skills });

const DEFAULT_WORKSPACE = 'software-factory';
const FOLDER = '.claude';
const FILE = 'settings.local.json';

export const coordinatorWorkspace = (env: NodeJS.ProcessEnv = process.env): string => env.SF_COORDINATOR_WORKSPACE || DEFAULT_WORKSPACE;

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

// Report filesystem error codes without including the host paths in their messages.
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

// Hide the settings excerpt Node quotes in its 'is not valid JSON' errors.
const parseError = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/, ".*" is not valid JSON$/s, ' (not valid JSON)');

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

async function openFolder(checkout: string, name: string): Promise<FileHandle | undefined> {
  const dir = join(checkout, FOLDER);
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (handle !== undefined && (await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined)) !== dir) {
    await handle.close();
    throw new FactoryError('coordinator_settings_unsafe', `${name} is not read: .claude is not the checkout's own.`);
  }
  return handle;
}

// Use O_NONBLOCK so opening a FIFO cannot wait for a writer.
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

function stateOf(overrides: Record<string, unknown> | undefined, skill: string): SkillOverride {
  const value = overrides !== undefined && Object.hasOwn(overrides, skill) ? overrides[skill] : undefined;
  return (OVERRIDES as readonly unknown[]).includes(value) ? value as SkillOverride : 'on';
}

// Use the checked .claude handle so a later swap of that path cannot redirect the read.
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

// Return settings and workspace refusals as error results so the skills view can still load.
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
