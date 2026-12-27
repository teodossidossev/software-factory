// Records job state changes in decisions.jsonl.
// Decision rows are an audit trail and never drive job execution.
// Save the row in decision-pending/ before writing job.json so a crash can leave enough evidence
// to recover the row. Failures are logged without changing the state write's outcome.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, open, readdir, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { type Observed, ownDir, readOwnBytes, readOwnFile, settingsId, type TicketPart } from './decision-settings.js';
import type { Job, JobAction, JobState, JobStore } from './jobs.js';
import type { Workspace } from './registry.js';
import { type Owner, ownerAlive, startTime, tryLock } from './pid-lock.js';

export const DECISIONS_VERSION = 1;
export const DECISIONS_FILE = 'decisions.jsonl';
export const PENDING_DIR = 'decision-pending';
const PENDING_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
// On lock timeout, leave the row pending for the next append or startup recovery.
const LOCK_ATTEMPTS = 200;
const LOCK_POLL_MS = 25;

export type Decider = 'rule' | 'timer' | 'unknown' | { command: string; actor: 'user' | 'unknown' };

export interface DecisionNote {
  by?: Decider;
  // Paths relative to the job directory.
  results?: string[];
  // Paths relative to the row's iteration directory.
  iterationResults?: string[];
  ticket?: TicketPart;
  // Supply the workspace if the decision used different settings than the recorder observes.
  workspace?: Workspace;
  // Use fixed text. The note is written verbatim.
  note?: string;
}

export const iterationPath = (iteration: number, name: string): string => `iterations/${String(iteration).padStart(3, '0')}/${name}`;

export interface ResultRef { path: string; sha256: string }

export interface DecisionRow {
  v: typeof DECISIONS_VERSION;
  id: string;
  ts: string;
  iteration: number;
  from: JobState | null;
  to: JobState;
  action: JobAction;
  decided_by: 'rule' | 'command' | 'timer' | 'unknown';
  command?: string;
  actor?: 'user' | 'unknown';
  settings: string;
  results?: ResultRef[];
  note?: string;
}

// Capture the log size in bytes and the job.json inode before the write.
// An older event with the same timestamp and states cannot prove this write committed.
interface Before { events_bytes: number; job_ino: string | null }
interface Pending { v: typeof DECISIONS_VERSION; owner: Owner; before: Before; row: DecisionRow }

async function statOf(path: string): Promise<{ size: number; ino: string } | undefined> {
  try {
    const found = await lstat(path, { bigint: true });
    return { size: Number(found.size), ino: String(found.ino) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

const command = (name: string, actor: 'user' | 'unknown' = 'unknown'): Decider => ({ command: name, actor });

// Use unknown when the action alone cannot identify its decider.
export const ACTION_DECIDERS: Readonly<Record<JobAction, Decider>> = {
  create: 'unknown', launch: 'rule', recover: 'rule', repair_handover: 'rule', publish: 'rule', mr_turn_end: 'rule',
  review_retry: command('review'), go_on: command('settle', 'user'), verdict: 'rule', prepare_mr: 'unknown', tests: 'rule',
  mr_retry: command('retry'), ready: 'rule', move: 'unknown', hand_over: 'unknown', take_back: command('takeback'),
  push: 'unknown', pushed_by_user: 'unknown', marked_done: 'unknown', abort: command('abort'), pause: command('pause'),
  resume: 'unknown', park: 'rule', limit_reset: 'timer', fix: 'unknown', say: command('say', 'user'),
  ask_for_changes: 'unknown', quick_fix: command('quickfix', 'user'), recover_landing: 'rule',
  stop_step: 'rule', retry_step: command('retry'), answer_step: command('answer', 'user'), complete: 'rule',
};

// Log fixed diagnostics so a failed read cannot leak file content or paths.
export const GAPS = {
  prepare: 'the decision could not be prepared; the state change has no decision row',
  append: 'the decision row could not be appended yet; its pending record stays',
  ambiguous: 'an interrupted state change could not be matched; its decision row is missing',
  invalid: 'an unreadable pending decision record was dropped',
  rows: 'decisions.jsonl holds an unreadable row',
  result: 'a result file could not be referenced',
} as const;
export type Gap = keyof typeof GAPS;

export const gapLine = (workspace: string, ticket: string, gap: Gap): string => `decision records: ${workspace}/${ticket}: coverage gap: ${GAPS[gap]}`;

// Share this set across recorders so they leave one another's active writes alone.
// If this process owns a pending row outside the set, its write has ended.
const inFlight = new Set<string>();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isRow(value: unknown): value is DecisionRow {
  const row = value as Partial<DecisionRow> | null;
  return row !== null && typeof row === 'object' && row.v === DECISIONS_VERSION && typeof row.id === 'string' && typeof row.ts === 'string'
    && typeof row.iteration === 'number' && (row.from === null || typeof row.from === 'string') && typeof row.to === 'string'
    && typeof row.action === 'string' && typeof row.decided_by === 'string' && typeof row.settings === 'string';
}

function parsed(line: string | Buffer): unknown {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch { // Return undefined for malformed JSON.
    return undefined;
  }
}

function deciderFields(by: Decider): Pick<DecisionRow, 'decided_by' | 'command' | 'actor'> {
  return typeof by === 'string' ? { decided_by: by } : { decided_by: 'command', command: by.command, actor: by.actor };
}

// Keep result paths inside the job directory and reject symlinks along the path.
async function resultRef(dir: string, path: string): Promise<ResultRef> {
  const parts = path.split('/');
  if (isAbsolute(path) || parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('not a path inside the job directory');
  }
  let at = dir;
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    const found = await lstat(at);
    if (found.isSymbolicLink() || !found.isDirectory()) {
      throw new Error('not a directory of its own');
    }
  }
  const bytes = await readOwnBytes(join(dir, path));
  if (bytes === undefined) {
    throw new Error('no such result file');
  }
  return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export interface RecorderOptions {
  jobs: JobStore;
  lockDir: string;
  // Use the supplied workspace when the caller provides it.
  observe: (job: Job, ticket: TicketPart | undefined, workspace: Workspace | undefined) => Promise<Observed>;
  log?: (line: string) => void;
  alive?: (owner: Owner) => boolean;
}

interface Begun { workspace: string; ticket: string; dir: string; row: DecisionRow }

export class DecisionRecorder {
  readonly #jobs: JobStore;
  readonly #lockDir: string;
  readonly #observe: RecorderOptions['observe'];
  readonly #log: (line: string) => void;
  readonly #alive: (owner: Owner) => boolean;

  constructor(options: RecorderOptions) {
    this.#jobs = options.jobs;
    this.#lockDir = options.lockDir;
    this.#observe = options.observe;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#alive = options.alive ?? ownerAlive;
  }

  // Write job.json before appending any state event because recovery trusts the event as proof.
  // Recording failures never change the callback's outcome.
  async record(job: Job, from: JobState | null, iteration: number, action: JobAction, note: DecisionNote | undefined, write: () => Promise<void>): Promise<void> {
    let begun: Begun | undefined;
    try {
      begun = await this.#begin(job, from, iteration, action, note ?? {});
    } catch { // If preparation fails, log the gap and proceed with the state write.
      this.#gap(job.workspace, job.ticket, 'prepare');
    }
    let written = false;
    try {
      await write();
      written = true;
    } finally {
      if (begun !== undefined) {
        await this.#end(begun, written);
      }
    }
  }

  // Never throws.
  async reconcile(workspace: string, ticket: string): Promise<void> {
    try {
      await this.#locked(workspace, ticket, () => this.#settle(workspace, ticket, undefined));
    } catch { // Log recovery failures and retry retained records on the next append.
      this.#gap(workspace, ticket, 'append');
    }
  }

  #gap(workspace: string, ticket: string, gap: Gap): void {
    try {
      this.#log(gapLine(workspace, ticket, gap));
    } catch { // A failed logger must not interrupt the state write.
    }
  }

  async #begin(job: Job, from: JobState | null, iteration: number, action: JobAction, note: DecisionNote): Promise<Begun> {
    const { workspace, ticket } = job;
    const dir = this.#jobs.dir(workspace, ticket);
    // Settle earlier rows before replacing job.json. It may be the only proof
    // that an interrupted write committed.
    if ((await this.#pendingNames(dir)).length > 0) {
      await this.#locked(workspace, ticket, () => this.#settle(workspace, ticket, undefined)).catch(() => undefined); // left for the next append
    }
    const settings = await settingsId(dir, await this.#observe(job, note.ticket, note.workspace), job.updated_at);
    const results: ResultRef[] = [];
    // A note read from a saved Fix can contain values other than file names.
    const named = (note.iterationResults ?? []).filter((name) => typeof name === 'string').map((name) => iterationPath(iteration, name));
    for (const path of [...(note.results ?? []), ...named]) {
      try {
        results.push(await resultRef(dir, path));
      } catch { // Omit rejected references and log a fixed coverage gap without the path.
        this.#gap(workspace, ticket, 'result');
      }
    }
    const row: DecisionRow = {
      v: DECISIONS_VERSION, id: randomUUID(), ts: job.updated_at, iteration, from, to: job.state, action,
      ...deciderFields(note.by ?? ACTION_DECIDERS[action]), settings, ...(results.length > 0 ? { results } : {}),
      ...(note.note !== undefined ? { note: note.note } : {}),
    };
    const start = startTime(process.pid);
    const before: Before = { events_bytes: (await statOf(join(dir, 'events.jsonl')))?.size ?? 0, job_ino: (await statOf(join(dir, 'job.json')))?.ino ?? null };
    const pending: Pending = { v: DECISIONS_VERSION, owner: { pid: process.pid, start }, before, row };
    inFlight.add(row.id);
    try {
      const pendingDir = await ownDir(join(dir, PENDING_DIR));
      await writeFileAtomic(join(pendingDir, `${row.id}.json`), Buffer.from(`${JSON.stringify(pending)}\n`));
    } catch (error) {
      inFlight.delete(row.id);
      throw error;
    }
    return { workspace, ticket, dir, row };
  }

  async #end(begun: Begun, written: boolean): Promise<void> {
    inFlight.delete(begun.row.id);
    try {
      await this.#locked(begun.workspace, begun.ticket, () => this.#settle(begun.workspace, begun.ticket, written ? begun.row : undefined));
    } catch { // Log append failures and leave pending rows for recovery.
      this.#gap(begun.workspace, begun.ticket, 'append');
    }
  }

  async #locked(workspace: string, ticket: string, work: () => Promise<void>): Promise<void> {
    const path = join(this.#lockDir, workspace, `${ticket}.lock`);
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      const taken = await tryLock(path);
      if ('held' in taken) {
        try {
          return await work();
        } finally {
          await taken.held.release();
        }
      }
      await sleep(LOCK_POLL_MS);
    }
    throw new Error('the decision records of the job are locked');
  }

  // Hold the job's decision lock. Trust the caller's completed write even if its event is missing.
  // Append recovered rows in event order, with writes proved by job.json after the events.
  // When rows claim the same change, only the caller's completed write can prove its row.
  async #settle(workspace: string, ticket: string, own: DecisionRow | undefined): Promise<void> {
    const dir = this.#jobs.dir(workspace, ticket);
    const pendings = await this.#pendings(workspace, ticket, dir);
    if (own !== undefined && !pendings.some((pending) => pending.row.id === own.id)) {
      pendings.push({ v: DECISIONS_VERSION, owner: { pid: process.pid, start: undefined }, before: { events_bytes: 0, job_ino: null }, row: own });
    }
    if (pendings.length === 0) {
      return;
    }
    const handle = await open(join(dir, DECISIONS_FILE), constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      if (!(await handle.stat()).isFile()) {
        throw new Error('decisions.jsonl is not a regular file');
      }
      const present = await this.#rows(workspace, ticket, handle);
      const claims = new Map<string, number>();
      for (const key of [...present.values(), ...pendings.filter((pending) => !present.has(pending.row.id)).map((pending) => keyOf(pending.row))]) {
        claims.set(key, (claims.get(key) ?? 0) + 1);
      }
      const evidence = pendings.some((pending) => pending.row.id !== own?.id) ? await this.#evidence(workspace, ticket, dir) : undefined;
      const committed: Array<{ row: DecisionRow; position: number }> = [];
      const done: string[] = [];
      for (const pending of pendings) {
        const { row } = pending;
        // A crash after appending the row can leave its pending file behind.
        if (present.has(row.id)) {
          done.push(row.id);
          continue;
        }
        const outcome = row.id === own?.id ? { status: 'committed' as const, position: position(evidence?.events.findLastIndex((event) => event.key === keyOf(row))) }
          : this.#status(pending, evidence!, (claims.get(keyOf(row)) ?? 0) > 1);
        if (outcome.status === 'committed') {
          committed.push({ row, position: outcome.position });
        } else if (outcome.status !== 'waiting') {
          if (outcome.status === 'ambiguous') {
            this.#gap(workspace, ticket, 'ambiguous');
          }
          done.push(row.id);
        }
      }
      committed.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
      for (const { row } of committed) {
        await handle.write(`${JSON.stringify(row)}\n`);
        await handle.sync();
        done.push(row.id);
      }
      for (const id of done) {
        await rm(join(dir, PENDING_DIR, `${id}.json`), { force: true });
      }
    } finally {
      await handle.close();
    }
  }

  async #pendingNames(dir: string): Promise<string[]> {
    return (await readdir(join(dir, PENDING_DIR)).catch(() => [])).filter((name) => PENDING_NAME.test(name));
  }

  async #pendings(workspace: string, ticket: string, dir: string): Promise<Pending[]> {
    let names: string[];
    try {
      const found = await lstat(join(dir, PENDING_DIR));
      if (found.isSymbolicLink() || !found.isDirectory()) {
        throw new Error('decision-pending is not a directory of its own');
      }
      names = await readdir(join(dir, PENDING_DIR));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const pendings: Pending[] = [];
    for (const name of names) {
      const id = PENDING_NAME.exec(name)?.[1];
      if (id === undefined) {
        continue;
      }
      let text: string | undefined;
      try {
        text = await readOwnFile(join(dir, PENDING_DIR, name));
      } catch { // Treat unreadable files and symlinks as invalid pending records.
        text = '';
      }
      if (text === undefined) {
        continue; // The file disappeared after listing.
      }
      const pending = parsed(text) as Partial<Pending> | undefined;
      const before = pending?.before;
      const knownBefore = typeof before?.events_bytes === 'number' && (before.job_ino === null || typeof before.job_ino === 'string');
      if (pending?.v === DECISIONS_VERSION && typeof pending.owner?.pid === 'number' && knownBefore && isRow(pending.row) && pending.row.id === id) {
        pendings.push(pending as Pending);
      } else {
        this.#gap(workspace, ticket, 'invalid');
        await rm(join(dir, PENDING_DIR, name), { force: true });
      }
    }
    return pendings;
  }

  // Finish a complete last row by adding a newline. Truncate an incomplete row so its pending
  // record can supply it on recovery.
  async #rows(workspace: string, ticket: string, handle: FileHandle): Promise<Map<string, string>> {
    const bytes = await handle.readFile();
    const end = bytes.lastIndexOf(0x0a) + 1;
    const lines: Buffer[] = [];
    for (let at = 0; at < end;) {
      const next = bytes.indexOf(0x0a, at);
      lines.push(bytes.subarray(at, next));
      at = next + 1;
    }
    if (end < bytes.length) {
      const tail = bytes.subarray(end);
      if (isRow(parsed(tail))) {
        await handle.write('\n');
        lines.push(tail);
      } else {
        await handle.truncate(end);
      }
      await handle.sync();
    }
    const ids = new Map<string, string>();
    let unreadable = false;
    for (const line of lines) {
      const row = parsed(line);
      if (isRow(row)) {
        ids.set(row.id, keyOf(row));
      } else {
        unreadable = true;
      }
    }
    if (unreadable) {
      this.#gap(workspace, ticket, 'rows');
    }
    return ids;
  }

  #status(pending: Pending, evidence: Evidence, shared: boolean): Settled {
    const { row, owner, before } = pending;
    const key = keyOf(row);
    const later = evidence.events.filter((event) => event.key === key && event.offset >= before.events_bytes);
    let committed: boolean | undefined;
    if (shared || later.length > 1) {
      committed = undefined;
    } else if (later.length === 1) {
      return { status: 'committed', position: evidence.events.indexOf(later[0]!) };
    } else if (evidence.jobIno !== null && evidence.jobIno === before.job_ino) {
      // A state write replaces job.json. An unchanged inode rules out the pending write.
      committed = false;
    } else if (row.from === null) {
      committed = evidence.job === null ? undefined : evidence.job?.created_at === row.ts;
    } else if (evidence.job !== null && evidence.job !== undefined) {
      const { updated_at: updated, state } = evidence.job;
      committed = updated === row.ts && state === row.to ? true : updated < row.ts ? false : undefined;
    }
    if (committed === true) {
      return { status: 'committed', position: Infinity };
    }
    const live = owner.pid === process.pid ? inFlight.has(row.id) : this.#alive(owner);
    return { status: live ? 'waiting' : committed === false ? 'dropped' : 'ambiguous' };
  }

  // An undefined job is missing. A null job is unreadable.
  async #evidence(workspace: string, ticket: string, dir: string): Promise<Evidence> {
    const bytes = await readOwnBytes(join(dir, 'events.jsonl')).catch(() => undefined) ?? Buffer.alloc(0);
    const events: Array<{ key: string; offset: number }> = [];
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(0x0a, offset);
      const line = bytes.subarray(offset, end < 0 ? bytes.length : end);
      if (line.includes('"state"')) {
        const event = parsed(line) as { ts?: unknown; state?: { from?: unknown; to?: unknown } } | undefined;
        if (typeof event?.ts === 'string' && event.state !== null && typeof event.state === 'object') {
          events.push({ key: keyOf({ ts: event.ts, from: event.state.from, to: event.state.to }), offset });
        }
      }
      offset = end < 0 ? bytes.length : end + 1;
    }
    const jobIno = (await statOf(join(dir, 'job.json')).catch(() => undefined))?.ino ?? null;
    return { events, job: await this.#jobs.read(workspace, ticket).catch(() => null), jobIno };
  }
}

interface Evidence { events: Array<{ key: string; offset: number }>; job: Job | undefined | null; jobIno: string | null }
type Settled = { status: 'committed'; position: number } | { status: 'dropped' | 'waiting' | 'ambiguous' };

function keyOf(change: { ts: unknown; from: unknown; to: unknown }): string {
  return JSON.stringify([change.ts, change.from, change.to]);
}

const position = (index: number | undefined): number => (index === undefined || index < 0 ? Infinity : index);
