// Auto-queue admission and <state>/queue-removed.json. Each removal records the Task text's
// SHA-256 so the removal blocks auto-queueing only for that version.
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { type Workspace, WORKSPACE_NAME_PATTERN } from './registry.js';
import { currentCheckSha256, taskSha256 } from './task-check.js';
import { type CheckGate, POLICY_INVALID } from './task-check-settings.js';
import { checkNeed, parseFrontMatter, readTask, TICKET_PATTERN, type TicketRef, taskSlice } from './task-file.js';

export const QUEUE_REMOVED_FILE = 'queue-removed.json';

const removedSchema = z.array(z.strictObject({ workspace: z.string().regex(WORKSPACE_NAME_PATTERN), ticket: z.string().regex(TICKET_PATTERN), sha256: z.string().regex(/^[0-9a-f]{64}$/) }));
export type QueueRemoval = z.infer<typeof removedSchema>[number];

export type ByItself = { queued: true; position: number } | { queued: false; reason: string };

export const sameTicket = (a: TicketRef, b: TicketRef): boolean => a.workspace === b.workspace && a.ticket === b.ticket;

// Only the factory writes this file. Unreadable or invalid contents count as empty and are logged.
// A missing file counts as empty without a warning.
export class RemovedStore {
  readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, QUEUE_REMOVED_FILE);
  }

  async read(): Promise<QueueRemoval[]> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`warning: ${QUEUE_REMOVED_FILE} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}); it counts as empty.`);
      }
      return [];
    }
    try {
      const parsed = removedSchema.safeParse(JSON.parse(text));
      if (parsed.success) {
        return parsed.data;
      }
    } catch { // Invalid JSON counts as an empty file and is logged below.
    }
    console.error(`warning: ${QUEUE_REMOVED_FILE} is invalid; it counts as empty.`);
    return [];
  }

  async #write(removed: QueueRemoval[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.path, Buffer.from(`${JSON.stringify(removed, null, 2)}\n`));
  }

  async record(ref: TicketRef, sha256: string): Promise<void> {
    const others = (await this.read()).filter((item) => !sameTicket(item, ref));
    await this.#write([...others, { workspace: ref.workspace, ticket: ref.ticket, sha256 }]);
  }

  // Clear a ticket's removals except the one matching kept. Return whether that removal exists.
  async forget(ref: TicketRef, kept?: string): Promise<boolean> {
    const removed = await this.read();
    const others = removed.filter((item) => !sameTicket(item, ref) || item.sha256 === kept);
    if (others.length !== removed.length) {
      await this.#write(others);
    }
    return kept !== undefined && others.some((item) => sameTicket(item, ref));
  }
}

// Insert after the last queued sibling with a lower slice number, even if siblings are out of
// order. The position is zero-based. Unreadable Tasks do not count as siblings.
export async function partIndex(entries: TicketRef[], workspace: Workspace, content: string): Promise<number> {
  const own = taskSlice(parseFrontMatter(content) ?? new Map());
  if (own.part_of === undefined || own.slice === undefined) {
    return entries.length;
  }
  let lastLower: number | undefined;
  let firstHigher: number | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.workspace !== workspace.name) {
      continue;
    }
    const other = await readTask(workspace, entry.ticket).then((text) => taskSlice(parseFrontMatter(text) ?? new Map()), () => undefined);
    if (other?.part_of !== own.part_of || other.slice === undefined) {
      continue;
    }
    if (other.slice.n < own.slice.n) {
      lastLower = index;
    } else if (other.slice.n > own.slice.n) {
      firstHigher ??= index;
    }
  }
  return lastLower !== undefined ? lastLower + 1 : (firstHigher ?? entries.length);
}

// admit throws FactoryError for a refusal. An absent gate reader defaults to on.
export interface ByItselfDeps {
  resolve: (name: string) => Promise<Workspace>;
  admit: (resolved: Workspace) => Promise<string>;
  removed: RemovedStore;
  gate?: ((workspace: string) => Promise<CheckGate>) | undefined;
}

// Hold the queue and ticket locks while checking the text and clearing stale removals.
// An omitted digest means no check was needed. Recheck that against the saved Task and policy.
export async function lookByItself(deps: ByItselfDeps, entries: TicketRef[], ref: TicketRef, checkSha256: string | undefined): Promise<{ index: number; textSha256: string } | { reason: string }> {
  let resolved: Workspace;
  let content: string;
  try {
    resolved = await deps.resolve(ref.workspace);
    if (resolved.autoQueue !== true) {
      return { reason: 'auto_queue_off' };
    }
    content = await deps.admit(resolved);
  } catch (error) {
    if (error instanceof FactoryError) {
      return { reason: error.code };
    }
    throw error;
  }
  const gate = deps.gate === undefined ? 'on' : (await deps.gate(ref.workspace)).kind;
  if (gate === 'invalid') {
    return { reason: POLICY_INVALID };
  }
  const changed = checkSha256 === undefined ? gate === 'on' && checkNeed(content, ref.workspace).needed : (await currentCheckSha256(resolved, ref.ticket, content)) !== checkSha256;
  if (changed) {
    return { reason: 'task_changed' };
  }
  const textSha256 = taskSha256(content);
  if (await deps.removed.forget(ref, textSha256)) {
    return { reason: 'removed_by_user' };
  }
  return { index: await partIndex(entries, resolved, content), textSha256 };
}
