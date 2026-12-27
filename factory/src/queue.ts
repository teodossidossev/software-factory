// The scheduler for all workspaces. Passes and queue writes share one promise chain.
// Manual starts count toward the scheduler's limit. The limit gates only queued starts.
// A job parked on a usage limit holds the queue even after a manual release.
import { dirname } from 'node:path';
import { buildsOnCommit } from './builds-on.js';
import { taskStartBranch } from './continues.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { type Job, type JobState, type JobStore, now, runningJobs, TERMINAL_STATES } from './jobs.js';
import { type QueueResourceCheck, QueueResourceGate } from './machine-resources.js';
import { limitResetNotification, type Notification, type NotifyModeOf } from './notify.js';
import { type ByItself, type ByItselfDeps, lookByItself, RemovedStore, sameTicket } from './queue-by-itself.js';
import { checkLandsAfter, dependenciesMerged, type DependencyLookup, LANDS_AFTER_OPEN, landsAfterFulfilled } from './queue-dependencies.js';
import { PLAN_APPROVAL_REQUIRED } from './plan-approval.js';
import { type PlanApprovalCheck, type PlanCheckOf, PLAN_NOT_CHECKED, planHold, startHold } from './queue-plan.js';
import { jobOf, lookTask, lookWorkspace, QueueReads } from './queue-reads.js';
import { fetchRetryNotification, RETRY_CODE, retryDelayMs, retryPending } from './queue-retry.js';
import {
  checkPosition, checkRef, insert, MAX_RUNNING, MIN_RUNNING, ON_LIMIT_RULES, type OnLimitRule, type QueueEntry, type QueueError, type QueueFile, type QueueStore, queuedIndex,
} from './queue-store.js';
import { resolveWorkspace, type Workspace, workspaceNotifyMode } from './registry.js';
import type { DependencyRow, Setup } from './setup.js';
import { fulfilsLandsAfter } from './setup-dependencies.js';
import { jobDirTicket } from './setup-ticket-keys.js';
import { taskSha256 } from './task-check.js';
import { isDraft, landsAfter, parseFrontMatter, readTask, TASK_DIR, taskBuildsOn, type TicketRef } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

export { DEFAULT_ON_LIMIT, MAX_RUNNING, MIN_RUNNING, ON_LIMIT_RULES, type OnLimitRule, QUEUE_FILE, type QueueEntry, type QueueError, type QueueFile, QueueStore } from './queue-store.js';
export type { PlanApprovalCheck, PlanCheck } from './queue-plan.js';
// Poll for merges made on the Git host while a dependency holds up a start.
export const DEPENDENCY_RECHECK_MS = 5 * 60_000;
// Delay before retrying a parked job whose usage-limit reset was due but could not be applied.
export const LIMIT_RECHECK_MS = 60_000;

// A merge announcement can unblock dependent tickets without a job state change.
export function passWanted(job: Job, from: JobState | null): boolean {
  return from !== job.state || job.mr?.state === 'merged';
}

export const LIMIT_RESET_HOLD_REASON = 'usage limit reset; release the queue to go on';

export function parkedJobs(jobs: Job[]): Job[] {
  return jobs.filter((job) => job.state === 'waiting_limit').sort((a, b) => (a.paused?.at ?? '').localeCompare(b.paused?.at ?? ''));
}

function timedJobs(jobs: Job[]): Job[] {
  return parkedJobs(jobs).filter((job) => job.limit !== undefined && job.limit.reset_seen !== true);
}

export interface QueueRow {
  workspace: string;
  ticket: string;
  position: number; // One-based.
  queued_at: string;
  waits_for: DependencyRow[];
  force: boolean;
  plan_reason: string | null; // Explains a hold or a forced revision.
  retry: { code: typeof RETRY_CODE; at: string; retries: number } | null; // Null once due or unset.
}

export interface QueueView {
  max_running: number;
  running: number;
  held: boolean;
  hold_reason: string | null;
  on_limit: OnLimitRule;
  // limit_hold is null when no jobs are parked. resets_at is null when none needs a reset timer.
  limit_hold: { parked: number; resets_at: string | null } | null;
  entries: QueueRow[];
  errors: QueueError[];
  next: TicketRef | null;
  // An unreadable metric can add a message even when the resource gate allows starts.
  next_text?: string;
  resource_blocked?: true;
}

export interface RunQueueOptions {
  // Report changes from a pass or auto-queue admission. Must not throw.
  onChange?: () => void;
  resolve?: (name: string) => Promise<Workspace>;
  recheckMs?: number;
  clock?: () => number;
  // Sends reset and first fetch failure notices.
  notify?: (notification: Notification) => Promise<unknown>;
  notifyMode?: NotifyModeOf;
  planCheck?: PlanCheckOf;
  planApproval?: PlanApprovalCheck;
  // After a queue change and any scheduled pass. Must not throw.
  onQueueChanged?: () => void;
  onAdded?: (workspace: string, ticket: string) => void;
  // Request missing checks for entries that pass the dependency and retry gates, even when full.
  onUnchecked?: (workspace: string, ticket: string) => void;
  // Can change during a pass. Check again before claiming a job or applying a reset.
  updating?: () => boolean;
  history?: Pick<TicketHistory, 'append'>;
  resourceCheck?: QueueResourceCheck;
}

type QueueExecution = Pick<Execution, 'start' | 'fetchBase' | 'limitReset'>;
type QueueSetup = Pick<Setup, 'dependencyStates' | 'lastJobBase'>;
type QueueJobs = Pick<JobStore, 'list' | 'listAll' | 'read'>;

// A missing Task or workspace is gone. Other read errors leave no known dependencies and an
// empty base so the start can report the failure.
type TaskInfo = { refs: TicketRef[]; buildsOn: TicketRef | null; base: string } | 'gone';

export class RunQueue {
  readonly #store: QueueStore;
  readonly #execution: QueueExecution;
  readonly #setup: QueueSetup;
  readonly #jobs: QueueJobs;
  readonly #onChange: () => void;
  readonly #resolve: (name: string) => Promise<Workspace>;
  readonly #recheckMs: number;
  readonly #clock: () => number;
  readonly #notify: (notification: Notification) => Promise<unknown>;
  readonly #notifyMode: NotifyModeOf;
  readonly #planCheck: PlanCheckOf | undefined;
  readonly #planApproval: PlanApprovalCheck | undefined;
  readonly #onQueueChanged: () => void;
  readonly #onAdded: (workspace: string, ticket: string) => void;
  readonly #onUnchecked: ((workspace: string, ticket: string) => void) | undefined;
  readonly #updating: () => boolean;
  readonly #history: Pick<TicketHistory, 'append'> | undefined;
  readonly #removed: RemovedStore;
  readonly #gate: QueueResourceGate;
  #chain: Promise<unknown> = Promise.resolve();
  #passQueued: Promise<void> | undefined;
  readonly #ticketLocks = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #resetTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(store: QueueStore, execution: QueueExecution, setup: QueueSetup, jobs: QueueJobs, options: RunQueueOptions = {}) {
    this.#store = store;
    this.#execution = execution;
    this.#setup = setup;
    this.#jobs = jobs;
    this.#onChange = options.onChange ?? (() => {});
    this.#resolve = options.resolve ?? ((name) => resolveWorkspace(name));
    this.#recheckMs = options.recheckMs ?? DEPENDENCY_RECHECK_MS;
    this.#clock = options.clock ?? Date.now;
    this.#notify = options.notify ?? (() => Promise.resolve());
    this.#notifyMode = options.notifyMode ?? ((name) => workspaceNotifyMode(name));
    this.#planCheck = options.planCheck;
    this.#planApproval = options.planApproval;
    this.#onQueueChanged = options.onQueueChanged ?? (() => {});
    this.#onAdded = options.onAdded ?? (() => {});
    this.#onUnchecked = options.onUnchecked;
    this.#updating = options.updating ?? (() => false);
    this.#history = options.history;
    this.#removed = new RemovedStore(dirname(store.path));
    this.#gate = new QueueResourceGate({ check: options.resourceCheck, schedule: () => void this.schedule(), stopped: () => this.#closed || this.#updating(), onChange: this.#onChange });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.catch(() => undefined).then(work);
    this.#chain = next;
    return next;
  }

  // Share a queued pass until it begins. The promise resolves after the pass, even on failure.
  schedule(): Promise<void> {
    if (this.#closed) {
      return Promise.resolve();
    }
    this.#passQueued ??= this.#serial(async () => {
      this.#passQueued = undefined;
      await this.#gate.runPass(() => this.#pass());
    }).catch((error: unknown) => console.error(error));
    return this.#passQueued;
  }

  // Keep factory Task writes out of the gap between the last plan check and the job claim.
  withTicket<T>(workspace: string, ticket: string, work: () => Promise<T>): Promise<T> {
    const key = `${workspace}/${ticket}`;
    const result = (this.#ticketLocks.get(key) ?? Promise.resolve()).then(work);
    const tail = result.then(() => undefined, () => undefined);
    this.#ticketLocks.set(key, tail);
    void tail.then(() => {
      if (this.#ticketLocks.get(key) === tail) {
        this.#ticketLocks.delete(key);
      }
    });
    return result;
  }

  // Wait for the chain to settle, including passes queued while waiting.
  async idle(): Promise<void> {
    let seen: Promise<unknown> | undefined;
    while (seen !== this.#chain) {
      seen = this.#chain;
      await seen.catch(() => undefined);
    }
  }

  // Stop future passes from doing work and clear the timers.
  close(): void {
    this.#closed = true;
    this.#gate.close();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#resetTimer);
    this.#resetTimer = undefined;
  }

  // Compare and update the manual hold in one serialized operation.
  changeHold<T>(step: (hold: { held: boolean; hold_reason: string | null }) => T, pass = true): Promise<T> { return this.#change(step, pass); }
  #change<T>(work: (queue: QueueFile) => Promise<T> | T, pass = true): Promise<T> {
    const result = this.#serial(async () => {
      const queue = await this.#store.read();
      const value = await work(queue);
      await this.#store.write(queue);
      return value;
    });
    result.then(() => void (pass ? this.schedule().then(this.#onQueueChanged) : this.#onQueueChanged()), () => undefined);
    return result;
  }

  // Take the queue chain before the ticket lock. An absent queue entry is passed as undefined.
  // Call save to persist the revision intent before writing the Task so recovery can see it.
  reviseEntry<T>(workspace: string, ticket: string, work: (entry: QueueEntry | undefined, save: () => Promise<void>) => Promise<T>): Promise<T> {
    checkRef(workspace, ticket);
    return this.#change((queue) => this.withTicket(workspace, ticket, () => work(queue.entries.find((other) => sameTicket(other, { workspace, ticket })), () => this.#store.write(queue))));
  }

  async revisionWaits(ref: TicketRef): Promise<{ landsAfter: DependencyRow[]; buildsOn: DependencyRow | null } | 'gone'> {
    const info = await this.#taskInfo(ref);
    if (info === 'gone') {
      return 'gone';
    }
    const open = info.buildsOn === null || (await this.#canBuildOn(info.buildsOn)) ? [] : (await this.#setup.dependencyStates([info.buildsOn], { fresh: false })).filter((row) => row.state !== 'merged');
    return { landsAfter: await this.#setup.dependencyStates(info.refs, { fresh: false }), buildsOn: open[0] ?? null };
  }

  get dependencyLookup(): DependencyLookup {
    return { setup: this.#setup, fetchBase: (workspace, base) => this.#execution.fetchBase(workspace, base) };
  }

  // A manual add clears the removal that would suppress auto-queueing.
  // With first a ticket that has a job already is refused, also one whose job has ended or is archived.
  async add(workspace: string, ticket: string, at?: number, first = false): Promise<{ position: number }> {
    checkRef(workspace, ticket);
    const index = at === undefined ? undefined : checkPosition(at, 'at');
    const result = await this.#change(async (queue) => {
      await this.#admit(queue, workspace, ticket);
      if (first && (await this.#jobs.listAll()).some((dir) => dir.workspace === workspace && jobDirTicket(dir) === ticket)) {
        throw new FactoryError('job_exists', `${workspace}/${ticket} has had a job already.`);
      }
      await this.#removed.forget({ workspace, ticket });
      return { position: insert(queue, { workspace, ticket }, index ?? queue.entries.length) };
    });
    this.#tell(this.#onAdded, workspace, ticket);
    return result;
  }

  // Hold the queue chain and then the ticket lock through admission, the write and its history.
  // This keeps a Task edit from being recorded before the auto-queue event for the previous text.
  async addByItself(workspace: string, ticket: string, checkSha256?: string, gate?: ByItselfDeps['gate']): Promise<ByItself> {
    checkRef(workspace, ticket);
    const ref = { workspace, ticket };
    const result = await this.#change((queue) => this.withTicket(workspace, ticket, async (): Promise<ByItself> => {
      const admit = async (resolved: Workspace): Promise<string> => (await this.#admit(queue, workspace, ticket, resolved)).content;
      const looked = await lookByItself({ resolve: this.#resolve, admit, removed: this.#removed, gate }, queue.entries, ref, checkSha256);
      if ('reason' in looked) {
        return { queued: false, reason: looked.reason };
      }
      const position = insert(queue, ref, looked.index);
      await this.#store.write(queue);
      await this.#history?.append(workspace, ticket, { kind: 'queued_by_itself', by: 'factory', sha256: looked.textSha256 }).catch((error: unknown) => console.error(error));
      return { queued: true, position };
    }));
    if (result.queued) {
      this.#tell(this.#onAdded, workspace, ticket);
      // Automatic admission must publish its own dashboard refresh.
      this.#onChange();
    }
    return result;
  }

  async #admit(queue: QueueFile, workspace: string, ticket: string, resolved?: Workspace): Promise<{ resolved: Workspace; content: string }> {
    if (queue.entries.some((entry) => sameTicket(entry, { workspace, ticket }))) {
      throw new FactoryError('already_queued', `${workspace}/${ticket} is already in the queue.`);
    }
    const target = resolved ?? (await this.#resolve(workspace));
    const content = await readTask(target, ticket);
    if (isDraft(content)) {
      throw new FactoryError('task_draft', `${TASK_DIR}/${ticket}.md is still the skeleton: the Context owner writes the Task with write_task first.`);
    }
    const job = await this.#jobs.read(workspace, ticket);
    if (job !== undefined && !TERMINAL_STATES.includes(job.state)) {
      throw new FactoryError('job_exists', `The job for ${workspace}/${ticket} is ${job.state}.`);
    }
    return { resolved: target, content };
  }

  #tell(callback: (workspace: string, ticket: string) => void, workspace: string, ticket: string): void {
    try {
      callback(workspace, ticket);
    } catch (error) {
      console.error(error);
    }
  }

  // Force bypasses plan checks until the entry leaves the queue. Approval applies to each version
  // of the saved Task text and is checked under the ticket lock.
  async force(workspace: string, ticket: string): Promise<{ force: true }> {
    checkRef(workspace, ticket);
    return this.#change((queue) => this.withTicket(workspace, ticket, async () => {
      const index = queuedIndex(queue, workspace, ticket);
      await this.#planApproval?.(workspace, ticket);
      queue.entries[index]!.force = true;
      return { force: true as const };
    }));
  }

  // Record the Task digest under the ticket lock so an edit can re-enable auto-queueing.
  // An unreadable Task leaves no new removal record.
  async remove(workspace: string, ticket: string): Promise<{ removed: true }> {
    checkRef(workspace, ticket);
    return this.#change((queue) => this.withTicket(workspace, ticket, async () => {
      queue.entries.splice(queuedIndex(queue, workspace, ticket), 1);
      const content = await this.#resolve(workspace).then((resolved) => readTask(resolved, ticket)).catch((error: unknown) => {
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        return undefined;
      });
      if (content !== undefined) {
        await this.#removed.record({ workspace, ticket }, taskSha256(content));
      }
      return { removed: true as const };
    }));
  }

  // Positions start at one.
  async move(workspace: string, ticket: string, to: number): Promise<{ position: number }> {
    checkRef(workspace, ticket);
    const index = checkPosition(to, 'to');
    return this.#change((queue) => {
      const [entry] = queue.entries.splice(queuedIndex(queue, workspace, ticket), 1);
      const position = Math.min(index, queue.entries.length);
      queue.entries.splice(position, 0, entry!);
      return { position: position + 1 };
    });
  }

  // Lowering the limit leaves running jobs alone.
  async limit(maxRunning: number): Promise<{ max_running: number }> {
    if (!Number.isInteger(maxRunning) || maxRunning < MIN_RUNNING || maxRunning > MAX_RUNNING) {
      throw new FactoryError('invalid_limit', `The limit must be a whole number from ${MIN_RUNNING} to ${MAX_RUNNING}.`);
    }
    return this.#change((queue) => {
      queue.max_running = maxRunning;
      return { max_running: maxRunning };
    });
  }

  async hold(reason = ''): Promise<{ held: true; hold_reason: string | null }> {
    if (reason.includes('\0')) {
      throw new FactoryError('invalid_content', 'The reason must be text.');
    }
    const text = reason.trim() === '' ? null : reason.trim();
    return this.#change((queue) => {
      queue.held = true;
      queue.hold_reason = text;
      return { held: true as const, hold_reason: text };
    });
  }

  async rule(rule: string): Promise<{ on_limit: OnLimitRule }> {
    if (!(ON_LIMIT_RULES as readonly string[]).includes(rule)) {
      throw new FactoryError('invalid_rule', `The rule must be one of ${ON_LIMIT_RULES.join(', ')}.`);
    }
    const value = rule as OnLimitRule;
    return this.#change((queue) => {
      queue.on_limit = value;
      return { on_limit: value };
    });
  }

  // A parked job continues to hold the queue after manual release.
  release(): Promise<{ held: false }> {
    return this.#change((queue) => {
      queue.held = false;
      queue.hold_reason = null;
      return { held: false as const };
    });
  }

  // Display uses cached dependency states. The scheduler checks them separately.
  async view(reads: QueueReads = new QueueReads()): Promise<QueueView> {
    const queue = await this.#store.read();
    const jobs = await reads.jobs(this.#jobs);
    const running = runningJobs(jobs).length;
    const parked = parkedJobs(jobs);
    const resets = timedJobs(jobs).map((job) => job.limit!.resets_at).sort();
    const limitHold = parked.length === 0 ? null : { parked: parked.length, resets_at: resets[0] ?? null };
    const entries: QueueRow[] = [];
    let next: TicketRef | null = null;
    const looks = await Promise.all(queue.entries.map((entry) => this.#taskInfo(entry, reads).then(async (info) => (info === 'gone' ? { entry, info, waits: [], plan: { eligible: true, reason: null } }
      : { entry, info, waits: await this.#waits(info, reads), plan: await startHold(this.#planApproval, this.#planCheck, entry, reads) }))));
    for (const [index, { entry, info, waits, plan }] of looks.entries()) {
      if (next === null && info !== 'gone' && waits.length === 0 && plan.eligible && !retryPending(entry, this.#clock())) {
        next = { workspace: entry.workspace, ticket: entry.ticket };
      }
      const retry: QueueRow['retry'] = retryPending(entry, this.#clock()) ? { code: RETRY_CODE, at: entry.retry_at!, retries: entry.retries ?? 1 } : null;
      entries.push({ workspace: entry.workspace, ticket: entry.ticket, position: index + 1, queued_at: entry.queued_at, waits_for: waits, force: entry.force === true, plan_reason: plan.reason, retry });
    }
    const visible = running < queue.max_running && !queue.held && limitHold === null && !this.#updating() && !this.#closed;
    return { max_running: queue.max_running, running, held: queue.held, hold_reason: queue.hold_reason, on_limit: queue.on_limit, limit_hold: limitHold, entries, errors: queue.errors, next, ...this.#gate.view(next, visible) };
  }

  #taskInfo(entry: TicketRef, reads?: QueueReads): Promise<TaskInfo> {
    return lookWorkspace(reads, entry.workspace, this.#resolve)
      .then((workspace) => lookTask(reads, workspace, entry.ticket))
      .then((content): TaskInfo => {
        const fields = parseFrontMatter(content)!;
        const buildsOn = taskBuildsOn(fields);
        return { refs: landsAfter(fields, entry.workspace), buildsOn: buildsOn === null ? null : { workspace: entry.workspace, ticket: buildsOn }, base: taskStartBranch(fields) };
      })
      .catch((error: unknown): TaskInfo => (error instanceof FactoryError && ['task_not_found', 'workspace_not_found'].includes(error.code) ? 'gone' : { refs: [], buildsOn: null, base: '' }));
  }

  // What is still open. A completed ticket can stand here for builds_on alone.
  async #waits(info: Exclude<TaskInfo, 'gone'>, reads?: QueueReads): Promise<DependencyRow[]> {
    const waits = (await this.#setup.dependencyStates(info.refs, { fresh: false }, reads)).filter((row) => !fulfilsLandsAfter(row.state));
    const ref = info.buildsOn;
    if (ref === null || (await this.#canBuildOn(ref, reads)) || waits.some((row) => sameTicket(row, ref))) {
      return waits;
    }
    return [...waits, ...(await this.#setup.dependencyStates([ref], { fresh: false }, reads)).filter((row) => row.state !== 'merged')];
  }

  async #canBuildOn(ref: TicketRef, reads?: QueueReads): Promise<boolean> {
    return buildsOnCommit(await jobOf(this.#jobs, ref.workspace, ref.ticket, reads).catch(() => undefined)) !== null;
  }

  async #dependenciesDone(info: Exclude<TaskInfo, 'gone'>, fetched: Map<string, boolean>): Promise<boolean> {
    const lookup = this.dependencyLookup;
    return (await landsAfterFulfilled(lookup, info.refs, fetched)) && (info.buildsOn === null || (await this.#canBuildOn(info.buildsOn)) || (await dependenciesMerged(lookup, [info.buildsOn], fetched)));
  }

  async #pass(): Promise<boolean> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) {
      return false;
    }
    let changed = await this.#resets();
    const queue = await this.#store.read();
    const jobs = await this.#jobs.list();
    // The catch-up pass handles starts after an update.
    if (queue.held || parkedJobs(jobs).length > 0 || this.#closed || this.#updating()) {
      return changed;
    }
    const live = new Set(jobs.filter((job) => !TERMINAL_STATES.includes(job.state)).map((job) => `${job.workspace}/${job.ticket}`));
    const infos = new Map<string, TaskInfo>();
    const keep = async (ref: TicketRef): Promise<boolean> => {
      const key = `${ref.workspace}/${ref.ticket}`;
      if (live.has(key)) {
        return false;
      }
      const info = infos.get(key) ?? (await this.#taskInfo(ref));
      infos.set(key, info);
      return info !== 'gone';
    };
    const entries: QueueEntry[] = [];
    for (const entry of queue.entries) {
      if (await keep(entry)) {
        entries.push(entry);
      }
    }
    const errors: QueueError[] = [];
    for (const error of queue.errors) {
      if (await keep(error)) {
        errors.push(error);
      }
    }
    if (entries.length !== queue.entries.length || errors.length !== queue.errors.length) {
      queue.entries = entries;
      queue.errors = errors;
      await this.#store.write(queue);
      changed = true;
    }
    let running = runningJobs(jobs).length;
    // Reuse each fetch result for the whole pass.
    const fetched = new Map<string, boolean>();
    let waiting = false;
    let reopened = false; // An entry that the look found free was refused for an open lands_after.
    const heldNow = new Set<QueueEntry>();
    let retried = false;
    let blocked = false;
    while (running < queue.max_running && !this.#closed) {
      let chosen: QueueEntry | undefined;
      waiting = false;
      for (const entry of queue.entries) {
        const info = infos.get(`${entry.workspace}/${entry.ticket}`);
        if (info === undefined || info === 'gone' || heldNow.has(entry) || retryPending(entry, this.#clock()) || !(await startHold(this.#planApproval, this.#planCheck, entry)).eligible) {
          continue;
        }
        if (await this.#dependenciesDone(info, fetched)) {
          chosen = entry;
          break;
        }
        waiting = true;
      }
      if (chosen === undefined) {
        break;
      }
      const entry = chosen;
      // Recheck the plan under the same lock as Task edits, and hold it through the claim.
      const outcome = await this.withTicket(entry.workspace, entry.ticket, async (): Promise<'held' | 'limit' | 'next' | 'updating' | 'blocked' | 'stopped'> => {
        // A dependency fetch can give the update marker time to change.
        if (this.#updating()) {
          return 'updating';
        }
        if (!(await startHold(this.#planApproval, this.#planCheck, entry)).eligible) {
          return 'held';
        }
        // Check machine resources last so an update or shutdown during the check stops the claim.
        const gate = await this.#gate.check(entry);
        if (gate !== 'allow') {
          return gate;
        }
        const index = queue.entries.indexOf(entry);
        queue.entries.splice(index, 1);
        const lastStart = queue.last_start;
        queue.last_start = now();
        // Persist removal before claiming so a restart cannot try the same queued start again.
        await this.#store.write(queue);
        changed = true;
        try {
          await this.#execution.start(entry.workspace, entry.ticket, { queued: true, admit: (task) => checkLandsAfter(this.#setup, task, entry.workspace) });
        } catch (error) {
          if (error instanceof FactoryError && error.code === 'job_limit') {
            // A manual start may have filled the slot after the running count was read.
            queue.entries.splice(index, 0, entry);
            await this.#store.write(queue);
            return 'limit';
          }
          if (error instanceof FactoryError && error.code === 'job_exists') {
            // A manual start can claim the ticket after the pass reads the job list.
            return 'next';
          }
          if (error instanceof FactoryError && (error.code === PLAN_APPROVAL_REQUIRED || error.code === LANDS_AFTER_OPEN)) {
            // An outside edit, an unapproved waiver or a lands_after ticket that runs again can
            // fail the claim. Restore last_start too.
            reopened ||= error.code === LANDS_AFTER_OPEN;
            queue.entries.splice(index, 0, entry);
            if (lastStart === undefined) {
              delete queue.last_start;
            } else {
              queue.last_start = lastStart;
            }
            await this.#store.write(queue);
            return 'held';
          }
          if (error instanceof FactoryError && error.code === RETRY_CODE) {
            // A queued fetch failure removes the job record, so this entry can be retried.
            const retries = (entry.retries ?? 0) + 1;
            queue.entries.splice(index, 0, { ...entry, retry_at: new Date(this.#clock() + retryDelayMs(retries)).toISOString(), retries });
            await this.#store.write(queue);
            retried = true;
            if (retries === 1) {
              const info = infos.get(`${entry.workspace}/${entry.ticket}`);
              const base = info === undefined || info === 'gone' || info.base === '' ? 'its base' : info.base;
              const note = fetchRetryNotification(entry.workspace, entry.ticket, base, await this.#notifyMode(entry.workspace));
              if (note !== undefined) {
                await this.#notify(note).catch((failure: unknown) => console.error(failure));
              }
            }
            return 'next';
          }
          const failure = error instanceof FactoryError ? error : new FactoryError('start_failed', 'The start failed inside the factory.');
          if (!(error instanceof FactoryError)) {
            console.error(error);
          }
          queue.errors = [...queue.errors.filter((other) => !sameTicket(other, entry)), { workspace: entry.workspace, ticket: entry.ticket, code: failure.code, message: failure.message, at: now() }];
          await this.#store.write(queue);
        }
        return 'next';
      });
      blocked = outcome === 'blocked';
      if (outcome === 'limit' || outcome === 'updating' || outcome === 'blocked' || outcome === 'stopped') {
        break;
      }
      if (outcome === 'held') {
        heldNow.add(entry);
        continue;
      }
      running = runningJobs(await this.#jobs.list()).length;
    }
    // Request missing plan checks even without a free job slot, unless the gate blocked starts.
    const onUnchecked = this.#onUnchecked;
    if (onUnchecked !== undefined && !blocked && !this.#closed && !this.#updating()) {
      for (const entry of queue.entries) {
        const info = infos.get(`${entry.workspace}/${entry.ticket}`);
        if (info !== undefined && info !== 'gone' && !retryPending(entry, this.#clock()) && (await planHold(this.#planCheck, entry)).reason === PLAN_NOT_CHECKED && (await this.#dependenciesDone(info, fetched))) {
          this.#tell(onUnchecked, entry.workspace, entry.ticket);
        }
      }
    }
    if ((waiting || reopened) && running < queue.max_running && !this.#closed) {
      this.#timer = setTimeout(() => void this.schedule(), this.#recheckMs);
      this.#timer.unref();
    }
    if (retried) {
      await this.#armResetTimer();
    }
    return changed;
  }

  // Process resets before honoring the queue hold so parked jobs can resume.
  async #resets(): Promise<boolean> {
    clearTimeout(this.#resetTimer);
    this.#resetTimer = undefined;
    const rule = (await this.#store.read()).on_limit;
    const due = timedJobs(await this.#jobs.list()).filter((job) => Date.parse(job.limit!.resets_at) <= this.#clock());
    let resumed = 0;
    let waiting = 0;
    for (const job of due) {
      if (this.#closed || this.#updating()) {
        break;
      }
      let outcome: Awaited<ReturnType<QueueExecution['limitReset']>>;
      try {
        outcome = await this.#execution.limitReset(job.workspace, job.ticket, job.paused?.at ?? '', rule !== 'wait');
      } catch (error) {
        console.error(error);
        continue;
      }
      resumed += outcome === 'resumed' ? 1 : 0;
      waiting += outcome === 'waiting' ? 1 : 0;
    }
    // Preserve the reason for an existing manual hold.
    if (resumed + waiting > 0 && rule !== 'resume-then-queue') {
      const queue = await this.#store.read();
      if (!queue.held) {
        queue.held = true;
        queue.hold_reason = LIMIT_RESET_HOLD_REASON;
        await this.#store.write(queue);
      }
    }
    if (resumed + waiting > 0) {
      await this.#notify(limitResetNotification(resumed, waiting)).catch((error: unknown) => console.error(error));
    }
    await this.#armResetTimer();
    return resumed + waiting > 0;
  }

  // A due retry waits for the next eligible pass. A due reset needs a timer until it is handled.
  async #armResetTimer(): Promise<void> {
    clearTimeout(this.#resetTimer);
    this.#resetTimer = undefined;
    if (this.#closed) {
      return;
    }
    const nowMs = this.#clock();
    const reset = timedJobs(await this.#jobs.list()).map((job) => Date.parse(job.limit!.resets_at)).sort((a, b) => a - b)[0];
    const retry = (await this.#store.read()).entries.map((entry) => (entry.retry_at === undefined ? Number.NaN : Date.parse(entry.retry_at))).filter((at) => at > nowMs).sort((a, b) => a - b)[0];
    const waits: number[] = [];
    if (reset !== undefined) {
      // Back off for a due reset the pass could not handle.
      waits.push(reset <= nowMs ? LIMIT_RECHECK_MS : reset - nowMs);
    }
    if (retry !== undefined) {
      waits.push(retry - nowMs);
    }
    if (waits.length === 0 || this.#closed) {
      return;
    }
    // Node's setTimeout limit is about 24.8 days. Wake then to reconsider later deadlines.
    this.#resetTimer = setTimeout(() => void this.schedule(), Math.min(...waits, 2 ** 31 - 1));
    this.#resetTimer.unref();
  }
}
