// The reads one build of the start screen's lists shares (Setup.tickets, archivedTickets,
// jobDependencies, chains, the dependency states and taskTitle): each keyed read is made once per
// build and every consumer awaits the same promise, a failure too, so lists built side by side (or
// at once) resolve a workspace, list a folder, read a Task file or a job record and work out a
// dependency state once. A build makes one
// SetupReads and drops it after; without one every read is made afresh by its caller. The run
// queue's view extends it (src/queue-reads.ts). The rules of each read stay the caller's: each
// consumer filters a shared listing and handles a shared failure by its own rules.
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job, JobStore } from './jobs.js';
import { loadRegistry, type Registry, type Workspace } from './registry.js';
import { type FileCache, type TaskDisplay, usableWorkspaces, type WorkspaceLookup } from './setup-display.js';
import { ARCHIVE_DIR, checkTaskFolders, MAX_TASK_BYTES, readTaskVersion, TASK_DIR, TICKET_PATTERN } from './task-file.js';

export class SetupReads {
  // The build's workspaces (src/setup-display.ts): each checkout verified once.
  readonly lookup: WorkspaceLookup = new Map();
  readonly #values = new Map<string, Promise<unknown>>();

  // The read under key, made by make the first time it is asked for in this build.
  value<T>(key: string, make: () => Promise<T>): Promise<T> {
    let found = this.#values.get(key) as Promise<T> | undefined;
    if (found === undefined) {
      found = make();
      // Awaited by every consumer; kept so a failure is not reported as unhandled before the first one does.
      found.catch(() => undefined);
      this.#values.set(key, found);
    }
    return found;
  }

  // Every current job (JobStore.list), listed once.
  jobs(store: Pick<JobStore, 'list'>): Promise<Job[]> {
    return this.value('jobs', () => store.list());
  }

  // The current job of a ticket (JobStore.read, with its refusals), once: taken from the build's list
  // when the list was asked for first and holds it (the same validated record), else read.
  job(store: Pick<JobStore, 'read'>, workspace: string, ticket: string): Promise<Job | undefined> {
    return this.value(`job:${workspace}/${ticket}`, async () => {
      const listed = this.#values.get('jobs') as Promise<Job[]> | undefined;
      const found = (await listed?.catch(() => undefined))?.find((job) => job.workspace === workspace && job.ticket === ticket);
      return found ?? store.read(workspace, ticket);
    });
  }

  // The registry, loaded once.
  registry(configDir: string): Promise<Registry> {
    return this.value('registry', () => loadRegistry(configDir));
  }

  // The workspace of a name, resolved once per build through lookup, the map the lists' usable
  // workspaces resolve through too (by resolve, the consumer's own resolver: every consumer of one
  // build resolves through the same registry), its failure kept as well.
  workspace(name: string, resolve: (name: string) => Promise<Workspace>): Promise<Workspace> {
    let found = this.lookup.get(name);
    if (found === undefined) {
      found = resolve(name);
      // Awaited by every caller; kept so a failure is not reported as unhandled before the first one does.
      found.catch(() => undefined);
      this.lookup.set(name, found);
    }
    return found;
  }

  // A Task file's bytes (readTaskVersion: its folder and file rules and refusals, and the stats of a
  // read the file held still for), read once per build: the lists' display reads (displayOf) and the
  // validated reads (src/queue-reads.ts task) of one file share it, each applying its own rules.
  taskVersion(workspace: Workspace, ticket: string, archived: boolean): ReturnType<typeof readTaskVersion> {
    return this.value(`task:${workspace.workCheckout}:${ticket}:${archived}`, () => readTaskVersion(workspace, ticket, archived));
  }
}

// What the lists show of a Task file (the display cache's entry, src/setup-display.ts): with the
// build's reads the cache's text comes from their shared Task read when the cache has to read the
// file, else the cache reads it itself.
export function displayOf(display: FileCache<TaskDisplay>, workspace: Workspace, ticket: string, archived: boolean, reads?: SetupReads): Promise<TaskDisplay> {
  const path = join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : []), `${ticket}.md`);
  return display.get(path, reads === undefined ? undefined : async () => {
    const { bytes, stats } = await reads.taskVersion(workspace, ticket, archived);
    return { text: bytes.toString('utf8'), ...(stats === undefined ? {} : { stats }) };
  });
}

// The job store as one build reads it (the jobs payload's rows and the duration history's first read,
// src/progress.ts): each iteration's meta.json, review.json and gate.json read once per build
// (readMeta, readReview, readGate, with their refusals; a failure too); every other member is the
// store's own, called on the store.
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

// The read through the build's reads under key, or made afresh without them.
export function shared<T>(reads: SetupReads | undefined, key: string, make: () => Promise<T>): Promise<T> {
  return reads === undefined ? make() : reads.value(key, make);
}

// A job record as the lists read it: through the build's reads, else JobStore.read.
export function jobOf(jobs: Pick<JobStore, 'read'>, workspace: string, ticket: string, reads?: SetupReads): Promise<Job | undefined> {
  return reads === undefined ? jobs.read(workspace, ticket) : reads.job(jobs, workspace, ticket);
}

// A Task file as the lists see it: its workspace (name and resolved), ticket, front matter, draft
// mark, current job and whether it is the archived copy.
export interface TaskFileRow {
  name: string;
  workspace: Workspace;
  ticket: string;
  fields: Map<string, string>;
  draft: boolean;
  job: Job | undefined;
  archived: boolean;
}

// The regular files of a workspace's Task folder (.software-factory, or with archived its
// archive/), sorted, after checkTaskFolders; rejects as the check or the listing rejects.
export function taskFolderFiles(workspace: Workspace, archived: boolean, reads?: SetupReads): Promise<string[]> {
  return shared(reads, `folder:${workspace.workCheckout}:${archived}`, async () => {
    await checkTaskFolders(workspace.workCheckout, archived);
    const entries: Dirent[] = await readdir(join(workspace.workCheckout, TASK_DIR, ...(archived ? [ARCHIVE_DIR] : [])), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  });
}

// The ticket a Task folder's file name names (<ticket>.md, not an MR text), or undefined.
export function taskFileTicket(file: string): string | undefined {
  const ticket = /^(.+)\.md$/.exec(file)?.[1];
  return ticket === undefined || ticket.endsWith('.mr') || !TICKET_PATTERN.test(ticket) ? undefined : ticket;
}

// The Task files of one folder of a workspace, in file order: a file that is not a Task file (no
// front matter, another ticket, no title or base, over MAX_TASK_BYTES) is skipped; a folder that is
// missing or not plain (forbidden_path) has none. Each with its current job: an active file's job
// record that cannot be read rejects, an archived one's counts as none.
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
    const { fields, draft, bytes } = await displayOf(display, workspace, ticket, archived, reads);
    if (bytes > MAX_TASK_BYTES || fields === undefined || fields.get('ticket') !== ticket || !fields.get('title') || !fields.get('base')) {
      continue;
    }
    const job = await jobOf(jobs, name, ticket, reads).catch((error: unknown) => (archived ? undefined : Promise.reject(error)));
    rows.push({ name, workspace, ticket, fields, draft, archived, job });
  }
  return rows;
}

// The usable workspaces of the registry, once per build.
export function usableOf(configDir: string, reads?: SetupReads): ReturnType<typeof usableWorkspaces> {
  return shared(reads, 'usable', () => usableWorkspaces(configDir, reads?.lookup));
}

// The Task files of every usable workspace, sorted by workspace, then by file; with withArchived the
// archived ones (archived: true) after the active ones of each workspace. Each folder is scanned once
// per build, for the active and the archived lists alike.
export async function taskFiles(configDir: string, jobs: Pick<JobStore, 'read'>, display: FileCache<TaskDisplay>, withArchived: boolean, reads?: SetupReads): Promise<TaskFileRow[]> {
  const files: TaskFileRow[] = [];
  for (const { name, workspace } of await usableOf(configDir, reads)) {
    for (const archived of withArchived ? [false, true] : [false]) {
      files.push(...(await shared(reads, `files:${name}:${archived}`, () => folderTaskFiles(jobs, display, name, workspace, archived, reads))));
    }
  }
  return files;
}
