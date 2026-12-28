// Cache parsed files across display builds. The queue can share raw reads within a build
// and validates those bytes independently of the display cache.
import { open, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import type { PlanningSourceState } from './planning-source.js';
import {
  autoLandEligible, type HandoffMode, loadRegistry, resolveWorkspace, type Workspace, workspaceApp, type WorkspaceColor, workspaceColor, workspaceDigest, type WorkspaceEntry,
} from './registry.js';
import type { NewTicketFields } from './setup-ticket-keys.js';
import { isDraft, MAX_TASK_BYTES, parseFrontMatter } from './task-file.js';
import { taskWorkflow } from './task-workflow.js';
import type { PlanningSource } from './workflow-schema.js';
import { WorkflowError } from './workflow-source.js';

export interface WorkspaceRow extends NewTicketFields {
  name: string;
  // Checkout path as stored in the registry.
  path: string;
  // Current jobs with readable records in nonterminal states.
  liveJobs: number;
  // Null means the checkout is usable.
  problem: string | null;
  // Null uses SF_HANDOFF.
  handoff: HandoffMode | null;
  // Defaults to a hash of the workspace name.
  color: WorkspaceColor;
  label?: string;
  app: string;
  description: string | null;
  // Repository description used as a placeholder when editing the workspace.
  derived_description: string | null;
  digest: { track: boolean; my_work: boolean };
  // Present only when enabled and eligible.
  auto_land?: true;
  // Controls whether the edit form offers automatic landing.
  auto_land_eligible?: true;
  // An invalid workflow falls back to planner.
  planning_source: PlanningSource;
  planning_problem: string | null;
}

export function rowOf(name: string, entry: WorkspaceEntry, liveJobs: number, problem: string | null, derived: string | null, source: PlanningSourceState, ticket: NewTicketFields): WorkspaceRow {
  const eligible = autoLandEligible(name, entry);
  return {
    name, path: entry.read_checkout, liveJobs, problem, handoff: entry.handoff ?? null, color: workspaceColor(name, entry.color),
    ...(entry.label !== undefined ? { label: entry.label } : {}), ...(entry.auto_land === true && eligible ? { auto_land: true as const } : {}),
    ...(eligible ? { auto_land_eligible: true as const } : {}),
    app: workspaceApp(name, entry), description: entry.description ?? null, derived_description: derived, digest: workspaceDigest(entry), ...source, ...ticket,
  };
}

// In-place writes change the timestamps. Replacements change the inode.
const identityOf = (info: BigIntStats): string => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

// Provide stats only if the file kept its identity throughout the read.
export type SharedRead = () => Promise<{ text: string; stats?: BigIntStats }>;

// Cache only a stable read under the opened file's identity. A path stat alone could
// describe a replacement. A failed read or parse evicts the entry and propagates.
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

// bytes is the UTF-8 size of the decoded text. Oversize entries have no parsed fields
// or draft marker, and the archive list reads their titles separately.
export interface TaskDisplay {
  // Treat the cached front matter as read-only. Other display reads share this map.
  fields: Map<string, string> | undefined;
  draft: boolean;
  bytes: number;
  // The workflow that the header names, null when it names none. Absent for an oversize entry and for
  // a header that no job can start from.
  workflow?: string | null;
}

export function taskDisplay(text: string): TaskDisplay {
  const bytes = Buffer.byteLength(text);
  return bytes > MAX_TASK_BYTES ? { fields: undefined, draft: false, bytes } : { fields: parseFrontMatter(text), draft: isDraft(text), bytes, ...namedWorkflow(text) };
}

function namedWorkflow(text: string): Pick<TaskDisplay, 'workflow'> {
  try {
    return { workflow: taskWorkflow(text).workflow ?? null };
  } catch (error) {
    if (error instanceof WorkflowError) {
      return {};
    }
    throw error;
  }
}

// Each build retains workspace resolutions, including failures.
export type WorkspaceLookup = Map<string, Promise<Workspace>>;

function lookupWorkspace(name: string, configDir: string, lookup?: WorkspaceLookup): Promise<Workspace> {
  if (lookup === undefined) {
    return resolveWorkspace(name, configDir);
  }
  let found = lookup.get(name);
  if (found === undefined) {
    found = resolveWorkspace(name, configDir);
    // Keep the rejection available to callers without an unhandled rejection.
    found.catch(() => undefined);
    lookup.set(name, found);
  }
  return found;
}

export async function usableWorkspaces(configDir: string, lookup?: WorkspaceLookup): Promise<Array<{ name: string; workspace: Workspace }>> {
  const { workspaces } = await loadRegistry(configDir);
  const usable = [];
  for (const name of Object.keys(workspaces).sort()) {
    try {
      usable.push({ name, workspace: await lookupWorkspace(name, configDir, lookup) });
    } catch { // Skip workspaces whose resolution failed.
    }
  }
  return usable;
}
