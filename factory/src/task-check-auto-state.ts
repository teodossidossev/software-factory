// Persist one automatic check per ticket in <state>/auto-checks/<workspace>/<ticket>.json.
// Serialize writes per ticket. Leases keep a finishing attempt from deleting its replacement.
// Reject symlinks for the records folder and for each workspace subfolder.
import type { Dirent } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { Workspace } from './registry.js';
import { type CheckStore, currentCheckSha256, taskSha256 } from './task-check.js';
import { checkNeed, isDraft, readTask, TICKET_PATTERN } from './task-file.js';

export const AUTO_CHECKS_DIR = 'auto-checks';
export const MAX_INTERRUPTIONS = 2;

const RECORD = z.strictObject({
  workspace: z.string().min(1),
  ticket: z.string().regex(TICKET_PATTERN),
  phase: z.enum(['scheduled', 'running']),
  task_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  due_at: z.iso.datetime(), // The due time or the running attempt's start.
  interrupted: z.number().int().min(0).max(MAX_INTERRUPTIONS - 1), // Earlier attempts cut short.
});

export type AutoRecord = z.infer<typeof RECORD>;

export interface RecoverOptions {
  resolve: (name: string) => Promise<Workspace>;
  store: Pick<CheckStore, 'read'>;
  allowed: (workspace: string, ticket: string) => Promise<boolean>;
  queued: () => Promise<Array<{ workspace: string; ticket: string }>>;
  now: number;
}

export interface Recovered {
  workspace: string;
  ticket: string;
  dueAt: number; // Epoch milliseconds.
  lease: number;
}

interface Slot {
  lease: number;
  sha256: string | undefined;
  interrupted: number;
  recovered: boolean;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class AutoCheckState {
  readonly root: string;
  #serial = 0;
  readonly #slots = new Map<string, Slot>();
  readonly #chains = new Map<string, Promise<unknown>>();
  // Leave newer schedules and cancellations alone if they arrive before recovery finishes.
  #taken: Set<string> | undefined = new Set();
  #closed = false;
  // Settles when the writes and removals requested so far finish.
  settled: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.root = join(stateDir, AUTO_CHECKS_DIR);
  }

  path(workspace: string, ticket: string): string {
    return join(this.root, workspace, `${ticket}.json`);
  }

  lease(workspace: string, ticket: string): number | undefined {
    return this.#slots.get(`${workspace}/${ticket}`)?.lease;
  }

  // Only recovered checks are pinned to the saved Task hash.
  expected(workspace: string, ticket: string): string | undefined {
    const slot = this.#slots.get(`${workspace}/${ticket}`);
    return slot?.recovered === true ? slot.sha256 : undefined;
  }

  // Carry interruptions over only for the same Task text. Without a slot, read the
  // saved record and count a running attempt as interrupted.
  schedule(workspace: string, ticket: string, dueAt: number, read: () => Promise<string>): Promise<boolean> {
    const key = `${workspace}/${ticket}`;
    if (this.#closed) return Promise.resolve(false);
    this.#taken?.add(key);
    const before = this.#slots.get(key);
    const slot: Slot = { lease: ++this.#serial, sha256: before?.sha256, interrupted: before?.interrupted ?? 0, recovered: false };
    this.#slots.set(key, slot);
    return this.#write(workspace, ticket, slot, async () => {
      const sha256 = taskSha256(await read());
      const saved = before === undefined ? await this.#saved(workspace, ticket) : undefined;
      if (saved !== undefined) Object.assign(slot, { sha256: saved.task_sha256, interrupted: saved.interrupted + (saved.phase === 'running' ? 1 : 0) });
      const known = before ?? slot;
      return { workspace, ticket, phase: 'scheduled', task_sha256: sha256, due_at: new Date(dueAt).toISOString(), interrupted: sha256 === known.sha256 ? known.interrupted : 0 };
    });
  }

  // Return the lease for cleanup after the attempt. Refuse the start if saving and removing
  // fail and the saved record names this text. A restart could repeat the uncounted attempt.
  async started(workspace: string, ticket: string, sha256: string, now: number): Promise<number | undefined> {
    const key = `${workspace}/${ticket}`;
    const before = this.#slots.get(key);
    if (this.#closed || before === undefined) return undefined;
    const slot: Slot = { ...before, lease: ++this.#serial };
    this.#slots.set(key, slot);
    if (await this.#write(workspace, ticket, slot, async () => ({ workspace, ticket, phase: 'running', task_sha256: sha256, due_at: new Date(now).toISOString(), interrupted: sha256 === before.sha256 ? before.interrupted : 0 }))) {
      return slot.lease;
    }
    if (this.#closed || this.#slots.get(key) !== slot) return undefined;
    this.#slots.delete(key);
    if (!(await this.#remove(workspace, ticket)) && (await this.#saved(workspace, ticket))?.task_sha256 === sha256) {
      console.error(`warning: the automatic Task check of ${key} does not start: its saved record can be neither updated nor removed, and a restart would run the same text again.`);
      throw new FactoryError('auto_check_unsaved', `The automatic Task check of ${key} cannot be saved.`);
    }
    return undefined;
  }

  // Without a lease, this can remove a record that recovery has yet to reach.
  drop(workspace: string, ticket: string, lease?: number): void {
    const key = `${workspace}/${ticket}`;
    const slot = this.#slots.get(key);
    if (this.#closed || (lease !== undefined && slot?.lease !== lease)) return;
    if (lease === undefined) this.#taken?.add(key);
    if (slot !== undefined || (lease === undefined && this.#taken !== undefined)) {
      this.#slots.delete(key);
      void this.#remove(workspace, ticket);
    }
  }

  // Close waits for queued writes and removals.
  close(): Promise<void> {
    this.#closed = true;
    return this.settled;
  }

  // A saved running attempt counts as interrupted. Retry eligible attempts at once below the limit.
  // At the limit, drop the record. The queue can request a fresh check for queued tickets.
  // Leave records in unreadable folders and records whose eligibility check throws.
  async recover(options: RecoverOptions): Promise<Recovered[]> {
    const found: Recovered[] = [];
    this.#taken ??= new Set();
    try {
      let queued: Promise<Set<string>> | undefined;
      for (const folder of await this.#entries(this.root, 'folder')) {
        const workspace = folder.name;
        if (!folder.isDirectory()) {
          console.error(`warning: ${join(AUTO_CHECKS_DIR, workspace)} is no folder of saved automatic Task checks and is skipped.`);
          continue;
        }
        for (const file of await this.#entries(join(this.root, workspace), `folder of ${workspace}`)) {
          // Ignore temporary files left by interrupted atomic writes.
          const ticket = /^(.+)\.json$/.exec(file.name)?.[1];
          if (ticket === undefined || !TICKET_PATTERN.test(ticket)) continue;
          const key = `${workspace}/${ticket}`;
          if (this.#taken.has(key)) continue;
          let record: AutoRecord;
          try {
            if (!file.isFile()) throw new Error('it is no regular file');
            record = RECORD.parse(JSON.parse(await readFile(this.path(workspace, ticket), 'utf8')));
            if (record.workspace !== workspace || record.ticket !== ticket) throw new Error(`it names ${record.workspace}/${record.ticket}`);
          } catch (error) {
            if (missing(error) || this.#taken.has(key)) continue;
            console.error(`warning: the saved automatic Task check of ${key} is unreadable or invalid and is dropped: ${error instanceof z.ZodError ? z.prettifyError(error) : errorText(error)}`);
            void this.#remove(workspace, ticket);
            continue;
          }
          let eligible: boolean;
          try {
            eligible = await this.#eligible(record, options);
          } catch (error) {
            console.error(`warning: the saved automatic Task check of ${key} is kept for the next start: its Task cannot be looked at: ${errorText(error)}`);
            continue;
          }
          const interrupted = record.interrupted + (record.phase === 'running' ? 1 : 0);
          if (eligible && interrupted >= MAX_INTERRUPTIONS) {
            queued ??= options.queued().then((entries) => new Set(entries.map((entry) => `${entry.workspace}/${entry.ticket}`)), (error: unknown) => {
              console.error(`warning: the run queue cannot be read: ${errorText(error)}`);
              return new Set<string>();
            });
            if (!(await queued).has(key) && !this.#taken.has(key)) console.error(`${key}: its automatic Task check was interrupted twice and is left to a manual Check.`);
          }
          if (this.#taken.has(key)) continue;
          if (!eligible || interrupted >= MAX_INTERRUPTIONS) {
            void this.#remove(workspace, ticket);
          } else {
            const slot: Slot = { lease: ++this.#serial, sha256: record.task_sha256, interrupted, recovered: true };
            this.#slots.set(key, slot);
            found.push({ workspace, ticket, dueAt: record.phase === 'running' ? options.now : Math.max(Date.parse(record.due_at), options.now), lease: slot.lease });
          }
        }
      }
    } finally {
      this.#taken = undefined;
    }
    await this.settled;
    return found;
  }

  async #entries(dir: string, what: string): Promise<Dirent[]> {
    try {
      if (!(await lstat(dir)).isDirectory()) throw new Error('it is no folder; a link is not followed');
      return (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (error) {
      if (!missing(error)) console.error(`warning: the ${what} of the saved automatic Task checks cannot be read; its checks are kept for the next start: ${errorText(error)}`);
      return [];
    }
  }

  async #eligible(record: AutoRecord, options: RecoverOptions): Promise<boolean> {
    let workspace: Workspace;
    let task: string;
    try {
      workspace = await options.resolve(record.workspace);
      task = await readTask(workspace, record.ticket);
    } catch (error) {
      if (error instanceof FactoryError) return false;
      throw error;
    }
    if (taskSha256(task) !== record.task_sha256 || isDraft(task) || !checkNeed(task, record.workspace).needed) return false;
    if (!(await options.allowed(record.workspace, record.ticket))) return false;
    // An existing verdict must also match the referenced images and builds_on chain.
    return (await options.store.read(record.workspace, record.ticket, await currentCheckSha256(workspace, record.ticket, task))) === undefined;
  }

  // At the interruption limit, remove the record so the check can run only in this service.
  #write(workspace: string, ticket: string, slot: Slot, make: () => Promise<AutoRecord>): Promise<boolean> {
    const key = `${workspace}/${ticket}`;
    return this.#queue(key, async () => {
      const made = await make();
      if (made.interrupted >= MAX_INTERRUPTIONS) {
        await this.#unlink(workspace, ticket);
        Object.assign(slot, { sha256: made.task_sha256, interrupted: made.interrupted });
        console.error(`${key}: its automatic Task check was interrupted twice; this check of the same text runs in this service alone and is not saved.`);
        return false;
      }
      const record = RECORD.parse(made);
      await this.#folder(workspace, true);
      await writeFileAtomic(this.path(workspace, ticket), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
      Object.assign(slot, { sha256: record.task_sha256, interrupted: record.interrupted });
      return true;
    }).catch((error: unknown) => {
      console.error(`warning: the automatic Task check of ${key} could not be saved; a restart of the service loses it: ${errorText(error)}`);
      return false;
    });
  }

  #remove(workspace: string, ticket: string): Promise<boolean> {
    const key = `${workspace}/${ticket}`;
    return this.#queue(key, () => this.#unlink(workspace, ticket)).then(() => true, (error: unknown) => {
      console.error(`warning: the saved automatic Task check of ${key} could not be removed: ${errorText(error)}`);
      return false;
    });
  }

  // rm unlinks a record symlink itself.
  async #unlink(workspace: string, ticket: string): Promise<void> {
    if (await this.#folder(workspace, false)) await rm(this.path(workspace, ticket), { force: true });
  }

  async #saved(workspace: string, ticket: string): Promise<AutoRecord | undefined> {
    try {
      if (!(await this.#folder(workspace, false)) || !(await lstat(this.path(workspace, ticket))).isFile()) return undefined;
      const record = RECORD.parse(JSON.parse(await readFile(this.path(workspace, ticket), 'utf8')));
      return record.workspace === workspace && record.ticket === ticket ? record : undefined;
    } catch { // Read or validation failed. Carry over no interruptions from disk.
      return undefined;
    }
  }

  async #folder(workspace: string, create: boolean): Promise<boolean> {
    for (const [dir, name] of [[this.root, AUTO_CHECKS_DIR], [join(this.root, workspace), join(AUTO_CHECKS_DIR, workspace)]] as const) {
      let stats = await lstat(dir).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (stats === undefined && create) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        stats = await lstat(dir);
      }
      if (stats === undefined) return false;
      if (!stats.isDirectory()) throw new Error(`${name} is no folder; a link is not followed`);
    }
    return true;
  }

  // A failed step must not block later writes or removals.
  #queue<T>(key: string, step: () => Promise<T>): Promise<T> {
    const run = (this.#chains.get(key) ?? Promise.resolve()).then(step);
    const tail = run.then(() => undefined, () => undefined);
    this.#chains.set(key, tail);
    void tail.then(() => {
      if (this.#chains.get(key) === tail) this.#chains.delete(key);
    });
    this.settled = Promise.all([this.settled, tail]).then(() => undefined);
    return run;
  }
}
