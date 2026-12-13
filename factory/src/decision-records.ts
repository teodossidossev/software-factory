// The decision records of a job, beside the classic engine and never in its way: one row per state
// change the classic engine committed (the new record's null → starting, then each transition), in
// decisions.jsonl of the job's directory, in commit order. A row names the action, who decided it
// (decided_by: a rule, a command with its actor, a timer, or unknown), the settings snapshot it was
// decided under (src/decision-settings.ts) and, where the step held one, the result file it acted on
// with that file's sha256. Nothing reads the rows to decide.
//
// Before the classic write a pending record (decision-pending/<id>.json, the row and the process
// that writes it) is stored; after it, under a lock between the processes, the row is appended once
// and the pending record goes. Every append first settles the pending records left behind, and so
// do a change before its classic write (while job.json still shows what an ended write committed)
// and sf serve's start (reconcile): a torn last line is cut off (or completed when it is a whole
// row), a row already present only clears its pending record, a committed state change (its state
// event appended to events.jsonl after its pending record, or job.json rewritten since and holding
// it) gets its row in the order of the state events, one
// never written is dropped, and one that cannot be told (another record claims the same ts, from
// and to) is a coverage gap. The records of a live process's change still being written are left
// to it. A failure here never reaches the classic write, its event or its caller: it is logged as a
// coverage gap with the job's identity and a fixed diagnostic only.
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
// How long an append waits for another process's lock (LOCK_ATTEMPTS × LOCK_POLL_MS); past it the
// row stays pending and a later append or sf serve's start writes it.
const LOCK_ATTEMPTS = 200;
const LOCK_POLL_MS = 25;

// Who decided a state change: a rule of the factory, a timer, a command (with its actor as the code
// knows it: user, else unknown), or unknown when the origin is lost or ambiguous.
export type Decider = 'rule' | 'timer' | 'unknown' | { command: string; actor: 'user' | 'unknown' };

// What a transition's site adds to its row: who decided, when the action alone does not say
// (ACTION_DECIDERS); the result files it acted on, relative to the job's directory (results) or
// named in the directory of the row's iteration (iterationResults: review.json, gate.json); and, at
// the start, the Task's overrides as the start read them.
export interface DecisionNote {
  by?: Decider;
  results?: string[];
  // The names of the files the site holds in the iteration's directory (review.json, gate.json).
  iterationResults?: string[];
  ticket?: TicketPart;
  // The workspace the decision used where it is neither the live session's nor the registry's as it
  // resolves at the change (the guard's check reads guard from the registry beside the session's).
  workspace?: Workspace;
  // A short fixed note of the site, kept on the row (the automatic landing's "auto_land: <action>").
  note?: string;
}

// The job-relative path of a file of an iteration's directory (JobStore.iterationDir).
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
  // DecisionNote.note, when the site gave one.
  note?: string;
}

// before: what the job's files held before the classic write (events.jsonl's size in bytes, job.json's
// inode, null: none), so evidence from before it (an earlier change with the same ts, from and to) never commits it.
interface Before { events_bytes: number; job_ino: string | null }
interface Pending { v: typeof DECISIONS_VERSION; owner: Owner; before: Before; row: DecisionRow }

// The size and inode of a file, not followed through a link; undefined when there is none.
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

// Who decides each action when its site says nothing more: the steps the factory takes by itself
// are rules; an action only a command takes names it (user where the code says the user sent it);
// one reached on several paths is unknown unless its site tells (DecisionNote.by).
export const ACTION_DECIDERS: Readonly<Record<JobAction, Decider>> = {
  create: 'unknown', launch: 'rule', recover: 'rule', repair_handover: 'rule', publish: 'rule', mr_turn_end: 'rule',
  review_retry: command('review'), go_on: command('settle', 'user'), verdict: 'rule', prepare_mr: 'unknown', tests: 'rule',
  mr_retry: command('retry'), ready: 'rule', move: 'unknown', hand_over: 'unknown', take_back: command('takeback'),
  // push: sf approve, sf retry on mr_push_failed and sf mr create; ask_for_changes: sf say and sf quickfix.
  push: 'unknown', pushed_by_user: 'unknown', marked_done: 'unknown', abort: command('abort'), pause: command('pause'),
  resume: 'unknown', park: 'rule', limit_reset: 'timer', fix: 'unknown', say: command('say', 'user'),
  ask_for_changes: 'unknown', quick_fix: command('quickfix', 'user'), recover_landing: 'rule',
};

// The fixed diagnostics of a coverage gap; the log line holds the job's identity and one of these only.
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

// The rows being written by this process, by id: process-wide, as one process may hold more than
// one recorder. A pending record of this process not among them was left by a write that ended.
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
  } catch { // a torn or foreign line: not a row
    return undefined;
  }
}

function deciderFields(by: Decider): Pick<DecisionRow, 'decided_by' | 'command' | 'actor'> {
  return typeof by === 'string' ? { decided_by: by } : { decided_by: 'command', command: by.command, actor: by.actor };
}

// The sha256 of a result file of the job's directory: path relative to it, no "." or ".." part, every
// directory on the way a directory and the file a regular file, none of them a symbolic link.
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
  // Where the per-job locks live (under the state directory).
  lockDir: string;
  // The settings one state change observes (src/decision-settings.ts, observeSettings).
  // workspace: the one the decision used (DecisionNote.workspace), when its site gives one.
  observe: (job: Job, ticket: TicketPart | undefined, workspace: Workspace | undefined) => Promise<Observed>;
  // The process log; console.error by default.
  log?: (line: string) => void;
  // Whether another process that wrote a pending record still runs; ownerAlive by default.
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

  // Runs the classic write (write: job.json, then the state event) of the state change from → job.state
  // at job.updated_at, recorded around it. write's outcome is the caller's, unchanged; nothing of
  // the record throws.
  async record(job: Job, from: JobState | null, iteration: number, action: JobAction, note: DecisionNote | undefined, write: () => Promise<void>): Promise<void> {
    let begun: Begun | undefined;
    try {
      begun = await this.#begin(job, from, iteration, action, note ?? {});
    } catch { // the classic write goes on without a record: the gap is logged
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

  // Settles the pending records of a job (sf serve's start); never throws.
  async reconcile(workspace: string, ticket: string): Promise<void> {
    try {
      await this.#locked(workspace, ticket, () => this.#settle(workspace, ticket, undefined));
    } catch { // the pending records stay for the next append: the gap is logged
      this.#gap(workspace, ticket, 'append');
    }
  }

  #gap(workspace: string, ticket: string, gap: Gap): void {
    try {
      this.#log(gapLine(workspace, ticket, gap));
    } catch { // a log that fails has nowhere else to go
    }
  }

  async #begin(job: Job, from: JobState | null, iteration: number, action: JobAction, note: DecisionNote): Promise<Begun> {
    const { workspace, ticket } = job;
    const dir = this.#jobs.dir(workspace, ticket);
    // Records an ended write left are settled before this classic write moves job.json on, while a
    // commit that only job.json shows can still be told, and so their rows come before this one.
    if ((await this.#pendingNames(dir)).length > 0) {
      await this.#locked(workspace, ticket, () => this.#settle(workspace, ticket, undefined)).catch(() => undefined); // left for the next append
    }
    const settings = await settingsId(dir, await this.#observe(job, note.ticket, note.workspace), job.updated_at);
    const results: ResultRef[] = [];
    // Names only: a note read back from JSON (a saved Fix's, src/fix-history.ts) may hold anything else.
    const named = (note.iterationResults ?? []).filter((name) => typeof name === 'string').map((name) => iterationPath(iteration, name));
    for (const path of [...(note.results ?? []), ...named]) {
      try {
        results.push(await resultRef(dir, path));
      } catch { // the row is kept without this reference: the gap is logged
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

  // After the classic write: written, it committed and the row is appended; else whether it did is read back.
  async #end(begun: Begun, written: boolean): Promise<void> {
    inFlight.delete(begun.row.id);
    try {
      await this.#locked(begun.workspace, begun.ticket, () => this.#settle(begun.workspace, begun.ticket, written ? begun.row : undefined));
    } catch { // the pending record stays for the next append or sf serve's start: the gap is logged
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

  // Under the lock: every pending record settled, the committed ones (own: the caller's row, whose
  // write committed) appended once in commit order, the order of their state events in
  // events.jsonl, a commit only job.json shows last. A state change (ts, from, to) that another row
  // or pending record claims too cannot be told from it: only own is taken as committed then, the
  // others are gaps.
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
      // Only the caller's own row needs no evidence.
      const evidence = pendings.some((pending) => pending.row.id !== own?.id) ? await this.#evidence(workspace, ticket, dir) : undefined;
      const committed: Array<{ row: DecisionRow; position: number }> = [];
      const done: string[] = [];
      for (const pending of pendings) {
        const { row } = pending;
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

  // The names in decision-pending/ of the job; none when it is missing or unreadable (#pendings reports it).
  async #pendingNames(dir: string): Promise<string[]> {
    return (await readdir(join(dir, PENDING_DIR)).catch(() => [])).filter((name) => PENDING_NAME.test(name));
  }

  // The pending records of the job; an unreadable one is dropped as a gap.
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
      } catch { // a symbolic link or no regular file: not a pending record of the factory
        text = '';
      }
      if (text === undefined) {
        continue; // settled meanwhile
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

  // The rows in decisions.jsonl, id to state change (keyOf), its torn last line repaired first:
  // completed when it is a whole row, else cut off (its pending record still holds it).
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

  // Whether another write's state change committed: committed (its one state event appended after
  // its pending record, at its position in events.jsonl, or job.json rewritten since and holding it,
  // last), dropped (never written: job.json not rewritten since, or older; its process ended),
  // waiting (its process still writes it) or ambiguous (shared: another record claims the same state
  // change, or the later evidence holds it more than once, so it cannot tell this one apart).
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
      // Every classic write replaces job.json: the same file means nothing was written since.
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

  // What tells a committed state change: the state events of events.jsonl in their order with their
  // byte offsets, job.json (undefined: none; null: unreadable) and its inode (null: none or unknown).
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

// A state change's identity as its row and its state event both hold it.
function keyOf(change: { ts: unknown; from: unknown; to: unknown }): string {
  return JSON.stringify([change.ts, change.from, change.to]);
}

// An event's position in commit order; past every event when it has none.
const position = (index: number | undefined): number => (index === undefined || index < 0 ? Infinity : index);
