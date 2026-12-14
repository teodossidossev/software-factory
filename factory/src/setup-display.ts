// The Setup's display reads (the board's lists, built on every state change and page connect):
// a cache of what a file's content gives, valid while the file's identity stays (also behind
// mergedOnTarget in src/digest-jobs.ts, for all its callers), and the lookup of the usable
// workspaces shared by the lists of one build. The Task file reads of the start, the scheduler's
// pass, the writes and the archive, and their workspace checks, do not go through either. Within one
// build of the lists (src/setup-reads.ts), the cache may take its text from the build's shared Task
// read (the Task file reader's folder and file rules), and the run queue view of the same build
// resolves its workspaces through the same lookup.
import { open, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import type { PlanningSourceState } from './planning-source.js';
import {
  autoLandEligible, type HandoffMode, loadRegistry, resolveWorkspace, type Workspace, workspaceApp, type WorkspaceColor, workspaceColor, workspaceDigest, type WorkspaceEntry,
} from './registry.js';
import type { NewTicketFields } from './setup-ticket-keys.js';
import { isDraft, MAX_TASK_BYTES, parseFrontMatter } from './task-file.js';
import type { PlanningSource } from './workflow-schema.js';

// A workspace's row of the Setup (the workspaces payload; re-exported by src/setup.ts).
export interface WorkspaceRow extends NewTicketFields {
  name: string;
  // The registered checkout, as registered (the page shows what the User typed).
  path: string;
  // The jobs of the workspace that are not pushed, aborted or failed.
  liveJobs: number;
  // Why the checkout cannot be used right now (missing, not a Git work tree), or null.
  problem: string | null;
  // The workspace's own hand-over setting, or null: SF_HANDOFF applies.
  handoff: HandoffMode | null;
  // The workspace's colour on the board: its configured color, else the hash of its name.
  color: WorkspaceColor;
  // The label its cards show instead of the name (workspaces.json label); absent when it has none.
  label?: string;
  // The morning digest: its app (its own, else its name), its own description or null, the
  // description derived from the repository (the edit form's placeholder) or null, and its switches.
  app: string;
  description: string | null;
  derived_description: string | null;
  digest: { track: boolean; my_work: boolean };
  // auto_land of workspaces.json, read at each call, as resolveWorkspace's autoLand; else absent.
  auto_land?: true;
  // The workspace may set auto_land (src/registry.ts autoLandEligible): its Edit offers "Land it
  // on its own"; else absent.
  auto_land_eligible?: true;
  // Its workflow's plan source, and why that workflow does not load (planner then) or null (src/planning-source.ts).
  planning_source: PlanningSource;
  planning_problem: string | null;
}

// A workspace's row of the Setup (the page shows the path as registered), with New ticket's fields.
export function rowOf(name: string, entry: WorkspaceEntry, liveJobs: number, problem: string | null, derived: string | null, source: PlanningSourceState, ticket: NewTicketFields): WorkspaceRow {
  const eligible = autoLandEligible(name, entry);
  return {
    name, path: entry.read_checkout, liveJobs, problem, handoff: entry.handoff ?? null, color: workspaceColor(name, entry.color),
    ...(entry.label !== undefined ? { label: entry.label } : {}), ...(entry.auto_land === true && eligible ? { auto_land: true as const } : {}),
    ...(eligible ? { auto_land_eligible: true as const } : {}),
    app: workspaceApp(name, entry), description: entry.description ?? null, derived_description: derived, digest: workspaceDigest(entry), ...source, ...ticket,
  };
}

// A file's identity: device, inode, size, modification and change time (nanoseconds). A write in
// place changes the times (and mostly the size); a replacement changes the inode.
const identityOf = (info: BigIntStats): string => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

// A read of a file's text made for the cache by someone else (a build's shared Task read,
// src/setup-reads.ts): the text and, when the file kept its identity during that read, its stats.
export type SharedRead = () => Promise<{ text: string; stats?: BigIntStats }>;

// What a file's content gives (parse), one entry per path, kept with the identity of the file
// read. Each get checks the path's identity first and reads the file again when it changed (by
// read when given, else itself). Only a read whose opened file kept its identity from before to
// after the read is kept, under that identity; a read that fails (the file is missing or cannot be
// read) throws as the read threw and drops the path's entry. reads: the contents parsed after a read, the cache's own or a shared one (tests).
export class FileCache<T> {
  reads = 0;
  readonly #parse: (text: string) => T;
  readonly #entries = new Map<string, { identity: string; value: T }>();

  constructor(parse: (text: string) => T) {
    this.#parse = parse;
  }

  async get(path: string, read?: SharedRead): Promise<T> {
    try {
      const entry = this.#entries.get(path);
      if (entry !== undefined && entry.identity === identityOf(await stat(path, { bigint: true }))) {
        return entry.value;
      }
      if (read !== undefined) {
        const { text, stats } = await read();
        this.reads += 1;
        const value = this.#parse(text);
        if (stats === undefined) {
          this.#entries.delete(path);
        } else {
          this.#entries.set(path, { identity: identityOf(stats), value });
        }
        return value;
      }
      const handle = await open(path, 'r');
      try {
        const before = identityOf(await handle.stat({ bigint: true }));
        const text = await handle.readFile('utf8');
        const after = identityOf(await handle.stat({ bigint: true }));
        this.reads += 1;
        const value = this.#parse(text);
        if (before === after) {
          this.#entries.set(path, { identity: before, value });
        } else {
          this.#entries.delete(path);
        }
        return value;
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.#entries.delete(path);
      throw error;
    }
  }
}

// What the lists show of a Task file: its decoded size in UTF-8 bytes (the lists' MAX_TASK_BYTES
// limit) and, within that limit, its front matter (undefined without one; never changed by a
// reader) and whether it carries the draft marker. Over the limit the text is not parsed at all:
// fields undefined, draft false; the ticket lists skip such a file, and archivedTickets reads an
// archived one itself for its title.
export interface TaskDisplay {
  fields: Map<string, string> | undefined;
  draft: boolean;
  bytes: number;
}

// What the lists show of a Task file's text: the size is checked before anything is parsed.
export function taskDisplay(text: string): TaskDisplay {
  const bytes = Buffer.byteLength(text);
  return bytes > MAX_TASK_BYTES ? { fields: undefined, draft: false, bytes } : { fields: parseFrontMatter(text), draft: isDraft(text), bytes };
}

// The workspaces resolved during one build of the lists: name -> resolveWorkspace's answer, its
// failure too, so each checkout is verified once per build. Made per build and dropped after it.
export type WorkspaceLookup = Map<string, Promise<Workspace>>;

// The workspace by resolveWorkspace, through the build's lookup when one is given.
function lookupWorkspace(name: string, configDir: string, lookup?: WorkspaceLookup): Promise<Workspace> {
  if (lookup === undefined) {
    return resolveWorkspace(name, configDir);
  }
  let found = lookup.get(name);
  if (found === undefined) {
    found = resolveWorkspace(name, configDir);
    // Awaited by every caller; kept so a failure is not reported as unhandled before the first one does.
    found.catch(() => undefined);
    lookup.set(name, found);
  }
  return found;
}

// The usable workspaces of the registry, sorted by name; one that cannot be resolved is skipped.
export async function usableWorkspaces(configDir: string, lookup?: WorkspaceLookup): Promise<Array<{ name: string; workspace: Workspace }>> {
  const { workspaces } = await loadRegistry(configDir);
  const usable = [];
  for (const name of Object.keys(workspaces).sort()) {
    try {
      usable.push({ name, workspace: await lookupWorkspace(name, configDir, lookup) });
    } catch { // an unusable workspace: skipped
    }
  }
  return usable;
}
