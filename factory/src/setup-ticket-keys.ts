// New ticket's keys (src/setup.ts and src/setup-ticket.ts use them): the key the form suggests for
// a workspace, and the occupancy check both Create paths run inside the Task write lock. A key is
// taken while any record of it survives: a Task file, active or archived (whatever kind of entry is
// at the exact path), or a job directory of the workspace, current or archived (its record's
// ticket; for a record that cannot be read, the directory's name without its archive suffix).
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FactoryError } from './errors.js';
import { type JobDir, type JobStore, TERMINAL_STATES } from './jobs.js';
import { type Workspace, type WorkspaceEntry, workspaceIssueImport } from './registry.js';
import { ARCHIVE_DIR, checkTaskFolders, TASK_DIR, TICKET_PATTERN } from './task-file.js';

// What New ticket needs of a workspace's row (src/setup.ts WorkspaceRow): whether Fill from Jira
// can read its issues (its issue_import is on, src/registry.ts workspaceIssueImport), the key it
// suggests (suggestedKey; null without one or when its checkout cannot be read) and its
// auto_planner (absent when off).
export interface NewTicketFields {
  jira_available: boolean;
  suggested_key: string | null;
  auto_planner?: true;
}

// A row's New ticket fields: checkout, the verified checkout (null when it is not usable: no
// suggestion); dirs, the workspace's job directories. A checkout whose Task folders cannot be read
// suggests nothing (logged).
export async function newTicketFields(entry: WorkspaceEntry, checkout: string | null, dirs: readonly JobDir[]): Promise<NewTicketFields> {
  const suggested = checkout === null ? null : await suggestedKey(checkout, dirs).catch((error: unknown) => (console.error(error), null));
  return { jira_available: workspaceIssueImport(entry) !== undefined, suggested_key: suggested, ...(entry.auto_planner === true ? { auto_planner: true as const } : {}) };
}

// Every job directory, current and archived, from one read (JobStore.listAll), by workspace.
export async function jobDirsByWorkspace(jobs: JobStore): Promise<Map<string, JobDir[]>> {
  const dirs = new Map<string, JobDir[]>();
  for (const dir of await jobs.listAll()) {
    dirs.set(dir.workspace, [...(dirs.get(dir.workspace) ?? []), dir]);
  }
  return dirs;
}

// The live jobs among a workspace's job directories: current ones not pushed, aborted or failed.
export const liveJobCount = (dirs: readonly JobDir[]): number => dirs.filter((dir) => !dir.archived && dir.job !== undefined && !TERMINAL_STATES.includes(dir.job.state)).length;

// The keys the suggestion counts: a prefix of capitals and digits, a dash and a number. A review
// job's key (MR-900-review-1) and an MR text's basename (ABC-900.mr) do not match.
const NUMBERED_KEY = /^([A-Z][A-Z0-9]*)-([0-9]+)$/;
// An archived job directory's suffix (src/jobs.ts ARCHIVED_NAME): .YYYYMMDDTHHMMSSZ.
const ARCHIVE_SUFFIX = /\.\d{8}T\d{6}Z$/;

// The ticket a job directory holds: its record's ticket, else its name without the archive suffix.
export const jobDirTicket = (dir: JobDir): string => dir.job?.ticket ?? dir.name.replace(ARCHIVE_SUFFIX, '');

// The Task basenames of one folder of the checkout: each *.md but an MR text (*.mr.md), without
// .md; none when the folder is missing. Any other failure is thrown as it is.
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

// The key New ticket suggests in a workspace: the Task files of its checkout (active and archived)
// and its job directories (dirs: the workspace's, current and archived), counted when they are a
// numbered key. One prefix among them suggests its highest number plus one (as many digits as that
// number had, at least), when that key is a valid ticket name; no numbered key, or two prefixes,
// suggest nothing (null). A Task folder that is not a plain directory is forbidden_path.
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

// Whether anything is at path (a link or a folder counts); a missing path is false, any other
// failure is thrown as it is.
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

// Create's occupancy check, run by the Task writer under the ticket's Task write lock (its
// refuseIf): the Task folders must be plain (forbidden_path), then the key is ticket_exists while
// its Task file or archived Task file is there, or a job directory of the workspace, current or
// archived, holds it.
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
