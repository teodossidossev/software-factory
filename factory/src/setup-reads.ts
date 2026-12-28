// Share reads and their failures across one build of the dashboard lists.
// Each consumer applies its own filters and handles errors from the shared reads.
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job, JobStore } from './jobs.js';
import { loadRegistry, type Registry, type Workspace } from './registry.js';
import { type FileCache, type TaskDisplay, usableWorkspaces, type WorkspaceLookup } from './setup-display.js';
import { ARCHIVE_DIR, checkTaskFolders, MAX_TASK_BYTES, readTaskVersion, TASK_DIR, TICKET_PATTERN } from './task-file.js';

export class SetupReads {
  // Use the same lookup for the workspace list and individual resolutions.
  readonly lookup: WorkspaceLookup = new Map();
  readonly #values = new Map<string, Promise<unknown>>();

  value<T>(key: string, make: () => Promise<T>): Promise<T> {
    let found = this.#values.get(key) as Promise<T> | undefined;
    if (found === undefined) {
      found = make();
      // Keep the rejection available to consumers without an unhandled rejection.
      found.catch(() => undefined);
      this.#values.set(key, found);
    }
    return found;
  }

  jobs(store: Pick<JobStore, 'list'>): Promise<Job[]> {
    return this.value('jobs', () => store.list());
  }

  // Reuse a validated record from an existing jobs listing when possible.
  job(store: Pick<JobStore, 'read'>, workspace: string, ticket: string): Promise<Job | undefined> {
    return this.value(`job:${workspace}/${ticket}`, async () => {
      const listed = this.#values.get('jobs') as Promise<Job[]> | undefined;
      const found = (await listed?.catch(() => undefined))?.find((job) => job.workspace === workspace && job.ticket === ticket);
      return found ?? store.read(workspace, ticket);
    });
  }

  registry(configDir: string): Promise<Registry> {
    return this.value('registry', () => loadRegistry(configDir));
  }

  workspace(name: string, resolve: (name: string) => Promise<Workspace>): Promise<Workspace> {
    let found = this.lookup.get(name);
    if (found === undefined) {
      found = resolve(name);
      // Keep the rejection available to consumers without an unhandled rejection.
      found.catch(() => undefined);
      this.lookup.set(name, found);
    }
    return found;
  }

  // Share bytes between display and validation. Each applies its own checks.
  taskVersion(workspace: Workspace, ticket: string, archived: boolean): ReturnType<typeof readTaskVersion> {
    return this.value(`task:${workspace.workCheckout}:${ticket}:${archived}`, () => readTaskVersion(workspace, ticket, archived));
  }
}

// A display cache miss uses the build's shared Task read when one is available.
export function displayOf(display: FileCache<TaskDisplay>, workspace: Workspace, ticket: string, archived: boolean, reads?: SetupReads): Promise<TaskDisplay> {
  const path = join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : []), `${ticket}.md`);
  return display.get(path, reads === undefined ? undefined : async () => {
    const { bytes, stats } = await reads.taskVersion(workspace, ticket, archived);
    return { text: bytes.toString('utf8'), ...(stats === undefined ? {} : { stats }) };
  });
}

// Share iteration records and their failures. Bind other methods to the original store.
export function buildStore(store: JobStore, reads: SetupReads): JobStore {
  const once: Partial<JobStore> = {
    readMeta: (workspace, ticket, number) => reads.value(`meta:${workspace}/${ticket}/${number}`, () => store.readMeta(workspace, ticket, number)),
    readReview: (workspace, ticket, number) => reads.value(`review:${workspace}/${ticket}/${number}`, () => store.readReview(workspace, ticket, number)),
    readGate: (workspace, ticket, number) => reads.value(`gate:${workspace}/${ticket}/${number}`, () => store.readGate(workspace, ticket, number)),
  };
  return new Proxy(store, {
    get: (target, key) => {
      if (Object.hasOwn(once, key)) {
        return once[key as keyof typeof once];
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function shared<T>(reads: SetupReads | undefined, key: string, make: () => Promise<T>): Promise<T> {
  return reads === undefined ? make() : reads.value(key, make);
}

export function jobOf(jobs: Pick<JobStore, 'read'>, workspace: string, ticket: string, reads?: SetupReads): Promise<Job | undefined> {
  return reads === undefined ? jobs.read(workspace, ticket) : reads.job(jobs, workspace, ticket);
}

export interface TaskFileRow {
  name: string;
  workspace: Workspace;
  ticket: string;
  fields: Map<string, string>;
  draft: boolean;
  // As TaskDisplay has it.
  workflow?: string | null;
  job: Job | undefined;
  archived: boolean;
}

export function taskFolderFiles(workspace: Workspace, archived: boolean, reads?: SetupReads): Promise<string[]> {
  return shared(reads, `folder:${workspace.workCheckout}:${archived}`, async () => {
    await checkTaskFolders(workspace.workCheckout, archived);
    const entries: Dirent[] = await readdir(join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : [])), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  });
}

export function taskFileTicket(file: string): string | undefined {
  const ticket = /^(.+)\.md$/.exec(file)?.[1];
  return ticket === undefined || ticket.endsWith('.mr') || !TICKET_PATTERN.test(ticket) ? undefined : ticket;
}

// Ignore missing Task folders and paths that are links or nondirectories.
// Abort the active Task scan on a job read error. In the archive, show that Task without a job.
async function folderTaskFiles(jobs: Pick<JobStore, 'read'>, display: FileCache<TaskDisplay>, name: string, workspace: Workspace, archived: boolean, reads?: SetupReads): Promise<TaskFileRow[]> {
  let names: string[];
  try {
    names = await taskFolderFiles(workspace, archived, reads);
  } catch (error) {
    if (['ENOENT', 'forbidden_path'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return [];
    }
    throw error;
  }
  const rows: TaskFileRow[] = [];
  for (const file of names) {
    const ticket = taskFileTicket(file);
    if (ticket === undefined) {
      continue;
    }
    const { fields, bytes, ...shown } = await displayOf(display, workspace, ticket, archived, reads);
    if (bytes > MAX_TASK_BYTES || fields === undefined || fields.get('ticket') !== ticket || !fields.get('title') || !fields.get('base')) {
      continue;
    }
    const job = await jobOf(jobs, name, ticket, reads).catch((error: unknown) => (archived ? undefined : Promise.reject(error)));
    rows.push({ name, workspace, ticket, fields, ...shown, archived, job });
  }
  return rows;
}

export function usableOf(configDir: string, reads?: SetupReads): ReturnType<typeof usableWorkspaces> {
  return shared(reads, 'usable', () => usableWorkspaces(configDir, reads?.lookup));
}

export async function taskFiles(configDir: string, jobs: Pick<JobStore, 'read'>, display: FileCache<TaskDisplay>, withArchived: boolean, reads?: SetupReads): Promise<TaskFileRow[]> {
  const files: TaskFileRow[] = [];
  for (const { name, workspace } of await usableOf(configDir, reads)) {
    for (const archived of withArchived ? [false, true] : [false]) {
      files.push(...(await shared(reads, `files:${name}:${archived}`, () => folderTaskFiles(jobs, display, name, workspace, archived, reads))));
    }
  }
  return files;
}
