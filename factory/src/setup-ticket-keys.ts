// Suggest New ticket keys and check whether they are taken.
// An active or archived Task entry or job directory keeps its key occupied.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { type JobDir, type JobStore, TERMINAL_STATES } from './jobs.js';
import { type Workspace, type WorkspaceEntry, workspaceIssueImport } from './registry.js';
import { ARCHIVE_DIR, checkTaskFolders, TASK_DIR, TICKET_PATTERN } from './task-file.js';

export interface NewTicketFields {
  jira_available: boolean;
  suggested_key: string | null;
  auto_planner?: true;
}

// Pass a verified checkout, or null when it is unusable.
export async function newTicketFields(entry: WorkspaceEntry, checkout: string | null, dirs: readonly JobDir[]): Promise<NewTicketFields> {
  const suggested = checkout === null ? null : await suggestedKey(checkout, dirs).catch((error: unknown) => (console.error(error), null));
  return { jira_available: workspaceIssueImport(entry) !== undefined, suggested_key: suggested, ...(entry.auto_planner === true ? { auto_planner: true as const } : {}) };
}

export async function jobDirsByWorkspace(jobs: JobStore): Promise<Map<string, JobDir[]>> {
  const dirs = new Map<string, JobDir[]>();
  for (const dir of await jobs.listAll()) {
    dirs.set(dir.workspace, [...(dirs.get(dir.workspace) ?? []), dir]);
  }
  return dirs;
}

export const liveJobCount = (dirs: readonly JobDir[]): number => dirs.filter((dir) => !dir.archived && dir.job !== undefined && !TERMINAL_STATES.includes(dir.job.state)).length;

const NUMBERED_KEY = /^([A-Z][A-Z0-9]*)-([0-9]+)$/;
// Keep in sync with JobStore's archive suffix.
const ARCHIVE_SUFFIX = /\.\d{8}T\d{6}Z$/;

export const jobDirTicket = (dir: JobDir): string => dir.job?.ticket ?? dir.name.replace(ARCHIVE_SUFFIX, '');

async function taskNames(checkout: string, folder: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(checkout, folder));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  return names.filter((name) => name.endsWith('.md') && !name.endsWith('.mr.md')).map((name) => name.slice(0, -'.md'.length));
}

// Pass only this workspace's job directories. Suggest a key only if all numbered keys
// share one prefix, such as ABC in ABC-004. Keep the highest number's zero padding.
export async function suggestedKey(checkout: string, dirs: readonly JobDir[]): Promise<string | null> {
  await checkTaskFolders(checkout, true);
  const names = [...await taskNames(checkout, TASK_DIR), ...await taskNames(checkout, `${TASK_DIR}/${ARCHIVE_DIR}`), ...dirs.map(jobDirTicket)];
  let prefix: string | undefined;
  let highest = -1n;
  let width = 0;
  for (const name of names) {
    const match = NUMBERED_KEY.exec(name);
    if (match === null) {
      continue;
    }
    if (prefix !== undefined && match[1] !== prefix) {
      return null;
    }
    prefix = match[1]!;
    const number = BigInt(match[2]!);
    if (number > highest) {
      highest = number;
      width = match[2]!.length;
    }
  }
  if (prefix === undefined) {
    return null;
  }
  const next = `${prefix}-${String(highest + 1n).padStart(width, '0')}`;
  return TICKET_PATTERN.test(next) ? next : null;
}

// A dangling link also occupies the path.
async function present(path: string): Promise<boolean> {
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

// Call under the Task write lock so a concurrent Create cannot claim the same key.
export async function refuseTakenKey(workspace: Workspace, ticket: string, jobs: JobStore): Promise<void> {
  await checkTaskFolders(workspace.workCheckout, true);
  const taken = (): FactoryError => new FactoryError('ticket_exists', `${ticket} exists: choose another key.`);
  for (const path of [`${TASK_DIR}/${ticket}.md`, `${TASK_DIR}/${ARCHIVE_DIR}/${ticket}.md`]) {
    if (await present(join(workspace.workCheckout, path))) {
      throw taken();
    }
  }
  if ((await jobs.listAll()).some((dir) => dir.workspace === workspace.name && jobDirTicket(dir) === ticket)) {
    throw taken();
  }
}
