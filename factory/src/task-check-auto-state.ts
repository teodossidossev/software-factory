// The saved automatic Task checks of sf serve (src/task-check-auto.ts), so a restart loses neither a
// check scheduled because a Task file changed nor the attempt of one that a stop cut off:
// <state>/auto-checks/<workspace>/<ticket>.json, one record per ticket, each written whole
// (writeFileAtomic) over the one before. scheduled: a check of the Task text task_sha256 (taskSha256)
// is due at due_at; running: an attempt of that text started at due_at and has stored no verdict yet.
// interrupted: the attempts of that text a stop of the service cut off before this record. The
// writes and removals of a ticket's record run in the order they were asked for; each write takes a
// lease, and a step that names an older lease (its check was replaced) changes nothing. Once closed
// (sf serve stops), nothing more is written or removed. Nothing is read, written or removed through a
// link: the folder and each workspace folder in it must be real folders. Versions of the factory that
// do not know the folder ignore it.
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
// The attempts of one text a stop may cut off; at this count its check is left to the coordinator.
export const MAX_INTERRUPTIONS = 2;

const RECORD = z.strictObject({
  workspace: z.string().min(1),
  ticket: z.string().regex(TICKET_PATTERN),
  phase: z.enum(['scheduled', 'running']),
  task_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  due_at: z.iso.datetime(),
  interrupted: z.number().int().min(0).max(MAX_INTERRUPTIONS - 1),
});

export type AutoRecord = z.infer<typeof RECORD>;

export interface RecoverOptions {
  resolve: (name: string) => Promise<Workspace>;
  store: Pick<CheckStore, 'read'>;
  // Whether an automatic check of the ticket may start now: its workspace's automatic checks are on
  // and no job uses its Task file.
  allowed: (workspace: string, ticket: string) => Promise<boolean>;
  // The tickets of the run queue (none without one).
  queued: () => Promise<Array<{ workspace: string; ticket: string }>>;
  now: number;
}

// A saved check recover found: due at dueAt (ms), armed while its record is still lease's.
export interface Recovered {
  workspace: string;
  ticket: string;
  dueAt: number;
  lease: number;
}

// A ticket whose check is saved: the lease of its record, the Task text that record names (none
// before the first write settled), the attempts of it a stop cut off, and whether recover armed it
// (then only that text runs).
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
  // The tickets whose check is saved, by "<ws>/<ticket>".
  readonly #slots = new Map<string, Slot>();
  readonly #chains = new Map<string, Promise<unknown>>();
  // Until recover has run (from the start of sf serve on, before any request can come): the tickets a save
  // or a drop took meanwhile; recover leaves their records to them.
  #taken: Set<string> | undefined = new Set();
  #closed = false;
  // Every write and removal asked for so far, settled together (AutoChecks.idle, close).
  settled: Promise<void> = Promise.resolve();

  constructor(stateDir: string) {
    this.root = join(stateDir, AUTO_CHECKS_DIR);
  }

  path(workspace: string, ticket: string): string {
    return join(this.root, workspace, `${ticket}.json`);
  }

  // The lease of the ticket's saved check, undefined when it has none.
  lease(workspace: string, ticket: string): number | undefined {
    return this.#slots.get(`${workspace}/${ticket}`)?.lease;
  }

  // The Task text a recovered check of the ticket runs, or undefined for any other check.
  expected(workspace: string, ticket: string): string | undefined {
    const slot = this.#slots.get(`${workspace}/${ticket}`);
    return slot?.recovered === true ? slot.sha256 : undefined;
  }

  // Saves the ticket's check as scheduled, due at dueAt (ms), on the text read() gives once the
  // ticket's earlier steps are done, with the interrupted attempts counted for the same text: by the
  // ticket's check before it, or, for a ticket with none (recover has not reached it, or kept it), by
  // its saved record, a running one counting its attempt as interrupted. Settles true once written,
  // false when not (a warning in the service log; at MAX_INTERRUPTIONS the record goes and a log line
  // says the check runs in this service alone).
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

  // The ticket's saved check of the text sha256 starts at now (ms): its schedule gives way to the
  // record of its running attempt. Settles, once written, with the lease the end of the attempt names;
  // undefined when nothing is saved. When the write fails, the record is removed (a restart then runs
  // it no more); when that fails too and the record left names this text (a restart would run it again
  // without counting this attempt), the start is refused (auto_check_unsaved, logged).
  async started(workspace: string, ticket: string, sha256: string, now: number): Promise<number | undefined> {
    const key = `${workspace}/${ticket}`;
    const before = this.#slots.get(key);
    if (this.#closed || before === undefined) return undefined;
    const slot: Slot = { ...before, lease: ++this.#serial };
    this.#slots.set(key, slot);
    if (await this.#write(workspace, ticket, slot, async () => ({ workspace, ticket, phase: 'running', task_sha256: sha256, due_at: new Date(now).toISOString(), interrupted: sha256 === before.sha256 ? before.interrupted : 0 }))) {
      return slot.lease;
    }
    // A newer check of the ticket took it meanwhile: its own record stays.
    if (this.#closed || this.#slots.get(key) !== slot) return undefined;
    this.#slots.delete(key);
    if (!(await this.#remove(workspace, ticket)) && (await this.#saved(workspace, ticket))?.task_sha256 === sha256) {
      console.error(`warning: the automatic Task check of ${key} does not start: its saved record can be neither updated nor removed, and a restart would run the same text again.`);
      throw new FactoryError('auto_check_unsaved', `The automatic Task check of ${key} cannot be saved.`);
    }
    return undefined;
  }

  // Removes the ticket's record once its earlier steps are done; with lease, only while the record
  // is still that lease's. Without one until recover has run, also a record recover has not reached.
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

  // sf serve stops: nothing more is written or removed; settles once what was asked for is done.
  close(): Promise<void> {
    this.#closed = true;
    return this.settled;
  }

  // The saved checks to arm again at startup. A record is armed when its Task file is there with the
  // text it names, is no skeleton, needs a check, may be checked automatically now (allowed) and has
  // no check record of its current version (CheckStore.read by the check sha256, which folds its
  // images and builds_on chain in): a scheduled one due at its due_at or now, whichever is later; a
  // running one (an attempt a stop cut off) now, unless that made MAX_INTERRUPTIONS: then it is left
  // to the coordinator, with a line in the service log for a ticket outside the run queue (the
  // queue's pass asks for a queued one's check again). Every other record is removed; an unreadable
  // or invalid one with a line in the log, and so is every entry of the folder that is no workspace
  // folder (a link is never followed). A record whose Task cannot be looked at for another reason, or
  // in a folder that cannot be read or is a link, stays for the next start; one of a ticket a save or
  // a drop took since the service started is left to it.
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
          // A temp file of a write a stop cut off, or any other name, is no record.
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

  // The entries of a folder, links not followed; none when it is not there, is no real folder (a link)
  // or cannot be read (what, in the log line).
  async #entries(dir: string, what: string): Promise<Dirent[]> {
    try {
      if (!(await lstat(dir)).isDirectory()) throw new Error('it is no folder; a link is not followed');
      return (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (error) {
      if (!missing(error)) console.error(`warning: the ${what} of the saved automatic Task checks cannot be read; its checks are kept for the next start: ${errorText(error)}`);
      return [];
    }
  }

  // Whether the record's Task file is there with the text it names, is no skeleton, needs a check,
  // may be checked automatically now and has no check record of its current version; false for a
  // workspace or Task file gone.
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
    return (await options.store.read(record.workspace, record.ticket, await currentCheckSha256(workspace, record.ticket, task))) === undefined;
  }

  // Writes the record make() gives for slot, after the ticket's earlier steps; the slot learns the
  // text it names and its count. Settles true once written, false when not (a warning in the service
  // log). A text whose attempts a stop cut off MAX_INTERRUPTIONS times is not saved: its record goes.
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

  // Removes the ticket's record after its earlier steps. Settles true once it is gone (or was not
  // there), false when not (a warning in the service log).
  #remove(workspace: string, ticket: string): Promise<boolean> {
    const key = `${workspace}/${ticket}`;
    return this.#queue(key, () => this.#unlink(workspace, ticket)).then(() => true, (error: unknown) => {
      console.error(`warning: the saved automatic Task check of ${key} could not be removed: ${errorText(error)}`);
      return false;
    });
  }

  // A record file that is a link goes itself (rm never follows it), never what it points to.
  async #unlink(workspace: string, ticket: string): Promise<void> {
    if (await this.#folder(workspace, false)) await rm(this.path(workspace, ticket), { force: true });
  }

  // The ticket's saved record, read in a real folder from a regular file; undefined when there is none
  // or it is no valid one.
  async #saved(workspace: string, ticket: string): Promise<AutoRecord | undefined> {
    try {
      if (!(await this.#folder(workspace, false)) || !(await lstat(this.path(workspace, ticket))).isFile()) return undefined;
      const record = RECORD.parse(JSON.parse(await readFile(this.path(workspace, ticket), 'utf8')));
      return record.workspace === workspace && record.ticket === ticket ? record : undefined;
    } catch { // no usable record: nothing counted carries over, and recover logs and drops an invalid one
      return undefined;
    }
  }

  // Whether the records folder and its folder of workspace are there (made when missing with create),
  // each a real folder; one that is something else, a link included, is refused (thrown), so nothing
  // is read, written or removed through it.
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

  // Runs step after the ticket's earlier steps, whatever their outcome.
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
