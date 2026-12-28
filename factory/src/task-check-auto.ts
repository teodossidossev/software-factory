// Schedules and runs automatic Task checks for sf serve.
// File changes can leave a schedule or attempt to resume after restart.
// Plan revision re-checks take priority. They are full, or a follow-up where the revision allows one.
import { type FSWatcher, watch as fsWatch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { FactoryError } from './errors.js';
import { type Job, type JobStore, TERMINAL_STATES } from './jobs.js';
import type { PlanCheck } from './queue.js';
import type { Workspace } from './registry.js';
import { type CheckRecord, currentCheckSha256, recordCounts, recordVerdict, type TaskChecks, taskSha256 } from './task-check.js';
import { AutoCheckState } from './task-check-auto-state.js';
import { type CheckGate, DEFAULT_TASK_CHECK_POLICY } from './task-check-settings.js';
import { priorityRecheck, type QueuedTicket, type Recheck, recheckApplies, type RecheckOf, Rechecks, sameRecord, SWEEP_MS } from './task-check-recheck.js';
import { checkNeed, isDraft, observedTaskVersion, readTask, TASK_DIR, TICKET_PATTERN, type TicketRef, withTaskWriteLock } from './task-file.js';
import { ticketLandedAt } from './setup-dependencies.js';
import { TicketHistory } from './ticket-history.js';
import type { LookReads } from './queue-reads.js';
import { shared } from './setup-reads.js';

export const AUTO_CHECK_DELAY_MS = 60_000;
export const WATCH_REREAD_MS = 60_000;
const NOT_A_TASK_FILE: ReadonlySet<string> = new Set(['task_not_found', 'forbidden_path', 'invalid_content']);

export interface AutoTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: AutoTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

// onName receives null if the platform omits the name. A broken watch is retried
// on the next registry read.
export type WatchFolder = (dir: string, onName: (name: string | null) => void, onError: () => void) => { close(): void };

const watchFolder: WatchFolder = (dir, onName, onError) => {
  const watcher: FSWatcher = fsWatch(dir, { persistent: false, recursive: false }, (_event, name) => onName(name === null ? null : String(name)));
  watcher.on('error', onError);
  return watcher;
};

export type AutoCheckRunner = Pick<TaskChecks, 'startAuto' | 'isRunning' | 'runningCount' | 'observe' | 'store'>;

export interface AutoChecksOptions {
  checks: AutoCheckRunner;
  // Landing re-checks need both root and eventsPath.
  jobs: Pick<JobStore, 'read'> & Partial<Pick<JobStore, 'root' | 'eventsPath'>>;
  resolve: (name: string) => Promise<Workspace>;
  workspaces: () => Promise<Array<Pick<Workspace, 'name' | 'workCheckout'>>>;
  // The automatic start limit counts manual checks.
  parallel: number;
  // Notifies selected not_ready or failed results.
  onCheckEnded?: (record: CheckRecord) => void;
  onReady?: (workspace: string, ticket: string, record: CheckRecord) => void;
  delayMs?: number;
  rereadMs?: number;
  timers?: AutoTimers;
  // Without the queue, there is no re-check sweep.
  queued?: () => Promise<QueuedTicket[]>;
  sweepMs?: number;
  now?: () => number;
  watch?: WatchFolder;
  // During an update, record deferred checks for catch-up after restart.
  update?: { updating(): boolean; skipped(workspace: string, ticket: string): Promise<void> };
  // The note of a revision stands: the ticket can be checked although its Task needs no check, and
  // every check of it is full unless followUpAllowed says that a follow-up can answer the note.
  fullDue?: (workspace: string, ticket: string) => Promise<boolean>;
  followUpAllowed?: (workspace: string, ticket: string) => Promise<boolean>;
  // A note stands and still waits for a completed or failed check of the current text. A due check then
  // comes before ordinary ones and runs although the text has a record. Otherwise the record stands,
  // also against a re-check of a revision: the sweep retries a failed one. Without this option a
  // re-check of a revision replaces any record.
  unanswered?: (workspace: string, ticket: string, record: CheckRecord | undefined) => Promise<boolean>;
  // A pending start, which held the plan, ended without a check: the record of the text stands, or the
  // automatic checks are off or their settings invalid.
  onDropped?: () => void;
  // The plan revision handles not_ready results for managed tickets.
  managed?: (workspace: string, ticket: string) => Promise<boolean>;
  // Runs start for a due check, or holds it (later: it stays pending; drop: it ends). judged is the digest
  // of the text the gate judged, null without one: any other text goes back to the gate. No gate holds none.
  startGate?: (workspace: string, ticket: string, start: (judged?: string | null) => Promise<void>) => Promise<'started' | 'later' | 'drop'>;
  onTaskChanged?: (workspace: string, ticket: string) => void;
  // Without a gate reader, use the default policy.
  gate?: (workspace: string) => Promise<CheckGate>;
}

const ALWAYS_ON =(): Promise<CheckGate> => Promise.resolve({ kind: 'on', policy: DEFAULT_TASK_CHECK_POLICY });

interface Entry {
  workspace: string;
  ticket: string;
  gen: number; // Invalidates setup when a trigger replaces or cancels it.
  recheck: Recheck | undefined;
  of: RecheckOf | undefined; // The stored attempt a moved re-check can replace.
  phase: 'scheduled' | 'due' | 'starting' | 'running';
  timer: unknown;
  controller: AbortController | undefined;
}

const keyOf = (workspace: string, ticket: string): string => `${workspace}/${ticket}`;
const newEntry = (workspace: string, ticket: string): Entry => ({ workspace, ticket, gen: 0, recheck: undefined, of: undefined, phase: 'scheduled', timer: undefined, controller: undefined });

// Match the Task write guard in refuseWhileJobRunning.
export const usesTaskFile = (job: Pick<Job, 'state'>): boolean => !TERMINAL_STATES.includes(job.state) && job.state !== 'paused';

export class AutoChecks {
  readonly #checks: AutoCheckRunner;
  readonly #jobs: Pick<JobStore, 'read'>;
  readonly #resolve: (name: string) => Promise<Workspace>;
  readonly #workspaces: AutoChecksOptions['workspaces'];
  readonly #parallel: number;
  readonly #onCheckEnded: (record: CheckRecord) => void;
  readonly #onReady: NonNullable<AutoChecksOptions['onReady']>;
  readonly #delayMs: number;
  readonly #rereadMs: number;
  readonly #timers: AutoTimers;
  readonly #watch: WatchFolder;
  readonly #update: AutoChecksOptions['update'];
  readonly #fullDue: NonNullable<AutoChecksOptions['fullDue']>;
  readonly #followUpAllowed: NonNullable<AutoChecksOptions['followUpAllowed']>;
  readonly #unanswered: AutoChecksOptions['unanswered'];
  readonly #onDropped: NonNullable<AutoChecksOptions['onDropped']>;
  readonly #managed: NonNullable<AutoChecksOptions['managed']>;
  readonly #startGate: NonNullable<AutoChecksOptions['startGate']>;
  readonly #onTaskChanged: NonNullable<AutoChecksOptions['onTaskChanged']>;
  readonly #gate: NonNullable<AutoChecksOptions['gate']>;
  readonly #entries = new Map<string, Entry>();
  #due: string[] = [];
  #drain: Promise<void> = Promise.resolve();
  readonly #watchers = new Map<string, { dir: string; close(): void }>();
  #reread: Promise<void> = Promise.resolve();
  #rereadTimer: unknown;
  readonly #rechecks: Rechecks | undefined;
  readonly #sweepMs: number;
  #sweepTimer: unknown;
  #sweeping: Promise<void> = Promise.resolve();
  #notices: Promise<void> = Promise.resolve();
  readonly #observing = new Map<string, Promise<void>>();
  #observations: Promise<void> = Promise.resolve();
  #pendingChanges: Promise<void> = Promise.resolve();
  readonly #stateDir: string;
  readonly #history: TicketHistory;
  readonly #state: AutoCheckState;
  readonly #now: () => number;
  readonly #queued: AutoChecksOptions['queued'];
  #closed = false;

  constructor(options: AutoChecksOptions) {
    this.#checks = options.checks;
    this.#jobs = options.jobs;
    this.#resolve = options.resolve;
    this.#workspaces = options.workspaces;
    this.#parallel = options.parallel;
    this.#onCheckEnded = options.onCheckEnded ?? (() => {});
    this.#onReady = options.onReady ?? (() => {});
    this.#delayMs = options.delayMs ?? AUTO_CHECK_DELAY_MS;
    this.#rereadMs = options.rereadMs ?? WATCH_REREAD_MS;
    this.#timers = options.timers ?? REAL_TIMERS;
    this.#watch = options.watch ?? watchFolder;
    this.#update = options.update;
    this.#fullDue = options.fullDue ?? (() => Promise.resolve(false));
    this.#followUpAllowed = options.followUpAllowed ?? (() => Promise.resolve(false));
    this.#unanswered = options.unanswered;
    this.#onDropped = options.onDropped ?? (() => {});
    this.#managed = options.managed ?? (() => Promise.resolve(false));
    this.#startGate = options.startGate ?? ((_workspace, _ticket, start) => start().then(() => 'started'));
    this.#onTaskChanged = options.onTaskChanged ?? (() => {});
    this.#gate = options.gate ?? ALWAYS_ON;
    this.#sweepMs = options.sweepMs ?? SWEEP_MS;
    this.#stateDir = dirname(this.#checks.store.root);
    this.#history = new TicketHistory(this.#stateDir);
    this.#state = new AutoCheckState(this.#stateDir);
    this.#now = options.now ?? Date.now;
    const { queued, jobs } = options;
    this.#queued = queued;
    const { root } = jobs, eventsPath = jobs.eventsPath?.bind(jobs);
    // Use the dependency's own workspace for the Git fallback.
    const landedAt = root === undefined || eventsPath === undefined ? undefined
      : (ref: TicketRef) => ticketLandedAt({ read: (workspace, ticket) => jobs.read(workspace, ticket), root, eventsPath }, ref, async () => (await this.#resolve(ref.workspace)).readCheckout);
    this.#rechecks = queued === undefined ? undefined : new Rechecks({
      queued, resolve: this.#resolve, store: this.#checks.store, now: this.#now, fullDue: (workspace, ticket) => this.#fullDue(workspace, ticket),
      ...(landedAt !== undefined ? { landedAt } : {}),
      allowed: (workspace) => this.automatic(workspace),
      busy: (workspace, ticket) => this.isPending(workspace, ticket) || this.#checks.isRunning(workspace, ticket),
      trigger: (workspace, ticket, recheck, of) => this.trigger(workspace, ticket, recheck, of),
    });
    this.#checks.observe({
      manualStart: (workspace, ticket) => {
        if (this.#entries.get(keyOf(workspace, ticket))?.phase !== 'running') this.cancel(workspace, ticket);
      },
      ended: () => this.#pump(),
    });
  }

  // An ordinary trigger preserves a pending revision re-check. Re-checks are rediscovered
  // by the sweep or plan revision after restart, so do not save them.
  // A plain trigger also leaves any saved schedule and its recovered Task hash in place.
  trigger(workspace: string, ticket: string, recheck?: Recheck, of?: RecheckOf): void {
    void this.#trigger(workspace, ticket, false, recheck, of);
  }

  // Returns whether the schedule was saved. The check can run even if saving fails.
  changed(workspace: string, ticket: string): Promise<boolean> {
    return this.#trigger(workspace, ticket, true);
  }

  #trigger(workspace: string, ticket: string, save: boolean, recheck?: Recheck, of?: RecheckOf): Promise<boolean> {
    const key = keyOf(workspace, ticket);
    const found = this.#entries.get(key);
    if (this.#closed || (found !== undefined && priorityRecheck(found.recheck) && found.recheck === recheck && found.phase !== 'running')) return Promise.resolve(false);
    const kind = found !== undefined && priorityRecheck(found.recheck) && !priorityRecheck(recheck) ? found.recheck : recheck;
    const entry = found ?? newEntry(workspace, ticket);
    this.#stop(key, entry);
    entry.recheck = kind;
    entry.of = kind === recheck ? of : undefined;
    this.#arm(key, entry, this.#delayMs);
    if (kind !== undefined) this.#state.drop(workspace, ticket);
    const read = async (): Promise<string> => readTask(await this.#resolve(workspace), ticket);
    return kind === undefined && save ? this.#state.schedule(workspace, ticket, this.#now() + this.#delayMs, read) : Promise.resolve(false);
  }

  #arm(key: string, entry: Entry, ms: number): void {
    const gen = entry.gen;
    entry.phase = 'scheduled';
    entry.timer = this.#timers.setTimeout(() => this.#fire(key, gen), ms);
    this.#entries.set(key, entry);
  }

  // Recover before the first queue pass. A pending plain trigger must match the saved Task hash.
  // Drop the saved record if the trigger is already starting or running.
  async recover(): Promise<void> {
    const allowed = async (workspace: string, ticket: string): Promise<boolean> => (await this.automatic(workspace)) && !(await this.#jobs.read(workspace, ticket).then((job) => job !== undefined && usesTaskFile(job)));
    for (const { workspace, ticket, dueAt, lease } of await this.#state.recover({ resolve: this.#resolve, store: this.#checks.store, allowed, now: this.#now(), queued: async () => (await this.#queued?.()) ?? [] })) {
      const entry = this.#entries.get(keyOf(workspace, ticket));
      if (this.#closed || this.#state.lease(workspace, ticket) !== lease) continue;
      if (entry === undefined) this.#arm(keyOf(workspace, ticket), newEntry(workspace, ticket), Math.max(0, dueAt - this.#now()));
      else if (entry.phase === 'starting' || entry.phase === 'running') this.#state.drop(workspace, ticket, lease);
    }
  }

  // A rejected gate read produces an invalid policy.
  gate(workspace: string): Promise<CheckGate> {
    return this.#gate(workspace).catch((error: unknown): CheckGate => ({ kind: 'invalid', reason: `The plan check settings of ${workspace} cannot be read: ${error instanceof Error ? error.message : String(error)}` }));
  }

  async automatic(workspace: string): Promise<boolean> {
    return (await this.gate(workspace)).kind === 'on';
  }

  async triggerIfUnchecked(workspace: string, ticket: string): Promise<void> {
    if (this.#checks.isRunning(workspace, ticket) || !(await this.automatic(workspace))) {
      return;
    }
    try {
      const resolved = await this.#resolve(workspace);
      const task = await readTask(resolved, ticket);
      // Found by the check sha256: the text and its referenced images.
      if ((await this.#checks.store.read(workspace, ticket, await currentCheckSha256(resolved, ticket, task))) !== undefined || !checkNeed(task, workspace).needed) {
        return;
      }
    } catch (error) {
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      return;
    }
    if (!this.#checks.isRunning(workspace, ticket)) {
      this.trigger(workspace, ticket);
    }
  }

  // Keep a check record that was already committed. A launched attempt can record cancellation.
  cancel(workspace: string, ticket: string): void {
    const key = keyOf(workspace, ticket);
    const entry = this.#entries.get(key);
    if (entry !== undefined) {
      this.#stop(key, entry);
      this.#forget(key, entry);
    } else this.#state.drop(workspace, ticket);
  }

  #forget(key: string, entry: Entry, changed = false): void {
    if (changed) console.error(`${key}: its saved automatic Task check does not run: the Task file changed since it was saved.`);
    this.#entries.delete(key);
    this.#state.drop(entry.workspace, entry.ticket);
  }

  jobChanged(job: Pick<Job, 'workspace' | 'ticket' | 'state'>): void {
    if (usesTaskFile(job)) this.cancel(job.workspace, job.ticket);
  }

  isPending(workspace: string, ticket: string): boolean {
    const entry = this.#entries.get(keyOf(workspace, ticket));
    return entry !== undefined && entry.phase !== 'running';
  }

  // Invalidate work that yielded before it starts a check or saves its attempt.
  #stop(key: string, entry: Entry): void {
    entry.gen += 1;
    if (entry.timer !== undefined) {
      this.#timers.clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.#due = this.#due.filter((other) => other !== key);
    entry.controller?.abort();
    entry.controller = undefined;
  }

  #fire(key: string, gen: number): void {
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.gen !== gen || this.#closed) {
      return;
    }
    entry.timer = undefined;
    entry.phase = 'due';
    if (priorityRecheck(entry.recheck)) {
      const at = this.#due.findIndex((other) => !priorityRecheck(this.#entries.get(other)?.recheck));
      this.#due.splice(at < 0 ? this.#due.length : at, 0, key);
    } else {
      this.#due.push(key);
    }
    this.#pump();
  }

  // Serialize drain passes so starts cannot compete for the same slot.
  #pump(): void {
    this.#drain = this.#drain.then(() => this.#startDue()).catch((error: unknown) => console.error(error));
  }

  // Flush sweeps, starts, notices, file observations and state writes, including work they queue.
  async idle(): Promise<void> {
    const pending = (): Array<Promise<void>> => [this.#sweeping, this.#drain, this.#notices, this.#pendingChanges, this.#observations, this.#state.settled];
    for (let seen = pending(); ; seen = pending()) {
      await Promise.all(seen);
      if (pending().every((promise, at) => promise === seen[at])) return;
    }
  }

  // The due tickets that can start. One waiting for its own running check must not block the others.
  #startable(): Entry[] {
    return this.#due.map((key) => this.#entries.get(key)).filter((entry) => entry !== undefined && !this.#checks.isRunning(entry.workspace, entry.ticket)) as Entry[];
  }

  // The first due ticket with a re-check of a revision or a note that awaits its check, else the first
  // one. The notes are read here, because one can come, or count again with the settings, after an
  // ordinary start was scheduled.
  async #nextDue(): Promise<string | undefined> {
    const entries = this.#startable();
    let awaited: Entry | undefined;
    for (const entry of entries.length > 1 ? entries : []) {
      // A ticket whose reads fail keeps its ordinary place. Its start reads again and handles the failure.
      if (priorityRecheck(entry.recheck) || (await this.#awaits(entry.workspace, entry.ticket).catch(() => false))) {
        awaited = entry;
        break;
      }
    }
    // The reads take time, so the choice is among what is due after them.
    const now = this.#startable();
    const next = now.find((entry) => entry === awaited || priorityRecheck(entry.recheck)) ?? now[0];
    return next === undefined ? undefined : keyOf(next.workspace, next.ticket);
  }

  async #awaits(workspace: string, ticket: string): Promise<boolean> {
    if (this.#unanswered === undefined || !(await this.#fullDue(workspace, ticket))) return false;
    const resolved = await this.#resolve(workspace);
    return this.#unanswered(workspace, ticket, await this.#checks.store.read(workspace, ticket, await currentCheckSha256(resolved, ticket, await readTask(resolved, ticket))));
  }

  async #startDue(): Promise<void> {
    for (;;) {
      if (this.#closed || this.#checks.runningCount() >= this.#parallel) return;
      const key = await this.#nextDue();
      if (key === undefined || this.#checks.runningCount() >= this.#parallel) return;
      const entry = this.#entries.get(key);
      if (entry?.phase !== 'due') continue; // Cancelled or scheduled anew since the choice.
      this.#due = this.#due.filter((other) => other !== key);
      const gen = entry.gen;
      const controller = new AbortController();
      entry.phase = 'starting';
      entry.controller = controller;
      // Where the gate cannot tell, the check stays pending and asks it again.
      const start = async (judged?: string | null): Promise<void> => (entry.gen === gen ? this.#start(key, entry, controller, judged) : undefined);
      const held = await this.#startGate(entry.workspace, entry.ticket, start).catch((error: unknown) => void console.error(error));
      if (entry.gen !== gen || held === 'started') continue;
      if (held === 'drop') this.#forget(key, entry);
      else this.#arm(key, entry, this.#delayMs);
    }
  }

  // Returns once the check has read its Task, is due again, or is not to run.
  async #start(key: string, entry: Entry, controller: AbortController, judged: string | null | undefined): Promise<void> {
    const gen = entry.gen;
    const backToHead = (): void => {
      entry.phase = 'due';
      entry.controller = undefined;
      this.#due.unshift(key);
    };
    const recheck = entry.recheck, expect = this.#state.expected(entry.workspace, entry.ticket);
    const run = await this.#shouldRun(entry.workspace, entry.ticket, recheck, entry.of, expect).catch((error: unknown) => (error instanceof FactoryError && error.code === 'task_changed' ? false : void console.error(error)));
    if (entry.gen !== gen) return;
    if (typeof run !== 'string') {
      this.#forget(key, entry, run === false);
      if (run === null) this.#onDropped();
      return;
    }
    // Remove the saved check only after the update catch-up list records it.
    if (this.#update?.updating() === true) {
      const lease = this.#state.lease(entry.workspace, entry.ticket);
      this.#entries.delete(key);
      const handed = await this.#update.skipped(entry.workspace, entry.ticket).then(() => true, (error: unknown) => void console.error(error));
      if (handed === true && lease !== undefined) this.#state.drop(entry.workspace, entry.ticket, lease);
      return;
    }
    // While eligibility is being read, the file can change and a manual check can take the slot.
    if ((judged !== undefined && run !== judged) || this.#checks.runningCount() >= this.#parallel || this.#checks.isRunning(entry.workspace, entry.ticket)) {
      backToHead();
      return;
    }
    const full = await this.#mustBeFull(entry.workspace, entry.ticket, recheck).catch((error: unknown) => { console.error(error); return true; });
    if (entry.gen !== gen) return;
    if (this.#checks.runningCount() >= this.#parallel || this.#checks.isRunning(entry.workspace, entry.ticket)) {
      backToHead();
      return;
    }
    let ended: Promise<CheckRecord | undefined>, lease: number | undefined;
    // TaskChecks reserves a slot during setup. Before launch, save the running attempt
    // with the hash of the text it read so restart counts the interruption for that version.
    const onRun = async (sha256: string): Promise<void> => { if (entry.gen === gen) lease = await this.#state.started(entry.workspace, entry.ticket, sha256, this.#now()); };
    const launched = this.#checks.startAuto(entry.workspace, entry.ticket, controller.signal, { ...(full ? { full: true } : {}), expect: run, onRun });
    entry.phase = 'running';
    try {
      ({ ended } = await launched);
    } catch (error) {
      const code = error instanceof FactoryError ? error.code : undefined;
      // Only a saved check is for its own text alone. Any other judges the changed text anew.
      if (entry.gen === gen && (code === 'check_running' || (code === 'task_changed' && expect === undefined))) backToHead();
      else if (entry.gen === gen) this.#forget(key, entry, code === 'task_changed');
      if (code === undefined) console.error(error);
      return;
    }
    void ended.then((record) => {
      if (entry.controller === controller) this.#entries.delete(key);
      // Keep the attempt on disk during shutdown. The lease protects a newer schedule.
      if (!this.#closed && lease !== undefined) this.#state.drop(entry.workspace, entry.ticket, lease);
      if (record !== undefined && recheck === 'retry') this.#rechecks?.retried(record);
      if (record !== undefined && recordVerdict(record) === 'ready') {
        try {
          this.#onReady(entry.workspace, entry.ticket, record);
        } catch (error) {
          console.error(error);
        }
      } else if (record !== undefined) {
        this.#notices = this.#notices.then(async () => {
          if (await this.#notifies(record, recheck)) {
            this.#onCheckEnded(record);
          }
        }).catch((error: unknown) => console.error(error));
      }
    });
  }

  // Asked at the launch, because the note and the settings can change after the start was scheduled.
  // Without a note that allows a follow-up, a re-check of a revision is full.
  async #mustBeFull(workspace: string, ticket: string, recheck: Recheck | undefined): Promise<boolean> {
    return !(await this.#followUpAllowed(workspace, ticket)) && (priorityRecheck(recheck) || (await this.#fullDue(workspace, ticket)));
  }

  // Skip notices for checks that failed if a retry follows. Skip not_ready notices from
  // moved re-checks or tickets managed by plan revision.
  async #notifies(record: CheckRecord, recheck: Recheck | undefined): Promise<boolean> {
    if (recordVerdict(record) === 'failed') {
      return this.#rechecks === undefined || !(await this.#rechecks.retryFollows(record));
    }
    return recheck !== 'moved' && !(await this.#managed(record.workspace, record.ticket));
  }

  // The digest of the text to check. null: no check, for a reason of onDropped. undefined: no check for another reason.
  async #shouldRun(workspace: string, ticket: string, recheck: Recheck | undefined, of: RecheckOf | undefined, expect: string | undefined): Promise<string | null | undefined> {
    if (!(await this.automatic(workspace))) return null;
    let task: string;
    let resolved: Workspace;
    try {
      resolved = await this.#resolve(workspace);
      task = await readTask(resolved, ticket);
    } catch (error) {
      if (error instanceof FactoryError) return undefined;
      throw error;
    }
    if (expect !== undefined && taskSha256(task) !== expect) throw new FactoryError('task_changed', `The Task file of ${workspace}/${ticket} changed.`);
    if (isDraft(task) || (!priorityRecheck(recheck) && !checkNeed(task, workspace).needed && !(await this.#fullDue(workspace, ticket)))) return undefined;
    const record = await this.#checks.store.read(workspace, ticket, await currentCheckSha256(resolved, ticket, task));
    // The check that a note awaits runs whatever the start was scheduled for. The record can answer the
    // note of a pending re-check by now, when the settings changed or the answered note is gone.
    const awaited = await (this.#unanswered?.(workspace, ticket, record) ?? priorityRecheck(recheck));
    if (!awaited && record !== undefined && !recheckApplies(recheck, record)) return null;
    // Drop a moved re-check if a newer record replaced its target. Re-checking a record
    // that still counts against a prepared builds_on commit would read the same commit.
    if (!awaited && recheck === 'moved' && (record === undefined || record.builds_on?.[0]?.how === 'prepared' || (of !== undefined && !sameRecord(record, of)))) return record === undefined ? undefined : null;
    const job = await this.#jobs.read(workspace, ticket);
    return job === undefined || !usesTaskFile(job) ? taskSha256(task) : undefined;
  }

  start(): Promise<void> {
    const sweepAgain = (): void => {
      if (!this.#closed && this.#rechecks !== undefined) {
        this.#sweepTimer = this.#timers.setTimeout(() => {
          this.#sweeping = this.#sweeping.then(() => this.#rechecks?.sweep()).catch((error: unknown) => console.error(error)).finally(sweepAgain);
        }, this.#sweepMs);
      }
    };
    sweepAgain();
    const again = (): void => {
      if (!this.#closed) {
        this.#rereadTimer = this.#timers.setTimeout(() => {
          void this.rereadWorkspaces().finally(again);
        }, this.#rereadMs);
      }
    };
    return this.rereadWorkspaces().finally(again);
  }

  rereadWorkspaces(): Promise<void> {
    this.#reread = this.#reread.then(async () => {
      if (this.#closed) {
        return;
      }
      let workspaces: Array<Pick<Workspace, 'name' | 'workCheckout'>>;
      try {
        workspaces = await this.#workspaces();
      } catch (error) {
        console.error(error);
        return;
      }
      const wanted = new Map(workspaces.map((workspace) => [workspace.name, join(workspace.workCheckout, TASK_DIR)]));
      for (const [name, watcher] of this.#watchers) {
        if (wanted.get(name) !== watcher.dir) {
          watcher.close();
          this.#watchers.delete(name);
        }
      }
      for (const [name, dir] of wanted) {
        if (this.#watchers.has(name)) {
          continue;
        }
        try {
          const watcher = this.#watch(dir, (file) => {
            const changed = this.#changed(name, dir, file).catch((error: unknown) => console.error(error));
            this.#pendingChanges = Promise.all([this.#pendingChanges, changed]).then(() => undefined);
          }, () => {
            if (this.#watchers.get(name) === entry) {
              this.#watchers.delete(name);
            }
            watcher.close();
          });
          const entry = { dir, close: () => watcher.close() };
          this.#watchers.set(name, entry);
        } catch { // Watch setup failed. Retry on the next registry read.
        }
      }
    });
    return this.#reread;
  }

  watched(): string[] {
    return [...this.#watchers.keys()].sort();
  }

  async #changed(workspace: string, dir: string, name: string | null): Promise<void> {
    const match = name === null ? null : /^(.+)\.md$/.exec(name);
    const ticket = match?.[1];
    if (ticket === undefined || !TICKET_PATTERN.test(ticket)) {
      return;
    }
    const stats = await lstat(join(dir, name!)).catch(() => undefined);
    if (stats?.isFile() === true) {
      this.#observe(workspace, ticket);
      void this.changed(workspace, ticket);
      try {
        this.#onTaskChanged(workspace, ticket);
      } catch (error) {
        console.error(error);
      }
    }
  }

  // Start the read before waiting for the ticket lock to avoid missing edits while waiting.
  // Take the Task write lock before appending so the watcher cannot record a factory write twice.
  #observe(workspace: string, ticket: string): void {
    const read = this.#resolve(workspace).then((resolved) => observedTaskVersion(resolved, ticket));
    read.catch(() => {}); // The queued observation handles this rejection.
    const key = `${workspace}/${ticket}`;
    const record = (this.#observing.get(key) ?? Promise.resolve()).then(async () => {
      const { sha256, mtime } = await read;
      await withTaskWriteLock(this.#stateDir, workspace, ticket, () => this.#history.recordObserved(workspace, ticket, sha256, mtime));
    }).catch((error: unknown) => {
      if (!(error instanceof FactoryError && NOT_A_TASK_FILE.has(error.code))) {
        console.error(error);
      }
    });
    this.#observing.set(key, record);
    void record.then(() => {
      if (this.#observing.get(key) === record) {
        this.#observing.delete(key);
      }
    });
    this.#observations = Promise.all([this.#observations, record]).then(() => undefined);
  }

  // Shutdown retains saved checks for recovery and waits for pending state writes.
  close(): Promise<void> {
    this.#closed = true;
    this.#timers.clearTimeout(this.#rereadTimer);
    this.#timers.clearTimeout(this.#sweepTimer);
    for (const [key, entry] of this.#entries) {
      this.#stop(key, entry);
    }
    this.#entries.clear();
    for (const watcher of this.#watchers.values()) {
      watcher.close();
    }
    this.#watchers.clear();
    return this.#state.close();
  }
}

// A pending check takes display precedence over the stored verdict.
// Only read policy when there is no current record. Shared reads are scoped to one queue view.
export async function planCheck(checks: Pick<TaskChecks, 'view' | 'store'>, auto: Pick<AutoChecks, 'isPending'> | undefined, workspace: string, ticket: string, gate?: (workspace: string) => Promise<CheckGate>, reads?: LookReads): Promise<PlanCheck> {
  const view = await checks.view(workspace, ticket, reads);
  if (view.running) {
    return { state: 'checking', blockers: 0, majors: 0 };
  }
  const record = view.check !== null && !view.stale
    ? view.check
    : view.current_sha256 === null ? undefined : await checks.store.readShared(workspace, ticket, view.current_sha256, reads);
  const policy = record === undefined && gate !== undefined ? (await shared(reads, `gate:${workspace}`, () => gate(workspace)).catch((): CheckGate => ({ kind: 'invalid', reason: '' }))).kind : 'on';
  if (policy === 'invalid') {
    return { state: 'failed', blockers: 0, majors: 0 };
  }
  if (record === undefined && ((policy === 'off' && view.current_sha256 !== null) || view.check_reason !== null)) {
    return { state: 'not_needed', blockers: 0, majors: 0 };
  }
  if (auto?.isPending(workspace, ticket) === true) {
    return { state: 'checking', blockers: 0, majors: 0 };
  }
  if (record === undefined) {
    return { state: 'none', blockers: 0, majors: 0 };
  }
  const counts = recordCounts(record);
  return { state: recordVerdict(record), blockers: counts.blocker, majors: counts.major };
}
