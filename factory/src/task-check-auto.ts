// The automatic Task checks of sf serve. A trigger, keyed by workspace/ticket, (re)schedules a check of the ticket's current
// Task file AUTO_CHECK_DELAY_MS after its last trigger: write_task after its write, the watcher of each workspace's
// .software-factory folder, a ticket of the run queue without a check (added, or found by a pass once nothing else holds it).
// A new trigger cancels the ticket's pending check and its running automatic one (a cancelled run stores nothing). When it
// fires, nothing runs for a missing file or a skeleton, a Task file that already has a check record (unless the trigger is a
// re-check of that record: a retry of a failed one, a not_ready one after a lands_after ticket landed;
// src/task-check-recheck.ts), one that needs no check (checkNeed), or a ticket whose job runs (non-terminal and not paused,
// as write_task's guard); such a trigger is dropped. At most `parallel` checks run at once over every workspace, a manual
// Check included (it never waits); the others wait in trigger order. Every check runs through TaskChecks, so the board's
// "checking…" and check_running see it. A manual Check cancels a pending automatic check of its ticket; a trigger that fires
// while a check of its ticket runs waits for it to end. A job that starts cancels the ticket's pending and running automatic
// checks (cancel). With the run queue's entries (queued), a sweep every sweepMs triggers the re-checks of the queued
// tickets; a failed automatic check is notified only when no retry follows, the sweep's re-check after a lands_after ticket
// landed (moved) that ends not_ready again not at all; a commit on the base alone starts no re-check. One that ends ready
// goes to onReady (sf serve: the run queue's addByItself, for a workspace with auto_queue). The factory's plan revision
// (src/plan-revision.ts) triggers after_revision and after_landing re-checks: full checks that go first among the due
// tickets, are kept over a later trigger of another kind, replace a record of the same key and run whatever checkNeed says;
// while one is awaited (fullDue) every check of the ticket is full, and a not_ready check of a ticket the revision acts on
// (managed) is not notified. Whatever a trigger of the watcher does, the version of the Task file it saw is recorded in the
// ticket's history as a write by file when no recorded write left it (a write by hand or by a script, outside the shared
// writer of src/task-file.ts). A check a change of the Task file scheduled (the watcher, write_task: changed) is saved, then
// its running attempt, in the state directory (src/task-check-auto-state.ts): a stop keeps them, the start arms them (recover).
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

// The time from a ticket's last trigger to its check.
export const AUTO_CHECK_DELAY_MS = 60_000;
// How often the registry is read again for workspaces to watch or to stop watching.
export const WATCH_REREAD_MS = 60_000;
// The refusals of a file that is no valid Task file now (gone, not a regular file, not a Task
// file's text): the watcher records nothing of it and says nothing.
const NOT_A_TASK_FILE: ReadonlySet<string> = new Set(['task_not_found', 'forbidden_path', 'invalid_content']);

// The timers of the automatic checks; real ones by default (unref'd), a fake clock in the tests.
export interface AutoTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: AutoTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

// A watch of one folder: onName gets the name of each changed entry directly in it (null when the
// platform gives none); onError when the watch broke (it is taken down and tried again at the next
// re-read).
export type WatchFolder = (dir: string, onName: (name: string | null) => void, onError: () => void) => { close(): void };

const watchFolder: WatchFolder = (dir, onName, onError) => {
  const watcher: FSWatcher = fsWatch(dir, { persistent: false, recursive: false }, (_event, name) => onName(name === null ? null : String(name)));
  watcher.on('error', onError);
  return watcher;
};

export type AutoCheckRunner = Pick<TaskChecks, 'startAuto' | 'isRunning' | 'runningCount' | 'observe' | 'store'>;

export interface AutoChecksOptions {
  checks: AutoCheckRunner;
  // The job store; with its root and eventsPath too (sf serve's JobStore), the sweep reads when the
  // lands_after tickets of a queued not_ready Task landed (ticketLandedAt), else it finds no landing.
  jobs: Pick<JobStore, 'read'> & Partial<Pick<JobStore, 'root' | 'eventsPath'>>;
  resolve: (name: string) => Promise<Workspace>;
  // The registered workspaces, read again for the watcher (the registry).
  workspaces: () => Promise<Array<Pick<Workspace, 'name' | 'workCheckout'>>>;
  // SF_TASK_CHECK_PARALLEL.
  parallel: number;
  // An automatic check that ended not_ready or failed (the notification); never one cancelled.
  onCheckEnded?: (record: CheckRecord) => void;
  // An automatic check that ended ready (sf serve: the run queue's addByItself); never one cancelled.
  onReady?: (workspace: string, ticket: string, record: CheckRecord) => void;
  delayMs?: number;
  rereadMs?: number;
  timers?: AutoTimers;
  // The run queue's entries: with them, the sweep of the re-checks runs every sweepMs.
  queued?: () => Promise<QueuedTicket[]>;
  sweepMs?: number;
  // The clock the age of a failed check and the due time of a saved one are read on (Date.now by default).
  now?: () => number;
  watch?: WatchFolder;
  // The updating marker: while updating() is true no automatic check starts; its trigger
  // goes to skipped (update-skipped-checks.json) for the catch-up after the update.
  update?: { updating(): boolean; skipped(workspace: string, ticket: string): Promise<void> };
  // The factory's plan revision (src/plan-revision.ts): fullDue, whether the ticket's next check must
  // be full (a round's re-check is awaited); managed, whether its not_ready checks are the revision's
  // to act on (no notice); onTaskChanged, a Task file the watcher saw change. None: no revision.
  fullDue?: (workspace: string, ticket: string) => Promise<boolean>;
  managed?: (workspace: string, ticket: string) => Promise<boolean>;
  onTaskChanged?: (workspace: string, ticket: string) => void;
  // The workspace's plan check gate, read afresh (src/task-check-settings.ts): only on lets an
  // automatic check be triggered by a queued ticket, start or be re-checked. None: always on.
  gate?: (workspace: string) => Promise<CheckGate>;
}

// The gate without a reader: on, with the default policy.
const ALWAYS_ON =(): Promise<CheckGate> => Promise.resolve({ kind: 'on', policy: DEFAULT_TASK_CHECK_POLICY });

// A ticket's automatic check: scheduled (its timer runs), due (fired; waits for a slot or for the
// ticket's running check to end), starting (being looked at and started) or running. gen counts the
// triggers, so a step that awaited sees whether a newer trigger or a cancel came meanwhile. recheck:
// the re-check its last trigger asked for, if any; of: the record that re-check is for, if given.
interface Entry {
  workspace: string;
  ticket: string;
  gen: number;
  recheck: Recheck | undefined;
  of: RecheckOf | undefined;
  phase: 'scheduled' | 'due' | 'starting' | 'running';
  timer: unknown;
  controller: AbortController | undefined;
}

const keyOf = (workspace: string, ticket: string): string => `${workspace}/${ticket}`;
const newEntry = (workspace: string, ticket: string): Entry => ({ workspace, ticket, gen: 0, recheck: undefined, of: undefined, phase: 'scheduled', timer: undefined, controller: undefined });

// A job that uses its Task file: non-terminal and not paused (write_task's guard,
// refuseWhileJobRunning). No automatic check runs on its ticket.
export const usesTaskFile = (job: Pick<Job, 'state'>): boolean => !TERMINAL_STATES.includes(job.state) && job.state !== 'paused';

// The triggers, timers, the due tickets and the parallel limit of the automatic checks, and the
// watchers of the .software-factory folders (see the top of this file).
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
  readonly #managed: NonNullable<AutoChecksOptions['managed']>;
  readonly #onTaskChanged: NonNullable<AutoChecksOptions['onTaskChanged']>;
  readonly #gate: NonNullable<AutoChecksOptions['gate']>;
  readonly #entries = new Map<string, Entry>();
  // The due tickets, in the order they fired (their last trigger's order).
  #due: string[] = [];
  // The starts, one at a time.
  #drain: Promise<void> = Promise.resolve();
  // The watched folders by workspace name.
  readonly #watchers = new Map<string, { dir: string; close(): void }>();
  #reread: Promise<void> = Promise.resolve();
  #rereadTimer: unknown;
  readonly #rechecks: Rechecks | undefined;
  readonly #sweepMs: number;
  #sweepTimer: unknown;
  #sweeping: Promise<void> = Promise.resolve();
  // The notifications of ended checks, one after the other.
  #notices: Promise<void> = Promise.resolve();
  // The records of the Task file versions the watcher saw (#observe), in the state directory of the
  // CheckStore: the last pending one of each ticket (<ws>/<ticket>), and all of them settled together.
  readonly #observing = new Map<string, Promise<void>>();
  #observations: Promise<void> = Promise.resolve();
  // The watcher's notifications being looked at (#changed), settled together.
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
    this.#managed = options.managed ?? (() => Promise.resolve(false));
    this.#onTaskChanged = options.onTaskChanged ?? (() => {});
    this.#gate = options.gate ?? ALWAYS_ON;
    this.#sweepMs = options.sweepMs ?? SWEEP_MS;
    // The CheckStore's root is <state>/checks.
    this.#stateDir = dirname(this.#checks.store.root);
    this.#history = new TicketHistory(this.#stateDir);
    this.#state = new AutoCheckState(this.#stateDir);
    this.#now = options.now ?? Date.now;
    const { queued, jobs } = options;
    this.#queued = queued;
    const { root } = jobs, eventsPath = jobs.eventsPath?.bind(jobs);
    // The landing lookup: a ticket's merge Git decides is read in its own workspace's read checkout.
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
      // A manual Check goes at once: the ticket's pending automatic check is dropped, a saved one recover has not armed yet too.
      manualStart: (workspace, ticket) => {
        if (this.#entries.get(keyOf(workspace, ticket))?.phase !== 'running') this.cancel(workspace, ticket);
      },
      // A slot is free, or a ticket's check that a due trigger waited for has ended.
      ended: () => this.#pump(),
    });
  }

  // (Re)schedules the ticket's check delayMs from now; cancels its pending check and its running automatic one. recheck: the
  // sweep's re-check of the stored record, or the plan revision's (none for every other trigger). A plan revision's re-check
  // the ticket has pending is kept: another trigger reschedules it as that re-check, and the same re-check again changes
  // nothing while it waits. of: the record the re-check is for (the sweep's moved one); a moved re-check given it runs only
  // while that record is the Task's current one. A saved check keeps its record (and a recovered one its text); a re-check of
  // a kind is never saved (its sweep or the plan revision finds it again after a restart).
  trigger(workspace: string, ticket: string, recheck?: Recheck, of?: RecheckOf): void {
    void this.#trigger(workspace, ticket, false, recheck, of);
  }

  // A trigger because the Task file changed (write_task, the watcher): as trigger, the check saved for a restart unless a
  // re-check of a kind is pending. True once saved, false when not (a failed save is logged; it runs in this service alone).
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

  // The entry's timer: it fires ms from now.
  #arm(key: string, entry: Entry, ms: number): void {
    const gen = entry.gen;
    entry.phase = 'scheduled';
    entry.timer = this.#timers.setTimeout(() => this.#fire(key, gen), ms);
    this.#entries.set(key, entry);
  }

  // sf serve's start, after the watchers and before the run queue's first pass: the checks saved before a stop armed again
  // (AutoCheckState.recover), each due at its time and running only the text its record names. A save, re-check, cancel or
  // manual Check of the ticket since this AutoChecks was made keeps its own; a plain trigger's pending check runs the
  // recovered text; one that already started lets the record go.
  async recover(): Promise<void> {
    const allowed = async (workspace: string, ticket: string): Promise<boolean> => (await this.automatic(workspace)) && !(await this.#jobs.read(workspace, ticket).then((job) => job !== undefined && usesTaskFile(job)));
    for (const { workspace, ticket, dueAt, lease } of await this.#state.recover({ resolve: this.#resolve, store: this.#checks.store, allowed, now: this.#now(), queued: async () => (await this.#queued?.()) ?? [] })) {
      const entry = this.#entries.get(keyOf(workspace, ticket));
      if (this.#closed || this.#state.lease(workspace, ticket) !== lease) continue;
      if (entry === undefined) this.#arm(keyOf(workspace, ticket), newEntry(workspace, ticket), Math.max(0, dueAt - this.#now()));
      else if (entry.phase === 'starting' || entry.phase === 'running') this.#state.drop(workspace, ticket, lease);
    }
  }

  // The workspace's plan check gate, read afresh (write_task's answer); never throws.
  gate(workspace: string): Promise<CheckGate> {
    return this.#gate(workspace).catch((error: unknown): CheckGate => ({ kind: 'invalid', reason: `The plan check settings of ${workspace} cannot be read: ${error instanceof Error ? error.message : String(error)}` }));
  }

  // Whether the workspace's automatic checks run: its policy is valid and enabled (the machine's
  // SF_TASK_CHECK_AUTO is on, or there would be no AutoChecks).
  async automatic(workspace: string): Promise<boolean> {
    return (await this.gate(workspace)).kind === 'on';
  }

  // A trigger for a ticket added to the run queue, or found by a pass of it once nothing else holds
  // it: when its current Task file has no check record, it reschedules the ticket's check as every
  // trigger does, a pending one included; nothing when a record of the current version exists, the
  // Task needs no check, a check of the ticket runs or the workspace's automatic checks are off or
  // its policy cannot be read.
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

  // Cancels the ticket's pending check and its running automatic one; the run stores nothing.
  cancel(workspace: string, ticket: string): void {
    const key = keyOf(workspace, ticket);
    const entry = this.#entries.get(key);
    if (entry !== undefined) {
      this.#stop(key, entry);
      this.#forget(key, entry);
    } else this.#state.drop(workspace, ticket); // a record recover has not armed yet, or one the update gate hands over
  }

  // The entry goes, and its saved record with it; changed: a recovered check whose Task text is not the one its record names.
  #forget(key: string, entry: Entry, changed = false): void {
    if (changed) console.error(`${key}: its saved automatic Task check does not run: the Task file changed since it was saved.`);
    this.#entries.delete(key);
    this.#state.drop(entry.workspace, entry.ticket);
  }

  // A job's state changed (sf serve's listeners): a job that now uses its Task file cancels the
  // ticket's pending and running automatic checks.
  jobChanged(job: Pick<Job, 'workspace' | 'ticket' | 'state'>): void {
    if (usesTaskFile(job)) this.cancel(job.workspace, job.ticket);
  }

  // Whether a check of the ticket is scheduled, waits for a slot or is being started.
  isPending(workspace: string, ticket: string): boolean {
    const entry = this.#entries.get(keyOf(workspace, ticket));
    return entry !== undefined && entry.phase !== 'running';
  }

  // The entry's timer, its place among the due and its run go; a step that awaited sees the new gen.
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

  // The ticket's timer ran out (unless a newer trigger or a cancel came): it joins the due tickets.
  #fire(key: string, gen: number): void {
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.gen !== gen || this.#closed) {
      return;
    }
    entry.timer = undefined;
    entry.phase = 'due';
    // The plan revision's re-checks go before the other due tickets, in the order they fired.
    if (priorityRecheck(entry.recheck)) {
      const at = this.#due.findIndex((other) => !priorityRecheck(this.#entries.get(other)?.recheck));
      this.#due.splice(at < 0 ? this.#due.length : at, 0, key);
    } else {
      this.#due.push(key);
    }
    this.#pump();
  }

  // Asks for a round of starts after the ones already asked for.
  #pump(): void {
    this.#drain = this.#drain.then(() => this.#startDue()).catch((error: unknown) => console.error(error));
  }

  // Settles once the sweeps, starts, notifications, the watcher's notifications, the records of
  // the versions it saw and the saved checks' writes asked for so far are done (tests).
  async idle(): Promise<void> {
    const pending = (): Array<Promise<void>> => [this.#sweeping, this.#drain, this.#notices, this.#pendingChanges, this.#observations, this.#state.settled];
    for (let seen = pending(); ; seen = pending()) {
      await Promise.all(seen);
      if (pending().every((promise, at) => promise === seen[at])) return;
    }
  }

  // Starts the due tickets in order while a slot is free; a ticket whose check runs (a manual one,
  // or an automatic one still ending after its cancel) waits for it to end.
  async #startDue(): Promise<void> {
    for (;;) {
      if (this.#closed || this.#checks.runningCount() >= this.#parallel) return;
      const key = this.#due.find((other) => {
        const entry = this.#entries.get(other);
        return entry !== undefined && !this.#checks.isRunning(entry.workspace, entry.ticket);
      });
      if (key === undefined) return;
      this.#due = this.#due.filter((other) => other !== key);
      const entry = this.#entries.get(key)!;
      const gen = entry.gen;
      const controller = new AbortController();
      entry.phase = 'starting';
      entry.controller = controller;
      const backToHead = (): void => {
        // Back to the head of the due tickets: it was first in order.
        entry.phase = 'due';
        entry.controller = undefined;
        this.#due.unshift(key);
      };
      // run: the digest of the Task text it would check, false when a recovered check's text (expect) is not the Task's now.
      const recheck = entry.recheck, expect = this.#state.expected(entry.workspace, entry.ticket);
      const run = await this.#shouldRun(entry.workspace, entry.ticket, recheck, entry.of, expect).catch((error: unknown) => (error instanceof FactoryError && error.code === 'task_changed' ? false : void console.error(error)));
      if (entry.gen !== gen) continue;
      if (typeof run !== 'string') {
        this.#forget(key, entry, run === false);
        continue;
      }
      // The factory is being updated: not started; the catch-up checks it, and the saved record goes once it has it.
      if (this.#update?.updating() === true) {
        const lease = this.#state.lease(entry.workspace, entry.ticket);
        this.#entries.delete(key);
        const handed = await this.#update.skipped(entry.workspace, entry.ticket).then(() => true, (error: unknown) => void console.error(error));
        if (handed === true && lease !== undefined) this.#state.drop(entry.workspace, entry.ticket, lease);
        continue;
      }
      // A manual Check took the last slot or the ticket meanwhile.
      if (this.#checks.runningCount() >= this.#parallel || this.#checks.isRunning(entry.workspace, entry.ticket)) {
        backToHead();
        continue;
      }
      // A plan revision's re-check, or any check while one is awaited, is full.
      const full = priorityRecheck(recheck) || (await this.#fullDue(entry.workspace, entry.ticket).catch((error: unknown) => { console.error(error); return true; }));
      if (entry.gen !== gen) continue;
      if (this.#checks.runningCount() >= this.#parallel || this.#checks.isRunning(entry.workspace, entry.ticket)) {
        backToHead();
        continue;
      }
      let ended: Promise<CheckRecord | undefined>, lease: number | undefined;
      // TaskChecks counts it as running from the call on, while it sets the check up. A recovered check runs only the text its
      // record names (expect). Once set up, before it runs, a saved check's schedule gives way to the record of its running
      // attempt on the text TaskChecks read (onRun); a cancel, a newer trigger or a stop before then leaves the record as it is.
      // A record that can be neither written nor removed while it names that text refuses the start (AutoCheckState.started).
      const onRun = async (sha256: string): Promise<void> => { if (entry.gen === gen) lease = await this.#state.started(entry.workspace, entry.ticket, sha256, this.#now()); };
      const launched = this.#checks.startAuto(entry.workspace, entry.ticket, controller.signal, { ...(full ? { full: true } : {}), ...(expect !== undefined ? { expect } : {}), onRun });
      entry.phase = 'running';
      try {
        ({ ended } = await launched);
      } catch (error) {
        const code = error instanceof FactoryError ? error.code : undefined;
        if (entry.gen === gen && code === 'check_running') backToHead();
        else if (entry.gen === gen) this.#forget(key, entry, code === 'task_changed');
        if (code === undefined) console.error(error);
        continue;
      }
      void ended.then((record) => {
        if (entry.controller === controller) this.#entries.delete(key);
        // A stop of sf serve keeps the record of the attempt it cut off (recover); any other end removes it.
        if (!this.#closed && lease !== undefined) this.#state.drop(entry.workspace, entry.ticket, lease);
        if (record !== undefined && recheck === 'retry') this.#rechecks?.retried(record);
        // A stored record is the run's result, even when a cancel came after its commit.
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
  }

  // Whether an automatic check that ended not ready or failed is notified: a failed one unless a
  // retry follows, a not_ready one unless it is the sweep's re-check after a lands_after ticket landed (moved) or the plan revision
  // acts on it (managed: its coordinator question tells the user what it needs).
  async #notifies(record: CheckRecord, recheck: Recheck | undefined): Promise<boolean> {
    if (recordVerdict(record) === 'failed') {
      return this.#rechecks === undefined || !(await this.#rechecks.retryFollows(record));
    }
    return recheck !== 'moved' && !(await this.#managed(record.workspace, record.ticket));
  }

  // Whether the ticket's check runs now: its workspace's automatic checks are on (a valid, enabled
  // policy), a Task file that is not a skeleton, has no check record yet (or one the re-check is
  // for), needs a check, and whose ticket has no running job (a paused one does not count): the
  // taskSha256 of the text read when it runs, else undefined; task_changed when it is not expect (first).
  async #shouldRun(workspace: string, ticket: string, recheck: Recheck | undefined, of: RecheckOf | undefined, expect: string | undefined): Promise<string | undefined> {
    if (!(await this.automatic(workspace))) return undefined;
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
    // Found by the check sha256: the text and its referenced images. The plan revision's re-checks, and
    // any check (a failed one's retry) while one of them is awaited, run whatever checkNeed says.
    if (isDraft(task) || (!priorityRecheck(recheck) && !checkNeed(task, workspace).needed && !(await this.#fullDue(workspace, ticket)))) return undefined;
    const record = await this.#checks.store.read(workspace, ticket, await currentCheckSha256(resolved, ticket, task));
    if (record !== undefined && !recheckApplies(recheck, record)) return undefined;
    // The sweep's moved re-check needs the not_ready record it was asked for (of), still counting and
    // not one that read a prepared builds_on commit. One gone meanwhile (CheckStore.read no longer
    // counts it, or the Task text changed) drops the trigger, and the run queue's pass asks for a
    // fresh check of the ticket instead; one replaced by another check of the same text (a manual
    // Check that started after the landing) drops it too: the sweep looks at that record next time.
    if (recheck === 'moved' && (record === undefined || record.builds_on?.[0]?.how === 'prepared' || (of !== undefined && !sameRecord(record, of)))) return undefined;
    const job = await this.#jobs.read(workspace, ticket);
    return job === undefined || !usesTaskFile(job) ? taskSha256(task) : undefined;
  }

  // Watches every registered workspace now and re-reads the registry every rereadMs; with the run
  // queue's entries, sweeps for re-checks every sweepMs.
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

  // Reads the registry again: new workspaces are watched, removed ones (or moved) no longer; a
  // folder that cannot be watched is tried again at the next re-read.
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
        } catch { // not there yet (no Task file written), or not readable: the next re-read tries again
        }
      }
    });
    return this.#reread;
  }

  // The workspaces watched now (tests).
  watched(): string[] {
    return [...this.#watchers.keys()].sort();
  }

  // A file directly in the folder named <ticket>.md, with a valid ticket, that exists: a trigger,
  // and its version recorded in the ticket's history (#observe), whatever the trigger then does.
  // Deletions, the archive folder and every other name are ignored.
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

  // Records the ticket's Task file as the watcher reads it, dated by the mtime of the version read
  // (observedTaskVersion: stat, read, stat again), when it is a valid one the history holds no write
  // of (TicketHistory.recordObserved: a write the factory did not make). The file is read at once, so
  // a wait for the lock changes neither the version nor its time, and a read delayed past a later
  // edit records that edit at its own time. The history is looked at and appended to under the
  // ticket's Task write lock in the state directory of the CheckStore, so a write of the shared
  // writer and its record are seen together: a save of the factory (written before it is read here)
  // is never recorded a second time. The records of a ticket follow each other; those of other
  // tickets do not wait for them. A file that is gone, is not a regular file or not a valid Task file
  // is not recorded.
  #observe(workspace: string, ticket: string): void {
    const read = this.#resolve(workspace).then((resolved) => observedTaskVersion(resolved, ticket));
    read.catch(() => {}); // its refusal is handled in the record below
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

  // sf serve stops: no timer, watcher or start any more; running automatic checks are cancelled. Settles once the writes and
  // removals of the saved checks asked for so far are done (sf serve waits for it before it exits); none follows.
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

// The plan check of a queued ticket (the run queue's planCheck): checking while a check of it runs;
// the verdict of the check of its current Task file, whatever the workspace's policy says, with its
// blocker and major counts (the primary check's and its Codex part's, recordCounts). Without one:
// failed when the workspace's plan check policy cannot be read (gate invalid); not_needed when the
// workspace turned its plan checks off (gate off) and the Task file exists, or when its current Task
// file needs none (a pending trigger of it never runs); checking while a check of it is pending;
// else none. gate: the workspace's gate, read afresh (none: always on); reads: a view's shared reads
// (src/queue-reads.ts), through which the check, its records and the gate are read once per look.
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
